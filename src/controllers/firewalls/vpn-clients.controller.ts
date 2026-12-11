import { Request } from 'express';
import { validate as validateUUID } from 'uuid';
import db from '../../database/database-manager';
import { Validate } from '../../decorators/validate.decorator';
import { Authorization } from '../../fonaments/authorization/policy';
import { NotFoundException } from '../../fonaments/exceptions/not-found-exception';
import { HttpException } from '../../fonaments/exceptions/http/http-exception';
import { Controller } from '../../fonaments/http/controller';
import { ResponseBuilder } from '../../fonaments/http/response-builder';
import { User } from '../../models/user/User';
import { VPNClientBlockService } from '../../models/vpn/vpn-client-block';
import { Channel } from '../../sockets/channels/channel';
import { ProgressPayload } from '../../sockets/messages/socket-message';
import fwcError from '../../utils/error_table';
import {
  exportVPNClients,
  vpnClientsToCSV,
  VPNProtocol,
} from '../../models/vpn/vpn-clients-export';

export class VPNClientsController extends Controller {
  private static readonly clientBlock = new VPNClientBlockService();

  @Validate()
  public async setBlocked(req: Request): Promise<ResponseBuilder> {
    const operationId = req.query.channel_id;
    if (typeof operationId !== 'string' || !validateUUID(operationId)) {
      throw new HttpException('Invalid VPN operation identifier', 400);
    }
    try {
      const channel = await Channel.fromRequest(req);
      const action = req.body.blocked ? 'Blocking VPN client' : 'Unblocking VPN client';
      channel.emit('message', new ProgressPayload('start', false, action));
      const confirmed = await VPNClientsController.clientBlock.apply(
        db.getSource(),
        req.body,
        { sessionId: req.sessionID, operationId, pgp: req.session.pgp },
        channel,
      );
      channel.emit('message', new ProgressPayload('end', false, action));
      return ResponseBuilder.buildResponse().status(200).body({ confirmed });
    } catch (error) {
      if (!(error instanceof HttpException)) throw error;
      return ResponseBuilder.buildResponse()
        .status(error.status)
        .body(fwcError.other(error.message));
    }
  }

  @Validate()
  public async index(req: Request): Promise<ResponseBuilder> {
    const { clients } = await this.loadClients(req);
    return ResponseBuilder.buildResponse().status(200).body(clients);
  }

  @Validate()
  public async download(req: Request): Promise<ResponseBuilder> {
    const { clients, server, protocol } = await this.loadClients(req);
    const language = req.acceptsLanguages('en', 'es') === 'es' ? 'es' : 'en';
    return ResponseBuilder.buildResponse()
      .status(200)
      .downloadContent(
        vpnClientsToCSV(clients, language),
        `${server.name}-clients(${protocol}).csv`,
        'text/csv; charset=utf-8',
      );
  }

  private async loadClients(req: Request) {
    const protocol = (['openvpn', 'wireguard', 'ipsec'] as VPNProtocol[]).find(
      (name) => req.params[name] !== undefined,
    );
    if (!protocol) throw new NotFoundException();
    const fwcloud = Number(req.params.fwcloud);
    const firewall = Number(req.params.firewall);
    const serverId = Number(req.params[protocol]);
    if (![fwcloud, firewall, serverId].every((id) => Number.isSafeInteger(id) && id > 0)) {
      throw new NotFoundException();
    }
    const source = db.getSource();
    const user = await source.manager.getRepository(User).findOneOrFail({
      where: { id: req.session.user.id },
      relations: { fwClouds: true },
    });
    (user.role === 1 || user.fwClouds.some((cloud) => cloud.id === fwcloud)
      ? Authorization.grant()
      : Authorization.revoke()
    ).authorize();

    return exportVPNClients(source, protocol, fwcloud, firewall, serverId);
  }
}
