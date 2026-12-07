import { describe, expect, it } from 'vitest';
import { Gateway } from '../src/gateway.js';
import type { GatewayRequest, GatewayResponse } from '../src/gateway.js';
import { parseConfig } from '../src/scenario/config.js';

const specs = [
  { name: 'jobs', path: 'test/fixtures/jobs.yaml', url: 'https://example.test/jobs/openapi.yaml' },
  { name: 'auth', path: 'test/fixtures/auth.yaml', url: 'https://example.test/auth/openapi.yaml' },
];
const FILE = `${process.cwd()}/test/fixtures/config/scenarios.yaml`;
const AUTH = `  - name: auth\n    flow: ../jobs.arazzo.yaml\n    workflow: authenticate\n`;
const job = (name: string, loops: number, extra = '') =>
  `  - name: ${name}\n    flow: ../jobs.arazzo.yaml\n    workflow: runJob\n    auth: auth\n${extra}    loops:\n      runJob.pollJob: { iterations: ${loops} }\n`;

async function start(scenarios: string) {
  const config = parseConfig(`scenarios:\n${AUTH}${scenarios}`, FILE);
  const gateway = await Gateway.create(specs, () => {}, { config });
  const send = (r: GatewayRequest) => gateway.handle(r);
  const body = (r: GatewayResponse) => (r.body ? JSON.parse(r.body) : undefined);
  const token = async () => body(await send({ method: 'POST', path: '/token', headers: { 'content-type': 'application/json' }, body: { client_id: 'a', client_secret: 'b' } })).access_token as string;
  return {
    send,
    body,
    token,
    create: async (t: string, name = 'job') => {
      const res = await send({ method: 'POST', path: '/jobs', headers: { authorization: `Bearer ${t}`, 'content-type': 'application/json' }, body: { name } });
      return res;
    },
    get: (t: string, id: string) => send({ method: 'GET', path: `/jobs/${id}`, headers: { authorization: `Bearer ${t}` } }),
  };
}

describe('several runs of one scenario', () => {
  it('keeps the position and the loop counters of each run, and finds the run by the id in the path', async () => {
    const s = await start(job('job', 2));
    const t = await s.token();
    const a = s.body(await s.create(t)).id as string;
    const b = s.body(await s.create(t)).id as string;
    expect(a).not.toBe(b);

    const state = async (id: string) => s.body(await s.get(t, id)).state as string;
    // The runs poll in turn. Each one has two "keep waiting" answers, then the done answer.
    expect([await state(a), await state(b), await state(b), await state(a)]).toEqual(['PENDING', 'PENDING', 'PENDING', 'PENDING']);
    expect(await state(b)).toBe('DONE'); // b is done after 2 waits
    expect(await state(a)).toBe('DONE');
    // Each run now expects its readJob step, which is also a GET with the id of the run.
    expect((await s.get(t, a)).status).toBe(200);
    expect((await s.get(t, b)).status).toBe(200);
    // Both workflows have finished.
    const extra = await s.get(t, a);
    expect(extra.status).toBe(422);
    expect(s.body(extra).detail).toContain('has finished');
  });

  it('starts a new run after a run has finished', async () => {
    const s = await start(job('job', 0));
    const t = await s.token();
    for (let round = 0; round < 2; round++) {
      const id = s.body(await s.create(t)).id as string;
      expect(s.body(await s.get(t, id)).state).toBe('DONE'); // iterations: 0
      expect((await s.get(t, id)).status).toBe(200); // readJob
    }
  });

  it('answers 422 for an id that no run expects, and says what the runs expect', async () => {
    const s = await start(job('job', 1));
    const t = await s.token();
    const a = s.body(await s.create(t)).id as string;
    await s.create(t);
    expect(a).toBeTruthy();
    const res = await s.get(t, '00000000-0000-4000-8000-000000000000');
    expect(res.status).toBe(422);
    expect(s.body(res).detail).toContain('No active run expects getJob');
    expect(JSON.stringify(s.body(res).validation)).toContain('job#');
  });

  it('does not keep a run for a request that did not start it', async () => {
    const s = await start(job('job', 1));
    const t = await s.token();
    const bad = await s.send({ method: 'POST', path: '/jobs', headers: { authorization: `Bearer ${t}`, 'content-type': 'application/json' }, body: {} });
    expect(bad.status).toBe(400); // Prism: the request is not valid
    // A GET now finds no run, so it gets the message of the scenario, not a message about a stale run.
    const res = await s.get(t, '5e2d2f55-3cf6-4e43-9d6f-0bbf4c7d1d11');
    expect(res.status).toBe(422);
    expect(s.body(res).detail).toContain('expects createJob');
  });
});

