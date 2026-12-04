import { describe, expect, it } from 'vitest';
import { Gateway } from '../src/gateway.js';
import type { GatewayRequest, GatewayResponse } from '../src/gateway.js';
import { loadOperations } from '../src/prism.js';
import { discoverKinds } from '../src/state/store.js';

const widgets = { name: 'widgets', path: 'test/fixtures/widgets.yaml' };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const exampleId = '0a1b2c3d-1111-4222-8333-444455556666';
const json = { 'content-type': 'application/json' };
// Folly decides by the shape of the body: an array is a JSON Patch, and an object is a merge patch.
const patchHeader = { 'content-type': 'application/json-patch+json' };

async function start(options = {}) {
  const log: string[] = [];
  const gateway = await Gateway.create([widgets], (_level, message) => log.push(message), options);
  const send = (r: GatewayRequest) => gateway.handle(r);
  const body = (r: GatewayResponse) => (r.body ? JSON.parse(r.body) : undefined);
  const create = (b: unknown) => send({ method: 'POST', path: '/widgets', headers: json, body: b });
  const get = (id: string) => send({ method: 'GET', path: `/widgets/${id}` });
  return { gateway, log, send, body, create, get };
}

describe('ETag', () => {
  it('sends the revision of the resource in the ETag header, when the spec documents the header', async () => {
    const { create, get, send, body } = await start();
    const id = body(await create({ name: 'a' })).id;
    expect((await get(id)).headers?.etag).toBe('1');
    const replaced = await send({ method: 'PUT', path: `/widgets/${id}`, headers: json, body: { name: 'b' } });
    expect(replaced.headers?.etag).toBe('2');
    expect((await get(id)).headers?.etag).toBe('2');
    expect(body(await get(id)).name).toBe('b');
  });
});

describe('discoverKinds', () => {
  it('finds a collection that a POST fills and that has one item path', async () => {
    const kinds = discoverKinds('widgets', await loadOperations(widgets.path));
    // /gizmos has an item path, and Folly checks the id property later. /uploads has an item path with only a POST: it is not a resource.
    expect(kinds.map((k) => k.collectionPath)).toEqual(['/widgets', '/gizmos', '/sprockets', '/doodads', '/gadgets']);
    expect(kinds[0]).toMatchObject({ specName: 'widgets', collectionPath: '/widgets', itemPath: '/widgets/{widgetId}', idParam: 'widgetId', idFormat: 'uuid' });
  });

  it('finds the resource types of the catalog specs', async () => {
    const kinds = discoverKinds('fabricv4', await loadOperations('specs/fabricv4.yaml').catch(() => []));
    if (kinds.length === 0) return; // needs the specs from folly sync
    const routers = kinds.find((k) => k.collectionPath === '/fabric/v4/routers');
    expect(routers).toMatchObject({ itemPath: '/fabric/v4/routers/{routerId}', idParam: 'routerId', idFormat: 'uuid' });
  });
});

