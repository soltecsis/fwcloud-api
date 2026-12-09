import { describeName, expect, playgroundPath, testSuite } from '../../mocha/global-setup';
import * as fs from 'fs';
import * as path from 'path';
import sinon from 'sinon';
import { EntityManager } from 'typeorm';
import db from '../../../src/database/database-manager';
import { CredentialMigrationWarning } from '../../../src/fwcloud-exporter/credentials/credential-migration-warnings';
import { DatabaseImporter } from '../../../src/fwcloud-exporter/database-importer/database-importer';
import { FwCloudExport, FwCloudImportResult } from '../../../src/fwcloud-exporter/fwcloud-export';
import { FwCloudExportService } from '../../../src/fwcloud-exporter/fwcloud-export.service';
import { HttpException } from '../../../src/fonaments/exceptions/http/http-exception';
import { Cluster } from '../../../src/models/firewall/Cluster';
import { FwCloud } from '../../../src/models/fwcloud/FwCloud';
import {
  Firewall,
  FirewallInstallCommunication,
  FirewallInstallProtocol,
} from '../../../src/models/firewall/Firewall';
import { User } from '../../../src/models/user/User';
import { IPSec } from '../../../src/models/vpn/ipsec/IPSec';
import { IPSecOption } from '../../../src/models/vpn/ipsec/ipsec-option.model';
import { Ca } from '../../../src/models/vpn/pki/Ca';
import { Crt } from '../../../src/models/vpn/pki/Crt';
import { WireGuard } from '../../../src/models/vpn/wireguard/WireGuard';
import { PSK_KEY_OPTION } from '../../../src/routes/vpn/ipsec/dto/store.dto';
import { Snapshot, SnapshotMetadata } from '../../../src/snapshots/snapshot';
import { SnapshotService } from '../../../src/snapshots/snapshot.service';
import StringHelper from '../../../src/utils/string.helper';
import { FwCloudFactory, FwCloudProduct } from '../../utils/fwcloud-factory';
import { createUser } from '../../utils/utils';

const utilsModel = require('../../../src/utils/utils.js');

type AddedCredentials = {
  cluster: Cluster;
  node: Firewall;
  ipsecPeer: IPSec;
  /** Plaintext credentials and their encrypted values, as stored by this console. */
  secrets: string[];
  ciphertexts: string[];
};

type CredentialsFixture = AddedCredentials & { fwc: FwCloudProduct };

/**
 * Stores credentials encrypted by this console in the FWCloud of the firewall: SSH credentials on
 * the firewall, keys on the WireGuard configs, an agent API key on the node of a new cluster, and
 * the PSK of a new IPsec client without server.
 */
async function addCredentials(
  manager: EntityManager,
  firewall: Firewall,
  wireGuards: WireGuard[],
): Promise<AddedCredentials> {
  const secrets: string[] = [];
  const ciphertexts: string[] = [];
  const encrypt = async (value: string): Promise<string> => {
    const encrypted: string = await utilsModel.encrypt(value);
    secrets.push(value);
    ciphertexts.push(encrypted);
    return encrypted;
  };

  await manager.getRepository(Firewall).update(firewall.id, {
    install_communication: FirewallInstallCommunication.SSH,
    install_port: 22,
    install_user: await encrypt(`user-${StringHelper.randomize(10)}`),
    install_pass: await encrypt(`pass-${StringHelper.randomize(10)}`),
  });

  const cluster: Cluster = await manager.getRepository(Cluster).save(
    manager.getRepository(Cluster).create({
      name: `cluster-${StringHelper.randomize(10)}`,
      fwCloudId: firewall.fwCloudId,
    }),
  );
  const node: Firewall = await manager.getRepository(Firewall).save(
    manager.getRepository(Firewall).create({
      name: `node-${StringHelper.randomize(10)}`,
      fwCloudId: firewall.fwCloudId,
      clusterId: cluster.id,
      fwmaster: 1,
      install_communication: FirewallInstallCommunication.Agent,
      install_protocol: FirewallInstallProtocol.HTTPS,
      install_port: 33033,
      install_user: '',
      install_pass: '',
      install_apikey: await encrypt(`key-${StringHelper.randomize(10)}`),
    }),
  );

  for (const wireGuard of wireGuards) {
    const keys = await WireGuard.generateKeyPair();
    await manager.getRepository(WireGuard).update(wireGuard.id, {
      public_key: await encrypt(keys.public_key),
      private_key: await encrypt(keys.private_key),
    });
  }

  const ipsecPeer: IPSec = await manager.getRepository(IPSec).save(
    manager.getRepository(IPSec).create({
      firewallId: firewall.id,
      crtId: null,
      parentId: null,
      type: 1,
      name: `peer-${StringHelper.randomize(10)}`,
      install_dir: '/etc/swanctl/conf.d',
      install_name: 'peer.conf',
    }),
  );
  await manager.getRepository(IPSecOption).save([
    manager.getRepository(IPSecOption).create({
      ipSecId: ipsecPeer.id,
      name: 'leftauth',
      arg: 'psk',
      order: 1,
      scope: 0,
    }),
    manager.getRepository(IPSecOption).create({
      ipSecId: ipsecPeer.id,
      name: PSK_KEY_OPTION,
      arg: await encrypt(`psk-${StringHelper.randomize(10)}`),
      order: 2,
      scope: 0,
    }),
  ]);

  return { cluster, node, ipsecPeer, secrets, ciphertexts };
}

