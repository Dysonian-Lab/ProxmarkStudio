# ProxmarkStudio vs Phos5GUI audit (2026-12-15)

Commits audited: ProxmarkStudio `7cc70b3` (2026-12-02), Phos5GUI `aa9a06e` (2026-12-15, master incl. menu fix + iCLASS keys).

## ProxmarkStudio (fork) — what exists
Tauri 2 + Vue 3/Pinia/TS, Win/macOS/Linux/Android/iOS. Only 5 routes (`src/router.ts`): Home, Files, Settings, Terminal, Flash.
- Transports: USB serial (Android CDC-ACM bridge `plugins/tauri-plugin-transport`), BLE (PM5 BWM AE86/AE88 auto-detect `src/services/ble.ts:151-163`, NUS, generic UART), BT SPP, Wi-Fi/TCP (`tcp:host:port` in embedded client).
- Embedded client: `tauri-plugin-proxmark3` 0.2.8 static libpm3 (`src-tauri/Cargo.toml:26`, path `../_temp/plugin-crate/...` — build-time fetched, not in repo). Persistent session API `src/services/pm3.ts`: connect/disconnect/execute/execute_stream/input/version. Pinned client commit default `e28401f` (`src-tauri/build.rs:15-17`), overridable via `PM3_CLIENT_COMMIT`.
- Device overview hw version/status (`src/services/deviceInfo.ts`), xterm terminal w/ history/streaming (`src/views/TerminalView.vue`), workspace file manager + HTTP file manager w/ token (`src-tauri/src/files.rs`, `http_server.rs`), client resources download by commit w/ SHA-256 (`src-tauri/src/resources.rs`), guided firmware flashing desktop-only (`src-tauri/src/firmware.rs`, `src/views/FlashView.vue`), share sheet plugin, EN/zh i18n, themes, Android back handling, mock backend (`src/services/mockBackend.ts`).
- No scan/write wizard, no saved credentials, no history DB, no card-type logic, no PM5 panels, zero `pm5`/`icsd` UI references. Tests: 2 Rust tests + 1 signing script test.

## Phos5GUI — what exists
Tauri 2 + React 19/XState, Windows-first desktop. Core tabs SCAN/WRITE/ERASE/SAVED/HISTORY/SETTINGS/ADVANCED (`src/components/layout/Sidebar.tsx:28-36`).
- Execution model: spawns external `proxmark3.exe -p <port> -f -c <cmd>` per command + persistent session variant (`src-tauri/src/pm3/connection.rs:341,967-1069`). NOT portable to phone as-is.
- Command layer: `command_builder.rs` (1892 lines), `output_parser.rs` (4660), `mfdes.rs`, version/capability probe incl. NG protocol (`src-tauri/src/probe/`), feature gating (`src/utils/featureGating.ts`).
- Scan→copy wizard (`src/components/wizard/`, ScanStep 608 lines, `commands/scan.rs` 738, `commands/write.rs` 1021), card capabilities model (`src-tauri/src/cards/`), saved credentials + history in rusqlite (`src-tauri/src/db/`, `SavedView.tsx`, `HistoryView.tsx`), erase.
- Advanced: 21 tools (`AdvancedContainer.tsx:42-62`): 14B, 15693, FeliCa, iCLASS, ICS DECODER, LEGIC, Mifare View, Calypso, DESFire, ThinFilm, MAD, NFC, MFU, eMRTD, Smartcard, Antifuzz, T55xx, Trace, Lua, Firmware, Antenna&Tuning — each backed by `src-tauri/src/commands/*.rs`.
- PM5 panels inside Advanced (aa9a06e): BWM/CEP/FPGA/RGB LED/POWER/FACTORY/ANTENNA (`src/components/panels/*.tsx`, `src-tauri/src/pm5/*.rs`), ICS Decoder panel 1159 lines (`IcsDecoderPanel.tsx`: `pm5 icsd rd -b`, Nikola+DIY decode, BRUTE, Signal Health, HF/LF write+verify, save/export capture).
- PM5 provisioning/flasher (`src-tauri/src/flasher/`, never run end-to-end), version mediation modals, 420 Rust tests.

