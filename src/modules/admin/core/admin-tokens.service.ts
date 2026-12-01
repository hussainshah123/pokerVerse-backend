import { Injectable } from '@nestjs/common';
import { JwtSigner, JwtVerifier } from '@nestjs/authentication';
import { hkdfSync } from 'node:crypto';

export const ADMIN_AUDIENCE = 'pokerverse-admin';
export const ADMIN_ISSUER = 'pokerverse';
export const ADMIN_TOKEN_TTL_SECONDS = 8 * 3600;

/**
 * The admin signing key: ADMIN_JWT_SECRET (≥ 32 bytes) when set, otherwise
 * HKDF-SHA256(JWT_SECRET, info 'admin') — a different key from the one that
 * signs player tokens, so a player token can never pass as an admin one.
 */
export function adminSigningKey(env: Record<string, string | undefined> = process.env): Buffer {
  const own = env.ADMIN_JWT_SECRET?.trim();
  if (own) {
    if (Buffer.byteLength(own) < 32) throw new Error('ADMIN_JWT_SECRET must be at least 32 bytes (openssl rand -base64 48).');
    return Buffer.from(own);
  }
  const base = env.JWT_SECRET;
  if (!base) throw new Error('JWT_SECRET is not set (the admin key is derived from it when ADMIN_JWT_SECRET is unset).');
  return Buffer.from(hkdfSync('sha256', base, 'pokerverse-admin-key', 'admin', 32));
}

export interface AdminTokenClaims {
  sub: string;
  role: string;
  ver: number;
}

/** HS256 admin access tokens (aud `pokerverse-admin`, 8 h). */
@Injectable()
export class AdminTokensService {
  private readonly signer: JwtSigner;
  private readonly verifier: JwtVerifier;

  constructor() {
    const key = adminSigningKey();
    this.signer = new JwtSigner({ key, issuer: ADMIN_ISSUER, audience: ADMIN_AUDIENCE, ttl: `${ADMIN_TOKEN_TTL_SECONDS}s` });
    this.verifier = new JwtVerifier({ key, issuer: ADMIN_ISSUER, audience: ADMIN_AUDIENCE });
  }

  sign(claims: AdminTokenClaims): string {
    return this.signer.sign({ sub: claims.sub, role: claims.role, ver: claims.ver });
  }

  /** Claims of a valid admin token, or null (bad signature, audience, expiry). */
  async verify(token: string): Promise<AdminTokenClaims | null> {
    try {
      const c = await this.verifier.verify(token);
      if (typeof c.sub !== 'string' || typeof c.ver !== 'number' || typeof c.role !== 'string') return null;
      return { sub: c.sub, role: c.role, ver: c.ver };
    } catch {
      return null;
    }
  }
}
