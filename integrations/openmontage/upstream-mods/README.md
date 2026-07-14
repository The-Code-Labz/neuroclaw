# OpenMontage upstream modifications (NeuroClaw)

These are **NeuroClaw-modified copies of upstream OpenMontage files**, tracked here
for durability because the deploy tree (`/tmp/openmontage`) is an ephemeral,
non-git clone. Paths mirror the upstream tree so they can be overlaid onto a fresh
clone before vendoring to the render node.

| File | Change | Why |
|------|--------|-----|
| `tools/graphics/image_selector.py` | (1) `model` first-class in `input_schema` + passthrough; (2) `_normalize_provider()` maps dashboard ids (`kie_image`) → bare OM providers (`kie`); (3) `provider_override_honored` telemetry on `result.data` | Makes the Backlot image provider+model override actually resolve and be objectively verifiable (else it silently falls back) |
| `lib/checkpoint.py` | `set_project_overrides()` / `get_project_overrides()` — read-merge-write project-level media overrides into `project.json["overrides"]` (image **and** voice, one path) | The single write path the Backlot overrides route and the asset stage share |

The NeuroClaw-authored **provider shims** live in `../providers/` (flat), not here:
`voidai_image.py`, `kie_image.py`, `fal_image.py`, `kokoro_tts.py`.

## Vendoring
`scripts/_vendor_openmontage_delta.ts` uploads the changed files IN PLACE (never
`rm -rf ~/openmontage`, which would delete `~/openmontage/projects` — the Backlot
fixtures). For a full re-clone: overlay `providers/*` into `tools/{graphics,audio}/`
and `upstream-mods/*` over their mirrored paths, then run the full vendor.
