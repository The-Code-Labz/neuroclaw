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

  it('a title-only patch embeds the READ-BACK row, not the patch alone', async () => {
    // RETARGETED 2026-11-19. The original assertion was `doesNotMatch(/new
    // title/)`, which encoded the OLD embed rule (`summary ?? title`, i.e.
    // summary alone). memoryEmbedSource now embeds title+summary — the same
    // string rerankMemoryPool hands the cross-encoder — so the title appearing
    // is the CORRECT outcome, not a regression.
    //
    // The hazard the original test existed for is unchanged and still pinned:
    // trusting `patch` alone would embed ONLY the new title and DROP the
    // summary, leaving the vector representing a fragment of the row. So the
    // load-bearing assertion is that the summary survives a title-only patch.
    const row = await store.indexMemory({ type: 'insight', title: 'old title', summary: 'the real content' });
    await store.updateMemory(row.id, { title: 'new title' });
    const jobs = embedJobsFor(row.id);
    assert.equal(jobs.length, 2);
    // THE INVARIANT: the row was read back, so its summary is still embedded.
    assert.match(jobs[0].payload, /the real content/,
      'a title-only patch must not drop the summary from the embed source');
    // And the patched title is picked up, so the vector matches the live row.
    assert.match(jobs[0].payload, /new title/,
      'the updated title belongs in the embed source (rerank parity)');
    // Negative half: the stale title must be gone.
    assert.doesNotMatch(jobs[0].payload, /old title/,
      'must embed the patched title, not the superseded one');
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
