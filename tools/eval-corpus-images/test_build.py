#!/usr/bin/env python3
"""Unit tests for the pure text transforms and the image-drift check in `build.py`.

Stdlib `unittest`, deliberately: `requirements.txt` is pinned to what the
committed corpus was built with because Pillow's encoders decide output bytes,
and adding a test runner to that file would put a dependency nobody builds with
into the list that documents what the bytes came from. Run it from the same
venv as the builder — `build.py` imports requests/Pillow/bs4/markdownify/yaml
at module scope:

    .venv/bin/python -m unittest discover -s tools/eval-corpus-images

`drop_orphan_markers` is the one worth pinning here. It is a regex sweep over
the WHOLE rendered page, its subject is "a marker whose subject was stripped",
and its failure mode is silent: a deleted line inside a code sample moves the
page under a `textSha256` that only ever reports *that* the text moved.

`reconcile` is the other: the pinned-run verdict on text, Commons sha1 and
decoded pixels, including the accepted-drift record (#2057). It runs against
real files in a temp directory. `PinnedRun` drives `main()` itself with canned
article builds, because the guarantees that matter are about the whole run:
a failed pinned run never touches the corpus, a re-run cannot accept what the
first one rejected, and a dirty or incomplete corpus is refused before any
request. `AcceptedDriftRecord` checks the committed record against the
committed corpus, and `EncoderCanary` pins the pixels the pinned encoder
produces from synthetic inputs, so a Pillow bump that moves pixels fails here,
offline, before anybody rebuilds the corpus.

No test here may reach the network: `setUpModule` replaces the HTTP session's
`request` with one that fails the test.
"""

from __future__ import annotations

import contextlib
import hashlib
import io
import json
import os
import random
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from bs4 import BeautifulSoup
from PIL import Image, ImageDraw

import build
from build import (
    AcceptedDrift,
    CommittedCorpus,
    collect_figures,
    downscale_and_encode,
    drop_orphan_markers,
    hoist_boxed_figures,
    load_accepted_drift,
    lost_since,
    pixel_digest,
    read_committed,
    reconcile,
    strip_noise,
    to_markdown,
)


def setUpModule():
    def refuse(*args, **kwargs):
        raise AssertionError(f"test_build is offline; a test tried to fetch {args[1:2]}")

    build.session.request = refuse


class DropOrphanMarkers(unittest.TestCase):
    def test_drops_marker_only_lines_in_prose(self):
        for marker in ["1", "12", "2)", "(3)", "*", "\\*", "**", "†", "‡"]:
            with self.subTest(marker=marker):
                # The line goes entirely — it is not blanked — because
                # `drop_empty_headings` counts content lines after this runs.
                self.assertEqual(
                    drop_orphan_markers(f"Vorher\n{marker}\nNachher"),
                    "Vorher\nNachher",
                )

    def test_leaves_prose_alone(self):
        # `a)` is plausible prose and is deliberately not in the pattern; a line
        # that merely STARTS with a marker is a sentence, not an orphan.
        md = "Der TCP-Header\na)\n1. Schritt\n1 Byte\nAbschnitt"
        self.assertEqual(drop_orphan_markers(md), md)

    def test_keeps_marker_shaped_lines_inside_a_fence(self):
        md = "\n".join(["Beispiel", "```", "1", "*", "2)", "```", "Danach"])
        self.assertEqual(drop_orphan_markers(md), md)

    def test_keeps_them_inside_a_fence_with_an_info_string(self):
        md = "\n".join(["Beispiel", "```python", "1", "```", "Danach"])
        self.assertEqual(drop_orphan_markers(md), md)

    def test_resumes_dropping_after_the_fence_closes(self):
        md = "\n".join(["```", "1", "```", "Zwischentext", "2", "Ende"])
        self.assertEqual(
            drop_orphan_markers(md),
            "\n".join(["```", "1", "```", "Zwischentext", "Ende"]),
        )

    def test_handles_more_than_one_fence(self):
        md = "\n".join(["```", "1", "```", "*", "```", "2", "```"])
        self.assertEqual(
            drop_orphan_markers(md),
            "\n".join(["```", "1", "```", "```", "2", "```"]),
        )

    def test_an_unclosed_fence_exempts_the_rest(self):
        # The safe direction: a page whose fence never closes is malformed, and
        # keeping a line that might be code beats deleting one that is.
        md = "\n".join(["Text", "```", "1", "*"])
        self.assertEqual(drop_orphan_markers(md), md)

    def test_indented_fences_still_toggle(self):
        md = "\n".join(["- Liste", "  ```", "  1", "  ```", "2"])
        self.assertEqual(
            drop_orphan_markers(md),
            "\n".join(["- Liste", "  ```", "  1", "  ```"]),
        )


