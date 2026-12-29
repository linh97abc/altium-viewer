import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from altium_monkey import AltiumSchDoc
from project import make_project, wire

from altium_editor import EditError, edits
from altium_editor.copy import WorkingCopy
from altium_editor.nets import Nets, diff
from altium_editor.parts import designator, parameters, same_value


def contents(folder: Path) -> dict[str, bytes]:
    return {p.name: p.read_bytes() for p in folder.iterdir() if p.is_file()}


class EditTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.folder = Path(temporary.name).resolve() / "board"
        self.project = make_project(self.folder)
        self.original = contents(self.folder)

    def tearDown(self):
        self.assertEqual(contents(self.folder), self.original, "the original project must never change")

    def start(self) -> WorkingCopy:
        self.copy, _ = WorkingCopy.start(self.project)
        return self.copy

    def pull(self, *args):
        value, like = (*args[3:], None, None)[:2]
        return self.copy.apply(lambda docs: edits.pull_pin(docs, self.copy.file_of, *args[:3], value, like))

    def net(self, pin: str) -> tuple[str, list[str]]:
        name, pins = self.copy.nets().of(pin)
        return name, sorted(pins)


class WorkingCopyTest(EditTest):
    def test_copies_the_project_and_continues_with_the_copy(self):
        copy = self.start()
        self.assertEqual(copy.folder, self.folder.with_name("board-edit"))
        self.assertEqual(contents(copy.folder), self.original)
        self.pull("U1", "PA0", "3V3", "10k")
        again, notes = WorkingCopy.start(self.project)
        self.assertEqual(len(again.steps), 1)
        self.assertIn("1 edits", notes[0])
        # Giving the copy itself does not make a copy of the copy.
        self.assertEqual(WorkingCopy.start(copy.project)[0].folder, copy.folder)

    def test_leaves_other_folders_alone(self):
        taken = self.folder.with_name("board-edit")
        taken.mkdir()
        (taken / "notes.txt").write_text("mine")
        with self.assertRaisesRegex(EditError, "not a working copy"):
            WorkingCopy.start(self.project)
        self.assertEqual(contents(taken), {"notes.txt": b"mine"})
        for inside in (self.folder, self.folder / "copy", self.folder.parent):
            with self.assertRaisesRegex(EditError, "overlaps"):
                WorkingCopy.start(self.project, inside)

    def test_undo_restores_every_byte(self):
        copy = self.start()
        self.pull("U1", "PA0", "3V3", "10k")
        first = contents(copy.folder)
        self.pull("U1", "PA2", "GND", "10k")
        copy.undo()
        self.assertEqual(contents(copy.folder), first)
        copy.undo()
        self.assertEqual(contents(copy.folder), self.original)
        with self.assertRaisesRegex(EditError, "nothing to undo"):
            copy.undo()

    def test_an_edit_that_fails_changes_nothing(self):
        copy = self.start()

        def shorted(docs):
            wire(docs["Main"], (420, 480), (420, 430))
            return edits.Change("Short", ["Main"], lambda before, after: "shorted")

        with self.assertRaisesRegex(EditError, "Nothing was changed: shorted"):
            copy.apply(shorted)
        self.assertEqual(contents(copy.folder), self.original)
        self.assertEqual(copy.steps, [])
        # The sheets in memory have to be the old ones too.
        self.assertEqual(len(copy.docs()["Main"].wires), 1)


