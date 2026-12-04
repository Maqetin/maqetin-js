// The server half of the SDK: messages a backend sends with a secret key. A separate entry (`@maqetin/sdk-js/server`), so
// a web bundle that imports the SDK never holds this code, and a page can never be handed a secret key by it.
import { detectChannel } from '../context.js';
import { DEFAULT_API_ENDPOINT, DEFAULT_INGEST_ENDPOINT } from '../endpoints.js';
import { identifyProblem, isNonEmptyString, isPlainObject } from '../identify.js';
import { MAX_CALL_BYTES, withinUserIdLength } from '../limits.js';
import { count, timestampProblem, warnOnce } from '../options.js';
import { type SendResult as BatchResult, EventQueue, type QueuedCall } from '../queue.js';
import { readReason } from '../reason.js';
import {
  clearTimer,
  g,
  holdOpen,
  type SignalLike,
  setTimer,
  sleep,
  utf8Length,
  uuid,
  withTimeout,
} from '../runtime.js';
import { trackProblem } from '../track.js';
import type { MaqetinError } from '../types.js';
import { SDK_NAME, SDK_VERSION } from '../version.js';
import {
  absoluteUrl,
  type TouchpointCookies,
  type TouchpointOptions,
  type TouchpointRequest,
  type TouchpointResult,
  touchpointCookies,
} from './touchpoints.js';

export type {
  ClickIds,
  Landing,
  TouchpointOptions,
  TouchpointRequest,
  TouchpointResult,
} from './touchpoints.js';
export type { MaqetinError };
export { SDK_VERSION };

export interface ServerFetchResponseLike {
  status: number;
  headers: { get(name: string): string | null };
  json(): Promise<unknown>;
  /** The body as text. Read only when the ingestion gateway refuses a batch, for its reason. */
  text?(): Promise<string>;
}

export type ServerFetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal?: SignalLike },
) => Promise<ServerFetchResponseLike>;

export interface ServerOptions {
  /** A secret key (`mq_sec_…`). It stays on your server. */
  secretKey: string;
  /** The API gateway. Default `https://api.maqetin.com`. */
  endpoint?: string;
  fetch?: ServerFetchLike;
  /** Retries after the first try, on 5xx, 429 and network errors. Default 3 for messages, 5 for event batches. */
  maxRetries?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
  /**
   * Gives up on a request after this long and retries it under the same idempotency key or `messageId`s. Default
   * 15 000 ms for messages, 10 000 ms for event batches.
   */
  requestTimeoutMs?: number;
  /** The ingestion gateway, where `identify` and `track` go. Default `https://in.maqetin.com`. */
  eventsEndpoint?: string;
  /** Send a batch when this many events are queued (at most 100). Default 20. */
  flushAt?: number;
  /** Send whatever is queued this long after the first event. Default 5 000 ms. */
  flushIntervalMs?: number;
  /** Events queued at most. When full, the oldest is dropped and reported. Default 10 000. */
  maxQueueSize?: number;
  /** A batch is dropped once its retries have taken this long. Default 300 000 ms (5 minutes). */
  retryBudgetMs?: number;
  /**
   * Every event the SDK drops is reported here: background sending never throws. Default: one `console.warn` per kind
   * of failure.
   */
  onError?: (err: MaqetinError) => void;
}

/** What the server knows about the person's device, usually from the request. Nothing is collected for you. */
export interface ServerEventContext {
  /** The request's `User-Agent`. Cut to 512 characters. */
  userAgent?: string;
  /** A BCP 47 language tag, at most 35 characters. */
  locale?: string;
  /** An IANA time zone, at most 64 characters. */
  timezone?: string;
}

interface ServerEventBase {
  /** The event's id, at most 64 characters. The same id sent again is the same event. Made for you when absent. */
  messageId?: string;
  /** When it happened. Default: now. */
  timestamp?: Date;
  context?: ServerEventContext;
}

/** An `identify`: the person by your own id, and the traits to keep on their profile. */
export interface ServerIdentify extends ServerEventBase {
  userId: string;
  traits?: Record<string, unknown>;
  /** The visitor id the person had before they signed in, to link their earlier events. */
  anonymousId?: string;
}

