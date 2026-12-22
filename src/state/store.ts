import { randomInt, randomUUID } from 'node:crypto';
import jsonPatch from 'fast-json-patch';
import type { Operation } from 'fast-json-patch';
import { extractPathParams } from '../path.js';
import { UNKNOWN, readPointer, writePointer } from '../scenario/expressions.js';
import type { IHttpOperation, IHttpRequest, IHttpResponse } from '../prism.js';
import { ScenarioError } from '../scenario/errors.js';
import { GONE, advance, applyCompute, statePointer } from './behavior.js';
import type { ResourceBehavior } from './behavior.js';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const clone = <T>(v: T): T => structuredClone(v);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type Role = 'create' | 'read' | 'update' | 'replace' | 'delete';

/**
 * A kind of resource: a collection that a POST operation creates resources in, and the path of one
 * resource (the collection path and one more path parameter).
 */
export interface ResourceKind {
  specName: string;
  /** The collection path, for example `/fabric/v4/routers`. */
  collectionPath: string;
  /**
   * The path of one resource, for example `/fabric/v4/routers/{routerId}`. Absent for a collection that the spec gives no path for one
   * resource (for example notes): Folly keeps such resources, but a client can only create them and list them.
   */
  itemPath?: string;
  /** The path parameter that holds the id, for example `routerId`. For a collection with no item path: the property that holds the id. */
  idParam: string;
  /** The format of the id, from the schema of the path parameter. */
  idFormat: 'uuid' | 'integer' | 'string';
  /** The `POST` operation that creates a resource. Absent for a resource that only seeds fill (for example a metro). */
  createOp?: IHttpOperation;
  /** The property of the resource that holds the id. Folly finds it in a sample of the read response (or else the create response). */
  idProperty?: string;
  /** The property of the create response that holds the id. Some APIs send the id only in the `Location` header. */
  createIdProperty?: string;
  /** A sample of the read response (the representation of a resource). The stored resources start from it. */
  readBase?: Record<string, unknown>;
  /**
   * The status of the create response that has the id property. An operation can document more than
   * one success status, and only one of them (for example 201) is the created resource.
   */
  createStatus?: number;
  /**
   * What a delete does when the resource has a state property and the spec lists a deleted state
   * (for example `state: DEPROVISIONED`). The resource stays readable with that state, as in the real API.
   * Without it, a deleted resource is gone, and a read gets a 404.
   */
  deleteState?: { property: string; value: string };
}

export type ShapeResult =
  /** The body to send, and headers to add. Call `commit` when Folly sends the response. For a create, `createdId` is the id of the new resource. */
  | { body: unknown; commit: () => void; headers?: Record<string, string>; createdId?: string }
  /** No such resource. */
  | { notFound: true; errorCode?: string }
  /** The request cannot change the resource, for example a patch with a path that does not exist. */
  | { invalid: string };

export interface ShapeOptions {
  /**
   * The request belongs to a scenario. The flow decides what exists, so a read or a change of a
   * resource that Folly does not know gets the body from the spec example.
   */
  scenario: boolean;
  /** For a create: the lifecycle of the scenario slot that takes the new resource. It replaces the lifecycle of the collection. */
  behavior?: ResourceBehavior;
  /** The number of schema violations in a response body. */
  violations: (body: unknown) => number;
}

interface Resource {
  body: Obj;
  deleted: boolean;
  /** Starts at 1. Each update or replace adds 1. A response with a documented ETag header carries it. */
  revision: number;
  /** For a resource with a lifecycle: the reads in the current state. */
  readsInState: number;
  /** For a resource with a lifecycle: the time at which the resource entered its current state. */
  since: number;
  /** The lifecycle of the scenario slot that owns the resource. It replaces the lifecycle of the collection. */
  behavior?: ResourceBehavior;
  /** For a resource with a lifecycle: the lifecycle has ended, and a read gets a 404. */
  gone: boolean;
  /** The values of the path parameters of the collection that holds the resource (its parents). */
  scope: Record<string, string>;
}

/** An entry with seeds and lists but no collection: the resources that exist because the configuration says so. */
interface SeedOnly {
  key: string;
  items: Map<string, Obj>;
}

const pathParams = (template: string) => [...template.matchAll(/\{([^}]+)\}/g)].map((m) => m[1] as string);

/** The ETag header of a response, when the spec documents one: the revision of the resource. */
function etagHeader(response: IHttpResponse, resource: Resource, revision = resource.revision): Record<string, string> | undefined {
  const name = Object.keys(response.headers ?? {}).find((k) => k.toLowerCase() === 'etag');
  return name === undefined ? undefined : { [name]: String(revision) };
}

