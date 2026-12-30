# Altium Viewer

A desktop app (Tauri) for viewing Altium projects without Altium installed, plus an MCP server that lets Claude Code, or Gemini in Google Antigravity, read the same projects. Both are read-only: they never write to your design files. A separate, optional tool lets them [edit a copy of a schematic and its PCB](#editing-a-schematic-and-its-pcb).

- **Schematic**: browse the sheets, click a wire or a component to see its connections, search by name, value or footprint.
- **PCB**: switch layers on and off, view the board from the bottom, highlight a net or a component against a dimmed board.
- **3D**: the board with the STEP models embedded in the PCB file.
- **Checks**: net labels and wire ends that connect to nothing, sheet entries that do not match the ports of their child sheet, overlapping text and other drafting problems. Click one to see where it is and how to correct it.
- **Copy**: names, values, part numbers, pin lists with their nets (ready to paste into a spreadsheet), text on the drawing, or any area as a PNG image.
- **MCP**: 12 read-only tools that work on their own, without the app running.

## Getting started

You need Node.js 22.18 or later, Rust, and [Tauri's system packages](https://tauri.app/start/prerequisites/).

```sh
npm install
npm run app                                # run the development version
npm run tauri build -- --bundles deb       # installer for Linux (.deb)
npx tauri build --bundles nsis             # installer for Windows (.exe), run on Windows
```

The installers end up in `src-tauri/target/release/bundle/`. GitHub Actions builds both as well: for each release, see [Releases](https://github.com/linh97abc/altium-viewer/releases); for each push to `main`, see the Artifacts of the **Linux** and **Windows** workflows. The Windows installer is per user and needs no administrator rights. The app takes a file path as an argument: `altium-viewer Board.PrjPcb`.

| Key | Action |
|---|---|
| Ctrl+O | Open a project |
| Ctrl+F | Find components and nets |
| F5 | Read the files from disk again |
| F | Fit the drawing to the window |
| Page Up / Page Down | Previous / next document |
| Esc | Clear the selection |
| Ctrl+C | Copy the name of the selected net, or the name and value of the selected component |
| Right click | Menu to copy what is under the pointer (schematic, 2D PCB) |
| Shift + drag | Copy the marked area as an image (schematic, 2D PCB) |

## Connecting Claude Code

In the app, click **Connect Claude Code** to get the command with the paths filled in. Or, from the source code:

```sh
npm run build:mcp
claude mcp add altium -- node "$PWD/dist-mcp/altium-mcp.mjs" "/path/to/Board.PrjPcb"
```

The last argument, here and below, is the default project. Without it, the server looks for a `.PrjPcb` file in the working directory; each tool that reads a project also accepts its own `project`. The server reloads a project when its files change on disk.

| Tool | Returns |
|---|---|
| `list_projects`, `project_info` | The projects in a folder; sheets, PCBs, variants, warnings |
| `search` | Components and nets that match a text |
| `get_component` | Parameters, and for each pin its net and what it connects to |
| `get_net` | Every pin on a net, across all sheets |
| `get_sheet`, `get_bom` | The contents of a sheet; the BOM, optionally for a variant |
| `check_schematic` | Drafting problems on the sheets, with where they are and what to change |
| `check_hierarchy` | Sheet entries and ports that do not match, missing child sheets, conflicting harness types |
| `view_schematic`, `view_pcb` | A PNG image, zoomed in on a component or net; for schematics also on a region |
| `pcb_info` | Board size, layers, component placement, the net of each pad |

## Connecting Gemini (Antigravity)

In the app, click **Connect Gemini** to get the configuration with the paths filled in. In the agent panel of Antigravity, open **…** › **MCP Servers** › **Manage MCP Servers** › **View raw config** and add it there. The file is `~/.gemini/config/mcp_config.json`:

```json
{
  "mcpServers": {
    "altium": { "command": "node", "args": ["/path/to/altium-mcp.mjs", "/path/to/Board.PrjPcb"] }
  }
}
```

Then close Antigravity completely and open it again. The tools are the same as above.

## Editing a schematic and its PCB

`schematic-editor` is a second MCP server, written in Python on top of [altium-monkey](https://pypi.org/project/altium-monkey/). It is not part of the app and has an installer of its own. It takes requests such as "pull PB13 of U6 up to 3V3 through 10k": it copies a 10k resistor that the project already uses, finds room for it, and draws the wire and the power port. On the PCB it moves footprints, routes tracks and vias by hand, edits texts, and brings new parts and nets over from the schematic.

**On Windows**, download `altium-schematic-editor_..._x64-setup.exe` from [Releases](https://github.com/linh97abc/altium-viewer/releases) and run it. It needs no administrator rights, no Python and no Node.js. It connects itself to Claude Code, Claude Desktop and Antigravity (Gemini) if they are installed; start a new conversation in Claude Code, or quit Claude Desktop or Antigravity completely and open it again. If you install one of them later, choose **Connect Altium Schematic Editor to Claude or Gemini** in the Start menu.

**From the source code**, you need Python 3.12 or later:

```sh
python3 -m venv schematic-editor/.venv
schematic-editor/.venv/bin/pip install ./schematic-editor
claude mcp add altium-edit -- "$PWD/schematic-editor/.venv/bin/altium-schematic-editor" "/path/to/Board.PrjPcb"
```

- All edits go to a copy of the project, by default in a folder next to it with `-edit` added to the name.
- It compares the netlist before and after every edit. An edit that would connect the wrong pins is refused.
- On the PCB it checks short circuits, clearances and unrouted connections before and after every edit, and says what is new and what is solved. An edit that would short two nets is refused.
- **Open the copy in Altium Designer and review it before you use it.** The files have been checked with this app, not with Altium.
- When you are satisfied, ask Claude or Gemini to write the changes to the original. It lists what will be replaced and asks first. Only the changed sheets and boards are replaced, including what you changed in the copy yourself, and the former ones are kept in a `-backup-` folder next to the project. It refuses if the original schematic or board has changed since it was copied. Close the project in Altium before, and open it again after.

| Tool | Does |
|---|---|
| `start_edit` | Copies the project, or continues with the copy made earlier |
| `pull_pin` | Pulls a pin up or down through a new resistor |
| `add_part`, `add_wire`, `add_net_name` | Copies a part that is in the project; connects two places; adds a power port or net label |
| `set_parameter`, `remove_part`, `remove_drawing` | Changes a value or another parameter; removes a part, wire or name |
| `undo`, `changes` | Takes back the last edit; lists all differences from the original |
| `write_to_original` | Shows what would be replaced in the original, and replaces it once you agree |
| `find_parts`, `get_part`, `view` | Parts and their positions; pins with their nets; a PNG image |

It can only add parts that the project already contains. It cannot draw buses or signal harnesses, nor copy a part that is drawn as several gates.

For the PCB, with places in mm from the lower left corner of the board, seen from the top:

| Tool | Does |
|---|---|
| `board_info`, `find_footprints`, `get_footprint`, `get_board_net` | Size, layers and problems; footprints and their places; pads with their nets; what a net connects and what is still unrouted |
| `check_board`, `view_board` | Short circuits, clearances and unrouted connections; a PNG image with a grid in mm |
| `move_footprint` | Moves, turns or flips a footprint, with its pads, silkscreen and 3D model |
| `add_track`, `add_via`, `remove_copper`, `set_track_width` | Routes from pad to pad through the points given; removes a segment, a whole track or a via |
| `find_texts`, `add_text`, `edit_text`, `remove_text` | Texts on the board, also the place and size of a designator |
| `update_board` | Adds the footprints of new schematic parts and gives every pad the net of its pin, like Update PCB Document in Altium |

`undo`, `changes` and `write_to_original` cover the board as well.

- There is no autorouter: a track goes through the points it is given. Tracks do not follow a footprint that moves; the check lists them as unrouted, or refuses the move if they would short.
- Polygon pours are not poured again. Do that in Altium with Tools > Polygon Pours > Repour All.
- `update_board` puts new footprints next to the board, to be put in place with `move_footprint`. It takes a footprint from a part of the same kind on the board, or from a `.PcbLib` of the project. It does not remove footprints, rename them or change design rules.
- The check knows short circuits, clearances and unrouted connections, by the rules of the board. It is not Altium's design rule check: run that before you order boards.

## Limitations

- Connections that run through a **signal harness** are not resolved. Of a repeated sheet (**multi-channel**), only one channel is shown. The app and the MCP server warn you in both cases.
- There is no DRC or ERC. The checks look at the drawing and at the sheet hierarchy only, and they measure text with the widths of Arial and Times New Roman, so an overlap may be a little larger or smaller than in Altium. `.Harness` files are not compared with the sheets.

## Source code

- `src/core`: reads projects, builds the netlist, draws. Shared by the app and the MCP server, independent of the user interface.
- `src/app`: the React user interface. Files are parsed in a worker.
- `src/mcp`: the MCP server (stdio).
- `schematic-editor`: the MCP server that edits a copy of a schematic and its PCB (Python).
- `src-tauri`: the Tauri shell. It only lets the user interface read `.PrjPcb`, `.SchDoc` and `.PcbDoc` files.

```sh
npm test                                            # unit tests, on generated schematics
node scripts/check-netlist.ts Board.PrjPcb -v       # compare the netlist with the nets on the project's own PCB
node scripts/check-models.ts Board.PcbDoc           # check the placement of the 3D models
node scripts/mcp-call.mjs Board.PrjPcb get_net '{"net":"GND"}'
```

The schematic editor has its own tests:

```sh
cd schematic-editor && .venv/bin/python -m unittest discover tests
```

The **Windows schematic editor** workflow runs them too, then makes the installer with PyInstaller and Inno Setup (`schematic-editor/installer`) and tries it. The editor has its own version, in `schematic-editor/pyproject.toml`.

`check-netlist` is the best check after changing how the netlist is built: a PCB that is in sync with its schematic must match 100%.

To publish a release, raise the version and push its tag. The **Release** workflow then builds and tests all installers and attaches them to a new GitHub release:

```sh
npm version patch          # or minor, major: changes package.json, commits and tags
git push --follow-tags
```

Reading the Altium formats builds on [altiumts](https://github.com/tscircuit/altiumts) (MIT). STEP models are converted with [occt-import-js](https://github.com/kovacsv/occt-import-js) (LGPL-2.1). On computers without Arial or Times New Roman, text is drawn with [Liberation Sans and Liberation Serif](https://github.com/liberationfonts/liberation-fonts) (OFL-1.1, in `assets/fonts`). The bundled Sans is named Viewer Sans because its italic `Ệ` has been repaired, see `scripts/make-sans.py`.

The checks in `src/core/checks` are a TypeScript port of those of [altium-mcp](https://github.com/coffeenmusic/altium-mcp) (MIT, see `src/core/checks/issue.ts`).

## License

[MIT](LICENSE). Bundled libraries keep their own licenses.

The source of the schematic editor is MIT as well, but it needs altium-monkey, which is licensed under the AGPL-3.0-or-later. Its Windows installer contains both and is therefore distributed as a whole under the AGPL-3.0-or-later. It also installs that licence, the licences of all other parts, and the source.
