# Run through build.py.
from PyInstaller.utils.hooks import collect_data_files, collect_submodules, copy_metadata

NAME = "altium-schematic-editor"

analysis = Analysis(
    ["main.py"],
    datas=collect_data_files("altium_monkey") + copy_metadata("mcp"),
    # altium-monkey loads many of its modules by name.
    hiddenimports=collect_submodules("altium_monkey"),
    # geometer only measures the STEP file of a 3D model that is new to a PCB. It is large and never loaded here:
    # the editor places footprints with the models that the board or a library of the project already has.
    excludes=["geometer", "tkinter", "pip", "setuptools"],
)
exe = EXE(
    PYZ(analysis.pure),
    analysis.scripts,
    [],
    exclude_binaries=True,
    name=NAME,
    icon="../../src-tauri/icons/icon.ico",
    # Claude talks to the server through stdin and stdout, which a windowed program does not have.
    console=True,
    upx=False,
)
COLLECT(exe, analysis.binaries, analysis.datas, name=NAME, upx=False)
