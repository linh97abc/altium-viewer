"""Tells Claude Code and Claude Desktop where the editor is, for people who do not edit configuration files."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

NAME = "altium-edit"


def _program() -> str:
    # The installed program, or the script that pip made.
    return sys.executable if getattr(sys, "frozen", False) else str(Path(sys.argv[0]).absolute())


def _is_ours(entry: object) -> bool:
    command = entry.get("command") if isinstance(entry, dict) else None
    return isinstance(command, str) and os.path.normcase(command) == os.path.normcase(_program())


# --- Claude Code: through its own command, because it keeps much more than this in its file --------------------


def _find_claude_code() -> list[str]:
    home = Path.home()
    places = [home / ".local/bin/claude.exe", home / ".local/bin/claude"]
    if roaming := os.environ.get("APPDATA"):
        places.append(Path(roaming) / "npm/claude.cmd")
    # The extension for VS Code and its relatives brings the command along, but not on the PATH.
    bundled = [
        path
        for editor in (".vscode", ".vscode-insiders", ".cursor", ".windsurf")
        for path in (home / editor / "extensions").glob("anthropic.claude-code-*/resources/native-binary/claude*")
        if path.name in ("claude", "claude.exe")
    ]
    places += sorted(bundled, key=lambda path: path.stat().st_mtime, reverse=True)
    found = [shutil.which("claude"), *(str(path) for path in places if path.is_file())]
    return list(dict.fromkeys(path for path in found if path))


def _claude_code(command: str, *arguments: str) -> bool:
    hidden = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    try:
        return not subprocess.run([command, *arguments], capture_output=True, timeout=60, creationflags=hidden).returncode
    except (OSError, subprocess.TimeoutExpired):
        return False


def _claude_code_entry() -> object:
    folder = os.environ.get("CLAUDE_CONFIG_DIR")
    try:
        config = json.loads(((Path(folder) if folder else Path.home()) / ".claude.json").read_text("utf-8"))
        return config["mcpServers"][NAME]
    except (OSError, ValueError, KeyError, TypeError):
        return None


def _connect_claude_code() -> bool | None:
    """Whether it is connected now, or None without Claude Code on this computer."""
    commands = _find_claude_code()
    if not commands:
        return None
    entry = _claude_code_entry()
    if _is_ours(entry):
        return True
    for command in commands:
        if entry is not None:
            # From a former place of the editor. The command refuses to replace it.
            _claude_code(command, "mcp", "remove", "-s", "user", NAME)
        if _claude_code(command, "mcp", "add", "-s", "user", NAME, _program()):
            return True
    return False


def _disconnect_claude_code() -> None:
    if _is_ours(_claude_code_entry()):
        any(_claude_code(command, "mcp", "remove", "-s", "user", NAME) for command in _find_claude_code())


# --- Claude Desktop: has no command for this, only a file --------------------------------------------------------


def _desktop_folders() -> list[Path]:
    folders = []
    if local := os.environ.get("LOCALAPPDATA"):
        # Installed as a Windows package it reads the file here, although its Edit Config button may open the one below.
        folders += [package / "LocalCache/Roaming/Claude" for package in Path(local, "Packages").glob("Claude_*")]
    if roaming := os.environ.get("APPDATA"):
        folders += [folder for folder in [Path(roaming, "Claude")] if folder.is_dir()]
    if sys.platform == "darwin":
        folders += [folder for folder in [Path.home() / "Library/Application Support/Claude"] if folder.is_dir()]
    return folders


def _change_desktop(folder: Path, connect: bool) -> bool:
    """Add or remove the editor and leave everything else in the file as it is."""
    file = folder / "claude_desktop_config.json"
    try:
        text = file.read_text("utf-8-sig") if file.is_file() else ""
        config = json.loads(text) if text.strip() else {}
        servers = config.setdefault("mcpServers", {})
        # When disconnecting, an entry for another installation of the editor stays.
        if _is_ours(servers.get(NAME)) == connect:
            return True
        if connect:
            servers[NAME] = {"command": _program()}
        else:
            del servers[NAME]
        folder.mkdir(parents=True, exist_ok=True)
        if text:
            shutil.copyfile(file, file.with_name(file.name + ".before-altium-edit"))
        fresh = file.with_name(file.name + ".new")
        fresh.write_text(json.dumps(config, indent=2, ensure_ascii=False), "utf-8")
        os.replace(fresh, file)
        return True
    except (OSError, ValueError, AttributeError, TypeError):
        # Not a file that this understands; better to leave it alone.
        return False


# --- commands ------------------------------------------------------------------------------------------------------


def connect() -> int:
    """Connect every Claude on this computer and say what came of it. Returns 0 when at least one is connected."""
    code = _connect_claude_code()
    folders = _desktop_folders()
    desktop = all([_change_desktop(folder, True) for folder in folders]) if folders else None
    # No paths here: the installer reads this, and a user name can hold any letter.
    print({True: "Claude Code: connected. Start a new conversation.", False: "Claude Code: FAILED.", None: "Claude Code: not found."}[code])
    print(
        {
            True: "Claude Desktop: connected. Quit it completely, also with its icon next to the clock, and open it again.",
            False: "Claude Desktop: FAILED, its configuration file could not be changed.",
            None: "Claude Desktop: not found.",
        }[desktop]
    )
    return 0 if code or desktop else 1


def disconnect() -> int:
    _disconnect_claude_code()
    for folder in _desktop_folders():
        _change_desktop(folder, False)
    return 0


def run(arguments: list[str]) -> int | None:
    """Do what the command line asks for, or return None when it asks for the server."""
    if arguments[:1] == ["--disconnect"]:
        return disconnect()
    if arguments[:1] != ["--connect"]:
        return None
    result = connect()
    if "--wait" in arguments:
        if result:
            print("\nInstall Claude Desktop or Claude Code, open it once, then run this again.")
        input("\nPress Enter to close this window.")
    return result
