"""The working copy: made from a project, changed one edit at a time, written back only on request."""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import warnings
from collections import Counter
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path

from altium_monkey import AltiumSchDoc
from altium_monkey.altium_prjpcb import AltiumPrjPcb

from . import EditError
from .board import Board, Problem, compare, problems
from .board_edits import BoardChange
from .nets import Net, Nets, diff

MARKER = ".altium-edit"
Docs = dict[str, AltiumSchDoc]


@dataclass
class Change:
    """What an edit did to the loaded sheets, before it is saved."""

    summary: str
    sheets: list[str]
    # Says what is wrong with the connections afterwards, or None.
    check: Callable[[Nets, Nets], str | None] = lambda before, after: None
    details: dict = field(default_factory=dict)
    notes: list[str] = field(default_factory=list)


def find_project(path: str | Path) -> Path:
    path = Path(path).expanduser().resolve()
    if path.is_dir():
        found = [entry for entry in path.iterdir() if entry.suffix.lower() == ".prjpcb"]
        if len(found) != 1:
            names = ", ".join(sorted(entry.name for entry in found)) or "none"
            raise EditError(f"Give the .PrjPcb file: {path} holds {names}.")
        return found[0]
    if path.suffix.lower() != ".prjpcb" or not path.is_file():
        raise EditError(f"No .PrjPcb file at {path}")
    return path


