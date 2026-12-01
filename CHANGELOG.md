# @donotdev/firebase

## Unreleased

### Patch Changes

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
