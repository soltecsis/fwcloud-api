import { captureAndConfirmProfile } from '../../../utils/replication-profile-capture';
import { Application } from '../../../../src/Application';
import db from '../../../../src/database/database-manager';
import { AuditLog } from '../../../../src/models/audit/AuditLog';
import {
  Firewall,
  FireWallOptMask,
  FirewallPluginMask,
} from '../../../../src/models/firewall/Firewall';
import { FwCloud } from '../../../../src/models/fwcloud/FwCloud';
import { IPObj } from '../../../../src/models/ipobj/IPObj';
import { Interface } from '../../../../src/models/interface/Interface';
import { PolicyRule, SpecialPolicyRules } from '../../../../src/models/policy/PolicyRule';
import { PROFILE_APPLICATION_AUDIT_CALL } from '../../../../src/models/replication-profile/profile-application.service';
import {
  PROFILE_CLONE_AUDIT_CALL,
  PROFILE_CREATE_AUDIT_CALL,
  PROFILE_REMOVE_AUDIT_CALL,
} from '../../../../src/models/replication-profile/replication-profile.service';
import {
  isBuiltinReplicationProfile,
  type ReplicationProfile,
} from '../../../../src/models/replication-profile/replication-profile.model';
import { getUserReplicationProfileTemplatesDirectory } from '../../../../src/models/replication-profile/replication-profile-template';
import { User } from '../../../../src/models/user/User';
import { OpenVPN } from '../../../../src/models/vpn/openvpn/OpenVPN';
import { Ca } from '../../../../src/models/vpn/pki/Ca';
import { Crt } from '../../../../src/models/vpn/pki/Crt';
import StringHelper from '../../../../src/utils/string.helper';
import { describeName, expect, testSuite } from '../../../mocha/global-setup';
import { attachSession, createUser, generateSession } from '../../../utils/utils';
import {
  ReplicationProfileFixture,
  loadStoredReplicationProfileModel,
  makeCustomReplicationProfilePayload,
  makeReplicationProfileFixture,
  removeReplicationProfileFixture,
  storedReplicationProfile,
  storedReplicationProfileCodes,
  storedReplicationProfileVersion,
  templateExists,
  writeRawReplicationProfileModel,
  writeRawReplicationProfileTemplate,
} from '../../../utils/replication-profile-fixtures';
import * as fs from 'fs';
import request = require('supertest');

