import type { IncomingMessage, ServerResponse } from 'node:http'
import type { SseEnvelope } from '../../shared/types.js'
import { nowIso } from '../db/store.js'

/**
 * SSE Event Bus with monotonic sequence IDs, 500-item ring buffer replay,
 * and automatic `sync:resync_required` notification on sequence gap after sleep/wake.
 */
export class SseBus {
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

  handleSubscribe(req: IncomingMessage, res: ServerResponse, lastSeqParam?: number): void {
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

    // Replay missed events or trigger full resync if gap exceeds ring buffer
    if (clientLastSeq !== undefined && !Number.isNaN(clientLastSeq) && clientLastSeq < this.seqCounter) {
      const oldestBuffered = this.ringBuffer[0]?.seq
      if (oldestBuffered !== undefined && clientLastSeq >= oldestBuffered - 1) {
        const missed = this.ringBuffer.filter((ev) => ev.seq > clientLastSeq)
        for (const ev of missed) {
          res.write(`id: ${ev.seq}\ndata: ${JSON.stringify(ev)}\n\n`)
        }
      } else {
        const resyncMsg: SseEnvelope = {
          seq: this.seqCounter,
          type: 'sync:resync_required',
          payload: { client_last_seq: clientLastSeq, server_seq: this.seqCounter },
          timestamp: nowIso(),
        }
        res.write(`id: ${resyncMsg.seq}\ndata: ${JSON.stringify(resyncMsg)}\n\n`)
      }
    } else {
      const connectedMsg: SseEnvelope = {
        seq: this.seqCounter,
        type: 'connected',
        payload: { seq: this.seqCounter },
        timestamp: nowIso(),
      }
      res.write(`id: ${this.seqCounter}\ndata: ${JSON.stringify(connectedMsg)}\n\n`)
    }

    this.clients.add(res)
    const heartbeat = setInterval(() => {
      try {
        res.write(': ping\n\n')
      } catch {
        clearInterval(heartbeat)
        this.clients.delete(res)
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
