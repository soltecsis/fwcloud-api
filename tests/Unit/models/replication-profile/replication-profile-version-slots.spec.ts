import { describeName, expect, testSuite } from '../../../mocha/global-setup';
import db from '../../../../src/database/database-manager';
import {
  replicationProfileFromTemplate,
  type ReplicationProfile,
} from '../../../../src/models/replication-profile/replication-profile.model';
import {
  ReplicationProfileService,
  PROFILE_ROLLBACK_AUDIT_CALL,
} from '../../../../src/models/replication-profile/replication-profile.service';
import {
  findReplicationProfileTemplate,
  getUserReplicationProfileTemplatesDirectory,
  listCustomReplicationProfileTemplateIds,
  loadReplicationProfileTemplateModel,
  MAX_REPLICATION_PROFILE_TEMPLATE_ID,
  replaceReplicationProfileTemplate,
} from '../../../../src/models/replication-profile/replication-profile-template';
import { ReplicationProfileValidationException } from '../../../../src/models/replication-profile/replication-profile-validation.service';
import { AuditLog } from '../../../../src/models/audit/AuditLog';
import { FwCloud } from '../../../../src/models/fwcloud/FwCloud';
import { createUser } from '../../../utils/utils';
import {
  holdReplicationProfileIdLock,
  loadStoredReplicationProfileModel,
  makeCustomReplicationProfilePayload,
  replicationProfileTemplateFile,
  writeRawReplicationProfileModel,
  writeRawReplicationProfileTemplate,
} from '../../../utils/replication-profile-fixtures';
import sinon from 'sinon';
import * as path from 'path';
import { tmpdir } from 'os';
import fs = require('fs');

