import {
  DEFAULT_INPUT_RULE_COMMENTS,
  PolicyRule,
  SpecialPolicyRules,
  SpecialRuleToFireWallOptMask,
} from '../policy/PolicyRule';
import { getProfilePolicyTypeId, MAX_RULE_ORDER } from './replication-profile-policy-layout';
import { pickProfileFields } from './replication-profile.constants';
import type {
  EffectivePolicyRule,
  PolicyReplicationApplicationMode,
  PolicyReplicationCatchAllSettings,
  PolicyReplicationProvision,
  PolicyReplicationResult,
} from './policy-replication.types';
import {
  getProfileCatchAllAction,
  getProfileCatchAllPolicyTypeId,
  profileCatchAllLabel,
  type ProfileCatchAllRule,
} from './replication-profile-catch-all';
import {
  captureProfileRuleMarkScripts,
  PROFILE_RULE_MARK_SCRIPT_FIELDS,
  type ProfileRuleMarkScriptRow,
} from './replication-profile-rule-mark-scripts';
import { planRuleGroups } from './replication-profile-rule-groups';
import { dbQuery, sqlPlaceholders } from './replication-sql.helpers';

export interface DestinationRule extends ProfileRuleMarkScriptRow {
  id: number;
  type: number;
  rule_order: number;
  idgroup: number | null;
  special: SpecialPolicyRules | 0;
  action: number;
  active: number;
  options: number;
  comment: string | null;
  mark: number | null;
  fw_apply_to: number | null;
}

export interface ProvisionCatchAllPlan {
  rule: ProfileCatchAllRule;
  policyTypeId: number;
  existing?: DestinationRule;
  effective?: EffectivePolicyRule;
}

export type ProvisionPolicyPlan = Awaited<ReturnType<typeof planProvisionPolicy>>;

/** Compare against the same proposed settings in both modes, even when merge keeps the original. */
function planCatchAll(entry: ProvisionCatchAllPlan) {
  const { rule, existing } = entry;
  const inherited = existing ? captureProfileRuleMarkScripts(existing) : {};
  const previous: PolicyReplicationCatchAllSettings | null = existing
    ? {
        action: getProfileCatchAllAction(existing.action) ?? Number(existing.action),
        active: !!existing.active,
        options: Number(existing.options),
        comment: existing.comment,
        ...inherited,
      }
    : null;
  // A new catch-all rule starts as PolicyRule.checkCatchAllRules() creates one.
  const base = previous ?? { active: true, options: 0, comment: 'Catch-all rule.' };
  // Omitted fields keep their values. Null marks and empty or null scripts clear them.
  const markScripts = {
    ...inherited,
    ...pickProfileFields(rule, PROFILE_RULE_MARK_SCRIPT_FIELDS),
  };
  const next: PolicyReplicationCatchAllSettings = {
    action: rule.action,
    active: rule.active ?? base.active,
    options: rule.options ?? base.options,
    comment: rule.comment ?? base.comment,
    ...Object.fromEntries(Object.entries(markScripts).filter(([, value]) => value)),
  };
  return { ...entry, previous, next };
}

/**
 * During dry runs only, mirror PolicyRule.checkFirewallOptionRules. A generated rule is
 * checked once per firewall, and each new one shifts its own policy down by one.
 */
async function previewOptionRules(
  rows: DestinationRule[],
  types: Set<number>,
  firewallId: number,
  options: number,
) {
  const present = await dbQuery<{ special: number }>(
    'SELECT DISTINCT special FROM policy_r WHERE firewall = ? AND special <> 0',
    [firewallId],
  );
  const existing = new Set(present.map((row) => row.special));
  const projected: DestinationRule[] = [];
  for (const [special, mask] of SpecialRuleToFireWallOptMask) {
    if (!(options & mask) || existing.has(special)) continue;
    for (const row of PolicyRule.specialRuleRows(firewallId, special)) {
      if (!types.has(row.type)) continue;
      projected.push({
        ...row,
        mark: null,
        mark_code: null,
        mark_name: null,
        mark_comment: null,
        fw_apply_to: null,
        run_after: null,
      });
    }
  }

  // Each insertion is at the head. Count the resulting shifts once per policy.
  const shifts = new Map<number, number>();
  projected.reverse();
  for (const row of projected) {
    row.rule_order = (shifts.get(row.type) ?? 0) + 1;
    shifts.set(row.type, row.rule_order);
  }
  for (const row of rows) {
    const mask = row.special && SpecialRuleToFireWallOptMask.get(row.special);
    if (mask && !(options & mask)) continue;
    const shift = shifts.get(row.type);
    if (shift && row.rule_order >= 1) row.rule_order += shift;
    projected.push(row);
  }
  return projected;
}

