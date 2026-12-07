import { safeFetch as fetch } from "../utils/httpClient";
import * as cheerio from "cheerio";
import { waitUntil } from "@vercel/functions";
import type { ClubTrophy } from "./wikiStats";
import { getCached, setCached } from "../db/apiCache";
import { getClient } from "../db/supabase";
import { getIdentityMode, resolvePlayerIdentity, resolveSourceRef, scoreAndStore } from "./identity/resolver";
import type { CandidateAnchor } from "./identity/nameMatch";
import { recordTmBlocked } from "./transfermarktBlock";

// TM slugs/IDs are stable for years — persist to avoid re-scraping on every restart
const TM_SEARCH_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

const BASE = "https://www.transfermarkt.com";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
  "Accept-Encoding": "gzip, deflate, br",
  Connection: "keep-alive",
  Referer: "https://www.transfermarkt.com/",
};

// Strip scripts, styles, noscript, and link tags from raw HTML before loading into cheerio.
// Measured on TM search page: removes 38 KB (37%) of non-content, shrinking DOM parse input
// from 101 KB to 63 KB and reducing cheerio memory allocation by the same proportion.
function stripNonContent(html: string): string {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, "")
    .replace(/<link\b[^>]*>/gi, "");
}

async function tmFetch(url: string): Promise<string | null> {
  try {
    const res = await fetch(url, {
      headers: HEADERS,
      signal: AbortSignal.timeout(8_000),
      redirect: "follow",
    });
    // AWS WAF's challenge is HTTP 202 with an empty body and this header — 202
    // passes res.ok, so without this check a block was silently read as "page
    // loaded, zero results," indistinguishable from a genuine no-match.
    if (res.status === 403 || res.status === 429 || res.headers.get("x-amzn-waf-action") === "challenge") {
      recordTmBlocked();
      console.warn(`[transfermarkt] Blocked (${res.status}) for ${url}`);
      return null;
    }
    if (!res.ok) {
      console.warn(`[transfermarkt] HTTP ${res.status} for ${url}`);
      return null;
    }
    const text = await res.text();
    if (text.includes("cf-browser-verification") || text.includes("Just a moment")) {
      recordTmBlocked();
      console.warn(`[transfermarkt] Cloudflare challenge for ${url}`);
      return null;
    }
    return stripNonContent(text);
  } catch (e) {
    console.warn(`[transfermarkt] Fetch error: ${(e as Error).message}`);
    return null;
  }
}

// ── Shared search helper ──────────────────────────────────────────────────────
// Both club and player lookups hit the same Transfermarkt search endpoint.
// A single helper eliminates the duplication; callers pass the href pattern
// that distinguishes their entity type in the search results.

interface EntityRef { slug: string; id: string; name: string }

function cappedSet<K, V>(map: Map<K, V>, key: K, value: V, max: number) {
  if (map.size >= max && !map.has(key)) map.delete(map.keys().next().value!);
  map.set(key, value);
}

function normalizeSearchName(s: string): string {
  return s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9 ]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// TM's search page can list several same-named people/clubs (e.g. "Bernardo Silva" matches
// both the Man City international and an unrelated lower-league player). Blindly taking the
// first result risks silently attributing one player's career data to a completely different
// person. Prefer an exact normalized-name match; fall back to one name containing the other
// (handles TM listing a fuller legal name); otherwise refuse to guess.
function pickBestMatch(query: string, candidates: EntityRef[]): EntityRef | null {
  if (candidates.length === 0) return null;
  const target = normalizeSearchName(query);
  const exact = candidates.find((c) => normalizeSearchName(c.name) === target);
  if (exact) return exact;
  const partial = candidates.find((c) => {
    const cand = normalizeSearchName(c.name);
    return cand.includes(target) || target.includes(cand);
  });
  return partial ?? null;
}

// In-process search cache: avoids re-querying TM for the same name within one
// server lifetime (club/player names are stable; this is safe to cache forever).
const tmSearchCache = new Map<string, EntityRef | null>();
const TM_SEARCH_CACHE_MAX = 1000;

