import sinon from 'sinon';
import { expect } from '../../../mocha/global-setup';
import db from '../../../../src/database/database-manager';
import { FirewallController } from '../../../../src/controllers/firewalls/firewall.controller';
import { FirewallPolicy } from '../../../../src/policies/firewall.policy';
import { HttpException } from '../../../../src/fonaments/exceptions/http/http-exception';

describe('Current policy comparison', () => {
  const request = {
    params: { fwcloud: '7', firewall: '21' },
    body: {},
    session: { user: { id: 1 } },
  } as any;
  let controller: FirewallController;
  let compare: sinon.SinonStub;
  let authorize: sinon.SinonStub;

  beforeEach(() => {
    controller = new FirewallController(null as any);
    compare = sinon.stub();
    authorize = sinon.stub();
    sinon.stub(FirewallPolicy, 'history').resolves({ authorize } as any);
    sinon.stub(controller as any, 'getPolicyScriptCommunication').resolves({
      compareCurrentFirewallPolicy: compare,
    });
  });

  afterEach(() => sinon.restore());

  it('rejects history requests with missing connection parameters before contacting the firewall', async () => {
    const firewall = {
      id: 21,
      fwCloudId: 7,
      install_communication: 'agent',
      install_ipobj: 1,
      install_port: 33033,
      install_protocol: 'https',
      install_apikey: 'encrypted',
    };
    const getFirewall = sinon.stub(controller as any, 'getPolicyScriptFirewall');
    for (const field of ['install_ipobj', 'install_port', 'install_protocol', 'install_apikey']) {
      getFirewall.resolves({ ...firewall, [field]: null });
      await expect(controller.getPolicyScriptHistory(request, 7, 21)).to.be.rejectedWith(
        HttpException,
        'Firewall connection parameters are incomplete',
      );
    }
    expect((controller as any).getPolicyScriptCommunication.notCalled).to.be.true;
  });

  it('uses the selected firewall compilation and preserves the comparison result', async () => {
    const firewall = {
      id: 21,
      fwCloudId: 7,
      clusterId: null,
      getPolicyFilePath: () => '/policy/21',
    };
    sinon.stub(controller as any, 'getPolicyScriptFirewall').resolves(firewall);
    const result = { status: 'compared', diff: 'difference', cleanupError: 'cleanup failed' };
    compare.resolves(result);

    const response = await controller.compareCurrentPolicyScript(request, {}, 7, 21);
    expect((response as any)._payload).to.deep.equal(result);
    expect(compare.firstCall.args[0]).to.equal('/policy/21');
    expect(authorize.calledOnce).to.be.true;
  });

  it('preserves both the primary failure and cleanup failure', async () => {
    sinon.stub(controller as any, 'getPolicyScriptFirewall').resolves({
      id: 21,
      fwCloudId: 7,
      clusterId: null,
      getPolicyFilePath: () => '/policy/21',
    });
    const result = { status: 'failed', error: 'comparison failed', cleanupError: 'cleanup failed' };
    compare.resolves(result);
    const response = await controller.compareCurrentPolicyScript(request, {}, 7, 21);
    expect((response as any)._payload).to.deep.equal(result);
  });

  it('checks authorization before contacting the firewall', async () => {
    sinon.stub(controller as any, 'getPolicyScriptFirewall').resolves({ id: 21, fwCloudId: 7 });
    authorize.throws(new Error('not authorized'));
    await expect(controller.compareCurrentPolicyScript(request, {}, 7, 21)).to.be.rejectedWith(
      'not authorized',
    );
    expect(compare.notCalled).to.be.true;
  });

  it('uses the master compilation while comparing the selected cluster node', async () => {
    const node = { id: 21, fwCloudId: 7, clusterId: 3 };
    const master = { id: 20, fwCloudId: 7, clusterId: 3, getPolicyFilePath: () => '/policy/20' };
    sinon.stub(controller as any, 'getPolicyScriptFirewall').resolves(node);
    const find = sinon.stub().resolves([master]);
    sinon.stub(db, 'getSource').returns({ manager: { getRepository: () => ({ find }) } } as any);
    compare.resolves({ status: 'installed_script_missing' });

    const response = await controller.compareCurrentPolicyScript(request, {}, 7, 21);
    expect((response as any)._payload).to.deep.equal({ status: 'installed_script_missing' });
    expect(find.firstCall.args[0]).to.deep.equal({
      where: { fwCloudId: 7, clusterId: 3, fwmaster: 1 },
    });
    expect(compare.firstCall.args[0]).to.equal('/policy/20');
    expect((controller as any).getPolicyScriptCommunication.firstCall.args[0]).to.equal(node);
    expect(authorize.calledTwice).to.be.true;
  });

  it('rejects clusters without exactly one master before contacting the firewall', async () => {
    sinon
      .stub(controller as any, 'getPolicyScriptFirewall')
      .resolves({ id: 21, fwCloudId: 7, clusterId: 3 });
    sinon
      .stub(db, 'getSource')
      .returns({ manager: { getRepository: () => ({ find: sinon.stub().resolves([]) }) } } as any);
    await expect(controller.compareCurrentPolicyScript(request, {}, 7, 21)).to.be.rejectedWith(
      HttpException,
      'Cluster must have one master node',
    );
    expect(compare.notCalled).to.be.true;
  });
});
