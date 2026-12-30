"""The MCP server (stdio)."""

from __future__ import annotations

import io
import json
import logging
import os
import sys
import threading
from collections import Counter
from collections.abc import Callable
from typing import Annotated, Literal

from mcp.server import MCPServer
from mcp.server.mcpserver import Image
from mcp.server.mcpserver.exceptions import ToolError
from mcp.types import ToolAnnotations
from pydantic import Field

from . import EditError, board_edits, connect, edits
from .board import UNITS, Board, compare, is_copper, number, point, problems
from .board_view import default_layers
from .board_view import picture as board_picture
from .copy import WorkingCopy
from .nets import Nets, diff
from .parts import OUTWARD, designator, find, find_pin, parameters, pins_of
from .space import picture, sheet_size

server = MCPServer(
    "altium-schematic-editor",
    version="0.2.0",
    log_level="WARNING",
    instructions=(
        "Edits an Altium project (.PrjPcb with .SchDoc sheets and a .PcbDoc board) without Altium. All edits go to a copy of the "
        "project: call start_edit first. "
        "Schematic: to pull a pin up or down use pull_pin, which finds the resistor, the room and the wire by itself. "
        "For anything else combine add_part, add_wire and add_net_name. Every edit is checked against the netlist: read net_changes "
        "in the result, and undo if it is not what the user meant. An edit that would connect the wrong pins is refused and leaves "
        "the copy as it was. After drawing something, look at it with view: the netlist cannot tell that texts overlap. "
        "Coordinates are in units of 10 mil, y points up, and parts and wires lie on multiples of 10. "
        "Board: a schematic edit does not change the board; update_board brings new parts and changed nets to it. "
        "move_footprint moves, turns and flips a footprint, add_track and add_via route by hand (there is no autorouter), "
        "and the text tools change the silkscreen. Board places are in mm from the lower left corner of the board outline, "
        "y points up, seen from the top. Every board edit is checked against the design rules of the board: read board_check "
        "in the result. An edit that would short two nets is refused. Look at the result with view_board. "
        "Polygon pours are not poured again and nothing is routed by itself. "
        "At the end give the user the path of the copy and tell them to open it in Altium Designer to "
        "review it. When they are satisfied, write_to_original puts the changed sheets and boards into the original project, so that "
        "they do not have to do anything again. Never do that on your own initiative, and never copy the files yourself."
    ),
)

_default_project = sys.argv[1] if len(sys.argv) > 1 else os.environ.get("ALTIUM_PROJECT")
_copy: WorkingCopy | None = None
# The board the board tools work on, for a project that has several.
_board_name: str | None = None
# Tools may be called at the same time, but the copy can only take one edit after the other.
_lock = threading.Lock()

READS = ToolAnnotations(read_only_hint=True, open_world_hint=False)
REPLACES = ToolAnnotations(read_only_hint=False, destructive_hint=True, open_world_hint=False)
WRITES = ToolAnnotations(read_only_hint=False, destructive_hint=False, open_world_hint=False)

PinRef = Annotated[str, Field(description="Designator of the part, such as U6")]
Place = Annotated[str, Field(description='A pin such as "U6.27" or "U6.PB13", or a point such as "1080,650"')]
Sheet = Annotated[str, Field(description="Name of the sheet, such as MCU")]
OptionalSheet = Annotated[str | None, Field(description="Name of the sheet; only needed when no pin says which one it is")]


def _run(work: Callable[[], object]):
    """Report failures to the model as text it can act on."""
    with _lock:
        try:
            result = work()
        except EditError as error:
            raise ToolError(str(error)) from error
        except Exception as error:
            logging.exception("tool failed")
            raise ToolError(f"{type(error).__name__}: {error}") from error
    return result if isinstance(result, (Image, list)) else json.dumps(result, indent=1, ensure_ascii=False)


def _need_copy() -> WorkingCopy:
    if _copy is None:
        raise EditError("Call start_edit first: edits go to a copy of the project.")
    return _copy


def _pending(copy: WorkingCopy) -> list[str]:
    return [step["summary"] for step in copy.steps if not step.get("written")]


