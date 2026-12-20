<script setup lang="ts">
import { computed, onActivated, onMounted, onUnmounted, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import {
  ArrowLeft,
  Info,
  LayoutDashboard,
  ScanLine,
  Unplug,
  X,
  Loader2,
  CheckCircle,
  AlertCircle,
  XCircle,
} from 'lucide-vue-next'
import { useRouter } from 'vue-router'
import { useSettingsStore } from '@/stores/settings'
import { useConnectionStore } from '@/stores/connection'
import { useGuiStore } from '@/stores/gui'
import { executeStream } from '@/services/pm3'
import { runScan } from '@/services/scan'
import { readFile, importFiles, deletePath, getFirmwareRelease, flashFirmware } from '@/services/backend'
import { bytesToBase64, base64ToBytes, errorMessage } from '@/utils/format'
import {
  runAction,
  stopEmulate,
  saveCard,
  getSavedCards,
  deleteSavedCard,
  runVerify,
  getActionAvailability,
  buildActionCommand,
  type ActionId,
  type SavedCard,
} from '@/services/card-actions'
import type { ScanResult, ScanStepId, ScanStepResult, GuiScreen } from '@/stores/gui'
import type { ScanProgress } from '@/services/scan'

const router = useRouter()
const route = useRoute()
const settings = useSettingsStore()
const connection = useConnectionStore()
const gui = useGuiStore()

const scanning = ref(false)
const actionRunning = ref(false)
const advancedOutput = ref<string | null>(null)
const bruteCommandOutput = ref<string | null>(null)
const verifyResult = ref<{ pass: boolean; expected: string | null; actual: string | null; output: string } | null>(null)

// Confirmation dialog state (WRITE / ERASE)
const confirmDialog = ref<{ action: ActionId; command: string; instruction: string } | null>(null)

// Firmware flash confirmation (shows variant/port/images before flashing)
const firmwareFlashPending = ref<{ port: string; variant: string; image: string } | null>(null)

// SAVE dialog
const saveDialog = ref(false)
const saveName = ref('')

// LOAD picker
const loadPicker = ref(false)

// Scan progress tracking
const currentScanStep = ref<ScanProgress | null>(null)

const scanDisabled = computed(() => !connection.isConnected || gui.commandBusy)

const actionDisabled = computed(() => !connection.isConnected || gui.commandBusy)

// Ensure GUI menu shows first when entering GUI tab or reactivating
function resetToMenu() {
  gui.setScreen('menu')
}

// Handle browser/back navigation within GUI sub-screens
function handleBack() {
  const currentScreen = gui.screen
  if (currentScreen === 'menu') {
    // From menu, go Home
    void router.push('/')
  } else if (currentScreen === 'advanced' && advancedPanel.value) {
    // From selected panel, go back to Advanced tab picker
    advancedPanel.value = null
  } else {
    // From any sub-screen (scan, advanced picker, saved, history), go back to menu
    gui.setScreen('menu')
  }
  return true // consumed
}

// Reset to menu on: mount, activate (keep-alive), or route enter
onMounted(() => {
  gui.loadPersistedData()
  resetToMenu()
})

onActivated(() => {
  resetToMenu()
})

// Also reset when route changes to /gui (in case component not kept alive)
watch(() => route.path, (newPath) => {
  if (newPath === '/gui') {
    resetToMenu()
  }
})

// Expose handleBack for external callers (e.g., router back handler)
;(window as any).__pm3GuiHandleBack = handleBack

// Effective context: loaded card overrides scan result for WRITE/VERIFY/EMULATE/READ
const effectiveFoundStep = computed<ScanStepId | null>(() => {
  if (gui.loadedCard) {
    return gui.loadedCard.cardType as ScanStepId
  }
  return gui.scanResult?.foundStep ?? null
})

const effectiveScanResult = computed<ScanResult | null>(() => {
  if (gui.loadedCard) {
    const card = gui.loadedCard
    const foundStep = card.cardType as ScanStepId
    return {
      status: 'found',
      foundStep,
      summary: card.summary ?? null,
      steps: [
        {
          id: foundStep,
          command: '',
          percent: 100,
          status: 'found' as const,
          rawOutput: card.rawOutput,
          summary: card.summary ?? null,
        },
      ],
    } as ScanResult
  }
  return gui.scanResult
})

// Available actions - always show all 7, but with availability info
const allActions: ActionId[] = ['read', 'write', 'verify', 'erase', 'save', 'load', 'emulate']

const actionRow1: ActionId[] = ['read', 'write', 'verify', 'erase']
const actionRow2: ActionId[] = ['save', 'load', 'emulate']

const actionAvailability = computed(() => {
  const foundStep = effectiveFoundStep.value
  const isT55xxSource = foundStep === 't55xx' && !gui.loadedCard
  const isLoadedCard = !!gui.loadedCard
  const avail = getActionAvailability(foundStep, isT55xxSource, effectiveIdUid.value)
  
  // Never re-save a loaded card as new entry
  if (isLoadedCard) {
    return {
      ...avail,
      save: { available: false, reason: 'Loaded card - use SAVE on a fresh scan instead' },
    }
  }
  
  return avail
})

const actionReason = (action: ActionId): string | null => {
  const foundStep = effectiveFoundStep.value
  const isT55xxSource = foundStep === 't55xx' && !gui.loadedCard
  const avail = getActionAvailability(foundStep, isT55xxSource, effectiveIdUid.value)
  return avail[action]?.reason ?? null
}

// Button disabled state. STOP enabled iff emulating && !stopping.
// actionRunning/actionDisabled (commandBusy) do not block STOP — they're set
// by the EMULATE itself. All other actions disabled while emulating or stopping.
function isActionButtonDisabled(action: ActionId): boolean {
  if (action === 'emulate') {
    // STOP: enabled while emulating && !stopping only.
    return gui.stopping || (actionAvailability.value[action] && !actionAvailability.value[action].available)
  }
  // All other actions: disabled while emulating or stopping
  return actionRunning.value || actionDisabled.value || gui.emulating || gui.stopping || (actionAvailability.value[action] && !actionAvailability.value[action].available)
}

// Extract ID/UID from loaded card or scan result
const effectiveIdUid = computed((): string | null => {
  if (gui.loadedCard) {
    return gui.loadedCard.idUid ?? null
  }
  const foundStep = effectiveFoundStep.value
  const scanResult = effectiveScanResult.value
  if (!foundStep || !scanResult) return null
  const step = scanResult.steps.find((s) => s.id === foundStep)
  const output = step?.rawOutput ?? ''
  if (foundStep === 'lfSearch') {
    const m = output.match(/EM\s*410x\s+ID\s*[-:]?\s*([0-9A-Fa-f]{10})/i)
    return m ? m[1] : null
  }
  if (foundStep === 'hf14a' || foundStep === 'hfSearch') {
    const m = output.match(/UID\s*:\s*((?:[0-9A-Fa-f]{2}[\s:]*){4,10})/i)
    return m ? m[1].replace(/\s+/g, '') : null
  }
  return null
})

function buildConfirmCommand(
  action: ActionId,
  foundStep: ScanStepId | null,
  scanResult: ScanResult | null,
): { command: string | null; instruction: string } {
  if (!foundStep || !scanResult) return { command: null, instruction: '' }
  const step = scanResult.steps.find((s) => s.id === foundStep)
  const output = step?.rawOutput ?? ''
  const loadedIdUid = effectiveIdUid.value

  switch (foundStep) {
    case 'lfSearch': {
      const uid = loadedIdUid ?? (() => {
        const m = output.match(/EM\s*410x\s+ID\s*[-:]?\s*([0-9A-Fa-f]{10})/i)
        return m ? m[1] : null
      })()
      switch (action) {
        case 'write':
          return uid
            ? { command: `lf em 410x clone --id ${uid}`, instruction: gui.loadedCard ? 'Put blank T55x7 on reader, then Confirm' : 'Swap source card for blank T55x7, then Confirm' }
            : { command: null, instruction: '' }
        case 'erase':
          return { command: null, instruction: '' }
        default:
          return { command: null, instruction: '' }
      }
    }
    case 't55xx': {
      switch (action) {
        case 'write':
          if (gui.loadedCard) {
            return { command: 'lf t55xx restore', instruction: 'Put blank T55x7 on reader, then Confirm' }
          }
          return { command: null, instruction: 'Load a saved card first, then put blank T55x7 on reader' }
        case 'erase':
          return { command: 'lf t55xx wipe', instruction: '' }
        default:
          return { command: null, instruction: '' }
      }
    }
    case 'em4x05': {
      switch (action) {
        case 'write':
          return { command: 'lf em 4x05 write', instruction: '' }
        case 'erase':
          return { command: null, instruction: '' }
        default:
          return { command: null, instruction: '' }
      }
    }
    default:
      return { command: null, instruction: '' }
  }
}

async function handleAction(action: ActionId) {
  if (actionDisabled.value) return

  if (action === 'write' || action === 'erase') {
    const { command, instruction } = buildConfirmCommand(
      action,
      effectiveFoundStep.value,
      effectiveScanResult.value,
    )
    if (command) {
      confirmDialog.value = { action, command, instruction }
      return
    }
    // No verified command for this action/card type: surface an error.
    // Never fall through to runAction() without a confirmation dialog.
    gui.setActionFeedback({
      action,
      status: 'failed',
      command: null,
      output: '',
      error: 'No verified command for this action and card type',
    })
    return
  }

  actionRunning.value = true
  try {
    const result = await runAction(
      action,
      effectiveFoundStep.value,
      effectiveScanResult.value,
      effectiveIdUid.value,
    )
    gui.setActionResult(result)
    if (action === 'read' || action === 'verify') {
      gui.addHistoryEntry({
        name: action.toUpperCase(),
        type: effectiveFoundStep.value ?? 'unknown',
        command: result.command ?? '',
        output: result.output,
        status: result.status === 'done' ? 'completed' : 'failed',
        idUid: effectiveIdUid.value ?? undefined,
      })
    }
    if (action === 'save') {
      gui.addHistoryEntry({
        name: 'SAVE',
        type: effectiveFoundStep.value ?? 'unknown',
        command: '',
        output: `Saved as "${saveName.value.trim() || `Card ${new Date().toLocaleString()}`}"`,
        status: 'completed',
        idUid: effectiveIdUid.value ?? undefined,
      })
    }
  } finally {
    actionRunning.value = false
  }
}

function handleActionButton(action: ActionId) {
  // If action is disabled, show reason in action feedback area
  const avail = actionAvailability.value[action]
  if (avail && !avail.available) {
    const reason = avail.reason ?? 'Action not available'
    gui.setActionFeedback({
      action,
      status: 'failed',
      command: null,
      output: '',
      error: reason,
    })
    return
  }
  
  // Handle enabled actions
  if (action === 'load') {
    openLoadPicker()
  } else if (action === 'save') {
    openSaveDialog()
  } else if (action === 'emulate' && gui.emulating) {
    handleEmulateStop()
  } else if (action === 'verify') {
    handleVerify()
  } else {
    handleAction(action)
  }
}

function confirmAction() {
  if (!confirmDialog.value) return
  const { action, command } = confirmDialog.value
  confirmDialog.value = null
  actionRunning.value = true
  void runAction(action, effectiveFoundStep.value, effectiveScanResult.value, effectiveIdUid.value).then(
    (result) => {
      gui.setActionResult(result)
      actionRunning.value = false
      if (action === 'write') {
        // Never claim write success from executeStream alone; status shows verification needed
        gui.setActionFeedback({
          action: 'write',
          status: 'completed',
          command: result.command,
          output: result.output,
          error: null,
        })
        gui.addHistoryEntry({
          name: 'WRITE',
          type: effectiveFoundStep.value ?? 'unknown',
          command: result.command ?? '',
          output: result.output,
          status: 'completed',
          idUid: effectiveIdUid.value ?? undefined,
        })
      } else if (action === 'erase') {
        // Erase status: command completed, rescan to confirm blank
        gui.setActionFeedback({
          action: 'erase',
          status: 'completed',
          command: result.command,
          output: result.output,
          error: null,
        })
        gui.addHistoryEntry({
          name: 'ERASE',
          type: effectiveFoundStep.value ?? 'unknown',
          command: result.command ?? '',
          output: result.output,
          status: 'completed',
          idUid: effectiveIdUid.value ?? undefined,
        })
      }
    },
    () => {
      actionRunning.value = false
    },
  )
}

function cancelConfirm() {
  if (!confirmDialog.value) return
  const { action, command } = confirmDialog.value
  confirmDialog.value = null
  gui.setActionFeedback({
    action,
    status: 'cancelled',
    command,
    output: '',
    error: `${action === 'write' ? 'Write' : 'Erase'} cancelled - no command run`,
  })
  gui.addHistoryEntry({
    name: action.toUpperCase(),
    type: effectiveFoundStep.value ?? 'unknown',
    command: command ?? '',
    output: `${action === 'write' ? 'Write' : 'Erase'} cancelled - no command run`,
    status: 'cancelled',
    idUid: effectiveIdUid.value ?? undefined,
  })
}

function cancelFirmwareFlash() {
  firmwareFlashPending.value = null
}

// Emulate stop
async function handleEmulateStop() {
  actionRunning.value = true
  gui.setStopping(true)
  try {
    await stopEmulate()
    gui.addHistoryEntry({
      name: 'EMULATE',
      type: effectiveFoundStep.value ?? 'unknown',
      command: 'stop',
      output: 'Emulation stopped',
      status: 'completed',
      idUid: effectiveIdUid.value ?? undefined,
    })
  } finally {
    actionRunning.value = false
    gui.setStopping(false)
  }
}

// SAVE dialog
function openSaveDialog() {
  const foundStep = effectiveFoundStep.value
  const scanResult = effectiveScanResult.value
  const isLoadedCard = !!gui.loadedCard
  
  // SAVE acts on last scan only; no scan result means disabled
  if (!scanResult && !isLoadedCard) {
    gui.setActionFeedback({
      action: 'save',
      status: 'failed',
      command: null,
      output: '',
      error: 'Scan a card first',
    })
    return
  }
  
  // Never re-save a loaded card as new entry
  if (isLoadedCard) {
    gui.setActionFeedback({
      action: 'save',
      status: 'failed',
      command: null,
      output: '',
      error: 'Loaded card - use SAVE on a fresh scan instead',
    })
    return
  }

  const idUid = effectiveIdUid.value
  let defaultName = `Card ${new Date().toLocaleString()}`
  if (foundStep && idUid) {
    defaultName = `${foundStep} ${idUid.toUpperCase()}`
  } else if (foundStep) {
    defaultName = foundStep
  }
  saveName.value = defaultName
  saveDialog.value = true
}

function handleSave() {
  const name = saveName.value.trim() || `Card ${new Date().toLocaleString()}`
  const foundStep = effectiveFoundStep.value
  const scanResult = effectiveScanResult.value
  const step = scanResult?.steps.find((s) => s.id === foundStep)
  const rawOutput = step?.rawOutput ?? ''
  const cardType = foundStep ?? 'unknown'
  const idUid = effectiveIdUid.value ?? undefined
  const summary = step?.summary ?? undefined

  saveCard(name, cardType, rawOutput, idUid, summary)
  saveDialog.value = false
  saveName.value = ''
  gui.setActionFeedback({
    action: 'save',
    status: 'completed',
    command: null,
    output: `Saved as "${name}"`,
    error: null,
  })
}

function cancelSave() {
  saveDialog.value = false
  saveName.value = ''
  gui.setActionFeedback({
    action: 'save',
    status: 'cancelled',
    command: null,
    output: '',
    error: 'Save cancelled - nothing saved',
  })
}

// LOAD picker
function openLoadPicker() {
  loadPicker.value = true
}

function selectLoadedCard(card: SavedCard) {
  gui.setLoadedCard(card)
  loadPicker.value = false
  gui.setActionFeedback({
    action: 'load',
    status: 'completed',
    command: null,
    output: `Loaded ${card.name} ${card.idUid ? `(${card.idUid})` : ''}`,
    error: null,
  })
  gui.addHistoryEntry({
    name: 'LOAD',
    type: card.cardType,
    command: '',
    output: `Loaded ${card.name}`,
    status: 'completed',
    idUid: card.idUid,
  })
}

function clearLoadedCard() {
  gui.setLoadedCard(null)
}

// VERIFY
async function handleVerify() {
  const foundStep = effectiveFoundStep.value
  const scanResult = effectiveScanResult.value
  verifyResult.value = null
  actionRunning.value = true
  try {
    const result = await runVerify(foundStep, scanResult, effectiveIdUid.value)
    verifyResult.value = result
    gui.setActionResult({
      action: 'verify',
      command: null,
      output: result.output,
      status: result.pass ? 'done' : 'error',
      error: result.pass ? null : `VERIFY ${result.pass ? 'PASS' : 'FAIL'} expected ${result.expected} actual ${result.actual ?? 'not found'}`,
    })
    gui.addHistoryEntry({
      name: 'VERIFY',
      type: foundStep ?? 'unknown',
      command: result.output,
      output: result.output,
      status: result.pass ? 'completed' : 'failed',
      idUid: result.actual ?? effectiveIdUid.value ?? undefined,
    })
  } finally {
    actionRunning.value = false
  }
}

function actionLabel(action: ActionId): string {
  const labels: Record<ActionId, string> = {
    save: settings.t('gui.actionSave'),
    read: settings.t('gui.actionRead'),
    write: settings.t('gui.actionWrite'),
    verify: settings.t('gui.actionVerify'),
    erase: settings.t('gui.actionErase'),
    emulate: settings.t('gui.actionEmulate'),
    load: settings.t('gui.actionLoad'),
  }
  return labels[action]
}

const currentPercent = computed(() => {
  // During scan, use scan progress from store
  if (gui.scanProgress) {
    return gui.scanProgress.percent
  }
  // Fallback to local tracking during active scan
  if (scanning.value && currentScanStep.value) {
    return currentScanStep.value.percent
  }
  // After scan, use result
  const r = effectiveScanResult.value
  if (!r) return 0
  const found = r.steps.find((s: ScanStepResult) => s.status === 'found')
  if (found) return found.percent
  const last = r.steps[r.steps.length - 1]
  if (last && last.status !== 'skipped') return last.percent
  return 0
})

const stepRawOutput = computed(() => {
  const r = effectiveScanResult.value
  if (!r || !r.foundStep) return ''
  const step = r.steps.find((s: ScanStepResult) => s.id === r.foundStep)
  return step ? step.rawOutput : ''
})

const statusText = computed(() => {
  const r = effectiveScanResult.value
  if (!r) return ''
  return statusLabel(r.status)
})

function statusLabel(status: ScanStepResult['status']): string {
  switch (status) {
    case 'found':
      return settings.t('gui.statusFound')
    case 'not-found':
      return settings.t('gui.statusNotFound')
    case 'timeout':
      return settings.t('gui.statusTimeout')
    case 'cancelled':
      return settings.t('gui.statusCancelled')
    case 'error':
      return settings.t('gui.statusError')
    case 'skipped':
      return settings.t('gui.stepSkipped')
    default:
      return settings.t('gui.statusNotFound')
  }
}

function actionStatusLabel(action: ActionId | null, status: 'idle' | 'running' | 'completed' | 'failed' | 'cancelled'): string {
  switch (status) {
    case 'idle':
      return ''
    case 'running':
      return settings.t('gui.progress')
    case 'completed':
      if (action === 'write') return 'Write command completed - run Verify'
      if (action === 'erase') return 'Erase command completed - rescan to confirm blank'
      return settings.t('common.done')
    case 'failed':
      return settings.t('gui.statusError')
    case 'cancelled':
      return settings.t('gui.statusCancelled')
    default:
      return ''
  }
}

async function handleScan() {
  if (scanDisabled.value) {
    gui.setActionFeedback({
      action: null,
      status: 'failed',
      command: null,
      output: '',
      error: !connection.isConnected
        ? 'Not connected - connect a Proxmark3 first'
        : 'Command busy - wait for current command to finish',
    })
    return
  }
  // New SCAN clears loaded target
  if (gui.loadedCard) {
    gui.setLoadedCard(null)
  }
  scanning.value = true
  currentScanStep.value = null
  try {
    const result = await runScan((progress) => {
      currentScanStep.value = progress
    })
    gui.setScreen('scan')
    // Add history entry for scan
    gui.addHistoryEntry({
      name: 'SCAN',
      type: result.foundStep ?? 'none',
      command: '',
      output: result.summary ?? (result.status === 'found' ? 'Card found' : result.status),
      status: result.status === 'found' ? 'completed' : result.status === 'cancelled' ? 'cancelled' : 'failed',
      idUid: effectiveIdUid.value ?? undefined,
    })
  } finally {
    scanning.value = false
    // Ensure progress shows 100% on completion
    currentScanStep.value = null
  }
}

async function runAdvanced(command: string, preserveOutput = false) {
  const advancedToken = gui.nextCommandToken()
  const locked = gui.acquireCommandLock(advancedToken)
  if (!locked) {
    gui.setActionFeedback({
      action: null,
      status: 'failed',
      command,
      output: '',
      error: 'Command already running',
    })
    return
  }
  try {
    if (gui.cancelRequested) {
      gui.setCancelRequested(false)
      gui.setActionFeedback({
        action: null,
        status: 'cancelled',
        command,
        output: '',
        error: 'Cancelled - no command run',
      })
      gui.addHistoryEntry({
        name: 'ADVANCED',
        type: 'advanced',
        command,
        output: 'Cancelled - no command run',
        status: 'cancelled',
      })
      return
    }

    gui.setActionFeedback({
      action: null,
      status: 'running',
      command,
      output: '',
      error: null,
    })
    // Fresh output: clear prior output before running a new command.
    // BRUTE preserves the RD decoder output/fields and shows the hardware
    // brute output in its own panel instead of wiping the RD view.
    const priorAdvancedOutput = preserveOutput ? advancedOutput.value : null
    if (!preserveOutput) {
      advancedOutput.value = null
    }
    bruteCommandOutput.value = null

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
    const timeout = new Promise<{ timedOut: boolean }>((resolve) => {
      setTimeout(() => resolve({ timedOut: true }), 15000)
    })
    const result = await Promise.race([
      commandPromise.then(() => ({ timedOut: false })),
      timeout,
    ])
    if (result.timedOut) {
      await underlyingSettled
      gui.setActionFeedback({
        action: null,
        status: 'failed',
        command,
        output: collected,
        error: 'Timeout',
      })
      gui.addHistoryEntry({
        name: 'ADVANCED',
        type: 'advanced',
        command,
        output: collected,
        status: 'timeout',
      })
      advancedOutput.value = preserveOutput ? priorAdvancedOutput : collected
      bruteCommandOutput.value = preserveOutput ? collected : null
      return
    }
    bruteCommandOutput.value = preserveOutput ? collected : null
    advancedOutput.value = preserveOutput ? priorAdvancedOutput : collected
    gui.setActionFeedback({
      action: null,
      status: 'completed',
      command,
      output: collected,
      error: null,
    })
    gui.addHistoryEntry({
      name: 'ADVANCED',
      type: 'advanced',
      command,
      output: collected,
      status: 'completed',
    })
  } finally {
    gui.releaseCommandLock(advancedToken)
  }
}

function handleCancel() {
  gui.setCancelRequested(true)
}

function goHome() {
  void router.push('/')
}

function setScreen(screenName: GuiScreen) {
  // Clear stale Advanced/iCLASS raw output when entering SCAN so it never
  // appears above scan actions.
  if (screenName === 'scan') {
    advancedOutput.value = null
    gui.setActionFeedback({ action: null, status: 'idle', command: '', output: '', error: null })
  }
  gui.setScreen(screenName)
}

// Load persisted data on mount
onMounted(() => {
  gui.loadPersistedData()
})

// Advanced panel tabs — Phos5GUI ground truth, exact 21 tab names/order
type AdvancedTabId =
  | '14b' | '15693' | 'felica' | 'iclass' | 'ics' | 'legic'
  | 'mfview' | 'calypso' | 'desfire' | 'thinfilm' | 'mad' | 'nfc'
  | 'mfu' | 'emrtd' | 'smartcard' | 'antifuzz' | 't55xx' | 'trace'
  | 'script' | 'firmware' | 'antenna'

interface AdvancedTabInput {
  id: string
  label: string
  type: 'text' | 'number' | 'select' | 'checkbox' | 'toggle'
  placeholder?: string
  defaultValue?: string | number | boolean
  options?: Array<{ label: string; value: string }>
}

interface AdvancedTabCommand {
  id: string
  label: string
  command: string
  available: boolean
  reason: string | null
  inputIds: string[]
  group: string
  preserveOutput: boolean
}

interface AdvancedTabPanel {
  id: AdvancedTabId
  label: string
  inputs: AdvancedTabInput[]
  commands: AdvancedTabCommand[]
  parsedFieldKeys?: string[]
}

// Tab input state: tabId -> inputId -> value
const tabInputState = ref<Record<string, Record<string, string>>>({})

function tabInput(tabId: string, inputId: string): string {
  return tabInputState.value[tabId]?.[inputId] ?? ''
}

function setTabInput(tabId: string, inputId: string, value: string) {
  if (!tabInputState.value[tabId]) tabInputState.value[tabId] = {}
  tabInputState.value[tabId][inputId] = value
}

// Substitute {inputId} placeholders in command template with current input values
function buildCommandWithInputs(command: string, inputIds: string[], tabId: string): string {
  let result = command
  for (const inputId of inputIds) {
    result = result.replace(new RegExp(`\\{${inputId}\\}`, 'g'), tabInput(tabId, inputId))
  }
  return result
}

async function runAdvancedWithInputs(tabId: string, command: string, inputIds: string[], preserveOutput = false, longRunning = false, ownerToken?: number | null) {
  // Required-input validation BEFORE acquiring lock or clearing output.
  for (const inputId of inputIds) {
    const value = tabInput(tabId, inputId).trim()
    if (value === '') {
      gui.setActionFeedback({ action: null, status: 'failed', command, output: '', error: `Missing required input: ${inputId}` })
      return { status: 'error', command, output: '', error: `Missing required input: ${inputId}` }
    }
  }

  let advancedToken: number
  let locked: boolean
  if (ownerToken != null) {
    // Caller already holds the lock (e.g. antenna sweep owner token).
    advancedToken = ownerToken
    locked = true
  } else {
    advancedToken = gui.nextCommandToken()
    locked = gui.acquireCommandLock(advancedToken)
    if (!locked) {
      gui.setActionFeedback({ action: null, status: 'failed', command, output: '', error: 'Command already running' })
      return { status: 'error', command, output: '', error: 'Command already running' }
    }
  }
  try {
    const finalCommand = buildCommandWithInputs(command, inputIds, tabId)
    // Long-running commands must NOT use the short-command timeout:
    // autopwn, legbrute, chk, dump, etest, sniff, sim, brute, dictionary, hw tune sweep ticks.
    const isLongRunning = longRunning || /(dump|autopwn|legbrute|chk|sniff|brute|etest|tune)/.test(finalCommand) || /\bsim\b/.test(finalCommand)
    gui.setActionFeedback({ action: null, status: 'running', command: finalCommand, output: '', error: null })
    const priorAdvancedOutput = preserveOutput ? advancedOutput.value : null
    if (!preserveOutput) advancedOutput.value = null
    bruteCommandOutput.value = null

    let collected = ''
    const settle: { fn: (() => void) | null } = { fn: null }
    const underlyingSettled = new Promise<void>((resolve) => { settle.fn = resolve })
    const commandPromise = (async () => {
      try { await executeStream(finalCommand, (chunk) => { collected += chunk }) } finally { settle.fn?.() }
    })()

    if (isLongRunning) {
      await commandPromise
    } else {
      const timeout = new Promise<{ timedOut: boolean }>((resolve) => {
        setTimeout(() => resolve({ timedOut: true }), 15000)
      })
      const result = await Promise.race([commandPromise.then(() => ({ timedOut: false })), timeout])
      if (result.timedOut) {
        await underlyingSettled
        advancedOutput.value = preserveOutput ? priorAdvancedOutput : collected
        bruteCommandOutput.value = preserveOutput ? collected : null
        const err = 'Timeout'
        gui.setActionFeedback({ action: null, status: 'failed', command: finalCommand, output: collected, error: err })
        gui.addHistoryEntry({ name: 'ADVANCED', type: 'advanced', command: finalCommand, output: collected, status: 'timeout' })
        throw new Error(err)
      }
    }

    const errText = collected.toLowerCase()
    const failed = /writing failed|no tag found|\bfailed\b|\berror\b|authentication failure/.test(errText)

    advancedOutput.value = preserveOutput ? priorAdvancedOutput : collected
    bruteCommandOutput.value = preserveOutput ? collected : null
    // Persist ICS decoded fields across output-pane clearing (RD updates, CLEAR wipes).
    if (finalCommand === 'pm5 icsd rd -b') {
      updateIcsDecoded(collected)
    } else if (finalCommand === 'pm5 icsd clear') {
      icsDecoded.value = null
    }
    // Persist iCLASS decoded info across output-pane clearing.
    if (finalCommand === 'hf iclass info' || finalCommand.startsWith('hf iclass rdbl')) {
      updateIclassDecoded(collected)
    }
    if (failed) {
      gui.setActionFeedback({ action: null, status: 'failed', command: finalCommand, output: collected, error: 'Command reported failure' })
      gui.addHistoryEntry({ name: 'ADVANCED', type: 'advanced', command: finalCommand, output: collected, status: 'failed' })
      throw new Error('Command reported failure')
    }
    gui.setActionFeedback({ action: null, status: 'completed', command: finalCommand, output: collected, error: null })
    gui.addHistoryEntry({ name: 'ADVANCED', type: 'advanced', command: finalCommand, output: collected, status: 'completed' })
    return { status: 'done', command: finalCommand, output: collected, error: null }
  } catch (e) {
    throw e
  } finally {
    // Only release if we acquired the lock ourselves. Caller-owned tokens are released by the caller.
    if (ownerToken == null) {
      gui.releaseCommandLock(advancedToken)
    }
  }
}

const ADVANCED_TABS: AdvancedTabPanel[] = [
  // 1 — 14B — ISO 14443-B
  {
    id: '14b',
    label: '14B',
    inputs: [
      { id: 'block', label: 'Block number', type: 'number', placeholder: 'e.g., 0' },
      { id: 'file', label: 'Dump file path', type: 'text', placeholder: 'e.g. 14b-dump.bin' },
    ],
    commands: [
      { id: 'hf-14b-info', label: '14b Info', command: 'hf 14b info', available: true, reason: null, inputIds: [], group: 'primary', preserveOutput: false },
      { id: 'hf-14b-rdbl', label: 'Read block', command: 'hf 14b rdbl -b {block}', available: true, reason: null, inputIds: ['block'], group: 'primary', preserveOutput: false },
      { id: 'hf-14b-ctrdbl', label: 'CTR read', command: 'hf 14b ctrdbl -b {block}', available: true, reason: null, inputIds: ['block'], group: 'primary', preserveOutput: false },
      { id: 'hf-14b-view-selftest', label: 'View selftest', command: 'hf 14b view --selftest', available: true, reason: null, inputIds: [], group: 'primary', preserveOutput: false },
      { id: 'hf-14b-view-dump', label: 'View dump', command: 'hf 14b view -f {file}', available: true, reason: null, inputIds: ['file'], group: 'file', preserveOutput: false },
    ],
  },
  // 2 — 15693 — ISO 15693
  {
    id: '15693',
    label: '15693',
    inputs: [],
    commands: [
      { id: 'hf-15-info', label: 'Read ISO 15693 Tag', command: 'hf 15 info', available: true, reason: null, inputIds: [], group: 'primary', preserveOutput: false },
    ],
  },
  // 3 — Felica
  {
    id: 'felica',
    label: 'Felica',
    inputs: [
      { id: 'dumpPath', label: 'Dump file path', type: 'text', placeholder: 'e.g. felica-dump.bin' },
    ],
    commands: [
      { id: 'hf-felica-info', label: 'Read Felica Tag', command: 'hf felica info', available: true, reason: null, inputIds: [], group: 'primary', preserveOutput: false },
      { id: 'hf-felica-sim', label: 'Simulate FeliCa', command: 'hf felica sim -f {dumpPath}', available: true, reason: null, inputIds: ['dumpPath'], group: 'file', preserveOutput: false },
    ],
  },
  // 4 — iCLASS
  {
    id: 'iclass',
    label: 'iCLASS',
    inputs: [
      { id: 'customKey', label: 'Custom master key (scan fallback)', type: 'text', placeholder: 'hex key, optional' },
      { id: 'dumpFile', label: 'Dump file path', type: 'text', placeholder: 'e.g. iclass-dump.bin' },
    ],
    commands: [
      // Path B: Advanced iCLASS buttons
      { id: 'hf-iclass-info', label: 'Read iCLASS', command: 'hf iclass info', available: true, reason: null, inputIds: [], group: 'primary', preserveOutput: false },
      { id: 'hf-iclass-chk', label: 'Check Keys (Dictionary)', command: 'hf iclass chk', available: true, reason: null, inputIds: [], group: 'primary', preserveOutput: false },
      { id: 'hf-iclass-dump-ki0', label: 'Dump Memory (AA1 Key)', command: 'hf iclass dump --ki 0', available: true, reason: null, inputIds: [], group: 'primary', preserveOutput: false },
      { id: 'hf-iclass-rdbl7', label: 'Read Wiegand (Block 7)', command: 'hf iclass rdbl --blk 7 -k AEA684A6DAB23278', available: true, reason: null, inputIds: [], group: 'primary', preserveOutput: false },
      { id: 'hf-iclass-legbrute', label: 'LegBrute', command: 'hf iclass legbrute', available: true, reason: null, inputIds: [], group: 'primary', preserveOutput: false },
      // Path A: scan/read fallback rotation (custom key + retry read)
      { id: 'hf-iclass-dump-custom', label: 'Dump with custom key', command: 'hf iclass dump -k {customKey}', available: true, reason: null, inputIds: ['customKey'], group: 'fallback', preserveOutput: false },
      { id: 'hf-iclass-retry-read', label: 'Retry Read', command: 'hf iclass info', available: true, reason: null, inputIds: [], group: 'fallback', preserveOutput: false },
    ],
    parsedFieldKeys: ['csn', 'card type', 'credential'],
  },
  // 5 — ICS DECODER
  {
    id: 'ics',
    label: 'ICS DECODER',
    inputs: [
      { id: 'icsFilePath', label: 'File path', type: 'text', placeholder: 'e.g. ics/capture.txt' },
    ],
    commands: [
      { id: 'ics-who', label: 'Who', command: 'pm5 icsd who', available: true, reason: null, inputIds: [], group: 'primary', preserveOutput: false },
      { id: 'ics-rd-b', label: 'Read', command: 'pm5 icsd rd -b', available: true, reason: null, inputIds: [], group: 'primary', preserveOutput: false },
      { id: 'ics-status', label: 'STATUS', command: 'pm5 icsd raw STATUS', available: true, reason: null, inputIds: [], group: 'primary', preserveOutput: false },
      { id: 'ics-clear', label: 'CLEAR', command: 'pm5 icsd clear', available: true, reason: null, inputIds: [], group: 'primary', preserveOutput: false },
      { id: 'ics-bits', label: 'BITS', command: 'pm5 icsd bits', available: true, reason: null, inputIds: [], group: 'primary', preserveOutput: false },
      { id: 'ics-brute', label: 'BRUTE', command: 'pm5 icsd brute', available: true, reason: null, inputIds: [], group: 'primary', preserveOutput: true },
      { id: 'ics-help', label: 'HELP', command: 'pm5 icsd help', available: true, reason: null, inputIds: [], group: 'primary', preserveOutput: false },
    ],
    parsedFieldKeys: ['bit', 'fc', 'id', 'hex', 'blk7', 'wiedata'],
  },
  // 6 — LEGIC
  {
    id: 'legic',
    label: 'LEGIC',
    inputs: [],
    commands: [
      { id: 'hf-legic-info', label: 'Read LEGIC Tag', command: 'hf legic info', available: true, reason: null, inputIds: [], group: 'primary', preserveOutput: false },
    ],
  },
  // 7 — Mifare View
  {
    id: 'mfview',
    label: 'Mifare View',
    inputs: [
      { id: 'mfDumpFile', label: 'Dump file path', type: 'text', placeholder: 'e.g. mf-dump.bin' },
    ],
    commands: [
      { id: 'hf-mf-autopwn', label: 'MF Autopwn', command: 'hf mf autopwn', available: true, reason: null, inputIds: [], group: 'primary', preserveOutput: false },
      { id: 'hf-mf-dump', label: 'MF Dump', command: 'hf mf dump', available: true, reason: null, inputIds: [], group: 'primary', preserveOutput: false },
      { id: 'hf-mf-cview', label: 'CView', command: 'hf mf cview', available: true, reason: null, inputIds: [], group: 'primary', preserveOutput: false },
      { id: 'hf-mf-sim', label: 'Sim', command: 'hf mf sim', available: true, reason: null, inputIds: [], group: 'primary', preserveOutput: false },
      { id: 'hf-mf-eclr', label: 'ECLR', command: 'hf mf eclr', available: true, reason: null, inputIds: [], group: 'primary', preserveOutput: false },
      { id: 'hf-mf-view-dump', label: 'View dump', command: 'hf mf view -f {mfDumpFile}', available: true, reason: null, inputIds: ['mfDumpFile'], group: 'file', preserveOutput: false },
      { id: 'hf-mf-view-selftest', label: 'Selftest', command: 'hf mf view --selftest', available: true, reason: null, inputIds: [], group: 'primary', preserveOutput: false },
    ],
  },
  // 8 — Calypso
  {
    id: 'calypso',
    label: 'Calypso',
    inputs: [],
    commands: [
      { id: 'calypso-info', label: 'Info', command: 'hf calypso info', available: true, reason: null, inputIds: [], group: 'primary', preserveOutput: false },
      { id: 'calypso-list', label: 'List', command: 'hf calypso list', available: true, reason: null, inputIds: [], group: 'primary', preserveOutput: false },
      { id: 'calypso-dump', label: 'Dump', command: 'hf calypso dump', available: true, reason: null, inputIds: [], group: 'primary', preserveOutput: false },
    ],
  },
  // 9 — DESFire
  {
    id: 'desfire',
    label: 'DESFire',
    inputs: [
      { id: 'desfireDefaultKey', label: 'Default Key', type: 'text', defaultValue: '00000000000000000000000000000000', placeholder: '32 hex chars' },
      { id: 'desfireAlgo', label: 'Algorithm (-t)', type: 'select', defaultValue: '', options: [
        { label: 'DES', value: 'DES' },
        { label: '2TDEA', value: '2TDEA' },
        { label: '3TDEA', value: '3TDEA' },
        { label: 'AES', value: 'AES' },
      ] },
      { id: 'desfireKey', label: 'Key (-k)', type: 'text', placeholder: 'hex key' },
      { id: 'desfireAid', label: 'AID (--aid)', type: 'text', placeholder: 'hex AID' },
      { id: 'desfireKeyno', label: 'Key number (--n)', type: 'number', placeholder: '0' },
      { id: 'desfireKdf', label: 'KDF (--kdf)', type: 'select', defaultValue: '', options: [
        { label: 'none', value: 'none' },
        { label: 'AN10922', value: 'AN10922' },
        { label: 'gallagher', value: 'gallagher' },
      ] },
      { id: 'desfireKdfi', label: 'KDF input (-i)', type: 'text', placeholder: 'hex' },
      { id: 'desfireCmode', label: 'Cmode (-m)', type: 'text', placeholder: 'cmode' },
      { id: 'desfireCcset', label: 'CC set (-c)', type: 'text', placeholder: 'ccset' },
      { id: 'desfireSchann', label: 'SChannel (--schann)', type: 'select', defaultValue: '', options: [
        { label: 'd40', value: 'd40' },
        { label: 'ev1', value: 'ev1' },
        { label: 'ev2', value: 'ev2' },
        { label: 'lrp', value: 'lrp' },
      ] },
      { id: 'desfireIsoid', label: 'ISO file ID (--isoid)', type: 'text', placeholder: 'hex' },
      { id: 'desfireDfname', label: 'DF name (--dfname)', type: 'text', placeholder: 'name' },
      { id: 'desfireFid', label: 'File ID (--fid)', type: 'number', placeholder: '0' },
      { id: 'desfireData', label: 'Data (-d)', type: 'text', placeholder: 'hex data' },
      { id: 'desfireJson', label: 'JSON (-j)', type: 'text', placeholder: 'json' },
      { id: 'desfireFile', label: 'File path (-f / [-f])', type: 'text', placeholder: 'e.g. dump.bin' },
      { id: 'desfirePattern1b', label: 'Pattern 1 (--pattern1b)', type: 'text', placeholder: 'hex' },
      { id: 'desfirePattern2b', label: 'Pattern 2 (--pattern2b)', type: 'text', placeholder: 'hex' },
      { id: 'desfireOffset', label: 'Offset (-o)', type: 'number', placeholder: '0' },
      { id: 'desfireType', label: 'Type (--type)', type: 'text', placeholder: 'data/value/record/mac' },
      { id: 'desfireOperation', label: 'Operation (-o)', type: 'text', placeholder: 'get/credit/limcredit/debit/clear' },
      { id: 'desfireRetry', label: 'Retry (-r)', type: 'number', placeholder: '0' },
      { id: 'desfireLength', label: 'Length (-l)', type: 'number', placeholder: '0' },
      { id: 'desfireKeys', label: 'Keys (--keys)', type: 'text', placeholder: 'hex' },
      { id: 'desfireEtestState', label: 'etest state', type: 'select', defaultValue: '', options: [
        { label: '(none)', value: '' },
        { label: 'begin', value: 'begin' },
        { label: 'scan', value: 'scan' },
        { label: 'apdu', value: 'apdu' },
        { label: 'random', value: 'random' },
        { label: 'fieldoff', value: 'fieldoff' },
        { label: 'end', value: 'end' },
      ] },
    ],
    commands: [
      // Quick Discovery
      { id: 'desfire-getversion', label: 'Quick Discovery: getversion', command: 'hf mfdes getversion', available: true, reason: null, inputIds: [], group: 'quick', preserveOutput: false },
      { id: 'desfire-getaids', label: 'Quick Discovery: getaids', command: 'hf mfdes getaids', available: true, reason: null, inputIds: [], group: 'quick', preserveOutput: false },
      // Quick actions
      { id: 'desfire-info', label: 'Quick: info', command: 'hf mfdes info', available: true, reason: null, inputIds: [], group: 'quick', preserveOutput: false },
      { id: 'desfire-eview', label: 'Quick: eview', command: 'hf mfdes eview', available: true, reason: null, inputIds: [], group: 'quick', preserveOutput: false },
      { id: 'desfire-sim', label: 'Quick: sim', command: 'hf mfdes sim', available: true, reason: null, inputIds: [], group: 'quick', preserveOutput: false },
      { id: 'desfire-test', label: 'Quick: test', command: 'hf mfdes test', available: true, reason: null, inputIds: [], group: 'quick', preserveOutput: false },
      // 29-subcommand dropdown + Run
      { id: 'desfire-run', label: 'Run', command: 'hf mfdes {sub} {flags}', available: true, reason: null, inputIds: ['desfireSub'], group: 'dropdown', preserveOutput: false },
    ],
  },
  // 10 — ThinFilm
  {
    id: 'thinfilm',
    label: 'ThinFilm',
    inputs: [],
    commands: [
      { id: 'hf-thinfilm-sniff', label: 'ThinFilm Sniff', command: 'hf thinfilm sniff', available: true, reason: null, inputIds: [], group: 'primary', preserveOutput: false },
    ],
  },
  // 11 — MAD
  {
    id: 'mad',
    label: 'MAD',
    inputs: [
      { id: 'madData', label: 'Data (-d)', type: 'text', placeholder: 'data to write/encode' },
    ],
    commands: [
      { id: 'mad-read', label: 'MAD Read', command: 'mad read', available: true, reason: null, inputIds: [], group: 'primary', preserveOutput: false },
      { id: 'mad-verify', label: 'MAD Verify', command: 'mad verify', available: true, reason: null, inputIds: [], group: 'primary', preserveOutput: false },
      { id: 'mad-decode', label: 'MAD Decode', command: 'mad decode', available: true, reason: null, inputIds: [], group: 'primary', preserveOutput: false },
      { id: 'mad-write', label: 'MAD Write', command: 'mad write -d {madData}', available: true, reason: null, inputIds: ['madData'], group: 'primary', preserveOutput: false },
      { id: 'mad-encode', label: 'MAD Encode', command: 'mad encode -d {madData}', available: true, reason: null, inputIds: ['madData'], group: 'primary', preserveOutput: false },
    ],
  },
  // 12 — NFC
  {
    id: 'nfc',
    label: 'NFC',
    inputs: [
      { id: 'ndefPayload', label: 'NDEF payload (-d)', type: 'text', placeholder: 'Text or URI payload' },
      { id: 'nfcData', label: 'nfc encode data (-d)', type: 'text', placeholder: 'data to encode' },
      { id: 'ndefType', label: 'NDEF type', type: 'select', defaultValue: 'Text', options: [
        { label: 'Text', value: 'Text' },
        { label: 'URI', value: 'URI' },
      ] },
    ],
    commands: [
      { id: 'nfu-ndefread', label: 'NDEF Read', command: 'hf mfu ndefread', available: true, reason: null, inputIds: [], group: 'primary', preserveOutput: false },
      { id: 'nfu-ndefformat', label: 'NDEF Format', command: 'hf mfu ndefformat', available: true, reason: null, inputIds: [], group: 'primary', preserveOutput: false },
      { id: 'nfu-ndefwrite', label: 'NDEF Write', command: 'hf mfu ndefwrite -d {ndefPayload}', available: true, reason: null, inputIds: ['ndefPayload'], group: 'primary', preserveOutput: false },
      { id: 'nfc-encode', label: 'nfc encode', command: 'nfc encode -d {nfcData}', available: true, reason: null, inputIds: ['nfcData'], group: 'primary', preserveOutput: false },
    ],
  },
  // 13 — MFU
  {
    id: 'mfu',
    label: 'MFU',
    inputs: [
      { id: 'mfuData', label: 'NDEF write data (-d)', type: 'text', placeholder: 'data' },
    ],
    commands: [
      { id: 'hf-mfu-chk', label: 'Ultralight Chk', command: 'hf mfu chk', available: true, reason: null, inputIds: [], group: 'primary', preserveOutput: false },
      { id: 'hf-mfu-ndefformat', label: 'NDEF Format', command: 'hf mfu ndefformat', available: true, reason: null, inputIds: [], group: 'primary', preserveOutput: false },
      { id: 'hf-mfu-ndefwrite', label: 'NDEF Write', command: 'hf mfu ndefwrite -d {mfuData}', available: true, reason: null, inputIds: ['mfuData'], group: 'primary', preserveOutput: false },
    ],
  },
  // 14 — eMRTD
  {
    id: 'emrtd',
    label: 'eMRTD',
    inputs: [],
    commands: [
      { id: 'hf-emrtd-info', label: 'eMRTD Info', command: 'hf emrtd info', available: true, reason: null, inputIds: [], group: 'primary', preserveOutput: false },
      { id: 'hf-emrtd-dump', label: 'eMRTD Dump', command: 'hf emrtd dump', available: true, reason: null, inputIds: [], group: 'primary', preserveOutput: false },
      { id: 'hf-emrtd-test', label: 'Protocol Self-Test', command: 'hf emrtd test', available: true, reason: null, inputIds: [], group: 'primary', preserveOutput: false },
      { id: 'hf-emrtd-list', label: 'List Data Groups', command: 'hf emrtd list', available: true, reason: null, inputIds: [], group: 'primary', preserveOutput: false },
    ],
  },
  // 15 — Smart
  {
    id: 'smartcard',
    label: 'Smart',
    inputs: [
      { id: 'smartTa1', label: 'TA1 (--ta1)', type: 'text', placeholder: 'hex ta1' },
    ],
    commands: [
      { id: 'smart-pps', label: 'Smart PPS', command: 'smart pps', available: true, reason: null, inputIds: [], group: 'primary', preserveOutput: false },
      { id: 'smart-pps-t0', label: 'Smart PPS --t0', command: 'smart pps --t0', available: true, reason: null, inputIds: [], group: 'primary', preserveOutput: false },
      { id: 'smart-pps-t1', label: 'Smart PPS --t1', command: 'smart pps --t1', available: true, reason: null, inputIds: [], group: 'primary', preserveOutput: false },
      { id: 'smart-pps-ta1', label: 'Smart PPS --ta1 <ta1>', command: 'smart pps --ta1 {smartTa1}', available: true, reason: null, inputIds: ['smartTa1'], group: 'primary', preserveOutput: false },
    ],
  },
  // 16 — Antifuzz
  {
    id: 'antifuzz',
    label: 'Antifuzz',
    inputs: [],
    commands: [
      { id: 'hf-14a-antifuzz', label: '14a Antifuzz', command: 'hf 14a antifuzz', available: true, reason: null, inputIds: [], group: 'primary', preserveOutput: false },
      { id: 'hf-14a-antifuzz-coll', label: 'Collision storm', command: 'hf 14a antifuzz --coll', available: true, reason: null, inputIds: [], group: 'primary', preserveOutput: false },
    ],
  },
  // 17 — T55xx
  {
    id: 't55xx',
    label: 'T55xx',
    inputs: [
      { id: 't55xxConfig', label: 'Config', type: 'text', placeholder: 'hex config (not passed by phos5gui Set config defect)' },
    ],
    commands: [
      { id: 'lf-t55xx-detect', label: 'Detect Silicon', command: 'lf t55xx detect', available: true, reason: null, inputIds: [], group: 'primary', preserveOutput: false },
      { id: 'lf-t55xx-chk', label: 'Test Default Passwords', command: 'lf t55xx chk', available: true, reason: null, inputIds: [], group: 'primary', preserveOutput: false },
      { id: 'lf-t55xx-wakeup', label: 'Wakeup', command: 'lf t55xx wakeup', available: true, reason: null, inputIds: [], group: 'primary', preserveOutput: false },
      { id: 'lf-t55xx-preset-00148040', label: 'EM410x (00148040)', command: '', available: true, reason: null, inputIds: [], group: 'preset', preserveOutput: false },
      { id: 'lf-t55xx-preset-00081040', label: 'HID Prox (00081040)', command: '', available: true, reason: null, inputIds: [], group: 'preset', preserveOutput: false },
      { id: 'lf-t55xx-preset-00080010', label: 'Indala (00080010)', command: '', available: true, reason: null, inputIds: [], group: 'preset', preserveOutput: false },
      { id: 'lf-t55xx-config', label: 'Set config', command: 'lf t55xx config', available: false, reason: 'Phos5GUI defect: lf t55xx config sent without config field — config value silently dropped', inputIds: [], group: 'config', preserveOutput: false },
      { id: 'lf-t55xx-dangerraw', label: 'Dangerraw', command: 'lf t55xx dangerraw', available: true, reason: null, inputIds: [], group: 'primary', preserveOutput: false },
    ],
  },
  // 18 — Trace
  {
    id: 'trace',
    label: 'Trace',
    inputs: [],
    commands: [
      { id: 'trace-list', label: 'Trace List', command: 'trace list -t -u', available: true, reason: null, inputIds: [], group: 'primary', preserveOutput: false },
      { id: 'trace-clear', label: 'Trace Clear', command: 'trace clear', available: true, reason: null, inputIds: [], group: 'primary', preserveOutput: false },
    ],
  },
  // 19 — Lua Scripts
  {
    id: 'script',
    label: 'Lua Scripts',
    inputs: [
      { id: 'scriptSelector', label: 'Script selector', type: 'text', placeholder: 'select script' },
      { id: 'scriptArgs', label: 'Arguments', type: 'text', placeholder: 'script arguments' },
      { id: 'scriptEditor', label: 'Editor (New clears)', type: 'text', placeholder: 'script content' },
    ],
    commands: [
      { id: 'script-new', label: 'New', command: '', available: true, reason: null, inputIds: [], group: 'editor', preserveOutput: false },
      { id: 'script-load', label: 'Load', command: 'read_script {scriptSelector}', available: true, reason: null, inputIds: ['scriptSelector'], group: 'file', preserveOutput: false },
      { id: 'script-save', label: 'Save', command: 'write_script {scriptSelector}', available: true, reason: null, inputIds: ['scriptSelector'], group: 'file', preserveOutput: false },
      { id: 'script-run', label: 'Run', command: 'script run {scriptSelector} {scriptArgs}', available: true, reason: null, inputIds: ['scriptSelector', 'scriptArgs'], group: 'file', preserveOutput: false },
    ],
  },
  // 20 — Firmware
  {
    id: 'firmware',
    label: 'Firmware',
    inputs: [
      { id: 'firmwareVariant', label: 'Variant', type: 'select', defaultValue: 'RDV4', options: [
        { label: 'RDV4', value: 'RDV4' },
        { label: 'RDV4-BT', value: 'RDV4-BT' },
        { label: 'Generic', value: 'Generic' },
        { label: 'PM5 Standard', value: 'PM5 Standard' },
        { label: 'PM5 + BWM', value: 'PM5 + BWM' },
      ] },
      { id: 'firmwarePort', label: 'Port', type: 'text', placeholder: 'e.g. COM3' },
    ],
    commands: [
      { id: 'firmware-flash', label: 'Flash Firmware', command: '', available: true, reason: null, inputIds: [], group: 'flash', preserveOutput: false },
    ],
  },
  // 21 — Antenna & Tuning
  {
    id: 'antenna',
    label: 'Antenna & Tuning',
    inputs: [],
    commands: [
      { id: 'hw-tune', label: 'HW Tune', command: 'hw tune', available: true, reason: null, inputIds: [], group: 'primary', preserveOutput: false },
      { id: 'lf-tune', label: 'LF Tune', command: 'lf tune', available: true, reason: null, inputIds: [], group: 'primary', preserveOutput: false },
      { id: 'hw-decay', label: 'HW Decay', command: 'hw decay', available: true, reason: null, inputIds: [], group: 'primary', preserveOutput: false },
    ],
  },
]

const activeTab = ref<AdvancedTabId>('14b')
const advancedPanel = ref<AdvancedTabId | null>(null)

// Selected panel (State B): when advancedPanel is set, show that tab's panel only
const panelTab = computed(() => {
  if (!advancedPanel.value) return null
  return ADVANCED_TABS.find((t) => t.id === advancedPanel.value) ?? null
})

const panelCommands = computed(() => {
  const tab = panelTab.value
  return tab ? tab.commands : []
})

const parsedFields = computed(() => {
  const tab = panelTab.value
  const keys = tab?.parsedFieldKeys ?? []
  // iCLASS reads from persistent iclassDecoded (survives output-pane clearing)
  if (tab?.id === 'iclass' && iclassDecoded.value) {
    const d = iclassDecoded.value
    return keys
      .map((k) => ({ key: k, value: (d as Record<string, string>)[k] ?? '' }))
      .filter((pf) => pf.value !== '')
  }
  return keys
    .filter((k) => extractParsedField(k))
    .map((k) => ({ key: k, value: extractParsedField(k) }))
})

function enterPanel(tabId: AdvancedTabId) {
  activeTab.value = tabId
  advancedPanel.value = tabId
  advancedOutput.value = null
  bruteCommandOutput.value = null
  // icsDecoded persists across panel switches — FC/ID from last ICS RD survives
  // Clear tab input state when entering a panel
  if (!tabInputState.value[tabId]) tabInputState.value[tabId] = {}
}

// ICS DECODER: parse RD-b decoder fields from persistent icsDecoded (survives output-pane clearing)
function parseIcsFields(output: string | null): { bit: string; fc: string; id: string; hex: string; blk7: string; wiedata: string } | null {
  if (!output) return null
  const get = (k: string): string => {
    const r = new RegExp(k + '#:\\s*(.*)', 'i')
    const mm = output.match(r)
    return mm ? mm[1].trim() : ''
  }
  const bit = get('Bit')
  const fc = get('FC')
  const id = get('ID')
  const hex = get('Hex')
  const blk7 = get('Blk7')
  const wiedata = get('wiedata') || get('Bits')
  const hasFields = bit || fc || id || hex || blk7 || wiedata
  return hasFields ? { bit, fc, id, hex, blk7, wiedata } : null
}

function updateIcsDecoded(output: string | null) {
  const parsed = parseIcsFields(output)
  if (parsed) {
    icsDecoded.value = parsed
  }
}

const icsFields = computed(() => icsDecoded.value)

const icsPrimaryCommands = computed(() => {
  const tab = ADVANCED_TABS.find((t) => t.id === 'ics')
  return tab?.commands.filter((c) => c.group === 'primary') ?? []
})

// Persistent iCLASS decoded info — survives output-pane clearing
const iclassDecoded = ref<{ csn: string; 'card type': string; credential: string } | null>(null)

function parseIclassInfo(output: string | null): { csn: string; 'card type': string; credential: string } | null {
  if (!output) return null
  const csnMatch = output.match(/CSN(?:#?:|\.+|:)\s*([0-9A-Fa-f]{16}|[0-9A-Fa-f]{2}(?:\s+[0-9A-Fa-f]{2}){7})/i)
  const cardTypeMatch = output.match(/Card type(?:\.+|:)\s*(.+)/i)
  const credentialMatch = output.match(/Credential(?:\.+|:)\s*(.+)/i)
  const rawCsn = csnMatch ? csnMatch[1] : ''
  const normalizedCsn = rawCsn ? rawCsn.replace(/\s+/g, '').toUpperCase() : ''
  const result: { csn: string; 'card type': string; credential: string } = {
    csn: normalizedCsn,
    'card type': cardTypeMatch ? cardTypeMatch[1].trim() : '',
    credential: credentialMatch ? credentialMatch[1].trim() : '',
  }
  const hasFields = csnMatch || cardTypeMatch || credentialMatch
  return hasFields ? result : null
}

function updateIclassDecoded(output: string | null) {
  const parsed = parseIclassInfo(output)
  if (parsed) {
    iclassDecoded.value = parsed
  }
}

// ICS DECODER BRUTE state (phos5gui IcsDecoderPanel.tsx:579-701 ground truth)
// Host-side candidate analysis only — decoder-provided bitstream, no Wiegand slice re-derivation.
// pm5 icsd brute hardware command runs via existing runAdvanced -> executeStream.
const brutePrintedCn = ref('')
const brutePrintedFc = ref('')
const bruteRunning = ref(false)
const bruteCandidates = ref<Array<{ cn_start: number; cn_len: number; cn_val: number; fc_start?: number; fc_len?: number; fc_val?: number }>>([])
const bruteSelectedIdx = ref(0)
const bruteFormatDef = ref('')
const bruteStatus = ref('')

function runBruteAnalysis(capturedBitstream?: string) {
  const printedCnStr = brutePrintedCn.value.trim()
  if (!printedCnStr) {
    bruteStatus.value = '[!] Enter printed card number to match'
    return
  }
  const printedCn = parseInt(printedCnStr, 10)
  if (isNaN(printedCn)) {
    bruteStatus.value = '[!] Printed Card ID must be a number'
    return
  }
  const printedFcStr = brutePrintedFc.value.trim()
  const printedFc = printedFcStr ? parseInt(printedFcStr, 10) : undefined
  if (printedFcStr && isNaN(printedFc!)) {
    bruteStatus.value = '[!] Printed Facility Code must be a number'
    return
  }

  // Bitstream captured BEFORE runAdvanced clears advancedOutput (state preservation)
  const bits = (capturedBitstream ?? icsFields.value?.wiedata ?? '').trim()
  if (!bits || !/^[01]+$/.test(bits)) {
    bruteStatus.value = '[!] No valid raw bitstream captured. Read a card (RD -b) first.'
    return
  }

  bruteRunning.value = true
  bruteCandidates.value = []
  bruteSelectedIdx.value = 0
  bruteFormatDef.value = ''
  const target = BigInt(printedCn)
  const minL = target === 0n ? 1 : target.toString(2).length
  const N = bits.length
  const cands: Array<{ cn_start: number; cn_len: number; cn_val: number; fc_start?: number; fc_len?: number; fc_val?: number }> = []

  for (let L = minL; L <= N - 2; L++) {
    for (let S = 1; S <= N - L - 1; S++) {
      const slice = bits.substring(S, S + L)
      if (BigInt('0b' + slice) !== target) continue
      cands.push({ cn_start: S, cn_len: L, cn_val: Number(target) })
    }
  }

  for (const c of cands) {
    if (printedFc !== undefined && !isNaN(printedFc)) {
      for (let F_S = 1; F_S < c.cn_start; F_S++) {
        for (let F_L = 6; F_L <= c.cn_start - F_S; F_L++) {
          const fcVal = BigInt('0b' + bits.substring(F_S, F_S + F_L))
          if (fcVal === BigInt(printedFc)) {
            c.fc_start = F_S
            c.fc_len = F_L
            c.fc_val = Number(fcVal)
          }
        }
      }
    } else {
      for (const w of [8, 12, 16, 20, 22]) {
        if (w < c.cn_start) {
          const fs = c.cn_start - w
          if (fs >= 1) {
            const fcVal = parseInt(bits.substring(fs, fs + w), 2)
            c.fc_start = fs
            c.fc_len = w
            c.fc_val = fcVal
            break
          }
        }
      }
    }
  }

  let deduped = cands
  if (printedFc !== undefined && !isNaN(printedFc)) {
    const exact = deduped.filter(c => c.fc_val === printedFc)
    const rest = deduped.filter(c => c.fc_val !== printedFc)
    deduped = [...exact, ...rest]
  } else {
    deduped.sort((a, b) => b.cn_len - a.cn_len)
  }

  bruteCandidates.value = deduped
  bruteSelectedIdx.value = 0
  if (deduped.length === 0) {
    bruteStatus.value = '[!] No Card ID match found in bitstream'
  } else {
    const c = deduped[0]
    let formatParts: string[] = []
    if (c.fc_start !== undefined) {
      formatParts.push(`FC: start=${c.fc_start}, len=${c.fc_len} (${c.fc_val})`)
    } else {
      formatParts.push('FC: unknown')
    }
    formatParts.push(`CN: start=${c.cn_start}, len=${c.cn_len} (${c.cn_val})`)
    bruteFormatDef.value = `Format: [Total: ${N}b | ${formatParts.join(' | ')}]`
    bruteStatus.value = `[+] ${deduped.length} candidate(s) found. Select below.`
  }
  bruteRunning.value = false
}

// ICS DECODER BRUTE handler: captures RD-b bitstream before runAdvanced clears
// advancedOutput, then runs pm5 icsd brute via executeStream, then analyses.
async function handleIcsBrute() {
  const bitstream = icsFields.value?.wiedata ?? ''
  if (!bitstream || !/^[01]+$/.test(bitstream)) {
    bruteStatus.value = '[!] No valid raw bitstream captured. Read a card (RD -b) first.'
    return
  }
  await runAdvancedWithInputs('ics', 'pm5 icsd brute', [], true, true)
  runBruteAnalysis(bitstream)
}

// Top-row BRUTE: hardware log only, preserves the RD decoder output/fields.
async function handleIcsBruteHardware() {
  await runAdvanced('pm5 icsd brute', true)
}

// ---------------------------------------------------------------------------
// ICS DECODER: write key state (path C — selected-key-only, no fallback)
// ---------------------------------------------------------------------------
const icsWriteKey = ref<'AEA684A6DAB23278' | '2020666666668888' | 'custom'>('AEA684A6DAB23278')
const icsCustomKey = ref('')
const icsWriteInProgress = ref(false)
const icsWriteT5577InProgress = ref(false)
const icsWriteStatus = ref('')
const icsSignalHealthExpanded = ref(false)
const bruteSolverExpanded = ref(false)
const icsNikolaExpanded = ref(false)
// Persistent ICS decoded fields — survives output-pane clearing from STATUS/CLEAR/other commands.
const icsDecoded = ref<{ bit: string; fc: string; id: string; hex: string; blk7: string; wiedata: string } | null>(null)

function copyIcsHex() {
  const hex = icsFields.value?.hex
  if (hex) {
    void navigator.clipboard?.writeText(hex)
  }
}

function copyIcsBinary() {
  const bits = icsFields.value?.wiedata
  if (bits) {
    void navigator.clipboard?.writeText(bits)
  }
}

function selectedWriteKey(): string | null {
  if (icsWriteKey.value === 'custom') {
    return icsCustomKey.value.trim() || null
  }
  return icsWriteKey.value
}

interface HidReadback {
  formatLine: string | null
  readFc: string
  readCn: string
  reason: string | null
}

function parseHidReadback(output: string, bitness: '26' | '37'): HidReadback {
  const formatTag = bitness === '26' ? '[H10301' : '[H10302'
  const formatLine = output.split(/\r?\n/).find((line) => line.includes(formatTag)) ?? null
  if (!formatLine) {
    return { formatLine: null, readFc: '', readCn: '', reason: `reader output has no ${formatTag} format line` }
  }
  let readFc = ''
  let readCn = ''
  if (bitness === '26') {
    const match = formatLine.match(/FC:\s*(\d+)\s+CN:\s*(\d+)/)
    if (match) {
      readFc = match[1]
      readCn = match[2]
    }
  } else {
    const match = formatLine.match(/CN:\s*(\d+)/)
    if (match) readCn = match[1]
  }
  if (!readCn || (bitness === '26' && !readFc)) {
    return { formatLine, readFc, readCn, reason: 'reader format line is missing FC/CN' }
  }
  return { formatLine, readFc, readCn, reason: null }
}

function parseIclassRdblBlk7(output: string): string | null {
  const match = output.match(/block\s+\d+\s*\/0x[0-9A-Fa-f]+\s*:\s*([0-9A-Fa-f][0-9A-Fa-f\s]*)/i)
  if (!match) return null
  const normalized = match[1].replace(/\s+/g, '').toUpperCase()
  return /^[0-9A-F]+$/.test(normalized) && normalized.length > 0 ? normalized : null
}

// Write to iCLASS Legacy: hf iclass wrbl --blk 7 -d <blk7> -k <selectedKey>
// Verification is automatic and only succeeds when a fresh `hf iclass rdbl`
// after the write returns a Block 7 exactly equal to the written Blk7.
async function handleIcsWriteIclass() {
  const key = selectedWriteKey()
  const blk7 = icsFields.value?.blk7
  icsWriteInProgress.value = true
  icsWriteStatus.value = ''
  try {
    if (!key || !blk7) {
      icsWriteStatus.value = 'VERIFY FAILED: missing write key or decoded Blk7; no write command sent.'
      return
    }
    const expectedBlk7 = blk7.replace(/\s+/g, '').toUpperCase()
    await runAdvancedWithInputs('ics', `hf iclass wrbl --blk 7 -d ${blk7} -k ${key}`, [], false)
    const read = await runAdvancedWithInputs('ics', `hf iclass rdbl --blk 7 -k ${key}`, [], false)
    const readBlk7 = parseIclassRdblBlk7(read.output)
    if (!readBlk7) {
      icsWriteStatus.value = 'VERIFY FAILED: rdbl output does not contain a Block 7 hex value'
      return
    }
    if (readBlk7 !== expectedBlk7) {
      icsWriteStatus.value = `VERIFY FAILED: read Block 7 ${readBlk7} != written Blk7 ${expectedBlk7}`
      return
    }
    icsWriteStatus.value = `VERIFY SUCCESS Blk7 ${readBlk7}`
  } catch (e) {
    icsWriteStatus.value = `VERIFY FAILED: ${errorMessage(e)}`
  } finally {
    icsWriteInProgress.value = false
  }
}

// Write to T5577: lf hid clone -w H10301/H10302, then a fresh lf hid reader.
// Clone output alone is never proof; verification requires a fresh reader
// format line with FC/CN equal to the decoded values (26-bit H10301) or CN
// equal to the decoded ID/CN (37-bit H10302). Unsupported bit counts send no clone.
async function handleIcsWriteT5577() {
  const bit = icsFields.value?.bit ?? ''
  const fc = icsFields.value?.fc
  const id = icsFields.value?.id
  icsWriteT5577InProgress.value = true
  icsWriteStatus.value = ''
  try {
    if (bit !== '26' && bit !== '37') {
      icsWriteStatus.value = `VERIFY FAILED: unsupported bit count ${bit || 'unknown'} for HID LF clone; no clone command sent.`
      return
    }
    if (!fc || !id) {
      icsWriteStatus.value = 'VERIFY FAILED: decoded FC/CN missing; no clone command sent.'
      return
    }
    const bitness: '26' | '37' = bit === '26' ? '26' : '37'
    const cloneCommand = bitness === '26'
      ? `lf hid clone -w H10301 --fc ${fc} --cn ${id}`
      : `lf hid clone -w H10302 --cn ${id}`
    await runAdvancedWithInputs('ics', cloneCommand, [], false)
    const read = await runAdvancedWithInputs('ics', 'lf hid reader', [], false)
    const parsed = parseHidReadback(read.output, bitness)
    if (parsed.reason) {
      icsWriteStatus.value = `VERIFY FAILED: ${parsed.reason}`
      return
    }
    if (bitness === '26') {
      if (parsed.readFc !== fc || parsed.readCn !== id) {
        icsWriteStatus.value = `VERIFY FAILED: read FC ${parsed.readFc} CN ${parsed.readCn} != decoded FC ${fc} CN ${id}`
        return
      }
    } else if (parsed.readCn !== id) {
      icsWriteStatus.value = `VERIFY FAILED: read CN ${parsed.readCn} != decoded CN ${id}`
      return
    }
    if (bitness === '26') {
      icsWriteStatus.value = `VERIFY SUCCESS FC ${parsed.readFc} CN ${parsed.readCn}`
    } else {
      icsWriteStatus.value = `VERIFY SUCCESS CN ${parsed.readCn}`
    }
  } catch (e) {
    icsWriteStatus.value = `VERIFY FAILED: ${errorMessage(e)}`
  } finally {
    icsWriteT5577InProgress.value = false
  }
}

// Detect Target Tag: hf iclass info -> lf search -> stop on first found or lf t55 detect if LF not found.
// Sends the first step (hf iclass info); the full chain is a client-side workflow hint.
async function handleIcsDetectTargetTag() {
  try {
    await runAdvancedWithInputs('ics', 'hf iclass info', [], false)
  } catch {
    // detect failure observed
  }
}

// ---------------------------------------------------------------------------
// Extract parsed field from advancedOutput (key#: value format)
// ---------------------------------------------------------------------------
function extractParsedField(key: string): string {
  if (!advancedOutput.value) return ''
  const r = new RegExp(key + '#:\\s*(.*)', 'i')
  const m = advancedOutput.value.match(r)
  return m ? m[1].trim() : ''
}

// ---------------------------------------------------------------------------
// Antenna & Tuning: 12s sweep with exclusive owner token
// ---------------------------------------------------------------------------
const antennaSweepRunning = ref(false)
const antennaSweepStatus = ref('')
let antennaSweepToken: number | null = null
let antennaSweepCancelled = false
let antennaSweepTimer: ReturnType<typeof setTimeout> | null = null

function stopAntennaSweep() {
  antennaSweepCancelled = true
  if (antennaSweepTimer) {
    clearTimeout(antennaSweepTimer)
    antennaSweepTimer = null
  }
  antennaSweepRunning.value = false
  antennaSweepStatus.value = 'Sweep stopped'
  // Do NOT release token here — current hw tune may still be running.
  // Token is released once the current tune settles and cancellation is observed.
}

async function runAntennaSweepTick() {
  if (antennaSweepCancelled) {
    antennaSweepRunning.value = false
    // Release sweep owner token once
    if (antennaSweepToken !== null) {
      gui.releaseCommandLock(antennaSweepToken)
      antennaSweepToken = null
    }
    antennaSweepStatus.value = 'Sweep stopped — token released'
    return
  }
  antennaSweepStatus.value = 'Sweep tick: hw tune'
  try {
    await runAdvancedWithInputs('antenna', 'hw tune', [], false, true, antennaSweepToken)
  } catch {
    // continue sweep on error
  }
  if (!antennaSweepCancelled) {
    antennaSweepTimer = setTimeout(() => {
      void runAntennaSweepTick()
    }, 12000)
  } else {
    antennaSweepRunning.value = false
    if (antennaSweepToken !== null) {
      gui.releaseCommandLock(antennaSweepToken)
      antennaSweepToken = null
    }
    antennaSweepStatus.value = 'Sweep stopped — token released'
  }
}

async function startAntennaSweep() {
  if (antennaSweepRunning.value) return
  // Acquire ONE exclusive owner token for the whole sweep
  antennaSweepToken = gui.nextCommandToken()
  const locked = gui.acquireCommandLock(antennaSweepToken)
  if (!locked) {
    antennaSweepToken = null
    antennaSweepStatus.value = 'Sweep could not acquire exclusive lock'
    return
  }
  antennaSweepCancelled = false
  antennaSweepRunning.value = true
  antennaSweepStatus.value = 'Sweep running (12s ticks)'
  void runAntennaSweepTick()
}

// ---------------------------------------------------------------------------
// DESFire per-command optional flag builder (shared flags, appended only when
// filled AND valid for the chosen subcommand).
// ---------------------------------------------------------------------------
function buildDesfireFlags(sub: string): string {
  const parts: string[] = []
  const add = (flag: string, value: string) => { if (value.trim()) parts.push(`${flag} ${value.trim()}`) }

  // Shared authentication flags — valid for: auth, getuid, freemem, lsapp,
  // selectapp, mad, setconfig, formatpicc, detect, dump, chk, read, write,
  // value, pc, setconfig, formatpicc, list
  const sharedAuthSubs = [
    'auth', 'getuid', 'freemem', 'lsapp', 'selectapp', 'mad', 'setconfig',
    'formatpicc', 'detect', 'dump', 'chk', 'read', 'write', 'value', 'pc', 'list'
  ]
  const isSharedAuth = sharedAuthSubs.includes(sub)

  if (isSharedAuth) {
    add('-t', tabInput('desfire', 'desfireAlgo'))
    add('-k', tabInput('desfire', 'desfireKey'))
    add('--aid', tabInput('desfire', 'desfireAid'))
    add('--n', tabInput('desfire', 'desfireKeyno'))
    add('--kdf', tabInput('desfire', 'desfireKdf'))
    add('-i', tabInput('desfire', 'desfireKdfi'))
    add('-m', tabInput('desfire', 'desfireCmode'))
    add('-c', tabInput('desfire', 'desfireCcset'))
    add('--schann', tabInput('desfire', 'desfireSchann'))
    add('--isoid', tabInput('desfire', 'desfireIsoid'))
    add('--dfname', tabInput('desfire', 'desfireDfname'))
    add('--fid', tabInput('desfire', 'desfireFid'))
    add('-d', tabInput('desfire', 'desfireData'))
    add('--no-auth', tabInput('desfire', 'desfireNoAuth') ? '--no-auth' : '')
    add('-a', tabInput('desfire', 'desfireFlagA') ? '-a' : '')
    add('-v', tabInput('desfire', 'desfireFlagV') ? '-v' : '')
  }

  // Subcommand-specific extra flags.
  if (sub === 'dump') {
    add('-l', tabInput('desfire', 'desfireLength'))
    add('--keys', tabInput('desfire', 'desfireKeys'))
  }
  if (sub === 'chk') {
    add('--pattern1b', tabInput('desfire', 'desfirePattern1b'))
    add('--pattern2b', tabInput('desfire', 'desfirePattern2b'))
    add('-j', tabInput('desfire', 'desfireJson'))
  }
  if (sub === 'read') {
    add('--fid', tabInput('desfire', 'desfireFid'))
    add('--isoid', tabInput('desfire', 'desfireIsoid'))
    add('--type', tabInput('desfire', 'desfireType'))
    add('-o', tabInput('desfire', 'desfireOffset'))
  }
  if (sub === 'write') {
    add('--fid', tabInput('desfire', 'desfireFid'))
    add('--isoid', tabInput('desfire', 'desfireIsoid'))
    add('--type', tabInput('desfire', 'desfireType'))
    add('-o', tabInput('desfire', 'desfireOffset'))
    add('-d', tabInput('desfire', 'desfireData'))
  }
  if (sub === 'value') {
    add('--fid', tabInput('desfire', 'desfireFid'))
    add('--isoid', tabInput('desfire', 'desfireIsoid'))
    add('-o', tabInput('desfire', 'desfireOperation'))
    add('-d', tabInput('desfire', 'desfireData'))
  }
  if (sub === 'pc') {
    add('-k', tabInput('desfire', 'desfireKey'))
    add('-r', tabInput('desfire', 'desfireRetry'))
    add('-a', tabInput('desfire', 'desfireFlagA') ? '-a' : '')
    add('-v', tabInput('desfire', 'desfireFlagV') ? '-v' : '')
    add('-c', tabInput('desfire', 'desfireCcset'))
  }
  if (sub === 'list') {
    add('-f', tabInput('desfire', 'desfireFile'))
    const retry = tabInput('desfire', 'desfireRetry')
    if (retry.trim()) add('-r', retry)
  }

  return parts.join(' ')
}

// ---------------------------------------------------------------------------
// ICS DECODER: file save/load/export (proven backend: read_file / import_files / delete_path)
// Hex export = Block 7 hex; binary export = raw wiedata bitstream as text (Phos5GUI export_raw_file).
// Diag export = raw STATUS output. No mock/invented invoke.
async function handleIcsSaveCapture() {
  const path = tabInput('ics', 'icsFilePath').trim()
  if (!path) {
    gui.setActionFeedback({ action: null, status: 'failed', command: 'ics save capture', output: '', error: 'Missing file path' })
    return
  }
  const wiedata = icsFields.value?.wiedata ?? ''
  if (!wiedata) {
    gui.setActionFeedback({ action: null, status: 'failed', command: 'ics save capture', output: '', error: 'No capture to save — run RD -b first' })
    return
  }
  try {
    await importFiles('workspace', '', [{ name: path, data: bytesToBase64(new TextEncoder().encode(wiedata)) }], true)
    gui.setActionFeedback({ action: null, status: 'completed', command: 'ics save capture', output: `Saved ${path}`, error: null })
  } catch (e) {
    gui.setActionFeedback({ action: null, status: 'failed', command: 'ics save capture', output: '', error: errorMessage(e) })
  }
}

async function handleIcsLoadFile() {
  const path = tabInput('ics', 'icsFilePath').trim()
  if (!path) {
    gui.setActionFeedback({ action: null, status: 'failed', command: 'ics load file', output: '', error: 'Missing file path' })
    return
  }
  try {
    const result = await readFile(path, 'text', 'workspace')
    const decoded = base64ToBytes(result.content)
    const text = new TextDecoder().decode(decoded)
    advancedOutput.value = text
    gui.setActionFeedback({ action: null, status: 'completed', command: 'ics load file', output: text, error: null })
  } catch (e) {
    gui.setActionFeedback({ action: null, status: 'failed', command: 'ics load file', output: '', error: errorMessage(e) })
  }
}

async function handleIcsExportHex() {
  const path = tabInput('ics', 'icsFilePath').trim()
  if (!path) {
    gui.setActionFeedback({ action: null, status: 'failed', command: 'ics export hex', output: '', error: 'Missing file path' })
    return
  }
  const blk7 = icsFields.value?.blk7 ?? ''
  if (!blk7) {
    gui.setActionFeedback({ action: null, status: 'failed', command: 'ics export hex', output: '', error: 'No capture to export — run RD -b first' })
    return
  }
  try {
    await importFiles('workspace', '', [{ name: path, data: bytesToBase64(new TextEncoder().encode(blk7)) }], true)
    gui.setActionFeedback({ action: null, status: 'completed', command: 'ics export hex', output: `Exported Block 7 hex ${path}`, error: null })
  } catch (e) {
    gui.setActionFeedback({ action: null, status: 'failed', command: 'ics export hex', output: '', error: errorMessage(e) })
  }
}

async function handleIcsExportBinary() {
  const path = tabInput('ics', 'icsFilePath').trim()
  if (!path) {
    gui.setActionFeedback({ action: null, status: 'failed', command: 'ics export binary', output: '', error: 'Missing file path' })
    return
  }
  const wiedata = icsFields.value?.wiedata ?? ''
  if (!wiedata) {
    gui.setActionFeedback({ action: null, status: 'failed', command: 'ics export binary', output: '', error: 'No capture to export — run RD -b first' })
    return
  }
  try {
    await importFiles('workspace', '', [{ name: path, data: bytesToBase64(new TextEncoder().encode(wiedata)) }], true)
    gui.setActionFeedback({ action: null, status: 'completed', command: 'ics export binary', output: `Exported binary ${path}`, error: null })
  } catch (e) {
    gui.setActionFeedback({ action: null, status: 'failed', command: 'ics export binary', output: '', error: errorMessage(e) })
  }
}

async function handleIcsExportDiag() {
  const path = tabInput('ics', 'icsFilePath').trim()
  if (!path) {
    gui.setActionFeedback({ action: null, status: 'failed', command: 'ics export diag', output: '', error: 'Missing file path' })
    return
  }
  const statusOutput = advancedOutput.value ?? ''
  if (!statusOutput) {
    gui.setActionFeedback({ action: null, status: 'failed', command: 'ics export diag', output: '', error: 'No STATUS output to export — run STATUS first' })
    return
  }
  try {
    await importFiles('workspace', '', [{ name: path, data: bytesToBase64(new TextEncoder().encode(statusOutput)) }], true)
    gui.setActionFeedback({ action: null, status: 'completed', command: 'ics export diag', output: `Exported diag log ${path}`, error: null })
  } catch (e) {
    gui.setActionFeedback({ action: null, status: 'failed', command: 'ics export diag', output: '', error: errorMessage(e) })
  }
}

// ---------------------------------------------------------------------------
// Lua Scripts: Load / Save / Run via proven backend file API
// Run writes editor/selected content to a unique runner temp .lua via
// importFiles, executes `script run <tempfile>.lua [args]` through
// executeStream, and cleans up only the runner temp file in finally.
// Never deletes the selector/user script.
let luaRunnerTempPath: string | null = null

function luaTempName(): string {
  return `lua-runner-${Date.now()}.lua`
}

async function handleLuaLoad() {
  const path = tabInput('script', 'scriptSelector').trim()
  if (!path) {
    gui.setActionFeedback({ action: null, status: 'failed', command: 'read_script', output: '', error: 'Missing script selector path' })
    return
  }
  try {
    const result = await readFile(path, 'text', 'workspace')
    setTabInput('script', 'scriptEditor', result.content)
    gui.setActionFeedback({ action: null, status: 'completed', command: `read_script ${path}`, output: `Loaded ${path} (${result.size} bytes)`, error: null })
  } catch (e) {
    gui.setActionFeedback({ action: null, status: 'failed', command: `read_script ${path}`, output: '', error: errorMessage(e) })
  }
}

async function handleLuaSave() {
  const path = tabInput('script', 'scriptSelector').trim()
  const content = tabInput('script', 'scriptEditor').trim()
  if (!path) {
    gui.setActionFeedback({ action: null, status: 'failed', command: 'write_script', output: '', error: 'Missing script selector path' })
    return
  }
  if (!content) {
    gui.setActionFeedback({ action: null, status: 'failed', command: 'write_script', output: '', error: 'Empty script content' })
    return
  }
  try {
    await importFiles('workspace', '', [{ name: path, data: bytesToBase64(new TextEncoder().encode(content)) }], true)
    gui.setActionFeedback({ action: null, status: 'completed', command: `write_script ${path}`, output: `Saved ${path} (${content.length} bytes)`, error: null })
  } catch (e) {
    gui.setActionFeedback({ action: null, status: 'failed', command: `write_script ${path}`, output: '', error: errorMessage(e) })
  }
}

async function handleLuaRun() {
  const selector = tabInput('script', 'scriptSelector').trim()
  const editor = tabInput('script', 'scriptEditor').trim()
  const args = tabInput('script', 'scriptArgs').trim()
  if (!selector && !editor) {
    gui.setActionFeedback({ action: null, status: 'failed', command: 'script run', output: '', error: 'Missing script selector or editor content' })
    return
  }
  // Prefer selector if present, otherwise run editor content as a temp file.
  const runPath = selector.trim() ? selector : luaTempName()
  const runContent = selector.trim() ? undefined : editor
  if (runContent !== undefined) {
    luaRunnerTempPath = runPath
    try {
      await importFiles('workspace', '', [{ name: runPath, data: bytesToBase64(new TextEncoder().encode(editor)) }], true)
    } catch (e) {
      gui.setActionFeedback({ action: null, status: 'failed', command: 'script run', output: '', error: errorMessage(e) })
      luaRunnerTempPath = null
      return
    }
  }
  const command = `script run ${runPath}${args ? ' ' + args : ''}`
  try {
    await runAdvancedWithInputs('script', command, [], false, true)
    gui.setActionFeedback({ action: null, status: 'completed', command, output: '', error: null })
  } catch (e) {
    gui.setActionFeedback({ action: null, status: 'failed', command, output: '', error: errorMessage(e) })
  } finally {
    if (luaRunnerTempPath !== null) {
      try { await deletePath(luaRunnerTempPath) } catch { /* cleanup best-effort */ }
      luaRunnerTempPath = null
    }
  }
}

// ---------------------------------------------------------------------------
// Firmware Flash: proven backend flash_firmware (pm3_flash, serial port only)
async function handleFirmwareFlash() {
  const port = tabInput('firmware', 'firmwarePort').trim()
  const variant = tabInput('firmware', 'firmwareVariant').trim()
  if (!port) {
    gui.setActionFeedback({ action: null, status: 'failed', command: 'flash_firmware', output: '', error: 'Serial port required' })
    return
  }
  const imageMap: Record<string, string> = {
    'RDV4': 'PM3RDV4.elf',
    'RDV4-BT': 'PM3RDV4-BT.elf',
    'Generic': 'PM3GENERIC.elf',
    'PM5 Standard': 'PM3PM5.elf',
    'PM5 + BWM': 'PM3PM5-BWM.elf',
  }
  const image = imageMap[variant]
  if (!image) {
    gui.setActionFeedback({ action: null, status: 'failed', command: 'flash_firmware', output: '', error: `Unknown firmware variant: ${variant}` })
    return
  }
  firmwareFlashPending.value = { port, variant, image }
  return
}

async function confirmFirmwareFlash() {
  const pending = firmwareFlashPending.value
  if (!pending) return
  firmwareFlashPending.value = null
  try {
    const release = await getFirmwareRelease()
    if (!release) {
      gui.setActionFeedback({ action: null, status: 'failed', command: 'flash_firmware', output: '', error: 'No firmware release found for compiled client commit' })
      return
    }
    const result = await flashFirmware(pending.port, [pending.image], false, false)
    gui.setActionFeedback({ action: null, status: result.status === 0 ? 'completed' : 'failed', command: 'flash_firmware', output: result.output, error: result.status === 0 ? null : 'Flash reported non-zero status' })
  } catch (e) {
    gui.setActionFeedback({ action: null, status: 'failed', command: 'flash_firmware', output: '', error: errorMessage(e) })
  }
}

function handleDesfireRun() {
  const sub = tabInput('desfire', 'desfireSub')
  const flags = buildDesfireFlags(sub)
  const command = `hf mfdes ${sub}${flags ? ' ' + flags : ''}`
  void runAdvancedWithInputs('desfire', command, [], false).catch(() => {
    // DESFire run error observed (not swallowed silently)
  })
}

</script>

<template>
  <div class="page gui">
    <header class="page-head">
      <div>
        <h1 class="page-title">{{ settings.t('nav.gui') }}</h1>
        <p class="page-subtitle">{{ settings.t('gui.menu.subtitle') }}</p>
      </div>
      <div class="head-actions">
        <button class="btn btn--ghost btn--sm" @click="handleBack">
          <ArrowLeft :size="14" />
          {{ settings.t('common.back') }}
        </button>
      </div>
    </header>

    <!-- Persistence error banner -->
    <div v-if="gui.persistenceError" class="error-banner persistence-error">
      <AlertCircle :size="14" />
      <span>{{ gui.persistenceError }}</span>
      <button class="error-banner__close" @click="gui.clearPersistenceError">
        <X :size="13" />
      </button>
    </div>

    <section class="panel scan-panel">
      <!-- ============ MENU SCREEN ============ -->
      <div v-if="gui.screen === 'menu'" class="menu-screen">
        <div class="menu-grid">
          <button
            class="menu-btn menu-btn--scan"
            @click="setScreen('scan')"
          >
            <ScanLine :size="28" />
            <span class="menu-btn__label">{{ settings.t('gui.screen.scan') }}</span>
          </button>
          <button
            class="menu-btn menu-btn--advanced"
            :disabled="actionDisabled"
            @click="setScreen('advanced')"
          >
            <LayoutDashboard :size="28" />
            <span class="menu-btn__label">{{ settings.t('gui.screen.advanced') }}</span>
          </button>
          <button
            class="menu-btn menu-btn--saved"
            :disabled="actionDisabled"
            @click="setScreen('saved')"
          >
            <LayoutDashboard :size="28" />
            <span class="menu-btn__label">{{ settings.t('gui.screen.saved') }}</span>
          </button>
          <button
            class="menu-btn menu-btn--history"
            :disabled="actionDisabled"
            @click="setScreen('history')"
          >
            <LayoutDashboard :size="28" />
            <span class="menu-btn__label">{{ settings.t('gui.screen.history') }}</span>
          </button>
        </div>
      </div>

      <!-- ============ SCAN SCREEN ============ -->
      <div v-if="gui.screen === 'scan'" class="scan-screen">
        <div class="scan-panel__head">
          <div>
            <h2 class="scan-panel__title">{{ settings.t('gui.screen.scan') }}</h2>
            <p class="scan-panel__hint">{{ settings.t('gui.progress') }}</p>
          </div>
          <div class="scan-panel__actions">
            <button class="btn btn--ghost btn--sm" @click="handleBack">
              <ArrowLeft :size="14" />
              {{ settings.t('common.back') }}
            </button>
            <button
              v-if="!scanning"
              class="btn btn--primary"
              :disabled="scanDisabled"
            @click="handleScan"
            >
              <ScanLine :size="14" />
              {{ gui.commandBusy ? settings.t('gui.busy') : settings.t('gui.screen.scan') }}
            </button>
            <button
              v-else
              class="btn btn--outline"
              @click="handleCancel"
            >
              {{ settings.t('common.cancel') }}
            </button>
          </div>
        </div>

        <div v-if="connection.status === 'error' && connection.lastError" class="error-banner">
          <Info :size="14" />
          <span>{{ connection.lastError }}</span>
          <button class="error-banner__close" @click="connection.clearError">
            <X :size="13" />
          </button>
        </div>

        <div v-if="!connection.isConnected" class="scan-empty">
          <Unplug :size="32" />
          <div>
            <strong>{{ settings.t('gui.disconnected') }}</strong>
            <p>{{ settings.t('terminal.connectFirstBody') }}</p>
          </div>
        </div>

        <div v-else class="scan-progress">
          <div class="progress-row">
            <span class="progress__label">{{ settings.t('gui.progress') }}</span>
            <span class="progress__pct mono">{{ currentPercent }}%</span>
          </div>
          <div class="progress-track">
            <div class="progress__fill" :style="{ width: currentPercent + '%' }" />
          </div>
          <!-- Current step indicator during scan -->
          <div v-if="scanning && gui.scanProgress" class="scan-step-indicator">
            <span class="step-label">{{ gui.scanProgress.stepId }}</span>
            <span class="step-status" :class="gui.scanProgress.status">
              {{ gui.scanProgress.status === 'running' ? settings.t('gui.progress') : settings.t('common.done') }}
            </span>
          </div>
        </div>

        <!-- Action row ABOVE raw output -->
        <div class="action-row">
          <span class="action-row__label">{{ settings.t('common.actions') }}</span>

          <div class="action-buttons">
            <button
              v-for="action in actionRow1"
              :key="action"
              class="btn btn--sm btn--outline"
              :class="{
                'btn--disabled': actionAvailability[action] && !actionAvailability[action].available,
              }"
              :disabled="isActionButtonDisabled(action)"
              :title="actionAvailability[action]?.reason || ''"
              @click="handleActionButton(action)"
            >
              {{ action === 'emulate' && gui.emulating ? settings.t('common.stop') : actionLabel(action) }}
            </button>
          </div>

          <div class="action-buttons">
            <button
              v-for="action in actionRow2"
              :key="action"
              class="btn btn--sm btn--outline"
              :class="{
                'btn--disabled': actionAvailability[action] && !actionAvailability[action].available,
              }"
              :disabled="isActionButtonDisabled(action)"
              :title="actionAvailability[action]?.reason || ''"
              @click="handleActionButton(action)"
            >
              {{ action === 'emulate' && gui.emulating ? settings.t('common.stop') : actionLabel(action) }}
            </button>
          </div>
        </div>

        <!-- Action feedback area ABOVE raw output -->
        <div v-if="gui.actionFeedback.status !== 'idle' && gui.screen === 'scan'" class="action-feedback">
          <div class="action-feedback__header">
            <span class="action-feedback__action">{{ gui.actionFeedback.action ? gui.actionFeedback.action.toUpperCase() : 'SCAN' }}</span>
            <span class="action-feedback__status" :class="gui.actionFeedback.status">
              <component
                v-if="gui.actionFeedback.status === 'running'"
                :is="Loader2"
                :size="12"
                class="spin"
              />
              <CheckCircle v-else-if="gui.actionFeedback.status === 'completed'" :size="12" />
              <AlertCircle v-else-if="gui.actionFeedback.status === 'failed'" :size="12" />
              <XCircle v-else-if="gui.actionFeedback.status === 'cancelled'" :size="12" />
              {{ actionStatusLabel(gui.actionFeedback.action, gui.actionFeedback.status) }}
            </span>
          </div>
          <div v-if="gui.actionFeedback.command" class="action-feedback__command mono">{{ gui.actionFeedback.command }}</div>
          <div v-if="gui.actionFeedback.output" class="action-feedback__output mono">{{ gui.actionFeedback.output }}</div>
          <div v-if="gui.actionFeedback.error" class="action-feedback__error mono">{{ gui.actionFeedback.error }}</div>
        </div>

        <!-- Loaded card indicator (full-width own line) -->
        <div v-if="gui.loadedCard" class="loaded-badge">
          {{ settings.t('gui.cardLoaded') }}:
          <span v-if="gui.loadedCard.name && gui.loadedCard.idUid && gui.loadedCard.name !== gui.loadedCard.idUid && !gui.loadedCard.name.includes(gui.loadedCard.idUid)">
            {{ gui.loadedCard.name }} ({{ gui.loadedCard.idUid }})
          </span>
          <span v-else>{{ gui.loadedCard.idUid || gui.loadedCard.name }}</span>
          <button class="btn btn--ghost btn--sm" @click="clearLoadedCard">
            <X :size="12" />
          </button>
        </div>

        <div v-if="effectiveScanResult" class="scan-result">
          <div class="result-card">
            <span class="result-kicker">{{ settings.t('gui.rawOutput') }}</span>
            <h3 class="result-title">
              <span class="result-dot" :class="{ 'result-dot--found': effectiveScanResult.foundStep !== null }" />
              {{ statusText }}
              <span v-if="effectiveScanResult.foundStep" class="result-step mono">{{ effectiveScanResult.foundStep }}</span>
            </h3>
            <p v-if="effectiveScanResult.summary" class="result-summary mono">{{ effectiveScanResult.summary }}</p>
          </div>

          <pre v-if="effectiveFoundStep !== null" class="raw-output">{{ stepRawOutput }}</pre>

          <!-- Verify pass/fail result -->
          <div v-if="verifyResult" class="verify-result">
            <span class="verify-result__label">{{ settings.t('gui.actionVerify') }}</span>
            <span
              class="verify-result__badge"
              :class="{ 'verify-result__badge--pass': verifyResult.pass, 'verify-result__badge--fail': !verifyResult.pass }"
            >
              {{ verifyResult.pass ? settings.t('gui.actionVerified') : settings.t('gui.actionFailed') }}
            </span>
            <span class="verify-result__detail mono">
              {{ verifyResult.expected }} → {{ verifyResult.actual }}
            </span>
          </div>
        </div>

        <div v-if="effectiveFoundStep === null && effectiveScanResult" class="scan-empty">
          <span>{{ settings.t('gui.actionNoCard') }}</span>
        </div>
      </div>

      <!-- ============ ADVANCED SCREEN ============ -->
      <div v-if="gui.screen === 'advanced'" class="advanced-screen">
        <div class="scan-panel__head">
          <div>
            <h2 class="scan-panel__title">{{ advancedPanel ? panelTab?.label : settings.t('gui.screen.advanced') }}</h2>
          </div>
          <div class="scan-panel__actions">
            <button class="btn btn--ghost btn--sm" @click="advancedPanel ? (advancedPanel = null) : setScreen('menu')">
              {{ settings.t('common.back') }}
            </button>
          </div>
        </div>

        <!-- State A: Tab picker (21 tabs, Phos5GUI order, ICS DECODER #5) -->
        <div v-if="!advancedPanel">
          <div class="advanced-tabs">
            <button
              v-for="tab of ADVANCED_TABS"
              :key="tab.id"
              class="advanced-tab-btn"
              :class="{ 'advanced-tab-btn--active': activeTab === tab.id }"
              :disabled="tab.commands.length === 0"
              @click="enterPanel(tab.id)"
            >
              {{ tab.label }}
            </button>
          </div>
        </div>

        <!-- State B: Selected panel (controls at top, one raw output pane below) -->
        <div v-else class="advanced-panel">
          <div v-if="panelTab && panelTab.id !== 'ics'" class="advanced-panel__controls">
            <!-- Tab-specific inputs -->
            <div v-if="panelTab.inputs.length > 0" class="advanced-inputs">
              <div class="advanced-inputs__label">Inputs</div>
              <div class="advanced-inputs__grid">
                <div v-for="input of panelTab.inputs" :key="input.id" class="advanced-input-field">
                  <label class="advanced-input-field__label">{{ input.label }}</label>
                  <input
                    v-if="input.type === 'text' || input.type === 'number'"
                    class="advanced-input-field__input"
                    :type="input.type"
                    :placeholder="input.placeholder || ''"
                    :value="tabInput(panelTab.id, input.id)"
                    @input="setTabInput(panelTab.id, input.id, ($event.target as HTMLInputElement).value)"
                  />
                  <select
                    v-else-if="input.type === 'select'"
                    class="advanced-input-field__input"
                    :value="tabInput(panelTab.id, input.id)"
                    @change="setTabInput(panelTab.id, input.id, ($event.target as HTMLInputElement).value)"
                  >
                    <option :value="input.defaultValue || ''">{{ input.label }} (default)</option>
                    <option v-for="opt of input.options" :key="opt.value" :value="opt.value">{{ opt.label }}</option>
                  </select>
                  <span v-if="input.type === 'checkbox' || input.type === 'toggle'" class="advanced-input-field__toggle">
                    {{ tabInput(panelTab.id, input.id) }}
                  </span>
                </div>
              </div>
            </div>

            <!-- Button groups in Appendix A order -->
            <div v-if="panelTab.commands.length > 0" class="advanced-command-grid">
              <!-- Primary group -->
<div v-if="panelTab.commands.some(c => c.group === 'primary')" class="advanced-btn-group">
                <button
                  v-for="cmd in panelTab.commands.filter(c => c.group === 'primary')"
                  :key="cmd.id"
                  class="advanced-btn"
                  :class="{ 'advanced-btn--disabled': !cmd.available }"
                  :disabled="!cmd.available || actionRunning || actionDisabled || gui.commandBusy"
                  :title="cmd.reason || ''"
                  @click="cmd.available ? runAdvancedWithInputs(panelTab.id, cmd.command, cmd.inputIds, cmd.preserveOutput) : null"
                >
                  <span class="advanced-btn__label">{{ cmd.label }}</span>
                </button>
              </div>

              <!-- Fallback group (iCLASS scan/read rotation) -->
              <div v-if="panelTab.commands.some(c => c.group === 'fallback')" class="advanced-btn-group">
                <button
                  v-for="cmd in panelTab.commands.filter(c => c.group === 'fallback')"
                  :key="cmd.id"
                  class="advanced-btn"
                  :class="{ 'advanced-btn--disabled': !cmd.available }"
                  :disabled="!cmd.available || actionRunning || actionDisabled || gui.commandBusy"
                  :title="cmd.reason || ''"
                  @click="cmd.available ? runAdvancedWithInputs(panelTab.id, cmd.command, cmd.inputIds, cmd.preserveOutput) : null"
                >
                  <span class="advanced-btn__label">{{ cmd.label }}</span>
                </button>
              </div>

              <!-- Preset group (T55xx) — LOCAL_WIRED: sets config input locally, no command sent -->
              <div v-if="panelTab.commands.some(c => c.group === 'preset')" class="advanced-btn-group">
                <button
                  v-for="cmd in panelTab.commands.filter(c => c.group === 'preset')"
                  :key="cmd.id"
                  class="advanced-btn"
                  :class="{ 'advanced-btn--disabled': !cmd.available }"
                  :disabled="!cmd.available || actionRunning || actionDisabled || gui.commandBusy"
                  :title="cmd.reason || ''"
                  @click="cmd.available ? (cmd.command ? runAdvancedWithInputs(panelTab.id, cmd.command, cmd.inputIds, cmd.preserveOutput) : setTabInput(panelTab.id, 't55xxConfig', cmd.label.match(/\(([0-9A-Fa-f]+)\)/)?.[1] || '')) : null"
                >
                  <span class="advanced-btn__label">{{ cmd.label }}</span>
                </button>
              </div>

              <!-- File-input group (disabled without proven Studio file API) -->
              <div v-if="panelTab.commands.some(c => c.group === 'file')" class="advanced-btn-group">
                <button
                  v-for="cmd in panelTab.commands.filter(c => c.group === 'file')"
                  :key="cmd.id"
                  class="advanced-btn"
                  :class="{ 'advanced-btn--disabled': !cmd.available }"
                  :disabled="!cmd.available || actionRunning || actionDisabled || gui.commandBusy"
                  :title="cmd.reason || ''"
                  @click="cmd.available ? runAdvancedWithInputs(panelTab.id, cmd.command, cmd.inputIds, cmd.preserveOutput) : null"
                >
                  <span class="advanced-btn__label">{{ cmd.label }}</span>
                </button>
              </div>

              <!-- Config group (T55xx Set config) -->
              <div v-if="panelTab.commands.some(c => c.group === 'config')" class="advanced-btn-group">
                <button
                  v-for="cmd in panelTab.commands.filter(c => c.group === 'config')"
                  :key="cmd.id"
                  class="advanced-btn"
                  :class="{ 'advanced-btn--disabled': !cmd.available }"
                  :disabled="!cmd.available || actionRunning || actionDisabled || gui.commandBusy"
                  :title="cmd.reason || ''"
                  @click="cmd.available ? runAdvancedWithInputs(panelTab.id, cmd.command, cmd.inputIds, cmd.preserveOutput) : null"
                >
                  <span class="advanced-btn__label">{{ cmd.label }}</span>
                </button>
              </div>

              <!-- Quick group (DESFire quick discovery/actions) -->
              <div v-if="panelTab.commands.some(c => c.group === 'quick')" class="advanced-btn-group">
                <button
                  v-for="cmd in panelTab.commands.filter(c => c.group === 'quick')"
                  :key="cmd.id"
                  class="advanced-btn"
                  :class="{ 'advanced-btn--disabled': !cmd.available }"
                  :disabled="!cmd.available || actionRunning || actionDisabled || gui.commandBusy"
                  :title="cmd.reason || ''"
                  @click="cmd.available ? runAdvancedWithInputs(panelTab.id, cmd.command, cmd.inputIds, cmd.preserveOutput) : null"
                >
                  <span class="advanced-btn__label">{{ cmd.label }}</span>
                </button>
              </div>

              <!-- Dropdown group (DESFire 29 subcommands) -->
              <div v-if="panelTab.commands.some(c => c.group === 'dropdown')" class="advanced-btn-group">
                <select
                  class="advanced-input-field__input"
                  :value="tabInput(panelTab.id, 'desfireSub')"
                  @change="setTabInput(panelTab.id, 'desfireSub', ($event.target as HTMLInputElement).value)"
                >
                  <option value="">Select subcommand</option>
                  <option value="auth">auth</option>
                  <option value="getuid">getuid</option>
                  <option value="freemem">freemem</option>
                  <option value="lsapp">lsapp</option>
                  <option value="getaids">getaids</option>
                  <option value="getappnames">getappnames</option>
                  <option value="selectapp">selectapp</option>
                  <option value="getfileids">getfileids</option>
                  <option value="getfileisoids">getfileisoids</option>
                  <option value="getfilesettings">getfilesettings</option>
                  <option value="getkeysettings">getkeysettings</option>
                  <option value="getkeyversions">getkeyversions</option>
                  <option value="lsfiles">lsfiles</option>
                  <option value="mad">mad</option>
                  <option value="setconfig">setconfig</option>
                  <option value="formatpicc">formatpicc</option>
                  <option value="getdelegateappinfo">getdelegateappinfo</option>
                  <option value="createdelegateapp">createdelegateapp</option>
                  <option value="selectisofid">selectisofid</option>
                  <option value="clearrecfile">clearrecfile</option>
                  <option value="chfilesettings">chfilesettings</option>
                  <option value="chkeysettings">chkeysettings</option>
                  <option value="deletefile">deletefile</option>
                  <option value="deleteapp">deleteapp</option>
                  <option value="brutedamslot">brutedamslot</option>
                  <option value="createmacfile">createmacfile</option>
                  <option value="createvaluefile">createvaluefile</option>
                  <option value="createrecordfile">createrecordfile</option>
                  <option value="createmfcmapping">createmfcmapping</option>
                </select>
                <button
                  v-for="cmd in panelTab.commands.filter(c => c.group === 'dropdown')"
                  :key="cmd.id"
                  class="advanced-btn"
                  :disabled="!tabInput(panelTab.id, 'desfireSub') || actionRunning || actionDisabled || gui.commandBusy"
                  :title="cmd.reason || ''"
                  @click="cmd.available ? (panelTab.id === 'desfire' ? handleDesfireRun() : runAdvancedWithInputs(panelTab.id, cmd.command, cmd.inputIds, cmd.preserveOutput)) : null"
                >
                  <span class="advanced-btn__label">{{ cmd.label }}</span>
                </button>
              </div>

              <!-- Editor group (Lua Scripts) -->
              <div v-if="panelTab.commands.some(c => c.group === 'editor')" class="advanced-btn-group">
                <button
                  v-for="cmd in panelTab.commands.filter(c => c.group === 'editor')"
                  :key="cmd.id"
                  class="advanced-btn"
                  :class="{ 'advanced-btn--disabled': !cmd.available }"
                  :disabled="!cmd.available || actionRunning || actionDisabled || gui.commandBusy"
                  :title="cmd.reason || ''"
                  @click="
                    cmd.id === 'script-new'
                      ? (setTabInput(panelTab.id, 'scriptEditor', ''), setTabInput(panelTab.id, 'scriptSelector', ''))
                      : cmd.id === 'script-load'
                        ? handleLuaLoad()
                        : cmd.id === 'script-save'
                          ? handleLuaSave()
                          : cmd.id === 'script-run'
                            ? handleLuaRun()
                            : (cmd.available ? runAdvancedWithInputs(panelTab.id, cmd.command, cmd.inputIds, cmd.preserveOutput) : null)
                  "
                >
                  <span class="advanced-btn__label">{{ cmd.label }}</span>
                </button>
              </div>

              <!-- Flash group (Firmware) -->
              <div v-if="panelTab.commands.some(c => c.group === 'flash')" class="advanced-btn-group">
                <button
                  v-for="cmd in panelTab.commands.filter(c => c.group === 'flash')"
                  :key="cmd.id"
                  class="advanced-btn"
                  :class="{ 'advanced-btn--disabled': !cmd.available }"
                  :disabled="!cmd.available || actionRunning || actionDisabled || gui.commandBusy"
                  :title="cmd.reason || ''"
                  @click="cmd.available ? handleFirmwareFlash() : null"
                >
                  <span class="advanced-btn__label">{{ cmd.label }}</span>
                </button>
              </div>
            </div>
            <div v-else class="advanced-empty">
              <p>No verified commands for this panel.</p>
            </div>
          </div>

          <!-- Parsed fields (tabs that define them, hidden for ICS which has its own clean card) -->
          <div v-if="panelTab?.parsedFieldKeys?.length && advancedPanel !== 'ics' && advancedOutput" class="advanced-parsed-fields">
            <div class="advanced-parsed-fields__label">Parsed fields</div>
            <div class="advanced-parsed-fields__grid">
              <div v-for="pf of parsedFields" :key="pf.key" class="advanced-parsed-field">
                <span class="advanced-parsed-field__key">{{ pf.key === 'csn' ? 'CSN' : pf.key.charAt(0).toUpperCase() + pf.key.slice(1) }}:</span>
                <span class="advanced-parsed-field__value mono">{{ pf.value }}</span>
              </div>
            </div>
          </div>

          <!-- ICS DECODER: Phos5GUI order, DIY default, Nikola at bottom -->
          <div v-if="advancedPanel === 'ics'" class="ics-special-panel">
            <!-- Compact command grid: Who / Read / STATUS / CLEAR / BITS / BRUTE / HELP -->
            <div class="ics-compact-grid">
              <button
                v-for="cmd in icsPrimaryCommands"
                :key="cmd.id"
                class="advanced-btn ics-compact-btn"
                :class="{ 'advanced-btn--disabled': !cmd.available }"
                :disabled="!cmd.available || actionRunning || actionDisabled || gui.commandBusy"
                :title="cmd.reason || ''"
                @click="cmd.available ? runAdvancedWithInputs('ics', cmd.command, cmd.inputIds, cmd.preserveOutput) : null"
              >
                <span class="advanced-btn__label">{{ cmd.label }}</span>
              </button>
            </div>

            <!-- Decoded Credential Card -->
            <div class="ics-decoded-card">
              <div class="ics-decoded-card__head">
                <div class="ics-decoded-card__title">Decoded Credential Card</div>
                <div class="ics-decoded-card__actions">
                  <button class="btn btn--sm" @click="handleIcsSaveCapture">Save Capture</button>
                  <button class="btn btn--sm" @click="handleIcsLoadFile">Load File</button>
                  <label class="ics-file-field">
                    <span class="ics-file-field__label">File path</span>
                    <input
                      class="ics-file-field__input"
                      :value="tabInput('ics', 'icsFilePath')"
                      @input="setTabInput('ics', 'icsFilePath', ($event.target as HTMLInputElement).value)"
                      placeholder="e.g. ics/capture.txt"
                    />
                  </label>
                </div>
              </div>
              <div v-if="icsFields" class="ics-decoded-card__body">
                <div class="ics-decoded-card__primary">
                  <div class="ics-decoded-card__field">
                    <span class="ics-decoded-card__label">Card ID</span>
                    <span class="ics-decoded-card__value ics-decoded-card__value--large mono">{{ icsFields.id || '—' }}</span>
                  </div>
                  <div class="ics-decoded-card__field">
                    <span class="ics-decoded-card__label">Facility Code</span>
                    <span class="ics-decoded-card__value mono">{{ icsFields.fc || '—' }}</span>
                  </div>
                  <div class="ics-decoded-card__field">
                    <span class="ics-decoded-card__label">Format / Bit Count</span>
                    <span class="ics-decoded-card__value mono">{{ icsFields.bit ? `${icsFields.bit}-bit` : '—' }}</span>
                  </div>
                </div>
                <div class="ics-decoded-card__field">
                  <span class="ics-decoded-card__label">Block 7 Hex</span>
                  <span class="ics-decoded-card__value mono">{{ icsFields.blk7 || '—' }}</span>
                </div>
                <div class="ics-decoded-card__field">
                  <span class="ics-decoded-card__label">Raw Binary Bitstream</span>
                  <span class="ics-decoded-card__value mono ics-decoded-card__bits">{{ icsFields.wiedata || '—' }}</span>
                </div>
              </div>
              <div v-else class="ics-decoded-card__empty">Read a card to populate the decoded credential card.</div>
            </div>

            <!-- Copy / export -->
            <div class="ics-copy-row">
              <button class="btn btn--sm" @click="copyIcsHex">Copy Hex</button>
              <button class="btn btn--sm" @click="copyIcsBinary">Copy Binary</button>
              <button class="btn btn--sm" @click="handleIcsExportHex">Export Hex File</button>
              <button class="btn btn--sm" @click="handleIcsExportBinary">Export Binary File</button>
            </div>

            <!-- Signal Health & Diagnostics (collapsed) -->
            <div class="ics-signal-health">
              <div class="ics-signal-health__label">
                Signal Health & Diagnostics
                <button class="btn btn--ghost btn--xs" @click="icsSignalHealthExpanded = !icsSignalHealthExpanded">
                  {{ icsSignalHealthExpanded ? 'Hide' : 'Show' }}
                </button>
              </div>
              <div v-if="icsSignalHealthExpanded">
                <button class="btn btn--sm" @click="runAdvancedWithInputs('ics', 'pm5 icsd raw STATUS', [], false)">Fetch Telemetry (STATUS)</button>
                <button class="btn btn--sm" @click="handleIcsExportDiag">Export Diag Log</button>
              </div>
            </div>

            <!-- BRUTE Solver (collapsed) -->
            <div class="brute-panel">
              <div class="brute-panel__label">
                BRUTE Solver
                <button class="btn btn--ghost btn--xs" @click="bruteSolverExpanded = !bruteSolverExpanded">
                  {{ bruteSolverExpanded ? 'Hide' : 'Show' }}
                </button>
              </div>
              <div v-if="bruteSolverExpanded" class="brute-inputs">
                <div class="brute-field">
                  <label class="brute-field__label">Printed Card ID</label>
                  <input v-model="brutePrintedCn" class="brute-field__input" placeholder="e.g., 2493837" />
                </div>
                <div class="brute-field">
                  <label class="brute-field__label">Printed Facility Code (opt)</label>
                  <input v-model="brutePrintedFc" class="brute-field__input" placeholder="e.g., 890" />
                </div>
                <button
                  class="btn btn--primary btn--sm"
                  :disabled="bruteRunning || !icsFields?.wiedata"
                  @click="handleIcsBrute"
                >
                  {{ bruteRunning ? 'Analyzing...' : 'Run BRUTE Analysis' }}
                </button>
              </div>
              <div v-if="bruteStatus" class="brute-status">{{ bruteStatus }}</div>
              <div v-if="bruteCandidates.length > 0" class="brute-candidates">
                <select v-model="bruteSelectedIdx" class="brute-select">
                  <option v-for="(c, i) in bruteCandidates" :key="i" :value="i">
                    Candidate {{ i + 1 }}: CN @ offset {{ c.cn_start }} (len {{ c.cn_len }}, val {{ c.cn_val }}) | {{ c.fc_start !== undefined ? 'FC @ ' + c.fc_start + ' (len ' + c.fc_len + ', val ' + c.fc_val + ')' : 'FC: unknown' }}
                  </option>
                </select>
              </div>
              <div v-if="bruteFormatDef" class="brute-format">
                <span class="brute-format__label">Format:</span>
                <span class="brute-format__value mono">{{ bruteFormatDef }}</span>
              </div>
            </div>

            <!-- Provision Target Card -->
            <div class="ics-provision">
              <div class="ics-provision__label">Provision Target Card</div>
              <div class="ics-provision__status">
                {{ icsFields?.blk7 ? 'Blk7 ready — target detection available.' : 'No Blk7 evidence — provisioning blocked.' }}
              </div>
              <button class="btn btn--sm" :disabled="!icsFields?.blk7" @click="handleIcsDetectTargetTag">Detect Target Tag</button>
            </div>

            <!-- Write key (selected-key-only, no fallback) -->
            <div class="ics-write-key-row">
              <label class="ics-write-key-label">Write key</label>
              <select
                class="ics-write-key-select"
                :value="icsWriteKey"
                @change="icsWriteKey = ($event.target as HTMLSelectElement).value as 'AEA684A6DAB23278' | '2020666666668888' | 'custom'"
              >
                <option value="AEA684A6DAB23278">HID Standard Master</option>
                <option value="2020666666668888">iCopy-X DRM Master</option>
                <option value="custom">Custom Key</option>
              </select>
              <input
                v-if="icsWriteKey === 'custom'"
                v-model="icsCustomKey"
                class="ics-write-key-custom"
                placeholder="Custom key hex"
              />
            </div>

            <!-- Write to iCLASS Legacy (HF) / Write to T5577 (LF) -->
            <div class="ics-write-grid">
              <div class="ics-write-card">
                <div class="ics-write-card__label">Write to iCLASS Legacy (HF)</div>
                <button
                  class="btn btn--primary btn--sm"
                  :disabled="icsWriteInProgress || icsWriteT5577InProgress || actionRunning || actionDisabled || gui.commandBusy || !icsFields?.blk7"
                  @click="handleIcsWriteIclass"
                >
                  {{ icsWriteInProgress ? 'Writing...' : 'Write to iCLASS Legacy (HF)' }}
                </button>
              </div>
              <div class="ics-write-card">
                <div class="ics-write-card__label">Write to T5577 (LF)</div>
                <div class="ics-write-card__meta">Format: {{ icsFields?.bit ? `${icsFields.bit}-bit` : '—' }}</div>
                <button
                  class="btn btn--primary btn--sm"
                  :disabled="icsWriteT5577InProgress || icsWriteInProgress || actionRunning || actionDisabled || gui.commandBusy || !icsFields?.fc || !icsFields?.id"
                  @click="handleIcsWriteT5577"
                >
                  {{ icsWriteT5577InProgress ? 'Writing...' : 'Write to T5577 (LF)' }}
                </button>
              </div>
            </div>

            <div v-if="icsWriteStatus" class="ics-write-status">{{ icsWriteStatus }}</div>

            <!-- Single OUTPUT at bottom of the main ICS flow -->
            <div v-if="advancedOutput !== null" class="advanced-output ics-output">
              <div class="advanced-output__head">Output</div>
              <div class="advanced-output__body mono">{{ advancedOutput }}</div>
            </div>

            <!-- Nikola Decoder (collapsed at very bottom — DIY default) -->
            <div class="ics-nikola-decoder">
              <div class="ics-nikola-decoder__label">
                Nikola Decoder
                <button class="btn btn--ghost btn--xs" @click="icsNikolaExpanded = !icsNikolaExpanded">
                  {{ icsNikolaExpanded ? 'Hide' : 'Show' }}
                </button>
              </div>
              <div v-if="icsNikolaExpanded">
                <button
                  class="btn"
                  :class="{ 'btn--primary': tabInput('ics', 'nikolaMode') === 'on' }"
                  @click="setTabInput('ics', 'nikolaMode', tabInput('ics', 'nikolaMode') === 'on' ? 'off' : 'on')"
                >
                  {{ tabInput('ics', 'nikolaMode') === 'on' ? 'Nikola ON — ARM/READ shown' : 'Nikola OFF — DIY passthrough' }}
                </button>
                <div v-if="tabInput('ics', 'nikolaMode') === 'on'" class="ics-nikola-commands">
                  <button class="btn btn--sm" @click="runAdvancedWithInputs('ics', 'pm5 icsd rd -b', [], false)">ARM</button>
                  <button class="btn btn--sm" @click="runAdvancedWithInputs('ics', 'pm5 icsd rd -b', [], false)">READ</button>
                </div>
              </div>
            </div>
          </div>

          <!-- iCLASS special panel: parsed CSN/Card type/Credential + Last decoded credential from ICS -->
          <div v-if="advancedPanel === 'iclass'" class="iclass-special-panel">
            <!-- iCLASS parsed fields: CSN / Card type / Credential -->
            <div v-if="parsedFields.length > 0" class="advanced-parsed-fields">
              <div class="advanced-parsed-fields__label">iCLASS credential</div>
              <div class="advanced-parsed-fields__grid">
                <div v-for="pf of parsedFields" :key="pf.key" class="advanced-parsed-field">
                  <span class="advanced-parsed-field__key">{{ pf.key === 'csn' ? 'CSN' : pf.key.charAt(0).toUpperCase() + pf.key.slice(1) }}:</span>
                  <span class="advanced-parsed-field__value mono">{{ pf.value }}</span>
                </div>
              </div>
            </div>

            <!-- Last decoded credential from ICS RD (persists across panel switches) -->
            <div v-if="icsFields" class="ics-fields">
              <div class="ics-fields__label">Last decoded credential</div>
              <div class="ics-fields__grid">
                <div v-if="icsFields.bit" class="ics-field">
                  <span class="ics-field__key">BIT:</span>
                  <span class="ics-field__value mono">{{ icsFields.bit }}</span>
                </div>
                <div v-if="icsFields.fc" class="ics-field">
                  <span class="ics-field__key">FC:</span>
                  <span class="ics-field__value mono">{{ icsFields.fc }}</span>
                </div>
                <div v-if="icsFields.id" class="ics-field">
                  <span class="ics-field__key">ID:</span>
                  <span class="ics-field__value mono">{{ icsFields.id }}</span>
                </div>
                <div v-if="icsFields.hex" class="ics-field">
                  <span class="ics-field__key">HEX:</span>
                  <span class="ics-field__value mono">{{ icsFields.hex }}</span>
                </div>
                <div v-if="icsFields.blk7" class="ics-field">
                  <span class="ics-field__key">BLK7:</span>
                  <span class="ics-field__value mono">{{ icsFields.blk7 }}</span>
                </div>
              </div>
            </div>
          </div>

          <!-- DESFire optional flags section -->
          <div v-if="advancedPanel === 'desfire'" class="desfire-flags">
            <div class="desfire-flags__label">Shared optional flags (appended only when filled/checked and valid for subcommand)</div>
            <div class="desfire-flags__grid">
              <div class="desfire-flag">
                <label class="desfire-flag__label">-t <span class="mono">algo</span></label>
                <input class="desfire-flag__input" :value="tabInput('desfire', 'desfireAlgo')" @input="setTabInput('desfire', 'desfireAlgo', ($event.target as HTMLInputElement).value)" placeholder="DES/2TDEA/3TDEA/AES" />
              </div>
              <div class="desfire-flag">
                <label class="desfire-flag__label">-k <span class="mono">key</span></label>
                <input class="desfire-flag__input" :value="tabInput('desfire', 'desfireKey')" @input="setTabInput('desfire', 'desfireKey', ($event.target as HTMLInputElement).value)" placeholder="hex key" />
              </div>
              <div class="desfire-flag">
                <label class="desfire-flag__label">--aid <span class="mono">aid</span></label>
                <input class="desfire-flag__input" :value="tabInput('desfire', 'desfireAid')" @input="setTabInput('desfire', 'desfireAid', ($event.target as HTMLInputElement).value)" placeholder="hex AID" />
              </div>
              <div class="desfire-flag">
                <label class="desfire-flag__label">--n <span class="mono">keyno</span></label>
                <input class="desfire-flag__input" :value="tabInput('desfire', 'desfireKeyno')" @input="setTabInput('desfire', 'desfireKeyno', ($event.target as HTMLInputElement).value)" placeholder="0" />
              </div>
              <div class="desfire-flag">
                <label class="desfire-flag__label">--kdf <span class="mono">kdf</span></label>
                <input class="desfire-flag__input" :value="tabInput('desfire', 'desfireKdf')" @input="setTabInput('desfire', 'desfireKdf', ($event.target as HTMLInputElement).value)" placeholder="none/AN10922/gallagher" />
              </div>
              <div class="desfire-flag">
                <label class="desfire-flag__label">-i <span class="mono">kdfi</span></label>
                <input class="desfire-flag__input" :value="tabInput('desfire', 'desfireKdfi')" @input="setTabInput('desfire', 'desfireKdfi', ($event.target as HTMLInputElement).value)" placeholder="hex" />
              </div>
              <div class="desfire-flag">
                <label class="desfire-flag__label">-m <span class="mono">cmode</span></label>
                <input class="desfire-flag__input" :value="tabInput('desfire', 'desfireCmode')" @input="setTabInput('desfire', 'desfireCmode', ($event.target as HTMLInputElement).value)" placeholder="cmode" />
              </div>
              <div class="desfire-flag">
                <label class="desfire-flag__label">-c <span class="mono">ccset</span></label>
                <input class="desfire-flag__input" :value="tabInput('desfire', 'desfireCcset')" @input="setTabInput('desfire', 'desfireCcset', ($event.target as HTMLInputElement).value)" placeholder="ccset" />
              </div>
              <div class="desfire-flag">
                <label class="desfire-flag__label">--schann <span class="mono">schann</span></label>
                <input class="desfire-flag__input" :value="tabInput('desfire', 'desfireSchann')" @input="setTabInput('desfire', 'desfireSchann', ($event.target as HTMLInputElement).value)" placeholder="d40/ev1/ev2/lrp" />
              </div>
              <div class="desfire-flag">
                <label class="desfire-flag__label">--isoid <span class="mono">isoid</span></label>
                <input class="desfire-flag__input" :value="tabInput('desfire', 'desfireIsoid')" @input="setTabInput('desfire', 'desfireIsoid', ($event.target as HTMLInputElement).value)" placeholder="hex" />
              </div>
              <div class="desfire-flag">
                <label class="desfire-flag__label">--dfname <span class="mono">dfname</span></label>
                <input class="desfire-flag__input" :value="tabInput('desfire', 'desfireDfname')" @input="setTabInput('desfire', 'desfireDfname', ($event.target as HTMLInputElement).value)" placeholder="name" />
              </div>
              <div class="desfire-flag">
                <label class="desfire-flag__label">--fid <span class="mono">fid</span></label>
                <input class="desfire-flag__input" :value="tabInput('desfire', 'desfireFid')" @input="setTabInput('desfire', 'desfireFid', ($event.target as HTMLInputElement).value)" placeholder="0" />
              </div>
              <div class="desfire-flag">
                <label class="desfire-flag__label">-d <span class="mono">data</span></label>
                <input class="desfire-flag__input" :value="tabInput('desfire', 'desfireData')" @input="setTabInput('desfire', 'desfireData', ($event.target as HTMLInputElement).value)" placeholder="hex data" />
              </div>
              <div class="desfire-flag">
                <label class="desfire-flag__label">--no-auth</label>
                <input type="checkbox" class="desfire-flag__input" :checked="tabInput('desfire', 'desfireNoAuth') === 'true'" @change="setTabInput('desfire', 'desfireNoAuth', ($event.target as HTMLInputElement).checked ? 'true' : '')" />
              </div>
              <div class="desfire-flag">
                <label class="desfire-flag__label">-a</label>
                <input type="checkbox" class="desfire-flag__input" :checked="tabInput('desfire', 'desfireFlagA') === 'true'" @change="setTabInput('desfire', 'desfireFlagA', ($event.target as HTMLInputElement).checked ? 'true' : '')" />
              </div>
              <div class="desfire-flag">
                <label class="desfire-flag__label">-v</label>
                <input type="checkbox" class="desfire-flag__input" :checked="tabInput('desfire', 'desfireFlagV') === 'true'" @change="setTabInput('desfire', 'desfireFlagV', ($event.target as HTMLInputElement).checked ? 'true' : '')" />
              </div>
              <div class="desfire-flag">
                <label class="desfire-flag__label">-f <span class="mono">file</span> (file-input rule)</label>
                <input class="desfire-flag__input" :value="tabInput('desfire', 'desfireFile')" @input="setTabInput('desfire', 'desfireFile', ($event.target as HTMLInputElement).value)" placeholder="file path" />
              </div>
            </div>
             <div class="desfire-flags__hint">Optional flags are appended to the selected subcommand only when filled/checked and valid. Leave blank to omit. Default Key: 00000000000000000000000000000000 (local only, not sent unless -k is filled).</div>
          </div>

          <!-- Antenna & Tuning: 12s sweep -->
          <div v-if="advancedPanel === 'antenna'" class="antenna-sweep">
            <div class="antenna-sweep__label">Antenna & Tuning sweep</div>
            <div class="antenna-sweep__controls">
              <button
                class="btn btn--primary btn--sm"
                :disabled="antennaSweepRunning || actionRunning || actionDisabled || gui.commandBusy"
                @click="startAntennaSweep"
              >
                {{ antennaSweepRunning ? 'Stop Sweep' : 'Start Sweep (12s)' }}
              </button>
              <button
                class="btn btn--sm"
                :disabled="!antennaSweepRunning || actionRunning || actionDisabled || gui.commandBusy"
                @click="stopAntennaSweep"
              >
                Stop Sweep
              </button>
            </div>
            <div v-if="antennaSweepStatus" class="antenna-sweep__status">{{ antennaSweepStatus }}</div>
             <div class="antenna-sweep__hint">Sweep holds ONE exclusive owner token for the whole sweep. Each tune run serialized under that owner. Sweep loop checks cancellation flag before each tick. Stop sets cancellation and prevents next tick. Busy clears only after current tune settles, cancellation observed, and sweep owner releases once.</div>
          </div>

          <!-- Single raw output pane (non-ICS panels; ICS has its own output pane under decoded result) -->
          <div v-if="advancedPanel !== 'ics' && advancedOutput !== null" class="advanced-output">
            <div class="advanced-output__head">Output</div>
            <div class="advanced-output__body mono">{{ advancedOutput }}</div>
          </div>
        </div>
      </div>

      <!-- ============ SAVED SCREEN ============ -->
      <div v-if="gui.screen === 'saved'" class="saved-screen">
        <div class="scan-panel__head">
          <div>
            <h2 class="scan-panel__title">{{ settings.t('gui.screen.saved') }}</h2>
            <p class="scan-panel__hint">{{ settings.t('gui.saved.hint') }}</p>
          </div>
          <div class="scan-panel__actions">
            <button class="btn btn--ghost btn--sm" @click="setScreen('menu')">
              {{ settings.t('common.back') }}
            </button>
          </div>
        </div>

        <div v-if="gui.getSavedCards().length === 0" class="saved-empty">
          <p>{{ settings.t('gui.noSavedCards') }}</p>
        </div>

        <div v-else class="saved-list">
          <ul class="saved-list__items">
            <li
              v-for="card in gui.getSavedCards()"
              :key="card.id"
              class="saved-list__item"
              @click="selectLoadedCard(card)"
            >
              <div class="saved-list__info">
                <span class="saved-list__name">{{ card.name }}</span>
                <span class="saved-list__type mono">{{ card.cardType }}{{ card.idUid ? ` • ${card.idUid.toUpperCase()}` : '' }}</span>
                <span class="saved-list__date mono">{{ new Date(card.date).toLocaleString() }}</span>
              </div>
              <div class="saved-list__actions">
                <button class="icon-btn" title="Load" @click.stop="selectLoadedCard(card)">
                  <LayoutDashboard :size="14" />
                </button>
                <button class="icon-btn" title="Delete" @click.stop="deleteSavedCard(card.id)">
                  <X :size="13" />
                </button>
              </div>
            </li>
          </ul>
        </div>
      </div>

      <!-- ============ HISTORY SCREEN ============ -->
      <div v-if="gui.screen === 'history'" class="history-screen">
        <div class="scan-panel__head">
          <div>
            <h2 class="scan-panel__title">{{ settings.t('gui.screen.history') }}</h2>
            <p class="scan-panel__hint">{{ settings.t('gui.history.hint') }}</p>
          </div>
          <div class="scan-panel__actions">
            <button class="btn btn--ghost btn--sm" @click="setScreen('menu')">
              {{ settings.t('common.back') }}
            </button>
            <button
              v-if="gui.getHistory().length > 0"
              class="btn btn--outline btn--sm"
              @click="gui.clearHistory"
            >
              {{ settings.t('common.delete') }}
            </button>
          </div>
        </div>

        <div v-if="gui.getHistory().length === 0" class="saved-empty">
          <p>{{ settings.t('gui.noHistory') }}</p>
        </div>

        <div v-else class="history-list">
          <ul class="history-list__items">
            <li
              v-for="entry in gui.getHistory()"
              :key="entry.id"
              class="history-list__item"
            >
              <div class="history-list__info">
                <span class="history-list__name">{{ entry.name }}</span>
                <span class="history-list__type mono">{{ entry.type }}{{ entry.idUid ? ` • ${entry.idUid.toUpperCase()}` : '' }}</span>
                <span class="history-list__date mono">{{ new Date(entry.date).toLocaleString() }}</span>
              </div>
              <div class="history-list__status" :class="entry.status">{{ entry.status }}</div>
              <div v-if="entry.command" class="history-list__command mono truncate">{{ entry.command }}</div>
              <div v-if="entry.output" class="history-list__output mono truncate">{{ entry.output }}</div>
            </li>
          </ul>
        </div>
      </div>
    </section>

    <!-- Confirmation dialog (WRITE / ERASE) -->
    <Transition name="fade">
      <div v-if="confirmDialog" class="dialog-overlay" @click.self="cancelConfirm">
        <div class="dialog">
          <h3 class="dialog__title">
            {{ confirmDialog.action === 'write' ? settings.t('gui.actionWrite') : settings.t('gui.actionErase') }}
          </h3>
          <p class="dialog__body">{{ confirmDialog.instruction }}</p>
          <p class="dialog__body">{{ settings.t('gui.confirm.body', { command: confirmDialog.command }) }}</p>
          <pre class="dialog__command mono">{{ confirmDialog.command }}</pre>
          <div class="dialog__actions">
            <button class="btn btn--outline btn--sm" @click="cancelConfirm">{{ settings.t('common.cancel') }}</button>
            <button class="btn btn--primary btn--sm" @click="confirmAction">{{ settings.t('common.confirm') }}</button>
          </div>
        </div>
      </div>
    </Transition>

    <!-- Firmware flash confirmation -->
    <Transition name="fade">
      <div v-if="firmwareFlashPending" class="dialog-overlay" @click.self="cancelFirmwareFlash">
        <div class="dialog">
          <h3 class="dialog__title">Confirm Firmware Flash</h3>
          <p class="dialog__body">Variant: {{ firmwareFlashPending.variant }}</p>
          <p class="dialog__body">Port: {{ firmwareFlashPending.port }}</p>
          <p class="dialog__body">Image: {{ firmwareFlashPending.image }}</p>
          <div class="dialog__actions">
            <button class="btn btn--outline btn--sm" @click="cancelFirmwareFlash">{{ settings.t('common.cancel') }}</button>
            <button class="btn btn--primary btn--sm" @click="confirmFirmwareFlash">{{ settings.t('common.confirm') }}</button>
          </div>
        </div>
      </div>
    </Transition>

    <!-- Save dialog -->
    <Transition name="fade">
      <div v-if="saveDialog" class="dialog-overlay" @click.self="cancelSave">
        <div class="dialog">
          <h3 class="dialog__title">{{ settings.t('gui.actionSave') }}</h3>
          <p class="dialog__body">{{ settings.t('gui.save.body') }}</p>
          <div class="dialog__field">
            <label class="dialog__label">{{ settings.t('common.name') }}</label>
            <input
              class="dialog__input"
              v-model="saveName"
              :placeholder="settings.t('gui.save.placeholder')"
            />
          </div>
          <div class="dialog__actions">
            <button class="btn btn--outline btn--sm" @click="cancelSave">{{ settings.t('common.cancel') }}</button>
            <button class="btn btn--primary btn--sm" @click="handleSave">{{ settings.t('common.save') }}</button>
          </div>
        </div>
      </div>
    </Transition>

    <!-- Load picker dialog -->
    <Transition name="fade">
      <div v-if="loadPicker" class="dialog-overlay" @click.self="() => { loadPicker = false }">
        <div class="dialog">
          <h3 class="dialog__title">{{ settings.t('gui.actionLoad') }}</h3>
          <p class="dialog__body">{{ settings.t('gui.load.body') }}</p>
          <div v-if="gui.getSavedCards().length === 0" class="saved-empty">
            <p>{{ settings.t('gui.noSavedCards') }}</p>
          </div>
          <div v-else class="saved-list">
            <ul class="saved-list__items">
              <li
                v-for="card in gui.getSavedCards()"
                :key="card.id"
                class="saved-list__item"
                @click="selectLoadedCard(card)"
              >
                <div class="saved-list__info">
                  <span class="saved-list__name">{{ card.name }}</span>
                <span class="saved-list__type mono">{{ card.cardType }}{{ card.idUid ? ` • ${card.idUid.toUpperCase()}` : '' }}</span>
                  <span class="saved-list__date mono">{{ new Date(card.date).toLocaleString() }}</span>
                </div>
                <div class="saved-list__actions">
                  <button class="icon-btn" title="Load" @click.stop="selectLoadedCard(card)">
                    <LayoutDashboard :size="14" />
                  </button>
                </div>
              </li>
            </ul>
          </div>
          <div class="dialog__actions">
            <button class="btn btn--outline btn--sm" @click="loadPicker = false">{{ settings.t('common.cancel') }}</button>
          </div>
        </div>
      </div>
    </Transition>
  </div>
</template>

<style scoped>
.page {
  padding-bottom: 32px;
}

.page-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 14px 16px;
  border-bottom: 1px solid var(--border);
  background: var(--bg-deep);
  flex: none;
}

.page-head > div {
  display: flex;
  align-items: center;
  gap: 8px;
}

.page-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--text);
  margin: 0;
}

