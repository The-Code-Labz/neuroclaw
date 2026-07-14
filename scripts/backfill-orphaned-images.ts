/**
 * One-time backfill: move images orphaned inside the pa-*-outputs Docker volumes
 * into the Supabase `agent-images` gallery bucket + agent_images index, then prune
 * them from the volume. Idempotent via a script-local sha256 ledger.
 *
 * Usage:
 *   npx tsx scripts/backfill-orphaned-images.ts --dry-run   # list only, no writes
 *   npx tsx scripts/backfill-orphaned-images.ts             # upload + record + prune
 *   npx tsx scripts/backfill-orphaned-images.ts --no-prune  # upload + record, keep files
 */
import 'dotenv/config';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { recordAgentImage } from '../src/db';

const DRY = process.argv.includes('--dry-run');
const NO_PRUNE = process.argv.includes('--no-prune');
const LEDGER = path.resolve(__dirname, '.backfill-images-state.json');

const VOLUMES: Array<{ vol: string; tool: string }> = [
  { vol: 'pa-grok-web-outputs',          tool: 'grok_web' },
  { vol: 'pa-grok-image-agent-outputs',  tool: 'grok_image' },
  { vol: 'pa-gemini-web-outputs',        tool: 'gemini_web' },
  { vol: 'pa-chatgpt-image-agent-outputs', tool: 'chatgpt' },
];

const IMG_EXT = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif']);
function mimeFor(ext: string): string {
  const e = ext.toLowerCase();
  return e === 'jpg' || e === 'jpeg' ? 'image/jpeg' : e === 'webp' ? 'image/webp' : e === 'gif' ? 'image/gif' : 'image/png';
}

function loadLedger(): Record<string, true> {
  try { return JSON.parse(fs.readFileSync(LEDGER, 'utf8')); } catch { return {}; }
}
function saveLedger(l: Record<string, true>): void {
  fs.writeFileSync(LEDGER, JSON.stringify(l, null, 2));
}

// List image files inside a named volume (relative paths under /data), via a throwaway container.
function listVolumeFiles(vol: string): string[] {
  let out = '';
  try {
    out = execFileSync('docker', ['run', '--rm', '-v', `${vol}:/data`, 'alpine',
      'sh', '-c', 'cd /data && find . -type f 2>/dev/null'], { encoding: 'utf8' });
  } catch (err) {
    console.warn(`  (volume ${vol} unreadable or missing: ${(err as Error).message.slice(0, 120)})`);
    return [];
  }
  return out.split('\n').map(s => s.replace(/^\.\//, '').trim()).filter(Boolean)
    .filter(rel => IMG_EXT.has(path.extname(rel).slice(1).toLowerCase()));
}

// Read one file out of a volume as a Buffer (base64 over the container stdout to stay binary-safe).
function readVolumeFile(vol: string, rel: string): Buffer {
  const b64 = execFileSync('docker', ['run', '--rm', '-v', `${vol}:/data`, 'alpine',
    'sh', '-c', 'base64 -- "$1"', 'sh', `/data/${rel}`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return Buffer.from(b64.replace(/\s+/g, ''), 'base64');
}

function pruneVolumeFile(vol: string, rel: string): void {
  execFileSync('docker', ['run', '--rm', '-v', `${vol}:/data`, 'alpine', 'rm', '-f', `/data/${rel}`]);
}

async function uploadToBucket(buf: Buffer, mime: string, ext: string): Promise<string | null> {
  const url = (process.env.SUPABASE_URL ?? '').trim();
  const key = (process.env.SUPABASE_SERVICE_KEY ?? '').trim();
  if (!url || !key) { console.error('  SUPABASE_URL / SUPABASE_SERVICE_KEY not set — cannot upload'); return null; }
  const storagePath = `backfill/${Date.now()}-${randomUUID()}.${ext}`;
  const r = await fetch(`${url}/storage/v1/object/agent-images/${storagePath}`, {
    method: 'POST',
    headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': mime, 'x-upsert': 'true' },
    body: new Uint8Array(buf),
  });
  if (!r.ok) { console.error(`  upload failed ${r.status}: ${(await r.text().catch(() => '')).slice(0, 160)}`); return null; }
  return storagePath;
}

async function main(): Promise<void> {
  const ledger = loadLedger();
  let uploaded = 0, skipped = 0, failed = 0;

  for (const { vol, tool } of VOLUMES) {
    const files = listVolumeFiles(vol);
    console.log(`\n${vol} (${tool}): ${files.length} image file(s)`);
    for (const rel of files) {
      let buf: Buffer;
      try { buf = readVolumeFile(vol, rel); } catch (err) { console.warn(`  read fail ${rel}: ${(err as Error).message.slice(0, 100)}`); failed++; continue; }
      if (buf.length === 0) { failed++; continue; }
      const sha = createHash('sha256').update(buf).digest('hex');

      // Already archived under this sha (earlier file this run, or a prior run):
      // prune the redundant copy so duplicate-content files don't linger.
      if (ledger[sha]) {
        if (!DRY && !NO_PRUNE) { try { pruneVolumeFile(vol, rel); } catch (err) { console.warn(`  prune fail ${rel}: ${(err as Error).message.slice(0, 100)}`); } }
        skipped++;
        continue;
      }

      const ext = (path.extname(rel).slice(1) || 'png').toLowerCase();
      if (DRY) { console.log(`  [dry-run] would upload ${rel} (${buf.length} bytes, sha ${sha.slice(0, 12)})`); continue; }

      try {
        const storagePath = await uploadToBucket(buf, mimeFor(ext), ext === 'jpg' ? 'jpeg' : ext);
        if (!storagePath) { failed++; continue; }
        recordAgentImage({
          id: randomUUID(), bucket: 'agent-images', storage_path: storagePath,
          prompt: '', alt: '', caption: null,
          source_tool: `backfill:${tool}`, agent_id: null, agent_name: 'backfill',
          session_id: null, run_id: null, mime: mimeFor(ext), bytes: buf.length,
        });
        ledger[sha] = true; saveLedger(ledger);
        if (!NO_PRUNE) { try { pruneVolumeFile(vol, rel); } catch (err) { console.warn(`  prune fail ${rel}: ${(err as Error).message.slice(0, 100)}`); } }
        uploaded++;
        console.log(`  ✓ ${rel} → ${storagePath}`);
      } catch (err) {
        console.warn(`  upload/record fail ${rel}: ${(err as Error).message.slice(0, 120)}`);
        failed++;
        continue;
      }
    }
  }
  console.log(`\nDone. uploaded=${uploaded} skipped=${skipped} failed=${failed}`);
}

main().catch(e => { console.error(e); process.exit(1); });
