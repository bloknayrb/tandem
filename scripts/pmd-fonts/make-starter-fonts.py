#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["fonttools==4.69.1"]
# ///
"""Writes the fonts a new .pmd file carries into vendor/pmd-starter-fonts/.

Usage: scripts/pmd-fonts/make-starter-fonts.py [--check]

A .pmd draws only with fonts it holds, so "Save a copy as Portable Markdown"
(src/server/file-io/pmd/new-file/starter.ts) puts these in every copy it makes. They are
subsets of the Noto fonts (SIL OFL 1.1, no Reserved Font Name), read from the
npm packages pinned below, plus two faces of our own ("Tandem Box") that draw a
plain box for a character nothing else has: without one, a single odd character
leaves the whole file with no pages. Those two are dedicated to the public
domain (CC0 1.0): they go out inside other people's documents.

fontTools is pinned by hash in the lock file beside this one, which `uv run`
reads (`uv lock --script` writes it).

`pin.json` records each source and each written file's sha256.
`tests/server/pmd-starter-fonts.test.ts` holds the folder to it. The run is
deterministic, and `--check` builds again and compares without writing.
"""

import base64
import hashlib
import io
import json
import sys
import tarfile
import urllib.request
from pathlib import Path

from fontTools import subset
from fontTools.fontBuilder import FontBuilder
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.ttLib import TTFont, newTable
from fontTools.ttLib.tables._c_m_a_p import CmapSubtable
from fontTools.ttLib.tables.DefaultTable import DefaultTable

OUT = Path(__file__).resolve().parents[2] / "vendor" / "pmd-starter-fonts"
CC0 = Path(__file__).resolve().parents[2] / "public" / "chimes" / "LICENSE-VCSL.txt"
CC0_MARK = "-------------------------------------------------------\n"
BOX_LICENCE = """\
The fonts Tandem Box and Tandem Box Emoji (TandemBox-*.ttf) were drawn for
Tandem. They are dedicated to the public domain under CC0 1.0 Universal, whose
text follows: use, change and pass them on as you like, in any document.
"""
REGISTRY = "https://registry.npmjs.org/@expo-google-fonts"

SOURCES = {
    "noto-serif": ("0.4.2", "1xvAYegrtpCuPPunSyhvhV9FHWEzCWjikEoUJkvHt+WWvt+h7lKr+vkXNpqwFQM4W3KjXOccfLd5s04xLMjjDQ=="),
    "noto-sans-mono": ("0.4.2", "Am5TeZeLlqPiDbWH71OprS/LZTuWwvpZ0cEObA9I3/FO2uhZEHgbp+fm/3aDPbEiMNr7xN8YpUAnuyBGuEeHoQ=="),
    "noto-sans-math": ("0.4.2", "Kgj0kKibznTLYcbpR8Tk2ybr76uMOyrlyoP5F9G+0UiJzAMA4zG/XIlrgXKzfFGERhA0Rc3vbwDeeTxwXPlaYg=="),
    "noto-sans-symbols-2": ("0.4.1", "jFymG5s4OLlXpy9E9FQvSXpSnf43BIYcJiPXEHSw6LFNvbahkjmUWb/cj4vsX/KdUksGLTPbjB9iRuu8L3yJ8A=="),
    "noto-emoji": ("0.4.8", "zuq8xBS8nfdgqHXIwfdotQNObA22aMLdPJbFmzJt1AUjbBE4hP/K3az/GftD3e2/JTzRnX30C5lmpuNkVewRlA=="),
}
LICENCES = {
    "noto-serif": "OFL-NotoSerif.txt",
    "noto-sans-mono": "OFL-NotoSansMono.txt",
    "noto-sans-math": "OFL-NotoSansMath.txt",
    "noto-sans-symbols-2": "OFL-NotoSansSymbols2.txt",
    "noto-emoji": "OFL-NotoEmoji.txt",
}


def ranges(*spans):
    return {c for a, b in spans for c in range(a, b + 1)}


