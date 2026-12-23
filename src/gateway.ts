import { NOT_FOUND, NO_PATH_MATCHED_ERROR, ProblemJsonError, UNAUTHORIZED, UNPROCESSABLE_ENTITY, VIOLATIONS } from '@stoplight/prism-http';
import { absoluteLocation, lowerCaseKeys, problemFromTemplate, serialize } from './http-response.js';
import type { GatewayResponse } from './http-response.js';
import type { LogFn } from './log.js';
import { defaultFailureStatus, documentedStatuses, refText } from './mock-rules.js';
import type { FixedResponse, ListRule, OperationRef } from './mock-rules.js';
import { createPrism, defaultPrismConfig, loadOperations, validateResponse } from './prism.js';
import type { IHttpOperation, IHttpRequest } from './prism.js';
import type { FollyConfig } from './scenario/config.js';
import { matchProblems } from './match.js';
import { TokenStore } from './tokens.js';
import { findListPointer, fillList } from './state/lists.js';
import type { ResourceBehavior } from './state/behavior.js';
import { Instances } from './instances/instances.js';
import type { SlotFault } from './instances/files.js';
import type { CreateChoice } from './instances/instances.js';
import { extractPathParams } from './path.js';
import { fingerprint, redact } from './coverage/record.js';
import type { Exchange } from './coverage/record.js';
import { ResourceStore, type ResourceKind, collectionOnlyKind, discoverKinds, itemKind, schemaProperties } from './state/store.js';
import type { JsonSchema } from './state/store.js';

export type { GatewayResponse, LogFn };

/** An API description on disk. `StoredSpec` from the spec store fits this shape. */
export interface SpecSource {
  name: string;
  path: string;
  /** Where the spec came from. Arazzo documents name a spec by this URL. */
  url?: string;
}

export interface GatewayOptions {
  /** Scenarios that answer with Arazzo workflows. */
  config?: FollyConfig;
  /** For tests: the clock for time-based loops. */
  now?: () => number;
  /** Keep the resources that clients create, so that later responses match (default: true). */
  stateful?: boolean;
  /** Called with each request that Folly answered. The coverage analysis reads these. */
  record?: (exchange: Exchange) => void;
}

/** What `respond` learns about a request, for the recording. */
interface Trace {
  operation?: IHttpOperation;
  issuedToken?: string;
  createdId?: string;
}

export interface GatewayRequest {
  method: string;
  /** Path without the query string. */
  path: string;
  query?: Record<string, string | string[]>;
  /** Header names in lower case. */
  headers?: Record<string, string>;
  /** Parsed body. A JSON body is an object. Any other body is a string. */
  body?: unknown;
}

interface Route {
  spec: SpecSource;
  operations: IHttpOperation[];
  regex: RegExp;
  /** Number of fixed path segments. A route with more fixed segments is more specific. */
  fixed: number;
}

const METHODS = new Set(['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace']);

function templateToRoute(template: string): { regex: RegExp; fixed: number } {
  const segments = template.split('/');
  const fixed = segments.filter((s) => s !== '' && !s.includes('{')).length;
  const pattern = segments
    .map((s) =>
      s
        .split(/(\{[^}]+\})/)
        .map((part) => (part.startsWith('{') ? '[^/]+' : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
        .join(''),
    )
    .join('/');
  return { regex: new RegExp(`^${pattern}/?$`), fixed };
}

function normalize(template: string): string {
  return template.replace(/\{[^}]+\}/g, '{}');
}

function problem(status: number, title: string, detail: string): GatewayResponse {
  return {
    status,
    headers: { 'content-type': 'application/problem+json' },
    body: JSON.stringify({ type: 'about:blank', title, status, detail }),
  };
}

/** The key of an operation in a table: the method, and the path with every parameter as `{}`. */
const opKey = (method: string, path: string) => `${method.toUpperCase()} ${normalize(path)}`;

/** The success response of the operation has an `access_token`, so Folly can put a token in it. */
function hasAccessToken(op: IHttpOperation): boolean {
  return op.responses.some(
    (r) => /^2/.test(r.code) && r.contents?.some((c) => c.mediaType.includes('json') && typeof schemaProperties(c.schema as JsonSchema | undefined).access_token === 'object'),
  );
}

