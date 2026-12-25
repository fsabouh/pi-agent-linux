/**
 * compaction-router — run context compaction (and only compaction) on `router/simple`
 * instead of the session model.
 *
 * Why: compaction is a summarization chore. Session models are often the expensive
 * one (deepseek-flash on router/complex); the summary just needs to be faithful.
 * Compaction goes through router/simple: Qwen4 (low) while the local basalt server is
 * up, deepseek-flash (high) only when it is down.
 *
 * Safety:
 *  - Only handles the compaction when the conversation fits the local Qwen4 context
 *    (estimated tokens below LOCAL_INPUT_BUDGET). Big sessions — e.g. a 900k-token
 *    deepseek turn nearing its 1M window — fall through to the default compaction on
 *    the session model.
 *  - Uses pi's own `compact()` so the summary prompt, file tracking and usage records
 *    stay identical to the default.
 *  - On any error returns undefined, so pi runs its default compaction instead.
 *
 * Branch summarization (session_before_tree) is left alone.
 */

import { compact, estimateTokens } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const ROUTER_PROVIDER = process.env.ROUTER_PROVIDER ?? "router";
const ROUTER_ID = process.env.ROUTER_SIMPLE_ID ?? "simple";
const LOCAL_PROVIDER = process.env.ROUTER_QWEN_PROVIDER ?? "basalt";
const LOCAL_MODEL = process.env.ROUTER_QWEN_MODEL ?? "Qwen4-35B-A3B";

/** Qwen4 has a 131k window; leave room for the summary + prompt overhead. */
const LOCAL_INPUT_BUDGET = 80_000;

export default function (pi: ExtensionAPI) {
	pi.on("session_before_compact", async (event, ctx) => {
		const { preparation, customInstructions, signal, reason } = event;

		const allMessages = [...preparation.messagesToSummarize, ...preparation.turnPrefixMessages];
		let estimated = 0;
		for (const message of allMessages) estimated += estimateTokens(message);
		if (preparation.previousSummary) estimated += Math.ceil(preparation.previousSummary.length / 4);

		const virtualModel = ctx.modelRegistry.find(ROUTER_PROVIDER, ROUTER_ID);
		const model = virtualModel ?? ctx.modelRegistry.find(LOCAL_PROVIDER, LOCAL_MODEL);
		if (!model) return;

		if (estimated > LOCAL_INPUT_BUDGET) {
			ctx.ui.notify(
				`compaction: ~${Math.round(estimated / 1000)}k tokens exceeds ${ROUTER_PROVIDER}/${ROUTER_ID} budget (~${Math.round(LOCAL_INPUT_BUDGET / 1000)}k) — using the session model`,
				"info",
			);
			return;
		}

		try {
			const result = await compact(
				preparation,
				model,
				undefined,
				undefined,
				customInstructions,
				signal,
				"low",
				(m, c, o) => ctx.modelRegistry.streamSimple(m, c, o),
			);
			if (!result?.summary?.trim()) return;
			ctx.ui.notify(`compaction: summarized ~${Math.round(estimated / 1000)}k tokens via ${ROUTER_PROVIDER}/${ROUTER_ID} (${reason})`, "info");
			return { compaction: result };
		} catch (error) {
			if (signal.aborted) return;
			const message = error instanceof Error ? error.message : String(error);
			ctx.ui.notify(`compaction via ${ROUTER_PROVIDER}/${ROUTER_ID} failed (${message}) — falling back to the session model`, "warning");
			return;
		}
	});
}
