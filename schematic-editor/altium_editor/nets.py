"""The nets of a project, and what an edit did to them."""

from __future__ import annotations

from collections import Counter
from collections.abc import Iterable
from pathlib import Path

from altium_monkey import AltiumDesign

Net = tuple[str, frozenset[str]]


class Nets:
    """Every net with its pins, written as "U6.27". A pin that connects to nothing has a net of its own."""

    def __init__(self, nets: Iterable[Net], pin_names: dict[str, str] | None = None):
        self.nets = list(nets)
        self.pin_names = pin_names or {}
        self._by_pin = {pin: net for net in self.nets for pin in net[1]}

    @classmethod
    def read(cls, project: Path) -> Nets:
        design = AltiumDesign.from_prjpcb(project)
        # Otherwise a pin that has a name but no partner is missing from the result.
        design._options.allow_single_pin_nets = True
        found = design.to_netlist().nets
        return cls(
            ((net.name, frozenset(t.full_name for t in net.terminals)) for net in found if net.terminals),
            {t.full_name: t.pin_name for net in found for t in net.terminals},
        )

    def of(self, pin: str) -> Net | None:
        return self._by_pin.get(pin)

    def named(self, name: str) -> list[Net]:
        return [net for net in self.nets if net[0].casefold() == name.casefold()]

    def describe(self, pin: str) -> str:
        name = self.pin_names.get(pin)
        return f"{pin} ({name})" if name and name != pin.partition(".")[2] else pin


def _short(pins: Iterable[str], nets: Nets) -> list[str]:
    listed = sorted(pins)
    shown = [nets.describe(pin) for pin in listed[:12]]
    return [*shown, f"and {len(listed) - 12} more"] if len(listed) > 12 else shown


def diff(before: Nets, after: Nets) -> list[dict]:
    """One entry for each net whose name or pins changed."""
    old, new = Counter(before.nets), Counter(after.nets)
    gone, come = list((old - new).elements()), list((new - old).elements())
    result = []
    for name, pins in sorted(come, key=lambda net: net[0]):
        # The former net that shares the most pins is the one this net continues.
        former = max(gone, key=lambda net: (len(net[1] & pins), net[0] == name), default=None)
        if former and not former[1] & pins:
            former = None
        if former:
            gone.remove(former)
        was = former[1] if former else frozenset()
        entry: dict = {"net": name, "pins": len(pins)}
        if not former:
            entry["new"] = True
        elif former[0] != name:
            entry["was_named"] = former[0]
        if pins - was:
            entry["gained"] = _short(pins - was, after)
        if was - pins:
            entry["lost"] = _short(was - pins, before)
        result.append(entry)
    result += [{"net": name, "gone": True, "had": _short(pins, before)} for name, pins in sorted(gone, key=lambda n: n[0])]
    return result


def _partition(nets: Nets) -> set[frozenset[str]]:
    return {pins for _, pins in nets.nets}


def expected(before: Nets, added: Iterable[str] = (), removed: Iterable[str] = (), joined: Iterable[tuple[str, str]] = ()):
    """The groups of connected pins that an edit should leave behind."""
    removed = set(removed)
    groups = {pins - removed for pins in _partition(before)} - {frozenset()}
    groups |= {frozenset([pin]) for pin in added}
    for pair in joined:
        touched = {group for group in groups if group & set(pair)}
        groups = (groups - touched) | {frozenset().union(*touched)}
    return groups


def mismatch(after: Nets, groups: set[frozenset[str]]) -> str | None:
    """What is connected differently from what was asked for, or None."""
    if (actual := _partition(after)) == groups:
        return None
    wrong = [" ".join(_short(pins, after)) for pins in actual - groups]
    return f"these pins would end up connected together: {'; '.join(sorted(wrong)[:6]) or 'none'}"


def joined_nets(before: Nets, after: Nets) -> list[tuple[str, list[str]]]:
    """Nets of `after` that join two or more former nets, each with the names it had before."""
    result = []
    for name, pins in after.nets:
        former = {net for pin in pins if (net := before.of(pin))}
        if len(former) > 1:
            result.append((name, sorted(net[0] for net in former)))
    return result
