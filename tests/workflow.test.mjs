import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const workflow = readFileSync(new URL('../.github/workflows/refresh.yml', import.meta.url), 'utf8');
const report = workflow.slice(workflow.indexOf('\n  report:\n'));
const condition = report.match(/\n    if: >-\n([\s\S]*?)\n    \S/)[1];
const script = report.match(/\n        run: \|\n([\s\S]*)$/)[1].replace(/^ {10}/gm, '');
const reports = (gate, refresh, pr = '') => Boolean(new Function('needs', 'always', `return ${condition}`)(
  { gate: { result: gate }, refresh: { result: refresh, outputs: { pr } } }, () => true));

test('every outside action is pinned to a full commit id with its version', () => {
  const uses = workflow.match(/uses: .*/g);
  assert.ok(uses.length);
  for (const line of uses) assert.match(line, /@[0-9a-f]{40} # v\d+\.\d+\.\d+$/);
});

test('the report job runs after any failed refresh, with or without a pull request', () => {
  assert.equal(reports('success', 'failure', ''), true);
  assert.equal(reports('success', 'failure', '16'), true, 'a recipe outage opens a draft PR and still needs an issue');
  assert.equal(reports('failure', 'skipped'), true);
  assert.equal(reports('success', 'skipped'), false, 'a skipped catch-up day reports nothing');
});

// Runs the real report script against a stand-in gh that keeps issues in a file.
test('repeated failures share one open issue and a good refresh closes it', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'erewhon-report-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const state = join(dir, 'issues.json');
  writeFileSync(state, JSON.stringify([{ number: 1, title: 'Smoothie refresh failed on my fork', open: true, comments: [] }]));
  writeFileSync(join(dir, 'gh'), `#!${process.execPath}
const fs = require('node:fs'), { execFileSync } = require('node:child_process');
const [, verb, ...args] = process.argv.slice(2), issues = JSON.parse(fs.readFileSync('${state}'));
const opt = (name) => args[args.indexOf(name) + 1];
const found = issues.find((i) => i.number === Number(args[0]));
if (verb === 'list') process.stdout.write(execFileSync('jq', ['-r', opt('--jq')], { input: JSON.stringify(issues.filter((i) => i.open)) }));
else if (verb === 'create') issues.push({ number: issues.length + 1, title: opt('--title'), body: opt('--body'), open: true, comments: [] });
else if (verb === 'comment') found.comments.push(opt('--body'));
else if (verb === 'close') found.open = false;
else process.exit(1);
fs.writeFileSync('${state}', JSON.stringify(issues));
`, { mode: 0o755 });
  const run = (refresh, pr) => {
    execFileSync('bash', ['-e', '-c', script], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, REFRESH: refresh, PR: pr, EVENT: 'schedule', OWNER: 'owner', RUN_URL: 'https://example.test/run' } });
    return JSON.parse(readFileSync(state, 'utf8')).slice(1);
  };
  assert.match(run('failure', '16')[0].body, /#16/);
  run('failure', '16');
  const twice = run('failure', '');
  assert.equal(twice.length, 1, 'later failures comment on the open issue');
  assert.equal(twice[0].comments.length, 2);
  assert.equal(run('success', '16')[0].open, false);
  assert.equal(run('success', '16').length, 1);
  assert.equal(run('failure', '18').length, 2, 'a new failure after a fix opens a fresh issue');
});
