// packages/providers/firebase/src/enforcement/index.ts

/**
 * @fileoverview Firebase enforcement (`@donotdev/firebase/enforcement`)
 * @description The Firebase side of the framework's `EnforcementProvider` contract
 * (`packages/core/types/src/providers/enforcement.ts`): what Firestore and Storage enforce is
 * the app's rules files, the ones its `firebase.json` names (`firestore.rules`,
 * `storage.rules`), deployed with `firebase deploy --only firestore:rules,storage`.
 *
 * Today the rules files are written by hand: `build` reads them, it does not derive them from
 * the entities. It reads the entities and the app's rules (`describeEntity`) for one check:
 * an entity with a rule Firestore cannot enforce for every caller is refused (`unenforceable`,
 * fail loud) until rules are generated from entities (audit item S4). Generating Firestore / Storage rules from the entity
 * descriptor and the upload storage rule (`describeEntity`, `uploadStorageOf`, as the Supabase
 * enforcement does for Postgres) belongs here, in `build`.
 *
 * Build entry, framework tooling only (`dn deploy`): never re-exported by the browser root
 * (`@donotdev/firebase`) or the server entry (`@donotdev/firebase/server`). It imports
 * nothing at runtime but Node built-ins (core is type-only): the CLI bundle inlines it, so the
 * CLI deploys the rules of an app on any `@donotdev/firebase` version.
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
  EnforcedFieldDescriptor,
  EnforcementRules,
  EntityEnforcementGap,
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

/** Operations an entity's `access` audiences cover. */
const OPERATIONS = ['create', 'read', 'update', 'delete'] as const;

/**
 * Whether an audience names a rule Firebase does not read: a subscription `tier` or a
 * `tenantRole` (the rules and the CRUD functions read the caller's role, uid and the row's
 * owner fields only).
 */
function readsTierOrTenant(audience: EnforcedFieldDescriptor['visibleTo']): boolean {
  return audience.some((rule) => rule.tier !== undefined || rule.tenantRole !== undefined);
}

/** Why a tier or tenant rule cannot hold on Firebase, and what the app can change. */
const TIER_OR_TENANT =
  'a `tier` or `tenantRole` rule: Firebase (Firestore rules, CRUD functions) reads the caller\'s role and the row\'s owners only. Use a role or owner audience, or Supabase.';

/**
 * The rules of an entity Firebase does not enforce for every caller. On Firebase the rules
 * the framework enforces server side are the CRUD functions' (`FunctionsAdapter`: role and
 * owner audiences, role and owner field visibility, field edit rules); the Firestore and
 * Storage rules files are written by hand (not generated from the entities, audit item S4).
 * What neither can hold is refused, never deployed half enforced:
 * - a `tier` or `tenantRole` rule in `access`, a field's `visibility` or `editable`;
 * - a tenant scope (`scope`);
 * - read conditions (`access.readWhen`) and mirror fields (no generated rule, no trigger);
 * - `vector` fields (no index or search generated).
 *
 * Not refused, held by the CRUD functions only: required fields. Firestore has no `required`
 * check like the generated Supabase CHECK, so the Firebase create / update functions and the
 * bulk refuse a row about to be stored without a required field outside draft and deleted
 * (`assertStoredRow` of `@donotdev/functions`, on `storedRequiredIssues` of `@donotdev/core`). A direct browser write
 * (`FirestoreAdapter`) is checked in the browser for the signed-in caller (`caller()`, CRUD
 * rule 9: demanded from a caller who supplies it); the hand-written Firestore rules do not
 * check required fields, so a row a caller who does not supply one creates is stored without it.
 * A required field no caller supplies (`editable: false`, `technical`) is refused on a non-draft
 * create unless a custom server function fills it before the write: Firestore has no trigger to.
 *
 * @param entity - One entity of the app
 * @param rules - The app's rules (`describeEntity`)
 * @returns One gap per rule, `[]` when none
 */
function gapsOf({ entity }: EnforcementEntity, rules: EnforcementRules): EntityEnforcementGap[] {
  const descriptor = rules.describeEntity(entity);
  const gaps: EntityEnforcementGap[] = [];
  const gap = (rule: string, reason: string): number => gaps.push({ entity: descriptor.name, rule, reason });
  const { access, fields } = descriptor;
  for (const op of OPERATIONS) {
    if (readsTierOrTenant(access.audience[op])) gap(`access.${op}`, TIER_OR_TENANT);
  }
  if (access.scope !== null) {
    gap('scope', `tenant rows (${access.scope}): Firebase reads no tenant memberships. Remove the scope, or use Supabase.`);
  }
  if (access.readWhen.length > 0) {
    gap('access.readWhen', 'read conditions: Firestore rules are not generated from entities (audit item S4). Remove them, or use Supabase.');
  }
  for (const [name, field] of Object.entries(fields)) {
    if (readsTierOrTenant(field.visibleTo)) gap(`fields.${name}.visibility`, TIER_OR_TENANT);
    const edits = [field.editRule.create, field.editRule.edit];
    if (edits.some((rule) => 'audience' in rule && rule.derived !== true && readsTierOrTenant(rule.audience))) {
      gap(`fields.${name}.editable`, TIER_OR_TENANT);
    }
    if (field.mirror) gap(`fields.${name}.mirror`, 'a mirror field: no trigger keeps it in step with its source on Firebase. Read the source field instead, or use Supabase.');
    if (field.value.kind === 'vector') gap(`fields.${name}`, 'a vector field: Firebase has no vector index or search generated from entities. Remove it, or use Supabase.');
  }
  return gaps;
}

/**
 * Firebase enforcement provider.
 *
 * - `locate`: the app folder (`appDir`, else the nearest folder at or above `outDir` / `cwd`
 *   with a `firebase.json`; throws when there is none); its rules files live there.
 * - `unenforceable`: the rules of an entity Firebase does not enforce for every caller (see `gapsOf`).
 * - `build`: refuses an entity with such a rule (the same gaps); then one artifact per rules file the app's `firebase.json` names: kind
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

  unenforceable: gapsOf,

  async build({ appDir, outDir, source }: EnforcementBuildInput): Promise<EnforcementArtifact[]> {
    const entities = await source.entities();
    if (entities.length > 0) {
      const rules = await source.rules();
      const gaps = entities.flatMap((entity) => gapsOf(entity, rules).map((g) => `${g.entity} ${g.rule}: ${g.reason}`));
      if (gaps.length > 0) {
        throw new Error(`Firebase cannot enforce these rules (nothing built):\n- ${gaps.join('\n- ')}`);
      }
    }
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
