import { MAX_BATCH_BYTES } from './limits.js';
import type { GatewayReason } from './reason.js';
import { clearTimer, setTimer, sleep } from './runtime.js';
import { type IdentityTokenCode, isIdentityTokenCode, type TOKEN_REQUIRED } from './token.js';
import type { MaqetinError } from './types.js';

/**
 * One call as it is sent: serialized once when it is queued, so the size that was checked is the size on the wire and a
 * caller who changes the object afterwards cannot change the event.
 */
export interface QueuedCall {
  json: string;
  bytes: number;
  /**
   * The user the call names. A batch holds one user's calls or anonymous calls only: the gateway checks the identity
   * token against every `userId`, and a held user batch must not hold anonymous calls back or drop them.
   */
  userId?: string;
  /** The identity token for `userId` when the call was made: used if the client has none for that user at send time. */
  token?: string;
}

/** The gateway's limit per `POST /v1/batch` (G2.1 `BATCH_MAX_ITEMS`). */
export const MAX_BATCH_ITEMS = 100;

export type SendResult =
  | { kind: 'ok' }
  | { kind: 'retry'; status?: number; retryAfterMs?: number; reason?: GatewayReason }
  | { kind: 'reject'; status: number; reason?: GatewayReason }
  /**
   * The batch's user needs an identity token (none yet, the gateway refused `token`, or it requires one and none was
   * sent): keep it until `hold` decides.
   */
  | { kind: 'hold'; ask: 'missing' | IdentityTokenCode | typeof TOKEN_REQUIRED; token?: string };

type Held = Extract<SendResult, { kind: 'hold' }>;

/** What becomes of a held batch now: sent again, dropped (with why), or kept until the next `woken()`. */
export type HoldDecision = { resend: true } | { drop: string } | 'wait';

/** `HTTP 401: unauthorized`, or the status alone when the gateway gave no reason. */
function answer(status: number, reason: GatewayReason | undefined): string {
  return reason?.error === undefined ? `HTTP ${status}` : `HTTP ${status}: ${reason.error}`;
}

/** A 401 is nearly always a mistyped, deleted or revoked key: say where to look. */
const PUBLIC_KEY_HINT = 'Check that the public key is right and active';

export interface QueueOptions {
  send(calls: readonly QueuedCall[]): Promise<SendResult>;
  /** Decides, synchronously, about a batch held for `userId`'s identity token. */
  decide(userId: string | undefined, held: Held): HoldDecision;
  /** Asks the host for a token. False when no request reached it (one is still pending, or nobody to ask). */
  ask(userId: string, held: Held): boolean;
  /** The host gave no first token for `userId` after every ask: its calls go without one from now on. */
  gaveUp(userId: string): void;
  /** Resolves on the next change that may end a hold (a token, a user, close). */
  woken(): Promise<void>;
  flushAt: number;
  flushIntervalMs: number;
  maxQueueSize: number;
  maxRetries: number;
  retryBaseMs: number;
  retryMaxMs: number;
  random(): number;
  onError(err: MaqetinError): void;
  /** Added to a 401 report: where to look. Default: the public key. */
  unauthorizedHint?: string;
  /** When the queue is full, drop the oldest call to make room (a server) instead of refusing the new one (a page). */
  dropOldest?: boolean;
  /** A batch is dropped once its retries have taken this long, whatever `maxRetries` says. */
  retryBudgetMs?: number;
  /** Told how many calls a batch held once the gateway accepted it. */
  onSent?(count: number): void;
}

/**
 * Batches calls (by count or after an interval) and sends one batch at a time, in order. A batch is retried on
 * 5xx, 429 and network errors with capped exponential backoff and full jitter, keeping its items (so their
 * `messageId`s); any other 4xx drops it. Every drop is reported through `onError`, never silent.
 */
export class EventQueue {
  readonly #o: QueueOptions;
  readonly #items: QueuedCall[] = [];
  #inFlight: Promise<void> | undefined;
  #timer: unknown;
  #closed = false;
  /** The batch being delivered, and whether `abandon()` gave it up (it is then reported once and never again). */
  #current: readonly QueuedCall[] | undefined;
  #abandoned = false;
  #holding: { userId: string | undefined; held: Held } | undefined;
  #heldSignal: { promise: Promise<void>; resolve: () => void } | undefined;