/** The list rules of one operation, and the `resources` entry that owns them. */
interface ActiveLists {
  behavior: ResourceBehavior;
  rules: ListRule[];
}

/**
 * The problems of a body against the success response of a read operation. The check sends the media type that the spec declares
 * (for example "application/json; charset=UTF-8"), because it compares the media types.
 */
function readProblems(read: IHttpOperation, body: unknown): string[] {
  const success = read.responses.find((r) => /^2\d\d$/.test(r.code));
  if (!success) return [];
  const mediaType = success.contents?.find((c) => c.mediaType.includes('json'))?.mediaType ?? 'application/json';
  return validateResponse(read, { statusCode: Number(success.code), headers: { 'content-type': mediaType }, body }).map((v) => `${(v.path ?? []).join('/') || 'body'}: ${v.message}`);
}

export class Gateway {
  private readonly prism = createPrism();

  /** Tokens that Folly issued for a token request that no scenario answered. */
  private readonly tokens = new TokenStore();
  private readonly tokenOperations = new Set<IHttpOperation>();
  private requireToken = false;
  private readonly fixed = new Map<string, FixedResponse>();
  private readonly lists = new Map<string, ActiveLists>();

  private instances?: Instances;
  private store?: ResourceStore;

  private constructor(
    private readonly routes: Route[],
    private readonly operations: Map<string, IHttpOperation[]>,
    private readonly log: LogFn,
  ) {}

