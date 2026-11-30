const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { test } = require('node:test');
const yaml = require('js-yaml');

const workflow = (name) => yaml.load(fs.readFileSync(`.github/workflows/${name}.yml`, 'utf8'));

test('delivery workflows only run behind the candidate and approved promotion', () => {
  const jobs = workflow('release').jobs;
  assert.equal(jobs.validate.needs, 'identify');
  assert.equal(jobs.validate.with.release_candidate, true);
  assert.equal(jobs.packages.needs, 'validate');
  assert.equal(jobs.image.needs, 'validate');
  assert.deepEqual(jobs.evidence.needs, ['validate', 'packages', 'image']);
  assert.deepEqual(jobs.promote.needs, ['evidence', 'packages', 'image']);
  assert.match(jobs.promote.if, /github\.event_name == 'push' && github\.ref_type == 'tag'/);
  assert.match(jobs.promote.if, /github\.ref_protected/);
  assert.match(jobs.promote.if, /ENS_RELEASE_PROMOTION_ENABLED == 'true'/);
  assert.equal(jobs.promote.environment, 'ens-release');
  assert.equal(jobs.docs.needs, 'promote');
  for (const name of ['pack', 'docker', 'openapi-docs']) {
    assert.deepEqual(Object.keys(workflow(name).on), ['workflow_call']);
    assert.doesNotMatch(fs.readFileSync(`.github/workflows/${name}.yml`, 'utf8'), /heads\/main/);
  }
  assert.doesNotMatch(fs.readFileSync('docker/Dockerfile', 'utf8'), /heads\/main/);
  assert.ok(!workflow('nodejs').jobs.dast.steps.some((s) => s.uses?.includes('upload-artifact')));
});

test('candidate export is downloadable, detects missing evidence and contains no approval claim', (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'fwcloud-candidate-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const output = path.join(cwd, 'outputs');
  const hash = 'a'.repeat(64);
  const env = {
    ...process.env,
    GITHUB_SHA: 'b'.repeat(40),
    GITHUB_REF: 'refs/tags/v1.2.3',
    GITHUB_REPOSITORY: 'soltecsis/fwcloud-api',
    GITHUB_RUN_ID: '1',
    GITHUB_RUN_ATTEMPT: '1',
    GITHUB_SERVER_URL: 'https://github.com',
    GITHUB_OUTPUT: output,
    GITHUB_STEP_SUMMARY: path.join(cwd, 'summary'),
    CHECKS: JSON.stringify({ quality: 'passed', sonar: { result: 'PASSED' } }),
    PACKAGES: JSON.stringify({
      deb: { file: 'fwcloud-api.deb', sha256: hash },
      rpm: { file: 'fwcloud-api.rpm', sha256: hash },
    }),
    OCI_SHA256: hash,
    OCI_DIGEST: `sha256:${hash}`,
  };
  const steps = workflow('release').jobs.evidence.steps;
  assert.equal(steps.find((s) => s.id === 'upload').with['retention-days'], 7);
  const script = steps.find((s) => s.id === 'record').run;
  execFileSync('bash', ['-e', '-o', 'pipefail', '-c', script], { cwd, env });
  const evidence = path.join(cwd, 'evidence');
  execFileSync('sha256sum', ['--check', 'SHA256SUMS'], { cwd: evidence });
  const manifest = JSON.parse(fs.readFileSync(path.join(evidence, 'acceptance.json'), 'utf8'));
  assert.equal(manifest.source, env.GITHUB_SHA);
  assert.equal(manifest.deliverables.image.digest, env.OCI_DIGEST);
  assert.ok(manifest.pending.includes('corporate archive'));
  assert.notEqual(
    spawnSync('bash', ['-e', '-o', 'pipefail', '-c', script], {
      cwd,
      env: { ...env, PACKAGES: '{}' },
    }).status,
    0,
  );
});
