import { createHash } from 'crypto';
import type { QueryRunner } from 'typeorm';
import db from '../../database/database-manager';
import { HttpException } from '../../fonaments/exceptions/http/http-exception';

/** Advisory lock of the templates of an owner. */
export function replicationProfileLockName(userId: number): string {
  return `rp:${createHash('sha256').update(String(userId)).digest('hex').slice(0, 60)}`;
}

/** Advisory lock under which new template ids are chosen, whoever their owner. */
const REPLICATION_PROFILE_ID_LOCK_NAME = 'rp:template-ids';

/**
 * Runs an operation while holding an advisory lock on its own connection.
 * Unlike an in-process mutex it also serializes different API workers, and
 * unlike a file lock it is released when the connection ends.
 */
async function withNamedLock<T>(
  runner: QueryRunner,
  name: string,
  operation: () => Promise<T>,
): Promise<T> {
  // 1 once taken; 0 when the 30 s timeout expires.
  const [result] = await runner.query('SELECT GET_LOCK(?, 30) AS acquired', [name]);
  if (Number(result?.acquired) !== 1) {
    throw new HttpException('Replication profile is being modified. Please retry.', 409);
  }
  try {
    return await operation();
  } finally {
    await runner.query('SELECT RELEASE_LOCK(?)', [name]);
  }
}

/**
 * Serializes the changes to the templates of one owner, so free codes and
 * unique names are chosen without races. Readers need no lock: every change
 * replaces a whole template file at once.
 */
export async function withReplicationProfileLock<T>(
  userId: number,
  operation: (runner: QueryRunner) => Promise<T>,
): Promise<T> {
  const runner = db.getSource().createQueryRunner();
  await runner.connect();
  try {
    return await withNamedLock(runner, replicationProfileLockName(userId), () => operation(runner));
  } finally {
    await runner.release();
  }
}

/**
 * Serializes the choice of new template ids across owners. Take it inside
 * the lock of the owner, and keep it until the new template file exists.
 */
export function withReplicationProfileIdLock<T>(
  runner: QueryRunner,
  operation: () => Promise<T>,
): Promise<T> {
  return withNamedLock(runner, REPLICATION_PROFILE_ID_LOCK_NAME, operation);
}
