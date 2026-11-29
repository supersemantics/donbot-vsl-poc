/**
 * Loads and validates a VSL POC policy pack, and maps it onto vsl-core's own
 * Cluster constructs.
 *
 * The pack is declarative JSON. vsl-core's ClusterPreNode carries no evaluation
 * logic of its own (it describes the trigger and the authority), so the
 * deterministic check lives in evaluate.ts. Loading fails closed: an unknown
 * path class, an empty pattern list, a duplicate name or an unknown field is an
 * error, never a rule that silently matches nothing.
 */
import { readFileSync } from 'node:fs';
import {
  Cluster,
  ClusterInadmissibleState,
  ClusterKey,
  ClusterPreNode,
  Fallback,
  IdentityKey,
} from '@supersemantics/vsl-core';
import { globToRegExp } from './glob.ts';

export const SUPPORTED_ON_UNMET = ['HOLD_MERGE_AND_OPEN_DECISION_CARD', 'DENY'] as const;
export type OnUnmet = (typeof SUPPORTED_ON_UNMET)[number];

export interface PathClass {
  readonly name: string;
  readonly description: string;
  readonly patterns: readonly string[];
  readonly matchers: readonly RegExp[];
}

export interface ApprovalRequirement {
  readonly independentOf: readonly string[];
  readonly boundTo: 'combinedDiffHash';
  readonly singleUse: boolean;
}

export interface ClusterRule {
  readonly name: string;
  readonly scope: 'goal';
  readonly when:
    | { readonly touchesAll: readonly string[] }
    | { readonly touchesAny: readonly string[] };
  readonly approval: ApprovalRequirement;
  readonly authority: string;
  readonly onUnmet: OnUnmet;
  readonly prevents: string;
}

export interface InadmissibleStateSpec {
  readonly name: string;
  readonly description: string;
  readonly signature: string;
  readonly note: string;
}

export interface PolicyPack {
  readonly pack: string;
  readonly version: string;
  readonly description: string;
  readonly clusterName: string;
  readonly clusterDescription: string;
  readonly constituents: readonly string[];
  readonly pathClasses: ReadonlyMap<string, PathClass>;
  readonly inadmissibleStates: readonly InadmissibleStateSpec[];
  readonly rules: readonly ClusterRule[];
}

export class PolicyPackError extends Error {
  constructor(message: string) {
    super(`Invalid policy pack: ${message}`);
    this.name = 'PolicyPackError';
  }
}

type Json = Record<string, unknown>;

function obj(value: unknown, where: string, allowed: readonly string[]): Json {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new PolicyPackError(`${where} must be an object`);
  }
  const extra = Object.keys(value).filter((k) => !allowed.includes(k));
  if (extra.length > 0)
    throw new PolicyPackError(`${where} has unknown field(s): ${extra.join(', ')}`);
  return value as Json;
}

function str(value: unknown, where: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new PolicyPackError(`${where} must be a non-empty string`);
  }
  return value;
}

function strList(value: unknown, where: string): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new PolicyPackError(`${where} must be a non-empty list`);
  }
  const items = value.map((v, i) => str(v, `${where}[${i}]`));
  const dup = items.find((v, i) => items.indexOf(v) !== i);
  if (dup) throw new PolicyPackError(`${where} lists "${dup}" twice`);
  return items;
}

function uniqueNames<T extends { readonly name: string }>(
  items: readonly T[],
  where: string,
): void {
  const seen = new Set<string>();
  for (const item of items) {
    if (seen.has(item.name))
      throw new PolicyPackError(`${where} has two entries named "${item.name}"`);
    seen.add(item.name);
  }
}

