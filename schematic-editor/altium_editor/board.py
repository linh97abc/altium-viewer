"""A board (.PcbDoc): finding things on it, and what the design rules say about it."""

from __future__ import annotations

import re
import warnings
from collections import Counter
from dataclasses import dataclass
from pathlib import Path

from altium_monkey.altium_pcbdoc import AltiumPcbDoc
from altium_monkey.drc import DrcOptions, run_drc

from . import EditError

UNITS = 10000 / 0.0254  # of the file, for each mm
TOP, BOTTOM, MULTI_LAYER = 1, 32, 74
NO_POLYGON = 65535
Point = tuple[float, float]

_RULES = ("ShortCircuit", "Clearance", "UnRoutedNet")


def point(text: str) -> Point | None:
    match = re.fullmatch(r"\s*\(?\s*(-?\d+(?:\.\d+)?)\s*[,; ]\s*(-?\d+(?:\.\d+)?)\s*\)?\s*", text)
    return (float(match[1]), float(match[2])) if match else None


def number(value: float) -> float:
    """A length in mm, without the noise of the conversion from mil."""
    return round(value, 3) + 0.0


@dataclass(frozen=True)
class Problem:
    kind: str  # short, clearance or unrouted
    text: str


class Board:
    """A loaded board. Places are in mm from the lower left corner of its outline, y upwards, seen from the top."""

    def __init__(self, path: Path):
        self.path = path
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            self.doc = AltiumPcbDoc.from_file(path)
        try:
            left, bottom, right, top = self.doc.board.outline.bounding_box
        except Exception:  # A board without an outline.
            xs = [pad.x / 10000 for pad in self.doc.pads] or [0.0]
            ys = [pad.y / 10000 for pad in self.doc.pads] or [0.0]
            left, bottom, right, top = min(xs), min(ys), max(xs), max(ys)
        self.corner = (left * 10000, bottom * 10000)
        self.size = (number((right - left) * 0.0254), number((top - bottom) * 0.0254))

    # --- places ----------------------------------------------------------------

    def mm(self, x: float, y: float) -> Point:
        return number((x - self.corner[0]) / UNITS), number((y - self.corner[1]) / UNITS)

    def at(self, x: float, y: float) -> str:
        return "{:g},{:g}".format(*self.mm(x, y))

    def units(self, place: Point) -> tuple[int, int]:
        return round(self.corner[0] + place[0] * UNITS), round(self.corner[1] + place[1] * UNITS)

    def mils(self, place: Point) -> Point:
        x, y = self.units(place)
        return x / 10000, y / 10000

    def point(self, text: str) -> Point:
        if (found := point(text)) is None:
            raise EditError(f'"{text}" is no point. Write it in mm as "12.5,8".')
        return found

    def place(self, text: str) -> tuple[tuple[int, int], object | None]:
        """A place given as a point "12.5,8" or as a pad "R1.2": in units of the file, with the pad if it is one."""
        if (found := point(text)) is not None:
            return self.units(found), None
        pad = self.pad(text)
        return (pad.x, pad.y), pad

    # --- layers ----------------------------------------------------------------

    def layer_name(self, layer: int) -> str:
        return str(self.doc.board.layer_name(layer))

    def copper_layers(self) -> list[int]:
        used = {item.layer for kind in (self.doc.tracks, self.doc.pads, self.doc.arcs, self.doc.fills) for item in kind}
        return sorted({TOP, BOTTOM} | {layer for layer in used if TOP <= layer <= BOTTOM})

    def layers(self) -> list[int]:
        kinds = (self.doc.tracks, self.doc.pads, self.doc.arcs, self.doc.fills, self.doc.texts, self.doc.regions)
        return sorted({TOP, BOTTOM} | {item.layer for kind in kinds for item in kind})

    def layer(self, name: str) -> int:
        key = re.sub(r"[\s_-]", "", name).casefold()
        key = {"top": "toplayer", "bottom": "bottomlayer"}.get(key, key)
        for layer in self.layers():
            names = (self.layer_name(layer), str(self.doc.board.display_name_for_legacy_layer(layer)))
            if key in {re.sub(r"[\s_-]", "", text).casefold() for text in (*names, names[0] + "layer")}:
                return layer
        known = ", ".join(self.layer_name(layer) for layer in self.layers())
        raise EditError(f'No layer "{name}". Layers: {known}')

    # --- nets ------------------------------------------------------------------

    def net_name(self, index: int | None) -> str | None:
        return self.doc.nets[index].name if index is not None and 0 <= index < len(self.doc.nets) else None

    def net(self, name: str) -> int:
        key = name.strip().casefold()
        for index, net in enumerate(self.doc.nets):
            if net.name.strip().casefold() == key:
                return index
        similar = sorted(net.name for net in self.doc.nets if key and key in net.name.casefold())[:30]
        raise EditError(f'No net "{name}" on the board. Similar: {", ".join(similar) or "none"}')

    # --- footprints ------------------------------------------------------------

    def component(self, ref: str) -> int:
        key = ref.strip().casefold()
        found = [index for index, part in enumerate(self.doc.components) if part.designator.casefold() == key]
        if len(found) == 1:
            return found[0]
        if found:
            raise EditError(f"The board has {len(found)} footprints named {ref}.")
        prefix = re.sub(r"\d.*$", "", key)
        names = sorted(part.designator for part in self.doc.components if prefix and part.designator.casefold().startswith(prefix))
        raise EditError(f'No footprint "{ref}" on the board. Similar: {", ".join(names[:30]) or "none"}')

    def parts_of(self, index: int) -> dict[str, list]:
        """Everything that belongs to a footprint, by kind."""
        return self.doc.get_component_primitives(index)

    def pads_of(self, index: int) -> list:
        return [pad for pad in self.doc.pads if pad.component_index == index]

    def pad(self, text: str):
        ref, dot, name = text.strip().rpartition(".")
        if not dot:
            raise EditError(f'"{text}" is no place. Write a pad as "R1.2", or a point in mm as "12.5,8".')
        index = self.component(ref)
        pads = self.pads_of(index)
        found = [pad for pad in pads if pad.designator.casefold() == name.casefold()]
        if not found:
            known = ", ".join(dict.fromkeys(pad.designator for pad in pads))
            raise EditError(f'{self.doc.components[index].designator} has no pad "{name}". Pads: {known}')
        # The one with copper, where a pad has others beside it for paste or mask.
        return min(found, key=lambda pad: (not is_copper(pad), pad.net_index is None))

    def side(self, index: int) -> str:
        return "bottom" if str(self.doc.components[index].layer).upper() == "BOTTOM" else "top"

    def describe(self, index: int) -> dict:
        part = self.doc.components[index]
        details = {
            "designator": part.designator,
            "footprint": part.footprint,
            "side": self.side(index),
            "at": "{:g},{:g}".format(*self.mm(part.get_x_mils() * 10000, part.get_y_mils() * 10000)),
            "rotation": number(float(part.rotation or 0) % 360),
        }
        if part.locked:
            details["locked"] = True
        return details

    def common(self, values, default):
        counts = Counter(values)
        return counts.most_common(1)[0][0] if counts else default


