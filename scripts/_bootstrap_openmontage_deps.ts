/**
 * OpenMontage Phase 1 — render-node dependency bootstrap (uv-based).
 *
 * The render node has python3.12 but NO pip / ensurepip. This installs the
 * standalone `uv` binary (no root, no system pip), creates a venv under
 * ~/openmontage/.venv, installs the core requirements, then proves that the
 * FULL tool registry (`discover("tools")`) loads under that venv — not just
 * the two deps-free shims.
 *
 * Idempotent: safe to re-run. uv install + venv create + pip install all no-op
 * when already satisfied.
 *
 *   npx tsx scripts/_bootstrap_openmontage_deps.ts
 */
import { initBrokerStorage } from '../src/broker/bootstrap';
import { execRemoteWithSecrets } from '../src/system/render-node-exec';

const AGENT = 'operator';
const DEST = 'openmontage';
const SESSION = 'bootstrap-openmontage';
const UV = '"$HOME/.local/bin/uv"';
const VENV = `"$HOME/${DEST}/.venv"`;
const VPY = `"$HOME/${DEST}/.venv/bin/python"`;

// Full-tree discovery proof — runs under the venv python.
// discover() imports every module with NO try/except — it raises if ANY module
// fails, and returns list[str] of discovered tool names on success. So a
// non-throwing return IS the proof that the whole tree imported clean.
const PROBE = `
import sys
sys.path.insert(0, '.')
from tools.tool_registry import ToolRegistry
reg = ToolRegistry()
names = reg.discover("tools")   # raises if ANY module import fails
print("TOOLS_DISCOVERED=%d" % len(names))
img = reg.get_by_capability("image_generation")
tts = reg.get_by_capability("tts")
print("IMAGE_GROUP=%d TTS_GROUP=%d" % (len(img), len(tts)))
for want, cap in (('voidai_image','image_generation'), ('kokoro_tts','tts')):
    t = reg.get(want)
    print("SHIM %s registered=%s capability=%s in_group=%s status=%s" % (
        want, bool(t), t.capability if t else None,
        (bool(t) and t.capability == cap),
        t.get_status().value if t else None))
print("IMPORT_FAILURES=0")  # reached only if discover() did not raise
`.trim();

async function step(label: string, command: string, timeoutMs = 300_000) {
  console.log(`\n[${label}]`);
  const r = await execRemoteWithSecrets({ agentName: AGENT, sessionId: SESSION, command, timeoutMs });
  const out = (r.stdout || '').trim();
  const err = (r.stderr || '').trim();
  if (out) console.log(out.split('\n').map((l) => '    ' + l).join('\n'));
  if (err) console.log('  [stderr] ' + err.split('\n').slice(-8).join('\n    '));
  if (!r.ok) console.log(`  ⚠️ exitCode=${r.exitCode} error=${r.error ?? ''}`);
  return r;
}

async function main() {
  await initBrokerStorage();

  // 0 — egress + downloader availability
  await step('0/5 egress + downloader',
    `echo -n 'curl='; command -v curl || echo none; echo -n 'wget='; command -v wget || echo none; ` +
    `echo -n 'net='; (curl -fsS -m 8 -o /dev/null -w '%{http_code}' https://astral.sh 2>/dev/null || echo FAIL)`);

  // 1 — install uv (idempotent; skips if present)
  await step('1/5 install uv',
    `if [ -x "$HOME/.local/bin/uv" ]; then echo "uv already present"; else ` +
    `curl -LsSf https://astral.sh/uv/install.sh | sh; fi; ${UV} --version`);

  // 2 — create venv against the node's python 3.12
  await step('2/5 create venv',
    `cd "$HOME/${DEST}" && ${UV} venv .venv --python 3.12 && ${VPY} --version`);

  // 3 — install core requirements (satisfies the whole base import surface)
  await step('3/5 install core requirements',
    `cd "$HOME/${DEST}" && ${UV} pip install --python .venv -r requirements.txt && echo INSTALL_OK`);

  // 4 — full-tree discovery proof under the venv
  const probe = await step('4/5 full discovery proof (under venv)',
    `cd "$HOME/${DEST}" && ${VPY} - <<'PYEOF'\n${PROBE}\nPYEOF`);

  // 5 — verdict
  const good = probe.ok && /TOOLS_DISCOVERED=\d+/.test(probe.stdout) && /IMPORT_FAILURES=0/.test(probe.stdout);
  console.log('\n' + (good
    ? '✅ DEP BOOTSTRAP + FULL DISCOVERY OK — venv ready, whole tool tree loads clean'
    : '⚠️ bootstrap ran; review output above (import failures or discovery gap present)'));
  process.exit(probe.ok ? 0 : 1);
}
main().catch((e) => { console.error('FATAL', e); process.exit(1); });
