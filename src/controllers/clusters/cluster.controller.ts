import { Request as ExpressRequest } from 'express';
import {
  Body,
  Example,
  OperationId,
  Path,
  Post,
  Request,
  Route,
  Security,
  SuccessResponse,
  Tags,
} from 'tsoa';
import { Controller } from '../../fonaments/http/controller';
import { ResponseBuilder } from '../../fonaments/http/response-builder';
import { HttpException } from '../../fonaments/exceptions/http/http-exception';
import { Validate } from '../../decorators/validate.decorator';
import { ClusterPolicyInstallDto } from '../firewalls/dtos/cluster-policy-install.dto';
import { Cluster } from '../../models/firewall/Cluster';
import { Firewall, FirewallInstallCommunication } from '../../models/firewall/Firewall';
import { CrowdSecInstallationRepository } from '../../models/system/crowdsec/crowdsec.repository';
import { CrowdSecBouncerSetupState } from '../../models/system/crowdsec/crowdsec-installation.model';
import { AgentCommunication } from '../../communications/agent.communication';
import { ProgressInfoPayload, ProgressWarningPayload } from '../../sockets/messages/socket-message';
import { FirewallPolicy } from '../../policies/firewall.policy';
import {
  ClusterPolicyResult,
  installClusterPolicy,
} from '../../models/firewall/cluster-policy-installer';
import { Channel, PolicyProgress } from '../../sockets/channels/channel';
import { PgpHelper } from '../../utils/pgp';
import db from '../../database/database-manager';
import {
  PolicyScriptRetentionService,
  PolicyScriptCleanupNode,
} from '../../models/firewall/policy-script-retention.service';

const firewallUtils = require('../../utils/utils');

interface ClusterApiEnvelopeResponse<TData> {
  status: number;
  response: string;
  message: string;
  data: TData;
}

@Route('fwclouds/{fwcloud}/clusters')
@Tags('cluster')
@Security('sessionCookie')
export class ClusterController extends Controller {
  @Validate(ClusterPolicyInstallDto)
  @OperationId('cleanupClusterPolicyScripts')
  @Post('{cluster}/policyScripts/cleanup')
  @Security({ sessionCookie: [], confirmToken: [] })
  @Example<
    ClusterApiEnvelopeResponse<{
      nodes: Array<{ firewallId: number; status: string; deleted_count: number | null }>;
    }>
  >({
    status: 200,
    response: 'OK',
    message: '',
    data: { nodes: [{ firewallId: 1, status: 'completed', deleted_count: 2 }] },
  })
  async cleanupPolicyScripts(
    @Request() request: ExpressRequest,
    @Body() requestBody: ClusterPolicyInstallDto,
    @Path() fwcloud: number,
    @Path() cluster: number,
  ): Promise<ResponseBuilder> {
    const input = this.getBody(request, requestBody);
    const cloudId = Number(request.params.fwcloud);
    const clusterId = Number(request.params.cluster);
    if (
      !/^\d+$/.test(String(request.params.cluster)) ||
      !Number.isSafeInteger(clusterId) ||
      clusterId < 1
    ) {
      throw new HttpException('Invalid cluster identifier', 400);
    }
    await db
      .getSource()
      .manager.getRepository(Cluster)
      .findOneOrFail({ where: { id: clusterId, fwCloudId: cloudId } });
    const firewalls = await db
      .getSource()
      .manager.getRepository(Firewall)
      .find({ where: { fwCloudId: cloudId, clusterId } });
    const requestedIds = input.nodes.map((node) => node.firewallId);
    if (
      !firewalls.length ||
      requestedIds.length !== firewalls.length ||
      new Set(requestedIds).size !== firewalls.length ||
      firewalls.some((firewall) => !requestedIds.includes(firewall.id))
    ) {
      throw new HttpException('All cluster nodes must be provided exactly once', 400);
    }
    for (const firewall of firewalls) {
      (await FirewallPolicy.install(firewall, request.session.user)).authorize();
    }
    const pgp = new PgpHelper(request.session.pgp);
    const nodes: PolicyScriptCleanupNode[] = [];
    for (const entry of input.nodes) {
      const firewall = firewalls.find((item) => item.id === entry.firewallId);
      if (firewall.install_communication === FirewallInstallCommunication.SSH) {
        if (!entry.sshuser || !entry.sshpass)
          throw new HttpException('SSH credentials are required for every SSH node', 400);
        const sshuser = await pgp.decrypt(entry.sshuser);
        const sshpassword = await pgp.decrypt(entry.sshpass);
        if (!sshuser || !sshpassword)
          throw new HttpException('SSH credentials are required for every SSH node', 400);
        nodes.push({
          firewallId: firewall.id,
          firewallName: firewall.name,
          communication: await firewall.getCommunication({ sshuser, sshpassword }),
        });
      } else if (firewall.install_communication === FirewallInstallCommunication.Agent) {
        if (!firewall.install_apikey || !firewallUtils.decrypt(firewall.install_apikey))
          throw new HttpException('An API key is required for every agent node', 400);
        nodes.push({
          firewallId: firewall.id,
          firewallName: firewall.name,
          communication: await firewall.getCommunication(),
        });
      } else {
        throw new HttpException('Unsupported firewall communication method', 400);
      }
    }
    const service = await this._app.getService<PolicyScriptRetentionService>(
      PolicyScriptRetentionService.name,
    );
    const progress = new PolicyProgress(
      await Channel.fromRequest(request),
      request.query.operation_id,
    );
    let completed = false;
    try {
      const results = await service.cleanup(nodes, progress, true);
      completed = true;
      return ResponseBuilder.buildResponse().status(200).body({ nodes: results });
    } finally {
      progress.finish(completed);
    }
  }

