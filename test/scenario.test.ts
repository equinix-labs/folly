import { describe, expect, it } from 'vitest';
import { Gateway } from '../src/gateway.js';
import type { GatewayRequest, GatewayResponse } from '../src/gateway.js';
import { parseArazzo } from '../src/scenario/arazzo.js';
import { parseConfig, parseDuration } from '../src/scenario/config.js';
import { UNKNOWN, evaluate, matchValue, parseCondition, parseExpression, parseValue, readPointer, writePointer } from '../src/scenario/expressions.js';

const specs = [
  { name: 'jobs', path: 'test/fixtures/jobs.yaml', url: 'https://example.test/jobs/openapi.yaml' },
  { name: 'auth', path: 'test/fixtures/auth.yaml', url: 'https://example.test/auth/openapi.yaml' },
];

const jobConfig = (loops: string, extraJob = '') => `
scenarios:
  - name: auth
    flow: ../jobs.arazzo.yaml
    workflow: authenticate
  - name: job
    flow: ../jobs.arazzo.yaml
    workflow: runJob
    auth: auth
${extraJob}    loops:
${loops}
`;

const ITER = (n: number) => `      runJob.pollJob: { iterations: ${n} }`;

class Clock {
  t = 0;
  now = () => this.t;
}

async function start(yaml: string, clock = new Clock()) {
  const log: Array<{ level: string; message: string }> = [];
  const config = parseConfig(yaml, `${process.cwd()}/test/fixtures/config/scenarios.yaml`);
  const gateway = await Gateway.create(specs, (level, message) => log.push({ level, message }), { config, now: clock.now });
  const body = (r: GatewayResponse) => (r.body ? JSON.parse(r.body) : undefined);
  const send = (r: GatewayRequest) => gateway.handle(r);
  const token = async () => body(await send({ method: 'POST', path: '/token', headers: { 'content-type': 'application/json' }, body: { client_id: 'a', client_secret: 'b' } })).access_token as string;
  const create = (t: string, name = 'first') =>
    send({ method: 'POST', path: '/jobs', headers: { authorization: `Bearer ${t}`, 'content-type': 'application/json' }, body: { name } });
  const get = (t: string, id: string) => send({ method: 'GET', path: `/jobs/${id}`, headers: { authorization: `Bearer ${t}` } });
  return { gateway, log, body, send, token, create, get, clock };
}

describe('scenarios with a loop', () => {
  it('answers "keep waiting" for the configured number of polls, then the done response', async () => {
    const s = await start(jobConfig(ITER(2)));
    const t = await s.token();
    const created = await s.create(t);
    expect(created.status).toBe(200);
    const id = s.body(created).id as string;

    const states: string[] = [];
    for (let i = 0; i < 3; i++) states.push(s.body(await s.get(t, id)).state);
    expect(states).toEqual(['PENDING', 'PENDING', 'DONE']);

    const read = await s.get(t, id); // readJob
    expect(read.status).toBe(200);
    expect(s.body(read).id).toBe(id);
  });

  it('answers the done response at once when iterations is 0', async () => {
    const s = await start(jobConfig(ITER(0)));
    const t = await s.token();
    const id = s.body(await s.create(t)).id as string;
    expect(s.body(await s.get(t, id)).state).toBe('DONE');
  });

  it('ends a time-based loop when the time has passed, whatever the number of polls', async () => {
    const clock = new Clock();
    const s = await start(jobConfig('      runJob.pollJob: { duration: 90s }'), clock);
    const t = await s.token();
    const id = s.body(await s.create(t)).id as string;
    const seen: string[] = [];
    for (const at of [0, 1_000, 30_000, 89_999, 90_000, 200_000]) {
      clock.t = at;
      seen.push(s.body(await s.get(t, id)).state);
      if (seen.at(-1) === 'DONE') break;
    }
    expect(seen).toEqual(['PENDING', 'PENDING', 'PENDING', 'PENDING', 'DONE']);
  });

  it('finishes the workflow, and then answers 422', async () => {
    const s = await start(jobConfig(ITER(0)));
    const t = await s.token();
    const id = s.body(await s.create(t)).id as string;
    await s.get(t, id);
    await s.get(t, id);
    const extra = await s.get(t, id);
    expect(extra.status).toBe(422);
    expect(s.body(extra).detail).toContain('has finished');
  });
});