def png(pixels: list[tuple[int, int, int]], width: int = 4, **save) -> bytes:
    """An opaque palette PNG, the mode the builder writes; exact for <= 256 colours."""
    img = Image.new("RGB", (width, len(pixels) // width))
    img.putdata(pixels)
    buf = io.BytesIO()
    img.quantize(colors=256, method=Image.MEDIANCUT, dither=Image.NONE).save(buf, format="PNG", **save)
    return buf.getvalue()


PIXELS = [(i * 13 % 256, i * 29 % 256, i * 47 % 256) for i in range(16)]


class PixelDigest(unittest.TestCase):
    def test_deflate_level_moves_bytes_not_pixels(self):
        # Pillow 13.0.0's macOS and manylinux wheels used different zlib
        # implementations: identical pixels, different deflate output.
        fast, small = png(PIXELS, compress_level=0), png(PIXELS, optimize=True)
        self.assertNotEqual(fast, small)
        self.assertEqual(pixel_digest(fast), pixel_digest(small))

    def test_palette_order_is_not_a_pixel_change(self):
        a = Image.new("RGB", (4, 4)); a.putdata(PIXELS)
        b = a.quantize(colors=16, method=Image.MEDIANCUT, dither=Image.NONE)
        reordered = b.remap_palette(list(reversed(range(16))))
        out = []
        for img in (b, reordered):
            buf = io.BytesIO(); img.save(buf, format="PNG"); out.append(buf.getvalue())
        self.assertNotEqual(out[0], out[1])
        self.assertEqual(pixel_digest(out[0]), pixel_digest(out[1]))

    def test_one_changed_channel_value_is_a_pixel_change(self):
        moved = list(PIXELS); moved[5] = (moved[5][0], moved[5][1], (moved[5][2] + 1) % 256)
        self.assertNotEqual(pixel_digest(png(PIXELS)), pixel_digest(png(moved)))

    def test_size_and_format_are_part_of_the_digest(self):
        self.assertNotEqual(pixel_digest(png(PIXELS, width=4)), pixel_digest(png(PIXELS, width=8)))
        img = Image.new("RGB", (4, 4), (10, 20, 30))
        as_png, as_jpeg = io.BytesIO(), io.BytesIO()
        img.quantize(colors=1).save(as_png, format="PNG"); img.save(as_jpeg, format="JPEG", quality=100)
        self.assertNotEqual(pixel_digest(as_png.getvalue()), pixel_digest(as_jpeg.getvalue()))

    def test_encodings_the_builder_does_not_write_are_refused_not_normalised(self):
        # Each of these digested equal to a different image, or differently from
        # the same one, before the refusal (review A-7).
        for label, data in unsupported_pngs().items():
            with self.subTest(label):
                with self.assertRaises(ValueError) as refused:
                    pixel_digest(data)
                self.assertIn(label, str(refused.exception))

    def test_a_later_frame_cannot_hide_behind_frame_one(self):
        # Review R2-7: these differ only in frame two and digested equal.
        one, two = animated(png(PIXELS), 1), animated(png(PIXELS), 2)
        self.assertNotEqual(one, two)
        for data in (one, two):
            with self.assertRaises(ValueError) as refused:
                pixel_digest(data)
            self.assertIn("PNG mode P with 2 frames", str(refused.exception))


def animated(still: bytes, step: int) -> bytes:
    """`still` as frame one of a two-frame APNG whose frame two recolours one pixel."""
    with Image.open(io.BytesIO(still)) as img:
        first = img.copy()
    second = first.copy()
    second.putpixel((0, 0), (first.getpixel((0, 0)) + step) % 16)
    buf = io.BytesIO()
    first.save(buf, format="PNG", save_all=True, append_images=[second], duration=100, loop=0)
    return buf.getvalue()


def unsupported_pngs() -> dict[str, bytes]:
    """PNG encodings outside `SUPPORTED_IMAGE_MODES`, keyed by the mode the refusal names."""
    rgb = Image.new("RGB", (4, 4), (1, 2, 3))

    def save(img: Image.Image, **options) -> bytes:
        buf = io.BytesIO()
        img.save(buf, format="PNG", **options)
        return buf.getvalue()

    return {
        "PNG mode RGB with transparency": save(rgb, transparency=(1, 2, 3)),  # tRNS on truecolour
        "PNG mode P with transparency": save(rgb.quantize(colors=1), transparency=0),  # tRNS on a palette
        "PNG mode I;16": save(Image.new("I;16", (4, 4), 500)),
        "PNG mode RGBA": save(rgb.convert("RGBA")),
        "PNG mode P with 2 frames": animated(png(PIXELS), 1),
    }


def isolated_git_env() -> dict[str, str]:
    """An allowlisted environment for git in these tests.

    Git hooks export GIT_DIR, GIT_WORK_TREE and GIT_INDEX_FILE; inherited, they
    would send a test's `git add`/`commit` (and the builder's `git status`) to
    another repository. Only PATH and the platform's temp/system variables pass.
    """
    keep = {name: os.environ[name] for name in ("PATH", "SYSTEMROOT", "TMPDIR") if name in os.environ}
    return {**keep, "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"}


def case_insensitive_tmp() -> bool:
    """Whether the temporary filesystem treats `probe` and `PROBE` as one name (macOS default)."""
    with tempfile.TemporaryDirectory() as base:
        (Path(base) / "probe").mkdir()
        return (Path(base) / "PROBE").exists()


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def image_entry(file: str, data: bytes, sha1: str = "0" * 40) -> dict:
    return {
        "file": file, "width": 4, "height": 4, "bytes": len(data), "format": "png",
        "sourceTitle": f"File:{file}.svg", "sha1": sha1,
    }


class Reconcile(unittest.TestCase):
    """A pinned run's verdict over a committed corpus and a staged rebuild."""

    TEXT = b"# Seite\n\nKosten 4,3 Euro-Cent/kWh.\n"
    MOVED = b"# Seite\n\nKosten 4,6 Euro-Cent/kWh.\n"
    MOVED_AGAIN = b"# Seite\n\nKosten 4,7 Euro-Cent/kWh.\n"
    IMG = "images/seite__1.png"

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.corpus = Path(tmp.name) / "corpus"
        self.staging = Path(tmp.name) / "corpus.staging"
        self.old_image = png(PIXELS, optimize=True)
        self.write(self.corpus, {"seite.md": self.TEXT, self.IMG: self.old_image})
        self.manifest = {"pages": [self.page(self.TEXT, self.old_image)]}

    def write(self, base: Path, files: dict[str, bytes]) -> None:
        for name, data in files.items():
            path = base / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)

    def page(self, text: bytes, image: bytes, sha1: str = "0" * 40) -> dict:
        return {"file": "seite.md", "textSha256": sha256(text), "images": [image_entry(self.IMG, image, sha1)]}

    def run_build(self, text: bytes, image: bytes, sha1: str = "0" * 40, accepted: AcceptedDrift | None = None):
        """Stage what a rebuild produced, then reconcile it as `main` does."""
        self.write(self.staging, {"seite.md": text, self.IMG: image})
        pages = [self.page(text, image, sha1)]
        committed = read_committed(self.manifest, self.corpus)
        return pages, reconcile(committed, pages, accepted or AcceptedDrift(), self.staging)

    def staged(self, name: str) -> bytes:
        return (self.staging / name).read_bytes()

    def test_encoder_only_difference_keeps_the_committed_bytes(self):
        rebuilt = png(PIXELS, compress_level=0)
        pages, verdict = self.run_build(self.TEXT, rebuilt)
        self.assertFalse(verdict.new_drift)
        self.assertEqual(verdict.reencoded, [self.IMG])
        self.assertEqual(self.staged(self.IMG), self.old_image)
        self.assertEqual(pages[0]["images"][0]["bytes"], len(self.old_image))

    def test_a_changed_pixel_fails_and_stays_as_built(self):
        moved = list(PIXELS); moved[0] = (255, 255, 255)
        rebuilt = png(moved, optimize=True)
        _, verdict = self.run_build(self.TEXT, rebuilt)
        self.assertEqual(len(verdict.images), 1)
        self.assertIn(self.IMG, verdict.images[0])
        self.assertEqual(self.staged(self.IMG), rebuilt)

    def test_a_changed_text_value_fails(self):
        _, verdict = self.run_build(self.MOVED, self.old_image)
        self.assertEqual(len(verdict.text), 1)
        self.assertEqual(self.staged("seite.md"), self.MOVED)

    def test_the_exact_accepted_text_pair_keeps_the_committed_page(self):
        accepted = AcceptedDrift(pages={"seite.md": (sha256(self.TEXT), sha256(self.MOVED))})
        pages, verdict = self.run_build(self.MOVED, self.old_image, accepted=accepted)
        self.assertFalse(verdict.new_drift)
        self.assertEqual(self.staged("seite.md"), self.TEXT)
        self.assertEqual(pages[0]["textSha256"], sha256(self.TEXT))

    def test_a_further_moved_number_on_an_accepted_page_still_fails(self):
        # The record accepts one exact rendering, never "this page may drift".
        accepted = AcceptedDrift(pages={"seite.md": (sha256(self.TEXT), sha256(self.MOVED))})
        _, verdict = self.run_build(self.MOVED_AGAIN, self.old_image, accepted=accepted)
        self.assertEqual(len(verdict.text), 1)
        self.assertEqual(self.staged("seite.md"), self.MOVED_AGAIN)
        self.assertEqual(verdict.unused, ["pages: seite.md"])

    def test_a_moved_sha1_fails_unless_it_is_the_recorded_pair(self):
        _, verdict = self.run_build(self.TEXT, self.old_image, sha1="1" * 40)
        self.assertEqual(len(verdict.sources), 1)

        title = f"File:{self.IMG}.svg"
        accepted = AcceptedDrift(sources={title: ("0" * 40, "1" * 40)})
        pages, verdict = self.run_build(self.TEXT, self.old_image, sha1="1" * 40, accepted=accepted)
        self.assertFalse(verdict.new_drift)
        self.assertEqual(pages[0]["images"][0]["sha1"], "0" * 40)

        _, verdict = self.run_build(self.TEXT, self.old_image, sha1="2" * 40, accepted=accepted)
        self.assertEqual(len(verdict.sources), 1)

    def test_an_accepted_pixel_pair_keeps_the_committed_image_and_no_other(self):
        moved = list(PIXELS); moved[0] = (255, 255, 255)
        upstream = png(moved, optimize=True)
        accepted = AcceptedDrift(images={self.IMG: (pixel_digest(self.old_image), pixel_digest(upstream))})
        _, verdict = self.run_build(self.TEXT, upstream, accepted=accepted)
        self.assertFalse(verdict.new_drift)
        self.assertEqual(self.staged(self.IMG), self.old_image)

        moved[1] = (0, 0, 0)
        _, verdict = self.run_build(self.TEXT, png(moved, optimize=True), accepted=accepted)
        self.assertEqual(len(verdict.images), 1)

    def test_images_no_longer_built_are_lost_not_drift(self):
        pages = [{"file": "seite.md", "textSha256": sha256(self.TEXT), "images": []}]
        self.write(self.staging, {"seite.md": self.TEXT})
        verdict = reconcile(read_committed(self.manifest, self.corpus), pages, AcceptedDrift(), self.staging)
        self.assertFalse(verdict.new_drift)
        self.assertEqual(len(lost_since(self.manifest, pages)), 1)

    def test_a_first_build_has_nothing_to_compare(self):
        empty = CommittedCorpus({"pages": []})
        self.write(self.staging, {"seite.md": self.MOVED, self.IMG: png(PIXELS)})
        pages = [self.page(self.MOVED, png(PIXELS), "1" * 40)]
        self.assertFalse(reconcile(empty, pages, AcceptedDrift(), self.staging).new_drift)

    def test_tree_drift_compares_every_file_byte_for_byte(self):
        shutil.copytree(self.corpus, self.staging)
        self.assertEqual(build.tree_drift(self.corpus, self.staging), [])
        self.write(self.staging, {"LICENSE-ATTRIBUTION.md": b"author moved"})
        (self.staging / "seite.md").unlink()
        self.assertEqual(
            build.tree_drift(self.corpus, self.staging),
            ["seite.md: not in the rebuild", "LICENSE-ATTRIBUTION.md: new in the rebuild"],
        )

    def test_an_unsupported_rebuilt_encoding_fails_and_is_never_retained(self):
        for label, data in unsupported_pngs().items():
            with self.subTest(label):
                _, verdict = self.run_build(self.TEXT, data)
                self.assertTrue(verdict.new_drift)
                self.assertEqual(verdict.reencoded + verdict.accepted, [])
                self.assertEqual(len(verdict.unsupported), 1)
                self.assertIn(self.IMG, verdict.unsupported[0])
                self.assertIn(f"rebuilt {label}", verdict.unsupported[0])
                self.assertEqual(self.staged(self.IMG), data)

    def test_an_animation_over_the_committed_still_is_not_an_encoder_difference(self):
        # Frame one decodes to the committed pixels; before R2-7 this was "re-encoded".
        rebuilt = animated(self.old_image, 1)
        _, verdict = self.run_build(self.TEXT, rebuilt)
        self.assertEqual(verdict.reencoded, [])
        self.assertEqual(len(verdict.unsupported), 1)
        self.assertTrue(verdict.unsupported[0].startswith(f"{self.IMG} ("))
        self.assertTrue(verdict.unsupported[0].endswith("): rebuilt PNG mode P with 2 frames"))
        self.assertEqual(self.staged(self.IMG), rebuilt)


class PinnedRun(unittest.TestCase):
    """`main()` end to end, with canned article builds in place of the network.

    `--update` builds the corpus once from `self.upstream`; each test then
    changes what "upstream" renders and runs the pinned build or a deliberate
    `--update`. Every refused case asserts the corpus (with any local edit) is
    byte-for-byte what it was and that the rebuilt output sits in staging.
    """

    TEXT = "# Seite\n\nKosten 4,3 Euro-Cent/kWh. " + "Prosa. " * 120 + "\n\n![](images/seite__1.png)\n"

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.corpus = self.root / "corpus-de-images"
        self.staging = self.root / "corpus-de-images.staging"
        self.previous = self.root / "corpus-de-images.previous"
        self.record = self.root / "accepted-drift.json"
        self.calls = 0
        self.fail_title: str | None = None
        self.during_build = None  # called once, from inside the first canned article build
        self.upstream = {
            # Stored deflate: a same-size pixel edit stays possible (git test).
            "Seite": (self.TEXT, png(PIXELS, compress_level=0), "a" * 40),
            "Andere": (self.TEXT.replace("Seite", "Andere"), png(list(reversed(PIXELS)), optimize=True), "b" * 40),
        }
        for name, value in (
            ("CORPUS_DIR", self.corpus),
            ("STAGING_DIR", self.staging),
            ("PREVIOUS_DIR", self.previous),
            ("ACCEPTED_DRIFT_PATH", self.record),
            ("load_articles", lambda _path: [(title, "technical") for title in self.upstream]),
            ("resolve_revision", lambda title: (title, 1000)),
            ("build_page", self.canned_build_page),
        ):
            patcher = mock.patch.object(build, name, value, create=name == "PREVIOUS_DIR")
            patcher.start()
            self.addCleanup(patcher.stop)
        self.assertEqual(self.run_build("--update")[0], 0)
        self.calls = 0

    def canned_build_page(self, title, category, revid, stats, probe, out_dir):
        self.calls += 1
        if self.during_build is not None:
            hook, self.during_build = self.during_build, None
            hook()
        if title == self.fail_title:
            raise RuntimeError(f"gave up on {title} after 6 attempts")
        text, image, sha1 = self.upstream[title]
        slug = build.slugify(title)
        stats.candidates += 1
        stats.examined += 1
        (out_dir / f"{slug}.md").write_text(text.replace("seite", slug), encoding="utf8", newline="\n")
        (out_dir / "images" / f"{slug}__1.png").write_bytes(image)
        with Image.open(io.BytesIO(image)) as img:
            width, height = img.size
        source = f"File:{title}.svg"
        return {
            "file": f"{slug}.md", "title": title, "titleSource": "wikipedia", "source": "wikipedia-de",
            "url": f"https://de.wikipedia.org/wiki/{title}", "revid": revid,
            "textSha256": sha256(text.replace("seite", slug).encode("utf8")),
            "license": build.PAGE_LICENSE, "category": category,
            "images": [{
                "file": f"images/{slug}__1.png", "width": width, "height": height, "bytes": len(image),
                "format": "png", "sourceTitle": source, "sourceUrl": build.COMMONS_FILE_URL + source,
                "sha1": sha1, "author": "Max Mustermann", "requiredCredit": "", "license": "CC BY-SA 4.0",
                "licenseUrl": build.license_url("CC BY-SA 4.0"), "caption": f"Bild von {title}",
            }],
        }

    def run_build(self, *args: str) -> tuple[int, str]:
        err = io.StringIO()
        # The builder's own `git status` runs with the same allowlisted environment.
        with mock.patch.object(sys, "argv", ["build.py", *args]), contextlib.redirect_stdout(io.StringIO()), \
                contextlib.redirect_stderr(err), mock.patch.dict(os.environ, isolated_git_env(), clear=True):
            code = build.main()
        return code, err.getvalue().replace(str(self.root), "<tmp>")

    def snapshot(self, base: Path | None = None) -> dict[str, bytes]:
        base = base or self.corpus
        return {str(p.relative_to(base)): p.read_bytes() for p in base.rglob("*") if p.is_file()}

    def assert_rejected(self, code: int, before: dict[str, bytes]) -> None:
        self.assertEqual(code, 1)
        self.assertEqual(self.snapshot(), before, "a failed pinned run rewrote the corpus")

    def rendering(self, number: str) -> str:
        return self.TEXT.replace("4,3", number)

    def accept_text(self, rendering: str) -> None:
        page = json.loads((self.corpus / "MANIFEST.json").read_text(encoding="utf8"))["pages"][1]
        self.assertEqual(page["file"], "seite.md")
        self.record.write_text(json.dumps({"pages": [{
            "file": "seite.md", "committedTextSha256": page["textSha256"],
            "upstreamTextSha256": sha256(rendering.encode("utf8")), "cause": "Wechselkurs update",
        }]}), encoding="utf8")

    def test_a_reproduction_passes_and_leaves_the_corpus_alone(self):
        before = self.snapshot()
        title = "Seite"
        text, _, sha1 = self.upstream[title]
        self.upstream[title] = (text, png(PIXELS, optimize=True), sha1)  # encoder-only difference
        self.assertEqual(self.run_build()[0], 0)
        self.assertEqual(self.snapshot(), before)
        self.assertFalse(self.staging.exists())

    def test_two_rejected_rebuilds_in_a_row_fail_alike(self):
        # The r1 defect: the first failure swapped its drift in, so the second
        # run compared the drift with itself and passed without a review.
        before = self.snapshot()
        moved = list(PIXELS); moved[0] = (255, 255, 255)
        self.upstream["Seite"] = (self.rendering("4,7"), png(moved, optimize=True), "a" * 40)
        first = self.run_build()
        second = self.run_build()
        self.assert_rejected(first[0], before)
        self.assert_rejected(second[0], before)
        self.assertEqual(first[1], second[1])
        self.assertIn("<tmp>/corpus-de-images.staging", first[1])
        self.assertIn("4,7", (self.staging / "seite.md").read_text(encoding="utf8"))

    def test_only_the_recorded_rendering_is_accepted_and_only_from_verified_bytes(self):
        before = self.snapshot()
        self.accept_text(self.rendering("4,6"))
        self.upstream["Seite"] = (self.rendering("4,6"), *self.upstream["Seite"][1:])
        self.assertEqual(self.run_build()[0], 0)
        self.assertEqual(self.snapshot(), before)

        self.upstream["Seite"] = (self.rendering("4,7"), *self.upstream["Seite"][1:])
        self.assert_rejected(self.run_build()[0], before)

        # A local edit of the accepted page is refused before any build,
        # never retained as "committed".
        edited = self.TEXT.replace("4,3", "9,9")
        (self.corpus / "seite.md").write_text(edited, encoding="utf8", newline="\n")
        edited_state = self.snapshot()
        self.upstream["Seite"] = (self.rendering("4,6"), *self.upstream["Seite"][1:])
        self.calls = 0
        code, err = self.run_build()
        self.assert_rejected(code, edited_state)
        self.assertEqual(self.calls, 0)
        self.assertIn("seite.md does not hash to its manifest textSha256", err)

    def test_a_missing_canonical_image_is_refused_before_any_build(self):
        (self.corpus / "images" / "seite__1.png").unlink()
        before = self.snapshot()
        code, err = self.run_build()
        self.assert_rejected(code, before)
        self.assertEqual(self.calls, 0)
        self.assertIn("images/seite__1.png is missing", err)

    def test_a_failed_fetch_mid_build_leaves_the_corpus_alone(self):
        before = self.snapshot()
        self.fail_title = "Seite"
        code, err = self.run_build()
        self.assert_rejected(code, before)
        self.assertIn("gave up on Seite", err)
        self.assertTrue(self.staging.is_dir())

    def git(self, *args: str) -> None:
        subprocess.run(
            ["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", *args],
            cwd=self.root, check=True, capture_output=True, env=isolated_git_env(),
        )

    def commit_corpus(self) -> None:
        """Make `self.root` a checkout with the corpus committed; `*.local` is ignored."""
        (self.root / ".gitignore").write_text("*.local\n*.staging/\n*.previous/\naccepted-drift.json\n")
        self.git("init", "-q")
        self.git("add", "-A")
        self.git("commit", "-q", "-m", "corpus")

    def assert_refused_update(self, code: int, err: str, expected: dict[str, bytes], reason: str) -> None:
        self.assertEqual(code, 1)
        self.assertEqual(self.snapshot(), expected, "a refused --update lost or changed a local file")
        self.assertIn(reason, err)
        self.assertFalse(self.previous.exists())

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_an_uncommitted_corpus_edit_is_refused_by_both_modes(self):
        self.commit_corpus()
        # Same size, same format, same dimensions, still decodes: the manifest
        # cannot see this edit, only git can.
        moved = list(PIXELS); moved[0] = (255, 255, 255)
        edit = png(moved, compress_level=0)
        entry = json.loads((self.corpus / "MANIFEST.json").read_text(encoding="utf8"))["pages"][1]["images"][0]
        self.assertEqual((entry["file"], entry["bytes"]), ("images/seite__1.png", len(edit)))
        (self.corpus / entry["file"]).write_bytes(edit)
        before = self.snapshot()
        for args in ((), ("--update",)):
            with self.subTest(args=args):
                code, err = self.run_build(*args)
                self.assert_rejected(code, before)
                self.assertEqual(self.calls, 0)
                self.assertIn("uncommitted, untracked or ignored", err)

    def test_a_first_build_needs_no_git(self):
        # setUp's `--update` ran in a directory git knows nothing about.
        self.assertTrue((self.corpus / "MANIFEST.json").is_file())
        self.assertFalse(self.previous.exists())
        self.assertFalse(self.staging.exists())

    def test_update_refuses_an_existing_corpus_without_usable_git(self):
        # Fail closed: `self.root` is not a checkout, so cleanliness is unknown.
        before = self.snapshot()
        self.upstream["Seite"] = (self.rendering("4,7"), *self.upstream["Seite"][1:])
        code, err = self.run_build("--update")
        self.assert_refused_update(code, err, before, "git cannot establish")
        self.assertEqual(self.calls, 0)

    def test_a_pinned_run_without_git_says_what_it_cannot_attest(self):
        code, err = self.run_build()
        self.assertEqual(code, 0)
        self.assertIn("git cannot attest", err)

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_a_clean_deliberate_update_promotes_and_keeps_the_old_corpus(self):
        self.commit_corpus()
        before = self.snapshot()
        self.upstream["Seite"] = (self.rendering("4,7"), *self.upstream["Seite"][1:])
        code, _ = self.run_build("--update")
        self.assertEqual(code, 0)
        self.assertIn("4,7", (self.corpus / "seite.md").read_text(encoding="utf8"))
        old = {str(p.relative_to(self.previous)): p.read_bytes() for p in self.previous.rglob("*") if p.is_file()}
        self.assertEqual(old, before)
        self.assertFalse(self.staging.exists())

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_an_ignored_file_below_the_corpus_is_refused_before_fetching(self):
        self.commit_corpus()
        (self.corpus / "images" / "notizen.local").write_text("maintainer notes")
        before = self.snapshot()
        code, err = self.run_build("--update")
        self.assert_refused_update(code, err, before, "notizen.local")
        self.assertEqual(self.calls, 0)

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_a_change_made_during_the_build_survives_and_the_refresh_waits_in_staging(self):
        def edit_page():
            (self.corpus / "seite.md").write_text("lokale Änderung\n", encoding="utf8")

        def add_ignored():
            (self.corpus / "notizen.local").write_text("maintainer notes")

        def edit_and_commit():  # git is clean again; only the tree digest sees it
            edit_page()
            self.git("commit", "-q", "-am", "edit during the run")

        def leave_previous():
            self.previous.mkdir()
            (self.previous / "keep.txt").write_text("an earlier refresh")

        cases = (
            ("tracked edit", edit_page, "uncommitted, untracked or ignored"),
            ("ignored file", add_ignored, "notizen.local"),
            ("committed edit", edit_and_commit, "changed during the run"),
            ("leftover .previous", leave_previous, "still there from an earlier refresh"),
        )
        self.commit_corpus()
        for label, inject, reason in cases:
            with self.subTest(label):
                self.git("reset", "-q", "--hard")
                self.git("clean", "-qfdx", "--", "corpus-de-images")
                shutil.rmtree(self.previous, ignore_errors=True)
                self.upstream["Seite"] = (self.rendering("4,7"), *self.upstream["Seite"][1:])
                self.during_build = inject
                code, err = self.run_build("--update")
                self.assertEqual(code, 1)
                after = self.snapshot()
                self.assertIn(reason, err)
                if label != "leftover .previous":
                    self.assertFalse(self.previous.exists())
                else:
                    self.assertEqual((self.previous / "keep.txt").read_text(), "an earlier refresh")
                if label == "ignored file":
                    self.assertEqual(after["notizen.local"], b"maintainer notes")
                if label in ("tracked edit", "committed edit"):
                    self.assertEqual(after["seite.md"], "lokale Änderung\n".encode("utf8"))
                self.assertNotIn("4,7", after.get("seite.md", b"").decode("utf8"))
                self.assertIn("4,7", (self.staging / "seite.md").read_text(encoding="utf8"))

    def test_an_interrupted_refresh_is_not_a_first_build(self):
        # The state between promotion's two renames: corpus -> .previous done,
        # staging -> corpus not. Neither mode may treat it as a first build,
        # promote the unreviewed staging tree, or delete either tree.
        shutil.copytree(self.corpus, self.staging)
        (self.staging / "seite.md").write_text(self.rendering("4,7"), encoding="utf8")
        self.corpus.rename(self.previous)
        previous, staged = self.snapshot(self.previous), self.snapshot(self.staging)
        for args in ((), ("--update",)):
            with self.subTest(args=args):
                code, err = self.run_build(*args)
                self.assertEqual(code, 1)
                self.assertEqual(self.calls, 0)
                self.assertFalse(self.corpus.exists())
                self.assertEqual(self.snapshot(self.previous), previous)
                self.assertEqual(self.snapshot(self.staging), staged)
                self.assertIn("mv <tmp>/corpus-de-images.previous <tmp>/corpus-de-images", err)
                self.assertIn("mv <tmp>/corpus-de-images.staging <tmp>/corpus-de-images", err)

    def test_a_staging_tree_without_a_corpus_is_not_a_first_build(self):
        # A first build that never finished: staging only. Not promoted, not deleted.
        self.corpus.rename(self.staging)
        staged = self.snapshot(self.staging)
        code, err = self.run_build("--update")
        self.assertEqual(code, 1)
        self.assertEqual(self.calls, 0)
        self.assertFalse(self.corpus.exists())
        self.assertEqual(self.snapshot(self.staging), staged)
        self.assertIn("possibly incomplete and not reviewed", err)

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_a_leftover_previous_refuses_update_before_fetching(self):
        self.commit_corpus()
        self.previous.mkdir()
        (self.previous / "keep.txt").write_text("an earlier refresh")
        before = self.snapshot()
        code, err = self.run_build("--update")
        self.assertEqual(code, 1)
        self.assertEqual(self.calls, 0)
        self.assertEqual(self.snapshot(), before)
        self.assertEqual((self.previous / "keep.txt").read_text(), "an earlier refresh")
        self.assertIn("still there from an earlier refresh", err)

    def test_only_update_hashes_the_whole_tree(self):
        with mock.patch.object(build, "tree_digest", wraps=build.tree_digest) as digest:
            self.assertEqual(self.run_build()[0], 0)
        digest.assert_not_called()

    def test_an_unsupported_upstream_encoding_fails_the_run(self):
        before = self.snapshot()
        rgba = Image.open(io.BytesIO(self.upstream["Seite"][1])).convert("RGBA")  # same, opaque pixels
        buf = io.BytesIO()
        rgba.save(buf, format="PNG")
        self.upstream["Seite"] = (self.TEXT, buf.getvalue(), "a" * 40)
        code, err = self.run_build()
        self.assert_rejected(code, before)
        self.assertIn("images/seite__1.png (File:Seite.svg): rebuilt PNG mode RGBA", err)

    def alias_layouts(self):
        """Root layouts the builder must refuse: (label, make). `make()` builds the
        layout in a fresh temporary corpus and returns the real canonical tree."""
        def patch(name: str, value: Path) -> None:
            patcher = mock.patch.object(build, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

        def link(path: Path, target: Path) -> None:
            path.symlink_to(target, target_is_directory=True)

        def corpus_links_to_staging():  # review A-2's control
            self.corpus.rename(self.staging)
            link(self.corpus, self.staging)
            return self.staging

        def staging_inside_corpus():
            patch("STAGING_DIR", self.corpus / "nested.staging")
            return self.corpus

        def corpus_inside_previous():
            patch("PREVIOUS_DIR", self.root)
            return self.corpus

        def staging_is_corpus_by_another_name():
            patch("STAGING_DIR", self.corpus / ".." / self.corpus.name)
            return self.corpus

        return [
            ("corpus links to staging", corpus_links_to_staging),
            ("staging links to corpus", lambda: (link(self.staging, self.corpus), self.corpus)[1]),
            ("previous links to corpus", lambda: (link(self.previous, self.corpus), self.corpus)[1]),
            ("dangling staging link", lambda: (link(self.staging, self.root / "nowhere"), self.corpus)[1]),
            ("dangling previous link", lambda: (link(self.previous, self.root / "nowhere"), self.corpus)[1]),
            ("staging inside corpus", staging_inside_corpus),
            ("corpus inside previous", corpus_inside_previous),
            ("staging is the corpus by another name", staging_is_corpus_by_another_name),
        ]

    def assert_aliased_layout_is_refused(self, label: str, make, args: tuple[str, ...], with_git: bool) -> None:
        self.setUp()  # a fresh temporary corpus for every layout
        sentinel = f"SENTINEL-{label.replace(' ', '-')}-{'-'.join(args) or 'pinned'}.txt"
        (self.corpus / sentinel).write_text("only copy")
        if with_git:
            self.commit_corpus()
        real = make()
        before = self.snapshot(real)
        code, err = self.run_build(*args)
        self.assertEqual(code, 1)
        self.assertEqual(self.calls, 0)
        self.assertEqual(self.snapshot(real), before, "the canonical tree changed")
        self.assertEqual((real / sentinel).read_text(), "only copy")
        self.assertFalse((self.root / "nowhere").exists())
        self.assertRegex(err, "is a symbolic link|overlap")
        self.assertIn("nothing was fetched, created or deleted", err)

    def test_aliased_roots_are_refused_before_any_cleanup(self):
        for label, make in self.alias_layouts():
            for args in ((), ("--update",)):
                with self.subTest(layout=label, args=args):
                    self.assert_aliased_layout_is_refused(label, make, args, with_git=False)

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_aliased_roots_are_refused_in_a_checkout_too(self):
        for label, make in self.alias_layouts():
            for args in ((), ("--update",)):
                with self.subTest(layout=label, args=args):
                    self.assert_aliased_layout_is_refused(label, make, args, with_git=True)

    @unittest.skipUnless(case_insensitive_tmp(), "needs a case-insensitive temporary filesystem")
    def test_one_directory_under_two_spellings_is_refused(self):
        # Review R2-1 without a symlink or a mount: distinct names, one inode.
        def staging_is_the_corpus_in_capitals():
            patcher = mock.patch.object(build, "STAGING_DIR", self.corpus.with_name(self.corpus.name.upper()))
            patcher.start()
            self.addCleanup(patcher.stop)
            return self.corpus

        for with_git in (False, True) if shutil.which("git") else (False,):
            for args in ((), ("--update",)):
                with self.subTest(args=args, with_git=with_git):
                    self.assert_aliased_layout_is_refused(
                        "corpus in capitals", staging_is_the_corpus_in_capitals, args, with_git=with_git
                    )

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_git_ignores_a_hook_s_repository_variables(self):
        # Review R2-3: a hook's GIT_DIR / GIT_WORK_TREE / GIT_INDEX_FILE must not
        # receive the test's commits or the builder's status refresh.
        sentinel = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, sentinel, True)
        (sentinel / "kept.txt").write_text("sentinel")
        for args in (("init", "-q"), ("add", "kept.txt")):
            subprocess.run(["git", *args], cwd=sentinel, env=isolated_git_env(), check=True, capture_output=True)
        shutil.copyfile(sentinel / ".git" / "index", sentinel / "external-index")
        before = {str(p.relative_to(sentinel)): p.read_bytes() for p in sentinel.rglob("*") if p.is_file()}
        hook = {
            "GIT_DIR": str(sentinel / ".git"),
            "GIT_WORK_TREE": str(sentinel),
            "GIT_INDEX_FILE": str(sentinel / "external-index"),
        }
        with mock.patch.dict(os.environ, hook):
            self.commit_corpus()
            code, err = self.run_build()
        self.assertEqual(code, 0, err)
        self.assertNotIn("cannot attest", err)
        after = {str(p.relative_to(sentinel)): p.read_bytes() for p in sentinel.rglob("*") if p.is_file()}
        self.assertEqual(after, before, "a hook's repository received the test's git writes")


class RootOverlaps(unittest.TestCase):
    """`root_overlaps` itself, for layouts no unprivileged test can build everywhere."""

    def setUp(self):
        self.base = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.base, True)
        self.roots = {name: self.base / name for name in ("corpus", "staging", "previous")}

    def test_same_directory_compares_device_and_inode(self):
        for path in self.roots.values():
            path.mkdir()
        corpus = self.roots["corpus"]
        self.assertTrue(build.same_directory(corpus, self.base / "staging" / ".." / "corpus"))
        self.assertFalse(build.same_directory(corpus, self.roots["staging"]))
        self.assertFalse(build.same_directory(corpus, self.base / "missing"))

    def test_one_directory_by_identity_is_an_overlap(self):
        for path in self.roots.values():
            path.mkdir()
        self.assertEqual(build.root_overlaps(self.roots), [])
        # A second mount of the corpus at the staging path: distinct, non-nested
        # names that stat to one device and inode (review R2-1's Docker control).
        mounted = {self.roots["corpus"], self.roots["staging"]}
        with mock.patch.object(build, "same_directory", side_effect=lambda a, b: {a, b} == mounted):
            problems = build.root_overlaps(self.roots)
        self.assertEqual(len(problems), 1)
        self.assertIn("corpus", problems[0])
        self.assertIn("staging", problems[0])
        self.assertIn("same device and inode", problems[0])

    def test_distinct_roots_below_a_symlinked_ancestor_are_accepted(self):
        (self.base / "real" / "project").mkdir(parents=True)
        (self.base / "linked").symlink_to(self.base / "real", target_is_directory=True)
        via = self.base / "linked" / "project"
        roots = {name: via / name for name in ("corpus", "staging", "previous")}
        roots["corpus"].mkdir()
        roots["staging"].mkdir()
        self.assertEqual(build.root_overlaps(roots), [])


