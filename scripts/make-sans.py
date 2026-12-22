"""Make assets/fonts/ViewerSans-*.ttf from Liberation Sans 2.1.5. Needs fontTools.

Usage: python3 scripts/make-sans.py /usr/share/fonts/truetype/liberation

In the italic of Liberation Sans (and of Arimo, its source) U+1EC6 has a caron where the circumflex
belongs, so "ĐIỆN" is drawn wrong. The license wants another name for changed fonts; all four styles
get it, so that they stay one family.
"""
import sys
from pathlib import Path

from fontTools.ttLib import TTFont
from fontTools.ttLib.tables._g_l_y_f import WE_HAVE_INSTRUCTIONS

source = Path(sys.argv[1])
target = Path(__file__).parent.parent / "assets/fonts"

for style in ("Regular", "Bold", "Italic", "BoldItalic"):
    font = TTFont(source / f"LiberationSans-{style}.ttf", recalcTimestamp=False)
    glyphs, names = font["glyf"], font.getBestCmap()
    right = next(c for c in glyphs[names[ord("Ê")]].components if c.glyphName.startswith("circumflex"))
    broken = glyphs[names[ord("Ệ")]]
    for part in broken.components:
        if part.glyphName.startswith("caron"):
            part.glyphName, part.x, part.y = right.glyphName, right.x, right.y
            # Hints of the old outline do not fit the new one.
            if hasattr(broken, "program"):
                del broken.program
            for each in broken.components:
                each.flags &= ~WE_HAVE_INSTRUCTIONS
            print(f"{style}: fixed U+1EC6")
    for record in font["name"].names:
        # 0 is the copyright, 7 the trademark, 8 and up credit the makers.
        if record.nameID in (1, 3, 4, 6, 16, 18):
            text = record.toUnicode().replace("Liberation Sans", "Viewer Sans").replace("LiberationSans", "ViewerSans")
            assert "Liberation" not in text, text
            record.string = text
    font.save(target / f"ViewerSans-{style}.ttf")
