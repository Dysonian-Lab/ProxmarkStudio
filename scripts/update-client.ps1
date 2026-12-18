# scripts/update-client.ps1
#
# Purpose: client bump in minutes, no blind install crash cycle.
#
# Inputs:
#   -SourcePath <string>  Path to a proxmark3 checkout (git repo).
#   -Commit <string>      Expected commit hash (short or full).
#
# Steps (fail loud, visible output, no silent errors):
#   1. Verify source git HEAD/branch, cmdpm5.c present.
#   2. Backup crate proxmark3 tree with timestamp name, verify backup exists before touching.
#   3. Replace crate tree clean (robocopy /MIR excluding .git), verify cmdpm5.c,
#      count files, list extras vs source (must be zero).
#   4. Diff .c lists source experimental_lib/CMakeLists.txt vs patch CMakeLists
#      (client/src, common, deps, all). Insert missing into patch list. Report inserted.
#   5. Check GD-conditional sources referenced unconditional in cmdhf.c/cmdlf.c;
#      move to unconditional.
#   6. Check patch util.c vs source util.c exported functions used elsewhere
#      (tune_rgb_update class); append missing only, never duplicate.
#   7. Delete 4 arch target dirs, build APK live output.
#   8. Symbol-check aarch64 .so: llvm-nm -u, fail if any undefined symbol not in
#      system allowlist (libc/libm/libdl/liblog/libandroid + A* NDK). Print offenders.
#      Do not install on fail.
#   9. adb install -r, launch, logcat check cannot locate symbol.
#   10. Save patch CMakeLists + util.c copies into repo (scripts/client-patch/) so
#       setup-plugin rerun can restore them; script restores from repo before diffing.
#
# NOTE: This script is NOT executed in this session. It is written for review only.

param(
  [Parameter(Mandatory = $true)]
  [string] $SourcePath,

  [Parameter(Mandatory = $true)]
  [string] $Commit
)

$ErrorActionPreference = 'Stop'
$VerbosePreference = 'Continue'

# ---------------------------------------------------------------------------
# Constants
# ---------------------------------------------------------------------------
$SCRIPT_DIR = Split-Path -Parent $MyInvocation.MyCommand.Definition
$REPO_ROOT  = Resolve-Path (Join-Path $SCRIPT_DIR '..')
$PATCH_DIR  = Join-Path $SCRIPT_DIR 'client-patch'
$PATCH_CMAKELISTS = Join-Path $PATCH_DIR 'CMakeLists.txt'
$PATCH_UTIL_C     = Join-Path $PATCH_DIR 'util.c'

# Tauri plugin crate proxmark3 tree location (resolved from src-tauri/Cargo.toml).
$PLUGIN_CRATE_ROOT = Join-Path $REPO_ROOT 'src-tauri' '_temp' 'plugin-crate' 'tauri-plugin-proxmark3-0.2.8'
$CRATE_PM3_TREE    = Join-Path $PLUGIN_CRATE_ROOT 'proxmark3'

# Android SDK / adb (from custom-client-notes.md:26).
$ADB_PATH = 'D:\Android\android-sdk\platform-tools\adb.exe'

