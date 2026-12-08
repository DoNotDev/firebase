// packages/providers/firebase/src/enforcement/__tests__/enforcement.test.ts
// Firebase enforcement: the rules files firebase.json names, deployed in one firebase deploy.

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { EnforcementSource } from '@donotdev/core/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { firebaseEnforcement } from '../index';

const report = { info: vi.fn(), warn: vi.fn() };
/** The entities are read for the read rules check only; the rules never: a source that fails when asked. */
const sourceOf = (entities: readonly Record<string, unknown>[]): EnforcementSource => ({
  entities: () =>
    Promise.resolve(
      entities.map((entity) => ({ entity: entity as { name: string; collection: string }, source: String(entity.name) }))
    ),
  rules: () => Promise.reject(new Error('rules read')),
});
const source = sourceOf([{ name: 'Note', collection: 'notes', access: {}, fields: { body: { type: 'text' } } }]);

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

  it('builds one artifact per rules file firebase.json names, without reading the rules', async () => {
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

  it('refuses read conditions and mirror fields (S4), naming each entity', async () => {
    await firebaseApp({ firestore: { rules: 'firestore.rules' } }, { 'firestore.rules': 'rules_version = "2";' });
    const declared = sourceOf([
      { name: 'Notice', collection: 'notices', access: { readWhen: [{ field: 'endsOn', operator: '>=', value: 'x' }] }, fields: {} },
      { name: 'Product', collection: 'products', access: {}, fields: { brandStatus: { mirror: { of: 'brandId', field: 'status' } } } },
    ]);
    await expect(firebaseEnforcement.build({ appDir: app, outDir: app, source: declared, report })).rejects.toThrow(
      /audit item S4.*Notice: access\.readWhen; Product: mirror field brandStatus\./
    );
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
