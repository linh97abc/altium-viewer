"""The edits of a board: each one changes the loaded board and says what it did."""

from __future__ import annotations

import copy
import math
import re
import warnings
from collections import Counter
from dataclasses import dataclass, field
from pathlib import Path

from altium_monkey import altium_pcbdoc as _library
from altium_monkey.altium_pcb_enums import PcbGuidType, PcbTextKind
from altium_monkey.altium_pcbdoc_builder_placement import _transform_component_body_into_board
from altium_monkey.altium_pcbdoc_layers import _clear_raw_cache, _flip_layer
from altium_monkey.altium_pcblib import AltiumPcbLib

from . import EditError
from .board import BOTTOM, MULTI_LAYER, NO_POLYGON, TOP, UNITS, Board, is_copper, number
from .nets import Nets
from .parts import comment_of, designator, footprint_of, value_of

REPOUR = "Polygon pours were not poured again: do that in Altium with Tools > Polygon Pours > Repour All."


@dataclass
class BoardChange:
    """What an edit did to the loaded board, before it is saved."""

    summary: str
    details: dict = field(default_factory=dict)
    notes: list[str] = field(default_factory=list)
    # An update from the schematic changes nets under copper that stays where it is.
    shorts_allowed: bool = False


def _builder(board: Board):
    """Makes the library write the records as they are now, and keep the tables that go with them in step."""
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        return board.doc._ensure_authoring_builder()


def _keep_dropped_rows(builder) -> None:
    """Make the library write its table of GUIDs without the rows of removed records.

    Unless a record was added as well, it writes the table as it read it, and the removed rows would come back.
    """
    table = builder.primitive_guids_data
    if "PrimitiveGuids/Data" in builder._streams:
        builder._streams["PrimitiveGuids/Header"] = table.build_header()
        builder._streams["PrimitiveGuids/Data"] = table.build_stream()


def _real(value: float) -> str:
    """A number the way Altium writes it in a record: " 2.70000000000000E+0002"."""
    mantissa, exponent = f"{value:.14E}".split("E")
    return f"{'' if value < 0 else ' '}{mantissa}E{'-' if int(exponent) < 0 else '+'}{abs(int(exponent)):04}"


def _length(value: float) -> str:
    return f"{value / 10000:.4f}".rstrip("0").rstrip(".") + "mil"


# --- moving a footprint ----------------------------------------------------------


def _turned(x: float, y: float, about: tuple[float, float], to: tuple[float, float], turn: float, flip: bool):
    """Where a point ends up: mirrored left to right about a place if flipped, turned around it, and moved with it."""
    dx, dy = x - about[0], y - about[1]
    if flip:
        dx = -dx
    quarters = turn % 360 / 90
    if quarters == int(quarters):
        for _ in range(int(quarters)):
            dx, dy = -dy, dx
    else:
        angle = math.radians(turn)
        dx, dy = dx * math.cos(angle) - dy * math.sin(angle), dx * math.sin(angle) + dy * math.cos(angle)
    return to[0] + dx, to[1] + dy


def _shift(item, names: tuple[str, ...], by: tuple[float, float]) -> None:
    for name, amount in zip(names, (*by, *by), strict=False):
        value = getattr(item, name) + amount
        setattr(item, name, value if isinstance(getattr(item, name), float) else round(value))


def _shift_outline(item, by: tuple[float, float]) -> None:
    """Regions keep their corners as x_raw and y_raw, shape-based ones as x and y with the centre of an arc."""
    lists = [getattr(item, name, None) or [] for name in ("outline_vertices", "outline")]
    holes = [hole for name in ("hole_vertices", "holes") for hole in getattr(item, name, None) or []]
    # One list can go by both names.
    for vertex in {id(v): v for corners in (*lists, *holes) for v in corners}.values():
        if hasattr(vertex, "x_raw"):
            _shift(vertex, ("x_raw", "y_raw"), by)
            continue
        _shift(vertex, ("x", "y"), by)
        if getattr(vertex, "is_round", False):
            _shift(vertex, ("center_x", "center_y"), by)


def _rename_layer(board: Board, item, was: int) -> None:
    """Regions and bodies also keep the name of their layer, which has to follow them to the other side."""
    old, new = board.layer_name(was), board.layer_name(item.layer)
    if getattr(item, "v7_layer", None) == old:
        item.v7_layer = new
    properties = getattr(item, "properties", None)
    if isinstance(properties, dict) and properties.get("V7_LAYER") == old:
        properties["V7_LAYER"] = new


_PLACES = {
    "tracks": ("start_x", "start_y", "end_x", "end_y"),
    "arcs": ("center_x", "center_y"),
    "vias": ("x", "y"),
    "texts": ("x", "y"),
    "fills": ("pos1_x", "pos1_y", "pos2_x", "pos2_y"),
}


