// vault.dist-fresh — flag stale dist artifacts for the vault client.
//
// Same failure mode hits us repeatedly: edit src/memory/vault-client.ts, forget
// to run `npm run build`, and the running server keeps importing the stale
// dist file with silently wrong behaviour.

import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { register } from '../registry';

// Pairs of [source, dist]. Sources that don't exist on disk are skipped — that
// lets us list aspirational pairs (e.g. vault-search.ts before it's split out)
// without the check exploding.
const PAIRS: Array<[string, string]> = [
  ['src/memory/vault-client.ts', 'dist/memory/vault-client.js'],
  ['src/memory/vault-search.ts', 'dist/memory/vault-search.js'],
];

register({
  id: 'vault.dist-fresh',
  scope: 'vault',
  severity: 'fail',
  description: 'Vault client dist artifacts are up to date with source',
  async run(ctx) {
    const stale: string[] = [];
    const missing: string[] = [];

    for (const [src, dist] of PAIRS) {
      const srcPath = join(ctx.repoRoot, src);
      const distPath = join(ctx.repoRoot, dist);
      let srcStat;
      try {
        srcStat = await stat(srcPath);
      } catch {
        // source file doesn't exist — pair is aspirational, skip silently
        continue;
      }
      const distStat = await stat(distPath).catch(() => null);
      if (!distStat) {
        missing.push(dist);
        continue;
      }
      if (distStat.mtimeMs < srcStat.mtimeMs) {
        stale.push(src);
      }
    }

    const bad = stale.length + missing.length;
    const detail = bad === 0
      ? 'All vault dist artifacts current'
      : [
          stale.length ? `${stale.length} source(s) newer than dist: ${stale.join(', ')}` : '',
          missing.length ? `${missing.length} dist artifact(s) missing: ${missing.join(', ')}` : '',
        ].filter(Boolean).join('; ');

    return {
      ok: bad === 0,
      detail,
      fix: bad > 0 ? {
        suggestion: 'Rebuild the project to refresh dist artifacts',
        command: 'npm run build',
        automated: true,
      } : undefined,
      meta: { stale, missing },
    };
  },
});
