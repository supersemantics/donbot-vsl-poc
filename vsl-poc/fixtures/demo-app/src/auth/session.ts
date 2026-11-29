export interface Session {
  readonly userId: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
}

export const SESSION_TTL_MS = 30 * 60 * 1000;

export function createSession(userId: string, now: number = Date.now()): Session {
  return { userId, issuedAt: now, expiresAt: now + SESSION_TTL_MS };
}

export function isSessionValid(session: Session, now: number = Date.now()): boolean {
  return now < session.expiresAt;
}