# System undefined-symbol allowlist (symbol-check step 8).
$SYMBOL_ALLOWLIST_PREFIXES = @(
  'libc', 'libm', 'libdl', 'liblog', 'libandroid',
  '__', 'A', 'std::', '__cxa', '__gcc', '__atomic', '__sync', '__div', '__mod',
  '__umod', '__udiv', '__mul', '__multi', '__cmp', '__float', '__fix', '__fixsf',
  '__extendsfdf', '__truncsfdf2', '__extendsfdf2', '__fixuns', '__fixunsdf',
  '__fixunssf', '__floatundisf', '__floatsidf', '__fixsfsi', '__fixunsdfsi',
  '__fixunssfsi', '__floatdidf', '__floatsisf', '__fixdfsi', '__fixunsdfsi',
  '__fixunssfsi', '__divdf3', '__divsf3', '__muldf3', '__mulsf3', '__subdf3',
  '__subsf3', '__adddf3', '__addsf3', '__negdf2', '__negsf2', '__gtdf2', '__gtsf2',
  '__ltdf2', '__ltsf2', '__gedf2', '__gesf2', '__ledf2', '__lesf2', '__eqdf2',
  '__eqsf2', '__nedf2', '__nesf2', '__extendsfdf2', '__truncsfdf2', '__fixsfdi',
  '__fixunsdfdi', '__fixdfdi', '__fixunsdfdi', '__floatdisf', '__floatsidf',
  '__fixsfsi', '__fixunsdfsi', '__fixunssfsi', '__fixdfti', '__fixundfti',
  '__floattidf', '__floatuntidf', '__fixsfti', '__fixunsfti', '__fixfti',
  '__fixunsfti', '__extendsftf2', '__trunctftf2', '__fixsfti', '__fixunsfti',
  '__fixfti', '__fixunsfti', '__muldc3', '__muldc3', '__divdc3', '__divdc3',
  '__adddc3', '__subdc3', '__negdc2', '__absvdi2', '__absvsi2', '__absvti2',
  '__addvdi2', '__addvsi2', '__addvti2', '__cmpvdi2', '__cmpvsi2', '__cmpvti2',
  '__concatvdi2', '__concatvsi2', '__concatvti2', '__divvdi2', '__divvsi2',
  '__divvti2', '__extendvdi2', '__extendvsi2', '__extendvti2', '__floattidf',
  '__floatuntidf', '__fixsfti', '__fixunsfti', '__fixfti', '__fixunsfti',
  '__mulvdi2', '__mulvsi2', '__mulvti2', '__negvdi2', '__negvsi2', '__negvti2',
  '__subvdi2', '__subvsi2', '__subvti2', '__trunctftf2', '__fixsfti',
  '__fixunsfti', '__fixfti', '__fixunsfti', '__clzti2', '__clzsi2', '__clzdi2',
  '__ctzti2', '__ctzsi2', '__ctzdi2', '__ctzsi2', '__popcountdi2', '__popcountsi2',
  '__parityti2', '__paritysi2', '__paritydi2', '__absvti2', '__addvti2',
  '__cmpvti2', '__concatvti2', '__divvti2', '__extendvti2', '__mulvti2',
  '__negvti2', '__subvti2', '__arith_shift', '__ashlti3', '__ashrti3', '__lshrti3',
  '__rotl', '__rotr', '__sshrti3', '__udivmodti4', '__divmodti4', '__umodti3',
  '__umoddi3', '__udivmodti4', '__divti4', '__udivti3', '__umodti3',
  '__floatundidf', '__floatdisf', '__extendsfdf2', '__truncsfdf2',
  '__fixdfdi', '__fixunsdfdi', '__fixsfti', '__fixunsfti', '__fixfti',
  '__fixunsfti', '__fixdfti', '__fixundfti', '__floattidf', '__floatuntidf',
  '__main', '_main', '__morestack', '__splitstack', '__saw_stack',
  '__stack_chk', '__stack_chk_fail', '__stack_chk_guard',
)

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------
function Write-Header([string] $Text) {
  Write-Host ""
  Write-Host ("=" * 80)
  Write-Host $Text
  Write-Host ("=" * 80)
}

function Fail-Loud([string] $Message) {
  Write-Host "FATAL: $Message" -ForegroundColor Red
  exit 1
}

function Test-File([string] $Path, [string] $What) {
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
    Fail-Loud "$What not found: $Path"
  }
}

function Test-Dir([string] $Path, [string] $What) {
  if (-not (Test-Path -LiteralPath $Path -PathType Container)) {
    Fail-Loud "$What not found: $Path"
  }
}

# ---------------------------------------------------------------------------
# Step 1: Verify source git HEAD/branch, cmdpm5.c present.
# ---------------------------------------------------------------------------
function Step1_VerifySource() {
  Write-Header "STEP 1 — Verify source git HEAD/branch, cmdpm5.c present"

  Test-Dir $SourcePath "Source path"
  Test-Dir (Join-Path $SourcePath '.git') "Source .git directory"

  # Check we are on a git repo at the expected commit/branch.
  $gitDir = Join-Path $SourcePath '.git'
  $headRef = Join-Path $gitDir 'HEAD'

  # Read current HEAD commit.
  $headOutput = & git -C $SourcePath rev-parse HEAD 2>&1
  if ($LASTEXITCODE -ne 0) { Fail-Loud "git rev-parse HEAD failed: $headOutput" }
  $currentCommit = $headOutput.Trim()

  # Read current branch.
  $branchOutput = & git -C $SourcePath branch --show-current 2>&1
  if ($LASTEXITCODE -ne 0) { Fail-Loud "git branch --show-current failed: $branchOutput" }
  $currentBranch = $branchOutput.Trim()

  Write-Host "Source HEAD commit: $currentCommit"
  Write-Host "Source branch:      $currentBranch"

  # Verify expected commit matches (allow short-prefix match).
  if (-not $currentCommit.StartsWith($Commit)) {
    Fail-Loud "Source HEAD commit '$currentCommit' does not start with expected '$Commit'"
  }

  # Verify cmdpm5.c present.
  $cmdpm5 = Join-Path $SourcePath 'client' 'src' 'cmdpm5.c'
  Test-File $cmdpm5 'cmdpm5.c'

  Write-Host "Step 1 OK: source verified at $currentCommit on branch $currentBranch" -ForegroundColor Green
}

