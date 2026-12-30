import { describeName, expect, testSuite } from '../../../mocha/global-setup';
import db from '../../../../src/database/database-manager';
import { Firewall, FireWallOptMask } from '../../../../src/models/firewall/Firewall';
import { FwCloud } from '../../../../src/models/fwcloud/FwCloud';
import { PolicyGroup } from '../../../../src/models/policy/PolicyGroup';
import { PolicyRule } from '../../../../src/models/policy/PolicyRule';
import { PolicyReplicationService } from '../../../../src/models/replication-profile/policy-replication.service';
import {
  getProfileProvisioning,
  type PolicyReplicationMode,
} from '../../../../src/models/replication-profile/policy-replication.types';
import { ReplicationProfileSnapshotService } from '../../../../src/models/replication-profile/replication-profile-snapshot.service';
import { makeReplicationSide } from '../../../utils/replication-profile-fixtures';

describe(describeName('Replication profile policy layout integration'), () => {
  const manager = () => db.getSource().manager;
  let service: PolicyReplicationService;
  let snapshots: ReplicationProfileSnapshotService;
  let firewall: Firewall;
  let cloud: FwCloud;
  beforeEach(async () => {
    service = await testSuite.app.getService(PolicyReplicationService.name);
    snapshots = await testSuite.app.getService(ReplicationProfileSnapshotService.name);
    cloud = await manager().getRepository(FwCloud).save({ name: 'Rule groups', locked: false });
    firewall = (await makeReplicationSide(cloud.id, 'firewall', 'group-test')).master;
  });

  const target = () => ({ kind: 'firewall' as const, id: firewall.id });
  const apply = (provision: object, mode: PolicyReplicationMode) =>
    service.provisionPolicyFromProfile(
      target(),
      getProfileProvisioning({ provision }),
      cloud.id,
      mode,
      { previewMode: 'merge' },
    );
  const stored = () =>
    manager().query(
      'SELECT id, type, rule_order, special, comment, idgroup FROM policy_r WHERE firewall = ? ORDER BY type, rule_order, id',
      [firewall.id],
    );
  const group = (name: string, firewallId = firewall.id) =>
    manager().getRepository(PolicyGroup).save({ name, firewallId });
  const insert = (order: number, idgroup: number | null, comment: string) =>
    PolicyRule.insertPolicy_r({
      firewall: firewall.id,
      type: 3,
      action: 1,
      active: 1,
      options: 0,
      special: 0,
      rule_order: order,
      idgroup,
      comment,
    });

  it('matches each equivalent group and rule once in destination order', async () => {
    const first = await group('Repeated');
    const second = await group('Repeated');
    const later = await insert(4, first.id, 'Later');
    const earlier = await insert(2, first.id, 'Earlier');
    const other = await insert(3, second.id, 'Other group');
    const provision = {
      ruleGroups: [
        { key: 'a', name: 'Repeated' },
        { key: 'b', name: 'Repeated' },
      ],
      rules: ['a', 'a', 'a', 'b'].map((groupKey) => ({ chain: 'forward', groupKey })),
    };

    const merged = await apply(provision, 'merge');
    expect(merged.errors).to.be.empty;
    expect(merged.createdGroups).to.be.empty;
    expect(merged.conflicts.map((conflict) => conflict.targetRuleId)).to.deep.equal([
      earlier,
      later,
      other,
    ]);
    expect(merged.createdRules).to.have.length(1);
    expect(merged.createdRules[0]).to.include({ groupKey: 'a', ruleOrder: 5 });
    const repeated = await apply(provision, 'merge');
    expect(repeated.createdRules).to.be.empty;
    expect(repeated.effectivePolicy).to.deep.equal(merged.effectivePolicy);
  });

  it('previews overlapping firewall options in the same order as native policy updates', async () => {
    await PolicyRule.insertDefaultPolicy(firewall.id, null, 0);
    await insert(1, null, 'Existing');
    const provision = {
      rules: [
        { chain: 'input' },
        { chain: 'forward', action: 'deny' },
        { chain: 'output', ipVersion: 6 },
      ],
    };
    const sequence = (result) =>
      result.effectivePolicy.rules.map(({ targetRuleId, ...rule }) => rule);
    for (const options of [
      FireWallOptMask.STATEFUL | FireWallOptMask.CROWDSEC_COMPAT | FireWallOptMask.FAIL2BAN_COMPAT,
      FireWallOptMask.CROWDSEC_COMPAT,
    ]) {
      const preview = await service.provisionPolicyFromProfile(
        target(),
        getProfileProvisioning({ provision }),
        cloud.id,
        'dry_run',
        { previewMode: 'merge', previewFirewallOptions: options },
      );
      expect(preview.errors).to.be.empty;
      await PolicyRule.checkFirewallOptionRules(db.getQuery(), firewall.id, options);
      const applied = await apply(provision, 'merge');
      expect(applied.errors).to.be.empty;
      expect(sequence(preview)).to.deep.equal(sequence(applied));
    }
  });

  it('merges by membership, preserves existing order, resolves old ties and reuses the result', async () => {
    await PolicyRule.insertDefaultPolicy(firewall.id, null, FireWallOptMask.STATEFUL);
    const old = await group('Existing');
    const sameName = await group('New');
    await insert(2, old.id, 'First');
    await insert(2, null, 'Second');
    const before = await stored();
    const provision = {
      ruleGroups: [
        { key: 'old', name: 'Existing' },
        { key: 'new', name: 'New', groupstyle: 'blue' },
        { key: 'another', name: 'Another' },
      ],
      rules: [
        { chain: 'forward', groupKey: 'old', comment: 'Duplicate' },
        { chain: 'forward', groupKey: 'new', comment: 'New group' },
        { chain: 'forward', groupKey: 'another', comment: 'Another group' },
        { chain: 'forward', action: 'deny', comment: 'Ungrouped' },
        { chain: 'snat', ipVersion: 6, ruleOrder: 1, comment: 'Independent' },
      ],
    };

    const preview = await apply(provision, 'dry_run');
    expect(preview.errors).to.deep.equal([]);
    expect(await stored()).to.deep.equal(before);
    expect(preview.createdGroups.map((g) => g.key)).to.deep.equal(['new', 'another']);
    expect(preview.createdGroups.every((g) => g.targetGroupId === null)).to.be.true;
    expect(preview.conflicts.map((c) => c.type)).to.deep.equal([
      'duplicated_group',
      'duplicated_rule',
    ]);
    const sequence = (result) =>
      result.effectivePolicy.rules.map((r) => [
        r.policyTypeId,
        r.ruleOrder,
        r.comment,
        r.groupKey ?? null,
      ]);
    expect(sequence(preview)).to.deep.equal([
      [3, 1, 'Stateful firewall rule.', null],
      [3, 2, 'First', 'old'],
      [3, 3, 'Second', null],
      [3, 4, 'New group', 'new'],
      [3, 5, 'Another group', 'another'],
      [3, 6, 'Ungrouped', null],
      [3, 7, 'Catch-all rule.', null],
      [64, 1, 'Independent', null],
    ]);
    const result = await apply(provision, 'merge');
    expect(result.errors).to.deep.equal([]);
    expect(result.applied).to.equal(true);
    expect(sequence(result)).to.deep.equal(sequence(preview));
    const after = await stored();
    const ids = new Map(result.effectivePolicy.ruleGroups.map((g) => [g.key, g.targetGroupId]));
    expect(ids.get('new')).not.to.equal(sameName.id);
    expect(ids.get('old')).to.equal(old.id);
    expect(after.filter((r) => [3, 64].includes(r.type))).to.deep.equal(
      result.effectivePolicy.rules.map((r) => ({
        id: r.targetRuleId,
        type: r.policyTypeId,
        rule_order: r.ruleOrder,
        comment: r.comment,
        special: r.special,
        idgroup: ids.get(r.groupKey) ?? null,
      })),
    );
    const repeated = await apply(provision, 'merge');
    expect(repeated.errors).to.deep.equal([]);
    expect(repeated.createdGroups).to.be.empty;
    expect(repeated.createdRules).to.be.empty;
    expect(repeated.effectivePolicy).to.deep.equal(result.effectivePolicy);
    expect(await stored()).to.deep.equal(after);
  });

  it('does not attach a new rule to a namesake in a different policy', async () => {
    const existing = await group('Public');
    await insert(1, existing.id, 'IPv4');
    const provision = {
      ruleGroups: [{ key: 'public', name: 'Public' }],
      rules: [{ chain: 'forward', ipVersion: 6, groupKey: 'public', comment: 'IPv6' }],
    };
    const merged = await apply(provision, 'merge');
    expect(merged.errors).to.be.empty;
    expect(merged.createdGroups).to.have.length(1);
    expect((await stored()).map((row) => row.idgroup)).to.deep.equal([
      existing.id,
      merged.createdGroups[0].targetGroupId,
    ]);
    expect((await apply(provision, 'merge')).createdGroups).to.be.empty;
  });

  it('resolves new and existing final rule groups, preserving the destination during merge', async () => {
    const provision = {
      ruleGroups: [{ key: 'end', name: 'Final' }],
      catchAllRules: [{ chain: 'input', ipVersion: 4, action: 'deny', groupKey: 'end' }],
    };
    const result = await apply(provision, 'replace_defaults');
    expect(result.errors).to.deep.equal([]);
    const [row] = await stored();
    expect(row.idgroup).to.equal(result.createdGroups[0].targetGroupId);
    expect(result.effectivePolicy.rules[0]).to.include({
      targetRuleId: row.id,
      groupKey: 'end',
      ruleOrder: 1,
    });
    const ungrouped = { catchAllRules: [{ chain: 'input', ipVersion: 4, action: 'deny' }] };
    expect((await apply(ungrouped, 'merge')).effectivePolicy.rules[0].groupKey).to.be.a('string');
    expect(await stored()).to.deep.equal([row]);
    await apply(ungrouped, 'replace_defaults');
    expect((await stored())[0].idgroup).to.equal(null);
  });

  it('does not duplicate a group whose final action is skipped on merge', async () => {
    const provision = {
      ruleGroups: [{ key: 'main', name: 'Main' }],
      rules: [{ chain: 'forward', groupKey: 'main' }],
      catchAllRules: [{ chain: 'input', ipVersion: 4, action: 'deny', groupKey: 'main' }],
    };
    expect((await apply(provision, 'merge')).createdGroups).to.have.length(1);
    const repeated = await apply(provision, 'merge');
    expect(repeated.errors).to.be.empty;
    expect(repeated.createdGroups).to.be.empty;
    expect(repeated.createdRules).to.be.empty;
  });

  it('rolls back a newly inserted group if a rule cannot be provisioned', async () => {
    const result = await apply(
      {
        ruleGroups: [{ key: 'pending', name: 'Pending' }],
        rules: [
          { chain: 'forward', groupKey: 'pending', source: [{ kind: 'std', id: 2147483647 }] },
        ],
      },
      'merge',
    );
    expect(result.applied).to.be.false;
    expect(result.errors).not.to.be.empty;
    expect(result.application.state).to.equal('rolled_back');
    expect(
      await manager().getRepository(PolicyGroup).countBy({ firewallId: firewall.id }),
    ).to.equal(0);
  });

  it('refuses dangling or ambiguous associations without creating any groups', async () => {
    for (const rules of [
      [{ chain: 'input', groupKey: 'unknown' }],
      [
        { chain: 'input', ruleOrder: 2 },
        { chain: 'input', ruleOrder: 2 },
      ],
    ]) {
      const result = await apply({ ruleGroups: [{ key: 'ok', name: 'Valid' }], rules }, 'merge');
      expect(result.applied).to.be.false;
      expect(result.errors).not.to.be.empty;
    }
    expect(await stored()).to.be.empty;
    expect(
      await manager().getRepository(PolicyGroup).countBy({ firewallId: firewall.id }),
    ).to.equal(0);
  });

  it('reports foreign groups and invalid positions and warns when the catch-all must move', async () => {
    const other = await makeReplicationSide(cloud.id, 'firewall', 'other');
    const foreign = await group('Foreign', other.id);
    await PolicyRule.insertDefaultPolicy(firewall.id, null, 0);
    await insert(3, foreign.id, 'Bad group');
    await insert(3, null, 'Bad position');
    const snapshot = await snapshots.buildSourceSnapshot(target(), cloud.id);
    expect(snapshot.errors.map((error) => error.code)).to.include.members([
      'unresolved_rule_group',
      'invalid_rule_order',
    ]);
    expect(snapshot.warnings.map((issue) => issue.code)).to.include('nonfinal_catch_all');
    expect(JSON.stringify(snapshot.model)).not.to.include('Foreign');
  });
});
