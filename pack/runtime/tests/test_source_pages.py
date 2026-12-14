"""The paper's page archive (source_pages.py): which pages need their image, page-file format, second readings.
   python -m unittest discover -s pack/runtime/tests"""
import contextlib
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

PAGE = """# Page 2 · paper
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
"""


class Archive(unittest.TestCase):
    def setUp(self):
        self.old = os.getcwd()
        self.tmp = tempfile.mkdtemp()
        os.chdir(self.tmp)
        self.addCleanup(os.chdir, self.old)
        self.folder = Path("sourcetext/pages/paper")
        self.folder.mkdir(parents=True)
        plan = {"source": "paper", "pdf": "paper.pdf", "pdf_sha256": "x", "pages": [
            {"page": 1, "chars": 3000, "layer": "clean", "figure": False, "tables": [], "needs_image": False, "why": []},
            {"page": 2, "chars": 900, "layer": "garbled", "figure": True, "tables": [], "needs_image": True,
             "why": ["text layer garbled", "figure"]},
            {"page": 3, "chars": 0, "layer": "scanned", "figure": False, "tables": [], "needs_image": True,
             "why": ["text layer scanned"]}]}
        (self.folder / "plan.json").write_text(json.dumps(plan), "utf-8")

    def run_check(self, strict=False):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = sp.check("paper", strict)
        return code, out.getvalue(), json.loads((self.folder / "index.json").read_text("utf-8"))

    def test_pending_and_unconfirmed_are_reported(self):
        (self.folder / "page-002.md").write_text(PAGE, "utf-8")
        code, out, index = self.run_check()
        self.assertEqual(code, 0)
        self.assertEqual(index["pending"], [3])
        self.assertEqual(index["unconfirmed"], ["page 2: Story A"])
        self.assertEqual(index["pages"]["2"]["sections"]["description"], 1)
        self.assertEqual(self.run_check(strict=True)[0], 1)

    def test_agreeing_second_reading_confirms_and_a_different_one_disputes(self):
        (self.folder / "page-002.md").write_text(PAGE, "utf-8")
        second = ("# Page 2 · paper\nread: image\ntext-layer: garbled\n\n## Story A [image-read verbatim]\n"
                  "Imagine that the U.S. is preparing\nfor the outbreak of an unusual disease.\n")
        (self.folder / "page-002.second.md").write_text(second, "utf-8")
        _, _, index = self.run_check()
        self.assertEqual(index["pages"]["2"]["verbatim"], [{"section": "Story A", "state": "confirmed"}])
        (self.folder / "page-002.second.md").write_text(second.replace("unusual", "Asian"), "utf-8")
        _, out, index = self.run_check()
        self.assertEqual(index["disputed"], ["page 2: Story A"])
        self.assertIn("never pick one silently", out)

    def test_structure_errors_fail(self):
        bad = PAGE.replace("[description]", "[guess]").replace("read: image", "read: text-layer")
        (self.folder / "page-002.md").write_text(bad, "utf-8")
        code, out, _ = self.run_check()
        self.assertEqual(code, 1)
        self.assertIn("needs one tag", out)
        self.assertIn("needs its image", out)

    def test_wrong_page_number_and_empty_section(self):
        (self.folder / "page-002.md").write_text(PAGE.replace("# Page 2", "# Page 5") + "\n## Empty [image-read]\n", "utf-8")
        code, out, _ = self.run_check()
        self.assertEqual(code, 1)
        self.assertIn("says page 5", out)
        self.assertIn("empty section", out)

    def test_source_name_is_a_plain_name(self):
        with self.assertRaises(SystemExit):
            sp.page_file("../x", 1)


class Heuristics(unittest.TestCase):
    def test_garbled(self):
        self.assertFalse(sp.garbled("This is an ordinary paragraph of a born-digital paper with real words in it."))
        self.assertTrue(sp.garbled("(cid:12)(cid:3)(cid:44) (cid:9) text (cid:1)"))
        self.assertTrue(sp.garbled(" ".join("a b c d e f g h j k l m n o p q r s t u v w x y z".split()) * 2))
        self.assertFalse(sp.garbled(""))

    def test_normalise_joins_hyphenated_breaks_and_quotes(self):
        self.assertEqual(sp.normalise("“pro-\n gram”  is"), sp.normalise('"program" is'))

    def test_plan_marks_scanned_garbled_figure_and_table_pages(self):
        class FakeTables:
            @staticmethod
            def page_texts(pdf, layout):
                return ["Clean text " * 40, "", "Figure 2. Choices by condition\n" + "words here " * 30,
                        "(cid:3)(cid:4)(cid:5) (cid:6) " * 4, "Body " * 50]

            @staticmethod
            def table_inventory(pdf):
                return [{"table": "3", "needs_page_image": True, "caption_page": 5}]

            pages_to_render = staticmethod(lambda t: [t["caption_page"]])
        sys.modules["paper_tables"] = FakeTables
        self.addCleanup(sys.modules.pop, "paper_tables", None)
        pages = sp.plan_pages(Path("paper.pdf"))
        self.assertEqual([p["needs_image"] for p in pages], [False, True, True, True, True])
        self.assertEqual(pages[1]["layer"], "scanned")
        self.assertTrue(pages[2]["figure"])
        self.assertEqual(pages[3]["layer"], "garbled")
        self.assertEqual(pages[4]["tables"], ["Table 3"])

    def test_a_picture_of_the_whole_page_is_an_ocr_scan(self):
        class FakeTables:
            page_texts = staticmethod(lambda pdf, layout: ["Ordinary words on a page. " * 20, "More words. " * 20])
            table_inventory = staticmethod(lambda pdf: [])
            pages_to_render = staticmethod(lambda t: [])
        sys.modules["paper_tables"] = FakeTables
        self.addCleanup(sys.modules.pop, "paper_tables", None)
        real = sp._image_pages
        sp._image_pages = lambda pdf: ({2}, {1})
        self.addCleanup(setattr, sp, "_image_pages", real)
        pages = sp.plan_pages(Path("paper.pdf"))
        self.assertEqual(pages[0]["layer"], "ocr")
        self.assertIn("OCR", pages[0]["why"][0])
        self.assertEqual((pages[1]["layer"], pages[1]["figure"]), ("clean", True))

    def test_ranges(self):
        self.assertEqual(sp._ranges([2, 3, 4, 8, 10, 11]), "2-4,8,10-11")


if __name__ == "__main__":
    unittest.main()
