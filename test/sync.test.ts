import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LOCK_FILE, SpecStoreError, loadSpecStore, parseLock, sha256 } from '../src/spec-store.js';
import { parseCatalog, sync } from '../src/sync.js';
import type { FetchFn } from '../src/sync.js';

const CATALOG = 'https://docs.example.test/.well-known/api-catalog';

function linkset(apis: Array<{ name: string; title?: string; href?: string; type?: string }>) {
  return {
    linkset: [
      {
        anchor: CATALOG,
        item: apis.map((a) => ({ href: `https://docs.example.test/api-catalog/${a.name}/`, type: 'text/html', title: a.title ?? a.name })),
      },
      ...apis.map((a) => ({
        anchor: `https://docs.example.test/api-catalog/${a.name}/`,
        'service-desc': [{ href: a.href ?? `https://docs.example.test/api-catalog/${a.name}/openapi.yaml`, type: a.type ?? 'application/yaml' }],
        'service-doc': [{ href: `https://docs.example.test/api-catalog/${a.name}/`, type: 'text/html' }],
      })),
    ],
  };
}

const spec = (title: string) => `openapi: 3.0.3\ninfo:\n  title: ${title}\n  version: 1.0.0\npaths: {}\n`;

/** A fetch function that serves fixed bodies and records the URLs that it received. */
function fakeFetch(files: Record<string, string | { status: number }>) {
  const calls: string[] = [];
  const fn: FetchFn = async (url) => {
    calls.push(url);
    const file = files[url];
    if (file === undefined) return new Response('not found', { status: 404 });
    if (typeof file !== 'string') return new Response('error', { status: file.status });
    return new Response(file, { status: 200 });
  };
  return { fn, calls };
}

describe('parseCatalog', () => {
  it('reads the name, title, and spec URL of each API', () => {
    const entries = parseCatalog(linkset([{ name: 'fabricv4', title: 'Equinix Fabric API v4 (4.34.0)' }, { name: 'accessv1' }]), CATALOG);
    expect(entries).toEqual([
      { name: 'fabricv4', title: 'Equinix Fabric API v4 (4.34.0)', url: 'https://docs.example.test/api-catalog/fabricv4/openapi.yaml', type: 'application/yaml' },
      { name: 'accessv1', title: 'accessv1', url: 'https://docs.example.test/api-catalog/accessv1/openapi.yaml', type: 'application/yaml' },
    ]);
  });

  it('ignores contexts without a service-desc link (the catalog entry itself)', () => {
    expect(parseCatalog(linkset([]), CATALOG)).toEqual([]);
  });

  it('rejects a document that is not a linkset', () => {
    expect(() => parseCatalog({ hello: 'world' }, CATALOG)).toThrow(SpecStoreError);
  });

  it('rejects a spec link that is not https', () => {
    expect(() => parseCatalog(linkset([{ name: 'a', href: 'http://docs.example.test/a.yaml' }]), CATALOG)).toThrow(/not https/);
  });

  it('rejects an API name that is not safe as a file name', () => {
    const bad = linkset([{ name: 'ok' }]);
    bad.linkset[1]!.anchor = 'https://docs.example.test/api-catalog/..%2Fetc/';
    expect(() => parseCatalog(bad, CATALOG)).toThrow(SpecStoreError);
  });

  it('rejects a name that appears twice', () => {
    expect(() => parseCatalog(linkset([{ name: 'a' }, { name: 'a' }]), CATALOG)).toThrow(/more than once/);
  });
});

