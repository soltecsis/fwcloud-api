import { FwCloud } from '../models/fwcloud/FwCloud';
import * as uuid from 'uuid';
import * as path from 'path';
import * as fs from 'fs';
import { FSHelper } from '../utils/fs-helper';
import { Snapshot } from '../snapshots/snapshot';
import archiver from 'archiver';
import yauzl from 'yauzl';
import { DatabaseImporter } from './database-importer/database-importer';
import moment from 'moment';
import { User } from '../models/user/User';
import { Responsable } from '../fonaments/contracts/responsable';
import { SnapshotNotCompatibleException } from '../snapshots/exceptions/snapshot-not-compatible.exception';
import { Zip } from '../utils/zip';
import { EventEmitter } from 'typeorm/platform/PlatformTools';
import {
  RemovedCredentials,
  parseRemovedCredentials,
  removeNonPortableCredentials,
} from './credentials/non-portable-credentials';
import {
  CredentialMigrationReason,
  CredentialMigrationWarning,
  buildCredentialMigrationWarnings,
} from './credentials/credential-migration-warnings';
import { ExporterResultData } from './database-exporter/exporter-result';
import { clearFwCloudSessionLock } from './clear-fwcloud-session-lock';

export type FwCloudImportResult = {
  fwCloud: FwCloud;
  /** Imported resources whose credentials were removed or regenerated. */
  migrationWarnings: CredentialMigrationWarning[];
};

export class FwCloudExport implements Responsable {
  static FWCLOUD_DATA_DIRECTORY = 'fwcloud';
  static SNAPSHOTS_DIRECTORY = 'snapshots';
  /** Lists the configured credentials the export left out. Legacy exports do not have it. */
  static OMITTED_CREDENTIALS_FILENAME = 'omitted-credentials.json';

  protected _id: string;
  protected _path: string;
  protected _loaded: boolean;
  protected _timestamp: number;
  protected _fwCloud: FwCloud;
  protected _user: User;

  protected constructor(id: string, directory: string) {
    this._id = id;
    this._path = path.join(directory, id);
    this._loaded = false;
  }

  toResponse(): object {
    return {
      id: this._id,
      timestamp: this._timestamp,
      fwcloud_id: this._fwCloud.id,
      user_id: this._user.id,
    };
  }

  get id(): string {
    return this._id;
  }

  get path(): string {
    return this._path;
  }

  get exportPath(): string {
    return `${this._path}.fwcloud`;
  }

  get loaded(): boolean {
    return this._loaded;
  }

  get timestamp(): number {
    return this._timestamp;
  }

  /**
   * Generates a fwcloud export directory
   *
   * @param fwCloud
   * @param user
   */
  public async save(fwCloud: FwCloud, user: User): Promise<void> {
    this._timestamp = moment().valueOf();
    this._fwCloud = fwCloud;
    this._user = user;

    FSHelper.mkdirSync(this._path);

    const snapshot: Snapshot = await Snapshot.create(this._path, this._fwCloud);
    const exportedSnapshotPath: string = path.join(
      this._path,
      FwCloudExport.FWCLOUD_DATA_DIRECTORY,
    );
    await FSHelper.copy(snapshot.path, exportedSnapshotPath);
    await FSHelper.remove(path.dirname(snapshot.path));

    const omitted: RemovedCredentials[] = FwCloudExport.sanitizeSnapshotCopy(exportedSnapshotPath);
    fs.writeFileSync(
      path.join(this._path, FwCloudExport.OMITTED_CREDENTIALS_FILENAME),
      JSON.stringify({ omitted }, null, 2),
    );

    await this.copyFwCloudSnapshots(this._fwCloud);
  }

  /**
   * Clears the console's session lock and encrypted credentials from a snapshot copy.
   * Returns the credentials that held a value.
   */
  protected static sanitizeSnapshotCopy(snapshotPath: string): RemovedCredentials[] {
    const dataPath: string = path.join(snapshotPath, Snapshot.DATA_FILENAME);
    if (!FSHelper.fileExistsSync(dataPath)) {
      return [];
    }

    const data: ExporterResultData = JSON.parse(fs.readFileSync(dataPath).toString());
    clearFwCloudSessionLock(data);
    const removed: RemovedCredentials[] = removeNonPortableCredentials(data);
    fs.writeFileSync(dataPath, JSON.stringify(data, null, 2));

    return removed;
  }

