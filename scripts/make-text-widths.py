"""Make src/core/checks/font-widths.ts from the bundled fonts. Needs fontTools.

Usage: python3 scripts/make-text-widths.py

The checks need the width of a text, but run where no font can be measured (a worker, plain Node.js).
The bundled fonts are as wide as Arial and Times New Roman, letter by letter.
"""
from pathlib import Path

from fontTools.ttLib import TTFont

root = Path(__file__).parent.parent
chars = "".join(map(chr, range(32, 127))) + "°±²³µ×÷Ω–—…‘’“”•€"
styles = {
    "sans": "ViewerSans-Regular",
    "sansBold": "ViewerSans-Bold",
    "serif": "LiberationSerif-Regular",
    "serifBold": "LiberationSerif-Bold",
    "serifItalic": "LiberationSerif-Italic",
    "serifBoldItalic": "LiberationSerif-BoldItalic",
}
lines = [
    "/** Made by scripts/make-text-widths.py. Widths in thousandths of the font size, in the order of CHARS. */",
    "export const CHARS =",
    "  " + "'" + chars.replace("\\", "\\\\").replace("'", "\\'") + "'",
    "",
    "export const WIDTHS = {",
]
for style, name in styles.items():
    font = TTFont(root / f"assets/fonts/{name}.ttf")
    names, metrics, em = font.getBestCmap(), font["hmtx"], font["head"].unitsPerEm
    widths = " ".join(str(round(metrics[names[ord(c)]][0] * 1000 / em)) for c in chars)
    lines.append(f"  {style}:\n    '{widths}',")
lines.append("}")
(root / "src/core/checks/font-widths.ts").write_text("\n".join(lines) + "\n", encoding="utf-8")
