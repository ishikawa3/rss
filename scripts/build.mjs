#!/usr/bin/env node
/**
 * RSS リーダーのサイトを生成する。
 *
 * 以前は @osmoscraft/osmosfeed 1.15.1(2022年から更新なし)を使っていたが、
 * 本体が 2022年版の cheerio・axios などを1ファイルに同梱しており、依存を
 * 更新しても実際に動くコードが古いままだったため、同じ動作をここに移した。
 *
 * 入力と出力は osmosfeed と同じ:
 *   - osmosfeed.yaml: 購読フィードと設定(cacheUrl / cacheMaxDays / siteTitle / timezone)
 *   - includes/index.hbs: ページのテンプレート(Handlebars)
 *   - includes/*.html: テンプレート内の <!-- %ファイル名% --> を置き換えるスニペット
 *   - static/: public/ にそのままコピーする
 *   - public/: index.html / feed.atom / cache.json を書き出す
 * cache.json の形式も osmosfeed と同じなので、公開中の cache.json をそのまま引き継げる。
 */
import { readFile, writeFile, mkdir, readdir, cp } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import Handlebars from "handlebars";
import yaml from "js-yaml";
import Parser from "rss-parser";
import { Parser as HtmlParser } from "htmlparser2";
import { decodeHTML } from "entities";
import { Feed } from "feed";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CONFIG_FILENAME = "osmosfeed.yaml";
const TEMPLATE_DIR = "includes";
const STATIC_DIR = "static";
const PUBLIC_DIR = "public";
const CACHE_FILENAME = "cache.json";
const FEED_FILENAME = "feed.atom";
const INDEX_FILENAME = "index.html";

const MILLISECONDS_PER_DAY = 86400000;
const SUMMARY_TRIM_ACTIVATION_THRESHOLD = 2048; // characters
const SUMMARY_TRIM_TO_LENGTH = 800; // characters
// 記事ページ1件あたりの読み込み上限。巨大なページでビルドが止まらないようにする
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const NO_ENRICH_URL_PATTERNS = ["^https?://www.youtube.com/watch"]; // 巨大で、クローラ対策もある
const USER_AGENT = "ishikawa3-rss-builder (+https://github.com/ishikawa3/rss)";

const packageJson = JSON.parse(await readFile(path.join(ROOT_DIR, "package.json"), "utf-8"));
export const cliVersion = packageJson.version;

// ---------------------------------------------------------------- config

export function parseConfig(rawText, env = process.env) {
  const userConfig = (rawText ? yaml.load(rawText) : null) ?? {};
  const merged = {
    sources: [],
    cacheUrl: null,
    cacheMaxDays: 30,
    siteTitle: "osmos::feed",
    timezone: null,
    githubServerUrl: env.GITHUB_SERVER_URL ?? null,
    githubRepository: env.GITHUB_REPOSITORY ?? null,
    githubRunId: env.GITHUB_RUN_ID ?? null,
    ...userConfig,
  };
  return {
    ...merged,
    sources: (merged.sources ?? []).map((source) => ({ ...source, href: normalizeUrl(source.href) })),
    timezoneOffset: merged.timezone ? getOffsetFromTimezoneName(merged.timezone) : 0,
  };
}

/** URL 内の非ASCII文字をエンコードする(エンコード済みならそのまま) */
function normalizeUrl(url) {
  return decodeURI(url) !== url ? url : encodeURI(url);
}

/** UTC からのずれ(分)。osmosfeed と同じく UTC − 現地時刻 で、日本なら -540 */
export function getOffsetFromTimezoneName(timezone, now = new Date()) {
  const MS_PER_MINUTE = 60000;
  return (
    Math.floor(new Date(now.toLocaleString("sv", { timeZone: "UTC" })).getTime() / MS_PER_MINUTE) -
    Math.floor(new Date(now.toLocaleString("sv", { timeZone: timezone })).getTime() / MS_PER_MINUTE)
  );
}

// ---------------------------------------------------------------- download