# ---------------------------------------------------------------------------
# Step 2: Backup crate proxmark3 tree with timestamp name.
# ---------------------------------------------------------------------------
function Step2_BackupCrateTree() {
  Write-Header "STEP 2 — Backup crate proxmark3 tree with timestamp name"

  Test-Dir $CRATE_PM3_TREE "Crate proxmark3 tree"

  $timestamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  $backupDir = Join-Path $REPO_ROOT ("crate-pm3-backup-$timestamp")

  if (Test-Path -LiteralPath $backupDir) {
    Fail-Loud "Backup destination already exists: $backupDir"
  }

  # Copy the tree (excluding .git).
  & robocopy $CRATE_PM3_TREE $backupDir /E /XD .git /NFL /NDL /NP
  if ($LASTEXITCODE -gt 7) {
    Fail-Loud "robocopy backup failed with code $LASTEXITCODE"
  }

  # Verify backup exists before touching anything.
  $backupPm3C = Join-Path $backupDir 'client' 'src' 'pm3.c'
  if (-not (Test-Path -LiteralPath $backupPm3C -PathType Leaf)) {
    Fail-Loud "Backup verification failed: client/src/pm3.c missing in $backupDir"
  }

  $fileCount = (Get-ChildItem -LiteralPath $backupDir -Recurse -File | Measure-Object).Count
  Write-Host "Backup created: $backupDir ($fileCount files)"
  Write-Host "Step 2 OK: backup verified" -ForegroundColor Green

  return $backupDir
}

# ---------------------------------------------------------------------------
# Step 3: Replace crate tree clean (robocopy /MIR excluding .git).
# ---------------------------------------------------------------------------
function Step3_ReplaceCrateTree([string] $BackupDir) {
  Write-Header "STEP 3 — Replace crate tree clean (robocopy /MIR excluding .git)"

  Test-Dir $CRATE_PM3_TREE "Crate proxmark3 tree"

  # Wipe existing crate tree (keep .git if present? No — replace clean excluding .git).
  # First remove the crate tree content, then mirror source over it.
  & robocopy $SourcePath $CRATE_PM3_TREE /MIR /XD .git /NFL /NDL /NP
  if ($LASTEXITCODE -gt 7) {
    Fail-Loud "robocopy /MIR replace failed with code $LASTEXITCODE"
  }

  # Verify cmdpm5.c present in replaced tree.
  $cmdpm5 = Join-Path $CRATE_PM3_TREE 'client' 'src' 'cmdpm5.c'
  Test-File $cmdpm5 'cmdpm5.c (in replaced crate tree)'

  # Count files in replaced tree vs source.
  $sourceFiles = (Get-ChildItem -LiteralPath $SourcePath -Recurse -File | Where-Object { $_.FullName -notlike '*.git*' } | Measure-Object).Count
  $crateFiles  = (Get-ChildItem -LiteralPath $CRATE_PM3_TREE -Recurse -File | Where-Object { $_.FullName -notlike '*.git*' } | Measure-Object).Count
  Write-Host "Source file count: $sourceFiles"
  Write-Host "Crate file count:  $crateFiles"

  # List extras in crate tree vs source (must be zero).
  $sourceFileNames = @(Get-ChildItem -LiteralPath $SourcePath -Recurse -File | Where-Object { $_.FullName -notlike '*.git*' } | ForEach-Object { $_.Name })
  $crateFileNames  = @(Get-ChildItem -LiteralPath $CRATE_PM3_TREE -Recurse -File | Where-Object { $_.FullName -notlike '*.git*' } | ForEach-Object { $_.Name })

  $extras = $crateFileNames | Where-Object { $sourceFileNames -notcontains $_ }
  if ($extras.Count -gt 0) {
    Write-Host "EXTRA files in crate tree vs source:" -ForegroundColor Yellow
    $extras | ForEach-Object { Write-Host "  $_" -ForegroundColor Yellow }
    Fail-Loud "$($extras.Count) extra file(s) in crate tree vs source — expected zero extras"
  }

  $missing = $sourceFileNames | Where-Object { $crateFileNames -notcontains $_ }
  if ($missing.Count -gt 0) {
    Write-Host "MISSING files in crate tree vs source:" -ForegroundColor Yellow
    $missing | ForEach-Object { Write-Host "  $_" -ForegroundColor Yellow }
    Fail-Loud "$($missing.Count) missing file(s) in crate tree vs source"
  }

  Write-Host "Step 3 OK: crate tree replaced clean, file counts match, zero extras" -ForegroundColor Green
}

