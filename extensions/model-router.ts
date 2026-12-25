/**
 * model-router.ts — two virtual-model routers for Pi.
 *
 * Targets (pinned thinking levels — these always win):
 *   - Qwen4 (local, provider "basalt")            -> thinking level "low"
 *   - deepseek-flash (provider "deepseek")        -> thinking level "high"
 *
 * Registered virtual models (select with /model, or `pi --model router/...`):
 *
 *   router/auto — "Auto"
 *     Every user turn, local Qwen4 rates the task: LOW -> stay on Qwen4 (low),
 *     HIGH -> deepseek-flash (high). If Qwen4 is down or the verdict cannot be
 *     parsed, the turn goes to deepseek-flash (high).
 *
 *   router/simple — "Local first (simple)"
 *     Qwen4 (low) whenever it is reachable; deepseek-flash (high) only when
 *     Qwen4 is unavailable.
 *
 *   router/complex — "Cloud first (complex)"
 *     deepseek-flash (high) by default; falls back to Qwen4 (low) when
 *     deepseek-flash has no credentials, is unreachable, or fails on a retry.
 *
 * Within one turn (tool follow-ups, retries) the router sticks to the physical
 * model that handled the turn, so prompt caches and thinking signatures stay
 * valid. On a retry after a Qwen4 failure it re-probes Qwen4 and upgrades to
 * deepseek-flash (high) if Qwen4 is still down.
 *
 * Selecting Qwen4 or deepseek-flash directly (/model, Ctrl+P) pins the thinking
 * level to low / high respectively; new sessions get the pinned default too.
 * Resumed sessions keep their recorded level.
 *
 * Env overrides:
 *   ROUTER_QWEN_PROVIDER (default "basalt"), ROUTER_QWEN_MODEL (default "Qwen4-35B-A3B"),
 *   ROUTER_HEALTH_URL (default "http://127.0.0.1:8080/v1/models"),
 *   ROUTER_FLASH_PROVIDER (default "deepseek"), ROUTER_FLASH_MODEL (default "deepseek-flash")
 *
 * Usage: /router — status, /router probe — re-check Qwen4 availability now.
 */

import type { Message, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, ModelRoute, ModelRouteRequest } from "@earendil-works/pi-coding-agent";

const QWEN = {
	provider: process.env.ROUTER_QWEN_PROVIDER ?? "basalt",
	id: process.env.ROUTER_QWEN_MODEL ?? "Qwen4-35B-A3B",
	healthUrl: process.env.ROUTER_HEALTH_URL ?? "http://127.0.0.1:8080/v1/models",
	level: "low" as const,
};

const FLASH = {
	provider: process.env.ROUTER_FLASH_PROVIDER ?? "deepseek",
	id: process.env.ROUTER_FLASH_MODEL ?? "deepseek-flash",
	level: "high" as const,
};

/** How long a Qwen4 availability probe result is reused (ms). */
const PROBE_TTL_MS = 15_000;
/** Timeout for the availability probe (ms). */
const PROBE_TIMEOUT_MS = 2_500;
/** Task text slice sent to the classifier (chars). */
const EVAL_MAX_CHARS = 4_000;
/** Token budget for the classifier reply (it only owes us one word). */
const EVAL_MAX_TOKENS = 64;

type Side = "qwen" | "flash";

let probeCache: { at: number; ok: boolean } | undefined;
let lastDecision: { at: number; side: Side; why: string } | undefined;

/**
 * Is local Qwen4 reachable? GET <healthUrl> with a short timeout.
 * Results (including failures) are cached for PROBE_TTL_MS so a dead server
 * is not probed on every request. `force` bypasses the cache.
 */
async function qwenUp(force = false, signal?: AbortSignal): Promise<boolean> {
	if (!force && probeCache && Date.now() - probeCache.at < PROBE_TTL_MS) return probeCache.ok;
	let ok = false;
	try {
		const signals = [AbortSignal.timeout(PROBE_TIMEOUT_MS)];
		if (signal) signals.push(signal);
		const res = await fetch(QWEN.healthUrl, { signal: AbortSignal.any(signals) });
		ok = res.ok;
	} catch {
		ok = false;
	}
	probeCache = { at: Date.now(), ok };
	return ok;
}

function isOurs(model: Model<any> | undefined, side: Side): boolean {
	if (!model) return false;
	const target = side === "qwen" ? QWEN : FLASH;
	return model.provider === target.provider && model.id === target.id;
}

