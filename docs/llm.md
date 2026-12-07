# 🦙 LLM Serving

> `llama-cpp` runs `llama-server` in router mode: every model is a preset in `llama-cpp/preset.ini`, loaded on
> demand and served under one OpenAI-compatible API behind `llama-manager`. This page covers presets, weight
> placement, measurement, speculative decoding, multi-GPU split modes and per-request reasoning control.

**Related:** [Models](models.md) · [GPU power & VRAM](gpu-management.md) · [Coding harnesses](harnesses.md) ·
[Monitoring](monitoring.md) · [`tune-preset` skill](../.agents/skills/tune-preset/SKILL.md)

---

## ⚙️ Configuration

Models are defined in `models/llm.config.json` (schema in `models/llm.schema.json`) and served through
`llama-cpp/preset.ini` [presets](https://github.com/ggml-org/llama.cpp/tree/master/tools/server#model-presets), with
`llama-cpp` in [router mode](https://github.com/ggml-org/llama.cpp/tree/master/tools/server#using-multiple-models). A
model's **`components`** are its weight files — main weight first, then extras like `mmproj-*` vision encoders or
`mtp-*` draft models.

| Layer               | Where                    | Scope                                                                      |
| ------------------- | ------------------------ | -------------------------------------------------------------------------- |
| Weights             | `models/llm.config.json` | Which files to download per model                                          |
| Per-model runtime   | `llama-cpp/preset.ini`   | Context, cache types, placement, sampling, reasoning, speculative decoding |
| Server-wide runtime | `.env` (`LLAMA_CPP_*`)   | Batch sizes, RAM cache, max resident models, parallel slots                |
| Large-model list    | `llama-cpp/models.js`    | Models `llama-manager` arbitrates VRAM for                                 |

### Quant choice

The Qwen models run Unsloth Dynamic V3.1 quants
([benchmarks](https://unsloth.ai/docs/basics/dynamic-3.0-ggufs/dynamic-3.1-ggufs)), picked by recovered accuracy
against BF16 rather than by bit width:

| Model                | Quant        | Size     | Why                                                                                                                                                                                               |
| -------------------- | ------------ | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Qwen3.8-27B`        | `UD-Q4_K_XL` | 16.4 GiB | ~99.5% average coding recovery; `UD-Q6_K_XL` (23.6 GiB) was never re-cut for V3.1, and dense decode streams every byte                                                                            |
| `Qwen4-35B-A3B`      | `UD-Q4_K_XL` | 34.6 GiB | 95.0% (94.8% at `UD-Q8_K_XL`, 95.3% BF16), within noise; the 23.0 GiB main file leaves ~40 GiB of the 63.7 for KV and image generation; the 20B n-gram table (10.7 GiB, IQ4_NL) stays on host/SSD |
| `Qwen3.8-Flash-Next` | `UD-IQ3_XXS` | 77.9 GiB | 99.9% average recovery over 12 benchmarks; experts shrink from 1.465 to 0.72-1.04 GiB per block, so fewer bytes stream from host RAM                                                              |

Unsloth benchmarked at `xhigh` reasoning; the presets serve `medium`.

### Weight placement

Most models fit VRAM whole; only `n-gpu-layers` matters. One tensor set is deliberately kept off the GPUs:
`Qwen4-35B-A3B`'s 20B n-gram table (the "engram", the last split file) is pinned to host memory with lazy SSD
reads — `override-tensor = per_layer_token_embd=CPU` and `lazy-mode = on`, like Flash-Next's table but read from
the page cache on demand. That needs llama.cpp v1.1.1+ (Qwen4 support, [ggml-org/llama.cpp#33626](https://github.com/ggml-org/llama.cpp/pull/33626));
with it, the 23.0 GiB of main weights fit VRAM whole, so `n-gpu-layers = auto` still holds. A model larger than
total VRAM (`Qwen3.8-Flash-Next` at `UD-IQ3_XXS` is 77.9 GiB against 2x 31.86 GiB) needs manual placement:

| Knob               | Effect                                                                              |
| ------------------ | ----------------------------------------------------------------------------------- |
| `n-cpu-moe = N`    | Keeps the first N blocks' experts in system RAM                                     |
| `moe-cache-mib`    | GPU LRU cache for those host experts — see [MoE expert cache](#moe-expert-cache)    |
| `tensor-split`     | Balances the remaining layers across cards                                          |
| `load-mode = none` | "No special loading mode" — mmap stays on, so most of the process stays file-backed |

Tune by measurement, not arithmetic, and note that small models pinned to a `main-gpu` shift the balance while
resident, since the manager only arbitrates _large_ models.

> [!WARNING]
> **`tensor-split` divides by layer count, not bytes.** `llama-model.cpp` assigns layer `il` to a device via
> `il / (n_layer + 1)` against the normalized split, ignoring per-layer weight, and `n-cpu-moe` makes the
> first N layers nearly weightless. So a balanced-looking split isn't: `52,48` put nineteen empty layers on
> one card and twenty-two heavy ones plus the output head on the other, overflowing it. Count heavy blocks.

### Host memory protection

The host-resident weights are file-backed page cache, so any other workload on the box (CI runners, the Devbox) can
push them out under memory pressure, and decode slows sharply until they page back in. `llama-cpp` therefore runs in
its own top-level systemd slice, `llm.slice` (`cgroup_parent` in `docker-compose.yml`), which `setup memory` gives
`MemoryLow=96G`: the kernel reclaims everything else first.

- **96G** covers `Qwen3.8-Flash-Next`'s host share — 40 expert blocks (38.5 GiB at `UD-IQ3_XXS`) plus the 26.82 GiB
  n-gram table, ~65 GiB — plus `LLAMA_CPP_CACHE_RAM` (8 GiB), with headroom left from `UD-Q4_K_XL` (40 × 1.465 GiB,
  ~86 GiB). Its process measured 66 GiB RSS right after a load at `UD-Q4_K_XL`, before decode had touched every
  expert. Protection only covers memory actually charged to the slice, so a smaller model costs nothing.
- **Not `mem_reservation`.** Docker maps it to `memory.low` on the container's scope, but `memory.low` takes effect only
  up to the ancestors' protection, and `system.slice`, where containers land by default, has none.
- **Pages are charged to whoever first read them.** Weights already cached before the switch (a download, an earlier
  container) stay charged elsewhere and unprotected until reclaimed once; from the next read on they belong to
  `llm.slice`. Pages of a recreated container stay in the slice.
- Without the slice unit (a host that never ran `setup memory`), systemd creates `llm.slice` on demand with no
  protection; everything else works as before.

## 🎛️ Management

```bash
./bin/panther-minor models llm load <preset>      # Load into llama-server
./bin/panther-minor models llm unload <preset>    # Free its VRAM
./bin/panther-minor models llm bench <preset>     # Measure decode/prefill, append to models/bench.log
```

`load`/`unload`/`bench` take a **preset name** from `llama-cpp/preset.ini`; `download`/`remove` take a model name
([Models](models.md#-managing-weights)). Presets map 1:1 to models, and thinking is a per-request switch, so changing
reasoning mode never reloads weights. Requests for an unloaded preset also load it on demand.

## 📏 Benchmarking

Throughput ramps for ~7 requests after a model becomes resident, and each `llama-server` process settles into one of
several discrete throughput modes per load. `bench` therefore defaults to `--warmups 8`, and every preset comparison
needs `--loads 3`:

```bash
./bin/panther-minor models llm bench --loads 3 --tokens 512 Qwen3.8-Flash-Next
```

Results append to `models/bench.log`; the procedure, pitfalls and per-knob guidance live in the
[`tune-preset` skill](../.agents/skills/tune-preset/SKILL.md).

> [!TIP]
> **Neither host CPU nor DRAM bandwidth binds MoE decode at this kind of placement.** Cutting generation to 2
> pinned cores (2.6x less host compute _and_ bandwidth) cost 7.5%, a co-runner eating all remaining DRAM
> bandwidth cost 0.4%, and halving DIMM count for a higher rated clock changed nothing. Faster RAM does not
> pay, and `n-cpu-moe` can be _raised_ to free VRAM cheaply. Flips for a dense model resident in RAM.

### Placement cost model

Sweeping one placement knob at a time yields a linear cost model — for `Qwen3.8-Flash-Next` at `UD-Q4_K_XL`,
`ms/pass = 54.0 + 1.60 * n-cpu-moe` (R² = 0.975).

- The **slope** is just bytes — 1.60 ms/block is what those experts cost at the DRAM ceiling this box actually
  reaches (45.3 GiB/s, measured; a single core already gets 37.3 GiB/s), so there is no per-block handoff overhead
  hiding in it. `UD-IQ3_XXS` blocks are 0.72-1.04 GiB instead of 1.465, so the slope shrinks with them.
- The **intercept** is only the fit extrapolated to `n-cpu-moe = 0`; it is not the same quantity as the bare pass
  measured at `n-cpu-moe = 28` (which still streams 28 blocks), so don't read the two as cross-confirming.

What matters for procurement is that only the slope term is bandwidth-exposed: +20% DRAM bandwidth is capped at
**≤7.5%** end to end, which is why the two physical memory experiments came back flat.

### MoE expert cache

`moe-cache-mib` (llama.cpp v0.7.0+, [ggml-org/llama.cpp#29887](https://github.com/ggml-org/llama.cpp/pull/29887))
runs the `n-cpu-moe` layers on the GPU for batches of ≤32 tokens — decode and MTP verify — from an LRU cache of their
experts, uploading only misses over PCIe. Larger batches (prefill) keep the regular path. The cache sits only on the
GPU that owns the host-expert layers under `tensor-split`, and `split-mode = tensor` refuses it.

A small cache is a net loss; it pays only once it holds a large share of the host experts. So rather than squeezing
it into leftover VRAM, `Qwen3.8-Flash-Next` empties every GPU 0 block (`n-cpu-moe = 40`) and gives that VRAM to the
cache. Measured at `UD-Q4_K_XL` on v0.7.0 with MTP only (`--spec-default` ngram off — see below), `--loads 3`, 0%
spread:

| `n-cpu-moe` | `moe-cache-mib` | Decode t/s | Prefill t/s |
| ----------: | --------------: | ---------: | ----------: |
|          27 |               — |       28.3 |         345 |
|          27 |            1024 |       21.0 |         339 |
|          31 |            6656 |       32.2 |         322 |
|          40 |       **18432** |   **42.3** |         296 |
|          40 |           20480 |       45.0 |         310 |

18432 is the production value: +50% decode for −14% prefill. At `UD-IQ3_XXS` the same 18432 MiB holds ~47% of the
host experts instead of ~30%; the placement was carried over unchanged. v0.7.0 alone is slightly slower than v0.6.0 at the old
placement — 28.3 vs 30.0 t/s, with greedy MTP acceptance down from 80.9% to 71.8% — so the net gain over the previous
release is +41%. The gain holds at long context: at 20480, an 85K-token prompt decoded at 31.5 t/s with 462 t/s prefill.

> [!CAUTION]
> **Keep GPU 0 to Flash-Next alone.** On a full GPU, amdgpu does not fail a new allocation; it evicts resident VRAM
> to system RAM. 20480 left GPU 0 ~0.5 GB free, so when Qwen3.5-2B loaded its vision projector there (the default
> device, regardless of `main-gpu`), Flash-Next fell from 40 to 4 t/s decode and from 495 to 52 t/s prefill, with
> nothing in the logs. Side kicks with an `mmproj` need `mmproj-device = ROCm1`, and 18432 leaves ~2.6 GB of slack.
> Signs: `amd-smi process` shows a second process on GPU 0, `/sys/class/drm/card0/device/mem_info_gtt_used` jumps
> from tens of MiB to ~20 GiB, or — if the co-tenant loaded first — Flash-Next logs `cudaMalloc failed: out of
memory` at load and then runs degraded.

> [!WARNING]
> **`bench` overstates speculative decode.** `--spec-default` (in `llama-cpp/entrypoint.sh`) adds `ngram-mod`
> alongside each preset's `draft-mtp`, and the bench repeats one greedy prompt, so after the first runs the
> n-gram drafter replays earlier outputs. With it on, the old placement read 79.5 t/s on v0.6.0 (99.6% acceptance)
> and 39.1 t/s on v0.7.0, and the cached one 70.6 t/s. Compare MTP-only numbers like the ones above; production
> `bench.log` lines carry the replay.

### Context length

> [!WARNING]
> **Benchmark at the context length you work at.** Short-prompt numbers flatter these models badly.

Measured on `Qwen3.8-Flash-Next` at batch 1, with a per-line nonce so `--cache-reuse` cannot match KV chunks between
runs:

| Prompt length | Plain token (`spec-type = none`) | MTP acceptance | Decode with MTP | MTP gain | Prefill (uncached) | First token |
| ------------: | -------------------------------: | -------------: | --------------: | -------: | -----------------: | ----------: |
|     50 tokens |                          54.6 ms |            70% |        23.4 t/s |     +30% |                  — |           — |
|           40K |                          69.4 ms |            45% |        16.4 t/s |   +13.5% |            343 t/s |      ~2 min |
|           85K |                          81.8 ms |            34% |        13.6 t/s |   +11.5% |            265 t/s |      ~5 min |

Per-token cost grows near-linearly at **~0.35 ms per 1K** of context, and MTP acceptance decays independently over the
same span; the two compound. MTP still pays at every length, but its margin narrows, so depth and drafter decisions
made at short context do not transfer upward.

## ⚡ Speculative decoding

Most ⚡️ models use an **MTP head**: one extra dense layer sharing the base model's embeddings, run in-graph, and
Unsloth ships a single `Q4_0` quant per model — nothing to choose.

`Qwen3.8-Flash-Next` is the exception, with a **full MoE block** (512 experts) shipped separately under `MTP/` in six
variants. The stack uses the self-contained `Q8_0` (3.85 GiB). The `shared-` variants are 1.27 GiB smaller because
they borrow the target's `token_embd`/`output.weight`, but only the `unslothai/llama.cpp#144` fork could load them:
upstream requires `token_embd` in the head and has no cross-GGUF borrowing, so they fail with
`token_embd.weight not found`. The head inherits the target's `tensor-split` and lands on the last slot, GPU 1.
Offloading experts to make room for it is structurally sound: a verify pass reads them **once** but settles ~2.5
tokens, so `n-cpu-moe` hurts _less_ under speculation than without it.

Skip MTP for concurrent serving (0.81-0.87x at concurrency 8), and confirm the head actually runs via
`timings.draft_n` / `draft_n_accepted`.

Priced in isolation on `Qwen3.8-Flash-Next` by flipping `spec-type` between `draft-mtp` and `none` in one session, the
head was worth **+30.6%** at the production sampler — 54.6 → 42.0 ms/token, or 18.3 → 23.9 t/s. In per-pass terms a
speculative pass costs ~39 ms more than a plain token (93.9 vs 54.6) and returns ~1.25 extra tokens. Splitting that
39 ms between the two draft forwards and the wider verify batch requires a model rather than a measurement, so treat
any finer breakdown as estimated. A spec-off pass is strikingly repeatable (σ ≈ 0.1 ms/token), so nearly all
run-to-run spread in speculative throughput is acceptance, not the machine. These and every other MTP figure on this
page were measured on the `unslothai/llama.cpp#144` fork with the `shared-Q8_0` head at `n-cpu-moe = 28`; the current
placement and its measured speed are in [MoE expert cache](#moe-expert-cache).

> [!IMPORTANT]
> **MTP for `qwen4exp` needs `llama.cpp` v0.6.0 or newer** ([ggml-org/llama.cpp#29761](https://github.com/ggml-org/llama.cpp/pull/29761));
> older mainline builds drop the head and silently ignore `spec-draft-model`. The main shards are
> unaffected, but Unsloth re-cut the self-contained heads for it on 2026-10-05 — a cached
> `MTP/mtp-Qwen3.8-Flash-Next-Q8_0.gguf` from before that date must be re-downloaded.

### Draft depth

`spec-draft-n-max` sets tokens proposed per round. Acceptance decays geometrically, so the optimum is where the
marginal accepted token stops paying for its draft-and-sample cycle — and it is **sampler-dependent**: greedy accepts
far more than the `temp = 1.0` these presets serve. Depth stays at **2**.

Compare depths **structurally**, not on tok/s: acceptance swings 35-75% between otherwise identical runs, so tok/s
needs impractically many samples to separate neighbouring depths (depth 2 vs 3 differs by 1.8 t/s against σ = 1.7).
Per-pass cost and tokens-per-pass are far tighter — over 6 runs on one load each, depth 3 cost **+19.8%** per pass to
settle only **+9.9%** more tokens. Read that as indicative rather than decisive: one load per arm sits inside the
per-process mode spread described above, and an earlier 3-load comparison put depth 2 vs 3 at a wash. Depth 4 was also
a single-load result (−7% t/s) but sat at the bottom of the observed acceptance range.

Always measure at the sampler you serve — the [`tune-preset` skill](../.agents/skills/tune-preset/SKILL.md) has the
worked example and the metrics endpoint.

## 🧮 GPU split mode

`split-mode` spreads a model over GPUs, and the choice is not free on ROCm.

| Mode     | Placement                      | Best for                          | Costs                                                                                                                                                                           |
| -------- | ------------------------------ | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tensor` | Every layer sliced across GPUs | **Dense** models (fastest decode) | All-reduce per row-parallel projection; silently disables backend (GPU) sampling (dragging `spec-draft-n-max` down) and `llama_params_fit`, so placement must be pinned by hand |
| `layer`  | Whole layers per GPU           | Sparse MoE, uneven topologies     | Slower dense decode; no all-reduce                                                                                                                                              |
| `none`   | Single GPU (`main-gpu`)        | Small models                      | —                                                                                                                                                                               |

> [!WARNING]
> `tensor`'s all-reduce needs RCCL, whose bundled "internal" implementation is CUDA-only. A build missing
> `-DGGML_HIP_RCCL=ON` falls back to a slower meta backend, worth ~20% of the forward pass on `Qwen3.8-27B`. The
> `iommu=pt` and `pcie_aspm=off` kernel parameters matter for the same path ([Installation](installation.md)).

## 💭 Reasoning control

Presets pin `reasoning` explicitly, since `auto` inherits the template default; `Qwen3.5-2B` pins `off` because Open
WebUI drives it as the task model for titles, tags and query rewriting, which must never think.

Per-request switches, in order of preference:

| Switch                                                       | Behavior                                                                                                                                                                                                                                          |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `chat_template_kwargs: { "enable_thinking": true \| false }` | Works both directions regardless of preset; sent by the [harness presets](harnesses.md)                                                                                                                                                           |
| `chat_template_kwargs: { "reasoning_effort": … }`            | Qwen3.8 models take `low`/`medium`/`xhigh` (`high` folds into `xhigh`, unknown values raise). On `Qwen3.8-27B`, `"none"` disables thinking only while `reasoning = auto`; `reasoning = on` ignores it and leaks raw `<think>` tags into `content` |
| `reasoning_budget_tokens: N`                                 | Caps the trace; only `N > 0` is honoured                                                                                                                                                                                                          |

Traces arrive in `message.reasoning_content` (streamed as `delta.reasoning_content`). Large models default
`preserve_thinking` to true, so presets set `reasoning-preserve = off` — prefer that flag over hand-written
`chat-template-kwargs`, which breaks silently if a template renames its variable. It only drops closed-turn traces, so
tool-calling chains retain full reasoning.

**In Open WebUI:** type `none` into _Chat Controls → Advanced Params → reasoning_effort_, or add a Workspace Model
with `chat_template_kwargs: {"enable_thinking": false}`.

## 🌍 Language coverage

Qwen3 models are strongest in English and Chinese and weaker in minor languages — an upstream post-training tradeoff:
quantization, `q8_0` KV cache and the MTP drafter were each measured and none contributes. In heavily inflected
languages greedy output is clean and only _sampled_ choice degrades, each divergence committing the clause to
case/gender/number/aspect agreement. Lower `temp` to `0.6`-`0.7` and add a native-speaker system prompt forbidding
script mixing, per model via a Workspace Model.

---

## ❓ FAQ

### Why does the same preset benchmark differently after a reload?

Each `llama-server` process settles into one of several discrete throughput modes per load. Compare presets with
`--loads 3` (median of per-load medians), never a single load.

### My `tensor-split` looks balanced but one GPU runs out of memory. Why?

The split is by layer count, not bytes, and `n-cpu-moe` empties the leading layers. Count the heavy blocks on each card.

### How do I turn thinking off for one request?

Send `chat_template_kwargs: {"enable_thinking": false}`. It works regardless of the preset's `reasoning` setting.

### Why are answers in my language sometimes ungrammatical?

An upstream training tradeoff that shows under sampling. Lower `temp` to `0.6`-`0.7` and add a native-speaker system
prompt via a Workspace Model.
