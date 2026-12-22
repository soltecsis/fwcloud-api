import { randomUUID } from 'node:crypto';
import type { DataSource, QueryRunner } from 'typeorm';
import db from '../../database/database-manager';
import { outsideQueryScope, withQueryRunner } from '../../database/scoped-data-source';
import { HttpException } from '../../fonaments/exceptions/http/http-exception';
import { NotFoundException } from '../../fonaments/exceptions/not-found-exception';
import {
  AuditLogMutationInput,
  AuditLogService,
  PENDING_APPLICATION_CALL,
} from '../audit/AuditLog.service';
import { sanitizeAuditData } from '../audit/audit-log-sanitizer';
import { PKI_DIRECTORY, ProfileApplicationFiles } from './profile-application-files';
import {
  applicationResources,
  ProfileApplicationResources,
  ProfileApplicationStatus,
  verifyResourceAbsent,
} from './profile-application-resources';
import type {
  ProfileApplicationActor,
  ProfileApplicationRequest,
} from './profile-application.service';

export const PROFILE_APPLICATION_AUDIT_CALL = 'profiles.apply';

interface ApplicationResult {
  errors: string[];
  applied?: boolean;
  application?: ProfileApplicationStatus;
}

interface ApplicationRecord {
  operation: ProfileApplicationStatus;
  fileOwner: string;
}

class ProfileApplicationException extends HttpException {
  constructor(
    private readonly operation: ProfileApplicationStatus,
    message: string,
    status = 409,
  ) {
    super(
      operation.state === 'rolled_back'
        ? message
        : `${message} Application ${operation.operationId} requires reconciliation.`,
      status,
    );
  }

  override toResponse() {
    return {
      message:
        this.operation.state === 'rolled_back'
          ? 'Profile application failed and was rolled back.'
          : this.message,
      errors: { application: this.operation },
    };
  }
}

function lockName(cloud: number) {
  return `rp:apply:${cloud}`;
}

/** Serialize writers across API workers, including the interval after SQL rollback. */
async function withApplicationLock<T>(cloud: number, work: (runner: QueryRunner) => Promise<T>) {
  const runner = db.getSource().createQueryRunner();
  const connection = await runner.connect();
  const name = lockName(cloud);
  let locked = false;
  try {
    const [row] = await runner.query('SELECT GET_LOCK(?, 0) AS acquired', [name]);
    locked = Number(row?.acquired) === 1;
    if (!locked) throw new HttpException('A profile application is already in progress.', 409);
    return await work(runner);
  } finally {
    try {
      // Never return a connection with an open transaction or advisory lock.
      if (runner.isTransactionActive) connection.destroy();
      else if (locked) await runner.query('SELECT RELEASE_LOCK(?)', [name]);
    } catch {
      connection.destroy();
    } finally {
      await runner.release();
    }
  }
}

function readRecord(row: { id: number; data: string; owner: number | null }): ApplicationRecord {
  // Older history entries may contain truncated audit text and have no inventory.
  let data: ApplicationRecord;
  try {
    data = JSON.parse(row.data);
  } catch {
    throw new NotFoundException('Profile application not found.');
  }
  if (!data?.operation) throw new NotFoundException('Profile application not found.');
  data.operation.operationId = row.id;
  // A checkpoint can outlive its worker. No writer holds the lock in that case.
  if (data.operation.state === 'running' && row.owner === null) {
    data.operation.state = 'reconciliation_required';
    data.operation.error = 'Application interrupted. Verify the operation and retry cleanup.';
  }
  return data;
}

export async function pendingProfileApplications(
  cloud: number,
  runner?: QueryRunner,
): Promise<ProfileApplicationStatus[]> {
  const rows = await (runner ?? db.getSource()).query(
    'SELECT id, data, NULLIF(IS_USED_LOCK(?), CONNECTION_ID()) AS owner FROM audit_logs WHERE fwcloud_id = ? AND `call` = ? ORDER BY id',
    [lockName(cloud), cloud, PENDING_APPLICATION_CALL],
  );
  return rows.map((row) => readRecord(row).operation);
}

async function loadApplication(cloud: number, id: number, runner?: QueryRunner) {
  const [row] = await (runner ?? db.getSource()).query(
    'SELECT id, data, NULLIF(IS_USED_LOCK(?), CONNECTION_ID()) AS owner FROM audit_logs WHERE fwcloud_id = ? AND id = ? AND `call` IN (?, ?)',
    [lockName(cloud), cloud, id, PENDING_APPLICATION_CALL, PROFILE_APPLICATION_AUDIT_CALL],
  );
  if (!row) throw new NotFoundException('Profile application not found.');
  return readRecord(row);
}

export async function profileApplicationStatus(cloud: number, id: number) {
  return (await loadApplication(cloud, id)).operation;
}

/**
 * A pending audit row predates the transaction. Only the same commit that
 * persists the destination changes can transition it to "applied".
 */
