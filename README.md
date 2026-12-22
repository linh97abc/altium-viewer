# Altium Viewer

App desktop (Tauri) để xem project Altium mà không cần cài Altium, kèm MCP server để Claude Code đọc cùng project đó. Chỉ đọc: không bao giờ ghi vào file thiết kế.

- **Schematic**: xem từng sheet, bấm vào dây hoặc linh kiện để xem kết nối, tìm theo tên, giá trị, footprint.
- **PCB**: bật/tắt lớp, nhìn từ mặt dưới, làm nổi một net hoặc linh kiện trên nền tối.
- **3D**: board và model STEP nhúng trong file PCB.
- **Chép ra ngoài**: tên, giá trị, part number, danh sách chân kèm net (dán thẳng vào bảng tính), chữ trên bản vẽ, hoặc một vùng thành ảnh PNG.
- **MCP**: 10 công cụ chỉ đọc, chạy độc lập, không cần mở app.

## Chạy

Cần Node.js 22.18 trở lên, Rust, và [các gói hệ thống của Tauri](https://tauri.app/start/prerequisites/).

```sh
npm install
npm run app                                # chạy bản phát triển
npm run tauri build -- --bundles deb       # bản cài đặt cho Linux (.deb)
npx tauri build --bundles nsis              # bản cài đặt cho Windows (.exe), chạy trên Windows
```

Bản cài đặt nằm trong `src-tauri/target/release/bundle/`. GitHub Actions cũng dựng sẵn cả hai bản (workflow **Linux** và **Windows**, mục Artifacts). Bản Windows cài cho riêng người dùng, không cần quyền admin. App nhận đường dẫn file làm tham số: `altium-viewer Board.PrjPcb`.

| Phím | Tác dụng |
|---|---|
| Ctrl+O | Mở project |
| Ctrl+F | Tìm linh kiện, net |
| F5 | Đọc lại file từ đĩa |
| F | Vừa khung |
| Page Up / Page Down | Sheet trước / sau |
| Esc | Bỏ chọn |
| Ctrl+C | Chép tên net, hoặc tên và giá trị của linh kiện đang chọn |
| Chuột phải | Menu chép những gì nằm dưới con trỏ (schematic, PCB 2D) |
| Shift + kéo | Chép vùng được khoanh thành ảnh (schematic, PCB 2D) |

## Kết nối Claude Code

Trong app, bấm **Kết nối Claude Code** để lấy lệnh có sẵn đường dẫn. Hoặc từ mã nguồn:

```sh
npm run build:mcp
claude mcp add altium -- node "$PWD/dist-mcp/altium-mcp.mjs" "/đường/dẫn/Board.PrjPcb"
```

Tham số cuối là project mặc định. Bỏ trống thì server tìm file `.PrjPcb` trong thư mục làm việc; mỗi công cụ cũng nhận `project` riêng. Server tự đọc lại khi file trên đĩa thay đổi.

| Công cụ | Trả về |
|---|---|
| `list_projects`, `project_info` | Các project trong thư mục; sheet, PCB, variant, cảnh báo |
| `search` | Linh kiện và net khớp từ khóa |
| `get_component` | Thông số, từng chân nối vào net nào và tới đâu |
| `get_net` | Mọi chân trên một net, qua tất cả các sheet |
| `get_sheet`, `get_bom` | Nội dung một sheet; BOM theo variant |
| `view_schematic`, `view_pcb` | Ảnh PNG, phóng vào linh kiện, net hoặc vùng chọn |
| `pcb_info` | Kích thước, lớp, vị trí linh kiện, net của từng pad |

## Giới hạn

- Kết nối đi qua **signal harness** chưa được dựng. Sheet lặp lại (**multi-channel**) chỉ hiện một kênh. Gặp hai trường hợp này, app và MCP đều cảnh báo.
- Không chạy DRC/ERC.

## Mã nguồn

- `src/core`: đọc project, dựng netlist, vẽ. Dùng chung cho app và MCP, không phụ thuộc giao diện.
- `src/app`: giao diện React. File được phân tích trong worker.
- `src/mcp`: MCP server (stdio).
- `src-tauri`: vỏ Tauri. Chỉ cho giao diện đọc `.PrjPcb`, `.SchDoc`, `.PcbDoc`.

```sh
npm test                                            # unit test, dùng schematic tự tạo
node scripts/check-netlist.ts Board.PrjPcb -v       # so netlist với net trên PCB của chính project
node scripts/check-models.ts Board.PcbDoc           # kiểm tra vị trí model 3D
node scripts/mcp-call.mjs Board.PrjPcb get_net '{"net":"GND"}'
```

`check-netlist` là cách kiểm tra tốt nhất khi sửa phần dựng netlist: PCB đã đồng bộ với schematic phải khớp 100%.

Phần đọc định dạng Altium dựa trên [altiumts](https://github.com/tscircuit/altiumts) (MIT). Model STEP được chuyển đổi bằng [occt-import-js](https://github.com/kovacsv/occt-import-js) (LGPL-2.1). Khi máy không có Arial hoặc Times New Roman, chữ được vẽ bằng [Liberation Sans và Liberation Serif](https://github.com/liberationfonts/liberation-fonts) (OFL-1.1, trong `assets/fonts`). Bản Sans đi kèm mang tên Viewer Sans vì đã sửa chữ `Ệ` nghiêng, xem `scripts/make-sans.py`.

## Giấy phép

[MIT](LICENSE). Các thư viện đi kèm giữ giấy phép riêng của chúng.