LATIN = ranges(
    (0x20, 0x7E), (0xA0, 0x17F), (0x192, 0x192), (0x218, 0x21B), (0x2BB, 0x2DD),
    (0x300, 0x36F), (0x1E80, 0x1E85), (0x1E9E, 0x1E9E), (0x1EA0, 0x1EF9), (0x2010, 0x2027),
    (0x2030, 0x205E), (0x2070, 0x209C), (0x20A0, 0x20BF), (0x2116, 0x2122), (0x2212, 0x2212),
    (0x2150, 0x218B), (0x2500, 0x259F), (0xFFFD, 0xFFFD),
)  # fmt: skip
GREEK_CYRILLIC = ranges((0x370, 0x3FF), (0x400, 0x52F), (0x1F00, 0x1FFF))
MATH = ranges((0x2190, 0x27BF), (0x2B00, 0x2BFF))
SYMBOLS = ranges((0x2300, 0x23FF), (0x2500, 0x27BF), (0x2B00, 0x2BFF))

SERIF = [
    ("NotoSerif-Regular", "400Regular/NotoSerif_400Regular.ttf"),
    ("NotoSerif-Italic", "400Regular_Italic/NotoSerif_400Regular_Italic.ttf"),
    ("NotoSerif-Bold", "700Bold/NotoSerif_700Bold.ttf"),
    ("NotoSerif-BoldItalic", "700Bold_Italic/NotoSerif_700Bold_Italic.ttf"),
]

# Characters that take no room: drawn as nothing, not as a box.
ZERO_WIDTH = ranges(
    (0x200B, 0x200F), (0x202A, 0x202E), (0x2060, 0x206F), (0xFE00, 0xFE0F), (0xFEFF, 0xFEFF)
)  # fmt: skip
# Every BMP character but the controls, the surrogates and the noncharacters.
BOX_BMP = ranges((0xA0, 0xD7FF), (0xE000, 0xFDCF), (0xFDF0, 0xFFFD))
# The planes above: rare and ancient scripts, music, mathematical letters, emoji, rare Han.
BOX_ASTRAL = ranges((0x10000, 0x1FBFF), (0x20000, 0x323AF))
# The invisible tags, and the marks that choose between forms of a Han character.
TAGS = ranges((0xE0020, 0xE007F), (0xE0100, 0xE01EF))


def spans(chars):
    """`chars` as `[first, last]` pairs."""
    out = []
    for c in sorted(chars):
        if out and out[-1][1] == c - 1:
            out[-1][1] = c
        else:
            out.append([c, c])
    return out


def fetch(name):
    version, digest = SOURCES[name]
    url = f"{REGISTRY}/{name}/-/{name}-{version}.tgz"
    with urllib.request.urlopen(url) as r:
        data = r.read()
    if base64.b64encode(hashlib.sha512(data).digest()).decode() != digest:
        sys.exit(f"{name} {version} does not match its pinned integrity")
    with tarfile.open(fileobj=io.BytesIO(data)) as tar:
        wanted = {m.name: tar.extractfile(m).read() for m in tar if m.isfile() and wanted_file(m.name)}
    return {k.removeprefix("package/"): v for k, v in wanted.items()}


def wanted_file(name):
    return name.endswith((".ttf", "/LICENSE_FONT"))


def cut(source, unicodes):
    opts = subset.Options()
    opts.layout_features = ["kern", "liga", "tnum", "lnum", "mark", "ccmp", "locl"]
    opts.hinting = False
    opts.drop_tables += ["vhea", "vmtx"]
    opts.name_IDs = [0, 1, 2, 3, 4, 5, 6, 13, 14, 16, 17]
    font = TTFont(io.BytesIO(source), recalcTimestamp=False)
    s = subset.Subsetter(opts)
    s.populate(unicodes=unicodes)
    s.subset(font)
    return save(font)


def save(font):
    out = io.BytesIO()
    font.save(out, reorderTables=True)
    return out.getvalue()


def covered(source):
    return set(TTFont(io.BytesIO(source)).getBestCmap())


