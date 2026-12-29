"""What is drawn where on a sheet: finds room for a part and a way for a wire."""

from __future__ import annotations

import heapq
import io
import math
from collections.abc import Callable, Iterable, Iterator

import numpy as np
from altium_monkey import AltiumSchDoc, SchPaintPngOptions
from PIL import Image

from .parts import Point, pins_of

STEP = 10  # Altium's usual grid, 100 mil
CLEAR = 5  # keep this far away from anything drawn
BEND = 25
CROSSING = 150
CLOSE = 5  # for each step right next to something, where there is a wider way
_SIDES = ((1, 0), (0, 1), (-1, 0), (0, -1))


def sheet_size(doc: AltiumSchDoc) -> tuple[int, int]:
    width, height = doc.sheet.get_sheet_size_units()
    return math.ceil(width), math.ceil(height)


def picture(
    doc: AltiumSchDoc,
    scale: float = 1,
    parameters: dict[str, str] | None = None,
    box: tuple[int, int, int, int] | None = None,
) -> Image.Image:
    """The sheet, or the box x1, y1, x2, y2 of it, with this many pixels for each unit."""
    width, height = sheet_size(doc)
    x1, y1, x2, y2 = box or (0, 0, width, height)
    options = SchPaintPngOptions(
        viewport_mil=(x1 * 10, y1 * 10, x2 * 10, y2 * 10),
        width_px=round((x2 - x1) * scale),
        height_px=round((y2 - y1) * scale),
    )
    return Image.open(io.BytesIO(doc.to_paint_png(project_parameters=parameters, png_options=options))).convert("RGB")


def _pixels(doc: AltiumSchDoc) -> np.ndarray:
    """One pixel for each unit, indexed [y, x] with y upwards. Without the embedded images."""
    # The library decodes those in Python, which takes seconds; only their outline matters here.
    images = {id(image) for image in doc.images}
    everything = doc._objects
    doc._objects = type(everything)([item for item in everything if id(item) not in images])
    try:
        return np.asarray(picture(doc)).astype(np.int16)[::-1]
    finally:
        doc._objects = everything


def _edges(pixels: np.ndarray) -> np.ndarray:
    """Where the colour changes. A plain coloured background is free space, whatever its colour."""
    result = np.zeros(pixels.shape[:2], bool)
    across = np.abs(np.diff(pixels, axis=1)).max(axis=2) > 12
    along = np.abs(np.diff(pixels, axis=0)).max(axis=2) > 12
    result[:, 1:] |= across
    result[:, :-1] |= across
    result[1:, :] |= along
    result[:-1, :] |= along
    return result


def _grow(mask: np.ndarray, by: int) -> np.ndarray:
    for axis in (0, 1):
        grown = mask.copy()
        for shift in range(1, by + 1):
            moved = np.roll(mask, shift, axis)
            back = np.roll(mask, -shift, axis)
            # np.roll wraps around the edge of the sheet.
            edge = [slice(None)] * 2
            edge[axis] = slice(0, shift)
            moved[tuple(edge)] = False
            edge[axis] = slice(-shift, None)
            back[tuple(edge)] = False
            grown |= moved | back
        mask = grown
    return mask


def ink_of(doc: AltiumSchDoc, draw: Callable[[], object]) -> tuple[np.ndarray, object]:
    """The pixels that drawing something changes on a sheet, and what the drawing returned."""
    before = _pixels(doc)
    result = draw()
    return (np.abs(before - _pixels(doc)) > 12).any(axis=2), result


def segments(doc: AltiumSchDoc) -> Iterator[tuple[Point, Point]]:
    for wire in doc.wires:
        points = [(p.x, p.y) for p in wire.points]
        yield from zip(points, points[1:], strict=False)


def on_segment(p: Point, a: Point, b: Point) -> bool:
    cross = (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0])
    return cross == 0 and min(a[0], b[0]) <= p[0] <= max(a[0], b[0]) and min(a[1], b[1]) <= p[1] <= max(a[1], b[1])


def wires_at(doc: AltiumSchDoc, point: Point) -> list:
    def passes(wire) -> bool:
        points = [(p.x, p.y) for p in wire.points]
        return any(on_segment(point, a, b) for a, b in zip(points, points[1:], strict=False))

    return [wire for wire in doc.wires if passes(wire)]


