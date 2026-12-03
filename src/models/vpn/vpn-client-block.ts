import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { DataSource } from 'typeorm';
import { AgentCommunication } from '../../communications/agent.communication';
import Query from '../../database/Query';
import { HttpException } from '../../fonaments/exceptions/http/http-exception';
import { ProgressInfoPayload } from '../../sockets/messages/socket-message';
import { PgpHelper } from '../../utils/pgp';
import { Firewall, FirewallInstallCommunication } from '../firewall/Firewall';
import { IPSec } from './ipsec/IPSec';
import { OpenVPN } from './openvpn/OpenVPN';
import type { VPNProtocol } from './vpn-clients-export';
import { WireGuard } from './wireguard/WireGuard';

interface BlockRequest {
  fwcloud: number;
  client: number;
  firewall: number;
  protocol: VPNProtocol;
  blocked: boolean;
  sshuser?: string;
  sshpass?: string;
}

interface OperationContext {
  sessionId: string;
  operationId: string;
  pgp?: ConstructorParameters<typeof PgpHelper>[0];
}

interface Operation {
  id: string;
  client: number;
  blocked: boolean;
  targets: number[];
  applied: Set<number>;
  fingerprint?: string;
  expires: number;
  running: boolean;
  saved: boolean;
}

interface ClientConfig {
  firewall: number;
  serverId: number;
  cn: string;
  directory: string;
  filename: string;
}

const blockOptions = {
  openvpn: { name: 'disable', scope: 0 },
  wireguard: { name: '<<disable>>', scope: 4 },
  ipsec: { name: '<<disable>>', scope: 7 },
} as const;
const operationTTL = 15 * 60 * 1000;

export class VPNClientBlockService {
  private readonly operations = new Map<string, Operation>();

