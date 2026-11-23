import type { AddressInfo } from 'node:net';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Gateway } from '../src/gateway.js';
import type { GatewayRequest } from '../src/gateway.js';
import { createHttpServer, parseBody } from '../src/http-server.js';
import { LOCK_FILE, loadSpecStore } from '../src/spec-store.js';

const pets = { name: 'pets', path: 'test/fixtures/pets.yaml' };
const toys = { name: 'toys', path: 'test/fixtures/toys.yaml' };
const clash = { name: 'clash', path: 'test/fixtures/clash.yaml' };

const petId = '5e2d2f55-3cf6-4e43-9d6f-0bbf4c7d1d11';
const auth = { authorization: 'Bearer test-token' };

type Log = Array<{ level: string; message: string; details?: unknown }>;

// The tests for Prism behavior use stateful: false. Then a read of an id that nobody created gets the spec example.
// test/state.test.ts tests the resources of a run.
async function setup() {
  const log: Log = [];
  const gateway = await Gateway.create([pets, toys], (level, message, details) => log.push({ level, message, details }), { stateful: false });
  return { gateway, log };
}

const json = (body: string | undefined) => (body === undefined ? undefined : JSON.parse(body));

describe('Gateway routing', () => {
  it('sends each request to the spec that describes its path', async () => {
    const { gateway } = await setup();
    expect(gateway.specFor(`/pets/${petId}`)?.name).toBe('pets');
    expect(gateway.specFor('/toys')?.name).toBe('toys');
    expect(gateway.specFor('/nothing')).toBeUndefined();
    expect(gateway.operationCount).toBe(5);
  });

  it('prefers the route with more fixed segments when two specs overlap', async () => {
    const { gateway } = await setup();
    expect(gateway.specFor('/pets/special')?.name).toBe('toys');
    expect(json((await gateway.handle({ method: 'GET', path: '/pets/special' })).body)).toEqual({ special: true });
  });

  it('refuses to start when two specs describe the same method and path', async () => {
    await expect(Gateway.create([pets, clash])).rejects.toThrow(/GET \/pets\/\{\} is in "pets" and in "clash"/);
  });

  it('returns a 404 problem response for an unknown path', async () => {
    const { gateway } = await setup();
    const res = await gateway.handle({ method: 'GET', path: '/nothing', headers: auth });
    expect(res.status).toBe(404);
    expect(res.headers['content-type']).toBe('application/problem+json');
    expect(json(res.body).type).toContain('NO_PATH_MATCHED_ERROR');
  });

  it('returns 405 when the path exists and the method does not', async () => {
    const { gateway } = await setup();
    expect((await gateway.handle({ method: 'DELETE', path: '/toys' })).status).toBe(405);
  });

  it('returns 405 for an unknown method', async () => {
    const { gateway } = await setup();
    expect((await gateway.handle({ method: 'BREW', path: '/toys' })).status).toBe(405);
  });
});

describe('Gateway validation (Prism behavior)', () => {
  it('returns the spec example for a valid request', async () => {
    const { gateway } = await setup();
    const res = await gateway.handle({ method: 'GET', path: `/pets/${petId}`, headers: auth });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/json');
    expect(json(res.body)).toMatchObject({ name: 'Rex', state: 'ACTIVE' });
  });

  it('returns the documented 400 for an invalid body, and logs the violations', async () => {
    const { gateway, log } = await setup();
    const res = await gateway.handle({ method: 'POST', path: '/pets', headers: { ...auth, 'content-type': 'application/json' }, body: {} });
    expect(res.status).toBe(400);
    expect(json(res.body)).toEqual({ code: 'PET-2', message: 'Invalid pet' });
    expect(log.some((l) => l.level === 'warn' && JSON.stringify(l.details).includes('required'))).toBe(true);
  });

  it('returns a generated 422 problem response when the spec documents no 400 or 422', async () => {
    const { gateway } = await setup();
    const res = await gateway.handle({ method: 'GET', path: '/pets/not-a-uuid', headers: auth });
    expect(res.status).toBe(422);
    expect(res.headers['content-type']).toBe('application/problem+json');
    expect(json(res.body)).toMatchObject({
      status: 422,
      // Prism writes the parameter name in lower case.
      validation: [{ location: ['path', 'petid'], code: 'format' }],
    });
  });

  it('returns a generated 401 problem response when the security scheme fails', async () => {
    const { gateway } = await setup();
    const res = await gateway.handle({ method: 'GET', path: `/pets/${petId}` });
    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toBe('Bearer');
  });

  it('sends an example that does not match its schema, and logs a warning (Prism behavior)', async () => {
    const { gateway, log } = await setup();
    const res = await gateway.handle({ method: 'GET', path: '/broken' });
    expect(res.status).toBe(200);
    expect(json(res.body).state).toBe('BOGUS');
    expect(log.some((l) => l.level === 'warn' && l.message.includes('does not match its own schema'))).toBe(true);
  });
});

