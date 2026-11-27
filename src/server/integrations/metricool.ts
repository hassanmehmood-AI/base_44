import { ProviderNotConfiguredError } from "./errors";

/** Metricool Smart Inbox wrapper — lets the Social Media channel send/receive
 * Instagram and Facebook DMs via Metricool's API, as a second provider
 * alongside (not replacing) the direct Meta Graph API in meta.ts. Endpoint
 * paths and schemas below were pulled directly from Metricool's published
 * OpenAPI spec (https://app.metricool.com/api/swagger.json — "Conversations
 * Api Service" / "Inbox Status Change Api Service" tags), not guessed — but
 * like meta.ts/zadarma.ts/email.ts, not yet verified against a live call;
 * re-check response shapes once METRICOOL_API_TOKEN is set and the first
 * real sync runs.
 *
 * Auth: every request needs header `X-Mc-Auth: <token>` plus query params
 * `userId` and `blogId` (confirmed via Metricool's help-center docs — the
 * formal OpenAPI spec only lists `provider` per operation, which looks like
 * a gap in Metricool's own spec authoring rather than those two params
 * being optional). One shared Metricool account (METRICOOL_API_TOKEN /
 * METRICOOL_USER_ID) is used across every CRM company; each company maps to
 * its own Metricool `blogId` via company_social_accounts (platform
 * METRICOOL_INSTAGRAM/METRICOOL_FACEBOOK, externalPageId = that company's
 * blogId — see src/db/schema.ts).
 */

const API_BASE = "https://app.metricool.com/api";

/** Metricool supports more networks (TIKTOKBUSINESS, YOUTUBE, GMB, LINKEDIN,
 * TWITTER...), but only Instagram/Facebook are in scope here — those are
 * the two private-message-capable networks this CRM's companies use. */
export type MetricoolProvider = "INSTAGRAM" | "FACEBOOK";

export type MetricoolMessage = {
  id: string;
  from: string;
  to: string;
  text: string;
  publicationDateTime: string;
  attachments: string[];
  status: "NEW" | "READ" | "DELETED";
};

export type MetricoolParticipant = {
  id: string;
  name: string;
  email: string;
  imageProfileUrl: string;
};

export type MetricoolConversation = {
  id: string;
  /** The connected brand's OWN participant id in this conversation (confirmed
   * live: equals the brand's Facebook page id) — not the contact. `participants`
   * always includes this id too (brand first, contact second in every observed
   * payload), so callers must filter it out via `self` rather than assuming
   * array position to find "the contact". */
  self: string;
  provider: string;
  status: "PENDING" | "READ" | "RESOLVED";
  creationDate: string;
  lastUpdateTime: string;
  lastReadTime: string;
  participants: MetricoolParticipant[];
  messages: MetricoolMessage[];
};

export type MetricoolBrand = {
  id: number;
  label: string;
  title: string;
  image: string;
  availableConnectors: string[];
  /** Per-network connection data — only present for networks that are
   * actually connected (confirmed from a live response: a brand with
   * Facebook connected has `facebookData` populated while
   * `availableConnectors` stays `[]`). This, not `availableConnectors`, is
   * the real "is X connected" signal — `availableConnectors` appears to list
   * networks still available to add, not ones already connected. */
  networksData?: {
    facebookData?: unknown;
    instagramData?: unknown;
  };
};

export type MetricoolConnectionLink = {
  link: string;
  expiresAt: string | null;
};

function getCredentials(): { token: string; userId: string } {
  const token = process.env.METRICOOL_API_TOKEN;
  const userId = process.env.METRICOOL_USER_ID;
  if (!token || !userId) {
    throw new ProviderNotConfiguredError(
      "Metricool",
      ["METRICOOL_API_TOKEN", "METRICOOL_USER_ID"].filter((v) => !process.env[v])
    );
  }
  return { token, userId };
}

export function isMetricoolConfigured(): boolean {
  return Boolean(process.env.METRICOOL_API_TOKEN && process.env.METRICOOL_USER_ID);
}

