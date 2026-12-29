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
  timeZone?: string,
): string {
  const dateFormatter = timeZone
    ? new Intl.DateTimeFormat('en-GB', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23',
      })
    : undefined;

  const escapeCell = (value: string): string => {
    // Keep user-defined names from being interpreted as spreadsheet formulas.
    const text = /^[\s]*[=+@-]/.test(value) ? `'${value}` : value;
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  const formatFlag = (value: boolean | null): string => {
    if (value === null) return '';
    return value ? 'Yes' : 'No';
  };
  const formatDate = (value: string | null): string => {
    if (!value) return '';
    // Keep the legacy UTC format when no time zone is requested.
    if (!dateFormatter) return value.replace('T', ' ').replace(/\.\d{3}Z$/, '');

    const { year, month, day, hour, minute, second } = Object.fromEntries(
      dateFormatter.formatToParts(new Date(value)).map(({ type, value }) => [type, value]),
    );
    return `${day}/${month}/${year} ${hour}:${minute}:${second}`;
  };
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

interface VPNClientQueryRow {
  serverId: number;
  serverName: string;
  id: number | null;
  cn: string | null;
  address: string | null;
  twoFactorEnabled: number | null;
  enabled: number | string;
  createdAt: Date | null;
  modifiedAt: Date | null;
  lastAccess: number | string | null;
}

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
  const rows = await queryVPNClientRows(source, protocol, fwcloud, firewall, serverId);
  const firstRow = rows[0];
  if (!firstRow) throw new NotFoundException();

  return {
    protocol,
    server: { id: firstRow.serverId, name: firstRow.serverName },
    clients: collectVPNClients(rows, protocol),
  };
}

function queryVPNClientRows(
  source: DataSource,
  protocol: VPNProtocol,
  fwcloud: number,
  firewall: number,
  serverId: number,
): Promise<VPNClientQueryRow[]> {
  const isOpenVPN = protocol === 'openvpn';
  const disableOption = isOpenVPN ? 'disable' : '<<disable>>';
  // Order by the full index so MySQL can read the latest matching entry directly.
  const historySelect = isOpenVPN
    ? `NULLIF((
         SELECT HISTORY.connected_at_timestamp
         FROM openvpn_status_history HISTORY
         WHERE HISTORY.openvpn_server_id = VPN.openvpn AND HISTORY.name = CRT.cn
         ORDER BY HISTORY.openvpn_server_id DESC, HISTORY.name DESC,
                  HISTORY.connected_at_timestamp DESC
         LIMIT 1
       ), 0) AS lastAccess`
    : 'NULL AS lastAccess';

  return source.query(
    `SELECT VPN_SERVER.id AS serverId,
            COALESCE(SERVER_CRT.cn, VPN_SERVER.install_name) AS serverName,
            VPN.id, CRT.cn,
            COALESCE(IP.address, NULLIF(OPT.arg, '')) AS address,
            ${isOpenVPN ? 'VPN.tfa_enabled' : 'NULL'} AS twoFactorEnabled,
            NOT EXISTS (
              SELECT 1 FROM ${protocol}_opt BLOCK_OPT
              WHERE BLOCK_OPT.${protocol} = VPN.id AND BLOCK_OPT.name = ?
            ) AS enabled,
            VPN.created_at AS createdAt, VPN.updated_at AS modifiedAt,
            ${historySelect}
     FROM ${protocol} VPN_SERVER
     INNER JOIN firewall FW ON FW.id = VPN_SERVER.firewall
     INNER JOIN crt SERVER_CRT ON SERVER_CRT.id = VPN_SERVER.crt AND SERVER_CRT.type = 2
     LEFT JOIN (
       ${protocol} VPN
       INNER JOIN crt CRT ON CRT.id = VPN.crt AND CRT.type = 1
     ) ON VPN.${protocol} = VPN_SERVER.id AND VPN.firewall = FW.id
     LEFT JOIN ${protocol}_opt OPT ON OPT.${protocol} = VPN.id AND OPT.name = ?
     LEFT JOIN ipobj IP ON IP.id = OPT.ipobj AND IP.fwcloud = FW.fwcloud
     WHERE VPN_SERVER.id = ? AND VPN_SERVER.${protocol} IS NULL AND FW.id = ? AND FW.fwcloud = ?
     ORDER BY VPN.id, OPT.id`,
    [disableOption, addressOptions[protocol], serverId, firewall, fwcloud],
  );
}

function collectVPNClients(rows: VPNClientQueryRow[], protocol: VPNProtocol): VPNClient[] {
  const clients = new Map<number, VPNClient>();
  for (const row of rows) {
    // The server row is still returned when there are no configured clients.
    if (row.id === null) continue;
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
  return [...clients.values()];
}