class WriteBackTest(EditTest):
    def tearDown(self):
        """Here the original does change."""

    def backups(self) -> list[Path]:
        return sorted(self.folder.parent.glob("board-backup-*"))

    def test_replaces_only_the_changed_sheets_and_keeps_the_old_ones(self):
        copy = self.start()
        self.pull("U1", "PA0", "3V3", "10k")
        plan = copy.plan_write_back()
        self.assertEqual(plan["sheets"], ["Main.SchDoc"])
        self.assertEqual(contents(self.folder), self.original)
        _, backup = copy.write_back(plan["code"])
        self.assertEqual(contents(self.folder), contents(copy.folder))
        self.assertEqual(contents(backup), {"Main.SchDoc": self.original["Main.SchDoc"]})
        self.assertEqual(sorted(Nets.read(self.project).of("U1.1")[1]), ["R13.1", "U1.1"])
        self.assertEqual(copy.changed_sources(), [])
        with self.assertRaisesRegex(EditError, "nothing to write"):
            copy.plan_write_back()
        # Taking the edit back afterwards works the same way.
        copy.undo()
        copy.write_back(copy.plan_write_back()["code"])
        self.assertEqual(contents(self.folder), self.original)
        self.assertEqual(len(self.backups()), 2)

    def test_refuses_when_the_original_has_changed(self):
        copy = self.start()
        self.pull("U1", "PA0", "3V3", "10k")
        code = copy.plan_write_back()["code"]
        for name in ("Main.SchDoc", "Other.SchDoc"):
            with self.subTest(name):
                (self.folder / name).write_bytes(self.original[name] + b"mine")
                changed = contents(self.folder)
                with self.assertRaisesRegex(EditError, f"original has changed.*{name}"):
                    copy.write_back(code)
                self.assertEqual(contents(self.folder), changed)
                (self.folder / name).write_bytes(self.original[name])
        self.assertEqual(self.backups(), [])

    def test_the_code_stands_for_what_was_shown(self):
        copy = self.start()
        self.pull("U1", "PA0", "3V3", "10k")
        code = copy.plan_write_back()["code"]
        self.pull("U1", "PA2", "GND", "10k")
        with self.assertRaisesRegex(EditError, "Show the user"):
            copy.write_back(code)
        self.assertEqual(contents(self.folder), self.original)

    def test_a_failure_halfway_leaves_the_original(self):
        copy = self.start()
        self.pull("U1", "PA0", "3V3", "10k")
        copy.apply(lambda docs: edits.set_parameter(docs, "R12", "Value", "1k"))
        plan = copy.plan_write_back()
        self.assertEqual(len(plan["sheets"]), 2)
        real, calls = os.replace, []

        def fails_on_the_second_sheet(source, target):
            calls.append(target)
            if len(calls) == 2:
                raise PermissionError("in use")
            real(source, target)

        with mock.patch("altium_editor.copy.os.replace", fails_on_the_second_sheet), self.assertRaisesRegex(EditError, "left as it was"):
            copy.write_back(plan["code"])
        self.assertEqual(contents(self.folder), self.original)
        self.assertEqual(self.backups(), [])

    def test_undo_does_not_lose_work_done_in_altium(self):
        copy = self.start()
        self.pull("U1", "PA0", "3V3", "10k")
        sheet = copy.folder / "Main.SchDoc"
        doc = AltiumSchDoc(sheet)
        wire(doc, (100, 100), (200, 100))
        doc.save(sheet)
        with self.assertRaisesRegex(EditError, "undo would lose"):
            copy.undo()
        # What the user changed in the copy is written back as well.
        copy.write_back(copy.plan_write_back()["code"])
        self.assertEqual(contents(self.folder)["Main.SchDoc"], sheet.read_bytes())


class PullTest(EditTest):
    def test_pulls_an_open_pin_up(self):
        self.start()
        result = self.pull("U1", "PA0", "3V3", "10k")
        self.assertEqual(result["part"]["designator"], "R13")  # R12 is on the other sheet
        self.assertEqual(self.net("U1.1")[1], ["R13.1", "U1.1"])
        self.assertEqual(self.net("R13.2"), ("3V3", ["R1.2", "R12.2", "R13.2", "R2.2"]))
        self.assertEqual(self.net("U1.2")[1], ["R1.1", "U1.2"])

    def test_pulls_a_connected_pin_down_from_its_wire(self):
        self.start()
        self.pull("U1", "2", "GND", "10k")
        self.assertEqual(self.net("U1.2")[1], ["R1.1", "R13.2", "U1.2"])
        self.assertEqual(self.net("R13.1"), ("GND", ["R13.1", "R2.1"]))

    def test_the_copy_keeps_the_part_number(self):
        copy = self.start()
        self.pull("U1", "SPI_CLK", "3V3", None, "R3")  # lies flat, on another sheet
        part = next(p for p in copy.docs()["Main"].components if designator(p) == "R13")
        self.assertEqual(part.design_item_id, "RES-4.7k")
        self.assertEqual(parameters(part)["Mfr Part Number"].text, "PN-4.7k")
        ids = [o.unique_id for o in copy.docs()["Main"].all_objects if getattr(o, "unique_id", None)]
        self.assertEqual(len(ids), len(set(ids)))

    def test_removes_the_no_erc_mark(self):
        copy = self.start()
        result = self.pull("U1", "PA5", "3V3", "10k")
        self.assertIn("No ERC", " ".join(result["notes"]))
        self.assertEqual(len(copy.docs()["Main"].no_ercs), 0)

    def test_says_what_there_is_when_something_is_missing(self):
        self.start()
        for args, message in (
            (("U1", "PA0", "3V3", "22k"), "no 22k resistor.*10K"),
            (("U1", "PA0", "5V", "10k"), "3V3, GND"),
            (("U1", "PB7", "3V3", "10k"), r"no pin.*1 \(PA0\)"),
            (("U7", "PA0", "3V3", "10k"), "Similar: U1"),
            (("U1", "PA0", "3V3"), "Give the value"),
        ):
            with self.subTest(args), self.assertRaisesRegex(EditError, message):
                self.pull(*args)


