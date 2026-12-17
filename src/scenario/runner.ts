import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { DiagnosticSeverity } from '@stoplight/types';
import { UNAUTHORIZED, UNPROCESSABLE_ENTITY, VIOLATIONS } from '@stoplight/prism-http';
import { absoluteLocation, problemFromTemplate, serialize } from '../http-response.js';
import { extractPathParams } from '../path.js';
import type { GatewayResponse } from '../http-response.js';
import type { LogFn } from '../log.js';
import { validateResponse } from '../prism.js';
import type { IHttpOperation, IHttpRequest, IHttpResponse, PrismResult } from '../prism.js';
import type { ShapeResult } from '../state/store.js';
import type { Payload } from './arazzo.js';
import { ScenarioError } from './errors.js';
import { UNKNOWN, evaluateValue, matchValue, readPointer, writePointer } from './expressions.js';
import type { Condition, EvalContext } from './expressions.js';
import { contextFor, contextForCall } from './plan.js';
import type { PlanItem, StepItem } from './plan.js';
import type { Step } from './arazzo.js';

/** How long a polling step answers "keep waiting": a number of requests, or a time. */
export type LoopConfig = { iterations: number } | { durationMs: number };

/** The bearer tokens that a token scenario issued. */
export class TokenStore {
  private readonly tokens = new Set<string>();
  mint(): string {
    return `folly-token-${randomUUID()}`;
  }
  add(token: string): void {
    this.tokens.add(token);
  }
  has(token: string): boolean {
    return this.tokens.has(token);
  }
}

export interface ScenarioHost {
  /** Ask Prism for the mock response with this status code. Prism also validates the request. */
  mock(specName: string, request: IHttpRequest, code: number): Promise<PrismResult>;
  /** Build the body from the resources of this run, if the operation is an operation on a resource. */
  shape?(specName: string, op: IHttpOperation, request: IHttpRequest, response: IHttpResponse, violations: (body: unknown) => number): ShapeResult | undefined;
  /** Keep the values that the scenario set in a response on the stored resource. */
  remember?(specName: string, op: IHttpOperation, request: IHttpRequest, response: IHttpResponse, sets: Array<{ pointer: string; value: unknown }>): void;
  /** The operation is an operation on resources that have a lifecycle. A request that no scenario accepts goes to the store. */
  lifecycle?(specName: string, op: IHttpOperation): boolean;
}

/** Which create request starts a run of a template, when several templates start with the same operation. */
export interface MatchRule {
  /** JSON pointer in the request body to the value that it must equal. A RegExp must match the value, as text, in any position. */
  body?: Record<string, unknown>;
  query?: Record<string, string | RegExp>;
  header?: Record<string, string | RegExp>;
  /** Values of the path parameters of the operation. Only the rules of the configuration that name an operation (`faults`, `lists`) can use it. */
  path?: Record<string, string | RegExp>;
}

/** One execution of a workflow: its position in the plan, and its loop counters. */
export class Run {
  private static counter = 0;
  readonly id = ++Run.counter;
  pos = 0;
  readonly loopState = new Map<string, { count: number; startedAt: number }>();
  constructor(public plan: PlanItem[]) {}
}

export interface ScenarioInit {
  name: string;
  /** Build a fresh plan. Folly calls it again when a repeatable scenario starts over. */
  buildPlan: () => PlanItem[];
  loops: Record<string, LoopConfig>;
  /** Which create request starts a run. Needed when another scenario starts with the same operation. */
  match?: MatchRule;
  /** Make the scenario fail. `key` can be left out when the workflow has one step. */
  failure?: { key?: string; status?: number };
  repeatable: boolean;
  /** Accept only requests with a bearer token that this store issued. */
  requireTokensFrom?: TokenStore;
  /** Put a new token in each response of the token step, and add it to this store. */
  issueTokensTo?: TokenStore;
  /**
   * Answer a read (`GET`) that is not the next step from the resources of the store, without a change
   * of the scenario. A test framework can send reads that the flow does not list.
   */
  tolerantReads?: boolean;
  host: ScenarioHost;
  now: () => number;
  log: LogFn;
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

function requestContext(op: IHttpOperation, request: IHttpRequest): NonNullable<EvalContext['request']> {
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(request.headers ?? {})) headers[k.toLowerCase()] = String(v);
  return { body: request.body, path: extractPathParams(op.path, request.url.path), query: request.url.query ?? {}, headers };
}

