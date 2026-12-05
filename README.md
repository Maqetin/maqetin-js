# @maqetin/sdk-js

One package, two entries:

| Entry | Runs in | Key | Does |
|---|---|---|---|
| `@maqetin/sdk-js` | Browser, or a Node process that acts for one person | Public key (`mq_live_…`) | `identify`, `track` (data in) |
| `@maqetin/sdk-js/server` | Node only | Secret key (`mq_sec_…`) | `identify`, `track` for any person (data in); `messages.send` (transactional messages out) |

Both entries are the same version. A web bundle that imports the main entry never contains the server entry.

## Install

```sh
npm install @maqetin/sdk-js
```

Node 22.12 or later (`engines`). Both entries are ES modules. A CommonJS project loads them with `require()`; Node supports that from 22.12.

## Browser: data in

This client keeps one person at a time: the one `identify` named last, with their identity token. That suits a web page, or a Node process that acts for one person (a CLI, an Electron main process). A server that handles many people uses [Server: data in](#server-data-in) instead: a `track` with `{ userId }` for anyone else goes without a token, and a workspace in `required` mode refuses it with `401 token_required`.

```ts
import { MaqetinClient } from '@maqetin/sdk-js';

const mq = new MaqetinClient({ publicKey: 'mq_live_…' });

// Nothing but the consent record is stored, read or sent until the visitor consents. Call this from your consent tool's callback.
mq.setConsent({ analytics: 'granted' });

mq.identify('u_42', { email: 'ada@example.com', firstName: 'Ada' });
mq.track('checkout.completed', { total: 12.5 });
```

Where the law lets you collect until the visitor objects, start with `consentMode: 'optOut'` instead and call `mq.optOut()` when they do. Without either, the client sends nothing ([Consent](#consent)).

> **Required: call `reset()` when a user logs out.**
>
> ```ts
> async function logout() {
>   await signOut();
>   mq.reset();
> }
> ```
>
> The SDK keeps the identified user in the browser's storage, so the user stays identified after a page load. It also keeps the anonymous id that the user's earlier visits are linked to. `reset()` forgets the user and starts a new anonymous id. On a web page it first sends a `detach` item for this browser that names the previous user. If your site does not call it, the next person who uses the same browser is tracked as the previous user: their events go on the previous user's profile, and can start journeys that email the previous user.

The client refuses a secret key. Calls are batched to `https://in.maqetin.com/v1/batch` and retried on 5xx, 429 and network errors. Set `endpoint` to use another host, or to send through your own domain ([Send from your own domain](#send-from-your-own-domain)).

- **The identified user is kept.** `identify` stores the user id with the anonymous id, so the user stays identified after a page load. `reset()` (logout) forgets the user and starts a new anonymous id; see the box above.
- **A request that does not answer is given up** after `requestTimeoutMs` (default 10 s) and sent again with the same message ids, so an event is stored once.
- **One bad call never costs its batch.** A call is refused alone, and reported to `onError`, when it holds a value JSON cannot hold (a cycle, a `BigInt`), when it is over 32 KiB as JSON, when a typed trait has the wrong type (`phone`, `firstName`, `lastName`, `plan`, `country` are strings; `createdAt` is a `Date` or an ISO date-time in UTC), or when `timestamp` is not a valid `Date`. Batches stay under 100 calls and about 480 KB.
- **A call is fixed when you make it.** Changing the `properties` object after `track` does not change the event.
- **Queued calls are sent when the page closes or goes to the background** (`pagehide` and `visibilitychange`).

### Consent

The client starts in `consentMode: 'required'`: until `analytics` is granted it stores no id, reads no cookie and no query string, and queues and sends nothing. It reads one thing before consent: its own consent record (`maqetin.consent`). In `consentMode: 'optOut'` it collects until `analytics` is denied; use it only where the law allows.

**Where consent comes from.** Maqetin shows no consent banner. Your consent tool (the banner or consent platform your site already runs) asks the visitor, and your page passes the answer to the SDK in one of three ways:

1. From the tool's change callback, whenever the visitor answers or changes their mind: `setConsent`, below.
2. At start, when the page already knows the answer: the `consent` option.
3. On later visits, from the SDK's own record: after the first answer the SDK keeps it in `maqetin.consent`, so the next page load collects without waiting for the tool.

```ts
// onConsentChange and choice stand for your consent tool's own callback and answer
onConsentChange((choice) => {
  mq.setConsent({
    analytics: choice.analytics ? 'granted' : 'denied',
    adStorage: choice.advertising ? 'granted' : 'denied',
  });
});
```

If you forget this wiring, the client sends nothing. It reports each call it refuses to `onError` with kind `consent`, or with one console warning when you pass no `onError`.

```ts
const mq = new MaqetinClient({
  publicKey: 'mq_live_…',
  consent: { analytics: 'granted' }, // what your consent tool holds now, if you have it at start
});

mq.setConsent({ analytics: 'granted', adStorage: 'denied', v: 3 }); // v: the version of your consent text
mq.optIn();  // setConsent({ analytics: 'granted' })
mq.optOut(); // setConsent({ analytics: 'denied' })
```

- **Purposes.** `analytics`, `adStorage`, `adUserData`, `adPersonalization` and `push`, each `granted`, `denied` or `unset`. A purpose you leave out keeps its value. `unset` counts as `denied` in `required` mode and as allowed in `optOut` mode. The SDK keeps the record in `maqetin.consent` and merges the `consent` option over it at start; a start whose consent no longer allows what the last visit's did deletes the stored ids. So does an explicit denial (`analytics` denied, or child-directed) at start or later, even of ids an older version kept before it asked for consent. A visitor who never decided keeps them.
- **What each one gates.** `analytics`: everything. `adStorage`: the click ids of the landing URL (`gclid`, `fbclid`, `msclkid` and the others) and `userAgentData`. The other three only travel in the snapshot, for the server to respect.
- **Every event carries the snapshot** in `context.consent`: the five purposes, `gpc`, `childDirected`, `v` and `ts`: when the answer was given. A new answer, through `setConsent` or the `consent` option, gets the time it reached the SDK; the same answer again (a consent tool that calls back on every page load) keeps its first time, so Maqetin keeps one consent record per answer. It goes even with `disableAutoCollection: true`.
- **A grant** reads the ids from the device (or makes new ones), and sends the view of the current page when page views are on.
- **A withdrawal** (`analytics` denied, `optOut()`, or `setChildDirected(true)`) drops the calls not yet sent, reported once to `onError`, forgets the user and the identity token, and deletes the stored ids, the touchpoint and the `mq_aid` and `mq_tp` cookies. It keeps the consent record. `_fbc` goes only when `adStorage` is denied (or by `wipeLocalData()`): an ad platform's own script may have set it under its own grant. The next grant starts a new anonymous id.
- **Calls without consent** (`identify`, `track`, `page`, `setIdentityToken`) return `false` and are reported to `onError` with kind `consent`. The automatic page view is dropped without a report.
- **`childDirected: true`** (or `setChildDirected(true)`) for a child-directed site or audience: the SDK stores no id and sends nothing, whatever the consent. Every event must name a person, so there is nothing it could send. Pass it at every start: it is not stored.
- **`wipeLocalData()`** deletes everything the SDK keeps on the device: the queued calls, the ids, the touchpoint, the cookies and the consent record. Consent is `unset` again.
- **`reset()`** on a web page sends a `device` item with `action: 'detach'` for this browser, naming the previous user, before it forgets them.
- **Global Privacy Control** is reported, not obeyed. The SDK reads `navigator.globalPrivacyControl` into `context.consent.gpc`. The signal covers sale, sharing and targeted advertising, not a site's own messaging analytics, so the SDK keeps collecting.

### When a batch is dropped

Every dropped call is reported to `onError`, with the HTTP `status`, the gateway's `error`, and for a payload problem `at` (where in the batch). With no `onError`, the SDK writes one `console.warn` per kind of failure (its kind and status), so a wrong key shows once, not once per batch.

```ts
const mq = new MaqetinClient({
  publicKey: 'mq_live_…',
  onError: (err) => console.warn(err.kind, err.status, err.error, err.at),
});
```

| Answer | What it means | What the SDK does |
|---|---|---|
| `401` | No active key: mistyped, deleted, revoked, or a proxy that drops `Authorization` | Drops the batch and reports it. Check that the public key is right and active |
| `401` with `token_expired`, `invalid_signature`, `sub_mismatch`, `no_matching_key` or `exp_required` | The user's identity token was refused | Keeps the batch and asks for a new token; with no `onIdentityTokenExpiring`, drops and reports it ([Identity token](#identity-token)) |
| `401` with `token_required` | Your workspace requires an identity token and the batch named a user without one | Drops and reports it (kind `identity`), unless a token for that user was set meanwhile: then sends it again ([Identity token](#identity-token)) |
| `400` | A call the gateway does not accept; `at` says where | Drops the batch and reports it |
| `413` | One event or the whole body is too large | Drops the batch and reports it |
| `429` | Rate limited | Retries with backoff, waiting for `Retry-After`; after `maxRetries` drops and reports it |
| `5xx` | The gateway is down or failing | Retries with backoff; after `maxRetries` drops and reports it |
| Network error or timeout | No answer | Retries with the same message ids; after `maxRetries` drops and reports it |

No message the SDK reports or writes holds the key or the identity token: reason text that holds either is dropped.

### Identity token

The public key is in your page, so anyone can send calls that name any user id. When identity verification is on for your workspace, the gateway accepts a call that names a user only with a short-lived token your server signs for that user (a JWT, ES256, whose `sub` is the user id). Your server makes the token; the page passes it on:

```ts
const mq = new MaqetinClient({
  publicKey: 'mq_live_…',
  // Asked before the token expires, when there is none (after a page load), and when the gateway refused it.
  onIdentityTokenExpiring: async ({ userId, reason }) => {
    const res = await fetch('/api/maqetin-token');
    return res.text();
  },
});

mq.identify('u_42', { email: 'ada@example.com' }, { token: tokenFromYourServer });
mq.setIdentityToken(newToken); // or give a new token yourself at any time
```

- The token is sent in the `Maqetin-Identity-Token` header with every batch that names its user, never in the events. A batch holds one user's calls, or anonymous calls only.
- A call keeps the token it was made with, so a call made just before `reset()` or `identify` of another user still goes with it. A `track` with `options.userId` for another user goes without a token.
- The SDK keeps the token in memory only. After a page load it has the user but no token: with `onIdentityTokenExpiring` set, it asks for one before it sends that user's calls.
- It asks 60 seconds before `exp` (or at half the time left, for a shorter token). Return the token, a promise of it, or nothing and call `setIdentityToken` later. It asks once at a time per user; an answer that has not come within `requestTimeoutMs` no longer blocks the next ask.
- A batch the gateway refused for its token is kept, in order, and sent again with the same message ids once a different token for that user arrives. The calls behind it wait too. Giving the same token again changes nothing. While no usable token comes, the SDK asks again with backoff.
- Calls waiting for their user's first token are sent without one, as with no callback, when the host gave none after the first ask and `maxRetries` more (later calls for that user then go at once until a token comes), when their user is gone (`reset()`, or `identify` of another user), or on `close()`. The gateway then decides.
- Calls whose token the gateway refused are dropped and reported to `onError` (kind `identity`) when it refuses `maxRetries` more tokens in a row, when the host gave no new token after the first ask and `maxRetries` more, when their user is gone, or on `close()`. With no `onIdentityTokenExpiring`, a refused token drops its batch at once.
- `flush()` does not wait for the host: it returns when only calls waiting for a token are left. A refused token is sent again with backoff, as a 5xx is, and `flush()` waits for that.
- `identify` with a token for another user, or a value that is not a JWT with `sub` and `exp`, is refused and reported. `reset()` forgets the token, and so does `identify` of another user without one.
- With no token and no `onIdentityTokenExpiring`, calls go as before, without the header.
- If your workspace requires a token, the gateway refuses a call that names a user and has none (`401 token_required`). The SDK then drops it and reports it to `onError` (kind `identity`, `error: 'token_required'`) at once, without asking the host again. A call goes without a token only when the SDK had none to give: no callback, the host gave none, its user is gone, `close()`, or a `track` for another user. If a token for that user was set meanwhile, the SDK sends the call again with it instead.

### Page views

The client sends a page view (`page.viewed`) when it starts (or, before consent, when consent comes) and when a single-page app moves to a new path (`pushState`, `replaceState`, back and forward). A change of the query string or the fragment alone is not a new page. Set `autoPageViews: false` to send them yourself:

```ts
mq.page();                        // the current page
mq.page({ section: 'pricing' });  // with your own properties
```

The page (`path`, `url`, `title`, `referrer`) is in the event's properties, so a journey can start on a path. Your properties never replace those four.

Two things to know: the first view is sent when the client starts, so if you load the SDK in `<head>` its `title` can be empty; and `referrer` is the page the visitor came from when the site loaded, not the previous route of a single-page app (the browser does not change it).

### What the SDK collects

Tell your users about these fields in your privacy notice. Set `disableAutoCollection: true` to leave them out of `context`. Three still go out: `anonymousId`, which every call carries, the page, which page views carry in their properties until you set `autoPageViews: false`, and the consent snapshot.

| Field | What it holds |
|---|---|
| `timezone`, `locale` | The browser's IANA time zone and language |
| `deviceId`, `anonymousId` | Random ids the SDK makes and keeps in the browser's storage. Never an advertising id |
| `userAgent` | The browser's user-agent string |
| `page.url`, `page.path`, `page.referrer` | The address of the page and of the page before it, **without the query string or the fragment** (they can hold tokens, reset links and email addresses) |
| `page.title` | The page title as your page sets it. If your titles hold a name, so does this field |
| `campaign` | The `utm_source`, `utm_medium`, `utm_campaign`, `utm_term` and `utm_content` of the address. Sent once per page load, like the click ids: on the first `track` (or page view) while the address has them, never on an `identify`, and not again on a reload of a landing whose click ids were already sent. Each touchpoint Maqetin records comes from one such event, so a visitor who signs up on the landing page itself still makes one touchpoint |
| `campaign.clickIds`, `campaign.capturedAt` | With `adStorage` consent: the ad click ids of the landing address (`gclid`, `fbclid`, `msclkid` and the others) and when they were captured. Sent once per touchpoint, on the first `track` (or page view) after it, never on an `identify`, and kept for 90 days at most |
| `consent` | The consent snapshot: the five purposes, `gpc`, `childDirected`, and the text version `v` and time `ts` you gave |
| `userAgentData` | With `adStorage` consent, where the browser has it: the browser `brands`, `mobile` and `platform` (low-entropy client hints only) |

### What the SDK reads and writes on the device

Every read and write the client makes on the visitor's device, with the version that started it. None of them asks the browser for a permission. The server entry runs in Node and touches no visitor's device. Each release's README holds the table for that version.

Before `analytics` consent (in `required` mode, or after a withdrawal) the client reads and writes only `maqetin.consent`. Every other row below waits for consent, except the deletions a withdrawal, an explicit denial and `wipeLocalData()` make.

| Since | What | Read or write | When | Why | How to stop it |
|---|---|---|---|---|---|
| 0.5.0 | `localStorage` key `maqetin.consent` | Read, write and remove | Read when the client starts, also to learn whether the page may use storage; written by `setConsent`, `optIn` and `optOut`; removed by `wipeLocalData()` | Keeps the visitor's consent answer and the version of your consent text | `storage: memoryStorage()`: the answer lasts until the page closes |
| 0.1.0 | `localStorage` key `maqetin.anonymousId` | Read, write and remove | When consent is there (at start, or when it comes); written again by `reset()`; removed on withdrawal and by `wipeLocalData()` | Links a visitor's events before and after they sign in | `storage: memoryStorage()`: the id lasts until the page closes |
| 0.5.0 | Cookie `mq_aid` (first-party, 395 days, `SameSite=Lax`, `Secure` on https, `Domain` from `cookieDomain`) | Read, write and remove | Read when consent is there; written when it does not already hold the anonymous id, and by `reset()`; expired before each write, on withdrawal, on an explicit denial and by `wipeLocalData()`, in every scope (host-only, the host and each parent domain, `cookieDomain`) | The anonymous id. A `mq_aid` your server set wins over `localStorage` and is never rewritten: Safari keeps a server-set cookie longer than script storage | `storage: memoryStorage()` (any `storage` you pass turns the cookies off) |
| 0.1.0 | `localStorage` key `maqetin.userId` | Read, write and remove | Read when consent is there, written by `identify`, removed by `reset()`, on withdrawal and by `wipeLocalData()` | Keeps the visitor identified after a page load | `storage: memoryStorage()`: the visitor is identified on that page only |
| 0.1.0 | `localStorage` key `maqetin.deviceId` | Read, write and remove | Read with the first call after consent (and by `reset()`), written the first time; removed on withdrawal and by `wipeLocalData()` | `context.deviceId` and the `detach` of `reset()`: tells one browser of a person from another | `disableAutoCollection: true` (`reset()` on a web page still reads it); `storage: memoryStorage()` |
| 0.5.0 | `localStorage` key `maqetin.touchpoint` | Read, write and remove | With `adStorage` consent: when consent is there; removed when it is older than 90 days, when `adStorage` or `analytics` is withdrawn, and by `wipeLocalData()` | The click ids of the touchpoint and when they were captured | No `adStorage` consent, or `disableAutoCollection: true` |
| 0.5.0 | Cookie `mq_tp` (first-party, 90 days from the capture, same attributes as `mq_aid`) | Read, write and remove | With `adStorage` consent: read when consent is there; written when it does not hold the click ids of the touchpoint; expired as `mq_aid` is, and when `adStorage` is withdrawn | The click ids of the touchpoint. A `mq_tp` your server set is used on a page without click ids, and is never rewritten while it holds them | No `adStorage` consent, `disableAutoCollection: true`, or a `storage` you pass |
| 0.5.0 | Cookie `_fbc` (Meta's click cookie, set by the server helper or Meta's own script) | Remove | Expired, without being read, in the scopes `mq_aid` is: when `adStorage` is denied (at start or by a consent call), and by `wipeLocalData()` | The web SDK never reads or writes it; an ad storage denial deletes it. An `analytics` answer alone leaves it | A `storage` you pass |
| 0.5.0 | `localStorage` key `maqetin.touchpointSent` | Read, write and remove | With `adStorage` consent, with each call while a touchpoint is kept; written when its click ids are sent | Sends the click ids once per touchpoint, not with every event | As `maqetin.touchpoint` |
| 0.1.0 | Time zone (`Intl.DateTimeFormat().resolvedOptions().timeZone`) | Read | With each call | `context.timezone`, kept on the person's profile | `disableAutoCollection: true` |
| 0.1.0 | Language (`navigator.language`) | Read | With each call | `context.locale`, kept on the person's profile | `disableAutoCollection: true` |
| 0.1.0 | User agent (`navigator.userAgent`) | Read | With each call | `context.userAgent` | `disableAutoCollection: true` |
| 0.1.0 | Page address (`location.href`) | Read | With each call, and with each page view | `context.page`, `context.campaign` and the page view's properties. The query string and the fragment are dropped; only the `utm_*` values are taken from the query, and the click ids with `adStorage` consent (0.5.0) | `disableAutoCollection: true`, `autoPageViews: false`, and no `page()` call |
| 0.5.0 | Page host and scheme (`location.hostname`, `location.protocol`) | Read | When a cookie is written or expired, so also by the deletions a denial makes before consent | The host and its parent domains are the scopes a cookie is expired in; the scheme says whether a cookie is `Secure`. Nothing is sent | `storage: memoryStorage()` (any `storage` you pass turns the cookies off) |
| 0.1.0 | Page address (`location.href`) | Read | When the client starts, only if `endpoint` is a path | Makes the full address of your endpoint; nothing is sent | Give `endpoint` as a full `https://` address |
| 0.1.0 | Referring page (`document.referrer`) | Read | With each call, and with each page view | `context.page.referrer` and the page view's `referrer`, without the query string or the fragment | `disableAutoCollection: true`, `autoPageViews: false`, and no `page()` call |
| 0.1.0 | Page title (`document.title`) | Read | With each call, and with each page view | `context.page.title` and the page view's `title` | `disableAutoCollection: true`, `autoPageViews: false`, and no `page()` call |
| 0.5.0 | Global Privacy Control (`navigator.globalPrivacyControl`) | Read | With each call | `context.consent.gpc`; reported, not obeyed | None: it is part of the consent snapshot |
| 0.5.0 | Client hints (`navigator.userAgentData`: `brands`, `mobile`, `platform`) | Read | With each call, with `adStorage` consent | `context.userAgentData` | No `adStorage` consent, or `disableAutoCollection: true` |

If the browser refuses `localStorage`, the anonymous id lives in the `mq_aid` cookie; if it refuses both, the ids last until the page closes. The client also listens for `pagehide`, `visibilitychange` and `popstate`, and wraps `history.pushState` and `history.replaceState`, to send queued calls before the page closes and to see a new path. These read only whether the page is hidden.

### Send from your own domain

Ad blockers and tracker lists block known analytics hosts. If a list names `in.maqetin.com`, a visitor who uses that blocker sends nothing: no events reach the profile and no journey starts for that visitor. Server-side calls are not affected. To avoid this on a web page, send through a path on your own site and let your server forward it to Maqetin.

1. Choose a path your site does not use. This page uses `/relay`.
2. Forward `POST /relay/v1/batch` to `https://in.maqetin.com/v1/batch` (recipes below).
3. Give the path as `endpoint`:

```ts
const mq = new MaqetinClient({ publicKey: 'mq_live_…', endpoint: '/relay' });
```

The SDK adds `/v1/batch` to `endpoint`, so you cannot change that part of the request path. A full address on the page's own origin (`https://brand.example/relay` for a page on `https://brand.example`) works the same way. A path works on a web page only. In Node, give the full address. The page sends to its own origin, so the browser makes no cross-origin request and no CORS preflight.

**The proxy must:**

- Forward `POST <path>/v1/batch` as `POST /v1/batch` on `in.maqetin.com`. The gateway matches `/v1/batch` exactly: lower case, no trailing slash.
- Send `Host: in.maqetin.com`, and the TLS name `in.maqetin.com` when it connects over HTTPS.
- Keep the `Authorization`, `Content-Type` and `Maqetin-Identity-Token` headers and the body unchanged. The key and the identity token are in the headers. Do not log the body: it holds your visitors' data.
- Return the status, the `Retry-After` header and the body of the gateway's answer unchanged. The SDK retries on 5xx, 429 and network errors, and waits for `Retry-After`. If the proxy answers 200 for a batch that Maqetin did not accept, the SDK takes the events as sent and reports nothing. If it turns a 429 into another 4xx, the SDK drops the events and reports them to `onError`.
- Accept a request body of 512 KiB or more. The SDK keeps a batch under about 480 KB, and the gateway refuses more than 512 KiB.

**The proxy must not:**

- Cache the answer.
- Retry on its own. The SDK already retries with backoff and with the same message ids. A second layer of retries multiplies the load while Maqetin is slow, and it hides the 429 from the SDK.

**The proxy does not need to** add the visitor's IP address (`X-Forwarded-For` and similar). The gateway does not read it, and it limits requests per key.

**Choose the path with care.** Blocker lists also match paths. Do not put `track`, `analytics`, `collect` or `pixel` in the path, and do not name it after an analytics product, Maqetin included. Use a short word that says nothing about what the path does.

#### Next.js

```js
// next.config.js
module.exports = {
  async rewrites() {
    return [{ source: '/relay/:path*', destination: 'https://in.maqetin.com/:path*' }];
  },
};
```

Next.js documents a rewrite to an external URL as a URL proxy. Its documentation does not list which request headers it forwards, so check that `Authorization` and `Maqetin-Identity-Token` arrive (see "Check it works"). If you set `trailingSlash: true`, check that the forwarded path is `/v1/batch` without a trailing slash.

#### Cloudflare Worker

Add a route for `brand.example/relay/*` to this Worker:

```js
const GATEWAY = 'https://in.maqetin.com';
const PREFIX = '/relay';

export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith(`${PREFIX}/`)) return new Response('Not found', { status: 404 });
    return fetch(new Request(GATEWAY + url.pathname.slice(PREFIX.length) + url.search, request));
  },
};
```

The Worker sends the method, the headers and the body on to the gateway and returns the gateway's response as it is, with its status and `Retry-After`.

#### nginx

```nginx
location /relay/ {
    proxy_pass https://in.maqetin.com/;
    proxy_ssl_server_name on;
    proxy_set_header Host in.maqetin.com;
    proxy_cache off;
    client_max_body_size 1m;
}
```

- `proxy_pass` with the URI `/` replaces the matched prefix `/relay/`, so `/relay/v1/batch` becomes `/v1/batch`.
- `proxy_ssl_server_name` is off by default, and then nginx does not send the server name when it connects. Without the name the TLS handshake can fail.
- Set `Host` here, so a `proxy_set_header Host $host` in a parent block does not apply.
- Leave `proxy_next_upstream` at its default. The option `non_idempotent` makes nginx retry `POST` requests.

#### Check it works

Open your site and cause one event. In the browser's network tab, find the `POST` to `/relay/v1/batch`. The request must go to your own domain, and the status must be `202`. A `401` means the gateway saw no active key: check that the proxy forwards `Authorization`, and that the key is active. A `404` means the path did not become `/v1/batch`. A `202` means Maqetin accepted the batch.

## Server: data in

```ts
import { MaqetinServer } from '@maqetin/sdk-js/server';

const mq = new MaqetinServer({ secretKey: process.env.MAQETIN_SECRET_KEY });

mq.identify({ userId: 'u_42', traits: { email: 'ada@example.com', country: 'GB' } });
mq.track({ userId: 'u_42', event: 'kyc.started' });
mq.track({ anonymousId: 'a_7f3c', event: 'pricing.viewed', properties: { plan: 'pro' } });

// before the process exits
await mq.shutdown();
```

- The secret key needs the `events:write` scope (chosen when the key is made). A key without it gets `401`. Events go to `https://in.maqetin.com/v1/batch`; set `eventsEndpoint` to use another host.
- Every call names its person: `userId`, or `anonymousId` for a visitor who has not signed in. No identity token is needed: the gateway trusts a secret key. One client serves every person, and one batch holds many people's events.
- `identify` and `track` queue the event and return at once (`false` when the call is refused, for example a `timestamp` more than 365 days ago, too old for the gateway). They never throw and never return a promise, so a call you do not await cannot crash your process. Every event the SDK drops is reported to `onError`, by default one `console.warn` per kind of failure.
- Batches go out at 20 events (`flushAt`, at most 100) or 5 seconds after the first queued event (`flushIntervalMs`). A batch that fails with a 5xx, a 429 or a network error is retried with the same `messageId`s, so the gateway keeps each event once: up to `maxRetries` times (default 5 for events) and for at most `retryBudgetMs` (default 5 minutes). Any other 4xx drops the batch and reports it.
- The queue holds up to 10 000 events (`maxQueueSize`). When it is full the oldest event is dropped and reported.
- Nothing is collected for you. Pass `context: { userAgent, locale, timezone }` from the request if you want them on the profile; a `userAgent` longer than 512 characters is cut.
- An in-memory queue loses what it holds if the process dies. For an event you must not lose, `await mq.trackImmediate({ … })`: it sends that event alone, retries it within the same limits, and throws `MaqetinRequestError` if it fails. Give your own `messageId` (at most 64 characters) to make a replay of the same event count once.

**Before the process stops.** `await mq.shutdown()` stops taking events, sends what is queued, and resolves within 10 seconds (`shutdown({ timeoutMs })`; keep it under your platform's grace period). It never rejects. It returns `{ flushed, dropped }`; what the gateway has not accepted by the deadline, queued or in flight, is dropped and reported. While `flush`, `shutdown`, `trackImmediate` or `messages.send` is pending, the SDK keeps the Node process alive through its retry waits.

**Serverless.** A function can be frozen as soon as it returns, with events still queued. `await mq.flush()` before the handler returns; it also returns `{ flushed, dropped }`. A failing gateway can keep a batch retrying for up to `retryBudgetMs`, so give `flush({ timeoutMs })` a deadline below your function's timeout; what is still unsent then stays queued.

### First-party cookie helper

`mq.touchpoints.fromRequest(request, options)` runs on your server when a visitor lands. It reads the ad click ids (`gclid`, `fbclid`, `msclkid` and the others) and the UTM parameters of the request URL, reads the visitor's `mq_aid` cookie, and answers the `Set-Cookie` values that keep them on your own domain.

Why on the server: Safari can cut a cookie written by a script to 24 hours on a tab opened from an ad, and deletes script-written storage after 7 days in which the visitor does not interact with the site. A first-party cookie set by your own server in a response is not capped. The server must really be yours: some browsers cap a cookie like script storage when the subdomain that set it points at another company's server through a CNAME record, or at an address in a different network than your site's. Set it there and the click id survives until the visitor signs up or buys, so the conversion can be traced to the ad.

The web SDK reads these cookies and never rewrites one that holds the same value, so they keep the life your server gave them.

**Consent.** Each cookie needs its own purpose. `mq_aid` (and so `anonymousId` and `send`) needs `analytics`; `mq_tp` and `_fbc` need `adStorage`. A purpose is allowed when it is `granted`, or with `jurisdiction: 'opt-out'` for a visitor who has not denied it; `denied` always wins. Any other value (`false`, `null`, `'no'`) counts as `denied`. A purpose you leave out has not been decided (`unset`): in an opt-in jurisdiction (the default) it is not allowed, so without `analytics` no `mq_aid` is written, no `anonymousId` is returned and `send` sends nothing, whatever `adStorage` says. Pass both purposes from your consent tool. Before 0.6.0, `mq_aid` and `send` followed `adStorage` when `analytics` was left out; with `jurisdiction: 'opt-out'` that also means a visitor who denied ads but gave no analytics answer now gets `mq_aid` (and `send` sends), where 0.5 wrote nothing: pass `analytics: 'denied'` to stop it. A visitor who denies analytics but allows ads keeps the click ids without an anonymous id, and nothing is sent. With analytics but not ad storage, `send` sends the UTM parameters without the click ids. With neither, `setCookies` is empty and `anonymousId` is absent. The click ids and campaign of the URL are always returned: reading the request URL stores nothing on the device.

```ts
const { anonymousId, clickIds, campaign, setCookies } = mq.touchpoints.fromRequest(request, {
  consent: { analytics: 'granted', adStorage: 'granted' }, // or jurisdiction: 'opt-out'
  domain: 'example.com', // share the cookies across subdomains; default: this host only
  send: true, // also queue the visit as a `page.viewed`
});
```

- `request` is a Web `Request`, or any object with an absolute `url` and `headers.get(name)`. A URL that is not absolute `http(s)` is read as having no click ids.
- `send: true` queues a `page.viewed` for `anonymousId` (so only with analytics consent): the page's `url`, `path` and `referrer` without query or fragment, the `User-Agent`, and the campaign, with its click ids under ad storage consent. It is sent with the rest of the queue, so `flush()` in a serverless handler as usual. The web client also sends a `page.viewed` when it starts (`autoPageViews`, default true), so a page that runs both records the landing twice: use `send: true` only where the web SDK does not run, or turn one off.
- It never throws: a request it cannot read answers `{ setCookies: [] }`.
- Give the web client the same `cookieDomain` as the `domain` you pass here, so both write the cookies in one scope. The web client reports a cookie it cannot replace (another scope it does not know, such as another path) to `onError` as `invalid_call`.

| Cookie | Value | Lifetime | Attributes | Written when |
|---|---|---|---|---|
| `mq_aid` | The visitor's anonymous id | 395 days | `Path=/; SameSite=Lax; Secure`, `Domain` when given | Analytics is allowed and it is absent or not valid |
| `mq_tp` | The latest click ids and when they were captured, `gclid=…&t=<ms>` | 90 days | `Path=/; SameSite=Lax; Secure`, `Domain` when given | Ad storage is allowed and the URL carries click ids. If `mq_tp` already holds the same ones from the last 90 days, it is written again with their first capture time and the rest of its life, so a cookie the page wrote becomes one your server set |
| `_fbc` | Meta's click cookie, `fb.<subdomain index>.<time ms>.<fbclid>` | 90 days | `Path=/; SameSite=Lax; Secure`, `Domain` when given | Ad storage is allowed, the URL carries an `fbclid` and `_fbc` is absent or holds another one |

None is `HttpOnly`: the web SDK reads `mq_aid` and `mq_tp`. All are `Secure`, so a page served over plain `http:` (other than `localhost`) can neither read nor delete them. `_fbc` is for the ad platforms' own scripts and for conversion uploads.

**Next.js middleware.** Run it on page navigations only, not on assets or API routes:

```ts
// middleware.ts
import { NextResponse, type NextRequest } from 'next/server';
import { MaqetinServer } from '@maqetin/sdk-js/server';

const mq = new MaqetinServer({ secretKey: process.env.MAQETIN_SECRET_KEY! });

export function middleware(request: NextRequest) {
  const choice = (name: string) => (request.cookies.get(name)?.value === 'yes' ? 'granted' : 'denied');
  const { setCookies } = mq.touchpoints.fromRequest(request, {
    consent: { analytics: choice('consent_analytics'), adStorage: choice('consent_ads') },
  });
  const response = NextResponse.next();
  for (const value of setCookies) response.headers.append('Set-Cookie', value);
  return response;
}

export const config = { matcher: ['/((?!api|_next|.*\\..*).*)'] };
```

**Node and Express.** `req.url` is a path, so build the absolute URL first:

```ts
app.get(['/', '/pricing', '/landing/*'], (req, res, next) => {
  const { setCookies } = mq.touchpoints.fromRequest(
    { url: `${req.protocol}://${req.get('host')}${req.originalUrl}`, headers: { get: (name) => req.get(name) } },
    { consent: { analytics: analyticsChoice(req), adStorage: adChoice(req) } }, // 'granted' or 'denied', from your consent tool
  );
  for (const value of setCookies) res.append('Set-Cookie', value);
  next();
});
```

## Server: messages out

```ts
import { MaqetinServer } from '@maqetin/sdk-js/server';

const mq = new MaqetinServer({ secretKey: process.env.MAQETIN_SECRET_KEY });
const { messageId } = await mq.messages.send({
  channel: 'email',
  templateId: 'tpl_receipt',
  to: { userId: 'u_42' }, // or { email: 'guest@example.com' }
  from: 'Zara <receipts@mail.zara.com>',
  data: { order: { id: 'o_42', total: 12.5 } },
  idempotencyKey: 'order-42:receipt',
});
```

- The secret key needs the `messages:send` scope (chosen when the key is made; a key without it gets `403`). Sends are limited to 300 a minute per key.
- The client refuses a public key and refuses to run in a web page.
- Messages go to `https://api.maqetin.com/v1/public/messages`. Set `endpoint` to use another host.
- `from` must be on a verified sending domain of the workspace.
- A retry after a 5xx, a 429 or a network error carries the same `Idempotency-Key`, so a retry never sends a second message. If you give no key, the SDK makes one.
- A request that does not answer is given up after `requestTimeoutMs` (default 15 s) and retried under the same key.
- A 4xx is thrown at once as `MaqetinRequestError` with `status`, `code` and `message`. A 5xx, a 429 or a network error that outlasts the retries is thrown the same way. Nothing is dropped in silence: `onError` is for queued events only, never for `messages.send`.

A message sent this way is transactional. It reaches a contact who unsubscribed from marketing, it never reaches a suppressed address, and it has no unsubscribe link.
