"""Edits a copy of an Altium schematic, and checks every edit against the netlist."""


class EditError(Exception):
    """A failure to report to the model as text it can act on."""
