// memory-defense.salt — verify the memory-defense scanner is configured to run.
//
// memory-defense (src/memory/memory-defense.ts) is the ONLY content scan on any
// memory_index write path. memory_index is permanent (`procedural`/`preference`
// never decay) and cross-agent readable, and sixty-plus agents with broker
// access write to it, so the posture here matters more than most config.
//
// Why this check exists rather than trusting the throw: the store factory DOES
// refuse to build a guarded store without a salt (fingerprints are HMAC-keyed,
// and an empty key turns the hive audit log into a brute-force oracle against
// short matches). But `getMemoryStore()` is lazy, so without this check the
// symptom of a missing salt is a memory write failing at some arbitrary later
// moment — not a clear failure at boot. This turns a latent runtime outage into
// a config diagnostic.
//
// The opposite misconfiguration is quieter and gets reported too: with the
// scanner disabled there is no scan at all, writes succeed, rows look fine, and
// any credential an agent summarises is stored forever. "Off" is
// indistinguishable from "on and finding nothing" unless something says so.

import { register } from '../registry';

/** Weak/example salts that would defeat the point of keying the HMAC. */
const PLACEHOLDER = /^(your_|changeme|placeholder|example|test|salt|secret|x+$)/i;
const MIN_SALT_CHARS = 16;

register({
  id: 'memory-defense.salt',
  scope: 'memory',
  severity: 'fail',
  description: 'memory-defense scanner has a usable fingerprint salt',
  async run(ctx) {
    const env = ctx.env;
    const enabled = (env.MEMORY_DEFENSE_ENABLED ?? 'true').trim().toLowerCase() !== 'false';
    const salt = (env.MEMORY_DEFENSE_SALT ?? '').trim();
    const dryRun = (env.MEMORY_DEFENSE_DRY_RUN ?? 'true').trim().toLowerCase() !== 'false';
    const aggressive = (env.MEMORY_DEFENSE_AGGRESSIVE ?? 'false').trim().toLowerCase() === 'true';
    const meta = { enabled, dryRun, aggressive, saltLen: salt.length };

    if (!enabled) {
      // A deliberate operator choice, not a config error — but say it out loud.
      return {
        ok: true,
        detail:
          'memory-defense is DISABLED (MEMORY_DEFENSE_ENABLED=false) — no content scan on any ' +
          'memory_index write. Credentials an agent summarises are stored unredacted and ' +
          'permanently (procedural/preference rows never decay), readable by every agent. ' +
          'Unset the variable to restore the default (on).',
        meta,
      };
    }

    const problems: string[] = [];
    if (!salt) {
      problems.push(
        'MEMORY_DEFENSE_SALT is empty while memory-defense is enabled. getMemoryStore() ' +
        'will THROW on first resolution — the memory system goes down at the first write, ' +
        'not at boot.',
      );
    } else {
      if (salt.length < MIN_SALT_CHARS) {
        problems.push(`MEMORY_DEFENSE_SALT is only ${salt.length} chars (want >= ${MIN_SALT_CHARS}).`);
      }
      if (PLACEHOLDER.test(salt)) {
        problems.push('MEMORY_DEFENSE_SALT looks like a placeholder/example value.');
      }
    }

    if (problems.length > 0) {
      return {
        ok: false,
        detail: problems.join(' '),
        fix: {
          suggestion:
            'Generate a persistent salt and add it to .env:\n' +
            '  echo "MEMORY_DEFENSE_SALT=$(openssl rand -hex 32)" >> .env\n' +
            'It must stay STABLE across restarts — rotating it re-randomises every ' +
            'fingerprint and resets the DRY_RUN evidence the rollout review reads.',
        },
        meta,
      };
    }

    return {
      ok: true,
      detail: dryRun
        ? 'memory-defense enabled in DRY_RUN — logs hits, mutates nothing. Review hive ' +
          '`memory_redacted` events by distinct fingerprint per pattern, recalibrate, then ' +
          'set MEMORY_DEFENSE_DRY_RUN=false.'
        : `memory-defense enabled and enforcing${aggressive ? ' (AGGRESSIVE: LOG_ONLY tier promoted to REDACT)' : ''}.`,
      meta,
    };
  },
});
