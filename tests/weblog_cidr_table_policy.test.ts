import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import {
  classifyIp as classifyIpContract,
  classifyIpv6 as classifyIpv6Contract,
  IPV4_CIDRS,
  IPV6_CARRIERS,
} from "@sportsdesk-ops/contracts/weblog-detectors";
import { classifyIp, classifyIpv6 } from "../lib/f402_weblog.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");

const CANONICAL_CIDR_OWNER = "packages/contracts/src/weblog_detectors.ts";

const SKIP_PATH_PATTERNS: readonly RegExp[] = [
  /^packages\/contracts\/src\/weblog_detectors\.ts$/,
  /^packages\/contracts\/dist\//,
  /^tests\//,
  /\.test\.[cm]?[jt]sx?$/,
  /\.spec\.[cm]?[jt]sx?$/,
  /\.d\.ts$/,
  /^verification\/manager-boot-oracle\/pinned\//,
  /^scratch\//,
  /^Scratch\//,
  /^dist\//,
];

const CLASSIFY_IP_FIXTURES: ReadonlyArray<readonly [string, string]> = [
  // Empty / invalid
  ["", "UNKNOWN"],
  ["   ", "UNKNOWN"],
  ["not-an-ip", "UNKNOWN"],
  ["999.0.0.1", "UNKNOWN"],
  // CGNAT 100.64.0.0/10 (100.64.0.0 - 100.127.255.255)
  ["100.63.255.255", "OTHER"],
  ["100.64.0.0", "CGNAT"],
  ["100.99.12.34", "CGNAT"],
  ["100.127.255.255", "CGNAT"],
  ["100.128.0.0", "OTHER"],
  // T_MOBILE 172.56.0.0/14 (172.56.0.0 - 172.59.255.255)
  ["172.55.255.255", "OTHER"],
  ["172.56.0.0", "T_MOBILE"],
  ["172.58.42.7", "T_MOBILE"],
  ["172.59.255.255", "T_MOBILE"],
  ["172.60.0.0", "OTHER"],
  // VERIZON_192 174.192.0.0/12 (174.192.0.0 - 174.207.255.255)
  ["174.191.255.255", "OTHER"],
  ["174.192.0.0", "VERIZON_192"],
  ["174.200.10.20", "VERIZON_192"],
  ["174.207.255.255", "VERIZON_192"],
  // VERIZON_208 174.208.0.0/12 (174.208.0.0 - 174.223.255.255)
  ["174.208.0.0", "VERIZON_208"],
  ["174.215.5.6", "VERIZON_208"],
  ["174.223.255.255", "VERIZON_208"],
  ["174.224.0.0", "OTHER"],
  // ICLOUD_RELAY 146.75.0.0/16
  ["146.74.255.255", "OTHER"],
  ["146.75.0.0", "ICLOUD_RELAY"],
  ["146.75.168.42", "ICLOUD_RELAY"],
  ["146.75.255.255", "ICLOUD_RELAY"],
  ["146.76.0.0", "OTHER"],
  // BOT_RING_140_248 140.248.0.0/16
  ["140.247.255.255", "OTHER"],
  ["140.248.0.0", "BOT_RING_140_248"],
  ["140.248.99.12", "BOT_RING_140_248"],
  ["140.248.255.255", "BOT_RING_140_248"],
  ["140.249.0.0", "OTHER"],
  // Public non-carrier IPv4
  ["8.8.8.8", "OTHER"],
  ["198.51.100.42", "OTHER"],
  // IPv6 carrier prefixes
  ["2607:fb90:1234:5678::1", "IPV6_CARRIER:T_MOBILE"],
  ["2607:fc20:abcd:1::1", "IPV6_CARRIER:T_MOBILE"],
  ["2600:1005:b012:3456::9", "IPV6_CARRIER:VERIZON"],
  ["2600:387:f:4012::3", "IPV6_CARRIER:ATT"],
  ["2606:54c0:1111:2222::5", "IPV6_CARRIER:ICLOUD"],
  ["2a09:bac5:dead:beef::1", "IPV6_CARRIER:ICLOUD"],
  ["2001:db8:1:2::1", "IPV6_OTHER_64"],
];

