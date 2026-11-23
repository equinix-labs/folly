import { isDeepStrictEqual } from 'node:util';
import { ScenarioError } from './errors.js';

/** The value of an expression that Folly cannot know yet, for example an input that the config does not set. */
export const UNKNOWN = Symbol('unknown');

export type Expr =
  | { kind: 'statusCode' }
  | { kind: 'responseBody'; pointer: string }
  | { kind: 'requestBody'; pointer: string }
  | { kind: 'requestParam'; in: 'path' | 'query' | 'header'; name: string }
  | { kind: 'input'; name: string }
  | { kind: 'stepOutput'; stepId: string; name: string }
  | { kind: 'output'; name: string };

export type ParsedValue =
  | { kind: 'literal'; value: unknown }
  | { kind: 'expr'; expr: Expr }
  | { kind: 'template'; parts: Array<string | Expr> };

/** What Folly knows while it handles one request. */
export interface EvalContext {
  input(name: string): unknown;
  stepOutput(stepId: string, name: string): unknown;
  output(name: string): unknown;
  response?: { status: number; body: unknown };
  /** The request of the step that Folly answers now. Header names are in lower case. */
  request?: { body: unknown; path: Record<string, string>; query: Record<string, string | string[]>; headers: Record<string, string> };
}

export function parseExpression(text: string): Expr {
  const t = text.trim();
  if (t === '$statusCode') return { kind: 'statusCode' };
  let m = /^\$response\.body(?:#(\/.*)?)?$/.exec(t);
  if (m) return { kind: 'responseBody', pointer: m[1] ?? '' };
  m = /^\$request\.body(?:#(\/.*)?)?$/.exec(t);
  if (m) return { kind: 'requestBody', pointer: m[1] ?? '' };
  m = /^\$request\.(path|query|header)\.([A-Za-z0-9_-]+)$/.exec(t);
  if (m) return { kind: 'requestParam', in: m[1] as 'path' | 'query' | 'header', name: m[2] as string };
  m = /^\$inputs\.([A-Za-z0-9_-]+)$/.exec(t);
  if (m) return { kind: 'input', name: m[1] as string };
  m = /^\$steps\.([A-Za-z0-9_-]+)\.outputs\.([A-Za-z0-9_-]+)$/.exec(t);
  if (m) return { kind: 'stepOutput', stepId: m[1] as string, name: m[2] as string };
  m = /^\$outputs\.([A-Za-z0-9_-]+)$/.exec(t);
  if (m) return { kind: 'output', name: m[1] as string };
  throw new ScenarioError(`The expression "${t}" is not supported`);
}

/** Read a value from a step parameter, a payload, or an output. A string can be an expression or a template. */
export function parseValue(raw: unknown): ParsedValue {
  if (typeof raw !== 'string') return { kind: 'literal', value: raw };
  if (/^\$[A-Za-z][^\s{}]*$/.test(raw.trim())) return { kind: 'expr', expr: parseExpression(raw) };
  if (raw.includes('{$')) {
    const parts: Array<string | Expr> = [];
    let last = 0;
    for (const m of raw.matchAll(/\{(\$[^}]+)\}/g)) {
      if (m.index > last) parts.push(raw.slice(last, m.index));
      parts.push(parseExpression(m[1] as string));
      last = m.index + m[0].length;
    }
    if (last < raw.length) parts.push(raw.slice(last));
    return { kind: 'template', parts };
  }
  return { kind: 'literal', value: raw };
}

function pointerSegments(pointer: string): string[] {
  if (pointer === '') return [];
  return pointer
    .slice(1)
    .split('/')
    .map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'));
}

/** Read a value with a JSON pointer. Returns UNKNOWN when the path does not exist. */
export function readPointer(doc: unknown, pointer: string): unknown {
  let node = doc;
  for (const seg of pointerSegments(pointer)) {
    if (node === null || typeof node !== 'object' || !(seg in (node as object))) return UNKNOWN;
    node = (node as Record<string, unknown>)[seg];
  }
  return node;
}

/** Set a value with a JSON pointer. Missing objects on the path are created, and a missing container is an array when the next segment is an index. */
export function writePointer(doc: unknown, pointer: string, value: unknown): void {
  const segs = pointerSegments(pointer);
  if (segs.length === 0) throw new ScenarioError('Folly cannot replace a whole response body with one value');
  let node = doc as Record<string, unknown>;
  segs.slice(0, -1).forEach((seg, i) => {
    const next = node[seg];
    if (next === null || typeof next !== 'object') node[seg] = /^\d+$/.test(segs[i + 1] as string) ? [] : {};
    node = node[seg] as Record<string, unknown>;
  });
  node[segs[segs.length - 1] as string] = value;
}

export function evaluate(expr: Expr, ctx: EvalContext): unknown {
  switch (expr.kind) {
    case 'statusCode':
      return ctx.response ? ctx.response.status : UNKNOWN;
    case 'responseBody':
      return ctx.response ? readPointer(ctx.response.body, expr.pointer) : UNKNOWN;
    case 'requestBody':
      return ctx.request ? readPointer(ctx.request.body, expr.pointer) : UNKNOWN;
    case 'requestParam': {
      if (!ctx.request) return UNKNOWN;
      const source = expr.in === 'path' ? ctx.request.path : expr.in === 'query' ? ctx.request.query : ctx.request.headers;
      const value = source[expr.in === 'header' ? expr.name.toLowerCase() : expr.name];
      return value === undefined ? UNKNOWN : value;
    }
    case 'input':
      return ctx.input(expr.name);
    case 'stepOutput':
      return ctx.stepOutput(expr.stepId, expr.name);
    case 'output':
      return ctx.output(expr.name);
  }
}

export function evaluateValue(value: ParsedValue, ctx: EvalContext): unknown {
  if (value.kind === 'literal') return value.value;
  if (value.kind === 'expr') return evaluate(value.expr, ctx);
  let text = '';
  for (const part of value.parts) {
    if (typeof part === 'string') text += part;
    else {
      const v = evaluate(part, ctx);
      if (v === UNKNOWN) return UNKNOWN;
      text += String(v);
    }
  }
  return text;
}

/**
 * Compare what the client sent with what the flow expects. Folly enforces only the values that it
 * knows: its own earlier responses and the inputs from the configuration. A literal in a flow is an
 * example, and Folly does not enforce it.
 */
export function matchValue(value: ParsedValue, actual: unknown, ctx: EvalContext): { ok: true } | { ok: false; expected: unknown } {
  if (value.kind === 'literal') return { ok: true };
  const expected = evaluateValue(value, ctx);
  if (expected === UNKNOWN) return { ok: true };
  if (typeof expected === 'object' && expected !== null) return isDeepStrictEqual(expected, actual) ? { ok: true } : { ok: false, expected };
  return actual !== undefined && String(actual) === String(expected) ? { ok: true } : { ok: false, expected };
}

export interface Condition {
  lhs: Expr;
  rhs: ParsedValue;
  text: string;
}

/** Folly supports `<expression> == <literal or expression>`. */
export function parseCondition(text: string): Condition {
  const withoutQuotes = text.replace(/'[^']*'|"[^"]*"/g, '""');
  if (/!=|<=|>=|&&|\|\||[<>]/.test(withoutQuotes) || (withoutQuotes.match(/==/g) ?? []).length !== 1) {
    throw new ScenarioError(`The condition "${text}" is not supported. Folly supports "<expression> == <value>".`);
  }
  // Find the "==" outside quotes.
  let idx = -1;
  for (let i = 0, quote = ''; i < text.length - 1; i++) {
    const c = text[i] as string;
    if (quote) {
      if (c === quote) quote = '';
    } else if (c === "'" || c === '"') quote = c;
    else if (c === '=' && text[i + 1] === '=') {
      idx = i;
      break;
    }
  }
  const lhs = parseExpression(text.slice(0, idx));
  const rawRhs = text.slice(idx + 2).trim();
  let rhs: ParsedValue;
  if (/^'.*'$|^".*"$/.test(rawRhs)) rhs = { kind: 'literal', value: rawRhs.slice(1, -1) };
  else if (/^-?\d+(\.\d+)?$/.test(rawRhs)) rhs = { kind: 'literal', value: Number(rawRhs) };
  else if (rawRhs === 'true' || rawRhs === 'false') rhs = { kind: 'literal', value: rawRhs === 'true' };
  else if (rawRhs === 'null') rhs = { kind: 'literal', value: null };
  else if (rawRhs.startsWith('$')) rhs = { kind: 'expr', expr: parseExpression(rawRhs) };
  else throw new ScenarioError(`The condition "${text}" has a value that Folly cannot read`);
  return { lhs, rhs, text };
}
