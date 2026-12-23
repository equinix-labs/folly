import { UNKNOWN, evaluateValue } from '../scenario/expressions.js';
import type { EvalContext } from '../scenario/expressions.js';
import type { ArazzoDoc, Workflow } from '../scenario/arazzo.js';
import { ScenarioError } from '../scenario/errors.js';
import type { ScenarioDef } from '../instances/files.js';
import type { Exchange } from './record.js';

export interface StepCoverage {
  /** The step ids from the claimed workflow down to the step, joined with "/". */
  path: string;
  operationId: string;
  covered: boolean;
  /** The scenario instances whose exchanges covered the step. */
  by: string[];
}

export interface FlowCoverage {
  workflowId: string;
  /** The scenarios that claim the workflow. */
  claimedBy: string[];
  covered: number;
  total: number;
  steps: StepCoverage[];
}

/**
 * Which steps of the claimed workflows did the exchanges exercise? A scenario claims a workflow with `implements`.
 * Only the exchanges of the instances of the claiming scenarios can cover a step, plus the exchanges of token
 * operations whose token an exchange of such an instance used. The status codes and the order are not read.
 */
export function analyze(docs: ArazzoDoc[], scenarios: ScenarioDef[], exchanges: Exchange[]): FlowCoverage[] {
  const workflows = new Map<string, Workflow>();
  for (const doc of docs) {
    for (const [id, wf] of doc.workflows) {
      if (workflows.has(id)) throw new ScenarioError(`The workflow id "${id}" is in more than one Arazzo document`);
      workflows.set(id, wf);
    }
  }
  const claims = new Map<string, string[]>();
  for (const scenario of scenarios) {
    for (const id of scenario.implements) {
      if (!workflows.has(id)) throw new ScenarioError(`The scenario "${scenario.name}" implements "${id}". No Arazzo document has a workflow with this id`);
      claims.set(id, [...(claims.get(id) ?? []), scenario.name]);
    }
  }

  const report: FlowCoverage[] = [];
  for (const [id, claimedBy] of claims) {
    const mine = exchanges.filter((e) => e.instance !== undefined && e.scenario !== undefined && claimedBy.includes(e.scenario));
    const groups = new Map<string, Exchange[]>();
    for (const e of mine) groups.set(e.instance as string, [...(groups.get(e.instance as string) ?? []), e]);
    const steps = new Map<string, StepCoverage>();
    const visit = (leaf: { path: string; operationId: string }, hit: string | undefined) => {
      const known = steps.get(leaf.path) ?? { path: leaf.path, operationId: leaf.operationId, covered: false, by: [] };
      if (hit !== undefined) {
        known.covered = true;
        if (!known.by.includes(hit)) known.by.push(hit);
      }
      steps.set(leaf.path, known);
    };
    // With no exchange at all, one empty run still lists every step as uncovered.
    for (const [instance, own] of groups.size > 0 ? groups : new Map<string, Exchange[]>([['', []]])) {
      const tokens = new Set(own.map((e) => e.bearer).filter((b): b is string => b !== undefined));
      const linked = exchanges.filter((e) => e.instance === undefined && e.issuedToken !== undefined && tokens.has(e.issuedToken));
      const pool = [...own, ...linked].sort((a, b) => a.seq - b.seq);
      walk(workflows, workflows.get(id) as Workflow, new Map(), [], pool, new Set(), (leaf, matched) => visit(leaf, matched ? instance : undefined));
    }
    const list = [...steps.values()];
    report.push({ workflowId: id, claimedBy, covered: list.filter((s) => s.covered).length, total: list.length, steps: list });
  }
  return report;
}

type Env = Map<string, unknown>;

/** Run one workflow over the exchanges of one instance. Each exchange covers at most one step. Returns the outputs of the workflow. */
function walk(
  workflows: Map<string, Workflow>,
  wf: Workflow,
  inputs: Env,
  prefix: string[],
  pool: Exchange[],
  used: Set<number>,
  emit: (leaf: { path: string; operationId: string }, matched: boolean) => void,
): Env {
  const outputsOf = new Map<string, Env>();
  const ctxFor = (extra: Partial<EvalContext> = {}): EvalContext => ({
    input: (n) => (inputs.has(n) ? inputs.get(n) : UNKNOWN),
    stepOutput: (s, n) => outputsOf.get(s)?.get(n) ?? UNKNOWN,
    output: () => UNKNOWN,
    ...extra,
  });
  for (const step of wf.steps) {
    const path = [...prefix, step.stepId];
    const out: Env = new Map();
    if (step.workflowId !== undefined) {
      const child = workflows.get(step.workflowId);
      if (!child) throw new ScenarioError(`The step ${path.join('/')} runs the workflow "${step.workflowId}", which the documents do not have`);
      const childInputs: Env = new Map(step.parameters.map((p) => [p.name, evaluateValue(p.value, ctxFor())]));
      const childOutputs = walk(workflows, child, childInputs, path, pool, used, emit);
      for (const [name, value] of Object.entries(step.outputs)) out.set(name, evaluateValue(value, ctxFor({ output: (n) => childOutputs.get(n) ?? UNKNOWN })));
    } else if (step.operation) {
      const { operationId } = step.operation;
      const constraints = step.parameters
        .filter((p) => p.in === 'path')
        .map((p) => [p.name, evaluateValue(p.value, ctxFor())] as const)
        .filter(([, v]) => v !== UNKNOWN);
      const hit = pool.find((e) => !used.has(e.seq) && e.operationId === operationId && constraints.every(([name, v]) => e.pathParams[name] === String(v)));
      emit({ path: path.join('/'), operationId }, hit !== undefined);
      if (hit) {
        used.add(hit.seq);
        const ctx = ctxFor({
          response: { status: hit.status, body: hit.responseBody },
          request: { body: hit.requestBody, path: hit.pathParams, query: {}, headers: {} },
        });
        for (const [name, value] of Object.entries(step.outputs)) out.set(name, evaluateValue(value, ctx));
      }
    }
    outputsOf.set(step.stepId, out);
  }
  const result: Env = new Map();
  for (const [name, value] of Object.entries(wf.outputs)) result.set(name, evaluateValue(value, ctxFor()));
  return result;
}

/** The report as text: one line for each workflow, then one line for each step. */
export function renderReport(report: FlowCoverage[]): string {
  const lines: string[] = [];
  for (const flow of report) {
    const percent = flow.total === 0 ? 100 : Math.round((flow.covered / flow.total) * 100);
    lines.push(`${flow.workflowId}: ${flow.covered} of ${flow.total} steps covered (${percent}%). Claimed by: ${flow.claimedBy.join(', ')}`);
    for (const s of flow.steps) lines.push(`  ${s.covered ? 'covered  ' : 'MISSING  '}${s.path} (${s.operationId})${s.by.length ? ` by ${s.by.join(', ')}` : ''}`);
  }
  return lines.join('\n');
}
