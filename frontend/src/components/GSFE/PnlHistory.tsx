// GSFE PnL History: every settled contract I traded, with the full "why":
// trades replayed step by step (position, avg entry, realized per trade),
// the delivery maths against the settlement price, and the settlement sheet.
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  BookPosition, MyFill, PnlHistoryRow, Trader,
  decimalsOf, fmtMoney, fmtPx, fmtTime, gsfeBook, gsfeMyFills, gsfePnlHistory, pnlDollars,
} from '../../lib/gsfe';
import { Avatar } from './OrderBookPanel';

interface Props {
  traders: Record<string, Trader>;
  meId: string;
  refreshKey: string;   // changes whenever a contract settles or is deleted
}

const cls = (v: number) => (v > 0.0049 ? 'pos' : v < -0.0049 ? 'neg' : '');
const fmtDate = (iso: string | null) => (iso ? new Date(iso).toLocaleString(undefined, {
  month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
}) : '—');

export default function PnlHistory({ traders, meId, refreshKey }: Props) {
  const [rows, setRows] = useState<PnlHistoryRow[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [open, setOpen] = useState<Record<number, boolean>>({});

  const load = useCallback(async () => {
    try { setRows(await gsfePnlHistory()); setErr(null); }
    catch (e: any) { setErr(e?.message || 'could not load history'); }
  }, []);
  useEffect(() => { load(); }, [load, refreshKey]);

  const totals = useMemo(() => {
    const t = { realized: 0, delivery: 0, total: 0, wins: 0, losses: 0, pushes: 0, lots: 0 };
    for (const r of rows || []) {
      t.realized += r.rpnl; t.delivery += r.dpnl; t.total += r.tpnl; t.lots += r.bot + r.sld;
      const rt = Math.round(r.tpnl * 100) / 100;
      if (rt > 0) t.wins++; else if (rt < 0) t.losses++; else t.pushes++;
    }
    return t;
  }, [rows]);

  const setAll = (v: boolean) => {
    const m: Record<number, boolean> = {};
    for (const r of rows || []) m[r.contract_id] = v;
    setOpen(m);
  };

  if (err) return <div className="gsfe-empty err">⚠ {err}</div>;
  if (rows === null) return <div className="gsfe-empty"><div className="gsfe-spinner" />Loading PnL history…</div>;

  return (
    <div className="gh-root">
      <div className="gh-summary">
        <div className="gh-sum big"><span>Settled PnL</span><b className={cls(totals.total)}>{fmtMoney(totals.total)}</b></div>
        <div className="gh-sum"><span>From trading (realized)</span><b className={cls(totals.realized)}>{fmtMoney(totals.realized)}</b></div>
        <div className="gh-sum"><span>From delivery</span><b className={cls(totals.delivery)}>{fmtMoney(totals.delivery)}</b></div>
        <div className="gh-sum"><span>Contracts</span><b>{rows.length}</b></div>
        <div className="gh-sum"><span>W · L · P</span><b><i className="pos">{totals.wins}</i> · <i className="neg">{totals.losses}</i> · {totals.pushes}</b></div>
        <div className="gh-sum"><span>Lots traded</span><b>{totals.lots.toLocaleString()}</b></div>
      </div>

      <div className="gsfe-toolbar">
        <div className="gsfe-tb-l"><span className="gsfe-tb-title">SETTLED CONTRACTS</span></div>
        <div className="gsfe-tb-r">
          <button className="gsfe-tb-btn" onClick={() => setAll(true)}>Expand all</button>
          <button className="gsfe-tb-btn" onClick={() => setAll(false)}>Collapse all</button>
          <button className="gsfe-tb-btn" onClick={load}>⟳ Reload</button>
        </div>
      </div>

      {rows.length === 0 ? (
        <div className="gsfe-empty">
          <div className="gsfe-empty-big">No settled contracts yet</div>
          Once a book you traded is settled, the full breakdown lands here.
        </div>
      ) : (
        <div className="gh-list">
          <div className="gh-row gh-head">
            <span /><span>Contract</span><span>Settled</span><span>Settle px</span><span>Delivered</span>
            <span>Avg entry</span><span>Realized</span><span>Delivery</span><span>Total</span>
          </div>
          {rows.map((r) => (
            <HistoryItem
              key={r.contract_id}
              r={r}
              traders={traders}
              meId={meId}
              open={!!open[r.contract_id]}
              onToggle={() => setOpen((m) => ({ ...m, [r.contract_id]: !m[r.contract_id] }))}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function HistoryItem({ r, traders, meId, open, onToggle }: {
  r: PnlHistoryRow; traders: Record<string, Trader>; meId: string; open: boolean; onToggle: () => void;
}) {
  const dec = Math.max(decimalsOf(r.tick_size), decimalsOf(r.min_price));
  const px = (p: number) => p.toFixed(dec);
  const avgTxt = (a: number | null) => (a === null ? '—' : String(Number(a.toFixed(dec + 2))));

  return (
    <div className={`gh-item ${open ? 'open' : ''}`}>
      <div className="gh-row gh-main" onClick={onToggle}>
        <span className="gh-caret">{open ? '▾' : '▸'}</span>
        <span className="gh-con"><b>{r.symbol}</b><em>{r.name}</em></span>
        <span className="gh-dim">{fmtDate(r.settled_at)}</span>
        <span className="gh-gold">{fmtPx(r.settlement_price, dec)}</span>
        <span className={r.net > 0 ? 'gh-long' : r.net < 0 ? 'gh-short' : 'gh-dim'}>
          {r.net > 0 ? `LONG ${r.net}` : r.net < 0 ? `SHORT ${-r.net}` : 'FLAT'}
        </span>
        <span>{r.net !== 0 ? avgTxt(r.avg) : '—'}</span>
        <span className={cls(r.rpnl)}>{fmtMoney(r.rpnl)}</span>
        <span className={cls(r.dpnl)}>{fmtMoney(r.dpnl)}</span>
        <span className={`gh-total ${cls(r.tpnl)}`}>{fmtMoney(r.tpnl)}</span>
      </div>
      {open && <HistoryDetail r={r} traders={traders} meId={meId} px={px} avgTxt={avgTxt} />}
    </div>
  );
}

function HistoryDetail({ r, traders, meId, px, avgTxt }: {
  r: PnlHistoryRow; traders: Record<string, Trader>; meId: string;
  px: (p: number) => string; avgTxt: (a: number | null) => string;
}) {
  const dec = Math.max(decimalsOf(r.tick_size), decimalsOf(r.min_price));
  const [fills, setFills] = useState<MyFill[] | null>(null);
  const [sheet, setSheet] = useState<BookPosition[] | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let dead = false;
    Promise.all([gsfeMyFills(r.contract_id), gsfeBook(r.contract_id)])
      .then(([f, b]) => { if (!dead) { setFills(f); setSheet(b.positions); } })
      .catch((e) => { if (!dead) setErr(e?.message || 'load failed'); });
    return () => { dead = true; };
  }, [r.contract_id]);

  // Replay my trades with the exchange's average-cost method.
  const replay = useMemo(() => {
    if (!fills) return [];
    let net = 0, avg: number | null = null, realized = 0;
    return fills.map((f) => {
      const dir = f.side === 'B' ? 1 : -1;
      let real = 0;
      if (net === 0 || Math.sign(net) === dir) {
        avg = net === 0 ? f.p : (Math.abs(net) * (avg as number) + f.q * f.p) / (Math.abs(net) + f.q);
        net += dir * f.q;
      } else {
        const closing = Math.min(f.q, Math.abs(net));
        real = pnlDollars(r, (f.p - (avg as number)) * Math.sign(net), closing);
        net += dir * f.q;
        if (net === 0) avg = null; else if (Math.sign(net) === dir) avg = f.p;
      }
      realized += real;
      return { f, net, avg, real, realized };
    });
  }, [fills, r]);

  const ticks = r.net !== 0 && r.avg !== null ? (r.settlement_price - r.avg) / r.tick_size : 0;

  return (
    <div className="gh-detail">
      <div className="gh-cards">
        <div className="gh-card">
          <div className="gh-card-k">Delivery</div>
          {r.net === 0 || r.avg === null ? (
            <div className="gh-math">Flat at expiry. Nothing went to delivery, so delivery PnL is <b>$0.00</b>.</div>
          ) : (
            <div className="gh-math">
              ( settle <b className="gh-gold">{fmtPx(r.settlement_price, dec)}</b> − avg <b>{avgTxt(r.avg)}</b> ) ÷ tick {r.tick_size}
              {' '}= <b>{Number(ticks.toFixed(4))}</b> ticks × ${r.tick_value} × <b className={r.net > 0 ? 'gh-long' : 'gh-short'}>{r.net > 0 ? `+${r.net}` : r.net}</b> lots
              {' '}= <b className={cls(r.dpnl)}>{fmtMoney(r.dpnl)}</b>
            </div>
          )}
        </div>
        <div className="gh-card">
          <div className="gh-card-k">Total</div>
          <div className="gh-math">
            realized <b className={cls(r.rpnl)}>{fmtMoney(r.rpnl)}</b> + delivery <b className={cls(r.dpnl)}>{fmtMoney(r.dpnl)}</b>
            {' '}= <b className={`gh-big ${cls(r.tpnl)}`}>{fmtMoney(r.tpnl)}</b>
            <div className="gh-sub">Posted to bets as <code>{r.symbol} - Futures</code> · +100 · {r.tpnl > 0.0049 ? 'Win' : r.tpnl < -0.0049 ? 'Loss' : 'Push'}</div>
          </div>
        </div>
        <div className="gh-card">
          <div className="gh-card-k">Contract</div>
          <div className="gh-specs">
            <span>Ladder</span><b>{px(r.min_price)}–{px(r.max_price)}</b>
            <span>Tick</span><b>{r.tick_size} = ${r.tick_value}</b>
            <span>Volume</span><b>{r.volume.toLocaleString()}</b>
            <span>Traders</span><b>{r.traders}</b>
            <span>Last traded</span><b>{r.last_price !== null ? px(r.last_price) : '—'}</b>
          </div>
          {r.description && <div className="gh-desc">{r.description}</div>}
        </div>
      </div>

      {err && <div className="gsfe-modal-err">⚠ {err}</div>}

      <div className="gh-block-title">My trades · replayed (average-cost)</div>
      <div className="gh-trades">
        <div className="gh-tr gh-tr-head">
          <span>Time</span><span>Side</span><span>Qty</span><span>Price</span><span>Type</span><span>Vs</span>
          <span>Pos after</span><span>Avg after</span><span>Realized</span><span>Cum.</span>
        </div>
        {fills === null ? <div className="gsfe-st-empty">Loading trades…</div> : replay.length === 0 ? (
          <div className="gsfe-st-empty">No trades</div>
        ) : replay.map(({ f, net, avg, real, realized }) => (
          <div key={f.id} className={`gh-tr ${f.side === 'B' ? 'b' : 's'}`}>
            <span>{fmtTime(f.t)}</span>
            <span className="gh-side">{f.side === 'B' ? 'BUY' : 'SELL'}</span>
            <span>{f.q}</span>
            <span>{px(f.p)}</span>
            <span className="gh-dim">{f.aggr ? 'aggressor' : 'passive'}</span>
            <span className="gh-cp"><Avatar uid={f.cp} traders={traders} size={16} />{traders[f.cp]?.screenname || '?'}</span>
            <span>{net > 0 ? `+${net}` : net}</span>
            <span>{avgTxt(avg)}</span>
            <span className={cls(real)}>{Math.abs(real) > 0.0049 ? fmtMoney(real) : '—'}</span>
            <span className={cls(realized)}>{fmtMoney(realized)}</span>
          </div>
        ))}
        {replay.length > 0 && (
          <div className="gh-tr gh-tr-deliv">
            <span>SETTLEMENT</span><span className="gh-side">{r.net > 0 ? 'SELL' : r.net < 0 ? 'BUY' : '—'}</span>
            <span>{Math.abs(r.net) || '—'}</span><span className="gh-gold">{fmtPx(r.settlement_price, dec)}</span>
            <span className="gh-dim">delivery</span><span /><span>0</span><span>—</span>
            <span className={cls(r.dpnl)}>{fmtMoney(r.dpnl)}</span>
            <span className={cls(r.tpnl)}><b>{fmtMoney(r.tpnl)}</b></span>
          </div>
        )}
      </div>

      <div className="gh-block-title">Settlement sheet · every trader</div>
      <div className="gsfe-settle-table">
        <div className="gsfe-st-row head">
          <span>Trader</span><span>Net</span><span>Avg</span><span>Realized</span><span>Delivery</span><span>Total</span>
        </div>
        {sheet === null ? <div className="gsfe-st-empty">Loading…</div> : [...sheet]
          .sort((a, b) => (b.tpnl ?? 0) - (a.tpnl ?? 0))
          .map((p) => (
            <div key={p.u} className={`gsfe-st-row ${p.u === meId ? 'me' : ''}`}>
              <span className="who"><Avatar uid={p.u} traders={traders} size={18} />{traders[p.u]?.screenname || p.u.slice(0, 8)}</span>
              <span className="net">{p.net > 0 ? `+${p.net}` : p.net}</span>
              <span>{p.net !== 0 ? avgTxt(p.avg) : '—'}</span>
              <span className={cls(p.rpnl)}>{fmtMoney(p.rpnl)}</span>
              <span className={cls(p.dpnl ?? 0)}>{fmtMoney(p.dpnl ?? 0)}</span>
              <span className={`tot ${cls(p.tpnl ?? 0)}`}>{fmtMoney(p.tpnl ?? 0)}</span>
            </div>
          ))}
      </div>
    </div>
  );
}