function routeTo(ctx: ExtensionContext, side: Side, why: string): ModelRoute {
	const target = side === "qwen" ? QWEN : FLASH;
	const model = ctx.modelRegistry.find(target.provider, target.id);
	if (!model) throw new Error(`model-router: ${target.provider}/${target.id} is not in the catalog`);
	lastDecision = { at: Date.now(), side, why };
	return { model, thinkingLevel: target.level as ModelThinkingLevel };
}

function lastUserText(messages: readonly Message[]): string {
	const content = messages.filter((message) => message.role === "user").at(-1)?.content ?? "";
	if (typeof content === "string") return content;
	return content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
}

const CLASSIFY_PROMPT = `You are a routing classifier for a coding assistant. Decide whether the USER TASK below is simple or complex software-engineering work.

Reply with exactly one word and nothing else:
LOW - simple work: short factual questions, small isolated edits, typos, lookups, routine or well-understood changes.
HIGH - complex work: multi-file or cross-cutting changes, subtle design decisions, hard debugging, deep multi-step reasoning, large refactors.

USER TASK:
`;

/** Exactly one whole word LOW or HIGH; anything else (both, neither, chatter) is unparseable. */
function parseVerdict(text: string): boolean | undefined {
	const words = text.toUpperCase().split(/[^A-Z]+/).filter(Boolean);
	const hasLow = words.includes("LOW");
	const hasHigh = words.includes("HIGH");
	if (hasLow !== hasHigh) return hasHigh; // true = complex
	return undefined;
}

/**
 * Ask local Qwen4 (thinking level "low", per the pin) to rate the last user task.
 * Returns true = complex, false = simple, undefined = could not evaluate.
 */
async function classifyComplexity(ctx: ExtensionContext, messages: readonly Message[], signal?: AbortSignal): Promise<boolean | undefined> {
	const model = ctx.modelRegistry.find(QWEN.provider, QWEN.id);
	if (!model) return undefined;
	const task = lastUserText(messages).trim();
	if (!task) return undefined;
	try {
		const result = await ctx.modelRegistry.complete(
			model,
			{ messages: [{ role: "user", content: [{ type: "text", text: CLASSIFY_PROMPT + task.slice(0, EVAL_MAX_CHARS) }] }] },
			{ reasoning: QWEN.level, temperature: 0, maxTokens: EVAL_MAX_TOKENS, signal },
		);
		if (result.stopReason !== "stop") return undefined;
		const text = result.content.filter((block) => block.type === "text").map((block) => block.text).join("\n");
		return parseVerdict(text);
	} catch {
		return undefined;
	}
}

/**
 * Keep the turn on the physical model that already handled it (prompt cache,
 * thinking signatures). On a retry whose failed target was Qwen4, re-probe:
 * if Qwen4 is still down, upgrade to deepseek-flash (high) instead.
 */
async function stickyRoute(request: ModelRouteRequest, ctx: ExtensionContext): Promise<ModelRoute | undefined> {
	const target = request.reason === "retry" ? request.failed : request.previous;
	if (!target) return undefined;
	if (isOurs(target.model, "qwen")) {
		if (request.reason === "retry" && !(await qwenUp(true, request.signal))) {
			return routeTo(ctx, "flash", "retry: qwen4 still down, upgraded");
		}
		return { model: target.model, thinkingLevel: target.thinkingLevel ?? (QWEN.level as ModelThinkingLevel) };
	}
	if (isOurs(target.model, "flash")) {
		return { model: target.model, thinkingLevel: target.thinkingLevel ?? (FLASH.level as ModelThinkingLevel) };
	}
	return undefined;
}

/** router/auto: Qwen4 rates each new user turn; anything but a clean LOW goes to flash. */
async function routeComplexity(request: ModelRouteRequest, ctx: ExtensionContext): Promise<ModelRoute> {
	if (request.reason !== "user") {
		const stick = await stickyRoute(request, ctx);
		if (stick) return stick;
		if (request.reason === "direct") return routeTo(ctx, "flash", "direct request, no prior turn");
	}
	if (!(await qwenUp(false, request.signal))) {
		return routeTo(ctx, "flash", "qwen4 unreachable");
	}
	const complex = await classifyComplexity(ctx, request.messages, request.signal);
	if (complex === false) return routeTo(ctx, "qwen", "qwen4 rated task LOW");
	if (complex === true) return routeTo(ctx, "flash", "qwen4 rated task HIGH");
	return routeTo(ctx, "flash", "qwen4 could not evaluate, defaulting to cloud");
}