/** `{name}` and `[name]` become the same key for every concrete path. */
const key = (spec: string, path: string, method?: string) => `${spec}:${method ? `${method} ` : ''}${path}`;

function paramFormat(operations: IHttpOperation[], itemPath: string, name: string): ResourceKind['idFormat'] {
  for (const op of operations) {
    if (op.path !== itemPath) continue;
    const schema = op.request?.path?.find((p) => p.name === name)?.schema as { type?: string; format?: string } | undefined;
    if (schema?.format === 'uuid') return 'uuid';
    if (schema?.type === 'integer' || schema?.type === 'number') return 'integer';
  }
  return 'string';
}

/** States that mean "deleted", best first. */
const DELETED_STATES = [/^DEPROVISIONED$/i, /^DELETED$/i, /^TERMINATED$/i, /^REMOVED$/i, /^DECOMMISSIONED$/i, /^CANCEL+ED$/i];

export type JsonSchema = { properties?: Record<string, JsonSchema & { enum?: unknown[] }>; allOf?: JsonSchema[]; enum?: unknown[] };

/** The properties of a schema, with the properties of its `allOf` members. */
export function schemaProperties(schema: JsonSchema | undefined): Record<string, JsonSchema & { enum?: unknown[] }> {
  if (!schema) return {};
  return Object.assign({}, ...(schema.allOf ?? []).map(schemaProperties), schema.properties ?? {});
}

/** Find a state property of the resource, and the value that the spec lists for a deleted resource. */
function deleteStateOf(operations: IHttpOperation[], itemPath: string): ResourceKind['deleteState'] {
  const get = operations.find((o) => o.path === itemPath && o.method === 'get');
  const content = get?.responses.find((r) => /^2/.test(r.code))?.contents?.find((c) => c.mediaType.includes('json'));
  const properties = schemaProperties(content?.schema as JsonSchema | undefined);
  for (const property of ['state', 'status']) {
    const values = (properties[property]?.enum ?? []).filter((v): v is string => typeof v === 'string');
    for (const pattern of DELETED_STATES) {
      const value = values.find((v) => pattern.test(v));
      if (value) return { property, value };
    }
  }
  return undefined;
}

/** Find the collections that a POST operation fills, and that have an item path with one parameter. */
export function discoverKinds(specName: string, operations: IHttpOperation[]): ResourceKind[] {
  const kinds: ResourceKind[] = [];
  for (const create of operations.filter((o) => o.method === 'post')) {
    const hasBody = create.responses.some((r) => /^2/.test(r.code) && r.contents?.some((c) => c.mediaType.includes('json')));
    if (!hasBody) continue;
    // The item path must have an operation that reads, changes, or deletes the resource. A path with only a POST
    // (for example a file upload to a device) is not a resource.
    const itemPaths = new Set(
      operations
        .filter((o) => o.path.startsWith(`${create.path}/{`) && /^\/\{[^/}]+\}$/.test(o.path.slice(create.path.length)))
        .filter((o) => ['get', 'put', 'patch', 'delete'].includes(o.method))
        .map((o) => o.path),
    );
    if (itemPaths.size !== 1) continue; // none, or more than one: Folly cannot tell which one is the resource
    const itemPath = [...itemPaths][0] as string;
    const idParam = itemPath.slice(create.path.length + 2, -1);
    const deleteState = deleteStateOf(operations, itemPath);
    kinds.push({
      specName,
      collectionPath: create.path,
      itemPath,
      idParam,
      idFormat: paramFormat(operations, itemPath, idParam),
      createOp: create,
      ...(deleteState ? { deleteState } : {}),
    });
  }
  return kinds;
}

/**
 * The kind of a collection that has a POST operation, and no path for one resource. The configuration names it
 * (`collection` with `key`), because Folly cannot tell such a collection from an operation like a search.
 * Returns undefined when `operations` has no POST for the path. Throws when the POST has no JSON success response.
 */
export function collectionOnlyKind(specName: string, operations: IHttpOperation[], collectionPath: string, key: string): ResourceKind | undefined {
  const create = operations.find((o) => o.method === 'post' && o.path === collectionPath);
  if (!create) return undefined;
  if (!create.responses.some((r) => /^2/.test(r.code) && r.contents?.some((c) => c.mediaType.includes('json')))) {
    throw new Error(`POST ${collectionPath} has no JSON success response, so Folly cannot build the resource that it creates`);
  }
  return { specName, collectionPath, idParam: key, idFormat: 'string', createOp: create, idProperty: key };
}

