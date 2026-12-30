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

import * as ipaddr from 'ipaddr.js';
import { profileSystemRuleErrors } from './replication-profile-system-rule';
import { Firewall } from '../firewall/Firewall';
import { NotFoundException } from '../../fonaments/exceptions/not-found-exception';
import { Service } from '../../fonaments/services/service';
import {
  DEFAULT_INPUT_RULE_COMMENTS,
  DefaultPolicyRuleComments,
  SpecialPolicyRules,
} from '../policy/PolicyRule';
import { PolicyRuleValidityPeriod, policyRuleDateKey } from '../policy/policy-rule-validity';
import { getProfilePolicyTypeId } from './replication-profile-policy-layout';
import { getProvisionRulePositions, VPN_RELATION_TABLES } from './policy-replication.service';
import type {
  PolicyReplicationProvisionAddress,
  PolicyReplicationProvisionInterface,
  PolicyReplicationProvisionObject,
  ProfileRuleGroup,
} from './policy-replication.types';
import { captureRuleGroups, loadPolicyGroups } from './replication-profile-rule-groups';
import { addToList, dbQuery, sqlPlaceholders } from './replication-sql.helpers';
import {
  CaptureDiagnostics,
  captureOperationFor,
  PendingProfileCaptures,
  type ReplicationProfileCaptureResult,
} from './replication-profile-capture';
import { withoutDatabaseReferences } from './replication-profile-template';
import { unsupportedFirewallSettings } from './profile-firewall-settings-application';
import type {
  ReplicationProfileFirewallMasks,
  ReplicationProfileFirewallSettings,
} from './replication-profile-firewall-settings';
import { getProvisionRuleNegationError } from './replication-profile-rule-negation';
import {
  captureProfileRuleMarkScripts,
  PROFILE_RULE_SCRIPT_FIELDS,
  getProfileRuleMarkScriptErrors,
  type ProfileRuleMarkScriptRow,
  type ProfileRuleMarkScripts,
} from './replication-profile-rule-mark-scripts';
import { captureVpnSnapshot } from './replication-profile-vpn-snapshot';
import {
  getProfileCatchAllAction,
  type ProfileCatchAllRule,
} from './replication-profile-catch-all';
import { captureProfileObjectReferences } from './replication-profile-object-reference.service';
import { validateProfileObjectSnapshot } from './replication-profile-object-snapshot';
import {
  parseReplicationProfileAddress,
  type ReplicationProfileParameter,
} from './replication-profile-parameters';
import {
  getProfileObjectReferenceLocations,
  getProfileObjectReferences,
  getProfileReferenceIpObjType,
  isProfileReferenceGroupType,
  getProfileReferenceObjectType,
  PROFILE_OBJECT_DATA_FIELD_SET as OBJECT_DATA_FIELDS,
  PROFILE_OBJECT_DATA_FIELDS,
  PROFILE_SERVICE_REFERENCE_TYPES,
  type ReplicationProfileObjectReference,
} from './replication-profile-object-reference';
import {
  normalizeProfileObjectOptions,
  REPLICATION_PROFILE_IP_VERSIONS,
  REPLICATION_PROFILE_RULE_CHAINS,
  type ReplicationProfileRuleChain,
  REPLICATION_PROFILE_IPOBJ_TYPE_ADDRESS,
  REPLICATION_PROFILE_IPOBJ_TYPE_HOST,
  REPLICATION_PROFILE_IPOBJ_TYPE_NETWORK,
  REPLICATION_PROFILE_IPOBJ_TYPE_RANGE,
  type ReplicationProfileExternalObjectUsage,
  type ReplicationProfileTargetKind,
} from './replication-profile.constants';
import {
  ReplicationProfileService,
  type CreateCustomReplicationProfileOptions,
  type ReplicationProfileMutationOptions,
} from './replication-profile.service';

/** Filter and NAT policies of both families, in FWCloud tree order, with their positions. */
const CAPTURED_POLICIES = REPLICATION_PROFILE_IP_VERSIONS.flatMap((ipVersion) =>
  REPLICATION_PROFILE_RULE_CHAINS.map((chain) => {
    const positions = getProvisionRulePositions(ipVersion, chain);

    return {
      typeId: getProfilePolicyTypeId({ ipVersion, chain }),
      chain,
      ipVersion,
      label: `${chain.toUpperCase()} IPv${ipVersion}`,
      positions,
      objectPositions: new Set(
        [
          positions.source,
          positions.destination,
          positions.service,
          positions.translatedSource,
          positions.translatedDestination,
          positions.translatedService,
        ].filter((position) => position !== undefined),
      ),
    };
  }),
);

type CapturedPolicy = (typeof CAPTURED_POLICIES)[number];
const POLICY_TYPE_IDS = CAPTURED_POLICIES.map((policy) => policy.typeId);

// policy_r.action codes expressible in the profile vocabulary.
const RULE_ACTION_ACCEPT = 1;
const RULE_ACTION_DENY = 2;
const SPECIAL_CATCHALL: number = SpecialPolicyRules.CATCHALL;
const SPECIAL_HOOKSCRIPT: number = SpecialPolicyRules.HOOKSCRIPT;

// Predefined service group the default "useful ICMP" INPUT rule allows.
const DEFAULT_ICMP_SERVICE_GROUP = 5;

/**
 * Why a routing or system entry is left out whatever it references: it is disabled, or it only
 * applies to one cluster node, which it must not be widened from.
 */
function entrySkipReason(
  entry: { active: number; fw_apply_to: number | null },
  noun: 'route' | 'rule',
): CaptureFailure | null {
  if (!entry.active) {
    return { code: 'disabled_entry', reason: `the ${noun} is disabled.` };
  }
  return entry.fw_apply_to !== null
    ? {
        code: 'unsupported_node_restriction',
        reason:
          'it only applies to one cluster node, which templates keep for policy and Keepalived rules only.',
      }
    : null;
}

/** Normalize database fields and validate both native system-rule formats before capture. */
function captureSystemRuleSettings(
  row: SnapshotSystemRuleRow,
  service: 'HAProxy' | 'Keepalived',
  diagnostics: CaptureDiagnostics,
) {
  const settings = {
    rule_type: row.rule_type,
    ...(row.rule_type === 2 ? { cfg_text: row.cfg_text } : {}),
    active: !!row.active,
    ...(row.style !== null ? { style: row.style } : {}),
  };
  const errors = profileSystemRuleErrors(settings, service);
  if (service === 'HAProxy' && row.rule_type === 2 && row.fw_apply_to) {
    errors.push('node-restricted manual configurations are unsupported.');
  }
  if (errors.length) {
    diagnostics.error(
      `invalid_${service.toLowerCase()}_configuration`,
      `source.${service.toLowerCase()}_r[${row.id}]`,
      `${service} rule ${row.rule_order} (ID ${row.id}) cannot be captured: ${errors.join(' ')}`,
    );
    return null;
  }
  return settings;
}

/**
 * FWCloud stores an object's netmask as '/24' or as '255.255.255.0' (the interface the OpenVPN
 * server creates uses the latter); profile values are CIDR. A mask that isn't a valid one is kept
 * as-is so validation reports the object instead of silently widening it.
 */
export function ipObjCidr(address: string, netmask: string | null): string {
  if (!netmask) return address;
  if (netmask.startsWith('/')) return `${address}${netmask}`;
  if (/^\d+$/.test(netmask)) return `${address}/${netmask}`;
  try {
    const prefix = ipaddr.parse(netmask).prefixLengthFromSubnetMask();
    if (prefix !== null) return `${address}/${prefix}`;
  } catch {
    // Not a dotted netmask: fall through.
  }
  return `${address}${netmask}`;
}

export interface ReplicationProfileSnapshotSource {
  kind: ReplicationProfileTargetKind;
  id: number;
}

export interface CreateReplicationProfileFromSourcePayload {
  source: ReplicationProfileSnapshotSource;
  name: string;
  description?: string | null;
  code?: string;
  category?: string | null;
}

interface SnapshotFirewallRow {
  id: number;
  name: string;
  cluster: number | null;
  fwmaster: number;
  options: number;
  plugins: number;
}

interface SnapshotClusterRow {
  name: string;
  plugins: number;
}

interface SnapshotInterfaceRow {
  id: number;
  name: string;
  labelName: string | null;
}

interface SnapshotSystemRuleRow {
  id: number;
  rule_type: number;
  cfg_text: string | null;
  style: string | null;
  rule_order: number;
  active: number;
  comment: string | null;
  fw_apply_to: number | null;
}

/** A policy_r row, with the code, name and comment of the mark it references. */
interface SnapshotRuleRow extends ProfileRuleMarkScriptRow {
  id: number;
  idgroup: number | null;
  mark_id: number | null;
  type: number;
  rule_order: number;
  action: number;
  active: number;
  special: number;
  comment: string | null;
  negate: string | null;
  options: number;
  time_start: Date | null;
  time_end: Date | null;
  fw_apply_to: number | null;
}

interface CheckedRule {
  groupKey?: string;
  rule: SnapshotRuleRow;
  markScripts: ProfileRuleMarkScripts;
  valid: boolean;
}

interface PolicyRules {
  policy: CapturedPolicy;
  rules: CheckedRule[];
  catchAll: CheckedRule[];
}

interface SnapshotRuleInterfaceRow {
  rule: number;
  interface: number;
  position: number;
}

interface SnapshotRuleIpObjRow {
  rule: number;
  ipobj: number;
  ipobj_g: number;
  interface: number;
  position: number;
}

interface SnapshotRuleVpnRef {
  rule: number;
  position: number;
  connectionKey: string;
}

/** Everything a policy rule references, by kind. */
interface SnapshotRuleRefs {
  interfaces: SnapshotRuleInterfaceRow[];
  ipObjs: SnapshotRuleIpObjRow[];
  vpns: SnapshotRuleVpnRef[];
}

/** A reference to capture: one object, one group or one interface of the source firewall. */
interface SnapshotObjectRef {
  ipobj?: number;
  ipobj_g?: number;
  interface?: number;
}

