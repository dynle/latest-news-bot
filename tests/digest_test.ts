import {
  deepStrictEqual as equal,
  ok,
  rejects,
  throws,
} from "node:assert/strict";
import {
  makeMessage,
  selectStories,
} from "../supabase/functions/news-digest/editorial.ts";
import {
  type Article,
  type Feed,
  parseFeed,
} from "../supabase/functions/news-digest/feeds.ts";
import {
  createHandler,
  digestDate,
  preparationCutoff,
} from "../supabase/functions/news-digest/handler.ts";

const source: Feed = {
  publisher: "Test Publisher",
  topic: "World",
  url: "https://news.example.test/feed",
  domain: "example.test",
};
const rss = `<rss version="2.0"><channel><item>
  <title>Research &amp; policy</title>
  <link>https://news.example.test/article?id=42&amp;utm_source=rss#top</link>
  <description><![CDATA[<p>New <b>standards</b> announced</p>]]></description>
  <pubDate>Sun, 06 Dec 2026 08:00:00 +0900</pubDate>
</item></channel></rss>`;
const article: Article = {
  url: "https://news.example.test/article?id=42",
  title: "Research & policy",
  publisher: source.publisher,
  topic: "World",
  description: "New standards announced",
  published_at: "2026-12-05T23:00:00.000Z",
};

Deno.test("parses RSS markup, CDATA, links, and publication time", () => {
  equal(parseFeed(rss, source), [article]);
  equal(parseFeed("<rss><channel/></rss>", source), []);
  throws(() => parseFeed("<html>Unavailable</html>", source), /RSS or Atom/);
  throws(() => parseFeed("<rss><channel></rss>", source));
});

Deno.test("parses namespaced Atom and only accepts publisher links", () => {
  const atom = `<feed xmlns="http://www.w3.org/2005/Atom">
    <entry><title>Japan update</title><link rel="self" href="/feed"/>
      <link href="https://example.test.evil.test/story" /><link rel="alternate" href="/japan"/>
      <summary>New policy</summary><updated>2026-12-06T00:00:00Z</updated>
    </entry>
    <entry><title>Off-site</title><link href="https://other.test/story"/></entry>
    <entry><title>Invalid scheme</title><link href="javascript:example"/></entry>
    <entry><title>Missing link</title></entry>
  </feed>`;
  equal(parseFeed(atom, source), [{
    ...article,
    title: "Japan update",
    url: "https://news.example.test/japan",
    description: "New policy",
    published_at: "2026-12-06T00:00:00.000Z",
  }]);
});

const candidates = Array.from({ length: 10 }, (_, id) => ({
  ...article,
  title: `Story ${id}`,
  url: `https://news.example.test/story/${id}`,
}));
const selected = (articleId: number, coverageIds: number[] = []) => ({
  articleId,
  coverageIds,
  headline: `주요 뉴스 ${articleId}`,
  summary: "새로운 정책이 발표됐습니다.",
});
const geminiResponse = (
  World: unknown[],
  Japan: unknown[] = [],
  Korea: unknown[] = [],
) =>
  Response.json({
    candidates: [{
      content: { parts: [{ text: JSON.stringify({ World, Japan, Korea }) }] },
    }],
  });

Deno.test("deduplicates repeated titles and overlapping Gemini coverage", async () => {
  const fetcher: typeof fetch = (_url, request) => {
    const input = JSON.parse(String(request?.body));
    equal(JSON.parse(input.contents[0].parts[0].text).length, 10);
    ok(input.systemInstruction.parts[0].text.includes("same event"));
    return Promise.resolve(geminiResponse([
      selected(0, [1]),
      selected(1, [0, 2]),
      selected(2),
      selected(3),
      { ...selected(4), headline: "주요 뉴스 3" },
      selected(99),
    ]));
  };
  const stories = await selectStories(
    [...candidates, {
      ...candidates[0],
      title: "Story 0!",
      url: "https://news.example.test/duplicate",
    }],
    "test",
    "gemini-test",
    fetcher,
  );
  equal(stories.map(({ url }) => url), [candidates[0].url, candidates[3].url]);
});

