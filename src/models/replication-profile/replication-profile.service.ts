import type { QueryRunner } from 'typeorm';
import { HttpException } from '../../fonaments/exceptions/http/http-exception';
import { NotFoundException } from '../../fonaments/exceptions/not-found-exception';
import { Service } from '../../fonaments/services/service';
import {
  isBuiltinReplicationProfile,
  replicationProfileFromTemplate,
  type ReplicationProfile,
} from './replication-profile.model';
import {
  type ReplicationProfileCatalogOrigin,
  asReplicationProfileRecord,
  getReplicationProfileModelTargetKinds,
  isReplicationProfileOwnerId,
  isReplicationProfileStringValue,
  normalizeReplicationProfileTargetKinds,
  REPLICATION_PROFILE_TARGET_KINDS,
} from './replication-profile.constants';
import type { ReplicationProfileTargetKind } from './replication-profile.constants';
import {
  ReplicationProfileValidationException,
  ReplicationProfileValidationError,
  ReplicationProfileValidationService,
} from './replication-profile-validation.service';
import {
  createReplicationProfileTemplate,
  findReplicationProfileTemplate,
  getReplicationProfileModelHash,
  FIRST_CUSTOM_REPLICATION_PROFILE_TEMPLATE_ID,
  isSameReplicationProfileCode,
  listCustomReplicationProfileTemplateIds,
  listReplicationProfileTemplates,
  loadReplicationProfileTemplateModel,
  MAX_REPLICATION_PROFILE_TEMPLATE_ID,
  readReplicationProfileTemplateModel,
  removeReplicationProfileTemplate,
  replaceReplicationProfileTemplate,
  REPLICATION_PROFILE_TEMPLATE_FORMAT,
  REPLICATION_PROFILE_TEMPLATE_FORMAT_VERSION,
  ReplicationProfileTemplateException,
  type ReplicationProfileModel,
  type ReplicationProfileTemplateRead,
  type ReplicationProfileTemplateVersion,
  type ReplicationProfileVersionSlot,
  type StoredReplicationProfileTemplate,
} from './replication-profile-template';
import { captureProfileObjectReferences } from './replication-profile-object-reference.service';
import { AuditLogService } from '../audit/AuditLog.service';
import {
  assertReplicationProfileCode,
  assertReplicationProfileName,
  firstFreeReplicationProfileValue,
  replicationProfileNameKey,
  replicationProfileNameTakenException,
} from './replication-profile-name';
import {
  withReplicationProfileIdLock,
  withReplicationProfileLock,
} from './replication-profile-transaction';
import {
  parseReplicationProfileDocument,
  portableProfileMetadata,
  portableProfileModel,
  REPLICATION_PROFILE_FORMAT,
  REPLICATION_PROFILE_FORMAT_VERSION,
  ReplicationProfileImportConflictException,
  type ReplicationProfilePortableDocument,
} from './replication-profile-portable';
import {
  getProfileObjectReferences,
  getProfileReferenceIpObjType,
} from './replication-profile-object-reference';
import { validateProfileObjectSnapshot } from './replication-profile-object-snapshot';
import { getProfileProvisioning } from './policy-replication.types';

export const PROFILE_CREATE_AUDIT_CALL = 'profiles.create';
export const PROFILE_CLONE_AUDIT_CALL = 'profiles.clone';
export const PROFILE_VERSION_AUDIT_CALL = 'profiles.version';
export const PROFILE_ROLLBACK_AUDIT_CALL = 'profiles.rollback';
export const PROFILE_REMOVE_AUDIT_CALL = 'profiles.remove';
export const DEFAULT_CUSTOM_PROFILE_TARGET_KIND: ReplicationProfileTargetKind = 'firewall';

export type ReplicationProfileManagementOperation =
  'create' | 'clone' | 'update' | 'remove' | 'rollback';

export interface CreateCustomReplicationProfilePayload {
  name: string;
  description?: string | null;
  code?: string;
  version?: number | 'latest';
  targetKind?: string;
  category?: string | null;
  model: unknown;
}

export interface CreateCustomReplicationProfileOptions {
  /** FWCloud the request is made from, where it is audited. Templates are not tied to it. */
  fwCloudId: number;
  /** Owner of the profile, when no actor carries it. */
  userId?: number | null;
  actor?: ReplicationProfileMutationActor;
}

export interface CloneCustomReplicationProfilePayload {
  code?: string;
  name?: string;
  description?: string | null;
  targetKind?: string;
  category?: string | null;
}

/** Identity of the user requesting a mutation, used to enrich the audit trail. */
export interface ReplicationProfileMutationActor {
  userId?: number | null;
  userName?: string | null;
  sessionId?: number | null;
  sourceIp?: string | null;
}

export interface ReplicationProfileMutationOptions extends CreateCustomReplicationProfileOptions {
  /** A reviewed update must still match both slots and the identity of the template. */
  expectedTemplateHash?: string;
  /** The selected source template, including when cloning to a new code. */
  templateId?: number;
}

export interface RemoveCustomReplicationProfileOptions extends ReplicationProfileMutationOptions {
  /** Remove every version of this code owned by the requesting user. */
  allVersions?: boolean;
}

/**
 * A profile with its template already read. Listings and removals report a
 * broken template here instead of failing because of it.
 */
export interface ReplicationProfileWithTemplate {
  templateId: number;
  profile: ReplicationProfile;
  template: ReplicationProfileTemplateRead;
  hasPrevious: boolean;
}

interface ReplicationProfileSelection {
  code: string;
  version: number | ReplicationProfileVersionSlot;
  userId?: number | null;
  templateId?: number;
}

