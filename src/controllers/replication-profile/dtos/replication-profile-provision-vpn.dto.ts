import { Type } from 'class-transformer';
import { IsObject, IsOptional, Matches, ValidateNested } from 'class-validator';
import {
  IsRoleIdMap,
  REPLICATION_PROFILE_PREVIEW_HASH,
  ReplicationProfileApplyTargetDto,
} from './replication-profile-apply.dto';
import type { ProfileObjectReplacement } from '../../../models/replication-profile/replication-profile-object-reference';

/**
 * Creates a profile's VPN template for real ahead of an apply() call that binds to the result — see
 * ProfileApplicationService.provisionVpn(). Deliberately smaller than
 * ReplicationProfileApplyDto: there is no mode (this always creates real resources) and no
 * source profile (VPN templates only exist on provisioning profiles).
 */
export class ReplicationProfileProvisionVpnDto {
  @ValidateNested()
  @Type(() => ReplicationProfileApplyTargetDto)
  target: ReplicationProfileApplyTargetDto;

  /** Destination members selected for the cluster's node-specific settings. */
  @IsOptional()
  @IsRoleIdMap()
  nodeRoleMapping?: Record<string, number>;

  /**
   * Values for the profile's declared parameters, keyed by parameter name. Only the VPN-related
   * ones (network/endpoint per connection) are actually read at this step.
   */
  @IsOptional()
  @IsObject()
  parameters?: Record<string, unknown>;

  /** As in apply: nothing is created while an external object of the profile is missing. */
  @IsOptional()
  @IsObject()
  objectReplacements?: Record<string, ProfileObjectReplacement>;

  /** As in apply: nothing is created if the template changed since the preview. */
  @IsOptional()
  @Matches(REPLICATION_PROFILE_PREVIEW_HASH)
  previewHash?: string;
}
