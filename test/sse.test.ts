import { describe, expect, it } from 'vitest'

import { parseSSEStream, type SSEEvent } from '../src/providers/sse.js'

const encoder = new TextEncoder()

function streamOf(...chunks: Array<string | Uint8Array>): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(typeof chunk === 'string' ? encoder.encode(chunk) : chunk)
      }
      controller.close()
    },
  })
}

async function collect(body: ReadableStream<Uint8Array>, signal?: AbortSignal): Promise<SSEEvent[]> {
  const events: SSEEvent[] = []
  for await (const event of parseSSEStream(body, signal)) {
    events.push(event)
  }
  return events
}

describe('parseSSEStream', () => {
  it('parses a single data frame', async () => {
    const events = await collect(streamOf('data: hello\n\n'))
    expect(events).toEqual([{ data: 'hello' }])
  })

  it('parses named events', async () => {
    const events = await collect(streamOf('event: message_start\ndata: {"a":1}\n\n'))
    expect(events).toEqual([{ event: 'message_start', data: '{"a":1}' }])
  })

  it('joins multiple data lines with a newline', async () => {
    const events = await collect(streamOf('data: line1\ndata: line2\ndata: line3\n\n'))
    expect(events).toEqual([{ data: 'line1\nline2\nline3' }])
  })

  it('handles CRLF line endings', async () => {
    const events = await collect(streamOf('event: ping\r\ndata: hi\r\n\r\ndata: two\r\n\r\n'))
    expect(events).toEqual([
      { event: 'ping', data: 'hi' },
      { data: 'two' },
    ])
  })

  it('ignores comment lines', async () => {
    const events = await collect(streamOf(': keepalive\n: another comment\ndata: x\n\n'))
    expect(events).toEqual([{ data: 'x' }])
  })

  it('ignores unknown fields such as id and retry', async () => {
    const events = await collect(streamOf('id: 3\nretry: 1000\ndata: x\n\n'))
    expect(events).toEqual([{ data: 'x' }])
  })

  it('flushes a pending frame on stream end without a trailing blank line', async () => {
    const events = await collect(streamOf('event: done\ndata: tail'))
    expect(events).toEqual([{ event: 'done', data: 'tail' }])
  })

  it('reassembles frames split across arbitrary chunk boundaries', async () => {
    const events = await collect(streamOf('da', 'ta: he', 'llo\n', '\nevent: e2\ndata: wor', 'ld\n\n'))
    expect(events).toEqual([{ data: 'hello' }, { event: 'e2', data: 'world' }])
  })

  it('decodes multi-byte UTF-8 characters split across chunks', async () => {
    const bytes = encoder.encode('data: ✓✓\n\n')
    const events = await collect(streamOf(bytes.slice(0, 8), bytes.slice(8)))
    expect(events).toEqual([{ data: '✓✓' }])
  })

  it('emits a frame with empty data when only an event name is present', async () => {
    const events = await collect(streamOf('event: ping\n\n'))
    expect(events).toEqual([{ event: 'ping', data: '' }])
  })

  it('emits nothing for blank-line-only input', async () => {
    const events = await collect(streamOf('\n\n\n'))
    expect(events).toEqual([])
  })

  it('strips at most one leading space from field values', async () => {
    const events = await collect(streamOf('data:no-space\n\ndata:  padded\n\n'))
    expect(events).toEqual([{ data: 'no-space' }, { data: ' padded' }])
  })

  it('treats a field line without a colon as an empty value', async () => {
    const events = await collect(streamOf('data\n\n'))
    expect(events).toEqual([{ data: '' }])
  })

  it('does not carry the event name into the next frame', async () => {
    const events = await collect(streamOf('event: first\ndata: a\n\ndata: b\n\n'))
    expect(events).toEqual([{ event: 'first', data: 'a' }, { data: 'b' }])
  })

  it('cancels the underlying stream on early return', async () => {
    let cancelled = false
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: a\n\ndata: b\n\n'))
      },
      cancel() {
        cancelled = true
      },
    })
    for await (const event of parseSSEStream(body)) {
      expect(event).toEqual({ data: 'a' })
      break
    }
    expect(cancelled).toBe(true)
  })

  it('rejects the pending read when the signal aborts mid-stream', async () => {
    const controller = new AbortController()
    const body = new ReadableStream<Uint8Array>({
      start(streamController) {
        streamController.enqueue(encoder.encode('data: a\n\n'))
        // Never closes: the parser stays blocked on the next read.
      },
    })
    const events = parseSSEStream(body, controller.signal)
    expect((await events.next()).value).toEqual({ data: 'a' })
    const pending = events.next()
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('throws immediately and cancels the source for a pre-aborted signal', async () => {
    const controller = new AbortController()
    controller.abort()
    let cancelled = false
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true
      },
    })
    const events = parseSSEStream(body, controller.signal)
    await expect(events.next()).rejects.toMatchObject({ name: 'AbortError' })
    expect(cancelled).toBe(true)
  })

  it('propagates underlying stream errors', async () => {
    const failure = new Error('connection reset')
    let pulls = 0
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1
        if (pulls === 1) controller.enqueue(encoder.encode('data: a\n\n'))
        else controller.error(failure)
      },
    })
    const events = parseSSEStream(body)
    expect((await events.next()).value).toEqual({ data: 'a' })
    await expect(events.next()).rejects.toBe(failure)
  })

  it('allows resuming iteration across many frames', async () => {
    const frames = Array.from({ length: 5 }, (_, i) => `data: frame-${i}\n\n`).join('')
    const events = await collect(streamOf(frames))
    expect(events.map(event => event.data)).toEqual(['frame-0', 'frame-1', 'frame-2', 'frame-3', 'frame-4'])
  })
})
