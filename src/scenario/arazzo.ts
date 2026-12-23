import { readFile, readdir, stat } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { ScenarioError } from './errors.js';
import { parseCondition, parseValue } from './expressions.js';
import type { Condition, ParsedValue } from './expressions.js';

export interface Param {
  name: string;
  /** `path`, `query`, `header`, or `cookie`. A parameter of a workflow step has no location. */
  in?: string;
  value: ParsedValue;
}

/** The request body of a step, with each string parsed as a literal, an expression, or a template. */
export type Payload =
  | { type: 'leaf'; value: ParsedValue }
  | { type: 'array'; items: Payload[] }
  | { type: 'object'; props: Record<string, Payload> };

export interface Step {
  stepId: string;
  /** The step calls an API operation. */
  operation?: { source: string; operationId: string };
  /** The step runs another workflow of the same document. */
  workflowId?: string;
  parameters: Param[];
  payload?: Payload;
  success: Condition[];
  /** The `retry` action of `onFailure`. The criteria describe a response that means "keep waiting". */
  retry?: { name: string; criteria: Condition[] };
  outputs: Record<string, ParsedValue>;
}

export interface Workflow {
  workflowId: string;
  steps: Step[];
  outputs: Record<string, ParsedValue>;
}

export interface ArazzoDoc {
  path: string;
  /** Source description name to URL. */
  sources: Record<string, string>;
  workflows: Map<string, Workflow>;
  /** What a tolerant read skipped. Always empty after a strict read. */
  warnings: string[];
}

export interface ParseOptions {
  /**
   * Skip what Folly does not support and report it in `warnings`, instead of throwing. The coverage analysis reads only the steps,
   * the operations, the path parameters, and the outputs, so it does not need the features that a flow engine would need.
   */
  tolerant?: boolean;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

function compilePayload(raw: unknown): Payload {
  if (Array.isArray(raw)) return { type: 'array', items: raw.map(compilePayload) };
  if (isObj(raw)) return { type: 'object', props: Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, compilePayload(v)])) };
  return { type: 'leaf', value: parseValue(raw) };
}

/**
 * Read the part of Arazzo 1.0 that Folly supports. A strict read (the default) throws an error that names each feature
 * that Folly does not support. A tolerant read skips the feature and adds a warning. It still throws when the document has no workflow.
 */