class AcceptedDriftRecord(unittest.TestCase):
    """The committed `accepted-drift.json` against the committed corpus."""

    def test_every_record_describes_the_committed_corpus(self):
        # A refresh that replaces a recorded file leaves a record that can no
        # longer match anything; it must go in the same change.
        accepted = load_accepted_drift(build.ACCEPTED_DRIFT_PATH)
        manifest = json.loads((build.CORPUS_DIR / "MANIFEST.json").read_text(encoding="utf8"))
        pages = {page["file"]: page for page in manifest["pages"]}
        sha1s = build.read_image_sha1s(manifest)
        images = {image["file"] for page in manifest["pages"] for image in page["images"]}
        for file, (before, _) in accepted.pages.items():
            with self.subTest(page=file):
                self.assertEqual(pages[file]["textSha256"], before)
                self.assertEqual(sha256((build.CORPUS_DIR / file).read_bytes()), before)
        for title, (before, _) in accepted.sources.items():
            with self.subTest(source=title):
                self.assertEqual(sha1s[title], before)
        for file, (before, _) in accepted.images.items():
            with self.subTest(image=file):
                self.assertIn(file, images)
                self.assertEqual(pixel_digest((build.CORPUS_DIR / file).read_bytes()), before)

    def test_the_loader_refuses_records_that_would_widen_acceptance(self):
        good = {"file": "a.md", "committedTextSha256": "a" * 64, "upstreamTextSha256": "b" * 64, "cause": "x"}
        cases = {
            "same digest twice": dict(good, upstreamTextSha256="a" * 64),
            "a wildcard": dict(good, upstreamTextSha256="*"),
            "blank cause": dict(good, cause=" "),
            "null cause": dict(good, cause=None),
            "non-string cause": dict(good, cause=42),
        }
        for label, entry in cases.items():
            with self.subTest(label), tempfile.TemporaryDirectory() as tmp:
                path = Path(tmp) / "accepted-drift.json"
                path.write_text(json.dumps({"pages": [entry]}), encoding="utf8")
                with self.assertRaises(ValueError):
                    load_accepted_drift(path)
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "accepted-drift.json"
            path.write_text(json.dumps({"pages": [good, good]}), encoding="utf8")
            with self.assertRaises(ValueError):
                load_accepted_drift(path)


