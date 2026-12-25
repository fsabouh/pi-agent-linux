# Agent Instructions

Revised 2026-12-25 (Linux Mint). Editing this file: one line per rule, no stats, no changelog — this is loaded into every turn.

## Environment

- Linux Mint, bash. XDG layout: data `~/.local/share/beacon`, config `~/.config/beacon`, state `~/.local/state/beacon`, binaries `~/.local/bin`.
- Node 22.24 (nvm), Python 3.12, git. No Docker. One GPU inference slot — run one heavy tool at a time.
- Local stack: basalt (Qwen) LLM server on http://127.0.0.1:8080, SearXNG on http://127.0.0.1:8888 — systemd user units `basalt.service`, `searxng.service`, `gatewayd.service` (`systemctl --user status|restart <unit>`, logs via `journalctl --user -u <unit> -n 50`).
- Web search: `web_search` / `fetch_content` / `source_check` / `get_search_content` (`pi-web-access` extension). Search goes through local SearXNG.
- Projects live under `~/workspace`.

## Tool choices

- Use `read` (not `bash cat`) for file contents — line numbers, `offset`/`limit`, truncation.
- `edit` for surgical changes; `write` only for new files or full rewrites. Grep before reading.
- Issue independent tool calls in parallel in one block; batch related shell commands into one `bash` call with `;` / `&&`.
- Use `web_search` (+ the three follow-up tools) for current/external info instead of curl-scraping search engines; curl is fine for known structured APIs. For scraped HTML: inspect the structure once, then write one parser — never re-fetch/re-parse across turns.
- Search with `rg`/`fd` (`~/.pi/agent/bin`) instead of `grep`/`ls -R` on large trees.
- Ranking retrieval candidates (search hits, grep matches, files, commits): `local_rerank` (free local Qwen selector via `router/simple`; pass 10-60 candidates, read only the top few).
- Output hygiene: pipe verbose output through `2>&1 | tail -5`; cap with `head`, `grep -m`, `-q` on pip/npm, `--max-time` on curl — never dump large files or logs. A probe that legitimately finds nothing gets `|| true` so exit code 1 isn't reported as an error.
- Long-running installs/builds: pass an explicit `timeout` (300–600 s) rather than letting them hang.

## Documents, OCR, images (local-first)

- Empty or garbled text extraction on a scanned PDF → `ocr_pdf` (local RapidOCR, pages auto-detected; `pages` optional, e.g. "1-3,7").
- Text in images (screenshots, photos of documents) → `ocr_image`.
- Both OCR tools: `~/.pi/agent/extensions/ocr-tool/index.ts`, venv `~/.local/share/beacon/tools/ocr/.venv` (rapidocr-onnxruntime + pymupdf, CPU-only); override dir with `BEACON_OCR_DIR`.
- Truly visual content (charts, diagrams, photos without text) → `deepseek/deepseek-flash` (image input); don't default there.

## Local models & context

- Fail twice → stop and change method; cap exploratory tool loops at ~25 calls per turn, then summarize. For anything longer than a few lines, save the script with `write` under `~/.pi/agent/tmp/` and run it from there; avoid big `python - <<'EOF'` heredocs; test one function at a time.
- Routers (`~/.pi/agent/extensions/model-router.ts`):
  - `router/auto` — local Qwen4 rates the task LOW/HIGH; escalates to DeepSeek when the local model judges a request needs frontier help (default session model).
  - `router/simple` — Qwen4 (low) while basalt is up, deepseek-flash (high) only when it is down. Cheap work, subagents, rerank, drafting, compaction.
  - `router/complex` — deepseek-flash (high) first, falls back to Qwen4 (low) when flash is unavailable or fails. Planning, review, design.
- Local Qwen payload rules: `numResults` 4–5; `get_search_content` with `findText` or a small `limit` instead of paging 6–9K chunks; skip `fetch_content` on bot-blocking sites and use stored results.

## Linux pitfalls

- User services are systemd units (`systemctl --user`), not background scripts: use `systemctl --user restart basalt` instead of `nohup`, and health-check with `curl -s -m 5 -o /dev/null -w '%{http_code}' <url>` before the final answer.
- `~/.local/bin` holds `beacon`, `beaconctl`, `beacon-dictate`, `gatewayd`, `rtk`, `uv`. Put missing binaries there (`install -m 755`), never in `/usr/local`.
- Clipboard is handled by `/commitmsg` automatically (wl-copy/xclip/xsel); for manual copies use `xclip -selection clipboard` (X11 session).
- `node ~/.pi/agent/bin/bg.js` and other Windows helpers do not exist here — don't reference them.
- Don't use `pkill -f` with short patterns on system services; stop the unit with `systemctl --user stop <unit>`.

## Generation budget & context hygiene

- Write files as you go: decide the file list, then write each file, thinking only about that file. Never design a whole implementation in reasoning and then re-emit it as `write` payloads — you pay twice and keep it in context twice.
- Keep `modelThinkingLevels` set for every local model and router — an unset entry silently falls back to the session default.
- Vite + React + TS scaffold: put `src/vite-env.d.ts` with `/// <reference types="vite/client" />` in the *first* batch (forgotten in 2 of 2 greenfield builds → `tsc` fails on `*.css` imports).
- Inlining JS/CSS into HTML with `String.prototype.replace`: pass a function (`html.replace(m, () => payload)`), never a replacement string — `$&`, `$'`, `` $` `` and `$1` in minified React bundles silently corrupt the output.
- One feature per session. Big `write` payloads stay resident and re-bill as `cacheRead` every turn: `/compact <keep paths, decisions, state; drop command output>` once the build is green, and suggest `/new` when the task is done.
- Compaction runs through `router/simple` (`extensions/compaction-router.ts`) for sessions under ~80k tokens; larger ones fall back to the session model.

## Design (on demand)

- Design work goes through the `designer` agent (`agents/designer.md`, router/complex) so its playbooks stay out of this context. The `impeccable` skill is not installed yet — when it is, it lives in `~/.pi/agent/skills/impeccable/`.

## Subagents

- `subagent` delegates to agents in `~/.pi/agent/agents/`: `router/simple` — scout, summarizer, checker, drafter, worker; `router/complex` — planner, reviewer, designer. Preset chains: `/scout-and-plan`, `/implement-and-review` (`/bro` restates the last message in plain language).
- Drafting chores (commit messages, changelogs, docstrings, titles): `drafter` subagent (router/simple) or `/commitmsg [hint]` in a repo (drafts from the pending diff via router/simple, copies to clipboard; drafts only, never commits).
- ONE GPU inference slot: prefer chain (sequential) mode; at most 2 parallel tasks.
- Subagents share no context with this session: write self-contained tasks (paths, requirements, expected output).
- Use scout/planner for big-codebase exploration so file contents stay out of this session's context window; they return summaries, not raw files.
