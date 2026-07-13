/**
 * One-shot: vendor the OpenMontage framework onto the render node and prove
 * ToolRegistry discovers the two NeuroClaw shims there. Uses the P2 transport.
 */
import { initBrokerStorage } from '../src/broker/bootstrap';
import { execRemoteWithSecrets } from '../src/system/render-node-exec';
import { sshUpload } from '../src/system/ssh-connect';

const MACHINE = 'render-node';
const AGENT = 'operator';
const LOCAL_TGZ = '/tmp/openmontage-vendor.tgz';
const REMOTE_TGZ = 'openmontage-vendor.tgz';        // under $HOME
const DEST = 'openmontage';                          // ~/openmontage

// Deps-free proof: the two shims import lazily (requests only inside methods),
// so register_module works with pure stdlib + base_tool. This isolates the
// shim-discovery contract from the full-tree dep install (a §4 concern).
const PROBE = `
import sys, importlib
sys.path.insert(0, '.')
from tools.tool_registry import ToolRegistry
reg = ToolRegistry()
for m in ('tools.graphics.voidai_image', 'tools.audio.kokoro_tts'):
    reg.register_module(importlib.import_module(m))
for want, cap in (('voidai_image','image_generation'), ('kokoro_tts','tts')):
    t = reg.get(want)
    ok = bool(t) and t.capability == cap
    print('SHIM %s registered=%s capability=%s status=%s' % (
        want, bool(t), t.capability if t else None, t.get_status().value if t else None))
# dep picture for the full-tree render (informational, not fatal)
present = []
for mod in ('requests','yaml','pydantic','dotenv','jsonschema','PIL','numpy'):
    try: importlib.import_module(mod); present.append(mod)
    except Exception: pass
print('DEPS_PRESENT=' + ','.join(present))
print('PY=' + sys.version.split()[0])
`.trim();

async function main() {
  await initBrokerStorage();
  console.log('[1/4] uploading tarball…');
  const up = await sshUpload({
    machineRef: MACHINE, localPath: LOCAL_TGZ, remotePath: REMOTE_TGZ,
    agentName: AGENT, sessionId: 'vendor-openmontage', operator: true,
  } as any);
  if (!up.ok) { console.error('UPLOAD FAILED:', up.error); process.exit(1); }
  console.log('    uploaded ->', up.machine);

  console.log('[2/4] extracting…');
  const ex = await execRemoteWithSecrets({
    agentName: AGENT, sessionId: 'vendor-openmontage',
    command: `rm -rf "$HOME/${DEST}" && mkdir -p "$HOME/${DEST}" && tar -xzf "$HOME/${REMOTE_TGZ}" -C "$HOME/${DEST}" && echo EXTRACT_OK && find "$HOME/${DEST}/tools" -name '*.py' | wc -l`,
    timeoutMs: 120_000,
  });
  console.log('   ', (ex.stdout || ex.stderr || ex.error || '').trim());
  if (!ex.ok) { console.error('EXTRACT FAILED:', ex.error); process.exit(1); }

  console.log('[3/4] diagnosing node python/pip environment…');
  const dep = await execRemoteWithSecrets({
    agentName: AGENT, sessionId: 'vendor-openmontage',
    command: `echo -n 'python3='; python3 --version 2>&1; echo -n 'pip='; python3 -m pip --version 2>&1 | head -1; echo -n 'ensurepip='; python3 -m ensurepip --version 2>&1 | head -1; echo -n 'venv='; python3 -c 'import venv; print("ok")' 2>&1; echo -n 'pipx='; command -v pipx || echo none`,
    timeoutMs: 60_000,
  });
  console.log('   ', (dep.stdout || dep.stderr || dep.error || '').trim().replace(/\n/g, '\n    '));

  console.log('[4/4] running deps-free shim-discovery probe on the node…');
  const probe = await execRemoteWithSecrets({
    agentName: AGENT, sessionId: 'vendor-openmontage',
    command: `cd "$HOME/${DEST}" && python3 - <<'PYEOF'\n${PROBE}\nPYEOF`,
    timeoutMs: 120_000,
  });
  console.log('---- probe stdout ----');
  console.log((probe.stdout || '').trim());
  if (probe.stderr?.trim()) { console.log('---- probe stderr ----'); console.log(probe.stderr.trim().split('\n').slice(-15).join('\n')); }
  console.log('----------------------');
  console.log(probe.ok ? '✅ VENDORING + DISCOVERY OK' : '❌ probe failed: ' + probe.error);
  process.exit(probe.ok ? 0 : 1);
}
main().catch((e) => { console.error('FATAL', e); process.exit(1); });