function constraints(conditions: Condition[], ctx: EvalContext): { status: number; sets: Array<{ pointer: string; value: unknown }> } {
  let status = 0;
  const sets: Array<{ pointer: string; value: unknown }> = [];
  for (const c of conditions) {
    if (c.lhs.kind === 'statusCode') status = Number((c.rhs as { value: unknown }).value);
    else if (c.lhs.kind === 'responseBody') {
      const value = evaluateValue(c.rhs, ctx);
      if (value !== UNKNOWN) sets.push({ pointer: c.lhs.pointer, value });
    }
  }
  return { status, sets };
}

/** One mocked workflow: a state machine over the plan of expected requests. */
export class Scenario {
  readonly name: string;
  /** `<spec name>:<operationId>` of every operation in the workflow. */
  readonly owned: Set<string>;
  /** Keys (`<workflowId>.<stepId>`) of the polling steps. */
  readonly loopKeys: string[];
  /** The polling steps that the client can reach. Steps at or after the failing step are not reachable. */
  readonly requiredLoopKeys: string[];
  /** The step that fails and the status code of its response. */
  readonly failure?: { key: string; status: number };
  /** The runs that have started and have not finished. */
  readonly runs: Run[] = [];
  /** The number of runs that finished, and the number that started. */
  finishedRuns = 0;
  startedRuns = 0;
  private readonly firstStep?: StepItem;
  private readonly tokenStep?: { key: string; pointer: string };

  constructor(private readonly init: ScenarioInit) {
    this.name = init.name;
    const steps = init.buildPlan().filter((i): i is StepItem => i.kind === 'step');
    this.firstStep = steps[0];
    this.owned = new Set(steps.map((s) => `${s.specName}:${s.operation.iid}`));
    this.loopKeys = steps.filter((s) => s.step.retry).map((s) => s.key);
    this.requiredLoopKeys = this.loopKeys;

    if (init.failure) {
      const key = init.failure.key ?? (steps.length === 1 ? (steps[0] as StepItem).key : undefined);
      const names = steps.map((s) => s.key).join(', ');
      if (!key) throw new ScenarioError(`The scenario "${this.name}" has outcome "failure", so it needs "failAt". Steps: ${names}`);
      const at = steps.findIndex((s) => s.key === key);
      if (at < 0) throw new ScenarioError(`The scenario "${this.name}": "failAt" names "${key}", and it is not a step that calls an API. Steps: ${names}`);
      const target = steps[at] as StepItem;
      const documented = target.operation.responses.map((r) => Number(r.code)).filter((n) => Number.isInteger(n));
      let status = init.failure.status;
      if (status !== undefined) {
        if (!documented.includes(status)) {
          throw new ScenarioError(`The scenario "${this.name}": ${target.operation.iid} does not document the status ${status}. It documents: ${documented.join(', ')}`);
        }
      } else {
        status =
          documented.filter((n) => n >= 400 && n < 500 && n !== 401 && n !== 403).sort((a, b) => a - b)[0] ??
          documented.filter((n) => n >= 500).sort((a, b) => a - b)[0];
        if (status === undefined) {
          throw new ScenarioError(`The scenario "${this.name}": ${target.operation.iid} documents no failure status (a 4xx other than 401 and 403, or a 5xx). Set "failWith", or fail another step.`);
        }
      }
      this.failure = { key, status };
      this.requiredLoopKeys = steps.slice(0, at).filter((s) => s.step.retry).map((s) => s.key);
    }

    if (init.issueTokensTo) {
      for (const s of steps) {
        const out = s.step.outputs.accessToken;
        if (out?.kind === 'expr' && out.expr.kind === 'responseBody' && out.expr.pointer !== '') {
          this.tokenStep = { key: s.key, pointer: out.expr.pointer };
          break;
        }
      }
      if (!this.tokenStep) {
        throw new ScenarioError(`The scenario "${this.name}" issues tokens, so one of its steps needs an output "accessToken: $response.body#/<field>"`);
      }
    }
    if (init.repeatable && (steps.length !== 1 || this.loopKeys.length)) {
      throw new ScenarioError(`The scenario "${this.name}" cannot repeat: only a workflow with one step and no loop can repeat`);
    }

    // Several runs of one workflow can be active. A request after the first one must tell Folly which run it belongs to,
    // and the id of the resource in the path does that. A step without such a value cannot be assigned to a run.
    for (const s of steps.slice(1)) {
      if (!s.step.parameters.some((p) => p.in === 'path' && p.value.kind !== 'literal')) {
        throw new ScenarioError(
          `The scenario "${this.name}": the step ${s.key} has no path parameter with a value from an earlier step or an input, so Folly cannot tell which run it belongs to. ` +
            `Add a path parameter with such a value, or remove the step from the workflow.`,
        );
      }
    }
  }

