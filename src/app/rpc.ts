/** Request/response over a worker port, usable from both ends. */
type Handlers = Record<string, (...args: any[]) => unknown>
type Message =
  | { type: 'call'; id: number; method: string; args: unknown[] }
  | { type: 'result'; id: number; value: unknown }
  | { type: 'error'; id: number; message: string }

interface Port {
  postMessage(message: unknown, transfer: Transferable[]): void
  addEventListener(type: 'message', listener: (event: MessageEvent<Message>) => void): void
  addEventListener(type: 'error', listener: (event: ErrorEvent) => void): void
}

const buffersOf = (value: unknown): Transferable[] => (value instanceof Uint8Array ? [value.buffer as ArrayBuffer] : [])

export function connect(port: Port, handlers: Handlers) {
  const waiting = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>()
  let next = 0
  port.addEventListener('message', async ({ data }) => {
    if (data.type === 'call') {
      try {
        const value = await handlers[data.method]!(...data.args)
        port.postMessage({ type: 'result', id: data.id, value }, buffersOf(value))
      } catch (error) {
        port.postMessage({ type: 'error', id: data.id, message: error instanceof Error ? error.message : String(error) }, [])
      }
      return
    }
    const call = waiting.get(data.id)
    waiting.delete(data.id)
    if (data.type === 'result') call?.resolve(data.value)
    else call?.reject(new Error(data.message))
  })
  // A worker that fails to load, or dies, never answers.
  port.addEventListener('error', (event) => {
    const reason = new Error(event.message || 'The background worker could not start')
    for (const call of waiting.values()) call.reject(reason)
    waiting.clear()
  })
  return <T>(method: string, ...args: unknown[]) =>
    new Promise<T>((resolve, reject) => {
      const id = next++
      waiting.set(id, { resolve: resolve as (value: unknown) => void, reject })
      port.postMessage({ type: 'call', id, method, args }, [])
    })
}