/** A `track`: the person by `userId`, or a visitor by `anonymousId`, and what happened. */
export type ServerTrack = ServerEventBase & {
  event: string;
  properties?: Record<string, unknown>;
} & ({ userId: string; anonymousId?: string } | { userId?: undefined; anonymousId: string });

/** Events sent and dropped while a `flush()` or `shutdown()` ran. */
export interface FlushResult {
  flushed: number;
  dropped: number;
}

/** One email. `to` is a contact by your own user id, or an address with no contact. */
export interface EmailMessage {
  channel: 'email';
  templateId: string;
  to: { userId: string } | { email: string };
  /** `Name <local@domain>` or `local@domain`, on a verified sending domain of the workspace. */
  from: string;
  subject?: string;
  /** Merge data for the template, at most 16 KB as JSON. */
  data?: Record<string, unknown>;
}

/** A message by its channel. Email is the only channel today. */
export type OutboundMessage = EmailMessage;

export interface SendOptions {
  /** The same key on a retry is the same message, sent once. Made for you when absent, and kept across the SDK's own retries. */
  idempotencyKey?: string;
}

export interface SendResult {
  messageId: string;
  status: 'queued';
}

/** The API refused the message, or did not answer after the retries. `code` and `message` are the API's. */
export class MaqetinRequestError extends Error {
  override readonly name = 'MaqetinRequestError';
  constructor(
    readonly status: number | undefined,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const IDEMPOTENCY_KEY = /^[A-Za-z0-9_.:-]{1,100}$/;
const MAX_MESSAGE_ID = 64;
const CONTEXT_LIMITS = { locale: 35, timezone: 64 } as const;
const MAX_USER_AGENT = 512;
/** The caps the gateway puts on a page's `url`, `path` and `referrer`. */
const PAGE_CAP = { url: 768, path: 256, referrer: 512 } as const;

/** The campaign a `page.viewed` carries: the UTM parameters, and the click ids only under ad storage consent. */
function sentCampaign(tp: TouchpointCookies, nowMs: number): Record<string, unknown> | undefined {
  if (tp.campaign === undefined) return undefined;
  if (!tp.adAllowed || tp.clickIds === undefined) {
    const { clickIds: _dropped, ...utm } = tp.campaign;
    return Object.keys(utm).length === 0 ? undefined : utm;
  }
  return { ...tp.campaign, capturedAt: new Date(tp.capturedAtMs ?? nowMs).toISOString() };
}
const UNAUTHORIZED_HINT =
  'Check that the secret key is right, active and has the events:write scope';

/** A refused event call, as `trackImmediate` throws it. */
function invalid(message: string): MaqetinRequestError {
  return new MaqetinRequestError(undefined, 'VALIDATION_FAILED', message);
}

/**
 * Your server's half of Maqetin, with a secret key.
 *
 * - `messages.send(message)` sends a transactional message and awaits the API. A retry (5xx, 429, a network error)
 *   carries the same `Idempotency-Key`, so it is never a second mail; a 4xx is thrown at once.
 * - `identify` and `track` queue events for any person and return at once. Batches go to the ingestion gateway in the
 *   background, retried under the same `messageId`s; nothing thrown, every drop reported to `onError`. Call
 *   `await flush()` before a serverless handler returns and `await shutdown()` before the process exits.
 */
export class MaqetinServer {
  readonly messages: { send(message: OutboundMessage & SendOptions): Promise<SendResult> };
  /**
   * `fromRequest(request, options)` reads the click ids and UTM parameters of a landing request and answers the
   * first-party cookies to set (`mq_aid`, `mq_tp`, `_fbc`). `mq_aid` needs `consent.analytics` (`consent.adStorage`
   * when `analytics` is not given), `mq_tp` and `_fbc` need `consent.adStorage`; each is allowed when `granted`, or in an
   * `opt-out` jurisdiction unless `denied`. With `send: true` and analytics consent it also queues a `page.viewed` for
   * the visitor, with the click ids only under ad storage consent. Never throws.
   */
  readonly touchpoints: {
    fromRequest(request: TouchpointRequest, options?: TouchpointOptions): TouchpointResult;
  };
  readonly #key: string;
  readonly #endpoint: string;
  readonly #fetch: ServerFetchLike;
  readonly #maxRetries: number;
  readonly #baseMs: number;
  readonly #maxMs: number;
  readonly #timeoutMs: number;
  readonly #eventsEndpoint: string;
  readonly #eventsTimeoutMs: number;
  readonly #eventsMaxRetries: number;
  readonly #eventsMaxMs: number;
  readonly #budgetMs: number;
  readonly #onError: (err: MaqetinError) => void;
  readonly #queue: EventQueue;
  #sent = 0;
  #dropped = 0;
  #closed = false;

  constructor(options: ServerOptions) {
    if (typeof options.secretKey !== 'string' || !/^mq_sec_/.test(options.secretKey))
      throw new Error('maqetin-js/server needs a secret key (mq_sec_…)');
    // a secret key in a web page is a key anyone can read: this half of the SDK runs on a server only
    if (detectChannel() === 'web')
      throw new Error(
        'maqetin-js/server runs on a server only; a web page uses the publishable SDK',
      );
    const endpoint = options.endpoint ?? DEFAULT_API_ENDPOINT;
    if (typeof endpoint !== 'string' || !/^https?:\/\//.test(endpoint))
      throw new Error('maqetin-js/server needs an http(s) endpoint');
    const fetchImpl =
      options.fetch ?? (g.fetch?.bind(globalThis) as unknown as ServerFetchLike | undefined);
    if (!fetchImpl) throw new Error('maqetin-js/server needs fetch (pass options.fetch)');
    this.#key = options.secretKey;
    this.#endpoint = endpoint.replace(/\/+$/, '');
    this.#fetch = fetchImpl;
    this.#maxRetries = Math.max(0, options.maxRetries ?? 3);
    this.#baseMs = Math.max(0, options.retryBaseMs ?? 500);
    this.#maxMs = Math.max(0, options.retryMaxMs ?? 10_000);
    this.#timeoutMs = options.requestTimeoutMs ?? 15_000;
    if (!Number.isInteger(this.#timeoutMs) || this.#timeoutMs < 1)
      throw new Error('maqetin-js/server: requestTimeoutMs must be an integer >= 1');
    this.messages = { send: (message) => awaited(() => this.#send(message)) };
    this.touchpoints = { fromRequest: (request, options) => this.#fromRequest(request, options) };

    const eventsEndpoint = options.eventsEndpoint ?? DEFAULT_INGEST_ENDPOINT;
    if (typeof eventsEndpoint !== 'string' || !/^https?:\/\//.test(eventsEndpoint))
      throw new Error('maqetin-js/server needs an http(s) eventsEndpoint');
    this.#eventsEndpoint = eventsEndpoint.replace(/\/+$/, '');
    this.#eventsTimeoutMs = count('requestTimeoutMs', options.requestTimeoutMs, 10_000, 1);
    // lenient like the messages path, which has always clamped it: a NaN would otherwise retry until the budget ends
    this.#eventsMaxRetries =
      options.maxRetries === undefined || !Number.isFinite(options.maxRetries)
        ? 5
        : Math.max(0, Math.floor(options.maxRetries));
    this.#eventsMaxMs = options.retryMaxMs === undefined ? 30_000 : this.#maxMs;
    this.#budgetMs = count('retryBudgetMs', options.retryBudgetMs, 300_000, 0);
    this.#onError = options.onError ?? warnOnce();
    this.#queue = new EventQueue({
      send: (calls) => this.#sendEvents(calls),
      // a secret key needs no identity token, so a batch is never held
      decide: () => ({ drop: 'unexpected hold' }),
      ask: () => false,
      gaveUp: () => undefined,
      woken: () => new Promise<void>(() => undefined),
      flushAt: count('flushAt', options.flushAt, 20, 1),
      flushIntervalMs: count('flushIntervalMs', options.flushIntervalMs, 5_000, 0),
      maxQueueSize: count('maxQueueSize', options.maxQueueSize, 10_000, 1),
      maxRetries: this.#eventsMaxRetries,
      retryBaseMs: this.#baseMs,
      retryMaxMs: this.#eventsMaxMs,
      retryBudgetMs: this.#budgetMs,
      onSent: (n) => {
        this.#sent += n;
      },
      random: Math.random,
      dropOldest: true,
      unauthorizedHint: UNAUTHORIZED_HINT,
      onError: (err) => this.#report(err),
    });
  }

  /** Queues an `identify`. Returns false, and reports why, when the call is refused. Never throws. */
  identify(call: ServerIdentify): boolean {
    return this.#queueCall('identify', call);
  }

  /** Queues a `track`. Returns false, and reports why, when the call is refused. Never throws. */
  track(call: ServerTrack): boolean {
    return this.#queueCall('track', call);
  }

  /**
   * Sends one `track` now and awaits the gateway, for an event you must not lose. Retried like a batch under the same
   * `messageId`; a refusal, or a failure that outlasts the retries, is thrown as `MaqetinRequestError`.
   */
  trackImmediate(call: ServerTrack): Promise<void> {
    return awaited(() => this.#trackNow(call));
  }

  async #trackNow(call: ServerTrack): Promise<void> {
    if (this.#closed) throw new MaqetinRequestError(undefined, 'CLOSED', 'the client is shut down');
    const queued = this.#safeBuild('track', call);
    if (typeof queued === 'string') throw invalid(queued);
    const started = Date.now();
    let last: (MaqetinRequestError & { retryAfterMs?: number }) | undefined;
    for (let attempt = 0; attempt <= this.#eventsMaxRetries; attempt++) {
      if (attempt > 0) {
        const wait = backoff(attempt - 1, this.#baseMs, this.#eventsMaxMs, last?.retryAfterMs);
        if (Date.now() - started + wait > this.#budgetMs) break;
        await sleep(wait);
      }
      let result: BatchResult;
      try {
        result = await this.#sendEvents([queued]);
      } catch {
        last = new MaqetinRequestError(
          undefined,
          'NETWORK_ERROR',
          'the gateway could not be reached in time',
        );
        continue;
      }
      if (result.kind === 'ok') return;
      const status = 'status' in result ? result.status : undefined;
      const reason = 'reason' in result ? result.reason : undefined;
      const error = new MaqetinRequestError(
        status,
        reason?.error ?? 'UNEXPECTED_RESPONSE',
        `the gateway answered ${status}${reason?.error === undefined ? '' : `: ${reason.error}`}${status === 401 ? `. ${UNAUTHORIZED_HINT}` : ''}`,
      );
      if (result.kind !== 'retry') throw error;
      last = Object.assign(error, { retryAfterMs: result.retryAfterMs ?? 0 });
    }
    throw (
      last ??
      new MaqetinRequestError(undefined, 'NETWORK_ERROR', 'the gateway could not be reached')
    );
  }

  /**
   * Sends every queued event now, with what was sent and dropped meanwhile. A failing gateway can keep a batch retrying
   * for up to `retryBudgetMs`: pass `timeoutMs` to stop waiting sooner (sending goes on in the background).
   */
  flush(options: { timeoutMs?: number } = {}): Promise<FlushResult> {
    return awaited(async () => {
      const timeoutMs = lenientMs(options?.timeoutMs, undefined);
      const sent = this.#sent;
      const dropped = this.#dropped;
      await raceDeadline(this.#queue.flush(), timeoutMs);
      return { flushed: this.#sent - sent, dropped: this.#dropped - dropped };
    });
  }

  /**
   * Stops taking events, sends what is queued, and resolves within `timeoutMs` (default 10 000; keep it under your
   * platform's grace period). What is not accepted by the deadline, queued or in flight, is dropped and reported. Later
   * calls are refused. Never rejects.
   */
  shutdown(options: { timeoutMs?: number } = {}): Promise<FlushResult> {
    this.#closed = true;
    return awaited(async () => {
      const timeoutMs = lenientMs(options?.timeoutMs, 10_000) as number;
      const sent = this.#sent;
      const dropped = this.#dropped;
      const done = await raceDeadline(this.#queue.close(), timeoutMs);
      if (!done) this.#queue.abandon();
      return { flushed: this.#sent - sent, dropped: this.#dropped - dropped };
    });
  }

  #fromRequest(request: unknown, options: unknown): TouchpointResult {
    try {
      const req = request as TouchpointRequest;
      const opts = (
        typeof options === 'object' && options !== null ? options : {}
      ) as TouchpointOptions;
      const header = (name: string): string | null => {
        const v = req.headers.get(name);
        return typeof v === 'string' ? v : null;
      };
      const nowMs = Date.now();
      const tp = touchpointCookies({
        url: req.url,
        cookieHeader: header('cookie'),
        analytics: opts.consent?.analytics,
        adStorage: opts.consent?.adStorage,
        jurisdiction: opts.jurisdiction,
        domain: opts.domain,
        nowMs,
        newAnonymousId: uuid,
      });
      if (opts.send === true && tp.anonymousId !== undefined && tp.parsed !== undefined) {
        const page = tp.parsed.origin + tp.parsed.pathname;
        const referrer = absoluteUrl(header('referer'));
        const userAgent = header('user-agent');
        const campaign = sentCampaign(tp, nowMs);
        const queued = this.#safeBuild(
          'track',
          {
            anonymousId: tp.anonymousId,
            event: 'page.viewed',
            properties: {
              url: page.slice(0, PAGE_CAP.url),
              path: tp.parsed.pathname.slice(0, PAGE_CAP.path),
              ...(referrer === undefined
                ? {}
                : { referrer: (referrer.origin + referrer.pathname).slice(0, PAGE_CAP.referrer) }),
            },
            timestamp: new Date(nowMs),
            ...(userAgent === null ? {} : { context: { userAgent } }),
          },
          campaign === undefined ? undefined : { campaign },
        );
        if (typeof queued === 'string') this.#refuse(queued);
        else this.#enqueue(queued);
      }
      return {
        ...(tp.anonymousId === undefined ? {} : { anonymousId: tp.anonymousId }),
        ...(tp.clickIds === undefined ? {} : { clickIds: tp.clickIds }),
        ...(tp.campaign === undefined ? {} : { campaign: tp.campaign }),
        setCookies: tp.setCookies,
      };
    } catch {
      return { setCookies: [] };
    }
  }

  #queueCall(type: 'identify' | 'track', call: unknown): boolean {
    const queued = this.#safeBuild(type, call);
    return typeof queued === 'string' ? this.#refuse(queued) : this.#enqueue(queued);
  }

  /** `#build`, but a getter or a Proxy that throws is a refused call, never an exception. */
  #safeBuild(
    type: 'identify' | 'track',
    call: unknown,
    sdkContext?: Record<string, unknown>,
  ): QueuedCall | string {
    try {
      return this.#build(type, call, sdkContext);
    } catch {
      return `${type} could not be read (a property threw)`;
    }
  }

  /**
   * The call as it goes on the wire, serialized once, or why it is refused. `sdkContext` is context only the SDK itself
   * fills (the touchpoint's `campaign`); a caller's `context` never reaches it.
   */
  #build(
    type: 'identify' | 'track',
    call: unknown,
    sdkContext?: Record<string, unknown>,
  ): QueuedCall | string {
    if (!isPlainObject(call)) return `${type} needs an object`;
    const c = call as Record<string, unknown>;
    const traits = c.traits ?? {};
    const properties = c.properties ?? {};
    const anonymousId = c.anonymousId;
    const problem =
      (type === 'identify'
        ? identifyProblem(c.userId, traits)
        : (trackProblem(c.event, properties, c.userId) ??
          (c.userId === undefined && anonymousId === undefined
            ? 'track needs a userId or an anonymousId'
            : undefined))) ??
      (anonymousId !== undefined &&
      (!isNonEmptyString(anonymousId) || !withinUserIdLength(anonymousId))
        ? `${type} anonymousId must be 1 to 256 characters`
        : undefined) ??
      (c.messageId !== undefined &&
      (!isNonEmptyString(c.messageId) || (c.messageId as string).length > MAX_MESSAGE_ID)
        ? `${type} messageId must be 1 to ${MAX_MESSAGE_ID} characters`
        : undefined) ??
      timestampProblem(c.timestamp) ??
      (c.timestamp instanceof Date ? eventTimeProblem(c.timestamp) : undefined) ??
      (type === 'identify' && isPlainObject(traits) && traits.createdAt instanceof Date
        ? wireDateProblem(traits.createdAt, 'traits.createdAt')
        : undefined);
    if (problem) return problem;
    const context = serverContext(c.context);
    if (typeof context === 'string') return `${type} ${context}`;
    const item = {
      type,
      messageId: (c.messageId as string | undefined) ?? uuid(),
      ...(c.userId === undefined ? {} : { userId: c.userId }),
      ...(anonymousId === undefined ? {} : { anonymousId }),
      ...(type === 'identify' ? { traits } : { event: c.event, properties }),
      timestamp: ((c.timestamp as Date | undefined) ?? new Date()).toISOString(),
      channel: 'node',
      context: sdkContext === undefined ? context : { ...context, ...sdkContext },
    };
    let json: string;
    try {
      json = JSON.stringify(item);
    } catch {
      return `${type} has a value JSON cannot hold (a cycle or a BigInt)`;
    }
    const bytes = utf8Length(json);
    if (bytes > MAX_CALL_BYTES) return `${type} is ${bytes} bytes as JSON, over ${MAX_CALL_BYTES}`;
    // a toJSON can turn traits or properties into a non-object, which the gateway refuses for the whole batch
    const sent = JSON.parse(json) as Record<string, unknown>;
    const body = type === 'identify' ? sent.traits : sent.properties;
    if (!isPlainObject(body))
      return `${type} ${type === 'identify' ? 'traits' : 'properties'} must stay an object as JSON`;
    // no userId on the queued call: a secret key needs no token, so one batch may hold many people
    return { json, bytes };
  }

  #enqueue(call: QueuedCall): boolean {
    if (this.#closed) {
      this.#report({ kind: 'closed', message: 'the client is shut down', dropped: 1 });
      return false;
    }
    return this.#queue.push(call);
  }

  #refuse(message: string): false {
    this.#report({ kind: 'invalid_call', message, dropped: 1 });
    return false;
  }

  #report(err: MaqetinError): void {
    this.#dropped += err.dropped;
    try {
      this.#onError(err);
    } catch {
      // a throwing handler must not break the queue
    }
  }

  /** One `POST /v1/batch` with the secret key. Throws on a network error or a timeout; the caller retries. */
  async #sendEvents(calls: readonly QueuedCall[]): Promise<BatchResult> {
    const body = `{"batch":[${calls.map((c) => c.json).join(',')}],"sentAt":${JSON.stringify(new Date().toISOString())}}`;
    const res = await withTimeout(this.#eventsTimeoutMs, (signal) =>
      this.#fetch(`${this.#eventsEndpoint}/v1/batch`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.#key}`,
          'user-agent': `${SDK_NAME}/${SDK_VERSION}`,
        },
        body,
        ...(signal === undefined ? {} : { signal }),
      }),
    );
    if (res.status >= 200 && res.status < 300) {
      return { kind: 'ok' };
    }
    const reason = await withTimeout(this.#eventsTimeoutMs, () =>
      readReason(res, [this.#key]),
    ).catch((): { error?: string; at?: string[] } => ({}));
    if (res.status === 429 || res.status >= 500) {
      const after = retryAfterMs(res.headers.get('retry-after'));
      return {
        kind: 'retry',
        status: res.status,
        reason,
        ...(after > 0 ? { retryAfterMs: after } : {}),
      };
    }
    return { kind: 'reject', status: res.status, reason };
  }

  async #send({ idempotencyKey, ...message }: OutboundMessage & SendOptions): Promise<SendResult> {
    const key = idempotencyKey ?? uuid();
    if (!IDEMPOTENCY_KEY.test(key))
      throw new MaqetinRequestError(
        undefined,
        'VALIDATION_FAILED',
        'idempotencyKey: letters, digits, _ . : -, at most 100',
      );
    const body = JSON.stringify(message);
    let last: (MaqetinRequestError & { retryAfterMs?: number }) | undefined;
    for (let attempt = 0; attempt <= this.#maxRetries; attempt++) {
      if (attempt > 0)
        await sleep(backoff(attempt - 1, this.#baseMs, this.#maxMs, last?.retryAfterMs));
      let res: ServerFetchResponseLike;
      try {
        res = await withTimeout(this.#timeoutMs, (signal) =>
          this.#fetch(`${this.#endpoint}/v1/public/messages`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${this.#key}`,
              'idempotency-key': key,
              'user-agent': `${SDK_NAME}/${SDK_VERSION}`,
            },
            body,
            ...(signal === undefined ? {} : { signal }),
          }),
        );
      } catch {
        // a network error or a timeout: the request may have arrived, so the retry keeps the same idempotency key and
        // the API sends the message once; never mint a new key here
        last = new MaqetinRequestError(
          undefined,
          'NETWORK_ERROR',
          'the API could not be reached in time',
        );
        continue;
      }
      const answer = (await res.json().catch(() => undefined)) as Envelope | undefined;
      if (res.status === 202 && answer?.data !== undefined) return answer.data;
      const error = new MaqetinRequestError(
        res.status,
        answer?.error?.code ?? 'UNEXPECTED_RESPONSE',
        answer?.error?.message ?? `the API answered ${res.status}`,
      );
      if (res.status !== 429 && res.status < 500) throw error;
      last = Object.assign(error, { retryAfterMs: retryAfterMs(res.headers.get('retry-after')) });
    }
    throw (
      last ?? new MaqetinRequestError(undefined, 'NETWORK_ERROR', 'the API could not be reached')
    );
  }
}

interface Envelope {
  data?: SendResult;
  error?: { code?: string; message?: string };
}

/**
 * The gateway refuses a whole batch that holds an event more than 366 days before its `sentAt`. Refused here at 365, so
 * an event that waits in the queue or through retries cannot cross that line.
 */
const MAX_EVENT_AGE_MS = 365 * 24 * 60 * 60 * 1000;

/** A date the wire's `date-time` format can hold: years 0000 to 9999. */
function wireDateProblem(at: Date, name: string): string | undefined {
  const year = at.getUTCFullYear();
  return Number.isNaN(at.getTime()) || year < 0 || year > 9999
    ? `${name} must be a valid date between the years 0 and 9999`
    : undefined;
}

function eventTimeProblem(at: Date): string | undefined {
  return (
    wireDateProblem(at, 'timestamp') ??
    (Date.now() - at.getTime() > MAX_EVENT_AGE_MS
      ? 'timestamp is more than 365 days ago; the gateway refuses events that old'
      : undefined)
  );
}

/** Capped exponential backoff with full jitter, and never sooner than the server's `Retry-After` (up to the cap). */
function backoff(retry: number, baseMs: number, maxMs: number, retryAfter = 0): number {
  const cap = Math.min(maxMs, baseMs * 2 ** retry);
  return Math.max(Math.floor(Math.random() * cap), Math.min(retryAfter, maxMs));
}

/** Runs awaited work with the process held open, so an unref'd retry wait cannot let Node exit under it. */
async function awaited<T>(work: () => Promise<T>): Promise<T> {
  const release = holdOpen();
  try {
    return await work();
  } finally {
    release();
  }
}

/** A deadline in ms from an option: a bad value falls back, it never throws. `undefined` fallback means no deadline. */
function lenientMs(value: unknown, fallback: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : fallback;
}

/** True when `work` finished before the deadline; with no deadline, waits for it. */
async function raceDeadline(work: Promise<void>, timeoutMs: number | undefined): Promise<boolean> {
  if (timeoutMs === undefined) {
    await work;
    return true;
  }
  let timer: unknown;
  const deadline = new Promise<false>((resolve) => {
    timer = setTimer(() => resolve(false), timeoutMs);
  });
  try {
    return await Promise.race([work.then(() => true as const), deadline]);
  } finally {
    clearTimer(timer);
  }
}

/** The context as sent: the given fields within the gateway's limits, and the SDK's name and version. */
function serverContext(value: unknown): Record<string, unknown> | string {
  const library = { name: SDK_NAME, version: SDK_VERSION };
  if (value === undefined) return { library };
  if (!isPlainObject(value)) return 'context must be an object';
  const out: Record<string, unknown> = {};
  for (const [name, max] of Object.entries(CONTEXT_LIMITS)) {
    const v = value[name];
    if (v === undefined) continue;
    if (typeof v !== 'string' || v.length === 0 || v.length > max)
      return `context.${name} must be 1 to ${max} characters`;
    out[name] = v;
  }
  if (value.userAgent !== undefined) {
    if (typeof value.userAgent !== 'string') return 'context.userAgent must be a string';
    // a raw request header can be longer than the gateway takes: cut it, by code point, rather than lose the event
    out.userAgent = Array.from(value.userAgent).slice(0, MAX_USER_AGENT).join('');
  }
  return { ...out, library };
}

function retryAfterMs(value: string | null): number {
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0;
}
