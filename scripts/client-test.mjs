#!/usr/bin/env node
// Runs a client test against Folly: starts `folly serve` with the scenarios of each case of the
// client test, runs the client test, and stops Folly.
//
//   node scripts/client-test.mjs terraform-provider [--case <name>]
//   node scripts/client-test.mjs terraform-provider --acceptance [--case <name>]
//
// With --acceptance, the script runs the upstream acceptance tests of the Terraform provider
// (client-tests/terraform-provider/acceptance-tests.txt) against Folly, the way the provider's CI runs
// them: TF_ACC=1 and go test, with the endpoint and the credentials in the environment. Folly runs the
// scenarios of each case in acceptance-cases.json. A case that expects a failure passes when the test
// fails with the error that the scenario sends. The test framework downloads the Terraform CLI on its first run.
//
// Go modules come from the GOPROXY of the environment.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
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

const acceptance = process.argv.includes('--acceptance');

// 1. Get the source of the client that the test runs, at the pinned version.
//    The acceptance tests use their own clone, because the clone gets a newer hc-install (see below).
const sourceDir = acceptance ? 'provider-acceptance-src' : 'provider-src';
if (name === 'terraform-provider') {
  const ref = readFileSync(join(dir, 'PROVIDER_REF'), 'utf8').trim();
  if (!existsSync(join(dir, sourceDir))) {
    run('git', ['clone', '--depth', '1', '--branch', ref, 'https://github.com/equinix/terraform-provider-equinix.git', sourceDir], { cwd: dir });
    if (acceptance) {
      // The provider pins an old hc-install. Its signing key for the Terraform download has expired, and the
      // test framework cannot install the Terraform CLI. A newer hc-install has the current key.
      const hcInstall = readFileSync(join(dir, 'HC_INSTALL_REF'), 'utf8').trim();
      run('go', ['get', `github.com/hashicorp/hc-install@${hcInstall}`], { cwd: join(dir, sourceDir) });
    }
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

// Folly records each request of a case in recordings/<case>.jsonl. After the case, `folly coverage` reports which steps of the
// Arazzo workflows that the scenarios implement the case covered. A case whose scenarios implement no workflow prints nothing.
const recordings = join(dir, 'recordings');
mkdirSync(recordings, { recursive: true });

async function startFolly(args, recordName) {
  const port = await freePort();
  const record = join(recordings, `${recordName}.jsonl`);
  const folly = spawn(process.execPath, [join(root, 'dist', 'cli.js'), 'serve', ...args, '--record', record, '--port', String(port)], { stdio: ['ignore', 'pipe', 'pipe'] });
  const state = { log: '', exited: false };
  folly.stdout.on('data', (c) => (state.log += c));
  folly.stderr.on('data', (c) => (state.log += c));
  folly.on('exit', () => (state.exited = true));
  const ready = await new Promise((done) => {
    const timer = setInterval(() => {
      if (state.log.includes('Listening')) (clearInterval(timer), done(true));
      else if (state.exited) (clearInterval(timer), done(false));
    }, 100);
  });
  return { ready, port, folly, state, record };
}

function reportCoverage(caseName, configFile, record) {
  const result = spawnSync(process.execPath, [join(root, 'dist', 'cli.js'), 'coverage', '--config', configFile, '--recording', record, '--flows', join(root, 'flows')], { encoding: 'utf8' });
  if (result.status !== 0) console.error(`\n--- coverage (case ${caseName}) failed ---\n${result.stderr}`);
  else if (result.stdout.trim()) console.log(`\n--- Arazzo coverage (case ${caseName}) ---\n${result.stdout.trim()}${result.stderr.trim() ? `\n${result.stderr.trim()}` : ''}`);
}

async function runAcceptance() {
  const tests = readFileSync(join(dir, 'acceptance-tests.txt'), 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
  const all = JSON.parse(readFileSync(join(dir, 'acceptance-cases.json'), 'utf8'));
  const names = Object.keys(all).filter((n) => !only || n === only);
  if (names.length === 0) {
    console.error(`There is no acceptance case "${only}" in ${dir}`);
    return 1;
  }

  let failed = 0;
  for (const caseName of names) {
    const c = all[caseName];
    console.log(`\n=== acceptance case: ${caseName} (${c.config}, expect ${c.expect}) tests: ${tests.join(', ')}`);
    const { ready, port, folly, state, record } = await startFolly(['--config', join(dir, c.config)], `acceptance.${caseName}`);
    if (!ready) {
      console.error(`Folly did not start:\n${state.log}`);
      failed++;
      continue;
    }
    const test = spawn('go', ['test', './equinix', '-run', `^(${tests.join('|')})$`, '-v', '-count=1', '-timeout', '30m'], {
      cwd: join(dir, sourceDir),
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        TF_ACC: '1',
        TF_SCHEMA_PANIC_ON_ERROR: '1',
        EQUINIX_API_ENDPOINT: `http://127.0.0.1:${port}`,
        EQUINIX_API_CLIENTID: 'folly-client',
        EQUINIX_API_CLIENTSECRET: 'folly-secret',
      },
    });
    let output = '';
    for (const [stream, sink] of [[test.stdout, process.stdout], [test.stderr, process.stderr]]) {
      stream.on('data', (chunk) => {
        output += chunk;
        sink.write(chunk);
      });
    }
    const code = await new Promise((done) => test.on('exit', (x) => done(x ?? 1)));
    folly.kill('SIGTERM');
    reportCoverage(`acceptance ${caseName}`, join(dir, c.config), record);

    // The steps that the scenarios answered, in order. A step that keeps waiting shows how a loop ran.
    const trace = state.log
      .split('\n')
      .filter((l) => / scenario /.test(l) && /info/.test(l))
      .map((l) => l.replace(/^\S+ info /, ''));
    console.log(`\n--- scenario trace (case ${caseName}, ${trace.length} answers) ---\n${trace.join('\n')}`);

    // A "fail" case passes when the test fails and its output has the error that Folly sent.
    const ok = c.expect === 'pass' ? code === 0 : code !== 0 && output.includes(c.message);
    console.log(`\n=> acceptance case ${caseName}: ${ok ? 'OK' : 'NOT OK'}${c.expect === 'fail' ? ` (the test ${code !== 0 ? 'failed' : 'did not fail'}, and the output ${output.includes(c.message) ? 'has' : 'does not have'} "${c.message}")` : ''}`);
    if (!ok) {
      failed++;
      console.error(`\n--- Folly log (case ${caseName}) ---\n${state.log}`);
    }
  }
  return failed ? 1 : 0;
}

async function runCase({ name: caseName, file }) {
  console.log(`\n=== case: ${caseName} (${file})`);
  const { ready, port, folly, state, record } = await startFolly(['--config', join(dir, file)], caseName);
  if (!ready) {
    console.error(`Folly did not start:\n${state.log}`);
    return 1;
  }
  const test = spawn('go', ['test', '-v', '-count=1', '-timeout', '20m', './...'], {
    cwd: dir,
    stdio: 'inherit',
    env: { ...process.env, FOLLY_URL: `http://127.0.0.1:${port}`, FOLLY_CASE: caseName },
  });
  const code = await new Promise((done) => test.on('exit', (c) => done(c ?? 1)));
  folly.kill('SIGTERM');
  reportCoverage(caseName, join(dir, file), record);
  if (code !== 0) console.error(`\n--- Folly log (case ${caseName}) ---\n${state.log}`);
  return code;
}

if (acceptance) process.exit(await runAcceptance());

let failed = 0;
for (const c of cases) if ((await runCase(c)) !== 0) failed++;
process.exit(failed ? 1 : 0);
