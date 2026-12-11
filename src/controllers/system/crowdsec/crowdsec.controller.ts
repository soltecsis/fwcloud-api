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

import { Request } from 'express';
import * as uuid from 'uuid';
import { AgentCommunication } from '../../../communications/agent.communication';
import { CrowdSecFirewallBackend } from '../../../communications/communication';
import { Validate, ValidateQuery } from '../../../decorators/validate.decorator';
import { HttpException } from '../../../fonaments/exceptions/http/http-exception';
import { Controller } from '../../../fonaments/http/controller';
import { ResponseBuilder } from '../../../fonaments/http/response-builder';
import { Firewall, FirewallInstallCommunication } from '../../../models/firewall/Firewall';
import { FirewallRepository } from '../../../models/firewall/firewall.repository';
import { Cluster } from '../../../models/firewall/Cluster';
import {
  CrowdSecInstallationRepository,
  crowdSecBouncerSetup,
} from '../../../models/system/crowdsec/crowdsec.repository';
import { CrowdSecPolicy } from '../../../policies/crowdsec.policy';
import { Channel } from '../../../sockets/channels/channel';
import { ProgressPayload } from '../../../sockets/messages/socket-message';
import db from '../../../database/database-manager';
import { CrowdSecCollectionsQueryDto } from './dto/collections-query.dto';
import { CrowdSecAlertsQueryDto } from './dto/alerts-query.dto';
import { CrowdSecBouncerDto } from './dto/bouncer.dto';
import { CrowdSecCollectionDto } from './dto/collection.dto';
import {
  CrowdSecCollectionAcquisitionQueryDto,
  CrowdSecCollectionAcquisitionParserSelectionDto,
  CrowdSecCollectionAcquisitionUpdateDto,
} from './dto/collection-acquisition.dto';
import { CrowdSecConsoleEnrollDto } from './dto/console-enroll.dto';
import { CrowdSecDecisionsFlushDto } from './dto/decisions-flush.dto';
import { CrowdSecDecisionsQueryDto } from './dto/decisions-query.dto';
import { CrowdSecUninstallDto } from './dto/uninstall.dto';
import { CrowdSecMachineInstallDto } from './dto/machine-install.dto';
import { CrowdSecTransitionDto } from './dto/transition.dto';
import { CrowdSecCentralLapiConfigureDto } from './dto/central-lapi-configure.dto';
import { CrowdSecLapiConnectivityDto } from './dto/lapi-connectivity.dto';
import { CrowdSecLapiSharedService } from './crowdsec-lapi-shared.service';
import { PgpHelper } from '../../../utils/pgp';
import {
  CrowdSecInstallation,
  CrowdSecInstallationMode,
} from '../../../models/system/crowdsec/crowdsec-installation.model';
import { CrowdSecBlockingStatisticsSamplingDto } from './dto/blocking-statistics-sampling.dto';
import {
  CrowdSecBlockingStatisticsAddressHistoryQueryDto,
  CrowdSecBlockingStatisticsAddressOptionsQueryDto,
  CrowdSecBlockingStatisticsHistoryQueryDto,
} from './dto/blocking-statistics-history-query.dto';
import { CrowdSecBlockingStatisticsSharedService } from './crowdsec-blocking-statistics-shared.service';
import { CrowdSecCollectionAcquisitionService } from './crowdsec-collection-acquisition.service';

export class CrowdSecController extends Controller {
  protected _firewall: Firewall;

  public async make(request: Request): Promise<void> {
    const firewallId = Number(request.params.firewall);
    const fwcloudId = Number(request.params.fwcloud);

    if (
      !Number.isInteger(firewallId) ||
      firewallId < 1 ||
      !Number.isInteger(fwcloudId) ||
      fwcloudId < 1
    ) {
      throw new HttpException('Invalid firewall context', 400);
    }

    this._firewall = await db
      .getSource()
      .manager.getRepository(Firewall)
      .findOneOrFail({ where: { id: firewallId, fwCloudId: fwcloudId } });
  }

  @Validate()
  public async status(req: Request): Promise<ResponseBuilder> {
    (await CrowdSecPolicy.view(this._firewall, req.session.user)).authorize();
    const status = await (await this.getAgentCommunication()).getCrowdSecStatus();
    const installationRepository = this.getCrowdSecInstallationRepository();
    const installation = await installationRepository.findByFirewallId(this._firewall.id);
    const centralLapiEnabled = installation?.centralLapiEnabled === true;
    const centralLapiHasMachines =
      centralLapiEnabled && (await installationRepository.hasMachineDependents(this._firewall.id));
    const lapiState = (status.lapi as Record<string, unknown> | undefined)?.state;
    const machineReauthenticationRequired =
      installation?.mode === CrowdSecInstallationMode.Machine &&
      lapiState === 'reauthentication_required';
    return ResponseBuilder.buildResponse()
      .status(200)
      .body({
        ...status,
        central_lapi_enabled: centralLapiEnabled,
        central_lapi_has_machines: centralLapiHasMachines,
        console_enrollment_confirmed: installation?.consoleEnrollmentConfirmed === true,
        machine_reauthentication_required: machineReauthenticationRequired,
        machine_connectivity_pending: installation?.machineConnectivityPending === true,
        installation_mode: installation?.mode ?? null,
        local_remediation: installation?.localRemediation ?? false,
        central_lapi_firewall_id: installation?.centralFirewallId ?? null,
        central_lapi_url: installation?.lapiUrl ?? null,
        machine_name: installation?.machineName ?? null,
      });
  }

  @Validate()
  @ValidateQuery(CrowdSecCollectionsQueryDto)
  public async collections(req: Request): Promise<ResponseBuilder> {
    (await CrowdSecPolicy.view(this._firewall, req.session.user)).authorize();

    const installed =
      req.query.installed === undefined ? undefined : req.query.installed === 'true';
    const collections = await (
      await this.getAgentCommunication()
    ).getCrowdSecCollections(installed);

    return ResponseBuilder.buildResponse().status(200).body(collections);
  }

  @Validate()
  @ValidateQuery(CrowdSecCollectionAcquisitionQueryDto)
  public async collectionAcquisition(req: Request): Promise<ResponseBuilder> {
    (await CrowdSecPolicy.view(this._firewall, req.session.user)).authorize();

    const communication = await this.getAgentCommunication();
    const name = req.query.name as string;
    await CrowdSecCollectionAcquisitionService.ensureCollectionInstalled(communication, name);
    const acquisition = await communication.getCrowdSecCollectionAcquisition(name);

    return ResponseBuilder.buildResponse().status(200).body(acquisition);
  }

  @Validate(CrowdSecCollectionAcquisitionUpdateDto)
  public async updateCollectionAcquisition(req: Request): Promise<ResponseBuilder> {
    (await CrowdSecPolicy.manage(this._firewall, req.session.user)).authorize();

    const communication = await this.getAgentCommunication();
    await CrowdSecCollectionAcquisitionService.ensureCollectionInstalled(
      communication,
      req.body.name,
    );
    const acquisition = await communication.updateCrowdSecCollectionAcquisition({
      name: req.body.name,
      logPaths: req.body.log_paths,
    });

    return ResponseBuilder.buildResponse().status(200).body(acquisition);
  }

  @Validate(CrowdSecCollectionAcquisitionParserSelectionDto)
  public async selectCollectionAcquisitionParser(req: Request): Promise<ResponseBuilder> {
    (await CrowdSecPolicy.manage(this._firewall, req.session.user)).authorize();

    const communication = await this.getAgentCommunication();
    await CrowdSecCollectionAcquisitionService.ensureCollectionInstalled(
      communication,
      req.body.name,
    );
    const acquisition = await communication.selectCrowdSecCollectionAcquisitionParser({
      name: req.body.name,
      labelType: req.body.label_type,
    });

    return ResponseBuilder.buildResponse().status(200).body(acquisition);
  }

  @Validate()
  public async consoleStatus(req: Request): Promise<ResponseBuilder> {
    (await CrowdSecPolicy.view(this._firewall, req.session.user)).authorize();

    const status = await (await this.getAgentCommunication()).getCrowdSecConsoleStatus();
    return ResponseBuilder.buildResponse().status(200).body(status);
  }

  @Validate()
  @ValidateQuery(CrowdSecDecisionsQueryDto)
  public async decisions(req: Request): Promise<ResponseBuilder> {
    (await CrowdSecPolicy.view(this._firewall, req.session.user)).authorize();

    const decisions = await (
      await this.getAgentCommunication()
    ).getCrowdSecDecisions({
      limit: req.query.limit === undefined ? undefined : Number(req.query.limit),
      scope: req.query.scope as string | undefined,
      value: req.query.value as string | undefined,
      decisionType: req.query.decision_type as string | undefined,
      origin: req.query.origin as string | undefined,
      scenario: req.query.scenario as string | undefined,
    });

    return ResponseBuilder.buildResponse().status(200).body(decisions);
  }

  @Validate()
  @ValidateQuery(CrowdSecAlertsQueryDto)
  public async alerts(req: Request): Promise<ResponseBuilder> {
    (await CrowdSecPolicy.view(this._firewall, req.session.user)).authorize();

    const alerts = await (
      await this.getAgentCommunication()
    ).getCrowdSecAlerts({
      limit: req.query.limit === undefined ? undefined : Number(req.query.limit),
      since: req.query.since as string | undefined,
      until: req.query.until as string | undefined,
      scenario: req.query.scenario as string | undefined,
      decisionType: req.query.type as string | undefined,
      scope: req.query.scope as string | undefined,
      value: req.query.value as string | undefined,
      ip: req.query.ip as string | undefined,
      range: req.query.range as string | undefined,
    });

    return ResponseBuilder.buildResponse().status(200).body(alerts);
  }

  @Validate()
  public async bouncers(req: Request): Promise<ResponseBuilder> {
    (await CrowdSecPolicy.view(this._firewall, req.session.user)).authorize();

    const bouncers = await (await this.getAgentCommunication()).getCrowdSecBouncers();
    return ResponseBuilder.buildResponse().status(200).body(bouncers);
  }

  @Validate()
  public async blockingStatisticsSampling(req: Request): Promise<ResponseBuilder> {
    (await CrowdSecPolicy.view(this._firewall, req.session.user)).authorize();

    const configuration =
      await CrowdSecBlockingStatisticsSharedService.samplingService().configuration(
        this._firewall.id,
      );
    return ResponseBuilder.buildResponse()
      .status(200)
      .body(CrowdSecBlockingStatisticsSharedService.samplingResponse(configuration));
  }

