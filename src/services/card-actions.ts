import { executeStream, sendInput } from '@/services/pm3'
import { useGuiStore } from '@/stores/gui'
import type { ScanResult, ScanStepId } from '@/stores/gui'

export type ActionId = 'save' | 'write' | 'verify' | 'erase' | 'emulate' | 'read' | 'load'

export interface ActionAvailability {
  available: boolean
  reason: string | null
}

export interface ActionResult {
  action: ActionId
  command: string | null
  output: string
  status: 'idle' | 'running' | 'done' | 'error'
  error: string | null
}

export interface ConfirmAction {
  action: ActionId
  command: string
}

export interface SavedCard {
  id: string
  name: string
  date: string
  cardType: string
  rawOutput: string
  idUid?: string
  summary?: string
}

// ---------------------------------------------------------------------------
// Availability per found step
// ---------------------------------------------------------------------------

function lfActions(idUid?: string | null): Record<ActionId, ActionAvailability> {
  const hasValidId = idUid !== null && idUid !== undefined && idUid !== '' && /^[0-9A-Fa-f]{10}$/i.test(idUid)
  return {
    save: { available: true, reason: null },
    read: { available: false, reason: 'No dedicated read/dump command verified for EM410x' },
    write: { available: true, reason: null },
    verify: { available: true, reason: null },
    erase: { available: false, reason: 'EM410x source cards cannot be erased' },
    emulate: hasValidId
      ? { available: true, reason: null }
      : { available: false, reason: 'Invalid or missing EM 410x ID - cannot simulate' },
    load: { available: true, reason: null },
  }
}

function t55xxActions(isSource: boolean = false): Record<ActionId, ActionAvailability> {
  // t55xx as source (scanned blank): write disabled, need loaded card
  // t55xx as target (loaded card): write enabled
  return {
    save: { available: true, reason: null },
    read: { available: true, reason: null },
    write: { available: !isSource, reason: isSource ? 'Load a saved card first, then put blank T55x7 on reader' : null },
    verify: { available: true, reason: null },
    erase: { available: true, reason: null },
    emulate: {
      available: false,
      reason: 'lf t55xx sim does not exist in the client',
    },
    load: { available: true, reason: null },
  }
}

function em4305Actions(): Record<ActionId, ActionAvailability> {
  return {
    save: { available: true, reason: null },
    read: { available: true, reason: null },
    write: { available: true, reason: null },
    verify: { available: true, reason: null },
    erase: { available: false, reason: 'EM4305 wipe not supported in client' },
    emulate: {
      available: false,
      reason: 'lf em 4x05 sim does not exist in the client',
    },
    load: { available: true, reason: null },
  }
}

function hfActions(): Record<ActionId, ActionAvailability> {
  return {
    save: { available: true, reason: null },
    read: { available: true, reason: null },
    write: {
      available: false,
      reason: 'HF card type not identified; write command depends on type',
    },
    verify: {
      available: false,
      reason: 'HF card type not identified; verify command depends on type',
    },
    erase: {
      available: false,
      reason: 'No generic erase command for HF cards',
    },
    emulate: {
      available: false,
      reason: 'HF card type not identified; emulate command depends on type',
    },
    load: { available: true, reason: null },
  }
}

function felicaActions(): Record<ActionId, ActionAvailability> {
  return {
    save: { available: true, reason: null },
    read: { available: true, reason: null },
    write: {
      available: false,
      reason: 'Write not supported for FeliCa',
    },
    verify: {
      available: false,
      reason: 'Verify not supported for FeliCa',
    },
    erase: {
      available: false,
      reason: 'Erase not supported for FeliCa',
    },
    emulate: { available: true, reason: null },
    load: { available: true, reason: null },
  }
}

export function getActionAvailability(
  foundStep: ScanStepId | null,
  isT55xxSource: boolean = false,
  idUid?: string | null,
): Record<ActionId, ActionAvailability> {
  if (!foundStep) {
    return {
      save: { available: false, reason: 'Scan a card first' },
      read: { available: false, reason: 'No card detected' },
      write: { available: false, reason: 'No card detected' },
      verify: { available: false, reason: 'No card detected' },
      erase: { available: false, reason: 'No card detected' },
      emulate: { available: false, reason: 'No card detected' },
      load: { available: true, reason: null },
    }
  }

  switch (foundStep) {
    case 'lfSearch':
      return lfActions(idUid)
    case 't55xx':
      return t55xxActions(isT55xxSource)
    case 'em4x05':
      return em4305Actions()
    case 'hf14a':
    case 'hfSearch':
      return hfActions()
    case 'felica':
      return felicaActions()
    default:
      return {
        save: { available: false, reason: 'Unknown card type' },
        read: { available: false, reason: 'Unknown card type' },
        write: { available: false, reason: 'Unknown card type' },
        verify: { available: false, reason: 'Unknown card type' },
        erase: { available: false, reason: 'Unknown card type' },
        emulate: { available: false, reason: 'Unknown card type' },
        load: { available: false, reason: 'Unknown card type' },
      }
  }
}

