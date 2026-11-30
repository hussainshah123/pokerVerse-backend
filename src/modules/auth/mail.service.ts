import { Injectable, Logger } from '@nestjs/common';

export type AccountCodeKind = 'PASSWORD_RESET' | 'EMAIL_VERIFICATION';

export interface AccountCodeMail {
  kind: AccountCodeKind;
  userId: string;
  /** The address stored on the account (never the one typed in a form). */
  to: string;
  code: string;
  expiresAt: Date;
}

/**
 * Outgoing account email. Bind a real implementation (`@nestjs/mail`, SES,
 * Postmark, ...) with `{ provide: MailService, useClass: ... }` in AuthModule.
 */
export abstract class MailService {
  abstract sendCode(mail: AccountCodeMail): Promise<void>;
}

/**
 * No provider configured: development logs the code (with the user id, not
 * the address); tests read it from `sent`; production logs nothing secret
 * and warns that no mail was delivered.
 */
@Injectable()
export class DevLogMailService extends MailService {
  private readonly log = new Logger('MailService');
  /** Only filled when NODE_ENV=test. */
  readonly sent: AccountCodeMail[] = [];

  async sendCode(mail: AccountCodeMail): Promise<void> {
    const env = process.env.NODE_ENV;
    if (env === 'test') {
      this.sent.push(mail);
      if (this.sent.length > 200) this.sent.shift();
      return;
    }
    if (env === 'production') {
      this.log.warn(`No email provider configured: ${mail.kind} code for user ${mail.userId} was not delivered`);
      return;
    }
    this.log.log(`[dev] ${mail.kind} code for user ${mail.userId}: ${mail.code} (expires ${mail.expiresAt.toISOString()})`);
  }

  /** Test helper: the latest code of this kind sent to this address. */
  lastCodeFor(email: string, kind: AccountCodeKind = 'PASSWORD_RESET'): string | undefined {
    const to = email.trim().toLowerCase();
    return [...this.sent].reverse().find((m) => m.to === to && m.kind === kind)?.code;
  }
}