  @Validate(CrowdSecBlockingStatisticsSamplingDto)
  public async updateBlockingStatisticsSampling(req: Request): Promise<ResponseBuilder> {
    (await CrowdSecPolicy.manage(this._firewall, req.session.user)).authorize();

    const service = CrowdSecBlockingStatisticsSharedService.samplingService();
    const current = await service.configuration(this._firewall.id);
    const result = await service.update([this._firewall], {
      enabled: req.body.enabled,
      samplingInterval: req.body.sampling_interval ?? current.samplingInterval,
      requestMaxSamples: req.body.request_max_samples ?? current.requestMaxSamples,
      cacheMaxSize: req.body.cache_max_size ?? current.cacheMaxSize,
    });
    return ResponseBuilder.buildResponse()
      .status(200)
      .body({
        completed: result.completed,
        ...CrowdSecBlockingStatisticsSharedService.samplingResponse(result.configuration),
        nodes: result.nodes,
      });
  }

  @Validate()
  @ValidateQuery(CrowdSecBlockingStatisticsHistoryQueryDto)
  public async blockingStatistics(req: Request): Promise<ResponseBuilder> {
    (await CrowdSecPolicy.view(this._firewall, req.session.user)).authorize();

    const history = await (
      await CrowdSecBlockingStatisticsSharedService.statisticsService(this._app)
    ).history(
      this._firewall.id,
      CrowdSecBlockingStatisticsSharedService.range(req),
      CrowdSecBlockingStatisticsSharedService.pagination(req),
    );
    return ResponseBuilder.buildResponse()
      .status(200)
      .body({
        samples: history.samples.map((sample) =>
          CrowdSecBlockingStatisticsSharedService.sampleResponse(sample),
        ),
        pagination: CrowdSecBlockingStatisticsSharedService.paginationResponse(history),
      });
  }

  @Validate()
  @ValidateQuery(CrowdSecBlockingStatisticsAddressHistoryQueryDto)
  public async blockingStatisticsAddresses(req: Request): Promise<ResponseBuilder> {
    (await CrowdSecPolicy.view(this._firewall, req.session.user)).authorize();

    const history = await (
      await CrowdSecBlockingStatisticsSharedService.statisticsService(this._app)
    ).addressHistory(
      this._firewall.id,
      CrowdSecBlockingStatisticsSharedService.addresses(req.query.addresses),
      CrowdSecBlockingStatisticsSharedService.range(req),
      CrowdSecBlockingStatisticsSharedService.pagination(req),
    );
    return ResponseBuilder.buildResponse()
      .status(200)
      .body({
        samples: history.samples.map((sample) =>
          CrowdSecBlockingStatisticsSharedService.addressSampleResponse(sample),
        ),
        pagination: CrowdSecBlockingStatisticsSharedService.paginationResponse(history),
      });
  }

  @Validate()
  @ValidateQuery(CrowdSecBlockingStatisticsAddressOptionsQueryDto)
  public async blockingStatisticsAddressOptions(req: Request): Promise<ResponseBuilder> {
    (await CrowdSecPolicy.view(this._firewall, req.session.user)).authorize();

    const page = await (
      await CrowdSecBlockingStatisticsSharedService.statisticsService(this._app)
    ).addressOptions(this._firewall.id, {
      ...CrowdSecBlockingStatisticsSharedService.range(req),
      ...CrowdSecBlockingStatisticsSharedService.pagination(req),
      search: req.query.search as string | undefined,
    });
    return ResponseBuilder.buildResponse()
      .status(200)
      .body(CrowdSecBlockingStatisticsSharedService.addressOptionsResponse(page));
  }

  @Validate()
  public async machines(req: Request): Promise<ResponseBuilder> {
    (await CrowdSecPolicy.manage(this._firewall, req.session.user)).authorize();

    const machines = await (await this.getAgentCommunication()).getCrowdSecLapiMachines();
    return ResponseBuilder.buildResponse().status(200).body(machines);
  }

  @Validate()
  public async centralLapiCandidates(req: Request): Promise<ResponseBuilder> {
    (await CrowdSecPolicy.manage(this._firewall, req.session.user)).authorize();

    const excludedFirewallIds = [this._firewall.id];
    if (this._firewall.clusterId !== null && this._firewall.clusterId !== undefined) {
      const cluster = await db
        .getSource()
        .manager.getRepository(Cluster)
        .findOne({
          where: { id: this._firewall.clusterId, fwCloudId: this._firewall.fwCloudId },
          relations: { firewalls: true },
        });
      if (cluster) {
        excludedFirewallIds.splice(
          0,
          excludedFirewallIds.length,
          ...cluster.firewalls.map((node) => node.id),
        );
      }
    }

    const candidates = await this.getCrowdSecInstallationRepository().findCentralCandidates(
      this._firewall.fwCloudId,
      excludedFirewallIds,
    );

    return ResponseBuilder.buildResponse()
      .status(200)
      .body({
        candidates: candidates.map(({ firewall }) => ({
          id: firewall.id,
          name: firewall.name,
          ...(firewall.clusterId !== null && firewall.clusterId !== undefined
            ? { cluster_id: firewall.clusterId }
            : {}),
        })),
      });
  }

  @Validate(CrowdSecCentralLapiConfigureDto)
  public async configureCentralLapi(req: Request): Promise<ResponseBuilder> {
    (await CrowdSecPolicy.manage(this._firewall, req.session.user)).authorize();

    const installation = await this.getCrowdSecInstallationRepository().findByFirewallId(
      this._firewall.id,
    );
    if (installation?.mode !== CrowdSecInstallationMode.Lapi) {
      throw new HttpException('CrowdSec Local API requires a LAPI CrowdSec installation', 409);
    }

    const centralLapiEnabled = this.isCentralLapiListener(req.body.listenUri);
    if (
      !centralLapiEnabled &&
      (await this.getCrowdSecInstallationRepository().hasMachineDependents(this._firewall.id))
    ) {
      throw new HttpException(
        'CrowdSec central Local API has dependent machines and cannot be disabled',
        409,
      );
    }

    const lapiService = this.lapiService();
    const centralLapiNodes = await lapiService.getCentralNodes(this._firewall);
    const configuredNodes = await lapiService.configureListeners(
      centralLapiNodes,
      req.body.listenUri,
    );
    await lapiService.setCentralLapiEnabled(centralLapiNodes, centralLapiEnabled);
    const localResult = configuredNodes.find((node) => node.firewall_id === this._firewall.id);
    return ResponseBuilder.buildResponse()
      .status(200)
      .body({
        ...(localResult?.result ?? { listen_uri: req.body.listenUri }),
        central_lapi_enabled: centralLapiEnabled,
        ...(configuredNodes.length > 1 ? { nodes: configuredNodes } : {}),
      });
  }

  @Validate()
  public async validateMachine(req: Request): Promise<ResponseBuilder> {
    (await CrowdSecPolicy.manage(this._firewall, req.session.user)).authorize();

    const machineName = CrowdSecLapiSharedService.machineName(req.params.machine);
    const localLapiNodes = await this.getLocalLapiNodes();
    if (localLapiNodes) {
      const validations: Array<Record<string, unknown>> = [];
      let machine: Record<string, unknown> | undefined;
      let completed = true;
      for (const node of localLapiNodes) {
        try {
          const validation = await node.communication.validateCrowdSecLapiMachine(machineName);
          validations.push({ firewall_id: node.firewall.id, validated: true, validation });
          if (node.firewall.id === this._firewall.id) {
            machine = validation;
          }
        } catch {
          completed = false;
          validations.push({
            firewall_id: node.firewall.id,
            validated: false,
            error: 'CrowdSec Machine validation failed',
          });
        }
      }
      return ResponseBuilder.buildResponse()
        .status(200)
        .body({
          ...(machine ?? { name: machineName }),
          completed,
          nodes: validations,
        });
    }

    const machine = await (
      await this.getAgentCommunication()
    ).validateCrowdSecLapiMachine(machineName);
    return ResponseBuilder.buildResponse().status(200).body(machine);
  }

  @Validate()
  public async removeMachine(req: Request): Promise<ResponseBuilder> {
    (await CrowdSecPolicy.manage(this._firewall, req.session.user)).authorize();

    const machineName = CrowdSecLapiSharedService.machineName(req.params.machine);
    const localLapiNodes = await this.getLocalLapiNodes();
    if (localLapiNodes) {
      for (const node of localLapiNodes) {
        await this.assertMachineRemovalAllowed(node.communication, machineName);
      }
      const cleanup = await this.lapiService().cleanupMachine(localLapiNodes, machineName);
      return ResponseBuilder.buildResponse().status(200).body({
        name: machineName,
        removed: cleanup.completed,
        nodes: cleanup.nodes,
      });
    }

    const communication = await this.getAgentCommunication();
    await this.assertMachineRemovalAllowed(communication, machineName);
    const machine = await communication.removeCrowdSecLapiMachine(machineName);
    return ResponseBuilder.buildResponse().status(200).body(machine);
  }