def _encoded(raw: bytes, mime: str) -> tuple:
    out = downscale_and_encode(raw, mime)
    return (out.fmt, out.width, out.height, pixel_digest(out.data))


def _save(img: Image.Image, fmt: str, **kw) -> bytes:
    buf = io.BytesIO()
    img.save(buf, format=fmt, **kw)
    return buf.getvalue()


def _diagram() -> Image.Image:
    rng = random.Random(2057)
    img = Image.new("RGBA", (1024, 700), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)
    for _ in range(60):
        x, y = rng.randrange(0, 960), rng.randrange(0, 640)
        colour = (rng.randrange(256), rng.randrange(256), rng.randrange(256), 255)
        draw.rectangle((x, y, x + rng.randrange(20, 160), y + rng.randrange(10, 60)), outline=colour, width=3)
        draw.line((x, y, rng.randrange(0, 1024), rng.randrange(0, 700)), fill=colour, width=2)
        draw.text((x + 4, y + 4), f"Knoten {rng.randrange(100)}", fill=(0, 0, 0, 255))
    return img


def _photo() -> Image.Image:
    rng = random.Random(1115)
    r = Image.linear_gradient("L").resize((1280, 860), Image.BICUBIC)
    g = Image.radial_gradient("L").resize((1280, 860), Image.BICUBIC)
    img = Image.merge("RGB", (r, g, r.transpose(Image.Transpose.ROTATE_180)))
    draw = ImageDraw.Draw(img)
    for _ in range(400):
        x, y, s = rng.randrange(1280), rng.randrange(860), rng.randrange(4, 60)
        draw.ellipse((x, y, x + s, y + s), fill=(rng.randrange(256), rng.randrange(256), rng.randrange(256)))
    return img


