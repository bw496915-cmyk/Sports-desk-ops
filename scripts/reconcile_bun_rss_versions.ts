#!/usr/bin/env bun
/**
 * Reconciles Bun's blog RSS version posts against GitHub release tags.
 *
 * GitHub releases are the authoritative version set; blog posts are prose and can lag, include
 * non-version posts, or use minor-only titles ("Bun 1.4" for bun-v1.4.0). Join on the blog
 * link/tag and normalize so "1.4" and "1.4.0" compare equal.
 *
 * Usage:
 *   bun scripts/reconcile_bun_rss_versions.ts \
 *     --rss tests/fixtures/bun-rss-channel.2026-12-06.xml \
 *     --releases /tmp/bun-releases.json [--json]
 *
 * `--releases` is the JSON from `gh api repos/oven-sh/bun/releases --paginate`.
 */
import { readFileSync } from "node:fs";

export type ReleaseInput = {
  tag_name?: unknown;
  name?: unknown;
  published_at?: unknown;
};

type BlogRow = { version: string; title: string; link: string };

export type ReconcileReport = {
  blog: {
    items: number;
    versionPosts: number;
    nonVersionPosts: number;
    duplicates: string[];
    linkTitleMismatches: Array<{ title: string; link: string }>;
  };
  releases: {
    rows: number;
    versionTags: number;
    unparsedTags: string[];
  };
  latestBlog: string | null;
  latestRelease: string | null;
  releasesWithoutBlogPost: string[];
  blogPostsWithoutRelease: string[];
  minorOnlyTitles: Array<{ title: string; version: string }>;
};

const VERSION_RE = /^(?:bun[- ]?)?v?(\d+)\.(\d+)(?:\.(\d+))?$/i;
const MINOR_ONLY_TITLE_RE = /^Bun\s+v?(\d+\.\d+)$/i;

/** "Bun v1.4.5", "Bun 1.4", "bun-v1.4.0" -> "1.4.5", "1.4.0", "1.4.0". */
export function normalizeVersion(input: string): string | null {
  const match = VERSION_RE.exec(input.trim());
  if (!match) return null;
  const [, major, minor, patch] = match;
  return `${major}.${minor}.${patch ?? "0"}`;
}

/** The version encoded in a blog link: https://bun.com/blog/bun-v1.4.5 -> 1.4.5. */
export function versionFromBlogLink(link: string): string | null {
  const segment = link.split("/").filter(Boolean).pop() ?? "";
  return normalizeVersion(segment);
}

function compareVersions(a: string, b: string): number {
  const left = a.split(".").map(Number);
  const right = b.split(".").map(Number);
  for (let i = 0; i < 3; i += 1) {
    const delta = (left[i] ?? 0) - (right[i] ?? 0);
    if (delta !== 0) return delta;
  }
  return 0;
}

function asArray(value: unknown): Record<string, unknown>[] {
  if (value === undefined || value === null) return [];
  return (Array.isArray(value) ? value : [value]) as Record<string, unknown>[];
}

export function reconcileBlogAndReleases(
  xml: string,
  releases: readonly ReleaseInput[],
): ReconcileReport {
  const doc = Bun.XML.parse(xml) as unknown as {
    rss?: { channel?: { item?: unknown } };
  };
  const channel = doc.rss?.channel;
  if (!channel) throw new Error("reconcile: feed has no rss.channel");

  const items = asArray(channel.item);
  const blogRows: BlogRow[] = [];
  const duplicates = new Set<string>();
  const seen = new Set<string>();
  const linkTitleMismatches: Array<{ title: string; link: string }> = [];
  const minorOnlyTitles: Array<{ title: string; version: string }> = [];
  let nonVersionPosts = 0;

  for (const item of items) {
    const title = typeof item.title === "string" ? item.title : "";
    const link = typeof item.link === "string" ? item.link : "";
    const fromLink = versionFromBlogLink(link);
    const fromTitle = normalizeVersion(title);
    const version = fromLink ?? fromTitle;
    if (!version) {
      nonVersionPosts += 1;
      continue;
    }
    if (fromLink && fromTitle && fromLink !== fromTitle) {
      linkTitleMismatches.push({ title, link });
    }
    if (seen.has(version)) duplicates.add(version);
    seen.add(version);
    blogRows.push({ version, title, link });
    if (MINOR_ONLY_TITLE_RE.test(title.trim())) {
      minorOnlyTitles.push({ title: title.trim(), version });
    }
  }

  const releaseVersions = new Set<string>();
  const unparsedTags: string[] = [];
  for (const release of releases) {
    const tag = typeof release.tag_name === "string" ? release.tag_name : "";
    const version = normalizeVersion(tag);
    if (version) releaseVersions.add(version);
    else if (tag) unparsedTags.push(tag);
  }

  const blogVersions = new Set(blogRows.map((row) => row.version));
  const sortedBlog = [...blogVersions].sort(compareVersions);
  const sortedReleases = [...releaseVersions].sort(compareVersions);
  const releasesWithoutBlogPost = sortedReleases.filter(
    (version) => !blogVersions.has(version),
  );
  const blogPostsWithoutRelease = sortedBlog.filter(
    (version) => !releaseVersions.has(version),
  );

  return {
    blog: {
      items: items.length,
      versionPosts: blogRows.length,
      nonVersionPosts,
      duplicates: [...duplicates].sort(compareVersions),
      linkTitleMismatches,
    },
    releases: {
      rows: releases.length,
      versionTags: releaseVersions.size,
      unparsedTags,
    },
    latestBlog: sortedBlog.at(-1) ?? null,
    latestRelease: sortedReleases.at(-1) ?? null,
    releasesWithoutBlogPost,
    blogPostsWithoutRelease,
    minorOnlyTitles,
  };
}

