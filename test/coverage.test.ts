import { describe, expect, it } from 'vitest';
import { analyze, renderReport } from '../src/coverage/analyze.js';
import { redact } from '../src/coverage/record.js';
import type { Exchange } from '../src/coverage/record.js';
import { Gateway } from '../src/gateway.js';
import { parseScenarioFile } from '../src/instances/files.js';
import { parseConfig } from '../src/scenario/config.js';
import { parseArazzo } from '../src/scenario/arazzo.js';

const FILE = `${process.cwd()}/test/fixtures/config/coverage.yaml`;
const json = { 'content-type': 'application/json' };
const flow = parseArazzo(
  `arazzo: 1.0.1
info: { title: t, version: '1' }
sourceDescriptions:
  - { name: api, url: 'https://x.test/openapi.yaml', type: openapi }
workflows:
  - workflowId: read
    inputs: { type: object }
    steps:
      - stepId: look
        operationId: $sourceDescriptions.api.getGadget
        parameters:
          - { name: gadgetId, in: path, value: $inputs.id }
  - workflowId: life
    steps:
      - stepId: create
        operationId: $sourceDescriptions.api.createGadget
        outputs: { id: $response.body#/uuid }
      - stepId: first
        workflowId: $workflows.read
        parameters:
          - { name: id, value: $steps.create.outputs.id }
      - stepId: second
        workflowId: $workflows.read
        parameters:
          - { name: id, value: $steps.create.outputs.id }
      - stepId: rename
        operationId: $sourceDescriptions.api.putGadget
        parameters:
          - { name: gadgetId, in: path, value: $steps.create.outputs.id }
      - stepId: remove
        operationId: $sourceDescriptions.api.deleteGadget
        parameters:
          - { name: gadgetId, in: path, value: $steps.create.outputs.id }
`,
  'life.arazzo.yaml',
);

async function run(scenarioText: string, drive: (send: (method: string, path: string, body?: unknown) => Promise<unknown>) => Promise<void>) {
  const exchanges: Exchange[] = [];
  const config = parseConfig('stateful: true\n', FILE);
  config.scenarioFiles = [parseScenarioFile(scenarioText, `${FILE}.s`)];
  const gateway = await Gateway.create([{ name: 'lists', path: 'test/fixtures/lists.yaml' }], () => {}, { config, record: (e) => exchanges.push(e) });
  await drive(async (method, path, body) => {
    const r = await gateway.handle({ method, path, headers: json, ...(body !== undefined ? { body } : {}) });
    return r.body ? JSON.parse(r.body) : undefined;
  });
  return { exchanges, config };
}

const scenario = (implementsLine: string) => `name: gadgets\n${implementsLine}\nresources:\n  gadget:\n    collection: POST /gadgets\n`;

describe('the recorder', () => {
  it('records the operation, the instance, and the resource of each exchange', async () => {
    const { exchanges } = await run(scenario('implements: life'), async (send) => {
      const g = (await send('POST', '/gadgets', { name: 'a', client_secret: 'x' })) as { uuid: string };
      await send('GET', `/gadgets/${g.uuid}`);
    });
    expect(exchanges.map((e) => [e.operationId, e.status, e.instance])).toEqual([
      ['createGadget', 201, 'gadgets#1'],
      ['getGadget', 200, 'gadgets#1'],
    ]);
    expect(exchanges[1]?.pathParams).toEqual({ gadgetId: exchanges[0]?.resourceId });
    expect(exchanges[0]?.requestBody).toEqual({ name: 'a', client_secret: '[redacted]' });
  });

  it('hides values with a secret-like name', () => {
    expect(redact({ a: { access_token: 't', list: [{ password: 'p', ok: 1 }] } })).toEqual({ a: { access_token: '[redacted]', list: [{ password: '[redacted]', ok: 1 }] } });
  });
});

describe('the analyzer', () => {
  it('lists each step of the workflow, and the steps of the workflows that it runs', async () => {
    const { exchanges, config } = await run(scenario('implements: life'), async (send) => {
      const g = (await send('POST', '/gadgets', { name: 'a' })) as { uuid: string };
      await send('GET', `/gadgets/${g.uuid}`);
      await send('DELETE', `/gadgets/${g.uuid}`);
    });
    const [report] = analyze([flow], config.scenarioFiles, exchanges);
    expect(report?.steps.map((s) => [s.path, s.covered])).toEqual([
      ['create', true],
      ['first/look', true],
      ['second/look', false], // one read covers one step
      ['rename', false],
      ['remove', true],
    ]);
    expect([report?.covered, report?.total]).toEqual([3, 5]);
    expect(renderReport([report as NonNullable<typeof report>])).toContain('MISSING  second/look (getGadget)');
  });

  it('ignores the exchanges of another resource, and covers a step with a failed request', async () => {
    const { exchanges, config } = await run(scenario('implements: life'), async (send) => {
      const g = (await send('POST', '/gadgets', { name: 'a' })) as { uuid: string };
      await send('GET', '/gadgets/00000000-0000-0000-0000-000000000000');
      await send('PUT', `/gadgets/${g.uuid}`, {});
    });
    const [report] = analyze([flow], config.scenarioFiles, exchanges);
    const covered = (p: string) => report?.steps.find((s) => s.path === p)?.covered;
    expect(covered('first/look')).toBe(false);
    expect(covered('rename')).toBe(true);
  });

  it('reports a claimed workflow with no exchanges, and skips a workflow that nothing claims', async () => {
    const { exchanges, config } = await run(scenario('implements: life'), async () => {});
    const report = analyze([flow], config.scenarioFiles, exchanges);
    expect(report.map((r) => [r.workflowId, r.covered, r.total])).toEqual([['life', 0, 5]]);
  });

  it('rejects a claim for a workflow that no document has', async () => {
    const { exchanges, config } = await run(scenario('implements: nope'), async () => {});
    expect(() => analyze([flow], config.scenarioFiles, exchanges)).toThrow(/No Arazzo document has a workflow/);
  });

  it('counts the token exchange that issued the token of an instance', async () => {
    const auth = parseArazzo(
      `arazzo: 1.0.1
info: { title: t, version: '1' }
sourceDescriptions:
  - { name: api, url: 'https://x.test/openapi.yaml', type: openapi }
workflows:
  - workflowId: authed
    steps:
      - stepId: login
        operationId: $sourceDescriptions.api.getToken
      - stepId: make
        operationId: $sourceDescriptions.api.createGadget
`,
      'authed.arazzo.yaml',
    );
    const exchanges: Exchange[] = [];
    const config = parseConfig('tokens:\n  - operation: POST /token\n', FILE);
    config.scenarioFiles = [parseScenarioFile(scenario('implements: authed'), `${FILE}.s`)];
    const gateway = await Gateway.create(
      [
        { name: 'lists', path: 'test/fixtures/lists.yaml' },
        { name: 'auth', path: 'test/fixtures/auth.yaml' },
      ],
      () => {},
      { config, record: (e) => exchanges.push(e) },
    );
    const login = await gateway.handle({ method: 'POST', path: '/token', headers: json, body: { client_id: 'a', client_secret: 'b' } });
    const token = (JSON.parse(login.body as string) as { access_token: string }).access_token;
    await gateway.handle({ method: 'POST', path: '/gadgets', headers: { ...json, authorization: `Bearer ${token}` }, body: { name: 'a' } });
    expect(JSON.stringify(exchanges)).not.toContain(token);
    const [report] = analyze([auth], config.scenarioFiles, exchanges);
    expect(report?.steps.map((s) => [s.path, s.covered])).toEqual([['login', true], ['make', true]]);
  });
});
