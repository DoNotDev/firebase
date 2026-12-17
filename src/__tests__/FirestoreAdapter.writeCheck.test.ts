// packages/providers/firebase/src/__tests__/FirestoreAdapter.writeCheck.test.ts
// @vitest-environment node

/**
 * @fileoverview FirestoreAdapter runs the shared write check before every write
 * @description `assertCanWrite` (the rule of the CRUD service and the Supabase adapter), with the
 * caller built from the ID token claims, before add / set / update / delete / bulk: a refusal is `permission-denied` and nothing
 * reaches Firestore. The Firestore wrapper and the Firebase SDK are mocked. Entity:
 * `contractNoteEntity` (guests create, users update and delete their rows).
 *
 * @version 0.1.0
 * @since 0.3.16
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { contractNoteEntity } from '@dndev/test-entities';

const fake = vi.hoisted(() => ({
  user: null as { uid: string } | null,
  claims: {} as Record<string, unknown>,
  calls: [] as string[],
}));

vi.mock('../client/sdk', () => ({
  getFirebaseSDK: () => ({
    getCurrentUser: () => fake.user,
    getIdTokenResult: async () => ({ claims: fake.claims }),
  }),
}));

vi.mock('../client/firestore', () => ({
  getFirebaseFirestore: async () => ({}),
  doc: vi.fn(() => ({ id: 'new-id' })),
  collection: vi.fn(() => ({})),
  setDoc: vi.fn(async () => void fake.calls.push('setDoc')),
  updateDoc: vi.fn(async () => void fake.calls.push('updateDoc')),
  deleteDoc: vi.fn(async () => void fake.calls.push('deleteDoc')),
  addDoc: vi.fn(async () => {
    fake.calls.push('addDoc');
    return { id: 'new-id' };
  }),
  writeBatch: vi.fn(() => ({
    set: () => fake.calls.push('batch.set'),
    update: () => fake.calls.push('batch.update'),
    delete: () => fake.calls.push('batch.delete'),
    commit: async () => void fake.calls.push('commit'),
  })),
  prepareForFirestore: (data: unknown) => data,
  transformFirestoreData: (data: unknown) => data,
}));

const { FirestoreAdapter } = await import('../client/FirestoreAdapter');

const COL = contractNoteEntity.collection;
const as = (role: 'guest' | 'user' | 'admin', uid = 'u1') => {
  fake.user = role === 'guest' ? null : { uid };
  fake.claims = role === 'admin' ? { role: 'admin' } : {};
};

beforeEach(() => {
  fake.calls.length = 0;
});

describe('FirestoreAdapter write check (assertCanWrite)', () => {
  it('add: a guest may create with fields guests write; a locked field is refused, nothing sent', async () => {
    as('guest');
    await new FirestoreAdapter().add(COL, { body: 'hi' });
    expect(fake.calls).toEqual(['addDoc']);
    fake.calls.length = 0;
    await expect(new FirestoreAdapter().add(COL, { body: 'hi', adminNote: 'x' })).rejects.toMatchObject({
      code: 'permission-denied',
      details: { field: 'adminNote', rule: expect.stringContaining('admin') },
    });
    expect(fake.calls).toEqual([]);
  });

  it('set: checked with the create rules', async () => {
    as('user');
    await expect(
      new FirestoreAdapter().set(COL, 'r1', { body: 'b', superNote: 'x' }, v.looseObject({}) as never)
    ).rejects.toMatchObject({ code: 'permission-denied' });
    expect(fake.calls).toEqual([]);
  });

  it('update: a create-only field changed is refused; sent unchanged with the stored row it passes', async () => {
    as('user');
    const stored = { id: 'r1', createdById: 'u1', body: 'b', createOnly: 'c' };
    await expect(new FirestoreAdapter().update(COL, 'r1', { createOnly: 'other' }, { stored })).rejects.toMatchObject({
      code: 'permission-denied',
      details: { field: 'createOnly', rule: 'create-only' },
    });
    expect(fake.calls).toEqual([]);
    await new FirestoreAdapter().update(COL, 'r1', { body: 'n', createOnly: 'c' }, { stored });
    expect(fake.calls).toEqual(['updateDoc']);
  });

  it('update: an admin passes the locks', async () => {
    as('admin');
    await new FirestoreAdapter().update(COL, 'r1', { adminNote: 'a' });
    expect(fake.calls).toEqual(['updateDoc']);
  });

  it('delete: below access.delete is refused', async () => {
    as('guest');
    await expect(new FirestoreAdapter().delete(COL, 'r1')).rejects.toMatchObject({ code: 'permission-denied' });
    expect(fake.calls).toEqual([]);
  });

  it('bulk: one refused row fails the whole bulk before the commit', async () => {
    as('user');
    await expect(
      new FirestoreAdapter().bulk(COL, { inserts: [{ body: 'ok' }], updates: [{ id: 'r1', patch: { program: 'p' } }] })
    ).rejects.toMatchObject({ code: 'permission-denied', details: { field: 'program' } });
    expect(fake.calls).toEqual([]);
  });

  it('a collection with no registered entity is not checked', async () => {
    as('guest');
    await new FirestoreAdapter().delete('unregistered_things', 'x');
    expect(fake.calls).toEqual(['deleteDoc']);
  });
});