describe('create and read', () => {
  it('gives each created resource a new id, and rewrites the links with the id', async () => {
    const { create, body } = await start();
    const first = body(await create({ name: 'a' }));
    const second = body(await create({ name: 'b' }));
    expect(first.id).toMatch(UUID);
    expect(second.id).toMatch(UUID);
    expect(first.id).not.toBe(second.id);
    expect(first.id).not.toBe(exampleId);
    expect(first.href).toBe(`https://widgets.example.test/widgets/${first.id}`);
  });

  it('copies the values of the request, and keeps the values of the example for the rest', async () => {
    const { create, body } = await start();
    const res = await create({ name: 'mine', size: 7, tags: ['x', 'y'], owner: { name: 'me' } });
    expect(res.status).toBe(201);
    expect(body(res)).toMatchObject({ name: 'mine', size: 7, tags: ['x', 'y'], owner: { name: 'me' }, state: 'ACTIVE' });
  });

  it('returns the same values for a read as for the create', async () => {
    const { create, get, body } = await start();
    const created = body(await create({ name: 'mine', size: 7, tags: ['x'] }));
    const read = await get(created.id);
    expect(read.status).toBe(200);
    expect(body(read)).toEqual(created);
  });

  it('returns each resource by its own id', async () => {
    const { create, get, body } = await start();
    const ids = [];
    for (const name of ['a', 'b', 'c']) ids.push(body(await create({ name })).id as string);
    expect(new Set(ids).size).toBe(3);
    expect((await Promise.all(ids.map(async (id) => body(await get(id)).name))).join()).toBe('a,b,c');
  });

  it('returns the documented 404 for an id that Folly did not create', async () => {
    const { get, body } = await start();
    const res = await get('5e2d2f55-3cf6-4e43-9d6f-0bbf4c7d1d11');
    expect(res.status).toBe(404);
    expect(body(res)).toEqual({ code: 'W-404', message: 'No such widget' });
  });

  it('does not keep a resource when the create request is not valid', async () => {
    const { create, get, body } = await start();
    const bad = await create({ size: 1 });
    expect(bad.status).toBe(400);
    expect(body(bad)).toEqual({ code: 'W-400', message: 'Invalid widget' });
    expect((await get(exampleId)).status).toBe(404); // the example id is not a resource
  });

  it('drops a value of the request that the response schema does not allow', async () => {
    const { create, body } = await start();
    const res = body(await create({ name: 'mine', extra: 'not in the response schema' }));
    expect(res.name).toBe('mine');
    expect(res).not.toHaveProperty('extra');
  });

  it('answers a create with the status that has the resource when the operation documents more than one', async () => {
    const { send, body } = await start();
    const create = () => send({ method: 'POST', path: '/sprockets', headers: json, body: { name: 'mine' } });
    const a = await create();
    const b = await create();
    expect(a.status).toBe(201); // the 200 response of the spec has no id
    expect(body(a)).toMatchObject({ name: 'mine' });
    expect(body(a).uuid).toMatch(UUID);
    expect(body(a).uuid).not.toBe(body(b).uuid);
    const read = await send({ method: 'GET', path: `/sprockets/${body(a).uuid}` });
    expect(body(read)).toEqual(body(a));
  });

  it('does not treat a path with only a POST as a resource', async () => {
    const { send, body } = await start();
    const first = await send({ method: 'POST', path: '/uploads', headers: json });
    const second = await send({ method: 'POST', path: '/uploads', headers: json });
    expect(body(first)).toEqual(body(second)); // the spec example both times: Folly keeps no upload
  });

  it('keeps no resources for a type whose response has no id property, and returns the example', async () => {
    const { send, body, log } = await start();
    const created = await send({ method: 'POST', path: '/gizmos', headers: json, body: { name: 'mine' } });
    expect(body(created)).toEqual({ serial: 'ABC', name: 'example-gizmo' });
    const read = await send({ method: 'GET', path: '/gizmos/anything' });
    expect(read.status).toBe(200);
    expect(body(read).name).toBe('example-gizmo');
    expect(log.some((m) => m.includes('/gizmos') && m.includes('cannot find the id property'))).toBe(true);
  });

  it('does not change an operation that is not an operation on a resource', async () => {
    const { send, body } = await start();
    const res = await send({ method: 'GET', path: '/orphans/anything' });
    expect(res.status).toBe(200);
    expect(body(res)).toEqual({ id: 'fixed' });
  });
});

describe('update, replace, and delete', () => {
  it('applies a JSON Patch and returns the changed resource', async () => {
    const { create, get, send, body } = await start();
    const created = body(await create({ name: 'old', size: 1 }));
    const patched = await send({
      method: 'PATCH',
      path: `/widgets/${created.id}`,
      headers: patchHeader,
      body: [
        { op: 'replace', path: '/name', value: 'new' },
        { op: 'add', path: '/tags/-', value: 'added' },
      ],
    });
    expect(patched.status).toBe(200);
    expect(body(patched)).toMatchObject({ id: created.id, name: 'new', size: 1, tags: ['example', 'added'] });
    expect(body(await get(created.id))).toMatchObject({ name: 'new', tags: ['example', 'added'] });
  });

  it('rejects a patch that cannot be applied, and keeps the resource', async () => {
    const { create, get, send, body } = await start();
    const created = body(await create({ name: 'old' }));
    const res = await send({
      method: 'PATCH',
      path: `/widgets/${created.id}`,
      headers: patchHeader,
      body: [{ op: 'replace', path: '/nope/deeper', value: 1 }],
    });
    expect(res.status).toBe(422);
    expect(body(await get(created.id)).name).toBe('old');
  });

  it('applies a merge patch, and removes a property with null', async () => {
    const { create, get, send, body } = await start();
    const created = body(await create({ name: 'old', size: 3 }));
    await send({ method: 'PATCH', path: `/widgets/${created.id}`, headers: patchHeader, body: { name: 'merged', size: null, owner: { name: 'new-owner' } } });
    const read = body(await get(created.id));
    expect(read).toMatchObject({ name: 'merged', owner: { name: 'new-owner' } });
    expect(read).not.toHaveProperty('size');
  });

  it('replaces the values that a PUT sends', async () => {
    const { create, get, send, body } = await start();
    const created = body(await create({ name: 'old', size: 3 }));
    const put = await send({ method: 'PUT', path: `/widgets/${created.id}`, headers: json, body: { name: 'put', size: 9 } });
    expect(body(put)).toMatchObject({ id: created.id, name: 'put', size: 9 });
    expect(body(await get(created.id))).toMatchObject({ name: 'put', size: 9 });
  });

  it('returns the documented 404 for a change of an unknown resource', async () => {
    const { send, body } = await start();
    const res = await send({ method: 'PATCH', path: '/widgets/5e2d2f55-3cf6-4e43-9d6f-0bbf4c7d1d11', headers: patchHeader, body: { name: 'x' } });
    expect(res.status).toBe(404);
    expect(body(res).code).toBe('W-404');
  });

  it('makes a read of a deleted resource a 404, and keeps the other resources', async () => {
    const { create, get, send, body } = await start();
    const a = body(await create({ name: 'a' }));
    const b = body(await create({ name: 'b' }));
    const del = await send({ method: 'DELETE', path: `/widgets/${a.id}` });
    expect(del.status).toBe(204);
    expect((await get(a.id)).status).toBe(404);
    expect(body(await get(b.id)).name).toBe('b');
    expect((await send({ method: 'DELETE', path: `/widgets/${a.id}` })).status).toBe(404);
  });
});

