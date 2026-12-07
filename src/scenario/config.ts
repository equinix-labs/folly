import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { ScenarioError } from './errors.js';
import type { ResourceBehavior, StateRule } from '../state/behavior.js';
import type { LoopConfig, MatchRule } from './runner.js';

export interface ScenarioConfig {
  name: string;
  /** Absolute path of the Arazzo document. */
  flow: string;
  workflow: string;
  /** The name of the scenario that issues the tokens for this scenario. */
  auth?: string;
  inputs: Record<string, unknown>;
  outcome: 'success' | 'failure';
  /** For a failure outcome: the step (`<workflowId>.<stepId>`) that fails. */
  failAt?: string;
  /** For a failure outcome: the status code of the failure response. */
  failWith?: number;
  loops: Record<string, LoopConfig>;
  /** Answer a read that is not the next step from the store (default: false). */
  tolerantReads?: boolean;
  /** Which create request starts a run of this scenario. */
  match?: MatchRule;
}

export interface FollyConfig {
  file: string;
  /** Spec directory, relative to the configuration file. */
  specs?: string;
  /** Keep the resources that clients create (default: true). */
  stateful?: boolean;
  scenarios: ScenarioConfig[];
  /** Lifecycles for the resources of some collections. */
  resources: ResourceBehavior[];
}

const UNITS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 };

