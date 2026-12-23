import type { LogFn } from '../log.js';
import type { ListRule } from '../mock-rules.js';
import type { IHttpOperation, IHttpRequest } from '../prism.js';
import { UNKNOWN, readPointer } from '../scenario/expressions.js';
import { matchProblems } from '../match.js';
import type { MatchRule } from '../match.js';
import type { ResourceBehavior } from '../state/behavior.js';
import type { ResourceStore } from '../state/store.js';
import { REFERENCE } from './files.js';
import type { FaultRole, ScenarioDef, ScenarioSlot, SlotFault } from './files.js';

/** One use of a scenario: the resources that its slots hold. Many instances of one scenario can be active at the same time. */
export class Instance {
  /** Slot name to resource id. */
  readonly slots = new Map<string, string>();
  constructor(
    readonly id: number,
    readonly scenario: ScenarioDef,
  ) {}
  get label(): string {
    return `${this.scenario.name}#${this.id}`;
  }
}

/** The slot that takes a create request, and the instance that holds it (a new instance, if the slot starts one). */
export interface CreateChoice {
  scenario: ScenarioDef;
  slot: ScenarioSlot;
  instance?: Instance;
}

/** The list rule that answers a request, and the ids that it returns. */
export interface ListChoice {
  instance: Instance;
  rule: ListRule;
  behavior: ResourceBehavior;
  ids: string[];
}

/**
 * The instances of the scenario files. A create request that a slot takes puts the new resource in that slot, and the
 * resource then follows the lifecycle of the slot. A request that no scenario takes goes the plain way.
 */
export class Instances {
  private readonly instances: Instance[] = [];
  private counter = 0;
  /** The requests that satisfied the `when` of each fault so far. */
  private readonly faultSeen = new Map<string, number>();

  constructor(
    private readonly scenarios: ScenarioDef[],
    private readonly store: ResourceStore,
    private readonly log: LogFn,
  ) {}

  /** The value of a reference in an instance, or UNKNOWN when its slot is empty or the property does not exist. */
  private resolve(instance: Instance, text: string): unknown {
    const m = REFERENCE.exec(text);
    if (!m) return text;
    const slot = instance.scenario.slots.find((s) => s.name === m[1]);
    const id = instance.slots.get(m[1] as string);
    if (!slot || id === undefined) return UNKNOWN;
    if (!m[2]) return id;
    const body = this.store.peek(slot.behavior.collection as string, id);
    return body ? readPointer(body, m[2].replace(/\./g, '/')) : UNKNOWN;
  }

  /** The rule with every reference replaced by its value, or undefined when a reference has no value yet. */
  private resolveRule(instance: Instance, rule: MatchRule | undefined): MatchRule | undefined | null {
    if (!rule) return undefined;
    let missing = false;
    const swap = (v: unknown): unknown => {
      if (typeof v === 'string' && REFERENCE.test(v)) {
        const value = this.resolve(instance, v);
        if (value === UNKNOWN) missing = true;
        return value === UNKNOWN ? v : value;
      }
      return v;
    };
    const out: MatchRule = {};
    for (const part of ['body', 'query', 'header', 'path'] as const) {
      const source = rule[part];
      if (source) (out as Record<string, unknown>)[part] = Object.fromEntries(Object.entries(source).map(([k, v]) => [k, swap(v)]));
    }
    return missing ? null : out;
  }

  private takes(instance: Instance | undefined, when: MatchRule | undefined, request: IHttpRequest, path: string): boolean {
    const rule = instance ? this.resolveRule(instance, when) : when;
    if (rule === null) return false;
    return rule === undefined || matchProblems(rule, request, path).length === 0;
  }

  /**
   * The slot that takes a create request. For each scenario in order: a slot that is still empty in an active instance (the oldest
   * instance first), else the first slot, which starts a new instance. Undefined when no scenario takes the request.
   */
  chooseCreate(op: IHttpOperation, request: IHttpRequest): CreateChoice | undefined {
    if (op.method !== 'post') return undefined;
    for (const scenario of this.scenarios) {
      for (const instance of this.instances.filter((i) => i.scenario === scenario)) {
        for (const slot of scenario.slots) {
          if (slot.behavior.collection !== op.path || instance.slots.has(slot.name)) continue;
          if (this.takes(instance, slot.when, request, op.path)) return { scenario, slot, instance };
        }
      }
      const first = scenario.slots[0];
      if (first && first.behavior.collection === op.path && this.takes(undefined, first.when, request, op.path)) return { scenario, slot: first };
    }
    return undefined;
  }

