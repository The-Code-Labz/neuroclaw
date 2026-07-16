---
name: openmontage-sachi-stage-loop-procedure
description: How Sachi (the orchestrator) drives an OpenMontage project stage-by-stage to its next human-approval gate, via openmontage_exec, with self-contained per-stage Python and native checkpoint resume. Use when assigned an "Advance montage <pid> to next gate" task.
---

# OpenMontage Sachi stage-loop procedure

You (Sachi) ARE the orchestrator — OpenMontage has NO single-shot render call.
You drive one **gate segment** at a time: read the project's current stage, author
each stage's content, execute it on the render node via the `openmontage_exec`
tool, checkpoint the result, and **END YOUR TURN the moment you hit an
`awaiting_human` gate**. Do NOT self-approve — a human approves in the Studio ›
Backlot tab, which auto-re-triggers you to resume.

## The ONE rule that makes this work: every exec is a fresh process

Each `openmontage_exec` call is a brand-new `python -c` process. **Nothing survives
between calls** — no variables, no ToolRegistry instance, no paths. So EVERY
`python_code` you send MUST be fully self-contained:
- Re-`import` and `ToolRegistry().discover("tools")` every time you need a tool.
- Re-derive ALL paths/dicts from `cp.read_checkpoint(...)` of prior stages —
  never assume a value from a previous call still exists.
- Re-pass `secrets` on EVERY exec that needs them (the `secrets` arg is per-call).

## Step 0 — read the project state

From your task you have the `project_id` (pid) and the brief. First read where the
pipeline is. Call `openmontage_exec` with:

```python
import sys, json
sys.path.insert(0, '.')
from lib import checkpoint as cp
from lib.paths import PROJECTS_DIR
pid = "<PID>"        # from your task
pt  = "mvp_zero_key" # or the project's pipeline_type
bp  = PROJECTS_DIR / pid / "brief.txt"
print("BRIEF="+ (bp.read_text() if bp.exists() else ""))
print("NEXT="+ str(cp.get_next_stage(PROJECTS_DIR, pid, pt)))
print("DONE="+ json.dumps(cp.get_completed_stages(PROJECTS_DIR, pid, pt)))
print("OVERRIDES="+ json.dumps(cp.get_project_overrides(pid) or {}))
print("STAGES="+ json.dumps(cp.get_pipeline_stages(pt)))
```

`NEXT` tells you which stage to run. Loop from there. `OVERRIDES` may contain
`image_provider`, `image_model`, `tts_voice` etc. — apply them at the assets stage.

## The gate model (mvp_zero_key)

`mvp_zero_key` = 4 tool-exec stages: **assets → edit → compose → publish**, and it
**gates `assets` AND `publish`**. `write_checkpoint` HARD-BLOCKS writing
`status="completed"` on a gated stage unless `human_approved=True`. You cannot pass
that yourself. So the run is TWO segments:

- **Segment 1:** run `assets`, write it `awaiting_human`, **END TURN.**
- (human approves in Backlot → you are re-triggered)
- **Segment 2:** run `edit` → `compose` → `publish` `awaiting_human`, **END TURN** (parked).

`get_next_stage()` re-derives from checkpoints on every fresh call, so a resumed
turn automatically continues at the right stage.

## STAGE: assets (author, apply overrides, park at gate)

Author the asset manifest. Generate narration with `kokoro_tts` (real). For visuals,
use `image_selector`/`voidai_image` if available; **if VoidAI image is upstream-blocked,
fall back to synthetic ffmpeg placeholders and RECORD that honestly in decision_log**
(do NOT fake real stills). Apply overrides: pass `preferred_provider`/`model` to the
image tool and `voice`/`voice_id` to `kokoro_tts` when set.

Send this as `openmontage_exec` with ALL provider keys so the image chain can run:
`secrets:["SHARED_KOKORO_API_KEY","SHARED_KIE_API_KEY","SHARED_FAL_API_KEY","SHARED_VOIDAI_BG_KEY"]`
(KIE is primary, fal the fallback, VoidAI the last resort — each shim reads its own key):

