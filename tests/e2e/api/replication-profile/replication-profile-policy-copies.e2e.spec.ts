import * as fs from 'fs';
import request = require('supertest');
import { Application } from '../../../../src/Application';
import db from '../../../../src/database/database-manager';
import { Firewall } from '../../../../src/models/firewall/Firewall';
import { FwCloud } from '../../../../src/models/fwcloud/FwCloud';
import { REPLICATION_PROFILE_POLICY_MISMATCH } from '../../../../src/models/replication-profile/replication-profile-policy-copies';
import { REPLICATION_PROFILE_FORMAT } from '../../../../src/models/replication-profile/replication-profile-portable';
import { ReplicationProfile } from '../../../../src/models/replication-profile/replication-profile.model';
import {
  removeReplicationProfileModel,
  resolveReplicationProfileTemplatePath,
} from '../../../../src/models/replication-profile/replication-profile-template';
import { User } from '../../../../src/models/user/User';
import { describeName, expect, testSuite } from '../../../mocha/global-setup';
import {
  makeReplicationSide,
  templateExists,
  writeRawReplicationProfileTemplate,
} from '../../../utils/replication-profile-fixtures';
import { attachSession, createUser, generateSession } from '../../../utils/utils';

const INTERFACES = [
  { name: 'eth0', role: 'wan' },
  { name: 'eth1', role: 'lan' },
];
const ACCEPT_ANY = { chain: 'forward', action: 'accept', comment: 'Policy copies' };
const DENY_RESTRICTED = {
  chain: 'forward',
  action: 'deny',
  destination: [{ kind: 'network', value: '192.0.2.0/24' }],
  comment: 'Policy copies',
};
/** policy_r.action of each template action. */
const ACTIONS = { accept: 1, deny: 2 };

const policy = (rule: object) => ({ interfaces: INTERFACES, rules: [rule] });
const model = (provision: object, copies: Record<string, object> = {}) => ({
  compatibility: { target_kinds: ['firewall'] },
  provision,
  ...copies,
});
/** ACCEPT ANY is applied while the editor shows a DENY restricted to 192.0.2.0/24. */
const contradictory = () => model(policy(ACCEPT_ANY), { policyStructure: policy(DENY_RESTRICTED) });
const mismatches = (field = 'policyStructure') =>
  ['rules[0].action', 'rules[0].destination'].map((path) => ({
    code: REPLICATION_PROFILE_POLICY_MISMATCH,
    message: `model.${field} and model.provision describe different policies: they differ at ${path}.`,
    path: `model.${field}.${path}`,
    severity: 'error',
  }));

