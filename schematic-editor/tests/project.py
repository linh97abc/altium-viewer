"""Makes a small project to edit: a chip, a few resistors and power ports."""

from __future__ import annotations

from pathlib import Path

from altium_monkey import AltiumSchDoc
from altium_monkey.altium_prjpcb import AltiumPrjPcb
from altium_monkey.altium_record_types import ColorValue, SchFontSpec, SchPointMils
from altium_monkey.altium_sch_enums import PowerObjectStyle, TextOrientation
from altium_monkey.altium_sch_object_factory import (
    make_sch_no_erc,
    make_sch_power_port,
    make_sch_rectangle,
    make_sch_wire,
)

from altium_editor.parts import parameters

FONT = SchFontSpec(name="Times New Roman", size=10)


def at(x: int, y: int) -> SchPointMils:
    return SchPointMils(x * 10, y * 10)


def resistor(doc: AltiumSchDoc, name: str, value: str, x: int, y: int, orientation: int = 0) -> None:
    """Upright, with pin 1 at the bottom (x, y) and pin 2 at the top (x, y + 50)."""
    part = doc.add_component("RES", name, x * 10, y * 10, orientation=orientation)
    part.design_item_id = f"RES-{value}"
    part.add_pin("1", "1", 0, 200, orientation=3, length=200, show_name=False, show_designator=False)
    part.add_pin("2", "2", 0, 300, orientation=1, length=200, show_name=False, show_designator=False)
    part.add_parameter("Value", value, 60, 200, visible=True)
    parameters(part)["Comment"].is_hidden = True
    part.add_parameter("Mfr Part Number", f"PN-{value}")


def power(doc: AltiumSchDoc, name: str, x: int, y: int) -> None:
    ground = name == "GND"
    doc.add_object(
        make_sch_power_port(
            location_mils=at(x, y), text=name, font=FONT, color=ColorValue.from_hex("#800000"), show_net_name=True,
            style=PowerObjectStyle.GND_POWER if ground else PowerObjectStyle.BAR,
            orientation=TextOrientation.DEGREES_270 if ground else TextOrientation.DEGREES_90,
        )
    )  # fmt: skip


def wire(doc: AltiumSchDoc, *points: tuple[int, int]) -> None:
    doc.add_object(make_sch_wire(points_mils=[at(*p) for p in points], color=ColorValue.from_hex("#000080")))


def make_project(folder: Path) -> Path:
    folder.mkdir(parents=True)
    main = AltiumSchDoc()
    chip = main.add_component("CHIP", "U1", 3000, 4000)
    # The pins A to F point right, their tips are at x = 420 and y = 480, 470, ... 430.
    for row, name in enumerate(["PA0", "PA1", "PA2", "PA3/SPI_CLK", "PA4", "PA5"]):
        chip.add_pin(str(row + 1), name, 1000, 800 - row * 100, orientation=0, length=200)
    main.add_object(make_sch_rectangle(bounds_mils=_box(300, 400, 400, 500)), owner=chip)
    # R1 pulls PA1 up; R2 hangs between 3V3 and GND; R3 is alone and lies flat.
    resistor(main, "R1", "10K", 600, 470)
    wire(main, (420, 470), (600, 470))
    power(main, "3V3", 600, 520)
    resistor(main, "R2", "10K", 700, 470)
    power(main, "3V3", 700, 520)
    power(main, "GND", 700, 470)
    main.add_object(make_sch_no_erc(location_mils=at(420, 430)))
    main.save(folder / "Main.SchDoc")

    other = AltiumSchDoc()
    resistor(other, "R3", "4.7k", 300, 300, orientation=1)
    resistor(other, "R12", "10K", 500, 300)
    power(other, "3V3", 500, 350)
    other.save(folder / "Other.SchDoc")

    project = AltiumPrjPcb.create_minimal("Board")
    project.add_document("Main.SchDoc")
    project.add_document("Other.SchDoc")
    project.save(folder / "Board.PrjPcb")
    return folder / "Board.PrjPcb"


def _box(x1: int, y1: int, x2: int, y2: int):
    from altium_monkey.altium_record_types import SchRectMils

    return SchRectMils(x1 * 10, y1 * 10, x2 * 10, y2 * 10)
