# pi-agent-linux

Linux Mint setup for the [pi](https://pi.dev) coding agent (`~/.pi/agent`): routers, agents,
prompts, local extensions, and the local-first stack they rely on.

Mirror of the Windows setup (`fsabouh/pi-agent`), adapted to XDG paths and Linux tooling.
Secrets (`auth.json`, API keys) are **not** in this repo.

## Layout

```
AGENTS.md                 global agent instructions (loaded every turn)
settings.json             defaults, compaction, thinking levels, packages
models.json               providers: basalt (local Qwen4) + deepseek
web-search.json           pi-web-access config (SearXNG local, Jina remote fetch)
agents/                   8 subagent definitions
prompts/                  3 prompt templates
extensions/
  model-router.ts         virtual models router/auto, router/simple, router/complex
  compaction-router.ts    run compaction through router/simple when it fits
  local-rerank/           local_rerank tool (router/simple selector)
  local-draft/            /commitmsg, /cm (router/simple drafting, clipboard)
  subagent/               subagent delegation tool (single/parallel/chain)
  ocr-tool/               ocr_image + ocr_pdf tools (RapidOCR venv)
  pi-rtk-optimizer/       config for the npm pi-rtk-optimizer package
ocr.py                    OCR helper script for ocr-tool (~/.local/share/beacon/tools/ocr)
requirements/ocr.txt      pinned Python deps for the OCR venv
```

## Routers

| virtual model | primary | fallback | used for |
|---|---|---|---|
| `router/auto` | local Qwen4 (low) when task is SIMPLE | deepseek-flash (high) when task is COMPLEX | default session model |
| `router/simple` | Qwen4 (low) while basalt is up | deepseek-flash (high) | scout, worker, checker, drafter, summarizer, rerank, local-draft, compaction |
| `router/complex` | deepseek-flash (high) | Qwen4 (low) when flash fails/has no auth | planner, reviewer, designer |

## Agents

| agent | model |
|---|---|
| scout, worker, checker, drafter, summarizer | `router/simple` |
| planner, reviewer, designer | `router/complex` |

Prompts: `/bro`, `/scout-and-plan`, `/implement-and-review`.

## Install (fresh machine)

```bash
git clone <this repo> ~/workspace/pi-agent-linux
cd ~/workspace/pi-agent-linux
./install.sh
```

`install.sh` symlinks the config into `~/.pi/agent`, installs the pi packages, sets up the OCR
venv, and prints the remaining manual steps (rtk binary, model server, API keys).

### Manual prerequisites

- **pi** (npm global) and **node 22+**.
- **DeepSeek key**: `DEEPSEEK_API_KEY` in the environment, or `pi auth login deepseek`.
- **Jina key** (optional, remote fetch fallback): `JINA_API_KEY`.
- **Local stack** (beacon): basalt LLM server on `http://127.0.0.1:8080/v1` and SearXNG on
  `http://127.0.0.1:8888`, as systemd user units (`basalt.service`, `searxng.service`, `gatewayd.service`)
  or any other launcher; `router/simple` and `router/auto` degrade gracefully if they are down.
- **rtk binary** for `pi-rtk-optimizer`:
  ```bash
  curl -sL -o /tmp/rtk.tar.gz https://github.com/rtk-ai/rtk/releases/download/v1.4.0/rtk-x86_64-unknown-linux-musl.tar.gz
  tar xzf /tmp/rtk.tar.gz -C /tmp rtk && install -m 755 /tmp/rtk ~/.local/bin/rtk
  ```
- **OCR venv** (created by `install.sh`): `~/.local/share/beacon/tools/ocr/.venv` + `ocr.py`
  (override dir with `BEACON_OCR_DIR`).

### Extra binaries used by the Windows setup (not required by pi itself)

`ffmpeg`/`ffprobe`, `pandoc`, `duckdb`, `sculta`, `cloudflared`, `markitdown` — install when needed
(`apt` or pinned release + `install -m 755 ~/.local/bin`). `rg`/`fd` live in `~/.pi/agent/bin`.

### Packages (installed by install.sh)

- `npm:pi-web-access`
- `npm:pi-rtk-optimizer`
- `npm:@dietrichgebert/ponytail`
- `git:github.com/huggingface/oppi@v0.1.0`

## Notes

- Compaction: pi uses the session model by default; `extensions/compaction-router.ts` intercepts
  it and summarizes through `router/simple` for conversations under ~80k tokens, falling back to
  the session model for larger ones.
- Skills are not installed yet (Windows had 13 under `skills/`).
- `/commitmsg` copies via `wl-copy` → `xclip` → `xsel`.