def _edit(make: Callable[[WorkingCopy, edits.Docs], edits.Change]):
    def work():
        copy = _need_copy()
        return copy.apply(lambda docs: make(copy, docs))

    return _run(work)


@server.tool(annotations=WRITES, structured_output=False)
def start_edit(
    project: Annotated[str | None, Field(description="The .PrjPcb, or the folder that holds it. Defaults to the configured project")] = None,
    output_dir: Annotated[str | None, Field(description="Folder for the copy. Defaults to the project folder with -edit added")] = None,
) -> str:
    """Copy a project to edit it, or continue with the copy made earlier. The original is only read."""

    def work():
        global _copy, _board_name
        wanted = project or _default_project
        if not wanted:
            raise EditError("Give the path of the .PrjPcb file.")
        copy, notes = WorkingCopy.start(wanted, output_dir)
        nets = copy.nets()
        _copy, _board_name = copy, None
        result = {
            "original": str(copy.source),
            "copy": str(copy.project),
            "sheets": {
                name: {"size": "{},{}".format(*sheet_size(doc)), "parts": len(doc.components)} for name, doc in copy.docs().items()
            },
            "nets": len(nets.nets),
            "boards": [file.relative_to(copy.folder).as_posix() for file in copy._listed(".pcbdoc")],
            "edits": _pending(copy),
        }
        return {**result, "notes": notes} if notes else result

    return _run(work)


@server.tool(annotations=READS, structured_output=False)
def find_parts(
    text: Annotated[str, Field(description="Part of a designator, value, footprint or part number, such as 10k. Empty lists all")] = "",
    sheet: Annotated[str | None, Field(description="Only this sheet")] = None,
    limit: Annotated[int, Field(ge=1, le=500)] = 100,
) -> str:
    """List parts with value, part number and position, for example to find one to copy."""

    def work():
        copy = _need_copy()
        only = copy.sheet(sheet) if sheet else None
        rows = [
            edits.describe_part(name, part)
            for name, doc in copy.docs().items()
            if only in (None, name)
            for part in doc.components
        ]
        key = text.casefold()
        rows = [row for row in rows if any(key in str(value).casefold() for value in row.values())]
        return {"total": len(rows), "parts": rows[:limit]}

    return _run(work)


@server.tool(annotations=READS, structured_output=False)
def get_part(
    designator_: Annotated[str, Field(alias="designator", description="Such as U6")],
    pin: Annotated[str | None, Field(description="Only this pin, by number or name")] = None,
) -> str:
    """The parameters of a part, and for each pin its position, its net and what else is on that net."""

    def work():
        copy = _need_copy()
        docs, nets = copy.docs(), copy.nets()
        records = [find_pin(docs, designator_, pin)] if pin else [(s, p, None) for s, p in find(docs, designator_)]
        result = []
        for sheet, part, only in records:
            pins = {}
            for one in [only] if only else pins_of(part):
                ref = f"{designator(part)}.{one.designator}"
                net = nets.of(ref)
                others = sorted(net[1] - {ref}) if net else []
                spot = one.get_hot_spot()
                pins[ref] = {
                    "name": one.name,
                    "at": f"{spot.x},{spot.y}",
                    "points": {(1, 0): "right", (0, 1): "up", (-1, 0): "left", (0, -1): "down"}[OUTWARD[int(one.orientation)]],
                    "net": net[0] if net else None,
                    "connects_to": [*others[:15], f"and {len(others) - 15} more"] if len(others) > 15 else others or "nothing",
                }
            values = {name: record.text for name, record in parameters(part).items() if record.text}
            result.append({**edits.describe_part(sheet, part), **({} if pin else {"parameters": values}), "pins": pins})
        return result[0] if len(result) == 1 else {"gates": result}

    return _run(work)


@server.tool(annotations=WRITES, structured_output=False)
def pull_pin(
    designator_: Annotated[str, Field(alias="designator", description="The part whose pin is pulled, such as U6")],
    pin: Annotated[str, Field(description="Number or name of the pin, such as PB13")],
    net: Annotated[str, Field(description="Power net to pull to, such as 3V3 or GND. A ground gives a pull-down")],
    value: Annotated[str | None, Field(description="Resistor value, such as 10k. A resistor with this value is copied from the project")] = None,
    like: Annotated[str | None, Field(description="Copy this resistor instead of choosing one by value")] = None,
) -> str:
    """Pull a pin up or down through a new resistor: places it near the pin, draws the wire and the power port."""
    return _edit(lambda copy, docs: edits.pull_pin(docs, copy.file_of, designator_, pin, net, value, like))


