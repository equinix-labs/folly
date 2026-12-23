// Runs lifecycles against the real catalog specs.
// Needs the specs from `folly sync`.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Gateway } from '../src/gateway.js';
import type { GatewayRequest, GatewayResponse } from '../src/gateway.js';
import { LOCK_FILE, loadSpecStore } from '../src/spec-store.js';
import { parseConfig } from '../src/scenario/config.js';

const haveCatalog = existsSync(join('specs', LOCK_FILE));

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
