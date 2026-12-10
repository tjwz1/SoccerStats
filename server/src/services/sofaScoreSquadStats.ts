import { safeFetch as fetch } from "../utils/httpClient";
import { getCached, setCached } from "../db/apiCache";
import { recordSsBlocked, isSsRecentlyBlocked } from "./sofaScoreBlock";
import { resolveSsTeamId } from "./sofaScorePhotos";
import { COMP_DISPLAY } from "./footballApi";

const SS_SEARCH = "https://api.sofascore.com/api/v1/search/all?q=";
const SS_UT = "https://api.sofascore.com/api/v1/unique-tournament/";
const SS_TEAM = "https://api.sofascore.com/api/v1/team/";

const BLOCK_SKIP_WINDOW_MS = 60 * 60 * 1000;

// No spoofed User-Agent — same reasoning as sofaScorePhotos.ts.
const HEADERS = {
  "Accept": "application/json, text/plain, */*",
  "Referer": "https://www.sofascore.com/",
  "Origin": "https://www.sofascore.com",
};

function norm(s: string): string {
  return s
    .toLowerCase()
    .replace(/ø/g, "o").replace(/ð/g, "d").replace(/þ/g, "th").replace(/ł/g, "l")
    .replace(/ß/g, "ss").replace(/æ/g, "ae").replace(/œ/g, "oe")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9 ]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export interface SquadStatLine {
  appearances: number;
  goals: number;
  assists: number;
}

// A competition's SofaScore uniqueTournament id is effectively permanent — 30 days.
const TOURNAMENT_ID_TTL_MS = 30 * 24 * 60 * 60 * 1000;
// Current-season id for a tournament — refreshed daily so a season rollover is caught quickly.
const SEASON_ID_TTL_MS = 24 * 60 * 60 * 1000;
// Full squad stats — short enough to reflect a just-finished match reasonably promptly.
const SQUAD_STATS_TTL_MS = 15 * 60 * 1000;

async function resolveSsTournamentId(competitionCode: string): Promise<number | null> {
  const displayName = COMP_DISPLAY[competitionCode];
  if (!displayName) return null;

  const cacheKey = `/ss-tournament-id/${competitionCode}`;
  const cached = await getCached(cacheKey);
  if (cached !== null) return (cached as { id: number | null }).id;

  if (isSsRecentlyBlocked(BLOCK_SKIP_WINDOW_MS)) return null;

  let id: number | null = null;
  try {
    const res = await fetch(`${SS_SEARCH}${encodeURIComponent(displayName)}&page=0`, {
      headers: HEADERS,
      signal: AbortSignal.timeout(5000),
    });
    if (res.status === 403 || res.status === 429) {
      recordSsBlocked();
      return null;
    }
    if (res.ok) {
      const data = (await res.json()) as any;
      const hit = (data.results ?? []).find((r: any) => r.type === "uniqueTournament");
      id = hit ? (hit.entity.id as number) : null;
    }
  } catch {
    return null;
  }

  setCached(cacheKey, { id }, TOURNAMENT_ID_TTL_MS);
  return id;
}

async function resolveSsCurrentSeasonId(utId: number): Promise<number | null> {
  const cacheKey = `/ss-season-id/${utId}`;
  const cached = await getCached(cacheKey);
  if (cached !== null) return (cached as { id: number | null }).id;

  if (isSsRecentlyBlocked(BLOCK_SKIP_WINDOW_MS)) return null;

  let id: number | null = null;
  try {
    const res = await fetch(`${SS_UT}${utId}/seasons`, {
      headers: HEADERS,
      signal: AbortSignal.timeout(5000),
    });
    if (res.status === 403 || res.status === 429) {
      recordSsBlocked();
      return null;
    }
    if (res.ok) {
      const data = (await res.json()) as any;
      id = data.seasons?.[0]?.id ?? null;
    }
  } catch {
    return null;
  }

  setCached(cacheKey, { id }, SEASON_ID_TTL_MS);
  return id;
}

// Returns a name-normalized map of this-season appearances/goals/assists for (close to)
// every squad player in the given competition — not just goal-scorers, unlike fd.org's
// /competitions/{code}/scorers. Fails open to an empty map on any error/block.
export async function fetchSofaScoreSquadStats(
  teamName: string,
  fdoTeamId: string,
  competitionCode: string
): Promise<Map<string, SquadStatLine>> {
  const result = new Map<string, SquadStatLine>();
  const cacheKey = `/ss-squad-stats/${fdoTeamId}/${competitionCode}`;

  const cached = await getCached(cacheKey);
  if (cached) {
    for (const [name, line] of Object.entries(cached as Record<string, SquadStatLine>)) {
      result.set(name, line);
    }
    return result;
  }

  if (isSsRecentlyBlocked(BLOCK_SKIP_WINDOW_MS)) return result;

  try {
    const [ssTeamId, utId] = await Promise.all([
      resolveSsTeamId(teamName),
      resolveSsTournamentId(competitionCode),
    ]);
    if (!ssTeamId || !utId) {
      setCached(cacheKey, {}, 60 * 60 * 1000);
      return result;
    }

    const seasonId = await resolveSsCurrentSeasonId(utId);
    if (!seasonId) {
      setCached(cacheKey, {}, 60 * 60 * 1000);
      return result;
    }

    const res = await fetch(
      `${SS_TEAM}${ssTeamId}/unique-tournament/${utId}/season/${seasonId}/top-players/overall`,
      { headers: HEADERS, signal: AbortSignal.timeout(6000) }
    );
    if (res.status === 403 || res.status === 429) {
      recordSsBlocked();
      setCached(cacheKey, {}, 60 * 60 * 1000);
      return result;
    }
    if (!res.ok) {
      setCached(cacheKey, {}, 60 * 60 * 1000);
      return result;
    }

    const data = (await res.json()) as any;
    const topPlayers = data.topPlayers ?? {};

    // "rating" carries the fullest roster coverage (anyone who's played real minutes),
    // each entry with a real `appearances` count — this is the actual fix for the bug.
    for (const entry of topPlayers.rating ?? []) {
      const name = entry.player?.name;
      const appearances = entry.statistics?.appearances;
      if (!name || typeof appearances !== "number") continue;
      const line: SquadStatLine = { appearances, goals: 0, assists: 0 };
      result.set(norm(name), line);
      const sn = norm(entry.player?.shortName ?? "");
      if (sn && sn !== norm(name)) result.set(sn, line);
    }

    // "goals"/"assists" are correctly sparse (only non-zero scorers) — fill in real
    // values for names already present from the rating pass above.
    for (const entry of topPlayers.goals ?? []) {
      const line = result.get(norm(entry.player?.name ?? ""));
      if (line && typeof entry.statistics?.goals === "number") line.goals = entry.statistics.goals;
    }
    for (const entry of topPlayers.assists ?? []) {
      const line = result.get(norm(entry.player?.name ?? ""));
      if (line && typeof entry.statistics?.assists === "number") line.assists = entry.statistics.assists;
    }
  } catch {
    // fall through — cache and return whatever was collected (likely empty)
  }

  const plain: Record<string, SquadStatLine> = {};
  for (const [k, v] of result.entries()) plain[k] = v;
  setCached(cacheKey, plain, SQUAD_STATS_TTL_MS);
  return result;
}

export { norm as normSquadStatsName };