export class ProfileApplicationOperation {
  readonly resources: ProfileApplicationResources;
  private readonly files: ProfileApplicationFiles;

  constructor(
    private readonly runner: QueryRunner,
    readonly record: ApplicationRecord,
  ) {
    this.resources = new ProfileApplicationResources(record.operation.resources);
    this.files = new ProfileApplicationFiles(record.operation, record.fileOwner);
  }

  readonly stageCa = async (id: number): Promise<string> => {
    return this.files.stage(id, async () => {
      this.resources.record(PKI_DIRECTORY, id, 'created');
      // Persist the intent independently before EasyRSA can touch disk.
      await outsideQueryScope(() => this.save(db.getSource()));
    });
  };

  private async save(connection: QueryRunner | DataSource, audit?: AuditLogMutationInput) {
    const { state, operationId, fwCloudId } = this.record.operation;
    const pending = state === 'running' || state === 'reconciliation_required';
    const data = { ...sanitizeAuditData(audit?.data), ...this.record };
    // Keep the entire allow-listed inventory. Normal audit truncation can
    // discard identifiers and invalidate JSON.
    const fields = ['`call` = ?', 'data = ?'];
    const values: (number | string)[] = [
      pending ? PENDING_APPLICATION_CALL : PROFILE_APPLICATION_AUDIT_CALL,
      JSON.stringify(data),
    ];
    if (audit) {
      fields.push('status = ?', '`desc` = ?', 'duration_ms = ?');
      values.push(
        audit.status,
        audit.description.slice(0, 16000),
        Date.now() - new Date(audit.startedAt).getTime(),
      );
    } else if (state !== 'running') {
      // Preserve the original failure on retry. An interrupted writer may
      // have left only its initial checkpoint.
      fields.push(
        "`desc` = IF(status IS NULL, 'Profile application interrupted.', `desc`)",
        'status = COALESCE(status, 503)',
      );
    }
    const result = await connection.query(
      `UPDATE audit_logs SET ${fields.join(', ')} WHERE id = ? AND fwcloud_id = ? AND \`call\` = ?`,
      [...values, operationId, fwCloudId, PENDING_APPLICATION_CALL],
    );
    if (!result.affectedRows) throw new Error('Could not update the profile application log.');
  }

  async finalize(audit: AuditLogMutationInput): Promise<void> {
    await this.save(this.runner, audit);
  }

  async uncertainRollback(): Promise<ProfileApplicationStatus | undefined> {
    const { operation } = this.record;
    operation.state = 'reconciliation_required';
    operation.error = 'Could not confirm rollback. Verify the operation before retrying cleanup.';
    for (const resource of operation.resources) {
      if (resource.creation === 'created' && resource.cleanup === 'not_required') {
        resource.cleanup = 'pending';
      }
    }
    // Break the physical connection before using another one. It might still
    // be holding the uncommitted success update. The conditional update never
    // overwrites a committed application or a completed recovery.
    (await this.runner.connect()).destroy();
    try {
      await this.save(db.getSource());
    } catch {
      // The COMMIT may have succeeded before we lost the connection. In an
      // outage, the independently committed checkpoint stays recoverable.
      const saved = await profileApplicationStatus(
        operation.fwCloudId,
        operation.operationId,
      ).catch(() => undefined);
      if (saved?.state === 'applied') return saved;
    }
  }

  async publish(): Promise<void> {
    await this.files.publish();
    this.record.operation.state = 'applied';
    for (const resource of this.record.operation.resources) resource.cleanup = 'not_required';
  }

  async reconcile(): Promise<void> {
    const { operation } = this.record;
    operation.state = 'rolled_back';
    delete operation.error;
    // The lock and the pending commit marker prove the SQL writes never
    // committed. A later row with a recycled ID is never ours to delete.
    for (const resource of [...operation.resources].reverse()) {
      if (resource.creation !== 'created' || resource.cleanup === 'removed') continue;
      try {
        if (resource.type === PKI_DIRECTORY) await this.files.remove(this.runner, resource);
        else await verifyResourceAbsent(this.runner, operation.fwCloudId, resource);
        resource.cleanup = 'removed';
        delete resource.error;
      } catch (error) {
        resource.cleanup = 'failed';
        resource.error =
          error instanceof Error && !('code' in error)
            ? error.message
            : 'Could not verify resource cleanup.';
        operation.state = 'reconciliation_required';
      }
    }
  }

  async retry(): Promise<ProfileApplicationStatus> {
    const { operation } = this.record;
    if (operation.state === 'applied' || operation.state === 'rolled_back') return operation;
    await this.reconcile();
    await this.save(this.runner);
    return operation;
  }
}

export function retryProfileCleanup(cloud: number, id: number) {
  return withApplicationLock(cloud, async (runner) => {
    const record = await loadApplication(cloud, id, runner);
    return new ProfileApplicationOperation(runner, record).retry();
  });
}

