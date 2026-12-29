"""Talks to the server the way Claude Code does."""

import base64
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

from mcp import Client, StdioServerParameters, stdio_client
from project import make_project


class ServerTest(unittest.IsolatedAsyncioTestCase):
    async def test_a_session(self):
        with tempfile.TemporaryDirectory() as folder:
            project = make_project(Path(folder) / "board")
            # The installed program, to test an installer.
            program = [exe] if (exe := os.environ.get("ALTIUM_EDITOR_EXE")) else [sys.executable, "-m", "altium_editor.server"]
            command = StdioServerParameters(command=program[0], args=[*program[1:], str(project)])
            async with Client(stdio_client(command)) as client:

                async def call(name: str, **arguments):
                    result = await client.call_tool(name, arguments)
                    self.assertFalse(result.is_error, result.content)
                    return json.loads(result.content[0].text)

                refused = await client.call_tool("find_parts", {})
                self.assertTrue(refused.is_error)
                self.assertIn("start_edit", refused.content[0].text)

                started = await call("start_edit")
                self.assertNotEqual(Path(started["copy"]).parent, project.parent.resolve())
                self.assertEqual((await call("find_parts", text="10k"))["total"], 3)
                pulled = await call("pull_pin", designator="U1", pin="PA0", net="3V3", value="10k")
                self.assertEqual(pulled["part"]["designator"], "R13")
                pin = (await call("get_part", designator="U1", pin="PA0"))["pins"]["U1.1"]
                self.assertEqual(pin["connects_to"], ["R13.1"])
                changes = await call("changes")
                self.assertEqual((changes["parts_added"], changes["parts_removed"]), (["R13"], []))
                picture = await client.call_tool("view", {"around": "R13"})
                self.assertTrue(base64.b64decode(picture.content[0].data).startswith(b"\x89PNG"))
                plan = await call("write_to_original")
                self.assertEqual((plan["written"], plan["would_replace"]), ("nothing yet", ["Main.SchDoc"]))
                self.assertEqual((await call("changes"))["parts_added"], ["R13"])
                await call("undo")
                self.assertEqual((await call("changes"))["net_changes"], "none")

                await call("pull_pin", designator="U1", pin="PA0", net="3V3", value="10k")
                done = await call("write_to_original", code=(await call("write_to_original"))["code"])
                self.assertTrue((Path(done["backup"]) / "Main.SchDoc").is_file())
                after = await call("changes")
                self.assertEqual((after["parts_added"], after["edits"], after["net_changes"]), ([], [], "none"))


if __name__ == "__main__":
    unittest.main()
