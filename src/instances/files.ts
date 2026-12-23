import { readFile, readdir, stat } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parse as parseYaml } from 'yaml';
import type { ListRule } from '../mock-rules.js';
import { ScenarioError } from '../scenario/errors.js';
import { parseLists, parseMatch, parseResources } from '../scenario/config.js';
import type { MatchRule } from '../match.js';
import type { ResourceBehavior } from '../state/behavior.js';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A reference to a resource of a scenario: `$primary`, or `$primary.location.metroCode` for a property of it. */
export const REFERENCE = /^\$([A-Za-z_][A-Za-z0-9_-]*)((?:\.[A-Za-z0-9_-]+)*)$/;

export type FaultRole = 'create' | 'read' | 'update' | 'delete';

/** Some requests for the resource in a slot fail with a status that the operation documents. */
export interface SlotFault {
  on: FaultRole;
  /** A status that the operation documents. Default: the lowest documented 4xx other than 401 and 403, or else the lowest 5xx. */
  status?: number;
  /** Only the requests that satisfy this rule count. It can use references to the slots of the instance. */
  when?: MatchRule;
  /** The first N requests that count do not fail. Default: 0. */
  skip: number;
  /** After that, this many requests fail. Default: every request fails. */
  times?: number;
}

/** One place in a scenario that a create request fills with a resource. The name is the one that the user chose. */
export interface ScenarioSlot {
  name: string;
  /** The lifecycle and the computed values of the resource in this slot. `behavior.collection` is the `POST` path of the create operation. */
  behavior: ResourceBehavior;
  faults: SlotFault[];
  /** Which create requests this slot takes. A value `$other.property` is the value of a property of another slot of the same instance. */
  when?: MatchRule;
}

/** A scenario file: the mocks for one set of related requests. */
export interface ScenarioDef {
  name: string;
  file: string;
  /** In the order of the file. The first slot is the one that starts an instance. */
  slots: ScenarioSlot[];
  lists: ListRule[];
  /** The ids of the Arazzo workflows that the scenario follows. The coverage analysis reports how much of each workflow the exchanges of the scenario covered. */
  implements: string[];
}

export function parseScenarioFile(text: string, file: string): ScenarioDef {
  const problems: string[] = [];
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (e) {
    throw new ScenarioError(`${file} is not valid YAML: ${(e as Error).message}`);
  }
  if (!isObj(raw)) throw new ScenarioError(`${file} must be a YAML mapping`);
  for (const k of Object.keys(raw)) if (!['name', 'implements', 'resources', 'lists'].includes(k)) problems.push(`unknown key "${k}"`);
  const name = typeof raw.name === 'string' && /^[A-Za-z0-9_-]+$/.test(raw.name) ? raw.name : undefined;
  if (!name) problems.push('"name" is required and may contain letters, digits, "_" and "-"');

  const claimed = raw.implements === undefined ? [] : Array.isArray(raw.implements) ? raw.implements : [raw.implements];
  if (!claimed.every((v) => typeof v === 'string' && v !== '')) problems.push('"implements" must be a workflow id, or a list of workflow ids');
  const slots: ScenarioSlot[] = [];
  if (!isObj(raw.resources) || Object.keys(raw.resources).length === 0) problems.push('"resources" must be a mapping with at least one slot (a name that you choose, and the resource that goes in it)');
  for (const [slotName, def] of Object.entries(isObj(raw.resources) ? raw.resources : {})) {
    const where = `resources.${slotName}`;
    if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(slotName)) problems.push(`${where}: a slot name starts with a letter or "_", and may contain letters, digits, "_" and "-"`);
    if (!isObj(def)) {
      problems.push(`${where}: must be a mapping`);
      continue;
    }
    for (const k of Object.keys(def)) if (!['collection', 'when', 'faults', 'stateProperty', 'onCreate', 'defaults', 'lifecycle', 'gone', 'compute'].includes(k)) problems.push(`${where}: unknown key "${k}"`);
    if (typeof def.collection !== 'string') problems.push(`${where}: needs "collection" (the POST operation that creates the resource)`);
    const when = parseMatch(`${where}.when`, def.when, problems, true);
    const faults = parseSlotFaults(`${where}.faults`, def.faults, problems);
    const { when: _when, faults: _faults, ...entry } = def;
    const [behavior] = parseResources([{ ...entry, name: `${name ?? 'scenario'}.${slotName}` }], problems);
    if (behavior) slots.push({ name: slotName, behavior, faults, ...(when ? { when } : {}) });
  }

  const lists = parseLists('lists', raw.lists, problems, true);
  const slotNames = new Set(slots.map((s) => s.name));
  const check = (where: string, value: unknown) => {
    const walk = (v: unknown): void => {
      if (typeof v === 'string') {
        const m = REFERENCE.exec(v);
        if (m && !slotNames.has(m[1] as string)) problems.push(`${where}: the reference ${v} names no slot. The slots are: ${[...slotNames].join(', ')}`);
      } else if (v instanceof RegExp) return;
      else if (Array.isArray(v)) v.forEach(walk);
      else if (isObj(v)) Object.values(v).forEach(walk);
    };
    walk(value);
  };
  for (const s of slots) {
    check(`resources.${s.name}.when`, s.when);
    for (const [i, fault] of s.faults.entries()) check(`resources.${s.name}.faults[${i}].when`, fault.when);
  }
  for (const [i, l] of lists.entries()) {
    check(`lists[${i}].when`, l.when);
    const refs = Array.isArray(l.return) ? l.return.filter((v) => v.startsWith('$')) : [];
    if (refs.length === 0) problems.push(`lists[${i}].return: needs at least one reference to a slot (for example $primary), so that Folly knows which kind of resource the list holds`);
    for (const r of refs) {
      const m = REFERENCE.exec(r);
      if (!m || m[2]) problems.push(`lists[${i}].return: "${r}" must be a reference to a whole resource, for example $primary`);
      else if (!slotNames.has(m[1] as string)) problems.push(`lists[${i}].return: the reference ${r} names no slot. The slots are: ${[...slotNames].join(', ')}`);
    }
    const collections = new Set(refs.map((r) => slots.find((s) => s.name === REFERENCE.exec(r)?.[1])?.behavior.collection));
    if (collections.size > 1) problems.push(`lists[${i}].return: the references name resources of more than one collection. A list holds one kind of resource`);
  }
  // A slot that another slot cannot tell apart would never be chosen.
  for (const [i, a] of slots.entries()) {
    for (const b of slots.slice(i + 1)) {
      if (a.behavior.collection === b.behavior.collection && isDeepStrictEqual(a.when, b.when)) {
        problems.push(`the slots "${a.name}" and "${b.name}" take the same create requests (${a.behavior.collection}${a.when ? ' with the same "when"' : ' with no "when"'}) in the same order. Give them different "when" rules, or leave "when" out of both so they fill in the order of the requests`);
      }
    }
  }
  if (problems.length) throw new ScenarioError(`${file} is not a valid scenario file`, problems);
  return { name: name as string, file, slots, lists, implements: claimed.filter((v): v is string => typeof v === 'string') };
}

