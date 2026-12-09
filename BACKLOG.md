# Backlog

Planned improvements that are not urgent now but should be addressed before/at scale. Ordered by priority.

---

## Bugs

### Player profile stats go stale for the current domestic league — FIXED (2026-12-09)

**Symptom:** a player's profile page "This Season" stats and the current-season row in the season-by-season table could show stale/wrong numbers for their domestic league, even though the squad card (a different, live code path) showed correct ones. Reported for Lamine Yamal — his profile showed a La Liga 2026/27 row of 5 apps/6G/0A when he'd actually played 15/12/11 — but confirmed to be a general bug, not specific to him.

**Root cause:** once a player's `player_profiles` row ever gets tagged with the wrong competition (e.g. a stray `"PL"` default from a navigation path with no real competition context), every future refresh re-uses that stored value (`routes/players.ts`'s `scheduleBgRefresh` prefers `stored.competition` over the current request's). `getPlayer()` already had a self-correction mechanism for exactly this case — cross-checking the player's `currentTeam.runningCompetitions` for a `LEAGUE` entry — but it's gated on `currentTeamIsReliable`, which is (correctly, by its own design) false whenever `currentTeam.name` equals the player's nationality. During an international window, fd.org's `/persons` endpoint reports exactly that: `currentTeam` becomes the national team, with an empty `runningCompetitions`. So the one correction mechanism that existed was fully disabled at precisely the moment a wrong stored tag most needed to recover, letting it re-entrench indefinitely. Confirmed live: fd.org reported Yamal's `currentTeam` as `"Spain"` at the time of investigation.

**Fix:** `inferDomesticCompFromCache()` (`footballApi.ts`) — a second fallback that infers the domestic league from the player's own cached career history (already-fetched `cachedStats`, no new network calls or schema changes) when the live signal is unavailable. A stale row's *stats* don't matter for this — its *competition name* still correctly identifies the league even when the numbers in it are outdated, which is exactly what breaks the self-perpetuation cycle. The live signal still wins whenever it's available; this only engages in cases that previously fell through to blindly trusting the caller-supplied value.

**Verified:** reproduced then resolved the exact bug directly (`getPlayer("202283","PL")`: competition `PL`→`PD`, La Liga row `5/6/0`→`15/12/11`, "This Season" `9/9/4`→`19/15/15`); confirmed again end-to-end through the real HTTP route after clearing every cache layer (`player_profiles`, the legacy `player_response:<id>` `api_cache` migration blob, and a server restart to clear in-memory state) and triggering a genuine first-visit background refresh — same correct result. **Self-heals every existing affected profile on its next normal refresh cycle — no backfill or migration needed.**

---

### CLI (Copa Libertadores) and EC (Euro) standings return HTTP 500 (found 2026-11-08, root cause still not fixed; CLI stopped reproducing 2026-11-29)

**Symptom:** the daily GitHub Actions smoke test failed daily from 2026-11-05 through 2026-11-28 on the same two checks — `GET /api/competitions/CLI/standings` and `GET /api/competitions/EC/standings` both returning HTTP 500. Confirmed directly against production: `apiFetch` gets a genuine `404 Not Found` from football-data.org itself for the "current season" query on both competitions (no active season pointer), and that upstream 404 propagates up as a 500 instead of being handled. **Pre-dates the Player Identity Layer Phase C cutover** (already failing on 2026-11-05, before that work started) — unrelated.

