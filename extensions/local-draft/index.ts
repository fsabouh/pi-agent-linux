/**
 * local-draft — drafting chores answered through router/simple, no session turn.
 *
 * Command:
 *   /commitmsg [hint]   drafts a commit message from the pending diff (staged, else
 *                       unstaged) of the current repo, in the style of the recent log,
 *                       shows it in the session and copies it to the clipboard.
 *                       Same as /cm.
 *
 * Nothing is committed: it is a draft for you to edit and use. The request goes through
 * the `router/simple` virtual model (temperature 0.2, low thinking) — Qwen4 (free)
 * while the local basalt server is up, deepseek-flash only when it is not — so it does
 * not touch the session model. If router/simple is unavailable it says so and stops.
 */

import { execFileSync, spawnSync } from "node:child_process";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const ROUTER_PROVIDER = process.env.ROUTER_PROVIDER ?? "router";
const ROUTER_ID = process.env.ROUTER_SIMPLE_ID ?? "simple";
const LOCAL_PROVIDER = process.env.ROUTER_QWEN_PROVIDER ?? "basalt";
const LOCAL_MODEL = process.env.ROUTER_QWEN_MODEL ?? "Qwen4-35B-A3B";
const REQUEST_TIMEOUT_MS = 60_000;
const MAX_DIFF = 7000;
const MAX_LOG = 10;

function git(cwd: string, args: string[]): string {
	try {
		return execFileSync("git", args, { cwd, encoding: "utf-8", timeout: 20_000, stdio: ["ignore", "pipe", "pipe"] }).trim();
	} catch {
		return "";
	}
}

function clip(s: string, max: number): string {
	return s.length <= max ? s : `${s.slice(0, max)}\n…[truncated ${s.length - max} chars]`;
}

const SYSTEM =
	"You write git commit messages. Match the repository's existing style shown in the recent log. " +
	"Return ONLY the commit message text — no code fences, no quotes, no preamble. " +
	"Subject line under 72 characters in the imperative mood; add a blank line and 2-4 short body lines " +
	"only when the change spans several things. Describe only what the diff actually does.";

interface DraftResult {
	message?: string;
	error?: string;
	model?: string;
}

async function draftCommitMessage(ctx: ExtensionContext, hint: string): Promise<DraftResult> {
	const cwd = ctx.cwd;
	if (!git(cwd, ["rev-parse", "--is-inside-work-tree"])) return { error: "not a git repository" };
	const staged = git(cwd, ["diff", "--staged"]);
	const unstaged = git(cwd, ["diff"]);
	const status = git(cwd, ["status", "--porcelain"]);
	const diff = staged || unstaged;
	if (!diff && !status) return { error: "nothing to commit (clean tree)" };

	const statArgs = ["diff", "--stat"];
	if (staged) statArgs.push("--staged");
	const stat = git(cwd, statArgs);
	const log = git(cwd, ["log", `-${MAX_LOG}`, "--format=%s"]);
	const branch = git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
	const repo = path.basename(git(cwd, ["rev-parse", "--show-toplevel"]) || cwd);

	const parts = [
		`REPO: ${repo} (branch ${branch || "?"})`,
		"",
		"RECENT COMMIT SUBJECTS (copy this style):",
		log || "(no history)",
		"",
		"CHANGED FILES:",
		stat || status || "(unknown)",
	];
	if (!diff) {
		parts.push("", "(no diff yet — only untracked files)");
	} else {
		parts.push("", "DIFF:", clip(diff, MAX_DIFF));
	}
	if (hint.trim()) parts.push("", `HINT FROM USER: ${clip(hint.trim(), 400)}`);

	const model = ctx.modelRegistry.find(ROUTER_PROVIDER, ROUTER_ID) ?? ctx.modelRegistry.find(LOCAL_PROVIDER, LOCAL_MODEL);
	if (!model) return { error: `${ROUTER_PROVIDER}/${ROUTER_ID} is not in the catalog` };

	const messages = [
		{ role: "system" as const, content: SYSTEM },
		{ role: "user" as const, content: parts.join("\n") },
	];

	let lastError = "";
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			const result = await ctx.modelRegistry
				.streamSimple(model, { messages }, { temperature: 0.2, maxTokens: 300, reasoning: "low", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
				.result();
			if (result.stopReason !== "stop") {
				lastError = `${result.provider}/${result.model} ${result.stopReason ?? "failed"}: ${result.errorMessage ?? "no output"}`;
				continue;
			}
			let text = result.content
				.filter((block) => block.type === "text")
				.map((block) => block.text)
				.join("\n")
				.trim();
			const fence = text.match(/```[a-z]*\s*([\s\S]*?)```/i);
			if (fence) text = fence[1].trim();
			text = text.replace(/^["'`]+|["'`]+$/g, "").trim();
			if (!text) {
				lastError = "empty reply";
				continue;
			}
			return { message: text, model: `${result.provider}/${result.model}` };
		} catch (e) {
			lastError = e instanceof Error ? e.message : String(e);
		}
	}
	return { error: lastError || "no reply" };
}

/** Linux clipboard: Wayland first, then X11 tools. */
function copyToClipboard(text: string): boolean {
	const candidates: { cmd: string; args: string[] }[] = [
		{ cmd: "wl-copy", args: [] },
		{ cmd: "xclip", args: ["-selection", "clipboard"] },
		{ cmd: "xsel", args: ["--clipboard", "--input"] },
	];
	for (const { cmd, args } of candidates) {
		try {
			const r = spawnSync(cmd, args, { input: text, timeout: 5000 });
			if (r.status === 0) return true;
		} catch {
			// tool not installed — try the next one
		}
	}
	return false;
}

async function commitmsg(pi: ExtensionAPI, args: string, ctx: ExtensionContext) {
	const { message, error, model } = await draftCommitMessage(ctx, args ?? "");
	if (!message) {
		ctx.ui.notify(`commitmsg: ${error ?? "failed"} — draft it yourself`, "warning");
		return;
	}
	const copied = copyToClipboard(message);
	pi.sendMessage({ customType: "commitmsg", content: message, display: true }, { triggerTurn: false });
	ctx.ui.notify(
		`commitmsg: drafted by ${model ?? `${ROUTER_PROVIDER}/${ROUTER_ID}`}${copied ? " — copied to clipboard" : ""}. Nothing was committed.`,
		"info",
	);
}

export default function (pi: ExtensionAPI) {
	pi.registerCommand("commitmsg", {
		description: "Draft a commit message for the pending diff with router/simple (copied to clipboard)",
		handler: (args, ctx) => commitmsg(pi, args, ctx),
	});
	pi.registerCommand("cm", {
		description: "Alias for /commitmsg",
		handler: (args, ctx) => commitmsg(pi, args, ctx),
	});
}
