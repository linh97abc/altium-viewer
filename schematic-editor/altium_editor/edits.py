"""The edits: each one changes the loaded sheets and says which connections should result."""

from __future__ import annotations

import re
from collections import Counter
from collections.abc import Callable
from pathlib import Path

import numpy as np
from altium_monkey import AltiumSchDoc
from altium_monkey.altium_record_types import ColorValue, SchFontSpec, SchPointMils
from altium_monkey.altium_sch_enums import PowerObjectStyle, TextOrientation
from altium_monkey.altium_sch_object_factory import (
    make_sch_junction,
    make_sch_net_label,
    make_sch_power_port,
    make_sch_wire,
)

from . import EditError
from .copy import Change, Docs
from .nets import Nets, expected, joined_nets, mismatch
from .parts import (
    OUTWARD,
    Mould,
    Point,
    designator,
    find,
    find_pin,
    footprint_of,
    next_designator,
    parameters,
    pins_of,
    same_value,
    tip,
    two_pin_parts,
    value_of,
)
from .space import CLEAR, STEP, Space, _grow, ink_of, on_segment, points_on, segments, sheet_size, wires_at, wires_from

UP, DOWN = 1, 3
_GROUND_STYLES = {4, 5, 6, 8}
FileOf = Callable[[str], Path]


def _mils(p: Point) -> SchPointMils:
    return SchPointMils(p[0] * 10, p[1] * 10)


def _common(values):
    return Counter(values).most_common(1)[0][0]


def _pin_ref(part, pin) -> str:
    return f"{designator(part)}.{pin.designator}"


def _all(docs: Docs, first: str, kind: str) -> list:
    """Objects of one kind on a sheet, or on the other sheets when it has none."""
    return list(getattr(docs[first], kind)) or [o for doc in docs.values() for o in getattr(doc, kind)]


# --- drawing -----------------------------------------------------------------


def _add_junction(doc: AltiumSchDoc, p: Point, color: ColorValue) -> None:
    if not any((j.location.x, j.location.y) == p for j in doc.junctions):
        doc.add_object(make_sch_junction(location_mils=_mils(p), color=color))


def _conductors(doc: AltiumSchDoc, p: Point) -> int:
    """How many lines leave a point: two for a wire that passes through, one for a wire or pin that ends there."""
    count = 0
    for wire in wires_at(doc, p):
        ends = [(wire.points[0].x, wire.points[0].y), (wire.points[-1].x, wire.points[-1].y)]
        count += 1 if p in ends else 2
    for part in doc.components:
        count += sum((spot.x, spot.y) == p for pin in pins_of(part) for spot in [pin.get_hot_spot()])
    return count


def _draw_wire(docs: Docs, sheet: str, points: list[Point]) -> None:
    doc = docs[sheet]
    colors = [wire.color for wire in _all(docs, sheet, "wires")]
    color = ColorValue.from_win32(_common(colors)) if colors else ColorValue.from_hex("#000080")
    doc.add_object(make_sch_wire(points_mils=[_mils(p) for p in points], color=color))
    for end in (points[0], points[-1]):
        if _conductors(doc, end) > 2:
            # In the colour of the wire, which is how Altium draws the junctions it adds by itself.
            _add_junction(doc, end, color)


def _power_ports(docs: Docs, name: str, first: str | None = None) -> list:
    order = sorted(docs, key=lambda sheet: sheet != first)
    return [port for sheet in order for port in docs[sheet].power_ports if port.text.casefold() == name.casefold()]


def _is_ground(ports: list) -> bool:
    return bool(ports) and int(_common(int(port.style) for port in ports)) in _GROUND_STYLES


def _draw_power_port(doc: AltiumSchDoc, like, at: Point, orientation: int) -> None:
    doc.add_object(
        make_sch_power_port(
            location_mils=_mils(at),
            text=like.text,
            style=PowerObjectStyle(int(like.style)),
            font=like.font,
            color=ColorValue.from_win32(like.color),
            orientation=TextOrientation(orientation),
            show_net_name=like.show_net_name,
        )
    )


