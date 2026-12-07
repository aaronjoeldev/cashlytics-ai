import { cache } from "react";
import { db } from "@/lib/db";
import { exchangeRates as exchangeRatesTable } from "@/lib/db/schema";
import {
  currencies,
  exchangeRates as fallbackRates,
  type Currency,
  type ExchangeRateTable,
} from "@/lib/currency";
import { logger } from "@/lib/logger";
import { eq } from "drizzle-orm";

const RATE_QUERY =
  "latest?base=EUR&symbols=USD,JPY,GBP,CNY,CHF,AUD,CAD,HKD,SGD,KRW,MXN,INR,NZD,SEK,NOK,PLN,TRY,ZAR,BRL,DKK";
const FRANKFURTER_URL = `https://api.frankfurter.app/${RATE_QUERY}`;
/** Same ECB reference rates in the same response format, asked only when Frankfurter fails */
const FALLBACK_URL = `https://allratestoday.com/api/compat/frankfurter/${RATE_QUERY}`;

const CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const API_TIMEOUT_MS = 5000;
/** How long a process reuses rates before asking the database again */
const MEMORY_TTL_MS = 60 * 60 * 1000;
/** After the API failed and only stale or fallback rates exist, wait this long before retrying */
const RETRY_AFTER_FAILURE_MS = 15 * 60 * 1000;

interface FrankfurterResponse {
  base: string;
  rates: Record<string, number>;
}

/**
 * Fetches fresh exchange rates from one rate API.
 * Returns null if the API is unreachable or returns invalid data.
 */
async function fetchRatesFrom(url: string, name: string): Promise<Record<string, number> | null> {
  try {
    const response = await fetch(url, {
      next: { revalidate: 0 }, // disable Next.js caching — we manage TTL ourselves
      // Every page computes with these rates, so a slow API must not hold up rendering
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });

    if (!response.ok) {
      logger.warn(`${name} API returned status ${response.status}`, "fetchRatesFromApi");
      return null;
    }

    const data: FrankfurterResponse = await response.json();

    if (!data?.rates || typeof data.rates !== "object") {
      logger.warn(`${name} API returned unexpected format`, "fetchRatesFromApi");
      return null;
    }

    return data.rates;
  } catch (error) {
    logger.error(`Failed to fetch from ${name} API`, "fetchRatesFromApi", error);
    return null;
  }
}

/**
 * Fetches fresh exchange rates from Frankfurter, then from the fallback host.
 * Returns null if both are unreachable or return invalid data.
 */
async function fetchRatesFromApi(): Promise<Record<string, number> | null> {
  return (
    (await fetchRatesFrom(FRANKFURTER_URL, "Frankfurter")) ??
    (await fetchRatesFrom(FALLBACK_URL, "Fallback rate"))
  );
}

/**
 * Loads all rates from the DB cache (base = EUR).
 * Returns null when the table is empty.
 */
async function loadRatesFromDb(): Promise<Record<Currency, number> | null> {
  try {
    const rows = await db
      .select()
      .from(exchangeRatesTable)
      .where(eq(exchangeRatesTable.baseCurrency, "EUR"));

    if (rows.length === 0) return null;

    const rates: Partial<Record<Currency, number>> = { EUR: 1 };
    for (const row of rows) {
      const target = row.targetCurrency as Currency;
      if (currencies.includes(target)) {
        rates[target] = parseFloat(row.rate);
      }
    }

    // Only return when all supported currencies are present
    const allPresent = currencies.every((c) => c === "EUR" || rates[c] !== undefined);
    return allPresent ? (rates as Record<Currency, number>) : null;
  } catch (error) {
    logger.error("Failed to load rates from DB", "loadRatesFromDb", error);
    return null;
  }
}

/**
 * Checks whether the cached DB rates are older than CACHE_TTL_MS.
 * Returns true when a refresh is needed (or when no row is found).
 */
