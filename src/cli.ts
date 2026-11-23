#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { Gateway } from './gateway.js';
import { createHttpServer } from './http-server.js';
import { loadConfig } from './scenario/config.js';
import { ScenarioError } from './scenario/errors.js';
import { SpecStoreError, loadSpecStore } from './spec-store.js';
import { DEFAULT_CATALOG_URL, sync } from './sync.js';

const USAGE = `Usage: folly <command> [options]

Commands:
  sync    Download the OpenAPI descriptions from the API catalog into the spec directory.
  check   Check the spec directory against its lock file. Uses no network.
  serve   Start the mock server for the specs in the spec directory. Uses no network.

Options:
  --out <dir>        Spec directory (default: specs)
  --catalog <url>    Catalog URL for sync (default: ${DEFAULT_CATALOG_URL})
  --only <a,b,...>   Use only these API names, for sync and serve (for example fabricv4,accesstokenv1)
  --config <file>    Scenario configuration for serve (a YAML file)
  --port <number>    Port for serve (default: 4010)
  --host <address>   Address for serve (default: 127.0.0.1)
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
      config: { type: 'string' },
      port: { type: 'string', default: '4010' },
      host: { type: 'string', default: '127.0.0.1' },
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
    if (command === 'serve') {
      const only = values.only?.split(',').filter(Boolean);
      const config = values.config ? await loadConfig(values.config) : undefined;
      const { specs } = await loadSpecStore(values.out === 'specs' && config?.specs ? config.specs : out);
      const selected = only?.length ? specs.filter((s) => only.includes(s.name)) : specs;
      if (only?.length && selected.length !== only.length) {
        const missing = only.filter((n) => !selected.some((s) => s.name === n));
        throw new SpecStoreError(`No spec named: ${missing.join(', ')}`);
      }
      const started = performance.now();
      const gateway = await Gateway.create(selected, (level, message, details) => {
        const line = `${new Date().toISOString()} ${level} ${message}`;
        if (level === 'warn') console.error(details === undefined ? line : `${line} ${JSON.stringify(details)}`);
        else console.log(line);
      }, { ...(config ? { config } : {}), ...(config?.stateful !== undefined ? { stateful: config.stateful } : {}) });
      const server = createHttpServer(gateway);
      const port = Number(values.port);
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, values.host as string, resolve);
      });
      console.log(
        `Loaded ${selected.length} specs (${gateway.operationCount} operations, ${gateway.resourceKindCount} resource types) in ${Math.round(performance.now() - started)} ms. ` +
          `Listening on http://${values.host}:${port}`,
      );
      await new Promise<void>((resolve) => {
        for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => server.close(() => resolve()));
      });
      return 0;
    }
    if (command === 'check') {
      const { specs } = await loadSpecStore(out);
      console.log(`${specs.length} specs in ${out} match the lock file`);
      return 0;
    }
  } catch (e) {
    if (e instanceof SpecStoreError || e instanceof ScenarioError) {
      console.error(`Error: ${e.message}`);
      return 1;
    }
    throw e;
  }
  console.error(`Unknown command: ${command}\n\n${USAGE}`);
  return 1;
}

process.exitCode = await main(process.argv.slice(2));