async function tmSearch(
  query: string,
  hrefPattern: RegExp,
  onCandidates?: (candidates: EntityRef[]) => void
): Promise<EntityRef | null> {
  const cacheKey = `${hrefPattern.source}:${query}`;
  // L1: in-memory. Only ever holds positive hits (see below) — a transient TM failure
  // (network blip, brief 403, Cloudflare challenge) must not disable this club/player's
  // lookup for the rest of the process's uptime, so a miss here always falls through to
  // a real retry rather than short-circuiting on a cached null.
  if (tmSearchCache.has(cacheKey)) return tmSearchCache.get(cacheKey)!;

  // L2: Supabase — TM slugs are stable, persist to avoid re-scraping on restart.
  // Only use a positive hit from Supabase; a cached null may be from a prior SSL/network failure,
  // so treat it as a miss and run a fresh search so the result can be corrected.
  const dbKey = `/tm-search/${encodeURIComponent(cacheKey)}`;
  const dbCached = await getCached(dbKey);
  if (dbCached !== null) {
    const ref = (dbCached as { ref: EntityRef | null }).ref;
    if (ref !== null) {
      cappedSet(tmSearchCache, cacheKey, ref, TM_SEARCH_CACHE_MAX);
      return ref;
    }
    // ref is null — fall through to re-run the search
  }

  const searchUrl =
    `${BASE}/schnellsuche/ergebnis/schnellsuche` +
    `?query=${encodeURIComponent(query)}&x=0&y=0`;

  // Fetched inline (not via tmFetch) so the final, post-redirect URL is available: TM's
  // search redirects (302) straight to the entity's own page instead of showing a results
  // list when it's confident of a single exact match (this happens for many well-known
  // clubs, e.g. "Newcastle United FC", "Tottenham Hotspur FC" — anything the search engine
  // doesn't need to disambiguate). node-fetch follows the redirect transparently, so without
  // checking res.url the code below would silently try to parse a search-results page's
  // layout out of the entity's own homepage, find no matching candidates, and report "not
  // found" for a club that actually resolved fine.
  let html: string | null;
  let finalUrl: string;
  try {
    const res = await fetch(searchUrl, { headers: HEADERS, signal: AbortSignal.timeout(8_000), redirect: "follow" });
    finalUrl = res.url;
    if (res.status === 403 || res.status === 429) {
      console.warn(`[transfermarkt] Blocked (${res.status}) for ${searchUrl}`);
      return null;
    }
    if (!res.ok) {
      console.warn(`[transfermarkt] HTTP ${res.status} for ${searchUrl}`);
      return null;
    }
    const text = await res.text();
    if (text.includes("cf-browser-verification") || text.includes("Just a moment")) {
      console.warn(`[transfermarkt] Cloudflare challenge for ${searchUrl}`);
      return null;
    }
    html = stripNonContent(text);
  } catch (e) {
    console.warn(`[transfermarkt] Fetch error: ${(e as Error).message}`);
    return null;
  }
  if (!html) return null; // transient fetch failure — don't cache, let the next call retry

  const $ = cheerio.load(html);

  // Redirected straight to an entity page matching what we asked for — trust it directly
  // rather than trying to parse it as a results listing (see comment above).
  const redirectMatch = new URL(finalUrl).pathname.match(hrefPattern);
  if (redirectMatch) {
    const title = $("h1").first().text().trim();
    const direct: EntityRef = { slug: redirectMatch[1], id: redirectMatch[2], name: title || query };
    cappedSet(tmSearchCache, cacheKey, direct, TM_SEARCH_CACHE_MAX);
    setCached(dbKey, { ref: direct }, TM_SEARCH_TTL_MS);
    onCandidates?.([direct]);
    return direct;
  }

  const candidates: EntityRef[] = [];

  // Collect every anchor matching the requested entity type — TM's search page often lists
  // several same-named people/clubs, and the first hit isn't necessarily the one we asked for
  // (e.g. a common name like "Bernardo Silva" can match an unrelated lower-league player).
  $("a[href]").each((_, el) => {
    const href = $(el).attr("href") ?? "";
    const m = href.match(hrefPattern);
    if (!m) return;
    const name = $(el).text().trim();
    if (!name) return;
    candidates.push({ slug: m[1], id: m[2], name });
  });

  onCandidates?.(candidates);

  const best = pickBestMatch(query, candidates);

  // Only cache/persist non-null results — a null here can come from a transient network
  // hiccup, a one-off block, or TM's search genuinely not having this query, and caching it
  // (especially in the unbounded-lifetime in-memory map) would silently disable this
  // club/player's TM lookup — supplement AND squad-reconciliation filtering — for as long as
  // the process stays warm. Re-running the search is cheap (one HTTP call), so just retry.
  if (best !== null) {
    cappedSet(tmSearchCache, cacheKey, best, TM_SEARCH_CACHE_MAX);
    setCached(dbKey, { ref: best }, TM_SEARCH_TTL_MS);
  }
  return best;
}

