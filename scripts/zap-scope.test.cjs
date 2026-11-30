const assert = require('node:assert/strict');
const fs = require('node:fs');
const { test } = require('node:test');
const yaml = require('js-yaml');
const { openapi, queries, tableUrl, describe } = require('../.github/zap/scope.cjs');

test('ZAP imports only the public login operation with valid-shaped synthetic inputs', () => {
  const scope = yaml.load(fs.readFileSync('.github/zap/login.openapi.yaml', 'utf8'));
  assert.deepEqual(Object.keys(scope.paths), ['/user/login']);
  assert.deepEqual(Object.keys(scope.paths['/user/login']), ['post']);
  assert.equal(scope.servers[0].url, 'http://127.0.0.1:3131');
  const operation = scope.paths['/user/login'].post;
  assert.deepEqual(operation.security, []);
  const body = operation.requestBody.content['application/json'];
  assert.deepEqual(body.schema.required, [
    'customer',
    'username',
    'password',
    'authCode',
    'publicKey',
  ]);
  assert.match(body.example.username, /^[a-zA-Z0-9]{3,32}$/);
  assert.ok(body.example.password.length >= 6 && body.example.password.length <= 64);
});

test('authenticated scope imports ten queries and cannot import the controlled write', () => {
  const r = {
    cloud: 101,
    firewall: 201,
    table: 301,
    route: 401,
    ipobj: 100001,
    rule: 501,
    audit: 601,
  };
  const scope = openapi(r);
  assert.equal(Object.keys(scope.paths).length, 10);
  assert.deepEqual(Object.keys(scope.paths[tableUrl(r)]), ['get']);
  assert.ok(!JSON.stringify(scope).includes('password'));
  assert.ok(!JSON.stringify(scope).includes('token'));
  assert.ok(!scope.paths['/user/login']);
  for (const query of queries(r)) {
    assert.ok(query.method === 'GET' || (query.method === 'PUT' && query.path.endsWith('/get')));
    assert.equal(Object.keys(scope.paths[query.path])[0], query.method.toLowerCase());
    assert.equal(describe(query.method, query.path).operationId, query.name);
  }
});

test('CI keeps native ZAP evidence local and gates both scans', () => {
  const workflow = yaml.load(fs.readFileSync('.github/workflows/nodejs.yml', 'utf8'));
  const steps = workflow.jobs.dast.steps;
  const scan = steps.find((step) => step.id === 'authenticated_zap');
  const before = steps.find((step) => step.id === 'http_before');
  const publicIndex = steps.findIndex(
    (step) => step.name === 'Official packaged ZAP API Scan (login only)',
  );
  const fixtureIndex = steps.findIndex(
    (step) => step.name === 'Create synthetic accounts after public reports are finished',
  );
  assert.ok(before && publicIndex >= 0 && fixtureIndex > publicIndex);
  assert.match(scan.run, /zap-api-scan\.py/);
  assert.match(scan.run, /\$GITHUB_WORKSPACE:\/zap\/wrk:ro/);
  assert.match(scan.run, /\$scan_dir:\/zap\/wrk\/reports\/dast:rw/);
  assert.match(
    scan.run,
    /cp -- "\$scan_dir\/authenticated\.json" reports\/dast\/authenticated\.json/,
  );
  assert.match(scan.run, /test "\$STATUS" -eq 0/);
  assert.ok(!scan.run.includes('-I'));
  assert.ok(!scan.run.includes(' -r ') && !scan.run.includes(' -J '));
  assert.ok(!steps.some((step) => step.uses?.startsWith('actions/upload-artifact')));
  const report = steps.find((step) => step.name?.startsWith('Generate DAST'));
  assert.match(report.if, /steps\.http_before\.outcome/);
  assert.match(report.run, /node \.github\/zap\/report\.cjs/);
});

test('report routes come from the catalog, not resource IDs, queries or attack URLs', () => {
  assert.deepEqual(describe('GET', '/auditlogs/123?token=private-cookie'), {
    operationId: 'audit',
    method: 'GET',
    route: '/auditlogs/{audit}',
  });
  assert.throws(() => describe('GET', '/auditlogs/private-cookie'));
  assert.throws(() => describe('GET', 'https://other.invalid/auditlogs/123'));
  assert.equal(
    describe('PUT', '/fwclouds/1/firewalls/2/routingTables/3').operationId,
    'table-update',
  );
});

test('the packaged public scan blocks scanner findings/errors without uploading native reports', () => {
  const workflow = yaml.load(fs.readFileSync('.github/workflows/nodejs.yml', 'utf8'));
  const scan = workflow.jobs.dast.steps.find(
    (step) => step.name === 'Official packaged ZAP API Scan (login only)',
  );
  assert.equal(scan.uses, undefined);
  assert.match(scan.run, /ghcr\.io\/zaproxy\/zaproxy:2\.17\.0@sha256:[a-f0-9]{64}/);
  assert.match(scan.run, /zap-api-scan\.py -t \.github\/zap\/login\.openapi\.yaml -f openapi/);
  assert.match(scan.run, /(?:^|\s)-c\s+\.github\/zap\/rules\.tsv(?:\s|$)/);
  assert.match(scan.run, /exit "\$STATUS"/);
  assert.doesNotMatch(scan.run, /\s-(I|J|r|w)\s/);
  assert.ok(workflow.jobs['backend-ci'].needs.includes('dast'));
  const rules = fs.readFileSync('.github/zap/rules.tsv', 'utf8');
  assert.ok(!/^100000\s+(INFO|IGNORE)/m.test(rules));
  assert.ok(!/^10096\s+(INFO|IGNORE)/m.test(rules));
  assert.ok(!/\tIGNORE\t/.test(rules));
});