@server.tool(annotations=WRITES, structured_output=False)
def add_part(
    like: Annotated[str, Field(description="Designator of the part to copy, with its symbol, footprint and part number")],
    sheet: Sheet,
    at: Annotated[str, Field(description='Where its origin goes, such as "1340,600"')],
    rotation: Annotated[int | None, Field(description="0, 90, 180 or 270. Defaults to that of the copied part")] = None,
    mirrored: Annotated[bool | None, Field(description="Defaults to that of the copied part")] = None,
) -> str:
    """Place a copy of a part that is already in the project. Returns where its pins are; nothing is connected yet."""
    return _edit(lambda copy, docs: edits.add_part(docs, copy.file_of, like, copy.sheet(sheet), at, rotation, mirrored))


@server.tool(annotations=WRITES, structured_output=False)
def add_wire(
    start: Place,
    end: Place,
    sheet: OptionalSheet = None,
    via: Annotated[
        list[str] | None,
        Field(description="Corners between start and end. Leave out to have a free way found; an empty list draws a straight line"),
    ] = None,
) -> str:
    """Connect two places on one sheet with a wire. Adds the junction where it meets another wire."""
    return _edit(lambda copy, docs: edits.add_wire(docs, start, end, copy.sheet(sheet) if sheet else None, via))


@server.tool(annotations=WRITES, structured_output=False)
def add_net_name(
    name: Annotated[str, Field(description="Such as 3V3 or SPI_CLK")],
    at: Place,
    sheet: OptionalSheet = None,
    kind: Annotated[Literal["power", "label"] | None, Field(description="Defaults to power when the project has such a power port")] = None,
) -> str:
    """Name the net at a pin or wire, with a power port or a net label. Two places with one name are connected."""
    return _edit(lambda copy, docs: edits.add_net_name(docs, name, at, copy.sheet(sheet) if sheet else None, kind))


@server.tool(annotations=WRITES, structured_output=False)
def set_parameter(
    designator_: Annotated[str, Field(alias="designator", description="Such as R78")],
    name: Annotated[str, Field(description="Such as Value")],
    value: str,
) -> str:
    """Change a parameter that a part has. Changing the value does not change the part number."""
    return _edit(lambda copy, docs: edits.set_parameter(docs, designator_, name, value))


@server.tool(annotations=WRITES, structured_output=False)
def remove_part(designator_: Annotated[str, Field(alias="designator", description="Such as R78")]) -> str:
    """Remove a part. Its wires stay."""
    return _edit(lambda copy, docs: edits.remove_part(docs, designator_))


@server.tool(annotations=WRITES, structured_output=False)
def remove_drawing(
    sheet: Sheet,
    at: Annotated[str, Field(description='A point on the wire, or the exact position of the name, such as "1230,650"')],
    kind: Literal["wire", "net_name"],
) -> str:
    """Remove a wire (all of it, with its corners), or a net label or power port."""
    return _edit(lambda copy, docs: edits.remove_drawing(docs, copy.sheet(sheet), at, kind))


@server.tool(annotations=WRITES, structured_output=False)
def undo() -> str:
    """Take back the last edit of the copy. Can be repeated. The original only changes with write_to_original."""

    def work():
        copy = _need_copy()
        return {"undone": copy.undo(), "edits_left": [step["summary"] for step in copy.steps]}

    return _run(work)


