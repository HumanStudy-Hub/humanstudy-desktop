#!/usr/bin/env python3
"""The paper's page archive ("整理原文"): what each page says, read once, kept as a research asset.

Run from the project folder:
    python .opencode/skills/build/source_pages.py plan paper.pdf [--source paper]
    python .opencode/skills/build/source_pages.py render paper.pdf [--source paper] [--later | --pages 8,12]
    python .opencode/skills/build/source_pages.py check [--source paper] [--strict]

plan    decides, page by page, whether the text layer is enough or the page must be read from its image, and how
        soon: `now` for pages that carry evidence (a scanned, OCR-scanned or garbled page before the reference list,
        a page holding a results table the text layer loses), `later` for scanned pages after the references,
        `if relevant` for a figure on a page whose text layer is fine (describe it only when the study needs it).
        Writes sourcetext/pages/<source>/plan.json with the PDF's SHA-256 and prints the pages, the projected
        archive size and a cost estimate (its assumptions are printed with it).
render  renders, from the same PDF as the plan, the next pages (at most 6) of priority `now` that have no page file
        yet (--later: also `later`; --pages: exactly these pages, e.g. when the archive turned out unreliable), small
        enough for the hosted model, into .humanstudy/tmp/pages (never synced). Read them, write their page files.
check   validates every page file and second reading, compares them, writes sourcetext/pages/<source>/index.json and
        lists what is pending, unconfirmed, disputed or stale. --strict exits 1 while anything is.

A page file, sourcetext/pages/<source>/page-008.md (physical page numbers, as `hs-pdf pages`):

    # Page 8 · paper
    pdf-sha256: 3f2a9c0d1b7e
    read: image
    text-layer: ocr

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

`pdf-sha256` is the first 12 characters of plan.json's `pdf_sha256`: a reading of another version of the PDF is stale.
Section tags: text-layer, image-read, image-read verbatim, description, unreadable. Nothing else; at least one section
(a blank page: `## Blank page [unreadable]` with a line saying so). `image-read verbatim` is wording that will be quoted
word for word (stories, questions, prompts, instructions). It counts as confirmed only when an independent second
reading of the same page image (page-008.second.md: its own file, same page, source and pdf-sha256, the same section
title also tagged `image-read verbatim`, written by a reader who never saw the first transcription) has the same text;
only whitespace and quote/dash variants are ignored. Otherwise it is unconfirmed (no second reading) or disputed.
A description is never quoted as the paper's words. Unreadable stays unreadable: never guessed.
check also writes sourcetext/<source>#second-9.txt, the protocol checks' blind-reading format, from the pages whose
every image-read part is confirmed verbatim (the second reader's text; a reading stands for its whole page there), and
rewrites or removes it on every run: so wording confirmed here is not read a third time for the checks, and nothing
unconfirmed, disputed or stale ever reaches them.
Standard library only, plus pdfplumber / pypdfium2 from the HumanStudy runtime for plan and render.
"""
import argparse
import hashlib
import json
import os
import re
import stat
import sys
import tempfile
import unicodedata
import uuid
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

ROOT = Path("sourcetext/pages")
RENDER_DIR = Path(".humanstudy/tmp/pages")
RENDER_BATCH = 6
TAGS = ("text-layer", "image-read", "image-read verbatim", "description", "unreadable")
READ_VALUES = ("text-layer", "image", "text-layer+image")
LAYER_VALUES = ("clean", "ocr", "garbled", "scanned")
PRIORITIES = ("now", "later", "if relevant")
HEADING_RE = re.compile(r"^##\s+(.+?)\s*\[([a-z -]+)\]\s*$")
TITLE_RE = re.compile(r"^#\s+Page\s+(\d+)\s*·\s*(\S+)\s*$")
FIELD_RE = re.compile(r"^([a-z0-9-]+):\s*(\S.*?)\s*$")
FIGURE_RE = re.compile(r"(?m)^\s*(?:Figure|FIGURE|Fig\.)\s+\d{1,2}[.:|]?\s")
SOURCE_RE = re.compile(r"[A-Za-z0-9_-][A-Za-z0-9_.-]{0,63}")
# Cost estimate assumptions (printed with the estimate): Claude Haiku 5.5 at 0.10 USD per million input and 0.50 per
# million output tokens; a 150-dpi page image plus its prompt about 2,500 input tokens; writing its page file about
# 900 output tokens. A second reading of a verbatim page costs about the same again.
PRICE_IN, PRICE_OUT, TOKENS_IN, TOKENS_OUT = 0.10, 0.50, 2500, 900
IMAGE_PAGE_USD = (TOKENS_IN * PRICE_IN + TOKENS_OUT * PRICE_OUT) / 1e6
# The project's limits for a study file / cloud copy (study-transfer.ts LIMITS): warn near them.
SYNC_MAX_FILES = 20_000


