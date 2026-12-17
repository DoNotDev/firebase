// packages/providers/firebase/src/client/FirestoreAdapter.ts

/**
 * @fileoverview Firestore Backend Adapter
 * @description Direct Firestore SDK adapter for CRUD operations
 *
 * **Direct client access** — no functions layer. Register via `configureProviders({ crud: new FirestoreAdapter() })`.
 *
 * **Use cases:**
 * - User preferences, settings, client-only data
 * - Simple data that doesn't require server-side security
 * - Prototyping or development without functions
 *
 * **Note:** Adds technical fields (`createdAt`, `updatedAt`, `createdById`, `updatedById`) client-side
 * since there's no server to generate them. For production data with security requirements, use
 * `FunctionsAdapter` via `configureProviders({ crud: new FunctionsAdapter() })`.
 *
 * **Features:**
 * - Direct Firestore access (low latency)
 * - Real-time subscriptions
 * - Offline persistence
 * - Batch operations
 * - Schema validation
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */

import type { Firestore } from 'firebase/firestore';

import {
  assertCanWrite,
  BulkCollisionError,
  describeEntity,
  detectBulkCollisions,
  ERROR_CODES,
  getEntityByCollection,
  getRoleFromClaims,
  guestCaller,
  resolveUserSubscription,
  SUBSCRIPTION_TIERS,
  wrapCrudError,
  validateWithSchema,
  ensureSpreadable,
  getPlatformEnvVar,
} from '@donotdev/core';
import type {
  BulkOperations,
  BulkResult,
  CrudOperationOptions,
  dndevSchema,
  ICrudAdapter,
  QueryOptions,
  PaginatedQueryResult,
  ListSchemaType,
  Caller,
  WriteAccessCheck,
} from '@donotdev/core';

import {
  doc,
  getDoc,
  setDoc,
  updateDoc,
  deleteDoc,
  addDoc,
  collection,
  query,
  where,
  orderBy,
  limit,
  onSnapshot,
  writeBatch,
  runTransaction,
  transformFirestoreData,
  prepareForFirestore,
  type DocumentData,
  type DocumentReference,
  type DocumentSnapshot,
  type QuerySnapshot,
  type QueryDocumentSnapshot,
  type CollectionReference,
  type QueryConstraint,
  type Unsubscribe,
  type FirestoreError,
} from './firestore';
import { getFirebaseFirestore } from './firestore';
import {
  asEntity,
  queryFirestore,
  toOrderDirection,
  toWhereFilterOp,
} from './firestoreQuery';
import { getFirebaseSDK } from './sdk';

/**
 * Subscription callback for document subscriptions
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */
export type SubscriptionCallback<T> = (data: T | null, error?: Error) => void;
/**
 * Subscription callback for collection subscriptions
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */
export type CollectionSubscriptionCallback<T> = (
  data: T[],
  error?: Error
) => void;

/** Descriptor of each registered entity, built once (`describeEntity`). */
const DESCRIPTORS = new WeakMap<object, ReturnType<typeof describeEntity>>();

/**
 * Firestore backend adapter
 * Works with any collection dynamically (collection name passed per operation)
 *
 * Every write runs the shared write check first (`assertCanWrite`, the rule the CRUD
 * functions and the Supabase adapter run): the caller (role and tier from the ID token claims) passes
 * the operation's audience and every field written is one the caller may write. Refused: `permission-denied`,
 * nothing sent. Firestore security rules are not generated: the database itself does not
 * enforce this rule, a direct SDK write bypasses it (server-held data goes through
 * `FunctionsAdapter`).
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */
export class FirestoreAdapter implements ICrudAdapter {
  private firestore: Firestore | undefined;

  private firestoreInitPromise: Promise<boolean> | null = null;

  private async ensureFirestore(): Promise<boolean> {
    if (this.firestore) {
      return true;
    }
    if (this.firestoreInitPromise) return this.firestoreInitPromise;
    this.firestoreInitPromise = getFirebaseFirestore()
      .then((fs) => {
        this.firestore = fs;
        this.firestoreInitPromise = null;
        return true;
      })
      .catch(() => {
        this.firestoreInitPromise = null;
        // W7 fix: warn in dev so developers know Firestore operations are silently skipped
        if (getPlatformEnvVar('NODE_ENV') !== 'production') {
          console.warn(
            '[FirestoreAdapter] Firestore initialization failed — operations will be silently skipped. Check Firebase config.'
          );
        }
        return false;
      });
    return this.firestoreInitPromise;
  }

