/*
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
import { EventEmitter } from 'events';
import sinon from 'sinon';
import { AgentCommunication } from '../../../../../src/communications/agent.communication';
import { Application } from '../../../../../src/Application';
import { CrowdSecController } from '../../../../../src/controllers/system/crowdsec/crowdsec.controller';
import { HttpException } from '../../../../../src/fonaments/exceptions/http/http-exception';
import { Authorization } from '../../../../../src/fonaments/authorization/policy';
import { ResponseBuilder } from '../../../../../src/fonaments/http/response-builder';
import {
  Firewall,
  FirewallInstallCommunication,
  FirewallInstallProtocol,
} from '../../../../../src/models/firewall/Firewall';
import { CrowdSecPolicy } from '../../../../../src/policies/crowdsec.policy';
import { describeName, expect, testSuite } from '../../../../mocha/global-setup';
import { FwCloudFactory, FwCloudProduct } from '../../../../utils/fwcloud-factory';
import { ValidationException } from '../../../../../src/fonaments/exceptions/validation-exception';
import { CrowdSecUninstallDto } from '../../../../../src/controllers/system/crowdsec/dto/uninstall.dto';
import { CrowdSecCollectionsQueryDto } from '../../../../../src/controllers/system/crowdsec/dto/collections-query.dto';
import { CrowdSecCollectionDto } from '../../../../../src/controllers/system/crowdsec/dto/collection.dto';
import {
  CrowdSecCollectionAcquisitionParserSelectionDto,
  CrowdSecCollectionAcquisitionUpdateDto,
} from '../../../../../src/controllers/system/crowdsec/dto/collection-acquisition.dto';
import { CrowdSecConsoleEnrollDto } from '../../../../../src/controllers/system/crowdsec/dto/console-enroll.dto';
import { CrowdSecDecisionsQueryDto } from '../../../../../src/controllers/system/crowdsec/dto/decisions-query.dto';
import { CrowdSecAlertsQueryDto } from '../../../../../src/controllers/system/crowdsec/dto/alerts-query.dto';
import { CrowdSecDecisionsFlushDto } from '../../../../../src/controllers/system/crowdsec/dto/decisions-flush.dto';
import { CrowdSecBouncerDto } from '../../../../../src/controllers/system/crowdsec/dto/bouncer.dto';
import { CrowdSecMachineInstallDto } from '../../../../../src/controllers/system/crowdsec/dto/machine-install.dto';
import { CrowdSecTransitionDto } from '../../../../../src/controllers/system/crowdsec/dto/transition.dto';
import { CrowdSecCentralLapiConfigureDto } from '../../../../../src/controllers/system/crowdsec/dto/central-lapi-configure.dto';
import { Validator } from '../../../../../src/fonaments/validation/validator';
import { Channel } from '../../../../../src/sockets/channels/channel';
import { ProgressPayload, SocketMessage } from '../../../../../src/sockets/messages/socket-message';
import db from '../../../../../src/database/database-manager';
import { FireWallOptMask } from '../../../../../src/models/firewall/Firewall';
import { FirewallRepository } from '../../../../../src/models/firewall/firewall.repository';
import { CrowdSecInstallationRepository } from '../../../../../src/models/system/crowdsec/crowdsec.repository';
import {
  CrowdSecInstallation,
  CrowdSecInstallationMode,
  CrowdSecBouncerSetupState,
} from '../../../../../src/models/system/crowdsec/crowdsec-installation.model';
import { PgpHelper } from '../../../../../src/utils/pgp';
import { CrowdSecBlockingStatisticsSharedService } from '../../../../../src/controllers/system/crowdsec/crowdsec-blocking-statistics-shared.service';

const pendingBouncer = {
  bouncerSetupState: CrowdSecBouncerSetupState.Pending,
  bouncerConfiguredBackend: null,
};

describe(describeName(CrowdSecController.name + ' Unit Tests'), () => {
  let app: Application;
  let controller: CrowdSecController;
  let fwcProduct: FwCloudProduct;
  let communication: AgentCommunication;
  let viewPolicyStub: sinon.SinonStub;
  let managePolicyStub: sinon.SinonStub;
  let saveLapiInstallationStub: sinon.SinonStub;
  let saveMachineInstallationStub: sinon.SinonStub;
  let saveExternalMachineInstallationStub: sinon.SinonStub;
  let removeInstallationStub: sinon.SinonStub;
  let findInstallationStub: sinon.SinonStub;
  let findCentralCandidatesStub: sinon.SinonStub;
  let hasMachineDependentsStub: sinon.SinonStub;
  let hasOtherMachineDependentsStub: sinon.SinonStub;
  let setCentralLapiEnabledStub: sinon.SinonStub;
  let setConsoleEnrollmentConfirmedStub: sinon.SinonStub;
  let removeMachineInstallationStub: sinon.SinonStub;
  let pingStub: sinon.SinonStub;
  let exportCrowdSecMachineCredentialsStub: sinon.SinonStub;
  let replicateCrowdSecLapiMachineStub: sinon.SinonStub;
  let replicateCrowdSecLapiBouncerStub: sinon.SinonStub;
  let pgpDecryptStub: sinon.SinonStub;

  beforeEach(async () => {
    app = testSuite.app;
    await testSuite.resetDatabaseData();
    fwcProduct = await new FwCloudFactory().make();
    controller = new CrowdSecController(app);
    communication = new AgentCommunication({
      protocol: 'https',
      host: 'host',
      port: 0,
      apikey: 'api-key',
    });

    await controller.make({
      params: {
        fwcloud: fwcProduct.fwcloud.id,
        firewall: fwcProduct.firewall.id,
      },
    } as unknown as Request);
    (controller as any)._firewall.install_communication = FirewallInstallCommunication.Agent;
    (controller as any)._firewall.install_protocol = FirewallInstallProtocol.HTTPS;

    sinon.stub(Firewall.prototype, 'getCommunication').resolves(communication);
    pingStub = sinon.stub(AgentCommunication.prototype, 'ping').resolves();
    sinon
      .stub(AgentCommunication.prototype, 'getCrowdSecLapiReplicationReadiness')
      .resolves({ ready: true });
    exportCrowdSecMachineCredentialsStub = sinon
      .stub(AgentCommunication.prototype, 'exportCrowdSecMachineCredentials')
      .callsFake(async (name: string) => ({ login: name, password: 'machine-password' }));
    replicateCrowdSecLapiMachineStub = sinon
      .stub(AgentCommunication.prototype, 'replicateCrowdSecLapiMachine')
      .resolves({});
    replicateCrowdSecLapiBouncerStub = sinon
      .stub(AgentCommunication.prototype, 'replicateCrowdSecLapiBouncer')
      .resolves({});
    viewPolicyStub = sinon.stub(CrowdSecPolicy, 'view').resolves(Authorization.grant());
    managePolicyStub = sinon.stub(CrowdSecPolicy, 'manage').resolves(Authorization.grant());
    pgpDecryptStub = sinon
      .stub(PgpHelper.prototype, 'decrypt')
      .callsFake(async (value: string) => value);
    saveLapiInstallationStub = sinon
      .stub(CrowdSecInstallationRepository.prototype, 'saveLapiInstallation')
      .resolves(new CrowdSecInstallation());
    saveMachineInstallationStub = sinon
      .stub(CrowdSecInstallationRepository.prototype, 'saveMachineInstallation')
      .resolves(new CrowdSecInstallation());
    saveExternalMachineInstallationStub = sinon
      .stub(CrowdSecInstallationRepository.prototype, 'saveExternalMachineInstallation')
      .resolves(new CrowdSecInstallation());
    removeInstallationStub = sinon
      .stub(CrowdSecInstallationRepository.prototype, 'removeByFirewallId')
      .resolves();
    findInstallationStub = sinon
      .stub(CrowdSecInstallationRepository.prototype, 'findByFirewallId')
      .callsFake(async (firewallId: number) =>
        firewallId === fwcProduct.firewall.id
          ? null
          : Object.assign(new CrowdSecInstallation(), {
              mode: CrowdSecInstallationMode.Lapi,
            }),
      );
    findCentralCandidatesStub = sinon
      .stub(CrowdSecInstallationRepository.prototype, 'findCentralCandidates')
      .resolves([]);
    hasMachineDependentsStub = sinon
      .stub(CrowdSecInstallationRepository.prototype, 'hasMachineDependents')
      .resolves(false);
    hasOtherMachineDependentsStub = sinon
      .stub(CrowdSecInstallationRepository.prototype, 'hasOtherMachineDependents')
      .resolves(false);
    setCentralLapiEnabledStub = sinon
      .stub(CrowdSecInstallationRepository.prototype, 'setCentralLapiEnabled')
      .resolves(new CrowdSecInstallation());
    setConsoleEnrollmentConfirmedStub = sinon
      .stub(CrowdSecInstallationRepository.prototype, 'setConsoleEnrollmentConfirmed')
      .resolves(new CrowdSecInstallation());
    removeMachineInstallationStub = sinon
      .stub(CrowdSecInstallationRepository.prototype, 'removeMachineInstallation')
      .resolves();
  });

  afterEach(() => {
    sinon.restore();
  });

  it('should forward CrowdSec status to the agent', async () => {
    const status = {
      crowdsec: { installed: true },
      active_decisions: { count: 3, limit: null, truncated: false },
      ipv4_blacklist_entries: {
        count: 3,
        limit: null,
        truncated: false,
        state: 'ready',
        message: '3 entries in CrowdSec IPv4 blacklist IPSet',
      },
      ipv6_blacklist_entries: {
        count: null,
        limit: null,
        truncated: false,
        state: 'not_applicable',
        message: 'CrowdSec Firewall Bouncer uses NFTables instead of IPSet',
      },
    };
    const statusStub = sinon.stub(communication, 'getCrowdSecStatus').resolves(status);

    const response: ResponseBuilder = await controller.status({
      session: { user: null },
    } as unknown as Request);

    expect(statusStub.calledOnce).to.be.true;
    expect(response.toJSON()).to.include({ status: 200 });
    expect(response.toJSON().data).to.deep.equal({
      ...status,
      central_lapi_enabled: false,
      central_lapi_has_machines: false,
      console_enrollment_confirmed: false,
      machine_reauthentication_required: false,
      machine_connectivity_pending: false,
      installation_mode: null,
      local_remediation: false,
      central_lapi_firewall_id: null,
      central_lapi_url: null,
      machine_name: null,
    });
  });

  it('should report a CrowdSec Machine registration pending Local API connectivity', async () => {
    const status = { crowdsec: { installed: true, running: false } };
    sinon.stub(communication, 'getCrowdSecStatus').resolves(status);
    findInstallationStub.withArgs(fwcProduct.firewall.id).resolves(
      Object.assign(new CrowdSecInstallation(), {
        mode: CrowdSecInstallationMode.Machine,
        machineConnectivityPending: true,
      }),
    );

    const response = await controller.status({
      session: { user: null },
    } as unknown as Request);

    expect(response.toJSON().data).to.include({
      installation_mode: CrowdSecInstallationMode.Machine,
      machine_connectivity_pending: true,
    });
  });

  it('should report a manually confirmed CrowdSec Console enrollment', async () => {
    sinon.stub(communication, 'getCrowdSecStatus').resolves({ crowdsec: { installed: true } });
    findInstallationStub.withArgs(fwcProduct.firewall.id).resolves(
      Object.assign(new CrowdSecInstallation(), {
        mode: CrowdSecInstallationMode.Lapi,
        consoleEnrollmentConfirmed: true,
      }),
    );

    const response = await controller.status({ session: { user: null } } as unknown as Request);

    expect(response.toJSON().data).to.include({ console_enrollment_confirmed: true });
  });

  it('should forward CrowdSec decision filters to the agent', async () => {
    const decisions = {
      decisions: [{ id: '1', expires_at: '2026-10-15T10:00:00.000Z' }],
      total: 3,
    };
    const decisionsStub = sinon.stub(communication, 'getCrowdSecDecisions').resolves(decisions);

    const response: ResponseBuilder = await controller.decisions({
      query: {
        limit: '10',
        scope: 'Ip',
        value: '14.',
        decision_type: 'ban',
        origin: 'CAPI',
        scenario: 'http:scan',
      },
      session: { user: null },
    } as unknown as Request);

    expect(
      decisionsStub.calledOnceWithExactly({
        limit: 10,
        scope: 'Ip',
        value: '14.',
        decisionType: 'ban',
        origin: 'CAPI',
        scenario: 'http:scan',
      }),
    ).to.be.true;
    expect(response.toJSON()).to.include({ status: 200, data: decisions });
  });

  it('should forward the CrowdSec subscribed-list decision filter to the agent', async () => {
    const decisions = { decisions: [] };
    const decisionsStub = sinon.stub(communication, 'getCrowdSecDecisions').resolves(decisions);

    const response: ResponseBuilder = await controller.decisions({
      query: { origin: 'lists' },
      session: { user: null },
    } as unknown as Request);

    expect(
      decisionsStub.calledOnceWithExactly({
        limit: undefined,
        scope: undefined,
        value: undefined,
        decisionType: undefined,
        origin: 'lists',
        scenario: undefined,
      }),
    ).to.be.true;
    expect(response.toJSON()).to.include({ status: 200, data: decisions });
  });

  it('should reject CrowdSec decision listing without access before contacting the agent', async () => {
    viewPolicyStub.resolves(Authorization.revoke());
    const decisionsStub = sinon.stub(communication, 'getCrowdSecDecisions');

    await expect(controller.decisions({ query: {}, session: { user: null } } as unknown as Request))
      .to.be.rejected;
    expect(decisionsStub.called).to.equal(false);
  });

  it('should forward CrowdSec alert filters to the agent', async () => {
    const alerts = { alerts: [] };
    const alertsStub = sinon.stub(communication, 'getCrowdSecAlerts').resolves(alerts);

    const response: ResponseBuilder = await controller.alerts({
      query: {
        limit: '10',
        since: '24h',
        until: '1h',
        scenario: 'http:scan',
        type: 'ban',
        scope: 'Ip',
        value: '192.0.2.10',
        ip: '192.0.2.10',
        range: '192.0.2.0/24',
      },
      session: { user: null },
    } as unknown as Request);

    expect(
      alertsStub.calledOnceWithExactly({
        limit: 10,
        since: '24h',
        until: '1h',
        scenario: 'http:scan',
        decisionType: 'ban',
        scope: 'Ip',
        value: '192.0.2.10',
        ip: '192.0.2.10',
        range: '192.0.2.0/24',
      }),
    ).to.be.true;
    expect(response.toJSON()).to.include({ status: 200, data: alerts });
  });

  it('should reject CrowdSec alert listing without access before contacting the agent', async () => {
    viewPolicyStub.resolves(Authorization.revoke());
    const alertsStub = sinon.stub(communication, 'getCrowdSecAlerts');

    await expect(controller.alerts({ query: {}, session: { user: null } } as unknown as Request)).to
      .be.rejected;
    expect(alertsStub.called).to.equal(false);
  });

  it('should list CrowdSec bouncers through the agent', async () => {
    const bouncers = { bouncers: [] };
    const bouncersStub = sinon.stub(communication, 'getCrowdSecBouncers').resolves(bouncers);

    const response = await controller.bouncers({
      session: { user: null },
    } as unknown as Request);

    expect(bouncersStub.calledOnce).to.be.true;
    expect(response.toJSON()).to.include({ status: 200, data: bouncers });
  });

  it('should reject CrowdSec bouncer listing without access before contacting the agent', async () => {
    viewPolicyStub.resolves(Authorization.revoke());
    const bouncersStub = sinon.stub(communication, 'getCrowdSecBouncers');

    await expect(controller.bouncers({ session: { user: null } } as unknown as Request)).to.be
      .rejected;
    expect(bouncersStub.called).to.equal(false);
  });

  it('should list CrowdSec LAPI machines through the agent', async () => {
    const machines = {
      machines: [
        {
          name: 'local-machine',
          state: 'validated' as const,
          ip_address: '127.0.0.1',
          os: 'linux',
          last_heartbeat: '2026-10-16T10:00:00Z',
        },
      ],
    };
    const machinesStub = sinon.stub(communication, 'getCrowdSecLapiMachines').resolves(machines);

    const response = await controller.machines({
      session: { user: null },
    } as unknown as Request);

    expect(machinesStub.calledOnce).to.be.true;
    expect(response.toJSON()).to.include({ status: 200, data: machines });
  });

  it('should list eligible LAPI CrowdSec central firewalls', async () => {
    const centralFirewall = Object.assign(new Firewall(), {
      id: fwcProduct.firewall.id + 1,
      name: 'CrowdSec central',
      clusterId: 42,
    });
    const installation = Object.assign(new CrowdSecInstallation(), {
      firewall: centralFirewall,
      mode: CrowdSecInstallationMode.Lapi,
    });
    findCentralCandidatesStub.resolves([installation]);

    const response = await controller.centralLapiCandidates({
      session: { user: null },
    } as unknown as Request);

    expect(
      findCentralCandidatesStub.calledOnceWithExactly(fwcProduct.firewall.fwCloudId, [
        fwcProduct.firewall.id,
      ]),
    ).to.be.true;
    expect(response.toJSON()).to.include({ status: 200 });
    expect(response.toJSON().data).to.deep.equal({
      candidates: [
        {
          id: centralFirewall.id,
          name: centralFirewall.name,
          cluster_id: centralFirewall.clusterId,
        },
      ],
    });
  });

  it('should configure a LAPI CrowdSec central firewall', async () => {
    findInstallationStub.resolves(
      Object.assign(new CrowdSecInstallation(), { mode: CrowdSecInstallationMode.Lapi }),
    );
    const configureStub = sinon
      .stub(communication, 'configureCrowdSecCentralLapi')
      .resolves({ listen_uri: '0.0.0.0:8080' });

    const response = await controller.configureCentralLapi({
      body: { listenUri: '0.0.0.0:8080' },
      session: { user: null },
    } as unknown as Request);

    expect(findInstallationStub.calledWithExactly(fwcProduct.firewall.id)).to.be.true;
    expect(configureStub.calledOnceWithExactly('0.0.0.0:8080')).to.be.true;
    expect(setCentralLapiEnabledStub.calledOnceWithExactly(fwcProduct.firewall.id, true)).to.be
      .true;
    expect(response.toJSON()).to.include({ status: 200 });
    expect(response.toJSON().data).to.deep.equal({
      listen_uri: '0.0.0.0:8080',
      central_lapi_enabled: true,
    });
  });

  it('should check external CrowdSec Local API TCP connectivity', async () => {
    const connectivity = {
      lapi_url: 'https://192.0.2.20:8080',
      reachable: true,
      message: 'CrowdSec Local API is reachable',
    };
    const connectivityStub = sinon
      .stub(communication, 'checkCrowdSecLapiConnectivity')
      .resolves(connectivity);

    const response = await controller.checkLapiConnectivity({
      body: { lapiUrl: 'https://192.0.2.20:8080' },
      session: { user: null },
    } as unknown as Request);

    expect(connectivityStub.calledOnceWithExactly('https://192.0.2.20:8080')).to.be.true;
    expect(response.toJSON()).to.include({ status: 200, data: connectivity });
  });

  it('should configure the CrowdSec central listener on every LAPI cluster node', async () => {
    const secondCommunication = new AgentCommunication({
      protocol: 'https',
      host: '192.0.2.21',
      port: 33033,
      apikey: 'second-central-api-key',
    });
    const localFirewall = (controller as any)._firewall as Firewall;
    localFirewall.clusterId = 1;
    const secondFirewall = Object.assign(new Firewall(), fwcProduct.firewall, {
      id: fwcProduct.firewall.id + 1,
      clusterId: 1,
      install_communication: FirewallInstallCommunication.Agent,
      install_protocol: FirewallInstallProtocol.HTTPS,
      getCommunication: async () => secondCommunication,
    });
    findInstallationStub
      .withArgs(fwcProduct.firewall.id)
      .resolves(Object.assign(new CrowdSecInstallation(), { mode: CrowdSecInstallationMode.Lapi }));
    sinon
      .stub(db.getSource().manager.getRepository(Firewall), 'find')
      .resolves([localFirewall, secondFirewall]);
    const localConfigureStub = sinon
      .stub(communication, 'configureCrowdSecCentralLapi')
      .resolves({ listen_uri: '0.0.0.0:8080' });
    const secondConfigureStub = sinon
      .stub(secondCommunication, 'configureCrowdSecCentralLapi')
      .resolves({ listen_uri: '0.0.0.0:8080' });

    const response = await controller.configureCentralLapi({
      body: { listenUri: '0.0.0.0:8080' },
      session: { user: null },
    } as unknown as Request);

    expect(localConfigureStub.calledOnceWithExactly('0.0.0.0:8080')).to.be.true;
    expect(secondConfigureStub.calledOnceWithExactly('0.0.0.0:8080')).to.be.true;
    expect(setCentralLapiEnabledStub.callCount).to.equal(2);
    expect((response.toJSON().data as { nodes: unknown[] }).nodes).to.have.length(2);
  });

  it('should roll back configured LAPI listeners when a cluster node fails', async () => {
    const secondCommunication = new AgentCommunication({
      protocol: 'https',
      host: '192.0.2.21',
      port: 33033,
      apikey: 'second-central-api-key',
    });
    const localFirewall = (controller as any)._firewall as Firewall;
    localFirewall.clusterId = 1;
    const secondFirewall = Object.assign(new Firewall(), fwcProduct.firewall, {
      id: fwcProduct.firewall.id + 1,
      clusterId: 1,
      install_communication: FirewallInstallCommunication.Agent,
      install_protocol: FirewallInstallProtocol.HTTPS,
      getCommunication: async () => secondCommunication,
    });
    findInstallationStub
      .withArgs(fwcProduct.firewall.id)
      .resolves(Object.assign(new CrowdSecInstallation(), { mode: CrowdSecInstallationMode.Lapi }));
    sinon
      .stub(db.getSource().manager.getRepository(Firewall), 'find')
      .resolves([localFirewall, secondFirewall]);
    const localConfigureStub = sinon
      .stub(communication, 'configureCrowdSecCentralLapi')
      .onFirstCall()
      .resolves({ previous_listen_uri: '127.0.0.1:8080' })
      .onSecondCall()
      .resolves({});
    sinon
      .stub(secondCommunication, 'configureCrowdSecCentralLapi')
      .rejects(new Error('listener configuration failed'));

    await expect(
      controller.configureCentralLapi({
        body: { listenUri: '0.0.0.0:8080' },
        session: { user: null },
      } as unknown as Request),
    ).to.be.rejectedWith(Error, 'listener configuration failed');

    expect(localConfigureStub.calledWithExactly('127.0.0.1:8080')).to.be.true;
  });

  it('should reject central LAPI configuration without a LAPI CrowdSec installation', async () => {
    const configureStub = sinon.stub(communication, 'configureCrowdSecCentralLapi');

    await expect(
      controller.configureCentralLapi({
        body: { listenUri: '0.0.0.0:8080' },
        session: { user: null },
      } as unknown as Request),
    ).to.be.rejectedWith(HttpException, 'CrowdSec Local API requires a LAPI CrowdSec installation');

    expect(configureStub.called).to.be.false;
  });

  it('should validate and remove CrowdSec LAPI machines through the agent', async () => {
    const validation = { name: 'fwcloud-machine-01', state: 'validated' };
    const removal = { name: 'fwcloud-machine-01', message: 'Removed' };
    const validateStub = sinon
      .stub(communication, 'validateCrowdSecLapiMachine')
      .resolves(validation);
    const machinesStub = sinon
      .stub(communication, 'getCrowdSecLapiMachines')
      .resolves({ machines: [] });
    const removeStub = sinon.stub(communication, 'removeCrowdSecLapiMachine').resolves(removal);

    const validationResponse = await controller.validateMachine({
      params: { machine: 'fwcloud-machine-01' },
      session: { user: null },
    } as unknown as Request);
    const removalResponse = await controller.removeMachine({
      params: { machine: 'fwcloud-machine-01' },
      session: { user: null },
    } as unknown as Request);

    expect(validateStub.calledOnceWithExactly('fwcloud-machine-01')).to.be.true;
    expect(machinesStub.calledOnce).to.be.true;
    expect(removeStub.calledOnceWithExactly('fwcloud-machine-01')).to.be.true;
    expect(removeMachineInstallationStub.called).to.be.false;
    expect(validationResponse.toJSON()).to.include({ status: 200, data: validation });
    expect(removalResponse.toJSON()).to.include({ status: 200, data: removal });
  });

  it('should reject removal of a local LAPI Machine before calling the agent', async () => {
    sinon.stub(communication, 'getCrowdSecLapiMachines').resolves({
      machines: [
        {
          name: 'local-machine',
          state: 'validated',
          ip_address: '127.0.0.1',
          os: 'linux',
          last_heartbeat: null,
        },
      ],
    });
    const removeStub = sinon.stub(communication, 'removeCrowdSecLapiMachine');

    await expect(
      controller.removeMachine({
        params: { machine: 'local-machine' },
        session: { user: null },
      } as unknown as Request),
    ).to.be.rejectedWith(HttpException, 'The local CrowdSec LAPI Machine cannot be removed');

    expect(removeStub.called).to.be.false;
  });

  it('should replicate manual Machine and Bouncer actions across local LAPI cluster nodes', async () => {
    const secondCommunication = new AgentCommunication({
      protocol: 'https',
      host: '192.0.2.21',
      port: 33033,
      apikey: 'second-central-api-key',
    });
    const localFirewall = (controller as any)._firewall as Firewall;
    localFirewall.clusterId = 1;
    const secondFirewall = Object.assign(new Firewall(), fwcProduct.firewall, {
      id: fwcProduct.firewall.id + 1,
      clusterId: 1,
      install_communication: FirewallInstallCommunication.Agent,
      install_protocol: FirewallInstallProtocol.HTTPS,
      getCommunication: async () => secondCommunication,
    });
    findInstallationStub
      .withArgs(fwcProduct.firewall.id)
      .resolves(Object.assign(new CrowdSecInstallation(), { mode: CrowdSecInstallationMode.Lapi }));
    sinon
      .stub(db.getSource().manager.getRepository(Firewall), 'find')
      .resolves([localFirewall, secondFirewall]);
    const localValidateStub = sinon
      .stub(communication, 'validateCrowdSecLapiMachine')
      .resolves({ state: 'validated' });
    const secondValidateStub = sinon
      .stub(secondCommunication, 'validateCrowdSecLapiMachine')
      .resolves({ state: 'validated' });
    sinon.stub(communication, 'getCrowdSecLapiMachines').resolves({ machines: [] });
    sinon.stub(secondCommunication, 'getCrowdSecLapiMachines').resolves({ machines: [] });
    const localMachineRemoveStub = sinon
      .stub(communication, 'removeCrowdSecLapiMachine')
      .resolves({});
    const secondMachineRemoveStub = sinon
      .stub(secondCommunication, 'removeCrowdSecLapiMachine')
      .resolves({});
    const localBouncerRemoveStub = sinon.stub(communication, 'removeCrowdSecBouncer').resolves({});
    const secondBouncerRemoveStub = sinon
      .stub(secondCommunication, 'removeCrowdSecBouncer')
      .resolves({});
    const encryptStub = sinon.stub(PgpHelper.prototype, 'encrypt').resolves('encrypted-api-key');

    const validationResponse = await controller.validateMachine({
      params: { machine: 'fwcloud-machine-01' },
      session: { user: null },
    } as unknown as Request);
    const machineRemovalResponse = await controller.removeMachine({
      params: { machine: 'fwcloud-machine-01' },
      session: { user: null },
    } as unknown as Request);
    const bouncerResponse = await controller.registerBouncer({
      body: { name: 'remote-bouncer' },
      session: { user: null, uiPublicKey: 'ui-public-key' },
    } as unknown as Request);
    const bouncerRemovalResponse = await controller.removeBouncer({
      params: { bouncer: 'remote-bouncer' },
      session: { user: null },
    } as unknown as Request);

    expect(localValidateStub.calledOnceWithExactly('fwcloud-machine-01')).to.be.true;
    expect(secondValidateStub.calledOnceWithExactly('fwcloud-machine-01')).to.be.true;
    expect(localMachineRemoveStub.calledOnceWithExactly('fwcloud-machine-01')).to.be.true;
    expect(secondMachineRemoveStub.calledOnceWithExactly('fwcloud-machine-01')).to.be.true;
    expect(replicateCrowdSecLapiBouncerStub.callCount).to.equal(2);
    expect(localBouncerRemoveStub.calledOnceWithExactly('remote-bouncer')).to.be.true;
    expect(secondBouncerRemoveStub.calledOnceWithExactly('remote-bouncer')).to.be.true;
    expect(encryptStub.calledOnce).to.be.true;
    expect((validationResponse.toJSON().data as { nodes: unknown[] }).nodes).to.have.length(2);
    expect(machineRemovalResponse.toJSON().data).to.include({ removed: true });
    expect(bouncerResponse.toJSON().data).to.include({ api_key: 'encrypted-api-key' });
    expect(bouncerRemovalResponse.toJSON().data).to.include({ removed: true });
  });

  it('should handle Machine and Bouncer removals on the only LAPI node of a mixed cluster', async () => {
    const secondCommunication = new AgentCommunication({
      protocol: 'https',
      host: '192.0.2.21',
      port: 33033,
      apikey: 'second-central-api-key',
    });
    const localFirewall = (controller as any)._firewall as Firewall;
    localFirewall.clusterId = 1;
    const secondFirewall = Object.assign(new Firewall(), fwcProduct.firewall, {
      id: fwcProduct.firewall.id + 1,
      clusterId: 1,
      install_communication: FirewallInstallCommunication.Agent,
      install_protocol: FirewallInstallProtocol.HTTPS,
      getCommunication: async () => secondCommunication,
    });
    findInstallationStub
      .withArgs(fwcProduct.firewall.id)
      .resolves(Object.assign(new CrowdSecInstallation(), { mode: CrowdSecInstallationMode.Lapi }));
    findInstallationStub
      .withArgs(secondFirewall.id)
      .resolves(
        Object.assign(new CrowdSecInstallation(), { mode: CrowdSecInstallationMode.Machine }),
      );
    sinon
      .stub(db.getSource().manager.getRepository(Firewall), 'find')
      .resolves([localFirewall, secondFirewall]);
    sinon.stub(communication, 'getCrowdSecLapiMachines').resolves({ machines: [] });
    const localMachineRemoveStub = sinon
      .stub(communication, 'removeCrowdSecLapiMachine')
      .resolves({});
    const localBouncerRemoveStub = sinon.stub(communication, 'removeCrowdSecBouncer').resolves({});
    const secondMachineRemoveStub = sinon.stub(secondCommunication, 'removeCrowdSecLapiMachine');
    const secondBouncerRemoveStub = sinon.stub(secondCommunication, 'removeCrowdSecBouncer');

    await controller.removeMachine({
      params: { machine: 'fwcloud-machine-01' },
      session: { user: null },
    } as unknown as Request);
    await controller.removeBouncer({
      params: { bouncer: 'remote-bouncer' },
      session: { user: null },
    } as unknown as Request);

    expect(localMachineRemoveStub.calledOnceWithExactly('fwcloud-machine-01')).to.equal(true);
    expect(localBouncerRemoveStub.calledOnceWithExactly('remote-bouncer')).to.be.true;
    expect(secondMachineRemoveStub.called).to.be.false;
    expect(secondBouncerRemoveStub.called).to.be.false;
  });

  it('should report partial Machine validation and compensate failed Bouncer replication', async () => {
    const secondCommunication = new AgentCommunication({
      protocol: 'https',
      host: '192.0.2.21',
      port: 33033,
      apikey: 'second-central-api-key',
    });
    const localFirewall = (controller as any)._firewall as Firewall;
    localFirewall.clusterId = 1;
    const secondFirewall = Object.assign(new Firewall(), fwcProduct.firewall, {
      id: fwcProduct.firewall.id + 1,
      clusterId: 1,
      install_communication: FirewallInstallCommunication.Agent,
      install_protocol: FirewallInstallProtocol.HTTPS,
      getCommunication: async () => secondCommunication,
    });
    findInstallationStub
      .withArgs(fwcProduct.firewall.id)
      .resolves(Object.assign(new CrowdSecInstallation(), { mode: CrowdSecInstallationMode.Lapi }));
    sinon
      .stub(db.getSource().manager.getRepository(Firewall), 'find')
      .resolves([localFirewall, secondFirewall]);
    sinon.stub(communication, 'validateCrowdSecLapiMachine').resolves({ state: 'validated' });
    sinon
      .stub(secondCommunication, 'validateCrowdSecLapiMachine')
      .rejects(new Error('validation failed'));
    const localBouncerCleanupStub = sinon.stub(communication, 'removeCrowdSecBouncer').resolves({});
    const secondBouncerCleanupStub = sinon
      .stub(secondCommunication, 'removeCrowdSecBouncer')
      .resolves({});
    replicateCrowdSecLapiBouncerStub.onFirstCall().resolves({});
    replicateCrowdSecLapiBouncerStub.onSecondCall().rejects(new Error('replication failed'));

    const validationResponse = await controller.validateMachine({
      params: { machine: 'fwcloud-machine-01' },
      session: { user: null },
    } as unknown as Request);
    await expect(
      controller.registerBouncer({
        body: { name: 'partial-bouncer' },
        session: { user: null, uiPublicKey: 'ui-public-key' },
      } as unknown as Request),
    ).to.be.rejectedWith(Error, 'replication failed');

    expect(validationResponse.toJSON().data).to.include({ completed: false });
    expect((validationResponse.toJSON().data as { nodes: unknown[] }).nodes).to.have.length(2);
    expect(replicateCrowdSecLapiBouncerStub.callCount).to.equal(2);
    expect(localBouncerCleanupStub.calledOnceWithExactly('partial-bouncer')).to.be.true;
    expect(secondBouncerCleanupStub.called).to.be.false;
  });

  it('should not clean central Bouncer replicas when replication fails on the first node', async () => {
    const secondCommunication = new AgentCommunication({
      protocol: 'https',
      host: '192.0.2.21',
      port: 33033,
      apikey: 'second-central-api-key',
    });
    const localFirewall = (controller as any)._firewall as Firewall;
    localFirewall.clusterId = 1;
    const secondFirewall = Object.assign(new Firewall(), fwcProduct.firewall, {
      id: fwcProduct.firewall.id + 1,
      clusterId: 1,
      install_communication: FirewallInstallCommunication.Agent,
      install_protocol: FirewallInstallProtocol.HTTPS,
      getCommunication: async () => secondCommunication,
    });
    findInstallationStub
      .withArgs(fwcProduct.firewall.id)
      .resolves(Object.assign(new CrowdSecInstallation(), { mode: CrowdSecInstallationMode.Lapi }));
    sinon
      .stub(db.getSource().manager.getRepository(Firewall), 'find')
      .resolves([localFirewall, secondFirewall]);
    const localBouncerCleanupStub = sinon.stub(communication, 'removeCrowdSecBouncer').resolves({});
    const secondBouncerCleanupStub = sinon
      .stub(secondCommunication, 'removeCrowdSecBouncer')
      .resolves({});
    replicateCrowdSecLapiBouncerStub.onFirstCall().rejects(new Error('replication failed'));

    await expect(
      controller.registerBouncer({
        body: { name: 'first-node-bouncer' },
        session: { user: null, uiPublicKey: 'ui-public-key' },
      } as unknown as Request),
    ).to.be.rejectedWith(Error, 'replication failed');

    expect(replicateCrowdSecLapiBouncerStub.calledOnce).to.be.true;
    expect(localBouncerCleanupStub.called).to.be.false;
    expect(secondBouncerCleanupStub.called).to.be.false;
  });

  it('should clean only completed central Bouncer replicas when a later node fails', async () => {
    const secondCommunication = new AgentCommunication({
      protocol: 'https',
      host: '192.0.2.21',
      port: 33033,
      apikey: 'second-central-api-key',
    });
    const thirdCommunication = new AgentCommunication({
      protocol: 'https',
      host: '192.0.2.22',
      port: 33033,
      apikey: 'third-central-api-key',
    });
    const localFirewall = (controller as any)._firewall as Firewall;
    localFirewall.clusterId = 1;
    const secondFirewall = Object.assign(new Firewall(), fwcProduct.firewall, {
      id: fwcProduct.firewall.id + 1,
      clusterId: 1,
      install_communication: FirewallInstallCommunication.Agent,
      install_protocol: FirewallInstallProtocol.HTTPS,
      getCommunication: async () => secondCommunication,
    });
    const thirdFirewall = Object.assign(new Firewall(), fwcProduct.firewall, {
      id: fwcProduct.firewall.id + 2,
      clusterId: 1,
      install_communication: FirewallInstallCommunication.Agent,
      install_protocol: FirewallInstallProtocol.HTTPS,
      getCommunication: async () => thirdCommunication,
    });
    findInstallationStub
      .withArgs(fwcProduct.firewall.id)
      .resolves(Object.assign(new CrowdSecInstallation(), { mode: CrowdSecInstallationMode.Lapi }));
    sinon
      .stub(db.getSource().manager.getRepository(Firewall), 'find')
      .resolves([localFirewall, secondFirewall, thirdFirewall]);
    const localBouncerCleanupStub = sinon.stub(communication, 'removeCrowdSecBouncer').resolves({});
    const secondBouncerCleanupStub = sinon
      .stub(secondCommunication, 'removeCrowdSecBouncer')
      .resolves({});
    const thirdBouncerCleanupStub = sinon
      .stub(thirdCommunication, 'removeCrowdSecBouncer')
      .resolves({});
    replicateCrowdSecLapiBouncerStub.onFirstCall().resolves({});
    replicateCrowdSecLapiBouncerStub.onSecondCall().resolves({});
    replicateCrowdSecLapiBouncerStub.onThirdCall().rejects(new Error('replication failed'));

    await expect(
      controller.registerBouncer({
        body: { name: 'later-node-bouncer' },
        session: { user: null, uiPublicKey: 'ui-public-key' },
      } as unknown as Request),
    ).to.be.rejectedWith(Error, 'replication failed');

    expect(replicateCrowdSecLapiBouncerStub.callCount).to.equal(3);
    expect(localBouncerCleanupStub.calledOnceWithExactly('later-node-bouncer')).to.be.true;
    expect(secondBouncerCleanupStub.calledOnceWithExactly('later-node-bouncer')).to.be.true;
    expect(thirdBouncerCleanupStub.called).to.be.false;
  });

  it('should reject invalid or unauthorized CrowdSec LAPI machine operations', async () => {
    const machinesStub = sinon.stub(communication, 'getCrowdSecLapiMachines');
    const validateStub = sinon.stub(communication, 'validateCrowdSecLapiMachine');
    const removeStub = sinon.stub(communication, 'removeCrowdSecLapiMachine');

    await expect(
      controller.validateMachine({
        params: { machine: 'invalid machine' },
        session: { user: null },
      } as unknown as Request),
    ).to.be.rejectedWith(HttpException, 'Invalid CrowdSec machine name');

    managePolicyStub.resolves(Authorization.revoke());
    await expect(controller.machines({ session: { user: null } } as unknown as Request)).to.be
      .rejected;
    await expect(
      controller.removeMachine({
        params: { machine: 'fwcloud-machine-01' },
        session: { user: null },
      } as unknown as Request),
    ).to.be.rejected;

    expect(machinesStub.called).to.be.false;
    expect(validateStub.called).to.be.false;
    expect(removeStub.called).to.be.false;
  });

  it('should replicate a reauthenticated CrowdSec Machine across central LAPI nodes', async () => {
    const centralCommunication = new AgentCommunication({
      protocol: 'https',
      host: '192.0.2.20',
      port: 33033,
      apikey: 'central-api-key',
    });
    const secondCentralCommunication = new AgentCommunication({
      protocol: 'https',
      host: '192.0.2.21',
      port: 33033,
      apikey: 'second-central-api-key',
    });
    const centralFirewall = Object.assign(new Firewall(), fwcProduct.firewall, {
      id: fwcProduct.firewall.id + 1,
      clusterId: 1,
      install_communication: FirewallInstallCommunication.Agent,
      install_protocol: FirewallInstallProtocol.HTTPS,
      getCommunication: async () => centralCommunication,
    });
    const secondCentralFirewall = Object.assign(new Firewall(), fwcProduct.firewall, {
      id: fwcProduct.firewall.id + 2,
      clusterId: 1,
      install_communication: FirewallInstallCommunication.Agent,
      install_protocol: FirewallInstallProtocol.HTTPS,
      getCommunication: async () => secondCentralCommunication,
    });
    findInstallationStub.withArgs(fwcProduct.firewall.id).resolves(
      Object.assign(new CrowdSecInstallation(), {
        mode: CrowdSecInstallationMode.Machine,
        centralFirewallId: centralFirewall.id,
        machineName: 'fwcloud-machine-01',
        lapiUrl: 'http://192.0.2.20:8080',
        localRemediation: false,
        machineConnectivityPending: false,
      }),
    );
    const centralRepository = db.getSource().manager.getRepository(Firewall);
    sinon.stub(centralRepository, 'findOne').resolves(centralFirewall);
    sinon.stub(centralRepository, 'find').resolves([centralFirewall, secondCentralFirewall]);
    const configureStub = sinon
      .stub(centralCommunication, 'configureCrowdSecCentralLapi')
      .resolves({});
    const secondConfigureStub = sinon
      .stub(secondCentralCommunication, 'configureCrowdSecCentralLapi')
      .resolves({});
    const reauthenticateStub = sinon
      .stub(communication, 'reauthenticateCrowdSecMachine')
      .resolves({ state: 'validated' });
    const resumeStub = sinon.stub(communication, 'resumeCrowdSecMachine').resolves({});
    const setPendingStub = sinon
      .stub(CrowdSecInstallationRepository.prototype, 'setMachineConnectivityPending')
      .resolves(new CrowdSecInstallation());

    const response = await controller.reauthenticateMachine({
      session: { user: null },
    } as unknown as Request);

    expect(configureStub.calledOnceWithExactly('0.0.0.0:8080')).to.be.true;
    expect(secondConfigureStub.calledOnceWithExactly('0.0.0.0:8080')).to.be.true;
    expect(
      reauthenticateStub.calledOnceWithExactly({
        machineName: 'fwcloud-machine-01',
        lapiUrl: 'http://192.0.2.20:8080',
      }),
    ).to.be.true;
    expect(exportCrowdSecMachineCredentialsStub.calledOnceWithExactly('fwcloud-machine-01')).to.be
      .true;
    expect(
      replicateCrowdSecLapiMachineStub.alwaysCalledWithExactly(
        'fwcloud-machine-01',
        'machine-password',
      ),
    ).to.be.true;
    expect(replicateCrowdSecLapiMachineStub.callCount).to.equal(2);
    expect(resumeStub.calledOnceWithExactly('fwcloud-machine-01', false)).to.be.true;
    expect(setPendingStub.calledOnceWithExactly(fwcProduct.firewall.id, false)).to.be.true;
    expect(response.toJSON()).to.include({ status: 200 });
  });

  it('should clean every central LAPI node when reauthentication finalization fails', async () => {
    const centralCommunication = new AgentCommunication({
      protocol: 'https',
      host: '192.0.2.20',
      port: 33033,
      apikey: 'central-api-key',
    });
    const secondCentralCommunication = new AgentCommunication({
      protocol: 'https',
      host: '192.0.2.21',
      port: 33033,
      apikey: 'second-central-api-key',
    });
    const centralFirewall = Object.assign(new Firewall(), fwcProduct.firewall, {
      id: fwcProduct.firewall.id + 1,
      clusterId: 1,
      install_communication: FirewallInstallCommunication.Agent,
      install_protocol: FirewallInstallProtocol.HTTPS,
      getCommunication: async () => centralCommunication,
    });
    const secondCentralFirewall = Object.assign(new Firewall(), fwcProduct.firewall, {
      id: fwcProduct.firewall.id + 2,
      clusterId: 1,
      install_communication: FirewallInstallCommunication.Agent,
      install_protocol: FirewallInstallProtocol.HTTPS,
      getCommunication: async () => secondCentralCommunication,
    });
    findInstallationStub.withArgs(fwcProduct.firewall.id).resolves(
      Object.assign(new CrowdSecInstallation(), {
        mode: CrowdSecInstallationMode.Machine,
        centralFirewallId: centralFirewall.id,
        machineName: 'fwcloud-machine-01',
        lapiUrl: 'http://192.0.2.20:8080',
        localRemediation: true,
        machineConnectivityPending: true,
      }),
    );
    const centralRepository = db.getSource().manager.getRepository(Firewall);
    sinon.stub(centralRepository, 'findOne').resolves(centralFirewall);
    sinon.stub(centralRepository, 'find').resolves([centralFirewall, secondCentralFirewall]);
    sinon.stub(centralCommunication, 'configureCrowdSecCentralLapi').resolves({});
    sinon.stub(secondCentralCommunication, 'configureCrowdSecCentralLapi').resolves({});
    sinon.stub(communication, 'reauthenticateCrowdSecMachine').resolves({ state: 'validated' });
    sinon.stub(communication, 'activateCrowdSecMachine').rejects(new Error('activation failed'));
    sinon.stub(Firewall, 'getCrowdSecFirewallBouncerBackend').resolves('iptables');
    const localMachineCleanupStub = sinon
      .stub(centralCommunication, 'removeCrowdSecLapiMachine')
      .resolves({});
    const secondMachineCleanupStub = sinon
      .stub(secondCentralCommunication, 'removeCrowdSecLapiMachine')
      .resolves({});
    const localBouncerCleanupStub = sinon
      .stub(centralCommunication, 'removeCrowdSecBouncer')
      .resolves({});
    const secondBouncerCleanupStub = sinon
      .stub(secondCentralCommunication, 'removeCrowdSecBouncer')
      .resolves({});

    await expect(
      controller.reauthenticateMachine({ session: { user: null } } as unknown as Request),
    ).to.be.rejectedWith(Error, 'activation failed');

    expect(replicateCrowdSecLapiMachineStub.callCount).to.equal(2);
    expect(replicateCrowdSecLapiBouncerStub.callCount).to.equal(2);
    expect(localMachineCleanupStub.calledOnceWithExactly('fwcloud-machine-01')).to.be.true;
    expect(secondMachineCleanupStub.calledOnceWithExactly('fwcloud-machine-01')).to.be.true;
    expect(localBouncerCleanupStub.calledOnceWithExactly('fwcloud-machine-01')).to.be.true;
    expect(secondBouncerCleanupStub.calledOnceWithExactly('fwcloud-machine-01')).to.be.true;
  });

  it('should install and activate a CrowdSec machine through the selected central LAPI firewall', async () => {
    const listener = new EventEmitter();
    const channel = new Channel('crowdsec-machine-install', listener);
    const centralCommunication = new AgentCommunication({
      protocol: 'https',
      host: '192.0.2.20',
      port: 33033,
      apikey: 'central-api-key',
    });
    const centralFirewall = Object.assign(new Firewall(), fwcProduct.firewall, {
      id: fwcProduct.firewall.id + 1,
      install_communication: FirewallInstallCommunication.Agent,
      install_protocol: 'https',
      getCommunication: async () => centralCommunication,
    });
    const centralRepository = db.getSource().manager.getRepository(Firewall);
    const centralFirewallStub = sinon.stub(centralRepository, 'findOne').resolves(centralFirewall);
    const configureStub = sinon
      .stub(centralCommunication, 'configureCrowdSecCentralLapi')
      .resolves({ listen_uri: '0.0.0.0:8080' });
    const installStub = sinon.stub(communication, 'installCrowdSecMachine').resolves({
      machine_name: 'fwcloud-machine-01',
      state: 'pending',
    });
    const activateStub = sinon.stub(communication, 'activateCrowdSecMachine').resolves({
      machine_name: 'fwcloud-machine-01',
      state: 'validated',
      local_remediation: true,
    });
    sinon.stub(Firewall, 'getCrowdSecFirewallBouncerBackend').resolves('nftables');
    sinon.stub(Channel, 'fromRequest').resolves(channel);

    const response = await controller.installMachine({
      body: {
        centralFirewallId: centralFirewall.id,
        machineName: 'fwcloud-machine-01',
        lapiUrl: 'http://192.0.2.20:8080',
        localRemediation: true,
      },
      session: { user: null },
    } as unknown as Request);

    expect(
      centralFirewallStub.calledOnceWithExactly({
        where: { id: centralFirewall.id, fwCloudId: fwcProduct.firewall.fwCloudId },
      }),
    ).to.be.true;
    expect(configureStub.calledOnceWithExactly('0.0.0.0:8080')).to.be.true;
    expect(
      installStub.calledOnceWithExactly(
        {
          machineName: 'fwcloud-machine-01',
          lapiUrl: 'http://192.0.2.20:8080',
        },
        channel,
      ),
    ).to.be.true;
    expect(exportCrowdSecMachineCredentialsStub.calledOnceWithExactly('fwcloud-machine-01')).to.be
      .true;
    expect(
      replicateCrowdSecLapiMachineStub.calledOnceWithExactly(
        'fwcloud-machine-01',
        'machine-password',
      ),
    ).to.be.true;

    expect(replicateCrowdSecLapiBouncerStub.calledOnce).to.be.true;
    const generatedBouncerApiKey = replicateCrowdSecLapiBouncerStub.getCall(0).args[1];
    expect(generatedBouncerApiKey).to.be.a('string').and.not.empty;
    expect(
      activateStub.calledOnceWithExactly(
        {
          machineName: 'fwcloud-machine-01',
          localRemediation: true,
          backend: 'nftables',
          bouncerApiKey: generatedBouncerApiKey,
        },
        channel,
      ),
    ).to.be.true;
    expect(response.toJSON()).to.include({ status: 200 });
    expect(response.toJSON().data).to.deep.equal({
      machine: { machine_name: 'fwcloud-machine-01', state: 'pending' },
      validation: {
        nodes: [{ firewall_id: centralFirewall.id, name: centralFirewall.name, replication: {} }],
      },
      activation: {
        machine_name: 'fwcloud-machine-01',
        state: 'validated',
        local_remediation: true,
      },
    });
    expect(JSON.stringify(response.toJSON())).to.not.contain(generatedBouncerApiKey);
    expect(
      saveMachineInstallationStub.calledOnceWithExactly({
        firewallId: fwcProduct.firewall.id,
        centralFirewallId: centralFirewall.id,
        lapiUrl: 'http://192.0.2.20:8080',
        machineName: 'fwcloud-machine-01',
        localRemediation: true,
        ...pendingBouncer,
      }),
    ).to.be.true;
    const installedFirewall = await db
      .getSource()
      .manager.getRepository(Firewall)
      .findOneOrFail({
        where: { id: fwcProduct.firewall.id, fwCloudId: fwcProduct.fwcloud.id },
      });
    expect(installedFirewall.options & FireWallOptMask.CROWDSEC_COMPAT).to.equal(
      FireWallOptMask.CROWDSEC_COMPAT,
    );
  });

  it('should configure a Machine directly against an external LAPI', async () => {
    const channel = new Channel('crowdsec-external-machine', new EventEmitter());
    const installStub = sinon.stub(communication, 'installCrowdSecMachine').resolves({
      machine_name: 'external-machine',
      state: 'pending',
      installation_state: 'pending_validation',
      bouncer_configured: true,
    });
    sinon.stub(Firewall, 'getCrowdSecFirewallBouncerBackend').resolves('nftables');
    sinon.stub(Channel, 'fromRequest').resolves(channel);

    const response = await controller.installMachine({
      body: {
        machineName: 'external-machine',
        lapiUrl: 'https://192.0.2.20:8080',
        localRemediation: true,
        bouncerApiKey: 'external-bouncer-key',
      },
      session: { user: null },
    } as unknown as Request);

    expect(
      installStub.calledOnceWithExactly(
        {
          machineName: 'external-machine',
          lapiUrl: 'https://192.0.2.20:8080',
          localRemediation: true,
          backend: 'nftables',
          bouncerApiKey: 'external-bouncer-key',
        },
        channel,
      ),
    ).to.be.true;
    expect(
      saveExternalMachineInstallationStub.calledOnceWithExactly({
        firewallId: fwcProduct.firewall.id,
        lapiUrl: 'https://192.0.2.20:8080',
        machineName: 'external-machine',
        localRemediation: true,
        machineConnectivityPending: false,
        bouncerSetupState: CrowdSecBouncerSetupState.Configured,
        bouncerConfiguredBackend: 'nftables',
      }),
    ).to.be.true;
    expect(response.toJSON().data).to.deep.equal({
      machine: {
        machine_name: 'external-machine',
        state: 'pending',
        installation_state: 'pending_validation',
        bouncer_configured: true,
      },
      external_lapi: true,
    });
    expect(JSON.stringify(response.toJSON())).to.not.contain('external-bouncer-key');
  });

  it('should reject a loopback external LAPI URL before configuring a Machine', async () => {
    await expect(
      controller.installMachine({
        body: {
          machineName: 'external-machine',
          lapiUrl: 'http://127.0.0.1:8080',
          localRemediation: false,
        },
        session: { user: null },
      } as unknown as Request),
    ).to.be.rejectedWith('CrowdSec Local API URL must not use a loopback address');

    expect(saveExternalMachineInstallationStub.called).to.be.false;
  });

  it('should require confirmation without persisting an unreachable CrowdSec Machine', async () => {
    const centralCommunication = new AgentCommunication({
      protocol: 'https',
      host: '192.0.2.20',
      port: 33033,
      apikey: 'central-api-key',
    });
    const centralFirewall = Object.assign(new Firewall(), fwcProduct.firewall, {
      id: fwcProduct.firewall.id + 1,
      install_communication: FirewallInstallCommunication.Agent,
      install_protocol: 'https',
      getCommunication: async () => centralCommunication,
    });
    sinon.stub(db.getSource().manager.getRepository(Firewall), 'findOne').resolves(centralFirewall);
    sinon.stub(centralCommunication, 'configureCrowdSecCentralLapi').resolves({});
    sinon.stub(communication, 'installCrowdSecMachine').resolves({
      installation_state: 'connectivity_confirmation_required',
    });
    const validateStub = sinon.stub(centralCommunication, 'validateCrowdSecLapiMachine');
    const activateStub = sinon.stub(communication, 'activateCrowdSecMachine');
    sinon
      .stub(Channel, 'fromRequest')
      .resolves(new Channel('crowdsec-machine', new EventEmitter()));

    const response = await controller.installMachine({
      body: {
        centralFirewallId: centralFirewall.id,
        machineName: 'fwcloud-machine-01',
        lapiUrl: 'http://192.0.2.20:8080',
        localRemediation: false,
      },
      session: { user: null },
    } as unknown as Request);

    expect(response.toJSON().data).to.deep.equal({
      machine: { installation_state: 'connectivity_confirmation_required' },
      connectivity_confirmation_required: true,
    });
    expect(setCentralLapiEnabledStub.called).to.be.false;
    expect(saveMachineInstallationStub.called).to.be.false;
    expect(validateStub.called).to.be.false;
    expect(activateStub.called).to.be.false;
  });

  it('should require confirmation when the central CrowdSec agent is unreachable', async () => {
    const centralCommunication = new AgentCommunication({
      protocol: 'https',
      host: '192.0.2.20',
      port: 33033,
      apikey: 'central-api-key',
    });
    const centralFirewall = Object.assign(new Firewall(), fwcProduct.firewall, {
      id: fwcProduct.firewall.id + 1,
      install_communication: FirewallInstallCommunication.Agent,
      install_protocol: 'https',
      getCommunication: async () => centralCommunication,
    });
    sinon.stub(db.getSource().manager.getRepository(Firewall), 'findOne').resolves(centralFirewall);
    const configureStub = sinon.stub(centralCommunication, 'configureCrowdSecCentralLapi');
    const installStub = sinon.stub(communication, 'installCrowdSecMachine');
    pingStub.rejects(new Error('Central agent is unavailable'));
    sinon
      .stub(Channel, 'fromRequest')
      .resolves(new Channel('crowdsec-machine', new EventEmitter()));

    const response = await controller.installMachine({
      body: {
        centralFirewallId: centralFirewall.id,
        machineName: 'fwcloud-machine-01',
        lapiUrl: 'http://192.0.2.20:8080',
        localRemediation: false,
      },
      session: { user: null },
    } as unknown as Request);

    expect(response.toJSON().data).to.deep.equal({
      machine: { installation_state: 'connectivity_confirmation_required' },
      connectivity_confirmation_required: true,
      connectivity_confirmation_reason: 'central_agent_unreachable',
    });
    expect(configureStub.called).to.be.false;
    expect(installStub.called).to.be.false;
    expect(saveMachineInstallationStub.called).to.be.false;
  });

  it('should persist a CrowdSec Machine pending connectivity only after explicit confirmation', async () => {
    const centralCommunication = new AgentCommunication({
      protocol: 'https',
      host: '192.0.2.20',
      port: 33033,
      apikey: 'central-api-key',
    });
    const centralFirewall = Object.assign(new Firewall(), fwcProduct.firewall, {
      id: fwcProduct.firewall.id + 1,
      install_communication: FirewallInstallCommunication.Agent,
      install_protocol: 'https',
      getCommunication: async () => centralCommunication,
    });
    sinon.stub(db.getSource().manager.getRepository(Firewall), 'findOne').resolves(centralFirewall);
    sinon.stub(centralCommunication, 'configureCrowdSecCentralLapi').resolves({});
    const installStub = sinon.stub(communication, 'installCrowdSecMachine').resolves({
      installation_state: 'pending_connectivity',
    });
    const validateStub = sinon.stub(centralCommunication, 'validateCrowdSecLapiMachine');
    const activateStub = sinon.stub(communication, 'activateCrowdSecMachine');
    sinon
      .stub(Channel, 'fromRequest')
      .resolves(new Channel('crowdsec-machine', new EventEmitter()));

    const response = await controller.installMachine({
      body: {
        centralFirewallId: centralFirewall.id,
        machineName: 'fwcloud-machine-01',
        lapiUrl: 'http://192.0.2.20:8080',
        localRemediation: false,
        continueWithoutLapiConnectivity: true,
      },
      session: { user: null },
    } as unknown as Request);

    expect(
      installStub.calledOnceWithExactly(
        {
          machineName: 'fwcloud-machine-01',
          lapiUrl: 'http://192.0.2.20:8080',
          continueWithoutLapiConnectivity: true,
        },
        sinon.match.any,
      ),
    ).to.be.true;
    expect(response.toJSON().data).to.deep.equal({
      machine: { installation_state: 'pending_connectivity' },
      pending_connectivity: true,
    });
    expect(setCentralLapiEnabledStub.calledOnceWithExactly(centralFirewall.id, true)).to.be.true;
    expect(
      saveMachineInstallationStub.calledOnceWithExactly({
        firewallId: fwcProduct.firewall.id,
        centralFirewallId: centralFirewall.id,
        lapiUrl: 'http://192.0.2.20:8080',
        machineName: 'fwcloud-machine-01',
        localRemediation: false,
        machineConnectivityPending: true,
      }),
    ).to.be.true;
    const installedFirewall = await db
      .getSource()
      .manager.getRepository(Firewall)
      .findOneOrFail({
        where: { id: fwcProduct.firewall.id, fwCloudId: fwcProduct.fwcloud.id },
      });
    expect(installedFirewall.options & FireWallOptMask.CROWDSEC_COMPAT).to.equal(0);
    expect(validateStub.called).to.be.false;
    expect(activateStub.called).to.be.false;
  });

  it('should reject CrowdSec machine installation when the selected firewall is not LAPI', async () => {
    const centralFirewall = Object.assign(new Firewall(), fwcProduct.firewall, {
      id: fwcProduct.firewall.id + 1,
      install_communication: FirewallInstallCommunication.Agent,
      install_protocol: FirewallInstallProtocol.HTTPS,
    });
    sinon.stub(db.getSource().manager.getRepository(Firewall), 'findOne').resolves(centralFirewall);
    findInstallationStub
      .withArgs(centralFirewall.id)
      .resolves(
        Object.assign(new CrowdSecInstallation(), { mode: CrowdSecInstallationMode.Machine }),
      );
    const configureStub = sinon.stub(communication, 'configureCrowdSecCentralLapi');

    await expect(
      controller.installMachine({
        body: {
          centralFirewallId: centralFirewall.id,
          machineName: 'fwcloud-machine-01',
          lapiUrl: 'http://192.0.2.20:8080',
          localRemediation: false,
        },
        session: { user: null },
      } as unknown as Request),
    ).to.be.rejectedWith(
      HttpException,
      'Central CrowdSec firewall requires a LAPI CrowdSec installation',
    );

    expect(configureStub.called).to.be.false;
  });

  it('should reject CrowdSec Machine installation from a LAPI central firewall with dependents', async () => {
    findInstallationStub
      .withArgs(fwcProduct.firewall.id)
      .resolves(Object.assign(new CrowdSecInstallation(), { mode: CrowdSecInstallationMode.Lapi }));
    hasMachineDependentsStub.withArgs(fwcProduct.firewall.id).resolves(true);
    const centralFirewallStub = sinon.stub(
      db.getSource().manager.getRepository(Firewall),
      'findOne',
    );

    await expect(
      controller.installMachine({
        body: {
          centralFirewallId: fwcProduct.firewall.id + 1,
          machineName: 'fwcloud-machine-01',
          lapiUrl: 'http://192.0.2.20:8080',
          localRemediation: false,
        },
        session: { user: null },
      } as unknown as Request),
    ).to.be.rejectedWith(
      HttpException,
      'CrowdSec LAPI has dependent machines and cannot be converted to a Machine',
    );

    expect(centralFirewallStub.called).to.be.false;
  });

  it('should activate a CrowdSec machine without registering a Bouncer when remediation is disabled', async () => {
    const channel = new Channel('crowdsec-machine-install', new EventEmitter());
    const centralCommunication = new AgentCommunication({
      protocol: 'https',
      host: '192.0.2.20',
      port: 33033,
      apikey: 'central-api-key',
    });
    const centralFirewall = Object.assign(new Firewall(), fwcProduct.firewall, {
      id: fwcProduct.firewall.id + 1,
      install_communication: FirewallInstallCommunication.Agent,
      install_protocol: 'https',
      getCommunication: async () => centralCommunication,
    });
    sinon.stub(db.getSource().manager.getRepository(Firewall), 'findOne').resolves(centralFirewall);
    sinon.stub(centralCommunication, 'configureCrowdSecCentralLapi').resolves({});
    sinon.stub(centralCommunication, 'validateCrowdSecLapiMachine').resolves({});
    const backendStub = sinon.stub(Firewall, 'getCrowdSecFirewallBouncerBackend');
    sinon.stub(communication, 'installCrowdSecMachine').resolves({});
    const activateStub = sinon.stub(communication, 'activateCrowdSecMachine').resolves({});
    sinon.stub(Channel, 'fromRequest').resolves(channel);

    await controller.installMachine({
      body: {
        centralFirewallId: centralFirewall.id,
        machineName: 'fwcloud-machine-01',
        lapiUrl: 'http://192.0.2.20:8080',
        localRemediation: false,
      },
      session: { user: null },
    } as unknown as Request);

    expect(replicateCrowdSecLapiBouncerStub.called).to.equal(false);
    expect(backendStub.called).to.be.false;
    expect(
      activateStub.calledOnceWithExactly(
        {
          machineName: 'fwcloud-machine-01',
          localRemediation: false,
          backend: 'iptables',
          bouncerApiKey: undefined,
        },
        channel,
      ),
    ).to.be.true;
  });

  it('should change a CrowdSec Machine port in the current central LAPI', async () => {
    const channel = new Channel('crowdsec-machine-transition', new EventEmitter());
    const centralCommunication = new AgentCommunication({
      protocol: 'https',
      host: '192.0.2.20',
      port: 33033,
      apikey: 'central-api-key',
    });
    const centralFirewall = Object.assign(new Firewall(), fwcProduct.firewall, {
      id: fwcProduct.firewall.id + 1,
      install_communication: FirewallInstallCommunication.Agent,
      install_protocol: FirewallInstallProtocol.HTTPS,
      getCommunication: async () => centralCommunication,
    });
    const installation = Object.assign(new CrowdSecInstallation(), {
      mode: CrowdSecInstallationMode.Machine,
      centralFirewallId: centralFirewall.id,
      machineName: 'fwcloud-machine-01',
      lapiUrl: 'http://192.0.2.20:8080',
      localRemediation: false,
      bouncerSetupState: CrowdSecBouncerSetupState.NotApplicable,
      bouncerConfiguredBackend: null,
    });
    findInstallationStub.withArgs(fwcProduct.firewall.id).resolves(installation);
    sinon.stub(db.getSource().manager.getRepository(Firewall), 'findOne').resolves(centralFirewall);
    const configureCentralLapiStub = sinon
      .stub(centralCommunication, 'configureCrowdSecCentralLapi')
      .resolves({});
    const prepareStub = sinon
      .stub(communication, 'prepareCrowdSecTransition')
      .resolves({ phase: 'prepared' });
    const activateStub = sinon
      .stub(communication, 'activateCrowdSecTransition')
      .resolves({ phase: 'active_pending_finalize' });
    const finalizeStub = sinon
      .stub(communication, 'finalizeCrowdSecTransition')
      .resolves({ phase: 'completed' });
    sinon.stub(Channel, 'fromRequest').resolves(channel);

    const response = await controller.transitionMachineAddress({
      body: {
        confirm: true,
        mode: CrowdSecInstallationMode.Machine,
        centralFirewallId: centralFirewall.id,
        machineName: 'fwcloud-machine-01',
        lapiUrl: 'http://192.0.2.21:8081',
        localRemediation: false,
      },
      session: { user: null },
    } as unknown as Request);

    expect(prepareStub.calledOnce).to.be.true;
    expect(activateStub.calledOnce).to.be.true;
    expect(finalizeStub.calledOnce).to.be.true;
    expect(
      hasOtherMachineDependentsStub.calledOnceWithExactly(
        centralFirewall.id,
        fwcProduct.firewall.id,
      ),
    ).to.be.true;
    expect(configureCentralLapiStub.calledOnceWithExactly('0.0.0.0:8081')).to.be.true;
    expect(
      saveMachineInstallationStub.calledOnceWithExactly({
        firewallId: fwcProduct.firewall.id,
        centralFirewallId: centralFirewall.id,
        lapiUrl: 'http://192.0.2.21:8081',
        machineName: 'fwcloud-machine-01',
        localRemediation: false,
        bouncerSetupState: CrowdSecBouncerSetupState.NotApplicable,
        bouncerConfiguredBackend: null,
      }),
    ).to.be.true;
    expect(response.toJSON()).to.include({ status: 200 });
    expect(response.toJSON().data).to.include({ changed: true });
  });

  it('should leave a CrowdSec Machine unchanged when its central LAPI address is the same', async () => {
    findInstallationStub.withArgs(fwcProduct.firewall.id).resolves(
      Object.assign(new CrowdSecInstallation(), {
        mode: CrowdSecInstallationMode.Machine,
        centralFirewallId: fwcProduct.firewall.id + 1,
        machineName: 'fwcloud-machine-01',
        lapiUrl: 'http://192.0.2.20:8080',
        localRemediation: false,
      }),
    );
    const response = await controller.transitionMachineAddress({
      body: {
        confirm: true,
        mode: CrowdSecInstallationMode.Machine,
        centralFirewallId: fwcProduct.firewall.id + 1,
        machineName: 'fwcloud-machine-01',
        lapiUrl: 'http://192.0.2.20:8080',
        localRemediation: false,
      },
      session: { user: null },
    } as unknown as Request);

    expect(response.toJSON()).to.include({ status: 200 });
    expect(response.toJSON().data).to.deep.equal({
      changed: false,
      message: 'CrowdSec Local API address is unchanged',
    });
  });

  it('should move a CrowdSec Machine to a different central LAPI', async () => {
    const channel = new Channel('crowdsec-machine-transition', new EventEmitter());
    const sourceCentralCommunication = new AgentCommunication({
      protocol: 'https',
      host: '192.0.2.20',
      port: 33033,
      apikey: 'source-central-api-key',
    });
    const targetCentralCommunication = new AgentCommunication({
      protocol: 'https',
      host: '192.0.2.30',
      port: 33033,
      apikey: 'target-central-api-key',
    });
    const sourceCentralFirewall = Object.assign(new Firewall(), fwcProduct.firewall, {
      id: fwcProduct.firewall.id + 1,
      install_communication: FirewallInstallCommunication.Agent,
      install_protocol: FirewallInstallProtocol.HTTPS,
      getCommunication: async () => sourceCentralCommunication,
    });
    const targetCentralFirewall = Object.assign(new Firewall(), fwcProduct.firewall, {
      id: fwcProduct.firewall.id + 2,
      clusterId: 1,
      install_communication: FirewallInstallCommunication.Agent,
      install_protocol: FirewallInstallProtocol.HTTPS,
      getCommunication: async () => targetCentralCommunication,
    });
    const secondTargetCentralCommunication = new AgentCommunication({
      protocol: 'https',
      host: '192.0.2.31',
      port: 33033,
      apikey: 'second-target-central-api-key',
    });
    const secondTargetCentralFirewall = Object.assign(new Firewall(), fwcProduct.firewall, {
      id: fwcProduct.firewall.id + 3,
      clusterId: 1,
      install_communication: FirewallInstallCommunication.Agent,
      install_protocol: FirewallInstallProtocol.HTTPS,
      getCommunication: async () => secondTargetCentralCommunication,
    });
    findInstallationStub.withArgs(fwcProduct.firewall.id).resolves(
      Object.assign(new CrowdSecInstallation(), {
        mode: CrowdSecInstallationMode.Machine,
        centralFirewallId: sourceCentralFirewall.id,
        machineName: 'fwcloud-machine-01',
        lapiUrl: 'http://192.0.2.20:8080',
        localRemediation: false,
      }),
    );
    sinon
      .stub(db.getSource().manager.getRepository(Firewall), 'findOne')
      .callsFake(async ({ where }) => {
        const id = Array.isArray(where) ? undefined : where?.id;
        if (id === sourceCentralFirewall.id) {
          return sourceCentralFirewall;
        }

        return id === targetCentralFirewall.id ? targetCentralFirewall : null;
      });
    sinon
      .stub(db.getSource().manager.getRepository(Firewall), 'find')
      .resolves([targetCentralFirewall, secondTargetCentralFirewall]);
    const configureStub = sinon
      .stub(targetCentralCommunication, 'configureCrowdSecCentralLapi')
      .resolves({ listen_uri: '0.0.0.0:8080' });
    const secondConfigureStub = sinon
      .stub(secondTargetCentralCommunication, 'configureCrowdSecCentralLapi')
      .resolves({ listen_uri: '0.0.0.0:8080' });
    const prepareStub = sinon
      .stub(communication, 'prepareCrowdSecTransition')
      .resolves({ phase: 'awaiting_validation' });
    const activateStub = sinon
      .stub(communication, 'activateCrowdSecTransition')
      .resolves({ phase: 'active_pending_finalize' });
    const finalizeStub = sinon
      .stub(communication, 'finalizeCrowdSecTransition')
      .resolves({ phase: 'completed' });
    const removeSourceMachineStub = sinon
      .stub(sourceCentralCommunication, 'removeCrowdSecLapiMachine')
      .resolves({ message: 'removed' });
    sinon.stub(Channel, 'fromRequest').resolves(channel);

    const response = await controller.transitionMachineCentralLapi({
      body: {
        confirm: true,
        mode: CrowdSecInstallationMode.Machine,
        centralFirewallId: targetCentralFirewall.id,
        machineName: 'fwcloud-machine-01',
        lapiUrl: 'http://192.0.2.30:8080',
        localRemediation: false,
      },
      session: { user: null },
    } as unknown as Request);

    expect(configureStub.calledOnceWithExactly('0.0.0.0:8080')).to.be.true;
    expect(secondConfigureStub.calledOnceWithExactly('0.0.0.0:8080')).to.be.true;
    expect(exportCrowdSecMachineCredentialsStub.calledOnceWithExactly('fwcloud-machine-01')).to.be
      .true;
    expect(
      replicateCrowdSecLapiMachineStub.alwaysCalledWithExactly(
        'fwcloud-machine-01',
        'machine-password',
      ),
    ).to.be.true;
    expect(replicateCrowdSecLapiMachineStub.callCount).to.equal(2);
    expect(prepareStub.calledOnce).to.be.true;

    expect(activateStub.calledOnce).to.be.true;
    expect(finalizeStub.calledOnce).to.be.true;
    expect(removeSourceMachineStub.calledOnceWithExactly('fwcloud-machine-01')).to.be.true;
    expect(
      saveMachineInstallationStub.calledOnceWithExactly({
        firewallId: fwcProduct.firewall.id,
        centralFirewallId: targetCentralFirewall.id,
        lapiUrl: 'http://192.0.2.30:8080',
        machineName: 'fwcloud-machine-01',
        localRemediation: false,
        bouncerSetupState: CrowdSecBouncerSetupState.NotApplicable,
        bouncerConfiguredBackend: null,
      }),
    ).to.be.true;
    expect(response.toJSON()).to.include({ status: 200 });
    expect(response.toJSON().data).to.include({
      changed: true,
      source_machine_removed: true,
    });
  });

  it('should enable managed local remediation for a CrowdSec Machine', async () => {
    const channel = new Channel('crowdsec-machine-transition', new EventEmitter());
    const centralCommunication = new AgentCommunication({
      protocol: 'https',
      host: '192.0.2.20',
      port: 33033,
      apikey: 'central-api-key',
    });
    const centralFirewall = Object.assign(new Firewall(), fwcProduct.firewall, {
      id: fwcProduct.firewall.id + 1,
      install_communication: FirewallInstallCommunication.Agent,
      install_protocol: FirewallInstallProtocol.HTTPS,
      getCommunication: async () => centralCommunication,
    });
    findInstallationStub.withArgs(fwcProduct.firewall.id).resolves(
      Object.assign(new CrowdSecInstallation(), {
        mode: CrowdSecInstallationMode.Machine,
        centralFirewallId: centralFirewall.id,
        machineName: 'fwcloud-machine-01',
        lapiUrl: 'http://192.0.2.20:8080',
        localRemediation: false,
      }),
    );
    sinon.stub(db.getSource().manager.getRepository(Firewall), 'findOne').resolves(centralFirewall);
    sinon.stub(centralCommunication, 'configureCrowdSecCentralLapi').resolves({});
    sinon.stub(communication, 'prepareCrowdSecTransition').resolves({ phase: 'prepared' });
    sinon.stub(communication, 'activateCrowdSecTransition').resolves({
      phase: 'active_pending_finalize',
    });
    sinon.stub(communication, 'finalizeCrowdSecTransition').resolves({ phase: 'completed' });
    sinon.stub(Firewall, 'getCrowdSecFirewallBouncerBackend').resolves('nftables');
    sinon.stub(Channel, 'fromRequest').resolves(channel);

    const response = await controller.transitionMachineRemediation({
      body: {
        confirm: true,
        mode: CrowdSecInstallationMode.Machine,
        centralFirewallId: centralFirewall.id,
        machineName: 'fwcloud-machine-01',
        lapiUrl: 'http://192.0.2.20:8080',
        localRemediation: true,
      },
      session: { user: null },
    } as unknown as Request);

    expect(replicateCrowdSecLapiBouncerStub.calledOnce).to.be.true;
    expect(replicateCrowdSecLapiBouncerStub.firstCall.args[0]).to.equal('fwcloud-machine-01');
    expect(replicateCrowdSecLapiBouncerStub.firstCall.args[1]).to.be.a('string');
    expect(
      saveMachineInstallationStub.calledOnceWithExactly({
        firewallId: fwcProduct.firewall.id,
        centralFirewallId: centralFirewall.id,
        lapiUrl: 'http://192.0.2.20:8080',
        machineName: 'fwcloud-machine-01',
        localRemediation: true,
        ...pendingBouncer,
      }),
    ).to.be.true;
    expect(response.toJSON()).to.include({ status: 200 });
    expect(JSON.stringify(response.toJSON())).to.not.contain('central-bouncer-key');
  });

  it('should convert a LAPI CrowdSec installation to a Machine without local remediation', async () => {
    const channel = new Channel('crowdsec-role-transition', new EventEmitter());
    const centralCommunication = new AgentCommunication({
      protocol: 'https',
      host: '192.0.2.20',
      port: 33033,
      apikey: 'central-api-key',
    });
    const centralFirewall = Object.assign(new Firewall(), fwcProduct.firewall, {
      id: fwcProduct.firewall.id + 1,
      install_communication: FirewallInstallCommunication.Agent,
      install_protocol: FirewallInstallProtocol.HTTPS,
      getCommunication: async () => centralCommunication,
    });
    findInstallationStub
      .withArgs(fwcProduct.firewall.id)
      .resolves(Object.assign(new CrowdSecInstallation(), { mode: CrowdSecInstallationMode.Lapi }));
    sinon.stub(db.getSource().manager.getRepository(Firewall), 'findOne').resolves(centralFirewall);
    sinon.stub(centralCommunication, 'configureCrowdSecCentralLapi').resolves({});
    const prepareStub = sinon
      .stub(communication, 'prepareCrowdSecTransition')
      .resolves({ phase: 'awaiting_validation' });
    sinon.stub(communication, 'activateCrowdSecTransition').resolves({
      phase: 'active_pending_finalize',
    });
    sinon.stub(communication, 'finalizeCrowdSecTransition').resolves({ phase: 'completed' });
    sinon.stub(Channel, 'fromRequest').resolves(channel);

    const response = await controller.transitionCrowdSecRole({
      body: {
        confirm: true,
        mode: CrowdSecInstallationMode.Machine,
        centralFirewallId: centralFirewall.id,
        machineName: 'fwcloud-machine-01',
        lapiUrl: 'http://192.0.2.20:8080',
        localRemediation: false,
      },
      session: { user: null },
    } as unknown as Request);

    expect(prepareStub.calledOnce).to.equal(true);
    expect(exportCrowdSecMachineCredentialsStub.calledOnceWithExactly('fwcloud-machine-01')).to.be
      .true;
    expect(
      replicateCrowdSecLapiMachineStub.calledOnceWithExactly(
        'fwcloud-machine-01',
        'machine-password',
      ),
    ).to.be.true;
    expect(
      saveMachineInstallationStub.calledOnceWithExactly({
        firewallId: fwcProduct.firewall.id,
        centralFirewallId: centralFirewall.id,
        lapiUrl: 'http://192.0.2.20:8080',
        machineName: 'fwcloud-machine-01',
        localRemediation: false,
        bouncerSetupState: CrowdSecBouncerSetupState.NotApplicable,
        bouncerConfiguredBackend: null,
      }),
    ).to.be.true;
  });

  it('should reject converting a central LAPI with dependent Machines', async () => {
    findInstallationStub
      .withArgs(fwcProduct.firewall.id)
      .resolves(Object.assign(new CrowdSecInstallation(), { mode: CrowdSecInstallationMode.Lapi }));
    hasMachineDependentsStub.withArgs(fwcProduct.firewall.id).resolves(true);
    const centralFirewallStub = sinon.stub(
      db.getSource().manager.getRepository(Firewall),
      'findOne',
    );

    await expect(
      controller.transitionCrowdSecRole({
        body: {
          confirm: true,
          mode: CrowdSecInstallationMode.Machine,
          centralFirewallId: fwcProduct.firewall.id + 1,
          machineName: 'fwcloud-machine-01',
          lapiUrl: 'http://192.0.2.20:8080',
          localRemediation: false,
        },
        session: { user: null },
      } as unknown as Request),
    ).to.be.rejectedWith(
      HttpException,
      'CrowdSec LAPI has dependent machines and cannot be converted to a Machine',
    );

    expect(centralFirewallStub.called).to.be.false;
  });

  it('should reject CrowdSec role transitions without access before contacting the agent', async () => {
    managePolicyStub.resolves(Authorization.revoke());
    await expect(
      controller.transitionCrowdSecRole({
        body: {
          confirm: true,
          mode: CrowdSecInstallationMode.Lapi,
          localRemediation: true,
        },
        session: { user: null },
      } as unknown as Request),
    ).to.be.rejected;
    expect(managePolicyStub.calledOnce).to.equal(true);
    expect(findInstallationStub.called).to.equal(false);
  });

  it('should restore a CrowdSec Machine as LAPI and retain its central Bouncer for manual cleanup', async () => {
    const channel = new Channel('crowdsec-role-transition', new EventEmitter());
    const centralCommunication = new AgentCommunication({
      protocol: 'https',
      host: '192.0.2.20',
      port: 33033,
      apikey: 'central-api-key',
    });
    const centralFirewall = Object.assign(new Firewall(), fwcProduct.firewall, {
      id: fwcProduct.firewall.id + 1,
      install_communication: FirewallInstallCommunication.Agent,
      install_protocol: FirewallInstallProtocol.HTTPS,
      getCommunication: async () => centralCommunication,
    });
    findInstallationStub.withArgs(fwcProduct.firewall.id).resolves(
      Object.assign(new CrowdSecInstallation(), {
        mode: CrowdSecInstallationMode.Machine,
        centralFirewallId: centralFirewall.id,
        machineName: 'fwcloud-machine-01',
        lapiUrl: 'http://192.0.2.20:8080',
        localRemediation: true,
      }),
    );
    sinon.stub(db.getSource().manager.getRepository(Firewall), 'findOne').resolves(centralFirewall);
    sinon.stub(Firewall, 'getCrowdSecFirewallBouncerBackend').resolves('nftables');
    sinon.stub(communication, 'prepareCrowdSecTransition').resolves({ phase: 'prepared' });
    const removeMachineStub = sinon
      .stub(centralCommunication, 'removeCrowdSecLapiMachine')
      .resolves({ message: 'removed' });
    const activateStub = sinon.stub(communication, 'activateCrowdSecTransition').resolves({
      phase: 'active_pending_finalize',
    });
    const configureStub = sinon
      .stub(communication, 'configureCrowdSecCentralLapi')
      .resolves({ listen_uri: '0.0.0.0:8080' });
    sinon.stub(communication, 'finalizeCrowdSecTransition').resolves({ phase: 'completed' });
    sinon.stub(Channel, 'fromRequest').resolves(channel);

    const response = await controller.transitionCrowdSecRole({
      body: {
        confirm: true,
        mode: CrowdSecInstallationMode.Lapi,
        localRemediation: true,
      },
      session: { user: null },
    } as unknown as Request);

    expect(removeMachineStub.calledOnceWithExactly('fwcloud-machine-01')).to.be.true;
    expect(activateStub.calledBefore(removeMachineStub)).to.be.true;
    expect(saveLapiInstallationStub.calledOnceWithExactly(fwcProduct.firewall.id, pendingBouncer))
      .to.be.true;
    expect(configureStub.calledOnceWithExactly('0.0.0.0:8080')).to.be.true;
    expect(setCentralLapiEnabledStub.calledOnceWithExactly(fwcProduct.firewall.id, true)).to.be
      .true;
    expect(response.toJSON()).to.include({ status: 200 });
    expect(response.toJSON().data).to.include({
      source_machine_removed: true,
      source_bouncer_cleanup_required: true,
    });
  });

  it('should restore a pending Machine as LAPI without contacting its central LAPI', async () => {
    const channel = new Channel('crowdsec-pending-machine-role-transition', new EventEmitter());
    findInstallationStub.withArgs(fwcProduct.firewall.id).resolves(
      Object.assign(new CrowdSecInstallation(), {
        mode: CrowdSecInstallationMode.Machine,
        centralFirewallId: fwcProduct.firewall.id + 1,
        machineName: 'fwcloud-machine-01',
        lapiUrl: 'http://192.0.2.20:8080',
        localRemediation: true,
        machineConnectivityPending: true,
      }),
    );
    sinon.stub(Firewall, 'getCrowdSecFirewallBouncerBackend').resolves('iptables');
    const prepareStub = sinon.stub(communication, 'prepareCrowdSecTransition').resolves({
      phase: 'prepared',
    });
    sinon.stub(communication, 'activateCrowdSecTransition').resolves({
      phase: 'active_pending_finalize',
    });
    sinon.stub(communication, 'finalizeCrowdSecTransition').resolves({ phase: 'completed' });
    sinon.stub(Channel, 'fromRequest').resolves(channel);

    const response = await controller.transitionCrowdSecRole({
      body: {
        confirm: true,
        mode: CrowdSecInstallationMode.Lapi,
        localRemediation: true,
      },
      session: { user: null },
    } as unknown as Request);

    expect(prepareStub.calledOnce).to.be.true;
    expect(
      prepareStub.calledWithMatch({
        expected: { localRemediation: false },
        machineConnectivityPending: true,
      }),
    ).to.be.true;
    expect(saveLapiInstallationStub.calledOnceWithExactly(fwcProduct.firewall.id, pendingBouncer))
      .to.be.true;
    expect(response.toJSON().data).to.include({
      source_machine_removed: true,
      source_bouncer_cleanup_required: false,
    });
  });

  it('should retain the Machine topology when LAPI restoration fails before activation', async () => {
    const channel = new Channel('crowdsec-role-transition', new EventEmitter());
    const centralCommunication = new AgentCommunication({
      protocol: 'https',
      host: '192.0.2.20',
      port: 33033,
      apikey: 'central-api-key',
    });
    const centralFirewall = Object.assign(new Firewall(), fwcProduct.firewall, {
      id: fwcProduct.firewall.id + 1,
      install_communication: FirewallInstallCommunication.Agent,
      install_protocol: FirewallInstallProtocol.HTTPS,
      getCommunication: async () => centralCommunication,
    });
    findInstallationStub.withArgs(fwcProduct.firewall.id).resolves(
      Object.assign(new CrowdSecInstallation(), {
        mode: CrowdSecInstallationMode.Machine,
        centralFirewallId: centralFirewall.id,
        machineName: 'fwcloud-machine-01',
        lapiUrl: 'http://192.0.2.20:8080',
        localRemediation: false,
      }),
    );
    sinon.stub(db.getSource().manager.getRepository(Firewall), 'findOne').resolves(centralFirewall);
    sinon.stub(Firewall, 'getCrowdSecFirewallBouncerBackend').resolves('iptables');
    sinon.stub(communication, 'prepareCrowdSecTransition').resolves({ phase: 'prepared' });
    const activateStub = sinon
      .stub(communication, 'activateCrowdSecTransition')
      .rejects(new Error('Activation failed'));
    const recoverStub = sinon
      .stub(communication, 'recoverCrowdSecTransition')
      .resolves({ phase: 'rolled_back' });
    const removeMachineStub = sinon.stub(centralCommunication, 'removeCrowdSecLapiMachine');
    sinon.stub(Channel, 'fromRequest').resolves(channel);

    await expect(
      controller.transitionCrowdSecRole({
        body: {
          confirm: true,
          mode: CrowdSecInstallationMode.Lapi,
          localRemediation: true,
        },
        session: { user: null },
      } as unknown as Request),
    ).to.be.rejectedWith('Activation failed');

    expect(activateStub.calledOnce).to.be.true;
    expect(recoverStub.calledOnce).to.be.true;
    expect(removeMachineStub.called).to.be.false;
    expect(saveLapiInstallationStub.called).to.be.false;
  });

  it('should persist LAPI topology when central Machine cleanup fails', async () => {
    const channel = new Channel('crowdsec-role-transition', new EventEmitter());
    const centralCommunication = new AgentCommunication({
      protocol: 'https',
      host: '192.0.2.20',
      port: 33033,
      apikey: 'central-api-key',
    });
    const centralFirewall = Object.assign(new Firewall(), fwcProduct.firewall, {
      id: fwcProduct.firewall.id + 1,
      install_communication: FirewallInstallCommunication.Agent,
      install_protocol: FirewallInstallProtocol.HTTPS,
      getCommunication: async () => centralCommunication,
    });
    findInstallationStub.withArgs(fwcProduct.firewall.id).resolves(
      Object.assign(new CrowdSecInstallation(), {
        mode: CrowdSecInstallationMode.Machine,
        centralFirewallId: centralFirewall.id,
        machineName: 'fwcloud-machine-01',
        lapiUrl: 'http://192.0.2.20:8080',
        localRemediation: false,
      }),
    );
    sinon.stub(db.getSource().manager.getRepository(Firewall), 'findOne').resolves(centralFirewall);
    sinon.stub(Firewall, 'getCrowdSecFirewallBouncerBackend').resolves('iptables');
    sinon.stub(communication, 'prepareCrowdSecTransition').resolves({ phase: 'prepared' });
    sinon.stub(communication, 'activateCrowdSecTransition').resolves({
      phase: 'active_pending_finalize',
    });
    sinon.stub(communication, 'finalizeCrowdSecTransition').resolves({ phase: 'completed' });
    sinon
      .stub(centralCommunication, 'removeCrowdSecLapiMachine')
      .rejects(new Error('Central cleanup failed'));
    sinon.stub(Channel, 'fromRequest').resolves(channel);

    const response = await controller.transitionCrowdSecRole({
      body: {
        confirm: true,
        mode: CrowdSecInstallationMode.Lapi,
        localRemediation: true,
      },
      session: { user: null },
    } as unknown as Request);

    expect(saveLapiInstallationStub.calledOnceWithExactly(fwcProduct.firewall.id, pendingBouncer))
      .to.be.true;
    expect(response.toJSON()).to.include({ status: 200 });
    expect(response.toJSON().data).to.include({ source_machine_removed: false });
  });

  it('should compensate central LAPI Machine and Bouncer replicas when activation fails', async () => {
    const channel = new Channel('crowdsec-machine-install', new EventEmitter());
    const centralCommunication = new AgentCommunication({
      protocol: 'https',
      host: '192.0.2.20',
      port: 33033,
      apikey: 'central-api-key',
    });
    const centralFirewall = Object.assign(new Firewall(), fwcProduct.firewall, {
      id: fwcProduct.firewall.id + 1,
      install_communication: FirewallInstallCommunication.Agent,
      install_protocol: 'https',
      getCommunication: async () => centralCommunication,
    });
    sinon.stub(db.getSource().manager.getRepository(Firewall), 'findOne').resolves(centralFirewall);
    sinon.stub(centralCommunication, 'configureCrowdSecCentralLapi').resolves({});
    sinon.stub(centralCommunication, 'validateCrowdSecLapiMachine').resolves({});
    const removeBouncerStub = sinon
      .stub(centralCommunication, 'removeCrowdSecBouncer')
      .resolves({});
    const removeMachineStub = sinon
      .stub(centralCommunication, 'removeCrowdSecLapiMachine')
      .resolves({});
    sinon.stub(Firewall, 'getCrowdSecFirewallBouncerBackend').resolves('iptables');
    sinon.stub(communication, 'installCrowdSecMachine').resolves({});
    sinon.stub(communication, 'activateCrowdSecMachine').rejects(new Error('Activation failed'));
    sinon.stub(Channel, 'fromRequest').resolves(channel);
    const compatibilityStub = sinon.stub(FirewallRepository.prototype, 'setCrowdSecCompatibility');

    await expect(
      controller.installMachine({
        body: {
          centralFirewallId: centralFirewall.id,
          machineName: 'fwcloud-machine-01',
          lapiUrl: 'http://192.0.2.20:8080',
          localRemediation: true,
        },
        session: { user: null },
      } as unknown as Request),
    ).to.be.rejectedWith('Activation failed');

    expect(removeBouncerStub.calledOnceWithExactly('fwcloud-machine-01')).to.be.true;
    expect(removeMachineStub.calledOnceWithExactly('fwcloud-machine-01')).to.be.true;
    expect(compatibilityStub.called).to.be.false;
    expect(saveMachineInstallationStub.called).to.be.false;
  });

  it('should reject CrowdSec machine installation without access before contacting the agents', async () => {
    managePolicyStub.resolves(Authorization.revoke());
    const centralFirewallStub = sinon.stub(
      db.getSource().manager.getRepository(Firewall),
      'findOne',
    );
    const installStub = sinon.stub(communication, 'installCrowdSecMachine');

    await expect(
      controller.installMachine({
        body: {
          centralFirewallId: fwcProduct.firewall.id + 1,
          machineName: 'fwcloud-machine-01',
          lapiUrl: 'http://192.0.2.20:8080',
          localRemediation: false,
        },
        session: { user: null },
      } as unknown as Request),
    ).to.be.rejected;

    expect(centralFirewallStub.called).to.equal(false);
    expect(installStub.called).to.be.false;
  });

  it('should return the newly generated CrowdSec bouncer key encrypted for the UI session', async () => {
    const bouncer = { name: 'remote-bouncer', api_key: 'generated-api-key' };
    const registerStub = sinon.stub(communication, 'registerCrowdSecBouncer').resolves(bouncer);
    const encryptStub = sinon.stub(PgpHelper.prototype, 'encrypt').resolves('encrypted-api-key');

    const response = await controller.registerBouncer({
      body: { name: 'remote-bouncer' },
      session: { user: null, uiPublicKey: 'ui-public-key' },
    } as unknown as Request);

    expect(registerStub.calledOnceWithExactly('remote-bouncer')).to.be.true;
    expect(encryptStub.calledOnceWithExactly('generated-api-key')).to.be.true;
    expect(response.toJSON()).to.include({ status: 200 });
    expect(response.toJSON().data).to.deep.equal({
      name: 'remote-bouncer',
      api_key: 'encrypted-api-key',
    });
  });

  it('should remove a CrowdSec bouncer through the agent', async () => {
    const bouncer = { name: 'remote-bouncer', message: 'Removed' };
    const removeStub = sinon.stub(communication, 'removeCrowdSecBouncer').resolves(bouncer);

    const response = await controller.removeBouncer({
      params: { bouncer: 'remote-bouncer' },
      session: { user: null },
    } as unknown as Request);

    expect(removeStub.calledOnceWithExactly('remote-bouncer')).to.be.true;
    expect(response.toJSON()).to.include({ status: 200, data: bouncer });
  });

  it('should reject the reserved FWCloud bouncer name before contacting the agent', async () => {
    const registerStub = sinon.stub(communication, 'registerCrowdSecBouncer');
    const removeStub = sinon.stub(communication, 'removeCrowdSecBouncer');

    await expect(
      controller.registerBouncer({
        body: { name: 'fwcloud' },
        session: { user: null },
      } as unknown as Request),
    ).to.be.rejectedWith(HttpException, 'The FWCloud bouncer name is reserved');
    await expect(
      controller.removeBouncer({
        params: { bouncer: 'fwcloud' },
        session: { user: null },
      } as unknown as Request),
    ).to.be.rejectedWith(HttpException, 'The FWCloud bouncer name is reserved');
    expect(registerStub.called).to.be.false;
    expect(removeStub.called).to.be.false;
  });

  it('should reject CrowdSec bouncer mutations without access before contacting the agent', async () => {
    managePolicyStub.resolves(Authorization.revoke());
    const registerStub = sinon.stub(communication, 'registerCrowdSecBouncer');
    const removeStub = sinon.stub(communication, 'removeCrowdSecBouncer');

    await expect(
      controller.registerBouncer({
        body: { name: 'remote-bouncer' },
        session: { user: null },
      } as unknown as Request),
    ).to.be.rejected;
    await expect(
      controller.removeBouncer({
        params: { bouncer: 'remote-bouncer' },
        session: { user: null },
      } as unknown as Request),
    ).to.be.rejected;
    expect(registerStub.called).to.equal(false);
    expect(removeStub.called).to.be.false;
  });

  it('should delete one CrowdSec decision through the agent', async () => {
    const decision = { operation: 'delete', decision_id: '123', deleted_count: 1 };
    const deleteStub = sinon.stub(communication, 'deleteCrowdSecDecision').resolves(decision);

    const response = await controller.deleteDecision({
      params: { decision: '123' },
      session: { user: null },
    } as unknown as Request);

    expect(deleteStub.calledOnceWithExactly('123')).to.be.true;
    expect(response.toJSON()).to.include({ status: 200, data: decision });
  });

  it('should reject an invalid CrowdSec decision ID before contacting the agent', async () => {
    const deleteStub = sinon.stub(communication, 'deleteCrowdSecDecision');

    await expect(
      controller.deleteDecision({
        params: { decision: 'invalid' },
        session: { user: null },
      } as unknown as Request),
    ).to.be.rejectedWith(HttpException, 'Invalid CrowdSec decision ID');
    expect(deleteStub.called).to.be.false;
  });

  it('should forward confirmed CrowdSec decision flushes to the agent', async () => {
    const decisions = { operation: 'flush', deleted_count: 4 };
    const flushStub = sinon.stub(communication, 'flushCrowdSecDecisions').resolves(decisions);

    const response = await controller.flushDecisions({
      body: { confirm: true },
      session: { user: null },
    } as unknown as Request);

    expect(flushStub.calledOnceWithExactly(true)).to.be.true;
    expect(response.toJSON()).to.include({ status: 200, data: decisions });
  });

  it('should reject CrowdSec decision mutations without access before contacting the agent', async () => {
    managePolicyStub.resolves(Authorization.revoke());
    const deleteStub = sinon.stub(communication, 'deleteCrowdSecDecision');
    const flushStub = sinon.stub(communication, 'flushCrowdSecDecisions');

    await expect(
      controller.deleteDecision({
        params: { decision: '123' },
        session: { user: null },
      } as unknown as Request),
    ).to.be.rejected;
    await expect(
      controller.flushDecisions({
        body: { confirm: true },
        session: { user: null },
      } as unknown as Request),
    ).to.be.rejected;
    expect(deleteStub.called).to.equal(false);
    expect(flushStub.called).to.be.false;
  });

  it('should forward the installed collection filter to the agent', async () => {
    const collections = { collections: [] };
    const collectionsStub = sinon
      .stub(communication, 'getCrowdSecCollections')
      .resolves(collections);

    const response: ResponseBuilder = await controller.collections({
      query: { installed: 'true' },
      session: { user: null },
    } as unknown as Request);

    expect(collectionsStub.calledOnceWithExactly(true)).to.be.true;
    expect(response.toJSON()).to.include({ status: 200, data: collections });
  });

  it('should request all collections when the installed filter is omitted', async () => {
    const collectionsStub = sinon.stub(communication, 'getCrowdSecCollections').resolves({
      collections: [],
    });

    await controller.collections({
      query: {},
      session: { user: null },
    } as unknown as Request);

    expect(collectionsStub.calledOnceWithExactly(undefined)).to.equal(true);
  });

  it('should reject an invalid installed collection filter', async () => {
    await expect(
      new Validator({ installed: 'yes' }, CrowdSecCollectionsQueryDto).validate(),
    ).to.be.rejectedWith(ValidationException);
  });

  it('should reject collection listing without access before contacting the agent', async () => {
    viewPolicyStub.resolves(Authorization.revoke());
    const collectionsStub = sinon.stub(communication, 'getCrowdSecCollections');

    await expect(
      controller.collections({ query: {}, session: { user: null } } as unknown as Request),
    ).to.be.rejected;
    expect(collectionsStub.called).to.equal(false);
  });

  it('should return an installed Collection acquisition from the agent', async () => {
    sinon.stub(communication, 'getCrowdSecCollections').resolves({
      collections: [{ name: 'crowdsecurity/nginx', state: 'installed' }],
    });
    const acquisition = {
      collection: 'crowdsecurity/nginx',
      filePath: '/etc/crowdsec/acquis.d/crowdsecurity-nginx.yaml',
      state: 'ready' as const,
      labelType: 'nginx',
      candidateLabelTypes: [],
      logPaths: [],
      message: 'CrowdSec acquisition is managed by FWCloud',
    };
    const acquisitionStub = sinon
      .stub(communication, 'getCrowdSecCollectionAcquisition')
      .resolves(acquisition);

    const response = await controller.collectionAcquisition({
      query: { name: 'crowdsecurity/nginx' },
      session: { user: null },
    } as unknown as Request);

    expect(acquisitionStub.calledOnceWithExactly('crowdsecurity/nginx')).to.be.true;
    expect(response.toJSON()).to.include({ status: 200, data: acquisition });
  });

  it('should reject a Collection acquisition update when the Collection is not installed', async () => {
    sinon.stub(communication, 'getCrowdSecCollections').resolves({ collections: [] });
    const updateStub = sinon.stub(communication, 'updateCrowdSecCollectionAcquisition');

    await expect(
      controller.updateCollectionAcquisition({
        body: { name: 'crowdsecurity/nginx', log_paths: [] },
        session: { user: null },
      } as unknown as Request),
    ).to.be.rejectedWith(HttpException, 'CrowdSec collection is not installed');
    expect(updateStub.called).to.be.false;
  });

  it('should forward CrowdSec Console status to the agent', async () => {
    const status = { state: 'connected' as const, message: 'CrowdSec Central API is reachable' };
    const statusStub = sinon.stub(communication, 'getCrowdSecConsoleStatus').resolves(status);

    const response = await controller.consoleStatus({
      session: { user: null },
    } as unknown as Request);

    expect(statusStub.calledOnce).to.be.true;
    expect(response.toJSON()).to.include({ status: 200, data: status });
  });

  it('should reject Console status without access before contacting the agent', async () => {
    viewPolicyStub.resolves(Authorization.revoke());
    const statusStub = sinon.stub(communication, 'getCrowdSecConsoleStatus');

    await expect(controller.consoleStatus({ session: { user: null } } as unknown as Request)).to.be
      .rejected;
    expect(statusStub.called).to.equal(false);
  });

  it('should enroll CrowdSec Console and reset persisted confirmation without returning the enrollment key', async () => {
    const enrollmentKey = 'crowdsec-enrollment-key';
    const encryptedEnrollmentKey = 'encrypted-crowdsec-enrollment-key';
    const response = {
      status: {
        state: 'pending_approval' as const,
        message: 'Accept the Security Engine in CrowdSec Console',
      },
    };
    const enrollStub = sinon.stub(communication, 'enrollCrowdSecConsole').resolves(response);
    pgpDecryptStub.withArgs(encryptedEnrollmentKey).resolves(enrollmentKey);
    findInstallationStub.withArgs(fwcProduct.firewall.id).resolves(
      Object.assign(new CrowdSecInstallation(), {
        mode: CrowdSecInstallationMode.Lapi,
        consoleEnrollmentConfirmed: true,
      }),
    );

    const result = await controller.enrollConsole({
      body: { enrollmentKey: encryptedEnrollmentKey, name: 'fwcloud', tags: ['fwcloud'] },
      session: { user: null },
    } as unknown as Request);

    expect(
      enrollStub.calledOnceWithExactly({
        enrollmentKey,
        name: fwcProduct.firewall.name,
        tags: ['fwcloud'],
      }),
    ).to.be.true;
    expect(setConsoleEnrollmentConfirmedStub.calledOnceWithExactly(fwcProduct.firewall.id, false))
      .to.be.true;
    expect(result.toJSON().data).to.deep.equal(response);
    expect(JSON.stringify(result.toJSON())).to.not.contain(enrollmentKey);
  });

  it('should reject invalid CrowdSec Console enrollment data', async () => {
    await expect(
      new Validator(
        { enrollmentKey: 'invalid\nkey', name: 'invalid name', tags: ['invalid tag'] },
        CrowdSecConsoleEnrollDto,
      ).validate(),
    ).to.be.rejectedWith(ValidationException);
  });

  it('should reject an invalid decrypted CrowdSec Console enrollment key before contacting the agent', async () => {
    const enrollStub = sinon.stub(communication, 'enrollCrowdSecConsole');
    pgpDecryptStub.withArgs('encrypted-invalid-enrollment-key').resolves('invalid\nkey');

    await expect(
      controller.enrollConsole({
        body: { enrollmentKey: 'encrypted-invalid-enrollment-key' },
        session: { user: null },
      } as unknown as Request),
    ).to.be.rejectedWith(HttpException, 'Invalid CrowdSec enrollment key');

    expect(enrollStub.called).to.be.false;
  });

  it('should confirm CrowdSec Console enrollment for a LAPI installation', async () => {
    findInstallationStub
      .withArgs(fwcProduct.firewall.id)
      .resolves(Object.assign(new CrowdSecInstallation(), { mode: CrowdSecInstallationMode.Lapi }));
    const statusStub = sinon.stub(communication, 'getCrowdSecStatus');

    const response = await controller.confirmConsoleEnrollment({
      session: { user: null },
    } as unknown as Request);

    expect(setConsoleEnrollmentConfirmedStub.calledOnceWithExactly(fwcProduct.firewall.id, true)).to
      .be.true;
    expect(statusStub.called).to.be.false;
    expect(response.toJSON()).to.include({ status: 200 });
    expect(response.toJSON().data).to.deep.equal({ console_enrollment_confirmed: true });
  });

  it('should reject manual CrowdSec Console enrollment confirmation for a Machine', async () => {
    findInstallationStub
      .withArgs(fwcProduct.firewall.id)
      .resolves(
        Object.assign(new CrowdSecInstallation(), { mode: CrowdSecInstallationMode.Machine }),
      );
    const statusStub = sinon.stub(communication, 'getCrowdSecStatus');

    await expect(
      controller.confirmConsoleEnrollment({ session: { user: null } } as unknown as Request),
    ).to.be.rejectedWith(HttpException);
    expect(statusStub.called).to.be.false;
    expect(setConsoleEnrollmentConfirmedStub.called).to.be.false;
  });

  it('should reject manual CrowdSec Console enrollment confirmation without access', async () => {
    managePolicyStub.resolves(Authorization.revoke());

    await expect(
      controller.confirmConsoleEnrollment({ session: { user: null } } as unknown as Request),
    ).to.be.rejected;
    expect(findInstallationStub.called).to.equal(false);
    expect(setConsoleEnrollmentConfirmedStub.called).to.be.false;
  });

  it('should clear a stale CrowdSec Console enrollment confirmation for a LAPI installation', async () => {
    findInstallationStub.withArgs(fwcProduct.firewall.id).resolves(
      Object.assign(new CrowdSecInstallation(), {
        mode: CrowdSecInstallationMode.Lapi,
        consoleEnrollmentConfirmed: true,
      }),
    );
    const statusStub = sinon.stub(communication, 'getCrowdSecStatus');

    const response = await controller.clearConsoleEnrollment({
      session: { user: null },
    } as unknown as Request);

    expect(setConsoleEnrollmentConfirmedStub.calledOnceWithExactly(fwcProduct.firewall.id, false))
      .to.be.true;
    expect(statusStub.called).to.be.false;
    expect(response.toJSON()).to.include({ status: 200 });
    expect(response.toJSON().data).to.deep.equal({ console_enrollment_confirmed: false });
  });

  it('should reject clearing a CrowdSec Console enrollment confirmation without a confirmed LAPI installation', async () => {
    findInstallationStub.withArgs(fwcProduct.firewall.id).resolves(
      Object.assign(new CrowdSecInstallation(), {
        mode: CrowdSecInstallationMode.Lapi,
        consoleEnrollmentConfirmed: false,
      }),
    );
    const statusStub = sinon.stub(communication, 'getCrowdSecStatus');

    await expect(
      controller.clearConsoleEnrollment({ session: { user: null } } as unknown as Request),
    ).to.be.rejectedWith(HttpException);

    expect(statusStub.called).to.be.false;
    expect(setConsoleEnrollmentConfirmedStub.called).to.be.false;
  });

  it('should reject clearing a CrowdSec Console enrollment confirmation for a Machine installation', async () => {
    findInstallationStub.withArgs(fwcProduct.firewall.id).resolves(
      Object.assign(new CrowdSecInstallation(), {
        mode: CrowdSecInstallationMode.Machine,
        consoleEnrollmentConfirmed: true,
      }),
    );
    const statusStub = sinon.stub(communication, 'getCrowdSecStatus');

    await expect(
      controller.clearConsoleEnrollment({ session: { user: null } } as unknown as Request),
    ).to.be.rejectedWith(HttpException);

    expect(statusStub.called).to.be.false;
    expect(setConsoleEnrollmentConfirmedStub.called).to.be.false;
  });

  it('should reject clearing a CrowdSec Console enrollment confirmation without access', async () => {
    managePolicyStub.resolves(Authorization.revoke());

    await expect(
      controller.clearConsoleEnrollment({ session: { user: null } } as unknown as Request),
    ).to.be.rejected;

    expect(findInstallationStub.called).to.equal(false);
    expect(setConsoleEnrollmentConfirmedStub.called).to.be.false;
  });

  it('should use the supplied central CrowdSec bouncer key for Machine local remediation', async () => {
    const encryptedBouncerApiKey = 'encrypted-manually-created-bouncer-key';
    pgpDecryptStub.withArgs(encryptedBouncerApiKey).resolves('manually-created-bouncer-key');
    const channel = new Channel('crowdsec-machine-install', new EventEmitter());
    const centralCommunication = new AgentCommunication({
      protocol: 'https',
      host: '192.0.2.20',
      port: 33033,
      apikey: 'central-api-key',
    });
    const centralFirewall = Object.assign(new Firewall(), fwcProduct.firewall, {
      id: fwcProduct.firewall.id + 1,
      install_communication: FirewallInstallCommunication.Agent,
      install_protocol: 'https',
      getCommunication: async () => centralCommunication,
    });
    sinon.stub(db.getSource().manager.getRepository(Firewall), 'findOne').resolves(centralFirewall);
    sinon.stub(centralCommunication, 'configureCrowdSecCentralLapi').resolves({});
    sinon.stub(communication, 'installCrowdSecMachine').resolves({});
    sinon.stub(centralCommunication, 'validateCrowdSecLapiMachine').resolves({});
    const activateStub = sinon.stub(communication, 'activateCrowdSecMachine').resolves({});
    sinon.stub(Firewall, 'getCrowdSecFirewallBouncerBackend').resolves('iptables');
    sinon.stub(Channel, 'fromRequest').resolves(channel);

    await controller.installMachine({
      body: {
        centralFirewallId: centralFirewall.id,
        machineName: 'fwcloud-machine-01',
        lapiUrl: 'http://192.0.2.20:8080',
        localRemediation: true,
        bouncerApiKey: encryptedBouncerApiKey,
      },
      session: { user: null },
    } as unknown as Request);

    expect(
      replicateCrowdSecLapiBouncerStub.calledOnceWithExactly(
        'fwcloud-machine-01',
        'manually-created-bouncer-key',
      ),
    ).to.equal(true);
    expect(
      activateStub.calledOnceWithExactly(
        {
          machineName: 'fwcloud-machine-01',
          localRemediation: true,
          backend: 'iptables',
          bouncerApiKey: 'manually-created-bouncer-key',
        },
        channel,
      ),
    ).to.be.true;
  });

  it('should validate CrowdSec decisions, alerts and bouncer DTOs', async () => {
    await expect(
      new Validator(
        {
          limit: 100,
          scope: 'Ip',
          value: '14.',
          decision_type: 'ban',
          origin: 'CAPI',
          scenario: 'http:scan',
        },
        CrowdSecDecisionsQueryDto,
      ).validate(),
    ).to.be.fulfilled;
    await expect(new Validator({ origin: 'lists' }, CrowdSecDecisionsQueryDto).validate()).to.be
      .fulfilled;
    await expect(
      new Validator({ limit: 101, origin: 'invalid' }, CrowdSecDecisionsQueryDto).validate(),
    ).to.be.rejectedWith(ValidationException);
    await expect(
      new Validator(
        { limit: 50, since: '24h', type: 'ban', scenario: 'http:scan' },
        CrowdSecAlertsQueryDto,
      ).validate(),
    ).to.be.fulfilled;
    await expect(
      new Validator({ until: '24h!' }, CrowdSecAlertsQueryDto).validate(),
    ).to.be.rejectedWith(ValidationException);
    await expect(
      new Validator({ confirm: false }, CrowdSecDecisionsFlushDto).validate(),
    ).to.be.rejectedWith(ValidationException);
    await expect(
      new Validator({ name: 'invalid/name' }, CrowdSecBouncerDto).validate(),
    ).to.be.rejectedWith(ValidationException);
    await expect(
      new Validator(
        {
          centralFirewallId: 1,
          machineName: 'fwcloud-machine-01',
          lapiUrl: 'http://192.0.2.20:8080',
          localRemediation: false,
        },
        CrowdSecMachineInstallDto,
      ).validate(),
    ).to.be.fulfilled;
    await expect(
      new Validator(
        {
          centralFirewallId: 0,
          machineName: 'invalid machine',
          lapiUrl: 'https://lapi.example.test:8080/path',
          localRemediation: 'false',
        },
        CrowdSecMachineInstallDto,
      ).validate(),
    ).to.be.rejectedWith(ValidationException);
    await expect(
      new Validator(
        {
          centralFirewallId: 1,
          machineName: 'fwcloud-machine-01',
          lapiUrl: 'http://192.0.2.20:8080',
          localRemediation: false,
          enrollmentKey: 'crowdsec-enrollment-key',
        },
        CrowdSecMachineInstallDto,
      ).validate(),
    ).to.be.rejectedWith(ValidationException);
    await expect(
      new Validator(
        {
          confirm: true,
          mode: CrowdSecInstallationMode.Machine,
          centralFirewallId: 1,
          machineName: 'fwcloud-machine-01',
          lapiUrl: 'http://192.0.2.20:8080',
          localRemediation: false,
        },
        CrowdSecTransitionDto,
      ).validate(),
    ).to.be.fulfilled;
    await expect(
      new Validator(
        {
          confirm: true,
          mode: CrowdSecInstallationMode.Machine,
          centralFirewallId: 0,
          machineName: 'invalid machine',
          lapiUrl: 'https://lapi.example.test:8080/path',
          localRemediation: false,
        },
        CrowdSecTransitionDto,
      ).validate(),
    ).to.be.rejectedWith(ValidationException);
    await expect(
      new Validator(
        {
          confirm: true,
          mode: CrowdSecInstallationMode.Lapi,
          localRemediation: true,
        },
        CrowdSecTransitionDto,
      ).validate(),
    ).to.be.fulfilled;
  });

  it('should reject Console enrollment without access before contacting the agent', async () => {
    managePolicyStub.resolves(Authorization.revoke());
    const enrollStub = sinon.stub(communication, 'enrollCrowdSecConsole');

    await expect(
      controller.enrollConsole({
        body: { enrollmentKey: 'crowdsec-enrollment-key' },
        session: { user: null },
      } as unknown as Request),
    ).to.be.rejected;
    expect(enrollStub.called).to.equal(false);
  });

  it('should install a collection and return the refreshed collection list', async () => {
    const result = {
      operation: 'install' as const,
      processed_collections: [],
      skipped_collections: [],
      message: 'Installed',
    };
    const collections = { collections: [] };
    const installStub = sinon.stub(communication, 'installCrowdSecCollection').resolves(result);
    const collectionsStub = sinon
      .stub(communication, 'getCrowdSecCollections')
      .resolves(collections);

    const response = await controller.installCollection({
      body: { name: 'crowdsecurity/nginx' },
      session: { user: null },
    } as unknown as Request);

    expect(installStub.calledOnceWithExactly('crowdsecurity/nginx')).to.be.true;
    expect(installStub.calledBefore(collectionsStub)).to.be.true;
    const body = response.toJSON();
    expect(body.status).to.equal(200);
    expect(body.data).to.deep.equal({ result, collections });
  });

  it('should remove a collection and return the refreshed collection list', async () => {
    const result = {
      operation: 'remove' as const,
      processed_collections: [],
      skipped_collections: [],
      message: 'Removed',
    };
    const collections = { collections: [] };
    const removeStub = sinon.stub(communication, 'removeCrowdSecCollection').resolves(result);
    const collectionsStub = sinon
      .stub(communication, 'getCrowdSecCollections')
      .resolves(collections);

    const response = await controller.removeCollection({
      body: { name: 'crowdsecurity/nginx' },
      session: { user: null },
    } as unknown as Request);

    expect(removeStub.calledOnceWithExactly('crowdsecurity/nginx')).to.be.true;
    expect(removeStub.calledBefore(collectionsStub)).to.be.true;
    const body = response.toJSON();
    expect(body.status).to.equal(200);
    expect(body.data).to.deep.equal({ result, collections });
  });

  it('should update collections and return the refreshed collection list', async () => {
    const result = {
      operation: 'update' as const,
      processed_collections: [],
      skipped_collections: [],
      message: 'Updated',
    };
    const collections = { collections: [] };
    const updateStub = sinon.stub(communication, 'updateCrowdSecCollections').resolves(result);
    const collectionsStub = sinon
      .stub(communication, 'getCrowdSecCollections')
      .resolves(collections);

    const response = await controller.updateCollections({
      body: {},
      session: { user: null },
    } as unknown as Request);

    expect(updateStub.calledOnce).to.be.true;
    expect(updateStub.calledBefore(collectionsStub)).to.be.true;
    const body = response.toJSON();
    expect(body.status).to.equal(200);
    expect(body.data).to.deep.equal({ result, collections });
  });

  it('should reject an invalid collection name', async () => {
    await expect(
      new Validator({ name: 'crowdsecurity/nginx;rm' }, CrowdSecCollectionDto).validate(),
    ).to.be.rejectedWith(ValidationException);
  });

  it('should reject invalid managed acquisition update and parser-selection payloads', async () => {
    await expect(
      new Validator(
        { name: 'crowdsecurity/nginx', log_paths: 'not-an-array' },
        CrowdSecCollectionAcquisitionUpdateDto,
      ).validate(),
    ).to.be.rejectedWith(ValidationException);
    await expect(
      new Validator(
        { name: 'crowdsecurity/nginx', label_type: 'nginx\ninvalid' },
        CrowdSecCollectionAcquisitionParserSelectionDto,
      ).validate(),
    ).to.be.rejectedWith(ValidationException);
  });

  it('should reject collection mutations without access before contacting the agent', async () => {
    managePolicyStub.resolves(Authorization.revoke());
    const installStub = sinon.stub(communication, 'installCrowdSecCollection');

    await expect(
      controller.installCollection({
        body: { name: 'crowdsecurity/nginx' },
        session: { user: null },
      } as unknown as Request),
    ).to.be.rejected;
    expect(installStub.called).to.equal(false);
  });

  it('should install CrowdSec with the configured Firewall Bouncer backend', async () => {
    const crowdsec = { steps: [{ step: 'crowdsec_packages' }] };
    const listener = new EventEmitter();
    const channel = new Channel('crowdsec-install', listener);
    const crowdsecStub = sinon.stub(communication, 'installCrowdSec').resolves(crowdsec);
    const bouncerStub = sinon.stub(communication, 'installCrowdSecBouncer');
    const enrollStub = sinon.stub(communication, 'enrollCrowdSecConsole');
    const configureStub = sinon
      .stub(communication, 'configureCrowdSecCentralLapi')
      .resolves({ listen_uri: '0.0.0.0:8080' });
    sinon.stub(Firewall, 'getCrowdSecFirewallBouncerBackend').resolves('nftables');
    const channelStub = sinon.stub(Channel, 'fromRequest').resolves(channel);
    const messages: ProgressPayload[] = [];
    listener.on(channel.id, (message: SocketMessage) =>
      messages.push(message.payload as ProgressPayload),
    );

    const response: ResponseBuilder = await controller.install({
      session: { user: null },
    } as unknown as Request);

    expect(channelStub.calledOnce).to.be.true;
    expect(crowdsecStub.calledOnceWithExactly(channel, 'nftables', fwcProduct.firewall.name)).to.be
      .true;
    expect(bouncerStub.called).to.be.false;
    expect(enrollStub.called).to.be.false;
    expect(configureStub.calledOnceWithExactly('0.0.0.0:8080')).to.be.true;
    expect(setCentralLapiEnabledStub.calledOnceWithExactly(fwcProduct.firewall.id, true)).to.be
      .true;
    expect(saveLapiInstallationStub.calledOnceWithExactly(fwcProduct.firewall.id, pendingBouncer))
      .to.be.true;
    expect(messages).to.deep.equal([
      new ProgressPayload('start', false, 'Installing CrowdSec'),
      new ProgressPayload('info', false, 'Enabling remote CrowdSec Local API access'),
      new ProgressPayload('success', false, 'Remote CrowdSec Local API access is enabled'),
      new ProgressPayload('end', false, 'CrowdSec installation finished'),
    ]);
    const firewall = await db
      .getSource()
      .manager.getRepository(Firewall)
      .findOneOrFail({
        where: { id: fwcProduct.firewall.id, fwCloudId: fwcProduct.fwcloud.id },
      });
    expect(firewall.options & FireWallOptMask.CROWDSEC_COMPAT).to.equal(
      FireWallOptMask.CROWDSEC_COMPAT,
    );
    expect(firewall.status).to.equal(3);
    expect(firewall.compiled_at).to.be.null;
    expect(firewall.installed_at).to.be.null;
    const body = response.toJSON();
    expect(body.status).to.equal(200);
    expect(body.data).to.deep.equal({ crowdsec });
  });

  it('should reject an invalid LAPI enrollment key before contacting the agent', async () => {
    const installStub = sinon.stub(communication, 'installCrowdSec');

    await expect(
      controller.install({
        body: { enrollmentKey: 42 },
        session: { user: null },
      } as unknown as Request),
    ).to.be.rejectedWith(HttpException, 'Invalid CrowdSec enrollment key');

    expect(installStub.called).to.be.false;
  });

  it('should request Console enrollment after a successful LAPI installation when a key is supplied', async () => {
    const crowdsec = { steps: [] };
    const enrollmentKey = 'crowdsec-enrollment-key';
    const encryptedEnrollmentKey = 'encrypted-crowdsec-enrollment-key';
    pgpDecryptStub.withArgs(encryptedEnrollmentKey).resolves(enrollmentKey);
    const listener = new EventEmitter();
    const channel = new Channel('crowdsec-install', listener);
    const crowdsecStub = sinon.stub(communication, 'installCrowdSec').resolves(crowdsec);
    const configureStub = sinon
      .stub(communication, 'configureCrowdSecCentralLapi')
      .resolves({ listen_uri: '0.0.0.0:8080' });
    const enrollStub = sinon.stub(communication, 'enrollCrowdSecConsole').resolves({});
    sinon.stub(Channel, 'fromRequest').resolves(channel);
    sinon.stub(Firewall, 'getCrowdSecFirewallBouncerBackend').resolves('iptables');
    const messages: ProgressPayload[] = [];
    listener.on(channel.id, (message: SocketMessage) =>
      messages.push(message.payload as ProgressPayload),
    );

    const response = await controller.install({
      body: { enrollmentKey: encryptedEnrollmentKey },
      session: { user: null },
    } as unknown as Request);

    expect(crowdsecStub.calledBefore(enrollStub)).to.be.true;
    expect(configureStub.calledBefore(enrollStub)).to.be.true;
    expect(
      enrollStub.calledOnceWithExactly({
        enrollmentKey: 'crowdsec-enrollment-key',
        name: fwcProduct.firewall.name,
      }),
    ).to.be.true;
    expect(messages).to.deep.equal([
      new ProgressPayload('start', false, 'Installing CrowdSec'),
      new ProgressPayload('info', false, 'Enabling remote CrowdSec Local API access'),
      new ProgressPayload('success', false, 'Remote CrowdSec Local API access is enabled'),
      new ProgressPayload('info', false, 'Enrolling CrowdSec Console'),
      new ProgressPayload('success', false, 'CrowdSec Console enrollment request completed'),
      new ProgressPayload('end', false, 'CrowdSec installation finished'),
    ]);
    expect(response.toJSON().data).to.deep.equal({ crowdsec });
  });

  it('should retain a successful LAPI installation when Console enrollment fails', async () => {
    const crowdsec = { steps: [] };
    const listener = new EventEmitter();
    const channel = new Channel('crowdsec-install', listener);
    sinon.stub(communication, 'installCrowdSec').resolves(crowdsec);
    sinon
      .stub(communication, 'configureCrowdSecCentralLapi')
      .resolves({ listen_uri: '0.0.0.0:8080' });
    sinon.stub(communication, 'enrollCrowdSecConsole').rejects(new Error('Console unavailable'));
    sinon.stub(Channel, 'fromRequest').resolves(channel);
    sinon.stub(Firewall, 'getCrowdSecFirewallBouncerBackend').resolves('iptables');
    const messages: ProgressPayload[] = [];
    listener.on(channel.id, (message: SocketMessage) =>
      messages.push(message.payload as ProgressPayload),
    );

    const response = await controller.install({
      body: { enrollmentKey: 'crowdsec-enrollment-key' },
      session: { user: null },
    } as unknown as Request);

    expect(saveLapiInstallationStub.calledOnceWithExactly(fwcProduct.firewall.id, pendingBouncer))
      .to.be.true;
    expect(messages).to.deep.equal([
      new ProgressPayload('start', false, 'Installing CrowdSec'),
      new ProgressPayload('info', false, 'Enabling remote CrowdSec Local API access'),
      new ProgressPayload('success', false, 'Remote CrowdSec Local API access is enabled'),
      new ProgressPayload('info', false, 'Enrolling CrowdSec Console'),
      new ProgressPayload(
        'warning',
        false,
        'CrowdSec installation completed successfully, but Console enrollment failed. You can retry enrollment from the Status panel',
      ),
      new ProgressPayload('end', false, 'CrowdSec installation finished'),
    ]);
    expect(response.toJSON().data).to.deep.equal({ crowdsec });
  });

  it('should retain a successful LAPI installation when remote listener configuration fails', async () => {
    const crowdsec = { steps: [] };
    const listener = new EventEmitter();
    const channel = new Channel('crowdsec-install', listener);
    sinon.stub(communication, 'installCrowdSec').resolves(crowdsec);
    const configureStub = sinon
      .stub(communication, 'configureCrowdSecCentralLapi')
      .rejects(new Error('listener unavailable'));
    const enrollStub = sinon.stub(communication, 'enrollCrowdSecConsole').resolves({});
    sinon.stub(Channel, 'fromRequest').resolves(channel);
    sinon.stub(Firewall, 'getCrowdSecFirewallBouncerBackend').resolves('iptables');
    const messages: ProgressPayload[] = [];
    listener.on(channel.id, (message: SocketMessage) =>
      messages.push(message.payload as ProgressPayload),
    );

    const response = await controller.install({
      body: { enrollmentKey: 'crowdsec-enrollment-key' },
      session: { user: null },
    } as unknown as Request);

    expect(configureStub.calledOnceWithExactly('0.0.0.0:8080')).to.be.true;
    expect(configureStub.calledBefore(enrollStub)).to.be.true;
    expect(setCentralLapiEnabledStub.called).to.be.false;
    expect(saveLapiInstallationStub.calledOnceWithExactly(fwcProduct.firewall.id, pendingBouncer))
      .to.be.true;
    expect(messages).to.deep.equal([
      new ProgressPayload('start', false, 'Installing CrowdSec'),
      new ProgressPayload('info', false, 'Enabling remote CrowdSec Local API access'),
      new ProgressPayload(
        'warning',
        false,
        'CrowdSec installation completed successfully, but remote Local API access could not be enabled. You can enable it from the Status panel',
      ),
      new ProgressPayload('info', false, 'Enrolling CrowdSec Console'),
      new ProgressPayload('success', false, 'CrowdSec Console enrollment request completed'),
      new ProgressPayload('end', false, 'CrowdSec installation finished'),
    ]);
    expect(response.toJSON().data).to.deep.equal({ crowdsec });
  });

  it('should not invoke a separate Firewall Bouncer operation when CrowdSec installation fails', async () => {
    sinon.stub(communication, 'installCrowdSec').rejects(new Error('CrowdSec install failed'));
    const bouncerStub = sinon.stub(communication, 'installCrowdSecBouncer');
    const compatibilityStub = sinon.stub(FirewallRepository.prototype, 'setCrowdSecCompatibility');
    sinon.stub(Firewall, 'getCrowdSecFirewallBouncerBackend').resolves('iptables');

    await expect(
      controller.install({ session: { user: null } } as unknown as Request),
    ).to.be.rejectedWith('CrowdSec install failed');
    expect(bouncerStub.called).to.be.false;
    expect(compatibilityStub.called).to.be.false;
    expect(saveLapiInstallationStub.called).to.be.false;
  });

  it('should preserve the agent default backend when the compiler has no CrowdSec backend', async () => {
    const channel = new Channel('crowdsec-install', new EventEmitter());
    const crowdsecStub = sinon.stub(communication, 'installCrowdSec').resolves({ steps: [] });
    sinon.stub(communication, 'configureCrowdSecCentralLapi').resolves({});
    sinon.stub(Channel, 'fromRequest').resolves(channel);
    sinon.stub(Firewall, 'getCrowdSecFirewallBouncerBackend').resolves(null);

    await controller.install({ session: { user: null } } as unknown as Request);

    expect(
      crowdsecStub.calledOnceWithExactly(channel, undefined, fwcProduct.firewall.name),
    ).to.equal(true);
  });

  it('should reject CrowdSec installation before reading the backend or contacting the agent', async () => {
    managePolicyStub.resolves(Authorization.revoke());
    const backendStub = sinon.stub(Firewall, 'getCrowdSecFirewallBouncerBackend');
    const installStub = sinon.stub(communication, 'installCrowdSec');

    await expect(controller.install({ session: { user: null } } as unknown as Request)).to.be
      .rejected;

    expect(backendStub.called).to.equal(false);
    expect(installStub.called).to.be.false;
  });

  it('should forward the uninstall confirmation to the agent', async () => {
    const listener = new EventEmitter();
    const channel = new Channel('crowdsec-uninstall', listener);
    const uninstallStub = sinon.stub(communication, 'uninstallCrowdSec').resolves({ steps: [] });
    sinon.stub(Channel, 'fromRequest').resolves(channel);
    const firewallRepository = db.getSource().manager.getRepository(Firewall);
    const installedFirewall = await firewallRepository.findOneOrFail({
      where: { id: fwcProduct.firewall.id, fwCloudId: fwcProduct.fwcloud.id },
    });
    installedFirewall.options |= FireWallOptMask.CROWDSEC_COMPAT;
    installedFirewall.status = 2;
    installedFirewall.compiled_at = new Date();
    installedFirewall.installed_at = new Date();
    await firewallRepository.save(installedFirewall);
    const messages: ProgressPayload[] = [];
    listener.on(channel.id, (message: SocketMessage) =>
      messages.push(message.payload as ProgressPayload),
    );

    const response: ResponseBuilder = await controller.uninstall({
      body: { confirm: true },
      session: { user: null },
    } as unknown as Request);

    expect(uninstallStub.calledOnceWithExactly(true, channel)).to.be.true;
    expect(messages).to.deep.equal([
      new ProgressPayload('start', false, 'Uninstalling CrowdSec'),
      new ProgressPayload('end', false, 'CrowdSec uninstallation finished'),
    ]);
    const firewall = await firewallRepository.findOneOrFail({
      where: { id: fwcProduct.firewall.id, fwCloudId: fwcProduct.fwcloud.id },
    });
    expect(firewall.options & FireWallOptMask.CROWDSEC_COMPAT).to.equal(0);
    expect(firewall.status).to.equal(3);
    expect(firewall.compiled_at).to.be.null;
    expect(firewall.installed_at).to.be.null;
    expect(removeInstallationStub.calledOnceWithExactly(fwcProduct.firewall.id)).to.be.true;
    const body = response.toJSON();
    expect(body.status).to.equal(200);
    expect(body.data).to.deep.equal({ steps: [] });
  });

  it('should preserve a machine Bouncer in its central LAPI before uninstalling', async () => {
    const channel = new Channel('crowdsec-uninstall', new EventEmitter());
    const centralCommunication = new AgentCommunication({
      protocol: 'https',
      host: '192.0.2.20',
      port: 33033,
      apikey: 'central-api-key',
    });
    const centralFirewall = Object.assign(new Firewall(), fwcProduct.firewall, {
      id: fwcProduct.firewall.id + 1,
      install_communication: FirewallInstallCommunication.Agent,
      install_protocol: FirewallInstallProtocol.HTTPS,
      getCommunication: async () => centralCommunication,
    });
    sinon.stub(db.getSource().manager.getRepository(Firewall), 'findOne').resolves(centralFirewall);
    findInstallationStub.withArgs(fwcProduct.firewall.id).resolves(
      Object.assign(new CrowdSecInstallation(), {
        mode: CrowdSecInstallationMode.Machine,
        centralFirewallId: centralFirewall.id,
        machineName: 'fwcloud-machine-01',
        localRemediation: true,
      }),
    );
    const removeBouncerStub = sinon
      .stub(centralCommunication, 'removeCrowdSecBouncer')
      .resolves({});
    const removeMachineStub = sinon
      .stub(centralCommunication, 'removeCrowdSecLapiMachine')
      .resolves({});
    const uninstallStub = sinon.stub(communication, 'uninstallCrowdSec').resolves({ steps: [] });
    sinon.stub(Channel, 'fromRequest').resolves(channel);

    await controller.uninstall({
      body: { confirm: true },
      session: { user: null },
    } as unknown as Request);

    expect(removeBouncerStub.called).to.equal(false);
    expect(pingStub.calledBefore(removeMachineStub)).to.be.true;
    expect(removeMachineStub.calledOnceWithExactly('fwcloud-machine-01')).to.be.true;
    expect(uninstallStub.calledOnceWithExactly(true, channel)).to.be.true;
    expect(removeMachineStub.calledBefore(uninstallStub)).to.be.true;
  });

  it('should not remove a pending Machine from its unreachable central LAPI before uninstalling', async () => {
    const channel = new Channel('crowdsec-uninstall-pending-machine', new EventEmitter());
    findInstallationStub.withArgs(fwcProduct.firewall.id).resolves(
      Object.assign(new CrowdSecInstallation(), {
        mode: CrowdSecInstallationMode.Machine,
        centralFirewallId: fwcProduct.firewall.id + 1,
        machineName: 'fwcloud-machine-01',
        localRemediation: true,
        machineConnectivityPending: true,
      }),
    );
    const uninstallStub = sinon.stub(communication, 'uninstallCrowdSec').resolves({ steps: [] });
    sinon.stub(Channel, 'fromRequest').resolves(channel);

    const response = await controller.uninstall({
      body: { confirm: true },
      session: { user: null },
    } as unknown as Request);

    expect(uninstallStub.calledOnceWithExactly(true, channel)).to.be.true;
    expect(response.toJSON().data).to.deep.equal({ steps: [] });
  });

  it('should uninstall when a registered Machine central LAPI is unavailable', async () => {
    const channel = new Channel('crowdsec-uninstall-unreachable-central-lapi', new EventEmitter());
    const centralCommunication = new AgentCommunication({
      protocol: 'https',
      host: '192.0.2.20',
      port: 33033,
      apikey: 'central-api-key',
    });
    const centralFirewall = Object.assign(new Firewall(), fwcProduct.firewall, {
      id: fwcProduct.firewall.id + 1,
      install_communication: FirewallInstallCommunication.Agent,
      install_protocol: FirewallInstallProtocol.HTTPS,
      getCommunication: async () => centralCommunication,
    });
    sinon.stub(db.getSource().manager.getRepository(Firewall), 'findOne').resolves(centralFirewall);
    findInstallationStub.withArgs(fwcProduct.firewall.id).resolves(
      Object.assign(new CrowdSecInstallation(), {
        mode: CrowdSecInstallationMode.Machine,
        centralFirewallId: centralFirewall.id,
        machineName: 'fwcloud-machine-01',
      }),
    );
    sinon
      .stub(centralCommunication, 'removeCrowdSecLapiMachine')
      .rejects(new Error('Central Local API is unavailable'));
    const uninstallStub = sinon.stub(communication, 'uninstallCrowdSec').resolves({ steps: [] });
    sinon.stub(Channel, 'fromRequest').resolves(channel);

    const response = await controller.uninstall({
      body: { confirm: true },
      session: { user: null },
    } as unknown as Request);

    expect(uninstallStub.calledOnceWithExactly(true, channel)).to.be.true;
    expect(response.toJSON().data).to.deep.equal({
      steps: [],
      central_machine_cleanup_required: true,
    });
  });

  it('should not remove a central Machine when the remote agent cannot be reached', async () => {
    const centralCommunication = new AgentCommunication({
      protocol: 'https',
      host: '192.0.2.20',
      port: 33033,
      apikey: 'central-api-key',
    });
    const centralFirewall = Object.assign(new Firewall(), fwcProduct.firewall, {
      id: fwcProduct.firewall.id + 1,
      install_communication: FirewallInstallCommunication.Agent,
      install_protocol: FirewallInstallProtocol.HTTPS,
      getCommunication: async () => centralCommunication,
    });
    sinon.stub(db.getSource().manager.getRepository(Firewall), 'findOne').resolves(centralFirewall);
    findInstallationStub.withArgs(fwcProduct.firewall.id).resolves(
      Object.assign(new CrowdSecInstallation(), {
        mode: CrowdSecInstallationMode.Machine,
        centralFirewallId: centralFirewall.id,
        machineName: 'fwcloud-machine-01',
      }),
    );
    const removeMachineStub = sinon
      .stub(centralCommunication, 'removeCrowdSecLapiMachine')
      .resolves({});
    const uninstallStub = sinon.stub(communication, 'uninstallCrowdSec');
    pingStub.rejects(new Error('Agent is unavailable'));

    await expect(
      controller.uninstall({
        body: { confirm: true },
        session: { user: null },
      } as unknown as Request),
    ).to.be.rejectedWith('Agent is unavailable');

    expect(removeMachineStub.called).to.be.false;
    expect(uninstallStub.called).to.be.false;
    expect(removeInstallationStub.called).to.be.false;
  });

  it('should reject CrowdSec operations when the firewall uses SSH', async () => {
    (controller as any)._firewall.install_communication = FirewallInstallCommunication.SSH;
    const installStub = sinon.stub(communication, 'installCrowdSec');
    const uninstallStub = sinon.stub(communication, 'uninstallCrowdSec');

    await expect(
      controller.status({ session: { user: null } } as unknown as Request),
    ).to.be.rejectedWith(HttpException, 'CrowdSec requires FWCloud Agent communication');
    await expect(
      controller.install({ session: { user: null } } as unknown as Request),
    ).to.be.rejectedWith(HttpException, 'CrowdSec requires FWCloud Agent communication');
    await expect(
      controller.uninstall({
        body: { confirm: true },
        session: { user: null },
      } as unknown as Request),
    ).to.be.rejectedWith(HttpException, 'CrowdSec requires FWCloud Agent communication');
    expect(installStub.called).to.be.false;
    expect(uninstallStub.called).to.be.false;
  });

  it('should preserve CrowdSec compatibility when uninstallation fails', async () => {
    sinon.stub(communication, 'uninstallCrowdSec').rejects(new Error('CrowdSec uninstall failed'));
    const compatibilityStub = sinon.stub(FirewallRepository.prototype, 'setCrowdSecCompatibility');

    await expect(
      controller.uninstall({
        body: { confirm: true },
        session: { user: null },
      } as unknown as Request),
    ).to.be.rejectedWith('CrowdSec uninstall failed');
    expect(compatibilityStub.called).to.be.false;
    expect(removeInstallationStub.called).to.be.false;
  });

  it('should reject LAPI CrowdSec uninstallation with dependent machines before contacting the agent', async () => {
    findInstallationStub.resolves(
      Object.assign(new CrowdSecInstallation(), { mode: CrowdSecInstallationMode.Lapi }),
    );
    hasMachineDependentsStub.resolves(true);
    const uninstallStub = sinon.stub(communication, 'uninstallCrowdSec');

    await expect(
      controller.uninstall({
        body: { confirm: true },
        session: { user: null },
      } as unknown as Request),
    ).to.be.rejectedWith(
      HttpException,
      'CrowdSec LAPI has dependent machines and cannot be uninstalled',
    );

    expect(hasMachineDependentsStub.calledOnceWithExactly(fwcProduct.firewall.id)).to.be.true;
    expect(uninstallStub.called).to.be.false;
    expect(removeInstallationStub.called).to.be.false;
  });

  it('should return paginated CrowdSec blocking statistics history', async () => {
    const history = sinon.stub().resolves({
      total: 17,
      page: 2,
      limit: 10,
      samples: [
        {
          collectedAt: new Date('2026-10-20T10:00:00.000Z'),
          policyGeneration: '2',
          ipv4Input: { packets: 4, bytes: 400 },
          ipv4Forward: { packets: 3, bytes: 300 },
          ipv6Input: { packets: 0, bytes: 0 },
          ipv6Forward: { packets: 0, bytes: 0 },
        },
      ],
    });
    sinon.stub(CrowdSecBlockingStatisticsSharedService, 'statisticsService').resolves({
      history,
    } as never);

    const response = await controller.blockingStatistics({
      session: { user: null },
      query: { page: '2', limit: '10' },
    } as unknown as Request);

    expect(
      history.calledOnceWithExactly(
        fwcProduct.firewall.id,
        { startsAt: undefined, endsAt: undefined },
        { page: 2, limit: 10 },
      ),
    ).to.be.true;
    expect(response.toJSON().data).to.deep.equal({
      samples: [
        {
          collected_at: '2026-10-20T10:00:00.000Z',
          policy_generation: '2',
          ipv4_input: { packets: 4, bytes: 400 },
          ipv4_forward: { packets: 3, bytes: 300 },
          ipv6_input: { packets: 0, bytes: 0 },
          ipv6_forward: { packets: 0, bytes: 0 },
        },
      ],
      pagination: { page: 2, limit: 10, total: 17, pages: 2 },
    });
  });

  it('should list paginated CrowdSec blocking statistics address options', async () => {
    const addressOptions = sinon.stub().resolves({
      addresses: ['14.0.0.1', '14.0.0.2'],
      total: 2,
      page: 1,
      limit: 1000,
    });
    sinon.stub(CrowdSecBlockingStatisticsSharedService, 'statisticsService').resolves({
      addressOptions,
    } as never);

    const response = await controller.blockingStatisticsAddressOptions({
      session: { user: null },
      query: { search: '14.0.0.' },
    } as unknown as Request);

    expect(
      addressOptions.calledOnceWithExactly(fwcProduct.firewall.id, {
        startsAt: undefined,
        endsAt: undefined,
        page: 1,
        limit: 1000,
        search: '14.0.0.',
      }),
    ).to.be.true;
    expect(response.toJSON().data).to.deep.equal({
      addresses: ['14.0.0.1', '14.0.0.2'],
      pagination: { page: 1, limit: 1000, total: 2, pages: 1 },
    });
  });

  it('should reject a user without access before contacting the agent', async () => {
    viewPolicyStub.resolves(Authorization.revoke());
    const statusStub = sinon.stub(communication, 'getCrowdSecStatus');

    await expect(controller.status({ session: { user: null } } as unknown as Request)).to.be
      .rejected;
    expect(statusStub.called).to.equal(false);
  });

  it('should require explicit uninstall confirmation', async () => {
    await expect(
      new Validator({ confirm: false }, CrowdSecUninstallDto).validate(),
    ).to.be.rejectedWith(ValidationException);
  });

  it('should reject an invalid CrowdSec Local API listener', async () => {
    await expect(
      new Validator({ listenUri: '192.0.2.20:8080' }, CrowdSecCentralLapiConfigureDto).validate(),
    ).to.be.rejectedWith(ValidationException);
  });
});