  @Validate()
  public async reauthenticateMachine(req: Request): Promise<ResponseBuilder> {
    (await CrowdSecPolicy.manage(this._firewall, req.session.user)).authorize();

    const installation = await this.getCrowdSecInstallationRepository().findByFirewallId(
      this._firewall.id,
    );
    if (
      installation?.mode !== CrowdSecInstallationMode.Machine ||
      installation.machineName === null ||
      installation.lapiUrl === null
    ) {
      throw new HttpException('CrowdSec Machine installation was not found', 409);
    }

    const remoteCommunication = await this.getAgentCommunication();
    if (installation.centralFirewallId === null) {
      const machine = await remoteCommunication.reauthenticateCrowdSecMachine({
        machineName: installation.machineName,
        lapiUrl: installation.lapiUrl,
      });
      await this.getCrowdSecInstallationRepository().setMachineConnectivityPending(
        this._firewall.id,
        false,
      );
      return ResponseBuilder.buildResponse()
        .status(200)
        .body({
          machine,
          external_lapi: true,
          pending_validation: true,
          message: `CrowdSec Machine '${installation.machineName}' was re-registered and must be validated manually in the external Local API`,
        });
    }

    const lapiService = this.lapiService();
    const centralFirewall = await this.getCentralFirewall(installation.centralFirewallId);
    const centralLapiNodes = await lapiService.getLapiNodes(centralFirewall);
    await lapiService.preflight(
      centralLapiNodes,
      CrowdSecLapiSharedService.listenerUriForLapiUrl(installation.lapiUrl),
    );
    await lapiService.enable(centralLapiNodes);
    let reauthenticated = false;
    let machineReplicationCompleted = false;
    let bouncerReplicationStarted = false;
    let bouncerReplicationCompleted = false;
    try {
      const machine = await remoteCommunication.reauthenticateCrowdSecMachine({
        machineName: installation.machineName,
        lapiUrl: installation.lapiUrl,
      });
      reauthenticated = true;
      const validation = {
        nodes: await lapiService.replicateMachineCredentials(
          centralLapiNodes,
          remoteCommunication,
          installation.machineName,
        ),
      };
      machineReplicationCompleted = true;
      const bouncerApiKey =
        installation.machineConnectivityPending && installation.localRemediation
          ? CrowdSecLapiSharedService.generateBouncerApiKey()
          : undefined;
      if (bouncerApiKey) {
        bouncerReplicationStarted = true;
        await lapiService.replicateBouncer(
          centralLapiNodes,
          installation.machineName,
          bouncerApiKey,
        );
        bouncerReplicationCompleted = true;
      }
      const activation = installation.machineConnectivityPending
        ? await remoteCommunication.activateCrowdSecMachine({
            machineName: installation.machineName,
            localRemediation: installation.localRemediation,
            backend: installation.localRemediation
              ? ((await Firewall.getCrowdSecFirewallBouncerBackend(
                  this._firewall.fwCloudId,
                  this._firewall.id,
                )) ?? 'iptables')
              : 'iptables',
            ...(bouncerApiKey ? { bouncerApiKey } : {}),
          })
        : await remoteCommunication.resumeCrowdSecMachine(
            installation.machineName,
            installation.localRemediation,
          );
      this._firewall = await this.getFirewallRepository().setCrowdSecCompatibility(
        this._firewall,
        installation.localRemediation,
      );
      await this.getCrowdSecInstallationRepository().setMachineConnectivityPending(
        this._firewall.id,
        false,
      );

      if (installation.machineConnectivityPending) {
        const backend = installation.localRemediation
          ? ((await Firewall.getCrowdSecFirewallBouncerBackend(
              this._firewall.fwCloudId,
              this._firewall.id,
            )) ?? 'iptables')
          : 'iptables';
        await this.getCrowdSecInstallationRepository().setBouncerSetup(
          this._firewall.id,
          crowdSecBouncerSetup(installation.localRemediation, backend, activation),
        );
      }
      return ResponseBuilder.buildResponse().status(200).body({ machine, validation, activation });
    } catch (error) {
      if (!reauthenticated) {
        throw error;
      }
      const machineCleanup = await lapiService.cleanupMachine(
        machineReplicationCompleted
          ? centralLapiNodes
          : CrowdSecLapiSharedService.replicatedNodes(centralLapiNodes, error),
        installation.machineName,
      );
      const bouncerCleanup = bouncerReplicationStarted
        ? await lapiService.cleanupBouncer(
            bouncerReplicationCompleted
              ? centralLapiNodes
              : CrowdSecLapiSharedService.replicatedNodes(centralLapiNodes, error),
            installation.machineName,
          )
        : undefined;
      if (
        !machineCleanup.completed ||
        (bouncerCleanup !== undefined && !bouncerCleanup.completed)
      ) {
        throw new HttpException(
          'CrowdSec Machine reauthentication failed and central Local API cleanup is incomplete',
          502,
        );
      }
      throw error;
    }
  }

  @Validate(CrowdSecLapiConnectivityDto)
  public async checkLapiConnectivity(req: Request): Promise<ResponseBuilder> {
    (await CrowdSecPolicy.manage(this._firewall, req.session.user)).authorize();

    const lapiUrl = CrowdSecLapiSharedService.externalLapiUrl(req.body.lapiUrl);
    const connectivity = await (
      await this.getAgentCommunication()
    ).checkCrowdSecLapiConnectivity(lapiUrl);
    return ResponseBuilder.buildResponse().status(200).body(connectivity);
  }

  @Validate(CrowdSecMachineInstallDto)
  public async installMachine(req: Request): Promise<ResponseBuilder> {
    (await CrowdSecPolicy.manage(this._firewall, req.session.user)).authorize();

    const providedBouncerApiKey = await this.optionalBouncerApiKey(req, req.body.bouncerApiKey);
    await this.assertCanTransitionLapiToMachine();

    if (req.body.centralFirewallId === undefined) {
      return this.installExternalMachine(req, providedBouncerApiKey);
    }

    const lapiService = this.lapiService();
    const centralFirewall = await this.getCentralFirewall(req.body.centralFirewallId);
    const centralLapiNodes = await lapiService.getCentralNodes(centralFirewall);
    const remoteCommunication = await this.getAgentCommunication();
    const lapiUrl = CrowdSecLapiSharedService.lapiUrl(req.body.lapiUrl);
    const channel = await Channel.fromRequest(req);
    const centralLapiProgress = (message: string) =>
      channel.emit('message', new ProgressPayload('info', false, message));

    channel.emit('message', new ProgressPayload('start', false, 'Installing CrowdSec machine'));

    let centralLapiAgentAvailable = true;
    try {
      await lapiService.preflight(
        centralLapiNodes,
        CrowdSecLapiSharedService.listenerUriForLapiUrl(lapiUrl),
        centralLapiProgress,
      );
    } catch {
      centralLapiAgentAvailable = false;
      if (req.body.continueWithoutLapiConnectivity !== true) {
        channel.emit(
          'message',
          new ProgressPayload(
            'warning',
            false,
            'CrowdSec Machine installation requires confirmation because the central Local API agent is unreachable',
          ),
        );
        channel.emit(
          'message',
          new ProgressPayload(
            'end',
            false,
            'CrowdSec Machine installation is awaiting confirmation',
          ),
        );
        return ResponseBuilder.buildResponse()
          .status(200)
          .body({
            machine: { installation_state: 'connectivity_confirmation_required' },
            connectivity_confirmation_required: true,
            connectivity_confirmation_reason: 'central_agent_unreachable',
          });
      }
      channel.emit(
        'message',
        new ProgressPayload(
          'warning',
          false,
          'Central CrowdSec Local API agent is unreachable; continuing without central configuration or registration',
        ),
      );
    }
    const machine = await remoteCommunication.installCrowdSecMachine(
      {
        machineName: req.body.machineName,
        lapiUrl,
        ...(req.body.continueWithoutLapiConnectivity === true
          ? { continueWithoutLapiConnectivity: true }
          : {}),
      },
      channel,
    );

    if (
      CrowdSecLapiSharedService.machineInstallationState(machine) ===
      'connectivity_confirmation_required'
    ) {
      channel.emit(
        'message',
        new ProgressPayload(
          'warning',
          false,
          'CrowdSec Machine installation requires confirmation because the central Local API is unreachable',
        ),
      );
      return ResponseBuilder.buildResponse().status(200).body({
        machine,
        connectivity_confirmation_required: true,
      });
    }

    if (centralLapiAgentAvailable) {
      await lapiService.enable(centralLapiNodes);
    }
    if (CrowdSecLapiSharedService.machineInstallationState(machine) === 'pending_connectivity') {
      this._firewall = await this.getFirewallRepository().setCrowdSecCompatibility(
        this._firewall,
        req.body.localRemediation,
      );
      await this.getCrowdSecInstallationRepository().saveMachineInstallation({
        firewallId: this._firewall.id,
        centralFirewallId: centralFirewall.id,
        lapiUrl,
        machineName: req.body.machineName,
        localRemediation: req.body.localRemediation,
        machineConnectivityPending: true,
      });
      channel.emit(
        'message',
        new ProgressPayload(
          'end',
          false,
          'CrowdSec Machine installation is pending central Local API connectivity',
        ),
      );
      return ResponseBuilder.buildResponse().status(200).body({
        machine,
        pending_connectivity: true,
      });
    }

    let machineReplicationCompleted = false;
    let bouncerReplicationStarted = false;
    let bouncerReplicationCompleted = false;
    try {
      const validation = {
        nodes: await lapiService.replicateMachineCredentials(
          centralLapiNodes,
          remoteCommunication,
          req.body.machineName,
          centralLapiProgress,
        ),
      };
      machineReplicationCompleted = true;
      const bouncerApiKey = req.body.localRemediation
        ? (providedBouncerApiKey ?? CrowdSecLapiSharedService.generateBouncerApiKey())
        : undefined;
      if (bouncerApiKey) {
        bouncerReplicationStarted = true;
        await lapiService.replicateBouncer(
          centralLapiNodes,
          CrowdSecLapiSharedService.machineName(req.body.machineName),
          bouncerApiKey,
          centralLapiProgress,
        );
        bouncerReplicationCompleted = true;
      }
      const backend = req.body.localRemediation
        ? ((await Firewall.getCrowdSecFirewallBouncerBackend(
            this._firewall.fwCloudId,
            this._firewall.id,
          )) ?? 'iptables')
        : 'iptables';
      const activation = await remoteCommunication.activateCrowdSecMachine(
        {
          machineName: req.body.machineName,
          localRemediation: req.body.localRemediation,
          backend,
          bouncerApiKey,
        },
        channel,
      );

      this._firewall = await this.getFirewallRepository().setCrowdSecCompatibility(
        this._firewall,
        req.body.localRemediation,
      );
      await this.getCrowdSecInstallationRepository().saveMachineInstallation({
        firewallId: this._firewall.id,
        centralFirewallId: centralFirewall.id,
        lapiUrl,
        machineName: req.body.machineName,
        localRemediation: req.body.localRemediation,
        ...crowdSecBouncerSetup(req.body.localRemediation, backend, activation),
      });

      channel.emit(
        'message',
        new ProgressPayload('end', false, 'CrowdSec machine installation finished'),
      );

      return ResponseBuilder.buildResponse().status(200).body({ machine, validation, activation });
    } catch (error) {
      const machineCleanup = await lapiService.cleanupMachine(
        machineReplicationCompleted
          ? centralLapiNodes
          : CrowdSecLapiSharedService.replicatedNodes(centralLapiNodes, error),
        req.body.machineName,
      );
      const bouncerCleanup = bouncerReplicationStarted
        ? await lapiService.cleanupBouncer(
            bouncerReplicationCompleted
              ? centralLapiNodes
              : CrowdSecLapiSharedService.replicatedNodes(centralLapiNodes, error),
            CrowdSecLapiSharedService.machineName(req.body.machineName),
          )
        : undefined;
      if (
        !machineCleanup.completed ||
        (bouncerCleanup !== undefined && !bouncerCleanup.completed)
      ) {
        channel.emit(
          'message',
          new ProgressPayload(
            'warning',
            false,
            'CrowdSec central Local API cleanup is incomplete and must be retried manually',
          ),
        );
      }

      throw error;
    }
  }

