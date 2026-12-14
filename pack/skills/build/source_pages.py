#!/usr/bin/env python3
"""The paper's page archive ("整理原文"): what each page says, read once, kept as a research asset.

    python .opencode/skills/build/source_pages.py plan paper.pdf [--source paper]
    python .opencode/skills/build/source_pages.py render paper.pdf [--source paper]
    python .opencode/skills/build/source_pages.py check [--source paper] [--strict]

plan    decides, page by page, whether the text layer is enough or the page must be read from its image:
        a scanned page (no text), a garbled text layer, a page with a figure, or a page holding a results
        table the text layer loses (paper_tables.py). Writes sourcetext/pages/<source>/plan.json and prints
        how many pages need an image and a rough model cost.
render  renders the next pages (at most 6) that need an image and have no page file yet, small enough for
        the hosted model, into .humanstudy/tmp/pages (never synced). Read them, then write their page files.
check   validates every page file, compares second readings, writes sourcetext/pages/<source>/index.json and
        lists what is still pending, unconfirmed or disputed. --strict exits 1 while anything is.

A page file, sourcetext/pages/<source>/page-008.md (physical page numbers, as `hs-pdf pages`):

    # Page 8 · paper
    read: image
    text-layer: garbled

    ## Text [text-layer]
    ...the page's running text, corrected only where the image shows the text layer is wrong...

    ## Story A [image-read verbatim]
    ...participant-facing wording, word for word as printed...

    ## Table 2: Mean ratings by condition [image-read]
    | Condition | M | SD |
    |---|---|---|

    ## Figure 1 [description]
    Bar chart: mean donation (y, 0-10 USD) for the three framing conditions (x); ...

    ## Unreadable [unreadable]
    - footnote 3, last line (smudged)

Section tags: text-layer, image-read, image-read verbatim, description, unreadable. Nothing else.
`image-read verbatim` is wording that will be quoted word for word (stories, questions, prompts, instructions).
It counts as confirmed only when an independent second reading of the same page image
(page-008.second.md, written by a reader who never saw the first transcription, same headings) agrees after
whitespace/quote normalisation; otherwise it is unconfirmed (no second reading) or disputed (they differ).
A description is never quoted as the paper's words. Unreadable stays unreadable: never guessed.
Standard library only, plus pdfplumber / pypdfium2 from the HumanStudy runtime for plan and render.
"""
import argparse
import hashlib
import json
import re
import sys
import unicodedata
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

ROOT = Path("sourcetext/pages")
RENDER_DIR = Path(".humanstudy/tmp/pages")
RENDER_BATCH = 6
TAGS = ("text-layer", "image-read", "image-read verbatim", "description", "unreadable")
READ_VALUES = ("text-layer", "image", "text-layer+image")
LAYER_VALUES = ("clean", "ocr", "garbled", "scanned")
HEADING_RE = re.compile(r"^##\s+(.+?)\s*\[([a-z -]+)\]\s*$")
TITLE_RE = re.compile(r"^#\s+Page\s+(\d+)\s*·\s*(\S+)\s*$")
FIELD_RE = re.compile(r"^([a-z-]+):\s*(\S.*?)\s*$")
FIGURE_RE = re.compile(r"(?m)^\s*(?:Figure|FIGURE|Fig\.)\s+\d{1,2}[.:|]?\s")
# Per-page cost estimate (Claude Haiku 5.5, 0.10/0.50 USD per million tokens): a 150-dpi page image is about
# 1,600 input tokens with the prompt around it; writing its page file about 900 output tokens. A second
# reading of a verbatim page costs about the same again.
IMAGE_PAGE_USD = (2500 * 0.10 + 900 * 0.50) / 1e6


def _page_dir(source):
    if not re.fullmatch(r"[A-Za-z0-9_.-]{1,64}", source):
        raise SystemExit("source name: letters, digits, '.', '_' or '-' only")
    return ROOT / source


