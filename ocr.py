"""OCR helper for pi's ocr-tool extension.

Usage:
  python ocr.py image <path>
  python ocr.py pdf <path> [--pages 1-5] [--dpi 200]

Prints extracted text to stdout (UTF-8). Exits non-zero on error.
"""
import argparse
import sys

import pymupdf as fitz  # PyMuPDF
from rapidocr_onnxruntime import RapidOCR

_engine = None


def engine():
    global _engine
    if _engine is None:
        _engine = RapidOCR()
    return _engine


def lines_from_result(result):
    """Group OCR boxes into lines (top-to-bottom, left-to-right)."""
    if not result:
        return []
    items = []
    for box, text, score in result:
        ys = [p[1] for p in box]
        xs = [p[0] for p in box]
        items.append((min(ys), max(ys), min(xs), text))
    items.sort(key=lambda it: (it[0], it[2]))
    lines = []
    for y0, y1, _x, text in items:
        h = max(y1 - y0, 1)
        if lines and abs(y0 - lines[-1][0]) < h * 0.5:
            lines[-1][1].append((_x, text))
        else:
            lines.append([y0, [(_x, text)]])
    return [" ".join(t for _x, t in sorted(parts)) for _y, parts in lines]


def ocr_image_bytes(data, fmt_hint=""):
    result, _ = engine()(data)
    return "\n".join(lines_from_result(result))


def parse_pages(spec, total):
    if not spec:
        return list(range(total))
    pages = []
    for part in spec.split(","):
        part = part.strip()
        if "-" in part:
            a, b = part.split("-", 1)
            pages.extend(range(int(a) - 1, int(b)))
        elif part:
            pages.append(int(part) - 1)
    return sorted({p for p in pages if 0 <= p < total})


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("kind", choices=["image", "pdf"])
    ap.add_argument("path")
    ap.add_argument("--pages", default="")
    ap.add_argument("--dpi", type=int, default=200)
    args = ap.parse_args()

    sys.stdout.reconfigure(encoding="utf-8")

    if args.kind == "image":
        text = ocr_image_bytes(args.path)
        print(text)
        return

    doc = fitz.open(args.path)
    total = doc.page_count
    pages = parse_pages(args.pages, total)
    for i in pages:
        page = doc.load_page(i)
        # Skip pages that already have a real text layer
        embedded = page.get_text("text").strip()
        if len(embedded) >= 20:
            print(f"--- page {i + 1} (text layer) ---")
            print(embedded)
            continue
        pix = page.get_pixmap(dpi=args.dpi, colorspace=fitz.csGRAY)
        print(f"--- page {i + 1} (ocr) ---")
        print(ocr_image_bytes(pix.tobytes("png")))
    doc.close()


if __name__ == "__main__":
    main()
