"""The paper's page archive (source_pages.py): which pages need their image, page-file format, second readings.
   python -m unittest discover -s pack/runtime/tests"""
import contextlib
import hashlib
import io
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(REPO / "pack/skills/build"))
import source_pages as sp  # noqa: E402

PDF = b"%PDF-1.4 fixture"
SHA = hashlib.sha256(PDF).hexdigest()

PAGE = """# Page 2 · paper
pdf-sha256: %s
read: image
text-layer: garbled

## Text [text-layer]
Participants read one of two stories.

## Story A [image-read verbatim]
Imagine that the U.S. is preparing for the outbreak of an unusual disease.

## Figure 1 [description]
Bar chart of choices by framing condition.

## Unreadable [unreadable]
- footnote 2 (smudged)
""" % SHA[:12]

SECOND = ("# Page 2 · paper\npdf-sha256: %s\nread: image\ntext-layer: garbled\n\n## Story A [image-read verbatim]\n"
          "Imagine  that the U.S. is preparing\nfor the outbreak of an unusual disease.\n" % SHA[:12])


class Archive(unittest.TestCase):
    def setUp(self):
        self.old = os.getcwd()
        self.tmp = tempfile.mkdtemp()
        os.chdir(self.tmp)
        self.addCleanup(os.chdir, self.old)
        Path("paper.pdf").write_bytes(PDF)
        self.folder = Path("sourcetext/pages/paper")
        self.folder.mkdir(parents=True)
        plan = {"source": "paper", "pdf": "paper.pdf", "pdf_sha256": SHA, "pages": [
            {"page": 1, "layer": "clean", "figure": False, "tables": [], "needs_image": False, "priority": None, "why": []},
            {"page": 2, "layer": "garbled", "figure": True, "tables": [], "needs_image": True, "priority": "now",
             "why": ["garbled text layer", "figure"]},
            {"page": 3, "layer": "scanned", "figure": False, "tables": [], "needs_image": True, "priority": "now",
             "why": ["scanned page without a text layer"]},
            {"page": 4, "layer": "clean", "figure": True, "tables": [], "needs_image": True, "priority": "if relevant",
             "why": ["figure"]}]}
        (self.folder / "plan.json").write_text(json.dumps(plan), "utf-8")

    def run_check(self, strict=False):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = sp.check("paper", strict)
        return code, out.getvalue(), json.loads((self.folder / "index.json").read_text("utf-8"))

    def write(self, name, text):
        (self.folder / name).write_text(text, "utf-8")

    def test_pending_is_only_now_pages_and_unconfirmed_is_reported(self):
        self.write("page-002.md", PAGE)
        code, out, index = self.run_check()
        self.assertEqual(code, 0)
        self.assertEqual(index["pending"], [3], "an 'if relevant' figure page is never pending")
        self.assertEqual(index["unconfirmed"], ["page 2: Story A"])
        self.assertEqual(self.run_check(strict=True)[0], 1)

    def test_agreeing_second_reading_confirms(self):
        self.write("page-002.md", PAGE)
        self.write("page-002.second.md", SECOND)
        _, _, index = self.run_check()
        self.assertEqual(index["pages"]["2"]["verbatim"], [{"section": "Story A", "state": "confirmed"}])

    # Codex HIGH 1: only whitespace and quote/dash variants are ignored.
    def test_meaningful_differences_dispute(self):
        self.assertNotEqual(sp.normalise("re-\nsign"), sp.normalise("resign"))
        self.assertNotEqual(sp.normalise("10²"), sp.normalise("102"))
        self.assertNotEqual(sp.normalise("A, B."), sp.normalise("A B"))
        self.assertEqual(sp.normalise("“yes” — no"), sp.normalise('"yes" –  no'))
        self.write("page-002.md", PAGE)
        self.write("page-002.second.md", SECOND.replace("unusual", "Asian"))
        _, out, index = self.run_check()
        self.assertEqual(index["disputed"], ["page 2: Story A"])
        self.assertIn("never pick one silently", out)

    # Codex HIGH 2: a link to (or the same file as) the first reading is not a second reading.
    def test_linked_second_reading_is_refused(self):
        self.write("page-002.md", PAGE)
        os.symlink("page-002.md", str(self.folder / "page-002.second.md"))
        code, out, index = self.run_check()
        self.assertEqual(code, 1)
        self.assertIn("not an independent second reading", out)
        self.assertEqual(index["unconfirmed"], ["page 2: Story A"])
        os.unlink(str(self.folder / "page-002.second.md"))
        os.link(str(self.folder / "page-002.md"), str(self.folder / "page-002.second.md"))
        code, out, index = self.run_check()
        self.assertIn("not an independent second reading", out)
        self.assertEqual(index["pages"]["2"]["verbatim"][0]["state"], "unconfirmed")

    # Codex HIGH 3: the second reading's metadata, tags and format all count.
    def test_second_reading_metadata_tags_and_errors(self):
        self.write("page-002.md", PAGE)
        for bad in (SECOND.replace("# Page 2", "# Page 3"), SECOND.replace("· paper", "· other"),
                    SECOND.replace("[image-read verbatim]", "[unreadable]"),
                    SECOND.replace("[image-read verbatim]", "[description]"),
                    SECOND.replace("read: image", "read: maybe")):
            self.write("page-002.second.md", bad)
            _, _, index = self.run_check()
            self.assertEqual(index["pages"]["2"]["verbatim"][0]["state"], "unconfirmed", bad[:60])

    # Codex HIGH 4: a different PDF is refused for rendering, and readings of another PDF version are stale.
    def test_changed_pdf_makes_readings_stale_and_render_refuses_it(self):
        self.write("page-002.md", PAGE.replace(SHA[:12], "0" * 12))
        code, out, index = self.run_check()
        self.assertEqual(code, 1)
        self.assertEqual(index["stale"], [2])
        Path("paper.pdf").write_bytes(b"%PDF-1.4 another version")
        code, out, _ = self.run_check()
        self.assertIn("changed since plan.json", out)
        with self.assertRaises(SystemExit):
            sp.render("paper.pdf", "paper")

    # Codex HIGH 5: dot segments, paths outside the project, writes through links.
    def test_names_paths_and_links(self):
        for bad in (".", "..", ".hidden", "a/b", "x" * 65):
            with self.assertRaises(SystemExit):
                sp.page_file(bad, 1)
        outside = Path(tempfile.mkdtemp()) / "other.pdf"
        outside.write_bytes(PDF)
        with self.assertRaises(SystemExit):
            sp.plan(str(outside), "paper")
        target = Path(tempfile.mkdtemp())
        os.rename(str(self.folder), str(Path(self.tmp) / "moved"))
        os.symlink(str(target), str(self.folder))
        with self.assertRaises(SystemExit):
            sp._write_atomic(self.folder / "index.json", "{}")
        self.assertFalse((target / "index.json").exists())

    def test_index_write_replaces_a_link_never_its_target(self):
        target = Path(tempfile.mkdtemp()) / "victim.json"
        target.write_text("keep", "utf-8")
        os.symlink(str(target), str(self.folder / "index.json"))
        self.write("page-002.md", PAGE)
        self.run_check()
        self.assertEqual(target.read_text("utf-8"), "keep")
        self.assertFalse(os.path.islink(str(self.folder / "index.json")))

    # Codex round 2 a: a changed or missing PDF leaves nothing confirmed, everything stale, and --strict fails.
    def test_changed_or_missing_pdf_unconfirms_everything(self):
        self.write("page-002.md", PAGE)
        self.write("page-002.second.md", SECOND)
        self.assertEqual(self.run_check()[2]["pages"]["2"]["verbatim"][0]["state"], "confirmed")
        Path("paper.pdf").write_bytes(b"%PDF-1.4 another version")
        code, _, index = self.run_check(strict=True)
        self.assertEqual(code, 1)
        self.assertEqual(index["pages"]["2"]["verbatim"][0]["state"], "unconfirmed")
        self.assertTrue(index["pages"]["2"]["stale"])
        self.assertFalse(index["pdf_current"])
        os.unlink("paper.pdf")
        code, out, index = self.run_check(strict=True)
        self.assertEqual(code, 1)
        self.assertIn("is missing", out)
        self.assertEqual(index["stale"], [2])

    # Codex round 2 b: page and source come from the file's place; a validation error in either reading unconfirms.
    def test_metadata_cannot_override_the_files_place(self):
        wrong = PAGE.replace("# Page 2", "# Page 7")
        self.write("page-002.md", wrong)
        self.write("page-002.second.md", SECOND.replace("# Page 2", "# Page 7"))
        code, out, index = self.run_check()
        self.assertEqual(code, 1)
        self.assertIn("it is the file of page 2", out)
        self.assertEqual(index["pages"]["2"]["verbatim"][0]["state"], "unconfirmed")
        self.write("page-002.md", PAGE.replace("· paper", "· other"))
        self.write("page-002.second.md", SECOND.replace("· paper", "· other"))
        code, out, index = self.run_check()
        self.assertIn("archive of paper", out)
        self.assertEqual(index["pages"]["2"]["verbatim"][0]["state"], "unconfirmed")
        self.write("page-002.md", PAGE + "\n## Bad [guess]\nx\n")
        self.write("page-002.second.md", SECOND)
        self.assertEqual(self.run_check()[2]["pages"]["2"]["verbatim"][0]["state"], "unconfirmed")

    # Codex round 2 c: the minus sign is not a dash.
    def test_minus_stays_distinct(self):
        self.assertNotEqual(sp.normalise("5\u221210"), sp.normalise("5\u201310"))
        self.assertEqual(sp.normalise("5\u201410"), sp.normalise("5\u201310"))

    # Codex round 2 d: a linked plan.json (or folder) is never read.
    def test_linked_plan_is_refused(self):
        outside = Path(tempfile.mkdtemp()) / "plan.json"
        outside.write_text((self.folder / "plan.json").read_text("utf-8"), "utf-8")
        os.unlink(str(self.folder / "plan.json"))
        os.symlink(str(outside), str(self.folder / "plan.json"))
        with self.assertRaises(SystemExit):
            self.run_check(strict=True)

    # Codex round 2 e: page files of pages the plan no longer has are stale errors.
    def test_orphan_page_files_are_stale(self):
        self.write("page-002.md", PAGE)
        self.write("page-009.md", PAGE.replace("# Page 2", "# Page 9"))
        code, out, index = self.run_check()
        self.assertEqual(code, 1)
        self.assertIn("page 9 is not in this PDF's plan", out)
        self.assertIn(9, index["stale"])

    # Codex round 3: a header field given twice never lets a later value win.
    def test_duplicate_header_fields_are_errors(self):
        for field, value in (("pdf-sha256", "0" * 12), ("read", "image"), ("text-layer", "ocr")):
            doubled = PAGE.replace("read: image\n", "read: image\n%s: %s\n" % (field, value), 1)
            self.write("page-002.md", doubled)
            self.write("page-002.second.md", SECOND)
            code, out, index = self.run_check(strict=True)
            self.assertEqual(code, 1, field)
            self.assertIn("given twice", out)
            self.assertEqual(index["pages"]["2"]["verbatim"][0]["state"], "unconfirmed", field)
        self.write("page-002.md", PAGE.replace("read: image\n", "read: image\n# Page 2 · other\n", 1))
        code, out, _ = self.run_check()
        self.assertIn("second '# Page' title line", out)

    # Codex round 3: unrecognised files and lone second readings are reported, never ignored.
    def test_unrecognised_files_are_errors(self):
        self.write("page-002.md", PAGE)
        for name in ("page-0002.md", "page-003.second.md", "notes.txt", "page-2.md"):
            self.write(name, SECOND)
            code, out, _ = self.run_check()
            self.assertEqual(code, 1, name)
            self.assertTrue("not part of the archive" in out or "without a first reading" in out, name)
            os.unlink(str(self.folder / name))
        self.assertEqual(self.run_check()[0], 0)

    # Codex round 4: a second page title after a section, and folders at page-file names.
    def test_concatenated_pages_are_refused(self):
        self.write("page-002.md", PAGE + "\n# Page 3 · paper\npdf-sha256: %s\n\n## More [text-layer]\nx\n" % SHA[:12])
        self.write("page-002.second.md", SECOND)
        code, out, index = self.run_check(strict=True)
        self.assertEqual(code, 1)
        self.assertIn("one page per file", out)
        self.assertEqual(index["pages"]["2"]["verbatim"][0]["state"], "unconfirmed")
        self.write("page-002.md", PAGE)
        self.write("page-002.second.md", SECOND + "\n# Notes\nanything\n")
        self.assertEqual(self.run_check()[2]["pages"]["2"]["verbatim"][0]["state"], "unconfirmed")

    def test_folder_at_a_page_name_and_its_orphan_second_reading(self):
        (self.folder / "page-004.md").mkdir()
        self.write("page-004.second.md", SECOND.replace("# Page 2", "# Page 4"))
        code, out, _ = self.run_check(strict=True)
        self.assertEqual(code, 1)
        self.assertIn("not a regular file", out)
        self.assertIn("without a first reading of page 4", out)

    # Codex round 5: a folder at the second-reading name is reported, never read (and never left confirmed).
    def test_folder_at_a_second_reading_name(self):
        self.write("page-002.md", PAGE)
        (self.folder / "page-002.second.md").mkdir()
        code, out, _ = self.run_check(strict=True)
        self.assertEqual(code, 1)
        self.assertIn("not a regular file", out)
        index = json.loads((self.folder / "index.json").read_text("utf-8"))
        self.assertNotIn("confirmed", json.dumps(index.get("pages", index)).replace("unconfirmed", ""))

    # Codex round 6: an unreadable page file is an error that clears confirmation, never a crash.
    def test_invalid_utf8_reading(self):
        self.write("page-002.md", PAGE)
        self.write("page-002.second.md", SECOND)
        code, _, _ = self.run_check(strict=True)
        (self.folder / "page-002.second.md").write_bytes(b"# Page 2\xff\xfe broken")
        code, out, _ = self.run_check(strict=True)
        self.assertEqual(code, 1)
        self.assertIn("could not be read as UTF-8", out)
        index = json.loads((self.folder / "index.json").read_text("utf-8"))
        self.assertNotIn("confirmed", json.dumps(index.get("pages", index)).replace("unconfirmed", ""))

    # Codex round 7: any failure inside check rewrites the index as unconfirmed.
    def test_unexpected_failure_clears_confirmation(self):
        self.write("page-002.md", PAGE)
        self.write("page-002.second.md", SECOND)
        self.run_check(strict=True)
        before = json.loads((self.folder / "index.json").read_text("utf-8"))
        self.assertTrue(any(v["state"] == "confirmed" for p in before["pages"].values() for v in p["verbatim"]))
        real = sp._check
        sp._check = lambda *a, **k: (_ for _ in ()).throw(RecursionError("deep"))
        try:
            code, out, _ = self.run_check(strict=True)
        finally:
            sp._check = real
        self.assertEqual(code, 1)
        after = json.loads((self.folder / "index.json").read_text("utf-8"))
        self.assertEqual(after["pages"], {})
        self.assertIn("RecursionError", after["check_failed"])
        # Confirmed again, then a plan that cannot be read: the index must be invalidated by this failure itself.
        self.run_check(strict=True)
        again = json.loads((self.folder / "index.json").read_text("utf-8"))
        self.assertTrue(any(v["state"] == "confirmed" for p in again["pages"].values() for v in p["verbatim"]))
        (self.folder / "plan.json").write_bytes(b"\xff\xfe not json")
        with self.assertRaises(SystemExit):
            self.run_check()
        self.assertIn("check_failed", json.loads((self.folder / "index.json").read_text("utf-8")))

    # Codex round 3: a plan.json that is not a plan never crashes.
    def test_plan_that_is_not_a_plan(self):
        (self.folder / "plan.json").write_text("[]", "utf-8")
        with self.assertRaises(SystemExit) as caught:
            self.run_check()
        self.assertIn("not a valid plan", str(caught.exception))

    def test_structure_errors_fail(self):
        bad = PAGE.replace("[description]", "[guess]").replace("read: image", "read: text-layer")
        self.write("page-002.md", bad)
        code, out, _ = self.run_check()
        self.assertEqual(code, 1)
        self.assertIn("needs one tag", out)
        self.assertIn("needs its image", out)

    # Codex MED 7: a page file without any section does not count.
    def test_metadata_only_page_fails(self):
        self.write("page-003.md", "# Page 3 · paper\npdf-sha256: %s\nread: image\ntext-layer: scanned\n" % SHA[:12])
        code, out, _ = self.run_check()
        self.assertEqual(code, 1)
        self.assertIn("no section", out)
        self.write("page-003.md", "# Page 3 · paper\npdf-sha256: %s\nread: image\ntext-layer: scanned\n\n"
                                  "## Blank page [unreadable]\nThe page is blank.\n" % SHA[:12])
        self.assertEqual(self.run_check()[0], 0)

    def test_wrong_page_number_and_empty_section(self):
        self.write("page-002.md", PAGE.replace("# Page 2", "# Page 5") + "\n## Empty [image-read]\n")
        code, out, _ = self.run_check()
        self.assertEqual(code, 1)
        self.assertIn("says page 5", out)
        self.assertIn("empty section", out)