interface ResolvedReplicationProfile {
  stored: StoredReplicationProfileTemplate;
  /** The selected version: `latest` or `previous`. */
  profile: ReplicationProfile;
  latest: ReplicationProfile;
  previous: ReplicationProfile | null;
}

export interface ReplicationProfileManagementFailureAuditInput {
  operation: ReplicationProfileManagementOperation;
  fwCloudId: number;
  actor?: ReplicationProfileMutationActor;
  profileId?: number | null;
  profileCode?: string | null;
  profileVersion?: number | ReplicationProfileVersionSlot | null;
  profileName?: string | null;
  sourceProfileId?: number | null;
  sourceProfileCode?: string | null;
  sourceProfileVersion?: number | ReplicationProfileVersionSlot | null;
  sourceProfileIsBuiltin?: boolean | null;
  targetKind?: string | null;
  category?: string | null;
  reason?: string | null;
  status?: number | null;
  startedAt?: Date;
}

interface ReplicationProfileManagementSuccessAuditInput {
  operation: ReplicationProfileManagementOperation;
  /** FWCloud the operation was requested from, not necessarily where the profile was created. */
  fwCloudId: number;
  profile: ReplicationProfile;
  startedAt: Date;
  status: number;
  actor?: ReplicationProfileMutationActor;
  sourceProfile?: ReplicationProfile | null;
  previousProfile?: ReplicationProfile | null;
  /** What a removal took away: the requested version or, with allVersions, every one. */
  removal?: { allVersions: boolean; versions: number[] };
}

export interface ReplicationProfileCatalogFilters {
  /** User whose custom profiles are listed with the built-in ones, whatever the FWCloud. */
  userId: number | null;
  targetKind?: ReplicationProfileTargetKind;
  origin?: ReplicationProfileCatalogOrigin;
  search?: string;
}

export type CreateCustomReplicationProfileVersionPayload = Omit<
  CreateCustomReplicationProfilePayload,
  'code' | 'version'
>;

/** What a payload defines: the part of it the validation checks. */
type ProfileDefinitionPayload = Pick<
  CreateCustomReplicationProfileVersionPayload,
  'targetKind' | 'model'
>;

interface CustomReplicationProfileIdentity {
  code: string;
  /** Internal revision of the latest version. */
  revision: number;
  userId: number;
}

interface CustomReplicationProfilePersistenceOptions {
  freeCode?: boolean;
  freeName?: boolean;
  rejectExisting?: boolean;
  previous?: CreateCustomReplicationProfileVersionPayload;
}

const DEFAULT_CUSTOM_PROFILE_VERSION = 1;

export class ReplicationProfileService extends Service {
  protected _validationService: ReplicationProfileValidationService;
  protected _auditLogService: AuditLogService;

  public async build(): Promise<ReplicationProfileService> {
    await super.build();
    this._validationService = await this._app.getService<ReplicationProfileValidationService>(
      ReplicationProfileValidationService.name,
    );
    this._auditLogService = await this._app.getService<AuditLogService>(AuditLogService.name);

    return this;
  }

  public validateDefinition(payload: unknown): ReplicationProfileValidationError[] {
    return this._validationService.validate(payload);
  }

  public assertDefinitionIsValid(payload: unknown): void {
    this._validationService.assertValid(payload);
  }

  /** Errors of a payload validated as it would be saved from the given FWCloud. */
  public async validatePayloadToSave(
    payload: ProfileDefinitionPayload,
    fwCloudId: number,
  ): Promise<ReplicationProfileValidationError[]> {
    return this.validateDefinition(
      this.payloadDefinition(await this.captureObjectReferences(payload, fwCloudId)),
    );
  }

  /**
   * Catalog profiles with their templates read once, for both the target kind
   * filter and the response. A template whose model is not valid is still
   * listed, carrying the error, so it does not hide the valid ones.
   */
  public async findCatalog(
    filters: ReplicationProfileCatalogFilters,
  ): Promise<ReplicationProfileWithTemplate[]> {
    const search = filters.search?.trim().toLowerCase();
    const entries: ReplicationProfileWithTemplate[] = [];

    for (const owner of this.catalogOwners(filters.userId, filters.origin ?? 'all')) {
      for (const stored of listReplicationProfileTemplates(owner)) {
        const profile = replicationProfileFromTemplate(stored, 'latest');
        if (search && !this.matchesCatalogSearch(profile, search)) continue;

        const template = readReplicationProfileTemplateModel(stored, 'latest');
        if (
          filters.targetKind &&
          !this.supportsTargetKind(profile, filters.targetKind, template.model)
        )
          continue;

        entries.push({
          templateId: profile.id,
          profile,
          template,
          hasPrevious: stored.document.versions.previous !== undefined,
        });
      }
    }

    return entries.sort((left, right) => this.compareCatalogProfiles(left.profile, right.profile));
  }

  public async readProfile(
    selection: ReplicationProfileSelection,
  ): Promise<ReplicationProfileWithTemplate | null> {
    const resolved = this.resolveProfile(selection);
    if (!resolved) return null;
    return {
      templateId: resolved.latest.id,
      profile: resolved.profile,
      template: readReplicationProfileTemplateModel(resolved.stored, resolved.profile.versionSlot),
      hasPrevious: resolved.previous !== null,
    };
  }

  public async findByCodeAndVersion(
    code: string,
    version: number | ReplicationProfileVersionSlot,
    userId?: number | null,
    templateId?: number,
  ): Promise<ReplicationProfile | null> {
    return this.resolveProfile({ code, version, userId, templateId })?.profile ?? null;
  }

