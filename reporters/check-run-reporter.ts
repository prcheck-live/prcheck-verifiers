/**
 * Live progress and the final result of a Qivvera PR assessment, written into ONE GitHub check run
 * in this repository. Qivvera reads that check run through the GitHub API: it shows the progress
 * while the run is going and stores the evidence when it is done.
 *
 * Used two ways by .github/workflows/qivvera-pr-assessment.yml:
 *   - as a Playwright reporter next to evidence-reporter.ts: one update per finished check;
 *   - as a command:  tsx reporters/check-run-reporter.ts open
 *                    tsx reporters/check-run-reporter.ts stage <stage> <message>
 *                    tsx reporters/check-run-reporter.ts finish <evidence-dir> <team-results.json>
 *                    tsx reporters/check-run-reporter.ts fail <message>
 *
 * The check run's output.text is one JSON document, kind "qivvera.pr-assessment/v1":
 *   { kind, correlationId, appSha, stage, message, checksTotal, checks: [{check, outcome, durationMs}],
 *     teamTests: {total, passed, failed, flaky, skipped} | null, evidence?: string, evidenceSha256?: string }
 * The evidence is embedded as the exact text of evidence.json, so Qivvera can check its SHA-256 itself.
 *
 * Needs GH_TOKEN (the job's token, `checks: write`) plus GITHUB_API_URL, GITHUB_REPOSITORY and
 * GITHUB_SHA (set by GitHub Actions). Outside that workflow (no QIVVERA_CHECK_RUN_ID) the reporter does
 * nothing, so a local `npm run verify` behaves exactly as before.
 *
 * stage, finish and fail try a check-run update up to 4 times (after 2, 5 and 10 s) when GitHub has a
 * temporary failure. open is sent once: repeating it could create a second check run.
 * Tests: npm run test:reporters
 */
import type { FullConfig, Reporter, Suite, TestCase, TestResult } from '@playwright/test/reporter';
import { createHash } from 'crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';

type Stage = 'preparing' | 'starting-app' | 'running-checks' | 'running-team-tests' | 'done' | 'failed';
const STAGES: readonly Stage[] = ['preparing', 'starting-app', 'running-checks', 'running-team-tests', 'done', 'failed'];

interface CheckProgress { check: string; outcome: string; durationMs: number }
interface TeamTests { total: number; passed: number; failed: number; flaky: number; skipped: number }
interface Progress {
  kind: 'qivvera.pr-assessment/v1';
  correlationId: string;
  appSha: string;
  stage: Stage;
  message: string;
  checksTotal: number | null;
  checks: CheckProgress[];
  teamTests: TeamTests | null;
  evidence?: string;
  evidenceSha256?: string;
}

/** GitHub limits output.text to 65,535 characters; evidence is about 10 KB. */
const MAX_TEXT = 65_000;

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

const stateFile = () => process.env.QIVVERA_STATE_FILE ?? 'qivvera-progress.json';

function load(): Progress {
  if (existsSync(stateFile())) return JSON.parse(readFileSync(stateFile(), 'utf8')) as Progress;
  return {
    kind: 'qivvera.pr-assessment/v1', correlationId: required('QIVVERA_CORRELATION_ID'), appSha: required('APP_SHA'),
    stage: 'preparing', message: 'Preparing the test machine', checksTotal: null, checks: [], teamTests: null,
  };
}

/**
 * Waits before each new attempt at a check-run update from a workflow step (stage, finish, fail).
 * GitHub sometimes answers 5xx or drops a connection for a few seconds; one such answer used to end
 * a finished assessment as "No result". A PATCH replaces the whole output, so sending it again is safe.
 */
const RETRY_DELAYS_MS: readonly number[] = (process.env.QIVVERA_GITHUB_RETRY_DELAYS_MS ?? '2000,5000,10000')
  .split(',').map(Number).filter((ms) => Number.isFinite(ms) && ms >= 0);

class GitHubAnswer extends Error {
  constructor(message: string, readonly temporary: boolean) {
    super(message);
  }
}

/** Server trouble, timeouts and rate limits pass; anything else (401, 404, 422…) would fail again. */
function temporary(status: number, text: string): boolean {
  return status >= 500 || status === 408 || status === 429 || (status === 403 && /rate limit/i.test(text));
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Sends one request; with retry delays, tries again after a temporary failure or a dropped connection. */
async function github(method: 'POST' | 'PATCH', path: string, body: unknown, retryDelays: readonly number[] = []): Promise<{ id: number }> {
  const url = `${required('GITHUB_API_URL')}/repos/${required('GITHUB_REPOSITORY')}${path}`;
  const token = required('GH_TOKEN');
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch(url, {
        method, redirect: 'error', body: JSON.stringify(body),
        headers: {
          Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': 'application/json',
        },
      });
      if (!response.ok) {
        // The response body never contains the token; it is safe to show in the workflow log.
        const text = (await response.text()).slice(0, 300);
        throw new GitHubAnswer(`GitHub ${method} ${path} answered ${response.status}: ${text}`, temporary(response.status, text));
      }
      return (await response.json()) as { id: number };
    } catch (error) {
      // A thrown fetch (connection dropped, DNS, reset) is temporary too.
      const again = !(error instanceof GitHubAnswer) || error.temporary;
      if (!again || attempt >= retryDelays.length) throw error;
      console.warn(`${(error as Error).message} — trying again in ${retryDelays[attempt] / 1000} s (attempt ${attempt + 2} of ${retryDelays.length + 1})`);
      await sleep(retryDelays[attempt]);
    }
  }
}

