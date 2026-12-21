/**
 * Prebundle for workerd.
 *
 * Bun's bundler resolves the repo's TOML slab config (`config/slab.toml`) and
 * TypeScript sources that Wrangler's esbuild cannot load. The output is a
 * single ESM module; `wrangler.jsonc` sets `no_bundle` and points at it.
 *
 * `bun:sqlite` is replaced with the worker-local stub: the desk tools use the
 * pure `sqlInt` helpers co-located with that import, never a Database.
 */

import { resolve } from "node:path";

const result = await Bun.build({
  entrypoints: ["./src/index.ts"],
  target: "browser",
  format: "esm",
  outdir: "./dist",
  naming: "worker.js",
  sourcemap: "linked",
  // workerd resolves node: builtins through `nodejs_compat`; keep the prefix.
  external: ["node:*"],
  // workerd has no `import.meta.dir` / `import.meta.url`. The bundle only uses
  // them for module-level path constants in lib/unified_team_registry.ts and
  // lib/sportsdesk_mcp_server.ts; pin both so evaluation cannot crash before
  // the first request. The parity test proves the desk tools never read those
  // paths.
  define: {
    "import.meta.dir": JSON.stringify("/desk-mcp"),
    "import.meta.url": JSON.stringify("file:///desk-mcp/worker.js"),
  },
  plugins: [
    {
      name: "workerd-bun-sqlite-stub",
      setup(build) {
        build.onResolve({ filter: /^bun:sqlite$/ }, () => ({
          path: resolve(import.meta.dir, "src/bun_sqlite_stub.ts"),
        }));
      },
    },
  ],
});

if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}

console.log(
  `[desk-mcp] bundled ${result.outputs.length} output(s) to dist/worker.js`,
);