  /**
   * The template of this code, whatever its case, among the built-in ones and
   * the user's own. A custom template can share the code of a built-in one:
   * templateId then tells them apart. Its previous version shares its id.
   */
  private resolveProfile({
    code,
    version,
    userId,
    templateId,
  }: ReplicationProfileSelection): ResolvedReplicationProfile | null {
    let resolved: ResolvedReplicationProfile | null = null;
    let failure: ReplicationProfileTemplateException | null = null;

    for (const owner of this.catalogOwners(userId, 'all')) {
      let stored: StoredReplicationProfileTemplate | null;
      try {
        stored = findReplicationProfileTemplate(owner, code);
      } catch (error) {
        // A broken file does not tell its id: it matters unless templateId selects another one.
        if (!(error instanceof ReplicationProfileTemplateException)) throw error;
        failure = error;
        continue;
      }
      if (!stored || (templateId !== undefined && stored.document.templateId !== templateId))
        continue;

      const latest = replicationProfileFromTemplate(stored, 'latest');
      const previous = replicationProfileFromTemplate(stored, 'previous');
      const profile = [latest, previous].find((candidate) =>
        typeof version === 'number'
          ? candidate?.version === version
          : candidate?.versionSlot === version,
      );
      if (!profile) continue;
      if (resolved)
        throw new HttpException('Ambiguous replication profile. Specify templateId.', 409);
      resolved = { stored, profile, latest, previous };
    }

    if (failure && (!resolved || templateId === undefined)) throw failure;
    return resolved;
  }

  /**
   * The catalog of a user is made of the built-in templates, which have no
   * owner, and the custom ones they own. The FWCloud the catalog is requested
   * from does not narrow it.
   */
  private catalogOwners(
    userId: number | null | undefined,
    origin: ReplicationProfileCatalogOrigin,
  ): (number | null)[] {
    const owners: (number | null)[] = [];

    if (origin !== 'custom') {
      owners.push(null);
    }

    if (origin !== 'builtin' && origin !== 'built-in' && isReplicationProfileOwnerId(userId)) {
      owners.push(userId);
    }

    return owners;
  }

  /** Resolve the exact code and, for an update, pin the whole document before reading the source. */
  public captureTarget(
    name: string,
    code: string | undefined,
    options: ReplicationProfileMutationOptions,
  ): { code: string; expectedTemplateHash?: string } {
    const userId = this.requireOwnerUserId(options);
    assertReplicationProfileName(name);
    if (options.templateId !== undefined) {
      assertReplicationProfileCode(code);
      const { stored } = this.resolveCustomProfile(
        { userId, code, version: 'latest', templateId: options.templateId },
        'Built-in profiles cannot be modified through this endpoint.',
      );
      return {
        code: stored.document.code,
        expectedTemplateHash: getReplicationProfileModelHash(stored.document),
      };
    }

    const owned = this.ownedProfiles(userId);
    const selected = this.availableCustomCode(owned, code ?? this.slugFromName(name), code == null);
    assertReplicationProfileCode(selected);
    this.assertNameAvailable(owned, name);
    return { code: selected };
  }

  public async createCustomProfile(
    payload: CreateCustomReplicationProfilePayload,
    options: CreateCustomReplicationProfileOptions,
  ): Promise<ReplicationProfile> {
    const startedAt = new Date();
    const code = payload.code ?? this.slugFromName(payload.name);
    const version = DEFAULT_CUSTOM_PROFILE_VERSION;
    const actor = this.actorFromMutationOptions(options);

    try {
      const userId = this.requireOwnerUserId(options);
      assertReplicationProfileName(payload.name);
      assertReplicationProfileCode(code);
      payload = await this.captureObjectReferences(payload, options.fwCloudId);
      this.assertPayloadDefinitionIsValid(payload);

      const profile = await this.persistCustomProfile(
        payload,
        { code, revision: version, userId },
        { freeCode: !payload.code },
      );
      await this.auditProfileManagementSuccess({
        operation: 'create',
        fwCloudId: options.fwCloudId,
        profile,
        actor,
        status: 201,
        startedAt,
      });

      return profile;
    } catch (error) {
      await this.auditProfileManagementFailure({
        operation: 'create',
        fwCloudId: options.fwCloudId,
        actor,
        profileCode: code,
        profileVersion: version,
        profileName: payload.name,
        targetKind: payload.targetKind,
        category: payload.category,
        reason: this.errorReason(error),
        status: this.statusFromError(error),
        startedAt,
      });

      throw error;
    }
  }

  /** Load the stored models, without the destination-specific object resolution used by show(). */
  public async exportProfile(
    code: string,
    userId: number | null,
    templateId?: number,
  ): Promise<ReplicationProfilePortableDocument> {
    try {
      const resolved = this.resolveProfile({ code, version: 'latest', userId, templateId });
      if (!resolved) throw new NotFoundException('Replication profile not found');
      return this.exportDocument(resolved);
    } catch (error) {
      // Loader diagnostics may contain paths or JSON parser excerpts from a damaged file.
      if (error instanceof ReplicationProfileTemplateException)
        throw new HttpException('Replication profile template could not be exported.', 500);
      throw error;
    }
  }

  private exportDocument({
    stored,
    latest,
    previous,
  }: ResolvedReplicationProfile): ReplicationProfilePortableDocument {
    const document: ReplicationProfilePortableDocument = {
      format: REPLICATION_PROFILE_FORMAT,
      formatVersion: REPLICATION_PROFILE_FORMAT_VERSION,
      profile: portableProfileMetadata(latest),
      versions: {
        latest: {
          model: portableProfileModel(loadReplicationProfileTemplateModel(stored, 'latest')),
        },
      },
    };
    if (previous) {
      document.versions.previous = {
        metadata: portableProfileMetadata(previous),
        model: portableProfileModel(loadReplicationProfileTemplateModel(stored, 'previous')),
      };
    }
    return document;
  }