/** 3回まで、タイムアウトを1.5倍ずつ延ばして取り直す(osmosfeed と同じ) */
export async function downloadTextFile(url, { maxAttempts = 3, timeoutInMs = 10000, backoff = 1.5 } = {}) {
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const response = await fetch(url, {
        signal: AbortSignal.timeout(timeoutInMs),
        headers: { "user-agent": USER_AGENT },
        redirect: "follow",
      });
      if (response.status !== 200) throw new Error(`status ${response.status}`);
      return await readBodyWithLimit(response, MAX_RESPONSE_BYTES);
    } catch (error) {
      lastError = error;
      console.log(`[download] ${maxAttempts - attempt} attempts left, error download ${url}`, error?.message ?? error);
      timeoutInMs *= backoff;
    }
  }
  throw new Error(`[download] Limit reached for max number of failed attempts: ${url}`, { cause: lastError });
}

async function readBodyWithLimit(response, maxBytes) {
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new Error(`response larger than ${maxBytes} bytes`);
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

// ---------------------------------------------------------------- cache

export async function getCache({ cacheUrl, localCacheFile }) {
  if (cacheUrl) {
    console.log(`[get-cache] Use remote cache:`, cacheUrl);
    const response = await fetch(cacheUrl, { headers: { "user-agent": USER_AGENT } });
    if (response.status === 404) {
      console.warn(`[get-cache] No cache found: ${cacheUrl}`);
    } else if (!response.ok) {
      throw new Error(`[get-cache] Unexpected cache restore error at ${cacheUrl}: status ${response.status}`);
    } else {
      const data = await response.json();
      if (typeof data !== "object" || !Array.isArray(data?.sources)) throw new Error(`Invalid cache from ${cacheUrl}`);
      console.log(`[get-cache] Pre-build cache restored: ${cacheUrl}`);
      return data;
    }
  }

  // 開発用。ビルドサーバーには public/cache.json はない
  const localCache = await readFile(localCacheFile, "utf-8").catch(() => null);
  if (localCache) {
    console.log(`[get-cache] Use local cache:`, localCacheFile);
    return JSON.parse(localCache);
  }

  console.log(`[get-cache] Use empty cache`);
  return { sources: [], cliVersion };
}

// ---------------------------------------------------------------- feed parsing

const feedParser = new Parser({ customFields: { item: ["media:thumbnail"] } });

function nonEmptyStringOrNull(input) {
  const trimmed = typeof input === "string" ? input.trim() : null;
  return trimmed?.length ? trimmed : null;
}

function resolveRelativeUrl(targetUrl, baseUrl) {
  try {
    return new URL(targetUrl, baseUrl).href;
  } catch {
    return null;
  }
}

/** rss-parser の出力を、ビルドで使う形にそろえる */
export function normalizeFeed(feed, feedUrl) {
  return {
    link: nonEmptyStringOrNull(feed.link),
    title: nonEmptyStringOrNull(feed.title),
    items: feed.items.map((item) => {
      const thumbnailImage = nonEmptyStringOrNull(item["media:thumbnail"]);
      const enclosureImage = item.enclosure?.type?.startsWith("image/") ? nonEmptyStringOrNull(item.enclosure.url) : null;
      const link = nonEmptyStringOrNull(item.link);
      const imageUrl = thumbnailImage ?? enclosureImage;
      return {
        content: nonEmptyStringOrNull(item.contentSnippet),
        creator: nonEmptyStringOrNull(item.creator),
        guid: nonEmptyStringOrNull(item.guid),
        isoDate: nonEmptyStringOrNull(item.isoDate),
        link: link ? resolveRelativeUrl(link, feedUrl) : null,
        summary: nonEmptyStringOrNull(item.summary),
        title: nonEmptyStringOrNull(item.title),
        imageUrl: imageUrl ? resolveRelativeUrl(imageUrl, feedUrl) : null,
        itunes: item.itunes ? { duration: item.itunes.duration } : undefined,
        enclosure: item.enclosure ? { ...item.enclosure } : undefined,
      };
    }),
  };
}

// ---------------------------------------------------------------- article pages

/**
 * 記事ページから説明文・公開日時・画像・語数を取り出す。
 * osmosfeed は cheerio で読んでいたが、必要なのは meta タグと本文テキストだけなので
 * htmlparser2 のストリーミングパーサで済ませる(DOM を作らない)。
 */
export function extractPageMeta(html) {
  const meta = new Map();
  const textParts = [];
  const parser = new HtmlParser(
    {
      onopentag(name, attrs) {
        if (name !== "meta" || attrs.content === undefined) return;
        const key = attrs.property ? `property:${attrs.property}` : attrs.name ? `name:${attrs.name}` : null;
        if (key && !meta.has(key)) meta.set(key, attrs.content);
      },
      ontext(text) {
        textParts.push(text);
      },
    },
    { decodeEntities: true },
  );
  parser.write(html);
  parser.end();

  const wordCount = textParts.join("").split(/\s+/).length;

  let description =
    [meta.get("property:og:description"), meta.get("name:twitter:description"), meta.get("name:description")].find(
      (value) => value?.length,
    ) ?? null;
  description = description ? htmlToText(description) : null;

  let publishedTime = null;
  const publishedTimeString = meta.get("property:article:published_time");
  if (publishedTimeString) {
    const date = new Date(publishedTimeString);
    if (!Number.isNaN(date.getTime())) publishedTime = date;
  }

  return { description, wordCount, publishedTime, imageUrl: meta.get("property:og:image") ?? null };
}

const unenrichableItem = { description: null, wordCount: null, publishedTime: null, imageUrl: null };

async function enrichItem(link) {
  try {
    return extractPageMeta(await downloadTextFile(link));
  } catch {
    console.log(`[enrich] Error enrich ${link}`);
    console.log(`[enrich] Recover: plain content used for ${link}`);
    return unenrichableItem;
  }
}

function isItemEnrichable(item) {
  if (!item.link) return false;
  if (item.itunes) return false;
  return !NO_ENRICH_URL_PATTERNS.some((pattern) => item.link.match(pattern));
}

/**
 * Credit: https://github.com/rbren/rss-parser/blob/master/lib/utils.js
 * rbren + multiple contributors, MIT License(osmosfeed 経由)
 */
export function htmlToText(htmlString) {
  let str = htmlString.replace(
    /([^\n])<\/?(h|br|p|ul|ol|li|blockquote|section|table|tr|div)(?:.|\n)*?>([^\n])/gm,
    "$1\n$3",
  );
  str = str.replace(/<(?:.|\n)*?>/gm, "").trim();
  return decodeHTML(str).trim();
}

function getSummary(parsedItem, enrichedItem) {
  if (parsedItem.summary != null) return parsedItem.summary;
  if (parsedItem.content != null) {
    return parsedItem.content.length > SUMMARY_TRIM_ACTIVATION_THRESHOLD
      ? `${parsedItem.content.slice(0, SUMMARY_TRIM_TO_LENGTH)}…`
      : parsedItem.content;
  }
  return enrichedItem.description ?? "";
}

// ---------------------------------------------------------------- enrich

/**
 * 1つのフィードを取得し、キャッシュ済みの記事と合わせて返す。
 * 取得に失敗したらキャッシュを使い、キャッシュもなければ null(そのフィードは飛ばす)。
 */
export async function enrichSource({ source, cache, config, download = downloadTextFile, enrich = enrichItem, now = Date.now() }) {
  const cachedSource = cache.sources.find((cached) => cached.feedUrl === source.href);
  const startTime = performance.now();

  const xmlString = await download(source.href).catch(() => {
    console.error(`[enrich] Error downloading source ${source.href}`);
    return null;
  });
  if (!xmlString) {
    if (cachedSource) {
      console.log(`[enrich] Error recovery: cache used for ${source.href}`);
      return cachedSource;
    }
    console.log(`[enrich] Error recovery: no cache available. ${source.href} is skipped.`);
    return null;
  }

  const rawFeed = await feedParser.parseString(xmlString).catch((error) => {
    console.error(`[enrich] Parse source failed ${source.href}`);
    throw error;
  });
  const feed = normalizeFeed(rawFeed, source.href);
  const cachedArticles = cachedSource?.articles ?? [];
  const newItems = feed.items.filter((item) => cachedArticles.every((article) => article.link !== item.link));

  const newArticles = (
    await Promise.all(
      newItems.map(async (item) => {
        const link = item.link;
        if (!link) return null;
        // フィードの内容を優先し、記事ページから取った値は補完にだけ使う
        const enrichedItem = isItemEnrichable(item) ? await enrich(link) : unenrichableItem;
        return {
          id: item.guid ?? link,
          author: item.creator ?? null,
          description: getSummary(item, enrichedItem),
          link,
          publishedOn: item.isoDate ?? enrichedItem.publishedTime?.toISOString() ?? new Date(now).toISOString(),
          wordCount: enrichedItem.wordCount,
          title: item.title ?? "Untitled",
          itunes: item.itunes,
          enclosure: item.enclosure,
          imageUrl: item.imageUrl ?? enrichedItem.imageUrl ?? null,
        };
      }),
    )
  ).filter((article) => article !== null);

  const renderedArticles = [...newArticles, ...cachedArticles]
    .filter((article) => {
      const elapsedDays = Math.round((now - new Date(article.publishedOn).getTime()) / MILLISECONDS_PER_DAY);
      return elapsedDays < config.cacheMaxDays && elapsedDays >= 0;
    })
    .sort((a, b) => b.publishedOn.localeCompare(a.publishedOn));

  const seconds = ((performance.now() - startTime) / 1000).toFixed(2);
  console.log(
    `[enrich] ${seconds.padStart(4)}s | ${String(cachedArticles.length).padStart(3)} cached | ${String(
      renderedArticles.length - cachedArticles.length,
    ).padStart(3)} new | ${source.href}`,
  );

  return { title: feed.title ?? null, feedUrl: source.href, siteUrl: feed.link ?? null, articles: renderedArticles };
}

// ---------------------------------------------------------------- template data

function getIsoTimeWithOffset(utcIsoString, offsetInMinutes) {
  return new Date(new Date(utcIsoString).getTime() - offsetInMinutes * 60000).toISOString();
}

function getTimestamps(isoUtcTimestamp, timezoneOffset) {
  return {
    isoUtcPublishTime: isoUtcTimestamp,
    isoOffsetPublishDate: getIsoTimeWithOffset(isoUtcTimestamp, timezoneOffset).split("T")[0],
  };
}

function groupBy(array, selector) {
  const result = new Map();
  for (const item of array) {
    const key = selector(item);
    if (!result.has(key)) result.set(key, [item]);
    else result.get(key).push(item);
  }
  return result;
}

function ensureDisplayString(input, fallback) {
  return input?.length ? input : fallback;
}

function organizeByArticles(enrichedSources, config) {
  return enrichedSources
    .flatMap((source) =>
      source.articles.map((article) => ({
        ...article,
        source,
        isoPublishDate: article.publishedOn.split("T")[0],
        ...getTimestamps(article.publishedOn, config.timezoneOffset),
        title: ensureDisplayString(htmlToText(article.title), "Untitled"),
        description: ensureDisplayString(htmlToText(article.description), "No content preview"),
        readingTimeInMin: Math.round((article.wordCount ?? 0) / 300),
      })),
    )
    .sort((a, b) => b.publishedOn.localeCompare(a.publishedOn));
}

function organizeBySources(enrichedSources, config) {
  const articles = organizeByArticles(enrichedSources, config);
  return [...groupBy(articles, (article) => article.source).entries()].map(([source, articles]) => ({
    ...source,
    ...getTimestamps(articles[0].isoUtcPublishTime, config.timezoneOffset),
    articles,
    dates: [...groupBy(articles, (article) => article.isoOffsetPublishDate)]
      .sort((a, b) => b[0].localeCompare(a[0]))
      .map(([date, articles]) => ({
        isoPublishDate: date,
        ...getTimestamps(articles[0].isoUtcPublishTime, config.timezoneOffset),
        articles,
      })),
  }));
}

function organizeByDates(enrichedSources, config) {
  const articles = organizeByArticles(enrichedSources, config);
  return [...groupBy(articles, (article) => article.isoOffsetPublishDate).entries()]
    .sort((a, b) => b[0].localeCompare(a[0]))
    .map(([date, articles]) => ({
      isoPublishDate: date,
      ...getTimestamps(articles[0].isoUtcPublishTime, config.timezoneOffset),
      articles,
      sources: [...groupBy(articles, (article) => article.source).entries()]
        .sort((a, b) => b[1][0].isoUtcPublishTime.localeCompare(a[1][0].isoUtcPublishTime))
        .map(([source, articles]) => ({
          ...source,
          ...getTimestamps(articles[0].isoUtcPublishTime, config.timezoneOffset),
          articles,
        })),
    }));
}

/** テンプレートに渡すデータ。変数名は osmosfeed と同じ */
export function getTemplateData(enrichedSources, config, now = new Date()) {
  const { githubServerUrl, githubRepository, githubRunId } = config;
  return {
    get dates() {
      return organizeByDates(enrichedSources, config);
    },
    get sources() {
      return organizeBySources(enrichedSources, config);
    },
    get articles() {
      return organizeByArticles(enrichedSources, config);
    },
    cliVersion,
    githubRunUrl:
      githubServerUrl && githubRepository && githubRunId
        ? `${githubServerUrl}/${githubRepository}/actions/runs/${githubRunId}`
        : null,
    siteTitle: config.siteTitle,
    siteBuildTimestamp: now.toISOString(),
    projectUrl: "https://github.com/ishikawa3/rss",
    feedHref: FEED_FILENAME,
  };
}

// ---------------------------------------------------------------- atom

function getHostnameFromUrl(url) {
  if (!url) return null;
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

export function renderAtom(enrichedSources, config, now = new Date()) {
  const articles = enrichedSources
    .flatMap((source) => source.articles.map((article) => ({ ...article, source })))
    .sort((a, b) => b.publishedOn.localeCompare(a.publishedOn));

  const siteUrl = config.cacheUrl?.replace(CACHE_FILENAME, INDEX_FILENAME);
  const feedUrl = config.cacheUrl?.replace(CACHE_FILENAME, FEED_FILENAME);
  const feed = new Feed({
    title: config.siteTitle,
    updated: now,
    id: siteUrl ?? `urn:${now.toISOString()}`, // cacheUrl がない場合はテスト用の仮の値
    generator: `ishikawa3/rss ${cliVersion}`,
    // feed パッケージは絶対URLしか受け付けない。cacheUrl がないのはローカル確認のときだけ
    link: siteUrl ?? "http://localhost/index.html",
    feedLinks: feedUrl ? { atom: feedUrl } : undefined,
    description: "",
    copyright: "",
  });

  for (const article of articles) {
    feed.addItem({
      title: article.title,
      id: article.id,
      description: article.description,
      link: article.link,
      author: [
        {
          name:
            article.author ??
            article.source.title ??
            getHostnameFromUrl(article.link) ??
            getHostnameFromUrl(article.source.siteUrl) ??
            getHostnameFromUrl(article.source.feedUrl) ??
            "Unknown author",
        },
      ],
      date: new Date(article.publishedOn),
    });
  }
  return feed.atom1();
}

// ---------------------------------------------------------------- html

export function renderHtml({ templateText, snippets, data }) {
  const baseHtml = Handlebars.compile(templateText)(data);
  // osmosfeed と同じく、最初の1か所だけを置き換える
  return snippets.reduce((html, snippet) => html.replace(snippet.replaceFrom, () => snippet.replaceTo), baseHtml);
}

async function readSnippets(dir) {
  const filenames = (await readdir(dir).catch(() => [])).filter((name) => path.extname(name).toLowerCase() === ".html");
  return Promise.all(
    filenames.map(async (filename) => ({
      replaceFrom: `<!-- %${filename}% -->`,
      replaceTo: await readFile(path.join(dir, filename), "utf-8"),
    })),
  );
}

// ---------------------------------------------------------------- main

async function main() {
  const startTime = performance.now();
  console.log(`[main] Starting build ${cliVersion}`);
  process.chdir(ROOT_DIR);

  const config = parseConfig(await readFile(CONFIG_FILENAME, "utf-8").catch(() => null));
  const cache = await getCache({ cacheUrl: config.cacheUrl, localCacheFile: path.join(PUBLIC_DIR, CACHE_FILENAME) });

  const enrichedSources = (
    await Promise.all(config.sources.map((source) => enrichSource({ source, cache, config })))
  ).filter((source) => source !== null);

  const templateText = await readFile(path.join(TEMPLATE_DIR, "index.hbs"), "utf-8");
  const snippets = await readSnippets(TEMPLATE_DIR);
  const html = renderHtml({ templateText, snippets, data: getTemplateData(enrichedSources, config) });
  const atom = renderAtom(enrichedSources, config);

  await mkdir(PUBLIC_DIR, { recursive: true });
  await cp(STATIC_DIR, PUBLIC_DIR, { recursive: true });
  await writeFile(path.join(PUBLIC_DIR, INDEX_FILENAME), html);
  await writeFile(path.join(PUBLIC_DIR, FEED_FILENAME), atom);
  await writeFile(path.join(PUBLIC_DIR, CACHE_FILENAME), JSON.stringify({ sources: enrichedSources, cliVersion }, undefined, 2));

  const seconds = ((performance.now() - startTime) / 1000).toFixed(2);
  console.log(`[main] Finished build in ${seconds} seconds (${enrichedSources.length}/${config.sources.length} sources)`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
