import { describeName, expect, testSuite } from '../../../mocha/global-setup';
import { Application } from '../../../../src/Application';
import db from '../../../../src/database/database-manager';
import { AuditLog } from '../../../../src/models/audit/AuditLog';
import { FwCloud } from '../../../../src/models/fwcloud/FwCloud';
import {
  isBuiltinReplicationProfile,
  type ReplicationProfile,
} from '../../../../src/models/replication-profile/replication-profile.model';
import {
  PROFILE_CLONE_AUDIT_CALL,
  PROFILE_CREATE_AUDIT_CALL,
  PROFILE_REMOVE_AUDIT_CALL,
  PROFILE_VERSION_AUDIT_CALL,
  ReplicationProfileService,
  type ReplicationProfileCatalogFilters,
} from '../../../../src/models/replication-profile/replication-profile.service';
import { ReplicationProfileValidationException } from '../../../../src/models/replication-profile/replication-profile-validation.service';
import {
  getUserReplicationProfileTemplatesDirectory,
  ReplicationProfileTemplateException,
} from '../../../../src/models/replication-profile/replication-profile-template';
import StringHelper from '../../../../src/utils/string.helper';
import { createUser } from '../../../utils/utils';
import {
  ReplicationProfileFixture,
  loadStoredReplicationProfileModel,
  makeCustomReplicationProfilePayload,
  makeReplicationProfileFixture,
  readShippedReplicationProfileTemplate,
  removeReplicationProfileFixture,
  replicationProfileTemplateFile,
  storedReplicationProfile,
  storedReplicationProfileVersion,
  templateExists,
  writeRawReplicationProfileModel,
  writeRawReplicationProfileTemplate,
} from '../../../utils/replication-profile-fixtures';
import sinon from 'sinon';
import fs = require('fs');
import * as path from 'path';

