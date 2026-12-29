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

import { EventEmitter } from 'events';
import { Request } from 'express';
import sinon from 'sinon';
import { AgentCommunication } from '../../../../../src/communications/agent.communication';
import { Application } from '../../../../../src/Application';
import { CrowdSecClusterController } from '../../../../../src/controllers/system/crowdsec/crowdsec-cluster.controller';
import { Authorization } from '../../../../../src/fonaments/authorization/policy';
import {
  Firewall,
  FirewallInstallCommunication,
  FirewallInstallProtocol,
} from '../../../../../src/models/firewall/Firewall';
import { Cluster } from '../../../../../src/models/firewall/Cluster';
import { CrowdSecInstallationRepository } from '../../../../../src/models/system/crowdsec/crowdsec.repository';
import { FirewallRepository } from '../../../../../src/models/firewall/firewall.repository';
import { Interface } from '../../../../../src/models/interface/Interface';
import { CrowdSecPolicy } from '../../../../../src/policies/crowdsec.policy';
import { CrowdSecClusterTransitionDto } from '../../../../../src/controllers/system/crowdsec/dto/cluster-transition.dto';
import { ValidationException } from '../../../../../src/fonaments/exceptions/validation-exception';
import { Validator } from '../../../../../src/fonaments/validation/validator';
import { Channel } from '../../../../../src/sockets/channels/channel';
import { describeName, expect, testSuite } from '../../../../mocha/global-setup';
import db from '../../../../../src/database/database-manager';
import {
  CrowdSecInstallation,
  CrowdSecInstallationMode,
  CrowdSecBouncerSetupState,
} from '../../../../../src/models/system/crowdsec/crowdsec-installation.model';
import { CrowdSecBlockingStatisticsSharedService } from '../../../../../src/controllers/system/crowdsec/crowdsec-blocking-statistics-shared.service';
import { CrowdSecLapiSharedService } from '../../../../../src/controllers/system/crowdsec/crowdsec-lapi-shared.service';
import { PgpHelper } from '../../../../../src/utils/pgp';

const pendingBouncer = {
  bouncerSetupState: CrowdSecBouncerSetupState.Pending,
  bouncerConfiguredBackend: null,
};