// Club links: /{slug}/startseite/verein/{id}
const CLUB_HREF  = /^\/([^/]+)\/startseite\/verein\/(\d+)/;
// Player links: /{slug}/profil/spieler/{id}
const PLAYER_HREF = /^\/([^/]+)\/profil\/spieler\/(\d+)/;

// Resolves a player's TM EntityRef, checking players.tm_ref before falling
// through to the generic tmSearch. Stores the result permanently in players.tm_ref
// so subsequent lookups skip TM entirely (slugs and IDs are stable for years).
// Phase B (identity layer, shadow mode only): scores every search candidate through the
// identity layer and logs/stores the result, but never changes what resolvePlayerRef
// returns. Club field is deliberately not captured here — TM's search results page
// doesn't carry one without a second per-candidate page fetch, so this scores on name
// similarity only (weaker signal than SofaScore/TheSportsDB, flagged in the log line).
async function shadowMatchTransfermarkt(
  playerId: number,
  anchor: CandidateAnchor,
  candidates: EntityRef[],
  legacyPick: EntityRef | null
): Promise<void> {
  const scored = candidates.map((c) => ({ externalId: c.id, externalSlug: c.slug, name: c.name }));
  const internalId = await resolvePlayerIdentity(anchor, "fdorg", String(playerId));
  const result = await scoreAndStore(internalId, anchor, "transfermarkt", scored, playerId);
  const legacyPickId = legacyPick?.id ?? "none";
  const resolverPickId = result.bestCandidate?.externalId ?? "none";
  console.log(
    `[identity] source=transfermarkt fdId=${playerId} name="${anchor.name}" legacyPick=${legacyPickId} ` +
    `resolverPick=${resolverPickId} agree=${legacyPickId === resolverPickId} ` +
    `confidence=${result.confidence.toFixed(2)} verdict=${result.verdict} candidates=${candidates.length} evidenceFields=name`
  );
}

export async function resolvePlayerRef(playerId: number | undefined, playerName: string, anchor?: CandidateAnchor): Promise<EntityRef | null> {
  if (playerId) {
    try {
      const { data } = await getClient()
        .from("players")
        .select("tm_ref")
        .eq("id", playerId)
        .maybeSingle();
      if (data?.tm_ref) {
        const ref = data.tm_ref as EntityRef;
        cappedSet(tmSearchCache, `${PLAYER_HREF.source}:${playerName}`, ref, TM_SEARCH_CACHE_MAX);
        return ref;
      }
    } catch {}
  }

  // Phase C (on mode only): trust a confidently-pinned identity match over the live
  // tmSearch heuristic below, skipping it entirely. Still persists to players.tm_ref the
  // same way the search-based path does, so subsequent calls hit the fast cache-miss
  // check above. Falls through when nothing is pinned (including in shadow mode, which
  // never reaches this branch — it only logs, never changes the return value). Only
  // reachable when an anchor was supplied — scrapeTransfermarktPlayerHonours calls this
  // function without one, so that call site always uses the legacy path regardless.
  if (getIdentityMode() === "on" && anchor && playerId) {
    const internalId = await resolvePlayerIdentity(anchor, "fdorg", String(playerId));
    const pinned = await resolveSourceRef(internalId, "transfermarkt");
    if (pinned && pinned.external_id) {
      const ref: EntityRef = {
        id: pinned.external_id,
        slug: pinned.external_slug ?? "",
        name: pinned.external_name ?? playerName,
      };
      console.log(`[identity] source=transfermarkt fdId=${playerId} using pinned ref ${ref.id} (confidence=${pinned.confidence})`);
      cappedSet(tmSearchCache, `${PLAYER_HREF.source}:${playerName}`, ref, TM_SEARCH_CACHE_MAX);
      getClient()
        .from("players")
        .update({ tm_ref: ref })
        .eq("id", playerId)
        .then(({ error }) => { if (error) console.error("[playerCache] tm_ref write failed:", error.message); });
      return ref;
    }
  }

  let shadowCandidates: EntityRef[] = [];
  const ref = await tmSearch(playerName, PLAYER_HREF, (c) => { shadowCandidates = c; });

  if (getIdentityMode() !== "off" && anchor && playerId && shadowCandidates.length > 0) {
    waitUntil(
      shadowMatchTransfermarkt(playerId, anchor, shadowCandidates, ref).catch((e) =>
        console.warn(`[identity] transfermarkt shadow error for fdId=${playerId}: ${(e as Error).message}`)
      )
    );
  }

  if (ref && playerId) {
    getClient()
      .from("players")
      .update({ tm_ref: ref })
      .eq("id", playerId)
      .then(({ error }) => { if (error) console.error("[playerCache] tm_ref write failed:", error.message); });
  }

  return ref;
}