@server.tool(annotations=READS, structured_output=False)
def view(
    sheet: Annotated[str | None, Field(description="Name of the sheet; not needed with around")] = None,
    around: Annotated[str | None, Field(description='A part such as "R78" or a pin such as "U6.PB13" to look at closely')] = None,
    region: Annotated[list[int] | None, Field(min_length=4, max_length=4, description="x1, y1, x2, y2 to look at")] = None,
) -> Image:
    """A PNG image of a sheet of the copy, or of a part of it."""

    def work():
        copy = _need_copy()
        docs = copy.docs()
        name, box = copy.sheet(sheet) if sheet else None, region
        if around:
            ref, _, pin = around.partition(".")
            if pin:
                name, _, found = find_pin(docs, ref, pin)
                spots = [found.get_hot_spot()]
            else:
                name, part = find(docs, ref)[0]
                spots = [part.location, *(one.get_hot_spot() for one in pins_of(part))]
            xs, ys = [p.x for p in spots], [p.y for p in spots]
            box = [min(xs) - 200, min(ys) - 150, max(xs) + 200, max(ys) + 150]
        if not name:
            raise EditError("Give a sheet, or a part or pin in around.")
        width, height = sheet_size(docs[name])
        x1, y1, x2, y2 = box or [0, 0, width, height]
        x1, x2 = sorted((max(0, min(x1, width)), max(0, min(x2, width))))
        y1, y2 = sorted((max(0, min(y1, height)), max(0, min(y2, height))))
        if x2 - x1 < 10 or y2 - y1 < 10:
            raise EditError(f"The region is empty or outside the sheet, which measures {width} by {height}.")
        scale = min(1600 / max(x2 - x1, y2 - y1), 4)
        data = io.BytesIO()
        picture(docs[name], scale, copy.parameters(), (x1, y1, x2, y2)).save(data, "PNG")
        return Image(data=data.getvalue(), format="png")

    return _run(work)


@server.tool(annotations=READS, structured_output=False)
def changes() -> str:
    """Everything that differs between the copy and the original: edits, parts, nets and what the rules say of the boards."""

    def work():
        copy = _need_copy()
        original = WorkingCopy.__new__(WorkingCopy)
        original.folder, original.project, original._docs = copy.source.parent, copy.source, {}

        def parts(docs) -> dict[str, dict]:
            return {
                designator(part): {"sheet": sheet, **{name: record.text for name, record in parameters(part).items()}}
                for sheet, doc in docs.items()
                for part in doc.components
            }

        before, after = parts(original.docs()), parts(copy.docs())
        changed = {
            ref: {key: [before[ref].get(key), value] for key, value in after[ref].items() if before[ref].get(key) != value}
            for ref in before.keys() & after.keys()
            if before[ref] != after[ref]
        }
        result = {
            "original": str(copy.source),
            "copy": str(copy.project),
            "edits": _pending(copy),
            "parts_added": sorted(after.keys() - before.keys()),
            "parts_removed": sorted(before.keys() - after.keys()),
            "parameters_changed": changed,
            "net_changes": diff(Nets.read(copy.source), copy.nets()) or "none",
        }
        boards = [name for name in copy._changed_files()[0] if name.lower().endswith(".pcbdoc")]
        if boards:
            result["board_changes"] = {
                name: compare(problems(Board(copy.source.parent / name)), copy.problems(copy.folder / name)) or "no new problems"
                for name in boards
            }
        if stale := copy.changed_sources():
            result["warning"] = f"The original has changed since it was copied, so this list mixes both: {', '.join(stale)}"
        return result

    return _run(work)


@server.tool(annotations=REPLACES, structured_output=False)
def write_to_original(
    code: Annotated[str | None, Field(description="The code from the first call. Only give it after the user has agreed")] = None,
) -> str:
    """Put the changed sheets and boards of the copy into the original project.

    Call it without a code first: it writes nothing, and returns what would be written and a code. Show that to the user and ask.
    Only when they agree, call it again with the code. The former files are kept in a backup folder next to the project.
    """

    def work():
        copy = _need_copy()
        if code is None:
            plan = copy.plan_write_back()
            return {
                "written": "nothing yet",
                "original": str(copy.source),
                "would_replace": plan["files"],
                "edits": _pending(copy),
                "net_changes": diff(Nets.read(copy.source), copy.nets()) or "none",
                **({"changed_in_the_copy_but_not_written": plan["not_written"]} if "not_written" in plan else {}),
                "code": plan["code"],
                "next": "Show this to the user. Ask whether they have reviewed the copy in Altium and want the original replaced.",
            }
        sheets, backup = copy.write_back(code)
        return {
            "written": sheets,
            "original": str(copy.source),
            "backup": str(backup),
            "next": "If the project is open in Altium, it must be closed without saving and opened again, or saving there brings "
            "back the old files. A board that was not written is updated in Altium with Design > Update PCB Document.",
        }

    return _run(work)


