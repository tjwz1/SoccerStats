import fetch from "node-fetch";
import https from "https";
import { waitUntil } from "@vercel/functions";
import { MOCK_COMPETITIONS, MOCK_TEAMS, MOCK_LINEUP, MOCK_PLAYER_STATS } from "./mockData";
import { fetchPhotos, teamKeyword } from "./theSportsDb";
import { fetchFplPhotos } from "./fplPhotos";
import { fetchSofaScorePhotos } from "./sofaScorePhotos";
import { fetchSofaScoreSquadStats, normSquadStatsName, type SquadStatLine } from "./sofaScoreSquadStats";
import { getCached, getAnyCached, setCached, deleteCached, FOREVER_TTL_MS } from "../db/apiCache";
import { getWikiStats, getWikiStatsBatch, setWikiStats, clearPlayerCareer, hasStaleAssistSignature, type WikiCareerRow } from "../db/wikiCareerCache";
import { getWikiTrophies, setWikiTrophies, getTmCupChecked, setTmCupChecked } from "../db/wikiTrophyCache";
import { fetchPlayerWikiData, getWcSquadFromWiki, getEcSquadFromWiki, getWcKnockoutStatus, getWcR16Pairings } from "./wikiStats";
import { scrapeTransfermarktPlayerStats, scrapeTransfermarktPlayerHonours, getTmClubSquad, resolvePlayerRef, type TmCareerRow, type TmSquadPlayer } from "./transfermarktScraper";
import { fetchWorldFootballCareer, type WfCareerRow } from "./worldFootball";
import { fetchSofaScoreCareer } from "./sofaScoreCareer";
import type { CandidateAnchor } from "./identity/nameMatch";
import { getIdentityMode, resolvePlayerIdentity } from "./identity/resolver";
import { getIdentity, type PlayerSourceRef } from "./identity/identityStore";
import type { ClubTrophy as TmClubTrophy, KnockoutStatus } from "./wikiStats";
import type { Trophy } from "../db/wikiTrophyCache";
import {
  isEspnLeague, getEspnLeagueConfig, getEspnCurrentSeason,
  getEspnTeams, getEspnStandings, getEspnScorers,
  getEspnTeamSchedule, getEspnCompetitionFixtures, getEspnTeamDataForLineup,
  ESPN_LEAGUES,
} from "./espnService";

// Map competition display names (both API and Wikipedia variants) to canonical identifiers
const COMP_CANONICAL: Record<string, string> = {
  "premier league": "premierleague",
  "la liga": "laliga",
  "primera división": "laliga",
  "primera division": "laliga",
  "bundesliga": "bundesliga",
  "1. bundesliga": "bundesliga",
  "serie a": "seriea",
  "ligue 1": "ligue1",
  "eredivisie": "eredivisie",
  "brasileirão": "brasileirao",
  "campeonato brasileiro série a": "brasileirao",
  "primeira liga": "primeiraliga",
  "liga portugal": "primeiraliga",
  "championship": "championship",
  "champions league": "championsleague",
  "uefa champions league": "championsleague",
  "europa league": "europaleague",
  "uefa europa league": "europaleague",
  "copa libertadores": "copaliber",
  "world cup": "worldcup",
  "fifa world cup": "worldcup",
  "copa mundial": "worldcup",
  "copa mundial de la fifa": "worldcup",
  "euro": "uefaeuro",
  "euros": "uefaeuro",
  "european championship": "uefaeuro",
  "uefa european championship": "uefaeuro",
  "uefa euro": "uefaeuro",
  "copa america": "copaamerica",
  "conmebol copa america": "copaamerica",
  "africa cup of nations": "afcon",
  "african cup of nations": "afcon",
  "afcon": "afcon",
};

function normalizeComp(name: string): string {
  const lower = name.toLowerCase().trim();
  return COMP_CANONICAL[lower] ?? lower.replace(/[^a-z0-9]/g, "");
}

const BASE_URL = "https://api.football-data.org/v4";

function apiKey() { return process.env.FOOTBALL_API_KEY; }
function useMock() { return !apiKey(); }

// During transfer windows (June–September and January) squad data changes frequently;
// use a 4h TTL so departing/arriving players appear within a few hours of fd.org updating.
// Outside windows, 24h is fine — squads are stable.
function getSquadTTL(): number {
  const m = new Date().getMonth() + 1; // 1–12
  return (m >= 6 && m <= 9) || m === 1 ? 4 * 60 * 60 * 1000 : 24 * 60 * 60 * 1000;
}

// Shared name-matching helpers for reconciling fd.org's squad against scraper supplements
// (Transfermarkt/Wikipedia). Pure + module-scoped so they're usable both early (squad
// reconciliation, before the XI is built) and late (addMissing supplement) in getTeamLineup().
function normPlayerName(n: string): string {
  return n.toLowerCase()
    .normalize("NFD").replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z\s]/g, "").trim().replace(/\s+/g, " ");
}
function playerNamesMatch(a: string, b: string): boolean {
  if (a === b) return true;
  const aT = a.split(" "), bT = b.split(" ");
  const aLast = aT[aT.length - 1], bLast = bT[bT.length - 1];
  if (aLast.length >= 4 && aLast === bLast) return true;
  for (const tok of aT) if (tok.length >= 5 && bT.includes(tok)) return true;
  return false;
}
const SCORERS_CURRENT_TTL_MS = 2 * 60 * 1000;   // 2 min — fd.org updates scorers every ~2-5 min during live matches

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Deduplicates concurrent live fetches so two requests racing on the same uncached
// path share one HTTP call instead of both 429-ing.
// NOTE: deduplication is per-instance only — concurrent cold misses across different
// Vercel instances can still result in duplicate fd.org calls. At scale, move this
// coordination into a shared Supabase "claim" row or an upstream caching proxy.
const inflight = new Map<string, Promise<unknown>>();

// Skip TLS verification for football-data.org — their certificate chain is
// incomplete on some Node.js builds (Windows in particular).
const fdAgent = new https.Agent({ rejectUnauthorized: false });

// Raw HTTP fetch from fd.org — retries on 429, caches result.
// The inflight map entry is cleaned up in the finally block.
async function doFetch(path: string, ttlMs?: number): Promise<unknown> {
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const res = await fetch(`${BASE_URL}${path}`, {
        headers: { "X-Auth-Token": apiKey()! },
        agent: fdAgent,
      } as Parameters<typeof fetch>[1]);
      if (res.status === 429) {
        const waitMs = 30_000; // capped so Vercel functions can still respond; SWR routes serve stale meanwhile
        console.warn(`[footballApi] Rate limited on ${path} (attempt ${attempt + 1}), waiting ${waitMs / 1000}s…`);
        if (attempt < 2) await sleep(waitMs);
        continue;
      }
      if (!res.ok) throw new Error(`API error ${res.status}: ${res.statusText}`);
      const data = await res.json();
      // If the response contains upcoming matches with TBD teams, cap the cache TTL at
      // 1 minute so they expire quickly and get resolved on the next request.
      const now = Date.now();
      const hasTBDUpcoming = Array.isArray((data as any)?.matches) &&
        (data as any).matches.some((m: any) =>
          new Date(m.utcDate).getTime() > now && (!m.homeTeam?.name || !m.awayTeam?.name)
        );
      const cacheWrite = setCached(path, data, hasTBDUpcoming ? Math.min(ttlMs ?? 60_000, 60_000) : ttlMs);
      if (process.env.VERCEL) {
        // waitUntil (not awaited): takes one Supabase round trip off every cold upstream
        // fetch's response time without risking the write — the memory cache (inside
        // setCached) is still written synchronously before this returns. waitUntil is a
        // no-op outside a Vercel invocation, so off-Vercel callers still await below —
        // a one-shot script (e.g. check-squad-overlaps.ts) that calls process.exit()
        // right after its main() resolves would otherwise race this write and drop it,
        // since nothing there keeps the process alive the way Vercel's runtime does.
        waitUntil(cacheWrite);
      } else {
        await cacheWrite;
      }
      return data;
    }
    throw new Error("API error 429: Too Many Requests");
  } finally {
    inflight.delete(path);
  }
}

// Fetch with conditional stale-while-revalidate.
// SWR (serve stale + background refresh) is ONLY used for FOREVER_TTL_MS data (past seasons),
// where the data is immutable and stale serving is safe. For all shorter TTLs we wait for
// fresh data — serverless background refreshes are unreliable (the function is killed once the
// response is sent), so SWR on short-TTL data causes stale TBD teams / missing results to
// persist indefinitely in Supabase.
async function apiFetch(path: string, ttlMs?: number): Promise<unknown> {
  const hit = await getAnyCached(path);

  if (hit !== null) {
    if (!hit.stale) return hit.data; // always serve fresh immediately

    const isImmutable = ttlMs !== undefined && ttlMs >= FOREVER_TTL_MS;
    if (!inflight.has(path)) {
      const p = doFetch(path, ttlMs);
      inflight.set(path, p);
      if (isImmutable) {
        // Safe to fire-and-forget for immutable past-season data.
        p.catch((e) => console.error(`[footballApi] background refresh failed for ${path}:`, e.message));
      }
    }
    // Immutable data: serve stale immediately while the refresh runs in background.
    // Current-season data: wait for fresh so TBD teams / new results are visible immediately.
    if (isImmutable) return hit.data;
    return inflight.get(path)!;
  }

  // No cached entry at all — must wait for a live fetch.
  if (inflight.has(path)) return inflight.get(path)!;
  const p = doFetch(path, ttlMs);
  inflight.set(path, p);
  return p;
}

// ── Position role mapping ─────────────────────────────────────────────────
type Role = "GK" | "RB" | "CB" | "LB" | "DM" | "CM" | "AM" | "RW" | "LW" | "CF";

const ROLE_MAP: Record<string, Role> = {
  "Goalkeeper": "GK",
  "Centre-Back": "CB", "Sweeper": "CB",
  "Right-Back": "RB", "Wing-Back (Right)": "RB",
  "Left-Back": "LB", "Wing-Back (Left)": "LB",
  "Defence": "CB",            // generic fallback
  "Defensive Midfield": "DM",
  "Central Midfield": "CM",
  "Midfield": "CM",           // generic fallback
  "Attacking Midfield": "AM",
  "Right Winger": "RW", "Right Midfield": "RW",
  "Left Winger": "LW",  "Left Midfield": "LW",
  "Second Striker": "CF", "Centre-Forward": "CF",
  "Offence": "CF",            // generic fallback
};

// Positions that have no specific detail (youth/reserve designations)
const GENERIC_POS = new Set(["Goalkeeper", "Defence", "Midfield", "Offence", null]);

function getRole(pos: string | null): Role | null {
  return pos ? (ROLE_MAP[pos] ?? null) : null;
}

function broadPosition(role: Role): "Goalkeeper" | "Defender" | "Midfielder" | "Attacker" {
  if (role === "GK") return "Goalkeeper";
  if (["RB", "CB", "LB"].includes(role)) return "Defender";
  if (["DM", "CM", "AM"].includes(role)) return "Midfielder";
  return "Attacker";
}

// Fetch total career appearances from the wiki cache for all squad members in parallel.
// Used as a secondary ranking signal for defenders/GKs absent from the scorers endpoint
// (the scorers API only includes players with at least one goal or assist).
// Single batch Supabase query instead of N parallel queries — ~10× faster for a typical squad.
async function fetchCareerAppTotals(squad: any[]): Promise<Map<number, number>> {
  const playerIds = squad.map((p: any) => p.id as number);
  const wikiMap = await getWikiStatsBatch(playerIds);
  const map = new Map<number, number>();
  for (const [id, rows] of wikiMap) {
    const total = rows.reduce((sum, r) => sum + (r.appearances ?? 0), 0);
    if (total > 0) map.set(id, total);
  }
  return map;
}

// ── Starting XI selection ─────────────────────────────────────────────────
type PickedPlayer = { player: any; role: Role };

function buildPool(
  squad: any[],
  photos: Record<number, string | null> = {},
  appearances: Map<number, number> = new Map(),
  careerApps: Map<number, number> = new Map()
): Record<Role, any[]> {
  const pool: Record<Role, any[]> = {
    GK: [], RB: [], CB: [], LB: [], DM: [], CM: [], AM: [], RW: [], LW: [], CF: [],
  };
  for (const p of squad) {
    const r = getRole(p.position);
    if (r) pool[r].push(p);
  }
  // Sort: specific position → current-season apps → photo → career total apps → shirt number
  // Photo is before careerApps: TheSportsDB coverage is a reliable "first-team player" signal
  // whereas careerApps from wiki may be 0 for players whose career table didn't parse.
  for (const role of Object.keys(pool) as Role[]) {
    pool[role].sort((a, b) => {
      const ag = GENERIC_POS.has(a.position) ? 1 : 0;
      const bg = GENERIC_POS.has(b.position) ? 1 : 0;
      if (ag !== bg) return ag - bg;
      const aApps = appearances.get(a.id) ?? 0;
      const bApps = appearances.get(b.id) ?? 0;
      if (aApps !== bApps) return bApps - aApps;
      const ap = photos[a.id] ? 0 : 1;
      const bp = photos[b.id] ? 0 : 1;
      if (ap !== bp) return ap - bp;
      // Wiki career totals — tiebreaker when both have (or lack) photos
      const aCareer = careerApps.get(a.id) ?? 0;
      const bCareer = careerApps.get(b.id) ?? 0;
      if (aCareer !== bCareer) return bCareer - aCareer;
      return (a.shirtNumber ?? 99) - (b.shirtNumber ?? 99);
    });
  }
  return pool;
}

function selectXI(
  squad: any[],
  photos: Record<number, string | null> = {},
  appearances: Map<number, number> = new Map(),
  careerApps: Map<number, number> = new Map()
): PickedPlayer[] {
  const pool = buildPool(squad, photos, appearances, careerApps);
  const pick = (role: Role, n: number): PickedPlayer[] =>
    pool[role].slice(0, n).map((p) => ({ player: p, role }));

  // GK
  const gk: PickedPlayer[] = pool.GK[0] ? [{ player: pool.GK[0], role: "GK" as Role }] : [];

  // Back line: RB+2CB+LB (standard), or fill missing FB slots with extra CBs
  const rb = pick("RB", 1);
  const lb = pick("LB", 1);
  const fbCount = rb.length + lb.length; // 0, 1, or 2
  const cbCount = fbCount === 2 ? 2 : fbCount === 1 ? 3 : 4;
  const cb = pick("CB", cbCount);
  const backs: PickedPlayer[] = [...rb, ...cb, ...lb];
  const nBack = backs.length;
  const outfieldSlots = 10 - nBack;

  let dm: PickedPlayer[] = [];
  let midLine: PickedPlayer[] = [];
  let attLine: PickedPlayer[] = [];

  const ids = (arr: PickedPlayer[]) => new Set(arr.map(x => x.player.id));

  // Use a dedicated DM row (4-x-y-1 style) only when CMs are scarce.
  // Teams with 3+ genuine CMs (e.g. Barça: Pedri+Frenkie+Fermín) get a proper
  // 4-3-3 so all three midfielders can start instead of being squeezed out by DMs.
  const useDMLine = pool.DM.length >= 1 &&
                    pool.CF.length >= 1 &&
                    (pool.LW.length >= 1 || pool.RW.length >= 1) &&
                    pool.CM.length < 3;

  if (useDMLine) {
    // ─ 4-x-y-1 style (dedicated DM line) ─
    dm = pick("DM", Math.min(pool.DM.length, 2));
    attLine = pick("CF", 1);
    const lw = pool.LW.length ? pick("LW", 1) : [];
    const rw = pool.RW.length ? pick("RW", 1) : [];

    const neededMid = outfieldSlots - dm.length - attLine.length - lw.length - rw.length;
    const used = ids([...gk, ...backs, ...dm, ...attLine, ...lw, ...rw]);
    const amcm: PickedPlayer[] = [...pool.AM, ...pool.CM]
      .filter(p => !used.has(p.id))
      .sort((a, b) => {
        const aApps = appearances.get(a.id) ?? 0;
        const bApps = appearances.get(b.id) ?? 0;
        if (aApps !== bApps) return bApps - aApps;
        const ap = photos[a.id] ? 0 : 1;
        const bp = photos[b.id] ? 0 : 1;
        if (ap !== bp) return ap - bp;
        const aCareer = careerApps.get(a.id) ?? 0;
        const bCareer = careerApps.get(b.id) ?? 0;
        return bCareer - aCareer;
      })
      .slice(0, neededMid)
      .map(p => ({ player: p, role: (getRole(p.position) ?? "CM") as Role }));

    midLine = [...lw, ...amcm, ...rw];
  } else {
    // ─ 4-3-3 style (no dedicated DM line) ─
    const lw = pick("LW", 1);
    const rw = pick("RW", 1);
    const cf = pick("CF", 1);
    attLine = [...lw, ...cf, ...rw];

    const neededMid = outfieldSlots - attLine.length;
    const used = ids([...gk, ...backs, ...attLine]);
    // Global sort across all midfield roles so appearances, then photo, decide who starts
    // regardless of whether they're DM, CM, or AM.
    midLine = [...pool.DM, ...pool.CM, ...pool.AM]
      .filter(p => !used.has(p.id))
      .sort((a, b) => {
        const aApps = appearances.get(a.id) ?? 0;
        const bApps = appearances.get(b.id) ?? 0;
        if (aApps !== bApps) return bApps - aApps;
        const ap = photos[a.id] ? 0 : 1;
        const bp = photos[b.id] ? 0 : 1;
        if (ap !== bp) return ap - bp;
        const aCareer = careerApps.get(a.id) ?? 0;
        const bCareer = careerApps.get(b.id) ?? 0;
        return bCareer - aCareer;
      })
      .slice(0, neededMid)
      // DMs placed in the flat midfield row get CM role so formationString sees "4-3-3"
      .map(p => ({ player: p, role: (getRole(p.position) === "DM" ? "CM" : getRole(p.position) ?? "CM") as Role }));
  }

  const xi: PickedPlayer[] = [...gk, ...backs, ...dm, ...midLine, ...attLine];

  // Safety fill: if squad is thin in a position, pull any remaining mapped player
  if (xi.length < 11) {
    const used = ids(xi);
    const extras = squad
      .filter(p => !used.has(p.id) && getRole(p.position) !== null)
      .sort((a, b) => (GENERIC_POS.has(a.position) ? 1 : 0) - (GENERIC_POS.has(b.position) ? 1 : 0))
      .slice(0, 11 - xi.length)
      .map(p => ({ player: p, role: getRole(p.position) as Role }));
    xi.push(...extras);
  }

  return xi;
}

function formationString(xi: PickedPlayer[]): string {
  const count = (roles: Role[]) => xi.filter(x => roles.includes(x.role)).length;
  const nBack = count(["RB", "CB", "LB"]);
  const nDM   = count(["DM"]);

  if (nDM > 0) {
    // DM row is separate; attacking-mid row = LW/AM/CM/RW; fwd row = CF
    const nMid = count(["CM", "AM", "LW", "RW"]);
    const nFwd = count(["CF"]);
    if (nMid > 0 && nFwd > 0) return `${nBack}-${nDM}-${nMid}-${nFwd}`;
    if (nMid > 0)              return `${nBack}-${nDM}-${nMid}`;
    return `${nBack}-${nDM}`;
  }
  // No DM row: pure mid = CM/AM; attack row = LW/CF/RW together
  const nMid = count(["CM", "AM"]);
  const nAtt = count(["LW", "CF", "RW"]);
  return `${nBack}-${nMid}-${nAtt}`;
}