## Port candidates (phone), ranked
1. **ICS Decoder panel** — highest value, Andrew's differentiator. Logic is command-string + parse; port decode/parse TS, swap `run_raw_command` invoke for `pm3.ts execute()`. Blocker: embedded client commit e28401f must contain `pm5 icsd` (+ buffer `-b` is PR #4031, not master) → build plugin from Andrew's proxmark3 branch / set PM3_CLIENT_COMMIT. Nikola-over-CEP needs PM5 firmware side; phone only sends commands, transport-agnostic (USB/BLE/WiFi all work).
2. **SCAN identify + guided write** — port output_parser logic (pure parsing) + card capabilities; wizard UI rewritten Vue/mobile. Biggest chunk; do identify-only first.
3. **Saved credentials + history** — rusqlite schema portable; UI simple list/detail; share-sheet export exists in Studio.
4. **PM5 panels** (BWM/CEP/FPGA/RGB/POWER/FACTORY/ANTENNA) — thin command wrappers, easy; gate on Proxmark5 detection (model string lesson from Phos5GUI).
5. **Advanced tools subset** — iCLASS workbench, DESFire, T55xx, MFU, 15693 first; rest later. Each = command templates + parser.
6. **Erase, antenna tuning** — small.
Not porting: external-exe spawning, DLL bundle, Windows portable layout, Matrix/CRT theme, desktop provisioning (Studio flashing already covers desktop; phone flashing = later/none), iCopy-X anything.

## Gaps / risks
- **Embedded client provenance**: plugin crate fetched into `_temp/` at build; resources/firmware resolved from plugin GitHub releases by commit. Andrew's icsd/buffer code requires custom plugin build + matching resources/firmware bundles, or those features silently absent. This is THE gating item.
- **Fork staleness — corrected 2026-12-15 16:35 PST**: fork and upstream (RfidResearchGroup/ProxmarkStudio) are both at `7cc70b3d0d9e7f08b94dad48cfb8c22c85709ba4`, 129 commits. The fork is not behind and no sync/rebase is needed before starting. The WiFi/BLE improvements Andrew cited are not evidence of Studio upstream movement; do not claim they are in Studio without checking the PM5/BWM side separately.
- **React→Vue rewrite**: no component reuse; reuse is logic (parsers, command templates, decode tables, schemas), not UI. Budget accordingly.
- **BLE throughput/latency**: autopwn/hardnested-class ops over BLE UART will be slow/fragile; WiFi/TCP and USB preferred for heavy ops; UI must say so.
- **Session model change**: Studio persistent session vs Phos per-command process; parsers assuming process-exit completion need rework for stream completion. Define explicit prompt/sentinel/terminator handling for `pm5 icsd` and other commands early so mobile parsing neither hangs nor truncates streaming output.
- **ICS port fidelity**: carry exact decoder format slices, sentinel/Blk7 handling, Hex# non-gating, LF validated 26-bit H10301 only, and HF write gating from Phos5GUI/decoder ground truth; do not re-derive on phone.
- **Signing/release**: Android AAB unsigned, private signing repo flow (`docs/RELEASE_SIGNING.md`); sideload APK fine for Andrew, Play = separate decision.
- **Known Phos defects not to copy**: T5577 footgun (parked), autopwn key-file save failure (cause unverified), `--ki 0` hardcoding sites.
- Tests: Studio near-zero coverage; port parsers with Phos fixtures/tests (420 Rust tests are the asset).

## Phases
0. No fork sync needed (fork = upstream `7cc70b3`, checked 2026-12-15). Build Android APK from fork; verify on Android phone: USB + BLE + WiFi connect, hw version, terminal. Hard gate before ICS UI: prove embedded client contains `pm5 icsd` and buffer `-b`, or identify exact `PM3_CLIENT_COMMIT`/branch/custom plugin build required.
1. Custom embedded client from Andrew's proxmark3 branch (icsd + buffer), resources bundle; ICS Decoder panel (read/decode/save, then write/verify).
2. SCAN identify (LF/HF) + saved credentials/history.
3. Guided write/erase for common blanks; PM5 panels.
4. Advanced subset (iCLASS, DESFire, T55xx, MFU, 15693), antenna tuning.
5. Polish: i18n strings for new views, error/transport guidance, release packaging decision.
