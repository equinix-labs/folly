import { UNKNOWN, readPointer, writePointer } from '../scenario/expressions.js';
import type { ListRule, SeedItem } from '../mock-rules.js';

/** The word for the end of a lifecycle: the resource is gone, and a read gets a 404. */
export const GONE = 'gone';

/** What happens to a resource while it is in one state. */
export interface StateRule {
  /**
   * Move to `to` after clients read the resource `reads` times in this state (reads in this state, not reads in all),
   * or after the resource has been in this state for `durationMs`. A rule has one of the two.
   */
  after?: { reads?: number; durationMs?: number };
  to?: string;
  /** The state after a delete. Without it, the delete works as the store does for a resource without a lifecycle. */
  onDelete?: string;
  /** The state after a PATCH or a PUT. */
  onUpdate?: string;
}

/**
 * How the resources of one collection behave. The states are values of a property of the resource
 * (`state` by default). Folly keeps the request values and the id, as the store does for any resource.
 */
export interface ResourceBehavior {
  name: string;
  /** The path of the collection that a POST fills, for example `/fabric/v4/routeAggregations`. Absent for an entry that has `item` (Folly sets it from the item path at start), or only seeds and lists. */
  collection?: string;
  /**
   * The property that holds the id. With `item`: an override, for when Folly cannot find the property in the spec. With `collection`: the
   * collection has no item path in the spec (for example notes), and Folly keeps its resources by this property. With neither: the entry has
   * seeds and lists only (for example accounts), and this is the property of each seed that holds its id.
   */
  key?: string;
  /**
   * The path of one resource that the spec reads, for example `/fabric/v4/metros/{metroCode}`. The resource needs no create operation:
   * seeds fill it. Folly derives the collection from the path. `key` names the id property when Folly cannot find it.
   */
  item?: string;
  /** Resources that exist when Folly starts. */
  seed: SeedItem[];
  /** What the list and search operations return. */
  lists: ListRule[];
  /** The property that holds the state: a name at the top level of the resource (`state`), or a JSON pointer (`/operation/equinixStatus`). */
  stateProperty: string;
  /** Values that a new resource gets, in the create response and in the stored resource. Objects merge with the values of the request. Other values replace them. */
  onCreate: Record<string, unknown>;
  /** Values that a new resource gets only when the request does not send them. Objects merge. */
  defaults?: Record<string, unknown>;
  lifecycle: Record<string, StateRule>;
  /** Values that the API computes from the request. Folly adds them to a new resource, and to a resource after a PUT or a PATCH. */
  compute: ComputeRule[];
  /** What a read of a resource that is gone gets: the 404 of the spec, with this error code in the first error. */
  gone?: { errorCode?: string };
}

/** The JSON pointer of the state property: `state` is `/state`, and a pointer stays as it is. */
export function statePointer(stateProperty: string): string {
  return stateProperty.startsWith('/') ? stateProperty : `/${stateProperty.replace(/~/g, '~0').replace(/\//g, '~1')}`;
}

/**
 * The state of a resource after the reads and the time that are due, the count of reads in that state, and the time at which it
 * entered that state (`since`, in the clock of `now`). Pure: it changes nothing.
 */
export function advance(
  behavior: ResourceBehavior,
  current: { state: unknown; reads: number; gone: boolean; since?: number },
  now = 0,
): { state: unknown; reads: number; gone: boolean; since: number } {
  let { state, reads, gone } = current;
  let since = current.since ?? now;
  // A lifecycle that has a cycle of `after` rules with 0 reads would never end: stop after a fixed number of moves.
  for (let moves = 0; !gone && moves < 32; moves++) {
    const rule = typeof state === 'string' ? behavior.lifecycle[state] : undefined;
    if (!rule?.after || rule.to === undefined) break;
    const byReads = rule.after.reads !== undefined && reads >= rule.after.reads;
    const byTime = rule.after.durationMs !== undefined && now - since >= rule.after.durationMs;
    if (!byReads && !byTime) break;
    // A move by time happens at the exact time that the duration ends, so a chain of timed states does not depend on when a client reads.
    since = byTime ? since + (rule.after.durationMs as number) : now;
    if (rule.to === GONE) gone = true;
    else state = rule.to;
    reads = 0;
  }
  return { state, reads, gone, since };
}