describe('what a scenario expects from the client', () => {
  it('answers 422 for a request out of order, and does not advance', async () => {
    const s = await start(jobConfig(ITER(1)));
    const t = await s.token();
    const early = await s.get(t, '5e2d2f55-3cf6-4e43-9d6f-0bbf4c7d1d11');
    expect(early.status).toBe(422);
    expect(s.body(early).detail).toContain('expects createJob');
    expect((await s.create(t)).status).toBe(200);
  });

  it('answers 422 when the client uses another job id than the one Folly returned', async () => {
    const s = await start(jobConfig(ITER(1)));
    const t = await s.token();
    const id = s.body(await s.create(t)).id as string;
    const wrong = await s.get(t, '00000000-0000-4000-8000-000000000000');
    expect(wrong.status).toBe(422);
    expect(s.body(wrong).validation[0].message).toContain('path parameter jobId');
    expect(s.body(await s.get(t, id)).state).toBe('PENDING'); // the wrong request did not count
  });

  it('checks the input values that the configuration sets', async () => {
    const s = await start(jobConfig(ITER(0), '    inputs: { name: expected-name }\n'));
    const t = await s.token();
    const wrong = await s.create(t, 'other-name');
    expect(wrong.status).toBe(422);
    expect(s.body(wrong).validation[0].message).toContain('expected "expected-name"');
    expect((await s.create(t, 'expected-name')).status).toBe(200);
  });

  it('returns Prism\'s response for an invalid request and does not advance', async () => {
    const s = await start(jobConfig(ITER(0)));
    const t = await s.token();
    const bad = await s.send({ method: 'POST', path: '/jobs', headers: { authorization: `Bearer ${t}`, 'content-type': 'application/json' }, body: {} });
    expect(bad.status).toBe(400);
    expect(s.body(bad)).toEqual({ code: 'JOB-1', message: 'Invalid job' });
    expect((await s.create(t)).status).toBe(200);
  });
});

describe('the token scenario', () => {
  it('can be called at any time and issues a new token each time', async () => {
    const s = await start(jobConfig(ITER(0)));
    const t1 = await s.token();
    const t2 = await s.token();
    expect(t1).not.toBe(t2);
    expect(t1).toMatch(/^folly-token-/);
    const id = s.body(await s.create(t1)).id as string;
    const t3 = await s.token(); // a token call in the middle of the workflow
    expect(s.body(await s.get(t3, id)).state).toBe('DONE'); // the new token and the old tokens both work
    expect((await s.get(t1, id)).status).toBe(200);
  });

  it('answers the documented 401 for a token that it did not issue', async () => {
    const s = await start(jobConfig(ITER(0)));
    const res = await s.create('made-up-token');
    expect(res.status).toBe(401);
    expect(s.body(res)).toEqual({ code: 'JOB-401', message: 'Unauthorized' });
  });
});

