import { readPointer, writePointer } from '../scenario/expressions.js';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Find the list in the body of a success response. `explicit` is a JSON pointer from the configuration.
 * Without it, the body is the list when it is an array. Otherwise the list is `/data`, or else the first property that is an array.
 * Returns the JSON pointer ("" for the whole body), or undefined when there is no list.
 */
export function findListPointer(body: unknown, explicit?: string): string | undefined {
  if (explicit !== undefined) return Array.isArray(readPointer(body, explicit)) ? explicit : undefined;
  if (Array.isArray(body)) return '';
  if (!isObj(body)) return undefined;
  if (Array.isArray(body.data)) return '/data';
  const first = Object.entries(body).find(([, v]) => Array.isArray(v));
  return first ? `/${first[0].replace(/~/g, '~0').replace(/\//g, '~1')}` : undefined;
}

const whole = (v: unknown): number | undefined => {
  const n = Number(Array.isArray(v) ? v[0] : v);
  return Number.isInteger(n) && n >= 0 ? n : undefined;
};

/**
 * Put the resources in the list of an example body. Folly honors `offset` and `limit` of the query. A `pagination` object
 * of the body gets the real `total` (and `offset` and `limit`, if the example has them). The order is the order of `items`.
 */
export function fillList(example: unknown, pointer: string, items: Obj[], query: Record<string, unknown> | undefined): unknown {
  const offset = whole(query?.offset) ?? 0;
  const limit = whole(query?.limit);
  const page = items.slice(offset, limit === undefined ? undefined : offset + limit);
  if (pointer === '') return page;
  const body = structuredClone(example) as Obj;
  writePointer(body, pointer, page);
  const pagination = body.pagination;
  if (isObj(pagination)) {
    pagination.total = items.length;
    if ('offset' in pagination) pagination.offset = offset;
    if ('limit' in pagination && limit !== undefined) pagination.limit = limit;
    delete pagination.next;
    delete pagination.previous;
  }
  return body;
}
