import sinon from 'sinon';
import { EventEmitter } from 'events';
import { expect } from '../../../mocha/global-setup';
import {
  Communication,
  PolicyInstallationError,
} from '../../../../src/communications/communication';
import { installClusterPolicy } from '../../../../src/models/firewall/cluster-policy-installer';

describe('cluster policy installation', () => {
  const backup = { backupName: 'fwcloud-20261123120000.sh', scriptPath: '/etc/fwcloud/fwcloud.sh' };

  function node(firewallId: number) {
    const install = sinon.stub().resolves(backup);
    const recover = sinon.stub().resolves();
    return {
      firewallId,
      install,
      recover,
      communication: {
        installCoordinatedFirewallPolicy: install,
        recoverFirewallPolicy: recover,
      } as unknown as Communication<unknown>,
    };
  }

  it('installs all nodes in order without recovery on success', async () => {
    const first = node(1);
    const second = node(2);
    const result = await installClusterPolicy([first, second], '/tmp/fwcloud.sh');

    expect(result.success).to.equal(true);
    expect(first.install.calledBefore(second.install)).to.equal(true);
    expect(first.recover.called).to.equal(false);
    expect(second.recover.called).to.equal(false);
  });

  it('requests a statistics reset only for nodes that need it', async () => {
    const first = { ...node(1), resetCrowdSecStatistics: true };
    const second = node(2);
    await installClusterPolicy([first, second], '/tmp/fwcloud.sh');
    expect(first.install.firstCall.args[3]).to.equal(true);
    expect(second.install.firstCall.args[3]).to.equal(undefined);
  });

  it('tracks a legacy CrowdSec fallback on its node without reporting unavailable recovery', async () => {
    const first = { ...node(1), legacyPolicyInstallation: false };
    const second = { ...node(2), legacyPolicyInstallation: false };
    const events = new EventEmitter();
    const messages: Array<{ type: string; message: string; firewall_id: number }> = [];
    events.on('message', (message) => messages.push(message));
    first.install.callsFake(async (_script, _name, nodeEvents: EventEmitter) => {
      nodeEvents.emit('policy_legacy_crowdsec');
      return backup;
    });
    const result = await installClusterPolicy([first, second], '/tmp/fwcloud.sh', events);
    expect(result.success).to.equal(true);
    expect(first.legacyPolicyInstallation).to.be.true;
    expect(second.legacyPolicyInstallation).to.be.false;
    expect(
      messages.some(
        (message) =>
          message.type === 'warning' && message.message.includes('recovery is unavailable'),
      ),
    ).to.be.false;
  });

  it('waits half a second between nodes before announcing and starting the next installation', async () => {
    const clock = sinon.useFakeTimers();
    try {
      const first = node(1);
      const second = node(2);
      const events = new EventEmitter();
      const messages: Array<{ message: string }> = [];

      events.on('message', (message) => messages.push(message));
      const installation = installClusterPolicy([first, second], '/tmp/fwcloud.sh', events);

      await clock.tickAsync(499);
      expect(first.install.calledOnce).to.equal(true);
      expect(second.install.called).to.equal(false);
      expect(messages.some((message) => message.message.includes("node '2'"))).to.equal(false);

      await clock.tickAsync(1);
      await installation;

      expect(second.install.calledOnce).to.equal(true);
      expect(messages.some((message) => message.message.includes("node '2'"))).to.equal(true);
    } finally {
      clock.restore();
    }
  });

  it('identifies nodes by name in progress messages', async () => {
    const first = { ...node(42), firewallName: 'Node Alpha' };
    const events = new EventEmitter();
    const messages: Array<{ message: string }> = [];
    events.on('message', (message) => messages.push(message));
    await installClusterPolicy([first], '/tmp/fwcloud.sh', events);
    expect(messages[0].message).to.equal("Installing firewall policy on node 'Node Alpha'");
  });

  it('reports success after node output and preserves node identity', async () => {
    const first = { ...node(42), firewallName: 'Node Alpha' };
    const events = new EventEmitter();
    const messages: Array<{ type: string; message: string; firewall_id: number }> = [];
    events.on('message', (message) => messages.push(message));
    let finish: (value: typeof backup) => void;
    first.install.callsFake((_script, _name, nodeEvents: EventEmitter) => {
      nodeEvents.emit('message', { type: 'ssh_cmd_output', message: 'last line' });
      return new Promise((resolve) => (finish = resolve));
    });
    const installation = installClusterPolicy([first], '/tmp/fwcloud.sh', events);
    expect(messages.some((message) => message.type === 'success')).to.be.false;
    finish(backup);
    await installation;
    expect(messages.map((message) => message.firewall_id)).to.deep.equal([42, 42, 42]);
    expect(messages[1].message).to.equal('last line');
    expect(messages[2].type).to.equal('success');
    expect(messages[2].message).to.equal(
      "Firewall policy for cluster node 'Node Alpha' installed successfully",
    );
  });

  it('preserves an arbitrary supplied order and waits for each node before starting the next', async () => {
    const first = node(30);
    const second = node(10);
    const third = node(20);
    let finishFirst: (value: typeof backup) => void;
    first.install.returns(new Promise((resolve) => (finishFirst = resolve)));

    const installation = installClusterPolicy([first, second, third], '/tmp/fwcloud.sh');
    expect(first.install.calledOnce).to.be.true;
    expect(second.install.called || third.install.called).to.be.false;
    finishFirst(backup);
    const result = await installation;

    expect(first.install.calledBefore(second.install)).to.be.true;
    expect(second.install.calledBefore(third.install)).to.be.true;
    expect(result.nodes.map((item) => item.firewallId)).to.deep.equal([30, 10, 20]);
  });

  it('recovers the correct backups and skips pending nodes in a reordered installation', async () => {
    const first = node(30);
    const second = node(10);
    const failing = node(20);
    const pending = node(5);
    const firstBackup = {
      backupName: 'fwcloud-20261123120001.sh',
      scriptPath: '/first/fwcloud.sh',
    };
    const secondBackup = {
      backupName: 'fwcloud-20261123120002.sh',
      scriptPath: '/second/fwcloud.sh',
    };
    first.install.resolves(firstBackup);
    second.install.resolves(secondBackup);
    failing.install.rejects(new PolicyInstallationError('failed', 'restored', new Error('failed')));

    const result = await installClusterPolicy([first, second, failing, pending], '/tmp/fwcloud.sh');

    expect(result.nodes.map((item) => item.firewallId)).to.deep.equal([30, 10, 20, 5]);
    expect(first.recover.calledOnceWithExactly(firstBackup, sinon.match.any)).to.be.true;
    expect(second.recover.calledOnceWithExactly(secondBackup, sinon.match.any)).to.be.true;
    expect(failing.recover.called || pending.install.called || pending.recover.called).to.be.false;
    expect(result.nodes[3].installation).to.equal('pending');
  });

  it('recovers completed nodes once and leaves pending nodes untouched', async () => {
    const first = node(1);
    const second = node(2);
    const pending = node(3);
    second.install.rejects(new PolicyInstallationError('failed', 'restored', new Error('failed')));
    const result = await installClusterPolicy([first, second, pending], '/tmp/fwcloud.sh');
    expect(result.success).to.be.false;
    expect(first.recover.calledOnceWithExactly(backup, sinon.match.any)).to.be.true;
    expect(second.recover.called || pending.install.called || pending.recover.called).to.be.false;
    expect(result.nodes.map((item) => item.recovery)).to.deep.equal([
      'restored',
      'restored',
      'not_needed',
    ]);
  });

  it('distinguishes confirmed legacy installation failure from unknown recovery outcomes', async () => {
    const failing = node(1);
    const pending = node(2);
    const events = new EventEmitter();
    const states: any[] = [];
    events.on('policy_node_state', (state) => states.push(state));
    failing.install.rejects(
      new PolicyInstallationError(
        'Command exit status not 0',
        'unavailable',
        new Error('failed'),
        'failed',
      ),
    );
    const result = await installClusterPolicy([failing, pending], '/tmp/fwcloud.sh', events);
    expect(result.nodes[0]).to.include({ installation: 'failed', recovery: 'unavailable' });
    expect(states).to.deep.include({
      firewall_id: 1,
      action: 'installation',
      state: 'finished',
      outcome: 'failed',
    });
    expect(states).to.deep.include({
      firewall_id: 1,
      action: 'recovery',
      state: 'finished',
      outcome: 'unavailable',
    });
    expect(pending.install.called).to.equal(false);
  });

  it('warns for an installed legacy node and reports its recovery unavailable after a later failure', async () => {
    const legacy = { ...node(1), firewallName: 'legacy' };
    const failing = node(2);
    const pending = node(3);
    const events = new EventEmitter();
    const messages: any[] = [];
    events.on('message', (message) => messages.push(message));
    legacy.install.callsFake(async (_script, _name, nodeEvents: EventEmitter) => {
      nodeEvents.emit('policy_legacy_installation');
      return null;
    });
    failing.install.rejects(new PolicyInstallationError('failed', 'restored', new Error('failed')));
    const result = await installClusterPolicy(
      [legacy, failing, pending],
      '/tmp/fwcloud.sh',
      events,
    );
    expect(
      messages.some(
        (message) =>
          message.type === 'warning' &&
          message.firewall_id === 1 &&
          message.message.includes("'legacy'"),
      ),
    ).to.equal(true);
    expect(result.success).to.equal(false);
    expect(result.nodes[0]).to.include({ installation: 'installed', recovery: 'unavailable' });
    expect(legacy.recover.called || pending.install.called).to.equal(false);
  });

  it('emits ordered node state transitions during installation and recovery', async () => {
    const first = node(1);
    const failing = node(2);
    const pending = node(3);
    const events = new EventEmitter();
    const states: any[] = [];
    events.on('policy_node_state', (state) => states.push(state));
    failing.install.callsFake(async (_script, _name, nodeEvents: EventEmitter) => {
      nodeEvents.emit('policy_phase_start', { phase: 'restore' });
      nodeEvents.emit('policy_phase_start', { phase: 'restore_start' });
      throw new PolicyInstallationError('failed', 'restored', new Error('failed'));
    });
    await installClusterPolicy([first, failing, pending], '/tmp/fwcloud.sh', events);
    expect(states).to.deep.equal([
      { firewall_id: 1, action: 'installation', state: 'started' },
      { firewall_id: 1, action: 'installation', state: 'finished', outcome: 'installed' },
      { firewall_id: 2, action: 'installation', state: 'started' },
      { firewall_id: 2, action: 'installation', state: 'finished', outcome: 'failed' },
      { firewall_id: 2, action: 'recovery', state: 'started' },
      { firewall_id: 2, action: 'recovery', state: 'finished', outcome: 'restored' },
      { firewall_id: 1, action: 'recovery', state: 'started' },
      { firewall_id: 1, action: 'recovery', state: 'finished', outcome: 'restored' },
    ]);
    expect(pending.install.called).to.be.false;
  });

  it('filters only the redundant recovery message for previously installed nodes', async () => {
    const first = { ...node(1), firewallName: 'Node Alpha' };
    const failing = node(2);
    const events = new EventEmitter();
    const messages: Array<{ type: string; message: string; firewall_id: number }> = [];
    const phases: unknown[] = [];
    events.on('message', (message) => messages.push(message));
    events.on('policy_phase_start', (phase) => phases.push(phase));
    first.recover.callsFake(async (_backup, nodeEvents: EventEmitter) => {
      nodeEvents.emit('message', { type: 'info', message: 'Restoring previous firewall policy.' });
      nodeEvents.emit('message', { type: 'info', message: 'Restoring previous firewall policy' });
      nodeEvents.emit('policy_phase_start', { phase: 'restore_start' });
      nodeEvents.emit('message', { type: 'ssh_cmd_output', message: 'policy output' });
      nodeEvents.emit('message', { type: 'info', message: 'Previous policy restored.' });
      nodeEvents.emit('message', { type: 'error', message: 'Restoring previous firewall policy.' });
    });
    failing.install.callsFake(async (_script, _name, nodeEvents: EventEmitter) => {
      nodeEvents.emit('message', { type: 'info', message: 'Restoring previous firewall policy.' });
      throw new PolicyInstallationError('failed', 'restored', new Error('failed'));
    });

    const result = await installClusterPolicy([first, failing], '/tmp/fwcloud.sh', events);

    expect(result.nodes[0].recovery).to.equal('restored');
    expect(messages.some((message) => message.message === 'Restoring previous firewall policy')).to
      .be.false;
    expect(
      messages.filter((message) => message.message === 'Restoring previous firewall policy.'),
    ).to.deep.equal([
      { type: 'info', message: 'Restoring previous firewall policy.', firewall_id: 2 },
      { type: 'error', message: 'Restoring previous firewall policy.', firewall_id: 1 },
    ]);
    expect(
      messages.some(
        (message) =>
          message.message === "Restoring previous firewall policy on node 'Node Alpha'" &&
          message.firewall_id === 1,
      ),
    ).to.be.true;
    expect(
      messages.some((message) => message.message === 'policy output' && message.firewall_id === 1),
    ).to.be.true;
    expect(
      messages.some(
        (message) => message.message === 'Previous policy restored.' && message.firewall_id === 1,
      ),
    ).to.be.true;
    expect(phases).to.deep.equal([{ phase: 'restore_start', firewall_id: 1 }]);
  });

  it('reports a node failure and waits one second before recovering completed nodes', async () => {
    const clock = sinon.useFakeTimers();
    try {
      const first = node(1);
      const failing = node(2);
      const events = new EventEmitter();
      const messages: Array<{ type: string; message: string }> = [];
      events.on('message', (message) => messages.push(message));
      failing.install.rejects(new Error('node unavailable'));

      const installation = installClusterPolicy([first, failing], '/tmp/fwcloud.sh', events);
      await clock.tickAsync(500);
      await clock.tickAsync(999);
      expect(
        messages.some(
          (message) => message.type === 'error' && message.message.includes("node '2'"),
        ),
      ).to.be.true;
      expect(first.recover.called).to.be.false;
      expect(messages.some((message) => message.message.includes('Restoring previous'))).to.be
        .false;

      await clock.tickAsync(1);
      await installation;
      expect(first.recover.calledOnce).to.be.true;
      const failureIndex = messages.findIndex(
        (message) => message.type === 'error' && message.message.includes("node '2'"),
      );
      const recoveryIndex = messages.findIndex((message) =>
        message.message.includes('Restoring previous'),
      );
      expect(failureIndex).to.be.lessThan(recoveryIndex);
    } finally {
      clock.restore();
    }
  });

  it('continues recovery after an error and reports missing backups', async () => {
    const first = node(1);
    const second = node(2);
    const third = node(3);
    const failing = node(4);
    first.install.resolves(null);
    second.recover.rejects(new Error('connection lost'));
    failing.install.rejects(
      new PolicyInstallationError('failed', 'unavailable', new Error('failed')),
    );
    const result = await installClusterPolicy([first, second, third, failing], '/tmp/fwcloud.sh');
    expect(result.nodes.map((item) => item.recovery)).to.deep.equal([
      'unavailable',
      'unknown',
      'restored',
      'unavailable',
    ]);
    expect(first.recover.called).to.be.false;
    expect(second.recover.calledOnce && third.recover.calledOnce).to.be.true;
  });

  it('leaves all later nodes pending when the first installation fails', async () => {
    const first = node(1);
    const second = node(2);
    first.install.rejects(new PolicyInstallationError('failed', 'restored', new Error('failed')));
    const result = await installClusterPolicy([first, second], '/tmp/fwcloud.sh');
    expect(result.nodes[1].installation).to.equal('pending');
    expect(first.recover.called || second.install.called).to.be.false;
  });

  it('recovers every completed node when the last installation fails', async () => {
    const first = node(1);
    const second = node(2);
    const last = node(3);
    last.install.rejects(new PolicyInstallationError('failed', 'restored', new Error('failed')));
    await installClusterPolicy([first, second, last], '/tmp/fwcloud.sh');

    expect(first.recover.calledOnce).to.equal(true);
    expect(second.recover.calledOnce).to.equal(true);
    expect(last.recover.called).to.equal(false);
  });
});
