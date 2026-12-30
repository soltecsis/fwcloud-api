/*
    Copyright 2026 SOLTECSIS SOLUCIONES TECNOLOGICAS, SLU
    https://soltecsis.com
    info@soltecsis.com


    This file is part of FWCloud (https://fwcloud.net).

    FWCloud is free software: you can redistribute it and/or modify
    it under the terms of the GNU Affero General Public License as published by
    the Free Software Foundation, either version 3 of the License, or
    (at your option) any later version.

    FWCloud is distributed in the hope that it will be useful,
    but WITHOUT ANY WARRANTY; without even the implied warranty of
    MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
    GNU General Public License for more details.

    You should have received a copy of the GNU General Public License
    along with FWCloud.  If not, see <https://www.gnu.org/licenses/>.
*/

import { policyRuleDateKey } from '../policy/policy-rule-validity';
import {
  getProfilePolicyCopies,
  parseProvision,
  type PolicyReplicationProvision,
  type PolicyReplicationProvisionRule,
  type ProfileProvisioningSource,
} from './policy-replication.types';
import { profileCatchAllLabel, type ProfileCatchAllRule } from './replication-profile-catch-all';
import {
  PROFILE_RULE_SCRIPT_FIELDS,
  type ProfileRuleMark,
} from './replication-profile-rule-mark-scripts';
import { normalizeRuleNegation } from './replication-profile-rule-negation';
import { asReplicationProfileRecord } from './replication-profile.constants';

/** Error code of a model whose copies of the policy describe different policies. */
export const REPLICATION_PROFILE_POLICY_MISMATCH = 'REPLICATION_PROFILE_POLICY_MISMATCH';

export interface ProfilePolicyCopyDifference {
  /** Model field of the copy that differs, such as `policyStructure`. */
  field: string;
  /** Model field of the canonical copy it was compared with (see getProfileProvisioningSource()). */
  canonicalField: string;
  /**
   * Where the copies differ as an application reads them, such as `rules[2].action`: interfaces
   * by role and catch-all rules by policy. It names a place, never a value.
   */
  path: string;
}

/** Keep raw values for validation alongside the policy an application would use. */
export interface ParsedProfilePolicyCopy extends ProfileProvisioningSource {
  provision: PolicyReplicationProvision;
}

export function parseProfilePolicyCopy(copy: ProfileProvisioningSource): ParsedProfilePolicyCopy {
  return { ...copy, provision: parseProvision(copy.value) };
}

/**
 * Where each copy of the policy differs from the canonical one, at most `limit` places per copy.
 * Both are read the way an application reads them, so two spellings of the same policy are equal,
 * while anything that changes what is applied differs: the number and order of rules, actions,
 * interfaces, objects, services, negations, states, options (LOG, STATELESS), validity periods,
 * cluster nodes, marks, scripts, comments, catch-all rules, routing and system services.
 *
 * Meant for a model whose copies passed validation: the reader skips entries it cannot apply and
 * falls back to defaults for invalid values, and validation is what rejects those first.
 */
export function getProfilePolicyCopyDifferences(
  model: unknown,
  limit?: number,
): ProfilePolicyCopyDifference[] {
  const copies = getProfilePolicyCopies(model);
  return copies.length < 2
    ? []
    : compareProfilePolicyCopies(copies.map(parseProfilePolicyCopy), limit);
}

/** Validation has already parsed each copy to check its interface address references. */
export function compareProfilePolicyCopies(
  [canonical, ...copies]: ParsedProfilePolicyCopy[],
  limit = 10,
): ProfilePolicyCopyDifference[] {
  if (!copies.length || limit <= 0) return [];

  const expected = comparablePolicy(canonical.provision);
  return copies.flatMap((copy) => {
    const paths: string[] = [];
    collectDifferences(expected, comparablePolicy(copy.provision), '', paths, limit);
    return paths.map((path) => ({ field: copy.field, canonicalField: canonical.field, path }));
  });
}

