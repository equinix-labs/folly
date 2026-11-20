import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { LOCK_FILE, SpecStoreError, parseLock, sha256 } from './spec-store.js';
import type { Lock, LockEntry } from './spec-store.js';

export const DEFAULT_CATALOG_URL = 'https://docs.equinix.com/.well-known/api-catalog';

const MAX_SPEC_BYTES = 50 * 1024 * 1024;
const MAX_CATALOG_BYTES = 5 * 1024 * 1024;
const TIMEOUT_MS = 60_000;
const CONCURRENCY = 4;
const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

export type FetchFn = (url: string, init?: { signal?: AbortSignal }) => Promise<Response>;

export interface SyncOptions {
  catalogUrl?: string;
  /** Directory for the spec files and the lock file. */
  outDir: string;
  /** Sync only these API names. */
  only?: string[];
  /** For tests. The default is the global fetch. */
  fetch?: FetchFn;
  log?: (message: string) => void;
}

export interface CatalogEntry {
  name: string;
  title: string;
  url: string;
  type: string;
}

interface Link {
  href?: unknown;
  type?: unknown;
  title?: unknown;
}

/** Read an RFC 9727 linkset. Each API has one `service-desc` link to its OpenAPI description. */
export function parseCatalog(catalog: unknown, catalogUrl: string): CatalogEntry[] {
  const linkset = (catalog as { linkset?: unknown })?.linkset;
  if (!Array.isArray(linkset)) throw new SpecStoreError('The catalog is not an RFC 9727 linkset (no "linkset" array)');

  const titles = new Map<string, string>();
  for (const context of linkset) {
    for (const item of (context?.item ?? []) as Link[]) {
      if (typeof item.href === 'string' && typeof item.title === 'string') titles.set(item.href, item.title);
    }
  }

  const entries: CatalogEntry[] = [];
  const problems: string[] = [];
  for (const context of linkset) {
    const desc = context?.['service-desc'] as Link[] | undefined;
    if (!desc?.length) continue;
    const anchor = String(context.anchor);
    const segments = new URL(anchor, catalogUrl).pathname.split('/').filter(Boolean);
    const name = segments[segments.length - 1] ?? '';
    const link = desc[0] as Link;
    if (!NAME.test(name)) {
      problems.push(`${anchor}: "${name}" is not allowed as an API name`);
      continue;
    }
    if (typeof link.href !== 'string') {
      problems.push(`${anchor}: service-desc link has no href`);
      continue;
    }
    const url = new URL(link.href, catalogUrl);
    if (url.protocol !== 'https:') {
      problems.push(`${anchor}: service-desc link ${url.href} is not https`);
      continue;
    }
    entries.push({
      name,
      title: titles.get(anchor) ?? name,
      url: url.href,
      type: typeof link.type === 'string' ? link.type : '',
    });
  }
  if (problems.length) throw new SpecStoreError('The catalog has entries that Folly cannot use', problems);

  const seen = new Set<string>();
  for (const e of entries) {
    if (seen.has(e.name)) throw new SpecStoreError(`The catalog lists the API name "${e.name}" more than once`);
    seen.add(e.name);
  }
  return entries;
}

