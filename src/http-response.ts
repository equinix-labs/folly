import { ProblemJsonError } from '@stoplight/prism-http';
import type { IHttpResponse } from './prism.js';

export interface GatewayResponse {
  status: number;
  headers: Record<string, string>;
  /** Serialized body. */
  body?: string;
}

export function lowerCaseKeys(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
}

/** Serialize a Prism response (or a response that Folly built from one). */
export function serialize(response: IHttpResponse): GatewayResponse {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(response.headers ?? {})) headers[name.toLowerCase()] = String(value);
  let body: string | undefined;
  if (response.body !== undefined && response.body !== null && response.statusCode !== 204) {
    if (typeof response.body === 'string') body = response.body;
    else {
      body = JSON.stringify(response.body);
      headers['content-type'] ??= 'application/json';
    }
  }
  return { status: response.statusCode, headers, ...(body !== undefined ? { body } : {}) };
}

/** A problem-details response from a Prism error template, for example UNPROCESSABLE_ENTITY. */
export function problemFromTemplate(
  template: Parameters<typeof ProblemJsonError.fromTemplate>[0],
  detail: string,
  additional?: Record<string, unknown>,
): GatewayResponse {
  const error = ProblemJsonError.fromTemplate(template, detail, additional);
  return {
    status: error.status,
    headers: { 'content-type': 'application/problem+json' },
    body: JSON.stringify(ProblemJsonError.toProblemJson(error)),
  };
}
