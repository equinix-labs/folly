import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

export const LOCK_FILE = 'folly-specs.lock.json';

export interface LockEntry {
  /** Short name of the API. It comes from the catalog entry, for example `fabricv4`. */
  name: string;
  title: string;
  /** Value of the `openapi` (or `swagger`) field of the spec. */
  openapi: string;
  /** Where the spec came from. */
  url: string;
  /** File name inside the spec directory. */
  file: string;
  sha256: string;
}

export interface Lock {
  catalog: string;
  specs: LockEntry[];
}

export interface StoredSpec extends LockEntry {
  /** Path of the spec file. */
  path: string;
}

export class SpecStoreError extends Error {
  constructor(
    message: string,
    readonly problems: string[] = [],
  ) {
    super(problems.length ? `${message}\n${problems.map((p) => `  - ${p}`).join('\n')}` : message);
    this.name = 'SpecStoreError';
  }
}

export function sha256(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

/** Check the shape of a lock file. A lock file is data on disk, so Folly does not trust it. */
export function parseLock(text: string): Lock {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SpecStoreError(`${LOCK_FILE} is not valid JSON`);
  }
  const problems: string[] = [];
  const obj = raw as { catalog?: unknown; specs?: unknown } | null;
  if (typeof obj !== 'object' || obj === null || typeof obj.catalog !== 'string' || !Array.isArray(obj.specs)) {
    throw new SpecStoreError(`${LOCK_FILE} must have a "catalog" string and a "specs" array`);
  }
  const specs: LockEntry[] = [];
  obj.specs.forEach((e: Record<string, unknown>, i) => {
    const where = `specs[${i}]`;
    const str = (k: string) => (typeof e?.[k] === 'string' ? (e[k] as string) : undefined);
    const entry = {
      name: str('name'),
      title: str('title'),
      openapi: str('openapi'),
      url: str('url'),
      file: str('file'),
      sha256: str('sha256'),
    };
    for (const [k, v] of Object.entries(entry)) if (v === undefined) problems.push(`${where}.${k} is missing`);
    if (entry.name !== undefined && !NAME.test(entry.name)) problems.push(`${where}.name "${entry.name}" is not allowed`);
    if (entry.file !== undefined && (basename(entry.file) !== entry.file || entry.file.startsWith('.'))) {
      problems.push(`${where}.file "${entry.file}" must be a plain file name`);
    }
    if (entry.sha256 !== undefined && !/^[0-9a-f]{64}$/.test(entry.sha256)) problems.push(`${where}.sha256 is not a SHA-256 hex string`);
    specs.push(entry as LockEntry);
  });
  if (problems.length) throw new SpecStoreError(`${LOCK_FILE} is not valid`, problems);
  return { catalog: obj.catalog, specs };
}

/**
 * Read the spec directory without network access. Every spec file must exist and
 * must match the checksum in the lock file.
 */
export async function loadSpecStore(dir: string): Promise<{ lock: Lock; specs: StoredSpec[] }> {
  let text: string;
  try {
    text = await readFile(join(dir, LOCK_FILE), 'utf8');
  } catch {
    throw new SpecStoreError(`No ${LOCK_FILE} in ${dir}. Run "folly sync" first.`);
  }
  const lock = parseLock(text);
  const problems: string[] = [];
  const specs: StoredSpec[] = [];
  for (const entry of lock.specs) {
    const path = join(dir, entry.file);
    let data: Buffer;
    try {
      data = await readFile(path);
    } catch {
      problems.push(`${entry.file} is missing`);
      continue;
    }
    if (sha256(data) !== entry.sha256) problems.push(`${entry.file} does not match its checksum`);
    else specs.push({ ...entry, path });
  }
  if (problems.length) throw new SpecStoreError(`Spec directory ${dir} is not consistent with ${LOCK_FILE}. Run "folly sync" again.`, problems);
  return { lock, specs };
}
