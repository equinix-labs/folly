import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Gateway } from '../src/gateway.js';
import type { GatewayRequest, GatewayResponse } from '../src/gateway.js';
import { loadScenarioFiles, parseScenarioFile } from '../src/instances/files.js';
import { loadConfig, parseConfig } from '../src/scenario/config.js';

const specs = [{ name: 'lists', path: 'test/fixtures/lists.yaml' }];
const FILE = `${process.cwd()}/test/fixtures/config/scenarios.yaml`;
const json = { 'content-type': 'application/json' };

async function start(root: string, scenarioFiles: string[] = []) {
  let clock = 0;
  const logs: Array<{ level: string; message: string }> = [];
  const config = parseConfig(root || 'stateful: true\n', FILE);
  config.scenarioFiles = scenarioFiles.map((text, i) => parseScenarioFile(text, `${FILE}.${i}`));
  const gateway = await Gateway.create(specs, (level, message) => logs.push({ level, message }), { config, now: () => clock });
  const send = (r: GatewayRequest) => gateway.handle(r);
  const body = (r: GatewayResponse) => (r.body ? JSON.parse(r.body) : undefined);
  const create = async (name: string) => body(await send({ method: 'POST', path: '/gadgets', headers: json, body: { name } })) as { uuid: string; name: string; state: string };
  const read = async (id: string) => body(await send({ method: 'GET', path: `/gadgets/${id}` })) as { state: string };
  const search = async (name: string) => body(await send({ method: 'POST', path: '/gadgets/search', headers: json, body: { filter: { name } } })) as { data: Array<{ uuid: string; state: string }>; pagination: { total: number } };
  return { send, body, logs, create, read, search, tick: (ms: number) => (clock += ms) };
}

const opens = (name: string, after: string) => `
name: ${name}
resources:
  gadget:
    collection: POST /gadgets
    when: { body: { /name: { regex: '^${name}-' } } }
    onCreate: { state: PROVISIONING }
${after}
lists:
  - operation: POST /gadgets/search
    when: { body: { /filter/name: $gadget.name } }
    return: [$gadget]
`;
const succeeds = opens('ok', '    lifecycle:\n      PROVISIONING: { after: { duration: 90s }, to: PROVISIONED }');
const stuck = opens('stuck', '');

describe('a lifecycle that moves after a time', () => {
  const root = `resources:\n  - name: gadget\n    collection: POST /gadgets\n    onCreate: { state: PROVISIONING }\n    lifecycle:\n      PROVISIONING: { after: { duration: 90s }, to: PROVISIONED }\n`;

  it('moves to the next state when the time has passed, whatever the number of reads', async () => {
    const s = await start(root);
    const g = await s.create('a');
    expect((await s.read(g.uuid)).state).toBe('PROVISIONING');
    s.tick(89_000);
    expect((await s.read(g.uuid)).state).toBe('PROVISIONING');
    s.tick(1_000);
    expect((await s.read(g.uuid)).state).toBe('PROVISIONED');
  });

  it.each([
    ['both reads and duration', 'PROVISIONING: { after: { reads: 1, duration: 5s }, to: X }', /after/],
    ['a duration that is not a time', 'PROVISIONING: { after: { duration: soon }, to: X }', /not a duration/],
  ])('rejects %s', (_label, rule, message) => {
    expect(() => parseConfig(`resources:\n  - name: g\n    collection: POST /gadgets\n    lifecycle:\n      ${rule}\n`, FILE)).toThrow(message);
  });
});