describe('scenario configuration errors', () => {
  const fails = (yaml: string) => start(yaml).then(() => 'started', (e: Error) => e.message);

  it('requires a loop entry for every polling step', async () => {
    expect(await fails(jobConfig('      {}'))).toContain('Missing: runJob.pollJob');
  });

  it('rejects a loop entry that is not a polling step', async () => {
    expect(await fails(jobConfig(`${ITER(1)}\n      runJob.createJob: { iterations: 1 }`))).toContain('not polling steps: runJob.createJob');
  });

  it('rejects two scenarios that use the same operation', async () => {
    const yaml = `${jobConfig(ITER(1))}
  - name: job2
    flow: ../jobs.arazzo.yaml
    workflow: runJob
    loops:
      runJob.pollJob: { iterations: 1 }
`;
    expect(await fails(yaml)).toMatch(/both use the operation jobs:createJob/);
  });

  it('rejects an auth name that is not a scenario', async () => {
    expect(await fails(jobConfig(ITER(1)).replace('auth: auth', 'auth: nobody'))).toContain('names the scenario "nobody"');
  });

  it('rejects a flow whose spec is not in the spec directory', async () => {
    const log: string[] = [];
    const config = parseConfig(jobConfig(ITER(1)), `${process.cwd()}/test/fixtures/config/scenarios.yaml`);
    await expect(Gateway.create([specs[1] as (typeof specs)[0]], (_l, m) => log.push(m), { config })).rejects.toThrow(/is not in the spec directory/);
  });
});

describe('parseConfig', () => {
  const file = '/tmp/config/folly.yaml';
  const scenario = (extra: string) => `scenarios:\n  - name: a\n    flow: f.yaml\n    workflow: w\n${extra}`;

  it('reads durations and counts', () => {
    const c = parseConfig(scenario('    loops:\n      w.s1: { iterations: 3 }\n      w.s2: { duration: 2m }\n'), file);
    expect(c.scenarios[0]?.loops).toEqual({ 'w.s1': { iterations: 3 }, 'w.s2': { durationMs: 120_000 } });
    expect(c.scenarios[0]?.flow).toBe('/tmp/config/f.yaml');
  });

  it.each([
    ['both forms', '    loops:\n      w.s: { iterations: 1, duration: 1s }\n', /exactly one/],
    ['a negative count', '    loops:\n      w.s: { iterations: -1 }\n', /whole number/],
    ['a bad unit', '    loops:\n      w.s: { duration: 5 days }\n', /not a duration/],
    ['a failure outcome', '    outcome: failure\n', /not supported yet/],
    ['an unknown key', '    colour: red\n', /unknown key "colour"/],
  ])('rejects %s', (_label, extra, message) => {
    expect(() => parseConfig(scenario(extra), file)).toThrow(message);
  });

  it('parses durations', () => {
    expect([parseDuration('500ms'), parseDuration('90s'), parseDuration('2m'), parseDuration('1h')]).toEqual([500, 90_000, 120_000, 3_600_000]);
  });
});

describe('parseArazzo', () => {
  const doc = (steps: string, extra = '') => `arazzo: 1.0.1
info: { title: t, version: '1' }
sourceDescriptions:
  - { name: api, url: 'https://x.test/openapi.yaml', type: openapi }
workflows:
  - workflowId: w
${extra}    steps:
${steps}`;
  const step = (extra: string) => `      - stepId: s\n        operationId: $sourceDescriptions.api.op\n${extra}`;

  it('accepts a retry action', () => {
    const d = parseArazzo(doc(step('        onFailure:\n          - { name: r, type: retry, criteria: [{ condition: "$statusCode == 202" }] }\n')), 'x.yaml');
    expect(d.workflows.get('w')?.steps[0]?.retry?.criteria).toHaveLength(1);
  });

  it.each([
    ['a goto action', step('        onFailure:\n          - { name: g, type: goto, stepId: s }\n'), /type "goto" are not supported/],
    ['onSuccess', step('        onSuccess:\n          - { name: e, type: end }\n'), /onSuccess is not supported/],
    ['a jsonpath criterion', step('        successCriteria:\n          - { condition: "$[0]", context: $response.body, type: jsonpath }\n'), /not supported/],
    ['an operator that is not ==', step('        successCriteria:\n          - condition: $statusCode >= 200\n'), /not supported/],
    ['operationPath', '      - stepId: s\n        operationPath: "{$sourceDescriptions.api.url}#/paths/~1x/get"\n', /operationPath is not supported/],
    ['a request expression', step('        parameters:\n          - { name: a, in: header, value: $request.header.X }\n'), /not supported/],
  ])('rejects %s', (_label, steps, message) => {
    expect(() => parseArazzo(doc(steps), 'x.yaml')).toThrow(message);
  });

  it('rejects a document that is not Arazzo', () => {
    expect(() => parseArazzo('openapi: 3.0.3', 'x.yaml')).toThrow(/not an Arazzo document/);
  });
});

