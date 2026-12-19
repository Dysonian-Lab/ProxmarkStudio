import { defineStore } from 'pinia'
import { ref } from 'vue'
import type { ActionId, ActionResult, SavedCard } from '@/services/card-actions'
import type { ScanProgress } from '@/services/scan'

export type ScanStepId = 'hf14a' | 'lfSearch' | 'hfSearch' | 't55xx' | 'em4x05' | 'felica'

export type GuiScreen = 'menu' | 'scan' | 'advanced' | 'saved' | 'history'

export interface ScanStepResult {
  id: ScanStepId
  command: string
  percent: number
  status: 'found' | 'not-found' | 'error' | 'timeout' | 'cancelled' | 'skipped'
  rawOutput: string
  summary: string | null
}

export interface ScanResult {
  status: 'found' | 'not-found' | 'error' | 'cancelled'
  foundStep: ScanStepId | null
  summary: string | null
  steps: ScanStepResult[]
}

export interface HistoryEntry {
  id: string
  name: string
  date: string
  type: string
  command: string
  output: string
  status: 'completed' | 'failed' | 'timeout' | 'cancelled'
  idUid?: string
}

export interface ActionFeedback {
  action: ActionId | null
  status: 'idle' | 'running' | 'completed' | 'failed' | 'cancelled'
  command: string | null
  output: string
  error: string | null
}

export const useGuiStore = defineStore('gui', () => {
  const commandBusy = ref(false)
  const cancelRequested = ref(false)
  const commandToken = ref(0)
  const emulateSessionId = ref(0)
  const commandLockOwner = ref<number | null>(null)
  const stoppedSessionId = ref<number | null>(null)
  const stopping = ref(false)
  const scanResult = ref<ScanResult | null>(null)
  const actionResult = ref<ActionResult | null>(null)
  const actionFeedback = ref<ActionFeedback>({
    action: null,
    status: 'idle',
    command: null,
    output: '',
    error: null,
  })
  const emulating = ref(false)
  const savedCards = ref<SavedCard[]>([])
  const history = ref<HistoryEntry[]>([])
  const screen = ref<GuiScreen>('menu')
  const loadedCard = ref<SavedCard | null>(null)
  const scanProgress = ref<ScanProgress | null>(null)
  const persistenceError = ref<string | null>(null)

  // localStorage keys
  const SAVED_CARDS_KEY = 'proxmarkstudio.gui.savedCards.v1'
  const HISTORY_KEY = 'proxmarkstudio.gui.history.v1'

  // Load persisted data on init
  function loadPersistedData() {
    try {
      const saved = localStorage.getItem(SAVED_CARDS_KEY)
      if (saved) {
        const parsed = JSON.parse(saved)
        if (Array.isArray(parsed)) {
          savedCards.value = parsed
        }
      }
    } catch {
      persistenceError.value = 'Failed to load saved cards: corrupt data'
      // Do not overwrite stored value
    }

    try {
      const hist = localStorage.getItem(HISTORY_KEY)
      if (hist) {
        const parsed = JSON.parse(hist)
        if (Array.isArray(parsed)) {
          history.value = parsed
        }
      }
    } catch {
      persistenceError.value = (persistenceError.value ? persistenceError.value + '; ' : '') + 'Failed to load history: corrupt data'
      // Do not overwrite stored value
    }
  }

  function persistSavedCards() {
    try {
      localStorage.setItem(SAVED_CARDS_KEY, JSON.stringify(savedCards.value))
    } catch {
      persistenceError.value = 'Failed to save cards'
    }
  }

  function persistHistory() {
    try {
      localStorage.setItem(HISTORY_KEY, JSON.stringify(history.value))
    } catch {
      persistenceError.value = (persistenceError.value ? persistenceError.value + '; ' : '') + 'Failed to save history'
    }
  }

  function nextEmulateSessionId(): number {
    emulateSessionId.value++
    return emulateSessionId.value
  }

  function nextCommandToken(): number {
    commandToken.value++
    return commandToken.value
  }

  function acquireCommandLock(ownerId: number | null = null): boolean {
    if (commandBusy.value) return false
    commandBusy.value = true
    commandLockOwner.value = ownerId
    return true
  }

  function releaseCommandLock(ownerId: number): void {
    if (commandLockOwner.value !== null && commandLockOwner.value === ownerId) {
      commandBusy.value = false
      commandLockOwner.value = null
    }
  }

  function setStopping(value: boolean) {
    stopping.value = value
  }

  function setCancelRequested(value: boolean) {
    cancelRequested.value = value
  }

  function clearScan() {
    scanResult.value = null
    cancelRequested.value = false
    scanProgress.value = null
  }

  function setScanResult(result: ScanResult) {
    scanResult.value = result
    // On completion, set progress to 100%
    scanProgress.value = {
      stepIndex: result.steps.length - 1,
      stepId: result.foundStep ?? result.steps[result.steps.length - 1]?.id ?? 'hf14a',
      percent: 100,
      status: 'completed',
    }
  }

  function setScanProgress(progress: ScanProgress) {
    scanProgress.value = progress
  }

  function setActionResult(result: ActionResult) {
    actionResult.value = result
  }

  function setActionFeedback(feedback: Partial<ActionFeedback>) {
    actionFeedback.value = { ...actionFeedback.value, ...feedback }
  }

  function clearAction() {
    actionResult.value = null
    actionFeedback.value = { action: null, status: 'idle', command: null, output: '', error: null }
  }

  function setEmulating(value: boolean) {
    emulating.value = value
  }

  function getSavedCards(): SavedCard[] {
    return savedCards.value
  }

  function setSavedCards(cards: SavedCard[]) {
    savedCards.value = cards
    persistSavedCards()
  }

  function addSavedCard(card: SavedCard) {
    savedCards.value = [card, ...savedCards.value]
    persistSavedCards()
  }

  function deleteSavedCard(id: string) {
    savedCards.value = savedCards.value.filter((c) => c.id !== id)
    persistSavedCards()
  }

  function getHistory(): HistoryEntry[] {
    return history.value
  }

  function addHistoryEntry(entry: Omit<HistoryEntry, 'id' | 'date'>) {
    const now = new Date().toISOString()
    const entryWithId: HistoryEntry = {
      id: crypto.randomUUID?.() ?? String(Date.now()),
      date: now,
      ...entry,
    }
    history.value = [entryWithId, ...history.value]
    persistHistory()
  }

  function clearHistory() {
    history.value = []
    persistHistory()
  }

  function setScreen(value: GuiScreen) {
    screen.value = value
  }

  function setLoadedCard(card: SavedCard | null) {
    loadedCard.value = card
  }

  function clearPersistenceError() {
    persistenceError.value = null
  }

  return {
    commandBusy,
    cancelRequested,
    commandToken,
    emulateSessionId,
    commandLockOwner,
    stoppedSessionId,
    stopping,
    scanResult,
    actionResult,
    actionFeedback,
    emulating,
    savedCards,
    history,
    screen,
    loadedCard,
    scanProgress,
    persistenceError,
    acquireCommandLock,
    releaseCommandLock,
    nextEmulateSessionId,
    nextCommandToken,
    setStopping,
    setCancelRequested,
    clearScan,
    setScanResult,
    setScanProgress,
    setActionResult,
    setActionFeedback,
    clearAction,
    setEmulating,
    getSavedCards,
    setSavedCards,
    addSavedCard,
    deleteSavedCard,
    getHistory,
    addHistoryEntry,
    clearHistory,
    setScreen,
    setLoadedCard,
    loadPersistedData,
    clearPersistenceError,
  }
})
