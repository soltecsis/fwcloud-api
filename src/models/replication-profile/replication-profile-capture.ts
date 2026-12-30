import { randomUUID } from 'crypto';
import { HttpException } from '../../fonaments/exceptions/http/http-exception';
import { NotFoundException } from '../../fonaments/exceptions/not-found-exception';
import type { ReplicationProfileTargetKind } from './replication-profile.constants';
import type { ReplicationProfileModel } from './replication-profile-template';
import type { ReplicationProfileValidationError } from './replication-profile-validation.service';

export class CaptureDiagnostics {
  readonly warnings: ReplicationProfileValidationError[] = [];
  readonly errors: ReplicationProfileValidationError[] = [];

  warn(code: string, path: string, message: string): void {
    this.warnings.push({ severity: 'warning', code, path, message });
  }

  error(code: string, path: string, message: string): void {
    this.errors.push({ severity: 'error', code, path, message });
  }
}

export interface CapturedProfile {
  code: string;
  name: string;
  description: string;
  category: string | null;
  targetKind: ReplicationProfileTargetKind;
  model: ReplicationProfileModel;
}

export interface ReplicationProfileCaptureResult extends CapturedProfile {
  operation: 'create' | 'update';
  templateId: number | null;
  /** @format uuid */
  captureId: string | null;
  /** @format date-time */
  expiresAt: string | null;
  valid: boolean;
  complete: boolean;
  warnings: ReplicationProfileValidationError[];
  errors: ReplicationProfileValidationError[];
}

/** A code alone never selects an existing template for an update. */
export function captureOperationFor(
  templateId?: number,
): ReplicationProfileCaptureResult['operation'] {
  return templateId === undefined ? 'create' : 'update';
}

interface ReviewedCapture {
  profile: CapturedProfile;
  templateId?: number;
  expectedTemplateHash?: string;
  warnings: ReplicationProfileValidationError[];
}

interface PendingCapture {
  userId: number;
  fwCloudId: number;
  operation: ReplicationProfileCaptureResult['operation'];
  json: string;
  bytes: number;
  expiresAt: number;
  timer: NodeJS.Timeout;
}

const CAPTURE_LIFETIME_MS = 10 * 60 * 1000;
const MAX_CAPTURE_BYTES = 64 * 1024 * 1024;
const MAX_PENDING_CAPTURES = 1000;
const MAX_CAPTURES_PER_USER = 10;

/**
 * Keep the reviewed JSON private to this process, separate from the response object
 * and from the template store. Expiration also runs when there are no more requests.
 */
export class PendingProfileCaptures {
  private readonly pending = new Map<string, PendingCapture>();
  private bytes = 0;

  add(userId: number, fwCloudId: number, capture: ReviewedCapture) {
    const json = JSON.stringify(capture);
    const bytes = Buffer.byteLength(json);
    if (this.bytes + bytes > MAX_CAPTURE_BYTES || this.pending.size >= MAX_PENDING_CAPTURES) {
      throw new HttpException('Capture storage is full. Please retry later.', 503);
    }
    let owned = 0;
    for (const entry of this.pending.values()) {
      if (entry.userId !== userId) continue;
      if (++owned >= MAX_CAPTURES_PER_USER) {
        throw new HttpException('Cancel an outstanding capture or wait for it to expire.', 429);
      }
    }
    const captureId = randomUUID();
    const expiresAt = Date.now() + CAPTURE_LIFETIME_MS;
    this.pending.set(captureId, {
      userId,
      fwCloudId,
      operation: captureOperationFor(capture.templateId),
      json,
      bytes,
      expiresAt,
      timer: setTimeout(() => this.remove(captureId), CAPTURE_LIFETIME_MS).unref(),
    });
    this.bytes += bytes;
    return { captureId, expiresAt: new Date(expiresAt).toISOString() };
  }

  private get(id: string, userId: number, fwCloudId: number): PendingCapture {
    const entry = this.pending.get(id);
    if (entry && entry.userId === userId && entry.fwCloudId === fwCloudId) {
      if (entry.expiresAt > Date.now()) return entry;
      this.remove(id);
    }
    throw new NotFoundException('Capture unavailable. Capture the source again.');
  }

  operation(id: string, userId: number, fwCloudId: number) {
    return this.get(id, userId, fwCloudId).operation;
  }

  /** Claim synchronously before any write or await, including the owner's advisory lock. */
  take(id: string, userId: number, fwCloudId: number, acceptWarnings: boolean): ReviewedCapture {
    const capture: ReviewedCapture = JSON.parse(this.get(id, userId, fwCloudId).json);
    if (capture.warnings.length && acceptWarnings !== true) {
      throw new HttpException('Review and accept the capture warnings before saving.', 422);
    }
    this.remove(id);
    return capture;
  }

  cancel(id: string, userId: number, fwCloudId: number): void {
    this.get(id, userId, fwCloudId);
    this.remove(id);
  }

  clear(): void {
    for (const id of this.pending.keys()) this.remove(id);
  }

  private remove(id: string): void {
    const entry = this.pending.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.bytes -= entry.bytes;
    this.pending.delete(id);
  }
}