class ArchiveError(SystemExit):
    pass


# --------------------------------------------------------------------------- the project boundary

def _project():
    return Path.cwd().resolve()


def _inside(path):
    """The resolved path, refused when it leaves the project folder."""
    root = _project()
    p = Path(path)
    resolved = (p if p.is_absolute() else root / p).resolve()
    if resolved != root and root not in resolved.parents:
        raise ArchiveError("%s is outside the project folder" % path)
    return resolved


def _no_links(rel):
    """Refuse a project-relative folder path any of whose existing components is a link."""
    root = _project()
    cur = root
    for part in Path(rel).parts:
        cur = cur / part
        if cur.is_symlink():
            raise ArchiveError("%s is a link; the archive never writes through links" % cur.relative_to(root))
    return root / rel


def _page_dir(source):
    if not isinstance(source, str) or not SOURCE_RE.fullmatch(source) or set(source) == {"."}:
        raise ArchiveError("source name: letters, digits, '_', '-' (and '.' after the first character) only")
    return ROOT / source


def _write_atomic(path, text):
    """Write a file inside the project without following a link at its name: a temporary file, then a replace
    (which replaces a link itself, never its target)."""
    folder = _no_links(path.parent)
    folder.mkdir(parents=True, exist_ok=True)
    _no_links(path.parent)
    fd, tmp = tempfile.mkstemp(prefix=".%s." % path.name, suffix=".tmp", dir=str(folder))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(text)
        os.replace(tmp, str(folder / path.name))
    except BaseException:
        if os.path.exists(tmp):
            os.unlink(tmp)
        raise


def _sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _read_inside(rel):
    """Text of a project-relative file, refused when it or a folder above it is a link or it leaves the project."""
    path = _no_links(Path(rel).parent) / Path(rel).name
    if path.is_symlink():
        raise ArchiveError("%s is a link; the archive never reads through links" % rel)
    _inside(rel)
    return path.read_text("utf-8")


# --------------------------------------------------------------------------- planning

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


def _references_start(texts):
    import paper_tables
    try:
        return paper_tables._references_start(texts)
    except Exception:
        return len(texts)


def plan_pages(pdf):
    """[{page, chars, layer, figure, tables, needs_image, priority, why}] for every physical page."""
    import paper_tables
    texts = paper_tables.page_texts(pdf, layout=False)
    if not texts:
        raise ArchiveError("No text layer could be read and no page count found: is %s a PDF?" % pdf)
    table_pages = {}
    for table in paper_tables.table_inventory(pdf):
        if table.get("needs_page_image"):
            for page in paper_tables.pages_to_render(table):
                table_pages.setdefault(page, []).append("Table %s" % table["table"])
    figures, scans, uninspected = _image_pages(pdf)
    refs = _references_start(texts)
    out = []
    for index, text in enumerate(texts):
        page = index + 1
        # A page that is one picture of the printed page with a text layer laid over it is an OCR scan: its words
        # may be misread ("dram" for "drain"), so it is read from the image like a page without text.
        layer = ("scanned" if len(text.strip()) < 40 else "garbled" if garbled(text)
                 else "ocr" if page in scans else "clean")
        figure = bool(FIGURE_RE.search(text)) or page in figures
        why, priority = [], None
        if layer != "clean":
            why.append({"ocr": "scanned page: its OCR text layer may misread words", "garbled": "garbled text layer",
                        "scanned": "scanned page without a text layer"}[layer])
            priority = "now" if index < refs else "later"
        if page in table_pages:
            why.append("results table the text layer loses (%s)" % ", ".join(sorted(set(table_pages[page]))))
            priority = "now"
        if page in uninspected:
            why.append("its pictures could not be inspected: look at the page if it may hold a scan or figure")
            priority = priority or "later"
        if figure:
            why.append("figure")
            priority = priority or "if relevant"
        out.append({"page": page, "chars": len(text.strip()), "layer": layer, "figure": figure,
                    "tables": sorted(set(table_pages.get(page, []))), "needs_image": bool(why),
                    "priority": priority, "why": why})
    return out