// ── Honours page scraper ──────────────────────────────────────────────────────

const CATEGORY_MAP: [string, string][] = [
  ["international", "European"],
  ["european", "European"],
  ["continental", "European"],
  ["world", "International"],
  ["confederation", "European"],
  ["national", "Domestic"],
  ["domestic", "Domestic"],
  ["league", "Domestic"],
  ["cup", "Domestic"],
  ["super", "Domestic"],
  ["shield", "Domestic"],
  ["other", "Other"],
];

function mapCategory(text: string): string {
  const lower = text.toLowerCase();
  for (const [key, val] of CATEGORY_MAP) {
    if (lower.includes(key)) return val;
  }
  return "Domestic";
}

function extractYears(text: string): string[] {
  return [
    ...new Set(
      Array.from(text.matchAll(/\b(\d{4}(?:[\/\-–]\d{2,4})?)\b/g))
        .map((m) => m[1])
        .filter((y) => {
          const yr = parseInt(y.slice(0, 4), 10);
          return yr > 1870 && yr < 2100;
        })
    ),
  ];
}

// Parse the /erfolge/ honours page HTML.
// Transfermarkt renders grouped sections (one per category) each containing
// a list of trophies. The exact class names have changed over time, so we
// try several selector patterns and fall back gracefully.
function parseHonoursHtml(html: string): ClubTrophy[] {
  const $ = cheerio.load(html);
  const trophies: ClubTrophy[] = [];

  // Strategy A: modern trophyList layout (post-2022 redesign)
  let foundA = false;
  $(".trophyList").each((_, list) => {
    // Category heading sits just before the list in a box-header
    const boxHeader = $(list).closest(".box").find(".content-box-headline, .box-header h2").first().text().trim();
    const category = mapCategory(boxHeader || "domestic");

    $(list).find(".trophyListItem, li").each((_, item) => {
      const name = $(item).find("h2 a, .trophyListItem-title, h3 a").first().text().trim()
        || $(item).children("h2, h3").first().text().trim();
      if (!name || name.length < 3) return;

      const sub = $(item).find(".trophyListItem-details, .trophyListItem-subheadline").text();
      const countMatch = sub.match(/(\d+)\s*(?:×|time|mal|x)/i) ?? sub.match(/×\s*(\d+)/i);

      const years: string[] = [];
      $(item).find("ul li, .season").each((_, li) => {
        const yr = $(li).text().trim();
        if (/^\d{4}/.test(yr)) years.push(yr);
      });

      const count = countMatch ? parseInt(countMatch[1], 10) : Math.max(years.length, 1);
      if (count === 0 && years.length === 0) return;

      trophies.push({ category, name, count: Math.max(count, years.length), years });
      foundA = true;
    });
  });

  if (foundA) return trophies;

  // Strategy B: classic layout — .box wrappers with data-id or .success-title items
  $(".box").each((_, box) => {
    const heading = $(box).find(".content-box-headline, h2.box-headline").first().text().trim();
    if (!heading) return;
    const category = mapCategory(heading);

    // Each trophy is either a .erfolg row or a standalone element with a title + count
    $(box).find("tr, .erfolg-box, li.erfolg").each((_, row) => {
      const name =
        $(row).find(".hauptlink a, .success-title").first().text().trim() ||
        $(row).find("td").eq(0).text().trim();
      if (!name || name.length < 3) return;

      const countText = $(row).find("td").eq(1).text().trim() || "";
      const countMatch = countText.match(/(\d+)/);
      const years = extractYears($(row).text());
      const count = countMatch ? parseInt(countMatch[1], 10) : Math.max(years.length, 1);

      trophies.push({ category, name, count: Math.max(count, years.length), years });
    });
  });

  return trophies;
}

