import { readFile } from 'node:fs/promises';
import type { LogFn } from '../log.js';
import type { IHttpOperation } from '../prism.js';
import { parseArazzo } from './arazzo.js';
import type { ArazzoDoc } from './arazzo.js';
import type { FollyConfig } from './config.js';
import { ScenarioError } from './errors.js';
import { buildPlan } from './plan.js';
import { Scenario, TokenStore } from './runner.js';
import type { Run, ScenarioHost } from './runner.js';
import type { GatewayResponse } from '../http-response.js';
import type { IHttpRequest } from '../prism.js';

export interface EngineHost extends ScenarioHost {
  specs: Array<{ name: string; url?: string }>;
  operationsOf(specName: string): IHttpOperation[];
}

/**
 * All scenarios of one Folly process. A scenario is a template: each create request that it accepts starts a
 * new run of its workflow, and many runs can be active at the same time. An API operation belongs to one
 * scenario, unless every scenario that uses it has a `match` rule, which says which create request starts its runs.
 */
export class ScenarioEngine {
  private constructor(
    readonly scenarios: Scenario[],
    private readonly byOperation: Map<string, Scenario[]>,
    private readonly host: EngineHost,
  ) {}

  static async create(config: FollyConfig, host: EngineHost, log: LogFn, now: () => number = Date.now): Promise<ScenarioEngine> {
    const problems: string[] = [];
    const docs = new Map<string, ArazzoDoc>();
    const doc = async (path: string): Promise<ArazzoDoc> => {
      let d = docs.get(path);
      if (!d) {
        let text: string;
        try {
          text = await readFile(path, 'utf8');
        } catch {
          throw new ScenarioError(`Cannot read the flow ${path}`);
        }
        d = parseArazzo(text, path);
        docs.set(path, d);
      }
      return d;
    };

    const names = new Set(config.scenarios.map((s) => s.name));
    const issuers = new Map<string, TokenStore>();
    for (const s of config.scenarios) {
      if (!s.auth) continue;
      if (!names.has(s.auth)) problems.push(`scenario "${s.name}": "auth" names the scenario "${s.auth}", and it does not exist`);
      else if (s.auth === s.name) problems.push(`scenario "${s.name}": "auth" cannot name the scenario itself`);
      else if (!issuers.has(s.auth)) issuers.set(s.auth, new TokenStore());
    }

    const scenarios: Scenario[] = [];
    const byOperation = new Map<string, Scenario[]>();
    for (const c of config.scenarios) {
      try {
        const arazzo = await doc(c.flow);
        const env = {
          doc: arazzo,
          specForUrl: (url: string) => host.specs.find((s) => s.url === url)?.name,
          operationsOf: (name: string) => host.operationsOf(name),
        };
        const first = buildPlan(env, c.workflow, c.inputs);
        const steps = first.filter((i) => i.kind === 'step');
        const repeatable = steps.length === 1 && !steps.some((i) => i.kind === 'step' && i.step.retry);
        const authStore = c.auth ? issuers.get(c.auth) : undefined;
        const scenario = new Scenario({
          name: c.name,
          buildPlan: () => buildPlan(env, c.workflow, c.inputs),
          loops: c.loops,
          ...(c.outcome === 'failure' ? { failure: { ...(c.failAt ? { key: c.failAt } : {}), ...(c.failWith ? { status: c.failWith } : {}) } } : {}),
          repeatable,
          ...(c.tolerantReads ? { tolerantReads: true } : {}),
          ...(c.match ? { match: c.match } : {}),
          ...(authStore ? { requireTokensFrom: authStore } : {}),
          ...(issuers.has(c.name) ? { issueTokensTo: issuers.get(c.name) as TokenStore } : {}),
          host,
          now,
          log,
        });

        const missing = scenario.requiredLoopKeys.filter((k) => !(k in c.loops));
        const unknown = Object.keys(c.loops).filter((k) => !scenario.loopKeys.includes(k));
        if (missing.length) problems.push(`scenario "${c.name}": set "loops" for every polling step that the client can reach. Missing: ${missing.join(', ')}`);
        if (unknown.length) problems.push(`scenario "${c.name}": "loops" names steps that are not polling steps: ${unknown.join(', ')}. Polling steps: ${scenario.loopKeys.join(', ') || 'none'}`);

        for (const key of scenario.owned) {
          const others = byOperation.get(key) ?? [];
          const unmatched = [...others, scenario].filter((o) => !o.hasMatch);
          if (others.length > 0 && unmatched.length > 0) {
            problems.push(
              `scenarios "${others[0]?.name}" and "${c.name}" both use the operation ${key}. ` +
                `Give each scenario that uses it a "match" rule, so that Folly can tell which scenario a create request starts.`,
            );
          } else byOperation.set(key, [...others, scenario]);
        }
        scenarios.push(scenario);
      } catch (e) {
        if (!(e instanceof ScenarioError)) throw e;
        problems.push(`scenario "${c.name}": ${e.message}`);
      }
    }
    if (problems.length) throw new ScenarioError(`${config.file}: the scenarios cannot start`, problems);
    return new ScenarioEngine(scenarios, byOperation, host);
  }

