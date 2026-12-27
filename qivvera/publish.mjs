/**
 * Second job: writes what the first job handed over into one check run in this repository, where Qivvera reads it.
 *
 * This job has the only token that can write (checks), so it runs no test, none of the application's code and no installed
 * package. What the first job handed over is untrusted: it is checked for size and shape and passed on as text.
 *
 * The check run's text is JSON: { kind, runId, evidence, sha256 }, with the facts as their exact text, or { kind, runId, problem }.
 * Its conclusion is always "neutral": a failing application commit must not mark a commit of this repository as failed.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { FACTS_KIND, MAX_TEXT, RUN_KIND, clean, factsFile, readProblem, required } from './shared.mjs';

const RETRY_MS = (process.env.QIVVERA_RETRY_MS ?? '2000,5000,10000').split(',').map(Number);

function handedOver(runId) {
  const problem = text => ({ problem: clean(text, 1500).text });
  try {
    const known = readProblem();
    if (known && typeof known.problem === 'string') return problem(known.problem);
    if (!existsSync(factsFile())) return problem(`The test job ended without results (${process.env.QIVVERA_TESTS_RESULT || 'unknown'}).`);
    if (statSync(factsFile()).size > 4 * MAX_TEXT) return problem('The test job handed over more than expected.');
    const evidence = readFileSync(factsFile(), 'utf8'), facts = JSON.parse(evidence);
    if (facts?.kind !== FACTS_KIND || facts.runId !== runId || !Array.isArray(facts.tests)) return problem('The test job handed over something else than its facts.');
    return { evidence, sha256: createHash('sha256').update(evidence).digest('hex'), count: facts.tests.length };
  } catch { return problem('What the test job handed over could not be read.'); }
}

const temporary = (status, text) => status >= 500 || status === 408 || status === 429 || (status === 403 && /rate limit/i.test(text));

/** Sent again after a temporary failure. If the first one did arrive, there are two check runs with exactly the same text. */
async function createCheckRun(body) {
  const url = `${required('GITHUB_API_URL')}/repos/${required('GITHUB_REPOSITORY')}/check-runs`, token = required('GH_TOKEN');
  for (let attempt = 0; ; attempt++) {
    let failure, again = true;
    try {
      const response = await fetch(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20_000), body: JSON.stringify(body), headers: {
        Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': 'application/json' } });
      if (response.ok) return;
      const text = (await response.text()).slice(0, 300);
      failure = `GitHub answered ${response.status}: ${text}`;
      again = temporary(response.status, text);
    } catch (error) { failure = `GitHub could not be reached: ${error.message}`; }
    if (!again || attempt >= RETRY_MS.length) throw new Error(failure);
    console.warn(`${failure} Trying again in ${RETRY_MS[attempt] / 1000} s.`);
    await new Promise(done => setTimeout(done, RETRY_MS[attempt]));
  }
}

const runId = required('QIVVERA_RUN_ID');
let { count, ...content } = handedOver(runId);
let text = JSON.stringify({ kind: RUN_KIND, runId, ...content });
if (text.length > MAX_TEXT) {
  content = { problem: 'The results are too long for GitHub. Run fewer tests at a time.' };
  text = JSON.stringify({ kind: RUN_KIND, runId, ...content });
}
const summary = content.problem ?? `Facts about ${count} test results, for Qivvera to read. This is not a verdict.`;
await createCheckRun({
  name: `qivvera-verification ${runId}`, head_sha: required('GITHUB_SHA'), status: 'completed', conclusion: 'neutral',
  completed_at: new Date().toISOString(), output: { title: content.problem ? 'No evidence' : 'Test facts', summary, text },
});
console.log(summary);
