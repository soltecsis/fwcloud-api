import { DataSource } from 'typeorm';
import { NotFoundException } from '../../fonaments/exceptions/not-found-exception';

export type VPNProtocol = 'openvpn' | 'wireguard' | 'ipsec';

export interface VPNClient {
  id: number;
  cn: string;
  addresses: string[];
  twoFactorEnabled: boolean | null;
  enabled: boolean;
  createdAt: string;
  modifiedAt: string;
  lastAccessAt: string | null;
}

const csvColumnLabels = {
  en: ['Enabled', 'Created', 'Modified', 'Last Access'],
  es: ['Habilitado', 'Creado', 'Modificado', 'Último acceso'],
};

export function vpnClientsToCSV(
  clients: VPNClient[],
  language: keyof typeof csvColumnLabels = 'en',
): string {
  const escapeCell = (value: string): string => {
    // Keep user-defined names from being interpreted as spreadsheet formulas.
    const text = /^[\s]*[=+@-]/.test(value) ? `'${value}` : value;
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  const formatFlag = (value: boolean | null): string => {
    if (value === null) return '';
    return value ? 'Yes' : 'No';
  };
  const formatDate = (value: string | null): string =>
    value?.replace('T', ' ').replace(/\.\d{3}Z$/, '') ?? '';
  const rows = [
    ['ID', 'CN', 'IP', '2FA', ...csvColumnLabels[language]],
    ...clients.map((client) => [
      String(client.id),
      client.cn,
      client.addresses.join(', '),
      formatFlag(client.twoFactorEnabled),
      formatFlag(client.enabled),
      formatDate(client.createdAt),
      formatDate(client.modifiedAt),
      formatDate(client.lastAccessAt),
    ]),
  ];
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

  const isOpenVPN = protocol === 'openvpn';
  const disableOption = isOpenVPN ? 'disable' : '<<disable>>';
  const historyJoin = isOpenVPN
    ? `LEFT JOIN (
         SELECT CAST(name AS BINARY) AS clientName,
                MAX(NULLIF(connected_at_timestamp, 0)) AS lastAccess
         FROM openvpn_status_history
         WHERE openvpn_server_id = ?
         GROUP BY clientName
       ) HISTORY ON HISTORY.clientName = CAST(CRT.cn AS BINARY)`
    : '';
  const historyParameters = isOpenVPN ? [serverId] : [];

  const rows: {
    id: number;
    cn: string;
    address: string | null;
    twoFactorEnabled: number | null;
    enabled: number | string;
    createdAt: Date;
    modifiedAt: Date;
    lastAccess: number | string | null;
  }[] = await source.query(
    `SELECT VPN.id, CRT.cn,
            COALESCE(IP.address, NULLIF(OPT.arg, '')) AS address,
            ${isOpenVPN ? 'VPN.tfa_enabled' : 'NULL'} AS twoFactorEnabled,
            NOT EXISTS (
              SELECT 1 FROM ${protocol}_opt BLOCK_OPT
              WHERE BLOCK_OPT.${protocol} = VPN.id AND BLOCK_OPT.name = ?
            ) AS enabled,
            VPN.created_at AS createdAt, VPN.updated_at AS modifiedAt,
            ${isOpenVPN ? 'HISTORY.lastAccess' : 'NULL'} AS lastAccess
     FROM ${protocol} VPN
     INNER JOIN crt CRT ON CRT.id = VPN.crt AND CRT.type = 1
     LEFT JOIN ${protocol}_opt OPT ON OPT.${protocol} = VPN.id AND OPT.name = ?
     LEFT JOIN ipobj IP ON IP.id = OPT.ipobj AND IP.fwcloud = ?
     ${historyJoin}
     WHERE VPN.${protocol} = ? AND VPN.firewall = ?
     ORDER BY VPN.id, OPT.id`,
    [disableOption, addressOptions[protocol], fwcloud, ...historyParameters, serverId, firewall],
  );

  // Prefixes only change how the tree displays clients, not their server or certificate.
  const clients = new Map<number, VPNClient>();
  for (const row of rows) {
    let client = clients.get(row.id);
    if (!client) {
      client = {
        id: row.id,
        cn: row.cn,
        addresses: [],
        twoFactorEnabled: row.twoFactorEnabled === null ? null : row.twoFactorEnabled === 1,
        enabled: Number(row.enabled) === 1,
        createdAt: row.createdAt.toISOString(),
        modifiedAt: row.modifiedAt.toISOString(),
        lastAccessAt:
          row.lastAccess === null ? null : new Date(Number(row.lastAccess) * 1000).toISOString(),
      };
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
