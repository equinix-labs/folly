import { describe, expect, it } from 'vitest';
import { Gateway } from '../src/gateway.js';
import type { GatewayRequest, GatewayResponse } from '../src/gateway.js';
import { parseConfig } from '../src/scenario/config.js';

const specs = [{ name: 'tenants', path: 'test/fixtures/tenants.yaml' }];
const FILE = `${process.cwd()}/test/fixtures/config/behaviors.yaml`;
const json = { 'content-type': 'application/json' };
const patch = { 'content-type': 'application/json-patch+json' };

const CONFIG = `
resources:
  - name: tenant
    collection: POST /tenants
    onCreate: { state: PROVISIONING }
    lifecycle:
      PROVISIONING:   { after: { reads: 1 }, to: PROVISIONED }
      PROVISIONED:    { onDelete: DEPROVISIONING }
      DEPROVISIONING: { after: { reads: 1 }, to: DEPROVISIONED }
  - name: seat
    collection: POST /tenants/{tenantId}/seats
    onCreate: { state: PROVISIONING }
    lifecycle:
      PROVISIONING:   { after: { reads: 1 }, to: PROVISIONED }
      PROVISIONED:    { onUpdate: PROVISIONING, onDelete: DEPROVISIONING }
      DEPROVISIONING: { after: { reads: 1 }, to: gone }
    gone: { errorCode: S-GONE }
`;

async function start(config = CONFIG) {
  const gateway = await Gateway.create(specs, () => {}, { config: parseConfig(config, FILE) });
  const send = (r: GatewayRequest) => gateway.handle(r);
  const body = (r: GatewayResponse) => (r.body ? JSON.parse(r.body) : undefined);
  const tenant = async () => body(await send({ method: 'POST', path: '/tenants', headers: json, body: { name: 't' } })).uuid as string;
  const seat = async (t: string) => body(await send({ method: 'POST', path: `/tenants/${t}/seats`, headers: json, body: { label: 's' } })).uuid as string;
  const getTenant = async (t: string) => body(await send({ method: 'GET', path: `/tenants/${t}` }));
  const getSeat = (t: string, s: string) => send({ method: 'GET', path: `/tenants/${t}/seats/${s}` });
  return { send, body, tenant, seat, getTenant, getSeat };
}

describe('resource lifecycles', () => {
  it('sets the state of a new resource, and moves it on after the reads that the lifecycle says', async () => {
    const s = await start();
    const t = await s.tenant();
    expect((await s.getTenant(t)).state).toBe('PROVISIONING'); // the first read counts, and it still shows the old state
    expect((await s.getTenant(t)).state).toBe('PROVISIONED');
    expect((await s.getTenant(t)).state).toBe('PROVISIONED'); // a state without an `after` rule stays
  });

  it('keeps the values of the request, and answers a read with the status that the spec documents', async () => {
    const s = await start();
    const t = await s.tenant();
    const a = await s.seat(t);
    const res = await s.getSeat(t, a);
    expect(res.status).toBe(202);
    expect(s.body(res)).toMatchObject({ uuid: a, label: 's', state: 'PROVISIONING' });
  });

  it('does not depend on the order of the calls: extra reads only move the state on', async () => {
    const s = await start();
    const t = await s.tenant();
    for (let i = 0; i < 5; i++) await s.getTenant(t);
    expect((await s.getTenant(t)).state).toBe('PROVISIONED');
  });

  it('ends a delete in a resource that stays readable, or in a resource that is gone', async () => {
    const s = await start();
    const t = await s.tenant();
    await s.getTenant(t);
    await s.getTenant(t);
    const a = await s.seat(t);
    await s.getSeat(t, a);
    await s.getSeat(t, a);

    expect((await s.send({ method: 'DELETE', path: `/tenants/${t}/seats/${a}` })).status).toBe(202);
    expect(s.body(await s.getSeat(t, a)).state).toBe('DEPROVISIONING');
    const gone = await s.getSeat(t, a);
    expect(gone.status).toBe(404);
    expect(s.body(gone)[0].errorCode).toBe('S-GONE'); // the code of the configuration, not the code of the spec example

    expect((await s.send({ method: 'DELETE', path: `/tenants/${t}` })).status).toBe(202);
    expect((await s.getTenant(t)).state).toBe('DEPROVISIONING');
    expect((await s.getTenant(t)).state).toBe('DEPROVISIONED'); // the tenant stays readable with this state
    expect((await s.getTenant(t)).state).toBe('DEPROVISIONED');
  });

  it('puts a changed resource back in a state, and the lifecycle runs again', async () => {
    const s = await start();
    const t = await s.tenant();
    const a = await s.seat(t);
    await s.getSeat(t, a);
    await s.getSeat(t, a); // PROVISIONED
    const changed = await s.send({ method: 'PATCH', path: `/tenants/${t}/seats/${a}`, headers: patch, body: [{ op: 'replace', path: '/label', value: 'renamed' }] });
    expect(changed.status).toBe(202);
    expect(s.body(await s.getSeat(t, a))).toMatchObject({ label: 'renamed', state: 'PROVISIONING' });
    expect(s.body(await s.getSeat(t, a)).state).toBe('PROVISIONED');
  });

  it('answers 404 for a create under a parent that does not exist', async () => {
    const s = await start();
    const res = await s.send({ method: 'POST', path: '/tenants/9a1b2c3d-1111-4222-8333-444455556666/seats', headers: json, body: { label: 's' } });
    expect(res.status).toBe(404);
  });
});

