import { EventEmitter } from 'events';
import {
  Communication,
  CrowdSecFirewallBackend,
  PolicyInstallationBackup,
  PolicyInstallationError,
  PolicyRecoveryStatus,
} from '../../communications/communication';
import {
  ProgressErrorPayload,
  ProgressInfoPayload,
  ProgressSuccessPayload,
} from '../../sockets/messages/socket-message';

export type ClusterPolicyNode = {
  firewallId: number;
  firewallName?: string;
  communication: Communication<unknown>;
  crowdSecBackend?: CrowdSecFirewallBackend;
};

export type ClusterPolicyNodeResult = {
  firewallId: number;
  installation: 'pending' | 'installed' | 'failed' | 'unknown';
  recovery: 'not_needed' | PolicyRecoveryStatus;
};

export type ClusterPolicyResult = {
  success: boolean;
  nodes: ClusterPolicyNodeResult[];
};

function backupName(): string {
  const timestamp = new Date()
    .toISOString()
    .replace(/[-:TZ.]/g, '')
    .slice(0, 14);
  return `fwcloud-${timestamp}.sh`;
}

function nodeProgress(
  events: EventEmitter,
  firewallId: number,
  filterRecoveryMessage = false,
): EventEmitter {
  const nodeEvents = new EventEmitter();
  nodeEvents.on('message', (message) => {
    if (
      filterRecoveryMessage &&
      message.type === 'info' &&
      message.message === 'Restoring previous firewall policy.'
    )
      return;
    events.emit('message', { ...message, firewall_id: firewallId });
  });
  nodeEvents.on('policy_stream_unconfirmed', () => events.emit('policy_stream_unconfirmed'));
  for (const event of ['policy_phase_start', 'policy_phase_end']) {
    nodeEvents.on(event, (phase) => events.emit(event, { ...phase, firewall_id: firewallId }));
  }
  return nodeEvents;
}

export async function installClusterPolicy(
  nodes: ClusterPolicyNode[],
  scriptPath: string,
  events: EventEmitter = new EventEmitter(),
): Promise<ClusterPolicyResult> {
  if (!nodes.length || new Set(nodes.map((node) => node.firewallId)).size !== nodes.length) {
    throw new Error('A cluster installation requires unique nodes');
  }
  const results: ClusterPolicyNodeResult[] = nodes.map(({ firewallId }) => ({
    firewallId,
    installation: 'pending',
    recovery: 'not_needed',
  }));
  const installed: Array<{
    node: ClusterPolicyNode;
    result: ClusterPolicyNodeResult;
    backup: PolicyInstallationBackup | null;
  }> = [];

  for (let index = 0; index < nodes.length; index++) {
    if (index > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, 500));
    }
    const node = nodes[index];
    const result = results[index];
    const nodeEvents = nodeProgress(events, node.firewallId);
    const nodeName = node.firewallName || String(node.firewallId);
    nodeEvents.emit(
      'message',
      new ProgressInfoPayload(`Installing firewall policy on node '${nodeName}'`),
    );
    try {
      const backup = await node.communication.installCoordinatedFirewallPolicy(
        scriptPath,
        backupName(),
        nodeEvents,
        node.crowdSecBackend,
      );
      result.installation = 'installed';
      installed.push({ node, result, backup });
      nodeEvents.emit(
        'message',
        new ProgressSuccessPayload(
          `Firewall policy for cluster node '${nodeName}' installed successfully`,
        ),
      );
    } catch (error) {
      result.installation =
        error instanceof PolicyInstallationError && error.recoveryStatus !== 'unknown'
          ? 'failed'
          : 'unknown';
      result.recovery = error instanceof PolicyInstallationError ? error.recoveryStatus : 'unknown';
      nodeEvents.emit(
        'message',
        new ProgressErrorPayload(`Firewall policy installation failed on node '${nodeName}'.`),
      );

      if (installed.some((previous) => previous.backup)) {
        await new Promise<void>((resolve) => setTimeout(resolve, 1000));
      }

      for (const previous of installed) {
        if (!previous.backup) {
          previous.result.recovery = 'unavailable';
          continue;
        }
        const previousEvents = nodeProgress(events, previous.node.firewallId, true);
        const previousName = previous.node.firewallName || String(previous.node.firewallId);
        previousEvents.emit(
          'message',
          new ProgressInfoPayload(`Restoring previous firewall policy on node '${previousName}'`),
        );
        try {
          await previous.node.communication.recoverFirewallPolicy(previous.backup, previousEvents);
          previous.result.recovery = 'restored';
        } catch {
          previous.result.recovery = 'unknown';
          previousEvents.emit(
            'message',
            new ProgressErrorPayload(
              `Firewall policy recovery could not be confirmed on node '${previousName}'.`,
            ),
          );
        }
      }
      return { success: false, nodes: results };
    }
  }

  return { success: true, nodes: results };
}