/**
 * The kind of a resource that the spec reads and no `POST` creates (for example a metro). The configuration names its item path.
 * The collection path is the item path without its last segment. Returns undefined when `operations` has no `GET` for the path.
 * `key` is the id property, when the configuration gives it.
 */
export function itemKind(specName: string, operations: IHttpOperation[], itemPath: string, key?: string): ResourceKind | undefined {
  if (!operations.some((o) => o.method === 'get' && o.path === itemPath)) return undefined;
  const cut = itemPath.lastIndexOf('/');
  const idParam = itemPath.slice(cut + 2, -1);
  const deleteState = deleteStateOf(operations, itemPath);
  return {
    specName,
    collectionPath: itemPath.slice(0, cut),
    itemPath,
    idParam,
    idFormat: paramFormat(operations, itemPath, idParam),
    ...(key !== undefined ? { idProperty: key } : {}),
    ...(deleteState ? { deleteState } : {}),
  };
}

/** Replace `from` with `to` in every string of a JSON value. */
function rewrite(value: unknown, from: string, to: string): unknown {
  if (typeof value === 'string') return value.split(from).join(to);
  if (Array.isArray(value)) return value.map((v) => rewrite(v, from, to));
  if (isObj(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, rewrite(v, from, to)]));
  return value;
}

/** Copy the values of the request into the response. `strict` copies only the properties that the response already has. */
function overlay(target: Obj, source: unknown, strict: boolean): Obj {
  if (!isObj(source)) return target;
  for (const [k, v] of Object.entries(source)) {
    if (!(k in target)) {
      if (!strict) target[k] = clone(v);
    } else if (isObj(target[k]) && isObj(v)) overlay(target[k] as Obj, v, strict);
    else target[k] = clone(v);
  }
  return target;
}

/** Copy the values of `source` into `target`. Objects merge. Other values (and arrays) of `source` replace the values of `target`. */
function deepMerge(target: Obj, source: Obj): Obj {
  for (const [k, v] of Object.entries(source)) {
    if (isObj(v) && isObj(target[k])) deepMerge(target[k] as Obj, v);
    else target[k] = clone(v);
  }
  return target;
}

/** The state at a JSON pointer, or undefined when the resource has no value there. */
function readState(body: Obj, pointer: string): unknown {
  const value = readPointer(body, pointer);
  return value === UNKNOWN ? undefined : value;
}

/** Copy the values of `defaults` into `target`, except the values that the request body has. Objects merge. */
function fillMissing(target: Obj, defaults: Obj, request: unknown): void {
  for (const [k, v] of Object.entries(defaults)) {
    const sent = isObj(request) ? request[k] : undefined;
    if (isObj(v)) {
      if (!isObj(target[k])) target[k] = {};
      fillMissing(target[k] as Obj, v, sent);
    } else if (sent === undefined) target[k] = clone(v);
  }
}

/** RFC 7386. */
function mergePatch(target: Obj, patch: Obj): Obj {
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete target[k];
    else if (isObj(v)) target[k] = mergePatch(isObj(target[k]) ? (target[k] as Obj) : {}, v);
    else target[k] = clone(v);
  }
  return target;
}

/** A new value that looks like the example: the same length, and a digit for a digit, a letter for a letter. */
function randomLike(example: string): string {
  const hex = '0123456789abcdef';
  return [...example]
    .map((c) => {
      if (/[0-9]/.test(c)) return String(randomInt(10));
      if (/[a-f]/.test(c)) return hex[randomInt(6) + 10] as string;
      if (/[A-F]/.test(c)) return (hex[randomInt(6) + 10] as string).toUpperCase();
      return c;
    })
    .join('');
}

/** The success statuses of the create operation that have a JSON body, lowest first. */
function createStatuses(kind: ResourceKind): number[] {
  return (kind.createOp?.responses ?? [])
    .filter((r) => /^2\d\d$/.test(r.code) && r.contents?.some((c) => c.mediaType.includes('json')))
    .map((r) => Number(r.code))
    .sort((x, y) => x - y);
}