def _lift_no_erc(doc: AltiumSchDoc, at: Point) -> list[str]:
    """Remove the mark that says a pin is left open on purpose, now that it gets connected."""
    marks = [mark for mark in doc.no_ercs if (mark.location.x, mark.location.y) == at]
    for mark in marks:
        doc.remove_object(mark)
    return ["Removed the No ERC mark on the pin, which is connected now."] if marks else []


# --- places ------------------------------------------------------------------


def _point(text: str) -> Point | None:
    match = re.fullmatch(r"\s*\(?\s*(-?\d+)\s*[,; ]\s*(-?\d+)\s*\)?\s*", text)
    return (int(match[1]), int(match[2])) if match else None


def _place(docs: Docs, text: str, sheet: str | None) -> tuple[str | None, Point, str | None, object]:
    """A place given as "U6.27", "U6.PB13" or "1080,650": its sheet, point, and the pin if it is one."""
    if (point := _point(text)) is not None:
        return sheet, point, None, None
    ref, dot, name = text.strip().partition(".")
    if not dot:
        raise EditError(f'"{text}" is no place. Write a pin as "U6.27" or "U6.PB13", or a point as "1080,650".')
    on, part, pin = find_pin(docs, ref, name)
    return on, tip(pin), _pin_ref(part, pin), pin


def _net_points(doc: AltiumSchDoc, start: Point) -> set[Point]:
    """Where a wire can be attached to the drawing around a point, in steps from that point."""
    own = wires_from(doc, start)
    ids = {id(wire) for wire in own}
    others = [wire for wire in doc.wires if id(wire) not in ids]
    # Not where another net crosses, and not at a junction, which would get a fourth branch.
    junctions = {(j.location.x, j.location.y) for j in doc.junctions}
    return points_on(own, start, STEP) - points_on(others, start, STEP) - junctions | {start}


def _joins_at_most_two(before: Nets, after: Nets) -> str | None:
    for name, former in joined_nets(before, after):
        if len(former) > 2:
            return f"it would join more than two nets into {name}: {', '.join(former)}"
    return None


# --- pull-up and pull-down -----------------------------------------------------


def _part_to_copy(docs: Docs, sheet: str, value: str | None, like: str | None) -> tuple[str, object, list[str]]:
    if like:
        on, part = find(docs, like)[0]
        if len(pins_of(part)) != 2:
            raise EditError(f"{like} has {len(pins_of(part))} pins; a pull-up needs a part with two.")
        if value and not same_value(value_of(part), value):
            raise EditError(f"{like} is {value_of(part) or 'without a value'}, not {value}.")
        return on, part, []
    if not value:
        raise EditError("Give the value, or the designator of a resistor to copy.")
    resistors = list(two_pin_parts(docs, "R"))
    fitting = [(on, part) for on, part in resistors if same_value(value_of(part), value)]
    if not fitting:
        known = ", ".join(f"{v} ({n}x)" for v, n in Counter(value_of(p) for _, p in resistors if value_of(p)).most_common(30))
        raise EditError(
            f"The project has no {value} resistor to copy. Values: {known or 'none'}. "
            "Copy one of these with like=..., then change its value and part number with set_parameter."
        )
    kind = lambda part: part.design_item_id or part.lib_reference  # noqa: E731
    counts = Counter(kind(part) for _, part in fitting)
    used = counts.most_common(1)[0][0]
    fitting = [(on, part) for on, part in fitting if kind(part) == used]

    def upright(part) -> bool:
        a, b = (tip(pin) for pin in pins_of(part))
        return a[0] == b[0]

    # An upright one has its texts laid out for the way it is needed here.
    on, part = min(fitting, key=lambda entry: (not upright(entry[1]), entry[0] != sheet))
    notes = []
    if len(counts) > 1:
        others = ", ".join(f"{name} ({n}x)" for name, n in counts.most_common() if name != used)
        notes.append(f"Used the most common {value} resistor, {used}. Also in the project: {others}.")
    return on, part, notes


def _blank(file: Path) -> AltiumSchDoc:
    doc = AltiumSchDoc(file)
    for item in [o for o in doc.all_objects if o is not doc.sheet and getattr(o, "parent", None) is None]:
        doc.remove_object(item)
    return doc