  get repeatable(): boolean {
    return this.init.repeatable;
  }

  /** Start a run. The caller keeps it, if the request moves the run on. */
  newRun(): Run {
    const run = new Run(this.init.buildPlan());
    this.settle(run);
    return run;
  }

  get tolerantReads(): boolean {
    return this.init.tolerantReads === true;
  }

  get hasMatch(): boolean {
    return this.init.match !== undefined;
  }

  /** The text for logs: the name, and the number of the run when the scenario has had more than one. */
  label(run: Run): string {
    return this.startedRuns > 1 ? `${this.name}#${run.id}` : this.name;
  }

  /** The step that the run expects next. */
  currentStep(run: Run): StepItem | undefined {
    return run.plan[run.pos] as StepItem | undefined;
  }

  /** Does this request start a run? It must be the first step of the workflow, and it must satisfy `match`. */
  startsWith(specName: string, op: IHttpOperation): boolean {
    return this.firstStep !== undefined && this.firstStep.specName === specName && this.firstStep.operation.iid === op.iid;
  }

  /** The problems of a request against the `match` rule of the scenario. Empty when it matches, or when there is no rule. */
  matchProblems(request: IHttpRequest): string[] {
    return this.init.match ? matchProblems(this.init.match, request) : [];
  }

  /** Does this run expect this request? Folly uses this to find the run of a request. */
  accepts(run: Run, specName: string, op: IHttpOperation, request: IHttpRequest): { ok: boolean; problems: string[] } {
    const item = this.currentStep(run);
    if (!item) return { ok: false, problems: ['the workflow has finished'] };
    if (item.specName !== specName || item.operation.iid !== op.iid) {
      return { ok: false, problems: [`expects ${item.operation.iid} (${item.key})`] };
    }
    const problems = this.checkRequest(item, request, contextFor(item.instance, undefined, requestContext(op, request)));
    return { ok: problems.length === 0, problems };
  }

  isFinished(run: Run): boolean {
    return run.pos >= run.plan.length;
  }

  /** The first step of the workflow, for messages. */
  describeStart(): string {
    return this.firstStep ? `${this.firstStep.operation.iid} (${this.firstStep.key})` : 'nothing';
  }

  /** Pass the exit items: compute the outputs of the step that called the finished workflow. */
  private settle(run: Run): void {
    for (let item = run.plan[run.pos]; item?.kind === 'exit'; item = run.plan[run.pos]) {
      const caller = item.instance.caller;
      if (caller) {
        const ctx = contextForCall(item.instance);
        const outputs: Record<string, unknown> = {};
        for (const [name, parsed] of Object.entries(caller.step.outputs)) {
          const v = evaluateValue(parsed, ctx);
          if (v !== UNKNOWN) outputs[name] = v;
        }
        caller.instance.stepOutputs.set(caller.step.stepId, outputs);
      }
      run.pos++;
    }
  }

  unexpected(detail: string, problems: string[] = []): GatewayResponse {
    this.init.log('warn', `scenario ${this.name}: ${detail}`, problems.length ? problems : undefined);
    return problemFromTemplate(UNPROCESSABLE_ENTITY, detail, problems.length ? { validation: problems.map((message) => ({ message })) } : undefined);
  }