describe(describeName('Replication profile latest/previous versions'), () => {
  let service: ReplicationProfileService;
  let userId: number;
  let otherUserId: number;
  let fwCloudId: number;
  let code: string;
  const sandbox = sinon.createSandbox();
  const options = () => ({ userId, fwCloudId });
  const payload = (marker: string, name = 'Office template') =>
    ({
      ...makeCustomReplicationProfilePayload('', { code, name }),
      model: {
        compatibility: { target_kinds: ['firewall', 'cluster'] },
        options: { marker, nested: { full: ['configuration'] } },
      },
    }) as any;
  // Without a code, as the UI sends it: the API derives the code from the name.
  const byName = (name: string, marker = 'A') => ({ ...payload(marker, name), code: undefined });
  const create = (marker = 'A') => service.createCustomProfile(payload(marker), options());
  const update = (marker: string, name?: string) =>
    service.createCustomProfileVersion(code, payload(marker, name), options());
  /** The versions the template keeps, latest first. */
  const versions = (): ReplicationProfile[] => {
    const stored = findReplicationProfileTemplate(userId, code);
    if (!stored) return [];
    const previous = replicationProfileFromTemplate(stored, 'previous');
    return [replicationProfileFromTemplate(stored, 'latest'), ...(previous ? [previous] : [])];
  };
  const read = (slot: 'latest' | 'previous') =>
    loadReplicationProfileTemplateModel(findReplicationProfileTemplate(userId, code), slot);
  const hasPrevious = async () =>
    (await service.readProfile({ code, version: 'latest', userId })).hasPrevious;
  const files = () =>
    fs
      .readdirSync(getUserReplicationProfileTemplatesDirectory(userId))
      .filter((file) => file.startsWith(code));

  beforeEach(async () => {
    service = await testSuite.app.getService<ReplicationProfileService>(
      ReplicationProfileService.name,
    );
    userId = (await createUser({ role: 0 })).id;
    otherUserId = (await createUser({ role: 0 })).id;
    fwCloudId = (
      await db.getSource().getRepository(FwCloud).save({ name: 'Version slots', locked: false })
    ).id;
    code = `slots-${Date.now()}-${Math.round(Math.random() * 100000)}`;
  });

  afterEach(() => {
    sandbox.restore();
    for (const owner of [userId, otherUserId])
      fs.rmSync(getUserReplicationProfileTemplatesDirectory(owner), {
        recursive: true,
        force: true,
      });
  });

  it('creates only latest, in one file named after its code, with the complete model', async () => {
    const profile = await create();
    expect(profile.versionSlot).to.eq('latest');
    expect(versions()).to.have.length(1);
    expect(files()).to.deep.eq([`${code}.json`]);
    expect(read('latest')).to.deep.eq(payload('A').model);
    expect(await hasPrevious()).to.eq(false);
  });

  it('preserves the former latest on the first update, including its metadata', async () => {
    const original = await create();
    const saved = await update('B', 'Updated template');
    expect(saved.id).to.eq(original.id);
    const retained = versions();
    expect(retained.map((profile) => profile.versionSlot)).to.deep.eq(['latest', 'previous']);
    expect(retained.map((profile) => profile.id)).to.deep.eq([original.id, original.id]);
    expect(retained[1].name).to.eq('Office template');
    expect(read('latest')).to.deep.eq(payload('B').model);
    expect(read('previous')).to.deep.eq(payload('A').model);
    expect(await hasPrevious()).to.eq(true);
  });

  it('repeated updates replace previous and keep exactly two versions in one file', async () => {
    await create();
    for (const marker of ['B', 'C', 'D', 'E']) {
      await update(marker);
      expect(versions()).to.have.length(2);
      expect(files()).to.deep.eq([`${code}.json`]);
    }
    expect(read('latest')).to.deep.eq(payload('E').model);
    expect(read('previous')).to.deep.eq(payload('D').model);
    expect(versions().map((profile) => profile.version)).to.deep.eq([5, 4]);
  });

  it('swaps versions on rollback, keeps the current name and records the audit without applying it', async () => {
    const original = await create();
    await update('B', 'Updated template');
    const firewallRows = await db.getSource().query('SELECT * FROM firewall');
    const restored = await service.rollbackCustomProfile(code, options());
    expect(restored.id).to.eq(original.id);
    expect(restored.name).to.eq('Updated template');
    expect(read('latest')).to.deep.eq(payload('A').model);
    expect(read('previous')).to.deep.eq(payload('B').model);
    expect(versions()[1].name).to.eq('Updated template');
    expect(files()).to.have.length(1);
    expect(await db.getSource().query('SELECT * FROM firewall')).to.deep.eq(firewallRows);
    const log = await db
      .getSource()
      .getRepository(AuditLog)
      .findOne({ where: { call: PROFILE_ROLLBACK_AUDIT_CALL, fwCloudId: fwCloudId } });
    expect(log).not.to.eq(null);
    await service.rollbackCustomProfile(code, options());
    expect(read('latest')).to.deep.eq(payload('B').model);
    expect(versions()).to.have.length(2);
  });

  it('keeps the current name when removing latest promotes previous', async () => {
    await create();
    await update('B', 'Updated template');
    await service.removeCustomProfile(code, 'latest', options());
    expect(versions()).to.have.length(1);
    expect(versions()[0]).to.include({ versionSlot: 'latest', name: 'Updated template' });
    expect(read('latest')).to.deep.eq(payload('A').model);
  });

  it('gives a free code to a new template named as another one was before a rename', async () => {
    const renamed = await service.createCustomProfile(byName('Template'), options());
    await service.createCustomProfileVersion(renamed.code, byName('Template2', 'B'), options());
    const created = await service.createCustomProfile(byName('Template', 'C'), options());
    expect([renamed.code, created.code]).to.deep.eq(['template', 'template-2']);
    expect(created.name).to.eq('Template');
    expect(loadStoredReplicationProfileModel(created)).to.deep.eq(payload('C').model);
    expect((await service.findByCodeAndVersion('template', 'latest', userId)).name).to.eq(
      'Template2',
    );
  });

  it('rejects a name another current template of the same owner uses', async () => {
    const first = await service.createCustomProfile(byName('Template'), options());
    await expect(service.createCustomProfile(byName(' TEMPLATE '), options())).to.be.rejectedWith(
      'A template with this name already exists.',
    );
    const other = await service.createCustomProfile(byName('Other'), options());
    await expect(
      service.createCustomProfileVersion(other.code, byName('template', 'B'), options()),
    ).to.be.rejectedWith('A template with this name already exists.');
    expect((await service.findByCodeAndVersion(other.code, 'latest', userId)).name).to.eq('Other');
    // Keeping its own name is not a conflict, and other owners have their own names.
    await service.createCustomProfileVersion(first.code, byName('Template', 'C'), options());
    await service.createCustomProfile(byName('Template'), { userId: otherUserId, fwCloudId });
  });

  it('rejects a code another template of the same owner uses, whatever its case', async () => {
    await create();
    await expect(
      service.createCustomProfile(
        { ...payload('B', 'Another name'), code: code.toUpperCase() },
        options(),
      ),
    ).to.be.rejectedWith(
      `Replication profile "${code.toUpperCase()}" already exists for this user.`,
    );
    expect(files()).to.deep.eq([`${code}.json`]);
    expect(read('latest')).to.deep.eq(payload('A').model);
  });

  it('names and codes repeated copies after the first free ones', async () => {
    await create();
    const copies = [
      await service.cloneCustomProfile(code, 'latest', {}, options()),
      await service.cloneCustomProfile(code, 'latest', {}, options()),
    ];
    expect(copies.map((copy) => [copy.code, copy.name])).to.deep.eq([
      [`${code}-copy`, 'Office template copy'],
      [`${code}-copy-2`, 'Office template copy 2'],
    ]);
    expect(new Set(copies.map((copy) => copy.id)).size).to.eq(2);
  });

  it('rejects rollback without previous and preserves latest', async () => {
    await create();
    await expect(service.rollbackCustomProfile(code, options())).to.be.rejectedWith(
      'No previous template version exists.',
    );
    expect(read('latest')).to.deep.eq(payload('A').model);
    expect(files()).to.deep.eq([`${code}.json`]);
  });

  it('enforces ownership and built-in restrictions for rollback', async () => {
    await create();
    await update('B');
    await expect(
      service.rollbackCustomProfile(code, { userId: otherUserId, fwCloudId }),
    ).to.be.rejectedWith('Replication profile not found');
    await expect(service.rollbackCustomProfile('default', options())).to.be.rejectedWith(
      'Built-in profiles cannot be modified',
    );
    expect(read('latest')).to.deep.eq(payload('B').model);
  });

  it('rejects a template file that is not valid JSON before rollback changes it', async () => {
    await create();
    await update('B');
    const file = replicationProfileTemplateFile({ userId, code });
    writeRawReplicationProfileTemplate({ userId, code }, '{invalid');
    await expect(service.rollbackCustomProfile(code, options())).to.be.rejectedWith(
      'is not valid JSON',
    );
    expect(fs.readFileSync(file, 'utf8')).to.eq('{invalid');
  });

  it('rejects an invalid previous model before rollback changes the template', async () => {
    await create();
    await update('B');
    writeRawReplicationProfileModel(
      { userId, code },
      { compatibility: { target_kinds: ['gateway'] } },
      'previous',
    );
    const file = replicationProfileTemplateFile({ userId, code });
    const content = fs.readFileSync(file, 'utf8');
    await expect(service.rollbackCustomProfile(code, options())).to.be.rejectedWith(
      ReplicationProfileValidationException,
    );
    expect(fs.readFileSync(file, 'utf8')).to.eq(content);
    expect(read('latest')).to.deep.eq(payload('B').model);
  });

  it("keeps templates available across the owner's FWClouds and separates other users' files", async () => {
    await create();
    await service.createCustomProfile(payload('OTHER'), { userId: otherUserId, fwCloudId });
    const otherCloud = await db
      .getSource()
      .getRepository(FwCloud)
      .save({ name: 'Other cloud', locked: false });
    await service.createCustomProfileVersion(code, payload('B'), {
      userId,
      fwCloudId: otherCloud.id,
    });
    const owned = await service.findByCodeAndVersion(code, 'latest', userId);
    const other = await service.findByCodeAndVersion(code, 'latest', otherUserId);
    expect(owned.path).not.to.eq(other.path);
    expect(owned.id).not.to.eq(other.id);
    expect(loadStoredReplicationProfileModel(owned)).to.deep.eq(payload('B').model);
    expect(loadStoredReplicationProfileModel(other)).to.deep.eq(payload('OTHER').model);
    expect(
      (await service.findCatalog({ userId })).some(({ profile }) => profile.id === owned.id),
    ).to.eq(true);
    expect(
      (await service.findCatalog({ userId })).some(({ profile }) => profile.id === other.id),
    ).to.eq(false);
  });

  for (const name of [
    'My.Template',
    '../template',
    'Template/name',
    'Template\\name',
    'bad:name',
    'bad*name',
    'bad?name',
    'bad|name',
    'bad<name',
    'bad>name',
    'bad"name',
    'bad\0name',
  ]) {
    it(`rejects unsafe name ${JSON.stringify(name)} before creating or modifying files`, async () => {
      await expect(service.createCustomProfile(payload('A', name), options())).to.be.rejectedWith(
        'Template names cannot contain dots',
      );
      expect(versions()).to.have.length(0);
      expect(fs.existsSync(getUserReplicationProfileTemplatesDirectory(userId))).to.eq(false);
      await create();
      await expect(update('B', name)).to.be.rejectedWith('Template names cannot contain dots');
      expect(read('latest')).to.deep.eq(payload('A').model);
      expect(files()).to.have.length(1);
    });
  }

  for (const name of ['MyTemplate', 'My_Template', 'My-Template', 'My Template']) {
    it(`accepts the safe name ${name}`, async () => {
      const profile = await service.createCustomProfile(payload('A', name), options());
      expect(profile.name).to.eq(name);
    });
  }

  it('rejects invalid definitions before rotating versions', async () => {
    await create();
    await update('B');
    await expect(
      service.createCustomProfileVersion(code, { ...payload('C'), model: null }, options()),
    ).to.be.rejected;
    expect(read('latest')).to.deep.eq(payload('B').model);
    expect(read('previous')).to.deep.eq(payload('A').model);
  });

  it('keeps both versions when the atomic replacement of the file fails, and saves again afterwards', async () => {
    await create();
    await update('B');
    const before = versions();
    const rename = fs.renameSync;
    let failed = false;
    sandbox.stub(fs, 'renameSync').callsFake((source, destination) => {
      if (!failed && String(destination).endsWith(`${code}.json`)) {
        failed = true;
        throw Object.assign(new Error('injected write failure'), { code: 'EIO' });
      }
      return rename(source, destination);
    });
    await expect(update('C')).to.be.rejectedWith('could not be written (EIO)');
    expect(versions()).to.deep.eq(before);
    expect(read('latest')).to.deep.eq(payload('B').model);
    expect(read('previous')).to.deep.eq(payload('A').model);
    expect(files()).to.deep.eq([`${code}.json`]);
    // The lock of the owner was released with the failure.
    await update('D');
    expect(read('latest')).to.deep.eq(payload('D').model);
    expect(read('previous')).to.deep.eq(payload('B').model);
  });

  it('writes nothing when no template id can be allocated, and creates it afterwards', async () => {
    holdReplicationProfileIdLock(sandbox);
    await expect(create()).to.be.rejectedWith('being modified');
    expect(versions()).to.have.length(0);
    expect(fs.existsSync(getUserReplicationProfileTemplatesDirectory(userId))).to.eq(false);
    sandbox.restore();
    await create();
    expect(files()).to.deep.eq([`${code}.json`]);
  });

  it('takes the first free id once a template file holds the highest one', async () => {
    writeRawReplicationProfileTemplate(
      { userId: otherUserId, code: `${code}-highest` },
      JSON.stringify({ templateId: MAX_REPLICATION_PROFILE_TEMPLATE_ID }),
    );
    const used = new Set(listCustomReplicationProfileTemplateIds());
    let free = 1000;
    while (used.has(free)) free++;

    expect((await create()).id).to.eq(free);
  });

  it('serializes simultaneous saves and preserves both final successful writes', async () => {
    await create();
    const saved = await Promise.all(
      ['B', 'C', 'D', 'E'].map((marker, index) =>
        service.createCustomProfileVersion(
          index % 2 ? code : code.toUpperCase(),
          payload(marker),
          options(),
        ),
      ),
    );
    expect(new Set(saved.map((profile) => profile.version)).size).to.eq(4);
    const markers = [read('latest'), read('previous')].map(
      (model) => (model.options as any).marker,
    );
    const ordered = saved
      .map((profile, index) => ({ revision: profile.version, marker: ['B', 'C', 'D', 'E'][index] }))
      .sort((left, right) => right.revision - left.revision);
    expect(markers).to.deep.eq(ordered.slice(0, 2).map(({ marker }) => marker));
    expect(versions()).to.have.length(2);
    expect(files()).to.have.length(1);
  });

  it('allows only one simultaneous creation of the same identity', async () => {
    const results = await Promise.allSettled([create('A'), create('B')]);
    expect(results.filter((result) => result.status === 'fulfilled')).to.have.length(1);
    expect(versions()).to.have.length(1);
    expect(files()).to.have.length(1);
  });

  it('gives simultaneous creations of different owners different template ids', async () => {
    const created = await Promise.all([
      service.createCustomProfile(payload('A'), options()),
      service.createCustomProfile(payload('B'), { userId: otherUserId, fwCloudId }),
      service.createCustomProfile(
        { ...payload('C', 'Another template'), code: `${code}-2` },
        options(),
      ),
    ]);
    expect(new Set(created.map((profile) => profile.id)).size).to.eq(3);
    expect(created.every((profile) => profile.id >= 1000)).to.eq(true);
  });

  it('rejects a symbolic link out of the data directory before creating external directories', async () => {
    const outside = fs.mkdtempSync(path.join(tmpdir(), 'replication-outside-'));
    const directory = getUserReplicationProfileTemplatesDirectory(userId);
    fs.mkdirSync(path.dirname(directory), { recursive: true });
    fs.symlinkSync(outside, directory, 'dir');
    try {
      await expect(create()).to.be.rejectedWith('resolves outside its templates directory');
      expect(fs.readdirSync(outside)).to.deep.eq([]);
    } finally {
      fs.rmSync(directory, { force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('cannot keep a third version even when bypassing the service', async () => {
    await create();
    await update('B');
    const stored = findReplicationProfileTemplate(userId, code);
    const older = { ...stored.document.versions.previous, revision: 100 };
    replaceReplicationProfileTemplate(userId, {
      ...stored.document,
      versions: { ...stored.document.versions, older } as never,
    });
    expect(Object.keys(findReplicationProfileTemplate(userId, code).document.versions)).to.deep.eq([
      'latest',
      'previous',
    ]);
    writeRawReplicationProfileTemplate(
      { userId, code },
      JSON.stringify({ ...stored.document, versions: { ...stored.document.versions, older } }),
    );
    expect(Object.keys(findReplicationProfileTemplate(userId, code).document.versions)).to.deep.eq([
      'latest',
      'previous',
    ]);
    expect(files()).to.have.length(1);
  });

  it('keeps long valid names and codes within the filesystem filename limit', async () => {
    code = 'a'.repeat(255);
    const profile = await service.createCustomProfile(payload('A', 'N'.repeat(255)), options());
    expect(path.basename(profile.path).length).to.be.lessThan(256);
    expect(path.basename(profile.path)).to.match(/^legacy-[0-9a-f]{64}\.json$/);
    expect(loadStoredReplicationProfileModel(profile)).to.deep.eq(payload('A').model);
    expect((await service.findByCodeAndVersion(code, 'latest', userId)).id).to.eq(profile.id);
  });
});