def wires_from(doc: AltiumSchDoc, start: Point) -> list:
    """The wires connected to a point by drawing alone, not through net names."""
    # Wires connect where one of them ends or where there is a junction, not where they merely cross.
    meeting = {(j.location.x, j.location.y) for j in doc.junctions}
    for wire in doc.wires:
        meeting |= {(wire.points[0].x, wire.points[0].y), (wire.points[-1].x, wire.points[-1].y)}
    groups = [wires_at(doc, point) for point in meeting]
    found = {id(wire): wire for wire in wires_at(doc, start)}
    grew = True
    while grew:
        grew = False
        for group in groups:
            if any(id(wire) in found for wire in group):
                for wire in group:
                    grew |= id(wire) not in found
                    found[id(wire)] = wire
    return list(found.values())


def points_on(wires: Iterable, start: Point = (0, 0), step: int = 1) -> set[Point]:
    """The points on the level and upright parts of wires that are whole steps away from a start."""
    result = set()
    for wire in wires:
        corners = [(p.x, p.y) for p in wire.points]
        for (x1, y1), (x2, y2) in zip(corners, corners[1:], strict=False):
            if x1 == x2 and (x1 - start[0]) % step == 0:
                low = min(y1, y2)
                result |= {(x1, y) for y in range(low + (start[1] - low) % step, max(y1, y2) + 1, step)}
            elif y1 == y2 and (y1 - start[1]) % step == 0:
                low = min(x1, x2)
                result |= {(x, y1) for x in range(low + (start[0] - low) % step, max(x1, x2) + 1, step)}
    return result


