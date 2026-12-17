import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import sinon from 'sinon';
import type { DataSource } from 'typeorm';
import { HttpException } from '../../../../src/fonaments/exceptions/http/http-exception';
import { FirewallInstallCommunication } from '../../../../src/models/firewall/Firewall';
import { IPSec } from '../../../../src/models/vpn/ipsec/IPSec';
import { OpenVPN } from '../../../../src/models/vpn/openvpn/OpenVPN';
import { VPNClientBlockService } from '../../../../src/models/vpn/vpn-client-block';
import { WireGuard } from '../../../../src/models/vpn/wireguard/WireGuard';
import { PgpHelper } from '../../../../src/utils/pgp';

type Protocol = 'openvpn' | 'wireguard' | 'ipsec';
const context = { sessionId: 'session', operationId: 'operation' };
const progress = new EventEmitter();

function node(id: number, clusterId: number | null) {
  const upload = sinon.stub().resolves();
  const reload = sinon.stub().resolves();
  const checkReload = sinon.stub().resolves();
  const sshReload = sinon.stub().resolves();
  return {
    id,
    name: `Firewall ${id}`,
    clusterId,
    install_communication: FirewallInstallCommunication.Agent,
    upload,
    reload,
    checkReload,
    sshReload,
    getCommunication: sinon.stub().resolves({
      installOpenVPNClientConfigs: upload,
      installWireGuardServerConfigs: upload,
      installIPSecServerConfigs: upload,
      checkVPNReloadSupport: checkReload,
      reloadVPNService: reload,
      systemctlManagement: sshReload,
    }),
  };
}

function setup(protocol: Protocol, blocked = true, cluster = false) {
  const first = node(2, cluster ? 1 : null);
  const second = node(3, 1);
  const findTargets = sinon.stub().resolves([first, second]);
  const findClient = sinon
    .stub()
    .resolves([
      { firewall: 2, serverId: 10, cn: 'Office', directory: '/etc/vpn', filename: 'vpn.conf' },
    ]);
  const query = sinon.stub().resolves([]);
  query.withArgs(sinon.match(/^SELECT id/)).resolves([{ id: 11 }]);
  query.withArgs(sinon.match(/^SELECT COUNT/)).resolves([{ existing: 0, nextOrder: 3 }]);
  const source = {
    query: findClient,
    manager: { getRepository: () => ({ findOneBy: async () => first, findBy: findTargets }) },
    transaction: (callback) => callback({ query }),
  } as unknown as DataSource;
  const request = { fwcloud: 1, client: 11, firewall: first.id, protocol, blocked };
  sinon.stub(OpenVPN, 'getOptData').resolves({ arg: '/etc/openvpn/ccd' });
  const openvpn = sinon.stub(OpenVPN, 'dumpCfg').resolves({ ccd: 'candidate' });
  const wireguard = sinon.stub(WireGuard, 'dumpCfg').resolves({ cfg: 'candidate' });
  const ipsec = sinon.stub(IPSec, 'dumpCfg').resolves({ cfg: 'candidate' });

  const writes = () =>
    query.getCalls().filter(({ args: [sql] }) => /^(INSERT|DELETE|UPDATE)/.test(sql));
  const service = new VPNClientBlockService();
  return {
    first,
    second,
    findClient,
    findTargets,
    query,
    request,
    writes,
    openvpn,
    wireguard,
    ipsec,
    apply: (target = first.id, session = context, changes = {}) =>
      service.apply(source, { ...request, firewall: target, ...changes }, session, progress),
  };
}

const hasStatus = (status: number) => (error: unknown) =>
  error instanceof HttpException && error.status === status;