/** Retry policy for transient failures only — 429 (rate limited) and 5xx
 * (Metricool-side error). Both mean Metricool itself responded and told us
 * the request did not succeed, so retrying is safe; a genuine network
 * timeout/no-response is deliberately NOT retried here, since for a
 * non-idempotent call like sendMessage we can't tell whether that one
 * already reached Metricool before the connection dropped — retrying it
 * blindly could double-send a reply to a real customer. */
const MAX_RETRY_ATTEMPTS = 3;
const BASE_BACKOFF_MS = 500;
const MAX_BACKOFF_MS = 10_000;

function isRetryableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status < 600);
}

/** Metricool's error bodies aren't consistently shaped `{ message: string }`
 * across every endpoint — some use `error`/`errorMessage`/`detail` instead,
 * and some non-JSON failures leave `data` null with `res.statusText` also
 * blank (common over HTTP/2, where the status line's reason phrase is often
 * omitted). The previous `data?.message ?? res.statusText` silently produced
 * an empty, undiagnosable error message whenever neither of those two exact
 * shapes matched — this checks every commonly-used key before falling back
 * to the raw body, so the real reason Metricool gave is never swallowed. */
function extractMetricoolErrorReason(data: unknown, statusText: string): string {
  if (data && typeof data === "object") {
    const record = data as Record<string, unknown>;
    for (const key of ["message", "error", "errorMessage", "detail"]) {
      const value = record[key];
      if (typeof value === "string" && value.trim().length > 0) return value;
    }
  }
  if (statusText.trim().length > 0) return statusText;
  return data === null ? "no response body" : JSON.stringify(data);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** `blogId: null` for account-level calls that aren't scoped to one brand
 * yet (listing/creating brands) — every other call is scoped to a specific
 * brand. `body` as a `FormData` instance is sent as-is (multipart, its own
 * boundary header); any other `body` is JSON-encoded. */
async function metricoolFetch<T>(
  path: string,
  blogId: string | null,
  init?: { method?: string; query?: Record<string, string>; body?: unknown }
): Promise<T> {
  const { token, userId } = getCredentials();
  const url = new URL(`${API_BASE}${path}`);
  url.searchParams.set("userId", userId);
  if (blogId) url.searchParams.set("blogId", blogId);
  for (const [key, value] of Object.entries(init?.query ?? {})) {
    url.searchParams.set(key, value);
  }

  const isFormData = init?.body instanceof FormData;
  const requestInit: RequestInit = {
    method: init?.method ?? "GET",
    headers: {
      "X-Mc-Auth": token,
      ...(init?.body && !isFormData ? { "Content-Type": "application/json" } : {}),
    },
    body: init?.body ? (isFormData ? (init.body as FormData) : JSON.stringify(init.body)) : undefined,
  };

  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url.toString(), requestInit);
    const data = await res.json().catch(() => null);
    if (res.ok) {
      return data as T;
    }

    if (!isRetryableStatus(res.status) || attempt >= MAX_RETRY_ATTEMPTS) {
      throw new Error(`Metricool API error (${res.status}): ${extractMetricoolErrorReason(data, res.statusText)}`);
    }

    // Honor Metricool's own Retry-After if it sends one (standard for 429s),
    // capped so a misbehaving/huge value can't stall a sync tick for minutes;
    // otherwise fall back to exponential backoff with jitter to avoid every
    // retrying account hammering Metricool again at the exact same instant.
    const retryAfterHeader = res.headers.get("retry-after");
    const retryAfterMs = retryAfterHeader ? Number(retryAfterHeader) * 1000 : NaN;
    const backoffMs = Number.isFinite(retryAfterMs) ? retryAfterMs : BASE_BACKOFF_MS * 2 ** attempt;
    const jitterMs = Math.random() * 250;
    await sleep(Math.min(backoffMs, MAX_BACKOFF_MS) + jitterMs);
  }
}

/** GET /v2/inbox/conversations — full conversation list for one connected
 * account/provider, each with its messages embedded. This is also the sync
 * source: compare `lastUpdateTime` against what's already stored to find
 * new inbound messages (see socialService.syncMetricoolConversations). */
export async function listConversations(blogId: string, provider: MetricoolProvider): Promise<MetricoolConversation[]> {
  const result = await metricoolFetch<{ data: MetricoolConversation[] }>("/v2/inbox/conversations", blogId, {
    query: { provider },
  });
  return result.data;
}

