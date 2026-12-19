import { executeStream } from '@/services/pm3'
import { useGuiStore } from '@/stores/gui'
import type { ScanResult, ScanStepId, ScanStepResult } from '@/stores/gui'

export interface ScanStepDef {
  id: ScanStepId
  command: string
  percent: number
  timeoutMs: number
}

export interface ScanProgress {
  stepIndex: number
  stepId: ScanStepId
  percent: number
  status: 'running' | 'completed'
}

export const SCAN_STEPS: ScanStepDef[] = [
  { id: 'hf14a', command: 'hf 14a info', percent: 23, timeoutMs: 4000 },
  { id: 'lfSearch', command: 'lf search', percent: 33, timeoutMs: 14000 },
  { id: 'hfSearch', command: 'hf search', percent: 53, timeoutMs: 14000 },
  { id: 't55xx', command: 'lf t55xx detect', percent: 67, timeoutMs: 4000 },
  { id: 'em4x05', command: 'lf em 4x05 info', percent: 83, timeoutMs: 4000 },
  { id: 'felica', command: 'hf felica reader', percent: 90, timeoutMs: 4000 },
]

function newStep(id: ScanStepId, command: string, percent: number): ScanStepResult {
  return { id, command, percent, status: 'not-found', rawOutput: '', summary: null }
}

function skippedStep(id: ScanStepId, command: string, percent: number): ScanStepResult {
  return { id, command, percent, status: 'skipped', rawOutput: '', summary: null }
}

interface TimeoutResult {
  output: string
  timedOut: boolean
}

async function runCommandWithTimeout(command: string, timeoutMs: number): Promise<TimeoutResult> {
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

  // Never let the next step start while the underlying executeStream is still
  // pending. On timeout, await settlement of the in-flight command before
  // returning so commands never overlap.
  if (result.timedOut) {
    await underlyingSettled
  }

  return result
}

// hf14a / hf search UID: "UID: 01 02 03 04" or "UID: 04:11:22:33:44:55:66"
// 4-10 hex byte pairs, space or colon separators
const HF_UID_RE = /UID\s*:\s*((?:[0-9A-Fa-f]{2}[\s:]*){4,10})/i

function hasUidLine(output: string): boolean {
  return HF_UID_RE.test(output)
}

function extractUidLine(output: string): string | null {
  const match = output.match(HF_UID_RE)
  return match ? `UID: ${match[1].trim()}` : null
}

// iCLASS / Picopass detection marker: "[+] ... iCLASS | Picopass"
const HF_ICLASS_RE = /\[\+\].*(?:iCLASS|Picopass)/i
// MIFARE Classic text fallback
const HF_MIFARE_CLASSIC_RE = /MIFARE Classic/i

function isFound(id: ScanStepId, output: string): boolean {
  switch (id) {
    case 'hf14a':
      return hasUidLine(output)
    case 'hfSearch':
      // UID, or iCLASS/Picopass [+] marker, or MIFARE Classic text fallback.
      // Empty output / "No known/supported 13.56 MHz tags found" / "No data found"
      // fall through to not-found when no positive marker matches.
      if (hasUidLine(output)) return true
      if (HF_ICLASS_RE.test(output)) return true
      if (HF_MIFARE_CLASSIC_RE.test(output)) return true
      return false
    case 'lfSearch':
      // EM410x is authoritative: "EM 410x ID" + optional -/: + 10 hex digits.
      // Matches even if "No known 125/134 kHz tags found" or a T55xx line also appear.
      if (/EM\s*410x\s+ID\s*[-:]?\s*[0-9A-Fa-f]{10}/i.test(output)) return true
      // Named LF credential lines: ID/FC/raw with : or = and hex data.
      if (/(?:ID|FC|raw)\s*[:=]\s*[0-9A-Fa-f]/i.test(output)) return true
      // Bare T55xx chipset text (Chipset... T55xx|T55x7|T5555|T5577) must NOT match
      // here — pipeline continues to the lf t55xx detect step.
      return false
    case 't55xx':
      // Chip family T55xx|T55x7|T5577|T5555 with optional Chip type/Chip set label
      // and dots. Empty chip value ("Chip type......... ") does not match.
      return /(?:Chip\s*(?:type|set)\s*\.+\s*)?\b(T55xx|T55x7|T5577|T5555)\b/i.test(output)
    case 'em4x05':
      // Substring match for EM4x05 family chips.
      return /EM4x05|EM4x69|EM4305|EM4469/i.test(output)
    case 'felica':
      // IDm with : or = and non-empty hex is required; PMm alone without IDm is not-found.
      return /IDm\s*[:=]\s*[0-9A-Fa-f]/i.test(output)
    default:
      return false
  }
}