def garbled(text):
    """A text layer that cannot be trusted as the page's words: (cid:N) glyph codes, replacement characters,
    mostly single letters, or very few letters per character."""
    t = text.strip()
    if not t:
        return False
    if t.count("(cid:") >= 3 or t.count("�") >= 3:
        return True
    words = re.findall(r"\S+", t)
    letters = sum(ch.isalpha() for ch in t)
    singles = sum(1 for w in words if len(w) == 1 and w.isalpha() and w not in ("a", "A", "I"))
    return (len(words) >= 20 and singles / len(words) > 0.3) or (len(t) >= 200 and letters / len(t) < 0.45)


def plan_pages(pdf):
    """[{page, chars, layer, figure, tables, needs_image, why}] for every physical page."""
    import paper_tables
    texts = paper_tables.page_texts(pdf, layout=False)
    if not texts:
        raise SystemExit("No text layer could be read and no page count found: is %s a PDF?" % pdf)
    table_pages = {}
    for table in paper_tables.table_inventory(pdf):
        if table.get("needs_page_image"):
            for page in paper_tables.pages_to_render(table):
                table_pages.setdefault(page, []).append("Table %s" % table["table"])
    figures, scans = _image_pages(pdf)
    out = []
    for index, text in enumerate(texts):
        page = index + 1
        # A page that is one picture of the printed page with a text layer laid over it is an OCR scan: its words
        # may be misread ("dram" for "drain"), so it is read from the image like a page without text.
        layer = ("scanned" if len(text.strip()) < 40 else "garbled" if garbled(text)
                 else "ocr" if page in scans else "clean")
        figure = bool(FIGURE_RE.search(text)) or page in figures
        why = []
        if layer != "clean":
            why.append({"ocr": "scanned page: its OCR text layer may misread words", "garbled": "garbled text layer",
                        "scanned": "scanned page without a text layer"}[layer])
        if figure:
            why.append("figure")
        if page in table_pages:
            why.append("results table the text layer loses (%s)" % ", ".join(sorted(set(table_pages[page]))))
        out.append({"page": page, "chars": len(text.strip()), "layer": layer, "figure": figure,
                    "tables": sorted(set(table_pages.get(page, []))), "needs_image": bool(why), "why": why})
    return out


def _image_pages(pdf):
    """(pages with a figure-sized picture, pages that are a picture of the whole page) via pdfplumber; both empty
    when pdfplumber is unavailable."""
    try:
        import pdfplumber
    except ImportError:
        return set(), set()
    found, scans = set(), set()
    try:
        with pdfplumber.open(str(pdf)) as doc:
            for index, page in enumerate(doc.pages):
                area = float(page.width) * float(page.height) or 1.0
                shares = []
                for im in page.images or []:
                    w = abs(float(im.get("x1", 0)) - float(im.get("x0", 0)))
                    h = abs(float(im.get("bottom", 0)) - float(im.get("top", 0)))
                    shares.append(w * h / area)
                # Scanners often store the printed page as many strips: their total is the page.
                if sum(shares) > 0.6:
                    scans.add(index + 1)
                elif any(x > 0.04 for x in shares):   # logos and rules are smaller
                    found.add(index + 1)
    except Exception:
        return set(), set()
    return found, scans


