import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { SseEnvelope } from '../../shared/types.js'
import { nowIso } from '../db/store.js'

/**
 * SSE Event Bus with monotonic sequence IDs, 500-item ring buffer replay,
 * and automatic `sync:resync_required` notification on sequence gap after sleep/wake.
 */
export class SseBus {
  readonly streamId = randomUUID()
  private clients = new Set<ServerResponse>()
  private ringBuffer: SseEnvelope[] = []
  private readonly maxBufferSize: number
  private seqCounter: number

  constructor(initialSeq = 0, maxBufferSize = 500) {
    this.seqCounter = initialSeq
    this.maxBufferSize = maxBufferSize
  }

  currentSeq(): number {
    return this.seqCounter
  }

  emit(type: SseEnvelope['type'], payload: Record<string, unknown>, explicitSeq?: number): SseEnvelope {
    this.seqCounter = explicitSeq && explicitSeq > this.seqCounter ? explicitSeq : this.seqCounter + 1
    const envelope: SseEnvelope = {
      stream_id: this.streamId,
      seq: this.seqCounter,
      type,
      payload,
      timestamp: nowIso(),
    }

    this.ringBuffer.push(envelope)
    if (this.ringBuffer.length > this.maxBufferSize) {
      this.ringBuffer.shift()
    }

    const frame = `id: ${envelope.seq}\ndata: ${JSON.stringify(envelope)}\n\n`
    for (const res of this.clients) {
      try {
        res.write(frame)
      } catch {
        this.clients.delete(res)
      }
    }
    return envelope
  }

  handleSubscribe(req: IncomingMessage, res: ServerResponse, lastSeqParam?: number, streamId?: string | null, authorize?: () => void): void {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })

    const headerLastId = req.headers['last-event-id']
    const clientLastSeq =
      lastSeqParam !== undefined && !Number.isNaN(lastSeqParam)
        ? lastSeqParam
        : headerLastId
          ? Number(headerLastId)
          : undefined

    const send = (event: SseEnvelope) => res.write(`id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`)
    const oldest = this.ringBuffer.at(0)?.seq ?? this.seqCounter + 1
    const different = Boolean(streamId && streamId !== this.streamId)
    if (different || (clientLastSeq !== undefined &&
        (!Number.isSafeInteger(clientLastSeq) || clientLastSeq < oldest - 1 || clientLastSeq > this.seqCounter))) {
      send({
        stream_id: this.streamId, seq: this.seqCounter, type: 'sync:resync_required',
        payload: { client_last_seq: clientLastSeq, server_seq: this.seqCounter }, timestamp: nowIso(),
      })
    } else if (clientLastSeq !== undefined) {
      for (const event of this.ringBuffer) if (event.seq > clientLastSeq) send(event)
    }
    send({
      stream_id: this.streamId, seq: this.seqCounter, type: 'connected',
      payload: { seq: this.seqCounter }, timestamp: nowIso(),
    })

    this.clients.add(res)
    const heartbeat = setInterval(() => {
      try {
        authorize?.()
        res.write(': ping\n\n')
      } catch {
        clearInterval(heartbeat)
        this.clients.delete(res)
        res.end()
      }
    }, 20_000)

    req.on('close', () => {
      clearInterval(heartbeat)
      this.clients.delete(res)
    })
  }

  closeAll(): void {
    for (const res of this.clients) {
      try {
        res.end()
      } catch {
        // ignore
      }
    }
    this.clients.clear()
  }
}