  private async requireFirestore(
    operation: string,
    collectionName: string
  ): Promise<Firestore> {
    // W7 fix: write operations must throw when Firestore is unavailable rather than
    // silently returning undefined/empty — silent no-ops hide data loss bugs.
    if ((await this.ensureFirestore()) && this.firestore) return this.firestore;
    throw wrapCrudError(
      new Error('Firestore not initialized'),
      'FirestoreAdapter',
      operation,
      collectionName
    );
  }

  private async getCollectionRef(
    collectionName: string
  ): Promise<CollectionReference | null> {
    if (!(await this.ensureFirestore()) || !this.firestore) return null;
    return collection(this.firestore, collectionName);
  }

  async get<T>(
    collectionName: string,
    id: string,
    schema?: dndevSchema<unknown>
  ): Promise<T | null> {
    if (!(await this.ensureFirestore()) || !this.firestore) return null;
    try {
      const docRef = doc(this.firestore, collectionName, id);
      const snapshot = await getDoc(docRef);
      if (!snapshot.exists()) return null;

      let data = snapshot.data();
      if (!data) return null;

      data = transformFirestoreData(data);
      const parsed = schema
        ? validateWithSchema(schema, data, 'FirestoreAdapter.get')
        : data;
      // Include document ID in result
      return asEntity<T>({ ...ensureSpreadable(parsed), id });
    } catch (error) {
      // Distinguish "not found" from real errors
      // Firestore returns null for non-existent docs, but network/auth errors should throw
      if (error instanceof Error && error.message?.includes('not found')) {
        return null;
      }
      throw wrapCrudError(error, 'FirestoreAdapter', 'get', collectionName, id);
    }
  }

  /**
   * The signed-in caller of this adapter's session (`ICrudAdapter.caller`), from the ID token
   * claims: `guestCaller()` signed out; else uid, role (`getRoleFromClaims`) and effective tier
   * (the subscription claim's tier while active, else the lowest). No memberships: Firebase
   * reads no tenants (an entity with a scope is refused at deploy,
   * `firebaseEnforcement.unenforceable`). The write check below and the CRUD service's
   * required-field pre-check (CRUD rule 9) read it. UX only, never sent as authority.
   */
  async caller(): Promise<Caller> {
    const sdk = getFirebaseSDK();
    const user = sdk.getCurrentUser();
    if (!user) return guestCaller();
    const { claims } = await sdk.getIdTokenResult(user);
    const subscription = resolveUserSubscription(user.uid, claims.subscription);
    return {
      uid: user.uid,
      role: getRoleFromClaims(claims),
      tier: subscription.isActive ? subscription.tier : SUBSCRIPTION_TIERS.FREE,
      memberships: [],
    };
  }

  /**
   * The shared write check before a write (see the class doc). An update compares with the
   * stored row the caller passes (`CrudOperationOptions.stored`, the CRUD service's):
   * unchanged values pass, owner fields it carries are checked. No entity registered for
   * `collection`: not checked.
   */
  private async checkWrite(
    collectionName: string,
    checks: ReadonlyArray<Omit<WriteAccessCheck, 'caller'>>
  ): Promise<void> {
    const entity = getEntityByCollection(collectionName);
    if (!entity) return;
    let descriptor = DESCRIPTORS.get(entity);
    if (!descriptor) {
      descriptor = describeEntity(entity);
      DESCRIPTORS.set(entity, descriptor);
    }
    const caller = await this.caller();
    for (const check of checks) assertCanWrite(descriptor, { ...check, caller });
  }