describe('expressions', () => {
  const ctx = (over: Partial<Parameters<typeof evaluate>[1]> = {}) => ({
    input: (n: string) => (n === 'name' ? 'rex' : UNKNOWN),
    stepOutput: (s: string, n: string) => (s === 'a' && n === 'id' ? '42' : UNKNOWN),
    output: () => UNKNOWN,
    ...over,
  });

  it('parses the supported expressions', () => {
    expect(parseExpression('$statusCode')).toEqual({ kind: 'statusCode' });
    expect(parseExpression('$response.body#/a/b')).toEqual({ kind: 'responseBody', pointer: '/a/b' });
    expect(parseExpression('$inputs.name')).toEqual({ kind: 'input', name: 'name' });
    expect(parseExpression('$steps.a.outputs.id')).toEqual({ kind: 'stepOutput', stepId: 'a', name: 'id' });
    expect(() => parseExpression('$request.header.X')).toThrow(/not supported/);
  });

  it('evaluates a template only when every part is known', () => {
    expect(evaluate(parseExpression('$steps.a.outputs.id'), ctx())).toBe('42');
    const t = parseValue('Bearer {$inputs.token} for {$inputs.name}');
    expect(t.kind).toBe('template');
    expect(matchValue(t, 'anything', ctx())).toEqual({ ok: true }); // the token is unknown, so Folly does not enforce it
    expect(matchValue(parseValue('x-{$inputs.name}'), 'x-rex', ctx())).toEqual({ ok: true });
    expect(matchValue(parseValue('x-{$inputs.name}'), 'x-max', ctx())).toMatchObject({ ok: false });
  });

  it('does not enforce a literal, and compares numbers with strings', () => {
    expect(matchValue(parseValue('LITERAL'), 'other', ctx())).toEqual({ ok: true });
    expect(matchValue(parseValue('$steps.a.outputs.id'), 42, ctx())).toEqual({ ok: true });
    expect(matchValue(parseValue('$inputs.name'), undefined, ctx())).toMatchObject({ ok: false });
  });

  it('compares arrays and objects by value', () => {
    const c = ctx({ input: () => ['a@b.test'] });
    expect(matchValue(parseValue('$inputs.emails'), ['a@b.test'], c)).toEqual({ ok: true });
    expect(matchValue(parseValue('$inputs.emails'), ['x@b.test'], c)).toMatchObject({ ok: false });
  });

  it('reads and writes JSON pointers', () => {
    const doc = { a: { b: [{ c: 1 }] }, 'x/y': 2 };
    expect(readPointer(doc, '/a/b/0/c')).toBe(1);
    expect(readPointer(doc, '/x~1y')).toBe(2);
    expect(readPointer(doc, '/missing')).toBe(UNKNOWN);
    writePointer(doc, '/n/m', 'v');
    expect((doc as Record<string, unknown>).n).toEqual({ m: 'v' });
  });

  it('parses conditions with the == operator only', () => {
    expect(parseCondition("$response.body#/state == 'A == B'").rhs).toEqual({ kind: 'literal', value: 'A == B' });
    expect(parseCondition('$statusCode == 200').rhs).toEqual({ kind: 'literal', value: 200 });
    expect(parseCondition('$response.body#/id == $steps.a.outputs.id').rhs.kind).toBe('expr');
    for (const bad of ['$statusCode != 200', '$statusCode >= 200', '$statusCode == 200 && $statusCode == 201', '$statusCode']) {
      expect(() => parseCondition(bad)).toThrow(/not supported/);
    }
  });
});