  private async installExternalMachine(
    req: Request,
    providedBouncerApiKey: string | undefined,
  ): Promise<ResponseBuilder> {
    if (req.body.localRemediation && providedBouncerApiKey === undefined) {
      throw new HttpException(
        'CrowdSec Firewall Bouncer API key is required for local remediation',
        422,
      );
    }
    if (!req.body.localRemediation && providedBouncerApiKey !== undefined) {
      throw new HttpException(
        'CrowdSec Firewall Bouncer API key is only supported with local remediation',
        422,
      );
    }

    const lapiUrl = CrowdSecLapiSharedService.externalLapiUrl(req.body.lapiUrl);
    const communication = await this.getAgentCommunication();
    const backend =
      (await Firewall.getCrowdSecFirewallBouncerBackend(
        this._firewall.fwCloudId,
        this._firewall.id,
      )) ?? 'iptables';
    const channel = await Channel.fromRequest(req);
    channel.emit('message', new ProgressPayload('start', false, 'Installing CrowdSec machine'));

    const machine = await communication.installCrowdSecMachine(
      {
        machineName: req.body.machineName,
        lapiUrl,
        localRemediation: req.body.localRemediation,
        backend,
        ...(providedBouncerApiKey === undefined ? {} : { bouncerApiKey: providedBouncerApiKey }),
        ...(req.body.continueWithoutLapiConnectivity === true
          ? { continueWithoutLapiConnectivity: true }
          : {}),
      },
      channel,
    );

    if (
      CrowdSecLapiSharedService.machineInstallationState(machine) ===
      'connectivity_confirmation_required'
    ) {
      return ResponseBuilder.buildResponse().status(200).body({
        machine,
        connectivity_confirmation_required: true,
      });
    }

    const pendingConnectivity =
      CrowdSecLapiSharedService.machineInstallationState(machine) === 'pending_connectivity';
    this._firewall = await this.getFirewallRepository().setCrowdSecCompatibility(
      this._firewall,
      req.body.localRemediation,
    );
    await this.getCrowdSecInstallationRepository().saveExternalMachineInstallation({
      firewallId: this._firewall.id,
      lapiUrl,
      machineName: req.body.machineName,
      localRemediation: req.body.localRemediation,
      machineConnectivityPending: pendingConnectivity,
      ...crowdSecBouncerSetup(req.body.localRemediation, backend, machine),
    });

    channel.emit(
      'message',
      new ProgressPayload(
        'end',
        false,
        pendingConnectivity
          ? 'CrowdSec Machine installation is pending external Local API connectivity'
          : `CrowdSec Machine '${req.body.machineName}' is installed and must be validated manually in the external Local API`,
      ),
    );

    return ResponseBuilder.buildResponse()
      .status(200)
      .body({
        machine,
        external_lapi: true,
        ...(pendingConnectivity ? { pending_connectivity: true } : {}),
      });
  }

  @Validate(CrowdSecTransitionDto)
  public async transitionMachineAddress(req: Request): Promise<ResponseBuilder> {
    (await CrowdSecPolicy.manage(this._firewall, req.session.user)).authorize();

    if (!req.body.confirm) {
      throw new HttpException('CrowdSec transition confirmation is required', 422);
    }

    const installation = await this.getCrowdSecInstallationRepository().findByFirewallId(
      this._firewall.id,
    );
    if (
      installation?.mode !== CrowdSecInstallationMode.Machine ||
      installation.machineName === null ||
      installation.lapiUrl === null
    ) {
      throw new HttpException('CrowdSec Machine installation was not found', 409);
    }
    if (
      req.body.mode !== CrowdSecInstallationMode.Machine ||
      req.body.centralFirewallId !== installation.centralFirewallId ||
      req.body.machineName !== installation.machineName ||
      req.body.localRemediation !== installation.localRemediation
    ) {
      throw new HttpException(
        'This endpoint only supports a CrowdSec Machine address change within the current central Local API',
        422,
      );
    }

    const lapiUrl = CrowdSecLapiSharedService.lapiUrl(req.body.lapiUrl);
    if (lapiUrl === installation.lapiUrl) {
      return ResponseBuilder.buildResponse().status(200).body({
        changed: false,
        message: 'CrowdSec Local API address is unchanged',
      });
    }

    const lapiService = this.lapiService();
    const centralFirewall = await this.getCentralFirewall(installation.centralFirewallId);
    const centralLapiNodes = await lapiService.getCentralNodes(centralFirewall);
    const remoteCommunication = await this.getAgentCommunication();
    const channel = await Channel.fromRequest(req);
    const previousListenerUri = CrowdSecLapiSharedService.listenerUriForLapiUrl(
      installation.lapiUrl,
    );
    const targetListenerUri = CrowdSecLapiSharedService.listenerUriForLapiUrl(lapiUrl);
    const listenerChangeRequired = previousListenerUri !== targetListenerUri;
    if (
      listenerChangeRequired &&
      (await this.getCrowdSecInstallationRepository().hasOtherMachineDependents(
        installation.centralFirewallId,
        this._firewall.id,
      ))
    ) {
      throw new HttpException(
        'CrowdSec central Local API port cannot be changed while other Machines are connected',
        409,
      );
    }
    const backend = installation.localRemediation
      ? ((await Firewall.getCrowdSecFirewallBouncerBackend(
          this._firewall.fwCloudId,
          this._firewall.id,
        )) ?? 'iptables')
      : undefined;
    const transitionId = uuid.v4();
    const transition = {
      transitionId,
      confirm: true,
      expected: {
        mode: 'machine' as const,
        localRemediation: installation.localRemediation,
        machineName: installation.machineName,
        lapiUrl: installation.lapiUrl,
      },
      target: {
        mode: 'machine' as const,
        localRemediation: installation.localRemediation,
        machineName: installation.machineName,
        lapiUrl,
      },
      authorityChanged: false,
      backend,
    };

    let listenerChanged = false;
    try {
      channel.emit(
        'message',
        new ProgressPayload('start', false, 'Changing CrowdSec Local API address'),
      );
      if (listenerChangeRequired) {
        channel.emit(
          'message',
          new ProgressPayload('info', false, 'Reconfiguring CrowdSec central Local API listener'),
        );
        listenerChanged = true;
        await lapiService.preflight(centralLapiNodes, targetListenerUri);
        await lapiService.enable(centralLapiNodes);
      }
      const preparation = await remoteCommunication.prepareCrowdSecTransition(transition, channel);
      const activation = await remoteCommunication.activateCrowdSecTransition(
        { transitionId },
        channel,
      );
      await this.getCrowdSecInstallationRepository().saveMachineInstallation({
        firewallId: this._firewall.id,
        centralFirewallId: installation.centralFirewallId,
        lapiUrl,
        machineName: installation.machineName,
        localRemediation: installation.localRemediation,
        bouncerSetupState: installation.bouncerSetupState,
        bouncerConfiguredBackend: installation.bouncerConfiguredBackend,
      });
      const finalization = await remoteCommunication.finalizeCrowdSecTransition(transitionId);
      channel.emit(
        'message',
        new ProgressPayload('end', false, 'CrowdSec Local API address changed'),
      );

      return ResponseBuilder.buildResponse().status(200).body({
        changed: true,
        preparation,
        activation,
        finalization,
      });
    } catch (error) {
      if (listenerChanged) {
        try {
          await lapiService.configureListeners(centralLapiNodes, previousListenerUri);
        } catch {
          // The original failure is more useful than a failed listener rollback.
        }
      }
      throw error;
    }
  }
  @Validate(CrowdSecTransitionDto)
  public async transitionMachineCentralLapi(req: Request): Promise<ResponseBuilder> {
    (await CrowdSecPolicy.manage(this._firewall, req.session.user)).authorize();

    if (!req.body.confirm) {
      throw new HttpException('CrowdSec transition confirmation is required', 422);
    }

    const installation = await this.getCrowdSecInstallationRepository().findByFirewallId(
      this._firewall.id,
    );
    if (
      installation?.mode !== CrowdSecInstallationMode.Machine ||
      installation.machineName === null ||
      installation.lapiUrl === null
    ) {
      throw new HttpException('CrowdSec Machine installation was not found', 409);
    }
    if (
      req.body.mode !== CrowdSecInstallationMode.Machine ||
      (req.body.centralFirewallId !== undefined &&
        req.body.centralFirewallId === installation.centralFirewallId) ||
      req.body.machineName !== installation.machineName ||
      req.body.localRemediation !== installation.localRemediation
    ) {
      throw new HttpException(
        'This endpoint only supports moving a CrowdSec Machine to a different central Local API',
        422,
      );
    }

    const providedBouncerApiKey = await this.optionalBouncerApiKey(req, req.body.bouncerApiKey);
    if (req.body.centralFirewallId === undefined) {
      return this.moveMachineToExternalLapi(req, installation, providedBouncerApiKey);
    }
    const lapiUrl = CrowdSecLapiSharedService.lapiUrl(req.body.lapiUrl);
    const lapiService = this.lapiService();
    const targetCentralFirewall = await this.getCentralFirewall(req.body.centralFirewallId);
    const targetCentralLapiNodes = await lapiService.getCentralNodes(targetCentralFirewall);
    const remoteCommunication = await this.getAgentCommunication();
    const channel = await Channel.fromRequest(req);
    const backend = installation.localRemediation
      ? ((await Firewall.getCrowdSecFirewallBouncerBackend(
          this._firewall.fwCloudId,
          this._firewall.id,
        )) ?? 'iptables')
      : undefined;
    const transitionId = uuid.v4();

    await lapiService.preflight(
      targetCentralLapiNodes,
      CrowdSecLapiSharedService.listenerUriForLapiUrl(lapiUrl),
    );
    await lapiService.enable(targetCentralLapiNodes);

    const transition = {
      transitionId,
      confirm: true,
      expected: {
        mode: 'machine' as const,
        localRemediation: installation.localRemediation,
        machineName: installation.machineName,
        lapiUrl: installation.lapiUrl,
      },
      target: {
        mode: 'machine' as const,
        localRemediation: installation.localRemediation,
        machineName: installation.machineName,
        lapiUrl,
      },
      authorityChanged: true,
      backend,
    };
    let prepared = false;
    let activated = false;
    let machineReplicationCompleted = false;
    let bouncerReplicationStarted = false;
    let bouncerReplicationCompleted = false;
    try {
      channel.emit(
        'message',
        new ProgressPayload('start', false, 'Moving CrowdSec Machine to a new Local API'),
      );
      const preparation = await remoteCommunication.prepareCrowdSecTransition(transition, channel);
      prepared = true;
      const validation = {
        nodes: await lapiService.replicateMachineCredentials(
          targetCentralLapiNodes,
          remoteCommunication,
          installation.machineName,
        ),
      };
      machineReplicationCompleted = true;
      const bouncerApiKey = installation.localRemediation
        ? (providedBouncerApiKey ?? CrowdSecLapiSharedService.generateBouncerApiKey())
        : undefined;
      if (bouncerApiKey) {
        bouncerReplicationStarted = true;
        await lapiService.replicateBouncer(
          targetCentralLapiNodes,
          installation.machineName,
          bouncerApiKey,
        );
        bouncerReplicationCompleted = true;
      }
      const activation = await remoteCommunication.activateCrowdSecTransition(
        { transitionId, bouncerApiKey },
        channel,
      );
      activated = true;
      await this.getCrowdSecInstallationRepository().saveMachineInstallation({
        firewallId: this._firewall.id,
        centralFirewallId: targetCentralFirewall.id,
        lapiUrl,
        machineName: installation.machineName,
        localRemediation: installation.localRemediation,
        ...crowdSecBouncerSetup(installation.localRemediation, backend ?? 'iptables', activation),
      });
      const finalization = await remoteCommunication.finalizeCrowdSecTransition(transitionId);
      let sourceMachineRemoved = false;
      try {
        if (installation.centralFirewallId === null) {
          throw new Error('External Local API has no FWCloud managed source');
        }
        const sourceCentralFirewall = await this.getCentralFirewall(installation.centralFirewallId);
        const sourceCentralLapiNodes = await lapiService.getCentralNodes(sourceCentralFirewall);
        sourceMachineRemoved = (
          await lapiService.cleanupMachine(sourceCentralLapiNodes, installation.machineName)
        ).completed;
      } catch {
        sourceMachineRemoved = false;
      }
      channel.emit(
        'message',
        new ProgressPayload('end', false, 'CrowdSec Machine moved to the new Local API'),
      );

      return ResponseBuilder.buildResponse().status(200).body({
        changed: true,
        preparation,
        validation,
        activation,
        finalization,
        source_machine_removed: sourceMachineRemoved,
        source_bouncer_cleanup_required: installation.localRemediation,
      });
    } catch (error) {
      if (!activated && prepared) {
        try {
          await remoteCommunication.recoverCrowdSecTransition(transitionId);
        } catch {
          // The agent preserves recovery state when restoring the previous Machine configuration fails.
        }
        const machineCleanup = await lapiService.cleanupMachine(
          machineReplicationCompleted
            ? targetCentralLapiNodes
            : CrowdSecLapiSharedService.replicatedNodes(targetCentralLapiNodes, error),
          installation.machineName,
        );
        const bouncerCleanup = bouncerReplicationStarted
          ? await lapiService.cleanupBouncer(
              bouncerReplicationCompleted
                ? targetCentralLapiNodes
                : CrowdSecLapiSharedService.replicatedNodes(targetCentralLapiNodes, error),
              installation.machineName,
            )
          : undefined;
        if (
          !machineCleanup.completed ||
          (bouncerCleanup !== undefined && !bouncerCleanup.completed)
        ) {
          channel.emit(
            'message',
            new ProgressPayload(
              'warning',
              false,
              'CrowdSec target Local API cleanup is incomplete and must be retried manually',
            ),
          );
        }
      }

      throw error;
    }
  }

