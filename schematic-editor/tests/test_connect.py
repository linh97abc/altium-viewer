import contextlib
import io
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from altium_editor import connect

PROGRAM = str(Path("/programs/Nguyễn/editor.exe"))


class ConnectTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.home = Path(temporary.name)
        self.roaming, self.local = self.home / "Roaming", self.home / "Local"
        self.calls: list[list[str]] = []
        for patch in (
            mock.patch.dict(os.environ, {"APPDATA": str(self.roaming), "LOCALAPPDATA": str(self.local), "PATH": "", "CLAUDE_CONFIG_DIR": ""}),
            mock.patch.object(Path, "home", lambda: self.home),
            mock.patch.object(sys, "platform", "win32"),
            mock.patch.object(connect, "_program", lambda: PROGRAM),
            mock.patch.object(connect, "_claude_code", self.claude_code),
        ):
            patch.start()
            self.addCleanup(patch.stop)

    def claude_code(self, command: str, *arguments: str) -> bool:
        self.calls.append([Path(command).name, *arguments])
        return True

    def run_connect(self) -> tuple[int, str]:
        with contextlib.redirect_stdout(io.StringIO()) as out:
            return connect.connect(), out.getvalue()

    def desktop(self, folder: Path, text: str | None = None) -> Path:
        folder.mkdir(parents=True)
        file = folder / "claude_desktop_config.json"
        if text is not None:
            file.write_text(text, "utf-8")
        return file

    def test_without_any_program(self):
        code, said = self.run_connect()
        self.assertEqual(code, 1)
        self.assertEqual(said.count("not found"), 3)
        self.assertEqual(self.calls, [])

    def test_desktop_keeps_what_was_there(self):
        before = '\ufeff{"theme": "dark", "mcpServers": {"other": {"command": "x"}}}'
        file = self.desktop(self.roaming / "Claude", before)
        self.assertEqual(self.run_connect()[0], 0)
        config = json.loads(file.read_text("utf-8"))
        self.assertEqual(config, {"theme": "dark", "mcpServers": {"other": {"command": "x"}, "altium-edit": {"command": PROGRAM}}})
        self.assertEqual((file.parent / "claude_desktop_config.json.before-altium-edit").read_text("utf-8"), before)
        connect.disconnect()
        self.assertEqual(json.loads(file.read_text("utf-8")), {"theme": "dark", "mcpServers": {"other": {"command": "x"}}})

    def test_desktop_as_a_windows_package(self):
        (self.local / "Packages/Claude_abc").mkdir(parents=True)
        old = self.desktop(self.roaming / "Claude")
        self.assertEqual(self.run_connect()[0], 0)
        for file in (old, self.local / "Packages/Claude_abc/LocalCache/Roaming/Claude/claude_desktop_config.json"):
            self.assertEqual(json.loads(file.read_text("utf-8"))["mcpServers"]["altium-edit"]["command"], PROGRAM)

    def test_leaves_a_file_that_it_does_not_understand(self):
        for text in ('{"mcpServers": {', "[]", '{"mcpServers": []}'):
            with self.subTest(text):
                file = self.roaming / "Claude/claude_desktop_config.json"
                file.parent.mkdir(parents=True, exist_ok=True)
                file.write_text(text, "utf-8")
                code, said = self.run_connect()
                self.assertEqual(code, 1)
                self.assertIn("Claude Desktop: FAILED", said)
                self.assertEqual(file.read_text("utf-8"), text)

    def servers(self, file: Path) -> dict:
        return json.loads(file.read_text("utf-8"))["mcpServers"]

    def test_antigravity(self):
        for sign in (".antigravity", ".gemini/config", ".gemini/antigravity", ".gemini/antigravity-ide", "Local/Programs/Antigravity IDE"):
            with self.subTest(sign), tempfile.TemporaryDirectory() as home:
                self.home = Path(home)
                (self.home / sign).mkdir(parents=True)
                with mock.patch.dict(os.environ, {"LOCALAPPDATA": str(self.home / "Local")}):
                    code, said = self.run_connect()
                self.assertEqual(code, 0)
                self.assertIn("Antigravity (Gemini): connected", said)
                self.assertEqual(self.servers(self.home / ".gemini/config/mcp_config.json"), {"altium-edit": {"command": PROGRAM}})
                self.assertFalse((self.home / ".gemini/antigravity/mcp_config.json").exists())

    def test_gemini_cli_is_not_antigravity(self):
        (self.home / ".gemini").mkdir()
        self.assertEqual(self.run_connect()[0], 1)
        self.assertEqual(list((self.home / ".gemini").iterdir()), [])

    def test_antigravity_keeps_what_was_there(self):
        fresh, former = (self.home / ".gemini" / folder / "mcp_config.json" for folder in ("config", "antigravity"))
        for file in (fresh, former):
            file.parent.mkdir(parents=True)
        fresh.write_text('{"mcpServers": {"other": {"serverUrl": "https://x"}}}', "utf-8")
        # Antigravity itself leaves an empty file.
        former.write_text("", "utf-8")
        self.assertEqual(self.run_connect()[0], 0)
        self.assertEqual(self.servers(fresh), {"other": {"serverUrl": "https://x"}, "altium-edit": {"command": PROGRAM}})
        self.assertEqual(self.servers(former), {"altium-edit": {"command": PROGRAM}})
        connect.disconnect()
        self.assertEqual(self.servers(fresh), {"other": {"serverUrl": "https://x"}})
        self.assertEqual(self.servers(former), {})

    def test_antigravity_with_a_link_between_its_files(self):
        fresh, former = (self.home / ".gemini" / folder / "mcp_config.json" for folder in ("config", "antigravity"))
        for file in (fresh, former):
            file.parent.mkdir(parents=True)
        fresh.write_text("{}", "utf-8")
        try:
            former.symlink_to(fresh)
        except OSError:
            self.skipTest("Windows allows links only to administrators and developers")
        self.assertEqual(self.run_connect()[0], 0)
        self.assertTrue(former.is_symlink())
        self.assertEqual(self.servers(fresh), {"altium-edit": {"command": PROGRAM}})

    def test_claude_code_from_the_vscode_extension(self):
        command = self.home / ".vscode/extensions/anthropic.claude-code-2.1.0/resources/native-binary/claude.exe"
        command.parent.mkdir(parents=True)
        command.touch()
        self.assertEqual(self.run_connect()[0], 0)
        add = ["claude.exe", "mcp", "add", "-s", "user", "altium-edit", PROGRAM]
        self.assertEqual(self.calls, [add])
        # Another installation is replaced, this one is left alone, with the project that it may have.
        config = self.home / ".claude.json"
        config.write_text(json.dumps({"mcpServers": {"altium-edit": {"command": "/old/editor"}}}), "utf-8")
        self.run_connect()
        self.assertEqual(self.calls[1:], [["claude.exe", "mcp", "remove", "-s", "user", "altium-edit"], add])
        connect.disconnect()
        self.assertEqual(len(self.calls), 3)
        config.write_text(json.dumps({"mcpServers": {"altium-edit": {"command": PROGRAM, "args": ["Board.PrjPcb"]}}}), "utf-8")
        self.run_connect()
        self.assertEqual(len(self.calls), 3)
        connect.disconnect()
        self.assertEqual(self.calls[3:], [["claude.exe", "mcp", "remove", "-s", "user", "altium-edit"]])


if __name__ == "__main__":
    unittest.main()
