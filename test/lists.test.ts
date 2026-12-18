import { describe, expect, it } from 'vitest';
import { Gateway } from '../src/gateway.js';
import type { GatewayRequest, GatewayResponse } from '../src/gateway.js';
import { parseConfig } from '../src/scenario/config.js';

const specs = [{ name: 'lists', path: 'test/fixtures/lists.yaml' }];
const FILE = `${process.cwd()}/test/fixtures/config/lists.yaml`;
const json = { 'content-type': 'application/json' };
const G1 = '11111111-1111-4111-8111-111111111111';
const G2 = '22222222-2222-4222-8222-222222222222';
const P1 = '33333333-3333-4333-8333-333333333333';

async function start(config: string) {
  const logs: Array<{ level: string; message: string }> = [];
  const gateway = await Gateway.create(specs, (level, message) => logs.push({ level, message }), { config: parseConfig(config, FILE) });
  const send = (r: GatewayRequest) => gateway.handle(r);
  const body = (r: GatewayResponse) => (r.body ? JSON.parse(r.body) : undefined);
  return { send, body, logs };
}

const gadgets = `
resources:
  - name: gadget
    collection: POST /gadgets
    seed:
      - body: { uuid: ${G1}, name: first, state: ACTIVE }
      - body: { uuid: ${G2}, name: second, state: ACTIVE }
    lists:
      - operation: GET /gadgets
        return: all
`;

describe('seeds', () => {
  it('puts the resources in the store, so a read, a list, and a delete use them', async () => {
    const s = await start(gadgets);
    expect(s.body(await s.send({ method: 'GET', path: `/gadgets/${G1}` }))).toEqual({ uuid: G1, name: 'first', state: 'ACTIVE' });
    const list = s.body(await s.send({ method: 'GET', path: '/gadgets' }));
    expect(list.data.map((g: { uuid: string }) => g.uuid)).toEqual([G1, G2]);
    expect(list.pagination.total).toBe(2);
    expect((await s.send({ method: 'DELETE', path: `/gadgets/${G1}` })).status).toBe(200);
    expect(s.body(await s.send({ method: 'GET', path: `/gadgets/${G1}` })).state).toBe('DELETED');
  });

  it('shows a resource that a client creates in the list, after the seeds', async () => {
    const s = await start(gadgets);
    const created = s.body(await s.send({ method: 'POST', path: '/gadgets', headers: json, body: { name: 'third' } }));
    const list = s.body(await s.send({ method: 'GET', path: '/gadgets' }));
    expect(list.data.map((g: { uuid: string }) => g.uuid)).toEqual([G1, G2, created.uuid]);
  });

  it.each([
    ['a seed with no id', gadgets.replace(`uuid: ${G1}, `, ''), /seed 1 has no "uuid"/],
    ['two seeds with the same id', gadgets.replace(G2, G1), /the id .* is used twice/],
    ['a seed that does not match the spec', gadgets.replace('state: ACTIVE }\n      - body', 'state: NOPE }\n      - body'), /does not match the spec/],
    ['a seed with a path parameter for a collection with no parent', gadgets.replace(`- body: { uuid: ${G1}`, `- path: { gadgetId: x }\n        body: { uuid: ${G1}`), /path parameters of its parents/],
  ])('refuses to start for %s', async (_label, config, message) => {
    await expect(start(config)).rejects.toThrow(message);
  });
});