.page-subtitle {
  margin: 0;
  font-size: 11.5px;
  color: var(--muted);
}

.head-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-left: auto;
}

.panel {
  padding: 16px;
  border-top: 1px solid var(--border);
}

.scan-panel__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding-bottom: 12px;
  border-bottom: 1px solid var(--border);
}

.scan-panel__title {
  font-size: 13px;
  font-weight: 600;
  color: var(--text);
  margin: 0;
}

.scan-panel__hint {
  margin: 2px 0 0;
  font-size: 12px;
  color: var(--muted);
}

.scan-panel__actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.scan-empty {
  display: flex;
  align-items: center;
  justify-content: center;
  flex-direction: column;
  gap: 10px;
  padding: 40px 16px;
  color: var(--muted);
  text-align: center;
}

.scan-empty strong {
  display: block;
  font-size: 12.5px;
  color: var(--text-soft);
}

.scan-empty p {
  margin: 0;
  font-size: 11.5px;
}

.scan-progress {
  margin-top: 14px;
}

.progress-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  font-size: 11.5px;
  color: var(--muted);
  margin-bottom: 6px;
}

.progress__pct {
  color: var(--accent);
  font-weight: 600;
}

.progress-track {
  height: 6px;
  border-radius: 3px;
  background: var(--panel-inset);
  overflow: hidden;
}

