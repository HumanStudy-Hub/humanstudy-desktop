---
name: build
description: Build a complete source-linked Human Program and prepare requested experiment scopes from a human-study paper. New projects use the protocol engine; preserve missing materials and never simulate without approval.
---

# Build: paper to protocol

Follow AGENTS.md and the shared [protocol authoring reference](AUTHORING.md). Importing a paper authorizes
its first build. Simulation requires separate approval.
A new study's deliverable is a complete **program.json** (Human Program v2, scholarly-v1 profile; read
[SCHOLARLY.md](SCHOLARLY.md)), a **protocol.json** experiment map, source evidence in **sourcetext/**,
a study card **study.json**, and a current offline **artifacts/preview.html**. Program describes the research;
protocol is the only executable definition. Do not create a duplicate execution graph or Python package.
For a new paired draft set `protocol.meta.delivery` to `research-program-v1`; the app checks the pair and view.
First make the complete research document readable across all studies: read every page of every source
and extract every study in the first build, without stopping to ask whether to continue. Preparing runnable
experiments is what waits: do not spend many rounds building all experiments before the user asks to run one. A not-yet-prepared scope remains explicitly non-runnable,
with that reason distinguished from unavailable source material. Previously prepared scopes remain intact. Existing legacy projects stay unchanged unless migration
is explicitly requested; their old procedure is in LEGACY.md. Never relabel an old program as a protocol.

## 1. Read the sources

Keep shell calls at the project root and use project-relative paths without `..` segments. For example, use
`head -80 .opencode/skills/build/program_io.py` without changing directories. Use the
bundled schemas and native read/search tools. Use the native write tool to save long JSON
patches and scripts, then run the checkpoint writer or script in a separate shell call.
Omit shell no-ops and redirects to paths
outside the project, including /dev/null. Pass the checkpoint writer's printed hash literally
in the next call. If a path is denied, leave it alone and retry
with a project-relative path.

First build step: archive the paper page by page, once. Read paper.pdf in physical page ranges with
`hs-pdf pages paper.pdf --from N --to M` and save the exact extracted text, retaining page boundaries, as
sourcetext/paper.txt. Then run `python .opencode/skills/build/source_pages.py plan paper.pdf`: it marks the pages
whose text layer is not enough, by priority. Read the `now` pages (scanned, OCR-scanned or garbled pages before the
references, results tables the text layer loses) with `python .opencode/skills/build/source_pages.py render
paper.pdf` (up to 6 page images at a time); open each PNG with the read tool (you can see images) and write
sourcetext/pages/paper/page-NNN.md in the format at the top of source_pages.py: the page's text, tables as text
tables, figures described in plain words, every section tagged with where it came from, unreadable parts listed as
unreadable. The first build also reads every `later` page (after the references: appendices, instruments and stimuli often sit
there, and a scanned page shows what it holds only when opened): run `render --later` until it reports none left.
`if relevant` pages (a figure on a clean page) are read only when the study needs them (`render --pages N` for one
page). Read every supplied PDF the same way, each with its own `--source`. Clean pages need no page
file: their text layer is the archive. Wording that will be quoted word for word (stories, questions, prompts,
instructions) read from an image gets the tag `image-read verbatim` and needs a second, independent reading: give a
fresh subagent (the task tool) only the PNG path and the section titles, never your transcription, and save its
reading as page-NNN.second.md with the same header and titles. `python .opencode/skills/build/source_pages.py check`
compares the two and lists what is unconfirmed, disputed or stale; look again at a disputed section, never pick one
reading silently. Later, read the archive (sourcetext/pages/paper/) instead of rendering again; render a page only
when the archive marks it unconfirmed, disputed, stale or unreadable, or a check points at it.
The protocol checks (`hsenv.checks`) compare verbatim protocol texts with sourcetext/<source>.txt and the blind
readings `sourcetext/<source>#second*.txt`; they do not read sourcetext/pages/. `check` writes the confirmed part of
the archive for them as `sourcetext/<source>#second-9.txt` (never edit it): the second reader's text of every page
whose image-read parts are all confirmed. So a passage confirmed in the archive needs no further blind reading; cite
it with `"read": "image"` and its page. For a page with a single-read `image-read` part (a table you read once) or
anything unconfirmed or disputed, the checks still need their own blind reading of that page, as before. Never cite
unconfirmed or disputed archive text as verbatim: transcribe it as `missing` or say what is still to be confirmed,
and report any `image_unconfirmed` the checks list to the researcher instead of claiming the study is done. Read authorized supplements the same way (`--source <name>`). Never open a PDF with the read tool (it cannot
be sent to the model), and never ask the researcher to export page images or to transcribe for you. Never guess
unreadable text, signs, labels or cells.
Use the paper's main results to guide the research overview, including findings outside the runnable scope.
Save a valid scholarly checkpoint as soon as the studies are identified. Use targeted schema reads
instead of reading the full protocol schema before the first save. Follow SCHOLARLY.md's evidence
check before reporting completion.

**First batch: copy this shape.** It passes `check_program.py` as written (a test keeps it valid);
replace the `<...>` text with what the paper prints, and add one `studies` entry per study.

<!-- first-batch-example:start -->
```json
{
  "schemaVersion": 2,
  "id": "author-1981-short-title",
  "title": "<Paper title as printed>",
  "intent": "reconstruct",
  "source": {
    "title": "<Paper title as printed>",
    "authors": "<First Author, Second Author, Third Author>",
    "filename": "paper.pdf",
    "venue": "<Journal, volume(issue), pages (year)>",
    "doi": "<10.xxxx/xxxxx, only if printed>"
  },
  "studies": [
    {"id": "s1", "title": "Study 1: <what it tests>", "type": "empirical", "description": "<one sentence>"},
    {"id": "s2", "title": "Study 2: <what it tests>", "type": "empirical", "dependsOn": ["s1"]},
    {"id": "s3", "title": "<Re-analysis of Studies 1-2>", "type": "analysis", "dependsOn": ["s1", "s2"]}
  ]
}
```
<!-- first-batch-example:end -->

- `source` allows only `title`, `authors`, `filename`, `venue`, `doi`, `version`; the first three are
  required. `authors` is one string, not a list. There is no `year`, `path` or `type`: put the year in
  `venue`. `filename` is `paper.pdf`. Omit `doi`/`venue` when the paper does not print them.
- Every study needs `id`, `title` and `type` (`empirical`, `analysis` for a study that only re-analyses
  data, or `unspecified`); `description` and `dependsOn` are the only other keys.

**Plan one batch per area, per study.** `check_program.py --complete` requires each `empirical` study
to have: participants (`participants` node), design (`design` node, with its `condition` nodes),
variables (`variable` or `record` nodes), procedure and materials (`procedure` node or the study's
steps, with the materials they show), analysis (`analysis` node) and results (`result` nodes). An
`analysis` study needs only analysis and results. Each area holds source-supported content or a
`missing` field with an issue, never invented text. Batches in this order (study by study, each area
with its evidence) pass the coverage check the first time instead of being reminded area by area.

Build and check the initial delivery from the paper and materials already in the project. Record
missing materials and the exact source needed. Search for external materials when preparing a
requested experiment, under AGENTS.md's rules. Do not fetch participant-level data.

## 2. Prepare the requested experiment

When the user says they want to run an experiment, prepare that scope using the existing source map and
research document, preserving the others and all researcher edits. Do not repeat a completed whole-paper
extraction. Start with the paper's material links. For OSF, list files with
`python .opencode/skills/build/fetch_source.py . --list <OSF URL>`, then use that helper to
save the relevant instruments and stimuli with their provenance. Check which parts of the
requested flow those files support, including item wording, display order and randomization.
Resolve questions from available materials yourself; use the existing question interaction only
for a specific unresolved material or scientific choice. The user reviews the relevant scope, not a checklist
of every field. Missing original question wording cannot become a reported or verbatim prompt: offer a
separate `variants/<name>/` proposal with exact changes for confirmation. Never enable a modified original
silently; never run an unapproved variant through the original-study route. Actual model calls still require
Simulation's explicit scope/model/cost approval. A request to prepare or run is not a payment approval.

## 3. Save a protocol in checkpoints

Start a blocked draft from [DRAFT_PROTOCOL.json](DRAFT_PROTOCOL.json). Replace its example metadata and
arms with the source-backed study map. Set `meta.title` to the exact title printed on the paper and
record the source files under `meta.sources`. The app's draft completion check requires both.
Keep `schema_version: "1"` and use the empty stage only for an
unprepared draft. Consult `.opencode/hsenv/schema/protocol.v1.json` for schema questions. Include every
blocked study.
Save small JSON object patches in `.humanstudy/tmp/`, then apply:

```
python .opencode/skills/build/protocol_io.py .humanstudy/tmp/patch-01.json --expected-hash absent
```

The helper prints the current raw-file SHA-256. Use it as `--expected-hash` for the next patch. Re-read after a
conflict; never force overwrite. Object keys merge; arrays replace as a whole, so preserve existing unaffected
entries. Never delete researcher changes. Refine uses proposals rather than silently replacing an accepted file.

Preserve all available background, research questions, hypotheses, conclusions and limitations in the scholarly program with citations;
absence in the paper is explicit, never a fabricated hypothesis. Keep unavailable auxiliary items in omitted,
with their reasons and effects on the replay scope. Exact timing/click exclusions and unsupported analyses must
be declared rather than silently claimed reproduced. Uncertainty is allowed in a finished draft.

## 4. Check the saved draft

For the shared schema and mechanical checks, set `PYTHONPATH=.opencode/hsenv` and run:

```
python -m hsenv.schema_check protocol.json --kind protocol
python -m hsenv.checks protocol.json --source-text paper=sourcetext/paper.txt
```

Keep reports under review/. Schema and reference checks must pass. If no arm is runnable, keep the valid
blocked draft and explain why. Leave `high_fidelity` for an independent review.

Write study.json using `.opencode/hsenv/schema/study.v1.json`, matching id and schema version; record a canonical
JSON SHA-256, the source authors/year/licences, actual check status and evidence paths. Never invent metadata.
The app separately checks the exact saved draft; an agent's PASS message is not a completion certificate.

## 5. Views

Generate `artifacts/preview.html` with the preview skill:
`python .opencode/skills/preview/make_preview.py`.
This costs no model calls and shows seeded participant paths, not exhaustive behavior. It is bound to the
protocol's current bytes. Regenerate after accepted changes; stale views must not stand in for the current study.
Other artifacts are optional and query-driven, never a prerequisite to inspecting the protocol.

## 6. Report

Stop the initial build when the scholarly program is complete, the protocol is structurally valid, every identified study is included or explicitly not prepared/blocked,
sources/citations and missing items are saved, and the participant preview is prepared. Say plainly what is
ready, what is missing and which analyses are outside scope. Open questions are program issues (AGENTS.md "Open
questions"): in chat, give their number by kind and point to the Study document instead of listing them. A current experiment preview does not replace the research overview. Do not claim a human replication or independent
review. Do not run a paid simulation, download private sources, or publish a study as part of a build.
