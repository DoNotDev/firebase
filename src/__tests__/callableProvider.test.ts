// packages/providers/firebase/src/__tests__/callableProvider.test.ts

/**
 * @fileoverview FirebaseCallableProvider idempotency key
 * @description The key travels as the body field (httpsCallable sends no custom headers);
 * non-object data with a key throws instead of dropping it. No network: mocks only.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const callableFn = vi.fn();

vi.mock('../client/functions', () => ({
  getFirebaseFunctions: vi.fn().mockResolvedValue({}),
  httpsCallable: vi.fn(() => callableFn),
}));

import { FirebaseCallableProvider } from '../client/callableProvider';

describe('FirebaseCallableProvider idempotency key', () => {
  let provider: FirebaseCallableProvider;

  beforeEach(() => {
    callableFn.mockReset().mockResolvedValue({ data: { ok: true } });
    provider = new FirebaseCallableProvider('europe-west1');
  });

  it('merges options.idempotencyKey into the data as the body field', async () => {
    await provider.call('create_x', { payload: { a: 1 } }, { idempotencyKey: 'k-1' });
    expect(callableFn).toHaveBeenCalledWith({
      payload: { a: 1 },
      idempotencyKey: 'k-1',
    });
  });

  it('without a key sends the data as given', async () => {
    await provider.call('create_x', { payload: 1 });
    expect(callableFn).toHaveBeenCalledWith({ payload: 1 });
  });

  it.each([[null], [['a']], ['text']])(
    'with a key throws on non-object data (%j) rather than drop the key',
    async (data) => {
      await expect(
        provider.call('create_x', data, { idempotencyKey: 'k-1' })
      ).rejects.toThrow('idempotency key');
      expect(callableFn).not.toHaveBeenCalled();
    }
  );
});
