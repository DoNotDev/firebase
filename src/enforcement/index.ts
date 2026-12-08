// packages/providers/firebase/src/enforcement/index.ts

/**
 * @fileoverview Firebase enforcement (`@donotdev/firebase/enforcement`)
 * @description The Firebase side of the framework's `EnforcementProvider` contract
 * (`packages/core/types/src/providers/enforcement.ts`): what Firestore and Storage enforce is
 * the app's rules files, the ones its `firebase.json` names (`firestore.rules`,
 * `storage.rules`), deployed with `firebase deploy --only firestore:rules,storage`.
 *
 * Today the rules files are written by hand: `build` reads them, it does not derive them from
 * the entities (it never loads the app's `@donotdev/core`, so every app deploys whatever its
 * core). It reads the entity objects for one check: read conditions and mirror fields are
 * refused (fail loud) until rules are generated from entities (audit item S4). Generating Firestore / Storage rules from the entity
 * descriptor and the upload storage rule (`describeEntity`, `uploadStorageOf`, as the Supabase
 * enforcement does for Postgres) belongs here, in `build`.
 *
 * Build entry, framework tooling only (`dn deploy`): never re-exported by the browser root
 * (`@donotdev/firebase`) or the server entry (`@donotdev/firebase/server`). It imports
 * nothing at runtime but Node built-ins: the CLI bundle inlines it, so the CLI deploys the
 * rules of an app on any `@donotdev/firebase` version.
 *
 * @version 0.1.0
 * @since 0.3.9
 * @author AMBROISE PARK Consulting
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import type {
  EnforcementArtifact,
  EnforcementBuildInput,
  EnforcementEntity,
  EnforcementProvider,
} from '@donotdev/core/server';

/** Deploy targets of the rules, in `firebase deploy --only` order. */
export type FirebaseRulesTarget = 'firestore:rules' | 'storage';

/**
 * Transport to the Firebase project for {@link firebaseEnforcement}'s apply, handed over by
 * the caller (`dn deploy`: the Firebase CLI, the service account, the dry run).
 *
 * @version 0.1.0
 * @since 0.3.9
 */
export interface FirebaseEnforcementTarget {
  /**
   * Deploy these targets of the app (`firebase deploy --only <targets>`, one command); a
   * rehearsal logs the command instead.
   *
   * @param targets - Targets, at least one
   * @throws When the deploy fails
   */
  deploy(targets: readonly FirebaseRulesTarget[]): Promise<void>;
}

/** `firebase.json` of an app, as far as rules go. */
interface FirebaseJson {
  firestore?: { rules?: unknown };
  storage?: { rules?: unknown };
}

/** Nearest folder at or above `start` that holds `firebase.json`, else undefined. */
function firebaseAppOf(start: string): string | undefined {
  let dir = resolve(start);
  for (;;) {
    if (existsSync(join(dir, 'firebase.json'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/** Rules file a `firebase.json` section names (a single database / bucket), else undefined. */
function rulesFile(section: { rules?: unknown } | undefined): string | undefined {
  const rules = section?.rules;
  return typeof rules === 'string' && rules !== '' ? rules : undefined;
}

/**
 * Refuses read conditions (`access.readWhen`) and mirror fields: Firestore rules are not
 * generated from the entities yet (audit item S4), so nothing would enforce them on a direct
 * read, and no trigger keeps a mirror in step. Reads the entity objects only (no core import).
 *
 * @param entities - The app's entities
 * @throws Naming every entity and what it declares, and S4
 */
function refuseReadRules(entities: readonly EnforcementEntity[]): void {
  const found = entities.flatMap(({ entity }) => {
    const raw = entity as unknown as {
      name: string;
      access?: { readWhen?: readonly unknown[] };
      fields?: Record<string, { mirror?: unknown }>;
    };
    const declared = [
      ...((raw.access?.readWhen?.length ?? 0) > 0 ? ['access.readWhen'] : []),
      ...Object.entries(raw.fields ?? {})
        .filter(([, field]) => field.mirror !== undefined)
        .map(([name]) => `mirror field ${name}`),
    ];
    return declared.length > 0 ? [`${raw.name}: ${declared.join(', ')}`] : [];
  });
  if (found.length > 0) {
    throw new Error(
      `Firebase cannot enforce read conditions or mirror fields yet: Firestore rules are not generated from entities (audit item S4). ` +
        `Remove them or use Supabase. ${found.join('; ')}.`
    );
  }
}

/**
 * Firebase enforcement provider.
 *
 * - `locate`: the app folder (`appDir`, else the nearest folder at or above `outDir` / `cwd`
 *   with a `firebase.json`; throws when there is none); its rules files live there.
 * - `build`: refuses entities that declare read conditions (`access.readWhen`) or mirror
 *   fields (S4: no generated rules to enforce them); then one artifact per rules file the app's `firebase.json` names: kind
 *   `firestore:rules` (`firestore.rules`), kind `storage` (`storage.rules`), content the file.
 *   A named file that does not exist fails the build.
 * - `apply`: deploys the artifacts' targets in one `firebase deploy` (`target.deploy`).
 *
 * @version 0.1.0
 * @since 0.3.9
 */
export const firebaseEnforcement: EnforcementProvider<FirebaseEnforcementTarget> = {
  backend: 'firebase',

  locate({ cwd, appDir, outDir }) {
    const app = appDir ?? firebaseAppOf(outDir ?? cwd);
    if (!app) {
      throw new Error(
        `No Firebase app found from ${outDir ?? cwd} (no firebase.json in it or above). Run from the app folder.`
      );
    }
    return { appDir: app, outDir: outDir ?? app };
  },

  async build({ appDir, outDir, source }: EnforcementBuildInput): Promise<EnforcementArtifact[]> {
    refuseReadRules(await source.entities());
    const app = appDir ?? outDir;
    const configPath = join(app, 'firebase.json');
    const config = JSON.parse(readFileSync(configPath, 'utf8')) as FirebaseJson;
    const files: [FirebaseRulesTarget, string | undefined][] = [
      ['firestore:rules', rulesFile(config.firestore)],
      ['storage', rulesFile(config.storage)],
    ];
    return files.flatMap(([kind, file]) => {
      if (!file) return [];
      const path = resolve(app, file);
      if (!existsSync(path)) {
        throw new Error(`${configPath} names ${kind} rules file ${file}, which does not exist.`);
      }
      return [{ kind, path, content: readFileSync(path, 'utf8') }];
    });
  },

  async apply(artifacts, target) {
    const targets = (['firestore:rules', 'storage'] as const).filter((kind) =>
      artifacts.some((artifact) => artifact.kind === kind)
    );
    if (targets.length === 0) return;
    await target.deploy(targets);
  },
};