class SingleStepTest(EditTest):
    def test_part_wire_and_name(self):
        copy = self.start()
        result = copy.apply(lambda docs: edits.add_part(docs, copy.file_of, "R2", "Main", "600,300", None, None))
        self.assertEqual(result["pins"], {"R13.1 (1)": "600,300", "R13.2 (2)": "600,350"})
        copy.apply(lambda docs: edits.add_wire(docs, "R13.2", "U1.PA4", None, None))
        self.assertEqual(self.net("U1.5")[1], ["R13.2", "U1.5"])
        copy.apply(lambda docs: edits.add_net_name(docs, "GND", "R13.1", None, None))
        self.assertEqual(self.net("R13.1"), ("GND", ["R13.1", "R2.1"]))

    def test_a_label_connects_two_pins(self):
        copy = self.start()
        for pin in ("U1.PA0", "R12.1"):
            copy.apply(lambda docs, pin=pin: edits.add_net_name(docs, "RESET", pin, None, None))
        self.assertEqual(self.net("U1.1"), ("RESET", ["R12.1", "U1.1"]))

    def test_refuses_a_wire_over_the_pins_between(self):
        copy = self.start()
        with self.assertRaisesRegex(EditError, "Nothing was changed.*connected together"):
            copy.apply(lambda docs: edits.add_wire(docs, "U1.PA2", "U1.PA5", None, []))
        copy.apply(lambda docs: edits.add_wire(docs, "U1.PA2", "U1.PA5", None, None))
        self.assertEqual(self.net("U1.3")[1], ["U1.3", "U1.6"])

    def test_crossing_a_wire_does_not_connect_to_it(self):
        copy = self.start()
        copy.apply(lambda docs: edits.add_wire(docs, "U1.PA0", "500,440", None, ["500,480"]))
        self.assertEqual(self.net("U1.1")[1], ["U1.1"])
        self.assertEqual(self.net("U1.2")[1], ["R1.1", "U1.2"])

    def test_set_value_warns_about_the_part_number(self):
        copy = self.start()
        result = copy.apply(lambda docs: edits.set_parameter(docs, "R1", "value", "4.7k"))
        self.assertEqual(result["net_changes"], "none")
        self.assertIn("PN-10K", result["notes"][0])

    def test_remove(self):
        copy = self.start()
        copy.apply(lambda docs: edits.remove_part(docs, "R1"))
        self.assertIsNone(copy.nets().of("R1.1"))
        copy.apply(lambda docs: edits.remove_drawing(docs, "Main", "500,470", "wire"))
        copy.apply(lambda docs: edits.remove_drawing(docs, "Main", "600,520", "net_name"))
        self.assertEqual(len(copy.docs()["Main"].wires), 0)
        self.assertEqual(self.net("R2.2")[1], ["R12.2", "R2.2"])


class NetsTest(unittest.TestCase):
    def test_diff_follows_a_net_that_is_renamed(self):
        before = Nets([("NetR1_1", frozenset({"R1.1", "R2.1"})), ("GND", frozenset({"R2.2"}))])
        after = Nets([("SCK", frozenset({"R1.1", "R2.1", "R3.1"})), ("GND", frozenset({"R2.2"}))])
        self.assertEqual(diff(before, after), [{"net": "SCK", "pins": 3, "was_named": "NetR1_1", "gained": ["R3.1"]}])
        self.assertEqual(diff(before, before), [])

    def test_values(self):
        for a, b in (("10k", "10K"), ("10k", "10 kΩ"), ("330", "330R"), ("0.1uF", "0.1µF"), ("5m", "5mΩ")):
            self.assertTrue(same_value(a, b), (a, b))
        for a, b in (("10k", "100k"), ("1m", "1M"), ("4.7k", "47k")):
            self.assertFalse(same_value(a, b), (a, b))


class SheetTest(EditTest):
    def test_records_that_were_there_stay_as_they_are(self):
        copy = self.start()
        self.pull("U1", "PA0", "3V3", "10k")

        def records(path: Path) -> list[str]:
            return [f"{type(o).__name__} {getattr(o, 'unique_id', '')} {getattr(o, 'location', '')}" for o in AltiumSchDoc(path).all_objects]

        old, new = records(self.folder / "Main.SchDoc"), records(copy.folder / "Main.SchDoc")
        for record in old:
            self.assertIn(record, new)


if __name__ == "__main__":
    unittest.main()
