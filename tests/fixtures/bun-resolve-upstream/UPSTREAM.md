Vendored from oven-sh/bun@9749a871ac9f4fec0bc51eea60116890314e5e37
(`test/js/bun/resolve/`). Do not edit.

The only repo-authored code here is in `node_modules/harness/` — see its
`HARNESS.md`. Drift is checked by `bun scripts/verify_vendor_sha.ts`
against `.vendor-manifest.json`; re-vendor with
`scripts/revendor_bun_resolve.sh <sha>`.