def move_footprint(
    board: Board, ref: str, to: str | None, by: str | None, rotation: float | None, side: str | None
) -> BoardChange:
    doc = board.doc
    index = board.component(ref)
    part = doc.components[index]
    name = part.designator
    if part.locked:
        raise EditError(f"{name} is locked on the board. Unlock it in Altium if it should move.")
    if to and by:
        raise EditError("Give either to or by, not both.")
    old_side = board.side(index)
    side = side or old_side
    flip = side != old_side
    about = (part.get_x_mils() * 10000, part.get_y_mils() * 10000)
    if to:
        target = tuple(float(v) for v in board.units(board.point(to)))
    elif by:
        dx, dy = board.point(by)
        target = (about[0] + round(dx * UNITS), about[1] + round(dy * UNITS))
    else:
        target = about
    old_rotation = float(part.rotation or 0) % 360
    # Flipped left to right, a part that was turned by r is turned by 180 - r on the other side.
    kept = (180 - old_rotation) % 360 if flip else old_rotation
    new_rotation = kept if rotation is None else float(rotation) % 360
    turn = (new_rotation - kept) % 360
    if not flip and not turn and target == about:
        raise EditError(f"{name} is there already: {board.describe(index)}")

    builder = _builder(board)
    mine = lambda items: [item for item in items if item.component_index == index]  # noqa: E731
    if any(pad.custom_shape is not None for pad in mine(doc.pads)):
        raise EditError(f"{name} has pads with a custom shape, which this tool cannot move. Move it in Altium.")
    if mine(doc.board_regions):
        raise EditError(f"{name} holds a board region, which this tool cannot move. Move it in Altium.")
    flip_map, v7_map = doc.board.component_layer_flip_map, doc.board.component_v7_layer_flip_map
    # The library turns board places into footprint places; asked for the opposite turn, it makes the move itself.
    angle = (turn + 180) % 360 if flip else -turn % 360
    for kind, items, transform in doc._primitive_extraction_sources():
        for item in mine(items):
            net = getattr(item, "net_index", None)
            if kind == "pads":
                x, y = _turned(item.x, item.y, about, target, turn, flip)
                item.x, item.y = round(x), round(y)
                item.rotation = ((180 - item.rotation if flip else item.rotation) + turn) % 360
                if flip:
                    was = item.layer
                    item._mirror_to_opposite_side(flip_map, v7_map)
                    item.layer = _flip_layer(was, flip_map)
                    saved = getattr(item, "layer_v7_save_id", None)
                    if saved and item.layer != was:
                        item.layer_v7_save_id = v7_map.get(int(saved), saved)
                _clear_raw_cache(item)
                continue
            snap, was = None, item.layer
            if kind == "texts":
                snap = _turned(item.snap_point_x, item.snap_point_y, about, target, turn, flip)
            transform(item, about[0], about[1], angle, flip, flip_map, v7_map)
            item.component_index = index
            if hasattr(item, "net_index"):
                item.net_index = net
            if kind == "regions":
                _shift_outline(item, target)
                _rename_layer(board, item, was)
            else:
                _shift(item, _PLACES[kind], target)
            if snap:
                item.snap_point_x, item.snap_point_y = round(snap[0]), round(snap[1])
                if flip:
                    item.is_mirrored = not item.is_mirrored
            _clear_raw_cache(item)
    for item in mine(doc.shapebased_regions):
        was = item.layer
        _library._extract_transform_shapebased(item, about[0], about[1], angle, flip, flip_map)
        item.component_index = index
        _shift_outline(item, target)
        _rename_layer(board, item, was)
        _clear_raw_cache(item)
    for bodies in (doc.component_bodies, doc.shapebased_component_bodies):
        for position, body in enumerate(bodies):
            if body.component_index != index:
                continue
            # Out of the board with the placement it had, and back in with the new one, as a placed footprint goes.
            loose = copy.deepcopy(body)
            _library._extract_transform_component_body(loose, about[0], about[1], old_rotation, old_side == "bottom", flip_map)
            placed = _transform_component_body_into_board(
                loose, cx_mils=target[0] / 10000, cy_mils=target[1] / 10000,
                rotation_degrees=new_rotation, flipped=side == "bottom", layer_flip_map=flip_map,
            )  # fmt: skip
            placed.component_index = index
            _rename_layer(board, placed, body.layer)
            _clear_raw_cache(placed)
            bodies[position] = placed
    record = part.raw_record
    part.x = record["X"] = _length(target[0])
    part.y = record["Y"] = _length(target[1])
    part.rotation = record["ROTATION"] = _real(new_rotation)
    part.layer = record["LAYER"] = side.upper()
    builder._components_dirty = True
    doc.mark_modified()

    done = [f"to {board.at(*target)}"] if target != about else []
    if turn or rotation is not None:
        done.append(f"turned to {number(new_rotation):g} degrees")
    if flip:
        done.append(f"flipped to the {side} side")
    pads = {f"{name}.{pad.designator}": board.at(pad.x, pad.y) for pad in mine(doc.pads) if is_copper(pad)}
    notes = ["Tracks that ended on its pads stay where they were; they show up as unrouted, or as short circuits.", REPOUR]
    return BoardChange(f"Moved {name} {', '.join(done)}", {"footprint": board.describe(index), "pads": pads}, notes)


