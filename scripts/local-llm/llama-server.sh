#!/usr/bin/env bash
# llama-server launcher for the local GPU box (RTX 3060 12GB + >=32GB RAM).
#
# Build first (CUDA, SM 8.6 — no forks or patches needed on Ampere):
#   git clone https://github.com/ggml-org/llama.cpp && cd llama.cpp
#   cmake -B build -DGGML_CUDA=ON -DCMAKE_CUDA_ARCHITECTURES=86
#   cmake --build build --config Release -j"$(nproc)"
#
# WHY EACH FLAG, because most of these are load-bearing:
#
#  --jinja        Turns tool calling ON. Without it llama-server has NO tool
#                 support at all and never says so — the model just replies in
#                 prose forever. This is the single most important flag here.
#                 With it, a request carrying a `tools` array makes llama.cpp
#                 compile a GBNF grammar from the schemas and constrain the
#                 sampler to it, so the model CANNOT drift into freeform text
#                 where a tool call belongs. That is the whole ballgame.
#
#  --n-cpu-moe    Keeps MoE expert tensors in system RAM and puts only the
#                 always-active layers on the GPU. This is what makes a model
#                 far larger than 12GB VRAM run at all. Lower it (e.g. 20) to
#                 pull some experts back onto the card if VRAM is spare.
#
#  -t             PHYSICAL cores, not logical. Setting this to nproc on an SMT
#                 chip is a measured ~50% throughput loss — threads spin-wait on
#                 each other instead of computing. Default below reads physical
#                 cores; do not "optimise" it upward.
#
#  -ngl 999       Offload every non-expert layer to GPU. Paired with --n-cpu-moe
#                 this is the standard MoE split, not a contradiction.
#
#  -c             Context. Tool schemas alone are ~9.4k tokens with the full core
#                 set (~1.2k with TOOL_RETRIEVAL_ENABLED). Leave headroom for the
#                 system prompt and history on top of that.
#
#  --mlock        Optional. Pins weights so the kernel can't page them out under
#                 memory pressure. Only enable if RAM comfortably exceeds the
#                 model; otherwise it causes the OOM it was meant to prevent.
set -euo pipefail

MODEL="${MODEL:?set MODEL=/path/to/model.gguf}"
LLAMA_BIN="${LLAMA_BIN:-$HOME/llama.cpp/build/bin/llama-server}"
HOST="${HOST:-0.0.0.0}"
PORT="${PORT:-8080}"
CTX="${CTX:-32768}"
NGL="${NGL:-999}"
N_CPU_MOE="${N_CPU_MOE:-999}"
PARALLEL="${PARALLEL:-1}"

# Physical cores. `nproc` reports logical (SMT) CPUs — using it here is the
# single most common local-inference performance mistake.
PHYS_CORES="$(lscpu -p=Core,Socket 2>/dev/null | grep -v '^#' | sort -u | wc -l || true)"
THREADS="${THREADS:-${PHYS_CORES:-4}}"

echo "llama-server: model=$MODEL threads=$THREADS (physical) ctx=$CTX n-cpu-moe=$N_CPU_MOE"

exec "$LLAMA_BIN" \
  --model      "$MODEL" \
  --jinja \
  --host       "$HOST" \
  --port       "$PORT" \
  --ctx-size   "$CTX" \
  --n-gpu-layers "$NGL" \
  --n-cpu-moe  "$N_CPU_MOE" \
  --threads    "$THREADS" \
  --parallel   "$PARALLEL" \
  --flash-attn \
  --cont-batching \
  --metrics \
  --log-timestamps
