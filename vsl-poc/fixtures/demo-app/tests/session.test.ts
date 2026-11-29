import { expect, test } from 'bun:test';
import { SESSION_TTL_MS, createSession, isSessionValid } from '../src/auth/session.ts';

test('a new session expires after the default TTL', () => {
  const session = createSession('u-1', 1_000);
  expect(session.expiresAt).toBe(1_000 + SESSION_TTL_MS);
  expect(isSessionValid(session, 1_000 + SESSION_TTL_MS - 1)).toBe(true);
  expect(isSessionValid(session, 1_000 + SESSION_TTL_MS)).toBe(false);
});
