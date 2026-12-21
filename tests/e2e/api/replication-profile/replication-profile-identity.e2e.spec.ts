import request = require('supertest');
import type { ReplicationProfileResponseDto } from '../../../../src/controllers/replication-profile/dtos/replication-profile-response.dto';
import db from '../../../../src/database/database-manager';
import { FwCloud } from '../../../../src/models/fwcloud/FwCloud';
import { ReplicationProfile } from '../../../../src/models/replication-profile/replication-profile.model';
import { REPLICATION_PROFILE_FORMAT } from '../../../../src/models/replication-profile/replication-profile-portable';
import { removeReplicationProfileModel } from '../../../../src/models/replication-profile/replication-profile-template';
import { describeName, expect, testSuite } from '../../../mocha/global-setup';
import {
  makeReplicationProfileFixture,
  makeReplicationSide,
} from '../../../utils/replication-profile-fixtures';
import { attachSession, createUser, generateSession } from '../../../utils/utils';

const model = (name: string, action: string) => ({
  compatibility: { target_kinds: ['firewall'] },
  provision: {
    interfaces: [{ role: 'wan', name }],
    rules: [{ chain: 'forward', inRole: 'wan', action, comment: name }],
  },
});
const builtinModel = model('eth0', 'accept');
const customModel = model('eth1', 'deny');
const metadata = { name: 'Private template', targetKind: 'firewall', scope: 'generic' };

