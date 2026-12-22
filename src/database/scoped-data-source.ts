import { AsyncLocalStorage } from 'node:async_hooks';
import {
  AfterQueryEvent,
  BeforeQueryEvent,
  DataSource,
  EntitySubscriberInterface,
  EventSubscriber,
  InsertEvent,
  QueryRunner,
  ReplicationMode,
} from 'typeorm';

interface QueryScope {
  runner: QueryRunner;
  observer?: Pick<EntitySubscriberInterface, 'afterQuery' | 'afterInsert'>;
  failure?: Error;
  closed: boolean;
}

const scope = new AsyncLocalStorage<QueryScope>();

/**
 * The legacy Query adapter, DataSource.query and repositories cached at service
 * startup all acquire runners here. Only the async call chain borrowing the
 * runner sees it. Nested TypeORM transactions use its normal savepoints.
 */
export class ScopedDataSource extends DataSource {
  override createQueryRunner(mode?: ReplicationMode): QueryRunner {
    const current = scope.getStore();
    if (current?.runner.dataSource !== this) return super.createQueryRunner(mode);
    if (current.closed) throw new Error('The database operation has already finished.');
    return current.runner;
  }
}

export async function withQueryRunner<T>(
  runner: QueryRunner,
  work: () => Promise<T>,
  observer?: QueryScope['observer'],
): Promise<T> {
  // Consumers release their borrowed runner after each query. Only the owner
  // may return the physical connection to the pool.
  const borrowed = new Proxy(runner, {
    get(target, key, receiver) {
      return key === 'release' ? async () => {} : Reflect.get(target, key, receiver);
    },
  });
  const current: QueryScope = { runner: borrowed, observer, closed: false };
  return scope.run(current, async () => {
    try {
      return await work();
    } finally {
      current.closed = true;
    }
  });
}

export function outsideQueryScope<T>(work: () => Promise<T>): Promise<T> {
  return scope.exit(work);
}

@EventSubscriber()
export class ScopedQuerySubscriber implements EntitySubscriberInterface {
  beforeQuery(event: BeforeQueryEvent): void {
    const current = scope.getStore();
    if (current?.runner.dataSource !== event.dataSource) return;
    if (current.closed) throw new Error('The database operation has already finished.');
    // InnoDB may already have rolled back the transaction (e.g. a deadlock).
    // Do not let a caller that caught the error issue autocommitted writes.
    if (current.failure && !/^ROLLBACK\b/i.test(event.query)) throw current.failure;
  }

  afterQuery(event: AfterQueryEvent): void {
    const current = scope.getStore();
    if (current?.runner.dataSource !== event.dataSource) return;
    if (!event.success) current.failure ??= event.error;
    current.observer?.afterQuery?.(event);
  }

  afterInsert(event: InsertEvent<unknown>): void {
    const current = scope.getStore();
    if (current?.runner.dataSource === event.dataSource) current.observer?.afterInsert?.(event);
  }
}
