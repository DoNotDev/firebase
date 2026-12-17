// packages/providers/firebase/src/enforcement/__tests__/enforcement.test.ts
// Firebase enforcement: the rules files firebase.json names, deployed in one firebase deploy.

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { EnforcementRules, EnforcementSource } from '@donotdev/core/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { firebaseEnforcement } from '../index';

const report = { info: vi.fn(), warn: vi.fn() };

const GUEST = [{ role: 'guest' }] as const;
/** A descriptor as `describeEntity` returns it (the parts the gaps read); the entity object carries it. */
function entityOf(over: {
  audience?: Partial<Record<'create' | 'read' | 'update' | 'delete', readonly Record<string, unknown>[]>>;
  scope?: string | null;
  readWhen?: readonly unknown[];
  fields?: Record<string, Record<string, unknown>>;
}) {
  const field = (extra: Record<string, unknown> = {}) => ({
    value: { kind: 'text' },
    visibleTo: GUEST,
    editRule: { create: { audience: GUEST }, edit: { audience: GUEST } },
    ...extra,
  });
  const descriptor = {
    name: 'Note',
    collection: 'notes',
    access: {
      audience: { create: [{ role: 'user' }], read: GUEST, update: [{ role: 'user' }], delete: [{ role: 'admin' }], ...over.audience },
      owners: [],
      scope: over.scope ?? null,
      checked: [],
      readWhen: over.readWhen ?? [],
    },
    fields: { id: field({ visibleTo: [] }), body: field(), ...Object.fromEntries(Object.entries(over.fields ?? {}).map(([k, v]) => [k, field(v)])) },
  };
  return { name: 'Note', collection: 'notes', descriptor };
}
/** Rules whose `describeEntity` reads the descriptor the test entity carries. */
const rules = { describeEntity: (entity: { descriptor: unknown }) => entity.descriptor } as unknown as EnforcementRules;
const sourceOf = (entities: readonly Record<string, unknown>[]): EnforcementSource => ({
  entities: () =>
    Promise.resolve(entities.map((entity) => ({ entity: entity as { name: string; collection: string }, source: String(entity.name) }))),
  rules: () => Promise.resolve(rules),
});
const gapsOf = (entity: Record<string, unknown>) =>
  firebaseEnforcement.unenforceable({ entity: entity as { name: string; collection: string }, source: 'note' }, rules);
const source = sourceOf([entityOf({})]);

let app: string;
beforeEach(async () => {
  app = await mkdtemp(join(tmpdir(), 'dndev-firebase-enforcement-'));
});
afterEach(async () => {
  await rm(app, { recursive: true });
});

async function firebaseApp(config: unknown, files: Record<string, string>): Promise<void> {
  await writeFile(join(app, 'firebase.json'), JSON.stringify(config));
  for (const [name, content] of Object.entries(files)) await writeFile(join(app, name), content);
}

