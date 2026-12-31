// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * Upstox as a provider: quotes and daily price history for Indian listings (XNSE, XBOM) only, read
 * through Upstox's free market-data API with the user's own token (a one-year read-only analytics
 * token, or a daily access token). It places no orders and reads no account data: the only
 * endpoints called are market quotes, historical candles and Upstox's public instrument file, which
 * maps a trading symbol to the instrument key its API asks for.
 *
 * Prices are as traded, in rupees: Upstox does not adjust candles for splits or dividends, and the
 * basis says so. An unfinished session is never returned as a daily bar.
 */

import { z } from "zod";
import { addDays, errorText } from "../../contracts/index.js";
import { ANSWER_BYTES, REQUEST_MS } from "../../contracts/limits.js";
import { bounded } from "../bounded.js";
import type { Call, DailyBar, DailyBars, DataProvider, Quote } from "../capabilities.js";
import { DataError } from "../errors.js";
import { parseInstrument } from "../instrument-key.js";

const NAME = "Upstox";
const API = "https://api.upstox.com";
const INSTRUMENTS = "https://assets.upstox.com/market-quote/instruments/exchange";

/** MIC -> the Upstox exchange file and segment that list it, and the venue as people read it. */
const VENUES: Record<string, { file: string; segment: string; venue: string }> = {
  XNSE: { file: "NSE", segment: "NSE_EQ", venue: "National Stock Exchange of India" },
  XBOM: { file: "BSE", segment: "BSE_EQ", venue: "BSE" },
};

const instrumentRow = z.object({
  segment: z.string().optional(),
  instrument_type: z.string().optional(),
  trading_symbol: z.string().optional(),
  instrument_key: z.string().optional(),
  name: z.string().optional(),
});
type Listing = { key: string; symbol: string; name: string; venue: string };

const ohlc = z.object({
  open: z.number().optional(),
  high: z.number().optional(),
  low: z.number().optional(),
  close: z.number().optional(),
  volume: z.number().optional(),
  ts: z.union([z.string(), z.number()]).optional(),
});
const quoteAnswer = z.object({
  data: z.record(
    z.string(),
    z.object({
      last_price: z.number().optional(),
      live_ohlc: ohlc.optional(),
      prev_ohlc: ohlc.optional(),
    }),
  ),
});
const candleAnswer = z.object({
  data: z.object({
    candles: z.array(
      z.tuple([
        z.string(),
        z.number(),
        z.number(),
        z.number(),
        z.number(),
        z.number(),
        z.number().optional(),
      ]),
    ),
  }),
});

