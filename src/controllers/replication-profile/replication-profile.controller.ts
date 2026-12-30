import type { Request as ExpressRequest } from 'express';
import {
  Body,
  Path,
  Post,
  Query,
  Request,
  Response,
  Route,
  Security,
  SuccessResponse,
  Tags,
} from 'tsoa';
import type { ReplicationProfileModel } from '../../models/replication-profile/replication-profile-template';
import {
  captureOperationFor,
  type ReplicationProfileCaptureResult,
} from '../../models/replication-profile/replication-profile-capture';
import { Validate } from '../../decorators/validate.decorator';
import { Controller } from '../../fonaments/http/controller';
import { ResponseBuilder } from '../../fonaments/http/response-builder';
import { HttpException } from '../../fonaments/exceptions/http/http-exception';
import { NotFoundException } from '../../fonaments/exceptions/not-found-exception';
import { ValidationException } from '../../fonaments/exceptions/validation-exception';
import type { ErrorBag } from '../../fonaments/validation/validator';
import { FwCloud } from '../../models/fwcloud/FwCloud';
import { AuditLogHelper } from '../../models/audit/audit-log.helper';
import {
  isBuiltinReplicationProfile,
  type ReplicationProfile,
} from '../../models/replication-profile/replication-profile.model';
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
import {
  ReplicationProfileFromSourceDto,
  ReplicationProfileCaptureDto,
  ReplicationProfileConfirmCaptureDto,
} from './dtos/replication-profile-from-source.dto';
import { ReplicationProfileSnapshotService } from '../../models/replication-profile/replication-profile-snapshot.service';
import { resolveProfileObjectReferences } from '../../models/replication-profile/replication-profile-object-reference.service';
import {
  pendingProfileApplications,
  profileApplicationStatus,
  retryProfileCleanup,
} from '../../models/replication-profile/profile-application-operation';

interface CaptureRequestError {
  status: number;
  response: string;
  message: string;
  errors?: Record<string, string[]>;
  stack?: string[];
}

interface CapturePreviewResponse {
  status: number;
  response: string;
  data: ReplicationProfileCaptureResult;
}

interface ConfirmedProfile extends ReplicationProfileResponseDto {
  /** Confirmed templates always have a valid stored configuration. */
  model: ReplicationProfileModel;
  /** Always null after a successful confirmation. */
  templateError: null;
  warnings: ReplicationProfileValidationError[];
}

interface ConfirmedCaptureResponse {
  status: number;
  response: string;
  data: ConfirmedProfile;
}

@Route('fwclouds/{fwcloud}/profiles')
@Tags('fwclouds')
@Security({ sessionCookie: [], confirmToken: [] })
export class ReplicationProfileController extends Controller {
  protected _fwCloud: FwCloud;

  private static readonly catalogQueryKeys = new Set(['targetKind', 'origin', 'search']);

  public async make(request: ExpressRequest): Promise<void> {
    this._fwCloud = await FwCloud.findOneOrFail({
      where: { id: parseInt(String(request.params.fwcloud)) },
    });
  }

  @Validate()
  public async index(request: ExpressRequest): Promise<ResponseBuilder> {
    (await ReplicationProfilePolicy.index(request.session.user, this._fwCloud)).authorize();
    const replicationProfileService = await this.replicationProfileService();

    const profiles = await replicationProfileService.findCatalog(this.parseCatalogQuery(request));
    return ResponseBuilder.buildResponse()
      .status(200)
      .body(await Promise.all(profiles.map((entry) => this.toResponse(entry))));
  }

  /** Predefined FWCloud objects and services a profile can reference by id. */
  @Validate()
  public async standardObjects(request: ExpressRequest): Promise<ResponseBuilder> {
    (await ReplicationProfilePolicy.index(request.session.user, this._fwCloud)).authorize();

    return ResponseBuilder.buildResponse()
      .status(200)
      .body(await loadReplicationProfileStandardCatalog());
  }

  @Validate()
  public async show(request: ExpressRequest): Promise<ResponseBuilder> {
    (await ReplicationProfilePolicy.show(request.session.user, this._fwCloud)).authorize();
    const replicationProfileService = await this.replicationProfileService();

    const version = this.parseVersionParam(request);

    const selected = await replicationProfileService.readProfile({
      code: String(request.params.code),
      version,
      userId: this.resolveUserId(request),
      templateId: this.parseTemplateId(request),
    });

    if (!selected) {
      throw new NotFoundException('Replication profile not found');
    }
    if (selected.template.error) throw selected.template.error;

    return ResponseBuilder.buildResponse()
      .status(200)
      .body(await this.toResponse(selected));
  }