// ── Player URL discovery delegated to tmSearch ────────────────────────────────

// ── Player career stats ───────────────────────────────────────────────────────

export interface TmCareerRow {
  season: string;
  team: string;
  competition: string;
  appearances: number;
  goals: number;
  assists: number;
  minutesPlayed?: number;
  yellowCards?: number;
  redCards?: number;
}

// TM's leistungsdaten page is now client-side rendered (no server-side table).
// Use TM's internal JSON API instead: /ceapi/player/{id}/performance
// Returns current-season stats for ALL competitions including domestic cups.
async function fetchTmPerformanceJson(
  playerId: string,
  teamName: string
): Promise<TmCareerRow[]> {
  const url = `${BASE}/ceapi/player/${playerId}/performance`;
  const res = await fetch(url, {
    headers: {
      ...HEADERS,
      Accept: "application/json, text/plain, */*",
      Referer: `${BASE}/`,
    },
    signal: AbortSignal.timeout(6_000),
    redirect: "follow",
  }).catch(() => null);

  if (!res) { console.warn(`[transfermarkt] ceapi network error for player ${playerId}`); return []; }
  if (!res.ok) { console.warn(`[transfermarkt] ceapi HTTP ${res.status} for player ${playerId}`); return []; }
  const text = await res.text();

  let data: Record<string, any>;
  try { data = JSON.parse(text); } catch { return []; }

  // TM season format: "25/26" → "2025/26"
  function expandSeason(s: string): string {
    const m = s.match(/^(\d{2})\/(\d{2})$/);
    return m ? `20${m[1]}/${m[2]}` : s;
  }

  const rows: TmCareerRow[] = [];
  for (const entry of Object.values(data) as any[]) {
    const apps: number = entry.gamesPlayed ?? 0;
    if (!entry.nameSeason || !entry.competitionDescription || apps === 0) continue;
    rows.push({
      season: expandSeason(entry.nameSeason as string),
      team: teamName,
      competition: entry.competitionDescription as string,
      appearances: apps,
      goals: entry.goalsScored ?? 0,
      assists: entry.assists ?? 0,
      minutesPlayed: entry.minutesPlayed ?? undefined,
      yellowCards: entry.yellowCards ?? undefined,
      redCards: entry.redCards ?? undefined,
    });
  }
  return rows;
}

// ── Public API ────────────────────────────────────────────────────────────────

/** Resolve a club's Transfermarkt slug and numeric ID for use in schedule pages. */
export async function getTmClubRef(clubName: string): Promise<{ slug: string; id: string } | null> {
  const ref = await resolveClubRef(clubName);
  if (!ref) return null;
  return { slug: ref.slug, id: ref.id };
}

export async function scrapeTransfermarktPlayerStats(
  playerName: string,
  currentTeam = "",
  playerId?: number,
  identityAnchor?: CandidateAnchor
): Promise<TmCareerRow[]> {
  // No reliable club name to label rows with — never fall back to the player's own name
  // (that produced rows like team: "Javi Galán") or the caller's best guess at "current
  // team" when it's actually missing (that produced rows like team: "Spain" for Premier
  // League fixtures, when fd.org briefly reports a player's national team as their
  // "currentTeam" around international windows). No trustworthy label means no TM fallback.
  if (!currentTeam) {
    console.log(`[transfermarkt] No reliable team name for "${playerName}" — skipping TM fallback`);
    return [];
  }

  const player = await resolvePlayerRef(playerId, playerName, identityAnchor);
  if (!player) {
    console.log(`[transfermarkt] Player not found for "${playerName}"`);
    return [];
  }
  console.log(`[transfermarkt] Found player "${player.name}" (id=${player.id})`);

  await sleep(200);

  // Use TM's JSON API which returns current-season stats across all competitions
  // (including domestic cups that the football-data.org scorers endpoint misses).
  const rows = await fetchTmPerformanceJson(player.id, currentTeam);
  console.log(`[transfermarkt] ${playerName} → ${rows.length} current-season rows via ceapi`);
  return rows;
}