# --- tracks and vias ---------------------------------------------------------------


def _net_of(board: Board, net: str | None, pads: list, what: str) -> int:
    names = {board.net_name(pad.net_index) for pad in pads}
    if net:
        index = board.net(net)
        for pad in pads:
            if pad.net_index != index:
                where = f"{board.doc.components[pad.component_index].designator}.{pad.designator}"
                raise EditError(f"{where} is on {board.net_name(pad.net_index) or 'no net'}, not on {board.net_name(index)}.")
        return index
    if len(names) == 1 and None not in names:
        return pads[0].net_index
    if not pads:
        raise EditError(f"Give the net of the {what}, or start it on a pad.")
    raise EditError(f"The pads are on different nets or on none ({', '.join(str(n) for n in names)}); give the net.")


def _copper_layer(board: Board, layer: str | None, pads: list) -> int:
    sides = {pad.layer for pad in pads if pad.layer != MULTI_LAYER}
    if layer:
        found = board.layer(layer)
        if not TOP <= found <= BOTTOM:
            raise EditError(f"{board.layer_name(found)} is not a copper layer. Copper: {', '.join(map(board.layer_name, board.copper_layers()))}")
        if sides - {found}:
            raise EditError(f"A pad of this track is on {board.layer_name(next(iter(sides - {found})))}, not on {board.layer_name(found)}. Add a via.")
        return found
    if len(sides) == 1:
        return next(iter(sides))
    raise EditError(f"Give the layer. Copper: {', '.join(map(board.layer_name, board.copper_layers()))}")


def _free_tracks(board: Board, layer: int | None = None, net: int | None = None) -> list[tuple[int, object]]:
    """The tracks that were routed: not those of a footprint, and not those a polygon pour drew."""
    return [
        (index, track)
        for index, track in enumerate(board.doc.tracks)
        if track.component_index is None
        and track.polygon_index == NO_POLYGON
        and layer in (None, track.layer)
        and net in (None, track.net_index)
    ]


def add_track(board: Board, points: list[str], layer: str | None, net: str | None, width: float | None) -> BoardChange:
    if len(points) < 2:
        raise EditError("A track needs two points or more.")
    places = [board.place(text) for text in points]
    pads = [pad for _, pad in places if pad is not None]
    if lacking := [text for text, (_, pad) in zip(points, places, strict=True) if pad is not None and not is_copper(pad)]:
        raise EditError(f"{lacking[0]} has no copper to connect to.")
    on = _copper_layer(board, layer, pads)
    net_index = _net_of(board, net, pads, "track")
    doc = board.doc
    if width is None:
        like = [t.width for _, t in _free_tracks(board, on, net_index)] or [t.width for _, t in _free_tracks(board, net=net_index)]
        size = board.common(like or [t.width for _, t in _free_tracks(board, on)], round(0.254 * UNITS))
    else:
        if not 0.01 <= width <= 20:
            raise EditError("The width is in mm, between 0.01 and 20.")
        size = round(width * UNITS)
    corners = [place for place, _ in places]
    segments = [(a, b) for a, b in zip(corners, corners[1:], strict=False) if a != b]
    if not segments:
        raise EditError("All points are at the same place.")
    _builder(board)
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        for a, b in segments:
            doc.add_track(
                (a[0] / 10000, a[1] / 10000), (b[0] / 10000, b[1] / 10000),
                width_mils=size / 10000, layer=on, net=doc.nets[net_index],
            )  # fmt: skip
    length = sum(math.dist(a, b) for a, b in segments) / UNITS
    details = {
        "net": board.net_name(net_index),
        "layer": board.layer_name(on),
        "width": number(size / UNITS),
        "length": number(length),
        "points": [board.at(*place) for place in corners],
    }
    return BoardChange(f"Routed {details['net']} on {details['layer']} from {points[0]} to {points[-1]}", details, [REPOUR])


def _net_at(board: Board, place: tuple[int, int]) -> int | None:
    """The net of the routed copper that ends at a place, if there is exactly one."""
    close = round(0.01 * UNITS)
    found = {
        track.net_index
        for _, track in _free_tracks(board)
        if any(math.dist(place, end) <= close for end in ((track.start_x, track.start_y), (track.end_x, track.end_y)))
    }
    return next(iter(found)) if len(found) == 1 else None


