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

import { describeName, testSuite, expect } from '../../mocha/global-setup';
import { AbstractApplication } from '../../../src/fonaments/abstract-application';
import { DatabaseService } from '../../../src/database/database.service';
import { DataSource, Migration } from 'typeorm';

let app: AbstractApplication;
let databaseService: DatabaseService;

describe(describeName('Database Service tests'), () => {
  beforeEach(async () => {
    app = testSuite.app;
    databaseService = await app.getService<DatabaseService>(DatabaseService.name);
  });

  it('uses UTC for new and reused connections and preserves SQL date and time values', async () => {
    const source = databaseService.dataSource;
    const runners = [source.createQueryRunner(), source.createQueryRunner()];

    try {
      const sessionSql = `SELECT CONNECTION_ID() AS id, @@session.time_zone AS timeZone,
                                 NOW(3) = UTC_TIMESTAMP(3) AS usesUtc`;
      const sessions = await Promise.all(runners.map((runner) => runner.query(sessionSql)));
      const ids = sessions.map(([session]) => session.id);
      expect(ids[0]).not.to.equal(ids[1]);
      for (const [session] of sessions) {
        expect(session.timeZone).to.equal('+00:00');
        expect(Number(session.usesUtc)).to.equal(1);
      }

      await Promise.all(runners.map((runner) => runner.release()));
      const [reused] = await source.query(sessionSql);
      expect(ids).to.include(reused.id);
      expect(reused.timeZone).to.equal('+00:00');

      const instant = new Date('2026-03-29T02:30:00.123Z');
      const [dates] = await source.query(
        `SELECT CAST('2026-03-29 02:30:00.123' AS DATETIME(3)) AS instant,
                CAST(? AS CHAR) AS boundDate, CAST(NULL AS DATETIME) AS missingDate,
                CAST('2026-03-29' AS DATE) AS calendarDate, CAST('02:30:00' AS TIME) AS clockTime`,
        [instant],
      );
      expect(dates).to.deep.equal({
        instant,
        boundDate: '2026-03-29 02:30:00.123',
        missingDate: null,
        calendarDate: '2026-03-29',
        clockTime: '02:30:00',
      });
    } finally {
      await Promise.all(runners.map((runner) => runner.release()));
    }
  });

  describe('getAppliedMigrations()', async () => {
    let dataSource: DataSource;

    beforeEach(async () => {
      dataSource = databaseService.dataSource;
    });

    it('should return all migrations', async () => {
      const migrations = (await dataSource.query('SELECT * from migrations ORDER BY id DESC')).map(
        (row: any) => {
          return {
            id: row.id,
            timestamp: parseInt(row.timestamp),
            name: row.name,
          };
        },
      );

      const executedMigrations = (await databaseService.getExecutedMigrations()).map(
        (migration: Migration) => {
          return {
            id: migration.id,
            timestamp: migration.timestamp,
            name: migration.name,
          };
        },
      );

      expect(executedMigrations).to.be.deep.eq(migrations);
    });
  });

  describe('rollbackMigrations()', () => {
    after(async () => {
      await testSuite.resetDatabaseData({ rebuildSchema: true });
    });

    it('should rollback multiple migrations', async () => {
      const migrations: Migration[] = await databaseService.getExecutedMigrations();

      await databaseService.rollbackMigrations(3);

      expect((await databaseService.getExecutedMigrations()).length).to.be.deep.eq(
        migrations.length - 3,
      );

      await databaseService.runMigrations();
    });
  });
});
