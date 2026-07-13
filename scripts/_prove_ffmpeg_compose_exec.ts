/**
 * OpenMontage P3.0 — ffmpeg render_runtime compose proof.
 *
 * Closes the second P3.0 gap flagged in the gate review: "Remotion/compose has
 * zero work done — Node's presence on the render node was only confirmed by a
 * reachability ping, not a scaffolded Remotion project." The P3 MVP explicitly
 * locks `edit_decisions.render_runtime = "ffmpeg"` (a real, documented backend
 * in the vendored `video_compose.py`, not a hack) to avoid needing Remotion
 * setup for the zero-key first render.
 *
 * This proves the COMPLETE ffmpeg seam through the REAL `video_compose` tool
 * (not a bypass): two synthetic video cuts + a real audio bed (reusing the
 * already-proven nc_kokoro_proof.mp3 from _prove_kokoro_exec.ts) are composed
 * via `operation="compose"` with `render_runtime` locked to ffmpeg, and the
 * output is ffprobe-validated for real video+audio streams and a sane duration.
 *
 *   npx tsx scripts/_prove_ffmpeg_compose_exec.ts
 */
import { initBrokerStorage } from '../src/broker/bootstrap';
import { execRemoteWithSecrets } from '../src/system/render-node-exec';

const AGENT = 'operator';
const DEST = 'openmontage';
const SESSION = 'prove-ffmpeg-compose-exec';
const VPY = `"$HOME/${DEST}/.venv/bin/python"`;
const CLIP_A = `$HOME/${DEST}/nc_proof_clip_a.mp4`;
const CLIP_B = `$HOME/${DEST}/nc_proof_clip_b.mp4`;
const AUDIO = `$HOME/${DEST}/nc_kokoro_proof.mp3`; // already proven, reused as the audio bed
const OUT = `$HOME/${DEST}/nc_ffmpeg_compose_proof.mp4`;

// Execute the REAL video_compose tool through the registry path — this is not
// a bypass of OpenMontage's runtime-routing governance, it's the same call
// the compose-director skill would make once render_runtime is locked.
const PROBE = `
import sys, os, json
sys.path.insert(0, '.')
from tools.tool_registry import ToolRegistry
reg = ToolRegistry()
reg.discover("tools")
t = reg.get("video_compose")
print("STATUS=%s" % t.get_status().value)
info = t.get_info()
print("RENDER_ENGINES=%s" % json.dumps(info.get("render_engines", {})))
out = os.path.expanduser(os.path.join(os.environ["HOME"], "${DEST}", "nc_ffmpeg_compose_proof.mp4"))
clip_a = os.path.expanduser(os.path.join(os.environ["HOME"], "${DEST}", "nc_proof_clip_a.mp4"))
clip_b = os.path.expanduser(os.path.join(os.environ["HOME"], "${DEST}", "nc_proof_clip_b.mp4"))
audio = os.path.expanduser(os.path.join(os.environ["HOME"], "${DEST}", "nc_kokoro_proof.mp3"))
edit_decisions = {
    "render_runtime": "ffmpeg",  # LOCKED — this is the P3 MVP governance choice under test
    "cuts": [
        {"source": clip_a, "in_seconds": 0, "out_seconds": 3},
        {"source": clip_b, "in_seconds": 0, "out_seconds": 3},
    ],
}
res = t.execute({
    "operation": "compose",
    "edit_decisions": edit_decisions,
    "audio_path": audio,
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
    // Synthetic video cuts — real, decodable H.264 mp4s (not stills), so
    // _compose()'s "still images route to Remotion" guard doesn't trip and
    // this stays a clean ffmpeg-only exercise.
    `ffmpeg -y -f lavfi -i "testsrc=size=640x360:duration=3:rate=30" -pix_fmt yuv420p -c:v libx264 "${CLIP_A}" -loglevel error && ` +
    `ffmpeg -y -f lavfi -i "smptebars=size=640x360:duration=3:rate=30" -pix_fmt yuv420p -c:v libx264 "${CLIP_B}" -loglevel error && ` +
    `echo SYNTH_CLIPS_OK && ` +
    `${VPY} - <<'PYEOF'\n${PROBE}\nPYEOF\n` +
    `echo "---FFPROBE---"; ` +
    `ffprobe -v error -show_entries format=duration -show_entries stream=codec_type,codec_name -of default=noprint_wrappers=1 "${OUT}" 2>&1 || echo "FFPROBE_FAIL"`;

  console.log('[prove ffmpeg compose exec] locking render_runtime=ffmpeg, composing on render node …');
  const r = await execRemoteWithSecrets({
    agentName: AGENT, sessionId: SESSION,
    command, timeoutMs: 180_000,
  });

  const out = (r.stdout || '').trim();
  const err = (r.stderr || '').trim();
  if (out) console.log(out.split('\n').map((l) => '    ' + l).join('\n'));
  if (err) console.log('  [stderr] ' + err.split('\n').slice(-15).join('\n    '));
  if (!r.ok) console.log(`  ⚠️ exitCode=${r.exitCode} error=${r.error ?? ''}`);

  const success = /SUCCESS=True/.test(out);
  const bytes = Number(/BYTES=(-?\d+)/.exec(out)?.[1] ?? -1);
  const hasVideoStream = /codec_type=video/.test(out);
  const hasAudioStream = /codec_type=audio/.test(out);
  const dur = Number(/duration=([\d.]+)/.exec(out)?.[1] ?? 0);
  const ffmpegAvailable = /"ffmpeg":\s*true/i.test(out);

  const green = r.ok && success && bytes > 0 && hasVideoStream && hasAudioStream && dur > 1;
  console.log('\n' + (green
    ? `✅ FFMPEG RENDER_RUNTIME PROVEN — render_engines.ffmpeg=${ffmpegAvailable}, output written (${bytes} bytes), ffprobe: video+audio streams present, duration=${dur}s`
    : '⚠️ execution ran; review output above (compose / artifact / stream gap present)'));
  process.exit(green ? 0 : 1);
}
main().catch((e) => { console.error('FATAL', e); process.exit(1); });
