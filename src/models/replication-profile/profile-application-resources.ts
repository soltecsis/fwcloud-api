import { AsyncLocalStorage } from 'node:async_hooks';
import type { AfterQueryEvent, InsertEvent, QueryRunner } from 'typeorm';

export interface ProfileApplicationResource {
  /** Database table or the PKI directory of a CA. Composite keys use their column names. */
  type: string;
  id: number | Record<string, number>;
  objectType?: number;
  creation: 'created' | 'reused';
  cleanup: 'not_required' | 'pending' | 'removed' | 'failed';
  error?: string;
}

export interface ProfileApplicationStatus {
  operationId: number;
  fwCloudId: number;
  target: { kind: 'firewall' | 'cluster'; id: number };
  state: 'running' | 'applied' | 'rolled_back' | 'reconciliation_required';
  error?: string;
  resources: ProfileApplicationResource[];
}

export const applicationResources = new AsyncLocalStorage<ProfileApplicationResources>();

/**
 * SQL insert results include writes performed inside the legacy models and
 * the routing/system services, even when those methods subsequently throw.
 * Never infer ownership from a name, a binding, or a before/after catalog diff.
 */
export class ProfileApplicationResources {
  private readonly rows = new Map<string, ProfileApplicationResource>();
  failure?: Error;

  constructor(private readonly resources: ProfileApplicationResource[]) {}

  record(
    type: string,
    id: ProfileApplicationResource['id'],
    creation: ProfileApplicationResource['creation'],
    objectType?: number,
  ): void {
    const key = type + ':' + JSON.stringify(id);
    let entry = this.rows.get(key);
    if (!entry) {
      entry = { type, id, creation, cleanup: creation === 'created' ? 'pending' : 'not_required' };
      this.rows.set(key, entry);
      this.resources.push(entry);
    }
    // A later reference to an object created earlier in this run is still owned.
    if (objectType !== undefined) entry.objectType = objectType;
  }

  /** TypeORM supplies every generated key, including bulk routing/system links. */
  afterInsert({ metadata, entity }: InsertEvent<unknown>): void {
    if (!entity) return;
    const key: Record<string, number> = {};
    for (const column of metadata.primaryColumns) {
      key[column.databaseName] = Number(column.getEntityValue(entity));
    }
    const values = Object.values(key);
    if (values.every(Number.isSafeInteger)) {
      this.record(metadata.tableName, values.length === 1 ? values[0] : key, 'created');
    }
  }

  afterQuery({ query, rawResults, success, error }: AfterQueryEvent): void {
    if (!success) {
      this.failure ??= error;
      return;
    }
    const match = /^\s*INSERT\s+INTO\s+`?(\w+)`?/i.exec(query);
    if (match && rawResults?.affectedRows && rawResults.insertId) {
      this.record(match[1].toLowerCase(), Number(rawResults.insertId), 'created');
    }
  }

  /** Legacy policy links without a generated ID are identified by their composite key. */
  recordPolicyLink(table: string, rule: number, values: Record<string, number | null>): void {
    // policy_r__ipobj has a generated id_pi, already reported by the driver.
    if (table === 'policy_r__ipobj') return;
    const key: Record<string, number> = { rule };
    for (const [column, value] of Object.entries(values)) {
      if (column !== 'position_order' && value !== null) key[column] = value;
    }
    this.record(table, key, 'created');
  }
}

/** Recheck rolled-back writes using mapped identifiers, never SQL or paths supplied by the caller. */
export async function verifyResourceAbsent(
  runner: QueryRunner,
  fwCloudId: number,
  { type, id }: ProfileApplicationResource,
): Promise<void> {
  const metadata = runner.dataSource.getMetadata(type);
  const where: Record<string, number> = {};
  for (const column of metadata.primaryColumns) {
    const value = typeof id === 'number' ? id : id[column.databaseName];
    if (!Number.isSafeInteger(value)) throw new Error('Cannot verify an incomplete resource key.');
    where[column.propertyName] = value;
  }
  const cloud = metadata.findColumnWithDatabaseName('fwcloud');
  if (cloud) where[cloud.propertyName] = fwCloudId;
  if (!(await runner.manager.existsBy(metadata.target, where))) return;
  if (type === 'ipobj' || type === 'ipobj_g') {
    const [reference] = await runner.query(
      `SELECT rule FROM policy_r__ipobj WHERE ${type} = ? LIMIT 1`,
      [id],
    );
    if (reference)
      throw new Error('A policy rule references this object. Manual reconciliation required.');
  }
  throw new Error(
    'This identifier is still in use. Verify ownership before manual reconciliation.',
  );
}
