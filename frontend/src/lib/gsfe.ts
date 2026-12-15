// GSFE — Good Shepherd Futures Exchange: data layer.
// Every call goes straight from the browser to Supabase (PostgREST RPC), so a
// click is one network hop. The matching engine lives in Postgres
// (backend/sql/create_gsfe.sql).
import supabase from './supabaseClient';

export type GsfeStatus = 'pending' | 'open' | 'halted' | 'expired' | 'settled';
export type Side = 'B' | 'S';
export type OrderType = 'LMT' | 'MKT';

export interface GsfeContract {
  contract_id: number;
  symbol: string;
  name: string;
  description: string;
  min_price: number;
  max_price: number;
  tick_size: number;
  tick_value: number;
  status: GsfeStatus;
  settlement_price: number | null;
  volume: number;
  last_price: number | null;
  last_qty: number | null;
  seq: number;
  created_by: string;
  created_at: string;
  opened_at: string | null;
  expired_at: string | null;
  settled_at: string | null;
  clock_started_at: string | null;   // synced countdown, database time
  clock_ends_at: string | null;
}

export interface BookOrder {
  id: number;
  u: string;          // user id
  s: Side;
  p: number;          // price
  q: number;          // remaining qty
  st: 'working' | 'frozen';
  pending?: boolean;  // client-side optimistic order, not yet confirmed
}

export interface TapeFill {
  id: number;
  p: number;
  q: number;
  s: Side;            // aggressor side: B = lifted the offer, S = hit the bid
  a: string;          // aggressor user
  r: string;          // resting user
  t: string;          // ISO timestamp
  ao?: number;        // aggressor order id (fills of one sweep share it)
  ro?: number;        // resting order id that got hit
}

export interface BookPosition {
  u: string;
  net: number;
  avg: number | null;
  rpnl: number;
  bot: number;
  sld: number;
  dpnl: number | null;
  tpnl: number | null;
}

export interface BookSnapshot {
  contract: GsfeContract;
  orders: BookOrder[];
  fills: TapeFill[];
  positions: BookPosition[];
  participants: string[];   // everyone who ever sent an order, traded or not
  server_time: string;
}

export interface Trader {
  user_id: string;
  screenname: string;
  avatar_url: string | null;
  role: string | null;
}

export interface MyPositionRow {
  contract_id: number;
  user_id: string;
  net_qty: number;
  avg_price: number | null;
  realized_pnl: number;
  bought_qty: number;
  sold_qty: number;
  delivery_pnl: number | null;
  total_pnl: number | null;
}

export interface PlaceResult {
  order_id: number;
  status: 'filled' | 'working' | 'cancelled';
  filled: number;
  resting: number;
  cancelled: number;
  reason: 'self_match' | 'no_liquidity' | null;
  fills: { price: number; qty: number }[];
}

// ── numeric coercion (PostgREST returns numeric as number or string) ───────
const n = (v: any): number => (v === null || v === undefined || v === '' ? NaN : Number(v));
const nOrNull = (v: any): number | null => (v === null || v === undefined || v === '' ? null : Number(v));

export function normContract(c: any): GsfeContract {
  return {
    ...c,
    min_price: n(c.min_price),
    max_price: n(c.max_price),
    tick_size: n(c.tick_size),
    tick_value: n(c.tick_value),
    settlement_price: nOrNull(c.settlement_price),
    volume: n(c.volume) || 0,
    last_price: nOrNull(c.last_price),
    last_qty: nOrNull(c.last_qty),
    seq: n(c.seq) || 0,
    description: c.description || '',
    clock_started_at: c.clock_started_at ?? null,
    clock_ends_at: c.clock_ends_at ?? null,
  };
}

function cleanError(e: any): Error {
  const msg = String(e?.message || e || 'Unknown error').replace(/^GSFE:\s*/, '');
  return new Error(msg);
}

const SESSION_MSG = 'Your login session expired — sign out and sign back in.';

function isAuthError(error: any): boolean {
  const code = String(error?.code ?? '');
  const msg = String(error?.message ?? '').toLowerCase();
  return code === '42501' || code === 'PGRST301' || code === 'PGRST302'
    || msg.includes('jwt') || msg.includes('permission denied for function');
}