  public async importProfile(
    input: unknown,
    options: CreateCustomReplicationProfileOptions,
  ): Promise<ReplicationProfile> {
    const userId = this.requireOwnerUserId(options);
    const document = parseReplicationProfileDocument(input);
    // Snapshot checks reuse the object APIs' validators, with destination lookups disabled.
    // Unlike create/edit, importing must never recapture snapshots through source database ids.
    for (const version of [document.versions.latest, document.versions.previous]) {
      if (!version) continue;
      for (const [index, reference] of getProfileObjectReferences(version.model).entries()) {
        const error = await validateProfileObjectSnapshot(
          reference.snapshot,
          getProfileReferenceIpObjType(reference.objectType),
          options.fwCloudId,
          { checkDestination: false },
        );
        if (error)
          throw new ReplicationProfileValidationException([
            {
              code: 'invalid_object_reference',
              message: error,
              path: `model.objectReferences[${index}].snapshot`,
              severity: 'error',
            },
          ]);
      }
    }
    const previous = document.versions.previous;
    return this.persistCustomProfile(
      { ...document.profile, model: document.versions.latest.model },
      { code: document.profile.code, revision: previous ? 2 : 1, userId },
      {
        rejectExisting: true,
        previous: previous
          ? { ...(previous.metadata ?? document.profile), model: previous.model }
          : undefined,
      },
    );
  }

  public async cloneCustomProfile(
    code: string,
    version: number | ReplicationProfileVersionSlot,
    payload: CloneCustomReplicationProfilePayload,
    options: ReplicationProfileMutationOptions,
  ): Promise<ReplicationProfile> {
    const startedAt = new Date();
    const actor = this.actorFromMutationOptions(options);
    let sourceProfile: ReplicationProfile | null = null;
    let targetPayload: CreateCustomReplicationProfilePayload | null = null;

    try {
      const userId = this.requireOwnerUserId(options);
      const source = await this.readProfile({
        code,
        version,
        userId,
        templateId: options.templateId,
      });
      if (!source) {
        throw new NotFoundException('Replication profile not found');
      }
      sourceProfile = source.profile;

      const cloneCode =
        payload.code ?? `${sourceProfile.code.replace(/\./g, '-').slice(0, 250)}-copy`;
      const cloneVersion = DEFAULT_CUSTOM_PROFILE_VERSION;

      assertReplicationProfileCode(cloneCode);

      if (source.template.error) throw source.template.error;
      targetPayload = this.buildClonePayload(
        sourceProfile,
        source.template.model,
        payload,
        cloneCode,
        cloneVersion,
      );

      assertReplicationProfileName(targetPayload.name);
      this.assertPayloadDefinitionIsValid(targetPayload);

      const profile = await this.persistCustomProfile(
        targetPayload,
        { code: cloneCode, revision: cloneVersion, userId },
        { freeCode: !payload.code, freeName: !payload.name },
      );

      await this.auditProfileManagementSuccess({
        operation: 'clone',
        fwCloudId: options.fwCloudId,
        profile,
        actor,
        status: 201,
        startedAt,
        sourceProfile,
      });

      return profile;
    } catch (error) {
      await this.auditProfileManagementFailure({
        operation: 'clone',
        fwCloudId: options.fwCloudId,
        actor,
        profileCode: targetPayload?.code ?? payload.code ?? null,
        profileVersion: targetPayload?.version ?? DEFAULT_CUSTOM_PROFILE_VERSION,
        profileName: targetPayload?.name ?? payload.name ?? null,
        sourceProfileId: sourceProfile?.id ?? null,
        sourceProfileCode: sourceProfile?.code ?? code,
        sourceProfileVersion: sourceProfile?.version ?? version,
        sourceProfileIsBuiltin: sourceProfile ? isBuiltinReplicationProfile(sourceProfile) : null,
        targetKind: targetPayload?.targetKind ?? payload.targetKind ?? null,
        category: targetPayload?.category ?? payload.category ?? null,
        reason: this.errorReason(error),
        status: this.statusFromError(error),
        startedAt,
      });

      throw error;
    }
  }

  public async createCustomProfileVersion(
    code: string,
    payload: CreateCustomReplicationProfileVersionPayload,
    options: ReplicationProfileMutationOptions,
  ): Promise<ReplicationProfile> {
    const startedAt = new Date();
    const actor = this.actorFromMutationOptions(options);
    let nextVersion: number | null = null;

    try {
      this.requireOwnerUserId(options);
      assertReplicationProfileName(payload.name);
      payload = await this.captureObjectReferences(payload, options.fwCloudId);
      this.assertPayloadDefinitionIsValid(payload);
      const { profile, previousProfile } = await this.rotateCustomProfile(code, options, payload);
      nextVersion = profile.version;

      await this.auditProfileManagementSuccess({
        operation: 'update',
        fwCloudId: options.fwCloudId,
        profile,
        previousProfile,
        actor,
        status: 201,
        startedAt,
      });

      return profile;
    } catch (error) {
      await this.auditProfileManagementFailure({
        operation: 'update',
        fwCloudId: options.fwCloudId,
        actor,
        profileCode: code,
        profileVersion: nextVersion,
        profileName: payload.name,
        sourceProfileId: null,
        sourceProfileCode: code,
        sourceProfileVersion: null,
        sourceProfileIsBuiltin: false,
        targetKind: payload.targetKind,
        category: payload.category,
        reason: this.errorReason(error),
        status: this.statusFromError(error),
        startedAt,
      });

      throw error;
    }
  }