def shared_array_cmap(zero, chars):
    """A format 4 table whose segments share two glyph arrays, one all boxes.

    fontTools writes one entry a character, past the table's 64 KB; here every
    segment is up to 256 characters long and points at the same 256 entries.
    """
    runs = []
    for c in sorted(chars):
        kind = c in zero
        last = runs[-1] if runs else None
        if last and last[1] == c - 1 and last[2] == kind and c - last[0] < 256:
            last[1] = c
        else:
            runs.append([c, c, kind])
    runs.append([0xFFFF, 0xFFFF, None])
    n = len(runs)
    u16 = lambda v: v.to_bytes(2, "big")  # noqa: E731
    offsets = b""
    for i, (_, _, kind) in enumerate(runs):
        # From this entry to the array's start: the entries left, then the arrays.
        offsets += u16(0 if kind is None else 2 * (n - i) + (512 if kind else 0))
    body = (
        b"".join(u16(r[1]) for r in runs)
        + u16(0)
        + b"".join(u16(r[0]) for r in runs)
        + b"".join(u16(1 if r[2] is None else 0) for r in runs)
        + offsets
        + u16(1) * 256
        + u16(2) * 256
    )
    selector = n.bit_length() - 1
    search = 2 * 2**selector
    head = [4, 14 + len(body), 0, 2 * n, search, selector, 2 * n - search]
    return b"".join(u16(v) for v in head) + body


def box_font(name, chars, zero):
    # A format 12 table has a row for each run of characters whose glyphs follow on, so above the
    # BMP there are 256 copies of each glyph, and a row for every 256 characters, not for every one.
    copies = 1 if max(chars | zero) <= 0xFFFF else 256
    boxes = [f"box{i}" for i in range(copies)]
    nones = [f"none{i}" for i in range(copies)]
    fb = FontBuilder(1000, isTTF=True)
    fb.setupGlyphOrder([".notdef", *boxes, *nones])
    fb.setupCharacterMap({})
    pen = TTGlyphPen(None)
    for x0, y0, x1, y1, back in ((60, 0, 540, 700, False), (110, 50, 490, 650, True)):
        points = [(x0, y0), (x0, y1), (x1, y1), (x1, y0)]
        points = points[::-1] if back else points
        pen.moveTo(points[0])
        for p in points[1:]:
            pen.lineTo(p)
        pen.closePath()
    box = pen.glyph()
    empty = TTGlyphPen(None).glyph()
    fb.setupGlyf({".notdef": box, **dict.fromkeys(boxes, box), **dict.fromkeys(nones, empty)})
    fb.setupHorizontalMetrics(
        {".notdef": (600, 60), **dict.fromkeys(boxes, (600, 60)), **dict.fromkeys(nones, (0, 0))}
    )
    fb.setupHorizontalHeader(ascent=800, descent=-200)
    fb.setupNameTable({
        "copyright": "Made for Tandem.",
        "licenseDescription": "Dedicated to the public domain under CC0 1.0 Universal.",
        "licenseInfoURL": "https://creativecommons.org/publicdomain/zero/1.0/",
        "familyName": name,
        "styleName": "Regular",
        "uniqueFontIdentifier": name,
        "fullName": name,
        "psName": name.replace(" ", ""),
        "version": "Version 1.0",
    })
    fb.setupOS2(sTypoAscender=800, sTypoDescender=-200, usWinAscent=800, usWinDescent=200, fsType=0)
    fb.setupPost(keepGlyphNames=False)
    font = fb.font
    font["head"].created = font["head"].modified = 0
    font.recalcTimestamp = False
    if max(chars | zero) <= 0xFFFF:
        table = DefaultTable("cmap")
        # Version 0, one record: platform 3, encoding 1, at byte 12.
        table.data = bytes.fromhex("0000000100030001 0000000c") + shared_array_cmap(zero, chars | zero)
    else:
        table = newTable("cmap")
        table.tableVersion = 0
        sub = CmapSubtable.newSubtable(12)
        sub.platformID, sub.platEncID, sub.format, sub.reserved, sub.length, sub.language = 3, 10, 12, 0, 0, 0
        sub.cmap = {c: (nones if c in zero else boxes)[c % copies] for c in sorted(chars | zero)}
        table.tables = [sub]
    font["cmap"] = table
    return save(font)