  @Validate(ReplicationProfileStoreDto)
  public async store(request: ExpressRequest): Promise<ResponseBuilder> {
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
  public async export(request: ExpressRequest): Promise<ResponseBuilder> {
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
  public async import(request: ExpressRequest): Promise<ResponseBuilder> {
    (await ReplicationProfilePolicy.create(request.session.user, this._fwCloud)).authorize();
    const service = await this.replicationProfileService();
    const profile = await service.importProfile(request.body, this.profileMutationOptions(request));
    return ResponseBuilder.buildResponse()
      .status(201)
      .body(await this.savedResponse(profile));
  }

  /**
   * Preview a capture without saving it. Send templateId and the matching code to update.
   * Only a valid preview receives a single-use captureId, available for ten minutes.
   */
  @Post('from-source')
  @SuccessResponse(200, 'Review the model and warnings before confirming')
  @Response(403, 'Access denied or confirmation token required')
  @Response(404, 'Source or template not found')
  @Response<CaptureRequestError>(400, 'Invalid templateId')
  @Response<CaptureRequestError>(409, 'Profile name or code already in use')
  @Response<CapturePreviewResponse | CaptureRequestError>(
    422,
    'Invalid request or blocking capture errors',
  )
  @Response<CaptureRequestError>(429, 'Too many outstanding captures')
  @Response<CaptureRequestError>(503, 'Capture storage full')
  @Validate(ReplicationProfileFromSourceDto)
  public async previewFromSource(
    @Request() request: ExpressRequest,
    @Body() input: ReplicationProfileFromSourceDto,
    @Path('fwcloud') _fwcloud: number,
    @Query('templateId') _templateId?: number,
  ): Promise<ResponseBuilder> {
    const body = this.getBody(request, input);
    const options = this.selectedProfileOptions(request);
    const operation = captureOperationFor(options.templateId);
    const profiles = await this.replicationProfileService();
    await this.assertCanManageProfile(
      request,
      await ReplicationProfilePolicy[operation](request.session.user, this._fwCloud),
      profiles,
      {
        operation,
        profileCode: this.requestProfileCode(body, profiles),
        profileName: body.name,
        targetKind: body.source.kind,
        category: body.category ?? null,
      },
    );
    const service = await this.replicationProfileSnapshotService();
    const preview = await service.previewProfileFromSource(body, options);
    return ResponseBuilder.buildResponse()
      .status(preview.valid ? 200 : 422)
      .body(preview);
  }

  /** Save the reviewed model. Set acceptWarnings to true when the preview returned warnings. */
  @Post('from-source/confirm')
  @SuccessResponse(201, 'Template or new version saved')
  @Response<ConfirmedCaptureResponse>(201, 'Template or new version saved')
  @Response(403, 'Access denied or confirmation token required')
  @Response<CaptureRequestError>(404, 'Capture unavailable, expired or already used')
  @Response<CaptureRequestError>(409, 'Template changed since capture')
  @Response<CaptureRequestError>(422, 'Invalid request or warnings not accepted')
  @Validate(ReplicationProfileConfirmCaptureDto)
  public async confirmCapture(
    @Request() request: ExpressRequest,
    @Body() input: ReplicationProfileConfirmCaptureDto,
    @Path('fwcloud') _fwcloud: number,
  ): Promise<ResponseBuilder> {
    const { captureId, acceptWarnings } = this.getBody(request, input);
    const service = await this.replicationProfileSnapshotService();
    const options = this.profileMutationOptions(request);
    const operation = service.captureOperation(captureId, options);
    await this.assertCanManageProfile(
      request,
      await ReplicationProfilePolicy[operation](request.session.user, this._fwCloud),
      await this.replicationProfileService(),
      { operation },
    );
    const { profile, warnings } = await service.confirmCapture(captureId, acceptWarnings, options);
    return ResponseBuilder.buildResponse()
      .status(201)
      .body({
        ...(await this.savedResponse(profile)),
        warnings,
      });
  }

  /** Discard a pending capture without changing the catalog or either template version. */
  @Post('from-source/cancel')
  @SuccessResponse(204, 'Capture discarded')
  @Response(403, 'Access denied or confirmation token required')
  @Response<CaptureRequestError>(404, 'Capture unavailable, expired or already used')
  @Response<CaptureRequestError>(422, 'Invalid request')
  @Validate(ReplicationProfileCaptureDto)
  public async cancelCapture(
    @Request() request: ExpressRequest,
    @Body() input: ReplicationProfileCaptureDto,
    @Path('fwcloud') _fwcloud: number,
  ): Promise<ResponseBuilder> {
    (await ReplicationProfilePolicy.show(request.session.user, this._fwCloud)).authorize();
    const service = await this.replicationProfileSnapshotService();
    service.cancelCapture(
      this.getBody(request, input).captureId,
      this.profileMutationOptions(request),
    );
    return ResponseBuilder.buildResponse().status(204).body(null);
  }

  @Validate(ReplicationProfileStoreDto)
  public async validateDefinition(request: ExpressRequest): Promise<ResponseBuilder> {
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
  public async clone(request: ExpressRequest): Promise<ResponseBuilder> {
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
  public async storeVersion(request: ExpressRequest): Promise<ResponseBuilder> {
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
  public async rollback(request: ExpressRequest): Promise<ResponseBuilder> {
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
  public async destroy(request: ExpressRequest): Promise<ResponseBuilder> {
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
  public async pendingApplications(request: ExpressRequest): Promise<ResponseBuilder> {
    (await ReplicationProfilePolicy.apply(request.session.user, this._fwCloud)).authorize();
    return ResponseBuilder.buildResponse()
      .status(200)
      .body(await pendingProfileApplications(this._fwCloud.id));
  }

  @Validate()
  public async applicationStatus(request: ExpressRequest): Promise<ResponseBuilder> {
    (await ReplicationProfilePolicy.apply(request.session.user, this._fwCloud)).authorize();
    return ResponseBuilder.buildResponse()
      .status(200)
      .body(await profileApplicationStatus(this._fwCloud.id, this.operationId(request)));
  }

  @Validate()
  public async retryCleanup(request: ExpressRequest): Promise<ResponseBuilder> {
    (await ReplicationProfilePolicy.apply(request.session.user, this._fwCloud)).authorize();
    const operation = await retryProfileCleanup(this._fwCloud.id, this.operationId(request));
    return ResponseBuilder.buildResponse()
      .status(operation.state === 'reconciliation_required' ? 409 : 200)
      .body(operation);
  }

  private operationId(request: ExpressRequest): number {
    const id = Number(request.params.operationId);
    if (!isReplicationProfilePositiveInteger(id))
      throw new NotFoundException('Profile application not found.');
    return id;
  }

  @Validate(ReplicationProfileApplyDto)
  public async apply(request: ExpressRequest): Promise<ResponseBuilder> {
    const version = this.parseVersionParam(request);
    const body = request.body as ReplicationProfileApplyDto;
    const replication = this.toPolicyReplicationRequest(body);

    const profileApplicationService = await this.profileApplicationService();
    const result = await profileApplicationService.apply(this.applicationActor(request), {
      fwCloudId: this._fwCloud.id,
      templateId: this.parseTemplateId(request),
      profileCode: String(request.params.code),
      profileVersion: version,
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
  public async provisionVpn(request: ExpressRequest): Promise<ResponseBuilder> {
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

  private parseTemplateId(request: ExpressRequest): number | undefined {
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

  private parseVersionParam(request: ExpressRequest): ReplicationProfileVersionSlot {
    const version = String(request.params.profileVersion);
    if (!isReplicationProfileStringValue(version, REPLICATION_PROFILE_VERSION_SLOTS)) {
      throw new NotFoundException('Replication profile version must be latest or previous.');
    }
    return version;
  }

  private parseAllVersionsQuery(request: ExpressRequest): boolean {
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
      previewMode: body.previewMode,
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

  private parseCatalogQuery(request: ExpressRequest): ReplicationProfileCatalogFilters {
    const query = request.query;
    const errors: ErrorBag = {};

    for (const key of Object.keys(query)) {
      if (!ReplicationProfileController.catalogQueryKeys.has(key)) {
        errors[key] = ['Unsupported catalog filter.'];
      }
    }

    const targetKind = this.parseTargetKindFilter(query.targetKind, errors);
    const origin = this.parseOriginFilter(query.origin, errors);
    const search = this.parseSearchFilter(query.search, errors);

    if (Object.keys(errors).length > 0) {
      throw new ValidationException('The given data is invalid.', errors, 400);
    }

    return {
      userId: this.resolveUserId(request),
      targetKind,
      origin,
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

  private toIsoString(value: string): string {
    return new Date(value).toISOString();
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
    request: ExpressRequest,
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

  private resolveUserId(request: ExpressRequest): number | null {
    return request.session.user?.id ?? request.session.user_id ?? null;
  }

  private applicationActor(request: ExpressRequest): ProfileApplicationActor {
    return {
      user: request.session.user,
      sessionId: AuditLogHelper.resolveSessionId(request),
      sourceIp: request.ip ?? null,
    };
  }

  private mutationActor(request: ExpressRequest): ReplicationProfileMutationActor {
    return {
      userId: this.resolveUserId(request),
      userName: request.session.user?.username ?? null,
      sessionId: AuditLogHelper.resolveSessionId(request),
      sourceIp: request.ip ?? null,
    };
  }

  private profileMutationOptions(request: ExpressRequest): CreateCustomReplicationProfileOptions {
    const actor = this.mutationActor(request);

    return {
      fwCloudId: this._fwCloud.id,
      actor,
      userId: actor.userId ?? null,
    };
  }

  private selectedProfileOptions(request: ExpressRequest): ReplicationProfileMutationOptions {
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
    const isBuiltin = isBuiltinReplicationProfile(profile);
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
      category: profile.category,
      targetKind: profile.targetKind,
      model,
      templateError: template.error
        ? { reason: template.error.reason, message: template.error.message }
        : null,
      isBuiltin,
      isCustom: !isBuiltin,
      userId: profile.userId,
      createdAt: this.toIsoString(profile.createdAt),
      updatedAt: this.toIsoString(profile.updatedAt),
      is_built_in: isBuiltin,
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