Deno.test("fills three slots per region with distinct events and ranked backups", async () => {
  const fetcher: typeof fetch = () =>
    Promise.resolve(geminiResponse(
      [selected(0, [1]), selected(2), selected(3), selected(4)],
      [selected(1), selected(4), selected(5), selected(6)],
      [selected(7), selected(8), selected(9)],
    ));
  const stories = await selectStories(
    candidates,
    "test",
    "gemini-test",
    fetcher,
  );
  equal(stories.map(({ region, url }) => [region, url]), [
    ["World", candidates[0].url],
    ["World", candidates[2].url],
    ["World", candidates[3].url],
    ["Japan", candidates[4].url],
    ["Japan", candidates[5].url],
    ["Japan", candidates[6].url],
    ["Korea", candidates[7].url],
    ["Korea", candidates[8].url],
    ["Korea", candidates[9].url],
  ]);
});

Deno.test("rejects Gemini output with no valid source or Korean story", async () => {
  const fetcher: typeof fetch = () =>
    Promise.resolve(geminiResponse([
      selected(999),
      { ...selected(0), headline: "English" },
    ]));
  await rejects(
    selectStories(candidates, "test", "gemini-test", fetcher),
    /no valid stories/,
  );
});

Deno.test("builds one Flex bubble with bold headings, region spacing and direct links", () => {
  const stories = [
    {
      region: "Korea" as const,
      headline: "한국 소식",
      summary: "소식을 전했습니다.",
      url: candidates[0].url,
    },
    {
      region: "World" as const,
      headline: "세계 소식",
      summary: "회담을 열었습니다.",
      url: candidates[1].url,
    },
  ];
  const message = makeMessage("2026-12-06", stories);
  equal(message.type, "flex");
  equal(message.contents.type, "bubble");
  const sections = message.contents.body.contents;
  equal(sections.map((section) => section.contents[0]), [
    { type: "text", text: "🌍 World", weight: "bold" },
    { type: "text", text: "🇯🇵 Japan", weight: "bold" },
    { type: "text", text: "🇰🇷 Korea", weight: "bold" },
  ]);
  equal(sections.map((section) => section.margin), [undefined, "18px", "18px"]);
  equal(sections[0].contents[1], {
    type: "box",
    layout: "vertical",
    margin: "sm",
    contents: [
      { type: "text", text: "• 세계 소식", weight: "bold", wrap: true },
      { type: "text", text: "회담을 열었습니다.", size: "sm", wrap: true },
      {
        type: "text",
        text: "원문 보기",
        decoration: "underline",
        size: "sm",
        color: "#1458AA",
        action: { type: "uri", label: "원문 보기", uri: candidates[1].url },
      },
    ],
  });
});

Deno.test("maps weekend JST and KST runs across the UTC date boundary", () => {
  equal(preparationCutoff("2026-12-06"), "2026-12-05T23:57:00.000Z");
  equal(digestDate(new Date("2026-12-05T14:59:00Z")), "2026-12-05");
  for (
    const instant of [
      "2026-12-05T23:57Z",
      "2026-12-06T00:00Z",
      "2026-12-06T00:05Z",
      "2026-12-06T00:15Z",
    ]
  ) {
    equal(digestDate(new Date(instant)), "2026-12-06");
    const seoul = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Seoul",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    equal(seoul.format(new Date(instant)), "2026-12-06");
  }
});