class EncoderCanary(unittest.TestCase):
    """Pixels the pinned encoder makes from synthetic, licence-free inputs.

    Measured identical on macOS arm64, Linux arm64 and Linux amd64 with
    Pillow 13.0.0; the two tall inputs reproduce the resize that moved three
    corpus images in the Pillow 12.3 -> 13.0 bump (#1707) and digest
    differently under 12.3.0. A failure here means a dependency changed
    pixels: run the controlled encoder refresh (README), then update these.
    It cannot prove the corpus unchanged — only a pinned rebuild can.
    """

    def test_encoder_output_pixels(self):
        diagram, photo = _diagram(), _photo()
        cases = {
            "diagram": (_save(diagram, "PNG"), "image/svg+xml"),
            "photo": (_save(photo, "JPEG", quality=95), "image/jpeg"),
            "tall_png": (_save(diagram.convert("RGB").resize((250, 750), Image.NEAREST), "PNG"), "image/png"),
            "tall_jpeg": (_save(Image.open(io.BytesIO(_save(photo, "JPEG", quality=95))).resize((250, 692), Image.BICUBIC), "JPEG", quality=95), "image/jpeg"),
        }
        expected = {
            "diagram": ("png", 512, 350, "3a5b10c982ee8249c26662a5ef6403c1ffa966308ca88f56114b72142712497c"),
            "photo": ("jpeg", 512, 344, "904e51dc24144cd3ae105b1c0bbe489b5a67cc5b7c199db7e0d091ffa2c19803"),
            "tall_png": ("png", 171, 512, "926323f890ebf122f9721c5ea07988e8ae1443d79d8d53ecc23567ddd36e24bd"),
            "tall_jpeg": ("jpeg", 185, 512, "58573c0d22f46e441ad4f6b6bfd11213f673268aa887343b2d8f29ff8a78f3e1"),
        }
        for name, (raw, mime) in cases.items():
            with self.subTest(name):
                self.assertEqual(_encoded(raw, mime), expected[name])


