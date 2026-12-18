# ProxmarkStudio GUI — Corrected Implementation Plan

Plan file: `proxmarkstudio-enhanced-gui-plan.md`. Andrew places this exact file in `D:\kilocode\ProxmarkStudio` with exactly that filename before any Kilo Code handoff. No `(2)`, no `_2`, no older copy.

Status: BRAKES ON. No new Kilo Code pass, build, or merge until Andrew reviews this corrected plan. This plan replaces the earlier phased plan. Earlier drip phases, invented Advanced layout, Android-only framing, and stale gates are deleted, not carried forward.

## 0. Ground truth and current state

- Working repo: `D:\kilocode\ProxmarkStudio`, Dysonian-Lab fork, base `7cc70b3`, Tauri 2 + Vue 3/Pinia/TypeScript. GUI work is local and uncommitted; GitHub fork main has no GUI commits.
- Reference repo: `D:\kilocode\phos5gui` at `aa9a06e`, read-only. Phos5GUI is React; Studio is Vue. React components do not transfer. Structure, layout, grouping, button names/order, command strings, parsers, fixtures, and workflow logic transfer as specification and must be reimplemented in Vue. No invented layout.
- Upstream: `RfidResearchGroup/ProxmarkStudio` main `690dae2`, v0.0.28, README plugin 0.2.9, but `src-tauri/build.rs` still defaults `PM3_CLIENT_COMMIT` to `e28401f`. Plugin bump alone does not prove newer client or `pm5 icsd`. Do not rebase or drop proven custom client on that assumption.
- Andrew device-reported custom embedded client (verification artifact: his 2026-12-16 `hw version`/`pm5 icsd who` device test; re-verify before relying): icsd-buffer source, `pm5 icsd who` -> `ISE`, client/ARM hash match, SCAN EM410x works, BLE works. Crate tree is merged overlay with 6 unidentified extra files; not clean until identified. `scripts/update-client.ps1` exists, unrun.
- Device-proven defects 2026-12-17: Advanced huge invented command list, PM5/iCS buried and stale output, SCAN actions vertical column, EM410x ID truncation in Emulate, Back to Home, SAVED/HISTORY silent, Busy stuck. READ/WRITE/VERIFY worked once in SCAN. Progress worked.
- Salvageable: Studio shell, transports, embedded custom client, scan pipeline, lock, menu concept, saved/history data model. Not salvageable as-is: Advanced layout, navigation wiring, action grid CSS, ID handling, silent taps. Fix those; do not restart the project from scratch. This is distinct from the user-facing Stop-unverified recovery instruction in section 4.2.

### 0.1 Preflight gate — verify before reading or editing

Muse cannot see Andrew's D: drive. Paths/commits below are claims to verify, not facts KC may assume. Before any Phos5GUI read or Studio edit, KC must report exact output and STOP/edit nothing on mismatch:
- `D:\kilocode\ProxmarkStudio` exists; `git rev-parse HEAD`, branch, `git status --short`.
- `proxmarkstudio-enhanced-gui-plan.md` exists in repo root with exactly that filename.
- `D:\kilocode\phos5gui` exists; `git rev-parse HEAD` starts `aa9a06e`.
- Exact Phos5GUI Advanced files found, listed by path.
- Dirty-tree inventory: every modified/untracked file classified in-scope vs out-of-scope. Out-of-scope files (TerminalView.vue, i18n, Sidebar/TabBar, docs/scripts, `.kilo/`) reported separately, never silently absorbed, edited, staged, or claimed as this pass.
If any check fails: STOP, report exact path/error/output, invent nothing.

## 1. Product definition

One GUI entry beside Home, Files, Settings. Desktop sidebar and mobile tab bar. Title `GUI`. Existing Studio unchanged; terminal remains fallback. No Basic/Enhanced toggle, first-run choice, or route guard. Entering/leaving GUI never disconnects, restarts client, or loses terminal state.

GUI menu every entry/reactivation: SCAN / ADVANCED / SAVED / HISTORY tiles first. No auto-scan, no straight-to-SCAN.

Basics in first working build, no drip phases: SCAN, READ, WRITE, VERIFY, SAVE, LOAD, EMULATE, ERASE, SAVED, HISTORY, ADVANCED matching Phos5GUI structure, ICS DECODER. Matching embedded client is not a later phase.

Non-goals: external `proxmark3.exe`, DLL bundle, Windows portable layout, iCopy-X on-device UI, phone firmware flashing, theme replacement, massive upstream PR.

## 2. Cross-platform requirement

Studio supports Windows, Linux, macOS, Android, iOS. GUI must remain compilable for all supported platforms even though Andrew tests Windows/Android and has no Apple devices.

