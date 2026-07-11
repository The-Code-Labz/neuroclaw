/**
 * OpenMontage Phase 1 — single live tool-execution proof.
 *
 * Proves the COMPLETE seam end-to-end for the first time:
 *   P2 secret injection  →  shim reads SHARED_KOKORO_API_KEY from env  →
 *   real Kokoro API call  →  audio file written on the render node  →
 *   ffprobe confirms it is real, playable audio (nonzero duration).
 *
 * Everything upstream (P2 injection, shim discovery, venv deps) was verified in
 * pieces; this is the first run of the whole primitive. If green, Sachi's stage
 * loop is just repeating a proven call.
 *
 *   npx tsx scripts/_prove_kokoro_exec.ts
 */
import { initBrokerStorage } from '../src/broker/bootstrap';
import { execRemoteWithSecrets } from '../src/system/render-node-exec';

const AGENT = 'operator';
const DEST = 'openmontage';
const SESSION = 'prove-kokoro-exec';
const VPY = `"$HOME/${DEST}/.venv/bin/python"`;
const OUT = `$HOME/${DEST}/nc_kokoro_proof.mp3`;

// Execute the shim through the REAL registry path, then ffprobe the artifact.
const PROBE = `
import sys, os, json
sys.path.insert(0, '.')
from tools.tool_registry import ToolRegistry
reg = ToolRegistry()
reg.discover("tools")
t = reg.get("kokoro_tts")
print("STATUS=%s" % t.get_status().value)   # AVAILABLE only if key reached env
out = os.path.expanduser(os.path.join(os.environ["HOME"], "${DEST}", "nc_kokoro_proof.mp3"))
res = t.execute({
    "text": "NeuroClaw render node. This voice was generated on the render node to prove the pipeline works end to end.",
    "output_path": out,
})
print("SUCCESS=%s" % res.success)
print("ERROR=%s" % (res.error or ""))
print("ARTIFACTS=%s" % json.dumps(res.artifacts or []))
print("DURATION_S=%s" % res.duration_seconds)
print("BYTES=%d" % (os.path.getsize(out) if os.path.exists(out) else -1))
`.trim();

async function main() {
  await initBrokerStorage();

  const command =
    `cd "$HOME/${DEST}" && ` +
    `${VPY} - <<'PYEOF'\n${PROBE}\nPYEOF\n` +
    // ffprobe the artifact: prove it is real audio with a nonzero duration.
    `echo "---FFPROBE---"; ` +
    `ffprobe -v error -show_entries format=duration,format_name -of default=noprint_wrappers=1 "${OUT}" 2>&1 || echo "FFPROBE_FAIL"`;

  console.log('[prove kokoro exec] injecting SHARED_KOKORO_API_KEY → executing on render node …');
  const r = await execRemoteWithSecrets({
    agentName: AGENT, sessionId: SESSION,
    command, secretNames: ['SHARED_KOKORO_API_KEY'], timeoutMs: 240_000,
  });

  const out = (r.stdout || '').trim();
  const err = (r.stderr || '').trim();
  if (out) console.log(out.split('\n').map((l) => '    ' + l).join('\n'));
  if (err) console.log('  [stderr] ' + err.split('\n').slice(-10).join('\n    '));
  if (!r.ok) console.log(`  ⚠️ exitCode=${r.exitCode} error=${r.error ?? ''}`);

  const success = /SUCCESS=True/.test(out);
  const bytes = Number(/BYTES=(-?\d+)/.exec(out)?.[1] ?? -1);
  const dur = Number(/duration=([\d.]+)/.exec(out)?.[1] ?? 0);
  const available = /STATUS=available/i.test(out);

  const green = r.ok && success && bytes > 0 && dur > 0.5;
  console.log('\n' + (green
    ? `✅ FULL SEAM PROVEN — key injected (status=${available ? 'available' : '??'}), audio written (${bytes} bytes), ffprobe duration=${dur}s`
    : '⚠️ execution ran; review output above (injection / API / artifact gap present)'));
  process.exit(green ? 0 : 1);
}
main().catch((e) => { console.error('FATAL', e); process.exit(1); });
