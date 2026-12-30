import unittest
from collections import Counter

from altium_monkey.altium_ole import AltiumOleFile
from altium_monkey.altium_pcb_enums import PcbGuidType
from altium_monkey.altium_pcbdoc_builder import PcbDocPrimitiveGuidsData
from test_edits import EditTest, contents

from altium_editor import EditError, board_edits, edits
from altium_editor.board import BOTTOM, TOP, Board, problems


class BoardTest(EditTest):
    def setUp(self):
        super().setUp()
        self.start()

    def board(self) -> Board:
        return Board(self.copy.board_file())

    def edit(self, make):
        return self.copy.apply_board(make)

    def pads(self, ref: str) -> dict[str, tuple[float, float]]:
        board = self.board()
        return {pad.designator: board.mm(pad.x, pad.y) for pad in board.pads_of(board.component(ref))}

    def problems(self) -> list[str]:
        return [problem.text for problem in problems(self.board())]


def guid_rows(board: Board) -> dict[str, int]:
    """How many rows the table of GUIDs has for each kind of record, next to how many records there are."""
    table = PcbDocPrimitiveGuidsData.from_bytes(AltiumOleFile(str(board.path)).openstream(["PrimitiveGuids", "Data"]))
    rows = Counter(record.type_id for record in table.records)
    kinds = {"tracks": PcbGuidType.TRACK, "vias": PcbGuidType.VIA, "texts": PcbGuidType.TEXT, "pads": PcbGuidType.PAD}
    return {name: (rows[kind], len(getattr(board.doc, name))) for name, kind in kinds.items()}


class ReadTest(BoardTest):
    def test_places_are_in_mm_from_the_corner_of_the_outline(self):
        board = self.board()
        self.assertEqual(board.size, (50.8, 38.1))
        self.assertEqual(board.describe(board.component("r2")), {
            "designator": "R2", "footprint": "RES0603", "side": "top", "at": "25.4,12.7", "rotation": 90.0,
        })  # fmt: skip
        self.assertEqual(self.pads("R2"), {"1": (25.4, 11.938), "2": (25.4, 13.462)})
        self.assertEqual(board.net_name(board.pad("U1.2").net_index), "NetR1_1")
        self.assertEqual(board.layer("top layer"), TOP)
        with self.assertRaisesRegex(EditError, "Similar: R1, R12, R2, R3"):
            board.component("R7")

    def test_the_rules_find_what_is_not_routed(self):
        self.assertEqual(self.problems(), ["3V3: R1.2 and R2.2 are not connected (6.90 mm apart)"])


