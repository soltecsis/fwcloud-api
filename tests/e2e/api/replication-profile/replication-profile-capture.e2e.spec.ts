import fs = require('fs');
import request = require('supertest');
import { randomUUID } from 'crypto';
import { describeName, expect, testSuite } from '../../../mocha/global-setup';
import db from '../../../../src/database/database-manager';
import { FwCloud } from '../../../../src/models/fwcloud/FwCloud';
import { Firewall } from '../../../../src/models/firewall/Firewall';
import { PolicyRule } from '../../../../src/models/policy/PolicyRule';
import { UserRole } from '../../../../src/models/user/user-role';
import { attachSession, createUser, generateSession } from '../../../utils/utils';
import {
  makeReplicationProfileFixture,
  makeReplicationSide,
  removeReplicationProfileFixtures,
  replicationProfileTemplateFile,
  storedReplicationProfile,
  storedReplicationProfileCodes,
} from '../../../utils/replication-profile-fixtures';

describe(describeName('Replication profile capture review'), () => {
  let cloud: FwCloud;
  let cookie: string;
  let userId: number;
  let source: { kind: 'firewall' | 'cluster'; id: number };
  const code = 'edge';
  const owner = () => ({ userId, code });
  const file = () => replicationProfileTemplateFile(owner());
  const api = () => request(testSuite.app.express);
  const catalog = () => `/fwclouds/${cloud.id}/profiles`;
  const post = (action = '', session = cookie) =>
    api().post(`${catalog()}/from-source${action}`).set('Cookie', [session]);
  const preview = (templateId?: number) =>
    post().query({ templateId }).send({ source, name: 'Edge', code });
  const confirm = (captureId: string, acceptWarnings?: boolean) =>
    post('/confirm').send({ captureId, acceptWarnings });
  const cancel = (captureId: string) => post('/cancel').send({ captureId });
  const existing = () =>
    makeReplicationProfileFixture({ ...owner(), name: 'Office', previous: { name: 'First' } });
  const manager = () => db.getSource().manager;

  beforeEach(async () => {
    const user = await createUser({ role: UserRole.Administrator });
    userId = user.id;
    cookie = attachSession(generateSession(user));
    cloud = await manager().getRepository(FwCloud).save({ name: randomUUID(), locked: false });
    source = { kind: 'firewall', id: (await makeReplicationSide(cloud.id, 'firewall', 'Edge')).id };
  });

  afterEach(() => removeReplicationProfileFixtures(userId));

  async function expectNoTemplate() {
    expect(fs.existsSync(file())).to.be.false;
    expect(storedReplicationProfileCodes(userId)).to.deep.eq([]);
    const result = await api()
      .get(catalog())
      .set('Cookie', [cookie])
      .query({ origin: 'custom' })
      .expect(200);
    expect(result.body.data).to.deep.eq([]);
  }

  it('previews without a file or catalog entry and discards cancelled captures', async () => {
    const {
      body: { data },
    } = await preview().expect(200);
    expect(data).to.include({
      operation: 'create',
      templateId: null,
      code,
      valid: true,
      complete: true,
    });
    expect(data.errors).to.deep.eq([]);
    expect(data.warnings).to.deep.eq([]);
    expect(Date.parse(data.expiresAt)).to.be.greaterThan(Date.now());
    expect(data.model.sourceRef).to.include({ kind: 'firewall' });
    await expectNoTemplate();
    await cancel(data.captureId).expect(204);
    await confirm(data.captureId, true).expect(404);
    await expectNoTemplate();
  });

  it('requires explicit acceptance of all warnings and ignores later source edits', async () => {
    await manager().getRepository(Firewall).update(source.id, { options: 0x800 });
    await manager().query(
      'INSERT INTO dhcp_r (firewall, rule_order, rule_type, active) VALUES (?, 1, 2, 1)',
      [source.id],
    );
    const {
      body: { data },
    } = await preview().expect(200);
    expect(data).to.include({ valid: true, complete: false });
    expect(data.warnings.map(({ code }) => code)).to.have.members([
      'unsupported_firewall_options',
      'unsupported_dhcp_rule',
    ]);
    for (const warning of data.warnings) {
      expect(warning.severity).to.eq('warning');
      expect(warning.path).to.be.a('string').and.not.empty;
      expect(warning.message).to.be.a('string').and.not.empty;
    }
    await confirm(data.captureId).expect(422);
    await confirm(data.captureId, false).expect(422);
    await expectNoTemplate();
    await manager().getRepository(Firewall).update(source.id, { options: 0 });
    const saved = await confirm(data.captureId, true).expect(201);
    expect(saved.body.data.warnings).to.deep.eq(data.warnings);
    expect(storedReplicationProfile(owner()).document.versions.latest.model).to.deep.eq(data.model);
    await confirm(data.captureId, true).expect(404);
  });

  it('collects blocking errors and warnings without issuing a token or leaking scripts', async () => {
    await manager().getRepository(Firewall).update(source.id, { options: 0x800 });
    const id = await PolicyRule.insertPolicy_r({
      firewall: source.id,
      type: 3,
      rule_order: 1,
      action: 3,
      active: 1,
      options: 0,
      special: 0,
      run_before: 'export PASSWORD=private-value',
      run_after: 'cat /etc/shadow',
    });
    const result = await preview().expect(422);
    const data = result.body.data;
    expect(data).to.include({ valid: false, complete: false, captureId: null, expiresAt: null });
    expect(data.warnings[0].code).to.eq('unsupported_firewall_options');
    expect(data.errors.map(({ code }) => code)).to.have.members([
      'invalid_rule_script',
      'invalid_rule_script',
      'unsupported_rule_action',
    ]);
    expect(data.errors.map(({ path }) => path)).to.include.members([
      `source.policy_r[${id}].run_before`,
      `source.policy_r[${id}].run_after`,
    ]);
    expect(result.text).not.to.include('private-value');
    expect(result.text).not.to.include('/etc/shadow');
    await confirm(null, true).expect(422);
    await expectNoTemplate();
  });

  it('returns definition validation errors without making an invalid update confirmable', async () => {
    const current = await existing();
    const before = fs.readFileSync(file(), 'utf8');
    const rule = await PolicyRule.insertPolicy_r({
      firewall: source.id,
      type: 3,
      rule_order: 1,
      action: 1,
      active: 1,
      options: 0,
      special: 0,
    });
    await manager().query(
      "UPDATE policy_r SET time_start = '2026-03-20', time_end = '2026-03-10' WHERE id = ?",
      [rule],
    );
    const { data } = (await preview(current.id).expect(422)).body;
    expect(data).to.include({
      valid: false,
      complete: false,
      captureId: null,
      templateId: current.id,
    });
    expect(data.errors[0]).to.include({
      code: 'invalid_rule_validity',
      severity: 'error',
      path: 'model.provision.rules[0].time_end',
    });
    expect(fs.readFileSync(file(), 'utf8')).to.eq(before);
  });

  it('pins the generated code and never picks a new suffix after a conflicting create', async () => {
    await existing();
    const { data } = (await post().send({ source, name: 'Edge' }).expect(200)).body;
    expect(data.code).to.eq('edge-2');
    const competing = await makeReplicationProfileFixture({
      userId,
      code: data.code,
      name: 'Competing',
    });
    await confirm(data.captureId).expect(409);
    expect(storedReplicationProfile(competing).document.versions.latest.name).to.eq('Competing');
    expect(storedReplicationProfileCodes(userId)).to.have.members(['edge', 'edge-2']);
  });

  it('rejects forged data, unknown handles, unauthenticated, foreign and cross-cloud requests', async () => {
    const {
      body: { data },
    } = await preview().expect(200);
    const { captureId } = data;
    const other = await createUser({ role: 1 });
    const otherCookie = attachSession(generateSession(other));
    await post('/confirm', otherCookie).send({ captureId }).expect(404);
    await post('/cancel', otherCookie).send({ captureId }).expect(404);
    await api().post(`${catalog()}/from-source/confirm`).send({ captureId }).expect(401);
    const second = await manager()
      .getRepository(FwCloud)
      .save({ name: randomUUID(), locked: false });
    await api()
      .post(`/fwclouds/${second.id}/profiles/from-source/confirm`)
      .set('Cookie', [cookie])
      .send({ captureId })
      .expect(404);
    await post('/confirm').send({ captureId, model: {}, code: 'edited' }).expect(422);
    await confirm(randomUUID()).expect(404);
    await expectNoTemplate();
    const attempts = await Promise.all([confirm(captureId), confirm(captureId)]);
    expect(attempts.map(({ status }) => status)).to.have.members([201, 404]);
    expect(storedReplicationProfileCodes(userId)).to.deep.eq([code]);
  });

  it('checks membership again and never grants capture to viewers', async () => {
    for (const role of [UserRole.Viewer, UserRole.Manager]) {
      const user = await createUser({ role });
      user.fwClouds = [cloud];
      await user.save();
      const session = attachSession(generateSession(user));
      const review = post('', session).send({ source, name: 'Edge', code });
      if (role === UserRole.Viewer) {
        await review.expect(403);
        continue;
      }
      const {
        body: { data },
      } = await review.expect(200);
      expect((await FwCloud.findOneByOrFail({ id: cloud.id })).locked).to.eq(false);
      user.fwClouds = [];
      await user.save();
      await post('/confirm', session).send({ captureId: data.captureId }).expect(403);
      expect(storedReplicationProfileCodes(user.id)).to.be.empty;
    }
  });

  it('keeps both slots byte-for-byte on preview and cancel, then rotates once for a cluster', async () => {
    const profile = await existing();
    const original = fs.readFileSync(file(), 'utf8');
    source = { kind: 'cluster', id: (await makeReplicationSide(cloud.id, 'cluster', 'HA')).id };
    const cancelled = await preview(profile.id).expect(200);
    expect(fs.readFileSync(file(), 'utf8')).to.eq(original);
    await cancel(cancelled.body.data.captureId).expect(204);
    await confirm(cancelled.body.data.captureId).expect(404);
    expect(fs.readFileSync(file(), 'utf8')).to.eq(original);

    const {
      body: { data },
    } = await preview(profile.id).expect(200);
    expect(data).to.include({ operation: 'update', templateId: profile.id, targetKind: 'cluster' });
    expect(data.model.topologyPreset.nodes).to.have.length(2);
    expect(data.model.sourceRef).not.to.have.property('id');
    await confirm(data.captureId).expect(201);
    await confirm(data.captureId).expect(404);
    const { templateId, versions } = storedReplicationProfile(owner()).document;
    expect(templateId).to.eq(profile.id);
    expect(versions.previous).to.deep.eq(JSON.parse(original).versions.latest);
    expect(versions.latest.revision).to.eq(3);
    expect(versions.latest.model).to.deep.eq(data.model);
  });

  it('serializes competing reviews and rejects a changed previous slot or a deleted profile', async () => {
    const profile = await existing();
    const review = async () => (await preview(profile.id).expect(200)).body.data;
    const first = await review();
    const second = await review();
    const attempts = await Promise.all([confirm(first.captureId), confirm(second.captureId)]);
    expect(attempts.map(({ status }) => status)).to.have.members([201, 409]);
    expect(storedReplicationProfile(owner()).document.versions.latest.revision).to.eq(3);
    const third = await review();
    await api()
      .delete(`${catalog()}/${code}/previous`)
      .query({ templateId: profile.id })
      .set('Cookie', [cookie])
      .expect(200);
    const changed = fs.readFileSync(file(), 'utf8');
    await confirm(third.captureId).expect(409);
    expect(fs.readFileSync(file(), 'utf8')).to.eq(changed);
    const fourth = await review();
    await api()
      .delete(`${catalog()}/${code}/latest`)
      .query({ templateId: profile.id })
      .set('Cookie', [cookie])
      .expect(200);
    await confirm(fourth.captureId).expect(409);
    await expectNoTemplate();
  });

  it('requires a matching owned update target and never overwrites a conflicting create', async () => {
    const other = await createUser({ role: 1 });
    const review = (await preview().expect(200)).body.data;
    const current = await existing();
    await post('', attachSession(generateSession(other)))
      .query({ templateId: current.id })
      .send({ source, name: 'Edge', code })
      .expect(404);
    await post()
      .query({ templateId: 1 })
      .send({ source, name: 'Edge', code: 'default' })
      .expect(403);
    await post().query({ templateId: current.id }).send({ source, name: 'Edge' }).expect(422);
    const before = fs.readFileSync(file(), 'utf8');
    await confirm(review.captureId).expect(409);
    expect(fs.readFileSync(file(), 'utf8')).to.eq(before);
  });
});
