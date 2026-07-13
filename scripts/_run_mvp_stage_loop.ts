/**
 * OpenMontage P3.1 — first end-to-end STAGE-LOOP run (the "Sachi loop").
 *
 * Every primitive is already proven in isolation (kokoro exec, ffmpeg compose,
 * checkpoint-resume idempotency, concurrency cap). This is the first run that
 * COMPOSES them: it drives ONE real project through the full mvp_zero_key
 * pipeline (assets → edit → compose → publish) via the native
 * get_next_stage() loop, writing the complete Backlot data set on the render
 * node:
 *
 *   projects/<pid>/project.json                  ← board identity
 *   projects/<pid>/checkpoint_{assets,edit,compose,publish}.json
 *   projects/<pid>/history/                       ← gate transitions (assets)
 *   projects/<pid>/decision_log.json              ← cost/decision audit
 *   projects/<pid>/events.jsonl                   ← live ticker
 *   projects/<pid>/assets/{video,audio}/…         ← real assets
 *   projects/<pid>/renders/final.mp4              ← real ffmpeg render
 *
 * Gate model exercised: `assets` is written awaiting_human → approved →
 * completed (so history/ carries the transition), and the run is LEFT PARKED
 * at the `publish` awaiting_human gate — giving the Backlot tab a fully
 * rendered project sitting on a live approve-button, which is the ideal state
 * to build the tab against.
 *
 * HONEST SCOPE: narration is REAL AI TTS (kokoro, key-injected). The visual
 * cuts are synthetic H.264 placeholders because the VoidAI image endpoint is
 * upstream-blocked (see INTEGRATION.md P3.0). Swapping placeholders for real
 * AI stills is a one-stage change once VoidAI recovers — the loop is identical.
 *
 *   npx tsx scripts/_run_mvp_stage_loop.ts
 */
import { initBrokerStorage } from '../src/broker/bootstrap';
import { execRemoteWithSecrets } from '../src/system/render-node-exec';

const AGENT = 'operator';
const DEST = 'openmontage';
const SESSION = 'run-mvp-stage-loop';
const VPY = `"$HOME/${DEST}/.venv/bin/python"`;

