# Voice Provider Usage for OpenMontage (NeuroClaw)

> How to honor a project-level narration-voice override for the assets stage.
> Kokoro is the NeuroClaw montage TTS default; Piper is the offline fallback.

## Project-level voice override

At the **start of the assets stage**, read `project.json`
(`PROJECTS_DIR/<project_id>/project.json`) and inspect its `overrides` block:

```json
"overrides": { "tts_voice": "am_michael", "tts_provider": "kokoro" }
```

If `tts_voice` is set, pass it on the narration call so the operator's chosen
voice is used instead of the default `af_heart`:

- Direct `kokoro_tts` call → pass `voice = overrides.tts_voice`.
- Via `tts_selector` → pass `voice_id = overrides.tts_voice` (the selector's
  schema key). **Either key works** — `kokoro_tts` accepts `voice`/`voice_id`
  (and `model`/`model_id`) as aliases, so the override is honored on both the
  direct-call and selector-passthrough paths.
- `tts_provider` (optional) selects the TTS provider; default/absent = `kokoro`.
- `tts_model` (optional) is an opaque passthrough.

## Verify it was honored

`kokoro_tts` echoes the applied voice back in `result.data.voice` (and
`result.model`). After narration, compare the requested `tts_voice` to the
returned `voice`. If they differ (e.g. a bogus voice id fell back to `af_heart`),
record a `fallback_decision` in the decision log so the Backlot audit reflects it
— do NOT silently narrate in the wrong voice.

If no `overrides.tts_voice` is set, use the pipeline default (`af_heart`).
