-- ============================================================================
--  GSFE — Good Shepherd Futures Exchange
--  Central limit order book, price-time FIFO, financially settled futures.
--
--  Run this whole file once in the Supabase SQL editor. It is idempotent
--  (safe to re-run): tables use IF NOT EXISTS, functions use CREATE OR REPLACE.
--
--  Architecture
--  ------------
--  * The browser calls the gsfe_* RPC functions DIRECTLY through supabase-js
--    (one network hop, no Flask in the path). Identity = auth.uid() from the
--    user's JWT; bookie rights = public.users.role = 'BOOKIE'.
--  * Every function that touches a book first takes `SELECT ... FOR UPDATE`
--    on that contract's row. That serialises all matching per contract, so two
--    people can never fill against the same resting lot, while different
--    contracts still trade in parallel.
--  * Every mutation bumps gsfe_contracts.seq. Clients subscribe to Realtime
--    UPDATEs on gsfe_contracts (one tiny row per book) and re-pull the book
--    snapshot (gsfe_book) when seq moves.
--  * All tables are readable by any signed-in user (no anonymity on GSFE),
--    and NOT writable from the client: the only write path is the
--    SECURITY DEFINER functions below.
--
--  Money maths (zero fees)
--  -----------------------
--    PnL $ = (exit_price - entry_price) / tick_size * tick_value * qty * dir
--  Realized PnL uses the average-cost method: adding to a position re-averages
--  the entry; reducing it realizes against the average; a flip realizes the
--  closed part and opens the remainder at the fill price. At settlement the
--  remaining net position is delivered against the settlement price. The
--  total over every account is exactly zero.
-- ============================================================================


-- ─── 1. CONTRACTS ────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.gsfe_contracts (
    contract_id       SERIAL PRIMARY KEY,
    symbol            TEXT NOT NULL UNIQUE
                        CHECK (symbol ~ '^[A-Za-z0-9_.\-]{1,24}$'),
    name              TEXT NOT NULL,
    description       TEXT NOT NULL DEFAULT '',
    min_price         NUMERIC NOT NULL,
    max_price         NUMERIC NOT NULL,
    tick_size         NUMERIC NOT NULL CHECK (tick_size > 0),
    tick_value        NUMERIC NOT NULL CHECK (tick_value > 0),
    status            TEXT NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending', 'open', 'halted', 'expired', 'settled')),
    settlement_price  NUMERIC,
    volume            BIGINT  NOT NULL DEFAULT 0,      -- total lots traded since inception
    last_price        NUMERIC,
    last_qty          INTEGER,
    seq               BIGINT  NOT NULL DEFAULT 0,      -- bumped on every book change (realtime trigger)
    created_by        UUID NOT NULL REFERENCES auth.users(id),
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    opened_at         TIMESTAMPTZ,
    expired_at        TIMESTAMPTZ,
    settled_at        TIMESTAMPTZ,
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (max_price > min_price),
    CHECK (mod(max_price - min_price, tick_size) = 0)
);

-- ─── 2. ORDERS (the book lives here: status = 'working') ────────────────────
-- Synced trading clock. clock_ends_at is an absolute instant in DATABASE time:
-- every client counts down to it, and the engine refuses orders after it.
ALTER TABLE public.gsfe_contracts ADD COLUMN IF NOT EXISTS clock_started_at TIMESTAMPTZ;
ALTER TABLE public.gsfe_contracts ADD COLUMN IF NOT EXISTS clock_ends_at    TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS public.gsfe_orders (
    order_id        BIGSERIAL PRIMARY KEY,               -- monotonic => time priority
    contract_id     INTEGER NOT NULL REFERENCES public.gsfe_contracts(contract_id) ON DELETE CASCADE,
    user_id         UUID    NOT NULL REFERENCES auth.users(id),
    side            CHAR(1) NOT NULL CHECK (side IN ('B', 'S')),
    order_type      TEXT    NOT NULL CHECK (order_type IN ('LMT', 'MKT')),
    price           NUMERIC,                             -- NULL for MKT
    qty             INTEGER NOT NULL CHECK (qty > 0),
    filled_qty      INTEGER NOT NULL DEFAULT 0,
    remaining       INTEGER NOT NULL,                    -- working qty (0 once filled/cancelled)
    status          TEXT    NOT NULL DEFAULT 'working'
                      CHECK (status IN ('working', 'filled', 'cancelled', 'frozen')),
    cancel_reason   TEXT CHECK (cancel_reason IN ('user', 'self_match', 'no_liquidity')),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    CHECK (order_type = 'MKT' OR price IS NOT NULL)
);

-- Best-price-then-FIFO lookups only ever scan live orders.
CREATE INDEX IF NOT EXISTS gsfe_orders_book_idx
    ON public.gsfe_orders (contract_id, side, price, order_id)
    WHERE status = 'working';
CREATE INDEX IF NOT EXISTS gsfe_orders_live_idx
    ON public.gsfe_orders (contract_id, order_id)
    WHERE status IN ('working', 'frozen');
CREATE INDEX IF NOT EXISTS gsfe_orders_user_idx
    ON public.gsfe_orders (user_id, contract_id)
    WHERE status = 'working';

