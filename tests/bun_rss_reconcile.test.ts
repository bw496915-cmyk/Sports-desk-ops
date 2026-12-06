import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  normalizeVersion,
  reconcileBlogAndReleases,
  versionFromBlogLink,
  type ReleaseInput,
} from "../scripts/reconcile_bun_rss_versions";

const FEED = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>bun.com</title>
<item><title>Bun v1.4.5</title><link>https://bun.com/blog/bun-v1.4.5</link></item>
<item><title>Bun 1.4</title><link>https://bun.com/blog/bun-v1.4</link></item>
<item><title>Rewriting Bun in Rust</title><link>https://bun.com/blog/rewriting-bun-in-rust</link></item>
<item><title>Bun v1.0.35</title><link>https://bun.com/blog/bun-v1.0.35</link></item>
</channel></rss>`;

const RELEASES: ReleaseInput[] = [
  { tag_name: "bun-v1.4.5" },
  { tag_name: "bun-v1.4.0" },
  { tag_name: "bun-v1.0.35" },
  { tag_name: "bun-v1.0.34" },
  { tag_name: "canary" },
  { tag_name: "not-quite-v0" },
];

describe("Bun RSS ↔ release reconciliation", () => {
  test("normalizes titles, tags and minor-only versions", () => {
    expect(normalizeVersion("Bun v1.4.5")).toBe("1.4.5");
    expect(normalizeVersion("Bun 1.4")).toBe("1.4.0");
    expect(normalizeVersion("bun-v1.4.0")).toBe("1.4.0");
    expect(normalizeVersion("1.0.35")).toBe("1.0.35");
    expect(normalizeVersion("canary")).toBeNull();
    expect(normalizeVersion("not-quite-v0")).toBeNull();
    expect(versionFromBlogLink("https://bun.com/blog/bun-v1.4.5")).toBe(
      "1.4.5",
    );
    expect(
      versionFromBlogLink("https://bun.com/blog/rewriting-bun"),
    ).toBeNull();
  });

  test("reports releases without blog posts but tolerates them", () => {
    const report = reconcileBlogAndReleases(FEED, RELEASES);
    expect(report.blog.items).toBe(4);
    expect(report.blog.versionPosts).toBe(3);
    expect(report.blog.nonVersionPosts).toBe(1);
    expect(report.blog.duplicates).toEqual([]);
    expect(report.releases.rows).toBe(6);
    expect(report.releases.versionTags).toBe(4);
    expect(report.releases.unparsedTags).toEqual(["canary", "not-quite-v0"]);
    expect(report.latestBlog).toBe("1.4.5");
    expect(report.latestRelease).toBe("1.4.5");
    expect(report.releasesWithoutBlogPost).toEqual(["1.0.34"]);
    expect(report.blogPostsWithoutRelease).toEqual([]);
    expect(report.minorOnlyTitles).toEqual([
      { title: "Bun 1.4", version: "1.4.0" },
    ]);
  });

  test("a blog version without a release is a failure", () => {
    const feed = FEED.replace("bun-v1.0.35", "bun-v1.0.99");
    const report = reconcileBlogAndReleases(feed, RELEASES);
    expect(report.blogPostsWithoutRelease).toEqual(["1.0.99"]);
  });

  test("a title/link mismatch is reported against the link version", () => {
    const feed = FEED.replace(
      "Bun v1.4.5</title><link>https://bun.com/blog/bun-v1.4.5",
      "Bun v1.4.4</title><link>https://bun.com/blog/bun-v1.4.5",
    );
    const report = reconcileBlogAndReleases(feed, RELEASES);
    expect(report.blog.linkTitleMismatches).toEqual([
      {
        title: "Bun v1.4.4",
        link: "https://bun.com/blog/bun-v1.4.5",
      },
    ]);
  });

  test("a feed without an rss.channel is refused", () => {
    expect(() => reconcileBlogAndReleases("<a/>", RELEASES)).toThrow(
      "feed has no rss.channel",
    );
  });

  test("the CLI exits 1 for a blog version with no release", () => {
    const dir = mkdtempSync(join(tmpdir(), "bun-rss-reconcile-"));
    const rss = join(dir, "feed.xml");
    const releases = join(dir, "releases.json");
    writeFileSync(rss, FEED.replace("bun-v1.0.35", "bun-v1.0.99"));
    writeFileSync(releases, JSON.stringify(RELEASES));

    const result = Bun.spawnSync(
      [
        process.execPath,
        join(import.meta.dir, "..", "scripts", "reconcile_bun_rss_versions.ts"),
        "--rss",
        rss,
        "--releases",
        releases,
        "--json",
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(result.exitCode).toBe(1);
    const report = JSON.parse(result.stdout.toString()) as {
      blogPostsWithoutRelease: string[];
    };
    expect(report.blogPostsWithoutRelease).toEqual(["1.0.99"]);
  });

  test("the dated feed and release snapshot reconcile as recorded", () => {
    const fixtures = join(import.meta.dir, "fixtures");
    const xml = readFileSync(
      join(fixtures, "bun-rss-channel.2026-12-06.xml"),
      "utf8",
    );
    const releases = JSON.parse(
      readFileSync(join(fixtures, "bun-releases.2026-12-06.json"), "utf8"),
    ) as ReleaseInput[];
    const report = reconcileBlogAndReleases(xml, releases);

    expect(report.blog).toEqual({
      items: 182,
      versionPosts: 166,
      nonVersionPosts: 16,
      duplicates: [],
      linkTitleMismatches: [],
    });
    expect(report.releases.rows).toBe(220);
    expect(report.releases.versionTags).toBe(211);
    expect(report.releases.unparsedTags).toHaveLength(9);
    expect(report.latestBlog).toBe("1.4.5");
    expect(report.latestRelease).toBe("1.4.5");
    expect(report.blogPostsWithoutRelease).toEqual([]);
    expect(report.releasesWithoutBlogPost).toHaveLength(45);
    for (const version of [
      "1.0.35",
      "1.1.12",
      "1.1.15",
      "1.1.20",
      "1.1.24",
      "1.1.36",
    ]) {
      expect(report.releasesWithoutBlogPost).toContain(version);
    }
    expect(report.minorOnlyTitles.map((row) => row.version)).toEqual([
      "1.4.0",
      "1.3.0",
      "1.2.0",
      "1.1.0",
      "1.0.0",
      "0.5.0",
      "0.4.0",
    ]);
  });
});