  @Validate(ClusterPolicyInstallDto)
  @OperationId('Install cluster firewall policy')
  @Post('{cluster}/policy/install')
  @SuccessResponse('200', 'Cluster policy installation completed')
  @Example<ClusterApiEnvelopeResponse<ClusterPolicyResult>>({
    status: 200,
    response: 'OK',
    message: '',
    data: {
      success: false,
      nodes: [
        { firewallId: 1, installation: 'installed', recovery: 'restored' },
        { firewallId: 2, installation: 'failed', recovery: 'restored' },
        { firewallId: 3, installation: 'pending', recovery: 'not_needed' },
      ],
    },
  })
  async installClusterPolicy(
    @Request() request: ExpressRequest,
    @Body() requestBody: ClusterPolicyInstallDto,
    @Path() fwcloud: number,
    @Path() cluster: number,
  ): Promise<ResponseBuilder> {
    const channel = await Channel.fromRequest(request);
    const progress = new PolicyProgress(channel, request.query.operation_id);
    let completed = false;
    try {
      const input = this.getBody(request, requestBody);
      const cloudId = Number(request.params.fwcloud);
      const clusterId = Number(request.params.cluster);
      if (
        !/^\d+$/.test(String(request.params.cluster)) ||
        !Number.isSafeInteger(clusterId) ||
        clusterId < 1
      ) {
        throw new HttpException('Invalid cluster identifier', 400);
      }
      await db
        .getSource()
        .manager.getRepository(Cluster)
        .findOneOrFail({
          where: { id: clusterId, fwCloudId: cloudId },
        });
      const firewalls = await db
        .getSource()
        .manager.getRepository(Firewall)
        .find({
          where: { fwCloudId: cloudId, clusterId },
        });
      const requestedIds = input.nodes.map((node) => node.firewallId);
      if (
        !firewalls.length ||
        requestedIds.length !== firewalls.length ||
        new Set(requestedIds).size !== firewalls.length ||
        firewalls.some((firewall) => !requestedIds.includes(firewall.id))
      ) {
        throw new HttpException('All cluster nodes must be provided exactly once', 400);
      }
      const masterNodes = firewalls.filter((firewall) => firewall.fwmaster === 1);
      if (masterNodes.length !== 1)
        throw new HttpException('Cluster must have one master node', 400);
      for (const firewall of firewalls) {
        (await FirewallPolicy.install(firewall, request.session.user)).authorize();
      }
      const pgp = new PgpHelper(request.session.pgp);
      const nodes = [];
      for (const entry of input.nodes) {
        const firewall = firewalls.find((item) => item.id === entry.firewallId);
        if (firewall.install_communication === FirewallInstallCommunication.SSH) {
          if (!entry.sshuser || !entry.sshpass)
            throw new HttpException('SSH credentials are required for every SSH node', 400);
          const sshuser = await pgp.decrypt(entry.sshuser);
          const sshpassword = await pgp.decrypt(entry.sshpass);
          if (!sshuser || !sshpassword)
            throw new HttpException('SSH credentials are required for every SSH node', 400);
          nodes.push({
            firewallId: firewall.id,
            firewallName: firewall.name,
            communication: await firewall.getCommunication({ sshuser, sshpassword }),
          });
        } else if (firewall.install_communication === FirewallInstallCommunication.Agent) {
          if (!firewall.install_apikey || !firewallUtils.decrypt(firewall.install_apikey))
            throw new HttpException('An API key is required for every agent node', 400);
          const crowdSecInstallation = await new CrowdSecInstallationRepository(
            db.getSource().manager,
          ).findByFirewallId(firewall.id);
          const crowdSecBackend = crowdSecInstallation?.localRemediation
            ? ((await Firewall.getCrowdSecFirewallBouncerBackend(fwcloud, firewall.id)) ??
              'iptables')
            : undefined;
          nodes.push({
            firewallId: firewall.id,
            firewallName: firewall.name,
            communication: await firewall.getCommunication(),
            crowdSecBackend,
            crowdSecInstallation,
            resetCrowdSecStatistics: Boolean(crowdSecInstallation?.localRemediation),
            legacyPolicyInstallation: false,
          });
        } else {
          throw new HttpException('Unsupported firewall communication method', 400);
        }
      }
      const result = await installClusterPolicy(
        nodes,
        masterNodes[0].getPolicyFilePath(),
        progress,
      );
      if (result.success) {
        for (const node of nodes) {
          await Firewall.updateFirewallStatus(cloudId, node.firewallId, '&~2');
          await Firewall.updateFirewallInstallDate(cloudId, node.firewallId);
        }
        for (const node of nodes) {
          if (
            !(node.communication instanceof AgentCommunication) ||
            !node.crowdSecInstallation?.localRemediation
          )
            continue;
          const installation = node.crowdSecInstallation;
          const repository = new CrowdSecInstallationRepository(db.getSource().manager);
          const emitNodeMessage = (payload: ProgressInfoPayload | ProgressWarningPayload) =>
            progress.emit('message', { ...payload, firewall_id: node.firewallId });
          try {
            await repository.setBouncerSetup(node.firewallId, {
              bouncerSetupState: CrowdSecBouncerSetupState.Pending,
              bouncerConfiguredBackend: installation.bouncerConfiguredBackend ?? null,
            });
            if (node.legacyPolicyInstallation) throw new Error('Legacy policy installation');
            if (
              installation.bouncerConfiguredBackend &&
              installation.bouncerConfiguredBackend !== node.crowdSecBackend
            ) {
              throw new Error(
                'The firewall backend differs from the configured CrowdSec Bouncer backend',
              );
            }
            emitNodeMessage(
              new ProgressInfoPayload('Enabling and restarting CrowdSec Firewall Bouncer'),
            );
            await node.communication.enableAndRestartCrowdSecBouncer();
            await repository.setBouncerSetup(node.firewallId, {
              bouncerSetupState: CrowdSecBouncerSetupState.Configured,
              bouncerConfiguredBackend: node.crowdSecBackend,
            });
          } catch {
            emitNodeMessage(
              new ProgressWarningPayload(
                'The firewall policy was installed, but the CrowdSec Firewall Bouncer could not be activated or confirmed',
              ),
            );
          }
        }
      }
      completed = true;
      return ResponseBuilder.buildResponse().status(200).body(result);
    } finally {
      progress.finish(completed);
    }
  }
}
