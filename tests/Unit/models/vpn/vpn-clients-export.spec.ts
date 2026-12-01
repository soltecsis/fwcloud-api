import assert from 'node:assert/strict';
import { DataSource } from 'typeorm';
import {
  exportVPNClients,
  vpnClientsToCSV,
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

describe('VPN client list', () => {
  for (const protocol of ['openvpn', 'wireguard', 'ipsec'] as VPNProtocol[]) {
    it(`${protocol}: keeps full certificate CNs and does not query or interpret prefixes`, async () => {
      const { source, calls } = database([
        [{ id: 10, name: 'server' }],
        [
          { id: 11, cn: 'Staff-A', address: '10.0.0.2' },
          { id: 11, cn: 'Staff-A', address: '10.0.0.2' },
          { id: 12, cn: 'Other', address: null },
          { id: 13, cn: 'Site[Lab]-A', address: '10.0.0.3' },
        ],
      ]);
      assert.deepEqual(await exportVPNClients(source, protocol, 1, 2, 10), {
        protocol,
        server: { id: 10, name: 'server' },
        clients: [
          { cn: 'Staff-A', addresses: ['10.0.0.2'] },
          { cn: 'Other', addresses: [] },
          { cn: 'Site[Lab]-A', addresses: ['10.0.0.3'] },
        ],
      });
      assert.equal(calls.length, 2);
      assert.deepEqual(calls[0].parameters, [10, 2, 1]);
      assert.match(calls[0].sql, /CRT.type = 2/);
      assert.match(calls[0].sql, new RegExp(`VPN.${protocol} IS NULL`));
      assert.match(calls[1].sql, /SELECT VPN.id, CRT.cn/);
      assert.match(calls[1].sql, new RegExp(`WHERE VPN.${protocol} = \\? AND VPN.firewall = \\?`));
      assert.doesNotMatch(calls[1].sql, /prefix|ipobj_g|fwc_tree/);
      assert.deepEqual(calls[1].parameters, [
        { openvpn: 'ifconfig-push', wireguard: 'Address', ipsec: 'leftsourceip' }[protocol],
        1,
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
      [{ id: 11, cn: 'client', address: '10.0.0.2/32, fd00::2/128' }],
    ]);
    assert.deepEqual((await exportVPNClients(source, 'wireguard', 1, 2, 10)).clients[0].addresses, [
      '10.0.0.2/32',
      'fd00::2/128',
    ]);
  });

  it('separates the OpenVPN address from its mask in raw options', async () => {
    const { source } = database([
      [{ id: 10, name: 'server' }],
      [{ id: 11, cn: 'client', address: '  10.0.0.2 255.255.255.0' }],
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
  it('uses commas as delimiters and quotes CNs and cells with multiple addresses', () => {
    assert.equal(
      vpnClientsToCSV([
        {
          cn: 'José, "Oficina"\nNorte',
          addresses: ['10.0.0.2', 'fd00::2'],
        },
      ]),
      '\uFEFF"CN","IP"\r\n' + '"José, ""Oficina""\nNorte","10.0.0.2, fd00::2"\r\n',
    );
  });

  it('exports spreadsheet formula-like names as text', () => {
    const csv = vpnClientsToCSV([{ cn: '=1+1', addresses: [] }]);
    assert.equal(csv, '\uFEFF"CN","IP"\r\n' + '"\'=1+1",""\r\n');
  });
});