# --- the board -------------------------------------------------------------------

BoardPlace = Annotated[str, Field(description='A pad such as "R1.2", or a point in mm such as "12.5,8"')]
BoardPoint = Annotated[str, Field(description='A point in mm from the lower left corner of the board, such as "12.5,8"')]
CopperLayer = Annotated[str | None, Field(description="Copper layer, such as TOP, BOTTOM or MID1")]


def _edit_board(make: Callable[[WorkingCopy, Board], board_edits.BoardChange]):
    def work():
        copy = _need_copy()
        return copy.apply_board(lambda board: make(copy, board), _board_name)

    return _run(work)


def _read_board(read: Callable[[WorkingCopy, Board], object]):
    def work():
        copy = _need_copy()
        return read(copy, copy.board(_board_name))

    return _run(work)


def _counts(found) -> dict:
    return {kind: sum(problem.kind == kind for problem in found) for kind in ("short", "clearance", "unrouted")}


@server.tool(annotations=READS, structured_output=False)
def board_info(
    board: Annotated[str | None, Field(description="Which .PcbDoc, when the project has several. The other board tools then work on it")] = None,
) -> str:
    """The board of the copy: size, layers, the usual track widths and via sizes, and how many problems the rules find."""

    def work():
        global _board_name
        copy = _need_copy()
        file = copy.board_file(board or _board_name)
        _board_name = file.relative_to(copy.folder).as_posix()
        loaded = copy.board(_board_name)
        doc = loaded.doc
        routed = [track for track in doc.tracks if track.component_index is None and track.polygon_index == 65535]
        widths = Counter(number(track.width / UNITS) for track in routed).most_common(6)
        vias = Counter((number(via.diameter / UNITS), number(via.hole_size / UNITS)) for via in doc.vias).most_common(4)
        copper = loaded.copper_layers()
        result = {
            "board": _board_name,
            "size": "{:g} x {:g} mm".format(*loaded.size),
            "copper_layers": [loaded.layer_name(layer) for layer in copper],
            "other_layers": [loaded.layer_name(layer) for layer in loaded.layers() if layer not in copper],
            "footprints": dict(Counter(loaded.side(index) for index in range(len(doc.components)))),
            "nets": len(doc.nets),
            "tracks": len(routed),
            "track_widths": {f"{width:g} mm": count for width, count in widths},
            "vias": {f"{size:g} mm with a {hole:g} mm hole": count for (size, hole), count in vias},
            "polygon_pours": len(doc.polygons),
        }
        try:
            result["problems"] = _counts(copy.problems(file))
        except Exception as error:
            result["problems"] = f"The board could not be checked ({type(error).__name__}: {error})."
        return result

    return _run(work)


@server.tool(annotations=READS, structured_output=False)
def find_footprints(
    text: Annotated[str, Field(description="Part of a designator or footprint name, such as R1 or 0603. Empty lists all")] = "",
    side: Literal["top", "bottom"] | None = None,
    limit: Annotated[int, Field(ge=1, le=1000)] = 200,
) -> str:
    """List the footprints on the board with their place, side and rotation."""

    def read(copy: WorkingCopy, board: Board):
        rows = [board.describe(index) for index in range(len(board.doc.components))]
        key = text.casefold()
        rows = [row for row in rows if side in (None, row["side"]) and (key in row["designator"].casefold() or key in row["footprint"].casefold())]
        return {"total": len(rows), "footprints": rows[:limit]}

    return _read_board(read)