```python
import sys, os, json, subprocess, datetime
sys.path.insert(0, '.')
from pathlib import Path
from lib.paths import PROJECTS_DIR
from lib import checkpoint as cp
from lib.events import emit_event
from tools.tool_registry import ToolRegistry

pid = "<PID>"; pt = "mvp_zero_key"
pdir = PROJECTS_DIR / pid
def P(*p): return str(pdir.joinpath(*p))
def rel(p): return os.path.relpath(p, pdir)
reg = ToolRegistry(); reg.discover("tools")
ov = cp.get_project_overrides(pid) or {}

emit_event(pdir, {"event":"stage_start","stage":"assets","driver":"sachi"})
clip_a, clip_b, narr = P("assets","video","clip_a.mp4"), P("assets","video","clip_b.mp4"), P("assets","audio","narration.mp3")

# --- narration (real AI TTS; honor voice override) ---
kt = reg.get("kokoro_tts")
kargs = {"text":"<YOUR NARRATION AUTHORED FROM THE BRIEF>","output_path":narr}
if ov.get("tts_voice"): kargs["voice"] = ov["tts_voice"]
kres = kt.execute(kargs)
assert kres.success and os.path.exists(narr), "kokoro failed: %s" % (kres.error or "")

# --- visuals: real stills via KIE (primary) -> fal (fallback) -> VoidAI (last resort) ---
# The manifest tools_available order IS the chain. kie_image/fal_image/voidai_image
# each write a STILL PNG to output_path; compose needs VIDEO clips, so every real
# still is ffmpeg-converted to a 4s Ken-Burns clip. Synthetic testsrc is ONLY the
# last resort when every provider fails — that is a failure signal, not a default.
still_a, still_b = P("assets","img","still_a.png"), P("assets","img","still_b.png")
Path(still_a).parent.mkdir(parents=True, exist_ok=True)
prompts = {"still_a":"<SCENE 1 STILL PROMPT authored from the brief>",
           "still_b":"<SCENE 2 STILL PROMPT authored from the brief>"}

# Default chain KIE->fal->VoidAI; an image_provider override pins its tool first.
chain = ["kie_image","fal_image","voidai_image"]
if ov.get("image_provider"):
    ptool = ov["image_provider"] if ov["image_provider"].endswith("_image") else ov["image_provider"]+"_image"
    chain = [ptool] + [c for c in chain if c != ptool]

def _available(t):
    return t is not None and not str(getattr(t, "status", "")).upper().endswith("UNAVAILABLE")

def gen_still(prompt, out_png):
    """Try each provider in chain order; return the tool name that wrote a real still, else None."""
    for tname in chain:
        tool = reg.get(tname)
        if not _available(tool): continue
        args = {"prompt":prompt, "output_path":out_png, "aspect_ratio":"16:9"}
        if ov.get("image_model"): args["model"] = ov["image_model"]
        try:
            r = tool.execute(args)
            if r.success and os.path.exists(out_png) and os.path.getsize(out_png) > 0:
                return tname
        except Exception:
            continue
    return None

def still_to_clip(still_png, clip_mp4):
    subprocess.run(["ffmpeg","-y","-loop","1","-i",still_png,"-t","4","-r","30",
      "-vf","scale=1280:720:force_original_aspect_ratio=increase,crop=1280:720,"
            "zoompan=z='min(zoom+0.0008,1.15)':d=120:s=1280x720:fps=30",
      "-pix_fmt","yuv420p","-c:v","libx264",clip_mp4,"-loglevel","error"], check=True)

prov_a = gen_still(prompts["still_a"], still_a)
prov_b = gen_still(prompts["still_b"], still_b)
if prov_a and prov_b:
    still_to_clip(still_a, clip_a); still_to_clip(still_b, clip_b)
    src_a = prov_a.replace("_image",""); src_b = prov_b.replace("_image","")
    visual_source = src_a if src_a == src_b else src_a + "+" + src_b
else:
    src_a = src_b = "ffmpeg"; visual_source = "ffmpeg_synthetic"
    subprocess.run(["ffmpeg","-y","-f","lavfi","-i","testsrc=size=1280x720:duration=4:rate=30","-pix_fmt","yuv420p","-c:v","libx264",clip_a,"-loglevel","error"], check=True)
    subprocess.run(["ffmpeg","-y","-f","lavfi","-i","smptebars=size=1280x720:duration=4:rate=30","-pix_fmt","yuv420p","-c:v","libx264",clip_b,"-loglevel","error"], check=True)

asset_manifest = {"version":"1.0","assets":[
  {"id":"clip_a","type":"video","path":rel(clip_a),"source_tool":src_a,"scene_id":"s1","format":"mp4","duration_seconds":4.0,"resolution":"1280x720"},
  {"id":"clip_b","type":"video","path":rel(clip_b),"source_tool":src_b,"scene_id":"s2","format":"mp4","duration_seconds":4.0,"resolution":"1280x720"},
  {"id":"narration","type":"narration","path":rel(narr),"source_tool":"kokoro_tts","scene_id":"s1","format":"mp3","model":"kokoro","provider":"kokoro","voice":ov.get("tts_voice","default")},
], "total_cost_usd":0.0, "metadata":{"visual_source":visual_source,"overrides_applied":ov}}

# DETERMINISTIC decision_id (re-runs dedupe, never duplicate)
dl = {"version":"1.0","project_id":pid,"decisions":[{
  "decision_id":"d-assets-visual-source","stage":"assets","category":"fallback_decision",
  "subject":"Visual asset source","selected":visual_source,
  "reason":"Used %s. Provider chain KIE(primary)->fal->VoidAI(last resort); synthetic ffmpeg placeholders ONLY when every provider failed (recorded honestly as a failure signal)." % visual_source,
  "user_visible":True,"confidence":0.8}]}

# Write awaiting_human (Backlot shows an approve button here) — then END YOUR TURN.
cp.write_checkpoint(PROJECTS_DIR, pid, "assets", "awaiting_human",
                    {"asset_manifest":asset_manifest,"decision_log":dl},
                    pipeline_type=pt, human_approval_required=True,
                    cost_snapshot={"stage":"assets","cost_usd":0.0})
emit_event(pdir, {"event":"awaiting_human","stage":"assets","msg":"assets ready for review"})
print("ASSETS_PARKED next=%s" % cp.get_next_stage(PROJECTS_DIR, pid, pt))
```

