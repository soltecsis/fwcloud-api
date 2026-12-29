import sinon from 'sinon';
import { expect } from '../../../mocha/global-setup';
import db from '../../../../src/database/database-manager';
import { ClusterController } from '../../../../src/controllers/clusters/cluster.controller';
import { AgentCommunication } from '../../../../src/communications/agent.communication';
import { Cluster } from '../../../../src/models/firewall/Cluster';
import { Firewall, FirewallInstallCommunication } from '../../../../src/models/firewall/Firewall';
import { CrowdSecInstallationRepository } from '../../../../src/models/system/crowdsec/crowdsec.repository';
import { FirewallPolicy } from '../../../../src/policies/firewall.policy';

const firewallUtils = require('../../../../src/utils/utils');

describe('Cluster policy installation controller', () => {
  afterEach(() => sinon.restore());

  for (const localRemediation of [true, false]) {
    it(`installs the policy with local remediation ${localRemediation ? 'enabled' : 'disabled'}`, async () => {
      const communication = Object.create(AgentCommunication.prototype) as AgentCommunication;
      const install = sinon.stub(communication, 'installCoordinatedFirewallPolicy').resolves(null);
      const activate = sinon.stub(communication, 'enableAndRestartCrowdSecBouncer').resolves();
      const firewall = {
        id: 21,
        fwCloudId: 7,
        fwmaster: 1,
        install_communication: FirewallInstallCommunication.Agent,
        install_apikey: 'encrypted',
        getCommunication: sinon.stub().resolves(communication),
        getPolicyFilePath: () => '/policy/fwcloud.sh',
      };
      const manager = {
        getRepository: (entity: unknown) =>
          entity === Cluster
            ? { findOneOrFail: sinon.stub().resolves({ id: 3 }) }
            : { find: sinon.stub().resolves([firewall]) },
      };
      sinon.stub(db, 'getSource').returns({ manager } as any);
      sinon.stub(firewallUtils, 'decrypt').returns('key');
      sinon.stub(FirewallPolicy, 'install').resolves({ authorize: sinon.stub() } as any);
      sinon.stub(Firewall, 'updateFirewallStatus').resolves();
      sinon.stub(Firewall, 'updateFirewallInstallDate').resolves();
      const backend = sinon
        .stub(Firewall, 'getCrowdSecFirewallBouncerBackend')
        .resolves('nftables');
      sinon.stub(CrowdSecInstallationRepository.prototype, 'findByFirewallId').resolves({
        localRemediation,
        bouncerConfiguredBackend: 'nftables',
      } as any);
      sinon.stub(CrowdSecInstallationRepository.prototype, 'setBouncerSetup').resolves({} as any);
      const request = {
        params: { fwcloud: '7', cluster: '3' },
        body: { nodes: [{ firewallId: 21 }] },
        query: {},
        session: { user: { id: 1 } },
      } as any;
      const controller = new ClusterController(null as any);

      // The application router passes only the request to controller handlers.
      const response = await (controller.installClusterPolicy as any)(request);

      expect((response as any)._payload.success).to.be.true;
      expect(install.calledOnce).to.be.true;
      expect(install.firstCall.args[0]).to.equal('/policy/fwcloud.sh');
      expect(install.firstCall.args[3]).to.equal(localRemediation);
      if (localRemediation) {
        expect(backend.calledOnceWithExactly(7, 21)).to.be.true;
        expect(activate.calledOnce).to.be.true;
      } else {
        expect(backend.notCalled).to.be.true;
        expect(activate.notCalled).to.be.true;
      }
    });
  }
});