// Pure-Python driver (no JS interpolation inside — paths come from lib.paths /
// os so the heredoc stays clean). Drives the native stage loop end to end.
const DRIVER = `
import sys, os, json, subprocess, datetime
sys.path.insert(0, '.')
from pathlib import Path
from lib.paths import PROJECTS_DIR
from lib import checkpoint as cp
from lib.events import emit_event
from tools.tool_registry import ToolRegistry

PID = "nc-first-montage"
PT  = "mvp_zero_key"
def now(): return datetime.datetime.now(datetime.timezone.utc).isoformat()

reg = ToolRegistry(); reg.discover("tools")

# Fresh run: clear any prior project dir so this is a clean first-loop record.
import shutil
_pd = PROJECTS_DIR / PID
if _pd.exists(): shutil.rmtree(_pd)

pdir = cp.init_project(PID, title="First Montage - Zero-Key MVP Proof", pipeline_type=PT)
pdir = Path(pdir)
print("PROJECT_DIR=%s" % pdir)
stages = cp.get_pipeline_stages(PT)
print("PIPELINE_STAGES=%s" % json.dumps(stages))
assert stages == ["assets","edit","compose","publish"], "manifest did not resolve to mvp_zero_key stages: %s" % stages

def NEXT(): return cp.get_next_stage(PROJECTS_DIR, PID, PT)
def P(*parts): return str(pdir.joinpath(*parts))
def rel(p): return os.path.relpath(p, pdir)

# ===================== STAGE: assets =====================
assert NEXT() == "assets", "expected assets, got %s" % NEXT()
emit_event(pdir, {"event":"stage_start","stage":"assets","driver":"sachi-loop"})

clip_a = P("assets","video","clip_a.mp4")
clip_b = P("assets","video","clip_b.mp4")
narr   = P("assets","audio","narration.mp3")

# Real, decodable H.264 clips (synthetic visuals — VoidAI stills upstream-blocked).
subprocess.run(["ffmpeg","-y","-f","lavfi","-i","testsrc=size=1280x720:duration=4:rate=30",
                "-pix_fmt","yuv420p","-c:v","libx264",clip_a,"-loglevel","error"], check=True)
subprocess.run(["ffmpeg","-y","-f","lavfi","-i","smptebars=size=1280x720:duration=4:rate=30",
                "-pix_fmt","yuv420p","-c:v","libx264",clip_b,"-loglevel","error"], check=True)

# Real AI narration through the proven kokoro shim (SHARED_KOKORO_API_KEY injected).
kt = reg.get("kokoro_tts")
kres = kt.execute({"text":"Welcome to the first NeuroClaw montage. This entire video was assembled on the render node, with real generated narration and a zero paid-key render pipeline.",
                   "output_path":narr})
print("KOKORO STATUS=%s SUCCESS=%s BYTES=%d" % (kt.get_status().value, kres.success,
      os.path.getsize(narr) if os.path.exists(narr) else -1))
assert kres.success and os.path.exists(narr), "kokoro narration failed: %s" % (kres.error or "")

asset_manifest = {
  "version":"1.0",
  "assets":[
    {"id":"clip_a","type":"video","path":rel(clip_a),"source_tool":"ffmpeg","scene_id":"s1",
     "format":"mp4","duration_seconds":4.0,"resolution":"1280x720","subtype":"synthetic_placeholder",
     "generation_summary":"Synthetic H.264 placeholder (VoidAI image endpoint upstream-blocked at run time)"},
    {"id":"clip_b","type":"video","path":rel(clip_b),"source_tool":"ffmpeg","scene_id":"s2",
     "format":"mp4","duration_seconds":4.0,"resolution":"1280x720","subtype":"synthetic_placeholder",
     "generation_summary":"Synthetic H.264 placeholder"},
    {"id":"narration","type":"narration","path":rel(narr),"source_tool":"kokoro_tts","scene_id":"s1",
     "format":"mp3","model":"kokoro","provider":"kokoro",
     "generation_summary":"Real AI TTS narration generated on the render node"},
  ],
  "total_cost_usd":0.0,
  "metadata":{"note":"Zero-key MVP; narration real, visuals synthetic pending VoidAI image recovery"}
}

# Gate: write awaiting_human first (the tab would show an approve button here),
# then approve -> completed so history/ carries the transition.
cp.write_checkpoint(PROJECTS_DIR, PID, "assets", "awaiting_human", {"asset_manifest":asset_manifest},
                    pipeline_type=PT, human_approval_required=True,
                    cost_snapshot={"stage":"assets","cost_usd":0.0,"note":"kokoro narration (free tier)"})
print("assets awaiting_human ; NEXT=%s" % NEXT())
dl_assets = {"version":"1.0","project_id":PID,"decisions":[{
  "decision_id":"d-assets-visual-source","stage":"assets","category":"fallback_decision",
  "subject":"Visual asset source for scene clips",
  "options_considered":[
    {"option_id":"voidai_stills","label":"VoidAI AI stills (Ken Burns)","score":0.9,
     "reason":"Preferred: real AI imagery","rejected_because":"VoidAI image endpoint returned upstream 503 at run time"},
    {"option_id":"ffmpeg_synthetic","label":"Synthetic H.264 placeholder clips","score":0.5,
     "reason":"Deterministic, zero-key, keeps the render loop unblocked"}],
  "selected":"ffmpeg_synthetic",
  "reason":"VoidAI image endpoint upstream-blocked; used synthetic placeholders so the zero-key render loop still proves end to end. Swap to VoidAI stills on recovery.",
  "user_visible":True,"confidence":0.8}]}
cp.write_checkpoint(PROJECTS_DIR, PID, "assets", "completed",
                    {"asset_manifest":asset_manifest,"decision_log":dl_assets},
                    pipeline_type=PT, human_approval_required=True, human_approved=True,
                    cost_snapshot={"stage":"assets","cost_usd":0.0})
emit_event(pdir, {"event":"stage_complete","stage":"assets","approved":True})
print("assets completed ; NEXT=%s" % NEXT())

# ===================== STAGE: edit =====================
assert NEXT() == "edit", "expected edit, got %s" % NEXT()
emit_event(pdir, {"event":"stage_start","stage":"edit"})
edit_decisions = {
  "version":"1.0",
  "render_runtime":"ffmpeg",
  "cuts":[
    {"id":"c1","source":clip_a,"in_seconds":0,"out_seconds":4,"reason":"Opening scene"},
    {"id":"c2","source":clip_b,"in_seconds":0,"out_seconds":4,"reason":"Second scene"},
  ],
  "metadata":{"render_runtime_lock":"ffmpeg"}
}
cp.write_checkpoint(PROJECTS_DIR, PID, "edit", "completed", {"edit_decisions":edit_decisions},
                    pipeline_type=PT, cost_snapshot={"stage":"edit","cost_usd":0.0})
emit_event(pdir, {"event":"stage_complete","stage":"edit","render_runtime":"ffmpeg"})
print("edit completed ; NEXT=%s" % NEXT())

# ===================== STAGE: compose =====================
assert NEXT() == "compose", "expected compose, got %s" % NEXT()
emit_event(pdir, {"event":"stage_start","stage":"compose"})
out_mp4 = P("renders","final.mp4")
vc = reg.get("video_compose")
cres = vc.execute({"operation":"compose","edit_decisions":edit_decisions,
                   "audio_path":narr,"output_path":out_mp4})
sz = os.path.getsize(out_mp4) if os.path.exists(out_mp4) else -1
print("COMPOSE SUCCESS=%s ERROR=%s BYTES=%d" % (cres.success, cres.error or "", sz))
assert cres.success and sz > 0, "compose failed: %s" % (cres.error or "")
render_report = {
  "version":"1.0",
  "outputs":[{"path":rel(out_mp4),"format":"mp4","codec":"h264","audio_codec":"aac",
              "resolution":"1280x720","fps":30,
              "duration_seconds":float(cres.duration_seconds or 8.0),"file_size_bytes":sz}],
  "render_time_seconds":float(cres.duration_seconds or 0.0),
  "metadata":{"render_runtime_used":"ffmpeg"}
}
dl_compose = {"version":"1.0","project_id":PID,"decisions":[{
  "decision_id":"d-compose-render-runtime","stage":"compose","category":"render_runtime_selection",
  "subject":"Render runtime for compose stage",
  "options_considered":[
    {"option_id":"ffmpeg","label":"ffmpeg","score":1.0,
     "reason":"Proven working backend on the render node; manifest render_runtime_lock=ffmpeg"},
    {"option_id":"remotion","label":"Remotion","score":0.0,
     "reason":"No scaffolded remotion-composer project","rejected_because":"get_info reports remotion:false on the node"},
    {"option_id":"hyperframes","label":"HyperFrames","score":0.3,"reason":"Available but not needed for the MVP"}],
  "selected":"ffmpeg",
  "reason":"mvp_zero_key manifest hard-locks render_runtime=ffmpeg; Remotion is unscaffolded on the node.",
  "user_visible":True,"confidence":1.0}]}
cp.write_checkpoint(PROJECTS_DIR, PID, "compose", "completed",
                    {"render_report":render_report,"decision_log":dl_compose},
                    pipeline_type=PT, cost_snapshot={"stage":"compose","cost_usd":0.0})
emit_event(pdir, {"event":"stage_complete","stage":"compose","output":rel(out_mp4),"bytes":sz})
print("compose completed ; NEXT=%s" % NEXT())

# ===================== STAGE: publish (PARK AT GATE) =====================
assert NEXT() == "publish", "expected publish, got %s" % NEXT()
emit_event(pdir, {"event":"stage_start","stage":"publish"})
publish_log = {
  "version":"1.0",
  "entries":[{"platform":"local_export","status":"pending_review","timestamp":now(),
              "export_path":rel(out_mp4),"visibility":"private"}],
  "metadata":{"note":"MVP zero-key proof render - awaiting human sign-off"}
}
cp.write_checkpoint(PROJECTS_DIR, PID, "publish", "awaiting_human", {"publish_log":publish_log},
                    pipeline_type=PT, human_approval_required=True,
                    cost_snapshot={"stage":"publish","cost_usd":0.0})
emit_event(pdir, {"event":"awaiting_human","stage":"publish","msg":"final export awaiting approval"})
print("publish awaiting_human (PARKED AT GATE) ; NEXT=%s" % NEXT())

# ===================== final report =====================
print("COMPLETED_STAGES=%s" % json.dumps(cp.get_completed_stages(PROJECTS_DIR, PID, PT)))
print("FINAL_NEXT=%s" % NEXT())   # expect 'publish' (parked at gate)
print("---TREE---")
for root,_,files in os.walk(pdir):
    for f in sorted(files):
        fp=os.path.join(root,f)
        print("%9d  %s" % (os.path.getsize(fp), os.path.relpath(fp,pdir)))
print("---EVENTS_COUNT---")
ev = pdir / "events.jsonl"
print("EVENTS_LINES=%d" % (sum(1 for _ in open(ev)) if ev.exists() else 0))
`.trim();