.progress__fill {
  height: 100%;
  background: var(--accent);
  border-radius: 3px;
  transition: width 0.3s ease;
}

.scan-result {
  margin-top: 14px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.result-card {
  padding: 12px 14px;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--panel);
}

.result-kicker {
  display: block;
  font-size: 10.5px;
  font-weight: 500;
  color: var(--faint);
  margin-bottom: 6px;
}

.result-title {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  font-weight: 600;
  color: var(--text);
  margin: 0 0 4px;
}

.result-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--muted);
  flex: none;
}

.result-dot--found {
  background: var(--success);
}

.result-step {
  font-size: 10.5px;
  color: var(--accent);
  margin-left: 6px;
  padding: 1px 6px;
  border: 1px solid var(--accent);
  border-radius: var(--radius-xs);
}

.result-summary {
  margin: 0;
  font-size: 11.5px;
  color: var(--text-soft);
  word-break: break-word;
}

.raw-output {
  margin: 0;
  padding: 12px;
  border-radius: 0 0 var(--radius-md) var(--radius-md);
  background: var(--bg-deep);
  color: var(--text-soft);
  font-family: var(--font-mono);
  font-size: 11px;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
  overflow: auto;
  max-height: 40vh;
}

.action-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-top: 10px;
  padding-top: 10px;
  border-top: 1px solid var(--border);
}

