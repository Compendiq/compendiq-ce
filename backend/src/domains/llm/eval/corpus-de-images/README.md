# German image-bearing eval corpus (#1115 P5a)

65 German Wikipedia articles carrying 187 vendored images
(6.19 MB), built by `tools/eval-corpus-images/build.py`.

| Shape | Pages | What it is |
|---|---|---|
| `technical` | 16 | engineering diagrams and schematics |
| `science` | 16 | labelled scientific figures |
| `process` | 17 | process, lifecycle and network notation |
| `photo` | 16 | photographs of things and places |

## What it is for

#1115 adds an image retrieval leg beside the text one. Measuring it needs pages
where the picture carries information the prose does not — which is the ordinary
shape of a Confluence page, where somebody pastes a diagram and writes around it
rather than describing it.

So **the page bodies carry no captions and no alt text.** Every image is
`![](images/…)`, empty alt, and the caption the article had is in
`MANIFEST.json` instead. That is not tidiness: a page that captions its own
figures is answerable from text alone, and an image leg measured on it would
score a win it did not earn. The captions still have to exist somewhere for the
independent labeller (P5c) to write `expectedImages[]` against, and the manifest
is where they live.

## Eval identity

Only the `--images --arm B|C` axis reaches this corpus. It stays absent from
`CORPUS_DIRS` and `corpusDirsForLanguage`, so image refreshes do not invalidate
text-axis baselines. `fixture-de-images.json` pins this manifest's digest;
inspect changed images and revalidate their labels before updating that pin.
Its labels were written by independent, blind labellers on a different model
from the implementer. Keep their authorship and query identities intact.
Image-axis measurements from before a refresh are historical results, not
baselines for the new corpus.

## Licensing

Third-party content, licensed separately from this repository's **AGPL-3.0**
(root `LICENSE`), and a test fixture rather than product content. Page text is
CC BY-SA 4.0 (adapted); images carry their own licences. Obligations, per page
and per image, are in `LICENSE-ATTRIBUTION.md`.

## Rebuilding

```bash
cd tools/eval-corpus-images
python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
.venv/bin/python build.py            # rebuild pinned revisions; fail on detected drift
.venv/bin/python build.py --update   # moves to current revisions — obliges a re-label
```

A plain run reads the `revid` of every page back out of `MANIFEST.json`, so it
asks for the committed revision rather than whatever the article says today.
That is where the pinning starts and not where it ends, because a revid does
**not** pin the prose: `action=parse&oldid=` renders that revision's wikitext
through the *current* template set and parser, so a template edit or a MediaWiki
release moves the text of a page nobody edited. So each page also records a
`textSha256` over the Markdown it produced, and a rebuild that renders different
bytes names the page and exits non-zero.

Commons serves current source files: each image records the upstream `sha1`,
and a changed sha1 makes the build exit non-zero. The source hash does not pin
the thumbnail renderer or the local encoder, so a plain build also decodes every
regenerated image whose bytes differ from the committed file and compares its
format, size and pixels with it; a byte-identical image needs no decoding. A
byte difference alone does not fail — PNG deflate output depends on the zlib
Pillow bundles per platform — and an image whose pixels reproduce keeps its
committed bytes. Upstream drift reviewed and deliberately not absorbed is
listed as exact digest pairs in `tools/eval-corpus-images/accepted-drift.json`;
only those exact pairs keep the committed file, anything else fails.

The remaining checks detect lost pages/images and an exceeded image budget.
`--update` skips the four drift checks, not the budget. A pinned run never
writes this directory: it refuses an uncommitted or inconsistent corpus before
fetching, and leaves a failed rebuild in `corpus-de-images.staging/` for
`git diff --no-index`. Re-running never accepts drift.

Do not hand-edit generated data. `--update` stages the complete directory
before replacing it; fetch failures preserve the old corpus. For an encoder-only
migration, follow the controlled refresh procedure in
`tools/eval-corpus-images/README.md` rather than absorbing unrelated upstream
changes with `--update`. `corpus-de-images.test.ts` checks the manifest against
the files beside it, including page digests and encoded image sizes.

## What the licence filter rejected on this build

The articles carry **1073** captioned figures between them. A page
contributes at most 3, so the filter ran on **206**
of them and refused **19**. The larger number is not the
filter's denominator and is not quoted as one.

| Reason | Figures |
|---|---|
| no named author | 12 |
| licence not permitted | 4 |
| not hosted on Commons | 3 |