  public async rollbackCustomProfile(
    code: string,
    options: ReplicationProfileMutationOptions,
  ): Promise<ReplicationProfile> {
    const startedAt = new Date();
    const actor = this.actorFromMutationOptions(options);
    try {
      const { profile, previousProfile } = await this.rotateCustomProfile(code, options);
      await this.auditProfileManagementSuccess({
        operation: 'rollback',
        fwCloudId: options.fwCloudId,
        profile,
        previousProfile,
        actor,
        status: 200,
        startedAt,
      });
      return profile;
    } catch (error) {
      await this.auditProfileManagementFailure({
        operation: 'rollback',
        fwCloudId: options.fwCloudId,
        actor,
        profileCode: code,
        reason: this.errorReason(error),
        status: this.statusFromError(error),
        startedAt,
      });
      throw error;
    }
  }

  private resolveCustomProfile(
    selection: ReplicationProfileSelection,
    builtInMessage: string,
    expectedTemplateHash?: string,
  ): ResolvedReplicationProfile {
    const resolved = this.resolveProfile(selection);
    if (
      expectedTemplateHash !== undefined &&
      (!resolved ||
        getReplicationProfileModelHash(resolved.stored.document) !== expectedTemplateHash)
    ) {
      throw new HttpException('Template changed since capture. Capture the source again.', 409);
    }
    if (!resolved) throw new NotFoundException('Replication profile not found');
    if (isBuiltinReplicationProfile(resolved.profile)) throw new HttpException(builtInMessage, 403);
    return resolved;
  }

  /** Saves `payload` as the new latest version or, without one, restores the previous version. */
  private rotateCustomProfile(
    code: string,
    options: ReplicationProfileMutationOptions,
    payload?: CreateCustomReplicationProfileVersionPayload,
  ): Promise<{ profile: ReplicationProfile; previousProfile: ReplicationProfile }> {
    const userId = this.requireOwnerUserId(options);
    return withReplicationProfileLock(userId, async () => {
      const { stored, latest, previous } = this.resolveCustomProfile(
        { code, version: 'latest', userId, templateId: options.templateId },
        'Built-in profiles cannot be modified through this endpoint.',
        options.expectedTemplateHash,
      );
      if (!payload && !previous)
        throw new HttpException('No previous template version exists.', 409);
      const { versions } = stored.document;
      const metadata = payload ?? previous!;
      const targetKind = metadata.targetKind ?? latest.targetKind;
      let model = payload ? payload.model : versions.previous!.model;
      const edited = asReplicationProfileRecord(model);
      // Older editors omit fields they do not manage. Keep the captured masks on same-kind edits.
      if (
        payload &&
        edited &&
        edited.firewallSettings === undefined &&
        versions.latest.model.firewallSettings !== undefined &&
        targetKind === latest.targetKind
      ) {
        model = { ...edited, firewallSettings: versions.latest.model.firewallSettings };
      }
      // A restored version takes the current name: the name belongs to the template.
      const name = payload ? payload.name : latest.name;
      assertReplicationProfileName(name);
      if (replicationProfileNameKey(name) !== replicationProfileNameKey(latest.name)) {
        this.assertNameAvailable(this.ownedProfiles(userId), name, latest.code);
      }
      this.assertDefinitionIsValid({ targetKind, model });
      const revision = this.nextRevision(latest, previous);
      const saved = replaceReplicationProfileTemplate(userId, {
        ...stored.document,
        versions: {
          latest: this.templateVersion({ ...metadata, model }, revision, name),
          previous: versions.latest,
        },
      });
      return { profile: replicationProfileFromTemplate(saved, 'latest'), previousProfile: latest };
    });
  }

  public async auditProfileManagementFailure(
    input: ReplicationProfileManagementFailureAuditInput,
  ): Promise<void> {
    const reason = input.reason ?? 'operation failed';
    const actor = input.actor;

    await this._auditLogService.logMutation({
      call: this.auditCallForOperation(input.operation),
      description: this.failureAuditDescription(input, reason),
      status: input.status ?? 403,
      startedAt: input.startedAt,
      userId: actor?.userId ?? null,
      userName: actor?.userName ?? null,
      sessionId: actor?.sessionId ?? null,
      sourceIp: actor?.sourceIp ?? null,
      fwCloudId: input.fwCloudId,
      data: this.failureAuditData(input, reason),
    });
  }