// ---------------------------------------------------------------------------
// Command builders — PM3 CLI strings
// ---------------------------------------------------------------------------

function extractUid(output: string): string | null {
  const m = output.match(/UID\s*:\s*((?:[0-9A-Fa-f]{2}[\s:]*){4,10})/i)
  return m ? m[1].replace(/\s+/g, '') : null
}

// Matches "EM 410x ID 0F00112233" (10 hex digits after optional separator)
function extractEm410xId(output: string): string | null {
  const m = output.match(/EM\s*410x\s+ID\s*[-:]?\s*([0-9A-Fa-f]{10})/i)
  return m ? m[1] : null
}

// Detect HF sub-type from raw hf search output for READ command selection
function detectHfSubType(output: string): 'mifare' | 'ultralight' | 'iclass' | 'desfire' | null {
  if (/MIFARE Classic/i.test(output)) return 'mifare'
  if (/Ultralight|NTAG/i.test(output)) return 'ultralight'
  if (/iCLASS|Picopass/i.test(output)) return 'iclass'
  if (/DESFire/i.test(output)) return 'desfire'
  return null
}

export function buildActionCommand(
  action: ActionId,
  foundStep: ScanStepId | null,
  scanResult: ScanResult | null,
  loadedCardIdUid?: string | null,
): string | null {
  if (!foundStep || !scanResult) return null

  const step = scanResult.steps.find((s) => s.id === foundStep)
  const output = step?.rawOutput ?? ''

  switch (foundStep) {
    case 'lfSearch': {
      const uid = loadedCardIdUid ?? extractEm410xId(output) ?? extractUid(output)
      switch (action) {
        case 'read':
          return null
        case 'write':
          return uid ? `lf em 410x clone --id ${uid}` : null
        case 'verify':
          return 'lf search'
        case 'emulate':
          return uid ? `lf em 410x sim --id ${uid}` : null
        default:
          return null
      }
    }
    case 't55xx': {
      switch (action) {
        case 'read':
          return 'lf t55xx dump'
        case 'write':
          return 'lf t55xx restore'
        case 'verify':
          return 'lf t55xx dump'
        case 'erase':
          return 'lf t55xx wipe'
        default:
          return null
      }
    }
    case 'em4x05': {
      switch (action) {
        case 'read':
          return 'lf em 4x05 dump'
        case 'write':
          return 'lf em 4x05 write'
        case 'verify':
          return 'lf em 4x05 dump'
        default:
          return null
      }
    }
    case 'hf14a': {
      switch (action) {
        case 'read':
          return 'hf 14a info'
        default:
          return null
      }
    }
    case 'hfSearch': {
      switch (action) {
        case 'read': {
          const subType = detectHfSubType(output)
          if (subType === 'mifare') return 'hf mf dump'
          if (subType === 'ultralight') return 'hf mfu dump'
          if (subType === 'iclass') return 'hf iclass dump'
          if (subType === 'desfire') return null
          return 'hf search'
        }
        default:
          return null
      }
    }
    case 'felica': {
      switch (action) {
        case 'read':
          return 'hf felica dump'
        case 'emulate':
          return 'hf felica sim -f felica-dump.bin'
        default:
          return null
      }
    }
    default:
      return null
  }
}

// ---------------------------------------------------------------------------
// Timeout-await-settlement helper (mirrors scan.ts runCommandWithTimeout)
// ---------------------------------------------------------------------------

interface TimeoutResult {
  output: string
  timedOut: boolean
}

async function runCommandWithTimeout(
  command: string,
  timeoutMs: number,
): Promise<TimeoutResult> {
  let collected = ''
  const settle: { fn: (() => void) | null } = { fn: null }
  const underlyingSettled = new Promise<void>((resolve) => {
    settle.fn = resolve
  })

  const commandPromise = (async () => {
    try {
      await executeStream(command, (chunk) => {
        collected += chunk
      })
    } finally {
      settle.fn?.()
    }
  })()

  const timeout = new Promise<TimeoutResult>((resolve) => {
    setTimeout(() => resolve({ output: collected, timedOut: true }), timeoutMs)
  })

  const result = await Promise.race([
    commandPromise.then(() => ({ output: collected, timedOut: false })),
    timeout,
  ])

  if (result.timedOut) {
    await underlyingSettled
  }

  return result
}