def pull_pin(docs: Docs, file_of: FileOf, ref: str, pin_name: str, net: str, value: str | None, like: str | None) -> Change:
    sheet, part, pin = find_pin(docs, ref, pin_name)
    doc, start, pin_ref = docs[sheet], tip(pin), _pin_ref(part, pin)
    ports = _power_ports(docs, net, sheet)
    if not ports:
        names = sorted({port.text for d in docs.values() for port in d.power_ports})
        raise EditError(f'No power port is named "{net}". Power ports: {", ".join(names) or "none"}')
    port, down = ports[0], _is_ground(ports)
    source_sheet, source, notes = _part_to_copy(docs, sheet, value, like)
    mould = Mould(file_of(source_sheet), source.unique_id)
    name = next_designator(docs, designator(source))

    # Place it on an empty sheet first, to learn how much room it takes with its texts and the power port.
    a, b = (tip(p) for p in pins_of(source))
    rotation, mirrored = int(source.orientation), bool(source.is_mirrored)
    if a[0] != b[0]:
        rotation = (rotation + 1) % 4
    trial = _blank(file_of(sheet))
    width, height = sheet_size(trial)
    middle = (width // 20 * 10, height // 20 * 10)

    def draw() -> list:
        ends = sorted(pins_of(mould.place(trial, name, middle, rotation, mirrored)), key=lambda p: tip(p)[1], reverse=down)
        _draw_power_port(trial, port, tip(ends[1]), DOWN if down else UP)
        return ends

    ink, (near, far) = ink_of(trial, draw)
    near_tip, far_tip = tip(near), tip(far)
    if near_tip[0] != far_tip[0]:
        raise EditError(f"The two pins of {designator(source)} are not in line, copy another part.")
    ys, xs = np.nonzero(ink)
    room = (xs.min() - near_tip[0], ys.min() - near_tip[1], xs.max() - near_tip[0], ys.max() - near_tip[1])
    grown = _grow(ink, CLEAR)
    own_ink = lambda dx, dy: (  # noqa: E731
        (dx or dy)
        and 0 <= near_tip[1] + dy < grown.shape[0]
        and 0 <= near_tip[0] + dx < grown.shape[1]
        and bool(grown[near_tip[1] + dy, near_tip[0] + dx])
    )

    notes += _lift_no_erc(doc, start)
    space = Space(doc)
    starts = _net_points(doc, start)
    reached, _ = space.explore(starts, limit=2500)
    route, best = None, 1 << 30
    tries = 0
    for spot, cost in reached.items():  # cheapest first, if the part itself were not in the way
        if cost >= best or tries >= 60:
            break
        x, y = spot
        gap = CLEAR + 3
        if spot in starts or not space.is_empty(x + room[0] - gap, y + room[1] - gap, x + room[2] + gap, y + room[3] + gap):
            continue
        blocked = lambda p, x=x, y=y: own_ink(p[0] - x, p[1] - y)  # noqa: E731
        costs, found = space.explore(starts, [spot], blocked, limit=min(best - 1, cost * 2 + 200))
        tries += 1
        if found:
            route, best = found, costs[spot]
    if not route:
        raise EditError(
            f"There is no room near {pin_ref} on {sheet} for the part and its wire. "
            "Look at the sheet with view, then use add_part, add_wire and add_net_name."
        )
    spot = route[-1]
    shift = (spot[0] - near_tip[0], spot[1] - near_tip[1])
    new = mould.place(doc, name, (middle[0] + shift[0], middle[1] + shift[1]), rotation, mirrored)
    _draw_wire(docs, sheet, route)
    end = (far_tip[0] + shift[0], far_tip[1] + shift[1])
    _draw_power_port(doc, port, end, DOWN if down else UP)
    near_ref, far_ref = f"{name}.{near.designator}", f"{name}.{far.designator}"

    def check(before: Nets, after: Nets) -> str | None:
        joined = [(pin_ref, near_ref)]
        if there := before.named(port.text):
            # A name can be local to a sheet; then the far pin must have joined one of these nets.
            reach = after.of(far_ref)
            anchor = next((p for _, pins in there for p in pins if reach and p in reach[1]), next(iter(there[0][1])))
            joined.append((far_ref, anchor))
        return mismatch(after, expected(before, added=[near_ref, far_ref], joined=joined))

    kind = "down" if down else "up"
    return Change(
        f"Pulled {pin_ref} ({pin.name}) {kind} to {port.text} with {name}, {value_of(new)}",
        [sheet],
        check,
        {"part": describe_part(sheet, new), "copied_from": designator(source), "wire": [f"{x},{y}" for x, y in route]},
        notes,
    )


# --- single steps --------------------------------------------------------------


def describe_part(sheet: str, part) -> dict:
    details = {
        "designator": designator(part),
        "value": value_of(part),
        "footprint": footprint_of(part),
        "part": part.design_item_id or part.lib_reference,
        "sheet": sheet,
        "at": f"{part.location.x},{part.location.y}",
        "rotation": int(part.orientation) * 90,
    }
    return {key: value for key, value in details.items() if value not in ("", None)}


def add_part(
    docs: Docs, file_of: FileOf, like: str, sheet: str, at: str, rotation: int | None, mirrored: bool | None
) -> Change:
    point = _point(at)
    if point is None:
        raise EditError(f'"{at}" is no point. Write it as "1340,600".')
    if point[0] % STEP or point[1] % STEP:
        raise EditError(f"Use a multiple of {STEP} for both coordinates, so that wires can reach the pins.")
    if rotation is not None and rotation % 90:
        raise EditError("The rotation is 0, 90, 180 or 270.")
    source_sheet, source = find(docs, like)[0]
    if len(find(docs, like)) > 1:
        raise EditError(f"{like} is drawn as several gates; copying such a part is not supported.")
    doc = docs[sheet]
    turn = int(source.orientation) if rotation is None else rotation // 90 % 4
    flip = bool(source.is_mirrored) if mirrored is None else mirrored
    mould = Mould(file_of(source_sheet), source.unique_id)
    name = next_designator(docs, designator(source))
    trial = _blank(file_of(sheet))
    ink, _ = ink_of(trial, lambda: mould.place(trial, name, point, turn, flip))
    if not ink.any():
        width, height = sheet_size(doc)
        raise EditError(f"{at} is outside the sheet, which measures {width} by {height}.")
    notes = []
    if (ink & Space(doc).taken).any():
        notes.append("The part or its texts overlap something on the sheet. Look at it with view, undo and move it if needed.")
    new = mould.place(doc, name, point, turn, flip)
    refs = [f"{name}.{pin.designator}" for pin in pins_of(new)]
    pins = {f"{ref} ({pin.name})": "{},{}".format(*tip(pin)) for ref, pin in zip(refs, pins_of(new), strict=True)}

    def check(before: Nets, after: Nets) -> str | None:
        return mismatch(after, expected(before, added=refs))

    return Change(
        f"Added {name}, {value_of(new) or new.lib_reference}, a copy of {designator(source)}",
        [sheet], check, {"part": describe_part(sheet, new), "pins": pins}, notes,
    )  # fmt: skip


def add_wire(docs: Docs, start: str, end: str, sheet: str | None, via: list[str] | None) -> Change:
    first, a, a_pin, _ = _place(docs, start, sheet)
    second, b, b_pin, _ = _place(docs, end, sheet)
    where = first or second
    if not where:
        raise EditError("Give the sheet when neither end is a pin.")
    if (first or where) != (second or where):
        raise EditError(f"{start} is on {first} and {end} on {second}. Give both pins the same name with add_net_name.")
    if a == b:
        raise EditError("Both ends are at the same point.")
    doc = docs[where]
    notes = [note for place, pin in ((a, a_pin), (b, b_pin)) if pin for note in _lift_no_erc(doc, place)]
    if via is not None:
        middle = [_point(text) for text in via]
        if None in middle:
            raise EditError('Write the points of via as "1230,650".')
        route = [a, *middle, b]
        if any(p[0] != q[0] and p[1] != q[1] for p, q in zip(route, route[1:], strict=False)):
            raise EditError("Two points in a row must share x or y, so that the wire runs straight. Add a corner to via.")
    else:
        starts, goals = _net_points(doc, a), _net_points(doc, b)
        if starts & goals:
            raise EditError(f"{start} and {end} are connected already.")
        goals = {p for p in goals if (p[0] - a[0]) % STEP == 0 and (p[1] - a[1]) % STEP == 0}
        _, found = Space(doc).explore(starts, goals)
        if not found:
            raise EditError(
                "No free way was found for this wire. Give the corners with via, or give both ends the same name with add_net_name."
            )
        route = found
    _draw_wire(docs, where, route)

    def check(before: Nets, after: Nets) -> str | None:
        if a_pin and b_pin:
            return mismatch(after, expected(before, joined=[(a_pin, b_pin)]))
        return _joins_at_most_two(before, after)

    if a_pin and b_pin:
        return Change(f"Connected {a_pin} with {b_pin}", [where], check, {"wire": [f"{x},{y}" for x, y in route]}, notes)
    return Change(
        f"Drew a wire from {a_pin or start} to {b_pin or end} on {where}",
        [where], check, {"wire": [f"{x},{y}" for x, y in route]}, notes,
    )  # fmt: skip


def add_net_name(docs: Docs, name: str, at: str, sheet: str | None, kind: str | None) -> Change:
    where, point, pin_ref, pin = _place(docs, at, sheet)
    if not where:
        raise EditError("Give the sheet when the place is not a pin.")
    name = name.strip()
    if not name:
        raise EditError("The name is empty.")
    doc = docs[where]
    ports = _power_ports(docs, name, where)
    kind = kind or ("power" if ports else "label")
    wires = wires_at(doc, point)
    if not wires and not pin:
        raise EditError(f"There is no wire at {point[0]},{point[1]} on {where}, the name would connect to nothing.")
    notes = _lift_no_erc(doc, point) if pin else []
    outward = OUTWARD[int(pin.orientation)] if pin else (0, 1)
    space = Space(doc)

    if kind == "power":
        if not ports:
            known = sorted({port.text for d in docs.values() for port in d.power_ports})
            raise EditError(f'No power port "{name}" to copy the symbol from. Power ports: {", ".join(known) or "none"}')
        direction = int(pin.orientation) if pin and not wires else (DOWN if _is_ground(ports) else UP)
        _draw_power_port(doc, ports[0], point, direction)
        name, spot = ports[0].text, point
    else:
        labels = _all(docs, where, "net_labels")
        font = labels[0].font if labels else SchFontSpec(name="Times New Roman", size=10)
        color = ColorValue.from_win32(labels[0].color) if labels else ColorValue.from_hex("#800000")
        width = round(len(name) * font.size * 0.65)
        if wires:
            level = any(on_segment(point, a, b) and a[1] == b[1] for a, b in segments(doc))
            spot = point
            if pin:
                # On a pin the text would run into the part, so look along the wire for a free place.
                near = lambda p: (abs(p[0] - point[0]) + abs(p[1] - point[1]), p)  # noqa: E731
                for x, y in sorted(_net_points(doc, point) - {point}, key=near):
                    lies = any(a[1] == b[1] == y and min(a[0], b[0]) <= x < max(a[0], b[0]) for a, b in segments(doc))
                    if lies and space.is_empty(x, y + 3, x + width, y + 3 + font.size):
                        spot, level = (x, y), True
                        break
        else:
            # A label needs a wire to sit on.
            length = max(20, -(-width // STEP) * STEP)
            steps = [(point[0] + outward[0] * d, point[1] + outward[1] * d) for d in range(STEP, length + 1, STEP)]
            if not all(space.free(p) for p in steps):
                raise EditError(f"There is no room in front of {pin_ref} for a wire with this name. Draw a wire first with add_wire.")
            _draw_wire(docs, where, [point, steps[-1]])
            level = outward[1] == 0
            spot = min(point, steps[-1])
        doc.add_object(
            make_sch_net_label(
                location_mils=_mils(spot), text=name, font=font, color=color,
                orientation=TextOrientation.DEGREES_0 if level else TextOrientation.DEGREES_90,
            )
        )  # fmt: skip
    if space.overlapped(doc, around=point if kind == "power" else spot):
        notes.append("The name overlaps something on the sheet. Look at it with view, undo and put it elsewhere if needed.")

    def check(before: Nets, after: Nets) -> str | None:
        if pin_ref and (net := before.of(pin_ref)) and net[0] == name:
            return f"{pin_ref} is on the net {name} already"
        if problem := _joins_at_most_two(before, after):
            return problem
        if pin_ref and (net := after.of(pin_ref)) and net[0] != name:
            notes.append(f"The net keeps the name {net[0]}, it now has more than one.")
        return None

    symbol = "power port" if kind == "power" else "net label"
    spot_text = f"{spot[0]},{spot[1]}"
    return Change(f"Added the {symbol} {name} at {pin_ref or at} on {where}", [where], check, {"at": spot_text}, notes)


def set_parameter(docs: Docs, ref: str, name: str, value: str) -> Change:
    records = find(docs, ref)
    if name.strip().casefold() == "designator":
        raise EditError("Changing a designator is not supported; annotate in Altium, which also updates the PCB.")
    notes, old = [], None
    for _, part in records:
        found = {key.casefold(): record for key, record in parameters(part).items()}
        record = found.get(name.strip().casefold())
        if record is None:
            raise EditError(f'{ref} has no parameter "{name}". Parameters: {", ".join(sorted(parameters(part)))}')
        old, record.text = record.text, value
        name = record.name
    part = records[0][1]
    if name.casefold() in ("value", "comment") and part.design_item_id and not same_value(old or "", value):
        numbers = [f"{key} = {p.text}" for key, p in parameters(part).items() if p.text and "part number" in key.casefold()]
        notes.append(
            f"Only {name} was changed. The part itself is still {part.design_item_id}"
            + (f" ({', '.join(numbers)})" if numbers else "")
            + ", so the BOM orders that one until the part number is changed too."
        )

    def check(before: Nets, after: Nets) -> str | None:
        return mismatch(after, expected(before))

    sheets = list(dict.fromkeys(sheet for sheet, _ in records))
    return Change(f'Set {name} of {designator(part)} from "{old}" to "{value}"', sheets, check, notes=notes)


def remove_part(docs: Docs, ref: str) -> Change:
    records = find(docs, ref)
    name = designator(records[0][1])
    for sheet, part in records:
        docs[sheet].remove_object(part)
    sheets = list(dict.fromkeys(sheet for sheet, _ in records))

    def check(before: Nets, after: Nets) -> str | None:
        gone = {pin for _, pins in before.nets for pin in pins if pin.partition(".")[0] == name}
        return mismatch(after, expected(before, removed=gone))

    return Change(
        f"Removed {name}", sheets, check,
        notes=["Its wires and power ports are still there. Remove the ones that are left over with remove_drawing."],
    )  # fmt: skip


def remove_drawing(docs: Docs, sheet: str, at: str, kind: str) -> Change:
    point = _point(at)
    if point is None:
        raise EditError(f'"{at}" is no point. Write it as "1230,650".')
    doc = docs[sheet]
    if kind == "wire":
        found = wires_at(doc, point)
    else:
        found = [o for o in [*doc.net_labels, *doc.power_ports] if (o.location.x, o.location.y) == point]
    if not found:
        places = [f"{o.text} at {o.location.x},{o.location.y}" for o in [*doc.net_labels, *doc.power_ports]]
        near = "" if kind == "wire" else f" Names on this sheet: {', '.join(places[:60]) or 'none'}"
        raise EditError(f"There is no {kind.replace('_', ' ')} at {at} on {sheet}.{near}")
    if len(found) > 1:
        raise EditError(f"There are {len(found)} at {at}. Give a point that only one of them passes through.")
    doc.remove_object(found[0])
    if kind == "wire":
        for junction in list(doc.junctions):
            place = (junction.location.x, junction.location.y)
            corners = [(p.x, p.y) for p in found[0].points]
            touched = any(on_segment(place, a, b) for a, b in zip(corners, corners[1:], strict=False))
            if touched and _conductors(doc, place) < 3:
                doc.remove_object(junction)
        return Change(f"Removed the wire through {at} on {sheet}", [sheet])
    return Change(f"Removed the name {found[0].text} at {at} on {sheet}", [sheet])
