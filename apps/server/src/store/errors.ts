/**
 * Why a write was refused. The HTTP layer maps the code to a status:
 * not_found → 404, invalid → 400, conflict → 409, not_approved → 409, blocked → 409 (approval
 * refused while blocking checks stand; `details` lists them).
 */
export type StoreErrorCode = 'not_found' | 'invalid' | 'conflict' | 'not_approved' | 'blocked';

export class StoreError extends Error {
  constructor(
    readonly code: StoreErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'StoreError';
  }
}

export const notFound = (what: string, id: string) =>
  new StoreError('not_found', `${what} ${id} not found`);