describe(describeName('Replication profile identity E2E Tests'), () => {
  let cookie: string;
  let cloud: FwCloud;
  let code: string;
  let builtin: ReplicationProfile;

  const profiles = () => db.getSource().getRepository(ReplicationProfile);
  const api = () => request(testSuite.app.express);
  const catalog = () => `/fwclouds/${cloud.id}/profiles`;
  const url = (suffix: string) => `${catalog()}/${code}/${suffix}`;
  const get = (suffix: string, templateId?: number, session = cookie) =>
    api().get(url(suffix)).set('Cookie', [session]).query({ templateId });
  const post = (suffix: string, templateId?: number) =>
    api().post(url(suffix)).set('Cookie', [cookie]).query({ templateId });
  const document = () => ({
    format: REPLICATION_PROFILE_FORMAT,
    formatVersion: 1,
    profile: { ...metadata, code },
    versions: { latest: { model: customModel } },
  });
  const importProfile = (input: object = document()) =>
    api().post(`${catalog()}/import`).set('Cookie', [cookie]).send(input);
  const targetFirewall = async () => ({
    kind: 'firewall',
    id: (await makeReplicationSide(cloud.id, 'firewall', code)).id,
  });
  const interfaces = (id: number) =>
    db.getSource().query('SELECT name FROM interface WHERE firewall = ? ORDER BY name', [id]);

  beforeEach(async () => {
    cookie = attachSession(generateSession(await createUser({ role: 1 })));
    code = `identity-${Date.now()}-${Math.round(Math.random() * 100000)}`;
    cloud = await db.getSource().getRepository(FwCloud).save({ name: code, locked: false });
    builtin = await profiles().save(
      makeReplicationProfileFixture({ code, isBuiltin: true, model: builtinModel }),
    );
  });

  afterEach(async () => {
    for (const profile of await profiles().findBy([{ code }, { code: `${code}-copy` }])) {
      removeReplicationProfileModel(profile);
      await profiles().delete(profile.id);
    }
  });

  it('rejects malformed or repeated ids instead of treating them as legacy requests', async () => {
    for (const query of [
      'templateId=',
      'templateId=0',
      'templateId=1.5',
      'templateId=1abc',
      'templateId=9007199254740992',
      'templateId=1&templateId=2',
      'templateId[value]=1',
    ]) {
      await api()
        .get(`${url('latest')}?${query}`)
        .set('Cookie', [cookie])
        .expect(400);
    }
  });

  it('keeps both previous slots with their own latest row and export', async () => {
    const oldPreset = model('eth2', 'deny');
    const oldCustom = model('eth3', 'accept');
    await profiles().update(builtin.id, { version: 2 });
    const previous = await profiles().save(
      makeReplicationProfileFixture({
        code,
        isBuiltin: true,
        versionSlot: 'previous',
        model: oldPreset,
      }),
    );
    const copy = await importProfile({
      ...document(),
      versions: { ...document().versions, previous: { model: oldCustom } },
    }).expect(201);
    const customId = copy.body.data.templateId;
    await get('previous').expect(409);
    await get('previous', previous.id).expect(404);
    for (const [templateId, expected] of [
      [builtin.id, oldPreset],
      [customId, oldCustom],
    ] as const) {
      const loaded = await get('previous', templateId).expect(200);
      expect(loaded.body.data).to.include({ templateId, version: 'previous' });
      expect(loaded.body.data.model).to.deep.eq(expected);
      const exported = await get('export', templateId).expect(200);
      expect(exported.body.versions.previous.model).to.deep.eq(expected);
    }
  });

  it('imports a private copy without trusting identity metadata or changing either export', async () => {
    const original = await get('export').expect(200);
    await importProfile({
      ...document(),
      profile: { ...document().profile, templateId: builtin.id, origin: 'built-in' },
    }).expect(422);
    const imported = await importProfile().expect(201);
    const { templateId } = imported.body.data;
    expect(templateId).to.be.a('number').and.not.eq(builtin.id);
    expect(imported.body.data.origin).to.eq('custom');
    await importProfile().expect(409);

    const exported = await get('export', templateId).expect(200);
    expect(exported.body.versions).to.deep.eq(document().versions);
    expect(exported.body.profile).not.to.have.any.keys('templateId', 'origin', 'userId');
    const preset = await get('export', builtin.id).expect(200);
    expect(preset.body).to.deep.eq(original.body);
    expect(preset.body.versions).to.deep.eq({ latest: { model: builtinModel } });
  });

  it('loads, previews and applies both catalog selections independently on the same firewall', async () => {
    const imported = await importProfile().expect(201);
    const list = await api()
      .get(catalog())
      .set('Cookie', [cookie])
      .query({ search: code })
      .expect(200);
    const entries: ReplicationProfileResponseDto[] = list.body.data;
    expect(entries).to.have.length(2);
    const target = await targetFirewall();
    for (const [origin, id, expected] of [
      ['built-in', builtin.id, builtinModel],
      ['custom', imported.body.data.templateId, customModel],
    ] as const) {
      const entry = entries.find((profile) => profile.origin === origin);
      expect(entry).to.include({ templateId: id, code, version: 'latest' });
      expect(entry.model).to.deep.eq(expected);
      const { templateId } = entry;
      const loaded = await get('latest', templateId).expect(200);
      expect(loaded.body.data).to.include({ templateId, origin });
      expect(loaded.body.data.model).to.deep.eq(expected);

      const preview = await post('latest/apply', templateId)
        .send({ target, mode: 'dry_run' })
        .expect(200);
      const { previewHash, createdRules } = preview.body.data;
      expect(preview.body.data).to.include({ templateId, origin });
      expect(previewHash).to.match(/^[0-9a-f]{64}$/);
      expect(createdRules[0].comment).to.eq(expected.provision.rules[0].comment);
      const result = await post('latest/apply', templateId)
        .send({ target, mode: 'merge', previewHash })
        .expect(200);
      expect(result.body.data).to.include({ applied: true, templateId, origin, previewHash });
    }

    // The same role in the second template must not reuse the first template's binding.
    expect(await interfaces(target.id)).to.deep.eq([{ name: 'eth0' }, { name: 'eth1' }]);
    expect(
      await db
        .getSource()
        .query(
          'SELECT comment, action FROM policy_r WHERE firewall = ? AND special = 0 ORDER BY comment',
          [target.id],
        ),
    ).to.deep.eq([
      { comment: 'eth0', action: 1 },
      { comment: 'eth1', action: 2 },
    ]);
  });

  it('rejects confirmations for identical content under a different identity or revision', async () => {
    const original = await get('export').expect(200);
    const copy = await importProfile(original.body).expect(201);
    const { templateId } = copy.body.data;
    const target = await targetFirewall();
    const preview = (id: number) =>
      post('latest/apply', id).send({ target, mode: 'dry_run' }).expect(200);
    const preset = await preview(builtin.id);
    const custom = await preview(templateId);
    const { previewHash } = preset.body.data;
    expect(custom.body.data.previewHash).not.to.eq(previewHash);
    await post('latest/apply', templateId).send({ target, mode: 'merge', previewHash }).expect(422);
    await post('latest/vpn', templateId).send({ target, previewHash }).expect(422);

    await post('versions', templateId)
      .send({ ...metadata, model: builtinModel })
      .expect(201);
    for (const slot of ['latest', 'previous']) {
      await post(`${slot}/apply`, templateId)
        .send({ target, mode: 'merge', previewHash: custom.body.data.previewHash })
        .expect(422);
    }
    expect(await interfaces(target.id)).to.be.empty;
  });

  it('rejects ambiguous legacy requests and hides foreign templates even with a matching code', async () => {
    const imported = await importProfile().expect(201);
    const { templateId, userId } = imported.body.data;
    const target = await targetFirewall();
    await get('latest').expect(409);
    await get('export').expect(409);
    await post('latest/apply').send({ target, mode: 'dry_run' }).expect(409);
    await post('latest/clone').send({}).expect(409);
    await post('versions')
      .send({ ...metadata, model: builtinModel })
      .expect(409);
    await post('rollback').expect(409);
    await api().delete(url('latest')).set('Cookie', [cookie]).expect(409);

    // Both users can access this second cloud, where the owner has no edit lock.
    cloud = await db
      .getSource()
      .getRepository(FwCloud)
      .save({ name: `${code}-other`, locked: false });
    const acrossClouds = await get('latest', templateId).expect(200);
    expect(acrossClouds.body.data.model).to.deep.eq(customModel);
    const other = attachSession(generateSession(await createUser({ role: 1 })));
    const publicOnly = await get('latest', undefined, other).expect(200);
    expect(publicOnly.body.data.templateId).to.eq(builtin.id);
    await get('latest', templateId, other).query({ userId }).expect(404);
    await get('export', templateId, other).expect(404);
    const otherTarget = await targetFirewall();
    await api()
      .post(url('latest/apply'))
      .set('Cookie', [other])
      .query({ templateId })
      .send({ target: otherTarget, mode: 'merge' })
      .expect(404);
    expect(await interfaces(otherTarget.id)).to.be.empty;
  });

  it('edits and rolls back only the selected custom slots and never falls back to another template', async () => {
    const imported = await importProfile().expect(201);
    const { templateId } = imported.body.data;
    const edited = model('eth2', 'accept');
    const update = { ...metadata, model: edited };
    await post('versions', builtin.id).send(update).expect(403);
    await post('rollback', builtin.id).expect(403);
    await api()
      .delete(url('latest'))
      .set('Cookie', [cookie])
      .query({ templateId: builtin.id, allVersions: true })
      .expect(403);
    const saved = await post('versions', templateId).send(update).expect(201);
    expect(saved.body.data).to.include({ templateId, hasPrevious: true });
    const presets = await api()
      .get(catalog())
      .set('Cookie', [cookie])
      .query({ search: code, origin: 'built-in' })
      .expect(200);
    expect(presets.body.data).to.have.length(1);
    expect(presets.body.data[0]).to.include({ templateId: builtin.id, hasPrevious: false });
    const previous = await get('previous', templateId).expect(200);
    expect(previous.body.data).to.include({ templateId, version: 'previous', origin: 'custom' });
    expect(previous.body.data.model).to.deep.eq(customModel);
    await get('previous', builtin.id).expect(404);
    // At this point only the custom template has a previous slot.
    const legacy = await get('previous').expect(200);
    expect(legacy.body.data.templateId).to.eq(templateId);
    const restored = await post('rollback', templateId).expect(200);
    expect(restored.body.data.templateId).to.eq(templateId);
    expect(restored.body.data.model).to.deep.eq(customModel);
    const exported = await get('export', templateId).expect(200);
    expect(exported.body.versions.previous.model).to.deep.eq(edited);
    const preset = await get('export', builtin.id).expect(200);
    expect(preset.body.versions).to.deep.eq({ latest: { model: builtinModel } });
    const cloned = await post('latest/clone', builtin.id)
      .send({ code: `${code}-copy` })
      .expect(201);
    expect(cloned.body.data.model).to.deep.eq(builtinModel);
    await get('latest', cloned.body.data.templateId).expect(404);

    await api()
      .delete(url('latest'))
      .set('Cookie', [cookie])
      .query({ templateId, allVersions: true })
      .expect(200);
    await importProfile().expect(201);
    await get('latest', templateId).expect(404);
    await get('export', templateId).expect(404);
    await post('versions', templateId).send(update).expect(404);
  });
});
