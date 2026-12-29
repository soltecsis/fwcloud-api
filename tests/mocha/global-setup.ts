/*!
    Copyright 2019 SOLTECSIS SOLUCIONES TECNOLOGICAS, SLU
    https://soltecsis.com
    info@soltecsis.com


    This file is part of FWCloud (https://fwcloud.net).

    FWCloud is free software: you can redistribute it and/or modify
    it under the terms of the GNU Affero General Public License as published by
    the Free Software Foundation, either version 3 of the License, or
    (at your option) any later version.

    FWCloud is distributed in the hope that it will be useful,
    but WITHOUT ANY WARRANTY; without even the implied warranty of
    MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
    GNU General Public License for more details.

    You should have received a copy of the GNU General Public License
    along with FWCloud.  If not, see <https://www.gnu.org/licenses/>.
*/

import * as chai from 'chai';
import ChaiAsPromised from 'chai-as-promised';
import ChaiJsonSchema from 'chai-json-schema-ajv';
import { Application } from '../../src/Application';
import { DatabaseService } from '../../src/database/database.service';
import * as fse from 'fs-extra';
import * as path from 'path';
import StringHelper from '../../src/utils/string.helper';
import { DatabaseReset } from '../utils/database-reset';

chai.should();
chai.use(ChaiAsPromised);
chai.use(ChaiJsonSchema);

export const expect = chai.expect;

export const playgroundPath: string = path.join(process.cwd(), 'tests', 'playground');

export class TestSuite {
  public app: Application;
  private databaseReset = new DatabaseReset();

  public async runApplication(): Promise<Application> {
    if (this.app) {
      await this.app.close();
    }

    this.app = await Application.run();
    return this.app;
  }

  public async resetDatabaseData(options: { rebuildSchema?: boolean } = {}): Promise<void> {
    if (!this.app) {
      await this.runApplication();
    }

    if (this.app) {
      const dbService: DatabaseService = await this.app.getService<DatabaseService>(
        DatabaseService.name,
      );

      await this.databaseReset.reset(dbService, options.rebuildSchema);
      this.resetReplicationProfileTemplates();
    }
  }

  /**
   * Replication profile templates are files kept outside the playground. They
   * are data a reset restores, as the users that own them: only the shipped
   * built-in templates remain.
   */
  private resetReplicationProfileTemplates(): void {
    const { builtin_dir, data_dir } = this.app.config.get('replication_profiles');
    const shipped = path.resolve('config', 'templates');
    fse.emptyDirSync(data_dir);
    fse.emptyDirSync(builtin_dir);
    for (const file of fse.readdirSync(shipped)) {
      if (file.endsWith('.json')) {
        fse.copyFileSync(path.join(shipped, file), path.join(builtin_dir, file));
      }
    }
  }

  public async closeApplication(): Promise<void> {
    if (this.app) {
      await this.app.close();
      this.app = null;
    }
  }
}

export const testSuite: TestSuite = new TestSuite();

export const describeName = (comment?: string): string => {
  return comment ? _getCallerFile() + ' - ' + comment : _getCallerFile();
};

function _getCallerFile(): string {
  try {
    const e = new Error();
    const regex = /\((.*):(\d+):(\d+)\)$/;
    const match = regex.exec(e.stack.split('\n')[3]);
    const relative_path: string = StringHelper.after(
      path.join(process.cwd(), 'dist', '/'),
      match[1],
    );
    return relative_path;
  } catch (err) {
    return 'undefined';
  }
}

before(async () => {
  await testSuite.runApplication();
  await testSuite.resetDatabaseData({ rebuildSchema: true });
});

async function emptyPlayground(): Promise<void> {
  const maxAttempts = 5;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      fse.emptyDirSync(playgroundPath);
      return;
    } catch (err) {
      // The application logger can write into playground/logs while the tree
      // is being removed, leaving a directory non-empty again. Retrying
      // re-walks the tree and removes any files created mid-deletion.
      if (attempt === maxAttempts || !['ENOTEMPTY', 'EBUSY', 'EPERM'].includes(err.code)) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, 100 * attempt));
    }
  }
}

beforeEach(async () => {
  await emptyPlayground();
  testSuite.app.generateDirectories();
});

after(async () => {
  await testSuite.closeApplication();
});
