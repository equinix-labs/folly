import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { ScenarioError } from './errors.js';
import { parseOperationRef, refText } from '../mock-rules.js';
import type { FixedResponse, ListRule, OperationRef, SeedItem } from '../mock-rules.js';
import type { ComputeRule, ResourceBehavior, StateRule } from '../state/behavior.js';
import type { LoopConfig, MatchRule } from './runner.js';
import { loadScenarioFiles } from '../instances/files.js';
import type { ScenarioDef } from '../instances/files.js';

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
  /** Arazzo flows that Folly replays (the old kind of scenario). */
  flows: ScenarioConfig[];
  /** Files and directories of scenario files, relative to the configuration file, as absolute paths. */
  scenarioPaths: string[];
  /** The scenario files that `loadConfig` read from `scenarioPaths`. */
  scenarioFiles: ScenarioDef[];
  /** Settings that still work and that Folly will remove. Folly logs each one when it starts. */
  deprecated: string[];
  /** Lifecycles for the resources of some collections. */
  resources: ResourceBehavior[];
  /** Operations that always answer with the same response. */
  fixed: FixedResponse[];
  /** The operations that issue tokens, for example `POST /oauth2/v1/token`. */
  tokens: OperationRef[];
  /** Every request except a token request needs a bearer token that Folly issued (default: false). */
  requireToken?: boolean;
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
  unknownKeys('config', raw, ['specs', 'stateful', 'flows', 'scenarios', 'resources', 'fixed', 'tokens', 'requireToken']);
  if (raw.stateful !== undefined && typeof raw.stateful !== 'boolean') problems.push('config: "stateful" must be true or false');

  const base = dirname(file);
  const scenarios: ScenarioConfig[] = [];
  const names = new Set<string>();
  // `scenarios` is a path (or a list of paths) of scenario files. A list of mappings is the old form of `flows`.
  const deprecated: string[] = [];
  const scenarioPaths: string[] = [];
  let flowList: unknown[] = [];
  let flowKey = 'flows';
  if (raw.flows !== undefined && !Array.isArray(raw.flows)) problems.push('config: "flows" must be a list');
  if (Array.isArray(raw.flows)) flowList = raw.flows;
  const given = raw.scenarios;
  if (typeof given === 'string') scenarioPaths.push(resolve(base, given));
  else if (Array.isArray(given) && given.every((v) => typeof v === 'string')) scenarioPaths.push(...given.map((v) => resolve(base, v as string)));
  else if (Array.isArray(given) && given.every((v) => isObj(v))) {
    if (raw.flows !== undefined) problems.push('config: "scenarios" is the old name of "flows". Use "flows" only');
    else {
      flowList = given;
      flowKey = 'scenarios';
      deprecated.push('"scenarios" as a list of Arazzo flows is deprecated. Rename the key to "flows". "scenarios" is now the path of a directory of scenario files.');
    }
  } else if (given !== undefined) problems.push('config: "scenarios" must be a path (or a list of paths) of scenario files and directories');
  for (const [i, s] of flowList.entries()) {
    const where = `${flowKey}[${i}]`;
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
    const match = parseMatch(`${where}.match`, s.match, problems);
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
  const fixed = parseFixed(raw.fixed, problems);
  const tokens = parseTokens(raw.tokens, problems);
  if (raw.requireToken !== undefined && typeof raw.requireToken !== 'boolean') problems.push('config: "requireToken" must be true or false');
  if (problems.length) throw new ScenarioError(`${file} is not a valid Folly configuration`, problems);
  return {
    file,
    ...(typeof raw.specs === 'string' ? { specs: resolve(base, raw.specs) } : {}),
    ...(typeof raw.stateful === 'boolean' ? { stateful: raw.stateful } : {}),
    flows: scenarios,
    scenarioPaths,
    scenarioFiles: [],
    deprecated,
    resources,
    fixed,
    tokens,
    ...(typeof raw.requireToken === 'boolean' ? { requireToken: raw.requireToken } : {}),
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
  const config = parseConfig(text, file);
  config.scenarioFiles = await loadScenarioFiles(config.scenarioPaths);
  return config;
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
export function parseResources(raw: unknown, problems: string[]): ResourceBehavior[] {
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
    for (const k of Object.keys(r)) if (!['name', 'collection', 'item', 'key', 'stateProperty', 'onCreate', 'defaults', 'lifecycle', 'gone', 'compute', 'seed', 'lists'].includes(k)) problems.push(`${where}: unknown key "${k}"`);
    const name = typeof r.name === 'string' && r.name ? r.name : undefined;
    if (!name) problems.push(`${where}: needs a "name"`);
    else if (names.has(name)) problems.push(`${where}: the name "${name}" is used twice`);
    else names.add(name);
    const m = typeof r.collection === 'string' ? /^POST\s+(\/\S*)$/.exec(r.collection.trim()) : null;
    const key = typeof r.key === 'string' && r.key ? r.key : undefined;
    if (r.collection !== undefined && !m) problems.push(`${where}: "collection" must look like "POST /path/of/the/collection"`);
    const itemMatch = typeof r.item === 'string' ? /^(\/\S*\/\{[^/{}]+\})$/.exec(r.item.trim()) : null;
    if (r.item !== undefined && !itemMatch) problems.push(`${where}: "item" must be the path of one resource, with the id as its last segment, for example "/fabric/v4/metros/{metroCode}"`);
    if (r.item !== undefined && r.collection !== undefined) problems.push(`${where}: has "item" and "collection". Use "item" for a resource that the spec reads, and "collection" for a resource that a POST creates`);
    if (r.collection === undefined && r.item === undefined && r.key === undefined) problems.push(`${where}: needs "item" (the path of one resource), "collection" (the POST operation that creates the resources), or "key" (the property that holds the id of each seed, for a list that has no resource path)`);
    if (r.key !== undefined && key === undefined) problems.push(`${where}: "key" must be a property name`);
    const seed = parseSeed(`${where}.seed`, r.seed, problems, r.collection !== undefined || r.item !== undefined);
    const lists = parseLists(`${where}.lists`, r.lists, problems);
    if (r.stateProperty !== undefined && typeof r.stateProperty !== 'string') problems.push(`${where}: "stateProperty" must be a string`);
    if (r.stateProperty === '' || r.stateProperty === '/') problems.push(`${where}: "stateProperty" must be a property name or a JSON pointer, for example "state" or "/operation/status"`);
    if (r.onCreate !== undefined && !isObj(r.onCreate)) problems.push(`${where}: "onCreate" must be a mapping of values`);
    if (r.defaults !== undefined && !isObj(r.defaults)) problems.push(`${where}: "defaults" must be a mapping of values`);
    const compute = parseCompute(`${where}.compute`, r.compute, problems);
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
        const after = rule.after;
        const reads = isObj(after) ? after.reads : undefined;
        const duration = isObj(after) ? after.duration : undefined;
        if (!isObj(after) || Object.keys(after).length !== 1 || (reads === undefined) === (duration === undefined)) {
          problems.push(`${rw}.after: must be { reads: <whole number of 0 or more> } or { duration: <time, for example 90s> }`);
        } else if (reads !== undefined) {
          if (typeof reads !== 'number' || !Number.isInteger(reads) || reads < 0) problems.push(`${rw}.after: "reads" must be a whole number of 0 or more`);
          else parsed.after = { reads };
        } else if (typeof duration !== 'string') problems.push(`${rw}.after: "duration" must be a string such as 90s`);
        else {
          try {
            parsed.after = { durationMs: parseDuration(duration) };
          } catch (e) {
            problems.push(`${rw}.after: ${(e as Error).message}`);
          }
        }
        if (parsed.to === undefined) problems.push(`${rw}: "after" needs "to"`);
      } else if (parsed.to !== undefined) problems.push(`${rw}: "to" needs "after"`);
      lifecycle[state] = parsed;
    }
    if (m && key && (Object.keys(lifecycle).length > 0 || gone)) {
      problems.push(`${where}: "lifecycle" and "gone" do not work with "key" and "collection": the spec has no operation that reads, changes, or deletes one resource of this collection`);
    }
    if (name && (m || key || itemMatch)) {
      out.push({
        name,
        ...(m ? { collection: m[1] as string } : {}),
        ...(key ? { key } : {}),
        ...(itemMatch ? { item: itemMatch[1] as string } : {}),
        seed,
        lists,
        stateProperty: typeof r.stateProperty === 'string' ? r.stateProperty : 'state',
        onCreate: isObj(r.onCreate) ? r.onCreate : {},
        ...(isObj(r.defaults) ? { defaults: r.defaults } : {}),
        lifecycle,
        compute,
        ...(gone ? { gone } : {}),
      });
    }
  }
  return out;
}