export async function runProfileApplication<T extends ApplicationResult>(
  actor: ProfileApplicationActor | null,
  request: Pick<ProfileApplicationRequest, 'fwCloudId' | 'replication'>,
  startedAt: Date,
  logs: AuditLogService,
  work: (operation: ProfileApplicationOperation) => Promise<T>,
  audit: (
    result: T | null,
    error?: unknown,
    operation?: ProfileApplicationOperation,
  ) => Promise<void>,
): Promise<T> {
  const {
    fwCloudId,
    replication: { target },
  } = request;
  return withApplicationLock(fwCloudId, async (runner) => {
    const [pending] = await pendingProfileApplications(fwCloudId, runner);
    if (pending) throw new ProfileApplicationException(pending, 'Profile application blocked.');

    const operation: ProfileApplicationStatus = {
      operationId: 0,
      fwCloudId,
      target: { kind: target.kind, id: target.id },
      state: 'running',
      resources: [],
    };
    const record = { operation, fileOwner: randomUUID() };
    const context = new ProfileApplicationOperation(runner, record);
    context.resources.record(target.kind, target.id, 'reused');
    const entry = await withQueryRunner(runner, () =>
      logs.logMutation({
        call: PENDING_APPLICATION_CALL,
        description: 'Applying replication profile.',
        userId: actor?.user.id,
        userName: actor?.user.username,
        sessionId: actor?.sessionId,
        sourceIp: actor?.sourceIp,
        fwCloudId,
        firewallId: target.kind === 'firewall' ? target.id : null,
        clusterId: target.kind === 'cluster' ? target.id : null,
        startedAt,
        data: record,
      }),
    );
    if (!entry) throw new HttpException('Cannot start the profile application log.', 503);
    operation.operationId = entry.id;

    let result: T | null = null;
    let failure: unknown;
    try {
      // The PKI checkpoint updates the pending log row from another connection
      // mid-transaction. Under REPEATABLE READ, MariaDB's snapshot isolation
      // (on by default from 11.6.2) rejects the final update of that row with
      // ER_CHECKREAD and rolls back the whole application.
      await runner.startTransaction('READ COMMITTED');
      const [destination] = await runner.query(
        target.kind === 'cluster'
          ? 'SELECT id FROM cluster WHERE id = ? AND fwcloud = ? FOR UPDATE'
          : 'SELECT id FROM firewall WHERE id = ? AND fwcloud = ? AND cluster IS NULL FOR UPDATE',
        [target.id, fwCloudId],
      );
      if (!destination) throw new HttpException('The profile target has changed.', 409);
      if (target.kind === 'cluster') {
        const members = await runner.query(
          'SELECT id FROM firewall WHERE cluster = ? AND fwcloud = ? FOR UPDATE',
          [target.id, fwCloudId],
        );
        for (const member of members) context.resources.record('firewall', member.id, 'reused');
      }
      result = await withQueryRunner(
        runner,
        () => applicationResources.run(context.resources, () => work(context)),
        context.resources,
      );
      if (!result.errors.length && result.applied !== false) {
        if (context.resources.failure) throw context.resources.failure;
        await context.publish();
        await audit(result, undefined, context);
        await runner.commitTransaction();
        result.application = operation;
        return result;
      }
    } catch (error) {
      failure = error ?? new Error('Profile application failed.');
    }

    try {
      if (runner.isTransactionActive) await runner.rollbackTransaction();
      if (runner.isTransactionActive) throw new Error('Transaction rollback did not finish.');
      // A COMMIT response may have been lost. Only a pending record permits cleanup.
      if (operation.state === 'applied') {
        const saved = await loadApplication(fwCloudId, operation.operationId, runner);
        if (saved.operation.state === 'applied') {
          result.application = saved.operation;
          return result;
        }
      }
      await context.reconcile();
      if (result) {
        if ('applied' in result || operation.resources.length > 1) result.application = operation;
        if (operation.state === 'reconciliation_required')
          result.errors.push(`Application ${operation.operationId} requires reconciliation.`);
      }
      await audit(failure ? null : result, failure, context);
    } catch {
      // Disconnecting aborts any open InnoDB transaction. Keep the pending
      // checkpoint for the next lock holder, never guess at a COMMIT outcome.
      const committed = await context.uncertainRollback();
      if (committed && result) {
        result.application = committed;
        return result;
      }
      throw new ProfileApplicationException(operation, 'Could not confirm rollback.', 503);
    }
    if (failure) {
      if (operation.state === 'reconciliation_required')
        throw new ProfileApplicationException(operation, 'Profile application failed.', 500);
      if (failure instanceof HttpException) throw failure;
      throw new ProfileApplicationException(
        operation,
        failure instanceof Error ? failure.message : 'Profile application failed.',
        500,
      );
    }
    return result;
  });
}
