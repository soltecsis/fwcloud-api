import { strict as assert } from 'node:assert';
import { getPolicyLayoutErrors } from '../../../../src/models/replication-profile/replication-profile-policy-layout';
import { getProfileProvisioning } from '../../../../src/models/replication-profile/policy-replication.types';
import { getProfilePolicyCopyDifferences } from '../../../../src/models/replication-profile/replication-profile-policy-copies';
import { validateReplicationProfilePayload } from '../../../../src/models/replication-profile/replication-profile-validation.service';

describe('Replication profile rule groups and policy positions', () => {
  const group = { key: 'web', name: 'Web', groupstyle: 'green', comment: 'Public' };
  const provision = {
    ruleGroups: [group, { key: 'empty', name: 'Empty', parentKey: group.key }],
    rules: [
      { chain: 'forward', ruleOrder: 1 },
      { chain: 'input', ruleOrder: 1 },
      { chain: 'forward', ipVersion: 6, ruleOrder: 1 },
      { chain: 'forward', ruleOrder: 3, groupKey: group.key },
      { chain: 'snat', ruleOrder: 1 },
    ],
  };

  it('keeps explicit order per policy, local keys and empty groups through JSON', () => {
    const parsed = getProfileProvisioning(JSON.parse(JSON.stringify({ provision })));
    assert.deepEqual(getPolicyLayoutErrors(parsed), []);
    assert.deepEqual(parsed.ruleGroups, provision.ruleGroups);
    assert.deepEqual(
      parsed.rules.map(({ groupKey, ruleOrder }) => [groupKey, ruleOrder]),
      provision.rules.map(({ groupKey, ruleOrder }) => [groupKey, ruleOrder]),
    );
    assert.deepEqual(getProfileProvisioning({ provision: { ruleGroups: [group] } }).ruleGroups, [
      group,
    ]);
    assert.deepEqual(getPolicyLayoutErrors({ rules: [{}, {}] }), []);
  });

  it('rejects invalid positions and mixed ordering conventions within a policy', () => {
    for (const order of [0, -1, 1.5, '2', 2147483648, null, undefined, 1, 2]) {
      const [issue] = getPolicyLayoutErrors({ rules: [{ ruleOrder: 2 }, { ruleOrder: order }] });
      assert.equal(issue.code, 'invalid_rule_order');
      assert.equal(issue.path, 'rules[1].ruleOrder');
    }
    assert.equal(getPolicyLayoutErrors({ rules: [{}, { ruleOrder: 3 }] }).length, 1);
  });

  it('rejects missing parents and associations, cycles, raw ids and duplicate keys in any copy', () => {
    for (const invalid of [
      { ruleGroups: 'invalid' },
      { ruleGroups: [null] },
      { ruleGroups: [group, group] },
      { ruleGroups: [{ ...group, id: 45 }] },
      { ruleGroups: [{ ...group, groupstyle: 'a'.repeat(51) }] },
      { ruleGroups: [{ ...group, parentKey: 'missing' }] },
      { ruleGroups: [{ ...group, parentKey: 'empty' }, provision.ruleGroups[1]] },
      { rules: [{ chain: 'input', groupKey: 'missing' }] },
      { rules: [{ chain: 'input', idgroup: 12 }] },
      { catchAllRules: [{ chain: 'input', ipVersion: 4, action: 'deny', groupKey: 'missing' }] },
    ]) {
      const errors = validateReplicationProfilePayload({
        targetKind: 'firewall',
        model: { provision, policy_structure: invalid },
      });
      assert.ok(
        errors.some(
          (issue) =>
            issue.code.includes('rule_group') && issue.path.startsWith('model.policy_structure.'),
        ),
        JSON.stringify(errors),
      );
    }
  });

  it('compares group definitions, membership and positions across policy copies', () => {
    for (const [field, path] of [
      ['groupKey', 'rules[3].groupKey'],
      ['ruleOrder', 'rules[3].ruleOrder'],
      ['groupstyle', 'ruleGroups[0].groupstyle'],
    ]) {
      const copy = JSON.parse(JSON.stringify(provision));
      if (field === 'groupstyle') copy.ruleGroups[0].groupstyle = 'blue';
      else copy.rules[3][field] = field === 'groupKey' ? 'empty' : 9;
      assert.deepEqual(
        getProfilePolicyCopyDifferences({ provision, templateStructure: copy }).map(
          (diff) => diff.path,
        ),
        [path],
      );
    }
  });
});