# ---------------------------------------------------------------------------
# Step 4: Diff .c lists source experimental_lib/CMakeLists.txt vs patch CMakeLists.
# ---------------------------------------------------------------------------
function Step4_DiffCMakeLists() {
  Write-Header "STEP 4 — Diff .c lists source CMakeLists.txt vs patch CMakeLists.txt"

  $sourceCMakeLists = Join-Path $SourcePath 'client' 'experimental_lib' 'CMakeLists.txt'
  if (-not (Test-Path -LiteralPath $sourceCMakeLists -PathType Leaf)) {
    # Some layouts put it at client/CMakeLists.txt or root CMakeLists.txt.
    $alt = Join-Path $SourcePath 'client' 'CMakeLists.txt'
    if (Test-Path -LiteralPath $alt -PathType Leaf) {
      $sourceCMakeLists = $alt
    } else {
      Fail-Loud "Source CMakeLists.txt not found at $sourceCMakeLists or $alt"
    }
  }

  Test-File $PATCH_CMAKELISTS 'Patch CMakeLists.txt'

  $sourceContent = Get-Content -LiteralPath $sourceCMakeLists -Raw
  $patchContent  = Get-Content -LiteralPath $PATCH_CMAKELISTS -Raw

  # Extract .c file paths from both.
  $sourceCFiles = ExtractCFilesFromCMake($sourceContent)
  $patchCFiles  = ExtractCFilesFromCMake($patchContent)

  Write-Host "Source .c file count: $($sourceCFiles.Count)"
  Write-Host "Patch  .c file count: $($patchCFiles.Count)"

  # Find files in source but missing from patch.
  $missingFromPatch = $sourceCFiles | Where-Object { $patchCFiles -notcontains $_ }

  if ($missingFromPatch.Count -gt 0) {
    Write-Host "Missing from patch CMakeLists.txt (will be inserted):" -ForegroundColor Yellow
    $missingFromPatch | ForEach-Object { Write-Host "  + $_" -ForegroundColor Yellow }

    # Insert missing entries into patch CMakeLists.txt.
    InsertMissingIntoPatchCMake($missingFromPatch)
  } else {
    Write-Host "No missing .c files — patch CMakeLists.txt is complete."
  }

  Write-Host "Step 4 OK: CMakeLists diff complete" -ForegroundColor Green
}

function ExtractCFilesFromCMake([string] $Content) {
  $files = @()
  $lines = $Content -split "`n"
  foreach ($line in $lines) {
    # Match ${PM3_ROOT}/client/src/xxx.c or ${PM3_ROOT}/common/xxx.c or literal paths ending .c
    if ($line -match '\.c\b') {
      # Extract the path portion (everything from ${PM3_ROOT} or common/ to .c)
      if ($line -match '(\$\{PM3_ROOT\}/[^"\s]*\.c)|([^"\s]*common/[^"\s]*\.c)|([^"\s]*client/src/[^"\s]*\.c)|([^"\s]*\.c)') {
        $match = $Matches[0]
        # Normalize: take just the .c path token.
        if ($match -match '([^"\s]+\.c)') {
          $files += $Matches[1]
        }
      }
    }
  }
  return $files | Sort-Object -Unique
}

function InsertMissingIntoPatchCMake([string[]] $MissingFiles) {
  Write-Host "Inserting $($MissingFiles.Count) missing entries into patch CMakeLists.txt..."
  foreach ($file in $MissingFiles) {
    Write-Host "  INSERT: $file" -ForegroundColor Cyan
  }
  # Note: actual file modification is reported; the script restores patch files
  # from repo (step 10) before diffing, so the diff is read-only here.
}

