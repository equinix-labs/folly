import { appendFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

/** One request that Folly answered. A recording is a file with one of these as a JSON line. */
export interface Exchange {
  seq: number;
  time: string;
  method: string;
  path: string;
  /** The `operationId` of the operation that the spec describes. Missing when no operation took the request. */
  operationId?: string;
  status: number;
  /** The values of the `{name}` segments of the path. */
  pathParams: Record<string, string>;
  /** The id of the resource that the request names, or that a create made. */
  resourceId?: string;
  /** The scenario instance that holds the resource, for example `cloud-router#1`. */
  instance?: string;
  scenario?: string;
  slot?: string;
  /** A fingerprint of the bearer token of the request. The token itself is not recorded. */
  bearer?: string;
  /** A fingerprint of the token that a token operation issued in this exchange. */
  issuedToken?: string;
  requestBody?: unknown;
  responseBody?: unknown;
}

/** A short fingerprint of a secret value. It lets the analyzer link two exchanges without the secret. */
export function fingerprint(secret: string): string {
  return createHash('sha256').update(secret).digest('hex').slice(0, 12);
}

const SECRET_KEY = /secret|password|token|authorization|credential/i;

/** A copy of a JSON value in which every property with a secret-like name has the value "[redacted]". */
export function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact);
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, SECRET_KEY.test(k) ? '[redacted]' : redact(v)]));
  }
  return value;
}

/** Write each exchange to a file as one JSON line. The file starts empty. */
export function fileRecorder(path: string): (exchange: Exchange) => void {
  writeFileSync(path, '');
  return (exchange) => appendFileSync(path, `${JSON.stringify(exchange)}\n`);
}

export function parseRecording(text: string, path: string): Exchange[] {
  return text
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line, i) => {
      try {
        return JSON.parse(line) as Exchange;
      } catch {
        throw new Error(`${path}, line ${i + 1}: not valid JSON`);
      }
    });
}