  /**
   * Load the operations of every spec and build the route table. The gateway ignores the host
   * of a request. It chooses the spec by method and path only. If two specs describe the same
   * method and path, this function throws.
   */
  static async create(specs: SpecSource[], log: LogFn = () => {}, options: GatewayOptions = {}): Promise<Gateway> {
    const routes: Route[] = [];
    const owner = new Map<string, string>();
    const conflicts: string[] = [];
    const operationsByName = new Map<string, IHttpOperation[]>();
    for (const spec of specs) {
      const operations = await loadOperations(spec.path);
      operationsByName.set(spec.name, operations);
      const byPath = new Map<string, IHttpOperation[]>();
      for (const op of operations) {
        const key = `${op.method.toUpperCase()} ${normalize(op.path)}`;
        const other = owner.get(key);
        if (other !== undefined && other !== spec.name) conflicts.push(`${key} is in "${other}" and in "${spec.name}"`);
        owner.set(key, spec.name);
        byPath.set(op.path, [...(byPath.get(op.path) ?? []), op]);
      }
      for (const [path, ops] of byPath) routes.push({ spec, operations: ops, ...templateToRoute(path) });
    }
    if (conflicts.length) throw new Error(`Specs overlap:\n${conflicts.map((c) => `  - ${c}`).join('\n')}`);
    const gateway = new Gateway(routes, operationsByName, log);
    if (options.stateful !== false) {
      const kinds = [...operationsByName].flatMap(([name, ops]) => discoverKinds(name, ops));
      // A "resources" entry with "item" names a resource that the spec reads. A POST may or may not create it.
      for (const entry of options.config?.resources ?? []) {
        if (entry.item === undefined) continue;
        const where = `resources: "${entry.name}"`;
        const at = kinds.findIndex((k) => k.itemPath === entry.item);
        if (at >= 0) {
          if (entry.key !== undefined) kinds[at] = { ...(kinds[at] as ResourceKind), idProperty: entry.key };
        } else {
          const found = [...operationsByName].map(([name, ops]) => itemKind(name, ops, entry.item as string, entry.key)).find((k) => k !== undefined);
          if (!found) throw new Error(`${where} names the item path ${entry.item}, and no loaded spec has a GET operation for it`);
          if (kinds.some((k) => k.collectionPath === found.collectionPath)) {
            throw new Error(`${where}: ${found.collectionPath} is already a collection that Folly keeps resources for, with another item path`);
          }
          kinds.push(found);
        }
        entry.collection = (kinds.find((k) => k.itemPath === entry.item) as ResourceKind).collectionPath;
      }
      // A "resources" entry with "collection" and "key" names a collection that has no path for one resource (for example notes).
      for (const entry of options.config?.resources ?? []) {
        if (entry.item !== undefined || entry.collection === undefined || entry.key === undefined) continue;
        const where = `resources: "${entry.name}"`;
        if (kinds.some((k) => k.collectionPath === entry.collection)) {
          throw new Error(`${where} has "key", and the spec has a path for one resource of ${entry.collection}. Remove "key": Folly finds the id property in the spec`);
        }
        const found = [...operationsByName].map(([name, ops]) => collectionOnlyKind(name, ops, entry.collection as string, entry.key as string)).find((k) => k !== undefined);
        if (!found) throw new Error(`${where} names the collection ${entry.collection}, and no loaded spec has a POST operation for it`);
        kinds.push(found);
      }
      // A sample of the response, without validation of the request, shows which property holds the id.
      gateway.store = await ResourceStore.create(
        kinds,
        async (kind, role, status) => {
          const operations = operationsByName.get(kind.specName) ?? [];
          const op = role === 'create' ? kind.createOp : operations.find((o) => o.path === kind.itemPath && o.method === 'get');
          if (!op) return undefined;
          const path = (role === 'create' ? kind.collectionPath : (kind.itemPath as string)).replace(/\{[^}]+\}/g, 'x');
          const sample = await gateway.prism.request(
            operations,
            { method: role === 'create' ? 'post' : 'get', url: { path }, headers: {} },
            { ...defaultPrismConfig, validateRequest: false, checkSecurity: false, mock: { dynamic: false, ...(status !== undefined ? { code: status } : {}) } },
          );
          return sample.ok ? sample.response.body : undefined;
        },
        (message) => log('info', message),
        options.now,
      );
      for (const entry of options.config?.resources ?? []) {
        if (entry.item !== undefined && !gateway.store.keeps(entry.collection as string)) {
          throw new Error(`resources: "${entry.name}" names the item path ${entry.item}, and Folly cannot find the property that holds the id in the read response. Add "key" with the name of that property`);
        }
      }
    }
    if (options.record) gateway.record = options.record;
    gateway.useRules(options.config, operationsByName);
    if (options.config?.resources.length) {
      if (!gateway.store) throw new Error('The configuration has "resources", and "stateful: false" turns the resource store off');
      gateway.store.useBehaviors(options.config.resources);
      gateway.store.seed(options.config.resources, (kind, body) => {
        const read = (operationsByName.get(kind.specName) ?? []).find((o) => o.path === kind.itemPath && o.method === 'get');
        return read ? readProblems(read, body) : [];
      });
      await gateway.useLists(options.config.resources, operationsByName);
    }
    for (const message of options.config?.deprecated ?? []) log('warn', message);
    if (options.config?.scenarioFiles.length) {
      if (!gateway.store) throw new Error('The configuration has scenario files, and "stateful: false" turns the resource store off');
      for (const scenario of options.config.scenarioFiles) {
        for (const slot of scenario.slots) {
          if (!gateway.store.keeps(slot.behavior.collection as string)) {
            const known = gateway.store.kinds.map((k) => k.collectionPath).join(', ');
            throw new Error(`scenario "${scenario.name}" slot "${slot.name}" names the collection ${slot.behavior.collection}, and Folly keeps no resources for it. It keeps: ${known}`);
          }
          if (!gateway.store.kinds.find((k) => k.collectionPath === slot.behavior.collection)?.createOp) {
            throw new Error(`scenario "${scenario.name}" slot "${slot.name}" names the collection ${slot.behavior.collection}, and the spec has no POST operation that creates its resources`);
          }
        }
        for (const slot of scenario.slots) {
          for (const fault of slot.faults) gateway.checkSlotFault(`scenario "${scenario.name}" slot "${slot.name}"`, slot.behavior.collection as string, fault, operationsByName);
        }
        for (const rule of scenario.lists) await gateway.checkList(`scenario "${scenario.name}" list "${rule.name}"`, rule, operationsByName);
      }
      gateway.instances = new Instances(options.config.scenarioFiles, gateway.store, log);
    }
    return gateway;
  }

  /** Find the operation of a `METHOD /path` in the specs. Throws when no spec has it. */
  private operationOf(where: string, ref: OperationRef, operationsByName: Map<string, IHttpOperation[]>): IHttpOperation {
    const found = [...operationsByName.values()].flat().find((o) => opKey(o.method, o.path) === opKey(ref.method, ref.path));
    if (!found) throw new Error(`${where} names the operation ${refText(ref)}, and no loaded spec has it`);
    return found;
  }

  /** Token requests and fixed responses. */
  private useRules(config: FollyConfig | undefined, operationsByName: Map<string, IHttpOperation[]>): void {
    if (!config) return;
    for (const ref of config.tokens) {
      const op = this.operationOf('tokens', ref, operationsByName);
      if (!hasAccessToken(op)) throw new Error(`tokens: ${refText(ref)} has no "access_token" in its success response, so Folly cannot put a token in it`);
      this.tokenOperations.add(op);
    }
    this.requireToken = config.requireToken === true;
    if (this.requireToken && this.tokenOperations.size === 0) throw new Error('"requireToken" is true, and "tokens" names no operation that issues tokens');
    if (config.fixed.length) this.log('warn', '"fixed" is deprecated. Use "seed" and "lists" in a "resources" entry: Folly then checks the response against the spec.');
    for (const f of config.fixed) {
      const op = this.operationOf(`fixed "${f.name}"`, f.operation, operationsByName);
      this.fixed.set(opKey(op.method, op.path), f);
    }
  }

  /** List rules: check that each operation exists and that Folly finds the list in its response. */
  private async useLists(behaviors: ResourceBehavior[], operationsByName: Map<string, IHttpOperation[]>): Promise<void> {
    for (const behavior of behaviors) {
      for (const rule of behavior.lists) {
        const where = `resources "${behavior.name}" list "${rule.name}"`;
        const op = await this.checkList(where, rule, operationsByName);
        if (rule.from !== undefined) {
          const kind = this.store?.kinds.find((k) => k.collectionPath === behavior.collection);
          if (!kind?.itemPath) throw new Error(`${where}: "from" needs an entry with a path for one resource (an "item" or a "collection" that the spec reads)`);
          if (!op.path.includes(`{${kind.idParam}}`)) throw new Error(`${where}: "from" reads a property of the resource in the path, so ${refText(rule.operation)} must have the path parameter {${kind.idParam}} (the id of ${kind.itemPath})`);
        }
        const key = opKey(op.method, op.path);
        const known = this.lists.get(key);
        if (known && known.behavior !== behavior) throw new Error(`${where}: the operation ${refText(rule.operation)} also has list rules in the entry "${known.behavior.name}". Put the rules of one operation in one entry.`);
        this.lists.set(key, { behavior, rules: [...(known?.rules ?? []), rule] });
      }
    }
  }

  /** The operations of a collection for a role: the create operation, or the operations on the item path. */
  private operationsForRole(collectionPath: string, role: SlotFault['on'], operationsByName: Map<string, IHttpOperation[]>): IHttpOperation[] {
    const kind = this.store?.kinds.find((k) => k.collectionPath === collectionPath);
    if (!kind) return [];
    if (role === 'create') return kind.createOp ? [kind.createOp] : [];
    const methods = { read: ['get'], update: ['patch', 'put'], delete: ['delete'] }[role];
    return (operationsByName.get(kind.specName) ?? []).filter((o) => o.path === kind.itemPath && methods.includes(o.method));
  }

  /** Check a fault of a slot: the collection must have an operation for the role, and every operation must document the status. */
  private checkSlotFault(where: string, collectionPath: string, fault: SlotFault, operationsByName: Map<string, IHttpOperation[]>): void {
    const ops = this.operationsForRole(collectionPath, fault.on, operationsByName);
    if (ops.length === 0) throw new Error(`${where}: a fault "on: ${fault.on}" needs an operation for it on ${collectionPath}, and the spec has none`);
    for (const op of ops) {
      const status = fault.status ?? defaultFailureStatus(op);
      const label = `${op.method.toUpperCase()} ${op.path}`;
      if (status === undefined) throw new Error(`${where}: ${label} documents no failure status (a 4xx other than 401 and 403, or a 5xx). Set "status".`);
      if (!documentedStatuses(op).includes(status)) throw new Error(`${where}: ${label} does not document the status ${status}. It documents: ${documentedStatuses(op).join(', ')}`);
    }
  }

  /** Check a list rule against the specs. Throws when the operation does not exist, when `when.path` names a missing parameter, or when Folly finds no list in the response. */
  private async checkList(where: string, rule: ListRule, operationsByName: Map<string, IHttpOperation[]>): Promise<IHttpOperation> {
    const op = this.operationOf(where, rule.operation, operationsByName);
    const template = [...op.path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
    for (const name of Object.keys(rule.when?.path ?? {})) {
      if (!template.includes(name)) throw new Error(`${where}: "when.path" names "${name}", and ${refText(rule.operation)} has no such path parameter`);
    }
    const spec = [...operationsByName].find(([, ops]) => ops.includes(op))?.[0] as string;
    const sample = await this.prism.request(
      operationsByName.get(spec) ?? [],
      { method: op.method as IHttpRequest['method'], url: { path: op.path.replace(/\{[^}]+\}/g, 'x') }, headers: {} },
      { ...defaultPrismConfig, validateRequest: false, checkSecurity: false, mock: { dynamic: false } },
    );
    if (!sample.ok || sample.response.statusCode < 200 || sample.response.statusCode >= 300) throw new Error(`${where}: ${refText(rule.operation)} has no success response with a body that Folly can build`);
    if (findListPointer(sample.response.body, rule.items) === undefined) {
      throw new Error(`${where}: Folly finds no list in the success response of ${refText(rule.operation)}. Set "items" to the JSON pointer of the list.`);
    }
    return op;
  }

  /** The response of a list rule: the resources of the store in the list of the spec example. Undefined when no rule names the operation. */
  private async listResponse(specName: string, operations: IHttpOperation[], operation: IHttpOperation, request: IHttpRequest, label: string): Promise<GatewayResponse | undefined> {
    if (!this.store) return undefined;
    // A list rule of a scenario instance comes first. Then the list rules of the configuration.
    const scoped = this.instances?.chooseList(operation, request, label);
    const active = this.lists.get(opKey(operation.method, operation.path));
    if (!scoped && !active) return undefined;
    let rule: ListRule | undefined = scoped?.rule;
    if (!scoped && active) {
      const attempts: string[] = [];
      rule = active.rules.find((r) => {
        const problems = r.when ? matchProblems(r.when, request, operation.path) : [];
        if (problems.length) attempts.push(`${r.name}: ${problems.join('; ')}`);
        return problems.length === 0;
      });
      if (!rule) {
        // No rule takes the request, so it goes the plain way: the store and the spec example.
        this.log('warn', `${label}: no list rule matches, so Folly answers as it does without list rules. ${attempts.join(' | ')}`);
        return undefined;
      }
    }
    if (!rule) return undefined;
    const behavior = (scoped?.behavior ?? active?.behavior) as ResourceBehavior;
    const ids = scoped?.ids ?? rule.return;
    const mocked = await this.prism.request(operations, request);
    if (!mocked.ok) return undefined; // Prism's error response: the plain path below sends it.
    const { response } = mocked;
    if (response.statusCode < 200 || response.statusCode >= 300) return serialize(response); // an invalid request: the documented error
    const pointer = findListPointer(response.body, rule.items);
    if (pointer === undefined) return problemFromTemplate(UNPROCESSABLE_ENTITY, `Folly finds no list in the response of ${label}. Set "items" in the list rule "${rule.name}".`);

    let items: Array<Record<string, unknown>>;
    let missing: string[] = [];
    if (rule.from !== undefined) {
      const derived = this.store.derive(behavior, operation, request, rule.from);
      if (!derived.found) {
        this.log('info', `${label} -> 404 (list ${rule.name}: no resource ${request.url.path} to take ${rule.from} from)`);
        return this.notFound(specName, request, `The resource of ${request.url.path} does not exist.`);
      }
      items = derived.items;
    } else {
      ({ items, missing } = this.store.list(behavior, operation, request, ids));
    }
    if (missing.length) this.log('warn', `${label}: list rule "${rule.name}" returns no resource for the ids ${missing.join(', ')}. They do not exist, or they are gone.`);
    const used = new Set([...Object.keys(rule.when?.query ?? {}), ...Object.keys(rule.when?.body ?? {}).map((p) => p.split('/')[1] ?? ''), 'offset', 'limit']);
    const ignored = [
      ...Object.keys(request.url.query ?? {}).filter((q) => !used.has(q)).map((q) => `query "${q}"`),
      ...(typeof request.body === 'object' && request.body !== null ? Object.keys(request.body).filter((k) => !used.has(k)).map((k) => `body "${k}"`) : []),
    ];
    if (ignored.length) this.log('warn', `${label}: list rule "${rule.name}" ignores ${ignored.join(', ')}. Folly does not filter or sort. It returns the resources that the rule names.`);

    const body = fillList(response.body, pointer, items, request.url.query as Record<string, unknown> | undefined);
    const built = { ...response, body };
    const violations = validateResponse(operation, built);
    if (violations.length) {
      this.log('warn', `${label}: the list that Folly built does not match the spec of ${specName}`, violations);
      return problemFromTemplate(VIOLATIONS, `The list that Folly built for ${label} does not match the spec. A seed or the spec has an error.`, {
        validation: violations.map((v) => ({ location: v.path, code: v.code, message: v.message })),
      });
    }
    this.log('info', `${label} -> ${response.statusCode} (list ${scoped ? `${scoped.instance.label} ` : ''}${rule.name}: ${items.length} resources)`);
    return serialize(built);
  }

  /** The failure that a fault of a scenario slot makes for this request, or undefined. */
  private async faultResponse(specName: string, operations: IHttpOperation[], operation: IHttpOperation, request: IHttpRequest, choice: CreateChoice | undefined, label: string): Promise<GatewayResponse | undefined> {
    if (!this.instances || !this.store) return undefined;
    const described = this.store.describe(specName, operation, request);
    if (!described) return undefined;
    const role = described.role === 'replace' ? 'update' : described.role;
    const hit = this.instances.faultFor(role, described.collectionPath, described.id, choice, operation, request);
    if (!hit) return undefined;
    const status = hit.fault.status ?? (defaultFailureStatus(operation) as number);
    this.log('info', `${label} -> ${status} (fault of ${hit.label})`);
    const failure = await this.prism.request(operations, request, { ...defaultPrismConfig, mock: { dynamic: false, code: status } });
    if (failure.ok && failure.response.statusCode === status) return serialize(failure.response);
    // A request that is not valid for the spec gets Prism's error response, and a response that Prism cannot build gets a 422.
    if (failure.ok) return serialize(failure.response);
    return problemFromTemplate(UNPROCESSABLE_ENTITY, `The fault of ${hit.label} could not build the ${status} response.`);
  }

  /** The answer of a rule (a missing token, or a fixed response) before the scenarios see the request. */
  private async ruleResponse(specName: string, operations: IHttpOperation[], operation: IHttpOperation, request: IHttpRequest, label: string): Promise<GatewayResponse | undefined> {
    if (this.requireToken && !this.tokenOperations.has(operation)) {
      const authorization = Object.entries(request.headers ?? {}).find(([k]) => k.toLowerCase() === 'authorization')?.[1];
      const token = /^Bearer\s+(.+)$/i.exec(authorization ?? '')?.[1];
      if (token === undefined || !this.tokens.has(token)) {
        this.log('warn', `${label}: the bearer token was not issued by Folly`);
        const documented = await this.prism.request(operations, request, { ...defaultPrismConfig, mock: { dynamic: false, code: 401 } });
        if (documented.ok && documented.response.statusCode === 401) return serialize(documented.response);
        return problemFromTemplate(UNAUTHORIZED, 'The bearer token was not issued by Folly.');
      }
    }
    const key = opKey(operation.method, operation.path);
    const fixed = this.fixed.get(key);
    if (fixed) {
      this.log('info', `${label} -> ${fixed.status} (fixed ${fixed.name})`);
      return { status: fixed.status, headers: { 'content-type': 'application/json', ...lowerCaseKeys(fixed.headers) }, body: JSON.stringify(fixed.body) };
    }
    return undefined;
  }

  /** The number of resource types that the store keeps. */
  get resourceKindCount(): number {
    return this.store?.kinds.length ?? 0;
  }

  get operationCount(): number {
    return this.routes.reduce((n, r) => n + r.operations.length, 0);
  }

  /** The spec that serves a path, or undefined. */
  specFor(path: string): SpecSource | undefined {
    return this.match(path)?.spec;
  }

  private match(path: string): Route | undefined {
    let best: Route | undefined;
    for (const route of this.routes) {
      if (route.regex.test(path) && (!best || route.fixed > best.fixed)) best = route;
    }
    return best;
  }

  async handle(request: GatewayRequest): Promise<GatewayResponse> {
    const trace: Trace = {};
    const response = await this.respond(request, trace);
    this.record?.(this.exchangeOf(request, response, trace));
    return response;
  }

  private seq = 0;
  private record: GatewayOptions['record'];

  private exchangeOf(request: GatewayRequest, response: GatewayResponse, trace: Trace): Exchange {
    const json = (text: string | undefined): unknown => {
      if (text === undefined) return undefined;
      try {
        return JSON.parse(text) as unknown;
      } catch {
        return undefined;
      }
    };
    const operation = trace.operation;
    const pathParams = operation ? extractPathParams(operation.path, request.path) : {};
    const responseBody = json(response.body);
    const names = Object.values(pathParams);
    const fromBody = typeof responseBody === 'object' && responseBody !== null && !Array.isArray(responseBody) ? (responseBody as Record<string, unknown>) : {};
    const created = trace.createdId ?? (response.status < 300 && request.method.toLowerCase() === 'post' ? [fromBody.uuid, fromBody.id].find((v) => typeof v === 'string') : undefined);
    const resourceId = names.length > 0 ? (names[names.length - 1] as string) : (created as string | undefined);
    const holder = resourceId === undefined ? undefined : this.instances?.holderOf(resourceId);
    const authorization = Object.entries(request.headers ?? {}).find(([k]) => k.toLowerCase() === 'authorization')?.[1];
    const bearer = authorization && /^bearer\s+(.+)$/i.exec(authorization)?.[1];
    const body = typeof request.body === 'string' ? json(request.body) ?? request.body : request.body;
    return {
      seq: ++this.seq,
      time: new Date().toISOString(),
      method: request.method.toUpperCase(),
      path: request.path,
      ...(operation && (operation as { iid?: string }).iid ? { operationId: (operation as { iid?: string }).iid as string } : {}),
      status: response.status,
      pathParams,
      ...(resourceId !== undefined ? { resourceId } : {}),
      ...(holder ? { instance: holder.label, scenario: holder.scenario, slot: holder.slot } : {}),
      ...(bearer ? { bearer: fingerprint(bearer) } : {}),
      ...(trace.issuedToken ? { issuedToken: fingerprint(trace.issuedToken) } : {}),
      ...(body !== undefined ? { requestBody: redact(body) } : {}),
      ...(responseBody !== undefined ? { responseBody: redact(responseBody) } : {}),
    };
  }

  private async respond(request: GatewayRequest, trace: Trace): Promise<GatewayResponse> {
    const method = request.method.toLowerCase();
    const label = `${request.method.toUpperCase()} ${request.path}`;
    if (!METHODS.has(method)) {
      this.log('info', `${label} -> 405 (unknown method)`);
      return problem(405, 'Method not allowed', `Folly does not know the method ${request.method}`);
    }

    const route = this.match(request.path);
    if (!route) {
      this.log('info', `${label} -> 404 (no spec describes this path)`);
      const error = ProblemJsonError.fromTemplate(NO_PATH_MATCHED_ERROR, `The route ${request.path} is not in any loaded specification`);
      return {
        status: error.status,
        headers: { 'content-type': 'application/problem+json' },
        body: JSON.stringify(ProblemJsonError.toProblemJson(error)),
      };
    }
    const operations = this.operations.get(route.spec.name) ?? [];
    const prismRequest: IHttpRequest = {
      method: method as IHttpRequest['method'],
      url: { path: request.path, ...(request.query ? { query: request.query } : {}) },
      headers: request.headers ?? {},
      ...(request.body !== undefined ? { body: request.body } : {}),
    };

    const operation = route.operations.find((o) => o.method === method);
    if (operation) trace.operation = operation;
    const ruled = operation ? await this.ruleResponse(route.spec.name, operations, operation, prismRequest, label) : undefined;
    if (ruled) return ruled;

    // A create that a slot of a scenario takes: the new resource follows the lifecycle of that slot.
    const slot: CreateChoice | undefined = operation ? this.instances?.chooseCreate(operation, prismRequest) : undefined;
    const failed = operation ? await this.faultResponse(route.spec.name, operations, operation, prismRequest, slot, label) : undefined;
    if (failed) return failed;

    const listed = operation ? await this.listResponse(route.spec.name, operations, operation, prismRequest, label) : undefined;
    if (listed) return listed;

    let result = await this.prism.request(operations, prismRequest);
    // An operation can document more than one success status. A create must answer with the status that has the resource.
    const createStatus = operation ? this.store?.createStatus(route.spec.name, operation) : undefined;
    if (result.ok && createStatus !== undefined && result.response.statusCode !== createStatus && result.response.statusCode < 300 && result.validations.input.length === 0) {
      const again = await this.prism.request(operations, prismRequest, { ...defaultPrismConfig, mock: { dynamic: false, code: createStatus } });
      if (again.ok) result = again;
    }
    if (!result.ok) {
      const { error } = result;
      this.log('info', `${label} -> ${error.status} (${route.spec.name}: ${error.name.split('#').pop()})`);
      return {
        status: error.status,
        headers: { 'content-type': 'application/problem+json', ...lowerCaseKeys(error.headers) },
        body: JSON.stringify(error.problem),
      };
    }

    let { response } = result;
    const { validations } = result;
    this.log('info', `${label} -> ${response.statusCode} (${route.spec.name})`);
    if (validations.input.length) {
      this.log('warn', `${label}: the request does not match ${route.spec.name}`, validations.input);
    }
    if (validations.output.length) {
      // Prism sends a response from the spec examples even when the example does not match the
      // response schema of the spec. Folly keeps this behavior and logs the violation.
      this.log('warn', `${label}: the response from ${route.spec.name} does not match its own schema`, validations.output);
    }

    // A token request that no scenario answered: the example of the spec, with a new token that later requests can use.
    if (operation && this.tokenOperations.has(operation) && typeof response.body === 'object' && response.body !== null && 'access_token' in response.body) {
      const token = this.tokens.mint();
      this.tokens.add(token);
      trace.issuedToken = token;
      response = { ...response, body: { ...response.body, access_token: token } };
    }

    // Resources of this run: a create makes a new resource, and a read, an update, and a delete use it.
    const shaped = operation
      ? this.store?.shape(route.spec.name, operation, prismRequest, response, {
          ...(slot ? { behavior: slot.slot.behavior } : {}),
          violations: (body) => validateResponse(operation, { ...response, body }).length,
        })
      : undefined;
    if (shaped && 'notFound' in shaped) {
      this.log('info', `${label} -> 404 (no such resource)`);
      return this.notFound(route.spec.name, prismRequest, `The resource ${request.path} does not exist.`, shaped.errorCode);
    }
    if (shaped && 'invalid' in shaped) {
      this.log('info', `${label} -> 422 (${shaped.invalid})`);
      return problemFromTemplate(UNPROCESSABLE_ENTITY, shaped.invalid);
    }
    if (shaped) {
      shaped.commit();
      if (slot && 'createdId' in shaped && shaped.createdId !== undefined) this.instances?.bind(slot, shaped.createdId);
      if (shaped && 'createdId' in shaped && shaped.createdId !== undefined) trace.createdId = shaped.createdId;
      response = { ...response, body: shaped.body, headers: { ...response.headers, ...absoluteLocation(shaped.headers, request.headers) } };
    }
    return serialize(response);
  }

  /** The 404 that the spec documents for the operation, or a generated 404. */
  private async notFound(specName: string, request: IHttpRequest, detail: string, errorCode?: string): Promise<GatewayResponse> {
    const documented = await this.prism.request(this.operations.get(specName) ?? [], request, { ...defaultPrismConfig, mock: { dynamic: false, code: 404 } });
    if (documented.ok && documented.response.statusCode === 404) {
      // The error code of a resource that is gone comes from the configuration, because the example of the spec has another code.
      const first = Array.isArray(documented.response.body) ? (documented.response.body[0] as unknown) : undefined;
      if (errorCode && typeof first === 'object' && first !== null) (first as Record<string, unknown>).errorCode = errorCode;
      return serialize(documented.response);
    }
    return problemFromTemplate(NOT_FOUND, detail);
  }
}