Deno.test("hourly collect, Sunday prepare and send, timeout and idempotent retry", async () => {
  let time = new Date("2026-12-05T23:00:00Z");
  let articles: Article[] = [];
  let saved:
    | { digest_date: string; payload: unknown; retry_key: string }
    | undefined;
  let lastSlot = 0;
  let accepted = false;
  let geminiCalls = 0;
  const pushes: { key: string | null; body: string }[] = [];
  const results: string[] = [];
  const key = "b9295805-0054-4db1-bf90-d31b0e8a7ec6";

  const fetcher: typeof fetch = (input, init) => {
    const url = new URL(String(input));
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (url.href === source.url) return Promise.resolve(new Response(rss));
    if (url.href === "https://unavailable.test/rss") {
      return Promise.resolve(new Response("", { status: 503 }));
    }
    if (url.hostname === "generativelanguage.googleapis.com") {
      geminiCalls++;
      const stories = [{
        ...selected(0),
        url: "https://wrong.test/from-model",
      }];
      return Promise.resolve(geminiResponse(stories));
    }
    if (url.hostname === "api.line.me") {
      ok(
        saved,
        "the message and retry key must exist before attempting delivery",
      );
      pushes.push({
        key: new Headers(init?.headers).get("x-line-retry-key"),
        body: String(init?.body),
      });
      equal(body, saved.payload);
      equal(pushes.at(-1)?.key, saved.retry_key);
      if (pushes.length === 1) {
        return Promise.reject(new DOMException("Timed out", "TimeoutError"));
      }
      return Promise.resolve(
        new Response(null, {
          status: 409,
          headers: { "x-line-accepted-request-id": "original-request" },
        }),
      );
    }
    equal(url.origin, "https://db.example.test");
    switch (url.pathname.split("/").at(-1)) {
      case "store_news_articles":
        articles = body.articles;
        return Promise.resolve(Response.json(null));
      case "news_candidates":
        equal(body.cutoff, "2026-12-05T23:57:00.000Z");
        return Promise.resolve(Response.json(articles));
      case "news_digests":
        if (body) saved = { ...body, retry_key: key };
        return Promise.resolve(
          Response.json(saved ? [{ digest_date: saved.digest_date }] : []),
        );
      case "claim_news_delivery":
        equal(body.day, "2026-12-06");
        if (!saved || body.slot <= lastSlot || accepted) {
          return Promise.resolve(Response.json([]));
        }
        lastSlot = body.slot;
        return Promise.resolve(Response.json([saved]));
      case "finish_news_delivery":
        results.push(body.outcome);
        accepted = body.outcome === "accepted";
        return Promise.resolve(Response.json(null));
      default:
        throw new Error("Unexpected request: " + url.href);
    }
  };
  const handler = createHandler({
    databaseUrl: "https://db.example.test",
    databaseKey: "db-test",
    cronSecret: "cron-test",
    geminiKey: "gemini-key",
    geminiModel: "gemini-test",
    lineToken: "line-test",
    lineRecipient: "user-test",
    sources: [source, {
      ...source,
      url: "https://unavailable.test/rss",
      publisher: "Unavailable",
    }],
    fetcher,
    now: () => time,
  });
  const job = (action: string, slot?: number, secret = "cron-test") =>
    handler(
      new Request(
        "https://edge.example.test/news-digest",
        {
          method: "POST",
          headers: { "x-cron-secret": secret },
          body: JSON.stringify({ action, slot }),
        },
      ),
    );

  equal((await job("collect", undefined, "wrong")).status, 401);
  equal(await (await job("collect")).json(), {
    collected: 1,
    failed: ["Unavailable"],
  });
  time = new Date("2026-12-05T23:57:00Z");
  equal(await (await job("prepare")).json(), { prepared: true, stories: 1 });
  equal(await (await job("prepare")).json(), {
    prepared: false,
    reason: "already prepared",
  });
  equal(geminiCalls, 1);
  ok(JSON.stringify(saved).includes(article.url));
  ok(!JSON.stringify(saved).includes("wrong.test"));
  time = new Date("2026-12-06T00:00:00Z");
  equal((await job("deliver", 1)).status, 502);
  equal(await (await job("deliver", 1)).json(), { attempted: false });
  time = new Date("2026-12-06T00:05:00Z");
  equal(await (await job("deliver", 2)).json(), {
    attempted: true,
    outcome: "accepted",
  });
  time = new Date("2026-12-06T00:15:00Z");
  equal(await (await job("deliver", 3)).json(), { attempted: false });
  equal(results, ["temporary", "accepted"]);
  equal(pushes, [pushes[0], pushes[0]]);
});