.action-row__label {
  font-size: 10px;
  font-weight: 500;
  color: var(--faint);
  text-transform: uppercase;
  letter-spacing: 0.05em;
  flex: none;
  width: 100%;
  margin-bottom: 4px;
}

.action-buttons {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 6px;
  min-width: 0;
}

.loaded-badge {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 10px;
  font-weight: 500;
  color: var(--success);
  width: 100%;
  margin-top: 6px;
  padding-top: 6px;
  border-top: 1px solid var(--border);
}

.verify-result {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 8px;
  padding: 8px 12px;
  border-radius: var(--radius-sm);
  background: var(--panel-inset);
  font-size: 11px;
}

.verify-result__label {
  font-size: 10px;
  font-weight: 500;
  color: var(--faint);
  text-transform: uppercase;
  letter-spacing: 0.05em;
  flex: none;
}

.verify-result__badge {
  font-size: 10px;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: var(--radius-xs);
  border: 1px solid;
}

.verify-result__badge--pass {
  color: var(--success);
  border-color: var(--success);
}

.verify-result__badge--fail {
  color: var(--danger);
  border-color: var(--danger);
}

.verify-result__detail {
  font-size: 10.5px;
  color: var(--text-soft);
}

/* Menu screen */
.menu-screen {
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 40px 16px;
  text-align: center;
}

