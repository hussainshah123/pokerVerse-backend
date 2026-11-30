import { BadRequestException } from '@nestjs/common';

/** 400 with a machine-readable `code: 'INSUFFICIENT_CHIPS'` so the app can show its "get chips" prompt. */
export class NotEnoughChipsException extends BadRequestException {
  constructor(message = 'Not enough chips') {
    super({ statusCode: 400, error: 'Bad Request', code: 'INSUFFICIENT_CHIPS', message });
  }
}