- Same GuiView component desktop/mobile. Sidebar + tab bar, mouse + touch, keyboard where applicable, narrow + wide viewports.
- No Android-only APIs, back-handler hacks, phone-only layout, or persistence assumptions. Platform behaviour only through existing capability flags (`src-tauri/src/system.rs`) and existing Studio patterns.
- Unsupported transport/feature: visible disabled with exact reason, never dead/silent control.
- Persistence platform-neutral workspace path; no Android-only storage hack that breaks desktop/iOS.
- `npx vue-tsc --noEmit` is TypeScript evidence only, not cross-platform or device proof. Reports state platforms actually built/tested vs not built.

## 3. Layout specification

### 3.1 Shell and menu
- Nav Home / Files / GUI / Settings both sidebar and tab bar.
- GUI menu tiles SCAN / ADVANCED / SAVED / HISTORY. Desktop 4-across or 2x2, phone 2x2. Big touch/mouse targets, no long list.

### 3.2 SCAN
- Header: Back to GUI menu, connection/busy status.
- Progress full width: step percent running, 100% + finished status found/not-found/error/cancelled.
- Action grid seven buttons exactly: row 1 READ WRITE VERIFY ERASE, row 2 SAVE LOAD EMULATE. Equal cells, two rows phone, one/two rows desktop. Never vertical column, clipping, horizontal scroll, off-screen EMULATE.
- Loaded-card badge full-width own line.
- One raw output pane below grid, fills remaining height, scrolls, monospace, selectable/copyable. No STEP/COMMAND/%/STATUS table, no second raw pane.
- Dialogs centered modal, max-width, viewport-safe, scrollable, above tab bar/sidebar, fully visible phone/desktop.

### 3.3 ADVANCED — Phos5GUI ground truth, no invention
- Before editing Advanced, read Phos5GUI Advanced source at `aa9a06e` read-only and report exact structure: files, section/tab names, grouping, button names/order, input fields, output placement, PM5/iCS placement.
- Studio Advanced reimplements that structure in Vue, adapted only for responsive cross-platform shell. No invented LF/HF/EMU/FELICA tiles, no huge all-command list, unless Phos5GUI ground truth actually has that structure.
- Command run: clear prior Advanced output, Running exact command, fresh output only, lock/busy/cancel/timeout/error visible, lock released once. No stale scan/HF output under ICS Decoder.
- ICS DECODER naming and placement follow Phos5GUI/decoder ground truth. Enabled exact `pm5 icsd who`, `pm5 icsd rd -b`. Other icsd commands only if exact string verified; else visible disabled specific reason.

### 3.4 SAVED / HISTORY
- SAVED list name/date/type, tap load, delete, empty `No saved cards yet.`
- HISTORY newest first, command/result/date, empty `No history yet.`
- Back to GUI menu. No silent menu button.

### 3.5 Navigation
- Visible Back every sub-screen. Android/browser back same one-level rule: Advanced commands -> Advanced structure -> GUI menu; SCAN/SAVED/HISTORY -> GUI menu; Home only from GUI menu.
- Router + GuiView call path proven exact file:line. Dead window-event handlers are defects.

## 4. Behaviour specification

### 4.1 Scan pipeline
Existing-pipeline invariants, not newly re-measured hardware timings: sequential, single-flight, stop first found, cancel between steps, timeout await settlement before next, never overlap:
`hf 14a info` 23% 4s, `lf search` 33% 14s, `hf search` 53% 14s, `lf t55xx detect` 67% 4s, `lf em 4x05 info` 83% 4s, `hf felica reader` 90% 4s.
Markers from Phos5GUI parser ground truth, conservative, summary positive line only, ambiguous = not-found raw preserved. Lock failure zero commands, no release by non-owner. Terminal honours same lock.

### 4.2 Actions
All seven visible every card type; unavailable tap exact reason, zero commands, no silent tap.
- READ exact verified read/dump for identified type or disabled reason; never fake re-scan as read.
- SAVE inline dialog prefilled type+ID, Cancel `Save cancelled - nothing saved`, persistence proven kill/reopen.
- LOAD picker same saved data, empty message, loaded overrides scan for WRITE/VERIFY/EMULATE, new SCAN clears loaded.
- WRITE dialog exact command/instruction. Cancel `Write cancelled - no command run`. Confirm Running/Completed/Failed raw, `Write command completed - run Verify` unless raw proves success.
- VERIFY rescan exact PASS/FAIL expected/actual ID.
- ERASE t55xx only, Cancel `Erase cancelled - no command run`, Confirm `lf t55xx wipe`, then `Erase command completed - rescan to confirm blank`.
- EMULATE Stop `sendInput('\x03')` once, `Stopping...`, lock held to settlement, settled exact `Emulate stopped` only on executeStream promise settlement (no transport/process termination signal is claimed; pm3.ts read-only), 5s no settle exact `Stop unverified - command may still be running. Restart the app to recover.`, lock held, no force-unlock/double-release. Busy clears completion/failure except Stop-unverified.

