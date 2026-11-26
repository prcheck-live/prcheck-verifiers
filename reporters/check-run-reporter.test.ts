/**
 * Runs the check-run reporter's commands exactly as the workflow does (a separate `tsx` process),
 * against a fake GitHub API on 127.0.0.1. Run with: npm run test:reporters
 *
 * Why: on 2026-11-26 one assessment ended as "No result: failed" because GitHub refused a single
 * check-run update in "Publish the evidence to Qivvera", although every check had finished.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

interface Seen { method: string; url: string; body: Record<string, unknown> }
type Answer = (attempt: number, req: IncomingMessage, res: ServerResponse) => void;

async function fakeGitHub(answer: Answer) {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      seen.push({ method: req.method ?? '', url: req.url ?? '', body: raw ? JSON.parse(raw) : {} });
      answer(seen.length, req, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, seen, close: () => new Promise((resolve) => server.close(resolve)) };
}

function reply(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

/** A finished assessment on disk: evidence.json with its matching evidence.sha256, and the team's results. */
function finishedAssessment() {
  const dir = mkdtempSync(join(tmpdir(), 'qivvera-reporter-'));
  const evidence = JSON.stringify({ checks: [{ check: 'V1', outcome: 'passed' }] });
  writeFileSync(join(dir, 'evidence.json'), evidence);
  writeFileSync(join(dir, 'evidence.sha256'), `${createHash('sha256').update(evidence).digest('hex')}  evidence.json\n`);
  writeFileSync(join(dir, 'team-results.json'), JSON.stringify({ stats: { expected: 25, unexpected: 0, flaky: 0, skipped: 0 } }));
  return dir;
}

function runReporter(apiUrl: string, dir: string, args: string[]) {
  const env = {
    PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '',
    GITHUB_API_URL: apiUrl, GITHUB_REPOSITORY: 'prcheck-live/prcheck-verifiers', GITHUB_SHA: 'b'.repeat(40),
    GH_TOKEN: 'test-token', QIVVERA_CHECK_RUN_ID: '42', QIVVERA_CORRELATION_ID: 'test-correlation',
    APP_SHA: 'a'.repeat(40), QIVVERA_STATE_FILE: join(dir, 'state.json'),
    QIVVERA_GITHUB_RETRY_DELAYS_MS: '5,5,5',
  };
  const child = spawn(join(__dirname, '..', 'node_modules', '.bin', 'tsx'), [join(__dirname, 'check-run-reporter.ts'), ...args], { env });
  let stderr = '';
  child.stderr.on('data', (chunk) => (stderr += chunk));
  return new Promise<{ code: number | null; stderr: string }>((resolve) => child.on('close', (code) => resolve({ code, stderr })));
}

const finish = (dir: string) => ['finish', dir, join(dir, 'team-results.json')];

test('finish tries again when GitHub answers 502 once, and completes the check run', async () => {
  const gh = await fakeGitHub((attempt, _req, res) => (attempt === 1 ? reply(res, 502, { message: 'Bad Gateway' }) : reply(res, 200, { id: 42 })));
  const dir = finishedAssessment();
  const { code, stderr } = await runReporter(gh.url, dir, finish(dir));
  await gh.close();
  assert.equal(code, 0, stderr);
  assert.equal(gh.seen.length, 2);
  assert.ok(gh.seen.every((s) => s.method === 'PATCH' && s.url === '/repos/prcheck-live/prcheck-verifiers/check-runs/42'));
  assert.equal(gh.seen[1].body.status, 'completed');
  assert.equal(gh.seen[1].body.conclusion, 'success');
});

test('finish tries again when GitHub drops the connection', async () => {
  const gh = await fakeGitHub((attempt, req, res) => (attempt === 1 ? req.socket.destroy() : reply(res, 200, { id: 42 })));
  const dir = finishedAssessment();
  const { code, stderr } = await runReporter(gh.url, dir, finish(dir));
  await gh.close();
  assert.equal(code, 0, stderr);
  assert.equal(gh.seen.length, 2);
});

test('a stage update tries again after a 503', async () => {
  const gh = await fakeGitHub((attempt, _req, res) => (attempt === 1 ? reply(res, 503, { message: 'Service Unavailable' }) : reply(res, 200, { id: 42 })));
  const dir = finishedAssessment();
  const { code, stderr } = await runReporter(gh.url, dir, ['stage', 'running-team-tests', "Running the team's tests"]);
  await gh.close();
  assert.equal(code, 0, stderr);
  assert.equal(gh.seen.length, 2);
  assert.equal(gh.seen[1].body.status, 'in_progress');
});

test('finish gives up after 4 attempts and fails the step', async () => {
  const gh = await fakeGitHub((_attempt, _req, res) => reply(res, 503, { message: 'Service Unavailable' }));
  const dir = finishedAssessment();
  const { code } = await runReporter(gh.url, dir, finish(dir));
  await gh.close();
  assert.equal(code, 1);
  assert.equal(gh.seen.length, 4);
});

test('finish does not repeat a request GitHub rejected as invalid (422)', async () => {
  const gh = await fakeGitHub((_attempt, _req, res) => reply(res, 422, { message: 'Validation Failed' }));
  const dir = finishedAssessment();
  const { code, stderr } = await runReporter(gh.url, dir, finish(dir));
  await gh.close();
  assert.equal(code, 1);
  assert.equal(gh.seen.length, 1);
  assert.match(stderr, /answered 422/);
});

test('open is never repeated, because a repeat could create a second check run', async () => {
  const gh = await fakeGitHub((_attempt, _req, res) => reply(res, 502, { message: 'Bad Gateway' }));
  const dir = finishedAssessment();
  const { code } = await runReporter(gh.url, dir, ['open']);
  await gh.close();
  assert.equal(code, 1);
  assert.equal(gh.seen.length, 1);
  assert.equal(gh.seen[0].method, 'POST');
});