  constructor(options: QueueOptions) {
    const report = options.onError;
    this.#o = {
      ...options,
      flushAt: Math.max(1, Math.min(options.flushAt, MAX_BATCH_ITEMS)),
      // a throwing handler must not break delivery or surface as an unhandled rejection
      onError: (err) => {
        try {
          report(err);
        } catch {
          // ignored
        }
      },
    };
  }

  get size(): number {
    return this.#items.length;
  }

  push(item: QueuedCall): boolean {
    if (this.#closed) {
      this.#o.onError({ kind: 'closed', message: 'the client is closed', dropped: 1 });
      return false;
    }
    if (this.#items.length >= this.#o.maxQueueSize && this.#o.dropOldest) {
      this.#items.shift();
      this.#o.onError({
        kind: 'queue_full',
        message: `queue full (${this.#o.maxQueueSize} calls); the oldest call was dropped`,
        dropped: 1,
      });
    } else if (this.#items.length >= this.#o.maxQueueSize) {
      this.#o.onError({
        kind: 'queue_full',
        message: `queue full (${this.#o.maxQueueSize} calls)`,
        dropped: 1,
      });
      return false;
    }
    this.#items.push(item);
    if (this.#items.length >= this.#o.flushAt) this.#pump();
    else
      this.#timer ??= setTimer(() => {
        this.#timer = undefined;
        this.#pump();
      }, this.#o.flushIntervalMs);
    return true;
  }

  /**
   * Sends everything queued; resolves when the queue is empty and nothing is in flight, or when the batch at its head is
   * held for an identity token (it never waits for the host's token).
   */
  async flush(): Promise<void> {
    while ((this.#items.length > 0 || this.#inFlight) && !this.#stillHeld()) {
      if (!this.#inFlight) this.#pump();
      await Promise.race([this.#inFlight, this.#nextHold()]);
    }
  }

  /**
   * Refuses new calls and gives up everything not yet accepted: the queued calls and the batch in flight, reported once
   * (kind `closed`) unless `report` is false. The batch in flight may still reach the gateway, but is not retried, and a
   * batch held for an identity token is never sent. Returns how many were given up.
   */
  abandon(report = true): number {
    this.#closed = true;
    clearTimer(this.#timer);
    this.#timer = undefined;
    const inFlight = this.#current !== undefined && !this.#abandoned ? this.#current.length : 0;
    this.#abandoned = this.#current !== undefined;
    const dropped = this.#items.splice(0).length + inFlight;
    if (dropped > 0 && report)
      this.#o.onError({
        kind: 'closed',
        message:
          'the shutdown deadline passed before these calls were accepted; they may not have been sent',
        dropped,
      });
    return dropped;
  }

  /** Sends or drops everything, then refuses new calls. The owner makes every hold end first. */
  async close(): Promise<void> {
    while (this.#items.length > 0 || this.#inFlight) {
      if (!this.#inFlight) this.#pump();
      await this.#inFlight;
    }
    this.#closed = true;
    clearTimer(this.#timer);
    this.#timer = undefined;
  }

  #pump(): void {
    if (this.#inFlight || this.#items.length === 0) return;
    clearTimer(this.#timer);
    this.#timer = undefined;
    // at most MAX_BATCH_ITEMS calls and MAX_BATCH_BYTES bytes, and always at least one call
    let take = 0;
    let bytes = 0;
    const user = (this.#items[0] as QueuedCall).userId;
    while (take < this.#items.length && take < MAX_BATCH_ITEMS) {
      const next = this.#items[take] as QueuedCall;
      if (take > 0 && (bytes + next.bytes > MAX_BATCH_BYTES || next.userId !== user)) break;
      bytes += next.bytes;
      take += 1;
    }
    const batch = this.#items.splice(0, take);
    this.#inFlight = this.#deliver(batch).finally(() => {
      this.#inFlight = undefined;
      if (this.#items.length >= this.#o.flushAt) this.#pump();
      else if (this.#items.length > 0 && !this.#closed) {
        this.#timer ??= setTimer(() => {
          this.#timer = undefined;
          this.#pump();
        }, this.#o.flushIntervalMs);
      }
    });
  }

  async #deliver(batch: readonly QueuedCall[]): Promise<void> {
    this.#current = batch;
    this.#abandoned = false;
    try {
      await this.#attempt(batch);
    } finally {
      this.#current = undefined;
    }
  }

  async #attempt(batch: readonly QueuedCall[]): Promise<void> {
    let refusals = 0;
    const started = Date.now();
    for (let attempt = 0; ; attempt++) {
      let result: SendResult;
      try {
        result = await this.#o.send(batch);
      } catch {
        // a network error or a timeout: the request may or may not have arrived. Retrying the same calls is safe because
        // each keeps its messageId, which the gateway makes the eventId the consumers dedupe on: never mint a new one here
        result = { kind: 'retry' };
      }
      // given up by abandon(): already reported, so nothing more is said about it
      if (this.#abandoned) return;
      if (result.kind === 'ok') {
        this.#o.onSent?.(batch.length);
        return;
      }
      if (result.kind === 'hold') {
        // A refused token is retried with backoff and at most maxRetries times: a host that mints a token the gateway
        // always refuses (a wrong signing key) must not loop.
        if (isIdentityTokenCode(result.ask)) {
          refusals += 1;
          if (refusals > this.#o.maxRetries) {
            this.#o.onError({
              kind: 'identity',
              message: `the gateway refused the identity token ${refusals} times (last ${result.ask}); dropped`,
              status: 401,
              error: result.ask,
              dropped: batch.length,
            });
            return;
          }
          if (refusals > 1) await sleep(this.#backoff(refusals - 2));
          if (this.#abandoned) return;
        }
        const outcome = await this.#hold(batch, result);
        if (this.#abandoned) return;
        if ('drop' in outcome) {
          this.#o.onError({
            kind: 'identity',
            message: `a batch held for an identity token was dropped: ${outcome.drop}`,
            ...(result.ask === 'missing' ? {} : { status: 401, error: result.ask }),
            dropped: batch.length,
          });
          return;
        }
        attempt = -1;
        continue;
      }
      if (result.kind === 'reject') {
        this.#o.onError({
          kind: 'rejected',
          message: `the gateway rejected a batch (${answer(result.status, result.reason)}); not retried${result.status === 401 ? `. ${this.#o.unauthorizedHint ?? PUBLIC_KEY_HINT}` : ''}`,
          status: result.status,
          ...result.reason,
          dropped: batch.length,
        });
        return;
      }
      // Retry-After is honoured up to the cap: a huge value must not hold the one in-flight batch for hours (F9)
      const wait = Math.max(
        this.#backoff(attempt),
        Math.min(result.retryAfterMs ?? 0, this.#o.retryMaxMs),
      );
      const budget = this.#o.retryBudgetMs;
      if (
        attempt >= this.#o.maxRetries ||
        (budget !== undefined && Date.now() - started + wait > budget)
      ) {
        this.#o.onError({
          kind: 'retries_exhausted',
          message:
            result.status === undefined
              ? `a batch failed ${attempt + 1} times; dropped`
              : `a batch failed ${attempt + 1} times (last ${answer(result.status, result.reason)}); dropped`,
          ...(result.status === undefined ? {} : { status: result.status }),
          ...result.reason,
          dropped: batch.length,
        });
        return;
      }
      await sleep(wait);
      if (this.#abandoned) return;
    }
  }

  /** Capped exponential backoff with full jitter. */
  #backoff(attempt: number): number {
    const cap = Math.min(this.#o.retryMaxMs, this.#o.retryBaseMs * 2 ** attempt);
    return Math.floor(this.#o.random() * cap);
  }

  /**
   * Keeps the batch, in order, until the owner says to send it again or to drop it. The host is asked again with backoff
   * while no usable token comes (a failed, silent or repeated answer), and after maxRetries more asks the batch is
   * dropped and reported: a hold never lasts forever in silence.
   */
  async #hold(batch: readonly QueuedCall[], held: Held): Promise<Exclude<HoldDecision, 'wait'>> {
    const userId = batch[0]?.userId;
    let asks = 0;
    try {
      for (;;) {
        if (this.#abandoned) return { drop: 'it was abandoned' };
        const woken = this.#o.woken();
        const decision = this.#o.decide(userId, held);
        if (decision !== 'wait') return decision;
        this.#holding = { userId, held };
        this.#heldSignal?.resolve();
        this.#heldSignal = undefined;
        if (userId === undefined) return { drop: 'it names no user' };
        if (asks > this.#o.maxRetries) {
          // No first token: send without one and let the gateway decide, as with no callback.
          if (held.ask === 'missing') {
            this.#o.gaveUp(userId);
            return { resend: true };
          }
          return { drop: `no usable identity token came after ${asks} requests to the host` };
        }
        if (this.#o.ask(userId, held)) asks += 1;
        await Promise.race([woken, sleep(Math.max(this.#backoff(asks), this.#o.retryBaseMs))]);
      }
    } finally {
      this.#holding = undefined;
    }
  }

  /** True while the head batch is held and would still wait if asked now: `flush()` then returns. */
  #stillHeld(): boolean {
    const h = this.#holding;
    return h !== undefined && this.#o.decide(h.userId, h.held) === 'wait';
  }

  /** Resolves when a batch starts to wait for a token. */
  #nextHold(): Promise<void> {
    if (!this.#heldSignal) {
      let resolve: () => void = () => undefined;
      const promise = new Promise<void>((r) => {
        resolve = r;
      });
      this.#heldSignal = { promise, resolve };
    }
    return this.#heldSignal.promise;
  }
}
