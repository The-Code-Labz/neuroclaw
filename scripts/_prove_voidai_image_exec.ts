/**
 * OpenMontage P3.0 — single live tool-execution proof for the VoidAI image shim.
 *
 * Mirrors _prove_kokoro_exec.ts exactly, closing the gap flagged in the P3 gate
 * review: the voidai_image shim was previously proven only at registry-discovery
 * level (bootstrap.ts probe), never through a real API call producing a real
 * file on disk. This proves the COMPLETE seam:
 *
 *   P2 secret injection (SHARED_VOIDAI_BG_KEY, fallback SHARED_VOID_API_FREE_KEY)
 *     -> shim reads key from env -> real VoidAI (gemini-3.1-flash-image) call
 *     -> PNG/JPEG written on the render node -> Pillow opens it and reports a
 *        nonzero (width, height), proving it is a real, decodable image (the
 *        image-domain equivalent of ffprobe's duration check for audio).
 *
 *   npx tsx scripts/_prove_voidai_image_exec.ts
 */
import { initBrokerStorage } from '../src/broker/bootstrap';
import { execRemoteWithSecrets } from '../src/system/render-node-exec';

const AGENT = 'operator';
const DEST = 'openmontage';
const SESSION = 'prove-voidai-image-exec';
const VPY = `"$HOME/${DEST}/.venv/bin/python"`;
const OUT = `$HOME/${DEST}/nc_voidai_image_proof.png`;

// Execute the shim through the REAL registry path, then Pillow-verify the artifact.
const PROBE = `
import sys, os, json
sys.path.insert(0, '.')
from tools.tool_registry import ToolRegistry
reg = ToolRegistry()
reg.discover("tools")
t = reg.get("voidai_image")
print("STATUS=%s" % t.get_status().value)   # AVAILABLE only if a key reached env
out = os.path.expanduser(os.path.join(os.environ["HOME"], "${DEST}", "nc_voidai_image_proof.png"))
res = t.execute({
    "prompt": "A single lit lighthouse on a rocky coast at dusk, painterly illustration, no text.",
    "width": 1024,
    "height": 1024,
    "aspect_ratio": "1:1",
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
    // Pillow verification: prove it is a real, decodable image with nonzero dims.
    `echo "---PILLOW---"; ` +
    `${VPY} -c "from PIL import Image; im = Image.open('${OUT}'); print('SIZE=%dx%d FORMAT=%s MODE=%s' % (im.size[0], im.size[1], im.format, im.mode))" 2>&1 || echo "PILLOW_FAIL"`;

  console.log('[prove voidai_image exec] injecting SHARED_VOIDAI_BG_KEY (fallback SHARED_VOID_API_FREE_KEY) → executing on render node …');
  const r = await execRemoteWithSecrets({
    agentName: AGENT, sessionId: SESSION,
    command, secretNames: ['SHARED_VOIDAI_BG_KEY', 'SHARED_VOID_API_FREE_KEY'], timeoutMs: 240_000,
  });

  const out = (r.stdout || '').trim();
  const err = (r.stderr || '').trim();
  if (out) console.log(out.split('\n').map((l) => '    ' + l).join('\n'));
  if (err) console.log('  [stderr] ' + err.split('\n').slice(-10).join('\n    '));
  if (!r.ok) console.log(`  ⚠️ exitCode=${r.exitCode} error=${r.error ?? ''}`);

  const success = /SUCCESS=True/.test(out);
  const bytes = Number(/BYTES=(-?\d+)/.exec(out)?.[1] ?? -1);
  const available = /STATUS=available/i.test(out);
  const sizeMatch = /SIZE=(\d+)x(\d+)/.exec(out);
  const width = Number(sizeMatch?.[1] ?? 0);
  const height = Number(sizeMatch?.[2] ?? 0);

  const green = r.ok && success && bytes > 0 && width > 0 && height > 0;
  console.log('\n' + (green
    ? `✅ FULL SEAM PROVEN — key injected (status=${available ? 'available' : '??'}), image written (${bytes} bytes), Pillow decode=${width}x${height}`
    : '⚠️ execution ran; review output above (injection / API / artifact / decode gap present)'));
  process.exit(green ? 0 : 1);
}
main().catch((e) => { console.error('FATAL', e); process.exit(1); });
