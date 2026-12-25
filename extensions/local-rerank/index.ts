/**
 * local-rerank — score and reorder retrieval candidates with the router/simple model.
 *
 * Tool:
 *   local_rerank(query, candidates, topK?, why?) -> candidates scored 0-10, sorted
 *
 * The point is the SELECTOR pattern: throw 30-60 cheap candidates (SearXNG results,
 * grep hits, file names, commit subjects) at the router and hand only the top 5 to a
 * frontier model. Weak models are good at this and it costs nothing.
 *
 * Routing goes through the `router/simple` virtual model (see model-router.ts):
 * Qwen4 (low) whenever the local basalt server is up, deepseek-flash (high) only
 * when it is not. If router/simple is not registered, it falls back to
 * basalt/Qwen4-35B-A3B directly. Scores come from temperature 0 with strict JSON
 * output. A failed parse retries once, then falls back to the ORIGINAL order with a
 * warning — it never invents a ranking. When no model answers, the tool degrades to
 * unranked output: the caller still has every candidate and can read them itself.
 *
 * Local stack: basalt on http://127.0.0.1:8080 (Beacon-managed).
 */

import { Type } from "typebox";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const ROUTER_PROVIDER = process.env.ROUTER_PROVIDER ?? "router";
const ROUTER_ID = process.env.ROUTER_SIMPLE_ID ?? "simple";
const LOCAL_PROVIDER = process.env.ROUTER_QWEN_PROVIDER ?? "basalt";
const LOCAL_MODEL = process.env.ROUTER_QWEN_MODEL ?? "Qwen4-35B-A3B";
const MAX_CANDIDATES = 60;
const MAX_TITLE = 140;
const MAX_URL = 200;
const MAX_TEXT = 320;
const REQUEST_TIMEOUT_MS = 90_000;

interface Candidate {
	title: string;
	url: string;
	text: string;
}

interface Score {
	i: number;
	score: number;
	why?: string;
}

function clip(s: string, max: number): string {
	const t = s.replace(/\s+/g, " ").trim();
	return t.length <= max ? t : `${t.slice(0, max - 1)}…`;
}

/** Accept plain strings or {title?, url?, text?/snippet?} objects and normalize both. */
function normalize(raw: unknown): Candidate {
	if (typeof raw === "string") {
		// Models often pass an object candidate back as a JSON string; unwrap it
		// instead of printing the whole blob as a title.
		const trimmed = raw.trim();
		if (trimmed.startsWith("{")) {
			try {
				const parsed = JSON.parse(trimmed) as unknown;
				if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return normalize(parsed);
			} catch {
				// not JSON — fall through to the plain-string path
			}
		}
		const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
		const first = lines[0] ?? "";
		const rest = lines.slice(1).join(" ");
		return {
			title: clip(first, MAX_TITLE),
			url: "",
			text: clip(rest || first, MAX_TEXT),
		};
	}
	const o = (raw ?? {}) as Record<string, unknown>;
	const str = (v: unknown) => (typeof v === "string" ? v : "");
	const text = str(o.text) || str(o.snippet) || str(o.content) || str(o.description);
	return {
		title: clip(str(o.title) || str(o.name) || "(untitled)", MAX_TITLE),
		url: clip(str(o.url) || str(o.link) || str(o.path) || "", MAX_URL),
		text: clip(text, MAX_TEXT),
	};
}

function buildMessages(query: string, cands: Candidate[], wantWhy: boolean) {
	const numbered = cands
		.map((c, idx) => {
			const head = `[${idx + 1}] ${c.title}`;
			const url = c.url ? `\n    url: ${c.url}` : "";
			const text = c.text ? `\n    ${c.text}` : "";
			return head + url + text;
		})
		.join("\n");

	const whyField = wantWhy ? `,"why":"<=12 words"` : "";
	const system =
		"You rank search results by how well they help answer a QUERY. " +
		"Score each result 0-10: 9-10 directly answers, 6-8 strong lead worth reading, " +
		"3-5 tangential, 0-2 off-topic, spam, or an SEO shell. Judge the snippet only. " +
		"Return ONLY a JSON object, no prose and no code fences, in this exact shape: " +
		`{"scores":[{"i":1,"score":7${whyField}}]} with one entry per result index present. ` +
		"Scores must be integers. Use every index exactly once.";

	const user = `QUERY: ${clip(query, 1000)}\n\nRESULTS:\n${numbered}`;

	return [
		{ role: "system" as const, content: system },
		{ role: "user" as const, content: user },
	];
}

