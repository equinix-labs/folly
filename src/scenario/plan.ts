import type { IHttpOperation } from '../prism.js';
import type { ArazzoDoc, Step, Workflow } from './arazzo.js';
import { ScenarioError } from './errors.js';
import { UNKNOWN, evaluateValue } from './expressions.js';
import type { Condition, EvalContext } from './expressions.js';

/** One run of a workflow. A workflow that another workflow calls has its own instance. */
export interface Instance {
  workflow: Workflow;
  stepOutputs: Map<string, Record<string, unknown>>;
  inputs: (name: string) => unknown;
  caller?: { instance: Instance; step: Step };
}

export interface StepItem {
  kind: 'step';
  /** `<workflowId>.<stepId>`. The configuration uses this name. */
  key: string;
  instance: Instance;
  step: Step;
  specName: string;
  operation: IHttpOperation;
}

/** The end of a called workflow. Folly then computes the outputs of the step that called it. */
export interface ExitItem {
  kind: 'exit';
  instance: Instance;
}

export type PlanItem = StepItem | ExitItem;

export interface PlanEnv {
  doc: ArazzoDoc;
  /** The name of the spec that has this source URL in the spec store. */
  specForUrl(url: string): string | undefined;
  operationsOf(specName: string): IHttpOperation[];
}

const MAX_DEPTH = 10;

export function contextFor(instance: Instance, response?: { status: number; body: unknown }, request?: EvalContext['request']): EvalContext {
  return {
    input: (name) => instance.inputs(name),
    stepOutput: (stepId, name) => {
      const value = instance.stepOutputs.get(stepId)?.[name];
      return value === undefined ? UNKNOWN : value;
    },
    output: () => UNKNOWN,
    ...(response ? { response } : {}),
    ...(request ? { request } : {}),
  };
}

/** The context for the `outputs` of a step that calls a workflow. `$outputs.x` is an output of that workflow. */
export function contextForCall(child: Instance): EvalContext {
  const parent = child.caller as NonNullable<Instance['caller']>;
  return {
    ...contextFor(parent.instance),
    output: (name) => {
      const out = child.workflow.outputs[name];
      return out ? evaluateValue(out, contextFor(child)) : UNKNOWN;
    },
  };
}

function checkConditions(where: string, conditions: Condition[], operation: IHttpOperation, problems: string[]): void {
  const status = conditions.find((c) => c.lhs.kind === 'statusCode');
  if (!status || status.rhs.kind !== 'literal' || typeof status.rhs.value !== 'number') {
    problems.push(`${where}: needs a condition "$statusCode == <number>"`);
  } else if (!operation.responses.some((r) => r.code === String(status.rhs.kind === 'literal' ? status.rhs.value : ''))) {
    problems.push(`${where}: the operation ${operation.iid} does not document status ${String(status.rhs.value)}`);
  }
  for (const c of conditions) {
    if (c.lhs.kind !== 'statusCode' && !(c.lhs.kind === 'responseBody' && c.lhs.pointer !== '')) {
      problems.push(`${where}: "${c.text}" must compare $statusCode or a field of $response.body#/<pointer>`);
    }
  }
}

/**
 * Turn a workflow into the list of requests that Folly expects, in order. A step that calls a
 * workflow is replaced by the steps of that workflow, followed by an exit item. This function
 * throws a ScenarioError that names every problem in the flow.
 */
export function buildPlan(env: PlanEnv, workflowId: string, topInputs: Record<string, unknown>): PlanItem[] {
  const problems: string[] = [];
  const plan: PlanItem[] = [];

  const expand = (instance: Instance, depth: number): void => {
    if (depth > MAX_DEPTH) {
      problems.push(`${instance.workflow.workflowId}: workflows call each other more than ${MAX_DEPTH} levels deep`);
      return;
    }
    for (const step of instance.workflow.steps) {
      const key = `${instance.workflow.workflowId}.${step.stepId}`;
      if (step.workflowId !== undefined) {
        const child = env.doc.workflows.get(step.workflowId);
        if (!child) {
          problems.push(`${key}: the workflow "${step.workflowId}" does not exist`);
          continue;
        }
        const childInstance: Instance = {
          workflow: child,
          stepOutputs: new Map(),
          inputs: (name) => {
            const p = step.parameters.find((q) => q.name === name);
            return p ? evaluateValue(p.value, contextFor(instance)) : UNKNOWN;
          },
          caller: { instance, step },
        };
        expand(childInstance, depth + 1);
        plan.push({ kind: 'exit', instance: childInstance });
        continue;
      }

      const { source, operationId } = step.operation as NonNullable<Step['operation']>;
      const url = env.doc.sources[source];
      if (!url) {
        problems.push(`${key}: the source description "${source}" does not exist`);
        continue;
      }
      const specName = env.specForUrl(url);
      if (!specName) {
        problems.push(`${key}: ${url} is not in the spec directory. Run "folly sync", or check the URL.`);
        continue;
      }
      const operation = env.operationsOf(specName).find((o) => o.iid === operationId);
      if (!operation) {
        problems.push(`${key}: the spec "${specName}" has no operationId "${operationId}"`);
        continue;
      }
      checkConditions(`${key} successCriteria`, step.success, operation, problems);
      if (step.retry) checkConditions(`${key} onFailure.criteria`, step.retry.criteria, operation, problems);
      plan.push({ kind: 'step', key, instance, step, specName, operation });
    }
  };

  const workflow = env.doc.workflows.get(workflowId);
  if (!workflow) throw new ScenarioError(`${env.doc.path} has no workflow "${workflowId}". It has: ${[...env.doc.workflows.keys()].join(', ')}`);
  const top: Instance = {
    workflow,
    stepOutputs: new Map(),
    inputs: (name) => (Object.hasOwn(topInputs, name) ? topInputs[name] : UNKNOWN),
  };
  expand(top, 0);
  plan.push({ kind: 'exit', instance: top });
  if (problems.length) throw new ScenarioError(`The workflow "${workflowId}" in ${env.doc.path} cannot be mocked`, problems);
  return plan;
}
