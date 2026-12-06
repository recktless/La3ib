/**
 * Cloudflare D1 Storage Backend Adapter (Option A — $0 Free-Tier Server-Brokered Storage)
 *
 * Runtime-agnostic storage persistence layer backing `/api/storage/*`:
 * - Uses strictly parameterized SQL (`prepare(...).bind(...)`) against Cloudflare D1 (`STORAGE_D1`).
 * - Splits binary objects into <= 900KB chunks so files up to 5MB stay well within D1's 2MB BLOB
 *   limit and Cloudflare Workers Free Tier's 50-query invocation limit (5MB = 6 chunks).
 * - Provides an explicit in-memory adapter for Vitest tests and local non-production dev servers.
 * - Zero GCP IAM, zero service-account credentials, zero paid storage buckets.
 */

import type { UploadAssetCategory } from './storageSecurity';

export const D1_STORAGE_CHUNK_BYTES = 900 * 1024; // 900 KiB per BLOB row (well under D1's 2MB row cap)

export type StorageObjectPrefix = 'users' | 'venues' | 'bookings' | 'supportAttachments';

export interface StorageObjectMeta {
  path: string;
  prefix: StorageObjectPrefix;
  category: UploadAssetCategory;
  ownerId: string;
  contentType: string;
  fileName: string;
  sizeBytes: number;
  chunkCount: number;
  isPrivate: boolean;
  uploadedBy: string;
  createdAt: string;
}

export interface StorageObjectWriteRecord {
  path: string;
  prefix: StorageObjectPrefix;
  category: UploadAssetCategory;
  ownerId: string;
  contentType: string;
  fileName: string;
  sizeBytes: number;
  isPrivate: boolean;
  uploadedBy: string;
  createdAt: string;
}

export interface OwnerStorageUsage {
  totalBytes: number;
  objectCount: number;
}

export interface StorageBackendAdapter {
  readonly kind: 'cloudflare_d1' | 'memory';
  getUsageByOwner(ownerId: string): Promise<OwnerStorageUsage>;
  getTotalDatabaseBytes(): Promise<number>;
  putObject(record: StorageObjectWriteRecord, bytes: Uint8Array): Promise<void>;
  getObject(path: string): Promise<{ meta: StorageObjectMeta; bytes: Uint8Array } | null>;
  deleteObject(path: string): Promise<boolean>;
  deleteObjectsByOwner(
    ownerId: string,
    options?: { excludePrefixes?: StorageObjectPrefix[] }
  ): Promise<{ deletedCount: number; deletedPaths: string[] }>;
  listOwnerCategoryPaths(
    ownerId: string,
    category: UploadAssetCategory,
    excludePath?: string
  ): Promise<string[]>;
}

/**
 * Minimal structural subset of Cloudflare Workers `D1Database` so this module works
 * seamlessly in Cloudflare Pages Functions, Node.js Express, and Vitest without
 * requiring `@cloudflare/workers-types` at runtime.
 */
export interface D1ResultMetaLike {
  changes?: number;
}

export interface D1ExecResultLike<T = Record<string, unknown>> {
  results?: T[];
  success?: boolean;
  meta?: D1ResultMetaLike;
}

export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1ExecResultLike<T>>;
  run(): Promise<D1ExecResultLike>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
  batch<T = Record<string, unknown>>(statements: D1PreparedStatementLike[]): Promise<D1ExecResultLike<T>[]>;
}

export function splitBytesIntoChunks(
  bytes: Uint8Array,
  chunkSize = D1_STORAGE_CHUNK_BYTES
): Uint8Array[] {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength <= 0) {
    throw new Error('Cannot chunk empty binary payload.');
  }
  const safeChunkSize = Math.max(1024, Math.floor(chunkSize));
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < bytes.byteLength; offset += safeChunkSize) {
    const end = Math.min(offset + safeChunkSize, bytes.byteLength);
    // Copy slice to a tight Uint8Array so D1 bind receives an exact-length buffer
    chunks.push(bytes.slice(offset, end));
  }
  return chunks;
}

/**
 * Normalizes BLOB values returned by Cloudflare D1 across runtime versions
 * (Uint8Array, ArrayBuffer, ArrayBufferView, or number[]).
 */
export function normalizeD1Blob(raw: unknown): Uint8Array {
  if (raw instanceof Uint8Array) {
    return raw;
  }
  if (raw instanceof ArrayBuffer) {
    return new Uint8Array(raw);
  }
  if (ArrayBuffer.isView(raw)) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  if (Array.isArray(raw)) {
    return Uint8Array.from(raw as number[]);
  }
  throw new Error('Unexpected BLOB representation returned by D1.');
}

