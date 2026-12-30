"""Pictures of a board."""

from __future__ import annotations

import io
import math
import re
import warnings

import skia
from PIL import Image, ImageDraw, ImageFont

from . import EditError
from .board import BOTTOM, TOP, UNITS, Board

_NEAR = {"top": ("#e0352b", "#f2e85c"), "bottom": ("#3b7cff", "#f2e85c")}
_FAR = {"top": "#3b7cff", "bottom": "#e0352b"}
_INNER = ("#c8a000", "#00a08a", "#a060d0", "#70b040", "#d07030", "#5090a0")
_OTHER = "#9a9a9a"
_OVERLAY = {"top": 33, "bottom": 34}
_GROUP = re.compile(r'<g data-key="([^"]+)"[^>]*>.*?</g>\n?', re.DOTALL)


def default_layers(board: Board, side: str) -> list[int]:
    """The copper of the other side, dimmed, under the copper and the overlay of this one."""
    near, far = (TOP, BOTTOM) if side == "top" else (BOTTOM, TOP)
    return [far, near, _OVERLAY[side]]


def _drawing(board: Board, layers: list[int], side: str):
    """The layers as one drawing, the first one at the back."""
    key = (tuple(layers), side)
    cache = board.__dict__.setdefault("_drawings", {})
    if key in cache:
        return cache[key]
    near = TOP if side == "top" else BOTTOM
    inner = iter(_INNER)
    colours, dim = {}, set()
    for layer in layers:
        name = board.layer_name(layer)
        if layer == near:
            colours[name] = _NEAR[side][0]
        elif layer in (TOP, BOTTOM):
            colours[name] = _FAR[side]
            dim.add(name)
        elif TOP < layer < BOTTOM:
            colours[name] = next(inner, _OTHER)
        elif layer in (33, 34):
            colours[name] = _NEAR[side][1]
            if layer != _OVERLAY[side]:
                dim.add(name)
        else:
            colours[name] = _OTHER
    doc = board.doc
    # The library cannot draw a dimension on a layer it does not know.
    dimensions, doc.dimensions = doc.dimensions, []
    doc.mark_modified()
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            made = doc.to_svg(layers=list(colours), layer_colours=colours)
    finally:
        doc.dimensions = dimensions
        doc.mark_modified()
    text = made.get("board.svg").data.decode("utf-8")
    groups = {match[1]: match[0] for match in _GROUP.finditer(text)}
    start = text.index("<g ")
    ordered = "".join(
        groups[name].replace("<g ", '<g opacity="0.45" ' if name in dim and len(layers) > 1 else '<g opacity="0.92" ', 1)
        for name in colours
        if name in groups
    )
    holes = text[text.index('<g data-layer="Holes"') :] if '<g data-layer="Holes"' in text else "</svg>"
    svg = text[:start] + ordered + holes.replace('fill="white"', 'fill="#101418"')
    drawing = skia.SVGDOM.MakeFromStream(skia.MemoryStream(svg.encode("utf-8")))
    if drawing is None:
        raise EditError("The board could not be drawn.")
    box = [float(value) for value in re.search(r'viewBox="([^"]+)"', text)[1].split()]
    cache.clear()
    cache[key] = (drawing, box)
    return cache[key]


def _step(span: float, pixels: int) -> float:
    """A round distance between the lines of the grid, so that they are about 110 pixels apart."""
    rough = span * 110 / pixels
    power = 10 ** math.floor(math.log10(rough))
    return next(power * factor for factor in (1, 2, 5, 10) if power * factor >= rough)


def picture(board: Board, box: tuple[float, float, float, float], layers: list[int], side: str, width: int = 1600) -> Image.Image:
    """The box x1, y1, x2, y2 of the board, in mm from its lower left corner, with a grid that names the places."""
    x1, y1, x2, y2 = box
    drawing, view = _drawing(board, layers, side)
    scale = width / (x2 - x1)
    height = max(1, round((y2 - y1) * scale))
    surface = skia.Surface(width, height)
    canvas = surface.getCanvas()
    canvas.clear(skia.Color(16, 20, 24))
    size = drawing.containerSize()
    # The drawing is in mm with y downwards; its container is that of the whole board.
    left, top = board.corner[0] / UNITS + x1, -(board.corner[1] / UNITS + y2)
    per_mm = size.width() / view[2]
    canvas.scale(scale / per_mm, scale / per_mm)
    canvas.translate(-(left - view[0]) * per_mm, -(top - view[1]) * per_mm)
    drawing.render(canvas)
    data = surface.makeImageSnapshot().encodeToData()
    image = Image.open(io.BytesIO(bytes(data))).convert("RGB")

    lines = Image.new("RGBA", image.size, (0, 0, 0, 0))
    draw = ImageDraw.Draw(lines)
    font = ImageFont.load_default(size=15)
    step = _step(x2 - x1, width)
    for value in (round(n * step, 6) for n in range(math.ceil(x1 / step), math.floor(x2 / step) + 1)):
        x = round((value - x1) * scale)
        draw.line([(x, 0), (x, height)], fill=(255, 255, 255, 46))
        draw.text((x + 3, height - 19), f"{value:g}", fill=(255, 255, 255, 235), font=font, stroke_width=2, stroke_fill=(0, 0, 0, 235))
    for value in (round(n * step, 6) for n in range(math.ceil(y1 / step), math.floor(y2 / step) + 1)):
        y = round((y2 - value) * scale)
        draw.line([(0, y), (width, y)], fill=(255, 255, 255, 46))
        draw.text((3, y - 19), f"{value:g}", fill=(255, 255, 255, 235), font=font, stroke_width=2, stroke_fill=(0, 0, 0, 235))
    return Image.alpha_composite(image.convert("RGBA"), lines).convert("RGB")
