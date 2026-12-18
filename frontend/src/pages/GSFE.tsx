// GSFE — Good Shepherd Futures Exchange
// Consumer-facing central limit order book for bookie-listed, financially
// settled futures. Price-time FIFO, LMT + MKT only, zero fees.
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import supabase from '../lib/supabaseClient';
import { useAuthStore } from '../lib/state/authStore';
import {
  BookPosition, BookSnapshot, GsfeContract, MyPositionRow, Trader,
  PREDICTION_SPEC, fmtMoney, fmtPx, gsfeBook, gsfeCreateContract, gsfeDeleteContract, gsfeListContracts, gsfeMyPositions,
  gsfeClockTick, gsfeServerNow, gsfeSetStatus, gsfeSettle, gsfeStartClock, gsfeStopClock, gsfeTraders, ladderMeta, normContract, pnlDollars,
} from '../lib/gsfe';
import { atRemaining, fmtClock, parseTs, startClockSync, whenClockEnds } from '../lib/gsfeClock';
import OrderBookPanel, { Avatar, BookieAction, FlashKind, PanelLayout } from '../components/GSFE/OrderBookPanel';
import PnlHistory from '../components/GSFE/PnlHistory';
import { gsfeAudio, gsfeAudioReady, onGsfeAudioChange, gsfeSoundOn, setGsfeSoundOn, soundAggress, soundHaltBell, soundLaunch } from '../lib/gsfeSounds';
import { armClockVoice } from '../lib/gsfeVoice';
import './GSFE.css';

type SortMode = 'custom' | 'created' | 'name' | 'symbol' | 'status';

interface Layout {
  order: number[];
  panels: Record<string, PanelLayout>;
  sort: SortMode;
  showSettled: boolean;
}

// Shown in the masthead so you can tell who is on the latest code.
const GSFE_BUILD = 'v6 · clock';

const DEFAULT_PANEL: PanelLayout = { w: 600, h: 610, collapsed: false, ts: false, pos: false, zoom: 6 };
const DEFAULT_LAYOUT: Layout = { order: [], panels: {}, sort: 'created', showSettled: false };
const STATUS_RANK: Record<string, number> = { open: 0, halted: 1, pending: 2, expired: 3, settled: 4 };

interface Flash { id: number; msg: string; kind: FlashKind }

function loadLayout(key: string): Layout {
  try {
    const raw = localStorage.getItem(key);
    if (raw) {
      const parsed = { ...DEFAULT_LAYOUT, ...JSON.parse(raw) } as Layout;
      const panels: Record<string, PanelLayout> = {};
      for (const [k, v] of Object.entries(parsed.panels || {})) panels[k] = { ...DEFAULT_PANEL, ...(v as PanelLayout) };
      return { ...parsed, panels };
    }
  } catch { /* ignore */ }
  return DEFAULT_LAYOUT;
}

