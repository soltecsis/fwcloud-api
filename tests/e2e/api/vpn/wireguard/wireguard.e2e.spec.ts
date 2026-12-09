import { EntityManager } from 'typeorm';
import db from '../../../../../src/database/database-manager';
import { _URL } from '../../../../../src/fonaments/http/router/router.service';
import { User } from '../../../../../src/models/user/User';
import { Crt } from '../../../../../src/models/vpn/pki/Crt';
import { WireGuardService } from '../../../../../src/models/vpn/wireguard/wireguard.service';
import { describeName, testSuite, expect } from '../../../../mocha/global-setup';
import { FwCloudProduct, FwCloudFactory } from '../../../../utils/fwcloud-factory';
import { createUser, generateSession, attachSession } from '../../../../utils/utils';
import { Application } from '../../../../../src/Application';
import { Tree } from '../../../../../src/models/tree/Tree';
import request = require('supertest');
import { WireGuard } from '../../../../../src/models/vpn/wireguard/WireGuard';
import { WireGuardController } from '../../../../../src/routes/vpn/wireguard/wireguard.controller';
import { WireGuardPrefix } from '../../../../../src/models/vpn/wireguard/WireGuardPrefix';
import { WireGuardOption } from '../../../../../src/models/vpn/wireguard/wireguard-option.model';
import { PgpHelper } from '../../../../../src/utils/pgp';
import sinon from 'sinon';

const utilsModel = require('../../../../../src/utils/utils.js');

let app: Application;
let wireGuardService: WireGuardService;
let loggedUser: User;
let loggedUserSessionId: string;
let adminUser: User;
let adminUserSessionId: string;
let fwcProduct: FwCloudProduct;
let nodeId: number;
let manager: EntityManager;