describe(describeName(CrowdSecClusterController.name + ' Unit Tests'), () => {
  let app: Application;
  let controller: CrowdSecClusterController;
  let centralFirewall: Firewall;
  let firstNode: Firewall;
  let secondNode: Firewall;
  let centralCommunication: AgentCommunication;
  let firstCommunication: AgentCommunication;
  let secondCommunication: AgentCommunication;
  let managePolicyStub: sinon.SinonStub;
  let saveMachineInstallationStub: sinon.SinonStub;
  let saveExternalMachineInstallationStub: sinon.SinonStub;
  let setCrowdSecCompatibilityStub: sinon.SinonStub;
  let configureCentralLapiStub: sinon.SinonStub;
  let setCentralLapiEnabledStub: sinon.SinonStub;
  let validateCrowdSecLapiMachineStub: sinon.SinonStub;
  let centralPingStub: sinon.SinonStub;
  let findByFirewallIdStub: sinon.SinonStub;
  let findCentralFirewallStub: sinon.SinonStub;
  let restoreInstallationStub: sinon.SinonStub;
  let replicateMachineStub: sinon.SinonStub;
  let replicateBouncerStub: sinon.SinonStub;

  beforeEach(async () => {
    app = testSuite.app;
    await testSuite.resetDatabaseData();
    controller = new CrowdSecClusterController(app);
    centralFirewall = firewall(10, 'central-lapi', null);
    firstNode = firewall(11, 'cluster-master', 5);
    secondNode = firewall(12, 'cluster-slave', 5);
    centralCommunication = communication('https', '192.0.2.10');
    firstCommunication = communication('https', '192.0.2.11');
    secondCommunication = communication('https', '192.0.2.12');

    (centralFirewall as any).getCommunication = async () => centralCommunication;
    (firstNode as any).getCommunication = async () => firstCommunication;
    (secondNode as any).getCommunication = async () => secondCommunication;
    (controller as any)._cluster = Object.assign(new Cluster(), {
      id: 5,
      fwCloudId: 1,
      firewalls: [secondNode, firstNode],
    });

    managePolicyStub = sinon.stub(CrowdSecPolicy, 'manage').resolves(Authorization.grant());
    findCentralFirewallStub = sinon
      .stub(db.getSource().manager.getRepository(Firewall), 'findOne')
      .resolves(centralFirewall);
    findByFirewallIdStub = sinon
      .stub(CrowdSecInstallationRepository.prototype, 'findByFirewallId')
      .callsFake(async (firewallId: number) =>
        firewallId === centralFirewall.id
          ? Object.assign(new CrowdSecInstallation(), {
              mode: CrowdSecInstallationMode.Lapi,
            })
          : null,
      );
    sinon.stub(CrowdSecInstallationRepository.prototype, 'hasMachineDependents').resolves(false);
    sinon.stub(db.getSource().manager.getRepository(Interface), 'find').resolves([
      Object.assign(new Interface(), {
        firewallId: firstNode.id,
        ipObjs: [{ address: '192.0.2.11' }],
      }),
      Object.assign(new Interface(), {
        firewallId: secondNode.id,
        ipObjs: [{ address: '192.0.2.12' }],
      }),
    ]);
    restoreInstallationStub = sinon
      .stub(CrowdSecInstallationRepository.prototype, 'restoreInstallation')
      .resolves(new CrowdSecInstallation());
    setCentralLapiEnabledStub = sinon
      .stub(CrowdSecInstallationRepository.prototype, 'setCentralLapiEnabled')
      .resolves(new CrowdSecInstallation());
    saveMachineInstallationStub = sinon
      .stub(CrowdSecInstallationRepository.prototype, 'saveMachineInstallation')
      .resolves(new CrowdSecInstallation());
    saveExternalMachineInstallationStub = sinon
      .stub(CrowdSecInstallationRepository.prototype, 'saveExternalMachineInstallation')
      .resolves(new CrowdSecInstallation());
    setCrowdSecCompatibilityStub = sinon
      .stub(FirewallRepository.prototype, 'setCrowdSecCompatibility')
      .callsFake(async (firewall: Firewall) => firewall);
    sinon.stub(Firewall, 'getCrowdSecFirewallBouncerBackend').resolves('iptables');
    sinon
      .stub(Channel, 'fromRequest')
      .resolves(new Channel('crowdsec-cluster', new EventEmitter()));
    configureCentralLapiStub = sinon
      .stub(centralCommunication, 'configureCrowdSecCentralLapi')
      .resolves({ listen_uri: '0.0.0.0:8080' });
    centralPingStub = sinon.stub(AgentCommunication.prototype, 'ping').resolves();
    sinon
      .stub(AgentCommunication.prototype, 'getCrowdSecLapiReplicationReadiness')
      .resolves({ ready: true });
    sinon
      .stub(AgentCommunication.prototype, 'exportCrowdSecMachineCredentials')
      .callsFake(async (name: string) => ({ login: name, password: 'machine-password' }));
    replicateMachineStub = sinon
      .stub(AgentCommunication.prototype, 'replicateCrowdSecLapiMachine')
      .resolves({});
    replicateBouncerStub = sinon
      .stub(AgentCommunication.prototype, 'replicateCrowdSecLapiBouncer')
      .resolves({});
    validateCrowdSecLapiMachineStub = sinon
      .stub(centralCommunication, 'validateCrowdSecLapiMachine')
      .resolves({});
  });

  afterEach(() => {
    sinon.restore();
  });

  it('should install every cluster node sequentially and persist independent Machines', async () => {
    const firstInstall = sinon.stub(firstCommunication, 'installCrowdSecMachine').resolves({});
    const secondInstall = sinon.stub(secondCommunication, 'installCrowdSecMachine').resolves({});
    sinon.stub(firstCommunication, 'activateCrowdSecMachine').resolves({});
    sinon.stub(secondCommunication, 'activateCrowdSecMachine').resolves({});

    const response = await controller.installMachine(request());

    expect(firstInstall.calledOnce).to.be.true;
    expect(secondInstall.calledOnce).to.be.true;
    expect(setCrowdSecCompatibilityStub.calledWith(firstNode, false)).to.be.true;
    expect(setCrowdSecCompatibilityStub.calledWith(secondNode, false)).to.be.true;
    expect(firstInstall.calledBefore(secondInstall)).to.be.true;
    expect(
      saveMachineInstallationStub.calledWithMatch({
        firewallId: firstNode.id,
        centralFirewallId: centralFirewall.id,
        machineName: 'cluster-master',
      }),
    ).to.be.true;
    expect(
      saveMachineInstallationStub.calledWithMatch({
        firewallId: secondNode.id,
        centralFirewallId: centralFirewall.id,
        machineName: 'cluster-slave',
      }),
    ).to.be.true;
    expect(response.toJSON()).to.include({ status: 200 });
    expect(response.toJSON().data).to.deep.equal({
      completed: true,
      central_lapi_nodes: [
        {
          firewall_id: centralFirewall.id,
          name: centralFirewall.name,
        },
      ],
      nodes: [
        {
          firewall_id: firstNode.id,
          name: firstNode.name,
          machine_name: 'cluster-master',
          status: 'completed',
        },
        {
          firewall_id: secondNode.id,
          name: secondNode.name,
          machine_name: 'cluster-slave',
          status: 'completed',
        },
      ],
    });
  });

  it('should configure every cluster node directly against an external LAPI', async () => {
    const firstInstall = sinon.stub(firstCommunication, 'installCrowdSecMachine').resolves({
      installation_state: 'pending_validation',
    });
    const secondInstall = sinon.stub(secondCommunication, 'installCrowdSecMachine').resolves({
      installation_state: 'pending_validation',
    });
    const firstActivation = sinon.stub(firstCommunication, 'activateCrowdSecMachine');
    const secondActivation = sinon.stub(secondCommunication, 'activateCrowdSecMachine');
    sinon.stub(PgpHelper.prototype, 'decrypt').resolves('external-bouncer-api-key');

    const response = await controller.installMachine(
      request({
        centralFirewallId: undefined,
        lapiUrl: 'http://192.0.2.20:8080',
        localRemediation: true,
        bouncerApiKey: 'encrypted-external-bouncer-api-key',
      }),
    );

    expect(
      firstInstall.calledOnce &&
        firstInstall.calledWithMatch({
          machineName: 'cluster-master',
          lapiUrl: 'http://192.0.2.20:8080',
          localRemediation: true,
          backend: 'iptables',
          bouncerApiKey: 'external-bouncer-api-key',
        }),
    ).to.be.true;
    expect(
      secondInstall.calledOnce &&
        secondInstall.calledWithMatch({
          machineName: 'cluster-slave',
          lapiUrl: 'http://192.0.2.20:8080',
          localRemediation: true,
          backend: 'iptables',
          bouncerApiKey: 'external-bouncer-api-key',
        }),
    ).to.be.true;
    expect(firstActivation.called).to.be.false;
    expect(secondActivation.called).to.be.false;
    expect(findCentralFirewallStub.called).to.be.false;
    expect(saveMachineInstallationStub.called).to.be.false;
    expect(
      saveExternalMachineInstallationStub.calledWithMatch({
        firewallId: firstNode.id,
        lapiUrl: 'http://192.0.2.20:8080',
        machineName: 'cluster-master',
        localRemediation: true,
      }),
    ).to.be.true;
    expect(
      saveExternalMachineInstallationStub.calledWithMatch({
        firewallId: secondNode.id,
        lapiUrl: 'http://192.0.2.20:8080',
        machineName: 'cluster-slave',
        localRemediation: true,
      }),
    ).to.be.true;
    expect(response.toJSON().data).to.deep.equal({
      completed: true,
      external_lapi: true,
      nodes: [
        {
          firewall_id: firstNode.id,
          name: firstNode.name,
          machine_name: 'cluster-master',
          machine: { installation_state: 'pending_validation' },
          status: 'completed',
        },
        {
          firewall_id: secondNode.id,
          name: secondNode.name,
          machine_name: 'cluster-slave',
          machine: { installation_state: 'pending_validation' },
          status: 'completed',
        },
      ],
    });
  });

  it('should require a Bouncer API key for external LAPI remediation', async () => {
    await expect(
      controller.installMachine(
        request({
          centralFirewallId: undefined,
          lapiUrl: 'http://192.0.2.20:8080',
          localRemediation: true,
        }),
      ),
    ).to.be.rejectedWith('CrowdSec Firewall Bouncer API key is required for local remediation');
    expect(saveExternalMachineInstallationStub.called).to.be.false;
  });

  it('should reject a loopback external LAPI URL before configuring cluster Machines', async () => {
    await expect(
      controller.installMachine(
        request({
          centralFirewallId: undefined,
          lapiUrl: 'http://[::ffff:127.0.0.1]:8080',
          localRemediation: false,
        }),
      ),
    ).to.be.rejectedWith('CrowdSec Local API URL must not use a loopback address');

    expect(saveExternalMachineInstallationStub.called).to.be.false;
  });

  it('should check external LAPI connectivity from each selected cluster node', async () => {
    sinon.stub(firstCommunication, 'checkCrowdSecLapiConnectivity').resolves({
      lapi_url: 'http://192.0.2.20:8080',
      reachable: true,
      message: 'CrowdSec Local API is reachable',
    });
    sinon.stub(secondCommunication, 'checkCrowdSecLapiConnectivity').resolves({
      lapi_url: 'http://192.0.2.20:8080',
      reachable: false,
      error_code: 'CROWDSEC_LAPI_CONNECTION_REFUSED',
      message: 'CrowdSec Local API connection was refused',
    });

    const response = await controller.checkLapiConnectivity(
      request({ lapiUrl: 'http://192.0.2.20:8080' }),
    );

    expect(response.toJSON().data).to.deep.equal({
      nodes: [
        {
          firewall_id: firstNode.id,
          name: firstNode.name,
          lapi_url: 'http://192.0.2.20:8080',
          reachable: true,
          message: 'CrowdSec Local API is reachable',
        },
        {
          firewall_id: secondNode.id,
          name: secondNode.name,
          lapi_url: 'http://192.0.2.20:8080',
          reachable: false,
          error_code: 'CROWDSEC_LAPI_CONNECTION_REFUSED',
          message: 'CrowdSec Local API connection was refused',
        },
      ],
    });
  });

  it('should install the first Cluster master as LAPI before installing every reachable slave', async () => {
    firstNode.fwmaster = 1;
    secondNode.fwmaster = 1;
    const lapiUrl = 'http://192.0.2.11:8080';
    const installMaster = sinon.stub(firstCommunication, 'installCrowdSec').resolves({});
    const configureMaster = sinon
      .stub(firstCommunication, 'configureCrowdSecCentralLapi')
      .resolves({ listen_uri: '0.0.0.0:8080' });
    sinon.stub(secondCommunication, 'checkCrowdSecLapiConnectivity').resolves({
      lapi_url: lapiUrl,
      reachable: true,
      message: 'CrowdSec Local API is reachable',
    });
    const installSlave = sinon.stub(secondCommunication, 'installCrowdSecMachine').resolves({
      installation_state: 'pending_validation',
    });
    sinon.stub(secondCommunication, 'activateCrowdSecMachine').resolves({});
    const saveLapiInstallation = sinon
      .stub(CrowdSecInstallationRepository.prototype, 'saveLapiInstallation')
      .resolves(lapiInstallation(firstNode.id));

    const response = await controller.installLapiMaster(request({ lapiUrl }));

    expect(installMaster.calledOnce).to.be.true;
    expect(configureMaster.calledOnceWithExactly('0.0.0.0:8080')).to.be.true;
    expect(
      installSlave.calledOnce &&
        installSlave.calledWithMatch({ machineName: 'cluster-slave', lapiUrl }),
    ).to.be.true;
    expect(installMaster.calledBefore(installSlave)).to.be.true;
    expect(replicateMachineStub.calledOnceWithExactly('cluster-slave', 'machine-password')).to.be
      .true;
    expect(saveLapiInstallation.calledOnceWithExactly(firstNode.id, pendingBouncer)).to.be.true;
    expect(
      saveMachineInstallationStub.calledOnce &&
        saveMachineInstallationStub.calledWithMatch({
          firewallId: secondNode.id,
          centralFirewallId: firstNode.id,
          localRemediation: true,
        }),
    ).to.be.true;
    expect(response.toJSON().data).to.include({ completed: true });
  });

  it('should preserve the LAPI master without installing Machines when a slave fails TCP', async () => {
    firstNode.fwmaster = 1;
    const lapiUrl = 'http://192.0.2.11:8080';
    const installMaster = sinon.stub(firstCommunication, 'installCrowdSec').resolves({});
    sinon
      .stub(firstCommunication, 'configureCrowdSecCentralLapi')
      .resolves({ listen_uri: '0.0.0.0:8080' });
    sinon.stub(secondCommunication, 'checkCrowdSecLapiConnectivity').resolves({
      lapi_url: lapiUrl,
      reachable: false,
      error_code: 'CROWDSEC_LAPI_CONNECTION_REFUSED',
      message: 'CrowdSec Local API connection was refused',
    });
    const installSlave = sinon.stub(secondCommunication, 'installCrowdSecMachine');
    sinon
      .stub(CrowdSecInstallationRepository.prototype, 'saveLapiInstallation')
      .resolves(lapiInstallation(firstNode.id));

    const response = await controller.installLapiMaster(request({ lapiUrl }));

    expect(installMaster.calledOnce).to.be.true;
    expect(installSlave.called).to.be.false;
    expect(response.toJSON().data).to.deep.include({
      completed: false,
      connectivity_verified: false,
    });
    expect((response.toJSON().data as any).nodes).to.deep.equal([
      {
        firewall_id: secondNode.id,
        name: secondNode.name,
        lapi_url: lapiUrl,
        reachable: false,
        status: 'failed',
        error_code: 'CROWDSEC_LAPI_CONNECTION_REFUSED',
        message: 'CrowdSec Local API connection was refused',
      },
    ]);
  });

  it('should offer recovery when master installation fails before it is saved', async () => {
    firstNode.fwmaster = 1;
    sinon
      .stub(firstCommunication, 'installCrowdSec')
      .rejects(new Error('Master installation failed'));
    const installSlave = sinon.stub(secondCommunication, 'installCrowdSecMachine');

    const response = await controller.installLapiMaster(
      request({ lapiUrl: 'http://192.0.2.11:8080' }),
    );

    expect(response.toJSON().data).to.deep.include({
      completed: false,
      master_preparation_failed: true,
      master_installation_started: true,
      master_installation_persisted: false,
    });
    expect((response.toJSON().data as any).lapi_master.error).to.equal(
      'Master installation failed',
    );
    expect(installSlave.notCalled).to.be.true;
  });

  it('should retry a partial master after uninstalling its remains', async () => {
    firstNode.fwmaster = 1;
    const uninstall = sinon.stub(firstCommunication, 'uninstallCrowdSec').resolves({});
    const install = sinon.stub(firstCommunication, 'installCrowdSec').resolves({});
    sinon.stub(firstCommunication, 'configureCrowdSecCentralLapi').resolves({});
    sinon
      .stub(CrowdSecInstallationRepository.prototype, 'saveLapiInstallation')
      .resolves(lapiInstallation(firstNode.id));
    sinon.stub(secondCommunication, 'checkCrowdSecLapiConnectivity').resolves({
      lapi_url: 'http://192.0.2.11:8080',
      reachable: false,
      message: 'CrowdSec Local API is unreachable',
    });

    const response = await controller.installLapiMaster(
      request({
        lapiUrl: 'http://192.0.2.11:8080',
        retryMasterPartial: true,
      }),
    );

    expect(uninstall.calledOnce && uninstall.calledBefore(install)).to.be.true;
    expect(response.toJSON().data).to.include({ completed: false, connectivity_verified: false });
  });

  it('should offer recovery when preparation fails after saving the master', async () => {
    firstNode.fwmaster = 1;
    let masterInstallation: CrowdSecInstallation | null = null;
    findByFirewallIdStub.withArgs(firstNode.id).callsFake(async () => masterInstallation);
    sinon.stub(firstCommunication, 'installCrowdSec').resolves({});
    sinon
      .stub(CrowdSecInstallationRepository.prototype, 'saveLapiInstallation')
      .callsFake(async () => {
        masterInstallation = lapiInstallation(firstNode.id);
        return masterInstallation;
      });
    sinon
      .stub(firstCommunication, 'configureCrowdSecCentralLapi')
      .rejects(new Error('Listener failed'));
    const installSlave = sinon.stub(secondCommunication, 'installCrowdSecMachine');

    const response = await controller.installLapiMaster(
      request({ lapiUrl: 'http://192.0.2.11:8080' }),
    );

    expect(response.toJSON().data).to.deep.include({
      completed: false,
      master_preparation_failed: true,
      master_installation_started: true,
      master_installation_persisted: true,
    });
    expect(installSlave.notCalled).to.be.true;
  });

  it('should retry preparation without reinstalling a saved master', async () => {
    firstNode.fwmaster = 1;
    findByFirewallIdStub.withArgs(firstNode.id).resolves(lapiInstallation(firstNode.id));
    const install = sinon.stub(firstCommunication, 'installCrowdSec');
    const uninstall = sinon.stub(firstCommunication, 'uninstallCrowdSec');
    const configure = sinon.stub(firstCommunication, 'configureCrowdSecCentralLapi');
    configure.onFirstCall().rejects(new Error('Listener failed'));
    configure.onSecondCall().resolves({});
    sinon.stub(secondCommunication, 'checkCrowdSecLapiConnectivity').resolves({
      lapi_url: 'http://192.0.2.11:8080',
      reachable: false,
      message: 'CrowdSec Local API is unreachable',
    });

    const first = await controller.installLapiMaster(
      request({ lapiUrl: 'http://192.0.2.11:8080' }),
    );
    const retry = await controller.installLapiMaster(
      request({ lapiUrl: 'http://192.0.2.11:8080' }),
    );

    expect(first.toJSON().data).to.include({
      master_preparation_failed: true,
      master_installation_persisted: true,
    });
    expect(retry.toJSON().data).to.include({ completed: false, connectivity_verified: false });
    expect(install.notCalled && uninstall.notCalled).to.be.true;
  });

  it('should cancel a partially installed master without an installation record', async () => {
    firstNode.fwmaster = 1;
    const uninstallMaster = sinon.stub(firstCommunication, 'uninstallCrowdSec').resolves({});
    const uninstallSlave = sinon.stub(secondCommunication, 'uninstallCrowdSec');
    sinon.stub(CrowdSecInstallationRepository.prototype, 'removeByFirewallId').resolves();

    const response = await controller.cancelLapiMasterTopology(
      request({
        confirm: true,
        startedNodeIds: [],
        masterStarted: true,
      }),
    );

    expect(uninstallMaster.calledOnce).to.be.true;
    expect(uninstallSlave.notCalled).to.be.true;
    expect(response.toJSON().data).to.deep.equal({ completed: true, failed_nodes: [] });
  });

  it('should not uninstall a master if installation never started', async () => {
    firstNode.fwmaster = 1;
    const uninstallMaster = sinon.stub(firstCommunication, 'uninstallCrowdSec');
    const response = await controller.cancelLapiMasterTopology(
      request({
        confirm: true,
        startedNodeIds: [],
        masterStarted: false,
      }),
    );
    expect(uninstallMaster.notCalled).to.be.true;
    expect(response.toJSON().data).to.deep.equal({ completed: true, failed_nodes: [] });
  });

  for (const reachableOnRetry of [true, false]) {
    it(`should ${reachableOnRetry ? 'resume installation' : 'remain pending'} when retrying slave connectivity`, async () => {
      firstNode.fwmaster = 1;
      const lapiUrl = 'http://192.0.2.11:8080';
      let masterInstallation: CrowdSecInstallation | null = null;
      findByFirewallIdStub.withArgs(firstNode.id).callsFake(async () => masterInstallation);
      const installMaster = sinon.stub(firstCommunication, 'installCrowdSec').resolves({});
      sinon.stub(firstCommunication, 'configureCrowdSecCentralLapi').resolves({});
      const saveMaster = sinon
        .stub(CrowdSecInstallationRepository.prototype, 'saveLapiInstallation')
        .callsFake(async () => {
          masterInstallation = lapiInstallation(firstNode.id);
          return masterInstallation;
        });
      const checkConnectivity = sinon.stub(secondCommunication, 'checkCrowdSecLapiConnectivity');
      checkConnectivity.onFirstCall().resolves({
        lapi_url: lapiUrl,
        reachable: false,
        message: 'CrowdSec Local API connection was refused',
      });
      checkConnectivity.onSecondCall().resolves({
        lapi_url: lapiUrl,
        reachable: reachableOnRetry,
        message: reachableOnRetry
          ? 'CrowdSec Local API is reachable'
          : 'CrowdSec Local API connection was refused',
      });
      const installSlave = sinon.stub(secondCommunication, 'installCrowdSecMachine').resolves({
        installation_state: 'pending_validation',
      });
      const activateSlave = sinon.stub(secondCommunication, 'activateCrowdSecMachine').resolves({});

      const initial = await controller.installLapiMaster(request({ lapiUrl }));
      expect(initial.toJSON().data).to.include({ completed: false, connectivity_verified: false });
      expect(installSlave.notCalled).to.be.true;

      const retry = await controller.installLapiMaster(request({ lapiUrl }));

      expect(installMaster.calledOnce).to.be.true;
      expect(saveMaster.calledOnce).to.be.true;
      expect(checkConnectivity.calledTwice).to.be.true;
      expect(retry.toJSON().data).to.include({ completed: reachableOnRetry });
      if (reachableOnRetry) {
        expect(installSlave.calledOnce).to.be.true;
        expect(activateSlave.calledOnce).to.be.true;
        expect(saveMachineInstallationStub.calledOnce).to.be.true;
      } else {
        expect(installSlave.notCalled).to.be.true;
        expect(activateSlave.notCalled).to.be.true;
        expect(saveMachineInstallationStub.notCalled).to.be.true;
        expect(retry.toJSON().data).to.include({ connectivity_verified: false });
      }
    });
  }

  it('should return pending slaves when a Machine installation fails', async () => {
    firstNode.fwmaster = 1;
    const pendingNode = firewall(13, 'cluster-pending', 5);
    (controller as any)._cluster.firewalls.push(pendingNode);
    sinon.stub(firstCommunication, 'installCrowdSec').resolves({});
    sinon.stub(firstCommunication, 'configureCrowdSecCentralLapi').resolves({});
    sinon
      .stub(CrowdSecInstallationRepository.prototype, 'saveLapiInstallation')
      .resolves(lapiInstallation(firstNode.id));
    sinon.stub(controller as any, 'checkLapiConnectivityForNodes').resolves([
      { firewall_id: secondNode.id, name: secondNode.name, reachable: true },
      { firewall_id: pendingNode.id, name: pendingNode.name, reachable: true },
    ]);
    sinon.stub(secondCommunication, 'installCrowdSecMachine').rejects(new Error('install failed'));

    const response = await controller.installLapiMaster(
      request({ lapiUrl: 'http://192.0.2.11:8080' }),
    );

    expect((response.toJSON().data as any).nodes).to.deep.equal([
      {
        firewall_id: secondNode.id,
        name: secondNode.name,
        machine_name: 'cluster-slave',
        status: 'failed',
        installation_started: true,
        error: 'install failed',
      },
      {
        firewall_id: pendingNode.id,
        name: pendingNode.name,
        machine_name: 'cluster-pending',
        status: 'pending',
      },
    ]);
  });

  it('should retry only incomplete slaves and replace partial registrations on the failed node', async () => {
    firstNode.fwmaster = 1;
    const failedNode = firewall(13, 'cluster-failed', 5);
    const pendingNode = firewall(14, 'cluster-pending', 5);
    const failedCommunication = communication('https', '192.0.2.13');
    const pendingCommunication = communication('https', '192.0.2.14');
    (failedNode as any).getCommunication = async () => failedCommunication;
    (pendingNode as any).getCommunication = async () => pendingCommunication;
    (controller as any)._cluster.firewalls.push(failedNode, pendingNode);
    findByFirewallIdStub.withArgs(firstNode.id).resolves(lapiInstallation(firstNode.id));
    findByFirewallIdStub.withArgs(secondNode.id).resolves(
      Object.assign(new CrowdSecInstallation(), {
        mode: CrowdSecInstallationMode.Machine,
        centralFirewallId: firstNode.id,
        localRemediation: true,
      }),
    );
    sinon.stub(firstCommunication, 'configureCrowdSecCentralLapi').resolves({});
    const check = sinon.stub(controller as any, 'checkLapiConnectivityForNodes').resolves([
      { firewall_id: failedNode.id, name: failedNode.name, reachable: true },
      { firewall_id: pendingNode.id, name: pendingNode.name, reachable: true },
    ]);
    sinon.stub(firstCommunication, 'getCrowdSecBouncers').resolves({
      bouncers: [{ name: 'cluster-failed' } as any],
    });
    sinon.stub(firstCommunication, 'getCrowdSecLapiMachines').resolves({
      machines: [{ name: 'cluster-failed', state: 'validated' }],
    });
    const removeBouncer = sinon.stub(firstCommunication, 'removeCrowdSecBouncer').resolves({});
    const removeMachine = sinon.stub(firstCommunication, 'removeCrowdSecLapiMachine').resolves({});
    const completedInstall = sinon.stub(secondCommunication, 'installCrowdSecMachine');
    const failedInstall = sinon.stub(failedCommunication, 'installCrowdSecMachine').resolves({});
    const pendingInstall = sinon.stub(pendingCommunication, 'installCrowdSecMachine').resolves({});
    sinon.stub(failedCommunication, 'activateCrowdSecMachine').resolves({});
    sinon.stub(pendingCommunication, 'activateCrowdSecMachine').resolves({});

    const response = await controller.installLapiMaster(
      request({
        lapiUrl: 'http://192.0.2.11:8080',
        retryNodeIds: [failedNode.id, pendingNode.id],
        retryFailedNodeId: failedNode.id,
      }),
    );

    expect(response.toJSON().data).to.include({ completed: true });
    expect(check.firstCall.args[0].map((node: Firewall) => node.id)).to.deep.equal([
      failedNode.id,
      pendingNode.id,
    ]);
    expect(completedInstall.notCalled).to.be.true;
    expect(removeBouncer.calledOnceWithExactly('cluster-failed')).to.be.true;
    expect(removeMachine.calledOnceWithExactly('cluster-failed')).to.be.true;
    expect(failedInstall.calledBefore(pendingInstall)).to.be.true;
    expect(pendingInstall.calledOnce).to.be.true;
  });

  it('should reject a retry that includes a completed Machine', async () => {
    firstNode.fwmaster = 1;
    findByFirewallIdStub.withArgs(firstNode.id).resolves(lapiInstallation(firstNode.id));
    findByFirewallIdStub.withArgs(secondNode.id).resolves(
      Object.assign(new CrowdSecInstallation(), {
        mode: CrowdSecInstallationMode.Machine,
        centralFirewallId: firstNode.id,
        localRemediation: true,
      }),
    );
    const install = sinon.stub(secondCommunication, 'installCrowdSecMachine');

    await expect(
      controller.installLapiMaster(
        request({
          lapiUrl: 'http://192.0.2.11:8080',
          retryNodeIds: [secondNode.id],
          retryFailedNodeId: secondNode.id,
        }),
      ),
    ).to.be.rejectedWith('Invalid CrowdSec Cluster topology retry nodes');
    expect(install.notCalled).to.be.true;
  });

  it('should stop retrying if partial Bouncer cleanup fails', async () => {
    firstNode.fwmaster = 1;
    findByFirewallIdStub.withArgs(firstNode.id).resolves(lapiInstallation(firstNode.id));
    sinon.stub(firstCommunication, 'configureCrowdSecCentralLapi').resolves({});
    sinon.stub(secondCommunication, 'checkCrowdSecLapiConnectivity').resolves({
      reachable: true,
      message: 'CrowdSec Local API is reachable',
    });
    sinon.stub(firstCommunication, 'getCrowdSecBouncers').resolves({
      bouncers: [{ name: 'cluster-slave' } as any],
    });
    sinon.stub(firstCommunication, 'removeCrowdSecBouncer').rejects(new Error('cleanup failed'));
    const install = sinon.stub(secondCommunication, 'installCrowdSecMachine');

    const response = await controller.installLapiMaster(
      request({
        lapiUrl: 'http://192.0.2.11:8080',
        retryNodeIds: [secondNode.id],
        retryFailedNodeId: secondNode.id,
      }),
    );

    expect(response.toJSON().data).to.include({ completed: false });
    expect((response.toJSON().data as any).nodes).to.deep.include({
      firewall_id: secondNode.id,
      name: secondNode.name,
      machine_name: 'cluster-slave',
      status: 'failed',
      installation_started: false,
      error: 'cleanup failed',
    });
    expect(install.notCalled).to.be.true;
  });

  it('should reject a topology LAPI URL outside the current Cluster', async () => {
    firstNode.fwmaster = 1;
    const installMaster = sinon.stub(firstCommunication, 'installCrowdSec');

    await expect(
      controller.installLapiMaster(request({ lapiUrl: 'http://192.0.2.99:8080' })),
    ).to.be.rejectedWith('CrowdSec Cluster LAPI URL must use an address from the current cluster');

    expect(installMaster.called).to.be.false;
  });

  it('should enroll only Cluster LAPI nodes in CrowdSec Console', async () => {
    const enrollment = { status: { state: 'pending_approval' } };
    findByFirewallIdStub.withArgs(firstNode.id).resolves(lapiInstallation(firstNode.id));
    findByFirewallIdStub.withArgs(secondNode.id).resolves(
      Object.assign(new CrowdSecInstallation(), {
        firewallId: secondNode.id,
        mode: CrowdSecInstallationMode.Machine,
      }),
    );
    const enrollMaster = sinon
      .stub(firstCommunication, 'enrollCrowdSecConsole')
      .resolves(enrollment);
    const enrollSlave = sinon.stub(secondCommunication, 'enrollCrowdSecConsole');
    const setConsoleEnrollmentConfirmed = sinon
      .stub(CrowdSecInstallationRepository.prototype, 'setConsoleEnrollmentConfirmed')
      .resolves(new CrowdSecInstallation());
    sinon.stub(PgpHelper.prototype, 'decrypt').resolves('enrollment-key');

    const response = await controller.enrollConsole(request({ enrollmentKey: 'encrypted-key' }));

    expect(
      enrollMaster.calledOnce &&
        enrollMaster.calledWithMatch({ enrollmentKey: 'enrollment-key', name: 'cluster-master' }),
    ).to.be.true;
    expect(enrollSlave.called).to.be.false;
    expect(setConsoleEnrollmentConfirmed.calledOnceWithExactly(firstNode.id, false)).to.be.true;
    expect(response.toJSON().data).to.deep.equal({
      ...enrollment,
      nodes: [{ firewall_id: firstNode.id, name: 'cluster-master', ...enrollment }],
    });
  });

  it('should retain the LAPI master when a slave installation fails for retry or cancellation', async () => {
    firstNode.fwmaster = 1;
    const lapiUrl = 'http://192.0.2.11:8080';
    sinon.stub(firstCommunication, 'installCrowdSec').resolves({});
    sinon
      .stub(firstCommunication, 'configureCrowdSecCentralLapi')
      .resolves({ listen_uri: '0.0.0.0:8080' });
    sinon.stub(secondCommunication, 'checkCrowdSecLapiConnectivity').resolves({
      lapi_url: lapiUrl,
      reachable: true,
      message: 'CrowdSec Local API is reachable',
    });
    sinon
      .stub(secondCommunication, 'installCrowdSecMachine')
      .rejects(new Error('Node unavailable'));
    const saveLapiInstallation = sinon
      .stub(CrowdSecInstallationRepository.prototype, 'saveLapiInstallation')
      .resolves(lapiInstallation(firstNode.id));

    const response = await controller.installLapiMaster(request({ lapiUrl }));

    expect(saveLapiInstallation.calledOnceWithExactly(firstNode.id, pendingBouncer)).to.be.true;
    expect(response.toJSON().data).to.deep.include({ completed: false });
    expect((response.toJSON().data as any).nodes).to.deep.include({
      firewall_id: secondNode.id,
      name: secondNode.name,
      machine_name: 'cluster-slave',
      status: 'failed',
      installation_started: true,
      error: 'Node unavailable',
    });
  });

  it('should report an incompatible slave as the failed topology node', async () => {
    firstNode.fwmaster = 1;
    const lapiUrl = 'http://192.0.2.11:8080';
    sinon.stub(firstCommunication, 'installCrowdSec').resolves({});
    sinon.stub(firstCommunication, 'configureCrowdSecCentralLapi').resolves({});
    sinon.stub(secondCommunication, 'checkCrowdSecLapiConnectivity').resolves({
      lapi_url: lapiUrl,
      reachable: true,
      message: 'CrowdSec Local API is reachable',
    });
    findByFirewallIdStub.withArgs(secondNode.id).resolves(
      Object.assign(new CrowdSecInstallation(), {
        firewallId: secondNode.id,
        mode: CrowdSecInstallationMode.Lapi,
      }),
    );
    sinon
      .stub(CrowdSecInstallationRepository.prototype, 'saveLapiInstallation')
      .resolves(lapiInstallation(firstNode.id));

    const response = await controller.installLapiMaster(request({ lapiUrl }));

    expect((response.toJSON().data as any).nodes).to.deep.include({
      firewall_id: secondNode.id,
      name: secondNode.name,
      machine_name: 'cluster-slave',
      status: 'failed',
      installation_started: false,
      error: 'CrowdSec Cluster topology contains an incompatible slave node',
    });
  });

  it('should clean an unpersisted failed slave when cancelling the topology', async () => {
    firstNode.fwmaster = 1;
    findByFirewallIdStub.withArgs(firstNode.id).resolves(lapiInstallation(firstNode.id));
    const removeMachine = sinon.stub(firstCommunication, 'removeCrowdSecLapiMachine').resolves({});
    const removeBouncer = sinon.stub(firstCommunication, 'removeCrowdSecBouncer').resolves({});
    sinon
      .stub(firstCommunication, 'getCrowdSecBouncers')
      .resolves({ bouncers: [{ name: 'cluster-slave' }] } as any);
    sinon
      .stub(firstCommunication, 'getCrowdSecLapiMachines')
      .resolves({ machines: [{ name: 'cluster-slave' }] } as any);
    const uninstallSlave = sinon.stub(secondCommunication, 'uninstallCrowdSec').resolves({});
    sinon.stub(firstCommunication, 'uninstallCrowdSec').resolves({});
    sinon.stub(CrowdSecInstallationRepository.prototype, 'removeByFirewallId').resolves();

    await controller.cancelLapiMasterTopology(
      request({ confirm: true, startedNodeIds: [secondNode.id] }),
    );

    expect(removeMachine.calledOnceWithExactly('cluster-slave')).to.equal(true);
    expect(removeBouncer.calledOnceWithExactly('cluster-slave')).to.be.true;
    expect(uninstallSlave.calledOnce).to.be.true;
  });

  it('should cancel topology nodes in reverse initial installation order', async () => {
    firstNode.fwmaster = 1;
    const thirdNode = firewall(13, 'cluster-slave-2', 5);
    const thirdCommunication = communication('https', '192.0.2.13');
    (thirdNode as any).getCommunication = async () => thirdCommunication;
    (controller as any)._cluster.firewalls.push(thirdNode);
    findByFirewallIdStub.withArgs(firstNode.id).resolves(lapiInstallation(firstNode.id));
    sinon.stub(firstCommunication, 'removeCrowdSecLapiMachine').resolves({});
    sinon.stub(firstCommunication, 'removeCrowdSecBouncer').resolves({});
    sinon.stub(firstCommunication, 'getCrowdSecBouncers').resolves({ bouncers: [] });
    sinon.stub(firstCommunication, 'getCrowdSecLapiMachines').resolves({ machines: [] });
    const uninstallFirstSlave = sinon.stub(secondCommunication, 'uninstallCrowdSec').resolves({});
    const uninstallSecondSlave = sinon.stub(thirdCommunication, 'uninstallCrowdSec').resolves({});
    const uninstallMaster = sinon.stub(firstCommunication, 'uninstallCrowdSec').resolves({});
    sinon.stub(CrowdSecInstallationRepository.prototype, 'removeByFirewallId').resolves();

    await controller.cancelLapiMasterTopology(
      request({ confirm: true, startedNodeIds: [secondNode.id, thirdNode.id] }),
    );

    expect(uninstallSecondSlave.calledOnce).to.be.true;
    expect(uninstallFirstSlave.calledOnce).to.be.true;
    expect(uninstallMaster.calledOnce).to.be.true;
    expect(uninstallSecondSlave.calledBefore(uninstallFirstSlave)).to.be.true;
    expect(uninstallFirstSlave.calledBefore(uninstallMaster)).to.be.true;
  });

  it('should not uninstall topology nodes that did not start', async () => {
    firstNode.fwmaster = 1;
    findByFirewallIdStub.withArgs(firstNode.id).resolves(lapiInstallation(firstNode.id));
    const uninstallSlave = sinon.stub(secondCommunication, 'uninstallCrowdSec').resolves({});
    const uninstallMaster = sinon.stub(firstCommunication, 'uninstallCrowdSec').resolves({});
    sinon.stub(CrowdSecInstallationRepository.prototype, 'removeByFirewallId').resolves();

    const response = await controller.cancelLapiMasterTopology(
      request({ confirm: true, startedNodeIds: [] }),
    );

    expect(uninstallSlave.called).to.be.false;
    expect(uninstallMaster.calledOnce).to.be.true;
    expect(response.toJSON().data).to.deep.equal({ completed: true, failed_nodes: [] });
  });

  it('should report a failed slave cleanup and continue with the master', async () => {
    firstNode.fwmaster = 1;
    findByFirewallIdStub.withArgs(firstNode.id).resolves(lapiInstallation(firstNode.id));
    sinon.stub(firstCommunication, 'getCrowdSecBouncers').resolves({ bouncers: [] });
    sinon.stub(firstCommunication, 'getCrowdSecLapiMachines').resolves({ machines: [] });
    sinon.stub(secondCommunication, 'uninstallCrowdSec').rejects(new Error('Uninstall failed'));
    const uninstallMaster = sinon.stub(firstCommunication, 'uninstallCrowdSec').resolves({});
    sinon.stub(CrowdSecInstallationRepository.prototype, 'removeByFirewallId').resolves();

    const response = await controller.cancelLapiMasterTopology(
      request({ confirm: true, startedNodeIds: [secondNode.id] }),
    );

    expect(uninstallMaster.calledOnce).to.be.true;
    expect(response.toJSON().data).to.deep.equal({
      completed: false,
      failed_nodes: [
        { firewall_id: secondNode.id, name: secondNode.name, error: 'Uninstall failed' },
      ],
    });
  });

  it('should cancel selected Machines in reverse order without touching pending nodes', async () => {
    const pendingNode = firewall(13, 'cluster-pending', 5);
    const pendingCommunication = communication('https', '192.0.2.13');
    (pendingNode as any).getCommunication = async () => pendingCommunication;
    (controller as any)._cluster.firewalls.push(pendingNode);
    sinon.stub(centralCommunication, 'getCrowdSecBouncers').resolves({ bouncers: [] });
    sinon.stub(centralCommunication, 'getCrowdSecLapiMachines').resolves({ machines: [] });
    const first = sinon.stub(firstCommunication, 'uninstallCrowdSec').resolves({});
    const second = sinon.stub(secondCommunication, 'uninstallCrowdSec').resolves({});
    const pending = sinon.stub(pendingCommunication, 'uninstallCrowdSec').resolves({});
    sinon.stub(CrowdSecInstallationRepository.prototype, 'removeByFirewallId').resolves();

    const response = await controller.cancelMachineInstallation(
      request({
        confirm: true,
        startedNodeIds: [firstNode.id, secondNode.id],
        centralFirewallId: centralFirewall.id,
      }),
    );

    expect(second.calledBefore(first)).to.be.true;
    expect(pending.notCalled).to.be.true;
    expect(response.toJSON().data).to.deep.equal({ completed: true, failed_nodes: [] });
  });

  it('should report external LAPI cleanup as unconfirmed while removing the local Machine', async () => {
    const uninstall = sinon.stub(firstCommunication, 'uninstallCrowdSec').resolves({});
    sinon.stub(CrowdSecInstallationRepository.prototype, 'removeByFirewallId').resolves();
    const response = await controller.cancelMachineInstallation(
      request({
        confirm: true,
        startedNodeIds: [firstNode.id],
      }),
    );

    expect(uninstall.calledOnce).to.be.true;
    expect((response.toJSON().data as any).completed).to.be.false;
    expect((response.toJSON().data as any).failed_nodes[0].firewall_id).to.equal(firstNode.id);
  });

  it('should require confirmation before changing cluster nodes without LAPI connectivity', async () => {
    const firstInstall = sinon.stub(firstCommunication, 'installCrowdSecMachine').resolves({
      installation_state: 'connectivity_confirmation_required',
    });
    const secondInstall = sinon.stub(secondCommunication, 'installCrowdSecMachine');

    const response = await controller.installMachine(request());

    expect(firstInstall.calledOnce).to.be.true;
    expect(secondInstall.called).to.be.false;
    expect(setCentralLapiEnabledStub.called).to.be.false;
    expect(saveMachineInstallationStub.called).to.be.false;
    expect(validateCrowdSecLapiMachineStub.called).to.be.false;
    expect(response.toJSON().data).to.deep.equal({
      completed: false,
      connectivity_confirmation_required: true,
      central_lapi_nodes: [
        {
          firewall_id: centralFirewall.id,
          name: centralFirewall.name,
        },
      ],
      nodes: [
        {
          firewall_id: firstNode.id,
          name: firstNode.name,
          machine_name: 'cluster-master',
          status: 'connectivity_confirmation_required',
        },
      ],
    });
  });

  it('should require confirmation when the central LAPI agent is unreachable', async () => {
    const firstInstall = sinon.stub(firstCommunication, 'installCrowdSecMachine');
    centralPingStub.rejects(new Error('Central agent is unavailable'));

    const response = await controller.installMachine(request());

    expect(configureCentralLapiStub.called).to.be.false;
    expect(firstInstall.called).to.be.false;
    expect(response.toJSON().data).to.deep.equal({
      completed: false,
      connectivity_confirmation_required: true,
      connectivity_confirmation_reason: 'central_agent_unreachable',
      nodes: [
        {
          firewall_id: firstNode.id,
          name: firstNode.name,
          machine_name: 'cluster-master',
          status: 'connectivity_confirmation_required',
        },
      ],
    });
  });

  it('should retain a completed node when a later node installation fails', async () => {
    sinon.stub(firstCommunication, 'installCrowdSecMachine').resolves({});
    sinon.stub(firstCommunication, 'activateCrowdSecMachine').resolves({});
    sinon
      .stub(secondCommunication, 'installCrowdSecMachine')
      .rejects(new Error('Node unavailable'));
    const removeMachine = sinon
      .stub(centralCommunication, 'removeCrowdSecLapiMachine')
      .resolves({});

    const response = await controller.installMachine(request());

    expect(
      saveMachineInstallationStub.calledOnce &&
        saveMachineInstallationStub.calledWithMatch({
          firewallId: firstNode.id,
        }),
    ).to.be.true;
    expect(removeMachine.calledOnceWithExactly('cluster-slave')).to.be.true;
    expect(response.toJSON()).to.include({ status: 200 });
    expect(response.toJSON().data).to.deep.equal({
      completed: false,
      central_lapi_nodes: [
        {
          firewall_id: centralFirewall.id,
          name: centralFirewall.name,
        },
      ],
      nodes: [
        {
          firewall_id: firstNode.id,
          name: firstNode.name,
          machine_name: 'cluster-master',
          status: 'completed',
        },
        {
          firewall_id: secondNode.id,
          name: secondNode.name,
          machine_name: 'cluster-slave',
          status: 'failed',
          installation_started: true,
          error: 'Node unavailable',
        },
      ],
    });
  });

  it('should retry only the selected failed cluster nodes', async () => {
    const firstInstall = sinon.stub(firstCommunication, 'installCrowdSecMachine');
    const secondInstall = sinon.stub(secondCommunication, 'installCrowdSecMachine').resolves({});
    sinon.stub(secondCommunication, 'activateCrowdSecMachine').resolves({});

    const response = await controller.installMachine(request({ nodeIds: [secondNode.id] }));

    expect(firstInstall.called).to.be.false;
    expect(secondInstall.calledOnce).to.be.true;
    expect(
      saveMachineInstallationStub.calledOnce &&
        saveMachineInstallationStub.calledWithMatch({ firewallId: secondNode.id }),
    ).to.be.true;
    expect(response.toJSON().data).to.deep.equal({
      completed: true,
      central_lapi_nodes: [
        {
          firewall_id: centralFirewall.id,
          name: centralFirewall.name,
        },
      ],
      nodes: [
        {
          firewall_id: secondNode.id,
          name: secondNode.name,
          machine_name: 'cluster-slave',
          status: 'completed',
        },
      ],
    });
  });

  it('should transition LAPI cluster nodes to Machines sequentially', async () => {
    (controller as any)._cluster.firewalls = [firstNode];
    findByFirewallIdStub.callsFake(async (firewallId: number) => {
      if (firewallId === centralFirewall.id) {
        return Object.assign(new CrowdSecInstallation(), { mode: CrowdSecInstallationMode.Lapi });
      }
      if (firewallId === firstNode.id || firewallId === secondNode.id) {
        return Object.assign(new CrowdSecInstallation(), { mode: CrowdSecInstallationMode.Lapi });
      }
      return null;
    });
    const prepare = sinon.stub(firstCommunication, 'prepareCrowdSecTransition').resolves({});
    sinon.stub(firstCommunication, 'activateCrowdSecTransition').resolves({});
    sinon.stub(firstCommunication, 'finalizeCrowdSecTransition').resolves({});
    const secondPrepare = sinon.stub(secondCommunication, 'prepareCrowdSecTransition');

    const response = await controller.transitionRole(
      request({
        confirm: true,
        mode: CrowdSecInstallationMode.Machine,
      }),
    );

    expect(prepare.calledOnce).to.be.true;
    expect(secondPrepare.called).to.be.false;
    expect(
      saveMachineInstallationStub.calledOnce &&
        saveMachineInstallationStub.calledWithMatch({
          firewallId: firstNode.id,
          centralFirewallId: centralFirewall.id,
          machineName: 'cluster-master',
          localRemediation: false,
        }),
    ).to.be.true;
    expect(response.toJSON().data).to.deep.equal({
      completed: true,
      nodes: [
        {
          firewall_id: firstNode.id,
          name: firstNode.name,
          machine_name: 'cluster-master',
          status: 'completed',
        },
      ],
    });
  });

  it('should transition Machine cluster nodes to LAPI installations', async () => {
    (controller as any)._cluster.firewalls = [firstNode];
    findByFirewallIdStub.callsFake(async (firewallId: number) =>
      firewallId === centralFirewall.id
        ? lapiInstallation(centralFirewall.id)
        : firewallId === firstNode.id
          ? machineInstallation(firstNode.id, 'cluster-master', true)
          : null,
    );
    const prepare = sinon.stub(firstCommunication, 'prepareCrowdSecTransition').resolves({});
    sinon.stub(firstCommunication, 'activateCrowdSecTransition').resolves({});
    sinon.stub(firstCommunication, 'finalizeCrowdSecTransition').resolves({});
    const configureStub = sinon
      .stub(firstCommunication, 'configureCrowdSecCentralLapi')
      .resolves({ listen_uri: '0.0.0.0:8080' });
    const saveLapiInstallation = sinon
      .stub(CrowdSecInstallationRepository.prototype, 'saveLapiInstallation')
      .resolves(lapiInstallation(firstNode.id));
    const removeMachine = sinon
      .stub(centralCommunication, 'removeCrowdSecLapiMachine')
      .resolves({});

    const response = await controller.transitionRole(
      request({
        confirm: true,
        mode: CrowdSecInstallationMode.Lapi,
        localRemediation: true,
        centralFirewallId: undefined,
        lapiUrl: undefined,
      }),
    );

    expect(prepare.calledOnce).to.be.true;
    expect(saveLapiInstallation.calledOnceWithExactly(firstNode.id, pendingBouncer)).to.be.true;
    expect(configureStub.calledOnceWithExactly('0.0.0.0:8080')).to.be.true;
    expect(setCentralLapiEnabledStub.calledOnceWithExactly(firstNode.id, true)).to.be.true;
    expect(removeMachine.calledOnceWithExactly('cluster-master')).to.be.true;
    expect(setCrowdSecCompatibilityStub.calledWith(firstNode, true)).to.be.true;
    expect(response.toJSON().data).to.deep.equal({
      completed: true,
      nodes: [
        {
          firewall_id: firstNode.id,
          name: firstNode.name,
          machine_name: 'cluster-master',
          status: 'completed',
          source_machine_removed: true,
          source_bouncer_cleanup_required: true,
        },
      ],
    });
  });

  it('should leave existing LAPI nodes unchanged when converting a mixed cluster to LAPI', async () => {
    findByFirewallIdStub.callsFake(async (firewallId: number) =>
      firewallId === centralFirewall.id || firewallId === firstNode.id
        ? lapiInstallation(firewallId)
        : firewallId === secondNode.id
          ? machineInstallation(secondNode.id, 'cluster-slave', true)
          : null,
    );
    const firstPrepare = sinon.stub(firstCommunication, 'prepareCrowdSecTransition').resolves({});
    const secondPrepare = sinon.stub(secondCommunication, 'prepareCrowdSecTransition').resolves({});
    sinon.stub(secondCommunication, 'activateCrowdSecTransition').resolves({});
    sinon.stub(secondCommunication, 'finalizeCrowdSecTransition').resolves({});
    sinon
      .stub(secondCommunication, 'configureCrowdSecCentralLapi')
      .resolves({ listen_uri: '0.0.0.0:8080' });
    sinon
      .stub(CrowdSecInstallationRepository.prototype, 'saveLapiInstallation')
      .resolves(lapiInstallation(secondNode.id));
    sinon.stub(centralCommunication, 'removeCrowdSecLapiMachine').resolves({});

    const response = await controller.transitionRole(
      request({
        confirm: true,
        mode: CrowdSecInstallationMode.Lapi,
        localRemediation: true,
        centralFirewallId: undefined,
        lapiUrl: undefined,
      }),
    );

    expect(firstPrepare.called).to.be.false;
    expect(secondPrepare.calledOnce).to.be.true;
    expect(response.toJSON().data).to.include({ completed: true });
    expect((response.toJSON().data as any).nodes).to.have.length(1);
    expect((response.toJSON().data as any).nodes[0]).to.include({
      firewall_id: secondNode.id,
      status: 'completed',
    });
  });

  it('should retain a completed LAPI cluster transition when remote listener configuration fails', async () => {
    (controller as any)._cluster.firewalls = [firstNode];
    findByFirewallIdStub.callsFake(async (firewallId: number) =>
      firewallId === centralFirewall.id
        ? lapiInstallation(centralFirewall.id)
        : firewallId === firstNode.id
          ? machineInstallation(firstNode.id, 'cluster-master', true)
          : null,
    );
    sinon.stub(firstCommunication, 'prepareCrowdSecTransition').resolves({});
    sinon.stub(firstCommunication, 'activateCrowdSecTransition').resolves({});
    sinon.stub(firstCommunication, 'finalizeCrowdSecTransition').resolves({});
    const configureStub = sinon
      .stub(firstCommunication, 'configureCrowdSecCentralLapi')
      .rejects(new Error('listener unavailable'));
    sinon
      .stub(CrowdSecInstallationRepository.prototype, 'saveLapiInstallation')
      .resolves(lapiInstallation(firstNode.id));
    sinon.stub(centralCommunication, 'removeCrowdSecLapiMachine').resolves({});

    const response = await controller.transitionRole(
      request({
        confirm: true,
        mode: CrowdSecInstallationMode.Lapi,
        localRemediation: true,
        centralFirewallId: undefined,
        lapiUrl: undefined,
      }),
    );

    expect(configureStub.calledOnceWithExactly('0.0.0.0:8080')).to.be.true;
    expect(setCentralLapiEnabledStub.called).to.be.false;
    expect(response.toJSON().data).to.deep.equal({
      completed: true,
      nodes: [
        {
          firewall_id: firstNode.id,
          name: firstNode.name,
          machine_name: 'cluster-master',
          status: 'completed',
          source_machine_removed: true,
          source_bouncer_cleanup_required: true,
        },
      ],
    });
  });

  it('should move Machine nodes to another central LAPI', async () => {
    (controller as any)._cluster.firewalls = [firstNode];
    const targetCentralFirewall = firewall(20, 'target-central-lapi', null);
    const targetCommunication = communication('https', '192.0.2.20');
    (targetCentralFirewall as any).getCommunication = async () => targetCommunication;
    findCentralFirewallStub.callsFake(async (options: { where: { id: number } }) =>
      options.where.id === targetCentralFirewall.id ? targetCentralFirewall : centralFirewall,
    );
    findByFirewallIdStub.callsFake(async (firewallId: number) => {
      if (firewallId === centralFirewall.id || firewallId === targetCentralFirewall.id) {
        return lapiInstallation(firewallId);
      }
      return firewallId === firstNode.id
        ? machineInstallation(firstNode.id, 'cluster-master', false)
        : null;
    });
    sinon.stub(targetCommunication, 'configureCrowdSecCentralLapi').resolves({});
    const prepare = sinon.stub(firstCommunication, 'prepareCrowdSecTransition').resolves({});
    sinon.stub(firstCommunication, 'activateCrowdSecTransition').resolves({});
    sinon.stub(firstCommunication, 'finalizeCrowdSecTransition').resolves({});
    sinon.stub(centralCommunication, 'removeCrowdSecLapiMachine').resolves({});

    const response = await controller.transitionMachineCentralLapi(
      request({
        confirm: true,
        mode: CrowdSecInstallationMode.Machine,
        centralFirewallId: targetCentralFirewall.id,
        lapiUrl: 'http://192.0.2.20:8080',
        localRemediation: false,
      }),
    );

    expect(prepare.calledOnce).to.be.true;
    expect(
      saveMachineInstallationStub.calledOnce &&
        saveMachineInstallationStub.calledWithMatch({
          firewallId: firstNode.id,
          centralFirewallId: targetCentralFirewall.id,
          lapiUrl: 'http://192.0.2.20:8080',
        }),
    ).to.be.true;
    expect(response.toJSON().data).to.include({ completed: true });
  });

  it('should change the central LAPI address for Machine nodes', async () => {
    (controller as any)._cluster.firewalls = [firstNode];
    findByFirewallIdStub.callsFake(async (firewallId: number) =>
      firewallId === centralFirewall.id
        ? lapiInstallation(centralFirewall.id)
        : firewallId === firstNode.id
          ? machineInstallation(firstNode.id, 'cluster-master', false)
          : null,
    );
    sinon
      .stub(CrowdSecInstallationRepository.prototype, 'hasMachineDependentsExcept')
      .resolves(false);
    const prepare = sinon.stub(firstCommunication, 'prepareCrowdSecTransition').resolves({});
    sinon.stub(firstCommunication, 'activateCrowdSecTransition').resolves({});
    sinon.stub(firstCommunication, 'finalizeCrowdSecTransition').resolves({});

    const response = await controller.transitionMachineAddress(
      request({
        confirm: true,
        mode: CrowdSecInstallationMode.Machine,
        lapiUrl: 'http://192.0.2.10:8181',
      }),
    );

    expect(prepare.calledOnce).to.be.true;
    expect(configureCentralLapiStub.calledOnce).to.be.true;
    expect(
      saveMachineInstallationStub.calledOnce &&
        saveMachineInstallationStub.calledWithMatch({
          firewallId: firstNode.id,
          lapiUrl: 'http://192.0.2.10:8181',
        }),
    ).to.be.true;
    expect(response.toJSON().data).to.include({ completed: true });
  });

  it('should enable remediation for Machine nodes', async () => {
    (controller as any)._cluster.firewalls = [firstNode];
    findByFirewallIdStub.callsFake(async (firewallId: number) =>
      firewallId === centralFirewall.id
        ? lapiInstallation(centralFirewall.id)
        : firewallId === firstNode.id
          ? machineInstallation(firstNode.id, 'cluster-master', false)
          : null,
    );
    const prepare = sinon.stub(firstCommunication, 'prepareCrowdSecTransition').resolves({});
    sinon.stub(firstCommunication, 'activateCrowdSecTransition').resolves({});
    sinon.stub(firstCommunication, 'finalizeCrowdSecTransition').resolves({});

    const response = await controller.transitionRemediation(
      request({
        confirm: true,
        mode: CrowdSecInstallationMode.Machine,
        centralFirewallId: undefined,
        lapiUrl: undefined,
        localRemediation: true,
      }),
    );

    expect(prepare.calledOnce).to.be.true;
    expect(
      saveMachineInstallationStub.calledOnce &&
        saveMachineInstallationStub.calledWithMatch({
          firewallId: firstNode.id,
          localRemediation: true,
        }),
    ).to.be.true;
    expect(setCrowdSecCompatibilityStub.calledWith(firstNode, true)).to.be.true;
    expect(response.toJSON().data).to.include({ completed: true });
  });

  it('should change remediation only on the selected Machine in a mixed cluster', async () => {
    const slaveInstallation = machineInstallation(secondNode.id, 'cluster-slave', true);
    slaveInstallation.centralFirewallId = firstNode.id;
    slaveInstallation.lapiUrl = 'http://192.0.2.11:8080';
    findByFirewallIdStub.callsFake(async (firewallId: number) =>
      firewallId === firstNode.id
        ? lapiInstallation(firstNode.id)
        : firewallId === secondNode.id
          ? slaveInstallation
          : firewallId === centralFirewall.id
            ? lapiInstallation(centralFirewall.id)
            : null,
    );
    findCentralFirewallStub.callsFake(async ({ where }: { where: { id: number } }) =>
      where.id === firstNode.id ? firstNode : centralFirewall,
    );
    const getLapiNodes = sinon
      .stub(CrowdSecLapiSharedService.prototype, 'getLapiNodes')
      .resolves([{ firewall: firstNode, communication: firstCommunication }]);
    const firstPrepare = sinon.stub(firstCommunication, 'prepareCrowdSecTransition').resolves({});
    const secondPrepare = sinon.stub(secondCommunication, 'prepareCrowdSecTransition').resolves({});
    sinon.stub(secondCommunication, 'activateCrowdSecTransition').resolves({});
    sinon.stub(secondCommunication, 'finalizeCrowdSecTransition').resolves({});

    const response = await controller.transitionRemediation(
      request({
        confirm: true,
        mode: CrowdSecInstallationMode.Machine,
        centralFirewallId: undefined,
        lapiUrl: undefined,
        localRemediation: false,
        nodeIds: [secondNode.id],
      }),
    );

    expect(firstPrepare.called).to.be.false;
    expect(secondPrepare.calledOnce).to.be.true;
    expect(getLapiNodes.calledOnceWithExactly(firstNode)).to.be.true;
    expect(response.toJSON().data).to.include({ completed: true });
    expect((response.toJSON().data as any).nodes).to.have.length(1);
    expect((response.toJSON().data as any).nodes[0]).to.include({
      firewall_id: secondNode.id,
      status: 'completed',
    });
  });

  it('should validate cluster remediation without a central LAPI target', async () => {
    await expect(
      new Validator(
        {
          confirm: true,
          mode: CrowdSecInstallationMode.Machine,
          localRemediation: true,
        },
        CrowdSecClusterTransitionDto,
      ).validate(),
    ).to.be.fulfilled;
    await expect(
      new Validator(
        {
          confirm: true,
          mode: CrowdSecInstallationMode.Machine,
          localRemediation: true,
          centralFirewallId: 0,
        },
        CrowdSecClusterTransitionDto,
      ).validate(),
    ).to.be.rejectedWith(ValidationException);
  });

  it('should require a central LAPI target when transitioning a cluster to Machine mode', async () => {
    await expect(
      controller.transitionRole(
        request({
          confirm: true,
          mode: CrowdSecInstallationMode.Machine,
          centralFirewallId: undefined,
          lapiUrl: undefined,
        }),
      ),
    ).to.be.rejectedWith('Invalid CrowdSec cluster role transition target');
    expect(configureCentralLapiStub.called).to.be.false;
  });

  it('should reject selecting individual nodes for a uniform cluster remediation transition', async () => {
    await expect(
      controller.transitionRemediation(
        request({
          confirm: true,
          mode: CrowdSecInstallationMode.Machine,
          centralFirewallId: undefined,
          lapiUrl: undefined,
          localRemediation: true,
          nodeIds: [firstNode.id],
        }),
      ),
    ).to.be.rejectedWith(
      'CrowdSec node selection is only supported for mixed LAPI and Machine cluster topologies',
    );
  });

  it('should roll back activated nodes after a later cluster transition failure', async () => {
    findByFirewallIdStub.callsFake(async (firewallId: number) => {
      if (firewallId === centralFirewall.id) {
        return lapiInstallation(centralFirewall.id);
      }
      return firewallId === firstNode.id || firewallId === secondNode.id
        ? lapiInstallation(firewallId)
        : null;
    });
    sinon.stub(firstCommunication, 'prepareCrowdSecTransition').resolves({});
    sinon.stub(firstCommunication, 'activateCrowdSecTransition').resolves({});
    sinon.stub(firstCommunication, 'finalizeCrowdSecTransition').resolves({});
    sinon.stub(firstCommunication, 'recoverCrowdSecTransition').resolves({});
    sinon.stub(secondCommunication, 'prepareCrowdSecTransition').resolves({});
    sinon
      .stub(secondCommunication, 'activateCrowdSecTransition')
      .rejects(new Error('Activation failed'));
    sinon
      .stub(secondCommunication, 'recoverCrowdSecTransition')
      .rejects(new Error('Recovery failed'));
    const removeMachine = sinon
      .stub(centralCommunication, 'removeCrowdSecLapiMachine')
      .resolves({});

    const response = await controller.transitionRole(
      request({
        confirm: true,
        mode: CrowdSecInstallationMode.Machine,
      }),
    );

    expect(removeMachine.calledTwice).to.be.true;
    expect(response.toJSON().data).to.deep.equal({
      completed: false,
      nodes: [
        {
          firewall_id: firstNode.id,
          name: firstNode.name,
          machine_name: 'cluster-master',
          status: 'rolled_back',
        },
        {
          firewall_id: secondNode.id,
          name: secondNode.name,
          machine_name: 'cluster-slave',
          status: 'rollback_failed',
          error: 'CrowdSec node rollback failed and requires manual recovery',
        },
      ],
    });
  });

  it('should cancel untouched cluster nodes after a transition failure', async () => {
    findByFirewallIdStub.callsFake(async (firewallId: number) => {
      if (firewallId === centralFirewall.id) {
        return lapiInstallation(centralFirewall.id);
      }
      return firewallId === firstNode.id || firewallId === secondNode.id
        ? lapiInstallation(firewallId)
        : null;
    });
    sinon
      .stub(firstCommunication, 'prepareCrowdSecTransition')
      .rejects(new Error('Preparation failed'));
    const secondPrepare = sinon.stub(secondCommunication, 'prepareCrowdSecTransition');
    sinon.stub(centralCommunication, 'removeCrowdSecLapiMachine').resolves({});

    const response = await controller.transitionRole(
      request({
        confirm: true,
        mode: CrowdSecInstallationMode.Machine,
      }),
    );

    expect(secondPrepare.called).to.be.false;
    expect(response.toJSON().data).to.deep.equal({
      completed: false,
      nodes: [
        {
          firewall_id: firstNode.id,
          name: firstNode.name,
          machine_name: 'cluster-master',
          status: 'failed',
          error: 'Preparation failed',
        },
        {
          firewall_id: secondNode.id,
          name: secondNode.name,
          machine_name: 'cluster-slave',
          status: 'cancelled',
          error: 'CrowdSec cluster transition was cancelled after a previous node failed',
        },
      ],
    });
  });

  it('should restore every affected node after Machine credential replication fails', async () => {
    findByFirewallIdStub.callsFake(async (firewallId: number) => {
      if (firewallId === centralFirewall.id) {
        return lapiInstallation(centralFirewall.id);
      }
      return firewallId === firstNode.id || firewallId === secondNode.id
        ? lapiInstallation(firewallId)
        : null;
    });
    sinon.stub(firstCommunication, 'prepareCrowdSecTransition').resolves({});
    const activate = sinon.stub(firstCommunication, 'activateCrowdSecTransition');
    const recover = sinon.stub(firstCommunication, 'recoverCrowdSecTransition').resolves({});
    replicateMachineStub.rejects(new Error('Machine replication failed'));

    const response = await controller.transitionRole(
      request({ confirm: true, mode: CrowdSecInstallationMode.Machine }),
    );

    expect(activate.called).to.be.false;
    expect(recover.called).to.be.true;
    expect(
      restoreInstallationStub.calledWithMatch({
        firewallId: firstNode.id,
        mode: CrowdSecInstallationMode.Lapi,
      }),
    ).to.be.true;
    expect(response.toJSON().data).to.deep.equal({
      completed: false,
      nodes: [
        {
          firewall_id: firstNode.id,
          name: firstNode.name,
          machine_name: 'cluster-master',
          status: 'rolled_back',
          error:
            'Machine replication failed. The failing CrowdSec central LAPI node may require manual reconciliation.',
        },
        {
          firewall_id: secondNode.id,
          name: secondNode.name,
          machine_name: 'cluster-slave',
          status: 'cancelled',
          error: 'CrowdSec cluster transition was cancelled after a previous node failed',
        },
      ],
    });
  });

  it('should restore the initial state when Machine persistence fails after activation', async () => {
    (controller as any)._cluster.firewalls = [firstNode];
    findByFirewallIdStub.callsFake(async (firewallId: number) =>
      firewallId === centralFirewall.id || firewallId === firstNode.id
        ? lapiInstallation(firewallId)
        : null,
    );
    sinon.stub(firstCommunication, 'prepareCrowdSecTransition').resolves({});
    sinon.stub(firstCommunication, 'activateCrowdSecTransition').resolves({});
    sinon.stub(firstCommunication, 'recoverCrowdSecTransition').resolves({});
    saveMachineInstallationStub.rejects(new Error('Persistence failed'));
    const removeMachine = sinon
      .stub(centralCommunication, 'removeCrowdSecLapiMachine')
      .resolves({});

    const response = await controller.transitionRole(
      request({ confirm: true, mode: CrowdSecInstallationMode.Machine }),
    );

    expect(removeMachine.calledOnceWithExactly('cluster-master')).to.be.true;
    expect(
      restoreInstallationStub.calledWithMatch({
        firewallId: firstNode.id,
        mode: CrowdSecInstallationMode.Lapi,
      }),
    ).to.be.true;
    expect(response.toJSON().data).to.deep.equal({
      completed: false,
      nodes: [
        {
          firewall_id: firstNode.id,
          name: firstNode.name,
          machine_name: 'cluster-master',
          status: 'rolled_back',
          error: 'Persistence failed',
        },
      ],
    });
  });

  it('should report finalization failures without rolling back completed nodes', async () => {
    (controller as any)._cluster.firewalls = [firstNode];
    findByFirewallIdStub.callsFake(async (firewallId: number) =>
      firewallId === centralFirewall.id || firewallId === firstNode.id
        ? lapiInstallation(firewallId)
        : null,
    );
    sinon.stub(firstCommunication, 'prepareCrowdSecTransition').resolves({});
    sinon.stub(firstCommunication, 'activateCrowdSecTransition').resolves({});
    sinon
      .stub(firstCommunication, 'finalizeCrowdSecTransition')
      .rejects(new Error('Finalization failed'));
    const recover = sinon.stub(firstCommunication, 'recoverCrowdSecTransition');

    const response = await controller.transitionRole(
      request({ confirm: true, mode: CrowdSecInstallationMode.Machine }),
    );

    expect(recover.called).to.be.false;
    expect(restoreInstallationStub.called).to.be.false;
    expect(response.toJSON().data).to.deep.equal({
      completed: true,
      finalization_incomplete: true,
      nodes: [
        {
          firewall_id: firstNode.id,
          name: firstNode.name,
          machine_name: 'cluster-master',
          status: 'finalization_failed',
          error: 'Finalization failed',
        },
      ],
    });
  });

  it('should remove central Bouncer replicas when a cluster transition fails', async () => {
    (controller as any)._cluster.firewalls = [firstNode];
    findByFirewallIdStub.callsFake(async (firewallId: number) =>
      firewallId === centralFirewall.id || firewallId === firstNode.id
        ? lapiInstallation(firewallId)
        : null,
    );
    sinon.stub(firstCommunication, 'prepareCrowdSecTransition').resolves({});
    sinon
      .stub(firstCommunication, 'activateCrowdSecTransition')
      .rejects(new Error('Activation failed'));
    sinon.stub(firstCommunication, 'recoverCrowdSecTransition').resolves({});
    const removeMachine = sinon
      .stub(centralCommunication, 'removeCrowdSecLapiMachine')
      .resolves({});
    const removeBouncer = sinon.stub(centralCommunication, 'removeCrowdSecBouncer').resolves({});

    const response = await controller.transitionRole(
      request({
        confirm: true,
        mode: CrowdSecInstallationMode.Machine,
        localRemediation: true,
      }),
    );

    expect(removeMachine.calledOnceWithExactly('cluster-master')).to.be.true;
    expect(removeBouncer.calledOnceWithExactly('cluster-master')).to.be.true;
    expect(response.toJSON().data).to.deep.equal({
      completed: false,
      nodes: [
        {
          firewall_id: firstNode.id,
          name: firstNode.name,
          machine_name: 'cluster-master',
          status: 'rolled_back',
          error: 'Activation failed',
        },
      ],
    });
  });

  it('should coordinate collection installation across every cluster node', async () => {
    sinon.stub(firstCommunication, 'getCrowdSecCollections').resolves({ collections: [] });
    sinon.stub(secondCommunication, 'getCrowdSecCollections').resolves({ collections: [] });
    const firstInstall = sinon.stub(firstCommunication, 'installCrowdSecCollection').resolves({});
    const secondInstall = sinon.stub(secondCommunication, 'installCrowdSecCollection').resolves({});

    const response = await controller.installCollection(request({ name: 'crowdsecurity/nginx' }));

    expect(firstInstall.calledOnceWithExactly('crowdsecurity/nginx')).to.be.true;
    expect(secondInstall.calledOnceWithExactly('crowdsecurity/nginx')).to.be.true;
    expect(response.toJSON().data).to.deep.equal({
      completed: true,
      operation: 'install',
      nodes: [
        { firewall_id: firstNode.id, name: firstNode.name, status: 'completed' },
        { firewall_id: secondNode.id, name: secondNode.name, status: 'completed' },
      ],
    });
  });

  it('should roll back completed collection installations after a later node fails', async () => {
    sinon.stub(firstCommunication, 'getCrowdSecCollections').resolves({ collections: [] });
    sinon.stub(secondCommunication, 'getCrowdSecCollections').resolves({ collections: [] });
    sinon.stub(firstCommunication, 'installCrowdSecCollection').resolves({});
    sinon
      .stub(secondCommunication, 'installCrowdSecCollection')
      .rejects(new Error('Collection installation failed'));
    const rollback = sinon.stub(firstCommunication, 'removeCrowdSecCollection').resolves({});

    const response = await controller.installCollection(request({ name: 'crowdsecurity/nginx' }));

    expect(rollback.calledOnceWithExactly('crowdsecurity/nginx')).to.be.true;
    expect(response.toJSON().data).to.deep.equal({
      completed: false,
      operation: 'install',
      rollback_completed: true,
      nodes: [
        { firewall_id: firstNode.id, name: firstNode.name, status: 'rolled_back' },
        {
          firewall_id: secondNode.id,
          name: secondNode.name,
          status: 'failed',
          error: 'Collection installation failed',
        },
      ],
    });
  });

  it('should report manual reconciliation when a cluster collection update fails', async () => {
    sinon.stub(firstCommunication, 'getCrowdSecCollections').resolves({ collections: [] });
    sinon.stub(secondCommunication, 'getCrowdSecCollections').resolves({ collections: [] });
    sinon.stub(firstCommunication, 'updateCrowdSecCollections').resolves({});
    sinon
      .stub(secondCommunication, 'updateCrowdSecCollections')
      .rejects(new Error('Collection update failed'));

    const response = await controller.updateCollections(request());

    expect(response.toJSON().data).to.deep.equal({
      completed: false,
      operation: 'update',
      manual_reconciliation_required: true,
      nodes: [
        { firewall_id: firstNode.id, name: firstNode.name, status: 'completed' },
        {
          firewall_id: secondNode.id,
          name: secondNode.name,
          status: 'failed',
          error: 'Collection update failed',
        },
      ],
    });
  });

  it('should access an acquisition only through the selected authorized cluster node', async () => {
    const viewPolicyStub = sinon.stub(CrowdSecPolicy, 'view').resolves(Authorization.grant());
    sinon.stub(secondCommunication, 'getCrowdSecCollections').resolves({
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
      .stub(secondCommunication, 'getCrowdSecCollectionAcquisition')
      .resolves(acquisition);

    const response = await controller.collectionAcquisition({
      session: { user: null },
      query: { name: 'crowdsecurity/nginx', node_id: String(secondNode.id) },
    } as unknown as Request);

    expect(viewPolicyStub.calledOnceWithExactly(secondNode, null)).to.be.true;
    expect(acquisitionStub.calledOnceWithExactly('crowdsecurity/nginx')).to.be.true;
    expect(response.toJSON()).to.include({ status: 200, data: acquisition });
  });

  it('should authorize cluster role transitions before contacting agents', async () => {
    managePolicyStub.resolves(Authorization.revoke());

    await expect(
      controller.transitionRole(request({ confirm: true, mode: CrowdSecInstallationMode.Machine })),
    ).to.be.rejected;
    expect(configureCentralLapiStub.called).to.equal(false);
  });

  it('should reject unauthorized cluster Machine installation before contacting agents', async () => {
    managePolicyStub.resolves(Authorization.revoke());

    await expect(controller.installMachine(request())).to.be.rejected;
    expect(configureCentralLapiStub.called).to.equal(false);
  });

  it('should return blocking statistics for the selected cluster node', async () => {
    const viewPolicyStub = sinon.stub(CrowdSecPolicy, 'view').resolves(Authorization.grant());
    const history = sinon.stub().resolves({
      total: 1,
      page: 1,
      limit: 1000,
      samples: [],
    });
    sinon.stub(CrowdSecBlockingStatisticsSharedService, 'statisticsService').resolves({
      history,
    } as never);

    const response = await controller.blockingStatistics({
      session: { user: null },
      query: { node_id: String(secondNode.id) },
    } as unknown as Request);

    expect(viewPolicyStub.calledOnceWithExactly(secondNode, null)).to.be.true;
    expect(
      history.calledOnceWithExactly(
        secondNode.id,
        { startsAt: undefined, endsAt: undefined },
        { page: 1, limit: 1000 },
      ),
    ).to.be.true;
    expect(response.toJSON().data).to.deep.equal({
      samples: [],
      pagination: { page: 1, limit: 1000, total: 1, pages: 1 },
    });
  });
});

function lapiInstallation(firewallId: number): CrowdSecInstallation {
  return Object.assign(new CrowdSecInstallation(), {
    firewallId,
    mode: CrowdSecInstallationMode.Lapi,
    localRemediation: true,
  });
}

function machineInstallation(
  firewallId: number,
  machineName: string,
  localRemediation: boolean,
): CrowdSecInstallation {
  return Object.assign(new CrowdSecInstallation(), {
    firewallId,
    mode: CrowdSecInstallationMode.Machine,
    centralFirewallId: 10,
    lapiUrl: 'http://192.0.2.10:8080',
    machineName,
    localRemediation,
    machineConnectivityPending: false,
  });
}

function firewall(id: number, name: string, clusterId: number | null): Firewall {
  return Object.assign(new Firewall(), {
    id,
    name,
    fwCloudId: 1,
    clusterId,
    install_communication: FirewallInstallCommunication.Agent,
    install_protocol: FirewallInstallProtocol.HTTPS,
  });
}

function communication(protocol: 'http' | 'https', host: string): AgentCommunication {
  return new AgentCommunication({ protocol, host, port: 33033, apikey: 'api-key' });
}

function request(body: Record<string, unknown> = {}): Request {
  return {
    body: {
      centralFirewallId: 10,
      lapiUrl: 'http://192.0.2.10:8080',
      localRemediation: false,
      ...body,
    },
    session: { user: null },
  } as unknown as Request;
}