  private async unauthorized(specName: string, request: IHttpRequest): Promise<GatewayResponse> {
    this.init.log('warn', `scenario ${this.name}: the bearer token was not issued by the token scenario`);
    const documented = await this.init.host.mock(specName, request, 401);
    if (documented.ok && documented.response.statusCode === 401) return serialize(documented.response);
    return problemFromTemplate(UNAUTHORIZED, 'The bearer token was not issued by the token scenario.');
  }

  /**
   * Prism answers an invalid request with its own error response. Folly sends that response and
   * does not move the scenario on. A valid request gives the Prism result.
   */
  private checkPrism(prism: PrismResult): { early: GatewayResponse } | { prism: Extract<PrismResult, { ok: true }> } {
    if (!prism.ok) {
      return {
        early: {
          status: prism.error.status,
          headers: { 'content-type': 'application/problem+json', ...prism.error.headers },
          body: JSON.stringify(prism.error.problem),
        },
      };
    }
    if (prism.validations.input.some((v) => v.severity === DiagnosticSeverity.Error)) {
      this.init.log('warn', `scenario ${this.name}: the request does not match the spec`, prism.validations.input);
      return { early: serialize(prism.response) };
    }
    return { prism };
  }

  private async fail(specName: string, request: IHttpRequest, failure: { key: string; status: number }, label: string): Promise<GatewayResponse> {
    const checked = this.checkPrism(await this.init.host.mock(specName, request, failure.status));
    if ('early' in checked) return checked.early;
    const { prism } = checked;
    if (prism.validations.output.length) {
      // The failure response comes straight from the spec examples. Folly sends it and logs the violation, as for any example.
      this.init.log('warn', `scenario ${this.name}: the ${failure.status} response of ${failure.key} does not match its own schema`, prism.validations.output);
    }
    this.init.log('info', `scenario ${label}: ${failure.key} -> ${failure.status} (failure)`);
    return serialize(prism.response);
  }