/** Find the property that holds the id in the body of a create response. */
function idPropertyOf(kind: ResourceKind, body: Obj): string | undefined {
  const link = ['href', 'self', 'url'].map((k) => body[k]).find((v) => typeof v === 'string') as string | undefined;
  if (link) {
    const hit = Object.entries(body).find(([, v]) => typeof v === 'string' && v !== '' && link.endsWith(`/${v}`));
    if (hit) return hit[0];
  }
  return ['uuid', 'id', kind.idParam].find((k) => typeof body[k] === 'string' || typeof body[k] === 'number');
}

export class ResourceStore {
  private readonly resources = new Map<ResourceKind, Map<string, Resource>>();
  private readonly byCollection = new Map<string, ResourceKind>();
  private readonly byItem = new Map<string, ResourceKind>();
  private counter = 1000;
  private readonly behaviors = new Map<ResourceKind, ResourceBehavior>();
  private readonly seedOnly = new Map<string, SeedOnly>();
  /** The bodies of the seeds of each `resources` entry, by name. A compute rule with `seeds` reads them. */
  private readonly seedBodies = new Map<string, Obj[]>();
  private readonly seedsOf = (name: string): Obj[] => this.seedBodies.get(name) ?? [];
  /**
   * Keep the kinds for which Folly finds the id property in a sample body of the create response.
   * A kind without an id property keeps no resources, so its operations return the spec example.
   */
  static async create(
    kinds: ResourceKind[],
    sample: (kind: ResourceKind, role: 'create' | 'read', status?: number) => Promise<unknown>,
    log: (message: string) => void = () => {},
    now: () => number = Date.now,
  ): Promise<ResourceStore> {
    const usable: ResourceKind[] = [];
    for (const kind of kinds) {
      if (kind.itemPath === undefined) {
        // A collection with no item path: the configuration names the id property, and the create response is the only sample.
        const status = createStatuses(kind)[0];
        const body = status === undefined ? undefined : await sample(kind, 'create', status);
        if (status === undefined) {
          log(`${kind.collectionPath}: the create operation has no JSON success status, so Folly keeps no resources for this path`);
          continue;
        }
        const key = kind.idProperty as string;
        usable.push({ ...kind, createStatus: status, ...(isObj(body) && key in body ? { createIdProperty: key } : {}) });
        continue;
      }
      // The read response is the representation of a resource. The create response can be much smaller.
      const read = await sample(kind, 'read');
      const readBase = isObj(read) ? read : undefined;
      const readIdProperty = kind.idProperty ?? (readBase ? idPropertyOf(kind, readBase) : undefined);

      const statuses = createStatuses(kind);
      let createIdProperty: string | undefined;
      let createStatus: number | undefined;
      for (const status of statuses) {
        const body = await sample(kind, 'create', status);
        const property = isObj(body) ? idPropertyOf(kind, body) : undefined;
        if (property) {
          createIdProperty = property;
          createStatus = status;
          break;
        }
      }

      const idProperty = readIdProperty ?? createIdProperty;
      if (!idProperty) {
        log(`${kind.collectionPath}: Folly cannot find the id property in a success response, so it keeps no resources for this path`);
        continue;
      }
      usable.push({
        ...kind,
        idProperty,
        createStatus: createStatus ?? statuses[0],
        ...(createIdProperty ? { createIdProperty } : {}),
        ...(readBase ? { readBase } : {}),
      });
    }
    return new ResourceStore(usable, now);
  }

  /** The status of the create response that Folly changes, if the operation creates resources that Folly keeps. */
  createStatus(spec: string, op: IHttpOperation): number | undefined {
    return this.byCollection.get(key(spec, op.path, op.method))?.createStatus;
  }

  private constructor(readonly kinds: ResourceKind[], private readonly now: () => number) {
    for (const kind of kinds) {
      this.resources.set(kind, new Map());
      if (kind.createOp) this.byCollection.set(key(kind.specName, kind.collectionPath, 'post'), kind);
      if (kind.itemPath !== undefined) this.byItem.set(key(kind.specName, kind.itemPath), kind);
    }
  }

  private roleOf(spec: string, op: IHttpOperation): { kind: ResourceKind; role: Role } | undefined {
    const created = this.byCollection.get(key(spec, op.path, op.method));
    if (created) return { kind: created, role: 'create' };
    const kind = this.byItem.get(key(spec, op.path));
    const role = ({ get: 'read', patch: 'update', put: 'replace', delete: 'delete' } as Record<string, Role>)[op.method];
    return kind && role ? { kind, role } : undefined;
  }