/** router/simple: Qwen4 (low) while it is up, flash (high) only when it is not. */
async function routeFallback(request: ModelRouteRequest, ctx: ExtensionContext): Promise<ModelRoute> {
	if (request.reason !== "user") {
		const stick = await stickyRoute(request, ctx);
		if (stick) return stick;
	}
	const up = await qwenUp(false, request.signal);
	return up ? routeTo(ctx, "qwen", "qwen4 available") : routeTo(ctx, "flash", "qwen4 unavailable, upgraded");
}

/** router/complex: flash (high) by default, falling back to Qwen4 (low) when flash is unavailable or fails. */
async function routeComplex(request: ModelRouteRequest, ctx: ExtensionContext): Promise<ModelRoute> {
	if (request.reason === "retry") {
		if (isOurs(request.failed?.model, "flash")) {
			// flash just failed: fall back to Qwen4 if it is up, otherwise retry flash.
			if (await qwenUp(false, request.signal)) return routeTo(ctx, "qwen", "retry: flash failed, fell back to qwen4");
			return routeTo(ctx, "flash", "retry: flash failed, qwen4 unreachable");
		}
		if (isOurs(request.failed?.model, "qwen")) return routeTo(ctx, "flash", "retry: qwen4 failed, back to flash");
	}
	if (request.reason !== "user") {
		const stick = await stickyRoute(request, ctx);
		if (stick) return stick;
	}
	const flash = ctx.modelRegistry.find(FLASH.provider, FLASH.id);
	if (!flash || !ctx.modelRegistry.hasConfiguredAuth(flash)) {
		if (await qwenUp(false, request.signal)) return routeTo(ctx, "qwen", "flash unavailable, fell back to qwen4");
		return routeTo(ctx, "flash", "flash unavailable, qwen4 unreachable too");
	}
	return routeTo(ctx, "flash", "complex: flash (high)");
}

export default function (pi: ExtensionAPI) {
	pi.registerVirtualModel({
		provider: "router",
		id: "auto",
		name: "Auto",
		thinkingLevels: ["off"],
		// Shown before the first response; the routed physical model's limits take over afterwards.
		contextWindow: 131_072,
		maxTokens: 32_768,
		route: (request, ctx) => routeComplexity(request, ctx),
	});

	pi.registerVirtualModel({
		provider: "router",
		id: "simple",
		name: "Local first (simple)",
		thinkingLevels: ["off"],
		contextWindow: 131_072,
		maxTokens: 32_768,
		route: (request, ctx) => routeFallback(request, ctx),
	});

	pi.registerVirtualModel({
		provider: "router",
		id: "complex",
		name: "Cloud first (complex)",
		thinkingLevels: ["off"],
		contextWindow: 1_048_576,
		maxTokens: 65_536,
		route: (request, ctx) => routeComplex(request, ctx),
	});

	// Pin the thinking level whenever one of the two targets is selected directly.
	function pinLevel(model: Model<any> | undefined) {
		const level = isOurs(model, "qwen") ? QWEN.level : isOurs(model, "flash") ? FLASH.level : undefined;
		if (level && pi.getThinkingLevel() !== level) pi.setThinkingLevel(level as ModelThinkingLevel);
	}

	pi.on("model_select", async (_event, ctx) => {
		pinLevel(ctx.model);
	});

	pi.on("session_start", async (_event, ctx) => {
		// Fresh session: apply the pinned default to the active model.
		// A resumed session keeps the thinking level recorded in its history.
		if (_event.reason === "startup" || _event.reason === "new") pinLevel(ctx.model);
	});

	pi.registerCommand("router", {
		description: "Model router status (/router), re-probe Qwen4 (/router probe)",
		handler: async (args, ctx) => {
			if (args.trim() === "probe") {
				const ok = await qwenUp(true);
				probeCache = undefined;
				ctx.ui.notify(`Qwen4 health probe: ${ok ? "UP" : "DOWN"} (${QWEN.healthUrl})`, ok ? "info" : "warning");
				return;
			}
			const lines = [
				`Targets: ${QWEN.provider}/${QWEN.id} @ ${QWEN.level} (local), ${FLASH.provider}/${FLASH.id} @ ${FLASH.level} (cloud)`,
				`Qwen4 probe: ${probeCache ? `${probeCache.ok ? "UP" : "DOWN"} (${Math.round((Date.now() - probeCache.at) / 1000)}s ago)` : "not probed yet"}`,
				lastDecision ? `Last route: ${lastDecision.side === "qwen" ? "Qwen4 (low)" : "deepseek-flash (high)"} — ${lastDecision.why}` : "Last route: none yet",
				`Virtual models: router/auto, router/simple, router/complex`,
			];
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});
}