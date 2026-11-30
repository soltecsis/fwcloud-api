const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { test } = require('node:test');
const yaml = require('js-yaml');

const workflow = (name) => yaml.load(fs.readFileSync(`.github/workflows/${name}.yml`, 'utf8'));

test('only a new canonical tag publishes after validation and independently of reporting', () => {
  const { on, jobs } = workflow('release');
  assert.deepEqual(on, { push: { tags: ['v*.*.*'] } });
  assert.match(jobs.identify.if, /github\.repository == 'soltecsis\/fwcloud-api'/);
  assert.match(jobs.identify.if, /github\.ref_type == 'tag' && github\.event\.created/);
  assert.match(jobs.identify.if, /!github\.event\.deleted/);
  const tagCheck = jobs.identify.steps[0];
  assert.equal(tagCheck.env.PROTECTED_RELEASE_REF, '${{ github.ref_protected }}');
  for (const flag of ['true', 'false', '']) {
    assert.equal(
      spawnSync('bash', ['-e', '-c', tagCheck.run], {
        env: { ...process.env, PROTECTED_RELEASE_REF: flag },
      }).status,
      flag === 'true' ? 0 : 1,
    );
  }
  assert.equal(jobs.validate.needs, 'identify');
  assert.equal(jobs.validate.with.collect_publication_evidence, true);
  assert.equal(jobs.packages.needs, 'validate');
  assert.equal(jobs.image.needs, 'validate');
  assert.deepEqual(jobs.publish.needs, ['validate', 'packages', 'image']);
  assert.equal(jobs.publish.environment, undefined);
  assert.equal(jobs.docs.needs, 'publish');
  assert.deepEqual(jobs.evidence.needs, ['validate', 'packages', 'image', 'publish', 'docs']);
  assert.match(jobs.evidence.if, /needs\.publish\.result == 'success'/);
  assert.equal(
    jobs.evidence.steps.filter((s) => s.uses?.startsWith('actions/upload-artifact')).length,
    1,
  );
  const verify = jobs.publish.steps.findIndex((s) => s.name?.startsWith('Verify all deliverables'));
  assert.ok(verify >= 0 && verify < jobs.publish.steps.findIndex((s) => s.id === 'deb'));
  assert.match(jobs.publish.steps[verify].run, /sha256sum fwcloud-api\.oci\.tar/);
  assert.match(jobs.publish.steps.find((s) => s.id === 'image').run, /skopeo inspect .*--raw/);
  const image = workflow('docker').jobs.build.steps.find((s) =>
    s.uses?.startsWith('actions/upload-artifact'),
  );
  assert.equal(
    jobs.publish.steps.find((s) => s.with?.name?.startsWith('backend-oci-')).with.name,
    image.with.name,
  );
  for (const name of ['pack', 'docker', 'openapi-docs']) {
    assert.deepEqual(Object.keys(workflow(name).on), ['workflow_call']);
    assert.doesNotMatch(fs.readFileSync(`.github/workflows/${name}.yml`, 'utf8'), /heads\/main/);
  }
  assert.doesNotMatch(fs.readFileSync('docker/Dockerfile', 'utf8'), /heads\/main/);
  assert.ok(!workflow('nodejs').jobs.dast.steps.some((s) => s.uses?.includes('upload-artifact')));
});

test('one optional publication record reports the actual destinations and is available in the summary', (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'fwcloud-publication-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const hash = 'a'.repeat(64);
  const env = {
    ...process.env,
    GITHUB_SHA: 'b'.repeat(40),
    GITHUB_REF: 'refs/tags/v1.2.3',
    GITHUB_REF_NAME: 'v1.2.3',
    GITHUB_REPOSITORY: 'soltecsis/fwcloud-api',
    GITHUB_RUN_ID: '1',
    GITHUB_RUN_ATTEMPT: '1',
    GITHUB_SERVER_URL: 'https://github.com',
    GITHUB_STEP_SUMMARY: path.join(cwd, 'summary'),
    CHECKS: JSON.stringify({
      quality: 'passed',
      sonar: { result: 'PASSED' },
      supportingDetailsComplete: true,
    }),
    PACKAGES: JSON.stringify({
      deb: { file: 'fwcloud-api.deb', sha256: hash },
      rpm: { file: 'fwcloud-api.rpm', sha256: hash },
    }),
    OCI_SHA256: hash,
    OCI_DIGEST: `sha256:${hash}`,
    DOCS_RESULT: 'failure',
  };
  const steps = workflow('release').jobs.evidence.steps;
  const upload = steps.find((s) => s.id === 'upload');
  const record = steps.find((s) => s.id === 'record');
  assert.equal(upload.with['retention-days'], 7);
  assert.match(upload.with.name, /^ens-api-publication-/);
  assert.equal(upload['continue-on-error'], true);
  assert.equal(record['continue-on-error'], true);
  const script = record.run;
  execFileSync('bash', ['-e', '-o', 'pipefail', '-c', script], { cwd, env });
  const evidence = path.join(cwd, 'evidence');
  execFileSync('sha256sum', ['--check', 'SHA256SUMS'], { cwd: evidence });
  const json = fs.readFileSync(path.join(evidence, 'publication.json'), 'utf8');
  const manifest = JSON.parse(json);
  assert.equal(manifest.source, env.GITHUB_SHA);
  assert.equal(manifest.destinations.dockerHub.digest, env.OCI_DIGEST);
  assert.equal(manifest.destinations.dockerHub.tag, '1.2.3');
  assert.equal(manifest.destinations.packagecloud.packages.deb.sha256, hash);
  assert.equal(manifest.destinations.openapi.result, 'failure');
  assert.ok(fs.readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8').includes(json));
  execFileSync('bash', ['-e', '-o', 'pipefail', '-c', script], {
    cwd,
    env: { ...env, CHECKS: '' },
  });
  const fallback = JSON.parse(fs.readFileSync(path.join(evidence, 'publication.json'), 'utf8'));
  assert.equal(fallback.supportingDetailsComplete, false);
  assert.equal(fallback.checks.backendCI, 'passed');
  assert.notEqual(
    spawnSync('bash', ['-e', '-o', 'pipefail', '-c', script], {
      cwd,
      env: { ...env, PACKAGES: 'not-json' },
    }).status,
    0,
  );
});
