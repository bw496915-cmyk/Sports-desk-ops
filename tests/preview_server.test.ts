import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startThemePreviewServer } from "../src/preview-server.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nWQAAAAASUVORK5CYII=",
  "base64",
);

describe("theme preview server", () => {
  test("serves theme.json and avatar files while blocking dotfiles, traversal, and escaping symlinks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "preview-"));
    const outside = mkdtempSync(join(tmpdir(), "preview-outside-"));
    dirs.push(dir, outside);
    writeFileSync(join(dir, "avatar.png"), png);
    writeFileSync(join(dir, ".env"), "SECRET=1\n");
    writeFileSync(join(outside, "secret.txt"), "outside");
    symlinkSync(join(outside, "secret.txt"), join(dir, "escape.txt"));
    const server = startThemePreviewServer({
      port: 0,
      avatarsDir: dir,
      lut: {
        alpha: {
          colorLabel: "amber",
          colorCss: "#f59e0b",
          colorInt: 0xf59e0b,
          colorHex: "#f59e0b",
          ansi16m: "\u001b[38;2;245;158;11m",
        },
      },
    });
    try {
      const base = `http://localhost:${server.port}`;
      const theme = await fetch(`${base}/theme.json`);
      expect(theme.status).toBe(200);
      expect(await theme.json()).toEqual({
        alpha: {
          colorLabel: "amber",
          colorCss: "#f59e0b",
          colorInt: 0xf59e0b,
          colorHex: "#f59e0b",
          ansi16m: "\u001b[38;2;245;158;11m",
        },
      });
      const avatar = await fetch(`${base}/avatars/avatar.png`);
      expect(avatar.status).toBe(200);
      expect(avatar.headers.get("content-type")).toBe("image/png");

      expect((await fetch(`${base}/avatars/.env`)).status).toBe(404);
      expect((await fetch(`${base}/avatars/..%2Fsecret.txt`)).status).toBe(404);
      expect((await fetch(`${base}/avatars/escape.txt`)).status).toBe(404);

      const missing = await fetch(`${base}/unknown`);
      expect(missing.status).toBe(404);
      expect(await missing.json()).toEqual({
        error: "ERR_NOT_FOUND",
        path: "/unknown",
      });
    } finally {
      server.stop(true);
    }
  });
});
