/*
    Copyright 2026 SOLTECSIS SOLUCIONES TECNOLOGICAS, SLU
    https://soltecsis.com
    info@soltecsis.com


    This file is part of FWCloud (https://fwcloud.net).

    FWCloud is free software: you can redistribute it and/or modify
    it under the terms of the GNU Affero General Public License as published by
    the Free Software Foundation, either version 3 of the License, or
    (at your option) any later version.

    FWCloud is distributed in the hope that it will be useful,
    but WITHOUT ANY WARRANTY; without even the implied warranty of
    MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
    GNU General Public License for more details.

    You should have received a copy of the GNU General Public License
    along with FWCloud.  If not, see <https://www.gnu.org/licenses/>.
*/

import {
  AgentCommunication,
  crowdSecProgressPayload,
  crowdSecAgentErrorToHttpException,
  openPolicyAgentProgress,
  parseAgentProgressMessage,
  parseCrowdSecProgressMessage,
  sanitizeCrowdSecProgressMessage,
} from '../../../src/communications/agent.communication';
import axios from 'axios';
import FormData from 'form-data';
import sinon from 'sinon';
import {
  CCDHash,
  PolicyScriptCleanupUnavailableError,
} from '../../../src/communications/communication';
import { expect } from '../../mocha/global-setup';
import * as https from 'https';
import { strict as assert } from 'node:assert';
import { EventEmitter } from 'node:events';
import WebSocket from 'ws';

describe('agent policy progress stream', () => {
  const streamId = '22a4669f-12f9-4c8c-8790-654a746cf581';
  function setup(timeout = 1000) {
    const socket = Object.assign(new EventEmitter(), { terminate: () => {} });
    const events = new EventEmitter();
    const messages: Array<{ type: string; message: string }> = [];
    events.on('message', (message) => messages.push(message));
    const connected = openPolicyAgentProgress(socket as unknown as WebSocket, events, timeout);
    socket.emit('message', Buffer.from(streamId));
    const send = (kind: string, message?: string) =>
      socket.emit(
        'message',
        Buffer.from(
          JSON.stringify({
            fwcloud_policy_progress: true,
            stream_id: streamId,
            kind,
            message,
          }),
        ),
      );
    return { socket, messages, connected, send };
  }

  it('forwards output and recovery messages in order before confirming completion', async () => {
    const { connected, send, messages } = setup();
    const stream = await connected;
    send('phase_start');
    send('output', 'last output');
    send('error', 'installation failed');
    send('info', 'Previous policy restored.');
    send('phase_end');
    send('stream_end');
    assert.equal(await stream.waitForCompletion(), true);
    assert.deepEqual(
      messages.map(({ type, message }) => [type, message]),
      [
        ['ssh_cmd_output', 'last output'],
        ['error', 'installation failed'],
        ['info', 'Previous policy restored'],
      ],
    );
  });

  it('forwards CrowdSec success and warning policy frames', async () => {
    const { connected, send, messages } = setup();
    const stream = await connected;
    send('success', 'Bouncer ready');
    send('warning', 'Bouncer warning');
    send('stream_end');
    assert.equal(await stream.waitForCompletion(), true);
    assert.deepEqual(
      messages.map(({ type, message }) => [type, message]),
      [
        ['success', 'Bouncer ready'],
        ['warning', 'Bouncer warning'],
      ],
    );
  });

  it('does not confirm an unexpected disconnect or a missing stream end', async () => {
    const disconnected = setup();
    const stream = await disconnected.connected;
    disconnected.send('phase_start');
    disconnected.socket.emit('close');
    assert.equal(await stream.waitForCompletion(), false);
    const stalled = setup(5);
    assert.equal(await (await stalled.connected).waitForCompletion(), false);
  });

  it('forwards legacy output and progress in order and completes on close', async () => {
    const { connected, socket, messages } = setup();
    const stream = await connected;
    socket.emit('message', 'script output.');
    socket.emit(
      'message',
      JSON.stringify({ fwcloud_agent_progress: true, type: 'error', message: 'Failure.' }),
    );
    socket.emit(
      'message',
      JSON.stringify({ fwcloud_agent_progress: true, type: 'info', message: 'Restored' }),
    );
    socket.emit('close');
    assert.equal(await stream.waitForCompletion(), true);
    assert.deepEqual(
      messages.map(({ type, message }) => [type, message]),
      [
        ['ssh_cmd_output', 'script output.'],
        ['error', 'Failure'],
        ['info', 'Restored'],
      ],
    );
  });

  it('accepts empty legacy streams on close', async () => {
    const { connected, socket } = setup();
    const stream = await connected;
    socket.emit('close');
    assert.equal(await stream.waitForCompletion(), true);
  });

  it('rejects frames from another stream without displaying them', async () => {
    const { connected, socket, messages } = setup();
    const stream = await connected;
    socket.emit(
      'message',
      JSON.stringify({
        fwcloud_policy_progress: true,
        stream_id: 'other',
        kind: 'stream_end',
      }),
    );
    assert.equal(await stream.waitForCompletion(), false);
    assert.deepEqual(messages, []);
  });
});

