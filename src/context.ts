import { campaignContext, pageContext } from './page.js';
import { g, uuid } from './runtime.js';
import type { Channel, EventContext } from './types.js';
import { SDK_NAME, SDK_VERSION } from './version.js';

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export const DEVICE_ID_KEY = 'maqetin.deviceId';
export const ANONYMOUS_ID_KEY = 'maqetin.anonymousId';
/** The identified user, kept so a page load does not turn their events anonymous. Removed by `reset()`. */
export const USER_ID_KEY = 'maqetin.userId';
/** The host's consent record: the one key the SDK may read and write before consent. */
export const CONSENT_KEY = 'maqetin.consent';
/** The touchpoint's click ids (the `mq_tp` value), and the value last sent, so they go once. */
export const TOUCHPOINT_KEY = 'maqetin.touchpoint';
export const TOUCHPOINT_SENT_KEY = 'maqetin.touchpointSent';

export function memoryStorage(): StorageLike {
  const m = new Map<string, string>();
  return {
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => void m.set(k, v),
    removeItem: (k) => void m.delete(k),
  };
}

/**
 * `localStorage` when the page may use it (it throws in some private modes), else undefined. The probe reads the consent
 * record, never an identifier.
 */
export function browserStorage(): StorageLike | undefined {
  try {
    const s = g.localStorage;
    if (!s) return undefined;
    s.getItem(CONSENT_KEY);
    return s;
  } catch {
    return undefined;
  }
}

/** An install-scoped id: generated once, kept in storage. Never an advertising id (IDFA, GAID). */
export function persistentId(storage: StorageLike, key: string): string {
  try {
    const existing = storage.getItem(key);
    if (existing && existing.length <= 64) return existing;
  } catch {
    // unreadable storage: a session-only id below
  }
  const id = uuid();
  try {
    storage.setItem(key, id);
  } catch {
    // unwritable storage: the id lasts this session
  }
  return id;
}

export function detectChannel(): Channel {
  return g.window !== undefined && g.document !== undefined ? 'web' : 'node';
}

/**
 * Scope §4.2: IANA `timezone`, `locale`, install-scoped `deviceId`, `library`, and on the web `userAgent`, the `page`
 * and the `campaign` of its URL. Nothing else. The shape is fixed because events are immutable.
 */
export function collectContext(
  storage: StorageLike,
  deviceId: string = persistentId(storage, DEVICE_ID_KEY),
): EventContext {
  const resolved = Intl.DateTimeFormat().resolvedOptions();
  const ctx: EventContext = {};
  if (typeof resolved.timeZone === 'string' && resolved.timeZone.length > 0)
    ctx.timezone = resolved.timeZone;
  const locale = g.navigator?.language ?? resolved.locale;
  if (locale) ctx.locale = locale.slice(0, 35);
  ctx.deviceId = deviceId;
  ctx.library = { name: SDK_NAME, version: SDK_VERSION };
  const ua = g.navigator?.userAgent;
  if (typeof ua === 'string' && ua.length > 0) ctx.userAgent = ua.slice(0, 512);
  const page = pageContext();
  if (page !== undefined) ctx.page = page;
  const campaign = campaignContext();
  if (campaign !== undefined) ctx.campaign = campaign;
  return ctx;
}