/**
 * The FWCloud of FwCloudFactory with credentials on its firewall, its WireGuard server and two of
 * its clients ('WireGuard-Cli-3' has no keys), a cluster node and an IPsec client without server.
 */
async function makeFwCloudWithCredentials(manager: EntityManager): Promise<CredentialsFixture> {
  const fwc: FwCloudProduct = await new FwCloudFactory().make();
  const credentials: AddedCredentials = await addCredentials(manager, fwc.firewall, [
    fwc.wireguardServer,
    fwc.wireguardClients.get('WireGuard-Cli-1'),
    fwc.wireguardClients.get('WireGuard-Cli-2'),
  ]);
  return { fwc, ...credentials };
}

/**
 * A FWCloud with the same kinds of credentials that a snapshot can restore. Snapshots keep only
 * the IP objects and groups numbered from 100000 on, as users' are; the test database numbers the
 * ones of FwCloudFactory lower, so a restored factory FWCloud would still point to the source
 * objects and the restore could not remove the source FWCloud.
 */
async function makeRestorableFwCloudWithCredentials(
  manager: EntityManager,
): Promise<AddedCredentials & { fwCloud: FwCloud }> {
  const fwCloud: FwCloud = await manager
    .getRepository(FwCloud)
    .save(manager.getRepository(FwCloud).create({ name: StringHelper.randomize(10) }));
  const firewall: Firewall = await manager.getRepository(Firewall).save(
    manager.getRepository(Firewall).create({
      name: StringHelper.randomize(10),
      fwCloudId: fwCloud.id,
    }),
  );
  const ca: Ca = await manager
    .getRepository(Ca)
    .save(manager.getRepository(Ca).create({ fwCloudId: fwCloud.id, cn: 'CA', days: 1000 }));
  const crt: Crt = await manager.getRepository(Crt).save(
    manager.getRepository(Crt).create({
      caId: ca.id,
      cn: 'WireGuard-Server',
      type: 2,
      days: 365,
    }),
  );
  const wireGuard: WireGuard = await manager.getRepository(WireGuard).save(
    manager.getRepository(WireGuard).create({
      parentId: null,
      firewallId: firewall.id,
      crtId: crt.id,
      public_key: '',
      private_key: '',
    }),
  );
  return { fwCloud, ...(await addCredentials(manager, firewall, [wireGuard])) };
}

function listFiles(directory: string): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(directory, entry.name);
    return entry.isDirectory() ? listFiles(entryPath) : [entryPath];
  });
}

/** Returns which of the values appear in any file of the directory. */
function findValues(directory: string, values: string[]): string[] {
  const contents: string[] = listFiles(directory).map((file) => fs.readFileSync(file).toString());
  return values.filter((value) => contents.some((content) => content.includes(value)));
}

function readSnapshotData(snapshotPath: string): Record<string, any[]> {
  return JSON.parse(fs.readFileSync(path.join(snapshotPath, Snapshot.DATA_FILENAME)).toString());
}

