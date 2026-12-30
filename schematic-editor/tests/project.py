"""Makes a small project to edit: a chip, a few resistors and power ports."""

from __future__ import annotations

from pathlib import Path

from altium_monkey import AltiumSchDoc
from altium_monkey.altium_pcbdoc import AltiumPcbDoc
from altium_monkey.altium_pcblib import AltiumPcbLib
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
    part.add_footprint("RES0603")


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


def make_project(folder: Path, board: bool = True) -> Path:
    folder.mkdir(parents=True)
    main = AltiumSchDoc()
    chip = main.add_component("CHIP", "U1", 3000, 4000)
    # The pins A to F point right, their tips are at x = 420 and y = 480, 470, ... 430.
    for row, name in enumerate(["PA0", "PA1", "PA2", "PA3/SPI_CLK", "PA4", "PA5"]):
        chip.add_pin(str(row + 1), name, 1000, 800 - row * 100, orientation=0, length=200)
    main.add_object(make_sch_rectangle(bounds_mils=_box(300, 400, 400, 500)), owner=chip)
    chip.add_footprint("SOIC6")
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
    if board:
        make_board(folder / "Board.PcbDoc")
        project.add_document("Board.PcbDoc")
    project.save(folder / "Board.PrjPcb")
    return folder / "Board.PrjPcb"


def make_board(file: Path) -> None:
    """The board of the project, 50.8 by 38.1 mm. Places are in mil; the outline starts at 1000, 1000.

    U1.2 is routed to R1.1 and R1.2 to R12.2. R2.2 is on 3V3 too, but not routed. R3 connects to nothing.
    """
    library = AltiumPcbLib()
    resistor_ = library.add_footprint("RES0603")
    resistor_.add_pad(designator="1", position_mils=(-30, 0), width_mils=30, height_mils=35, layer="TOP")
    resistor_.add_pad(designator="2", position_mils=(30, 0), width_mils=30, height_mils=35, layer="TOP")
    for y in (-30, 30):
        resistor_.add_track((-55, y), (55, y), width_mils=6, layer="TOPOVERLAY")
    chip = library.add_footprint("SOIC6")
    for row in range(3):
        chip.add_pad(designator=str(row + 1), position_mils=(-100, 50 - row * 50), width_mils=60, height_mils=24, layer="TOP")
        chip.add_pad(designator=str(6 - row), position_mils=(100, 50 - row * 50), width_mils=60, height_mils=24, layer="TOP")
    chip.add_track((-60, 80), (60, 80), width_mils=6, layer="TOPOVERLAY")

    doc = AltiumPcbDoc()
    doc.set_outline_rectangle_mils(1000, 1000, 3000, 2500)
    doc.add_component_from_pcblib(chip, designator="U1", position_mils=(1500, 1800), pad_nets={"2": "NetR1_1"}, comment_text="CHIP")
    doc.add_component_from_pcblib(resistor_, designator="R1", position_mils=(2000, 1800), pad_nets={"1": "NetR1_1", "2": "3V3"}, comment_text="10K")
    doc.add_component_from_pcblib(resistor_, designator="R2", position_mils=(2000, 1500), rotation_degrees=90, pad_nets={"1": "GND", "2": "3V3"}, comment_text="10K")
    # R3 came from another library: the same name, a thicker outline, and the part number that Altium records.
    thick = AltiumPcbLib().add_footprint("RES0603")
    thick.add_pad(designator="1", position_mils=(-30, 0), width_mils=30, height_mils=35, layer="TOP")
    thick.add_pad(designator="2", position_mils=(30, 0), width_mils=30, height_mils=35, layer="TOP")
    for y in (-30, 30):
        thick.add_track((-55, y), (55, y), width_mils=8, layer="TOPOVERLAY")
    doc.add_component_from_pcblib(thick, designator="R3", position_mils=(2400, 1500), comment_text="4.7k")
    doc.components[-1].raw_record.update({"SOURCELIBREFERENCE": "RES-4.7k", "SOURCEDESCRIPTION": "Resistor of 4.7k"})
    doc.add_component_from_pcblib(resistor_, designator="R12", position_mils=(2400, 1800), rotation_degrees=180, pad_nets={"2": "3V3"}, comment_text="10K")
    for points, net in (
        ([(1400, 1800), (1300, 1800), (1300, 1950), (1970, 1950), (1970, 1800)], "NetR1_1"),
        ([(2030, 1800), (2370, 1800)], "3V3"),
        ([(2000, 1470), (2000, 1400)], "GND"),
    ):
        for start, end in zip(points, points[1:], strict=False):
            doc.add_track(start, end, width_mils=10, layer="TOP", net=net)
    doc.add_via(position_mils=(2000, 1400), diameter_mils=24, hole_size_mils=12, net="GND")
    doc.add_text(text="BOARD", position_mils=(1100, 1100), height_mils=60, layer="TOPOVERLAY")
    doc.save(file)


def _box(x1: int, y1: int, x2: int, y2: int):
    from altium_monkey.altium_record_types import SchRectMils

    return SchRectMils(x1 * 10, y1 * 10, x2 * 10, y2 * 10)
