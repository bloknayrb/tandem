#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["fonttools==4.61.1"]
# ///
"""Writes the font rebuild's fixtures into tests/fixtures/pmd-fonts/.

Usage: scripts/pmd-fonts/make-fixtures.py <LiberationSans-Regular.ttf>

Each fixture exercises one path of src/server/file-io/pmd/fonts/ (ADR-063
rule 5). They are small subsets of Liberation Sans (SIL OFL 1.1), renamed
"Rebuild Fixture" because "Liberation" is a Reserved Font Name; the licence
is tests/fixtures/pmd-fonts/OFL.txt. Kept: hinting (fpgm, prep, cvt, gasp,
glyph and composite instructions), `kern` and `post` format 2, so every drop
path has something to drop. The run is deterministic:
the same source gives the same bytes.
"""

import sys
from pathlib import Path

from fontTools import subset
from fontTools.fontBuilder import FontBuilder
from fontTools.pens.t2CharStringPen import T2CharStringPen
from fontTools.ttLib import TTFont, newTable
from fontTools.ttLib.tables._c_m_a_p import CmapSubtable

OUT = Path(__file__).resolve().parents[2] / "tests" / "fixtures" / "pmd-fonts"
TEXT = (
    "".join(chr(c) for c in range(0x20, 0x7F))
    + "ÀÁÂÃÄÅÇÈÉÊËÌÍÎÏÑÒÓÔÕÖÙÚÛÜÝàáâãäåçèéêëìíîïñòóôõöùúûüý"
    + "\u2013\u2014\u2018\u2019\u201c\u201d\u2026\u00a0"
)
FAMILY = "Rebuild Fixture"


def rename(font: TTFont, style: str) -> None:
    name = font["name"]
    name.names = []
    for nid, value in [
        (0, "Copyright (c) 2010 Google Corporation; (c) 2012 Red Hat, Inc."),
        (1, FAMILY),
        (2, style),
        (4, f"{FAMILY} {style}"),
        (6, f"RebuildFixture-{style}"),
        (13, "SIL Open Font License 1.1"),
    ]:
        name.setName(value, nid, 3, 1, 0x409)
    font["head"].created = font["head"].modified = 0


def base(src: str) -> TTFont:
    opts = subset.Options()
    opts.hinting = True
    opts.legacy_kern = True
    opts.layout_features = ["*"]
    opts.name_IDs = ["*"]
    opts.notdef_outline = True
    opts.glyph_names = True
    opts.drop_tables = []
    font = TTFont(src)
    s = subset.Subsetter(opts)
    s.populate(text=TEXT)
    s.subset(font)
    rename(font, "Regular")
    return font


def save(font: TTFont, name: str) -> None:
    font.recalcTimestamp = False
    font.save(OUT / name, reorderTables=True)
    print("wrote", name)


def main(src: str) -> None:
    OUT.mkdir(parents=True, exist_ok=True)

    hinted = base(src)
    save(hinted, "hinted.ttf")

    kern_only = base(src)
    for tag in ("GPOS", "GSUB", "GDEF"):
        del kern_only[tag]
    save(kern_only, "kern-only.ttf")

    vs = base(src)
    order = vs.getGlyphOrder()
    a = vs.getBestCmap()[ord("A")]
    sub14 = CmapSubtable.newSubtable(14)
    sub14.platformID, sub14.platEncID, sub14.language = 0, 5, 0xFF
    sub14.cmap = {}
    sub14.uvsDict = {0xFE00: [(ord("A"), a)]}
    vs["cmap"].tables.append(sub14)
    sub12 = CmapSubtable.newSubtable(12)
    sub12.platformID, sub12.platEncID, sub12.language = 3, 10, 0
    sub12.cmap = {**vs.getBestCmap(), 0x1F600: order[order.index(a)], 0xFE00: a}
    vs["cmap"].tables.append(sub12)
    save(vs, "cmap14.ttf")

    variable = base(src)
    fvar = newTable("fvar")
    fvar.axes = []
    fvar.instances = []
    variable["fvar"] = fvar
    save(variable, "variable.ttf")

    fb = FontBuilder(1000, isTTF=False)
    fb.setupGlyphOrder([".notdef", "A"])
    fb.setupCharacterMap({ord("A"): "A"})
    pen = T2CharStringPen(500, None)
    pen.moveTo((0, 0))
    pen.lineTo((500, 0))
    pen.lineTo((250, 700))
    pen.closePath()
    box = T2CharStringPen(500, None)
    box.moveTo((0, 0))
    box.lineTo((500, 0))
    box.lineTo((500, 700))
    box.lineTo((0, 700))
    box.closePath()
    fb.setupCFF("RebuildFixtureCFF", {}, {".notdef": box.getCharString(), "A": pen.getCharString()}, {})
    fb.setupHorizontalMetrics({".notdef": (500, 0), "A": (500, 0)})
    fb.setupHorizontalHeader(ascent=800, descent=-200)
    fb.setupNameTable({"familyName": "Rebuild Fixture CFF", "styleName": "Regular"})
    fb.setupOS2()
    fb.setupPost()
    fb.font["head"].created = fb.font["head"].modified = 0
    save(fb.font, "cff.otf")


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    main(sys.argv[1])