  /**
   * Removes a custom profile version or, with allVersions, its whole template
   * so the same identities can be created again. Built-in profiles cannot be
   * removed (403) and profiles from another user are indistinguishable from
   * missing ones (404) so their existence is never leaked.
   */
  public async removeCustomProfile(
    code: string,
    version: number | ReplicationProfileVersionSlot,
    options: RemoveCustomReplicationProfileOptions,
  ): Promise<ReplicationProfileWithTemplate> {
    const startedAt = new Date();
    const actor = this.actorFromMutationOptions(options);
    let profile: ReplicationProfile | null = null;

    try {
      const userId = this.requireOwnerUserId(options);
      const { removedProfile, templateId, template, versions } = await withReplicationProfileLock(
        userId,
        async () => {
          const resolved = this.resolveCustomProfile(
            { code, version, userId, templateId: options.templateId },
            'Built-in profiles cannot be deleted.',
          );
          const { stored, latest, previous } = resolved;
          profile = resolved.profile;
          const template = readReplicationProfileTemplateModel(stored, profile.versionSlot);
          const removed = options.allVersions && previous ? [previous, latest] : [profile];
          if (!options.allVersions && previous) {
            // The template keeps its id. Like a new version, a promoted one takes a
            // revision no version had.
            const kept =
              profile === latest
                ? {
                    ...stored.document.versions.previous!,
                    name: latest.name,
                    revision: this.nextRevision(latest, previous),
                    updatedAt: new Date().toISOString(),
                  }
                : stored.document.versions.latest;
            replaceReplicationProfileTemplate(userId, {
              ...stored.document,
              versions: { latest: kept },
            });
          } else {
            removeReplicationProfileTemplate(stored);
          }
          return {
            removedProfile: profile,
            templateId: latest.id,
            template,
            versions: removed.map((row) => row.version),
          };
        },
      );

      await this.auditProfileManagementSuccess({
        operation: 'remove',
        fwCloudId: options.fwCloudId,
        profile: removedProfile,
        actor,
        status: 200,
        startedAt,
        removal: {
          allVersions: options.allVersions === true,
          versions,
        },
      });

      return { profile: removedProfile, templateId, template, hasPrevious: false };
    } catch (error) {
      await this.auditProfileManagementFailure({
        operation: 'remove',
        fwCloudId: options.fwCloudId,
        actor,
        profileId: profile?.id ?? null,
        profileCode: profile?.code ?? code,
        profileVersion: profile?.version ?? version,
        profileName: profile?.name ?? null,
        targetKind: profile?.targetKind ?? null,
        category: profile?.category ?? null,
        reason: this.errorReason(error),
        status: this.statusFromError(error),
        startedAt,
      });

      throw error;
    }
  }

  /** The latest versions of the custom templates of one user. */
  private ownedProfiles(userId: number): ReplicationProfile[] {
    return listReplicationProfileTemplates(userId).map((stored) =>
      replicationProfileFromTemplate(stored, 'latest'),
    );
  }

  private buildClonePayload(
    sourceProfile: ReplicationProfile,
    model: ReplicationProfileModel,
    payload: CloneCustomReplicationProfilePayload,
    code: string,
    version: number,
  ): CreateCustomReplicationProfilePayload {
    return {
      name: payload.name ?? `${sourceProfile.name} copy`,
      description: payload.description ?? sourceProfile.description,
      code,
      version,
      targetKind: payload.targetKind ?? sourceProfile.targetKind,
      category: payload.category ?? sourceProfile.category,
      model,
    };
  }

  private async auditProfileManagementSuccess(
    input: ReplicationProfileManagementSuccessAuditInput,
  ): Promise<void> {
    const actor = input.actor;

    await this._auditLogService.logMutation({
      call: this.auditCallForOperation(input.operation),
      description: this.successAuditDescription(input),
      status: input.status,
      startedAt: input.startedAt,
      userId: actor?.userId ?? null,
      userName: actor?.userName ?? null,
      sessionId: actor?.sessionId ?? null,
      sourceIp: actor?.sourceIp ?? null,
      fwCloudId: input.fwCloudId,
      data: this.cleanAuditData({
        operation: input.operation,
        result: 'success',
        ...this.profileAuditData(input.profile),
        fwCloudId: input.fwCloudId,
        ...this.sourceProfileAuditData(input.sourceProfile),
        ...this.previousProfileAuditData(input.previousProfile),
        ...this.removalAuditData(input.removal),
      }),
    });
  }

  private auditCallForOperation(operation: ReplicationProfileManagementOperation): string {
    switch (operation) {
      case 'create':
        return PROFILE_CREATE_AUDIT_CALL;
      case 'clone':
        return PROFILE_CLONE_AUDIT_CALL;
      case 'update':
        return PROFILE_VERSION_AUDIT_CALL;
      case 'remove':
        return PROFILE_REMOVE_AUDIT_CALL;
      case 'rollback':
        return PROFILE_ROLLBACK_AUDIT_CALL;
    }
  }

  private successAuditDescription(input: ReplicationProfileManagementSuccessAuditInput): string {
    if (input.operation === 'rollback')
      return `Custom replication profile ${input.profile.code} restored from previous.`;
    if (input.operation === 'create') {
      return `Custom replication profile ${input.profile.code} latest created.`;
    }

    if (input.operation === 'clone') {
      const source = input.sourceProfile;
      const sourceLabel = source
        ? `${source.code} (${source.versionSlot})`
        : 'selected replication profile';

      return `Replication profile ${sourceLabel} cloned as custom profile ${input.profile.code} latest.`;
    }

    if (input.operation === 'remove') {
      if (input.removal?.allVersions) {
        return `Custom replication profile ${input.profile.code} permanently removed (${input.removal.versions.length} versions).`;
      }

      return `Custom replication profile ${input.profile.code} ${input.profile.versionSlot} removed.`;
    }

    return `Custom replication profile ${input.profile.code} updated by rotating latest and previous.`;
  }

  private failureAuditData(
    input: ReplicationProfileManagementFailureAuditInput,
    reason: string,
  ): Record<string, unknown> {
    return this.cleanAuditData({
      operation: input.operation,
      result: 'failure',
      errorReason: reason,
      profileId: input.profileId,
      profileCode: input.profileCode,
      profileVersion: input.profileVersion,
      profileName: input.profileName,
      sourceProfileId: input.sourceProfileId,
      sourceProfileCode: input.sourceProfileCode,
      sourceProfileVersion: input.sourceProfileVersion,
      sourceProfileIsBuiltin: input.sourceProfileIsBuiltin,
      fwCloudId: input.fwCloudId,
      targetKind: input.targetKind,
      category: input.category,
    });
  }