const USAGE = `Usage: bun scripts/reconcile_bun_rss_versions.ts --rss <feed.xml> --releases <releases.json> [--json]

Options:
  --rss       Blog RSS/XML snapshot to reconcile
  --releases  JSON array from: gh api repos/oven-sh/bun/releases --paginate
  --json      Print the full report as JSON

Examples:
  bun scripts/reconcile_bun_rss_versions.ts --rss tests/fixtures/bun-rss-channel.2026-12-06.xml --releases /tmp/bun-releases.json
  bun scripts/reconcile_bun_rss_versions.ts --rss tests/fixtures/bun-rss-channel.2026-12-06.xml --releases /tmp/bun-releases.json --json`;

function flagValue(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index === -1) return undefined;
  const value = args[index + 1];
  if (value === undefined || value.startsWith("-")) {
    console.error(`reconcile: ${name} needs a value`);
    console.error(USAGE);
    process.exit(2);
  }
  return value;
}

function main(argv: readonly string[]): number {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(USAGE);
    return 0;
  }
  const rssPath = flagValue(argv, "--rss");
  const releasesPath = flagValue(argv, "--releases");
  if (!rssPath || !releasesPath) {
    console.error("reconcile: --rss and --releases are required");
    console.error(USAGE);
    return 2;
  }
  const xml = readFileSync(rssPath, "utf8");
  const releases = JSON.parse(
    readFileSync(releasesPath, "utf8"),
  ) as ReleaseInput[];
  if (!Array.isArray(releases)) {
    console.error("reconcile: --releases must be a JSON array");
    return 2;
  }
  const report = reconcileBlogAndReleases(xml, releases);

  if (argv.includes("--json")) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(
      `blog: ${report.blog.items} items, ${report.blog.versionPosts} version posts, ${report.blog.nonVersionPosts} non-version`,
    );
    console.log(
      `releases: ${report.releases.rows} rows, ${report.releases.versionTags} version tags, ${report.releases.unparsedTags.length} unparsed`,
    );
    console.log(
      `latest blog: ${report.latestBlog ?? "-"} | latest release: ${report.latestRelease ?? "-"}`,
    );
    console.log(
      `releases without a blog post (${report.releasesWithoutBlogPost.length}): ${report.releasesWithoutBlogPost.join(", ") || "-"}`,
    );
    console.log(
      `blog posts without a release (${report.blogPostsWithoutRelease.length}): ${report.blogPostsWithoutRelease.join(", ") || "-"}`,
    );
    if (report.minorOnlyTitles.length > 0) {
      console.log(
        `minor-only blog titles: ${report.minorOnlyTitles
          .map((row) => `${row.title} -> ${row.version}`)
          .join(", ")}`,
      );
    }
    if (report.blog.linkTitleMismatches.length > 0) {
      console.log(
        `title/link mismatches: ${report.blog.linkTitleMismatches
          .map((row) => `${row.title} (${row.link})`)
          .join(", ")}`,
      );
    }
  }

  const failed =
    report.blogPostsWithoutRelease.length > 0 ||
    report.blog.duplicates.length > 0;
  return failed ? 1 : 0;
}

if (import.meta.main) {
  process.exit(main(process.argv.slice(2)));
}