def add_via(
    board: Board, at: str, net: str | None, diameter: float | None, hole: float | None, layers: list[str] | None
) -> BoardChange:
    doc = board.doc
    place, pad = board.place(at)
    if net is None and pad is None and (found := _net_at(board, place)) is not None:
        net_index = found
    else:
        net_index = _net_of(board, net, [pad] if pad is not None else [], "via")
    spans = [via for via in doc.vias if via.component_index is None]
    like = board.common(
        [(v.diameter, v.hole_size, v.layer_start, v.layer_end) for v in spans if v.net_index == net_index]
        or [(v.diameter, v.hole_size, v.layer_start, v.layer_end) for v in spans],
        (round(0.6 * UNITS), round(0.3 * UNITS), TOP, BOTTOM),
    )
    size = round(diameter * UNITS) if diameter else like[0]
    drill = round(hole * UNITS) if hole else like[1]
    if not 0 < drill < size:
        raise EditError(f"The hole of {drill / UNITS:.3f} mm must be smaller than the diameter of {size / UNITS:.3f} mm.")
    if layers:
        if len(layers) != 2:
            raise EditError("Give the two layers the via connects, such as TOP and BOTTOM.")
        start, end = sorted(_copper_layer(board, name, []) for name in layers)
    else:
        start, end = like[2], like[3]
    if any(math.dist(place, (via.x, via.y)) < round(0.01 * UNITS) for via in doc.vias):
        raise EditError(f"There is a via at {board.at(*place)} already.")
    template = next((v for v in spans if (v.diameter, v.hole_size) == (size, drill)), spans[0] if spans else None)
    _builder(board)
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        doc.add_via(
            position_mils=(place[0] / 10000, place[1] / 10000), diameter_mils=size / 10000, hole_size_mils=drill / 10000,
            layer_start=start, layer_end=end, net=doc.nets[net_index],
            is_tent_top=bool(template and template.is_tent_top), is_tent_bottom=bool(template and template.is_tent_bottom),
        )  # fmt: skip
    details = {
        "net": board.net_name(net_index),
        "at": board.at(*place),
        "diameter": number(size / UNITS),
        "hole": number(drill / UNITS),
        "layers": [board.layer_name(start), board.layer_name(end)],
    }
    return BoardChange(f"Added a via on {details['net']} at {details['at']}", details, [REPOUR])


def _distance(p: tuple[float, float], a: tuple[float, float], b: tuple[float, float]) -> float:
    """From a point to a line segment."""
    length = (b[0] - a[0]) ** 2 + (b[1] - a[1]) ** 2
    t = 0.0 if not length else max(0.0, min(1.0, ((p[0] - a[0]) * (b[0] - a[0]) + (p[1] - a[1]) * (b[1] - a[1])) / length))
    return math.dist(p, (a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])))


def _ends(track) -> tuple[tuple[int, int], tuple[int, int]]:
    return (track.start_x, track.start_y), (track.end_x, track.end_y)


def _tracks_at(board: Board, at: str, layer: str | None, connected: bool) -> list[tuple[int, object]]:
    """The routed track through a point, and with `connected` the ones that continue it up to the next branch, pad or via."""
    place = board.units(board.point(at))
    on = board.layer(layer) if layer else None
    candidates = _free_tracks(board, on)
    hit = [(i, t) for i, t in candidates if _distance(place, *_ends(t)) <= t.width / 2 + round(0.02 * UNITS)]
    if not hit:
        near = sorted(candidates, key=lambda entry: _distance(place, *_ends(entry[1])))[:5]
        listed = "; ".join(
            f"{board.net_name(t.net_index) or 'no net'} on {board.layer_name(t.layer)} from {board.at(*_ends(t)[0])} to {board.at(*_ends(t)[1])}"
            for _, t in near
        )
        raise EditError(f"No routed track passes through {at}{f' on {layer}' if layer else ''}. Nearest: {listed or 'none'}")
    if len({t.layer for _, t in hit}) > 1:
        raise EditError(f"Tracks on {', '.join(sorted(board.layer_name(t.layer) for _, t in hit))} pass through {at}; give the layer.")
    if len(hit) > 1 and not connected:
        raise EditError(f"{len(hit)} tracks meet at {at}. Give a point in the middle of the one you mean.")
    if not connected:
        return hit
    seed = hit[0][1]
    group = [entry for entry in candidates if entry[1].layer == seed.layer and entry[1].net_index == seed.net_index]
    stops = {(pad.x, pad.y) for pad in board.doc.pads} | {(via.x, via.y) for via in board.doc.vias}
    chain = {index: track for index, track in hit}
    frontier = [end for _, track in hit for end in _ends(track)]
    while frontier:
        end = frontier.pop()
        if end in stops:
            continue
        meeting = [(i, t) for i, t in group if end in _ends(t)]
        fresh = [(i, t) for i, t in meeting if i not in chain]
        # Where three or more meet, the track branches and the others belong to another connection.
        if len(meeting) != 2 or not fresh:
            continue
        index, track = fresh[0]
        chain[index] = track
        frontier += [other for other in _ends(track) if other != end]
    return sorted(chain.items())