class Space:
    def __init__(self, doc: AltiumSchDoc):
        self.doc = doc
        self.width, self.height = sheet_size(doc)
        self._before = _pixels(doc)
        self.ink = _edges(self._before)
        solid = np.zeros_like(self.ink)
        boxes = [part.display_body_bounds_mils() for part in doc.components]
        boxes += [image.bounds_mils for image in doc.images]
        for box in filter(None, boxes):
            self._fill(solid, box.x1_mils / 10, box.y1_mils / 10, box.x2_mils / 10, box.y2_mils / 10)
        for symbol in doc.sheet_symbols:
            x, y = symbol.location.x, symbol.location.y
            self._fill(solid, x, y - symbol.y_size, x + symbol.x_size, y)
        self.hot: set[Point] = {(p.x, p.y) for wire in doc.wires for p in wire.points}
        self.hot |= {(j.location.x, j.location.y) for j in doc.junctions}
        self.hot |= {(o.location.x, o.location.y) for group in (doc.power_ports, doc.net_labels, doc.ports) for o in group}
        for part in doc.components:
            for pin in pins_of(part):
                spot = pin.get_hot_spot()
                self.hot.add((spot.x, spot.y))
                # A hidden pin is not in the picture, but it does connect.
                solid[max(spot.y, 0) : spot.y + 1, max(spot.x, 0) : spot.x + 1] = True
        margin = 20  # the frame with the zone letters
        frame = np.ones_like(self.ink)
        frame[margin:-margin, margin:-margin] = False
        self.taken = self.ink | solid | frame
        self._near = _grow(self.taken, CLEAR)
        self._close = _grow(self._near, CLEAR + 2)
        # Sums over rectangles, to test a large area at once.
        self._sums = np.pad(self.taken.astype(np.int64).cumsum(0).cumsum(1), ((1, 0), (1, 0)))
        self._level: set[Point] = set()
        self._upright: set[Point] = set()
        for a, b in segments(doc):
            if a[1] == b[1]:
                self._level |= {(x, a[1]) for x in range(min(a[0], b[0]) + 1, max(a[0], b[0]))}
            elif a[0] == b[0]:
                self._upright |= {(a[0], y) for y in range(min(a[1], b[1]) + 1, max(a[1], b[1]))}

    @staticmethod
    def _fill(mask: np.ndarray, x1: float, y1: float, x2: float, y2: float) -> None:
        mask[max(int(y1), 0) : max(math.ceil(y2) + 1, 0), max(int(x1), 0) : max(math.ceil(x2) + 1, 0)] = True

    def is_empty(self, x1: int, y1: int, x2: int, y2: int) -> bool:
        if x1 < 0 or y1 < 0 or x2 >= self.width or y2 >= self.height:
            return False
        s = self._sums
        return not s[y2 + 1, x2 + 1] - s[y1, x2 + 1] - s[y2 + 1, x1] + s[y1, x1]

    def overlapped(self, doc: AltiumSchDoc, around: Point) -> bool:
        """Whether what was added to the sheet since touches what was there, except where it is attached."""
        added = (np.abs(self._before - _pixels(doc)) > 12).any(axis=2)
        x, y = around
        # Including the wire or pin that it sits on.
        added[max(y - 3, 0) : y + 4, :] = False
        added[:, max(x - 3, 0) : x + 4] = False
        return bool((added & self.taken).any())

    def _inside(self, p: Point) -> bool:
        return 0 <= p[0] < self.width and 0 <= p[1] < self.height

    def free(self, p: Point) -> bool:
        return self._inside(p) and not self._near[p[1], p[0]]

    def _crossable(self, p: Point, side: Point) -> bool:
        """Whether a wire going this way can cross another one here without touching anything else."""
        x, y = p
        if not (CLEAR < x < self.width - CLEAR and CLEAR < y < self.height - CLEAR):
            return False
        over, along = (self._upright, self._level) if side[0] else (self._level, self._upright)
        if p not in over or p in along:
            return False
        if any(abs(x - h[0]) < STEP and abs(y - h[1]) < STEP for h in self.hot):
            return False
        around = self.taken[y - CLEAR : y + CLEAR + 1, x - CLEAR : x + CLEAR + 1].copy()
        if side[0]:
            around[:, CLEAR - 2 : CLEAR + 3] = False
        else:
            around[CLEAR - 2 : CLEAR + 3, :] = False
        return not around.any()

    def explore(
        self,
        starts: Iterable[Point],
        goals: Iterable[Point] = (),
        blocked: Callable[[Point], bool] = lambda p: False,
        limit: int = 6000,
    ) -> tuple[dict[Point, int], list[Point] | None]:
        """How costly each point is to reach, and the way to the first goal: short, with few bends."""
        starts, goals = set(starts), set(goals)
        queue: list[tuple[int, Point, int]] = [(0, start, -1) for start in sorted(starts)]
        best: dict[tuple[Point, int], int] = {(start, -1): 0 for start in starts}
        came: dict[tuple[Point, int], tuple[Point, int]] = {}
        reached: dict[Point, int] = {}
        heapq.heapify(queue)
        while queue:
            cost, point, heading = heapq.heappop(queue)
            state = (point, heading)
            if cost > best[state] or cost > limit:
                continue
            reached.setdefault(point, cost)
            if point in goals:
                return reached, self._trace(state, came)
            for turn, side in enumerate(_SIDES):
                if heading >= 0 and (turn - heading) % 4 == 2:
                    continue
                crossing = heading >= 0 and not self.free(point) and point not in starts
                if crossing and turn != heading:
                    continue  # straight across, or the wires would share a corner
                near = (point[0] + side[0] * STEP, point[1] + side[1] * STEP)
                if near in starts or not self._inside(near) or blocked(near):
                    continue
                extra = 0
                if self._close[near[1], near[0]]:
                    extra = CLOSE
                if near not in goals and not self.free(near):
                    if not self._crossable(near, side):
                        continue
                    extra += CROSSING
                total = cost + STEP + extra + (BEND if heading not in (-1, turn) else 0)
                if total < best.get((near, turn), 1 << 30):
                    best[near, turn] = total
                    came[near, turn] = state
                    heapq.heappush(queue, (total, near, turn))
        return reached, None

    @staticmethod
    def _trace(state: tuple[Point, int], came: dict) -> list[Point]:
        path = [state[0]]
        while state in came:
            state = came[state]
            path.append(state[0])
        path.reverse()
        # Only the corners are part of the wire.
        return [
            p
            for i, p in enumerate(path)
            if i in (0, len(path) - 1)
            or (path[i - 1][0] - p[0], path[i - 1][1] - p[1]) != (p[0] - path[i + 1][0], p[1] - path[i + 1][1])
        ]