@server.tool(annotations=READS, structured_output=False)
def get_footprint(designator_: Annotated[str, Field(alias="designator", description="Such as U6")]) -> str:
    """A footprint on the board: its place, and for each pad where it is, its size, its layer and its net."""

    def read(copy: WorkingCopy, board: Board):
        index = board.component(designator_)
        pads = {}
        for pad in board.pads_of(index):
            if not is_copper(pad):
                continue
            entry = {
                "at": board.at(pad.x, pad.y),
                "net": board.net_name(pad.net_index),
                "layer": board.layer_name(pad.layer),
                "size": "{:g} x {:g}".format(number(pad.width / UNITS), number(pad.height / UNITS)),
            }
            if pad.hole_size:
                entry["hole"] = number(pad.hole_size / UNITS)
            pads.setdefault(pad.designator, entry)
        texts = [board_edits.describe_text(board, t) for t in board.doc.texts if t.component_index == index]
        return {**board.describe(index), "pads": pads, "texts": texts}

    return _read_board(read)


@server.tool(annotations=READS, structured_output=False)
def get_board_net(net: Annotated[str, Field(description="Such as 3V3")]) -> str:
    """A net on the board: its pads with their places, its tracks and vias, and which of its connections are not routed."""

    def read(copy: WorkingCopy, board: Board):
        result = board_edits.net_summary(board, net)
        start = result["net"] + ": "
        result["unrouted"] = [p.text.removeprefix(start) for p in copy.problems(board.path) if p.kind == "unrouted" and p.text.startswith(start)]
        return result

    return _read_board(read)


@server.tool(annotations=READS, structured_output=False)
def check_board(
    kind: Annotated[Literal["short", "clearance", "unrouted"] | None, Field(description="Only problems of this kind")] = None,
    limit: Annotated[int, Field(ge=1, le=500)] = 60,
) -> str:
    """What the design rules of the board find: short circuits, too little clearance, and connections that are not routed."""

    def read(copy: WorkingCopy, board: Board):
        found = copy.problems(board.path)
        listed = [problem.text for problem in found if kind in (None, problem.kind)]
        return {"problems": _counts(found), "list": listed[:limit], **({"more": len(listed) - limit} if len(listed) > limit else {})}

    return _read_board(read)


def _extent(board: Board, index: int) -> tuple[float, float, float, float]:
    """The box around the pads and the outline of a footprint."""
    parts = board.parts_of(index)
    spots = [(pad.x, pad.y, max(pad.width, pad.height) / 2) for pad in parts["pads"]]
    spots += [(x, y, 0) for track in parts["tracks"] for x, y in ((track.start_x, track.start_y), (track.end_x, track.end_y))]
    if not spots:
        part = board.doc.components[index]
        spots = [(part.get_x_mils() * 10000, part.get_y_mils() * 10000, 0)]
    low = board.mm(min(x - r for x, _, r in spots), min(y - r for _, y, r in spots))
    high = board.mm(max(x + r for x, _, r in spots), max(y + r for _, y, r in spots))
    return (*low, *high)


@server.tool(annotations=READS, structured_output=False)
def view_board(
    around: Annotated[str | None, Field(description='A footprint such as "U6", a pad such as "U6.3" or a point such as "12.5,8" to look at closely')] = None,
    region: Annotated[list[float] | None, Field(min_length=4, max_length=4, description="x1, y1, x2, y2 in mm to look at")] = None,
    side: Annotated[Literal["top", "bottom"], Field(description="The side that is drawn in front. The board is always seen from the top")] = "top",
    layers: Annotated[list[str] | None, Field(description="The layers to draw, the first at the back. Defaults to the copper of both sides and the overlay in front")] = None,
) -> list:
    """A PNG image of the board of the copy, or of a part of it, with a grid in mm. Without around and region, the whole board."""

    def read(copy: WorkingCopy, board: Board):
        if region:
            x1, x2 = sorted((region[0], region[2]))
            y1, y2 = sorted((region[1], region[3]))
        elif around:
            if (spot := point(around)) is not None:
                box = (*spot, *spot)
            elif "." in around and not any(part.designator.casefold() == around.strip().casefold() for part in board.doc.components):
                pad = board.pad(around)
                box = (*board.mm(pad.x, pad.y), *board.mm(pad.x, pad.y))
            else:
                box = _extent(board, board.component(around))
            margin = max(4.0, (box[2] - box[0]) * 0.4, (box[3] - box[1]) * 0.4)
            x1, y1, x2, y2 = box[0] - margin, box[1] - margin, box[2] + margin, box[3] + margin
        else:
            # With the footprints that stand outside the outline, as new ones do.
            spots = [board.mm(part.get_x_mils() * 10000, part.get_y_mils() * 10000) for part in board.doc.components]
            x1, y1 = (min([0.0, *(spot[axis] for spot in spots)]) - 2 for axis in (0, 1))
            x2, y2 = (max([board.size[axis], *(spot[axis] for spot in spots)]) + 2 for axis in (0, 1))
        if x2 - x1 < 0.5 or y2 - y1 < 0.5:
            raise EditError("The region is smaller than 0.5 mm.")
        shown = [board.layer(name) for name in layers] if layers else default_layers(board, side)
        width = round(1600 * min(1.0, (x2 - x1) / (y2 - y1)))
        data = io.BytesIO()
        board_picture(board, (x1, y1, x2, y2), shown, side, max(width, 200)).save(data, "PNG")
        caption = (
            f"{board.path.name} seen from the top, x {x1:g} to {x2:g} mm and y {y1:g} to {y2:g} mm. "
            f"Layers, the last in front: {', '.join(board.layer_name(layer) for layer in shown)}."
        )
        return [caption, Image(data=data.getvalue(), format="png")]

    return _read_board(read)


