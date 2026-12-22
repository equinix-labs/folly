// Runs the Cloud Router flows of this repository against the real catalog specs.
// Needs the specs from `folly sync`.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { Gateway } from '../src/gateway.js';
import type { GatewayRequest, GatewayResponse } from '../src/gateway.js';
import { LOCK_FILE, loadSpecStore } from '../src/spec-store.js';
import { loadConfig, parseConfig } from '../src/scenario/config.js';

const haveCatalog = existsSync(join('specs', LOCK_FILE));

describe.skipIf(!haveCatalog)('cloudRouterLifecycle on the catalog specs', () => {
  let clock = 0;
  let gateway: Gateway;
  let warnings: string[];

  beforeAll(async () => {
    const config = await loadConfig('examples/cloud-router.folly.yaml');
    const { specs } = await loadSpecStore('specs');
    warnings = [];
    gateway = await Gateway.create(
      specs,
      (level, message) => {
        if (level === 'warn') warnings.push(message);
      },
      { config, now: () => clock },
    );
  }, 60_000);

  const body = (r: GatewayResponse) => (r.body ? JSON.parse(r.body) : undefined);
  const send = (r: GatewayRequest) => gateway.handle(r);

  it('serves the whole cycle: token, create, poll, rename, delete', async () => {
    const tokenRequest = {
      method: 'POST',
      path: '/oauth2/v1/token',
      headers: { 'content-type': 'application/json' },
      body: { grant_type: 'client_credentials', client_id: 'id', client_secret: 'secret' },
    };
    const token = body(await send(tokenRequest)).access_token as string;
    const auth = { authorization: `Bearer ${token}` };
    const router = (id: string) => ({ method: 'GET', path: `/fabric/v4/routers/${id}`, headers: auth });
    const state = async (id: string) => body(await send(router(id))).state as string;

    // create
    const created = await send({
      method: 'POST',
      path: '/fabric/v4/routers',
      headers: { ...auth, 'content-type': 'application/json' },
      body: {
        type: 'XF_ROUTER',
        name: 'test-router',
        location: { metroCode: 'AM' },
        package: { code: 'LAB' },
        project: { projectId: '44f4c4f8-2f39-494e-838c-d8e640591be5' },
        notifications: [{ type: 'ALL', emails: ['test@example.com'] }],
      },
    });
    expect(created.status).toBe(200);
    const id = body(created).uuid as string;

    // wait until provisioned: 3 x "keep waiting", then done
    expect([await state(id), await state(id), await state(id), await state(id)]).toEqual(['PROVISIONING', 'PROVISIONING', 'PROVISIONING', 'PROVISIONED']);
    const read = body(await send(router(id))); // the read after create
    expect(read).toMatchObject({ uuid: id, name: 'test-router', state: 'PROVISIONED', package: { code: 'LAB' }, location: { metroCode: 'AM' } });
    expect(read.notifications).toEqual([{ type: 'ALL', emails: ['test@example.com'] }]); // Folly echoes what the client sent

    // the token API can be called in the middle of the workflow, and both tokens work
    const second = body(await send(tokenRequest)).access_token as string;
    expect(second).not.toBe(token);

    // rename: wait for PROVISIONED, patch, wait for the change (90 seconds), read
    expect(await state(id)).toBe('PROVISIONED');
    const patched = await send({
      method: 'PATCH',
      path: `/fabric/v4/routers/${id}`,
      headers: { authorization: `Bearer ${second}`, 'content-type': 'application/json-patch+json' },
      body: [{ op: 'replace', path: '/name', value: 'test-router-renamed' }],
    });
    expect(patched.status).toBe(200);
    clock = 1_000;
    expect(await state(id)).toBe('REPROVISIONING');
    clock = 60_000;
    expect(await state(id)).toBe('REPROVISIONING');
    clock = 91_001;
    const updated = body(await send(router(id)));
    expect(updated).toMatchObject({ state: 'PROVISIONED', name: 'test-router-renamed' }); // the provider fills its state from this response

    // delete: 2 x DEPROVISIONING, then DEPROVISIONED
    const deleted = await send({ method: 'DELETE', path: `/fabric/v4/routers/${id}`, headers: auth });
    expect(deleted.status).toBe(204);
    expect([await state(id), await state(id), await state(id)]).toEqual(['DEPROVISIONING', 'DEPROVISIONING', 'DEPROVISIONED']);

    // the workflow has finished
    expect((await send(router(id))).status).toBe(422);
    expect(warnings.filter((w) => !w.includes('has finished'))).toEqual([]);
  });
});

