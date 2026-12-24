import { makeMessage, selectStories } from "./editorial.ts";
import { type Article, collectFeeds, type Feed, feeds } from "./feeds.ts";

const zone = "Asia/Tokyo"; // Asia/Seoul uses the same UTC+09:00 schedule.
const dateFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: zone,
  year: "numeric",
  day: "2-digit",
  month: "2-digit",
});

export function digestDate(now: Date): string {
  const parts = Object.fromEntries(
    dateFormatter.formatToParts(now).map(({ type, value }) => [type, value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}`;
}

export function preparationCutoff(date: string): string {
  return new Date(`${date}T08:57:00+09:00`).toISOString();
}

interface Options {
  databaseUrl: string;
  databaseKey: string;
  cronSecret: string;
  geminiKey: string;
  geminiModel: string;
  lineToken: string;
  lineRecipient: string;
  sources?: readonly Feed[];
  fetcher?: typeof fetch;
  now?: () => Date;
}

type Outcome = "accepted" | "temporary" | "permanent";

export function createHandler(options: Options) {
  const fetcher = options.fetcher ?? fetch;
  const now = options.now ?? (() => new Date());
  const rest = new URL("/rest/v1/", options.databaseUrl);

  async function database(path: string, data?: unknown, prefer?: string) {
    const headers: Record<string, string> = {
      apikey: options.databaseKey,
      "content-type": "application/json",
    };
    if (!options.databaseKey.startsWith("sb_secret_")) {
      headers.authorization = "Bearer " + options.databaseKey;
    }
    if (prefer) headers.prefer = prefer;
    const response = await fetcher(new URL(path, rest), {
      method: data === undefined ? "GET" : "POST",
      headers,
      body: data === undefined ? undefined : JSON.stringify(data),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      throw new Error(`Postgres ${path.split("?")[0]} HTTP ${response.status}`);
    }
    const body = await response.text();
    return body ? JSON.parse(body) : null;
  }

  async function send(
    payload: unknown,
    retryKey: string,
  ): Promise<{ outcome: Outcome; detail: string }> {
    try {
      const response = await fetcher(
        "https://api.line.me/v2/bot/message/push",
        {
          method: "POST",
          headers: {
            authorization: "Bearer " + options.lineToken,
            "content-type": "application/json",
            "x-line-retry-key": retryKey,
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(15_000),
        },
      );
      const previouslyAccepted = response.status === 409 &&
        response.headers.has("x-line-accepted-request-id");
      const outcome = response.ok || previouslyAccepted
        ? "accepted"
        : response.status >= 500
        ? "temporary"
        : "permanent";
      await response.body?.cancel().catch(() => {});
      return { outcome, detail: "LINE HTTP " + response.status };
    } catch {
      return {
        outcome: "temporary",
        detail: "LINE transport failure or timeout",
      };
    }
  }

  return async (request: Request): Promise<Response> => {
    if (request.method !== "POST") {
      return Response.json({ error: "Use POST" }, { status: 405 });
    }
    if (
      !options.cronSecret ||
      request.headers.get("x-cron-secret") !== options.cronSecret
    ) {
      return Response.json({ error: "Unauthorized" }, { status: 401 });
    }

    const job = await request.json().catch(() => null);
    const startedAt = now();
    const date = digestDate(startedAt);

    try {
      if (job?.action === "collect") {
        const sources = options.sources ?? feeds;
        const { articles, failed } = await collectFeeds(sources, fetcher);
        if (failed.length === sources.length) {
          throw new Error("All publisher feeds failed");
        }
        if (failed.length) {
          console.warn("Publisher feed collection failed:", failed.join(", "));
        }
        await database("rpc/store_news_articles", { articles });
        return Response.json({ collected: articles.length, failed });
      }

      if (job?.action === "prepare") {
        const existing = await database(
          `news_digests?select=digest_date&digest_date=eq.${date}`,
        );
        if (existing.length) {
          return Response.json({ prepared: false, reason: "already prepared" });
        }
        const rows: Article[] = await database("rpc/news_candidates", {
          cutoff: job.fresh === true
            ? startedAt.toISOString()
            : preparationCutoff(date),
        });
        const stories = await selectStories(
          rows,
          options.geminiKey,
          options.geminiModel,
          fetcher,
        );
        const payload = {
          to: options.lineRecipient,
          messages: [makeMessage(date, stories)],
        };
        const inserted = await database(
          "news_digests?on_conflict=digest_date&select=digest_date",
          { digest_date: date, payload },
          "resolution=ignore-duplicates,return=representation",
        );
        return Response.json({
          prepared: inserted.length > 0,
          stories: stories.length,
        });
      }

      if (job?.action === "deliver" && [1, 2, 3].includes(job.slot)) {
        const [claim] = await database("rpc/claim_news_delivery", {
          day: date,
          slot: job.slot,
        });
        if (!claim) {
          const existing = await database(
            `news_digests?select=digest_date&digest_date=eq.${date}`,
          );
          if (!existing.length) {
            throw new Error("No prepared digest for " + date);
          }
          return Response.json({ attempted: false });
        }
        const { outcome, detail } = await send(claim.payload, claim.retry_key);
        await database("rpc/finish_news_delivery", {
          day: date,
          slot: job.slot,
          outcome,
          detail,
        });
        if (outcome !== "accepted") {
          console.warn(`Digest ${date}, slot ${job.slot}: ${detail}`);
        }
        return Response.json({ attempted: true, outcome }, {
          status: outcome === "accepted" ? 200 : 502,
        });
      }

      return Response.json({ error: "Unknown job" }, { status: 400 });
    } catch (error) {
      console.error(
        error instanceof Error ? error.message : "Digest job failed",
      );
      return Response.json({ error: "Digest job failed" }, { status: 500 });
    }
  };
}