def _keeps_no_table(board: Board, kind: str, first: int) -> None:
    """Refuse to remove a record that another table of the file points at by its number."""
    for entry in board.doc.extended_primitive_information:
        if entry.primitive_object_id.casefold() == kind and (entry.primitive_index or 0) >= first:
            raise EditError(f"This board keeps mask settings for single {kind}s, which this tool cannot keep in step. Remove it in Altium.")


def remove_copper(board: Board, at: str, kind: str, layer: str | None, connected: bool) -> BoardChange:
    doc = board.doc
    builder = _builder(board)
    if kind == "via":
        place = board.units(board.point(at))
        found = [(i, via) for i, via in enumerate(doc.vias) if math.dist(place, (via.x, via.y)) <= via.diameter / 2]
        if not found:
            raise EditError(f"There is no via at {at}.")
        index, via = min(found, key=lambda entry: math.dist(place, (entry[1].x, entry[1].y)))
        if via.component_index is not None:
            raise EditError("This via belongs to a footprint.")
        if doc.via_structure_links or via.via_structure_index is not None:
            raise EditError("This board keeps a structure for each via, which this tool cannot keep in step. Remove it in Altium.")
        _keeps_no_table(board, "via", index)
        builder._drop_record_guid_rows((PcbGuidType.VIA,), index, len(doc.vias))
        del doc.vias[index]
        _keep_dropped_rows(builder)
        builder._vias_dirty = True
        doc.mark_modified()
        where = board.at(via.x, via.y)
        return BoardChange(f"Removed the via on {board.net_name(via.net_index) or 'no net'} at {where}", {"at": where}, [REPOUR])
    tracks = _tracks_at(board, at, layer, connected)
    _keeps_no_table(board, "track", tracks[0][0])
    seed = tracks[0][1]
    ends = [board.at(*end) for _, track in tracks for end in _ends(track)]
    for index, _ in reversed(tracks):
        builder._drop_record_guid_rows((PcbGuidType.TRACK,), index, len(doc.tracks))
        del doc.tracks[index]
    _keep_dropped_rows(builder)
    doc.mark_modified()
    net = board.net_name(seed.net_index) or "no net"
    length = number(sum(math.dist(*_ends(track)) for _, track in tracks) / UNITS)
    details = {"net": net, "layer": board.layer_name(seed.layer), "segments": len(tracks), "length": length, "points": list(dict.fromkeys(ends))}
    return BoardChange(f"Removed {len(tracks)} track segments of {net} on {details['layer']} through {at}", details, [REPOUR])


def set_track_width(board: Board, at: str, width: float, layer: str | None, connected: bool) -> BoardChange:
    if not 0.01 <= width <= 20:
        raise EditError("The width is in mm, between 0.01 and 20.")
    _builder(board)
    tracks = _tracks_at(board, at, layer, connected)
    old = sorted({number(track.width / UNITS) for _, track in tracks})
    for _, track in tracks:
        track.width = round(width * UNITS)
        _clear_raw_cache(track)
    board.doc.mark_modified()
    seed = tracks[0][1]
    net = board.net_name(seed.net_index) or "no net"
    details = {"net": net, "layer": board.layer_name(seed.layer), "segments": len(tracks), "width": number(width), "was": old}
    return BoardChange(f"Set the width of {len(tracks)} track segments of {net} through {at} to {width:g} mm", details, [REPOUR])


# --- texts ---------------------------------------------------------------------------


def describe_text(board: Board, text) -> dict:
    details = {
        "text": text.text_content,
        "layer": board.layer_name(text.layer),
        "at": board.at(text.x, text.y),
        "height": number(text.height / UNITS),
        "rotation": number(text.rotation % 360),
    }
    if text.component_index is not None:
        details["of"] = board.doc.components[text.component_index].designator
        if text.is_designator or text.is_comment:
            details["shows"] = "designator" if text.is_designator else "comment"
    return details


def find_text(board: Board, text: str | None, at: str | None, of: str | None):
    """One text of the board, given by what it says, where it is, or the footprint whose designator it shows."""
    texts = board.doc.texts
    if of:
        index = board.component(of)
        found = [t for t in texts if t.component_index == index and t.is_designator]
        if not found:
            raise EditError(f"{of} has no designator text on the board.")
        return found[0]
    found = list(texts)
    if text is not None:
        found = [t for t in found if (t.text_content or "").strip().casefold() == text.strip().casefold()]
        if not found:
            similar = sorted({t.text_content for t in texts if text.strip().casefold() in (t.text_content or "").casefold()})[:20]
            raise EditError(f'No text "{text}" on the board. Similar: {", ".join(similar) or "none"}')
    if at:
        place = board.units(board.point(at))
        found = sorted(found, key=lambda t: math.dist(place, (t.x, t.y)))
        if text is None and math.dist(place, (found[0].x, found[0].y)) > 3 * UNITS:
            raise EditError(f"There is no text within 3 mm of {at}. Nearest: {describe_text(board, found[0])}")
        return found[0]
    if text is None:
        raise EditError("Say which text: what it says, where it is, or the footprint whose designator it is.")
    if len(found) > 1:
        places = ", ".join(f"{board.at(t.x, t.y)} on {board.layer_name(t.layer)}" for t in found[:20])
        raise EditError(f'{len(found)} texts say "{text}": at {places}. Give at as well.')
    return found[0]


