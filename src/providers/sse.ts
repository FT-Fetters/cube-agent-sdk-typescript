/**
 * Incremental Server-Sent Events parser shared by streaming provider adapters.
 *
 * Environment-agnostic: built on `ReadableStream`/`TextDecoder` only. Frames
 * follow the SSE framing rules providers use for streaming JSON: blank lines
 * delimit frames, multiple `data:` lines join with a newline, comments and
 * fields other than `event`/`data` are ignored.
 */

/** One Server-Sent Events frame. `event` is present only when named. */
export interface SSEEvent {
  event?: string
  data: string
}

/**
 * Parses SSE frames from `body` incrementally. Handles CRLF line endings and
 * frames split across chunk boundaries, flushes a pending frame on stream
 * end, and cancels/releases the reader on early return, error, or abort.
 * Aborting `signal` rejects the pending iteration with the abort reason.
 */
export async function* parseSSEStream(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<SSEEvent, void, undefined> {
  const reader = body.getReader()
  const onAbort = () => {
    reader.cancel().catch(() => {})
  }
  signal?.addEventListener('abort', onAbort, { once: true })

  const decoder = new TextDecoder()
  let buffer = ''
  let eventName = ''
  let dataLines: string[] = []

  const dispatch = (): SSEEvent | undefined => {
    if (eventName === '' && dataLines.length === 0) return undefined
    const frame: SSEEvent = {
      ...(eventName !== '' ? { event: eventName } : {}),
      data: dataLines.join('\n'),
    }
    eventName = ''
    dataLines = []
    return frame
  }

  const consumeLine = (rawLine: string): SSEEvent | undefined => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (line === '') return dispatch()
    if (line.startsWith(':')) return undefined
    const colon = line.indexOf(':')
    const field = colon === -1 ? line : line.slice(0, colon)
    let value = colon === -1 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'event') eventName = value
    else if (field === 'data') dataLines.push(value)
    return undefined
  }

  try {
    for (;;) {
      signal?.throwIfAborted()
      const { done, value } = await reader.read()
      signal?.throwIfAborted()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let newline = buffer.indexOf('\n')
      while (newline !== -1) {
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        const frame = consumeLine(line)
        if (frame !== undefined) yield frame
        newline = buffer.indexOf('\n')
      }
    }
    buffer += decoder.decode()
    if (buffer !== '') {
      const frame = consumeLine(buffer)
      if (frame !== undefined) yield frame
    }
    const finalFrame = dispatch()
    if (finalFrame !== undefined) yield finalFrame
  } finally {
    signal?.removeEventListener('abort', onAbort)
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}