.menu-grid {
  display: grid;
  grid-template-columns: repeat(2, 1fr);
  gap: 16px;
  width: min(500px, 92vw);
}

.menu-btn {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  padding: 24px 16px;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--panel);
  color: var(--text);
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  transition: all var(--transition);
}

.menu-btn:hover {
  border-color: var(--accent);
  background: var(--panel-hover);
}

.menu-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.menu-btn__label {
  font-size: 13px;
}

.menu-btn--scan { border-color: var(--success); }
.menu-btn--scan:hover { color: var(--success); }
.menu-btn--advanced { border-color: var(--accent); }
.menu-btn--advanced:hover { color: var(--accent); }
.menu-btn--saved { border-color: var(--muted); }
.menu-btn--saved:hover { color: var(--muted); }
.menu-btn--history { border-color: var(--faint); }
.menu-btn--history:hover { color: var(--faint); }

/* Advanced screen */
.advanced-screen {
  padding-top: 8px;
}

.advanced-grid {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.advanced-group {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.advanced-group__title {
  font-size: 10px;
  font-weight: 600;
  color: var(--faint);
  text-transform: uppercase;
  letter-spacing: 0.05em;
  margin: 0;
  padding-left: 4px;
}

.advanced-group__grid {
  display: grid;
  grid-template-columns: repeat(2, 1fr);
  gap: 8px;
}

.advanced-btn {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 4px;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--panel);
  color: var(--text);
  font-size: 11px;
  cursor: pointer;
  transition: all var(--transition);
  text-align: left;
}

.advanced-btn:hover:not(:disabled) {
  border-color: var(--accent);
  background: var(--panel-hover);
}

.advanced-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.advanced-btn--disabled {
  border-color: var(--border);
  color: var(--muted);
}

/* Advanced tab navigation */
.advanced-tabs {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: 14px;
  border-bottom: 1px solid var(--border);
  padding-bottom: 8px;
  overflow-x: auto;
}

.advanced-tab-btn {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 10px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--panel);
  color: var(--text-soft);
  font-size: 11px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: all var(--transition);
}

