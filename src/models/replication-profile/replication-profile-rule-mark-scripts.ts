import type { Mark } from '../ipobj/Mark';
import type { PolicyRule } from '../policy/PolicyRule';
import { profileScriptPortabilityError } from './replication-profile-secret.guard';
import {
  asReplicationProfileNonEmptyString,
  asReplicationProfileRecord,
} from './replication-profile.constants';

const sharedSchema = require('../../middleware/joi_schemas/shared');

/**
 * A FWCloud iptables mark as a template carries it: the columns of the mark table that do not
 * belong to one FWCloud. The code is the packet mark value, so an application resolves the mark
 * of the destination FWCloud with that code, and only creates one when that FWCloud has none.
 */
export type ProfileRuleMark = Pick<Mark, 'code' | 'name'> & { comment?: string | null };

/** The scripts FWCloud runs before and after loading a rule, named as their policy_r columns. */
export const PROFILE_RULE_SCRIPT_FIELDS = ['run_before', 'run_after'] as const;

/**
 * The mark and scripts of a policy rule. An application keeps them verbatim: malformed values are
 * reported by getProfileRuleMarkScriptErrors() before any write, never dropped. A missing field,
 * null and an empty script all mean that the rule has none.
 */
export interface ProfileRuleMarkScripts {
  mark?: ProfileRuleMark | null;
  /** policy_r.run_before: shell code placed before the rule in the firewall script. */
  run_before?: PolicyRule['run_before'] | null;
  /** policy_r.run_after: shell code placed after the rule in the firewall script. */
  run_after?: PolicyRule['run_after'] | null;
}

export const PROFILE_RULE_MARK_SCRIPT_FIELDS = ['mark', ...PROFILE_RULE_SCRIPT_FIELDS] as const;

/** A policy_r row with the mark it references, read from the mark table. */
export interface ProfileRuleMarkScriptRow {
  mark_code: number | null;
  mark_name: string | null;
  mark_comment: string | null;
  run_before: string | null;
  run_after: string | null;
}

export interface ProfileRuleMarkScriptError {
  /** The field at fault, as a path below the rule: `mark`, `mark.code`, `run_before`... */
  field: string;
  /** Starts with that field, so callers can prefix it with the kind of rule. */
  message: string;
}

/** The mark API's own validators (middleware/joi_schemas/ipobj/mark.js), bounded by the INT column. */
const MARK_FIELDS = new Map<string, [{ validate(value: unknown): { error?: unknown } }, string]>([
  [
    'code',
    [sharedSchema.id.max(2147483647).strict().required(), 'an integer from 1 to 2147483647'],
  ],
  ['name', [sharedSchema.name.required(), '1 to 64 printable characters']],
  ['comment', [sharedSchema.comment, 'at most 254 printable characters, tabs or line breaks']],
]);

/**
 * Checks the mark and scripts of a template rule as FWCloud's rule and mark APIs check them:
 * the same validators, and no mark on a NAT rule (routes/policy/rule.js), as the compilers never
 * mark NAT traffic.
 */
export function getProfileRuleMarkScriptErrors(rule: object): ProfileRuleMarkScriptError[] {
  const errors: ProfileRuleMarkScriptError[] = [];
  const values = rule as Record<string, unknown>;
  const { mark } = values;

  if (mark !== undefined && mark !== null) {
    const record = asReplicationProfileRecord(mark);
    if (!record) {
      errors.push({
        field: 'mark',
        message:
          'mark must be null or an object with the code, name and optional comment of a FWCloud mark.',
      });
    } else {
      for (const [field, [schema, expected]] of MARK_FIELDS) {
        if (schema.validate(record[field]).error) {
          errors.push({ field: `mark.${field}`, message: `mark ${field} must be ${expected}.` });
        }
      }
      for (const field of Object.keys(record).filter((key) => !MARK_FIELDS.has(key))) {
        errors.push({
          field: `mark.${field}`,
          message: `mark cannot have ${field}: a template keeps the code, name and comment of a mark.`,
        });
      }
    }

    const chain = asReplicationProfileNonEmptyString(values.chain)?.toLowerCase() ?? 'forward';
    if (chain === 'snat' || chain === 'dnat') {
      errors.push({
        field: 'mark',
        message:
          'mark cannot be set on a NAT rule: FWCloud only marks INPUT, OUTPUT and FORWARD traffic.',
      });
    }
  }

  for (const field of PROFILE_RULE_SCRIPT_FIELDS) {
    const script = values[field];
    if (script == null || script === '') continue;
    if (sharedSchema.script_code.validate(script, sharedSchema.joiValidationOptions).error) {
      errors.push({
        field,
        message: `${field} must be null or a script FWCloud accepts: at most 65535 printable ASCII or Latin-1 characters, tabs and line breaks.`,
      });
    } else if (typeof script === 'string') {
      // The rule API limits characters, but policy_r stores UTF-8 TEXT, measured in bytes.
      const reason =
        Buffer.byteLength(script, 'utf8') > 65535
          ? 'exceeds the native TEXT storage limit of 65535 bytes.'
          : profileScriptPortabilityError(script);
      if (reason) errors.push({ field, message: `${field} ${reason}` });
    }
  }

  return errors;
}

/** The mark and scripts a policy_r row has, leaving out what it has not. */
export function captureProfileRuleMarkScripts(
  row: ProfileRuleMarkScriptRow,
): ProfileRuleMarkScripts {
  const captured: ProfileRuleMarkScripts = {};

  if (row.mark_code !== null) {
    captured.mark = {
      code: Number(row.mark_code),
      name: row.mark_name,
      ...(row.mark_comment ? { comment: row.mark_comment } : {}),
    };
  }
  for (const field of PROFILE_RULE_SCRIPT_FIELDS) {
    if (row[field]) {
      captured[field] = row[field];
    }
  }

  return captured;
}

/**
 * What tells the marks and scripts of two rules apart when merge mode looks for an equivalent
 * rule: the code of the mark, never its FWCloud id, and no script whether missing or empty.
 */
export function profileRuleMarkScriptKey(
  markCode: number | null | undefined,
  rule: Pick<ProfileRuleMarkScripts, 'run_before' | 'run_after'>,
): string {
  return JSON.stringify([markCode ?? null, rule.run_before || null, rule.run_after || null]);
}