def _image_pages(pdf):
    """(figure pages, whole-page scans, pages whose pictures could not be inspected) via pdfplumber. Without
    pdfplumber nothing is detected (the text-layer tests still run)."""
    try:
        import pdfplumber
    except ImportError:
        return set(), set(), set()
    found, scans, uninspected = set(), set(), set()
    try:
        doc = pdfplumber.open(str(pdf))
    except Exception:
        return set(), set(), set()
    with doc:
        for index, page in enumerate(doc.pages):
            try:
                area = float(page.width) * float(page.height) or 1.0
                shares = []
                for im in page.images or []:
                    w = abs(float(im.get("x1", 0)) - float(im.get("x0", 0)))
                    h = abs(float(im.get("bottom", 0)) - float(im.get("top", 0)))
                    shares.append(w * h / area)
            except Exception:
                uninspected.add(index + 1)   # one bad page never discards the others' detections
                continue
            # Scanners often store the printed page as many strips: their total is the page.
            if sum(shares) > 0.6:
                scans.add(index + 1)
            elif any(x > 0.04 for x in shares):   # logos and rules are smaller
                found.add(index + 1)
    return found, scans, uninspected


def _project_files():
    n = 0
    for _, dirs, files in os.walk(str(_project())):
        dirs[:] = [d for d in dirs if not d.startswith(".") and d != "node_modules"]
        n += len(files)
    return n


def plan(pdf, source):
    pdf_path = _inside(pdf)
    if not pdf_path.is_file():
        raise ArchiveError("No such PDF: %s" % pdf)
    folder = _page_dir(source)
    pages = plan_pages(pdf_path)
    digest = _sha256(pdf_path)
    old = folder / "plan.json"
    if (_project() / old).is_file() or (_project() / old).is_symlink():
        try:
            loaded = json.loads(_read_inside(old))
        except (ArchiveError, ValueError, OSError):
            loaded = None
        if not isinstance(loaded, dict):
            print("The previous plan.json could not be read as a plan; it is replaced.")
            loaded = {}
        previous = loaded.get("pdf_sha256")
        if previous and previous != digest:
            existing = sorted(p.name for p in _no_links(folder).glob("page-*.md"))
            print("The PDF changed since the last plan: %d existing page file(s) are now stale and fail `check` until"
                  " re-read from the new PDF." % len(existing))
    rel = pdf_path.relative_to(_project()).as_posix()
    body = {"source": source, "pdf": rel, "pdf_sha256": digest, "pages": pages}
    # A new plan (perhaps of another PDF) invalidates the export until check confirms pages again.
    export_problem = clear_readings(source)
    if export_problem:
        print("note: " + export_problem)
    _write_atomic(folder / "plan.json", json.dumps(body, indent=2, ensure_ascii=False) + "\n")
    need = [p for p in pages if p["needs_image"]]
    print("%s: %d pages; %d may need their image (%s)." % (source, len(pages), len(need), _ranges([p["page"] for p in need]) or "none"))
    for pr in PRIORITIES:
        group = [p for p in need if p["priority"] == pr]
        if group:
            print("%s:" % {"now": "read now (evidence)", "later": "later (when needed)",
                           "if relevant": "only if the study needs the figure"}[pr])
            for p in group:
                print("  page %d: %s" % (p["page"], "; ".join(p["why"])))
    print("Clean text-layer pages need no page file: their `hs-pdf pages` text is the archive.")
    now = sum(1 for p in need if p["priority"] == "now")
    print("Estimated model cost of the `now` pages: about %.3f USD; all %d flagged pages about %.3f USD. Assumes Claude "
          "Haiku 5.5 (%.2f / %.2f USD per million input / output tokens), about %d input and %d output tokens per page;"
          " second readings of verbatim pages cost about the same again. For information only: read the `now` pages"
          " without asking." % (now * IMAGE_PAGE_USD, len(need),
          len(need) * IMAGE_PAGE_USD, PRICE_IN, PRICE_OUT, TOKENS_IN, TOKENS_OUT))
    projected = _project_files() + 2 * len(need) + 2
    if projected > 0.8 * SYNC_MAX_FILES:
        print("Warning: the project would hold about %d files; a study file or cloud copy holds at most %d."
              % (projected, SYNC_MAX_FILES))
    return 0


# --------------------------------------------------------------------------- rendering

def _load_plan(source):
    path = _page_dir(source) / "plan.json"
    if not (_project() / path).is_file() and not (_project() / path).is_symlink():
        raise ArchiveError("No plan yet: run `source_pages.py plan <pdf> --source %s` first." % source)
    try:
        body = json.loads(_read_inside(path))
    except ValueError:
        body = None
    if not isinstance(body, dict) or not isinstance(body.get("pages"), list) or not all(
            isinstance(e, dict) and isinstance(e.get("page"), int) for e in body["pages"]):
        raise ArchiveError("%s is not a valid plan: run `source_pages.py plan <pdf> --source %s` again." % (path, source))
    return body


