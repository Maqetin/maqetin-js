import { isNonEmptyString } from './identify.js';
import { g } from './runtime.js';

/** The 401 codes for a refused identity token: the batch is held for a new token, never dropped for them. */
export const IDENTITY_TOKEN_CODES = [
  'token_expired',
  'invalid_signature',
  'sub_mismatch',
  'no_matching_key',
  'exp_required',
] as const;

export type IdentityTokenCode = (typeof IDENTITY_TOKEN_CODES)[number];

/** The 401 code for a batch that names a user and carries no token, in a workspace that requires one. */
export const TOKEN_REQUIRED = 'token_required';

export function isIdentityTokenCode(value: unknown): value is IdentityTokenCode {
  return (IDENTITY_TOKEN_CODES as readonly unknown[]).includes(value);
}

export interface IdentityToken {
  value: string;
  sub: string;
  /** Seconds since the epoch, as in the JWT. */
  exp: number;
}

function base64UrlJson(part: string): unknown {
  const atob = g.atob;
  const Decoder = g.TextDecoder;
  if (!atob || !Decoder) return undefined;
  const base64 = part.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4));
  const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
  return JSON.parse(new Decoder().decode(bytes));
}

/**
 * Reads `sub` and `exp` from a JWT's payload. The signature is not checked here: the gateway checks it. Returns a
 * reason when the token cannot be one the gateway would accept for `userId`.
 */
export function readIdentityToken(token: unknown, userId: string): IdentityToken | string {
  if (!isNonEmptyString(token)) return 'the identity token must be a non-empty string';
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some((p) => !/^[A-Za-z0-9_-]+$/.test(p)))
    return 'the identity token is not a JWT';
  let payload: unknown;
  try {
    payload = base64UrlJson(parts[1] as string);
  } catch {
    return 'the identity token is not a JWT';
  }
  if (typeof payload !== 'object' || payload === null) return 'the identity token is not a JWT';
  const { sub, exp } = payload as Record<string, unknown>;
  if (!isNonEmptyString(sub)) return 'the identity token has no sub';
  if (typeof exp !== 'number' || !Number.isFinite(exp)) return 'the identity token has no exp';
  if (sub !== userId) return 'the identity token is for another user (its sub is not the userId)';
  return { value: token, sub, exp };
}