### 4.3 Source/target and ID integrity
Blank t55xx is target, not source. No loaded card: WRITE disabled `Load a saved card first, then put blank T55x7 on reader`. Loaded EM410x: `lf em 410x clone --id <full loaded ID>`, dialog `Put blank T55x7 on reader, then Confirm`. Scanned EM410x no loaded: `Swap source card for blank T55x7, then Confirm`.
Full untruncated ID identical scan/save/load/clone/verify/emulate/display. Invalid ID for sim: EMULATE disabled exact reason, zero commands. No truncated `lf sim`.

### 4.4 Persistence
Platform-neutral workspace storage. Interim localStorage keys only if proven in each built platform's Tauri webview and documented as interim; fallback if any platform fails is Studio workspace-file storage through existing Files/workspace APIs, evaluated before adoption, not a new Android-only store: `proxmarkstudio.gui.savedCards.v1`, `proxmarkstudio.gui.history.v1`. Corrupt data visible error, no overwrite. Long-term workspace-file storage evaluated against tkerby `fix/workspace-storage` diff before adoption; no blind 21-file merge.

### 4.5 Known defects not to port
T5577 empty FC/CN write, autopwn key-file save failure claimed success, hardcoded `--ki 0`, unverified Advanced citations, stale client gate claiming `pm5 icsd` absent.

## 5. Kilo Code guardrails

- Prompts only when Andrew explicitly asks. Confirm workspace `D:\kilocode\ProxmarkStudio` first.
- Allowed files named per pass. Default GUI pass: `src/views/GuiView.vue`, `src/stores/gui.ts`, `src/services/scan.ts`, `src/services/card-actions.ts`, `src/router.ts` back dispatch only. `src/services/pm3.ts` read-only. Phos5GUI read-only structure/logic, no code copy, no phos5gui file:line citations in Studio source.
- No build/flash/PM5/COM/hardware/adb/git mutation/delete by KC unless Andrew scopes it. Andrew builds/tests.
- Never delete/move/rename/copy/overwrite `.dll`/Qt. Preserve line endings, stage by name never `git add .`, small diff-stat, leave uncommitted, show diff/status.
- Stop exact file:line on ambiguity/conflict. No speculative files/helpers/abstractions.
- Dirty-tree rule: preflight inventory separates in-scope edits from pre-existing/out-of-scope TerminalView/i18n/shell/docs/scripts edits; KC reports them, does not edit/stage/claim them.
- Report plan-section by plan-section DONE/BLOCKED/STOPPED exact file:line, already compliant vs fixed vs blocked. No relabeling, no `already works` against device evidence.
- Hostile-review prompt before Andrew sees it: exact folder/commit/reference, stale sections deleted, interfaces/lock/cancel/timeout/markers/every button pinned, cross-platform check.

## 6. Verification gates

No build until KC report checked claim by claim. No merge advice before Andrew builds/tests affected platform.

Device/desktop proof required:
1. GUI menu every entry, SCAN, Back to menu, SAVED/HISTORY open.
2. Advanced structure matches Phos5GUI report, ICS Decoder who/rd fresh output.
3. Action grid two rows, dialogs visible, disabled reasons.
4. Write Cancel/Confirm, Verify PASS/FAIL, Save->SAVED->kill/reopen->Load, blank target disabled, loaded Write.
5. Erase Cancel/Confirm/rescan, Emulate Stop then immediate SCAN/`hw status`, History one entry, Resources custom client.
6. Desktop Windows build/layout check; Android build/device check; Linux/macOS/iOS reported unbuilt unless actually built. No cross-platform claim from typecheck.

Client bump: scripted update, full undefined-symbol check before install, no blind build/install crash hunt, identify 6 extra crate files before clean claim.

## 7. Fork/upstream strategy

Keep GUI/icsd/matched client in fork. No massive Studio PR. Stable PM5 release: update forks once, rebuild matched firmware/client/Studio, run fork. DXL may pull fork. tkerby branches: terminal-clipboard steal candidate after GUI basics, workspace-storage read carefully, iOS-signing/python-list parity only.

## 8. Review checklist for Andrew/reviewer

- Advanced structure truly Phos5GUI, not invented?
- Cross-platform layout/persistence/navigation, no Android hack?
- Basics all present first build, no drip phase?
- Exact strings, ID integrity, source/target, Stop lock pinned?
- KC guardrails/files/report format airtight?
- Verification gates device + desktop, unbuilt platforms honest?