/** The `seed` key of a `resources` entry: resources that exist when Folly starts. */
function parseSeed(where: string, raw: unknown, problems: string[], hasCollection: boolean): SeedItem[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    problems.push(`${where}: must be a list`);
    return [];
  }
  const out: SeedItem[] = [];
  for (const [i, s] of raw.entries()) {
    const w = `${where}[${i}]`;
    if (!isObj(s)) {
      problems.push(`${w}: must be a mapping with a "body"`);
      continue;
    }
    for (const k of Object.keys(s)) if (!['path', 'body'].includes(k)) problems.push(`${w}: unknown key "${k}"`);
    if (!isObj(s.body)) {
      problems.push(`${w}: needs a "body" (a mapping that has the id of the resource)`);
      continue;
    }
    if (s.path !== undefined && !isObj(s.path)) problems.push(`${w}.path: must be a mapping of path parameters`);
    if (s.path !== undefined && !hasCollection) problems.push(`${w}.path: only an entry with "collection" or "item" has parents`);
    out.push({ path: isObj(s.path) ? Object.fromEntries(Object.entries(s.path).map(([k, v]) => [k, String(v)])) : {}, body: s.body });
  }
  return out;
}

/** The `lists` key of a `resources` entry: what a list or search operation returns. */
export function parseLists(where: string, raw: unknown, problems: string[], inScenario = false): ListRule[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    problems.push(`${where}: must be a list`);
    return [];
  }
  const out: ListRule[] = [];
  for (const [i, l] of raw.entries()) {
    const w = `${where}[${i}]`;
    if (!isObj(l)) {
      problems.push(`${w}: must be a mapping`);
      continue;
    }
    for (const k of Object.keys(l)) if (!['name', 'operation', 'when', 'return', 'from', 'items'].includes(k)) problems.push(`${w}: unknown key "${k}"`);
    const operation = parseOperationRef(l.operation);
    if (!operation) problems.push(`${w}: "operation" must look like "GET /path/of/the/list" or "POST /path/of/the/search"`);
    else if (operation.method !== 'get' && operation.method !== 'post') problems.push(`${w}: a list operation is a GET or a POST`);
    const when = parseMatch(`${w}.when`, l.when, problems, true);
    const from = l.from;
    if (from !== undefined && (typeof from !== 'string' || !from.startsWith('/'))) problems.push(`${w}: "from" must be a JSON pointer to a property of the resource in the path, for example "/metros"`);
    if (from !== undefined && inScenario) problems.push(`${w}: "from" is not allowed in a scenario file`);
    if (from !== undefined && l.return !== undefined) problems.push(`${w}: has "from" and "return". Use one of them`);
    const ret = from !== undefined && l.return === undefined ? 'all' : l.return;
    if (from !== undefined) {
      // checked above
    } else if (inScenario) {
      if (!(Array.isArray(ret) && ret.length > 0 && ret.every((v) => typeof v === 'string' || typeof v === 'number'))) problems.push(`${w}: "return" must be a list of references to resources of the scenario (for example [$primary]) or of resource ids`);
    } else if (ret !== 'all' && !(Array.isArray(ret) && ret.length > 0 && ret.every((v) => typeof v === 'string' || typeof v === 'number'))) {
      problems.push(`${w}: "return" must be "all" or a list of resource ids`);
    }
    if (l.items !== undefined && !(typeof l.items === 'string' && (l.items === '' || l.items.startsWith('/')))) problems.push(`${w}: "items" must be a JSON pointer to the list in the response, for example "/data"`);
    if (operation && (ret === 'all' || Array.isArray(ret))) {
      out.push({
        name: typeof l.name === 'string' ? l.name : refText(operation),
        operation,
        ...(when ? { when } : {}),
        return: ret === 'all' ? 'all' : (ret as Array<string | number>).map(String),
        ...(typeof from === 'string' && from.startsWith('/') ? { from } : {}),
        ...(typeof l.items === 'string' ? { items: l.items } : {}),
      });
    }
  }
  return out;
}