  private profileAuditData(profile: ReplicationProfile): Record<string, unknown> {
    return {
      profileId: profile.id,
      profileCode: profile.code,
      profileVersion: profile.version,
      profileName: profile.name,
      targetKind: profile.targetKind,
      category: profile.category,
    };
  }

  private sourceProfileAuditData(
    profile: ReplicationProfile | null | undefined,
  ): Record<string, unknown> {
    return profile
      ? {
          sourceProfileId: profile.id,
          sourceProfileCode: profile.code,
          sourceProfileVersion: profile.version,
          sourceProfileIsBuiltin: isBuiltinReplicationProfile(profile),
        }
      : {};
  }

  private previousProfileAuditData(
    profile: ReplicationProfile | null | undefined,
  ): Record<string, unknown> {
    return profile
      ? {
          previousProfileId: profile.id,
          previousProfileVersion: profile.version,
        }
      : {};
  }

  private removalAuditData(
    removal: ReplicationProfileManagementSuccessAuditInput['removal'],
  ): Record<string, unknown> {
    return removal
      ? {
          removed: true,
          allVersions: removal.allVersions,
          removedVersions: removal.versions,
          removedVersionCount: removal.versions.length,
        }
      : {};
  }

  private failureAuditDescription(
    input: ReplicationProfileManagementFailureAuditInput,
    reason: string,
  ): string {
    const profileLabel = this.profileAuditLabel(input.profileCode, input.profileVersion);
    const sourceLabel = this.profileAuditLabel(input.sourceProfileCode, input.sourceProfileVersion);

    switch (input.operation) {
      case 'create':
        return `Failed to create custom replication profile ${profileLabel}: ${reason}.`;
      case 'clone':
        return `Failed to clone replication profile ${sourceLabel}: ${reason}.`;
      case 'update':
        return `Failed to update custom replication profile ${profileLabel}: ${reason}.`;
      case 'rollback':
        return `Failed to restore custom replication profile ${profileLabel}: ${reason}.`;
      case 'remove':
        return `Failed to remove custom replication profile ${profileLabel}: ${reason}.`;
    }
  }

  private profileAuditLabel(
    code?: string | null,
    version?: number | ReplicationProfileVersionSlot | null,
  ): string {
    if (!code) {
      return 'profile';
    }

    return version ? `${code} (${typeof version === 'number' ? 'latest' : version})` : code;
  }

  private actorFromMutationOptions(
    options: CreateCustomReplicationProfileOptions,
  ): ReplicationProfileMutationActor | undefined {
    if (options.actor) {
      return options.actor;
    }

    return options.userId !== undefined ? { userId: options.userId } : undefined;
  }

  /** Custom profiles belong to whoever manages them, so managing one requires that user. */
  public requireOwnerUserId(options: CreateCustomReplicationProfileOptions): number {
    const userId = options.actor?.userId ?? options.userId;

    if (!isReplicationProfileOwnerId(userId)) {
      throw new HttpException('A user is required to manage custom replication profiles.', 403);
    }

    return userId;
  }

  private statusFromError(error: unknown): number {
    return error instanceof HttpException && Number.isFinite(error.status) ? error.status : 500;
  }

  private errorReason(error: unknown): string {
    if (error instanceof HttpException && typeof error.message === 'string') {
      const message = error.message.trim();
      return message.length > 0 ? message : 'operation failed';
    }

    return 'operation failed';
  }

  private cleanAuditData(data: Record<string, unknown>): Record<string, unknown> {
    return Object.fromEntries(
      Object.entries(data).filter(([, value]) => value !== undefined),
    ) as Record<string, unknown>;
  }

  public slugFromName(name: string): string {
    const slug = name
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');

    return slug.length > 0 ? slug : 'profile';
  }

  /** Declarative templates can be converted like native policies; legacy replicas keep compatibility. */
  public supportsTargetKind(
    profile: ReplicationProfile,
    targetKind: ReplicationProfileTargetKind,
    model: ReplicationProfileModel | null,
  ): boolean {
    if (!REPLICATION_PROFILE_TARGET_KINDS.includes(targetKind)) return false;
    return (
      getProfileProvisioning(model) !== null ||
      normalizeReplicationProfileTargetKinds(profile.targetKind).includes(targetKind) ||
      getReplicationProfileModelTargetKinds(model).includes(targetKind)
    );
  }

  private compareCatalogProfiles(left: ReplicationProfile, right: ReplicationProfile): number {
    const codeOrder = left.code.localeCompare(right.code);
    if (codeOrder !== 0) {
      return codeOrder;
    }

    const originOrder =
      Number(isBuiltinReplicationProfile(right)) - Number(isBuiltinReplicationProfile(left));
    if (originOrder !== 0) {
      return originOrder;
    }

    return right.version - left.version;
  }

  private matchesCatalogSearch(profile: ReplicationProfile, search: string): boolean {
    return [profile.name, profile.description, profile.code, profile.category].some((value) =>
      (value ?? '').toLowerCase().includes(search),
    );
  }

  private assertPayloadDefinitionIsValid(payload: ProfileDefinitionPayload): void {
    this.assertDefinitionIsValid(this.payloadDefinition(payload));
  }

  private payloadDefinition(payload: ProfileDefinitionPayload): ProfileDefinitionPayload {
    return {
      targetKind: payload.targetKind ?? DEFAULT_CUSTOM_PROFILE_TARGET_KIND,
      model: payload.model,
    };
  }