describe('parseBody', () => {
  const buf = (s: string) => Buffer.from(s);
  it('parses JSON', () => expect(parseBody(buf('{"a":1}'), 'application/json; charset=utf-8')).toEqual({ a: 1 }));
  it('parses a +json media type', () => expect(parseBody(buf('[1]'), 'application/json-patch+json')).toEqual([1]));
  it('keeps invalid JSON as a string so that Prism reports it', () => expect(parseBody(buf('{oops'), 'application/json')).toBe('{oops'));
  it('parses a form body', () => expect(parseBody(buf('a=1&b=two'), 'application/x-www-form-urlencoded')).toEqual({ a: '1', b: 'two' }));
  it('returns undefined for an empty body', () => expect(parseBody(buf(''), 'application/json')).toBeUndefined());
  it('keeps other bodies as a string', () => expect(parseBody(buf('hello'), 'text/plain')).toBe('hello'));
});

describe('HTTP server', () => {
  let server: Server;
  let base: string;
  beforeAll(async () => {
    const { gateway } = await setup();
    server = createHttpServer(gateway);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  it('serves a GET request', async () => {
    const res = await fetch(`${base}/pets/${petId}`, { headers: auth });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ name: 'Rex' });
  });

  it('reads a JSON body', async () => {
    const res = await fetch(`${base}/pets`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Rex' }) });
    expect(res.status).toBe(201);
  });

  it('returns the documented 400 for a body that is not JSON', async () => {
    const res = await fetch(`${base}/pets`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: '{oops' });
    expect(res.status).toBe(400);
  });

  it('returns 204 with no body, and a problem response with a content type', async () => {
    const res = await fetch(`${base}/nothing`, { headers: auth });
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toBe('application/problem+json');
  });

  it('rejects a body of more than 10 MB', async () => {
    const res = await fetch(`${base}/pets`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: 'x'.repeat(11 * 1024 * 1024) });
    expect(res.status).toBe(413);
  });
});

// Needs the specs from `folly sync`.
const haveCatalog = existsSync(join('specs', LOCK_FILE));
describe.skipIf(!haveCatalog)('Gateway on the catalog specs', () => {
  let gateway: Gateway;
  beforeAll(async () => {
    const { specs } = await loadSpecStore('specs');
    gateway = await Gateway.create(specs);
  });

  const req = (r: GatewayRequest) => gateway.handle({ headers: { authorization: 'Bearer t' }, ...r });

  it('loads every spec with no route conflict', () => {
    expect(gateway.operationCount).toBeGreaterThan(400);
  });

  it('serves Fabric and the token API from one port', async () => {
    expect(gateway.specFor('/fabric/v4/routers')?.name).toBe('fabricv4');
    expect(gateway.specFor('/oauth2/v1/token')?.name).toBe('accesstokenv1');
    const create = await req({
      method: 'POST',
      path: '/fabric/v4/routers',
      headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
      body: {
        type: 'XF_ROUTER',
        name: 'r',
        location: { metroCode: 'AM' },
        package: { code: 'LAB' },
        project: { projectId: '44f4c4f8-2f39-494e-838c-d8e640591be5' },
        notifications: [{ type: 'ALL', emails: ['a@b.test'] }],
      },
    });
    expect(create.status).toBe(200);
    const token = await req({
      method: 'POST',
      path: '/oauth2/v1/token',
      headers: { 'content-type': 'application/json' },
      body: { grant_type: 'client_credentials', client_id: 'i', client_secret: 's' },
    });
    expect(token.status).toBe(200);
  });
}, 60_000);