function extractSummary(id: ScanStepId, output: string): string | null {
  switch (id) {
    case 'hf14a':
    case 'hfSearch': {
      const uid = output.match(HF_UID_RE)
      if (uid) return `UID: ${uid[1].trim()}`
      if (id === 'hfSearch') {
        const iclass = output.match(HF_ICLASS_RE)
        if (iclass) return iclass[0].trim()
        const mf = output.match(HF_MIFARE_CLASSIC_RE)
        if (mf) return mf[0].trim()
      }
      return null
    }
    case 'lfSearch': {
      // EM410x authoritative line.
      const em410x = output.match(/EM\s*410x\s+ID\s*[-:]?\s*[0-9A-Fa-f]{10}/i)
      if (em410x) return em410x[0].trim()
      // Named LF credential line: ID/FC/raw with : or = and hex data.
      const named = output.match(/(?:ID|FC|raw)\s*[:=]\s*[0-9A-Fa-f][^\n]*/i)
      if (named) return named[0].trim()
      return null
    }
    case 't55xx': {
      const match = output.match(
        /(?:Chip\s*(?:type|set)\s*\.+\s*)?\b(T55xx|T55x7|T5577|T5555)\b/i,
      )
      return match ? match[0].trim() : null
    }
    case 'em4x05': {
      const match = output.match(/EM4x05|EM4x69|EM4305|EM4469/i)
      return match ? match[0] : null
    }
    case 'felica': {
      const match = output.match(/IDm\s*[:=]\s*[0-9A-Fa-f\s]+/i)
      return match ? match[0].trim() : null
    }
    default:
      return null
  }
}

export async function runScan(onProgress?: (progress: ScanProgress) => void): Promise<ScanResult> {
  const store = useGuiStore()
  store.clearScan()

  const steps: ScanStepResult[] = SCAN_STEPS.map((def) =>
    newStep(def.id, def.command, def.percent),
  )
  let foundStep: ScanStepId | null = null
  let summary: string | null = null
  let overallStatus: ScanResult['status'] = 'not-found'
  let cancelled = false

  const scanToken = store.nextCommandToken()
  const locked = store.acquireCommandLock(scanToken)
  if (!locked) {
    for (const step of steps) {
      step.status = 'skipped'
      step.rawOutput = ''
      step.summary = null
    }
    const result: ScanResult = {
      status: 'error',
      foundStep: null,
      summary: null,
      steps,
    }
    store.setScanResult(result)
    return result
  }
  try {
    for (let i = 0; i < SCAN_STEPS.length; i++) {
      const def = SCAN_STEPS[i]
      const step = steps[i]

      if (store.cancelRequested) {
        cancelled = true
        for (let j = i; j < steps.length; j++) {
          steps[j].status = 'skipped'
          steps[j].rawOutput = ''
          steps[j].summary = null
        }
        overallStatus = 'cancelled'
        break
      }

      // Report progress: step is running
      const progressRunning: ScanProgress = { stepIndex: i, stepId: def.id, percent: def.percent, status: 'running' }
      onProgress?.(progressRunning)
      store.setScanProgress(progressRunning)

      let rawOutput = ''
      let stepStatus: ScanStepResult['status'] = 'not-found'
      let stepSummary: string | null = null

      try {
        const { output, timedOut } = await runCommandWithTimeout(def.command, def.timeoutMs)
        rawOutput = output
        if (timedOut) {
          stepStatus = 'timeout'
        } else if (isFound(def.id, output)) {
          stepStatus = 'found'
          stepSummary = extractSummary(def.id, output)
          foundStep = def.id
          summary = stepSummary
          overallStatus = 'found'
        } else {
          stepStatus = 'not-found'
        }
      } catch {
        stepStatus = 'error'
      }

      step.status = stepStatus
      step.rawOutput = rawOutput
      step.summary = stepSummary

      // Report progress: step completed
      const progressCompleted: ScanProgress = { stepIndex: i, stepId: def.id, percent: def.percent, status: 'completed' }
      onProgress?.(progressCompleted)
      store.setScanProgress(progressCompleted)

      if (stepStatus === 'found') {
        for (let j = i + 1; j < steps.length; j++) {
          steps[j].status = 'skipped'
          steps[j].rawOutput = ''
          steps[j].summary = null
        }
        break
      }
    }
  } finally {
    if (locked) {
      store.releaseCommandLock(scanToken)
    }
  }

  if (cancelled && overallStatus !== 'found') {
    overallStatus = 'cancelled'
  }

  const result: ScanResult = {
    status: overallStatus,
    foundStep,
    summary,
    steps,
  }
  store.setScanResult(result)
  return result
}