  async set<T>(
    collectionName: string,
    id: string,
    data: T,
    schema: dndevSchema<T>
  ): Promise<Record<string, unknown>> {
    // W7 fix: throw instead of silent no-op when Firestore is unavailable
    const fs = await this.requireFirestore('set', collectionName);
    try {
      const validated = validateWithSchema(
        schema,
        data,
        'FirestoreAdapter.set'
      );
      // A set writes the whole document: checked with the create rules
      await this.checkWrite(collectionName, [
        { op: 'create', values: validated as Record<string, unknown> },
      ]);
      const docRef = doc(fs, collectionName, id);
      // Technical fields client-side, the same policy as add.
      const now = new Date().toISOString();
      const userId = getFirebaseSDK().getCurrentUser()?.uid || 'anonymous';
      // why: set<T>'s `T` is unconstrained (ICrudAdapter), so TS cannot prove it is DocumentData
      const firestoreData = prepareForFirestore({
        ...(validated as Record<string, unknown>),
        createdAt: now,
        createdById: userId,
        updatedAt: now,
        updatedById: userId,
      }) as DocumentData;
      await setDoc(docRef, firestoreData);
      // Nothing is set server-side on this path: the payload is the stored document.
      return { ...transformFirestoreData(firestoreData), id };
    } catch (error) {
      throw wrapCrudError(error, 'FirestoreAdapter', 'set', collectionName, id);
    }
  }

  async update<T>(
    collectionName: string,
    id: string,
    data: Partial<T>,
    options?: CrudOperationOptions
  ): Promise<Record<string, unknown>> {
    // W7 fix: throw instead of silent no-op when Firestore is unavailable
    const fs = await this.requireFirestore('update', collectionName);
    try {
      await this.checkWrite(collectionName, [
        { op: 'update', values: data as Record<string, unknown>, stored: options?.stored },
      ]);
      const docRef = doc(fs, collectionName, id);
      // Technical fields client-side, the same policy as add.
      const firestoreData = prepareForFirestore({
        ...(data as Record<string, unknown>),
        updatedAt: new Date().toISOString(),
        updatedById: getFirebaseSDK().getCurrentUser()?.uid || 'anonymous',
      });
      await updateDoc(docRef, firestoreData);
      // Nothing is set server-side on this path: the patch is what was stored.
      return { ...transformFirestoreData(firestoreData), id };
    } catch (error) {
      throw wrapCrudError(
        error,
        'FirestoreAdapter',
        'update',
        collectionName,
        id
      );
    }
  }

  async delete(collectionName: string, id: string): Promise<void> {
    // W7 fix: throw instead of silent no-op when Firestore is unavailable
    const fs = await this.requireFirestore('delete', collectionName);
    try {
      await this.checkWrite(collectionName, [{ op: 'delete' }]);
      const docRef = doc(fs, collectionName, id);
      await deleteDoc(docRef);
    } catch (error) {
      throw wrapCrudError(
        error,
        'FirestoreAdapter',
        'delete',
        collectionName,
        id
      );
    }
  }