/** Address/network object referenced by a captured rule or interface. */
interface SnapshotIpObjRow {
  id: number;
  name: string;
  type: number;
  ip_version: number;
  address: string;
  netmask: string | null;
  interface: number | null;
  fwcloud?: number | null;
  range_start?: string | null;
  range_end?: string | null;
  comment?: string | null;
  diff_serv?: number | null;
  options?: string | number | null;
}

interface SnapshotGroupRow {
  id: number;
  name: string;
  type: number;
  fwcloud: number | null;
}

interface SnapshotObjectLookup {
  objects: Map<number, SnapshotIpObjRow>;
  groups: Map<number, SnapshotGroupRow>;
}

interface SnapshotProvisionObject extends PolicyReplicationProvisionObject {
  kind: Exclude<PolicyReplicationProvisionObject['kind'], 'host'>;
}

type SnapshotProvisionService =
  ReplicationProfileExternalObjectUsage | { kind: 'std' | 'stdGroup'; id: number; name?: string };

type SnapshotObjectReference = Pick<
  ReplicationProfileObjectReference,
  'referenceId' | 'objectType' | 'sourceObjectId'
>;

interface CaptureFailure {
  reason: string;
  code: string;
}

const UNRESOLVED_INTERFACE: CaptureFailure = {
  code: 'unresolved_interface',
  reason: 'it references an interface of another firewall.',
};

function skipEntry(
  diagnostics: CaptureDiagnostics,
  path: string,
  label: string,
  failure: CaptureFailure,
): never[] {
  const message = `${label} was not captured: ${failure.reason}`;
  if (failure.code === 'ambiguous_object_reference' || failure.code === 'unresolved_object') {
    diagnostics.error(failure.code, path, message);
  } else {
    diagnostics.warn(failure.code, path, message);
  }
  return [];
}

/** A captured value, or the reason it cannot be expressed in a profile. */
type SnapshotCapture<T> = { value: T } | CaptureFailure;

/** Read a capture after its failure reason has been checked. */
function capturedValue<T>(capture: SnapshotCapture<T>): T {
  return (capture as { value: T }).value;
}

function captureFailure(captures: SnapshotCapture<unknown>[]): CaptureFailure | undefined {
  return captures.find((capture): capture is CaptureFailure => 'reason' in capture);
}

interface SnapshotProvisionRule extends PolicyRuleValidityPeriod, ProfileRuleMarkScripts {
  chain: ReplicationProfileRuleChain;
  ruleOrder: number;
  groupKey?: string;
  ipVersion: number;
  action: 'accept' | 'deny';
  /** Native policy_r.active: a disabled rule is captured in place and stays disabled. */
  active: boolean;
  /** Native policy_r.options bitmask, including LOG, STATELESS and STATEFUL. */
  options: number;
  /** Negated policy_position ids, using policy_r's space-separated representation. */
  negate?: string | null;
  /** One role, or a list when the rule matches several interfaces. */
  inRole?: string | string[];
  outRole?: string | string[];
  source?: SnapshotProvisionObject[];
  destination?: SnapshotProvisionObject[];
  services?: SnapshotProvisionService[];
  translatedSource?: SnapshotProvisionObject[];
  translatedDestination?: SnapshotProvisionObject[];
  translatedService?: SnapshotProvisionService[];
  comment?: string;
  /** Role of the only cluster node the rule applies to. */
  nodeRole?: string;
}

interface SnapshotTopologyNode {
  role: string;
  name: string;
  required: boolean;
  master?: boolean;
}

interface SourceSnapshot extends Pick<CaptureDiagnostics, 'warnings' | 'errors'> {
  targetKind: ReplicationProfileTargetKind;
  sourceName: string;
  model: Record<string, unknown>;
}

/**
 * Collects reusable profile values: address parameters default to the captured values,
 * while DNS objects, hosts, groups and services retain their configuration as external snapshots.
 */
class SnapshotValueCollector {
  private readonly byIdentity = new Map<string, ReplicationProfileParameter>();
  private readonly usedNames = new Set<string>();
  private readonly referencesBySource = new Map<string, SnapshotObjectReference>();
  private readonly interfaceAddresses = new Map<number, SnapshotProvisionObject>();

  registerInterfaceAddress(
    id: number,
    role: string,
    index: number,
    address: PolicyReplicationProvisionAddress,
  ): void {
    this.interfaceAddresses.set(id, {
      kind: 'address',
      value: address.value,
      name: address.name,
      interfaceRole: role,
      interfaceAddressIndex: index,
    });
  }

  getInterfaceAddress(id: number): SnapshotProvisionObject | undefined {
    return this.interfaceAddresses.get(id);
  }

  defineService(
    service: Pick<SnapshotIpObjRow, 'type' | 'id'>,
  ): ReplicationProfileExternalObjectUsage | undefined {
    const objectType = PROFILE_SERVICE_REFERENCE_TYPES.get(service.type);
    if (!objectType) {
      return undefined;
    }

    return this.defineReference(service, objectType, 'service');
  }

  defineGroup(group: SnapshotGroupRow): ReplicationProfileExternalObjectUsage | undefined {
    const objectType = getProfileReferenceObjectType(group.type);
    if (
      !objectType ||
      !isProfileReferenceGroupType(group.type) ||
      PROFILE_SERVICE_REFERENCE_TYPES.has(group.type)
    ) {
      return undefined;
    }
    return this.defineReference(group, objectType, 'group');
  }

  defineHostOrDns(object: SnapshotIpObjRow): ReplicationProfileExternalObjectUsage | undefined {
    const objectType = getProfileReferenceObjectType(object.type);
    return objectType === 'dns' || objectType === 'host'
      ? this.defineReference(object, objectType)
      : undefined;
  }

  private defineReference(
    object: Pick<SnapshotIpObjRow, 'type' | 'id'>,
    objectType: SnapshotObjectReference['objectType'],
    prefix?: 'service' | 'group',
  ): ReplicationProfileExternalObjectUsage {
    // The native type distinguishes ipobj and ipobj_g even when their IDs overlap.
    const source = `${object.type}:${object.id}`;
    let reference = this.referencesBySource.get(source);
    if (!reference) {
      reference = {
        referenceId: `${prefix ?? objectType}-${object.type}-${this.referencesBySource.size + 1}`,
        objectType,
        sourceObjectId: object.id,
      };
      this.referencesBySource.set(source, reference);
    }
    return { kind: 'external', referenceId: reference.referenceId };
  }

  /** Use the same locations to discard skipped entries and to populate the saved references. */
  async captureReferences(model: Record<string, unknown>, fwCloudId: number) {
    if (!this.referencesBySource.size) return model;

    const locations = getProfileObjectReferenceLocations(model);
    const objectReferences = Array.from(this.referencesBySource.values()).filter((reference) =>
      locations.has(reference.referenceId),
    );
    if (!objectReferences.length) return model;

    model.objectReferences = objectReferences;
    return captureProfileObjectReferences(model, fwCloudId, locations);
  }

  defineInterfaceAddress(
    role: string,
    index: number,
    literal: string,
    ipVersion: 4 | 6,
  ): { param: string } {
    const suffix = index === 0 ? '' : `_${index + 1}`;

    return this.define(
      `${this.slug(role)}_IP${suffix}`,
      'address',
      `${role.toUpperCase()} interface address`,
      literal,
      ipVersion,
      `interface:${JSON.stringify([role, index])}`,
    );
  }

  defineAddress(
    kind: 'address' | 'network' | 'range',
    literal: string,
    objectName: string,
  ): { param: string } {
    return this.define(this.slug(objectName), kind, objectName, literal);
  }

  /** Free objects reuse literal parameters; assigned IPs retain their declaration identity. */
  private define(
    baseName: string,
    type: ReplicationProfileParameter['type'],
    label: string,
    defaultValue: string | number,
    ipVersion?: 4 | 6,
    identity?: string,
  ): { param: string } {
    const key = identity ?? `literal:${type}:${String(defaultValue)}`;
    const existing = this.byIdentity.get(key);

    if (existing) {
      if (ipVersion !== undefined) {
        existing.ipVersion = ipVersion;
      }
      return { param: existing.name };
    }

    const name = this.uniqueName(baseName || 'VALUE');

    const parameter: ReplicationProfileParameter = {
      name,
      type,
      label,
      required: true,
      default: defaultValue,
      ...(ipVersion === undefined ? {} : { ipVersion }),
    };
    this.byIdentity.set(key, parameter);

    return { param: name };
  }

  private uniqueName(base: string): string {
    let name = base;
    let suffix = 2;

    while (this.usedNames.has(name)) {
      name = `${base}_${suffix++}`;
    }

    this.usedNames.add(name);

    return name;
  }

  private slug(value: string): string {
    const slug = value
      .toUpperCase()
      .replace(/[^A-Z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '');

    return /^[A-Z]/.test(slug) ? slug : `P_${slug}`;
  }

  getParameters(): ReplicationProfileParameter[] {
    return Array.from(this.byIdentity.values());
  }
}

/**
 * Builds custom replication ("policy template") profiles by capturing the
 * current structure of an existing firewall or cluster: its interfaces become
 * the profile's logical roles, its filter/NAT policies become declarative
 * `provision` rules, and its VPNs become `vpnTemplate`
 * definitions. The captured profile is
 * self-contained, so it can later be applied without the source firewall.
 *
 * Every required policy rule must be representable. Incomplete policy captures
 * fail before a profile or its JSON is persisted.
 */
export class ReplicationProfileSnapshotService extends Service {
  private readonly captures = new PendingProfileCaptures();
  protected _replicationProfileService: ReplicationProfileService;

  public async build(): Promise<ReplicationProfileSnapshotService> {
    await super.build();
    this._replicationProfileService = await this._app.getService<ReplicationProfileService>(
      ReplicationProfileService.name,
    );

    return this;
  }

  public async close(): Promise<void> {
    this.captures.clear();
  }