describe('sync and loadSpecStore', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'folly-sync-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const files = (names: string[], extra: Record<string, string | { status: number }> = {}) => ({
    [CATALOG]: JSON.stringify(linkset(names.map((name) => ({ name })))),
    ...Object.fromEntries(names.map((n) => [`https://docs.example.test/api-catalog/${n}/openapi.yaml`, spec(n)])),
    ...extra,
  });

  it('downloads the specs, writes the lock file, and loads them again without network access', async () => {
    const { fn } = fakeFetch(files(['beta', 'alpha']));
    const lock = await sync({ catalogUrl: CATALOG, outDir: dir, fetch: fn });

    expect(lock.specs.map((s) => s.name)).toEqual(['alpha', 'beta']);
    expect(lock.specs[0]).toMatchObject({ file: 'alpha.yaml', openapi: '3.0.3', sha256: sha256(Buffer.from(spec('alpha'))) });
    expect((await readdir(dir)).sort()).toEqual(['alpha.yaml', 'beta.yaml', LOCK_FILE]);

    // Offline start: loadSpecStore takes no fetch function and reads the files only.
    const store = await loadSpecStore(dir);
    expect(store.specs.map((s) => s.name)).toEqual(['alpha', 'beta']);
    expect(store.specs[0]!.path).toBe(join(dir, 'alpha.yaml'));
  });

  it('syncs only the APIs that --only names', async () => {
    const { fn, calls } = fakeFetch(files(['a', 'b', 'c']));
    const lock = await sync({ catalogUrl: CATALOG, outDir: dir, fetch: fn, only: ['b'] });
    expect(lock.specs.map((s) => s.name)).toEqual(['b']);
    expect(calls).not.toContain('https://docs.example.test/api-catalog/a/openapi.yaml');
  });

  it('fails when --only names an API that the catalog does not list', async () => {
    const { fn } = fakeFetch(files(['a']));
    await expect(sync({ catalogUrl: CATALOG, outDir: dir, fetch: fn, only: ['zzz'] })).rejects.toThrow(/zzz/);
  });

  it('changes nothing on disk when one download fails', async () => {
    const first = fakeFetch(files(['a', 'b']));
    await sync({ catalogUrl: CATALOG, outDir: dir, fetch: first.fn });
    const lockBefore = await readFile(join(dir, LOCK_FILE), 'utf8');

    const second = fakeFetch(files(['a', 'b'], { 'https://docs.example.test/api-catalog/b/openapi.yaml': { status: 500 } }));
    await expect(sync({ catalogUrl: CATALOG, outDir: dir, fetch: second.fn })).rejects.toThrow(/HTTP 500/);
    expect(await readFile(join(dir, LOCK_FILE), 'utf8')).toBe(lockBefore);
  });

  it('rejects a download that is not an OpenAPI document', async () => {
    const { fn } = fakeFetch(files(['a'], { 'https://docs.example.test/api-catalog/a/openapi.yaml': '<html>Not a spec</html>' }));
    await expect(sync({ catalogUrl: CATALOG, outDir: dir, fetch: fn })).rejects.toThrow(/no "openapi", "swagger", or "asyncapi"/);
    expect(await readdir(dir)).toEqual([]);
  });

  it('skips an AsyncAPI document and logs it', async () => {
    const asyncUrl = 'https://docs.example.test/api-catalog/events/openapi.yaml';
    const { fn } = fakeFetch(files(['a', 'events'], { [asyncUrl]: 'asyncapi: 2.6.0\ninfo:\n  title: Events\n  version: 1.0.0\nchannels: {}\n' }));
    const log: string[] = [];
    const lock = await sync({ catalogUrl: CATALOG, outDir: dir, fetch: fn, log: (m) => log.push(m) });
    expect(lock.specs.map((s) => s.name)).toEqual(['a']);
    expect(await readdir(dir)).not.toContain('events.yaml');
    expect(log.join('\n')).toContain('events: skipped (AsyncAPI 2.6.0 is not supported)');
  });

  it('skips a Swagger 2.0 document and logs it', async () => {
    const url = 'https://docs.example.test/api-catalog/old/openapi.yaml';
    const { fn } = fakeFetch(files(['a', 'old'], { [url]: 'swagger: "2.0"\ninfo:\n  title: Old\n  version: 1.0.0\npaths: {}\n' }));
    const log: string[] = [];
    const lock = await sync({ catalogUrl: CATALOG, outDir: dir, fetch: fn, log: (m) => log.push(m) });
    expect(lock.specs.map((s) => s.name)).toEqual(['a']);
    expect(await readdir(dir)).not.toContain('old.yaml');
    expect(log.join('\n')).toContain('old: skipped (Swagger 2.0 is not supported)');
  });

  it('removes the files of APIs that left the catalog', async () => {
    await sync({ catalogUrl: CATALOG, outDir: dir, fetch: fakeFetch(files(['a', 'b'])).fn });
    await sync({ catalogUrl: CATALOG, outDir: dir, fetch: fakeFetch(files(['a'])).fn });
    expect((await readdir(dir)).sort()).toEqual(['a.yaml', LOCK_FILE]);
  });

  it('uses a .json file name for a JSON spec link', async () => {
    const catalog = JSON.stringify(linkset([{ name: 'j', type: 'application/json', href: 'https://docs.example.test/j/openapi.json' }]));
    const { fn } = fakeFetch({ [CATALOG]: catalog, 'https://docs.example.test/j/openapi.json': JSON.stringify({ openapi: '3.1.0', info: {}, paths: {} }) });
    const lock = await sync({ catalogUrl: CATALOG, outDir: dir, fetch: fn });
    expect(lock.specs[0]).toMatchObject({ file: 'j.json', openapi: '3.1.0' });
  });

  it('detects a spec file that changed after the sync', async () => {
    await sync({ catalogUrl: CATALOG, outDir: dir, fetch: fakeFetch(files(['a'])).fn });
    await writeFile(join(dir, 'a.yaml'), spec('tampered'));
    await expect(loadSpecStore(dir)).rejects.toThrow(/does not match its checksum/);
  });

  it('detects a missing spec file', async () => {
    await sync({ catalogUrl: CATALOG, outDir: dir, fetch: fakeFetch(files(['a'])).fn });
    await rm(join(dir, 'a.yaml'));
    await expect(loadSpecStore(dir)).rejects.toThrow(/a.yaml is missing/);
  });

  it('tells the user to run sync when there is no lock file', async () => {
    await expect(loadSpecStore(dir)).rejects.toThrow(/folly sync/);
  });
});

describe('parseLock', () => {
  const entry = { name: 'a', title: 'A', openapi: '3.0.3', url: 'https://x.test/a.yaml', file: 'a.yaml', sha256: 'a'.repeat(64) };

  it('accepts a valid lock file', () => {
    expect(parseLock(JSON.stringify({ catalog: CATALOG, specs: [entry] })).specs).toHaveLength(1);
  });

  it('rejects a file name with a path', () => {
    expect(() => parseLock(JSON.stringify({ catalog: CATALOG, specs: [{ ...entry, file: '../../etc/passwd' }] }))).toThrow(/plain file name/);
  });

  it('rejects a bad checksum and a missing field', () => {
    expect(() => parseLock(JSON.stringify({ catalog: CATALOG, specs: [{ ...entry, sha256: 'xyz' }] }))).toThrow(/SHA-256/);
    expect(() => parseLock(JSON.stringify({ catalog: CATALOG, specs: [{ name: 'a' }] }))).toThrow(/is missing/);
  });
});
