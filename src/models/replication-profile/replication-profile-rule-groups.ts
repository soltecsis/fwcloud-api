import db from '../../database/database-manager';
import { PolicyGroup } from '../policy/PolicyGroup';
import type {
  DestinationRuleGroup,
  PolicyReplicationProvision,
  PolicyReplicationResult,
  ProfileRuleGroup,
} from './policy-replication.types';
import { getProfilePolicyTypeId, parentFirst } from './replication-profile-policy-layout';
import { addToList, dbQuery } from './replication-sql.helpers';
import { applicationResources } from './profile-application-resources';

export type { DestinationRuleGroup } from './policy-replication.types';

export function loadPolicyGroups(firewallId: number) {
  return db
    .getSource()
    .manager.getRepository(PolicyGroup)
    .find({
      where: { firewallId },
      order: { id: 'ASC' },
    });
}

function portableGroup(
  group: PolicyGroup,
  keys: ReadonlyMap<number, string>,
  missingParent: (group: PolicyGroup) => void,
): ProfileRuleGroup {
  const parentKey = keys.get(group.parentId);
  if (group.parentId != null && !parentKey) missingParent(group);
  return {
    key: keys.get(group.id),
    name: group.name,
    comment: group.comment,
    groupstyle: group.groupstyle,
    ...(parentKey ? { parentKey } : {}),
  };
}

/** Only the local keys cross the template boundary. Empty groups follow the visible groups. */
export function captureRuleGroups(
  groups: PolicyGroup[],
  rules: { idgroup: number | null }[],
  missingParent: (group: PolicyGroup) => void,
) {
  const byId = new Map(groups.map((group) => [group.id, group]));
  const keys = new Map<number, string>();
  function assign(id: number) {
    if (byId.has(id) && !keys.has(id)) keys.set(id, `group-${keys.size + 1}`);
  }
  for (const rule of rules) assign(rule.idgroup);
  for (const group of groups) assign(group.id);

  const ruleGroups = Array.from(keys.keys(), (id) =>
    portableGroup(byId.get(id), keys, missingParent),
  );
  return { ruleGroups, keys };
}

/** A target row can represent at most one template group, even for repeated names. */
async function indexGroupMatches(
  provision: PolicyReplicationProvision,
  firewallId: number,
  existing: PolicyGroup[],
) {
  // A merge keeps the target's final actions. Compare policies by regular members first,
  // so an ignored catch-all cannot make a repeat merge create a second group.
  const policies = new Map<number | string, Set<number>>();
  const finalPolicies = new Map<number | string, Set<number>>();
  function addMember(key: number | string, type: number, special: boolean) {
    const index = special ? finalPolicies : policies;
    if (!index.has(key)) index.set(key, new Set());
    index.get(key).add(type);
  }
  const members = await dbQuery<{ idgroup: number; type: number; special: number }>(
    'SELECT DISTINCT idgroup, type, special FROM policy_r WHERE firewall = ? AND idgroup IS NOT NULL',
    [firewallId],
  );
  for (const { idgroup, type, special } of members) addMember(idgroup, type, !!special);
  for (const field of ['rules', 'catchAllRules'] as const) {
    for (const rule of provision[field]) {
      if (rule.groupKey)
        addMember(rule.groupKey, getProfilePolicyTypeId(rule), field === 'catchAllRules');
    }
  }

  const identity = (
    group: Pick<ProfileRuleGroup, 'name' | 'comment' | 'groupstyle'>,
    parent: number | null,
    key?: string | number,
  ) => {
    const types = policies.get(key) ?? finalPolicies.get(key);
    return JSON.stringify([
      group.name,
      group.comment,
      group.groupstyle,
      parent,
      types ? [...types].sort() : [],
    ]);
  };
  // Pop the lowest destination id first, preferring the same policies over an empty group.
  const candidates = new Map<string, PolicyGroup[]>();
  for (let i = existing.length - 1; i >= 0; i--) {
    const group = existing[i];
    addToList(candidates, identity(group, group.parentId, group.id), group);
  }
  return (group: ProfileRuleGroup, parentId: number | null) =>
    candidates.get(identity(group, parentId, group.key))?.pop() ??
    candidates.get(identity(group, parentId))?.pop();
}

