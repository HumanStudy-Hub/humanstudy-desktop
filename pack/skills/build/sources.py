#!/usr/bin/env python3
"""Record the files a study was built from in sources/SOURCE.json: path, SHA-256, size and license.

    python .opencode/skills/build/sources.py .                         write or refresh sources/SOURCE.json
    python .opencode/skills/build/sources.py . --license paper.pdf=CC-BY-4.0 \\
                                              --license-evidence "paper.pdf=p. 1 footer: 'CC BY 4.0'"
    python .opencode/skills/build/sources.py . --check                 exit 1 when the record is missing or stale

Recorded files: the paper (program.json source.filename, else paper.pdf), every file under sources/ and
every file an evidence record cites by `path`. A license is the one the file itself (or the page that
served it) states; otherwise "unknown". Never guess one. Files under sources/researcher/ are materials the
researcher supplied: they are always recorded as `researcher-supplied`; files under sources/private/ (public but
without an open license) are recorded `private`; no export publishes either. A downloaded file also records
--url, --linked (how it is tied to this paper) and --source-version; keep `searches` (where the build looked)
at the top level. A rerun
refreshes hashes and sizes and keeps the license, evidence and any other keys already written (by you or the researcher).

A PDF's printed license statement is read automatically ("This article is licensed under a Creative Commons
Attribution 4.0 International License", "It is made available under a CC-BY-NC-ND 4.0 International
license", "distributed under the terms of the Creative Commons Attribution License"): a file recorded as
`unknown` gets that license with the page and sentence as licenseEvidence, and --check fails while a file
is `unknown` although it prints a statement. Only statements about the document itself count (Open Access,
this article / work / preprint, made available, distributed under the terms); a license named for a figure
or a dataset does not. A Creative Commons license printed without a version is recorded without one
("CC-BY"). --license overrides it.
Standard library (the PDF reader of check_quotes.py when available).
"""
import argparse
import hashlib
import json
import posixpath
import re
import sys
import unicodedata
from pathlib import Path

