#!/usr/bin/env node

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const configFile = path.resolve(__dirname, '../../tsoa.json');
const tsoaBin = path.resolve(__dirname, '../../node_modules/.bin/tsoa');
const specFile = path.resolve(__dirname, '../../docs/openapi/openapi.json');
const introFile = path.resolve(__dirname, '../../docs/openapi/INTRODUCTION.md');
const packageFile = path.resolve(__dirname, '../../package.json');

const result = spawnSync(tsoaBin, ['spec', '--configuration', configFile], {
  stdio: 'inherit',
  shell: false,
});

if (result.error) {
  console.error(result.error);
  process.exit(1);
}

if (result.status !== 0) {
  process.exit(result.status ?? 1);
}

try {
  if (!fs.existsSync(specFile)) {
    console.error(`OpenAPI spec not found: ${specFile}`);
    process.exit(1);
  }

  const spec = JSON.parse(fs.readFileSync(specFile, 'utf8'));

  spec.info = spec.info || {};

  if (fs.existsSync(packageFile)) {
    const packageJson = JSON.parse(fs.readFileSync(packageFile, 'utf8'));
    if (packageJson.version) {
      spec.info.version = packageJson.version;
    }
  }

  if (fs.existsSync(introFile)) {
    const introMarkdown = fs.readFileSync(introFile, 'utf8').trim();
    spec.info.description = introMarkdown;
  }

  // tsoa infers ResponseBuilder for successful controller methods. Publish the
  // actual JSON envelopes and leave the 204 cancellation response body empty.
  const capture = '/fwclouds/{fwcloud}/profiles/from-source';
  for (const [suffix, status, schema] of [
    ['', '200', 'CapturePreviewResponse'],
    ['/confirm', '201', 'ConfirmedCaptureResponse'],
    ['/cancel', '204', null],
  ]) {
    const response = spec.paths[capture + suffix].post.responses[status];
    if (schema) {
      response.content['application/json'].schema = { $ref: `#/components/schemas/${schema}` };
    } else {
      delete response.content;
    }
  }

  const clusterInstall =
    spec.paths?.['/fwclouds/{fwcloud}/clusters/{cluster}/policy/install']?.post;
  if (clusterInstall?.responses?.['200']?.content?.['application/json']) {
    clusterInstall.responses['200'].content['application/json'].schema = {
      type: 'object',
      required: ['status', 'response', 'message', 'data'],
      properties: {
        status: { type: 'integer' },
        response: { type: 'string' },
        message: { type: 'string' },
        data: {
          type: 'object',
          required: ['success', 'nodes'],
          properties: {
            success: { type: 'boolean' },
            nodes: {
              type: 'array',
              items: {
                type: 'object',
                required: ['firewallId', 'installation', 'recovery'],
                properties: {
                  firewallId: { type: 'integer' },
                  installation: {
                    type: 'string',
                    enum: ['pending', 'installed', 'failed', 'unknown'],
                  },
                  recovery: {
                    type: 'string',
                    enum: ['not_needed', 'restored', 'failed', 'unavailable', 'unknown'],
                  },
                },
              },
            },
          },
        },
      },
    };
  }

  const cleanupResult = {
    type: 'object',
    required: ['firewallId', 'status', 'deleted_count'],
    properties: {
      firewallId: { type: 'integer' },
      status: { type: 'string', enum: ['completed', 'connection_failed', 'failed'] },
      deleted_count: { type: 'integer', minimum: 0, nullable: true },
    },
  };
  for (const [route, cluster] of [
    ['/fwclouds/{fwcloud}/firewalls/{firewall}/policyScripts/cleanup', false],
    ['/fwclouds/{fwcloud}/clusters/{cluster}/policyScripts/cleanup', true],
  ]) {
    const operation = spec.paths?.[route]?.post;
    const json = operation?.responses?.['200']?.content?.['application/json'];
    if (!json) continue;
    json.schema = {
      type: 'object',
      required: ['status', 'response', 'message', 'data'],
      properties: {
        status: { type: 'integer' },
        response: { type: 'string' },
        message: { type: 'string' },
        data: cluster
          ? {
              type: 'object',
              required: ['nodes'],
              properties: { nodes: { type: 'array', items: cleanupResult } },
            }
          : cleanupResult,
      },
    };
    operation.responses['409'] = { description: 'Policy script cleanup is already running' };
  }

  const currentPolicyComparison =
    spec.paths?.['/fwclouds/{fwcloud}/firewalls/{firewall}/policyScripts/current/diff']?.post
      ?.responses?.['200']?.content?.['application/json'];
  if (currentPolicyComparison) {
    const cleanupError = { type: 'string', nullable: true };
    currentPolicyComparison.schema = {
      type: 'object',
      required: ['status', 'response', 'message', 'data'],
      properties: {
        status: { type: 'integer' },
        response: { type: 'string' },
        message: { type: 'string' },
        data: {
          oneOf: [
            {
              type: 'object',
              required: ['status'],
              properties: { status: { type: 'string', enum: ['installed_script_missing'] } },
            },
            {
              type: 'object',
              required: ['status', 'diff', 'cleanupError'],
              properties: {
                status: { type: 'string', enum: ['compared'] },
                diff: { type: 'string' },
                cleanupError,
              },
            },
            {
              type: 'object',
              required: ['status', 'error', 'cleanupError'],
              properties: {
                status: { type: 'string', enum: ['failed'] },
                error: { type: 'string' },
                cleanupError,
              },
            },
          ],
        },
      },
    };
  }

  fs.writeFileSync(specFile, JSON.stringify(spec, null, 2) + '\n');
} catch (error) {
  console.error(error);
  process.exit(1);
}