async function isCacheStale(): Promise<boolean> {
  try {
    const rows = await db
      .select({ fetchedAt: exchangeRatesTable.fetchedAt })
      .from(exchangeRatesTable)
      .where(eq(exchangeRatesTable.baseCurrency, "EUR"))
      .limit(1);

    if (rows.length === 0) return true;

    const age = Date.now() - new Date(rows[0].fetchedAt).getTime();
    return age > CACHE_TTL_MS;
  } catch (error) {
    logger.error("Failed to check cache staleness", "isCacheStale", error);
    return true; // assume stale on error → triggers a fresh fetch
  }
}

/**
 * Persists fresh rates to the DB using an UPSERT strategy.
 * baseCurrency is always EUR; EUR → EUR (rate 1.0) is not stored.
 */
async function saveRatesToDb(rates: Record<string, number>): Promise<void> {
  try {
    const now = new Date();
    const upserts = Object.entries(rates).map(([target, rate]) =>
      db
        .insert(exchangeRatesTable)
        .values({
          baseCurrency: "EUR",
          targetCurrency: target,
          rate: rate.toString(),
          fetchedAt: now,
        })
        .onConflictDoUpdate({
          target: [exchangeRatesTable.baseCurrency, exchangeRatesTable.targetCurrency],
          set: {
            rate: rate.toString(),
            fetchedAt: now,
          },
        })
    );

    await Promise.all(upserts);
  } catch (error) {
    logger.error("Failed to save rates to DB", "saveRatesToDb", error);
  }
}

type LoadedRates = { rates: ExchangeRateTable; fresh: boolean };

/**
 * Loads rates from the database cache or the API.
 * Priority: fresh DB cache → API → stale DB cache → hardcoded fallback.
 */
async function loadRates(): Promise<LoadedRates> {
  try {
    const stale = await isCacheStale();

    if (!stale) {
      const dbRates = await loadRatesFromDb();
      if (dbRates) return { rates: dbRates, fresh: true };
    }

    // Cache is stale (or empty) → try to fetch fresh rates
    const apiRates = await fetchRatesFromApi();

    if (apiRates) {
      await saveRatesToDb(apiRates);
      const result: Record<Currency, number> = { EUR: 1 } as Record<Currency, number>;
      for (const c of currencies) {
        if (c === "EUR") continue;
        result[c] = apiRates[c] ?? fallbackRates[c];
      }
      return { rates: result, fresh: true };
    }

    // API unreachable → try stale DB data
    logger.warn("Frankfurter API unavailable — falling back to DB cache", "getAllRates");
    const staleDbRates = await loadRatesFromDb();
    if (staleDbRates) return { rates: staleDbRates, fresh: false };

    // No DB data at all → hardcoded fallback
    logger.warn("DB cache empty — using hardcoded fallback rates", "getAllRates");
    return { rates: { ...fallbackRates }, fresh: false };
  } catch (error) {
    logger.error("getAllRates failed unexpectedly", "getAllRates", error);
    return { rates: { ...fallbackRates }, fresh: false };
  }
}

let memory: { rates: ExchangeRateTable; until: number } | null = null;
let pending: Promise<ExchangeRateTable> | null = null;

/**
 * Returns all current rates (base = EUR). Kept in memory for an hour, so pages do not query the
 * database each time; without API access the stale or fallback rates are reused for 15 minutes
 * before the API is tried again. Concurrent callers share one load.
 */
export async function getAllRates(): Promise<ExchangeRateTable> {
  if (memory && memory.until > Date.now()) return memory.rates;
  pending ??= loadRates()
    .then(({ rates, fresh }) => {
      memory = { rates, until: Date.now() + (fresh ? MEMORY_TTL_MS : RETRY_AFTER_FAILURE_MS) };
      return rates;
    })
    .finally(() => {
      pending = null;
    });
  return pending;
}

/** Rates for the current request; every server action and page in one request uses the same. */
export const getRates = cache(getAllRates);