/**
 * A value that the API computes. `each` is a JSON pointer to a list in the resource.
 * With `from` and `copy`, Folly first builds the list: `from` is a JSON pointer to another list in the resource, and `copy` maps
 * a property name to a JSON pointer inside each item of that list. Each item of `from` gives one new item, and equal items count once.
 * For every item of the list `each`:
 * - `lookup` and `table`: the property `lookup` of the item is a key of `table`, and the values of that entry go into the item.
 * - `generate`: the property of this name gets a new UUID when the item has no value for it.
 */
export interface ComputeRule {
  /** A list in the resource. A rule with `at` has no `each`. */
  each?: string;
  /**
   * `at`, `lookup`, `seeds`, `by`, and `copy` set values of one object from seeded data. `at` is a JSON pointer to an object in the
   * resource, and `lookup` is a property of that object. `seeds` is the name of a `resources` entry that has seeds, and `by` is the
   * property of a seed. The seed with `by` equal to the value of `lookup` gives the values: `copy` maps a property name of the
   * object to a JSON pointer in the seed. No seed that matches, or no value in the object: the object does not change.
   */
  at?: string;
  seeds?: string;
  by?: string;
  from?: string;
  copy?: Record<string, string>;
  lookup?: string;
  table?: Record<string, Record<string, unknown>>;
  generate?: string;
}

/** Add the computed values to the resource body. */
export function applyCompute(
  rules: ComputeRule[],
  body: Record<string, unknown>,
  newId: () => string,
  seedsOf: (name: string) => Record<string, unknown>[] = () => [],
): void {
  for (const rule of rules) {
    if (rule.at !== undefined) {
      const target = readPointer(body, rule.at);
      if (typeof target !== 'object' || target === null || Array.isArray(target)) continue;
      const object = target as Record<string, unknown>;
      const value = object[rule.lookup as string];
      if (value === undefined || value === null) continue;
      const seed = seedsOf(rule.seeds as string).find((candidate) => String(candidate[rule.by as string]) === String(value));
      if (!seed) continue;
      for (const [property, pointer] of Object.entries(rule.copy as Record<string, string>)) {
        const copied = readPointer(seed, pointer);
        if (copied !== UNKNOWN) object[property] = structuredClone(copied);
      }
      continue;
    }
    if (rule.each === undefined) continue;
    if (rule.from && rule.copy) {
      const source = readPointer(body, rule.from);
      if (Array.isArray(source)) {
        const built: Record<string, unknown>[] = [];
        const seen = new Set<string>();
        for (const sourceItem of source) {
          const item: Record<string, unknown> = {};
          for (const [property, pointer] of Object.entries(rule.copy)) {
            const value = readPointer(sourceItem, pointer);
            if (value !== UNKNOWN) item[property] = value;
          }
          const key = JSON.stringify(item);
          if (Object.keys(item).length > 0 && !seen.has(key)) {
            seen.add(key);
            built.push(item);
          }
        }
        writePointer(body, rule.each, built);
      }
    }
    const items = readPointer(body, rule.each);
    if (items === UNKNOWN || !Array.isArray(items)) continue;
    for (const item of items) {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) continue;
      const target = item as Record<string, unknown>;
      if (rule.lookup && rule.table) {
        const entry = rule.table[String(target[rule.lookup])];
        if (entry) Object.assign(target, structuredClone(entry));
      }
      if (rule.generate && (target[rule.generate] === undefined || target[rule.generate] === null)) target[rule.generate] = newId();
    }
  }
}