async function rpc<T>(fn: string, args: Record<string, any> = {}): Promise<T> {
  // GSFE RPCs are granted to `authenticated` only: without a live Supabase
  // session the call goes out as anon and PostgREST answers 401.
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) throw new Error(SESSION_MSG);

  let { data, error } = await supabase.rpc(fn, args);
  if (error && isAuthError(error)) {
    // One retry after forcing a token refresh.
    const { data: r, error: rErr } = await supabase.auth.refreshSession();
    if (rErr || !r?.session) throw new Error(SESSION_MSG);
    ({ data, error } = await supabase.rpc(fn, args));
  }
  if (error) throw isAuthError(error) ? new Error(SESSION_MSG) : cleanError(error);
  return data as T;
}

// ── reads ───────────────────────────────────────────────────────────────────
export async function gsfeListContracts(): Promise<GsfeContract[]> {
  const { data, error } = await supabase
    .from('gsfe_contracts')
    .select('*')
    .order('created_at', { ascending: true });
  if (error) throw cleanError(error);
  return (data || []).map(normContract);
}

export async function gsfeMyPositions(userId: string): Promise<MyPositionRow[]> {
  const { data, error } = await supabase
    .from('gsfe_positions')
    .select('*')
    .eq('user_id', userId);
  if (error) throw cleanError(error);
  return (data || []).map((r: any) => ({
    ...r,
    net_qty: n(r.net_qty) || 0,
    avg_price: nOrNull(r.avg_price),
    realized_pnl: n(r.realized_pnl) || 0,
    bought_qty: n(r.bought_qty) || 0,
    sold_qty: n(r.sold_qty) || 0,
    delivery_pnl: nOrNull(r.delivery_pnl),
    total_pnl: nOrNull(r.total_pnl),
  }));
}

export async function gsfeTraders(): Promise<Trader[]> {
  return (await rpc<Trader[]>('gsfe_traders')) || [];
}

export async function gsfeBook(contractId: number): Promise<BookSnapshot> {
  const raw = await rpc<any>('gsfe_book', { p_contract_id: contractId, p_tape_limit: 250 });
  return {
    contract: normContract(raw.contract),
    orders: (raw.orders || []).map((o: any) => ({ ...o, p: n(o.p), q: n(o.q) })),
    fills: (raw.fills || []).map((f: any) => ({ ...f, p: n(f.p), q: n(f.q) })),
    positions: (raw.positions || []).map((p: any) => ({
      ...p,
      net: n(p.net) || 0,
      avg: nOrNull(p.avg),
      rpnl: n(p.rpnl) || 0,
      bot: n(p.bot) || 0,
      sld: n(p.sld) || 0,
      dpnl: nOrNull(p.dpnl),
      tpnl: nOrNull(p.tpnl),
    })),
    // Older SQL has no participants list: fall back to whoever is resting now.
    participants: raw.participants || Array.from(new Set((raw.orders || []).map((o: any) => String(o.u)))),
    server_time: raw.server_time,
  };
}

// ── trading ─────────────────────────────────────────────────────────────────
export async function gsfePlaceOrder(args: {
  contractId: number; side: Side; type: OrderType; qty: number; price?: number | null;
}): Promise<PlaceResult> {
  return rpc<PlaceResult>('gsfe_place_order', {
    p_contract_id: args.contractId,
    p_side: args.side,
    p_order_type: args.type,
    p_qty: args.qty,
    p_price: args.type === 'LMT' ? args.price : null,
  });
}

export async function gsfeCancel(contractId: number, price?: number | null, orderId?: number | null) {
  return rpc<{ cancelled_orders: number; cancelled_lots: number }>('gsfe_cancel', {
    p_contract_id: contractId,
    p_price: price ?? null,
    p_order_id: orderId ?? null,
  });
}

// ── bookie ──────────────────────────────────────────────────────────────────
export async function gsfeCreateContract(args: {
  symbol: string; name: string; description: string;
  min: number; max: number; tickSize: number; tickValue: number;
}) {
  return rpc<{ contract_id: number; rungs: number }>('gsfe_create_contract', {
    p_symbol: args.symbol,
    p_name: args.name,
    p_description: args.description,
    p_min_price: args.min,
    p_max_price: args.max,
    p_tick_size: args.tickSize,
    p_tick_value: args.tickValue,
  });
}