  private async moveMachineToExternalLapi(
    req: Request,
    installation: CrowdSecInstallation,
    providedBouncerApiKey: string | undefined,
  ): Promise<ResponseBuilder> {
    if (installation.machineName === null || req.body.machineName !== installation.machineName) {
      throw new HttpException('Invalid CrowdSec Machine transition target', 422);
    }
    if (installation.localRemediation && providedBouncerApiKey === undefined) {
      throw new HttpException(
        'CrowdSec Firewall Bouncer API key is required for local remediation',
        422,
      );
    }
    const lapiUrl = CrowdSecLapiSharedService.externalLapiUrl(req.body.lapiUrl);
    const communication = await this.getAgentCommunication();
    const backend = installation.localRemediation
      ? ((await Firewall.getCrowdSecFirewallBouncerBackend(
          this._firewall.fwCloudId,
          this._firewall.id,
        )) ?? 'iptables')
      : 'iptables';
    const channel = await Channel.fromRequest(req);
    channel.emit(
      'message',
      new ProgressPayload('start', false, 'Moving CrowdSec Machine to an external Local API'),
    );
    const machine = await communication.installCrowdSecMachine(
      {
        machineName: installation.machineName,
        lapiUrl,
        localRemediation: installation.localRemediation,
        backend,
        ...(providedBouncerApiKey === undefined ? {} : { bouncerApiKey: providedBouncerApiKey }),
      },
      channel,
    );
    const pendingConnectivity =
      CrowdSecLapiSharedService.machineInstallationState(machine) === 'pending_connectivity';
    await this.getCrowdSecInstallationRepository().saveExternalMachineInstallation({
      firewallId: this._firewall.id,
      lapiUrl,
      machineName: installation.machineName,
      localRemediation: installation.localRemediation,
      machineConnectivityPending: pendingConnectivity,
      ...crowdSecBouncerSetup(installation.localRemediation, backend, machine),
    });
    let sourceMachineRemoved = false;
    if (installation.centralFirewallId !== null) {
      try {
        const sourceNodes = await this.lapiService().getCentralNodes(
          await this.getCentralFirewall(installation.centralFirewallId),
        );
        sourceMachineRemoved = (
          await this.lapiService().cleanupMachine(sourceNodes, installation.machineName)
        ).completed;
      } catch {
        sourceMachineRemoved = false;
      }
    }
    channel.emit(
      'message',
      new ProgressPayload(
        'end',
        false,
        pendingConnectivity
          ? 'CrowdSec Machine is pending external Local API connectivity'
          : `CrowdSec Machine '${installation.machineName}' moved to an external Local API and must be validated manually`,
      ),
    );
    return ResponseBuilder.buildResponse()
      .status(200)
      .body({
        changed: true,
        external_lapi: true,
        machine,
        source_machine_removed: sourceMachineRemoved,
        ...(pendingConnectivity ? { pending_connectivity: true } : {}),
      });
  }

  @Validate(CrowdSecTransitionDto)
  public async transitionMachineRemediation(req: Request): Promise<ResponseBuilder> {
    (await CrowdSecPolicy.manage(this._firewall, req.session.user)).authorize();

    if (!req.body.confirm) {
      throw new HttpException('CrowdSec transition confirmation is required', 422);
    }

    const installation = await this.getCrowdSecInstallationRepository().findByFirewallId(
      this._firewall.id,
    );
    if (
      installation?.mode !== CrowdSecInstallationMode.Machine ||
      installation.machineName === null ||
      installation.lapiUrl === null
    ) {
      throw new HttpException('CrowdSec Machine installation was not found', 409);
    }
    const externalLapi = installation.centralFirewallId === null;
    const lapiUrl = externalLapi
      ? CrowdSecLapiSharedService.externalLapiUrl(req.body.lapiUrl)
      : CrowdSecLapiSharedService.lapiUrl(req.body.lapiUrl);
    if (
      req.body.mode !== CrowdSecInstallationMode.Machine ||
      req.body.centralFirewallId !== (externalLapi ? undefined : installation.centralFirewallId) ||
      req.body.machineName !== installation.machineName ||
      lapiUrl !== installation.lapiUrl ||
      req.body.localRemediation === installation.localRemediation
    ) {
      throw new HttpException(
        'This endpoint only supports changing CrowdSec Machine local remediation',
        422,
      );
    }

    const providedBouncerApiKey = await this.optionalBouncerApiKey(req, req.body.bouncerApiKey);
    if (externalLapi && req.body.localRemediation && providedBouncerApiKey === undefined) {
      throw new HttpException(
        'CrowdSec Firewall Bouncer API key is required for local remediation',
        422,
      );
    }
    const lapiService = this.lapiService();
    const centralLapiNodes = externalLapi
      ? []
      : await lapiService.getCentralNodes(
          await this.getCentralFirewall(installation.centralFirewallId as number),
        );
    const remoteCommunication = await this.getAgentCommunication();
    const channel = await Channel.fromRequest(req);
    const backend = req.body.localRemediation
      ? ((await Firewall.getCrowdSecFirewallBouncerBackend(
          this._firewall.fwCloudId,
          this._firewall.id,
        )) ?? 'iptables')
      : undefined;
    const transitionId = uuid.v4();
    const transition = {
      transitionId,
      confirm: true,
      expected: {
        mode: 'machine' as const,
        localRemediation: installation.localRemediation,
        machineName: installation.machineName,
        lapiUrl: installation.lapiUrl,
      },
      target: {
        mode: 'machine' as const,
        localRemediation: req.body.localRemediation,
        machineName: installation.machineName,
        lapiUrl,
      },
      authorityChanged: false,
      backend,
    };
    if (req.body.localRemediation && !externalLapi) {
      await lapiService.preflight(
        centralLapiNodes,
        CrowdSecLapiSharedService.listenerUriForLapiUrl(installation.lapiUrl),
      );
      await lapiService.enable(centralLapiNodes);
    }
    let prepared = false;
    let activated = false;
    let bouncerReplicationStarted = false;
    let bouncerReplicationCompleted = false;
    try {
      channel.emit(
        'message',
        new ProgressPayload('start', false, 'Changing CrowdSec local remediation'),
      );
      const preparation = await remoteCommunication.prepareCrowdSecTransition(transition, channel);
      prepared = true;
      const bouncerApiKey = req.body.localRemediation
        ? (providedBouncerApiKey ?? CrowdSecLapiSharedService.generateBouncerApiKey())
        : undefined;
      if (bouncerApiKey && !externalLapi) {
        bouncerReplicationStarted = true;
        await lapiService.replicateBouncer(
          centralLapiNodes,
          installation.machineName,
          bouncerApiKey,
        );
        bouncerReplicationCompleted = true;
      }
      const activation = await remoteCommunication.activateCrowdSecTransition(
        { transitionId, bouncerApiKey },
        channel,
      );
      activated = true;
      if (externalLapi) {
        await this.getCrowdSecInstallationRepository().saveExternalMachineInstallation({
          firewallId: this._firewall.id,
          lapiUrl: installation.lapiUrl,
          machineName: installation.machineName,
          localRemediation: req.body.localRemediation,
          ...crowdSecBouncerSetup(req.body.localRemediation, backend, activation),
        });
      } else {
        await this.getCrowdSecInstallationRepository().saveMachineInstallation({
          firewallId: this._firewall.id,
          centralFirewallId: installation.centralFirewallId as number,
          lapiUrl: installation.lapiUrl,
          machineName: installation.machineName,
          localRemediation: req.body.localRemediation,
          ...crowdSecBouncerSetup(req.body.localRemediation, backend, activation),
        });
      }
      this._firewall = await this.getFirewallRepository().setCrowdSecCompatibility(
        this._firewall,
        req.body.localRemediation,
      );
      const finalization = await remoteCommunication.finalizeCrowdSecTransition(transitionId);
      channel.emit(
        'message',
        new ProgressPayload('end', false, 'CrowdSec local remediation changed'),
      );

      return ResponseBuilder.buildResponse()
        .status(200)
        .body({
          changed: true,
          preparation,
          activation,
          finalization,
          ...(!externalLapi && !req.body.localRemediation && installation.localRemediation
            ? { central_bouncer_cleanup_required: true }
            : {}),
        });
    } catch (error) {
      if (prepared && req.body.localRemediation && !activated) {
        try {
          await remoteCommunication.recoverCrowdSecTransition(transitionId);
        } catch {
          // The agent preserves recovery state when restoring the previous Machine configuration fails.
        }
        if (bouncerReplicationStarted && !externalLapi) {
          const cleanup = await lapiService.cleanupBouncer(
            bouncerReplicationCompleted
              ? centralLapiNodes
              : CrowdSecLapiSharedService.replicatedNodes(centralLapiNodes, error),
            installation.machineName,
          );
          if (!cleanup.completed) {
            channel.emit(
              'message',
              new ProgressPayload(
                'warning',
                false,
                'CrowdSec central Local API Bouncer cleanup is incomplete and must be retried manually',
              ),
            );
          }
        }
      }

      throw error;
    }
  }

