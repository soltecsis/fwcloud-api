import * as fs from 'fs';
import request = require('supertest');
import { PolicyCompiler } from '../../../../src/compiler/policy/PolicyCompiler';
import db from '../../../../src/database/database-manager';
import { FwCloud } from '../../../../src/models/fwcloud/FwCloud';
import { PolicyRule } from '../../../../src/models/policy/PolicyRule';
import { PolicyGroup } from '../../../../src/models/policy/PolicyGroup';
import { describeName, expect, testSuite } from '../../../mocha/global-setup';
import {
  makeReplicationSide,
  removeReplicationProfileFixtures,
  replicationProfileTemplateFile,
} from '../../../utils/replication-profile-fixtures';
import { attachSession, createUser, generateSession } from '../../../utils/utils';

describe(describeName('Portable policy rule groups E2E'), () => {
  const manager = () => db.getSource().manager;
  const groups = () => manager().getRepository(PolicyGroup);
  let ownerId: number;
  afterEach(() => removeReplicationProfileFixtures(ownerId));

  async function compiled(cloud: number, firewall: number) {
    const data = await PolicyRule.getPolicyData(
      'compiler',
      db.getQuery(),
      cloud,
      firewall,
      3,
      null,
      null,
    );
    return (await PolicyCompiler.compile('IPTables', data)).map((rule) => [
      rule.comment,
      rule.cs.replace(/FWCRULE\d+/g, 'FWCRULE<ID>').replace(/RULE ID \d+/g, 'RULE ID <ID>'),
    ]);
  }

  for (const kind of ['firewall', 'cluster'] as const) {
    it(`round-trips the policy of a ${kind} through both versions and another FWCloud`, async () => {
      const owner = await createUser({ role: 1 });
      ownerId = owner.id;
      const cookie = [attachSession(generateSession(owner))];
      const api = request(testSuite.app.express);
      const code = `rule-groups-${ownerId}`;
      const [a, b] = await manager()
        .getRepository(FwCloud)
        .save([
          { name: `${code}-A`, locked: false },
          { name: `${code}-B`, locked: false },
        ]);
      const source = await makeReplicationSide(a.id, kind, 'Source');
      const target = await makeReplicationSide(b.id, kind, 'Target');
      const firewallId = source.master.id;
      const parent = await groups().save({ firewallId, name: 'Empty' });
      const external = await groups().save({ firewallId, name: 'External', parentId: parent.id });
      const internal = await groups().save({
        firewallId,
        name: 'Internal',
        groupstyle: 'green',
        comment: 'Trusted',
      });
      if (source.backup) await groups().save({ firewallId: source.backup.id, name: 'Backup only' });

      // Deliberately insert out of order. The same match can occur in two different groups.
      const members = [null, internal.id, internal.id, null, external.id, external.id, null];
      for (const index of [6, 4, 0, 2, 1, 5, 3]) {
        const rule = await PolicyRule.insertPolicy_r({
          firewall: firewallId,
          type: 3,
          active: 1,
          options: 0,
          rule_order: index + 1,
          action: index === 6 || index === 3 ? 2 : 1,
          special: index === 6 ? 2 : 0,
          idgroup: members[index],
          comment: `Rule ${index + 1}`,
        });
        if (index !== 6) {
          await manager().query(
            'INSERT INTO policy_r__ipobj (rule, ipobj, ipobj_g, interface, position, position_order) VALUES (?, ?, -1, -1, 9, 1)',
            [rule, [20063, 20028, 20029][index % 3]],
          );
        }
      }

      const captureUrl = `/fwclouds/${a.id}/profiles/from-source`;
      const url = `/fwclouds/${b.id}/profiles/${code}`;
      const preview = (
        await api
          .post(captureUrl)
          .set('Cookie', cookie)
          .send({
            source: { kind, id: source.id },
            code,
            name: 'Ordered rules',
          })
          .expect(200)
      ).body.data;
      expect(preview.complete).to.equal(true);
      const { ruleGroups, rules } = preview.model.provision;
      expect(ruleGroups).to.deep.equal([
        { key: 'group-1', name: 'Internal', groupstyle: 'green', comment: 'Trusted' },
        { key: 'group-2', name: 'External', groupstyle: null, comment: null, parentKey: 'group-3' },
        { key: 'group-3', name: 'Empty', groupstyle: null, comment: null },
      ]);
      expect(rules.map((r) => [r.ruleOrder, r.groupKey ?? null])).to.deep.equal([
        [1, null],
        [2, 'group-1'],
        [3, 'group-1'],
        [4, null],
        [5, 'group-2'],
        [6, 'group-2'],
      ]);
      expect(JSON.stringify(preview.model.provision)).not.to.include('idgroup');
      await api
        .post(`${captureUrl}/confirm`)
        .set('Cookie', cookie)
        .send({ captureId: preview.captureId })
        .expect(201);

      const model = structuredClone(preview.model);
      model.provision.ruleGroups[0].comment = 'Updated';
      model.policyStructure = structuredClone(model.provision);
      await api
        .post(`${url}/versions`)
        .set('Cookie', cookie)
        .send({ name: 'Ordered rules', targetKind: kind, model })
        .expect(201);
      const { versions } = JSON.parse(
        fs.readFileSync(replicationProfileTemplateFile({ userId: ownerId, code }), 'utf8'),
      );
      expect(versions.previous.model.provision).to.deep.equal(preview.model.provision);
      expect(versions.latest.model.provision).to.deep.equal(model.provision);
      const exported = (await api.get(`${url}/export`).set('Cookie', cookie).expect(200)).body;
      for (const slot of ['previous', 'latest']) {
        expect(exported.versions[slot].model.provision).to.deep.equal(
          versions[slot].model.provision,
        );
      }

      const apply = (mode: string, previewHash?: string) =>
        api
          .post(`${url}/latest/apply`)
          .set('Cookie', cookie)
          .send({
            target: { kind, id: target.id },
            mode,
            previewHash,
            ...(target.backup
              ? { nodeRoleMapping: { master: target.master.id, backup: target.backup.id } }
              : {}),
          })
          .expect((response) =>
            expect(response.status, JSON.stringify(response.body)).to.equal(200),
          );
      const dry = (await apply('dry_run')).body.data;
      expect(dry.createdGroups).to.have.length(3);
      expect(
        dry.effectivePolicy.ruleGroups.map(({ targetGroupId, ...group }) => group),
      ).to.deep.equal(model.provision.ruleGroups);
      expect(await groups().countBy({ firewallId: target.master.id })).to.equal(0);
      const applied = (await apply('replace_defaults', dry.previewHash)).body.data;
      expect(applied.applied).to.equal(true);
      const sequence = (result) =>
        result.effectivePolicy.rules.map((r) => [r.ruleOrder, r.comment, r.groupKey, r.special]);
      expect(sequence(applied)).to.deep.equal(sequence(dry));
      const destination = await groups().findBy({ firewallId: target.master.id });
      const ids = new Map(destination.map((g) => [g.name, g.id]));
      expect(destination).to.have.length(3);
      expect(destination.find((g) => g.name === 'External').parentId).to.equal(ids.get('Empty'));
      expect(destination.find((g) => g.name === 'Internal')).to.include({
        groupstyle: 'green',
        comment: 'Updated',
      });
      const rows = await manager().query(
        'SELECT idgroup, rule_order FROM policy_r WHERE firewall = ? ORDER BY rule_order',
        [target.master.id],
      );
      expect(rows.map((r) => r.rule_order)).to.deep.equal([1, 2, 3, 4, 5, 6, 7]);
      expect(rows.map((r) => r.idgroup)).to.deep.equal([
        null,
        ids.get('Internal'),
        ids.get('Internal'),
        null,
        ids.get('External'),
        ids.get('External'),
        null,
      ]);
      expect(await compiled(b.id, target.master.id)).to.deep.equal(
        await compiled(a.id, firewallId),
      );
      if (target.backup)
        expect(await groups().countBy({ firewallId: target.backup.id })).to.equal(0);

      const repeated = (await apply('merge')).body.data;
      expect(repeated.createdGroups).to.be.empty;
      expect(repeated.createdRules).to.be.empty;
      expect(sequence(repeated)).to.deep.equal(sequence(applied));
    });
  }
});