describe('firebaseEnforcement', () => {
  it('locates the app holding firebase.json from a folder inside it', async () => {
    await firebaseApp({}, {});
    await mkdir(join(app, 'src', 'pages'), { recursive: true });
    expect(firebaseEnforcement.locate({ cwd: join(app, 'src', 'pages') })).toEqual({ appDir: app, outDir: app });
    expect(firebaseEnforcement.locate({ cwd: '/', appDir: app })).toEqual({ appDir: app, outDir: app });
  });

  it('fails without firebase.json', () => {
    expect(() => firebaseEnforcement.locate({ cwd: app })).toThrow(/No Firebase app found/);
  });

  it('builds one artifact per rules file firebase.json names, for an entity without gaps', async () => {
    await firebaseApp(
      { firestore: { rules: 'firestore.rules' }, storage: { rules: 'storage.rules' } },
      { 'firestore.rules': 'rules_version = "2"; // fs', 'storage.rules': 'rules_version = "2"; // st' }
    );
    const artifacts = await firebaseEnforcement.build({ appDir: app, outDir: app, source, report });
    expect(artifacts).toEqual([
      { kind: 'firestore:rules', path: join(app, 'firestore.rules'), content: 'rules_version = "2"; // fs' },
      { kind: 'storage', path: join(app, 'storage.rules'), content: 'rules_version = "2"; // st' },
    ]);
  });

  it('fails on a rules file firebase.json names that does not exist', async () => {
    await firebaseApp({ storage: { rules: 'storage.rules' } }, {});
    await expect(firebaseEnforcement.build({ appDir: app, outDir: app, source, report })).rejects.toThrow(
      /names storage rules file storage.rules, which does not exist/
    );
  });

  it('holds role and owner rules (the CRUD functions enforce them): no gap', () => {
    expect(
      gapsOf(
        entityOf({
          audience: { create: [{ owner: true }], read: [{ owner: true }, { role: 'admin' }], update: [{ role: 'user', owner: true }, { role: 'admin' }] },
          fields: {
            notes: { visibleTo: [{ owner: true }, { role: 'admin' }] },
            internal: { visibleTo: [{ role: 'admin' }], editRule: { create: { audience: [{ role: 'admin' }] }, edit: { locked: 'technical' } } },
          },
        })
      )
    ).toEqual([]);
  });

  it('names a gap per rule Firebase cannot hold, with the rule as the entity declares it', () => {
    const gaps = gapsOf(
      entityOf({
        audience: {
          read: [{ tier: 'pro' }, { role: 'admin' }],
          update: [{ tenantRole: true }, { role: 'admin' }],
        },
        scope: 'siteId',
        readWhen: [{ field: 'endsOn', operator: '>=', value: 'x' }],
        fields: {
          proTip: { visibleTo: [{ tier: 'pro' }, { role: 'admin' }] },
          tiered: { editRule: { create: { audience: [{ tier: 'pro' }] }, edit: { locked: 'program' } } },
          copy: { mirror: { of: 'brandId', field: 'status' } },
          embedding: { value: { kind: 'vector' } },
        },
      })
    );
    expect(gaps.map((gap) => gap.rule)).toEqual([
      'access.read',
      'access.update',
      'scope',
      'access.readWhen',
      'fields.proTip.visibility',
      'fields.tiered.editable',
      'fields.copy.mirror',
      'fields.embedding',
    ]);
    expect(gaps.every((gap) => gap.entity === 'Note' && gap.reason.length > 0)).toBe(true);
  });

  it('refuses the build of an entity with a gap, naming it; builds without entities for an entity without gaps', async () => {
    await firebaseApp({ firestore: { rules: 'firestore.rules' } }, { 'firestore.rules': 'rules_version = "2";' });
    const declared = sourceOf([entityOf({ scope: 'siteId' })]);
    await expect(firebaseEnforcement.build({ appDir: app, outDir: app, source: declared, report })).rejects.toThrow(
      /Note scope: tenant rows \(siteId\)/
    );
    const none: EnforcementSource = { entities: () => Promise.resolve([]), rules: () => Promise.reject(new Error('rules read')) };
    await expect(firebaseEnforcement.build({ appDir: app, outDir: app, source: none, report })).resolves.toHaveLength(1);
  });

  it('deploys the targets of the artifacts in one deploy, none without rules', async () => {
    const deploy = vi.fn(async () => {});
    const artifact = (kind: string) => ({ kind, path: `/a/${kind}`, content: '' });
    await firebaseEnforcement.apply([artifact('storage'), artifact('firestore:rules')], { deploy }, { dryRun: true, report });
    expect(deploy).toHaveBeenCalledExactlyOnceWith(['firestore:rules', 'storage']);
    deploy.mockClear();
    await firebaseEnforcement.apply([], { deploy }, { dryRun: false, report });
    expect(deploy).not.toHaveBeenCalled();
  });
});