function scriptKindFor(filePath: string): ts.ScriptKind {
  if (filePath.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (filePath.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (
    filePath.endsWith(".js") ||
    filePath.endsWith(".mjs") ||
    filePath.endsWith(".cjs")
  ) {
    return ts.ScriptKind.JS;
  }
  return ts.ScriptKind.TS;
}

function findDuplicateCidrTableViolations(
  source: string,
  filePath: string,
): string[] {
  const sf = ts.createSourceFile(
    filePath,
    source,
    ts.ScriptTarget.Latest,
    true,
    scriptKindFor(filePath),
  );
  const violations: string[] = [];

  const visit = (node: ts.Node): void => {
    // 1. Flag any variable declaring a CIDR / IPv6 carrier table array
    // (entries containing { name, net, mask } or duplicating IPV4_CIDRS / CIDRS / IPV6_CARRIERS).
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer !== undefined
    ) {
      const varName = node.name.text;
      const initText = node.initializer.getText(sf);
      if (
        (varName === "CIDRS" ||
          varName === "IPV4_CIDRS" ||
          varName === "IPV6_CARRIERS") &&
        (ts.isArrayLiteralExpression(node.initializer) ||
          initText.includes("ipToUint32(") ||
          initText.includes("ipv6To64("))
      ) {
        const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        violations.push(`${filePath}:${line + 1} (duplicate ${varName} table)`);
      }
    }

    // 2. Flag any array literal containing multiple { name, net, mask } CIDR objects.
    if (ts.isArrayLiteralExpression(node)) {
      let cidrEntryCount = 0;
      for (const elem of node.elements) {
        if (!ts.isObjectLiteralExpression(elem)) continue;
        const propNames = new Set<string>();
        for (const prop of elem.properties) {
          if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name)) {
            propNames.add(prop.name.text);
          }
        }
        if (
          propNames.has("name") &&
          propNames.has("net") &&
          propNames.has("mask")
        ) {
          cidrEntryCount += 1;
        }
      }
      if (cidrEntryCount >= 2) {
        const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        violations.push(
          `${filePath}:${line + 1} (duplicate {name, net, mask} CIDR table with ${cidrEntryCount} entries)`,
        );
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sf);
  return violations;
}

describe("weblog IP CIDR table SSOT", () => {
  test("classifyIp and classifyIpv6 produce identical results between lib/f402_weblog.ts and @sportsdesk-ops/contracts/weblog-detectors", () => {
    expect(IPV4_CIDRS.length).toBe(6);
    expect(IPV6_CARRIERS.length).toBe(6);

    for (const [ip, expected] of CLASSIFY_IP_FIXTURES) {
      expect(classifyIp(ip), `lib/f402_weblog classifyIp(${ip})`).toBe(
        expected,
      );
      expect(classifyIpContract(ip), `contracts classifyIp(${ip})`).toBe(
        expected,
      );
      if (ip.includes(":")) {
        expect(classifyIpv6(ip)).toEqual(classifyIpv6Contract(ip));
      }
    }
  });

  test(`no second IP CIDR or IPv6 carrier table exists outside ${CANONICAL_CIDR_OWNER}`, () => {
    const proc = Bun.spawnSync(["git", "ls-files"], {
      cwd: REPO_ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode).toBe(0);
    const tracked = new TextDecoder()
      .decode(proc.stdout)
      .split(/\r?\n/)
      .filter((p) => /\.[cm]?[jt]sx?$/u.test(p));

    const violations: string[] = [];
    for (const rel of tracked) {
      if (SKIP_PATH_PATTERNS.some((re) => re.test(rel))) continue;
      const abs = resolve(REPO_ROOT, rel);
      if (!existsSync(abs)) continue;
      const source = readFileSync(abs, "utf8");
      if (
        !source.includes("CIDRS") &&
        !source.includes("IPV6_CARRIERS") &&
        !source.includes("ipToUint32(")
      ) {
        continue;
      }
      violations.push(...findDuplicateCidrTableViolations(source, rel));
    }

    expect(violations).toEqual([]);
  });
});