  /**
   * Find the run that a request belongs to, or start one. Returns undefined when no scenario uses the operation.
   * The response is undefined when the scenario leaves the request (a tolerated read) to the plain gateway.
   *
   * 1. A run that expects the request gets it. The id in the path, and the other values that the flow knows,
   *    tell the runs apart.
   * 2. A request that is the first step of a workflow starts a run of the scenario whose `match` rule it satisfies.
   * 3. A read that no run expects goes to the resource store, in a scenario with `tolerantReads`.
   * 4. Any other request gets a 422 that says what the runs expect.
   */
  async route(specName: string, op: IHttpOperation, request: IHttpRequest): Promise<{ scenario: string; response: GatewayResponse | undefined } | undefined> {
    const templates = op.iid === undefined ? undefined : this.byOperation.get(`${specName}:${op.iid}`);
    if (!templates?.length) return undefined;

    const answer = async (t: Scenario, run: Run) => {
      const response = await t.handle(run, specName, op, request);
      this.settle(t, run);
      return { scenario: t.name, response };
    };

    for (const t of templates) {
      for (const run of t.runs) if (t.accepts(run, specName, op, request).ok) return answer(t, run);
    }

    const starters = templates.filter((t) => t.startsWith(specName, op));
    const chosen = starters.find((t) => t.matchProblems(request).length === 0);
    if (chosen) return answer(chosen, chosen.newRun());

    // A resource with a lifecycle (a `resources` entry) is not the business of a scenario: the store answers.
    if (this.host.lifecycle?.(specName, op)) return { scenario: templates[0]?.name as string, response: undefined };

    if (starters.length > 0) {
      const problems = starters.map((t) => `${t.name}: ${t.matchProblems(request).join('; ')}`);
      return { scenario: starters[0]?.name as string, response: (starters[0] as Scenario).unexpected('No scenario starts with this request. Its values do not match the "match" rule of any scenario.', problems) };
    }

    if (op.method === 'get' && templates.some((t) => t.tolerantReads)) {
      return { scenario: templates[0]?.name as string, response: undefined };
    }

    const active = templates.flatMap((t) => t.runs.map((run) => ({ t, run })));
    if (active.length === 1) return answer((active[0] as { t: Scenario }).t, (active[0] as { run: Run }).run); // its own message says what is wrong
    const first = templates[0] as Scenario;
    if (active.length === 0) {
      const finished = templates.find((t) => t.finishedRuns > 0);
      if (finished) return { scenario: finished.name, response: finished.unexpected(`The workflow of the scenario "${finished.name}" has finished. Folly expects no more requests for it.`) };
      return { scenario: first.name, response: first.unexpected(`The scenario "${first.name}" expects ${first.describeStart()}, and it received ${op.iid}.`) };
    }
    const problems = active.map(({ t, run }) => `${t.label(run)}: ${t.accepts(run, specName, op, request).problems.join('; ')}`);
    return { scenario: first.name, response: first.unexpected(`No active run expects ${op.iid} with these values.`, problems) };
  }

  /** Keep a run that has moved on, and forget a run that has finished (or has not moved on). */
  private settle(t: Scenario, run: Run): void {
    const index = t.runs.indexOf(run);
    if (t.isFinished(run)) {
      t.finishedRuns++;
      if (index >= 0) t.runs.splice(index, 1);
    } else if (index < 0 && (run.pos > 0 || run.loopState.size > 0)) {
      t.runs.push(run);
      t.startedRuns++;
    }
  }
}
