/**
 * OpenMontage P3.1 — render-node concurrency cap proof.
 *
 * Demonstrates that execRemoteWithSecrets respects concurrencyGroup so the
 * render node is not swamped when multiple OpenMontage stage runs (or proofs)
 * are launched concurrently. The default cap for group "openmontage" is 2.
 *
 *   NC_EXEC_CONCURRENCY_OPENMONTAGE=2 npx tsx scripts/_prove_render_node_concurrency.ts
 */
import { initBrokerStorage } from '../src/broker/bootstrap';
import { execRemoteWithSecrets } from '../src/system/render-node-exec';

const AGENT = 'operator';
const SESSION = 'prove-render-node-concurrency';
const CONCURRENCY_GROUP = 'openmontage';
const WORKERS = 4;   // launch more than the default cap
const SLEEP_SECONDS = 6; // each worker sleeps this long

interface WorkerResult {
  index: number;
  ok: boolean;
  startedAt: number;
  endedAt: number;
  remoteStart?: number;
  remoteEnd?: number;
  stdout: string;
  error?: string;
}

async function runWorker(index: number): Promise<WorkerResult> {
  const startedAt = Date.now();
  const tag = `worker-${index}`;
  const r = await execRemoteWithSecrets({
    agentName: AGENT,
    sessionId: SESSION,
    concurrencyGroup: CONCURRENCY_GROUP,
    command: `echo "START ${tag} $(date +%s.%N)"; sleep ${SLEEP_SECONDS}; echo "END ${tag} $(date +%s.%N)"`,
    timeoutMs: 60_000,
  });
  const endedAt = Date.now();
  return { index, ok: r.ok, startedAt, endedAt, stdout: r.stdout, error: r.error };
}

async function main() {
  await initBrokerStorage();

  console.log(`[prove render-node concurrency] launching ${WORKERS} workers with group="${CONCURRENCY_GROUP}" (default cap=2) …`);
  const startAll = Date.now();
  const results = await Promise.all(Array.from({ length: WORKERS }, (_, i) => runWorker(i)));
  const totalElapsed = Date.now() - startAll;

  for (const r of results) {
    const startMatch = /START worker-\d+ ([\d.]+)/.exec(r.stdout);
    const endMatch = /END worker-\d+ ([\d.]+)/.exec(r.stdout);
    r.remoteStart = startMatch ? Number(startMatch[1]) * 1000 : undefined;
    r.remoteEnd = endMatch ? Number(endMatch[1]) * 1000 : undefined;
  }

  // Compute overlap distribution from *remote* execution windows (not local queue wait).
  const intervals = results
    .filter((r): r is WorkerResult & { remoteStart: number; remoteEnd: number } =>
      r.remoteStart !== undefined && r.remoteEnd !== undefined)
    .map((r) => ({ start: r.remoteStart, end: r.remoteEnd }));
  let maxOverlap = 0;
  for (const i of intervals) {
    const probe = (i.start + i.end) / 2;
    const overlap = intervals.filter((j) => j.start <= probe && j.end >= probe).length;
    if (overlap > maxOverlap) maxOverlap = overlap;
  }

  const minExpectedDuration = Math.ceil(WORKERS / 2) * SLEEP_SECONDS * 1000;
  const lastRemoteEnd = Math.max(...intervals.map((i) => i.end));
  const firstRemoteStart = Math.min(...intervals.map((i) => i.start));
  const remoteSpan = lastRemoteEnd - firstRemoteStart;
  const capRespected = maxOverlap <= 2 && remoteSpan >= minExpectedDuration - 1500;

  for (const r of results) {
    const dur = r.endedAt - r.startedAt;
    const remoteDur = r.remoteEnd && r.remoteStart ? r.remoteEnd - r.remoteStart : undefined;
    console.log(`  worker-${r.index}: ok=${r.ok} local=${dur}ms remote=${remoteDur ? `${remoteDur.toFixed(0)}ms` : 'n/a'} ${r.stdout.trim().replace(/\n/g, ' ')}`);
    if (r.error) console.log(`    error: ${r.error}`);
  }
  console.log(`  max concurrent overlap observed (remote): ${maxOverlap}`);
  console.log(`  total elapsed: ${totalElapsed}ms, remote span: ${remoteSpan.toFixed(0)}ms (expected >= ${minExpectedDuration}ms for cap=2)`);

  console.log('\n' + (capRespected
    ? '✅ CONCURRENCY CAP PROVEN — overlap stayed within cap and total duration matches serialised-by-2 scheduling'
    : '⚠️ concurrency cap not clearly respected — review timings above'));
  process.exit(capRespected ? 0 : 1);
}
main().catch((e) => { console.error('FATAL', e); process.exit(1); });
