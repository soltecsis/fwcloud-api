import assert from 'node:assert/strict';
import sinon from 'sinon';
import express, { Request } from 'express';
import db from '../../../../src/database/database-manager';
import { VPNClientsController } from '../../../../src/controllers/firewalls/vpn-clients.controller';
import { ResponseBuilder } from '../../../../src/fonaments/http/response-builder';

const csvHeader = '\uFEFFID,CN,IP,2FA,Enabled,Created,Modified,Last Access\r\n';
const createdAt = '2024-01-01T10:00:00.000Z';
const modifiedAt = '2024-02-02T11:00:00.123Z';
const lastAccessAt = '2024-03-03T12:00:00.000Z';

type ClientRow = {
  id: number;
  cn: string;
  address: string | null;
  twoFactorEnabled: number | null;
  enabled: number;
  createdAt: Date;
  modifiedAt: Date;
  lastAccess: number | null;
};

describe('VPN client list and download', () => {
  const expressApp = express().set('query parser', 'extended');

  afterEach(() => sinon.restore());

  function setup(role: number, fwClouds: { id: number }[], clients: ClientRow[] = []) {
    const server = { serverId: 10, serverName: 'server' };
    const rows = clients.length
      ? clients.map((client) => ({ ...server, ...client }))
      : [{ ...server, id: null }];
    const query = sinon.stub().resolves(rows);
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

  function request(
    protocol = 'openvpn',
    server = '10',
    acceptLanguage?: string,
    query = '',
    body?: unknown,
  ): Request {
    return Object.assign(Object.create(expressApp.request), {
      url: `/clients/download${query}`,
      headers: { 'accept-language': acceptLanguage },
      body,
      params: { fwcloud: '1', firewall: '2', [protocol]: server },
      session: { user: { id: 5 } },
    });
  }

  it('denies users outside the FWCloud before reading VPN data', async () => {
    const { controller, query } = setup(0, [{ id: 99 }]);
    await assert.rejects(controller.index(request()), (error: any) => error.status === 401);
    await assert.rejects(controller.download(request()), (error: any) => error.status === 401);
    await assert.rejects(
      controller.downloadOrdered(request('openvpn', '10', undefined, '', { clientIds: [11] })),
      { status: 401 },
    );
    sinon.assert.notCalled(query);
  });

  for (const protocol of ['openvpn', 'wireguard', 'ipsec']) {
    it(`${protocol}: allows members to view and download an empty list`, async () => {
      const { controller, query, response } = setup(0, [{ id: 1 }]);
      await controller.index(request(protocol));
      sinon.assert.calledOnce(query);
      sinon.assert.calledWithExactly(response.status, 200);
      sinon.assert.calledWithExactly(response.body, []);

      await controller.download(request(protocol));
      sinon.assert.calledTwice(query);
      sinon.assert.calledTwice(response.status);
      const [content, filename, contentType] = response.downloadContent.firstCall.args;
      assert.equal(content, csvHeader);
      assert.equal(filename, `server-clients(${protocol}).csv`);
      assert.equal(contentType, 'text/csv; charset=utf-8');
    });

    it(`${protocol}: reports each client's metadata in JSON and CSV`, async () => {
      const isOpenVPN = protocol === 'openvpn';
      const blockedCreatedAt = '2024-04-04T13:00:00.000Z';
      const blockedModifiedAt = '2024-05-05T14:00:00.000Z';
      const { controller, response } = setup(
        1,
        [],
        [
          {
            id: 11,
            cn: 'Oficina[Lab]-01',
            address: '10.0.0.2',
            twoFactorEnabled: isOpenVPN ? 1 : null,
            enabled: 1,
            createdAt: new Date(createdAt),
            modifiedAt: new Date(modifiedAt),
            lastAccess: isOpenVPN ? Date.parse(lastAccessAt) / 1000 : null,
          },
          {
            id: 12,
            cn: 'Invitado',
            address: null,
            twoFactorEnabled: isOpenVPN ? 0 : null,
            enabled: 0,
            createdAt: new Date(blockedCreatedAt),
            modifiedAt: new Date(blockedModifiedAt),
            lastAccess: null,
          },
        ],
      );
      await controller.index(request(protocol, '10', undefined, '?timeZone=Europe%2FMadrid'));
      assert.deepEqual(response.body.firstCall.args[0], [
        {
          id: 11,
          cn: 'Oficina[Lab]-01',
          addresses: ['10.0.0.2'],
          twoFactorEnabled: isOpenVPN ? true : null,
          enabled: true,
          createdAt,
          modifiedAt,
          lastAccessAt: isOpenVPN ? lastAccessAt : null,
        },
        {
          id: 12,
          cn: 'Invitado',
          addresses: [],
          twoFactorEnabled: isOpenVPN ? false : null,
          enabled: false,
          createdAt: blockedCreatedAt,
          modifiedAt: blockedModifiedAt,
          lastAccessAt: null,
        },
      ]);
      await controller.download(request(protocol));
      const [active2FA, blocked2FA] = isOpenVPN ? ['Yes', 'No'] : ['', ''];
      const csvLastAccess = isOpenVPN ? '2024-03-03 12:00:00' : '';
      assert.equal(
        response.downloadContent.firstCall.args[0],
        csvHeader +
          `11,Oficina[Lab]-01,10.0.0.2,${active2FA},Yes,2024-01-01 10:00:00,2024-02-02 11:00:00,${csvLastAccess}\r\n` +
          `12,Invitado,,${blocked2FA},No,2024-04-04 13:00:00,2024-05-05 14:00:00,\r\n`,
      );

      await controller.download(request(protocol, '10', undefined, '?timeZone=UTC'));
      const utcLastAccess = isOpenVPN ? '03/03/2024 12:00:00' : '';
      assert.equal(
        response.downloadContent.secondCall.args[0],
        csvHeader +
          `11,Oficina[Lab]-01,10.0.0.2,${active2FA},Yes,01/01/2024 10:00:00,02/02/2024 11:00:00,${utcLastAccess}\r\n` +
          `12,Invitado,,${blocked2FA},No,04/04/2024 13:00:00,05/05/2024 14:00:00,\r\n`,
      );

      await controller.download(request(protocol, '10', undefined, '?timeZone=Europe%2FMadrid'));
      const localLastAccess = isOpenVPN ? '03/03/2024 13:00:00' : '';
      assert.equal(
        response.downloadContent.thirdCall.args[0],
        csvHeader +
          `11,Oficina[Lab]-01,10.0.0.2,${active2FA},Yes,01/01/2024 11:00:00,02/02/2024 12:00:00,${localLastAccess}\r\n` +
          `12,Invitado,,${blocked2FA},No,04/04/2024 15:00:00,05/05/2024 16:00:00,\r\n`,
      );
    });

    it(`${protocol}: downloads requested clients in table order`, async () => {
      const { controller, response } = setup(
        0,
        [{ id: 1 }],
        [11, 12, 13].map((id) => ({
          id,
          cn: `Client ${id}`,
          address: null,
          twoFactorEnabled: null,
          enabled: 1,
          createdAt: new Date(createdAt),
          modifiedAt: new Date(modifiedAt),
          lastAccess: null,
        })),
      );
      await controller.downloadOrdered(
        request(protocol, '10', undefined, '?timeZone=Europe%2FMadrid', {
          clientIds: [12, 999, 11],
        }),
      );
      assert.deepEqual(response.downloadContent.firstCall.args, [
        csvHeader +
          '12,Client 12,,,Yes,01/01/2024 11:00:00,02/02/2024 12:00:00,\r\n' +
          '11,Client 11,,,Yes,01/01/2024 11:00:00,02/02/2024 12:00:00,\r\n',
        `server-clients(${protocol}).csv`,
        'text/csv; charset=utf-8',
      ]);
    });
  }

  it('allows administrators without FWCloud membership', async () => {
    const { controller, response } = setup(1, []);
    await controller.download(request());
    sinon.assert.calledOnce(response.downloadContent);
  });

  it('uses the preferred supported language for CSV column labels', async () => {
    const { controller, response } = setup(0, [{ id: 1 }]);
    await controller.download(request('openvpn', '10', 'en;q=0.5, es-ES'));
    assert.equal(
      response.downloadContent.firstCall.args[0],
      '\uFEFFID,CN,IP,2FA,Habilitado,Creado,Modificado,Último acceso\r\n',
    );

    await controller.download(request('openvpn', '10', 'fr'));
    assert.equal(response.downloadContent.secondCall.args[0], csvHeader);
  });

  it('rejects malformed identifiers without querying', async () => {
    const { controller, query } = setup(1, []);
    await assert.rejects(
      controller.download(request('openvpn', '10bad')),
      (error: any) => error.status === 404,
    );
    sinon.assert.notCalled(query);
  });

  it('rejects invalid time zone query parameters before loading clients', async () => {
    const { controller, query, response } = setup(1, []);
    for (const invalidQuery of [
      '?timeZone=',
      '?timeZone=Europe%2FUnknown',
      '?timeZone=%2B02%3A00',
      '?timeZone=UTC&timeZone=Europe%2FMadrid',
      '?timeZone%5Bname%5D=UTC',
    ]) {
      await assert.rejects(controller.download(request('openvpn', '10', undefined, invalidQuery)), {
        status: 400,
        message: 'Invalid timeZone',
      });
    }
    sinon.assert.notCalled(query);
    sinon.assert.notCalled(response.downloadContent);
  });

  it('rejects missing, invalid, or repeated client IDs in ordered downloads', async () => {
    const { controller, query, response } = setup(1, []);
    for (const body of [
      undefined,
      {},
      { clientIds: '1,2' },
      { clientIds: [] },
      { clientIds: [1, '2'] },
      { clientIds: [0] },
      { clientIds: [-1] },
      { clientIds: [1.5] },
      { clientIds: [Number.MAX_SAFE_INTEGER + 1] },
      { clientIds: [1, 1] },
    ]) {
      await assert.rejects(
        controller.downloadOrdered(request('openvpn', '10', undefined, '', body)),
        { status: 400 },
      );
    }
    sinon.assert.notCalled(query);
    sinon.assert.notCalled(response.downloadContent);
  });
});
