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

/** A resource that exists when Folly starts. Its body must hold the id: the property that the URL of the resource uses. */
export interface SeedItem {
  /** The values of the path parameters of the collection, for a resource under a parent (for example `{ routeFilterId: ... }`). */
  path: Record<string, string>;
  body: Record<string, unknown>;
}

/** When a request looks like `when`, a list or search operation returns these resources of the entry. */
export interface ListRule {
  name: string;
  operation: OperationRef;
  /** Only the requests that satisfy this rule use the list rule. Without it, the rule takes every request that no earlier rule took. */
  when?: MatchRule;
  /** `all`: every resource of the entry (for a collection under a parent: of that parent). Or the ids of the resources to return. */
  return: 'all' | string[];
  /**
   * For a list under one resource (for example `GET /serviceProfiles/{serviceProfileId}/metros`): a JSON pointer to a property of that
   * resource (for example `/metros`). The list is the value of the property. A rule has `from` or `return`, and `return` is `all` when `from` is set.
   */
  from?: string;
  /** JSON pointer to the list in the response body. Without it, Folly uses the body (if it is a list), or `/data`, or the first list property. */
  items?: string;
}

export function documentedStatuses(op: IHttpOperation): number[] {
  return op.responses.map((r) => Number(r.code)).filter((n) => Number.isInteger(n));
}

/** The lowest documented 4xx other than 401 and 403, or else the lowest 5xx. */
export function defaultFailureStatus(op: IHttpOperation): number | undefined {
  const documented = documentedStatuses(op);
  return documented.filter((n) => n >= 400 && n < 500 && n !== 401 && n !== 403).sort((a, b) => a - b)[0] ?? documented.filter((n) => n >= 500).sort((a, b) => a - b)[0];
}