  /**
   * Bulk transactional operation backed by Firestore's native `writeBatch()`.
   *
   * @description
   * Executes all inserts, updates and deletes in a single atomic commit — the
   * batch either lands in full or not at all. Runs entirely client-side; no
   * server function hop. Behavior:
   * - **Empty payload** (`{}`): returns a zeroed {@link BulkResult} without
   *   opening a batch.
   * - **Collision rejection**: if the same id appears in both `updates`+`deletes`
   *   or `inserts`+`updates`, throws {@link BulkCollisionError} before any write.
   * - **Validation**: when `schema` is provided, inserts and update patches are
   *   validated up-front. Any failure throws before the batch is committed.
   * - **Metadata**: inserts receive client-side `createdAt` / `updatedAt` /
   *   `createdById` / `updatedById`; update patches receive `updatedAt` /
   *   `updatedById`. Same policy as {@link FirestoreAdapter.add} and
   *   {@link FirestoreAdapter.update}. For server-signed metadata use
   *   `FunctionsAdapter`.
   * - **Order**: each id list in the returned {@link BulkResult} preserves the
   *   input order of the matching bucket.
   * - **Optimistic locking**: when an update carries `expectedUpdatedAt`, the bulk runs
   *   in one transaction instead of a batch: each such document's stored `updatedAt`
   *   (as `get` returns it) is read first, and an update whose version differs is not
   *   written and fails with `code: 'conflict'` (`i18nKey: 'crud:form.conflict'`); the
   *   rest commits.
   * - **Errors**: any underlying Firestore failure is wrapped via
   *   `wrapCrudError('FirestoreAdapter', 'bulk', collection)`.
   *
   * Per-op audit, rate-limit, optimistic cache and toast policies are the
   * service layer's concern — this adapter only guarantees "atomic commit,
   * returns ids".
   *
   * @param collectionName - Firestore collection name.
   * @param ops - Bulk payload. All three buckets optional.
   * @param schema - Optional entity schema used to validate inserts and update patches.
   * @param _options - Reserved; adapter ignores these today.
   * @returns `{ insertedIds, updatedIds, deletedIds }` in input order per bucket.
   *
   * @throws {BulkCollisionError} Same id in two mutually-exclusive buckets.
   *
   * @example
   * const adapter = new FirestoreAdapter();
   * const result = await adapter.bulk('events', {
   *   inserts: [{ title: 'A' }, { title: 'B' }],
   *   updates: [{ id: 'e1', patch: { title: 'renamed' } }],
   *   deletes: ['e2', 'e3'],
   * });
   * result.insertedIds.length; // 2
   * result.updatedIds;         // ['e1']
   * result.deletedIds;         // ['e2', 'e3']
   *
   * @version 0.1.0
   * @since 0.2.0
   * @author AMBROISE PARK Consulting
   */
  async bulk<T extends Record<string, unknown>>(
    collectionName: string,
    ops: BulkOperations<T>,
    schema?: dndevSchema<T>,
    _options?: CrudOperationOptions
  ): Promise<BulkResult> {
    const inserts = ops.inserts ?? [];
    const updates = ops.updates ?? [];
    const deletes = ops.deletes ?? [];

    // 1. Empty payload — no-op, no wire contact.
    if (inserts.length === 0 && updates.length === 0 && deletes.length === 0) {
      return { insertedIds: [], updatedIds: [], deletedIds: [], failed: [] };
    }

    // 2. Collision rejection — fail loud before any write.
    const collision = detectBulkCollisions({ inserts, updates, deletes });
    if (collision.where !== null) {
      throw new BulkCollisionError(collision.collisions, collision.where);
    }

    // 3. Ensure Firestore initialised — same guard as sibling write methods.
    const fs = await this.requireFirestore('bulk', collectionName);

    try {
      // 4. Up-front validation: inserts against full schema, update patches
      //    against the schema too (mirrors how single-row update trusts the
      //    caller — but validating here keeps bad patches out of the batch).
      const validatedInserts = inserts.map((row) =>
        schema
          ? validateWithSchema(schema, row, 'FirestoreAdapter.bulk')
          : row
      );
      const validatedUpdates = updates.map((u) => ({
        id: u.id,
        patch: schema
          ? validateWithSchema(schema, u.patch, 'FirestoreAdapter.bulk')
          : u.patch,
      }));
      // The shared write check of every row: one refusal fails the whole bulk (one commit)
      await this.checkWrite(collectionName, [
        ...validatedInserts.map((row) => ({ op: 'create' as const, values: row as Record<string, unknown> })),
        ...validatedUpdates.map((u) => ({ op: 'update' as const, values: u.patch as Record<string, unknown> })),
        ...deletes.map(() => ({ op: 'delete' as const })),
      ]);

      // 5. Client-side metadata injection — identical policy to add/update.
      const now = new Date().toISOString();
      const userId = getFirebaseSDK().getCurrentUser()?.uid || 'anonymous';

      const insertsWithMetadata = validatedInserts.map((row) => ({
        ...row,
        createdAt: now,
        updatedAt: now,
        createdById: userId,
        updatedById: userId,
      }));

      const updatesWithMetadata = validatedUpdates.map((u) => ({
        id: u.id,
        patch: {
          ...u.patch,
          updatedAt: now,
          updatedById: userId,
        },
      }));

      // 6. Stage the writes — preserve input order across all three buckets.
      //    `skip`: updates refused for a version conflict (not written).
      const colRef = collection(fs, collectionName);
      const stage = (
        writer: {
          set(ref: DocumentReference, data: DocumentData): void;
          update(ref: DocumentReference, data: DocumentData): void;
          delete(ref: DocumentReference): void;
        },
        skip: ReadonlySet<string>
      ) => {
        const insertedIds: string[] = [];
        for (const payload of insertsWithMetadata) {
          const ref = doc(colRef);
          writer.set(ref, prepareForFirestore(payload));
          insertedIds.push(ref.id);
        }
        const updatedIds: string[] = [];
        for (const u of updatesWithMetadata) {
          if (skip.has(u.id)) continue;
          writer.update(doc(fs, collectionName, u.id), prepareForFirestore(u.patch));
          updatedIds.push(u.id);
        }
        const deletedIds: string[] = [];
        for (const id of deletes) {
          writer.delete(doc(fs, collectionName, id));
          deletedIds.push(id);
        }
        return { insertedIds, updatedIds, deletedIds };
      };

      // 7a. Updates with an expected version (optimistic locking): one transaction
      //     reads each stored `updatedAt` (as `get` returns it) and writes everything
      //     else; an update whose version differs is not written (`conflict`).
      if (updates.some((u) => u.expectedUpdatedAt !== undefined)) {
        return await runTransaction(fs, async (tx) => {
          const conflicts = new Set<string>();
          for (const u of updates) {
            if (u.expectedUpdatedAt === undefined) continue;
            const snap = await tx.get(doc(fs, collectionName, u.id));
            const stored = snap.exists() ? transformFirestoreData(snap.data()).updatedAt : undefined;
            if (stored !== undefined && stored !== u.expectedUpdatedAt) conflicts.add(u.id);
          }
          const ids = stage(
            {
              set: (ref, data) => void tx.set(ref, data),
              update: (ref, data) => void tx.update(ref, data),
              delete: (ref) => void tx.delete(ref),
            },
            conflicts
          );
          return {
            ...ids,
            failed: [...conflicts].map((id) => ({
              op: 'update' as const,
              id,
              error: 'Update refused: the document was changed since it was read',
              code: ERROR_CODES.CONFLICT,
              i18nKey: 'crud:form.conflict',
            })),
          };
        });
      }

      // 7b. Otherwise one batch, committed atomically.
      const batch = writeBatch(fs);
      const ids = stage(
        {
          set: (ref, data) => void batch.set(ref, data),
          update: (ref, data) => void batch.update(ref, data),
          delete: (ref) => void batch.delete(ref),
        },
        new Set()
      );
      await batch.commit();

      // 8. Return ids in input order per bucket.
      // One writeBatch commits all or nothing: no per-row failures
      return { ...ids, failed: [] };
    } catch (error) {
      // Preserve BulkCollisionError identity if it somehow bubbled through here.
      if (error instanceof BulkCollisionError) throw error;
      throw wrapCrudError(error, 'FirestoreAdapter', 'bulk', collectionName);
    }
  }