describe('VPN blocking from the communication dialog', () => {
  afterEach(() => sinon.restore());

  for (const protocol of ['openvpn', 'wireguard', 'ipsec'] as const) {
    for (const blocked of [true, false]) {
      it(`${protocol}: ${blocked ? 'blocks' : 'unblocks'} only after applying the configuration`, async () => {
        const test = setup(protocol, blocked);
        test.first.upload.callsFake(async () => assert.equal(test.writes().length, 0));
        test.first.reload.callsFake(async () => assert.equal(test.writes().length, 0));
        assert.equal(await test.apply(), true);

        sinon.assert.calledOnceWithExactly(
          test.first.upload,
          protocol === 'openvpn' ? '/etc/openvpn/ccd' : '/etc/vpn',
          [{ name: protocol === 'openvpn' ? 'Office' : 'vpn.conf', content: 'candidate' }],
          progress,
        );
        if (protocol === 'openvpn') {
          sinon.assert.calledOnceWithExactly(test.openvpn, sinon.match.object, 1, 11, blocked);
          sinon.assert.notCalled(test.first.reload);
        } else {
          sinon.assert.calledOnceWithExactly(test[protocol], sinon.match.object, 10, {
            clientId: 11,
            blocked,
          });
          sinon.assert.callOrder(test.first.checkReload, test.first.upload, test.first.reload);
          sinon.assert.calledOnceWithExactly(
            test.first.reload,
            protocol === 'wireguard' ? 'wg-quick@vpn' : 'strongswan-starter',
          );
        }
        const [[sql, params], [statusSql]] = test.writes().map(({ args }) => args);
        assert.match(sql, blocked ? /^INSERT/ : /^DELETE/);
        assert.deepEqual(params.slice(0, 2), [
          11,
          protocol === 'openvpn' ? 'disable' : '<<disable>>',
        ]);
        assert.match(statusSql, /installed_at = NOW\(\)/);
      });

      it(`${protocol}: preserves the saved state if the agent is unavailable (${blocked ? 'block' : 'unblock'})`, async () => {
        const test = setup(protocol, blocked);
        test.first.upload.rejects(new HttpException('ECONNREFUSED: Port is not valid', 400));
        await assert.rejects(test.apply(), hasStatus(502));
        assert.deepEqual(test.writes(), []);
      });
    }
  }

  it('saves once after every required node confirms, including after a retry', async () => {
    const test = setup('wireguard', true, true);
    test.wireguard.onFirstCall().resolves({ cfg: '# Generated: first\ncandidate' });
    test.second.reload.onFirstCall().rejects(new Error('Reload failed'));
    assert.equal(await test.apply(), false);
    assert.equal(await test.apply(), false);
    await assert.rejects(test.apply(test.second.id), hasStatus(409));
    assert.deepEqual(test.writes(), []);
    assert.equal(await test.apply(test.second.id), true);
    assert.equal(await test.apply(test.second.id), true);
    assert.equal(test.writes().length, 2);
    sinon.assert.calledOnce(test.first.upload);
    sinon.assert.calledTwice(test.second.upload);
  });

  it('does not count another session or operation towards a cluster confirmation', async () => {
    const test = setup('openvpn', false, true);
    assert.equal(await test.apply(), false);
    assert.equal(await test.apply(test.second.id, { ...context, sessionId: 'other' }), false);
    assert.deepEqual(test.writes(), []);
  });

  it('does not continue if a shared configuration changes between nodes', async () => {
    const test = setup('ipsec', false, true);
    assert.equal(await test.apply(), false);
    test.ipsec.resolves({ cfg: 'changed configuration' });
    await assert.rejects(test.apply(test.second.id), hasStatus(409));
    sinon.assert.notCalled(test.second.upload);
    assert.deepEqual(test.writes(), []);
  });

  it('rejects an unrelated target before connecting', async () => {
    const test = setup('openvpn');
    await assert.rejects(test.apply(3), hasStatus(400));
    sinon.assert.notCalled(test.first.getCommunication);
    assert.deepEqual(test.writes(), []);
  });

  it('does not upload if the agent cannot confirm reloads', async () => {
    const test = setup('ipsec');
    test.first.checkReload.rejects(new HttpException('Unsupported', 501));
    await assert.rejects(test.apply(), hasStatus(501));
    sinon.assert.notCalled(test.first.upload);
    assert.deepEqual(test.writes(), []);
  });

  it('uses the credentials entered in the dialog for SSH and waits for SSH reload', async () => {
    const test = setup('ipsec');
    test.first.install_communication = FirewallInstallCommunication.SSH;
    const decrypt = sinon.stub(PgpHelper.prototype, 'decrypt');
    decrypt.withArgs('encrypted-user').resolves('entered-user');
    decrypt.withArgs('encrypted-pass').resolves('entered-pass');
    assert.equal(
      await test.apply(2, context, { sshuser: 'encrypted-user', sshpass: 'encrypted-pass' }),
      true,
    );
    sinon.assert.calledOnceWithExactly(test.first.getCommunication, {
      sshuser: 'entered-user',
      sshpassword: 'entered-pass',
    });
    sinon.assert.notCalled(test.first.checkReload);
    sinon.assert.callOrder(test.first.upload, test.first.sshReload);
    sinon.assert.calledOnceWithExactly(test.first.sshReload, 'reload', 'strongswan-starter');
  });

  it('reports an unconfirmed outcome if upload times out', async () => {
    const test = setup('openvpn');
    test.first.upload.rejects(new HttpException('ECONNABORTED: Timeout', 400));
    await assert.rejects(test.apply(), hasStatus(409));
    assert.deepEqual(test.writes(), []);
  });

  it('reports an unconfirmed outcome if the database fails after deployment', async () => {
    const test = setup('wireguard', false);
    test.query.withArgs(sinon.match(/^DELETE/)).rejects(new Error('Database unavailable'));
    await assert.rejects(test.apply(), hasStatus(409));
    sinon.assert.calledOnce(test.first.reload);
  });
});
