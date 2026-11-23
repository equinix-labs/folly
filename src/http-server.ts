import { createServer } from 'node:http';
import type { IncomingMessage, Server } from 'node:http';
import type { Gateway, GatewayRequest } from './gateway.js';

const MAX_BODY_BYTES = 10 * 1024 * 1024;

class BodyTooLarge extends Error {}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new BodyTooLarge();
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

/** Turn the raw body into the value that Prism validates. */
export function parseBody(raw: Buffer, contentType: string | undefined): unknown {
  if (raw.length === 0) return undefined;
  const text = raw.toString('utf8');
  const type = (contentType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  if (type === 'application/json' || type.endsWith('+json')) {
    try {
      return JSON.parse(text);
    } catch {
      return text; // Prism reports that the body is not an object.
    }
  }
  if (type === 'application/x-www-form-urlencoded') return Object.fromEntries(new URLSearchParams(text));
  return text;
}

function parseQuery(url: URL): Record<string, string | string[]> {
  const query: Record<string, string | string[]> = {};
  for (const key of new Set(url.searchParams.keys())) {
    const values = url.searchParams.getAll(key);
    query[key] = values.length === 1 ? (values[0] as string) : values;
  }
  return query;
}

const problem = (status: number, title: string) =>
  JSON.stringify({ type: 'about:blank', title, status });

/** An HTTP server that passes each request to the gateway. */
export function createHttpServer(gateway: Gateway): Server {
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://folly.invalid');
      if (url.pathname === '/__folly/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok' }));
        return;
      }
      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(req.headers)) {
        if (value !== undefined) headers[name] = Array.isArray(value) ? value.join(', ') : value;
      }
      const body = parseBody(await readBody(req), headers['content-type']);
      const request: GatewayRequest = {
        method: req.method ?? 'GET',
        path: decodeURI(url.pathname),
        query: parseQuery(url),
        headers,
        ...(body !== undefined ? { body } : {}),
      };
      const out = await gateway.handle(request);
      res.writeHead(out.status, out.headers);
      res.end(req.method === 'HEAD' ? undefined : out.body);
    } catch (e) {
      const status = e instanceof BodyTooLarge ? 413 : e instanceof URIError ? 400 : 500;
      res.writeHead(status, { 'content-type': 'application/problem+json' });
      res.end(problem(status, e instanceof BodyTooLarge ? 'Request body too large' : status === 400 ? 'Bad request' : 'Internal error'));
    }
  });
}
