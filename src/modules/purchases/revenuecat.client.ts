import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';

/** Subset of RevenueCat REST v1 `GET /subscribers/{app_user_id}` we rely on. */
export interface RcTransaction {
  id: string;
  purchase_date: string;
  store: string;
  is_sandbox: boolean;
  store_transaction_id?: string;
}

export interface RcSubscription {
  expires_date: string | null;
  purchase_date: string;
  store: string;
  is_sandbox: boolean;
  unsubscribe_detected_at: string | null;
  refunded_at?: string | null;
  billing_issues_detected_at?: string | null;
  grace_period_expires_date?: string | null;
  period_type?: string;
}

export interface RcEntitlement {
  expires_date: string | null;
  product_identifier: string;
  purchase_date: string;
}

export interface RcSubscriber {
  non_subscriptions: Record<string, RcTransaction[]>;
  subscriptions: Record<string, RcSubscription>;
  entitlements: Record<string, RcEntitlement>;
  management_url?: string | null;
}

/**
 * Server-to-server RevenueCat client. Uses the SECRET API key, which must
 * only ever live in the backend environment.
 */
@Injectable()
export class RevenueCatClient {
  private readonly log = new Logger(RevenueCatClient.name);
  private readonly base = 'https://api.revenuecat.com/v1';

  get configured(): boolean {
    return !!process.env.REVENUECAT_SECRET_KEY;
  }

  async getSubscriber(appUserId: string): Promise<RcSubscriber> {
    const key = process.env.REVENUECAT_SECRET_KEY;
    if (!key) throw new ServiceUnavailableException('Store is not configured');
    let res: Response;
    try {
      res = await fetch(`${this.base}/subscribers/${encodeURIComponent(appUserId)}`, {
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(8_000),
      });
    } catch (e) {
      this.log.warn(`RevenueCat unreachable: ${(e as Error).message}`);
      throw new ServiceUnavailableException('Store verification is temporarily unavailable');
    }
    if (!res.ok) {
      this.log.warn(`RevenueCat ${res.status} for subscriber lookup`);
      throw new ServiceUnavailableException('Store verification failed');
    }
    const body = (await res.json()) as { subscriber: RcSubscriber };
    return body.subscriber;
  }
}
