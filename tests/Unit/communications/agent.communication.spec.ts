/*
    Copyright 2022 SOLTECSIS SOLUCIONES TECNOLOGICAS, SLU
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
  openPolicyAgentProgress,
  parseAgentProgressMessage,
} from '../../../src/communications/agent.communication';
import axios from 'axios';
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
    it('retries a rejected backup parameter once using a new stream and form', async () => {
      const cancel = sinon.spy();
      const firstWait = sinon.spy(async () => true);
      const sockets = sinon.stub(agent as any, 'createPolicyWebSocket');
      sockets.onFirstCall().resolves({ id: 'first', cancel, waitForCompletion: firstWait });
      sockets
        .onSecondCall()
        .resolves({ id: 'second', cancel: sinon.spy(), waitForCompletion: async () => true });
      const post = sinon.stub(axios, 'post');
      post.onFirstCall().rejects({
        isAxiosError: true,
        response: { status: 400, data: { message: 'Not allowed parameter in request' } },
      });
      post.onSecondCall().resolves({ data: '' });
      const events = new EventEmitter();
      const legacy = sinon.spy();
      events.on('policy_legacy_installation', legacy);
      expect(
        await agent.installCoordinatedFirewallPolicy(
          __filename,
          'fwcloud-20261116123045.sh',
          events,
        ),
      ).to.equal(null);
      expect(cancel.calledOnce).to.equal(true);
      expect(firstWait.called).to.equal(false);
      expect(sockets.calledTwice && post.calledTwice && legacy.calledOnce).to.equal(true);
      const firstForm = post.firstCall.args[1] as any;
      const secondForm = post.secondCall.args[1] as any;
      expect(firstForm).not.to.equal(secondForm);
      expect(
        firstForm._streams.some(
          (part: unknown) => typeof part === 'string' && part.includes('name="backup_name"'),
        ),
      ).to.equal(true);
      expect(
        secondForm._streams.some(
          (part: unknown) => typeof part === 'string' && part.includes('name="backup_name"'),
        ),
      ).to.equal(false);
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
});
