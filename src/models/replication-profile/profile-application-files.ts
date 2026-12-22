import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import type { QueryRunner } from 'typeorm';
import config from '../../config/config';
import { PathHelper } from '../../utils/path-helpers';
import type {
  ProfileApplicationStatus,
  ProfileApplicationResource,
} from './profile-application-resources';

const marker = '.fwcloud-profile-owner';
export const PKI_DIRECTORY = 'ca_directory';

async function exists(directory: string): Promise<boolean> {
  try {
    await fs.lstat(directory);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

/** Directory names are derived only from server-generated ownership data. */
export class ProfileApplicationFiles {
  constructor(
    private readonly operation: ProfileApplicationStatus,
    private readonly owner: string,
  ) {}

  private async paths(id: number) {
    const parent = await PathHelper.dataDirectory(
      config.get('pki').data_dir,
      this.operation.fwCloudId,
    );
    return {
      parent,
      staged: await PathHelper.dataDirectory(parent, `.profile-${this.owner}-${id}`),
      destination: await PathHelper.dataDirectory(parent, id),
    };
  }

  async stage(id: number, checkpoint: () => Promise<void>): Promise<string> {
    const { parent, staged, destination } = await this.paths(id);
    if ((await exists(destination)) || (await exists(staged))) {
      throw new Error(`CA ${id} already has a PKI directory.`);
    }
    await checkpoint();
    await fs.mkdir(parent, { recursive: true });
    await fs.mkdir(staged, { mode: 0o700 });
    return staged;
  }

  async publish(): Promise<void> {
    for (const resource of this.operation.resources) {
      if (resource.type !== PKI_DIRECTORY || typeof resource.id !== 'number') continue;
      const { staged, destination } = await this.paths(resource.id);
      if (await exists(destination))
        throw new Error(`CA ${resource.id} already has a PKI directory.`);
      await fs.writeFile(join(staged, marker), this.owner, { flag: 'wx', mode: 0o600 });
      await fs.rename(staged, destination);
    }
  }

  async remove(runner: QueryRunner, resource: ProfileApplicationResource): Promise<void> {
    const id = resource.id;
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1)
      throw new Error('Invalid CA identifier.');
    const { staged, destination } = await this.paths(id);
    if (await exists(staged)) {
      await fs.rm(staged, { recursive: true, force: true });
    } else if (await exists(destination)) {
      // A CA ID may have been reused. Never delete a live CA or a directory
      // whose ownership cannot be proved after a crash or a manual change.
      const [ca] = await runner.query('SELECT id FROM ca WHERE id = ? AND fwcloud = ?', [
        id,
        this.operation.fwCloudId,
      ]);
      if (ca) throw new Error(`CA ${id} depends on this PKI directory.`);
      const owner = await fs.readFile(join(destination, marker), 'utf8').catch(() => null);
      if (owner !== this.owner) throw new Error(`Cannot verify ownership of CA ${id} files.`);
      // Move first so an interrupted recursive delete can be retried even if
      // it already removed the marker.
      await fs.rename(destination, staged);
      await fs.rm(staged, { recursive: true, force: true });
    }
    if (await exists(staged)) throw new Error(`CA ${id} files are still present.`);
  }
}