**Update 2026-11-29:** `CLI` stopped reproducing on its own — football-data.org is now serving a current-season pointer for Copa Libertadores again (confirmed directly: `GET /api/competitions/CLI/standings` returns `200 {"groups":[{"rows":[],...}]}`, an empty-but-valid table), so its new season must have started. **This is the upstream circumstance changing, not a fix** — the underlying bug described below (a 404 propagating as a 500 instead of showing the last completed season's table) is still unfixed, and `EC` continues to demonstrate it daily (Euro 2028 is still two years out). Whenever CLI's own season next ends, the exact same 500 will return until fd.org registers the one after it.

**Correct behavior, per the user:** this is not a "fix the error" ask — when a competition's season has ended and football-data.org has no current-season pointer yet, the app should keep showing that season's final standings table, not a 500 or an empty/reset state. The table should only update once football-data.org actually registers a new season with real data. `getStandings()` (`server/src/services/footballApi.ts:1827`) already has inter-season-drift handling for the case where fd.org returns stale/transitional data for a "current" query (the `caseA`/`caseB`/`caseC` checks around line 1866-1890, returning `seasonNotStarted: true`) — but that logic assumes the "current" query succeeds with *some* data; it doesn't yet handle the current query failing outright with a 404. The fix likely needs: on a 404 for the unseasoned query, fall back to fetching the most recent known season explicitly (cached long-TTL, same `FOREVER_TTL_MS` treatment past seasons already get) and serve that as the displayed table, while still periodically retrying the unseasoned "current" query so the table does update once a new season actually starts.

**When to pick up:** low urgency (doesn't affect any of the big-5 leagues or any in-season competition), but easy to verify once fixed via the existing smoke test.

---

### Nightly player-refresh cron silently never ran — FIXED (2026-10-31), plus a wider backoff audit

**Found while investigating why the cron was only touching 1-2 players/night:** `CRON_SECRET` in Vercel production was set to a literal empty string, not a real secret. `requireAdmin`'s auth check (`if (cronSecret && authHeader === ...)`) treats an empty string as falsy, so the Bearer-token path — the one Vercel's own cron invocation uses — always failed and the route 403'd unconditionally. Confirmed directly: manually sending the exact header Vercel's cron would send, with the real (empty) secret value, got `{"error":"Forbidden"}` back. The cron has likely never successfully run since this was set; the 1-2 refreshed_at timestamps seen nightly were organic site traffic hitting individual stale player pages, not the cron.

**Fix:** generated a real 64-char secret, set it in Vercel production (`vercel env`), redeployed. Verified by manually triggering the route with the new secret's exact Bearer header — `{"error":"Forbidden"}` is gone, the route now runs and returns a real result (`processed:1, refreshed:1, failed:0`). Note: per-run throughput will likely stay modest (1-2 players per 290s budget) even now — a single player's multi-source assembly (fd.org + TM + SofaScore + worldfootball, with fd.org rate-limit backoffs) regularly takes 90-150+ seconds, independent of this fix. The fix is that it now actually runs every night, not that it suddenly processes many more players per run.

**Prompted a full external-fetch backoff audit**, which found and fixed real gaps beyond the cron:
- **`sofaScorePhotos.ts` was still sending the exact spoofed Chrome User-Agent** proven weeks earlier (in `sofaScoreCareer.ts`) to trigger SofaScore's bot detection — that fix was never mirrored to this file. Since this one fires on every squad/team page view (far higher traffic than the per-player career fetch), it's the more likely actual reason SofaScore stayed continuously blocked even after the original fix. Removed the UA; added 403/429 detection and an hour-long skip-ahead once a block is seen.
- Extracted the SofaScore and Transfermarkt block-cooldown timestamps (previously private to one file each) into shared modules (`sofaScoreBlock.ts`, `transfermarktBlock.ts`) so every caller of a given source — including `cupSchedule.ts`'s own independent TM fetcher, which previously had no cooldown awareness at all — sees the same block state instead of each discovering it independently.
- `espnService.ts`'s cold-miss fetch path had no try/catch at all — an ESPN failure threw straight out to whatever called it. Now caught and returns `null`, consistent with the optional-chaining fallbacks every caller in that file already uses. Both ESPN fetchers (`espnService.ts`, `matchStatsScraper.ts`) used `curl -f`, which fails silently on any HTTP error with no way to tell a genuine 429 apart from a transient blip — switched to explicit status capture so a 429 is now logged distinctly.
- **Deliberately not changed**: Transfermarkt's own User-Agent (no evidence it's the trigger for TM's WAF the way SofaScore's was — removing it without that evidence could make things worse, since some WAFs specifically flag non-browser-looking requests) and the primary live-traffic retry behavior in `transfermarktScraper.ts`/`sofaScoreCareer.ts` (left as-is per the earlier explicit decision to only gate the bulk admin job, not live reads).

Verified: `tsc` clean, 17 unit tests pass, e2e `-m "squad or schedule or mobile"` 19 passed/0 failed.

---

### News feed stopped updating daily — FIXED (2026-09-13)

**Observed (2026-09-08):** Team news is stale — Barcelona's most recent article is ~a week old. The daily news digest / article fetch appears to have stopped running or is failing silently. Affects at least Barcelona; likely all teams.

**Root cause (verified against production):** the news pipeline itself was never broken. `api_cache` showed Barcelona's digest frozen at `date: 2026-09-08, ok: true` — a genuinely successful generation that then never ran again. A live production log tail (`vercel logs`) during a manually-triggered stale request showed zero backend activity — no RSS fetch, no Gemini call. Root cause: `serveWithSWR`'s (and the bracket route's own inline copy of the same pattern) background revalidation fires an un-awaited promise *after* `res.json()` has already been sent. On Vercel, the function's execution can be frozen the instant the response is flushed — there was no `waitUntil()` anywhere in the codebase telling the platform to keep the invocation alive for that background work. It likely completed only on the rare occasion an instance happened to stay warm by chance, which stopped happening around 2026-09-08.

**Fix:** added `@vercel/functions`, and wrapped both background-revalidation call sites (`serveWithSWR` in `teams.ts`, and the bracket route's inline SWR) in `waitUntil(...)`. This is a systemic fix — it protects every stale-while-revalidate endpoint in the app, not just news. Verified locally: cleared the stale Barcelona cache rows, hit `/api/teams/81/news`, got a freshly-generated digest referencing current news, and confirmed the Supabase row's `date` advanced to today. The Vercel-freeze behavior itself can only be fully confirmed after this deploys to production and a real stale cache entry gets revalidated in the background — worth spot-checking `team-news-digest:*` rows a day or two after deploy.

---

### Champions League page: wrong zone indicators + stale bracket — FIXED (2026-09-13)

**Observed (2026-09-09):** The Champions League page is misrepresenting the new league-phase format.

- **Standings zone indicators are hardcoded from another league.** Correct CL league-phase rules: top **8** automatically qualify for the Round of 16; teams **9–24** (the next 16) go to a knockout play-off round to qualify; teams **25th and below** are eliminated. No relegation.
- **The knockout bracket shown for the current season is actually last season's bracket.**
- It is still the league phase, so **no bracket should be shown at all** yet.

**Root cause (verified against live fd.org data):** `/api/competitions/CL/standings` returns no `description` field and no `zoneRanges` on any row for the 36-team league-phase table — confirmed by pulling the live response directly. `getZone()`/`getZoneRanges()` (`client/src/pages/CompetitionLanding.tsx`) had no `"CL"` entry in `ZONE_OVERRIDES`, so it fell through to `deriveZones()`, a generic domestic-league heuristic (top-4/relegation), producing nonsense zones for a 36-team single table. Separately, `getBracketMatches()` (`server/src/services/footballApi.ts`) had a fallback that silently recursed into `seasonYear - 1` whenever the current season had zero knockout matches yet — written for the old format's brief August inter-season gap, but the new 36-team league phase runs Sept–Jan, so that fallback now serves last season's finished bracket for months, and because it always returns non-empty data, the client never hit its "not available yet" empty state.

**Fix (round 1):**
- Added a `CL` entry to `ZONE_OVERRIDES`, plus new `r16`/`elim` zone types. Verified the boundaries against the live 36-team table.
- Removed the silent previous-season fallback in `getBracketMatches()` for the "no knockout matches yet" case — it now returns `null`.
- Fixed the bracket route's own inline SWR background-refresh to use `waitUntil()` too (same systemic issue as the news fix above — it has its own copy of the pattern, not the shared `serveWithSWR` helper).

**Deploy hiccup:** the first deploy of round 1 crashed every request in production (`Cannot find module '@vercel/functions'`, `FUNCTION_INVOCATION_FAILED`). Root cause: the serverless function bundle installs from a **separate root `package.json`** (kept manually in sync with `server/package.json`) — the fix only added the dependency to `server/package.json`. Fixed by adding it to the root one too and redeploying.

**Fix (round 2, user-verified against production):** two issues remained after round 1 deployed successfully —
- **Bracket was still last season's**, even with the "no knockout matches" fallback removed. Root cause was different than assumed: `getBracketMatches()` was still deriving "current season" via `getCurrentSeason()`'s local month-based clock heuristic when no season was given — and that heuristic had drifted a year behind fd.org's own actual current-season pointer (confirmed directly against the live fd.org API: `/competitions/CL/matches?season=2025` was cached with a forever-TTL as an "immutable past season" while fd.org's own `/competitions/CL/seasons` listed 2026 as already started with a live table). Fix: stop re-deriving current season via local clock math for the bracket at all — omit the `season` query param when none is given and let fd.org resolve "current" itself, the same reliable approach `getStandings()` already used. Verified directly against fd.org: omitting `season` correctly returns `filters.season: "2026"`.
- **Positions 25–36 showed a red "eliminated" dot that shouldn't exist** — only the top 24 (auto-qualify / playoff) should have any indicator; the rest should be unmarked, matching how unmapped mid-table positions already work for domestic leagues. Removed the `elim` zone entirely; `CL` in `ZONE_OVERRIDES` now only covers `[[1,8,"r16"], [9,24,"playoff"]]`.

Also fixed a related gap surfaced by this: the local smoke-test hook (`.claude/scripts/session-start.sh`, separate from `.github/workflows/smoke-test.yml`) didn't treat 404 as a valid "not yet available" outcome for bracket endpoints the way the GitHub Actions workflow already did — it flagged the correctly-fixed CL bracket 404 as a failure. Added the same 404-is-pass exception there.

---

### Team "Form" not updating for the current season

**Observed (2026-09-11):** The Form indicator shows correctly for past/previous seasons but is not updating for the current season. Expected: form should reflect at most the last 5 games played.

**Not yet investigated.**

---

## Deferred Features

### Per-team chatbot (deferred until data cleanup is done)

**Idea (2026-09-16):** an "Ask about <team>" chat on each team page that answers questions from the app's own data (squad, career stats, results/fixtures, standings, honours, news) as a first step toward a more analytical product. Analysed and planned; **feasible on the existing Gemini Flash free tier** using a single LLM call per question over a cached, compacted "team knowledge pack" (~7–9k tokens). Groq and OpenRouter free tiers were evaluated and rejected (TPM/RPD too low for that prompt size).

**Decisions made:** signed-in users only (reuse `requireAuth`) with per-user + global daily caps in the `rate_limits` table; right-side slide-in drawer, not a fifth tab; architecture unchanged (one new POST route `/api/teams/:id/chat`, one new component). No new dependencies.

**When to pick up:** after the player/career data is cleaned and validated — answer quality is bounded by that data. Start with phase 0 (server-only admin pack-preview endpoint `GET /api/admin/chat-pack/:id`) to see data gaps before building any UI. Full plan: `C:\Users\tjzha\.claude\plans\purring-sparking-teacup.md` (section "Appendix: Per-Team Chatbot Plan").

---

### Internal player-id layer with confidence-ranked source matching (Phase F Part A complete 2026-12-08)

**Current state (analysed 2026-09-18):** the fd.org person id is the anchor and PK everywhere; every other source (SofaScore, Transfermarkt, TheSportsDB, FPL, Wikipedia, worldfootball, ESPN) is resolved by name search plus a per-source heuristic ladder with no confidence score. Known consequences: SofaScore falls back to the first search result unconditionally and caches it 30 days; `players.tm_ref` is pinned forever without recording how it matched; photos are keyed by raw name and ESPN match stats by bare surname (namesakes collide); ESPN athlete ids leak into the fd.org id field; TM-only squad players (`id: 0`) can never acquire data; nine near-duplicate name normalisers exist and none handles Jr/II suffixes or non-Latin names.

**Decisions made:** new surrogate internal id (bigint starting at 10,000,000, chosen so it can never collide with fd.org's ~5-digit ids or ESPN's ~6-digit athlete ids) + `player_source_ref` crosswalk with confidence/status/evidence + `player_match_candidates` review queue; big-5 fd.org squads first; high-confidence refs pinned, low-confidence fall back to today's heuristics and are queued for manual promote/reject via admin endpoints; one shared normaliser + weighted evidence scorer (name similarity, DOB, club, nationality, position, shirt, TheSportsDB `idAPIfootball` cross-ref); shadow-mode rollout behind `IDENTITY_MODE=off|shadow|on`; client keeps `/player/{fdId}` in v1.

**Scope is v1 = big-5 only.** ESPN-sourced leagues (MLS, Liga MX, Scottish Premiership, Liga Argentina, J1 League, Süper Lig), UCL-only clubs, and today's TM-supplemented `id: 0` players are explicitly deferred to a later phase (Phase C "ESPN id guard" + Phase D re-key) — not a scope gap that needs rework later, since the schema (surrogate id range, `source` enum) already has room reserved for them. **Important to come back to:** until that later phase lands, ESPN-league players stay in their current stopgap state — non-clickable in the squad grid and stat leaders (fixed 2026-10-24 by zeroing their id client-side instead of letting it collide with an unrelated fd.org player — see "ESPN player-id collision" below) — so those leagues get no player pages at all in the meantime, not just unreliable ones.

**Separately, already fixed and live (not part of this project):** a related but distinct bug in `mergeEspnAssists`'s player-name matching (`routes/teams.ts`) — matched players across sources on any shared surname or 5+-char name fragment with no team-awareness, confirmed cross-matching real different players (e.g. "Unai López" vs "Fermín López" in LaLiga's assist leaderboard) across all five big-5 leagues. Fixed 2026-10-28 by splitting out a stricter team-gated `playerNamesMatch`; verified across all big-5 leagues with no remaining false positives.

**Phase A results (2026-10-29):** `identity-backfill.ts --apply` run against all big-5 leagues — 2,665 `player_identity` rows, 7,453 `player_source_ref` rows (every player's fd.org ref at 1.0, plus 2,344 Transfermarkt and 2,454 SofaScore legacy refs imported at 0.70/`auto_low`). **10 pre-existing data conflicts found and safely skipped** rather than silently imported — two different fd.org players had been matched to the same TM or SofaScore id by the old ad hoc heuristic, e.g. fd.org ids 99775 ("Jeremy Doku") and 215510 ("Jeremy") both carried `tm_ref.id = 486049`, and fd.org id 3313 ("John Stones") conflicted with another player on *both* TM and SofaScore. These are exactly the kind of cross-player mismatch this project exists to catch; worth a manual look via the (not yet built) review queue once Phase B's admin endpoints exist. Backfill script also needed two bug fixes mid-run: a lock file against overlapping runs, and per-ref try/catch on the (source, external_id) unique constraint instead of crashing the whole batch on the first conflict (both committed). Still fully inert — `IDENTITY_MODE=off`, nothing in the live app reads any of this yet.

**Phase B results (2026-10-29):** SofaScore, Transfermarkt and TheSportsDB all now consult the resolver alongside their existing heuristic whenever `IDENTITY_MODE` isn't `off` (default everywhere) — scored, logged (`[identity] source=... legacyPick=... resolverPick=... agree=... confidence=... verdict=...`), and stored, but still return their original legacy pick unchanged this phase. Verified locally: player-page response byte-identical on vs off; SofaScore's shadow score correctly left an existing good legacy ref alone rather than overwriting it with a low-confidence guess. Transfermarkt's candidates score on name only (no club field available from its search page without a second per-candidate fetch — deferred, flagged in the log as `evidenceFields=name`).

**Found along the way, unrelated to this project — FIXED 2026-11-16:** TheSportsDB's photo lookup (`theSportsDb.ts`) had been silently broken for an unknown period — its hardcoded API key (`/3/` in the URL) was permanently disabled by the provider at some point (confirmed via `git blame`: present since the file was first added, not something recent). Every call failed to parse the provider's plain-text error response as JSON and silently returned `null` without caching (by design, to allow retry), so TheSportsDB was a completely non-functional fallback for any player SofaScore doesn't cover. Surfaced via a user report of missing squad photos (e.g. Barcelona) during a Phase D daily check; a broad sweep across teams/leagues found real fd.org-id players missing photos especially in Bundesliga/Serie A/Ligue 1 (fringe/youth squad players SofaScore is less likely to cover), separate from the already-known `id: 0` TM-supplemented-player limitation present in the same squads. Fixed by switching to `/123/`, TheSportsDB's current documented free test key (30 req/min, consistent with this file's existing throttle) — verified directly against a real previously-missing player (Khéphren Thuram-Ulie, fd id 99251). It's a publicly shared key, so some requests may still fail from load outside this app's control; handled the same way any other transient failure already is.

**Phase C results (2026-11-06):** after a week of Phase B shadow-mode monitoring in production (zero crashes, zero unexpected writes, zero out-of-band `manual_confirmed` rows, one real gap found and folded in — see below), cut over to `IDENTITY_MODE=on`. SofaScore and Transfermarkt now skip their live search entirely when a confidently-pinned ref exists (writing it into the same legacy cache/`tm_ref` so the fast path is unaffected afterward); TheSportsDB still runs its live search (no id-only lookup exists there) but prefers whichever result matches a pinned ref over the heuristic chain. Fallback behavior when nothing is pinned is byte-identical to pre-cutover behavior (diffed directly). Also closed the "zero-candidate players get no identity at all" gap found during the shadow week (e.g. fd.org id 302801, a genuinely new player with zero matches from every source previously got no `player_identity` row whatsoever): `getPlayer()` now unconditionally ensures the fd.org anchor identity exists whenever `IDENTITY_MODE !== "off"`, independent of whether any scraper finds a candidate. Verified locally (`tsc`, unit tests, byte-identical-response diff, e2e `-m player/squad/career_multi` under both shadow and on) before deploying; the pass/skip count varied between e2e runs but traced to football-data.org rate-limit flakiness on a cold cache (confirmed by re-running the same mode twice and seeing it stabilize), not an identity-mode regression.

**Known gap, not fixed this phase:** `scrapeTransfermarktPlayerHonours` calls `resolvePlayerRef` without an anchor and runs concurrently with the anchored stats call via `Promise.all`, so it can race ahead and write `players.tm_ref` first, causing the anchored call's own cache-check to short-circuit before reaching the pinned-ref branch. Pre-existing concurrency characteristic, not introduced by this phase; a small follow-on to thread an anchor through that call site, not blocking.

**Phase D results (2026-11-15):** re-keyed `player_seasons` by `internal_id`, fixing a real bug — a genuine mid-season transfer (two different clubs, same season/competition) silently collapsed into one row. Needed two coordinated fixes: `mergeCareerSources`' in-memory merge key now includes team (reusing the existing `teamKeyword()` helper) so a transfer produces two entries instead of one source's row wrongly excluding the other's; the DB write (`setWikiStats`) now dedupes on `(internal_id, competition, season, team_name)` when available, falling back to the old `(player_id, competition, season)` key otherwise. Migration `005_player_seasons_rekey.sql` backfills `internal_id` via the existing `fdorg` ref (deterministic, no name-matching) then **drops the old 3-column primary key** — not optional, since Postgres enforces every PK/unique constraint on insert regardless of which one a later `ON CONFLICT` targets. Also re-keyed the worldfootball.net cache by `internal_id` when resolved, closing a namesake-collision risk there.

**`player_photos` scaled back mid-implementation** after a live check found `player_name` is this table's actual primary key (confirmed via a duplicate-insert test) — so two namesakes can never both have a row here, and `internal_id` can't be used as an alternate upsert-conflict target to change that without a bigger, riskier PK-replacing migration not done this pass. Landed a smaller, still-real fix instead: `internal_id` is now metadata on the one row each name gets, letting a lookup find a person's cached photo via `internal_id` even under a name variant that wouldn't match the stored `player_name` — forward-healing only (no fd.org id column exists on this table to backfill from).

**Deferred from Phase D, not done that phase:** `/api/players/:id` accepting both id spaces. The **ESPN id guard** mentioned in earlier notes as "Phase C" was never actually implemented in Phase C or D — it's unrelated to the data-store re-keys done there (it's about `getTeamLineup`'s ESPN-vs-fd.org id collision, already has a working stopgap from 2026-10-24) and should be tracked as its own follow-up, still outstanding.

**Phase E, Part 1 results (2026-11-27):** `GET /api/players/:id` now accepts a surrogate internal id (10,000,000+) as well as a legacy fd.org id — resolved via the existing `getActiveRef(id, "fdorg")` helper (`identityStore.ts`, no new code needed there) to the player's fd.org ref, then proceeds through the exact same `getStoredProfile`/`refreshPlayerProfile` path as today; a surrogate id with no active `fdorg` ref returns a clean 404. Verified byte-identical response between the fd-id and surrogate-id URLs for the same real player. Research this session found Phase E actually bundles two very differently-sized pieces — this dual-id-space resolution (small, clean, purely additive) versus making today's non-clickable `id: 0` Transfermarkt-supplemented players (e.g. injured/loaned-out, not in fd.org's current squad listing) actually clickable, which needs a brand-new "build a profile from Transfermarkt data alone" assembly pipeline since those players have no fd.org bio/career data to anchor on at all. **Scoped to Part 1 only, by explicit decision** — the `id: 0` clickability work (Part 2) is deferred to its own later phase if it turns out to be worth the cost; today's dimmed/non-clickable behavior for those players is unchanged. The client also doesn't construct `/player/{internalId}` URLs yet — this ships the server-side capability as forward-compatible groundwork, not a user-visible change.

**Phase E Part 2 results (2026-12-07):** Transfermarkt-supplemented squad players (fd.org's current squad listing doesn't include them, e.g. injured/loaned out) now resolve to a real surrogate identity instead of the sentinel `id: 0`, making them clickable to a profile assembled from TM data alone — name/position (stored on `player_identity` at resolve time) plus whatever current-season stats/honours the existing TM scrapers return. `parseTmSquadHtml` now captures the TM id/slug it was already matching (but discarding) from each squad-page row; `routes/players.ts`'s surrogate-id branch falls back to a `"transfermarkt"` ref when no `fdorg` ref exists instead of 404ing immediately.

**Real gap found mid-implementation, not anticipated by the plan:** `scrapeTransfermarktPlayerStats` requires a team name to fetch career stats, but a TM-only profile is assembled in a *separate* request from the one that first resolved the identity (during a squad view) — by profile-fetch time there's no team name in scope anywhere else. Added a nullable `club` column to `player_identity` (migration `007_player_identity_club.sql`, additive, NULL for all existing rows) and now persist the anchor's club at identity-creation time to close this. `resolver.ts`/`identityStore.ts` were supposed to need zero changes per the plan — this is the one real deviation, justified and necessary rather than cosmetic.

**Caught and fixed during this phase's own verification:** a test script accidentally resolved to Kylian Mbappé's real existing identity (a real TM id can already be linked to a real player from the Phase A backfill — a risk specific to testing against real external ids) instead of creating a new one, and its cleanup step deleted all three of his source refs (fdorg/transfermarkt/sofascore). Caught immediately; the `player_identity` row itself survived (FK-protected by `player_seasons`); reconstructed all three refs from a live fd.org lookup plus cached SofaScore/Transfermarkt data, verified fully restored via a byte-identical response check between his surrogate and legacy ids. No lasting impact, but a reminder that identity-layer testing must always use synthetic/out-of-range external ids, never a real player's.

Verified: `tsc`/unit tests clean, byte-identical response for an unaffected fd.org-backed player, the new route branch tested end-to-end with a synthetic TM-only identity (200 with correct shape; a surrogate id with no ref at all still 404s cleanly), idempotent cleanup confirmed, e2e `-m squad/player` (25 passed, 17 skipped, 0 failed).

**Phase F Part A results (2026-12-08):** ESPN-league (MLS, Liga MX, Scottish Premiership, Liga Argentina, J1 League, Süper Lig) squad/roster players now resolve to a real surrogate identity instead of the sentinel `id: 0`, making them clickable — same shape as Phase E Part 2 did for Transfermarkt-supplemented players, reusing the `espnAthleteId` crosswalk field that was already being passed through specifically "for a future identity-crosswalk to consume" (`footballApi.ts`'s own code comment, written before this phase). The roster endpoint is the only ESPN source with enough fields (name, DOB, nationality, position) to build a usable anchor, so the resulting profile is richer than Part 2's TM-only case (real bio fields, not just name/position). `routes/players.ts`'s surrogate-id branch gains a third fallback (after `fdorg`, after `transfermarkt`) for an `"espn"` ref.

**Deliberately scoped:** career/trophies are empty for this pass. Populating current-season stats needs `getTopScorers`'/`getEspnAssistLeaders`' id-stripping changed too — but those feed the separate stat-leaders sidebar, a wider-blast-radius change explicitly left as its own follow-on per the approved plan rather than bundled in here.

Verified: all 30 Atlanta United MLS roster players resolved to real surrogate ids (zero remaining at `id: 0`), `GET /api/players/:id` returns 200 with correct bio fields for a resolved player, idempotency confirmed (same id on a second squad fetch, no duplicate ref row), the existing fd.org-backed byte-identical path unaffected, e2e `-m squad/player` (33 passed, 9 skipped, 0 failed).

**When to pick up:** Phase F Part B (match-lineup/assist-merge id leakage — `espnPlayerToLineupPlayer`/`mergeEspnAssists` in `teams.ts`, a harder problem since that data path has no athlete id or bio fields to work with at all today) is the one remaining known piece of the identity layer project. Full plan: `C:\Users\tjzha\.claude\plans\purring-sparking-teacup.md` (top section).

---

### Slow first load after idle — MAIN ISSUE FIXED (2026-10-08), remaining phases deferred

**Symptom (2026-09-25):** when production visits are a couple of days apart, the first load of the fixture calendar, sidebar stat leaders and standings is slow. Warm visits are fast.

**Root causes found and fixed (Phase 1, merged #4):** cache writes on the cold path weren't awaited or wrapped in `waitUntil` (`serveWithSWR`, the team-index write, `doFetch`), so Vercel could drop them — the persisted team search index had 0 rows, forcing a ~13-call fd.org rebuild on every cold instance's first search. The cold-start warm-up loaded 14.5 MB of mostly irrelevant rows and missed every actual hot key (v13 standings, live-scorers, fixtures, live-matches). Both fixed; warm-up now reliably loads ~130-180 small rows and hydrates the index every time.

**Proactive warming added (Phase 2, merged #5):** `.github/workflows/warm-cache-{a,b,c}.yml` + `.github/scripts/warm-cache.sh` hit the app's own core endpoints on a schedule (light/all-competitions/daily tiers), so hot rows get refreshed even with zero real traffic.

**Verified against production after a real 5-day unattended gap (2026-10-08):** 100% workflow success rate since merge. Read-only Supabase check showed every tracked competition's standings/scorers/live-scorers within ~6 h of staleness (GitHub throttles the configured 20 min/4 h schedules down to an effective ~5-6 h / ~7-9 h — a platform limit, not a bug — but Tier C's daily cadence lands exactly on schedule). Live timing confirmed fast responses for in-scope endpoints. **The reported symptom is resolved.**

**Phase 3 (per-request/cold-start overhead) — deferred, not pursued:**
- Rate limiter overhead: measured negligible in Phase 0 (~100 ms or less) — ruled out per the plan's own threshold.
- Region pin: user has already confirmed the Supabase region separately — not needed.
- Lazy-loading the cheerio-backed scrapers (`wikiStats`, `transfermarktScraper`, `worldFootball`, `newsService`) off the cold-start path: measured locally at ~850-900 ms of module-load time (by far the largest chunk of the whole import graph), confirmed safe to defer (no top-level side effects, only `footballApi.ts` and `routes/teams.ts` import from them, only functions). **Real production savings are unknown** — the local number is inflated by `ts-node` transpilation and unbundled `node_modules` resolution, neither of which applies to Vercel's bundled deployment, and Vercel's own cold-start/Init Duration metrics weren't accessible to confirm the real figure. Left undone since Phase 1+2 already fixed the actual reported problem; this would be polish on top, not a fix for a known issue.

**Separate, unrelated fix found and applied while diagnosing a side issue:** the SofaScore career scraper (`server/src/services/sofaScoreCareer.ts`) was sending a spoofed `User-Agent` that SofaScore's bot detection flagged, blocking it on every network tested — this is why the personal local player-profile prefill (`server/PREFILL.txt`) stopped making progress. Fixed locally (header removed, verified end-to-end against production: incomplete-profile count actually dropped). **Not yet committed** — this is for personal prefill use, not urgent for the app itself.

**If resuming Phase 3 later:** the blocker is getting real Vercel cold-start/Init Duration numbers, which need either a Vercel Personal Access Token (vercel.com/account/tokens) for API-level log/observability access, or a plan tier that exposes Monitoring/Observability data — see conversation on 2026-10-08 for what was tried. Also revisit Phase 4 (bound goal-event fan-out, skip search prewarm) and Phase 5 (client early fetch, deferred priming, deep links), neither started.

**When to pick up:** whenever the user asks for it. Full analysis, blast-radius table and verification steps: `C:\Users\tjzha\.claude\plans\purring-sparking-teacup.md` (top section, "Slow First Load After Idle").

---

### Feature ideas vs. FotMob/competitors (researched 2026-10-15)

**Confirmed internal finding — some data is already fetched/cached but inconsistently surfaced** (cheaper than new scraping or new stats work): Champions League bracket matches show far less detail than regular schedule matches for the identical data shape (`MatchDetailModal.tsx` fetches only score+goals; `TeamSchedule.tsx`'s own match panel for the same match type also shows cards, subs, team stats, player stats, lineups, H2H — all already built). Position history chart and stat leaders only appear inside a team's own tabs, never on the competition landing page. The live ticker shows goals only, though the same response already carries cards/subs. A working SofaScore photo proxy (`GET /api/player-photo/:sofaId`) is wired up server-side but never called by the client — a latent reliability risk if SofaScore ever blocks direct browser image requests the way it already blocked the scraper.

**Near-term candidates (not stats-gated):**
1. Bracket match-detail parity with the schedule's match panel — reuse existing endpoints/components, low effort.
2. Wire the client to the existing SofaScore photo proxy instead of raw image URLs.
3. Player favouriting (favourites currently team-only) + a "my teams" home dashboard.
4. PWA basics (manifest + service worker) as a prerequisite for push notifications (goal/kickoff alerts for favourite teams) — the one item with real new infrastructure, scope separately when picked up.

**Hold until chatbot work begins (stats/analytical content):**
1. Reuse position chart + stat leaders on the competition landing page, not just inside a team's own tabs.
2. Per-match player ratings, heatmaps/shot maps, live xG, momentum graph — all need new data sourcing beyond anything currently scraped; the biggest lift here by far.
3. Player-vs-player comparison view; predicted lineups ahead of the official one.
4. Chatbot-adjacent, not separate work: an ML/LLM-personalized news feed and AI match previews/predictions are natural extensions of the chatbot's own Gemini infra — raise again once that exists.
5. Not recommended: odds/betting integration (needs a paid provider, real-money adjacency disproportionate to this app's scope).

**When to pick up:** feature work resumes after the chatbot (for the held items) or anytime for the near-term ones. Full detail, sourcing and file:line evidence: `C:\Users\tjzha\.claude\plans\purring-sparking-teacup.md` ("Feature & Structural Backlog Research" section).

---

### Structural gaps for future scaling (researched 2026-10-15)

Ten findings, none yet tracked elsewhere in this file:
1. Four tables (`api_cache`, `players`, `player_seasons`, `player_photos`) plus the `rate_limit_increment` RPC exist in production with no migration file — a fresh environment or disaster recovery can't rebuild the schema from the repo alone. (The RPC being silently missing in production for an unknown period is exactly this risk having already materialized — see the rate-limiter fix earlier this session.)
2. Adding one new competition touches 5-6 independent hand-maintained lists across the codebase (`TEAM_IDS`, `ESPN_LEAGUES`, `COMP_CANONICAL`/`COMP_DISPLAY_NAMES`, `TM_CLUB_NAME_ALIASES`, `DOMESTIC_CUP_MAP`/`TM_CUP_LEAGUES`, the smoke-test workflow's hardcoded checks) with no single registry.
3. Every non-fd.org source (Transfermarkt, Wikipedia, worldfootball.net, SofaScore, Google News) is an unversioned scrape with no breakage alerting — a scraper silently returning empty data looks identical to genuine absence. The SofaScore User-Agent block (broken for weeks, unnoticed) is the real-world proof.
4. The entire backend is one Vercel function sharing one memory/time budget — user traffic and both long-running admin jobs share the same 300s ceiling; the admin route's own time-slicing logic is a workaround, not a structural fix.
5. No CI test gate on pull requests — e2e requires a live server+client and runs manually or on the next scheduled smoke test only.
6. No error-tracking/APM — ~126 `console.log`/`error` call sites are the entire error-visibility mechanism.
7. Rate limiting is IP-only, never per-user; the authenticated favourites/account mutation routes have no rate limiting at all.
8. No admin dashboard — every admin operation is a raw curl call gated by a shared secret.
9. Every environment (local, PR previews, production) shares one Supabase database with no isolation.
10. Root/server `package.json` dependency duplication is still manual, not structurally resolved — already caused one production deploy crash and remains a live risk for every future dependency.

**When to pick up:** whenever scaling pressure (more users, more contributors, more leagues) makes one of these bite — not urgent today. Full detail: `C:\Users\tjzha\.claude\plans\purring-sparking-teacup.md` ("Feature & Structural Backlog Research" section).

---

## When Real Users Arrive

### 1. Tighten Supabase Auth refresh token lifetime

**Context:** Accounts are implemented (`feature/accounts` branch). Supabase Auth is used with magic-link sign-in.

**Problem:** Supabase refresh tokens default to a rolling unlimited lifetime. A stolen refresh token is valid indefinitely — it can be used to re-authenticate forever without the user knowing.

**Fix:** In the Supabase dashboard → Auth → Settings, set the refresh token lifetime to **7 days** (or whatever matches expected session length). Users who haven't opened the app in 7 days will be asked to sign in again — a small UX cost that closes an otherwise open-ended auth window.

**When:** Do this before accounts go live with real users. Low-effort: one dropdown change in the dashboard, no code change required.

---

### 2. Token storage: localStorage → httpOnly cookies

**Problem:** Supabase stores JWTs in `localStorage` by default. Any XSS vulnerability on the page can read these tokens. `httpOnly` cookies are inaccessible to JavaScript entirely.

**Fix:** Initialise the Supabase client with `auth: { storage: cookieStorage }` and configure the server to handle the `set-cookie` flow. Requires the client and server to share the same domain (already true on Vercel with a custom domain).

**When:** Meaningful only once there is user data worth protecting at scale. Low urgency for a small user base; higher urgency if the app ever handles anything beyond favourites.

---

### 3. Audit log alerts for suspicious auth events

**Problem:** Supabase Auth logs sign-in/sign-out events in `auth.audit_log_entries`, but nothing watches them. Mass magic-link attempts from one IP (email harvesting probe) or a sudden spike in account deletions would go unnoticed.

**Fix:** Set up a Supabase database webhook or a pg_cron job that periodically checks for anomalies (e.g. >10 magic-link requests from one IP in an hour) and sends an alert (email or Slack).

**When:** Only worth doing once there are enough users that abuse is plausible.

---

## Known Ceiling (No Fix Needed Now)

### Cross-instance `inflight` deduplication

The `inflight` Map in `footballApi.ts` deduplicates concurrent fd.org calls within a single Vercel instance. At scale, multiple instances handling simultaneous cold misses on the same path can each call fd.org independently, potentially triggering 429s. The fix (a shared Supabase "claim" row or upstream caching proxy) adds real complexity for a problem not yet hit. A comment in the code flags it (`footballApi.ts:61`). Revisit when fd.org 429s appear in logs under real concurrent load.
