import assert from 'node:assert/strict';
import { DataSource } from 'typeorm';
import {
  exportVPNClients,
  vpnClientsToCSV,
  VPNClient,
  VPNProtocol,
} from '../../../../src/models/vpn/vpn-clients-export';
import { NotFoundException } from '../../../../src/fonaments/exceptions/not-found-exception';

function database(results: unknown[][]) {
  const calls: { sql: string; parameters: unknown[] }[] = [];
  const source = {
    async query(sql: string, parameters: unknown[]) {
      calls.push({ sql, parameters });
      return results[calls.length - 1];
    },
  } as unknown as DataSource;
  return { source, calls };
}

const createdAt = new Date('2024-01-01T10:00:00Z');
const modifiedAt = new Date('2024-02-02T11:00:00Z');
const lastAccessAt = new Date('2024-03-03T12:00:00Z');
const vpnDates = { createdAt, modifiedAt };
const clientDates = { createdAt: createdAt.toISOString(), modifiedAt: modifiedAt.toISOString() };
const csvHeader =
  '\uFEFF"ID","CN","IP","2FA","Enabled","Created At","Modified At","Last Access At"\r\n';

describe('VPN client list', () => {
  for (const protocol of ['openvpn', 'wireguard', 'ipsec'] as VPNProtocol[]) {
    it(`${protocol}: exports connection metadata and keeps full certificate CNs`, async () => {
      const isOpenVPN = protocol === 'openvpn';
      const active = {
        ...vpnDates,
        id: 11,
        cn: 'Staff-A',
        address: '10.0.0.2',
        twoFactorEnabled: isOpenVPN ? 1 : null,
        enabled: '1',
        lastAccess: isOpenVPN ? String(lastAccessAt.getTime() / 1000) : null,
      };
      const { source, calls } = database([
        [{ id: 10, name: 'server' }],
        [
          active,
          active,
          { ...active, id: 12, cn: 'Other', address: null, enabled: '0', lastAccess: null },
          { ...active, id: 13, cn: 'Site[Lab]-A', address: '10.0.0.3' },
        ],
      ]);
      const activeClient: VPNClient = {
        ...clientDates,
        id: 11,
        cn: 'Staff-A',
        addresses: ['10.0.0.2'],
        twoFactorEnabled: isOpenVPN ? true : null,
        enabled: true,
        lastAccessAt: isOpenVPN ? lastAccessAt.toISOString() : null,
      };
      assert.deepEqual(await exportVPNClients(source, protocol, 1, 2, 10), {
        protocol,
        server: { id: 10, name: 'server' },
        clients: [
          activeClient,
          {
            ...activeClient,
            id: 12,
            cn: 'Other',
            addresses: [],
            enabled: false,
            lastAccessAt: null,
          },
          { ...activeClient, id: 13, cn: 'Site[Lab]-A', addresses: ['10.0.0.3'] },
        ],
      });
      assert.equal(calls.length, 2);
      assert.deepEqual(calls[0].parameters, [10, 2, 1]);
      assert.match(calls[0].sql, /CRT.type = 2/);
      assert.match(calls[0].sql, new RegExp(`VPN.${protocol} IS NULL`));
      assert.match(calls[1].sql, /SELECT VPN.id, CRT.cn/);
      assert.match(calls[1].sql, /ON CRT\.id = VPN\.crt AND CRT\.type = 1/);
      assert.match(calls[1].sql, /VPN\.created_at AS createdAt, VPN\.updated_at AS modifiedAt/);
      assert.match(calls[1].sql, /NOT EXISTS \([\s\S]*?\) AS enabled/);
      assert.ok(
        calls[1].sql.includes(`WHERE BLOCK_OPT.${protocol} = VPN.id AND BLOCK_OPT.name = ?`),
      );
      assert.match(calls[1].sql, new RegExp(`WHERE VPN.${protocol} = \\? AND VPN.firewall = \\?`));
      assert.doesNotMatch(calls[1].sql, /prefix|ipobj_g|fwc_tree/);
      if (isOpenVPN) {
        assert.match(calls[1].sql, /VPN\.tfa_enabled AS twoFactorEnabled/);
        assert.match(calls[1].sql, /MAX\(NULLIF\(connected_at_timestamp, 0\)\)/);
        assert.match(calls[1].sql, /WHERE openvpn_server_id = \?/);
      } else {
        assert.match(calls[1].sql, /NULL AS twoFactorEnabled/);
        assert.doesNotMatch(calls[1].sql, /openvpn_status_history|VPN.tfa_enabled/);
      }
      assert.deepEqual(calls[1].parameters, [
        isOpenVPN ? 'disable' : '<<disable>>',
        { openvpn: 'ifconfig-push', wireguard: 'Address', ipsec: 'leftsourceip' }[protocol],
        1,
        ...(isOpenVPN ? [10] : []),
        10,
        2,
      ]);
    });

    it(`${protocol}: exports an empty server`, async () => {
      const { source } = database([[{ id: 10, name: 'server' }], []]);
      assert.deepEqual((await exportVPNClients(source, protocol, 1, 2, 10)).clients, []);
    });

    it(`${protocol}: rejects a missing server or one outside the requested scope`, async () => {
      const { source, calls } = database([[]]);
      await assert.rejects(exportVPNClients(source, protocol, 1, 2, 10), NotFoundException);
      assert.equal(calls.length, 1);
    });
  }

  it('keeps multiple configured WireGuard addresses', async () => {
    const { source } = database([
      [{ id: 10, name: 'server' }],
      [
        {
          ...vpnDates,
          id: 11,
          cn: 'client',
          address: '10.0.0.2/32, fd00::2/128',
          lastAccess: null,
        },
      ],
    ]);
    assert.deepEqual((await exportVPNClients(source, 'wireguard', 1, 2, 10)).clients[0].addresses, [
      '10.0.0.2/32',
      'fd00::2/128',
    ]);
  });

  it('separates the OpenVPN address from its mask in raw options', async () => {
    const { source } = database([
      [{ id: 10, name: 'server' }],
      [
        {
          ...vpnDates,
          id: 11,
          cn: 'client',
          address: '  10.0.0.2 255.255.255.0',
          lastAccess: null,
        },
      ],
    ]);
    assert.deepEqual((await exportVPNClients(source, 'openvpn', 1, 2, 10)).clients[0].addresses, [
      '10.0.0.2',
    ]);
  });

  it('rejects protocols outside the allowlist before querying', async () => {
    const { source, calls } = database([]);
    await assert.rejects(
      exportVPNClients(source, 'invalid' as VPNProtocol, 1, 2, 10),
      NotFoundException,
    );
    assert.equal(calls.length, 0);
  });
});

describe('VPN client CSV formatting', () => {
  const client: VPNClient = {
    ...clientDates,
    id: 11,
    cn: 'José, "Oficina"\nNorte',
    addresses: ['10.0.0.2', 'fd00::2'],
    twoFactorEnabled: null,
    enabled: true,
    lastAccessAt: null,
  };

  it('uses commas as delimiters and quotes CNs and cells with multiple addresses', () => {
    assert.equal(
      vpnClientsToCSV([client]),
      csvHeader +
        '"11","José, ""Oficina""\nNorte","10.0.0.2, fd00::2","","Yes","2024-01-01 10:00:00","2024-02-02 11:00:00",""\r\n',
    );
  });

  it('exports spreadsheet formula-like names as text', () => {
    const csv = vpnClientsToCSV([{ ...client, cn: '=1+1', addresses: [] }]);
    assert.equal(
      csv,
      csvHeader + '"11","\'=1+1","","","Yes","2024-01-01 10:00:00","2024-02-02 11:00:00",""\r\n',
    );
  });
});