  /**
   * The payload as it is saved: the object references of its model captured from the FWCloud,
   * without which its definition is not valid.
   */
  private async captureObjectReferences<T extends ProfileDefinitionPayload>(
    payload: T,
    fwCloudId: number,
  ): Promise<T> {
    return { ...payload, model: await captureProfileObjectReferences(payload.model, fwCloudId) };
  }

  /** A preview can derive a free code. Confirmation must use that exact code. */
  private availableCustomCode(
    owned: ReplicationProfile[],
    code: string,
    generated = false,
  ): string {
    if (generated) {
      const codes = new Set(owned.map((profile) => profile.code.toLowerCase()));
      return firstFreeReplicationProfileValue(code, '-', (value) => codes.has(value.toLowerCase()));
    }
    const key = code.toLowerCase();
    if (owned.some((profile) => profile.code.toLowerCase() === key))
      throw new HttpException(`Replication profile "${code}" already exists for this user.`, 409);
    return code;
  }

  /** Check current names only. A rename excludes the template being edited. */
  private assertNameAvailable(
    owned: ReplicationProfile[],
    name: string,
    exceptCode?: string,
  ): void {
    const key = replicationProfileNameKey(name);
    if (
      owned.some(
        (profile) =>
          (exceptCode === undefined || !isSameReplicationProfileCode(profile.code, exceptCode)) &&
          replicationProfileNameKey(profile.name) === key,
      )
    ) {
      throw replicationProfileNameTakenException();
    }
  }

  /**
   * `freeCode` and `freeName` mark values derived by the API:
   * when taken, its first free variant is used, since a renamed template
   * keeps the code of its former name.
   */
  private persistCustomProfile(
    payload: CreateCustomReplicationProfileVersionPayload,
    identity: CustomReplicationProfileIdentity,
    persistence: CustomReplicationProfilePersistenceOptions = {},
  ): Promise<ReplicationProfile> {
    const { userId } = identity;

    return withReplicationProfileLock(userId, async (runner) => {
      const owned = this.ownedProfiles(userId);
      let code = identity.code;
      let name = payload.name;
      if (persistence.rejectExisting) {
        const nameKey = replicationProfileNameKey(name);
        const conflicts = owned.filter(
          (profile) =>
            isSameReplicationProfileCode(profile.code, code) ||
            replicationProfileNameKey(profile.name) === nameKey,
        );
        if (conflicts.length) throw new ReplicationProfileImportConflictException(conflicts);
      } else {
        code = this.availableCustomCode(owned, code, persistence.freeCode);
        if (persistence.freeName) {
          const names = new Set(owned.map((profile) => replicationProfileNameKey(profile.name)));
          name = firstFreeReplicationProfileValue(name, ' ', (candidate) =>
            names.has(replicationProfileNameKey(candidate)),
          );
        } else {
          this.assertNameAvailable(owned, name);
        }
      }
      const createdAt = new Date().toISOString();
      const latest = this.templateVersion(payload, identity.revision, name, createdAt);
      const previous =
        persistence.previous &&
        this.templateVersion(persistence.previous, 1, persistence.previous.name, createdAt);
      // The id stays taken by the new file once the lock is released.
      const stored = await withReplicationProfileIdLock(runner, async () =>
        createReplicationProfileTemplate(userId, {
          format: REPLICATION_PROFILE_TEMPLATE_FORMAT,
          formatVersion: REPLICATION_PROFILE_TEMPLATE_FORMAT_VERSION,
          templateId: this.nextTemplateId(),
          code,
          createdAt,
          versions: previous ? { latest, previous } : { latest },
        }),
      );
      return replicationProfileFromTemplate(stored, 'latest');
    });
  }

  /**
   * A free template id: above every custom template. Built-in templates keep
   * the ids below the first custom one.
   */
  private nextTemplateId(): number {
    const templateIds = listCustomReplicationProfileTemplateIds();
    const id =
      templateIds.reduce(
        (highest, templateId) => Math.max(highest, templateId),
        FIRST_CUSTOM_REPLICATION_PROFILE_TEMPLATE_ID - 1,
      ) + 1;
    if (id <= MAX_REPLICATION_PROFILE_TEMPLATE_ID) return id;

    // A file can hold the highest id: then the first id no template uses.
    const used = new Set(templateIds);
    for (
      let free = FIRST_CUSTOM_REPLICATION_PROFILE_TEMPLATE_ID;
      free <= MAX_REPLICATION_PROFILE_TEMPLATE_ID;
      free++
    ) {
      if (!used.has(free)) return free;
    }
    throw new HttpException('No replication profile template id is left.', 500);
  }

  /** A revision no version of the template had: a preview confirms only the version it was made for. */
  private nextRevision(latest: ReplicationProfile, previous: ReplicationProfile | null): number {
    return Math.max(latest.version, previous?.version ?? 0) + 1;
  }

  /** A version as its template file stores it. */
  private templateVersion(
    payload: CreateCustomReplicationProfileVersionPayload,
    revision: number,
    name = payload.name,
    updatedAt = new Date().toISOString(),
  ): ReplicationProfileTemplateVersion {
    return {
      revision,
      name,
      description: payload.description ?? null,
      category: payload.category ?? null,
      targetKind: this.effectiveProfileTargetKind(payload.targetKind),
      updatedAt,
      model: payload.model as ReplicationProfileModel,
    };
  }

  private effectiveProfileTargetKind(targetKind: string | undefined): ReplicationProfileTargetKind {
    return isReplicationProfileStringValue(targetKind, REPLICATION_PROFILE_TARGET_KINDS)
      ? targetKind
      : DEFAULT_CUSTOM_PROFILE_TARGET_KIND;
  }
}
