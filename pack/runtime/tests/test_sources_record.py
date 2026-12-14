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


if __name__ == "__main__":
    unittest.main()
