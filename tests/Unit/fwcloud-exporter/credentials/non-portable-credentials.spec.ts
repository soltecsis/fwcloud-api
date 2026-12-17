import { describeName, expect } from '../../../mocha/global-setup';
import {
  NON_PORTABLE_CREDENTIAL_FIELDS,
  isConfiguredCredential,
  parseRemovedCredentials,
  removeNonPortableCredentials,
} from '../../../../src/fwcloud-exporter/credentials/non-portable-credentials';
import { ExporterResultData } from '../../../../src/fwcloud-exporter/database-exporter/exporter-result';
import Model from '../../../../src/models/Model';
import { Firewall } from '../../../../src/models/firewall/Firewall';
import { WireGuard } from '../../../../src/models/vpn/wireguard/WireGuard';
import { IPSecOption } from '../../../../src/models/vpn/ipsec/ipsec-option.model';
import { PSK_KEY_OPTION } from '../../../../src/routes/vpn/ipsec/dto/store.dto';

describe(describeName('Non-portable credentials Unit Tests'), () => {
  describe('NON_PORTABLE_CREDENTIAL_FIELDS', () => {
    it('should reference existing entity tables and columns', () => {
      const entities: Array<typeof Model> = [Firewall, WireGuard, IPSecOption];

      for (const field of NON_PORTABLE_CREDENTIAL_FIELDS) {
        const entity = entities.find((item) => item._getTableName() === field.table);

        expect(entity, field.table).to.not.be.undefined;
        expect(
          entity.getEntityColumns().map((column) => column.propertyName),
          `${field.table}.${field.property}`,
        ).to.include(field.property);
      }
    });
  });

  describe('isConfiguredCredential()', () => {
    it('should accept any value but null, undefined and the empty string', () => {
      expect(isConfiguredCredential('a1b2')).to.be.true;
      expect(isConfiguredCredential('  ')).to.be.true;
      expect(isConfiguredCredential(null)).to.be.false;
      expect(isConfiguredCredential(undefined)).to.be.false;
      expect(isConfiguredCredential('')).to.be.false;
    });

    it('should reject the placeholders stored by the legacy firewall routes', () => {
      expect(isConfiguredCredential('null')).to.be.false;
      expect(isConfiguredCredential('undefined')).to.be.false;
    });
  });

  describe('removeNonPortableCredentials()', () => {
    it('should clear firewall SSH credentials and API keys and keep the communication settings', () => {
      const data: ExporterResultData = {
        firewall: [
          {
            id: 1,
            name: 'fw1',
            install_communication: 'ssh',
            install_protocol: 'https',
            install_interface: 10,
            install_ipobj: 20,
            install_port: 22,
            install_user: 'enc-user',
            install_pass: 'enc-pass',
            install_apikey: 'enc-key',
          },
        ],
      };

      const removed = removeNonPortableCredentials(data);

      expect(data.firewall).to.deep.eq([
        {
          id: 1,
          name: 'fw1',
          install_communication: 'ssh',
          install_protocol: 'https',
          install_interface: 10,
          install_ipobj: 20,
          install_port: 22,
          install_user: null,
          install_pass: null,
          install_apikey: null,
        },
      ]);
      expect(removed).to.deep.eq([
        {
          table: 'firewall',
          id: 1,
          credentials: ['ssh_username', 'ssh_password', 'agent_api_key'],
        },
      ]);
    });

    it('should keep the credentials that were not configured and not report them', () => {
      const data: ExporterResultData = {
        firewall: [
          { id: 1, install_user: '', install_pass: null, install_apikey: 'null' },
          { id: 2, install_user: null, install_pass: null, install_apikey: 'undefined' },
          // An agent that has API keys disabled.
          { id: 3, install_user: '', install_pass: '', install_apikey: '' },
          // Exported without the credential columns.
          { id: 7, name: 'fw7' },
        ],
        wireguard: [{ id: 4, public_key: '', private_key: '' }],
        ipsec_opt: [{ id: 5, ipSecId: 6, name: PSK_KEY_OPTION, arg: null }],
      };
      const original: ExporterResultData = structuredClone(data);

      expect(removeNonPortableCredentials(data)).to.deep.eq([]);
      expect(data).to.deep.eq(original);
    });

    it('should empty WireGuard keys without nulls, as the columns are NOT NULL', () => {
      const data: ExporterResultData = {
        wireguard: [{ id: 5, crtId: 7, public_key: 'enc-pub', private_key: 'enc-priv' }],
      };

      const removed = removeNonPortableCredentials(data);

      expect(data.wireguard).to.deep.eq([{ id: 5, crtId: 7, public_key: '', private_key: '' }]);
      expect(removed).to.deep.eq([{ table: 'wireguard', id: 5, credentials: ['wireguard_keys'] }]);
    });

    it('should only clear the PSK option of IPsec configurations and report it on the configuration', () => {
      const data: ExporterResultData = {
        ipsec_opt: [
          { id: 1, ipSecId: 9, name: 'leftauth', arg: 'psk' },
          { id: 2, ipSecId: 9, name: PSK_KEY_OPTION, arg: 'enc-psk' },
          { id: 3, ipSecId: 10, name: PSK_KEY_OPTION, arg: '' },
        ],
      };

      const removed = removeNonPortableCredentials(data);

      expect(data.ipsec_opt).to.deep.eq([
        { id: 1, ipSecId: 9, name: 'leftauth', arg: 'psk' },
        { id: 2, ipSecId: 9, name: PSK_KEY_OPTION, arg: '' },
        { id: 3, ipSecId: 10, name: PSK_KEY_OPTION, arg: '' },
      ]);
      expect(removed).to.deep.eq([{ table: 'ipsec', id: 9, credentials: ['ipsec_psk'] }]);
    });

    it('should ignore tables the data does not contain', () => {
      const data: ExporterResultData = { fwcloud: [{ id: 1, name: 'cloud' }] };

      expect(removeNonPortableCredentials(data)).to.deep.eq([]);
      expect(data).to.deep.eq({ fwcloud: [{ id: 1, name: 'cloud' }] });
    });
  });

  describe('parseRemovedCredentials()', () => {
    it('should keep well-formed entries', () => {
      const entries = [
        { table: 'firewall', id: 1, credentials: ['ssh_username', 'agent_api_key'] },
        { table: 'wireguard', id: 2, credentials: ['wireguard_keys'] },
        { table: 'ipsec', id: 3, credentials: ['ipsec_psk'] },
      ];

      expect(parseRemovedCredentials(entries)).to.deep.eq(entries);
    });

    it('should drop unknown tables, invalid ids and unknown credential categories', () => {
      expect(
        parseRemovedCredentials([
          { table: 'user', id: 1, credentials: ['ssh_password'] },
          { table: 'firewall', id: '2', credentials: ['ssh_password'] },
          { table: 'firewall', id: 3, credentials: ['<b>other</b>'] },
          { table: 'firewall', id: 4, credentials: ['ssh_password', 'other'] },
          { table: 'firewall', id: 5 },
          null,
        ]),
      ).to.deep.eq([{ table: 'firewall', id: 4, credentials: ['ssh_password'] }]);
    });

    it('should return an empty list for anything but an array', () => {
      expect(parseRemovedCredentials(undefined)).to.deep.eq([]);
      expect(parseRemovedCredentials({ table: 'firewall' })).to.deep.eq([]);
    });
  });
});