describe('list rules', () => {
  it('honors offset and limit, and sets the total', async () => {
    const s = await start(gadgets);
    const page = s.body(await s.send({ method: 'GET', path: '/gadgets', query: { offset: '1', limit: '1' } }));
    expect(page.data.map((g: { uuid: string }) => g.uuid)).toEqual([G2]);
    expect(page.pagination).toEqual({ offset: 1, limit: 1, total: 2 });
  });

  it('returns the named resources when the request matches', async () => {
    const s = await start(`${gadgets}
      - operation: POST /gadgets/search
        when: { body: { /filter/name: second } }
        return: [${G2}]
      - operation: POST /gadgets/search
        return: all
`);
    const hit = s.body(await s.send({ method: 'POST', path: '/gadgets/search', headers: json, body: { filter: { name: 'second' } } }));
    expect(hit.data.map((g: { uuid: string }) => g.uuid)).toEqual([G2]);
    const rest = s.body(await s.send({ method: 'POST', path: '/gadgets/search', headers: json, body: {} }));
    expect(rest.data).toHaveLength(2);
  });

  it('answers as it does without list rules when no rule matches, and logs the reason', async () => {
    const s = await start(`${gadgets}
      - operation: POST /gadgets/search
        when: { body: { /filter/name: second } }
        return: all
`);
    const res = await s.send({ method: 'POST', path: '/gadgets/search', headers: json, body: { filter: { name: 'other' } } });
    expect(res.status).toBe(200);
    expect(s.body(res).data[0].name).toBe('example'); // the example of the spec
    expect(s.logs.some((l) => l.level === 'warn' && /no list rule matches/.test(l.message) && /body \/filter\/name/.test(l.message))).toBe(true);
  });

  it('logs a warning for a filter that it ignores', async () => {
    const s = await start(gadgets);
    await s.send({ method: 'GET', path: '/gadgets', query: { name: 'first' } });
    expect(s.logs.some((l) => l.level === 'warn' && /ignores query "name"/.test(l.message))).toBe(true);
  });

  it('leaves out a resource that is gone, and logs an id that does not exist', async () => {
    const s = await start(`${gadgets}
      - operation: POST /gadgets/search
        return: [${G1}, 99999999-9999-4999-8999-999999999999]
`);
    const res = s.body(await s.send({ method: 'POST', path: '/gadgets/search', headers: json, body: {} }));
    expect(res.data).toHaveLength(1);
    expect(s.logs.some((l) => l.level === 'warn' && /99999999/.test(l.message))).toBe(true);
  });

  it('lists only the children of the parent in the path', async () => {
    const s = await start(`
resources:
  - name: gadget
    collection: POST /gadgets
    seed:
      - body: { uuid: ${G1}, name: first, state: ACTIVE }
      - body: { uuid: ${G2}, name: second, state: ACTIVE }
  - name: part
    collection: POST /gadgets/{gadgetId}/parts
    seed:
      - path: { gadgetId: ${G1} }
        body: { uuid: ${P1}, label: one }
    lists:
      - operation: GET /gadgets/{gadgetId}/parts
        return: all
`);
    const created = s.body(await s.send({ method: 'POST', path: `/gadgets/${G2}/parts`, headers: json, body: { label: 'two' } }));
    expect(s.body(await s.send({ method: 'GET', path: `/gadgets/${G1}/parts` })).map((p: { uuid: string }) => p.uuid)).toEqual([P1]);
    expect(s.body(await s.send({ method: 'GET', path: `/gadgets/${G2}/parts` })).map((p: { uuid: string }) => p.uuid)).toEqual([created.uuid]);
  });

  it('refuses to start when a rule names an operation with no list, or a path parameter that does not exist', async () => {
    await expect(start(`resources:\n  - name: g\n    collection: POST /gadgets\n    lists:\n      - operation: GET /gadgets/{gadgetId}\n        return: all\n`)).rejects.toThrow(/finds no list/);
    await expect(start(`resources:\n  - name: g\n    collection: POST /gadgets\n    lists:\n      - operation: GET /gadgets\n        when: { path: { nope: x } }\n        return: all\n`)).rejects.toThrow(/no such path parameter/);
  });
});

describe('an entry with a key and no collection', () => {
  const accounts = `
resources:
  - name: account
    key: accountId
    seed:
      - body: { accountId: A-1, name: one, regions: [SV, DC] }
      - body: { accountId: A-2, name: two, regions: [DC] }
    lists:
      - operation: GET /accounts/{region}
        when: { path: { region: SV } }
        return: [A-1]
      - operation: GET /accounts/{region}
        when: { path: { region: { regex: '^D' } } }
        return: all
`;

  it('returns the seeds that the rule selects by the path parameter', async () => {
    const s = await start(accounts);
    expect(s.body(await s.send({ method: 'GET', path: '/accounts/SV' })).data.map((a: { accountId: string }) => a.accountId)).toEqual(['A-1']);
    expect(s.body(await s.send({ method: 'GET', path: '/accounts/DC' })).data).toHaveLength(2);
    const other = s.body(await s.send({ method: 'GET', path: '/accounts/AM' }));
    expect(other.data[0].accountId).toBe('A-0'); // no rule for AM: the example of the spec
  });

  it('refuses to start for a seed that has no key', async () => {
    await expect(start(accounts.replace('accountId: A-1, ', ''))).rejects.toThrow(/seed 1 has no "accountId"/);
  });

  it('answers 500 with the violations when a seed does not match the list schema', async () => {
    const s = await start(accounts.replace('name: one, ', ''));
    const res = await s.send({ method: 'GET', path: '/accounts/SV' });
    expect(res.status).toBe(500);
  });
});