function output(p: Progress) {
  const text = JSON.stringify(p);
  if (text.length > MAX_TEXT) throw new Error(`Check run text is ${text.length} characters, over GitHub's limit`);
  const done = p.checks.length, total = p.checksTotal ?? '?';
  return { title: `Qivvera checks ${done}/${total} · ${p.stage}`, summary: p.message, text };
}

/**
 * Saves the state for the next command, then replaces the check run's output with it.
 * Workflow steps (stage, finish, fail) try again after a temporary GitHub failure; the per-check
 * progress updates from Playwright do not, because a missed one is harmless and must not hold up the checks.
 */
async function publish(p: Progress, completion?: { conclusion: 'success' | 'failure' }, retryDelays: readonly number[] = RETRY_DELAYS_MS) {
  writeFileSync(stateFile(), JSON.stringify(p));
  await github('PATCH', `/check-runs/${required('QIVVERA_CHECK_RUN_ID')}`, {
    output: output(p),
    ...(completion ? { status: 'completed', conclusion: completion.conclusion, completed_at: new Date().toISOString() } : { status: 'in_progress' }),
  }, retryDelays);
}

/** Totals from Playwright's JSON report of the team's own tests; null if they could not run. */
function teamTotals(file: string): TeamTests | null {
  try {
    const { stats } = JSON.parse(readFileSync(file, 'utf8')) as { stats: { expected: number; unexpected: number; flaky: number; skipped: number } };
    const counts = [stats.expected, stats.unexpected, stats.flaky, stats.skipped];
    if (!counts.every((n) => Number.isSafeInteger(n) && n >= 0)) return null;
    return { total: counts.reduce((a, b) => a + b, 0), passed: stats.expected, failed: stats.unexpected, flaky: stats.flaky, skipped: stats.skipped };
  } catch {
    return null;
  }
}

async function command(args: string[]) {
  const [name, ...rest] = args;
  if (name === 'open') {
    const p = load();
    writeFileSync(stateFile(), JSON.stringify(p));
    const { id } = await github('POST', '/check-runs', {
      name: `qivvera-evidence ${p.correlationId}`, head_sha: required('GITHUB_SHA'),
      status: 'in_progress', started_at: new Date().toISOString(), output: output(p),
    });
    if (process.env.GITHUB_ENV) appendFileSync(process.env.GITHUB_ENV, `QIVVERA_CHECK_RUN_ID=${id}\n`);
    console.log(`Qivvera check run ${id} opened for ${p.correlationId}`);
  } else if (name === 'stage') {
    const [stage, message] = rest;
    if (!STAGES.includes(stage as Stage) || !message) throw new Error('usage: stage <stage> <message>');
    await publish({ ...load(), stage: stage as Stage, message });
  } else if (name === 'finish') {
    const [evidenceDir, teamFile] = rest;
    if (!evidenceDir || !teamFile) throw new Error('usage: finish <evidence-dir> <team-results.json>');
    const evidence = readFileSync(join(evidenceDir, 'evidence.json'), 'utf8');
    const evidenceSha256 = createHash('sha256').update(evidence).digest('hex');
    const written = readFileSync(join(evidenceDir, 'evidence.sha256'), 'utf8').split(/\s+/)[0];
    if (written !== evidenceSha256) throw new Error('evidence.json does not match evidence.sha256');
    const teamTests = teamTotals(teamFile);
    const message = teamTests ? 'Assessment complete' : "Assessment complete; the team's own tests could not run";
    await publish({ ...load(), stage: 'done', message, teamTests, evidence, evidenceSha256 }, { conclusion: 'success' });
  } else if (name === 'fail') {
    await publish({ ...load(), stage: 'failed', message: rest.join(' ') || 'The assessment could not complete' }, { conclusion: 'failure' });
  } else {
    throw new Error('usage: open | stage <stage> <message> | finish <evidence-dir> <team-results.json> | fail <message>');
  }
}

/** Playwright side: one check-run update per finished check, sent in order. */
export default class CheckRunReporter implements Reporter {
  private readonly enabled = !!process.env.QIVVERA_CHECK_RUN_ID;
  private queue: Promise<void> = Promise.resolve();
  private progress: Progress | null = null;

  private send() {
    const snapshot = structuredClone(this.progress!);
    this.queue = this.queue
      .then(() => publish(snapshot, undefined, []))
      .catch((error: Error) => console.warn(`Qivvera progress update failed: ${error.message}`));
  }

  onBegin(_config: FullConfig, suite: Suite) {
    if (!this.enabled) return;
    this.progress = { ...load(), stage: 'running-checks', message: "Running Qivvera's checks", checksTotal: suite.allTests().length, checks: [] };
    this.send();
  }

  onTestEnd(test: TestCase, result: TestResult) {
    if (!this.enabled || !this.progress) return;
    this.progress.checks.push({ check: test.title, outcome: result.status, durationMs: result.duration });
    this.send();
  }

  async onEnd() {
    await this.queue;
  }

  printsToStdio() {
    return false;
  }
}

if (require.main === module) {
  command(process.argv.slice(2)).catch((error: Error) => {
    console.error(error.message);
    process.exit(1);
  });
}