class Planning(unittest.TestCase):
    def setUp(self):
        self.old = os.getcwd()
        self.tmp = tempfile.mkdtemp()
        os.chdir(self.tmp)
        self.addCleanup(os.chdir, self.old)

    def fake_tables(self, texts, tables=(), refs=None):
        class FakeTables:
            page_texts = staticmethod(lambda pdf, layout: texts)
            table_inventory = staticmethod(lambda pdf: list(tables))
            pages_to_render = staticmethod(lambda t: [t["caption_page"]])
            _references_start = staticmethod(lambda t: len(t) if refs is None else refs)
        sys.modules["paper_tables"] = FakeTables
        self.addCleanup(sys.modules.pop, "paper_tables", None)

    def fake_images(self, figures=(), scans=(), uninspected=()):
        real = sp._image_pages
        sp._image_pages = lambda pdf: (set(figures), set(scans), set(uninspected))
        self.addCleanup(setattr, sp, "_image_pages", real)

    # Codex MED 9: evidence now, references later, figures on clean pages only if relevant.
    def test_priorities(self):
        self.fake_tables(["Clean text " * 40, "", "Figure 2. Choices\n" + "words here " * 30,
                          "(cid:3)(cid:4)(cid:5) (cid:6) " * 4, "Body " * 50, "References " * 30, "Ref " * 30],
                         [{"table": "3", "needs_page_image": True, "caption_page": 5}], refs=5)
        self.fake_images(scans={7})
        pages = sp.plan_pages(Path("paper.pdf"))
        self.assertEqual([p["priority"] for p in pages], [None, "now", "if relevant", "now", "now", None, "later"])
        self.assertEqual(pages[4]["tables"], ["Table 3"])
        self.assertIn("OCR", pages[6]["why"][0])

    # Codex MED 8: one page that cannot be inspected keeps the others' detections and is flagged for review.
    def test_uninspected_page_is_flagged(self):
        self.fake_tables(["Words on a page. " * 20] * 3)
        self.fake_images(figures={1}, scans={2}, uninspected={3})
        pages = sp.plan_pages(Path("paper.pdf"))
        self.assertEqual((pages[0]["figure"], pages[1]["layer"]), (True, "ocr"))
        self.assertEqual(pages[2]["priority"], "later")
        self.assertIn("could not be inspected", pages[2]["why"][0])

    # Codex LOW 11 / 12: projected size warning and labelled cost assumptions.
    def test_plan_prints_assumptions_and_warns_near_the_file_limit(self):
        Path("paper.pdf").write_bytes(PDF)
        self.fake_tables(["", "Words. " * 30])
        self.fake_images()
        real = sp._project_files
        sp._project_files = lambda: 19_000
        self.addCleanup(setattr, sp, "_project_files", real)
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            sp.plan("paper.pdf", "paper")
        text = out.getvalue()
        self.assertIn("Haiku 5.5", text)
        self.assertIn("input and", text)
        self.assertIn("holds at most 20000", text)
        self.assertEqual(json.loads(Path("sourcetext/pages/paper/plan.json").read_text("utf-8"))["pdf_sha256"], SHA)

    def test_replanning_over_a_broken_plan(self):
        Path("paper.pdf").write_bytes(PDF)
        Path("sourcetext/pages/paper").mkdir(parents=True)
        Path("sourcetext/pages/paper/plan.json").write_text("[]", "utf-8")
        self.fake_tables(["", "Words. " * 30])
        self.fake_images()
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.assertEqual(sp.plan("paper.pdf", "paper"), 0)
        self.assertIn("could not be read as a plan", out.getvalue())

    def test_plan_removes_the_archive_export(self):
        Path("paper.pdf").write_bytes(PDF)
        Path("sourcetext/pages/paper").mkdir(parents=True)
        export = Path("sourcetext/paper#second-9.txt")
        export.write_text("format v3 · archive export\n%s source=paper pdf=%s\np2 | S | text | x\n" % (sp.EXPORT_MARK, "0" * 64), "utf-8")
        self.fake_tables(["", "Words. " * 30])
        self.fake_images()
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(sp.plan("paper.pdf", "paper"), 0)
        self.assertFalse(export.exists())

    def test_garbled_and_ranges(self):
        self.assertFalse(sp.garbled("This is an ordinary paragraph of a born-digital paper with real words in it."))
        self.assertTrue(sp.garbled("(cid:12)(cid:3)(cid:44) (cid:9) text (cid:1)"))
        self.assertEqual(sp._ranges([2, 3, 4, 8, 10, 11]), "2-4,8,10-11")