describe('several scenarios that start with the same operation', () => {
  const two = job('job-alpha', 1, '    match:\n      body: { /name: alpha }\n') + job('job-beta', 3, '    match:\n      body: { /name: beta }\n');

  it('starts the run of the scenario whose match rule the create request satisfies', async () => {
    const s = await start(two);
    const t = await s.token();
    const alpha = s.body(await s.create(t, 'alpha')).id as string;
    const beta = s.body(await s.create(t, 'beta')).id as string;
    const states = async (id: string, n: number) => {
      const out: string[] = [];
      for (let i = 0; i < n; i++) out.push(s.body(await s.get(t, id)).state);
      return out;
    };
    expect(await states(alpha, 2)).toEqual(['PENDING', 'DONE']); // 1 iteration
    expect(await states(beta, 4)).toEqual(['PENDING', 'PENDING', 'PENDING', 'DONE']); // 3 iterations
  });

  it('answers 422 when no scenario matches, and names the rule of each', async () => {
    const s = await start(two);
    const t = await s.token();
    const res = await s.create(t, 'gamma');
    expect(res.status).toBe(422);
    const detail = JSON.stringify(s.body(res).validation);
    expect(detail).toContain('job-alpha');
    expect(detail).toContain('job-beta');
    expect(detail).toContain('body /name');
  });

  it('starts a run when a regex rule matches the create request', async () => {
    const s = await start(job('job-re', 1, '    match:\n      body: { /name: { regex: \'^(alpha|beta)-[a-z0-9]{3}$\' } }\n'));
    const t = await s.token();
    expect((await s.create(t, 'alpha-a1b')).status).toBe(200);
    const res = await s.create(t, 'gamma-a1b');
    expect(res.status).toBe(422);
    expect(JSON.stringify(s.body(res).validation)).toContain('expected a match for');
  });

  const fails = (yaml: string) => start(yaml).then(() => 'started', (e: Error) => e.message);

  it('refuses to start when scenarios share an operation and one has no match rule', async () => {
    expect(await fails(job('job-alpha', 1, '    match:\n      body: { /name: alpha }\n') + job('job-plain', 1))).toMatch(/both use the operation jobs:createJob.*"match" rule/s);
  });

  it('refuses to start when two scenarios share an operation and neither has a match rule', async () => {
    expect(await fails(job('one', 1) + job('two', 1))).toContain('both use the operation');
  });
});

describe('a step that nothing ties to a run', () => {
  it('stops Folly at startup, and names the step', async () => {
    const yaml = `scenarios:\n  - name: untied\n    flow: ../untied.arazzo.yaml\n    workflow: untied\n`;
    const message = await Gateway.create(specs, () => {}, { config: parseConfig(yaml, FILE) }).then(
      () => 'started',
      (e: Error) => e.message,
    );
    expect(message).toContain('untied.second');
    expect(message).toContain('cannot tell which run it belongs to');
  });
});

describe('the match key of the configuration', () => {
  const base = (match: string) => `scenarios:\n  - name: a\n    flow: f.yaml\n    workflow: w\n    match:\n${match}`;

  it('reads body, query, and header rules', () => {
    const c = parseConfig(base('      body: { /name: x, /location/metroCode: SV }\n      query: { page: 1 }\n      header: { x-test: abc }\n'), '/tmp/folly.yaml');
    expect(c.scenarios[0]?.match).toEqual({ body: { '/name': 'x', '/location/metroCode': 'SV' }, query: { page: '1' }, header: { 'x-test': 'abc' } });
  });

  it('reads a regex in body, query, and header rules', () => {
    const c = parseConfig(base('      body: { /name: { regex: \'^tfacc-\' } }\n      query: { page: { regex: \'^[0-9]+$\' } }\n      header: { x-test: { regex: abc } }\n'), '/tmp/folly.yaml');
    expect(c.scenarios[0]?.match).toEqual({ body: { '/name': /^tfacc-/ }, query: { page: /^[0-9]+$/ }, header: { 'x-test': /abc/ } });
  });

  it.each([
    ['a regex that is not valid', '      body: { /name: { regex: \'(\' } }\n', /not a valid regular expression/],
    ['a regex that is not a string', '      body: { /name: { regex: 1 } }\n', /"regex" must be a string/],
    ['a body key that is not a pointer', '      body: { name: x }\n', /JSON pointers/],
    ['an empty rule', '      body: {}\n', /at least one entry/],
    ['an unknown part', '      cookie: { a: b }\n', /unknown key "cookie"/],
  ])('rejects %s', (_label, match, message) => {
    expect(() => parseConfig(base(match), '/tmp/folly.yaml')).toThrow(message);
  });
});