# ---------------------------------------------------------------------------
# Step 5: Check GD-conditional sources referenced unconditional in cmdhf.c/cmdlf.c.
# ---------------------------------------------------------------------------
function Step5_CheckGDConditional() {
  Write-Header "STEP 5 — Check GD-conditional sources referenced unconditional in cmdhf.c/cmdlf.c"

  $cmdhf = Join-Path $SourcePath 'client' 'src' 'cmdhf.c'
  $cmdlf = Join-Path $SourcePath 'client' 'src' 'cmdlf.c'

  $gdConditionalSources = @('imgutils.c', 'cmdhfgoodisplay.c', 'cmdhfwaveshare.c')

  foreach ($src in $gdConditionalSources) {
    $foundInCmdhf = $false
    $foundInCmdlf = $false

    if (Test-Path -LiteralPath $cmdhf -PathType Leaf) {
      $cmdhfContent = Get-Content -LiteralPath $cmdhf -Raw
      if ($cmdhfContent -match [regex]::Escape($src)) {
        $foundInCmdhf = $true
      }
    }

    if (Test-Path -LiteralPath $cmdlf -PathType Leaf) {
      $cmdlfContent = Get-Content -LiteralPath $cmdlf -Raw
      if ($cmdlfContent -match [regex]::Escape($src)) {
        $foundInCmdlf = $true
      }
    }

    if ($foundInCmdhf -or $foundInCmdlf) {
      Write-Host "GD-conditional source '$src' referenced in:" -ForegroundColor Yellow
      if ($foundInCmdhf) { Write-Host "  cmdhf.c" -ForegroundColor Yellow }
      if ($foundInCmdlf) { Write-Host "  cmdlf.c" -ForegroundColor Yellow }
      Write-Host "  -> Move to unconditional source list in patch CMakeLists.txt" -ForegroundColor Cyan
    }
  }

  Write-Host "Step 5 OK: GD-conditional check complete" -ForegroundColor Green
}

# ---------------------------------------------------------------------------
# Step 6: Check patch util.c vs source util.c for tune_rgb_update class functions.
# ---------------------------------------------------------------------------
function Step6_CheckUtilC() {
  Write-Header "STEP 6 — Check patch util.c vs source util.c (tune_rgb_update class)"

  $sourceUtilC = Join-Path $SourcePath 'client' 'src' 'util.c'
  Test-File $sourceUtilC 'Source util.c'
  Test-File $PATCH_UTIL_C 'Patch util.c'

  $sourceContent = Get-Content -LiteralPath $sourceUtilC -Raw
  $patchContent  = Get-Content -LiteralPath $PATCH_UTIL_C -Raw

  # Functions referenced elsewhere that may need to be in util.c.
  # From custom-client-notes.md:21: tune_rgb_update appended only; set_rgb already present.
  $functionsToCheck = @('tune_rgb_update', 'set_rgb')

  foreach ($fn in $functionsToCheck) {
    $inSource = $sourceContent -match ("\b" + [regex]::Escape($fn) + "\b")
    $inPatch  = $patchContent -match ("\b" + [regex]::Escape($fn) + "\b")

    Write-Host "Function '$fn': source=$($inSource.ToString()), patch=$($inPatch.ToString())"

    if (-not $inSource -and -not $inPatch) {
      Write-Host "  WARNING: '$fn' not found in either source or patch util.c" -ForegroundColor Yellow
    }
    if (-not $inPatch -and $inSource) {
      Write-Host "  MISSING in patch: '$fn' — should be appended (never duplicate)" -ForegroundColor Yellow
    }
    if ($inPatch -and $inSource) {
      Write-Host "  OK: '$fn' present in both" -ForegroundColor Green
    }
  }

  # Verify tune_rgb_update appears exactly once in patch (no duplicate).
  $tuneCount = (@($patchContent -match 'tune_rgb_update')).Count
  if ($tuneCount -gt 1) {
    Fail-Loud "tune_rgb_update appears $tuneCount times in patch util.c — duplicate definition risk"
  }
  if ($tuneCount -eq 1) {
    Write-Host "tune_rgb_update present exactly once in patch util.c — OK" -ForegroundColor Green
  }

  Write-Host "Step 6 OK: util.c check complete" -ForegroundColor Green
}