  public async previewProfileFromSource(
    payload: CreateReplicationProfileFromSourcePayload,
    options: ReplicationProfileMutationOptions,
  ): Promise<ReplicationProfileCaptureResult> {
    const service = this._replicationProfileService;
    const userId = service.requireOwnerUserId(options);
    const { code, expectedTemplateHash } = service.captureTarget(
      payload.name,
      payload.code,
      options,
    );
    const snapshot = await this.buildSourceSnapshot(payload.source, options.fwCloudId);
    const profile = {
      name: payload.name,
      description:
        payload.description ??
        `Template captured from ${payload.source.kind} "${snapshot.sourceName}".`,
      code,
      targetKind: snapshot.targetKind,
      category: payload.category ?? null,
      model: withoutDatabaseReferences(snapshot.model),
    };
    const { errors, warnings } = snapshot;
    for (const issue of service.validateDefinition({
      targetKind: profile.targetKind,
      model: profile.model,
    })) {
      (issue.severity === 'warning' ? warnings : errors).push(issue);
    }
    const valid = errors.length === 0;
    const { templateId } = options;
    return {
      ...profile,
      operation: captureOperationFor(templateId),
      templateId: templateId ?? null,
      valid,
      complete: valid && !warnings.length,
      warnings,
      errors,
      ...(valid
        ? this.captures.add(userId, options.fwCloudId, {
            profile,
            templateId,
            expectedTemplateHash,
            warnings,
          })
        : { captureId: null, expiresAt: null }),
    };
  }

  public captureOperation(id: string, options: CreateCustomReplicationProfileOptions) {
    return this.captures.operation(
      id,
      this._replicationProfileService.requireOwnerUserId(options),
      options.fwCloudId,
    );
  }

  public cancelCapture(id: string, options: CreateCustomReplicationProfileOptions): void {
    this.captures.cancel(
      id,
      this._replicationProfileService.requireOwnerUserId(options),
      options.fwCloudId,
    );
  }

  public async confirmCapture(
    id: string,
    acceptWarnings: boolean,
    options: CreateCustomReplicationProfileOptions,
  ) {
    const service = this._replicationProfileService;
    const userId = service.requireOwnerUserId(options);
    const { profile, templateId, expectedTemplateHash, warnings } = this.captures.take(
      id,
      userId,
      options.fwCloudId,
      acceptWarnings,
    );
    // All source ids were removed before validation. Saving cannot refresh a snapshot
    // from a source object that changed while the user was reviewing the capture.
    const saved =
      templateId === undefined
        ? await service.createCustomProfile(profile, options)
        : await service.createCustomProfileVersion(profile.code, profile, {
            ...options,
            templateId,
            expectedTemplateHash,
          });
    return { profile: saved, warnings };
  }

  /**
   * Captures the global settings, interfaces, policies, services and VPNs of the source into a
   * profile model, without persisting anything.
   */
  public async buildSourceSnapshot(
    source: ReplicationProfileSnapshotSource,
    fwCloudId: number,
  ): Promise<SourceSnapshot> {
    const resolved = await this.resolveSourceFirewall(source, fwCloudId);
    const diagnostics = new CaptureDiagnostics();
    if (!resolved.firewall) {
      diagnostics.error(
        'missing_cluster_master',
        'source.id',
        'The source cluster has no master firewall.',
      );
      return {
        targetKind: source.kind,
        sourceName: resolved.sourceName,
        model: {},
        ...diagnostics,
      };
    }
    for (const { code, path, message } of unsupportedFirewallSettings(resolved.firewallSettings)) {
      diagnostics.warn(code, path, message);
    }

    const interfaces = await dbQuery<SnapshotInterfaceRow>(
      'SELECT id, name, labelName FROM interface WHERE firewall = ? ORDER BY id',
      [resolved.firewall.id],
    );
    const roleByInterfaceId = this.assignInterfaceRoles(interfaces);
    const values = new SnapshotValueCollector();
    const addressesByInterface = await this.loadInterfaceAddresses(
      interfaces.map((iface) => iface.id),
    );
    const { vpnTemplate, clients } = await captureVpnSnapshot(
      resolved.firewall.id,
      fwCloudId,
      diagnostics,
    );
    const vpnObjects = new Map(
      Array.from(clients, ([key, client]): [string, SnapshotProvisionObject] => [
        key,
        { kind: 'vpnClient', vpnId: client.id, name: client.name },
      ]),
    );
    const loopbackInterfaceIds = new Set(
      interfaces.filter((iface) => iface.name === 'lo').map((iface) => iface.id),
    );
    // assignInterfaceRoles already guarantees uniqueness.
    const roles = Array.from(roleByInterfaceId.values());
    const profileInterfaces: PolicyReplicationProvisionInterface[] = [];
    for (const iface of interfaces) {
      const role = roleByInterfaceId.get(iface.id) as string;
      profileInterfaces.push({
        name: iface.name,
        role,
        addresses: await this.captureInterfaceAddresses(
          iface,
          role,
          addressesByInterface.get(iface.id) ?? [],
          values,
          fwCloudId,
          diagnostics,
        ),
      });
    }
    // Capture each assigned IP before rules so they can reference that exact address,
    // rather than the interface's entire address set or an In/Out restriction.
    const { rules, ruleGroups, catchAllRules, objectRuleLabels } = await this.capturePolicyRules(
      resolved.firewall.id,
      fwCloudId,
      resolved.nodeRoleById,
      roleByInterfaceId,
      loopbackInterfaceIds,
      values,
      vpnObjects,
      resolved.firewall.options,
      diagnostics,
    );
    const routing = await this.captureRouting(
      resolved.firewall.id,
      roleByInterfaceId,
      values,
      diagnostics,
      fwCloudId,
    );
    const system = await this.captureSystem(
      resolved.firewall,
      resolved.topologyNodes,
      resolved.nodeRoleById,
      roleByInterfaceId,
      values,
      diagnostics,
      fwCloudId,
    );
    // The only copy of the policy (see getProfileProvisioningSource()): an editor reads it too.
    const provision = {
      interfaces: profileInterfaces,
      rules,
      ...(ruleGroups.length ? { ruleGroups } : {}),
      ...(catchAllRules.length ? { catchAllRules } : {}),
      ...(routing ? { routing } : {}),
      ...(system ? { system } : {}),
    };
    const keepalived = (system?.keepalived ?? []) as { masterNode?: string; nodeRole?: string }[];

    const model: Record<string, unknown> = {
      parameters: values.getParameters(),
      compatibility: {
        // Target kind selects the native topology conversion when the template is applied.
        target_kinds: ['firewall', 'cluster'],
        supportedRoles: roles,
      },
      firewallSettings: resolved.firewallSettings,
      provision,
      ...(vpnTemplate ? { vpnTemplate } : {}),
      // Only a description: the id of the source would mean nothing in another FWCloud.
      sourceRef: {
        kind: source.kind,
        name: resolved.sourceName,
        capturedAt: new Date().toISOString(),
      },
    };

    if (roles.length > 0) {
      model.roleAssignments = {
        interfaceRoles: roles,
        ...(resolved.topologyNodes
          ? { nodeRoles: resolved.topologyNodes.map((node) => node.role) }
          : {}),
      };
    }

    if (resolved.topologyNodes) {
      // A node that rules or Keepalived depend on is required wherever the template is applied.
      const usedNodeRoles = new Set([
        ...rules.map((rule) => rule.nodeRole),
        ...keepalived.flatMap((entry) => [entry.masterNode, entry.nodeRole]),
      ]);
      model.topologyPreset = {
        nodes: resolved.topologyNodes.map((node) =>
          usedNodeRoles.has(node.role) ? { ...node, required: true } : node,
        ),
      };
    }

    const capturedModel = await values.captureReferences(model, fwCloudId);
    await this.validateCapturedObjects(
      getProfileObjectReferences(capturedModel),
      objectRuleLabels,
      fwCloudId,
      diagnostics,
    );

    return {
      targetKind: source.kind,
      sourceName: resolved.sourceName,
      model: capturedModel,
      ...diagnostics,
    };
  }

  /** Validate each shared object and all its dependencies, retaining affected rule labels. */
  private async validateCapturedObjects(
    references: ReplicationProfileObjectReference[],
    objectRuleLabels: Map<string, Set<string>>,
    fwCloudId: number,
    diagnostics: CaptureDiagnostics,
  ): Promise<void> {
    const usage = (referenceId: string) => {
      const labels = objectRuleLabels.get(referenceId);
      return labels ? Array.from(labels).join(', ') : 'Object reference';
    };

    for (const [index, reference] of references.entries()) {
      const { referenceId, snapshot, objectType } = reference;
      const path = `model.objectReferences[${index}].snapshot`;
      const type = getProfileReferenceIpObjType(objectType)!;
      const invalid = await validateProfileObjectSnapshot(snapshot, type, fwCloudId, {
        checkDestination: false,
      });
      if (invalid) {
        const kind = isProfileReferenceGroupType(type)
          ? 'group'
          : PROFILE_SERVICE_REFERENCE_TYPES.has(type)
            ? 'service'
            : objectType;
        diagnostics.error(
          'invalid_object_dependency',
          path,
          `${usage(referenceId)} cannot be captured: ${kind} "${reference.sourceName ?? referenceId}" (${referenceId}): ${invalid}`,
        );
        continue;
      }

      // Validated host interfaces always have an addresses array, possibly empty.
      const objects = Array.isArray(snapshot.members) ? snapshot.members : [snapshot];
      for (const object of objects) {
        if (
          object.type === REPLICATION_PROFILE_IPOBJ_TYPE_HOST &&
          object.interfaces.every((iface) => !iface.addresses.length)
        ) {
          diagnostics.warn(
            'empty_host',
            path,
            `${usage(referenceId)} references host "${object.name}" without any interface addresses.`,
          );
        }
      }
    }
  }