  private newId(kind: ResourceKind, old: unknown): string | number {
    if (kind.idFormat === 'uuid' || (typeof old === 'string' && UUID.test(old))) return randomUUID();
    if (kind.idFormat === 'integer' || typeof old === 'number') return this.counter++;
    return typeof old === 'string' && old.length > 3 ? randomLike(old) : `${kind.idParam}-${this.counter++}`;
  }

  /**
   * Keep the values that a scenario set in a response (for example `state`) on the stored resource,
   * so that a later read returns them. `id` is the id of the resource, or undefined to take it from the path.
   */
  remember(spec: string, op: IHttpOperation, request: IHttpRequest, response: IHttpResponse, sets: Array<{ pointer: string; value: unknown }>): void {
    const found = this.roleOf(spec, op);
    if (!found || sets.length === 0) return;
    const { kind, role } = found;
    const fromBody = isObj(response.body) ? response.body[kind.createIdProperty ?? (kind.idProperty as string)] : undefined;
    const id = role === 'create' ? fromBody : extractPathParams(op.path, request.url.path)[kind.idParam];
    const resource = id === undefined ? undefined : this.resources.get(kind)?.get(String(id));
    if (!resource) return;
    for (const { pointer, value } of sets) writePointer(resource.body, pointer, clone(value));
  }

  /** Give the resources of some collections a lifecycle. Throws when a collection is not one that Folly keeps resources for. */
  useBehaviors(behaviors: ResourceBehavior[]): void {
    for (const behavior of behaviors) this.seedBodies.set(behavior.name, behavior.seed.map((item) => clone(item.body)));
    for (const behavior of behaviors) {
      for (const rule of behavior.compute) {
        if (rule.seeds !== undefined && !(this.seedBodies.get(rule.seeds)?.length)) {
          throw new ScenarioError(`resources: "${behavior.name}" compute: "seeds" names "${rule.seeds}", and no resources entry of that name has seeds`);
        }
      }
      if (behavior.collection === undefined) {
        this.seedOnly.set(behavior.name, { key: behavior.key as string, items: new Map() });
        continue;
      }
      const kind = this.kinds.find((k) => k.collectionPath === behavior.collection);
      if (!kind) {
        const known = this.kinds.map((k) => k.collectionPath).join(', ');
        throw new ScenarioError(`resources: "${behavior.name}" names the collection ${behavior.collection}, and Folly keeps no resources for it. It keeps: ${known}`);
      }
      this.behaviors.set(kind, behavior);
    }
  }

  /** The operation creates, reads, changes, or deletes resources that have a lifecycle. */
  usesBehavior(spec: string, op: IHttpOperation): boolean {
    const found = this.roleOf(spec, op);
    return found !== undefined && this.behaviors.has(found.kind);
  }