describe.skipIf(!haveCatalog)('failure outcomes of cloudRouterLifecycle on the catalog specs', () => {
  const routerId = '201b7346-a9eb-42fe-ae7a-08148c71928d';
  const createBody = {
    type: 'XF_ROUTER',
    name: 'test-router',
    location: { metroCode: 'AM' },
    package: { code: 'LAB' },
    project: { projectId: '44f4c4f8-2f39-494e-838c-d8e640591be5' },
    notifications: [{ type: 'ALL', emails: ['test@example.com'] }],
  };
  const json = { 'content-type': 'application/json' };

  // Every step of the workflow, in order. `failure` is the default failure status of the operation.
  const steps: Array<{ key: string; failure: number; request: (auth: Record<string, string>, id: string) => GatewayRequest; ok: number }> = [
    { key: 'provisionCloudRouter.createRouter', failure: 400, ok: 200, request: (a) => ({ method: 'POST', path: '/fabric/v4/routers', headers: { ...a, ...json }, body: createBody }) },
    { key: 'provisionCloudRouter.waitProvisioned', failure: 404, ok: 200, request: (a, id) => ({ method: 'GET', path: `/fabric/v4/routers/${id}`, headers: a }) },
    { key: 'provisionCloudRouter.readRouter', failure: 404, ok: 200, request: (a, id) => ({ method: 'GET', path: `/fabric/v4/routers/${id}`, headers: a }) },
    { key: 'updateCloudRouterName.waitReady', failure: 404, ok: 200, request: (a, id) => ({ method: 'GET', path: `/fabric/v4/routers/${id}`, headers: a }) },
    {
      key: 'updateCloudRouterName.patchName',
      failure: 400,
      ok: 200,
      request: (a, id) => ({ method: 'PATCH', path: `/fabric/v4/routers/${id}`, headers: { ...a, 'content-type': 'application/json-patch+json' }, body: [{ op: 'replace', path: '/name', value: 'renamed' }] }),
    },
    { key: 'updateCloudRouterName.waitUpdated', failure: 404, ok: 200, request: (a, id) => ({ method: 'GET', path: `/fabric/v4/routers/${id}`, headers: a }) },
    { key: 'deprovisionCloudRouter.deleteRouter', failure: 400, ok: 204, request: (a, id) => ({ method: 'DELETE', path: `/fabric/v4/routers/${id}`, headers: a }) },
    { key: 'deprovisionCloudRouter.waitDeprovisioned', failure: 404, ok: 200, request: (a, id) => ({ method: 'GET', path: `/fabric/v4/routers/${id}`, headers: a }) },
  ];

  const config = (failAt: string) => `
scenarios:
  - name: auth
    flow: ../flows/common/authenticate.arazzo.yaml
    workflow: authenticate
  - name: cloud-router
    flow: ../flows/fabric-cloud-router.arazzo.yaml
    workflow: cloudRouterLifecycle
    auth: auth
    outcome: failure
    failAt: ${failAt}
    loops:
      provisionCloudRouter.waitProvisioned: { iterations: 0 }
      updateCloudRouterName.waitReady: { iterations: 0 }
      updateCloudRouterName.waitUpdated: { iterations: 0 }
      deprovisionCloudRouter.waitDeprovisioned: { iterations: 0 }
`;

  it.each(steps.map((s, i) => [s.key, i] as const))('fails at %s', async (key, index) => {
    const { specs } = await loadSpecStore('specs');
    const needed = specs.filter((s) => s.name === 'fabricv4' || s.name === 'accesstokenv1');
    const gateway = await Gateway.create(needed, () => {}, { config: parseConfig(config(key), `${process.cwd()}/examples/failure.yaml`) });
    const send = (r: GatewayRequest) => gateway.handle(r);

    const tokenRes = await send({
      method: 'POST',
      path: '/oauth2/v1/token',
      headers: json,
      body: { grant_type: 'client_credentials', client_id: 'id', client_secret: 'secret' },
    });
    const auth = { authorization: `Bearer ${(JSON.parse(tokenRes.body as string) as { access_token: string }).access_token}` };

    // the steps before the failing step succeed. The create step returns the id of the new router.
    let id = routerId;
    for (const before of steps.slice(0, index)) {
      const res = await send(before.request(auth, id));
      expect(res.status, before.key).toBe(before.ok);
      if (before.key.endsWith('createRouter')) id = (JSON.parse(res.body as string) as { uuid: string }).uuid;
    }

    // the failing step fails with the status of the operation, and keeps failing
    const step = steps[index] as (typeof steps)[number];
    for (let i = 0; i < 2; i++) {
      const res = await send(step.request(auth, id));
      expect(res.status).toBe(step.failure);
      expect(JSON.parse(res.body as string)).toEqual(expect.arrayContaining([expect.objectContaining({ errorCode: expect.stringMatching(/^EQ-\d{7}$/) })]));
    }

    // The scenario did not move on. The next step needs another operation, so it gets a 422.
    // When the next step calls the same operation, the client gets the failure again.
    const after = steps[index + 1];
    if (after) {
      const same = after.request(auth, id).method === step.request(auth, id).method;
      expect((await send(after.request(auth, id))).status).toBe(same ? step.failure : 422);
    }
  });
});

