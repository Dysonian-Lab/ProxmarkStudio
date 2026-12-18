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
const verifyResult = ref<{ pass: boolean; expected: string | null; actual: string | null; output: string } | null>(null)

// Confirmation dialog state (WRITE / ERASE)
const confirmDialog = ref<{ action: ActionId; command: string; instruction: string } | null>(null)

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
  } else {
    // From any sub-screen (scan, advanced, saved, history), go back to menu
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
const allActions: ActionId[] = ['read', 'write', 'verify', 'save', 'load', 'emulate', 'erase']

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

// Emulate stop
async function handleEmulateStop() {
  actionRunning.value = true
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
    defaultName = `${foundStep} ${idUid.substring(0, 8).toUpperCase()}`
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
  if (scanDisabled.value) return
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

async function runAdvanced(command: string) {
  const locked = gui.acquireCommandLock()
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
      advancedOutput.value = collected
      return
    }
    advancedOutput.value = collected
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
    gui.releaseCommandLock()
  }
}

function handleCancel() {
  gui.setCancelRequested(true)
}

function goHome() {
  void router.push('/')
}

function setScreen(screenName: GuiScreen) {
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

interface AdvancedTabCommand {
  id: string
  label: string
  command: string
  available: boolean
  reason: string | null
}

interface AdvancedTabPanel {
  id: AdvancedTabId
  label: string
  commands: AdvancedTabCommand[]
}

const ADVANCED_TABS: AdvancedTabPanel[] = [
  // 14B — ISO 14443-B
  {
    id: '14b',
    label: '14B',
    commands: [
      { id: 'hf-14a-info', label: '14a Info', command: 'hf 14a info', available: true, reason: null },
    ],
  },
  // 15693 — ISO 15693
  {
    id: '15693',
    label: '15693',
    commands: [],
  },
  // Felica
  {
    id: 'felica',
    label: 'Felica',
    commands: [
      { id: 'hf-felica-reader', label: 'Felica Reader', command: 'hf felica reader', available: true, reason: null },
      { id: 'hf-felica-dump', label: 'Felica Dump', command: 'hf felica dump', available: true, reason: null },
      { id: 'hf-felica-sim', label: 'Felica Sim', command: 'hf felica sim -f felica-dump.bin', available: true, reason: null },
    ],
  },
  // iCLASS
  {
    id: 'iclass',
    label: 'iCLASS',
    commands: [
      { id: 'hf-iclass-dump', label: 'iCLASS Dump', command: 'hf iclass dump', available: true, reason: null },
    ],
  },
  // ICS DECODER (tab #5)
  {
    id: 'ics',
    label: 'ICS DECODER',
    commands: [
      { id: 'ics-who', label: 'Who', command: 'pm5 icsd who', available: true, reason: null },
      { id: 'ics-rd-b', label: 'RD -b', command: 'pm5 icsd rd -b', available: true, reason: null },
      { id: 'ics-status', label: 'STATUS', command: 'pm5 icsd raw STATUS', available: false, reason: 'pm5 icsd raw STATUS not verified in client' },
      { id: 'ics-clear', label: 'CLEAR', command: 'pm5 icsd clear', available: false, reason: 'pm5 icsd clear not verified in client' },
      { id: 'ics-bits', label: 'BITS', command: 'pm5 icsd bits', available: false, reason: 'pm5 icsd bits not verified in client' },
      { id: 'ics-brute', label: 'BRUTE', command: 'pm5 icsd brute', available: false, reason: 'pm5 icsd brute not verified in client' },
      { id: 'ics-help', label: 'HELP', command: 'pm5 icsd help', available: false, reason: 'pm5 icsd help not verified in client' },
    ],
  },
  // LEGIC
  {
    id: 'legic',
    label: 'LEGIC',
    commands: [],
  },
  // Mifare View
  {
    id: 'mfview',
    label: 'Mifare View',
    commands: [],
  },
  // Calypso
  {
    id: 'calypso',
    label: 'Calypso',
    commands: [],
  },
  // DESFire
  {
    id: 'desfire',
    label: 'DESFire',
    commands: [
      { id: 'hf-mfdes-info', label: 'DESFire Info', command: 'hf mfdes info', available: true, reason: null },
    ],
  },
  // ThinFilm
  {
    id: 'thinfilm',
    label: 'ThinFilm',
    commands: [],
  },
  // MAD
  {
    id: 'mad',
    label: 'MAD',
    commands: [],
  },
  // NFC
  {
    id: 'nfc',
    label: 'NFC',
    commands: [],
  },
  // MFU
  {
    id: 'mfu',
    label: 'MFU',
    commands: [
      { id: 'hf-mfu-dump', label: 'Ultralight Dump', command: 'hf mfu dump', available: true, reason: null },
      { id: 'hf-mfu-info', label: 'Ultralight Info', command: 'hf mfu info', available: true, reason: null },
    ],
  },
  // eMRTD
  {
    id: 'emrtd',
    label: 'eMRTD',
    commands: [],
  },
  // Smart
  {
    id: 'smartcard',
    label: 'Smart',
    commands: [],
  },
  // Antifuzz
  {
    id: 'antifuzz',
    label: 'Antifuzz',
    commands: [],
  },
  // T55xx
  {
    id: 't55xx',
    label: 'T55xx',
    commands: [
      { id: 'lf-t55xx-detect', label: 'T55xx Detect', command: 'lf t55xx detect', available: true, reason: null },
      { id: 'lf-t55xx-dump', label: 'T55xx Dump', command: 'lf t55xx dump', available: true, reason: null },
      { id: 'lf-t55xx-wipe', label: 'T55xx Wipe', command: 'lf t55xx wipe', available: true, reason: null },
    ],
  },
  // Trace
  {
    id: 'trace',
    label: 'Trace',
    commands: [],
  },
  // Lua Scripts
  {
    id: 'script',
    label: 'Lua Scripts',
    commands: [],
  },
  // Firmware
  {
    id: 'firmware',
    label: 'Firmware',
    commands: [],
  },
  // Antenna & Tuning
  {
    id: 'antenna',
    label: 'Antenna & Tuning',
    commands: [],
  },
]

const activeTab = ref<AdvancedTabId>('14b')

const activeTabCommands = computed(() => {
  const tab = ADVANCED_TABS.find((t) => t.id === activeTab.value)
  return tab ? tab.commands : []
})

</script>

<template>
  <div class="page gui">
    <header class="page-head">
      <div>
        <h1 class="page-title">{{ settings.t('nav.gui') }}</h1>
        <p class="page-subtitle">{{ settings.t('gui.menu.subtitle') }}</p>
      </div>
      <div class="head-actions">
        <button class="btn btn--ghost btn--sm" @click="goHome">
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
            :disabled="scanDisabled"
            @click="handleScan"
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

        <!-- Action feedback area ABOVE raw output -->
        <div v-if="gui.actionFeedback.action && gui.screen === 'scan'" class="action-feedback">
          <div class="action-feedback__header">
            <span class="action-feedback__action">{{ gui.actionFeedback.action.toUpperCase() }}</span>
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

        <!-- Action row ABOVE raw output -->
        <div v-if="effectiveFoundStep !== null" class="action-row">
          <span class="action-row__label">{{ settings.t('common.actions') }}</span>

          <div class="action-buttons">
            <button
              v-for="action in allActions"
              :key="action"
              class="btn btn--sm btn--outline"
              :class="{
                'btn--disabled': actionAvailability[action] && !actionAvailability[action].available,
              }"
              :disabled="actionRunning || actionDisabled || (actionAvailability[action] && !actionAvailability[action].available)"
              :title="actionAvailability[action]?.reason || ''"
              @click="handleActionButton(action)"
            >
              {{ action === 'emulate' && gui.emulating ? settings.t('common.stop') : actionLabel(action) }}
            </button>
          </div>
        </div>

        <!-- Loaded card indicator (full-width own line) -->
        <div v-if="gui.loadedCard" class="loaded-badge">
          {{ settings.t('gui.cardLoaded') }}: {{ gui.loadedCard.name }}{{ gui.loadedCard.idUid ? ` (${gui.loadedCard.idUid})` : '' }}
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
            <h2 class="scan-panel__title">{{ settings.t('gui.screen.advanced') }}</h2>
            <p class="scan-panel__hint">{{ settings.t('gui.advanced.hint') }}</p>
          </div>
          <div class="scan-panel__actions">
            <button class="btn btn--ghost btn--sm" @click="setScreen('menu')">
              {{ settings.t('common.back') }}
            </button>
          </div>
        </div>

        <!-- Tab buttons (Phos5GUI ground truth order) -->
        <div class="advanced-tabs">
          <button
            v-for="tab of ADVANCED_TABS"
            :key="tab.id"
            class="advanced-tab-btn"
            :class="{ 'advanced-tab-btn--active': activeTab === tab.id }"
            :disabled="tab.commands.length === 0"
            @click="activeTab = tab.id"
          >
            {{ tab.label }}
          </button>
        </div>

        <!-- Active tab panel -->
        <div class="advanced-tab-panel">
          <!-- ICS DECODER hint -->
          <div v-if="activeTab === 'ics'" class="ics-decoder-hint">
            ICS DECODER — pm5 icsd who / rd -b verified. Other icsd commands disabled: not verified in client.
          </div>

          <!-- Empty tab explanation -->
          <div v-if="activeTabCommands.length === 0" class="advanced-empty">
            <p>No verified commands for this tab.</p>
          </div>

          <!-- Command buttons for active tab -->
          <div v-else class="advanced-command-grid">
            <button
              v-for="cmd in activeTabCommands"
              :key="cmd.id"
              class="advanced-btn"
              :class="{ 'advanced-btn--disabled': !cmd.available }"
              :disabled="!cmd.available || actionRunning || actionDisabled || gui.commandBusy"
              :title="cmd.reason || ''"
              @click="cmd.available ? runAdvanced(cmd.command) : null"
            >
              <span class="advanced-btn__label">{{ cmd.label }}</span>
              <span class="advanced-btn__command mono">{{ cmd.command }}</span>
              <span v-if="cmd.reason && !cmd.available" class="advanced-btn__reason">{{ cmd.reason }}</span>
            </button>
          </div>
        </div>

        <!-- Advanced action feedback -->
        <div v-if="gui.actionFeedback.action === null && gui.actionFeedback.status !== 'idle' && gui.screen === 'advanced'" class="action-feedback advanced-feedback">
          <div class="action-feedback__header">
            <span class="action-feedback__action">ADVANCED</span>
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
              {{ actionStatusLabel(null, gui.actionFeedback.status) }}
            </span>
          </div>
          <div v-if="gui.actionFeedback.command" class="action-feedback__command mono">{{ gui.actionFeedback.command }}</div>
          <div v-if="gui.actionFeedback.output" class="action-feedback__output mono">{{ gui.actionFeedback.output }}</div>
          <div v-if="gui.actionFeedback.error" class="action-feedback__error mono">{{ gui.actionFeedback.error }}</div>
        </div>

        <div v-if="advancedOutput !== null" class="advanced-output">
          <div class="advanced-output__head">{{ advancedOutput.length ? 'Output' : '(no output)' }}</div>
          <pre class="advanced-output__body">{{ advancedOutput }}</pre>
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
                <span class="saved-list__type mono">{{ card.cardType }}{{ card.idUid ? ` • ${card.idUid.substring(0, 8).toUpperCase()}` : '' }}</span>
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
                <span class="history-list__type mono">{{ entry.type }}{{ entry.idUid ? ` • ${entry.idUid.substring(0, 8).toUpperCase()}` : '' }}</span>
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
                  <span class="saved-list__type mono">{{ card.cardType }}{{ card.idUid ? ` • ${card.idUid.substring(0, 8).toUpperCase()}` : '' }}</span>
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