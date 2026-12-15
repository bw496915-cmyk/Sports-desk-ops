import { describe, expect, test } from "bun:test";

import {
  auditGsLiveHtml,
  parseGsLiveCfg,
  redactConstants,
} from "../scripts/gslive-page-audit.ts";

const FIXTURE_HTML = `<!doctype html><html><head><title>GS Betting</title>
<link rel="stylesheet" href="assets/css/main.ABC123.css" />
</head><body>
<react-interface config="{ component: 'LeftSideBar', prop: { asHorizontalMenu: true } }"></react-interface>
<react-interface config="{ component: 'MainMenu', props: {} }"></react-interface>
<script type="module" id="gsLiveCfg">
angular.module('gsLive')
  .constant('FLAVOR', 'prematch')
  .constant('DEPLOY_ENV', 'production-prematch')
  .constant('PARTNER_ID', '118')
  .constant('PARTNER_NAME', 'BK2')
  .constant('DIFFUSION_CREDENTIALS', 'SYNTHETIC-SECRET-VALUE')
  .constant('DIFFUSION_PRINCIPAL', 'synthetic-principal')
  .constant('IS_ANONYMOUS', !!0)
  .constant('PARTNER_PREFERENCES', {"customWebSocketUrl":"wss://pandora.ganchrow.com","useCustomWebSocket":true,"linesService":"main","extraKey":1})
</script>
</body></html>`;

describe("gslive page audit", () => {
  test("parseGsLiveCfg evaluates JS literals and !!0 booleans correctly", () => {
    const constants = parseGsLiveCfg(FIXTURE_HTML);
    expect(constants.FLAVOR).toBe("prematch");
    expect(constants.IS_ANONYMOUS).toBe(false);
    expect(constants.PARTNER_ID).toBe("118");
  });

  test("missing gsLiveCfg script throws ERR_GSLIVE_CFG_NOT_FOUND", () => {
    expect(() => parseGsLiveCfg("<html><body>none</body></html>")).toThrow(
      "ERR_GSLIVE_CFG_NOT_FOUND",
    );
  });

  test("redactConstants never emits credential-shaped values", () => {
    const redacted = redactConstants({
      DIFFUSION_CREDENTIALS: "SYNTHETIC-SECRET-VALUE",
      DIFFUSION_PRINCIPAL: "synthetic-principal",
      LINE_SET: "synthetic-line-set",
      INITIAL_SESSION_ID: "synthetic-session",
      FLAVOR: "prematch",
    });
    expect(redacted.DIFFUSION_CREDENTIALS).toBe("[REDACTED]");
    expect(redacted.DIFFUSION_PRINCIPAL).toBe("[REDACTED]");
    expect(redacted.LINE_SET).toBe("[REDACTED]");
    expect(redacted.INITIAL_SESSION_ID).toBe("[REDACTED]");
    expect(redacted.FLAVOR).toBe("prematch");
    expect(JSON.stringify(redacted)).not.toContain("SYNTHETIC-SECRET-VALUE");
  });

  test("audit reports assertions, prop typo, components, and stylesheets", () => {
    const audit = auditGsLiveHtml(
      FIXTURE_HTML,
      "https://example.invalid/live/",
    );
    expect(audit.assertions.every((a) => a.ok)).toBe(true);
    expect(audit.reactInterfaceCount).toBe(2);
    expect(audit.propSingularTypos).toHaveLength(1);
    expect(audit.propSingularTypos[0]).toContain("prop:");
    expect(audit.hasTestIds).toBe(false);
    expect(audit.stylesheets).toEqual(["assets/css/main.ABC123.css"]);
    expect(audit.components).toEqual(["LeftSideBar", "MainMenu"]);
    expect(JSON.stringify(audit.constants)).not.toContain(
      "SYNTHETIC-SECRET-VALUE",
    );
  });

  test("drifted FLAVOR fails its assertion", () => {
    const drifted = FIXTURE_HTML.replace("'prematch'", "'live'");
    const audit = auditGsLiveHtml(drifted, "https://example.invalid/live/");
    const flavor = audit.assertions.find((a) => a.name === "FLAVOR");
    expect(flavor?.ok).toBe(false);
  });
});