export async function scrapeTransfermarktHonours(teamName: string): Promise<ClubTrophy[]> {
  const club = await resolveClubRef(teamName);
  if (!club) {
    console.log(`[transfermarkt] Club not found for "${teamName}"`);
    return [];
  }
  console.log(`[transfermarkt] Found club "${club.name}" (id=${club.id})`);

  await sleep(200);

  const honoursUrl = `${BASE}/${club.slug}/erfolge/verein/${club.id}`;
  const html = await tmFetch(honoursUrl);
  if (!html) return [];

  const trophies = parseHonoursHtml(html);
  console.log(`[transfermarkt] ${teamName} → ${trophies.length} trophies`);
  return trophies;
}

export async function scrapeTransfermarktPlayerHonours(playerName: string, playerId?: number): Promise<ClubTrophy[]> {
  const player = await resolvePlayerRef(playerId, playerName);
  if (!player) {
    console.log(`[transfermarkt] Player not found for honours "${playerName}"`);
    return [];
  }
  console.log(`[transfermarkt] Found player "${player.name}" (id=${player.id}) for honours`);

  await sleep(200);

  const honoursUrl = `${BASE}/${player.slug}/erfolge/spieler/${player.id}`;
  const html = await tmFetch(honoursUrl);
  if (!html) return [];

  const raw = parseHonoursHtml(html);
  // TM player achievement pages list each year as a separate <li>, causing
  // year strings like "25/26" or "2024" to be parsed as trophy names.
  // Filter them out — real trophy names contain at least one non-digit letter.
  const trophies = raw.filter(t => /[a-zA-Z]/.test(t.name));
  console.log(`[transfermarkt] ${playerName} → ${trophies.length} player honours (${raw.length - trophies.length} year-only entries filtered)`);
  return trophies;
}

// ── Club squad scraper ────────────────────────────────────────────────────────
// Fetches TM's /kader/ (squad) page for a club and returns every registered player.
// Used to supplement fd.org squad data which can be incomplete for some leagues.

export interface TmSquadPlayer {
  name: string;
  position: string; // fd.org-style position string or generic fallback
  tmId: number;
  tmSlug: string;
}

// Map TM full-text position labels (as they appear on the /kader/ page) to the
// same strings that fd.org uses so getRole() can process them directly.
const TM_POS_MAP: Record<string, string> = {
  "goalkeeper":          "Goalkeeper",
  "centre-back":         "Centre-Back",
  "center-back":         "Centre-Back",
  "central defence":     "Centre-Back",
  "sweeper":             "Sweeper",
  "left-back":           "Left-Back",
  "right-back":          "Right-Back",
  "wing-back left":      "Wing-Back (Left)",
  "wing-back right":     "Wing-Back (Right)",
  "left wing-back":      "Wing-Back (Left)",
  "right wing-back":     "Wing-Back (Right)",
  "defensive midfield":  "Defensive Midfield",
  "central midfield":    "Central Midfield",
  "attacking midfield":  "Attacking Midfield",
  "left midfield":       "Left Midfield",
  "right midfield":      "Right Midfield",
  "left winger":         "Left Winger",
  "right winger":        "Right Winger",
  "second striker":      "Second Striker",
  "centre-forward":      "Centre-Forward",
  "center-forward":      "Centre-Forward",
  "striker":             "Centre-Forward",
};

function mapTmPosition(raw: string): string {
  const lower = raw.toLowerCase().trim();
  if (TM_POS_MAP[lower]) return TM_POS_MAP[lower];
  // Partial-match fallback
  if (lower.includes("goalkeeper") || lower === "gk") return "Goalkeeper";
  if (lower.includes("back") || lower.includes("defence") || lower.includes("defense") || lower === "cb" || lower === "lb" || lower === "rb") return "Defence";
  if (lower.includes("midfield") || lower === "dm" || lower === "cm" || lower === "am") return "Midfield";
  if (lower.includes("forward") || lower.includes("winger") || lower.includes("striker") || lower === "fw") return "Offence";
  return "Midfield";
}

