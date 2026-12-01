import assert from 'node:assert/strict';
import sinon from 'sinon';
import { Request } from 'express';
import db from '../../../../src/database/database-manager';
import { VPNClientsController } from '../../../../src/controllers/firewalls/vpn-clients.controller';
import { ResponseBuilder } from '../../../../src/fonaments/http/response-builder';

describe('VPN client list and download', () => {
  afterEach(() => sinon.restore());

  function setup(
    role: number,
    fwClouds: { id: number }[],
    clients: { id: number; cn: string; address: string | null }[] = [],
  ) {
    const query = sinon.stub();
    query.withArgs(sinon.match('VPN.id = ?')).resolves([{ id: 10, name: 'server' }]);
    query.withArgs(sinon.match('SELECT VPN.id, CRT.cn')).resolves(clients);
    sinon.stub(db, 'getSource').returns({
      query,
      manager: {
        getRepository: () => ({ findOneOrFail: async () => ({ role, fwClouds }) }),
      },
    } as any);
    const response = {
      status: sinon.stub().returnsThis(),
      body: sinon.stub().returnsThis(),
      downloadContent: sinon.stub().returnsThis(),
    };
    sinon.stub(ResponseBuilder, 'buildResponse').returns(response as any);
    return { query, response, controller: new VPNClientsController(null) };
  }

  function request(protocol = 'openvpn', server = '10'): Request {
    return {
      params: { fwcloud: '1', firewall: '2', [protocol]: server },
      session: { user: { id: 5 } },
    } as unknown as Request;
  }

  it('denies users outside the FWCloud before reading VPN data', async () => {
    const { controller, query } = setup(0, [{ id: 99 }]);
    await assert.rejects(controller.index(request()), (error: any) => error.status === 401);
    await assert.rejects(controller.download(request()), (error: any) => error.status === 401);
    sinon.assert.notCalled(query);
  });

  for (const protocol of ['openvpn', 'wireguard', 'ipsec']) {
    it(`${protocol}: allows members to view and download an empty list`, async () => {
      const { controller, response } = setup(0, [{ id: 1 }]);
      await controller.index(request(protocol));
      sinon.assert.calledWithExactly(response.status, 200);
      sinon.assert.calledWithExactly(response.body, []);

      await controller.download(request(protocol));
      sinon.assert.calledTwice(response.status);
      const [content, filename, contentType] = response.downloadContent.firstCall.args;
      assert.equal(content, '\uFEFF"CN","IP"\r\n');
      assert.equal(filename, `server-clients(${protocol}).csv`);
      assert.equal(contentType, 'text/csv; charset=utf-8');
    });
  }

  it('uses the same certificate CNs and IPs in JSON and CSV', async () => {
    const { controller, response } = setup(
      1,
      [],
      [
        { id: 11, cn: 'Oficina[Lab]-01', address: '10.0.0.2' },
        { id: 12, cn: 'Invitado', address: null },
      ],
    );
    await controller.index(request());
    assert.deepEqual(response.body.firstCall.args[0], [
      { cn: 'Oficina[Lab]-01', addresses: ['10.0.0.2'] },
      { cn: 'Invitado', addresses: [] },
    ]);
    await controller.download(request());
    assert.equal(
      response.downloadContent.firstCall.args[0],
      '\uFEFF"CN","IP"\r\n' + '"Oficina[Lab]-01","10.0.0.2"\r\n' + '"Invitado",""\r\n',
    );
  });

  it('allows administrators without FWCloud membership', async () => {
    const { controller, response } = setup(1, []);
    await controller.download(request());
    sinon.assert.calledOnce(response.downloadContent);
  });

  it('rejects malformed identifiers without querying', async () => {
    const { controller, query } = setup(1, []);
    await assert.rejects(
      controller.download(request('openvpn', '10bad')),
      (error: any) => error.status === 404,
    );
    sinon.assert.notCalled(query);
  });
});
