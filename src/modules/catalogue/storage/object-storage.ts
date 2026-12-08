import { ApiException } from '../../../platform/http/errors.js';

/**
 * Storage port for product photos (D-016). The application only ever asks for these three
 * operations, so a provider (S3-compatible, R2, Spaces, ...) is one more adapter. Keys are chosen
 * by the server (`<businessId>/products/<productId>/<hash>.<ext>`), never by the client.
 */
export interface StoredObject {
  data: Buffer;
  contentType: string;
}

export interface ObjectStorage {
  put(key: string, data: Buffer, contentType: string): Promise<void>;
  /** undefined when there is no such object */
  get(key: string): Promise<StoredObject | undefined>;
  /** Deleting something that does not exist is not an error. */
  delete(key: string): Promise<void>;
}

export const OBJECT_STORAGE = Symbol('OBJECT_STORAGE');

function unavailable(): ApiException {
  return new ApiException('service_unavailable', 'Photo storage is not set up on this server.');
}

/** Used when no storage is configured: photo endpoints answer 503, nothing else is affected. */
export class DisabledStorage implements ObjectStorage {
  put(): Promise<void> {
    return Promise.reject(unavailable());
  }
  get(): Promise<StoredObject | undefined> {
    return Promise.reject(unavailable());
  }
  delete(): Promise<void> {
    return Promise.reject(unavailable());
  }
}

/** Process-memory adapter for tests. */
export class MemoryStorage implements ObjectStorage {
  readonly objects = new Map<string, StoredObject>();
  put(key: string, data: Buffer, contentType: string): Promise<void> {
    this.objects.set(key, { data: Buffer.from(data), contentType });
    return Promise.resolve();
  }
  get(key: string): Promise<StoredObject | undefined> {
    return Promise.resolve(this.objects.get(key));
  }
  delete(key: string): Promise<void> {
    this.objects.delete(key);
    return Promise.resolve();
  }
}
