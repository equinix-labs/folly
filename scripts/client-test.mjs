#!/usr/bin/env node
// Runs a client test against Folly: starts `folly serve` with the scenarios of each case of the
// client test, runs the client test, and stops Folly.
//
//   node scripts/client-test.mjs terraform-provider [--case <name>]
//
// Go modules come from the GOPROXY of the environment.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const name = process.argv[2];
const dir = join(root, 'client-tests', name ?? '');
if (!name || !existsSync(join(dir, 'folly.yaml'))) {
  console.error('Usage: node scripts/client-test.mjs <name>   (a directory in client-tests/ with a folly.yaml)');
  process.exit(2);
}
if (!existsSync(join(root, 'specs', 'folly-specs.lock.json'))) {
  console.error('There are no specs. Run "folly sync" first (npm run folly -- sync).');
  process.exit(2);
}

function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolvePort(port));
    });
  });
}

function run(command, args, options) {
  const result = spawnSync(command, args, { stdio: 'inherit', ...options });
  if (result.status !== 0) process.exit(result.status ?? 1);
}

// 1. Get the source of the client that the test runs, at the pinned version.
if (name === 'terraform-provider') {
  const ref = readFileSync(join(dir, 'PROVIDER_REF'), 'utf8').trim();
  if (!existsSync(join(dir, 'provider-src'))) {
    run('git', ['clone', '--depth', '1', '--branch', ref, 'https://github.com/equinix/terraform-provider-equinix.git', 'provider-src'], { cwd: dir });
  }
}

// 2. Run the client test once for each Folly configuration in the directory:
//    folly.yaml is the case "success", and folly.<case>.yaml is the case "<case>".
//    A fresh Folly process starts for each case, because a scenario keeps its state.
//    "--case <name>" runs one case.
const only = process.argv.includes('--case') ? process.argv[process.argv.indexOf('--case') + 1] : undefined;
const cases = readdirSync(dir)
  .map((f) => /^folly(?:\.([a-z0-9-]+))?\.yaml$/.exec(f))
  .filter(Boolean)
  .map((m) => ({ name: m[1] ?? 'success', file: m[0] }))
  .filter((c) => !only || c.name === only);
if (cases.length === 0) {
  console.error(only ? `There is no case "${only}" in ${dir}` : `There is no folly*.yaml in ${dir}`);
  process.exit(2);
}

async function runCase({ name: caseName, file }) {
  console.log(`\n=== case: ${caseName} (${file})`);
  const port = await freePort();
  const folly = spawn(process.execPath, [join(root, 'dist', 'cli.js'), 'serve', '--config', join(dir, file), '--port', String(port)], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  folly.stdout.on('data', (c) => (log += c));
  folly.stderr.on('data', (c) => (log += c));
  let exited = false;
  folly.on('exit', () => (exited = true));

  const ready = await new Promise((done) => {
    const timer = setInterval(() => {
      if (log.includes('Listening')) (clearInterval(timer), done(true));
      else if (exited) (clearInterval(timer), done(false));
    }, 100);
  });
  if (!ready) {
    console.error(`Folly did not start:\n${log}`);
    return 1;
  }

  const test = spawn('go', ['test', '-v', '-count=1', '-timeout', '20m', './...'], {
    cwd: dir,
    stdio: 'inherit',
    env: { ...process.env, FOLLY_URL: `http://127.0.0.1:${port}`, FOLLY_CASE: caseName },
  });
  const code = await new Promise((done) => test.on('exit', (c) => done(c ?? 1)));
  folly.kill('SIGTERM');
  if (code !== 0) console.error(`\n--- Folly log (case ${caseName}) ---\n${log}`);
  return code;
}

let failed = 0;
for (const c of cases) if ((await runCase(c)) !== 0) failed++;
process.exit(failed ? 1 : 0);