describe(describeName('Replication Profile E2E Tests'), () => {
  let app: Application;
  let adminUser: User;
  let otherUser: User;
  let adminUserSessionId: string;
  let fwCloud: FwCloud;
  let codePrefix: string;
  let builtinCodes: string[];

  /** A model the validator rejects, as one stored before a stricter validator. */
  const invalidModel = { compatibility: { target_kinds: ['gateway'] } };

  const makeProfile = (
    overrides: Partial<ReplicationProfileFixture> = {},
  ): Promise<ReplicationProfile> => {
    const fixture = {
      code: `${codePrefix}profile`,
      userId: overrides.isBuiltin ? null : adminUser.id,
      ...overrides,
    };
    if (fixture.isBuiltin) builtinCodes.push(fixture.code);
    return makeReplicationProfileFixture(fixture);
  };
  /** One after the other: each fixture takes the next free template id. */
  const makeProfiles = async (
    ...fixtures: Array<Partial<ReplicationProfileFixture>>
  ): Promise<ReplicationProfile[]> => {
    const profiles: ReplicationProfile[] = [];
    for (const fixture of fixtures) profiles.push(await makeProfile(fixture));
    return profiles;
  };
  /** The latest version of a template of the administrator, as stored. */
  const storedProfile = (code: string): ReplicationProfile =>
    storedReplicationProfileVersion({ userId: adminUser.id, code });

  const makeCreatePayload = (overrides: Record<string, unknown> = {}): Record<string, unknown> =>
    makeCustomReplicationProfilePayload(codePrefix, overrides);

  beforeEach(async () => {
    app = testSuite.app;
    builtinCodes = [];
    codePrefix = `rp-e2e-${Date.now()}-${Math.round(Math.random() * 100000)}-`;

    adminUser = await createUser({ role: 1 });
    otherUser = await createUser({ role: 0 });
    adminUserSessionId = generateSession(adminUser);

    fwCloud = await db
      .getSource()
      .manager.getRepository(FwCloud)
      .save({ name: StringHelper.randomize(10), locked: false, locked_by: null });
  });

  afterEach(() => {
    // Every user of a test is new: removing their directories also removes broken files.
    for (const user of [adminUser, otherUser]) {
      fs.rmSync(getUserReplicationProfileTemplatesDirectory(user.id), {
        recursive: true,
        force: true,
      });
    }
    for (const code of builtinCodes) removeReplicationProfileFixture({ userId: null, code });
  });

  describe('POST /fwclouds/:fwcloud/profiles/validate', () => {
    it('should validate profile definitions without requiring a confirmation token', async () => {
      const previousConfirmationTokenSetting = app.config.get('confirmation_token');
      app.config.set('confirmation_token', true);

      try {
        await request(app.express)
          .post(`/fwclouds/${fwCloud.id}/profiles/validate`)
          .set('Cookie', [attachSession(adminUserSessionId)])
          .send({
            targetKind: 'firewall',
            model: {
              compatibility: {
                target_kinds: ['firewall'],
                supportedRoles: ['interface'],
              },
              policyStructure: {
                interfaces: [],
                rules: [
                  {
                    chain: 'forward',
                    action: 'accept',
                    source: [{ type: 'interface', value: 'interface' }],
                  },
                ],
              },
              provision: {
                interfaces: [{ name: 'interface', role: 'interface' }],
                rules: [{ chain: 'forward', action: 'accept', inRole: 'interface' }],
              },
            },
            name: 'Profile',
            description: null,
            category: 'Custom',
          })
          .expect(200)
          .then((response) => {
            expect(response.body).not.to.haveOwnProperty('fwc_confirm_token');
            expect(response.body.data).to.deep.eq({
              valid: true,
              errors: [],
              warnings: [],
            });
          });
      } finally {
        app.config.set('confirmation_token', previousConfirmationTokenSetting);
      }
    });
  });

  describe('POST /fwclouds/:fwcloud/profiles', () => {
    it('should create a user-owned custom profile with generated code and version defaults', async () => {
      const expectedCode = `${codePrefix}basic-lan-wan-profile`;

      await request(app.express)
        .post(`/fwclouds/${fwCloud.id}/profiles`)
        .set('Cookie', [attachSession(adminUserSessionId)])
        .send(makeCreatePayload())
        .expect(201)
        .then(async (response) => {
          const result = response.body.data;

          expect(result).to.include({
            code: expectedCode,
            version: 'latest',
            name: `${codePrefix}Basic LAN-WAN profile`,
            description: 'Creates WAN/LAN interfaces and allows LAN to WAN traffic.',
            targetKind: 'firewall',
            category: 'Custom',
            is_built_in: false,
            user_id: adminUser.id,
          });
          expect(result).not.to.have.any.keys(
            'scope',
            'is_active',
            'is_deprecated',
            'fwcloud_id',
            'createdBy',
            'updatedBy',
          );
          expect(result.id).to.be.at.least(1000);
          expect(result.templateId).to.eq(result.id);
          expect(result.model.provision.interfaces).to.have.length(2);

          const persisted = storedProfile(expectedCode);
          expect(persisted.id).to.be.eq(result.id);
          expect(persisted.path).to.be.eq(`${adminUser.id}/${expectedCode}.json`);
        });

      await request(app.express)
        .get(`/fwclouds/${fwCloud.id}/profiles`)
        .set('Cookie', [attachSession(adminUserSessionId)])
        .expect(200)
        .then((response) => {
          const result = response.body.data.find((item) => item.code === expectedCode);

          expect(result).to.include({
            code: expectedCode,
            is_built_in: false,
            user_id: adminUser.id,
          });
        });
    });

    it('should preserve explicit code and create the latest version', async () => {
      await request(app.express)
        .post(`/fwclouds/${fwCloud.id}/profiles`)
        .set('Cookie', [attachSession(adminUserSessionId)])
        .send(makeCreatePayload({ code: `${codePrefix}explicit`, version: 'latest' }))
        .expect(201)
        .then((response) => {
          expect(response.body.data).to.include({
            code: `${codePrefix}explicit`,
            version: 'latest',
            is_built_in: false,
            user_id: adminUser.id,
          });
        });
    });

    it('should reject users without access to the FWCloud', async () => {
      const auditRepository = db.getSource().manager.getRepository(AuditLog);
      await auditRepository.delete({ call: PROFILE_CREATE_AUDIT_CALL });
      const regularUser = await createUser({ role: 0 });
      const regularUserSessionId = generateSession(regularUser);
      const code = `${codePrefix}forbidden`;

      await request(app.express)
        .post(`/fwclouds/${fwCloud.id}/profiles`)
        .set('Cookie', [attachSession(regularUserSessionId)])
        .send(makeCreatePayload({ code }))
        .expect(403);

      const entries = await auditRepository.find({
        where: { call: PROFILE_CREATE_AUDIT_CALL },
      });
      expect(entries).to.have.length(1);
      expect(entries[0].status).to.be.eq(403);
      expect(entries[0].fwCloudId).to.be.eq(fwCloud.id);

      const data = JSON.parse(entries[0].data);
      expect(data).to.include({
        operation: 'create',
        result: 'failure',
        profileCode: code,
        fwCloudId: fwCloud.id,
      });

      await auditRepository.delete({ call: PROFILE_CREATE_AUDIT_CALL });
    });

    it('should reject the scope that templates no longer have', async () => {
      const code = `${codePrefix}scoped`;

      await request(app.express)
        .post(`/fwclouds/${fwCloud.id}/profiles`)
        .set('Cookie', [attachSession(adminUserSessionId)])
        .send(makeCreatePayload({ code, scope: 'generic' }))
        .expect(422)
        .then((response) => {
          expect(response.body.errors).to.have.property('scope');
        });

      expect(storedReplicationProfileCodes(adminUser.id)).to.deep.eq([]);
    });

    it('should reject invalid profile definitions through the centralized validator', async () => {
      await request(app.express)
        .post(`/fwclouds/${fwCloud.id}/profiles`)
        .set('Cookie', [attachSession(adminUserSessionId)])
        .send(
          makeCreatePayload({
            code: `${codePrefix}invalid-definition`,
            model: {
              compatibility: { target_kinds: ['cluster'] },
              provision: {
                interfaces: [
                  { name: 'WAN', role: 'wan' },
                  { name: 'LAN', role: 'lan' },
                ],
              },
            },
          }),
        )
        .expect(422);
    });
  });

  describe('POST /fwclouds/:fwcloud/profiles/from-source', () => {
    const fromSourceUrl = () => `/fwclouds/${fwCloud.id}/profiles/from-source`;

    async function makeSourceFirewall(): Promise<Firewall> {
      const manager = db.getSource().manager;
      const firewall = await manager
        .getRepository(Firewall)
        .save({ name: StringHelper.randomize(10), fwCloudId: fwCloud.id });
      const wanInterface = await manager.getRepository(Interface).save({
        name: 'eth0',
        labelName: 'wan',
        type: '10',
        interface_type: '10',
        firewallId: firewall.id,
      });

      const ruleId = await PolicyRule.insertPolicy_r({
        firewall: firewall.id,
        type: 3, // IPv4 FORWARD
        rule_order: 1,
        action: 1,
        active: 1,
        options: 0,
        special: 0,
        comment: 'Allow forwarded traffic from WAN.',
      });
      await db
        .getSource()
        .query(
          'INSERT INTO policy_r__interface (rule, interface, position, position_order) VALUES (?, ?, 22, 1)',
          [ruleId, wanInterface.id],
        );

      return firewall;
    }

    it('should capture an existing firewall into a custom profile', async () => {
      const firewall = await makeSourceFirewall();
      const code = `${codePrefix}from-source`;

      await captureAndConfirmProfile(app, fromSourceUrl(), [attachSession(adminUserSessionId)], {
        source: { kind: 'firewall', id: firewall.id },
        name: 'Edge firewall snapshot',
        code,
      }).then(async (response) => {
        const result = response.body.data;

        expect(result).to.include({
          code,
          version: 'latest',
          name: 'Edge firewall snapshot',
          targetKind: 'firewall',
          is_built_in: false,
          user_id: adminUser.id,
        });
        expect(result.warnings).to.deep.eq([]);
        expect(result.model.sourceRef).to.include({ kind: 'firewall', name: firewall.name });
        expect(result.model.sourceRef).not.to.have.property('id');
        expect(result.model.provision.interfaces).to.deep.eq([
          { name: 'eth0', role: 'wan', addresses: [] },
        ]);
        expect(result.model.provision.rules).to.deep.eq([
          {
            chain: 'forward',
            ipVersion: 4,
            action: 'accept',
            active: true,
            options: 0,
            inRole: 'wan',
            ruleOrder: 1,
            comment: 'Allow forwarded traffic from WAN.',
          },
        ]);

        const persisted = storedProfile(code);
        expect(persisted).to.include({ id: result.id, version: 1, userId: adminUser.id });
      });
    });

    it('preserves global firewall settings through capture, versioning, preview and cross-cloud application', async () => {
      const source = await makeSourceFirewall();
      const manager = db.getSource().manager;
      const capturedSettings = {
        options:
          FireWallOptMask.STATEFUL |
          FireWallOptMask.IPv4_FORWARDING |
          FireWallOptMask.IPv6_FORWARDING |
          FireWallOptMask.LOG_ALL,
        plugins: FirewallPluginMask.openvpn,
      };
      const disabledSettings = { options: 0, plugins: 0 };
      const initialTargetOptions = FireWallOptMask.IPv4_FORWARDING;
      const installSecret = 'source-install-api-key';
      await manager.query(
        'UPDATE firewall SET options = ?, plugins = ?, install_apikey = ? WHERE id = ?',
        [capturedSettings.options, capturedSettings.plugins, installSecret, source.id],
      );

      const code = `${codePrefix}global-settings`;
      const cookie = [attachSession(adminUserSessionId)];
      const profileUrl = `/fwclouds/${fwCloud.id}/profiles/${code}`;
      const capture = await captureAndConfirmProfile(app, fromSourceUrl(), cookie, {
        source: { kind: 'firewall', id: source.id },
        name: 'Firewall settings',
        code,
      });
      expect(capture.body.data.model.firewallSettings).to.deep.eq(capturedSettings);
      const persisted = loadStoredReplicationProfileModel(storedProfile(code));
      expect(persisted.firewallSettings).to.deep.eq(capturedSettings);
      expect(JSON.stringify(persisted)).not.to.include(installSecret);

      const saveVersion = (name: string, model: typeof persisted) =>
        request(app.express)
          .post(`${profileUrl}/versions`)
          .set('Cookie', cookie)
          .send(makeCreatePayload({ name, model }))
          .expect(201);
      const oldClientModel = { ...persisted };
      delete oldClientModel.firewallSettings;
      await saveVersion('Firewall settings with an old client edit', oldClientModel);
      const edited = await request(app.express)
        .get(`${profileUrl}/latest`)
        .set('Cookie', cookie)
        .expect(200);
      expect(edited.body.data.model.firewallSettings).to.deep.eq(capturedSettings);
      await saveVersion('Firewall settings with all flags disabled', {
        ...persisted,
        firewallSettings: disabledSettings,
      });

      const destinationCloud = await manager
        .getRepository(FwCloud)
        .save({ name: StringHelper.randomize(10), locked: false });
      const destination = await manager.getRepository(Firewall).save({
        name: 'Firewall settings destination',
        fwCloudId: destinationCloud.id,
        options: initialTargetOptions,
      });
      const destinationUrl = `/fwclouds/${destinationCloud.id}/profiles/${code}`;
      const target = { kind: 'firewall', id: destination.id };
      const apply = (
        version: string,
        mode: 'dry_run' | 'merge',
        parameters?: Record<string, string>,
      ) =>
        request(app.express)
          .post(`${destinationUrl}/${version}/apply`)
          .set('Cookie', cookie)
          .send({
            target,
            mode,
            parameters,
            ...(mode === 'dry_run' ? { previewMode: 'merge' } : {}),
          });
      const destinationSettings = async () => {
        const [settings] = await manager.query(
          'SELECT options, plugins FROM firewall WHERE id = ?',
          [destination.id],
        );
        return settings;
      };
      const countStatefulRules = () =>
        manager.getRepository(PolicyRule).countBy({
          firewallId: destination.id,
          special: SpecialPolicyRules.STATEFUL,
        });

      for (const mode of ['dry_run', 'merge'] as const) {
        const blocked = await apply('previous', mode).expect(422);
        expect(blocked.body.data.applied).to.eq(false);
        expect(blocked.body.data.errors.join(' ')).to.match(/openvpn/i);
        expect(await destinationSettings()).to.deep.eq({
          options: initialTargetOptions,
          plugins: 0,
        });
      }
      expect(await manager.getRepository(PolicyRule).countBy({ firewallId: destination.id })).to.eq(
        0,
      );
      const blockedVpn = await request(app.express)
        .post(`${destinationUrl}/previous/vpn`)
        .set('Cookie', cookie)
        .send({ target })
        .expect(422);
      expect(blockedVpn.body.data.errors.join(' ')).to.match(/openvpn/i);
      expect(blockedVpn.body.data.connectionIds).to.deep.eq({});

      let priorOptions = initialTargetOptions;
      for (const [version, settings] of [
        ['previous', capturedSettings],
        ['latest', disabledSettings],
      ] as const) {
        // The destination's installation already reports the requested plugin state.
        await manager.query('UPDATE firewall SET plugins = ? WHERE id = ?', [
          settings.plugins,
          destination.id,
        ]);
        const detail = await request(app.express)
          .get(`${destinationUrl}/${version}`)
          .set('Cookie', cookie)
          .expect(200);
        expect(detail.body.data.model.firewallSettings).to.deep.eq(settings);

        const preview = await apply(version, 'dry_run').expect(200);
        expect(preview.body.data.firewallSettings).to.deep.eq(settings);
        expect(preview.body.data.applied).to.eq(false);
        expect(await destinationSettings()).to.deep.eq({
          options: priorOptions,
          plugins: settings.plugins,
        });

        if (version === 'previous') {
          const invalid = await apply(version, 'merge', {
            UNKNOWN_GLOBAL_TEST: 'unexpected',
          }).expect(422);
          expect(invalid.body.data.errors).to.include(
            'Unknown profile parameter "UNKNOWN_GLOBAL_TEST".',
          );
          expect(invalid.body.data.applied).to.eq(false);
          expect(await destinationSettings()).to.deep.eq({
            options: priorOptions,
            plugins: settings.plugins,
          });
          expect(await countStatefulRules()).to.eq(0);
        }
        const applied = await apply(version, 'merge').expect(200);
        expect(applied.body.data.applied).to.eq(true);
        const order = (response) =>
          response.body.data.effectivePolicy.rules.map((rule) => [
            rule.special,
            rule.ruleOrder,
            rule.comment,
          ]);
        expect(order(preview)).to.deep.eq(order(applied));
        expect(await destinationSettings()).to.deep.eq(settings);
        expect(await countStatefulRules()).to.eq(
          settings.options & FireWallOptMask.STATEFUL ? 6 : 0,
        );
        priorOptions = settings.options;
      }
    });

    it('preserves unsupported firewall option bits in the template and blocks applying them', async () => {
      const source = await makeSourceFirewall();
      const manager = db.getSource().manager;
      const firewalls = manager.getRepository(Firewall);
      const options = FireWallOptMask.STATEFUL | 0x0800; // Reserved option bit
      await firewalls.update(source.id, { options });
      const target = await firewalls.save({
        name: 'Unsupported firewall settings target',
        fwCloudId: fwCloud.id,
        options: FireWallOptMask.IPv4_FORWARDING,
      });
      const code = `${codePrefix}unsupported-firewall-options`;
      const cookie = [attachSession(adminUserSessionId)];
      const captured = await captureAndConfirmProfile(app, fromSourceUrl(), cookie, {
        source: { kind: 'firewall', id: source.id },
        name: 'Reserved firewall option',
        code,
      });
      expect(captured.body.data.model.firewallSettings.options).to.eq(options);
      expect(loadStoredReplicationProfileModel(storedProfile(code)).firewallSettings.options).to.eq(
        options,
      );

      for (const mode of ['dry_run', 'merge'] as const) {
        const blocked = await request(app.express)
          .post(`/fwclouds/${fwCloud.id}/profiles/${code}/latest/apply`)
          .set('Cookie', cookie)
          .send({ target: { kind: 'firewall', id: target.id }, mode })
          .expect(422);
        expect(blocked.body.data.applied).to.eq(false);
        expect(blocked.body.data.errors).to.include(
          'Target firewall: unsupported firewall options 0x800.',
        );
      }
      expect((await firewalls.findOneByOrFail({ id: target.id })).options).to.eq(target.options);
      expect(await manager.getRepository(PolicyRule).countBy({ firewallId: target.id })).to.eq(0);
      expect(await manager.getRepository(Interface).countBy({ firewallId: target.id })).to.eq(0);
    });

    it('should preserve captured validity, negation, LOG and stateless through detail, template editing and application to another firewall', async () => {
      const source = await makeSourceFirewall();
      const manager = db.getSource().manager;
      const time_start = new Date('2026-10-01T08:15:30+02:00');
      const time_end = new Date('2026-10-31T19:45:59+01:00');
      const dates = { time_start: time_start.toISOString(), time_end: time_end.toISOString() };
      const [sourceRule] = await manager.query(
        'SELECT id FROM policy_r WHERE firewall = ? AND type = 3 AND special = 0',
        [source.id],
      );
      await manager.query(
        'UPDATE policy_r SET negate = ?, options = ?, time_start = ?, time_end = ? WHERE id = ?',
        ['22', 6, time_start, time_end, sourceRule.id],
      );
      await manager.query(
        'INSERT INTO policy_r__ipobj (rule, ipobj_g, position, position_order) VALUES (?, 5, 9, 1)',
        [sourceRule.id],
      );
      const target = await manager.getRepository(Firewall).save({
        name: 'Negation application target',
        fwCloudId: fwCloud.id,
      });
      const code = `${codePrefix}negation-round-trip`;
      const profileUrl = `/fwclouds/${fwCloud.id}/profiles/${code}`;

      const captured = await captureAndConfirmProfile(
        app,
        fromSourceUrl(),
        [attachSession(adminUserSessionId)],
        {
          source: { kind: 'firewall', id: source.id },
          name: 'Captured negated policy',
          code,
        },
      );
      expect(captured.body.data.warnings).to.deep.eq([]);
      expect(captured.body.data.model.provision.rules[0].negate).to.eq('22');
      expect(captured.body.data.model.provision.rules[0].options).to.eq(6);
      expect(captured.body.data.model.provision.rules[0]).to.include(dates);
      expect(captured.body.data.model).not.to.have.property('policyStructure');

      const detail = await request(app.express)
        .get(`${profileUrl}/latest`)
        .set('Cookie', [attachSession(adminUserSessionId)])
        .expect(200);
      const editedModel = detail.body.data.model;
      expect(editedModel.provision.rules[0].negate).to.eq('22');
      expect(editedModel.provision.rules[0].options).to.eq(6);
      expect(editedModel.provision.rules[0]).to.include(dates);

      // Editing the template removes interface negation and negates its existing service instead.
      editedModel.provision.rules[0].negate = '9';
      await request(app.express)
        .post(`${profileUrl}/versions`)
        .set('Cookie', [attachSession(adminUserSessionId)])
        .send(
          makeCreatePayload({
            name: detail.body.data.name,
            model: editedModel,
          }),
        )
        .expect(201);
      const saved = await request(app.express)
        .get(`${profileUrl}/latest`)
        .set('Cookie', [attachSession(adminUserSessionId)])
        .expect(200);
      expect(saved.body.data.model.provision.rules[0].negate).to.eq('9');
      expect(saved.body.data.model.provision.rules[0].options).to.eq(6);
      expect(saved.body.data.model.provision.rules[0]).to.include(dates);
      expect(saved.body.data.model).not.to.have.property('policyStructure');

      const applied = await request(app.express)
        .post(`${profileUrl}/latest/apply`)
        .set('Cookie', [attachSession(adminUserSessionId)])
        .send({ target: { kind: 'firewall', id: target.id }, mode: 'merge' })
        .expect(200);
      expect(applied.body.data.errors).to.deep.eq([]);
      expect(applied.body.data.applied).to.eq(true);
      expect(applied.body.data.createdRules).to.have.length(1);

      const rules = await manager.query(
        'SELECT id, negate, options, time_start, time_end FROM policy_r WHERE firewall = ? AND type = 3 AND special = 0',
        [target.id],
      );
      expect(rules).to.have.length(1);
      expect(rules[0].negate).to.eq('9');
      expect(rules[0].options).to.eq(6);
      expect(Number(rules[0].id)).not.to.eq(Number(sourceRule.id));
      const interfaces = await manager.query(
        `SELECT I.firewall, RI.position FROM policy_r__interface RI
         INNER JOIN interface I ON I.id = RI.interface WHERE RI.rule = ?`,
        [rules[0].id],
      );
      expect(interfaces).to.deep.eq([{ firewall: target.id, position: 22 }]);
      const services = await manager.query(
        'SELECT ipobj_g, position FROM policy_r__ipobj WHERE rule = ?',
        [rules[0].id],
      );
      expect(services).to.deep.eq([{ ipobj_g: 5, position: 9 }]);
      const [unchangedSource] = await manager.query(
        'SELECT negate, options, time_start, time_end FROM policy_r WHERE id = ?',
        [sourceRule.id],
      );
      expect(unchangedSource.negate).to.eq('22');
      expect(unchangedSource.options).to.eq(6);
      expect(rules[0].time_start).to.deep.eq(unchangedSource.time_start).and.to.deep.eq(time_start);
      expect(rules[0].time_end).to.deep.eq(unchangedSource.time_end).and.to.deep.eq(time_end);
    });

    it('should return and persist VPN definitions and their policy references from the source', async () => {
      const firewall = await makeSourceFirewall();
      const manager = db.getSource().manager;
      const ca = await manager.getRepository(Ca).save({
        fwCloudId: fwCloud.id,
        cn: 'Snapshot VPN CA',
        days: 3650,
      });
      const serverCrt = await manager.getRepository(Crt).save({
        caId: ca.id,
        cn: 'VPN server',
        days: 365,
        type: 2,
      });
      const clientCrt = await manager.getRepository(Crt).save({
        caId: ca.id,
        cn: 'VPN client',
        days: 365,
        type: 1,
      });
      const server = await manager.getRepository(OpenVPN).save({
        firewallId: firewall.id,
        crtId: serverCrt.id,
      });
      const client = await manager.getRepository(OpenVPN).save({
        firewallId: firewall.id,
        parentId: server.id,
        crtId: clientCrt.id,
      });
      await manager.query(
        'INSERT INTO openvpn_opt (openvpn, name, arg, scope, `order`) VALUES (?, ?, ?, ?, ?), (?, ?, ?, ?, ?)',
        [
          server.id,
          'server',
          '10.90.0.0 255.255.255.0',
          1,
          1,
          client.id,
          'ifconfig-push',
          '10.90.0.2 255.255.255.0',
          0,
          1,
        ],
      );
      const ruleId = await PolicyRule.insertPolicy_r({
        firewall: firewall.id,
        type: 3,
        rule_order: 2,
        action: 1,
        active: 1,
        options: 0,
        special: 0,
        comment: 'Allow captured VPN client',
      });
      await manager.query(
        'INSERT INTO policy_r__openvpn (rule, openvpn, position, position_order) VALUES (?, ?, 7, 1)',
        [ruleId, client.id],
      );

      const response = await captureAndConfirmProfile(
        app,
        fromSourceUrl(),
        [attachSession(adminUserSessionId)],
        {
          source: { kind: 'firewall', id: firewall.id },
          name: 'Firewall with VPN',
          code: `${codePrefix}vpn-source`,
        },
      );
      const result = response.body.data;
      const vpn = result.model.vpnTemplate;
      expect(vpn.connections).to.have.length(2);
      expect(vpn.cas).to.have.length(1);
      expect(vpn.certificates).to.have.length(2);
      const capturedClient = vpn.connections.find((entry) => entry.role === 'client');
      const capturedServer = vpn.connections.find((entry) => entry.role === 'server');
      expect(capturedClient.serverId).to.eq(capturedServer.id);
      expect(capturedServer.network).to.eq('10.90.0.0/24');
      expect(capturedClient.network).to.eq('10.90.0.2/24');
      const capturedRule = result.model.provision.rules.find(
        (rule) => rule.comment === 'Allow captured VPN client',
      );
      expect(capturedRule.source[0]).to.include({ kind: 'vpnClient', vpnId: capturedClient.id });
      const networkParam = result.model.vpnRuntime[capturedClient.id].network.param;
      expect(result.model.parameters.find((entry) => entry.name === networkParam).default).to.eq(
        '10.90.0.2/24',
      );
      const persisted = storedProfile(result.code);
      expect(persisted.id).to.eq(result.id);
      expect(loadStoredReplicationProfileModel(persisted).vpnTemplate).to.deep.eq(vpn);
    });

    it('should reject requests without a session', async () => {
      const firewall = await makeSourceFirewall();

      await request(app.express)
        .post(fromSourceUrl())
        .send({
          source: { kind: 'firewall', id: firewall.id },
          name: 'Unauthenticated snapshot',
        })
        .expect(401);
    });

    it('should honour the confirmation-token handshake used by production deployments', async () => {
      const previousConfirmationTokenSetting = app.config.get('confirmation_token');
      app.config.set('confirmation_token', true);

      try {
        const firewall = await makeSourceFirewall();
        const payload = {
          source: { kind: 'firewall', id: firewall.id },
          name: 'Snapshot with confirmation token',
          code: `${codePrefix}confirm-token`,
        };

        // First call: rejected with the token the client must resend.
        const tokenResponse = await request(app.express)
          .post(fromSourceUrl())
          .set('Cookie', [attachSession(adminUserSessionId)])
          .send(payload)
          .expect(403);

        const confirmationToken = tokenResponse.body.fwc_confirm_token;
        expect(confirmationToken).to.be.a('string');

        const preview = await request(app.express)
          .post(fromSourceUrl())
          .set('Cookie', [attachSession(adminUserSessionId)])
          .set('x-fwc-confirm-token', confirmationToken)
          .send(payload)
          .expect(200);
        const confirm = () =>
          request(app.express)
            .post(`${fromSourceUrl()}/confirm`)
            .set('Cookie', [attachSession(adminUserSessionId)])
            .send({ captureId: preview.body.data.captureId });
        const challenge = await confirm().expect(403);
        expect(storedReplicationProfileCodes(adminUser.id)).to.be.empty;
        await confirm().set('x-fwc-confirm-token', challenge.body.fwc_confirm_token).expect(201);
      } finally {
        app.config.set('confirmation_token', previousConfirmationTokenSetting);
      }
    });

    it('should reject users without access to the FWCloud', async () => {
      const firewall = await makeSourceFirewall();
      const regularUser = await createUser({ role: 0 });
      const regularUserSessionId = generateSession(regularUser);

      await request(app.express)
        .post(fromSourceUrl())
        .set('Cookie', [attachSession(regularUserSessionId)])
        .send({
          source: { kind: 'firewall', id: firewall.id },
          name: 'Forbidden snapshot',
          code: `${codePrefix}forbidden-source`,
        })
        .expect(403);
    });

    it('should return 404 when the source firewall belongs to another FWCloud', async () => {
      const otherFwCloud = await db
        .getSource()
        .manager.getRepository(FwCloud)
        .save({ name: StringHelper.randomize(10), locked: false, locked_by: null });
      const foreignFirewall = await db
        .getSource()
        .manager.getRepository(Firewall)
        .save({ name: StringHelper.randomize(10), fwCloudId: otherFwCloud.id });

      await request(app.express)
        .post(fromSourceUrl())
        .set('Cookie', [attachSession(adminUserSessionId)])
        .send({
          source: { kind: 'firewall', id: foreignFirewall.id },
          name: 'Cross-cloud snapshot',
          code: `${codePrefix}cross-cloud`,
        })
        .expect(404);
    });
  });

  describe('POST /fwclouds/:fwcloud/profiles/:code/:version/clone', () => {
    const cloneUrl = (code: string, version: string) =>
      `/fwclouds/${fwCloud.id}/profiles/${code}/${version}/clone`;

    it('should clone a built-in profile into a custom profile of the user and audit the operation', async () => {
      const auditRepository = db.getSource().manager.getRepository(AuditLog);
      await auditRepository.delete({ call: PROFILE_CLONE_AUDIT_CALL });
      const marker = `${codePrefix}source-model-marker`;
      const sourcePayload = makeCreatePayload() as any;
      sourcePayload.model.provision.rules[0].comment = marker;
      const builtIn = await makeProfile({
        code: `${codePrefix}builtin-clone`,
        isBuiltin: true,
        model: sourcePayload.model,
      });
      const source = storedReplicationProfile(builtIn);

      await request(app.express)
        .post(cloneUrl(builtIn.code, builtIn.versionSlot))
        .set('Cookie', [attachSession(adminUserSessionId)])
        .send({ code: `${codePrefix}builtin-clone-copy`, name: 'Built-in clone copy' })
        .expect(201)
        .then(async (response) => {
          const result = response.body.data;

          expect(result).to.include({
            code: `${codePrefix}builtin-clone-copy`,
            version: 'latest',
            name: 'Built-in clone copy',
            is_built_in: false,
            user_id: adminUser.id,
          });
          expect(result.templateId).not.to.eq(builtIn.id);
          expect(result.model).to.deep.eq(loadStoredReplicationProfileModel(builtIn));
          expect(storedReplicationProfile(builtIn)).to.deep.eq(source);
        });

      const entries = await auditRepository.find({
        where: { call: PROFILE_CLONE_AUDIT_CALL },
      });
      expect(entries).to.have.length(1);
      expect(entries[0].userId).to.be.eq(adminUser.id);
      expect(entries[0].data).not.to.contain(marker);

      const data = JSON.parse(entries[0].data);
      expect(data).to.include({
        operation: 'clone',
        result: 'success',
        profileCode: `${codePrefix}builtin-clone-copy`,
        sourceProfileCode: builtIn.code,
        sourceProfileVersion: builtIn.version,
        sourceProfileIsBuiltin: true,
        fwCloudId: fwCloud.id,
      });
      expect(data).not.to.have.property('model');

      await auditRepository.delete({ call: PROFILE_CLONE_AUDIT_CALL });
    });

    it('should reject users without access to clone profiles and audit the failure', async () => {
      const auditRepository = db.getSource().manager.getRepository(AuditLog);
      await auditRepository.delete({ call: PROFILE_CLONE_AUDIT_CALL });
      const profile = await makeProfile({ code: `${codePrefix}forbidden-clone` });
      const regularUser = await createUser({ role: 0 });
      const regularUserSessionId = generateSession(regularUser);

      await request(app.express)
        .post(cloneUrl(profile.code, profile.versionSlot))
        .set('Cookie', [attachSession(regularUserSessionId)])
        .send({ code: `${codePrefix}forbidden-clone-copy` })
        .expect(403);

      const entries = await auditRepository.find({
        where: { call: PROFILE_CLONE_AUDIT_CALL },
      });
      expect(entries).to.have.length(1);
      expect(entries[0].status).to.be.eq(403);

      const data = JSON.parse(entries[0].data);
      expect(data).to.include({
        operation: 'clone',
        result: 'failure',
        profileCode: `${codePrefix}forbidden-clone-copy`,
        sourceProfileCode: profile.code,
        sourceProfileVersion: profile.versionSlot,
        fwCloudId: fwCloud.id,
      });

      await auditRepository.delete({ call: PROFILE_CLONE_AUDIT_CALL });
    });

    it('should not clone custom profiles owned by another user', async () => {
      const foreign = await makeProfile({
        code: `${codePrefix}foreign-clone`,
        userId: otherUser.id,
      });

      await request(app.express)
        .post(cloneUrl(foreign.code, foreign.versionSlot))
        .set('Cookie', [attachSession(adminUserSessionId)])
        .send({ code: `${codePrefix}foreign-clone-copy` })
        .expect(404);

      expect(storedReplicationProfileCodes(adminUser.id)).to.deep.eq([]);
    });
  });

  describe('POST /fwclouds/:fwcloud/profiles/:code/versions', () => {
    it('should rotate latest and preserve the complete previous model', async () => {
      const original = await makeProfile({
        code: `${codePrefix}versioned`,
        name: 'Original profile',
      });
      const previousModel = loadStoredReplicationProfileModel(original);
      await request(app.express)
        .post(`/fwclouds/${fwCloud.id}/profiles/${original.code}/versions`)
        .set('Cookie', [attachSession(adminUserSessionId)])
        .send(makeCreatePayload({ name: 'Updated template' }))
        .expect(201)
        .then(({ body }) => {
          expect(body.data).to.include({
            id: original.id,
            version: 'latest',
            hasPrevious: true,
            name: 'Updated template',
          });
        });
      await request(app.express)
        .get(`/fwclouds/${fwCloud.id}/profiles/${original.code}/previous`)
        .set('Cookie', [attachSession(adminUserSessionId)])
        .expect(200)
        .then(({ body }) => {
          expect(body.data).to.include({ version: 'previous', name: 'Original profile' });
          expect(body.data.model).to.deep.eq(previousModel);
        });
    });

    it('should reject built-in profile versioning', async () => {
      const builtIn = await makeProfile({
        code: `${codePrefix}builtin`,
        isBuiltin: true,
      });

      await request(app.express)
        .post(`/fwclouds/${fwCloud.id}/profiles/${builtIn.code}/versions`)
        .set('Cookie', [attachSession(adminUserSessionId)])
        .send(makeCreatePayload())
        .expect(403)
        .then((response) => {
          expect(response.body.message).to.contain(
            'Built-in profiles cannot be modified through this endpoint.',
          );
        });
    });

    it('should reject manual code and version overrides', async () => {
      const profile = await makeProfile({ code: `${codePrefix}manual-override` });

      await request(app.express)
        .post(`/fwclouds/${fwCloud.id}/profiles/${profile.code}/versions`)
        .set('Cookie', [attachSession(adminUserSessionId)])
        .send(makeCreatePayload({ code: `${codePrefix}other-code`, version: 99 }))
        .expect(422);
    });

    it('should reject invalid profile definitions and persistent secrets', async () => {
      const invalidProfile = await makeProfile({ code: `${codePrefix}invalid-version` });
      const secretProfile = await makeProfile({ code: `${codePrefix}secret-version` });

      await request(app.express)
        .post(`/fwclouds/${fwCloud.id}/profiles/${invalidProfile.code}/versions`)
        .set('Cookie', [attachSession(adminUserSessionId)])
        .send(
          makeCreatePayload({
            model: {
              compatibility: { target_kinds: ['cluster'] },
            },
          }),
        )
        .expect(422);

      await request(app.express)
        .post(`/fwclouds/${fwCloud.id}/profiles/${secretProfile.code}/versions`)
        .set('Cookie', [attachSession(adminUserSessionId)])
        .send(
          makeCreatePayload({
            model: {
              compatibility: { target_kinds: ['firewall'] },
              options: { password: 'must-not-persist' },
            },
          }),
        )
        .expect(422);
    });

    it('should enforce FWCloud access and custom profile isolation', async () => {
      const owned = await makeProfile({ code: `${codePrefix}owned-version` });
      const foreign = await makeProfile({
        code: `${codePrefix}foreign-version`,
        userId: otherUser.id,
      });
      const regularUser = await createUser({ role: 0 });
      const regularUserSessionId = generateSession(regularUser);

      await request(app.express)
        .post(`/fwclouds/${fwCloud.id}/profiles/${owned.code}/versions`)
        .set('Cookie', [attachSession(regularUserSessionId)])
        .send(makeCreatePayload())
        .expect(403);

      await request(app.express)
        .post(`/fwclouds/${fwCloud.id}/profiles/${foreign.code}/versions`)
        .set('Cookie', [attachSession(adminUserSessionId)])
        .send(makeCreatePayload())
        .expect(404);
    });
  });

  describe('GET /fwclouds/:fwcloud/profiles', () => {
    it('should return profile summaries with detail data for the wizard', async () => {
      const profile = await makeProfile({
        code: `${codePrefix}firewall`,
        category: 'Custom',
      });

      await request(app.express)
        .get(`/fwclouds/${fwCloud.id}/profiles`)
        .set('Cookie', [attachSession(adminUserSessionId)])
        .expect(200)
        .then((response) => {
          const result = response.body.data.find((item) => item.code === profile.code);

          expect(result).to.include({
            id: profile.id,
            code: profile.code,
            version: profile.versionSlot,
            name: profile.name,
            description: profile.description,
            targetKind: profile.targetKind,
            category: profile.category,
            templateId: profile.id,
            origin: 'custom',
            hasPrevious: false,
            isBuiltin: false,
            isCustom: true,
            userId: adminUser.id,
            createdAt: profile.createdAt,
            updatedAt: profile.updatedAt,
            is_built_in: false,
            user_id: adminUser.id,
          });
          expect(result.model).to.deep.equal(loadStoredReplicationProfileModel(profile));
          expect(result.templateError).to.be.null;
          expect(result.createdAt).to.be.a('string');
          expect(result.updatedAt).to.be.a('string');
        });
    });

    it('should list profiles whose model cannot be used marked, next to the valid ones, and leave out files that are not templates', async () => {
      const [valid, broken, unreadable] = await makeProfiles(
        { code: `${codePrefix}listed-valid` },
        { code: `${codePrefix}listed-broken` },
        { code: `${codePrefix}listed-unreadable` },
      );
      writeRawReplicationProfileModel(broken, invalidModel);
      writeRawReplicationProfileTemplate(unreadable, '{ broken');

      await request(app.express)
        .get(`/fwclouds/${fwCloud.id}/profiles`)
        .set('Cookie', [attachSession(adminUserSessionId)])
        .expect(200)
        .then((response) => {
          const listed = (code: string) =>
            response.body.data.find((profile) => profile.code === code);

          expect(listed(valid.code).model).to.deep.eq({ replicate: {}, options: {} });
          expect(listed(valid.code).templateError).to.be.null;
          expect(listed(broken.code).model).to.be.null;
          expect(listed(broken.code).templateError).to.deep.eq({
            reason: 'invalid_model',
            message: `Template "${broken.path}" of replication profile ${broken.code} (latest) does not contain a valid replication profile model.`,
          });
          expect(listed(unreadable.code)).to.be.undefined;
          expect(listed('default').templateError).to.be.null;
        });
    });

    it('should filter profiles by target kind and compatibility metadata', async () => {
      await makeProfiles(
        { code: `${codePrefix}firewall`, targetKind: 'firewall' },
        { code: `${codePrefix}cluster`, targetKind: 'cluster' },
        {
          code: `${codePrefix}compatible-cluster`,
          targetKind: 'firewall',
          model: {
            compatibility: {
              targetKinds: ['firewall', 'cluster'],
            },
            replicate: {},
            options: {},
          },
        },
      );

      await request(app.express)
        .get(`/fwclouds/${fwCloud.id}/profiles`)
        .query({ targetKind: 'cluster' })
        .set('Cookie', [attachSession(adminUserSessionId)])
        .expect(200)
        .then((response) => {
          const codes = response.body.data
            .map((profile) => profile.code)
            .filter((code) => code.startsWith(codePrefix));

          expect(codes).to.deep.equal([`${codePrefix}cluster`, `${codePrefix}compatible-cluster`]);
        });
    });

    it('should not include custom profiles owned by another user', async () => {
      await makeProfiles(
        { code: `${codePrefix}global`, isBuiltin: true },
        { code: `${codePrefix}owned` },
        { code: `${codePrefix}foreign`, userId: otherUser.id },
      );

      await request(app.express)
        .get(`/fwclouds/${fwCloud.id}/profiles`)
        .set('Cookie', [attachSession(adminUserSessionId)])
        .expect(200)
        .then((response) => {
          const codes = response.body.data
            .map((profile) => profile.code)
            .filter((code) => code.startsWith(codePrefix));

          expect(codes).to.deep.equal([`${codePrefix}global`, `${codePrefix}owned`]);
        });
    });

    it('should filter profiles by origin', async () => {
      await makeProfiles(
        { code: `${codePrefix}builtin`, isBuiltin: true },
        { code: `${codePrefix}custom` },
      );

      await request(app.express)
        .get(`/fwclouds/${fwCloud.id}/profiles`)
        .query({ origin: 'builtin' })
        .set('Cookie', [attachSession(adminUserSessionId)])
        .expect(200)
        .then((response) => {
          const codes = response.body.data
            .map((profile) => profile.code)
            .filter((code) => code.startsWith(codePrefix));

          expect(codes).to.deep.equal([`${codePrefix}builtin`]);
        });

      await request(app.express)
        .get(`/fwclouds/${fwCloud.id}/profiles`)
        .query({ origin: 'custom' })
        .set('Cookie', [attachSession(adminUserSessionId)])
        .expect(200)
        .then((response) => {
          const codes = response.body.data
            .map((profile) => profile.code)
            .filter((code) => code.startsWith(codePrefix));

          expect(codes).to.deep.equal([`${codePrefix}custom`]);
        });

      await request(app.express)
        .get(`/fwclouds/${fwCloud.id}/profiles`)
        .query({ origin: 'all' })
        .set('Cookie', [attachSession(adminUserSessionId)])
        .expect(200)
        .then((response) => {
          const codes = response.body.data
            .map((profile) => profile.code)
            .filter((code) => code.startsWith(codePrefix));

          expect(codes).to.deep.equal([`${codePrefix}builtin`, `${codePrefix}custom`]);
        });
    });

    it('should filter profiles by search text', async () => {
      await makeProfiles(
        { code: `${codePrefix}category-hit`, category: 'LAN' },
        { code: `${codePrefix}description-hit`, description: 'Copies LAN rules' },
        { code: `${codePrefix}lan-code`, name: 'Plain profile' },
        { code: `${codePrefix}name-hit`, name: 'LAN template' },
        { code: `${codePrefix}outside`, name: 'WAN template' },
      );

      await request(app.express)
        .get(`/fwclouds/${fwCloud.id}/profiles`)
        .query({ search: 'lan' })
        .set('Cookie', [attachSession(adminUserSessionId)])
        .expect(200)
        .then((response) => {
          const codes = response.body.data
            .map((profile) => profile.code)
            .filter((code) => code.startsWith(codePrefix));

          expect(codes).to.have.members([
            `${codePrefix}category-hit`,
            `${codePrefix}description-hit`,
            `${codePrefix}lan-code`,
            `${codePrefix}name-hit`,
          ]);
        });
    });

    it('should return the latest custom profile version by default', async () => {
      const code = `${codePrefix}catalog-latest`;
      await makeProfile({
        code,
        version: 2,
        name: 'Preferred catalog version',
        previous: { version: 1 },
      });

      await request(app.express)
        .get(`/fwclouds/${fwCloud.id}/profiles`)
        .set('Cookie', [attachSession(adminUserSessionId)])
        .expect(200)
        .then((response) => {
          const matches = response.body.data.filter((item) => item.code === code);

          expect(matches).to.have.length(1);
          expect(matches[0]).to.include({
            code,
            version: 'latest',
            name: 'Preferred catalog version',
            hasPrevious: true,
          });
        });
    });

    it('should reject invalid catalog filters', async () => {
      await request(app.express)
        .get(`/fwclouds/${fwCloud.id}/profiles`)
        .query({ targetKind: 'gateway' })
        .set('Cookie', [attachSession(adminUserSessionId)])
        .expect(400)
        .then((response) => {
          expect(response.body.errors.targetKind[0]).to.contain('targetKind');
        });

      await request(app.express)
        .get(`/fwclouds/${fwCloud.id}/profiles`)
        .query({ origin: 'external' })
        .set('Cookie', [attachSession(adminUserSessionId)])
        .expect(400)
        .then((response) => {
          expect(response.body.errors.origin[0]).to.contain('origin');
        });

      await request(app.express)
        .get(`/fwclouds/${fwCloud.id}/profiles`)
        .query({ includeDeprecated: 'true' })
        .set('Cookie', [attachSession(adminUserSessionId)])
        .expect(400)
        .then((response) => {
          // Templates are no longer deprecated: the filter is gone.
          expect(response.body.errors.includeDeprecated).to.deep.eq([
            'Unsupported catalog filter.',
          ]);
        });
    });
  });

  describe('GET /fwclouds/:fwcloud/profiles/:code/:version', () => {
    it('should return a selected profile detail', async () => {
      const profile = await makeProfile({ code: `${codePrefix}detail` });

      await request(app.express)
        .get(`/fwclouds/${fwCloud.id}/profiles/${profile.code}/${profile.versionSlot}`)
        .set('Cookie', [attachSession(adminUserSessionId)])
        .expect(200)
        .then((response) => {
          expect(response.body.data).to.include({
            id: profile.id,
            code: profile.code,
            version: profile.versionSlot,
            targetKind: profile.targetKind,
          });
          expect(response.body.data.model).to.deep.equal(
            loadStoredReplicationProfileModel(profile),
          );
        });
    });

    it('should answer with a controlled error when the profile template cannot be used', async () => {
      const profile = await makeProfile({ code: `${codePrefix}unusable-template` });
      const detail = () =>
        request(app.express)
          .get(`/fwclouds/${fwCloud.id}/profiles/${profile.code}/${profile.versionSlot}`)
          .set('Cookie', [attachSession(adminUserSessionId)])
          .expect(500);

      writeRawReplicationProfileModel(profile, invalidModel);
      expect((await detail()).body.message).to.be.eq(
        `Template "${profile.path}" of replication profile ${profile.code} (latest) does not contain a valid replication profile model.`,
      );

      writeRawReplicationProfileTemplate(profile, '{ broken');
      expect((await detail()).body.message).to.match(
        new RegExp(`^Template "${profile.path}" is not valid JSON`),
      );

      removeReplicationProfileFixture(profile);
      await request(app.express)
        .get(`/fwclouds/${fwCloud.id}/profiles/${profile.code}/${profile.versionSlot}`)
        .set('Cookie', [attachSession(adminUserSessionId)])
        .expect(404);
    });

    it('should reject users without access to the FWCloud', async () => {
      const profile = await makeProfile({ code: `${codePrefix}forbidden` });
      const regularUser = await createUser({ role: 0 });
      const regularUserSessionId = generateSession(regularUser);

      await request(app.express)
        .get(`/fwclouds/${fwCloud.id}/profiles/${profile.code}/${profile.versionSlot}`)
        .set('Cookie', [attachSession(regularUserSessionId)])
        .expect(401);
    });

    it('should not return custom profiles owned by another user', async () => {
      const profile = await makeProfile({
        code: `${codePrefix}foreign-detail`,
        userId: otherUser.id,
      });

      await request(app.express)
        .get(`/fwclouds/${fwCloud.id}/profiles/${profile.code}/${profile.versionSlot}`)
        .set('Cookie', [attachSession(adminUserSessionId)])
        .expect(404);
    });
  });

  describe('POST /fwclouds/:fwcloud/profiles/:code/rollback', () => {
    it('restores previous and exposes both logical versions with full models', async () => {
      const profile = await makeProfile();
      const originalModel = loadStoredReplicationProfileModel(profile);
      const url = `/fwclouds/${fwCloud.id}/profiles/${profile.code}`;
      await request(app.express)
        .post(`${url}/versions`)
        .set('Cookie', [attachSession(adminUserSessionId)])
        .send(makeCreatePayload({ name: 'Updated template' }))
        .expect(201);
      await request(app.express)
        .post(`${url}/rollback`)
        .set('Cookie', [attachSession(adminUserSessionId)])
        .expect(200)
        .then(({ body }) => {
          expect(body.data).to.include({
            version: 'latest',
            hasPrevious: true,
            name: 'Updated template',
          });
          expect(body.data.model).to.deep.eq(originalModel);
        });
      await request(app.express)
        .get(`${url}/previous`)
        .set('Cookie', [attachSession(adminUserSessionId)])
        .expect(200)
        .then(({ body }) =>
          expect(body.data).to.include({ version: 'previous', name: 'Updated template' }),
        );
      await request(app.express)
        .get(`${url}/1`)
        .set('Cookie', [attachSession(adminUserSessionId)])
        .expect(404);
    });

    it('rejects rollback without previous and protects built-ins and other owners', async () => {
      const profile = await makeProfile();
      await request(app.express)
        .post(`/fwclouds/${fwCloud.id}/profiles/${profile.code}/rollback`)
        .set('Cookie', [attachSession(adminUserSessionId)])
        .expect(409);
      await request(app.express)
        .post(`/fwclouds/${fwCloud.id}/profiles/default/rollback`)
        .set('Cookie', [attachSession(adminUserSessionId)])
        .expect(403);
      const foreign = await makeProfile({ code: `${codePrefix}foreign`, userId: otherUser.id });
      await request(app.express)
        .post(`/fwclouds/${fwCloud.id}/profiles/${foreign.code}/rollback`)
        .set('Cookie', [attachSession(adminUserSessionId)])
        .expect(404);
      await request(app.express)
        .post(`/fwclouds/${fwCloud.id}/profiles/${profile.code}/rollback`)
        .set('Cookie', [attachSession(generateSession(otherUser))])
        .expect(403);
    });

    it('rejects dotted names for create, edit, clone, validation and capture', async () => {
      const profile = await makeProfile();
      for (const [endpoint, body] of [
        ['', makeCreatePayload({ name: 'Bad.Template' })],
        ['/validate', makeCreatePayload({ name: 'Bad.Template' })],
        [`/${profile.code}/versions`, makeCreatePayload({ name: 'Bad.Template' })],
        [`/${profile.code}/latest/clone`, { name: 'Bad.Template' }],
        ['/from-source', { name: 'Bad.Template', source: { kind: 'firewall', id: 1 } }],
      ] as const) {
        await request(app.express)
          .post(`/fwclouds/${fwCloud.id}/profiles${endpoint}`)
          .set('Cookie', [attachSession(adminUserSessionId)])
          .send(body)
          .expect(422)
          .then(({ body }) => expect(body.errors.name.join(' ')).to.contain('dots'));
      }
      expect(storedReplicationProfileCodes(adminUser.id)).to.deep.eq([profile.code]);
      expect(storedProfile(profile.code)).to.deep.eq(profile);
    });
  });

  describe('DELETE /fwclouds/:fwcloud/profiles/:code/:version', () => {
    const deleteUrl = (code: string, version: string) =>
      `/fwclouds/${fwCloud.id}/profiles/${code}/${version}`;

    it('should promote previous with the current name when latest is deleted and allow editing it', async () => {
      const code = `${codePrefix}remove-latest`;
      const latest = await makeProfile({
        code,
        version: 2,
        previous: { version: 1, name: 'Previous profile' },
      });
      await request(app.express)
        .delete(deleteUrl(code, 'latest'))
        .set('Cookie', [attachSession(adminUserSessionId)])
        .expect(200);
      expect(templateExists({ ...latest, versionSlot: 'previous' })).to.be.false;
      await request(app.express)
        .get(deleteUrl(code, 'latest'))
        .set('Cookie', [attachSession(adminUserSessionId)])
        .expect(200)
        .then(({ body }) =>
          expect(body.data).to.include({
            id: latest.id,
            templateId: latest.id,
            version: 'latest',
            hasPrevious: false,
            name: latest.name,
          }),
        );
      await request(app.express)
        .post(`/fwclouds/${fwCloud.id}/profiles/${code}/versions`)
        .set('Cookie', [attachSession(adminUserSessionId)])
        .send(makeCreatePayload({ name: 'Edited template' }))
        .expect(201);
      expect(storedReplicationProfile(latest).document.versions).to.have.all.keys(
        'latest',
        'previous',
      );
    });

    it('should permanently remove every owned version and template in one request', async () => {
      const code = `${codePrefix}remove-all`;
      const profile = await makeProfile({ code, version: 3, previous: { version: 2 } });
      const [foreign, builtIn, unrelated] = await makeProfiles(
        { code, version: 3, userId: otherUser.id },
        { code, version: 3, isBuiltin: true },
        { code: `${codePrefix}keep` },
      );

      await request(app.express)
        .delete(deleteUrl(code, profile.versionSlot))
        .query({ allVersions: true, templateId: profile.id })
        .set('Cookie', [attachSession(adminUserSessionId)])
        .expect(200)
        .then((response) => {
          expect(response.body.data).to.include({ id: profile.id, code, version: 'latest' });
        });

      expect(templateExists(profile)).to.be.false;
      for (const kept of [foreign, builtIn, unrelated]) {
        expect(storedReplicationProfileVersion(kept)).to.deep.eq(kept);
      }
      await request(app.express)
        .get(`/fwclouds/${fwCloud.id}/profiles?origin=custom`)
        .set('Cookie', [attachSession(adminUserSessionId)])
        .expect(200)
        .then((response) => {
          expect(response.body.data.map((profile) => profile.code)).not.to.include(code);
        });
    });

    it('should remove only the requested version when allVersions is false', async () => {
      const code = `${codePrefix}remove-one-explicit`;
      const latest = await makeProfile({ code, version: 2, previous: { version: 1 } });

      await request(app.express)
        .delete(deleteUrl(code, latest.versionSlot))
        .query({ allVersions: false })
        .set('Cookie', [attachSession(adminUserSessionId)])
        .expect(200);

      expect(templateExists(latest)).to.be.true;
      expect(templateExists({ ...latest, versionSlot: 'previous' })).to.be.false;
    });

    it('should reject invalid allVersions values without deleting any versions or templates', async () => {
      const code = `${codePrefix}invalid-remove-mode`;
      const profile = await makeProfile({ code, version: 2, previous: { version: 1 } });
      const stored = storedReplicationProfile(profile);

      for (const query of [
        'allVersions=yes',
        'allVersions=1',
        'allVersions=TRUE',
        'allVersions=',
        'allVersions=true&allVersions=false',
        'allVersions[value]=true',
      ]) {
        await request(app.express)
          .delete(`${deleteUrl(code, profile.versionSlot)}?${query}`)
          .set('Cookie', [attachSession(adminUserSessionId)])
          .expect(400);
      }

      expect(storedReplicationProfile(profile)).to.deep.eq(stored);
    });

    it('should not permanently remove a profile when the requested version does not exist', async () => {
      const profile = await makeProfile({ code: `${codePrefix}missing-version` });

      await request(app.express)
        .delete(deleteUrl(profile.code, 'previous'))
        .query({ allVersions: true })
        .set('Cookie', [attachSession(adminUserSessionId)])
        .expect(404);

      expect(storedProfile(profile.code)).to.deep.eq(profile);
    });

    it('should delete a custom profile, remove it from the catalog, and allow recreation', async () => {
      const profile = await makeProfile({ code: `${codePrefix}remove`, version: 2 });

      await request(app.express)
        .delete(deleteUrl(profile.code, profile.versionSlot))
        .set('Cookie', [attachSession(adminUserSessionId)])
        .expect(200)
        .then((response) => {
          expect(response.body.data).to.include({
            id: profile.id,
            code: profile.code,
            version: profile.versionSlot,
            is_built_in: false,
            user_id: adminUser.id,
          });
          expect(response.body.data.model).to.deep.eq({ replicate: {}, options: {} });
        });

      expect(templateExists(profile)).to.be.false;

      await request(app.express)
        .get(`/fwclouds/${fwCloud.id}/profiles`)
        .set('Cookie', [attachSession(adminUserSessionId)])
        .expect(200)
        .then((response) => {
          const codes = response.body.data.map((item) => item.code);
          expect(codes).not.to.include(profile.code);
        });

      await request(app.express)
        .get(`/fwclouds/${fwCloud.id}/profiles/${profile.code}/${profile.versionSlot}`)
        .set('Cookie', [attachSession(adminUserSessionId)])
        .expect(404);

      await request(app.express)
        .post(`/fwclouds/${fwCloud.id}/profiles`)
        .set('Cookie', [attachSession(adminUserSessionId)])
        .send(makeCreatePayload({ code: profile.code, version: 'latest' }))
        .expect(201)
        .then((response) => {
          expect(response.body.data).to.include({
            code: profile.code,
            version: profile.versionSlot,
            is_built_in: false,
            user_id: adminUser.id,
          });
          // A new template, not the removed one back: its id is free again.
          expect(response.body.data.hasPrevious).to.be.false;
          expect(loadStoredReplicationProfileModel(storedProfile(profile.code))).to.deep.eq(
            makeCreatePayload().model,
          );
        });
    });

    it('should delete a custom profile whose model the validator no longer accepts', async () => {
      const profile = await makeProfile({ code: `${codePrefix}remove-invalid-model` });
      writeRawReplicationProfileModel(profile, invalidModel);

      await request(app.express)
        .delete(deleteUrl(profile.code, profile.versionSlot))
        .set('Cookie', [attachSession(adminUserSessionId)])
        .expect(200)
        .then((response) => {
          expect(response.body.data).to.include({ id: profile.id, code: profile.code });
          expect(response.body.data.model).to.be.null;
          expect(response.body.data.templateError).to.include({ reason: 'invalid_model' });
        });

      expect(templateExists(profile)).to.be.false;
    });

    it('should reject built-in profile removal', async () => {
      const builtIn = await makeProfile({ code: `${codePrefix}builtin-delete`, isBuiltin: true });

      for (const allVersions of [false, true]) {
        await request(app.express)
          .delete(deleteUrl(builtIn.code, builtIn.versionSlot))
          .query({ allVersions })
          .set('Cookie', [attachSession(adminUserSessionId)])
          .expect(403)
          .then((response) => {
            expect(response.body.message).to.contain('Built-in profiles cannot be deleted.');
          });
      }

      expect(storedReplicationProfileVersion(builtIn)).to.deep.eq(builtIn);
    });

    it('should not remove custom profiles owned by another user', async () => {
      const foreign = await makeProfile({
        code: `${codePrefix}foreign-delete`,
        userId: otherUser.id,
      });

      for (const allVersions of [false, true]) {
        await request(app.express)
          .delete(deleteUrl(foreign.code, foreign.versionSlot))
          .query({ allVersions })
          .set('Cookie', [attachSession(adminUserSessionId)])
          .expect(404);
      }

      expect(storedReplicationProfileVersion(foreign)).to.deep.eq(foreign);
    });

    it('should reject users without access to the FWCloud', async () => {
      const profile = await makeProfile({ code: `${codePrefix}forbidden-delete` });
      const regularUser = await createUser({ role: 0 });
      const regularUserSessionId = generateSession(regularUser);

      for (const allVersions of [false, true]) {
        await request(app.express)
          .delete(deleteUrl(profile.code, profile.versionSlot))
          .query({ allVersions })
          .set('Cookie', [attachSession(regularUserSessionId)])
          .expect(403);
      }

      expect(storedProfile(profile.code)).to.deep.eq(profile);
    });

    it('should audit the removal', async () => {
      await db
        .getSource()
        .manager.getRepository(AuditLog)
        .delete({ call: PROFILE_REMOVE_AUDIT_CALL });
      const profile = await makeProfile({ code: `${codePrefix}audited-delete`, version: 3 });

      await request(app.express)
        .delete(deleteUrl(profile.code, profile.versionSlot))
        .set('Cookie', [attachSession(adminUserSessionId)])
        .expect(200);

      const entries = await db
        .getSource()
        .manager.getRepository(AuditLog)
        .find({ where: { call: PROFILE_REMOVE_AUDIT_CALL } });

      expect(entries).to.have.length(1);
      expect(entries[0].userId).to.be.eq(adminUser.id);
      expect(entries[0].fwCloudId).to.be.eq(fwCloud.id);

      const data = JSON.parse(entries[0].data);
      expect(data.profileId).to.be.eq(profile.id);
      expect(data.profileCode).to.be.eq(profile.code);
      expect(data.profileVersion).to.be.eq(profile.version);
      expect(data.operation).to.be.eq('remove');
      expect(data.removed).to.be.true;
      expect(data.allVersions).to.be.false;
      expect(data.removedVersions).to.deep.eq([profile.version]);
      expect(data.removedVersionCount).to.be.eq(1);
      expect(data).not.to.have.property('previous');
      expect(data).not.to.have.property('current');

      await db
        .getSource()
        .manager.getRepository(AuditLog)
        .delete({ call: PROFILE_REMOVE_AUDIT_CALL });
    });

    it('should audit permanent removal once with every removed version', async () => {
      const auditRepository = db.getSource().manager.getRepository(AuditLog);
      await auditRepository.delete({ call: PROFILE_REMOVE_AUDIT_CALL });
      const code = `${codePrefix}audited-permanent-delete`;
      const profile = await makeProfile({ code, version: 5, previous: { version: 3 } });

      await request(app.express)
        .delete(deleteUrl(code, profile.versionSlot))
        .query({ allVersions: true })
        .set('Cookie', [attachSession(adminUserSessionId)])
        .expect(200);

      const entries = await auditRepository.find({ where: { call: PROFILE_REMOVE_AUDIT_CALL } });
      expect(entries).to.have.length(1);
      expect(entries[0].userId).to.be.eq(adminUser.id);
      expect(entries[0].fwCloudId).to.be.eq(fwCloud.id);
      expect(entries[0].description).to.contain('permanently removed (2 versions)');
      const data = JSON.parse(entries[0].data);
      expect(data).to.include({
        operation: 'remove',
        result: 'success',
        profileCode: code,
        profileVersion: 5,
        removed: true,
        allVersions: true,
        removedVersionCount: 2,
      });
      expect(data.removedVersions).to.deep.eq([3, 5]);
      expect(data).not.to.have.property('model');

      await auditRepository.delete({ call: PROFILE_REMOVE_AUDIT_CALL });
    });

    it('should reject applying a profile after it has been removed', async () => {
      const profile = await makeProfile({ code: `${codePrefix}removed-apply` });
      const firewallRepository = db.getSource().manager.getRepository(Firewall);
      const sourceFirewall = await firewallRepository.save({
        name: StringHelper.randomize(10),
        fwCloudId: fwCloud.id,
      });
      const targetFirewall = await firewallRepository.save({
        name: StringHelper.randomize(10),
        fwCloudId: fwCloud.id,
      });

      await request(app.express)
        .delete(deleteUrl(profile.code, profile.versionSlot))
        .set('Cookie', [attachSession(adminUserSessionId)])
        .expect(200);

      await request(app.express)
        .post(`/fwclouds/${fwCloud.id}/profiles/${profile.code}/${profile.versionSlot}/apply`)
        .set('Cookie', [attachSession(adminUserSessionId)])
        .send({
          sourceProfile: { firewallId: sourceFirewall.id, interfaceRoles: {} },
          target: { kind: 'firewall', id: targetFirewall.id },
          interfaceRoleMapping: {},
          mode: 'dry_run',
        })
        .expect(404);
    });
  });

  describe('POST /fwclouds/:fwcloud/profiles/:code/:version/apply', () => {
    let sourceFirewall: Firewall;
    let targetFirewall: Firewall;
    let profile: ReplicationProfile;

    const applyBody = () => ({
      sourceProfile: {
        firewallId: sourceFirewall.id,
        interfaceRoles: {},
      },
      target: { kind: 'firewall', id: targetFirewall.id },
      interfaceRoleMapping: {},
      mode: 'dry_run',
    });

    const applyUrl = (code: string = profile.code, version: string = profile.versionSlot) =>
      `/fwclouds/${fwCloud.id}/profiles/${code}/${version}/apply`;

    beforeEach(async () => {
      profile = await makeProfile({ code: `${codePrefix}apply` });

      const firewallRepository = db.getSource().manager.getRepository(Firewall);
      sourceFirewall = await firewallRepository.save({
        name: StringHelper.randomize(10),
        fwCloudId: fwCloud.id,
      });
      targetFirewall = await firewallRepository.save({
        name: StringHelper.randomize(10),
        fwCloudId: fwCloud.id,
      });

      await db
        .getSource()
        .manager.getRepository(AuditLog)
        .delete({ call: PROFILE_APPLICATION_AUDIT_CALL });
    });

    it('should reject guest users', async () => {
      await request(app.express).post(applyUrl()).send(applyBody()).expect(401);
    });

    it('should reject users without access to the FWCloud', async () => {
      const regularUser = await createUser({ role: 0 });
      const regularUserSessionId = generateSession(regularUser);

      await request(app.express)
        .post(applyUrl())
        .set('Cookie', [attachSession(regularUserSessionId)])
        .send(applyBody())
        .expect(401);
    });

    it('should allow users with access to the FWCloud to apply their profiles', async () => {
      const regularUser = await createUser({ role: 0 });
      regularUser.fwClouds = [fwCloud];
      await db.getSource().manager.getRepository(User).save(regularUser);
      const regularUserSessionId = generateSession(regularUser);
      const ownedProfile = await makeProfile({
        code: `${codePrefix}apply-owned`,
        userId: regularUser.id,
      });

      await request(app.express)
        .post(applyUrl(ownedProfile.code, ownedProfile.versionSlot))
        .set('Cookie', [attachSession(regularUserSessionId)])
        .send(applyBody())
        .expect(200)
        .then((response) => {
          expect(response.body.data.mode).to.be.eq('dry_run');
          expect(response.body.data.applied).to.be.false;
        });
    });

    it('should audit the application attempt', async () => {
      await request(app.express)
        .post(applyUrl())
        .set('Cookie', [attachSession(adminUserSessionId)])
        .send(applyBody())
        .expect(200);

      const entries = await db
        .getSource()
        .manager.getRepository(AuditLog)
        .find({ where: { call: PROFILE_APPLICATION_AUDIT_CALL } });

      expect(entries).to.have.length(1);
      expect(entries[0].userId).to.be.eq(adminUser.id);
      expect(entries[0].fwCloudId).to.be.eq(fwCloud.id);

      const data = JSON.parse(entries[0].data);
      expect(data.profileCode).to.be.eq(profile.code);
      expect(data.status).to.be.eq('success');
    });

    it('should not leak transient wizard credentials into any audit log entry', async () => {
      const secretMarker = `e2e-wizard-secret-${Date.now()}`;

      await request(app.express)
        .post(applyUrl())
        .set('Cookie', [attachSession(adminUserSessionId)])
        .send({
          ...applyBody(),
          credentials: { username: 'root', password: secretMarker },
        })
        .expect(200);

      const leakedRows = await db
        .getSource()
        .query('SELECT COUNT(*) AS n FROM audit_logs WHERE data LIKE ? OR `desc` LIKE ?', [
          `%${secretMarker}%`,
          `%${secretMarker}%`,
        ]);
      expect(Number(leakedRows[0].n)).to.be.eq(0);
    });

    it('should reject invalid bodies', async () => {
      await request(app.express)
        .post(applyUrl())
        .set('Cookie', [attachSession(adminUserSessionId)])
        .send({ ...applyBody(), mode: 'invalid-mode' })
        .expect(422);
    });

    it('should return 404 for unknown profiles', async () => {
      await request(app.express)
        .post(applyUrl(`${codePrefix}missing`, 'latest'))
        .set('Cookie', [attachSession(adminUserSessionId)])
        .send(applyBody())
        .expect(404);
    });
  });

  describe('custom profiles of a user across FWClouds', () => {
    let owner: User;
    let ownerSessionId: string;
    let otherUserSessionId: string;
    let otherFwCloud: FwCloud;
    let profile: ReplicationProfile;
    let sourceFirewall: Firewall;
    let targetFirewall: Firewall;

    const catalogUrl = (cloud: FwCloud): string => `/fwclouds/${cloud.id}/profiles`;

    const profileUrl = (cloud: FwCloud): string =>
      `${catalogUrl(cloud)}/${profile.code}/${profile.versionSlot}`;

    const applyBody = (
      overrides: { sourceFirewallId?: number; targetFirewallId?: number } = {},
    ) => ({
      sourceProfile: {
        firewallId: overrides.sourceFirewallId ?? sourceFirewall.id,
        interfaceRoles: {},
      },
      target: { kind: 'firewall', id: overrides.targetFirewallId ?? targetFirewall.id },
      interfaceRoleMapping: {},
      mode: 'dry_run',
    });

    const listedProfiles = async (cloud: FwCloud, sessionId: string): Promise<any[]> =>
      (
        await request(app.express)
          .get(catalogUrl(cloud))
          .set('Cookie', [attachSession(sessionId)])
          .expect(200)
      ).body.data;

    /**
     * A mutating request takes the edit lock of its FWCloud for its session and
     * here every request is a new one, so a FWCloud member would be locked out
     * by its own previous request.
     */
    const releaseFwCloudLocks = (): Promise<void> =>
      db.getSource().query('UPDATE fwcloud SET locked = 0, locked_by = NULL');

    beforeEach(async () => {
      otherFwCloud = await db
        .getSource()
        .manager.getRepository(FwCloud)
        .save({ name: StringHelper.randomize(10), locked: false, locked_by: null });

      // Both users can access both FWClouds: only the owner must see the profile.
      owner = await createUser({ role: 0 });
      owner.fwClouds = [fwCloud, otherFwCloud];
      otherUser.fwClouds = [fwCloud, otherFwCloud];
      await db.getSource().manager.getRepository(User).save([owner, otherUser]);
      ownerSessionId = generateSession(owner);
      otherUserSessionId = generateSession(otherUser);

      await request(app.express)
        .post(catalogUrl(fwCloud))
        .set('Cookie', [attachSession(ownerSessionId)])
        .send(makeCreatePayload({ code: `${codePrefix}reusable` }))
        .expect(201);
      profile = storedReplicationProfileVersion({
        userId: owner.id,
        code: `${codePrefix}reusable`,
      });
      await releaseFwCloudLocks();

      // The profile is used in the FWCloud it was not created from.
      const firewallRepository = db.getSource().manager.getRepository(Firewall);
      sourceFirewall = await firewallRepository.save({
        name: StringHelper.randomize(10),
        fwCloudId: otherFwCloud.id,
      });
      targetFirewall = await firewallRepository.save({
        name: StringHelper.randomize(10),
        fwCloudId: otherFwCloud.id,
      });
    });

    afterEach(() => {
      fs.rmSync(getUserReplicationProfileTemplatesDirectory(owner.id), {
        recursive: true,
        force: true,
      });
    });

    it('should belong to the user who creates it, whatever the FWCloud it is created from', async () => {
      expect(profile.userId).to.be.eq(owner.id);
      expect(profile.path).to.be.eq(`${owner.id}/${profile.code}.json`);
    });

    it('should list the profile to its owner from every FWCloud, with the built-in ones', async () => {
      for (const cloud of [fwCloud, otherFwCloud]) {
        const profiles = await listedProfiles(cloud, ownerSessionId);
        const listed = profiles.find((item) => item.id === profile.id);

        expect(listed, `FWCloud ${cloud.id}`).not.to.be.undefined;
        expect(listed.isCustom).to.be.true;
        expect(listed.userId).to.be.eq(owner.id);
        expect(listed.user_id).to.be.eq(owner.id);
        expect(listed).not.to.have.property('fwcloudId');
        expect(listed.model).to.deep.eq(loadStoredReplicationProfileModel(profile));
        expect(profiles.some((item) => item.isBuiltin && item.userId === null)).to.be.true;
      }

      const customProfiles = await request(app.express)
        .get(catalogUrl(otherFwCloud))
        .query({ origin: 'custom' })
        .set('Cookie', [attachSession(ownerSessionId)])
        .expect(200);
      expect(customProfiles.body.data.map((item) => item.id)).to.deep.eq([profile.id]);
    });

    it('should return the profile to its owner from every FWCloud', async () => {
      for (const cloud of [fwCloud, otherFwCloud]) {
        await request(app.express)
          .get(profileUrl(cloud))
          .set('Cookie', [attachSession(ownerSessionId)])
          .expect(200)
          .then((response) => {
            expect(response.body.data.id).to.be.eq(profile.id);
            expect(response.body.data.model).to.deep.eq(loadStoredReplicationProfileModel(profile));
          });
      }
    });

    it('should apply the profile in another FWCloud of its owner', async () => {
      await request(app.express)
        .post(`${profileUrl(otherFwCloud)}/apply`)
        .set('Cookie', [attachSession(ownerSessionId)])
        .send(applyBody())
        .expect(200)
        .then((response) => {
          expect(response.body.data.mode).to.be.eq('dry_run');
          expect(response.body.data.applied).to.be.false;
        });
    });

    it('should clone, version and delete the profile from another FWCloud of its owner', async () => {
      await request(app.express)
        .post(`${profileUrl(otherFwCloud)}/clone`)
        .set('Cookie', [attachSession(ownerSessionId)])
        .send({ code: `${codePrefix}reusable-copy` })
        .expect(201)
        .then((response) => {
          expect(response.body.data.userId).to.be.eq(owner.id);
        });

      await releaseFwCloudLocks();
      await request(app.express)
        .post(`${catalogUrl(otherFwCloud)}/${profile.code}/versions`)
        .set('Cookie', [attachSession(ownerSessionId)])
        .send(makeCreatePayload())
        .expect(201)
        .then((response) => {
          expect(response.body.data.version).to.be.eq('latest');
          expect(response.body.data.userId).to.be.eq(owner.id);
        });

      await releaseFwCloudLocks();
      await request(app.express)
        .delete(`${profileUrl(otherFwCloud)}?allVersions=true`)
        .set('Cookie', [attachSession(ownerSessionId)])
        .expect(200);

      expect(templateExists(profile)).to.be.false;
      expect(storedReplicationProfileCodes(owner.id)).to.deep.eq([`${codePrefix}reusable-copy`]);
    });

    it('should hide the profile from another user with access to the same FWClouds', async () => {
      for (const cloud of [fwCloud, otherFwCloud]) {
        const profiles = await listedProfiles(cloud, otherUserSessionId);

        expect(profiles.some((item) => item.id === profile.id)).to.be.false;
        expect(profiles.some((item) => item.isBuiltin)).to.be.true;

        await request(app.express)
          .get(profileUrl(cloud))
          .set('Cookie', [attachSession(otherUserSessionId)])
          .expect(404);
      }
    });

    it('should not let another user apply, clone, version or delete the profile', async () => {
      await request(app.express)
        .post(`${profileUrl(otherFwCloud)}/apply`)
        .set('Cookie', [attachSession(otherUserSessionId)])
        .send(applyBody())
        .expect(404);

      await releaseFwCloudLocks();
      await request(app.express)
        .post(`${profileUrl(otherFwCloud)}/clone`)
        .set('Cookie', [attachSession(otherUserSessionId)])
        .send({ code: `${codePrefix}stolen-copy` })
        .expect(404);

      await releaseFwCloudLocks();
      await request(app.express)
        .post(`${catalogUrl(otherFwCloud)}/${profile.code}/versions`)
        .set('Cookie', [attachSession(otherUserSessionId)])
        .send(makeCreatePayload())
        .expect(404);

      await releaseFwCloudLocks();
      await request(app.express)
        .delete(profileUrl(otherFwCloud))
        .set('Cookie', [attachSession(otherUserSessionId)])
        .expect(404);

      expect(storedReplicationProfileCodes(owner.id)).to.deep.eq([profile.code]);
      expect(storedReplicationProfileCodes(otherUser.id)).to.deep.eq([]);
      expect(storedReplicationProfileVersion(profile)).to.deep.eq(profile);
    });

    it('should hide the profile from an administrator who does not own it', async () => {
      const profiles = await listedProfiles(fwCloud, adminUserSessionId);

      expect(profiles.some((item) => item.id === profile.id)).to.be.false;

      await request(app.express)
        .get(profileUrl(fwCloud))
        .set('Cookie', [attachSession(adminUserSessionId)])
        .expect(404);
    });

    it('should let another user have a profile with the same code and version', async () => {
      await request(app.express)
        .post(catalogUrl(fwCloud))
        .set('Cookie', [attachSession(otherUserSessionId)])
        .send(makeCreatePayload({ code: profile.code, name: `${codePrefix}Other profile` }))
        .expect(201)
        .then((response) => {
          expect(response.body.data.id).not.to.be.eq(profile.id);
          expect(response.body.data.userId).to.be.eq(otherUser.id);
        });

      await request(app.express)
        .get(profileUrl(fwCloud))
        .set('Cookie', [attachSession(ownerSessionId)])
        .expect(200)
        .then((response) => {
          expect(response.body.data.id).to.be.eq(profile.id);
        });
    });

    it('should still require access to the FWCloud the profile is used from', async () => {
      owner.fwClouds = [fwCloud];
      await db.getSource().manager.getRepository(User).save(owner);

      await request(app.express)
        .get(catalogUrl(otherFwCloud))
        .set('Cookie', [attachSession(ownerSessionId)])
        .expect(401);

      await request(app.express)
        .get(profileUrl(otherFwCloud))
        .set('Cookie', [attachSession(ownerSessionId)])
        .expect(401);

      await request(app.express)
        .post(`${profileUrl(otherFwCloud)}/apply`)
        .set('Cookie', [attachSession(ownerSessionId)])
        .send(applyBody())
        .expect(401);

      await request(app.express)
        .get(profileUrl(fwCloud))
        .set('Cookie', [attachSession(ownerSessionId)])
        .expect(200);
    });

    it('should not reach firewalls of another FWCloud through the profile', async () => {
      const foreignFirewall = await db
        .getSource()
        .manager.getRepository(Firewall)
        .save({ name: StringHelper.randomize(10), fwCloudId: fwCloud.id });
      // Unlike the profiles created through the API, this one copies the policy
      // of a source firewall, so both ends of its application are checked.
      const sourceBased = await makeProfile({
        code: `${codePrefix}source-based`,
        userId: owner.id,
      });

      for (const [code, body] of [
        [profile.code, applyBody({ targetFirewallId: foreignFirewall.id })],
        [sourceBased.code, applyBody({ targetFirewallId: foreignFirewall.id })],
        [sourceBased.code, applyBody({ sourceFirewallId: foreignFirewall.id })],
      ] as Array<[string, ReturnType<typeof applyBody>]>) {
        await releaseFwCloudLocks();
        await request(app.express)
          .post(`${catalogUrl(otherFwCloud)}/${code}/latest/apply`)
          .set('Cookie', [attachSession(ownerSessionId)])
          .send(body)
          .expect(422)
          .then((response) => {
            expect(response.body.message).to.contain(
              `does not belong to FWCloud ${otherFwCloud.id}`,
            );
          });
      }
    });

    it('should keep the profile usable after the FWCloud it was created from is removed', async () => {
      await (await FwCloud.findOneOrFail({ where: { id: fwCloud.id } })).remove();

      await request(app.express)
        .get(profileUrl(otherFwCloud))
        .set('Cookie', [attachSession(ownerSessionId)])
        .expect(200)
        .then((response) => {
          expect(response.body.data.userId).to.be.eq(owner.id);
          expect(response.body.data.model).to.deep.eq(loadStoredReplicationProfileModel(profile));
        });

      await request(app.express)
        .post(`${profileUrl(otherFwCloud)}/apply`)
        .set('Cookie', [attachSession(ownerSessionId)])
        .send(applyBody())
        .expect(200);
    });
  });

  describe('FWCloud objects created outside the profile', () => {
    const referenceId = 'selected-ip';
    const usage = { kind: 'external', referenceId };
    const modelUsing = (sourceObjectId: number) => ({
      compatibility: { targetKinds: ['firewall'] },
      objectReferences: [{ referenceId, objectType: 'address', sourceObjectId }],
      provision: {
        interfaces: [],
        rules: [{ chain: 'forward', source: [usage], destination: [usage] }],
      },
    });
    const policyRuleCount = (firewallId: number): Promise<number> =>
      db.getSource().manager.getRepository(PolicyRule).countBy({ firewallId });

    it('should store their snapshot, load it after deletion and automatically recreate it for every usage during apply', async () => {
      const object = await db.getSource().manager.getRepository(IPObj).save({
        name: 'Selected external IP',
        ipObjTypeId: 5,
        ip_version: 4,
        address: '198.51.100.10',
        netmask: '/32',
        fwCloudId: fwCloud.id,
      });
      const target = await db.getSource().manager.getRepository(Firewall).save({
        name: 'External target',
        fwCloudId: fwCloud.id,
      });
      const created = await request(app.express)
        .post(`/fwclouds/${fwCloud.id}/profiles`)
        .set('Cookie', [attachSession(adminUserSessionId)])
        .send(makeCreatePayload({ code: `${codePrefix}external`, model: modelUsing(object.id) }))
        .expect(201);

      expect(created.body.data.model.objectReferences[0]).to.include({
        referenceId,
        objectType: 'address',
        sourceName: object.name,
        resolved: true,
      });
      expect(created.body.data.model.objectReferences[0].currentObject).to.include({
        id: object.id,
      });

      const profile = storedProfile(`${codePrefix}external`);
      expect(profile.id).to.eq(created.body.data.id);
      const stored = loadStoredReplicationProfileModel(profile) as Record<string, any>;

      // Only the server-captured reference is saved, never what responses add to it, nor an id.
      expect(stored.objectReferences).to.deep.eq([
        {
          referenceId,
          objectType: 'address',
          sourceName: object.name,
          snapshot: {
            type: 5,
            name: object.name,
            ip_version: 4,
            address: '198.51.100.10',
            netmask: '/32',
          },
          locations: [
            'model.provision.rules[0].source[0]',
            'model.provision.rules[0].destination[0]',
          ],
        },
      ]);

      await db.getSource().manager.getRepository(IPObj).delete(object.id);

      // A source id may be recycled in this or another installation. Its new object must
      // neither replace the stored snapshot nor be changed when that snapshot is recreated.
      const recycled = await db.getSource().manager.getRepository(IPObj).save({
        id: object.id,
        name: 'Unrelated object with recycled id',
        ipObjTypeId: 5,
        ip_version: 4,
        address: '203.0.113.99',
        netmask: '/32',
        fwCloudId: fwCloud.id,
      });

      const url = `/fwclouds/${fwCloud.id}/profiles/${profile.code}/${profile.versionSlot}`;
      const loaded = await request(app.express)
        .get(url)
        .set('Cookie', [attachSession(adminUserSessionId)])
        .expect(200);
      const listed = await request(app.express)
        .get(`/fwclouds/${fwCloud.id}/profiles`)
        .query({ search: profile.code })
        .set('Cookie', [attachSession(adminUserSessionId)])
        .expect(200);

      expect(loaded.body.data.templateError).to.eq(null);
      expect(loaded.body.data.model.objectReferences[0]).to.deep.include({
        resolved: false,
        currentObject: null,
        snapshot: stored.objectReferences[0].snapshot,
        requiredFields: ['address'],
      });
      expect(listed.body.data[0].model.objectReferences[0].resolved).to.eq(false);

      const applyBody = { target: { kind: 'firewall', id: target.id }, mode: 'merge' };
      const preview = await request(app.express)
        .post(`${url}/apply`)
        .set('Cookie', [attachSession(adminUserSessionId)])
        .send({ ...applyBody, mode: 'dry_run' })
        .expect(200);

      expect(preview.body.data.applied).to.eq(false);
      expect(preview.body.data.errors).to.deep.eq([]);
      expect(
        await db.getSource().manager.getRepository(IPObj).countBy({
          name: object.name,
          fwCloudId: fwCloud.id,
        }),
      ).to.eq(0);
      expect(await policyRuleCount(target.id)).to.eq(0);

      const applied = await request(app.express)
        .post(`${url}/apply`)
        .set('Cookie', [attachSession(adminUserSessionId)])
        .send(applyBody)
        .expect(200);

      const recreated = await db.getSource().manager.getRepository(IPObj).findOneByOrFail({
        name: object.name,
        fwCloudId: fwCloud.id,
      });
      expect(recreated.id).to.be.greaterThan(0);
      expect(recreated.id).not.to.eq(object.id);
      expect(
        await db.getSource().manager.getRepository(IPObj).findOneByOrFail({ id: recycled.id }),
      ).to.include({ name: recycled.name, address: '203.0.113.99' });
      expect(recreated).to.include({
        address: '198.51.100.10',
        netmask: '/32',
        ip_version: 4,
        ipObjTypeId: 5,
      });
      expect(applied.body.data.applied).to.eq(true);
      expect(applied.body.data.missingObjects).to.deep.eq([]);
      expect(applied.body.data.objectReferences[0].currentObject).to.include({
        id: recreated.id,
        address: '198.51.100.10',
      });
      const usages = await db.getSource().query(
        `SELECT O.ipobj FROM policy_r__ipobj O
         INNER JOIN policy_r R ON R.id = O.rule WHERE R.firewall = ? ORDER BY O.id_pi`,
        [target.id],
      );
      expect(usages.map((item) => Number(item.ipobj))).to.deep.eq([recreated.id, recreated.id]);
      expect(await policyRuleCount(target.id)).to.eq(1);
      expect(loadStoredReplicationProfileModel(profile)).to.deep.eq(stored);

      await request(app.express)
        .post(`${url}/apply`)
        .set('Cookie', [attachSession(adminUserSessionId)])
        .send(applyBody)
        .expect(200);
      expect(
        await db.getSource().manager.getRepository(IPObj).countBy({
          name: object.name,
          fwCloudId: fwCloud.id,
        }),
      ).to.eq(1);
      expect(loadStoredReplicationProfileModel(profile)).to.deep.eq(stored);
    });

    it('should report a reference to an object it cannot read as a validation error', async () => {
      const body = makeCreatePayload({
        code: `${codePrefix}unavailable`,
        model: modelUsing(999999999),
      });
      const expectedPaths = [
        'model.objectReferences[0].sourceName',
        'model.objectReferences[0].snapshot',
      ];

      const validation = await request(app.express)
        .post(`/fwclouds/${fwCloud.id}/profiles/validate`)
        .set('Cookie', [attachSession(adminUserSessionId)])
        .send(body)
        .expect(200);
      const creation = await request(app.express)
        .post(`/fwclouds/${fwCloud.id}/profiles`)
        .set('Cookie', [attachSession(adminUserSessionId)])
        .send(body)
        .expect(422);

      expect(validation.body.data.valid).to.eq(false);
      expect(validation.body.data.errors.map((error) => error.path)).to.have.members(expectedPaths);
      expect(creation.body.errors.profile.map((error) => error.path)).to.have.members(
        expectedPaths,
      );
    });
  });
});
