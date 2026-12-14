"""sources.py record(): a licence is recorded for one file; a different file at the same path inherits none of it."""
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "skills" / "build"))
import sources  # noqa: E402


class Record(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp())
        (self.root / "sources").mkdir()
        self.rel = "sources/supplement.csv"
        (self.root / self.rel).write_text("a,b\n1,2\n", "utf-8")

    def test_same_file_keeps_its_licence(self):
        first = sources.record(self.root, self.rel, None)
        first.update(license="MIT", licenseEvidence="LICENSE file in the repository")
        again = sources.record(self.root, self.rel, first)
        self.assertEqual((again["license"], again["licenseEvidence"]), ("MIT", "LICENSE file in the repository"))
        self.assertNotIn("licenseNote", again)

    def test_a_replaced_file_loses_the_old_licence(self):
        first = sources.record(self.root, self.rel, None)
        first.update(license="MIT", licenseEvidence="LICENSE file", batchLicence={"list": "MIT"})
        (self.root / self.rel).write_text("a,b\n9,9\n", "utf-8")
        again = sources.record(self.root, self.rel, first)
        self.assertEqual(again["license"], "unknown")
        self.assertNotIn("licenseEvidence", again)
        self.assertNotIn("batchLicence", again)
        self.assertEqual(again["licenseNote"], sources.CHANGED_NOTE)
        self.assertNotEqual(again["sha256"], first["sha256"])

    def test_a_malformed_previous_hash_counts_as_changed(self):
        for bad in (None, False, 0, "", [], {}, "123", "z" * 64):
            first = sources.record(self.root, self.rel, None)
            first.update(license="MIT", sha256=bad)
            again = sources.record(self.root, self.rel, first)
            self.assertEqual(again["license"], "unknown", repr(bad))
            self.assertEqual(again["licenseNote"], sources.CHANGED_NOTE)

    def test_an_uppercase_matching_hash_is_the_same_file(self):
        first = sources.record(self.root, self.rel, None)
        first.update(license="MIT", sha256=first["sha256"].upper())
        self.assertEqual(sources.record(self.root, self.rel, first)["license"], "MIT")

    def test_privacy_designations_survive_a_changed_file(self):
        first = sources.record(self.root, self.rel, None)
        first.update(license="Researcher-Supplied", licenseEvidence="the researcher's own", private=True)
        (self.root / self.rel).write_text("changed\n", "utf-8")
        again = sources.record(self.root, self.rel, first)
        self.assertEqual(again["license"], "Researcher-Supplied")
        self.assertIs(again["private"], True)
        first.update(license="MIT")
        again = sources.record(self.root, self.rel, first)
        self.assertEqual(again["license"], "unknown")
        self.assertIs(again["private"], True, "the private flag stays even when an open licence is reset")

    def test_an_explicit_licence_for_the_new_file_applies(self):
        (self.root / "sources" / "SOURCE.json").write_text(json.dumps({"files": [
            {"path": self.rel, "sha256": "0" * 64, "license": "MIT"}]}), "utf-8")
        data = sources.build(self.root, licenses={self.rel: "CC-BY-4.0"})
        entry = next(f for f in data["files"] if f["path"] == self.rel)
        self.assertEqual(entry["license"], "CC-BY-4.0")
        self.assertNotIn("licenseNote", entry)
        data = sources.build(self.root)
        entry = next(f for f in data["files"] if f["path"] == self.rel)
        self.assertEqual(entry["license"], "unknown", "the old MIT record was for another file")


    def build_with(self, records):
        (self.root / "sources" / "SOURCE.json").write_text(json.dumps({"files": records}), "utf-8")
        data = sources.build(self.root)
        # one canonical record (written by refresh: it has bytes); designated input records are also kept verbatim
        entries = [f for f in data["files"] if isinstance(f.get("path"), str) and sources.norm_rel(f["path"]) == self.rel and "bytes" in f]
        self.assertEqual(len(entries), 1, "one canonical record")
        for r in records:
            if sources._designated(r):
                self.assertIn(r, data["files"], "a designated record is kept verbatim")
        return entries[0]

    def test_privacy_recorded_under_another_spelling_is_kept(self):
        sha = sources.sha256(self.root / self.rel)
        entry = self.build_with([{"path": "./sources//supplement.csv", "sha256": sha, "private": True},
                                 {"path": self.rel, "sha256": sha, "license": "MIT"}])
        self.assertIs(entry["private"], True)
        entry = self.build_with([{"path": "Sources/Supplement.csv", "license": "researcher-supplied", "licenseEvidence": "mine"},
                                 {"path": self.rel, "sha256": sha, "license": "MIT"}])
        self.assertEqual((entry["license"], entry["licenseEvidence"]), ("researcher-supplied", "mine"))

    def test_privacy_in_an_earlier_duplicate_is_kept(self):
        sha = sources.sha256(self.root / self.rel)
        entry = self.build_with([{"path": self.rel, "sha256": sha, "license": "researcher-supplied"},
                                 {"path": self.rel, "sha256": sha, "license": "MIT"}])
        self.assertEqual(entry["license"], "researcher-supplied")
        entry = self.build_with([{"path": self.rel, "private": True}, {"path": self.rel, "sha256": sha, "license": "MIT"}])
        self.assertIs(entry["private"], True)
        self.assertEqual(entry["license"], "MIT", "the last record still gives the licence of this very file")


    def test_privacy_matches_any_unicode_spelling(self):
        nfc = "sources/caf\u00e9.csv"
        (self.root / nfc).write_text("x\n", "utf-8")
        sha = sources.sha256(self.root / nfc)
        (self.root / "sources" / "SOURCE.json").write_text(json.dumps({"files": [
            {"path": "sources/cafe\u0301.csv", "private": True}, {"path": nfc, "sha256": sha, "license": "MIT"}]}), "utf-8")
        data = sources.build(self.root)
        entries = [f for f in data["files"] if f.get("path") == nfc and "bytes" in f]
        self.assertEqual(len(entries), 1)
        self.assertIs(entries[0]["private"], True)

    def test_privacy_follows_the_content_to_a_new_path(self):
        sha = sources.sha256(self.root / self.rel)
        entry = self.build_with([{"path": "sources/private/old-name.csv", "sha256": sha.upper(), "license": "researcher-supplied",
                                  "licenseEvidence": "mine", "private": True}])
        self.assertIs(entry["private"], True)
        self.assertEqual(entry["license"], "researcher-supplied")

    def test_an_explicit_licence_never_overrides_researcher_supplied(self):
        (self.root / "sources" / "SOURCE.json").write_text(json.dumps({"files": [
            {"path": self.rel, "license": "researcher-supplied", "licenseEvidence": "mine"}]}), "utf-8")
        data = sources.build(self.root, licenses={"./" + self.rel: "MIT"}, evidence={self.rel: "a LICENSE file"})
        entry = next(f for f in data["files"] if f["path"] == self.rel)
        self.assertEqual((entry["license"], entry["licenseEvidence"], entry["licenseRequested"]), ("researcher-supplied", "mine", "MIT"))

    def test_one_record_for_every_spelling_of_a_path(self):
        (self.root / "program.json").write_text(json.dumps({"evidence": [{"path": "./sources//supplement.csv"}]}), "utf-8")
        data = sources.build(self.root)
        self.assertEqual([f["path"] for f in data["files"]].count(self.rel), 1)
        self.assertEqual(len([f for f in data["files"] if sources.nkey(f["path"]) == self.rel]), 1)


if __name__ == "__main__":
    unittest.main()