export function concatenateByteChunks(chunks: Uint8Array[], expectedBytes?: number): Uint8Array {
  let total = 0;
  for (const chunk of chunks) {
    total += chunk.byteLength;
  }
  if (expectedBytes !== undefined && total !== expectedBytes) {
    throw new Error(`Corrupted storage object: expected ${expectedBytes} bytes, found ${total}.`);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

interface RawStorageObjectRow {
  path: string;
  prefix: StorageObjectPrefix;
  category: UploadAssetCategory;
  owner_id: string;
  content_type: string;
  file_name: string;
  size_bytes: number;
  chunk_count: number;
  is_private: number;
  uploaded_by: string;
  created_at: string;
}

interface RawStorageChunkRow {
  chunk_index: number;
  data: unknown;
}

export function createCloudflareD1StorageAdapter(
  db: D1DatabaseLike,
  chunkSize = D1_STORAGE_CHUNK_BYTES
): StorageBackendAdapter {
  return {
    kind: 'cloudflare_d1',

    async getUsageByOwner(ownerId: string): Promise<OwnerStorageUsage> {
      const row = await db
        .prepare(
          'SELECT COALESCE(SUM(size_bytes), 0) AS total_bytes, COUNT(*) AS object_count FROM storage_objects WHERE owner_id = ?'
        )
        .bind(ownerId)
        .first<{ total_bytes?: number; object_count?: number }>();

      return {
        totalBytes: Number(row?.total_bytes || 0),
        objectCount: Number(row?.object_count || 0)
      };
    },

    async getTotalDatabaseBytes(): Promise<number> {
      const row = await db
        .prepare('SELECT COALESCE(SUM(size_bytes), 0) AS total_bytes FROM storage_objects')
        .first<{ total_bytes?: number }>();

      return Number(row?.total_bytes || 0);
    },

    async putObject(record: StorageObjectWriteRecord, bytes: Uint8Array): Promise<void> {
      const chunks = splitBytesIntoChunks(bytes, chunkSize);
      const statements: D1PreparedStatementLike[] = [
        db
          .prepare(
            `INSERT INTO storage_objects (
              path, prefix, category, owner_id, content_type, file_name,
              size_bytes, chunk_count, is_private, uploaded_by, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .bind(
            record.path,
            record.prefix,
            record.category,
            record.ownerId,
            record.contentType,
            record.fileName,
            record.sizeBytes,
            chunks.length,
            record.isPrivate ? 1 : 0,
            record.uploadedBy,
            record.createdAt
          )
      ];

      for (let i = 0; i < chunks.length; i++) {
        statements.push(
          db
            .prepare('INSERT INTO storage_chunks (path, chunk_index, data) VALUES (?, ?, ?)')
            .bind(record.path, i, chunks[i])
        );
      }

      await db.batch(statements);
    },

    async getObject(path: string): Promise<{ meta: StorageObjectMeta; bytes: Uint8Array } | null> {
      const metaRow = await db
        .prepare(
          `SELECT path, prefix, category, owner_id, content_type, file_name,
                  size_bytes, chunk_count, is_private, uploaded_by, created_at
           FROM storage_objects
           WHERE path = ?`
        )
        .bind(path)
        .first<RawStorageObjectRow>();

      if (!metaRow) return null;

      const chunksRes = await db
        .prepare('SELECT chunk_index, data FROM storage_chunks WHERE path = ? ORDER BY chunk_index ASC')
        .bind(path)
        .all<RawStorageChunkRow>();

      const rows = chunksRes?.results || [];
      if (rows.length !== Number(metaRow.chunk_count)) {
        throw new Error('Incomplete storage chunks retrieved from D1.');
      }

      const byteChunks = rows.map((r) => normalizeD1Blob(r.data));
      const bytes = concatenateByteChunks(byteChunks, Number(metaRow.size_bytes));

      return {
        meta: {
          path: String(metaRow.path),
          prefix: metaRow.prefix,
          category: metaRow.category,
          ownerId: String(metaRow.owner_id),
          contentType: String(metaRow.content_type),
          fileName: String(metaRow.file_name),
          sizeBytes: Number(metaRow.size_bytes),
          chunkCount: Number(metaRow.chunk_count),
          isPrivate: Number(metaRow.is_private) === 1,
          uploadedBy: String(metaRow.uploaded_by),
          createdAt: String(metaRow.created_at)
        },
        bytes
      };
    },

    async deleteObject(path: string): Promise<boolean> {
      const results = await db.batch([
        db.prepare('DELETE FROM storage_chunks WHERE path = ?').bind(path),
        db.prepare('DELETE FROM storage_objects WHERE path = ?').bind(path)
      ]);
      const metaChanges = Number(results?.[1]?.meta?.changes || 0);
      return metaChanges > 0;
    },

    async deleteObjectsByOwner(
      ownerId: string,
      options: { excludePrefixes?: StorageObjectPrefix[] } = {}
    ): Promise<{ deletedCount: number; deletedPaths: string[] }> {
      if (!ownerId) {
        return { deletedCount: 0, deletedPaths: [] };
      }
      const excluded = new Set<StorageObjectPrefix>(options.excludePrefixes || []);
      const res = await db
        .prepare('SELECT path, prefix FROM storage_objects WHERE owner_id = ?')
        .bind(ownerId)
        .all<{ path: string; prefix: StorageObjectPrefix }>();

      const rows = (res?.results || []).filter(
        (r) => typeof r?.path === 'string' && !excluded.has(r.prefix)
      );
      if (rows.length === 0) {
        return { deletedCount: 0, deletedPaths: [] };
      }

      const deletedPaths: string[] = [];
      // Batch in small chunks (10 paths = 20 statements) to stay well within D1 free-tier batch limits
      const BATCH_PATHS = 10;
      for (let i = 0; i < rows.length; i += BATCH_PATHS) {
        const slice = rows.slice(i, i + BATCH_PATHS);
        const statements: D1PreparedStatementLike[] = [];
        for (const row of slice) {
          statements.push(db.prepare('DELETE FROM storage_chunks WHERE path = ?').bind(row.path));
          statements.push(db.prepare('DELETE FROM storage_objects WHERE path = ?').bind(row.path));
          deletedPaths.push(String(row.path));
        }
        await db.batch(statements);
      }

      return { deletedCount: deletedPaths.length, deletedPaths };
    },

    async listOwnerCategoryPaths(
      ownerId: string,
      category: UploadAssetCategory,
      excludePath?: string
    ): Promise<string[]> {
      const stmt = excludePath
        ? db
            .prepare(
              'SELECT path FROM storage_objects WHERE owner_id = ? AND category = ? AND path != ? ORDER BY created_at DESC'
            )
            .bind(ownerId, category, excludePath)
        : db
            .prepare(
              'SELECT path FROM storage_objects WHERE owner_id = ? AND category = ? ORDER BY created_at DESC'
            )
            .bind(ownerId, category);

      const res = await stmt.all<{ path: string }>();
      return (res?.results || []).map((r) => String(r.path));
    }
  };
}

/**
 * Deterministic in-memory storage adapter for Vitest tests and non-production local Express development.
 * NEVER used in production when `STORAGE_D1` is unconfigured (production fails closed with 503).
 */
export function createInMemoryStorageAdapter(): StorageBackendAdapter & {
  clear(): void;
  size(): number;
} {
  const store = new Map<string, { meta: StorageObjectMeta; bytes: Uint8Array }>();

  return {
    kind: 'memory',

    clear() {
      store.clear();
    },

    size() {
      return store.size;
    },

    async getUsageByOwner(ownerId: string): Promise<OwnerStorageUsage> {
      let totalBytes = 0;
      let objectCount = 0;
      for (const entry of store.values()) {
        if (entry.meta.ownerId === ownerId) {
          totalBytes += entry.meta.sizeBytes;
          objectCount += 1;
        }
      }
      return { totalBytes, objectCount };
    },

    async getTotalDatabaseBytes(): Promise<number> {
      let total = 0;
      for (const entry of store.values()) {
        total += entry.meta.sizeBytes;
      }
      return total;
    },

    async putObject(record: StorageObjectWriteRecord, bytes: Uint8Array): Promise<void> {
      const chunks = splitBytesIntoChunks(bytes);
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      store.set(record.path, {
        meta: {
          ...record,
          chunkCount: chunks.length
        },
        bytes: copy
      });
    },

    async getObject(path: string): Promise<{ meta: StorageObjectMeta; bytes: Uint8Array } | null> {
      const found = store.get(path);
      if (!found) return null;
      return {
        meta: { ...found.meta },
        bytes: new Uint8Array(found.bytes)
      };
    },

    async deleteObject(path: string): Promise<boolean> {
      return store.delete(path);
    },

    async deleteObjectsByOwner(
      ownerId: string,
      options: { excludePrefixes?: StorageObjectPrefix[] } = {}
    ): Promise<{ deletedCount: number; deletedPaths: string[] }> {
      if (!ownerId) {
        return { deletedCount: 0, deletedPaths: [] };
      }
      const excluded = new Set<StorageObjectPrefix>(options.excludePrefixes || []);
      const deletedPaths: string[] = [];
      for (const [key, entry] of Array.from(store.entries())) {
        if (entry.meta.ownerId === ownerId && !excluded.has(entry.meta.prefix)) {
          store.delete(key);
          deletedPaths.push(key);
        }
      }
      return { deletedCount: deletedPaths.length, deletedPaths };
    },

    async listOwnerCategoryPaths(
      ownerId: string,
      category: UploadAssetCategory,
      excludePath?: string
    ): Promise<string[]> {
      const matched: StorageObjectMeta[] = [];
      for (const entry of store.values()) {
        if (
          entry.meta.ownerId === ownerId &&
          entry.meta.category === category &&
          (!excludePath || entry.meta.path !== excludePath)
        ) {
          matched.push(entry.meta);
        }
      }
      matched.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      return matched.map((m) => m.path);
    }
  };
}