// ── Photo cache (populated by getTeamLineup, consumed by getMatchLineups) ──
// Capped at 2000 entries to prevent unbounded growth across many team loads.
const PHOTO_CACHE_LIMIT = 2000;
const playerPhotoCache = new Map<number, string | null>();

function setPhotoCache(id: number, url: string | null) {
  if (playerPhotoCache.size >= PHOTO_CACHE_LIMIT && !playerPhotoCache.has(id)) {
    // Evict oldest entry (Maps preserve insertion order)
    playerPhotoCache.delete(playerPhotoCache.keys().next().value!);
  }
  playerPhotoCache.set(id, url);
}

// ── Match lineup types ────────────────────────────────────────────────────
export interface MatchLineupPlayer {
  id: number;
  name: string;
  position: string;      // broad: "Goalkeeper" | "Defender" | "Midfielder" | "Attacker"
  role: Role | null;     // specific: "GK" | "CB" | "LB" | "CM" etc.
  shirtNumber: number | null;
  photo: string | null;
}

export interface MatchLineups {
  homeTeamId: number;
  homeTeamName: string;
  awayTeamId: number;
  awayTeamName: string;
  homeFormation: string;
  awayFormation: string;
  homeStarters: MatchLineupPlayer[];
  awayStarters: MatchLineupPlayer[];
  homeBench: MatchLineupPlayer[];
  awayBench: MatchLineupPlayer[];
  hasData: boolean;
}

function positionBroad(pos: string | null): string {
  if (!pos) return "Midfielder";
  const r = getRole(pos);
  if (r) return broadPosition(r);
  const l = pos.toLowerCase();
  if (l.includes("goal")) return "Goalkeeper";
  if (l.includes("back") || l === "defence") return "Defender";
  if (l.includes("winger") || l.includes("forward") || l.includes("striker") || l === "offence") return "Attacker";
  return "Midfielder";
}

export async function getMatchLineups(matchId: number, status = "FINISHED"): Promise<MatchLineups> {
  // Use appropriate TTL based on match status so lineup data stays fresh until kickoff.
  // Upcoming (SCHEDULED/TIMED): 10 min — official lineups drop ~1 h before kickoff.
  // Live: 1 min — substitutions happen during the match.
  // Finished: cache forever — lineups don't change post-match.
  const ttl = status === "FINISHED" ? FOREVER_TTL_MS
    : ["IN_PLAY", "PAUSED"].includes(status) ? 60_000
    : 10 * 60_000;
  const data = await apiFetch(`/matches/${matchId}`, ttl) as any;

  const mapPlayer = (p: any): MatchLineupPlayer => {
    const role = getRole(p.position) ?? null;
    return {
      id: p.id ?? 0,
      name: p.name ?? "",
      position: positionBroad(p.position),
      role,
      shirtNumber: p.shirtNumber ?? null,
      photo: playerPhotoCache.get(p.id) ?? null,
    };
  };

  const homeLineup: any[] = data.homeTeam?.lineup ?? [];
  const awayLineup: any[] = data.awayTeam?.lineup ?? [];
  const homeBench: any[] = data.homeTeam?.bench ?? [];
  const awayBench: any[] = data.awayTeam?.bench ?? [];

  return {
    homeTeamId: data.homeTeam?.id ?? 0,
    homeTeamName: data.homeTeam?.name ?? "",
    awayTeamId: data.awayTeam?.id ?? 0,
    awayTeamName: data.awayTeam?.name ?? "",
    homeFormation: data.homeTeam?.formation ?? "",
    awayFormation: data.awayTeam?.formation ?? "",
    homeStarters: homeLineup.map(mapPlayer),
    awayStarters: awayLineup.map(mapPlayer),
    homeBench: homeBench.map(mapPlayer),
    awayBench: awayBench.map(mapPlayer),
    hasData: homeLineup.length > 0 || awayLineup.length > 0,
  };
}

// ── Public API ────────────────────────────────────────────────────────────
const COMP_DISPLAY_NAMES: Record<string, string> = {
  "Primera Division": "La Liga",
  "Campeonato Brasileiro Série A": "Brasileirão",
  "ELC": "Championship",
  "1. Bundesliga": "Bundesliga",
  "UEFA Champions League": "Champions League",
  "UEFA Europa League": "Europa League",
  "UEFA Europa Conference League": "Conference League",
  "Copa CONMEBOL Libertadores": "Copa Libertadores",
  "FIFA World Cup": "World Cup",
  "UEFA European Championship": "Euro",
  "European Championship": "Euro",
};

// ── Match detail ──────────────────────────────────────────────────────────

export interface MatchGoalEvent {
  minute: number;
  extraTime: number | null;
  team: "home" | "away";
  scorer: string;
  assist: string | null;
  type: "REGULAR" | "OWN_GOAL" | "PENALTY";
}

export interface MatchBookingEvent {
  minute: number;
  extraTime: number | null;
  team: "home" | "away";
  player: string;
  card: "YELLOW" | "YELLOW_RED" | "RED";
}

export interface MatchSubstitutionEvent {
  minute: number;
  extraTime: number | null;
  team: "home" | "away";
  playerOut: string;
  playerIn: string;
}

export interface MatchDetailData {
  id: number;
  status: string;
  htHome: number | null;
  htAway: number | null;
  ftHome: number | null;
  ftAway: number | null;
  goals: MatchGoalEvent[];
  bookings: MatchBookingEvent[];
  substitutions: MatchSubstitutionEvent[];
}

export async function getMatchDetail(matchId: number, status: string): Promise<MatchDetailData> {
  // Finished matches are immutable — cache forever. Live matches need fresh data.
  const ttl = status === "FINISHED" ? FOREVER_TTL_MS
    : ["IN_PLAY", "PAUSED"].includes(status) ? 60_000
    : 5 * 60_000;

  const data = await apiFetch(`/matches/${matchId}`, ttl) as any;

  const homeId: number = data?.homeTeam?.id ?? 0;

  return {
    id: data.id,
    status: data.status ?? status,
    htHome: data.score?.halfTime?.home ?? null,
    htAway: data.score?.halfTime?.away ?? null,
    ftHome: data.score?.fullTime?.home ?? null,
    ftAway: data.score?.fullTime?.away ?? null,
    goals: (data.goals ?? []).map((g: any): MatchGoalEvent => ({
      minute: g.minute ?? 0,
      extraTime: g.extraTime ?? null,
      team: (g.team?.id ?? 0) === homeId ? "home" : "away",
      scorer: g.scorer?.name ?? g.scorer?.shortName ?? "Unknown",
      assist: g.assist?.name ?? g.assist?.shortName ?? null,
      type: (g.type as MatchGoalEvent["type"]) ?? "REGULAR",
    })),
    bookings: (data.bookings ?? []).map((b: any): MatchBookingEvent => ({
      minute: b.minute ?? 0,
      extraTime: b.extraTime ?? null,
      team: (b.team?.id ?? 0) === homeId ? "home" : "away",
      player: b.player?.name ?? b.player?.shortName ?? "Unknown",
      card: (b.card as MatchBookingEvent["card"]) ?? "YELLOW",
    })),
    substitutions: (data.substitutions ?? []).map((s: any): MatchSubstitutionEvent => ({
      minute: s.minute ?? 0,
      extraTime: s.extraTime ?? null,
      team: (s.team?.id ?? 0) === homeId ? "home" : "away",
      playerOut: s.playerOut?.name ?? s.playerOut?.shortName ?? "Unknown",
      playerIn: s.playerIn?.name ?? s.playerIn?.shortName ?? "Unknown",
    })),
  };
}

// ── Knockout bracket ─────────────────────────────────────────────────────

const GROUP_STAGE_SLUGS = new Set([
  "GROUP_STAGE", "LEAGUE_PHASE", "LEAGUE_STAGE",
  "PRELIMINARY_ROUND", "QUALIFYING", "QUALIFYING_ROUNDS",
  "ADDITIONAL_PRELIMINARY_ROUND",
  "REGULAR_SEASON",  // domestic league matches — not a knockout round
]);

const STAGE_ORDER = [
  "PLAYOFFS", "KNOCKOUT_PHASE_PLAY_OFFS", "PLAYOFF_ROUND",
  "LAST_64", "LAST_32", "LAST_16", "ROUND_OF_16",
  "QUARTER_FINALS", "SEMI_FINALS", "THIRD_PLACE", "FINAL",
];

const STAGE_DISPLAY: Record<string, string> = {
  PLAYOFFS:                 "Play-off",
  KNOCKOUT_PHASE_PLAY_OFFS: "Play-off",
  PLAYOFF_ROUND:            "Play-off",
  LAST_64:                  "Round of 64",
  LAST_32:                  "Round of 32",
  LAST_16:                  "Round of 16",
  ROUND_OF_16:              "Round of 16",
  QUARTER_FINALS:           "Quarter-Finals",
  SEMI_FINALS:              "Semi-Finals",
  THIRD_PLACE:              "3rd Place",
  FINAL:                    "Final",
};

export interface BracketMatchData {
  id: number;
  status: string;
  utcDate: string;
  homeTeam: { id: number; name: string; shortName: string; crest: string };
  awayTeam: { id: number; name: string; shortName: string; crest: string };
  scoreHome: number | null;
  scoreAway: number | null;
  winner: string | null;
  etScoreHome: number | null;
  etScoreAway: number | null;
  regularTimeHome: number | null;
  regularTimeAway: number | null;
  penScoreHome: number | null;
  penScoreAway: number | null;
}

export interface BracketTie {
  leg1: BracketMatchData;
  leg2: BracketMatchData | null;
  aggHome: number | null;
  aggAway: number | null;
  winner: "home" | "away" | null;
}

export interface BracketRound {
  name: string;
  stage: string;
  ties: BracketTie[];
}

export interface BracketData {
  rounds: BracketRound[];
}

function mapBracketMatch(m: any): BracketMatchData {
  const ft  = m.score?.fullTime    ?? {};
  const rt  = m.score?.regularTime ?? {};
  const et  = m.score?.extraTime   ?? {};
  const pen = m.score?.penalties   ?? {};
  return {
    id:          m.id,
    status:      m.status ?? "SCHEDULED",
    utcDate:     m.utcDate ?? "",
    homeTeam: {
      id:        m.homeTeam?.id ?? 0,
      name:      m.homeTeam?.name ?? "",
      shortName: m.homeTeam?.shortName ?? m.homeTeam?.name ?? "",
      crest:     m.homeTeam?.crest ?? "",
    },
    awayTeam: {
      id:        m.awayTeam?.id ?? 0,
      name:      m.awayTeam?.name ?? "",
      shortName: m.awayTeam?.shortName ?? m.awayTeam?.name ?? "",
      crest:     m.awayTeam?.crest ?? "",
    },
    scoreHome:        ft.home  ?? null,
    scoreAway:        ft.away  ?? null,
    winner:           m.score?.winner ?? null,
    etScoreHome:      et.home  ?? null,
    etScoreAway:      et.away  ?? null,
    regularTimeHome:  rt.home  ?? null,
    regularTimeAway:  rt.away  ?? null,
    penScoreHome:     pen.home ?? null,
    penScoreAway:     pen.away ?? null,
  };
}

// Propagate winners through the bracket without waiting for fd.org to populate
// next-round team slots (which it does lazily, sometimes days later).
//
// Algorithm: sort each round's ties by kickoff date, then pair sequentially —
// ties [0,1] feed next-round slot 0, [2,3] feed slot 1, etc. This matches the
// standard single-elimination bracket structure used by WC, CL, EC, and similar.
// Semi-final LOSERS are additionally routed to the THIRD_PLACE match when present.
function propagateWinners(rounds: BracketRound[]): BracketRound[] {
  // Deep-clone team objects so we can safely replace TBD slots.
  const result: BracketRound[] = rounds.map((r) => ({
    ...r,
    ties: r.ties.map((t) => ({
      ...t,
      leg1: { ...t.leg1, homeTeam: { ...t.leg1.homeTeam }, awayTeam: { ...t.leg1.awayTeam } },
      leg2: t.leg2
        ? { ...t.leg2, homeTeam: { ...t.leg2.homeTeam }, awayTeam: { ...t.leg2.awayTeam } }
        : null,
    })),
  }));

  // Determine effective winner, falling back when score.winner is missing.
  // For PK games fd.org stores the final pen result in score.fullTime (scoreHome/scoreAway).
  const effectiveWinner = (t: BracketTie): "home" | "away" | null => {
    if (t.winner) return t.winner;
    const { scoreHome: sh, scoreAway: sa, etScoreHome: eth, penScoreHome: ph, penScoreAway: pa } = t.leg1;
    // PK game: fd.org encodes final pen result in score.fullTime when etScore is present
    if (eth !== null && sh !== null && sa !== null && sh !== sa) return sh > sa ? "home" : "away";
    // Fallback: score.penalties if decisive
    if (ph !== null && pa !== null && ph !== pa) return ph > pa ? "home" : "away";
    return null;
  };
  const winnerOf = (t: BracketTie) => {
    const w = effectiveWinner(t);
    return w === "home" ? t.leg1.homeTeam : w === "away" ? t.leg1.awayTeam : null;
  };
  const loserOf = (t: BracketTie) => {
    const w = effectiveWinner(t);
    return w === "home" ? t.leg1.awayTeam : w === "away" ? t.leg1.homeTeam : null;
  };

  // Sort a round's ties by first-leg kickoff, using match id as tiebreaker.
  const byDate = (ties: BracketTie[]) =>
    [...ties].sort((a, b) => {
      const da = new Date(a.leg1.utcDate).getTime();
      const db = new Date(b.leg1.utcDate).getTime();
      return da !== db ? da - db : a.leg1.id - b.leg1.id;
    });

  // Main bracket: propagate winners from round N to round N+1.
  // Use pre-populated team IDs in next-round slots to find the correct source match
  // (critical for WC/tournament brackets where the draw pairs non-consecutive matches,
  // e.g. R32[0] & R32[3] → R16[0] rather than R32[0] & R32[1] → R16[0]).
  // Falls back to sequential order for fully-TBD (id=0) slots.
  const EMPTY_TEAM = { id: 0, name: "", shortName: "", crest: "" };
  const mainRounds = result.filter((r) => r.stage !== "THIRD_PLACE");

  // Deduplication pre-pass: fd.org occasionally pre-populates the same team in
  // two different next-round slots (e.g. Brazil in both R16[1] away and R16[2] home
  // after a bracket draw correction). Clear earlier occurrences; the LAST occurrence
  // is treated as authoritative because fd.org settles on the correct slot last.
  for (let ri = 1; ri < mainRounds.length; ri++) {
    const round = mainRounds[ri];
    const lastSeen = new Map<number, { ti: number; side: "home" | "away" }>();
    for (let ti = 0; ti < round.ties.length; ti++) {
      const leg = round.ties[ti].leg1;
      for (const side of ["home", "away"] as const) {
        const team = side === "home" ? leg.homeTeam : leg.awayTeam;
        if (team.id === 0) continue;
        if (lastSeen.has(team.id)) {
          const prev = lastSeen.get(team.id)!;
          const prevLeg = round.ties[prev.ti].leg1;
          if (prev.side === "home") prevLeg.homeTeam = { ...EMPTY_TEAM };
          else prevLeg.awayTeam = { ...EMPTY_TEAM };
        }
        lastSeen.set(team.id, { ti, side });
      }
    }
  }

  for (let ri = 0; ri < mainRounds.length - 1; ri++) {
    const srcSorted = byDate(mainRounds[ri].ties);
    const next = mainRounds[ri + 1].ties;
    const usedSrcIds = new Set<number>();

    // Collect teams already named in this next round. Sequential fallback will
    // skip source matches that contain any of these teams — preventing a TBD slot
    // from claiming the feeder match that belongs to a named slot.
    const allocatedNextTeams = new Set<number>();
    for (const t of next) {
      if (t.leg1.homeTeam.id !== 0) allocatedNextTeams.add(t.leg1.homeTeam.id);
      if (t.leg1.awayTeam.id !== 0) allocatedNextTeams.add(t.leg1.awayTeam.id);
    }

    for (let ti = 0; ti < next.length; ti++) {
      const nextTie = next[ti];
      const homeId = nextTie.leg1.homeTeam.id;
      const awayId = nextTie.leg1.awayTeam.id;

      const findByTeam = (teamId: number) =>
        srcSorted.find(
          (s) => !usedSrcIds.has(s.leg1.id) &&
            (s.leg1.homeTeam.id === teamId || s.leg1.awayTeam.id === teamId)
        ) ?? null;

      // Sequential fallback: skip source matches containing teams pre-allocated
      // to other next-round slots (delete this slot's own teams from the skip set
      // so we don't accidentally refuse their feeder matches).
      const findSequential = (slotHomeId: number, slotAwayId: number) => {
        const skip = new Set(allocatedNextTeams);
        skip.delete(slotHomeId);
        skip.delete(slotAwayId);
        return srcSorted.find(
          (s) => !usedSrcIds.has(s.leg1.id) &&
            !skip.has(s.leg1.homeTeam.id) &&
            !skip.has(s.leg1.awayTeam.id)
        ) ?? null;
      };

      const feedHome = homeId !== 0 ? findByTeam(homeId) : findSequential(homeId, awayId);
      if (feedHome) usedSrcIds.add(feedHome.leg1.id);

      // Only attempt away fill if home was resolved (or home slot was named).
      // Prevents filling an away TBD against a home TBD that had no valid source.
      const canFillAway = homeId !== 0 || feedHome !== null;
      const feedAway = !canFillAway ? null :
        awayId !== 0 ? findByTeam(awayId) : findSequential(homeId, awayId);
      if (feedAway) usedSrcIds.add(feedAway.leg1.id);

      if (feedHome) {
        const homeWinner = winnerOf(feedHome);
        if (homeWinner && nextTie.leg1.homeTeam.id === 0) {
          nextTie.leg1.homeTeam = { ...homeWinner };
        }
      }
      if (feedAway) {
        const awayWinner = winnerOf(feedAway);
        if (awayWinner && nextTie.leg1.awayTeam.id === 0) {
          nextTie.leg1.awayTeam = { ...awayWinner };
        }
      }
    }
  }

  // 3rd-place branch: losers of the two semi-final ties.
  const sfRound  = result.find((r) => r.stage === "SEMI_FINALS");
  const tpRound  = result.find((r) => r.stage === "THIRD_PLACE");
  if (sfRound && tpRound && tpRound.ties.length >= 1) {
    const sfSorted = byDate(sfRound.ties);
    const tp = tpRound.ties[0];
    const loser0 = sfSorted[0] ? loserOf(sfSorted[0]) : null;
    const loser1 = sfSorted[1] ? loserOf(sfSorted[1]) : null;
    if (loser0 && tp.leg1.homeTeam.id === 0) tp.leg1.homeTeam = { ...loser0 };
    if (loser1 && tp.leg1.awayTeam.id === 0) tp.leg1.awayTeam = { ...loser1 };
  }

  return result;
}

