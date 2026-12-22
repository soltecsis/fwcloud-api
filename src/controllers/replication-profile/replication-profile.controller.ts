import { Request } from 'express';
import { Validate } from '../../decorators/validate.decorator';
import { Controller } from '../../fonaments/http/controller';
import { ResponseBuilder } from '../../fonaments/http/response-builder';
import { HttpException } from '../../fonaments/exceptions/http/http-exception';
import { NotFoundException } from '../../fonaments/exceptions/not-found-exception';
import { ValidationException } from '../../fonaments/exceptions/validation-exception';
import type { ErrorBag } from '../../fonaments/validation/validator';
import { FwCloud } from '../../models/fwcloud/FwCloud';
import { AuditLogHelper } from '../../models/audit/audit-log.helper';
import { ReplicationProfile } from '../../models/replication-profile/replication-profile.model';
import {
  REPLICATION_PROFILE_CATALOG_ORIGINS,
  REPLICATION_PROFILE_TARGET_KINDS,
  REPLICATION_PROFILE_VERSION_SLOTS,
  getReplicationProfileOrigin,
  isReplicationProfilePositiveInteger,
  isReplicationProfileStringValue,
  normalizeReplicationProfileCatalogOrigin,
  normalizeReplicationProfileTargetKind,
} from '../../models/replication-profile/replication-profile.constants';
import type {
  ReplicationProfileCatalogOrigin,
  ReplicationProfileTargetKind,
  ReplicationProfileVersionSlot,
} from '../../models/replication-profile/replication-profile.constants';
import {
  ReplicationProfileService,
  type ReplicationProfileCatalogFilters,
  type CreateCustomReplicationProfileOptions,
  type ReplicationProfileManagementFailureAuditInput,
  type ReplicationProfileMutationOptions,
  type ReplicationProfileMutationActor,
  type ReplicationProfileWithTemplate,
} from '../../models/replication-profile/replication-profile.service';
import type { ReplicationProfileValidationError } from '../../models/replication-profile/replication-profile-validation.service';
import {
  type ProfileApplicationActor,
  ProfileApplicationService,
} from '../../models/replication-profile/profile-application.service';
import { normalizeProfileVpnRuleParameters } from '../../models/replication-profile/replication-profile-vpn-parameters';
import type {
  PolicyReplicationMode,
  PolicyReplicationRequest,
} from '../../models/replication-profile/policy-replication.types';
import { ReplicationProfilePolicy } from '../../policies/replication-profile.policy';
import { loadReplicationProfileStandardCatalog } from '../../models/replication-profile/replication-profile-standard-objects';
import type { Authorization } from '../../fonaments/authorization/policy';
import { ReplicationProfileResponseDto } from './dtos/replication-profile-response.dto';
import { ReplicationProfileApplyDto } from './dtos/replication-profile-apply.dto';
import { ReplicationProfileProvisionVpnDto } from './dtos/replication-profile-provision-vpn.dto';
import {
  ReplicationProfileCloneDto,
  ReplicationProfileStoreDto,
  ReplicationProfileVersionStoreDto,
} from './dtos/replication-profile-store.dto';
import { ReplicationProfileFromSourceDto } from './dtos/replication-profile-from-source.dto';
import {
  ReplicationProfileSnapshotService,
  type ReplicationProfileSnapshotSource,
} from '../../models/replication-profile/replication-profile-snapshot.service';
import { resolveProfileObjectReferences } from '../../models/replication-profile/replication-profile-object-reference.service';
import {
  pendingProfileApplications,
  profileApplicationStatus,
  retryProfileCleanup,
} from '../../models/replication-profile/profile-application-operation';

export class ReplicationProfileController extends Controller {
  protected _fwCloud: FwCloud;

  private static readonly catalogQueryKeys = new Set([
    'targetKind',
    'origin',
    'includeDeprecated',
    'search',
  ]);

