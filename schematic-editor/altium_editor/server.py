"""The MCP server (stdio)."""

from __future__ import annotations

import io
import json
import logging
import os
import sys
import threading
from collections.abc import Callable
from typing import Annotated, Literal

from mcp.server import MCPServer
from mcp.server.mcpserver import Image
from mcp.server.mcpserver.exceptions import ToolError
from mcp.types import ToolAnnotations
from pydantic import Field

from . import EditError, connect, edits
from .copy import WorkingCopy
from .nets import Nets, diff
from .parts import OUTWARD, designator, find, find_pin, parameters, pins_of
from .space import picture, sheet_size

server = MCPServer(
    "altium-schematic-editor",
    version="0.1.2",
    log_level="WARNING",
    instructions=(
        "Edits an Altium schematic (.PrjPcb with .SchDoc sheets) without Altium. All edits go to a copy of the project: "
        "call start_edit first. To pull a pin up or down use pull_pin, which finds the resistor, the room and the wire by itself. "
        "For anything else combine add_part, add_wire and add_net_name. Every edit is checked against the netlist: read net_changes "
        "in the result, and undo if it is not what the user meant. An edit that would connect the wrong pins is refused and leaves "
        "the copy as it was. After drawing something, look at it with view: the netlist cannot tell that texts overlap. "
        "Coordinates are in units of 10 mil, y points up, and parts and wires lie on multiples of 10. "
        "The PCB is not updated. At the end give the user the path of the copy and tell them to open it in Altium Designer to "
        "review it. When they are satisfied, write_to_original puts the changed sheets into the original project, so that they "
        "do not have to draw anything again. Never do that on your own initiative, and never copy the files yourself."
    ),
)

_default_project = sys.argv[1] if len(sys.argv) > 1 else os.environ.get("ALTIUM_PROJECT")
_copy: WorkingCopy | None = None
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
        global _copy
        wanted = project or _default_project
        if not wanted:
            raise EditError("Give the path of the .PrjPcb file.")
        copy, notes = WorkingCopy.start(wanted, output_dir)
        nets = copy.nets()
        _copy = copy
        result = {
            "original": str(copy.source),
            "copy": str(copy.project),
            "sheets": {
                name: {"size": "{},{}".format(*sheet_size(doc)), "parts": len(doc.components)} for name, doc in copy.docs().items()
            },
            "nets": len(nets.nets),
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
    """Everything that differs between the copy and the original: edits, parts and nets."""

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
        if stale := copy.changed_sources():
            result["warning"] = f"The original has changed since it was copied, so this list mixes both: {', '.join(stale)}"
        return result

    return _run(work)


@server.tool(annotations=REPLACES, structured_output=False)
def write_to_original(
    code: Annotated[str | None, Field(description="The code from the first call. Only give it after the user has agreed")] = None,
) -> str:
    """Put the changed sheets of the copy into the original project.

    Call it without a code first: it writes nothing, and returns what would be written and a code. Show that to the user and ask.
    Only when they agree, call it again with the code. The former sheets are kept in a backup folder next to the project.
    """

    def work():
        copy = _need_copy()
        if code is None:
            plan = copy.plan_write_back()
            return {
                "written": "nothing yet",
                "original": str(copy.source),
                "would_replace": plan["sheets"],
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
            "back the old sheets. The PCB is updated in Altium with Design > Update PCB Document.",
        }

    return _run(work)


def main() -> None:
    if (code := connect.run(sys.argv[1:])) is not None:
        sys.exit(code)
    server.run("stdio")


if __name__ == "__main__":
    main()
