/**
 * @file src/preview-server.ts
 * @description Serve generated avatar files and the profile theme LUT.
 *
 * Keeps `/theme.json` in `routes` and handles `/avatars/*` plus unmatched
 * requests in the `Bun.serve` `fetch(req, server)` request handler so dotfiles
 * (`.env`, `.git`), traversal segments, and escaping symlinks are rejected with
 * `404` before streaming via `Bun.file()` (`sendfile(2)`).
 *
 * @see https://bun.com/docs/runtime/http/routing#fetch-request-handler
 */
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { ProfileThemeEntry } from "./pty-session.ts";

export interface ThemePreviewServerOptions {
  readonly port?: number;
  readonly avatarsDir?: string;
  readonly lut?: Readonly<Record<string, ProfileThemeEntry>>;
}

const AVATAR_PREFIX = "/avatars/";

function resolveSafeAvatarPath(
  rootReal: string | null,
  pathname: string,
): string | null {
  if (!rootReal || !pathname.startsWith(AVATAR_PREFIX)) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname.slice(AVATAR_PREFIX.length));
  } catch {
    return null;
  }
  if (!decoded || decoded.includes("\0") || decoded.includes("\\")) {
    return null;
  }
  const segments = decoded.split("/");
  if (
    segments.some(
      (seg) => seg === "" || seg === "." || seg === ".." || seg.startsWith("."),
    )
  ) {
    return null;
  }
  let candidateReal: string;
  try {
    candidateReal = realpathSync(resolve(rootReal, ...segments));
  } catch {
    return null;
  }
  const rel = relative(rootReal, candidateReal);
  if (
    !rel ||
    rel === ".." ||
    rel.startsWith(`..${sep}`) ||
    isAbsolute(rel)
  ) {
    return null;
  }
  if (rel.split(sep).some((seg) => seg.startsWith("."))) return null;
  try {
    return statSync(candidateReal).isFile() ? candidateReal : null;
  } catch {
    return null;
  }
}

/** Start a local static avatar + theme JSON preview server. */
export function startThemePreviewServer(
  opts: ThemePreviewServerOptions = {},
): Bun.Server<undefined> {
  const avatarsDir = opts.avatarsDir ?? "./avatars";
  let avatarsRootReal: string | null = null;
  try {
    avatarsRootReal = realpathSync(resolve(avatarsDir));
  } catch {
    avatarsRootReal = null;
  }
  return Bun.serve({
    port: opts.port ?? 4173,
    routes: {
      "/theme.json": () => Response.json(opts.lut ?? {}),
    },
    fetch(req, server) {
      const url = new URL(req.url);
      if (url.pathname.startsWith(AVATAR_PREFIX)) {
        const contained = resolveSafeAvatarPath(avatarsRootReal, url.pathname);
        if (contained === null) {
          return Response.json(
            { error: "ERR_NOT_FOUND", path: url.pathname },
            { status: 404 },
          );
        }
        const file = Bun.file(contained);
        return new Response(file, {
          headers: file.type ? { "Content-Type": file.type } : undefined,
        });
      }
      // `fetch(req, server)` runs only when no declared route matched; keep
      // `server.requestIP(req)` null-safe behind proxies.
      void server.requestIP(req);
      return Response.json(
        { error: "ERR_NOT_FOUND", path: url.pathname },
        { status: 404 },
      );
    },
  });
}
