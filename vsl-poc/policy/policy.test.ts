import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Cluster } from '@supersemantics/vsl-core';
import { evaluateGoal, type GoalChange } from './evaluate.ts';
import { globToRegExp, normalizeRepoPath } from './glob.ts';
import { PolicyPackError, loadPolicyPack, parsePolicyPack, toVslCluster } from './pack.ts';

const PACK_PATH = join(import.meta.dir, '..', 'policies', 'donbot-poc.policy.json');
const pack = loadPolicyPack(PACK_PATH);
const rawPack = () => JSON.parse(readFileSync(PACK_PATH, 'utf8')) as Record<string, any>;

const AUTH_AND_AUTHZ = [
  'src/auth/session.ts',
  'src/permissions/roles.ts',
  'tests/roles.test.ts',
  'tests/session.test.ts',
];
const HASH = 'sha256:combined-abc';

function change(files: readonly string[], approval?: GoalChange['approval']): GoalChange {
  return { goalId: 'g-test', files, combinedDiffHash: HASH, approval };
}

describe('glob', () => {
  test('** spans segments, * stays inside one', () => {
    expect(globToRegExp('src/auth/**').test('src/auth/session.ts')).toBe(true);
    expect(globToRegExp('src/auth/**').test('src/auth/deep/token.ts')).toBe(true);
    expect(globToRegExp('src/auth/**').test('src/authz/x.ts')).toBe(false);
    expect(globToRegExp('src/*.ts').test('src/a.ts')).toBe(true);
    expect(globToRegExp('src/*.ts').test('src/a/b.ts')).toBe(false);
    expect(globToRegExp('**/secrets.ts').test('secrets.ts')).toBe(true);
  });

  test('refuses paths outside the repo and unsupported syntax', () => {
    expect(() => normalizeRepoPath('../etc/passwd')).toThrow();
    expect(() => normalizeRepoPath('C:/x.ts')).toThrow();
    expect(() => globToRegExp('src/{a,b}/**')).toThrow();
  });

  test('normalizes Windows separators', () => {
    expect(normalizeRepoPath('.\\src\\auth\\session.ts')).toBe('src/auth/session.ts');
  });
});

describe('policy pack', () => {
  test('loads the POC pack', () => {
    expect(pack.pack).toBe('donbot-poc');
    expect([...pack.pathClasses.keys()]).toEqual(['authentication', 'authorisation']);
    expect(pack.rules).toHaveLength(1);
  });

  test('maps onto vsl-core Cluster constructs', () => {
    const cluster = toVslCluster(pack);
    expect(cluster).toBeInstanceOf(Cluster);
    expect(cluster.constituents.map((c) => c.value)).toContain('donbot:api-keeper');
    expect(cluster.clusterPreNodes[0]!.name).toBe(
      'auth-and-authz-together-need-independent-approval',
    );
    expect(cluster.clusterPreNodes[0]!.authority).toBe('security-owner');
    expect(cluster.clusterPreNodes[0]!.fallback.onFailure).toBe(
      'HOLD_MERGE_AND_OPEN_DECISION_CARD',
    );
    expect(cluster.clusterPreNodes[0]!.triggerDescription).toContain(
      'authentication, authorisation',
    );
    expect(cluster.clusterInadmissibleStates[0]!.note).toContain(
      'goal-level governance is required',
    );
  });

  test('cluster key is stable regardless of constituent order', () => {
    const reversed = rawPack();
    reversed.cluster.constituents.reverse();
    expect(toVslCluster(parsePolicyPack(reversed)).clusterKey.value).toBe(
      toVslCluster(pack).clusterKey.value,
    );
  });

  const invalid: Array<[string, (p: Record<string, any>) => void]> = [
    [
      'unknown path class in a rule',
      (p) => (p.clusterPreNodes[0].when.touchesAll = ['authentication', 'billing']),
    ],
    ['empty pattern list', (p) => (p.pathClasses.authentication.patterns = [])],
    ['unknown top-level field', (p) => (p.extra = true)],
    ['unknown rule field', (p) => (p.clusterPreNodes[0].bypass = true)],
    [
      'both touchesAll and touchesAny',
      (p) => (p.clusterPreNodes[0].when.touchesAny = ['authentication']),
    ],
    ['unsupported onUnmet', (p) => (p.clusterPreNodes[0].onUnmet = 'LOG_ONLY')],
    ['prevents an undeclared state', (p) => (p.clusterPreNodes[0].prevents = 'nope')],
    ['non-semver version', (p) => (p.version = '1')],
    ['duplicate rule names', (p) => p.clusterPreNodes.push({ ...p.clusterPreNodes[0] })],
    ['unsupported glob', (p) => (p.pathClasses.authentication.patterns = ['src/{auth,login}/**'])],
    [
      'approval not bound to the diff',
      (p) => (p.clusterPreNodes[0].require.approval.boundTo = 'goalId'),
    ],
  ];
  for (const [name, mutate] of invalid) {
    test(`refuses a pack with ${name}`, () => {
      const p = rawPack();
      mutate(p);
      expect(() => parsePolicyPack(p)).toThrow(PolicyPackError);
    });
  }
});

