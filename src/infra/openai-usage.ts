// src/infra/openai-usage.ts
// OpenAI organization spend for the usage panel.
//
// WHY THIS IS SPEND, NOT "CREDITS LEFT" — verified live 2026-07-30:
// OpenAI exposes NO API for the remaining prepaid credit balance. The only
// endpoints that ever returned one (/v1/dashboard/billing/credit_grants and
// /subscription) are walled behind browser session cookies and reject every API
// key type with:
//   "must be made with a session key (that is, it can only be made from the
//    browser). You made it with the following key type: secret."
// That 403 is identical for a project key AND an admin key — it is not a scope
// problem and no key can fix it. So a literal balance is impossible via API.
//
// What IS available is the supported Admin API: /v1/organization/costs, which
// needs an `sk-admin-…` key holding the `api.usage.read` scope (a `sk-proj-…`
// inference key returns "Missing scopes: api.usage.read" and can never hold org
// scopes). We hydrate that separate key as OPENAI_ADMIN_API_KEY (broker:
// SHARED_OPENAI_ADMIN_API_KEY) — see src/broker/bootstrap.ts.
//
// Rendering: month-to-date spend. If the operator states their prepaid balance
// as OPENAI_CREDIT_BUDGET, we render a true drain gauge (remaining = budget −
// MTD spend), same visual contract as the KIE/OpenArt cards. Without it we
// degrade gracefully to a spend figure with an empty bar, and say so — we never
// fabricate a balance we cannot observe.
import { logger } from '../utils/logger';
import type { ProviderLimits, LimitWindow } from './provider-limits';

const CACHE_TTL_MS = 5 * 60_000; // spend moves slowly; the Admin API is rate-limited
const BASE = 'https://api.openai.com/v1/organization/costs';
const MAX_PAGES = 12; // hard stop; a month of daily buckets fits in 1-2 pages

let cache: { at: number; value: ProviderLimits } | null = null;

function adminKey(): string {
  return process.env.OPENAI_ADMIN_API_KEY?.trim() || '';
}

/** Operator-declared prepaid balance for the drain gauge. Optional. */
function creditBudget(): number | null {
  const raw = process.env.OPENAI_CREDIT_BUDGET?.trim();
  if (!raw) return null;
  const n = Number(raw.replace(/[$,]/g, ''));
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Unix seconds for 00:00 on the 1st of the current month, UTC. */
function monthStartUnix(): number {
  const now = new Date();
  return Math.floor(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1) / 1000);
}

interface CostBucket { results?: Array<{ amount?: { value?: string | number } }> }
interface CostPage { data?: CostBucket[]; has_more?: boolean; next_page?: string | null }

/** Sum every bucket's cost across all pages. Amounts arrive as high-precision
 *  decimal STRINGS ("0.0003836600000000000000…"), so they must be Number()'d —
 *  not read as numbers. */
async function fetchMonthToDateSpend(key: string): Promise<number> {
  let total = 0;
  let page: string | null = null;

  for (let i = 0; i < MAX_PAGES; i++) {
    const url = new URL(BASE);
    url.searchParams.set('start_time', String(monthStartUnix()));
    url.searchParams.set('limit', '31');
    if (page) url.searchParams.set('page', page);

    const res = await fetch(url, { headers: { Authorization: `Bearer ${key}` } });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status}: ${body.slice(0, 200)}`);
    }
    const json = (await res.json()) as CostPage;

    for (const bucket of json.data ?? []) {
      for (const r of bucket.results ?? []) {
        const v = Number(r.amount?.value ?? 0);
        if (Number.isFinite(v)) total += v;
      }
    }

    if (!json.has_more || !json.next_page) break;
    page = json.next_page;
  }
  return total;
}

function usd(n: number): string {
  // Sub-cent spend is real here (embeddings-only traffic), so don't round it to
  // "$0.00" and imply nothing happened.
  if (n > 0 && n < 0.01) return `$${n.toFixed(4)}`;
  return `$${n.toFixed(2)}`;
}

export async function fetchOpenAiUsage(): Promise<ProviderLimits> {
  if (cache && Date.now() - cache.at < CACHE_TTL_MS) return cache.value;

  const key = adminKey();
  if (!key) {
    // Deliberately actionable: the inference key being present is NOT enough,
    // and that is the single most likely point of confusion here.
    return {
      ok: false,
      provider: 'openai',
      windows: [],
      error: 'no admin key — set OPENAI_ADMIN_API_KEY (sk-admin-… with the api.usage.read scope); the sk-proj-… inference key cannot read org spend',
    };
  }

  let spend: number;
  try {
    spend = await fetchMonthToDateSpend(key);
  } catch (err) {
    const message = (err as Error).message ?? String(err);
    logger.warn('openai-usage: costs fetch failed', { error: message });
    return { ok: false, provider: 'openai', windows: [], error: message };
  }

  const budget = creditBudget();
  let windows: LimitWindow[];
  let note: string;

  if (budget) {
    const remaining = Math.max(0, budget - spend);
    const usedPercent = Math.min(100, Math.max(0, Math.round((spend / budget) * 100)));
    windows = [{ label: 'Credits', usedPercent }];
    note = `${usd(remaining)} left of ${usd(budget)} · ${usd(spend)} spent MTD`;
  } else {
    // No budget declared → no honest percentage exists. Show an empty bar rather
    // than inventing a denominator, and tell the operator how to light it up.
    windows = [{ label: 'Spend', usedPercent: 0 }];
    note = `${usd(spend)} spent this month · set OPENAI_CREDIT_BUDGET for a remaining gauge`;
  }

  const value: ProviderLimits = { ok: true, provider: 'openai', windows, note };
  cache = { at: Date.now(), value };
  return value;
}
