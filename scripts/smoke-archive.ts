#!/usr/bin/env tsx
// End-to-end smoke test for NeuroArchive (MinIO) — spec §8 acceptance criteria.
// Requires broker-injected MINIO_* env vars. Safe to run repeatedly; cleans up.

import 'dotenv/config';
import crypto from 'crypto';
import fs from 'fs';
import {
  archiveEnabled,
  uploadArchiveItem,
  listArchive,
  searchArchive,
  getArchiveItem,
  fetchArchiveBytes,
  deleteArchiveItem,
} from '../src/system/archive-store';

// Map broker-injected SHARED_MINIO_* names to the env names archive-store reads.
function mapBrokerEnv(): void {
  process.env.MINIO_ENDPOINT    = process.env.SHARED_MINIO_ENDPOINT    || process.env.MINIO_ENDPOINT;
  process.env.MINIO_ACCESS_KEY  = process.env.SHARED_MINIO_ACCESS_KEY  || process.env.MINIO_ACCESS_KEY;
  process.env.MINIO_SECRET_KEY  = process.env.SHARED_MINIO_SECRET_KEY  || process.env.MINIO_SECRET_KEY;
  process.env.MINIO_BUCKET_NAME = process.env.SHARED_MINIO_BUCKET_NAME || process.env.MINIO_BUCKET_NAME;
}

async function main() {
  mapBrokerEnv();
  console.log('NeuroArchive smoke test starting...');
  console.log('archiveEnabled:', archiveEnabled());
  if (!archiveEnabled()) {
    console.error('FAIL: archive storage not configured (MINIO_* env missing)');
    process.exit(1);
  }

  const testTag = `smoke-${crypto.randomUUID().slice(0, 8)}`;
  const payload = Buffer.from(`NeuroArchive smoke test payload at ${new Date().toISOString()}`, 'utf8');

  // 1. Register
  const item = await uploadArchiveItem(payload, {
    category: 'document',
    title: 'Smoke test archive item',
    description: 'Created by scripts/smoke-archive.ts',
    tags: ['smoke', testTag, 'archive'],
    mimeType: 'text/plain',
    sourceTool: 'smoke-test',
    author: 'jarvis',
  });
  console.log('registered:', { id: item.id, category: item.category, size: item.size, checksum: item.checksum_sha256 });

  // 2. List
  const listed = await listArchive({ tag: testTag });
  if (listed.length !== 1 || listed[0].id !== item.id) {
    console.error('FAIL: list_archive did not return exactly the registered item');
    process.exit(1);
  }
  console.log('list by tag: OK');

  // 3. Search
  const found = await searchArchive(testTag);
  if (!found.some(i => i.id === item.id)) {
    console.error('FAIL: search_archive did not find the item by tag');
    process.exit(1);
  }
  console.log('search by tag: OK');

  // 4. Get item metadata + presigned URL
  const fetched = await getArchiveItem(item.id);
  if (!fetched || !fetched.url) {
    console.error('FAIL: get_archive_item missing or no presigned URL');
    process.exit(1);
  }
  console.log('get item + presigned URL: OK');

  // 5. Fetch bytes locally
  const local = await fetchArchiveBytes(item.id);
  const localBuf = fs.readFileSync(local.path);
  if (localBuf.length !== payload.length) {
    console.error('FAIL: fetched bytes size mismatch', localBuf.length, '!=', payload.length);
    process.exit(1);
  }
  const localHash = crypto.createHash('sha256').update(localBuf).digest('hex');
  if (localHash !== item.checksum_sha256) {
    console.error('FAIL: fetched bytes checksum mismatch');
    process.exit(1);
  }
  console.log('fetch bytes + checksum: OK', local.path);

  // 6. Soft delete
  const soft = await deleteArchiveItem(item.id, false);
  if (!soft.ok) {
    console.error('FAIL: soft delete failed', soft.error);
    process.exit(1);
  }
  const afterSoft = await listArchive({ tag: testTag });
  if (afterSoft.length !== 0) {
    console.error('FAIL: soft-deleted item still appears in default list');
    process.exit(1);
  }
  console.log('soft delete: OK');

  // 7. Permanent delete (cleanup)
  const hard = await deleteArchiveItem(item.id, true);
  if (!hard.ok) {
    console.error('FAIL: permanent delete failed', hard.error);
    process.exit(1);
  }
  console.log('permanent delete: OK');

  console.log('\nAll NeuroArchive smoke tests passed.');
}

main().catch(err => {
  console.error('UNCAUGHT ERROR:', err);
  process.exit(1);
});