describe.skipIf(!haveCatalog)('a network, with its state in operation.equinixStatus', () => {
  it('follows the lifecycle through create, read, and delete', async () => {
    const config = parseConfig(
      `
tokens:
  - operation: POST /oauth2/v1/token
resources:
  - name: network
    collection: POST /fabric/v4/networks
    stateProperty: /operation/equinixStatus
    onCreate: { operation: { equinixStatus: PROVISIONING }, connectionsCount: 0 }
    lifecycle:
      PROVISIONING:   { after: { reads: 1 }, to: PROVISIONED }
      PROVISIONED:    { onDelete: DEPROVISIONING }
      DEPROVISIONING: { after: { reads: 1 }, to: DEPROVISIONED }
`,
      `${process.cwd()}/network.folly.yaml`,
    );
    const { specs } = await loadSpecStore('specs');
    const gateway = await Gateway.create(specs, () => {}, { config });
    const body = (r: GatewayResponse) => (r.body ? JSON.parse(r.body) : undefined);
    const auth = { authorization: 'Bearer test' };
    const json = { ...auth, 'content-type': 'application/json' };
    const created = body(
      await gateway.handle({
        method: 'POST',
        path: '/fabric/v4/networks',
        headers: json,
        body: { type: 'EVPLAN', name: 'net-1', scope: 'GLOBAL', notifications: [{ type: 'ALL', emails: ['a@example.com'] }] },
      }),
    );
    const id = created.uuid as string;
    expect(created.operation.equinixStatus).toBe('PROVISIONING');
    const status = async () => body(await gateway.handle({ method: 'GET', path: `/fabric/v4/networks/${id}`, headers: auth })).operation.equinixStatus as string;
    expect(await status()).toBe('PROVISIONING');
    expect(await status()).toBe('PROVISIONED');
    const deleted = await gateway.handle({ method: 'DELETE', path: `/fabric/v4/networks/${id}`, headers: auth });
    expect(deleted.status).toBe(202);
    expect(await status()).toBe('DEPROVISIONING');
    expect(await status()).toBe('DEPROVISIONED');
  }, 60_000);
});