describe(AgentCommunication.name, () => {
  let agent: AgentCommunication;

  beforeEach(async () => {
    agent = new AgentCommunication({
      protocol: 'http',
      host: 'host',
      port: 0,
      apikey: '',
    });
  });

  afterEach(() => {
    sinon.restore();
  });

  it('should set custom agent when https is enabled', () => {
    agent = new AgentCommunication({
      protocol: 'https',
      host: 'host',
      port: 0,
      apikey: '',
    });

    expect((agent['config'].httpsAgent as https.Agent).options.rejectUnauthorized).to.be.false;
  });

  describe('ccdHashList', () => {
    let stub: sinon.SinonStub;

    beforeEach(() => {
      stub = sinon.stub(axios, 'put');
      stub.returns(
        Promise.resolve({
          status: 200,
          data: 'file,sha256\ncrt1,hash1\ncrt2,hash2',
        }),
      );
    });

    it('should parse CSV content', async () => {
      const result: CCDHash[] = await agent.ccdHashList('');

      expect(result).to.deep.eq([
        { filename: 'crt1', hash: 'hash1' },
        { filename: 'crt2', hash: 'hash2' },
      ]);
    });
  });

  describe('agent policy recovery progress', () => {
    it('reports a confirmed command failure on legacy retry separately from unavailable recovery', async () => {
      sinon
        .stub(agent as any, 'createPolicyWebSocket')
        .resolves({ id: 'stream', cancel: sinon.spy(), waitForCompletion: async () => true });
      const post = sinon.stub(axios, 'post');
      post.onFirstCall().rejects({
        isAxiosError: true,
        response: { status: 400, data: { message: 'Not allowed parameter in request' } },
      });
      post.onSecondCall().rejects({
        isAxiosError: true,
        response: { status: 500, data: { message: 'Command exit status not 0' } },
      });
      try {
        await agent.installCoordinatedFirewallPolicy(__filename, 'fwcloud-20261116123045.sh');
        expect.fail('Expected installation to fail');
      } catch (error) {
        expect(error.installationStatus).to.equal('failed');
        expect(error.recoveryStatus).to.equal('unavailable');
        expect(error.message).to.equal('Command exit status not 0');
      }
      expect(post.calledTwice).to.equal(true);
    });
    it('retries without CrowdSec options and then without backup when both are rejected', async () => {
      const cancel = sinon.spy();
      const firstWait = sinon.spy(async () => true);
      const sockets = sinon.stub(agent as any, 'createPolicyWebSocket');
      sockets.onFirstCall().resolves({ id: 'first', cancel, waitForCompletion: firstWait });
      sockets
        .onSecondCall()
        .resolves({ id: 'second', cancel: sinon.spy(), waitForCompletion: async () => true });
      sockets
        .onThirdCall()
        .resolves({ id: 'third', cancel: sinon.spy(), waitForCompletion: async () => true });
      const post = sinon.stub(axios, 'post');
      post.onFirstCall().rejects({
        isAxiosError: true,
        response: { status: 400, data: { message: 'Not allowed parameter in request' } },
      });
      post.onSecondCall().rejects({
        isAxiosError: true,
        response: { status: 400, data: { message: 'Not allowed parameter in request' } },
      });
      post.onThirdCall().resolves({ data: '' });
      const events = new EventEmitter();
      const legacy = sinon.spy();
      events.on('policy_legacy_installation', legacy);
      expect(
        await agent.installCoordinatedFirewallPolicy(
          __filename,
          'fwcloud-20261116123045.sh',
          events,
          true,
        ),
      ).to.equal(null);
      expect(cancel.calledOnce).to.equal(true);
      expect(firstWait.called).to.equal(false);
      expect(sockets.calledThrice && post.calledThrice && legacy.calledOnce).to.equal(true);
      const firstForm = post.firstCall.args[1] as any;
      const secondForm = post.secondCall.args[1] as any;
      const thirdForm = post.thirdCall.args[1] as any;
      expect(firstForm).not.to.equal(secondForm);
      for (const form of [firstForm, secondForm, thirdForm]) {
        expect(
          form._streams.filter(
            (part: unknown) => typeof part === 'string' && part.includes('name="ws_id"'),
          ),
        ).to.have.length(1);
        expect(
          form._streams.some(
            (part: unknown) => typeof part === 'string' && part.includes('name="crowdsec_backend"'),
          ),
        ).to.equal(false);
      }
      expect(
        firstForm._streams.filter(
          (part: unknown) =>
            typeof part === 'string' && part.includes('name="crowdsec_reset_statistics"'),
        ),
      ).to.have.length(1);
      expect(firstForm._streams).to.include('true');
      expect(
        secondForm._streams.some(
          (part: unknown) =>
            typeof part === 'string' && part.includes('name="crowdsec_reset_statistics"'),
        ),
      ).to.equal(false);
      expect(
        firstForm._streams.some(
          (part: unknown) => typeof part === 'string' && part.includes('name="backup_name"'),
        ),
      ).to.equal(true);
      expect(
        thirdForm._streams.some(
          (part: unknown) => typeof part === 'string' && part.includes('name="backup_name"'),
        ),
      ).to.equal(false);
    });

    it('keeps coordinated recovery if only the CrowdSec option is rejected', async () => {
      const sockets = sinon.stub(agent as any, 'createPolicyWebSocket');
      sockets
        .onFirstCall()
        .resolves({ id: 'first', cancel: sinon.spy(), waitForCompletion: async () => true });
      sockets
        .onSecondCall()
        .resolves({ id: 'second', cancel: sinon.spy(), waitForCompletion: async () => true });
      const post = sinon.stub(axios, 'post');
      post.onFirstCall().rejects({
        isAxiosError: true,
        response: { status: 400, data: { message: 'Not allowed parameter in request' } },
      });
      post.onSecondCall().resolves({
        data: {
          backup_name: 'fwcloud-20261116123045.sh',
          script_path: '/etc/fwcloud/fwcloud.sh',
        },
      });
      const events = new EventEmitter();
      const legacy = sinon.spy();
      events.on('policy_legacy_crowdsec', legacy);
      const result = await agent.installCoordinatedFirewallPolicy(
        __filename,
        'fwcloud-20261116123045.sh',
        events,
        true,
      );
      expect(result?.backupName).to.equal('fwcloud-20261116123045.sh');
      expect(post.calledTwice && legacy.calledOnce).to.be.true;
      const retry = post.secondCall.args[1] as any;
      expect(
        retry._streams.some(
          (part: unknown) => typeof part === 'string' && part.includes('name="backup_name"'),
        ),
      ).to.be.true;
      expect(
        retry._streams.some(
          (part: unknown) =>
            typeof part === 'string' && part.includes('name="crowdsec_reset_statistics"'),
        ),
      ).to.be.false;
    });

    it('does not retry unrelated errors or retry a second time after failure', async () => {
      const sockets = sinon
        .stub(agent as any, 'createPolicyWebSocket')
        .resolves({ id: 'stream', cancel: sinon.spy(), waitForCompletion: async () => true });
      const post = sinon.stub(axios, 'post');
      post.rejects({
        isAxiosError: true,
        message: 'forbidden',
        response: { status: 403, data: { message: 'Invalid API key' } },
      });
      await assert.rejects(
        agent.installCoordinatedFirewallPolicy(__filename, 'fwcloud-20261116123045.sh'),
      );
      expect(post.calledOnce).to.equal(true);
      post.reset();
      sockets.resetHistory();
      post.onFirstCall().rejects({
        isAxiosError: true,
        message: 'rejected',
        response: { status: 400, data: { message: 'Not allowed parameter in request' } },
      });
      post.onSecondCall().rejects(new Error('retry failed'));
      await assert.rejects(
        agent.installCoordinatedFirewallPolicy(__filename, 'fwcloud-20261116123045.sh'),
        (error: any) =>
          error.message === 'retry failed' &&
          error.recoveryStatus === 'unknown' &&
          error.installationStatus === undefined,
      );
      expect(post.calledTwice && sockets.calledTwice).to.equal(true);
    });
    it('requests structured progress for individual and coordinated installations and recovery', async () => {
      sinon
        .stub(agent as any, 'createPolicyWebSocket')
        .resolves({ id: 'ws-id', waitForCompletion: async () => true });
      const post = sinon.stub(axios, 'post');
      post.onFirstCall().resolves({ data: '' });
      post.onSecondCall().resolves({ data: { backup_name: null, script_path: null } });
      post.onThirdCall().resolves({ data: '' });
      await agent.installFirewallPolicy(__filename);
      await agent.installCoordinatedFirewallPolicy(__filename, 'fwcloud-20261116123045.sh');
      await agent.recoverFirewallPolicy({
        backupName: 'fwcloud-20261116123045.sh',
        scriptPath: '/etc/fwcloud/fwcloud.sh',
      });
      for (const call of post.getCalls()) {
        expect(call.args[2].headers['X-FWCloud-Policy-Progress']).to.equal('structured');
      }
    });
    it('waits for delayed stream output after the HTTP result', async () => {
      let finish: (confirmed: boolean) => void;
      const completed = new Promise<boolean>((resolve) => (finish = resolve));
      sinon
        .stub(agent as any, 'createPolicyWebSocket')
        .resolves({ id: 'ws-id', waitForCompletion: () => completed });
      sinon.stub(axios, 'post').resolves({ data: '' });
      let settled = false;
      const installation = agent.installFirewallPolicy(__filename).then((result) => {
        settled = true;
        return result;
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(settled).to.equal(false);
      finish(true);
      expect(await installation).to.equal('DONE');
    });

    it('preserves the recovery error after the stream finishes', async () => {
      let finish: (confirmed: boolean) => void;
      const completed = new Promise<boolean>((resolve) => (finish = resolve));
      sinon
        .stub(agent as any, 'createPolicyWebSocket')
        .resolves({ id: 'ws-id', waitForCompletion: () => completed });
      const failure = new Error('Backup not found');
      sinon.stub(axios, 'post').rejects(failure);
      let settled = false;
      const recovery = agent
        .recoverFirewallPolicy({
          backupName: 'fwcloud-20261116123045.sh',
          scriptPath: '/etc/fwcloud/fwcloud.sh',
        })
        .catch((error) => {
          settled = true;
          return error;
        });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(settled).to.equal(false);
      finish(true);
      expect(await recovery).to.equal(failure);
    });

    it('reports unconfirmed output without replacing a successful HTTP outcome', async () => {
      sinon
        .stub(agent as any, 'createPolicyWebSocket')
        .resolves({ id: 'ws-id', waitForCompletion: async () => false });
      sinon.stub(axios, 'post').resolves({ data: '' });
      const events = new (require('events').EventEmitter)();
      const unconfirmed = sinon.spy();
      events.on('policy_stream_unconfirmed', unconfirmed);
      expect(await agent.installFirewallPolicy(__filename, events)).to.equal('DONE');
      expect(unconfirmed.calledOnce).to.equal(true);
    });

    it('propagates the recovery status of a failed individual installation', async () => {
      sinon
        .stub(agent as any, 'createPolicyWebSocket')
        .resolves({ id: 'ws-id', waitForCompletion: async () => true });
      sinon.stub(axios, 'post').rejects({
        isAxiosError: true,
        message: 'Request failed',
        response: { data: { message: 'Policy failed', recovery_status: 'restored' } },
      });
      try {
        await agent.installFirewallPolicy(__filename);
        expect.fail('Expected installation to fail');
      } catch (error) {
        expect(error.recoveryStatus).to.equal('restored');
        expect(error.message).to.equal('Policy failed');
      }
    });

    it('maps agent rollback errors and informational progress to typed payloads', () => {
      const failure = parseAgentProgressMessage(
        JSON.stringify({
          fwcloud_agent_progress: true,
          type: 'error',
          message: 'ERROR: Policy start failed. Restoring previous policy.',
        }),
      );
      const restored = parseAgentProgressMessage(
        JSON.stringify({
          fwcloud_agent_progress: true,
          type: 'info',
          message: 'Previous policy restored. Loading policy.',
        }),
      );

      expect(failure.type).to.equal('error');
      expect(failure.message).to.equal('ERROR: Policy start failed. Restoring previous policy.');
      expect(restored.type).to.equal('info');
      expect(restored.message).to.equal('Previous policy restored. Loading policy.');
    });

    it('keeps unstructured agent output as command output', () => {
      const payload = parseAgentProgressMessage('Policy load completed in 0.306s');

      expect(payload.type).to.equal('ssh_cmd_output');
      expect(payload.message).to.equal('Policy load completed in 0.306s');
    });

    it('maps CrowdSec reconciliation progress only for policy installations', () => {
      for (const type of ['info', 'success', 'warning', 'error']) {
        const message = JSON.stringify({ message_type: type, message: 'api_key: secret-key' });
        const payload = parseAgentProgressMessage(message, true);
        expect(payload.type).to.equal(type);
        expect(payload.message).to.equal('api_key: [REDACTED]');
        expect(parseAgentProgressMessage(message).type).to.equal('ssh_cmd_output');
      }
      const output = parseAgentProgressMessage('Reading package lists...', true);
      expect(output.type).to.equal('ssh_cmd_output');
      expect(output.message).to.equal('Reading package lists...');
    });
  });

  describe('policy script cleanup', () => {
    it('identifies only an HTTP 404 as an unavailable cleanup endpoint', async () => {
      const post = sinon.stub(axios, 'post');
      const notFound = { isAxiosError: true, response: { status: 404, data: '' } };
      post.rejects(notFound);
      await assert.rejects(
        agent.cleanupFirewallPolicyScripts(new Date('2026-01-01T00:00:00Z')),
        PolicyScriptCleanupUnavailableError,
      );
      const forbidden = {
        isAxiosError: true,
        response: { status: 403, data: { message: 'Invalid API key' } },
      };
      post.rejects(forbidden);
      await assert.rejects(
        agent.cleanupFirewallPolicyScripts(new Date('2026-01-01T00:00:00Z')),
        (error) => !(error instanceof PolicyScriptCleanupUnavailableError),
      );
    });
    it('sends the cutoff in UTC with second precision and returns the deleted count', async () => {
      agent = new AgentCommunication({
        protocol: 'http',
        host: 'host',
        port: 0,
        apikey: 'test-key',
      });
      const post = sinon.stub(axios, 'post').resolves({ status: 200, data: { deleted_count: 3 } });
      const result = await agent.cleanupFirewallPolicyScripts(
        new Date('2026-12-02T12:30:45.987+02:00'),
      );

      expect(result).to.equal(3);
      expect(post.firstCall.args[0]).to.equal('http://host:0/api/v1/fwcloud_script/cleanup');
      expect(post.firstCall.args[1]).to.deep.equal({ cutoff: '2026-12-02T10:30:45Z' });
      expect(post.firstCall.args[2]).to.equal(agent['config']);
      expect(post.firstCall.args[2].headers['X-API-Key']).to.equal('test-key');
    });

    it('returns zero when no script was deleted', async () => {
      sinon.stub(axios, 'post').resolves({ status: 200, data: { deleted_count: 0 } });
      expect(await agent.cleanupFirewallPolicyScripts(new Date('2026-01-01T00:00:00Z'))).to.equal(
        0,
      );
    });

    it('rejects invalid and unsupported dates without contacting the agent', async () => {
      const post = sinon.stub(axios, 'post');
      for (const cutoff of [new Date(NaN), new Date('+010000-01-01T00:00:00Z')]) {
        await assert.rejects(
          agent.cleanupFirewallPolicyScripts(cutoff),
          /Invalid policy script cleanup cutoff/,
        );
      }
      expect(post.called).to.equal(false);
    });

    it('rejects invalid agent responses rather than reporting a misleading count', async () => {
      const post = sinon.stub(axios, 'post');
      for (const response of [
        { status: 500, data: { deleted_count: 0 } },
        { status: 200, data: null },
        { status: 200, data: {} },
        { status: 200, data: { deleted_count: -1 } },
        { status: 200, data: { deleted_count: 1.5 } },
        { status: 200, data: { deleted_count: '1' } },
      ]) {
        post.resolves(response);
        await assert.rejects(
          agent.cleanupFirewallPolicyScripts(new Date('2026-01-01T00:00:00Z')),
          /Unexpected policy script cleanup response/,
        );
      }
    });

    it('propagates agent failures instead of returning zero', async () => {
      const failure = new Error('Agent request failed');
      sinon.stub(axios, 'post').rejects(failure);
      await assert.rejects(
        agent.cleanupFirewallPolicyScripts(new Date('2026-01-01T00:00:00Z')),
        failure,
      );
    });
  });

  describe('policy script history', () => {
    it('compares the installed script name configured by the API without loading history', async () => {
      const config = require('../../../src/config/config');
      sinon.stub(config, 'get').withArgs('policy').returns({ script_name: 'custom-policy.sh' });
      const post = sinon.stub(axios, 'post');
      post
        .onFirstCall()
        .resolves({ status: 200, data: { path: '/etc/fwcloud/fwcloud-not-installed.sh' } });
      post.onSecondCall().resolves({ status: 200, data: { diff: '' } });
      const get = sinon.stub(axios, 'get');
      sinon.stub(axios, 'delete').resolves({ status: 200 });
      expect((await agent.compareCurrentFirewallPolicy(__filename)).status).to.equal('compared');
      expect(post.secondCall.args[1]).to.deep.equal({
        file1: '/etc/fwcloud/custom-policy.sh',
        file2: '/etc/fwcloud/fwcloud-not-installed.sh',
      });
      expect(get.notCalled).to.be.true;
    });
    it('reports when an upload failure leaves the temporary path unknown', async () => {
      sinon.stub(axios, 'post').rejects(new Error('connection lost'));
      expect(await agent.compareCurrentFirewallPolicy(__filename)).to.deep.equal({
        status: 'failed',
        error: 'connection lost',
        cleanupError: 'Unable to determine the temporary policy path for cleanup',
      });
    });
    it('reports a missing installed script from the upload without requesting a diff', async () => {
      const post = sinon.stub(axios, 'post').rejects({
        isAxiosError: true,
        response: { status: 400, data: { message: 'Installed policy script not found' } },
      });
      const remove = sinon.stub(axios, 'delete');
      expect(await agent.compareCurrentFirewallPolicy(__filename)).to.deep.equal({
        status: 'installed_script_missing',
      });
      expect(post.calledOnce).to.be.true;
      expect(remove.notCalled).to.be.true;
    });

    it('reports comparison and cleanup failures separately', async () => {
      const post = sinon.stub(axios, 'post');
      post
        .onFirstCall()
        .resolves({ status: 200, data: { path: '/etc/fwcloud/fwcloud-not-installed.sh' } });
      post.onSecondCall().rejects(new Error('diff failed'));
      sinon.stub(axios, 'delete').rejects(new Error('cleanup failed'));
      expect(await agent.compareCurrentFirewallPolicy(__filename)).to.deep.equal({
        status: 'failed',
        error: 'diff failed',
        cleanupError: 'cleanup failed',
      });
    });
    it('uploads, compares and removes the temporary policy', async () => {
      const uploadAndDiff = sinon.stub(axios, 'post');
      uploadAndDiff
        .onFirstCall()
        .resolves({ status: 200, data: { path: '/etc/fwcloud/fwcloud-not-installed.sh' } });
      uploadAndDiff.onSecondCall().resolves({ status: 200, data: { diff: 'difference' } });
      const remove = sinon.stub(axios, 'delete').resolves({ status: 200 });
      expect(await agent.compareCurrentFirewallPolicy(__filename)).to.deep.equal({
        status: 'compared',
        diff: 'difference',
        cleanupError: null,
      });
      expect(uploadAndDiff.secondCall.args[1]).to.deep.equal({
        file1: '/etc/fwcloud/fwcloud.sh',
        file2: '/etc/fwcloud/fwcloud-not-installed.sh',
      });
      expect(remove.firstCall.args[1].data).to.deep.equal({
        file: '/etc/fwcloud/fwcloud-not-installed.sh',
      });
    });

    it('retains the comparison when temporary policy deletion fails', async () => {
      const uploadAndDiff = sinon.stub(axios, 'post');
      uploadAndDiff
        .onFirstCall()
        .resolves({ status: 200, data: { path: '/etc/fwcloud/fwcloud-not-installed.sh' } });
      uploadAndDiff.onSecondCall().resolves({ status: 200, data: { diff: '' } });
      sinon.stub(axios, 'delete').rejects(new Error('cleanup failed'));
      expect(await agent.compareCurrentFirewallPolicy(__filename)).to.deep.equal({
        status: 'compared',
        diff: '',
        cleanupError: 'cleanup failed',
      });
    });
    it('returns the backup reported by a coordinated installation', async () => {
      sinon
        .stub(agent as any, 'createPolicyWebSocket')
        .resolves({ id: 'ws-id', waitForCompletion: async () => true });
      sinon.stub(axios, 'post').resolves({
        data: {
          backup_name: 'fwcloud-20261116123045.sh',
          script_path: '/etc/fwcloud/fwcloud.sh',
        },
      });
      const result = await agent.installCoordinatedFirewallPolicy(
        __filename,
        'fwcloud-20261116123045.sh',
      );
      expect(result).to.deep.equal({
        backupName: 'fwcloud-20261116123045.sh',
        scriptPath: '/etc/fwcloud/fwcloud.sh',
      });
    });

    it('requests recovery of the exact backup from the agent', async () => {
      sinon
        .stub(agent as any, 'createPolicyWebSocket')
        .resolves({ id: 'ws-id', waitForCompletion: async () => true });
      const stub = sinon.stub(axios, 'post').resolves({ data: '' });
      await agent.recoverFirewallPolicy({
        backupName: 'fwcloud-20261116123045.sh',
        scriptPath: '/etc/fwcloud/fwcloud.sh',
      });
      expect(stub.firstCall.args[0]).to.equal('http://host:0/api/v1/fwcloud_script/recover');
      expect(stub.firstCall.args[1]).to.deep.equal({
        backup_name: 'fwcloud-20261116123045.sh',
        script_path: '/etc/fwcloud/fwcloud.sh',
        ws_id: 'ws-id',
      });
    });

    it('reports that no previous policy was backed up', async () => {
      sinon
        .stub(agent as any, 'createPolicyWebSocket')
        .resolves({ id: 'ws-id', waitForCompletion: async () => true });
      sinon.stub(axios, 'post').resolves({ data: { backup_name: null, script_path: null } });

      const result = await agent.installCoordinatedFirewallPolicy(
        __filename,
        'fwcloud-20261116123045.sh',
      );

      expect(result).to.equal(null);
    });

    it('should retrieve the policy script history from the agent', async () => {
      const history = [
        {
          path: '/etc/fwcloud/fwcloud.sh',
          compilation_date: '2026-11-18 09:30:00',
          installation_date: '2026-11-18 09:31:00',
        },
      ];
      const stub = sinon.stub(axios, 'get').resolves({ status: 200, data: history });

      expect(await agent.getFirewallPolicyScriptHistory()).to.deep.equal(history);
      expect(stub.firstCall.args[0]).to.equal('http://host:0/api/v1/fwcloud_script/history');
    });

    it('should retrieve content and compare selected policy scripts through the agent', async () => {
      const stub = sinon.stub(axios, 'post');
      stub.onFirstCall().resolves({ status: 200, data: { content: '#!/bin/sh\n' } });
      stub.onSecondCall().resolves({ status: 200, data: { diff: '1c1\n' } });

      expect(await agent.getFirewallPolicyScriptContent('/etc/fwcloud/fwcloud.sh')).to.deep.equal({
        content: '#!/bin/sh\n',
      });
      expect(
        await agent.compareFirewallPolicyScripts(
          '/etc/fwcloud/fwcloud.sh',
          '/etc/fwcloud/fwcloud-20261118090000.sh',
        ),
      ).to.deep.equal({ diff: '1c1\n' });

      expect(stub.firstCall.args[0]).to.equal('http://host:0/api/v1/fwcloud_script/content');
      expect(stub.firstCall.args[1]).to.deep.equal({ file: '/etc/fwcloud/fwcloud.sh' });
      expect(stub.secondCall.args[0]).to.equal('http://host:0/api/v1/fwcloud_script/diff');
      expect(stub.secondCall.args[1]).to.deep.equal({
        file1: '/etc/fwcloud/fwcloud.sh',
        file2: '/etc/fwcloud/fwcloud-20261118090000.sh',
      });
    });
  });

  describe('OpenVPN client config directory', () => {
    it('should request directory creation with ownership and permissions', async () => {
      const stub = sinon.stub(axios, 'put').resolves({ status: 200 });

      await agent.ensureOpenVPNClientConfigDir('/etc/openvpn/ccd', 'nogroup');

      expect(stub.calledOnce).to.be.true;
      expect(stub.firstCall.args[0]).to.equal('http://host:0/api/v1/openvpn/dirs/ensure');
      expect(stub.firstCall.args[1]).to.deep.equal({
        dir: '/etc/openvpn/ccd',
        owner: 'root',
        group: 'nogroup',
        mode: '750',
      });
    });

    it('should request empty directory removal', async () => {
      const stub = sinon.stub(axios, 'delete').resolves({ status: 200 });

      await agent.removeOpenVPNClientConfigDirIfEmpty('/etc/openvpn/ccd');

      expect(stub.calledOnce).to.be.true;
      expect(stub.firstCall.args[0]).to.equal('http://host:0/api/v1/openvpn/dirs/remove-empty');
      expect(stub.firstCall.args[1].data).to.deep.equal({ dir: '/etc/openvpn/ccd' });
    });
  });

  describe('installPlugin', () => {
    it('should send generic plugin parameters to the agent', async () => {
      const postStub = sinon.stub(axios, 'post').resolves({ status: 200 });
      sinon.stub(agent as any, 'createPluginWebSocket').resolves('ws-id');

      await agent.installPlugin('suricata', true, undefined, {
        pluginParams: ['ens18', 'OINKCODE'],
      });

      expect(postStub.calledOnce).to.be.true;
      expect(postStub.firstCall.args[0]).to.equal('http://host:0/api/v1/plugin');
      expect(postStub.firstCall.args[1]).to.deep.equal({
        name: 'suricata',
        action: 'enable',
        ws_id: 'ws-id',
        server_cn: null,
        plugin_params: ['ens18', 'OINKCODE'],
      });
    });

    it('should keep plugin parameters nullable when they are not provided', async () => {
      const postStub = sinon.stub(axios, 'post').resolves({ status: 200 });
      sinon.stub(agent as any, 'createPluginWebSocket').resolves('ws-id');

      await agent.installPlugin('geoip', true);

      expect(postStub.calledOnce).to.be.true;
      expect(postStub.firstCall.args[1]).to.deep.equal({
        name: 'geoip',
        action: 'enable',
        ws_id: 'ws-id',
        server_cn: null,
        plugin_params: null,
      });
    });
  });

  describe('OpenVPN status sampling', () => {
    it('should send sampling configuration to the agent', async () => {
      const stub = sinon.stub(axios, 'put').resolves({ status: 200, data: { accepted: true } });

      await agent.syncOpenVPNStatusSampling({
        statusFiles: [
          {
            path: '/run/openvpn/server.status',
            samplingInterval: 30,
            requestMaxLines: 1000,
            cacheMaxSize: 10485760,
          },
        ],
      });

      expect(stub.calledOnce).to.be.true;
      expect(stub.firstCall.args[0]).to.equal('http://host:0/api/v1/openvpn/status/sampling');
      expect(stub.firstCall.args[1]).to.deep.equal({
        status_files: [
          {
            path: '/run/openvpn/server.status',
            sampling_interval: 30,
            request_max_lines: 1000,
            cache_max_size: 10485760,
          },
        ],
      });
    });

    it('should read sampling state from the agent', async () => {
      const stub = sinon.stub(axios, 'get').resolves({
        status: 200,
        data: {
          accepted: true,
          status_files: [
            {
              path: '/run/openvpn/server.status',
              sampling_interval: 30,
              request_max_lines: 1000,
              cache_max_size: 10485760,
            },
          ],
        },
      });

      const state = await agent.getOpenVPNStatusSamplingState();

      expect(stub.calledOnce).to.be.true;
      expect(stub.firstCall.args[0]).to.equal('http://host:0/api/v1/openvpn/status/sampling');
      expect(state).to.deep.eq({
        accepted: true,
        statusFiles: [
          {
            path: '/run/openvpn/server.status',
            samplingInterval: 30,
            requestMaxLines: 1000,
            cacheMaxSize: 10485760,
          },
        ],
      });
    });
  });

  describe('CrowdSec error mapping', () => {
    it('should map Local API reachability errors to safe HTTP responses', () => {
      const error = crowdSecAgentErrorToHttpException('CROWDSEC_LAPI_UNAVAILABLE');
      const unreachableError = crowdSecAgentErrorToHttpException('CROWDSEC_LAPI_UNREACHABLE');
      const unresolvedHostError = crowdSecAgentErrorToHttpException(
        'CROWDSEC_LAPI_HOST_UNRESOLVABLE',
      );
      const refusedError = crowdSecAgentErrorToHttpException('CROWDSEC_LAPI_CONNECTION_REFUSED');
      const timeoutError = crowdSecAgentErrorToHttpException('CROWDSEC_LAPI_CONNECTION_TIMEOUT');
      const connectionError = crowdSecAgentErrorToHttpException('CROWDSEC_LAPI_CONNECTION_FAILED');

      expect(error.status).to.equal(422);
      expect(error.message).to.equal('CrowdSec Local API is unavailable');
      expect(unreachableError.status).to.equal(422);
      expect(unreachableError.message).to.equal('CrowdSec Local API is unreachable');
      expect(unresolvedHostError.status).to.equal(422);
      expect(unresolvedHostError.message).to.equal('CrowdSec Local API host cannot be resolved');
      expect(refusedError.status).to.equal(422);
      expect(refusedError.message).to.equal('CrowdSec Local API connection was refused');
      expect(timeoutError.status).to.equal(504);
      expect(timeoutError.message).to.equal('CrowdSec Local API connection timed out');
      expect(connectionError.status).to.equal(422);
      expect(connectionError.message).to.equal('CrowdSec Local API connection failed');
    });

    it('should not expose unknown agent error messages', () => {
      const error = crowdSecAgentErrorToHttpException('CROWDSEC_UNEXPECTED_ERROR');

      expect(error.status).to.equal(502);
      expect(error.message).to.equal('CrowdSec agent request failed');
    });

    it('should preserve the safe CrowdSec package installation diagnostic', () => {
      const error = crowdSecAgentErrorToHttpException(
        'CROWDSEC_COMMAND_FAILED',
        undefined,
        'CrowdSec package installation failed during automatic CAPI registration: HTTP 403 Forbidden',
      );

      expect(error.status).to.equal(502);
      expect(error.message).to.equal(
        'CrowdSec package installation failed during automatic CAPI registration: HTTP 403 Forbidden',
      );
    });

    it('should not expose arbitrary CrowdSec command failure details', () => {
      const error = crowdSecAgentErrorToHttpException(
        'CROWDSEC_COMMAND_FAILED',
        undefined,
        'api_key: secret-value',
      );

      expect(error.status).to.equal(502);
      expect(error.message).to.equal('CrowdSec agent command failed');
    });

    it('should map collection and Console agent errors to safe HTTP responses', () => {
      const collectionError = crowdSecAgentErrorToHttpException('CROWDSEC_COLLECTION_TAINTED');
      const consoleError = crowdSecAgentErrorToHttpException('CROWDSEC_CONSOLE_INVALID_ENROLLMENT');

      expect(collectionError.status).to.equal(409);
      expect(collectionError.message).to.equal('CrowdSec collection is tainted');
      expect(consoleError.status).to.equal(422);
      expect(consoleError.message).to.equal('CrowdSec Console enrollment request is invalid');
    });

    it('should map protected local Machine errors to a conflict', () => {
      const error = crowdSecAgentErrorToHttpException('CROWDSEC_MACHINE_PROTECTED');

      expect(error.status).to.equal(409);
      expect(error.message).to.equal('The local CrowdSec LAPI Machine cannot be removed');
    });

    it('should map firewall integration errors without exposing agent details', () => {
      const error = crowdSecAgentErrorToHttpException('CROWDSEC_FIREWALL_INTEGRATION_INVALID');

      expect(error.status).to.equal(409);
      expect(error.message).to.equal('CrowdSec firewall integration is invalid');
    });
  });

  describe('CrowdSec collections', () => {
    it('should request installed collections from the agent', async () => {
      const stub = sinon.stub(axios, 'get').resolves({
        status: 200,
        data: { collections: [] },
      });

      const response = await agent.getCrowdSecCollections(true);

      expect(stub.calledOnce).to.be.true;
      expect(stub.firstCall.args[0]).to.equal('http://host:0/api/v1/crowdsec/collections');
      expect(stub.firstCall.args[1].params).to.deep.equal({ installed: true });
      expect(response).to.deep.equal({ collections: [] });
    });

    it('should send one collection name for installation', async () => {
      const stub = sinon.stub(axios, 'post').resolves({
        status: 200,
        data: {
          operation: 'install',
          collection: 'crowdsecurity/nginx',
          processed_collections: ['crowdsecurity/nginx'],
          skipped_collections: [],
          message: 'Collection installed',
        },
      });

      await agent.installCrowdSecCollection('crowdsecurity/nginx');

      expect(stub.calledOnce).to.be.true;
      expect(stub.firstCall.args[0]).to.equal('http://host:0/api/v1/crowdsec/collections/install');
      expect(stub.firstCall.args[1]).to.deep.equal({ name: 'crowdsecurity/nginx' });
    });

    it('should send one collection name for removal', async () => {
      const stub = sinon.stub(axios, 'post').resolves({
        status: 200,
        data: {
          operation: 'remove',
          collection: 'crowdsecurity/nginx',
          processed_collections: ['crowdsecurity/nginx'],
          skipped_collections: [],
          message: 'Collection removed',
        },
      });

      await agent.removeCrowdSecCollection('crowdsecurity/nginx');

      expect(stub.calledOnce).to.be.true;
      expect(stub.firstCall.args[0]).to.equal('http://host:0/api/v1/crowdsec/collections/remove');
      expect(stub.firstCall.args[1]).to.deep.equal({ name: 'crowdsecurity/nginx' });
    });

    it('should send an empty update request to the agent', async () => {
      const stub = sinon.stub(axios, 'post').resolves({
        status: 200,
        data: {
          operation: 'update',
          processed_collections: [],
          skipped_collections: [],
          message: 'Collections updated',
        },
      });

      await agent.updateCrowdSecCollections();

      expect(stub.calledOnce).to.be.true;
      expect(stub.firstCall.args[0]).to.equal('http://host:0/api/v1/crowdsec/collections/update');
      expect(stub.firstCall.args[1]).to.deep.equal({});
    });

    it('should map managed acquisition reads, path updates and parser selection', async () => {
      const acquisition = {
        collection: 'crowdsecurity/nginx',
        file_path: '/etc/crowdsec/acquis.d/crowdsecurity-nginx.yaml',
        state: 'manual_review_required' as const,
        candidate_label_types: ['nginx', 'openresty'],
        log_paths: [],
        message: 'Manual review is required',
      };
      const getStub = sinon.stub(axios, 'get').resolves({ status: 200, data: acquisition });
      const putStub = sinon.stub(axios, 'put').resolves({
        status: 200,
        data: {
          ...acquisition,
          state: 'ready',
          label_type: 'nginx',
          candidate_label_types: [],
        },
      });

      const result = await agent.getCrowdSecCollectionAcquisition('crowdsecurity/nginx');
      await agent.updateCrowdSecCollectionAcquisition({
        name: 'crowdsecurity/nginx',
        logPaths: ['/var/log/nginx/access.log'],
      });
      await agent.selectCrowdSecCollectionAcquisitionParser({
        name: 'crowdsecurity/nginx',
        labelType: 'nginx',
      });

      expect(getStub.firstCall.args[0]).to.equal(
        'http://host:0/api/v1/crowdsec/collections/acquisition',
      );
      expect(getStub.firstCall.args[1].params).to.deep.equal({ name: 'crowdsecurity/nginx' });
      expect(result).to.deep.equal({
        collection: 'crowdsecurity/nginx',
        filePath: '/etc/crowdsec/acquis.d/crowdsecurity-nginx.yaml',
        state: 'manual_review_required',
        candidateLabelTypes: ['nginx', 'openresty'],
        logPaths: [],
        message: 'Manual review is required',
      });
      expect(putStub.firstCall.args[0]).to.equal(
        'http://host:0/api/v1/crowdsec/collections/acquisition',
      );
      expect(putStub.firstCall.args[1]).to.deep.equal({
        name: 'crowdsecurity/nginx',
        log_paths: ['/var/log/nginx/access.log'],
      });
      expect(putStub.secondCall.args[0]).to.equal(
        'http://host:0/api/v1/crowdsec/collections/acquisition/parser',
      );
      expect(putStub.secondCall.args[1]).to.deep.equal({
        name: 'crowdsecurity/nginx',
        label_type: 'nginx',
      });
    });

    it('should preserve managed acquisition path conflict details', () => {
      const error = crowdSecAgentErrorToHttpException(
        'CROWDSEC_COLLECTION_ACQUISITION_PATH_CONFLICT',
        {
          path: '/var/log/nginx/access.log',
          conflicting_file_path: '/etc/crowdsec/acquis.d/existing.yaml',
        },
      );

      expect(error.status).to.equal(409);
      expect(error.toResponse()).to.deep.include({
        errors: {
          path: '/var/log/nginx/access.log',
          conflicting_file_path: '/etc/crowdsec/acquis.d/existing.yaml',
        },
      });
    });
  });

  describe('CrowdSec Console', () => {
    it('should request Console status from the agent', async () => {
      const stub = sinon.stub(axios, 'get').resolves({
        status: 200,
        data: { state: 'connected', message: 'Connected' },
      });

      const response = await agent.getCrowdSecConsoleStatus();

      expect(stub.calledOnce).to.be.true;
      expect(stub.firstCall.args[0]).to.equal('http://host:0/api/v1/crowdsec/console/status');
      expect(response).to.deep.equal({ state: 'connected', message: 'Connected' });
    });

    it('should forward Console enrollment data using the agent contract', async () => {
      const stub = sinon.stub(axios, 'post').resolves({
        status: 200,
        data: { status: { state: 'pending_approval', message: 'Approve in Console' } },
      });

      await agent.enrollCrowdSecConsole({
        enrollmentKey: 'secret-enrollment-key',
        name: 'fwcloud',
        tags: ['fwcloud'],
      });

      expect(stub.calledOnce).to.be.true;
      expect(stub.firstCall.args[0]).to.equal('http://host:0/api/v1/crowdsec/console/enroll');
      expect(stub.firstCall.args[1]).to.deep.equal({
        enrollment_key: 'secret-enrollment-key',
        name: 'fwcloud',
        tags: ['fwcloud'],
      });
    });
  });

  describe('CrowdSec LAPI machines', () => {
    it('should request the central LAPI machine inventory', async () => {
      const machines = {
        machines: [
          {
            name: 'local-machine',
            state: 'validated',
            ip_address: '127.0.0.1',
            os: 'linux',
            last_heartbeat: '2026-10-16T10:00:00Z',
          },
        ],
      };
      const stub = sinon.stub(axios, 'get').resolves({ status: 200, data: machines });

      const response = await agent.getCrowdSecLapiMachines();

      expect(stub.calledOnce).to.be.true;
      expect(stub.firstCall.args[0]).to.equal('http://host:0/api/v1/crowdsec/lapi/machines');
      expect(response).to.deep.equal(machines);
    });

    it('should forward central LAPI machine operations using the agent contract', async () => {
      const postStub = sinon.stub(axios, 'post').resolves({ status: 200, data: {} });
      const deleteStub = sinon.stub(axios, 'delete').resolves({ status: 200, data: {} });

      await agent.configureCrowdSecCentralLapi('0.0.0.0:8080');
      await agent.validateCrowdSecLapiMachine('fwcloud-machine-01');
      await agent.removeCrowdSecLapiMachine('fwcloud-machine-01');

      expect(postStub.callCount).to.equal(2);
      expect(postStub.firstCall.args[0]).to.equal(
        'http://host:0/api/v1/crowdsec/lapi/central/configure',
      );
      expect(postStub.firstCall.args[1]).to.deep.equal({ listen_uri: '0.0.0.0:8080' });
      expect(postStub.secondCall.args[0]).to.equal(
        'http://host:0/api/v1/crowdsec/lapi/machines/fwcloud-machine-01/validate',
      );
      expect(deleteStub.firstCall.args[0]).to.equal(
        'http://host:0/api/v1/crowdsec/lapi/machines/fwcloud-machine-01',
      );
    });

    it('should install a remote CrowdSec machine with the direct LAPI contract', async () => {
      const stub = sinon.stub(axios, 'post').resolves({ status: 200, data: {} });

      await agent.installCrowdSecMachine({
        machineName: 'fwcloud-machine-01',
        lapiUrl: 'http://192.0.2.10:8080',
      });

      expect(stub.firstCall.args[0]).to.equal('http://host:0/api/v1/crowdsec/install');
      expect(stub.firstCall.args[1]).to.deep.equal({
        mode: 'machine',
        machine_name: 'fwcloud-machine-01',
        lapi_url: 'http://192.0.2.10:8080',
      });
    });

    it('should normalize CrowdSec Bouncer connection metadata without exposing extra fields', async () => {
      const getStub = sinon.stub(axios, 'get').resolves({
        status: 200,
        data: {
          bouncers: [
            {
              name: 'remote-bouncer',
              type: 'api-key',
              ip_address: '192.0.2.10',
              os: 'linux',
              revoked: false,
              last_pull: '2026-11-04T10:00:00Z',
              api_key: 'must-not-leak',
            },
          ],
        },
      });

      const bouncers = await agent.getCrowdSecBouncers();

      expect(getStub.firstCall.args[0]).to.equal('http://host:0/api/v1/crowdsec/bouncers');
      expect(bouncers).to.deep.equal({
        bouncers: [
          {
            name: 'remote-bouncer',
            type: 'api-key',
            ip_address: '192.0.2.10',
            os: 'linux',
            revoked: false,
            last_pull: '2026-11-04T10:00:00Z',
          },
        ],
      });
    });

    it('should activate a remote Machine with a dedicated progress websocket', async () => {
      const postStub = sinon.stub(axios, 'post').resolves({ status: 200, data: {} });
      sinon.stub(agent as any, 'createCrowdSecWebSocket').resolves('crowdsec-ws-id');

      await agent.activateCrowdSecMachine(
        {
          machineName: 'fwcloud-machine-01',
          localRemediation: true,
          backend: 'nftables',
          bouncerApiKey: 'bouncer-secret',
        },
        new EventEmitter(),
      );

      expect(postStub.firstCall.args[0]).to.equal(
        'http://host:0/api/v1/crowdsec/lapi/machines/activate',
      );
      expect(postStub.firstCall.args[1]).to.deep.equal({
        machine_name: 'fwcloud-machine-01',
        local_remediation: true,
        backend: 'nftables',
        bouncer_api_key: 'bouncer-secret',
        ws_id: 'crowdsec-ws-id',
      });
      expect(postStub.firstCall.args[2].timeout).to.equal(0);
    });
  });

  describe('CrowdSec progress communication', () => {
    let postStub: sinon.SinonStub;

    beforeEach(() => {
      postStub = sinon.stub(axios, 'post').resolves({ status: 200, data: { steps: [] } });
      sinon.stub(agent as any, 'createCrowdSecWebSocket').resolves('crowdsec-ws-id');
    });

    it('should request CrowdSec installation with a dedicated progress websocket', async () => {
      await agent.installCrowdSec(new EventEmitter());

      const post = postStub.firstCall;
      expect(post.args[0]).to.equal('http://host:0/api/v1/crowdsec/install');
      expect(post.args[1]).to.deep.equal({ ws_id: 'crowdsec-ws-id' });
      expect(post.args[2].timeout).to.equal(0);
    });

    it('should forward the selected CrowdSec Firewall Bouncer backend', async () => {
      await agent.installCrowdSec(new EventEmitter(), 'nftables');

      const post = postStub.firstCall;
      expect(post.args[0]).to.equal('http://host:0/api/v1/crowdsec/install');
      expect(post.args[1]).to.deep.equal({ backend: 'nftables', ws_id: 'crowdsec-ws-id' });
    });

    it('should keep CrowdSec installation requests working without a progress channel', async () => {
      await agent.installCrowdSec();

      const post = postStub.firstCall;
      expect((agent as any).createCrowdSecWebSocket.called).to.be.false;
      expect(post.args[0]).to.equal('http://host:0/api/v1/crowdsec/install');
      expect(post.args[1]).to.deep.equal({});
      expect(post.args[2].timeout).to.equal((agent as any).config.timeout);
    });

    it('should request Firewall Bouncer installation with a dedicated progress websocket', async () => {
      await agent.installCrowdSecBouncer(new EventEmitter());

      const post = postStub.firstCall;
      expect(post.args[0]).to.equal('http://host:0/api/v1/crowdsec/bouncer/install');
      expect(post.args[1]).to.deep.equal({ ws_id: 'crowdsec-ws-id' });
    });

    it('should preserve uninstall confirmation when requesting progress', async () => {
      await agent.uninstallCrowdSec(true, new EventEmitter());

      const post = postStub.firstCall;
      expect(post.args[0]).to.equal('http://host:0/api/v1/crowdsec/uninstall');
      expect(post.args[1]).to.deep.equal({ confirm: true, ws_id: 'crowdsec-ws-id' });
    });

    it('should request Firewall Bouncer removal with dedicated progress', async () => {
      await agent.uninstallCrowdSecBouncer(true, new EventEmitter());

      const post = postStub.firstCall;
      expect(post.args[0]).to.equal('http://host:0/api/v1/crowdsec/bouncer/uninstall');
      expect(post.args[1]).to.deep.equal({ confirm: true, ws_id: 'crowdsec-ws-id' });
    });

    it('should redact API and enrollment keys from CrowdSec progress output', () => {
      const message = 'api_key: secret-key\nenrollment_key="enrollment-secret"';

      expect(sanitizeCrowdSecProgressMessage(message)).to.equal(
        'api_key: [REDACTED]\nenrollment_key=[REDACTED]',
      );
    });

    it('should parse and redact typed CrowdSec progress messages', () => {
      expect(
        parseCrowdSecProgressMessage('{"message_type":"success","message":"api_key: secret-key"}'),
      ).to.deep.equal({
        message_type: 'success',
        message: 'api_key: [REDACTED]',
      });
    });

    it('should preserve package output and malformed progress messages as legacy lines', () => {
      expect(parseCrowdSecProgressMessage('Reading package lists...')).to.equal(undefined);
      expect(parseCrowdSecProgressMessage('{"message_type":"unknown","message":"test"}')).to.equal(
        undefined,
      );
    });

    it('should map each typed CrowdSec progress message to its Socket.IO type', () => {
      for (const type of ['info', 'success', 'warning', 'error']) {
        const payload = crowdSecProgressPayload(
          `{"message_type":"${type}","message":"CrowdSec progress"}`,
        );

        expect(payload.type).to.equal(type);
        expect(payload.message).to.equal('CrowdSec progress');
      }
    });

    it('should keep legacy package output and malformed messages as safe command output', () => {
      const packageOutput = crowdSecProgressPayload('Reading package lists...');
      const malformedMessage = crowdSecProgressPayload('api_key: legacy-secret {');

      expect(packageOutput.type).to.equal('ssh_cmd_output');
      expect(malformedMessage.type).to.equal('ssh_cmd_output');
      expect(malformedMessage.message).to.equal('api_key: [REDACTED] {');
    });
  });

  describe('CrowdSec Firewall Bouncer statistics', () => {
    const sample = {
      collected_at: '2026-10-20T10:00:00.000Z',
      policy_generation: 2,
      ipv4_input: { packets: 10, bytes: 1000 },
      ipv4_forward: { packets: 20, bytes: 2000 },
      ipv6_input: { packets: 30, bytes: 3000 },
      ipv6_forward: { packets: 40, bytes: 4000 },
      addresses: [{ address: '192.0.2.1', packets: 50, bytes: 5000 }],
    };

    it('should retrieve and consume cached samples from the agent', async () => {
      const getStub = sinon.stub(axios, 'get').resolves({
        status: 200,
        data: { state: 'available', samples: [sample] },
      });
      const putStub = sinon.stub(axios, 'put').resolves({
        status: 200,
        data: { state: 'available', samples: [sample] },
      });

      const statistics = await agent.getCrowdSecFirewallBouncerStatistics();
      const consumedStatistics = await agent.takeCrowdSecFirewallBouncerStatistics();

      expect(getStub.firstCall.args[0]).to.equal(
        'http://host:0/api/v1/crowdsec/bouncer/statistics',
      );
      expect(putStub.firstCall.args[0]).to.equal(
        'http://host:0/api/v1/crowdsec/bouncer/statistics/samples',
      );
      expect(putStub.firstCall.args[1]).to.deep.equal({});
      expect(statistics).to.deep.equal({
        state: 'available',
        samples: [
          {
            collectedAt: sample.collected_at,
            policyGeneration: sample.policy_generation,
            ipv4Input: sample.ipv4_input,
            ipv4Forward: sample.ipv4_forward,
            ipv6Input: sample.ipv6_input,
            ipv6Forward: sample.ipv6_forward,
            addresses: sample.addresses,
          },
        ],
      });
      expect(consumedStatistics).to.deep.equal(statistics);
    });

    it('should read and update sampling configuration through the agent', async () => {
      const getStub = sinon.stub(axios, 'get').resolves({
        status: 200,
        data: {
          enabled: true,
          sampling_interval: 30,
          request_max_samples: 1000,
          cache_max_size: 10485760,
        },
      });
      const putStub = sinon.stub(axios, 'put').resolves({ status: 200 });

      const sampling = await agent.getCrowdSecFirewallBouncerStatisticsSampling();
      await agent.updateCrowdSecFirewallBouncerStatisticsSampling(sampling);

      expect(getStub.firstCall.args[0]).to.equal(
        'http://host:0/api/v1/crowdsec/bouncer/statistics/sampling',
      );
      expect(sampling).to.deep.equal({
        enabled: true,
        samplingInterval: 30,
        requestMaxSamples: 1000,
        cacheMaxSize: 10485760,
      });
      expect(putStub.firstCall.args[0]).to.equal(
        'http://host:0/api/v1/crowdsec/bouncer/statistics/sampling',
      );
      expect(putStub.firstCall.args[1]).to.deep.equal({
        enabled: true,
        sampling_interval: 30,
        request_max_samples: 1000,
        cache_max_size: 10485760,
      });
    });
  });

  describe('Firewall policy installation', () => {
    it('does not send CrowdSec parameters for a policy without remediation', async () => {
      const append = sinon.spy(FormData.prototype, 'append');
      sinon.stub(axios, 'post').resolves({ status: 200, data: '' });
      sinon.stub(agent as any, 'createPolicyWebSocket').resolves({
        id: 'policy-ws-id',
        cancel: sinon.spy(),
        waitForCompletion: async () => true,
      });
      expect(await agent.installFirewallPolicy(__filename)).to.equal('DONE');
      expect(append.calledWith('crowdsec_backend')).to.be.false;
      expect(append.calledWith('crowdsec_reset_statistics')).to.be.false;
    });

    it('keeps the coordinated backup when the statistics reset fails', async () => {
      sinon.stub(agent as any, 'createPolicyWebSocket').resolves({
        id: 'policy-ws-id',
        cancel: sinon.spy(),
        waitForCompletion: async () => true,
      });
      sinon.stub(axios, 'post').resolves({
        status: 200,
        data: {
          backup_name: 'fwcloud-20261116123045.sh',
          script_path: '/etc/fwcloud/fwcloud.sh',
          crowdsec: { statistics_reset: 'failed' },
        },
      });
      const events = new EventEmitter();
      const messages: Array<{ type: string; message: string }> = [];
      events.on('message', (message) => messages.push(message));
      const backup = await agent.installCoordinatedFirewallPolicy(
        __filename,
        'fwcloud-20261116123045.sh',
        events,
        true,
      );
      expect(backup?.backupName).to.equal('fwcloud-20261116123045.sh');
      expect(
        messages.some(
          (message) => message.type === 'warning' && message.message.includes('statistics'),
        ),
      ).to.be.true;
    });

    it('retries an individual policy without CrowdSec options when the agent rejects them', async () => {
      const cancel = sinon.spy();
      const sockets = sinon.stub(agent as any, 'createPolicyWebSocket');
      sockets.onFirstCall().resolves({ id: 'first', cancel, waitForCompletion: async () => true });
      sockets
        .onSecondCall()
        .resolves({ id: 'second', cancel: sinon.spy(), waitForCompletion: async () => true });
      const post = sinon.stub(axios, 'post');
      post.onFirstCall().rejects({
        isAxiosError: true,
        response: { status: 400, data: { message: 'Not allowed parameter in request' } },
      });
      post.onSecondCall().resolves({ status: 200, data: '' });
      const events = new EventEmitter();
      const legacy = sinon.spy();
      events.on('policy_legacy_installation', legacy);
      expect(await agent.installFirewallPolicy(__filename, events, true)).to.equal('DONE');
      expect(cancel.calledOnce && sockets.calledTwice && post.calledTwice && legacy.calledOnce).to
        .be.true;
      const first = post.firstCall.args[1] as any;
      const second = post.secondCall.args[1] as any;
      expect(
        first._streams.some(
          (part: unknown) =>
            typeof part === 'string' && part.includes('name="crowdsec_reset_statistics"'),
        ),
      ).to.be.true;
      expect(
        second._streams.some(
          (part: unknown) =>
            typeof part === 'string' && part.includes('name="crowdsec_reset_statistics"'),
        ),
      ).to.be.false;
      for (const form of [first, second]) {
        expect(
          form._streams.filter(
            (part: unknown) => typeof part === 'string' && part.includes('name="ws_id"'),
          ),
        ).to.have.length(1);
      }
    });

    it('does not retry unrelated individual policy errors', async () => {
      sinon.stub(agent as any, 'createPolicyWebSocket').resolves({
        id: 'stream',
        cancel: sinon.spy(),
        waitForCompletion: async () => true,
      });
      const post = sinon.stub(axios, 'post').rejects({
        isAxiosError: true,
        message: 'forbidden',
        response: { status: 403, data: {} },
      });
      await expect(agent.installFirewallPolicy(__filename, undefined, true)).to.be.rejected;
      expect(post.calledOnce).to.equal(true);
    });

    it('should activate the prepared CrowdSec Bouncer through its dedicated route', async () => {
      const post = sinon.stub(axios, 'post').resolves({
        status: 200,
        data: { message: 'CrowdSec Firewall Bouncer enabled and restarted' },
      });
      await agent.enableAndRestartCrowdSecBouncer();
      expect(post.firstCall.args[0]).to.equal(
        'http://host:0/api/v1/crowdsec/bouncer/enable-restart',
      );
    });

    it('should reject an unexpected Bouncer activation response', async () => {
      sinon.stub(axios, 'post').resolves({ status: 200, data: {} });
      await expect(agent.enableAndRestartCrowdSecBouncer()).to.be.rejectedWith(
        'Unexpected CrowdSec Firewall Bouncer activation response',
      );
    });

    it('should report a failed statistics reset without failing the policy installation', async () => {
      sinon.stub(axios, 'post').resolves({
        status: 200,
        data: { crowdsec: { statistics_reset: 'failed' } },
      });
      sinon.stub(agent as any, 'createPolicyWebSocket').resolves({
        id: 'policy-ws-id',
        waitForCompletion: async () => true,
      });
      const progress = new EventEmitter();
      const messages: any[] = [];
      progress.on('message', (message) => messages.push(message));
      expect(await agent.installFirewallPolicy(__filename, progress, true)).to.equal('DONE');
      expect(
        messages.some(
          (message) => message.type === 'warning' && message.message.includes('statistics'),
        ),
      ).to.be.true;
    });

    it('should request a CrowdSec statistics reset without forwarding a backend', async () => {
      const append = sinon.spy(FormData.prototype, 'append');
      sinon.stub(axios, 'post').resolves({ status: 200, data: '' });
      const legacyWebSocket = sinon.stub(agent as any, 'createWebSocket');
      const policyWebSocket = sinon.stub(agent as any, 'createPolicyWebSocket').resolves({
        id: 'policy-ws-id',
        waitForCompletion: async () => true,
      });

      await agent.installFirewallPolicy('src/communications/communication.ts', undefined, true);

      expect(append.calledWith('crowdsec_reset_statistics', 'true')).to.be.true;
      expect(append.calledWith('crowdsec_backend')).to.be.false;
      expect(policyWebSocket.calledOnce).to.be.true;
      expect(legacyWebSocket.notCalled).to.be.true;
      const websocketFields = append.getCalls().filter((call) => call.args[0] === 'ws_id');
      expect(websocketFields).to.have.lengthOf(1);
      expect(websocketFields[0].args[1]).to.equal('policy-ws-id');
    });
  });

  describe('CrowdSec operations', () => {
    it('should forward collection list filters and mutations to the agent', async () => {
      const getStub = sinon.stub(axios, 'get').resolves({ status: 200, data: { collections: [] } });
      const postStub = sinon.stub(axios, 'post').resolves({ status: 200, data: {} });

      await agent.getCrowdSecCollections(true);
      await agent.installCrowdSecCollection('crowdsecurity/sshd');
      await agent.removeCrowdSecCollection('crowdsecurity/sshd');
      await agent.updateCrowdSecCollections();

      expect(getStub.firstCall.args[0]).to.equal('http://host:0/api/v1/crowdsec/collections');
      expect(getStub.firstCall.args[1].params).to.deep.equal({ installed: true });
      expect(postStub.firstCall.args).to.include(
        'http://host:0/api/v1/crowdsec/collections/install',
      );
      expect(postStub.firstCall.args[1]).to.deep.equal({ name: 'crowdsecurity/sshd' });
      expect(postStub.secondCall.args).to.include(
        'http://host:0/api/v1/crowdsec/collections/remove',
      );
      expect(postStub.thirdCall.args).to.include(
        'http://host:0/api/v1/crowdsec/collections/update',
      );
    });

    it('should map Console enrollment data without exposing it in request paths', async () => {
      const postStub = sinon.stub(axios, 'post').resolves({ status: 200, data: {} });

      await agent.enrollCrowdSecConsole({
        enrollmentKey: 'enrollment-key',
        name: 'fwcloud',
        tags: ['fwcloud'],
      });

      expect(postStub.firstCall.args[0]).to.equal('http://host:0/api/v1/crowdsec/console/enroll');
      expect(postStub.firstCall.args[1]).to.deep.equal({
        enrollment_key: 'enrollment-key',
        name: 'fwcloud',
        tags: ['fwcloud'],
      });
    });

    it('should map decision and alert filters to the agent query format', async () => {
      const getStub = sinon.stub(axios, 'get').resolves({ status: 200, data: {} });

      await agent.getCrowdSecDecisions({
        limit: 10,
        decisionType: 'ban',
        value: '14.',
        origin: 'CAPI',
      });
      await agent.getCrowdSecAlerts({ decisionType: 'ban', scenario: 'http:scan' });

      expect(getStub.firstCall.args[0]).to.equal('http://host:0/api/v1/crowdsec/decisions');
      expect(getStub.firstCall.args[1].params).to.include({
        limit: 10,
        decision_type: 'ban',
        value: '14.',
        origin: 'CAPI',
      });
      expect(getStub.secondCall.args[0]).to.equal('http://host:0/api/v1/crowdsec/alerts');
      expect(getStub.secondCall.args[1].params).to.include({ type: 'ban', scenario: 'http:scan' });
    });

    it('should forward decision and bouncer mutations to their agent routes', async () => {
      const postStub = sinon.stub(axios, 'post').resolves({ status: 200, data: {} });
      const deleteStub = sinon.stub(axios, 'delete').resolves({ status: 200, data: {} });

      await agent.flushCrowdSecDecisions(true);
      await agent.deleteCrowdSecDecision('123');
      await agent.registerCrowdSecBouncer('remote-bouncer');
      await agent.removeCrowdSecBouncer('remote-bouncer');

      expect(postStub.firstCall.args[0]).to.equal('http://host:0/api/v1/crowdsec/decisions/flush');
      expect(postStub.firstCall.args[1]).to.deep.equal({ confirm: true });
      expect(deleteStub.firstCall.args[0]).to.equal('http://host:0/api/v1/crowdsec/decisions/123');
      expect(postStub.secondCall.args[0]).to.equal(
        'http://host:0/api/v1/crowdsec/bouncers/register',
      );
      expect(deleteStub.secondCall.args[0]).to.equal(
        'http://host:0/api/v1/crowdsec/bouncers/remote-bouncer',
      );
    });
  });
});