describe('"fixed" is deprecated', () => {
  it('logs a warning', async () => {
    const s = await start(`fixed:\n  - operation: GET /accounts/{region}\n    body: { data: [] }\n`);
    expect(s.logs.some((l) => l.level === 'warn' && /"fixed" is deprecated/.test(l.message))).toBe(true);
  });
});

describe('"path" in a match rule', () => {
  it('is not allowed in the match rule of a flow', () => {
    expect(() => parseConfig('flows:\n  - name: a\n    flow: f.yaml\n    workflow: w\n    match: { path: { id: x } }\n', FILE)).toThrow(/"path" is not allowed/);
  });
});

describe('a collection with no path for one resource (collection with key)', () => {
  const N1 = '44444444-4444-4444-8444-444444444444';
  const notes = `
resources:
  - name: gadget
    collection: POST /gadgets
    seed:
      - body: { uuid: ${G1}, name: first, state: ACTIVE }
      - body: { uuid: ${G2}, name: second, state: ACTIVE }
  - name: note
    collection: POST /gadgets/{gadgetId}/notes
    key: uuid
    seed:
      - path: { gadgetId: ${G1} }
        body: { uuid: ${N1}, comments: seeded }
    lists:
      - operation: GET /gadgets/{gadgetId}/notes
        return: all
`;

  it('echoes the request in the create response, with a new id, and lists the note under its parent', async () => {
    const s = await start(notes);
    const created = await s.send({ method: 'POST', path: `/gadgets/${G1}/notes`, headers: json, body: { comments: 'note created by tests' } });
    expect(created.status).toBe(201);
    const note = s.body(created);
    expect(note.comments).toBe('note created by tests');
    expect(note.uuid).toMatch(/^[0-9a-f-]{36}$/);
    expect(note.uuid).not.toBe('5a1b2c3d-1111-4222-8333-444455556666');
    expect(created.headers?.location).toBeUndefined();
    const list = s.body(await s.send({ method: 'GET', path: `/gadgets/${G1}/notes` }));
    expect(list.data.map((n: { uuid: string }) => n.uuid)).toEqual([N1, note.uuid]);
    expect(s.body(await s.send({ method: 'GET', path: `/gadgets/${G2}/notes` })).data).toEqual([]);
  });

  it('answers 404 for a create under a parent that does not exist', async () => {
    const s = await start(notes);
    const r = await s.send({ method: 'POST', path: '/gadgets/99999999-9999-4999-8999-999999999999/notes', headers: json, body: { comments: 'x' } });
    expect(r.status).toBe(404);
  });

  it('refuses a lifecycle, and refuses key when the spec has a path for one resource', async () => {
    expect(() => parseConfig(`${notes}\n    lifecycle:\n      A: { after: { reads: 1 }, to: B }\n`, FILE)).toThrow(/do not work with "key" and "collection"/);
    await expect(
      start(`
resources:
  - name: gadget
    collection: POST /gadgets
    key: uuid
`),
    ).rejects.toThrow(/the spec has a path for one resource of \/gadgets/);
    await expect(
      start(`
resources:
  - name: x
    collection: POST /nothing
    key: uuid
`),
    ).rejects.toThrow(/no loaded spec has a POST operation/);
  });
});

describe('a seed that the spec reads with a media type that has a charset', () => {
  it('accepts a seed for a read response of application/json; charset=UTF-8', async () => {
    const s = await start(`
resources:
  - name: gadget
    collection: POST /gadgets
    seed:
      - body: { uuid: ${G1}, name: first, state: ACTIVE }
  - name: part
    collection: POST /gadgets/{gadgetId}/parts
    seed:
      - path: { gadgetId: ${G1} }
        body: { uuid: ${P1}, label: one }
`);
    const r = await s.send({ method: 'GET', path: `/gadgets/${G1}/parts/${P1}` });
    expect(r.status).toBe(200);
    expect(s.body(r)).toEqual({ uuid: P1, label: 'one' });
  });
});