  public async make(request: Request): Promise<void> {
    this._fwCloud = await FwCloud.findOneOrFail({
      where: { id: parseInt(String(request.params.fwcloud)) },
    });
  }

  @Validate()
  public async index(request: Request): Promise<ResponseBuilder> {
    (await ReplicationProfilePolicy.index(request.session.user, this._fwCloud)).authorize();
    const replicationProfileService = await this.replicationProfileService();

    const profiles = await replicationProfileService.findCatalog(this.parseCatalogQuery(request));
    return ResponseBuilder.buildResponse()
      .status(200)
      .body(await Promise.all(profiles.map((entry) => this.toResponse(entry))));
  }

  /** Predefined FWCloud objects and services a profile can reference by id. */
  @Validate()
  public async standardObjects(request: Request): Promise<ResponseBuilder> {
    (await ReplicationProfilePolicy.index(request.session.user, this._fwCloud)).authorize();

    return ResponseBuilder.buildResponse()
      .status(200)
      .body(await loadReplicationProfileStandardCatalog());
  }

  @Validate()
  public async show(request: Request): Promise<ResponseBuilder> {
    (await ReplicationProfilePolicy.show(request.session.user, this._fwCloud)).authorize();
    const replicationProfileService = await this.replicationProfileService();

    const version = this.parseVersionParam(request);

    const selected = await replicationProfileService.readProfile({
      code: String(request.params.code),
      version,
      userId: this.resolveUserId(request),
      templateId: this.parseTemplateId(request),
    });

    if (!selected?.profile.isActive || selected.profile.isDeprecated) {
      throw new NotFoundException('Replication profile not found');
    }
    if (selected.template.error) throw selected.template.error;

    return ResponseBuilder.buildResponse()
      .status(200)
      .body(await this.toResponse(selected));
  }

  @Validate(ReplicationProfileStoreDto)
  public async store(request: Request): Promise<ResponseBuilder> {
    const replicationProfileService = await this.replicationProfileService();
    const body = request.body as ReplicationProfileStoreDto;

    await this.assertCanManageProfile(
      request,
      await ReplicationProfilePolicy.create(request.session.user, this._fwCloud),
      replicationProfileService,
      {
        operation: 'create',
        profileCode: this.requestProfileCode(body, replicationProfileService),
        // New templates always start at revision 1.
        profileVersion: 1,
        profileName: body.name,
        targetKind: body.targetKind,
        scope: body.scope,
        category: body.category,
      },
    );

    const profile = await replicationProfileService.createCustomProfile(
      body,
      this.profileMutationOptions(request),
    );

    return ResponseBuilder.buildResponse()
      .status(201)
      .body(await this.savedResponse(profile));
  }

  @Validate()
  public async export(request: Request): Promise<ResponseBuilder> {
    (await ReplicationProfilePolicy.show(request.session.user, this._fwCloud)).authorize();
    const service = await this.replicationProfileService();
    const document = await service.exportProfile(
      String(request.params.code),
      this.resolveUserId(request),
      this.parseTemplateId(request),
    );
    const filename = `${service.slugFromName(document.profile.code).slice(0, 120)}.replication-profile.json`;
    return ResponseBuilder.buildResponse()
      .status(200)
      .downloadContent(`${JSON.stringify(document, null, 2)}\n`, filename, 'application/json');
  }

  @Validate()
  public async import(request: Request): Promise<ResponseBuilder> {
    (await ReplicationProfilePolicy.create(request.session.user, this._fwCloud)).authorize();
    const service = await this.replicationProfileService();
    const profile = await service.importProfile(request.body, this.profileMutationOptions(request));
    return ResponseBuilder.buildResponse()
      .status(201)
      .body(await this.savedResponse(profile));
  }

