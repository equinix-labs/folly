import { describe, expect, it } from 'vitest';
import { Gateway } from '../src/gateway.js';
import type { GatewayRequest, GatewayResponse } from '../src/gateway.js';
import { parseConfig } from '../src/scenario/config.js';
import { createHttpServer } from '../src/http-server.js';
import type { AddressInfo } from 'node:net';

const widgets = { name: 'widgets', path: 'test/fixtures/widgets.yaml', url: 'https://example.test/widgets/openapi.yaml' };
const json = { 'content-type': 'application/json' };

const config = (extra: string) =>
  parseConfig(
    `scenarios:\n  - name: doodad\n    flow: ../widgets.arazzo.yaml\n    workflow: doodadLifecycle\n${extra}`,
    `${process.cwd()}/test/fixtures/config/scenarios.yaml`,
  );

async function start(extra = '') {
  const gateway = await Gateway.create([widgets], () => {}, { config: config(extra) });
  const send = (r: GatewayRequest) => gateway.handle(r);
  const body = (r: GatewayResponse) => (r.body ? JSON.parse(r.body) : undefined);
  const create = async () => body(await send({ method: 'POST', path: '/doodads', headers: json, body: { name: 'mine' } }));
  return { send, body, create };
}

describe('a read that is not the next step', () => {
  it('gets a 422 in a strict scenario, and the scenario does not move on', async () => {
    const { send, create } = await start();
    const doodad = await create();
    const read = await send({ method: 'GET', path: `/doodads/${doodad.id}` });
    expect(read.status).toBe(422);
    expect((await send({ method: 'DELETE', path: `/doodads/${doodad.id}` })).status).toBe(204);
  });

  it('is answered from the store when the scenario has tolerantReads, and the scenario does not move on', async () => {
    const { send, body, create } = await start('    tolerantReads: true\n');
    const doodad = await create();
    expect(doodad.state).toBe('PROVISIONING'); // the flow sets the state
    for (let i = 0; i < 3; i++) {
      const read = await send({ method: 'GET', path: `/doodads/${doodad.id}` });
      expect(read.status).toBe(200);
      // The store remembers the state that the scenario set. The spec example says PROVISIONED.
      expect(body(read)).toMatchObject({ id: doodad.id, name: 'mine', state: 'PROVISIONING' });
    }
    expect((await send({ method: 'DELETE', path: `/doodads/${doodad.id}` })).status).toBe(204); // still the next step
  });

  it('is answered from the store after the workflow has finished, with the deleted state', async () => {
    const { send, body, create } = await start('    tolerantReads: true\n');
    const doodad = await create();
    await send({ method: 'DELETE', path: `/doodads/${doodad.id}` });
    expect(body(await send({ method: 'GET', path: `/doodads/${doodad.id}` })).state).toBe('DEPROVISIONED'); // the last step
    // The workflow has finished. A strict scenario would answer 422 now.
    const read = await send({ method: 'GET', path: `/doodads/${doodad.id}` });
    expect(read.status).toBe(200);
    expect(body(read).state).toBe('DEPROVISIONED');
  });

  it('gets the documented 404 from the store for a resource that does not exist', async () => {
    const { send, body } = await start('    tolerantReads: true\n');
    const read = await send({ method: 'GET', path: '/doodads/5e2d2f55-3cf6-4e43-9d6f-0bbf4c7d1d11' });
    expect(read.status).toBe(404);
    expect(body(read).code).toBe('D-404');
  });

  it('does not tolerate a write that is not the next step', async () => {
    const { send } = await start('    tolerantReads: true\n');
    const del = await send({ method: 'DELETE', path: '/doodads/5e2d2f55-3cf6-4e43-9d6f-0bbf4c7d1d11' });
    expect(del.status).toBe(422);
  });
});

describe('configuration', () => {
  it('rejects a tolerantReads value that is not a boolean', () => {
    expect(() => config('    tolerantReads: sometimes\n')).toThrow(/tolerantReads/);
  });
});

describe('health endpoint', () => {
  it('answers 200 for GET /__folly/health', async () => {
    const gateway = await Gateway.create([widgets]);
    const server = createHttpServer(gateway);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/__folly/health`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ status: 'ok' });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