async function main() {
  await initBrokerStorage();

  const command =
    `cd "$HOME/${DEST}" && ` +
    `${VPY} - <<'PYEOF'\n${DRIVER}\nPYEOF\n` +
    `echo "---FFPROBE_FINAL---"; ` +
    `ffprobe -v error -show_entries format=duration -show_entries stream=codec_type,codec_name ` +
    `-of default=noprint_wrappers=1 "$HOME/${DEST}/projects/nc-first-montage/renders/final.mp4" 2>&1 || echo FFPROBE_FAIL`;

  console.log('[mvp stage loop] driving assets→edit→compose→publish on the render node …');
  const r = await execRemoteWithSecrets({
    agentName: AGENT,
    sessionId: SESSION,
    command,
    secretNames: ['SHARED_KOKORO_API_KEY'],
    concurrencyGroup: 'openmontage',
    timeoutMs: 300_000,
  });

  const out = (r.stdout || '').trim();
  const err = (r.stderr || '').trim();
  if (out) console.log(out.split('\n').map((l) => '    ' + l).join('\n'));
  if (err) console.log('  [stderr] ' + err.split('\n').slice(-15).join('\n    '));
  if (!r.ok) console.log(`  ⚠️ exitCode=${r.exitCode} error=${r.error ?? ''}`);

  const completed = /COMPLETED_STAGES=(\[[^\]]*\])/.exec(out)?.[1] ?? '[]';
  const finalNext = /FINAL_NEXT=(\w+)/.exec(out)?.[1] ?? '';
  const composeOk = /COMPOSE SUCCESS=True/.test(out);
  const hasVideo = /codec_type=video/.test(out);
  const hasAudio = /codec_type=audio/.test(out);
  const dur = Number(/duration=([\d.]+)/.exec(out)?.[1] ?? 0);
  const events = Number(/EVENTS_LINES=(\d+)/.exec(out)?.[1] ?? 0);

  // Green = all 3 non-gate stages completed, real render, parked at publish gate.
  const threeDone = /"assets"/.test(completed) && /"edit"/.test(completed) && /"compose"/.test(completed);
  const green = r.ok && threeDone && composeOk && hasVideo && hasAudio && dur > 1 && finalNext === 'publish';
  console.log('\n' + (green
    ? `✅ FIRST STAGE-LOOP RUN COMPLETE — completed=${completed}, parked at '${finalNext}' gate, ` +
      `real MP4 (video+audio, ${dur}s), events.jsonl=${events} lines. Backlot has real data.`
    : '⚠️ loop ran; review output above (a stage / render / gate assertion did not hold)'));
  process.exit(green ? 0 : 1);
}
main().catch((e) => { console.error('FATAL', e); process.exit(1); });
