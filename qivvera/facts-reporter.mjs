/**
 * Playwright reporter for Qivvera's verification runs. It writes plain facts and decides nothing: what a failure means is
 * decided by Qivvera, where the rule can be read and tested.
 *
 * For each time a test ran: where it is, Playwright's status, and every error that ended it, with the innermost step that
 * raised it and the steps around that one. An error that a test caught or retried is not in Playwright's list of errors, so it
 * is not here either.
 */
import { execFileSync } from 'node:child_process';
import { relative, sep } from 'node:path';
import { FACTS_KIND, MAX_TEXT, clean, factsFile, required, writeOut } from './shared.mjs';

/** A message is cut at the first length with which the whole record fits into a check run. */
const MESSAGE_LENGTHS = [800, 300, 100];
const MAX_ERRORS = 10;
/** Room for the publisher's own fields around the facts. */
const ENVELOPE = 1000;

const repositoryPath = file => relative(process.cwd(), file).split(sep).join('/');
const asStep = step => ({ category: step.category, title: clean(step.title, 150).text });

/** The innermost step that raised this error, last one first, with the steps around it from the outside in. */
function raisedBy(steps, error, around = []) {
  for (const step of [...steps].reverse()) {
    const inner = raisedBy(step.steps, error, [...around, step]);
    if (inner) return inner;
    if (step.error && step.error.message === error.message && step.error.stack === error.stack) return { step, around };
  }
  return null;
}

/** The version the application reports about itself; null when it does not answer. */
async function appVersion() {
  try {
    const response = await fetch(required('QIVVERA_VERSION_URL'), { redirect: 'error', signal: AbortSignal.timeout(5000) });
    return response.ok ? (await response.text()).slice(0, 10_000) : null;
  } catch { return null; }
}

export default class FactsReporter {
  tests = [];
  errors = [];
  startedAt = new Date().toISOString();

  /** Playwright does not wait for this, so the answer is awaited at the end. */
  onBegin() {
    this.versionAtStart = appVersion();
  }

  /** Errors outside any test: a file that does not load, the set-up of the whole run, the overall time limit. */
  onError(error) {
    this.errors.push(error.message ?? String(error.value ?? 'Unknown error'));
  }

  onTestEnd(test, result) {
    this.tests.push({
      path: repositoryPath(test.location.file), line: test.location.line, title: clean(test.title, 500).text,
      project: clean(test.parent.project()?.name ?? '', 100).text, attempt: result.retry + 1,
      status: result.status, expectedStatus: test.expectedStatus, durationMs: Math.round(result.duration),
      note: clean(result.annotations.find(a => a.type === 'skip' || a.type === 'fixme')?.description ?? '', 300).text,
      errors: result.errors.slice(0, MAX_ERRORS).map(error => {
        const found = raisedBy(result.steps, error);
        const message = error.message ?? String(error.value ?? '');
        return {
          message, line: error.location?.line ?? null, path: error.location ? repositoryPath(error.location.file) : null,
          raisedBy: found ? asStep(found.step) : null, within: found ? found.around.map(asStep) : [],
          // A check still waiting when the test's own time ran out says so only in its message, so it is read before the cut.
          testTimeout: /Test timeout of \d+ms exceeded/.test(message),
        };
      }),
      moreErrors: Math.max(0, result.errors.length - MAX_ERRORS),
    });
  }

  async onEnd(result) {
    const start = await this.versionAtStart, end = await appVersion();
    const record = length => ({
      kind: FACTS_KIND, runId: required('QIVVERA_RUN_ID'), appCommit: required('QIVVERA_APP_SHA'),
      automationCommit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      startedAt: this.startedAt, finishedAt: new Date().toISOString(), status: result.status,
      appVersion: { start: start && clean(start, 300).text, end: end && clean(end, 300).text, same: start !== null && start === end },
      errors: this.errors.slice(0, MAX_ERRORS).map(message => clean(message, length).text),
      tests: this.tests.map(test => ({ ...test, errors: test.errors.map(error => {
        const { text, cut } = clean(error.message, length);
        return { ...error, message: text, cut };
      }) })),
    });
    const fits = facts => JSON.stringify(JSON.stringify(facts)).length <= MAX_TEXT - ENVELOPE;
    const length = MESSAGE_LENGTHS.find(n => fits(record(n))) ?? MESSAGE_LENGTHS.at(-1);
    writeOut(factsFile(), record(length));
  }

  printsToStdio() { return false; }
}
