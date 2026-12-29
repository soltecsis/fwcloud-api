import {
  isReplicationProfileStringValue,
  REPLICATION_PROFILE_TARGET_KINDS,
  type ReplicationProfileVersionSlot,
} from './replication-profile.constants';
import type { ReplicationProfileTargetKind } from './replication-profile.constants';
import type { StoredReplicationProfileTemplate } from './replication-profile-template';

export {
  REPLICATION_PROFILE_INTERFACE_ROLE_FIELDS,
  REPLICATION_PROFILE_INTERFACE_ROLES,
  REPLICATION_PROFILE_RULE_ACTIONS,
  REPLICATION_PROFILE_RULE_PROTOCOLS,
  REPLICATION_PROFILE_TARGET_KINDS,
  asReplicationProfileNonEmptyString,
  asReplicationProfileRecord,
  isBuiltinReplicationProfile,
  isReplicationProfilePort,
  isReplicationProfileStringValue,
} from './replication-profile.constants';
export type { ReplicationProfileTargetKind } from './replication-profile.constants';

export function isReplicationProfileTargetKind(
  value: string,
): value is ReplicationProfileTargetKind {
  return isReplicationProfileStringValue(value, REPLICATION_PROFILE_TARGET_KINDS);
}

/**
 * One version of a replication profile template. Templates are JSON files,
 * read and written through replication-profile-template.ts: no database table
 * lists them.
 */
export interface ReplicationProfile {
  /** Id of the template, shared by both of its versions. */
  id: number;
  code: string;
  /** Internal revision, never reused within the template: a preview confirms only its version. */
  version: number;
  /** Public version. */
  versionSlot: ReplicationProfileVersionSlot;
  name: string;
  description: string | null;
  category: string | null;
  targetKind: ReplicationProfileTargetKind;
  /**
   * User that owns this custom template, who can use it from every FWCloud
   * they have access to. Null for a built-in template, shared by every user.
   */
  userId: number | null;
  /** Template file, as messages name it. */
  path: string;
  createdAt: string;
  updatedAt: string;
}

/** One version of a stored template; null when the template has no such version. */
export function replicationProfileFromTemplate(
  template: StoredReplicationProfileTemplate,
  slot: 'latest',
): ReplicationProfile;
export function replicationProfileFromTemplate(
  template: StoredReplicationProfileTemplate,
  slot: ReplicationProfileVersionSlot,
): ReplicationProfile | null;
export function replicationProfileFromTemplate(
  template: StoredReplicationProfileTemplate,
  slot: ReplicationProfileVersionSlot,
): ReplicationProfile | null {
  const { document } = template;
  const version = document.versions[slot];
  if (!version) return null;

  return {
    id: document.templateId,
    code: document.code,
    version: version.revision,
    versionSlot: slot,
    name: version.name,
    description: version.description,
    category: version.category,
    targetKind: version.targetKind,
    userId: template.userId,
    path: template.path,
    createdAt: document.createdAt,
    updatedAt: version.updatedAt,
  };
}