// TM /kader/ squad page rows: player links matching PLAYER_HREF plus the position
// text that appears in a sibling cell within the same <tr>.
function parseTmSquadHtml(html: string): TmSquadPlayer[] {
  const $ = cheerio.load(html);
  const players: TmSquadPlayer[] = [];
  const seen = new Set<string>();

  // Walk every row in the items table; each player row has a .hauptlink anchor
  // linking to their profile and a position label in an adjacent cell.
  $("table.items tbody tr").each((_, tr) => {
    // Player name from the hauptlink anchor — skip rows with no player link
    const anchor = $(tr).find("td.hauptlink a[href]").first();
    if (!anchor.length) return;

    const href = anchor.attr("href") ?? "";
    const hrefMatch = href.match(PLAYER_HREF);
    if (!hrefMatch) return;

    const name = anchor.text().trim();
    if (!name || name.length < 2 || seen.has(name)) return;
    seen.add(name);

    // Position from the "posrela" cell (abbreviated text in a nested <td>)
    // or from cells that contain only a position string.
    const posCell = $(tr).find("td.posrela");
    const posText = posCell.find("td").last().text().trim() || posCell.text().trim();

    players.push({
      name,
      position: mapTmPosition(posText) || "Midfield",
      tmSlug: hrefMatch[1],
      tmId: parseInt(hrefMatch[2], 10),
    });
  });

  return players;
}

const TM_SQUAD_TTL_MS = 24 * 60 * 60 * 1000; // 24 h — squads change at most at transfer deadline