/** POST /v2/inbox/conversations — reply within an existing conversation.
 * `recipient` is the external participant id to reply to (expected to be
 * the Conversation.participants[] entry that isn't the brand's own account)
 * — confirm the exact value against a live conversation payload before the
 * first real send. Returns whatever id Metricool assigns the new message. */
export async function sendMessage(
  blogId: string,
  provider: MetricoolProvider,
  conversationId: string,
  recipient: string,
  text: string
): Promise<string> {
  const result = await metricoolFetch<{ data: string }>("/v2/inbox/conversations", blogId, {
    method: "POST",
    body: { provider, conversationId, recipient, text },
  });
  return result.data;
}

/** PUT /v2/inbox/status — mark a conversation read/resolved. Metricool's
 * spec requires `conversationType` with no documented value set or example;
 * confirm the expected literal against a live response before relying on
 * this. Not called by the MVP sync/reply flow in social.ts. */
export async function changeConversationStatus(
  blogId: string,
  provider: MetricoolProvider,
  conversationId: string,
  conversationType: string,
  status: string
): Promise<void> {
  await metricoolFetch<unknown>("/v2/inbox/status", blogId, {
    method: "PUT",
    body: { provider, conversationType, conversationId, status },
  });
}

/** GET /v2/inbox/conversations/authorizations — whether this Metricool
 * account's connection to `provider` is actually authorized for the Inbox
 * feature. Useful as a one-off connection health check per blogId/provider;
 * not called from the regular sync/reply path. */
export async function verifyAuthorization(blogId: string, provider: MetricoolProvider): Promise<unknown> {
  const result = await metricoolFetch<{ data: unknown }>("/v2/inbox/conversations/authorizations", blogId, {
    query: { provider },
  });
  return result.data;
}

// ---------------------------------------------------------------------------
// Brand provisioning (company onboarding) — account-level, not scoped to a
// blogId since the brand either doesn't exist yet or isn't tied to one
// conversation flow. `/admin/add-profile` is explicitly marked deprecated in
// Metricool's own spec ("Use POST /v2/settings/brands instead") — this uses
// the current endpoint, not the deprecated one the feature was first
// described with.
// ---------------------------------------------------------------------------

/** GET /v2/settings/brands — every brand (Metricool's term for what this
 * CRM treats as one company's connected account) under the shared Metricool
 * account. Used to detect an existing brand before creating a duplicate,
 * and to populate the "link an existing brand" picker. */
export async function listBrands(): Promise<MetricoolBrand[]> {
  const result = await metricoolFetch<{ data: MetricoolBrand[] }>("/v2/settings/brands", null);
  return result.data;
}

/** GET /v2/settings/brands/{brand-id} — current connection state for one
 * brand. `availableConnectors` is the live signal for "is Instagram/Facebook
 * actually connected yet" — exact string values (e.g. "INSTAGRAM" vs
 * "instagram") aren't confirmed from the spec alone; callers match
 * case-insensitively and should verify against a live response. */
export async function getBrand(blogId: string): Promise<MetricoolBrand> {
  const result = await metricoolFetch<{ data: MetricoolBrand }>(`/v2/settings/brands/${blogId}`, blogId);
  return result.data;
}

/** POST /v2/settings/brands — creates a new, empty brand (shows as such in
 * Metricool until its first social account is connected). multipart/form-data
 * per Metricool's prose spec description (the formal OpenAPI requestBody for
 * this operation is empty — a gap in their spec authoring, same pattern as
 * other gaps already found in this file) — only sends the one field this
 * integration needs, `brandLabel`; `agencyId`/`organizationId`/`picture` are
 * all optional and intentionally omitted. Throws on a 403 (brand limit
 * reached) via metricoolFetch's generic error handling — callers (see
 * metricoolOnboarding.ts) are expected to catch and surface that clearly
 * rather than silently fail company creation. */
export async function createBrand(label: string): Promise<MetricoolBrand> {
  const form = new FormData();
  form.set("brandLabel", label);
  const result = await metricoolFetch<{ data: MetricoolBrand }>("/v2/settings/brands", null, {
    method: "POST",
    body: form,
  });
  return result.data;
}

