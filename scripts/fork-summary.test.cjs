const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const yaml = require('js-yaml');

const workflow = () => yaml.load(fs.readFileSync('.github/workflows/nodejs.yml', 'utf8'));

test('fork PRs use one optional summary upload and retain all nine matrix entries', () => {
  const { jobs } = workflow();
  const steps = jobs['backend-ci'].steps;
  const summary = steps.find((step) => step.id === 'fork_summary');
  const upload = steps.find((step) => step.id === 'fork_upload');
  assert.match(
    summary.if,
    /github\.event\.pull_request\.head\.repo\.full_name != github\.repository/,
  );
  assert.equal(summary['continue-on-error'], true);
  assert.equal(upload['continue-on-error'], true);
  assert.match(upload.if, /steps\.gate\.outcome == 'failure'/);
  assert.match(upload.if, /steps\.fork_summary\.outcome == 'success'/);
  assert.equal(upload.with['retention-days'], 3);
  assert.equal(steps.filter((step) => step.uses?.startsWith('actions/upload-artifact')).length, 1);
  const { matrix } = jobs.test.strategy;
  for (const node of matrix['node-version']) {
    for (const database of matrix.database) {
      assert.match(
        jobs.test.outputs[`node${node}_${database}`],
        new RegExp(`'${node}'.*'${database}'.*steps\\.fork_result\\.outputs\\.result`),
      );
    }
  }
  assert.equal(Object.keys(jobs.test.outputs).length, 9);
  const coverage = jobs.test.steps.find((step) => step.name === 'Upload coverage evidence');
  assert.match(
    coverage.if,
    /github\.event\.pull_request\.head\.repo\.full_name == github\.repository/,
  );
});

test('fork PR export uses the same sanitized results in JSON, Markdown and the Actions summary', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fwcloud-fork-summary-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const script = workflow().jobs['backend-ci'].steps.find((step) => step.id === 'fork_summary').run;
  const stepSummary = path.join(directory, 'actions-summary.md');
  const matrix = {
    node20_mysql: 'success',
    node22_mysql8: 'failure',
    node24_mariadb: 'unrecognized data, never rendered',
  };
  execFileSync('bash', ['-e', '-o', 'pipefail', '-c', script], {
    env: {
      ...process.env,
      RUNNER_TEMP: directory,
      GITHUB_STEP_SUMMARY: stepSummary,
      GITHUB_REPOSITORY: 'soltecsis/fwcloud-api',
      ANALYSIS_COMMIT: 'a'.repeat(40),
      SONAR_RESULT: 'skipped',
      OVERALL: 'failure',
      MATRIX_RESULTS: JSON.stringify(matrix),
    },
  });
  const report = path.join(directory, 'fork-pr-results');
  assert.deepEqual(fs.readdirSync(report).sort(), ['summary.json', 'summary.md']);
  const json = JSON.parse(fs.readFileSync(path.join(report, 'summary.json'), 'utf8'));
  assert.equal(json.result, 'failure');
  assert.equal(json.checks.sonar, 'skipped');
  assert.equal(json.testMatrix.length, 9);
  assert.equal(
    json.testMatrix.find(({ node, database }) => node === '22' && database === 'mysql8').result,
    'failure',
  );
  assert.equal(json.testMatrix.filter(({ result }) => result === 'not_reported').length, 7);
  const markdown = fs.readFileSync(path.join(report, 'summary.md'), 'utf8');
  assert.match(markdown, /\| sonar \| not run \|/);
  assert.doesNotMatch(markdown, /unrecognized data/);
  assert.equal(fs.readFileSync(stepSummary, 'utf8'), markdown);
});
