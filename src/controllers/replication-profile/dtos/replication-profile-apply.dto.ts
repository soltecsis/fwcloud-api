import { Type } from 'class-transformer';
import {
  IsIn,
  IsBoolean,
  IsInt,
  IsObject,
  IsOptional,
  IsPositive,
  IsString,
  Matches,
  ValidateNested,
  ValidationArguments,
  ValidationOptions,
  ValidatorConstraint,
  ValidatorConstraintInterface,
  registerDecorator,
} from 'class-validator';
import {
  POLICY_REPLICATION_APPLICATION_MODES,
  POLICY_REPLICATION_MODES,
  type PolicyReplicationApplicationMode,
  type PolicyReplicationInterfaceAddressOverrides,
} from '../../../models/replication-profile/policy-replication.types';
import type { ProfileObjectReplacement } from '../../../models/replication-profile/replication-profile-object-reference';
import {
  asReplicationProfileNonEmptyString,
  asReplicationProfileRecord,
  REPLICATION_PROFILE_TARGET_KINDS,
} from '../../../models/replication-profile/replication-profile.constants';

/** A SHA-256 hex digest, as getReplicationProfileModelHash() returns it. */
export const REPLICATION_PROFILE_PREVIEW_HASH = /^[0-9a-f]{64}$/;

@ValidatorConstraint()
class IsRoleIdMapConstraint implements ValidatorConstraintInterface {
  validate(value: unknown): boolean {
    const record = asReplicationProfileRecord(value);
    if (!record) {
      return false;
    }

    return Object.entries(record).every(
      ([role, id]) =>
        asReplicationProfileNonEmptyString(role) !== null &&
        typeof id === 'number' &&
        Number.isInteger(id) &&
        id > 0,
    );
  }

  defaultMessage(args: ValidationArguments): string {
    return `${args.property} must be an object mapping role names to positive integer ids`;
  }
}

export function IsRoleIdMap(validationOptions?: ValidationOptions) {
  return function (object: object, propertyName: string) {
    registerDecorator({
      name: 'isRoleIdMap',
      target: object.constructor,
      propertyName: propertyName,
      constraints: [],
      options: validationOptions,
      validator: IsRoleIdMapConstraint,
    });
  };
}

@ValidatorConstraint()
class IsRoleNameMapConstraint implements ValidatorConstraintInterface {
  validate(value: unknown): boolean {
    const record = asReplicationProfileRecord(value);
    if (!record) {
      return false;
    }

    return Object.entries(record).every(
      ([role, name]) =>
        asReplicationProfileNonEmptyString(role) !== null &&
        asReplicationProfileNonEmptyString(name) !== null,
    );
  }

  defaultMessage(args: ValidationArguments): string {
    return `${args.property} must be an object mapping role names to interface names`;
  }
}

function IsRoleNameMap(validationOptions?: ValidationOptions) {
  return function (object: object, propertyName: string) {
    registerDecorator({
      name: 'isRoleNameMap',
      target: object.constructor,
      propertyName: propertyName,
      constraints: [],
      options: validationOptions,
      validator: IsRoleNameMapConstraint,
    });
  };
}

export class ReplicationProfileApplyTargetDto {
  @IsIn(REPLICATION_PROFILE_TARGET_KINDS)
  kind: string;

  @IsInt()
  @IsPositive()
  id: number;
}

export class ReplicationProfileApplySourceProfileDto {
  @IsInt()
  @IsPositive()
  firewallId: number;

  @IsRoleIdMap()
  interfaceRoles: Record<string, number>;

  @IsOptional()
  @IsRoleIdMap()
  nodeRoles?: Record<string, number>;
}

export class ReplicationProfileApplyDto {
  /** Convert referenced VPN clients into IP objects instead of recreating VPN configurations. */
  @IsOptional()
  @IsBoolean()
  convertVpnReferencesToIp?: boolean;

  // Optional: provisioning profiles are applied with just the target (no source).
  @IsOptional()
  @ValidateNested()
  @Type(() => ReplicationProfileApplySourceProfileDto)
  sourceProfile?: ReplicationProfileApplySourceProfileDto;

  @ValidateNested()
  @Type(() => ReplicationProfileApplyTargetDto)
  target: ReplicationProfileApplyTargetDto;

  @IsOptional()
  @IsRoleIdMap()
  interfaceRoleMapping?: Record<string, number>;

  @IsOptional()
  @IsRoleIdMap()
  nodeRoleMapping?: Record<string, number>;

  /**
   * Provisioning profiles only: role → name of an existing target interface
   * (e.g. one discovered by the wizard) to bind instead of creating a new one.
   */
  @IsOptional()
  @IsRoleNameMap()
  interfaceNameMapping?: Record<string, string>;

  /** Application-local IP names, addresses and comments, by interface role. */
  @IsOptional()
  @IsObject()
  interfaceAddressOverrides?: PolicyReplicationInterfaceAddressOverrides;

  @IsIn(POLICY_REPLICATION_MODES)
  mode: string;

  /** Select the provisioning policy for a dry_run without enabling writes. */
  @IsOptional()
  @IsIn(POLICY_REPLICATION_APPLICATION_MODES)
  previewMode?: PolicyReplicationApplicationMode;

  /**
   * Values for the profile's declared parameters, keyed by parameter name.
   * They are what turn a reusable template into concrete policy on this target.
   */
  @IsOptional()
  @IsObject()
  parameters?: Record<string, unknown>;

  /**
   * Replacements of the profile's external objects for this application only, keyed by
   * referenceId: `{ sourceObjectId }` of an existing object, `{ data }` of a new one, or
   * `{ useSnapshot: true }` to keep the template configuration under a distinct name when needed. The ones
   * that no longer exist are otherwise recreated from their saved snapshots. Checked when applying.
   */
  @IsOptional()
  @IsObject()
  objectReplacements?: Record<string, ProfileObjectReplacement>;

  /**
   * Transient runtime credentials of the wizard flow. They are forwarded to
   * the application service as runtime input only and are never persisted.
   */
  @IsOptional()
  @IsObject()
  credentials?: Record<string, unknown>;

  /**
   * Provisioning profiles with a VPN template only: template connection id -> the real config id
   * the caller already created for it (via POST .../vpn, see ReplicationProfileProvisionVpnDto).
   * Each one must be a config of the target firewall. When supplied, the profile's own VPN creation
   * is skipped — it already happened, for real.
   */
  @IsOptional()
  @IsRoleIdMap()
  vpnConnectionIds?: Record<string, number>;

  /**
   * The `previewHash` a preview (mode dry_run) of the same profile version returned. When given,
   * the application is refused before anything is written if the template changed since.
   */
  @IsOptional()
  @Matches(REPLICATION_PROFILE_PREVIEW_HASH)
  previewHash?: string;
}
