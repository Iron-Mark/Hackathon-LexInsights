import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/components/ui/toast', () => ({
  showToast: vi.fn(),
}))

class FakeWebSocket {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSING = 2
  static readonly CLOSED = 3
  static instances: FakeWebSocket[] = []

  readonly url: string
  readyState = FakeWebSocket.CONNECTING
  onopen: ((event: Event) => void) | null = null
  onmessage: ((event: MessageEvent) => void) | null = null
  onerror: ((event: unknown) => void) | null = null
  onclose: ((event: Event) => void) | null = null

  constructor(url: string) {
    this.url = url
    FakeWebSocket.instances.push(this)
  }

  send() {}

  close() {
    this.readyState = FakeWebSocket.CLOSED
  }

  emitError(error: unknown) {
    this.onerror?.(error)
  }
}

function createWindowStub() {
  const storage = new Map<string, string>()
  return {
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => {
        storage.set(key, value)
      },
      removeItem: (key: string) => {
        storage.delete(key)
      },
      clear: () => {
        storage.clear()
      },
    },
    dispatchEvent: vi.fn(),
  }
}

async function loadRemoteRagModules() {
  vi.resetModules()
  vi.stubEnv('NEXT_PUBLIC_RAG_PROVIDER_MODE', 'remote-rag')
  vi.stubEnv('NEXT_PUBLIC_RAG_WS_URL', 'wss://rag.example.test')
  vi.stubGlobal('WebSocket', FakeWebSocket)
  vi.stubGlobal('window', createWindowStub())

  const ragApi = await import('./rag-api')
  const ragStore = await import('@/lib/store/rag-store')
  return { ...ragApi, ...ragStore }
}

afterEach(() => {
  FakeWebSocket.instances = []
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('WebSocket reconnect warning guard', () => {
  it('logs RAGWebSocket errors via console.warn instead of console.error', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const onError = vi.fn()
    const { RAGWebSocket } = await loadRemoteRagModules()

    const ws = new RAGWebSocket()
    ws.connect(() => {}, onError)

    const socket = FakeWebSocket.instances[0]
    expect(socket?.url).toBe('wss://rag.example.test/api/research/ws/rag-summary')

    const err = new Error('transient disconnect')
    socket.emitError(err)

    expect(warnSpy).toHaveBeenCalledWith('RAG WebSocket error:', err)
    expect(errorSpy).not.toHaveBeenCalled()
    expect(onError).toHaveBeenCalledWith(err)
  })

  it('logs store WS reconnect handling via console.warn and schedules reconnect', async () => {
    vi.useFakeTimers()
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { useRAGStore } = await loadRemoteRagModules()

    useRAGStore.getState().connectWebSocket()
    expect(FakeWebSocket.instances).toHaveLength(1)

    FakeWebSocket.instances[0].emitError(new Error('socket dropped'))

    expect(warnSpy).toHaveBeenCalledWith('RAG WebSocket error:', expect.any(Error))
    expect(warnSpy).toHaveBeenCalledWith('WebSocket error, attempting reconnect in 5 seconds...')
    expect(errorSpy).not.toHaveBeenCalled()
    expect(useRAGStore.getState().wsConnected).toBe(false)
    expect(useRAGStore.getState().ragWebSocket).toBeNull()
    expect(useRAGStore.getState().error).toBe('WebSocket connection lost. Reconnecting...')

    await vi.advanceTimersByTimeAsync(5000)
    expect(FakeWebSocket.instances).toHaveLength(2)

    useRAGStore.getState().disconnectWebSocket()
  })

  it('warns instead of logging console.error when remote WebSocket is disabled', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const onError = vi.fn()

    vi.resetModules()
    vi.stubEnv('NEXT_PUBLIC_RAG_PROVIDER_MODE', 'local-providerless')
    vi.stubEnv('NEXT_PUBLIC_RAG_WS_URL', '')

    const { RAGWebSocket } = await import('./rag-api')
    const ws = new RAGWebSocket()
    ws.connect(() => {}, onError)

    expect(warnSpy).toHaveBeenCalledWith('RAG WebSocket disabled in local-providerless mode.')
    expect(errorSpy).not.toHaveBeenCalled()
    expect(onError).toHaveBeenCalledWith(expect.any(Error))
  })
})
