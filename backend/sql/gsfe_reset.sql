-- ============================================================================
--  GSFE: CLEAN SLATE
--  Wipes every GSFE contract, order, fill (time & sales), position, realized
--  and delivery PnL, so the exchange looks like nothing was ever listed.
--
--  Does NOT touch public.bets. Any 'Futures' rows already posted by earlier
--  settlements stay exactly where they are, so overall app accounting and
--  leaderboards are unaffected.
--
--  Safe to run any time; schema, functions, permissions and realtime are kept.
--  After running: everyone should refresh the GSFE page.
-- ============================================================================

BEGIN;

-- Children first, then contracts. TRUNCATE is instant and leaves no dead rows.
TRUNCATE TABLE
    public.gsfe_fills,
    public.gsfe_positions,
    public.gsfe_orders,
    public.gsfe_contracts;

-- NOTE: id counters are deliberately NOT reset. bets.game_id stores the
-- contract_id of settled Futures rows; restarting ids at 1 could let a new
-- contract reuse an old id + symbol, and deleting that new contract later
-- would also delete the OLD Futures bets rows. Continuing ids avoids that.
-- If you truly want ids from 1 AND have no Futures rows in bets, use:
--   TRUNCATE TABLE public.gsfe_fills, public.gsfe_positions,
--                  public.gsfe_orders, public.gsfe_contracts RESTART IDENTITY;

COMMIT;

-- Verify: every count should be 0 (bets_futures_rows is just informational).
SELECT
    (SELECT count(*) FROM public.gsfe_contracts) AS contracts,
    (SELECT count(*) FROM public.gsfe_orders)    AS orders,
    (SELECT count(*) FROM public.gsfe_fills)     AS fills,
    (SELECT count(*) FROM public.gsfe_positions) AS positions,
    (SELECT count(*) FROM public.bets WHERE market = 'Futures') AS bets_futures_rows_kept;