export async function gsfeSetStatus(contractId: number, action: 'launch' | 'halt' | 'resume' | 'expire') {
  return rpc<{ status: GsfeStatus }>('gsfe_set_status', { p_contract_id: contractId, p_action: action });
}

// ── synced clock ────────────────────────────────────────────────────────────
// Bare call (no session pre-check) so the measured round trip stays tight.
export async function gsfeServerNow(): Promise<number> {
  const { data, error } = await supabase.rpc('gsfe_now');
  if (error) throw cleanError(error);
  return Number(data);
}

export async function gsfeStartClock(contractId: number, seconds: number) {
  return rpc<{ status: GsfeStatus; clock_ends_at: string }>('gsfe_start_clock', { p_contract_id: contractId, p_seconds: seconds });
}

export async function gsfeStopClock(contractId: number) {
  return rpc<{ status: GsfeStatus }>('gsfe_stop_clock', { p_contract_id: contractId });
}

export async function gsfeClockTick(contractId: number) {
  return rpc<{ halted: boolean }>('gsfe_clock_tick', { p_contract_id: contractId });
}

export async function gsfeSettle(contractId: number, price: number) {
  return rpc<{ bets_rows: number; zero_sum_check: number; settlement_price: number }>(
    'gsfe_settle', { p_contract_id: contractId, p_price: price });
}

export async function gsfeDeleteContract(contractId: number) {
  return rpc<{ deleted: number; positions_wiped: number; bets_rows_deleted: number }>('gsfe_delete_contract', { p_contract_id: contractId });
}

// ── ladder maths (integer tick indexes avoid float drift) ───────────────────
export function decimalsOf(x: number): number {
  const s = String(x);
  if (s.includes('e-')) return Number(s.split('e-')[1]) || 0;
  const i = s.indexOf('.');
  return i < 0 ? 0 : s.length - i - 1;
}

// Decimals to show prices with. Fractional ticks show at least 2 places so a
// 0.10 tick reads as cents (2.30, not 2.3).
export function priceDecimals(c: Pick<GsfeContract, 'min_price' | 'max_price' | 'tick_size'>): number {
  const d = Math.max(decimalsOf(c.tick_size), decimalsOf(c.min_price), decimalsOf(c.max_price));
  return d > 0 ? Math.max(2, d) : 0;
}

export function ladderMeta(c: Pick<GsfeContract, 'min_price' | 'max_price' | 'tick_size'>) {
  const rungs = Math.round((c.max_price - c.min_price) / c.tick_size) + 1;
  return { rungs, dec: priceDecimals(c) };
}

// ── prediction markets ──────────────────────────────────────────────────────
// No DB flag: a prediction market IS a 0–100 ladder where every point is worth
// one cent, so a lot pays $1.00 at 100 (YES) and $0 at 0 (NO).
export const PREDICTION_SPEC = { min: 0, max: 100, tick: 1, tickValue: 0.01 };

export function isPrediction(c: Pick<GsfeContract, 'min_price' | 'max_price' | 'tick_size' | 'tick_value'>): boolean {
  return c.min_price === PREDICTION_SPEC.min && c.max_price === PREDICTION_SPEC.max
    && c.tick_size === PREDICTION_SPEC.tick && c.tick_value === PREDICTION_SPEC.tickValue;
}

export type PxView = 'cents' | 'american' | 'decimal';

// Odds are for the BUYER (YES) at price p cents. 0 and 100 have no finite
// odds / no payout, so they stay in cents.
export function fmtPrediction(p: number, view: PxView, maxDec = 0): string {
  if (view === 'cents' || p <= 0 || p >= 100) return `${Number(p.toFixed(maxDec))}¢`;
  if (view === 'decimal') return (100 / p).toFixed(2);
  return p > 50 ? `-${Math.round((100 * p) / (100 - p))}` : `+${Math.round((100 * (100 - p)) / p)}`;
}

// What an open prediction position has at stake, and the odds it was struck at.
// A short is a NO bet: it risks (100 - avg) per lot, at the NO side's odds.
export function predictionStake(net: number, avg: number): { usd: number; odds: string } {
  const own = net > 0 ? avg : 100 - avg;
  return { usd: (Math.abs(net) * own) / 100, odds: fmtPrediction(own, 'american') };
}

