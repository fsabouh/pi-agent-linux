/**
 * ocr-tool - Local OCR via RapidOCR (CPU-only ONNX, no server, no GPU slot).
 *
 * Tools:
 *   ocr_image(path)            -> text from an image (screenshot, photo, scan)
 *   ocr_pdf(path, pages?, dpi?) -> text from a PDF; pages with a real text layer
 *                                  are read directly, scanned pages get OCR'd
 *
 * Python env: ~/.local/share/beacon/tools/ocr/.venv (pymupdf + rapidocr-onnxruntime)
 */

import { spawn } from "node:child_process";
import * as os from "node:os";
import * as path from "node:path";
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** XDG data dir per the Beacon migration plan; override with BEACON_OCR_DIR if needed. */
const OCR_DIR = process.env.BEACON_OCR_DIR ?? path.join(os.homedir(), ".local", "share", "beacon", "tools", "ocr");
const PYTHON = path.join(OCR_DIR, ".venv", "bin", "python");
const SCRIPT = path.join(OCR_DIR, "ocr.py");
const MAX_OUTPUT = 60_000;

function runOcr(args: string[], timeoutMs: number): Promise<string> {
	return new Promise((resolve, reject) => {
		const proc = spawn(PYTHON, [SCRIPT, ...args], {
			cwd: OCR_DIR,
			env: { ...process.env, PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" },
		});
		let out = "";
		let err = "";
		const timer = setTimeout(() => {
			proc.kill();
			reject(new Error(`OCR timed out after ${Math.round(timeoutMs / 1000)}s`));
		}, timeoutMs);
		proc.stdout.on("data", (d) => (out += d.toString("utf8")));
		proc.stderr.on("data", (d) => (err += d.toString("utf8")));
		proc.on("error", (e) => {
			clearTimeout(timer);
			reject(e);
		});
		proc.on("close", (code) => {
			clearTimeout(timer);
			if (code !== 0) reject(new Error(`ocr.py exited ${code}: ${err.trim().slice(-500)}`));
			else resolve(out.trim());
		});
	});
}

function clip(text: string): { text: string; truncated: boolean } {
	if (text.length <= MAX_OUTPUT) return { text, truncated: false };
	return { text: text.slice(0, MAX_OUTPUT), truncated: true };
}

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "ocr_image",
		label: "OCR Image",
		description:
			"Extract text from an image (screenshot, photo, scanned document) using local OCR. " +
			"Use for text-in-image; use the read tool directly for photos/diagrams that need visual understanding.",
		parameters: Type.Object({
			path: Type.String({ description: "Absolute path to the image file (png/jpg/webp/bmp)" }),
		}),
		async execute(_id, params) {
			const text = await runOcr(["image", params.path], 120_000);
			if (!text) return { content: [{ type: "text" as const, text: "(no text detected)" }], details: {} };
			const { text: clipped, truncated } = clip(text);
			return {
				content: [{ type: "text" as const, text: truncated ? `${clipped}\n\n[output truncated at ${MAX_OUTPUT} chars]` : clipped }],
				details: {},
			};
		},
	});

	pi.registerTool({
		name: "ocr_pdf",
		label: "OCR PDF",
		description:
			"Extract text from a PDF. Pages with an embedded text layer are read directly; scanned/image pages are OCR'd locally. " +
			"Use this when markitdown returns empty or poor text for a scanned PDF.",
		parameters: Type.Object({
			path: Type.String({ description: "Absolute path to the PDF file" }),
			pages: Type.Optional(Type.String({ description: 'Page selection, e.g. "1-3,7". Default: all pages.' })),
			dpi: Type.Optional(Type.Number({ description: "Render DPI for scanned pages (default 200)" })),
		}),
		async execute(_id, params) {
			const args = ["pdf", params.path];
			if (params.pages) args.push("--pages", params.pages);
			if (params.dpi) args.push("--dpi", String(params.dpi));
			const text = await runOcr(args, 600_000);
			if (!text) return { content: [{ type: "text" as const, text: "(no text detected)" }], details: {} };
			const { text: clipped, truncated } = clip(text);
			return {
				content: [{ type: "text" as const, text: truncated ? `${clipped}\n\n[output truncated at ${MAX_OUTPUT} chars]` : clipped }],
				details: {},
			};
		},
	});
}