  /**
   * Generates a compressed version of the export directory in the same path but fwcloud extension
   */
  public compress(): Promise<void> {
    return Zip.zip(this._path, this.exportPath);
  }

  /**
   * Imports a fwcloud
   */
  public async import(
    eventEmitter: EventEmitter = new EventEmitter(),
  ): Promise<FwCloudImportResult> {
    const importer: DatabaseImporter = new DatabaseImporter(eventEmitter);

    const snapshot: Snapshot = await Snapshot.load(
      path.join(this._path, FwCloudExport.FWCLOUD_DATA_DIRECTORY),
    );

    if (!snapshot.compatible) {
      throw new SnapshotNotCompatibleException(snapshot);
    }

    const omitted: RemovedCredentials[] = this.readOmittedCredentials();
    const fwCloud: FwCloud = await importer.import(snapshot);

    await FSHelper.copyDirectoryIfExists(
      path.join(this._path, FwCloudExport.SNAPSHOTS_DIRECTORY),
      fwCloud.getSnapshotDirectoryPath(),
    );

    const exportedData: ExporterResultData = snapshot.data.getAll();
    const importedId = (table: string, id: number): number =>
      importer.mapper.getMappedId(table, 'id', id);
    const removed = importer.removedCredentials;
    const regenerated = importer.regeneratedWireGuardIds;
    const unreported = new Set(regenerated);
    for (const { table, id, credentials } of [...omitted, ...removed]) {
      if (table === 'wireguard' && credentials.includes('wireguard_keys')) unreported.delete(id);
    }
    const missing: RemovedCredentials[] = Array.from(unreported, (id) => ({
      table: 'wireguard',
      id,
      credentials: ['wireguard_keys'],
    }));
    const buildWarnings = (entries: RemovedCredentials[], reason: CredentialMigrationReason) =>
      buildCredentialMigrationWarnings(entries, reason, exportedData, importedId, regenerated);

    return {
      fwCloud,
      migrationWarnings: [
        ...buildWarnings(omitted, 'omitted_from_export'),
        ...buildWarnings(removed, 'incompatible_encryption_key'),
        ...buildWarnings(missing, 'missing_from_export'),
      ],
    };
  }

  /** The credentials the export omitted. Legacy exports, which did not omit them, have none. */
  protected readOmittedCredentials(): RemovedCredentials[] {
    const filePath: string = path.join(this._path, FwCloudExport.OMITTED_CREDENTIALS_FILENAME);
    if (!FSHelper.fileExistsSync(filePath)) {
      return [];
    }

    return parseRemovedCredentials(JSON.parse(fs.readFileSync(filePath).toString())?.omitted);
  }

  public static async load(exportPath: string): Promise<FwCloudExport> {
    const fwCloudExport: FwCloudExport = new FwCloudExport(
      path.basename(exportPath),
      path.dirname(exportPath),
    );
    fwCloudExport._loaded = true;

    return fwCloudExport;
  }

  public static loadCompressed(compressedFilePath: string): Promise<FwCloudExport> {
    return new Promise<FwCloudExport>((resolve, reject) => {
      const destinationPath: string = path.join(
        path.dirname(compressedFilePath),
        path.basename(compressedFilePath.replace('.fwcloud', '')),
      );

      Zip.unzip(compressedFilePath, destinationPath)
        .then(async (_) => {
          return resolve(await FwCloudExport.load(destinationPath));
        })
        .catch((err) => {
          reject(err);
        });
    });
  }

  public static async create(
    directory: string,
    fwCloud: FwCloud,
    user: User,
  ): Promise<FwCloudExport> {
    const id: string = uuid.v1();
    const fwCloudExport: FwCloudExport = new FwCloudExport(id, directory);
    await fwCloudExport.save(fwCloud, user);
    return fwCloudExport;
  }

  protected async copyFwCloudSnapshots(fwCloud: FwCloud): Promise<void> {
    if (FSHelper.directoryExistsSync(fwCloud.getSnapshotDirectoryPath())) {
      const snapshotPaths: Array<string> = await FSHelper.directories(
        fwCloud.getSnapshotDirectoryPath(),
      );

      for (let i = 0; i < snapshotPaths.length; i++) {
        const snapshotPath: string = snapshotPaths[i];
        const destination: string = path.join(
          this._path,
          FwCloudExport.SNAPSHOTS_DIRECTORY,
          path.basename(snapshotPath),
        );

        await FSHelper.copy(snapshotPath, destination);
        FwCloudExport.sanitizeSnapshotCopy(destination);
      }
    }
  }
}
