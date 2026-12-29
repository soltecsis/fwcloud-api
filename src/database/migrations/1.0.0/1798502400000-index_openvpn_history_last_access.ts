import type { QueryError } from 'mysql2';
import { MigrationInterface, QueryFailedError, QueryRunner } from 'typeorm';

const table = 'openvpn_status_history';
const index = 'IDX_openvpn_history_last_access';

export class IndexOpenvpnHistoryLastAccess1798502400000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    try {
      await queryRunner.query(
        `ALTER TABLE ${table} ADD INDEX ${index} (openvpn_server_id, name, connected_at_timestamp)`,
      );
    } catch (error) {
      if (!(error instanceof QueryFailedError)) throw error;
      const { code } = error.driverError as QueryError;
      if (code !== 'ER_TOO_LONG_KEY' && code !== 'ER_INDEX_COLUMN_TOO_LONG') throw error;

      await queryRunner.query(
        `ALTER TABLE ${table} ADD INDEX ${index} (openvpn_server_id, name, connected_at_timestamp)`,
      );
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE ${table} DROP INDEX ${index}`);
  }
}
