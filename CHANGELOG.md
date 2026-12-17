# @donotdev/firebase

## 0.5.0

### Breaking Changes

- **Rules Firebase cannot enforce refuse the entity** (owner decision 2026-12-07 C2; core `EnforcementCapabilities`): `firebaseEnforcement.unenforceable(entity, rules)` lists them and `build` (`dn deploy`, `dn generate`) throws naming each: a `tier` or `tenantRole` rule in `access`, a field's `visibility` or `editable`; a tenant `scope`; `access.readWhen` and `mirror` fields (audit item S4: Firestore rules are not generated from entities); `vector` fields. Role and owner rules stay (the CRUD functions enforce them). Migration: use role / owner audiences, or Supabase.

- **`FirestoreAdapter`'s write check takes the `Caller`** (uid, role and active subscription tier from the ID token claims, no memberships): `assertCanWrite(descriptor, { op, caller, values, stored })`.

### Minor Changes

- **`FirestoreAdapter.caller()` is public** (`ICrudAdapter.caller` of `@donotdev/core`; decision `2026-12-15-owner-rows-required` D1): the signed-in caller from the ID token claims, the one its write check reads, now also read by the CRUD service to demand a required field only from a caller who supplies it (CRUD rule 9) before a direct Firestore write. UX only, never sent as authority; the hand-written Firestore rules still do not check required fields.

## 0.2.0 – 0.4.2

Shipped across 0.2.0 to 0.4.2; not split by release at the time.

### Breaking Changes

- **`uploadProcessedImage` / `uploadProcessedImages` removed** (owner 2026-12-07), with `ProcessedUploadResult` and the client `imageProcessing` module (`processImage`, `processImageWithThumbnail`, `DEFAULT_DIMENSIONS`, `validateImageFile`, `createImagePreview`, never exported from the package root) and the `browser-image-compression` dependency. They encoded with `canvas.toBlob('image/webp')`, which on Safari returns PNG bytes, stored as `.webp`; nothing in the framework called them. Migration: use crud's image fields (`image` / `images`, processed by crud's `processImage` and uploaded through the configured `FirebaseStorageAdapter`), which encode real WebP on every browser.

### Minor Changes

- **Optimistic locking** (owner decision 2026-12-04 K5, `docs/decisions/2026-12-04-crud-known-risks.html`): `FirestoreAdapter.bulk()` runs in one transaction (`runTransaction`) when an update carries `expectedUpdatedAt`: each such document's stored `updatedAt` (as `get` returns it) is read, an update whose version differs is not written and fails with `code: 'conflict'`, `i18nKey: 'crud:form.conflict'`; the rest commits. Without versions: one `writeBatch`, as before.

- **New build entry `@donotdev/firebase/enforcement`** (`firebaseEnforcement`, the `EnforcementProvider` contract of `@donotdev/types`): the rules files the app's `firebase.json` names (`firestore.rules`, `storage.rules`), deployed by `dn deploy` in one `firebase deploy --only firestore:rules,storage` (as before). A rules file `firebase.json` names that does not exist now fails the deploy naming it. Rules are not generated from the entities yet; that generation belongs in this entry. Framework tooling only, inlined by the CLI bundle (apps on older versions deploy their rules unchanged); never re-exported by the root or `/server`.

### Patch Changes

- `FirestoreAdapter` runs the shared write check (`assertCanWrite`, as `SupabaseCrudAdapter` and the CRUD functions) before `add`, `set`, `update`, `delete` and `bulk`: a write the caller's role (ID token claims) may not make, or a field it may not write (`editable`), is refused with `permission-denied` (`details.field`, `details.rule`), nothing sent; a refused `bulk` row fails the whole batch. `update` takes `CrudOperationOptions.stored` (the CRUD service passes its row): unchanged values pass, owner fields are checked. Firestore security rules are still not generated: the database does not enforce this rule (CRUD.md, "Write access: what is enforced where") (review 2026-12-07 M5).

- `FirebaseStorageAdapter`: an upload, delete or `getUrl` naming a bucket (`fieldSpecific.bucket`, a Supabase bucket) throws: Firebase Storage keeps every upload in the project's default bucket. Its storage.rules are not generated (no Firebase rules generator exists).

- Auth toasts are translated (owner decision 2026-11-28 D7, `docs/decisions/2026-11-28-toast-upgrade.html`): `FirebaseAuth`, `FirebaseAccountLinking` and `FirebaseSmartRecovery` read `auth:toast.*` (13 languages, `@donotdev/core` `locales/lazy/auth_*.json`) instead of hard-coded English. The retry toasts share the id `firebase-retry`, so successive attempts update one toast instead of stacking.

- `FirebaseAuth.listUsers()`: every auth account (admin apps) through the app's `listAuthUsers` callable (`listAuthUsers()` from `@donotdev/functions/firebase`); the Functions SDK loads only on that call.

- Declares `stripe` as an optional peer dependency (`verifyAndHandleStripeWebhook` imports it lazily). It was undeclared and resolved only through monorepo hoisting, so a bundler outside the monorepo could fail on the import. Apps with Stripe billing install `stripe`; the scaffolded functions templates already do.

- `FirestorePublicReader.query` returns documents as stored whatever schema it is given: the framework's record readers now pass the entity's read schema (field names, which Firestore documents already use), and validating against it would strip fields and fail the sitemap on a document the schema rejects.

## 0.1.43

### Patch Changes

- a4c57d7: bugfixes and performance upgrades
- Updated dependencies [98d641c]
- Updated dependencies [a4c57d7]
- Updated dependencies [2b8210a]
  - @donotdev/core@0.1.43
  - @donotdev/components@0.1.44