  private async resolveSourceFirewall(
    source: ReplicationProfileSnapshotSource,
    fwCloudId: number,
  ): Promise<{
    firewall: SnapshotFirewallRow;
    firewallSettings: ReplicationProfileFirewallSettings;
    sourceName: string;
    topologyNodes: SnapshotTopologyNode[] | null;
    /** Topology role of each cluster node (policy_r.fw_apply_to); empty for a firewall. */
    nodeRoleById: Map<number, string>;
  }> {
    if (source.kind === 'cluster') {
      const [cluster] = await dbQuery<SnapshotClusterRow>(
        'SELECT name, plugins FROM cluster WHERE id = ? AND fwcloud = ?',
        [source.id, fwCloudId],
      );

      if (!cluster) {
        throw new NotFoundException('Source cluster not found');
      }

      const members = await dbQuery<SnapshotFirewallRow>(
        `SELECT id, name, cluster, fwmaster, options, plugins FROM firewall
         WHERE cluster = ? AND fwcloud = ? ORDER BY fwmaster DESC, id`,
        [source.id, fwCloudId],
      );
      const master = members.find((member) => member.fwmaster === 1);

      const { topologyNodes, nodeRoleById, settingsByRole } = this.buildClusterTopology(members);

      return {
        firewall: master,
        firewallSettings: {
          // The cluster stores its own plugin mask and gets its shared options from the master.
          options: master?.options,
          plugins: cluster.plugins,
          nodes: settingsByRole,
        },
        sourceName: cluster.name,
        topologyNodes,
        nodeRoleById,
      };
    }

    const [firewall] = await dbQuery<SnapshotFirewallRow>(
      'SELECT id, name, cluster, fwmaster, options, plugins FROM firewall WHERE id = ? AND fwcloud = ?',
      [source.id, fwCloudId],
    );

    if (!firewall) {
      throw new NotFoundException('Source firewall not found');
    }

    return {
      firewall,
      firewallSettings: { options: firewall.options, plugins: firewall.plugins },
      sourceName: firewall.name,
      topologyNodes: null,
      nodeRoleById: new Map(),
    };
  }

  /** Master first (required), remaining members become backup roles. */
  private buildClusterTopology(members: SnapshotFirewallRow[]) {
    const topologyNodes: SnapshotTopologyNode[] = [];
    const nodeRoleById = new Map<number, string>();
    const settingsByRole: Record<string, ReplicationProfileFirewallMasks> = {};
    let backupIndex = 0;

    for (const { id, name, fwmaster, options, plugins } of members) {
      const master = fwmaster === 1;
      let role = 'master';
      if (!master) {
        backupIndex++;
        role = backupIndex === 1 ? 'backup' : `backup${backupIndex}`;
      }
      topologyNodes.push({ role, name, required: master, ...(master ? { master: true } : {}) });
      nodeRoleById.set(id, role);
      settingsByRole[role] = { options, plugins };
    }

    return { topologyNodes, nodeRoleById, settingsByRole };
  }

  /**
   * Logical role of each interface: the label when set, the name otherwise.
   * Roles must be unique within a profile, so collisions get a numeric suffix.
   */
  private assignInterfaceRoles(interfaces: SnapshotInterfaceRow[]): Map<number, string> {
    const roleByInterfaceId = new Map<number, string>();
    const usedRoles = new Set<string>();

    for (const [index, iface] of interfaces.entries()) {
      const base = (iface.labelName ?? '').trim() || iface.name.trim() || `iface-${index + 1}`;
      let role = base;
      let suffix = 2;

      while (usedRoles.has(role.toLowerCase())) {
        role = `${base}-${suffix}`;
        suffix++;
      }

      usedRoles.add(role.toLowerCase());
      roleByInterfaceId.set(iface.id, role);
    }

    return roleByInterfaceId;
  }

  /**
   * Captures every filter and NAT policy of the source, in both IP families, enabled and disabled
   * rules alike and in their order. Policies holding only their untouched default rules are left
   * out; rules the vocabulary cannot express cause an explicit validation failure. The catch-all
   * rule of every filter policy is captured apart, customized or not, as the final action the
   * destination's own catch-all rule takes.
   */
  private async capturePolicyRules(
    firewallId: number,
    fwCloudId: number,
    nodeRoleById: Map<number, string>,
    roleByInterfaceId: Map<number, string>,
    loopbackInterfaceIds: Set<number>,
    values: SnapshotValueCollector,
    vpnObjects: Map<string, SnapshotProvisionObject>,
    options: number,
    diagnostics: CaptureDiagnostics,
  ): Promise<{
    rules: SnapshotProvisionRule[];
    ruleGroups: ProfileRuleGroup[];
    catchAllRules: ProfileCatchAllRule[];
    objectRuleLabels: Map<string, Set<string>>;
  }> {
    // Keep the reference separate from the scoped join to distinguish a missing mark from no mark.
    const rules = await dbQuery<SnapshotRuleRow>(
      `SELECT R.id, R.type, R.rule_order, R.idgroup, R.action, R.active, R.special, R.comment, R.negate, R.options,
              R.time_start, R.time_end, R.fw_apply_to, R.run_before, R.run_after, R.mark AS mark_id,
              M.code AS mark_code, M.name AS mark_name, M.comment AS mark_comment
       FROM policy_r R LEFT JOIN mark M ON M.id = R.mark AND M.fwcloud = ?
       WHERE R.firewall = ? AND R.type IN (${sqlPlaceholders(POLICY_TYPE_IDS.length)}) ORDER BY R.type, R.rule_order, R.id`,
      [fwCloudId, firewallId, ...POLICY_TYPE_IDS],
    );
    const { ruleGroups, keys } = captureRuleGroups(
      await loadPolicyGroups(firewallId),
      rules,
      (group) =>
        diagnostics.error(
          'unresolved_rule_group',
          `source.policy_g[${group.id}].idgroup`,
          'The parent group does not belong to this firewall.',
        ),
    );
    const { policies, ruleIds } = this.preparePolicyRules(rules, options, diagnostics, keys);
    const [interfaceRefs, ipObjRefs, vpnRefs] = await Promise.all([
      this.loadRuleInterfaceRefs(ruleIds),
      this.loadRuleIpObjRefs(ruleIds),
      this.loadRuleVpnRefs(ruleIds),
    ]);
    const refsOf = (ruleId: number): SnapshotRuleRefs => ({
      interfaces: interfaceRefs.get(ruleId) ?? [],
      ipObjs: ipObjRefs.get(ruleId) ?? [],
      vpns: vpnRefs.get(ruleId) ?? [],
    });

    // Applying a profile that brings rules to a policy replaces that policy's default rules, so a
    // policy is captured whole, defaults included, once it holds anything else: a rule of its own or
    // a default rule the user changed. Policies left with their untouched defaults are skipped, as
    // the target generates those itself.
    const customizedPolicies = policies.filter(({ policy, rules }) => {
      if (!rules.length) return false;
      if (rules.length !== DEFAULT_INPUT_RULE_COMMENTS.length) return true;
      return rules.some(
        (entry, index) =>
          entry.rule.comment !== DEFAULT_INPUT_RULE_COMMENTS[index] ||
          !this.isUntouchedDefaultRule(entry, policy, refsOf(entry.rule.id), loopbackInterfaceIds),
      );
    });
    const lookup = await this.loadObjectLookup(
      fwCloudId,
      customizedPolicies.flatMap(({ rules }) =>
        rules.flatMap(({ rule }) => ipObjRefs.get(rule.id) ?? []),
      ),
    );

    const captured: SnapshotProvisionRule[] = [];
    const objectRuleLabels = new Map<string, Set<string>>();
    const catchAllRules = this.captureCatchAllRules(policies, refsOf, diagnostics);

    for (const { policy, rules } of customizedPolicies) {
      for (const { rule, markScripts, valid, groupKey } of rules) {
        const label = this.ruleLabel(rule, policy.label);
        const nodeRole = rule.fw_apply_to === null ? undefined : nodeRoleById.get(rule.fw_apply_to);
        if (rule.fw_apply_to !== null && !nodeRole) {
          diagnostics.error(
            'unresolved_policy_node',
            `source.policy_r[${rule.id}].fw_apply_to`,
            `${label} cannot be captured: it only applies to a firewall that is not a node of the source.`,
          );
          continue;
        }

        const capture = this.captureRule(
          rule,
          policy,
          refsOf(rule.id),
          vpnObjects,
          roleByInterfaceId,
          lookup,
          values,
        );
        if ('reason' in capture) {
          diagnostics.error(
            capture.code,
            `source.policy_r[${rule.id}]`,
            `${label} cannot be captured: ${capture.reason}`,
          );
          continue;
        }

        if (!valid) continue;
        const provisionRule = capture.value;
        captured.push({
          ...provisionRule,
          ...markScripts,
          ...(groupKey ? { groupKey } : {}),
          ...(nodeRole ? { nodeRole } : {}),
        });
        for (const objects of [
          provisionRule.source,
          provisionRule.destination,
          provisionRule.translatedSource,
          provisionRule.translatedDestination,
          provisionRule.services,
          provisionRule.translatedService,
        ]) {
          for (const object of objects ?? []) {
            if (object.kind === 'external' && object.referenceId) {
              const labels = objectRuleLabels.get(object.referenceId) ?? new Set<string>();
              labels.add(label);
              objectRuleLabels.set(object.referenceId, labels);
            }
          }
        }
      }
    }

    return { rules: captured, ruleGroups, catchAllRules, objectRuleLabels };
  }