export async function getBracketMatches(competitionCode: string, season?: number): Promise<BracketData | null> {
  if (useMock()) return null;

  // When no season is given, don't re-derive "current" via local clock math (getCurrentSeason()
  // uses a month-based heuristic that can drift from fd.org's own notion of current — it did:
  // fd.org already had the new season's league-phase matches live while getCurrentSeason() was
  // still one year behind). Omitting the param lets fd.org resolve "current" itself, same as
  // getStandings() already does.
  const query = season ? `?season=${season}` : "";
  // Historical seasons are immutable → cache forever. Current/inferred season uses a short TTL
  // so winner advancement propagates quickly after knockout matches finish.
  const isIntl = INTERNATIONAL_COMP_CODES.has(competitionCode);
  const currentYear = isIntl ? new Date().getFullYear() : getCurrentSeason();
  const ttl = season && season < currentYear ? FOREVER_TTL_MS : 2 * 60_000;
  // Only used below for WC-specific post-processing (Wikipedia R16 correction, hardcoded
  // bracket order) — WC callers always pass an explicit season, so this stays accurate even
  // though the fd.org query itself no longer needs a resolved value when season is omitted.
  const seasonYear = season ?? currentYear;

  let raw: any;
  try {
    raw = await apiFetch(
      `/competitions/${competitionCode}/matches${query}`,
      ttl
    );
  } catch (e: any) {
    // 403 (tier restriction) → no bracket available for this competition
    // 404 → the explicitly-requested season doesn't exist on fd.org
    if (/API error (403|404)/.test(e.message)) return null;
    throw e;
  }

  const data = raw as any;
  const all: any[] = data.matches ?? [];
  const knockout = all.filter((m) => !GROUP_STAGE_SLUGS.has(m.stage));
  if (knockout.length === 0) {
    // The current season hasn't reached its knockout stage yet (e.g. CL's league phase,
    // which now runs Sept-Jan under the 36-team format). Previously this fell back to
    // showing the previous season's completed bracket, which is misleading for months at
    // a time — there is no bracket yet, so say so rather than serving stale data.
    return null;
  }

  // Group by stage
  const byStage = new Map<string, any[]>();
  for (const m of knockout) {
    const s = m.stage ?? "UNKNOWN";
    if (!byStage.has(s)) byStage.set(s, []);
    byStage.get(s)!.push(m);
  }

  const sortedStages = [...byStage.keys()].sort((a, b) => {
    const ai = STAGE_ORDER.indexOf(a);
    const bi = STAGE_ORDER.indexOf(b);
    return (ai === -1 ? 999 : ai) - (bi === -1 ? 999 : bi);
  });

  const rounds: BracketRound[] = sortedStages.map((stage) => {
    const stageMatches = byStage.get(stage)!.map(mapBracketMatch);

    // Pair two-legged ties: find reversed fixture (swapped home/away)
    const ties: BracketTie[] = [];
    const used = new Set<number>();

    for (const m of stageMatches) {
      if (used.has(m.id)) continue;
      used.add(m.id);

      // Don't pair when teams are TBD (id=0) — placeholder slots all share id=0
      // and would incorrectly match each other as home/away legs.
      const leg2 = (m.homeTeam.id !== 0 && m.awayTeam.id !== 0)
        ? stageMatches.find(
            (n) => !used.has(n.id) && n.homeTeam.id === m.awayTeam.id && n.awayTeam.id === m.homeTeam.id
          ) ?? null
        : null;
      if (leg2) used.add(leg2.id);

      // leg1 is the chronologically earlier match (or whichever we find first)
      const [first, second] = leg2 && new Date(leg2.utcDate) < new Date(m.utcDate)
        ? [leg2, m]
        : [m, leg2];

      // Aggregate: first.homeTeam is the "home" perspective
      const agg1Done = first.status === "FINISHED";
      const agg2Done = second !== null && second.status === "FINISHED";
      const aggHome =
        agg1Done || agg2Done
          ? (first.scoreHome ?? 0) + (second?.scoreAway ?? 0)
          : null;
      const aggAway =
        agg1Done || agg2Done
          ? (first.scoreAway ?? 0) + (second?.scoreHome ?? 0)
          : null;

      let winner: "home" | "away" | null = null;
      if (second === null) {
        // Single leg
        if (first.status === "FINISHED") {
          winner = first.winner === "HOME_TEAM" ? "home" : first.winner === "AWAY_TEAM" ? "away" : null;
          // fd.org sometimes omits score.winner for PK games.
          // For PK games fd.org stores the final pen result in score.fullTime (scoreHome/scoreAway).
          // score.penalties only has the initial-rounds tally (can be equal even after sudden death).
          if (winner === null && first.etScoreHome !== null
              && first.scoreHome !== null && first.scoreAway !== null
              && first.scoreHome !== first.scoreAway) {
            winner = first.scoreHome > first.scoreAway ? "home" : "away";
          }
          // Fallback: infer from score.penalties if score.fullTime doesn't help
          if (winner === null && first.penScoreHome !== null && first.penScoreAway !== null
              && first.penScoreHome !== first.penScoreAway) {
            winner = first.penScoreHome > first.penScoreAway ? "home" : "away";
          }
        }
      } else if (agg1Done && agg2Done && aggHome !== null && aggAway !== null) {
        if (aggHome > aggAway) winner = "home";
        else if (aggAway > aggHome) winner = "away";
        else {
          // Aggregate equal — check penalty shootout on the decisive leg
          const decisive = second.penScoreHome !== null ? second : first;
          if (decisive.penScoreHome !== null) {
            // For the decisive leg, home team winning means the leg2-home team goes through.
            // leg2-home = first-away, so leg2 home win = first-away = "away" wins the tie.
            const decisiveIsSecond = decisive === second;
            winner = (decisive.winner === "HOME_TEAM")
              ? (decisiveIsSecond ? "away" : "home")
              : (decisiveIsSecond ? "home" : "away");
          }
        }
      }

      ties.push({ leg1: first, leg2: second, aggHome, aggAway, winner });
    }

    // Sort: decided ties first (winner known), then by date
    ties.sort((a, b) => {
      const aDate = new Date(a.leg1.utcDate).getTime();
      const bDate = new Date(b.leg1.utcDate).getTime();
      return aDate - bDate;
    });

    return { name: STAGE_DISPLAY[stage] ?? stage, stage, ties };
  });

  // For WC tournaments, correct R16 team assignments using Wikipedia's authoritative
  // bracket draw (section titles like "Paraguay vs France"). fd.org sometimes has teams
  // in wrong R16 slots; Wikipedia reflects the official draw order.
  let r16VisualOrder: number[] | null = null;
  if (competitionCode === "WC") {
    try {
      const r16Pairings = await getWcR16Pairings(seasonYear);
      const r16Round = rounds.find(r => r.stage === "LAST_16");
      const r32Round = rounds.find(r => r.stage === "LAST_32");
      if (r16Round && r32Round && r16Pairings.some(p => p !== null)) {
        const norm = (s: string) =>
          s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9 ]/g, "").trim();

        const teamByNorm = new Map<string, BracketMatchData["homeTeam"]>();
        for (const tie of r32Round.ties) {
          for (const team of [tie.leg1.homeTeam, tie.leg1.awayTeam]) {
            if (team.id !== 0) {
              teamByNorm.set(norm(team.name), team);
              if (team.shortName) teamByNorm.set(norm(team.shortName), team);
            }
          }
        }

        const r16Sorted = [...r16Round.ties].sort((a, b) => {
          const da = new Date(a.leg1.utcDate).getTime();
          const db = new Date(b.leg1.utcDate).getTime();
          return da !== db ? da - db : a.leg1.id - b.leg1.id;
        });

        for (let i = 0; i < Math.min(r16Pairings.length, r16Sorted.length); i++) {
          const pairing = r16Pairings[i];
          if (!pairing) continue;
          const homeTeam = teamByNorm.get(norm(pairing.home));
          const awayTeam = teamByNorm.get(norm(pairing.away));
          if (homeTeam && awayTeam) {
            r16Sorted[i].leg1.homeTeam = { ...homeTeam };
            r16Sorted[i].leg1.awayTeam = { ...awayTeam };
          }
        }
        // Capture the Wikipedia-derived visual order so the post-processing sort
        // below doesn't need hardcoded match IDs.
        r16VisualOrder = r16Sorted.map((t) => t.leg1.id);
      }
    } catch (e) {
      console.warn("[getBracketMatches] Wikipedia R16 correction failed:", (e as Error).message);
    }
  }

  const resultRounds = propagateWinners(rounds);

  if (competitionCode === "WC") {
    if (seasonYear === 2026) {
      // R32 IDs 537415-537430 are assigned in bracket visual order → sort ascending
      const r32 = resultRounds.find(r => r.stage === "LAST_32");
      if (r32) r32.ties.sort((a, b) => a.leg1.id - b.leg1.id);
    }

    // Hardcoded bracket slot order takes priority — fd.org returns R16 matches in the wrong
    // visual order for WC 2026, and the slot order determines which QF each winner feeds into.
    // Wikipedia-derived order is used only for future WC years where no hardcoded data exists.
    const HARDCODED_R16_ORDER: Partial<Record<number, number[]>> = {
      2026: [537375, 537376, 537379, 537380, 537377, 537378, 537381, 537382],
    };
    const r16VisualIds = HARDCODED_R16_ORDER[seasonYear] ?? r16VisualOrder;
    const r16 = resultRounds.find(r => r.stage === "LAST_16");
    if (r16 && r16VisualIds) {
      const rank = new Map(r16VisualIds.map((id, i) => [id, i]));
      r16.ties.sort((a, b) => (rank.get(a.leg1.id) ?? 99) - (rank.get(b.leg1.id) ?? 99));
    }
  }

  return { rounds: resultRounds };
}

// ── Schedule ──────────────────────────────────────────────────────────────
// Past results are immutable; upcoming fixtures change only when postponed/rescheduled.
// Live scores come from the separate live-matches endpoint, not this cache.
const SCHEDULE_TTL_MS = 30 * 60 * 1000; // 30 min — live scores handled by live-matches overlay

export interface ScheduleMatch {
  id: number;
  status: string;
  utcDate: string;
  matchday: number | null;
  competition: string;
  competitionCode: string;
  competitionEmblem: string;
  homeTeam: string;
  homeTeamId: number;
  homeTeamCrest: string;
  awayTeam: string;
  awayTeamId: number;
  awayTeamCrest: string;
  scoreHome: number | null;
  scoreAway: number | null;
  // Extra time / penalty shootout breakdown
  duration: "REGULAR" | "EXTRA_TIME" | "PENALTY_SHOOTOUT" | null;
  winner: "HOME_TEAM" | "AWAY_TEAM" | "DRAW" | null;
  etScoreHome: number | null;
  etScoreAway: number | null;
  regularTimeHome: number | null;
  regularTimeAway: number | null;
  penScoreHome: number | null;
  penScoreAway: number | null;
}

// Competition codes to check for European matches (all in free tier).
export const EURO_COMPS = ["CL", "EL", "ECL"] as const;

// International tournaments run every 4 years — we must search multiple recent seasons.
// Club competitions always use getCurrentSeason() only.
const INTERNATIONAL_COMP_CODES = new Set(["EC", "WC"]);

// Continental club cups a team can be favourited/selected from while browsing that
// competition's own standings page (e.g. Champions League) rather than their actual
// domestic league. If one of these is passed as `domesticCode`, unioning it with
// EURO_COMPS alone never recovers the team's real league — it's excluded entirely,
// so only the continental cup's own fixtures show. See CLI (Copa Libertadores) note
// in cupSchedule.ts: it's a separate, real fd.org-covered competition, not a domestic one.
const CONTINENTAL_CLUB_COMP_CODES = new Set(["CL", "EL", "ECL", "CLI"]);

export async function getTeamSchedule(teamId: string, domesticCode = "PL", forcedSeason?: number): Promise<ScheduleMatch[]> {
  if (useMock()) return [];
  const espnConfig = getEspnLeagueConfig(domesticCode);
  if (espnConfig) return getEspnTeamSchedule(parseInt(teamId, 10), espnConfig, forcedSeason);

  const isIntl = INTERNATIONAL_COMP_CODES.has(domesticCode);

  // Self-heal a mis-tagged domesticCode: resolve the team's actual LEAGUE-type running
  // competition from fd.org, same pattern used in getTeamLineup/getPlayer. Cheap in the
  // common case — this hits the same cached /teams/{id} entry the squad/lineup views warm.
  let resolvedDomesticCode = domesticCode;
  if (!isIntl && CONTINENTAL_CLUB_COMP_CODES.has(domesticCode)) {
    try {
      const teamData = await apiFetch(`/teams/${teamId}`, getSquadTTL()) as any;
      const leagueCode = (teamData?.runningCompetitions as any[] | undefined)
        ?.find((c: any) => c.type === "LEAGUE")?.code;
      if (leagueCode) resolvedDomesticCode = leagueCode;
    } catch { /* keep the passed code if the lookup fails */ }
  }

  const comps: string[] = isIntl
    ? [domesticCode]
    : [...new Set([resolvedDomesticCode, domesticCode, ...EURO_COMPS])];

  let seasons: number[];
  if (forcedSeason) {
    seasons = [forcedSeason];
  } else if (isIntl) {
    // Default to current year only — past tournament seasons are selected via the season picker.
    // Fetching 5 years back for WC/EC causes 5 parallel fd.org calls, most returning empty,
    // and the resulting payload pushes over Vercel's 10-second function timeout on cold cache.
    seasons = [new Date().getFullYear()];
  } else {
    seasons = [getCurrentSeason()];
  }

  // fd.org occasionally returns corrupt status values (e.g. the utcDate string
  // instead of a code like "FINISHED"). Normalise to a known status so that the
  // FINISHED filter used for pastKey Supabase caching works correctly.
  const VALID_STATUSES = new Set([
    "SCHEDULED", "TIMED", "IN_PLAY", "PAUSED", "HALF_TIME",
    "EXTRA_TIME", "PENALTY_SHOOTOUT", "FINISHED",
    "SUSPENDED", "POSTPONED", "CANCELLED",
  ]);
  const normaliseStatus = (m: any): string => {
    if (VALID_STATUSES.has(m.status)) return m.status;
    const hasScore = m.score?.fullTime?.home != null;
    const inPast = new Date(m.utcDate).getTime() < Date.now();
    return (hasScore || inPast) ? "FINISHED" : "SCHEDULED";
  };

  const mapMatch = (m: any): ScheduleMatch => ({
    id: m.id,
    status: normaliseStatus(m),
    utcDate: m.utcDate,
    matchday: m.matchday ?? null,
    competition: COMP_DISPLAY_NAMES[m.competition?.name] ?? m.competition?.name ?? "",
    competitionCode: m.competition?.code ?? "",
    competitionEmblem: m.competition?.emblem ?? "",
    homeTeam: m.homeTeam?.name ?? "",
    homeTeamId: m.homeTeam?.id ?? 0,
    homeTeamCrest: m.homeTeam?.crest ?? "",
    awayTeam: m.awayTeam?.name ?? "",
    awayTeamId: m.awayTeam?.id ?? 0,
    awayTeamCrest: m.awayTeam?.crest ?? "",
    scoreHome: m.score?.fullTime?.home ?? null,
    scoreAway: m.score?.fullTime?.away ?? null,
    duration: m.score?.duration ?? null,
    winner: m.score?.winner ?? null,
    etScoreHome: m.score?.extraTime?.home ?? null,
    etScoreAway: m.score?.extraTime?.away ?? null,
    regularTimeHome: m.score?.regularTime?.home ?? null,
    regularTimeAway: m.score?.regularTime?.away ?? null,
    penScoreHome: m.score?.penalties?.home ?? null,
    penScoreAway: m.score?.penalties?.away ?? null,
  });

  const teamIdNum = parseInt(teamId, 10);
  const seen = new Set<number>();
  const all: ScheduleMatch[] = [];

  await Promise.all(
    comps.flatMap((code) =>
      seasons.map(async (season) => {
        try {
          // The ?teams= filter is not supported in the free tier — we fetch the full
          // competition schedule and filter by team ID.
          // International comps (WC, EC, Copa…) use the same URL and 2-min TTL as the bracket
          // endpoint so they share the same Supabase cache key and stay in sync when teams advance.
          // Domestic leagues add &limit=500 (up to 380 matches) and use the normal 30-min TTL.
          const matchesTtl = season < getCurrentSeason() ? FOREVER_TTL_MS : (isIntl ? 2 * 60_000 : SCHEDULE_TTL_MS);
          const matchesPath = isIntl
            ? `/competitions/${code}/matches?season=${season}`
            : `/competitions/${code}/matches?season=${season}&limit=500`;
          const data = await apiFetch(matchesPath, matchesTtl) as any;
          const rawMatches: any[] = data?.matches ?? [];
          for (const m of rawMatches) {
            if (["CANCELLED", "SUSPENDED"].includes(m.status)) continue;
            if (m.homeTeam?.id !== teamIdNum && m.awayTeam?.id !== teamIdNum) continue;
            if (seen.has(m.id)) continue;
            seen.add(m.id);
            all.push(mapMatch(m));
          }

          // Secondary pass for international comps: fd.org updates knockout slots
          // gradually after each match — sometimes one side is already set while the
          // other is still null/0. Handle two cases with one bracket lookup:
          //   (a) Match missed by primary pass: this team's slot is TBD (id=0) even
          //       though the opponent slot may already be filled. Use propagateWinners()
          //       to resolve which team occupies the TBD slot.
          //   (b) Match found by primary pass but opponent is TBD — fill in opponent
          //       name/id/crest from the bracket.
          if (isIntl) {
            const nowMs = Date.now();
            // Trigger bracket lookup if ANY match (past or future) has a TBD team slot —
            // fd.org sometimes lags filling in team IDs even after the match is played.
            const hasPartialTbd = rawMatches.some((m: any) =>
              !["CANCELLED", "SUSPENDED"].includes(m.status) &&
              ((m.homeTeam?.id ?? 0) === 0 || (m.awayTeam?.id ?? 0) === 0)
            );
            const hasFoundTbd = all.some(m => m.homeTeamId === 0 || m.awayTeamId === 0);
            if (hasPartialTbd || hasFoundTbd) {
              const bracket = await getBracketMatches(code, season);
              if (bracket) {
                const bById = new Map<number, BracketMatchData>();
                for (const r of bracket.rounds)
                  for (const t of r.ties) bById.set(t.leg1.id, t.leg1);
                // (b) Fix TBD opponents in matches already found by the primary pass.
                for (const m of all) {
                  if (m.homeTeamId !== 0 && m.awayTeamId !== 0) continue;
                  const bm = bById.get(m.id);
                  if (!bm) continue;
                  if (m.homeTeamId === 0 && bm.homeTeam.id !== 0) {
                    m.homeTeam = bm.homeTeam.shortName || bm.homeTeam.name;
                    m.homeTeamId = bm.homeTeam.id;
                    m.homeTeamCrest = bm.homeTeam.crest;
                  }
                  if (m.awayTeamId === 0 && bm.awayTeam.id !== 0) {
                    m.awayTeam = bm.awayTeam.shortName || bm.awayTeam.name;
                    m.awayTeamId = bm.awayTeam.id;
                    m.awayTeamCrest = bm.awayTeam.crest;
                  }
                }
                // (a) Surface matches this team is in that the primary pass missed because
                // this team's slot is still TBD (id=0) in fd.org raw data. Covers both
                // future fixtures AND past matches where fd.org hasn't backfilled IDs yet.
                for (const m of rawMatches) {
                  if (seen.has(m.id) || ["CANCELLED", "SUSPENDED"].includes(m.status)) continue;
                  if ((m.homeTeam?.id ?? 0) !== 0 && (m.awayTeam?.id ?? 0) !== 0) continue;
                  const bm = bById.get(m.id);
                  if (!bm || (bm.homeTeam.id !== teamIdNum && bm.awayTeam.id !== teamIdNum)) continue;
                  seen.add(m.id);
                  const isPast = new Date(m.utcDate).getTime() <= nowMs;
                  all.push({
                    ...mapMatch(m),
                    homeTeam: bm.homeTeam.shortName || bm.homeTeam.name,
                    homeTeamId: bm.homeTeam.id,
                    homeTeamCrest: bm.homeTeam.crest,
                    awayTeam: bm.awayTeam.shortName || bm.awayTeam.name,
                    awayTeamId: bm.awayTeam.id,
                    awayTeamCrest: bm.awayTeam.crest,
                    // For past matches the raw data is stale (still shows "SCHEDULED").
                    // Use the bracket's actual result instead.
                    ...(isPast && {
                      status: bm.scoreHome != null ? "FINISHED" : bm.status,
                      scoreHome: bm.scoreHome,
                      scoreAway: bm.scoreAway,
                      // BracketMatchData.winner stores the fd.org value ("HOME_TEAM"/"AWAY_TEAM"/"DRAW")
                      // at runtime even though the TS type says "home"/"away" — cast accordingly.
                      winner: bm.winner as unknown as "HOME_TEAM" | "AWAY_TEAM" | "DRAW" | null,
                      etScoreHome: bm.etScoreHome,
                      etScoreAway: bm.etScoreAway,
                      regularTimeHome: bm.regularTimeHome,
                      regularTimeAway: bm.regularTimeAway,
                      penScoreHome: bm.penScoreHome,
                      penScoreAway: bm.penScoreAway,
                    }),
                  });
                }
              }
            }
          }
        } catch {
          // Team not in this competition/season — silently skip.
        }
      })
    )
  );

  return all.sort((a, b) => +new Date(b.utcDate) - +new Date(a.utcDate));
}

