/**
 * Public, versioned integration contract. Other plugins may duplicate these
 * constants instead of importing the package; changing any value is a breaking change.
 */
export declare const PLUGIN_ID = "cookieless-analytics";
export declare const CONTRACT_VERSION = 1;
/** Package version, equal to `package.json` (tests/package.test.ts). */
export declare const VERSION = "1.6.0";
/** Product name for the admin footer and the plugin list; never served to visitors. */
export declare const PRODUCT_NAME = "Cookieless Analytics by Infinitnet";
/** Website, linked from the admin footer; equal to `package.json` `homepage` (tests/package.test.ts). */
export declare const PRODUCT_URL = "https://infinitnet.io/cookieless-analytics/";
/**
 * Cookieless Analytics Companion, the sandboxed setup helper in the EmDash plugin registry (docs/integration.md).
 * A registry install runs under an id derived from publisher and slug, so the admin finds it by both.
 */
export declare const COMPANION_SLUG = "cookieless-analytics-companion";
export declare const COMPANION_NAME = "Cookieless Analytics Companion";
/** DID of the registry publisher; equal to `publisher` in `packages/companion/emdash-plugin.jsonc`. */
export declare const COMPANION_PUBLISHER_DID = "did:plc:htzvomqz4z63po3if3uejz43";
/** Body of `POST /_emdash/api/plugins/<companion id>/hello`, sent by the admin once per browser session. */
export interface CompanionHello {
  v: 1;
  product: typeof PLUGIN_ID;
  /** Package version of this plugin, `x.y.z`. */
  pluginVersion: string;
  contractVersion: number;
}
/** True when `body` is exactly a `CompanionHello`: no other key, a semver `pluginVersion`, an integer `contractVersion` from 1 to 999. */
export declare function isCompanionHello(body: unknown): body is CompanionHello;
/** Route names under `/_emdash/api/plugins/<PLUGIN_ID>/`. */
export declare const ROUTES: {
  readonly in: "in";
  readonly session: "session";
  readonly contract: "contract";
  readonly rollup: "rollup";
  readonly shareView: "share/view";
  readonly proxyCheck: "proxy/check";
};
/** Request headers of the event route's proxy mode: the site's proxy secret, the visitor's address, the visitor's country. */
export declare const PROXY_HEADERS: {
  readonly key: "X-EC-Proxy-Key";
  readonly clientIp: "X-EC-Client-IP";
  readonly country: "X-EC-Country";
};
export declare const DEFAULT_SCRIPT_PATH = "/_/e.js";
export declare const DEFAULT_COLLECT_PATH = "/_/e";
export declare const DEFAULT_SHARE_PATH = "/_/s";
export declare const DEFAULT_NAMESPACE = "__ec";
export declare const SID_RE: RegExp;
export declare const HIT_RE: RegExp;
/** Reserved auto events and the single property key each one keeps. */
export declare const RESERVED_EVENTS: {
  readonly _outbound: "url";
  readonly _download: "file";
  readonly _form: "form";
};
export type ReservedEventName = keyof typeof RESERVED_EVENTS;
/**
 * Links convention (docs/integration.md): event names and property keys any link plugin sends for its short
 * links. `click` carries `key` and optional `place`; `view` carries `s0` to `s9`, each `<key>` or `<key>@<place>`;
 * `sale` carries `key` and `place` with `val`, `cur` and `oid`. The `links` report reads these names.
 */
export declare const LINK_EVENTS: {
  readonly click: "out";
  readonly view: "seen";
  readonly sale: "conv";
  readonly key: "slug";
  readonly place: "place";
};
/**
 * An event the page sends without a visitor action (the link impression `seen`): stored as an entry of its visit, but
 * not counted in the visit's `events`, so it neither makes a session engaged nor keeps it from being a bounce.
 */
export declare const isPassiveEvent: (name: string | undefined) => boolean;
/** Words that never appear in anything served to a visitor's browser by default. */
export declare const FORBIDDEN_PUBLIC_WORDS: readonly ["analytics", "track", "tracker", "tracking", "pixel", "telemetry", "collect", "stats", "beacon"];
export type PropValue = string | number | boolean;
export type Props = Record<string, PropValue>;
interface IngestBase {
  v: 1;
  sid?: string;
  /** Client site key; absent for the master's own pages. */
  k?: string;
  /** 1 when the sid was freshly generated on this page. */
  n?: 0 | 1;
}
export interface IngestPageview extends IngestBase {
  t: "pv";
  h: string;
  u: string;
  r?: string;
  w?: number;
  /** Navigation type of the document: 0 navigate, 1 reload, 2 back_forward. First pageview of a document only. */
  nt?: 0 | 1 | 2;
}
export interface IngestEngagement extends IngestBase {
  t: "en";
  h: string;
  d: number;
  /** Visible ms, 1 to the per-page cap. */
  e?: number;
  s?: number;
  i?: 0 | 1;
  /** Exit kind of this update: 0 hidden, 1 pagehide, 2 pagehide with persisted true. */
  x?: 0 | 1 | 2;
}
export interface IngestEvent extends IngestBase {
  t: "ev";
  /**
   * Client event id, 12 characters `[a-z0-9]`, new for every event and kept on every retry of it: the event is
   * stored once however often it is sent. Without it each post is a new event.
   */
  h?: string;
  u?: string;
  name: string;
  p?: Props;
  /** Order value, 0 to 1,000,000,000. */
  val?: number;
  /** ISO 4217 code of `val`; absent means the site's default currency. */
  cur?: string;
  /** Order or transaction id: decides the hit id so one order is stored once; never stored. */
  oid?: string;
}
export type IngestBody = IngestPageview | IngestEngagement | IngestEvent;
/** Response of `GET .../session`. */
export type SessionReadResponse = {
  v: 1;
  sid: string;
  started: number;
  channel: string;
  source: string;
  utm_source: string | null;
  utm_medium: string | null;
  utm_campaign: string | null;
  utm_term: string | null;
  utm_content: string | null;
  entry_path: string;
  country: string | null;
  device: string;
} | {
  v: 1;
  sid: null;
};
/** Response of `GET .../contract`. */
export interface ContractResponse {
  v: 1;
  pluginId: string;
  collectPath: string;
  scriptPath: string;
  namespace: string;
  /** The event route has the proxy mode (`PROXY_HEADERS`) and the install answers `GET .../proxy/check`. */
  proxy: true;
}
/** Response of `GET .../proxy/check`: 200 with `ok: true` for the proxy secret of the site key, 403 with `ok: false` for anything else. */
export interface ProxyCheckResponse {
  v: 1;
  ok: boolean;
}
export {};