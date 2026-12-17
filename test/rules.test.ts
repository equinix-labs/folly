import { describe, expect, it } from 'vitest';
import { Gateway } from '../src/gateway.js';
import type { GatewayRequest, GatewayResponse } from '../src/gateway.js';
import { parseConfig } from '../src/scenario/config.js';

const specs = [
  { name: 'profiles', path: 'test/fixtures/profiles.yaml' },
  { name: 'jobs', path: 'test/fixtures/jobs.yaml' },
  { name: 'auth', path: 'test/fixtures/auth.yaml' },
];
const FILE = `${process.cwd()}/test/fixtures/config/rules.yaml`;
const json = { 'content-type': 'application/json' };

async function start(config: string) {
  const gateway = await Gateway.create(specs, () => {}, { config: parseConfig(config, FILE) });
  const send = (r: GatewayRequest) => gateway.handle(r);
  const body = (r: GatewayResponse) => (r.body ? JSON.parse(r.body) : undefined);
  const token = async () => body(await send({ method: 'POST', path: '/token', headers: json, body: { client_id: 'a', client_secret: 'b' } })).access_token as string;
  return { send, body, token };
}

describe('tokens', () => {
  const tokens = 'tokens:\n  - operation: POST /token\n';

  it('issues a new token for each request to an operation that "tokens" names', async () => {
    const s = await start(tokens);
    const a = await s.token();
    const b = await s.token();
    expect(a).toMatch(/^folly-token-/);
    expect(b).not.toBe(a);
  });

  it('does not treat an operation as a token request when "tokens" does not name it', async () => {
    const s = await start('requireToken: false\n');
    expect(await s.token()).toBe('string'); // the example of the spec
  });

  it('refuses a request without a token that Folly issued, when requireToken is true', async () => {
    const s = await start(`${tokens}requireToken: true\n`);
    const create = (authorization?: string) =>
      s.send({ method: 'POST', path: '/jobs', headers: { ...json, ...(authorization ? { authorization } : {}) }, body: { name: 'x' } });
    expect((await create()).status).toBe(401);
    expect((await create('Bearer not-issued')).status).toBe(401);
    expect((await create(`Bearer ${await s.token()}`)).status).toBe(200);
  });

  it('does not ask for a token on the token request itself', async () => {
    const s = await start(`${tokens}requireToken: true\n`);
    expect(await s.token()).toMatch(/^folly-token-/);
  });

  it.each([
    ['requireToken without an operation that issues tokens', 'requireToken: true\n', /names no operation that issues tokens/],
    ['an operation that no spec has', 'tokens:\n  - operation: POST /nothing\n', /no loaded spec has it/],
    ['an operation with no access_token in its success response', 'tokens:\n  - operation: POST /jobs\n', /has no "access_token"/],
  ])('refuses to start for %s', async (_label, config, message) => {
    await expect(start(config)).rejects.toThrow(message);
  });
});

describe('fixed responses', () => {
  const config = `
fixed:
  - name: the job
    operation: GET /jobs/{jobId}
    status: 200
    headers: { x-fixed: yes }
    body: { id: 5e2d2f55-3cf6-4e43-9d6f-0bbf4c7d1d11, name: fixed, state: DONE }
`;

  it('answers every request for the operation with the same response', async () => {
    const s = await start(config);
    for (const id of ['5e2d2f55-3cf6-4e43-9d6f-0bbf4c7d1d11', '6e2d2f55-3cf6-4e43-9d6f-0bbf4c7d1d11']) {
      const res = await s.send({ method: 'GET', path: `/jobs/${id}` });
      expect(res.status).toBe(200);
      expect(res.headers['x-fixed']).toBe('yes');
      expect(s.body(res)).toEqual({ id: '5e2d2f55-3cf6-4e43-9d6f-0bbf4c7d1d11', name: 'fixed', state: 'DONE' });
    }
  });

  it('refuses to start when no spec has the operation', async () => {
    await expect(start('fixed:\n  - operation: GET /nothing\n    body: {}\n')).rejects.toThrow(/no loaded spec has it/);
  });
});

describe('computed values', () => {
  const config = `
resources:
  - name: profile
    collection: POST /profiles
    onCreate: { state: ACTIVE }
    compute:
      - each: /metros
        lookup: code
        table:
          SV: { name: Silicon Valley }
          DC: { name: Washington }
      - each: /configs
        generate: uuid
`;
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

  it('looks up values by a property of each item, and generates ids', async () => {
    const s = await start(config);
    const created = await s.send({
      method: 'POST',
      path: '/profiles',
      headers: json,
      body: { name: 'p', metros: [{ code: 'DC' }, { code: 'SV' }], configs: [{ type: 'A' }, { type: 'B' }] },
    });
    const reply = s.body(created);
    expect(reply.metros).toEqual([{ code: 'DC', name: 'Washington' }, { code: 'SV', name: 'Silicon Valley' }]);
    expect(reply.configs[0].uuid).toMatch(UUID);
    expect(reply.configs[0].uuid).not.toBe(reply.configs[1].uuid);

    // A read returns the same values, and the same generated ids.
    const read = s.body(await s.send({ method: 'GET', path: `/profiles/${reply.uuid}` }));
    expect(read.metros).toEqual(reply.metros);
    expect(read.configs).toEqual(reply.configs);
  });

  it('computes the values again after a PUT', async () => {
    const s = await start(config);
    const id = s.body(await s.send({ method: 'POST', path: '/profiles', headers: json, body: { name: 'p', metros: [{ code: 'SV' }] } })).uuid as string;
    const put = await s.send({ method: 'PUT', path: `/profiles/${id}`, headers: json, body: { name: 'q', metros: [{ code: 'DC' }], configs: [{ type: 'C' }] } });
    expect(s.body(put).metros).toEqual([{ code: 'DC', name: 'Washington' }]);
    expect(s.body(put).configs[0].uuid).toMatch(UUID);
    expect(s.body(await s.send({ method: 'GET', path: `/profiles/${id}` })).metros[0].name).toBe('Washington');
  });
});

describe('computed lists built from another list', () => {
  const config = `
resources:
  - name: profile
    collection: POST /profiles
    compute:
      - each: /metros
        from: /configs
        copy: { code: /location/metroCode }
        lookup: code
        table:
          SV: { name: Silicon Valley }
`;

  it('builds the list from the items of another list, with each value once', async () => {
    const s = await start(config);
    const created = await s.send({
      method: 'POST',
      path: '/profiles',
      headers: json,
      body: { name: 'p', configs: [{ type: 'A', location: { metroCode: 'SV' } }, { type: 'B', location: { metroCode: 'SV' } }] },
    });
    expect(s.body(created).metros).toEqual([{ code: 'SV', name: 'Silicon Valley' }]);
  });
});

describe('the configuration keys', () => {
  it.each([
    ['a token operation that is not a POST', 'tokens:\n  - operation: GET /token\n', /a token operation is a POST/],
    ['a fixed response without a body', 'fixed:\n  - operation: GET /a\n', /needs a "body"/],
    ['a compute rule without a lookup or generate', 'resources:\n  - name: a\n    collection: POST /a\n    compute:\n      - each: /x\n', /needs "from" with "copy", "lookup" with "table", or "generate"/],
    ['requireToken that is not true or false', 'requireToken: yes please\n', /"requireToken" must be true or false/],
  ])('rejects %s', (_label, config, message) => {
    expect(() => parseConfig(config, FILE)).toThrow(message);
  });
});
