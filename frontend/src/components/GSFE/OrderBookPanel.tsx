// GSFE order book panel: header strip, ammo kit, price ladder, linked
// time & sales, bottom BID @ ASK strip, bookie controls, drag + resize.
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  TapeFill, BookOrder, BookPosition, BookSnapshot, GsfeContract, MyPositionRow, OrderType, PlaceResult, PxView, Side, Trader,
  fmtMoney, fmtPrediction, fmtPx, fmtTime, fmtUsdShort, isPrediction, gsfeBook, gsfeCancel, gsfePlaceOrder, gsfeReduceOrder, hueFor, idxToPrice, ladderMeta, predictionStake, priceToIdx,
} from '../../lib/gsfe';
import { parseTs, serverNowMs, useClockDone } from '../../lib/gsfeClock';
import { ClockBar, ClockControls } from './ClockBar';
import { soundAggress, soundRestingHit } from '../../lib/gsfeSounds';

export interface PanelLayout {
  w: number;
  h: number;
  collapsed: boolean;
  ts: boolean;      // linked time & sales attached
  pos?: boolean;    // attached all-positions panel
  posUsd?: boolean;  // prediction positions: $ at stake column, default on
  posOdds?: boolean; // prediction positions: American odds column, default on
  tsMine?: boolean; // T&S filter: only trades I was in
  ammo?: boolean;   // left ammo panel, default on
  pxView?: PxView;  // prediction markets: cents / American / decimal odds
  zoom: number;     // px per lot in the Resting column
}

export type BookieAction = 'launch' | 'halt' | 'resume' | 'expire' | 'settle' | 'delete';
export type FlashKind = 'ok' | 'info' | 'warn' | 'err' | 'buy' | 'sell';

interface Props {
  contract: GsfeContract;
  traders: Record<string, Trader>;
  meId: string;
  meName: string;
  isBookie: boolean;
  layout: PanelLayout;
  myPosFallback?: MyPositionRow;
  onLayout: (id: number, patch: Partial<PanelLayout>) => void;
  onFlash: (msg: string, kind?: FlashKind) => void;
  onClock: (c: GsfeContract, seconds: number | null) => Promise<void>;
  onBookie: (action: BookieAction, contract: GsfeContract, snap: BookSnapshot | null) => void;
  onDragStartPanel: (id: number) => void;
  onDropPanel: (targetId: number) => void;
  uiScale?: number;   // CSS zoom applied by the page; mouse coords must be divided by it
}

const ROW_H = 22;
const PX_VIEWS: [PxView, string][] = [['cents', '¢'], ['american', 'AMERICAN'], ['decimal', 'DECIMAL']];
const CLIPS = [1, 2, 5, 10, 25, 50];
const TAPE_W = 268;
const MIN_W = 340;
const MIN_H = 260;
const POS_W = 290;
const POS_USD_W = 62;
const POS_ODDS_W = 58;
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

const STATUS_LABEL: Record<string, string> = {
  pending: 'PRE-OPEN', open: 'OPEN', halted: 'HALTED', expired: 'EXPIRED', settled: 'SETTLED',
};

// ── avatar circle (profile pic or coloured initial) ─────────────────────────
export function Avatar({ uid, traders, size = 16 }: { uid: string; traders: Record<string, Trader>; size?: number }) {
  const t = traders[uid];
  const name = t?.screenname || 'unknown';
  const [broken, setBroken] = useState(false);
  if (t?.avatar_url && !broken) {
    return (
      <img
        className="gx-av"
        src={t.avatar_url}
        alt={name}
        title={name}
        draggable={false}
        onError={() => setBroken(true)}
        style={{ width: size, height: size }}
      />
    );
  }
  return (
    <span
      className="gx-av gx-av-fallback"
      title={name}
      style={{ width: size, height: size, fontSize: Math.round(size * 0.55), background: `hsl(${hueFor(uid)} 55% 40%)` }}
    >
      {name.charAt(0).toUpperCase()}
    </span>
  );
}