export default function GSFE() {
  const user = useAuthStore((s) => s.user);
  const meId = user?.user_id || '';
  const meName = user?.username || user?.screen_name || user?.email || 'trader';
  const isBookie = (user?.role || '').toUpperCase() === 'BOOKIE';

  const [contracts, setContracts] = useState<GsfeContract[]>([]);
  const [traders, setTraders] = useState<Record<string, Trader>>({});
  const [myPositions, setMyPositions] = useState<MyPositionRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [fatal, setFatal] = useState<string | null>(null);
  const [rt, setRt] = useState<string>('CONNECTING');
  const [tab, setTab] = useState<'trade' | 'history'>('trade');
  const [soundOn, setSoundOn] = useState(gsfeSoundOn());

  // ── layout (persisted per user) ──
  const layoutKey = `gsfe_layout_v1_${meId || 'anon'}`;
  const [layout, setLayout] = useState<Layout>(() => loadLayout(layoutKey));
  useEffect(() => { setLayout(loadLayout(layoutKey)); }, [layoutKey]);
  useEffect(() => {
    const t = setTimeout(() => {
      try { localStorage.setItem(layoutKey, JSON.stringify(layout)); } catch { /* ignore */ }
    }, 300);
    return () => clearTimeout(t);
  }, [layout, layoutKey]);

  const onLayout = useCallback((id: number, patch: Partial<PanelLayout>) => {
    setLayout((l) => ({
      ...l,
      panels: { ...l.panels, [id]: { ...DEFAULT_PANEL, ...(l.panels[id] || {}), ...patch } },
    }));
  }, []);

  // ── flashes (rendered inside the page so they survive fullscreen) ──
  const [flashes, setFlashes] = useState<Flash[]>([]);
  const flashId = useRef(0);
  const flash = useCallback((msg: string, kind: FlashKind = 'info') => {
    const id = ++flashId.current;
    setFlashes((f) => [...f.slice(-5), { id, msg, kind }]);
    setTimeout(() => setFlashes((f) => f.filter((x) => x.id !== id)), kind === 'err' || kind === 'warn' ? 5000 : 3200);
  }, []);

  // ── data loading ──
  const mergeContracts = useCallback((rows: GsfeContract[]) => {
    setContracts((prev) => {
      const prevById = new Map(prev.map((c) => [c.contract_id, c]));
      return rows.map((r) => {
        const p = prevById.get(r.contract_id);
        return p && p.seq > r.seq ? p : r;
      });
    });
  }, []);

  const refreshContracts = useCallback(async () => {
    try { mergeContracts(await gsfeListContracts()); } catch { /* transient */ }
  }, [mergeContracts]);

  const refreshPositions = useCallback(async () => {
    if (!meId) return;
    try { setMyPositions(await gsfeMyPositions(meId)); } catch { /* transient */ }
  }, [meId]);

  const posTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const schedulePositions = useCallback(() => {
    if (posTimer.current) return;
    posTimer.current = setTimeout(() => { posTimer.current = null; refreshPositions(); }, 250);
  }, [refreshPositions]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [cs, ts] = await Promise.all([gsfeListContracts(), gsfeTraders()]);
        if (cancelled) return;
        setContracts(cs);
        const map: Record<string, Trader> = {};
        for (const t of ts) map[t.user_id] = t;
        setTraders(map);
        await refreshPositions();
      } catch (e: any) {
        if (!cancelled) setFatal(e?.message || 'Could not reach GSFE. Has create_gsfe.sql been run?');
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [refreshPositions]);

  // ── realtime: one channel for every book (tiny contract rows, seq bumps) ──
  useEffect(() => {
    const ch = supabase
      .channel('gsfe-contracts')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'gsfe_contracts' }, (payload: any) => {
        if (payload.eventType === 'DELETE') {
          const cid = payload.old?.contract_id;
          setContracts((cs) => cs.filter((c) => c.contract_id !== cid));
        } else if (payload.new) {
          const row = normContract(payload.new);
          // Realtime can keep sending the old column list after a schema
          // change. If the clock is missing, keep what we had and fetch the real row.
          const noClock = !('clock_ends_at' in payload.new);
          if (noClock) refreshContracts();
          setContracts((cs) => {
            const i = cs.findIndex((c) => c.contract_id === row.contract_id);
            if (i < 0) return [...cs, row];
            if (cs[i].seq > row.seq) return cs;
            const copy = cs.slice();
            copy[i] = noClock ? { ...row, clock_started_at: cs[i].clock_started_at, clock_ends_at: cs[i].clock_ends_at } : row;
            return copy;
          });
        }
        schedulePositions();
      })
      .subscribe((status) => setRt(status));
    return () => { supabase.removeChannel(ch); };
  }, [schedulePositions, refreshContracts]);

  // Safety net: fast polling if realtime is down, slow resync if it is up.
  useEffect(() => {
    const ms = rt === 'SUBSCRIBED' ? 5000 : 2000;
    const t = setInterval(() => { refreshContracts(); refreshPositions(); }, ms);
    return () => clearInterval(t);
  }, [rt, refreshContracts, refreshPositions]);

  // ── synced clocks: shared time base, and recording the halt at zero ──
  useEffect(() => startClockSync(gsfeServerNow), []);
  const clockKey = contracts
    .filter((c) => c.status === 'open' && c.clock_ends_at)
    .map((c) => `${c.contract_id}|${c.clock_ends_at}`).join(',');
  // Clocks whose closing bell already rang here, so the status change that
  // follows doesn't ring it a second time.
  const belled = useRef(new Set<string>());
  useEffect(() => {
    if (!clockKey) return;
    const stops = clockKey.split(',').flatMap((k) => {
      const [cid, ends] = k.split('|');
      const endsMs = parseTs(ends) ?? 0;
      return [
        whenClockEnds(endsMs, async () => { await gsfeClockTick(Number(cid)); await refreshContracts(); }),
        // ring on the synced zero, the same instant on every screen
        atRemaining(endsMs, 0, () => { belled.current.add(`${cid}|${ends}`); soundHaltBell(); }),
      ];
    });
    return () => stops.forEach((stop) => stop());
  }, [clockKey, refreshContracts]);

  // AI voice at 30 seconds left, played at the same instant for everyone.
  const voiceKey = contracts
    .filter((c) => c.status === 'open' && c.clock_ends_at && c.clock_started_at)
    .map((c) => `${c.contract_id}|${c.clock_started_at}|${c.clock_ends_at}`).join(',');
  const contractsRef = useRef(contracts);
  contractsRef.current = contracts;
  useEffect(() => {
    if (!voiceKey) return;
    const stops = voiceKey.split(',').map((k) => {
      const [cid, started, ends] = k.split('|');
      const name = contractsRef.current.find((c) => c.contract_id === Number(cid))?.name || 'this market';
      return armClockVoice(Number(cid), name, parseTs(started) ?? 0, parseTs(ends) ?? 0);
    });
    return () => stops.forEach((stop) => stop());
  }, [voiceKey]);

  // Opening bell the first time a market goes live; closing bell on any halt.
  const lastStatus = useRef<Record<number, string>>({});
  useEffect(() => {
    for (const c of contracts) {
      const was = lastStatus.current[c.contract_id];
      if (was === 'pending' && c.status === 'open') {
        soundLaunch();
        flash(`${c.symbol} IS LIVE · trading open`, 'ok');
      }
      if (was === 'open' && c.status === 'halted' && !belled.current.has(`${c.contract_id}|${c.clock_ends_at}`)) {
        soundHaltBell();      // a manual halt (a clock halt already rang at zero)
      }
      lastStatus.current[c.contract_id] = c.status;
    }
  }, [contracts, flash]);

  // Browsers keep audio locked until the first click or key press on the page.
  // Until then the masthead shows a button asking for that click.
  const [audioReady, setAudioReady] = useState(gsfeAudioReady);
  useEffect(() => {
    const sync = () => setAudioReady(gsfeAudioReady());
    const unlock = () => { gsfeAudio()?.resume().then(sync, sync); };
    const off = onGsfeAudioChange(sync);
    window.addEventListener('pointerdown', unlock);
    window.addEventListener('keydown', unlock);
    sync();
    return () => { off(); window.removeEventListener('pointerdown', unlock); window.removeEventListener('keydown', unlock); };
  }, []);

  // ── ordering ──
  const visible = useMemo(() => {
    const list = contracts.filter((c) => layout.showSettled || c.status !== 'settled');
    const byCreated = (a: GsfeContract, b: GsfeContract) => a.created_at.localeCompare(b.created_at) || a.contract_id - b.contract_id;
    switch (layout.sort) {
      case 'name': return list.sort((a, b) => a.name.localeCompare(b.name));
      case 'symbol': return list.sort((a, b) => a.symbol.localeCompare(b.symbol));
      case 'status': return list.sort((a, b) => (STATUS_RANK[a.status] - STATUS_RANK[b.status]) || byCreated(a, b));
      case 'custom': {
        const rank = new Map(layout.order.map((id, i) => [id, i]));
        return list.sort((a, b) => ((rank.get(a.contract_id) ?? 1e9) - (rank.get(b.contract_id) ?? 1e9)) || byCreated(a, b));
      }
      default: return list.sort(byCreated);
    }
  }, [contracts, layout.sort, layout.order, layout.showSettled]);

  const visibleIdsRef = useRef<number[]>([]);
  visibleIdsRef.current = visible.map((c) => c.contract_id);
  const dragId = useRef<number | null>(null);
  const onDragStartPanel = useCallback((id: number) => { dragId.current = id; }, []);
  const onDropPanel = useCallback((targetId: number) => {
    const from = dragId.current;
    dragId.current = null;
    if (from === null || from === targetId) return;
    const ids = visibleIdsRef.current.filter((x) => x !== from);
    const at = ids.indexOf(targetId);
    ids.splice(at < 0 ? ids.length : at, 0, from);
    setLayout((l) => ({ ...l, sort: 'custom', order: [...ids, ...l.order.filter((x) => !ids.includes(x))] }));
  }, []);

  const setAllCollapsed = (collapsed: boolean) => {
    setLayout((l) => {
      const panels = { ...l.panels };
      for (const c of visible) panels[c.contract_id] = { ...DEFAULT_PANEL, ...(panels[c.contract_id] || {}), collapsed };
      return { ...l, panels };
    });
  };

  // ── ribbon metrics ──
  const contractById = useMemo(() => new Map(contracts.map((c) => [c.contract_id, c])), [contracts]);
  const posByContract = useMemo(() => {
    const m: Record<number, MyPositionRow> = {};
    for (const p of myPositions) m[p.contract_id] = p;
    return m;
  }, [myPositions]);

  const ribbon = useMemo(() => {
    let realized = 0, openBooks = 0, myVol = 0;
    for (const p of myPositions) {
      const c = contractById.get(p.contract_id);
      if (!c) continue;
      myVol += p.bought_qty + p.sold_qty;
      if (c.status === 'settled' && p.total_pnl !== null) {
        realized += p.total_pnl;
      } else {
        realized += p.realized_pnl;
        if (p.net_qty !== 0) openBooks += 1;
      }
    }
    const exVol = contracts.reduce((s, c) => s + c.volume, 0);
    const live = contracts.filter((c) => c.status === 'open').length;
    const awaiting = contracts.filter((c) => c.status === 'expired').length;
    const pending = contracts.filter((c) => c.status === 'pending').length;
    return { realized, openBooks, myVol, exVol, live, awaiting, pending };
  }, [myPositions, contractById, contracts]);

  // History reloads whenever the set of settled contracts changes.
  const settledKey = useMemo(
    () => contracts.filter((c) => c.status === 'settled').map((c) => c.contract_id).join(','),
    [contracts],
  );
  const settledCount = useMemo(() => contracts.filter((c) => c.status === 'settled').length, [contracts]);

  // ── trade mode (true fullscreen + no GSIS chrome) ──
  const rootRef = useRef<HTMLDivElement>(null);
  const [tradeMode, setTradeMode] = useState(false);
  const enterTradeMode = async () => {
    setTradeMode(true);
    try { await rootRef.current?.requestFullscreen?.(); } catch { /* overlay still hides chrome */ }
  };
  const exitTradeMode = async () => {
    setTradeMode(false);
    if (document.fullscreenElement) { try { await document.exitFullscreen(); } catch { /* ignore */ } }
  };
  useEffect(() => {
    const onFs = () => { if (!document.fullscreenElement) setTradeMode(false); };
    document.addEventListener('fullscreenchange', onFs);
    return () => document.removeEventListener('fullscreenchange', onFs);
  }, []);
  // ── UI scale: auto-fits big monitors, manual override remembered ──
  const [scalePref, setScalePref] = useState<'auto' | number>(() => {
    try { const v = localStorage.getItem('gsfe_ui_scale'); return v && v !== 'auto' ? Number(v) || 'auto' : 'auto'; } catch { return 'auto'; }
  });
  const [vw, setVw] = useState(() => window.innerWidth);
  useEffect(() => {
    const onR = () => setVw(window.innerWidth);
    window.addEventListener('resize', onR);
    return () => window.removeEventListener('resize', onR);
  }, []);
  // Laptop (~1536 CSS px wide) = 1.0; a 2560-wide 32" monitor ≈ 1.65.
  const autoScale = Math.round(Math.min(1.8, Math.max(1, vw / 1536)) * 20) / 20;
  const uiScale = scalePref === 'auto' ? autoScale : scalePref;
  const setScale = (v: 'auto' | number) => {
    const nv = v === 'auto' ? 'auto' : Math.round(Math.min(2.2, Math.max(0.75, v)) * 20) / 20;
    setScalePref(nv);
    try { localStorage.setItem('gsfe_ui_scale', String(nv)); } catch { /* ignore */ }
  };
  useEffect(() => {
    document.body.classList.add('gsfe-page');
    return () => document.body.classList.remove('gsfe-page');
  }, []);

  useEffect(() => {
    document.body.classList.toggle('gsfe-trade-mode-on', tradeMode);
    return () => document.body.classList.remove('gsfe-trade-mode-on');
  }, [tradeMode]);

  // ── bookie actions ──
  const [showCreate, setShowCreate] = useState(false);
  const [confirm, setConfirm] = useState<null | { title: string; body: React.ReactNode; cta: string; danger?: boolean; run: () => Promise<void> }>(null);
  const [settleFor, setSettleFor] = useState<GsfeContract | null>(null);

  const doStatus = useCallback(async (c: GsfeContract, action: 'launch' | 'halt' | 'resume' | 'expire') => {
    try {
      await gsfeSetStatus(c.contract_id, action);
      const msg = { launch: 'LAUNCHED · trading open', halt: 'HALTED', resume: 'RESUMED · trading open', expire: 'EXPIRED · book frozen' }[action];
      flash(`${c.symbol} ${msg}`, action === 'halt' || action === 'expire' ? 'warn' : 'ok');
      refreshContracts();
    } catch (e: any) {
      flash(`${c.symbol} · ${e?.message || 'failed'}`, 'err');
    }
  }, [flash, refreshContracts]);

  const onClock = useCallback(async (c: GsfeContract, seconds: number | null) => {
    try {
      if (seconds === null) await gsfeStopClock(c.contract_id);
      else await gsfeStartClock(c.contract_id, seconds);
      flash(`${c.symbol} · ${seconds === null ? 'clock stopped, trading still open' : `clock started · ${fmtClock(seconds)}`}`, 'ok');
    } catch (e: any) {
      flash(`${c.symbol} · ${e?.message || 'clock failed'}`, 'err');
    }
    await refreshContracts();
  }, [flash, refreshContracts]);

  const onBookie = useCallback((action: BookieAction, c: GsfeContract, _snap: BookSnapshot | null) => {
    if (action === 'expire') {
      setConfirm({
        title: `Expire ${c.symbol}?`,
        body: (
          <>
            <p>This is <b>permanent</b>. Trading stops for good, every resting order is frozen, and all open positions go to delivery.</p>
            <p>You will enter the settlement price next (now or later).</p>
          </>
        ),
        cta: 'EXPIRE CONTRACT',
        danger: true,
        run: async () => { await doStatus(c, 'expire'); setSettleFor({ ...c, status: 'expired' }); },
      });
    } else if (action === 'delete') {
      setConfirm({
        title: `Delete ${c.symbol}?`,
        body: (
          <>
            <p>Permanently deletes <b>{c.symbol}</b> ({c.name}) and everything in it: the book, the whole trade tape, every open position and <b>all realized PnL</b> on this contract.</p>
            {c.status === 'settled'
              ? <p>It is already <b>SETTLED</b>, so its <code>Futures</code> rows in the bets table are deleted too and it drops off every leaderboard.</p>
              : <p>Nothing has been posted to the bets table yet, so nobody is credited or debited.</p>}
            <p>This cannot be undone.</p>
          </>
        ),
        cta: 'DELETE CONTRACT',
        danger: true,
        run: async () => {
          try {
            const r = await gsfeDeleteContract(c.contract_id);
            flash(`${c.symbol} deleted · ${r.positions_wiped} position${r.positions_wiped === 1 ? '' : 's'} wiped${r.bets_rows_deleted ? ` · ${r.bets_rows_deleted} bets rows removed` : ''}`, 'warn');
            refreshContracts();
          } catch (e: any) { flash(`${c.symbol} · ${e?.message || 'delete failed'}`, 'err'); }
        },
      });
    } else if (action === 'settle') {
      setSettleFor(c);
    } else {
      doStatus(c, action);
    }
  }, [doStatus, flash, refreshContracts]);

  // ── render ──
  const rtLive = rt === 'SUBSCRIBED';

  return (
    <div ref={rootRef} className={`gsfe-root ${tradeMode ? 'trade-mode' : ''}`}>
      <div className="gsfe-zoom" style={{ zoom: uiScale } as React.CSSProperties}>
      {/* ── masthead ── */}
      <div className="gsfe-mast">
        <div className="gsfe-brand">
          <div className="gsfe-logo">
            <span>GS</span><span>FE</span>
          </div>
          <div>
            <div className="gsfe-brand-title">Good Shepherd Futures Exchange</div>
            <div className="gsfe-brand-sub">Central limit order book · price-time FIFO · financially settled · zero fees</div>
          </div>
        </div>
        <div className="gsfe-mast-tools">
          <span className="gsfe-build" title="If two screens show different versions, the older one needs a refresh">{GSFE_BUILD}</span>
          {soundOn && !audioReady && (
            <button className="gsfe-unmute" onClick={() => gsfeAudio()?.resume()}>🔈 CLICK TO TURN ON SOUND</button>
          )}
          <span className={`gsfe-feed ${rtLive ? 'live' : 'poll'}`} title={rtLive ? 'Realtime push connected' : `Realtime: ${rt}. Polling every 2s`}>
            <i />{rtLive ? 'LIVE FEED' : 'POLLING'}
          </span>
          <div className="gsfe-size" title="Screen size: AUTO fits your monitor">
            <button onClick={() => setScale(uiScale - 0.05)}>A−</button>
            <button className={scalePref === 'auto' ? 'on' : ''} onClick={() => setScale('auto')}>
              {scalePref === 'auto' ? 'AUTO ' : ''}{Math.round(uiScale * 100)}%
            </button>
            <button onClick={() => setScale(uiScale + 0.05)}>A+</button>
          </div>
          <button
            className={`gsfe-sound-btn ${soundOn ? 'on' : ''}`}
            title={soundOn ? 'Match sounds on (click to mute)' : 'Match sounds muted'}
            onClick={() => { const v = !soundOn; setGsfeSoundOn(v); setSoundOn(v); if (v) soundAggress('B'); }}
          >{soundOn ? '🔊' : '🔇'}</button>
          {tradeMode ? (
            <button className="gsfe-tm-btn exit" onClick={exitTradeMode}>⤡ EXIT TRADE MODE</button>
          ) : (
            <button className="gsfe-tm-btn" onClick={enterTradeMode}>⤢ TRADE MODE</button>
          )}
        </div>
      </div>

      {/* ── key ribbon ── */}
      <div className="gsfe-ribbon">
        <div className="gsfe-rb big">
          <span className="k">Realized GSFE PnL</span>
          <span className={`v ${ribbon.realized > 0 ? 'pos' : ribbon.realized < 0 ? 'neg' : ''}`}>{fmtMoney(ribbon.realized)}</span>
        </div>
        <div className="gsfe-rb">
          <span className="k">Open Positions</span>
          <span className="v">{ribbon.openBooks}</span>
        </div>
        <div className="gsfe-rb">
          <span className="k">My Volume</span>
          <span className="v">{ribbon.myVol.toLocaleString()}</span>
        </div>
        <div className="gsfe-rb">
          <span className="k">Exchange Volume</span>
          <span className="v">{ribbon.exVol.toLocaleString()}</span>
        </div>
        <div className="gsfe-rb">
          <span className="k">Live Books</span>
          <span className="v">{ribbon.live}<em> / {contracts.length}</em></span>
        </div>
        <div className="gsfe-rb me">
          {meId && <Avatar uid={meId} traders={traders} size={30} />}
          <div>
            <span className="k">Trading as</span>
            <span className="v sm">{meName}</span>
          </div>
        </div>
      </div>

      {/* ── tabs ── */}
      <div className="gsfe-tabs">
        <button className={tab === 'trade' ? 'on' : ''} onClick={() => setTab('trade')}>
          ◧ Trading Floor <em>{ribbon.live} live</em>
        </button>
        <button className={tab === 'history' ? 'on' : ''} onClick={() => setTab('history')}>
          ☰ PnL History <em>{settledCount} settled</em>
        </button>
      </div>

      {tab === 'history' && <PnlHistory traders={traders} meId={meId} refreshKey={settledKey} />}

      {tab === 'trade' && (<>
      {/* ── bookie desk ── */}
      {isBookie && (
        <div className="gsfe-desk">
          <div className="gsfe-desk-l">
            <span className="gsfe-desk-tag">BOOKIE DESK</span>
            <span className="gsfe-desk-stat">{ribbon.pending} pre-open</span>
            <span className="gsfe-desk-stat">{ribbon.live} trading</span>
            <span className={`gsfe-desk-stat ${ribbon.awaiting ? 'hot' : ''}`}>{ribbon.awaiting} awaiting settlement</span>
          </div>
          <button className="gsfe-create-btn" onClick={() => setShowCreate(true)}>＋ CREATE CONTRACT</button>
        </div>
      )}

      {/* ── toolbar ── */}
      <div className="gsfe-toolbar">
        <div className="gsfe-tb-l">
          <span className="gsfe-tb-title">BOOKS</span>
          <label className="gsfe-sel">
            Sort
            <select value={layout.sort} onChange={(e) => setLayout((l) => ({ ...l, sort: e.target.value as SortMode }))}>
              <option value="created">Created</option>
              <option value="name">Name</option>
              <option value="symbol">Symbol</option>
              <option value="status">Status</option>
              <option value="custom">Custom (drag ⠿)</option>
            </select>
          </label>
          <label className="gsfe-chk">
            <input type="checkbox" checked={layout.showSettled} onChange={(e) => setLayout((l) => ({ ...l, showSettled: e.target.checked }))} />
            Show settled
          </label>
        </div>
        <div className="gsfe-tb-r">
          <button className="gsfe-tb-btn" onClick={() => setAllCollapsed(false)}>Expand all</button>
          <button className="gsfe-tb-btn" onClick={() => setAllCollapsed(true)}>Collapse all</button>
          <span className="gsfe-tb-hint">Click Bids = buy · Asks = sell · L/R click = L/R clip · Wrk = cancel · middle-click = re-centre · right-click price = T&amp;S</span>
        </div>
      </div>

      {/* ── books ── */}
      {loading ? (
        <div className="gsfe-empty"><div className="gsfe-spinner" />Connecting to GSFE…</div>
      ) : fatal ? (
        <div className="gsfe-empty err">⚠ {fatal}</div>
      ) : visible.length === 0 ? (
        <div className="gsfe-empty">
          <div className="gsfe-empty-big">No books listed</div>
          {isBookie ? 'List the first contract with ＋ CREATE CONTRACT.' : 'Waiting for a bookie to list the first contract.'}
        </div>
      ) : (
        <div className="gsfe-books">
          {visible.map((c) => (
            <OrderBookPanel
              key={c.contract_id}
              contract={c}
              traders={traders}
              meId={meId}
              meName={meName}
              isBookie={isBookie}
              layout={layout.panels[c.contract_id] || DEFAULT_PANEL}
              myPosFallback={posByContract[c.contract_id]}
              onLayout={onLayout}
              onFlash={flash}
              onClock={onClock}
              onBookie={onBookie}
              onDragStartPanel={onDragStartPanel}
              onDropPanel={onDropPanel}
              uiScale={uiScale}
            />
          ))}
        </div>
      )}

      </>)}
      </div>

      {/* ── flashes ── */}
      <div className="gsfe-flashes">
        {flashes.map((f) => (
          <div key={f.id} className={`gsfe-flash k-${f.kind}`} onClick={() => setFlashes((x) => x.filter((y) => y.id !== f.id))}>{f.msg}</div>
        ))}
      </div>

      {showCreate && (
        <CreateContractModal
          onClose={() => setShowCreate(false)}
          onCreated={(sym) => { flash(`${sym} listed · PRE-OPEN. Hit LAUNCH to open trading`, 'ok'); setShowCreate(false); refreshContracts(); }}
        />
      )}

      {confirm && (
        <div className="gsfe-modal-bg" onMouseDown={() => setConfirm(null)}>
          <div className={`gsfe-modal ${confirm.danger ? 'danger' : ''}`} onMouseDown={(e) => e.stopPropagation()}>
            <div className="gsfe-modal-title">{confirm.title}</div>
            <div className="gsfe-modal-body">{confirm.body}</div>
            <div className="gsfe-modal-actions">
              <button className="gsfe-btn ghost" onClick={() => setConfirm(null)}>Cancel</button>
              <button
                className={`gsfe-btn ${confirm.danger ? 'danger' : 'go'}`}
                onClick={async () => { const run = confirm.run; setConfirm(null); await run(); }}
              >{confirm.cta}</button>
            </div>
          </div>
        </div>
      )}

      {settleFor && (
        <SettleModal
          contract={settleFor}
          traders={traders}
          onClose={() => setSettleFor(null)}
          onDone={(msg) => { flash(msg, 'ok'); setSettleFor(null); refreshContracts(); refreshPositions(); }}
          onError={(msg) => flash(msg, 'err')}
        />
      )}
    </div>
  );
}