/** A `match` rule: values of the body (JSON pointers), the query, and the headers. A value `{ regex: <pattern> }` is a regular expression. */
export function parseMatch(where: string, raw: unknown, problems: string[], allowPath = false): MatchRule | undefined {
  if (raw === undefined) return undefined;
  if (!isObj(raw)) {
    problems.push(`${where}: must be a mapping with "body", "query", or "header"`);
    return undefined;
  }
  const parts = allowPath ? (['body', 'query', 'header', 'path'] as const) : (['body', 'query', 'header'] as const);
  for (const k of Object.keys(raw)) if (!(parts as readonly string[]).includes(k)) problems.push(allowPath || k !== 'path' ? `${where}: unknown key "${k}"` : `${where}: "path" is not allowed in the match rule of a scenario`);
  const match: MatchRule = {};
  for (const part of parts) {
    const value = raw[part];
    if (value === undefined) continue;
    if (!isObj(value) || Object.keys(value).length === 0) problems.push(`${where}.${part}: must be a mapping with at least one entry`);
    else if (part === 'body' && Object.keys(value).some((k) => !k.startsWith('/'))) problems.push(`${where}.body: the keys are JSON pointers, for example "/name"`);
    else {
      const entries = Object.entries(value).map(([k, v]) => {
        const re = readRegex(`${where}.${part}.${k}`, v, problems);
        return [k, re ?? (part === 'body' ? v : String(v))] as const;
      });
      (match as Record<string, unknown>)[part] = Object.fromEntries(entries);
    }
  }
  if (Object.keys(match).length === 0) problems.push(`${where}: needs ${allowPath ? '"body", "query", "header", or "path"' : '"body", "query", or "header"'}`);
  return match;
}