# Rendered-article shapes that soupsieve's selector semantics decide. soupsieve
# is the engine behind `DROP_SELECTORS`, the boxed-figure hoist and the figure
# collection, and it is pinned because a semantics change moves page bytes.
# 4.0 changed what `<template>` contents match, so these run on a small inline
# sample rather than on a network fetch. PR Check runs this file (job
# `eval-corpus-tools`), offline.
SELECTOR_SAMPLE = """<div class="mw-parser-output">
<p>Intro.</p>
<div class="thumb tright"><div class="thumbinner">
<a class="image" href="/wiki/Datei:Foo.jpg"><img src="x.jpg"></a>
<div class="thumbcaption"><div class="magnify"><a>vergroessern</a></div>Eine ausreichend lange Bildunterschrift.</div>
</div></div>
<table class="infobox"><tr><td><figure><a href="/wiki/Datei:Box.jpg"><img></a>
<figcaption>Boxed figure caption text</figcaption></figure></td></tr></table>
<div class="toc">Inhalt</div><div style="display:none">versteckt</div>
<p>Ende</p>
%s</div>"""

TEMPLATE_BLOCK = (
    '<template><div class="infobox">im template</div>'
    '<figure><a href="/wiki/Datei:Tpl.png"><img></a>'
    "<figcaption>Template caption long enough</figcaption></figure></template>"
)


