/** Same shape as the G2.1 wire schemas (`identify.wire.json`, `track.wire.json`, `batch.wire.json`). */
export type Channel = 'web' | 'node';

/** The page a web event is made on: `url` and `referrer` never hold a query string or a fragment. */
export interface PageContext {
  url?: string;
  path?: string;
  referrer?: string;
  title?: string;
}

/** The UTM parameters of the page's URL. */
export interface CampaignContext {
  source?: string;
  medium?: string;
  name?: string;
  term?: string;
  content?: string;
}

export interface EventContext {
  timezone?: string;
  locale?: string;
  deviceId?: string;
  library?: { name: string; version: string };
  userAgent?: string;
  page?: PageContext;
  campaign?: CampaignContext;
}

interface BaseItem {
  messageId: string;
  anonymousId: string;
  timestamp: string;
  channel: Channel;
  context?: EventContext;
}

export interface IdentifyItem extends BaseItem {
  type: 'identify';
  userId: string;
  traits: Record<string, unknown>;
}

export interface TrackItem extends BaseItem {
  type: 'track';
  /** Absent for a track before identify: the event is then about the `anonymousId` alone. */
  userId?: string;
  event: string;
  properties: Record<string, unknown>;
}

export type QueueItem = IdentifyItem | TrackItem;

/** Everything the SDK drops is reported here: it never drops silently. */
export interface MaqetinError {
  /**
   * `identity`: calls held for an identity token that could no longer come (`reset()`, another user, `close()`), whose
   * token the gateway kept refusing, or that the gateway refused for having none (`token_required`). When the gateway
   * refused them, `status` is 401 and `error` its code.
   */
  kind: 'rejected' | 'retries_exhausted' | 'queue_full' | 'invalid_call' | 'closed' | 'identity';
  message: string;
  /** HTTP status, when the gateway answered. */
  status?: number;
  /**
   * The gateway's reason, when it gave one: `unauthorized`, `invalid payload`, `rate limited`, `unavailable`..., or an
   * identity token code (`token_expired`, `token_required`...).
   */
  error?: string;
  /** Where in the batch the gateway found the problem (for `invalid payload` and `event too large`). */
  at?: string[];
  /** How many calls were dropped. */
  dropped: number;
}

/** Why the SDK asks the host for an identity token: it is about to expire, there is none, or the gateway refused it. */
export type IdentityTokenReason =
  | 'expiring'
  | 'missing'
  | 'token_expired'
  | 'invalid_signature'
  | 'sub_mismatch'
  | 'no_matching_key'
  | 'exp_required';

export interface IdentityTokenRequest {
  userId: string;
  reason: IdentityTokenReason;
}