/** One read of the affected policies supplies cleanup, duplicate detection and final positions. */
export async function planProvisionPolicy(
  provision: PolicyReplicationProvision,
  firewallId: number,
  mode: PolicyReplicationApplicationMode,
  result: PolicyReplicationResult,
  previewOptions?: number,
) {
  const regularTypes = new Set(provision.rules.map(getProfilePolicyTypeId));
  const requestedFinals = provision.catchAllRules.map((rule) => ({
    rule,
    policyTypeId: getProfileCatchAllPolicyTypeId(rule),
  }));
  const types = new Set([...regularTypes, ...requestedFinals.map((entry) => entry.policyTypeId)]);
  let rows = types.size
    ? await dbQuery<DestinationRule>(
        `SELECT R.*, M.code AS mark_code, M.name AS mark_name, M.comment AS mark_comment
     FROM policy_r R LEFT JOIN mark M ON M.id = R.mark
     WHERE R.firewall = ? AND R.type IN (${sqlPlaceholders(types.size)})
     ORDER BY R.type, R.rule_order, R.id`,
        [firewallId, ...types],
      )
    : [];
  if (types.size && previewOptions !== undefined) {
    rows = await previewOptionRules(rows, types, firewallId, previewOptions);
  }
  const groups = await planRuleGroups(provision, firewallId, result);
  const defaults: number[] = [];
  const retained: DestinationRule[] = [];
  const finals = new Map<number, DestinationRule>();
  const last = new Map<number, number>();
  const updates: { id: number; ruleOrder: number }[] = [];
  const rules: EffectivePolicyRule[] = [];
  if (types.size || provision.ruleGroups?.length)
    result.effectivePolicy = { ruleGroups: groups.ruleGroups, rules };

  function describe(row: DestinationRule): EffectivePolicyRule {
    const ruleOrder = append(row.type, row.rule_order);
    if (row.rule_order !== ruleOrder) updates.push({ id: row.id, ruleOrder });
    const groupKey = groups.keys.get(row.idgroup);
    return {
      policyTypeId: row.type,
      ruleOrder,
      targetRuleId: row.id,
      ...(groupKey ? { groupKey } : {}),
      special: row.special,
      active: !!row.active,
      comment: row.comment,
    };
  }
  for (const row of rows) {
    if (row.idgroup != null && !groups.keys.has(row.idgroup)) {
      result.errors.push(`Destination rule ${row.id} has an unresolved policy group.`);
    }
    if (row.special === SpecialPolicyRules.CATCHALL) {
      const other = finals.get(row.type);
      if (other) {
        const requested = requestedFinals.find((entry) => entry.policyTypeId === row.type)?.rule;
        const label = requested ? profileCatchAllLabel(requested) : `policy type ${row.type}`;
        result.errors.push(
          `Catch-all rule of ${label}: the destination has multiple catch-all rules (IDs ${other.id}, ${row.id}).`,
        );
      }
      finals.set(row.type, row);
      continue;
    }
    if (
      mode !== 'merge' &&
      regularTypes.has(row.type) &&
      !row.special &&
      row.idgroup == null &&
      DEFAULT_INPUT_RULE_COMMENTS.includes(row.comment)
    ) {
      defaults.push(row.id);
      continue;
    }
    if (!row.special) retained.push(row);
    // Keep valid positions. Resolve old ties in the same order used by PolicyRule.getPolicyData.
    rules.push(describe(row));
  }

  const catchAlls = requestedFinals.map((entry) =>
    planCatchAll({ ...entry, existing: finals.get(entry.policyTypeId) }),
  );

  function append(type: number, position: number): number {
    const order = Math.max(position, (last.get(type) ?? 0) + 1);
    if (order > MAX_RULE_ORDER)
      result.errors.push(`Policy type ${type} has no free rule position.`);
    last.set(type, order);
    return order;
  }

  /** Run after skipping duplicates. Even legacy templates keep the destination final rule last. */
  function finish() {
    const finalRules = new Map<number, EffectivePolicyRule>();
    for (const [type, row] of finals) {
      finalRules.set(type, describe(row));
    }
    if (mode !== 'merge') {
      for (const entry of catchAlls) {
        const { rule, policyTypeId, next } = entry;
        const current = finalRules.get(policyTypeId);
        entry.effective = {
          policyTypeId,
          special: SpecialPolicyRules.CATCHALL,
          ruleOrder: current?.ruleOrder ?? append(policyTypeId, 1),
          targetRuleId: current?.targetRuleId ?? null,
          active: next.active,
          comment: next.comment,
          ...(rule.groupKey ? { groupKey: rule.groupKey } : {}),
        };
        finalRules.set(policyTypeId, entry.effective);
      }
    }
    rules.push(...finalRules.values());
    rules.sort((a, b) => a.policyTypeId - b.policyTypeId || a.ruleOrder - b.ruleOrder);
    // Present groups in first-use order, just as recapturing the resulting policy would.
    const firstUse = new Map<string, number>();
    for (const { groupKey } of rules) {
      if (groupKey && !firstUse.has(groupKey)) firstUse.set(groupKey, firstUse.size);
    }
    groups.ruleGroups.sort(
      (a, b) => (firstUse.get(a.key) ?? firstUse.size) - (firstUse.get(b.key) ?? firstUse.size),
    );
  }

  return { groups, defaults, retained, updates, rules, catchAlls, append, finish };
}