def sweep(extra: str = ""):
    soup = BeautifulSoup(SELECTOR_SAMPLE % extra, "html.parser")
    root = soup.select_one(".mw-parser-output")
    hoist_boxed_figures(root)
    strip_noise(soup)
    return root


class SelectorSemantics(unittest.TestCase):
    def test_drop_sweep_and_descendant_selector(self):
        root = sweep()
        # `.thumbinner .magnify` is a descendant selector: the magnifier inside
        # the caption goes, the caption text beside it stays.
        self.assertIsNone(root.select_one(".magnify"))
        self.assertIn("Eine ausreichend lange Bildunterschrift.", root.select_one(".thumbcaption").get_text())
        self.assertIsNone(root.select_one(".toc"))
        self.assertNotIn("versteckt", root.get_text())
        # `<iframe>` is deliberately not sampled: html.parser tokenises its body
        # as text on newer Pythons and as elements on 3.11.5, so the result
        # depends on the interpreter, not on soupsieve.

    def test_boxed_figure_is_hoisted_and_figures_collected_in_order(self):
        root = sweep()
        # The infobox figure lands at the top of the article before the box goes.
        self.assertEqual(root.find("figure").find("a")["href"], "/wiki/Datei:Box.jpg")
        self.assertIsNone(root.select_one("table"))
        self.assertEqual([f.file_title for f in collect_figures(root)], ["File:Box.jpg", "File:Foo.jpg"])
        self.assertNotIn("Inhalt", to_markdown(root))

    def test_template_contents_are_not_swept_by_selectors(self):
        # soupsieve 4.0 does not match inside `<template>` (2.9.2 did), so a
        # `.infobox` there survives the drop sweep. This is the one semantic the
        # upgrade changes for the builder's selectors: it fails on 2.9.2 and
        # pins what the vendored corpus was re-verified against.
        root = sweep(TEMPLATE_BLOCK)
        self.assertIn("im template", root.find("template").get_text())


if __name__ == "__main__":
    unittest.main()