  /** Returns undefined when the scenario leaves the request to the plain gateway (a tolerated read). */
  async handle(run: Run, specName: string, op: IHttpOperation, request: IHttpRequest): Promise<GatewayResponse | undefined> {
    if (this.isFinished(run)) {
      if (this.init.tolerantReads && op.method === 'get') return undefined;
      return this.unexpected(`The workflow of the scenario "${this.name}" has finished. Folly expects no more requests for it.`);
    }
    const item = run.plan[run.pos] as StepItem;
    if (item.specName !== specName || item.operation.iid !== op.iid) {
      if (this.init.tolerantReads && op.method === 'get') {
        this.init.log('info', `scenario ${this.label(run)}: ${op.iid} is not the next step (${item.key}). A read is answered from the store.`);
        return undefined;
      }
      return this.unexpected(`The scenario "${this.name}" expects ${item.operation.iid} (${item.key}), and it received ${op.iid}.`);
    }

    if (this.init.requireTokensFrom) {
      const token = /^Bearer\s+(.+)$/i.exec(header(request, 'authorization') ?? '')?.[1];
      if (token === undefined || !this.init.requireTokensFrom.has(token)) return this.unauthorized(specName, request);
    }

    const ctx = contextFor(item.instance, undefined, requestContext(op, request));
    const mismatches = this.checkRequest(item, request, ctx);
    if (mismatches.length) return this.unexpected(`The request does not match the step ${item.key} of the scenario "${this.name}".`, mismatches);

    // The failing step answers with a failure response each time, and the scenario does not move on.
    if (this.failure?.key === item.key) return this.fail(specName, request, this.failure, this.label(run));

    // A polling step answers "keep waiting" until the configured count or time ends the loop.
    let waiting = false;
    if (item.step.retry) {
      const loop = this.init.loops[item.key] as LoopConfig;
      const state = run.loopState.get(item.key) ?? { count: 0, startedAt: this.init.now() };
      run.loopState.set(item.key, state);
      waiting = 'iterations' in loop ? state.count < loop.iterations : this.init.now() - state.startedAt < loop.durationMs;
    }
    const conditions = waiting ? (item.step.retry as NonNullable<Step['retry']>).criteria : item.step.success;
    const { status, sets } = constraints(conditions, ctx);

    const checked = this.checkPrism(await this.init.host.mock(specName, request, status));
    if ('early' in checked) return checked.early;
    const { prism } = checked;

    let body: unknown = structuredClone(prism.response.body);
    let commit = () => {};
    let extraHeaders: Record<string, string> = {};
    const shaped = this.init.host.shape?.(specName, op, request, { ...prism.response, body }, (b) => validateResponse(item.operation, { ...prism.response, body: b }).length);
    if (shaped && 'invalid' in shaped) return this.unexpected(shaped.invalid);
    if (shaped && 'body' in shaped) {
      body = shaped.body;
      commit = shaped.commit;
      extraHeaders = absoluteLocation(shaped.headers, request.headers);
    }
    if (sets.length && (typeof body !== 'object' || body === null)) body = {};
    for (const { pointer, value } of sets) writePointer(body, pointer, value);
    let token: string | undefined;
    if (!waiting && this.tokenStep?.key === item.key) {
      token = this.init.issueTokensTo?.mint();
      writePointer(body, this.tokenStep.pointer, token);
    }

    const response = { statusCode: status, headers: { ...prism.response.headers, ...extraHeaders }, body };
    const violations = validateResponse(item.operation, response);
    if (violations.length) {
      this.init.log('warn', `scenario ${this.name}: the response for ${item.key} does not match the spec of ${specName}`, violations);
      return problemFromTemplate(VIOLATIONS, `The response that Folly built for ${item.key} does not match the spec. The flow or the spec has an error.`, {
        validation: violations.map((v) => ({ location: v.path, code: v.code, message: v.message })),
      });
    }

    commit();
    this.init.host.remember?.(specName, op, request, response, sets);
    this.init.log('info', `scenario ${this.label(run)}: ${item.key} -> ${status}${waiting ? ' (keep waiting)' : ''}`);
    if (waiting) {
      (run.loopState.get(item.key) as { count: number }).count++;
    } else {
      if (token !== undefined) this.init.issueTokensTo?.add(token);
      const out = contextFor(item.instance, { status, body }, requestContext(op, request));
      const outputs: Record<string, unknown> = {};
      for (const [name, parsed] of Object.entries(item.step.outputs)) {
        const v = evaluateValue(parsed, out);
        if (v !== UNKNOWN) outputs[name] = v;
      }
      item.instance.stepOutputs.set(item.step.stepId, outputs);
      run.pos++;
      this.settle(run);
    }
    return serialize(response);
  }

  /** Compare the request with the values that the flow gives for this step, where Folly knows them. */
  private checkRequest(item: StepItem, request: IHttpRequest, ctx: EvalContext): string[] {
    const problems: string[] = [];
    const pathParams = extractPathParams(item.operation.path, request.url.path);
    for (const p of item.step.parameters) {
      let actual: unknown;
      if (p.in === 'path') actual = pathParams[p.name];
      else if (p.in === 'query') actual = request.url.query?.[p.name];
      else if (p.in === 'header') actual = header(request, p.name);
      else continue;
      const m = matchValue(p.value, actual, ctx);
      if (!m.ok) problems.push(`${p.in} parameter ${p.name}: expected ${JSON.stringify(m.expected)}, received ${JSON.stringify(actual)}`);
    }
    if (item.step.payload) this.checkPayload(item.step.payload, request.body, '', ctx, problems);
    return problems;
  }

  private checkPayload(payload: Payload, actual: unknown, path: string, ctx: EvalContext, problems: string[]): void {
    if (payload.type === 'leaf') {
      const m = matchValue(payload.value, actual, ctx);
      if (!m.ok) problems.push(`body ${path || '/'}: expected ${JSON.stringify(m.expected)}, received ${JSON.stringify(actual)}`);
    } else if (payload.type === 'array') {
      payload.items.forEach((p, i) => this.checkPayload(p, Array.isArray(actual) ? actual[i] : undefined, `${path}/${i}`, ctx, problems));
    } else {
      const obj = typeof actual === 'object' && actual !== null && !Array.isArray(actual) ? (actual as Record<string, unknown>) : {};
      for (const [k, p] of Object.entries(payload.props)) this.checkPayload(p, obj[k], `${path}/${k}`, ctx, problems);
    }
  }
}