  @Validate(CrowdSecTransitionDto)
  public async transitionCrowdSecRole(req: Request): Promise<ResponseBuilder> {
    (await CrowdSecPolicy.manage(this._firewall, req.session.user)).authorize();

    if (!req.body.confirm) {
      throw new HttpException('CrowdSec transition confirmation is required', 422);
    }

    const installation = await this.getCrowdSecInstallationRepository().findByFirewallId(
      this._firewall.id,
    );
    if (!installation) {
      throw new HttpException('CrowdSec installation topology was not found', 409);
    }
    if (installation.mode === req.body.mode) {
      throw new HttpException(
        'CrowdSec role transition requires a different installation mode',
        422,
      );
    }

    const remoteCommunication = await this.getAgentCommunication();
    const channel = await Channel.fromRequest(req);
    const transitionId = uuid.v4();

    if (installation.mode === CrowdSecInstallationMode.Lapi) {
      if (req.body.mode !== CrowdSecInstallationMode.Machine) {
        throw new HttpException('Invalid CrowdSec role transition target', 422);
      }
      await this.assertCanTransitionLapiToMachine();

      const providedBouncerApiKey = await this.optionalBouncerApiKey(req, req.body.bouncerApiKey);
      if (req.body.centralFirewallId === undefined) {
        return this.transitionLapiToExternalMachine(req, providedBouncerApiKey);
      }
      const lapiService = this.lapiService();
      const centralFirewall = await this.getCentralFirewall(req.body.centralFirewallId);
      const centralLapiNodes = await lapiService.getCentralNodes(centralFirewall);
      const lapiUrl = CrowdSecLapiSharedService.lapiUrl(req.body.lapiUrl);
      const backend = req.body.localRemediation
        ? ((await Firewall.getCrowdSecFirewallBouncerBackend(
            this._firewall.fwCloudId,
            this._firewall.id,
          )) ?? 'iptables')
        : undefined;
      await lapiService.preflight(
        centralLapiNodes,
        CrowdSecLapiSharedService.listenerUriForLapiUrl(lapiUrl),
      );
      await lapiService.enable(centralLapiNodes);
      const transition = {
        transitionId,
        confirm: true,
        expected: {
          mode: 'lapi' as const,
          localRemediation: true,
        },
        target: {
          mode: 'machine' as const,
          localRemediation: req.body.localRemediation,
          machineName: req.body.machineName,
          lapiUrl,
        },
        authorityChanged: true,
        backend,
      };
      let prepared = false;
      let activated = false;
      let machineReplicationCompleted = false;
      let bouncerReplicationStarted = false;
      let bouncerReplicationCompleted = false;
      try {
        channel.emit(
          'message',
          new ProgressPayload('start', false, 'Converting CrowdSec LAPI installation to Machine'),
        );
        const preparation = await remoteCommunication.prepareCrowdSecTransition(
          transition,
          channel,
        );
        prepared = true;
        const validation = {
          nodes: await lapiService.replicateMachineCredentials(
            centralLapiNodes,
            remoteCommunication,
            req.body.machineName,
          ),
        };
        machineReplicationCompleted = true;
        const bouncerApiKey = req.body.localRemediation
          ? (providedBouncerApiKey ?? CrowdSecLapiSharedService.generateBouncerApiKey())
          : undefined;
        if (bouncerApiKey) {
          bouncerReplicationStarted = true;
          await lapiService.replicateBouncer(centralLapiNodes, req.body.machineName, bouncerApiKey);
          bouncerReplicationCompleted = true;
        }
        const activation = await remoteCommunication.activateCrowdSecTransition(
          { transitionId, bouncerApiKey },
          channel,
        );
        activated = true;
        await this.getCrowdSecInstallationRepository().saveMachineInstallation({
          firewallId: this._firewall.id,
          centralFirewallId: centralFirewall.id,
          lapiUrl,
          machineName: req.body.machineName,
          localRemediation: req.body.localRemediation,
          ...crowdSecBouncerSetup(req.body.localRemediation, backend ?? 'iptables', activation),
        });
        this._firewall = await this.getFirewallRepository().setCrowdSecCompatibility(
          this._firewall,
          req.body.localRemediation,
        );
        const finalization = await remoteCommunication.finalizeCrowdSecTransition(transitionId);
        channel.emit(
          'message',
          new ProgressPayload('end', false, 'CrowdSec Machine transition finished'),
        );

        return ResponseBuilder.buildResponse().status(200).body({
          changed: true,
          preparation,
          validation,
          activation,
          finalization,
        });
      } catch (error) {
        if (!activated && prepared) {
          try {
            await remoteCommunication.recoverCrowdSecTransition(transitionId);
          } catch {
            // The agent preserves a recovery state when the former LAPI role cannot be restored.
          }
          const machineCleanup = await lapiService.cleanupMachine(
            machineReplicationCompleted
              ? centralLapiNodes
              : CrowdSecLapiSharedService.replicatedNodes(centralLapiNodes, error),
            req.body.machineName,
          );
          const bouncerCleanup = bouncerReplicationStarted
            ? await lapiService.cleanupBouncer(
                bouncerReplicationCompleted
                  ? centralLapiNodes
                  : CrowdSecLapiSharedService.replicatedNodes(centralLapiNodes, error),
                req.body.machineName,
              )
            : undefined;
          if (
            !machineCleanup.completed ||
            (bouncerCleanup !== undefined && !bouncerCleanup.completed)
          ) {
            channel.emit(
              'message',
              new ProgressPayload(
                'warning',
                false,
                'CrowdSec central Local API cleanup is incomplete and must be retried manually',
              ),
            );
          }
        }
        throw error;
      }
    }

    if (
      installation.mode !== CrowdSecInstallationMode.Machine ||
      installation.machineName === null ||
      installation.lapiUrl === null ||
      req.body.mode !== CrowdSecInstallationMode.Lapi ||
      !req.body.localRemediation ||
      req.body.bouncerApiKey !== undefined
    ) {
      throw new HttpException('Invalid CrowdSec role transition target', 422);
    }

    const machineConnectivityPending = installation.machineConnectivityPending === true;
    const enrollmentKey =
      req.body.enrollmentKey === undefined
        ? undefined
        : await this.enrollmentKey(req, req.body.enrollmentKey);
    const lapiService = this.lapiService();
    const sourceCentralLapiNodes =
      machineConnectivityPending || installation.centralFirewallId === null
        ? undefined
        : await lapiService.getCentralNodes(
            await this.getCentralFirewall(installation.centralFirewallId),
          );
    const backend =
      (await Firewall.getCrowdSecFirewallBouncerBackend(
        this._firewall.fwCloudId,
        this._firewall.id,
      )) ?? 'iptables';
    const transition = {
      transitionId,
      confirm: true,
      expected: {
        mode: 'machine' as const,
        localRemediation: machineConnectivityPending ? false : installation.localRemediation,
        machineName: installation.machineName,
        lapiUrl: installation.lapiUrl,
      },
      target: {
        mode: 'lapi' as const,
        localRemediation: true,
      },
      authorityChanged: true,
      backend,
      managedBouncerName: CrowdSecLapiSharedService.managedBouncerNameForFirewall(this._firewall),
      machineConnectivityPending,
    };
    let prepared = false;
    let activated = false;
    try {
      channel.emit(
        'message',
        new ProgressPayload('start', false, 'Restoring CrowdSec LAPI installation'),
      );
      const preparation = await remoteCommunication.prepareCrowdSecTransition(transition, channel);
      prepared = true;
      const activation = await remoteCommunication.activateCrowdSecTransition(
        { transitionId },
        channel,
      );
      activated = true;
      await this.getCrowdSecInstallationRepository().saveLapiInstallation(
        this._firewall.id,
        crowdSecBouncerSetup(true, backend, activation),
      );
      this._firewall = await this.getFirewallRepository().setCrowdSecCompatibility(
        this._firewall,
        true,
      );
      const localLapiNodes = [{ firewall: this._firewall, communication: remoteCommunication }];
      try {
        channel.emit(
          'message',
          new ProgressPayload('info', false, 'Enabling remote CrowdSec Local API access'),
        );
        await lapiService.configureListeners(localLapiNodes, '0.0.0.0:8080');
        await lapiService.setCentralLapiEnabled(localLapiNodes, true);
        channel.emit(
          'message',
          new ProgressPayload('success', false, 'Remote CrowdSec Local API access is enabled'),
        );
      } catch {
        channel.emit(
          'message',
          new ProgressPayload(
            'warning',
            false,
            'CrowdSec LAPI transition completed successfully, but remote Local API access could not be enabled. You can enable it from the Status panel',
          ),
        );
      }
      if (enrollmentKey !== undefined) {
        channel.emit('message', new ProgressPayload('info', false, 'Enrolling CrowdSec Console'));
        try {
          await remoteCommunication.enrollCrowdSecConsole({
            enrollmentKey,
            name: this.consoleInstanceName(),
          });
          channel.emit(
            'message',
            new ProgressPayload('success', false, 'CrowdSec Console enrollment request completed'),
          );
        } catch {
          channel.emit(
            'message',
            new ProgressPayload(
              'warning',
              false,
              'CrowdSec LAPI transition completed successfully, but Console enrollment failed. You can retry enrollment from the Status panel',
            ),
          );
        }
      }
      const finalization = await remoteCommunication.finalizeCrowdSecTransition(transitionId);
      let sourceMachineRemoved = true;
      if (sourceCentralLapiNodes) {
        const cleanup = await lapiService.cleanupMachine(
          sourceCentralLapiNodes,
          installation.machineName,
        );
        sourceMachineRemoved = cleanup.completed;
      }
      channel.emit(
        'message',
        new ProgressPayload('end', false, 'CrowdSec LAPI transition finished'),
      );

      return ResponseBuilder.buildResponse()
        .status(200)
        .body({
          changed: true,
          preparation,
          activation,
          finalization,
          source_machine_removed: sourceMachineRemoved,
          source_bouncer_cleanup_required:
            !machineConnectivityPending &&
            installation.centralFirewallId !== null &&
            installation.localRemediation,
        });
    } catch (error) {
      if (prepared && !activated) {
        try {
          await remoteCommunication.recoverCrowdSecTransition(transitionId);
        } catch {
          // The agent preserves a recovery state when restoring the former Machine role fails.
        }
      }
      throw error;
    }
  }

