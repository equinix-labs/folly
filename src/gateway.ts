import { NOT_FOUND, NO_PATH_MATCHED_ERROR, ProblemJsonError, UNPROCESSABLE_ENTITY } from '@stoplight/prism-http';
import { absoluteLocation, lowerCaseKeys, problemFromTemplate, serialize } from './http-response.js';
import type { GatewayResponse } from './http-response.js';
import type { LogFn } from './log.js';
import { createPrism, defaultPrismConfig, loadOperations, validateResponse } from './prism.js';
import type { IHttpOperation, IHttpRequest } from './prism.js';
import type { FollyConfig } from './scenario/config.js';
import { ScenarioEngine } from './scenario/engine.js';
import { ResourceStore, discoverKinds } from './state/store.js';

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

export class Gateway {
  private readonly prism = createPrism();

  private engine?: ScenarioEngine;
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
      // A sample of the create response, without validation of the request, shows which property holds the id.
      gateway.store = await ResourceStore.create(
        kinds,
        async (kind, role, status) => {
          const operations = operationsByName.get(kind.specName) ?? [];
          const op = role === 'create' ? kind.createOp : operations.find((o) => o.path === kind.itemPath && o.method === 'get');
          if (!op) return undefined;
          const path = (role === 'create' ? kind.collectionPath : kind.itemPath).replace(/\{[^}]+\}/g, 'x');
          const sample = await gateway.prism.request(
            operations,
            { method: role === 'create' ? 'post' : 'get', url: { path }, headers: {} },
            { ...defaultPrismConfig, validateRequest: false, checkSecurity: false, mock: { dynamic: false, ...(status !== undefined ? { code: status } : {}) } },
          );
          return sample.ok ? sample.response.body : undefined;
        },
        (message) => log('info', message),
      );
    }
    if (options.config?.resources.length) {
      if (!gateway.store) throw new Error('The configuration has "resources", and "stateful: false" turns the resource store off');
      gateway.store.useBehaviors(options.config.resources);
    }
    if (options.config?.scenarios.length) {
      gateway.engine = await ScenarioEngine.create(
        options.config,
        {
          specs,
          operationsOf: (name) => operationsByName.get(name) ?? [],
          mock: (specName, request, code) =>
            gateway.prism.request(operationsByName.get(specName) ?? [], request, { ...defaultPrismConfig, mock: { dynamic: false, code } }),
          remember: (specName, op, request, response, sets) => gateway.store?.remember(specName, op, request, response, sets),
          lifecycle: (specName, op) => gateway.store?.usesBehavior(specName, op) ?? false,
          shape: (specName, op, request, response, violations) => gateway.store?.shape(specName, op, request, response, { scenario: true, violations }),
        },
        log,
        options.now,
      );
    }
    return gateway;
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
    const routed = operation ? await this.engine?.route(route.spec.name, operation, prismRequest) : undefined;
    if (routed?.response) {
      this.log('info', `${label} -> ${routed.response.status} (scenario ${routed.scenario})`);
      return routed.response;
    }
    // Otherwise no scenario uses the operation, or the scenario leaves the request (a tolerated read) to the plain path below.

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

    // Resources of this run: a create makes a new resource, and a read, an update, and a delete use it.
    const shaped = operation
      ? this.store?.shape(route.spec.name, operation, prismRequest, response, {
          scenario: false,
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
