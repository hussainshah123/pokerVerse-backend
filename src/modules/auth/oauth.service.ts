import { Inject, Injectable, Logger, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtError, JwtVerifier, type JwtClaims } from '@nestjs/authentication';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { OAuthProvider } from '../../contracts/accounts.contracts.js';

/** What a provider's ID-token check needs: `JwtVerifier` fits, tests pass their own. */
export interface IdTokenVerifier {
  verify(token: string): Promise<JwtClaims>;
}
export type OAuthVerifiers = Record<OAuthProvider, IdTokenVerifier | null>;
export const OAUTH_VERIFIERS = Symbol('OAUTH_VERIFIERS');

export const GOOGLE_JWKS = 'https://www.googleapis.com/oauth2/v3/certs';
export const GOOGLE_ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];
export const APPLE_JWKS = 'https://appleid.apple.com/auth/keys';
export const APPLE_ISSUER = 'https://appleid.apple.com';

function list(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Builds the verifiers from env: `GOOGLE_CLIENT_IDS` (comma list: iOS,
 * Android and web client ids) and `APPLE_BUNDLE_ID` (comma list allowed, e.g.
 * the app's bundle id and a Services ID). A provider without config is `null`
 * and its route answers 503.
 */
/**
 * PokerVerse's own Google OAuth client ids (Firebase project zynga-app): the
 * web client (the ID token audience on Android) and the Android client. They
 * are public — they ship inside the app — so they're the default when
 * GOOGLE_CLIENT_IDS isn't set. Set GOOGLE_CLIENT_IDS=disabled to turn Google off.
 */
export const DEFAULT_GOOGLE_CLIENT_IDS = [
  '241116294166-gmhidhdqf4t2mj08ma05djv5a9a4bv50.apps.googleusercontent.com',
  '241116294166-uhp5cvc3r198cdd0l6q1patj13r107qi.apps.googleusercontent.com',
];

export function oauthVerifiersFromConfig(config: ConfigService): OAuthVerifiers {
  const raw = config.get<string>('GOOGLE_CLIENT_IDS');
  const google = raw?.trim() === 'disabled' ? [] : raw?.trim() ? list(raw) : DEFAULT_GOOGLE_CLIENT_IDS;
  const apple = list(config.get<string>('APPLE_BUNDLE_ID'));
  return {
    google: google.length
      ? new JwtVerifier({ jwks: GOOGLE_JWKS, issuer: GOOGLE_ISSUERS, audience: google, algorithms: ['RS256'], clockTolerance: '60s' })
      : null,
    apple: apple.length ? new JwtVerifier({ jwks: APPLE_JWKS, issuer: APPLE_ISSUER, audience: apple, algorithms: ['RS256'], clockTolerance: '60s' }) : null,
  };
}

export interface VerifiedIdentity {
  provider: OAuthProvider;
  subject: string;
  /** Only when the provider says the address is verified. */
  email: string | null;
  name: string | null;
}

@Injectable()
export class OAuthService {
  private readonly log = new Logger(OAuthService.name);

  constructor(@Inject(OAUTH_VERIFIERS) private readonly verifiers: OAuthVerifiers) {}

  async verify(provider: OAuthProvider, token: string, nonce?: string): Promise<VerifiedIdentity> {
    const verifier = this.verifiers[provider];
    if (!verifier) {
      throw new ServiceUnavailableException({
        statusCode: 503,
        error: 'Service Unavailable',
        message: `${provider === 'google' ? 'Google' : 'Apple'} sign-in is not configured`,
        code: 'PROVIDER_NOT_CONFIGURED',
      });
    }
    let claims: JwtClaims;
    try {
      claims = await verifier.verify(token);
    } catch (e) {
      if (e instanceof JwtError) throw invalidToken();
      // JWKS unreachable: an outage, not the client's fault.
      this.log.error(`${provider} key set unavailable: ${(e as Error).message}`);
      throw new ServiceUnavailableException(`${provider} sign-in is temporarily unavailable`);
    }
    if (typeof claims.sub !== 'string' || !claims.sub) throw invalidToken();
    if (nonce !== undefined && !nonceMatches(claims.nonce, nonce)) throw invalidToken();
    const verified = claims.email_verified === true || claims.email_verified === 'true';
    const email = verified && typeof claims.email === 'string' ? claims.email.trim().toLowerCase() : null;
    const name = typeof claims.given_name === 'string' ? claims.given_name : typeof claims.name === 'string' ? claims.name : null;
    return { provider, subject: claims.sub, email, name };
  }
}

/** The raw nonce, or its SHA-256 hex (Apple's iOS SDK sends the hash). */
function nonceMatches(claim: unknown, nonce: string): boolean {
  if (typeof claim !== 'string') return false;
  const candidates = [nonce, createHash('sha256').update(nonce).digest('hex')];
  return candidates.some((c) => c.length === claim.length && timingSafeEqual(Buffer.from(c), Buffer.from(claim)));
}

function invalidToken(): UnauthorizedException {
  return new UnauthorizedException({ statusCode: 401, error: 'Unauthorized', message: 'Invalid identity token', code: 'INVALID_IDENTITY_TOKEN' });
}