/** A copy of the policy as applied, in JSON form, keyed where the order has no meaning. */
function comparablePolicy(policy: PolicyReplicationProvision): unknown {
  return JSON.parse(
    JSON.stringify({
      // An application creates interfaces by role, while rules and addresses keep their order.
      interfaces: keyedBy(policy.interfaces, (iface) => iface.role),
      ruleGroups: policy.ruleGroups ?? [],
      rules: policy.rules.map(comparableRule),
      // A policy has one catch-all rule, whatever the order they are listed in.
      catchAllRules: keyedBy(
        policy.catchAllRules.map(comparableCatchAllRule),
        profileCatchAllLabel,
      ),
      routing: policy.routing,
      system: policy.system,
    }),
  );
}

/**
 * A rule with its settings as FWCloud stores them (see insertProvisionRule()), so an omitted
 * setting equals its explicit default and every other value counts. The comment is compared as
 * written: an omitted one is stored as a default text, an empty one as empty.
 */
function comparableRule(rule: PolicyReplicationProvisionRule): Record<string, unknown> {
  return {
    ...rule,
    active: rule.active !== false,
    options: rule.options ?? 0,
    negate: normalizedOr(normalizeRuleNegation, rule.negate),
    time_start: normalizedOr(policyRuleDateKey, rule.time_start),
    time_end: normalizedOr(policyRuleDateKey, rule.time_end),
    // An omitted, null or empty mark or script is the same: the rule has none.
    mark: comparableMark(rule.mark),
    run_before: rule.run_before || null,
    run_after: rule.run_after || null,
  };
}

/**
 * Omitted settings of a catch-all rule keep the destination's own, so only a null and an empty
 * script, which both remove it, are the same.
 */
function comparableCatchAllRule(rule: ProfileCatchAllRule): ProfileCatchAllRule {
  const comparable = { ...rule };
  for (const field of PROFILE_RULE_SCRIPT_FIELDS) {
    if (rule[field] !== undefined) comparable[field] = rule[field] || null;
  }
  if (rule.mark !== undefined) comparable.mark = comparableMark(rule.mark);
  return comparable;
}

/** A mark is found by its code, and created without a comment when its comment is empty. */
function comparableMark(mark: ProfileRuleMark | null | undefined): ProfileRuleMark | null {
  return asReplicationProfileRecord(mark)
    ? { ...mark, comment: mark.comment || null }
    : mark || null;
}

/** Validation rejects what the normalizers do not accept; compared as written otherwise. */
function normalizedOr(normalize: (value: unknown) => unknown, value: unknown): unknown {
  try {
    return normalize(value);
  } catch {
    return { unnormalized: value };
  }
}

function keyedBy<T>(items: T[], keyOf: (item: T) => string): Record<string, T> {
  // No prototype, so a key such as __proto__ is an entry like any other.
  const keyed: Record<string, T> = Object.create(null);
  for (const item of items) {
    const base = keyOf(item);
    let key = base;
    // Validation rejects repeated keys; still compare every entry.
    for (let index = 2; key in keyed; index++) {
      key = `${base} #${index}`;
    }
    keyed[key] = item;
  }
  return keyed;
}

function collectDifferences(
  expected: unknown,
  actual: unknown,
  path: string,
  differences: string[],
  limit: number,
): void {
  if (Object.is(expected, actual)) return;

  if (Array.isArray(expected) && Array.isArray(actual)) {
    if (expected.length !== actual.length) {
      differences.push(path);
      return;
    }
    for (let index = 0; index < expected.length; index++) {
      if (differences.length >= limit) break;
      collectDifferences(expected[index], actual[index], `${path}[${index}]`, differences, limit);
    }
    return;
  }

  const expectedRecord = asReplicationProfileRecord(expected);
  const actualRecord = asReplicationProfileRecord(actual);
  if (expectedRecord && actualRecord) {
    const keys = new Set([...Object.keys(expectedRecord), ...Object.keys(actualRecord)]);
    for (const key of [...keys].sort()) {
      if (differences.length >= limit) break;
      const child = childPath(path, key);
      if (!hasOwn(expectedRecord, key) || !hasOwn(actualRecord, key)) {
        if (differences.length < limit) differences.push(child);
      } else {
        collectDifferences(expectedRecord[key], actualRecord[key], child, differences, limit);
      }
    }
    return;
  }

  differences.push(path);
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function childPath(path: string, key: string): string {
  if (/^[A-Za-z_$][\w$]*$/.test(key)) {
    return path ? `${path}.${key}` : key;
  }
  return `${path}[${JSON.stringify(key)}]`;
}
