import { Request } from 'express';
import db from '../../database/database-manager';
import { Validate } from '../../decorators/validate.decorator';
import { Authorization } from '../../fonaments/authorization/policy';
import { NotFoundException } from '../../fonaments/exceptions/not-found-exception';
import { Controller } from '../../fonaments/http/controller';
import { ResponseBuilder } from '../../fonaments/http/response-builder';
import { User } from '../../models/user/User';
import {
  exportVPNClients,
  vpnClientsToCSV,
  VPNProtocol,
} from '../../models/vpn/vpn-clients-export';

export class VPNClientsController extends Controller {
  @Validate()
  public async index(req: Request): Promise<ResponseBuilder> {
    const { clients } = await this.loadClients(req);
    return ResponseBuilder.buildResponse().status(200).body(clients);
  }

  @Validate()
  public async download(req: Request): Promise<ResponseBuilder> {
    const { clients, server, protocol } = await this.loadClients(req);
    return ResponseBuilder.buildResponse()
      .status(200)
      .downloadContent(
        vpnClientsToCSV(clients),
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