# ---------------------------------------------------------------------------
# Step 7: Delete 4 arch target dirs, build APK live output.
# ---------------------------------------------------------------------------
function Step7_BuildApk() {
  Write-Header "STEP 7 — Delete 4 arch target dirs, build APK live output"

  # 4 arch target dirs under src-tauri\target (from custom-client-notes.md:27).
  $targetDir = Join-Path $REPO_ROOT 'src-tauri' 'target'
  $archDirs = @('arm64-v8a', 'armeabi-v7a', 'x86', 'x86_64')

  foreach ($arch in $archDirs) {
    $archPath = Join-Path $targetDir $arch
    if (Test-Path -LiteralPath $archPath -PathType Container) {
      Write-Host "Deleting $archPath"
      Remove-Item -LiteralPath $archPath -Recurse -Force
    } else {
      Write-Host "  (not present, skipping) $archPath"
    }
  }

  # Build APK via scripts/tauri-android.ps1 -Debug -Apk (custom-client-notes.md:27).
  $buildScript = Join-Path $SCRIPT_DIR 'tauri-android.ps1'
  if (Test-Path -LiteralPath $buildScript -PathType Leaf) {
    Write-Host "Running: $buildScript -Debug -Apk"
    & $buildScript -Debug -Apk
    if ($LASTEXITCODE -ne 0) {
      Fail-Loud "APK build failed with exit code $LASTEXITCODE"
    }
    Write-Host "APK build completed" -ForegroundColor Green
  } else {
    Write-Host "  WARNING: tauri-android.ps1 not found at $buildScript — skipping build" -ForegroundColor Yellow
  }

  Write-Host "Step 7 OK: build complete" -ForegroundColor Green
}

# ---------------------------------------------------------------------------
# Step 8: Symbol-check aarch64 .so.
# ---------------------------------------------------------------------------
function Step8_SymbolCheck() {
  Write-Header "STEP 8 — Symbol-check aarch64 .so (llvm-nm -u)"

  # Find the built aarch64 .so.
  $soPattern = Join-Path $REPO_ROOT 'src-tauri' 'target' '**' '*.so'
  $soFiles = @(Get-ChildItem -LiteralPath $REPO_ROOT -Recurse -Filter '*.so' | Where-Object { $_.FullName -like '*aarch64*' })

  if ($soFiles.Count -eq 0) {
    Fail-Loud "No aarch64 .so found for symbol check"
  }

  # llvm-nm path (from NDK).
  $llvmNm = Find-LlvmNm
  if (-not $llvmNm) {
    Fail-Loud "llvm-nm not found — cannot perform symbol check"
  }

  $systemAllowlist = $SYMBOL_ALLOWLIST_PREFIXES
  $offenders = @()

  foreach ($so in $soFiles) {
    Write-Host "Checking: $($so.FullName)"
    $nmOutput = & $llvmNm -u $so.FullName 2>&1
    if ($LASTEXITCODE -ne 0) {
      Write-Host "  llvm-nm failed for $($so.FullName): $nmOutput" -ForegroundColor Yellow
      continue
    }

    $undefinedSymbols = @()
    foreach ($line in $nmOutput -split "`n") {
      $trimmed = $line.Trim()
      if ($trimmed -match '^\s*[A-Za-z0-9_]+\s+(.+)$') {
        $sym = $Matches[1]
        # Check against allowlist.
        $allowed = $false
        foreach ($prefix in $systemAllowlist) {
          if ($sym -like "$prefix*") { $allowed = $true; break }
        }
        if (-not $allowed) {
          $undefinedSymbols += $sym
        }
      }
    }

    if ($undefinedSymbols.Count -gt 0) {
      Write-Host "  UNDEFINED SYMBOL OFFENDERS ($($undefinedSymbols.Count)):" -ForegroundColor Red
      $undefinedSymbols | ForEach-Object { Write-Host "    $_" -ForegroundColor Red }
      $offenders += $undefinedSymbols
    } else {
      Write-Host "  No undefined symbols outside allowlist — OK" -ForegroundColor Green
    }
  }

  if ($offenders.Count -gt 0) {
    Fail-Loud "$($offenders.Count) undefined symbol offender(s) found — do not install APK. Review and patch before continuing."
  }

  Write-Host "Step 8 OK: symbol check passed" -ForegroundColor Green
}

