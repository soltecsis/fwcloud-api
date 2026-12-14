import { describeName, expect } from '../../../mocha/global-setup';
import { buildCredentialMigrationWarnings } from '../../../../src/fwcloud-exporter/credentials/credential-migration-warnings';
import { ExporterResultData } from '../../../../src/fwcloud-exporter/database-exporter/exporter-result';

describe(describeName('Credential migration warnings Unit Tests'), () => {
  const data: ExporterResultData = {
    cluster: [{ id: 3, name: 'cluster1' }],
    firewall: [
      { id: 1, name: 'fw1', clusterId: null },
      { id: 2, name: 'node1', clusterId: 3 },
    ],
    crt: [{ id: 4, cn: 'wg-server' }],
    wireguard: [{ id: 5, crtId: 4, firewallId: 1 }],
    ipsec: [{ id: 6, name: 'branch-office', crtId: null, firewallId: 2 }],
  };
  const importedId = (table: string, id: number): number => id + 100;

  it('should describe firewalls and cluster nodes with their imported ids', () => {
    const warnings = buildCredentialMigrationWarnings(
      [
        { table: 'firewall', id: 1, credentials: ['ssh_username', 'ssh_password'] },
        { table: 'firewall', id: 2, credentials: ['agent_api_key'] },
      ],
      'omitted_from_export',
      data,
      importedId,
    );

    expect(warnings).to.deep.eq([
      {
        reason: 'omitted_from_export',
        type: 'firewall',
        id: 101,
        name: 'fw1',
        credentials: ['ssh_username', 'ssh_password'],
      },
      {
        reason: 'omitted_from_export',
        type: 'cluster_node',
        id: 102,
        name: 'node1',
        parent: { type: 'cluster', id: 103, name: 'cluster1' },
        credentials: ['agent_api_key'],
      },
    ]);
  });

  it('should name VPN configurations after their certificate or name and place them in their firewall or cluster', () => {
    const warnings = buildCredentialMigrationWarnings(
      [
        { table: 'wireguard', id: 5, credentials: ['wireguard_keys'] },
        { table: 'ipsec', id: 6, credentials: ['ipsec_psk'] },
      ],
      'incompatible_encryption_key',
      data,
      importedId,
    );

    expect(warnings).to.deep.eq([
      {
        reason: 'incompatible_encryption_key',
        type: 'wireguard',
        id: 105,
        name: 'wg-server',
        parent: { type: 'firewall', id: 101, name: 'fw1' },
        credentials: ['wireguard_keys'],
      },
      {
        reason: 'incompatible_encryption_key',
        type: 'ipsec',
        id: 106,
        name: 'branch-office',
        parent: { type: 'cluster', id: 103, name: 'cluster1' },
        credentials: ['ipsec_psk'],
      },
    ]);
  });

  it('should skip resources missing from the exported data', () => {
    const warnings = buildCredentialMigrationWarnings(
      [
        { table: 'wireguard', id: 99, credentials: ['wireguard_keys'] },
        { table: 'firewall', id: 1, credentials: ['ssh_password'] },
      ],
      'omitted_from_export',
      data,
      importedId,
    );

    expect(warnings).to.deep.eq([
      {
        reason: 'omitted_from_export',
        type: 'firewall',
        id: 101,
        name: 'fw1',
        credentials: ['ssh_password'],
      },
    ]);
  });
});
