import { expect, test } from 'bun:test';
import { handleHealth } from '../src/api/routes.ts';

test('health route reports ok', () => {
  expect(handleHealth()).toEqual({ status: 200, body: { status: 'ok' } });
});