def edit_text(
    board: Board, text: str | None, at: str | None, of: str | None,
    new_text: str | None, to: str | None, rotation: float | None, height: float | None,
) -> BoardChange:  # fmt: skip
    _builder(board)
    found = find_text(board, text, at, of)
    before = describe_text(board, found)
    if new_text is not None:
        if found.is_designator or found.is_comment or (found.text_content or "").startswith("."):
            raise EditError("This text shows a value of its footprint. Change that in the schematic, then call update_board.")
        if not new_text.strip():
            raise EditError("The new text is empty; use remove_text to remove it.")
        found.text_content = new_text
    if to:
        x, y = board.units(board.point(to))
        found.snap_point_x += x - found.x
        found.snap_point_y += y - found.y
        found.x, found.y = x, y
    if rotation is not None:
        found.rotation = float(rotation) % 360
    if height is not None:
        if not 0.1 <= height <= 100:
            raise EditError("The height is in mm, between 0.1 and 100.")
        # The lines of a stroke font keep their share of the height.
        found.stroke_width = round(found.stroke_width * height * UNITS / found.height)
        found.height = round(height * UNITS)
    after = describe_text(board, found)
    if after == before:
        raise EditError("Give what to change: new_text, to, rotation or height.")
    _clear_raw_cache(found)
    board.doc.mark_modified()
    changed = {key: [before[key], after[key]] for key in after if before[key] != after[key]}
    return BoardChange(f'Changed the text "{before["text"]}" at {before["at"]}', {"text": after, "changed": changed})


def add_text(board: Board, text: str, at: str, layer: str, height: float | None, rotation: float) -> BoardChange:
    if not text.strip():
        raise EditError("The text is empty.")
    doc = board.doc
    on = board.layer(layer)
    place = board.point(at)
    like = [t for t in doc.texts if t.component_index is None and t.layer == on] or [t for t in doc.texts if t.layer == on]
    template = like[0] if like else None
    if template is not None:
        # The style most texts of the layer have.
        style = board.common([(t.font_type, t.font_name, t.height, t.stroke_width) for t in like], None)
        template = next(t for t in like if (t.font_type, t.font_name, t.height, t.stroke_width) == style)
    size = round(height * UNITS) if height else (template.height if template else round(1.5 * UNITS))
    if not 0.1 * UNITS <= size <= 100 * UNITS:
        raise EditError("The height is in mm, between 0.1 and 100.")
    stroke = round(template.stroke_width * size / template.height) if template and template.height else round(size / 8)
    _builder(board)
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        doc.add_text(
            text=text, position_mils=board.mils(place), height_mils=size / 10000, layer=on, rotation_degrees=float(rotation) % 360,
            stroke_width_mils=max(stroke, 1) / 10000,
            font_kind=PcbTextKind.TRUETYPE if template and template.font_type == 1 else PcbTextKind.STROKE,
            font_name=(template.font_name if template else "") or "Arial",
            bold=bool(template and template.is_bold), italic=bool(template and template.is_italic),
            # Text on the bottom reads from below.
            is_mirrored=bool(template.is_mirrored) if template else on in (BOTTOM, 34),
        )  # fmt: skip
    return BoardChange(f'Added the text "{text}" on {board.layer_name(on)}', {"text": describe_text(board, doc.texts[-1])})


def remove_text(board: Board, text: str | None, at: str | None) -> BoardChange:
    builder = _builder(board)
    found = find_text(board, text, at, None)
    if found.component_index is not None:
        raise EditError(f"This text belongs to the footprint {board.doc.components[found.component_index].designator}.")
    details = describe_text(board, found)
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        board.doc.remove_text(found)
    _keep_dropped_rows(builder)
    return BoardChange(f'Removed the text "{details["text"]}" at {details["at"]}', {"text": details})


# --- update from the schematic ----------------------------------------------------------


def _unnamed(name: str, pin: str) -> bool:
    """The name Altium makes up for a net, here of a pin that connects to nothing."""
    ref, _, number_ = pin.partition(".")
    return name.casefold() == f"net{ref}_{number_}".casefold()


