/** What the Qivvera scripts in this folder share. Plain Node, no packages: publish.mjs runs next to a token that can write. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const FACTS_KIND = 'qivvera.verification-evidence/1';
export const RUN_KIND = 'qivvera.verification-run/1';
/** GitHub limits a check run's text to 65,535 characters. The facts are text inside JSON there, so they are measured that way. */
export const MAX_TEXT = 65_000;

const ACCOUNT = /\b\d{9,18}\b/g;
const COLOUR = /\u001b\[[0-9;]*m/g;

/** Free text for the record: no colour codes, no full account numbers (masked before it is cut), at most `max` characters. */
export function clean(value, max) {
  const text = String(value ?? '').replace(COLOUR, '').replace(ACCOUNT, n => `**** ${n.slice(-4)}`);
  return { text: text.slice(0, max), cut: text.length > max };
}

export function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

export const outDir = () => required('QIVVERA_OUT');
export const factsFile = () => join(outDir(), 'facts.json');
const problemFile = () => join(outDir(), 'problem.json');

export function writeOut(file, value) {
  mkdirSync(outDir(), { recursive: true });
  writeFileSync(file, JSON.stringify(value));
}

/** Why no evidence exists. The first reason is kept: a later step only sees that an earlier one failed. */
export function writeProblem(message) {
  if (!existsSync(problemFile())) writeOut(problemFile(), { runId: process.env.QIVVERA_RUN_ID ?? '', problem: clean(message, 1500).text });
}

export const readProblem = () => (existsSync(problemFile()) ? JSON.parse(readFileSync(problemFile(), 'utf8')) : null);
