-- Run this in the Supabase SQL Editor.
--
-- Player identity layer, Phase E Part 2: persist the anchor's club on player_identity.
-- Needed because a TM-only (or ESPN-only) player's profile is assembled in a later,
-- separate request from the one that first resolved their identity (during a squad/
-- lineup view) — by the time GET /api/players/:id serves them, there's no team name in
-- scope anywhere else to label their career rows with (scrapeTransfermarktPlayerStats
-- requires a non-empty team name and returns nothing without one). fd.org-anchored
-- identities don't need this (getPlayer() always has fresh club context from fd.org
-- itself on every call), so this column is additive and NULL for all existing rows.

ALTER TABLE player_identity ADD COLUMN IF NOT EXISTS club text;
