-- ============================================================================
-- La3ib (لاعب) — Cloudflare D1 Storage Schema (Option A: $0 Free-Tier Broker)
--
-- Apply locally or remotely with Wrangler:
--   npx wrangler d1 execute la3ib-storage --remote --file=./db/d1-storage-schema.sql
--
-- Security & Architecture Notes:
-- - All reads, writes, and deletes are brokered exclusively by /api/storage/*
--   after Firebase ID token + named Firestore DB authorization checks.
-- - Private booking confirmations (`bookings/*`) and support attachments
--   (`supportAttachments/*`) are stored with `is_private = 1` and are NEVER
--   exposed via `/api/storage/public/*`.
-- - Files up to 5MB are split into <= 900KB chunks to stay safely below
--   Cloudflare D1's 2MB per-row BLOB limit and 50-query Worker limit.
-- ============================================================================

CREATE TABLE IF NOT EXISTS storage_objects (
  path TEXT PRIMARY KEY,
  prefix TEXT NOT NULL CHECK (prefix IN ('users', 'venues', 'bookings', 'supportAttachments')),
  category TEXT NOT NULL CHECK (category IN ('avatar', 'banner', 'venue', 'booking', 'support')),
  owner_id TEXT NOT NULL,
  content_type TEXT NOT NULL,
  file_name TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
  chunk_count INTEGER NOT NULL CHECK (chunk_count >= 1),
  is_private INTEGER NOT NULL CHECK (is_private IN (0, 1)),
  uploaded_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_storage_objects_owner_cat
  ON storage_objects (owner_id, category, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_storage_objects_prefix_owner
  ON storage_objects (prefix, owner_id);

CREATE TABLE IF NOT EXISTS storage_chunks (
  path TEXT NOT NULL,
  chunk_index INTEGER NOT NULL CHECK (chunk_index >= 0),
  data BLOB NOT NULL,
  PRIMARY KEY (path, chunk_index),
  FOREIGN KEY (path) REFERENCES storage_objects(path) ON DELETE CASCADE
);