def render(pdf, source, later=False, pages=None):
    plan_body = _load_plan(source)
    pdf_path = _inside(pdf)
    if not pdf_path.is_file() or _sha256(pdf_path) != plan_body.get("pdf_sha256"):
        raise ArchiveError("%s is not the PDF this plan was made from: run `source_pages.py plan` again." % pdf)
    total = len(plan_body.get("pages", []))
    if pages:
        batch = sorted({int(x) for x in pages})
        if not batch or batch[0] < 1 or batch[-1] > total or len(batch) > RENDER_BATCH:
            raise ArchiveError("--pages: 1 to %d pages between 1 and %d" % (RENDER_BATCH, total))
        rest = 0
    else:
        wanted = ("now", "later") if later else ("now",)
        todo = [e["page"] for e in plan_body["pages"] if e.get("priority") in wanted
                and not (_project() / page_file(source, e["page"])).is_file()]
        if not todo:
            print("Every `%s` page has a page file. Run `source_pages.py check`; render a figure page only when the "
                  "study needs it (--pages)." % "/".join(wanted))
            return 0
        batch, rest = todo[:RENDER_BATCH], len(todo) - min(len(todo), RENDER_BATCH)
    out = _no_links(RENDER_DIR)
    try:
        import hs_pdf_tools
    except ImportError:
        raise ArchiveError("The HumanStudy runtime is needed to render pages. Run: hs-pdf render %s --pages %s"
                           % (pdf, ",".join(map(str, batch))))
    code = hs_pdf_tools.main(["hs-pdf", "render", str(pdf_path), "--pages", ",".join(map(str, batch)),
                              "--out", out.relative_to(_project()).as_posix()])
    if code == 0:
        print("Write page-NNN.md for each page above (format: the top of source_pages.py; pdf-sha256: %s); %d more "
              "page(s) after these: render them next, without asking the researcher." % (plan_body["pdf_sha256"][:12], rest))
    return code


# --------------------------------------------------------------------------- checking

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
        if TITLE_RE.match(line) or re.match(r"^#\s", line):
            # One page per file: a second page title (or any level-1 heading) anywhere is refused, also after a section.
            errors.append("a second '# Page' title line (or another level-1 heading): one page per file")
            current = None
            continue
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
                if m.group(1) in fields:
                    errors.append("header field %r given twice" % m.group(1))
                    continue
                fields[m.group(1)] = m.group(2)
            elif line.strip():
                errors.append("text before the first section: %r" % line[:80])
    if fields.get("read") not in READ_VALUES:
        errors.append("'read:' must be one of %s" % ", ".join(READ_VALUES))
    if fields.get("text-layer") not in LAYER_VALUES:
        errors.append("'text-layer:' must be one of %s" % ", ".join(LAYER_VALUES))
    if not re.fullmatch(r"[0-9a-f]{12}", fields.get("pdf-sha256", "")):
        errors.append("'pdf-sha256:' must be the first 12 characters of plan.json's pdf_sha256")
    if not sections:
        errors.append("no section: a page file holds at least one (a blank page: '## Blank page [unreadable]')")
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
    """Comparison form of a verbatim transcription: NFC (never NFKC: '10²' is not '102'), curly quotes and dash
    variants unified, runs of whitespace one space. Hyphens, line-break hyphens, superscripts and every other
    character count: 're-sign' is not 'resign'. Never used to change the stored text."""
    t = unicodedata.normalize("NFC", text)
    t = t.replace("‘", "'").replace("’", "'").replace("“", '"').replace("”", '"')
    t = re.sub(r"[\u2012-\u2015]", "\u2013", t)   # figure/en/em dashes: one dash (hyphens and the minus sign untouched)
    return re.sub(r"\s+", " ", t).strip()


def _independent(first, second):
    """A second reading is its own regular file: never a link, never the same file as the first."""
    if os.path.islink(str(first)) or os.path.islink(str(second)):
        return False
    try:
        if os.path.samefile(str(first), str(second)):
            return False
        a, b = os.stat(str(first)), os.stat(str(second))
        return (a.st_dev, a.st_ino) != (b.st_dev, b.st_ino)
    except OSError:
        return False


def _parse_file(path):
    """parse_page on a file; an unreadable file (not UTF-8, an I/O error) is a validation error, never a crash that
    would leave the previous index in place."""
    try:
        text = path.read_text("utf-8")
    except (UnicodeDecodeError, OSError) as e:
        return {}, [], ["could not be read as UTF-8 text (%s): write it again" % type(e).__name__]
    return parse_page(text)


PAGE_NAME_RE = re.compile(r"page-(\d{3,})(\.second)?\.md")