  async add<T>(
    collectionName: string,
    data: T,
    schema?: dndevSchema<T>
  ): Promise<{ id: string; data: Record<string, unknown> }> {
    // W7 fix: throw instead of silent no-op when Firestore is unavailable
    if (!(await this.ensureFirestore())) {
      throw wrapCrudError(
        new Error('Firestore not initialized'),
        'FirestoreAdapter',
        'add',
        collectionName
      );
    }
    try {
      // Item 50: schema is optional per ICrudAdapter — skip validation when undefined
      const validated = schema
        ? validateWithSchema(schema, data, 'FirestoreAdapter.add')
        : data;
      await this.checkWrite(collectionName, [
        { op: 'create', values: validated as Record<string, unknown> },
      ]);
      const colRef = await this.getCollectionRef(collectionName);
      if (!colRef)
        throw wrapCrudError(
          new Error('Firestore not initialized'),
          'FirestoreAdapter',
          'add',
          collectionName
        );

      // Add technical fields client-side (no server functions to generate them)
      // For production data with security, use FunctionsAdapter
      const now = new Date().toISOString();
      const userId = getFirebaseSDK().getCurrentUser()?.uid || 'anonymous';

      const dataWithMetadata = {
        ...validated,
        createdAt: now,
        updatedAt: now,
        createdById: userId,
        updatedById: userId,
      };

      const firestoreData = prepareForFirestore(dataWithMetadata);
      const docRef = await addDoc(colRef, firestoreData);
      const document: Record<string, unknown> = {
        ...dataWithMetadata,
        id: docRef.id,
      };
      return { id: docRef.id, data: document };
    } catch (error) {
      throw wrapCrudError(error, 'FirestoreAdapter', 'add', collectionName);
    }
  }