class MoveTest(BoardTest):
    def test_moves_a_footprint_with_everything_it_holds(self):
        before = self.board()
        tracks = [t for t in before.doc.tracks if t.component_index == before.component("R3")]
        done = self.edit(lambda board: board_edits.move_footprint(board, "R3", None, "2.54,-1.27", None, None))
        self.assertEqual(done["footprint"]["at"], "38.1,11.43")
        self.assertEqual(done["pads"], {"R3.1": "37.338,11.43", "R3.2": "38.862,11.43"})
        self.assertEqual(done["board_check"], "no new problems")
        after = self.board()
        moved = [t for t in after.doc.tracks if t.component_index == after.component("R3")]
        self.assertEqual([(t.start_x + 1000000, t.start_y - 500000) for t in tracks], [(t.start_x, t.start_y) for t in moved])
        # Everything else is where it was.
        self.assertEqual(self.pads("R12"), {"1": (36.322, 20.32), "2": (34.798, 20.32)})
        self.copy.undo()
        self.assertEqual(contents(self.copy.folder), self.original)

    def test_turns_it_around_its_origin(self):
        self.edit(lambda board: board_edits.move_footprint(board, "R3", "40,10", None, 90, None))
        self.assertEqual(self.pads("R3"), {"1": (40.0, 9.238), "2": (40.0, 10.762)})
        with self.assertRaisesRegex(EditError, "there already"):
            self.edit(lambda board: board_edits.move_footprint(board, "R3", "40,10", None, 90, None))

    def test_flips_it_to_the_other_side_and_back(self):
        first = self.board()
        was = [(t.start_x, t.start_y, t.end_x, t.end_y, t.layer) for t in first.doc.tracks if t.component_index == 3]
        done = self.edit(lambda board: board_edits.move_footprint(board, "R3", None, None, None, "bottom"))
        self.assertEqual((done["footprint"]["side"], done["footprint"]["rotation"]), ("bottom", 180.0))
        # Seen from the top, left and right have changed places.
        self.assertEqual(self.pads("R3"), {"1": (36.322, 12.7), "2": (34.798, 12.7)})
        board = self.board()
        index = board.component("R3")
        self.assertEqual({pad.layer for pad in board.pads_of(index)}, {BOTTOM})
        self.assertEqual({board.layer_name(t.layer) for t in board.doc.tracks if t.component_index == index}, {"BOTTOMOVERLAY"})
        self.assertTrue(all(t.is_mirrored for t in board.doc.texts if t.component_index == index))
        self.edit(lambda board: board_edits.move_footprint(board, "R3", None, None, None, "top"))
        board = self.board()
        self.assertEqual([(t.start_x, t.start_y, t.end_x, t.end_y, t.layer) for t in board.doc.tracks if t.component_index == 3], was)
        self.assertEqual(self.pads("R3"), {"1": (34.798, 12.7), "2": (36.322, 12.7)})

    def test_says_which_connections_a_move_breaks_and_refuses_a_short(self):
        done = self.edit(lambda board: board_edits.move_footprint(board, "R12", None, "5,5", None, None))
        self.assertEqual(done["board_check"]["unrouted"]["now"], 2)
        self.assertIn("R12.2", done["board_check"]["unrouted"]["new"][0])
        state = contents(self.copy.folder)
        # Onto R1, whose pads are on other nets.
        with self.assertRaisesRegex(EditError, "Nothing was changed: it would make a short circuit"):
            self.edit(lambda board: board_edits.move_footprint(board, "R2", "25.4,20.32", None, None, None))
        self.assertEqual(contents(self.copy.folder), state)
        self.assertEqual(len(self.copy.steps), 1)


class RouteTest(BoardTest):
    def route(self):
        points = ["R2.2", "25.4,16.51", "27.94,16.51", "27.94,20.32"]
        return self.edit(lambda board: board_edits.add_track(board, points, None, None, None))

    def test_routes_a_track_and_takes_net_layer_and_width_from_what_is_there(self):
        done = self.route()
        self.assertEqual((done["net"], done["layer"], done["width"], done["length"]), ("3V3", "TOP", 0.254, 9.398))
        self.assertEqual(done["board_check"], {"unrouted": {"now": 0, "solved": 1}})
        self.assertEqual(self.problems(), [])
        self.assertEqual(len(self.board().doc.tracks), len(Board(self.folder / "Board.PcbDoc").doc.tracks) + 3)

    def test_refuses_a_track_that_shorts_two_nets(self):
        with self.assertRaisesRegex(EditError, r"short circuit. R1\.\d touches a track of GND"):
            self.edit(lambda board: board_edits.add_track(board, ["23,20.32", "28,20.32"], "top", "GND", None))
        self.assertEqual(contents(self.copy.folder), self.original)
        with self.assertRaisesRegex(EditError, "R1.1 is on NetR1_1, not on GND"):
            self.edit(lambda board: board_edits.add_track(board, ["R1.1", "23,25"], None, "GND", None))
        with self.assertRaisesRegex(EditError, "Give the net"):
            self.edit(lambda board: board_edits.add_track(board, ["40,30", "45,30"], "TOP", None, None))

    def test_adds_a_via_at_the_end_of_a_track(self):
        self.edit(lambda board: board_edits.add_track(board, ["R2.2", "25.4,16.51"], None, None, None))
        done = self.edit(lambda board: board_edits.add_via(board, "25.4,16.51", None, None, None, None))
        # The size of the via that the board has already.
        self.assertEqual((done["net"], done["diameter"], done["hole"], done["layers"]), ("3V3", 0.61, 0.305, ["TOP", "BOTTOM"]))
        board = self.board()
        self.assertEqual([board.net_name(via.net_index) for via in board.doc.vias], ["GND", "3V3"])
        with self.assertRaisesRegex(EditError, "a via at 25.4,16.51 already"):
            self.edit(lambda board: board_edits.add_via(board, "25.4,16.51", None, None, None, None))

    def test_removes_a_track_up_to_the_pads_it_connects(self):
        done = self.edit(lambda board: board_edits.remove_copper(board, "7.62,22", "track", None, True))
        self.assertEqual((done["net"], done["segments"]), ("NetR1_1", 4))
        self.assertEqual(done["board_check"]["unrouted"]["new"], ["NetR1_1: U1.2 and R1.1 are not connected (14.48 mm apart)"])
        self.copy.undo()
        done = self.edit(lambda board: board_edits.remove_copper(board, "7.62,22", "track", "TOP", False))
        self.assertEqual(done["segments"], 1)
        with self.assertRaisesRegex(EditError, "No routed track passes through 40,30. Nearest: 3V3 on TOP"):
            self.edit(lambda board: board_edits.remove_copper(board, "40,30", "track", None, False))
        # The silkscreen of a footprint is not a routed track.
        with self.assertRaisesRegex(EditError, "No routed track"):
            self.edit(lambda board: board_edits.remove_copper(board, "25.4,21.082", "track", None, False))

    def test_removes_a_via(self):
        done = self.edit(lambda board: board_edits.remove_copper(board, "25.4,10.16", "via", None, False))
        self.assertEqual(done["done"], "Removed the via on GND at 25.4,10.16")
        self.assertEqual(self.board().doc.vias, [])

    def test_what_is_removed_leaves_no_row_behind_in_the_other_tables_of_the_file(self):
        self.edit(lambda board: board_edits.remove_copper(board, "7.62,22", "track", None, True))
        self.edit(lambda board: board_edits.remove_copper(board, "25.4,10.16", "via", None, False))
        self.edit(lambda board: board_edits.remove_text(board, "BOARD", None))
        self.edit(lambda board: board_edits.add_track(board, ["R2.2", "25.4,16.51"], None, None, None))
        for kind, (rows, records) in guid_rows(self.board()).items():
            self.assertEqual(rows, records, kind)

    def test_changes_the_width_of_a_whole_track(self):
        done = self.edit(lambda board: board_edits.set_track_width(board, "7.62,22", 0.4, None, True))
        self.assertEqual((done["segments"], done["was"]), (4, [0.254]))
        board = self.board()
        widths = sorted(board.mm(board.corner[0] + t.width, 0)[0] for t in board.doc.tracks if t.component_index is None)
        self.assertEqual(widths, [0.254, 0.254, 0.4, 0.4, 0.4, 0.4])