describe(describeName('Replication profile policy copies E2E Tests'), () => {
  let app: Application;
  let owner: User;
  let cookie: string;
  let cloud: FwCloud;
  let code: string;

  const manager = () => db.getSource().manager;
  const profiles = () => manager().getRepository(ReplicationProfile);
  const catalog = () => `/fwclouds/${cloud.id}/profiles`;
  const slot = (versionSlot: 'latest' | 'previous') =>
    profiles().findOneBy({ code, userId: owner.id, versionSlot });
  const payload = (profileModel: object) => ({
    name: `Policy copies ${code}`,
    targetKind: 'firewall',
    scope: 'generic',
    category: 'Custom',
    model: profileModel,
  });
  const create = (profileModel: object) =>
    request(app.express)
      .post(catalog())
      .set('Cookie', [cookie])
      .send({ ...payload(profileModel), code });
  const newVersion = (profileModel: object) =>
    request(app.express)
      .post(`${catalog()}/${code}/versions`)
      .set('Cookie', [cookie])
      .send(payload(profileModel));
  const apply = (firewall: Firewall, mode: string, extra: object = {}) =>
    request(app.express)
      .post(`${catalog()}/${code}/latest/apply`)
      .set('Cookie', [cookie])
      .send({ target: { kind: 'firewall', id: firewall.id }, mode, ...extra });
  const makeFirewall = async (label: string) =>
    (await makeReplicationSide(cloud.id, 'firewall', `${code}-${label}`)).master;
  const rulesOf = (firewall: Firewall) =>
    manager().query(
      'SELECT action, comment FROM policy_r WHERE firewall = ? AND special = 0 ORDER BY rule_order',
      [firewall.id],
    );
  const interfacesOf = (firewall: Firewall) =>
    manager().query('SELECT id FROM interface WHERE firewall = ?', [firewall.id]);
  /** Puts content where the template of the latest version is, as a template saved long ago. */
  const storeRaw = async (profileModel: object): Promise<string> => {
    const content = JSON.stringify(profileModel);
    writeRawReplicationProfileTemplate(await slot('latest'), content);
    return content;
  };

  beforeEach(async () => {
    app = testSuite.app;
    owner = await createUser({ role: 1 });
    cookie = attachSession(generateSession(owner));
    code = `policy-copies-${Date.now()}-${Math.round(Math.random() * 100000)}`;
    cloud = await manager().getRepository(FwCloud).save({ name: code, locked: false });
  });

  afterEach(async () => {
    for (const profile of await profiles().find({ where: { userId: owner.id } })) {
      removeReplicationProfileModel(profile);
      await profiles().delete(profile.id);
    }
  });

  it('should reject contradictory copies wherever a template is written, and write nothing', async () => {
    const validation = await request(app.express)
      .post(`${catalog()}/validate`)
      .set('Cookie', [cookie])
      .send({ ...payload(contradictory()), code })
      .expect(200);
    expect(validation.body.data).to.deep.eq({ valid: false, errors: mismatches(), warnings: [] });

    const creation = await create(contradictory()).expect(422);
    expect(creation.body.errors.profile).to.deep.eq(mismatches());
    expect(await profiles().findBy({ code })).to.be.empty;

    // The editor's copy is never preferred: a DENY shown over an empty provision is rejected too.
    const overEmpty = await create(model({}, { policyStructure: policy(DENY_RESTRICTED) })).expect(
      422,
    );
    expect(overEmpty.body.errors.profile.map(({ code, path }) => [code, path])).to.deep.eq([
      [REPLICATION_PROFILE_POLICY_MISMATCH, 'model.policyStructure.interfaces.lan'],
      [REPLICATION_PROFILE_POLICY_MISMATCH, 'model.policyStructure.interfaces.wan'],
      [REPLICATION_PROFILE_POLICY_MISMATCH, 'model.policyStructure.rules'],
    ]);

    await create(model(policy(DENY_RESTRICTED))).expect(201);
    const latest = await slot('latest');
    const stored = fs.readFileSync(resolveReplicationProfileTemplatePath(latest), 'utf8');
    const version = await newVersion(
      model(policy(DENY_RESTRICTED), { policy_structure: policy(ACCEPT_ANY) }),
    ).expect(422);
    expect(version.body.errors.profile.map(({ code, path }) => [code, path])).to.deep.eq([
      [REPLICATION_PROFILE_POLICY_MISMATCH, 'model.policy_structure.rules[0].action'],
      [REPLICATION_PROFILE_POLICY_MISMATCH, 'model.policy_structure.rules[0].destination'],
    ]);
    expect(fs.readFileSync(resolveReplicationProfileTemplatePath(latest), 'utf8')).to.eq(stored);
    expect(await slot('previous')).to.be.null;
  });

  it('should import neither a contradictory latest nor a contradictory previous version', async () => {
    const importCode = `${code}-imported`;
    const document = (versions: object) => ({
      format: REPLICATION_PROFILE_FORMAT,
      formatVersion: 1,
      profile: { code: importCode, name: `Imported ${code}`, targetKind: 'firewall' },
      versions,
    });

    for (const versions of [
      { latest: { model: contradictory() } },
      { latest: { model: model(policy(ACCEPT_ANY)) }, previous: { model: contradictory() } },
    ]) {
      const response = await request(app.express)
        .post(`${catalog()}/import`)
        .set('Cookie', [cookie])
        .send(document(versions))
        .expect(422);

      expect(response.body.errors.profile).to.deep.eq(mismatches());
      expect(await profiles().findBy({ code: importCode })).to.be.empty;
    }
  });

  it('should flag a stored contradictory template and apply nothing from it, leaving it as stored', async () => {
    await create(model(policy(ACCEPT_ANY))).expect(201);
    const latest = await slot('latest');
    const content = await storeRaw(contradictory());
    const destination = await makeFirewall('destination');

    const listed = (
      await request(app.express).get(catalog()).set('Cookie', [cookie]).expect(200)
    ).body.data.find((profile) => profile.code === code);
    expect(listed.model).to.be.null;
    expect(listed.templateError).to.include({ reason: 'invalid_model' });

    const detail = await request(app.express)
      .get(`${catalog()}/${code}/latest`)
      .set('Cookie', [cookie])
      .expect(500);
    expect(detail.body.errors.template).to.deep.eq(mismatches());
    await request(app.express)
      .get(`${catalog()}/${code}/export`)
      .set('Cookie', [cookie])
      .expect(500);
    for (const mode of ['dry_run', 'merge', 'replace_defaults']) {
      const applied = await apply(destination, mode).expect(500);
      expect(applied.body.errors.template, mode).to.deep.eq(mismatches());
    }

    expect(await rulesOf(destination)).to.be.empty;
    expect(await interfacesOf(destination)).to.be.empty;
    expect(fs.readFileSync(resolveReplicationProfileTemplatePath(latest), 'utf8')).to.eq(content);
  });

  it('should let the owner delete a flagged latest version, restoring the previous one', async () => {
    await create(model(policy(ACCEPT_ANY))).expect(201);
    await newVersion(model(policy(DENY_RESTRICTED))).expect(201);
    await storeRaw(contradictory());

    await request(app.express)
      .delete(`${catalog()}/${code}/latest`)
      .set('Cookie', [cookie])
      .expect(200);

    const restored = await request(app.express)
      .get(`${catalog()}/${code}/latest`)
      .set('Cookie', [cookie])
      .expect(200);
    expect(restored.body.data.model.provision.rules).to.deep.eq([ACCEPT_ANY]);
    expect(await slot('previous')).to.be.null;
    const destination = await makeFirewall('restored');
    await apply(destination, 'merge').expect(200);
    expect(await rulesOf(destination)).to.deep.eq([
      { action: ACTIONS.accept, comment: 'Policy copies' },
    ]);
  });

  it('should apply a legacy template with one copy, or with equivalent copies, as validated', async () => {
    await create(model(policy(ACCEPT_ANY))).expect(201);

    for (const [label, legacy] of [
      [
        'structure only',
        { compatibility: { target_kinds: ['firewall'] }, policyStructure: policy(DENY_RESTRICTED) },
      ],
      [
        'equivalent copies',
        model(policy(DENY_RESTRICTED), {
          policyStructure: {
            interfaces: [...INTERFACES].reverse(),
            rules: [{ ...DENY_RESTRICTED, chain: 'FORWARD', active: true, options: 0, negate: '' }],
          },
        }),
      ],
    ] as [string, object][]) {
      await storeRaw(legacy);
      const destination = await makeFirewall(label.replace(' ', '-'));

      const applied = await apply(destination, 'merge').expect(200);

      expect(applied.body.data.errors, label).to.deep.eq([]);
      expect(applied.body.data.applied, label).to.eq(true);
      expect(await rulesOf(destination), label).to.deep.eq([
        { action: ACTIONS.deny, comment: 'Policy copies' },
      ]);
    }
  });

  it('should apply only the template a preview showed', async () => {
    await create(model(policy(DENY_RESTRICTED))).expect(201);
    const [confirmed, stale, unconfirmed] = await Promise.all(
      ['confirmed', 'stale', 'unconfirmed'].map(makeFirewall),
    );

    const preview = await apply(confirmed, 'dry_run').expect(200);
    const { previewHash } = preview.body.data;
    expect(previewHash).to.match(/^[0-9a-f]{64}$/);
    expect(await rulesOf(confirmed)).to.be.empty;

    const applied = await apply(confirmed, 'merge', { previewHash }).expect(200);
    expect(applied.body.data.applied).to.eq(true);
    expect(applied.body.data.previewHash).to.eq(previewHash);
    expect(await rulesOf(confirmed)).to.deep.eq([
      { action: ACTIONS.deny, comment: 'Policy copies' },
    ]);

    // The template changes after the preview: its new policy was never previewed.
    await newVersion(model(policy(ACCEPT_ANY))).expect(201);
    const refused = await apply(stale, 'merge', { previewHash }).expect(422);
    expect(refused.body.data.errors).to.deep.eq([
      `Replication profile "Policy copies ${code}" (latest) changed after it was previewed. Preview it again before applying it.`,
    ]);
    expect(refused.body.data.applied).to.eq(false);
    expect(refused.body.data).not.to.have.property('previewHash');
    expect(await rulesOf(stale)).to.be.empty;
    expect(await interfacesOf(stale)).to.be.empty;

    // Clients that never send a fingerprint keep applying the validated template.
    const legacyClient = await apply(unconfirmed, 'merge').expect(200);
    expect(legacyClient.body.data.previewHash).to.match(/^[0-9a-f]{64}$/);
    expect(legacyClient.body.data.previewHash).not.to.eq(previewHash);
    expect(await rulesOf(unconfirmed)).to.deep.eq([
      { action: ACTIONS.accept, comment: 'Policy copies' },
    ]);

    for (const malformed of ['abc', previewHash.toUpperCase(), 42]) {
      const rejected = await apply(stale, 'merge', { previewHash: malformed }).expect(422);
      expect(rejected.body.errors, String(malformed)).to.have.property('previewHash');
    }
    expect(await rulesOf(stale)).to.be.empty;
    expect(templateExists(await slot('previous'))).to.eq(true);
  });
});
