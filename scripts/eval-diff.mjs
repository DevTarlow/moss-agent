#!/usr/bin/env node
// Compare two Moss Agent eval JSON reports (baseline vs candidate).
// Usage: node scripts/eval-diff.mjs <baseline.json> <candidate.json>

import fs from 'node:fs';

const [basePath, candPath] = process.argv.slice(2);
if (!basePath || !candPath) {
  console.error(
    'Usage: node scripts/eval-diff.mjs <baseline.json> <candidate.json>',
  );
  process.exit(2);
}

const base = JSON.parse(fs.readFileSync(basePath, 'utf8'));
const cand = JSON.parse(fs.readFileSync(candPath, 'utf8'));

function aggregate(report) {
  if (Array.isArray(report.aggregates) && report.aggregates.length > 0) {
    return new Map(report.aggregates.map((a) => [a.id, a]));
  }
  const map = new Map();
  for (const job of report.jobs ?? []) {
    const id = job.baseId ?? job.id.replace(/#\d+$/, '');
    const list = map.get(id) ?? [];
    list.push(job);
    map.set(id, list);
  }
  const out = new Map();
  for (const [id, list] of map.entries()) {
    const passed = list.filter((j) => j.passed).length;
    const runs = list.length;
    out.set(id, {
      id,
      runs,
      passed,
      passAtK: passed > 0,
      passPowK: passed === runs,
      meanSteps: list.reduce((s, j) => s + (j.steps ?? 0), 0) / runs,
      meanCalls: list.reduce((s, j) => s + (j.toolCallCount ?? 0), 0) / runs,
      meanDurationMs: list.reduce((s, j) => s + (j.durationMs ?? 0), 0) / runs,
    });
  }
  return out;
}

const baseMap = aggregate(base);
const candMap = aggregate(cand);
const ids = Array.from(new Set([...baseMap.keys(), ...candMap.keys()])).sort();

const label = (r) => {
  const m = r.model ?? 'unknown model';
  const sha = r.metadata?.gitCommit
    ? `${r.metadata.gitCommit}${r.metadata.gitDirty ? '-dirty' : ''}`
    : 'unknown sha';
  return `${m} (${sha}) [${r.passed}/${r.total}]`;
};

console.log(`Baseline : ${label(base)}  ${basePath}`);
console.log(`Candidate: ${label(cand)}  ${candPath}\n`);

let regressions = 0;
let fixes = 0;

console.log(
  `${'Job'.padEnd(26)} ${'Base'.padEnd(9)} ${'Cand'.padEnd(9)} ${'Delta'.padEnd(11)} ${'Steps Δ'.padEnd(10)} ${'Time Δ'.padEnd(10)} Status`,
);
console.log('-'.repeat(88));

for (const id of ids) {
  const b = baseMap.get(id);
  const c = candMap.get(id);
  if (!b) {
    console.log(
      `${id.padEnd(26)} ${'—'.padEnd(9)} ${`${c.passed}/${c.runs}`.padEnd(9)} ${'new'.padEnd(11)} ${'—'.padEnd(10)} ${'—'.padEnd(10)} NEW`,
    );
    continue;
  }
  if (!c) {
    console.log(
      `${id.padEnd(26)} ${`${b.passed}/${b.runs}`.padEnd(9)} ${'—'.padEnd(9)} ${'removed'.padEnd(11)} ${'—'.padEnd(10)} ${'—'.padEnd(10)} REMOVED`,
    );
    continue;
  }
  const bRate = b.passed / b.runs;
  const cRate = c.passed / c.runs;
  const delta = cRate - bRate;
  const stepsDelta = c.meanSteps - b.meanSteps;
  const msDelta = c.meanDurationMs - b.meanDurationMs;
  let status = 'same';
  if (delta < -1e-9) {
    status = 'REGRESSION';
    regressions++;
  } else if (delta > 1e-9) {
    status = 'FIX';
    fixes++;
  }
  const fmtSigned = (n, digits = 1, suffix = '') =>
    `${n >= 0 ? '+' : ''}${n.toFixed(digits)}${suffix}`;

  console.log(
    `${id.padEnd(26)} ${`${b.passed}/${b.runs}`.padEnd(9)} ${`${c.passed}/${c.runs}`.padEnd(9)} ${fmtSigned(delta * 100, 0, '%').padEnd(11)} ${fmtSigned(stepsDelta, 1).padEnd(10)} ${fmtSigned(msDelta, 0, 'ms').padEnd(10)} ${status}`,
  );
}

console.log(`\nSummary: ${fixes} improved, ${regressions} regressed`);
if (regressions > 0) {
  process.exit(1);
}