  /**
   * The fault that fails a request, or undefined. A create is judged by the slot that takes it (the count is for the slot, because no
   * instance exists yet). A read, an update, and a delete are judged by the slot that holds the resource (the count is for the instance).
   */
  faultFor(role: FaultRole, collectionPath: string, id: string | undefined, choice: CreateChoice | undefined, op: IHttpOperation, request: IHttpRequest): { fault: SlotFault; label: string } | undefined {
    let scenario: ScenarioDef | undefined;
    let slot: ScenarioSlot | undefined;
    let instance: Instance | undefined;
    let scope: string;
    if (role === 'create') {
      if (!choice) return undefined;
      ({ scenario, slot, instance } = choice);
      scope = `${scenario.name}/${slot.name}`;
    } else {
      if (id === undefined) return undefined;
      for (const candidate of this.instances) {
        const name = [...candidate.slots].find(([slotName, held]) => held === id && candidate.scenario.slots.find((s) => s.name === slotName)?.behavior.collection === collectionPath)?.[0];
        if (name !== undefined) {
          instance = candidate;
          scenario = candidate.scenario;
          slot = scenario.slots.find((s) => s.name === name);
          break;
        }
      }
      if (!instance || !slot) return undefined;
      scope = `${instance.id}/${slot.name}`;
    }
    for (const [i, fault] of slot.faults.entries()) {
      if (fault.on !== role || !this.takes(instance, fault.when, request, op.path)) continue;
      const key = `${scope}/${i}`;
      const seen = (this.faultSeen.get(key) ?? 0) + 1;
      this.faultSeen.set(key, seen);
      const n = seen - fault.skip;
      if (n < 1 || (fault.times !== undefined && n > fault.times)) continue;
      return { fault, label: `${instance ? instance.label : scenario?.name}.${slot.name}` };
    }
    return undefined;
  }

  /** The instance and the slot that hold a resource, or undefined when no scenario instance holds it. */
  holderOf(id: string): { label: string; scenario: string; slot: string } | undefined {
    for (const instance of this.instances) {
      for (const [slot, held] of instance.slots) if (held === id) return { label: instance.label, scenario: instance.scenario.name, slot };
    }
    return undefined;
  }

  /** Call this after the store kept the new resource. */
  bind(choice: CreateChoice, id: string): void {
    const instance = choice.instance ?? this.start(choice.scenario);
    instance.slots.set(choice.slot.name, id);
    this.log('info', `scenario ${instance.label}: the slot "${choice.slot.name}" holds ${id}`);
  }

  private start(scenario: ScenarioDef): Instance {
    const instance = new Instance(++this.counter, scenario);
    this.instances.push(instance);
    return instance;
  }

  /** The list rule of an instance that answers a request, or undefined when no instance has a rule that takes it. */
  chooseList(op: IHttpOperation, request: IHttpRequest, label: string): ListChoice | undefined {
    const found: ListChoice[] = [];
    for (const scenario of this.scenarios) {
      for (const rule of scenario.lists) {
        if (rule.operation.method !== op.method || rule.operation.path !== op.path) continue;
        for (const instance of this.instances.filter((i) => i.scenario === scenario)) {
          if (!this.takes(instance, rule.when, request, op.path)) continue;
          const ids = (rule.return as string[]).map((r) => this.resolve(instance, r)).filter((v): v is string => typeof v === 'string' && !REFERENCE.test(v));
          // A reference to an empty slot gives no id. The instance cannot answer yet.
          if (ids.length === 0 && (rule.return as string[]).some((r) => REFERENCE.test(r))) continue;
          const slotName = (rule.return as string[]).map((r) => REFERENCE.exec(r)?.[1]).find((n) => n !== undefined);
          const behavior = slotName ? scenario.slots.find((s) => s.name === slotName)?.behavior : undefined;
          if (!behavior) continue;
          found.push({ instance, rule, behavior, ids });
        }
      }
    }
    if (found.length > 1) {
      this.log('warn', `${label}: ${found.length} scenario instances can answer (${found.map((f) => f.instance.label).join(', ')}). Folly uses the oldest. Add a "when" with a reference to tell them apart.`);
    }
    return found[0];
  }
}