def build():
    packages = {name: fetch(name) for name in SOURCES}
    files = {LICENCES[n]: p["LICENSE_FONT"] for n, p in packages.items()}
    files["CC0-TandemBox.txt"] = (BOX_LICENCE + CC0.read_text("utf-8").split(CC0_MARK)[1]).encode()
    for stem, path in SERIF:
        source = packages["noto-serif"][path]
        files[f"{stem}.ttf"] = cut(source, LATIN)
        files[f"{stem}-GreekCyrillic.ttf"] = cut(source, GREEK_CYRILLIC)
    serif = covered(files["NotoSerif-Regular.ttf"])
    mono = packages["noto-sans-mono"]["400Regular/NotoSansMono_400Regular.ttf"]
    files["NotoSansMono-Regular.ttf"] = cut(mono, LATIN)
    files["NotoSansMono-Regular-GreekCyrillic.ttf"] = cut(mono, GREEK_CYRILLIC)
    math = packages["noto-sans-math"]["400Regular/NotoSansMath_400Regular.ttf"]
    files["NotoSansMath-Regular.ttf"] = cut(math, (MATH & covered(math)) - serif)
    symbols = packages["noto-sans-symbols-2"]["400Regular/NotoSansSymbols2_400Regular.ttf"]
    math_cut = covered(files["NotoSansMath-Regular.ttf"])
    files["NotoSansSymbols2-Regular.ttf"] = cut(
        symbols, (SYMBOLS & covered(symbols)) - serif - math_cut
    )
    always = serif | math_cut | covered(files["NotoSansSymbols2-Regular.ttf"]) | ZERO_WIDTH
    emoji = packages["noto-emoji"]["400Regular/NotoEmoji_400Regular.ttf"]
    files["NotoEmoji-Regular.ttf"] = cut(emoji, covered(emoji) - ranges((0, 0x7E)))
    files["TandemBox-Regular.ttf"] = box_font("Tandem Box", BOX_BMP - ZERO_WIDTH, ZERO_WIDTH)
    files["TandemBox-Regular-Emoji.ttf"] = box_font("Tandem Box Emoji", BOX_ASTRAL, TAGS)
    pin = {
        "tool": "scripts/pmd-fonts/make-starter-fonts.py",
        "sources": [
            {
                "package": f"@expo-google-fonts/{n}",
                "version": v,
                "tarball": f"{REGISTRY}/{n}/-/{n}-{v}.tgz",
                "integrity": f"sha512-{d}",
            }
            for n, (v, d) in SOURCES.items()
        ],
        # What the faces in every copy draw, but for the boxes.
        "drawn": spans(always | TAGS),
        # What only a pack draws: text holding one of these needs that pack.
        "packs": {
            "greek-cyrillic": spans(covered(files["NotoSerif-Regular-GreekCyrillic.ttf"]) - always),
            "emoji": spans(covered(files["NotoEmoji-Regular.ttf"]) - always),
        },
        "files": {n: hashlib.sha256(files[n]).hexdigest() for n in sorted(files)},
    }
    files["pin.json"] = (compact(pin)).encode()
    return files


def compact(pin):
    """The pin as JSON, each list of pairs on one line."""
    lists = {k: json.dumps(v) for k, v in {"drawn": pin["drawn"], **pin["packs"]}.items()}
    packs = {k: f"@{k}@" for k in pin["packs"]}
    text = json.dumps({**pin, "drawn": "@drawn@", "packs": packs}, indent=2)
    for k, v in lists.items():
        text = text.replace(f'"@{k}@"', v)
    return text + "\n"


def main():
    files = build()
    if "--check" in sys.argv[1:]:
        on_disk = {p.name: p.read_bytes() for p in OUT.iterdir()}
        wrong = sorted(n for n in files.keys() | on_disk.keys() if files.get(n) != on_disk.get(n))
        if wrong:
            sys.exit(f"vendor/pmd-starter-fonts does not match a fresh build: {', '.join(wrong)}")
        print("vendor/pmd-starter-fonts matches a fresh build")
        return
    OUT.mkdir(parents=True, exist_ok=True)
    for p in OUT.iterdir():
        p.unlink()
    for name, data in files.items():
        (OUT / name).write_bytes(data)
        print(f"{len(data):>8} {name}")


main()
