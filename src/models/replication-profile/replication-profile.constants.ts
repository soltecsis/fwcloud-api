export const REPLICATION_PROFILE_TARGET_KINDS = ['firewall', 'cluster'] as const;
export type ReplicationProfileTargetKind = (typeof REPLICATION_PROFILE_TARGET_KINDS)[number];

/** Retained versions of a template: the current one and the one it replaced. */
export const REPLICATION_PROFILE_VERSION_SLOTS = ['latest', 'previous'] as const;
export type ReplicationProfileVersionSlot = (typeof REPLICATION_PROFILE_VERSION_SLOTS)[number];

/** Ids of templates and database rows are positive, safely representable integers. */
export function isReplicationProfilePositiveInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

/** Custom profile owners must be positive, safely representable integer IDs. */
export function isReplicationProfileOwnerId(userId: number | null | undefined): userId is number {
  return isReplicationProfilePositiveInteger(userId);
}

/** Codes are used verbatim as URL path segments (`/profiles/:code/:profileVersion`). */
export const REPLICATION_PROFILE_CODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
export const REPLICATION_PROFILE_CODE_MESSAGE =
  'code must start with a letter or digit and use only letters, digits, "_" or "-"';

export const REPLICATION_PROFILE_CATALOG_ORIGINS = [
  'built-in',
  'builtin',
  'custom',
  'all',
] as const;
export type ReplicationProfileCatalogOrigin = (typeof REPLICATION_PROFILE_CATALOG_ORIGINS)[number];

/** Origin reported for a template; `builtin` is only accepted as a catalog filter. */
export type ReplicationProfileOrigin = 'built-in' | 'custom';

/** Built-in templates have no owner. */
export function isBuiltinReplicationProfile(profile: { userId: number | null }): boolean {
  return profile.userId === null;
}

export function getReplicationProfileOrigin(profile: {
  userId: number | null;
}): ReplicationProfileOrigin {
  return isBuiltinReplicationProfile(profile) ? 'built-in' : 'custom';
}

/** Interface roles supported by the MVP custom-profile DTO contract. */
export const REPLICATION_PROFILE_INTERFACE_ROLES = ['wan', 'lan', 'dmz', 'sync'] as const;

/** Policy rule actions supported by the MVP custom-profile contract. */
export const REPLICATION_PROFILE_RULE_ACTIONS = ['accept', 'deny'] as const;

export const REPLICATION_PROFILE_RULE_PROTOCOLS = ['tcp', 'udp'] as const;
export type ReplicationProfileRuleProtocol = (typeof REPLICATION_PROFILE_RULE_PROTOCOLS)[number];

/** Netfilter chains the profile vocabulary can express. */
export const REPLICATION_PROFILE_RULE_CHAINS = [
  'input',
  'output',
  'forward',
  'snat',
  'dnat',
] as const;
export type ReplicationProfileRuleChain = (typeof REPLICATION_PROFILE_RULE_CHAINS)[number];

export const REPLICATION_PROFILE_IP_VERSIONS = [4, 6] as const;
export type ReplicationProfileIpVersion = (typeof REPLICATION_PROFILE_IP_VERSIONS)[number];

/** Value kinds a profile parameter can hold. */
export const REPLICATION_PROFILE_PARAMETER_TYPES = [
  'address',
  'network',
  'range',
  'host',
  'port',
  'service',
  'text',
] as const;
export type ReplicationProfileParameterType = (typeof REPLICATION_PROFILE_PARAMETER_TYPES)[number];

/** Object kinds a rule side can reference. */
export const REPLICATION_PROFILE_OBJECT_KINDS = ['address', 'network', 'range', 'host'] as const;
export type ReplicationProfileObjectKind = (typeof REPLICATION_PROFILE_OBJECT_KINDS)[number];

/**
 * References to FWCloud's predefined (standard) objects. They exist with the
 * same fixed id in every installation (`ipobj` / `ipobj_g` rows with a NULL
 * fwcloud), so a profile can point at them portably instead of creating copies.
 */
export const REPLICATION_PROFILE_STANDARD_OBJECT_KIND = 'std';
export const REPLICATION_PROFILE_STANDARD_GROUP_KIND = 'stdGroup';

/**
 * Use of a FWCloud object created outside the template, `{ kind: 'external', referenceId }`. The
 * object itself is declared once in `model.objectReferences` (see
 * replication-profile-object-reference.ts), however many rules use it.
 */
export const REPLICATION_PROFILE_EXTERNAL_OBJECT_KIND = 'external';

export interface ReplicationProfileExternalObjectUsage {
  kind: typeof REPLICATION_PROFILE_EXTERNAL_OBJECT_KIND;
  referenceId: string;
}

export function isReplicationProfileExternalObjectUsage(
  value: unknown,
): value is ReplicationProfileExternalObjectUsage {
  const record = asReplicationProfileRecord(value);

  return (
    record?.kind === REPLICATION_PROFILE_EXTERNAL_OBJECT_KIND &&
    asReplicationProfileNonEmptyString(record.referenceId) !== null
  );
}