function parseCompute(where: string, raw: unknown, problems: string[]): ComputeRule[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    problems.push(`${where}: must be a list`);
    return [];
  }
  const out: ComputeRule[] = [];
  for (const [i, c] of raw.entries()) {
    const w = `${where}[${i}]`;
    if (!isObj(c)) {
      problems.push(`${w}: must be a mapping`);
      continue;
    }
    for (const k of Object.keys(c)) if (!['each', 'from', 'copy', 'lookup', 'table', 'generate', 'at', 'seeds', 'by'].includes(k)) problems.push(`${w}: unknown key "${k}"`);
    if (c.at !== undefined) {
      const pointers = isObj(c.copy) && Object.keys(c.copy).length > 0 && Object.values(c.copy).every((v) => typeof v === 'string' && v.startsWith('/'));
      if (c.each !== undefined || c.from !== undefined || c.table !== undefined || c.generate !== undefined) problems.push(`${w}: a rule with "at" has no "each", "from", "table", or "generate"`);
      else if (typeof c.at !== 'string' || !c.at.startsWith('/') || typeof c.lookup !== 'string' || typeof c.seeds !== 'string' || typeof c.by !== 'string' || !pointers) {
        problems.push(`${w}: "at" is a JSON pointer to an object, "lookup" is a property of that object, "seeds" is the name of a resources entry with seeds, "by" is a property of its seeds, and "copy" maps property names to JSON pointers in a seed`);
      } else out.push({ at: c.at, lookup: c.lookup, seeds: c.seeds, by: c.by, copy: c.copy as Record<string, string> });
      continue;
    }
    if (c.seeds !== undefined || c.by !== undefined) {
      problems.push(`${w}: "seeds" and "by" need "at"`);
      continue;
    }
    if (typeof c.each !== 'string' || !c.each.startsWith('/')) {
      problems.push(`${w}: "each" must be a JSON pointer to a list, for example "/metros"`);
      continue;
    }
    const rule: ComputeRule = { each: c.each };
    const hasFrom = c.from !== undefined || c.copy !== undefined;
    if (hasFrom) {
      const pointers = isObj(c.copy) && Object.keys(c.copy).length > 0 && Object.values(c.copy).every((v) => typeof v === 'string' && (v === '' || v.startsWith('/')));
      if (typeof c.from !== 'string' || !c.from.startsWith('/') || !pointers) problems.push(`${w}: "from" is a JSON pointer to a list, and "copy" maps property names to JSON pointers in each item of that list`);
      else {
        rule.from = c.from;
        rule.copy = c.copy as Record<string, string>;
      }
    }
    const hasLookup = c.lookup !== undefined || c.table !== undefined;
    if (hasLookup) {
      if (typeof c.lookup !== 'string' || !isObj(c.table) || !Object.values(c.table).every(isObj)) problems.push(`${w}: "lookup" is a property name, and "table" is a mapping of keys to mappings of values`);
      else {
        rule.lookup = c.lookup;
        rule.table = c.table as Record<string, Record<string, unknown>>;
      }
    }
    if (c.generate !== undefined) {
      if (typeof c.generate !== 'string') problems.push(`${w}: "generate" must be a property name`);
      else rule.generate = c.generate;
    }
    if (!hasLookup && !hasFrom && c.generate === undefined) problems.push(`${w}: needs "from" with "copy", "lookup" with "table", or "generate"`);
    out.push(rule);
  }
  return out;
}

