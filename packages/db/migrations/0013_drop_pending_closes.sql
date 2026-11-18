-- The owners' signed closes no longer wait anywhere (docs/creator-withdrawal-model.md, Launch
-- reliability, item 1; decided 2026-11-15). A close runs on a recent blockhash, so one that hasn't
-- landed can't land later, and nothing is kept or sent again. Migration 0008 made this table for
-- the closes on Bench's durable nonce accounts; dropping it takes bench_app's grant with it.
-- A row left would be a signed close that can still land until its nonce account is closed: the
-- migration refuses to drop one. Close Bench's nonce accounts first, then delete the rows.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "pending_closes") THEN
    RAISE EXCEPTION 'pending_closes still holds a signed close: close Bench''s durable nonce accounts first, then delete its rows';
  END IF;
END $$;
--> statement-breakpoint
DROP TABLE "pending_closes";