# What a footprint records about the library part it stands for.
_SOURCE = {
    "HEIGHT", "SOURCEFOOTPRINTLIBRARY", "SOURCECOMPONENTLIBRARY", "SOURCELIBREFERENCE", "SOURCEDESCRIPTION",
    "SOURCECOMPLIBIDENTIFIERKIND", "SOURCECOMPLIBRARYIDENTIFIER", "VAULTGUID", "ITEMGUID", "ITEMREVISIONGUID",
}  # fmt: skip


def _footprints(board: Board, libraries: list[Path]):
    """Finds the footprint of a name: on the board, where a part of that kind is placed, or in a library of the project."""
    doc = board.doc
    loose: dict[object, object] = {}
    loaded: list = []

    def lifted(index: int):
        """The footprint of one placed part, as a library of its own with the 3D model.

        The library lifts one footprint for each name, from the first part that has it. Those of one name can differ,
        in their 3D model for one, so it is told that the board has this part only.
        """
        name = doc.components[index].footprint
        doc._build_footprint_group_index = lambda: ([((name, ""), name, 1)], {(name, ""): [index]}, 1)
        try:
            with warnings.catch_warnings():
                warnings.simplefilter("ignore")
                library = doc._build_pcblib_with_builder(doc._extract_footprints())
        finally:
            del doc._build_footprint_group_index
        return library.footprints[0], library

    def find(name: str, twin: int | None = None):
        """twin: a placed footprint of the same part number, the best example there is."""
        example = twin
        if example is None:
            example = next((i for i, part in enumerate(doc.components) if part.footprint.casefold() == name.casefold()), None)
        key = name.casefold() if example is None else example
        if key in loose:
            return loose[key]
        found = None if example is None else lifted(example)
        if found is None:
            if not loaded:
                with warnings.catch_warnings():
                    warnings.simplefilter("ignore")
                    loaded.extend(AltiumPcbLib.from_file(path) for path in libraries)
            found = next(((f, lib) for lib in loaded for f in lib.footprints if f.name.casefold() == key), None)
        loose[key] = found
        return found

    return find