  /**
   * Creates a custom profile by capturing the interfaces and IPv4 FORWARD
   * policy of an existing firewall or cluster of this FWCloud. Responds with
   * the created profile plus the warnings for the rules that could not be
   * expressed in the template vocabulary.
   */
  @Validate(ReplicationProfileFromSourceDto)
  public async storeFromSource(request: Request): Promise<ResponseBuilder> {
    const replicationProfileService = await this.replicationProfileService();
    const body = request.body as ReplicationProfileFromSourceDto;

    await this.assertCanManageProfile(
      request,
      await ReplicationProfilePolicy.create(request.session.user, this._fwCloud),
      replicationProfileService,
      {
        operation: 'create',
        profileCode: this.requestProfileCode(body, replicationProfileService),
        profileVersion: 1,
        profileName: body.name,
        targetKind: body.source?.kind ?? null,
        scope: body.scope ?? null,
        category: body.category ?? null,
      },
    );

    const snapshotService = await this.replicationProfileSnapshotService();
    const { profile, warnings } = await snapshotService.createProfileFromSource(
      {
        source: body.source as ReplicationProfileSnapshotSource,
        name: body.name,
        description: body.description,
        code: body.code,
        scope: body.scope,
        category: body.category,
      },
      this.profileMutationOptions(request),
    );

    return ResponseBuilder.buildResponse()
      .status(201)
      .body({
        ...(await this.savedResponse(profile)),
        warnings,
      });
  }

  @Validate(ReplicationProfileStoreDto)
  public async validateDefinition(request: Request): Promise<ResponseBuilder> {
    (await ReplicationProfilePolicy.create(request.session.user, this._fwCloud)).authorize();
    const replicationProfileService = await this.replicationProfileService();
    const body = request.body as ReplicationProfileStoreDto;

    const validationErrors = await replicationProfileService.validatePayloadToSave(
      body,
      this._fwCloud.id,
    );

    return ResponseBuilder.buildResponse()
      .status(200)
      .body(this.toValidationResponse(validationErrors));
  }

  @Validate(ReplicationProfileCloneDto)
  public async clone(request: Request): Promise<ResponseBuilder> {
    const code = String(request.params.code);
    const version = this.parseVersionParam(request);
    const body = request.body as ReplicationProfileCloneDto;
    const replicationProfileService = await this.replicationProfileService();

    await this.assertCanManageProfile(
      request,
      await ReplicationProfilePolicy.clone(request.session.user, this._fwCloud),
      replicationProfileService,
      {
        operation: 'clone',
        profileCode: body.code ?? null,
        profileVersion: 1,
        profileName: body.name ?? null,
        sourceProfileCode: code,
        sourceProfileVersion: version,
        targetKind: body.targetKind ?? null,
        scope: body.scope ?? null,
        category: body.category ?? null,
      },
    );

    const profile = await replicationProfileService.cloneCustomProfile(
      code,
      version,
      body,
      this.selectedProfileOptions(request),
    );

    return ResponseBuilder.buildResponse()
      .status(201)
      .body(await this.savedResponse(profile));
  }

  @Validate(ReplicationProfileVersionStoreDto)
  public async storeVersion(request: Request): Promise<ResponseBuilder> {
    const code = String(request.params.code);
    const replicationProfileService = await this.replicationProfileService();
    const body = request.body as ReplicationProfileVersionStoreDto;

    await this.assertCanManageProfile(
      request,
      await ReplicationProfilePolicy.update(request.session.user, this._fwCloud),
      replicationProfileService,
      {
        operation: 'update',
        profileCode: code,
        profileName: body.name,
        targetKind: body.targetKind,
        scope: body.scope,
        category: body.category,
      },
    );

    const profile = await replicationProfileService.createCustomProfileVersion(
      code,
      body,
      this.selectedProfileOptions(request),
    );

    return ResponseBuilder.buildResponse()
      .status(201)
      .body(await this.savedResponse(profile));
  }