  private async transitionLapiToExternalMachine(
    req: Request,
    providedBouncerApiKey: string | undefined,
  ): Promise<ResponseBuilder> {
    if (req.body.localRemediation && providedBouncerApiKey === undefined) {
      throw new HttpException(
        'CrowdSec Firewall Bouncer API key is required for local remediation',
        422,
      );
    }
    const lapiUrl = CrowdSecLapiSharedService.externalLapiUrl(req.body.lapiUrl);
    const communication = await this.getAgentCommunication();
    const backend = req.body.localRemediation
      ? ((await Firewall.getCrowdSecFirewallBouncerBackend(
          this._firewall.fwCloudId,
          this._firewall.id,
        )) ?? 'iptables')
      : 'iptables';
    const channel = await Channel.fromRequest(req);
    channel.emit(
      'message',
      new ProgressPayload(
        'start',
        false,
        'Converting CrowdSec LAPI installation to an external Machine',
      ),
    );
    const machine = await communication.installCrowdSecMachine(
      {
        machineName: req.body.machineName,
        lapiUrl,
        localRemediation: req.body.localRemediation,
        backend,
        ...(providedBouncerApiKey === undefined ? {} : { bouncerApiKey: providedBouncerApiKey }),
      },
      channel,
    );
    const pendingConnectivity =
      CrowdSecLapiSharedService.machineInstallationState(machine) === 'pending_connectivity';
    await this.getCrowdSecInstallationRepository().saveExternalMachineInstallation({
      firewallId: this._firewall.id,
      lapiUrl,
      machineName: req.body.machineName,
      localRemediation: req.body.localRemediation,
      machineConnectivityPending: pendingConnectivity,
      ...crowdSecBouncerSetup(req.body.localRemediation, backend, machine),
    });
    this._firewall = await this.getFirewallRepository().setCrowdSecCompatibility(
      this._firewall,
      req.body.localRemediation,
    );
    channel.emit(
      'message',
      new ProgressPayload(
        'end',
        false,
        pendingConnectivity
          ? 'CrowdSec Machine transition is pending external Local API connectivity'
          : `CrowdSec Machine '${req.body.machineName}' was registered and must be validated manually in the external Local API`,
      ),
    );
    return ResponseBuilder.buildResponse()
      .status(200)
      .body({
        changed: true,
        external_lapi: true,
        machine,
        ...(pendingConnectivity ? { pending_connectivity: true } : {}),
      });
  }

  @Validate(CrowdSecBouncerDto)
  public async registerBouncer(req: Request): Promise<ResponseBuilder> {
    (await CrowdSecPolicy.manage(this._firewall, req.session.user)).authorize();

    const name = this.bouncerName(req.body.name);
    const localLapiNodes = await this.getLocalLapiNodes();
    const bouncer = localLapiNodes
      ? {
          name,
          api_key: CrowdSecLapiSharedService.generateBouncerApiKey(),
        }
      : await (await this.getAgentCommunication()).registerCrowdSecBouncer(name);
    const apiKey = bouncer.api_key;
    let replication: Record<string, unknown>[] | undefined;
    if (localLapiNodes && typeof apiKey === 'string') {
      try {
        replication = await this.lapiService().replicateBouncer(localLapiNodes, name, apiKey);
      } catch (error) {
        const cleanup = await this.lapiService().cleanupBouncer(
          CrowdSecLapiSharedService.replicatedNodes(localLapiNodes, error),
          name,
        );
        if (!cleanup.completed) {
          throw new HttpException(
            'CrowdSec central Local API Bouncer cleanup is incomplete and must be retried manually',
            502,
          );
        }
        throw error;
      }
    }
    const pgp = new PgpHelper({ public: req.session.uiPublicKey, private: '' });
    const protectedBouncer =
      typeof apiKey === 'string'
        ? {
            ...bouncer,
            ...(replication ? { nodes: replication } : {}),
            api_key: await pgp.encrypt(apiKey),
          }
        : bouncer;

    return ResponseBuilder.buildResponse().status(200).body(protectedBouncer);
  }

  @Validate()
  public async removeBouncer(req: Request): Promise<ResponseBuilder> {
    (await CrowdSecPolicy.manage(this._firewall, req.session.user)).authorize();

    const name = this.bouncerName(req.params.bouncer);
    const localLapiNodes = await this.getLocalLapiNodes();
    if (localLapiNodes) {
      const cleanup = await this.lapiService().cleanupBouncer(localLapiNodes, name);
      return ResponseBuilder.buildResponse().status(200).body({
        name,
        removed: cleanup.completed,
        nodes: cleanup.nodes,
      });
    }

    const bouncer = await (await this.getAgentCommunication()).removeCrowdSecBouncer(name);
    return ResponseBuilder.buildResponse().status(200).body(bouncer);
  }

  @Validate()
  public async deleteDecision(req: Request): Promise<ResponseBuilder> {
    (await CrowdSecPolicy.manage(this._firewall, req.session.user)).authorize();

    const decision = await (
      await this.getAgentCommunication()
    ).deleteCrowdSecDecision(this.decisionId(req));
    return ResponseBuilder.buildResponse().status(200).body(decision);
  }

  @Validate(CrowdSecDecisionsFlushDto)
  public async flushDecisions(req: Request): Promise<ResponseBuilder> {
    (await CrowdSecPolicy.manage(this._firewall, req.session.user)).authorize();

    const decisions = await (
      await this.getAgentCommunication()
    ).flushCrowdSecDecisions(req.body.confirm);
    return ResponseBuilder.buildResponse().status(200).body(decisions);
  }

  @Validate(CrowdSecConsoleEnrollDto)
  public async enrollConsole(req: Request): Promise<ResponseBuilder> {
    (await CrowdSecPolicy.manage(this._firewall, req.session.user)).authorize();

    const enrollmentKey = await this.enrollmentKey(req, req.body.enrollmentKey);
    const response = await (
      await this.getAgentCommunication()
    ).enrollCrowdSecConsole({
      ...req.body,
      enrollmentKey,
      name: this.consoleInstanceName(),
    });
    const installationRepository = this.getCrowdSecInstallationRepository();
    if (await installationRepository.findByFirewallId(this._firewall.id)) {
      await installationRepository.setConsoleEnrollmentConfirmed(this._firewall.id, false);
    }
    return ResponseBuilder.buildResponse().status(200).body(response);
  }

  @Validate()
  public async confirmConsoleEnrollment(req: Request): Promise<ResponseBuilder> {
    (await CrowdSecPolicy.manage(this._firewall, req.session.user)).authorize();

    const installationRepository = this.getCrowdSecInstallationRepository();
    const installation = await installationRepository.findByFirewallId(this._firewall.id);
    if (installation?.mode !== CrowdSecInstallationMode.Lapi) {
      throw new HttpException(
        'Manual CrowdSec Console enrollment confirmation requires a LAPI installation',
        409,
      );
    }

    await installationRepository.setConsoleEnrollmentConfirmed(this._firewall.id, true);
    return ResponseBuilder.buildResponse().status(200).body({
      console_enrollment_confirmed: true,
    });
  }

  @Validate()
  public async clearConsoleEnrollment(req: Request): Promise<ResponseBuilder> {
    (await CrowdSecPolicy.manage(this._firewall, req.session.user)).authorize();

    const installationRepository = this.getCrowdSecInstallationRepository();
    const installation = await installationRepository.findByFirewallId(this._firewall.id);
    if (
      installation?.mode !== CrowdSecInstallationMode.Lapi ||
      installation.consoleEnrollmentConfirmed !== true
    ) {
      throw new HttpException(
        'Clearing CrowdSec Console enrollment confirmation requires a confirmed LAPI installation',
        409,
      );
    }

    await installationRepository.setConsoleEnrollmentConfirmed(this._firewall.id, false);
    return ResponseBuilder.buildResponse().status(200).body({
      console_enrollment_confirmed: false,
    });
  }

  @Validate(CrowdSecCollectionDto)
  public async installCollection(req: Request): Promise<ResponseBuilder> {
    (await CrowdSecPolicy.manage(this._firewall, req.session.user)).authorize();

    const communication = await this.getAgentCommunication();
    const result = await communication.installCrowdSecCollection(req.body.name);
    const collections = await communication.getCrowdSecCollections();

    return ResponseBuilder.buildResponse().status(200).body({ result, collections });
  }

  @Validate(CrowdSecCollectionDto)
  public async removeCollection(req: Request): Promise<ResponseBuilder> {
    (await CrowdSecPolicy.manage(this._firewall, req.session.user)).authorize();

    const communication = await this.getAgentCommunication();
    const result = await communication.removeCrowdSecCollection(req.body.name);
    const collections = await communication.getCrowdSecCollections();

    return ResponseBuilder.buildResponse().status(200).body({ result, collections });
  }