  /** Check associations in source order, then reuse the checked fields in policy order. */
  private preparePolicyRules(
    rules: SnapshotRuleRow[],
    options: number,
    diagnostics: CaptureDiagnostics,
    groupKeys: Map<number, string>,
  ) {
    const byType = new Map<number, PolicyRules>(
      CAPTURED_POLICIES.map((policy) => [policy.typeId, { policy, rules: [], catchAll: [] }]),
    );
    const ruleIds: number[] = [];
    const catchAllIds: number[] = [];
    const vyos = Firewall.getCompilerFromOptions(options) === 'VyOS';
    for (const rule of rules) {
      const group = byType.get(Number(rule.type))!;
      const { policy } = group;
      const label = `${policy.label} rule ${rule.rule_order} [id ${rule.id}]`;
      const path = `source.policy_r[${rule.id}]`;
      let valid = true;
      const report = (code: string, field: string, reason: string) => {
        diagnostics.error(code, `${path}.${field}`, `${label} cannot be captured: ${reason}`);
        valid = false;
      };
      const groupKey = groupKeys.get(rule.idgroup);
      if (rule.idgroup != null && !groupKey) {
        report(
          'unresolved_rule_group',
          'idgroup',
          'its group does not belong to the source firewall.',
        );
      }
      if (
        !Number.isInteger(rule.rule_order) ||
        rule.rule_order <= 0 ||
        (rule.special === 0 &&
          group.rules[group.rules.length - 1]?.rule.rule_order === rule.rule_order)
      ) {
        report(
          'invalid_rule_order',
          'rule_order',
          'the rule position must be positive and unique in its policy.',
        );
      }
      if (rule.mark_id !== null && rule.mark_code === null) {
        report(
          'unresolved_rule_mark',
          'mark',
          'its mark cannot be resolved in the source FWCloud.',
        );
      }
      const fields = captureProfileRuleMarkScripts(rule);
      if (rule.special !== 0 && rule.special !== SPECIAL_CATCHALL) {
        const reason =
          rule.special === SPECIAL_HOOKSCRIPT
            ? 'hook script rules cannot be templated yet'
            : 'the destination generates this special rule from its firewall options';
        if (groupKey)
          report('unsupported_rule_group', 'idgroup', `${reason}, so its group would be lost.`);
        if (rule.special === SPECIAL_HOOKSCRIPT && !Object.keys(fields).length) {
          diagnostics.warn(
            'unsupported_hook_rule',
            path,
            `${label} was omitted because ${reason}.`,
          );
        }
        for (const field of Object.keys(fields)) {
          report(
            field === 'mark' ? 'unsupported_rule_mark' : 'unsupported_rule_script',
            field,
            `${reason}, so its ${field} would be lost.`,
          );
        }
        continue;
      }
      for (const error of getProfileRuleMarkScriptErrors({ chain: policy.chain, ...fields })) {
        report(
          error.field.startsWith('mark') ? 'invalid_rule_mark' : 'invalid_rule_script',
          error.field,
          error.message,
        );
      }
      // Invalid associations block saving but must not hide other errors on the same rule.
      const checked = { rule, groupKey, markScripts: fields, valid };
      if (rule.special === SPECIAL_CATCHALL) {
        group.catchAll.push(checked);
        catchAllIds.push(rule.id);
      } else {
        group.rules.push(checked);
        ruleIds.push(rule.id);
      }
      if (!valid) continue;
      if (fields.mark && policy.ipVersion === 6) {
        diagnostics.warn(
          'inactive_ipv6_mark',
          `${path}.mark`,
          `${label} retains its mark, but FWCloud only marks IPv4 traffic.`,
        );
      }
      if (vyos) {
        for (const field of PROFILE_RULE_SCRIPT_FIELDS) {
          if (fields[field])
            diagnostics.warn(
              'incompatible_rule_script',
              `${path}.${field}`,
              `${label} retains ${field}, but the VyOS compiler cannot apply it.`,
            );
        }
      }
    }

    return { policies: Array.from(byType.values()), ruleIds: ruleIds.concat(catchAllIds) };
  }

  /**
   * The catch-all rule of each filter policy, in policy order: its action, state, options and
   * comment. Whatever else one holds would be lost, so it fails the capture, as a policy with more
   * than one catch-all rule does: neither has a single final action to reproduce.
   */
  private captureCatchAllRules(
    policies: PolicyRules[],
    refsOf: (ruleId: number) => SnapshotRuleRefs,
    diagnostics: CaptureDiagnostics,
  ): ProfileCatchAllRule[] {
    return policies.flatMap(({ policy, rules, catchAll }) => {
      if (!catchAll.length) return [];

      const { rule, markScripts, valid, groupKey } = catchAll[0];
      if (rules.some((entry) => entry.rule.rule_order >= rule.rule_order)) {
        diagnostics.warn(
          'nonfinal_catch_all',
          `source.policy_r[${rule.id}].rule_order`,
          `The ${policy.label} catch-all is not strictly last. The template places it after all regular rules.`,
        );
      }
      const action = getProfileCatchAllAction(rule.action);
      const { interfaces, ipObjs, vpns } = refsOf(rule.id);
      let reason: string | null = null;
      if (catchAll.length > 1) {
        reason = `${policy.label} has ${catchAll.length} catch-all rules (IDs ${catchAll.map((entry) => entry.rule.id).join(', ')}).`;
      } else if (!action) {
        reason = `its action ${rule.action} is not one of ACCEPT, DENY or REJECT.`;
      } else if (rule.fw_apply_to !== null) {
        reason = 'it only applies to one cluster node.';
      } else if (rule.negate || rule.time_start || rule.time_end) {
        reason = 'it is negated or limited to a validity period.';
      } else if (interfaces.length || ipObjs.length || vpns.length) {
        reason = 'it references interfaces or objects.';
      }
      if (reason) {
        diagnostics.error(
          'unsupported_catch_all_rule',
          `source.policy_r[${rule.id}]`,
          `Catch-all ${this.ruleLabel(rule, policy.label)} cannot be captured: ${reason}`,
        );
        return [];
      }

      if (!valid) return [];
      return [
        {
          chain: policy.chain as ProfileCatchAllRule['chain'],
          ...(groupKey ? { groupKey } : {}),
          ipVersion: policy.ipVersion as ProfileCatchAllRule['ipVersion'],
          action: action!,
          active: !!rule.active,
          options: rule.options,
          ...(rule.comment ? { comment: rule.comment } : {}),
          // A catch-all updates an existing rule. Omission would keep the destination's settings.
          mark: markScripts.mark ?? null,
          run_before: markScripts.run_before ?? null,
          run_after: markScripts.run_after ?? null,
        },
      ];
    });
  }

  /**
   * Whether a rule is still exactly one of the INPUT rules PolicyRule.insertDefaultPolicy creates:
   * "self host" accepts anything coming in through the loopback interface, and "useful ICMP" the
   * predefined ICMP group (5) as its only service. Any change (another object, a VPN, a different
   * action, disabling it, restricting it to one node, a mark or a script) makes it the user's own.
   */
  private isUntouchedDefaultRule(
    { rule, markScripts }: CheckedRule,
    policy: CapturedPolicy,
    { interfaces, ipObjs, vpns }: SnapshotRuleRefs,
    loopbackInterfaceIds: Set<number>,
  ): boolean {
    if (
      rule.idgroup != null ||
      policy.chain !== 'input' ||
      rule.action !== RULE_ACTION_ACCEPT ||
      rule.active !== 1 ||
      rule.options !== 0 ||
      rule.fw_apply_to !== null ||
      !!rule.time_start ||
      !!rule.time_end ||
      !!rule.negate ||
      Object.keys(markScripts).length > 0 ||
      vpns.length > 0
    ) {
      return false;
    }

    if (rule.comment === DefaultPolicyRuleComments.SELF_HOST_TRAFFIC) {
      return (
        ipObjs.length === 0 &&
        interfaces.length === 1 &&
        interfaces[0].position === policy.positions.in &&
        loopbackInterfaceIds.has(interfaces[0].interface)
      );
    }

    if (rule.comment === DefaultPolicyRuleComments.USEFUL_ICMP) {
      return (
        interfaces.length === 0 &&
        ipObjs.length === 1 &&
        ipObjs[0].position === policy.positions.service &&
        Number(ipObjs[0].ipobj_g) === DEFAULT_ICMP_SERVICE_GROUP
      );
    }

    return false;
  }

  /**
   * Maps one policy_r row into the provision vocabulary, or explains why it cannot
   * be represented without broadening the original rule.
   */
  private captureRule(
    rule: SnapshotRuleRow,
    policy: CapturedPolicy,
    { interfaces: interfaceRefs, ipObjs: ipObjRefs, vpns: vpnRefs }: SnapshotRuleRefs,
    vpnObjects: Map<string, SnapshotProvisionObject>,
    roleByInterfaceId: Map<number, string>,
    lookup: SnapshotObjectLookup,
    values: SnapshotValueCollector,
  ): SnapshotCapture<SnapshotProvisionRule> {
    const isNat = policy.chain === 'snat' || policy.chain === 'dnat';

    if (!isNat && rule.action !== RULE_ACTION_ACCEPT && rule.action !== RULE_ACTION_DENY) {
      return {
        code: 'unsupported_rule_action',
        reason: 'only ACCEPT and DENY actions are supported.',
      };
    }

    const { positions } = policy;
    if (
      vpnRefs.some(
        (ref) =>
          !vpnObjects.has(ref.connectionKey) ||
          ![positions.source, positions.destination].includes(ref.position),
      )
    ) {
      return {
        code: 'unresolved_policy_vpn',
        reason: 'it contains a VPN reference that cannot be represented by a captured VPN client.',
      };
    }
    const inRefs = interfaceRefs.filter((ref) => ref.position === positions.in);
    const outRefs = interfaceRefs.filter((ref) => ref.position === positions.out);

    if (interfaceRefs.length !== inRefs.length + outRefs.length) {
      return {
        code: 'unsupported_interface_position',
        reason: 'it references interfaces in positions the vocabulary cannot express.',
      };
    }

    const refsByPosition = new Map<number, SnapshotObjectRef[]>();
    for (const ref of ipObjRefs) {
      if (!policy.objectPositions.has(ref.position)) {
        return {
          code: 'unsupported_object_position',
          reason: 'it references objects in positions the vocabulary cannot express.',
        };
      }
      addToList(refsByPosition, ref.position, ref);
    }

    const at = (position: number | undefined) =>
      position === undefined ? [] : (refsByPosition.get(position) ?? []);
    const objects = (position: number | undefined) =>
      this.captureObjects(at(position), roleByInterfaceId, lookup, values);
    // Checked above: every VPN reference is a captured client in the source or destination.
    const vpnClientsAt = (position: number | undefined) =>
      vpnRefs
        .filter((ref) => ref.position === position)
        .map((ref) => vpnObjects.get(ref.connectionKey)!);
    const services = (position: number | undefined) =>
      this.captureServices(at(position), lookup, values);

    const sides = {
      source: objects(positions.source),
      destination: objects(positions.destination),
      services: services(positions.service),
      translatedSource: objects(positions.translatedSource),
      translatedDestination: objects(positions.translatedDestination),
      translatedService: services(positions.translatedService),
    };
    const failed = captureFailure(Object.values(sides));

    if (failed) {
      return failed;
    }

    const inRoles = inRefs.map((ref) => roleByInterfaceId.get(ref.interface));
    const outRoles = outRefs.map((ref) => roleByInterfaceId.get(ref.interface));

    if (inRoles.some((role) => !role) || outRoles.some((role) => !role)) {
      return UNRESOLVED_INTERFACE;
    }

    const roleValue = (roles: string[]) => (roles.length === 1 ? roles[0] : roles);

    const captured: SnapshotProvisionRule = {
      chain: policy.chain,
      ruleOrder: rule.rule_order,
      ipVersion: policy.ipVersion,
      action: rule.action === RULE_ACTION_DENY ? 'deny' : 'accept',
      active: !!rule.active,
      options: rule.options,
      ...(rule.time_start != null ? { time_start: policyRuleDateKey(rule.time_start) } : {}),
      ...(rule.time_end != null ? { time_end: policyRuleDateKey(rule.time_end) } : {}),
    };

    if (inRoles.length) {
      captured.inRole = roleValue(inRoles);
    }

    if (outRoles.length) {
      captured.outRole = roleValue(outRoles);
    }

    const fields: [keyof SnapshotProvisionRule, unknown[]][] = [
      ['source', [...capturedValue(sides.source), ...vpnClientsAt(positions.source)]],
      [
        'destination',
        [...capturedValue(sides.destination), ...vpnClientsAt(positions.destination)],
      ],
      ['services', capturedValue(sides.services)],
      ['translatedSource', capturedValue(sides.translatedSource)],
      ['translatedDestination', capturedValue(sides.translatedDestination)],
      ['translatedService', capturedValue(sides.translatedService)],
    ];

    for (const [field, items] of fields) {
      if (items.length > 0) {
        (captured as unknown as Record<string, unknown>)[field] = items;
      }
    }

    if (rule.comment) {
      captured.comment = rule.comment;
    }

    if (rule.negate) {
      captured.negate = rule.negate;
      const negationError = getProvisionRuleNegationError({
        ...captured,
        ipVersion: policy.ipVersion as 4 | 6,
        inRoles: inRoles as string[],
        outRoles: outRoles as string[],
        source: captured.source ?? [],
        destination: captured.destination ?? [],
        services: captured.services ?? [],
        translatedSource: captured.translatedSource ?? [],
        translatedDestination: captured.translatedDestination ?? [],
        translatedServices: captured.translatedService ?? [],
      });

      if (negationError) {
        return { code: 'invalid_rule_negation', reason: negationError };
      }
    }

    return { value: captured };
  }