if __name__ == "__main__":
    unittest.main()


class ReadingsExport(unittest.TestCase):
    """Confirmed archive wording reaches the protocol checks as a blind reading, and nothing else does."""
    export = Path("sourcetext/paper#second-9.txt")
    setUp = Archive.setUp
    run_check = Archive.run_check
    write = Archive.write

    def test_confirmed_page_is_exported_and_hsenv_accepts_it(self):
        self.write("page-002.md", PAGE)
        self.write("page-002.second.md", SECOND)
        self.run_check()
        text = self.export.read_text("utf-8")
        self.assertTrue(text.startswith("format v3"))
        self.assertIn("p2 | Story A | text | Imagine that the U.S. is preparing for the outbreak of an unusual disease.", text)
        sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "hsenv"))
        from hsenv import checks  # noqa: E402
        from types import SimpleNamespace
        served = "Imagine that the U.S. is preparing for the outbreak of an unusual disease."
        raw = {"id": "fixture", "meta": {"sources": {"paper": {}}}, "data": {"story": {
            "text": served, "cite": {"source": "paper", "page": 2, "label": "verbatim", "read": "image"}}}}
        proto = SimpleNamespace(raw=raw, data=raw["data"], stages={})
        self.assertTrue(checks.check_verbatim(proto, {"paper": "garbled"})["image_unconfirmed"], "without the export")
        report = checks.check_verbatim(proto, {"paper": "garbled", "paper#second-9": text})
        self.assertEqual(report["image_unconfirmed"], [], report)
        self.assertEqual(report["image_disputed"], [], report)
        # different served wording is disputed by the exported reading, never confirmed
        raw["data"]["story"]["text"] = "Imagine that the U.S. is preparing for an unusual disease."
        report = checks.check_verbatim(proto, {"paper": "garbled", "paper#second-9": text})
        self.assertTrue(report["image_unconfirmed"] or report["image_disputed"], report)

    def test_disputed_unconfirmed_partial_or_stale_pages_are_never_exported(self):
        self.write("page-002.md", PAGE)
        self.write("page-002.second.md", SECOND.replace("unusual", "Asian"))
        self.run_check()
        self.assertFalse(self.export.exists())
        # a page with a single-read image part: a reading of the page would stand for it, so it is not exported
        self.write("page-002.md", PAGE.replace("## Figure 1 [description]", "## Table 1 [image-read]\n| a |\n\n## Figure 1 [description]"))
        self.write("page-002.second.md", SECOND)
        self.run_check()
        self.assertFalse(self.export.exists())
        # confirmed, then the PDF changes: the export is removed
        self.write("page-002.md", PAGE)
        self.run_check()
        self.assertTrue(self.export.exists())
        Path("paper.pdf").write_bytes(b"%PDF-1.4 another")
        self.run_check()
        self.assertFalse(self.export.exists())

    def test_a_failed_check_removes_the_export(self):
        self.write("page-002.md", PAGE)
        self.write("page-002.second.md", SECOND)
        self.run_check()
        self.assertTrue(self.export.exists())
        (self.folder / "plan.json").write_bytes(b"\xff not json")
        with self.assertRaises(SystemExit):
            self.run_check()
        self.assertFalse(self.export.exists())


