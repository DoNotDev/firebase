// packages/providers/firebase/src/client/storageAdapter.ts

/**
 * @fileoverview Firebase Storage Adapter
 * @description IStorageAdapter implementation using Firebase Storage.
 * Wraps the existing Firebase storage utilities behind the provider-agnostic interface.
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import type {
  IStorageAdapter,
  PrivateUploadResult,
  UploadOptions,
  UploadResult,
} from '@donotdev/core';
import { wrapStorageError } from '@donotdev/core';

import {
  uploadFileResumable,
  deleteFileByUrl,
  deleteFileByPath,
  getFileUrl,
} from './storage';

// =============================================================================
// Firebase Storage Adapter
// =============================================================================

/** Why private files are rejected: Firebase download URLs are permanent bearer URLs */
const PRIVATE_FILES_UNSUPPORTED =
  'Private files are not supported: Firebase Storage download URLs are permanent (anyone with the URL can read the file) and signed URLs need the Admin SDK. Remove fieldSpecific.private or use a storage adapter with private buckets (e.g. SupabaseStorageAdapter).';

/**
 * Rejects a named bucket: Firebase Storage keeps every upload in the project's default
 * bucket (`fieldSpecific.bucket` names a Supabase bucket).
 */
function assertDefaultBucket(bucket: string | undefined, operation: string, path: string): void {
  if (bucket === undefined) return;
  throw wrapStorageError(
    new Error(
      `Firebase Storage uses the project's default bucket: remove fieldSpecific.bucket ('${bucket}') from the field`
    ),
    'FirebaseStorageAdapter',
    operation,
    path
  );
}

/**
 * Firebase Storage adapter implementing IStorageAdapter.
 *
 * Private files (`uploadPrivate`, `deletePrivate`, `getSignedUrl`) are rejected with an
 * error: Firebase Storage has no client-side short-lived signed URL.
 *
 * @example
 * ```typescript
 * import { FirebaseStorageAdapter } from '@donotdev/firebase';
 * import { configureProviders } from '@donotdev/core';
 *
 * configureProviders({
 *   crud: new FirestoreAdapter(),
 *   storage: new FirebaseStorageAdapter(),
 * });
 * ```
 *
 * @version 0.2.0
 * @since 0.5.0
 */
export class FirebaseStorageAdapter implements IStorageAdapter {
  async upload(
    file: File | Blob,
    options?: UploadOptions
  ): Promise<UploadResult> {
    assertDefaultBucket(options?.bucket, 'upload', options?.storagePath ?? 'uploads');
    try {
      const basePath = options?.storagePath ?? 'uploads';
      const { promise } = uploadFileResumable(file, {
        basePath,
        filename: options?.filename,
        onProgress: options?.onProgress
          ? (progress) => options.onProgress!(progress.progress)
          : undefined,
      });

      const result = await promise;
      if (!result.url || !result.path) {
        throw wrapStorageError(
          new Error('Upload returned no URL or path'),
          'FirebaseStorageAdapter',
          'upload',
          basePath
        );
      }
      return {
        url: result.url,
        path: result.path,
      };
    } catch (error) {
      throw wrapStorageError(
        error,
        'FirebaseStorageAdapter',
        'upload',
        options?.storagePath || 'uploads'
      );
    }
  }

  async delete(
    urlOrPath: string,
    options?: { signal?: AbortSignal; bucket?: string }
  ): Promise<void> {
    assertDefaultBucket(options?.bucket, 'delete', urlOrPath);
    try {
      // Detect if it's a URL or a path
      if (urlOrPath.startsWith('http')) {
        await deleteFileByUrl(urlOrPath);
      } else {
        await deleteFileByPath(urlOrPath);
      }
    } catch (error) {
      throw wrapStorageError(
        error,
        'FirebaseStorageAdapter',
        'delete',
        urlOrPath
      );
    }
  }

  async getUrl(path: string, options?: { bucket?: string }): Promise<string> {
    assertDefaultBucket(options?.bucket, 'getUrl', path);
    try {
      return await getFileUrl(path);
    } catch (error) {
      throw wrapStorageError(error, 'FirebaseStorageAdapter', 'getUrl', path);
    }
  }

  async uploadPrivate(
    _file: File | Blob,
    options?: UploadOptions
  ): Promise<PrivateUploadResult> {
    throw wrapStorageError(
      new Error(PRIVATE_FILES_UNSUPPORTED),
      'FirebaseStorageAdapter',
      'uploadPrivate',
      options?.storagePath || ''
    );
  }

  async deletePrivate(path: string): Promise<void> {
    throw wrapStorageError(
      new Error(PRIVATE_FILES_UNSUPPORTED),
      'FirebaseStorageAdapter',
      'deletePrivate',
      path
    );
  }

  async getSignedUrl(path: string): Promise<string> {
    throw wrapStorageError(
      new Error(PRIVATE_FILES_UNSUPPORTED),
      'FirebaseStorageAdapter',
      'getSignedUrl',
      path
    );
  }
}