  async query<T>(
    collectionName: string,
    options: QueryOptions,
    schema?: dndevSchema<unknown>,
    _schemaType?: ListSchemaType
  ): Promise<PaginatedQueryResult<T>> {
    // Item 53: throw on failure like other methods, instead of silently returning empty
    const fs = await this.requireFirestore('query', collectionName);
    return queryFirestore<T>(fs, collectionName, options, schema, 'FirestoreAdapter');
  }

  subscribe<T>(
    collectionName: string,
    id: string,
    callback: SubscriptionCallback<T>,
    schema?: dndevSchema<unknown>
  ): Unsubscribe {
    // Synchronous check — subscribe is called after other async operations have initialized Firestore
    if (!this.firestore) return () => {};

    const docRef = doc(this.firestore, collectionName, id);
    return onSnapshot(
      docRef,
      (snapshot: DocumentSnapshot) => {
        try {
          if (!snapshot.exists()) {
            callback(null);
            return;
          }
          let data = snapshot.data();
          data = transformFirestoreData(data);
          const validatedData = schema
            ? validateWithSchema(schema, data, 'FirestoreAdapter.subscribe')
            : data;
          // Include document ID in result
          callback(asEntity<T>({ ...ensureSpreadable(validatedData), id }));
        } catch (error) {
          const wrappedError = wrapCrudError(
            error instanceof Error ? error : new Error(String(error)),
            'FirestoreAdapter',
            'subscribe',
            collectionName,
            id
          );
          callback(null, wrappedError);
        }
      },
      (error: FirestoreError) => {
        const wrappedError = wrapCrudError(
          error instanceof Error ? error : new Error(String(error)),
          'FirestoreAdapter',
          'subscribe',
          collectionName,
          id
        );
        callback(null, wrappedError);
      }
    );
  }

  subscribeToCollection<T>(
    collectionName: string,
    options: QueryOptions,
    callback: CollectionSubscriptionCallback<T>,
    schema?: dndevSchema<unknown>
  ): Unsubscribe {
    // Synchronous check — subscribeToCollection is called after other async operations have initialized Firestore
    if (!this.firestore) return () => {};
    const colRef = collection(this.firestore, collectionName);
    if (!colRef) return () => {};

    try {
      const constraints: QueryConstraint[] = [];
      if (options.where) {
        for (const clause of options.where) {
          constraints.push(
            where(clause.field, toWhereFilterOp(clause.operator), clause.value)
          );
        }
      }
      if (options.orderBy) {
        for (const clause of options.orderBy) {
          constraints.push(
            orderBy(clause.field, toOrderDirection(clause.direction))
          );
        }
      }
      if (options.limit) {
        constraints.push(limit(options.limit));
      }

      const q = query(colRef, ...constraints);
      return onSnapshot(
        q,
        (snapshot: QuerySnapshot) => {
          try {
            const results: T[] = [];
            snapshot.forEach((doc: QueryDocumentSnapshot) => {
              let data = doc.data();
              data = transformFirestoreData(data);
              const parsed = schema
                ? validateWithSchema(
                    schema,
                    data,
                    'FirestoreAdapter.subscribeToCollection'
                  )
                : data;
              // Include document ID in result
              results.push(
                asEntity<T>({ ...ensureSpreadable(parsed), id: doc.id })
              );
            });
            callback(results);
          } catch (error) {
            const wrappedError = wrapCrudError(
              error instanceof Error ? error : new Error(String(error)),
              'FirestoreAdapter',
              'subscribeToCollection',
              collectionName
            );
            callback([], wrappedError);
          }
        },
        (error: FirestoreError) => {
          const wrappedError = wrapCrudError(
            error instanceof Error ? error : new Error(String(error)),
            'FirestoreAdapter',
            'subscribeToCollection',
            collectionName
          );
          callback([], wrappedError);
        }
      );
    } catch (error) {
      const wrappedError = wrapCrudError(
        error instanceof Error ? error : new Error(String(error)),
        'FirestoreAdapter',
        'subscribeToCollection',
        collectionName
      );
      callback([], wrappedError);
      return () => {};
    }
  }
}
