import { ExporterResultData } from '../database-exporter/exporter-result';
import { PSK_KEY_OPTION } from '../../routes/vpn/ipsec/dto/store.dto';

/**
 * Credentials stored encrypted with this console's key (`crypt.secret`). Another console cannot
 * decrypt them, so portable FWCloud exports never carry them.
 */
export type NonPortableCredential =
  'ssh_username' | 'ssh_password' | 'agent_api_key' | 'wireguard_keys' | 'ipsec_psk';

/** Credentials that held a value and were removed, grouped by the exported row that owns them. */
export type RemovedCredentials = {
  table: string;
  id: number;
  credentials: NonPortableCredential[];
};

type ExportedRow = Record<string, unknown>;

type NonPortableCredentialField = {
  table: string;
  property: string;
  credential: NonPortableCredential;
  /** How the column stores an unconfigured credential (WireGuard keys are NOT NULL). */
  emptyValue: null | '';
  /** Restricts the field to the rows holding the credential, for generic option tables. */
  appliesTo?: (row: ExportedRow) => boolean;
  /** The resource the credential belongs to when it is not the row itself: its table, and the row property with its id. */
  owner?: { table: string; idProperty: string };
};

/**
 * Every database field encrypted with the console key that a FWCloud export includes. Rows are
 * keyed by entity property names, as the database exporter writes them.
 */
export const NON_PORTABLE_CREDENTIAL_FIELDS: ReadonlyArray<NonPortableCredentialField> = [
  { table: 'firewall', property: 'install_user', credential: 'ssh_username', emptyValue: null },
  { table: 'firewall', property: 'install_pass', credential: 'ssh_password', emptyValue: null },
  { table: 'firewall', property: 'install_apikey', credential: 'agent_api_key', emptyValue: null },
  { table: 'wireguard', property: 'public_key', credential: 'wireguard_keys', emptyValue: '' },
  { table: 'wireguard', property: 'private_key', credential: 'wireguard_keys', emptyValue: '' },
  {
    table: 'ipsec_opt',
    property: 'arg',
    credential: 'ipsec_psk',
    emptyValue: '',
    appliesTo: (row) => row.name === PSK_KEY_OPTION,
    owner: { table: 'ipsec', idProperty: 'ipSecId' },
  },
];

const CREDENTIALS: ReadonlySet<string> = new Set(
  NON_PORTABLE_CREDENTIAL_FIELDS.map((field) => field.credential),
);
const OWNER_TABLES: ReadonlySet<string> = new Set(
  NON_PORTABLE_CREDENTIAL_FIELDS.map((field) => field.owner?.table ?? field.table),
);

/**
 * Whether a stored credential holds a value. Unset credentials are null or '', and the legacy
 * firewall routes store the strings 'null' and 'undefined' as the API key of firewalls that have
 * none.
 */
export function isConfiguredCredential(value: unknown): boolean {
  return (
    value !== null && value !== undefined && !['', 'null', 'undefined'].includes(<string>value)
  );
}

/**
 * Replaces, in place, every configured non-portable credential of exported FWCloud data with the
 * empty value of its field, and returns them. Unset credentials stay as they are: they hold no
 * secret, and an empty agent API key works with agents that have API keys disabled.
 */
export function removeNonPortableCredentials(data: ExporterResultData): RemovedCredentials[] {
  const removed = new Map<string, RemovedCredentials>();

  for (const field of NON_PORTABLE_CREDENTIAL_FIELDS) {
    for (const row of (data[field.table] ?? []) as ExportedRow[]) {
      if (field.appliesTo && !field.appliesTo(row)) continue;
      if (!isConfiguredCredential(row[field.property])) continue;

      row[field.property] = field.emptyValue;

      const table: string = field.owner?.table ?? field.table;
      const id: unknown = row[field.owner?.idProperty ?? 'id'];
      if (typeof id !== 'number') continue;

      const key = `${table}:${id}`;
      const entry = removed.get(key) ?? { table, id, credentials: [] };
      if (!entry.credentials.includes(field.credential)) entry.credentials.push(field.credential);
      removed.set(key, entry);
    }
  }

  return [...removed.values()];
}

/**
 * Reads a list of removed credentials from an uploaded export, keeping only well-formed entries
 * with known tables and credential categories.
 */
export function parseRemovedCredentials(value: unknown): RemovedCredentials[] {
  if (!Array.isArray(value)) return [];

  return value
    .filter(
      (entry) =>
        OWNER_TABLES.has(entry?.table) &&
        Number.isInteger(entry.id) &&
        Array.isArray(entry.credentials),
    )
    .map((entry) => ({
      table: entry.table,
      id: entry.id,
      credentials: entry.credentials.filter((credential: unknown) =>
        CREDENTIALS.has(credential as string),
      ),
    }))
    .filter((entry) => entry.credentials.length > 0);
}