function setSnapshotHash(snapshotPath: string, hash: string): void {
  const metadataPath: string = path.join(snapshotPath, Snapshot.METADATA_FILENAME);
  const metadata: SnapshotMetadata = JSON.parse(fs.readFileSync(metadataPath).toString());
  metadata.hash = hash;
  fs.writeFileSync(metadataPath, JSON.stringify(metadata, null, 2));
}

describe(describeName('FwCloudExport credentials Unit Tests'), () => {
  let manager: EntityManager;
  let fixture: CredentialsFixture;
  let user: User;
  let directory: string;
  let snapshotService: SnapshotService;
  let fwCloudExportService: FwCloudExportService;

  /** The stored credentials of a FWCloud, as encrypted values. */
  const storedCredentials = async (
    fwCloudId: number = fixture.fwc.fwcloud.id,
  ): Promise<Record<string, unknown>[][]> => {
    return Promise.all([
      manager.query(
        'SELECT id, install_user, install_pass, install_apikey FROM firewall WHERE fwcloud = ? ORDER BY id',
        [fwCloudId],
      ),
      manager.query(
        'SELECT W.id, W.public_key, W.private_key FROM wireguard W INNER JOIN firewall F ON F.id = W.firewall WHERE F.fwcloud = ? ORDER BY W.id',
        [fwCloudId],
      ),
      manager.query(
        'SELECT O.id, O.arg FROM ipsec_opt O INNER JOIN ipsec I ON I.id = O.ipsec INNER JOIN firewall F ON F.id = I.firewall WHERE F.fwcloud = ? AND O.name = ? ORDER BY O.id',
        [fwCloudId, PSK_KEY_OPTION],
      ),
    ]);
  };

  /** The stored credentials of a FWCloud that still hold a value. */
  const configuredCredentials = async (fwCloudId: number): Promise<unknown[]> =>
    (await storedCredentials(fwCloudId))
      .flat()
      .flatMap(({ id, ...values }) => Object.values(values))
      .filter((value) => value !== null && value !== '');

  /** Exports the fixture FWCloud into the directory of the test. */
  const exportFixture = (): Promise<FwCloudExport> =>
    FwCloudExport.create(directory, fixture.fwc.fwcloud, user);

  const createSnapshot = (fwCloud: FwCloud): Promise<Snapshot> =>
    Snapshot.create(snapshotService.config.data_dir, fwCloud);

  before(async () => {
    manager = db.getSource().manager;
    snapshotService = await testSuite.app.getService<SnapshotService>(SnapshotService.name);
    fwCloudExportService = await testSuite.app.getService<FwCloudExportService>(
      FwCloudExportService.name,
    );
    fixture = await makeFwCloudWithCredentials(manager);
    user = await createUser({ role: 1 });
  });

  beforeEach(() => {
    directory = path.join(playgroundPath, StringHelper.randomize(10));
  });

  describe('export', () => {
    it('should leave the console-encrypted credentials out of the export file', async () => {
      const fwCloudExport: FwCloudExport = await fwCloudExportService.create(
        fixture.fwc.fwcloud,
        user,
      );
      const unzipped: FwCloudExport = await FwCloudExport.loadCompressed(fwCloudExport.exportPath);

      expect(findValues(unzipped.path, [...fixture.secrets, ...fixture.ciphertexts])).to.be.empty;
    });

    it('should keep the rest of the configuration of the affected resources', async () => {
      const fwCloudExport: FwCloudExport = await exportFixture();
      const data = readSnapshotData(
        path.join(fwCloudExport.path, FwCloudExport.FWCLOUD_DATA_DIRECTORY),
      );

      expect(data.firewall.find((row) => row.id === fixture.fwc.firewall.id)).to.include({
        install_communication: FirewallInstallCommunication.SSH,
        install_port: 22,
        install_user: null,
        install_pass: null,
      });
      expect(data.firewall.find((row) => row.id === fixture.node.id)).to.include({
        clusterId: fixture.cluster.id,
        install_communication: FirewallInstallCommunication.Agent,
        install_protocol: FirewallInstallProtocol.HTTPS,
        install_port: 33033,
        install_apikey: null,
      });
      expect(data.wireguard.find((row) => row.id === fixture.fwc.wireguardServer.id)).to.include({
        firewallId: fixture.fwc.firewall.id,
        crtId: fixture.fwc.wireguardServer.crtId,
        public_key: '',
        private_key: '',
      });
      expect(data.ipsec.find((row) => row.id === fixture.ipsecPeer.id)).to.include({
        type: 1,
        name: fixture.ipsecPeer.name,
      });
      expect(
        data.ipsec_opt
          .filter((row) => row.ipSecId === fixture.ipsecPeer.id)
          .map(({ name, arg }) => ({ name, arg })),
      ).to.have.deep.members([
        { name: 'leftauth', arg: 'psk' },
        { name: PSK_KEY_OPTION, arg: '' },
      ]);
    });

    it('should list the configured credentials it omitted', async () => {
      const fwCloudExport: FwCloudExport = await exportFixture();
      const { omitted } = JSON.parse(
        fs
          .readFileSync(path.join(fwCloudExport.path, FwCloudExport.OMITTED_CREDENTIALS_FILENAME))
          .toString(),
      );

      expect(omitted).to.have.deep.members([
        {
          table: 'firewall',
          id: fixture.fwc.firewall.id,
          credentials: ['ssh_username', 'ssh_password'],
        },
        { table: 'firewall', id: fixture.node.id, credentials: ['agent_api_key'] },
        { table: 'wireguard', id: fixture.fwc.wireguardServer.id, credentials: ['wireguard_keys'] },
        {
          table: 'wireguard',
          id: fixture.fwc.wireguardClients.get('WireGuard-Cli-1').id,
          credentials: ['wireguard_keys'],
        },
        {
          table: 'wireguard',
          id: fixture.fwc.wireguardClients.get('WireGuard-Cli-2').id,
          credentials: ['wireguard_keys'],
        },
        { table: 'ipsec', id: fixture.ipsecPeer.id, credentials: ['ipsec_psk'] },
      ]);
    });

    it('should omit the credentials from the snapshot copies and keep the original snapshots', async () => {
      const snapshot: Snapshot = await createSnapshot(fixture.fwc.fwcloud);

      const fwCloudExport: FwCloudExport = await exportFixture();

      const copyPath: string = path.join(
        fwCloudExport.path,
        FwCloudExport.SNAPSHOTS_DIRECTORY,
        snapshot.id.toString(),
      );
      expect(findValues(copyPath, [...fixture.secrets, ...fixture.ciphertexts])).to.be.empty;
      expect(findValues(snapshot.path, fixture.ciphertexts)).to.have.members(fixture.ciphertexts);
    });

    it('should not change the credentials of the exported FWCloud', async () => {
      const credentialsBefore: unknown[] = await storedCredentials();

      await exportFixture();

      expect(await storedCredentials()).to.deep.eq(credentialsBefore);
    });
  });

  describe('import', () => {
    /** The warnings expected for the fixture, with the ids the import gave its resources. */
    const expectedWarnings = async (
      fwCloud: FwCloud,
      reason: CredentialMigrationWarning['reason'],
    ): Promise<CredentialMigrationWarning[]> => {
      const firewall = await manager
        .getRepository(Firewall)
        .findOneByOrFail({ fwCloudId: fwCloud.id, name: fixture.fwc.firewall.name });
      const node = await manager
        .getRepository(Firewall)
        .findOneByOrFail({ fwCloudId: fwCloud.id, name: fixture.node.name });
      const cluster = await manager
        .getRepository(Cluster)
        .findOneByOrFail({ fwCloudId: fwCloud.id, name: fixture.cluster.name });
      const ipsecPeer = await manager
        .getRepository(IPSec)
        .findOneByOrFail({ firewallId: firewall.id, name: fixture.ipsecPeer.name });
      const firewallReference = { type: 'firewall', id: firewall.id, name: firewall.name };
      const wireGuardWarning = async (cn: string): Promise<CredentialMigrationWarning> => {
        const [{ id }] = await manager.query(
          'SELECT W.id FROM wireguard W INNER JOIN crt C ON C.id = W.crt WHERE W.firewall = ? AND C.cn = ?',
          [firewall.id, cn],
        );
        return {
          reason,
          type: 'wireguard',
          id,
          name: cn,
          parent: firewallReference,
          credentials: ['wireguard_keys'],
        };
      };

      return [
        {
          reason,
          ...firewallReference,
          credentials: ['ssh_username', 'ssh_password'],
        },
        {
          reason,
          type: 'cluster_node',
          id: node.id,
          name: node.name,
          parent: { type: 'cluster', id: cluster.id, name: cluster.name },
          credentials: ['agent_api_key'],
        },
        await wireGuardWarning(fixture.fwc.crts.get('Wireguard-Server').cn),
        await wireGuardWarning(fixture.fwc.crts.get('WireGuard-Cli-1').cn),
        await wireGuardWarning(fixture.fwc.crts.get('WireGuard-Cli-2').cn),
        {
          reason,
          type: 'ipsec',
          id: ipsecPeer.id,
          name: ipsecPeer.name,
          parent: firewallReference,
          credentials: ['ipsec_psk'],
        },
      ];
    };

    /**
     * Turns an export into one made before credentials were omitted: its data includes them and it
     * has no list of omitted credentials.
     */
    const makeLegacyExport = async (fwCloudExport: FwCloudExport): Promise<void> => {
      const snapshot: Snapshot = await createSnapshot(fixture.fwc.fwcloud);
      fs.copyFileSync(
        path.join(snapshot.path, Snapshot.DATA_FILENAME),
        path.join(fwCloudExport.path, FwCloudExport.FWCLOUD_DATA_DIRECTORY, Snapshot.DATA_FILENAME),
      );
      fs.rmSync(path.join(fwCloudExport.path, FwCloudExport.OMITTED_CREDENTIALS_FILENAME));
    };

    it('should import the omitted credentials as not configured and warn about them', async () => {
      const fwCloudExport: FwCloudExport = await exportFixture();

      const { fwCloud, migrationWarnings }: FwCloudImportResult = await fwCloudExport.import();

      expect(await configuredCredentials(fwCloud.id)).to.be.empty;
      expect(migrationWarnings).to.have.deep.members(
        await expectedWarnings(fwCloud, 'omitted_from_export'),
      );
    });

    it('should drop credentials encrypted by another console before persisting them', async () => {
      const fwCloudExport: FwCloudExport = await exportFixture();
      await makeLegacyExport(fwCloudExport);
      setSnapshotHash(
        path.join(fwCloudExport.path, FwCloudExport.FWCLOUD_DATA_DIRECTORY),
        'other-console',
      );
      // The data the importer hands over to be persisted, as it is when the first table is.
      let persistedData: string = null;
      const terraform = (DatabaseImporter.prototype as any).handleTableResultTerraform;
      const persist = sinon
        .stub(DatabaseImporter.prototype as any, 'handleTableResultTerraform')
        .callsFake(function (...args: any[]) {
          persistedData ??= JSON.stringify(args[3].getAll());
          return terraform.apply(this, args);
        });

      try {
        const { fwCloud, migrationWarnings }: FwCloudImportResult = await fwCloudExport.import();

        expect(persistedData).to.include(fixture.fwc.firewall.name);
        expect(fixture.ciphertexts.filter((value) => persistedData.includes(value))).to.be.empty;
        expect(await configuredCredentials(fwCloud.id)).to.be.empty;
        expect(migrationWarnings).to.have.deep.members(
          await expectedWarnings(fwCloud, 'incompatible_encryption_key'),
        );
      } finally {
        persist.restore();
      }
    });

    it('should keep the credentials of a legacy export made by this console', async () => {
      const fwCloudExport: FwCloudExport = await exportFixture();
      await makeLegacyExport(fwCloudExport);

      const { fwCloud, migrationWarnings }: FwCloudImportResult = await fwCloudExport.import();

      expect(await configuredCredentials(fwCloud.id)).to.have.members(fixture.ciphertexts);
      expect(migrationWarnings).to.be.empty;
    });

    it('should not warn about FWClouds without credentials', async () => {
      const bare: FwCloud = await manager
        .getRepository(FwCloud)
        .save(manager.getRepository(FwCloud).create({ name: StringHelper.randomize(10) }));
      const fwCloudExport: FwCloudExport = await FwCloudExport.create(directory, bare, user);

      expect((await fwCloudExport.import()).migrationWarnings).to.be.empty;
    });
  });

  describe('import into another console', () => {
    let sourceSecret: string;
    let imported: FwCloud;
    let firewall: Firewall;

    beforeEach(async () => {
      sourceSecret = testSuite.app.config.get('crypt.secret');
      const fwCloudExport: FwCloudExport = await exportFixture();
      testSuite.app.config.set('crypt.secret', `destination-${StringHelper.randomize(20)}`);
      imported = (await fwCloudExport.import()).fwCloud;
      firewall = await manager
        .getRepository(Firewall)
        .findOneByOrFail({ fwCloudId: imported.id, name: fixture.fwc.firewall.name });
    });

    afterEach(() => {
      testSuite.app.config.set('crypt.secret', sourceSecret);
    });

    it('should open the imported resources and require their credentials to install them', async () => {
      const [firewallRow] = await manager.query('SELECT * FROM firewall WHERE id = ?', [
        firewall.id,
      ]);
      const [{ id: wireGuardServerId }] = await manager.query(
        'SELECT W.id FROM wireguard W INNER JOIN crt C ON C.id = W.crt WHERE W.firewall = ? AND C.cn = ?',
        [firewall.id, fixture.fwc.crts.get('Wireguard-Server').cn],
      );
      const ipsecPeer: IPSec = await manager
        .getRepository(IPSec)
        .findOneByOrFail({ firewallId: firewall.id, name: fixture.ipsecPeer.name });

      expect(await utilsModel.decryptFirewallData(firewallRow)).to.include({
        install_user: null,
        install_pass: null,
      });
      expect(await WireGuard.getCfg(db.getQuery(), wireGuardServerId)).to.include({
        public_key: '',
        private_key: '',
      });
      const ipsecOptions: IPSecOption[] = (await IPSec.getCfg(db.getQuery(), ipsecPeer.id)).options;
      expect(ipsecOptions.find((option) => option.name === PSK_KEY_OPTION)).to.include({ arg: '' });

      await expect(firewall.getCommunication()).to.be.rejectedWith(
        HttpException,
        `SSH credentials are required to connect to firewall '${firewall.name}'`,
      );
      await expect(WireGuard.dumpCfg(db.getQuery(), wireGuardServerId)).to.be.rejectedWith(
        HttpException,
        `The WireGuard keys of '${fixture.fwc.crts.get('Wireguard-Server').cn}' are not configured`,
      );
      await expect(
        IPSec.getClientWithoutServerSecretsData(db.getQuery(), firewall.id),
      ).to.be.rejectedWith(
        HttpException,
        `The PSK of IPsec configuration '${fixture.ipsecPeer.name}' is not configured`,
      );
    });

    it('should decrypt the credentials configured again with the key of the destination console', async () => {
      await manager.getRepository(Firewall).update(firewall.id, {
        install_user: await utilsModel.encrypt('new-user'),
        install_pass: await utilsModel.encrypt('new-pass'),
      });

      const [firewallRow] = await manager.query('SELECT * FROM firewall WHERE id = ?', [
        firewall.id,
      ]);
      expect(await utilsModel.decryptFirewallData(firewallRow)).to.include({
        install_user: 'new-user',
        install_pass: 'new-pass',
      });
    });
  });

  describe('snapshot restore', () => {
    let source: AddedCredentials & { fwCloud: FwCloud };

    beforeEach(async () => {
      source = await makeRestorableFwCloudWithCredentials(manager);
    });

    it('should keep the credentials of a snapshot made by this console', async () => {
      const snapshot: Snapshot = await createSnapshot(source.fwCloud);

      const restored: FwCloud = await snapshot.restore();

      expect(await configuredCredentials(restored.id)).to.have.members(source.ciphertexts);
    });

    it('should drop the credentials of a snapshot encrypted by another console', async () => {
      const created: Snapshot = await createSnapshot(source.fwCloud);
      setSnapshotHash(created.path, 'other-console');

      const restored: FwCloud = await (await Snapshot.load(created.path)).restore();

      expect(await configuredCredentials(restored.id)).to.be.empty;
    });
  });
});
