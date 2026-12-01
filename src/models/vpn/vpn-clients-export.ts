import { DataSource } from 'typeorm';
import { NotFoundException } from '../../fonaments/exceptions/not-found-exception';

export type VPNProtocol = 'openvpn' | 'wireguard' | 'ipsec';

export interface VPNClient {
  cn: string;
  addresses: string[];
}

export function vpnClientsToCSV(clients: VPNClient[]): string {
  const escapeCell = (value: string): string => {
    // Keep user-defined names from being interpreted as spreadsheet formulas.
    const text = /^[\s]*[=+@-]/.test(value) ? `'${value}` : value;
    return `"${text.replace(/"/g, '""')}"`;
  };
  const rows = [['CN', 'IP'], ...clients.map((client) => [client.cn, client.addresses.join(', ')])];
  // UTF-8 BOM preserves accented names when opening the file in Excel.
  return '\uFEFF' + rows.map((row) => row.map(escapeCell).join(',')).join('\r\n') + '\r\n';
}

const addressOptions: Record<VPNProtocol, string> = {
  openvpn: 'ifconfig-push',
  wireguard: 'Address',
  ipsec: 'leftsourceip',
};

/** Export configured addresses, never runtime leases or VPN credentials. */
export async function exportVPNClients(
  source: DataSource,
  protocol: VPNProtocol,
  fwcloud: number,
  firewall: number,
  serverId: number,
) {
  // Table identifiers only come from this allowlist; values are bound parameters.
  if (!Object.prototype.hasOwnProperty.call(addressOptions, protocol)) {
    throw new NotFoundException();
  }
  const servers = await source.query(
    `SELECT VPN.id, COALESCE(CRT.cn, VPN.install_name) AS name
     FROM ${protocol} VPN
     INNER JOIN firewall FW ON FW.id = VPN.firewall
     INNER JOIN crt CRT ON CRT.id = VPN.crt AND CRT.type = 2
     WHERE VPN.id = ? AND VPN.${protocol} IS NULL AND FW.id = ? AND FW.fwcloud = ?`,
    [serverId, firewall, fwcloud],
  );
  if (!servers.length) throw new NotFoundException();

  const rows: {
    id: number;
    cn: string;
    address: string | null;
  }[] = await source.query(
    `SELECT VPN.id, CRT.cn,
            COALESCE(IP.address, NULLIF(OPT.arg, '')) AS address
     FROM ${protocol} VPN
     INNER JOIN crt CRT ON CRT.id = VPN.crt
     LEFT JOIN ${protocol}_opt OPT ON OPT.${protocol} = VPN.id AND OPT.name = ?
     LEFT JOIN ipobj IP ON IP.id = OPT.ipobj AND IP.fwcloud = ?
     WHERE VPN.${protocol} = ? AND VPN.firewall = ?
     ORDER BY VPN.id, OPT.id`,
    [addressOptions[protocol], fwcloud, serverId, firewall],
  );

  // Prefixes only change how the tree displays clients, not their server or certificate.
  const clients = new Map<number, VPNClient>();
  for (const row of rows) {
    let client = clients.get(row.id);
    if (!client) {
      client = { cn: row.cn, addresses: [] };
      clients.set(row.id, client);
    }
    const value = row.address?.trim();
    if (!value) continue;
    // Raw options can contain several addresses (WireGuard) or an address and mask (OpenVPN).
    const addresses = protocol === 'openvpn' ? [value.split(/\s+/)[0]] : value.split(',');
    for (const raw of addresses) {
      const address = raw.trim();
      if (!address) continue;
      if (!client.addresses.includes(address)) client.addresses.push(address);
    }
  }
  return { protocol, server: servers[0], clients: [...clients.values()] };
}