def _check(source, strict=False):
    root = _project()
    folder = _page_dir(source)
    # The export goes first: whatever happens below, an earlier one never outlives this check.
    export_problem = clear_readings(source)
    plan = _load_plan(source)
    _no_links(folder)
    digest = plan.get("pdf_sha256") or ""
    pdf = plan.get("pdf")
    problems, pending, unconfirmed, disputed, stale, pages = [], [], [], [], [], {}
    confirmed = []   # (page, section title, the second reading's text) of every confirmed verbatim section
    try:
        current = _sha256(_inside(pdf)) if pdf else None
    except (ArchiveError, OSError):
        current = None
    # A missing or changed PDF makes every reading stale: nothing is confirmed until the pages are read again.
    pdf_ok = current is not None and current == digest
    if not pdf_ok:
        problems.append("%s %s since plan.json: run `source_pages.py plan` again and re-read the pages"
                        % (pdf or "the PDF", "is missing" if current is None else "changed"))
    planned = {e["page"]: e for e in plan.get("pages", [])}
    # Page files outside the plan (a shorter PDF re-planned) are stale, never silently ignored.
    for path in sorted((root / folder).iterdir()):
        if path.name in ("plan.json", "index.json") or (path.name.startswith(".index.json.") and path.name.endswith(".tmp")):
            continue
        m = PAGE_NAME_RE.fullmatch(path.name)
        prel = path.relative_to(root)
        if path.is_symlink() or not path.is_file():
            problems.append("%s: not a regular file (page files are plain files, never folders or links)" % prel)
            if m and int(m.group(1)) in planned and not m.group(2):
                stale.append(int(m.group(1)))
            continue
        if not m or path.name != page_file(source, int(m.group(1)), bool(m.group(2))).name:
            problems.append("%s: not part of the archive (files here: plan.json, index.json, page-NNN.md, "
                            "page-NNN.second.md)" % prel)
        elif int(m.group(1)) not in planned:
            problems.append("%s: page %s is not in this PDF's plan (stale)" % (prel, int(m.group(1))))
            stale.append(int(m.group(1)))
        elif m.group(2) and not (root / page_file(source, int(m.group(1)))).is_file():
            problems.append("%s: a second reading without a first reading of page %s" % (prel, int(m.group(1))))
    for page, entry in sorted(planned.items()):
        path = root / page_file(source, page)
        if path.exists() and not path.is_file():
            continue   # reported above (not a regular file)
        if not path.is_file() and not path.is_symlink():
            if entry.get("priority") == "now":
                pending.append(page)
            continue
        rel = path.relative_to(root)
        if path.is_symlink():
            problems.append("%s: is a link; page files are regular files" % rel)
            continue
        fields, sections, errors = _parse_file(path)
        # The page and the source come from the file's place; what the file says must agree.
        if fields.get("page") != page:
            errors.append("says page %s, but it is the file of page %d" % (fields.get("page"), page))
        if fields.get("source") != source:
            errors.append("says source %s, but it is in the archive of %s" % (fields.get("source"), source))
        if fields.get("pdf-sha256") and fields.get("pdf-sha256") != digest[:12]:
            errors.append("read from another version of the PDF (stale): read the page again")
        if not pdf_ok or fields.get("pdf-sha256") != digest[:12]:
            stale.append(page)
        if entry.get("needs_image") and entry.get("priority") != "if relevant" and fields.get("read") == "text-layer":
            errors.append("this page needs its image (%s) but says 'read: text-layer'" % "; ".join(entry["why"]))
        problems += ["%s: %s" % (rel, e) for e in errors]
        second, second_ok = {}, False
        spath = root / page_file(source, page, second=True)
        if spath.exists() or spath.is_symlink():
            srel = spath.relative_to(root)
            if not _independent(path, spath):
                problems.append("%s: not an independent second reading (a link to, or the same file as, the first)" % srel)
            elif not spath.is_file():
                problems.append("%s: not a regular file" % srel)
            else:
                sfields, ssections, serrors = _parse_file(spath)
                if sfields.get("page") != page:
                    serrors.append("says page %s, but it is the second reading of page %d" % (sfields.get("page"), page))
                if sfields.get("source") != source:
                    serrors.append("says source %s, but it is in the archive of %s" % (sfields.get("source"), source))
                if sfields.get("pdf-sha256") != digest[:12]:
                    serrors.append("pdf-sha256 differs from plan.json (another version of the PDF)")
                problems += ["%s: %s" % (srel, e) for e in serrors]
                second_ok = not serrors
                second = {t: body for t, tag, body in ssections if tag == "image-read verbatim"}
        counts = {tag: 0 for tag in TAGS}
        verbatim = []
        # Any validation error in either reading, or a stale reading, leaves every verbatim section unconfirmed.
        comparable = second_ok and not errors and page not in stale
        page_confirmed = []
        image_parts = 0
        for title, tag, body in sections:
            counts[tag] += 1
            if tag in ("image-read", "image-read verbatim"):
                image_parts += 1
            if tag != "image-read verbatim":
                continue
            other = second.get(title) if comparable else None
            state = ("unconfirmed" if other is None
                     else "confirmed" if normalise(other) == normalise(body) else "disputed")
            verbatim.append({"section": title, "state": state})
            (unconfirmed if state == "unconfirmed" else disputed if state == "disputed" else []).append(
                "page %d: %s" % (page, title))
            if state == "confirmed":
                page_confirmed.append((page, title, other))
        # For the protocol checks a reading of a page stands for the whole page (a cite of that page that it does not
        # match counts as disagreement), so only a page whose every image-read part is confirmed is exported.
        if page_confirmed and len(page_confirmed) == image_parts:
            confirmed.extend(page_confirmed)
        pages[str(page)] = {"file": path.name, "read": fields.get("read"), "text_layer": fields.get("text-layer"),
                            "sections": counts, "verbatim": verbatim, "sha256": _sha256(path),
                            "second_reading": spath.name if second_ok else None, "stale": page in stale}
    stale = sorted(set(stale))
    index = {"source": source, "pdf": pdf, "pdf_sha256": digest, "pdf_current": pdf_ok,
             "pages_total": len(planned), "pages_archived": len(pages),
             "pages_needing_image": sum(1 for e in planned.values() if e.get("needs_image")),
             "pending": pending, "unconfirmed": unconfirmed, "disputed": disputed, "stale": stale,
             "problems": len(problems), "pages": pages}
    if export_problem:
        problems.append(export_problem)
        index["problems"] = len(problems)
    _write_atomic(folder / "index.json", json.dumps(index, indent=2, ensure_ascii=False) + "\n")
    # Only after a complete check without problems, from the current PDF.
    exported = write_readings(source, digest, confirmed) if pdf_ok and not problems else 0
    if exported:
        print("%s: %d confirmed verbatim section(s) written for the protocol checks." % (EXPORT_NAME % source, exported))
    print("%s: %d of %d pages archived; %d may need an image." % (source, len(pages), index["pages_total"],
                                                                 index["pages_needing_image"]))
    for label, items in (("problem", problems), ("pending (`now` pages without a page file)", pending),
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
    return 1 if strict and (pending or unconfirmed or disputed or stale) else 0


# The protocol checks (hsenv.checks) read independent blind readings of a source from sourcetext/<source>#second*.txt,
# lines 'p<N> | <screen> | <kind> | <printed text>' under a 'format v3' first line. Confirmed archive wording (two
# independent image readings that agree, from the current PDF) is such a reading: check writes it here after a complete
# check, and removes it first thing on every check and plan, so it only ever holds what is confirmed now. hsenv accepts
# only #second-<digits> names, so the file is marked on line 2 and this tool never touches a file without the mark (a
# reader's own reading under that name is left alone and reported).
EXPORT_NAME = "%s#second-9.txt"
EXPORT_MARK = "# hs-archive-export v1"


def _export_path(source):
    _page_dir(source)   # a valid source name only: the file is always directly under sourcetext/
    return _project() / "sourcetext" / (EXPORT_NAME % source)


EXPORT_MARK_RE = re.compile(r"# hs-archive-export v1 source=([A-Za-z0-9_-][A-Za-z0-9_.-]{0,63}) pdf=([0-9a-f]{64})")


MARK_READ_LIMIT = 64 * 1024


def _read_mark(path):
    """(inode, device, marker match) of a regular file opened without following a link, or None (no file, a link, not
    a regular file, unreadable). Its first two lines are read whole (up to 64 KB); the marker is line 2, newline-
    terminated, and must match EXPORT_MARK_RE as a full line."""
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(str(path), flags)
    except OSError:
        return None
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            return None
        data = b""
        while data.count(b"\n") < 2 and len(data) < MARK_READ_LIMIT:
            chunk = os.read(fd, min(8192, MARK_READ_LIMIT - len(data)))
            if not chunk:
                break
            data += chunk
    except OSError:
        return None
    finally:
        os.close(fd)
    lines = data.split(b"\n")
    if len(lines) < 3:   # fewer than two newline-terminated lines
        return st.st_ino, st.st_dev, None
    try:
        second = lines[1].decode("utf-8")
    except UnicodeDecodeError:
        return st.st_ino, st.st_dev, None
    if second.endswith("\r"):   # a CRLF line (a Windows editor or checkout)
        second = second[:-1]
    return st.st_ino, st.st_dev, EXPORT_MARK_RE.fullmatch(second)


def _ours(path, source):
    """True when the file at path is this archive's export: a regular file (not a link) whose line 2 is the exact
    marker naming this source."""
    got = _read_mark(path)
    return bool(got and got[2] and got[2].group(1) == source)


def _link_back(src, dst):
    """Hard-link src at dst only if dst is free (atomic: fails when it exists), without following a link."""
    try:
        os.link(str(src), str(dst), follow_symlinks=False)
    except (NotImplementedError, TypeError):
        os.link(str(src), str(dst))


KEPT_DIR = Path(".humanstudy") / "tmp" / "kept"


def _keep_unique(moved, path):
    """Keep the moved entry (a file, a folder or a link) in a freshly made private folder under .humanstudy/tmp/kept/
    (never synced, exported or released; nothing else can be at its name there). Returns its project-relative path."""
    base = _project() / KEPT_DIR
    base.mkdir(parents=True, exist_ok=True)
    _no_links(KEPT_DIR)
    fresh = Path(tempfile.mkdtemp(prefix="%s-" % path.name.replace("#", "_"), dir=str(base)))
    target = fresh / path.name
    os.rename(str(moved), str(target))   # into a new empty folder: the name cannot exist
    return target.relative_to(_project()).as_posix()


def _put_back(moved, path):
    """Return a moved regular file to path by hard link, which never overwrites (FileExistsError if path was taken
    meanwhile); anything else (a folder, a link, a failed link, a taken name) is kept under .humanstudy/tmp/kept/.
    Never os.rename onto a name that may exist, and never leaves the .aside- name behind."""
    try:
        st = os.lstat(str(moved))
        if stat.S_ISREG(st.st_mode):
            _link_back(moved, path)
            os.unlink(str(moved))
            return "kept", None
    except OSError:
        pass
    return "renamed", _keep_unique(moved, path)


def _take_aside(path, source):
    """Atomically move a regular file at path to a unique hidden name in the same folder, then decide on the moved
    file: ('ours', moved) for this archive's export (the caller removes it), ('kept', None) when it is not ours and was
    put back at path, ('renamed', where) when it is not ours and could not be put back (kept under
    .humanstudy/tmp/kept/), ('untouched', None) for a folder or link at path, which is never moved, or ('absent', None).
    Ownership is decided on the moved file, which nothing else names, so a file written at path meanwhile is never
    removed. Residual risk: a writer that held path open writes into the moved file; that file is still checked for
    the marker before it is removed."""
    try:
        st = os.lstat(str(path))
    except FileNotFoundError:
        return "absent", None
    if not stat.S_ISREG(st.st_mode):
        return "untouched", None
    moved = path.parent / (".%s.aside-%s.tmp" % (path.name, uuid.uuid4().hex))
    try:
        os.rename(str(path), str(moved))
    except FileNotFoundError:
        return "absent", None
    got = _read_mark(moved)
    if got and got[2] and got[2].group(1) == source:
        return "ours", moved
    return _put_back(moved, path)


def _not_ours(path, how, name):
    if how == "renamed":
        return ("sourcetext/%s was not written by source_pages.py and could not be put back (its name was taken "
                "meanwhile): it is kept as %s" % (path.name, name))
    return ("sourcetext/%s was not written by source_pages.py: left untouched, and the archive's confirmed pages are "
            "not exported while it is there (rename it to the next free #second-<k> name)" % path.name)


def clear_readings(source):
    """Remove the archive's export, if any. Returns a problem when a file this tool did not write is at its name."""
    path = _export_path(source)
    if not (path.exists() or path.is_symlink()):
        return None
    _no_links(path.parent)
    how, what = _take_aside(path, source)
    if how == "ours":
        os.unlink(str(what))
        return None
    if how == "absent":
        return None
    return _not_ours(path, how, what)


_HSENV = None


def _hsenv():
    """hsenv's checks module (the engine the protocol checks run), or None when it cannot be imported."""
    global _HSENV
    if _HSENV is None:
        _HSENV = False
        here = Path(__file__).resolve()
        for cand in (_project() / ".opencode" / "hsenv", here.parents[2] / "runtime" / "hsenv", here.parents[2] / "hsenv"):
            if (cand / "hsenv" / "checks.py").is_file() and str(cand) not in sys.path:
                sys.path.insert(0, str(cand))
        try:
            from hsenv import checks as _hc   # noqa: E402
            _HSENV = _hc
        except Exception:  # noqa: BLE001 - without hsenv, text with markup characters is not exported
            _HSENV = False
    return _HSENV or None


def _round_trips(page, line, field):
    """True when hsenv reads the exported line back as exactly this text: one plain `text` line on the page, no style
    field, and its content (after hsenv strips its reader marks, [value …], style fields and pipes) equal to the
    wording. Without hsenv, only text free of its markup characters ('[', ']', '|') is exported."""
    hc = _hsenv()
    if hc is None:
        return not any(ch in field for ch in "[]|")
    try:
        rows = hc._reading_lines_c(line, frozenset([page]), (), True)
        if len(rows) != 1:
            return False
        row = rows[0]
        return row["kind"] == "text" and not row["style"] and set(row["fields"]) == {hc._norm(field)}
    except Exception:  # noqa: BLE001 - anything hsenv cannot read is left out
        return False


def write_readings(source, digest, confirmed):
    """Write sourcetext/<source>#second-9.txt from confirmed archive wording: the second reader's text, unchanged,
    one line per paragraph (line breaks inside a paragraph become spaces), on its page. A page with a paragraph hsenv
    could not read unchanged is left out (the checks then need their own blind reading of it). Returns the number of
    sections written. The caller has already removed any earlier export (clear_readings)."""
    path = _export_path(source)
    by_page = {}
    for page, title, text in confirmed:
        by_page.setdefault(page, []).append((title, text))
    lines, written = [], 0
    for page in sorted(by_page):
        out = []
        for title, text in sorted(by_page[page]):
            screen = " ".join(title.replace("|", "/").split())
            for paragraph in re.split(r"\n\s*\n", text.strip()):
                field = " ".join(paragraph.split())
                if not field:
                    continue
                line = "p%d | %s | text | %s" % (page, screen, field)
                if not _round_trips(page, line, field):
                    out = None
                    break
                out.append(line)
            if out is None:
                break
        if out:
            lines += out
            written += len(by_page[page])
    if not lines or not re.fullmatch(r"[0-9a-f]{64}", digest or ""):
        return 0
    head = ["format v3 · archive export",
            "%s source=%s pdf=%s" % (EXPORT_MARK, source, digest),
            "# Written by source_pages.py check from confirmed second readings of sourcetext/pages/%s/. Removed and "
            "rewritten on every check; never edit by hand." % source]
    folder = _no_links(path.parent)
    folder.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".%s." % path.name, suffix=".tmp", dir=str(folder))
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as f:   # LF on every system
            f.write("\n".join(head + lines) + "\n")
        # Only over nothing or our own export: an existing file is moved aside and judged there (atomic), never
        # replaced in place; the new file is then linked in, which fails if anything took the name meanwhile.
        if path.exists() or path.is_symlink():
            how, what = _take_aside(path, source)
            if how == "ours":
                os.unlink(str(what))
            elif how != "absent":
                print("note: " + _not_ours(path, how, what))
                return 0
        try:
            _link_back(tmp, path)
        except FileExistsError:
            return 0
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)
    return written