class ExportSafety(unittest.TestCase):
    """Codex review of the export (#212): a reader's own file, ordering, literal pipes, replanning."""
    export = Path("sourcetext/paper#second-9.txt")
    setUp = Archive.setUp
    run_check = Archive.run_check
    write = Archive.write

    def confirm(self, story="Imagine that the U.S. is preparing for the outbreak of an unusual disease."):
        page = PAGE.replace("Imagine that the U.S. is preparing for the outbreak of an unusual disease.", story)
        self.write("page-002.md", page)
        self.write("page-002.second.md", SECOND.replace(
            "Imagine  that the U.S. is preparing\nfor the outbreak of an unusual disease.", story))
        return self.run_check()

    def test_export_is_marked_with_source_and_pdf(self):
        self.confirm()
        lines = self.export.read_text("utf-8").splitlines()
        self.assertEqual(lines[1], "%s source=paper pdf=%s" % (sp.EXPORT_MARK, SHA))

    def test_a_readers_own_file_is_never_touched(self):
        Path("sourcetext").mkdir(exist_ok=True)
        self.export.write_text("format v3\np2 | x | text | a reader's own reading\n", "utf-8")
        code, out, _ = self.confirm()
        self.assertEqual(code, 1)
        self.assertIn("was not written by source_pages.py", out)
        self.assertIn("a reader's own reading", self.export.read_text("utf-8"))
        self.assertIn("was not written by source_pages.py", sp.clear_readings("paper"))
        self.assertIn("a reader's own reading", self.export.read_text("utf-8"))

    def test_export_is_removed_before_anything_can_fail(self):
        self.confirm()
        self.assertTrue(self.export.exists())
        real = sp._write_atomic
        def failing(path, text):
            if path.name == "index.json":
                raise OSError("disk full")
            return real(path, text)
        sp._write_atomic = failing
        try:
            code, _, _ = (lambda: (sp.check("paper"), None, None))()
        finally:
            sp._write_atomic = real
        self.assertEqual(code, 1)
        self.assertFalse(self.export.exists())

    def test_literal_pipes_are_kept(self):
        self.confirm("Choose A | B, then continue.")
        text = self.export.read_text("utf-8")
        self.assertIn("p2 | Story A | text | Choose A | B, then continue.", text)
        sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "hsenv"))
        from hsenv import checks  # noqa: E402
        from types import SimpleNamespace
        raw = {"id": "f", "meta": {"sources": {"paper": {}}}, "data": {"s": {
            "text": "Choose A | B, then continue.", "cite": {"source": "paper", "page": 2, "label": "verbatim", "read": "image"}}}}
        report = checks.check_verbatim(SimpleNamespace(raw=raw, data=raw["data"], stages={}), {"paper": "x", "paper#second-9": text})
        self.assertEqual((report["image_unconfirmed"], report["image_disputed"]), ([], []), report)

    def test_a_page_hsenv_would_misread_is_not_exported(self):
        # 'bold' before a '|' is read by hsenv as a style field: the page is left for hsenv's own blind reading
        self.confirm("bold | text")
        self.assertFalse(self.export.exists())

    def test_only_an_exact_marker_is_ours(self):
        Path("sourcetext").mkdir(exist_ok=True)
        for second in ("# hs-archive-export v1", "# hs-archive-export v1 source=paper pdf=abc",
                       "# hs-archive-export v1 source=other pdf=%s" % SHA, "# hs-archive-export v1 source=paper pdf=%s extra" % SHA,
                       "  # hs-archive-export v1 source=paper pdf=%s" % SHA):
            self.export.write_text("format v3\n%s\np2 | x | text | keep\n" % second, "utf-8")
            self.assertIn("was not written by source_pages.py", sp.clear_readings("paper"), second)
            self.assertIn("keep", self.export.read_text("utf-8"))
        self.export.write_text("format v3\n# hs-archive-export v1 source=paper pdf=%s\n" % SHA, "utf-8")
        self.assertIsNone(sp.clear_readings("paper"))
        self.assertFalse(self.export.exists())

    def test_marker_line_is_read_whole(self):
        Path("sourcetext").mkdir(exist_ok=True)
        valid = "# hs-archive-export v1 source=paper pdf=%s" % SHA
        # a valid prefix followed by more on the same line past the first 4 KB is not the marker
        self.export.write_text("format v3\n" + valid + " " + "x" * 9000 + "\nkeep\n", "utf-8")
        self.assertIn("was not written by source_pages.py", sp.clear_readings("paper"))
        # a marker without its newline (the file ends there) is not the marker either
        self.export.write_text("format v3\n" + valid, "utf-8")
        self.assertIn("was not written by source_pages.py", sp.clear_readings("paper"))
        self.assertTrue(self.export.exists())

    def kept(self):
        base = Path(".humanstudy/tmp/kept")
        return [p for p in base.rglob("*") if p.is_file()] if base.is_dir() else []

    def test_a_file_taking_the_name_meanwhile_is_kept(self):
        Path("sourcetext").mkdir(exist_ok=True)
        self.export.write_text("format v3\np2 | x | text | a reader's reading\n", "utf-8")
        real = sp._link_back
        def taken(src, dst):
            if str(dst).endswith("#second-9.txt") and not Path(dst).exists():
                Path(dst).write_text("format v3\np2 | x | text | written meanwhile\n", "utf-8")
            return real(src, dst)
        sp._link_back = taken
        try:
            problem = sp.clear_readings("paper")
        finally:
            sp._link_back = real
        self.assertIn("kept as .humanstudy/tmp/kept/", problem)
        kept = self.kept()
        self.assertEqual(len(kept), 1)
        self.assertIn("a reader's reading", kept[0].read_text("utf-8"))
        self.assertIn("written meanwhile", self.export.read_text("utf-8"))
        self.assertEqual([p.name for p in Path("sourcetext").iterdir() if p.is_file()], ["paper#second-9.txt"],
                         "no backup or .aside- file in sourcetext/ (it would reach the checks and releases)")

    def test_kept_names_never_collide(self):
        Path("sourcetext").mkdir(exist_ok=True)
        real = sp._link_back
        def taken(src, dst):
            if str(dst).endswith("#second-9.txt"):
                raise FileExistsError(dst)
            return real(src, dst)
        sp._link_back = taken
        try:
            for i in range(3):   # within the same second
                self.export.write_text("format v3\np2 | x | text | reader %d\n" % i, "utf-8")
                self.assertIn("kept as", sp.clear_readings("paper"))
        finally:
            sp._link_back = real
        self.assertEqual(sorted(p.read_text("utf-8")[-9:-1] for p in self.kept()), ["reader 0", "reader 1", "reader 2"])
        self.assertFalse([p for p in Path("sourcetext").iterdir() if ".aside-" in p.name or ".kept-" in p.name])

    def test_a_folder_or_link_at_the_export_name_is_never_moved(self):
        self.export.mkdir(parents=True)
        (self.export / "inside.txt").write_text("x", "utf-8")
        self.assertIn("was not written by source_pages.py", sp.clear_readings("paper"))
        self.assertTrue((self.export / "inside.txt").exists())
        self.export.joinpath("inside.txt").unlink()
        self.export.rmdir()
        Path("elsewhere.txt").write_text("format v3\n# hs-archive-export v1 source=paper pdf=%s\n" % SHA, "utf-8")
        os.symlink(os.path.abspath("elsewhere.txt"), str(self.export))
        self.assertIn("was not written by source_pages.py", sp.clear_readings("paper"))
        self.assertTrue(self.export.is_symlink())
        self.assertTrue(Path("elsewhere.txt").exists())
        self.assertFalse([p for p in Path("sourcetext").iterdir() if ".aside-" in p.name])

    def test_crlf_marker_is_ours_and_export_is_lf(self):
        self.confirm()
        raw = self.export.read_bytes()
        self.assertNotIn(b"\r\n", raw)
        self.export.write_bytes(raw.replace(b"\n", b"\r\n"))
        self.assertIsNone(sp.clear_readings("paper"))
        self.assertFalse(self.export.exists())

    def test_creating_never_overwrites_a_file_that_appeared(self):
        real = sp._link_back
        def appeared(src, dst):
            if not Path(dst).exists():
                Path(dst).write_text("format v3\np2 | x | text | appeared\n", "utf-8")
            return real(src, dst)
        sp._link_back = appeared
        try:
            self.confirm()
        finally:
            sp._link_back = real
        self.assertIn("appeared", self.export.read_text("utf-8"))
        self.assertFalse([p for p in Path("sourcetext").iterdir() if p.name.endswith(".tmp")])

    def test_hsenv_markup_is_never_exported(self):
        # '[value red: blue]' is hsenv reader syntax: exported as is it would confirm 'Choose blue now.'
        for story in ("Choose [value red: blue] now.", "Choose [uncertain] now.", "bold | text"):
            self.confirm(story)
            self.assertFalse(self.export.exists(), story)
        self.confirm("Choose [the] red one.")   # a bracket hsenv keeps as printed text round-trips
        self.assertEqual(self.export.exists(), sp._round_trips(2, "p2 | Story A | text | Choose [the] red one.", "Choose [the] red one."))

    def test_replanning_removes_the_export(self):
        self.confirm()
        self.assertTrue(self.export.exists())
        self.assertIsNone(sp.clear_readings("paper"))
        self.assertFalse(self.export.exists())