export async function planRuleGroups(
  provision: PolicyReplicationProvision,
  firewallId: number,
  result: PolicyReplicationResult,
) {
  const incoming = provision.ruleGroups ?? [];
  const existing =
    incoming.length || provision.rules.length || provision.catchAllRules.length
      ? await loadPolicyGroups(firewallId)
      : [];
  const takeMatch =
    existing.length && incoming.length
      ? await indexGroupMatches(provision, firewallId, existing)
      : undefined;
  const byKey = new Map<string, DestinationRuleGroup>();
  const keys = new Map<number, string>();
  const create: DestinationRuleGroup[] = [];
  const names = new Set(existing.map((group) => group.name));
  for (const group of parentFirst(incoming)) {
    const parent = byKey.get(group.parentKey);
    // Children of a new parent cannot belong to a pre-existing parent with the same name.
    const match =
      parent && !parent.targetGroupId
        ? undefined
        : takeMatch?.(group, parent?.targetGroupId ?? null);
    const planned = {
      ...group,
      comment: group.comment ?? null,
      groupstyle: group.groupstyle ?? null,
      targetGroupId: match?.id ?? null,
    };
    byKey.set(group.key, planned);
    if (match) {
      keys.set(match.id, group.key);
    } else {
      if (names.has(group.name)) {
        result.conflicts.push({
          type: 'duplicated_group',
          message: `Policy group "${group.name}" already exists with a different definition or identity. The template group is kept separate.`,
        });
      }
      create.push(planned);
    }
  }

  // Existing, unrelated groups also need unambiguous keys in the effective preview.
  let index = 0;
  for (const group of existing) {
    if (keys.has(group.id)) continue;
    let key: string;
    do key = `existing-${++index}`;
    while (byKey.has(key));
    keys.set(group.id, key);
  }
  const missingParent = (group: PolicyGroup) =>
    result.errors.push(`Destination policy group ${group.id} has an unresolved parent.`);
  const ruleGroups: DestinationRuleGroup[] = existing.map((group) => ({
    ...portableGroup(group, keys, missingParent),
    targetGroupId: group.id,
  }));
  ruleGroups.push(...create);
  if (parentFirst(ruleGroups).length !== ruleGroups.length) {
    result.errors.push('Destination policy groups contain a parent cycle.');
  }
  const targetId = (key?: string) => (key ? byKey.get(key).targetGroupId : null);
  return { byKey, keys, create, ruleGroups, targetId };
}

export async function provisionRuleGroups(
  firewallId: number,
  plan: Awaited<ReturnType<typeof planRuleGroups>>,
  result: PolicyReplicationResult,
  dryRun: boolean,
) {
  for (const group of plan.create) {
    if (!dryRun) {
      try {
        const inserted = await db
          .getSource()
          .manager.getRepository(PolicyGroup)
          .insert({
            firewallId,
            parentId: plan.targetId(group.parentKey),
            name: group.name,
            comment: group.comment ?? null,
            groupstyle: group.groupstyle ?? null,
          });
        group.targetGroupId = inserted.identifiers[0].id;
        if (!group.targetGroupId) throw new Error('Missing policy group id.');
      } catch {
        result.errors.push(`Policy group "${group.name}" could not be saved.`);
        return;
      }
    }
    result.createdGroups.push({ sourceGroupId: 0, ...group });
  }
  for (const [role, group] of plan.byKey) {
    if (group.targetGroupId == null) continue;
    if (!dryRun) applicationResources.getStore()?.record('policy_g', group.targetGroupId, 'reused');
    result.resolvedReferences.push({
      kind: 'policy_group',
      role,
      sourceId: 0,
      targetId: group.targetGroupId,
    });
  }
}