class TextTest(BoardTest):
    def texts(self) -> list[str]:
        return [text.text_content for text in self.board().doc.texts if text.component_index is None]

    def test_adds_changes_and_removes_a_text(self):
        done = self.edit(lambda board: board_edits.add_text(board, "REV A", "5,30", "top overlay", None, 0))
        # In the size of the text that is on the layer already.
        self.assertEqual(done["text"], {"text": "REV A", "layer": "TOPOVERLAY", "at": "5,30", "height": 1.524, "rotation": 0.0})
        done = self.edit(lambda board: board_edits.edit_text(board, "rev a", None, None, "REV B", "6,31", 90, 2))
        self.assertEqual(done["changed"], {"text": ["REV A", "REV B"], "at": ["5,30", "6,31"], "height": [1.524, 2.0], "rotation": [0.0, 90.0]})
        self.assertEqual(self.texts(), ["BOARD", "REV B"])
        self.edit(lambda board: board_edits.remove_text(board, "BOARD", None))
        self.assertEqual(self.texts(), ["REV B"])
        with self.assertRaisesRegex(EditError, 'No text "BOARD"'):
            self.edit(lambda board: board_edits.remove_text(board, "BOARD", None))

    def test_moves_a_designator_but_does_not_rename_it(self):
        done = self.edit(lambda board: board_edits.edit_text(board, None, None, "R1", None, "25,23", None, None))
        self.assertEqual((done["text"]["text"], done["text"]["at"], done["text"]["of"]), ("R1", "25,23", "R1"))
        with self.assertRaisesRegex(EditError, "Change that in the schematic"):
            self.edit(lambda board: board_edits.edit_text(board, None, None, "R1", "R9", None, None, None))
        with self.assertRaisesRegex(EditError, "belongs to the footprint R1"):
            self.edit(lambda board: board_edits.remove_text(board, "R1", "25,23"))