describe('the resources key of the configuration', () => {
  const parse = (resources: string) => parseConfig(`resources:\n${resources}`, FILE);

  it('reads a lifecycle', () => {
    const c = parse('  - name: a\n    collection: POST /tenants\n    onCreate: { state: X }\n    lifecycle:\n      X: { after: { reads: 2 }, to: Y }\n');
    expect(c.resources).toEqual([{ name: 'a', collection: '/tenants', stateProperty: 'state', onCreate: { state: 'X' }, compute: [], seed: [], lists: [], lifecycle: { X: { after: { reads: 2 }, to: 'Y' } } }]);
  });

  it.each([
    ['a collection without a method', '  - name: a\n    collection: /tenants\n', /POST \/path/],
    ['an after rule without to', '  - name: a\n    collection: POST /t\n    lifecycle:\n      X: { after: { reads: 1 } }\n', /"after" needs "to"/],
    ['a to without after', '  - name: a\n    collection: POST /t\n    lifecycle:\n      X: { to: Y }\n', /"to" needs "after"/],
    ['reads that are not a whole number', '  - name: a\n    collection: POST /t\n    lifecycle:\n      X: { after: { reads: 1.5 }, to: Y }\n', /whole number/],
    ['an unknown key', '  - name: a\n    collection: POST /t\n    sets: {}\n', /unknown key "sets"/],
  ])('rejects %s', (_label, resources, message) => {
    expect(() => parse(resources)).toThrow(message);
  });

  it('makes Folly refuse to start when a collection is not one that it keeps', async () => {
    await expect(start('resources:\n  - name: a\n    collection: POST /nothing\n')).rejects.toThrow(/Folly keeps no resources for it/);
  });
});

describe('a resource with a lifecycle next to a scenario on the same operation', () => {
  const jobSpecs = [
    { name: 'jobs', path: 'test/fixtures/jobs.yaml', url: 'https://example.test/jobs/openapi.yaml' },
    { name: 'auth', path: 'test/fixtures/auth.yaml', url: 'https://example.test/auth/openapi.yaml' },
  ];
  const config = `
scenarios:
  - name: auth
    flow: ../jobs.arazzo.yaml
    workflow: authenticate
  - name: job-alpha
    flow: ../jobs.arazzo.yaml
    workflow: runJob
    auth: auth
    match:
      body: { /name: alpha }
    loops:
      runJob.pollJob: { iterations: 1 }
resources:
  - name: job
    collection: POST /jobs
    lifecycle:
      PENDING: { after: { reads: 2 }, to: DONE }
    onCreate: { state: PENDING }
`;

  it('sends a create that no scenario accepts, and the reads of that resource, to the store', async () => {
    const gateway = await Gateway.create(jobSpecs, () => {}, { config: parseConfig(config, `${process.cwd()}/test/fixtures/config/mixed.yaml`) });
    const send = (r: GatewayRequest) => gateway.handle(r);
    const body = (r: GatewayResponse) => JSON.parse(r.body as string);
    const token = body(await send({ method: 'POST', path: '/token', headers: json, body: { client_id: 'a', client_secret: 'b' } })).access_token as string;
    const headers = { ...json, authorization: `Bearer ${token}` };

    // "alpha" starts a run of the scenario.
    const alpha = body(await send({ method: 'POST', path: '/jobs', headers, body: { name: 'alpha' } })).id as string;
    expect(body(await send({ method: 'GET', path: `/jobs/${alpha}`, headers })).state).toBe('PENDING'); // keep waiting (scenario)

    // "beta" matches no scenario: before, this was a 422.
    const created = await send({ method: 'POST', path: '/jobs', headers, body: { name: 'beta' } });
    expect(created.status).toBe(200);
    const beta = body(created).id as string;
    const states = [];
    for (let i = 0; i < 4; i++) states.push(body(await send({ method: 'GET', path: `/jobs/${beta}`, headers })).state);
    expect(states).toEqual(['PENDING', 'PENDING', 'DONE', 'DONE']); // the lifecycle: 2 reads, then DONE
    // The scenario still owns its own run.
    expect(body(await send({ method: 'GET', path: `/jobs/${alpha}`, headers })).state).toBe('DONE');
  });
});
