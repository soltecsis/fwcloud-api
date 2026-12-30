import { PolicyTypesMap } from '../policy/PolicyType';
import type { PolicyReplicationProvisionRule, ProfileRuleGroup } from './policy-replication.types';
import { addToList } from './replication-sql.helpers';
import {
  asReplicationProfileNonEmptyString,
  asReplicationProfileRecord,
  getReplicationProfileRuleIpVersion,
  isReplicationProfilePositiveInteger,
} from './replication-profile.constants';

/** Upper bound of policy_r.rule_order (signed INT). */
export const MAX_RULE_ORDER = 2147483647;

export function getProfilePolicyTypeId(
  rule: Pick<PolicyReplicationProvisionRule, 'chain' | 'ipVersion'>,
): number {
  return PolicyTypesMap.get(`IPv${rule.ipVersion}:${rule.chain.toUpperCase()}`);
}

interface LayoutError {
  path: string;
  message: string;
  code: string;
}

/** Parent-first, including empty groups. Unreachable groups have a missing or cyclic parent. */
export function parentFirst(groups: ProfileRuleGroup[]): ProfileRuleGroup[] {
  const ordered: ProfileRuleGroup[] = [];
  const children = new Map<string, ProfileRuleGroup[]>();
  for (const group of groups) {
    if (group.parentKey === undefined) ordered.push(group);
    else addToList(children, group.parentKey, group);
  }
  for (const group of ordered) {
    for (const child of children.get(group.key) ?? []) ordered.push(child);
  }
  return ordered;
}

/** Validate raw editor data and parsed provisions with the same rules, before any writes. */
export function getPolicyLayoutErrors(policy: {
  ruleGroups?: unknown;
  rules?: unknown;
  catchAllRules?: unknown;
}): LayoutError[] {
  const errors: LayoutError[] = [];
  const report = (path: string, message: string, code = 'invalid_rule_group') =>
    errors.push({ path, message, code });
  const groups = Array.isArray(policy.ruleGroups) ? policy.ruleGroups : [];
  if (policy.ruleGroups !== undefined && !Array.isArray(policy.ruleGroups)) {
    report('ruleGroups', 'ruleGroups must be an array.');
  }

  const keys = new Set<string>();
  const fields = ['key', 'name', 'comment', 'groupstyle', 'parentKey'];
  groups.forEach((value, index) => {
    const path = `ruleGroups[${index}]`;
    const group = asReplicationProfileRecord(value);
    if (!group) {
      report(path, 'Rule group entries must be objects.');
      return;
    }
    for (const field of Object.keys(group)) {
      if (!fields.includes(field)) report(`${path}.${field}`, 'Unsupported rule group field.');
    }
    const { key, name, comment, groupstyle } = group;
    if (typeof key !== 'string' || !key.trim() || keys.has(key)) {
      report(`${path}.key`, 'Each rule group needs a unique non-empty string key.');
    } else keys.add(key);
    if (typeof name !== 'string' || !name.trim() || [...name].length > 255) {
      report(`${path}.name`, 'Rule group names must contain 1 to 255 characters.');
    }
    if (comment != null && typeof comment !== 'string') {
      report(`${path}.comment`, 'Rule group comments must be strings or null.');
    }
    if (groupstyle != null && (typeof groupstyle !== 'string' || [...groupstyle].length > 50)) {
      report(
        `${path}.groupstyle`,
        'Rule group styles must be strings of up to 50 characters or null.',
      );
    }
  });

  function checkKey(key: unknown, path: string) {
    if (key !== undefined && (typeof key !== 'string' || !keys.has(key))) {
      report(path, 'Reference must name a rule group in this policy.', 'unresolved_rule_group');
    }
  }
  groups.forEach((group, index) => checkKey(group?.parentKey, `ruleGroups[${index}].parentKey`));
  if (!errors.length && parentFirst(groups).length !== groups.length) {
    report('ruleGroups', 'Rule groups cannot form a parent cycle.');
  }

  // The array is the evaluation sequence. Never silently sort contradictory editor input.
  const positions = new Map<string, number | undefined>();
  for (const field of ['rules', 'catchAllRules'] as const) {
    const entries = policy[field];
    if (!Array.isArray(entries)) continue;
    entries.forEach((value, index) => {
      const rule = asReplicationProfileRecord(value);
      if (!rule) return;
      const path = `${field}[${index}]`;
      checkKey(rule.groupKey, `${path}.groupKey`);
      if (field !== 'rules') return;
      for (const alias of ['idgroup', 'groupId', 'policyGroupId']) {
        if (alias in rule) report(`${path}.${alias}`, 'Use a template-local groupKey.');
      }
      const chain = asReplicationProfileNonEmptyString(rule.chain)?.toLowerCase() ?? 'forward';
      const policyKey = `${getReplicationProfileRuleIpVersion(rule)}:${chain}`;
      const order = rule.ruleOrder;
      const last = positions.get(policyKey);
      const validPosition =
        order === undefined ||
        (isReplicationProfilePositiveInteger(order) && order <= MAX_RULE_ORDER);
      const inconsistentOrder =
        positions.has(policyKey) &&
        (last === undefined ? order !== undefined : typeof order !== 'number' || order <= last);
      if ('rule_order' in rule || !validPosition || inconsistentOrder) {
        report(
          `${path}.ruleOrder`,
          'Use strictly increasing positive integer ruleOrder values for every rule of a chain and IP family, or omit them all.',
          'invalid_rule_order',
        );
      }
      positions.set(policyKey, typeof order === 'number' ? order : undefined);
    });
  }
  return errors;
}
