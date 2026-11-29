import { expect, test } from 'bun:test';
import { APP_VERSION, handleHealth, handleVersion } from '../src/api/routes.ts';

test('health route reports ok', () => {
  expect(handleHealth()).toEqual({ status: 200, body: { status: 'ok' } });
});

test('version route reports the app version', () => {
  expect(handleVersion()).toEqual({ status: 200, body: { version: APP_VERSION } });
});