  @Validate()
  public async rollback(request: Request): Promise<ResponseBuilder> {
    const code = String(request.params.code);
    const service = await this.replicationProfileService();
    await this.assertCanManageProfile(
      request,
      await ReplicationProfilePolicy.update(request.session.user, this._fwCloud),
      service,
      { operation: 'rollback', profileCode: code },
    );
    const profile = await service.rollbackCustomProfile(code, this.selectedProfileOptions(request));
    return ResponseBuilder.buildResponse()
      .status(200)
      .body(await this.savedResponse(profile));
  }

  @Validate()
  public async destroy(request: Request): Promise<ResponseBuilder> {
    const code = String(request.params.code);
    const replicationProfileService = await this.replicationProfileService();
    const version = this.parseVersionParam(request);

    await this.assertCanManageProfile(
      request,
      await ReplicationProfilePolicy.delete(request.session.user, this._fwCloud),
      replicationProfileService,
      {
        operation: 'remove',
        profileCode: code,
        profileVersion: version,
      },
    );

    const removed = await replicationProfileService.removeCustomProfile(code, version, {
      ...this.selectedProfileOptions(request),
      allVersions: this.parseAllVersionsQuery(request),
    });

    return ResponseBuilder.buildResponse()
      .status(200)
      .body(await this.toResponse(removed));
  }

  @Validate()
  public async pendingApplications(request: Request): Promise<ResponseBuilder> {
    (await ReplicationProfilePolicy.apply(request.session.user, this._fwCloud)).authorize();
    return ResponseBuilder.buildResponse()
      .status(200)
      .body(await pendingProfileApplications(this._fwCloud.id));
  }

  @Validate()
  public async applicationStatus(request: Request): Promise<ResponseBuilder> {
    (await ReplicationProfilePolicy.apply(request.session.user, this._fwCloud)).authorize();
    return ResponseBuilder.buildResponse()
      .status(200)
      .body(await profileApplicationStatus(this._fwCloud.id, this.operationId(request)));
  }

  @Validate()
  public async retryCleanup(request: Request): Promise<ResponseBuilder> {
    (await ReplicationProfilePolicy.apply(request.session.user, this._fwCloud)).authorize();
    const operation = await retryProfileCleanup(this._fwCloud.id, this.operationId(request));
    return ResponseBuilder.buildResponse()
      .status(operation.state === 'reconciliation_required' ? 409 : 200)
      .body(operation);
  }

  private operationId(request: Request): number {
    const id = Number(request.params.operationId);
    if (!isReplicationProfilePositiveInteger(id))
      throw new NotFoundException('Profile application not found.');
    return id;
  }

  @Validate(ReplicationProfileApplyDto)
  public async apply(request: Request): Promise<ResponseBuilder> {
    const version = this.parseVersionParam(request);
    const body = request.body as ReplicationProfileApplyDto;
    const replication = this.toPolicyReplicationRequest(body);

    const profileApplicationService = await this.profileApplicationService();
    const result = await profileApplicationService.apply(this.applicationActor(request), {
      fwCloudId: this._fwCloud.id,
      templateId: this.parseTemplateId(request),
      profileCode: String(request.params.code),
      profileVersion: version,
      expectedScope: body.scope,
      replication,
      parameters: body.parameters,
      objectReplacements: body.objectReplacements,
      interfaceNameMapping: body.interfaceNameMapping,
      interfaceAddressOverrides: body.interfaceAddressOverrides,
      credentials: body.credentials,
      vpnConnectionIds: body.vpnConnectionIds,
      convertVpnReferencesToIp: body.convertVpnReferencesToIp,
      previewHash: body.previewHash,
    });

    return ResponseBuilder.buildResponse()
      .status(result.errors.length > 0 ? 422 : 200)
      .body(result);
  }