export function parseArazzo(text: string, path: string, options: ParseOptions = {}): ArazzoDoc {
  const problems: string[] = [];
  const warnings: string[] = [];
  const tolerant = options.tolerant === true;
  const bad = (where: string, message: string) => (tolerant ? warnings : problems).push(`${where}: ${message}`);

  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (e) {
    throw new ScenarioError(`${path} is not valid YAML: ${(e as Error).message}`);
  }
  if (!isObj(raw) || typeof raw.arazzo !== 'string') throw new ScenarioError(`${path} is not an Arazzo document (no "arazzo" version)`);

  const sources: Record<string, string> = {};
  for (const [i, sd] of (Array.isArray(raw.sourceDescriptions) ? raw.sourceDescriptions : []).entries()) {
    if (isObj(sd) && typeof sd.name === 'string' && typeof sd.url === 'string') sources[sd.name] = sd.url;
    else bad(`sourceDescriptions[${i}]`, 'needs a name and a url');
  }

  const parseConditions = (where: string, list: unknown): Condition[] => {
    const out: Condition[] = [];
    for (const [i, c] of (Array.isArray(list) ? list : []).entries()) {
      try {
        if (!isObj(c) || typeof c.condition !== 'string') throw new ScenarioError('needs a "condition" string');
        if (c.type !== undefined && c.type !== 'simple') throw new ScenarioError(`criteria of type "${String(c.type)}" are not supported`);
        if (c.context !== undefined) throw new ScenarioError('"context" is not supported');
        out.push(parseCondition(c.condition));
      } catch (e) {
        bad(`${where}[${i}]`, (e as Error).message);
      }
    }
    return out;
  };

  const parseOutputs = (where: string, o: unknown): Record<string, ParsedValue> => {
    const out: Record<string, ParsedValue> = {};
    for (const [name, v] of Object.entries(isObj(o) ? o : {})) {
      try {
        out[name] = parseValue(v);
      } catch (e) {
        bad(`${where}.${name}`, (e as Error).message);
      }
    }
    return out;
  };

  const workflows = new Map<string, Workflow>();
  for (const [wi, w] of (Array.isArray(raw.workflows) ? raw.workflows : []).entries()) {
    if (!isObj(w) || typeof w.workflowId !== 'string') {
      bad(`workflows[${wi}]`, 'needs a workflowId');
      continue;
    }
    const wf = w.workflowId;
    if (w.successActions !== undefined || w.failureActions !== undefined || w.dependsOn !== undefined) {
      bad(wf, 'successActions, failureActions, and dependsOn are not supported');
    }
    const steps: Step[] = [];
    for (const [si, s] of (Array.isArray(w.steps) ? w.steps : []).entries()) {
      if (!isObj(s) || typeof s.stepId !== 'string') {
        bad(`${wf}.steps[${si}]`, 'needs a stepId');
        continue;
      }
      const where = `${wf}.${s.stepId}`;
      const step: Step = { stepId: s.stepId, parameters: [], success: [], outputs: {} };

      if (typeof s.operationId === 'string') {
        const m = /^\$sourceDescriptions\.([^.]+)\.(.+)$/.exec(s.operationId);
        if (m) step.operation = { source: m[1] as string, operationId: m[2] as string };
        else bad(where, `operationId "${s.operationId}" must look like $sourceDescriptions.<name>.<operationId>`);
      } else if (typeof s.workflowId === 'string') {
        const m = /^\$workflows\.(.+)$/.exec(s.workflowId);
        if (m) step.workflowId = m[1] as string;
        else bad(where, `workflowId "${s.workflowId}" must look like $workflows.<workflowId>`);
      } else {
        bad(where, 'needs an operationId or a workflowId (operationPath is not supported)');
        if (tolerant) continue;
      }
      if (tolerant && !step.operation && step.workflowId === undefined) continue;

      for (const [pi, p] of (Array.isArray(s.parameters) ? s.parameters : []).entries()) {
        if (!isObj(p) || typeof p.name !== 'string') {
          bad(`${where}.parameters[${pi}]`, 'needs a name');
          continue;
        }
        if (step.operation && typeof p.in !== 'string') bad(`${where}.parameters[${pi}]`, 'needs "in"');
        try {
          step.parameters.push({ name: p.name, ...(typeof p.in === 'string' ? { in: p.in } : {}), value: parseValue(p.value) });
        } catch (e) {
          bad(`${where}.parameters[${pi}]`, (e as Error).message);
        }
      }
      if (isObj(s.requestBody) && s.requestBody.payload !== undefined) {
        try {
          step.payload = compilePayload(s.requestBody.payload);
        } catch (e) {
          bad(`${where}.requestBody`, (e as Error).message);
        }
      }
      step.success = parseConditions(`${where}.successCriteria`, s.successCriteria);
      step.outputs = parseOutputs(`${where}.outputs`, s.outputs);

      if (s.onSuccess !== undefined) bad(where, 'onSuccess is not supported');
      const failure = Array.isArray(s.onFailure) ? s.onFailure : [];
      if (failure.length > 1) bad(where, 'Folly supports one onFailure action for each step');
      for (const a of failure.slice(0, 1)) {
        if (!isObj(a) || a.type !== 'retry') bad(`${where}.onFailure`, `actions of type "${isObj(a) ? String(a.type) : '?'}" are not supported (only retry)`);
        else if (a.stepId !== undefined || a.workflowId !== undefined) bad(`${where}.onFailure`, 'a retry action with stepId or workflowId is not supported');
        else if (!Array.isArray(a.criteria) || a.criteria.length === 0) bad(`${where}.onFailure`, 'a retry action needs criteria that describe the "keep waiting" response');
        else step.retry = { name: String(a.name ?? 'retry'), criteria: parseConditions(`${where}.onFailure.criteria`, a.criteria) };
      }
      steps.push(step);
    }
    workflows.set(wf, { workflowId: wf, steps, outputs: parseOutputs(`${wf}.outputs`, w.outputs) });
  }
  if (workflows.size === 0) problems.push(`${path}: has no workflows`);
  if (problems.length) throw new ScenarioError(`${path} uses Arazzo features that Folly cannot mock`, problems);
  return { path, sources, workflows, warnings };
}

/** Read Arazzo files. A directory gives every `.arazzo.yaml` file in it, and in its folders. */
export async function loadArazzoDocs(paths: string[], options: ParseOptions = {}): Promise<ArazzoDoc[]> {
  const files: string[] = [];
  const collect = async (path: string): Promise<void> => {
    let info;
    try {
      info = await stat(path);
    } catch {
      throw new ScenarioError(`Cannot read the Arazzo path ${path}`);
    }
    if (!info.isDirectory()) files.push(path);
    else for (const name of (await readdir(path)).sort()) {
      const full = join(path, name);
      if ((await stat(full)).isDirectory() || (name.endsWith('.arazzo.yaml') && extname(name) === '.yaml')) await collect(full);
    }
  };
  for (const path of paths) await collect(path);
  return Promise.all(files.map(async (f) => parseArazzo(await readFile(f, 'utf8'), f, options)));
}
