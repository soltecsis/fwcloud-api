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
import request = require('supertest');
import { _URL } from '../../../src/fonaments/http/router/router.service';
import { FwCloud } from '../../../src/models/fwcloud/FwCloud';
import StringHelper from '../../../src/utils/string.helper';
import { EntityManager } from 'typeorm';
import { User } from '../../../src/models/user/User';
import { createUser, generateSession, attachSession, sleep } from '../../utils/utils';
import { Application } from '../../../src/Application';
import { FwCloudExport } from '../../../src/fwcloud-exporter/fwcloud-export';
import { FwCloudExportService } from '../../../src/fwcloud-exporter/fwcloud-export.service';
import * as fs from 'fs-extra';
import * as path from 'path';
import { Snapshot } from '../../../src/snapshots/snapshot';
import sinon from 'sinon';
import db from '../../../src/database/database-manager';
import { Firewall } from '../../../src/models/firewall/Firewall';
import { DatabaseImporter } from '../../../src/fwcloud-exporter/database-importer/database-importer';

const utilsModel = require('../../../src/utils/utils.js');

describe(describeName('FwCloudExport E2E Tests'), () => {
  let app: Application;
  let fwCloud: FwCloud;
  let fwCloudExportService: FwCloudExportService;
  let adminUser: User;
  let adminUserSessionId: string;
  let regularUser: User;
  let regularUserSessionId: string;

  let manager: EntityManager;

  before(async () => {
    app = testSuite.app;
    manager = db.getSource().manager;

    fwCloud = await manager.getRepository(FwCloud).save(
      manager.getRepository(FwCloud).create({
        name: StringHelper.randomize(10),
      }),
    );

    fwCloudExportService = await app.getService<FwCloudExportService>(FwCloudExportService.name);
  });

  beforeEach(async () => {
    regularUser = await createUser({ role: 0 });
    regularUserSessionId = generateSession(regularUser);

    adminUser = await createUser({ role: 1 });
    adminUserSessionId = generateSession(adminUser);
  });

  describe('FwCloudExportController', () => {
    describe('FwCloudExportController@create', () => {
      it('guest user should not create a fwcloud export file', async () => {
        return await request(app.express)
          .post(_URL().getURL('fwclouds.exports.store', { fwcloud: fwCloud.id }))
          .expect(401);
      });

      it('regular user which does not belong to the fwcloud can not create a fwcloud export file', async () => {
        return await request(app.express)
          .post(_URL().getURL('fwclouds.exports.store', { fwcloud: fwCloud.id }))
          .set('Cookie', [attachSession(regularUserSessionId)])
          .expect(401);
      });

      it('regular user which belongs to the fwcloud can create a fwcloud export file', async () => {
        regularUser.fwClouds = [fwCloud];
        await manager.getRepository(User).save(regularUser);

        return await request(app.express)
          .post(_URL().getURL('fwclouds.exports.store', { fwcloud: fwCloud.id }))
          .set('Cookie', [attachSession(regularUserSessionId)])
          .expect('Content-Type', /application/)
          .expect(201);
      });

      it('admin user can create a fwcloud export file', async () => {
        return await request(app.express)
          .post(_URL().getURL('fwclouds.exports.store', { fwcloud: fwCloud.id }))
          .set('Cookie', [attachSession(adminUserSessionId)])
          .expect('Content-Type', /application/)
          .expect(201);
      });
    });

    describe('FwCloudExportController@import', () => {
      let fwCloudExport: FwCloudExport;

      beforeEach(async () => {
        fwCloudExport = await fwCloudExportService.create(fwCloud, regularUser);
      });

      it('guest user should not import a fwcloud export file', async () => {
        return await request(app.express)
          .post(_URL().getURL('fwclouds.exports.import'))
          .expect(401);
      });

      it('regular user should not import a fwcloud export file', async () => {
        return await request(app.express)
          .post(_URL().getURL('fwclouds.exports.import'))
          .attach('file', fwCloudExport.exportPath)
          .set('Cookie', [attachSession(regularUserSessionId)])
          .expect(401);
      });

      it('admin user should import a fwcloud export file', async () => {
        const fwCloudCount: number = (await manager.getRepository(FwCloud).find()).length;

        return await request(app.express)
          .post(_URL().getURL('fwclouds.exports.import'))
          .attach('file', fwCloudExport.exportPath)
          .set('Cookie', [attachSession(adminUserSessionId)])
          .expect(201)
          .then(async (response) => {
            expect((await manager.getRepository(FwCloud).find()).length).to.be.deep.eq(
              fwCloudCount + 1,
            );
            const imported: FwCloud = await manager
              .getRepository(FwCloud)
              .findOneByOrFail({ id: response.body.data.id });
            expect(response.body.data).to.deep.eq({
              ...JSON.parse(JSON.stringify(imported)),
              migration_warnings: [],
            });
          });
      });

      it('should list the credentials that must be configured again', async () => {
        const source: FwCloud = await manager
          .getRepository(FwCloud)
          .save(manager.getRepository(FwCloud).create({ name: StringHelper.randomize(10) }));
        await manager.getRepository(Firewall).save(
          manager.getRepository(Firewall).create({
            name: 'ssh-firewall',
            fwCloudId: source.id,
            install_user: await utilsModel.encrypt('user'),
            install_pass: await utilsModel.encrypt('password'),
          }),
        );
        await manager
          .getRepository(Firewall)
          .save(
            manager
              .getRepository(Firewall)
              .create({ name: 'firewall-without-credentials', fwCloudId: source.id }),
          );
        const sourceExport: FwCloudExport = await fwCloudExportService.create(source, adminUser);

        const response = await request(app.express)
          .post(_URL().getURL('fwclouds.exports.import'))
          .attach('file', sourceExport.exportPath)
          .set('Cookie', [attachSession(adminUserSessionId)])
          .expect(201);

        const imported: Firewall = await manager
          .getRepository(Firewall)
          .findOneByOrFail({ fwCloudId: response.body.data.id, name: 'ssh-firewall' });
        expect(response.body.data.name).to.eq(source.name);
        expect(response.body.data.migration_warnings).to.deep.eq([
          {
            reason: 'omitted_from_export',
            type: 'firewall',
            id: imported.id,
            name: 'ssh-firewall',
            credentials: ['ssh_username', 'ssh_password'],
          },
        ]);
      });

      it('should not return warnings when the import fails', async () => {
        const stub = sinon
          .stub(DatabaseImporter.prototype, 'import')
          .rejects(new Error('forced import failure'));

        try {
          const response = await request(app.express)
            .post(_URL().getURL('fwclouds.exports.import'))
            .attach('file', fwCloudExport.exportPath)
            .set('Cookie', [attachSession(adminUserSessionId)]);

          expect(response.status).to.be.at.least(400);
          expect(JSON.stringify(response.body)).to.not.include('migration_warnings');
        } finally {
          stub.restore();
        }
      });

      it('should return 422 if a file is not provided', async () => {
        return await request(app.express)
          .post(_URL().getURL('fwclouds.exports.import'))
          .set('Cookie', [attachSession(adminUserSessionId)])
          .expect(422);
      });

      it('should return 422 if the file does not have .fwcloud extension', async () => {
        const _path: string = path.join(path.dirname(fwCloudExport.exportPath), 'file.other');
        fs.moveSync(fwCloudExport.exportPath, _path);
        return await request(app.express)
          .post(_URL().getURL('fwclouds.exports.import'))
          .set('Cookie', [attachSession(adminUserSessionId)])
          .attach('file', _path)
          .expect(422);
      });

      it('should return 400 if the export file is not compatible', async () => {
        const stub = sinon.stub(Snapshot.prototype, 'compatible').get(() => {
          return false;
        });

        await request(app.express)
          .post(_URL().getURL('fwclouds.exports.import'))
          .attach('file', fwCloudExport.exportPath)
          .set('Cookie', [attachSession(adminUserSessionId)])
          .expect(400);

        stub.restore();
      });
    });
  });
});