def _digest(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _replace(source: Path, target: Path) -> None:
    """Put a copy of a file in the place of another in one go, so that a crash leaves no half-written sheet."""
    target = target.resolve()
    fresh = target.with_name(target.name + ".new")
    try:
        shutil.copyfile(source, fresh)
        shutil.copymode(target, fresh)
        os.replace(fresh, target)
    finally:
        fresh.unlink(missing_ok=True)


def _plain(net: Net) -> tuple[str, list[str]]:
    return net[0], sorted(net[1])


def _documents(project: Path) -> tuple[list[Path], list[str]]:
    """The files of a project, relative to its folder, and the ones that lie elsewhere or are missing."""
    folder = project.parent
    inside, left_out = [Path(project.name)], []
    listed = [str(document["path"]).replace("\\", "/") for document in AltiumPrjPcb(project).documents]
    companions = [project.with_suffix(suffix).name for suffix in (".PrjPcbStructure", ".PrjPcbVariants", ".Annotation")]
    for name in [*listed, *companions]:
        path = Path(os.path.normpath(folder / name))
        if not path.is_file():
            if name in listed:
                left_out.append(name)
        elif path.is_relative_to(folder):
            inside.append(path.relative_to(folder))
        elif path.suffix.lower() == ".schdoc":
            raise EditError(f"The sheet {path} lies outside the project folder, so the project cannot be copied.")
        else:
            left_out.append(name)
    return list(dict.fromkeys(inside)), left_out


class WorkingCopy:
    def __init__(self, folder: Path):
        self.folder = folder
        self._state_file = folder / MARKER / "state.json"
        self._state = json.loads(self._state_file.read_text("utf-8"))
        self.project = folder / self._state["project"]
        self.source = Path(self._state["source"])
        self._docs: dict[str, tuple[tuple[int, int], AltiumSchDoc]] = {}
        # By the contents of the files, so that an undone edit does not cost another compilation.
        self._nets: dict[tuple[str, ...], Nets] = {}
        self._boards: dict[Path, tuple[tuple[int, int], Board]] = {}
        self._problems: dict[str, list[Problem]] = {}

    @classmethod
    def start(cls, project: str | Path, output: str | Path | None = None) -> tuple[WorkingCopy, list[str]]:
        source = find_project(project)
        if (source.parent / MARKER / "state.json").is_file():
            return cls(source.parent), ["This project is a working copy already; continuing with it."]
        folder = source.parent
        target = Path(output).expanduser().resolve() if output else folder.with_name(folder.name + "-edit")
        if target.is_relative_to(folder) or folder.is_relative_to(target):
            raise EditError(f"The copy needs a folder apart from the project: {target} overlaps {folder}.")
        if (target / MARKER / "state.json").is_file():
            copy = cls(target)
            if copy.source != source:
                raise EditError(f"{target} is a working copy of {copy.source}. Give another output folder.")
            notes = [f"Continuing the copy that was there, with {len(copy.steps)} edits."]
            if stale := copy.changed_sources():
                notes.append(f"The original has changed since it was copied: {', '.join(stale)}. The copy does not have that.")
            return copy, notes
        if target.exists() and (not target.is_dir() or any(target.iterdir())):
            raise EditError(f"{target} exists and is not a working copy. Give another output folder.")

        files, left_out = _documents(source)
        for file in files:
            (target / file).parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(folder / file, target / file)
        (target / MARKER).mkdir()
        state = {
            "source": str(source),
            "project": source.name,
            "files": {file.as_posix(): _digest(target / file) for file in files},
            "steps": [],
        }
        # Last, because it is what makes the folder a working copy.
        (target / MARKER / "state.json").write_text(json.dumps(state, indent=1), "utf-8")
        notes = [f"Not copied, missing or outside the project folder: {', '.join(left_out)}"] if left_out else []
        return cls(target), notes

    @property
    def steps(self) -> list[dict]:
        return self._state["steps"]

    def changed_sources(self) -> list[str]:
        folder = self.source.parent
        files = self._state["files"].items()
        return [name for name, digest in files if not (folder / name).is_file() or _digest(folder / name) != digest]

    def _changed_files(self) -> tuple[list[str], list[str]]:
        """The sheets and boards of the copy that differ from the original as it was copied, and the other files that do."""
        files = self._state["files"].items()
        changed = [name for name, digest in files if (self.folder / name).is_file() and _digest(self.folder / name) != digest]
        sheets = [name for name in changed if name.lower().endswith((".schdoc", ".pcbdoc"))]
        return sheets, [name for name in changed if name not in sheets]

    def plan_write_back(self) -> dict:
        """What write_back would do. Its code stands for exactly these files with exactly these contents."""
        sheets, others = self._changed_files()
        if not sheets:
            raise EditError("The sheets and boards of the copy are the same as the original, there is nothing to write.")
        # A board that the copy did not change is not touched, and the schematic does not depend on it.
        sources = self.changed_sources()
        if stale := [name for name in sources if name.lower().endswith((".schdoc", ".prjpcb")) or name in sheets]:
            raise EditError(
                f"The original has changed since it was copied: {', '.join(stale)}. Writing the copy over it could undo that work. "
                "Call start_edit with another output_dir to copy the project as it is now, and repeat the edits there."
            )
        originals = self.source.parent
        if locked := [name for name in sheets if not os.access(originals / name, os.W_OK)]:
            raise EditError(f"The original is write-protected: {', '.join(locked)}")
        contents = "".join(_digest(folder / name) for name in sheets for folder in (self.folder, originals))
        plan = {"files": sheets, "code": hashlib.sha256(contents.encode()).hexdigest()[:8]}
        return {**plan, "not_written": others} if others else plan

    def write_back(self, code: str) -> tuple[list[str], Path]:
        """Replace the changed sheets and boards of the original. Returns them, and the folder that keeps the former ones."""
        plan = self.plan_write_back()
        if code != plan["code"]:
            raise EditError("The copy or the original is not what it was when this code was given. Show the user the changes again.")
        wanted = self.nets()
        originals = self.source.parent
        # Next to the project and not inside the copy, which people delete once they are done with it.
        name = f"{originals.name}-backup-{datetime.now():%Y%m%d-%H%M%S}"
        backup = next(p for i in range(1000) if not (p := originals.with_name(f"{name}-{i}" if i else name)).exists())
        for sheet in plan["files"]:
            (backup / sheet).parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(originals / sheet, backup / sheet)
        try:
            for sheet in plan["files"]:
                _replace(self.folder / sheet, originals / sheet)
            if sorted(map(_plain, Nets.read(self.source).nets)) != sorted(map(_plain, wanted.nets)):
                raise EditError("The original does not have the nets of the copy; the project file may differ.")
        except BaseException as error:
            for sheet in plan["files"]:
                if _digest(originals / sheet) != _digest(backup / sheet):
                    _replace(backup / sheet, originals / sheet)
            shutil.rmtree(backup)
            if isinstance(error, (EditError, OSError)):
                raise EditError(f"The original was left as it was: {error}") from error
            raise
        self._state["files"].update({sheet: _digest(originals / sheet) for sheet in plan["files"]})
        for step in self.steps:
            step["written"] = True
        self._save_state()
        return plan["files"], backup

    def _listed(self, suffix: str) -> list[Path]:
        """The files of one kind that the project lists and the copy holds."""
        names = [str(document["path"]).replace("\\", "/") for document in AltiumPrjPcb(self.project).documents]
        paths = [Path(os.path.normpath(self.folder / name)) for name in names if name.lower().endswith(suffix)]
        return [path for path in paths if path.is_file() and path.is_relative_to(self.folder)]

    def libraries(self) -> list[Path]:
        return self._listed(".pcblib")

    def board_file(self, name: str | None = None) -> Path:
        files = self._listed(".pcbdoc")
        names = [file.relative_to(self.folder).as_posix() for file in files]
        if not files:
            raise EditError("The project has no board (.PcbDoc) in its folder.")
        if name is None:
            if len(files) > 1:
                raise EditError(f"The project has several boards, say which: {', '.join(names)}")
            return files[0]
        key = name.strip().casefold().removesuffix(".pcbdoc")
        for file, listed in zip(files, names, strict=True):
            if key in (listed.casefold().removesuffix(".pcbdoc"), file.stem.casefold()):
                return file
        raise EditError(f'No board "{name}". Boards: {", ".join(names)}')

    def board(self, name: str | None = None) -> Board:
        """A board to read. It is read again when its file has changed."""
        return self._board(self.board_file(name))

    def _board(self, file: Path) -> Board:
        stat = file.stat()
        stamp = (stat.st_mtime_ns, stat.st_size)
        cached = self._boards.get(file)
        if not cached or cached[0] != stamp:
            self._boards.clear()
            cached = (stamp, Board(file))
            self._boards[file] = cached
        return cached[1]

    def problems(self, file: Path) -> list[Problem]:
        """What the design rules say about a board, kept by its contents so that undoing costs no second check."""
        key = _digest(file)
        found = self._problems.pop(key, None)
        if found is None:
            found = problems(self._board(file))
        self._problems[key] = found
        while len(self._problems) > 4:
            del self._problems[next(iter(self._problems))]
        return found

    def _sheets(self) -> list[Path]:
        return AltiumPrjPcb(self.project).get_reachable_schdoc_paths()

    def docs(self) -> Docs:
        """The sheets by name. They are read again when their files have changed."""
        result: Docs = {}
        for path in self._sheets():
            name = path.relative_to(self.folder).with_suffix("").as_posix()
            stat = path.stat()
            stamp = (stat.st_mtime_ns, stat.st_size)
            cached = self._docs.get(name)
            if not cached or cached[0] != stamp:
                cached = (stamp, AltiumSchDoc(path))
                self._docs[name] = cached
            result[name] = cached[1]
        return result

    def file_of(self, sheet: str) -> Path:
        return next(p for p in self._sheets() if p.relative_to(self.folder).with_suffix("").as_posix() == sheet)

    def sheet(self, name: str) -> str:
        names = list(self.docs())
        key = name.strip().casefold().removesuffix(".schdoc")
        if match := next((n for n in names if n.casefold() == key), None):
            return match
        raise EditError(f'No sheet "{name}". Sheets: {", ".join(names)}')

    def parameters(self) -> dict[str, str]:
        return dict(AltiumPrjPcb(self.project).parameters)

    def nets(self) -> Nets:
        key = tuple(_digest(path) for path in [self.project, *self._sheets()])
        nets = self._nets.pop(key, None) or Nets.read(self.project)
        self._nets[key] = nets
        while len(self._nets) > 4:
            del self._nets[next(iter(self._nets))]
        return nets

    def apply(self, edit: Callable[[Docs], Change]) -> dict:
        """Make an edit, save it, and take it back if the connections are not what they should be."""
        before = self.nets()
        try:
            docs = self.docs()
            change = edit(docs)
            files = [self.file_of(sheet) for sheet in change.sheets]
            step = self.folder / MARKER / f"{len(self.steps) + 1:04}"
            # What a crash between two edits may have left behind.
            shutil.rmtree(step, ignore_errors=True)
            for file in files:
                kept = step / file.relative_to(self.folder)
                kept.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(file, kept)
            try:
                for sheet, file in zip(change.sheets, files, strict=True):
                    fresh = step / "new" / file.name
                    fresh.parent.mkdir(exist_ok=True)
                    docs[sheet].save(fresh)
                    os.replace(fresh, file)
                after = self.nets()
                if problem := change.check(before, after):
                    raise EditError(f"Nothing was changed: {problem}")
            except BaseException:
                self._restore(step)
                raise
            shutil.rmtree(step / "new", ignore_errors=True)
        except BaseException:
            # The edit may have got halfway through changing the loaded sheets.
            self._docs.clear()
            raise
        for sheet in change.sheets:
            del self._docs[sheet]
        saved = {file.relative_to(self.folder).as_posix(): _digest(file) for file in files}
        self.steps.append({"summary": change.summary, "files": saved})
        self._save_state()
        result = {"done": change.summary, **change.details, "net_changes": diff(before, after) or "none"}
        if change.notes:
            result["notes"] = change.notes
        return result

    def apply_board(self, edit: Callable[[Board], BoardChange], name: str | None = None) -> dict:
        """Make an edit of a board, save it, and take it back if it shorts two nets."""
        file = self.board_file(name)
        try:
            before = self.problems(file)
            unchecked = None
        except Exception as error:  # The check is the library's, and a board it cannot read must stay editable.
            before, unchecked = [], f"{type(error).__name__}: {error}"
        # Read anew, so that an edit that fails halfway leaves nothing behind in memory.
        board = Board(file)
        change = edit(board)
        step = self.folder / MARKER / f"{len(self.steps) + 1:04}"
        shutil.rmtree(step, ignore_errors=True)
        kept = step / file.relative_to(self.folder)
        kept.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(file, kept)
        try:
            fresh = step / "new" / file.name
            fresh.parent.mkdir(exist_ok=True)
            with warnings.catch_warnings():
                warnings.simplefilter("ignore")
                board.doc.save(fresh)
            os.replace(fresh, file)
            after = [] if unchecked else self.problems(file)
            shorts = [problem.text for problem in (Counter(after) - Counter(before)).elements() if problem.kind == "short"]
            if shorts and not change.shorts_allowed:
                more = f" and {len(shorts) - 5} more" if len(shorts) > 5 else ""
                raise EditError(f"Nothing was changed: it would make a short circuit. {'; '.join(shorts[:5])}{more}")
        except BaseException:
            self._restore(step)
            raise
        shutil.rmtree(step / "new", ignore_errors=True)
        self.steps.append({"summary": change.summary, "files": {file.relative_to(self.folder).as_posix(): _digest(file)}})
        self._save_state()
        if unchecked:
            check: object = f"The board could not be checked ({unchecked}). Run the design rule check in Altium."
        else:
            check = compare(before, after) or "no new problems"
        result = {"done": change.summary, **change.details, "board_check": check}
        if change.notes:
            result["notes"] = change.notes
        return result

    def undo(self) -> str:
        if not self.steps:
            raise EditError("There is nothing to undo.")
        saved = self.steps[-1]["files"]
        # Undo puts back whole files, so it would take the user's own work in Altium with it.
        if changed := [name for name, digest in saved.items() if _digest(self.folder / name) != digest]:
            raise EditError(f"{', '.join(changed)} was changed by another program after the last edit, undo would lose that.")
        self._restore(self.folder / MARKER / f"{len(self.steps):04}")
        summary = self.steps.pop()["summary"]
        self._save_state()
        return summary

    def _restore(self, step: Path) -> None:
        shutil.rmtree(step / "new", ignore_errors=True)
        for kept in [path for path in step.rglob("*") if path.is_file()]:
            os.replace(kept, self.folder / kept.relative_to(step))
        shutil.rmtree(step, ignore_errors=True)
        self._docs.clear()
        self._boards.clear()

    def _save_state(self) -> None:
        fresh = self._state_file.with_suffix(".new")
        fresh.write_text(json.dumps(self._state, indent=1), "utf-8")
        os.replace(fresh, self._state_file)