function parseFixed(raw: unknown, problems: string[]): FixedResponse[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    problems.push('fixed: must be a list');
    return [];
  }
  const out: FixedResponse[] = [];
  for (const [i, f] of raw.entries()) {
    const where = `fixed[${i}]`;
    if (!isObj(f)) {
      problems.push(`${where}: must be a mapping`);
      continue;
    }
    for (const k of Object.keys(f)) if (!['name', 'operation', 'status', 'headers', 'body'].includes(k)) problems.push(`${where}: unknown key "${k}"`);
    const operation = parseOperationRef(f.operation);
    if (!operation) problems.push(`${where}: "operation" must look like "GET /path/of/the/operation"`);
    if (f.status !== undefined && (typeof f.status !== 'number' || !Number.isInteger(f.status) || f.status < 100 || f.status > 599)) problems.push(`${where}: "status" must be a status code`);
    if (f.headers !== undefined && !isObj(f.headers)) problems.push(`${where}: "headers" must be a mapping`);
    if (f.body === undefined) problems.push(`${where}: needs a "body"`);
    if (operation && f.body !== undefined) {
      out.push({
        name: typeof f.name === 'string' ? f.name : refText(operation),
        operation,
        status: typeof f.status === 'number' ? f.status : 200,
        headers: isObj(f.headers) ? Object.fromEntries(Object.entries(f.headers).map(([k, v]) => [k, String(v)])) : {},
        body: f.body,
      });
    }
  }
  return out;
}

/** The `tokens` key: the operations that issue tokens. */
function parseTokens(raw: unknown, problems: string[]): OperationRef[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    problems.push('tokens: must be a list');
    return [];
  }
  const out: OperationRef[] = [];
  for (const [i, t] of raw.entries()) {
    const where = `tokens[${i}]`;
    if (!isObj(t)) {
      problems.push(`${where}: must be a mapping with an "operation"`);
      continue;
    }
    for (const k of Object.keys(t)) if (k !== 'operation') problems.push(`${where}: unknown key "${k}"`);
    const operation = parseOperationRef(t.operation);
    if (!operation) problems.push(`${where}: "operation" must look like "POST /oauth2/v1/token"`);
    else if (operation.method !== 'post') problems.push(`${where}: a token operation is a POST`);
    else out.push(operation);
  }
  return out;
}