describe('an API whose create response has only the id', () => {
  const host = { host: '127.0.0.1:4010' };

  it('returns the id in the body and in an absolute Location header', async () => {
    const { send, body } = await start();
    const res = await send({ method: 'POST', path: '/gadgets', headers: { ...json, ...host }, body: { name: 'mine' } });
    expect(res.status).toBe(201);
    expect(Object.keys(body(res))).toEqual(['uuid']);
    expect(body(res).uuid).toMatch(UUID);
    expect(res.headers.location).toBe(`http://127.0.0.1:4010/gadgets/${body(res).uuid}`);
  });

  it('returns the values of the request in a read, on top of the read example', async () => {
    const { send, body } = await start();
    const created = body(await send({ method: 'POST', path: '/gadgets', headers: json, body: { name: 'mine', description: 'my gadget', rules: [{ port: '22' }, { port: '80' }] } }));
    const read = body(await send({ method: 'GET', path: `/gadgets/${created.uuid}` }));
    expect(read).toEqual({ uuid: created.uuid, name: 'mine', description: 'my gadget', rules: [{ port: '22' }, { port: '80' }], status: 'ACTIVE' });
  });

  it('changes the stored values with a PUT that has no response body', async () => {
    const { send, body } = await start();
    const created = body(await send({ method: 'POST', path: '/gadgets', headers: json, body: { name: 'old', description: 'd' } }));
    const put = await send({ method: 'PUT', path: `/gadgets/${created.uuid}`, headers: json, body: { name: 'new', rules: [{ port: '443' }] } });
    expect(put.status).toBe(204);
    expect(body(await send({ method: 'GET', path: `/gadgets/${created.uuid}` }))).toMatchObject({ name: 'new', description: 'd', rules: [{ port: '443' }] });
  });

  it('removes a deleted resource when the spec has no deleted state', async () => {
    const { send, body } = await start();
    const created = body(await send({ method: 'POST', path: '/gadgets', headers: json, body: { name: 'x' } }));
    expect((await send({ method: 'DELETE', path: `/gadgets/${created.uuid}` })).status).toBe(204);
    expect((await send({ method: 'GET', path: `/gadgets/${created.uuid}` })).status).toBe(404);
  });
});

describe('delete with a deleted state in the spec', () => {
  it('keeps the resource readable with the deleted state, and a second delete gets a 404', async () => {
    const { send, body } = await start();
    const created = body(await send({ method: 'POST', path: '/doodads', headers: json, body: { name: 'mine' } }));
    expect(created.state).toBe('PROVISIONED');
    expect((await send({ method: 'DELETE', path: `/doodads/${created.id}` })).status).toBe(204);
    const read = await send({ method: 'GET', path: `/doodads/${created.id}` });
    expect(read.status).toBe(200);
    expect(body(read)).toMatchObject({ id: created.id, name: 'mine', state: 'DEPROVISIONED' });
    expect((await send({ method: 'DELETE', path: `/doodads/${created.id}` })).status).toBe(404);
  });

  it('finds the deleted state in the spec, and none when the spec has no deleted-like value', async () => {
    const kinds = discoverKinds('widgets', await loadOperations(widgets.path));
    expect(kinds.find((k) => k.collectionPath === '/doodads')?.deleteState).toEqual({ property: 'state', value: 'DEPROVISIONED' });
    expect(kinds.find((k) => k.collectionPath === '/widgets')?.deleteState).toBeUndefined(); // ACTIVE, GONE
  });
});

describe('stateful: false', () => {
  it('returns the spec example for every create and every read', async () => {
    const { create, get, body } = await start({ stateful: false });
    const first = body(await create({ name: 'a' }));
    const second = body(await create({ name: 'b' }));
    expect(first.id).toBe(exampleId);
    expect(second.id).toBe(exampleId);
    expect(first.name).toBe('example-widget');
    expect(body(await get('5e2d2f55-3cf6-4e43-9d6f-0bbf4c7d1d11')).name).toBe('example-widget');
  });
});