// Maps fd.org club names → TM search queries for clubs whose names don't match TM's catalogue.
// Only needed when fd.org uses a different canonical name than TM (prefixes, year suffixes, etc.)
export const TM_CLUB_NAME_ALIASES: Record<string, string> = {
  // Serie A
  "FC Internazionale Milano": "Inter Milan",
  "ACF Fiorentina": "Fiorentina",
  "Atalanta BC": "Atalanta",
  "Bologna FC 1909": "Bologna",
  "Cagliari Calcio": "Cagliari",
  "Genoa CFC": "Genoa",
  "Juventus FC": "Juventus",
  "SS Lazio": "Lazio",
  "SSC Napoli": "Napoli",
  "Parma Calcio 1913": "Parma",
  "Udinese Calcio": "Udinese",
  "Frosinone Calcio": "Frosinone",
  "US Sassuolo Calcio": "Sassuolo",
  "US Lecce": "Lecce",
  "Venezia FC": "Venezia",
  "Como 1907": "Como",
  // Bundesliga
  "1. FC Köln": "FC Köln",
  "TSG 1899 Hoffenheim": "Hoffenheim",
  "1. FSV Mainz 05": "Mainz 05",
  "FC St. Pauli 1910": "FC St. Pauli",
  "1. FC Union Berlin": "Union Berlin",
  "1. FC Heidenheim 1846": "Heidenheim",
  "FC Bayern München": "Bayern Munich",
  // La Liga
  "Club Atlético de Madrid": "Atletico Madrid",
  "RCD Espanyol de Barcelona": "Espanyol",
  "Real Betis Balompié": "Real Betis",
  "Real Sociedad de Fútbol": "Real Sociedad",
  "Deportivo Alavés": "Deportivo Alavés",
  "Rayo Vallecano de Madrid": "Rayo Vallecano",
  // Ligue 1
  "Paris Saint-Germain FC": "Paris Saint-Germain",
  // "Stade Rennes" reads as correct but doesn't substring-match TM's actual name ("Stade
  // Rennais FC") in pickBestMatch — "Rennes" (city) vs "Rennais" (club's adjectival form)
  // aren't substrings of each other. Verified against TM's live search results.
  "Stade Rennais FC 1901": "Stade Rennais",
  "AS Monaco FC": "AS Monaco",
  "RC Strasbourg Alsace": "RC Strasbourg",
  "ES Troyes AC": "Troyes",
  // "Racing Lens" likewise doesn't substring-match TM's actual name ("RC Lens").
  "Racing Club de Lens": "RC Lens",
  "Stade Brestois 29": "Stade Brest",
  "Olympique Lyonnais": "Olympique Lyonnais",
  "Lille OSC": "LOSC Lille",
  // Eredivisie
  "AFC Ajax": "Ajax",
  "FC Twente '65": "FC Twente",
  "SC Cambuur-Leeuwarden": "SC Cambuur",
  "Willem II Tilburg": "Willem II",
  "ADO Den Haag": "ADO Den Haag",
  // Brasileirão
  "CA Mineiro": "Atletico Mineiro",
  "Grêmio FBPA": "Grêmio",
  "CA Paranaense": "Atletico Paranaense",
  "SE Palmeiras": "Palmeiras",
  "Botafogo FR": "Botafogo",
  "Cruzeiro EC": "Cruzeiro",
  "Chapecoense AF": "Chapecoense",
  "SC Corinthians Paulista": "Corinthians",
  "CR Vasco da Gama": "Vasco da Gama",
  "EC Bahia": "Bahia",
  "EC Vitória": "Vitória",
  "SC Internacional": "Internacional",
  "Fluminense FC": "Fluminense",
  "Santos FC": "Santos",
  "São Paulo FC": "São Paulo",
  "Coritiba FBC": "Coritiba",
  "Clube do Remo": "Clube do Remo",
  "Mirassol FC": "Mirassol",
  // Primeira Liga
  "Sport Lisboa e Benfica": "SL Benfica",
  "Sporting Clube de Portugal": "Sporting CP",
  "Sporting Clube de Braga": "SC Braga",
  "GD Estoril Praia": "Estoril",
  "Moreirense FC": "Moreirense",
  "Gil Vicente FC": "Gil Vicente",
  "Vitória SC": "Vitória SC",
  "FC Arouca": "Arouca",
  "CF Estrela da Amadora": "Estrela Amadora",
  // Premier League
  "Brighton & Hove Albion FC": "Brighton & Hove Albion",
  "Wolverhampton Wanderers FC": "Wolverhampton Wanderers",
  // These three return zero candidates from TM's search for the raw fd.org name (not a
  // substring-matching issue like the ones above — TM's search just doesn't resolve the
  // "FC"-suffixed query at all for these). Verified against TM's live search results.
  "Newcastle United FC": "Newcastle United",
  "Tottenham Hotspur FC": "Tottenham Hotspur",
  "Coventry City FC": "Coventry City",
  // La Liga — "Real Racing Club de Santander" (fd.org's full legal name) returns no
  // results from TM's search at all; TM's actual club name is just "Racing Santander".
  "Real Racing Club de Santander": "Racing Santander",
};

/** Resolve TM search query for a club: try raw name, fall back to alias if not found. */
async function resolveClubRef(clubName: string): Promise<EntityRef | null> {
  const ref = await tmSearch(clubName, CLUB_HREF);
  if (ref) return ref;
  const alias = TM_CLUB_NAME_ALIASES[clubName];
  if (!alias) return null;
  console.log(`[transfermarkt] Retrying "${clubName}" as "${alias}"`);
  return tmSearch(alias, CLUB_HREF);
}

export async function getTmClubSquad(clubName: string, season: number): Promise<TmSquadPlayer[]> {
  const club = await resolveClubRef(clubName);
  if (!club) {
    console.log(`[transfermarkt] Club not found for squad "${clubName}"`);
    return [];
  }

  const dbKey = `/tm-squad/${club.id}/${season}`;
  const cached = await getCached(dbKey);
  if (cached) return cached as TmSquadPlayer[];

  await sleep(200);

  const url = `${BASE}/${club.slug}/kader/verein/${club.id}/saison_id/${season}`;
  const html = await tmFetch(url);
  if (!html) {
    console.log(`[transfermarkt] Squad page unavailable for "${clubName}" (${url})`);
    return [];
  }

  const players = parseTmSquadHtml(html);
  console.log(`[transfermarkt] ${clubName} → ${players.length} players from squad page (season ${season})`);

  if (players.length > 0) setCached(dbKey, players, TM_SQUAD_TTL_MS);
  return players;
}
