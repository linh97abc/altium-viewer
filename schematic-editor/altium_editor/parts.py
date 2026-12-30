"""Finding parts and pins on a sheet, and placing copies of a part."""

from __future__ import annotations

import re
import tempfile
from collections.abc import Iterator
from pathlib import Path

from altium_monkey import AltiumSchDoc

from . import EditError

Point = tuple[int, int]
# Which way a pin points away from its part, by its orientation.
OUTWARD: dict[int, Point] = {0: (1, 0), 1: (0, 1), 2: (-1, 0), 3: (0, -1)}

# What says which part it is; placing it from a library only brings the symbol's own.
_IDENTITY = (
    "lib_reference", "design_item_id", "vault_guid", "item_guid", "revision_guid", "symbol_vault_guid",
    "symbol_item_guid", "symbol_revision_guid", "component_description", "library_path", "source_library_name",
)  # fmt: skip


def _is(child: object, kind: str) -> bool:
    return type(child).__name__ == kind


def _designator_record(part):
    return next((child for child in part.children if _is(child, "AltiumSchDesignator")), None)


def designator(part) -> str:
    record = _designator_record(part)
    return record.text if record else ""


def parameters(part) -> dict[str, object]:
    return {child.name: child for child in part.children if _is(child, "AltiumSchParameter")}


def comment_of(part) -> str:
    found = {name.casefold(): record.text for name, record in parameters(part).items()}
    comment = found.get("comment", "")
    # A comment such as "=Value" shows another parameter.
    if comment.startswith("="):
        comment = found.get(comment[1:].strip().casefold(), "")
    return comment


def value_of(part) -> str:
    value = next((record.text for name, record in parameters(part).items() if name.casefold() == "value"), "")
    return value or comment_of(part)


def footprint_of(part) -> str:
    models = (record for child in part.children for record in [child, *(getattr(child, "children", None) or [])])
    return next((str(record.model_name) for record in models if _is(record, "AltiumSchImplementation")), "")


def pins_of(part) -> list:
    """The pins of the shown part, not those of the other gates in the same package."""
    return [
        pin
        for pin in part.pins
        if (pin.owner_part_id or 0) in (0, -1, part.current_part_id)
        and (pin.owner_part_display_mode or 0) == (part.owner_part_display_mode or 0)
    ]


def tip(pin) -> Point:
    spot = pin.get_hot_spot()
    if spot.x_frac or spot.y_frac:
        raise EditError(f"Pin {pin.designator} is not on a whole grid point, this tool cannot connect it.")
    return spot.x, spot.y


def find(docs: dict[str, AltiumSchDoc], ref: str) -> list[tuple[str, object]]:
    """The records of a part: one for each gate that is placed, each with its sheet."""
    key = ref.strip().casefold()
    found = [(sheet, part) for sheet, doc in docs.items() for part in doc.components if designator(part).casefold() == key]
    if found:
        return found
    prefix = re.sub(r"\d.*$", "", ref.strip()).casefold()
    names = {designator(part) for doc in docs.values() for part in doc.components}
    similar = sorted(name for name in names if prefix and name.casefold().startswith(prefix))[:30]
    raise EditError(f'No part "{ref}". Similar: {", ".join(similar) or "none"}')


def find_pin(docs: dict[str, AltiumSchDoc], ref: str, name: str) -> tuple[str, object, object]:
    """The sheet, part and pin for a pin given by number or name."""
    key = name.strip().casefold()
    pins = [(sheet, part, pin) for sheet, part in find(docs, ref) for pin in pins_of(part)]
    tests = (
        lambda pin: pin.designator.casefold() == key,
        lambda pin: pin.name.casefold() == key,
        # One function of a pin such as "PB13/SPI2_SCK".
        lambda pin: key in re.split(r"[^\w+]+", pin.name.casefold()),
    )
    for test in tests:
        match = [entry for entry in pins if test(entry[2])]
        if len(match) > 1:
            numbers = ", ".join(pin.designator for _, _, pin in match)
            raise EditError(f'{ref} has several pins "{name}": {numbers}. Give the pin number.')
        if match:
            sheet, part, pin = match[0]
            if pin.is_hidden:
                raise EditError(f"Pin {pin.designator} of {ref} is hidden, so there is no visible place to connect to.")
            return match[0]
    known = ", ".join(f"{pin.designator} ({pin.name})" for _, _, pin in pins[:60])
    raise EditError(f'{ref} has no pin "{name}". Pins: {known}')


def next_designator(docs: dict[str, AltiumSchDoc], like: str) -> str:
    prefix = re.match(r"\D*", like).group()
    pattern = re.compile(re.escape(prefix) + r"(\d+)", re.IGNORECASE)
    used = [int(m[1]) for doc in docs.values() for part in doc.components if (m := pattern.match(designator(part)))]
    return f"{prefix}{max(used, default=0) + 1}"


def same_value(a: str, b: str) -> bool:
    def norm(text: str) -> str:
        text = re.sub(r"\s|ohms?|[Ω\u2126]", "", text, flags=re.IGNORECASE).replace("µ", "u").replace("μ", "u")
        # Upper case except for m, which is milli where M is mega.
        text = "".join(c if c == "m" else c.upper() for c in text)
        return re.sub(r"(?<=\d)R$", "", text)

    return norm(a) == norm(b)


def two_pin_parts(docs: dict[str, AltiumSchDoc], prefix: str) -> Iterator[tuple[str, object]]:
    pattern = re.compile(re.escape(prefix) + r"\d", re.IGNORECASE)
    for sheet, doc in docs.items():
        for part in doc.components:
            if pattern.match(designator(part)) and len(pins_of(part)) == 2:
                yield sheet, part


class Mould:
    """One placed part, ready to be placed again with the same symbol, parameters and part number."""

    def __init__(self, sheet_file: Path, unique_id: str):
        # The library is taken from a sheet that holds nothing but this part. From a full sheet
        # the parameters could come from another part that has the same symbol.
        doc = AltiumSchDoc(sheet_file)
        for part in list(doc.components):
            if part.unique_id != unique_id:
                doc.remove_object(part)
        if len(doc.components) != 1:
            raise EditError("The part to copy could not be isolated on its sheet.")
        self.source = doc.components[0]
        self._library = doc.extract_schlib(strip_parameters=False, strip_implementations=False)

    def place(self, doc: AltiumSchDoc, name: str, at: Point, rotation: int, mirrored: bool):
        with tempfile.TemporaryDirectory() as folder:
            library = Path(folder) / f"{name}.SchLib"
            self._library.save(library)
            part = doc.add_component_from_library(
                library, self._library.symbols[0].name, name, at[0] * 10, at[1] * 10,
                orientation=rotation, is_mirrored=mirrored, part_id=self.source.current_part_id,
            )  # fmt: skip
        for attribute in _IDENTITY:
            if (value := getattr(self.source, attribute, None)) is not None:
                setattr(part, attribute, value)
        lost = parameters(self.source).keys() - parameters(part).keys()
        if lost:
            raise EditError(f"The copy would lose these parameters: {', '.join(sorted(lost))}")
        return part