def check(source, strict=False):
    """_check, guarded: whatever stops it (an unreadable plan or page, a bad path, a deeply nested file), the index
    is rewritten as checked-and-failed, so an earlier 'confirmed' never survives a check that could not finish."""
    try:
        return _check(source, strict)
    except (Exception, ArchiveError) as e:  # noqa: BLE001 - every failure must invalidate (ArchiveError is a SystemExit)
        try:
            folder = _page_dir(source)
            if folder.is_dir() and not folder.is_symlink():
                failed = {"source": source, "check_failed": "%s: %s" % (type(e).__name__, str(e)[:300]),
                          "pending": [], "unconfirmed": ["all pages (the check could not finish)"], "disputed": [],
                          "stale": [], "problems": 1, "pages": {}}
                _write_atomic(folder / "index.json", json.dumps(failed, indent=2, ensure_ascii=False) + "\n")
            clear_readings(source)   # nothing counts as confirmed for the protocol checks either
        except Exception:  # noqa: BLE001 - the original error is the one to report
            pass
        if isinstance(e, ArchiveError):
            raise
        print("check could not finish (%s): nothing on these pages counts as confirmed; fix the file and check again"
              % type(e).__name__)
        return 1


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
    p = sub.add_parser("plan")
    p.add_argument("pdf")
    p.add_argument("--source", default="paper")
    r = sub.add_parser("render")
    r.add_argument("pdf")
    r.add_argument("--source", default="paper")
    r.add_argument("--later", action="store_true")
    r.add_argument("--pages", type=lambda s: [int(x) for x in s.split(",") if x.strip()])
    c = sub.add_parser("check")
    c.add_argument("--source", default="paper")
    c.add_argument("--strict", action="store_true")
    args = parser.parse_args(argv)
    if args.cmd == "plan":
        return plan(args.pdf, args.source)
    if args.cmd == "render":
        return render(args.pdf, args.source, args.later, args.pages)
    return check(args.source, args.strict)


if __name__ == "__main__":
    sys.exit(main())