// ---------------------------------------------------------------------------
// Emulate state for stop handling
// ---------------------------------------------------------------------------

let emulateSettled = false
let emulateSettleResolve: (() => void) | null = null

function resetEmulateState() {
  emulateSettled = false
  emulateSettleResolve = null
}

function createEmulateSettlePromise(): Promise<void> {
  return new Promise<void>((resolve) => {
    emulateSettleResolve = resolve
  })
}

function markEmulateSettled() {
  emulateSettled = true
  emulateSettleResolve?.()
  emulateSettleResolve = null
}

// ---------------------------------------------------------------------------
// Action execution — single-flight lock + cancelRequested + timeout settlement
// ---------------------------------------------------------------------------

export async function runAction(
  action: ActionId,
  foundStep: ScanStepId | null,
  scanResult: ScanResult | null,
  loadedCardIdUid?: string | null,
): Promise<ActionResult> {
  const store = useGuiStore()
  const availability = getActionAvailability(foundStep, foundStep === 't55xx' && !loadedCardIdUid, loadedCardIdUid)
  const avail = availability[action]

  if (!avail?.available) {
    return {
      action,
      command: null,
      output: '',
      status: 'error',
      error: avail?.reason ?? 'Action not available',
    }
  }

  const command = buildActionCommand(action, foundStep, scanResult, loadedCardIdUid)
  if (!command) {
    return {
      action,
      command: null,
      output: '',
      status: 'error',
      error: 'No command for this action and card type',
    }
  }

  let mySessionId: number | null = null
  let myToken: number
  if (action === 'emulate') {
    mySessionId = store.nextEmulateSessionId()
    myToken = mySessionId
  } else {
    myToken = store.nextCommandToken()
  }

  const locked = store.acquireCommandLock(myToken)
  if (!locked) {
    return {
      action,
      command,
      output: '',
      status: 'error',
      error: 'A command is already running',
    }
  }

  if (action === 'emulate') {
    store.setEmulating(true)
    resetEmulateState()
    createEmulateSettlePromise()
  }

  // Set running feedback
  store.setActionFeedback({
    action,
    status: 'running',
    command,
    output: '',
    error: null,
  })

  let collected = ''
  try {
    if (store.cancelRequested) {
      store.setCancelRequested(false)
      throw new Error('Cancelled by user')
    }

    if (action === 'emulate') {
      // Emulate (lf sim) is a long-running command. Run without the short-command
      // timeout; it is stopped by stopEmulate() via sendInput('\x03'). Do NOT use
      // runCommandWithTimeout here: its await underlyingSettled on timeout hangs
      // forever because lf sim never completes on its own.
      await executeStream(command, (chunk) => {
        collected += chunk
      })
      // Stream settled (lf sim completed or was stopped via Ctrl+C)
      markEmulateSettled()
    } else {
      const { output, timedOut } = await runCommandWithTimeout(command, 15000)
      collected = output

      if (store.cancelRequested) {
        store.setCancelRequested(false)
        throw new Error('Cancelled by user')
      }
    }

    // Set completed feedback
    store.setActionFeedback({
      action,
      status: 'completed',
      command,
      output: collected,
      error: null,
    })

    return {
      action,
      command,
      output: collected,
      status: 'done',
      error: null,
    }
  } catch (e) {
    const errorMsg = e instanceof Error ? e.message : String(e)
    if (action === 'emulate') {
      markEmulateSettled()
    }
    store.setActionFeedback({
      action,
      status: 'failed',
      command,
      output: collected,
      error: errorMsg,
    })
    return {
      action,
      command,
      output: collected,
      status: 'error',
      error: errorMsg,
    }
  } finally {
    if (action === 'emulate') {
      // Only clear emulating if this session is still current; a later
      // EMULATE session may have started while this executeStream was pending.
      if (store.emulateSessionId === mySessionId) {
        store.setEmulating(false)
      }
    }
    if (locked) {
      // Session-bound release: only release if we still own the lock.
      // stopEmulate timeout may have already released it for this session.
      store.releaseCommandLock(myToken)
    }
  }
}

// ---------------------------------------------------------------------------
// Emulate stop — sends interrupt via stdin, waits for stream to settle
// ---------------------------------------------------------------------------

