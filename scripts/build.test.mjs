// scripts/build.mjs の単体テスト(ネットワーク不要)。実行: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  enrichSource,
  extractPageMeta,
  getOffsetFromTimezoneName,
  getTemplateData,
  htmlToText,
  parseConfig,
  renderAtom,
  renderHtml,
} from "./build.mjs";

const NOW = Date.parse("2026-12-27T12:00:00Z");
const daysAgo = (days) => new Date(NOW - days * 86400000);

const rss = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:media="http://search.yahoo.com/mrss/">
<channel><title>Test RSS</title><link>https://example.com/</link>
<item><title>A &amp; B</title><link>https://example.com/a</link><guid>a-guid</guid>
  <pubDate>${daysAgo(1).toUTCString()}</pubDate><dc:creator>Alice</dc:creator>
  <enclosure url="/thumb.jpg" type="image/jpeg" length="1"/><description>&lt;p&gt;Hello&lt;/p&gt;</description></item>
<item><title>No description</title><link>/relative</link><pubDate>${daysAgo(2).toUTCString()}</pubDate></item>
<item><title>Too old</title><link>https://example.com/old</link><pubDate>${daysAgo(40).toUTCString()}</pubDate></item>
</channel></rss>`;

const config = parseConfig("sources:\n  - href: https://example.com/feed.xml\ncacheUrl: https://example.github.io/rss/cache.json\n", {});

test("parseConfig は osmosfeed と同じ既定値を使う", () => {
  assert.equal(config.cacheMaxDays, 30);
  assert.equal(config.siteTitle, "osmos::feed");
  assert.equal(config.timezoneOffset, 0);
  assert.equal(parseConfig("sources:\n  - href: https://例え.jp/フィード\n", {}).sources[0].href, "https://%E4%BE%8B%E3%81%88.jp/%E3%83%95%E3%82%A3%E3%83%BC%E3%83%89");
});

test("getOffsetFromTimezoneName は UTC − 現地時刻(分)を返す", () => {
  assert.equal(getOffsetFromTimezoneName("Asia/Tokyo", new Date(NOW)), -540);
  assert.equal(getOffsetFromTimezoneName("UTC", new Date(NOW)), 0);
});

test("extractPageMeta は meta タグと語数を取り出す", () => {
  const meta = extractPageMeta(`<html><head>
    <meta name="description" content="plain">
    <meta property="og:description" content="OG &amp; &lt;b&gt;desc&lt;/b&gt;">
    <meta property="og:image" content="https://example.com/og.jpg">
    <meta property="article:published_time" content="2026-12-20T00:00:00Z">
    </head><body><p>one two three</p></body></html>`);
  assert.equal(meta.description, "OG & desc");
  assert.equal(meta.imageUrl, "https://example.com/og.jpg");
  assert.equal(meta.publishedTime.toISOString(), "2026-12-20T00:00:00.000Z");
  assert.ok(meta.wordCount >= 3);
  assert.equal(extractPageMeta(`<meta name="description" content="fallback">`).description, "fallback");
  assert.equal(extractPageMeta(`<meta property="article:published_time" content="nope">`).publishedTime, null);
});

test("htmlToText はタグを除き実体参照を戻す", () => {
  assert.equal(htmlToText("<p>a</p><p>b &amp; c</p>"), "a\nb & c");
});

test("enrichSource は新しい記事を取り込み、古い記事を落とす", async () => {
  const enriched = [];
  const source = await enrichSource({
    source: config.sources[0],
    cache: { sources: [] },
    config,
    now: NOW,
    download: async () => rss,
    enrich: async (link) => {
      enriched.push(link);
      return { description: "from page", wordCount: 900, publishedTime: null, imageUrl: "https://example.com/og.jpg" };
    },
  });
  assert.equal(source.title, "Test RSS");
  assert.equal(source.siteUrl, "https://example.com/");
  assert.deepEqual(
    source.articles.map((article) => article.link),
    ["https://example.com/a", "https://example.com/relative"],
  );
  const [a, relative] = source.articles;
  assert.equal(a.id, "a-guid");
  assert.equal(a.author, "Alice");
  assert.equal(a.imageUrl, "https://example.com/thumb.jpg"); // フィードの画像を優先
  assert.equal(a.wordCount, 900);
  assert.equal(relative.description, "from page"); // フィードに説明がなければ記事ページから
  assert.equal(relative.id, "https://example.com/relative");
  assert.equal(enriched.length, 3);
});

test("enrichSource はキャッシュ済みの記事を取り直さず、取得失敗時はキャッシュを返す", async () => {
  const cached = {
    title: "Cached",
    feedUrl: config.sources[0].href,
    siteUrl: null,
    articles: [{ id: "x", author: null, description: "", link: "https://example.com/a", publishedOn: daysAgo(1).toISOString(), title: "A", wordCount: 1, imageUrl: null }],
  };
  const enriched = [];
  const source = await enrichSource({
    source: config.sources[0],
    cache: { sources: [cached] },
    config,
    now: NOW,
    download: async () => rss,
    enrich: async (link) => {
      enriched.push(link);
      return { description: null, wordCount: null, publishedTime: null, imageUrl: null };
    },
  });
  assert.ok(!enriched.includes("https://example.com/a"));
  assert.equal(source.articles.length, 2);

  const failed = { source: config.sources[0], config, now: NOW, download: async () => Promise.reject(new Error("x")) };
  assert.equal(await enrichSource({ ...failed, cache: { sources: [cached] } }), cached);
  assert.equal(await enrichSource({ ...failed, cache: { sources: [] } }), null);
});

test("テンプレートデータは日付ごと・フィードごとにまとめ、atom も書き出せる", () => {
  const sources = [
    {
      title: "S",
      feedUrl: "https://example.com/feed.xml",
      siteUrl: "https://example.com/",
      articles: [
        { id: "non-url-guid", author: null, description: "<p>d</p>", link: "https://example.com/2", publishedOn: "2026-12-26T16:00:00.000Z", title: "Two", wordCount: 600, imageUrl: null },
        { id: "https://example.com/1", author: null, description: "", link: "https://example.com/1", publishedOn: "2026-12-26T14:00:00.000Z", title: "", wordCount: null, imageUrl: null },
      ],
    },
  ];
  const jst = { ...config, timezoneOffset: -540 };
  const data = getTemplateData(sources, jst, new Date(NOW));
  // 日本時間では 12/27 01:00 と 12/26 23:00 で別の日になる
  assert.deepEqual(data.dates.map((date) => date.isoOffsetPublishDate), ["2026-12-27", "2026-12-26"]);
  assert.equal(data.dates[0].sources[0].articles[0].readingTimeInMin, 2);
  assert.equal(data.dates[1].sources[0].articles[0].title, "Untitled");
  assert.equal(data.dates[1].sources[0].articles[0].description, "No content preview");

  const html = renderHtml({
    templateText: "{{siteTitle}}|{{#each dates}}{{isoOffsetPublishDate}}:{{#each sources}}{{#each articles}}{{title}};{{/each}}{{/each}}{{/each}}<!-- %x.html% -->",
    snippets: [{ replaceFrom: "<!-- %x.html% -->", replaceTo: "$&snippet" }],
    data,
  });
  assert.equal(html, "osmos::feed|2026-12-27:Two;2026-12-26:Untitled;$&snippet");

  const atom = renderAtom(sources, jst, new Date(NOW));
  assert.match(atom, /<id>non-url-guid<\/id>/);
  assert.match(atom, /<link rel="alternate" href="https:\/\/example.github.io\/rss\/index.html"\/>/);
});
