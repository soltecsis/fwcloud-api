import type {
  ReplicationProfileModel,
  ReplicationProfileVersionSlot,
} from '../../../models/replication-profile/replication-profile-template';
import type { ReplicationProfileOrigin } from '../../../models/replication-profile/replication-profile.constants';

export interface ReplicationProfileTemplateErrorDto {
  reason: string;
  message: string;
}

export interface ReplicationProfileResponseDto {
  /** Stable across both slots. Pass as the templateId query parameter on profile routes. */
  templateId: number;
  origin: ReplicationProfileOrigin;
  /** The template id again: both versions share it. */
  id: number;
  code: string;
  version: ReplicationProfileVersionSlot;
  hasPrevious: boolean;
  name: string;
  description: string | null;
  category: string | null;
  targetKind: string;
  /** Loaded from the profile template; null when that template could not be read. */
  model: ReplicationProfileModel | null;
  /** Why the template could not be read: the profile is still listed, marked, but unusable. */
  templateError: ReplicationProfileTemplateErrorDto | null;
  isBuiltin: boolean;
  isCustom: boolean;
  /** Owner of a custom profile, who can use it from any of their FWClouds; null for built-in ones. */
  userId: number | null;
  /** When the template was created. */
  createdAt: string;
  /** When this version was saved. */
  updatedAt: string;
  is_built_in: boolean;
  user_id: number | null;
}