interface CallResult {
	text: string;
	model: string;
}

/**
 * Ask the router/simple virtual model (Qwen4 low, deepseek-flash high as fallback).
 * Falls back to basalt/Qwen4-35B-A3B directly when router/simple is not registered.
 */
async function callRouter(
	ctx: ExtensionContext,
	messages: { role: "system" | "user"; content: string }[],
	maxTokens: number,
	signal?: AbortSignal,
): Promise<CallResult> {
	const virtual = ctx.modelRegistry.find(ROUTER_PROVIDER, ROUTER_ID);
	const model = virtual ?? ctx.modelRegistry.find(LOCAL_PROVIDER, LOCAL_MODEL);
	if (!model) {
		throw new Error(
			virtual
				? `model ${ROUTER_PROVIDER}/${ROUTER_ID} is not available`
				: `${ROUTER_PROVIDER}/${ROUTER_ID} and ${LOCAL_PROVIDER}/${LOCAL_MODEL} are not in the catalog`,
		);
	}
	const signals = [AbortSignal.timeout(REQUEST_TIMEOUT_MS)];
	if (signal) signals.push(signal);
	const result = await ctx.modelRegistry
		.streamSimple(
			model,
			{ messages },
			{ temperature: 0, maxTokens, reasoning: "low", signal: AbortSignal.any(signals) },
		)
		.result();
	if (result.stopReason !== "stop") {
		throw new Error(`${result.provider}/${result.model} ${result.stopReason ?? "failed"}: ${result.errorMessage ?? "no output"}`);
	}
	const text = result.content
		.filter((block) => block.type === "text")
		.map((block) => block.text)
		.join("\n");
	return { text, model: `${result.provider}/${result.model}` };
}

