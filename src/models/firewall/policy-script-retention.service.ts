import * as fs from 'fs-extra';
import path from 'path';
import { Service } from '../../fonaments/services/service';
import { EventEmitter } from 'events';
import moment from 'moment';
import { E_ALREADY_LOCKED, Mutex, tryAcquire } from 'async-mutex';
import {
  Communication,
  PolicyScriptCleanupUnavailableError,
} from '../../communications/communication';
import { HttpException } from '../../fonaments/exceptions/http/http-exception';
import { ProgressInfoPayload, ProgressWarningPayload } from '../../sockets/messages/socket-message';

export type PolicyScriptRetentionConfig = {
  value: number;
  unit: 'days' | 'months' | 'years';
};

export type PolicyScriptCleanupNode = {
  firewallId: number;
  firewallName: string;
  communication: Communication<unknown>;
};

export type PolicyScriptCleanupResult = {
  firewallId: number;
  status: 'completed' | 'connection_failed' | 'failed';
  deleted_count: number | null;
};

export function policyScriptCleanupCutoff(config: PolicyScriptRetentionConfig, now: Date): Date {
  if (
    !Number.isSafeInteger(config?.value) ||
    config.value < 1 ||
    config.value > 2147483647 ||
    !['days', 'months', 'years'].includes(config.unit)
  ) {
    throw new Error('Invalid policy script retention configuration');
  }
  const cutoff = moment.utc(now).subtract(config.value, config.unit).millisecond(0);
  if (!cutoff.isValid() || cutoff.year() < 0 || cutoff.year() > 9999) {
    throw new Error('Invalid policy script retention cutoff');
  }
  return cutoff.toDate();
}

function isConnectionFailure(error: unknown): boolean {
  const candidate = error as { code?: string; message?: string; response?: unknown };
  if (candidate?.response) return false;
  return (
    /^(ECONN|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|ERR_NETWORK)/.test(
      candidate?.code || '',
    ) ||
    /^(SSH_ERROR\(|ECONNABORTED:|ECONNREFUSED:|ECONNRESET:|ETIMEDOUT:|EPROTO:)/.test(
      candidate?.message || '',
    )
  );
}

export class PolicyScriptRetentionService extends Service {
  private readonly cleanupMutex = new Mutex();
  private get configFile(): string {
    return path.join(this._app.config.get('policy.script_retention.data_dir'), 'config.json');
  }

  public async getConfig(): Promise<PolicyScriptRetentionConfig> {
    try {
      return await fs.readJson(this.configFile);
    } catch (error) {
      if (error.code === 'ENOENT') return { value: 1, unit: 'years' };
      throw error;
    }
  }

  public async updateConfig(
    config: PolicyScriptRetentionConfig,
  ): Promise<PolicyScriptRetentionConfig> {
    await fs.ensureDir(path.dirname(this.configFile));
    await fs.writeJson(this.configFile, config);
    return config;
  }

  public async cleanup(
    nodes: PolicyScriptCleanupNode[],
    events: EventEmitter,
    cluster: boolean,
  ): Promise<PolicyScriptCleanupResult[]> {
    try {
      return await tryAcquire(this.cleanupMutex).runExclusive(async () => {
        const cutoff = policyScriptCleanupCutoff(await this.getConfig(), new Date());
        events.emit('message', new ProgressInfoPayload('Starting policy script cleanup'));
        const results: PolicyScriptCleanupResult[] = [];
        for (const node of nodes) {
          const send = (payload: object) =>
            events.emit('message', { ...payload, firewall_id: node.firewallId });
          if (cluster)
            send(
              new ProgressInfoPayload(`Starting policy script cleanup on '${node.firewallName}'`),
            );
          try {
            const count = await node.communication.cleanupFirewallPolicyScripts(cutoff);
            results.push({
              firewallId: node.firewallId,
              status: 'completed',
              deleted_count: count,
            });
            send(
              new ProgressInfoPayload(
                `Deleted ${count} policy script backups on '${node.firewallName}'`,
              ),
            );
          } catch (error) {
            const connectionFailure = isConnectionFailure(error);
            results.push({
              firewallId: node.firewallId,
              status: connectionFailure ? 'connection_failed' : 'failed',
              deleted_count: null,
            });
            if (error instanceof PolicyScriptCleanupUnavailableError)
              send(
                new ProgressWarningPayload(
                  `Policy script cleanup may not be available in the agent version on '${node.firewallName}'`,
                ),
              );
            else if (connectionFailure)
              send(
                new ProgressWarningPayload(
                  `Could not connect to '${node.firewallName}' for policy script cleanup`,
                ),
              );
          }
          if (cluster)
            send(
              new ProgressInfoPayload(`Finished policy script cleanup on '${node.firewallName}'`),
            );
        }
        events.emit('message', new ProgressInfoPayload('Policy script cleanup finished'));
        return results;
      });
    } catch (error) {
      if (error === E_ALREADY_LOCKED)
        throw new HttpException('Policy script cleanup is already running', 409);
      throw error;
    }
  }
}
