import { HttpException, HttpStatus } from '@nestjs/common';
import type { AccountErrorCode } from '../contracts/accounts.contracts.js';

/** Nest's error body plus a stable `code` the client can branch on. */
export function accountError(status: HttpStatus, code: AccountErrorCode, message: string, extra?: Record<string, unknown>): HttpException {
  const error = HttpStatus[status]
    ?.toLowerCase()
    .split('_')
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join(' ');
  return new HttpException({ statusCode: status, error, message, code, ...extra }, status);
}