describe(describeName('WireGuard E2E Tests'), () => {
  beforeEach(async () => {
    app = testSuite.app;
    manager = db.getSource().manager;
    await testSuite.resetDatabaseData();

    fwcProduct = await new FwCloudFactory().make();

    wireGuardService = await app.getService(WireGuardService.name);

    loggedUser = await createUser({ role: 0 });
    loggedUserSessionId = generateSession(loggedUser);

    adminUser = await createUser({ role: 1 });
    adminUserSessionId = generateSession(adminUser);

    loggedUser.fwClouds = [fwcProduct.fwcloud];
    adminUser.fwClouds = [fwcProduct.fwcloud];
    await manager.getRepository(User).save([loggedUser, adminUser]);

    await Tree.createAllTreeCloud(fwcProduct.fwcloud);
    await Tree.insertFwc_Tree_New_firewall(fwcProduct.fwcloud.id, 1, fwcProduct.firewall.id);
    const node = (await Tree.getNodeByNameAndType(fwcProduct.fwcloud.id, 'WireGuard', 'WG')) as {
      id: number;
    };
    nodeId = node.id;
  });

  describe(WireGuardController.name, () => {
    describe('@store', async () => {
      let crtId: number;
      beforeEach(async () => {
        crtId = (
          await manager.getRepository(Crt).save(
            manager.getRepository(Crt).create({
              caId: fwcProduct.ca.id,
              cn: 'WireGuard-Server-test',
              days: 1000,
              type: 2,
              comment: 'testComment',
            }),
          )
        ).id;
      });

      it('guest user should not be able to store WireGuard', async () => {
        await request(app.express)
          .post(_URL().getURL('vpn.wireguard.store'))
          .send({
            fwcloudId: fwcProduct.fwcloud.id,
            firewall: fwcProduct.firewall.id,
            install_dir: '/tmp',
            install_name: 'test.conf',
            crt: crtId,
            options: [
              {
                name: 'Address',
                arg: '1.1.1.1/24',
                scope: 2,
              },
              {
                name: '<<vpn_network>>',
                arg: '1.1.1.0/24',
                scope: 2,
              },
            ],
            node_id: nodeId,
          })
          .then((response) => {
            expect(response.status).to.equal(401);
          });
      });

      it('regular user wich doest not belong to the fwcloud should not be able to store WireGuard', async () => {
        await request(app.express)
          .post(_URL().getURL('vpn.wireguard.store'))
          .set('Cookie', [attachSession(loggedUserSessionId)])
          .send({
            fwcloud: 99999,
            firewall: fwcProduct.firewall.id,
            install_dir: '/tmp',
            install_name: 'test.conf',
            crt: crtId,
            options: [
              {
                name: 'Address',
                arg: '1.1.1.1/24',
                scope: 2,
              },
              {
                name: '<<vpn_network>>',
                arg: '1.1.1.0/24',
                scope: 2,
              },
            ],
            node_id: nodeId,
          })
          .then((response) => {
            expect(response.status).to.equal(400);
          });
      });

      it('regular user should be able to store WireGuard', async () => {
        await request(app.express)
          .post(_URL().getURL('vpn.wireguard.store'))
          .set('Cookie', [attachSession(loggedUserSessionId)])
          .send({
            fwcloud: fwcProduct.fwcloud.id,
            firewall: fwcProduct.firewall.id,
            install_dir: '/tmp',
            install_name: 'test.conf',
            crt: crtId,
            options: [
              {
                name: 'Address',
                arg: '1.1.1.1/24',
                scope: 2,
              },
              {
                name: '<<vpn_network>>',
                arg: '1.1.1.0/24',
                scope: 2,
              },
            ],
            node_id: nodeId,
          })
          .then((response) => {
            expect(response.status).to.equal(201);
          });
      });

      it('admin user should be able to store WireGuard', async () => {
        await request(app.express)
          .post(_URL().getURL('vpn.wireguard.store'))
          .set('Cookie', [attachSession(adminUserSessionId)])
          .send({
            fwcloud: fwcProduct.fwcloud.id,
            firewall: fwcProduct.firewall.id,
            install_dir: '/tmp',
            install_name: 'test.conf',
            crt: crtId,
            options: [
              {
                name: 'Address',
                arg: '1.1.1.1/24',
                scope: 2,
              },
              {
                name: '<<vpn_network>>',
                arg: '1.1.1.0/24',
                scope: 2,
              },
            ],
            node_id: nodeId,
          })
          .then((response) => {
            expect(response.status).to.equal(201);
          });
      });
    });

    describe('@update', async () => {
      let wireguardId: number;
      let crtId: number;

      beforeEach(async () => {
        const crt = await manager.getRepository(Crt).save(
          manager.getRepository(Crt).create({
            caId: fwcProduct.ca.id,
            cn: 'WireGuard-Server-test',
            days: 1000,
            type: 2,
            comment: 'testComment',
          }),
        );
        crtId = crt.id;

        const wireguard = await manager.getRepository(WireGuard).save(
          manager.getRepository(WireGuard).create({
            install_dir: '/tmp',
            install_name: 'test.conf',
            comment: 'created for test',
            status: 1,
            crt: await manager.findOneByOrFail(Crt, { id: crtId }),
            firewall: fwcProduct.firewall,
            public_key: 'dummy',
            private_key: 'dummy',
          }),
        );
        wireguardId = wireguard.id;
      });

      it('guest user should not be able to update WireGuard', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.update', { id: wireguardId }))
          .send({
            fwcloudId: fwcProduct.fwcloud.id,
            firewall: fwcProduct.firewall.id,
            install_dir: '/tmp',
            install_name: 'test.conf',
            crt: crtId,
            options: [
              {
                name: 'Address',
                arg: '1.1.1.1/24',
                scope: 2,
              },
              {
                name: '<<vpn_network>>',
                arg: '1.1.1.0/24',
                scope: 2,
              },
            ],
            node_id: nodeId,
          })
          .then((response) => {
            expect(response.status).to.equal(401);
          });
      });

      it('regular user wich doest not belong to the fwcloud should not be able to update WireGuard', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.update', { id: wireguardId }))
          .set('Cookie', [attachSession(loggedUserSessionId)])
          .send({
            fwcloud: 99999,
            firewall: fwcProduct.firewall.id,
            install_dir: '/tmp',
            install_name: 'test.conf',
            wireguard: fwcProduct.wireguardServer.id,
            options: [
              {
                name: 'Address',
                arg: '1.1.1.1/24',
                scope: 2,
              },
              {
                name: '<<vpn_network>>',
                arg: '1.1.1.0/24',
                scope: 2,
              },
            ],
            node_id: nodeId,
          })
          .then((response) => {
            expect(response.status).to.equal(400);
          });
      });

      it('regular user should be able to update WireGuard', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.update', { id: wireguardId }))
          .set('Cookie', [attachSession(loggedUserSessionId)])
          .send({
            fwcloud: fwcProduct.fwcloud.id,
            firewall: fwcProduct.firewall.id,
            install_dir: '/tmp',
            install_name: 'test.conf',
            wireguard: fwcProduct.wireguardServer.id,
            options: [
              {
                name: 'Address',
                arg: '1.1.1.2/24',
                scope: 2,
              },
            ],
          })
          .then((response) => {
            expect(response.status).to.equal(204);
          });
      });

      it('admin user should be able to update WireGuard', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.update', { id: wireguardId }))
          .set('Cookie', [attachSession(adminUserSessionId)])
          .send({
            fwcloud: fwcProduct.fwcloud.id,
            firewall: fwcProduct.firewall.id,
            install_dir: '/tmp',
            install_name: 'test.conf',
            wireguard: fwcProduct.wireguardServer.id,
            options: [
              {
                name: 'Address',
                arg: '1.1.1.2/24',
                scope: 2,
              },
            ],
          })
          .then((response) => {
            expect(response.status).to.equal(204);
          });
      });

      it('should return 422 when updating with invalid wireguard ID', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.update', { id: 99999 }))
          .set('Cookie', [attachSession(loggedUserSessionId)])
          .send({
            fwcloud: fwcProduct.fwcloud.id,
            firewall: fwcProduct.firewall.id,
            install_dir: '/tmp',
            install_name: 'test.conf',
            options: [
              {
                name: 'Address',
                arg: '1.1.1.2/24',
                scope: 2,
              },
            ],
          })
          .then((response) => {
            expect(response.status).to.equal(422);
          });
      });

      it('should return 400 when updating with invalid firewall ID', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.update', { id: wireguardId }))
          .set('Cookie', [attachSession(loggedUserSessionId)])
          .send({
            fwcloud: fwcProduct.fwcloud.id,
            firewall: 99999,
            install_dir: '/tmp',
            install_name: 'test.conf',
            options: [
              {
                name: 'Address',
                arg: '1.1.1.2/24',
                scope: 2,
              },
            ],
          })
          .then((response) => {
            expect(response.status).to.equal(400);
          });
      });

      it('should return 422 when updating with empty install_name', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.update', { id: wireguardId }))
          .set('Cookie', [attachSession(loggedUserSessionId)])
          .send({
            fwcloud: fwcProduct.fwcloud.id,
            firewall: fwcProduct.firewall.id,
            install_dir: '/tmp',
            install_name: '',
            options: [
              {
                name: 'Address',
                arg: '1.1.1.2/24',
                scope: 2,
              },
            ],
          })
          .then((response) => {
            expect(response.status).to.equal(422);
          });
      });

      it('should return 422 when updating with invalid IP address format', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.update', { id: wireguardId }))
          .set('Cookie', [attachSession(loggedUserSessionId)])
          .send({
            fwcloud: fwcProduct.fwcloud.id,
            firewall: fwcProduct.firewall.id,
            install_dir: '/tmp',
            install_name: 'test.conf',
            options: [
              {
                name: 'Address',
                arg: 'invalid-ip-format',
                scope: 2,
              },
            ],
          })
          .then((response) => {
            expect(response.status).to.equal(422);
          });
      });
    });

    describe('@get', async () => {
      it('guest user should not be able to get WireGuard', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.get'))
          .send({
            fwcloud: fwcProduct.fwcloud.id,
            wireguard: fwcProduct.wireguardServer.id,
          })
          .then((response) => {
            expect(response.status).to.equal(401);
          });
      });

      it('regular user wich doest not belong to the fwcloud should not be able to get WireGuard', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.get'))
          .set('Cookie', [attachSession(loggedUserSessionId)])
          .send({
            fwcloud: 99999,
            wireguard: fwcProduct.wireguardServer.id,
          })
          .then((response) => {
            expect(response.status).to.equal(400);
          });
      });

      it('regular user should be able to get WireGuard', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.get'))
          .set('Cookie', [attachSession(loggedUserSessionId)])
          .send({
            fwcloud: fwcProduct.fwcloud.id,
            wireguard: fwcProduct.wireguardServer.id,
          })
          .then((response) => {
            expect(response.status).to.equal(200);
          });
      });

      it('admin user should be able to get WireGuard', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.get'))
          .set('Cookie', [attachSession(adminUserSessionId)])
          .send({
            fwcloud: fwcProduct.fwcloud.id,
            wireguard: fwcProduct.wireguardServer.id,
          })
          .then((response) => {
            expect(response.status).to.equal(200);
          });
      });
    });

    describe('@getFile', async () => {
      beforeEach(async () => {
        // The factory leaves the configurations without keys, and none can be generated without them.
        for (const wireGuard of [
          fwcProduct.wireguardServer,
          ...fwcProduct.wireguardClients.values(),
        ]) {
          const keys = await WireGuard.generateKeyPair();
          await manager.getRepository(WireGuard).update(wireGuard.id, {
            public_key: await utilsModel.encrypt(keys.public_key),
            private_key: await utilsModel.encrypt(keys.private_key),
          });
        }
      });

      it('guest user should not be able to get WireGuard file', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.file.get'))
          .send({
            fwcloud: fwcProduct.fwcloud.id,
            wireguard: fwcProduct.wireguardServer.id,
          })
          .then((response) => {
            expect(response.status).to.equal(401);
          });
      });

      it('regular user wich doest not belong to the fwcloud should not be able to get WireGuard file', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.file.get'))
          .set('Cookie', [attachSession(loggedUserSessionId)])
          .send({
            fwcloud: 99999,
            wireguard: fwcProduct.wireguardServer.id,
          })
          .then((response) => {
            expect(response.status).to.equal(400);
          });
      });

      it('regular user should be able to get WireGuard file', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.file.get'))
          .set('Cookie', [attachSession(loggedUserSessionId)])
          .send({
            fwcloud: fwcProduct.fwcloud.id,
            wireguard: fwcProduct.wireguardServer.id,
          })
          .then((response) => {
            expect(response.status).to.equal(200);
          });
      });
      it('admin user should be able to get WireGuard file', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.file.get'))
          .set('Cookie', [attachSession(adminUserSessionId)])
          .send({
            fwcloud: fwcProduct.fwcloud.id,
            wireguard: fwcProduct.wireguardServer.id,
          })
          .then((response) => {
            expect(response.status).to.equal(200);
          });
      });
    });

    describe('@restoreKeys and @regenerateKeys', async () => {
      const storedKeys = async (wireGuard: WireGuard) => {
        const { public_key, private_key } = await manager
          .getRepository(WireGuard)
          .findOneByOrFail({ id: wireGuard.id });
        return { public_key, private_key };
      };
      const decryptedKeys = async (wireGuard: WireGuard) => {
        const { public_key, private_key } = await storedKeys(wireGuard);
        return {
          public_key: utilsModel.decrypt(public_key),
          private_key: utilsModel.decrypt(private_key),
        };
      };
      const putKeys = (route: string, sessionId: string, body: object = {}) => {
        const call = request(app.express).put(_URL().getURL(route));
        return (sessionId ? call.set('Cookie', [attachSession(sessionId)]) : call).send({
          fwcloud: fwcProduct.fwcloud.id,
          wireguard: fwcProduct.wireguardServer.id,
          ...body,
        });
      };
      const restoreKeys = (sessionId: string, privateKey: string) =>
        putKeys('vpn.wireguard.keys.restore', sessionId, { private_key: privateKey });
      const regenerateKeys = (sessionId: string) =>
        putKeys('vpn.wireguard.keys.regenerate', sessionId);

      beforeEach(() => {
        // Test sessions have no PGP keys: the private key travels as it is.
        sinon.stub(PgpHelper.prototype, 'decrypt').callsFake(async (value: string) => value);
      });

      afterEach(() => sinon.restore());

      it('guest user should not be able to restore or regenerate WireGuard keys', async () => {
        const { private_key } = await WireGuard.generateKeyPair();

        expect((await restoreKeys(null, private_key)).status).to.equal(401);
        expect((await regenerateKeys(null)).status).to.equal(401);
        expect(await storedKeys(fwcProduct.wireguardServer)).to.deep.eq({
          public_key: '',
          private_key: '',
        });
      });

      it('should restore the keys of a configuration without keys from its private key', async () => {
        const keys = await WireGuard.generateKeyPair();

        // As pasted from a file.
        const response = await restoreKeys(loggedUserSessionId, `${keys.private_key}\n`);

        expect(response.status).to.equal(204);
        expect(await decryptedKeys(fwcProduct.wireguardServer)).to.deep.eq(keys);
      });

      it('should regenerate the keys of a configuration without keys', async () => {
        const response = await regenerateKeys(adminUserSessionId);

        expect(response.status).to.equal(204);
        const keys = await decryptedKeys(fwcProduct.wireguardServer);
        expect(await WireGuard.derivePublicKey(keys.private_key)).to.eq(keys.public_key);
      });

      it('should not replace the keys of a configuration that has them', async () => {
        await manager.getRepository(WireGuard).update(fwcProduct.wireguardServer.id, {
          public_key: await utilsModel.encrypt('public'),
          private_key: await utilsModel.encrypt('private'),
        });
        const before = await storedKeys(fwcProduct.wireguardServer);

        const restored = await restoreKeys(
          loggedUserSessionId,
          (await WireGuard.generateKeyPair()).private_key,
        );
        // Each request takes the edit lock of the FWCloud.
        await manager.query(
          'UPDATE fwcloud SET locked = 0, locked_by = NULL, locked_at = NULL WHERE id = ?',
          [fwcProduct.fwcloud.id],
        );
        const regenerated = await regenerateKeys(loggedUserSessionId);

        for (const response of [restored, regenerated]) {
          expect(response.status).to.equal(400);
          expect(response.body.message).to.equal(
            'The WireGuard keys of this configuration are already configured',
          );
        }
        expect(await storedKeys(fwcProduct.wireguardServer)).to.deep.eq(before);
      });

      it('should refuse private keys that are not WireGuard keys', async () => {
        const response = await restoreKeys(loggedUserSessionId, 'not-a-key');

        expect(response.status).to.equal(400);
        expect(response.body.message).to.equal(
          'The WireGuard private key must be 32 bytes encoded in base64',
        );
        expect(await storedKeys(fwcProduct.wireguardServer)).to.deep.eq({
          public_key: '',
          private_key: '',
        });
      });
    });

    describe('@getIpObj', async () => {
      it('guest user should not be able to get WireGuard IP object', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.ipobj.get'))
          .send({
            fwcloud: fwcProduct.fwcloud.id,
            wireguard: fwcProduct.wireguardServer.id,
          })
          .then((response) => {
            expect(response.status).to.equal(401);
          });
      });

      it('regular user wich doest not belong to the fwcloud should not be able to get WireGuard IP object', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.ipobj.get'))
          .set('Cookie', [attachSession(loggedUserSessionId)])
          .send({
            fwcloud: 99999,
            wireguard: fwcProduct.wireguardServer.id,
          })
          .then((response) => {
            expect(response.status).to.equal(400);
          });
      });

      it('regular user should be able to get WireGuard IP object', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.ipobj.get'))
          .set('Cookie', [attachSession(loggedUserSessionId)])
          .send({
            fwcloud: fwcProduct.fwcloud.id,
            wireguard: fwcProduct.wireguardServer.id,
          })
          .then((response) => {
            expect(response.status).to.equal(200);
          });
      });

      it('admin user should be able to get WireGuard IP object', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.ipobj.get'))
          .set('Cookie', [attachSession(adminUserSessionId)])
          .send({
            fwcloud: fwcProduct.fwcloud.id,
            wireguard: fwcProduct.wireguardServer.id,
          })
          .then((response) => {
            expect(response.status).to.equal(200);
          });
      });
    });

    describe('@getIp', async () => {
      it('guest user should not be able to get WireGuard IP', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.ip.get'))
          .send({
            fwcloud: fwcProduct.fwcloud.id,
            wireguard: fwcProduct.wireguardServer.id,
          })
          .then((response) => {
            expect(response.status).to.equal(401);
          });
      });

      it('regular user wich doest not belong to the fwcloud should not be able to get WireGuard IP', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.ip.get'))
          .set('Cookie', [attachSession(loggedUserSessionId)])
          .send({
            fwcloud: 99999,
            wireguard: fwcProduct.wireguardServer.id,
          })
          .then((response) => {
            expect(response.status).to.equal(400);
          });
      });

      it('regular user should be able to get WireGuard IP', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.ip.get'))
          .set('Cookie', [attachSession(loggedUserSessionId)])
          .send({
            fwcloud: fwcProduct.fwcloud.id,
            wireguard: fwcProduct.wireguardServer.id,
          })
          .then((response) => {
            expect(response.status).to.equal(200);
          });
      });

      it('admin user should be able to get WireGuard IP', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.ip.get'))
          .set('Cookie', [attachSession(adminUserSessionId)])
          .send({
            fwcloud: fwcProduct.fwcloud.id,
            wireguard: fwcProduct.wireguardServer.id,
          })
          .then((response) => {
            expect(response.status).to.equal(200);
          });
      });
    });

    describe('@getInfo', async () => {
      it('guest user should not be able to get WireGuard info', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.info.get'))
          .send({
            fwcloud: fwcProduct.fwcloud.id,
            wireguard: fwcProduct.wireguardServer.id,
          })
          .then((response) => {
            expect(response.status).to.equal(401);
          });
      });

      it('regular user wich doest not belong to the fwcloud should not be able to get WireGuard info', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.info.get'))
          .set('Cookie', [attachSession(loggedUserSessionId)])
          .send({
            fwcloud: 99999,
            wireguard: fwcProduct.wireguardServer.id,
          })
          .then((response) => {
            expect(response.status).to.equal(400);
          });
      });

      it('regular user should be able to get WireGuard info', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.info.get'))
          .set('Cookie', [attachSession(loggedUserSessionId)])
          .send({
            fwcloud: fwcProduct.fwcloud.id,
            wireguard: fwcProduct.wireguardServer.id,
          })
          .then((response) => {
            expect(response.status).to.equal(200);
          });
      });

      it('admin user should be able to get WireGuard info', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.info.get'))
          .set('Cookie', [attachSession(adminUserSessionId)])
          .send({
            fwcloud: fwcProduct.fwcloud.id,
            wireguard: fwcProduct.wireguardServer.id,
          })
          .then((response) => {
            expect(response.status).to.equal(200);
          });
      });
    });

    describe('@delete', async () => {
      it('guest user should not be able to delete WireGuard', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.delete'))
          .send({
            fwcloud: fwcProduct.fwcloud.id,
            wireguard: fwcProduct.wireguardClients.get('WireGuard-Cli-1').id,
          })
          .then((response) => {
            expect(response.status).to.equal(401);
          });
      });

      it('regular user wich doest not belong to the fwcloud should not be able to delete WireGuard', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.delete'))
          .set('Cookie', [attachSession(loggedUserSessionId)])
          .send({
            fwcloud: 99999,
            wireguard: fwcProduct.wireguardServer.id,
          })
          .then((response) => {
            expect(response.status).to.equal(400);
          });
      });

      it('regular user should be able to delete WireGuard', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.delete'))
          .set('Cookie', [attachSession(loggedUserSessionId)])
          .send({
            fwcloud: fwcProduct.fwcloud.id,
            wireguard: fwcProduct.wireguardClients.get('WireGuard-Cli-1').id,
          })
          .then((response) => {
            expect(response.status).to.equal(204);
          });
      });

      it('admin user should be able to delete WireGuard', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.delete'))
          .set('Cookie', [attachSession(adminUserSessionId)])
          .send({
            fwcloud: fwcProduct.fwcloud.id,
            wireguard: fwcProduct.wireguardClients.get('WireGuard-Cli-1').id,
          })
          .then((response) => {
            expect(response.status).to.equal(204);
          });
      });

      it('should return 400 when trying to delete with invalid wireguard ID', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.delete'))
          .set('Cookie', [attachSession(loggedUserSessionId)])
          .send({
            fwcloud: fwcProduct.fwcloud.id,
            wireguard: 99999,
          })
          .then((response) => {
            expect(response.status).to.equal(400);
          });
      });

      it('should return 400 when trying to delete with invalid data types', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.delete'))
          .set('Cookie', [attachSession(loggedUserSessionId)])
          .send({
            fwcloud: 'invalid-fwcloud-id',
            wireguard: 'invalid-wireguard-id',
          })
          .then((response) => {
            expect(response.status).to.equal(400);
          });
      });
    });

    describe('@where', async () => {
      it('guest user should not be able to get WireGuard where', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.where'))
          .send({
            fwcloud: fwcProduct.fwcloud.id,
            wireguard: fwcProduct.wireguardServer.id,
          })
          .then((response) => {
            expect(response.status).to.equal(401);
          });
      });

      it('regular user wich doest not belong to the fwcloud should not be able to get WireGuard where', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.where'))
          .set('Cookie', [attachSession(loggedUserSessionId)])
          .send({
            fwcloud: 99999,
            wireguard: fwcProduct.wireguardServer.id,
          })
          .then((response) => {
            expect(response.status).to.equal(400);
          });
      });

      it('regular user should be able to get WireGuard where', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.where'))
          .set('Cookie', [attachSession(loggedUserSessionId)])
          .send({
            fwcloud: fwcProduct.fwcloud.id,
            wireguard: fwcProduct.wireguardServer.id,
          })
          .then((response) => {
            expect(response.status).to.equal(204);
          });
      });

      it('admin user should be able to get WireGuard where', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.where'))
          .set('Cookie', [attachSession(adminUserSessionId)])
          .send({
            fwcloud: fwcProduct.fwcloud.id,
            wireguard: fwcProduct.wireguardServer.id,
          })
          .then((response) => {
            expect(response.status).to.equal(204);
          });
      });
    });

    describe.skip('@install', async () => {
      it('guest user should not be able to install WireGuard', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.install'))
          .send({
            fwcloud: fwcProduct.fwcloud.id,
            wireguard: fwcProduct.wireguardServer.id,
          })
          .then((response) => {
            expect(response.status).to.equal(401);
          });
      });

      it('regular user wich doest not belong to the fwcloud should not be able to install WireGuard', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.install'))
          .set('Cookie', [attachSession(loggedUserSessionId)])
          .send({
            fwcloud: 99999,
            wireguard: fwcProduct.wireguardServer.id,
          })
          .then((response) => {
            expect(response.status).to.equal(400);
          });
      });

      it('regular user should be able to install WireGuard', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.install'))
          .set('Cookie', [attachSession(loggedUserSessionId)])
          .send({
            fwcloud: fwcProduct.fwcloud.id,
            wireguard: fwcProduct.wireguardServer.id,
          })
          .then((response) => {
            expect(response.status).to.equal(200);
          });
      });

      it('admin user should be able to install WireGuard', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.install'))
          .set('Cookie', [attachSession(adminUserSessionId)])
          .send({
            fwcloud: fwcProduct.fwcloud.id,
            wireguard: fwcProduct.wireguardServer.id,
          })
          .then((response) => {
            expect(response.status).to.equal(200);
          });
      });
    });

    describe.skip('@uninstall', async () => {
      it('guest user should not be able to uninstall WireGuard', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.uninstall'))
          .send({
            fwcloud: fwcProduct.fwcloud.id,
            wireguard: fwcProduct.wireguardServer.id,
          })
          .then((response) => {
            expect(response.status).to.equal(401);
          });
      });

      it('regular user wich doest not belong to the fwcloud should not be able to uninstall WireGuard', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.uninstall'))
          .set('Cookie', [attachSession(loggedUserSessionId)])
          .send({
            fwcloud: 99999,
            wireguard: fwcProduct.wireguardServer.id,
          })
          .then((response) => {
            expect(response.status).to.equal(400);
          });
      });

      it('regular user should be able to uninstall WireGuard', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.uninstall'))
          .set('Cookie', [attachSession(loggedUserSessionId)])
          .send({
            fwcloud: fwcProduct.fwcloud.id,
            wireguard: fwcProduct.wireguardServer.id,
          })
          .then((response) => {
            expect(response.status).to.equal(200);
          });
      });

      it('admin user should be able to uninstall WireGuard', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.uninstall'))
          .set('Cookie', [attachSession(adminUserSessionId)])
          .send({
            fwcloud: fwcProduct.fwcloud.id,
            wireguard: fwcProduct.wireguardServer.id,
          })
          .then((response) => {
            expect(response.status).to.equal(200);
          });
      });
    });

    describe('@getConfigFilename', async () => {
      it('guest user should not be able to get WireGuard config filename', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.config.filename'))
          .send({
            fwcloud: fwcProduct.fwcloud.id,
            wireguard: fwcProduct.wireguardServer.id,
          })
          .then((response) => {
            expect(response.status).to.equal(401);
          });
      });

      it('regular user wich doest not belong to the fwcloud should not be able to get WireGuard config filename', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.config.filename'))
          .set('Cookie', [attachSession(loggedUserSessionId)])
          .send({
            fwcloud: 99999,
            wireguard: fwcProduct.wireguardServer.id,
          })
          .then((response) => {
            expect(response.status).to.equal(400);
          });
      });

      it('regular user should be able to get WireGuard config filename', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.config.filename'))
          .set('Cookie', [attachSession(loggedUserSessionId)])
          .send({
            fwcloud: fwcProduct.fwcloud.id,
            wireguard: fwcProduct.wireguardServer.id,
          })
          .then((response) => {
            expect(response.status).to.equal(200);
          });
      });

      it('admin user should be able to get WireGuard config filename', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.config.filename'))
          .set('Cookie', [attachSession(adminUserSessionId)])
          .send({
            fwcloud: fwcProduct.fwcloud.id,
            wireguard: fwcProduct.wireguardServer.id,
          })
          .then((response) => {
            expect(response.status).to.equal(200);
          });
      });
    });

    describe('@getClientOptions', async () => {
      it('guest user should not be able to get WireGuard client options', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.client.options.get'))
          .send({
            fwcloud: fwcProduct.fwcloud.id,
            wireguard: fwcProduct.wireguardServer.id,
          })
          .then((response) => {
            expect(response.status).to.equal(401);
          });
      });

      it('regular user wich doest not belong to the fwcloud should not be able to get WireGuard client options', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.client.options.get'))
          .set('Cookie', [attachSession(loggedUserSessionId)])
          .send({
            fwcloud: 99999,
            wireguard: fwcProduct.wireguardServer.id,
          })
          .then((response) => {
            expect(response.status).to.equal(400);
          });
      });

      it('regular user should be able to get WireGuard client options', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.client.options.get'))
          .set('Cookie', [attachSession(loggedUserSessionId)])
          .send({
            fwcloud: fwcProduct.fwcloud.id,
            wireguard: fwcProduct.wireguardServer.id,
            wireguard_cli: fwcProduct.wireguardClients.get('WireGuard-Cli-1').id,
          })
          .then((response) => {
            expect(response.status).to.equal(200);
          });
      });

      it('admin user should be able to get WireGuard client options', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.client.options.get'))
          .set('Cookie', [attachSession(adminUserSessionId)])
          .send({
            fwcloud: fwcProduct.fwcloud.id,
            wireguard: fwcProduct.wireguardServer.id,
            wireguard_cli: fwcProduct.wireguardClients.get('WireGuard-Cli-2').id,
          })
          .then((response) => {
            expect(response.status).to.equal(200);
          });
      });
    });

    describe('@updateClientOptions', async () => {
      it('guest user should not be able to update WireGuard client options', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.client.options.update'))
          .send({
            fwcloud: fwcProduct.fwcloud.id,
            wireguard: fwcProduct.wireguardServer.id,
          })
          .then((response) => {
            expect(response.status).to.equal(401);
          });
      });

      it('regular user wich doest not belong to the fwcloud should not be able to update WireGuard client options', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.client.options.update'))
          .set('Cookie', [attachSession(loggedUserSessionId)])
          .send({
            fwcloud: 99999,
            wireguard: fwcProduct.wireguardServer.id,
          })
          .then((response) => {
            expect(response.status).to.equal(400);
          });
      });

      it('regular user should be able to update WireGuard client options', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.client.options.update'))
          .set('Cookie', [attachSession(loggedUserSessionId)])
          .send({
            fwcloud: fwcProduct.fwcloud.id,
            wireguard: fwcProduct.wireguardServer.id,
            wireguard_cli: fwcProduct.wireguardClients.get('WireGuard-Cli-1').id,
            options: [],
          })
          .then((response) => {
            expect(response.status).to.equal(204);
          });
      });

      it('admin user should be able to update WireGuard client options', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.client.options.update'))
          .set('Cookie', [attachSession(adminUserSessionId)])
          .send({
            fwcloud: fwcProduct.fwcloud.id,
            wireguard: fwcProduct.wireguardServer.id,
            wireguard_cli: fwcProduct.wireguardClients.get('WireGuard-Cli-2').id,
            options: [],
          })
          .then((response) => {
            expect(response.status).to.equal(204);
          });
      });
    });

    describe('@getClients', async () => {
      it('guest user should not be able to get WireGuard clients', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.clients.get'))
          .send({
            fwcloud: fwcProduct.fwcloud.id,
            wireguard: fwcProduct.wireguardServer.id,
          })
          .then((response) => {
            expect(response.status).to.equal(401);
          });
      });

      it('regular user wich doest not belong to the fwcloud should not be able to get WireGuard clients', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.clients.get'))
          .set('Cookie', [attachSession(loggedUserSessionId)])
          .send({
            fwcloud: 99999,
            wireguard: fwcProduct.wireguardServer.id,
          })
          .then((response) => {
            expect(response.status).to.equal(400);
          });
      });

      it('regular user should be able to get WireGuard clients', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.clients.get'))
          .set('Cookie', [attachSession(loggedUserSessionId)])
          .send({
            fwcloud: fwcProduct.fwcloud.id,
            wireguard: fwcProduct.wireguardServer.id,
          })
          .then((response) => {
            expect(response.status).to.equal(200);
          });
      });

      it('admin user should be able to get WireGuard clients', async () => {
        await request(app.express)
          .put(_URL().getURL('vpn.wireguard.clients.get'))
          .set('Cookie', [attachSession(adminUserSessionId)])
          .send({
            fwcloud: fwcProduct.fwcloud.id,
            wireguard: fwcProduct.wireguardServer.id,
          })
          .then((response) => {
            expect(response.status).to.equal(200);
          });
      });
    });
  });
});