export async function stopEmulate(): Promise<void> {
  const store = useGuiStore()

  if (!store.emulating || store.cancelRequested) {
    return
  }

  // Record which EMULATE session is being stopped, for session-bound lock release
  store.stoppedSessionId = store.emulateSessionId

  store.setActionFeedback({
    action: 'emulate',
    status: 'running',
    command: null,
    output: 'Stopping...',
    error: null,
  })

  store.setCancelRequested(true)
  try {
    await sendInput('\x03')
  } catch {
    // sendInput may fail if no session; ignore
  }
  store.setCancelRequested(false)

  // Wait for stream to settle, max 5 seconds
  const startTime = Date.now()
  while (!emulateSettled && Date.now() - startTime < 5000) {
    await new Promise((r) => setTimeout(r, 100))
  }

  if (!emulateSettled) {
    // Stream did not settle within 5 seconds
    store.setActionFeedback({
      action: 'emulate',
      status: 'failed',
      command: null,
      output: '',
      error: 'Stop unverified - command may still be running. Restart the app to recover.',
    })
    // Release lock and stop emulating so SCAN and other actions work immediately after Stop
    store.setEmulating(false)
    store.releaseCommandLock(store.stoppedSessionId)
    return
  }

  // Stream settled after stop
  store.setActionFeedback({
    action: 'emulate',
    status: 'completed',
    command: null,
    output: 'Emulate stopped',
    error: null,
  })
  store.setEmulating(false)
  // Do NOT release command lock here — runAction finally owns release for
  // this EMULATE session. stopEmulate timeout path already released if needed.
}

  // ---------------------------------------------------------------------------
  // Save — stores last scan result locally with name, date, raw output
  // ---------------------------------------------------------------------------

export function saveCard(
  name: string,
  cardType: string,
  rawOutput: string,
  idUid?: string,
  summary?: string,
): SavedCard {
  const store = useGuiStore()
  const id = crypto.randomUUID?.() ?? String(Date.now())
  const date = new Date().toISOString()
  const card: SavedCard = { id, name, date, cardType, rawOutput, idUid, summary }
  store.addSavedCard(card)
  return card
}

export function getSavedCards(): SavedCard[] {
  const store = useGuiStore()
  return store.getSavedCards()
}

export function deleteSavedCard(id: string): void {
  const store = useGuiStore()
  store.deleteSavedCard(id)
}

// ---------------------------------------------------------------------------
// Verify — rescan and compare exact ID/UID with pass/fail result
// ---------------------------------------------------------------------------

export async function runVerify(
  foundStep: ScanStepId | null,
  scanResult: ScanResult | null,
  loadedCardIdUid?: string | null,
): Promise<{ pass: boolean; expected: string | null; actual: string | null; output: string }> {
  if (!foundStep || !scanResult) {
    return { pass: false, expected: null, actual: null, output: '' }
  }

  const step = scanResult.steps.find((s) => s.id === foundStep)
  const priorOutput = step?.rawOutput ?? ''

  let expected: string | null = null
  if (foundStep === 'lfSearch') {
    expected = loadedCardIdUid ?? extractEm410xId(priorOutput) ?? extractUid(priorOutput)
  } else if (foundStep === 'hf14a' || foundStep === 'hfSearch') {
    expected = loadedCardIdUid ?? extractUid(priorOutput)
  }

  const command = buildActionCommand('verify', foundStep, scanResult, loadedCardIdUid)
  if (!command) {
    return { pass: false, expected, actual: null, output: 'No verify command for this card type' }
  }

  const store = useGuiStore()
  const verifyToken = store.nextCommandToken()
  const locked = store.acquireCommandLock(verifyToken)
  if (!locked) {
    return { pass: false, expected, actual: null, output: 'A command is already running' }
  }

  store.setActionFeedback({
    action: 'verify',
    status: 'running',
    command,
    output: '',
    error: null,
  })

  try {
    const { output } = await runCommandWithTimeout(command, 15000)
    let actual: string | null = null
    if (foundStep === 'lfSearch') {
      actual = extractEm410xId(output) ?? extractUid(output)
    } else if (foundStep === 'hf14a' || foundStep === 'hfSearch') {
      actual = extractUid(output)
    }
    const pass = expected !== null && actual !== null && expected === actual

    store.setActionFeedback({
      action: 'verify',
      status: pass ? 'completed' : 'failed',
      command,
      output,
      error: pass ? null : `VERIFY FAIL expected ${expected} actual ${actual ?? 'not found'}`,
    })

    return { pass, expected, actual, output }
  } catch (e) {
    const errorMsg = e instanceof Error ? e.message : String(e)
    store.setActionFeedback({
      action: 'verify',
      status: 'failed',
      command,
      output: '',
      error: errorMsg,
    })
    return {
      pass: false,
      expected,
      actual: null,
      output: errorMsg,
    }
  } finally {
    if (locked) {
      store.releaseCommandLock(verifyToken)
    }
  }
}