export async function getH2HMatches(
  teamId1: number,
  teamId2: number,
  competitionCode: string,
  limit = 5
): Promise<ScheduleMatch[]> {
  if (useMock()) return [];

  const seasons = [getCurrentSeason(), getCurrentSeason() - 1, getCurrentSeason() - 2];
  const seen = new Set<number>();
  const all: ScheduleMatch[] = [];

  await Promise.all(
    seasons.map(async (season) => {
      try {
        const ttl = season < getCurrentSeason() ? FOREVER_TTL_MS : SCHEDULE_TTL_MS;
        const data = await apiFetch(
          `/competitions/${competitionCode}/matches?season=${season}&limit=500`,
          ttl
        ) as any;
        for (const m of (data?.matches ?? [])) {
          if (m.status !== "FINISHED") continue;
          const isH2H =
            (m.homeTeam?.id === teamId1 && m.awayTeam?.id === teamId2) ||
            (m.homeTeam?.id === teamId2 && m.awayTeam?.id === teamId1);
          if (!isH2H || seen.has(m.id)) continue;
          seen.add(m.id);
          all.push(mapFixtureMatch(m));
        }
      } catch {}
    })
  );

  return all
    .sort((a, b) => +new Date(b.utcDate) - +new Date(a.utcDate))
    .slice(0, limit);
}

export async function getCompetitions() {
  if (useMock()) return MOCK_COMPETITIONS;
  const data = await apiFetch("/competitions?plan=TIER_ONE") as any;
  const fdComps = data.competitions.map((c: any) => ({
    id: c.id as number,
    name: (COMP_DISPLAY_NAMES[c.name] ?? c.name) as string,
    code: c.code as string,
    emblem: c.emblem as string,
  }));
  const espnComps = Object.values(ESPN_LEAGUES).map((l, i) => ({
    id: 90000 + i,
    name: l.name,
    code: l.code,
    emblem: l.emblem,
  }));
  return [...fdComps, ...espnComps];
}

const LIVE_TTL_MS = 30 * 1000; // 30 seconds

export async function getLiveMatches(): Promise<ScheduleMatch[]> {
  if (useMock()) return [];
  try {
    const mapMatch = (m: any): ScheduleMatch => ({
      id: m.id,
      status: m.status,
      utcDate: m.utcDate,
      matchday: m.matchday ?? null,
      competition: COMP_DISPLAY_NAMES[m.competition?.name] ?? m.competition?.name ?? "",
      competitionCode: m.competition?.code ?? "",
      competitionEmblem: m.competition?.emblem ?? "",
      homeTeam: m.homeTeam?.name ?? "",
      homeTeamId: m.homeTeam?.id ?? 0,
      homeTeamCrest: m.homeTeam?.crest ?? "",
      awayTeam: m.awayTeam?.name ?? "",
      awayTeamId: m.awayTeam?.id ?? 0,
      awayTeamCrest: m.awayTeam?.crest ?? "",
      scoreHome: m.score?.fullTime?.home ?? null,
      scoreAway: m.score?.fullTime?.away ?? null,
      duration: m.score?.duration ?? null,
      winner: m.score?.winner ?? null,
      etScoreHome: m.score?.extraTime?.home ?? null,
      etScoreAway: m.score?.extraTime?.away ?? null,
      regularTimeHome: m.score?.regularTime?.home ?? null,
      regularTimeAway: m.score?.regularTime?.away ?? null,
      penScoreHome: m.score?.penalties?.home ?? null,
      penScoreAway: m.score?.penalties?.away ?? null,
    });
    const [inPlay, paused] = await Promise.all([
      apiFetch("/matches?status=IN_PLAY", LIVE_TTL_MS) as Promise<any>,
      apiFetch("/matches?status=PAUSED", LIVE_TTL_MS) as Promise<any>,
    ]);
    const seen = new Set<number>();
    const all: ScheduleMatch[] = [];
    for (const m of [...(inPlay?.matches ?? []), ...(paused?.matches ?? [])]) {
      if (seen.has(m.id)) continue;
      seen.add(m.id);
      all.push(mapMatch(m));
    }
    return all;
  } catch {
    return [];
  }
}

function mapFixtureMatch(m: any): ScheduleMatch {
  return {
    id: m.id,
    status: m.status,
    utcDate: m.utcDate,
    matchday: m.matchday ?? null,
    competition: COMP_DISPLAY_NAMES[m.competition?.name] ?? m.competition?.name ?? "",
    competitionCode: m.competition?.code ?? "",
    competitionEmblem: m.competition?.emblem ?? "",
    homeTeam: m.homeTeam?.shortName ?? m.homeTeam?.name ?? "",
    homeTeamId: m.homeTeam?.id ?? 0,
    homeTeamCrest: m.homeTeam?.crest ?? "",
    awayTeam: m.awayTeam?.shortName ?? m.awayTeam?.name ?? "",
    awayTeamId: m.awayTeam?.id ?? 0,
    awayTeamCrest: m.awayTeam?.crest ?? "",
    scoreHome: m.score?.fullTime?.home ?? null,
    scoreAway: m.score?.fullTime?.away ?? null,
    duration: m.score?.duration ?? null,
    winner: m.score?.winner ?? null,
    etScoreHome: m.score?.extraTime?.home ?? null,
    etScoreAway: m.score?.extraTime?.away ?? null,
    regularTimeHome: m.score?.regularTime?.home ?? null,
    regularTimeAway: m.score?.regularTime?.away ?? null,
    penScoreHome: m.score?.penalties?.home ?? null,
    penScoreAway: m.score?.penalties?.away ?? null,
  };
}

// fd.org interprets dateTo as utcDate ≤ dateTo 00:00 UTC, so games later on dateTo day are missed.
// We advance dateTo by one day so the full requested end date is included.
async function fetchFixtureChunk(dateFrom: string, dateTo: string): Promise<ScheduleMatch[]> {
  const toDate = new Date(dateTo);
  toDate.setUTCDate(toDate.getUTCDate() + 1);
  const dateToPlusOne = toDate.toISOString().slice(0, 10);
  const data = await apiFetch(`/matches?dateFrom=${dateFrom}&dateTo=${dateToPlusOne}`, 5 * 60_000) as any;
  return (data?.matches ?? []).map(mapFixtureMatch);
}

// fd.org global /matches endpoint has a maximum date range of ~10 days.
// Requests spanning a longer period are split into 10-day chunks and fetched in parallel.
// Patch upcoming TBD knockout matches using bracket propagation.
// fd.org's global /matches endpoint lags the competition endpoint when teams advance.
// The bracket already runs propagateWinners() — reuse that data to fill in team names.
async function patchTBDFixtures(fixtures: ScheduleMatch[]): Promise<ScheduleMatch[]> {
  const nowMs = Date.now();
  const tbdFuture = fixtures.filter(
    (m) => (m.homeTeamId === 0 || m.awayTeamId === 0) &&
            new Date(m.utcDate).getTime() > nowMs &&
            INTERNATIONAL_COMP_CODES.has(m.competitionCode)
  );
  if (tbdFuture.length === 0) return fixtures;

  type TeamPatch = { homeTeam: string; homeTeamId: number; homeTeamCrest: string; awayTeam: string; awayTeamId: number; awayTeamCrest: string };
  const codeSet = new Set(tbdFuture.map((m) => m.competitionCode));
  const bracketByCode = new Map<string, Map<number, TeamPatch>>();
  await Promise.all([...codeSet].map(async (code) => {
    const b = await getBracketMatches(code);
    if (!b) return;
    const map = new Map<number, TeamPatch>();
    for (const r of b.rounds) {
      for (const t of r.ties) {
        const bm = t.leg1;
        if (bm.homeTeam.id !== 0 || bm.awayTeam.id !== 0) {
          map.set(bm.id, {
            homeTeam: bm.homeTeam.shortName || bm.homeTeam.name,
            homeTeamId: bm.homeTeam.id,
            homeTeamCrest: bm.homeTeam.crest,
            awayTeam: bm.awayTeam.shortName || bm.awayTeam.name,
            awayTeamId: bm.awayTeam.id,
            awayTeamCrest: bm.awayTeam.crest,
          });
        }
      }
    }
    bracketByCode.set(code, map);
  }));

  return fixtures.map((m) => {
    if ((m.homeTeamId !== 0 && m.awayTeamId !== 0) || new Date(m.utcDate).getTime() <= nowMs) return m;
    const bt = bracketByCode.get(m.competitionCode)?.get(m.id);
    if (!bt) return m;
    return {
      ...m,
      homeTeam: m.homeTeamId === 0 && bt.homeTeamId !== 0 ? bt.homeTeam : m.homeTeam,
      homeTeamId: m.homeTeamId === 0 && bt.homeTeamId !== 0 ? bt.homeTeamId : m.homeTeamId,
      homeTeamCrest: m.homeTeamId === 0 && bt.homeTeamId !== 0 ? bt.homeTeamCrest : m.homeTeamCrest,
      awayTeam: m.awayTeamId === 0 && bt.awayTeamId !== 0 ? bt.awayTeam : m.awayTeam,
      awayTeamId: m.awayTeamId === 0 && bt.awayTeamId !== 0 ? bt.awayTeamId : m.awayTeamId,
      awayTeamCrest: m.awayTeamId === 0 && bt.awayTeamId !== 0 ? bt.awayTeamCrest : m.awayTeamCrest,
    };
  });
}

export async function getUpcomingFixtures(dateFrom: string, dateTo: string): Promise<ScheduleMatch[]> {
  if (useMock()) return [];
  const start = new Date(dateFrom);
  const end   = new Date(dateTo);
  const diffDays = Math.round((end.getTime() - start.getTime()) / 86_400_000);
  if (diffDays <= 10) return patchTBDFixtures(await fetchFixtureChunk(dateFrom, dateTo));

  // Build 10-day chunks
  const chunks: Array<[string, string]> = [];
  const cur = new Date(start);
  while (cur <= end) {
    const chunkFrom = cur.toISOString().slice(0, 10);
    const chunkEndMs = Math.min(cur.getTime() + 9 * 86_400_000, end.getTime());
    const chunkTo = new Date(chunkEndMs).toISOString().slice(0, 10);
    chunks.push([chunkFrom, chunkTo]);
    cur.setDate(cur.getDate() + 10);
  }
  const results = await Promise.all(chunks.map(([f, t]) => fetchFixtureChunk(f, t)));
  // Deduplicate: midnight-UTC games on chunk boundaries appear in two adjacent chunks
  const seen = new Set<number>();
  const all: ScheduleMatch[] = [];
  for (const chunk of results) {
    for (const m of chunk) {
      if (!seen.has(m.id)) { seen.add(m.id); all.push(m); }
    }
  }
  return patchTBDFixtures(all);
}

export interface PositionPoint {
  matchday: number;
  position: number;
  pts: number;
}

// Memo keyed by `${compCode}:${seasonYear}:${teamId}` → last computed result.
// Stores the number of finished matches at computation time so we can skip re-running
// when the same request arrives before any new matches have finished.
const positionHistoryMemo = new Map<string, { data: PositionPoint[]; matchCount: number }>();

export async function getPositionHistory(
  competitionCode: string,
  teamId: number,
  season?: number
): Promise<PositionPoint[]> {
  if (useMock()) return [];
  const seasonYear = season ?? getCurrentSeason();
  const ttl = seasonYear < getCurrentSeason() ? FOREVER_TTL_MS : SCHEDULE_TTL_MS;
  let raw: any;
  try {
    raw = await apiFetch(`/competitions/${competitionCode}/matches?season=${seasonYear}&limit=500`, ttl);
  } catch {
    return [];
  }

  // Only consider finished matches with a valid full-time score
  const finished: any[] = ((raw as any)?.matches ?? []).filter(
    (m: any) =>
      m.status === "FINISHED" &&
      m.score?.fullTime?.home !== null && m.score?.fullTime?.home !== undefined &&
      m.score?.fullTime?.away !== null && m.score?.fullTime?.away !== undefined
  );

  const memoKey = `${competitionCode}:${seasonYear}:${teamId}`;
  const prev = positionHistoryMemo.get(memoKey);
  if (prev && prev.matchCount === finished.length) return prev.data;

  // Sort by date ascending so we build the table chronologically
  finished.sort(
    (a: any, b: any) => new Date(a.utcDate).getTime() - new Date(b.utcDate).getTime()
  );

  // Rolling standings table
  const table = new Map<number, { pts: number; gd: number; gf: number }>();

  function ensureEntry(id: number) {
    if (!table.has(id)) table.set(id, { pts: 0, gd: 0, gf: 0 });
  }

  function positionOf(id: number): number {
    const rows = Array.from(table.entries())
      .sort(([, a], [, b]) =>
        b.pts !== a.pts ? b.pts - a.pts : b.gd !== a.gd ? b.gd - a.gd : b.gf - a.gf
      );
    const idx = rows.findIndex(([rowId]) => rowId === id);
    return idx === -1 ? 0 : idx + 1;
  }

  const result: PositionPoint[] = [];

  for (const m of finished) {
    const homeId: number = m.homeTeam?.id;
    const awayId: number = m.awayTeam?.id;
    if (!homeId || !awayId) continue;

    const hg: number = m.score.fullTime.home;
    const ag: number = m.score.fullTime.away;

    ensureEntry(homeId);
    ensureEntry(awayId);
    const h = table.get(homeId)!;
    const a = table.get(awayId)!;

    h.gf += hg; h.gd += hg - ag;
    a.gf += ag; a.gd += ag - hg;
    if (hg > ag) h.pts += 3;
    else if (hg < ag) a.pts += 3;
    else { h.pts += 1; a.pts += 1; }

    // Record after matches involving our team
    if (homeId === teamId || awayId === teamId) {
      const pos = positionOf(teamId);
      if (pos > 0) {
        result.push({
          matchday: m.matchday ?? result.length + 1,
          position: pos,
          pts: table.get(teamId)!.pts,
        });
      }
    }
  }

  positionHistoryMemo.set(memoKey, { data: result, matchCount: finished.length });
  // LRU eviction: JS Map preserves insertion order, so the first key is oldest.
  if (positionHistoryMemo.size > 200) positionHistoryMemo.delete(positionHistoryMemo.keys().next().value!);
  return result;
}

export async function getTeams(competitionCode: string) {
  if (useMock()) return MOCK_TEAMS;
  const espnConfig = getEspnLeagueConfig(competitionCode);
  if (espnConfig) return getEspnTeams(espnConfig);
  // Same TTL as getTeamLineup's write to this key — two different TTLs on one cache
  // entry meant whichever writer ran last silently won.
  const data = await apiFetch(`/competitions/${competitionCode}/teams`, getSquadTTL()) as any;
  // Pre-warm scorers in background. International tournaments use their own season year
  // (not getCurrentSeason()) — skip pre-warming for them to avoid 404 noise.
  if (!INTERNATIONAL_COMP_CODES.has(competitionCode)) {
    apiFetch(`/competitions/${competitionCode}/scorers?season=${getCurrentSeason()}&limit=400`, SCORERS_CURRENT_TTL_MS).catch(() => {});
  }
  return data.teams.map((t: any) => ({
    id: t.id, name: t.name, shortName: t.shortName, crest: t.crest, tla: t.tla,
  }));
}

export interface StandingRow {
  position: number;
  team: { id: number; name: string; shortName: string; tla: string; crest: string };
  playedGames: number;
  won: number;
  draw: number;
  lost: number;
  points: number;
  goalDifference: number;
  goalsFor?: number;
  goalsAgainst?: number;
  form: string | null;
  knockoutStatus?: "Q" | "E" | "3rd" | null;
  description?: string;
}

export interface StandingsGroup {
  label: string;
  type: string;
  rows: StandingRow[];
}

export interface StandingsData {
  groups: StandingsGroup[];
  seasonNotStarted?: boolean;
  // Derived from fd.org description field (current season) or previous season fallback.
  // Keys are zone slugs ("ucl","uel","ecl","playoff","rel") → [minPos, maxPos] inclusive.
  // Absent for ESPN-sourced leagues and international tournaments.
  zoneRanges?: Record<string, [number, number]>;
}