  /**
   * Maps objects into the provision vocabulary. Predefined objects and groups
   * are referenced by id; custom DNS objects, hosts and groups keep external snapshots;
   * an assigned IP keeps its exact address and owner; only
   * an actual interface object becomes a role reference. Other addresses become parameters.
   */
  private captureObjects(
    refs: SnapshotObjectRef[],
    roleByInterfaceId: Map<number, string>,
    lookup: SnapshotObjectLookup,
    values: SnapshotValueCollector,
  ): SnapshotCapture<SnapshotProvisionObject[]> {
    const captured: SnapshotProvisionObject[] = [];

    for (const ref of refs) {
      if ([ref.ipobj, ref.ipobj_g, ref.interface].filter((id) => id > 0).length !== 1) {
        return {
          code: 'ambiguous_object_reference',
          reason: 'ambiguous IP/interface object reference.',
        };
      }
      if (ref.ipobj_g > 0) {
        const group = lookup.groups.get(ref.ipobj_g);

        if (!group) {
          return {
            code: 'unresolved_group',
            reason: `object group ${ref.ipobj_g} no longer exists.`,
          };
        }
        if (group.fwcloud === null) {
          captured.push({ kind: 'stdGroup', id: group.id, name: group.name });
          continue;
        }

        const reference = values.defineGroup(group);
        if (!reference) {
          return {
            code: 'unsupported_group',
            reason: `group ${group.id} has unsupported address group type ${group.type}.`,
          };
        }
        captured.push(reference);
        continue;
      }

      if (ref.ipobj === undefined || ref.ipobj <= 0) {
        const role = ref.interface > 0 ? roleByInterfaceId.get(ref.interface) : undefined;

        if (!role) return UNRESOLVED_INTERFACE;

        captured.push({ kind: 'interfaceRole', role });
        continue;
      }

      const ipobj = lookup.objects.get(ref.ipobj);

      if (!ipobj) {
        return { code: 'unresolved_object', reason: `IP object ${ref.ipobj} no longer exists.` };
      }

      if (ipobj.fwcloud === null) {
        captured.push({ kind: 'std', id: ipobj.id, name: ipobj.name });
        continue;
      }

      const reference = values.defineHostOrDns(ipobj);
      if (reference) {
        captured.push(reference);
        continue;
      }

      if (ipobj.interface !== null && roleByInterfaceId.has(ipobj.interface)) {
        const address = values.getInterfaceAddress(ipobj.id);
        if (!address) {
          return {
            code: 'unresolved_object',
            reason: 'the assigned interface address is unresolved.',
          };
        }
        captured.push({ ...address });
        continue;
      }

      if (
        ipobj.type === REPLICATION_PROFILE_IPOBJ_TYPE_RANGE &&
        ipobj.range_start &&
        ipobj.range_end
      ) {
        captured.push({
          kind: 'range',
          value: values.defineAddress(
            'range',
            `${ipobj.range_start}-${ipobj.range_end}`,
            ipobj.name,
          ),
          name: ipobj.name,
        });
        continue;
      }

      if (
        ipobj.type !== REPLICATION_PROFILE_IPOBJ_TYPE_ADDRESS &&
        ipobj.type !== REPLICATION_PROFILE_IPOBJ_TYPE_NETWORK
      ) {
        return {
          code: 'unsupported_object',
          reason: `object ${ipobj.id} is of a type the vocabulary cannot express.`,
        };
      }

      const kind = ipobj.type === REPLICATION_PROFILE_IPOBJ_TYPE_NETWORK ? 'network' : 'address';

      captured.push({
        kind,
        value: values.defineAddress(kind, ipObjCidr(ipobj.address, ipobj.netmask), ipobj.name),
        name: ipobj.name,
      });
    }

    return { value: captured };
  }

  /** Predefined services/groups by id; custom services/groups as complete external snapshots. */
  private captureServices(
    refs: SnapshotObjectRef[],
    lookup: SnapshotObjectLookup,
    values: SnapshotValueCollector,
  ): SnapshotCapture<SnapshotProvisionService[]> {
    const captured: SnapshotProvisionService[] = [];

    for (const ref of refs) {
      const group = ref.ipobj_g > 0;
      const service = group ? lookup.groups.get(ref.ipobj_g) : lookup.objects.get(ref.ipobj);

      if (service && service.fwcloud === null) {
        captured.push({ kind: group ? 'stdGroup' : 'std', id: service.id, name: service.name });
        continue;
      }

      const reference = service && values.defineService(service);
      if (!reference) {
        return {
          code: service ? 'unsupported_service' : 'unresolved_service',
          reason: service
            ? `service ${service.id} has unsupported object type ${service.type}.`
            : `service reference (object ${ref.ipobj}, group ${ref.ipobj_g}) no longer exists.`,
        };
      }
      captured.push(reference);
    }

    return { value: captured };
  }

  /** Routing tables with their routes, and the policy routing rules. */
  private async captureRouting(
    firewallId: number,
    roleByInterfaceId: Map<number, string>,
    values: SnapshotValueCollector,
    diagnostics: CaptureDiagnostics,
    fwCloudId: number,
  ): Promise<Record<string, unknown> | null> {
    const tables = await dbQuery<{
      id: number;
      number: number;
      name: string;
      comment: string | null;
    }>('SELECT id, number, name, comment FROM routing_table WHERE firewall = ? ORDER BY number', [
      firewallId,
    ]);

    if (tables.length === 0) {
      return null;
    }

    const tableIds = tables.map((table) => table.id);
    const [routes, rules] = await Promise.all([
      dbQuery<{
        id: number;
        routing_table: number;
        gateway: number | null;
        interface: number | null;
        active: number;
        comment: string | null;
        route_order: number;
        fw_apply_to: number | null;
      }>(
        `SELECT id, routing_table, gateway, interface, active, comment, route_order, fw_apply_to FROM route
         WHERE routing_table IN (${sqlPlaceholders(tableIds.length)}) ORDER BY routing_table, route_order`,
        tableIds,
      ),
      dbQuery<{
        id: number;
        routing_table: number;
        active: number;
        comment: string | null;
        rule_order: number;
        fw_apply_to: number | null;
      }>(
        `SELECT id, routing_table, active, comment, rule_order, fw_apply_to FROM routing_r
         WHERE routing_table IN (${sqlPlaceholders(tableIds.length)}) ORDER BY rule_order`,
        tableIds,
      ),
    ]);
    const [routeRefs, ruleRefs] = await Promise.all([
      this.loadJoinRefs('route', routes),
      this.loadJoinRefs('routing_r', rules),
    ]);
    const lookup = await this.loadObjectLookup(fwCloudId, [
      ...Array.from(routeRefs.refs.values()).flat(),
      ...Array.from(ruleRefs.refs.values()).flat(),
      ...routes.filter((route) => route.gateway).map((route) => ({ ipobj: route.gateway! })),
    ]);
    const tableById = new Map(tables.map((table) => [table.id, table]));
    const routesByTable = new Map<number, typeof routes>();
    for (const route of routes) addToList(routesByTable, route.routing_table, route);
    const keyOf = (tableId: number) => `table_${tableById.get(tableId)!.number}`;

    const capturedTables = tables.map((table) => ({
      key: keyOf(table.id),
      number: table.number,
      name: table.name,
      ...(table.comment ? { comment: table.comment } : {}),
      routes: (routesByTable.get(table.id) ?? []).flatMap((route) => {
        const label = `Route ${route.route_order} of routing table ${table.number}`;
        const destination = this.captureObjects(
          routeRefs.refs.get(route.id) ?? [],
          roleByInterfaceId,
          lookup,
          values,
        );
        const gateway = route.gateway
          ? this.captureObjects([{ ipobj: route.gateway }], roleByInterfaceId, lookup, values)
          : { value: [] as SnapshotProvisionObject[] };
        const interfaceRole = route.interface ? roleByInterfaceId.get(route.interface) : undefined;
        const skip = (failure: CaptureFailure) =>
          skipEntry(diagnostics, `source.route[${route.id}]`, label, failure);
        const reason = entrySkipReason(route, 'route');
        if (reason) return skip(reason);
        if (routeRefs.unsupported.has(route.id)) {
          return skip({
            code: 'unsupported_route_vpn',
            reason: 'VPN references cannot be templated yet.',
          });
        }
        if ('reason' in destination) return skip(destination);
        if ('reason' in gateway) return skip(gateway);
        if (route.interface && !interfaceRole) return skip(UNRESOLVED_INTERFACE);

        const [gatewayObject] = gateway.value;
        return [
          {
            destination: destination.value,
            ...(gatewayObject ? { gateway: gatewayObject } : {}),
            ...(interfaceRole ? { interfaceRole } : {}),
            ...(route.comment ? { comment: route.comment } : {}),
          },
        ];
      }),
    }));

    const capturedRules = rules.flatMap((rule) => {
      const label = `Routing rule ${rule.rule_order}`;
      const from = this.captureObjects(
        ruleRefs.refs.get(rule.id) ?? [],
        roleByInterfaceId,
        lookup,
        values,
      );
      const skip = (failure: CaptureFailure) =>
        skipEntry(diagnostics, `source.routing_r[${rule.id}]`, label, failure);
      const reason = entrySkipReason(rule, 'rule');
      if (reason) return skip(reason);
      if (ruleRefs.unsupported.has(rule.id)) {
        return skip({
          code: 'unsupported_routing_dependency',
          reason: 'VPN and mark references cannot be templated yet.',
        });
      }
      if ('reason' in from) return skip(from);

      return [
        {
          from: from.value,
          table: keyOf(rule.routing_table),
          ...(rule.comment ? { comment: rule.comment } : {}),
        },
      ];
    });

    return { tables: capturedTables, rules: capturedRules };
  }

