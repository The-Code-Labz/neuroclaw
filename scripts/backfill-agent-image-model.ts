/**
 * One-time, idempotent backfill for agent_images.model.
 *
 * The `model` column (spec: gallery-model-capture-display) was added after
 * many rows already existed with model = NULL ("never captured"). This script
 * fills what can be HONESTLY determined and never guesses a specific model
 * for a multi-model tool:
 *
 *   - single-model tools (voidai_image, generate_image, generate_image_venice,
 *     gemini_web_generate_image, grok_web_generate_image) → their known default
 *   - abacus_image → correlated against the model_spend ledger
 *     (provider='abacus_image') by session_id + nearest timestamp within a
 *     tolerance window; confident match → that model_id, else 'unknown'
 *   - upload → left null ('—' in the UI)
 *   - anything else / no confident match → 'unknown' (never a guessed model)
 *
 * Only rows where model IS NULL are touched — safe to re-run. A snapshot
 * table (agent_images_model_backfill_snapshot_<epoch>) is created before any
 * write so the run is reversible.
 *
 * Usage:
 *   npx tsx scripts/backfill-agent-image-model.ts --dry-run   # log only, no writes
 *   npx tsx scripts/backfill-agent-image-model.ts             # write + snapshot first
 */
import 'dotenv/config';
import { getDb } from '../src/db';

const DRY = process.argv.includes('--dry-run');

// Tools with exactly one possible model historically — safe to assume.
const SINGLE_MODEL_DEFAULTS: Record<string, string> = {
  voidai_image:              'gemini-3.1-flash-image',
  generate_image:            'grok-imagine-image',
  generate_image_venice:     'flux-2-pro',
  gemini_web_generate_image: 'nano-banana',
  grok_web_generate_image:   'aurora',
};

// Correlation tolerance between an agent_images row and a model_spend row for
// the same session — Abacus rows are logged just before deliverAndArchive, so
// a real match should be within a few seconds. 5 minutes is generous headroom
// for slow uploads without starting to catch unrelated calls.
const CORRELATE_WINDOW_MS = 5 * 60 * 1000;

interface AgentImageRow {
  id: string;
  source_tool: string;
  session_id: string | null;
  created_at: number; // epoch ms
}

interface SpendRow {
  model_id: string;
  session_id: string | null;
  created_at: string; // ISO text
}

function isoToEpochMs(iso: string): number {
  const t = Date.parse(iso.endsWith('Z') ? iso : `${iso}Z`);
  return Number.isFinite(t) ? t : NaN;
}

async function main(): Promise<void> {
  const db = getDb();

  const rows = db.prepare(`
    SELECT id, source_tool, session_id, created_at
    FROM agent_images
    WHERE model IS NULL
  `).all() as AgentImageRow[];

  console.log(`agent_images rows with model IS NULL: ${rows.length}`);
  if (rows.length === 0) { console.log('Nothing to backfill.'); return; }

  // Pre-load all abacus_image spend rows once (cheap: bounded ledger size) and
  // group by session_id for fast in-memory nearest-timestamp lookup.
  const abacusSpend = db.prepare(`
    SELECT model_id, session_id, created_at
    FROM model_spend
    WHERE provider = 'abacus_image'
  `).all() as SpendRow[];
  const bySession = new Map<string, SpendRow[]>();
  for (const r of abacusSpend) {
    if (!r.session_id) continue;
    const list = bySession.get(r.session_id) ?? [];
    list.push(r);
    bySession.set(r.session_id, list);
  }

  function correlateAbacus(row: AgentImageRow): string {
    if (!row.session_id) return 'unknown';
    const candidates = bySession.get(row.session_id);
    if (!candidates || candidates.length === 0) return 'unknown';
    let best: { model_id: string; delta: number } | null = null;
    for (const c of candidates) {
      const t = isoToEpochMs(c.created_at);
      if (!Number.isFinite(t)) continue;
      const delta = Math.abs(t - row.created_at);
      if (delta <= CORRELATE_WINDOW_MS && (!best || delta < best.delta)) {
        best = { model_id: c.model_id, delta };
      }
    }
    return best ? best.model_id : 'unknown';
  }

  let filled = 0, unknown = 0, skipped = 0;
  const updates: Array<{ id: string; model: string }> = [];

  for (const row of rows) {
    if (row.source_tool === 'upload') { skipped++; continue; } // stays null → '—'

    const single = SINGLE_MODEL_DEFAULTS[row.source_tool];
    if (single) { updates.push({ id: row.id, model: single }); filled++; continue; }

    if (row.source_tool === 'abacus_image') {
      const model = correlateAbacus(row);
      updates.push({ id: row.id, model });
      if (model === 'unknown') unknown++; else filled++;
      continue;
    }

    // Anything else (kie_image, fal_image, openart_image, voidai_gpt_image,
    // voidai_gemini_pro_image, venice_image_edit, mcp:* wrappers, etc.) —
    // multi-model tools whose per-call model wasn't captured historically.
    // Honest answer is 'unknown', never a guess.
    updates.push({ id: row.id, model: 'unknown' });
    unknown++;
  }

  console.log(`plan: filled=${filled} unknown=${unknown} skipped(upload)=${skipped}`);

  if (DRY) {
    console.log('[dry-run] no writes performed.');
    return;
  }

  // Snapshot before writing — reversible via this table.
  const snapshotName = `agent_images_model_backfill_snapshot_${Date.now()}`;
  db.exec(`CREATE TABLE "${snapshotName}" AS SELECT * FROM agent_images`);
  console.log(`snapshot: ${snapshotName}`);

  const update = db.prepare(`UPDATE agent_images SET model = ? WHERE id = ? AND model IS NULL`);
  const tx = db.transaction((items: Array<{ id: string; model: string }>) => {
    for (const it of items) update.run(it.model, it.id);
  });
  tx(updates);

  console.log(`Done. filled=${filled} unknown=${unknown} skipped(upload)=${skipped} snapshot=${snapshotName}`);
}

main().catch(e => { console.error(e); process.exit(1); });