  /**
   * Creates a provisioning profile's VPN template for real (CAs, certificates and configs), ahead
   * of an `apply` that is then given the returned ids. `apply` alone creates the same resources in
   * its own request, with a rollback shared with the policy. See ProfileApplicationService.provisionVpn().
   */
  @Validate(ReplicationProfileProvisionVpnDto)
  public async provisionVpn(request: Request): Promise<ResponseBuilder> {
    const version = this.parseVersionParam(request);
    const body = request.body as ReplicationProfileProvisionVpnDto;

    const profileApplicationService = await this.profileApplicationService();
    const result = await profileApplicationService.provisionVpn(this.applicationActor(request), {
      fwCloudId: this._fwCloud.id,
      templateId: this.parseTemplateId(request),
      profileCode: String(request.params.code),
      profileVersion: version,
      replication: {
        target: { kind: body.target.kind as ReplicationProfileTargetKind, id: body.target.id },
        mode: 'replace_defaults',
        nodeRoleMapping: body.nodeRoleMapping,
      },
      parameters: body.parameters,
      objectReplacements: body.objectReplacements,
      previewHash: body.previewHash,
    });

    return ResponseBuilder.buildResponse()
      .status(result.errors.length > 0 ? 422 : 200)
      .body(result);
  }

  private parseTemplateId(request: Request): number | undefined {
    const value = request.query.templateId;
    if (value === undefined) return undefined;
    if (
      typeof value === 'string' &&
      /^[1-9]\d*$/.test(value) &&
      isReplicationProfilePositiveInteger(Number(value))
    )
      return Number(value);
    throw new ValidationException(
      'The given data is invalid.',
      { templateId: ['templateId must be a positive integer.'] },
      400,
    );
  }

  private parseVersionParam(request: Request): ReplicationProfileVersionSlot {
    const version = String(request.params.profileVersion);
    if (!isReplicationProfileStringValue(version, REPLICATION_PROFILE_VERSION_SLOTS)) {
      throw new NotFoundException('Replication profile version must be latest or previous.');
    }
    return version;
  }

  private parseAllVersionsQuery(request: Request): boolean {
    const value: unknown = request.query.allVersions;

    if (value === undefined || value === 'false' || value === false) {
      return false;
    }

    if (value === 'true' || value === true) {
      return true;
    }

    throw new ValidationException(
      'The given data is invalid.',
      { allVersions: ['allVersions must be either true or false.'] },
      400,
    );
  }

  private toPolicyReplicationRequest(body: ReplicationProfileApplyDto): PolicyReplicationRequest {
    const replication: PolicyReplicationRequest = {
      target: {
        kind: body.target.kind as ReplicationProfileTargetKind,
        id: body.target.id,
      },
      nodeRoleMapping: body.nodeRoleMapping,
      mode: body.mode as PolicyReplicationMode,
    };

    // Source side is only present for regular (source-based) profiles; provisioning
    // profiles are applied with just the target.
    if (body.sourceProfile) {
      replication.sourceProfile = {
        firewallId: body.sourceProfile.firewallId,
        interfaceRoles: body.sourceProfile.interfaceRoles,
        nodeRoles: body.sourceProfile.nodeRoles,
      };
    }

    if (body.interfaceRoleMapping) {
      replication.interfaceRoleMapping = body.interfaceRoleMapping;
    }

    return replication;
  }

  private parseCatalogQuery(request: Request): ReplicationProfileCatalogFilters {
    const query = request.query;
    const errors: ErrorBag = {};

    for (const key of Object.keys(query)) {
      if (!ReplicationProfileController.catalogQueryKeys.has(key)) {
        errors[key] = ['Unsupported catalog filter.'];
      }
    }

    const targetKind = this.parseTargetKindFilter(query.targetKind, errors);
    const origin = this.parseOriginFilter(query.origin, errors);
    const includeDeprecated = this.parseIncludeDeprecatedFilter(query.includeDeprecated, errors);
    const search = this.parseSearchFilter(query.search, errors);

    if (Object.keys(errors).length > 0) {
      throw new ValidationException('The given data is invalid.', errors, 400);
    }

    return {
      userId: this.resolveUserId(request),
      targetKind,
      origin,
      includeDeprecated,
      search,
    };
  }

