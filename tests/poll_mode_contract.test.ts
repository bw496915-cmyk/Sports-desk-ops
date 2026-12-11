import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import * as ts from "typescript";
import { runSyncBoard } from "../scripts/sync_board.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");
const SYNC_BOARD = "scripts/sync_board.ts";
const FEED_URL_ENV = "SPORTSDESK_XML_FEED_URL";

const R2_DELETE_METHODS = new Set([
  "delete",
  "unlink",
  "deleteObject",
  "deleteObjects",
  "removeObject",
]);

const FS_DELETE_CALLEES = new Set([
  "unlink",
  "unlinkSync",
  "rm",
  "rmSync",
  "rmdir",
  "rmdirSync",
]);

export interface SyncBoardViolation {
  readonly line: number;
  readonly excerpt: string;
}

function lineOf(sf: ts.SourceFile, node: ts.Node): number {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function excerptOf(sf: ts.SourceFile, node: ts.Node): string {
  return node.getText(sf).replace(/\s+/g, " ").slice(0, 160);
}

function unwrap(expr: ts.Expression): ts.Expression {
  let current = expr;
  while (
    ts.isAsExpression(current) ||
    ts.isParenthesizedExpression(current) ||
    ts.isSatisfiesExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function isMapOrSetType(typeNode: ts.TypeNode | undefined): boolean {
  if (typeNode === undefined) return false;
  const text = typeNode.getText();
  return /\b(?:Map|Set|WeakMap|WeakSet)\b/.test(text);
}

function isMapOrSetConstruction(expr: ts.Expression): boolean {
  const inner = unwrap(expr);
  return (
    ts.isNewExpression(inner) &&
    ts.isIdentifier(inner.expression) &&
    (inner.expression.text === "Map" ||
      inner.expression.text === "Set" ||
      inner.expression.text === "WeakMap" ||
      inner.expression.text === "WeakSet")
  );
}

/** Identifiers whose `.delete()` is a collection method, not an R2 delete. */
function mapLikeIdentifiers(sf: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      if (
        (node.initializer !== undefined &&
          isMapOrSetConstruction(node.initializer)) ||
        isMapOrSetType(node.type)
      ) {
        names.add(node.name.text);
      }
    } else if (
      ts.isParameter(node) &&
      ts.isIdentifier(node.name) &&
      isMapOrSetType(node.type)
    ) {
      names.add(node.name.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return names;
}

function isLocalSqlitePath(expr: ts.Expression): boolean {
  const inner = unwrap(expr);
  if (ts.isIdentifier(inner) && inner.text === "dbPath") return true;
  if (!ts.isTemplateExpression(inner) || inner.templateSpans.length !== 1) {
    return false;
  }
  const span = inner.templateSpans[0];
  if (span === undefined) return false;
  return (
    inner.head.text === "" &&
    ts.isIdentifier(span.expression) &&
    span.expression.text === "dbPath" &&
    (span.literal.text === "-wal" || span.literal.text === "-shm")
  );
}

function calleeOf(
  expr: ts.Expression,
): { readonly name: string; readonly receiver: ts.Expression | null } | null {
  if (ts.isPropertyAccessExpression(expr)) {
    return { name: expr.name.text, receiver: expr.expression };
  }
  if (ts.isIdentifier(expr)) return { name: expr.text, receiver: null };
  return null;
}

function isCollectionDelete(
  receiver: ts.Expression,
  mapLike: ReadonlySet<string>,
): boolean {
  const inner = unwrap(receiver);
  if (ts.isIdentifier(inner)) return mapLike.has(inner.text);
  return isMapOrSetConstruction(inner);
}

function memberNames(
  sf: ts.SourceFile,
  kind: "interface" | "class",
  name: string,
): string[] {
  const names: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      kind === "interface" &&
      ts.isInterfaceDeclaration(node) &&
      node.name.text === name
    ) {
      for (const member of node.members) {
        if (
          (ts.isMethodSignature(member) || ts.isPropertySignature(member)) &&
          member.name !== undefined &&
          ts.isIdentifier(member.name)
        ) {
          names.push(member.name.text);
        }
      }
    }
    if (
      kind === "class" &&
      ts.isClassDeclaration(node) &&
      node.name?.text === name
    ) {
      for (const member of node.members) {
        if (
          ts.isMethodDeclaration(member) &&
          member.name !== undefined &&
          ts.isIdentifier(member.name)
        ) {
          names.push(member.name.text);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return names;
}

/**
 * `sync:board` may remove the local disposable SQLite on `--rebuild`. It must
 * not delete an R2 object (including `.bin` bodies) or call any other
 * filesystem delete. `Map` / `Set` `.delete()` is a collection update.
 */
export function findSyncBoardDestructiveDeletes(
  source: string,
  filePath: string,
): SyncBoardViolation[] {
  const sf = ts.createSourceFile(
    filePath,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const mapLike = mapLikeIdentifiers(sf);
  const hits: SyncBoardViolation[] = [];
  const push = (node: ts.Node): void => {
    hits.push({ line: lineOf(sf, node), excerpt: excerptOf(sf, node) });
  };

  for (const method of [
    ...memberNames(sf, "interface", "BoardArchive"),
    ...memberNames(sf, "class", "R2BoardArchive"),
  ]) {
    if (R2_DELETE_METHODS.has(method) || FS_DELETE_CALLEES.has(method)) {
      hits.push({
        line: 1,
        excerpt: `destructive archive method ${method}`,
      });
    }
  }

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = calleeOf(node.expression);
      if (callee !== null) {
        const argText = node.arguments.map((arg) => arg.getText(sf)).join(" ");
        const touchesBin = argText.includes(".bin");
        if (callee.name === "rmSync" && !touchesBin) {
          const pathArg = node.arguments[0];
          if (pathArg !== undefined && isLocalSqlitePath(pathArg)) {
            ts.forEachChild(node, visit);
            return;
          }
        }
        const collectionDelete =
          callee.name === "delete" &&
          callee.receiver !== null &&
          isCollectionDelete(callee.receiver, mapLike);
        const destructiveName =
          R2_DELETE_METHODS.has(callee.name) ||
          FS_DELETE_CALLEES.has(callee.name);
        if (!collectionDelete && destructiveName) push(node);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

/** A read of the live XML feed URL: property, identifier, or string key. */
export function findFeedUrlReads(
  source: string,
  filePath: string,
): SyncBoardViolation[] {
  if (!source.includes(FEED_URL_ENV)) return [];
  const sf = ts.createSourceFile(
    filePath,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const hits: SyncBoardViolation[] = [];
  const visit = (node: ts.Node): void => {
    if (
      (ts.isIdentifier(node) ||
        ts.isStringLiteral(node) ||
        ts.isNoSubstitutionTemplateLiteral(node)) &&
      node.text === FEED_URL_ENV
    ) {
      hits.push({ line: lineOf(sf, node), excerpt: excerptOf(sf, node) });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

describe("poll mode contract", () => {
  test("sync:board runs only when the poll mode is external", async () => {
    await expect(runSyncBoard([], {})).rejects.toThrow(
      "ERR_POLL_MODE_UNSUPPORTED",
    );
    await expect(
      runSyncBoard(["--poll-mode", "internal"], { POLL_MODE: "external" }),
    ).rejects.toThrow("ERR_POLL_MODE_UNSUPPORTED");
    await expect(runSyncBoard(["--poll-mode", "live"], {})).rejects.toThrow(
      "ERR_POLL_MODE_UNSUPPORTED",
    );

    // External mode passes the gate and fails closed on missing R2 credentials.
    // That is the credential error, which is only reached after the mode check.
    await expect(runSyncBoard([], { POLL_MODE: "external" })).rejects.toThrow(
      "ERR_CF_R2_CREDENTIALS_MISSING",
    );
    await expect(runSyncBoard(["--poll-mode", "external"], {})).rejects.toThrow(
      "ERR_CF_R2_CREDENTIALS_MISSING",
    );
  });

  test("destructive-delete AST allows Map.delete and the local sqlite rebuild, and rejects R2 and other filesystem deletes", () => {
    const allowed = `
      const seen = new Map<string, number>();
      seen.delete("row");
      function drop(ids: Set<string>, id: string): void {
        ids.delete(id);
      }
      declare const dbPath: string;
      declare function rmSync(path: string, options?: { force?: boolean }): void;
      declare const archive: { get(key: string): Promise<unknown> };
      await archive.get("generations/xml-ingest/1.bin");
      rmSync(dbPath, { force: true });
      rmSync(\`\${dbPath}-wal\`, { force: true });
      rmSync(\`\${dbPath}-shm\`, { force: true });
    `;
    expect(findSyncBoardDestructiveDeletes(allowed, "allowed.ts")).toEqual([]);

    const banned = `
      declare const client: { delete(key: string): Promise<void>; unlink(key: string): Promise<void> };
      declare function unlinkSync(path: string): void;
      declare function rmSync(path: string): void;
      declare const other: string;
      export interface BoardArchive {
        get(key: string): Promise<unknown>;
        delete(key: string): Promise<void>;
      }
      await client.delete("generations/xml-ingest/1.bin");
      await client.unlink("generations/xml-ingest/1.bin");
      unlinkSync("scratch/board/board.bin");
      rmSync(other);
    `;
    const hits = findSyncBoardDestructiveDeletes(banned, "banned.ts");
    expect(hits.map((hit) => hit.excerpt)).toEqual([
      "destructive archive method delete",
      'client.delete("generations/xml-ingest/1.bin")',
      'client.unlink("generations/xml-ingest/1.bin")',
      'unlinkSync("scratch/board/board.bin")',
      "rmSync(other)",
    ]);
  });

  test("sync:board does not read the live feed URL and does not delete R2 objects", () => {
    const source = readFileSync(resolve(REPO_ROOT, SYNC_BOARD), "utf8");
    expect(findFeedUrlReads(source, SYNC_BOARD)).toEqual([]);
    expect(findSyncBoardDestructiveDeletes(source, SYNC_BOARD)).toEqual([]);
  });
});