@server.tool(annotations=WRITES, structured_output=False)
def move_footprint(
    designator_: Annotated[str, Field(alias="designator", description="Such as R78")],
    to: Annotated[str | None, Field(description='Where its origin goes, in mm, such as "42.5,18"')] = None,
    by: Annotated[str | None, Field(description='How far to move it, in mm, such as "-2,0.5". Instead of to')] = None,
    rotation: Annotated[float | None, Field(description="Its rotation afterwards, in degrees counterclockwise")] = None,
    side: Annotated[Literal["top", "bottom"] | None, Field(description="The side it goes to. It is flipped left to right")] = None,
) -> str:
    """Move, turn or flip a footprint with its pads, silkscreen and 3D body. Its tracks stay where they are."""
    return _edit_board(lambda copy, board: board_edits.move_footprint(board, designator_, to, by, rotation, side))


@server.tool(annotations=WRITES, structured_output=False)
def add_track(
    points: Annotated[list[str], Field(min_length=2, description='The corners of the track in order: pads such as "R1.2" and points in mm such as "12.5,8"')],
    layer: Annotated[str | None, Field(description="Copper layer, such as TOP. Not needed when the track starts or ends on a surface-mount pad")] = None,
    net: Annotated[str | None, Field(description="Not needed when the track starts or ends on a pad")] = None,
    width: Annotated[float | None, Field(description="In mm. Defaults to the usual width of this net's tracks")] = None,
) -> str:
    """Route a track by hand on one layer, in straight segments from corner to corner. Nothing is moved out of its way."""
    return _edit_board(lambda copy, board: board_edits.add_track(board, points, layer, net, width))


@server.tool(annotations=WRITES, structured_output=False)
def add_via(
    at: BoardPlace,
    net: Annotated[str | None, Field(description="Not needed on a pad or at the end of a track")] = None,
    diameter: Annotated[float | None, Field(description="In mm. Defaults to the usual via of this board")] = None,
    hole: Annotated[float | None, Field(description="In mm. Defaults to the usual via of this board")] = None,
    layers: Annotated[list[str] | None, Field(description="The two layers it connects. Defaults to those of the usual via")] = None,
) -> str:
    """Place a via, to take a track to another layer."""
    return _edit_board(lambda copy, board: board_edits.add_via(board, at, net, diameter, hole, layers))


@server.tool(annotations=WRITES, structured_output=False)
def remove_copper(
    at: Annotated[str, Field(description='A point in mm on the track, away from its ends, or on the via, such as "12.5,8"')],
    kind: Literal["track", "via"] = "track",
    layer: CopperLayer = None,
    connected: Annotated[bool, Field(description="Also remove the segments that continue the track, up to the next branch, pad or via")] = False,
) -> str:
    """Remove a routed track segment or a via. Tracks of footprints and of polygon pours are not touched."""
    return _edit_board(lambda copy, board: board_edits.remove_copper(board, at, kind, layer, connected))