function mapStandingRow(e: any): StandingRow {
  return {
    position: e.position,
    team: {
      id: e.team.id,
      name: e.team.name,
      shortName: e.team.shortName || e.team.name,
      tla: e.team.tla,
      crest: e.team.crest,
    },
    playedGames: e.playedGames,
    won: e.won,
    draw: e.draw,
    lost: e.lost,
    points: e.points,
    goalDifference: e.goalDifference,
    goalsFor: e.goalsFor ?? undefined,
    goalsAgainst: e.goalsAgainst ?? undefined,
    form: e.form ?? null,
    // "description" in e: fd.org always includes this key (sometimes null).
    // Convert null → "" so the client knows fd.org said "no zone", vs undefined
    // which means the field was absent entirely (ESPN-sourced leagues).
    description: "description" in e ? (e.description ?? "") : undefined,
  };
}

function formatGroupLabel(raw: string): string {
  // "Group A" → "A", "GROUP_A" → "A", other → strip underscores
  return raw.replace(/^Group\s+/i, "").replace(/^GROUP_/, "") || raw;
}

export interface CompetitionSeason {
  year: number;
  startDate: string;
  endDate: string;
  winner: string | null;
}

export async function getCompetitionSeasons(competitionCode: string): Promise<CompetitionSeason[]> {
  const espnConfig = getEspnLeagueConfig(competitionCode);
  if (espnConfig) {
    const yr = getEspnCurrentSeason(espnConfig);
    return [{ year: yr, startDate: `${yr}-01-01`, endDate: `${yr}-12-31`, winner: null }];
  }
  const data = await apiFetch(`/competitions/${competitionCode}`) as any;
  const seen = new Set<number>();
  // Free tier supports roughly the last 3 seasons; filter out older data that returns 403
  const cutoff = new Date().getFullYear() - 3;
  const seasons: CompetitionSeason[] = (data.seasons ?? [])
    .map((s: any) => {
      const year = new Date(s.startDate).getFullYear();
      return { year, startDate: s.startDate, endDate: s.endDate, winner: s.winner?.name ?? null };
    })
    .filter((s: any) => {
      if (seen.has(s.year)) return false;
      seen.add(s.year);
      return s.year >= cutoff;
    })
    .sort((a: any, b: any) => b.year - a.year);

  // If fd.org hasn't registered the upcoming season yet, the completed season sits at
  // index 0 with a winner set. Prepend a synthetic current-year entry so the dropdown
  // shows "Current season" for the new year and the completed season becomes accessible
  // as an explicit past option rather than being hidden behind "Current season".
  const cs = getCurrentSeason();
  if (seasons.length > 0 && seasons[0].winner !== null && seasons[0].year < cs) {
    seasons.unshift({ year: cs, startDate: `${cs}-08-01`, endDate: `${cs + 1}-05-31`, winner: null });
  }

  return seasons;
}

// Compute last-5-results form per team from the competition's finished matches.
// Called for any team where fd.org's standings response returned null form.
async function computeStatsFromMatches(
  competitionCode: string,
  seasonYear: number
): Promise<{ form: Map<number, string>; gd: Map<number, number> }> {
  // Same URL and TTL as getTeamCleanSheets/getFinishedMatchList so all three share the
  // same Supabase cache entry. SCORERS_CURRENT_TTL_MS (2 min) ensures the finished-match
  // list stays fresh during live tournaments so form updates promptly when matches end.
  const data = await apiFetch(
    `/competitions/${competitionCode}/matches?season=${seasonYear}&status=FINISHED`,
    SCORERS_CURRENT_TTL_MS
  ) as any;
  const matches: any[] = data?.matches ?? [];

  // Sort most-recent first so we can stop collecting per-team after 5 for form
  matches.sort((a, b) => new Date(b.utcDate).getTime() - new Date(a.utcDate).getTime());

  const teamResults = new Map<number, string[]>(); // teamId → results, most-recent first
  const teamGD = new Map<number, number>();         // teamId → cumulative goal difference

  for (const m of matches) {
    const homeId: number = m.homeTeam?.id;
    const awayId: number = m.awayTeam?.id;
    const winner: string | null = m.score?.winner ?? null;
    const homeGoals: number | null = m.score?.fullTime?.home ?? null;
    const awayGoals: number | null = m.score?.fullTime?.away ?? null;
    if (!homeId || !awayId || !winner) continue;

    if ((teamResults.get(homeId)?.length ?? 0) < 5) {
      const r = teamResults.get(homeId) ?? [];
      r.push(winner === "HOME_TEAM" ? "W" : winner === "DRAW" ? "D" : "L");
      teamResults.set(homeId, r);
    }
    if ((teamResults.get(awayId)?.length ?? 0) < 5) {
      const r = teamResults.get(awayId) ?? [];
      r.push(winner === "AWAY_TEAM" ? "W" : winner === "DRAW" ? "D" : "L");
      teamResults.set(awayId, r);
    }

    if (homeGoals !== null && awayGoals !== null) {
      teamGD.set(homeId, (teamGD.get(homeId) ?? 0) + (homeGoals - awayGoals));
      teamGD.set(awayId, (teamGD.get(awayId) ?? 0) + (awayGoals - homeGoals));
    }
  }

  // Reverse each team's list so the string reads oldest→newest (rightmost = most recent)
  const form = new Map<number, string>();
  for (const [id, results] of teamResults) {
    form.set(id, [...results].reverse().join(","));
  }
  return { form, gd: teamGD };
}

function descToZoneKey(desc: string): string | null {
  const d = desc.toLowerCase();
  if (d.includes("champions league")) return "ucl";
  if (d.includes("conference"))       return "ecl";
  if (d.includes("europa league"))    return "uel";
  if (d.includes("relegation"))       return "rel";
  if (d.includes("playoff") || d.includes("play-off")) return "playoff";
  return null;
}

function extractZoneRanges(rows: StandingRow[]): Record<string, [number, number]> | null {
  const zones: Record<string, [number, number]> = {};
  for (const row of rows) {
    if (!row.description) continue;
    const zk = descToZoneKey(row.description);
    if (!zk) continue;
    const pos = row.position;
    if (!(zk in zones)) {
      zones[zk] = [pos, pos];
    } else {
      zones[zk] = [Math.min(zones[zk][0], pos), Math.max(zones[zk][1], pos)];
    }
  }
  return Object.keys(zones).length > 0 ? zones : null;
}

export async function getStandings(competitionCode: string, season?: number): Promise<StandingsData> {
  const espnConfig = getEspnLeagueConfig(competitionCode);
  if (espnConfig) return getEspnStandings(espnConfig, season);
  const query = season ? `?season=${season}` : "";
  // Past seasons are immutable — cache forever. Current season uses short TTL so points/form
  // update promptly when a match ends (works for both domestic and international comps).
  const isIntl = INTERNATIONAL_COMP_CODES.has(competitionCode);
  const currentYear = isIntl ? new Date().getFullYear() : getCurrentSeason();
  const standingsTtl = (season && season < currentYear) ? FOREVER_TTL_MS : SCORERS_CURRENT_TTL_MS;
  const isCurrentSeason = !season || season >= currentYear;

  // For international comps we always need match stats (form + GD recomputation).
  // Start that fetch concurrently with the standings fetch so both hit Supabase/fd.org
  // in parallel rather than sequentially — saves one full round-trip on cache miss.
  const matchStatsPromise = (isIntl && isCurrentSeason)
    ? computeStatsFromMatches(competitionCode, currentYear).catch(() => null)
    : Promise.resolve(null);

  // WC knockout status is scraped from Wikipedia — start concurrently so it doesn't
  // add latency after standings + match-stats are already awaited.
  const wcStatusPromise = (competitionCode === "WC" && isCurrentSeason)
    ? getWcKnockoutStatus(isIntl ? currentYear : new Date().getFullYear()).catch(() => new Map<string, KnockoutStatus>())
    : Promise.resolve(new Map<string, KnockoutStatus>());

  const data = await apiFetch(`/competitions/${competitionCode}/standings${query}`, standingsTtl) as any;
  const all: any[] = data.standings ?? [];

  // Detect inter-season drift: fd.org sometimes returns stale standings for "current" season
  // queries during the July–August gap. Two cases:
  //
  // Case A — winner recorded: fd.org still serves the completed season (winner set,
  //   start year behind the expected current year).
  // Case B — pointer switched but data didn't: fd.org updated the season object to the
  //   new year (winner=null, currentMatchday=0) but standings rows still show a full
  //   season of played games.
  //
  // In both cases the new season hasn't actually started yet, so return an empty groups
  // array with seasonNotStarted=true. The client renders an appropriate message instead
  // of a table with wrong teams (promoted/relegated clubs would be missing or extra).
  if (!season) {
    const returnedYear = data.season?.startDate
      ? new Date(data.season.startDate).getFullYear()
      : null;
    const existingTable: any[] =
      (all.find((s: any) => s.type === "TOTAL") ?? all.find((s: any) => s.table?.length > 0))?.table ?? [];
    const maxGamesPlayed: number = existingTable.reduce(
      (m: number, r: any) => Math.max(m, (r.playedGames ?? 0) as number), 0
    );

    // Case A: fd.org explicitly shows a completed season (winner recorded, year mismatch).
    const caseA = data.season?.winner != null && returnedYear !== null && returnedYear < currentYear;
    // Case B: season pointer switched to new year but standings data still has a full
    // season of played games (currentMatchday reset to 0 but rows weren't cleared).
    const caseB = !data.season?.winner
      && (data.season?.currentMatchday ?? 0) < 3
      && maxGamesPlayed > 30;
    // Case C: fd.org correctly serves the new season but no games have been played yet
    // (all teams at 0 games played — the season has been registered but not kicked off).
    const caseC = !data.season?.winner && existingTable.length > 0 && maxGamesPlayed === 0;

    if (caseA || caseB || caseC) {
      return { groups: [], seasonNotStarted: true };
    }
  }

  // Entries that belong to a named group (World Cup, Euros: group="Group A" / "GROUP_A")
  const grouped = all.filter((s) => s.group && s.table?.length > 0);

  let result: StandingsData;
  if (grouped.length > 1) {
    result = {
      groups: grouped.map((s) => ({
        label: formatGroupLabel(s.group),
        type: s.group,
        rows: s.table.map(mapStandingRow),
      })),
    };
  } else {
    const single = all.find((s) => s.type === "TOTAL") ?? all.find((s) => s.table?.length > 0);
    result = single
      ? { groups: [{ label: "Standings", type: single.type ?? "TOTAL", rows: (single.table ?? []).map(mapStandingRow) }] }
      : { groups: [] };
  }

  // Recompute form and GD from FINISHED matches for the current season.
  // For international comps (WC/EC), fd.org's standings update slowly after tournament
  // matches — always recompute both form and GD to stay accurate.
  // For domestic leagues, fd.org standings are reliable; only fill in null form values.
  if (isCurrentSeason && result.groups.length > 0) {
    const needsStats = isIntl
      ? true
      : result.groups.some((g) => g.rows.some((r) => r.form === null));
    if (needsStats) {
      try {
        const seasonYear = isIntl ? currentYear : getCurrentSeason();
        const computed = await (matchStatsPromise ?? computeStatsFromMatches(competitionCode, seasonYear).catch(() => null));
        if (computed) {
          const { form: computedForm, gd: computedGD } = computed;
          for (const group of result.groups) {
            for (const row of group.rows) {
              if (isIntl || row.form === null) {
                const f = computedForm.get(row.team.id);
                if (f) row.form = f;
              }
              if (isIntl) {
                const gd = computedGD.get(row.team.id);
                if (gd !== undefined) row.goalDifference = gd;
              }
            }
          }
        }
      } catch (e) {
        console.warn(`[standings] stats computation failed for ${competitionCode}:`, (e as Error).message);
      }
    }
  }

  // Annotate WC group rows with confirmed knockout status scraped from Wikipedia.
  // EC format doesn't have the same "best 3rd" complexity — skip for now.
  if (competitionCode === "WC" && isCurrentSeason && result.groups.length > 0) {
    try {
      const statusMap = await wcStatusPromise;
      if (statusMap.size > 0) {
        const normalize = (s: string) =>
          s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9 ]/g, "").trim();

        for (const group of result.groups) {
          const allDone = group.rows.every(r => r.playedGames >= 3);
          for (const row of group.rows) {
            const key = normalize(row.team.name);
            const scraped = statusMap.get(key) ?? null;
            if (scraped) {
              row.knockoutStatus = scraped;
            } else if (allDone && row.position === 3) {
              // Group finished, 3rd place — may advance as best 3rd (Wikipedia hasn't confirmed yet)
              row.knockoutStatus = "3rd";
            } else {
              row.knockoutStatus = null;
            }
          }
        }
      }
    } catch (e) {
      console.warn("[standings] WC knockout status fetch failed:", (e as Error).message);
    }
  }

  // Build zoneRanges from fd.org description fields so the client can use live zone data
  // instead of relying solely on ZONE_OVERRIDES. Only extracted when fd.org has populated
  // descriptions (typically mid-season onward). Single-group domestic leagues only —
  // multi-group international tournaments don't use zone bars.
  if (result.groups.length === 1) {
    const zoneRanges = extractZoneRanges(result.groups[0].rows);
    if (zoneRanges) result.zoneRanges = zoneRanges;
  }

  return result;
}

export interface FdStatLeader {
  value: number;
  playedMatches: number;
  player: { id: number; name: string; nationality: string; dateOfBirth: string; position: string };
  team: { id: number; name: string; shortName: string; crest: string; tla: string };
}

function mapFdScorer(s: any, statField: "goals" | "assists"): FdStatLeader {
  return {
    value: s[statField] ?? 0,
    playedMatches: s.playedMatches ?? 0,
    player: {
      id: s.player?.id ?? 0,
      name: s.player?.name ?? "",
      nationality: s.player?.nationality ?? "",
      dateOfBirth: s.player?.dateOfBirth ?? "",
      position: s.player?.position ?? "",
    },
    team: {
      id: s.team?.id ?? 0,
      name: s.team?.name ?? "",
      shortName: s.team?.shortName ?? s.team?.name ?? "",
      crest: s.team?.crest ?? "",
      tla: s.team?.tla ?? "",
    },
  };
}

// Returns top goal scorers and assist leaders from the fd.org scorers endpoint.
// Uses limit=400 so that high-assist/low-goal players (e.g. creative midfielders who
// rarely score) are captured in the assists leaderboard. The same endpoint is already
// cached by getTeamLineup, so this is almost always a cache hit.
// Derives team-level clean sheet counts from all finished matches in the season.
// Uses the same fd.org free tier — one request, cached 1 hour.
// Returned as FdStatLeader[] with player.id=0 (team stat, no per-GK attribution).
export async function getTeamCleanSheets(competitionCode: string, season?: number): Promise<FdStatLeader[]> {
  if (useMock()) return [];

  const isIntl = INTERNATIONAL_COMP_CODES.has(competitionCode);
  const seasonYear = season ?? (isIntl ? new Date().getFullYear() : getCurrentSeason());
  // Same TTL as computeFormFromMatches and getFinishedMatchList so all three share the
  // same cache entry — whichever runs first wins, and they all get consistently fresh data.
  const ttl = season && season < getCurrentSeason() ? FOREVER_TTL_MS : SCORERS_CURRENT_TTL_MS;
  const data = await apiFetch(
    `/competitions/${competitionCode}/matches?season=${seasonYear}&status=FINISHED`,
    ttl
  ) as any;

  const matches: any[] = data.matches ?? [];
  const csMap = new Map<number, { count: number; team: any }>();

  for (const m of matches) {
    const homeGoals: number | null = m.score?.fullTime?.home ?? null;
    const awayGoals: number | null = m.score?.fullTime?.away ?? null;
    if (homeGoals === null || awayGoals === null) continue;

    if (awayGoals === 0 && m.homeTeam?.id) {
      const e = csMap.get(m.homeTeam.id) ?? { count: 0, team: m.homeTeam };
      e.count++;
      csMap.set(m.homeTeam.id, e);
    }
    if (homeGoals === 0 && m.awayTeam?.id) {
      const e = csMap.get(m.awayTeam.id) ?? { count: 0, team: m.awayTeam };
      e.count++;
      csMap.set(m.awayTeam.id, e);
    }
  }

  return Array.from(csMap.values())
    .sort((a, b) => b.count - a.count)
    .slice(0, 20)
    .map(({ count, team }) => ({
      value: count,
      playedMatches: 0,
      player: {
        id: 0,
        name: team?.shortName || team?.name || "",
        nationality: "",
        dateOfBirth: "",
        position: "",
      },
      team: {
        id: team?.id ?? 0,
        name: team?.name ?? "",
        shortName: team?.shortName ?? team?.name ?? "",
        crest: team?.crest ?? "",
        tla: team?.tla ?? "",
      },
    }));
}

export async function getTopScorers(
  competitionCode: string,
  season?: number
): Promise<{ goals: FdStatLeader[]; assists: FdStatLeader[] }> {
  if (useMock()) return { goals: [], assists: [] };
  const espnConfig = getEspnLeagueConfig(competitionCode);
  if (espnConfig) {
    const { goals, assists } = await getEspnScorers(espnConfig, season);
    // Same id-collision risk as getTeamLineup's ESPN branch: the raw ESPN athlete id is
    // needed internally (getEspnScorers is also used by getTeamLineup to join stats onto
    // squad players by that id), but must never reach the client as `player.id` — it gets
    // treated as an fd.org person id downstream and can collide with an unrelated player.
    const stripId = (l: FdStatLeader): FdStatLeader => ({ ...l, player: { ...l.player, id: 0 } });
    return { goals: goals.map(stripId), assists: assists.map(stripId) };
  }

  const isIntl = INTERNATIONAL_COMP_CODES.has(competitionCode);
  const seasonYear = season ?? (isIntl ? new Date().getFullYear() : getCurrentSeason());
  const ttl = season && season < getCurrentSeason() ? FOREVER_TTL_MS : SCORERS_CURRENT_TTL_MS;
  const data = await apiFetch(
    `/competitions/${competitionCode}/scorers?season=${seasonYear}&limit=400`,
    ttl
  ) as any;

  const raw: any[] = data.scorers ?? [];

  const goals = raw
    .slice()                                              // already sorted by goals desc by the API
    .slice(0, 30)
    .map((s) => mapFdScorer(s, "goals"));

  // Assists: fd.org /scorers only lists goal scorers so pure playmakers are absent.
  // For international competitions the live-scorers route rebuilds assists from ESPN.
  // For domestic competitions this partial list is the best available from fd.org.
  const assists = raw
    .filter((s) => (s.assists ?? 0) > 0)
    .sort((a, b) => (b.assists ?? 0) - (a.assists ?? 0))
    .slice(0, 30)
    .map((s) => mapFdScorer(s, "assists"));

  return { goals, assists };
}

export function isInternationalComp(code: string): boolean {
  return INTERNATIONAL_COMP_CODES.has(code);
}

// Returns lightweight finished-match records for building ESPN-based leaderboards.
export interface FinishedMatchRef {
  id: number;
  homeTeam: string;
  homeTeamId: number;
  homeTeamCrest: string;
  awayTeam: string;
  awayTeamId: number;
  awayTeamCrest: string;
  utcDate: string;
}

