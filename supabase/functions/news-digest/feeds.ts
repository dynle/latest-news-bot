import { XMLParser } from "fast-xml-parser";

export const topics = [
  "World",
  "Japan",
  "Korea",
  "IT",
  "Autonomous driving",
] as const;
export type Topic = typeof topics[number];

export interface Feed {
  publisher: string;
  topic: Topic;
  url: string;
  domain: string;
}

export const feeds: Feed[] = [
  {
    publisher: "BBC",
    topic: "World",
    url: "https://feeds.bbci.co.uk/news/world/rss.xml",
    domain: "bbc.co.uk",
  },
  {
    publisher: "NHK",
    topic: "Japan",
    url: "https://news.web.nhk/n-data/conf/na/rss/cat0.xml",
    domain: "news.web.nhk",
  },
  {
    publisher: "Yonhap",
    topic: "Korea",
    url: "https://www.yna.co.kr/rss/news.xml",
    domain: "yna.co.kr",
  },
  {
    publisher: "TechCrunch",
    topic: "IT",
    url: "https://techcrunch.com/feed/",
    domain: "techcrunch.com",
  },
  {
    publisher: "The Verge",
    topic: "IT",
    url: "https://www.theverge.com/rss/index.xml",
    domain: "theverge.com",
  },
  {
    publisher: "TechCrunch (autonomous vehicles)",
    topic: "Autonomous driving",
    url: "https://techcrunch.com/tag/autonomous-vehicles/feed/",
    domain: "techcrunch.com",
  },
  {
    publisher: "Electrek",
    topic: "Autonomous driving",
    url: "https://electrek.co/feed/",
    domain: "electrek.co",
  },
];

export interface Article {
  url: string;
  publisher: string;
  topic: Topic;
  title: string;
  description: string;
  published_at: string | null;
}

const parser = new XMLParser({
  ignoreAttributes: false,
  removeNSPrefix: true,
  parseTagValue: false,
  isArray: (name) => name === "item" || name === "entry",
});

interface FeedLink {
  "@_href"?: string;
  "@_rel"?: string;
  "#text"?: string;
}

interface Entry {
  title?: string | FeedLink;
  description?: string | FeedLink;
  summary?: string | FeedLink;
  pubDate?: string;
  published?: string;
  updated?: string;
  date?: string;
  link?: string | FeedLink | (string | FeedLink)[];
}

function plain(value: string | FeedLink | undefined): string {
  return (typeof value === "string" ? value : value?.["#text"] ?? "")
    .replace(/<[^>]*>/g, " ").replace(/&nbsp;|&#160;/gi, " ")
    .replace(/\s+/gu, " ").trim();
}

export function publisherUrl(value: string, feed: Feed): string | null {
  if (!value) return null;
  try {
    const url = new URL(value, feed.url);
    const domains = feed.publisher === "NHK"
      ? ["news.web.nhk", "nhk.or.jp"]
      : feed.publisher === "BBC"
      ? ["bbc.co.uk", "bbc.com"]
      : [feed.domain];
    if (
      !["https:", "http:"].includes(url.protocol) || url.username ||
      url.password || url.port ||
      !domains.some((domain) =>
        url.hostname === domain || url.hostname.endsWith("." + domain)
      )
    ) {
      return null;
    }
    url.hash = "";
    for (const key of [...url.searchParams.keys()]) {
      if (/^(utm_|fbclid$|gclid$)/i.test(key)) url.searchParams.delete(key);
    }
    return url.href.length <= 1200 ? url.href : null;
  } catch {
    return null;
  }
}

export function parseFeed(xml: string, feed: Feed): Article[] {
  if (/<!DOCTYPE/i.test(xml)) throw new Error("Feed contains a DOCTYPE");
  const parsed = parser.parse(xml, true);
  const entries: Entry[] | undefined = parsed.rss?.channel?.item ??
    parsed.feed?.entry ?? parsed.RDF?.item;
  if (
    parsed.rss?.channel === undefined && parsed.feed === undefined &&
    parsed.RDF === undefined
  ) {
    throw new Error("Response is not an RSS or Atom feed");
  }

  return (entries ?? []).flatMap((entry) => {
    const links = Array.isArray(entry.link) ? entry.link : [entry.link];
    const url = links.map((link) => {
      if (typeof link === "string") return publisherUrl(link.trim(), feed);
      if (link?.["@_rel"] && link["@_rel"] !== "alternate") return null;
      return publisherUrl(link?.["@_href"] ?? link?.["#text"] ?? "", feed);
    }).find(Boolean);
    const title = plain(entry.title).slice(0, 300);
    const published = Date.parse(
      entry.pubDate ?? entry.published ?? entry.date ?? entry.updated ?? "",
    );
    if (!url || !title) return [];
    return [{
      url,
      title,
      publisher: feed.publisher,
      topic: feed.topic,
      description: plain(entry.description ?? entry.summary).slice(0, 700),
      published_at: Number.isFinite(published)
        ? new Date(published).toISOString()
        : null,
    }];
  });
}

export async function collectFeeds(
  sources: readonly Feed[],
  fetcher: typeof fetch,
): Promise<{ articles: Article[]; failed: string[] }> {
  const results = await Promise.allSettled(sources.map(async (feed) => {
    const response = await fetcher(feed.url, {
      headers: {
        accept:
          "application/rss+xml, application/atom+xml, application/xml, text/xml, */*",
      },
      signal: AbortSignal.timeout(12_000),
    });
    if (!response.ok) throw new Error("Feed HTTP " + response.status);
    return parseFeed(await response.text(), feed);
  }));

  const articles = new Map<string, Article>();
  const failed: string[] = [];
  results.forEach((result, index) => {
    if (result.status === "rejected") failed.push(sources[index].publisher);
    else for (const article of result.value) articles.set(article.url, article);
  });
  return { articles: [...articles.values()], failed };
}
