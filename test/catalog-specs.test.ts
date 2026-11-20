// Checks every spec that `folly sync` wrote. Skips when the spec directory is empty.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadOperations } from '../src/prism.js';
import { LOCK_FILE, loadSpecStore } from '../src/spec-store.js';

const DIR = 'specs';
const store = existsSync(join(DIR, LOCK_FILE)) ? await loadSpecStore(DIR) : undefined;

describe.skipIf(!store)('specs from the API catalog', () => {
  it.each((store?.specs ?? []).map((s) => [s.name, s.path] as const))('Prism loads %s', async (_name, path) => {
    const operations = await loadOperations(path);
    expect(operations.length).toBeGreaterThan(0);
  });
});