export async function getFinishedMatchList(
  competitionCode: string,
  season?: number
): Promise<FinishedMatchRef[]> {
  const isIntl = INTERNATIONAL_COMP_CODES.has(competitionCode);
  // WC/EC need an explicit calendar year (their "season" is a single tournament, not a
  // year fd.org resolves as "current" the way a league season is). For everything else
  // (including the continental club cups below), omit the season when none is given and
  // let fd.org resolve "current" itself, rather than guessing via getCurrentSeason()'s
  // local-clock heuristic — same fix already proven for the bracket and scorer probe.
  const query = season ? `&season=${season}` : isIntl ? `&season=${new Date().getFullYear()}` : "";
  const ttl = season && season < getCurrentSeason() ? FOREVER_TTL_MS : SCORERS_CURRENT_TTL_MS;
  const data = await apiFetch(
    `/competitions/${competitionCode}/matches?status=FINISHED${query}`,
    ttl
  ) as any;
  return (data?.matches ?? []).map((m: any) => ({
    id: m.id ?? 0,
    homeTeam: m.homeTeam?.name ?? "",
    homeTeamId: m.homeTeam?.id ?? 0,
    homeTeamCrest: m.homeTeam?.crest ?? "",
    awayTeam: m.awayTeam?.name ?? "",
    awayTeamId: m.awayTeam?.id ?? 0,
    awayTeamCrest: m.awayTeam?.crest ?? "",
    utcDate: m.utcDate ?? "",
  }));
}

export interface CompetitionFixture {
  id: number;
  utcDate: string;
  status: string;
  matchday: number | null;
  stage: string;
  homeTeam: { id: number; name: string; crest: string };
  awayTeam: { id: number; name: string; crest: string };
  scoreHome: number | null;
  scoreAway: number | null;
  winner: string | null;
}

export async function getCompetitionFixtures(
  competitionCode: string,
  season?: number
): Promise<CompetitionFixture[]> {
  if (useMock()) return [];
  const espnConfig = getEspnLeagueConfig(competitionCode);
  if (espnConfig) return getEspnCompetitionFixtures(espnConfig, season);
  const isIntl = INTERNATIONAL_COMP_CODES.has(competitionCode);
  const seasonYear = season ?? (isIntl ? new Date().getFullYear() : getCurrentSeason());
  const isPast = season !== undefined && season < getCurrentSeason();
  const ttl = isPast ? FOREVER_TTL_MS : 5 * 60 * 1000;
  let data: any;
  try {
    data = await apiFetch(`/competitions/${competitionCode}/matches?season=${seasonYear}`, ttl);
  } catch (e: any) {
    // fd.org returns 404 when the season isn't registered yet (e.g. CL 2026-27 in August),
    // and occasionally 400 during the season-transition window before the new season is fully
    // registered. Both mean "no fixtures yet" — return an empty list rather than 500.
    if (/API error (400|404)/.test(e.message)) return [];
    throw e;
  }
  const matches: CompetitionFixture[] = (data?.matches ?? [])
    .filter((m: any) => !["CANCELLED", "SUSPENDED"].includes(m.status))
    .map((m: any): CompetitionFixture => ({
      id: m.id,
      utcDate: m.utcDate ?? "",
      status: m.status ?? "SCHEDULED",
      matchday: m.matchday ?? null,
      stage: m.stage ?? "",
      homeTeam: { id: m.homeTeam?.id ?? 0, name: m.homeTeam?.name ?? "", crest: m.homeTeam?.crest ?? "" },
      awayTeam: { id: m.awayTeam?.id ?? 0, name: m.awayTeam?.name ?? "", crest: m.awayTeam?.crest ?? "" },
      scoreHome: m.score?.fullTime?.home ?? null,
      scoreAway: m.score?.fullTime?.away ?? null,
      winner: m.score?.winner ?? null,
    }));
  // Sort by matchday ascending, then by date
  matches.sort((a, b) => {
    const mdA = a.matchday ?? 9999;
    const mdB = b.matchday ?? 9999;
    if (mdA !== mdB) return mdA - mdB;
    return a.utcDate.localeCompare(b.utcDate);
  });
  return matches;
}

export async function getTeamLineup(teamId: string, competitionCode?: string) {
  if (useMock()) return MOCK_LINEUP;

  // Kick off squad + scorers concurrently when competition code is already known.
  // Squad source: prefer /competitions/{code}/teams (works on fd.org free tier and is
  // already cached in Supabase by getTeams). Fall back to /teams/{id} only when the
  // competition endpoint doesn't contain this team (e.g. search result from another league).
  const isEspnComp = competitionCode !== undefined && isEspnLeague(competitionCode);
  const espnCompConfig = isEspnComp ? getEspnLeagueConfig(competitionCode!) : undefined;

  const [teamData, preloadedScorers] = isEspnComp
    ? await Promise.all([
        getEspnTeamDataForLineup(parseInt(teamId, 10), espnCompConfig!),
        getEspnScorers(espnCompConfig!).then((d) => ({
          scorers: d.goals.map((g) => ({
            player: { id: g.player.id },
            playedMatches: 0,
            goals: g.value,
            assists: 0,
          })),
        })).catch(() => null),
      ])
    : await Promise.all([
        (async () => {
          if (competitionCode) {
            try {
              const d = await apiFetch(`/competitions/${competitionCode}/teams`, getSquadTTL()) as any;
              const found = d.teams?.find((t: any) => String(t.id) === String(teamId));
              if (found?.squad?.length > 0) return found;
            } catch { /* fall through to /teams/{id} */ }
          }
          return apiFetch(`/teams/${teamId}`, getSquadTTL());
        })(),
        competitionCode
          ? apiFetch(`/competitions/${competitionCode}/scorers?season=${getCurrentSeason()}&limit=400`, SCORERS_CURRENT_TTL_MS).catch(() => null)
          : Promise.resolve(null),
      ]);

  const data = teamData as any;
  let squad: any[] = data.squad ?? [];

  // Resolve competition code (caller-supplied first, fall back to team's running competition)
  const compCode = competitionCode
    ?? (!isEspnComp
        ? (data.runningCompetitions as any[] | undefined)?.find((c: any) => c.type === "LEAGUE")?.code
        : undefined);

  // Squad reconciliation against Transfermarkt's /kader/ page — club competitions only
  // (WC/EC national squads are sourced from Wikipedia below and never touch this).
  // fd.org's squad list is additive-only cached data: a transferred-out player can linger
  // on his old club's squad for up to 24h after the move because nothing ever removes him.
  // TM's kader page reflects transfers faster and is scraped fresh per team, so when it
  // returns a plausible full squad we treat it as the source of truth for *membership* and
  // drop any fd.org player it no longer lists. The MIN_TM_SQUAD size floor guards against a
  // failed/partial scrape (which returns [] or a handful of rows) wiping a real squad — in
  // that case we skip filtering and fall back to fd.org-only, same as before this change.
  // 15s cap so a slow TM cold-start doesn't block the entire lineup response.
  let tmClubSquad: TmSquadPlayer[] = [];
  const MIN_TM_SQUAD_FOR_FILTER = 15;
  // A second, post-filter floor: TM's club search can resolve to the wrong entity entirely
  // (e.g. a same-named club in an unrelated league) — that wrong squad can still be >=15
  // players, defeating the floor above, but will share almost no names with the real fd.org
  // squad. If filtering would leave fewer than a fieldable XI, the TM match is untrustworthy —
  // discard it completely (skip filtering AND skip the addMissing supplement below) rather
  // than trust its player list for either removal or addition.
  const MIN_SURVIVING_SQUAD = 11;
  if (compCode && compCode !== "WC" && compCode !== "EC") {
    // ESPN calendar-year leagues (MLS etc.) use the calendar year, not the European season.
    const tmSeason = espnCompConfig ? getEspnCurrentSeason(espnCompConfig) : getCurrentSeason();
    try {
      tmClubSquad = await Promise.race([
        getTmClubSquad(data.name, tmSeason),
        new Promise<TmSquadPlayer[]>((resolve) => setTimeout(() => resolve([]), 7_000)),
      ]);
    } catch (e) {
      console.warn(`[lineup] TM squad fetch failed for ${data.name}:`, (e as Error).message);
    }
    if (tmClubSquad.length >= MIN_TM_SQUAD_FOR_FILTER) {
      const tmNorms = tmClubSquad.map((p) => normPlayerName(p.name));
      const before = squad.length;
      const filtered = squad.filter((p: any) =>
        tmNorms.some((tn) => playerNamesMatch(tn, normPlayerName(p.name)))
      );
      if (filtered.length < MIN_SURVIVING_SQUAD && before >= MIN_SURVIVING_SQUAD) {
        console.warn(`[lineup] TM squad for ${data.name} shares almost no names with fd.org's squad (${filtered.length}/${before} survived) — likely resolved to the wrong club; discarding TM data entirely for this team`);
        tmClubSquad = [];
      } else {
        const removed = before - filtered.length;
        if (removed > 0) {
          console.log(`[lineup] TM reconciliation: removed ${removed} player(s) no longer on ${data.name}'s TM roster`);
        }
        squad = filtered;
      }
    }
  }

  // Process scorers — use the pre-loaded result, or fetch now if compCode was unknown upfront
  const appearances = new Map<number, number>();
  const goalStats = new Map<number, { goals: number; assists: number }>();
  if (isEspnComp) {
    for (const s of (preloadedScorers as any)?.scorers ?? []) {
      if (s.player?.id) {
        appearances.set(s.player.id, s.playedMatches ?? 0);
        goalStats.set(s.player.id, { goals: s.goals ?? 0, assists: s.assists ?? 0 });
      }
    }
  } else if (compCode) {
    try {
      const scorersRaw = (preloadedScorers ??
        await apiFetch(`/competitions/${compCode}/scorers?season=${getCurrentSeason()}&limit=400`, SCORERS_CURRENT_TTL_MS)) as any;
      for (const s of scorersRaw?.scorers ?? []) {
        if (s.player?.id) {
          appearances.set(s.player.id, s.playedMatches ?? 0);
          goalStats.set(s.player.id, { goals: s.goals ?? 0, assists: s.assists ?? 0 });
        }
      }
    } catch { /* graceful degradation — sorting falls back to career/photo signal */ }

    // Pre-warm the 5 most-recent past-season scorer caches for the main competition only.
    // CL/EL are skipped here — they're only fetched if a player actually appeared in them.
    // Limit to 5 (not all 10 career seasons) to halve warmup time; older seasons are warmed
    // lazily when a player's career panel is opened.
    (async () => {
      for (const season of getCareerSeasons().slice(0, 5)) {
        apiFetch(`/competitions/${compCode}/scorers?season=${season}&limit=400`, FOREVER_TTL_MS).catch(() => {});
        await sleep(500);
      }
    })();
  }

  const squadForPhotos = squad.map((p: any) => ({ id: p.id, name: p.name }));
  let allSquadPhotos: Record<number, string | null>;
  let careerApps: Map<number, number>;

  // Merge photo sources: lower-priority spread first, higher-priority nulls never overwrite real URLs.
  // SofaScore returns explicit null for all players when blocked (403) — without this guard
  // those nulls would overwrite valid TheSportsDB photos in the spread.
  function mergePhotos(...sources: Record<number, string | null>[]): Record<number, string | null> {
    const out: Record<number, string | null> = {};
    for (const src of sources) {
      for (const [id, url] of Object.entries(src)) {
        if (url !== null || !(Number(id) in out)) out[Number(id)] = url;
      }
    }
    return out;
  }

  // SofaScore's top-players endpoint, name-keyed, used below to fill in appearances/goals/
  // assists for players fd.org's scorers endpoint omits entirely (anyone with 0 goals this
  // season) — ESPN leagues are out of scope for this fix, keep their existing behavior.
  let ssSquadStats: Map<string, SquadStatLine>;

  if (compCode === "PL") {
    // Fire all three photo sources + career totals + squad stats concurrently; merge photos
    // by priority FPL > SS > TSDB
    const [fplPhotos, ssPhotos, tsdbPhotos, wikiAppMap, squadStats] = await Promise.all([
      fetchFplPhotos(squadForPhotos),
      fetchSofaScorePhotos(squadForPhotos, data.name, teamId),
      fetchPhotos(squadForPhotos, data.name),
      fetchCareerAppTotals(squad),
      isEspnComp ? Promise.resolve(new Map<string, SquadStatLine>()) : fetchSofaScoreSquadStats(data.name, teamId, compCode),
    ]);
    allSquadPhotos = mergePhotos(tsdbPhotos, ssPhotos, fplPhotos);
    careerApps = wikiAppMap;
    ssSquadStats = squadStats;
  } else {
    // Fire both photo sources + career totals + squad stats concurrently; merge photos by
    // priority SS > TSDB
    const [ssPhotos, tsdbPhotos, wikiAppMap, squadStats] = await Promise.all([
      fetchSofaScorePhotos(squadForPhotos, data.name, teamId),
      fetchPhotos(squadForPhotos, data.name),
      fetchCareerAppTotals(squad),
      isEspnComp || !compCode ? Promise.resolve(new Map<string, SquadStatLine>()) : fetchSofaScoreSquadStats(data.name, teamId, compCode),
    ]);
    allSquadPhotos = mergePhotos(tsdbPhotos, ssPhotos);
    careerApps = wikiAppMap;
    ssSquadStats = squadStats;
  }

  // Populate the photo cache for use by getMatchLineups()
  for (const [id, url] of Object.entries(allSquadPhotos)) {
    setPhotoCache(Number(id), url);
  }

  let xi = selectXI(squad, allSquadPhotos, appearances, careerApps);
  const starterIds = new Set(xi.map((x) => x.player.id));

  // Bench: all non-starters (no cap — squad view shows all).
  // Players with null position get a CM fallback via mapBenchPlayer below.
  const bench = squad
    .filter((p) => !starterIds.has(p.id))
    .sort((a, b) => {
      const ag = GENERIC_POS.has(a.position) ? 1 : 0;
      const bg = GENERIC_POS.has(b.position) ? 1 : 0;
      if (ag !== bg) return ag - bg;
      const aApps = appearances.get(a.id) ?? 0;
      const bApps = appearances.get(b.id) ?? 0;
      if (aApps !== bApps) return bApps - aApps;
      const ap = allSquadPhotos[a.id] ? 0 : 1;
      const bp = allSquadPhotos[b.id] ? 0 : 1;
      if (ap !== bp) return ap - bp;
      const aCareer = careerApps.get(a.id) ?? 0;
      const bCareer = careerApps.get(b.id) ?? 0;
      return bCareer - aCareer;
    });

  // Squad supplement: add players missing from fd.org via web scrapers.
  // International comps → Wikipedia tournament squads (complete 26-man rosters).
  // Club comps → Transfermarkt /kader/ page (comprehensive for all leagues).
  // Supplemented players get id=0 by default — visible in squad view but non-interactive —
  // unless a TM id is available (club comps only; Wikipedia-sourced WC/EC players have no TM
  // id to anchor on), in which case Phase E Part 2 resolves a surrogate identity below so
  // they become a real, clickable (if data-thin) profile instead.
  type SupplementPlayer = { id: 0; name: string; position: string; dateOfBirth: string; tmId?: number };
  const supplementPlayers: SupplementPlayer[] = [];

  function buildExistingNorms(): Set<string> {
    return new Set([
      ...xi.map(({ player: p }) => normPlayerName(p.name)),
      ...bench.map((p: any) => normPlayerName(p.name)),
    ]);
  }

  function addMissing(
    candidates: Array<{ name: string; position: string; dateOfBirth?: string; tmId?: number }>,
    existingNorms: Set<string>,
    source: string
  ) {
    let added = 0;
    for (const wp of candidates) {
      const wpNorm = normPlayerName(wp.name);
      const alreadyPresent = Array.from(existingNorms).some((en) => playerNamesMatch(en, wpNorm));
      if (alreadyPresent) continue;
      supplementPlayers.push({ id: 0, name: wp.name, position: wp.position, dateOfBirth: wp.dateOfBirth ?? "", tmId: wp.tmId });
      existingNorms.add(wpNorm);
      added++;
    }
    if (added > 0) console.log(`[lineup] ${source} supplement: +${added} players for ${data.name}`);
  }

  if (compCode === "WC") {
    try {
      const wikiSquad = await getWcSquadFromWiki(data.name);
      addMissing(wikiSquad, buildExistingNorms(), "WC Wikipedia");
    } catch (e) {
      console.warn(`[lineup] WC Wikipedia supplement failed:`, (e as Error).message);
    }
  } else if (compCode === "EC") {
    try {
      const wikiSquad = await getEcSquadFromWiki(data.name);
      addMissing(wikiSquad, buildExistingNorms(), "EC Wikipedia");
    } catch (e) {
      console.warn(`[lineup] EC Wikipedia supplement failed:`, (e as Error).message);
    }
  } else if (compCode) {
    // Club competitions: add any TM players fd.org is missing. Reuses the same tmClubSquad
    // fetched above during reconciliation — no second scrape needed.
    addMissing(tmClubSquad, buildExistingNorms(), `TM (${compCode})`);
  }

  // When fd.org returned an empty squad, promote TM supplement players to form the XI.
  // supplementPlayers have specific TM positions (e.g. "Central Midfield") so selectXI
  // can build a formation from them; remaining non-starters stay in supplementPlayers.
  if (xi.length === 0 && supplementPlayers.length >= 11) {
    // Use negative sequential IDs so selectXI's deduplication set works correctly
    // (all supplement players would otherwise share id=0 and collide).
    const fakeSquad = supplementPlayers.map((p, i) => ({
      id: -(i + 1),
      name: p.name,
      position: p.position,
      nationality: "",
      dateOfBirth: p.dateOfBirth,
      shirtNumber: null,
    }));
    const tmXi = selectXI(fakeSquad, {}, new Map(), new Map());
    if (tmXi.length >= 11) {
      const tmStarterByName = new Map(supplementPlayers.map((p) => [p.name, p]));
      const tmStarterNames = new Set(tmXi.map((x) => x.player.name));
      const remaining = supplementPlayers.filter((p) => !tmStarterNames.has(p.name));
      supplementPlayers.splice(0, supplementPlayers.length, ...remaining);
      // Resolve a real surrogate id for starters with a TM id (Phase E Part 2); id=0
      // (non-interactive) only for the rare case a TM-sourced starter has none.
      xi = await Promise.all(tmXi.map(async (x) => {
        const sp = tmStarterByName.get(x.player.name);
        const id = sp?.tmId != null && getIdentityMode() !== "off"
          ? await resolvePlayerIdentity(
              { name: x.player.name, dob: null, club: data.name, nationality: null, position: x.player.position },
              "transfermarkt", String(sp.tmId)
            ).catch(() => 0)
          : 0;
        return { ...x, player: { ...x.player, id } };
      }));
      console.log(`[lineup] TM XI fallback for ${data.name}: ${tmXi.length} starters`);
    }
  }

  const photos = allSquadPhotos;

  // Background pre-warm: fetch career/trophies + resolve TM slug for starters/bench not yet
  // cached, so clicking a player is instant rather than 3-7s cold.
  // Career priority matches getPlayer(): SofaScore (real assists, full history) primary,
  // Transfermarkt (current season only — its full history is paywalled) backup. Wikipedia is
  // NEVER used for career here: its club tables have no Assists column, and since any cached
  // player_seasons row makes getPlayer() treat the player as already-scraped, writing
  // Wikipedia's assists-less rows here would silently lock in broken data for most players
  // before they ever visit a profile page — this is what caused the original bug to recur.
  // Batches of 3 with 200ms between batches to avoid hammering any of the sources.
  (async () => {
    const displayed = [
      ...xi.map(({ player: p }) => ({ id: p.id as number, name: p.name as string })),
      ...bench.map((p: any) => ({ id: p.id as number, name: p.name as string })),
    ].filter((p) => !careerApps.has(p.id));
    const BATCH = 3;
    for (let i = 0; i < displayed.length; i += BATCH) {
      await Promise.all(displayed.slice(i, i + BATCH).map(async (p) => {
        try {
          const [wikiData, sofaCareer, tmCareer] = await Promise.all([
            fetchPlayerWikiData(p.name, false, true),
            fetchSofaScoreCareer(p.name, p.id).catch(() => [] as WikiCareerRow[]),
            scrapeTransfermarktPlayerStats(p.name, data.name, p.id).catch(() => [] as TmCareerRow[]),
          ]);
          const career = sofaCareer.length > 0
            ? sofaCareer
            : tmCareer.map((r) => ({ season: r.season, team: r.team, league: r.competition, appearances: r.appearances, goals: r.goals, assists: r.assists }));
          if (career.length > 0) setWikiStats(p.id, p.name, career);
          if (wikiData.trophies.length > 0) setWikiTrophies(p.id, p.name, wikiData.trophies);
        } catch {}
      }));
      if (i + BATCH < displayed.length) await sleep(200);
    }
  })().catch(() => {});

  // ESPN athlete ids and fd.org person ids are different, unrelated numbering spaces that
  // can coincidentally collide (confirmed live: an ESPN id landed on an unrelated real
  // fd.org player's profile). Phase F Part A: resolve a real surrogate id via the identity
  // layer (the roster anchor has name/DOB/nationality/position — enough to build a usable
  // CandidateAnchor, unlike the match-lineup ESPN path) instead of the old sentinel id: 0.
  // espnAthleteId is kept alongside too — other callers (scorers/assists leaderboards)
  // still key off it directly.
  async function resolveEspnId(p: any): Promise<number> {
    if (!isEspnComp) return p.id;
    if (getIdentityMode() === "off") return 0;
    return resolvePlayerIdentity(
      { name: p.name, dob: p.dateOfBirth ?? null, club: data.name, nationality: p.nationality ?? null, position: p.position },
      "espn", String(p.id)
    ).catch(() => 0);
  }

  // fd.org's own per-id scorers data wins whenever present (a player who's scored —
  // its appearances/goals/assists are already correct, confirmed live). Otherwise fall
  // back to SofaScore's name-matched squad stats, which cover non-scorers fd.org's
  // scorers endpoint omits entirely (see sofaScoreSquadStats.ts).
  function resolvePlayerStats(p: any): SquadStatLine {
    if (appearances.has(p.id)) {
      return {
        appearances: appearances.get(p.id)!,
        goals: goalStats.get(p.id)?.goals ?? 0,
        assists: goalStats.get(p.id)?.assists ?? 0,
      };
    }
    const ssHit = ssSquadStats.get(normSquadStatsName(p.name)) ?? ssSquadStats.get(normSquadStatsName(p.shortName ?? ""));
    return ssHit ?? { appearances: 0, goals: 0, assists: 0 };
  }

  async function mapBenchPlayer(p: any) {
    const role = getRole(p.position) ?? "CM";
    const stats = resolvePlayerStats(p);
    return {
      id: await resolveEspnId(p),
      ...(isEspnComp ? { espnAthleteId: p.id } : {}),
      name: p.name,
      position: broadPosition(role),
      role,
      nationality: p.nationality ?? "",
      dateOfBirth: p.dateOfBirth ?? "",
      shirtNumber: p.shirtNumber ?? null,
      photo: photos[p.id] ?? null,
      appearances: stats.appearances,
      goals: stats.goals,
      assists: stats.assists,
    };
  }

  // Phase E Part 2: resolve a real surrogate id for supplement players with a TM id,
  // instead of the sentinel id=0 — makes them clickable to a TM-data-only profile.
  // Wikipedia-sourced WC/EC supplements have no TM id and stay id=0 (unchanged).
  const resolvedSupplementPlayers = await Promise.all(
    supplementPlayers.map(async (p) => {
      const id = p.tmId != null && getIdentityMode() !== "off"
        ? await resolvePlayerIdentity(
            { name: p.name, dob: null, club: data.name, nationality: null, position: p.position },
            "transfermarkt", String(p.tmId)
          ).catch(() => 0)
        : 0;
      return { ...p, id };
    })
  );

  const resolvedStarters = await Promise.all(xi.map(async ({ player: p, role }) => {
    const stats = resolvePlayerStats(p);
    return {
      id: await resolveEspnId(p),
      ...(isEspnComp ? { espnAthleteId: p.id } : {}),
      name: p.name,
      position: broadPosition(role),
      role,
      nationality: p.nationality ?? "",
      dateOfBirth: p.dateOfBirth ?? "",
      shirtNumber: p.shirtNumber ?? null,
      photo: photos[p.id] ?? null,
      appearances: stats.appearances,
      goals: stats.goals,
      assists: stats.assists,
    };
  }));
  const resolvedBench = await Promise.all(bench.map(mapBenchPlayer));

  return {
    competitionCode: compCode ?? null,
    formation: formationString(xi),
    starters: resolvedStarters,
    bench: [
      ...resolvedBench,
      // Supplemented players: from Wikipedia or TM, appear in squad view only.
      ...resolvedSupplementPlayers.map((p) => {
        const role = getRole(p.position) ?? "CM";
        return {
          id: p.id,
          name: p.name,
          position: broadPosition(role),
          role,
          nationality: "",
          dateOfBirth: p.dateOfBirth,
          shirtNumber: null,
          photo: null,
          appearances: 0,
          goals: 0,
          assists: 0,
        };
      }),
    ],
  };
}