  async apply(
    source: DataSource,
    request: BlockRequest,
    context: OperationContext,
    channel: EventEmitter,
  ): Promise<boolean> {
    const { fwcloud, protocol, client, blocked, firewall } = request;
    if (!Object.prototype.hasOwnProperty.call(blockOptions, protocol)) {
      throw new HttpException('Unsupported VPN protocol', 400);
    }

    const [config]: ClientConfig[] = await source.query(
      `SELECT VPN.firewall, PARENT.id AS serverId, CRT.cn,
              PARENT.install_dir AS directory, PARENT.install_name AS filename
         FROM ${protocol} VPN
         JOIN firewall FW ON FW.id = VPN.firewall
         JOIN ${protocol} PARENT ON PARENT.id = VPN.${protocol} AND PARENT.firewall = VPN.firewall
         JOIN crt CRT ON CRT.id = VPN.crt AND CRT.type = 1
         JOIN crt SERVER_CRT ON SERVER_CRT.id = PARENT.crt AND SERVER_CRT.type = 2
        WHERE VPN.id = ? AND FW.fwcloud = ?`,
      [client, fwcloud],
    );
    if (!config) throw new HttpException('VPN client not found', 404);

    const firewalls = source.manager.getRepository(Firewall);
    const owner = await firewalls.findOneBy({ id: config.firewall, fwCloudId: fwcloud });
    if (!owner) throw new HttpException('VPN firewall not found', 404);
    const targets = owner.clusterId
      ? await firewalls.findBy({ clusterId: owner.clusterId, fwCloudId: fwcloud })
      : [owner];
    const target = targets.find(({ id }) => id === firewall);
    if (!target) throw new HttpException('Invalid VPN firewall target', 400);

    // WireGuard and IPsec clients on this server share a generated configuration.
    const key = `${fwcloud}:${protocol}:${config.serverId}`;
    const id = `${context.sessionId}:${context.operationId}`;
    const targetIds = targets.map((node) => node.id).sort((a, b) => a - b);
    const now = Date.now();
    for (const [operationKey, value] of this.operations) {
      if (!value.running && value.expires <= now) this.operations.delete(operationKey);
    }
    let operation = this.operations.get(key);
    if (operation?.running) throw new HttpException('A VPN change is already in progress', 409);
    if (!operation || operation.id !== id) {
      operation = {
        id,
        client,
        blocked,
        targets: targetIds,
        applied: new Set(),
        expires: now + operationTTL,
        running: false,
        saved: false,
      };
      this.operations.set(key, operation);
    } else if (
      operation.client !== client ||
      operation.blocked !== blocked ||
      operation.targets.join(',') !== targetIds.join(',')
    ) {
      throw new HttpException('The VPN operation or its targets changed; start it again', 409);
    }
    if (operation.saved) return true;

    operation.running = true;
    try {
      const { directory, filename, content } = await this.render(request, config);
      const fingerprint = createHash('sha256')
        .update(JSON.stringify([directory, filename, content.replace(/^# Generated: .*\n/m, '')]))
        .digest('hex');
      if (operation.fingerprint && operation.fingerprint !== fingerprint) {
        throw new HttpException('The VPN configuration changed; start the operation again', 409);
      }

      if (!operation.applied.has(firewall)) {
        await this.deploy(target, request, context, { directory, filename, content }, channel);
        operation.fingerprint = fingerprint;
        operation.applied.add(firewall);
      }

      if (operation.applied.size !== operation.targets.length) return false;
      try {
        await this.save(source, request, config);
      } catch {
        throw new HttpException(
          'The firewall applied the VPN configuration but FWCloud could not confirm the save. Verify the state before retrying.',
          409,
        );
      }
      operation.saved = true;
      return true;
    } finally {
      operation.running = false;
      operation.expires = Date.now() + operationTTL;
    }
  }

  private async render(request: BlockRequest, config: ClientConfig) {
    const { client, fwcloud, protocol, blocked } = request;
    const dbCon = new Query();
    if (protocol === 'openvpn') {
      const ccd = (await OpenVPN.getOptData(dbCon, config.serverId, 'client-config-dir')) as {
        arg: string;
      } | null;
      if (!ccd?.arg || !config.cn) throw new HttpException('OpenVPN CCD path not found', 400);
      const dump = (await OpenVPN.dumpCfg(dbCon, fwcloud, client, blocked)) as { ccd: string };
      return { directory: ccd.arg, filename: config.cn, content: dump.ccd };
    }

    if (!config.directory || !config.filename) {
      throw new HttpException('VPN installation directory or file name not found', 400);
    }
    const override = { clientId: client, blocked };
    const dump = (
      protocol === 'wireguard'
        ? await WireGuard.dumpCfg(dbCon, config.serverId, override)
        : await IPSec.dumpCfg(dbCon, config.serverId, override)
    ) as { cfg: string };
    return { directory: config.directory, filename: config.filename, content: dump.cfg };
  }

  private async deploy(
    target: Firewall,
    request: BlockRequest,
    context: OperationContext,
    candidate: { directory: string; filename: string; content: string },
    channel: EventEmitter,
  ) {
    const { protocol } = request;
    const { directory, filename, content } = candidate;
    const files = [{ name: filename, content }];
    const instance = filename.replace(/\.conf$/, '');
    if (protocol === 'wireguard' && !/^[a-zA-Z0-9_-]+$/.test(instance)) {
      throw new HttpException('Invalid WireGuard service name', 400);
    }
    const service = protocol === 'wireguard' ? `wg-quick@${instance}` : 'strongswan-starter';
    const openVPN = protocol === 'openvpn';

    let uploaded = false;
    let applying = false;
    try {
      let credentials: { sshuser?: string; sshpassword?: string };
      const viaSSH = target.install_communication === FirewallInstallCommunication.SSH;
      if (viaSSH) {
        const pgp = new PgpHelper(context.pgp);
        credentials = {
          sshuser: request.sshuser ? await pgp.decrypt(request.sshuser) : undefined,
          sshpassword: request.sshpass ? await pgp.decrypt(request.sshpass) : undefined,
        };
      }
      const communication = await target.getCommunication(credentials);
      const agent = viaSSH ? null : (communication as AgentCommunication);
      if (!openVPN && agent) await agent.checkVPNReloadSupport();

      applying = true;
      if (openVPN) await communication.installOpenVPNClientConfigs(directory, files, channel);
      else if (protocol === 'wireguard')
        await communication.installWireGuardServerConfigs(directory, files, channel);
      else await communication.installIPSecServerConfigs(directory, files, channel);
      uploaded = true;

      if (!openVPN) {
        channel.emit('message', new ProgressInfoPayload(`Reloading ${service}\n`));
        if (agent) await agent.reloadVPNService(service);
        else await communication.systemctlManagement('reload', service);
      }
    } catch (error) {
      const message = error?.message ?? '';
      if (uploaded || (applying && /timeout|ETIMEDOUT|ECONNRESET|socket hang up/i.test(message))) {
        throw new HttpException(
          `Could not confirm the VPN change on ${target.name}. Verify the firewall before retrying.`,
          409,
        );
      }
      if (error instanceof HttpException && error.status === 501) {
        throw new HttpException(
          `The agent on ${target.name} does not support verified VPN reload`,
          501,
        );
      }
      const reason = message.match(
        /^(SSH_ERROR\((?:client-authentication|client-socket|client-timeout)\)|ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|EPROTO|ApiKeyNotFound|ApiKeyNotValid|NotAllowedIP|DirNotFound)/,
      )?.[0];
      throw new HttpException(reason ?? `Could not apply the VPN change on ${target.name}`, 502);
    }
  }

  private async save(source: DataSource, request: BlockRequest, config: ClientConfig) {
    const { protocol, client, blocked } = request;
    const { name, scope } = blockOptions[protocol];
    await source.transaction(async (manager) => {
      const [row] = await manager.query(
        `SELECT id FROM ${protocol} WHERE id = ? AND ${protocol} = ? AND firewall = ? FOR UPDATE`,
        [client, config.serverId, config.firewall],
      );
      if (!row) throw new Error('VPN client changed during deployment');
      if (blocked) {
        const [options] = await manager.query(
          `SELECT COUNT(CASE WHEN name = ? THEN 1 END) AS existing,
                  COALESCE(MAX(\`order\`), 0) + 1 AS nextOrder
             FROM ${protocol}_opt WHERE ${protocol} = ?`,
          [name, client],
        );
        if (!Number(options.existing)) {
          await manager.query(
            `INSERT INTO ${protocol}_opt (${protocol}, name, arg, comment, ipobj, scope, \`order\`)
             VALUES (?, ?, '', '', NULL, ?, ?)`,
            [client, name, scope, options.nextOrder],
          );
        }
      } else {
        await manager.query(`DELETE FROM ${protocol}_opt WHERE ${protocol} = ? AND name = ?`, [
          client,
          name,
        ]);
      }
      await manager.query(
        `UPDATE ${protocol} SET status = status & ~1, installed_at = NOW() WHERE id = ?`,
        [client],
      );
    });
  }
}
