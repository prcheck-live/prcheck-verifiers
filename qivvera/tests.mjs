/**
 * Runs the tests one Qivvera plan names, and only those.
 *
 *   node qivvera/tests.mjs inputs             check what Qivvera sent
 *   node qivvera/tests.mjs check              list the asked tests without running them, and compare
 *   node qivvera/tests.mjs run                run them one at a time; facts-reporter.mjs writes the facts
 *   node qivvera/tests.mjs problem <message>  record why there is no evidence, unless a step already did
 *
 * Playwright reads file names on its command line as patterns, so a name could pick another file. That is why the list is
 * compared before anything runs. Paths and lines come from the environment and reach Playwright as arguments, never through a
 * shell. Any refusal is written to problem.json, which the second job publishes.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { clean, factsFile, outDir, required, writeProblem } from './shared.mjs';

const MAX_TESTS = 50;
/** Ends the tests while there is still time to write down what ran before (the job itself stops at 22 minutes). */
const ALL_TESTS_MS = 12 * 60_000;

class Refused extends Error {}
const refuse = message => { throw new Refused(message); };
const placeOf = t => `${t.path}:${t.line}`;

function askedTests() {
  let tests;
  try { tests = JSON.parse(required('QIVVERA_TESTS')); } catch { refuse('The list of tests could not be read.'); }
  if (!Array.isArray(tests) || !tests.length || tests.length > MAX_TESTS) refuse(`Between 1 and ${MAX_TESTS} tests can be run.`);
  for (const t of tests) {
    const path = typeof t?.path === 'string' && t.path.length <= 500 && !/[\u0000-\u001f\\]/.test(t.path) ? t.path : '';
    if (!path || path.startsWith('/') || path.split('/').some(part => ['', '.', '..'].includes(part))) refuse('A test has an invalid file name.');
    if (!Number.isSafeInteger(t.line) || t.line < 1) refuse('A test has an invalid line number.');
  }
  if (new Set(tests.map(placeOf)).size !== tests.length) refuse('A test is in the list twice.');
  return tests;
}

function inputs() {
  if (!/^[0-9a-f]{40}$/.test(required('QIVVERA_APP_SHA'))) refuse('The application commit must be a full 40-character commit.');
  if (!/^[A-Za-z0-9-]{8,64}$/.test(required('QIVVERA_RUN_ID'))) refuse('The run id must be 8 to 64 letters, digits or dashes.');
  if (required('GITHUB_SHA') !== required('QIVVERA_AUTOMATION_SHA')) {
    refuse('The automation repository has a newer commit than the plan. Check coverage again and make a new plan.');
  }
  askedTests();
}

function playwright(tests, options, env = {}) {
  const cli = createRequire(join(process.cwd(), 'package.json')).resolve('@playwright/test/cli');
  const escaped = file => file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return [[cli, 'test', ...tests.map(t => `^${escaped(resolve(t.path))}$:${t.line}`), ...options], { env: { ...process.env, ...env } }];
}

function check() {
  const tests = askedTests(), listFile = resolve(outDir(), 'list.json');
  rmSync(listFile, { force: true });
  const [args, options] = playwright(tests, ['--list', '--reporter=json'], { PLAYWRIGHT_JSON_OUTPUT_FILE: listFile });
  const done = spawnSync(process.execPath, args, { ...options, encoding: 'utf8', timeout: 120_000, maxBuffer: 20 * 1024 * 1024 });
  const list = existsSync(listFile) ? JSON.parse(readFileSync(listFile, 'utf8')) : null;
  const said = list?.errors?.[0]?.message ?? (done.stderr || done.stdout || 'Playwright gave no reason.');
  // Finding nothing at all is an error to Playwright; here it is an empty list, and the comparison below names the tests.
  const nothing = list?.errors?.length === 1 && /No tests found/.test(said);
  if (!list || (!nothing && (done.status !== 0 || list.errors.length))) refuse(`The tests could not be loaded. Playwright says: ${clean(said, 1000).text}`);

  const specs = suite => [...(suite.specs ?? []), ...(suite.suites ?? []).flatMap(specs)];
  const listed = new Set(list.suites.flatMap(specs)
    .map(spec => placeOf({ path: relative(process.cwd(), resolve(list.config.rootDir, spec.file)).split(sep).join('/'), line: spec.line })));
  const asked = new Set(tests.map(placeOf));
  const missing = [...asked].filter(p => !listed.has(p)), extra = [...listed].filter(p => !asked.has(p));
  if (missing.length) refuse(`Playwright finds no test at ${missing.slice(0, 5).join(', ')}. No test was run.`);
  if (extra.length) refuse(`Playwright would also run tests that were not asked for: ${extra.slice(0, 5).join(', ')}. No test was run.`);
  console.log(`${asked.size} tests found, as asked.`);
}

function run() {
  const reporter = join(fileURLToPath(new URL('.', import.meta.url)), 'facts-reporter.mjs');
  rmSync(factsFile(), { force: true });
  const [args, options] = playwright(askedTests(),
    ['--workers=1', '--retries=0', '--max-failures=0', `--global-timeout=${process.env.QIVVERA_ALL_TESTS_MS ?? ALL_TESTS_MS}`, `--output=${join(outDir(), 'playwright')}`, `--reporter=list,${reporter}`]);
  // A failing test is a fact, not a failed step: only missing facts are a problem.
  spawnSync(process.execPath, args, { ...options, stdio: 'inherit' });
  if (!existsSync(factsFile())) refuse('Playwright stopped before it could report anything.');
  const facts = JSON.parse(readFileSync(factsFile(), 'utf8'));
  if (!facts.tests.length) refuse(`No test ran. ${facts.errors[0] ? `Playwright says: ${facts.errors[0]}` : ''}`.trim());
}

const [command, ...words] = process.argv.slice(2);
try {
  if (command === 'problem') writeProblem(words.join(' '));
  else if (command === 'inputs') inputs();
  else if (command === 'check') check();
  else if (command === 'run') run();
  else throw new Error('usage: inputs | check | run | problem <message>');
} catch (error) {
  writeProblem(error instanceof Refused ? error.message : `The run could not continue: ${error.message}`);
  console.error(error.message);
  process.exitCode = 1;
}