def update_board(board: Board, nets: Nets, docs: dict, libraries: list[Path]) -> BoardChange:
    """Bring the footprints and nets of the board in line with the schematic, as Altium's Update PCB Document does."""
    doc = board.doc
    builder = _builder(board)
    wanted: dict[str, tuple[str, object]] = {}
    for sheet, sheet_doc in docs.items():
        for part in sheet_doc.components:
            if name := designator(part):
                wanted.setdefault(name.casefold(), (sheet, part))
    placed = {part.designator.casefold(): index for index, part in enumerate(doc.components)}
    # The net of each pin. A pin that connects to nothing has none on the board, unless its net was given a name.
    pins_of_part: dict[str, dict[str, str | None]] = {}
    for name, pins in nets.nets:
        for pin in pins:
            ref, _, pad = pin.partition(".")
            pins_of_part.setdefault(ref.casefold(), {})[pad] = None if len(pins) == 1 and _unnamed(name, pin) else name

    known, existing = len(doc.nets), len(doc.components)
    # Footprints the schematic has and the board lacks, in a row to the right of the board.
    added, lacking, notes = [], [], []
    find = _footprints(board, libraries)
    left = board.size[0] + 5
    height = 0.0
    for key in sorted(wanted.keys() - placed.keys(), key=lambda k: (re.sub(r"\d+$", "", k), len(k), k)):
        sheet, part = wanted[key]
        name, pattern = designator(part), footprint_of(part)
        if key not in pins_of_part:
            continue  # Nothing electrical, such as a logo or a mounting hole drawn on the schematic.
        if not pattern:
            lacking.append(f"{name}: no footprint in the schematic")
            continue
        # A footprint that Altium placed for the same part number: the best example of what to place.
        source = str(part.design_item_id or part.lib_reference or "")
        twin = next(
            (
                index
                for index, other in enumerate(doc.components[:existing])
                if source and other.raw_record.get("SOURCELIBREFERENCE") == source and other.footprint.casefold() == pattern.casefold()
            ),
            None,
        )
        found = find(pattern, twin)
        if found is None:
            lacking.append(f"{name}: the footprint {pattern} is neither on the board nor in a library of the project")
            continue
        footprint, library = found
        pads = {pad.designator for pad in footprint.pads}
        if missing := sorted(pins_of_part[key].keys() - pads):
            lacking.append(f"{name}: the footprint {pattern} has no pad {', '.join(missing)}")
            continue
        pad_nets = {pad: net for pad, net in pins_of_part[key].items() if net}
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            doc.place_component(
                footprint, designator=name, position_mils=board.mils((left, height)), layer="TOP",
                comment_text=comment_of(part) or value_of(part) or "Comment", pad_nets=pad_nets, source_pcblib=library,
            )  # fmt: skip
        new = doc.components[-1]
        # What Altium matches a footprint to its schematic part by.
        new.raw_record["SOURCEUNIQUEID"] = "\\" + str(part.unique_id)
        new.raw_record["SOURCEDESIGNATOR"] = name
        new.raw_record["SOURCEHIERARCHICALPATH"] = sheet
        # Where the part comes from, which Altium compares when it updates the board itself.
        if twin is not None:
            new.raw_record.update({key: value for key, value in doc.components[twin].raw_record.items() if key in _SOURCE})
        else:
            described = {
                "SOURCELIBREFERENCE": source,
                "SOURCEDESCRIPTION": str(part.component_description or ""),
                "SOURCECOMPONENTLIBRARY": str(part.source_library_name or ""),
            }
            new.raw_record.update({key: value for key, value in described.items() if value and value != "*"})
        builder._components_dirty = True
        added.append({"designator": name, "footprint": pattern, "at": f"{left:g},{height:g}"})
        placed[key] = len(doc.components) - 1
        height += 6
        if height > max(board.size[1], 30):
            left, height = left + 12, 0.0

    # The net of each pad.
    names = {net.name.strip().casefold(): index for index, net in enumerate(doc.nets)}
    changed, nets_added, no_pad = [], [], []
    fresh = {entry["designator"].casefold() for entry in added}
    for key in sorted(pins_of_part.keys() & placed.keys()):
        index = placed[key]
        ref = doc.components[index].designator
        for pad_name, name in sorted(pins_of_part[key].items()):
            pads = [pad for pad in doc.pads if pad.component_index == index and pad.designator == pad_name and is_copper(pad)]
            if not pads:
                no_pad.append(f"{ref}.{pad_name}")
                continue
            target = None
            if name:
                if name.casefold() not in names:
                    with warnings.catch_warnings():
                        warnings.simplefilter("ignore")
                        doc.add_net(name)
                    names[name.casefold()] = len(doc.nets) - 1
                if names[name.casefold()] >= known:
                    nets_added.append(name)
                target = names[name.casefold()]
            for pad in pads:
                if pad.net_index != target:
                    if key not in fresh:
                        changed.append(f"{ref}.{pad_name}: {board.net_name(pad.net_index) or 'no net'} -> {board.net_name(target) or 'no net'}")
                    pad.net_index = target
                    _clear_raw_cache(pad)
    changed = list(dict.fromkeys(changed))
    nets_added = sorted(set(nets_added))
    doc.mark_modified()

    extra = sorted(part.designator for part in doc.components if part.designator.casefold() not in wanted)
    unused = sorted(net.name for index, net in enumerate(doc.nets) if not any(pad.net_index == index for pad in doc.pads))
    if not (added or changed or nets_added):
        details = {"only_on_the_board": extra, "not_added": lacking}
        raise EditError(f"The board has the footprints and nets of the schematic already. {({k: v for k, v in details.items() if v}) or ''}".strip())
    if added:
        notes.append("New footprints stand to the right of the board, 5 mm from its edge. Put them in place with move_footprint.")
    if changed:
        notes.append("Tracks keep the net they had. Where the net of a pad changed, its tracks now show up as short circuits: reroute them.")
    if extra:
        notes.append("Footprints that the schematic no longer has were left on the board; remove them in Altium.")
    notes.append(REPOUR)
    details = {
        "footprints_added": added,
        "not_added": lacking,
        "nets_added": nets_added,
        "pads_changed": [*changed[:60], f"and {len(changed) - 60} more"] if len(changed) > 60 else changed,
        "pins_without_a_pad": no_pad[:40],
        "only_on_the_board": extra[:60],
        "nets_without_pads": unused[:40],
    }
    summary = f"Updated the board from the schematic: {len(added)} footprints added, {len(changed)} pads changed net"
    return BoardChange(summary, {key: value for key, value in details.items() if value}, notes, shorts_allowed=True)


def net_summary(board: Board, name: str) -> dict:
    """The pads, tracks and vias of a net."""
    doc = board.doc
    index = board.net(name)
    pads = {
        f"{doc.components[pad.component_index].designator}.{pad.designator}": {
            "at": board.at(pad.x, pad.y),
            "layer": board.layer_name(pad.layer),
        }
        for pad in doc.pads
        if pad.net_index == index and pad.component_index is not None and is_copper(pad)
    }
    tracks = [track for _, track in _free_tracks(board, net=index)]
    by_layer = Counter()
    for track in tracks:
        by_layer[board.layer_name(track.layer)] += math.dist(*_ends(track)) / UNITS
    return {
        "net": board.net_name(index),
        "pads": pads,
        "track_length": {layer: number(length) for layer, length in by_layer.items()},
        "track_widths": sorted({number(track.width / UNITS) for track in tracks}),
        "vias": [board.at(via.x, via.y) for via in doc.vias if via.net_index == index][:200],
        "polygon_pours": [polygon.name for polygon in doc.polygons if polygon.net == index],
    }
