# 🎨 Image Generation

> Local text-to-image generation runs on [stable-diffusion.cpp](https://github.com/leejet/stable-diffusion.cpp)'s
> `sd-server`, exposed as an OpenAI-compatible image API (`POST /v1/images/generations`) on port `8001` through
> `sd-manager`. Exactly one image model is resident at a time; the CLI switches models and decides whether image
> generation shares the GPUs with the LLMs or gets one to itself.

**Related:** [Models](models.md#-text-to-image-models) · [GPU power & VRAM](gpu-management.md) ·
[LLM serving](llm.md) · [Operations](operations.md)

---

## ⚙️ Configuration

Models are defined in `models/t2i.config.json` (schema in `models/t2i.schema.json`); the catalog is listed in
[Models](models.md#-text-to-image-models).

| Field        | Meaning                                                                                                                               |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| `components` | Weight files the model needs: diffusion, optional unconditional diffusion, LLM text encoder, VAE — each model lists only what it uses |
| `args`       | _(optional)_ Extra `sd-server` flags for per-model defaults: sampling (`--cfg-scale`, `--steps`) and `--diffusion-fa`                 |

Both models ship a single diffusion model (the `uncond` role remains for models with a separate unconditional one) and
share the same Qwen3-VL-8B encoder file, so it is downloaded once and `remove` keeps it while the other model needs it.
`load` writes `args` to `SD_CPP_MODEL_ARGS` in `.env`, so tuning switches with the model.

Flash attention (`--diffusion-fa`) is opt-in per model for the same reason: it lowers peak VRAM, but `Qwen-Image-2.1`
rendered oversaturated, oversharpened images with malformed details (paws, mouths) with it at CFG 6 / 20 steps. Its
entry now runs CFG 4 / 40 steps without flash attention, the combination that fixed it; which change mattered most is
not isolated yet. `Ideogram-4.6` keeps `--diffusion-fa`.

> [!TIP]
> Ideogram 4.6 accepts plain-text prompts, but gives its best results with **structured JSON captions** — see its
> [prompting guide](https://github.com/ideogram-oss/ideogram4.6/blob/main/docs/prompting.md). The `ideogram4-prompt`
> agent skill (`.agents/skills/ideogram4-prompt/SKILL.md`) generates valid JSON captions from natural language, but
> needs a sufficiently capable chat model to drive it. Ideogram 4.6 samples 12 Euler steps at CFG 1 (the `args` in its
> catalog entry), so it needs no unconditional model.

## 🎛️ Management

```bash
./bin/panther-minor models t2i list|download|remove <model>   # Components (-f forces re-download)
./bin/panther-minor models t2i load [-e] <model>              # Serve it (-e dedicates a GPU)
./bin/panther-minor models t2i unload                         # Stop sd-server, return dedicated GPUs to the LLMs
```

`sd-server` loads exactly **one** model per process, so `load` rewrites the active-model variables in `.env`
(`SD_CPP_MODEL`, `SD_CPP_DIFFUSION_MODEL`, `SD_CPP_UNCOND_DIFFUSION_MODEL`, `SD_CPP_LLM`, `SD_CPP_VAE`,
`SD_CPP_MODEL_ARGS`) and recreates the container — switching never leaves two models in VRAM.

### GPU assignment

| Mode             | Command                      | LLM GPUs (`ROCM_VISIBLE_DEVICES`) | `sd-server` GPU             |
| ---------------- | ---------------------------- | --------------------------------- | --------------------------- |
| Shared (default) | `models t2i load <model>`    | unchanged                         | `SD_VISIBLE_DEVICES`        |
| Exclusive        | `models t2i load -e <model>` | `LLAMA_CPP_GPUS_SHARED`           | `SD_VISIBLE_DEVICES`, alone |
| Back to LLMs     | `models t2i unload`          | `LLAMA_CPP_GPUS_STANDALONE`       | stopped                     |

By default `load` only swaps the model, leaving GPU assignment untouched so the LLMs keep all GPUs — the right mode for
the [everyday workflow](#everyday-chat-with-occasional-images-no-gpu-switching). For
[heavy image sessions](#heavy-image-sessions-dedicate-a-gpu), `load --exclusive` shrinks the LLMs from
`LLAMA_CPP_GPUS_STANDALONE` to `LLAMA_CPP_GPUS_SHARED`, freeing `SD_VISIBLE_DEVICES` for `sd-server` alone; `unload`
restores it. Both recreate `llama-cpp`, so resident LLMs reload lazily — switch modes per session, not per image.

All four variables live in `.env` (documented in `.env.example`) and default to a two-GPU box; edit them to match your
topology.

### Upgrading from `Ideogram-4`

`update` keeps `.env`, so an existing install still points at `Ideogram-4` and the old `SD_CPP_REF`, which cannot load
`Ideogram-4.6`. Switch over in this order:

1. Set `SD_CPP_REF` in `.env` to the value in `.env.example`, then rebuild:
   `./bin/panther-minor cluster build stable-diffusion-cpp`.
2. `./bin/panther-minor models t2i download Ideogram-4.6` — answer **no** to any prune prompt until step 3 is done
   (`models llm download|remove` and `models t2i remove` ask too): `.env` still points at the `Ideogram-4` files, and
   they are your way back if the new build fails. The command then prints `Aborted.`, but the download is complete.
3. `./bin/panther-minor models t2i load Ideogram-4.6` and generate one image.
4. Only then reclaim the ~10.6 GiB of `Ideogram-4` files: `./bin/panther-minor models prune`.

Until step 4, going back is `update` to the previous release, the old `SD_CPP_REF=master-1106-532d2c1` in `.env`,
`cluster build` and `models t2i load Ideogram-4`.

## 🖼️ Open WebUI integration

Open WebUI talks to `sd-manager` (`IMAGES_OPENAI_API_BASE_URL`) at `IMAGE_SIZE=1024x1024`. Switching models is
entirely a CLI operation: `sd-server` ignores the model id in the request, so **Open WebUI needs no changes**.

- Leave its image model field at `default`.
- Never touch the admin image settings.
- Treat `IMAGE_GENERATION_MODEL` as a label — the Images panel lists only the loaded model, all `sd-server` reports.

## 🧭 Recommended workflows

LLMs and image generation share the same GPUs, so running heavyweight models of both kinds at once contends for VRAM.
`sd-server` always runs on `SD_VISIBLE_DEVICES` (GPU 1), which also hosts the pinned `Qwen3-Embedding-0.6B` and
`Qwen3.5-2B` (~5.8 GiB together). Pick the workflow that matches your session.

```mermaid
flowchart TD
    A[Image session] --> B{Chat model?}
    B -->|Qwen3.5-2B or Qwen3.8-27B| C[Everyday: models t2i load]
    B -->|Qwen4-35B-A3B or Qwen3.8-Flash-Next| D[Heavy: models t2i load --exclusive]
    A --> E{Many images?}
    E -->|yes| D
    D --> F[Done: models t2i unload]
```

### Image model footprint

Measured on GPU 1 at 1024×1024, weights offloaded to RAM between generations:

| Image model               | Weights (RAM) | Peak VRAM, GPU to itself |   Generation |
| ------------------------- | ------------: | -----------------------: | -----------: |
| `Qwen-Image-2.1` (Q8_0)³  |      12.1 GiB |                  8.6 GiB |         77 s |
| `Ideogram-4.6` (Q8_0)²    |       ~14 GiB |             not measured | not measured |
| `Ideogram-4` (Q4_0)¹      |      15.0 GiB |                 10.7 GiB |         88 s |
| `Qwen-Image-2512` (Q8_0)¹ |      25.0 GiB |                 21.3 GiB |        196 s |

¹ Replaced (by `Ideogram-4.6` and `Qwen-Image-2.1`); kept for comparison. `Qwen-Image-2512` ran 40 steps, weights
summed from its files. The other measured weights are `sd-server`'s own totals.

² Summed from the file sizes, not measured: one 9.4 GiB Q8_0 diffusion model replaces `Ideogram-4`'s two Q4_0 ones
(2 × 5.3 GiB), and it samples 12 steps at CFG 1 (one prediction per step) instead of 20 with CFG. Expect a faster
image (fewer steps, one prediction each) but a higher peak (9.4 GiB of diffusion weights on the GPU instead of 5.3);
one generation on GPU 1 replaces this row.

³ Stale: peak VRAM and time were measured at the old 20 steps with `--diffusion-fa`. Now 40 steps without flash
attention, so expect roughly twice the time and a higher peak; weights in RAM are unchanged. One generation on GPU 1
replaces these figures, and the `Qwen-Image-2.1` timings in the table below are stale the same way.

When the image GPU has less free VRAM than the peak, `sd-server` degrades instead of failing: it streams the diffusion
weights in segments and tiles the VAE decode. At ~2 GiB free it cannot fit a segment and returns HTTP 500 at once; the
LLMs keep serving. Measured with the pinned small models resident, at the previous chat quants (`Qwen3.8-27B`
`UD-Q6_K_XL`, `Qwen3.8-Flash-Next` `UD-Q4_K_XL`); the current quants should leave GPU 1 3-4 GiB more free (computed
from the GGUF headers, not measured):

| Large chat model     | GPU 1 used before image | `Qwen-Image-2.1`           | `Ideogram-4`²                     |
| -------------------- | ----------------------: | -------------------------- | --------------------------------- |
| `Qwen3.8-27B`        |                25.3 GiB | ✅ 85 s (segmented, tiled) | ✅ 111 s (segmented, tiled)       |
| `Qwen4-35B-A3B`¹     |      ~21 GiB (computed) | ✅ (computed)              | ✅ (computed)                     |
| `Qwen3.8-Flash-Next` |                31.8 GiB | ❌ HTTP 500                | ❌ (less room than Qwen4-35B-A3B) |

¹ Computed, not measured: the predecessor `Qwen3.6-35B-A3B` (36.4 GiB file) put ~60% of its weights on GPU 1
under the same `split-mode = layer` + `n-gpu-layers = auto` (30.2 GiB measured, pinned small models and KV
included). Scaled to the 23.0 GiB `UD-Q4_K_XL` main file that is ~21 GiB used, ~10 GiB free on GPU 1 - the
segmented/tiled regime like the 27B row, until measured. The 10.7 GiB IQ4_NL engram stays on host/SSD and never
enters VRAM. One `rocm-smi` reading after the first Q4 load replaces this estimate.

² Measured with the replaced `Ideogram-4`; `Ideogram-4.6` is not measured yet. Its larger Q8_0 diffusion model
leaves less headroom, so expect more segmenting next to the large chat models until it is.

Load the chat model **before** generating, as the everyday flow does anyway: a large LLM loaded while `sd-server`
holds its peak finds that VRAM taken.

### Everyday: chat with occasional images (no GPU switching)

Load an image model once (`./bin/panther-minor models t2i load <model>`) and leave GPU assignment alone — no
reassignment, no restarts, no cleanup, and `stable-diffusion.cpp` holds VRAM only while producing an image. The chat
model's only role is **authoring the prompt**, so match it to the loaded image model:

| Loaded image model | Prompting                  | Recommended chat model        | Why                                                                                                                  |
| ------------------ | -------------------------- | ----------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `Qwen-Image-2.1`   | Plain text                 | `Qwen3.5-2B` to `Qwen3.8-27B` | Any co-resident model can write a plain prompt; a larger one writes richer descriptions                              |
| `Ideogram-4.6`     | Plain text or JSON caption | `Qwen3.5-2B` to `Qwen3.8-27B` | Any co-resident model can write a plain prompt; only the JSON-caption skill (`ideogram4-prompt`) needs `Qwen3.8-27B` |

### Heavy image sessions: dedicate a GPU

For many images, or a pairing the shared GPUs cannot fit — **`Qwen3.8-Flash-Next` next to any
image model** — give image generation a GPU of its own. Next to `Qwen3.8-27B` it also avoids segmented streaming and
tiling, which cost +10% (`Qwen-Image-2.1`) to +26% (`Ideogram-4`, before 4.6) per image. See
[GPU assignment](#gpu-assignment) for the mechanics.

```bash
./bin/panther-minor models t2i load --exclusive <model>   # LLMs shrink onto their own GPU(s), sd-server gets a dedicated one
./bin/panther-minor models t2i unload                     # Done: sd-server stops, all GPUs return to the LLMs
```

---

## ❓ FAQ

### Image generation returns HTTP 500. Why?

The image GPU has under ~2 GiB free, usually because `Qwen3.8-Flash-Next`
fills it. Use `models t2i load --exclusive <model>`, or switch to `Qwen3.8-27B` or smaller.

### Every request returns HTTP 403 "Request origin is not allowed". Why?

`sd-server` rejects a `Host` it does not recognize, and `sd-manager` reaches it as `stable-diffusion-cpp:8000`.
`entrypoint.sh` allowlists that host with `--cors-origins`; keep it in step with `SD_SERVER_URL` in
`docker-compose.yml`. The container healthcheck probes the same host, so a missing allowlist shows as `unhealthy` in
`cluster status`. Browser requests that send an `Origin` header are still refused: the API is meant for
server-side clients such as Open WebUI.

### Do I need to change Open WebUI after switching image models?

No. `sd-server` ignores the requested model id; leave the image model field at `default`.

### Why can only one image model be loaded?

`sd-server` loads exactly one model per process. `load` swaps it by recreating the container.

### Does Ideogram 4.6 need JSON prompts?

No. It accepts plain text like `Qwen-Image-2.1`; per its prompting guide, a structured JSON caption gives finer control
over layout, text and style. The `ideogram4-prompt` skill writes one, driven by `Qwen3.8-27B`.

### Does an idle image model hold VRAM?

No. `sd-server` offloads weights to RAM between generations and only holds VRAM while producing an image — see
[GPU power & VRAM](gpu-management.md#-image-generation-vram).

### Why did my chat model reload after `--exclusive` or `unload`?

Both recreate `llama-cpp` with a different GPU set, so resident LLMs reload lazily on the next request. Switch modes
per session, not per image.