export type MetaAdsCampaign = { id: string; name: string };
export type MetaAdsCampaignsResult = {
  campaigns: MetaAdsCampaign[];
  /** Count of rows the live response contained that didn't match any of the
   * field-name guesses below — surfaced so the UI can distinguish "Metricool
   * really has zero campaigns" from "Metricool returned something, but we
   * don't recognize its shape yet" rather than silently showing an empty
   * list for both. */
  unrecognizedRowCount: number;
};

/** GET /datastudio/fbads/ads — the one Ads-related endpoint confirmed live
 * against a real account during this feature's investigation (manual,
 * read-only test call, 2026-11-26): authenticates and returns `200` with a
 * JSON array; confirmed to require `start`/`end` (ISO `YYYY-MM-DD`) query
 * params — a request without them returns a structured 400 naming the
 * missing one. The account tested against had zero ad activity across a
 * 2023-01-01-to-today range, so **no real non-empty row was ever observed**
 * — the field-name guesses below (`campaignId`/`campaign_id`/`id`,
 * `campaignName`/`campaign_name`/`name`) are best-effort, modeled on
 * Metricool's naming conventions elsewhere in this same file, and MUST be
 * re-verified against a real response from an account with actual campaigns
 * before this is trusted in production. A row matching none of these is
 * never guessed at — it's counted in `unrecognizedRowCount` instead, so the
 * caller can show "can't read this yet" rather than a silently wrong empty
 * state. `start`/`end` default to a wide multi-year window (same as the
 * manual test) so a real campaign that simply isn't recent still appears. */
/** Pure per-row mapper — exported only so tests can exercise the field-name
 * guessing directly without a database or network call (this codebase has
 * no mocking framework; same idiom as whatsapp.ts's mapIncomingMessage).
 * Returns null (never guesses) for a row matching none of the known
 * field-name candidates. */
export function mapMetaAdsCampaignRow(row: unknown): MetaAdsCampaign | null {
  if (!row || typeof row !== "object") return null;
  const record = row as Record<string, unknown>;
  const idValue = record.campaignId ?? record.campaign_id ?? record.id;
  const nameValue = record.campaignName ?? record.campaign_name ?? record.name;
  if (typeof idValue !== "string" || idValue.trim().length === 0) return null;
  return { id: idValue, name: typeof nameValue === "string" && nameValue.trim().length > 0 ? nameValue : idValue };
}

export async function listMetaAdsCampaigns(blogId: string, start = "2023-01-01", end?: string): Promise<MetaAdsCampaignsResult> {
  const endDate = end ?? new Date().toISOString().slice(0, 10);
  const result = await metricoolFetch<unknown>("/datastudio/fbads/ads", blogId, { query: { start, end: endDate } });

  if (!Array.isArray(result)) return { campaigns: [], unrecognizedRowCount: 0 };

  const campaigns: MetaAdsCampaign[] = [];
  let unrecognizedRowCount = 0;
  for (const row of result) {
    const mapped = mapMetaAdsCampaignRow(row);
    if (mapped) campaigns.push(mapped);
    else unrecognizedRowCount++;
  }
  return { campaigns, unrecognizedRowCount };
}

/** POST /v2/settings/brands/connections/anonymous-link — Metricool's only
 * officially-supported way to connect a social account without a user
 * logging into Metricool directly: a shareable link to Metricool's own
 * hosted "Brand settings > Connections" panel, where the authorized person
 * completes the real Instagram/Facebook OAuth consent themselves. There is
 * no API that connects a social account directly (e.g. by just posting a
 * username) — Meta's platform requires actual user consent, which only this
 * kind of hosted flow (or a from-scratch Meta Login integration, already
 * covered by the separate meta.ts provider) can obtain. Requires Metricool's
 * Advanced plan or higher (confirmed already met). Generating a new link
 * invalidates any previously generated one for this brand. */
export async function createConnectionLink(blogId: string): Promise<MetricoolConnectionLink> {
  const result = await metricoolFetch<{ data: { link: string; expiresAt?: string | null } }>(
    "/v2/settings/brands/connections/anonymous-link",
    blogId,
    { method: "POST" }
  );
  return { link: result.data.link, expiresAt: result.data.expiresAt ?? null };
}
