"""Makes dist/altium-schematic-editor: the editor with its own Python, the licences, and the source that the AGPL asks for.

Run it with a Python that has the editor and PyInstaller installed.
"""

import re
import shutil
import subprocess
import sys
import sysconfig
from importlib import metadata
from pathlib import Path

from packaging.requirements import Requirement
from packaging.utils import canonicalize_name

EDITOR = Path(__file__).resolve().parent.parent
TARGET = EDITOR / "dist" / "altium-schematic-editor"
LEFT_OUT = {"wn-geometer"}


def bundled() -> dict[str, metadata.Distribution]:
    """The editor and everything that it needs, directly or not."""
    found: dict[str, metadata.Distribution] = {}
    seen: set[tuple[str, frozenset[str]]] = set()
    queue = [Requirement("altium-schematic-editor")]
    while queue:
        need = queue.pop()
        name = canonicalize_name(need.name)
        if name in LEFT_OUT or (name, frozenset(need.extras)) in seen:
            continue
        seen.add((name, frozenset(need.extras)))
        found[name] = metadata.distribution(name)
        for further in map(Requirement, found[name].requires or []):
            if not further.marker or any(further.marker.evaluate({"extra": extra}) for extra in ["", *need.extras]):
                queue.append(further)
    return found


def add_licences(packages: dict[str, metadata.Distribution]) -> None:
    folder = TARGET / "licenses"
    for name, package in packages.items():
        for file in package.files or []:
            if re.search(r"licen[cs]e|copying|notice|authors", file.name, re.IGNORECASE) and file.suffix not in (".py", ".pyc"):
                place = folder / name / "-".join(part for part in file.parts if part != ".." and not part.endswith(".dist-info"))
                place.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(file.locate(), place)
        if not (folder / name).is_dir():
            # Some packages only name their licence.
            (folder / name).mkdir(parents=True)
            fields = ("Name", "Version", "Author-email", "License-Expression", "License")
            lines = [f"{field}: {text}" for field in fields for text in package.metadata.get_all(field, [])]
            (folder / name / "METADATA.txt").write_text("\n".join(lines), "utf-8")
    for base in (Path(sys.base_prefix), Path(sysconfig.get_path("stdlib"))):
        if (base / "LICENSE.txt").is_file():
            (folder / "python").mkdir(parents=True, exist_ok=True)
            shutil.copyfile(base / "LICENSE.txt", folder / "python" / "LICENSE.txt")
            break
    else:
        raise SystemExit("The licence of Python was not found.")
    agpl = next(path for path in sorted((folder / "altium-monkey").iterdir()) if "GNU AFFERO" in path.read_text("utf-8")[:500])
    shutil.copyfile(agpl, TARGET / "LICENSE.txt")


def add_source(packages: dict[str, metadata.Distribution]) -> None:
    folder = TARGET / "source"
    ignore = shutil.ignore_patterns(".venv", "dist", "build", "__pycache__", "*.egg-info")
    shutil.copytree(EDITOR, folder / "schematic-editor", ignore=ignore)
    shutil.copyfile(EDITOR.parent / "LICENSE", folder / "schematic-editor" / "LICENSE")
    monkey = f"altium-monkey=={packages['altium-monkey'].version}"
    download = [sys.executable, "-m", "pip", "download", "-q", "--no-deps", "--no-binary", "altium-monkey", "-d", str(folder), monkey]
    subprocess.run(download, check=True)
    others = sorted((p.name, p.version) for name, p in packages.items() if name not in ("altium-schematic-editor", "altium-monkey"))
    (TARGET / "ABOUT.txt").write_text(
        "Altium Schematic Editor\n\n"
        "This program contains altium-monkey and is therefore distributed as a whole under the GNU Affero General Public\n"
        "License, version 3 or later: see LICENSE.txt. It comes without any warranty. The licences of all parts are in\n"
        "the folder licenses.\n\n"
        "The source of the editor, with the scripts that build this program, and that of altium-monkey are in the folder\n"
        f"source. It runs on Python {sys.version.split()[0]} (https://www.python.org/downloads/source/) and contains these\n"
        "other packages, unchanged, whose source is at the address behind each:\n\n"
        + "".join(f"{name} {version}  https://pypi.org/project/{name}/{version}/#files\n" for name, version in others),
        "utf-8",
    )


def main() -> None:
    packages = bundled()
    spec = EDITOR / "installer" / "editor.spec"
    command = [sys.executable, "-m", "PyInstaller", "--noconfirm", "--clean", "--log-level", "WARN", str(spec)]
    subprocess.run(command, cwd=EDITOR, check=True)
    add_licences(packages)
    add_source(packages)


if __name__ == "__main__":
    main()