  /** DHCP servers, Keepalived and HAProxy rules of the source. */
  private async captureSystem(
    firewall: SnapshotFirewallRow,
    topologyNodes: SnapshotTopologyNode[] | null,
    nodeRoleById: Map<number, string>,
    roleByInterfaceId: Map<number, string>,
    values: SnapshotValueCollector,
    diagnostics: CaptureDiagnostics,
    fwCloudId: number,
  ): Promise<Record<string, unknown> | null> {
    const [dhcp, keepalived, haproxy] = await Promise.all([
      dbQuery<{
        id: number;
        rule_type: number;
        rule_order: number;
        active: number;
        network: number | null;
        range: number | null;
        router: number | null;
        max_lease: number;
        comment: string | null;
        fw_apply_to: number | null;
      }>(
        'SELECT id, rule_type, rule_order, active, network, `range`, router, max_lease, comment, fw_apply_to FROM dhcp_r WHERE firewall = ? ORDER BY rule_order',
        [firewall.id],
      ),
      dbQuery<SnapshotSystemRuleRow & { interface: number | null; master_node: number | null }>(
        'SELECT id, rule_type, cfg_text, style, rule_order, active, interface, master_node, comment, fw_apply_to FROM keepalived_r WHERE firewall = ? ORDER BY rule_order',
        [firewall.id],
      ),
      dbQuery<
        SnapshotSystemRuleRow & {
          frontend_ip: number | null;
          frontend_port: number | null;
          backend_port: number | null;
        }
      >(
        'SELECT id, rule_type, cfg_text, style, rule_order, active, frontend_ip, frontend_port, backend_port, comment, fw_apply_to FROM haproxy_r WHERE firewall = ? ORDER BY rule_order',
        [firewall.id],
      ),
    ]);

    // Node-local manual rules cannot be widened to the entire destination cluster.
    // The system template currently represents the master's shared service policy only.
    if (firewall.cluster) {
      const localManual = await dbQuery<{ id: number; firewall: number }>(
        'SELECT id, firewall FROM haproxy_r WHERE rule_type = 2 AND firewall <> ? AND firewall IN (SELECT id FROM firewall WHERE cluster = ?)',
        [firewall.id, firewall.cluster],
      );
      for (const row of localManual) {
        diagnostics.error(
          'unsupported_node_configuration',
          `source.haproxy_r[${row.id}]`,
          `HAProxy manual configuration ${row.id} on firewall ${row.firewall} cannot be captured: node-local manual configurations are unsupported.`,
        );
      }
    }

    if (!dhcp.length && !keepalived.length && !haproxy.length) {
      return null;
    }

    const structuredHAProxy = haproxy.filter((row) => row.rule_type === 1);
    const [dhcpRefs, keepalivedRefs, haproxyRefs] = await Promise.all([
      this.loadJoinRefs('dhcp_r', dhcp),
      this.loadJoinRefs('keepalived_r', keepalived),
      this.loadJoinRefs('haproxy_r', structuredHAProxy),
    ]);
    const singles = [
      ...dhcp.flatMap((row) => [row.network, row.range, row.router]),
      ...structuredHAProxy.flatMap((row) => [row.frontend_ip, row.frontend_port, row.backend_port]),
    ]
      .filter((id): id is number => !!id)
      .map((ipobj) => ({ ipobj }));
    const lookup = await this.loadObjectLookup(fwCloudId, [
      ...singles,
      ...[dhcpRefs, keepalivedRefs, haproxyRefs].flatMap((refs) =>
        Array.from(refs.refs.values()).flat(),
      ),
    ]);
    const nodes = firewall.cluster
      ? (
          await dbQuery<{ id: number }>(
            'SELECT id FROM firewall WHERE cluster = ? ORDER BY fwmaster DESC, id',
            [firewall.cluster],
          )
        ).map((row) => row.id)
      : [firewall.id];

    const one = (id: number | null) =>
      id
        ? this.captureObjects([{ ipobj: id }], roleByInterfaceId, lookup, values)
        : { value: [] as SnapshotProvisionObject[] };
    const port = (id: number | null) =>
      id
        ? this.captureServices([{ ipobj: id }], lookup, values)
        : { value: [] as SnapshotProvisionService[] };

    return {
      dhcp: dhcp.flatMap((row) => {
        const label = `DHCP rule ${row.rule_order}`;
        if (row.rule_type !== 1) {
          return skipEntry(diagnostics, `source.dhcp_r[${row.id}]`, label, {
            code: 'unsupported_dhcp_rule',
            reason:
              'templates only support DHCP servers. Fixed IPs and raw configuration were omitted.',
          });
        }
        const captures = {
          network: one(row.network),
          range: one(row.range),
          router: one(row.router),
          dns: this.captureObjects(
            dhcpRefs.refs.get(row.id) ?? [],
            roleByInterfaceId,
            lookup,
            values,
          ),
        };
        const reason = entrySkipReason(row, 'rule') ?? captureFailure(Object.values(captures));
        return reason
          ? skipEntry(diagnostics, `source.dhcp_r[${row.id}]`, label, reason)
          : [
              {
                network: capturedValue(captures.network)[0],
                range: capturedValue(captures.range)[0],
                router: capturedValue(captures.router)[0],
                dns: capturedValue(captures.dns),
                maxLease: row.max_lease,
                ...(row.comment ? { comment: row.comment } : {}),
              },
            ];
      }),
      keepalived: keepalived.flatMap((row) => {
        const label = `Keepalived rule ${row.rule_order}`;
        const settings = captureSystemRuleSettings(row, 'Keepalived', diagnostics);
        if (!settings) return [];
        // "Apply to" travels as the node's role, as for policy rules; it is never widened.
        const nodeRole = row.fw_apply_to === null ? undefined : nodeRoleById.get(row.fw_apply_to);
        if (row.fw_apply_to !== null && !nodeRole) {
          // FWCloud keeps fw_apply_to when a cluster becomes a firewall.
          return skipEntry(diagnostics, `source.keepalived_r[${row.id}].fw_apply_to`, label, {
            code: 'unresolved_keepalived_node',
            reason:
              row.fw_apply_to === firewall.id
                ? 'it only applies to this firewall as a node of the cluster it belonged to.'
                : 'it only applies to a firewall that is not a node of the source.',
          });
        }
        const node = nodeRole ? { nodeRole } : {};
        if (row.rule_type === 2) {
          return [
            { ...settings, ...node, ...(row.comment !== null ? { comment: row.comment } : {}) },
          ];
        }
        const virtualIps = this.captureObjects(
          keepalivedRefs.refs.get(row.id) ?? [],
          roleByInterfaceId,
          lookup,
          values,
        );
        const interfaceRole = row.interface ? roleByInterfaceId.get(row.interface) : undefined;
        // Clusters reference the master by its node role; a firewall is its own master.
        const nodeIndex = row.master_node ? nodes.indexOf(row.master_node) : 0;
        const masterNode = topologyNodes ? topologyNodes[nodeIndex]?.role : undefined;
        const reason = !interfaceRole
          ? UNRESOLVED_INTERFACE
          : nodeIndex < 0 || (topologyNodes && !masterNode)
            ? {
                code: 'unresolved_master_node',
                reason: 'its master node is not a node of the source.',
              }
            : captureFailure([virtualIps]);
        return reason
          ? skipEntry(diagnostics, `source.keepalived_r[${row.id}]`, label, reason)
          : [
              {
                ...settings,
                interfaceRole,
                virtualIps: capturedValue(virtualIps),
                ...(masterNode ? { masterNode } : {}),
                ...node,
                ...(row.comment ? { comment: row.comment } : {}),
              },
            ];
      }),
      haproxy: haproxy.flatMap((row) => {
        const label = `HAProxy rule ${row.rule_order}`;
        const settings = captureSystemRuleSettings(row, 'HAProxy', diagnostics);
        if (!settings) return [];
        if (row.rule_type === 2) {
          return [{ ...settings, ...(row.comment !== null ? { comment: row.comment } : {}) }];
        }
        const captures = {
          frontendIp: one(row.frontend_ip),
          frontendService: port(row.frontend_port),
          backendIps: this.captureObjects(
            haproxyRefs.refs.get(row.id) ?? [],
            roleByInterfaceId,
            lookup,
            values,
          ),
          backendService: port(row.backend_port),
        };
        const reason = entrySkipReason(row, 'rule') ?? captureFailure(Object.values(captures));
        return reason
          ? skipEntry(diagnostics, `source.haproxy_r[${row.id}]`, label, reason)
          : [
              {
                frontendIp: capturedValue(captures.frontendIp)[0],
                ...settings,
                frontendService: capturedValue(captures.frontendService)[0],
                backendIps: capturedValue(captures.backendIps),
                backendService: capturedValue(captures.backendService)[0],
                ...(row.comment ? { comment: row.comment } : {}),
              },
            ];
      }),
    };
  }

