import { NO_PATH_MATCHED_ERROR, ProblemJsonError } from '@stoplight/prism-http';
import { lowerCaseKeys, serialize } from './http-response.js';
import type { GatewayResponse } from './http-response.js';
import type { LogFn } from './log.js';
import { createPrism, defaultPrismConfig, loadOperations } from './prism.js';
import type { IHttpOperation, IHttpRequest } from './prism.js';
import type { FollyConfig } from './scenario/config.js';
import { ScenarioEngine } from './scenario/engine.js';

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
    if (options.config?.scenarios.length) {
      gateway.engine = await ScenarioEngine.create(
        options.config,
        {
          specs,
          operationsOf: (name) => operationsByName.get(name) ?? [],
          mock: (specName, request, code) =>
            gateway.prism.request(operationsByName.get(specName) ?? [], request, { ...defaultPrismConfig, mock: { dynamic: false, code } }),
        },
        log,
        options.now,
      );
    }
    return gateway;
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
    const scenario = operation ? this.engine?.scenarioFor(route.spec.name, operation) : undefined;
    if (operation && scenario) {
      const out = await scenario.handle(route.spec.name, operation, prismRequest);
      this.log('info', `${label} -> ${out.status} (scenario ${scenario.name})`);
      return out;
    }

    const result = await this.prism.request(operations, prismRequest);
    if (!result.ok) {
      const { error } = result;
      this.log('info', `${label} -> ${error.status} (${route.spec.name}: ${error.name.split('#').pop()})`);
      return {
        status: error.status,
        headers: { 'content-type': 'application/problem+json', ...lowerCaseKeys(error.headers) },
        body: JSON.stringify(error.problem),
      };
    }

    const { response, validations } = result;
    this.log('info', `${label} -> ${response.statusCode} (${route.spec.name})`);
    if (validations.input.length) {
      this.log('warn', `${label}: the request does not match ${route.spec.name}`, validations.input);
    }
    if (validations.output.length) {
      // Prism sends a response from the spec examples even when the example does not match the
      // response schema of the spec. Folly keeps this behavior and logs the violation.
      this.log('warn', `${label}: the response from ${route.spec.name} does not match its own schema`, validations.output);
    }

    return serialize(response);
  }
}
