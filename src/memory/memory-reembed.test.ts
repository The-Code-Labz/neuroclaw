/**
 * store.updateMemory() must re-embed when the CONTENT changes.
 *
 * Run with:  npx tsx --test src/memory/memory-reembed.test.ts
 *
 * The defect (2026-10-12): indexMemory() enqueues an `embedding_generate` job;
 * updateMemory() never did. So any in-place content rewrite left the vector
 * pointing at the SUPERSEDED text — vector recall matched the row by words it
 * no longer contained. Two live consumers rewrite content in place:
 * broker/memoryDecorrupt.ts (title+summary) and the compactor's session_summary
 * upsert. Salience/importance-only updates — the dream-cycle hot path, by far
 * the most frequent caller — must NOT pay for a re-embed.
 */
import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

process.env.DB_PATH = join(mkdtempSync(join(tmpdir(), 'nclaw-reembed-')), 'test.db');

type Store = typeof import('./memory-store-sqlite')['sqliteStore'];
let store: Store;
let getDb: typeof import('../db')['getDb'];

before(async () => {
  store = (await import('./memory-store-sqlite')).sqliteStore;
  getDb = (await import('../db')).getDb;
});

/** Embedding jobs enqueued for a given row, newest first. */
function embedJobsFor(id: string): Array<{ payload: string }> {
  return getDb()
    .prepare(`SELECT payload FROM job_queue WHERE type = 'embedding_generate' AND payload LIKE ? ORDER BY rowid DESC`)
    .all(`%${id}%`) as Array<{ payload: string }>;
}

describe('updateMemory re-embedding', () => {
  it('enqueues on insert (baseline — proves the probe sees real jobs)', async () => {
    const row = await store.indexMemory({ type: 'insight', title: 'original title', summary: 'original summary' });
    const jobs = embedJobsFor(row.id);
    assert.equal(jobs.length, 1, 'indexMemory should enqueue exactly one embedding job');
    assert.match(jobs[0].payload, /original summary/);
  });

  it('re-enqueues with the NEW text when summary changes', async () => {
    const row = await store.indexMemory({ type: 'insight', title: 't', summary: 'first version' });
    await store.updateMemory(row.id, { summary: 'second version supersedes the first' });
    const jobs = embedJobsFor(row.id);
    assert.equal(jobs.length, 2, 'content change must enqueue a second embedding job');
    assert.match(jobs[0].payload, /second version supersedes the first/);
  });

  it('a title-only patch still embeds the row SUMMARY, not the new title', async () => {
    // Embed source is `summary ?? title`. Trusting the patch alone would embed
    // the title and silently change what the vector represents.
    const row = await store.indexMemory({ type: 'insight', title: 'old title', summary: 'the real content' });
    await store.updateMemory(row.id, { title: 'new title' });
    const jobs = embedJobsFor(row.id);
    assert.equal(jobs.length, 2);
    assert.match(jobs[0].payload, /the real content/);
    assert.doesNotMatch(jobs[0].payload, /new title/, 'must not embed the title over an existing summary');
  });

  it('does NOT re-embed on a salience-only update (dream-cycle hot path)', async () => {
    const row = await store.indexMemory({ type: 'procedural', title: 'p', summary: 's' });
    await store.updateMemory(row.id, { salience: 0.9 });
    await store.updateMemory(row.id, { importance: 0.8 });
    await store.updateMemory(row.id, { type: 'insight' });
    assert.equal(embedJobsFor(row.id).length, 1, 'only the insert job should exist');
  });

  it('does nothing at all on an empty patch', async () => {
    const row = await store.indexMemory({ type: 'insight', title: 'x', summary: 'y' });
    await store.updateMemory(row.id, {});
    assert.equal(embedJobsFor(row.id).length, 1);
  });

  it('a summary cleared to empty enqueues nothing new (no empty vector)', async () => {
    const row = await store.indexMemory({ type: 'insight', title: '', summary: 'had content' });
    await store.updateMemory(row.id, { summary: '' });
    assert.equal(embedJobsFor(row.id).length, 1, 'blank embed source must be skipped, not sent');
  });
});
