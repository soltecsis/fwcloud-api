import { describeName, expect, testSuite } from '../../../mocha/global-setup';
import db from '../../../../src/database/database-manager';
import { FwCloud } from '../../../../src/models/fwcloud/FwCloud';
import { isBuiltinReplicationProfile } from '../../../../src/models/replication-profile/replication-profile.model';
import {
  createReplicationProfileTemplate,
  findReplicationProfileTemplate,
  getUserReplicationProfileTemplatesDirectory,
  type ReplicationProfileTemplateDocument,
} from '../../../../src/models/replication-profile/replication-profile-template';
import StringHelper from '../../../../src/utils/string.helper';
import { ReplicationProfileService } from '../../../../src/models/replication-profile/replication-profile.service';
import {
  loadStoredReplicationProfileModel,
  makeCustomReplicationProfilePayload,
  makeReplicationProfileFixture,
  readShippedReplicationProfileTemplate,
  removeReplicationProfileFixtures,
  replicationProfileTemplateFile,
  storedReplicationProfile,
  storedReplicationProfileVersion,
  templateExists,
} from '../../../utils/replication-profile-fixtures';
import { createUser } from '../../../utils/utils';
import * as fs from 'fs';
import { Repository } from 'typeorm';

describe(describeName('Replication Profile Persistence (user scope) Unit Tests'), () => {
  let fwCloudRepository: Repository<FwCloud>;
  let codePrefix: string;
  let userId: number;
  let otherUserId: number;

  const document = (code: string, templateId = 1_000_000): ReplicationProfileTemplateDocument => ({
    format: 'fwcloud-replication-profile-template',
    formatVersion: 1,
    templateId,
    code,
    createdAt: '2026-01-01T00:00:00.000Z',
    versions: {
      latest: {
        revision: 1,
        name: 'Custom profile',
        description: null,
        category: 'office',
        targetKind: 'firewall',
        updatedAt: '2026-01-01T00:00:00.000Z',
        model: { replicate: {}, options: {} },
      },
    },
  });

  const newFwCloud = (): Promise<FwCloud> =>
    fwCloudRepository.save(
      fwCloudRepository.create({
        name: StringHelper.randomize(10),
        locked: false,
        locked_by: null,
      }),
    );

  before(async () => {
    testSuite.app;
    await testSuite.resetDatabaseData();
  });

  beforeEach(async () => {
    fwCloudRepository = db.getSource().manager.getRepository(FwCloud);
    codePrefix = `rp-persist-${Date.now()}-${Math.round(Math.random() * 100000)}-`;

    userId = (await createUser({ role: 0 })).id;
    otherUserId = (await createUser({ role: 0 })).id;
  });

  afterEach(() => {
    removeReplicationProfileFixtures(userId);
    removeReplicationProfileFixtures(otherUserId);
  });

  it('should ship the default template as a built-in one, without an owner', () => {
    const preset = storedReplicationProfileVersion({ userId: null, code: 'default' });

    expect(isBuiltinReplicationProfile(preset)).to.be.true;
    expect(preset).to.include({
      id: 1,
      code: 'default',
      version: 1,
      userId: null,
      path: 'default.json',
      category: null,
    });
    expect(storedReplicationProfile({ userId: null, code: 'default' }).document).to.deep.eq(
      readShippedReplicationProfileTemplate(),
    );
  });

  it('should keep the templates in files, with no table in the database', async () => {
    for (const table of ['replication_profiles', 'profile_object_binding']) {
      expect(await db.getSource().query('SHOW TABLES LIKE ?', [table])).to.be.empty;
    }
  });

  it('should store a custom template in the directory of its owner, whatever FWCloud it came from', async () => {
    const code = `${codePrefix}scoped`;
    const saved = await makeReplicationProfileFixture({ code, userId, category: 'office' });

    expect(saved).to.include({ userId, code, category: 'office', versionSlot: 'latest' });
    expect(saved.path).to.eq(`${userId}/${code}.json`);
    expect(replicationProfileTemplateFile(saved)).to.eq(
      `${getUserReplicationProfileTemplatesDirectory(userId)}/${code}.json`,
    );
    expect(Object.keys(storedReplicationProfile(saved).document)).not.to.include.members([
      'fwCloudId',
      'scope',
      'userId',
    ]);
  });

  it('should not write a custom template without an owner', () => {
    const code = `${codePrefix}no-owner`;
    for (const owner of [null, undefined, 0, -1, 1.5]) {
      expect(() => createReplicationProfileTemplate(owner as number, document(code)), String(owner))
        .to.throw('A user is required to manage custom replication profiles.')
        .with.property('status', 403);
    }
    expect(fs.existsSync(getUserReplicationProfileTemplatesDirectory(0))).to.be.false;
  });

  it('should allow the same code to two different users', async () => {
    const code = `${codePrefix}shared`;
    const owned = await makeReplicationProfileFixture({ code, userId });
    const foreign = await makeReplicationProfileFixture({ code, userId: otherUserId });

    expect(owned.id).not.to.eq(foreign.id);
    expect(owned.path).not.to.eq(foreign.path);
    expect(findReplicationProfileTemplate(userId, code).document.templateId).to.eq(owned.id);
    expect(findReplicationProfileTemplate(otherUserId, code).document.templateId).to.eq(foreign.id);
  });

  it('should never replace a template when one with the same code is created for the same user', async () => {
    const code = `${codePrefix}dup`;
    createReplicationProfileTemplate(userId, document(code));
    const content = fs.readFileSync(replicationProfileTemplateFile({ userId, code }), 'utf8');

    expect(() => createReplicationProfileTemplate(userId, document(code, 1_000_001)))
      .to.throw('A template file with this code already exists for this user.')
      .with.property('status', 409);
    expect(fs.readFileSync(replicationProfileTemplateFile({ userId, code }), 'utf8')).to.eq(
      content,
    );
  });

  it('should keep custom templates when the FWCloud they were created from is removed', async () => {
    const fwCloud = await newFwCloud();
    const service = await testSuite.app.getService<ReplicationProfileService>(
      ReplicationProfileService.name,
    );
    const custom = await service.createCustomProfile(
      makeCustomReplicationProfilePayload(codePrefix, { code: `${codePrefix}kept` }) as never,
      { fwCloudId: fwCloud.id, userId },
    );
    const model = loadStoredReplicationProfileModel(custom);

    await (await FwCloud.findOneOrFail({ where: { id: fwCloud.id } })).remove();

    expect(await fwCloudRepository.findOne({ where: { id: fwCloud.id } })).to.be.null;
    expect(templateExists(custom)).to.be.true;
    expect(storedReplicationProfileVersion(custom)).to.deep.eq(custom);
    expect(loadStoredReplicationProfileModel(custom)).to.deep.eq(model);
  });
});