def _sha256(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def page_file(source, page, second=False):
    return _page_dir(source) / ("page-%03d%s.md" % (page, ".second" if second else ""))


def parse_page(text):
    """(fields, sections, errors). sections: [(title, tag, body)]."""
    lines = text.splitlines()
    errors, fields, sections = [], {}, []
    title = TITLE_RE.match(lines[0]) if lines else None
    if not title:
        errors.append("line 1 must be '# Page <n> · <source>'")
    else:
        fields["page"], fields["source"] = int(title.group(1)), title.group(2)
    current = None
    for line in lines[1:]:
        if line.startswith("## "):
            m = HEADING_RE.match(line)
            if not m or m.group(2) not in TAGS:
                errors.append("section heading needs one tag of %s: %r" % (", ".join(TAGS), line[:80]))
                current = None
                continue
            current = [m.group(1), m.group(2), []]
            sections.append(current)
        elif current is not None:
            current[2].append(line)
        else:
            m = FIELD_RE.match(line)
            if m:
                fields[m.group(1)] = m.group(2)
            elif line.strip():
                errors.append("text before the first section: %r" % line[:80])
    if fields.get("read") not in READ_VALUES:
        errors.append("'read:' must be one of %s" % ", ".join(READ_VALUES))
    if fields.get("text-layer") not in LAYER_VALUES:
        errors.append("'text-layer:' must be one of %s" % ", ".join(LAYER_VALUES))
    titles = [s[0] for s in sections]
    for dup in sorted({t for t in titles if titles.count(t) > 1}):
        errors.append("section title used twice: %r" % dup)
    out = [(t, tag, "\n".join(body).strip()) for t, tag, body in sections]
    for t, tag, body in out:
        if not body:
            errors.append("empty section %r" % t)
        if tag.startswith("image-read") and fields.get("read") == "text-layer":
            errors.append("section %r is image-read but 'read: text-layer'" % t)
    return fields, out, errors


def normalise(text):
    """Comparison form of a transcription: NFKC, unified quotes and dashes, single spaces, hyphenated line
    breaks joined. Never used to change the stored text."""
    t = unicodedata.normalize("NFKC", text)
    t = t.replace("‘", "'").replace("’", "'").replace("“", '"').replace("”", '"')
    t = re.sub(r"[‐-―−]", "-", t)
    t = re.sub(r"(\w)-\s*\n\s*(\w)", r"\1\2", t)
    return re.sub(r"\s+", " ", t).strip()


def check(source, strict=False):
    folder = _page_dir(source)
    plan_path = folder / "plan.json"
    if not plan_path.is_file():
        print("No plan yet: run `source_pages.py plan <pdf> --source %s` first." % source)
        return 1
    plan = json.loads(plan_path.read_text("utf-8"))
    problems, pending, unconfirmed, disputed, pages = [], [], [], [], {}
    for entry in plan.get("pages", []):
        page = entry["page"]
        path = page_file(source, page)
        if not path.is_file():
            if entry.get("needs_image"):
                pending.append(page)
            continue
        fields, sections, errors = parse_page(path.read_text("utf-8"))
        problems += ["%s: %s" % (path, e) for e in errors]
        if fields.get("page") not in (None, page):
            problems.append("%s: says page %s" % (path, fields.get("page")))
        if fields.get("source") not in (None, source):
            problems.append("%s: says source %s" % (path, fields.get("source")))
        if entry.get("needs_image") and fields.get("read") == "text-layer":
            problems.append("%s: this page needs its image (%s) but says 'read: text-layer'" % (path, "; ".join(entry["why"])))
        second = {}
        spath = page_file(source, page, second=True)
        if spath.is_file():
            sfields, ssections, serrors = parse_page(spath.read_text("utf-8"))
            problems += ["%s: %s" % (spath, e) for e in serrors]
            second = {t: body for t, tag, body in ssections}
        counts = {tag: 0 for tag in TAGS}
        verbatim = []
        for title, tag, body in sections:
            counts[tag] += 1
            if tag != "image-read verbatim":
                continue
            other = second.get(title)
            state = "unconfirmed" if other is None else "confirmed" if normalise(other) == normalise(body) else "disputed"
            verbatim.append({"section": title, "state": state})
            if state == "unconfirmed":
                unconfirmed.append("page %d: %s" % (page, title))
            elif state == "disputed":
                disputed.append("page %d: %s" % (page, title))
        pages[str(page)] = {"file": path.name, "read": fields.get("read"), "text_layer": fields.get("text-layer"),
                            "sections": counts, "verbatim": verbatim, "sha256": _sha256(path),
                            "second_reading": spath.name if spath.is_file() else None}
    index = {"source": source, "pdf": plan.get("pdf"), "pdf_sha256": plan.get("pdf_sha256"),
             "pages_total": len(plan.get("pages", [])), "pages_archived": len(pages),
             "pages_needing_image": sum(1 for e in plan.get("pages", []) if e.get("needs_image")),
             "pending": pending, "unconfirmed": unconfirmed, "disputed": disputed, "pages": pages}
    (folder / "index.json").write_text(json.dumps(index, indent=2, ensure_ascii=False) + "\n", "utf-8")
    print("%s: %d of %d pages archived; %d need an image." % (source, len(pages), index["pages_total"],
                                                              index["pages_needing_image"]))
    for label, items in (("problem", problems), ("pending (no page file yet)", pending),
                         ("unconfirmed verbatim (needs a second, independent reading)", unconfirmed),
                         ("disputed verbatim (the two readings differ: look again, never pick one silently)", disputed)):
        if items:
            print("%s:" % label)
            for item in items[:40]:
                print("  - %s" % item)
            if len(items) > 40:
                print("  ... and %d more" % (len(items) - 40))
    if problems:
        return 1
    return 1 if strict and (pending or unconfirmed or disputed) else 0


def plan(pdf, source):
    pdf = Path(pdf)
    if not pdf.is_file():
        raise SystemExit("No such PDF: %s" % pdf)
    pages = plan_pages(pdf)
    folder = _page_dir(source)
    folder.mkdir(parents=True, exist_ok=True)
    need = [p["page"] for p in pages if p["needs_image"]]
    body = {"source": source, "pdf": pdf.as_posix(), "pdf_sha256": _sha256(pdf), "pages": pages}
    (folder / "plan.json").write_text(json.dumps(body, indent=2, ensure_ascii=False) + "\n", "utf-8")
    print("%s: %d pages; %d need their image: %s" % (source, len(pages), len(need), _ranges(need) or "none"))
    for p in pages:
        if p["needs_image"]:
            print("  page %d: %s" % (p["page"], "; ".join(p["why"])))
    print("Clean text-layer pages are archived from `hs-pdf pages` text (read: text-layer), no image needed.")
    print("Estimated model cost of the image pages: about %.3f USD (second readings of verbatim pages extra)."
          % (len(need) * IMAGE_PAGE_USD))
    return 0


def render(pdf, source):
    folder = _page_dir(source)
    plan_path = folder / "plan.json"
    if not plan_path.is_file():
        raise SystemExit("Run `source_pages.py plan` first.")
    plan_body = json.loads(plan_path.read_text("utf-8"))
    todo = [e["page"] for e in plan_body["pages"] if e["needs_image"] and not page_file(source, e["page"]).is_file()]
    if not todo:
        print("Every page that needs its image has a page file. Run `source_pages.py check`.")
        return 0
    batch = todo[:RENDER_BATCH]
    try:
        import hs_pdf_tools
    except ImportError:
        raise SystemExit("The HumanStudy runtime is needed to render pages (hs_pdf_tools). Run: hs-pdf render %s --pages %s"
                         % (pdf, ",".join(map(str, batch))))
    code = hs_pdf_tools.main(["hs-pdf", "render", str(pdf), "--pages", ",".join(map(str, batch)), "--out", RENDER_DIR.as_posix()])
    if code == 0:
        print("Write page-NNN.md for each page above (format: the top of source_pages.py); %d more page(s) after these."
              % (len(todo) - len(batch)))
    return code


def _ranges(pages):
    out, start = [], None
    for i, p in enumerate(pages):
        if start is None:
            start = p
        if i + 1 == len(pages) or pages[i + 1] != p + 1:
            out.append(str(start) if start == p else "%d-%d" % (start, p))
            start = None
    return ",".join(out)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="cmd", required=True)
    for name in ("plan", "render"):
        p = sub.add_parser(name)
        p.add_argument("pdf")
        p.add_argument("--source", default="paper")
    c = sub.add_parser("check")
    c.add_argument("--source", default="paper")
    c.add_argument("--strict", action="store_true")
    args = parser.parse_args(argv)
    if args.cmd == "plan":
        return plan(args.pdf, args.source)
    if args.cmd == "render":
        return render(args.pdf, args.source)
    return check(args.source, args.strict)


if __name__ == "__main__":
    sys.exit(main())
