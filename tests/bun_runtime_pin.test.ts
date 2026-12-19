import { describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUN_SHAPE_PINS } from "../lib/bun_shapes.ts";
import {
  BUN_RUNTIME_PIN_CODES,
  BunRuntimePinError,
  RUNTIME_PIN_DOCS,
  assertWorkspaceBunPins,
  checkRuntimePinDocs,
  findBunVersionMentions,
  readBunRuntimePin,
} from "../lib/bun_runtime_pin.ts";

const ROOT = join(import.meta.dir, "..");

function tempRoot(): string {
  return mkdtempSync(join(tmpdir(), "bun-runtime-pin-"));
}

describe("readBunRuntimePin", () => {
  test("the checkout pin agrees across .bun-version and package.json", () => {
    const pin = readBunRuntimePin(ROOT);
    expect(pin).toMatch(/^\d+\.\d+\.\d+$/);
    expect(assertWorkspaceBunPins(ROOT, pin).length).toBeGreaterThan(0);
  });

  test("present sources must agree; missing sources fail loudly", () => {
    const root = tempRoot();
    try {
      try {
        readBunRuntimePin(root);
        throw new Error("expected missing pin");
      } catch (error) {
        expect(error).toBeInstanceOf(BunRuntimePinError);
        expect((error as BunRuntimePinError).code).toBe(
          BUN_RUNTIME_PIN_CODES.missing,
        );
      }

      writeFileSync(join(root, ".bun-version"), "1.4.4\n");
      writeFileSync(
        join(root, "package.json"),
        JSON.stringify({
          engines: { bun: "1.9.9" },
          packageManager: "bun@1.4.4",
        }),
      );
      try {
        readBunRuntimePin(root);
        throw new Error("expected mismatch");
      } catch (error) {
        expect(error).toBeInstanceOf(BunRuntimePinError);
        const pinError = error as BunRuntimePinError;
        expect(pinError.code).toBe(BUN_RUNTIME_PIN_CODES.mismatch);
        expect(pinError.message).toContain("E_BUN_RUNTIME_PIN_MISMATCH");
        expect(pinError.message).toContain("1.9.9");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a catalog: @types/bun is resolved before the pin is compared", () => {
    const root = tempRoot();
    const writeManifest = (typesBunVersion: string) =>
      writeFileSync(
        join(root, "package.json"),
        JSON.stringify({
          engines: { bun: "1.4.4" },
          packageManager: "bun@1.4.4",
          devDependencies: { "@types/bun": "catalog:" },
          catalog: { "@types/bun": typesBunVersion },
        }),
      );
    try {
      writeFileSync(join(root, ".bun-version"), "1.4.4\n");
      writeManifest("1.4.4");
      expect(readBunRuntimePin(root)).toBe("1.4.4");

      // The catalog is the fourth pin source: bumping it alone must fail here, not silently
      // type-check the tree against a runtime it does not run.
      writeManifest("1.4.5");
      expect(() => readBunRuntimePin(root)).toThrow(
        /E_BUN_RUNTIME_PIN_MISMATCH/,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a workspace engines.bun that drifts is E_BUN_RUNTIME_PIN_WORKSPACE_DRIFT", () => {
    const root = tempRoot();
    try {
      mkdirSync(join(root, "packages", "example"), { recursive: true });
      writeFileSync(
        join(root, "packages", "example", "package.json"),
        JSON.stringify({ name: "example", engines: { bun: "1.0.0" } }),
      );
      try {
        assertWorkspaceBunPins(root, "1.4.4");
        throw new Error("expected workspace drift");
      } catch (error) {
        expect(error).toBeInstanceOf(BunRuntimePinError);
        const pinError = error as BunRuntimePinError;
        expect(pinError.code).toBe(BUN_RUNTIME_PIN_CODES.workspaceDrift);
        expect(pinError.message).toContain("packages/example/package.json");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("checkRuntimePinDocs", () => {
  test("flags a drifted pin and a doc that never states the current pin", () => {
    const issues = checkRuntimePinDocs(
      {
        "README.md": "Built on the Bun runtime (v1.0.0) for the desk.",
        "AGENTS.md": "Operator tooling with no runtime version stated.",
      },
      "1.4.4",
    );
    expect(issues.map((issue) => issue.code).sort()).toEqual([
      "E_BUN_RUNTIME_PIN_DOC_DRIFT",
      "E_BUN_RUNTIME_PIN_DOC_MISSING",
    ]);
  });

  test("accepts current-pin phrasing used in the orientation docs", () => {
    const mentions = findBunVersionMentions(
      "Bun **1.4.4** (`package.json` `engines.bun`). Bun remains pinned to 1.4.4.",
    );
    expect(mentions.map((mention) => mention.version)).toEqual([
      "1.4.4",
      "1.4.4",
    ]);
    expect(
      checkRuntimePinDocs(
        { "README.md": "Always run through Bun (v1.4.4)." },
        "1.4.4",
      ),
    ).toEqual([]);
  });

  test("orientation docs in this checkout mention the derived pin", () => {
    const pin = readBunRuntimePin(ROOT);
    const docs: Record<string, string> = {};
    for (const file of RUNTIME_PIN_DOCS) {
      docs[file] = readFileSync(join(ROOT, file), "utf8");
    }
    expect(checkRuntimePinDocs(docs, pin)).toEqual([]);
  });
});

/**
 * The manifests can agree on a pin while the artifacts derived from it still describe an older
 * runtime. These cases re-derive the pin from the manifests and check every generated baseline,
 * pinned runbook revision, and operator-facing version string against the binary that runs them,
 * so a bump that forgets a generator fails here instead of on the next release.
 */
describe("derived artifact pins", () => {
  const pin = readBunRuntimePin(ROOT);
  const revision = `${pin}+${Bun.revision.slice(0, 9)}`;
  // `BUN_SHAPE_PINS` is `as const`; widen so matchers take the derived runtime strings.
  const shapePins: {
    readonly bunVersion: string;
    readonly bunCommit: string;
    readonly typesVersion: string;
  } = BUN_SHAPE_PINS;
  const readArtifact = (relativePath: string): string =>
    readFileSync(join(ROOT, relativePath), "utf8");

  test("the running binary is the pinned runtime", () => {
    expect(Bun.version).toBe(pin);
    expect(Bun.revision).toMatch(/^[0-9a-f]{40}$/);
  });

  test("shape pins and generated baselines record the binary", () => {
    expect(shapePins.bunVersion).toBe(pin);
    expect(shapePins.typesVersion).toBe(pin);
    expect(shapePins.bunCommit).toBe(Bun.revision);

    const probe = JSON.parse(readArtifact("tests/bun_baseline.json")) as {
      _bun: { stdout: string };
    };
    expect(probe._bun.stdout).toBe(`v${pin} (${Bun.revision.slice(0, 9)})`);

    const members = JSON.parse(
      readArtifact("tests/bun_shape_members.json"),
    ) as { bunVersion: string; bunCommit: string };
    expect(members.bunVersion).toBe(pin);
    expect(members.bunCommit).toBe(Bun.revision);

    const docsSurface = JSON.parse(
      readArtifact("tests/bun_docs_surface_baseline.json"),
    ) as { runtime: string };
    expect(docsSurface.runtime).toBe(`Bun ${pin}`);
  });

  test("runbooks cite the pinned revision", () => {
    expect(
      readArtifact(
        "docs/runbooks/token_architecture_and_verification_runbook.md",
      ),
    ).toContain(revision);
    expect(
      readArtifact("docs/runbooks/bun_server_runtime_shapes_runbook.md"),
    ).toContain(`Bun v${pin} (revision \`${revision}\`)`);

    const shapes = readArtifact("docs/runbooks/bun_shape_contracts_runbook.md");
    expect(shapes).toContain(`bun-types@${pin}`);
    expect(shapes).toContain(`Bun ${pin}`);
    expect(shapes).toContain(Bun.revision.slice(0, 10));
  });

  test("the upstream reference states the pin, tag and types version", () => {
    const reference = readArtifact("docs/bun-upstream-reference.md");
    expect(reference).toContain(`Bun ${pin}`);
    expect(reference).toContain(Bun.revision);
    expect(reference).toContain(`bun-v${pin}`);
    expect(reference).toContain(`@types/bun@${pin}`);
  });

  test("operator entry points name the pinned runtime", () => {
    expect(readArtifact("bin/dx")).toContain(`(Bun ${pin})`);
    expect(readArtifact("bin/wrangler")).toContain(`install Bun ${pin}`);
    expect(readArtifact("docs/README.md")).toContain(`**${pin}**`);
    expect(
      readArtifact("docs/OPERATOR_QUICKSTART_AND_10_MODE_RUNBOOK.md"),
    ).toContain(`v${pin}`);
  });
});
