import { expect, test } from 'bun:test';
import {
  REMEMBER_ME_TTL_MS,
  SESSION_TTL_MS,
  createSession,
  isSessionValid,
} from '../src/auth/session.ts';

test('a new session expires after the default TTL', () => {
  const session = createSession('u-1', 1_000);
  expect(session.expiresAt).toBe(1_000 + SESSION_TTL_MS);
  expect(isSessionValid(session, 1_000 + SESSION_TTL_MS - 1)).toBe(true);
  expect(isSessionValid(session, 1_000 + SESSION_TTL_MS)).toBe(false);
});

test('a remember-me session lasts for the remember-me TTL', () => {
  const session = createSession('u-1', 1_000, { rememberMe: true });
  expect(session.expiresAt).toBe(1_000 + REMEMBER_ME_TTL_MS);
  expect(REMEMBER_ME_TTL_MS).toBeGreaterThan(SESSION_TTL_MS);
});