async function download(fetchFn: FetchFn, url: string, limit: number): Promise<Buffer> {
  const res = await fetchFn(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new SpecStoreError(`${url} returned HTTP ${res.status}`);
  const length = Number(res.headers.get('content-length') ?? 0);
  if (length > limit) throw new SpecStoreError(`${url} is larger than ${limit} bytes`);
  const data = Buffer.from(await res.arrayBuffer());
  if (data.length > limit) throw new SpecStoreError(`${url} is larger than ${limit} bytes`);
  return data;
}

type SpecKind = { kind: 'openapi' | 'swagger'; version: string } | { kind: 'asyncapi'; version: string };

/** Find out which kind of API description the file is. Throw if it is none of the known kinds. */
function specKind(data: Buffer, url: string): SpecKind {
  let doc: unknown;
  try {
    doc = parseYaml(data.toString('utf8'));
  } catch (e) {
    throw new SpecStoreError(`${url} is not valid YAML or JSON: ${(e as Error).message}`);
  }
  const d = (typeof doc === 'object' && doc !== null ? doc : {}) as Record<string, unknown>;
  for (const kind of ['openapi', 'swagger', 'asyncapi'] as const) {
    const v = d[kind];
    if (typeof v === 'string') return { kind, version: v };
  }
  throw new SpecStoreError(`${url} has no "openapi", "swagger", or "asyncapi" version field`);
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/**
 * Download the OpenAPI description of each API in the catalog into outDir, and write a
 * lock file with the checksums. If any download or check fails, Folly changes nothing on disk.
 */
export async function sync(options: SyncOptions): Promise<Lock> {
  const fetchFn = options.fetch ?? (globalThis.fetch as FetchFn);
  const log = options.log ?? (() => {});
  const catalogUrl = options.catalogUrl ?? DEFAULT_CATALOG_URL;

  log(`Reading the catalog ${catalogUrl}`);
  const catalogData = await download(fetchFn, catalogUrl, MAX_CATALOG_BYTES);
  let catalogJson: unknown;
  try {
    catalogJson = JSON.parse(catalogData.toString('utf8'));
  } catch {
    throw new SpecStoreError(`${catalogUrl} is not valid JSON`);
  }

  let entries = parseCatalog(catalogJson, catalogUrl);
  if (options.only?.length) {
    const missing = options.only.filter((n) => !entries.some((e) => e.name === n));
    if (missing.length) throw new SpecStoreError(`The catalog has no API named: ${missing.join(', ')}`);
    entries = entries.filter((e) => options.only!.includes(e.name));
  }

  const results = await mapLimit(entries, CONCURRENCY, async (entry) => {
    const data = await download(fetchFn, entry.url, MAX_SPEC_BYTES);
    const found = specKind(data, entry.url);
    if (found.kind !== 'openapi') {
      // Folly mocks HTTP APIs that an OpenAPI 3 document describes. Arazzo supports OpenAPI 3
      // and does not list Swagger 2. AsyncAPI describes event APIs, which Folly does not mock.
      const label = found.kind === 'swagger' ? 'Swagger' : 'AsyncAPI';
      log(`  ${entry.name}: skipped (${label} ${found.version} is not supported)`);
      return undefined;
    }
    const file = `${entry.name}.${entry.type.includes('json') ? 'json' : 'yaml'}`;
    log(`  ${entry.name}: OpenAPI ${found.version}, ${data.length} bytes`);
    const lockEntry: LockEntry = { name: entry.name, title: entry.title, openapi: found.version, url: entry.url, file, sha256: sha256(data) };
    return { lockEntry, data };
  });
  const downloaded = results.filter((r) => r !== undefined);

  await mkdir(options.outDir, { recursive: true });
  let previous: Lock | undefined;
  try {
    previous = parseLock(await readFile(join(options.outDir, LOCK_FILE), 'utf8'));
  } catch {
    previous = undefined;
  }

  for (const { lockEntry, data } of downloaded) await writeFile(join(options.outDir, lockEntry.file), data);
  const lock: Lock = {
    catalog: catalogUrl,
    specs: downloaded.map((d) => d.lockEntry).sort((a, b) => a.name.localeCompare(b.name)),
  };
  const tmp = join(options.outDir, `${LOCK_FILE}.tmp`);
  await writeFile(tmp, `${JSON.stringify(lock, null, 2)}\n`);
  await rename(tmp, join(options.outDir, LOCK_FILE));

  // Remove files of APIs that the previous sync wrote and that this sync does not write.
  for (const old of previous?.specs ?? []) {
    if (!lock.specs.some((s) => s.file === old.file)) await rm(join(options.outDir, old.file), { force: true });
  }
  return lock;
}