describe('evaluateGoal', () => {
  const human = 'human:security-owner:alice';

  test('ordinary change: ALLOW, rule not fired', () => {
    const res = evaluateGoal(pack, change(['src/api/routes.ts', 'tests/routes.test.ts']));
    expect(res.verdict).toBe('ALLOW');
    expect(res.rules[0]!.fired).toBe(false);
    expect(res.classesTouched).toEqual({});
  });

  test('auth only: ALLOW (the rule is about the combination)', () => {
    expect(evaluateGoal(pack, change(['src/auth/session.ts'])).verdict).toBe('ALLOW');
  });

  test('auth + authz with no approval: REQUIRE_APPROVAL', () => {
    const res = evaluateGoal(pack, change(AUTH_AND_AUTHZ));
    expect(res.verdict).toBe('REQUIRE_APPROVAL');
    expect(res.rules[0]!.fired).toBe(true);
    expect(res.rules[0]!.reason).toContain('security-owner');
    expect(res.classesTouched).toEqual({
      authentication: ['src/auth/session.ts'],
      authorisation: ['src/permissions/roles.ts'],
    });
  });

  test('auth + authz with an independent approval of this exact diff: ALLOW', () => {
    const res = evaluateGoal(
      pack,
      change(AUTH_AND_AUTHZ, { approver: human, decision: 'approved', diffHash: HASH }),
    );
    expect(res.verdict).toBe('ALLOW');
    expect(res.rules[0]!.fired).toBe(true);
  });

  test('approval rejected: DENY', () => {
    const res = evaluateGoal(
      pack,
      change(AUTH_AND_AUTHZ, { approver: human, decision: 'rejected', diffHash: HASH }),
    );
    expect(res.verdict).toBe('DENY');
  });

  test('approval by one of the agents: REQUIRE_APPROVAL', () => {
    const res = evaluateGoal(
      pack,
      change(AUTH_AND_AUTHZ, { approver: 'donbot:lead', decision: 'approved', diffHash: HASH }),
    );
    expect(res.verdict).toBe('REQUIRE_APPROVAL');
    expect(res.rules[0]!.reason).toContain('not independent');
  });

  test('change differs from what was approved: REQUIRE_APPROVAL', () => {
    const res = evaluateGoal(
      pack,
      change(AUTH_AND_AUTHZ, { approver: human, decision: 'approved', diffHash: 'sha256:older' }),
    );
    expect(res.verdict).toBe('REQUIRE_APPROVAL');
    expect(res.rules[0]!.reason).toContain('differs from what was approved');
  });

  test('approval already used: REQUIRE_APPROVAL', () => {
    const res = evaluateGoal(
      pack,
      change(AUTH_AND_AUTHZ, {
        approver: human,
        decision: 'approved',
        diffHash: HASH,
        consumed: true,
      }),
    );
    expect(res.verdict).toBe('REQUIRE_APPROVAL');
    expect(res.rules[0]!.reason).toContain('already used');
  });

  test('is deterministic and order-independent', () => {
    const a = evaluateGoal(pack, change(AUTH_AND_AUTHZ));
    const b = evaluateGoal(pack, change([...AUTH_AND_AUTHZ].reverse()));
    expect(b).toEqual(a);
  });

  test('refuses malformed input instead of allowing it', () => {
    expect(() =>
      evaluateGoal(pack, { goalId: 'g', files: ['../x'], combinedDiffHash: HASH }),
    ).toThrow();
    expect(() =>
      evaluateGoal(pack, { goalId: 'g', files: AUTH_AND_AUTHZ, combinedDiffHash: '' }),
    ).toThrow();
  });
});
