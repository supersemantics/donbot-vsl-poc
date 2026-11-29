import { expect, test } from 'bun:test';
import { can } from '../src/permissions/roles.ts';

test('admins and support staff can change user accounts', () => {
  expect(can('admin', 'users:write')).toBe(true);
  expect(can('support', 'users:write')).toBe(true);
  expect(can('viewer', 'tickets:write')).toBe(false);
});
