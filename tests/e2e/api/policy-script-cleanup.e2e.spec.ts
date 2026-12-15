import request = require('supertest');
import sinon from 'sinon';
import { Application } from '../../../src/Application';
import { _URL } from '../../../src/fonaments/http/router/router.service';
import { Cluster } from '../../../src/models/firewall/Cluster';
import { Firewall, FirewallInstallCommunication } from '../../../src/models/firewall/Firewall';
import { PolicyScriptRetentionService } from '../../../src/models/firewall/policy-script-retention.service';
import { FwCloud } from '../../../src/models/fwcloud/FwCloud';
import { PgpHelper } from '../../../src/utils/pgp';
import { describeName, expect, testSuite } from '../../mocha/global-setup';
import { attachSession, createUser, generateSession } from '../../utils/utils';

const firewallUtils = require('../../../src/utils/utils');

describe(describeName('Policy script cleanup routes'), () => {
  let app: Application;
  let session: string;
  let cloud: FwCloud;
  let cluster: Cluster;
  let sshNode: Firewall;
  let agentNode: Firewall;
  let cleanup: sinon.SinonStub;

  beforeEach(async () => {
    app = testSuite.app;
    const user = await createUser({ role: 1 });
    session = generateSession(user);
    cloud = await FwCloud.create({ name: 'Cleanup test cloud' }).save();
    user.fwClouds = [cloud];
    await user.save();
    cluster = await Cluster.create({ name: 'Cleanup test cluster', fwCloudId: cloud.id }).save();
    sshNode = await Firewall.create({
      name: 'SSH node',
      fwCloudId: cloud.id,
      clusterId: cluster.id,
      install_communication: FirewallInstallCommunication.SSH,
      install_apikey: null,
      install_user: '',
      install_pass: '',
    }).save();
    agentNode = await Firewall.create({
      name: 'Agent node',
      fwCloudId: cloud.id,
      clusterId: cluster.id,
      install_communication: FirewallInstallCommunication.Agent,
      install_apikey: 'encrypted-key',
      install_user: '',
      install_pass: '',
    }).save();
    sinon.stub(PgpHelper.prototype, 'decrypt').callsFake(async (value) => value);
    sinon.stub(firewallUtils, 'decrypt').returns('agent-key');
    cleanup = sinon.stub().resolves(2);
    sinon
      .stub(Firewall.prototype, 'getCommunication')
      .callsFake(async () => ({ cleanupFirewallPolicyScripts: cleanup }) as any);
    const service = await app.getService<PolicyScriptRetentionService>(
      PolicyScriptRetentionService.name,
    );
    sinon.stub(service, 'getConfig').resolves({ value: 1, unit: 'years' });
  });

  afterEach(() => sinon.restore());

  it('cleans a firewall', async () => {
    const url = _URL().getURL('fwclouds.firewalls.policyScripts.cleanup', {
      fwcloud: cloud.id,
      firewall: sshNode.id,
    });
    const response = await request(app.express)
      .post(url)
      .set('Cookie', [attachSession(session)])
      .send({ sshuser: 'user', sshpass: 'password' })
      .expect(200);
    expect(response.body.data).to.deep.equal({
      firewallId: sshNode.id,
      status: 'completed',
      deleted_count: 2,
    });
    expect(cleanup.calledOnce).to.equal(true);
  });

  it('rejects retention parameters without starting cleanup', async () => {
    const url = _URL().getURL('fwclouds.firewalls.policyScripts.cleanup', {
      fwcloud: cloud.id,
      firewall: sshNode.id,
    });
    await request(app.express)
      .post(url)
      .set('Cookie', [attachSession(session)])
      .send({ sshuser: 'user', sshpass: 'password', cutoff: '2025-01-01' })
      .expect(422);
    expect(cleanup.notCalled).to.equal(true);
  });

  it('cleans every cluster node with its configured transport', async () => {
    const url = _URL().getURL('fwclouds.clusters.policyScripts.cleanup', {
      fwcloud: cloud.id,
      cluster: cluster.id,
    });
    cleanup.onSecondCall().resolves(0);
    const response = await request(app.express)
      .post(url)
      .set('Cookie', [attachSession(session)])
      .send({
        nodes: [
          { firewallId: sshNode.id, sshuser: 'user', sshpass: 'password' },
          { firewallId: agentNode.id },
        ],
      })
      .expect(200);
    expect(response.body.data.nodes).to.deep.equal([
      { firewallId: sshNode.id, status: 'completed', deleted_count: 2 },
      { firewallId: agentNode.id, status: 'completed', deleted_count: 0 },
    ]);
    expect(cleanup.calledTwice).to.equal(true);
  });

  it('rejects incomplete node lists and anonymous requests before cleanup', async () => {
    const url = _URL().getURL('fwclouds.clusters.policyScripts.cleanup', {
      fwcloud: cloud.id,
      cluster: cluster.id,
    });
    await request(app.express).post(url).send({ nodes: [] }).expect(401);
    await request(app.express)
      .post(url)
      .set('Cookie', [attachSession(session)])
      .send({ nodes: [{ firewallId: sshNode.id, sshuser: 'user', sshpass: 'password' }] })
      .expect(400);
    expect(cleanup.called).to.equal(false);
  });

  it('rejects requests from a user without access to the FWCloud', async () => {
    const outsider = await createUser({ role: 0 });
    const outsiderSession = generateSession(outsider);
    const url = _URL().getURL('fwclouds.firewalls.policyScripts.cleanup', {
      fwcloud: cloud.id,
      firewall: sshNode.id,
    });
    const response = await request(app.express)
      .post(url)
      .set('Cookie', [attachSession(outsiderSession)])
      .send({ sshuser: 'user', sshpass: 'password' });
    expect([401, 403]).to.include(response.status);
    expect(cleanup.called).to.equal(false);
  });
});