// Compact dollars for a ladder cell: $0.60, $12.50, $240, $12.5k
export function fmtUsdShort(v: number): string {
  if (v >= 9999.5) return `$${Number((v / 1000).toFixed(1))}k`;
  if (v >= 99.995) return `$${Math.round(v)}`;
  const t = v.toFixed(2);
  return `$${t.endsWith('.00') ? t.slice(0, -3) : t}`;
}

export const priceToIdx = (c: Pick<GsfeContract, 'min_price' | 'tick_size'>, p: number) =>
  Math.round((p - c.min_price) / c.tick_size);

export const idxToPrice = (c: Pick<GsfeContract, 'min_price' | 'tick_size'>, i: number, dec: number) =>
  Number((c.min_price + i * c.tick_size).toFixed(dec));

// Price that may sit between ticks (settlement): keep the ladder's decimals,
// but show extra precision when the value needs it (1850, 23.5, 21.25).
export function fmtPx(v: number, dec: number): string {
  return v.toFixed(Math.max(dec, Math.min(6, decimalsOf(Number(v.toFixed(6))))));
}

export function pnlDollars(c: Pick<GsfeContract, 'tick_size' | 'tick_value'>, priceDiff: number, qty: number) {
  return (priceDiff / c.tick_size) * c.tick_value * qty;
}

export function fmtMoney(v: number | null | undefined, signed = true): string {
  if (v === null || v === undefined || !isFinite(v)) return '—';
  const abs = Math.abs(v).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (!signed) return `$${abs}`;
  if (Math.abs(v) < 0.005) return '$0.00';
  return `${v > 0 ? '+' : '−'}$${abs}`;
}

export function fmtTime(iso: string): string {
  const d = new Date(iso);
  const p2 = (x: number) => String(x).padStart(2, '0');
  return `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}`;
}

export function hueFor(id: string): number {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return h % 360;
}

// ── order modify (reduce keeps queue priority) ──────────────────────────────
export async function gsfeReduceOrder(orderId: number, newQty: number) {
  return rpc<{ order_id: number; remaining: number; reduced_by: number }>(
    'gsfe_reduce_order', { p_order_id: orderId, p_new_qty: newQty });
}

// ── PnL history ─────────────────────────────────────────────────────────────
export interface PnlHistoryRow {
  contract_id: number;
  symbol: string;
  name: string;
  description: string;
  min_price: number;
  max_price: number;
  tick_size: number;
  tick_value: number;
  settlement_price: number;
  last_price: number | null;
  volume: number;
  opened_at: string | null;
  expired_at: string | null;
  settled_at: string | null;
  net: number;
  avg: number | null;
  bot: number;
  sld: number;
  rpnl: number;
  dpnl: number;
  tpnl: number;
  traders: number;
}

export interface MyFill {
  id: number;
  t: string;
  p: number;
  q: number;
  side: Side;      // my side of the trade
  aggr: boolean;   // was I the aggressor
  cp: string;      // counterparty user id
}

export async function gsfePnlHistory(): Promise<PnlHistoryRow[]> {
  const raw = (await rpc<any[]>('gsfe_pnl_history')) || [];
  return raw.map((r) => ({
    ...r,
    min_price: n(r.min_price), max_price: n(r.max_price),
    tick_size: n(r.tick_size), tick_value: n(r.tick_value),
    settlement_price: n(r.settlement_price), last_price: nOrNull(r.last_price),
    volume: n(r.volume) || 0, net: n(r.net) || 0, avg: nOrNull(r.avg),
    bot: n(r.bot) || 0, sld: n(r.sld) || 0,
    rpnl: n(r.rpnl) || 0, dpnl: n(r.dpnl) || 0, tpnl: n(r.tpnl) || 0,
    traders: n(r.traders) || 0,
    description: r.description || '',
  }));
}

export async function gsfeMyFills(contractId: number): Promise<MyFill[]> {
  const raw = (await rpc<any[]>('gsfe_my_fills', { p_contract_id: contractId })) || [];
  return raw.map((f) => ({ ...f, p: n(f.p), q: n(f.q) }));
}