  @Validate()
  public async updateCollections(req: Request): Promise<ResponseBuilder> {
    (await CrowdSecPolicy.manage(this._firewall, req.session.user)).authorize();

    const communication = await this.getAgentCommunication();
    const result = await communication.updateCrowdSecCollections();
    const collections = await communication.getCrowdSecCollections();

    return ResponseBuilder.buildResponse().status(200).body({ result, collections });
  }

  @Validate()
  public async install(req: Request): Promise<ResponseBuilder> {
    (await CrowdSecPolicy.manage(this._firewall, req.session.user)).authorize();

    const enrollmentKey =
      req.body?.enrollmentKey === undefined
        ? undefined
        : await this.enrollmentKey(req, req.body.enrollmentKey);

    const channel = await Channel.fromRequest(req);
    const { communication, backend } = await this.getCrowdSecInstallContext();
    channel.emit('message', new ProgressPayload('start', false, 'Installing CrowdSec'));

    const crowdsec = await communication.installCrowdSec(
      channel,
      backend,
      CrowdSecLapiSharedService.managedBouncerNameForFirewall(this._firewall),
    );
    this._firewall = await this.getFirewallRepository().setCrowdSecCompatibility(
      this._firewall,
      true,
    );
    await this.getCrowdSecInstallationRepository().saveLapiInstallation(
      this._firewall.id,
      crowdSecBouncerSetup(true, backend ?? 'iptables', crowdsec),
    );

    const lapiService = this.lapiService();
    const localLapiNodes = [{ firewall: this._firewall, communication }];
    try {
      channel.emit(
        'message',
        new ProgressPayload('info', false, 'Enabling remote CrowdSec Local API access'),
      );
      await lapiService.configureListeners(localLapiNodes, '0.0.0.0:8080');
      await lapiService.setCentralLapiEnabled(localLapiNodes, true);
      channel.emit(
        'message',
        new ProgressPayload('success', false, 'Remote CrowdSec Local API access is enabled'),
      );
    } catch {
      channel.emit(
        'message',
        new ProgressPayload(
          'warning',
          false,
          'CrowdSec installation completed successfully, but remote Local API access could not be enabled. You can enable it from the Status panel',
        ),
      );
    }

    if (enrollmentKey !== undefined) {
      channel.emit('message', new ProgressPayload('info', false, 'Enrolling CrowdSec Console'));
      try {
        await communication.enrollCrowdSecConsole({
          enrollmentKey,
          name: this.consoleInstanceName(),
        });
        channel.emit(
          'message',
          new ProgressPayload('success', false, 'CrowdSec Console enrollment request completed'),
        );
      } catch {
        channel.emit(
          'message',
          new ProgressPayload(
            'warning',
            false,
            'CrowdSec installation completed successfully, but Console enrollment failed. You can retry enrollment from the Status panel',
          ),
        );
      }
    }

    channel.emit('message', new ProgressPayload('end', false, 'CrowdSec installation finished'));

    return ResponseBuilder.buildResponse().status(200).body({ crowdsec });
  }

  @Validate(CrowdSecUninstallDto)
  public async uninstall(req: Request): Promise<ResponseBuilder> {
    (await CrowdSecPolicy.manage(this._firewall, req.session.user)).authorize();

    const installation = await this.getCrowdSecInstallationRepository().findByFirewallId(
      this._firewall.id,
    );
    const centralBouncerCleanupRequired =
      installation?.mode === CrowdSecInstallationMode.Machine &&
      installation.localRemediation &&
      !installation.machineConnectivityPending;
    if (
      installation?.mode === CrowdSecInstallationMode.Lapi &&
      (await this.getCrowdSecInstallationRepository().hasMachineDependents(this._firewall.id))
    ) {
      throw new HttpException(
        'CrowdSec LAPI has dependent machines and cannot be uninstalled',
        409,
      );
    }

    const communication = await this.getAgentCommunication();
    await communication.ping();

    const channel = await Channel.fromRequest(req);
    let centralMachineCleanupRequired = false;
    channel.emit('message', new ProgressPayload('start', false, 'Uninstalling CrowdSec'));

    if (
      installation?.mode === CrowdSecInstallationMode.Machine &&
      installation.centralFirewallId !== null &&
      installation.machineName !== null &&
      !installation.machineConnectivityPending
    ) {
      try {
        const lapiService = this.lapiService();
        const centralLapiNodes = await lapiService.getCentralNodes(
          await this.getCentralFirewall(installation.centralFirewallId),
        );
        const cleanup = await lapiService.cleanupMachine(
          centralLapiNodes,
          installation.machineName,
        );
        if (!cleanup.completed) {
          throw new Error('Central CrowdSec Machine cleanup is incomplete');
        }
      } catch {
        centralMachineCleanupRequired = true;
        channel.emit(
          'message',
          new ProgressPayload(
            'warning',
            false,
            'CrowdSec Machine could not be removed from its central Local API and must be removed manually when it is reachable',
          ),
        );
      }
    }

    const result = await communication.uninstallCrowdSec(req.body.confirm, channel);
    this._firewall = await this.getFirewallRepository().setCrowdSecCompatibility(
      this._firewall,
      false,
    );
    await this.getCrowdSecInstallationRepository().removeByFirewallId(this._firewall.id);

    channel.emit('message', new ProgressPayload('end', false, 'CrowdSec uninstallation finished'));

    return ResponseBuilder.buildResponse()
      .status(200)
      .body({
        ...result,
        ...(centralBouncerCleanupRequired ? { central_bouncer_cleanup_required: true } : {}),
        ...(centralMachineCleanupRequired ? { central_machine_cleanup_required: true } : {}),
      });
  }

  private async assertMachineRemovalAllowed(
    communication: AgentCommunication,
    machineName: string,
  ): Promise<void> {
    const machine = (await communication.getCrowdSecLapiMachines()).machines.find(
      (item) => item.name === machineName,
    );
    if (machine && CrowdSecLapiSharedService.isLoopbackMachineAddress(machine.ip_address)) {
      throw new HttpException('The local CrowdSec LAPI Machine cannot be removed', 409);
    }
  }

  private async getLocalLapiNodes() {
    const installation = await this.getCrowdSecInstallationRepository().findByFirewallId(
      this._firewall.id,
    );
    if (installation?.mode !== CrowdSecInstallationMode.Lapi) {
      return undefined;
    }

    const nodes = await this.lapiService().getLapiNodes(this._firewall);
    return nodes.length > 1 ? nodes : undefined;
  }

  private async getAgentCommunication(): Promise<AgentCommunication> {
    if (this._firewall.install_communication !== FirewallInstallCommunication.Agent) {
      throw new HttpException('CrowdSec requires FWCloud Agent communication', 409);
    }

    const communication = await this._firewall.getCommunication();
    if (!(communication instanceof AgentCommunication)) {
      throw new HttpException('CrowdSec requires FWCloud Agent communication', 409);
    }

    return communication;
  }

  private async getCrowdSecInstallContext(): Promise<{
    communication: AgentCommunication;
    backend: CrowdSecFirewallBackend | undefined;
  }> {
    const communication = await this.getAgentCommunication();
    const backend = await Firewall.getCrowdSecFirewallBouncerBackend(
      this._firewall.fwCloudId,
      this._firewall.id,
    );

    return { communication, backend: backend ?? undefined };
  }

  private async getCentralFirewall(id: number): Promise<Firewall> {
    if (id === this._firewall.id) {
      throw new HttpException('CrowdSec machine must use a different central LAPI firewall', 422);
    }

    return this.lapiService().getCentralFirewall(id);
  }

  private lapiService(): CrowdSecLapiSharedService {
    return new CrowdSecLapiSharedService(db.getSource().manager, this._firewall.fwCloudId);
  }

  private async assertCanTransitionLapiToMachine(): Promise<void> {
    await this.lapiService().assertCanBecomeMachine(this._firewall);
  }

  private isCentralLapiListener(listenUri: string): boolean {
    return !listenUri.startsWith('127.0.0.1:') && !listenUri.startsWith('[::1]:');
  }

  private getFirewallRepository(): FirewallRepository {
    return new FirewallRepository(db.getSource().manager);
  }

  private getCrowdSecInstallationRepository(): CrowdSecInstallationRepository {
    return new CrowdSecInstallationRepository(db.getSource().manager);
  }

  private decisionId(req: Request): string {
    const id = String(req.params.decision);
    if (!/^[1-9]\d{0,18}$/.test(id)) {
      throw new HttpException('Invalid CrowdSec decision ID', 400);
    }
    return id;
  }

  private bouncerName(value: unknown): string {
    if (typeof value !== 'string' || !/^[A-Za-z0-9_.-]{1,128}$/.test(value)) {
      throw new HttpException('Invalid CrowdSec bouncer name', 400);
    }
    if (value === 'fwcloud') {
      throw new HttpException('The FWCloud bouncer name is reserved', 409);
    }
    return value;
  }

  private consoleInstanceName(): string {
    const name = this._firewall.name?.trim();
    if (name && !/[^A-Za-z0-9._-]/.test(name)) {
      return name;
    }
    return this._firewall.fwCloudId + '-' + this._firewall.id;
  }

  private async enrollmentKey(req: Request, value: unknown): Promise<string> {
    const enrollmentKey = await this.decryptCrowdSecSecret(req, value, 'CrowdSec enrollment key');
    if (
      enrollmentKey.length === 0 ||
      enrollmentKey.length > 512 ||
      this.hasControlCharacters(enrollmentKey)
    ) {
      throw new HttpException('Invalid CrowdSec enrollment key', 422);
    }
    return enrollmentKey;
  }

  private async optionalBouncerApiKey(req: Request, value: unknown): Promise<string | undefined> {
    if (value === undefined) {
      return undefined;
    }

    const apiKey = await this.decryptCrowdSecSecret(
      req,
      value,
      'CrowdSec Firewall Bouncer API key',
    );
    if (apiKey.length === 0 || apiKey.length > 512 || this.hasControlCharacters(apiKey)) {
      throw new HttpException('Invalid CrowdSec Firewall Bouncer API key', 422);
    }

    return apiKey;
  }

  private async decryptCrowdSecSecret(req: Request, value: unknown, name: string): Promise<string> {
    if (typeof value !== 'string') {
      throw new HttpException('Invalid ' + name, 422);
    }

    try {
      return (await new PgpHelper(req.session.pgp).decrypt(value)).trim();
    } catch {
      throw new HttpException('Invalid ' + name, 422);
    }
  }

  private hasControlCharacters(value: string): boolean {
    return Array.from(value).some((character) => {
      const code = character.charCodeAt(0);
      return code < 32 || code === 127;
    });
  }
}
