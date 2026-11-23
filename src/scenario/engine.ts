import { readFile } from 'node:fs/promises';
import type { LogFn } from '../log.js';
import type { IHttpOperation } from '../prism.js';
import { parseArazzo } from './arazzo.js';
import type { ArazzoDoc } from './arazzo.js';
import type { FollyConfig } from './config.js';
import { ScenarioError } from './errors.js';
import { buildPlan } from './plan.js';
import { Scenario, TokenStore } from './runner.js';
import type { ScenarioHost } from './runner.js';

export interface EngineHost extends ScenarioHost {
  specs: Array<{ name: string; url?: string }>;
  operationsOf(specName: string): IHttpOperation[];
}

/** All scenarios of one Folly process. Each API operation belongs to at most one scenario. */
export class ScenarioEngine {
  private constructor(
    readonly scenarios: Scenario[],
    private readonly byOperation: Map<string, Scenario>,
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
    const byOperation = new Map<string, Scenario>();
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
          const other = byOperation.get(key);
          if (other) problems.push(`scenarios "${other.name}" and "${c.name}" both use the operation ${key}`);
          else byOperation.set(key, scenario);
        }
        scenarios.push(scenario);
      } catch (e) {
        if (!(e instanceof ScenarioError)) throw e;
        problems.push(`scenario "${c.name}": ${e.message}`);
      }
    }
    if (problems.length) throw new ScenarioError(`${config.file}: the scenarios cannot start`, problems);
    return new ScenarioEngine(scenarios, byOperation);
  }

  scenarioFor(specName: string, operation: IHttpOperation): Scenario | undefined {
    return operation.iid === undefined ? undefined : this.byOperation.get(`${specName}:${operation.iid}`);
  }
}