function parseSlotFaults(where: string, raw: unknown, problems: string[]): SlotFault[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    problems.push(`${where}: must be a list`);
    return [];
  }
  const out: SlotFault[] = [];
  const whole = (v: unknown, min: number) => typeof v === 'number' && Number.isInteger(v) && v >= min;
  for (const [i, f] of raw.entries()) {
    const w = `${where}[${i}]`;
    if (!isObj(f)) {
      problems.push(`${w}: must be a mapping`);
      continue;
    }
    for (const k of Object.keys(f)) if (!['on', 'status', 'when', 'skip', 'times'].includes(k)) problems.push(`${w}: unknown key "${k}"`);
    const on = f.on;
    if (on !== 'create' && on !== 'read' && on !== 'update' && on !== 'delete') problems.push(`${w}: "on" must be create, read, update, or delete`);
    if (f.status !== undefined && !(whole(f.status, 400) && (f.status as number) <= 599)) problems.push(`${w}: "status" must be a status code from 400 to 599`);
    if (f.skip !== undefined && !whole(f.skip, 0)) problems.push(`${w}: "skip" must be a whole number of 0 or more`);
    if (f.times !== undefined && !whole(f.times, 1)) problems.push(`${w}: "times" must be a whole number of 1 or more`);
    const when = parseMatch(`${w}.when`, f.when, problems, true);
    if (on === 'create' || on === 'read' || on === 'update' || on === 'delete') {
      out.push({
        on,
        ...(typeof f.status === 'number' ? { status: f.status } : {}),
        ...(when ? { when } : {}),
        skip: typeof f.skip === 'number' ? f.skip : 0,
        ...(typeof f.times === 'number' ? { times: f.times } : {}),
      });
    }
  }
  return out;
}

/** Read scenario files. A directory gives every `.yaml` and `.yml` file in it, in the order of their names. */
export async function loadScenarioFiles(paths: string[]): Promise<ScenarioDef[]> {
  const files: string[] = [];
  for (const path of paths) {
    let info;
    try {
      info = await stat(path);
    } catch {
      throw new ScenarioError(`Cannot read the scenario path ${path}`);
    }
    if (info.isDirectory()) {
      const names = (await readdir(path)).filter((n) => ['.yaml', '.yml'].includes(extname(n))).sort();
      files.push(...names.map((n) => join(path, n)));
    } else files.push(resolve(path));
  }
  const out: ScenarioDef[] = [];
  const seen = new Map<string, string>();
  for (const file of files) {
    const def = parseScenarioFile(await readFile(file, 'utf8'), file);
    const other = seen.get(def.name);
    if (other) throw new ScenarioError(`The scenario name "${def.name}" is in ${other} and in ${file}`);
    seen.set(def.name, file);
    out.push(def);
  }
  return out;
}