-- ─── 3. FILLS (time & sales tape) ───────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.gsfe_fills (
    fill_id             BIGSERIAL PRIMARY KEY,
    contract_id         INTEGER NOT NULL REFERENCES public.gsfe_contracts(contract_id) ON DELETE CASCADE,
    price               NUMERIC NOT NULL,
    qty                 INTEGER NOT NULL CHECK (qty > 0),
    aggressor_side      CHAR(1) NOT NULL CHECK (aggressor_side IN ('B', 'S')),  -- B = lifted offer (blue), S = hit bid (red)
    aggressor_user      UUID    NOT NULL REFERENCES auth.users(id),
    aggressor_order_id  BIGINT  NOT NULL REFERENCES public.gsfe_orders(order_id) ON DELETE CASCADE,
    resting_user        UUID    NOT NULL REFERENCES auth.users(id),
    resting_order_id    BIGINT  NOT NULL REFERENCES public.gsfe_orders(order_id) ON DELETE CASCADE,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS gsfe_fills_contract_idx
    ON public.gsfe_fills (contract_id, fill_id DESC);

-- ─── 4. POSITIONS (one row per contract x user, created on first fill) ──────
CREATE TABLE IF NOT EXISTS public.gsfe_positions (
    contract_id     INTEGER NOT NULL REFERENCES public.gsfe_contracts(contract_id) ON DELETE CASCADE,
    user_id         UUID    NOT NULL REFERENCES auth.users(id),
    net_qty         INTEGER NOT NULL DEFAULT 0,          -- +long / -short
    avg_price       NUMERIC,                             -- average entry of the open position (NULL when flat)
    realized_pnl    NUMERIC NOT NULL DEFAULT 0,          -- $ realized from trading
    bought_qty      INTEGER NOT NULL DEFAULT 0,
    sold_qty        INTEGER NOT NULL DEFAULT 0,
    delivery_pnl    NUMERIC,                             -- $ from delivery at settlement
    total_pnl       NUMERIC,                             -- realized + delivery, written at settlement
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (contract_id, user_id)
);
CREATE INDEX IF NOT EXISTS gsfe_positions_user_idx ON public.gsfe_positions (user_id);


-- ============================================================================
--  HELPERS
-- ============================================================================

CREATE OR REPLACE FUNCTION public.gsfe_is_bookie(p_uid UUID)
RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    SELECT EXISTS (
        SELECT 1 FROM public.users
        WHERE user_id = p_uid AND upper(coalesce(role, '')) = 'BOOKIE'
    );
$$;

CREATE OR REPLACE FUNCTION public.gsfe_require_bookie()
RETURNS UUID
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE v_uid UUID := auth.uid();
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'GSFE: not signed in';
    END IF;
    IF NOT public.gsfe_is_bookie(v_uid) THEN
        RAISE EXCEPTION 'GSFE: bookies only';
    END IF;
    RETURN v_uid;
END;
$$;

-- Apply one fill to one account (average-cost method). Internal only.
CREATE OR REPLACE FUNCTION public.gsfe_apply_fill(
    p_contract_id INTEGER, p_user UUID, p_side CHAR(1), p_qty INTEGER,
    p_price NUMERIC, p_tick_size NUMERIC, p_tick_value NUMERIC)
RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
    v_dir   INTEGER := CASE WHEN p_side = 'B' THEN 1 ELSE -1 END;
    v_net   INTEGER;
    v_avg   NUMERIC;
    v_pos_dir INTEGER;
    v_close INTEGER;
    v_real  NUMERIC := 0;
BEGIN
    INSERT INTO public.gsfe_positions (contract_id, user_id)
    VALUES (p_contract_id, p_user)
    ON CONFLICT (contract_id, user_id) DO NOTHING;

    SELECT net_qty, avg_price INTO v_net, v_avg
    FROM public.gsfe_positions
    WHERE contract_id = p_contract_id AND user_id = p_user
    FOR UPDATE;

    v_pos_dir := CASE WHEN v_net > 0 THEN 1 WHEN v_net < 0 THEN -1 ELSE 0 END;

    IF v_net = 0 OR v_pos_dir = v_dir THEN
        -- opening / adding: re-average the entry
        IF v_net = 0 THEN
            v_avg := p_price;
        ELSE
            v_avg := round((abs(v_net) * v_avg + p_qty * p_price) / (abs(v_net) + p_qty), 12);
        END IF;
        v_net := v_net + v_dir * p_qty;
    ELSE
        -- reducing / closing / flipping: realize against the average entry
        v_close := least(p_qty, abs(v_net));
        v_real  := (p_price - v_avg) * v_pos_dir * v_close / p_tick_size * p_tick_value;
        v_net   := v_net + v_dir * p_qty;
        IF v_net = 0 THEN
            v_avg := NULL;
        ELSIF (CASE WHEN v_net > 0 THEN 1 ELSE -1 END) = v_dir THEN
            v_avg := p_price;                      -- flipped: remainder opened at this fill
        END IF;
    END IF;

    UPDATE public.gsfe_positions
    SET net_qty      = v_net,
        avg_price    = v_avg,
        realized_pnl = realized_pnl + v_real,
        bought_qty   = bought_qty + CASE WHEN p_side = 'B' THEN p_qty ELSE 0 END,
        sold_qty     = sold_qty   + CASE WHEN p_side = 'S' THEN p_qty ELSE 0 END,
        updated_at   = now()
    WHERE contract_id = p_contract_id AND user_id = p_user;
END;
$$;


-- ============================================================================
--  MATCHING ENGINE — place a limit or market order
-- ============================================================================
--  * Price-time priority: best price first, then lowest order_id (FIFO).
--  * Trades print at the RESTING order's price.
--  * Self-match prevention: if the next lot in line belongs to the aggressor,
--    the aggressor's remaining quantity is cancelled ('self_match'). Fills
--    already done against other people stand.
--  * MKT orders never rest: unfilled remainder is cancelled ('no_liquidity').
--  * A LMT remainder rests on the book.
-- ============================================================================
CREATE OR REPLACE FUNCTION public.gsfe_place_order(
    p_contract_id INTEGER,
    p_side        TEXT,
    p_order_type  TEXT,
    p_qty         INTEGER,
    p_price       NUMERIC DEFAULT NULL)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
    v_uid       UUID := auth.uid();
    c           public.gsfe_contracts%ROWTYPE;
    v_side      CHAR(1) := upper(p_side);
    v_type      TEXT := upper(p_order_type);
    v_price     NUMERIC := p_price;
    v_order_id  BIGINT;
    v_remaining INTEGER := p_qty;
    v_filled    INTEGER := 0;
    v_fill      INTEGER;
    v_reason    TEXT := NULL;
    v_status    TEXT;
    v_fills     JSONB := '[]'::jsonb;
    r           RECORD;
BEGIN
    IF v_uid IS NULL THEN RAISE EXCEPTION 'GSFE: not signed in'; END IF;
    IF upper(coalesce(p_side, '')) NOT IN ('B', 'S') THEN RAISE EXCEPTION 'GSFE: side must be B or S'; END IF;
    IF v_type NOT IN ('LMT', 'MKT') THEN RAISE EXCEPTION 'GSFE: order type must be LMT or MKT'; END IF;
    IF p_qty IS NULL OR p_qty <= 0 OR p_qty > 100000 THEN
        RAISE EXCEPTION 'GSFE: quantity must be between 1 and 100000';
    END IF;

    -- Serialise everything on this book.
    SELECT * INTO c FROM public.gsfe_contracts WHERE contract_id = p_contract_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'GSFE: contract % not found', p_contract_id; END IF;
    -- PRE-OPEN seeding: bookies (only) may rest NON-crossing limit orders
    -- before launch, so the book opens with liquidity. Nothing can trade.
    IF c.status = 'pending' AND public.gsfe_is_bookie(v_uid) THEN
        IF v_type <> 'LMT' THEN
            RAISE EXCEPTION 'GSFE: % is PRE-OPEN, only resting limit orders allowed', c.symbol;
        END IF;
        IF v_side = 'B' AND EXISTS (
               SELECT 1 FROM public.gsfe_orders o
               WHERE o.contract_id = p_contract_id AND o.side = 'S' AND o.status = 'working' AND o.price <= p_price) THEN
            RAISE EXCEPTION 'GSFE: PRE-OPEN, a bid at % would cross the offer. No trading until launch', p_price;
        END IF;
        IF v_side = 'S' AND EXISTS (
               SELECT 1 FROM public.gsfe_orders o
               WHERE o.contract_id = p_contract_id AND o.side = 'B' AND o.status = 'working' AND o.price >= p_price) THEN
            RAISE EXCEPTION 'GSFE: PRE-OPEN, an offer at % would cross the bid. No trading until launch', p_price;
        END IF;
    ELSIF c.status <> 'open' THEN
        RAISE EXCEPTION 'GSFE: % is %, trading is not open', c.symbol, upper(c.status);
    ELSIF c.clock_ends_at IS NOT NULL AND clock_timestamp() >= c.clock_ends_at THEN
        -- Checked AFTER taking the book lock, so nothing queued behind the
        -- bell can trade, even before gsfe_clock_tick flips the status.
        RAISE EXCEPTION 'GSFE: % clock has ended, trading is HALTED', c.symbol;
    END IF;

    IF v_type = 'LMT' THEN
        IF v_price IS NULL OR v_price < c.min_price OR v_price > c.max_price
           OR mod(v_price - c.min_price, c.tick_size) <> 0 THEN
            RAISE EXCEPTION 'GSFE: price % is not on the % ladder', v_price, c.symbol;
        END IF;
    ELSE
        v_price := NULL;
    END IF;

    INSERT INTO public.gsfe_orders (contract_id, user_id, side, order_type, price, qty, remaining, status)
    VALUES (p_contract_id, v_uid, v_side, v_type, v_price, p_qty, p_qty, 'working')
    RETURNING order_id INTO v_order_id;

    LOOP
        EXIT WHEN v_remaining <= 0;

        IF v_side = 'B' THEN
            SELECT o.order_id, o.user_id, o.price, o.remaining INTO r
            FROM public.gsfe_orders o
            WHERE o.contract_id = p_contract_id AND o.side = 'S' AND o.status = 'working'
              AND (v_price IS NULL OR o.price <= v_price)
            ORDER BY o.price ASC, o.order_id ASC
            LIMIT 1
            FOR UPDATE;
        ELSE
            SELECT o.order_id, o.user_id, o.price, o.remaining INTO r
            FROM public.gsfe_orders o
            WHERE o.contract_id = p_contract_id AND o.side = 'B' AND o.status = 'working'
              AND (v_price IS NULL OR o.price >= v_price)
            ORDER BY o.price DESC, o.order_id ASC
            LIMIT 1
            FOR UPDATE;
        END IF;

        EXIT WHEN NOT FOUND;

        IF r.user_id = v_uid THEN
            v_reason := 'self_match';
            EXIT;
        END IF;

        v_fill := least(v_remaining, r.remaining);

        UPDATE public.gsfe_orders
        SET remaining  = remaining - v_fill,
            filled_qty = filled_qty + v_fill,
            status     = CASE WHEN remaining - v_fill = 0 THEN 'filled' ELSE 'working' END,
            updated_at = clock_timestamp()
        WHERE order_id = r.order_id;

        v_remaining := v_remaining - v_fill;
        v_filled    := v_filled + v_fill;

        INSERT INTO public.gsfe_fills (contract_id, price, qty, aggressor_side, aggressor_user,
                                       aggressor_order_id, resting_user, resting_order_id)
        VALUES (p_contract_id, r.price, v_fill, v_side, v_uid, v_order_id, r.user_id, r.order_id);

        PERFORM public.gsfe_apply_fill(p_contract_id, v_uid, v_side, v_fill, r.price, c.tick_size, c.tick_value);
        PERFORM public.gsfe_apply_fill(p_contract_id, r.user_id,
                                       (CASE WHEN v_side = 'B' THEN 'S' ELSE 'B' END)::CHAR(1),
                                       v_fill, r.price, c.tick_size, c.tick_value);

        c.volume     := c.volume + v_fill;
        c.last_price := r.price;
        c.last_qty   := v_fill;
        v_fills      := v_fills || jsonb_build_object('price', r.price, 'qty', v_fill);
    END LOOP;

    IF v_remaining > 0 AND v_reason IS NULL AND v_type = 'MKT' THEN
        v_reason := 'no_liquidity';
    END IF;

    IF v_remaining = 0 THEN
        v_status := 'filled';
    ELSIF v_reason IS NOT NULL THEN
        v_status := 'cancelled';
    ELSE
        v_status := 'working';
    END IF;

    UPDATE public.gsfe_orders
    SET filled_qty    = v_filled,
        remaining     = CASE WHEN v_status = 'cancelled' THEN 0 ELSE v_remaining END,
        status        = v_status,
        cancel_reason = v_reason,
        updated_at    = clock_timestamp()
    WHERE order_id = v_order_id;

    UPDATE public.gsfe_contracts
    SET volume     = c.volume,
        last_price = c.last_price,
        last_qty   = c.last_qty,
        seq        = seq + 1,
        updated_at = now()
    WHERE contract_id = p_contract_id;

    RETURN jsonb_build_object(
        'order_id',  v_order_id,
        'status',    v_status,
        'filled',    v_filled,
        'resting',   CASE WHEN v_status = 'working' THEN v_remaining ELSE 0 END,
        'cancelled', CASE WHEN v_status = 'cancelled' THEN v_remaining ELSE 0 END,
        'reason',    v_reason,
        'fills',     v_fills
    );
END;
$$;


-- ─── Cancel my working orders (whole book, or one price level) ──────────────
CREATE OR REPLACE FUNCTION public.gsfe_cancel(
    p_contract_id INTEGER,
    p_price       NUMERIC DEFAULT NULL,
    p_order_id    BIGINT  DEFAULT NULL)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
    v_uid   UUID := auth.uid();
    v_count INTEGER;
    v_lots  INTEGER;
BEGIN
    IF v_uid IS NULL THEN RAISE EXCEPTION 'GSFE: not signed in'; END IF;

    PERFORM 1 FROM public.gsfe_contracts WHERE contract_id = p_contract_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'GSFE: contract % not found', p_contract_id; END IF;

    WITH x AS (
        UPDATE public.gsfe_orders
        SET status = 'cancelled', cancel_reason = 'user', remaining = 0, updated_at = clock_timestamp()
        WHERE contract_id = p_contract_id
          AND user_id = v_uid
          AND status = 'working'
          AND (p_price IS NULL OR price = p_price)
          AND (p_order_id IS NULL OR order_id = p_order_id)
        RETURNING qty - filled_qty AS lots
    )
    SELECT count(*), coalesce(sum(lots), 0) INTO v_count, v_lots FROM x;

    IF v_count > 0 THEN
        UPDATE public.gsfe_contracts SET seq = seq + 1, updated_at = now()
        WHERE contract_id = p_contract_id;
    END IF;

    RETURN jsonb_build_object('cancelled_orders', v_count, 'cancelled_lots', v_lots);
END;
$$;


-- ============================================================================
--  BOOKIE CONTROLS
-- ============================================================================

CREATE OR REPLACE FUNCTION public.gsfe_create_contract(
    p_symbol      TEXT,
    p_name        TEXT,
    p_description TEXT,
    p_min_price   NUMERIC,
    p_max_price   NUMERIC,
    p_tick_size   NUMERIC,
    p_tick_value  NUMERIC)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
    v_uid   UUID := public.gsfe_require_bookie();
    v_rungs NUMERIC;
    v_id    INTEGER;
BEGIN
    IF coalesce(trim(p_symbol), '') = '' OR coalesce(trim(p_name), '') = '' THEN
        RAISE EXCEPTION 'GSFE: symbol and name are required';
    END IF;
    IF p_tick_size IS NULL OR p_tick_size <= 0 THEN RAISE EXCEPTION 'GSFE: tick size must be > 0'; END IF;
    IF p_tick_value IS NULL OR p_tick_value <= 0 THEN RAISE EXCEPTION 'GSFE: tick value must be > 0'; END IF;
    IF p_min_price IS NULL OR p_max_price IS NULL OR p_max_price <= p_min_price THEN
        RAISE EXCEPTION 'GSFE: max price must be above min price';
    END IF;
    IF mod(p_max_price - p_min_price, p_tick_size) <> 0 THEN
        RAISE EXCEPTION 'GSFE: (max - min) must be a whole number of ticks';
    END IF;
    v_rungs := (p_max_price - p_min_price) / p_tick_size + 1;
    IF v_rungs > 2001 THEN
        RAISE EXCEPTION 'GSFE: ladder would have % rungs (max 2001)', v_rungs;
    END IF;

    INSERT INTO public.gsfe_contracts
        (symbol, name, description, min_price, max_price, tick_size, tick_value, created_by)
    VALUES
        (upper(trim(p_symbol)), trim(p_name), coalesce(p_description, ''),
         p_min_price, p_max_price, p_tick_size, p_tick_value, v_uid)
    RETURNING contract_id INTO v_id;

    RETURN jsonb_build_object('contract_id', v_id, 'rungs', v_rungs);
EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'GSFE: symbol % already exists', upper(trim(p_symbol));
END;
$$;

-- p_action: 'launch' (pending->open), 'halt' (open->halted), 'resume' (halted->open),
--           'expire' (pending/open/halted -> expired; resting orders frozen; PERMANENT)
CREATE OR REPLACE FUNCTION public.gsfe_set_status(p_contract_id INTEGER, p_action TEXT)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
    v_uid    UUID := public.gsfe_require_bookie();
    c        public.gsfe_contracts%ROWTYPE;
    v_action TEXT := lower(p_action);
    v_new    TEXT;
BEGIN
    SELECT * INTO c FROM public.gsfe_contracts WHERE contract_id = p_contract_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'GSFE: contract % not found', p_contract_id; END IF;

    -- A clock that already ran out means HALTED, even if nobody flipped it yet.
    IF c.status = 'open' AND c.clock_ends_at <= clock_timestamp() THEN
        c.status := 'halted';
    END IF;

    IF v_action = 'launch' AND c.status = 'pending' THEN
        v_new := 'open';
    ELSIF v_action = 'halt' AND c.status = 'open' THEN
        v_new := 'halted';
    ELSIF v_action = 'resume' AND c.status = 'halted' THEN
        v_new := 'open';
    ELSIF v_action = 'expire' AND c.status IN ('pending', 'open', 'halted') THEN
        v_new := 'expired';
        UPDATE public.gsfe_orders
        SET status = 'frozen', updated_at = clock_timestamp()
        WHERE contract_id = p_contract_id AND status = 'working';
    ELSE
        RAISE EXCEPTION 'GSFE: cannot % a contract that is %', v_action, upper(c.status);
    END IF;

    UPDATE public.gsfe_contracts
    SET status     = v_new,
        opened_at  = CASE WHEN v_new = 'open' AND opened_at IS NULL THEN now() ELSE opened_at END,
        expired_at = CASE WHEN v_new = 'expired' THEN now() ELSE expired_at END,
        clock_started_at = NULL,      -- any manual status change ends the clock
        clock_ends_at    = NULL,
        seq        = seq + 1,
        updated_at = now()
    WHERE contract_id = p_contract_id;

    RETURN jsonb_build_object('contract_id', p_contract_id, 'status', v_new);
END;
$$;

-- ── SYNCED CLOCK ────────────────────────────────────────────────────────────

-- Database time in epoch milliseconds. Clients sample this to learn how far
-- off their own clock is. Must stay VOLATILE (never cached).
CREATE OR REPLACE FUNCTION public.gsfe_now()
RETURNS DOUBLE PRECISION
LANGUAGE sql VOLATILE SET search_path = public AS $$
    SELECT (extract(epoch FROM clock_timestamp()) * 1000)::double precision;
$$;

-- Bookie: start a countdown. Opens trading if the book is PRE-OPEN or HALTED,
-- in the same transaction, so everybody gets the full time.
CREATE OR REPLACE FUNCTION public.gsfe_start_clock(p_contract_id INTEGER, p_seconds INTEGER)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
    v_uid UUID := public.gsfe_require_bookie();
    c     public.gsfe_contracts%ROWTYPE;
    v_t   TIMESTAMPTZ;
BEGIN
    IF p_seconds IS NULL OR p_seconds < 1 OR p_seconds > 86400 THEN
        RAISE EXCEPTION 'GSFE: clock must be between 1 second and 24 hours';
    END IF;
    SELECT * INTO c FROM public.gsfe_contracts WHERE contract_id = p_contract_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'GSFE: contract % not found', p_contract_id; END IF;
    IF c.status NOT IN ('pending', 'open', 'halted') THEN
        RAISE EXCEPTION 'GSFE: cannot start a clock on a contract that is %', upper(c.status);
    END IF;
    v_t := clock_timestamp();          -- after the lock, not transaction start
    IF c.status = 'open' AND c.clock_ends_at > v_t THEN
        RAISE EXCEPTION 'GSFE: % already has a clock running. Stop it first', c.symbol;
    END IF;

    UPDATE public.gsfe_contracts
    SET status           = 'open',
        opened_at        = coalesce(opened_at, v_t),
        clock_started_at = v_t,
        clock_ends_at    = v_t + make_interval(secs => p_seconds),
        seq              = seq + 1,
        updated_at       = v_t
    WHERE contract_id = p_contract_id
    RETURNING * INTO c;

    RETURN jsonb_build_object('status', c.status, 'clock_ends_at', c.clock_ends_at);
END;
$$;

-- Bookie: call the clock off. Trading carries on with no time limit. If the
-- clock had already run out, the book is halted and stays halted.
CREATE OR REPLACE FUNCTION public.gsfe_stop_clock(p_contract_id INTEGER)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
    v_uid UUID := public.gsfe_require_bookie();
    c     public.gsfe_contracts%ROWTYPE;
BEGIN
    SELECT * INTO c FROM public.gsfe_contracts WHERE contract_id = p_contract_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'GSFE: contract % not found', p_contract_id; END IF;
    IF c.status <> 'open' OR c.clock_ends_at IS NULL OR c.clock_ends_at <= clock_timestamp() THEN
        RAISE EXCEPTION 'GSFE: % has no clock running', c.symbol;
    END IF;
    UPDATE public.gsfe_contracts
    SET clock_started_at = NULL, clock_ends_at = NULL, seq = seq + 1, updated_at = now()
    WHERE contract_id = p_contract_id;
    RETURN jsonb_build_object('status', c.status);
END;
$$;

-- Anyone signed in: record the halt once the clock has run out. Every client
-- calls this at zero; the first one flips the status, the rest are no-ops, and
-- it can never halt early. clock_ends_at is kept so the UI can say why.
CREATE OR REPLACE FUNCTION public.gsfe_clock_tick(p_contract_id INTEGER)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
    v_n INTEGER;
BEGIN
    IF auth.uid() IS NULL THEN RAISE EXCEPTION 'GSFE: not signed in'; END IF;
    UPDATE public.gsfe_contracts
    SET status = 'halted', seq = seq + 1, updated_at = now()
    WHERE contract_id = p_contract_id AND status = 'open'
      AND clock_ends_at <= clock_timestamp();
    GET DIAGNOSTICS v_n = ROW_COUNT;
    RETURN jsonb_build_object('halted', v_n > 0);
END;
$$;

-- Final settlement: delivery against p_price, then one bets row per trader.
CREATE OR REPLACE FUNCTION public.gsfe_settle(p_contract_id INTEGER, p_price NUMERIC)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
    v_uid     UUID := public.gsfe_require_bookie();
    c         public.gsfe_contracts%ROWTYPE;
    p         RECORD;
    v_deliv   NUMERIC;
    v_total   NUMERIC;
    v_rows    INTEGER := 0;
    v_sum     NUMERIC := 0;
    v_now     TIMESTAMPTZ := now();
BEGIN
    SELECT * INTO c FROM public.gsfe_contracts WHERE contract_id = p_contract_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'GSFE: contract % not found', p_contract_id; END IF;
    IF c.status <> 'expired' THEN
        RAISE EXCEPTION 'GSFE: % must be EXPIRED before settlement (it is %)', c.symbol, upper(c.status);
    END IF;
    -- Settlement may land BETWEEN ticks (e.g. 1850 on a 1800/1900 ladder):
    -- delivery is linear, so (settle - avg) / tick_size * tick_value * net
    -- pays the fractional tick exactly. Only the ladder range is enforced.
    IF p_price IS NULL OR p_price < c.min_price OR p_price > c.max_price THEN
        RAISE EXCEPTION 'GSFE: settlement price % is outside the % ladder (% to %)', p_price, c.symbol, c.min_price, c.max_price;
    END IF;

    FOR p IN
        SELECT * FROM public.gsfe_positions WHERE contract_id = p_contract_id FOR UPDATE
    LOOP
        IF p.net_qty = 0 OR p.avg_price IS NULL THEN
            v_deliv := 0;
        ELSE
            v_deliv := (p_price - p.avg_price) * p.net_qty / c.tick_size * c.tick_value;
        END IF;
        v_total := p.realized_pnl + v_deliv;
        v_sum   := v_sum + v_total;

        UPDATE public.gsfe_positions
        SET delivery_pnl = v_deliv, total_pnl = v_total, updated_at = v_now
        WHERE contract_id = p_contract_id AND user_id = p.user_id;

        -- One row per trader. Every downstream page computes PnL from
        -- bet_size x odds x result, so: |pnl| at +100, Win/Loss/Push by sign.
        INSERT INTO public.bets
            (user_id, market, point, outcome, bet_size, odds_american,
             placed_at, result, bet_pnl, game_id, layeur)
        VALUES
            (p.user_id, 'Futures', NULL, c.symbol || ' - Futures',
             round(abs(v_total), 2), '+100', v_now,
             CASE WHEN round(v_total, 2) > 0 THEN 'Win'
                  WHEN round(v_total, 2) < 0 THEN 'Loss'
                  ELSE 'Push' END,
             round(v_total, 2), c.contract_id, 'betgsis');
        v_rows := v_rows + 1;
    END LOOP;

    UPDATE public.gsfe_contracts
    SET status = 'settled', settlement_price = p_price, settled_at = v_now,
        seq = seq + 1, updated_at = v_now
    WHERE contract_id = p_contract_id;

    RETURN jsonb_build_object(
        'contract_id', p_contract_id,
        'settlement_price', p_price,
        'bets_rows', v_rows,
        'zero_sum_check', round(v_sum, 6)
    );
END;
$$;

-- Delete a contract in ANY state (bookies only). Wipes every order, fill,
-- open position and all realized PnL for it. If it was already settled, the
-- bets rows it posted (market 'Futures', game_id = contract_id, outcome
-- '<SYMBOL> - Futures') are removed too, so leaderboards forget it entirely.
CREATE OR REPLACE FUNCTION public.gsfe_delete_contract(p_contract_id INTEGER)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
    v_uid       UUID := public.gsfe_require_bookie();
    c           public.gsfe_contracts%ROWTYPE;
    v_positions INTEGER;
    v_bets      INTEGER := 0;
BEGIN
    SELECT * INTO c FROM public.gsfe_contracts WHERE contract_id = p_contract_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'GSFE: contract % not found', p_contract_id; END IF;

    SELECT count(*) INTO v_positions FROM public.gsfe_positions WHERE contract_id = p_contract_id;

    IF c.status = 'settled' THEN
        WITH d AS (
            DELETE FROM public.bets
            WHERE market = 'Futures'
              AND game_id = c.contract_id
              AND outcome = c.symbol || ' - Futures'
            RETURNING 1
        )
        SELECT count(*) INTO v_bets FROM d;
    END IF;

    DELETE FROM public.gsfe_fills     WHERE contract_id = p_contract_id;
    DELETE FROM public.gsfe_positions WHERE contract_id = p_contract_id;
    DELETE FROM public.gsfe_orders    WHERE contract_id = p_contract_id;
    DELETE FROM public.gsfe_contracts WHERE contract_id = p_contract_id;

    RETURN jsonb_build_object(
        'deleted', p_contract_id,
        'symbol', c.symbol,
        'positions_wiped', v_positions,
        'bets_rows_deleted', v_bets
    );
END;
$$;


-- ============================================================================
--  READS
-- ============================================================================

-- Everyone's screenname + avatar (no anonymity on GSFE).
CREATE OR REPLACE FUNCTION public.gsfe_traders()
RETURNS TABLE (user_id UUID, screenname TEXT, avatar_url TEXT, role TEXT)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    SELECT u.user_id, u.screenname, u.avatar_url, u.role FROM public.users u;
$$;

-- One consistent snapshot of a book: contract + live orders + tape + positions.
CREATE OR REPLACE FUNCTION public.gsfe_book(p_contract_id INTEGER, p_tape_limit INTEGER DEFAULT 250)
RETURNS JSONB
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    SELECT jsonb_build_object(
        'contract', (SELECT to_jsonb(c) FROM public.gsfe_contracts c WHERE c.contract_id = p_contract_id),
        'orders', coalesce((
            SELECT jsonb_agg(jsonb_build_object(
                       'id', o.order_id, 'u', o.user_id, 's', o.side,
                       'p', o.price, 'q', o.remaining, 'st', o.status)
                   ORDER BY o.order_id)
            FROM public.gsfe_orders o
            WHERE o.contract_id = p_contract_id AND o.status IN ('working', 'frozen')
        ), '[]'::jsonb),
        'fills', coalesce((
            SELECT jsonb_agg(to_jsonb(f) ORDER BY f.id DESC)
            FROM (
                SELECT fill_id AS id, price AS p, qty AS q, aggressor_side AS s,
                       aggressor_user AS a, resting_user AS r, created_at AS t,
                       aggressor_order_id AS ao, resting_order_id AS ro
                FROM public.gsfe_fills
                WHERE contract_id = p_contract_id
                ORDER BY fill_id DESC
                LIMIT greatest(1, least(p_tape_limit, 2000))
            ) f
        ), '[]'::jsonb),
        'positions', coalesce((
            SELECT jsonb_agg(jsonb_build_object(
                       'u', ps.user_id, 'net', ps.net_qty, 'avg', ps.avg_price,
                       'rpnl', ps.realized_pnl, 'bot', ps.bought_qty, 'sld', ps.sold_qty,
                       'dpnl', ps.delivery_pnl, 'tpnl', ps.total_pnl))
            FROM public.gsfe_positions ps
            WHERE ps.contract_id = p_contract_id
        ), '[]'::jsonb),
        -- everyone who ever sent an order here, traded or not
        'participants', coalesce((
            SELECT jsonb_agg(DISTINCT o.user_id)
            FROM public.gsfe_orders o
            WHERE o.contract_id = p_contract_id
        ), '[]'::jsonb),
        'server_time', clock_timestamp()
    );
$$;


-- ============================================================================
--  ORDER MODIFY: reduce quantity, KEEPING queue priority
-- ============================================================================
--  Exchange-standard rule: a size reduction keeps your place in the FIFO
--  queue; an increase would have to go to the back, so it is not offered
--  (pull and re-enter instead). Allowed while OPEN or HALTED.
CREATE OR REPLACE FUNCTION public.gsfe_reduce_order(p_order_id BIGINT, p_new_qty INTEGER)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_cid INTEGER;
    o     public.gsfe_orders%ROWTYPE;
BEGIN
    IF v_uid IS NULL THEN RAISE EXCEPTION 'GSFE: not signed in'; END IF;

    SELECT contract_id INTO v_cid FROM public.gsfe_orders WHERE order_id = p_order_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'GSFE: order % not found', p_order_id; END IF;

    -- Same lock order as the matching engine: contract first, then the order.
    PERFORM 1 FROM public.gsfe_contracts WHERE contract_id = v_cid FOR UPDATE;
    SELECT * INTO o FROM public.gsfe_orders WHERE order_id = p_order_id FOR UPDATE;

    IF o.user_id <> v_uid THEN RAISE EXCEPTION 'GSFE: that is not your order'; END IF;
    IF o.status <> 'working' THEN
        RAISE EXCEPTION 'GSFE: order is already %', upper(o.status);
    END IF;
    IF p_new_qty IS NULL OR p_new_qty < 1 THEN
        RAISE EXCEPTION 'GSFE: new quantity must be at least 1 (use cancel to pull it)';
    END IF;
    IF p_new_qty >= o.remaining THEN
        RAISE EXCEPTION 'GSFE: can only reduce (working %). Increasing would lose queue priority', o.remaining;
    END IF;

    UPDATE public.gsfe_orders
    SET remaining = p_new_qty, updated_at = clock_timestamp()
    WHERE order_id = p_order_id;

    UPDATE public.gsfe_contracts SET seq = seq + 1, updated_at = now() WHERE contract_id = v_cid;

    RETURN jsonb_build_object('order_id', p_order_id, 'remaining', p_new_qty,
                              'reduced_by', o.remaining - p_new_qty, 'price', o.price, 'side', o.side);
END;
$$;


-- ============================================================================
--  PnL HISTORY (settled contracts)
-- ============================================================================
-- Every settled contract I traded, with the full breakdown:
-- position delivered, avg entry, settlement, realized vs delivery vs total.
CREATE OR REPLACE FUNCTION public.gsfe_pnl_history()
RETURNS JSONB
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    SELECT coalesce(jsonb_agg(jsonb_build_object(
        'contract_id', c.contract_id, 'symbol', c.symbol, 'name', c.name, 'description', c.description,
        'min_price', c.min_price, 'max_price', c.max_price,
        'tick_size', c.tick_size, 'tick_value', c.tick_value,
        'settlement_price', c.settlement_price, 'last_price', c.last_price, 'volume', c.volume,
        'opened_at', c.opened_at, 'expired_at', c.expired_at, 'settled_at', c.settled_at,
        'net', p.net_qty, 'avg', p.avg_price, 'bot', p.bought_qty, 'sld', p.sold_qty,
        'rpnl', p.realized_pnl, 'dpnl', p.delivery_pnl, 'tpnl', p.total_pnl,
        'traders', (SELECT count(*) FROM public.gsfe_positions x WHERE x.contract_id = c.contract_id)
    ) ORDER BY c.settled_at DESC NULLS LAST), '[]'::jsonb)
    FROM public.gsfe_contracts c
    JOIN public.gsfe_positions p ON p.contract_id = c.contract_id AND p.user_id = auth.uid()
    WHERE c.status = 'settled';
$$;

-- My own trades on one contract, from my side of each fill (oldest first),
-- so the client can replay the position / avg / realized step by step.
CREATE OR REPLACE FUNCTION public.gsfe_my_fills(p_contract_id INTEGER)
RETURNS JSONB
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    SELECT coalesce(jsonb_agg(jsonb_build_object(
        'id', f.fill_id,
        't', f.created_at,
        'p', f.price,
        'q', f.qty,
        'side', CASE WHEN f.aggressor_user = auth.uid() THEN f.aggressor_side
                     WHEN f.aggressor_side = 'B' THEN 'S' ELSE 'B' END,
        'aggr', f.aggressor_user = auth.uid(),
        'cp', CASE WHEN f.aggressor_user = auth.uid() THEN f.resting_user ELSE f.aggressor_user END
    ) ORDER BY f.fill_id), '[]'::jsonb)
    FROM public.gsfe_fills f
    WHERE f.contract_id = p_contract_id
      AND (f.aggressor_user = auth.uid() OR f.resting_user = auth.uid());
$$;


-- ============================================================================
--  SECURITY: read-only tables for clients, writes only via the functions
-- ============================================================================
ALTER TABLE public.gsfe_contracts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.gsfe_orders    ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.gsfe_fills     ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.gsfe_positions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS gsfe_contracts_read ON public.gsfe_contracts;
DROP POLICY IF EXISTS gsfe_orders_read    ON public.gsfe_orders;
DROP POLICY IF EXISTS gsfe_fills_read     ON public.gsfe_fills;
DROP POLICY IF EXISTS gsfe_positions_read ON public.gsfe_positions;

CREATE POLICY gsfe_contracts_read ON public.gsfe_contracts FOR SELECT TO authenticated USING (true);
CREATE POLICY gsfe_orders_read    ON public.gsfe_orders    FOR SELECT TO authenticated USING (true);
CREATE POLICY gsfe_fills_read     ON public.gsfe_fills     FOR SELECT TO authenticated USING (true);
CREATE POLICY gsfe_positions_read ON public.gsfe_positions FOR SELECT TO authenticated USING (true);

REVOKE INSERT, UPDATE, DELETE ON public.gsfe_contracts, public.gsfe_orders,
                                 public.gsfe_fills, public.gsfe_positions
    FROM anon, authenticated;

-- Functions: callable by signed-in users only; internals callable by nobody.
REVOKE ALL ON FUNCTION public.gsfe_apply_fill(INTEGER, UUID, CHAR, INTEGER, NUMERIC, NUMERIC, NUMERIC) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.gsfe_require_bookie() FROM PUBLIC, anon, authenticated;

REVOKE ALL ON FUNCTION public.gsfe_place_order(INTEGER, TEXT, TEXT, INTEGER, NUMERIC) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.gsfe_cancel(INTEGER, NUMERIC, BIGINT)                   FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.gsfe_create_contract(TEXT, TEXT, TEXT, NUMERIC, NUMERIC, NUMERIC, NUMERIC) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.gsfe_set_status(INTEGER, TEXT)                         FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.gsfe_settle(INTEGER, NUMERIC)                          FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.gsfe_delete_contract(INTEGER)                          FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.gsfe_traders()                                         FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.gsfe_book(INTEGER, INTEGER)                            FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.gsfe_is_bookie(UUID)                                   FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.gsfe_place_order(INTEGER, TEXT, TEXT, INTEGER, NUMERIC) TO authenticated;
GRANT EXECUTE ON FUNCTION public.gsfe_cancel(INTEGER, NUMERIC, BIGINT)                   TO authenticated;
GRANT EXECUTE ON FUNCTION public.gsfe_create_contract(TEXT, TEXT, TEXT, NUMERIC, NUMERIC, NUMERIC, NUMERIC) TO authenticated;
GRANT EXECUTE ON FUNCTION public.gsfe_set_status(INTEGER, TEXT)                         TO authenticated;
GRANT EXECUTE ON FUNCTION public.gsfe_settle(INTEGER, NUMERIC)                          TO authenticated;
GRANT EXECUTE ON FUNCTION public.gsfe_delete_contract(INTEGER)                          TO authenticated;
GRANT EXECUTE ON FUNCTION public.gsfe_traders()                                         TO authenticated;
GRANT EXECUTE ON FUNCTION public.gsfe_book(INTEGER, INTEGER)                            TO authenticated;
GRANT EXECUTE ON FUNCTION public.gsfe_is_bookie(UUID)                                   TO authenticated;
REVOKE ALL ON FUNCTION public.gsfe_reduce_order(BIGINT, INTEGER) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.gsfe_pnl_history()                FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.gsfe_my_fills(INTEGER)            FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.gsfe_reduce_order(BIGINT, INTEGER) TO authenticated;
GRANT EXECUTE ON FUNCTION public.gsfe_pnl_history()                TO authenticated;
GRANT EXECUTE ON FUNCTION public.gsfe_my_fills(INTEGER)            TO authenticated;
REVOKE ALL ON FUNCTION public.gsfe_now()                        FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.gsfe_start_clock(INTEGER, INTEGER) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.gsfe_stop_clock(INTEGER)          FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.gsfe_clock_tick(INTEGER)          FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.gsfe_now()                        TO authenticated;
GRANT EXECUTE ON FUNCTION public.gsfe_start_clock(INTEGER, INTEGER) TO authenticated;
GRANT EXECUTE ON FUNCTION public.gsfe_stop_clock(INTEGER)          TO authenticated;
GRANT EXECUTE ON FUNCTION public.gsfe_clock_tick(INTEGER)          TO authenticated;


-- ============================================================================
--  REALTIME: clients watch gsfe_contracts (seq bumps on every book change)
-- ============================================================================
DO $$
BEGIN
    BEGIN
        ALTER PUBLICATION supabase_realtime ADD TABLE public.gsfe_contracts;
    EXCEPTION WHEN duplicate_object THEN NULL;
    END;
END $$;

-- ============================================================================
--  Make the API see new/changed functions immediately (fixes
--  "Could not find the function ... in the schema cache").
NOTIFY pgrst, 'reload schema';

-- ============================================================================
--  Done. Quick sanity check (should return 4 rows):
--  SELECT tablename FROM pg_tables WHERE tablename LIKE 'gsfe_%';
-- ============================================================================