class UpdateTest(BoardTest):
    def update(self):
        return self.edit(lambda board: board_edits.update_board(board, self.copy.nets(), self.copy.docs(), self.copy.libraries()))

    def test_a_board_in_step_with_the_schematic_needs_nothing(self):
        with self.assertRaisesRegex(EditError, "has the footprints and nets of the schematic already"):
            self.update()
        self.assertEqual(self.copy.steps, [])

    def test_brings_a_new_part_and_its_nets_to_the_board(self):
        self.pull("U1", "PA0", "3V3", "10k")
        done = self.update()
        self.assertEqual(done["footprints_added"], [{"designator": "R13", "footprint": "RES0603", "at": "55.8,0"}])
        self.assertEqual(done["nets_added"], ["NetR13_1"])
        self.assertEqual(done["pads_changed"], ["U1.1: no net -> NetR13_1"])
        self.assertEqual(done["board_check"]["unrouted"]["now"], 3)
        board = self.board()
        index = board.component("R13")
        self.assertEqual({pad.designator: board.net_name(pad.net_index) for pad in board.pads_of(index)}, {"1": "NetR13_1", "2": "3V3"})
        self.assertEqual(board.describe(index)["at"], "55.8,0")
        self.assertEqual(board.net_name(board.pad("U1.1").net_index), "NetR13_1")
        # What the board says is now what the schematic says.
        pads = {
            f"{board.doc.components[pad.component_index].designator}.{pad.designator}": board.net_name(pad.net_index)
            for pad in board.doc.pads
        }
        for name, pins in self.copy.nets().nets:
            for pin in pins:
                self.assertEqual(pads[pin], None if len(pins) == 1 and name.startswith("Net") else name, pin)
        with self.assertRaisesRegex(EditError, "already"):
            self.update()
        # The new footprint can be put in place and routed like any other.
        self.edit(lambda board: board_edits.move_footprint(board, "R13", "5.842,29.972", None, None, None))
        # Between the two rows of pads of U1, and around the track of NetR1_1.
        way = ["U1.1", "12.7,21.59", "12.7,17.78", "5.08,17.78", "R13.1"]
        done = self.edit(lambda board: board_edits.add_track(board, way, None, None, None))
        self.assertEqual(done["board_check"], {"unrouted": {"now": 2, "solved": 1}})

    def test_a_new_footprint_is_like_the_one_placed_for_the_same_part_number(self):
        self.copy.apply(lambda docs: edits.add_part(docs, self.copy.file_of, "R3", "Other", "300,500", None, None))
        done = self.update()
        self.assertEqual([entry["designator"] for entry in done["footprints_added"]], ["R13"])
        board = self.board()
        new, like, first = (board.component(name) for name in ("R13", "R3", "R1"))
        outline = lambda index: {track.width for track in board.doc.tracks if track.component_index == index}  # noqa: E731
        self.assertEqual(outline(new), outline(like))
        self.assertNotEqual(outline(new), outline(first))
        record = board.doc.components[new].raw_record
        self.assertEqual((record["SOURCELIBREFERENCE"], record["SOURCEDESCRIPTION"]), ("RES-4.7k", "Resistor of 4.7k"))
        self.assertEqual(record["SOURCEDESIGNATOR"], "R13")
        self.assertEqual({pad.net_index for pad in board.pads_of(new)}, {board.pads_of(like)[0].net_index})

    def test_a_pad_follows_its_pin_to_another_net(self):
        self.copy.apply(lambda docs: edits.add_net_name(docs, "GND", "R3.1", None, None))
        done = self.update()
        self.assertEqual(done["pads_changed"], ["R3.1: no net -> GND"])
        self.assertNotIn("footprints_added", done)

    def test_writes_the_board_back_with_the_sheets(self):
        self.pull("U1", "PA0", "3V3", "10k")
        self.update()
        plan = self.copy.plan_write_back()
        self.assertEqual(plan["files"], ["Main.SchDoc", "Board.PcbDoc"])
        written, backup = self.copy.write_back(plan["code"])
        self.assertEqual(contents(self.folder), contents(self.copy.folder))
        self.assertEqual(contents(backup), {name: self.original[name] for name in written})
        self.assertEqual(len(Board(self.folder / "Board.PcbDoc").doc.components), 6)

    def tearDown(self):
        """One of these tests changes the original, on purpose."""


if __name__ == "__main__":
    unittest.main()