  /**
   * Reads the `<table>__ipobj` / `<table>__ipobj_g` references of routing and
   * system rows, and flags the rows holding references (VPN, marks) that
   * cannot be templated.
   */
  private async loadJoinRefs(
    table: 'route' | 'routing_r' | 'dhcp_r' | 'keepalived_r' | 'haproxy_r',
    rows: { id: number }[],
  ): Promise<{ refs: Map<number, SnapshotObjectRef[]>; unsupported: Set<number> }> {
    const refs = new Map<number, SnapshotObjectRef[]>();
    const unsupported = new Set<number>();

    if (rows.length === 0) {
      return { refs, unsupported };
    }

    const ids = rows.map((row) => row.id);
    const column = table === 'route' ? 'route' : 'rule';
    const routing = table === 'route' || table === 'routing_r';
    const unsupportedSuffixes = routing
      ? ['openvpn', 'openvpn_prefix', 'wireguard', 'wireguard_prefix', 'ipsec', 'ipsec_prefix']
      : [];
    if (table === 'routing_r') unsupportedSuffixes.push('mark');
    const placeholders = sqlPlaceholders(ids.length);
    const [objects, groups, unsupportedRows] = await Promise.all([
      dbQuery<{ owner: number; ipobj: number; order: number }>(
        `SELECT ${column} AS owner, ipobj, \`order\` FROM ${table}__ipobj WHERE ${column} IN (${placeholders})`,
        ids,
      ),
      routing
        ? dbQuery<{ owner: number; ipobj_g: number; order: number }>(
            `SELECT ${column} AS owner, ipobj_g, \`order\` FROM ${table}__ipobj_g WHERE ${column} IN (${placeholders})`,
            ids,
          )
        : Promise.resolve([]),
      Promise.all(
        unsupportedSuffixes.map((suffix) =>
          dbQuery<{ owner: number }>(
            `SELECT ${column} AS owner FROM ${table}__${suffix} WHERE ${column} IN (${placeholders})`,
            ids,
          ),
        ),
      ),
    ]);

    [...objects, ...groups]
      .sort((a, b) => a.order - b.order)
      .forEach((row) =>
        addToList(
          refs,
          row.owner,
          'ipobj_g' in row ? { ipobj_g: row.ipobj_g } : { ipobj: row.ipobj },
        ),
      );

    unsupportedRows.flat().forEach((row) => unsupported.add(row.owner));

    return { refs, unsupported };
  }

  /** Objects and groups referenced by a capture, including whether they are predefined (NULL fwcloud). */
  private async loadObjectLookup(
    fwCloudId: number,
    refs: SnapshotObjectRef[],
  ): Promise<SnapshotObjectLookup> {
    const objectIds = Array.from(new Set(refs.map((ref) => ref.ipobj).filter((id) => id > 0)));
    const groupIds = Array.from(new Set(refs.map((ref) => ref.ipobj_g).filter((id) => id > 0)));

    const [objects, groups] = await Promise.all([
      objectIds.length
        ? dbQuery<SnapshotIpObjRow>(
            `SELECT id, name, type, ip_version, address, netmask, interface, fwcloud, range_start, range_end
             FROM ipobj WHERE (fwcloud IS NULL OR fwcloud = ?) AND id IN (${sqlPlaceholders(objectIds.length)})`,
            [fwCloudId, ...objectIds],
          )
        : Promise.resolve([] as SnapshotIpObjRow[]),
      groupIds.length
        ? dbQuery<SnapshotGroupRow>(
            `SELECT id, name, type, fwcloud FROM ipobj_g WHERE (fwcloud IS NULL OR fwcloud = ?) AND id IN (${sqlPlaceholders(groupIds.length)})`,
            [fwCloudId, ...groupIds],
          )
        : Promise.resolve([] as SnapshotGroupRow[]),
    ]);

    return {
      objects: new Map(objects.map((row) => [Number(row.id), { ...row, type: Number(row.type) }])),
      groups: new Map(groups.map((row) => [Number(row.id), row])),
    };
  }

  /**
   * Captures every configured IPv4 and IPv6 address on a source interface as parameters,
   * which is what lets the operator assign different IPs when the template is
   * applied to another firewall.
   */
  private async captureInterfaceAddresses(
    iface: SnapshotInterfaceRow,
    role: string,
    addresses: SnapshotIpObjRow[],
    values: SnapshotValueCollector,
    fwCloudId: number,
    diagnostics: CaptureDiagnostics,
  ): Promise<PolicyReplicationProvisionAddress[]> {
    const captured: PolicyReplicationProvisionAddress[] = [];

    for (const address of addresses) {
      const label = `Interface "${iface.name}" (role "${role}"), object "${address.name}" (address "${address.address}", netmask "${address.netmask ?? ''}", IPv${address.ip_version})`;
      if (address.type !== REPLICATION_PROFILE_IPOBJ_TYPE_ADDRESS) {
        diagnostics.error(
          'unsupported_interface_object',
          `source.ipobj[${address.id}].type`,
          `${label} cannot be captured: unsupported interface object type ${address.type}. An address object is required.`,
        );
        continue;
      }

      const literal = ipObjCidr(address.address, address.netmask);
      const parsed = parseReplicationProfileAddress(literal, address.ip_version as 4 | 6);
      const metadata = {
        comment: address.comment ?? null,
        diff_serv: address.diff_serv ?? null,
        options: (normalizeProfileObjectOptions(address.options) ?? null) as number | null,
      };
      // Legacy interface addresses carry zeroes in the service port columns. Any other
      // configured object field must pass the address API schema instead of being omitted.
      const original = Object.fromEntries(
        Object.entries(address).filter(
          ([field, value]) =>
            OBJECT_DATA_FIELDS.has(field) &&
            !((field.endsWith('_port_start') || field.endsWith('_port_end')) && value === 0),
        ),
      );
      const invalid = await validateProfileObjectSnapshot(
        {
          ...original,
          ...metadata,
        },
        REPLICATION_PROFILE_IPOBJ_TYPE_ADDRESS,
        fwCloudId,
        { checkDestination: false },
      );
      if (invalid || !parsed || (address.ip_version !== 4 && address.ip_version !== 6)) {
        diagnostics.error(
          'invalid_interface_address',
          `source.ipobj[${address.id}]`,
          `${label} cannot be captured: ${invalid ?? 'the address, family or netmask cannot be represented by the template.'}`,
        );
        continue;
      }

      const declared: PolicyReplicationProvisionAddress = {
        value: values.defineInterfaceAddress(role, captured.length, literal, parsed.ipVersion),
        name: address.name,
        ipVersion: parsed.ipVersion,
        ...metadata,
      };
      values.registerInterfaceAddress(address.id, role, captured.length, declared);
      captured.push(declared);
    }

    return captured;
  }

  private async loadInterfaceAddresses(
    interfaceIds: number[],
  ): Promise<Map<number, SnapshotIpObjRow[]>> {
    if (interfaceIds.length === 0) {
      return new Map();
    }

    const rows = await dbQuery<SnapshotIpObjRow>(
      `SELECT id, interface, ${PROFILE_OBJECT_DATA_FIELDS.join(', ')} FROM ipobj
       WHERE interface IN (${sqlPlaceholders(interfaceIds.length)})
       ORDER BY id`,
      interfaceIds,
    );

    const byInterface = new Map<number, SnapshotIpObjRow[]>();

    for (const row of rows) {
      addToList(byInterface, row.interface!, row);
    }

    return byInterface;
  }

  private async loadRuleInterfaceRefs(
    ruleIds: number[],
  ): Promise<Map<number, SnapshotRuleInterfaceRow[]>> {
    if (ruleIds.length === 0) {
      return new Map();
    }

    const rows = await dbQuery<SnapshotRuleInterfaceRow>(
      `SELECT rule, interface, position FROM policy_r__interface WHERE rule IN (${sqlPlaceholders(ruleIds.length)})`,
      ruleIds,
    );

    return this.groupByRule(rows);
  }

  private async loadRuleIpObjRefs(ruleIds: number[]): Promise<Map<number, SnapshotRuleIpObjRow[]>> {
    if (ruleIds.length === 0) {
      return new Map();
    }

    const rows = await dbQuery<SnapshotRuleIpObjRow>(
      `SELECT rule, ipobj, ipobj_g, interface, position FROM policy_r__ipobj WHERE rule IN (${sqlPlaceholders(ruleIds.length)}) ORDER BY position_order`,
      ruleIds,
    );

    return this.groupByRule(rows);
  }

  /** VPN references retain their side and identity when the client was captured. */
  private async loadRuleVpnRefs(ruleIds: number[]): Promise<Map<number, SnapshotRuleVpnRef[]>> {
    if (ruleIds.length === 0) {
      return new Map();
    }

    const results = await Promise.all(
      VPN_RELATION_TABLES.map(async ({ table, column, ownerKind }) => {
        const rows = await dbQuery<{ rule: number; position: number; vpn: number }>(
          `SELECT rule, position, ${column} AS vpn FROM ${table} WHERE rule IN (${sqlPlaceholders(ruleIds.length)}) ORDER BY position_order`,
          ruleIds,
        );
        return rows.map((row) => ({
          rule: row.rule,
          position: row.position,
          connectionKey: `${ownerKind}:${row.vpn}`,
        }));
      }),
    );

    return this.groupByRule(results.flat());
  }

  private groupByRule<T extends { rule: number }>(rows: T[]): Map<number, T[]> {
    const grouped = new Map<number, T[]>();

    rows.forEach((row) => addToList(grouped, row.rule, row));

    return grouped;
  }

  private ruleLabel(rule: SnapshotRuleRow, policy: string): string {
    const comment = (rule.comment ?? '').trim();

    const label = comment
      ? `${policy} rule ${rule.rule_order} ("${comment}")`
      : `${policy} rule ${rule.rule_order}`;
    return `${label} [id ${rule.id}${rule.active ? '' : ', disabled'}]`;
  }
}