// ── Stats via scorers endpoint ────────────────────────────────────────────────
// Season starts in August — 2025 = 2025/26 season.
// Recomputed on each call so a long-lived server process stays correct across
// the August boundary without requiring a restart.
function getCurrentSeason(): number {
  const n = new Date();
  return n.getFullYear() - (n.getMonth() < 7 ? 1 : 0);
}
// Past seasons to query — goes back 10 years. Past-season data is immutable.
function getCareerSeasons(): number[] {
  const cs = getCurrentSeason();
  return Array.from({ length: 10 }, (_, i) => cs - 1 - i);
}

// Human-readable names for competition codes shown in the career panel
export const COMP_DISPLAY: Record<string, string> = {
  PL:  "Premier League",
  PD:  "La Liga",
  BL1: "Bundesliga",
  SA:  "Serie A",
  FL1: "Ligue 1",
  DED: "Eredivisie",
  BSA: "Brasileirão",
  PPL: "Primeira Liga",
  ELC: "Championship",
  CL:  "Champions League",
  EL:  "Europa League",
  ECL: "Conference League",
  CLI: "Copa Libertadores",
  EC:  "Euro",
  WC:  "World Cup",
};

const DOMESTIC_LEAGUE_CODES = ["PL", "PD", "BL1", "SA", "FL1", "DED", "BSA", "PPL", "ELC"] as const;
// Reverse of COMP_DISPLAY for just the domestic leagues, through normalizeComp so it matches
// regardless of which source's spelling variant produced the cached row ("LaLiga" from
// SofaScore, "La Liga" from fd.org's own COMP_DISPLAY both normalize to the same "laliga" key).
const DOMESTIC_COMP_BY_NORM: Record<string, string> = Object.fromEntries(
  DOMESTIC_LEAGUE_CODES.map((code) => [normalizeComp(COMP_DISPLAY[code]), code])
);

// Falls back to the player's own most recent cached domestic-league row when the live fd.org
// signal is unavailable or unusable — specifically, during an international window, fd.org's
// /persons endpoint reports the player's national team as currentTeam (which has no club
// league in runningCompetitions at all), silencing the normal self-correction mechanism at
// exactly the moment a wrong stored competition tag most needs to recover. A stale row's
// *stats* don't matter here — only that its *competition name* still correctly identifies
// which domestic league it's for, which remains true even when the numbers in it are outdated.
function inferDomesticCompFromCache(cachedStats: WikiCareerRow[] | null): string | undefined {
  if (!cachedStats) return undefined;
  const domesticRows = cachedStats
    .filter((r) => DOMESTIC_COMP_BY_NORM[normalizeComp(r.league ?? "")])
    .sort((a, b) => b.season.localeCompare(a.season));
  return domesticRows[0] ? DOMESTIC_COMP_BY_NORM[normalizeComp(domesticRows[0].league)] : undefined;
}

interface ScorerEntry {
  goals: number;
  assists: number;
  appearances: number;
  team: string | null;
}

async function fetchScorerStats(
  playerId: number,
  competitionCode: string,
  season?: number
): Promise<ScorerEntry | null> {
  try {
    // Omitting season lets fd.org resolve "current" itself, same as getStandings() and
    // getBracketMatches() — avoids re-deriving "current" via getCurrentSeason()'s local-clock
    // heuristic, which is what caused an earlier (now-fixed) stale-bracket bug.
    const query = season ? `&season=${season}` : "";
    const ttl = season && season < getCurrentSeason() ? FOREVER_TTL_MS : SCORERS_CURRENT_TTL_MS;
    const data = await apiFetch(
      `/competitions/${competitionCode}/scorers?limit=400${query}`,
      ttl
    ) as any;
    const hit = data.scorers?.find((s: any) => s.player.id === playerId);
    if (!hit) return null;
    return {
      goals: hit.goals ?? 0,
      assists: hit.assists ?? 0,
      appearances: hit.playedMatches ?? 0,
      team: hit.team?.name ?? null,
    };
  } catch {
    return null;
  }
}

export async function getTeamSquadPlayers(teamId: string): Promise<{ teamName: string; players: Array<{ id: number; name: string }> }> {
  if (useMock()) return { teamName: "", players: [] };
  const data = await apiFetch(`/teams/${teamId}`, getSquadTTL()) as any;
  return {
    teamName: data.name ?? "",
    players: (data.squad ?? []).map((p: any) => ({ id: p.id as number, name: p.name as string })),
  };
}

// Merge career rows from TM (most granular), Wikipedia, and WorldFootball.net.
// Priority: TM (per-competition, accurate) → Wiki (historical aggregate) → WF (deep history fallback).
// For any season TM covers, TM rows win entirely. Wiki fills gaps TM misses.
// WF fills gaps neither TM nor Wiki covers.
function mergeCareerSources(
  wikiRows: Array<{ season: string; team: string; league: string; appearances: number; goals: number; assists: number }>,
  tmRows: TmCareerRow[],
  wfRows: WfCareerRow[] = []
): Array<{ season: string; team: string; league: string; appearances: number; goals: number; assists: number }> {
  // Keyed by (season, competition, team), not just (season, competition) — a real mid-season
  // transfer (two different clubs, same season/competition) must produce two rows, not have
  // the second club's row silently excluded as if it were already "covered." teamKeyword()
  // (theSportsDb.ts) is reused rather than a new normalizer — it already strips generic club
  // prefixes/suffixes, tolerating the kind of name-spelling variance sources disagree on for
  // the SAME club (e.g. "Arsenal FC" vs "Arsenal") without treating that as a second stint.
  const keyOf = (season: string, competition: string, team: string) =>
    `${season}|${normalizeComp(competition)}|${teamKeyword(team)}`;

  const tmKeys = new Set(tmRows.map((r) => keyOf(r.season, r.competition, r.team)));
  const tmConverted = tmRows.map((r) => ({
    season: r.season,
    team: r.team,
    league: r.competition,
    appearances: r.appearances,
    goals: r.goals,
    assists: r.assists,
  }));

  const wikiGap = wikiRows.filter((r) => !tmKeys.has(keyOf(r.season, r.league || "", r.team)));

  // WF fills (season, competition, team) triples neither TM nor Wiki/SofaScore covers
  const coveredKeys = new Set([
    ...tmKeys,
    ...wikiGap.map((r) => keyOf(r.season, r.league || "", r.team)),
  ]);
  const wfGap = wfRows
    .filter((r) => !coveredKeys.has(keyOf(r.season, r.competition, r.team)))
    .map((r) => ({
      season: r.season,
      team: r.team,
      league: r.competition,
      appearances: r.appearances,
      goals: r.goals,
      assists: 0,
    }));

  return [...tmConverted, ...wikiGap, ...wfGap];
}