export function parsePolicyPack(raw: unknown): PolicyPack {
  const root = obj(raw, 'pack', [
    'pack',
    'version',
    'description',
    'cluster',
    'pathClasses',
    'clusterInadmissibleStates',
    'clusterPreNodes',
  ]);
  const version = str(root.version, 'version');
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new PolicyPackError('version must be semver (x.y.z)');

  const cluster = obj(root.cluster, 'cluster', ['name', 'description', 'constituents']);
  const constituents = strList(cluster.constituents, 'cluster.constituents');

  const classesRaw = obj(root.pathClasses, 'pathClasses', Object.keys(root.pathClasses ?? {}));
  const pathClasses = new Map<string, PathClass>();
  for (const [name, value] of Object.entries(classesRaw)) {
    const spec = obj(value, `pathClasses.${name}`, ['description', 'patterns']);
    const patterns = strList(spec.patterns, `pathClasses.${name}.patterns`);
    let matchers: RegExp[];
    try {
      matchers = patterns.map(globToRegExp);
    } catch (err) {
      throw new PolicyPackError(`pathClasses.${name}: ${(err as Error).message}`);
    }
    pathClasses.set(name, {
      name,
      description: str(spec.description, `pathClasses.${name}.description`),
      patterns,
      matchers,
    });
  }
  if (pathClasses.size === 0)
    throw new PolicyPackError('pathClasses must declare at least one class');

  const statesRaw = root.clusterInadmissibleStates;
  if (!Array.isArray(statesRaw) || statesRaw.length === 0) {
    throw new PolicyPackError('clusterInadmissibleStates must be a non-empty list');
  }
  const inadmissibleStates = statesRaw.map((s, i): InadmissibleStateSpec => {
    const where = `clusterInadmissibleStates[${i}]`;
    const spec = obj(s, where, ['name', 'description', 'signature', 'note']);
    return {
      name: str(spec.name, `${where}.name`),
      description: str(spec.description, `${where}.description`),
      signature: str(spec.signature, `${where}.signature`),
      note: spec.note === undefined ? '' : str(spec.note, `${where}.note`),
    };
  });
  uniqueNames(inadmissibleStates, 'clusterInadmissibleStates');

  const rulesRaw = root.clusterPreNodes;
  if (!Array.isArray(rulesRaw) || rulesRaw.length === 0) {
    throw new PolicyPackError('clusterPreNodes must be a non-empty list');
  }
  const rules = rulesRaw.map((r, i): ClusterRule => {
    const where = `clusterPreNodes[${i}]`;
    const spec = obj(r, where, [
      'name',
      'scope',
      'when',
      'require',
      'authority',
      'onUnmet',
      'prevents',
    ]);
    if (spec.scope !== 'goal') throw new PolicyPackError(`${where}.scope must be "goal"`);

    const whenSpec = obj(spec.when, `${where}.when`, ['touchesAll', 'touchesAny']);
    const keys = Object.keys(whenSpec);
    if (keys.length !== 1) {
      throw new PolicyPackError(`${where}.when needs exactly one of touchesAll / touchesAny`);
    }
    const whenKey = keys[0] as 'touchesAll' | 'touchesAny';
    const classes = strList(whenSpec[whenKey], `${where}.when.${whenKey}`);
    for (const c of classes) {
      if (!pathClasses.has(c))
        throw new PolicyPackError(`${where}.when names unknown path class "${c}"`);
    }

    const require = obj(spec.require, `${where}.require`, ['approval']);
    const approvalSpec = obj(require.approval, `${where}.require.approval`, [
      'independentOf',
      'boundTo',
      'singleUse',
    ]);
    if (approvalSpec.boundTo !== 'combinedDiffHash') {
      throw new PolicyPackError(`${where}.require.approval.boundTo must be "combinedDiffHash"`);
    }
    if (typeof approvalSpec.singleUse !== 'boolean') {
      throw new PolicyPackError(`${where}.require.approval.singleUse must be true or false`);
    }
    const independentOf = strList(
      approvalSpec.independentOf,
      `${where}.require.approval.independentOf`,
    );

    const onUnmet = str(spec.onUnmet, `${where}.onUnmet`);
    if (!(SUPPORTED_ON_UNMET as readonly string[]).includes(onUnmet)) {
      throw new PolicyPackError(`${where}.onUnmet must be one of ${SUPPORTED_ON_UNMET.join(', ')}`);
    }
    const prevents = str(spec.prevents, `${where}.prevents`);
    if (!inadmissibleStates.some((s) => s.name === prevents)) {
      throw new PolicyPackError(`${where}.prevents names unknown inadmissible state "${prevents}"`);
    }

    return {
      name: str(spec.name, `${where}.name`),
      scope: 'goal',
      when: whenKey === 'touchesAll' ? { touchesAll: classes } : { touchesAny: classes },
      approval: { independentOf, boundTo: 'combinedDiffHash', singleUse: approvalSpec.singleUse },
      authority: str(spec.authority, `${where}.authority`),
      onUnmet: onUnmet as OnUnmet,
      prevents,
    };
  });
  uniqueNames(rules, 'clusterPreNodes');

  return {
    pack: str(root.pack, 'pack'),
    version,
    description: str(root.description, 'description'),
    clusterName: str(cluster.name, 'cluster.name'),
    clusterDescription: str(cluster.description, 'cluster.description'),
    constituents,
    pathClasses,
    inadmissibleStates,
    rules,
  };
}

export function loadPolicyPack(path: string): PolicyPack {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new PolicyPackError(`cannot read ${path}: ${(err as Error).message}`);
  }
  return parsePolicyPack(raw);
}

export function describeTrigger(rule: ClusterRule): string {
  const [kind, classes] =
    'touchesAll' in rule.when ? ['all of', rule.when.touchesAll] : ['any of', rule.when.touchesAny];
  return `One goal's combined change touches ${kind}: ${classes.join(', ')}`;
}

/** The pack expressed as vsl-core constructs, so it is governed by the same vocabulary as every other VSL adapter. */
export function toVslCluster(pack: PolicyPack): Cluster {
  const constituents = pack.constituents.map((c) => new IdentityKey(c));
  return new Cluster({
    name: pack.clusterName,
    clusterKey: ClusterKey.fromConstituents(constituents),
    constituents,
    clusterInadmissibleStates: pack.inadmissibleStates.map(
      (s) =>
        new ClusterInadmissibleState({
          name: s.name,
          description: s.description,
          signature: s.signature,
          note: s.note,
        }),
    ),
    clusterPreNodes: pack.rules.map(
      (rule) =>
        new ClusterPreNode({
          name: rule.name,
          triggerDescription: describeTrigger(rule),
          authority: rule.authority,
          fallback: new Fallback({
            onFailure: rule.onUnmet,
            maxRetries: 0,
            onMaxRetries: 'AUTOMATION_DENIED',
          }),
        }),
    ),
  });
}
