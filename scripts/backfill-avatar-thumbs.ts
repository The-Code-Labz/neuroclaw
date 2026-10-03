/* backfill-avatar-thumbs.ts — pre-generate thumbnails for existing avatars.
 *
 * Run:  npx tsx scripts/backfill-avatar-thumbs.ts [--all]
 *
 * Thumbnails are generated on demand by the server, so this script is an
 * optimisation, not a requirement — it just means the first person to open the
 * dashboard after a deploy does not pay ~81 image decodes (~300ms each) in a
 * burst.
 *
 * By default only avatars CURRENTLY REFERENCED by an agent row are processed.
 * uploads/avatars holds 124 files but only 81 are referenced — the rest are
 * superseded uploads. Pass --all to include those too.
 *
 * Purely additive: writes only into uploads/avatars/thumb/<size>/ and never
 * reads, moves or deletes an original.
 */

import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { ensureThumb, THUMB_SIZES, isSafeAvatarFilename } from '../src/dashboard/avatar-thumbs';

const ALL = process.argv.includes('--all');
const AVATARS_DIR = path.resolve(process.cwd(), 'uploads', 'avatars');

function referencedFilenames(): string[] {
  const dbPath = process.env.DB_PATH ?? path.resolve(process.cwd(), 'neuroclaw.db');
  if (!fs.existsSync(dbPath)) {
    console.warn(`[backfill] no database at ${dbPath} — falling back to --all`);
    return allFilenames();
  }
  const db = new Database(dbPath, { readonly: true });
  try {
    const rows = db
      .prepare(`SELECT avatar_url FROM agents WHERE avatar_url IS NOT NULL AND avatar_url != ''`)
      .all() as { avatar_url: string }[];
    return [...new Set(rows.map((r) => r.avatar_url.split('/').pop() ?? ''))].filter(Boolean);
  } finally {
    db.close();
  }
}

function allFilenames(): string[] {
  if (!fs.existsSync(AVATARS_DIR)) return [];
  return fs.readdirSync(AVATARS_DIR).filter((f) => {
    const p = path.join(AVATARS_DIR, f);
    return fs.statSync(p).isFile();
  });
}

async function main() {
  const files = (ALL ? allFilenames() : referencedFilenames()).filter((f) => {
    if (isSafeAvatarFilename(f)) return true;
    console.warn(`[backfill] skipping unsafe filename: ${JSON.stringify(f)}`);
    return false;
  });

  console.log(`[backfill] ${files.length} avatars x ${THUMB_SIZES.length} sizes (${ALL ? 'all files' : 'referenced only'})`);

  let generated = 0, cached = 0, failed = 0, bytesOut = 0, bytesIn = 0;
  for (const filename of files) {
    const src = path.join(AVATARS_DIR, filename);
    if (fs.existsSync(src)) bytesIn += fs.statSync(src).size;
    for (const size of THUMB_SIZES) {
      const r = await ensureThumb(filename, size);
      if (!r) { failed++; continue; }
      if (r.generated) generated++; else cached++;
      bytesOut += fs.statSync(r.path).size;
    }
  }

  const mb = (n: number) => (n / 1024 / 1024).toFixed(2);
  console.log(`[backfill] generated=${generated} cached=${cached} failed=${failed}`);
  console.log(`[backfill] originals ${mb(bytesIn)} MB -> thumbnails ${mb(bytesOut)} MB (all ${THUMB_SIZES.length} sizes)`);
  if (failed) {
    console.log(`[backfill] ${failed} could not be generated — those serve the original as fallback, which is degraded but not broken.`);
  }
}

void main();