export function upstoxProvider(options: {
  token: string;
  fetch?: typeof globalThis.fetch;
  now?: () => Date;
}) {
  const fetchImpl = options.fetch ?? fetch;
  const now = options.now ?? (() => new Date());
  /** Each exchange's symbol table, fetched once per run: it is a public file of every listing. */
  const tables = new Map<string, Promise<Map<string, Listing>>>();

  const table = (mic: string): Promise<Map<string, Listing>> => {
    let pending = tables.get(mic);
    if (!pending) {
      pending = loadTable(mic, fetchImpl).catch((error: unknown) => {
        tables.delete(mic);
        throw error;
      });
      tables.set(mic, pending);
    }
    return pending;
  };

  const listingOf = async (key: string): Promise<Listing> => {
    const { kind, id } = parseInstrument(key);
    const [mic, symbol] = id.includes(":") ? (id.split(":", 2) as [string, string]) : [undefined, id];
    if (kind !== "security" || !mic || !VENUES[mic.toUpperCase()]) {
      throw new DataError("unsupported", `Upstox serves XNSE and XBOM listings only, not ${key}`, {
        source: NAME,
      });
    }
    const listing = (await table(mic.toUpperCase())).get(symbol.toUpperCase());
    if (!listing) {
      throw new DataError("no_data", `Upstox has no ${mic.toUpperCase()} listing ${symbol}`, {
        source: NAME,
      });
    }
    return listing;
  };

  const get = async (path: string, schema: z.ZodType, signal?: AbortSignal): Promise<unknown> => {
    let response: Response;
    try {
      response = await fetchImpl(`${API}${path}`, {
        headers: { Accept: "application/json", Authorization: `Bearer ${options.token}` },
        signal: AbortSignal.any([AbortSignal.timeout(REQUEST_MS.upstox), ...(signal ? [signal] : [])]),
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new DataError("unavailable", "Upstox could not be reached.", { source: NAME });
    }
    if (response.status === 401 || response.status === 403) {
      throw new DataError(
        "rejected",
        "Upstox refused the token; an access token lasts a day, an analytics token a year.",
        { source: NAME, status: response.status },
      );
    }
    if (response.status === 429) {
      const retry = Number(response.headers.get("retry-after"));
      throw new DataError("rate_limited", "Upstox is limiting requests.", {
        source: NAME,
        status: 429,
        ...(Number.isFinite(retry) && retry > 0 ? { retryAfterMs: retry * 1000 } : {}),
      });
    }
    if (!response.ok) {
      throw new DataError("unavailable", `Upstox answered ${response.status}.`, {
        source: NAME,
        status: response.status,
      });
    }
    const body = await bounded(
      response,
      ANSWER_BYTES,
      () =>
        new DataError("unavailable", `Upstox answered more than ${ANSWER_BYTES} bytes.`, {
          source: NAME,
        }),
    )
      .json()
      .catch((error: unknown) => {
        if (error instanceof DataError) throw error;
        return undefined;
      });
    const parsed = schema.safeParse(body);
    if (!parsed.success) {
      throw new DataError("unavailable", "Upstox answered in a form this client does not read.", {
        source: NAME,
      });
    }
    return parsed.data;
  };

  const quotesOf = async (listings: Listing[], call?: Call): Promise<Map<string, Quote>> => {
    const keys = listings.map((listing) => listing.key).join(",");
    const answer = (await get(
      `/v3/market-quote/ohlc?${new URLSearchParams({ instrument_key: keys, interval: "1d" })}`,
      quoteAnswer,
      call?.signal,
    )) as z.infer<typeof quoteAnswer>;
    const byKey = new Map<string, Quote>();
    for (const listing of listings) {
      // Answers are keyed by segment and symbol ("NSE_EQ:ETERNAL"), not by instrument key.
      const row = Object.entries(answer.data).find(([name]) => name.endsWith(`:${listing.symbol}`))?.[1];
      if (row) byKey.set(listing.key, quote(listing, row, now()));
    }
    return byKey;
  };

  const single = async (key: string, call?: Call): Promise<Quote> => {
    const listing = await listingOf(key);
    const found = (await quotesOf([listing], call)).get(listing.key);
    if (!found) throw new DataError("no_data", `Upstox has no quote for ${key}`, { source: NAME });
    return found;
  };

  const daily = async (
    key: string,
    window: { from: string; to: string },
    signal?: AbortSignal,
  ): Promise<DailyBars> => {
    const listing = await listingOf(key);
    const answer = (await get(
      `/v3/historical-candle/${encodeURIComponent(listing.key)}/days/1/${window.to}/${window.from}`,
      candleAnswer,
      signal,
    )) as z.infer<typeof candleAnswer>;
    return bars(listing, answer.data.candles, window, now());
  };

  return {
    name: NAME,
    capabilities: {
      quotes: {
        quote: single,
        many: async (keys, call?) => {
          const settled = await Promise.allSettled(keys.map((key) => listingOf(key)));
          const listings = settled.flatMap((one) => (one.status === "fulfilled" ? [one.value] : []));
          const found = listings.length ? await quotesOf(listings, call) : new Map<string, Quote>();
          const errors: { instrument: string; message: string; kind?: DataError["kind"] }[] = [];
          const quotes: { instrument: string; quote: Quote }[] = [];
          keys.forEach((key, i) => {
            const one = settled[i];
            if (one?.status === "rejected") {
              errors.push({
                instrument: key,
                message: errorText(one.reason),
                ...(one.reason instanceof DataError ? { kind: one.reason.kind } : {}),
              });
              return;
            }
            const listing = one?.value as Listing;
            const answer = found.get(listing.key);
            if (answer) quotes.push({ instrument: key, quote: answer });
            else errors.push({ instrument: key, message: `Upstox has no quote for ${key}`, kind: "no_data" });
          });
          return { quotes, errors };
        },
      },
      priceHistory: {
        daily: (key, window, call?) => daily(key, window, call?.signal),
        dailyPair: async ([first, second], window, call?) => [
          await daily(first, window, call?.signal),
          await daily(second, window, call?.signal),
        ],
      },
    },
  } satisfies DataProvider;
}

/** One exchange's listings by trading symbol, from Upstox's public instrument file. */
async function loadTable(mic: string, fetchImpl: typeof globalThis.fetch): Promise<Map<string, Listing>> {
  const venue = VENUES[mic] as { file: string; segment: string; venue: string };
  let response: Response;
  try {
    response = await fetchImpl(`${INSTRUMENTS}/${venue.file}.json.gz`, {
      signal: AbortSignal.timeout(REQUEST_MS.upstox),
    });
  } catch {
    throw new DataError("unavailable", "Upstox's instrument file could not be reached.", {
      source: NAME,
    });
  }
  if (!response.ok || !response.body) {
    throw new DataError("unavailable", `Upstox's instrument file answered ${response.status}.`, {
      source: NAME,
      status: response.status,
    });
  }
  const text = await new Response(response.body.pipeThrough(new DecompressionStream("gzip"))).text();
  let rows: unknown;
  try {
    rows = JSON.parse(text);
  } catch {
    throw new DataError("unavailable", "Upstox's instrument file is not read as JSON.", {
      source: NAME,
    });
  }
  const table = new Map<string, Listing>();
  for (const raw of Array.isArray(rows) ? rows : []) {
    const row = instrumentRow.safeParse(raw);
    if (!row.success) continue;
    const { segment, instrument_type, trading_symbol, instrument_key, name } = row.data;
    if (segment !== venue.segment || !trading_symbol || !instrument_key) continue;
    const symbol = trading_symbol.toUpperCase();
    // The plain equity row wins over another instrument type of the same symbol.
    if (!table.has(symbol) || instrument_type === "EQ") {
      table.set(symbol, { key: instrument_key, symbol, name: name ?? symbol, venue: venue.venue });
    }
  }
  return table;
}

function quote(listing: Listing, row: z.infer<typeof quoteAnswer>["data"][string], now: Date): Quote {
  const live = row.live_ohlc;
  const previous = row.prev_ohlc?.close ?? null;
  const price = row.last_price ?? live?.close ?? null;
  const today = istDate(now);
  return {
    instrument: { key: listing.symbol, name: listing.name, venue: listing.venue, currency: "INR" },
    quote_kind: "last",
    price,
    price_basis: "as traded",
    price_time: null,
    session_date: today,
    market_state: null,
    previous_close: previous,
    change: price !== null && previous !== null ? price - previous : null,
    change_percent:
      price !== null && previous !== null && previous !== 0 ? ((price - previous) / previous) * 100 : null,
    day: {
      open: live?.open ?? null,
      high: live?.high ?? null,
      low: live?.low ?? null,
      volume: live?.volume ?? null,
    },
    range_52w: { low: null, high: null },
    market_cap: null,
  };
}

function bars(
  listing: Listing,
  candles: z.infer<typeof candleAnswer>["data"]["candles"],
  { from, to }: { from: string; to: string },
  now: Date,
): DailyBars {
  const today = istDate(now);
  const shown: DailyBar[] = candles
    .map(([ts, open, high, low, close, volume]) => ({
      date: ts.slice(0, 10),
      open,
      high,
      low,
      close,
      volume,
      // A completed session's bar is final; today's is not returned at all.
      revision: "final" as const,
    }))
    .filter((bar) => bar.date >= from && bar.date <= to && bar.date < today)
    .sort((a, b) => a.date.localeCompare(b.date));
  return {
    instrument: { key: listing.symbol, name: listing.name, venue: listing.venue, currency: "INR" },
    price_basis: "as traded (not adjusted for splits or dividends)",
    bars: shown,
    coverage: {
      from: shown[0]?.date ?? null,
      through: shown.at(-1)?.date ?? null,
      // Upstox does not say whether every session is accounted for.
      complete: null,
      missing_sessions: 0,
    },
    earlier_end: shown.length ? addDays(from, -1) : null,
  };
}

/** The date in India (both venues keep IST) at `instant`. */
function istDate(instant: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(instant);
}
