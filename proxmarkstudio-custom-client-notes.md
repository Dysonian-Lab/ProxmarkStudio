# ProxmarkStudio custom client — notes and script spec

Date: 2026-12-16. Proven working on Andrew's S22 Ultra.

## Result proven 2026-12-16 ~18:07 PST
- App opens, no crash.
- GUI SCAN found EM 410x ID (lfSearch FOUND, rest SKIPPED).
- Terminal `pm5 icsd who` returned `[+] ISE`.
- `hw version`: Client Iceman/main/7cc70b3-dirty-suspect 2026-12-16, hash 19c505e06; ARM bootrom/OS icsd-buffer-mode g8264c01-suspect hash 19c505e06. Hashes match, mismatch warning gone. 7cc70b3 is Studio repo git-describe leak, not client source identity.

## Root cause of crash cycle
Plugin `tauri-plugin-proxmark3` 0.2.8 in `_temp/plugin-crate/` copies `patch/proxmark3/` files over the proxmark3 tree during build and restores after. Patch `client/experimental_lib/CMakeLists.txt` source list frozen at e28401f. Swapping tree to icsd-buffer-preserved (c6957a574, code 19cfe45db+1b063565e) without updating patch list = undefined symbols, dlopen crash on open, one symbol revealed per install.

Symbols in order: CmdLFElectra, hash0_pi, CmdHFGoodisplay, tune_rgb_update.

## Fixes applied in _temp (NOT in repo, lost on setup-plugin rerun)
Patch CMakeLists additions:
- client/src: cmdhwcep.c, cmdhwceplogic.c, cmdlfelectra.c, cmdlfhitag3.c, cmdlfhitagaes.c, cmdlfhitagpro.c, cmdlfpaxton.c, cmdpm5.c, hitagaes_core.c, hitagpro_core.c, loclass/cipher_bs_avx2.c, loclass/cipher_bs_avx512.c
- common: bitstream.c, lfnedap.c, iclass_elite.c, iclass_ikeys.c, iclass_legrec.c, printcipher.c, hitag3/hitag3_crypto.c
- cmdhfgoodisplay.c + cmdhfwaveshare.c moved out of GD_FOUND block to unconditional list (cmdhf.c references unconditional, Android has no GD; imgutils.c stays GD-only).
Patch util.c: appended tune_rgb_update only (set_rgb already present in patch util.c; appending both = duplicate definition build fail).

Other state:
- Crate proxmark3 tree is merged overlay (reverse-order paste: robocopy over e28401f tree, then rename). 6 extra old-tree files, 9.2 kB, still unidentified. No pristine e28401f backup.
- Source clone: D:\kilocode\proxmark3-icsd-buffer, branch icsd-buffer-preserved.
- Samsung USB driver v1.9.5.0 installed; USB debugging toggle is separate from Developer options master and TalkBack developer settings. adb full path D:\Android\android-sdk\platform-tools\adb.exe, device RFCT70SK2RE.
- Build: PM3X_MINGW_BIN + MSYS2 PATH, scripts/tauri-android.ps1 -Debug -Apk. Delete 4 arch dirs under src-tauri\target to force C recompile. Install adb install -r, no uninstall.

## Script spec: scripts/update-client.ps1 (in repo)
Purpose: client bump in minutes, no blind install crash cycle.
Inputs: -SourcePath proxmark3 checkout, -Commit expected.
Steps, fail loud, visible output, no silent errors:
1. Verify source git HEAD/branch, cmdpm5.c present.
2. Backup crate proxmark3 tree with timestamp name, verify backup exists before touching.
3. Replace crate tree clean (robocopy /MIR excluding .git), verify cmdpm5.c, count files, list extras vs source (must be zero).
4. Diff .c lists source experimental_lib/CMakeLists.txt vs patch CMakeLists (client/src, common, deps, all). Insert missing into patch list. Report inserted.
5. Check GD-conditional sources referenced unconditional in cmdhf.c/cmdlf.c; move to unconditional.
6. Check patch util.c vs source util.c exported functions used elsewhere (tune_rgb_update class); append missing only, never duplicate.
7. Delete 4 arch target dirs, build APK live output.
8. Symbol-check aarch64 .so: llvm-nm -u, fail if any undefined symbol not in system allowlist (libc/libm/libdl/liblog/libandroid + A* NDK). Print offenders. Do not install on fail.
9. adb install -r, launch, logcat check cannot locate symbol.
10. Save patch CMakeLists + util.c copies into repo (scripts/client-patch/) so setup-plugin rerun can restore them; script restores from repo before diffing.

## Next GUI work
SAVE/WRITE/VERIFY/ERASE/EMULATE + rename GUI SCAN + replace GUI icon, one tight KC plan/prompt, no drip phases.