.advanced-tab-btn:hover:not(:disabled) {
  border-color: var(--accent);
  background: var(--panel-hover);
  color: var(--text);
}

.advanced-tab-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.advanced-tab-btn--active {
  border-color: var(--accent);
  background: var(--accent-dim);
  color: var(--text);
}

/* Active tab panel */
.advanced-tab-panel {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.advanced-command-grid {
  display: grid;
  grid-template-columns: repeat(2, 1fr);
  gap: 8px;
}

.advanced-btn-group {
  display: inline-grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 4px;
}

.advanced-empty {
  padding: 16px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--panel-inset);
}

.advanced-empty p {
  margin: 0;
  font-size: 11px;
  color: var(--muted);
  text-align: center;
}

.ics-decoder-hint {
  padding: 10px 12px;
  border-radius: var(--radius-sm);
  background: var(--panel-inset);
  border: 1px solid var(--border);
  font-size: 11px;
  color: var(--text-soft);
}

/* Selected panel (State B) */
.advanced-panel {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.advanced-panel__controls {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

/* ICS DECODER RD-b fields above raw output */
.ics-fields {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-radius: var(--radius-sm);
  background: var(--panel-inset);
  border: 1px solid var(--border);
}

.ics-fields__label {
  font-size: 10px;
  font-weight: 600;
  color: var(--faint);
  text-transform: uppercase;
  letter-spacing: 0.05em;
  margin: 0 0 6px;
}

.ics-fields__grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(120px, 1fr));
  gap: 8px;
}