function OrderBookPanel(props: Props) {
  const {
    contract, traders, meId, meName, isBookie, layout, myPosFallback,
    onLayout, onFlash, onClock, onBookie, onDragStartPanel, onDropPanel,
  } = props;
  const z = props.uiScale || 1;
  const id = contract.contract_id;

  // ── snapshot loading (coalesced: never more than one request in flight) ──
  const [snap, setSnap] = useState<BookSnapshot | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [latency, setLatency] = useState<number | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const loopRef = useRef<Promise<void> | null>(null);
  const lastFillId = useRef<number | null>(null);   // for "my resting order got hit" sound
  const dirty = useRef(false);
  const alive = useRef(true);
  // Set true on EVERY mount: React StrictMode (dev) mounts → unmounts → re-mounts,
  // and a cleanup-only effect would leave this stuck at false forever.
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  // Coalesced loader. A call made while a fetch is in flight marks the book
  // dirty and returns the SAME promise, which only resolves after a fetch that
  // started after the call, so `await load()` always means "I now see my change".
  const load = useCallback((): Promise<void> => {
    if (loopRef.current) { dirty.current = true; return loopRef.current; }
    const p = (async () => {
      try {
        do {
          dirty.current = false;
          const t0 = performance.now();
          const s = await gsfeBook(id);
          if (!alive.current) return;
          // Rester sound: a new fill where I was the resting side.
          const topId = s.fills.length ? s.fills[0].id : 0;
          if (lastFillId.current !== null) {
            const seen = lastFillId.current;
            const hit = s.fills.find((f) => f.id > seen && f.r === meId);
            if (hit) soundRestingHit(hit.s === 'B' ? 'S' : 'B');
          }
          lastFillId.current = Math.max(lastFillId.current ?? 0, topId);
          setLatency(Math.round(performance.now() - t0));
          setSnap(s);
          setLoadErr(null);
        } while (dirty.current && alive.current);
      } catch (e: any) {
        if (alive.current) setLoadErr(e?.message || 'load failed');
      } finally {
        loopRef.current = null;
      }
    })();
    loopRef.current = p;
    return p;
  }, [id, meId]);

  // Re-pull whenever the contract's seq moves (realtime) or the panel opens.
  useEffect(() => {
    if (!layout.collapsed) load();
  }, [contract.seq, layout.collapsed, load]);

  const manualRefresh = async () => {
    setRefreshing(true);
    try { await load(); } finally {
      setTimeout(() => { if (alive.current) setRefreshing(false); }, 250);
    }
  };

  // ── optimistic overlay: my click shows on the ladder before the server answers ──
  const [ghosts, setGhosts] = useState<{ key: number; s: Side; i: number; q: number }[]>([]);
  const [hiddenLevels, setHiddenLevels] = useState<number[]>([]);   // -1 = all my orders
  const [hiddenOrders, setHiddenOrders] = useState<number[]>([]);   // single orders being pulled
  const [qtyOverride, setQtyOverride] = useState<Record<number, number>>({});   // optimistic reduces
  const ghostSeq = useRef(0);

  // Freshest contract row. On a tie the snapshot wins: it is read straight from
  // the table, while a realtime row can be missing newly added columns (clock).
  const raw: GsfeContract = snap && snap.contract && snap.contract.seq >= contract.seq ? snap.contract : contract;
  // Synced clock: at zero the book is halted here immediately. The server
  // already refuses orders from that instant; its status row follows.
  const clockEnds = parseTs(raw.clock_ends_at);
  const clockDone = useClockDone(raw.status === 'open' ? clockEnds : null);
  const c = useMemo<GsfeContract>(() => (clockDone ? { ...raw, status: 'halted' } : raw), [raw, clockDone]);
  const clockRunning = c.status === 'open' && clockEnds !== null;
  const clockEnded = c.status === 'halted' && clockEnds !== null;
  const { rungs, dec } = useMemo(() => ladderMeta(c), [c.min_price, c.max_price, c.tick_size]);
  const prediction = isPrediction(c);
  const pxView: PxView = layout.pxView ?? 'cents';
  const showLiq = prediction;     // B_LIQ / A_LIQ dollar columns
  const showAmmo = layout.ammo !== false;
  const ladderCols = showLiq
    ? '42px 54px 58px 66px 58px 54px minmax(40px, 1fr)'
    : '42px 58px 66px 58px minmax(40px, 1fr)';
  // Dollars resting at a level: qty x cents.
  const liq = (qty: number | undefined, price: number) => (qty ? fmtUsdShort((qty * price) / 100) : '');
  // What whoever trades against this size puts up, and what they stand to win.
  const sizeTip = (qty: number | undefined, price: number, taker: Side) => {
    if (!prediction || !qty) return undefined;
    const yes = (qty * price) / 100;
    const no = (qty * (100 - price)) / 100;
    const [risk, win] = taker === 'B' ? [yes, no] : [no, yes];
    return `${taker === 'B' ? 'Buy' : 'Sell'} all ${qty}: risk $${risk.toFixed(2)} to win $${win.toFixed(2)}`;
  };
  // Display only: orders are always sent as ladder prices, whatever the view.
  const fmtP = useCallback((p: number) => (prediction ? fmtPrediction(p, pxView, dec) : p.toFixed(dec)), [prediction, pxView, dec]);
  // Averages can sit between ticks, so they get two extra decimals.
  const fmtAvg = (p: number) => (prediction ? fmtPrediction(p, pxView, dec + 2) : String(Number(p.toFixed(dec + 2))));

  // ── aggregate the book into price levels ──
  const book = useMemo(() => {
    const levels = new Map<number, { bid: number; ask: number; my: number; mySide: Side | null; q: BookOrder[] }>();
    let bb: number | null = null;
    let ba: number | null = null;
    const hideAll = hiddenLevels.includes(-1);
    const real = (snap?.orders || []).filter((o) => {
      if (o.u !== meId || o.st !== 'working') return true;
      if (hiddenOrders.includes(o.id)) return false;
      return !(hideAll || hiddenLevels.includes(priceToIdx(c, o.p)));
    });
    const pend: BookOrder[] = ghosts.map((g) => ({
      id: -g.key, u: meId, s: g.s, p: idxToPrice(c, g.i, dec), q: g.q, st: 'working', pending: true,
    }));
    const realAdj = real.map((o) => (qtyOverride[o.id] !== undefined ? { ...o, q: qtyOverride[o.id] } : o));
    for (const o of [...realAdj, ...pend]) {
      const i = priceToIdx(c, o.p);
      let L = levels.get(i);
      if (!L) { L = { bid: 0, ask: 0, my: 0, mySide: null, q: [] }; levels.set(i, L); }
      if (o.s === 'B') { L.bid += o.q; if (bb === null || i > bb) bb = i; }
      else { L.ask += o.q; if (ba === null || i < ba) ba = i; }
      if (o.u === meId && o.st === 'working') { L.my += o.q; L.mySide = o.s; }
      L.q.push(o);
    }
    return { levels, bb, ba };
  }, [snap, c.min_price, c.tick_size, meId, ghosts, hiddenLevels, hiddenOrders, qtyOverride, dec]);

  const myWorking = useMemo(
    () => (snap?.orders || []).filter((o) => o.u === meId && o.st === 'working').reduce((s, o) => s + o.q, 0),
    [snap, meId],
  );

  // ── my position ──
  const myPos: BookPosition | null = useMemo(() => {
    const fromSnap = snap?.positions.find((p) => p.u === meId);
    if (fromSnap) return fromSnap;
    if (myPosFallback) {
      return {
        u: meId, net: myPosFallback.net_qty, avg: myPosFallback.avg_price, rpnl: myPosFallback.realized_pnl,
        bot: myPosFallback.bought_qty, sld: myPosFallback.sold_qty,
        dpnl: myPosFallback.delivery_pnl, tpnl: myPosFallback.total_pnl,
      };
    }
    return null;
  }, [snap, meId, myPosFallback]);


  // ── ladder scrolling / centring ──
  const scrollRef = useRef<HTMLDivElement>(null);
  const centred = useRef(false);

  const centreOn = useCallback((idxFloat: number) => {
    const el = scrollRef.current;
    if (!el) return;
    const top = (rungs - 1 - idxFloat) * ROW_H;
    el.scrollTop = Math.max(0, top - el.clientHeight / 2 + ROW_H / 2);
  }, [rungs]);

  const recentre = useCallback(() => {
    const { bb, ba } = book;
    if (bb !== null && ba !== null) centreOn((bb + ba) / 2);
    else if (bb !== null) centreOn(bb);
    else if (ba !== null) centreOn(ba);
    else centreOn((rungs - 1) / 2);
  }, [book, centreOn, rungs]);

  useEffect(() => { if (layout.collapsed) centred.current = false; }, [layout.collapsed]);
  useLayoutEffect(() => {
    if (!centred.current && snap && !layout.collapsed && scrollRef.current) {
      recentre();
      centred.current = true;
    }
  }, [snap, layout.collapsed, recentre]);

  // Ctrl + wheel = zoom the Resting queue (needs a non-passive listener).
  const zoomRef = useRef(layout.zoom);
  zoomRef.current = layout.zoom;
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      const z = clamp(zoomRef.current * (e.deltaY < 0 ? 1.15 : 1 / 1.15), 1, 80);
      onLayout(id, { zoom: Math.round(z * 100) / 100 });
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [id, onLayout, layout.collapsed]);

  const onLadderMouseDown = (e: React.MouseEvent) => {
    if (e.button === 1) { e.preventDefault(); recentre(); }
  };

  // ── ammo kit ──
  const [leftQty, setLeftQty] = useState(1);
  const [rightQty, setRightQty] = useState(5);
  const [mode, setMode] = useState<OrderType>('LMT');
  const [pending, setPending] = useState(0);

  const describe = (r: PlaceResult, side: Side, type: OrderType, price: number | null) => {
    const verb = side === 'B' ? 'BOUGHT' : 'SOLD';
    const parts: string[] = [];
    if (r.filled > 0) {
      const fills = r.fills || [];
      const avg = fills.reduce((s, f) => s + Number(f.price) * Number(f.qty), 0) / r.filled;
      const pxTxt = fills.length > 1 ? `avg ${fmtAvg(avg)}` : fmtP(Number(fills[0]?.price ?? avg));
      parts.push(`${verb} ${r.filled} @ ${pxTxt}`);
    }
    if (r.resting > 0 && price !== null) parts.push(`${side === 'B' ? 'BID' : 'OFFER'} ${r.resting} @ ${fmtP(price)} working`);
    if (r.reason === 'self_match') parts.push(`SELF-MATCH: aggressor cancelled ${r.cancelled}`);
    if (r.reason === 'no_liquidity') parts.push(`${type} no liquidity: ${r.cancelled} cancelled`);
    const kind: FlashKind = r.reason === 'self_match' || r.reason === 'no_liquidity'
      ? 'warn' : r.filled > 0 ? (side === 'B' ? 'buy' : 'sell') : 'info';
    onFlash(`${c.symbol} · ${parts.join(' · ') || 'no action'}`, kind);
  };

  const send = async (side: Side, button: 'L' | 'R', idx: number) => {
    const qty = button === 'L' ? leftQty : rightQty;
    if (!qty || qty <= 0) { onFlash(`${button === 'L' ? 'Left' : 'Right'}-click clip is empty. Load a size first.`, 'warn'); return; }
    if (c.status === 'pending' && isBookie) {
      if (mode !== 'LMT') { onFlash(`${c.symbol} PRE-OPEN · only resting limit orders while seeding`, 'warn'); return; }
    } else if (c.status !== 'open') {
      onFlash(`${c.symbol} is ${STATUS_LABEL[c.status]}, trading not open`, 'warn'); return;
    }
    const price = mode === 'LMT' ? idxToPrice(c, idx, dec) : null;
    // A passive limit (doesn't cross) is drawn instantly; crossing orders wait
    // for the engine, since only the server knows what actually fills.
    const crosses = side === 'B' ? book.ba !== null && idx >= book.ba : book.bb !== null && idx <= book.bb;
    const ghostKey = mode === 'LMT' && !crosses ? ++ghostSeq.current : null;
    if (ghostKey !== null) setGhosts((g) => [...g, { key: ghostKey, s: side, i: idx, q: qty }]);
    const dropGhost = () => { if (ghostKey !== null) setGhosts((g) => g.filter((x) => x.key !== ghostKey)); };
    setPending((p) => p + 1);
    try {
      const r = await gsfePlaceOrder({ contractId: id, side, type: mode, qty, price });
      if (r.filled > 0) soundAggress(side);
      describe(r, side, mode, price);
      await load();          // resolves only once the book includes this order
      dropGhost();
    } catch (e: any) {
      dropGhost();
      onFlash(`${c.symbol} · ${e?.message || 'order rejected'}`, 'err');
    } finally {
      setPending((p) => p - 1);
    }
  };

  // Pull ONE of my resting orders (click its chip in the Resting column).
  const cancelOrder = async (o: BookOrder) => {
    setHiddenOrders((h) => [...h, o.id]);   // vanish instantly
    try {
      const r = await gsfeCancel(id, null, o.id);
      onFlash(r.cancelled_orders > 0
        ? `${c.symbol} · pulled ${o.s === 'B' ? 'bid' : 'offer'} ${r.cancelled_lots} @ ${fmtP(o.p)}`
        : `${c.symbol} · order #${o.id} already filled or gone`, 'info');
      await load();
    } catch (e: any) {
      onFlash(`${c.symbol} · ${e?.message || 'cancel failed'}`, 'err');
    } finally {
      setHiddenOrders((h) => h.filter((x) => x !== o.id));
    }
  };

  // ── middle-click modify popup on my own resting order ──
  const [mod, setMod] = useState<{ o: BookOrder; x: number; y: number; qty: string } | null>(null);
  useEffect(() => {
    if (!mod) return;
    const close = () => setMod(null);
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    window.addEventListener('mousedown', close);
    window.addEventListener('keydown', onKey);
    return () => { window.removeEventListener('mousedown', close); window.removeEventListener('keydown', onKey); };
  }, [mod]);

  const reduceOrder = async (o: BookOrder, newQty: number) => {
    if (!Number.isInteger(newQty) || newQty < 1) { onFlash('New size must be a whole number ≥ 1 (use CANCEL to pull it)', 'warn'); return; }
    if (newQty >= o.q) { onFlash(`Can only reduce below ${o.q}. Increasing would lose queue priority`, 'warn'); return; }
    setMod(null);
    setQtyOverride((m) => ({ ...m, [o.id]: newQty }));   // shrink instantly
    try {
      const r = await gsfeReduceOrder(o.id, newQty);
      onFlash(`${c.symbol} · ${o.s === 'B' ? 'bid' : 'offer'} @ ${fmtP(o.p)} reduced ${o.q} → ${r.remaining} · queue spot kept`, 'info');
      await load();
    } catch (e: any) {
      onFlash(`${c.symbol} · ${e?.message || 'reduce failed'}`, 'err');
    } finally {
      setQtyOverride((m) => { const { [o.id]: _drop, ...rest } = m; return rest; });
    }
  };

  const cancelAt = async (price: number | null) => {
    const hideKey = price === null ? -1 : priceToIdx(c, price);
    setHiddenLevels((h) => [...h, hideKey]);
    // Drop any optimistic orders at that level too.
    setGhosts((g) => (hideKey === -1 ? [] : g.filter((x) => x.i !== hideKey)));
    const unhide = () => setHiddenLevels((h) => {
      const i = h.indexOf(hideKey);
      return i < 0 ? h : [...h.slice(0, i), ...h.slice(i + 1)];
    });
    try {
      const r = await gsfeCancel(id, price);
      if (r.cancelled_orders > 0) {
        onFlash(`${c.symbol} · cancelled ${r.cancelled_lots} lot${r.cancelled_lots === 1 ? '' : 's'}${price !== null ? ` @ ${fmtP(price)}` : ' (all)'}`, 'info');
      } else {
        onFlash(`${c.symbol} · nothing working to cancel`, 'info');
      }
      await load();
    } catch (e: any) {
      onFlash(`${c.symbol} · ${e?.message || 'cancel failed'}`, 'err');
    } finally {
      unhide();
    }
  };

  // ── context menu on Price column ──
  const [ctx, setCtx] = useState<{ x: number; y: number } | null>(null);
  useEffect(() => {
    if (!ctx) return;
    const close = () => setCtx(null);
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    window.addEventListener('mousedown', close);
    window.addEventListener('keydown', onKey);
    window.addEventListener('blur', close);
    return () => {
      window.removeEventListener('mousedown', close);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('blur', close);
    };
  }, [ctx]);

  const posUsd = prediction && layout.posUsd !== false;
  const posOdds = prediction && layout.posOdds !== false;
  const posW = POS_W + (posUsd ? POS_USD_W : 0) + (posOdds ? POS_ODDS_W : 0);
  const posCols = { gridTemplateColumns: `1fr 44px 58px${posUsd ? ' 56px' : ''}${posOdds ? ' 52px' : ''} 48px` };
  const togglePositions = () => {
    const on = !layout.pos;
    onLayout(id, { pos: on, w: on ? layout.w + posW : Math.max(380, layout.w - posW) });
  };
  // Grow / shrink the whole panel with the column so the ladder keeps its width.
  const togglePosCol = (key: 'posUsd' | 'posOdds') => {
    const on = key === 'posUsd' ? posUsd : posOdds;
    const dw = key === 'posUsd' ? POS_USD_W : POS_ODDS_W;
    onLayout(id, { [key]: !on, w: on ? Math.max(380, layout.w - dw) : layout.w + dw });
  };

  // Everyone who has sent an order here (0 if they never traded), biggest exposure first.
  const allPositions = useMemo(() => {
    const traded = snap?.positions || [];
    const have = new Set(traded.map((p) => p.u));
    const idle: BookPosition[] = (snap?.participants || []).filter((u) => !have.has(u))
      .map((u) => ({ u, net: 0, avg: null, rpnl: 0, bot: 0, sld: 0, dpnl: null, tpnl: null }));
    const rows = [...traded, ...idle].sort((a, b) => Math.abs(b.net) - Math.abs(a.net) || (b.bot + b.sld) - (a.bot + a.sld));
    const longs = rows.reduce((t, p) => t + Math.max(0, p.net), 0);
    const shorts = rows.reduce((t, p) => t + Math.max(0, -p.net), 0);
    return { rows, longs, shorts };
  }, [snap]);

  // ── T&S grouped by aggressing order: one parent row per sweep ──
  const [openSweeps, setOpenSweeps] = useState<Record<string, boolean>>({});
  const tapeGroups = useMemo(() => {
    type G = { key: string; a: string; s: Side; t: string; q: number; notional: number; lo: number; hi: number; fills: TapeFill[] };
    const out: G[] = [];
    for (const f of snap?.fills || []) {          // newest first; a sweep's fills are contiguous
      const key = f.ao !== undefined && f.ao !== null ? `o${f.ao}` : `f${f.id}`;
      const last = out[out.length - 1];
      if (last && last.key === key) {
        last.fills.push(f); last.q += f.q; last.notional += f.p * f.q;
        last.lo = Math.min(last.lo, f.p); last.hi = Math.max(last.hi, f.p);
      } else {
        out.push({ key, a: f.a, s: f.s, t: f.t, q: f.q, notional: f.p * f.q, lo: f.p, hi: f.p, fills: [f] });
      }
    }
    for (const g of out) g.fills.reverse();       // children in execution order (first level hit first)
    return layout.tsMine
      ? out.filter((g) => g.a === meId || g.fills.some((f) => f.r === meId))
      : out;
  }, [snap, layout.tsMine, meId]);

  const toggleTape = () => {
    const turningOn = !layout.ts;
    onLayout(id, { ts: turningOn, w: turningOn ? Math.max(layout.w, layout.w + TAPE_W) : Math.max(380, layout.w - TAPE_W) });
  };

  // ── info popover ──
  const [showInfo, setShowInfo] = useState(false);

  // ── resize handle ──
  // Resize from the right edge, bottom edge or corner. The panel is sized
  // directly while dragging (no React work per pixel) and saved on release.
  const panelRef = useRef<HTMLDivElement>(null);
  const startResize = (edge: 'x' | 'y' | 'xy') => (e: React.PointerEvent) => {
    const el = panelRef.current;
    if (!el || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const handle = e.currentTarget as HTMLElement;
    const px = (node: Element, k: 'width' | 'height') => parseFloat(getComputedStyle(node)[k]);
    // Start from the size on screen, which can be smaller than the saved one.
    const sx = e.clientX, sy = e.clientY, sw = px(el, 'width'), sh = px(el, 'height');
    const maxW = el.parentElement ? Math.max(MIN_W, px(el.parentElement, 'width')) : 2600;
    let w = sw, h = sh, raf = 0;
    const paint = () => {
      raf = 0;
      if (edge !== 'y') el.style.width = `${w}px`;
      if (edge !== 'x') el.style.height = `${h}px`;
    };
    const move = (ev: PointerEvent) => {
      if (edge !== 'y') w = Math.round(clamp(sw + (ev.clientX - sx) / z, MIN_W, maxW));
      if (edge !== 'x') h = Math.round(clamp(sh + (ev.clientY - sy) / z, MIN_H, 2400));
      if (!raf) raf = requestAnimationFrame(paint);
    };
    const done = () => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('lostpointercapture', done);
      if (raf) cancelAnimationFrame(raf);
      paint();
      el.classList.remove('resizing');
      if (w !== sw || h !== sh) onLayout(id, edge === 'x' ? { w } : edge === 'y' ? { h } : { w, h });
    };
    el.classList.add('resizing');
    handle.setPointerCapture(e.pointerId);      // keeps tracking outside the window
    handle.addEventListener('pointermove', move);
    handle.addEventListener('lostpointercapture', done);
  };

  // ── drag reorder ──
  const [dropHover, setDropHover] = useState(false);

  // ── derived display bits ──
  const bbPrice = book.bb !== null ? idxToPrice(c, book.bb, dec) : null;
  const baPrice = book.ba !== null ? idxToPrice(c, book.ba, dec) : null;
  const bbQty = book.bb !== null ? book.levels.get(book.bb)?.bid ?? 0 : 0;
  const baQty = book.ba !== null ? book.levels.get(book.ba)?.ask ?? 0 : 0;
  const ltpIdx = c.last_price !== null ? priceToIdx(c, c.last_price) : null;
  // Highlight a rung only if settlement landed exactly on one (it may be between ticks).
  const settleIdx = c.settlement_price !== null && Math.abs((c.settlement_price - c.min_price) / c.tick_size - priceToIdx(c, c.settlement_price)) < 1e-9
    ? priceToIdx(c, c.settlement_price) : null;
  const creator = traders[c.created_by]?.screenname || 'bookie';
  const seeding = c.status === 'pending' && isBookie;   // bookie pre-open seeding
  const canTrade = c.status === 'open' || seeding;

  const rows = useMemo(() => {
    const out: number[] = [];
    for (let i = rungs - 1; i >= 0; i--) out.push(i);
    return out;
  }, [rungs]);

  const posNet = myPos?.net ?? 0;
  const posClass = posNet > 0 ? 'long' : posNet < 0 ? 'short' : 'flat';
  const realized: number = c.status === 'settled' && myPos && myPos.tpnl !== null
    ? myPos.tpnl
    : (myPos?.rpnl ?? 0);

  return (
    <div
      ref={panelRef}
      className={`gx-panel status-${c.status} ${layout.collapsed ? 'collapsed' : ''} ${dropHover ? 'drop-hover' : ''}`}
      style={{ width: layout.w, height: layout.collapsed ? undefined : layout.h }}
      onDragOver={(e) => { if (e.dataTransfer.types.includes('text/gsfe-panel')) { e.preventDefault(); setDropHover(true); } }}
      onDragLeave={() => setDropHover(false)}
      onDrop={(e) => { e.preventDefault(); setDropHover(false); onDropPanel(id); }}
    >
      {/* ── header strip ── */}
      <div className="gx-head">
        <span
          className="gx-grip"
          draggable
          title="Drag to reorder"
          onDragStart={(e) => { e.dataTransfer.setData('text/gsfe-panel', String(id)); e.dataTransfer.effectAllowed = 'move'; onDragStartPanel(id); }}
        >⠿</span>
        <div className="gx-vol" title="Total lots traded since inception">
          <span className="gx-k">VOL</span>
          <span className="gx-v">{c.volume.toLocaleString()}</span>
        </div>
        <div className="gx-vol gx-ltp" title="Last traded price × quantity">
          <span className="gx-k">LAST</span>
          <span className="gx-v">
            {c.last_price !== null ? fmtP(c.last_price) : '—'}
            {c.last_price !== null && c.last_qty ? <em>×{c.last_qty}</em> : null}
          </span>
        </div>
        <div className="gx-title" title={c.name}>
          <span className="gx-sym">{c.symbol}</span>
          <span className="gx-dash">-</span>
          <span className="gx-user">{meName}</span>
        </div>
        <span className={`gx-status s-${c.status}`}>{STATUS_LABEL[c.status]}</span>
        <div className="gx-head-tools">
          {pending > 0 && <span className="gx-pending" title="Orders in flight">⚡{pending}</span>}
          {latency !== null && !layout.collapsed && <span className="gx-lat" title="Last book round-trip">{latency}ms</span>}
          <button className={`gx-icon ${showInfo ? 'on' : ''}`} title="Contract specs" onClick={() => setShowInfo((v) => !v)}>i</button>
          <button className={`gx-icon gx-icon-bk ${layout.pos ? 'on' : ''}`} title="Every trader's net position" onClick={togglePositions}>POS</button>
          <button className={`gx-icon ${layout.ts ? 'on' : ''}`} title="Linked time & sales" onClick={toggleTape}>T&amp;S</button>
          <button className="gx-icon" title={layout.collapsed ? 'Expand' : 'Collapse'} onClick={() => onLayout(id, { collapsed: !layout.collapsed })}>
            {layout.collapsed ? '▸' : '▾'}
          </button>
          <button className={`gx-icon gx-reload ${refreshing ? 'spin' : ''}`} title="Reload book now" onClick={manualRefresh}>⟳</button>
        </div>
      </div>

      {showInfo && (
        <div className="gx-info">
          <div className="gx-info-name">{c.name}</div>
          {c.description && <div className="gx-info-desc">{c.description}</div>}
          <div className="gx-info-grid">
            <span>Ladder</span><b>{c.min_price.toFixed(dec)} → {c.max_price.toFixed(dec)}</b>
            <span>Tick size</span><b>{c.tick_size}</b>
            <span>Tick value</span><b>${c.tick_value} / tick / lot</b>
            <span>Rungs</span><b>{rungs}</b>
            <span>Listed by</span><b>{creator}</b>
            <span>Clock</span><b className="gx-diag" title="What this screen received for the clock">{
              `${raw.clock_ends_at ?? 'none'} · ${c.status}${'clock_ends_at' in raw ? '' : ' · NO CLOCK FIELD'}${serverNowMs() === null ? ' · not synced' : ''}`
            }</b>
            {c.settlement_price !== null && (<><span>Settled</span><b>{fmtPx(c.settlement_price, dec)}</b></>)}
          </div>
          <div className="gx-info-foot">Financially settled · price-time FIFO · zero fees</div>
        </div>
      )}

      {isBookie && (
        <div className="gx-bookie">
          <span className="gx-bookie-tag">BOOKIE</span>
          {c.status === 'pending' && <button className="gx-bk go" onClick={() => onBookie('launch', c, snap)}>▶ LAUNCH</button>}
          {c.status === 'open' && <button className="gx-bk warn" onClick={() => onBookie('halt', c, snap)}>❚❚ HALT</button>}
          {c.status === 'halted' && <button className="gx-bk go" onClick={() => onBookie('resume', c, snap)}>▶ RESUME</button>}
          {(c.status === 'open' || c.status === 'halted' || c.status === 'pending') && (
            <button className="gx-bk danger" onClick={() => onBookie('expire', c, snap)}>⏹ EXPIRE</button>
          )}
          {c.status === 'expired' && <button className="gx-bk gold" onClick={() => onBookie('settle', c, snap)}>⚖ ENTER SETTLEMENT</button>}
          {c.status === 'settled' && <span className="gx-bk-note">Final settlement {c.settlement_price !== null ? fmtPx(c.settlement_price, dec) : ''} · posted to bets</span>}
          {(c.status === 'pending' || c.status === 'open' || c.status === 'halted') && (
            <ClockControls status={c.status} running={clockRunning} onClock={(s) => onClock(c, s)} />
          )}
          <button className="gx-bk delete" onClick={() => onBookie('delete', c, snap)} title="Delete contract, positions and PnL">🗑 DELETE</button>
        </div>
      )}

      {(clockRunning || clockEnded) && clockEnds !== null && (
        <ClockBar startedMs={parseTs(raw.clock_started_at) ?? clockEnds} endsMs={clockEnds} ended={clockEnded} />
      )}

      {layout.collapsed ? (
        <div className="gx-mini">
          <span>LTP <b>{c.last_price !== null ? fmtP(c.last_price) : '—'}</b></span>
          <span className={`gx-mini-pos ${posClass}`}>POS <b>{posNet > 0 ? `+${posNet}` : posNet}</b></span>
          <span>RLZD <b className={realized > 0 ? 'pos' : realized < 0 ? 'neg' : ''}>{fmtMoney(realized)}</b></span>
          <span className="gx-mini-name">{c.name}</span>
        </div>
      ) : (
        <>
          <div className="gx-body">
            {/* ── ammo kit ── */}
            {showAmmo ? <div className="gx-ammo">
              <button className="gx-fold" title="Hide this panel (more room for the ladder)" aria-label="Hide ammo panel" onClick={() => onLayout(id, { ammo: false })}>‹</button>
              <div className={`gx-pos ${posClass}`}>
                <div className="gx-pos-k">Pos</div>
                <div className="gx-pos-v">{posNet > 0 ? `+${posNet}` : posNet}</div>
                <div className="gx-pos-avg">{posNet > 0 ? 'long' : posNet < 0 ? 'short' : 'flat'}</div>
              </div>

              <label className="gx-clip-in l">
                <span>L</span>
                <input
                  type="number" min={0} value={leftQty}
                  onChange={(e) => setLeftQty(Math.max(0, Math.floor(Number(e.target.value) || 0)))}
                />
              </label>
              <label className="gx-clip-in r">
                <span>R</span>
                <input
                  type="number" min={0} value={rightQty}
                  onChange={(e) => setRightQty(Math.max(0, Math.floor(Number(e.target.value) || 0)))}
                />
              </label>

              <div className="gx-clips" title="Left-click adds to L · Right-click adds to R">
                {CLIPS.map((q) => (
                  <button
                    key={q}
                    className="gx-clip"
                    onClick={() => setLeftQty((v) => v + q)}
                    onContextMenu={(e) => { e.preventDefault(); setRightQty((v) => v + q); }}
                  >{q}</button>
                ))}
              </div>
              <div className="gx-clip-hint">L-clk → L · R-clk → R</div>

              <button className="gx-clear" onClick={() => { setLeftQty(0); setRightQty(0); }}>CLEAR</button>

              <div className="gx-mode">
                <button className={mode === 'LMT' ? 'on' : ''} onClick={() => setMode('LMT')}>LMT</button>
                <button className={`mkt ${mode === 'MKT' ? 'on' : ''}`} onClick={() => setMode('MKT')}>MKT</button>
              </div>

              <button className="gx-cxl" disabled={myWorking === 0} onClick={() => cancelAt(null)} title="Cancel all my working orders on this book">
                CXL ALL{myWorking > 0 ? ` (${myWorking})` : ''}
              </button>

              <div className="gx-ammo-spacer" />

              <div className={`gx-avg ${posClass}`} title="Average entry price of your open position">
                <div className="gx-avg-k">Avg Entry</div>
                <div className="gx-avg-v">
                  {myPos && myPos.net !== 0 && myPos.avg !== null
                    ? <>{fmtAvg(myPos.avg)}<em>{myPos.net > 0 ? ' L' : ' S'}{Math.abs(myPos.net)}</em></>
                    : '—'}
                </div>
              </div>
              <div className={`gx-rpnl ${realized > 0 ? 'pos' : realized < 0 ? 'neg' : ''}`}>
                <div className="gx-rpnl-k">{c.status === 'settled' ? 'Final PnL' : 'Realized PnL'}</div>
                <div className="gx-rpnl-v">{fmtMoney(realized)}</div>
              </div>
            </div> : (
              <button className="gx-unfold" title="Show the ammo panel" aria-label="Show ammo panel" onClick={() => onLayout(id, { ammo: true })}>›</button>
            )}

            {/* ── ladder ── */}
            <div className={`gx-ladder-wrap ${mode === 'MKT' ? 'mkt-mode' : ''} ${canTrade ? '' : 'locked'}`} style={{ '--gx-cols': ladderCols } as React.CSSProperties}>
              {prediction && (
                <div className="gx-bar">
                  <span className="gx-tape-filter" title="Show prices as cents or odds for buying YES">
                    {PX_VIEWS.map(([v, label]) => (
                      <button key={v} className={pxView === v ? 'on' : ''} onClick={() => onLayout(id, { pxView: v })}>{label}</button>
                    ))}
                  </span>
                </div>
              )}
              {/* with the ammo panel hidden, keep what your clicks will do in sight */}
              {!showAmmo && (
                <div className="gx-ammo-mini">
                  <span title="Left-click size">L <b>{leftQty}</b></span>
                  <span title="Right-click size">R <b>{rightQty}</b></span>
                  <button className={mode === 'MKT' ? 'mkt' : ''} title="Switch order type" onClick={() => setMode(mode === 'LMT' ? 'MKT' : 'LMT')}>{mode}</button>
                  <span className={`gx-mini-pos ${posClass}`}>POS <b>{posNet > 0 ? `+${posNet}` : posNet}</b></span>
                  <span>RLZD <b className={realized > 0 ? 'pos' : realized < 0 ? 'neg' : ''}>{fmtMoney(realized)}</b></span>
                </div>
              )}
              <div className="gx-lhead">
                <span>Wrk</span>
                {showLiq && <span title="Dollars resting on the bid: qty × price">B_LIQ</span>}
                <span>Bids</span><span>Price</span><span>Asks</span>
                {showLiq && <span title="Dollars resting on the ask: qty × price">A_LIQ</span>}
                <span className="gx-lhead-rest">Resting <em>ctrl+scroll zoom</em></span>
              </div>
              <div
                className="gx-ladder"
                ref={scrollRef}
                onMouseDown={onLadderMouseDown}
                onAuxClick={(e) => e.preventDefault()}
              >
                {rows.map((i) => {
                  const L = book.levels.get(i);
                  const price = idxToPrice(c, i, dec);
                  const cls = [
                    'gx-row',
                    i === book.bb ? 'bb' : '',
                    i === book.ba ? 'ba' : '',
                    i === ltpIdx ? 'ltp' : '',
                    i === settleIdx ? 'settle' : '',
                    book.bb !== null && book.ba !== null && i < book.ba && i > book.bb ? 'spread' : '',
                  ].join(' ');
                  return (
                    <div className={cls} key={i} style={{ height: ROW_H }}>
                      <div
                        className="gx-c gx-wrk"
                        title={L?.my ? 'Click to cancel my orders at this level' : undefined}
                        onClick={() => { if (L?.my) cancelAt(price); }}
                        onContextMenu={(e) => { e.preventDefault(); if (L?.my) cancelAt(price); }}
                      >
                        {L?.my ? <span className={`gx-wrk-box ${L.mySide === 'B' ? 'b' : 's'}`}>{L.my}</span> : null}
                      </div>
                      {showLiq && <div className="gx-c gx-liq b" title={sizeTip(L?.bid, price, 'S')}>{liq(L?.bid, price)}</div>}
                      <div
                        className={`gx-c gx-bid ${L?.bid ? 'on' : ''}`}
                        title={sizeTip(L?.bid, price, 'S')}
                        onClick={() => send('B', 'L', i)}
                        onContextMenu={(e) => { e.preventDefault(); send('B', 'R', i); }}
                      >{L?.bid || ''}</div>
                      <div
                        className="gx-c gx-px"
                        title={prediction ? PX_VIEWS.map(([v]) => fmtPrediction(price, v, dec)).join('  ·  ') : undefined}
                        onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); setCtx({ x: e.clientX / z, y: e.clientY / z }); }}
                      >{fmtP(price)}</div>
                      <div
                        className={`gx-c gx-ask ${L?.ask ? 'on' : ''}`}
                        title={sizeTip(L?.ask, price, 'B')}
                        onClick={() => send('S', 'L', i)}
                        onContextMenu={(e) => { e.preventDefault(); send('S', 'R', i); }}
                      >{L?.ask || ''}</div>
                      {showLiq && <div className="gx-c gx-liq a" title={sizeTip(L?.ask, price, 'B')}>{liq(L?.ask, price)}</div>}
                      <div className="gx-c gx-rest">
                        {L?.q.map((o) => (
                          <span
                            key={o.id}
                            className={`gx-chip ${o.s === 'B' ? 'b' : 's'} ${o.u === meId ? 'mine' : ''} ${o.st === 'frozen' ? 'frozen' : ''} ${o.pending ? 'pending' : ''}`}
                            style={{ width: Math.max(34, Math.round(o.q * layout.zoom) + 22) }}
                            title={`${traders[o.u]?.screenname || 'unknown'} · ${o.q} lot${o.q === 1 ? '' : 's'} · #${o.id}${o.st === 'frozen' ? ' · FROZEN' : ''}${o.u === meId && o.st === 'working' && !o.pending ? ' · click = pull · middle-click = modify' : ''}`}
                            onClick={o.u === meId && o.st === 'working' && !o.pending ? (e) => { e.stopPropagation(); cancelOrder(o); } : undefined}
                            onMouseDown={o.u === meId && o.st === 'working' && !o.pending ? (e) => {
                              if (e.button !== 1) return;
                              e.preventDefault();
                              e.stopPropagation();          // don't re-centre the ladder
                              setMod({ o, x: e.clientX / z, y: e.clientY / z, qty: String(Math.max(1, o.q - 1)) });
                            } : undefined}
                            onAuxClick={(e) => e.preventDefault()}
                          >
                            <Avatar uid={o.u} traders={traders} size={15} />
                            <span className="gx-chip-q">{o.q}</span>
                          </span>
                        ))}
                      </div>
                    </div>
                  );
                })}
              </div>
              {!canTrade && (
                <div className={`gx-lock-banner s-${c.status}`}>
                  {c.status === 'pending' && 'PRE-OPEN · waiting for the bookie to launch'}
                  {c.status === 'halted' && `${clockEnded ? 'CLOCK ENDED' : 'TRADING HALTED'} · you can still cancel resting orders`}
                  {c.status === 'expired' && 'EXPIRED · book frozen · awaiting settlement'}
                  {c.status === 'settled' && `SETTLED @ ${c.settlement_price !== null ? fmtPx(c.settlement_price, dec) : '—'}`}
                </div>
              )}
              {seeding && (
                <div className="gx-lock-banner s-seed">PRE-OPEN SEEDING · bookie only · non-crossing limits</div>
              )}
              {loadErr && <div className="gx-err">⚠ {loadErr}</div>}
            </div>

            {/* ── everyone's positions (attached) ── */}
            {layout.pos && (
              <div className="gx-tape gx-allpos" style={{ width: posW }}>
                <div className="gx-tape-head">
                  <span>POSITIONS · {allPositions.rows.length} traders</span>
                  {prediction && (
                    <span className="gx-tape-filter">
                      <button className={posUsd ? 'on' : ''} title="Show dollars at stake" onClick={() => togglePosCol('posUsd')}>$</button>
                      <button className={posOdds ? 'on' : ''} title="Show average price as American odds" onClick={() => togglePosCol('posOdds')}>ODDS</button>
                    </span>
                  )}
                  <button className="gx-icon sm" onClick={togglePositions} title="Detach">✕</button>
                </div>
                <div className="gx-ap-cols" style={posCols}>
                  <span>Trader</span><span>Net</span><span>Avg</span>
                  {posUsd && <span title="Most they can lose: YES risks the price, NO risks 100 − price">$ Stake</span>}
                  {posOdds && <span title="Odds of the bet they hold. Shorts show the NO side">Odds</span>}
                  <span>Traded</span>
                </div>
                <div className="gx-tape-body">
                  {allPositions.rows.length === 0 && <div className="gx-tape-empty">Nobody has placed an order yet</div>}
                  {allPositions.rows.map((p) => {
                    const st = prediction && p.net !== 0 && p.avg !== null ? predictionStake(p.net, p.avg) : null;
                    return (
                    <div key={p.u} style={posCols} className={`gx-ap-row ${p.u === meId ? 'me' : ''} ${p.net === 0 ? 'flat' : ''}`}>
                      <span className="gx-ap-who"><Avatar uid={p.u} traders={traders} size={16} />{traders[p.u]?.screenname || p.u.slice(0, 8)}</span>
                      <span className="gx-ap-net">{p.net > 0 ? `+${p.net}` : p.net}</span>
                      <span className="gx-ap-avg">{p.net === 0 || p.avg === null ? '—' : prediction ? fmtPrediction(p.avg, 'cents', dec + 2) : fmtAvg(p.avg)}</span>
                      {posUsd && <span className="gx-ap-avg">{st ? fmtUsdShort(st.usd) : '$0'}</span>}
                      {posOdds && <span className="gx-ap-avg">{st ? st.odds : '—'}</span>}
                      <span className="gx-ap-vol">{(p.bot + p.sld).toLocaleString()}</span>
                    </div>
                    );
                  })}
                </div>
                <div className="gx-ap-foot">
                  <span>Open interest <b>{allPositions.longs}</b></span>
                  <span className={allPositions.longs === allPositions.shorts ? 'ok' : 'bad'}>
                    L {allPositions.longs} / S {allPositions.shorts}
                  </span>
                </div>
              </div>
            )}

            {/* ── linked time & sales (attached, not floating) ── */}
            {layout.ts && (
              <div className="gx-tape" style={{ width: TAPE_W }}>
                <div className="gx-tape-head">
                  <span>TIME &amp; SALES</span>
                  <span className="gx-tape-filter">
                    <button className={!layout.tsMine ? 'on' : ''} onClick={() => onLayout(id, { tsMine: false })}>ALL</button>
                    <button className={layout.tsMine ? 'on' : ''} onClick={() => onLayout(id, { tsMine: true })}>MINE</button>
                  </span>
                  <button className="gx-icon sm" onClick={toggleTape} title="Detach">✕</button>
                </div>
                <div className="gx-tape-cols">
                  <span>Aggr</span><span>Time</span><span>Rest</span><span>Px</span><span>Qty</span>
                </div>
                <div className="gx-tape-body">
                  {tapeGroups.length === 0 && <div className="gx-tape-empty">{layout.tsMine ? 'You have no trades yet' : 'No trades yet'}</div>}
                  {tapeGroups.map((g) => {
                    const multi = g.fills.length > 1;
                    const open = !!openSweeps[g.key];
                    const resters = Array.from(new Set(g.fills.map((f) => f.r)));
                    const vwap = g.notional / g.q;
                    return (
                      <React.Fragment key={g.key}>
                        <div
                          className={`gx-tape-row ${g.s === 'B' ? 'b' : 's'} ${multi ? 'multi' : ''} ${open ? 'open' : ''}`}
                          onClick={multi ? () => setOpenSweeps((m) => ({ ...m, [g.key]: !m[g.key] })) : undefined}
                          title={`${traders[g.a]?.screenname || '?'} ${g.s === 'B' ? 'lifted' : 'hit'} ${resters.map((u) => traders[u]?.screenname || '?').join(', ')}${multi ? ` · ${g.fills.length} resting orders · click to ${open ? 'collapse' : 'expand'}` : ''}`}
                        >
                          <Avatar uid={g.a} traders={traders} size={16} />
                          <span className="gx-tape-t">{fmtTime(g.t)}</span>
                          <span className="gx-tape-stack">
                            {resters.slice(0, 3).map((u, k) => (
                              <span key={u} className="gx-stack-av" style={{ zIndex: 5 - k }}><Avatar uid={u} traders={traders} size={16} /></span>
                            ))}
                            {resters.length > 3 && <span className="gx-stack-more">+{resters.length - 3}</span>}
                          </span>
                          <span className="gx-tape-p" title={g.lo !== g.hi ? `swept ${fmtP(g.lo)}–${fmtP(g.hi)} · VWAP ${fmtAvg(vwap)}` : undefined}>
                            {g.lo === g.hi ? fmtP(g.lo) : <>{fmtP(g.s === 'B' ? g.hi : g.lo)}<i>*</i></>}
                          </span>
                          <span className="gx-tape-q">{g.q}{multi && <i className="gx-caret">{open ? '▾' : '▸'}</i>}</span>
                        </div>
                        {multi && open && g.fills.map((f) => (
                          <div key={f.id} className={`gx-tape-child ${g.s === 'B' ? 'b' : 's'} ${f.r === meId ? 'me' : ''}`}>
                            <span className="gx-child-tree">└</span>
                            <span className="gx-child-who"><Avatar uid={f.r} traders={traders} size={14} />{traders[f.r]?.screenname || '?'}</span>
                            <span className="gx-child-ord">{f.ro ? `#${f.ro}` : ''}</span>
                            <span className="gx-tape-p">{fmtP(f.p)}</span>
                            <span className="gx-tape-q">{f.q}</span>
                          </div>
                        ))}
                      </React.Fragment>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          {/* ── bottom strip: BID @ ASK ── */}
          <div className="gx-foot">
            <span className="gx-foot-bid">{bbPrice !== null ? <>{fmtP(bbPrice)} <em>×{bbQty}</em></> : '—'}</span>
            <span className="gx-foot-at">@</span>
            <span className="gx-foot-ask">{baPrice !== null ? <>{fmtP(baPrice)} <em>×{baQty}</em></> : '—'}</span>
            <span className="gx-foot-sep" />
            <span className="gx-foot-ltp">LTP {c.last_price !== null ? <b>{fmtP(c.last_price)}{c.last_qty ? <em> ×{c.last_qty}</em> : null}</b> : '—'}</span>
            {bbPrice !== null && baPrice !== null && (
              <span className="gx-foot-spr">{Math.round((baPrice - bbPrice) / c.tick_size)}t spread</span>
            )}
            <span className="gx-foot-mode">{mode}</span>
          </div>
          <div className="gx-edge x" onPointerDown={startResize('x')} title="Drag to widen" />
          <div className="gx-edge y" onPointerDown={startResize('y')} title="Drag to make taller" />
          <div className="gx-resize" onPointerDown={startResize('xy')} title="Drag to resize" />
        </>
      )}

      {mod && (
        <div className="gx-mod" style={{ left: mod.x, top: mod.y }} onMouseDown={(e) => e.stopPropagation()}>
          <div className="gx-mod-head">
            <Avatar uid={meId} traders={traders} size={16} />
            <span className={mod.o.s === 'B' ? 'b' : 's'}>{mod.o.s === 'B' ? 'BID' : 'OFFER'} {mod.o.q} @ {fmtP(mod.o.p)}</span>
            <em>#{mod.o.id}</em>
          </div>
          <label className="gx-mod-row">
            <span>New size</span>
            <input
              type="number" min={1} max={mod.o.q - 1} autoFocus value={mod.qty}
              onChange={(e) => setMod((m) => (m ? { ...m, qty: e.target.value } : m))}
              onKeyDown={(e) => { if (e.key === 'Enter') reduceOrder(mod.o, Number(mod.qty)); }}
            />
          </label>
          <div className="gx-mod-hint">Reducing keeps your place in the queue</div>
          <div className="gx-mod-actions">
            <button className="reduce" disabled={mod.o.q <= 1} onClick={() => reduceOrder(mod.o, Number(mod.qty))}>REDUCE</button>
            <button className="cancel" onClick={() => { const o = mod.o; setMod(null); cancelOrder(o); }}>CANCEL ORDER</button>
          </div>
        </div>
      )}

      {ctx && (
        <div className="gx-ctx" style={{ left: ctx.x, top: ctx.y }} onMouseDown={(e) => e.stopPropagation()}>
          <button onClick={() => { toggleTape(); setCtx(null); }}>
            {layout.ts ? '✕ Remove linked Time & Sales' : '＋ Add linked Time & Sales'}
          </button>
          <button onClick={() => { recentre(); setCtx(null); }}>⊕ Re-centre (middle click)</button>
          {myWorking > 0 && <button onClick={() => { cancelAt(null); setCtx(null); }}>✕ Cancel all my orders</button>}
        </div>
      )}
    </div>
  );
}

export default React.memo(OrderBookPanel);