// Normalise a trophy name for cross-source matching:
// strips leading country adjectives and collapses punctuation/spacing.
function normTrophyName(name: string): string {
  return name
    .toLowerCase()
    .replace(/^(english|spanish|german|italian|french|portuguese|dutch|scottish|belgian)\s+/i, "")
    .replace(/[^a-z0-9 ]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// Merge Transfermarkt player honours with Wikipedia player trophies.
// Wikipedia is the primary source (has team attribution); TM fills gaps.
// For trophies found in both, we union the years lists.
function mergePlayerTrophies(wikiTrophies: Trophy[], tmTrophies: TmClubTrophy[]): Trophy[] {
  if (tmTrophies.length === 0) return wikiTrophies;

  const result: Trophy[] = wikiTrophies.map((t) => ({ ...t, years: [...t.years] }));
  const wikiIdx = new Map<string, Trophy>(result.map((t) => [normTrophyName(t.name), t]));

  for (const tm of tmTrophies) {
    const key = normTrophyName(tm.name);
    const existing = wikiIdx.get(key);
    if (existing) {
      // Enrich years from TM (union, sorted)
      const merged = [...new Set([...existing.years, ...tm.years])].sort();
      existing.years = merged;
    } else {
      // TM has something Wikipedia missed — add it (no team info available from TM)
      const cat: Trophy["category"] = tm.category === "International" ? "international" : "club";
      const entry: Trophy = { name: tm.name, team: "", category: cat, years: tm.years };
      result.push(entry);
      wikiIdx.set(key, entry);
    }
  }

  return result;
}

// Phase E Part 2: assembles a profile for a player who has no fd.org data at all — a
// Transfermarkt-supplemented squad player (fd.org's current listing doesn't include them,
// e.g. injured/loaned out). Necessarily thinner than getPlayer()'s fd.org-anchored profile:
// no DOB, nationality, or photo exist anywhere in this codebase for a TM-only player — only
// name, position (both stored on player_identity at resolve time) and whatever TM's
// current-season stats + honours scrapes return. Matches getPlayer()'s return shape so
// playerStore.ts's existing saveProfile/getStoredProfile cache path works unchanged.
export async function getTmOnlyPlayerProfile(internalId: number, tmRef: PlayerSourceRef) {
  const identity = await getIdentity(internalId);
  const name = identity?.display_name ?? tmRef.external_name ?? "Unknown";
  const tmId = tmRef.external_id ? parseInt(tmRef.external_id, 10) : undefined;

  const [tmCareer, tmTrophies] = await Promise.all([
    identity?.club
      ? scrapeTransfermarktPlayerStats(name, identity.club, tmId).catch(() => [] as TmCareerRow[])
      : Promise.resolve([] as TmCareerRow[]),
    scrapeTransfermarktPlayerHonours(name, tmId).catch(() => [] as TmClubTrophy[]),
  ]);

  const career = tmCareer.map((r) => ({
    season: r.season, team: r.team, competition: r.competition,
    appearances: r.appearances, goals: r.goals, assists: r.assists,
  }));
  const totals = career.reduce(
    (acc, r) => ({ appearances: acc.appearances + r.appearances, goals: acc.goals + r.goals, assists: acc.assists + r.assists }),
    { appearances: 0, goals: 0, assists: 0 }
  );
  const currentSeasonStr = `${getCurrentSeason()}/${String(getCurrentSeason() + 1).slice(2)}`;
  const currentSeasonRow = career.find((r) => r.season === currentSeasonStr);

  return {
    id: internalId,
    name,
    photo: null,
    nationality: identity?.nationality ?? "",
    dateOfBirth: identity?.dob ?? "",
    position: identity?.position ?? "",
    competition: "",
    currentSeason: {
      appearances: currentSeasonRow?.appearances ?? 0,
      goals: currentSeasonRow?.goals ?? 0,
      assists: currentSeasonRow?.assists ?? 0,
      minutesPlayed: 0,
    },
    career,
    totals,
    trophies: mergePlayerTrophies([], tmTrophies),
  };
}

// Phase F Part A: assembles a profile for an ESPN-league roster player (MLS, Liga MX,
// Scottish Premiership, Liga Argentina, J1 League, Süper Lig — leagues fd.org doesn't cover
// at all). Richer than getTmOnlyPlayerProfile: the roster anchor already carries DOB/
// nationality/position, stored on player_identity at resolve time, unlike the TM-only case.
// Career is current-season-only and empty for now — no multi-season ESPN scrape exists in
// this codebase, and populating even the current season needs getTopScorers'/
// getEspnAssistLeaders' id-stripping changed too (they feed the separate stat-leaders
// sidebar, a wider-blast-radius change deliberately left as its own follow-on, not bundled
// into this pass per the plan).
export async function getEspnOnlyPlayerProfile(internalId: number, espnRef: PlayerSourceRef) {
  const identity = await getIdentity(internalId);
  const name = identity?.display_name ?? espnRef.external_name ?? "Unknown";

  return {
    id: internalId,
    name,
    photo: null,
    nationality: identity?.nationality ?? "",
    dateOfBirth: identity?.dob ?? "",
    position: identity?.position ?? "",
    competition: "",
    currentSeason: { appearances: 0, goals: 0, assists: 0, minutesPlayed: 0 },
    career: [] as Array<{ season: string; team: string; competition: string; appearances: number; goals: number; assists: number }>,
    totals: { appearances: 0, goals: 0, assists: 0 },
    trophies: [] as Trophy[],
  };
}

export async function getPlayer(playerId: string, competitionCode = "PL") {
  if (useMock()) return { ...MOCK_PLAYER_STATS, id: playerId, name: "Bukayo Saka" };

  const id = parseInt(playerId, 10);

  // Phase 1: bio + both DB caches in parallel — saves 2 sequential round-trips.

  const [personData, cachedStats, cachedTrophies, tmCupChecked, ssCacheExists] = await Promise.all([
    apiFetch(`/persons/${id}`, 24 * 60 * 60 * 1000) as Promise<any>,
    getWikiStats(id),
    getWikiTrophies(id),
    getTmCupChecked(id),
    getCached(`/ss-career/${id}`).then(Boolean),
  ]);

  // fd.org's /persons currentTeam occasionally reports a player's national team instead of
  // their club around international windows (e.g. currentTeam.name === "Spain") — treat a
  // currentTeam matching the player's own nationality as unreliable rather than trusting it.
  const currentTeamIsReliable = !!personData.currentTeam?.name && personData.currentTeam.name !== personData.nationality;
  const reliableClubName = currentTeamIsReliable ? personData.currentTeam.name : "";

  // Identity layer: an anchor built from fd.org's own bio fields, threaded into the
  // scrapers below so they can score their own candidates against it alongside (shadow
  // mode) or instead of (on mode) their existing name-only heuristic. A no-op everywhere
  // IDENTITY_MODE is "off" (the default) — see services/identity/resolver.ts.
  const identityAnchor: CandidateAnchor = {
    name: personData.name,
    dob: personData.dateOfBirth ?? null,
    club: reliableClubName || null,
    nationality: personData.nationality ?? null,
    position: personData.section ?? personData.position ?? null,
  };

  // Ensure the fd.org anchor identity exists regardless of whether any downstream source
  // finds a candidate to score — previously this only happened as a side effect of a
  // successful shadow-match, so a player with zero matches from every source (common for
  // genuinely new/obscure discoveries — confirmed live 3x during the shadow-mode
  // observation week) never got an identity record at all. resolvePlayerIdentity is
  // idempotent (finds the existing ref via getRefBySourceId before ever creating one), so
  // this is safe to call on every getPlayer() invocation with no risk of duplicates.
  // Captured as a promise (not just fired via waitUntil) so Phase D's re-keyed writes below
  // can reuse its resolved value instead of resolving the same identity a second time.
  const identityResolvePromise = getIdentityMode() !== "off"
    ? resolvePlayerIdentity(identityAnchor, "fdorg", String(id)).catch((e) => {
        console.warn(`[identity] anchor ensure failed for fdId=${id}: ${(e as Error).message}`);
        return null;
      })
    : Promise.resolve(null);
  waitUntil(identityResolvePromise);

  // The caller-supplied competition can be wrong and, once persisted to player_profiles,
  // never self-corrects (every later refresh just reuses the stored value) — e.g. a player
  // visited via a route that didn't know their real league defaults to "PL". Cross-check
  // against the current team's own runningCompetitions (already embedded in personData, no
  // extra fetch needed — same field already used elsewhere in this file to resolve a team's
  // domestic league). Only trust it when currentTeam itself is reliable (see above) — during
  // an international window a national team's runningCompetitions lists tournaments like the
  // Nations League, not the player's actual domestic league.
  const teamLeagueCode = currentTeamIsReliable
    ? (personData.currentTeam?.runningCompetitions as any[] | undefined)?.find((c: any) => c.type === "LEAGUE")?.code
    : undefined;
  // Second fallback, for exactly when the live signal above is unavailable (international
  // window): infer from the player's own cached career history instead of blindly trusting
  // the caller-supplied value, which is what let a wrong tag self-perpetuate indefinitely —
  // see inferDomesticCompFromCache's own comment for why this is safe even when that row's
  // stats are stale.
  const resolvedCompetitionCode = teamLeagueCode ?? inferDomesticCompFromCache(cachedStats) ?? competitionCode;
  const probeComps = [...new Set([resolvedCompetitionCode, "CL", "EL"])];

  // Current season string e.g. "2025/26"
  const currentSeasonStr = `${getCurrentSeason()}/${String(getCurrentSeason() + 1).slice(2)}`;

  // Re-scrape TM if: (a) no cache at all, or (b) cache lacks current-season cup rows.
  // "Cup row" = a competition that doesn't normalise to a known league/UEFA code.
  // Also fires when the player has a current team but zero current-season rows in cache
  // (TM was blocked on the first load, leaving only historical wiki data — cups would
  // never be retried under the old `cachedCurrentSeasonRows.length > 0` guard).
  // Throttled via tmCupChecked: set for 24h when TM returns data, or when the player
  // has no active team (retired/injured) to avoid daily spam for inactive players.
  const canonicalValues = new Set(Object.values(COMP_CANONICAL));
  const cachedCurrentSeasonRows = (cachedStats ?? []).filter(r => r.season === currentSeasonStr);
  const cachedHasCupRows = cachedCurrentSeasonRows.some(
    r => !canonicalValues.has(normalizeComp(r.league ?? ""))
  );
  const hasCurrentTeam = !!personData.currentTeam?.id;
  // A cached row set can carry the old broken-parser signature (assists missing/near-zero
  // despite real goals) — e.g. a partial Wikipedia scrape that never picked up the Club
  // section. Treat that the same as a full cache miss so SofaScore gets a real chance to run.
  const cacheIsStale = cachedStats !== null && hasStaleAssistSignature(cachedStats);
  const needsCareer = cachedStats === null || cacheIsStale;
  if (cacheIsStale) {
    await Promise.all([
      clearPlayerCareer([id]),
      deleteCached(`/ss-career/${id}`),
    ]);
  }
  // Re-fetch career from SofaScore when cached data is missing the current season/year entirely.
  // This handles the case where a player's career was cached before a new season or tournament
  // (e.g. World Cup) started and Wikipedia/SofaScore now have new rows to add.
  const currentYear = new Date().getFullYear().toString();
  const cachedHasCurrentPeriod = (cachedStats ?? []).some(
    r => r.season === currentSeasonStr || r.season === currentYear
  );
  // Also re-run when the SofaScore cache has expired: partial results use a 1h TTL,
  // so this naturally retries players who had a rate-limited partial fetch last time.
  const needsSofaRefresh = !needsCareer && hasCurrentTeam && (!cachedHasCurrentPeriod || !ssCacheExists);
  const needsCurrentSeasonCups =
    !needsCareer &&
    hasCurrentTeam &&       // skip for retired/inactive players (no team)
    !cachedHasCupRows &&    // skip if cup rows are already cached
    !tmCupChecked;          // skip if TM was checked today
  const needsTrophies = cachedTrophies === null;

  // Identity layer Phase D: resolve internal_id only when a player_seasons write is actually
  // possible this call — needsCareer (full refetch), or needsCurrentSeasonCups/needsSofaRefresh
  // (mergedCareer can still be non-empty via the cachedStats-based wikiBase fallback below).
  // Zero added latency on the pure cache-hit path, where none of these are true and no write
  // happens at all. Reuses the same promise kicked off above for the anchor-ensure side
  // effect, so this is at most one round trip, not two.
  const internalId = (needsCareer || needsCurrentSeasonCups || needsSofaRefresh)
    ? await identityResolvePromise
    : null;

  // Phase 2: scorer API + wiki + Transfermarkt all run in parallel.
  // Wiki/TM are only invoked on a cache miss or when cups are missing from cache.
  // International tournaments (WC/EC) run in the calendar year of the tournament,
  // not the club-season year (e.g. WC 2026 uses season=2026, not getCurrentSeason()=2025).
  const INTL_SEASON = new Date().getFullYear();
  const [currentSeasonHits, freshWiki, tmCareer, tmHonours, wfCareer, sofaCareer] = await Promise.all([
    Promise.all(
      probeComps.map(async (code) => {
        const isIntl = INTERNATIONAL_COMP_CODES.has(code);
        // Club competitions: omit season and let fd.org resolve "current" itself, rather than
        // re-deriving it via getCurrentSeason()'s local-clock heuristic (see fetchScorerStats).
        const seasonYear = isIntl ? INTL_SEASON : undefined;
        const entry = await fetchScorerStats(id, code, seasonYear);
        // seasonYear is only used for labeling/grouping downstream, never to build a query —
        // getCurrentSeason() here is just a display fallback for the omitted-season case.
        return entry ? { code, entry, seasonYear: seasonYear ?? getCurrentSeason() } : null;
      })
    ).then((r) => r.filter(Boolean) as Array<{ code: string; entry: ScorerEntry; seasonYear: number }>),
    // Wikipedia is only used for trophies now — its club career tables have no Assists
    // column, so it must never be a career-stats source (primary or fallback).
    needsTrophies
      ? fetchPlayerWikiData(personData.name, false, needsTrophies)
      : Promise.resolve(null),
    needsCareer || needsCurrentSeasonCups
      ? scrapeTransfermarktPlayerStats(personData.name, reliableClubName, id, identityAnchor).catch(() => [] as TmCareerRow[])
      : Promise.resolve([] as TmCareerRow[]),
    // TM player honours run in parallel with career stats on a trophy cache miss
    needsTrophies
      ? scrapeTransfermarktPlayerHonours(personData.name, id).catch(() => [] as TmClubTrophy[])
      : Promise.resolve([] as TmClubTrophy[]),
    // WorldFootball.net: historical fallback for seasons TM + SofaScore both miss.
    // Only fetched on a full career cache miss to avoid adding latency on cache hits.
    needsCareer
      ? fetchWorldFootballCareer(personData.name, internalId).catch(() => [] as WfCareerRow[])
      : Promise.resolve([] as WfCareerRow[]),
    // SofaScore: primary career source — has assists per season/competition across full career.
    // Also runs when cached data is missing the current season (needsSofaRefresh) to pick up
    // new rows from ongoing tournaments (e.g. World Cup, current league season).
    needsCareer || needsSofaRefresh
      ? fetchSofaScoreCareer(personData.name, id, identityAnchor).catch(() => [] as WikiCareerRow[])
      : Promise.resolve([] as WikiCareerRow[]),
  ]);

  // Career base priority: SofaScore (primary — real assists, full history) → cached rows.
  // Wikipedia is deliberately excluded: its club career tables have no Assists column, so
  // using it as a fallback silently collapses assists to 0/near-0. Transfermarkt is the
  // backup instead — mergeCareerSources below already gives TM's own rows priority over
  // wikiBase for any (season, competition) it covers, so when SofaScore is empty, TM's
  // current-season data (its only available granularity — its full history is paywalled)
  // still comes through via tmCareer even though wikiBase itself is empty.
  // On cup re-scrape (needsCurrentSeasonCups) or needsSofaRefresh, use cachedStats as the
  // base so historical rows are preserved and only new rows are added/superseded.
  const wikiBase = sofaCareer.length > 0
    ? sofaCareer
    : ((needsCurrentSeasonCups || needsSofaRefresh) ? (cachedStats ?? []) : []);
  const mergedCareer = mergeCareerSources(wikiBase, tmCareer, wfCareer);
  if (mergedCareer.length) setWikiStats(id, personData.name, mergedCareer, internalId);
  // Mark TM cup check done for 24h when:
  //   (a) TM returned data (cups found or legitimately none), OR
  //   (b) TM returned nothing AND the player has no current-season rows in cache
  //       (they may be mid-season with no apps yet; daily retry is enough).
  // Do NOT mark when TM returned [] but the player has current-season league rows —
  // that means TM is bot-blocked and we want to retry every request until it works.
  const noCurrentSeasonCache = cachedCurrentSeasonRows.length === 0;
  if (needsCurrentSeasonCups && (tmCareer.length > 0 || noCurrentSeasonCache)) {
    setTmCupChecked(id);
  }

  // Merge TM player honours with Wikipedia trophies; TM fills entries wiki missed.
  const mergedTrophies = mergePlayerTrophies(freshWiki?.trophies ?? [], tmHonours);
  if (needsTrophies && mergedTrophies.length > 0) setWikiTrophies(id, personData.name, mergedTrophies);

  // Filter out junk: year-only names and "participant" entries (not real honours).
  const validtrophy = (t: Trophy) =>
    /[a-zA-Z]/.test(t.name) && !t.name.toLowerCase().includes("participant");
  // Prefer freshly merged data (has cups from TM); fall back to cache if no re-scrape ran.
  const wikiRows = mergedCareer.length > 0 ? mergedCareer : cachedStats;
  const trophies = (cachedTrophies ?? mergedTrophies).filter(validtrophy);

  // football-data.org's free-tier /scorers endpoint reports assists=0 for most historical
  // seasons even when goals are correct. When that happens, backfill from SofaScore/Wikipedia's
  // real assist count for the same (season, competition) rather than silently keeping the zero.
  const wikiAssistsByKey = new Map<string, number>();
  for (const r of wikiRows ?? []) {
    if (r.assists > 0) wikiAssistsByKey.set(`${r.season}|${normalizeComp(r.league || "")}`, r.assists);
  }
  const resolveAssists = (season: string, competition: string, apiAssists: number) =>
    apiAssists || wikiAssistsByKey.get(`${season}|${normalizeComp(competition)}`) || 0;

  // Past seasons: only probe competitions where the player actually appeared this season.
  // CL/EL are added only if the player had scorer entries there in the current season.
  // This cuts worst-case API calls from 30 to ~10 for a typical domestic-only player.
  const currentSeasonCodes = new Set(currentSeasonHits.map((r) => r.code));
  // Also probe past European seasons when wikiRows confirms the player appeared there.
  // Covers e.g. a Man United player in CL 2021/22 whose current club isn't in Europe.
  const wikiCompNorms = new Set((wikiRows ?? []).map(r => normalizeComp(r.league ?? "")));
  const activeComps = [...new Set([
    resolvedCompetitionCode,
    ...(currentSeasonCodes.has("CL") || wikiCompNorms.has("championsleague") ? ["CL"] : []),
    ...(currentSeasonCodes.has("EL") || wikiCompNorms.has("europaleague") ? ["EL"] : []),
    ...(currentSeasonCodes.has("ECL") ? ["ECL"] : []),
  ])];

  // Past-season scorer lookups: run all in parallel.
  // Past seasons use FOREVER_TTL so Supabase/memCache hits dominate — running all at once
  // reduces wait time from ceil(N/5)×50ms batches to a single ~50ms parallel read.
  // apiFetch deduplicates in-flight requests for the same path, so concurrent fd.org
  // misses on the same path share one HTTP call rather than stacking 429s.
  const pastSeasonTasks = getCareerSeasons().flatMap((season) =>
    activeComps.map((code) => ({ code, season }))
  );

  const pastSeasonResults = await Promise.all(
    pastSeasonTasks.map(async ({ code, season }) => {
      const entry = await fetchScorerStats(id, code, season);
      return entry ? { code, season, entry } : null;
    })
  );
  const pastSeasonHits = pastSeasonResults.filter(Boolean) as Array<{ code: string; season: number; entry: ScorerEntry }>;

  // Career rows: each (competition × season) pair is its own row
  interface CareerRow { season: string; team: string; competition: string; appearances: number; goals: number; assists: number; }

  const fallbackTeam = personData.currentTeam?.name ?? "";

  const apiCareer: CareerRow[] = [
    ...currentSeasonHits.map(({ code, entry, seasonYear }) => {
      const season = INTERNATIONAL_COMP_CODES.has(code)
        ? `${seasonYear}`
        : `${getCurrentSeason()}/${String(getCurrentSeason() + 1).slice(2)}`;
      const competition = COMP_DISPLAY[code] ?? code;
      return {
        season,
        team: entry.team ?? fallbackTeam,
        competition,
        appearances: entry.appearances,
        goals: entry.goals,
        assists: resolveAssists(season, competition, entry.assists),
      };
    }),
    ...pastSeasonHits.map(({ code, season: seasonYear, entry }) => {
      const season = `${seasonYear}/${String(seasonYear + 1).slice(2)}`;
      const competition = COMP_DISPLAY[code] ?? code;
      return {
        season,
        team: entry.team ?? fallbackTeam,
        competition,
        appearances: entry.appearances,
        goals: entry.goals,
        assists: resolveAssists(season, competition, entry.assists),
      };
    }),
  ];

  // Merge Wikipedia career rows for any (season, competition) not already covered by the API.
  // Handles: pre-2015 history, goalkeeper seasons (never in scorers endpoint),
  // and competitions the API didn't query (e.g. a player's former league).
  const apiCompKeys = new Set(
    apiCareer.map((r) => `${r.season}|${normalizeComp(r.competition)}`)
  );
  const wikiCareer: CareerRow[] = (wikiRows ?? [])
    .filter((r) => !apiCompKeys.has(`${r.season}|${normalizeComp(r.league || "")}`))
    .map((r) => ({
      season: r.season,
      team: r.team,
      competition: r.league || "League",
      appearances: r.appearances,
      goals: r.goals,
      assists: r.assists,
    }));

  // Deduplicate by (season, normalized-competition): keep first occurrence.
  // Guards against stale cache rows where "FIFA World Cup" and "World Cup" were
  // stored as separate entries before COMP_CANONICAL was expanded to unify them.
  const seenCareerKeys = new Set<string>();
  const career: CareerRow[] = [...apiCareer, ...wikiCareer]
    .sort((a, b) => b.season.localeCompare(a.season) || a.competition.localeCompare(b.competition))
    .filter((r) => {
      const key = `${r.season}|${normalizeComp(r.competition)}`;
      if (seenCareerKeys.has(key)) return false;
      seenCareerKeys.add(key);
      return true;
    });

  // "This Season" = scorers API (league + UEFA) + wiki/TM rows for cups not in scorers
  const scorerCompKeys = new Set(
    currentSeasonHits.map(({ code }) => normalizeComp(COMP_DISPLAY[code] ?? code))
  );
  const currentSeasonWikiRows = (wikiRows ?? []).filter(
    (r) => r.season === currentSeasonStr && !scorerCompKeys.has(normalizeComp(r.league || ""))
  );
  const currentSeason = {
    appearances:
      currentSeasonHits.reduce((a, { entry: e }) => a + e.appearances, 0) +
      currentSeasonWikiRows.reduce((a, r) => a + r.appearances, 0),
    goals:
      currentSeasonHits.reduce((a, { entry: e }) => a + e.goals, 0) +
      currentSeasonWikiRows.reduce((a, r) => a + r.goals, 0),
    assists:
      currentSeasonHits.reduce((a, { code, entry: e, seasonYear }) => {
        const season = INTERNATIONAL_COMP_CODES.has(code) ? `${seasonYear}` : currentSeasonStr;
        return a + resolveAssists(season, COMP_DISPLAY[code] ?? code, e.assists);
      }, 0) +
      currentSeasonWikiRows.reduce((a, r) => a + r.assists, 0),
    minutesPlayed: 0,
  };

  // Career totals = sum across all rows (API + wiki)
  const allRows = [...apiCareer, ...wikiCareer];
  const totals = allRows.reduce(
    (acc, e) => ({ appearances: acc.appearances + e.appearances, goals: acc.goals + e.goals, assists: acc.assists + e.assists }),
    { appearances: 0, goals: 0, assists: 0 }
  );

  // Fetch photo from TheSportsDB for direct-navigation rendering (no squad lineup available).
  const playerPhotos = await fetchPhotos([{ id, name: personData.name }], undefined, { [id]: identityAnchor }).catch(() => ({} as Record<number, string | null>));
  const photo = playerPhotos[id] ?? null;

  return {
    id: personData.id,
    name: personData.name,
    photo,
    nationality: personData.nationality,
    dateOfBirth: personData.dateOfBirth,
    position: personData.section ?? personData.position,
    // The competition actually used for probing (may differ from the caller-supplied
    // one — see resolvedCompetitionCode above). Callers that persist this profile
    // should store this value so a wrong tag self-corrects on the next refresh.
    competition: resolvedCompetitionCode,
    currentSeason,
    career,
    totals,
    trophies: trophies ?? [],
  };
}