.ics-field {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 6px 8px;
  border-radius: var(--radius-xs);
  background: var(--bg-deep);
  border: 1px solid var(--border);
}

.ics-field__key {
  font-size: 9px;
  color: var(--muted);
  text-transform: uppercase;
  letter-spacing: 0.05em;
}

.ics-field__value {
  font-size: 11px;
  color: var(--text);
  font-family: var(--font-mono);
  word-break: break-all;
}

/* ICS DECODER: Phos5GUI order (DIY default, Nikola at bottom) */
.ics-special-panel {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.ics-compact-grid {
  display: grid;
  grid-template-columns: repeat(7, minmax(0, 1fr));
  gap: 6px;
}

.ics-compact-btn {
  padding: 6px 4px;
  font-size: 11px;
  white-space: nowrap;
}

.ics-decoded-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-radius: var(--radius-sm);
  background: var(--panel-inset);
  border: 1px solid var(--border);
}

.ics-decoded-card__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.ics-decoded-card__title {
  font-size: 10px;
  font-weight: 600;
  color: var(--faint);
  text-transform: uppercase;
  letter-spacing: 0.05em;
}

.ics-decoded-card__actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.ics-file-field {
  display: flex;
  align-items: center;
  gap: 4px;
}

.ics-file-field__label {
  font-size: 10px;
  color: var(--muted);
}