  /**
   * Put the seeds in the store. `validate` returns the problems of the body of a seed (the gateway checks it against the read response
   * of the spec). Throws when a seed has no id, when two seeds have the same id, or when a seed does not match the spec.
   */
  seed(behaviors: ResourceBehavior[], validate: (kind: ResourceKind, body: Obj) => string[]): void {
    for (const behavior of behaviors) {
      const kind = behavior.collection === undefined ? undefined : this.kinds.find((k) => k.collectionPath === behavior.collection);
      const seedOnly = this.seedOnly.get(behavior.name);
      const idProperty = kind ? (kind.idProperty as string) : seedOnly?.key;
      if (idProperty === undefined) continue;
      const parents = kind ? pathParams(kind.collectionPath) : [];
      for (const [i, item] of behavior.seed.entries()) {
        const where = `resources: "${behavior.name}" seed ${i + 1}`;
        const id = item.body[idProperty];
        if ((typeof id !== 'string' && typeof id !== 'number') || id === '') {
          throw new ScenarioError(`${where} has no "${idProperty}". A seed must give ${kind ? kind.itemPath ? `the property that the URL of the resource uses (${kind.itemPath})` : `its id (${idProperty})` : 'its key'}.`);
        }
        const given = Object.keys(item.path).sort().join(', ');
        if (given !== [...parents].sort().join(', ')) {
          throw new ScenarioError(`${where} must give the path parameters of its parents: ${parents.length ? parents.join(', ') : 'none'}. It gives: ${given || 'none'}`);
        }
        if (kind) {
          const problems = validate(kind, item.body);
          if (problems.length) throw new ScenarioError(`${where} (${String(id)}) does not match the spec:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
          const store = this.resources.get(kind) as Map<string, Resource>;
          if (store.has(String(id))) throw new ScenarioError(`${where}: the id ${String(id)} is used twice`);
          store.set(String(id), { body: clone(item.body), deleted: false, revision: 1, readsInState: 0, since: this.now(), gone: false, scope: { ...item.path } });
        } else {
          const items = (seedOnly as SeedOnly).items;
          if (items.has(String(id))) throw new ScenarioError(`${where}: the id ${String(id)} is used twice`);
          items.set(String(id), clone(item.body));
        }
      }
    }
  }

  /**
   * The resources that a list rule returns. `ids` is `all`, or the ids to return (an id that does not exist, or that is gone, goes to `missing`).
   * For `all` in a collection under a parent, only the resources of the parent in the request path.
   */
  list(behavior: ResourceBehavior, op: IHttpOperation, request: IHttpRequest, ids: 'all' | string[]): { items: Obj[]; missing: string[] } {
    const items: Obj[] = [];
    const missing: string[] = [];
    const seedOnly = this.seedOnly.get(behavior.name);
    if (seedOnly) {
      for (const id of ids === 'all' ? [...seedOnly.items.keys()] : ids) {
        const body = seedOnly.items.get(id);
        if (body) items.push(clone(body));
        else missing.push(id);
      }
      return { items, missing };
    }
    const kind = this.kinds.find((k) => k.collectionPath === behavior.collection);
    const store = kind ? this.resources.get(kind) : undefined;
    if (!kind || !store) return { items, missing: ids === 'all' ? [] : ids };
    const requested = extractPathParams(op.path, request.url.path);
    const parents = pathParams(kind.collectionPath).filter((p) => p in requested);
    const visible = (resource: Resource) => this.visibleBody(kind, resource);
    if (ids === 'all') {
      for (const resource of store.values()) {
        if (parents.some((p) => resource.scope[p] !== requested[p])) continue;
        const body = visible(resource);
        if (body) items.push(body);
      }
      return { items, missing };
    }
    for (const id of ids) {
      const resource = store.get(id);
      const body = resource ? visible(resource) : undefined;
      if (body) items.push(body);
      else missing.push(id);
    }
    return { items, missing };
  }

  /** The body of a resource as a list or a derived list shows it (with the state that is due), or undefined when the resource is gone. */
  private visibleBody(kind: ResourceKind, resource: Resource): Obj | undefined {
    if (resource.gone || (resource.deleted && !kind.deleteState)) return undefined;
    const body = clone(resource.body);
    const lifecycle = resource.behavior ?? this.behaviors.get(kind);
    const pointer = lifecycle ? statePointer(lifecycle.stateProperty) : '';
    if (lifecycle && readPointer(body, pointer) !== UNKNOWN) {
      const view = advance(lifecycle, { state: readState(body, pointer), reads: resource.readsInState, gone: false, since: resource.since }, this.now());
      if (view.gone) return undefined;
      writePointer(body, pointer, view.state);
    }
    return body;
  }

  /**
   * The list that a list rule with `from` returns: the value at `pointer` of the resource that the request path names (its id is the path
   * parameter of the item path of the entry). `found` is false when that resource does not exist or is gone. A property that is not a list gives an empty list.
   */
  derive(behavior: ResourceBehavior, op: IHttpOperation, request: IHttpRequest, pointer: string): { found: boolean; items: Obj[] } {
    const kind = this.kinds.find((k) => k.collectionPath === behavior.collection);
    const id = kind ? extractPathParams(op.path, request.url.path)[kind.idParam] : undefined;
    const resource = kind && id !== undefined ? this.resources.get(kind)?.get(id) : undefined;
    const body = kind && resource ? this.visibleBody(kind, resource) : undefined;
    if (!body) return { found: false, items: [] };
    const value = readPointer(body, pointer);
    return { found: true, items: Array.isArray(value) ? value.filter(isObj).map((v) => clone(v)) : [] };
  }

  /** The create request names a parent (the collection is under the item path of another kind), and the parent does not exist or is gone. */
  private parentMissing(kind: ResourceKind, request: IHttpRequest): boolean {
    const parentItem = kind.collectionPath.slice(0, kind.collectionPath.lastIndexOf('/'));
    const parent = this.kinds.find((k) => k.specName === kind.specName && k.itemPath === parentItem);
    if (!parent) return false;
    const id = extractPathParams(kind.collectionPath, request.url.path)[parent.idParam];
    const found = id === undefined ? undefined : this.resources.get(parent)?.get(id);
    return !found || found.gone;
  }

  /** What a request does to a resource that Folly keeps: the collection, the role, and the id (absent for a create). */
  describe(spec: string, op: IHttpOperation, request: IHttpRequest): { collectionPath: string; role: Role; id?: string } | undefined {
    const found = this.roleOf(spec, op);
    if (!found) return undefined;
    if (found.role === 'create') return { collectionPath: found.kind.collectionPath, role: 'create' };
    const id = extractPathParams(op.path, request.url.path)[found.kind.idParam];
    return { collectionPath: found.kind.collectionPath, role: found.role, ...(id !== undefined ? { id } : {}) };
  }

  /** Does Folly keep resources for this collection (the path of a `POST` operation)? */
  keeps(collectionPath: string): boolean {
    return this.kinds.some((k) => k.collectionPath === collectionPath);
  }

  /** The stored body of a resource, or undefined when it does not exist or is gone. */
  peek(collectionPath: string, id: string): Obj | undefined {
    const kind = this.kinds.find((k) => k.collectionPath === collectionPath);
    const resource = kind ? this.resources.get(kind)?.get(id) : undefined;
    return resource && !resource.gone ? clone(resource.body) : undefined;
  }

  /** The number of resources of each kind that Folly keeps now. */
  count(kind: ResourceKind): number {
    return this.resources.get(kind)?.size ?? 0;
  }

  /**
   * Build the body of a response from the resources of this run. Returns undefined when the
   * operation is not an operation on a resource, or when the response is not a success response with
   * a body. A create, an update, and a delete change the store only when the caller calls `commit`.
   */
  shape(spec: string, op: IHttpOperation, request: IHttpRequest, response: IHttpResponse, options: ShapeOptions): ShapeResult | undefined {
    const found = this.roleOf(spec, op);
    if (!found || response.statusCode < 200 || response.statusCode >= 300) return undefined;
    const { kind, role } = found;
    const store = this.resources.get(kind) as Map<string, Resource>;

    if (role === 'create') {
      if (!isObj(response.body) || response.statusCode !== kind.createStatus) return undefined;
      const behavior = options.scenario ? undefined : (options.behavior ?? this.behaviors.get(kind));
      if (behavior && this.parentMissing(kind, request)) return { notFound: true };
      const idProperty = kind.idProperty as string;
      const createBase = clone(response.body);
      const readBase = kind.readBase ? clone(kind.readBase) : undefined;
      const oldReadId = readBase?.[idProperty] ?? createBase[idProperty];
      const oldCreateId = kind.createIdProperty ? createBase[kind.createIdProperty] : undefined;
      if (oldReadId === undefined && oldCreateId === undefined && kind.itemPath !== undefined) return undefined;
      const id = this.newId(kind, oldReadId ?? oldCreateId);

      const renew = (value: Obj): Obj => {
        let out: unknown = value;
        for (const old of new Set([oldReadId, oldCreateId])) {
          if (typeof old === 'string' && old.length >= 4) out = rewrite(out, old, String(id));
        }
        return out as Obj;
      };
      const build = (strict: boolean): { reply: Obj; resource: Obj } => {
        // The reply is the body of the create response. The resource is the representation that a read returns.
        // A create response that is only an id stays only an id. The request values go in the resource.
        const idOnly = Object.keys(createBase).every((k) => k === kind.createIdProperty);
        const reply = overlay(renew(createBase), request.body, strict || idOnly);
        if (kind.createIdProperty) reply[kind.createIdProperty] = id;
        const resource = overlay(deepMerge(readBase ? renew(readBase) : {}, reply), request.body, strict);
        resource[idProperty] = id;
        return { reply, resource };
      };
      // Copy all values of the request. If that adds a schema violation to the reply, copy only the properties that the example has.
      const before = options.violations(createBase);
      let built = build(false);
      if (options.violations(built.reply) > before) built = build(true);
      const { reply, resource } = built;
      if (behavior) {
        deepMerge(reply, behavior.onCreate);
        deepMerge(resource, behavior.onCreate);
        if (behavior.defaults) {
          fillMissing(reply, behavior.defaults, request.body);
          fillMissing(resource, behavior.defaults, request.body);
        }
        applyCompute(behavior.compute, resource, randomUUID, this.seedsOf);
        // The reply shows the computed values too. Copy the lists and the objects that the reply has from the resource, so that generated ids are the same.
        for (const rule of behavior.compute) {
          const pointer = (rule.each ?? rule.at) as string;
          if (readPointer(reply, pointer) !== UNKNOWN) writePointer(reply, pointer, clone(readPointer(resource, pointer)));
        }
      }
      // The id of the new resource is in the Location header too (some clients read only that).
      const location = `${request.url.path.replace(/\/+$/, '')}/${id}`;
      const owner = options.behavior;
      return {
        body: clone(reply),
        ...(kind.itemPath !== undefined ? { headers: { location } } : {}),
        createdId: String(id),
        commit: () =>
          void store.set(String(id), {
            body: resource,
            deleted: false,
            revision: 1,
            readsInState: 0,
            since: this.now(),
            gone: false,
            scope: extractPathParams(kind.collectionPath, request.url.path),
            ...(owner ? { behavior: owner } : {}),
          }),
      };
    }

    const id = extractPathParams(op.path, request.url.path)[kind.idParam];
    const resource = id === undefined ? undefined : store.get(id);
    // A deleted resource is gone, except when the spec has a deleted state: then a read returns the resource with that state.
    const gone = (resource?.deleted && !options.scenario && (!kind.deleteState || role !== 'read')) || resource?.gone;
    const behavior = options.scenario ? undefined : (resource?.behavior ?? this.behaviors.get(kind));
    if (!resource || gone) {
      if (options.scenario) return undefined;
      return { notFound: true, ...(resource?.gone && behavior?.gone?.errorCode ? { errorCode: behavior.gone.errorCode } : {}) };
    }
    // The state after the reads that are due. A read, a delete, and a change all see this state.
    const prop = behavior ? statePointer(behavior.stateProperty) : '';
    const view = behavior ? advance(behavior, { state: readState(resource.body, prop), reads: resource.readsInState, gone: false, since: resource.since }, this.now()) : undefined;
    if (behavior && view?.gone) {
      resource.gone = true;
      return { notFound: true, ...(behavior.gone?.errorCode ? { errorCode: behavior.gone.errorCode } : {}) };
    }
    const hasId = isObj(response.body) && (kind.idProperty as string) in response.body;

    const etag = etagHeader(response, resource);
    if (role === 'read' && view) {
      const body = clone(resource.body);
      writePointer(body, prop, view.state);
      return {
        body,
        ...(etag ? { headers: etag } : {}),
        commit: () => {
          writePointer(resource.body, prop, view.state);
          resource.readsInState = view.reads + 1;
          resource.since = view.since;
        },
      };
    }
    if (role === 'read') return { body: clone(resource.body), ...(etag ? { headers: etag } : {}), commit: () => {} };

    const target = behavior && view && typeof view.state === 'string' ? behavior.lifecycle[view.state] : undefined;
    if (role === 'delete' && behavior && view && target?.onDelete !== undefined) {
      const next = target.onDelete;
      return {
        body: response.body,
        commit: () => {
          resource.readsInState = 0;
          resource.since = this.now();
          if (next === GONE) resource.gone = true;
          else writePointer(resource.body, prop, next);
        },
      };
    }
    if (role === 'delete') {
      return {
        body: response.body,
        commit: () => {
          resource.deleted = true;
          if (kind.deleteState) resource.body[kind.deleteState.property] = kind.deleteState.value;
        },
      };
    }

    // update (PATCH) and replace (PUT)
    let next: Obj;
    if (role === 'update' && Array.isArray(request.body)) {
      try {
        next = jsonPatch.applyPatch(clone(resource.body), clone(request.body) as Operation[], true).newDocument as Obj;
      } catch (e) {
        return { invalid: `The patch cannot change the resource: ${(e as Error).message}` };
      }
    } else if (role === 'update' && isObj(request.body)) next = mergePatch(clone(resource.body), request.body);
    else if (role === 'replace' && isObj(request.body)) next = overlay(clone(resource.body), request.body, false);
    else return undefined;
    next[kind.idProperty as string] = resource.body[kind.idProperty as string];
    if (behavior && view) {
      writePointer(next, prop, target?.onUpdate ?? view.state);
      applyCompute(behavior.compute, next, randomUUID, this.seedsOf);
    }
    const changed = etagHeader(response, resource, resource.revision + 1);
    return {
      body: hasId ? clone(next) : response.body,
      ...(changed ? { headers: changed } : {}),
      commit: () => {
        resource.body = next;
        resource.revision++;
        resource.readsInState = behavior && view && target?.onUpdate !== undefined ? 0 : (view?.reads ?? resource.readsInState);
        if (behavior && view) resource.since = target?.onUpdate !== undefined ? this.now() : view.since;
      },
    };
  }
}