describe('scenario files', () => {
  it('give the same collection a different lifecycle in each scenario, for many instances at one time', async () => {
    const s = await start('', [succeeds, stuck]);
    const ok1 = await s.create('ok-1');
    const stuck1 = await s.create('stuck-1');
    s.tick(60_000);
    const ok2 = await s.create('ok-2');
    s.tick(40_000); // ok-1 is 100 s old, ok-2 is 40 s old
    expect((await s.read(ok1.uuid)).state).toBe('PROVISIONED');
    expect((await s.read(ok2.uuid)).state).toBe('PROVISIONING');
    expect((await s.read(stuck1.uuid)).state).toBe('PROVISIONING');
    s.tick(60_000);
    expect((await s.read(ok2.uuid)).state).toBe('PROVISIONED');
    expect((await s.read(stuck1.uuid)).state).toBe('PROVISIONING');
  });

  it('answers a search with the resource that its instance created', async () => {
    const s = await start('', [succeeds, stuck]);
    const ok1 = await s.create('ok-1');
    const stuck1 = await s.create('stuck-1');
    s.tick(100_000);
    const first = await s.search('ok-1');
    expect(first.data.map((g) => g.uuid)).toEqual([ok1.uuid]);
    expect(first.data[0]?.state).toBe('PROVISIONED');
    const second = await s.search('stuck-1');
    expect(second.data.map((g) => g.uuid)).toEqual([stuck1.uuid]);
    expect(second.data[0]?.state).toBe('PROVISIONING');
  });

  it('handles a request that no scenario takes as it does without scenarios', async () => {
    const s = await start('', [succeeds]);
    const other = await s.create('other'); // no slot takes it: the example state, and no lifecycle
    expect(other.state).toBe('ACTIVE');
    const res = await s.search('nobody'); // no instance has a resource with this name: the spec example
    expect(res.data[0]).toMatchObject({ uuid: '0a1b2c3d-1111-4222-8333-444455556666' });
    expect(s.logs.some((l) => l.level === 'warn')).toBe(false);
  });

  it('fill the slots of one instance in order, and tie a slot to another with a reference', async () => {
    const pair = `
name: pair
resources:
  primary:
    collection: POST /gadgets
    when: { body: { /name: { regex: '-primary$' } } }
    onCreate: { state: PROVISIONING }
    lifecycle:
      PROVISIONING: { after: { duration: 10s }, to: PROVISIONED }
  backup:
    collection: POST /gadgets
    when: { body: { /name: { regex: '-backup$' } } }
    onCreate: { state: PROVISIONING }
lists:
  - operation: POST /gadgets/search
    return: [$primary, $backup]
`;
    const s = await start('', [pair]);
    const p = await s.create('t-primary');
    const b = await s.create('t-backup');
    s.tick(20_000);
    const found = await s.search('anything');
    expect(found.data.map((g) => [g.uuid, g.state])).toEqual([[p.uuid, 'PROVISIONED'], [b.uuid, 'PROVISIONING']]);
    expect(found.pagination.total).toBe(2);
  });

  it('lists the resources of the slots that are filled, and leaves out an empty slot', async () => {
    const pair = `
name: pair
resources:
  primary: { collection: POST /gadgets }
  backup: { collection: POST /gadgets, when: { body: { /name: backup } } }
lists:
  - operation: POST /gadgets/search
    return: [$primary, $backup]
`;
    const s = await start('', [pair]);
    const x = await s.create('x');
    expect((await s.search('x')).data.map((g) => g.uuid)).toEqual([x.uuid]);
    const backup = await s.create('backup');
    expect((await s.search('x')).data.map((g) => g.uuid)).toEqual([x.uuid, backup.uuid]);
  });

  it.each([
    ['a reference to a slot that does not exist', succeeds.replace('$gadget.name', '$nope.name'), /names no slot/],
    ['a list with no reference', succeeds.replace('return: [$gadget]', 'return: [abc]'), /at least one reference/],
    ['two slots that cannot be told apart', 'name: a\nresources:\n  x: { collection: POST /gadgets }\n  y: { collection: POST /gadgets }\n', /take the same create requests/],
    ['a slot with no collection', 'name: a\nresources:\n  x: { onCreate: { state: A } }\n', /needs "collection"/],
    ['an unknown key', 'name: a\nresources:\n  x: { collection: POST /gadgets }\nsteps: []\n', /unknown key "steps"/],
  ])('are refused: %s', (_label, text, message) => {
    expect(() => parseScenarioFile(text, 'a.yaml')).toThrow(message);
  });

  it('are refused at start when a slot names a collection that Folly does not keep', async () => {
    await expect(start('', ['name: a\nresources:\n  x: { collection: POST /nothing }\n'])).rejects.toThrow(/keeps no resources for it/);
  });
});