/** Pull the first JSON object out of a possibly fenced / chatty reply. */
function extractScores(content: string): Score[] | null {
	let text = content.trim();
	const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
	if (fence) text = fence[1].trim();
	const start = text.indexOf("{");
	const end = text.lastIndexOf("}");
	if (start === -1 || end <= start) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(text.slice(start, end + 1));
	} catch {
		return null;
	}
	const arr = (parsed as { scores?: unknown }).scores;
	if (!Array.isArray(arr)) return null;
	const scores: Score[] = [];
	for (const entry of arr) {
		const o = (entry ?? {}) as Record<string, unknown>;
		const i = Number(o.i ?? o.index ?? o.id);
		const score = Number(o.score ?? o.rating);
		if (!Number.isFinite(i) || !Number.isFinite(score)) continue;
		const why = typeof o.why === "string" ? clip(o.why, 120) : typeof o.reason === "string" ? clip(o.reason, 120) : undefined;
		scores.push({ i, score: Math.max(0, Math.min(10, score)), why });
	}
	return scores.length > 0 ? scores : null;
}

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "local_rerank",
		label: "Local Rerank",
		description:
			"Score and reorder candidate results (search hits, grep matches, files, commits) by relevance to a query, " +
			"using the router/simple model (local Qwen first, deepseek-flash only when the local model is down). " +
			"Use it as a selector: pass 10-60 cheap candidates, get the best ones ranked with reasons, then read only " +
			"the top few. ~a few seconds.",
		parameters: Type.Object({
			query: Type.String({ description: "What you are trying to answer or find." }),
			candidates: Type.Array(Type.Unknown(), {
				description:
					'Candidates to rank. Each is either a string ("title — snippet") or an object {title?, url?, text?/snippet?}. 1-60 items.',
			}),
			topK: Type.Optional(Type.Number({ description: "How many top results to print (default 8). All are still scored." })),
			why: Type.Optional(Type.Boolean({ description: "Include a short per-result reason (default true). Set false for speed." })),
		}),
		async execute(_id, params, signal, _onUpdate, ctx) {
			const raw = Array.isArray(params.candidates) ? params.candidates : [];
			if (raw.length === 0) {
				return {
					content: [{ type: "text" as const, text: "local_rerank: candidates is empty — pass the items you want scored." }],
					details: {},
				};
			}
			const trimmed = raw.length > MAX_CANDIDATES;
			const cands = raw.slice(0, MAX_CANDIDATES).map(normalize);
			const wantWhy = params.why !== false;
			const topK = Math.max(1, Math.min(cands.length, Math.floor(params.topK ?? 8)));
			const started = Date.now();

			const messages = buildMessages(params.query, cands, wantWhy);
			const budget = Math.min(4096, 400 + cands.length * (wantWhy ? 48 : 16));

			let scores: Score[] | null = null;
			let lastError = "";
			let usedModel = `${ROUTER_PROVIDER}/${ROUTER_ID}`;
			for (let attempt = 0; attempt < 2 && !scores; attempt++) {
				try {
					const reply = await callRouter(ctx, messages, budget, signal);
					usedModel = reply.model;
					scores = extractScores(reply.text);
					if (!scores) lastError = "unparseable reply";
				} catch (e) {
					lastError = e instanceof Error ? e.message : String(e);
				}
			}

			const elapsed = ((Date.now() - started) / 1000).toFixed(1);
			const note = trimmed ? ` (only the first ${MAX_CANDIDATES} candidates were scored)` : "";

			// Fallback: original order, clearly labelled. Never fabricate a ranking.
			if (!scores) {
				const body = cands
					.slice(0, topK)
					.map((c, i) => `${i + 1}. ${c.title}${c.url ? ` — ${c.url}` : ""}`)
					.join("\n");
				return {
					content: [
						{
							type: "text" as const,
							text:
								`local_rerank failed (${lastError || "no scores"}) after ${elapsed}s — returning the ORIGINAL order, unranked.${note}\n\n` +
								body,
						},
					],
					details: { failed: true, error: lastError, elapsedMs: Date.now() - started },
				};
			}

			const byIndex = new Map<number, Score>();
			for (const s of scores) {
				const idx = Math.round(s.i) - 1;
				if (idx >= 0 && idx < cands.length && !byIndex.has(idx)) byIndex.set(idx, s);
			}
			const missing = cands.map((_, i) => i).filter((i) => !byIndex.has(i));
			const ranked = Array.from(byIndex.entries())
				.map(([idx, s]) => ({ idx, ...s }))
				.sort((a, b) => b.score - a.score || a.idx - b.idx);

			const lines = ranked.slice(0, topK).map((r, n) => {
				const c = cands[r.idx];
				const line = `${n + 1}. [${r.score}/10] ${c.title}${c.url ? ` — ${c.url}` : ""}\n   #${r.idx + 1}${r.why ? ` · ${r.why}` : ""}`;
				return line;
			});

			const header =
				`Top ${Math.min(topK, ranked.length)} of ${cands.length} by ${usedModel} via ${ROUTER_PROVIDER}/${ROUTER_ID} in ${elapsed}s` +
				`${missing.length ? ` · ${missing.length} unscored (kept in original order at the end)` : ""}${note}`;
			const unscoredLines = missing
				.slice(0, Math.max(0, topK - ranked.length))
				.map((idx) => `- ${cands[idx].title}${cands[idx].url ? ` — ${cands[idx].url}` : ""} (unscored, original order)`);

			// Say what got cut, so a bad score is visible instead of silent.
			const dropped = ranked.slice(topK);
			const droppedLine = dropped.length
				? [
						`Dropped (${dropped.length}): ` +
							dropped.map((r) => `#${r.idx + 1} ${clip(cands[r.idx].title, 70)} (${r.score})`).join("; "),
					]
				: [];

			return {
				content: [{ type: "text" as const, text: [header, ...lines, ...unscoredLines, ...droppedLine].join("\n") }],
				details: {
					model: usedModel,
					route: `${ROUTER_PROVIDER}/${ROUTER_ID}`,
					elapsedMs: Date.now() - started,
					ranking: ranked.map((r) => ({ i: r.idx + 1, score: r.score, why: r.why })),
					unscored: missing.map((i) => i + 1),
				},
			};
		},
	});
}