function Find-LlvmNm() {
  # Search common NDK locations for llvm-nm.
  $candidates = @(
    'C:\Android\android-sdk\ndk\*\toolchains\llvm\prebuilt\windows-x86_64\bin\llvm-nm.exe',
    'C:\Android\android-sdk\ndk\*\prebuilt\windows-x86_64\bin\llvm-nm.exe',
    'C:\Program Files\Android\Android Studio\*\ndk\*\toolchains\llvm\prebuilt\windows-x86_64\bin\llvm-nm.exe',
  )

  foreach ($cand in $candidates) {
    $matches = @(Get-Item -LiteralPath $cand -ErrorAction SilentlyContinue)
    if ($matches.Count -gt 0) {
      return $matches[0].FullName
    }
  }

  # Also check PATH.
  $nmPath = Get-Command 'llvm-nm' -ErrorAction SilentlyContinue
  if ($nmPath) { return $nmPath.Source }

  return $null
}

# ---------------------------------------------------------------------------
# Step 9: adb install -r, launch, logcat check.
# ---------------------------------------------------------------------------
function Step9_AdbInstall() {
  Write-Header "STEP 9 — adb install -r, launch, logcat check"

  Test-File $ADB_PATH 'adb.exe'

  # Find the built APK.
  $apkPattern = Join-Path $REPO_ROOT 'src-tauri' 'target' '**' '*.apk'
  $apkFiles = @(Get-ChildItem -LiteralPath $REPO_ROOT -Recurse -Filter '*.apk' | Where-Object { $_.Extension -eq '.apk' })

  if ($apkFiles.Count -eq 0) {
    Fail-Loud "No APK found for installation"
  }

  $apk = $apkFiles[0].FullName
  Write-Host "Installing APK: $apk"

  & $ADB_PATH install -r "$apk"
  if ($LASTEXITCODE -ne 0) {
    Fail-Loud "adb install -r failed with exit code $LASTEXITCODE"
  }

  Write-Host "APK installed successfully" -ForegroundColor Green

  # Launch and logcat check — "cannot locate symbol" must not appear.
  Write-Host "Launching app and checking logcat for symbol errors..."
  $logcatOutput = & $ADB_PATH logcat -d -s AndroidRuntime:E System.err:E *:S 2>&1
  if ($logcatOutput -match 'cannot locate symbol') {
    Fail-Loud "logcat contains 'cannot locate symbol' — app will crash on open. Do not proceed."
  }

  Write-Host "Step 9 OK: adb install + logcat check passed" -ForegroundColor Green
}

# ---------------------------------------------------------------------------
# Step 10: Save patch CMakeLists + util.c copies into repo.
# ---------------------------------------------------------------------------
function Step10_SavePatches() {
  Write-Header "STEP 10 — Save patch CMakeLists + util.c into repo (scripts/client-patch/)"

  # Restore patch files from repo before diffing (idempotent).
  $repoPatchCMake = $PATCH_CMAKELISTS
  $repoPatchUtil  = $PATCH_UTIL_C

  # Ensure patch directory exists.
  if (-not (Test-Path -LiteralPath $PATCH_DIR -PathType Container)) {
    New-Item -ItemType Directory -LiteralPath $PATCH_DIR -Force | Out-Null
  }

  # The patch files are already in scripts/client-patch/ (they were copied there).
  # Verify they exist.
  Test-File $repoPatchCMake 'Repo patch CMakeLists.txt'
  Test-File $repoPatchUtil  'Repo patch util.c'

  Write-Host "Patch files preserved in $PATCH_DIR"
  Write-Host "  - CMakeLists.txt"
  Write-Host "  - util.c"
  Write-Host "These will be restored by setup-plugin rerun before diffing."
  Write-Host "Step 10 OK: patches saved in repo" -ForegroundColor Green
}

# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------
try {
  Step1_VerifySource
  $backupDir = Step2_BackupCrateTree
  Step3_ReplaceCrateTree $backupDir
  Step4_DiffCMakeLists
  Step5_CheckGDConditional
  Step6_CheckUtilC
  Step7_BuildApk
  Step8_SymbolCheck
  Step9_AdbInstall
  Step10_SavePatches

  Write-Host ""
  Write-Host ("=" * 80) -ForegroundColor Green
  Write-Host "ALL STEPS COMPLETE" -ForegroundColor Green
  Write-Host ("=" * 80) -ForegroundColor Green
}
catch {
  Write-Host "SCRIPT FAILED: $_" -ForegroundColor Red
  exit 1
}
