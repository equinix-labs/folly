#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { SpecStoreError, loadSpecStore } from './spec-store.js';
import { DEFAULT_CATALOG_URL, sync } from './sync.js';

const USAGE = `Usage: folly <command> [options]

Commands:
  sync    Download the OpenAPI descriptions from the API catalog into the spec directory.
  check   Check the spec directory against its lock file. Uses no network.

Options:
  --out <dir>        Spec directory (default: specs)
  --catalog <url>    Catalog URL for sync (default: ${DEFAULT_CATALOG_URL})
  --only <a,b,...>   Sync only these API names (for example fabricv4,accesstokenv1)
  -h, --help         Show this text
`;

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      out: { type: 'string', default: 'specs' },
      catalog: { type: 'string', default: DEFAULT_CATALOG_URL },
      only: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  const command = positionals[0];
  if (values.help || !command) {
    process.stdout.write(USAGE);
    return values.help ? 0 : 1;
  }
  const out = values.out as string;

  try {
    if (command === 'sync') {
      const lock = await sync({
        catalogUrl: values.catalog as string,
        outDir: out,
        only: values.only?.split(',').filter(Boolean),
        log: (m) => console.log(m),
      });
      console.log(`Wrote ${lock.specs.length} specs to ${out}`);
      return 0;
    }
    if (command === 'check') {
      const { specs } = await loadSpecStore(out);
      console.log(`${specs.length} specs in ${out} match the lock file`);
      return 0;
    }
  } catch (e) {
    if (e instanceof SpecStoreError) {
      console.error(`Error: ${e.message}`);
      return 1;
    }
    throw e;
  }
  console.error(`Unknown command: ${command}\n\n${USAGE}`);
  return 1;
}

process.exitCode = await main(process.argv.slice(2));