describe('faults of a slot', () => {
  const slotWith = (faults: string) => `
name: faulty
resources:
  gadget:
    collection: POST /gadgets
    when: { body: { /name: { regex: '^faulty-' } } }
${faults}
`;
  const put = (s: Awaited<ReturnType<typeof start>>, id: string) => s.send({ method: 'PUT', path: `/gadgets/${id}`, headers: json, body: { name: 'renamed' } });

  it('fails a create that the slot takes, starts no instance, and lets the retry work', async () => {
    const s = await start('', [slotWith('    faults:\n      - on: create\n        times: 1')]);
    const first = await s.send({ method: 'POST', path: '/gadgets', headers: json, body: { name: 'faulty-1' } });
    expect(first.status).toBe(400); // the lowest documented 4xx
    const retry = await s.create('faulty-1');
    expect(retry.name).toBe('faulty-1');
    const other = await s.send({ method: 'POST', path: '/gadgets', headers: json, body: { name: 'other' } });
    expect(other.status).toBe(201); // no slot takes it, so no fault
  });

  it('fails an update once for each instance, so tests that run together do not share the failure', async () => {
    const s = await start('', [slotWith('    faults:\n      - on: update\n        status: 503\n        times: 1')]);
    const a = await s.create('faulty-a');
    const b = await s.create('faulty-b');
    expect((await put(s, a.uuid)).status).toBe(503);
    expect((await put(s, a.uuid)).status).toBe(200); // a transient fault: the retry works
    expect((await put(s, b.uuid)).status).toBe(503); // the other instance has its own count
    expect((await put(s, b.uuid)).status).toBe(200);
  });

  it('lets the first requests succeed (skip), and leaves a resource that no slot holds alone', async () => {
    const s = await start('', [slotWith('    faults:\n      - on: update\n        status: 503\n        skip: 1')]);
    const a = await s.create('faulty-a');
    const free = await s.create('free');
    expect((await put(s, a.uuid)).status).toBe(200);
    expect((await put(s, a.uuid)).status).toBe(503);
    expect((await put(s, free.uuid)).status).toBe(200);
  });

  it('counts only the requests that satisfy "when"', async () => {
    const s = await start('', [slotWith("    faults:\n      - on: update\n        status: 503\n        when: { body: { /name: boom } }\n        times: 1")]);
    const a = await s.create('faulty-a');
    expect((await put(s, a.uuid)).status).toBe(200); // the name is "renamed"
    expect((await s.send({ method: 'PUT', path: `/gadgets/${a.uuid}`, headers: json, body: { name: 'boom' } })).status).toBe(503);
    expect((await s.send({ method: 'PUT', path: `/gadgets/${a.uuid}`, headers: json, body: { name: 'boom' } })).status).toBe(200);
  });

  it.each([
    ['a role that is not known', '    faults:\n      - on: sing', /"on" must be create, read, update, or delete/],
    ['a status below 400', '    faults:\n      - on: update\n        status: 200', /status code from 400 to 599/],
    ['a reference to a slot that does not exist', '    faults:\n      - on: update\n        when: { body: { /name: $nope.name } }', /names no slot/],
  ])('are refused: %s', (_label, faults, message) => {
    expect(() => parseScenarioFile(slotWith(faults), 'a.yaml')).toThrow(message);
  });

  it.each([
    ['a status that the operation does not document', '    faults:\n      - on: update\n        status: 500', /does not document the status 500/],
    ['a status on a read that the operation does not document', '    faults:\n      - on: read\n        status: 418', /does not document the status 418/],
  ])('are refused at start: %s', async (_label, faults, message) => {
    await expect(start('', [slotWith(faults)])).rejects.toThrow(message);
  });

  it('are refused at start when the collection has no operation for the role', async () => {
    const parts = 'name: p\nresources:\n  part:\n    collection: POST /gadgets/{gadgetId}/parts\n    faults:\n      - on: update\n';
    await expect(start('', [parts])).rejects.toThrow(/needs an operation for it/);
  });
});

describe('loading scenario files', () => {
  it('reads every yaml file of a directory in the order of the names, and the root file names the directory', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'folly-scenarios-'));
    await mkdir(join(dir, 'scenarios'));
    await writeFile(join(dir, 'scenarios', 'b-stuck.yaml'), stuck);
    await writeFile(join(dir, 'scenarios', 'a-ok.yml'), succeeds);
    await writeFile(join(dir, 'scenarios', 'notes.txt'), 'not a scenario');
    await writeFile(join(dir, 'root.yaml'), `specs: ${process.cwd()}/test/fixtures\nscenarios: ./scenarios\n`);
    const config = await loadConfig(join(dir, 'root.yaml'));
    expect(config.scenarioFiles.map((f) => f.name)).toEqual(['ok', 'stuck']);
    expect(config.flows).toEqual([]);
  });

  it('refuses two files with the same scenario name', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'folly-scenarios-'));
    await writeFile(join(dir, 'a.yaml'), succeeds);
    await writeFile(join(dir, 'b.yaml'), succeeds);
    await expect(loadScenarioFiles([dir])).rejects.toThrow(/scenario name "ok" is in/);
  });

  it('warns once when "scenarios" is the old list of flows, and accepts "flows"', async () => {
    const old = parseConfig('scenarios:\n  - name: a\n    flow: f.yaml\n    workflow: w\n', FILE);
    expect(old.flows).toHaveLength(1);
    expect(old.deprecated[0]).toMatch(/Rename the key to "flows"/);
    const now = parseConfig('flows:\n  - name: a\n    flow: f.yaml\n    workflow: w\n', FILE);
    expect(now.flows).toHaveLength(1);
    expect(now.deprecated).toEqual([]);
  });
});
