import { isDeepStrictEqual } from 'node:util';
import { extractPathParams } from './path.js';
import type { IHttpRequest } from './prism.js';
import { UNKNOWN, readPointer } from './scenario/expressions.js';

/** Which requests a scenario slot, a fault, or a list rule takes. */
export interface MatchRule {
  /** JSON pointer in the request body to the value that it must equal. A RegExp must match the value, as text, in any position. */
  body?: Record<string, unknown>;
  query?: Record<string, string | RegExp>;
  header?: Record<string, string | RegExp>;
  /** Values of the path parameters of the operation. Only the rules of the configuration that name an operation (`faults`, `lists`) can use it. */
  path?: Record<string, string | RegExp>;
}

function header(request: IHttpRequest, name: string): string | undefined {
  const key = Object.keys(request.headers ?? {}).find((k) => k.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : (request.headers as Record<string, string>)[key];
}

/** The problems of a request against a `match` rule. Empty when the request satisfies the rule. */
export function matchProblems(m: MatchRule, request: IHttpRequest, operationPath?: string): string[] {
  const problems: string[] = [];
  const check = (where: string, expected: unknown, actual: unknown) => {
    if (expected instanceof RegExp) {
      const text = typeof actual === 'string' || typeof actual === 'number' || typeof actual === 'boolean' ? String(actual) : undefined;
      if (text === undefined || !expected.test(text)) problems.push(`${where}: expected a match for ${expected}, received ${JSON.stringify(actual === UNKNOWN ? undefined : actual)}`);
      return;
    }
    const ok = typeof expected === 'object' && expected !== null ? isDeepStrictEqual(expected, actual) : actual !== undefined && actual !== UNKNOWN && String(actual) === String(expected);
    if (!ok) problems.push(`${where}: expected ${JSON.stringify(expected)}, received ${JSON.stringify(actual === UNKNOWN ? undefined : actual)}`);
  };
  for (const [pointer, expected] of Object.entries(m.body ?? {})) check(`body ${pointer}`, expected, readPointer(request.body, pointer));
  for (const [name, expected] of Object.entries(m.query ?? {})) check(`query ${name}`, expected, request.url.query?.[name]);
  for (const [name, expected] of Object.entries(m.header ?? {})) check(`header ${name}`, expected, header(request, name));
  if (m.path) {
    const params = operationPath === undefined ? {} : extractPathParams(operationPath, request.url.path);
    for (const [name, expected] of Object.entries(m.path)) check(`path ${name}`, expected, params[name]);
  }
  return problems;
}
