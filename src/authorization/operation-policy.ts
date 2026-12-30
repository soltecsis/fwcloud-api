/** Independent capabilities: exemption from locking is not authorization to read. */
export interface OperationPolicy {
  readonly kind: 'query' | 'mutation' | 'operation' | 'session';
  readonly viewerAllowed: boolean;
  readonly requiresCloudLock: boolean;
  readonly requiresConfirmationToken: boolean;
}

/** Use only after reviewing the handler and its services for writes and secrets. */
export const consultationOperation: Readonly<OperationPolicy> = Object.freeze({
  kind: 'query',
  viewerAllowed: true,
  requiresCloudLock: false,
  requiresConfirmationToken: false,
});

export const sessionOperation: Readonly<OperationPolicy> = Object.freeze({
  ...consultationOperation,
  kind: 'session',
});

/** Keep the role and token checks for operations that do not need a FWCloud write lock. */
export const confirmedOperationWithoutLock: Readonly<OperationPolicy> = Object.freeze({
  kind: 'operation',
  viewerAllowed: false,
  requiresCloudLock: false,
  requiresConfirmationToken: true,
});

/** A lock command manages ownership itself. */
export const cloudLockOperation = confirmedOperationWithoutLock;

declare module 'express-serve-static-core' {
  interface Request {
    /** Resolved once before role checks, confirmation and lock acquisition. */
    operationPolicy?: Readonly<OperationPolicy>;
  }
}
