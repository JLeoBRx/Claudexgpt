import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { DbPool } from '../db/pool.js';
import type { Logger } from '../lib/logger.js';

export interface AiccEvent {
  type: string;
  payload: Record<string, unknown>;
  at: string;
  origin: string;
}

export type EventListener = (event: AiccEvent) => void;

const CHANNEL = 'aicc_events';
const MAX_NOTIFY_BYTES = 7_000; // pg NOTIFY payload limit is 8000 bytes

/**
 * In-process event bus bridged across processes with PostgreSQL LISTEN/NOTIFY, so the API process
 * can stream worker events to WebSocket clients. Payloads must be small (ids + summaries).
 */
export class EventBus {
  private emitter = new EventEmitter();
  private listenClient: pg.PoolClient | null = null;
  readonly origin = randomUUID();

  constructor(
    private readonly pool: DbPool | null,
    private readonly logger: Logger,
  ) {
    this.emitter.setMaxListeners(1000);
  }

  subscribe(listener: EventListener): () => void {
    this.emitter.on('event', listener);
    return () => this.emitter.off('event', listener);
  }

  /** Waits for the next event matching the predicate (used by worker wake-ups and tests). */
  waitFor(predicate: (e: AiccEvent) => boolean, timeoutMs: number): Promise<AiccEvent | null> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        unsubscribe();
        resolve(null);
      }, timeoutMs);
      const unsubscribe = this.subscribe((e) => {
        if (predicate(e)) {
          clearTimeout(timer);
          unsubscribe();
          resolve(e);
        }
      });
    });
  }

  publish(type: string, payload: Record<string, unknown> = {}): void {
    const event: AiccEvent = { type, payload, at: new Date().toISOString(), origin: this.origin };
    this.emitter.emit('event', event);
    if (!this.pool) return;
    let text = JSON.stringify(event);
    if (Buffer.byteLength(text) > MAX_NOTIFY_BYTES) {
      // Keep identifiers only; consumers re-fetch details through the API.
      const slim: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(payload)) if (typeof v !== 'object' || v === null) slim[k] = v;
      text = JSON.stringify({ ...event, payload: { ...slim, truncated: true } });
      if (Buffer.byteLength(text) > MAX_NOTIFY_BYTES) text = JSON.stringify({ ...event, payload: { truncated: true } });
    }
    this.pool.query('SELECT pg_notify($1, $2)', [CHANNEL, text]).catch((err: unknown) => {
      this.logger.warn({ err }, 'event notify failed');
    });
  }

  /** Start receiving events published by other processes. */
  async startListening(): Promise<void> {
    if (!this.pool || this.listenClient) return;
    const client = await this.pool.connect();
    this.listenClient = client;
    client.on('notification', (msg) => {
      if (msg.channel !== CHANNEL || !msg.payload) return;
      try {
        const event = JSON.parse(msg.payload) as AiccEvent;
        if (event.origin === this.origin) return; // already emitted locally
        this.emitter.emit('event', event);
      } catch (err) {
        this.logger.warn({ err }, 'invalid event notification');
      }
    });
    client.on('error', (err) => this.logger.error({ err }, 'event listener connection error'));
    await client.query(`LISTEN ${CHANNEL}`);
  }

  async close(): Promise<void> {
    if (this.listenClient) {
      try {
        await this.listenClient.query(`UNLISTEN ${CHANNEL}`);
      } catch {
        /* connection may already be gone */
      }
      this.listenClient.release();
      this.listenClient = null;
    }
    this.emitter.removeAllListeners();
  }
}
