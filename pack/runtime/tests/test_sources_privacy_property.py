"""Property: a sources.py refresh is privacy-monotone. For every file on disk, if research capture would refuse it
before the refresh (the rule of app/src/main/telemetry-core.ts archiveMayBeCollected, ported below), it still
refuses it after. Random SOURCE.json inputs: path forms (./, //, case, NFC/NFD, missing or non-string), valid,
invalid and upper-case hashes, duplicates, moved files, files outside the inventory."""
import json
import random
import re
import shutil
import sys
import tempfile
import unicodedata
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "skills" / "build"))
import sources  # noqa: E402

OPEN = re.compile(r"^(?:CC-BY(?:-(?:NC|ND|SA))*(?:-[1-4]\.0)?|CC0-1\.0|CC0|PDDL-1\.0|ODC-By-1\.0|ODbL-1\.0|MIT|"
                  r"Apache-2\.0|BSD-[23]-Clause|GPL-[23]\.0(?:-only|-or-later)?|LGPL-[23]\.[01](?:-only|-or-later)?|"
                  r"MPL-2\.0|Unlicense|public-domain)$", re.I)
PRIVATE_PATH = re.compile(r"(?:^|/)sources/+(?:private|researcher|quarantine)(?:/|$)|(?:^|/)original-text/", re.I)


def ts_norm_rel(p):
    p = p.replace("\\", "/")
    if not p:
        return ""
    absolute, out = p.startswith("/"), []
    for part in p.split("/"):
        if part in ("", "."):
            continue
        if part == "..":
            if out and out[-1] != "..":
                out.pop()
            elif not absolute:
                out.append("..")
            continue
        out.append(part)
    return "/".join(out)


def collectable(rel, sha, data):
    """telemetry-core.ts archiveMayBeCollected for a resolved project-relative path."""
    if PRIVATE_PATH.search(rel):
        return False
    if data == "invalid" or (data is not None and not isinstance(data, dict)):
        return False
    files = [] if data is None else data.get("files")
    if files is not None and not isinstance(files, list):
        return False

    def key(p):
        parts = [x for x in unicodedata.normalize("NFC", p.replace("\\", "/")).lower().split("/") if x not in ("", ".")]
        return None if ".." in parts else "/".join(parts)

    mine, last = {key(rel)}, None
    for e in files or []:
        if not isinstance(e, dict):
            continue
        k = key(e["path"]) if isinstance(e.get("path"), str) else "__none__"
        same = (k is None or k in mine) or (isinstance(e.get("sha256"), str) and e["sha256"].lower() == sha)
        lic = e["license"].strip().lower() if isinstance(e.get("license"), str) else ""
        if same and (e.get("private") is True or lic == "researcher-supplied"):
            return False
        if isinstance(e.get("path"), str) and ts_norm_rel(e["path"]) == rel:
            last = e
    n = ts_norm_rel(rel)
    in_sources = n.lower().startswith("sources/") and not n.lower().startswith("sources/open/") and n != "sources/SOURCE.json"
    if not in_sources:
        return True
    if not last or not isinstance(last.get("license"), str) or not OPEN.match(last["license"]):
        return False
    if "sha256" in last:
        v = last["sha256"]
        return isinstance(v, str) and re.fullmatch(r"[0-9a-fA-F]{64}", v) is not None and v.lower() == sha
    return True


def designated_refusal(rel, sha, data):
    """True when a private / researcher-supplied record matches rel (by path or hash): what no licence can lift."""
    if PRIVATE_PATH.search(rel):
        return True
    files = data.get("files") if isinstance(data, dict) else None
    if not isinstance(files, list):
        return False
    key = lambda p: "/".join(x for x in unicodedata.normalize("NFC", p.replace("\\", "/")).lower().split("/") if x not in ("", "."))
    for e in files:
        if not isinstance(e, dict):
            continue
        same = (isinstance(e.get("path"), str) and (key(e["path"]) == key(rel) or ".." in e["path"].split("/"))) or \
            (isinstance(e.get("sha256"), str) and e["sha256"].lower() == sha)
        lic = e["license"].strip().lower() if isinstance(e.get("license"), str) else ""
        if same and (e.get("private") is True or lic == "researcher-supplied"):
            return True
    return False


NAMES = ["sources/a.csv", "sources/b.csv", "sources/open/c.csv", "sources/café.csv", "other/z.csv", "d.csv"]


def path_forms(rng, rel):
    return rng.choice([rel, "./" + rel, rel.replace("/", "//"), rel.upper(), unicodedata.normalize("NFD", rel),
                       "sources/private/moved.csv", "gone/old.csv", None, 5])


class PrivacyMonotone(unittest.TestCase):
    def test_refresh_never_makes_a_refused_file_collectable(self):
        rng = random.Random(20261215)
        checked = 0
        for _ in range(300):
            root = Path(tempfile.mkdtemp())
            try:
                present = rng.sample(NAMES, rng.randint(1, len(NAMES)))
                shas = {}
                for rel in present:
                    (root / rel).parent.mkdir(parents=True, exist_ok=True)
                    (root / rel).write_text("%s %d\n" % (rel, rng.randint(0, 2)), "utf-8")
                for rel in present:
                    shas[rel] = sources.sha256(root / rel)
                records = []
                for _ in range(rng.randint(0, 8)):
                    target = rng.choice(NAMES)
                    rec = {}
                    form = path_forms(rng, target)
                    if form is not None:
                        rec["path"] = form
                    cur = shas.get(target, "e" * 64)
                    sha = rng.choice([cur, cur.upper(), "f" * 64, "123", None, "missing"])
                    if sha != "missing":
                        rec["sha256"] = sha
                    lic = rng.choice(["MIT", "unknown", "researcher-supplied", " Researcher-Supplied", "CC-BY-4.0", None])
                    if lic is not None:
                        rec["license"] = lic
                    if rng.random() < 0.3:
                        rec["private"] = rng.choice([True, False])
                    records.append(rec)
                (root / "sources").mkdir(exist_ok=True)
                (root / "sources" / "SOURCE.json").write_text(json.dumps({"files": records}), "utf-8")
                if rng.random() < 0.5:
                    (root / "program.json").write_text(json.dumps({"evidence": [{"path": rng.choice(["./sources//a.csv", "d.csv", "other/z.csv"])}]}), "utf-8")
                before = json.loads((root / "sources" / "SOURCE.json").read_text("utf-8"))
                licenses = {rng.choice(NAMES): "MIT"} if rng.random() < 0.3 else None
                after = sources.build(root, licenses=licenses)
                granted = {sources.norm_rel(k) for k in (licenses or {})}
                for rel in present:
                    if rel in granted:
                        # the caller licensed this very file explicitly; a privacy designation still wins over it
                        if designated_refusal(rel, shas[rel], before):
                            checked += 1
                            self.assertFalse(collectable(rel, shas[rel], after), "an explicit licence lifted privacy of %s" % rel)
                        continue
                    if not collectable(rel, shas[rel], before):
                        checked += 1
                        self.assertFalse(collectable(rel, shas[rel], after),
                                         "refresh made %s collectable\nbefore %s\nafter %s" % (rel, json.dumps(before), json.dumps(after)))
            finally:
                shutil.rmtree(str(root), ignore_errors=True)
        self.assertGreater(checked, 100)


if __name__ == "__main__":
    unittest.main()
