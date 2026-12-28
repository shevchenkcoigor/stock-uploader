// `npm audit --audit-level=high` for app/e2e that ignores the domutils advisories listed below, and nothing else.
// Run it in app/e2e. It fails on any other high or critical advisory and when the audit itself gives no result.
//
// Why: the advisories are fixed only in domutils 4, which no released cheerio supports (webdriverio -> cheerio 1.2.0
// -> cheerio-select 2.1.0 and css-select 5 need domutils 3; overriding it breaks cheerio). It is a dependency of the
// window tests only, never part of the app.
//
// Remove when cheerio and cheerio-select releases that use domutils 4 are out and app/e2e has them: delete this file
// and put `run: npm audit --audit-level=high` back in .github/workflows/checks.yml (issue #199).

import { spawnSync } from 'node:child_process';

const PACKAGE = 'domutils';
const IGNORED = new Set([
  'GHSA-42h4-gpjh-8xhf',
  'GHSA-qx47-vpjg-465w',
  'GHSA-f3vc-4w2g-4762',
  'GHSA-5pwf-qwq7-cwxj',
  'GHSA-pvqx-4ghw-x6gp',
  'GHSA-67qx-9g9r-35qr',
]);
// an unknown severity counts as blocking
const HARMLESS = new Set(['info', 'low', 'moderate']);

function fail(message) {
  console.error(`audit failed: ${message}`);
  process.exit(1);
}

// --include=dev: everything here is a dev dependency, so `omit=dev` or NODE_ENV=production would pass an empty report
const audit = spawnSync('npm', ['audit', '--json', '--include=dev'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
// npm exits with 1 both for findings and for errors, so the report is checked as well
if (audit.error || (audit.status !== 0 && audit.status !== 1)) {
  fail(`npm audit did not run: ${audit.error?.message ?? `exit ${audit.status}`}\n${audit.stderr ?? ''}`);
}

let report;
try {
  report = JSON.parse(audit.stdout);
} catch {
  fail(`npm audit printed no JSON:\n${audit.stdout}\n${audit.stderr}`);
}
const { auditReportVersion, vulnerabilities, metadata } = report ?? {};
if (report?.error || auditReportVersion !== 2 || !vulnerabilities || !metadata?.vulnerabilities) {
  fail(`npm audit gave no report:\n${audit.stdout}\n${audit.stderr}`);
}

const blocking = Object.entries(vulnerabilities).filter(([, entry]) => !HARMLESS.has(entry.severity));
const counts = Object.entries(metadata.vulnerabilities).filter(([level]) => level !== 'total' && !HARMLESS.has(level));
if (blocking.length !== counts.reduce((sum, [, count]) => sum + count, 0)) {
  fail('the report does not list every vulnerability it counts');
}

// `via` holds advisories (objects) and names of the vulnerable dependencies (strings); follow the names
function advisoriesOf(name, seen = new Set()) {
  if (seen.has(name)) return [];
  seen.add(name);
  const via = vulnerabilities[name]?.via ?? fail(`the report has no entry for ${name}`);
  return via.flatMap((item) => (typeof item === 'string' ? advisoriesOf(item, seen) : [item]));
}

const found = new Map();
for (const [name] of blocking) {
  const causes = advisoriesOf(name).filter((advisory) => !HARMLESS.has(advisory.severity));
  if (causes.length === 0) fail(`${name} is vulnerable, but the report names no advisory for it`);
  for (const advisory of causes) found.set(`${advisory.name} ${advisory.url}`, advisory);
}

const isIgnored = ({ name, url }) => name === PACKAGE && IGNORED.has(url?.split('/').pop());
const others = [...found.values()].filter((advisory) => !isIgnored(advisory));
if (others.length > 0) {
  fail(others.map((a) => `\n  ${a.severity} ${a.name}: ${a.title} (${a.url})`).join(''));
}

console.log(
  found.size > 0
    ? `ok: only ignored ${PACKAGE} advisories (${[...found.values()].map((advisory) => advisory.url).join(', ')})`
    : 'ok: no high or critical advisories; this script is no longer needed (see its header)',
);
