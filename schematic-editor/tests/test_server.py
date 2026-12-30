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

    async def test_a_session_on_the_board(self):
        with tempfile.TemporaryDirectory() as folder:
            project = make_project(Path(folder) / "board")
            program = [exe] if (exe := os.environ.get("ALTIUM_EDITOR_EXE")) else [sys.executable, "-m", "altium_editor.server"]
            command = StdioServerParameters(command=program[0], args=[*program[1:], str(project)])
            async with Client(stdio_client(command)) as client:

                async def call(name: str, **arguments):
                    result = await client.call_tool(name, arguments)
                    self.assertFalse(result.is_error, result.content)
                    return json.loads(result.content[0].text)

                self.assertEqual((await call("start_edit"))["boards"], ["Board.PcbDoc"])
                info = await call("board_info")
                self.assertEqual((info["size"], info["copper_layers"]), ("50.8 x 38.1 mm", ["TOP", "BOTTOM"]))
                self.assertEqual(info["problems"], {"short": 0, "clearance": 0, "unrouted": 1})
                self.assertEqual((await call("find_footprints", text="0603"))["total"], 4)
                part = await call("get_footprint", designator="R2")
                self.assertEqual(part["pads"]["2"], {"at": "25.4,13.462", "net": "3V3", "layer": "TOP", "size": "0.762 x 0.889"})
                self.assertEqual((await call("get_board_net", net="3v3"))["unrouted"], ["R1.2 and R2.2 are not connected (6.90 mm apart)"])
                self.assertEqual((await call("find_texts"))["texts"][0]["text"], "BOARD")

                routed = await call("add_track", points=["R2.2", "25.4,16.51", "27.94,16.51", "27.94,20.32"])
                self.assertEqual(routed["board_check"], {"unrouted": {"now": 0, "solved": 1}})
                refused = await client.call_tool("add_track", {"points": ["23,20.32", "28,20.32"], "layer": "TOP", "net": "GND"})
                self.assertTrue(refused.is_error)
                self.assertIn("short circuit", refused.content[0].text)
                moved = await call("move_footprint", designator="R3", by="0,-3", side="bottom")
                self.assertEqual(moved["footprint"]["side"], "bottom")
                for arguments in ({"around": "R3", "side": "bottom"}, {"region": [20, 8, 32, 24]}, {}):
                    caption, image = (await client.call_tool("view_board", arguments)).content
                    self.assertIn("seen from the top", caption.text)
                    self.assertTrue(base64.b64decode(image.data).startswith(b"\x89PNG"))
                self.assertEqual((await call("check_board"))["list"], [])

                await call("pull_pin", designator="U1", pin="PA0", net="3V3", value="10k")
                updated = await call("update_board")
                self.assertEqual([entry["designator"] for entry in updated["footprints_added"]], ["R13"])
                changes = await call("changes")
                self.assertEqual(len(changes["edits"]), 4)
                self.assertEqual(changes["board_changes"]["Board.PcbDoc"]["unrouted"]["now"], 2)
                plan = await call("write_to_original")
                self.assertEqual(plan["would_replace"], ["Main.SchDoc", "Board.PcbDoc"])
                await call("undo")
                self.assertEqual((await call("find_footprints", text="R13"))["total"], 0)


if __name__ == "__main__":
    unittest.main()