  private parseTargetKindFilter(
    value: unknown,
    errors: ErrorBag,
  ): ReplicationProfileTargetKind | undefined {
    if (value === undefined) {
      return undefined;
    }

    return this.parseAllowedQueryValue(
      value,
      errors,
      'targetKind',
      REPLICATION_PROFILE_TARGET_KINDS,
      normalizeReplicationProfileTargetKind,
    );
  }

  private parseOriginFilter(value: unknown, errors: ErrorBag): ReplicationProfileCatalogOrigin {
    if (value === undefined) {
      return 'all';
    }

    return (
      this.parseAllowedQueryValue(
        value,
        errors,
        'origin',
        REPLICATION_PROFILE_CATALOG_ORIGINS,
        normalizeReplicationProfileCatalogOrigin,
      ) ?? 'all'
    );
  }

  private parseIncludeDeprecatedFilter(value: unknown, errors: ErrorBag): boolean {
    if (value === undefined) {
      return false;
    }

    const parsed = this.parseSingleQueryValue(value);
    const normalized = typeof parsed === 'string' ? parsed.trim().toLowerCase() : parsed;

    if (normalized === 'true' || normalized === true) {
      return true;
    }

    if (normalized === 'false' || normalized === false) {
      return false;
    }

    errors.includeDeprecated = ['includeDeprecated must be either true or false.'];
    return false;
  }

  private parseSearchFilter(value: unknown, errors: ErrorBag): string | undefined {
    if (value === undefined) {
      return undefined;
    }

    const parsed = this.parseSingleQueryValue(value);
    if (typeof parsed !== 'string') {
      errors.search = ['search must be a string.'];
      return undefined;
    }

    const trimmed = parsed.trim();

    return trimmed.length > 0 ? trimmed : undefined;
  }

  private parseAllowedQueryValue<T extends string>(
    value: unknown,
    errors: ErrorBag,
    field: string,
    allowed: readonly T[],
    normalize: (value: unknown) => T | null,
  ): T | undefined {
    const parsed = normalize(this.parseSingleQueryValue(value));

    if (!parsed) {
      errors[field] = [`${field} must be one of: ${allowed.join(', ')}.`];
    }

    return parsed ?? undefined;
  }

  private parseSingleQueryValue(value: unknown): string | boolean | null {
    if (typeof value === 'string' || typeof value === 'boolean') {
      return value;
    }

    return null;
  }

  private toIsoString(value: Date | string): string {
    return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
  }

  // Services are resolved lazily so read endpoints never build the heavier
  // apply-service dependency chain. The DI container already returns cached
  // singletons, so no per-request memoization is needed here.
  private replicationProfileService(): Promise<ReplicationProfileService> {
    return this._app.getService<ReplicationProfileService>(ReplicationProfileService.name);
  }

  private profileApplicationService(): Promise<ProfileApplicationService> {
    return this._app.getService<ProfileApplicationService>(ProfileApplicationService.name);
  }

  private replicationProfileSnapshotService(): Promise<ReplicationProfileSnapshotService> {
    return this._app.getService<ReplicationProfileSnapshotService>(
      ReplicationProfileSnapshotService.name,
    );
  }

  private async assertCanManageProfile(
    request: Request,
    authorization: Authorization,
    replicationProfileService: ReplicationProfileService,
    failure: Omit<
      ReplicationProfileManagementFailureAuditInput,
      'actor' | 'fwCloudId' | 'reason' | 'startedAt' | 'status'
    >,
  ): Promise<void> {
    if (authorization.can()) {
      return;
    }

    await replicationProfileService.auditProfileManagementFailure({
      ...failure,
      fwCloudId: this._fwCloud.id,
      actor: this.mutationActor(request),
      reason: 'Forbidden',
      status: 403,
      startedAt: new Date(),
    });

    throw new HttpException('Forbidden', 403);
  }