describe('item: seeds of a resource that the spec reads and no operation creates', () => {
  const regions = `
resources:
  - name: region
    item: /regions/{regionCode}
    key: code
    seed:
      - body: { code: SV, name: Silicon Valley }
      - body: { code: DC, name: Washington }
    lists:
      - operation: GET /regions
        return: all
`;

  it('reads a seed by its id, and lists the seeds', async () => {
    const s = await start(regions);
    expect(s.body(await s.send({ method: 'GET', path: '/regions/SV' }))).toEqual({ code: 'SV', name: 'Silicon Valley' });
    expect(s.body(await s.send({ method: 'GET', path: '/regions' })).data.map((r: { code: string }) => r.code)).toEqual(['SV', 'DC']);
  });

  it('answers with the documented 404 for a code that is not seeded', async () => {
    const s = await start(regions);
    const r = await s.send({ method: 'GET', path: '/regions/ZZ' });
    expect(r.status).toBe(404);
    expect(s.body(r)).toEqual([{ errorCode: 'EQ-404' }]);
  });

  it('works for a resource that a POST also creates, with the same entry', async () => {
    const s = await start(`
resources:
  - name: gadget
    item: /gadgets/{gadgetId}
    seed:
      - body: { uuid: ${G1}, name: seeded, state: ACTIVE }
`);
    expect(s.body(await s.send({ method: 'GET', path: `/gadgets/${G1}` })).name).toBe('seeded');
  });

  it('refuses to start when the entry does not fit the spec', async () => {
    await expect(start(regions.replace('name: Silicon Valley', 'name: 5'))).rejects.toThrow(/seed 1 \(SV\) does not match the spec/);
    await expect(start(regions.replace('item: /regions/{regionCode}', 'item: /nowhere/{x}'))).rejects.toThrow(/no loaded spec has a GET operation for it/);
    await expect(start(regions.replace('    key: code\n', ''))).rejects.toThrow(/Add "key"/);
    expect(() => parseConfig(`resources:\n  - name: g\n    item: /regions\n`, FILE)).toThrow(/"item" must be the path of one resource/);
    expect(() => parseConfig(`resources:\n  - name: g\n    item: /regions/{regionCode}\n    collection: POST /gadgets\n`, FILE)).toThrow(/has "item" and "collection"/);
  });
});

describe('from: a list that is a property of the resource in the path', () => {
  const derived = `
resources:
  - name: gadget
    collection: POST /gadgets
    seed:
      - body: { uuid: ${G1}, name: first, state: ACTIVE, labels: [{ code: A, title: Alpha }, { code: B, title: Beta }] }
      - body: { uuid: ${G2}, name: second, state: ACTIVE }
    lists:
      - operation: GET /gadgets/{gadgetId}/labels
        from: /labels
`;

  it('returns the property of the gadget that the path names, with the real total', async () => {
    const s = await start(derived);
    const r = await s.send({ method: 'GET', path: `/gadgets/${G1}/labels` });
    expect(r.status).toBe(200);
    expect(s.body(r)).toEqual({ data: [{ code: 'A', title: 'Alpha' }, { code: 'B', title: 'Beta' }], pagination: { offset: 0, limit: 20, total: 2 } });
    expect(s.body(await s.send({ method: 'GET', path: `/gadgets/${G1}/labels`, query: { limit: '1' } })).data).toEqual([{ code: 'A', title: 'Alpha' }]);
  });

  it('returns an empty list for a gadget without the property, and the 404 of the spec for a gadget that does not exist', async () => {
    const s = await start(derived);
    expect(s.body(await s.send({ method: 'GET', path: `/gadgets/${G2}/labels` })).data).toEqual([]);
    const missing = await s.send({ method: 'GET', path: '/gadgets/99999999-9999-4999-8999-999999999999/labels' });
    expect(missing.status).toBe(404);
  });

  it('shows the labels of a gadget that a client creates', async () => {
    const s = await start(derived);
    const created = await s.send({ method: 'POST', path: '/gadgets', headers: json, body: { name: 'made', labels: [{ code: 'Z', title: 'Zed' }] } });
    const id = s.body(created).uuid;
    expect(s.body(await s.send({ method: 'GET', path: `/gadgets/${id}/labels` })).data).toEqual([{ code: 'Z', title: 'Zed' }]);
  });

  it('refuses to start when the rule does not fit, and when the config is wrong', async () => {
    await expect(start(derived.replace('GET /gadgets/{gadgetId}/labels', 'GET /accounts/{region}'))).rejects.toThrow(/must have the path parameter \{gadgetId\}/);
    expect(() => parseConfig(`${derived}        return: all\n`, FILE)).toThrow(/has "from" and "return"/);
    expect(() => parseConfig(derived.replace('from: /labels', 'from: labels'), FILE)).toThrow(/"from" must be a JSON pointer/);
  });
});