// ════════════════════════════════════════════════════════════════════════════
//  CREATE CONTRACT (bookies)
// ════════════════════════════════════════════════════════════════════════════
function CreateContractModal({ onClose, onCreated }: { onClose: () => void; onCreated: (symbol: string) => void }) {
  const [symbol, setSymbol] = useState('');
  const [name, setName] = useState('');
  const [desc, setDesc] = useState('');
  const [min, setMin] = useState('6');
  const [max, setMax] = useState('40');
  const [tick, setTick] = useState('1');
  const [tickValue, setTickValue] = useState('1');
  const [prediction, setPrediction] = useState(false);
  const [savedSpec, setSavedSpec] = useState<[string, string, string, string] | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  // ON fills and locks the 0–100 cents ladder; OFF restores what was typed before.
  const togglePrediction = () => {
    const on = !prediction;
    if (on) setSavedSpec([min, max, tick, tickValue]);
    const s = PREDICTION_SPEC;
    const next = on ? [s.min, s.max, s.tick, s.tickValue].map(String) : savedSpec;
    if (next) { setMin(next[0]); setMax(next[1]); setTick(next[2]); setTickValue(next[3]); }
    setPrediction(on);
  };

  const nMin = Number(min), nMax = Number(max), nTick = Number(tick), nTv = Number(tickValue);
  const valid = isFinite(nMin) && isFinite(nMax) && nTick > 0 && nTv > 0 && nMax > nMin;
  const steps = valid ? (nMax - nMin) / nTick : NaN;
  const onGrid = valid && Math.abs(steps - Math.round(steps)) < 1e-9;
  const meta = valid && onGrid ? ladderMeta({ min_price: nMin, max_price: nMax, tick_size: nTick }) : null;
  const mid = meta ? Number((nMin + Math.floor((meta.rungs - 1) / 2) * nTick).toFixed(meta.dec)) : null;
  const symOk = /^[A-Za-z0-9_.\-]{1,24}$/.test(symbol.trim());

  const submit = async () => {
    setErr(null);
    if (!symOk) { setErr('Symbol: 1–24 chars, letters/numbers/_ . -'); return; }
    if (!name.trim()) { setErr('Name is required'); return; }
    if (!valid) { setErr('Check min / max / tick size / tick value'); return; }
    if (!onGrid) { setErr('(max − min) must be a whole number of ticks'); return; }
    if (meta && meta.rungs > 2001) { setErr(`Ladder would have ${meta.rungs} rungs (max 2001)`); return; }
    setBusy(true);
    try {
      await gsfeCreateContract({ symbol: symbol.trim(), name: name.trim(), description: desc.trim(), min: nMin, max: nMax, tickSize: nTick, tickValue: nTv });
      onCreated(symbol.trim().toUpperCase());
    } catch (e: any) {
      setErr(e?.message || 'create failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="gsfe-modal-bg" onMouseDown={onClose}>
      <div className="gsfe-modal wide" onMouseDown={(e) => e.stopPropagation()}>
        <div className="gsfe-modal-title">List a new contract</div>
        <div className="gsfe-form">
          <button type="button" role="switch" aria-checked={prediction} className={`gsfe-switch span2 ${prediction ? 'on' : ''}`} onClick={togglePrediction}>
            <i />
            <b>PREDICTION MARKET</b>
            <em>{prediction ? '0–100¢ · pays $1.00 per lot if YES' : 'Yes/no event, priced 0–100¢, viewable as odds'}</em>
          </button>
          <label className="span2">
            <span>Contract name</span>
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Naresh Zetamac 120 Sec" autoFocus />
          </label>
          <label>
            <span>GSFE code (symbol)</span>
            <input className="mono" value={symbol} onChange={(e) => setSymbol(e.target.value.toUpperCase())} placeholder="NA_ZET120" maxLength={24} />
          </label>
          <label>
            <span>Tick value ($ per tick per lot)</span>
            <input className="mono" type="number" step="0.01" disabled={prediction} value={tickValue} onChange={(e) => setTickValue(e.target.value)} />
          </label>
          <label>
            <span>Ladder min</span>
            <input className="mono" type="number" step="any" disabled={prediction} value={min} onChange={(e) => setMin(e.target.value)} />
          </label>
          <label>
            <span>Ladder max</span>
            <input className="mono" type="number" step="any" disabled={prediction} value={max} onChange={(e) => setMax(e.target.value)} />
          </label>
          <label>
            <span>Tick size (increment, e.g. 0.10)</span>
            <input className="mono" type="number" step="any" disabled={prediction} value={tick} onChange={(e) => setTick(e.target.value)} />
          </label>
          <div className="gsfe-form-preview">
            {prediction ? (
              <>
                <div>Settle at <b>100</b> for YES, <b>0</b> for NO</div>
                <div>1 lot bought at 60¢ (-150 / 1.67): YES = <b className="pos">+$0.40</b>, NO = <b>-$0.60</b></div>
              </>
            ) : meta && mid !== null ? (
              <>
                <div><b>{meta.rungs}</b> ladder rungs · opens centred on <b>{mid}</b></div>
                <div>1 lot long at {mid} settling {Number((mid + 3 * nTick).toFixed(meta.dec))} = <b className="pos">+${(3 * nTv).toFixed(2)}</b></div>
              </>
            ) : <div className="muted">Enter a valid ladder to preview</div>}
          </div>
          <label className="span2">
            <span>Description (shown behind the ⓘ on the book)</span>
            <textarea rows={3} value={desc} onChange={(e) => setDesc(e.target.value)} placeholder="Settles to Naresh's next 120-second Zetamac score, played live on stream." />
          </label>
        </div>
        {err && <div className="gsfe-modal-err">⚠ {err}</div>}
        <div className="gsfe-modal-actions">
          <button className="gsfe-btn ghost" onClick={onClose}>Cancel</button>
          <button className="gsfe-btn go" disabled={busy} onClick={submit}>{busy ? 'Listing…' : 'LIST CONTRACT'}</button>
        </div>
      </div>
    </div>
  );
}

// ════════════════════════════════════════════════════════════════════════════
//  SETTLEMENT (bookies) — live zero-sum preview before posting to bets
// ════════════════════════════════════════════════════════════════════════════
function SettleModal({ contract, traders, onClose, onDone, onError }: {
  contract: GsfeContract;
  traders: Record<string, Trader>;
  onClose: () => void;
  onDone: (msg: string) => void;
  onError: (msg: string) => void;
}) {
  const { dec } = ladderMeta(contract);
  const [price, setPrice] = useState<string>(contract.last_price !== null ? contract.last_price.toFixed(dec) : '');
  const [positions, setPositions] = useState<BookPosition[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    gsfeBook(contract.contract_id).then((s) => setPositions(s.positions)).catch((e) => setErr(e?.message || 'load failed'));
  }, [contract.contract_id]);

  const p = Number(price);
  const steps = (p - contract.min_price) / contract.tick_size;
  const priceOk = price !== '' && isFinite(p) && p >= contract.min_price && p <= contract.max_price;
  const betweenTicks = priceOk && Math.abs(steps - Math.round(steps)) > 1e-9;

  const rows = useMemo(() => (positions || []).map((ps) => {
    const deliv = priceOk && ps.net !== 0 && ps.avg !== null ? pnlDollars(contract, p - ps.avg, ps.net) : 0;
    return { ...ps, deliv, total: ps.rpnl + deliv };
  }).sort((a, b) => b.total - a.total), [positions, priceOk, p, contract]);
  const sum = rows.reduce((s, r) => s + r.total, 0);

  const go = async () => {
    if (!priceOk) { setErr(`Settlement must be within the ladder (${contract.min_price}–${contract.max_price}). Between ticks is fine`); return; }
    setBusy(true);
    try {
      const r = await gsfeSettle(contract.contract_id, p);
      onDone(`${contract.symbol} SETTLED @ ${fmtPx(p, dec)} · ${r.bets_rows} bets rows posted · zero-sum ${Number(r.zero_sum_check).toFixed(2)}`);
    } catch (e: any) {
      onError(e?.message || 'settle failed');
      setErr(e?.message || 'settle failed');
    } finally {
      setBusy(false);
    }
  };

  const notExpired = contract.status !== 'expired';

  return (
    <div className="gsfe-modal-bg" onMouseDown={onClose}>
      <div className="gsfe-modal wide gold" onMouseDown={(e) => e.stopPropagation()}>
        <div className="gsfe-modal-title">Final settlement · {contract.symbol}</div>
        <div className="gsfe-modal-sub">{contract.name}</div>
        {notExpired && <div className="gsfe-modal-err">Contract is {contract.status.toUpperCase()}. Expire it first.</div>}
        <div className="gsfe-settle-in">
          <label>
            <span>Settlement price</span>
            <input className="mono" type="number" step="any" min={contract.min_price} max={contract.max_price}
              value={price} onChange={(e) => setPrice(e.target.value)} autoFocus />
          </label>
          <div className="gsfe-settle-meta">
            Ladder {contract.min_price}–{contract.max_price} · tick {contract.tick_size} · ${contract.tick_value}/tick/lot
            {contract.last_price !== null && <> · LTP {contract.last_price.toFixed(dec)}</>}
            {betweenTicks && <div className="gsfe-between">Between ticks: {fmtPx(p, dec)} = {Number(steps.toFixed(4))} ticks above {contract.min_price}. Paid pro-rata on tick value</div>}
          </div>
        </div>
        <div className="gsfe-settle-table">
          <div className="gsfe-st-row head">
            <span>Trader</span><span>Net</span><span>Avg</span><span>Realized</span><span>Delivery</span><span>Total → bets</span>
          </div>
          {positions === null ? (
            <div className="gsfe-st-empty">Loading positions…</div>
          ) : rows.length === 0 ? (
            <div className="gsfe-st-empty">Nobody traded this contract. Nothing to post.</div>
          ) : rows.map((r) => (
            <div className="gsfe-st-row" key={r.u}>
              <span className="who"><Avatar uid={r.u} traders={traders} size={18} />{traders[r.u]?.screenname || r.u.slice(0, 8)}</span>
              <span className="net">{r.net > 0 ? `+${r.net}` : r.net}</span>
              <span>{r.avg !== null ? Number(r.avg.toFixed(dec + 2)) : '—'}</span>
              <span className={r.rpnl > 0 ? 'pos' : r.rpnl < 0 ? 'neg' : ''}>{fmtMoney(r.rpnl)}</span>
              <span className={r.deliv > 0 ? 'pos' : r.deliv < 0 ? 'neg' : ''}>{fmtMoney(r.deliv)}</span>
              <span className={`tot ${r.total > 0 ? 'pos' : r.total < 0 ? 'neg' : ''}`}>{fmtMoney(r.total)}</span>
            </div>
          ))}
          {rows.length > 0 && (
            <div className="gsfe-st-row foot">
              <span>Zero-sum check</span><span /><span /><span /><span />
              <span className={Math.abs(sum) < 0.01 ? 'ok' : 'neg'}>{fmtMoney(sum)}</span>
            </div>
          )}
        </div>
        <div className="gsfe-modal-note">
          Posts one row per trader to <code>bets</code>: market <b>Futures</b>, outcome <b>{contract.symbol} - Futures</b>, +100, Win/Loss/Push. This cannot be undone.
        </div>
        {err && <div className="gsfe-modal-err">⚠ {err}</div>}
        <div className="gsfe-modal-actions">
          <button className="gsfe-btn ghost" onClick={onClose}>Later</button>
          <button className="gsfe-btn gold" disabled={busy || !priceOk || notExpired} onClick={go}>
            {busy ? 'Settling…' : `SETTLE @ ${priceOk ? fmtPx(p, dec) : '—'}`}
          </button>
        </div>
      </div>
    </div>
  );
}