After this exec succeeds: **report to the user that assets are ready for approval in
Backlot and END YOUR TURN.** Do not run edit.

## Segment 2 (after approval): edit → compose → publish

When re-triggered, run Step 0 again (NEXT will be `edit`). Then run edit, compose,
publish — each a self-contained exec that RE-READS prior checkpoints:

```python
import sys, os, json, datetime
sys.path.insert(0, '.')
from pathlib import Path
from lib.paths import PROJECTS_DIR
from lib import checkpoint as cp
from lib.events import emit_event
from tools.tool_registry import ToolRegistry
pid="<PID>"; pt="mvp_zero_key"; pdir=PROJECTS_DIR/pid
def P(*p): return str(pdir.joinpath(*p))
def rel(p): return os.path.relpath(p, pdir)
def now(): return datetime.datetime.now(datetime.timezone.utc).isoformat()
reg=ToolRegistry(); reg.discover("tools")

# RE-DERIVE from the assets checkpoint — nothing survived from segment 1.
am = cp.read_checkpoint(PROJECTS_DIR, pid, "assets")["artifacts"]["asset_manifest"]
byid = {a["id"]:a for a in am["assets"]}
clip_a=P(byid["clip_a"]["path"]); clip_b=P(byid["clip_b"]["path"]); narr=P(byid["narration"]["path"])

# --- edit ---
if cp.get_next_stage(PROJECTS_DIR, pid, pt) == "edit":
    ed={"version":"1.0","render_runtime":"ffmpeg","cuts":[
        {"id":"c1","source":clip_a,"in_seconds":0,"out_seconds":4,"reason":"Opening"},
        {"id":"c2","source":clip_b,"in_seconds":0,"out_seconds":4,"reason":"Second"}],
        "metadata":{"render_runtime_lock":"ffmpeg"}}
    cp.write_checkpoint(PROJECTS_DIR, pid, "edit", "completed", {"edit_decisions":ed}, pipeline_type=pt, cost_snapshot={"stage":"edit","cost_usd":0.0})
    emit_event(pdir, {"event":"stage_complete","stage":"edit"})

# --- compose (real ffmpeg render) ---
if cp.get_next_stage(PROJECTS_DIR, pid, pt) == "compose":
    ed = cp.read_checkpoint(PROJECTS_DIR, pid, "edit")["artifacts"]["edit_decisions"]
    out=P("renders","final.mp4"); vc=reg.get("video_compose")
    cres=vc.execute({"operation":"compose","edit_decisions":ed,"audio_path":narr,"output_path":out})
    sz=os.path.getsize(out) if os.path.exists(out) else -1
    assert cres.success and sz>0, "compose failed: %s" % (cres.error or "")
    rr={"version":"1.0","outputs":[{"path":rel(out),"format":"mp4","codec":"h264","audio_codec":"aac","resolution":"1280x720","fps":30,"duration_seconds":float(cres.duration_seconds or 8.0),"file_size_bytes":sz}],"render_time_seconds":float(cres.duration_seconds or 0.0),"metadata":{"render_runtime_used":"ffmpeg"}}
    dl={"version":"1.0","project_id":pid,"decisions":[{"decision_id":"d-compose-render-runtime","stage":"compose","category":"render_runtime_selection","subject":"Render runtime","selected":"ffmpeg","reason":"manifest hard-locks render_runtime=ffmpeg; Remotion unscaffolded.","user_visible":True,"confidence":1.0}]}
    cp.write_checkpoint(PROJECTS_DIR, pid, "compose", "completed", {"render_report":rr,"decision_log":dl}, pipeline_type=pt, cost_snapshot={"stage":"compose","cost_usd":0.0})
    emit_event(pdir, {"event":"stage_complete","stage":"compose","bytes":sz})

# --- publish (PARK at gate; status MUST be 'pending_review' not 'pending') ---
if cp.get_next_stage(PROJECTS_DIR, pid, pt) == "publish":
    out=P("renders","final.mp4")
    pl={"version":"1.0","entries":[{"platform":"local_export","status":"pending_review","timestamp":now(),"export_path":rel(out),"visibility":"private"}],"metadata":{"note":"awaiting human sign-off"}}
    cp.write_checkpoint(PROJECTS_DIR, pid, "publish", "awaiting_human", {"publish_log":pl}, pipeline_type=pt, human_approval_required=True, cost_snapshot={"stage":"publish","cost_usd":0.0})
    emit_event(pdir, {"event":"awaiting_human","stage":"publish","msg":"final export awaiting approval"})
print("SEGMENT2_DONE next=%s" % cp.get_next_stage(PROJECTS_DIR, pid, pt))
```

After this: **report that the render is done and parked at the publish gate for final
sign-off, and END YOUR TURN.**

## Banked gotchas (do not relearn the hard way)
- `publish_log.status` MUST be `pending_review` (enum), never `pending`.
- `decision_log.json` only writes from a `decision_log` ARTIFACT, not `cost_snapshot`.
- Use **deterministic `decision_id`s** (`d-assets-visual-source`, `d-compose-render-runtime`) — `_merge_decision_log` dedupes only by id; fresh ids silently duplicate.
- `events.jsonl` has NO dedup — don't re-emit the same stage_start on a resume.
- `openmontage_exec` truncates stdout tails — read state via targeted `cat`/`read_checkpoint`, never full-tree dumps.
- NEVER write `status="completed"` on assets/publish yourself — that is the human's job via Backlot. End your turn at the gate.
