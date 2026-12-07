import type { IHttpOperation } from './prism.js';
import type { MatchRule } from './scenario/runner.js';

/** A method and a path template of the spec, for example `PUT /fabric/v4/serviceProfiles/{uuid}`. */
export interface OperationRef {
  method: string;
  path: string;
}

export function parseOperationRef(text: unknown): OperationRef | undefined {
  const m = typeof text === 'string' ? /^(GET|POST|PUT|PATCH|DELETE)\s+(\/\S*)$/.exec(text.trim()) : null;
  return m ? { method: (m[1] as string).toLowerCase(), path: m[2] as string } : undefined;
}

export const refText = (ref: OperationRef) => `${ref.method.toUpperCase()} ${ref.path}`;

/** An operation that always answers with the same response. For a response that is not a resource, for example the list of accounts. */
export interface FixedResponse {
  name: string;
  operation: OperationRef;
  /** The status of the response. Default: 200. */
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

/** Some requests to an operation fail with a status that the spec documents. */
export interface Fault {
  name: string;
  operation: OperationRef;
  /** A status that the operation documents. Default: the lowest documented 4xx other than 401 and 403, or else the lowest 5xx. */
  status?: number;
  /** Only the requests that satisfy this rule count. */
  when?: MatchRule;
  /** The first N requests that count do not fail. Default: 0. */
  skip: number;
  /** After that, this many requests fail. Default: every request fails. */
  times?: number;
}

export function documentedStatuses(op: IHttpOperation): number[] {
  return op.responses.map((r) => Number(r.code)).filter((n) => Number.isInteger(n));
}

/** The lowest documented 4xx other than 401 and 403, or else the lowest 5xx. */
export function defaultFailureStatus(op: IHttpOperation): number | undefined {
  const documented = documentedStatuses(op);
  return documented.filter((n) => n >= 400 && n < 500 && n !== 401 && n !== 403).sort((a, b) => a - b)[0] ?? documented.filter((n) => n >= 500).sort((a, b) => a - b)[0];
}