NAME = "sources/SOURCE.json"
SKIP = {".DS_Store", "SOURCE.json"}


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def load(path):
    try:
        data = json.loads(Path(path).read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except (OSError, ValueError):
        return None


CC = re.compile(r"creative\s*commons\s*(?:attribution|cc0|zero|public\s*domain)|\bcc[\s-]?(?:by|0)\b", re.I)
# the statement must be about the paper itself: "Open Access", "This article/work/paper/preprint ..."
ABOUT_ITSELF = re.compile(r"open\s*access|this\s*(?:open\s*access\s*)?(?:article|work|paper|preprint|manuscript|chapter|"
                          r"is\s*an\s*open)|\bit\s*is\s*(?:made\s*available|distributed|licensed)\s*under", re.I)
NOT_ITSELF = re.compile(r"\b(?:figures?|fig\.|images?|photos?|data(?:set)?s?|code|software|materials?|adapted|reproduced|"
                        r"icons?|maps?|scripts?|pre-?registrations?|responses|supplement(?:ary|al)?|osf|repositor(?:y|ies)|"
                        r"stimul(?:i|us)|questionnaires?|analys[ie]s|appendi(?:x|ces)|github|zenodo|figshare)\b", re.I)
CC_URL = re.compile(r"creativecommons\s*\.\s*org\s*/\s*(?:licen[sc]es\s*/\s*([a-z][a-z\s-]*?)\s*/\s*([1-4]\s*\.\s*0)|"
                    r"publicdomain\s*/\s*zero)", re.I)


def spdx(statement):
    """The license a Creative Commons statement names, e.g. CC-BY-4.0, CC-BY-NC-ND-4.0, CC0-1.0, or CC-BY."""
    t = re.sub(r"\s+", " ", statement).lower().replace("‐", "-").replace("–", "-")
    end = re.search(r"licen[sc]e", t)
    t = t[:end.end() + 12] if end else t   # the license's name (and a version right after it), not the sentence
    if re.search(r"\bcc0\b|cc zero|public ?domain ?dedication|creative ?commons ?zero", t):
        return "CC0-1.0"
    parts = ["CC-BY"]
    if re.search(r"non-? ?commercial|\bnc\b", t):
        parts.append("NC")
    if re.search(r"no-? ?deriv|\bnd\b", t):
        parts.append("ND")
    if re.search(r"share-? ?alike|\bsa\b", t):
        parts.append("SA")
    version = re.search(r"\b([1-4]\.0)\b", t)
    return "-".join(parts) + ("-" + version.group(1) if version else "")


def url_license(text):
    """The license a creativecommons.org URL names (by-nc-nd/4.0 -> CC-BY-NC-ND-4.0), or None."""
    m = CC_URL.search(text or "")
    if not m:
        return None
    if not m.group(1):
        return "CC0-1.0"
    kinds = re.sub(r"\s+", "", m.group(1)).lower().split("-")
    if not kinds or kinds[0] != "by":
        return None
    return "-".join(["CC"] + [k.upper() for k in kinds]) + "-" + re.sub(r"\s+", "", m.group(2))


def printed_license(path):
    """(license, "p. N: <sentence>") from the PDF's own license statement, or None."""
    try:
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        from check_quotes import Pdf
        pages = Pdf(path).load()
    except Exception:
        return None
    best = None
    for number, text in enumerate(pages or [], 1):
        flat = re.sub(r"\s+", " ", re.sub(r"(\w)-\s*\n\s*(\w)", r"\1\2", text or ""))
        for m in CC.finditer(flat):
            left = flat.rfind(". ", 0, m.start())
            start = max(left + 2 if left >= 0 else 0, m.start() - 250)
            stop = flat.find(". ", m.end())
            sentence = flat[start:stop + 1 if 0 <= stop < m.end() + 300 else m.end() + 150].strip()
            before = flat[start:m.start()]
            if not ABOUT_ITSELF.search(sentence) or NOT_ITSELF.search(before):
                continue
            named = spdx(flat[m.start():m.end() + 80])
            linked = url_license(flat[m.start():stop if 0 <= stop < m.end() + 400 else m.end() + 400])   # same sentence
            if linked and (not re.search(r"\d\.0$", named) or linked.startswith(named.rsplit("-", 1)[0])):
                named = linked   # the URL carries the version (and the NC/ND/SA terms) the sentence may leave out
            found = (named, "p. %d: %s" % (number, sentence[:300]))
            # prefer a statement that names a version; then the first one
            if best is None or (re.search(r"\d\.0$", found[0]) and not re.search(r"\d\.0$", best[0])):
                best = found
    return best


def paper_name(root, program):
    """paper.pdf, else program.json source.filename: the file check_quotes.py reads page numbers from."""
    if (root / "paper.pdf").is_file():
        return "paper.pdf"
    return ((program or {}).get("source") or {}).get("filename")


def inside(root, rel):
    try:
        (root / rel).resolve().relative_to(root.resolve())
        return True
    except ValueError:
        return False


def source_files(root, program):
    """Project-relative paths of the files the program was built from, the paper first."""
    out = []
    paper = paper_name(root, program)
    if paper and (root / paper).is_file():
        out.append(paper)
    if (root / "sources").is_dir():
        out += sorted(p.relative_to(root).as_posix() for p in (root / "sources").rglob("*")
                      if p.is_file() and p.name not in SKIP and not any(x.startswith(".") for x in p.relative_to(root).parts))
    for e in (program or {}).get("evidence") or []:
        rel = e.get("path") if isinstance(e, dict) else None
        if rel and inside(root, rel) and (root / rel).is_file():
            out.append(Path(rel).as_posix())
    # One record per file: './sources//a.pdf' from the program and 'sources/a.pdf' from the folder (or an NFC and an
    # NFD spelling) are one file, recorded under its first normalised spelling as found (so it can still be opened).
    seen = {}
    for rel in out:
        # an absolute evidence path (inside the project, checked by inside()) is kept as given: stripping its leading
        # '/' would make it a different, relative path
        # distinct names on disk stay distinct (no NFC or case merge): the key is the normalised path as found
        key, keep = (("abs:" + Path(rel).as_posix(), Path(rel).as_posix()) if Path(rel).is_absolute()
                     else (norm_rel(rel), norm_rel(rel)))
        if keep and key not in seen:
            seen[key] = keep
    return list(seen.values())


RESEARCHER_DIR = "sources/researcher/"
PRIVATE_DIR = "sources/private/"
RESEARCHER_LICENSE = "researcher-supplied"


LICENCE_KEYS = ("license", "licenseEvidence", "batchLicence")
CHANGED_NOTE = "licence needs re-checking: the file changed since its licence was recorded"


def norm_rel(rel):
    """check_materials.py norm_rel: '\\' to '/', posixpath.normpath, leading '/' removed, '.' to ''."""
    rel = str(rel or "").replace("\\", "/")
    if not rel:
        return ""
    rel = posixpath.normpath(rel)
    return "" if rel == "." else rel.lstrip("/")


def nkey(rel):
    """A record's path as stored: norm_rel, then Unicode NFC (one spelling of 'café.pdf')."""
    return unicodedata.normalize("NFC", norm_rel(rel))


def pkey(rel):
    """The key privacy designations match on: nkey, case-folded (a case-insensitive disk opens either spelling)."""
    return nkey(rel).casefold()


def _designated(f):
    """True for a record that carries a privacy designation: private: true or a researcher-supplied licence."""
    return f.get("private") is True or str(f.get("license") or "").strip().lower() == RESEARCHER_LICENSE


def _sha_key(value):
    return value.lower() if isinstance(value, str) and re.fullmatch(r"[0-9a-fA-F]{64}", value) else None


def record(root, rel, old):
    path = root / rel
    entry = dict(old or {})
    digest = sha256(path)
    # A licence was recorded for the file with the old hash: a different file at this path inherits none of it (the
    # caller passes the new file's licence explicitly, or a printed licence is read from it again). Only a valid
    # previous hash equal to the new one (any case) keeps it; a missing-but-present or malformed one counts as
    # changed. Privacy designations are never dropped: "private" stays, and a researcher-supplied licence stays.
    prev = old.get("sha256") if isinstance(old, dict) else None
    same = isinstance(prev, str) and re.fullmatch(r"[0-9a-fA-F]{64}", prev) is not None and prev.lower() == digest
    researcher = str(entry.get("license") or "").strip().lower() == RESEARCHER_LICENSE
    if isinstance(old, dict) and "sha256" in old and not same and not researcher:
        for key in LICENCE_KEYS:
            entry.pop(key, None)
        entry["licenseNote"] = CHANGED_NOTE
    elif entry.get("licenseNote") == CHANGED_NOTE and entry.get("license") not in (None, "", "unknown"):
        entry.pop("licenseNote")
    entry.update({"path": rel, "sha256": digest, "bytes": path.stat().st_size})
    entry.setdefault("license", "unknown")
    if rel.lower().startswith(RESEARCHER_DIR):  # the researcher's own materials: used in this project, never published
        entry["license"] = RESEARCHER_LICENSE
        entry.setdefault("licenseEvidence", "supplied by the researcher for this project; kept out of every export")
    if rel.lower().startswith(PRIVATE_DIR):  # public, but without an open license: used in this project only
        entry["private"] = True
    return entry


def build(root, licenses=None, evidence=None, extra=None):
    root = Path(root).resolve()
    program = load(root / "program.json") or {}
    old = load(root / NAME) or {}
    # INVARIANT: a refresh is privacy-monotone. Every input record carrying a privacy designation (private: true or
    # a researcher-supplied licence; any path form, any or no path, any sha256) is kept verbatim in the output, beside
    # the canonical records written for the current files; only records without a designation are deduplicated or
    # dropped. Canonical records also take over designations by path (NFC, case-folded) and by content (sha256).
    entries = [f for f in old.get("files") or [] if isinstance(f, dict)]
    designated = [f for f in entries if _designated(f)]
    records = [f for f in entries if isinstance(f.get("path"), str)]
    # One canonical record per file: the last record whose normalised path (norm_rel, as on disk) is the file's.
    known = {norm_rel(f["path"]): f for f in records}
    privacy, by_hash = {}, {}
    for f in entries:
        marks = [privacy.setdefault(pkey(f["path"]), {})] if isinstance(f.get("path"), str) else []
        if _sha_key(f.get("sha256")):
            marks.append(by_hash.setdefault(_sha_key(f.get("sha256")), {}))
        for mark in marks:
            if f.get("private") is True:
                mark["private"] = True
            if str(f.get("license") or "").strip().lower() == RESEARCHER_LICENSE:
                mark["researcher"] = f.get("licenseEvidence") or mark.get("researcher") or ""
    paper = norm_rel(paper_name(root, program) or "")
    if isinstance(old.get("pdf"), dict) and old["pdf"].get("filename"):
        known.setdefault(norm_rel(old["pdf"]["filename"]), {k: v for k, v in old["pdf"].items() if k in ("license", "licenseEvidence", "sha256")})
    files = []
    for rel in source_files(root, program):
        entry = record(root, rel, known.get(norm_rel(rel)))
        mark = dict(privacy.get(pkey(rel), {}))
        for k, v in by_hash.get(entry["sha256"], {}).items():
            mark.setdefault(k, v)
        if mark.get("private"):
            entry["private"] = True
        if "researcher" in mark:
            entry["license"] = RESEARCHER_LICENSE
            if mark["researcher"] and not entry.get("licenseEvidence"):
                entry["licenseEvidence"] = mark["researcher"]
            entry.pop("licenseNote", None)
        files.append(entry)
    for f in files:
        if f.get("private") is True and f.get("license") in (None, "", "unknown"):
            pass   # a private file's licence is never read and applied from the PDF
        elif f.get("license") in (None, "", "unknown") and f["path"].lower().endswith(".pdf"):
            printed = printed_license(root / f["path"])
            if printed:
                f["license"], f["licenseEvidence"] = printed
        given = {nkey(k): v for k, v in (licenses or {}).items()}
        if nkey(f["path"]) in given:
            if f["path"].lower().startswith(RESEARCHER_DIR) or str(f.get("license") or "").strip().lower() == RESEARCHER_LICENSE \
                    or f.get("private") is True:
                # A privacy designation wins over an explicit licence: it is kept, the request is recorded beside it.
                f["licenseRequested"] = given[nkey(f["path"])]
                print("note: %s is private or researcher-supplied; the licence %r was recorded as licenseRequested, not applied"
                      % (f["path"], given[nkey(f["path"])]), file=sys.stderr)
            else:
                f["license"] = given[nkey(f["path"])]
        ev = {nkey(k): v for k, v in (evidence or {}).items()}
        if nkey(f["path"]) in ev and str(f.get("license") or "").strip().lower() != RESEARCHER_LICENSE:
            f["licenseEvidence"] = ev[nkey(f["path"])]
        if f.get("licenseNote") == CHANGED_NOTE and f.get("license") not in (None, "", "unknown"):
            f.pop("licenseNote")   # the new file's licence was given or read again
        for key, values in (extra or {}).items():   # url, linkedToPaper, version of a downloaded file
            values = {nkey(k): v for k, v in values.items()}
            if nkey(f["path"]) in values:
                f[key] = values[nkey(f["path"])]
    note_supplements(files, paper)
    src = program.get("source") or {}
    out = dict(old)
    out["schemaVersion"] = 1
    paper_meta = dict(old.get("paper") or {})
    for k in ("title", "doi"):
        if src.get(k) and not paper_meta.get(k):
            paper_meta[k] = src[k]
    out["paper"] = paper_meta
    pdf = next((f for f in files if nkey(f["path"]) == nkey(paper)), None)
    if pdf:  # the summary the audit and the app read; same values as its files[] entry
        base = {k: v for k, v in (old.get("pdf") or {}).items() if k not in LICENCE_KEYS + ("licenseNote",)}
        out["pdf"] = dict(base, filename=paper, sha256=pdf["sha256"], bytes=pdf["bytes"], license=pdf["license"],
                          **{k: pdf[k] for k in ("licenseEvidence", "licenseNote") if k in pdf})
        out["pdf"].setdefault("builtFrom", "the PDF the program's page numbers refer to")
    out["files"] = files + [dict(f) for f in designated]   # designated input records, verbatim, whatever else changed
    return out


OPEN_DIR = "sources/open/"
SUPPLEMENT_NOTE = "supplement of CC BY article, no own licence"


def note_supplements(files, paper):
    """A file served beside a CC BY article (its SI or ESM) that states no licence of its own keeps license unknown
    and says so in licenseNote: the article's licence does not cover it by default, so it stays out of
    sources/open/ and out of every export."""
    pdf = next((f for f in files if nkey(f["path"]) == nkey(paper)), None)
    if not pdf or not str(pdf.get("license") or "").upper().startswith("CC-BY"):
        return
    for f in files:
        if f is pdf or f.get("license") not in (None, "", "unknown") or f.get("licenseNote") \
                or f["path"].lower().startswith((RESEARCHER_DIR, OPEN_DIR)):
            continue
        f["licenseNote"] = "%s (the article is %s)" % (SUPPLEMENT_NOTE, pdf["license"])


BATCH_LIST = "SOURCES.json"   # a batch's list of papers (stage 1): one entry per paper, keyed by slug
ESM = re.compile(r"(?i)\b(?:esm|si|supplement(?:ary|al)?|supp|appendi(?:x|ces))\b")
OPEN_WORDS = re.compile(r"(?i)\bcc[- ]?by\b|\bcc0\b|creative commons|open licen[cs]e")
NONE_WORDS = re.compile(r"(?i)\bno\s+licen[cs]e|\bnot\s+licen[cs]ed|without\s+(?:a\s+)?licen[cs]e")
OSF_CLAUSE = re.compile(r"(?i)\bOSF\s+([a-z0-9]{5})\b")


def batch_entry(root, program=None):
    """This project's entry in a batch SOURCES.json in its folder, its parent or grandparent; None without one."""
    root = Path(root).resolve()
    doi = str(((program or {}).get("source") or {}).get("doi") or "").lower()
    for folder in (root, root.parent, root.parent.parent):
        try:
            data = json.loads((folder / BATCH_LIST).read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        entries = data if isinstance(data, list) else data.get("papers") if isinstance(data, dict) else None
        for e in entries if isinstance(entries, list) else []:
            if isinstance(e, dict) and (e.get("slug") == root.name or doi and str(e.get("doi") or "").lower() == doi):
                return e
    return None


def _same_osf(url, lookup_urls):
    tail = str(url or "").rstrip("/").rsplit("/", 1)[-1].lower()
    return bool(tail) and any(u.rstrip("/").rsplit("/", 1)[-1].lower() == tail for u in lookup_urls if u)


def batch_disagreements(root, data, program=None):
    """[(message, fix)] where the batch list's licence for this paper's materials disagrees with SOURCE.json. A
    file entry that records `batchLicence` (what the list says and why SOURCE.json differs) is settled."""
    entry = batch_entry(root, program)
    if not entry:
        return []
    said = str(entry.get("materialsLicence") or "")
    files = [f for f in data.get("files") or [] if isinstance(f, dict) and isinstance(f.get("path"), str)
             and not f.get("batchLicence")]
    lookups = [x for x in data.get("licenceLookups") or [] if isinstance(x, dict)]
    out = []
    fix = ("check the licence where the file or its page states it; record it (sources.py --license), or record "
           "batchLicence on the file entry: what the batch list says and why it does not apply")
    for clause in (c.strip() for c in re.split(r"[;\n]", said)):
        if not clause:
            continue
        says_none = bool(NONE_WORDS.search(clause))
        says_open = bool(OPEN_WORDS.search(clause)) and not says_none
        if ESM.search(clause) and says_open:
            names = {str(n).lower() for n in entry.get("supplements") or []}
            for f in files:
                base = f["path"].rsplit("/", 1)[-1].lower()
                if (base in names or not names and ESM.search(base)) and f.get("license") in (None, "", "unknown"):
                    out.append(("%s records %s with license unknown, but the batch list (%s) says \"%s\""
                                % (NAME, f["path"], BATCH_LIST, clause), fix))
        m = OSF_CLAUSE.search(clause)
        if not m:
            continue
        node = m.group(1).lower()
        urls = [str(x.get("url") or "") for x in lookups
                if any(isinstance(p, dict) and str(p.get("id") or "").lower() == node for p in x.get("projects") or [])]
        for f in files:
            if not f.get("url") or not _same_osf(f["url"], urls):
                continue
            lic = str(f.get("license") or "")
            is_open = lic.upper().startswith(("CC-BY", "CC0"))
            if (says_none and is_open) or (says_open and not is_open):
                out.append(("%s records %s as %s, but the batch list (%s) says \"%s\""
                            % (NAME, f["path"], lic or "unknown", BATCH_LIST, clause), fix))
    return out


def problems(root):
    """What is missing or stale in sources/SOURCE.json, as (message, fix) pairs (findings() without warnings)."""
    return findings(root)[0]


def findings(root):
    """(problems, warnings). The batch-list rule (batch_disagreements) came with build contract 3: below
    study.json buildContract 3 its findings are warnings, so a project that was ready stays ready."""
    root = Path(root).resolve()
    out, data, program = _problems(root)
    batch = batch_disagreements(root, data, program) if data is not None else []
    if not batch:
        return out, []
    here = str(Path(__file__).resolve().parent)
    if here not in sys.path:
        sys.path.insert(0, here)
    import contract
    if contract.project_strict(root):
        return out + batch, []
    return out, [(m + contract.OLDER_THAN_3, h) for m, h in batch]


def _problems(root):
    """(problems without the batch-list rule, SOURCE.json or None, program.json)."""
    fix = "run the build skill's sources.py on the project folder"
    data = load(root / NAME)
    if data is None:
        return [("%s is missing: the paper's hash and license are not recorded" % NAME, fix)], None, {}
    program = load(root / "program.json") or {}
    recorded = {f.get("path"): f for f in data.get("files") or [] if isinstance(f, dict)}
    out = []
    for rel in source_files(root, program):
        f = recorded.get(rel)
        if f is None:
            out.append(("%s does not record %s" % (NAME, rel), fix))
        elif f.get("sha256") != sha256(root / rel):
            out.append(("%s: the SHA-256 of %s changed since it was recorded" % (NAME, rel), fix))
        elif not f.get("license"):
            out.append(("%s: %s has no license entry" % (NAME, rel), 'record the stated license, or "unknown"'))
        elif f.get("license") == "unknown" and rel.lower().endswith(".pdf"):
            printed = printed_license(root / rel)
            if printed:
                out.append(("%s: %s is recorded as license unknown, but it prints one (%s): %s"
                            % (NAME, rel, printed[0], printed[1][:160]), fix + " (it records the printed license)"))
    paper = paper_name(root, program)
    if not paper or not (root / paper).is_file():
        out.append(("the paper (%s) is not in the project folder, so its hash cannot be recorded" % (paper or "paper.pdf"),
                    "put the PDF the page numbers refer to at paper.pdf"))
    elif ((data.get("pdf") or {}).get("sha256") != sha256(root / paper)):
        out.append(("%s#pdf does not hold the current SHA-256 of %s" % (NAME, paper), fix))
    return out, data, program


def pairs(values, flag):
    out = {}
    for v in values or []:
        if "=" not in v:
            sys.exit("%s expects PATH=VALUE, got %r" % (flag, v))
        k, val = v.split("=", 1)
        out[Path(k).as_posix()] = val
    return out


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("root", nargs="?", default=".")
    ap.add_argument("--check", action="store_true")
    ap.add_argument("--license", action="append", metavar="PATH=LICENSE", help="the license the file states")
    ap.add_argument("--license-evidence", action="append", metavar="PATH=TEXT", help="where it says so")
    ap.add_argument("--url", action="append", metavar="PATH=URL", help="where a downloaded file came from")
    ap.add_argument("--linked", action="append", metavar="PATH=TEXT",
                    help="how a downloaded file is tied to this paper (linked from p. 9; DOI on the OSF page)")
    ap.add_argument("--source-version", action="append", metavar="PATH=TEXT",
                    help="which version it is (published SI, preprint v2, OSF snapshot of a date)")
    a = ap.parse_args(argv)
    root = Path(a.root)
    if a.check:
        found, older = findings(root)
        for msg, hint in found:
            print("PROBLEM %s\n        fix: %s" % (msg, hint))
        for msg, hint in older:
            print("WARN    %s\n        fix: %s" % (msg, hint))
        print("FAIL %d problem(s) in %s" % (len(found), NAME) if found else "PASS %s" % NAME)
        return 1 if found else 0
    data = build(root, pairs(a.license, "--license"), pairs(a.license_evidence, "--license-evidence"),
                 {"url": pairs(a.url, "--url"), "linkedToPaper": pairs(a.linked, "--linked"),
                  "version": pairs(a.source_version, "--source-version")})
    (root / "sources").mkdir(exist_ok=True)
    (root / NAME).write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    for f in data["files"]:
        print("%s  %s  %d bytes  license: %s" % (f["sha256"][:12], f["path"], f["bytes"], f["license"]))
    print("wrote %s (%d files)" % (NAME, len(data["files"])))
    return 0


if __name__ == "__main__":
    sys.exit(main())