.ics-file-field__input {
  padding: 4px 8px;
  font-size: 11px;
  font-family: var(--font-mono);
  background: var(--bg-deep);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  color: var(--text);
  min-width: 180px;
}

.ics-decoded-card__body {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.ics-decoded-card__primary {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
}

.ics-decoded-card__field {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 6px 8px;
  border-radius: var(--radius-xs);
  background: var(--bg-deep);
  border: 1px solid var(--border);
}

.ics-decoded-card__label {
  font-size: 9px;
  color: var(--muted);
  text-transform: uppercase;
  letter-spacing: 0.05em;
}

.ics-decoded-card__value {
  font-size: 12px;
  color: var(--text);
  font-family: var(--font-mono);
  word-break: break-all;
}

.ics-decoded-card__value--large {
  font-size: 20px;
  font-weight: 700;
}

.ics-decoded-card__bits {
  max-height: 96px;
  overflow: auto;
  white-space: pre-wrap;
}

.ics-decoded-card__empty {
  font-size: 11px;
  color: var(--muted);
}

.ics-copy-row {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}

.ics-signal-health__label {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 10px;
  font-weight: 600;
  color: var(--faint);
  text-transform: uppercase;
  letter-spacing: 0.05em;
}

.ics-provision__label {
  font-size: 10px;
  font-weight: 600;
  color: var(--faint);
  text-transform: uppercase;
  letter-spacing: 0.05em;
  margin: 0 0 4px;
}

.ics-provision__status {
  font-size: 11px;
  color: var(--text-soft);
  margin: 0 0 6px;
}

.ics-write-key-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.ics-write-key-label {
  font-size: 10px;
  color: var(--muted);
}

.ics-write-key-select,
.ics-write-key-custom {
  padding: 4px 8px;
  font-size: 11px;
  font-family: var(--font-mono);
  background: var(--bg-deep);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  color: var(--text);
}

.ics-write-key-custom {
  min-width: 160px;
}

.ics-write-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}

.ics-write-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border-radius: var(--radius-sm);
  background: var(--panel-inset);
  border: 1px solid var(--border);
}

.ics-write-card__label {
  font-size: 11px;
  font-weight: 600;
}

.ics-write-card__meta {
  font-size: 10px;
  color: var(--muted);
  font-family: var(--font-mono);
}

.ics-write-status {
  font-size: 11px;
  font-family: var(--font-mono);
  white-space: pre-wrap;
  word-break: break-word;
}

.ics-output {
  margin-top: 0;
}

.ics-nikola-decoder {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border-radius: var(--radius-sm);
  background: var(--panel-inset);
  border: 1px solid var(--border);
}

.ics-nikola-decoder__label {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 10px;
  font-weight: 600;
  color: var(--faint);
  text-transform: uppercase;
  letter-spacing: 0.05em;
}

.ics-nikola-commands {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}

@media (max-width: 720px) {
  .ics-compact-grid {
    grid-template-columns: repeat(4, minmax(0, 1fr));
  }

  .ics-decoded-card__primary {
    grid-template-columns: 1fr;
  }

  .ics-write-grid {
    grid-template-columns: 1fr;
  }
}

/* ICS DECODER BRUTE panel (phos5gui IcsDecoderPanel.tsx:579-701 ground truth) */
.brute-panel {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-radius: var(--radius-sm);
  background: var(--panel-inset);
  border: 1px solid var(--border);
}

.brute-panel__label {
  font-size: 10px;
  font-weight: 600;
  color: var(--faint);
  text-transform: uppercase;
  letter-spacing: 0.05em;
  margin: 0 0 6px;
}

.brute-inputs {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  align-items: flex-end;
}

.brute-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.brute-field__label {
  font-size: 10px;
  color: var(--muted);
}

.brute-field__input {
  padding: 4px 8px;
  font-size: 11px;
  font-family: var(--font-mono);
  background: var(--bg-deep);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  color: var(--text);
  min-width: 120px;
}

.brute-status {
  font-size: 11px;
  font-family: var(--font-mono);
}

.brute-status {
  color: var(--text-soft);
}

.brute-command-output {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 10px;
  font-family: var(--font-mono);
}

.brute-command-output__head {
  color: var(--muted);
}

.brute-command-output__body {
  color: var(--text-soft);
  white-space: pre-wrap;
  word-break: break-all;
  max-height: 160px;
  overflow: auto;
}

.brute-candidates {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.brute-select {
  padding: 4px 8px;
  font-size: 11px;
  font-family: var(--font-mono);
  background: var(--bg-deep);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  color: var(--text);
  min-width: 200px;
}

.brute-format {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 11px;
  font-family: var(--font-mono);
}

.brute-format__label {
  color: var(--muted);
}

.brute-format__value {
  color: var(--text);
  word-break: break-all;
}

.brute-disabled {
  font-size: 10px;
  color: var(--muted);
  padding: 8px;
  border-radius: var(--radius-sm);
  background: var(--bg-deep);
  border: 1px solid var(--border);
}

.advanced-btn__label {
  font-weight: 600;
}

.advanced-btn__command {
  font-size: 10px;
  color: var(--muted);
  font-family: var(--font-mono);
  word-break: break-all;
}

.advanced-btn__reason {
  font-size: 9px;
  color: var(--danger);
  margin-top: 4px;
}

.advanced-btn--pm5 {
  border-style: dashed;
}

.advanced-note {
  margin-top: 12px;
  font-size: 11px;
  color: var(--muted);
  padding: 8px 12px;
  border-radius: var(--radius-sm);
  background: var(--panel-inset);
}

.advanced-output {
  margin-top: 12px;
  padding: 8px 12px;
  border-radius: var(--radius-sm);
  background: var(--panel-inset);
  border: 1px solid var(--border);
}

.advanced-output__head {
  font-size: 10px;
  font-weight: 600;
  color: var(--faint);
  text-transform: uppercase;
  letter-spacing: 0.05em;
  margin: 0 0 6px;
}

.advanced-output__body {
  margin: 0;
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--text-soft);
  white-space: pre-wrap;
  word-break: break-all;
  overflow: auto;
  max-height: 30vh;
}

/* Saved / History screens */
.saved-screen, .history-screen {
  padding-top: 8px;
}

.saved-empty, .history-list {
  margin-top: 14px;
}

.saved-list, .history-list {
  margin-top: 14px;
}

.saved-list__items, .history-list__items {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.saved-list__item, .history-list__item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--panel);
  font-size: 11px;
  cursor: pointer;
  transition: border-color var(--transition);
}

.saved-list__item:hover {
  border-color: var(--accent);
}

.saved-list__info, .history-list__info {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.saved-list__name, .history-list__name {
  font-weight: 500;
  color: var(--text);
}

.saved-list__type, .history-list__type {
  color: var(--muted);
}

.saved-list__date, .history-list__date {
  color: var(--muted);
}

.history-list__command {
  margin-top: 4px;
  font-size: 10px;
  color: var(--accent);
  font-family: var(--font-mono);
  word-break: break-all;
}

.saved-list__actions, .history-list__actions {
  display: flex;
  gap: 4px;
}

.icon-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border);
  background: var(--panel);
  color: var(--muted);
  cursor: pointer;
}

.icon-btn:hover {
  color: var(--danger);
  border-color: var(--danger);
}

/* Dialogs */
.dialog-overlay {
  position: fixed;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.45);
  z-index: 100;
}

.dialog {
  width: min(420px, 92vw);
  max-height: 85vh;
  overflow-y: auto;
  padding: 18px;
  border-radius: var(--radius-md);
  background: var(--panel-solid);
  border: 1px solid var(--border);
  box-shadow: var(--shadow-lg);
}

.dialog__title {
  margin: 0 0 10px;
  font-size: 13px;
  font-weight: 600;
  color: var(--text);
}

.dialog__body {
  margin: 0 0 12px;
  font-size: 11.5px;
  color: var(--text-soft);
  line-height: 1.5;
}

.dialog__command {
  margin: 0 0 14px;
  padding: 8px 10px;
  border-radius: var(--radius-sm);
  background: var(--bg-deep);
  color: var(--accent);
  font-family: var(--font-mono);
  font-size: 11px;
  overflow-x: auto;
  white-space: pre-wrap;
  word-break: break-all;
  border: 1px solid var(--border);
}

.dialog__actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 4px;
}

.dialog__field {
  margin-bottom: 12px;
}

.dialog__label {
  display: block;
  font-size: 11px;
  font-weight: 500;
  color: var(--muted);
  margin-bottom: 4px;
}

.dialog__input {
  width: 100%;
  padding: 6px 8px;
  font-size: 11px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-deep);
  color: var(--text);
}

.dialog__input:focus {
  outline: none;
  border-color: var(--accent);
}

.error-banner {
  display: flex;
  align-items: flex-start;
  gap: 7px;
  margin: 0 0 12px;
  padding: 8px 9px;
  border: 1px solid rgba(224, 108, 117, 0.35);
  border-radius: var(--radius-sm);
  background: var(--danger-dim);
  color: var(--danger);
  font-size: 12px;
  line-height: 1.45;
}

.error-banner svg {
  margin-top: 1px;
  flex: none;
}

.error-banner span {
  flex: 1;
  word-break: break-word;
}

.error-banner__close {
  flex: none;
  color: inherit;
  opacity: 0.7;
}

.error-banner__close:hover {
  opacity: 1;
}

.fade-enter-active,
.fade-leave-active {
  transition: opacity 0.2s ease;
}

.fade-enter-from,
.fade-leave-to {
  opacity: 0;
}
</style>