@server.tool(annotations=WRITES, structured_output=False)
def set_track_width(
    at: Annotated[str, Field(description='A point in mm on the track, away from its ends, such as "12.5,8"')],
    width: Annotated[float, Field(description="In mm")],
    layer: CopperLayer = None,
    connected: Annotated[bool, Field(description="Also the segments that continue the track, up to the next branch, pad or via")] = True,
) -> str:
    """Change the width of a routed track."""
    return _edit_board(lambda copy, board: board_edits.set_track_width(board, at, width, layer, connected))


@server.tool(annotations=READS, structured_output=False)
def find_texts(
    text: Annotated[str, Field(description="Part of what the text says. Empty lists all")] = "",
    layer: Annotated[str | None, Field(description="Only this layer, such as TOPOVERLAY")] = None,
    footprints: Annotated[bool, Field(description="Also the texts of footprints, such as designators")] = False,
    limit: Annotated[int, Field(ge=1, le=1000)] = 100,
) -> str:
    """List the texts on the board with their place, layer and size."""

    def read(copy: WorkingCopy, board: Board):
        only = board.layer(layer) if layer else None
        rows = [
            board_edits.describe_text(board, t)
            for t in board.doc.texts
            if only in (None, t.layer) and (footprints or t.component_index is None) and text.casefold() in (t.text_content or "").casefold()
        ]
        return {"total": len(rows), "texts": rows[:limit]}

    return _read_board(read)


@server.tool(annotations=WRITES, structured_output=False)
def add_text(
    text: str,
    at: BoardPoint,
    layer: Annotated[str, Field(description="Such as TOPOVERLAY or BOTTOMOVERLAY")] = "TOPOVERLAY",
    height: Annotated[float | None, Field(description="In mm. Defaults to that of the other texts on the layer, whose font it takes too")] = None,
    rotation: Annotated[float, Field(description="In degrees counterclockwise")] = 0,
) -> str:
    """Put a text on the board, such as a label on the silkscreen."""
    return _edit_board(lambda copy, board: board_edits.add_text(board, text, at, layer, height, rotation))


@server.tool(annotations=WRITES, structured_output=False)
def edit_text(
    text: Annotated[str | None, Field(description="What the text says now")] = None,
    at: Annotated[str | None, Field(description="Where it is now, in mm: needed when several texts say the same")] = None,
    of: Annotated[str | None, Field(description="Instead of text and at: the footprint whose designator it is, such as R78")] = None,
    new_text: Annotated[str | None, Field(description="What it should say")] = None,
    to: Annotated[str | None, Field(description='Where it should go, in mm, such as "12.5,8"')] = None,
    rotation: Annotated[float | None, Field(description="In degrees counterclockwise")] = None,
    height: Annotated[float | None, Field(description="In mm")] = None,
) -> str:
    """Change what a text on the board says, or move, turn or resize it. With of, the designator of a footprint."""
    return _edit_board(lambda copy, board: board_edits.edit_text(board, text, at, of, new_text, to, rotation, height))


@server.tool(annotations=WRITES, structured_output=False)
def remove_text(
    text: Annotated[str | None, Field(description="What the text says")] = None,
    at: Annotated[str | None, Field(description="Where it is, in mm: needed when several texts say the same")] = None,
) -> str:
    """Remove a text from the board. Texts of footprints are not touched."""
    return _edit_board(lambda copy, board: board_edits.remove_text(board, text, at))


@server.tool(annotations=WRITES, structured_output=False)
def update_board() -> str:
    """Bring the board in line with the schematic of the copy, as Design > Update PCB Document does in Altium.

    Adds the footprints of new parts next to the board, each a copy of a footprint of that kind that is on the board or in a
    library of the project, and gives every pad the net it has in the schematic. Nothing is routed and nothing is removed.
    """
    return _edit_board(lambda copy, board: board_edits.update_board(board, copy.nets(), copy.docs(), copy.libraries()))


def main() -> None:
    if (code := connect.run(sys.argv[1:])) is not None:
        sys.exit(code)
    server.run("stdio")


if __name__ == "__main__":
    main()
