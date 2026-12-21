import { describe, expect, spyOn, test } from "bun:test";

import { main } from "./dryrun_cli.ts";

/** The dry-run dispatcher prints usage for help and rejects unknown commands. */
describe("dryrun_cli main", () => {
  test("help exits 0 and an unknown command exits 2", async () => {
    const log = spyOn(console, "log").mockImplementation(() => {});
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await main(["--help"])).toBe(0);
      expect(await main([])).toBe(0);
      expect(await main(["nope"])).toBe(2);
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
  });
});