/** ipobj.type ids the profile vocabulary creates or references. */
export const REPLICATION_PROFILE_IPOBJ_TYPE_IP = 1;
export const REPLICATION_PROFILE_IPOBJ_TYPE_TCP = 2;
export const REPLICATION_PROFILE_IPOBJ_TYPE_ICMP = 3;
export const REPLICATION_PROFILE_IPOBJ_TYPE_UDP = 4;
export const REPLICATION_PROFILE_IPOBJ_TYPE_ADDRESS = 5;
export const REPLICATION_PROFILE_IPOBJ_TYPE_RANGE = 6;
export const REPLICATION_PROFILE_IPOBJ_TYPE_NETWORK = 7;
export const REPLICATION_PROFILE_IPOBJ_TYPE_HOST = 8;
export const REPLICATION_PROFILE_IPOBJ_TYPE_DNS = 9;
export const REPLICATION_PROFILE_IPOBJ_TYPE_INTERFACE = 10;
export const REPLICATION_PROFILE_IPOBJ_TYPE_GROUP = 20;
export const REPLICATION_PROFILE_IPOBJ_TYPE_SERVICE_GROUP = 21;
export const REPLICATION_PROFILE_IPOBJ_TYPE_CONTINENT = 23;
export const REPLICATION_PROFILE_IPOBJ_TYPE_COUNTRY = 24;

/** Object groups, service groups and continents are ipobj_g rows; every other type is an ipobj. */
export const REPLICATION_PROFILE_IPOBJ_GROUP_TYPES: readonly number[] = [
  REPLICATION_PROFILE_IPOBJ_TYPE_GROUP,
  REPLICATION_PROFILE_IPOBJ_TYPE_SERVICE_GROUP,
  REPLICATION_PROFILE_IPOBJ_TYPE_CONTINENT,
];

/** Address objects that belong to one IP family, the only ones a rule checks against its own. */
export const REPLICATION_PROFILE_FAMILY_TYPES: readonly number[] = [
  REPLICATION_PROFILE_IPOBJ_TYPE_ADDRESS,
  REPLICATION_PROFILE_IPOBJ_TYPE_RANGE,
  REPLICATION_PROFILE_IPOBJ_TYPE_NETWORK,
];

/** ipobj.type of the port services of each rule protocol. */
export const REPLICATION_PROFILE_IPOBJ_TYPE_BY_PROTOCOL: Record<
  ReplicationProfileRuleProtocol,
  number
> = {
  tcp: REPLICATION_PROFILE_IPOBJ_TYPE_TCP,
  udp: REPLICATION_PROFILE_IPOBJ_TYPE_UDP,
};

/** IP protocol number of the service types whose type fixes it. */
export const REPLICATION_PROFILE_PROTOCOL_BY_IPOBJ_TYPE: Readonly<Record<number, number>> = {
  [REPLICATION_PROFILE_IPOBJ_TYPE_TCP]: 6,
  [REPLICATION_PROFILE_IPOBJ_TYPE_UDP]: 17,
  [REPLICATION_PROFILE_IPOBJ_TYPE_ICMP]: 1,
};

/** ipobj.type of each object kind a rule side can create. */
export const REPLICATION_PROFILE_IPOBJ_TYPE_BY_KIND: Record<ReplicationProfileObjectKind, number> =
  {
    address: REPLICATION_PROFILE_IPOBJ_TYPE_ADDRESS,
    network: REPLICATION_PROFILE_IPOBJ_TYPE_NETWORK,
    range: REPLICATION_PROFILE_IPOBJ_TYPE_RANGE,
    host: REPLICATION_PROFILE_IPOBJ_TYPE_HOST,
  };

export type ReplicationProfileVpnProtocol = 'openvpn' | 'wireguard' | 'ipsec';

/**
 * "ipobj.type" ids a VPN client config is checked against in ipobj_type__policy_position (a client
 * is Source/Destination only; the matching server type has no rule position and is never used
 * here). See app-options.service.ts's ObjectTypes on the UI side for the same values.
 */
export const REPLICATION_PROFILE_IPOBJ_TYPE_BY_VPN_PROTOCOL: Record<
  ReplicationProfileVpnProtocol,
  number
> = {
  openvpn: 311,
  wireguard: 321,
  ipsec: 331,
};

/**
 * A VPN template connection's real, already-created config: id plus which protocol it is. Shared
 * between profile-vpn-config-provisioning.service.ts (which creates these) and
 * policy-replication.service.ts (which resolves a rule's VPN client reference against them).
 */
export interface ResolvedVpnConfig {
  id: number;
  protocol: ReplicationProfileVpnProtocol;
}

