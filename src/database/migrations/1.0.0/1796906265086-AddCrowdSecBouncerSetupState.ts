/*!
    Copyright 2026 SOLTECSIS SOLUCIONES TECNOLOGICAS, SLU
    https://soltecsis.com
    info@soltecsis.com

    This file is part of FWCloud (https://fwcloud.net).
    FWCloud is free software: you can redistribute it and/or modify
    it under the terms of the GNU Affero General Public License as published by
    the Free Software Foundation, either version 3 of the License, or
    (at your option) any later version.
*/

import { MigrationInterface, QueryRunner, TableColumn } from 'typeorm';

export class AddCrowdSecBouncerSetupState1796906265086 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.addColumn(
      'crowdsec_installation',
      new TableColumn({
        name: 'bouncer_setup_state',
        type: 'varchar',
        length: '16',
        isNullable: false,
        default: "'not_applicable'",
      }),
    );
    await queryRunner.addColumn(
      'crowdsec_installation',
      new TableColumn({
        name: 'bouncer_configured_backend',
        type: 'varchar',
        length: '16',
        isNullable: true,
      }),
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.dropColumn('crowdsec_installation', 'bouncer_configured_backend');
    await queryRunner.dropColumn('crowdsec_installation', 'bouncer_setup_state');
  }
}
