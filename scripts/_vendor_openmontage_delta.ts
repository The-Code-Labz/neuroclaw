/**
 * Surgical delta-vendor for the montage media-override feature.
 *
 * The full vendor script does `rm -rf ~/openmontage` — which would DELETE
 * ~/openmontage/projects (PROJECTS_DIR = REPO_ROOT/projects), i.e. every Backlot
 * fixture incl. nc-first-montage. This uploads ONLY the changed files in place,
 * preserving projects/, then verifies on the node:
 *   - kie_image / fal_image shim discovery (capability=image_generation)
 *   - image_selector normalizes kie_image -> kie and ranks the new shims
 *   - kokoro_tts voice_id alias — REAL keyed call, result.data.voice echoes it
 *   - set_project_overrides round-trip (scratch dir, never touches projects/)
 */
import { initBrokerStorage } from '../src/broker/bootstrap';
import { execRemoteWithSecrets } from '../src/system/render-node-exec';
import { sshUpload } from '../src/system/ssh-connect';

const MACHINE = 'render-node';
const AGENT = 'operator';
const SID = 'vendor-om-delta';

const FILES: Array<[string, string]> = [
  ['/tmp/openmontage/tools/graphics/kie_image.py',     'openmontage/tools/graphics/kie_image.py'],
  ['/tmp/openmontage/tools/graphics/fal_image.py',     'openmontage/tools/graphics/fal_image.py'],
  ['/tmp/openmontage/tools/graphics/image_selector.py','openmontage/tools/graphics/image_selector.py'],
  ['/tmp/openmontage/tools/audio/kokoro_tts.py',       'openmontage/tools/audio/kokoro_tts.py'],
  ['/tmp/openmontage/lib/checkpoint.py',               'openmontage/lib/checkpoint.py'],
];

const PROBE = String.raw`
import sys, importlib, tempfile
sys.path.insert(0, '.')
from tools.tool_registry import registry
registry.ensure_discovered()

# 1) shim discovery
for want, cap in (('kie_image','image_generation'),('fal_image','image_generation')):
    t = registry.get(want)
    print('SHIM %-11s registered=%s capability=%s status=%s' % (
        want, bool(t), t.capability if t else None, t.get_status().value if t else None))

# 2) selector normalization + rank
from tools.graphics.image_selector import ImageSelector
sel = ImageSelector()
print('NORM kie_image ->', sel._normalize_provider('kie_image'))
r = sel.execute({'prompt':'a red cube','operation':'rank'})
provs = [x.get('provider') for x in r.data['rankings']]
print('RANK kie=%s fal=%s' % ('kie' in provs, 'fal' in provs))

# 3) kokoro voice_id alias — REAL keyed call
from tools.audio.kokoro_tts import KokoroTTS
k = KokoroTTS()
print('KOKORO_STATUS', k.get_status().value)
res = k.execute({'text':'override probe','voice_id':'am_michael','output_path':'/tmp/nc_voice_probe.mp3'})
print('KOKORO_ALIAS success=%s requested=am_michael got=%s' % (res.success, (res.data or {}).get('voice')))

# 4) override round-trip (scratch dir — never touches projects/)
from pathlib import Path
from lib.checkpoint import init_project, set_project_overrides, get_project_overrides
d = Path(tempfile.mkdtemp())
init_project('ovp', title='OV', pipeline_type='unknown', pipeline_dir=d)
set_project_overrides('ovp', {'image_provider':'kie_image','image_model':'google/nano-banana-pro','tts_voice':'am_michael'}, pipeline_dir=d)
print('OVERRIDE_READBACK', get_project_overrides('ovp', pipeline_dir=d))
`.trim();

async function main() {
  await initBrokerStorage();
  const { writeFileSync } = await import('fs');
  console.log('[1/2] uploading %d changed files + probe…', FILES.length + 1);
  // write probe to a local temp .py and upload it — avoids nested-heredoc quoting.
  const PROBE_LOCAL = '/tmp/_nc_om_probe.py';
  writeFileSync(PROBE_LOCAL, PROBE + '\n');
  const allFiles: Array<[string, string]> = [...FILES, [PROBE_LOCAL, 'nc_om_probe.py']];
  for (const [localPath, remotePath] of allFiles) {
    const up = await sshUpload({
      machineRef: MACHINE, localPath, remotePath,
      agentName: AGENT, sessionId: SID, operator: true,
    } as any);
    console.log('   ', up.ok ? 'OK  ' : 'FAIL', remotePath, up.ok ? '' : (up.error || ''));
    if (!up.ok) process.exit(1);
  }

  console.log('[2/2] verifying on the node (with SHARED_KOKORO_API_KEY injected)…');
  const probe = await execRemoteWithSecrets({
    agentName: AGENT, sessionId: SID,
    command: `cd "$HOME/openmontage" && ./.venv/bin/python "$HOME/nc_om_probe.py"`,
    secretNames: ['SHARED_KOKORO_API_KEY'],
    concurrencyGroup: 'openmontage',
    timeoutMs: 180_000,
  });
  console.log('---- probe stdout ----');
  console.log((probe.stdout || '').trim());
  if (probe.stderr?.trim()) { console.log('---- stderr (tail) ----'); console.log(probe.stderr.trim().split('\n').slice(-12).join('\n')); }
  console.log('----------------------');
  console.log(probe.ok ? '✅ DELTA VENDOR + VERIFY OK' : '❌ probe failed: ' + probe.error);
  process.exit(probe.ok ? 0 : 1);
}
main().catch((e) => { console.error('FATAL', e); process.exit(1); });