export function isReplicationProfileIpVersion(
  value: unknown,
): value is ReplicationProfileIpVersion {
  return value === 4 || value === 6;
}

/** IP family of a rule record: its `ipVersion` (or `ip_version`), 4 by default, if it is valid. */
export function getReplicationProfileRuleIpVersion(
  rule: ReplicationProfileRecord,
): ReplicationProfileIpVersion | undefined {
  const ipVersion = rule.ipVersion ?? rule.ip_version ?? 4;

  return isReplicationProfileIpVersion(ipVersion) ? ipVersion : undefined;
}

export const REPLICATION_PROFILE_MIN_PORT = 1;
export const REPLICATION_PROFILE_MAX_PORT = 65535;
export const REPLICATION_PROFILE_TARGET_KIND_FIELDS = ['targetKind', 'target_kind'] as const;
export const REPLICATION_PROFILE_COMPATIBILITY_TARGET_KIND_FIELDS = [
  'target_kinds',
  'targetKinds',
  'target_kind',
  'targetKind',
] as const;
export const REPLICATION_PROFILE_INTERFACE_ROLE_FIELDS = [
  'sourceRole',
  'destinationRole',
  'inRole',
  'outRole',
] as const;

export type ReplicationProfileRecord = Record<string, unknown>;

/** Native optional settings shared by captured and provisioned interface addresses. */
export const PROFILE_INTERFACE_ADDRESS_METADATA_FIELDS = [
  'comment',
  'diff_serv',
  'options',
] as const;

/** The requested fields in declaration order, preserving null and omitting undefined. */
export function pickProfileFields(
  record: object,
  fields: readonly string[],
): ReplicationProfileRecord {
  const values = record as ReplicationProfileRecord;
  return Object.fromEntries(
    fields.filter((field) => values[field] !== undefined).map((field) => [field, values[field]]),
  );
}

/** The object API takes integer options; the native database column can return a string. */
export function normalizeProfileObjectOptions(value: unknown): unknown {
  return typeof value === 'string' && /^-?\d+$/.test(value) ? Number(value) : value;
}

export function asReplicationProfileRecord(value: unknown): ReplicationProfileRecord | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as ReplicationProfileRecord)
    : null;
}

/** What went wrong: Joi and Error objects carry a message, FWCloud's error_table entries a msg. */
export function describeReplicationProfileError(error: any): string {
  return error?.message ?? error?.msg ?? String(error);
}

export function isReplicationProfileStringValue<T extends string>(
  value: unknown,
  allowed: readonly T[],
): value is T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value);
}

export function normalizeReplicationProfileTargetKind(
  value: unknown,
): ReplicationProfileTargetKind | null {
  return normalizeAllowedString(value, REPLICATION_PROFILE_TARGET_KINDS);
}

export function normalizeReplicationProfileCatalogOrigin(
  value: unknown,
): ReplicationProfileCatalogOrigin | null {
  return normalizeAllowedString(value, REPLICATION_PROFILE_CATALOG_ORIGINS);
}

function normalizeAllowedString<T extends string>(value: unknown, allowed: readonly T[]): T | null {
  if (typeof value !== 'string') {
    return null;
  }

  const normalized = value.trim().toLowerCase();

  return isReplicationProfileStringValue(normalized, allowed) ? normalized : null;
}

export function normalizeReplicationProfileTargetKinds(
  value: unknown,
): ReplicationProfileTargetKind[] {
  if (Array.isArray(value)) {
    return value
      .map(normalizeReplicationProfileTargetKind)
      .filter((item): item is ReplicationProfileTargetKind => item !== null);
  }

  const targetKind = normalizeReplicationProfileTargetKind(value);

  return targetKind ? [targetKind] : [];
}

export function asReplicationProfileNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }

  const trimmed = value.trim();

  return trimmed.length > 0 ? trimmed : null;
}

export function isReplicationProfilePort(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= REPLICATION_PROFILE_MIN_PORT &&
    value <= REPLICATION_PROFILE_MAX_PORT
  );
}

/** Same unsigned 16-bit mask accepted by FWCloud's native policy rule API. */
export function isReplicationProfileRuleOptions(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0xffff;
}

export function getReplicationProfileModelTargetKinds(
  model: unknown,
): ReplicationProfileTargetKind[] {
  const record = asReplicationProfileRecord(model);
  if (!record) {
    return [];
  }

  const compatibility = asReplicationProfileRecord(record.compatibility);
  const candidates = [
    ...getFieldValues(record, REPLICATION_PROFILE_TARGET_KIND_FIELDS),
    ...getFieldValues(compatibility, REPLICATION_PROFILE_COMPATIBILITY_TARGET_KIND_FIELDS),
  ];

  return candidates.flatMap(normalizeReplicationProfileTargetKinds);
}

function getFieldValues(
  record: ReplicationProfileRecord | null,
  fields: readonly string[],
): unknown[] {
  return record ? fields.map((field) => record[field]) : [];
}
