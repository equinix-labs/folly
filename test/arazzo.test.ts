import { describe, expect, it } from 'vitest';
import { parseArazzo } from '../src/scenario/arazzo.js';
import { UNKNOWN, evaluate, matchValue, parseCondition, parseExpression, parseValue, readPointer, writePointer } from '../src/scenario/expressions.js';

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
    ['an expression that is not supported', step('        parameters:\n          - { name: a, in: header, value: $url }\n'), /not supported/],
  ])('rejects %s', (_label, steps, message) => {
    expect(() => parseArazzo(doc(steps), 'x.yaml')).toThrow(message);
  });

  it('skips what Folly does not support, and reports it, in a tolerant read', () => {
    const text = doc(
      `      - stepId: a
        operationId: $sourceDescriptions.api.op
        parameters:
          - { name: id, in: path, value: $url }
          - { name: other, in: path, value: $inputs.x }
        successCriteria:
          - condition: $statusCode >= 200
          - condition: $statusCode == 200
        onSuccess:
          - { name: e, type: end }
        onFailure:
          - { name: g, type: goto, stepId: a }
      - stepId: b
        operationPath: "{$sourceDescriptions.api.url}#/paths/~1x/get"
      - stepId: c
        operationId: $sourceDescriptions.api.other
`,
      '    successActions: []\n',
    );
    expect(() => parseArazzo(text, 'x.yaml')).toThrow(/cannot mock/);
    const d = parseArazzo(text, 'x.yaml', { tolerant: true });
    const steps = d.workflows.get('w')?.steps ?? [];
    expect(steps.map((s) => s.stepId)).toEqual(['a', 'c']); // b has no operation that the analysis can match
    expect(steps[0]?.parameters.map((p) => p.name)).toEqual(['other']);
    expect(steps[0]?.success).toHaveLength(1);
    expect(d.warnings.length).toBeGreaterThanOrEqual(6);
    expect(d.warnings.join('\n')).toMatch(/successActions[\s\S]*\$url[\s\S]*>=[\s\S]*onSuccess[\s\S]*goto[\s\S]*operationPath/);
  });

  it('still rejects a document with no workflow in a tolerant read', () => {
    expect(() => parseArazzo('arazzo: 1.0.1\nworkflows: []', 'x.yaml', { tolerant: true })).toThrow(/has no workflows/);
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
    expect(parseExpression('$request.body#/a/0')).toEqual({ kind: 'requestBody', pointer: '/a/0' });
    expect(parseExpression('$request.header.X-Id')).toEqual({ kind: 'requestParam', in: 'header', name: 'X-Id' });
    expect(() => parseExpression('$url')).toThrow(/not supported/);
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

  it('reads the request of the step that Folly answers', () => {
    const request = { body: [{ value: 'new' }], path: { id: '7' }, query: { page: '2' }, headers: { 'x-id': 'abc' } };
    const c = ctx({ request });
    expect(evaluate(parseExpression('$request.body#/0/value'), c)).toBe('new');
    expect(evaluate(parseExpression('$request.path.id'), c)).toBe('7');
    expect(evaluate(parseExpression('$request.query.page'), c)).toBe('2');
    expect(evaluate(parseExpression('$request.header.X-Id'), c)).toBe('abc'); // header names are not case sensitive
    expect(evaluate(parseExpression('$request.body#/1/value'), c)).toBe(UNKNOWN);
    expect(evaluate(parseExpression('$request.body#/0/value'), ctx())).toBe(UNKNOWN); // no request in this context
  });

  it('reads and writes JSON pointers', () => {
    const doc = { a: { b: [{ c: 1 }] }, 'x/y': 2 };
    expect(readPointer(doc, '/a/b/0/c')).toBe(1);
    expect(readPointer(doc, '/x~1y')).toBe(2);
    expect(readPointer(doc, '/missing')).toBe(UNKNOWN);
    writePointer(doc, '/n/m', 'v');
    expect((doc as Record<string, unknown>).n).toEqual({ m: 'v' });
    writePointer(doc, '/list/0/name', 'first'); // a numeric segment makes an array
    writePointer(doc, '/list/0/id', 1);
    expect((doc as Record<string, unknown>).list).toEqual([{ name: 'first', id: 1 }]);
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