def is_copper(pad) -> bool:
    return pad.layer == MULTI_LAYER or TOP <= pad.layer <= BOTTOM


# --- design rules --------------------------------------------------------------


def _name(board: Board, ref) -> str:
    if ref is None:
        return "something"
    if ref.component and ref.pin:
        return f"{ref.component}.{ref.pin}" + ("" if ref.net else " (no net)")
    kind = re.sub(r"(?<=[a-z])(?=[A-Z])", " ", ref.kind).lower()
    return f"a {kind} of {ref.net}" if ref.net else f"a {kind} without a net"


def _where(board: Board, violation) -> str:
    if not violation.location_nm:
        return ""
    x, y = (value / 25400 * 10000 for value in violation.location_nm)
    layer = f" on {violation.layer}" if violation.layer else ""
    return f"{layer} at {board.at(x, y)}"


def problems(board: Board) -> list[Problem]:
    """Short circuits, too little clearance and connections that are not routed, as the rules of the board see them."""
    doc = board.doc
    # A dimension on a layer the library does not know makes the check fail, and dimensions are not copper.
    dimensions, doc.dimensions = doc.dimensions, []
    doc.mark_modified()
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            report = run_drc(doc, DrcOptions(enabled_rule_kinds=_RULES))
    finally:
        doc.dimensions = dimensions
        doc.mark_modified()
    found = []
    for violation in report.violations:
        if violation.waived:
            continue
        first, second = _name(board, violation.primary), _name(board, violation.secondary)
        if violation.rule_kind == "ShortCircuit":
            found.append(Problem("short", f"{first} touches {second}{_where(board, violation)}"))
        elif violation.rule_kind == "Clearance":
            gap = "{:.3f} mm where {:.3f} mm is required".format(violation.measured_nm / 1e6, violation.required_nm / 1e6)
            found.append(Problem("clearance", f"{gap} between {first} and {second}{_where(board, violation)}"))
        else:
            net = violation.primary.net or (violation.secondary.net if violation.secondary else None) or "?"
            ends = " and ".join(
                _name(board, ref) if ref.component else f"{_name(board, ref)} at {board.at(*(v / 2.54 for v in spot))}"
                for ref, spot in ((violation.primary, violation.witness_a_nm), (violation.secondary, violation.witness_b_nm))
                if ref is not None and spot is not None
            )
            found.append(Problem("unrouted", f"{net}: {ends} are not connected ({violation.measured_nm / 1e6:.2f} mm apart)"))
    return list(dict.fromkeys(found))


def compare(before: list[Problem], after: list[Problem]) -> dict:
    """What an edit did to the problems of a board."""
    old, new = Counter(before), Counter(after)
    come, gone = list((new - old).elements()), list((old - new).elements())
    result: dict = {}
    for kind, title in (("short", "short_circuits"), ("clearance", "clearance"), ("unrouted", "unrouted")):
        fresh = [problem.text for problem in come if problem.kind == kind]
        solved = sum(problem.kind == kind for problem in gone)
        left = sum(problem.kind == kind for problem in after)
        if fresh or solved:
            entry: dict = {"now": left}
            if fresh:
                entry["new"] = [*fresh[:20], f"and {len(fresh) - 20} more"] if len(fresh) > 20 else fresh
            if solved:
                entry["solved"] = solved
            result[title] = entry
    return result
