import { Router } from "express";
import { waitUntil } from "@vercel/functions";
import { getLiveMatches } from "../services/footballApi";
import {
  getStoredProfile,
  refreshPlayerProfile,
  refreshTmOnlyProfile,
  refreshEspnOnlyProfile,
  buildPendingPayload,
  type PlayerPayload,
} from "../services/playerStore";
import { getActiveRef } from "../services/identity/identityStore";

// The internal surrogate id range starts here (migration 004_player_identity.sql) and was
// deliberately chosen above fd.org's (~5-6 digit) and ESPN's (~6 digit) id spaces, so this
// threshold cleanly distinguishes "legacy fd.org id" from "internal identity id" with no
// ambiguity — see the plan's own design note for this exact rule.
const SURROGATE_ID_THRESHOLD = 10_000_000;

const router = Router();

// A stored profile older than this gets a background refresh on read (stale-while-revalidate).
const SWR_STALE_MS = 12 * 60 * 60 * 1000;
// During a live match, a participating player's profile is refreshed inline if older than this
// so an in-game goal/assist shows up quickly.
const LIVE_STALE_MS = 60 * 1000;
// First-ever visit: how long we wait for the assembly pipeline before returning a placeholder.
const FIRST_VISIT_TIMEOUT_MS = 9000;

// Guards so a given player is only refreshed once at a time from the background paths here
// (refreshPlayerProfile also dedupes internally; this just avoids scheduling churn).
const bgRefreshing = new Set<number>();
function scheduleBgRefresh(id: number, competition: string, teamId?: number | null) {
  if (bgRefreshing.has(id)) return;
  bgRefreshing.add(id);
  // On Vercel the function's execution can be frozen/terminated the instant the stored
  // (stale) response above is flushed — a bare un-awaited promise here is not guaranteed
  // to ever run to completion. waitUntil() keeps the invocation alive until this settles,
  // same pattern as serveWithSWR in routes/teams.ts. Safe no-op outside a Vercel request
  // context (e.g. local dev), so local behavior is unchanged.
  waitUntil(
    refreshPlayerProfile(id, competition, teamId)
      .catch(() => {})
      .finally(() => bgRefreshing.delete(id))
  );
}

const timeout = <T>(ms: number, value: T) =>
  new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));

// How long to wait for the live-matches check before assuming "not live" and falling back
// to the normal stale-while-revalidate path. getLiveMatches() calls fd.org, whose own
// apiFetch has a 429 backoff that can sleep 30s per retry — unlike every other await in this
// file, this one previously had no bound at all, so a rate-limited fd.org request here could
// stall the whole response well past any reasonable client timeout even though the rest of
// this route is careful to race everything against FIRST_VISIT_TIMEOUT_MS.
const LIVE_CHECK_TIMEOUT_MS = 5000;

async function teamIsLive(teamId: number | null | undefined): Promise<boolean> {
  if (!teamId) return false;
  try {
    const live = await Promise.race([getLiveMatches(), timeout(LIVE_CHECK_TIMEOUT_MS, null)]);
    if (!live) return false;
    return live.some((m) => m.homeTeamId === teamId || m.awayTeamId === teamId);
  } catch {
    return false;
  }
}

router.get("/:id", async (req, res) => {
  try {
    let id = parseInt(req.params.id, 10);
    if (!id || isNaN(id)) return res.status(400).json({ error: "Invalid player id" });

    // Phase E, Part 1: a surrogate internal id resolves to its fd.org ref, then proceeds
    // through the exact same path below as an ordinary fd.org id.
    // Phase E, Part 2 / Phase F, Part A: no fd.org ref falls back to a Transfermarkt-only or
    // ESPN-only profile (each served and cached separately from the fd-id-based path below).
    // No ref of any kind means there's nothing this route can serve for it yet.
    if (id >= SURROGATE_ID_THRESHOLD) {
      const fdRef = await getActiveRef(id, "fdorg");
      const resolvedId = fdRef?.external_id ? parseInt(fdRef.external_id, 10) : NaN;
      if (fdRef && !isNaN(resolvedId)) {
        id = resolvedId;
      } else {
        const tmRef = await getActiveRef(id, "transfermarkt");
        if (tmRef) {
          const data = await refreshTmOnlyProfile(id, tmRef);
          return res.json(data ?? buildPendingPayload(id));
        }
        const espnRef = await getActiveRef(id, "espn");
        if (espnRef) {
          const data = await refreshEspnOnlyProfile(id, espnRef);
          return res.json(data ?? buildPendingPayload(id));
        }
        return res.status(404).json({ error: "Player not found" });
      }
    }
    const competition = (req.query.competition as string) || "PL";

    // Career data is stable within a session — let the Vercel CDN hold it briefly.
    res.set("Cache-Control", "public, s-maxage=300, stale-while-revalidate=60");

    const stored = await getStoredProfile(id);

    if (stored) {
      const ageMs = Date.now() - new Date(stored.refreshed_at).getTime();

      // Live match in progress for this player's team → refresh inline (bounded) so the
      // response reflects the current game. Cheap: the current-season scorers list is
      // per-competition and shared/cached across every player.
      if (ageMs > LIVE_STALE_MS && (await teamIsLive(stored.team_id))) {
        const fresh = (await Promise.race([
          refreshPlayerProfile(id, stored.competition || competition, stored.team_id),
          timeout(FIRST_VISIT_TIMEOUT_MS, null),
        ])) as PlayerPayload | null;
        return res.json(fresh ?? stored.data);
      }

      // Otherwise serve immediately; refresh in the background if the row is old.
      if (ageMs > SWR_STALE_MS || !stored.complete) {
        scheduleBgRefresh(id, stored.competition || competition, stored.team_id);
      }
      return res.json(stored.data);
    }

    // First-ever visit: short wait for the full assembly, then fall back to a placeholder.
    // The refresh keeps running after the timeout and populates player_profiles, so the
    // client's auto-retry returns the real data shortly after.
    const data = (await Promise.race([
      refreshPlayerProfile(id, competition),
      timeout(FIRST_VISIT_TIMEOUT_MS, null),
    ])) as PlayerPayload | null;

    if (data) return res.json(data);

    res.set("Cache-Control", "no-store");
    return res.json(buildPendingPayload(id));
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

export default router;