  private resolveUserId(request: Request): number | null {
    return request.session.user?.id ?? request.session.user_id ?? null;
  }

  private applicationActor(request: Request): ProfileApplicationActor {
    return {
      user: request.session.user,
      sessionId: AuditLogHelper.resolveSessionId(request),
      sourceIp: request.ip ?? null,
    };
  }

  private mutationActor(request: Request): ReplicationProfileMutationActor {
    return {
      userId: this.resolveUserId(request),
      userName: request.session.user?.username ?? null,
      sessionId: AuditLogHelper.resolveSessionId(request),
      sourceIp: request.ip ?? null,
    };
  }

  private profileMutationOptions(request: Request): CreateCustomReplicationProfileOptions {
    const actor = this.mutationActor(request);

    return {
      fwCloudId: this._fwCloud.id,
      actor,
      userId: actor.userId ?? null,
    };
  }

  private selectedProfileOptions(request: Request): ReplicationProfileMutationOptions {
    return { ...this.profileMutationOptions(request), templateId: this.parseTemplateId(request) };
  }

  private requestProfileCode(
    body: Partial<ReplicationProfileStoreDto>,
    replicationProfileService: ReplicationProfileService,
  ): string | null {
    if (typeof body.code === 'string' && body.code.trim().length > 0) {
      return body.code;
    }

    return typeof body.name === 'string' && body.name.trim().length > 0
      ? replicationProfileService.slugFromName(body.name)
      : null;
  }

  /** Recheck the saved identity in case the same path was reused after commit. */
  private async savedResponse(profile: ReplicationProfile): Promise<ReplicationProfileResponseDto> {
    const service = await this.replicationProfileService();
    const saved = await service.readProfile({
      code: profile.code,
      version: 'latest',
      userId: profile.userId,
      templateId: profile.id,
    });
    if (!saved) throw new NotFoundException('Replication profile not found');
    if (saved.template.error) throw saved.template.error;
    return this.toResponse(saved);
  }

  private async toResponse({
    profile,
    template,
    hasPrevious,
    templateId,
  }: ReplicationProfileWithTemplate): Promise<ReplicationProfileResponseDto> {
    const isCustom = !profile.isBuiltin;
    const model = normalizeProfileVpnRuleParameters(template.model);

    // Each external object also tells what it resolves to in this FWCloud, or that it is missing.
    if (Array.isArray(model?.objectReferences)) {
      model.objectReferences = (
        await resolveProfileObjectReferences(model, this._fwCloud.id)
      ).objectReferences;
    }

    return {
      id: profile.id,
      templateId,
      origin: getReplicationProfileOrigin(profile),
      code: profile.code,
      version: profile.versionSlot,
      hasPrevious,
      name: profile.name,
      description: profile.description,
      scope: profile.scope,
      category: profile.category,
      targetKind: profile.targetKind,
      model,
      templateError: template.error
        ? { reason: template.error.reason, message: template.error.message }
        : null,
      isBuiltin: profile.isBuiltin,
      isCustom,
      isActive: profile.isActive,
      isDeprecated: profile.isDeprecated,
      userId: profile.userId,
      fwcloudId: profile.fwCloudId,
      createdBy: profile.created_by,
      updatedBy: profile.updated_by,
      createdAt: this.toIsoString(profile.created_at),
      updatedAt: this.toIsoString(profile.updated_at),
      is_built_in: profile.isBuiltin,
      is_active: profile.isActive,
      is_deprecated: profile.isDeprecated,
      fwcloud_id: profile.fwCloudId,
      user_id: profile.userId,
    };
  }

  private toValidationResponse(
    validationErrors: ReplicationProfileValidationError[],
  ): Record<string, unknown> {
    const warnings = validationErrors.filter((error) => error.severity === 'warning');
    const errors = validationErrors.filter((error) => error.severity !== 'warning');

    return {
      valid: errors.length === 0,
      errors,
      warnings,
    };
  }
}
