/*!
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

import { EventEmitter } from 'events';
import { PolicyScriptCleanupUnavailableError } from '../../../../src/communications/communication';
import sinon from 'sinon';
import { expect, testSuite } from '../../../mocha/global-setup';
import { HttpException } from '../../../../src/fonaments/exceptions/http/http-exception';
import {
  PolicyScriptRetentionService,
  policyScriptCleanupCutoff,
} from '../../../../src/models/firewall/policy-script-retention.service';

describe('Policy script retention cleanup', () => {
  let service: PolicyScriptRetentionService;

  beforeEach(async () => {
    service = await testSuite.app.getService<PolicyScriptRetentionService>(
      PolicyScriptRetentionService.name,
    );
    sinon.stub(service, 'getConfig').resolves({ value: 1, unit: 'years' });
  });
  afterEach(() => sinon.restore());

  it('calculates calendar cutoffs in UTC and truncates fractions of seconds', () => {
    expect(
      policyScriptCleanupCutoff(
        { value: 1, unit: 'months' },
        new Date('2024-03-31T12:15:00.999Z'),
      ).toISOString(),
    ).to.equal('2024-02-29T12:15:00.000Z');
    expect(
      policyScriptCleanupCutoff(
        { value: 1, unit: 'years' },
        new Date('2024-02-29T12:15:00Z'),
      ).toISOString(),
    ).to.equal('2023-02-28T12:15:00.000Z');
    expect(
      policyScriptCleanupCutoff(
        { value: 2, unit: 'days' },
        new Date('2026-03-30T00:00:00Z'),
      ).toISOString(),
    ).to.equal('2026-03-28T00:00:00.000Z');
  });

  it('rejects invalid retention configurations before attempting cleanup', async () => {
    (service.getConfig as sinon.SinonStub).resolves({ value: 0, unit: 'years' });
    const cleanup = sinon.stub().resolves(1);
    const nodes = [
      {
        firewallId: 1,
        firewallName: 'node',
        communication: { cleanupFirewallPolicyScripts: cleanup } as any,
      },
    ];
    await expect(service.cleanup(nodes, new EventEmitter(), false)).to.be.rejectedWith(
      'Invalid policy script retention configuration',
    );
    expect(cleanup.called).to.equal(false);
    (service.getConfig as sinon.SinonStub).resolves({ value: 1, unit: 'years' });
    expect((await service.cleanup(nodes, new EventEmitter(), false))[0].deleted_count).to.equal(1);
  });

  it('reports an operation failure without treating it as a connection warning', async () => {
    const cleanup = sinon.stub().rejects(new Error('Invalid agent response'));
    const nodes = [
      {
        firewallId: 1,
        firewallName: 'node',
        communication: { cleanupFirewallPolicyScripts: cleanup } as any,
      },
    ];
    const events = new EventEmitter();
    const messages: any[] = [];
    events.on('message', (message) => messages.push(message));
    expect(await service.cleanup(nodes, events, false)).to.deep.equal([
      { firewallId: 1, status: 'failed', deleted_count: null },
    ]);
    expect(messages.some((message) => message.type === 'warning')).to.equal(false);
  });

  it('continues across nodes and reports connection failures without inventing counts', async () => {
    const calls = [
      sinon.stub().resolves(2),
      sinon.stub().rejects(Object.assign(new Error('offline'), { code: 'ECONNREFUSED' })),
      sinon.stub().resolves(0),
    ];
    const nodes = calls.map((cleanup, index) => ({
      firewallId: index + 1,
      firewallName: `node-${index + 1}`,
      communication: { cleanupFirewallPolicyScripts: cleanup } as any,
    }));
    const events = new EventEmitter();
    const progress: any[] = [];
    events.on('message', (message) => progress.push(message));
    const result = await service.cleanup(nodes, events, true);
    expect(result).to.deep.equal([
      { firewallId: 1, status: 'completed', deleted_count: 2 },
      { firewallId: 2, status: 'connection_failed', deleted_count: null },
      { firewallId: 3, status: 'completed', deleted_count: 0 },
    ]);
    expect(calls.map((call) => call.callCount)).to.deep.equal([1, 1, 1]);
    expect(calls[0].firstCall.args[0]).to.equal(calls[1].firstCall.args[0]);
    expect(
      progress
        .filter((message) => message.type === 'warning')
        .map((message) => message.firewall_id),
    ).to.deep.equal([2]);
  });

  it('warns about unavailable agent cleanup for individual and mixed cluster requests', async () => {
    for (const cluster of [false, true]) {
      const events = new EventEmitter();
      const messages: any[] = [];
      events.on('message', (message) => messages.push(message));
      const nodes = [
        {
          firewallId: 1,
          firewallName: 'old-agent',
          communication: {
            cleanupFirewallPolicyScripts: sinon
              .stub()
              .rejects(new PolicyScriptCleanupUnavailableError(new Error('404'))),
          } as any,
        },
        ...(cluster
          ? [
              {
                firewallId: 2,
                firewallName: 'current-agent',
                communication: { cleanupFirewallPolicyScripts: sinon.stub().resolves(2) } as any,
              },
            ]
          : []),
      ];
      const result = await service.cleanup(nodes, events, cluster);
      expect(result[0]).to.deep.equal({ firewallId: 1, status: 'failed', deleted_count: null });
      if (cluster)
        expect(result[1]).to.deep.equal({ firewallId: 2, status: 'completed', deleted_count: 2 });
      expect(
        messages
          .filter((message) => message.type === 'warning')
          .map(({ message, firewall_id }) => [message, firewall_id]),
      ).to.deep.equal([
        ["Policy script cleanup may not be available in the agent version on 'old-agent'", 1],
      ]);
    }
  });

  it('reports an agent timeout as a connection warning', async () => {
    const cleanup = sinon.stub().rejects(new HttpException('ECONNABORTED: Timeout', 400));
    const events = new EventEmitter();
    const messages: any[] = [];
    events.on('message', (message) => messages.push(message));

    expect(
      await service.cleanup(
        [
          {
            firewallId: 1,
            firewallName: 'node',
            communication: { cleanupFirewallPolicyScripts: cleanup } as any,
          },
        ],
        events,
        false,
      ),
    ).to.deep.equal([{ firewallId: 1, status: 'connection_failed', deleted_count: null }]);
    expect(
      messages.filter((message) => message.type === 'warning').map((message) => message.message),
    ).to.deep.equal(["Could not connect to 'node' for policy script cleanup"]);
  });

  it('rejects concurrent cleanup and releases the guard when it finishes', async () => {
    let release: (count: number) => void;
    const pending = new Promise<number>((resolve) => {
      release = resolve;
    });
    const cleanup = sinon.stub().returns(pending);
    const nodes = [
      {
        firewallId: 1,
        firewallName: 'node',
        communication: { cleanupFirewallPolicyScripts: cleanup } as any,
      },
    ];
    const first = service.cleanup(nodes, new EventEmitter(), false);
    await new Promise<void>((resolve) => setImmediate(resolve));
    try {
      await service.cleanup(nodes, new EventEmitter(), false);
      expect.fail('Expected a conflict');
    } catch (error) {
      expect(error.status).to.equal(409);
    } finally {
      release(1);
    }
    await first;
    cleanup.resolves(0);
    expect((await service.cleanup(nodes, new EventEmitter(), false))[0].deleted_count).to.equal(0);
  });
});
