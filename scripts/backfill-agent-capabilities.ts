import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { extractCapabilitiesFromPrompt } from '../src/agent/capability-extractor';
import { getDb, updateAgentRecord, type AgentRecord } from '../src/db';
import { logger } from '../src/utils/logger';

/**
 * One-time backfill of agent `capabilities` from each agent's own system_prompt.
 *
 *   npx tsx scripts/backfill-agent-capabilities.ts            # dry-run (default)
 *   npx tsx scripts/backfill-agent-capabilities.ts --apply    # actually write
 *   npx tsx scripts/backfill-agent-capabilities.ts --apply --force  # re-run over populated rows too
 *
 * Idempotent: without --force it only targets rows where capabilities is empty
 * ('[]' or NULL), so Misaki/Horikita/anyone that slipped through get covered and
 * already-populated agents are untouched. On --apply it writes a pre-change
 * rollback JSON (id -> old capabilities) BEFORE mutating any record.
 */

const APPLY = process.argv.includes('--apply');
const FORCE = process.argv.includes('--force');

function getEligibleAgents(): AgentRecord[] {
  const where = FORCE
    ? "status = 'active' AND temporary != 1"
    : "status = 'active' AND temporary != 1 AND (capabilities IS NULL OR capabilities = '[]')";
  return getDb()
    .prepare(`SELECT * FROM agents WHERE ${where} ORDER BY name ASC`)
    .all() as AgentRecord[];
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main(): Promise<void> {
  const agents = getEligibleAgents();
  console.log(
    `Found ${agents.length} eligible agent(s) (${FORCE ? 'force mode' : 'capabilities empty'}). ` +
      `Dry-run: ${!APPLY}`,
  );

  if (agents.length === 0) {
    console.log('Nothing to do.');
    return;
  }

  // Pre-change rollback dump — written BEFORE any record is mutated, so a
  // mid-run crash still leaves a complete, near-free one-command rollback map.
  if (APPLY) {
    const rollback: Record<string, string> = {};
    for (const a of agents) rollback[a.id] = a.capabilities ?? '[]';
    const dumpPath = path.join(
      process.cwd(),
      'logs',
      `backfill-capabilities-rollback-${Date.now()}.json`,
    );
    fs.mkdirSync(path.dirname(dumpPath), { recursive: true });
    fs.writeFileSync(dumpPath, JSON.stringify(rollback, null, 2));
    console.log(`Rollback dump written (pre-change): ${dumpPath}`);
  }

  let written = 0;
  let failed = 0;

  for (let i = 0; i < agents.length; i++) {
    const agent = agents[i];
    const oldCaps = agent.capabilities ?? '[]';

    try {
      const newCaps = await extractCapabilitiesFromPrompt(
        agent.name,
        agent.description,
        agent.system_prompt,
      );

      console.log(`${agent.id} | ${agent.name}`);
      console.log(`  before: ${oldCaps}`);
      console.log(`  after:  ${JSON.stringify(newCaps)}`);

      if (APPLY) {
        updateAgentRecord(agent.id, { capabilities: newCaps });
        written++;
        console.log('  -> written');
      }
    } catch (err) {
      failed++;
      console.error(`  FAILED: ${err instanceof Error ? err.message : String(err)}`);
      logger.warn('backfill-agent-capabilities: per-agent extraction failed', {
        agentId: agent.id,
        agentName: agent.name,
        error: String(err),
      });
    }

    if (i < agents.length - 1) await sleep(300);
  }

  console.log(
    `Done. ${APPLY ? `written=${written}` : 'dry-run (no writes)'} failed=${failed} total=${agents.length}`,
  );
}

main().catch((err) => {
  logger.error('backfill-agent-capabilities failed', { error: String(err) });
  process.exit(1);
});