/** `500ms`, `90s`, `2m`, or `1h`. */
export function parseDuration(text: string): number {
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/.exec(text.trim());
  if (!m) throw new ScenarioError(`"${text}" is not a duration. Use a number and a unit: 500ms, 90s, 2m, or 1h.`);
  return Number(m[1]) * (UNITS[m[2] as string] as number);
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

export function parseConfig(text: string, file: string): FollyConfig {
  const problems: string[] = [];
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (e) {
    throw new ScenarioError(`${file} is not valid YAML: ${(e as Error).message}`);
  }
  if (!isObj(raw)) throw new ScenarioError(`${file} must be a YAML mapping`);
  const unknownKeys = (where: string, o: Obj, allowed: string[]) => {
    for (const k of Object.keys(o)) if (!allowed.includes(k)) problems.push(`${where}: unknown key "${k}"`);
  };
  unknownKeys('config', raw, ['specs', 'stateful', 'scenarios', 'resources']);
  if (raw.stateful !== undefined && typeof raw.stateful !== 'boolean') problems.push('config: "stateful" must be true or false');

  const base = dirname(file);
  const scenarios: ScenarioConfig[] = [];
  const names = new Set<string>();
  for (const [i, s] of (Array.isArray(raw.scenarios) ? raw.scenarios : []).entries()) {
    const where = `scenarios[${i}]`;
    if (!isObj(s)) {
      problems.push(`${where}: must be a mapping`);
      continue;
    }
    unknownKeys(where, s, ['name', 'flow', 'workflow', 'auth', 'inputs', 'outcome', 'failAt', 'failWith', 'loops', 'tolerantReads', 'match']);
    const str = (k: string) => (typeof s[k] === 'string' && s[k] !== '' ? (s[k] as string) : undefined);
    const name = str('name');
    const flow = str('flow');
    const workflow = str('workflow');
    if (!name || !/^[A-Za-z0-9_-]+$/.test(name)) problems.push(`${where}: "name" is required and may contain letters, digits, "_" and "-"`);
    else if (names.has(name)) problems.push(`${where}: the name "${name}" is used twice`);
    else names.add(name);
    if (!flow) problems.push(`${where}: "flow" is required`);
    if (!workflow) problems.push(`${where}: "workflow" is required`);

    const outcome = s.outcome ?? 'success';
    if (outcome !== 'success' && outcome !== 'failure') problems.push(`${where}: outcome must be "success" or "failure"`);
    const failAt = str('failAt');
    if (s.failAt !== undefined && failAt === undefined) problems.push(`${where}: "failAt" must be a step name such as provisionCloudRouter.createRouter`);
    if (s.failWith !== undefined && !(typeof s.failWith === 'number' && Number.isInteger(s.failWith) && s.failWith >= 400 && s.failWith <= 599)) {
      problems.push(`${where}: "failWith" must be a status code from 400 to 599`);
    }
    if (outcome !== 'failure' && (s.failAt !== undefined || s.failWith !== undefined)) problems.push(`${where}: "failAt" and "failWith" need "outcome: failure"`);

    const loops: Record<string, LoopConfig> = {};
    if (s.loops !== undefined && !isObj(s.loops)) problems.push(`${where}.loops: must be a mapping`);
    for (const [key, v] of Object.entries(isObj(s.loops) ? s.loops : {})) {
      const lw = `${where}.loops.${key}`;
      if (!isObj(v) || Object.keys(v).length !== 1) {
        problems.push(`${lw}: use exactly one of "iterations" or "duration"`);
      } else if (typeof v.iterations === 'number' && Number.isInteger(v.iterations) && v.iterations >= 0) {
        loops[key] = { iterations: v.iterations };
      } else if (typeof v.duration === 'string') {
        try {
          loops[key] = { durationMs: parseDuration(v.duration) };
        } catch (e) {
          problems.push(`${lw}: ${(e as Error).message}`);
        }
      } else problems.push(`${lw}: "iterations" must be a whole number of 0 or more, and "duration" must be a string such as 90s`);
    }
    let match: MatchRule | undefined;
    if (s.match !== undefined) {
      if (!isObj(s.match)) problems.push(`${where}.match: must be a mapping with "body", "query", or "header"`);
      else {
        unknownKeys(`${where}.match`, s.match, ['body', 'query', 'header']);
        match = {};
        for (const part of ['body', 'query', 'header'] as const) {
          const value = (s.match as Obj)[part];
          if (value === undefined) continue;
          if (!isObj(value) || Object.keys(value).length === 0) problems.push(`${where}.match.${part}: must be a mapping with at least one entry`);
          else if (part === 'body' && Object.keys(value).some((k) => !k.startsWith('/'))) problems.push(`${where}.match.body: the keys are JSON pointers, for example "/name"`);
          else {
            const entries = Object.entries(value).map(([k, v]) => {
              const re = readRegex(`${where}.match.${part}.${k}`, v, problems);
              return [k, re ?? (part === 'body' ? v : String(v))] as const;
            });
            (match as Record<string, unknown>)[part] = Object.fromEntries(entries);
          }
        }
        if (Object.keys(match).length === 0) problems.push(`${where}.match: needs "body", "query", or "header"`);
      }
    }
    if (s.tolerantReads !== undefined && typeof s.tolerantReads !== 'boolean') problems.push(`${where}: "tolerantReads" must be true or false`);
    if (s.inputs !== undefined && !isObj(s.inputs)) problems.push(`${where}.inputs: must be a mapping`);
    if (name && flow && workflow) {
      scenarios.push({
        name,
        flow: resolve(base, flow),
        workflow,
        ...(str('auth') ? { auth: str('auth') as string } : {}),
        inputs: isObj(s.inputs) ? s.inputs : {},
        outcome: outcome === 'failure' ? 'failure' : 'success',
        ...(s.tolerantReads === true ? { tolerantReads: true } : {}),
        ...(match && Object.keys(match).length ? { match } : {}),
        ...(failAt ? { failAt } : {}),
        ...(typeof s.failWith === 'number' ? { failWith: s.failWith } : {}),
        loops,
      });
    }
  }
  if (typeof raw.specs !== 'undefined' && typeof raw.specs !== 'string') problems.push('config: "specs" must be a string');
  const resources = parseResources(raw.resources, problems);
  if (problems.length) throw new ScenarioError(`${file} is not a valid Folly configuration`, problems);
  return {
    file,
    ...(typeof raw.specs === 'string' ? { specs: resolve(base, raw.specs) } : {}),
    ...(typeof raw.stateful === 'boolean' ? { stateful: raw.stateful } : {}),
    scenarios,
    resources,
  };
}

export async function loadConfig(path: string): Promise<FollyConfig> {
  const file = resolve(path);
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch {
    throw new ScenarioError(`Cannot read the configuration file ${file}`);
  }
  return parseConfig(text, file);
}

/** A match value of the form `{ regex: <pattern> }` is a regular expression. Any other value is a plain value. */
function readRegex(where: string, value: unknown, problems: string[]): RegExp | undefined {
  if (!isObj(value) || Object.keys(value).length !== 1 || !('regex' in value)) return undefined;
  const pattern = value.regex;
  if (typeof pattern !== 'string') {
    problems.push(`${where}: "regex" must be a string`);
    return undefined;
  }
  try {
    return new RegExp(pattern);
  } catch (e) {
    problems.push(`${where}: "${pattern}" is not a valid regular expression (${(e as Error).message})`);
    return undefined;
  }
}

/** The `resources` key: lifecycles for the resources of some collections. */
function parseResources(raw: unknown, problems: string[]): ResourceBehavior[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    problems.push('resources: must be a list');
    return [];
  }
  const out: ResourceBehavior[] = [];
  const names = new Set<string>();
  for (const [i, r] of raw.entries()) {
    const where = `resources[${i}]`;
    if (!isObj(r)) {
      problems.push(`${where}: must be a mapping`);
      continue;
    }
    for (const k of Object.keys(r)) if (!['name', 'collection', 'stateProperty', 'onCreate', 'lifecycle', 'gone'].includes(k)) problems.push(`${where}: unknown key "${k}"`);
    const name = typeof r.name === 'string' && r.name ? r.name : undefined;
    if (!name) problems.push(`${where}: needs a "name"`);
    else if (names.has(name)) problems.push(`${where}: the name "${name}" is used twice`);
    else names.add(name);
    const m = typeof r.collection === 'string' ? /^POST\s+(\/\S*)$/.exec(r.collection.trim()) : null;
    if (!m) problems.push(`${where}: "collection" must look like "POST /path/of/the/collection"`);
    if (r.stateProperty !== undefined && typeof r.stateProperty !== 'string') problems.push(`${where}: "stateProperty" must be a string`);
    if (r.onCreate !== undefined && !isObj(r.onCreate)) problems.push(`${where}: "onCreate" must be a mapping of values`);
    let gone: ResourceBehavior['gone'];
    if (r.gone !== undefined) {
      if (!isObj(r.gone) || (r.gone.errorCode !== undefined && typeof r.gone.errorCode !== 'string')) problems.push(`${where}.gone: must be a mapping, and "errorCode" must be a string`);
      else gone = typeof r.gone.errorCode === 'string' ? { errorCode: r.gone.errorCode } : {};
    }
    const lifecycle: Record<string, StateRule> = {};
    if (r.lifecycle !== undefined && !isObj(r.lifecycle)) problems.push(`${where}: "lifecycle" must be a mapping of states`);
    for (const [state, rule] of Object.entries(isObj(r.lifecycle) ? r.lifecycle : {})) {
      const rw = `${where}.lifecycle.${state}`;
      if (!isObj(rule)) {
        problems.push(`${rw}: must be a mapping`);
        continue;
      }
      for (const k of Object.keys(rule)) if (!['after', 'to', 'onDelete', 'onUpdate'].includes(k)) problems.push(`${rw}: unknown key "${k}"`);
      const parsed: StateRule = {};
      for (const k of ['to', 'onDelete', 'onUpdate'] as const) {
        const v = rule[k];
        if (v === undefined) continue;
        if (typeof v !== 'string' || !v) problems.push(`${rw}.${k}: must be a state name, or "gone"`);
        else parsed[k] = v;
      }
      if (rule.after !== undefined) {
        const reads = isObj(rule.after) ? rule.after.reads : undefined;
        if (!isObj(rule.after) || typeof reads !== 'number' || !Number.isInteger(reads) || reads < 0) problems.push(`${rw}.after: must be { reads: <whole number of 0 or more> }`);
        else parsed.after = { reads };
        if (parsed.to === undefined) problems.push(`${rw}: "after" needs "to"`);
      } else if (parsed.to !== undefined) problems.push(`${rw}: "to" needs "after"`);
      lifecycle[state] = parsed;
    }
    if (name && m) {
      out.push({
        name,
        collection: m[1] as string,
        stateProperty: typeof r.stateProperty === 'string' ? r.stateProperty : 'state',
        onCreate: isObj(r.onCreate) ? r.onCreate : {},
        lifecycle,
        ...(gone ? { gone } : {}),
      });
    }
  }
  return out;
}