describe(describeName('Replication Profile Service Unit Tests'), () => {
  let app: Application;
  let service: ReplicationProfileService;
  let codePrefix: string;
  let userId: number;
  let otherUserId: number;
  let builtinCodes: string[];

  /** A model the validator rejects, as one stored before a stricter validator. */
  const invalidModel = { compatibility: { target_kinds: ['gateway'] } };

  const makeProfile = (
    overrides: Partial<ReplicationProfileFixture> = {},
  ): Promise<ReplicationProfile> => {
    const fixture = {
      code: `${codePrefix}profile`,
      userId: overrides.isBuiltin ? null : userId,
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

  const makeCreatePayload = (overrides: Record<string, unknown> = {}): Record<string, unknown> =>
    makeCustomReplicationProfilePayload(codePrefix, overrides);

  const makeFwCloud = (): Promise<FwCloud> =>
    db
      .getSource()
      .manager.getRepository(FwCloud)
      .save({ name: StringHelper.randomize(10), locked: false, locked_by: null });

  beforeEach(async () => {
    app = testSuite.app;
    service = await app.getService<ReplicationProfileService>(ReplicationProfileService.name);
    codePrefix = `rp-test-${Date.now()}-${Math.round(Math.random() * 100000)}-`;
    userId = (await createUser({ role: 0 })).id;
    otherUserId = (await createUser({ role: 0 })).id;
    builtinCodes = [];
  });

  afterEach(() => {
    sinon.restore();
    // Also the broken files, which listing leaves out.
    for (const owner of [userId, otherUserId]) {
      fs.rmSync(getUserReplicationProfileTemplatesDirectory(owner), {
        recursive: true,
        force: true,
      });
    }
    for (const code of builtinCodes) removeReplicationProfileFixture({ userId: null, code });
  });

  it('should be provided as an application service', async () => {
    expect(service).to.be.instanceOf(ReplicationProfileService);
  });

  describe('profile definition validation', () => {
    it('should expose reusable validation for profile create/version/clone flows', () => {
      const validPayload = {
        targetKind: 'firewall',
        model: {
          compatibility: { target_kinds: ['firewall'] },
          provision: {
            interfaces: [
              { name: 'eth0', role: 'wan' },
              { name: 'eth1', role: 'lan' },
            ],
            rules: [
              {
                action: 'accept',
                sourceRole: 'lan',
                destinationRole: 'wan',
                service: { protocol: 'tcp', port: 443 },
              },
            ],
          },
        },
      };
      const invalidPayload = {
        ...validPayload,
        targetKind: 'gateway',
      };

      expect(service.validateDefinition(validPayload)).to.be.empty;
      expect(() => service.assertDefinitionIsValid(invalidPayload)).to.throw(
        ReplicationProfileValidationException,
      );
    });
  });

  describe('supportsTargetKind()', () => {
    it('should preserve declarative conversion and legacy target aliases for native target kinds', async () => {
      const legacy = await makeProfile({ targetKind: 'firewall' });
      const declarative = {
        provision: { interfaces: [{ name: 'eth0', role: 'wan' }], rules: [] },
      };
      expect(service.supportsTargetKind(legacy, 'firewall', null)).to.eq(true);
      expect(service.supportsTargetKind(legacy, 'cluster', null)).to.eq(false);
      expect(
        service.supportsTargetKind(legacy, 'cluster', { provision: { interfaces: [], rules: [] } }),
      ).to.eq(false);
      expect(
        service.supportsTargetKind(legacy, 'cluster', {
          compatibility: { targetKinds: [' CLUSTER '] },
        }),
      ).to.eq(true);
      for (const kind of ['firewall', 'cluster'] as const) {
        expect(service.supportsTargetKind(legacy, kind, declarative)).to.eq(true);
      }
      for (const kind of ['', 'gateway', ' FIREWALL ', null, undefined]) {
        expect(service.supportsTargetKind(legacy, kind as any, declarative)).to.eq(false);
      }
    });
  });

  describe('findCatalog()', () => {
    const findCatalogProfiles = async (
      filters: Partial<ReplicationProfileCatalogFilters> = {},
    ): Promise<ReplicationProfile[]> =>
      (await service.findCatalog({ userId, ...filters }))
        .map(({ profile }) => profile)
        .filter((profile) => profile.code.startsWith(codePrefix));

    const findCatalogCodes = async (
      filters: Partial<ReplicationProfileCatalogFilters> = {},
    ): Promise<string[]> => (await findCatalogProfiles(filters)).map((profile) => profile.code);

    it('should return built-in profiles and the custom profiles of the user, whatever the FWCloud', async () => {
      await makeProfiles(
        { code: `${codePrefix}builtin`, isBuiltin: true },
        { code: `${codePrefix}owned-a` },
        { code: `${codePrefix}owned-b` },
        { code: `${codePrefix}foreign`, userId: otherUserId },
      );

      expect(await findCatalogCodes()).to.deep.eq([
        `${codePrefix}builtin`,
        `${codePrefix}owned-a`,
        `${codePrefix}owned-b`,
      ]);
      expect(await findCatalogCodes({ userId: otherUserId })).to.deep.eq([
        `${codePrefix}builtin`,
        `${codePrefix}foreign`,
      ]);
    });

    it('should return only built-in profiles when there is no valid user', async () => {
      await makeProfiles(
        { code: `${codePrefix}builtin`, isBuiltin: true },
        { code: `${codePrefix}custom` },
      );

      for (const userId of [
        undefined,
        null,
        0,
        -1,
        1.5,
        NaN,
        Infinity,
        Number.MAX_SAFE_INTEGER + 1,
      ]) {
        expect(await findCatalogCodes({ userId })).to.deep.eq([`${codePrefix}builtin`]);
        expect(await findCatalogCodes({ userId, origin: 'custom' })).to.be.empty;
      }
    });

    it('should filter catalog profiles by origin', async () => {
      await makeProfiles(
        { code: `${codePrefix}builtin`, isBuiltin: true },
        { code: `${codePrefix}custom` },
      );

      expect(await findCatalogCodes({ origin: 'builtin' })).to.deep.eq([`${codePrefix}builtin`]);
      expect(await findCatalogCodes({ origin: 'custom' })).to.deep.eq([`${codePrefix}custom`]);
      expect(await findCatalogCodes({ origin: 'all' })).to.deep.eq([
        `${codePrefix}builtin`,
        `${codePrefix}custom`,
      ]);
    });

    it('should list a template whose model is invalid with its error, and leave out a file that is not a template', async () => {
      const [, invalid, broken] = await makeProfiles(
        { code: `${codePrefix}valid` },
        { code: `${codePrefix}invalid` },
        { code: `${codePrefix}broken` },
      );
      writeRawReplicationProfileModel(invalid, invalidModel);
      writeRawReplicationProfileTemplate(broken, '{ broken');

      const entries = (await service.findCatalog({ userId })).filter(({ profile }) =>
        profile.code.startsWith(codePrefix),
      );
      const [invalidEntry, validEntry] = entries;

      expect(entries.map(({ profile }) => profile.code)).to.deep.eq([
        `${codePrefix}invalid`,
        `${codePrefix}valid`,
      ]);
      expect(validEntry.template).to.deep.eq({
        model: { replicate: {}, options: {} },
        error: null,
      });
      expect(invalidEntry.template.model).to.be.null;
      expect(invalidEntry.template.error).to.be.instanceOf(ReplicationProfileTemplateException);
      expect(invalidEntry.template.error.reason).to.be.eq('invalid_model');
      // The file stays for its owner to repair.
      expect(fs.readFileSync(replicationProfileTemplateFile(broken), 'utf8')).to.eq('{ broken');
    });

    it('should match a template whose model is invalid by its own target kind', async () => {
      const invalid = await makeProfile({
        code: `${codePrefix}invalid-cluster`,
        targetKind: 'cluster',
        model: {
          compatibility: { target_kinds: ['cluster', 'firewall'] },
          replicate: {},
          options: {},
        },
      });
      writeRawReplicationProfileModel(invalid, invalidModel);

      expect(await findCatalogCodes({ targetKind: 'cluster' })).to.deep.eq([
        `${codePrefix}invalid-cluster`,
      ]);
      expect(await findCatalogCodes({ targetKind: 'firewall' })).to.be.empty;
    });

    it('should filter catalog profiles by target kind and search fields', async () => {
      await makeProfiles(
        { code: `${codePrefix}cluster-lan`, targetKind: 'cluster' },
        {
          code: `${codePrefix}description-hit`,
          targetKind: 'cluster',
          description: 'LAN cluster profile',
        },
        { code: `${codePrefix}firewall-lan`, targetKind: 'firewall' },
      );

      expect(await findCatalogCodes({ targetKind: 'cluster', search: 'lan' })).to.have.members([
        `${codePrefix}cluster-lan`,
        `${codePrefix}description-hit`,
      ]);
    });

    it('should keep built-in and custom catalog entries distinct when they share a code', async () => {
      const code = `${codePrefix}shared-code`;
      await makeProfiles(
        {
          code,
          isBuiltin: true,
          version: 2,
          name: 'Built-in v2',
          previous: { version: 1, name: 'Built-in v1' },
        },
        { code, version: 2, name: 'Custom v2', previous: { version: 1, name: 'Custom v1' } },
      );

      const profiles = await findCatalogProfiles();

      expect(
        profiles.map(
          (profile) =>
            `${isBuiltinReplicationProfile(profile) ? 'builtin' : 'custom'}:${profile.version}`,
        ),
      ).to.deep.eq(['builtin:2', 'custom:2']);
    });
  });

  describe('findByCodeAndVersion()', () => {
    it('should return the version of the requested revision or slot', async () => {
      const code = `${codePrefix}lookup`;
      const latest = await makeProfile({ code, version: 4, previous: { version: 3 } });

      const previous = await service.findByCodeAndVersion(code, 3, userId);

      expect(previous).to.include({ id: latest.id, version: 3, versionSlot: 'previous' });
      expect(await service.findByCodeAndVersion(code, 'previous', userId)).to.deep.eq(previous);
      expect(await service.findByCodeAndVersion(code, 4, userId)).to.deep.eq(latest);
      expect(await service.findByCodeAndVersion(code.toUpperCase(), 'latest', userId)).to.deep.eq(
        latest,
      );
      expect(await service.findByCodeAndVersion(code, 5, userId)).to.be.null;
      expect(await service.findByCodeAndVersion(`${codePrefix}missing`, 1, userId)).to.be.null;
    });

    it('should return the shipped built-in default profile', async () => {
      const shipped = readShippedReplicationProfileTemplate();
      const profile = await service.findByCodeAndVersion(
        'default',
        shipped.versions.latest.revision,
      );

      expect(profile).to.include({
        id: shipped.templateId,
        code: 'default',
        version: shipped.versions.latest.revision,
        versionSlot: 'latest',
        name: shipped.versions.latest.name,
        description: shipped.versions.latest.description,
        targetKind: shipped.versions.latest.targetKind,
        userId: null,
        path: 'default.json',
      });
      expect(isBuiltinReplicationProfile(profile)).to.be.true;
      expect(loadStoredReplicationProfileModel(profile)).to.be.deep.eq(
        shipped.versions.latest.model,
      );
    });

    it('requires an identity when the same revision exists for both accessible origins', async () => {
      const code = `${codePrefix}shared`;
      const [global, owned, foreign] = await makeProfiles(
        { code, name: 'Global profile', isBuiltin: true },
        { code, name: 'Owned profile' },
        { code, name: 'Foreign profile', userId: otherUserId },
      );

      for (const [ownerId, custom, other] of [
        [userId, owned, foreign],
        [otherUserId, foreign, owned],
      ] as const) {
        await expect(service.findByCodeAndVersion(code, 1, ownerId)).to.be.rejectedWith(
          'Ambiguous replication profile',
        );
        expect((await service.findByCodeAndVersion(code, 1, ownerId, global.id)).id).to.eq(
          global.id,
        );
        expect((await service.findByCodeAndVersion(code, 1, ownerId, custom.id)).id).to.eq(
          custom.id,
        );
        expect(await service.findByCodeAndVersion(code, 1, ownerId, other.id)).to.be.null;
      }
      for (const anyone of [999999, undefined, null, 0, -1, NaN]) {
        expect((await service.findByCodeAndVersion(code, 1, anyone)).id).to.be.eq(global.id);
      }
    });

    it('should not resolve the custom profiles of another user', async () => {
      const profile = await makeProfile({ code: `${codePrefix}private` });

      expect(await service.findByCodeAndVersion(profile.code, 1, otherUserId)).to.be.null;
      expect(await service.findByCodeAndVersion(profile.code, 1)).to.be.null;
      expect(await service.findByCodeAndVersion(profile.code, 1, otherUserId, profile.id)).to.be
        .null;
      expect((await service.findByCodeAndVersion(profile.code, 1, userId)).id).to.be.eq(profile.id);
    });
  });

  describe('createCustomProfile()', () => {
    it('should not create a custom profile without a user to own it', async () => {
      const fwCloud = await makeFwCloud();
      const code = `${codePrefix}no-owner`;

      await expect(
        service.createCustomProfile(makeCreatePayload({ code }) as any, { fwCloudId: fwCloud.id }),
      ).to.be.rejectedWith('A user is required to manage custom replication profiles.');

      expect(fs.existsSync(getUserReplicationProfileTemplatesDirectory(userId))).to.be.false;
    });

    it('should generate the slug code and the first revision of a template the user owns', async () => {
      const fwCloud = await makeFwCloud();
      const payload = makeCreatePayload();
      const saved = await service.createCustomProfile(payload as any, {
        fwCloudId: fwCloud.id,
        userId,
      });

      expect(saved.code).to.be.eq(service.slugFromName(payload.name as string));
      expect(saved).to.include({ version: 1, versionSlot: 'latest', userId });
      expect(saved.id).to.be.at.least(1000);
      expect(isBuiltinReplicationProfile(saved)).to.be.false;
      expect(storedReplicationProfileVersion(saved)).to.deep.eq(saved);
    });

    it('should store both versions of a template in one file of the user named after its code', async () => {
      const fwCloud = await makeFwCloud();
      const payload = makeCreatePayload({ code: `${codePrefix}templated`, version: 2 });

      const saved = await service.createCustomProfile(payload as any, {
        fwCloudId: fwCloud.id,
        userId,
      });

      expect(saved.path).to.be.eq(`${userId}/${codePrefix}templated.json`);
      expect(replicationProfileTemplateFile(saved)).to.be.eq(
        path.join(
          getUserReplicationProfileTemplatesDirectory(userId),
          `${codePrefix}templated.json`,
        ),
      );
      expect(loadStoredReplicationProfileModel(saved)).to.deep.eq(payload.model);
    });

    it('should not keep the profile when its template cannot be written', async () => {
      const fwCloud = await makeFwCloud();
      const code = `${codePrefix}unwritable`;
      const openSync = fs.openSync;
      sinon.stub(fs, 'openSync').callsFake(((file: fs.PathLike, ...rest: any[]) => {
        // Only the temporary file the template is written to: reading it fails as missing.
        if (rest[0] === 'wx' && String(file).endsWith('.tmp')) {
          throw Object.assign(new Error('injected write failure'), { code: 'EIO' });
        }
        return openSync(file, ...(rest as [any]));
      }) as typeof fs.openSync);

      await expect(
        service.createCustomProfile(makeCreatePayload({ code }) as any, {
          fwCloudId: fwCloud.id,
          userId,
        }),
      ).to.be.rejectedWith(ReplicationProfileTemplateException, /could not be written \(EIO\)/);
      sinon.restore();

      expect(templateExists({ userId, code })).to.be.false;
      expect(
        fs
          .readdirSync(getUserReplicationProfileTemplatesDirectory(userId))
          .filter((file) => file.includes(code) || file.endsWith('.tmp')),
      ).to.deep.eq([]);
    });

    it('should preserve explicit code and start at the first internal revision', async () => {
      const fwCloud = await makeFwCloud();
      const payload = makeCreatePayload({
        code: `${codePrefix}explicit`,
        version: 3,
      });

      const saved = await service.createCustomProfile(payload as any, {
        fwCloudId: fwCloud.id,
        userId,
      });

      expect(saved.code).to.be.eq(`${codePrefix}explicit`);
      expect(saved.version).to.be.eq(1);
    });

    it('should create structure profiles without requiring a targetKind in the payload', async () => {
      const fwCloud = await makeFwCloud();
      const payload = makeCreatePayload({
        code: `${codePrefix}no-target-kind`,
        model: {
          compatibility: { target_kinds: ['firewall', 'cluster'] },
          policyStructure: {
            interfaces: [],
            rules: [],
          },
          provision: {
            interfaces: [],
            rules: [],
          },
        },
      });
      delete payload.targetKind;

      const saved = await service.createCustomProfile(payload as any, {
        fwCloudId: fwCloud.id,
        userId,
      });

      expect(saved.targetKind).to.be.eq('firewall');
      expect(
        (loadStoredReplicationProfileModel(saved).compatibility as Record<string, unknown>)
          .target_kinds,
      ).to.deep.eq(['firewall', 'cluster']);
    });

    it('should produce stable URL-safe slugs from names', () => {
      expect(service.slugFromName('Basic LAN/WAN profile')).to.be.eq('basic-lan-wan-profile');
      expect(service.slugFromName('  Ámbito DMZ + WAN  ')).to.be.eq('ambito-dmz-wan');
    });

    it('should reject invalid definitions through the centralized validation service', async () => {
      const fwCloud = await makeFwCloud();
      const payload = makeCreatePayload({
        name: `${codePrefix}invalid`,
        targetKind: 'firewall',
        model: {
          compatibility: { target_kinds: ['cluster'] },
        },
      });

      await expect(
        service.createCustomProfile(payload as any, { fwCloudId: fwCloud.id, userId }),
      ).to.be.rejectedWith(ReplicationProfileValidationException);
    });

    it('should reject a duplicate code for the same user, also from another FWCloud', async () => {
      const fwCloudA = await makeFwCloud();
      const fwCloudB = await makeFwCloud();
      const payload = makeCreatePayload({
        code: `${codePrefix}duplicate`,
        version: 1,
      });

      await service.createCustomProfile(payload as any, { fwCloudId: fwCloudA.id, userId });

      for (const fwCloud of [fwCloudA, fwCloudB]) {
        await expect(
          service.createCustomProfile(payload as any, { fwCloudId: fwCloud.id, userId }),
        ).to.be.rejectedWith(/already exists for this user/);
      }
    });

    it('should let two users have the same code', async () => {
      const fwCloud = await makeFwCloud();
      const payload = makeCreatePayload({ code: `${codePrefix}same-code`, version: 1 });
      const otherModel = { replicate: {}, options: {} };

      const owned = await service.createCustomProfile(payload as any, {
        fwCloudId: fwCloud.id,
        userId,
      });
      const foreign = await service.createCustomProfile({ ...payload, model: otherModel } as any, {
        fwCloudId: fwCloud.id,
        userId: otherUserId,
      });

      expect(foreign.id).not.to.be.eq(owned.id);
      expect(foreign.userId).to.be.eq(otherUserId);
      expect(foreign.path).not.to.be.eq(owned.path);
      expect(loadStoredReplicationProfileModel(owned)).to.deep.eq(payload.model);
      expect(loadStoredReplicationProfileModel(foreign)).to.deep.eq(otherModel);
    });

    it('should audit successful profile creation with secret-safe metadata only', async () => {
      const fwCloud = await makeFwCloud();
      const auditRepository = db.getSource().manager.getRepository(AuditLog);
      await auditRepository.delete({ call: PROFILE_CREATE_AUDIT_CALL });

      const marker = `${codePrefix}model-marker`;
      const payload = makeCreatePayload({ code: `${codePrefix}audited-create` }) as any;
      payload.model.provision.rules[0].comment = marker;

      const saved = await service.createCustomProfile(payload, {
        fwCloudId: fwCloud.id,
        userId,
        actor: { userId, userName: 'creator' },
      });

      const entries = await auditRepository.find({
        where: { call: PROFILE_CREATE_AUDIT_CALL },
      });
      expect(entries).to.have.length(1);
      expect(entries[0].userId).to.be.eq(userId);
      expect(entries[0].fwCloudId).to.be.eq(fwCloud.id);
      expect(entries[0].description).to.contain(
        `Custom replication profile ${saved.code} latest created`,
      );
      expect(entries[0].data).not.to.contain(marker);

      const data = JSON.parse(entries[0].data);
      expect(data).to.include({
        operation: 'create',
        result: 'success',
        profileId: saved.id,
        profileCode: saved.code,
        profileVersion: 1,
        fwCloudId: fwCloud.id,
        targetKind: 'firewall',
        category: 'Custom',
      });
      expect(data).not.to.have.property('model');
      expect(data).not.to.have.property('scope');

      await auditRepository.delete({ call: PROFILE_CREATE_AUDIT_CALL });
    });

    it('should audit failed profile creation without leaking secret values', async () => {
      const fwCloud = await makeFwCloud();
      const auditRepository = db.getSource().manager.getRepository(AuditLog);
      await auditRepository.delete({ call: PROFILE_CREATE_AUDIT_CALL });

      const secretMarker = `${codePrefix}must-not-leak`;
      const payload = makeCreatePayload({
        code: `${codePrefix}secret-create`,
        model: {
          compatibility: { target_kinds: ['firewall'] },
          options: { password: secretMarker },
        },
      });

      await expect(
        service.createCustomProfile(payload as any, {
          fwCloudId: fwCloud.id,
          userId,
          actor: { userId, userName: 'creator' },
        }),
      ).to.be.rejectedWith('Replication profile definition is invalid.');

      const entries = await auditRepository.find({
        where: { call: PROFILE_CREATE_AUDIT_CALL },
      });
      expect(entries).to.have.length(1);
      expect(entries[0].status).to.be.eq(422);
      expect(entries[0].data).not.to.contain(secretMarker);
      expect(entries[0].description).not.to.contain(secretMarker);

      const data = JSON.parse(entries[0].data);
      expect(data).to.include({
        operation: 'create',
        result: 'failure',
        profileCode: `${codePrefix}secret-create`,
        fwCloudId: fwCloud.id,
      });
      expect(data).not.to.have.property('model');
      expect(templateExists({ userId, code: `${codePrefix}secret-create` })).to.be.false;

      await auditRepository.delete({ call: PROFILE_CREATE_AUDIT_CALL });
    });
  });

  describe('cloneCustomProfile()', () => {
    it('should clone a built-in profile into a user-owned custom profile without changing the source', async () => {
      const fwCloud = await makeFwCloud();
      const builtIn = await makeProfile({ code: `${codePrefix}builtin-clone`, isBuiltin: true });
      const source = storedReplicationProfile(builtIn);

      const saved = await service.cloneCustomProfile(
        builtIn.code,
        builtIn.version,
        { code: `${codePrefix}builtin-clone-copy`, name: 'Built-in copy' },
        { fwCloudId: fwCloud.id, userId },
      );

      expect(saved).to.include({
        code: `${codePrefix}builtin-clone-copy`,
        version: 1,
        name: 'Built-in copy',
        userId,
      });
      expect(saved.id).not.to.eq(builtIn.id);
      expect(isBuiltinReplicationProfile(saved)).to.be.false;
      expect(saved.path).to.be.eq(`${userId}/${codePrefix}builtin-clone-copy.json`);
      expect(loadStoredReplicationProfileModel(saved)).to.deep.eq(
        loadStoredReplicationProfileModel(builtIn),
      );
      expect(storedReplicationProfile(builtIn)).to.deep.eq(source);
    });

    it('should not clone custom profiles owned by another user', async () => {
      const fwCloud = await makeFwCloud();
      const foreign = await makeProfile({
        code: `${codePrefix}foreign-clone`,
        userId: otherUserId,
      });

      await expect(
        service.cloneCustomProfile(
          foreign.code,
          foreign.version,
          { code: `${codePrefix}foreign-clone-copy` },
          { fwCloudId: fwCloud.id, userId },
        ),
      ).to.be.rejectedWith('Replication profile not found');
    });

    it('should clone a custom profile of its owner from any FWCloud', async () => {
      const fwCloud = await makeFwCloud();
      const source = await makeProfile({ code: `${codePrefix}reused-clone` });

      const saved = await service.cloneCustomProfile(
        source.code,
        source.version,
        { code: `${codePrefix}reused-clone-copy` },
        { fwCloudId: fwCloud.id, userId },
      );

      expect(saved.userId).to.be.eq(userId);
      expect(loadStoredReplicationProfileModel(saved)).to.deep.eq(
        loadStoredReplicationProfileModel(source),
      );
    });

    it('should audit clone operations with source and target metadata', async () => {
      const fwCloud = await makeFwCloud();
      const auditRepository = db.getSource().manager.getRepository(AuditLog);
      await auditRepository.delete({ call: PROFILE_CLONE_AUDIT_CALL });

      const source = await makeProfile({ code: `${codePrefix}audited-clone` });

      const saved = await service.cloneCustomProfile(
        source.code,
        source.version,
        { code: `${codePrefix}audited-clone-copy` },
        {
          fwCloudId: fwCloud.id,
          userId,
          actor: { userId, userName: 'cloner' },
        },
      );

      const entries = await auditRepository.find({
        where: { call: PROFILE_CLONE_AUDIT_CALL },
      });
      expect(entries).to.have.length(1);
      expect(entries[0].userId).to.be.eq(userId);

      const data = JSON.parse(entries[0].data);
      expect(data).to.include({
        operation: 'clone',
        result: 'success',
        profileId: saved.id,
        profileCode: saved.code,
        profileVersion: saved.version,
        sourceProfileId: source.id,
        sourceProfileCode: source.code,
        sourceProfileVersion: source.version,
      });
      expect(data).not.to.have.property('model');

      await auditRepository.delete({ call: PROFILE_CLONE_AUDIT_CALL });
    });
  });

  describe('createCustomProfileVersion()', () => {
    it('should rotate a user-owned template from any FWCloud while preserving its identity', async () => {
      const fwCloud = await makeFwCloud();
      const original = await makeProfile({ code: `${codePrefix}versioned` });
      const payload = makeCreatePayload({ name: 'Updated template' });
      const saved = await service.createCustomProfileVersion(original.code, payload as any, {
        fwCloudId: fwCloud.id,
        userId,
      });
      const previous = await service.findByCodeAndVersion(original.code, 'previous', userId);
      expect(saved).to.include({
        id: original.id,
        versionSlot: 'latest',
        version: 2,
        name: 'Updated template',
        path: original.path,
      });
      expect(previous).to.include({ id: original.id, version: 1, path: original.path });
      expect(loadStoredReplicationProfileModel(saved)).to.deep.eq(payload.model);
      expect(loadStoredReplicationProfileModel(previous)).to.deep.eq({
        replicate: {},
        options: {},
      });
    });

    it('should increment from the highest existing custom version', async () => {
      const fwCloud = await makeFwCloud();
      const code = `${codePrefix}highest`;
      await makeProfile({ code, version: 4, previous: { version: 1 } });

      const saved = await service.createCustomProfileVersion(code, makeCreatePayload() as any, {
        fwCloudId: fwCloud.id,
        userId,
      });

      expect(saved.version).to.be.eq(5);
    });

    it('should reject built-in profiles', async () => {
      const fwCloud = await makeFwCloud();
      const code = `${codePrefix}builtin`;
      await makeProfile({ code, isBuiltin: true });

      await expect(
        service.createCustomProfileVersion(code, makeCreatePayload() as any, {
          fwCloudId: fwCloud.id,
          userId,
        }),
      ).to.be.rejectedWith('Built-in profiles cannot be modified through this endpoint.');
    });

    it('should not version custom profiles owned by another user', async () => {
      const fwCloud = await makeFwCloud();
      const code = `${codePrefix}foreign`;
      await makeProfile({ code, userId: otherUserId });

      await expect(
        service.createCustomProfileVersion(code, makeCreatePayload() as any, {
          fwCloudId: fwCloud.id,
          userId,
        }),
      ).to.be.rejectedWith('Replication profile not found');
    });

    it('should reject invalid definitions before saving the new version', async () => {
      const fwCloud = await makeFwCloud();
      const code = `${codePrefix}invalid-version`;
      const original = await makeProfile({ code });
      const content = fs.readFileSync(replicationProfileTemplateFile(original), 'utf8');

      await expect(
        service.createCustomProfileVersion(
          code,
          makeCreatePayload({
            targetKind: 'firewall',
            model: {
              compatibility: { target_kinds: ['cluster'] },
            },
          }) as any,
          { fwCloudId: fwCloud.id, userId },
        ),
      ).to.be.rejectedWith(ReplicationProfileValidationException);
      expect(fs.readFileSync(replicationProfileTemplateFile(original), 'utf8')).to.eq(content);
    });

    it('should save a new version over a latest one the validator no longer accepts', async () => {
      const fwCloud = await makeFwCloud();
      const original = await makeProfile({ code: `${codePrefix}stale-latest` });
      writeRawReplicationProfileModel(original, invalidModel);
      const payload = makeCreatePayload({ name: 'Repaired template' });

      const saved = await service.createCustomProfileVersion(original.code, payload as any, {
        fwCloudId: fwCloud.id,
        userId,
      });

      expect(loadStoredReplicationProfileModel(saved)).to.deep.eq(payload.model);
      // The replaced version is kept as it was stored.
      expect(storedReplicationProfile(original).document.versions.previous.model).to.deep.eq(
        invalidModel,
      );
    });

    it('should audit new profile versions with previous-version metadata', async () => {
      const fwCloud = await makeFwCloud();
      const auditRepository = db.getSource().manager.getRepository(AuditLog);
      await auditRepository.delete({ call: PROFILE_VERSION_AUDIT_CALL });
      const original = await makeProfile({ code: `${codePrefix}audited-version` });

      const saved = await service.createCustomProfileVersion(
        original.code,
        makeCreatePayload({ name: `${codePrefix}Audited update` }) as any,
        {
          fwCloudId: fwCloud.id,
          userId,
          actor: { userId, userName: 'versioner' },
        },
      );

      const entries = await auditRepository.find({
        where: { call: PROFILE_VERSION_AUDIT_CALL },
      });
      expect(entries).to.have.length(1);
      expect(entries[0].userId).to.be.eq(userId);

      const data = JSON.parse(entries[0].data);
      expect(data).to.include({
        operation: 'update',
        result: 'success',
        profileId: saved.id,
        profileCode: original.code,
        profileVersion: 2,
        previousProfileId: original.id,
        previousProfileVersion: 1,
      });
      expect(data).not.to.have.property('model');

      await auditRepository.delete({ call: PROFILE_VERSION_AUDIT_CALL });
    });
  });

  describe('removeCustomProfile()', () => {
    it('should promote previous with the current name when latest is deleted, then allow another update', async () => {
      const fwCloud = await makeFwCloud();
      const code = `${codePrefix}remove-latest`;
      const latest = await makeProfile({
        code,
        version: 2,
        previous: { version: 1, name: 'Previous profile' },
      });
      await service.removeCustomProfile(code, 'latest', { fwCloudId: fwCloud.id, userId });
      const promoted = await service.findByCodeAndVersion(code, 'latest', userId);
      expect(promoted).to.include({ id: latest.id, name: latest.name, version: 3 });
      expect(await service.findByCodeAndVersion(code, 'previous', userId)).to.be.null;
      const saved = await service.createCustomProfileVersion(
        code,
        makeCreatePayload({ name: 'Edited template' }) as any,
        { fwCloudId: fwCloud.id, userId },
      );
      expect(saved.id).to.eq(latest.id);
      expect(saved.version).to.eq(4);
      expect(storedReplicationProfile(latest).document.versions).to.have.all.keys(
        'latest',
        'previous',
      );
    });

    it('should permanently remove both versions of a template while preserving other owners and built-ins', async () => {
      const fwCloud = await makeFwCloud();
      const code = `${codePrefix}remove-all`;
      const profile = await makeProfile({ code, version: 3, previous: { version: 2 } });
      writeRawReplicationProfileModel(profile, invalidModel, 'previous');
      const [foreign, builtIn, unrelated] = await makeProfiles(
        { code, version: 3, userId: otherUserId },
        { code, version: 3, isBuiltin: true },
        { code: `${codePrefix}keep` },
      );

      const result = await service.removeCustomProfile(code, profile.version, {
        templateId: profile.id,
        fwCloudId: fwCloud.id,
        userId,
        allVersions: true,
      });

      expect(result.profile.id).to.be.eq(profile.id);
      expect(templateExists(profile)).to.be.false;
      for (const kept of [foreign, builtIn, unrelated]) {
        expect(storedReplicationProfileVersion(kept)).to.deep.eq(kept);
      }
    });

    it('should delete a custom template, also from another FWCloud', async () => {
      const fwCloud = await makeFwCloud();
      const profile = await makeProfile({ code: `${codePrefix}remove`, version: 2 });

      const result = await service.removeCustomProfile(profile.code, profile.version, {
        fwCloudId: fwCloud.id,
        userId,
        actor: { userId },
      });

      expect(result.profile).to.include({
        id: profile.id,
        code: profile.code,
        version: profile.version,
      });
      expect(result.template).to.deep.eq({ model: { replicate: {}, options: {} }, error: null });
      expect(templateExists(profile)).to.be.false;
    });

    it('should remove a custom template whose model the validator no longer accepts', async () => {
      const fwCloud = await makeFwCloud();
      const profile = await makeProfile({ code: `${codePrefix}invalid-remove` });
      writeRawReplicationProfileModel(profile, invalidModel);

      const result = await service.removeCustomProfile(profile.code, profile.version, {
        fwCloudId: fwCloud.id,
        userId,
      });

      expect(result.profile.code).to.be.eq(profile.code);
      expect(result.template.model).to.be.null;
      expect(result.template.error.reason).to.be.eq('invalid_model');
      expect(templateExists(profile)).to.be.false;
    });

    it('should report a template file that is not valid JSON, and leave it for its owner', async () => {
      const fwCloud = await makeFwCloud();
      const profile = await makeProfile({ code: `${codePrefix}broken-remove` });
      writeRawReplicationProfileTemplate(profile, '{ broken');

      const error = await service
        .removeCustomProfile(profile.code, profile.version, { fwCloudId: fwCloud.id, userId })
        .then(
          () => null,
          (thrown) => thrown,
        );

      expect(error).to.be.instanceOf(ReplicationProfileTemplateException);
      expect(error.reason).to.be.eq('invalid_json');
      expect(error.message).to.contain(profile.path);
      expect(fs.readFileSync(replicationProfileTemplateFile(profile), 'utf8')).to.eq('{ broken');
    });

    it('should reject built-in profiles', async () => {
      const fwCloud = await makeFwCloud();
      const code = `${codePrefix}builtin-remove`;
      const builtIn = await makeProfile({ code, isBuiltin: true });

      for (const allVersions of [false, true]) {
        await expect(
          service.removeCustomProfile(code, builtIn.version, {
            fwCloudId: fwCloud.id,
            userId,
            allVersions,
          }),
        ).to.be.rejectedWith('Built-in profiles cannot be deleted.');
      }

      expect(storedReplicationProfileVersion(builtIn)).to.deep.eq(builtIn);
    });

    it('should not remove custom profiles owned by another user', async () => {
      const fwCloud = await makeFwCloud();
      const code = `${codePrefix}foreign-remove`;
      const foreign = await makeProfile({ code, userId: otherUserId });

      for (const allVersions of [false, true]) {
        await expect(
          service.removeCustomProfile(code, foreign.version, {
            fwCloudId: fwCloud.id,
            userId,
            allVersions,
          }),
        ).to.be.rejectedWith('Replication profile not found');
      }

      expect(storedReplicationProfileVersion(foreign)).to.deep.eq(foreign);
    });

    it('should reject unknown profiles', async () => {
      const fwCloud = await makeFwCloud();

      await expect(
        service.removeCustomProfile(`${codePrefix}missing`, 1, { fwCloudId: fwCloud.id, userId }),
      ).to.be.rejectedWith('Replication profile not found');
    });

    it('should audit failed remove attempts with safe metadata', async () => {
      const fwCloud = await makeFwCloud();
      const auditRepository = db.getSource().manager.getRepository(AuditLog);
      await auditRepository.delete({ call: PROFILE_REMOVE_AUDIT_CALL });
      const builtIn = await makeProfile({
        code: `${codePrefix}audited-builtin-delete`,
        isBuiltin: true,
      });

      await expect(
        service.removeCustomProfile(builtIn.code, builtIn.version, {
          fwCloudId: fwCloud.id,
          userId,
          actor: { userId, userName: 'deleter' },
        }),
      ).to.be.rejectedWith('Built-in profiles cannot be deleted.');

      const entries = await auditRepository.find({
        where: { call: PROFILE_REMOVE_AUDIT_CALL },
      });
      expect(entries).to.have.length(1);
      expect(entries[0].status).to.be.eq(403);
      expect(entries[0].userId).to.be.eq(userId);

      const data = JSON.parse(entries[0].data);
      expect(data).to.include({
        operation: 'remove',
        result: 'failure',
        profileCode: builtIn.code,
        profileVersion: builtIn.version,
        fwCloudId: fwCloud.id,
      });
      expect(data).not.to.have.property('model');

      await auditRepository.delete({ call: PROFILE_REMOVE_AUDIT_CALL });
    });

    it('should audit the removal in the FWCloud it was requested from', async () => {
      const fwCloud = await makeFwCloud();
      const auditRepository = db.getSource().manager.getRepository(AuditLog);
      await auditRepository.delete({ call: PROFILE_REMOVE_AUDIT_CALL });

      const profile = await makeProfile({ code: `${codePrefix}audited`, version: 4 });

      await service.removeCustomProfile(profile.code, profile.version, {
        fwCloudId: fwCloud.id,
        userId,
        actor: { userId, userName: 'auditor' },
      });

      const entries = await auditRepository.find({
        where: { call: PROFILE_REMOVE_AUDIT_CALL },
      });
      expect(entries).to.have.length(1);
      expect(entries[0].userId).to.be.eq(userId);
      expect(entries[0].fwCloudId).to.be.eq(fwCloud.id);

      const data = JSON.parse(entries[0].data);
      expect(data.profileId).to.be.eq(profile.id);
      expect(data.profileCode).to.be.eq(profile.code);
      expect(data.profileVersion).to.be.eq(profile.version);
      expect(data.fwCloudId).to.be.eq(fwCloud.id);
      expect(data.operation).to.be.eq('remove');
      expect(data.removed).to.be.true;
      expect(data.allVersions).to.be.false;
      expect(data.removedVersions).to.deep.eq([profile.version]);
      expect(data.removedVersionCount).to.be.eq(1);
      expect(data).not.to.have.property('previous');
      expect(data).not.to.have.property('current');

      await auditRepository.delete({ call: PROFILE_REMOVE_AUDIT_CALL });
    });

    it('should audit permanent removal once with every removed version', async () => {
      const fwCloud = await makeFwCloud();
      const auditRepository = db.getSource().manager.getRepository(AuditLog);
      await auditRepository.delete({ call: PROFILE_REMOVE_AUDIT_CALL });
      const code = `${codePrefix}audited-permanent-remove`;
      const profile = await makeProfile({ code, version: 5, previous: { version: 3 } });

      await service.removeCustomProfile(code, profile.version, {
        fwCloudId: fwCloud.id,
        userId,
        actor: { userId, userName: 'auditor' },
        allVersions: true,
      });

      const entries = await auditRepository.find({ where: { call: PROFILE_REMOVE_AUDIT_CALL } });
      expect(entries).to.have.length(1);
      expect(entries[0].userId).to.be.eq(userId);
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
  });
});
