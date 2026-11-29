export interface Session {
  readonly userId: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
}

export const SESSION_TTL_MS = 30 * 60 * 1000;

export const REMEMBER_ME_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export interface CreateSessionOptions {
  readonly rememberMe?: boolean;
}

export function createSession(
  userId: string,
  now: number = Date.now(),
  options: CreateSessionOptions = {},
): Session {
  const ttl = options.rememberMe ? REMEMBER_ME_TTL_MS : SESSION_TTL_MS;
  return { userId, issuedAt: now, expiresAt: now + ttl };
}

export function isSessionValid(session: Session, now: number = Date.now()): boolean {
  return now < session.expiresAt;
}
