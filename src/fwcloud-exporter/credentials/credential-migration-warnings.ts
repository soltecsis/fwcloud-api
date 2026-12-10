import { ExporterResultData } from '../database-exporter/exporter-result';
import { NonPortableCredential, RemovedCredentials } from './non-portable-credentials';

/**
 * `omitted_from_export`: the export left the credentials out on purpose.
 * `incompatible_encryption_key`: a legacy export carried credentials encrypted by another console,
 * and the import dropped them.
 * `missing_from_export`: the archive had no complete WireGuard key pair or omission record.
 */
export type CredentialMigrationReason =
  'omitted_from_export' | 'incompatible_encryption_key' | 'missing_from_export';

type ResourceReference = { type: string; id: number; name: string | null };

/** An imported resource whose credentials were removed or regenerated. Ids are the imported ones. */
export type CredentialMigrationWarning = ResourceReference & {
  reason: CredentialMigrationReason;
  /** Where the resource is shown: the cluster of a node, the firewall or cluster of a VPN. */
  parent?: ResourceReference;
  credentials: NonPortableCredential[];
  /** The import generated a new WireGuard key pair. Peers need its new public key. */
  regenerated?: true;
};

/** Maps the id a row had in the export to the id the import gave it. */
export type ImportedIdResolver = (table: string, exportedId: number) => number;

type ExportedRow = Record<string, any>;

export function buildCredentialMigrationWarnings(
  removed: RemovedCredentials[],
  reason: CredentialMigrationReason,
  data: ExporterResultData,
  importedId: ImportedIdResolver,
  regeneratedWireGuardIds?: ReadonlySet<number>,
): CredentialMigrationWarning[] {
  const find = (table: string, id: unknown): ExportedRow | undefined =>
    id === null || id === undefined
      ? undefined
      : (data[table] as ExportedRow[] | undefined)?.find((row) => row.id === id);

  const reference = (type: string, table: string, row: ExportedRow): ResourceReference => ({
    type,
    id: importedId(table, row.id),
    name: row.name ?? null,
  });

  const describe = (table: string, row: ExportedRow) => {
    if (table === 'firewall') {
      const cluster = find('cluster', row.clusterId);
      return cluster
        ? {
            ...reference('cluster_node', 'firewall', row),
            parent: reference('cluster', 'cluster', cluster),
          }
        : reference('firewall', 'firewall', row);
    }

    // WireGuard and IPsec configurations. Those with a certificate are named after its CN, and
    // those of a cluster belong to one of its nodes but are shown under the cluster.
    const firewall = find('firewall', row.firewallId);
    const cluster = find('cluster', firewall?.clusterId);
    const parent = cluster
      ? reference('cluster', 'cluster', cluster)
      : firewall && reference('firewall', 'firewall', firewall);

    return {
      type: table,
      id: importedId(table, row.id),
      name: row.name ?? find('crt', row.crtId)?.cn ?? null,
      ...(parent && { parent }),
    };
  };

  return removed.flatMap(({ table, id, credentials }) => {
    const row: ExportedRow | undefined = find(table, id);
    // Entries without an exported row are skipped: the import did not create that resource.
    if (!row) return [];

    const warning: CredentialMigrationWarning = { reason, ...describe(table, row), credentials };
    if (
      table === 'wireguard' &&
      credentials.includes('wireguard_keys') &&
      regeneratedWireGuardIds?.has(id)
    ) {
      warning.regenerated = true;
    }
    return [warning];
  });
}
