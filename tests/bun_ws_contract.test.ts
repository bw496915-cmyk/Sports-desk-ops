/**
 * @file tests/bun_ws_contract.test.ts
 * @description Pins Bun v1.4.4+ `ws` 8.22.0, native `WebSocket` closing handshake/error
 * reporting, `Bun.serve` websocket pause/error, and `proxy.tls` isolation on the 1.4.5 pin.
 * Note: `ServerWebSocket.close()` with no code still sends a 2-byte `1000` Close frame
 * (`880203e8`), unlike client `WebSocket.close()` (`8880<mask>`, code `1005`).
 */

import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import http2 from "node:http2";
import { createRequire } from "node:module";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import tls from "node:tls";
import { createTlsFixture } from "./support/tls_fixture.ts";

interface WsClientInstance {
  readonly extensions?: string;
  readonly _socket?: unknown;
  readonly isPaused?: boolean;
  send(data: string | Buffer): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
  pause?(): void;
  resume?(): void;
  on(event: "open", listener: () => void): this;
  on(
    event: "message",
    listener: (data: Buffer, isBinary: boolean) => void,
  ): this;
  on(event: "error", listener: (err: NodeJS.ErrnoException) => void): this;
  on(event: "close", listener: (code: number, reason: Buffer) => void): this;
  once(event: "open", listener: () => void): this;
  once(
    event: "message",
    listener: (data: Buffer, isBinary: boolean) => void,
  ): this;
  once(event: "error", listener: (err: NodeJS.ErrnoException) => void): this;
  once(event: "close", listener: (code: number, reason: Buffer) => void): this;
}

interface WsClientConstructor {
  new (url: string, options?: Record<string, unknown>): WsClientInstance;
}

interface WsServerInstance {
  readonly options?: { readonly maxPayload?: number };
  address(): { port: number };
  close(): void;
  handleUpgrade(
    req: http.IncomingMessage,
    socket: Duplex,
    head: Buffer,
    cb: (ws: WsClientInstance) => void,
  ): void;
  emit(
    event: "connection",
    ws: WsClientInstance,
    req: http.IncomingMessage,
  ): boolean;
  once(event: "listening", listener: () => void): this;
  on(event: "connection", listener: (ws: WsClientInstance) => void): this;
}

interface BuiltinWsModule {
  readonly WebSocket: WsClientConstructor;
  readonly WebSocketServer: new (
    options?: Record<string, unknown>,
  ) => WsServerInstance;
  createWebSocketStream(
    ws: WsClientInstance,
    options?: { encoding?: BufferEncoding },
  ): Duplex;
}

const require = createRequire(import.meta.url);
const {
  WebSocket: WsClient,
  WebSocketServer,
  createWebSocketStream,
} = require("ws") as BuiltinWsModule;

const closeables: Array<() => void> = [];
afterAll(() => {
  for (const close of closeables.splice(0)) {
    try {
      close();
    } catch {
      // Already closed during the test.
    }
  }
});

interface RawWsServer {
  readonly port: number;
  close(): void;
}

function createRawWsServer(
  onSocket: (sock: Socket) => void,
): Promise<RawWsServer> {
  const server = createServer((sock) => {
    sock.on("error", () => {});
    sock.once("data", (buf) => {
      const match = buf
        .toString("utf8")
        .match(/Sec-WebSocket-Key:\s*([^\r\n]+)/i);
      if (!match?.[1]) {
        sock.end();
        return;
      }
      const accept = createHash("sha1")
        .update(`${match[1].trim()}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest("base64");
      sock.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      onSocket(sock);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port;
      const close = () => server.close();
      closeables.push(close);
      resolve({ port, close });
    });
  });
}

async function getClosedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

async function listenWss(
  options?: Record<string, unknown>,
): Promise<{ wss: WsServerInstance; port: number }> {
  const wss = new WebSocketServer({
    port: 0,
    host: "127.0.0.1",
    ...options,
  });
  await new Promise<void>((resolve) => wss.once("listening", resolve));
  closeables.push(() => wss.close());
  return { wss, port: wss.address().port };
}

function readErrorCode(ev: Event): string | undefined {
  const err = (ev as ErrorEvent).error as { code?: unknown } | undefined;
  return typeof err?.code === "string" ? err.code : undefined;
}

describe("ws (8.22.0 built-in port)", () => {
  test("createWebSocketStream, CONNECTING send guard, server socket shape, and 100 MiB default", async () => {
    const { wss, port } = await listenWss();
    expect(wss.options?.maxPayload).toBe(100 * 1024 * 1024);

    const box: {
      shape: {
        instanceofWs: boolean;
        hasSocket: boolean;
        hasPause: boolean;
        hasResume: boolean;
        isPaused: boolean;
      } | null;
    } = { shape: null };
    wss.on("connection", (sws) => {
      box.shape = {
        instanceofWs: sws instanceof WsClient,
        hasSocket: Boolean(sws._socket),
        hasPause: typeof sws.pause === "function",
        hasResume: typeof sws.resume === "function",
        isPaused: Boolean(sws.isPaused),
      };
      sws.on("error", () => {});
      sws.on("message", (data: Buffer) => sws.send(data));
    });

    const client = new WsClient(`ws://127.0.0.1:${port}/`);
    let connectingErr = "";
    try {
      client.send("too-early");
    } catch (error) {
      connectingErr = (error as Error).message;
    }
    expect(connectingErr).toContain("readyState 0 (CONNECTING)");

    const duplex = createWebSocketStream(client, { encoding: "utf8" });
    const echoed = await new Promise<string>((resolve, reject) => {
      duplex.once("data", (chunk: unknown) => resolve(String(chunk)));
      client.once("open", () => duplex.write("hello-stream"));
      client.once("error", reject);
    });
    expect(echoed).toBe("hello-stream");
    expect(box.shape).toEqual({
      instanceofWs: true,
      hasSocket: true,
      hasPause: true,
      hasResume: true,
      isPaused: false,
    });

    client.close();
    await new Promise<void>((resolve) => client.once("close", () => resolve()));
    wss.close();
  });

  test("error yields Error with code, HTTP 403 matches npm message, and close reason is Buffer", async () => {
    const closedPort = await getClosedPort();
    const refused = await new Promise<{
      isErr: boolean;
      code: string | undefined;
      closeCode: number;
      reasonIsBuf: boolean;
      reasonLen: number;
    }>((resolve) => {
      const client = new WsClient(`ws://127.0.0.1:${closedPort}/`);
      let errInfo: { isErr: boolean; code: string | undefined } = {
        isErr: false,
        code: undefined,
      };
      client.on("error", (err) => {
        errInfo = { isErr: err instanceof Error, code: err.code };
      });
      client.on("close", (closeCode, reason) => {
        resolve({
          ...errInfo,
          closeCode,
          reasonIsBuf: Buffer.isBuffer(reason),
          reasonLen: reason.length,
        });
      });
    });
    expect(refused).toEqual({
      isErr: true,
      code: "ECONNREFUSED",
      closeCode: 1006,
      reasonIsBuf: true,
      reasonLen: 0,
    });

    const http403 = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response("no", { status: 403 }),
    });
    closeables.push(() => http403.stop(true));
    const denied = await new Promise<{
      isErr: boolean;
      message: string;
      code: string | undefined;
      closeCode: number;
      reasonIsBuf: boolean;
    }>((resolve) => {
      const client = new WsClient(`ws://127.0.0.1:${http403.port}/`);
      let info: { isErr: boolean; message: string; code: string | undefined } =
        {
          isErr: false,
          message: "",
          code: undefined,
        };
      client.on("error", (err) => {
        info = {
          isErr: err instanceof Error,
          message: err.message,
          code: err.code,
        };
      });
      client.on("close", (closeCode, reason) => {
        resolve({ ...info, closeCode, reasonIsBuf: Buffer.isBuffer(reason) });
      });
    });
    http403.stop(true);
    expect(denied).toEqual({
      isErr: true,
      message: "Unexpected server response: 403",
      code: undefined,
      closeCode: 1006,
      reasonIsBuf: true,
    });
  });

  test("missing error listener exits non-zero as an uncaught exception", async () => {
    const closedPort = await getClosedPort();
    const proc = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `import { WebSocket } from "ws"; new WebSocket("ws://127.0.0.1:${closedPort}/");`,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(proc.exitCode).toBe(1);
  });

  test("maxPayload, perMessageDeflate, autoPong, skipUTF8Validation, and no-code 1005 close", async () => {
    const { wss, port } = await listenWss({
      maxPayload: 16,
      perMessageDeflate: true,
    });
    const errBox: { code: string | undefined } = { code: undefined };
    wss.on("connection", (sws) => {
      sws.on("error", (err) => {
        errBox.code = err.code;
      });
    });
    const negotiated = await new Promise<string>((resolve, reject) => {
      const client = new WsClient(`ws://127.0.0.1:${port}/`, {
        perMessageDeflate: true,
      });
      client.on("open", () => {
        const ext = String(client.extensions ?? "");
        client.send("x".repeat(64));
        resolve(ext);
      });
      client.on("error", reject);
    });
    await Bun.sleep(50);
    expect(negotiated).toContain("permessage-deflate");
    expect(errBox.code).toBe("WS_ERR_UNSUPPORTED_MESSAGE_LENGTH");
    wss.close();

    // No-code close reports 1005 on both ends for ws servers and clients.
    const { wss: closeWss, port: closePort } = await listenWss();
    const closeBox = { serverSeenClose: -1 };
    closeWss.on("connection", (sws) => {
      sws.on("error", () => {});
      sws.on("close", (code) => {
        closeBox.serverSeenClose = code;
      });
    });
    const clientClose = new WsClient(`ws://127.0.0.1:${closePort}/`);
    await new Promise<void>((resolve) =>
      clientClose.once("open", () => resolve()),
    );
    const clientSeenClose = await new Promise<number>((resolve) => {
      clientClose.once("close", (code) => resolve(code));
      clientClose.close();
    });
    await Bun.sleep(30);
    expect(clientSeenClose).toBe(1005);
    expect(closeBox.serverSeenClose).toBe(1005);
    closeWss.close();

    const { wss: srvCloseWss, port: srvClosePort } = await listenWss();
    srvCloseWss.on("connection", (sws) => {
      sws.on("error", () => {});
      sws.close();
    });
    const fromSrvClose = await new Promise<number>((resolve) => {
      const c = new WsClient(`ws://127.0.0.1:${srvClosePort}/`);
      c.once("close", (code) => resolve(code));
    });
    expect(fromSrvClose).toBe(1005);
    srvCloseWss.close();

    // Invalid UTF-8 frame: strict rejects with WS_ERR_INVALID_UTF8, skipUTF8Validation delivers bytes.
    const badUtf8Srv = await createRawWsServer((sock) => {
      sock.write(Buffer.from([0x81, 0x02, 0xff, 0xfe]));
    });
    const strictUtf8 = await new Promise<string | undefined>((resolve) => {
      const c = new WsClient(`ws://127.0.0.1:${badUtf8Srv.port}/`);
      let code: string | undefined;
      c.on("error", (err) => {
        code = err.code;
      });
      c.on("close", () => resolve(code));
    });
    expect(strictUtf8).toBe("WS_ERR_INVALID_UTF8");

    const skippedHex = await new Promise<string>((resolve, reject) => {
      const c = new WsClient(`ws://127.0.0.1:${badUtf8Srv.port}/`, {
        skipUTF8Validation: true,
      });
      c.once("message", (data: Buffer) => {
        const hex = data.toString("hex");
        c.terminate();
        resolve(hex);
      });
      c.once("error", reject);
    });
    expect(skippedHex).toBe("fffe");
    badUtf8Srv.close();

    // autoPong: false suppresses automatic Pong responses to server Ping frames.
    const pingSrv = await createRawWsServer((sock) => {
      let gotPong = false;
      sock.on("data", (buf) => {
        const bytes = typeof buf === "string" ? Buffer.from(buf) : buf;
        if ((bytes[0]! & 0x0f) === 0x0a) gotPong = true;
      });
      sock.write(Buffer.from([0x89, 0x02, 0x68, 0x69]));
      setTimeout(() => {
        sock.write(Buffer.from([0x81, 0x01, gotPong ? 0x31 : 0x30]));
      }, 80);
    });
    const checkPong = (autoPong: boolean) =>
      new Promise<boolean>((resolve) => {
        const c = new WsClient(`ws://127.0.0.1:${pingSrv.port}/`, { autoPong });
        c.once("message", (data: Buffer) => {
          c.terminate();
          resolve(data.toString() === "1");
        });
        c.on("error", () => {});
      });
    expect(await Promise.all([checkPong(true), checkPong(false)])).toEqual([
      true,
      false,
    ]);
    pingSrv.close();
  });

  test("auth, origin, followRedirects, handshakeTimeout, and closeTimeout", async () => {
    const hdrBox: {
      headers: { auth: string | null; origin: string | null } | null;
    } = { headers: null };
    const srv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req, server) {
        const url = new URL(req.url);
        if (url.pathname === "/hang") return new Promise<Response>(() => {});
        if (url.pathname === "/redir") {
          return new Response(null, {
            status: 302,
            headers: { location: `ws://127.0.0.1:${server.port}/ok` },
          });
        }
        hdrBox.headers = {
          auth: req.headers.get("authorization"),
          origin: req.headers.get("origin"),
        };
        return server.upgrade(req)
          ? undefined
          : new Response("no", { status: 426 });
      },
      websocket: {
        open(ws) {
          ws.send("ok");
          ws.close(1000, "bye");
        },
      },
    });
    closeables.push(() => srv.stop(true));

    const redir = await new Promise<{
      msg: string;
      code: number;
      reason: string;
    }>((resolve, reject) => {
      const c = new WsClient(`ws://127.0.0.1:${srv.port}/redir`, {
        auth: "alice:secret",
        origin: "https://desk.example",
        followRedirects: true,
        maxRedirects: 2,
      });
      let msg = "";
      c.on("message", (data: Buffer) => {
        msg = data.toString();
      });
      c.once("close", (code, reason) =>
        resolve({ msg, code, reason: reason.toString() }),
      );
      c.once("error", reject);
    });
    expect(redir).toEqual({ msg: "ok", code: 1000, reason: "bye" });
    expect(hdrBox.headers).toEqual({
      auth: "Basic YWxpY2U6c2VjcmV0",
      origin: "https://desk.example",
    });

    const hsTimeout = await new Promise<string>((resolve) => {
      const c = new WsClient(`ws://127.0.0.1:${srv.port}/hang`, {
        handshakeTimeout: 120,
      });
      c.once("error", (err) => resolve(err.message));
    });
    expect(hsTimeout).toBe("Opening handshake has timed out");
    srv.stop(true);

    const silentSrv = await createRawWsServer((sock) => {
      sock.on("data", () => {});
    });
    const closeTimeout = await new Promise<{ code: number; reasonLen: number }>(
      (resolve) => {
        const c = new WsClient(`ws://127.0.0.1:${silentSrv.port}/`, {
          closeTimeout: 150,
        });
        c.once("open", () => c.close());
        c.once("close", (code, reason) =>
          resolve({ code, reasonLen: reason.length }),
        );
      },
    );
    silentSrv.close();
    expect(closeTimeout).toEqual({ code: 1006, reasonLen: 0 });
  });
});

describe("native WebSocket closing handshake, errors, and Bun.serve websocket", () => {
  test("client close() sends empty masked Close frame (1005); ServerWebSocket.close() still sends 1000", async () => {
    const clientFrames: string[] = [];
    const capSrv = await createRawWsServer((sock) => {
      sock.on("data", (buf) => clientFrames.push(buf.toString("hex")));
    });
    await new Promise<void>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${capSrv.port}/`);
      ws.onopen = () => {
        ws.close();
        setTimeout(() => {
          ws.terminate();
          resolve();
        }, 60);
      };
    });
    capSrv.close();
    expect(clientFrames.length).toBeGreaterThanOrEqual(1);
    expect(clientFrames[0]!.startsWith("8880")).toBe(true);
    expect(clientFrames[0]!.length).toBe(12); // 2-byte header + 4-byte mask, empty payload

    const srvBox = { closeCode: -1 };
    const srv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req, server) =>
        server.upgrade(req) ? undefined : new Response("no", { status: 426 }),
      websocket: {
        close(_ws, code) {
          srvBox.closeCode = code;
        },
      },
    });
    closeables.push(() => srv.stop(true));

    const clientClose = await new Promise<{
      code: number;
      reason: string;
      wasClean: boolean;
    }>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/`);
      ws.onopen = () => ws.close();
      ws.onclose = (ev) =>
        resolve({ code: ev.code, reason: ev.reason, wasClean: ev.wasClean });
    });
    await Bun.sleep(20);
    expect(clientClose).toEqual({ code: 1005, reason: "", wasClean: true });
    expect(srvBox.closeCode).toBe(1005);
    srv.stop(true);

    // Measured contradiction on 1.4.5+a7733435c (and 1.4.6-canary.1):
    // ServerWebSocket.close() with no code emits 88 02 03 e8 (status 1000), not an empty frame (1005).
    const srvNoCode = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req, server) =>
        server.upgrade(req) ? undefined : new Response("no", { status: 426 }),
      websocket: {
        open(ws) {
          ws.close();
        },
      },
    });
    closeables.push(() => srvNoCode.stop(true));
    const serverWireHex = await new Promise<string>((resolve) => {
      const key = Buffer.alloc(16, 7).toString("base64");
      void Bun.connect({
        hostname: "127.0.0.1",
        port: srvNoCode.port as number,
        socket: {
          open(sock) {
            sock.write(
              `GET / HTTP/1.1\r\nHost: 127.0.0.1:${srvNoCode.port}\r\n` +
                "Upgrade: websocket\r\nConnection: Upgrade\r\n" +
                `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
            );
          },
          data(sock, data) {
            const text = Buffer.from(
              data.buffer,
              data.byteOffset,
              data.byteLength,
            ).toString("latin1");
            const sep = text.indexOf("\r\n\r\n");
            if (sep >= 0) {
              const rest = data.subarray(sep + 4);
              if (rest.byteLength > 0) {
                resolve(Buffer.from(rest).toString("hex"));
                sock.end();
              }
            } else {
              resolve(Buffer.from(data).toString("hex"));
              sock.end();
            }
          },
          close() {
            resolve("CLOSED_NO_FRAME");
          },
        },
      });
    });
    srvNoCode.stop(true);
    expect(serverWireHex).toBe("880203e8");
  });

  test("failed handshakes and invalid UTF-8 emit error then close 1006; TCP drop emits only close 1006", async () => {
    type WsEv =
      | { readonly type: "error"; readonly code: string | undefined }
      | {
          readonly type: "close";
          readonly code: number;
          readonly wasClean: boolean;
        };

    const closedPort = await getClosedPort();
    const refused = await new Promise<WsEv[]>((resolve) => {
      const events: WsEv[] = [];
      const ws = new WebSocket(`ws://127.0.0.1:${closedPort}/`);
      ws.onerror = (ev) => {
        events.push({ type: "error", code: readErrorCode(ev) });
      };
      ws.onclose = (ev) => {
        events.push({ type: "close", code: ev.code, wasClean: ev.wasClean });
        resolve(events);
      };
    });
    expect(refused).toEqual([
      { type: "error", code: "ECONNREFUSED" },
      { type: "close", code: 1006, wasClean: false },
    ]);

    const badUtf8Srv = await createRawWsServer((sock) => {
      sock.write(Buffer.from([0x81, 0x02, 0xff, 0xfe]));
    });
    const utf8 = await new Promise<WsEv[]>((resolve) => {
      const events: WsEv[] = [];
      const ws = new WebSocket(`ws://127.0.0.1:${badUtf8Srv.port}/`);
      ws.onerror = (ev) => {
        events.push({ type: "error", code: readErrorCode(ev) });
      };
      ws.onclose = (ev) => {
        events.push({ type: "close", code: ev.code, wasClean: ev.wasClean });
        resolve(events);
      };
    });
    badUtf8Srv.close();
    expect(utf8).toEqual([
      { type: "error", code: "WS_ERR_INVALID_UTF8" },
      { type: "close", code: 1006, wasClean: false },
    ]);

    const dropSrv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req, server) =>
        server.upgrade(req) ? undefined : new Response("no", { status: 426 }),
      websocket: {
        message(ws) {
          ws.terminate();
        },
      },
    });
    closeables.push(() => dropSrv.stop(true));
    const dropped = await new Promise<{
      errors: number;
      code: number;
      reason: string;
      wasClean: boolean;
    }>((resolve) => {
      let errors = 0;
      const ws = new WebSocket(`ws://127.0.0.1:${dropSrv.port}/`);
      ws.onopen = () => ws.send("drop");
      ws.onerror = () => {
        errors += 1;
      };
      ws.onclose = (ev) =>
        resolve({
          errors,
          code: ev.code,
          reason: ev.reason,
          wasClean: ev.wasClean,
        });
    });
    dropSrv.stop(true);
    expect(dropped).toEqual({
      errors: 0,
      code: 1006,
      reason: "",
      wasClean: false,
    });
  });

  test("Bun.serve websocket pause/resume/isPaused, error(error, ws), and optional message", async () => {
    const received: string[] = [];
    const seenErrors: Array<{
      isErr: boolean;
      hasSend: boolean;
      msg: string;
    }> = [];
    const wsBox: { socket: Bun.ServerWebSocket<undefined> | null } = {
      socket: null,
    };

    const srv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req, server) =>
        server.upgrade(req) ? undefined : new Response("no", { status: 426 }),
      websocket: {
        open(ws) {
          wsBox.socket = ws;
          ws.pause();
        },
        message(_ws, msg) {
          if (msg === "throw") throw new Error("boom-ws");
          received.push(String(msg));
        },
        error(err, ws) {
          seenErrors.push({
            isErr: err instanceof Error,
            hasSend: typeof ws.send === "function",
            msg: err.message,
          });
          ws.close(1011, "handler-error");
        },
      },
    });
    closeables.push(() => srv.stop(true));

    const client = new WebSocket(`ws://127.0.0.1:${srv.port}/`);
    await new Promise<void>((resolve) => {
      client.onopen = () => resolve();
    });
    expect(wsBox.socket?.isPaused).toBe(true);
    client.send("a");
    client.send("b");
    await Bun.sleep(60);
    expect(received).toEqual([]);
    const resumeRet = wsBox.socket?.resume();
    expect(resumeRet).toBeUndefined();
    expect(wsBox.socket?.isPaused).toBe(false);
    await Bun.sleep(60);
    expect(received).toEqual(["a", "b"]);

    const closeAfterThrow = await new Promise<{
      code: number;
      reason: string;
      wasClean: boolean;
    }>((resolve) => {
      client.onclose = (ev) =>
        resolve({ code: ev.code, reason: ev.reason, wasClean: ev.wasClean });
      client.send("throw");
    });
    expect(closeAfterThrow).toEqual({
      code: 1011,
      reason: "handler-error",
      wasClean: true,
    });
    expect(seenErrors).toEqual([
      { isErr: true, hasSend: true, msg: "boom-ws" },
    ]);
    srv.stop(true);

    // Optional message handler: empty websocket object accepts and closes cleanly.
    const emptySrv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req, server) =>
        server.upgrade(req) ? undefined : new Response("no", { status: 426 }),
      websocket: {},
    });
    closeables.push(() => emptySrv.stop(true));
    const emptyClose = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${emptySrv.port}/`);
      ws.onopen = () => {
        ws.send("ignored");
        ws.close();
      };
      ws.onclose = (ev) => resolve(ev.code);
    });
    emptySrv.stop(true);
    expect(emptyClose).toBe(1005);
  });

  test("proxy.tls applies only to the HTTPS proxy and tls applies only to the origin", async () => {
    const proxyFixture = await createTlsFixture("localhost");
    const originFixture = await createTlsFixture("origin.invalid");
    if (proxyFixture === null || originFixture === null) {
      proxyFixture?.cleanup();
      originFixture?.cleanup();
      return;
    }
    closeables.push(() => proxyFixture.cleanup());
    closeables.push(() => originFixture.cleanup());

    const proxyCa = readFileSync(proxyFixture.caPath);
    const originCa = readFileSync(originFixture.caPath);

    const originSrv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      tls: {
        key: readFileSync(originFixture.keyPath),
        cert: readFileSync(originFixture.certPath),
      },
      fetch: (req, server) =>
        server.upgrade(req) ? undefined : new Response("no", { status: 426 }),
      websocket: {
        message(ws, msg) {
          ws.send(`echo:${String(msg)}`);
        },
      },
    });
    closeables.push(() => originSrv.stop(true));

    let proxyHits = 0;
    const proxySrv = tls.createServer(
      {
        key: readFileSync(proxyFixture.keyPath),
        cert: readFileSync(proxyFixture.certPath),
      },
      (clientSock) => {
        proxyHits += 1;
        clientSock.on("error", () => {});
        clientSock.once("data", (buf) => {
          if (!/^CONNECT /i.test(buf.toString("utf8"))) {
            clientSock.end("HTTP/1.1 400 Bad Request\r\n\r\n");
            return;
          }
          const upstream = connect(
            originSrv.port as number,
            "127.0.0.1",
            () => {
              clientSock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
              clientSock.pipe(upstream);
              upstream.pipe(clientSock);
            },
          );
          upstream.on("error", () => clientSock.end());
        });
      },
    );
    await new Promise<void>((resolve) =>
      proxySrv.listen(0, "127.0.0.1", resolve),
    );
    closeables.push(() => proxySrv.close());
    const proxyPort = (proxySrv.address() as { port: number }).port;

    type ProxyAttemptResult =
      | { readonly ok: true; readonly data: string; readonly hits: number }
      | {
          readonly ok: false;
          readonly errCode: string | undefined;
          readonly closeCode: number;
          readonly hits: number;
        };

    const attempt = async (opts: Record<string, unknown>) => {
      const before = proxyHits;
      return new Promise<ProxyAttemptResult>((resolve) => {
        let errCode: string | undefined;
        // Use non-loopback target host so NO_PROXY (localhost,127.0.0.1,::1) does not bypass the proxy.
        const ws = new WebSocket("wss://origin.invalid:443/", opts as never);
        ws.onopen = () => ws.send("ping");
        ws.onmessage = (ev) => {
          ws.close();
          resolve({
            ok: true,
            data: String(ev.data),
            hits: proxyHits - before,
          });
        };
        ws.onerror = (ev) => {
          errCode = readErrorCode(ev);
        };
        ws.onclose = (ev) => {
          resolve({
            ok: false,
            errCode,
            closeCode: ev.code,
            hits: proxyHits - before,
          });
        };
      });
    };

    const proxyUrl = `https://localhost:${proxyPort}`;
    expect(
      await attempt({
        proxy: {
          url: proxyUrl,
          tls: { ca: proxyCa, rejectUnauthorized: true },
        },
        tls: { ca: originCa, rejectUnauthorized: true },
      }),
    ).toEqual({ ok: true, data: "echo:ping", hits: 1 });

    // Swapped CAs fail at the proxy TLS handshake (0 secure connections accepted).
    // Both fixtures use CN=Test CA, so OpenSSL reports a signature-verification failure on the
    // mismatched signer; the code string is platform-specific (macOS CERT_SIGNATURE_FAILURE,
    // Linux UNABLE_TO_VERIFY_LEAF_SIGNATURE), so the invariant is failure + close + no hits.
    const swapped = await attempt({
      proxy: {
        url: proxyUrl,
        tls: { ca: originCa, rejectUnauthorized: true },
      },
      tls: { ca: proxyCa, rejectUnauthorized: true },
    });
    if (swapped.ok) throw new Error("expected swapped-CA attempt to fail");
    expect(swapped.closeCode).toBe(1006);
    expect(swapped.hits).toBe(0);
    expect([
      "CERT_SIGNATURE_FAILURE",
      "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
    ]).toContain(swapped.errCode ?? "");

    // Trusted proxy + wrong origin CA completes proxy CONNECT (1 hit), then fails at origin TLS.
    const wrongOrigin = await attempt({
      proxy: {
        url: proxyUrl,
        tls: { ca: proxyCa, rejectUnauthorized: true },
      },
      tls: { ca: proxyCa, rejectUnauthorized: true },
    });
    if (wrongOrigin.ok)
      throw new Error("expected wrong-origin-CA attempt to fail");
    expect(wrongOrigin.closeCode).toBe(1006);
    expect(wrongOrigin.hits).toBe(1);
    expect([
      "CERT_SIGNATURE_FAILURE",
      "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
    ]).toContain(wrongOrigin.errCode ?? "");
  });
});

describe("deep WebSocket security and protocol boundaries", () => {
  test("client perMessageDeflate offer ignores compress:false and manual Sec-WebSocket-Extensions", async () => {
    const seen: Record<string, string | null> = {};
    const srv = createServer((sock) => {
      sock.on("error", () => {});
      sock.once("data", (buf) => {
        const text = buf.toString("utf8");
        const path = text.match(/^GET (\S+)/)?.[1] ?? "?";
        seen[path] =
          text.match(/Sec-WebSocket-Extensions:\s*([^\r\n]+)/i)?.[1] ?? null;
        sock.end();
      });
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    closeables.push(() => srv.close());
    const port = (srv.address() as { port: number }).port;

    for (const [path, opts] of [
      ["/default", undefined],
      ["/pmd-false", { perMessageDeflate: false }],
      ["/compress-false", { compress: false }],
      ["/manual-hdr", { headers: { "Sec-WebSocket-Extensions": "" } }],
    ] as const) {
      await new Promise<void>((resolve) => {
        const ws = opts
          ? new WebSocket(`ws://127.0.0.1:${port}${path}`, opts as never)
          : new WebSocket(`ws://127.0.0.1:${port}${path}`);
        ws.onerror = () => {};
        ws.onclose = () => resolve();
      });
    }
    srv.close();
    expect(seen).toEqual({
      "/default": "permessage-deflate; client_max_window_bits",
      "/pmd-false": null,
      "/compress-false": "permessage-deflate; client_max_window_bits",
      "/manual-hdr": "permessage-deflate; client_max_window_bits",
    });
  });

  test("compressed payload bombs are blocked on Bun.serve, ws server, and ws client", async () => {
    const bombBox: { gotLen: number | null } = { gotLen: null };
    const bunSrv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req, server) =>
        server.upgrade(req) ? undefined : new Response("no", { status: 426 }),
      websocket: {
        maxPayloadLength: 64,
        perMessageDeflate: true,
        message(_ws, msg) {
          bombBox.gotLen =
            typeof msg === "string" ? msg.length : msg.byteLength;
        },
      },
    });
    closeables.push(() => bunSrv.stop(true));
    const bunRes = await new Promise<{ code: number; wasClean: boolean }>(
      (resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${bunSrv.port}/`, {
          perMessageDeflate: true,
        } as never);
        ws.onopen = () => ws.send("A".repeat(4096));
        ws.onerror = () => {};
        ws.onclose = (ev) => resolve({ code: ev.code, wasClean: ev.wasClean });
      },
    );
    bunSrv.stop(true);
    expect(bunRes).toEqual({ code: 1009, wasClean: true });
    expect(bombBox.gotLen).toBeNull();

    const { wss: srvWss, port: srvPort } = await listenWss({
      maxPayload: 64,
      perMessageDeflate: true,
    });
    const srvBox: { code: string | undefined; gotLen: number | null } = {
      code: undefined,
      gotLen: null,
    };
    srvWss.on("connection", (sws) => {
      sws.on("error", (err) => {
        srvBox.code = err.code;
      });
      sws.on("message", (data: Buffer) => {
        srvBox.gotLen = data.byteLength;
      });
    });
    await new Promise<void>((resolve) => {
      const c = new WsClient(`ws://127.0.0.1:${srvPort}/`, {
        perMessageDeflate: true,
      });
      c.on("open", () => c.send("A".repeat(4096)));
      c.on("error", () => {});
      c.on("close", () => resolve());
    });
    srvWss.close();
    expect(srvBox).toEqual({
      code: "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH",
      gotLen: null,
    });

    const { wss: cliWss, port: cliPort } = await listenWss({
      perMessageDeflate: true,
    });
    cliWss.on("connection", (sws) => {
      sws.on("error", () => {});
      sws.send("Z".repeat(4096));
    });
    const cliRes = await new Promise<{
      code: string | undefined;
      gotLen: number | null;
      closeCode: number;
    }>((resolve) => {
      let code: string | undefined;
      let gotLen: number | null = null;
      const c = new WsClient(`ws://127.0.0.1:${cliPort}/`, {
        maxPayload: 64,
        perMessageDeflate: true,
      });
      c.on("message", (data: Buffer) => {
        gotLen = data.byteLength;
      });
      c.on("error", (err) => {
        code = err.code;
      });
      c.on("close", (closeCode) => resolve({ code, gotLen, closeCode }));
    });
    cliWss.close();
    expect(cliRes).toEqual({
      code: "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH",
      gotLen: null,
      closeCode: 1006,
    });
  });

  test("native protocol error taxonomy and close() validation match RFC 6455 boundaries", async () => {
    const cases: ReadonlyArray<readonly [Buffer, string]> = [
      [Buffer.from([0x88, 0x02, 0x03, 0xed]), "WS_ERR_INVALID_CLOSE_CODE"],
      [Buffer.from([0x88, 0x02, 0x03, 0xee]), "WS_ERR_INVALID_CLOSE_CODE"],
      [
        Buffer.from([0x88, 0x01, 0x03]),
        "WS_ERR_INVALID_CONTROL_PAYLOAD_LENGTH",
      ],
      [Buffer.from([0xc1, 0x01, 0x41]), "WS_ERR_UNEXPECTED_RSV_1"],
      [Buffer.from([0x08, 0x00]), "WS_ERR_EXPECTED_FIN"],
      [Buffer.from([0x83, 0x00]), "WS_ERR_INVALID_OPCODE"],
      [Buffer.from([0x81, 0x81, 0, 0, 0, 0, 0x41]), "WS_ERR_UNEXPECTED_MASK"],
      [
        Buffer.from([0x88, 0x04, 0x03, 0xe8, 0xff, 0xfe]),
        "WS_ERR_INVALID_UTF8",
      ],
      [
        Buffer.concat([
          Buffer.from([0x89, 126, 0x00, 126]),
          Buffer.alloc(126, 0x41),
        ]),
        "WS_ERR_INVALID_CONTROL_PAYLOAD_LENGTH",
      ],
    ];
    for (const [frame, expectedCode] of cases) {
      const srv = await createRawWsServer((sock) => {
        sock.write(frame);
      });
      const got = await new Promise<{
        errCode: string | undefined;
        closeCode: number;
        wasClean: boolean;
      }>((resolve) => {
        let errCode: string | undefined;
        const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/`);
        ws.onerror = (ev) => {
          errCode = readErrorCode(ev);
        };
        ws.onclose = (ev) =>
          resolve({ errCode, closeCode: ev.code, wasClean: ev.wasClean });
      });
      srv.close();
      expect(got).toEqual({
        errCode: expectedCode,
        closeCode: 1006,
        wasClean: false,
      });
    }

    const valSrv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req, server) =>
        server.upgrade(req) ? undefined : new Response("no", { status: 426 }),
      websocket: { open() {} },
    });
    closeables.push(() => valSrv.stop(true));
    const names = await new Promise<Record<string, string>>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${valSrv.port}/`);
      ws.onopen = () => {
        const out: Record<string, string> = {};
        const checks: ReadonlyArray<readonly [string, () => void]> = [
          ["code-1005", () => ws.close(1005)],
          ["code-1006", () => ws.close(1006)],
          ["code-1015", () => ws.close(1015)],
          ["code-2999", () => ws.close(2999)],
          ["reason-124B-ascii", () => ws.close(1000, "a".repeat(124))],
          ["reason-124B-utf8", () => ws.close(1000, "é".repeat(62))],
        ];
        for (const [k, fn] of checks) {
          try {
            fn();
            out[k] = "ALLOWED";
          } catch (error) {
            out[k] = (error as Error).name;
          }
        }
        ws.terminate();
        resolve(out);
      };
    });
    valSrv.stop(true);
    expect(names).toEqual({
      "code-1005": "InvalidAccessError",
      "code-1006": "InvalidAccessError",
      "code-1015": "InvalidAccessError",
      "code-2999": "InvalidAccessError",
      "reason-124B-ascii": "SyntaxError",
      "reason-124B-utf8": "SyntaxError",
    });
  });

  test("ws sws.close() wire frame is 8800; createWebSocketStream propagates backpressure", async () => {
    const { wss, port } = await listenWss();
    wss.on("connection", (sws) => {
      sws.on("error", () => {});
      sws.close();
    });
    const wireHex = await new Promise<string>((resolve) => {
      const key = Buffer.alloc(16, 9).toString("base64");
      void Bun.connect({
        hostname: "127.0.0.1",
        port,
        socket: {
          open(sock) {
            sock.write(
              `GET / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n` +
                "Upgrade: websocket\r\nConnection: Upgrade\r\n" +
                `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
            );
          },
          data(sock, data) {
            const text = Buffer.from(
              data.buffer,
              data.byteOffset,
              data.byteLength,
            ).toString("latin1");
            const sep = text.indexOf("\r\n\r\n");
            if (sep >= 0) {
              const rest = data.subarray(sep + 4);
              if (rest.byteLength > 0) {
                resolve(Buffer.from(rest).toString("hex"));
                sock.end();
              }
            } else {
              resolve(Buffer.from(data).toString("hex"));
              sock.end();
            }
          },
          close() {
            resolve("CLOSED_NO_FRAME");
          },
        },
      });
    });
    wss.close();
    expect(wireHex).toBe("8800");

    const chunkSize = 16 * 1024;
    const { wss: bpWss, port: bpPort } = await listenWss();
    bpWss.on("connection", (sws) => {
      sws.on("error", () => {});
      for (let i = 0; i < 8; i++) {
        sws.send(`msg-${i}-${"x".repeat(chunkSize)}`);
      }
      sws.close(1000, "done");
    });
    const client = new WsClient(`ws://127.0.0.1:${bpPort}/`);
    const duplex = createWebSocketStream(client, {
      encoding: "utf8",
      highWaterMark: chunkSize,
    } as { encoding: BufferEncoding });
    duplex.pause();
    await Bun.sleep(100);
    expect(client.isPaused).toBe(true);
    let gotBytes = 0;
    let chunks = 0;
    duplex.on("data", (chunk: unknown) => {
      chunks += 1;
      gotBytes += String(chunk).length;
    });
    const ended = new Promise<void>((resolve) => duplex.once("end", resolve));
    duplex.resume();
    await ended;
    bpWss.close();
    expect(chunks).toBe(8);
    expect(gotBytes).toBe(8 * (6 + chunkSize));
  });

  test("ws createConnection, lookup(all), maxRedirects:0, protocolVersion, close() validation, and HTTP/2", async () => {
    const hSrv = http.createServer();
    const wss = new WebSocketServer({ noServer: true });
    let upgraded = false;
    wss.on("connection", (sws) => {
      upgraded = true;
      sws.on("error", () => {});
      sws.send("up-ok");
      sws.close(1000, "bye");
    });
    hSrv.on("upgrade", (req, sock, head) => {
      wss.handleUpgrade(req, sock, head, (ws) => {
        wss.emit("connection", ws, req);
      });
    });
    await new Promise<void>((resolve) => hSrv.listen(0, "127.0.0.1", resolve));
    closeables.push(() => hSrv.close());
    const hPort = (hSrv.address() as { port: number }).port;

    let seenAll: unknown = null;
    const lookupMsg = await new Promise<string>((resolve, reject) => {
      const c = new WsClient(`ws://fake-lookup.invalid:${hPort}/`, {
        lookup: (
          _host: string,
          opts: { all?: boolean },
          cb: (
            err: Error | null,
            addr: Array<{ address: string; family: number }> | string,
            family?: number,
          ) => void,
        ) => {
          seenAll = opts?.all;
          if (opts?.all) cb(null, [{ address: "127.0.0.1", family: 4 }]);
          else cb(null, "127.0.0.1", 4);
        },
      });
      c.once("message", (d: Buffer) => resolve(d.toString()));
      c.once("error", reject);
    });
    expect(upgraded).toBe(true);
    expect(seenAll).toBe(true);
    expect(lookupMsg).toBe("up-ok");

    let createConnCalled = false;
    const ccMsg = await new Promise<string>((resolve, reject) => {
      const c = new WsClient("ws://ignored.invalid:9999/", {
        createConnection: () => {
          createConnCalled = true;
          return connect(hPort, "127.0.0.1");
        },
      });
      c.once("message", (d: Buffer) => resolve(d.toString()));
      c.once("error", reject);
    });
    expect(createConnCalled).toBe(true);
    expect(ccMsg).toBe("up-ok");
    hSrv.close();

    // protocolVersion 99 rejects synchronously; 8 sends Sec-WebSocket-Version: 8 on the wire.
    expect(() => {
      new WsClient(`ws://127.0.0.1:${hPort}/`, { protocolVersion: 99 });
    }).toThrow(RangeError);
    const seenProto = await new Promise<string | null>((resolve) => {
      const raw = createServer((sock) => {
        sock.once("data", (buf) => {
          const ver =
            buf
              .toString("utf8")
              .match(/Sec-WebSocket-Version:\s*(\S+)/i)?.[1] ?? null;
          sock.end("HTTP/1.1 400 Bad Request\r\n\r\n");
          raw.close();
          resolve(ver);
        });
      });
      raw.listen(0, "127.0.0.1", () => {
        const p = (raw.address() as { port: number }).port;
        const c = new WsClient(`ws://127.0.0.1:${p}/`, { protocolVersion: 8 });
        c.on("error", () => {});
      });
    });
    expect(seenProto).toBe("8");

    // maxRedirects: 0 fails on 302; ws client close() validates with TypeError/RangeError.
    const redirSrv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req, server) =>
        new URL(req.url).pathname === "/redir"
          ? new Response(null, {
              status: 302,
              headers: { location: `ws://127.0.0.1:${server.port}/ok` },
            })
          : server.upgrade(req)
            ? undefined
            : new Response("no", { status: 426 }),
      websocket: { open() {} },
    });
    closeables.push(() => redirSrv.stop(true));
    const redirErr = await new Promise<string>((resolve) => {
      const c = new WsClient(`ws://127.0.0.1:${redirSrv.port}/redir`, {
        followRedirects: true,
        maxRedirects: 0,
      });
      c.once("error", (err) => resolve(err.message));
    });
    expect(redirErr).toBe("Maximum redirects exceeded");

    const closeNames = await new Promise<Record<string, string>>((resolve) => {
      const c = new WsClient(`ws://127.0.0.1:${redirSrv.port}/ok`);
      c.once("open", () => {
        const out: Record<string, string> = {};
        for (const [k, fn] of [
          ["code-1005", () => c.close(1005)],
          ["code-1006", () => c.close(1006)],
          ["reason-124B", () => c.close(1000, "a".repeat(124))],
        ] as const) {
          try {
            fn();
            out[k] = "ALLOWED";
          } catch (error) {
            out[k] = (error as Error).name;
          }
        }
        c.terminate();
        resolve(out);
      });
    });
    redirSrv.stop(true);
    expect(closeNames).toEqual({
      "code-1005": "TypeError",
      "code-1006": "TypeError",
      "reason-124B": "RangeError",
    });

    const fixture = await createTlsFixture("origin.invalid");
    if (fixture !== null) {
      closeables.push(() => fixture.cleanup());
      const h2 = http2.createSecureServer({
        key: readFileSync(fixture.keyPath),
        cert: readFileSync(fixture.certPath),
        allowHTTP1: true,
      });
      const h2Wss = new WebSocketServer({ server: h2 });
      await new Promise<void>((resolve) => h2.listen(0, "127.0.0.1", resolve));
      closeables.push(() => {
        h2Wss.close();
        h2.close();
      });
      const h2Port = (h2.address() as { port: number }).port;
      h2Wss.on("connection", (sws) => {
        sws.on("error", () => {});
        sws.send("h2-ok");
        sws.close();
      });
      const h2Msg = await new Promise<string>((resolve, reject) => {
        const c = new WsClient(`wss://origin.invalid:${h2Port}/`, {
          createConnection: () =>
            tls.connect({
              host: "127.0.0.1",
              port: h2Port,
              servername: "origin.invalid",
              ca: readFileSync(fixture.caPath),
              ALPNProtocols: ["http/1.1"],
            }),
        });
        c.once("message", (d: Buffer) => resolve(d.toString()));
        c.once("error", reject);
      });
      expect(h2Msg).toBe("h2-ok");
    }
  });

  test("ServerWebSocket.pause() allows outbound send/ping; ws+unix: dials Unix socket directly", async () => {
    const outBox = { isPaused: false, sendRet: 0, pingRet: 0 };
    const srv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req, server) =>
        server.upgrade(req) ? undefined : new Response("no", { status: 426 }),
      websocket: {
        open(ws) {
          ws.pause();
          outBox.isPaused = ws.isPaused;
          outBox.sendRet = ws.send("while-paused");
          outBox.pingRet = ws.ping("p");
        },
      },
    });
    closeables.push(() => srv.stop(true));
    const got = await new Promise<string>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/`);
      ws.onmessage = (ev) => {
        resolve(String(ev.data));
        ws.close();
      };
    });
    srv.stop(true);
    expect(got).toBe("while-paused");
    expect(outBox).toEqual({ isPaused: true, sendRet: 12, pingRet: 1 });

    // Confirms why remote WS configs must reject ws+unix:/wss+unix: (bypasses proxy).
    const uDir = mkdtempSync(join(tmpdir(), "bun-ws-unix-"));
    closeables.push(() => rmSync(uDir, { recursive: true, force: true }));
    const sockPath = join(uDir, "ws.sock");
    const uSrv = Bun.serve({
      unix: sockPath,
      fetch: (req, server) =>
        server.upgrade(req) ? undefined : new Response("no", { status: 426 }),
      websocket: {
        open(ws) {
          ws.send("unix-ok");
          ws.close();
        },
      },
    });
    closeables.push(() => uSrv.stop(true));
    const uMsg = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(`ws+unix://${sockPath}:/`);
      ws.onmessage = (ev) => resolve(String(ev.data));
      ws.onerror = (ev) => reject(new Error(readErrorCode(ev) ?? "unix-err"));
    });
    uSrv.stop(true);
    expect(uMsg).toBe("unix-ok");
  });

  test("proxy string shares tls, empty proxy.tls decouples, wrong SAN gives ALTNAME, and explicit rejectUnauthorized overrides env=0", async () => {
    if (Bun.which("openssl") === null) return;
    const makeDistinctCert = (hostname: string) => {
      const dir = mkdtempSync(join(tmpdir(), "bun-ws-distinct-tls-"));
      closeables.push(() => rmSync(dir, { recursive: true, force: true }));
      const proc = Bun.spawnSync(
        [
          "openssl",
          "req",
          "-x509",
          "-newkey",
          "rsa:2048",
          "-nodes",
          "-keyout",
          "s.key",
          "-out",
          "s.crt",
          "-days",
          "2",
          "-subj",
          `/CN=${hostname}`,
          "-addext",
          `subjectAltName=DNS:${hostname}`,
        ],
        { cwd: dir, stdout: "pipe", stderr: "pipe" },
      );
      if (proc.exitCode !== 0) {
        throw new Error(`openssl failed: ${proc.stderr.toString()}`);
      }
      return {
        caPath: join(dir, "s.crt"),
        keyPath: join(dir, "s.key"),
        certPath: join(dir, "s.crt"),
      };
    };
    // Distinct subject DNs avoid BoringSSL/OpenSSL CA-store collision when passing ca: [proxyCa, originCa].
    const proxyFixture = makeDistinctCert("localhost");
    const originFixture = makeDistinctCert("origin.invalid");
    const wrongSanFixture = makeDistinctCert("other.invalid");

    const proxyCa = readFileSync(proxyFixture.caPath);
    const originCa = readFileSync(originFixture.caPath);
    const wrongSanCa = readFileSync(wrongSanFixture.caPath);

    const originSrv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      tls: {
        key: readFileSync(originFixture.keyPath),
        cert: readFileSync(originFixture.certPath),
      },
      fetch: (req, server) =>
        server.upgrade(req) ? undefined : new Response("no", { status: 426 }),
      websocket: {
        message(ws, msg) {
          ws.send(`echo:${String(msg)}`);
        },
      },
    });
    const wrongSanSrv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      tls: {
        key: readFileSync(wrongSanFixture.keyPath),
        cert: readFileSync(wrongSanFixture.certPath),
      },
      fetch: (req, server) =>
        server.upgrade(req) ? undefined : new Response("no", { status: 426 }),
      websocket: { message() {} },
    });
    closeables.push(() => originSrv.stop(true));
    closeables.push(() => wrongSanSrv.stop(true));

    let proxyHits = 0;
    let targetPort = originSrv.port as number;
    const proxySrv = tls.createServer(
      {
        key: readFileSync(proxyFixture.keyPath),
        cert: readFileSync(proxyFixture.certPath),
      },
      (clientSock) => {
        proxyHits += 1;
        clientSock.on("error", () => {});
        clientSock.once("data", (buf) => {
          if (!/^CONNECT /i.test(buf.toString("utf8"))) {
            clientSock.end("HTTP/1.1 400 Bad Request\r\n\r\n");
            return;
          }
          const upstream = connect(targetPort, "127.0.0.1", () => {
            clientSock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
            clientSock.pipe(upstream);
            upstream.pipe(clientSock);
          });
          upstream.on("error", () => clientSock.end());
        });
      },
    );
    await new Promise<void>((resolve) =>
      proxySrv.listen(0, "127.0.0.1", resolve),
    );
    closeables.push(() => proxySrv.close());
    const proxyPort = (proxySrv.address() as { port: number }).port;
    const proxyUrl = `https://localhost:${proxyPort}`;

    const attempt = async (opts: Record<string, unknown>) => {
      const before = proxyHits;
      return new Promise<{
        ok: boolean;
        data?: string;
        errCode?: string | undefined;
        closeCode?: number;
        hits: number;
      }>((resolve) => {
        let errCode: string | undefined;
        const ws = new WebSocket("wss://origin.invalid:443/", opts as never);
        ws.onopen = () => ws.send("ping");
        ws.onmessage = (ev) => {
          ws.close();
          resolve({
            ok: true,
            data: String(ev.data),
            hits: proxyHits - before,
          });
        };
        ws.onerror = (ev) => {
          errCode = readErrorCode(ev);
        };
        ws.onclose = (ev) => {
          resolve({
            ok: false,
            errCode,
            closeCode: ev.code,
            hits: proxyHits - before,
          });
        };
      });
    };

    expect(
      await attempt({
        proxy: proxyUrl,
        tls: { ca: [proxyCa, originCa], rejectUnauthorized: true },
      }),
    ).toEqual({ ok: true, data: "echo:ping", hits: 1 });

    // Empty proxy.tls: {} prevents origin tls from applying to the proxy hop.
    expect(
      await attempt({
        proxy: { url: proxyUrl, tls: {} },
        tls: { ca: originCa, rejectUnauthorized: true },
      }),
    ).toEqual({
      ok: false,
      errCode: "DEPTH_ZERO_SELF_SIGNED_CERT",
      closeCode: 1006,
      hits: 0,
    });

    targetPort = wrongSanSrv.port as number;
    expect(
      await attempt({
        proxy: {
          url: proxyUrl,
          tls: { ca: proxyCa, rejectUnauthorized: true },
        },
        tls: { ca: wrongSanCa, rejectUnauthorized: true },
      }),
    ).toEqual({
      ok: false,
      errCode: "ERR_TLS_CERT_ALTNAME_INVALID",
      closeCode: 1006,
      hits: 1,
    });

    // Explicit proxy.tls.rejectUnauthorized: true still rejects under NODE_TLS_REJECT_UNAUTHORIZED=0.
    const proc = Bun.spawn(
      [
        process.execPath,
        "-e",
        `import { readFileSync } from "node:fs";
         const ws = new WebSocket("wss://origin.invalid:443/", {
           proxy: { url: ${JSON.stringify(proxyUrl)}, tls: { rejectUnauthorized: true } },
           tls: { ca: readFileSync(${JSON.stringify(originFixture.caPath)}), rejectUnauthorized: true },
         } as never);
         ws.onerror = (ev) => console.log("ERR:" + ((ev as ErrorEvent).error as { code?: string })?.code);
         ws.onclose = (ev) => { console.log("CLOSE:" + ev.code); process.exit(0); };`,
      ],
      {
        env: { ...process.env, NODE_TLS_REJECT_UNAUTHORIZED: "0" },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [envOut] = await Promise.all([
      new Response(proc.stdout).text(),
      proc.exited,
    ]);
    expect(envOut.trim()).toBe("ERR:DEPTH_ZERO_SELF_SIGNED_CERT\nCLOSE:1006");
  });

  test("websocket.error(error, ws) hook ordering across open/message/drain/close and self-throw exit 1", () => {
    const runHook = (hook: string) =>
      Bun.spawnSync(
        [
          process.execPath,
          "-e",
          `const hook = ${JSON.stringify(hook)};
           const seen = [];
           const srv = Bun.serve({
             port: 0, hostname: "127.0.0.1",
             fetch: (r, s) => (s.upgrade(r) ? undefined : new Response("no", { status: 426 })),
             websocket: {
               open(ws) {
                 if (hook === "open") { seen.push("open-throw"); throw new Error("err-open"); }
                 if (hook === "drain") {
                   for (let i = 0; i < 400; i++) {
                     if (ws.send("x".repeat(64 * 1024)) === -1) { seen.push("bp"); break; }
                   }
                 }
               },
               message() {
                 if (hook === "message" || hook === "error-throws") {
                   seen.push("msg-throw");
                   throw new Error("err-msg");
                 }
               },
               drain() { if (hook === "drain") { seen.push("drain-throw"); throw new Error("err-drain"); } },
               close(_ws, code) {
                 seen.push("close:" + code);
                 if (hook === "close") { seen.push("close-throw"); throw new Error("err-close"); }
               },
               error(err, ws) {
                 seen.push("error:" + err.message + ":" + typeof ws?.close);
                 if (hook === "error-throws") throw new Error("nested-err");
                 try { ws.close(1011, "handled"); } catch { seen.push("close-in-err-threw"); }
               },
             },
           });
           const ws = new WebSocket("ws://127.0.0.1:" + srv.port + "/");
           const t = setTimeout(() => { ws.terminate(); console.log(JSON.stringify({ timeout: true, seen })); srv.stop(true); process.exit(0); }, 600);
           ws.onopen = () => {
             if (hook === "message" || hook === "error-throws") ws.send("go");
             if (hook === "close") ws.close(1000, "bye");
           };
           ws.onclose = (ev) => {
             clearTimeout(t);
             setTimeout(() => { console.log(JSON.stringify({ code: ev.code, wasClean: ev.wasClean, seen })); srv.stop(true); }, 30);
           };`,
        ],
        { stdout: "pipe", stderr: "pipe" },
      );

    const openRes = runHook("open");
    expect(openRes.exitCode).toBe(0);
    expect(JSON.parse(openRes.stdout.toString())).toEqual({
      code: 1006,
      wasClean: false,
      seen: ["open-throw", "close:1006", "error:err-open:function"],
    });

    const msgRes = runHook("message");
    expect(msgRes.exitCode).toBe(0);
    expect(JSON.parse(msgRes.stdout.toString())).toEqual({
      code: 1011,
      wasClean: true,
      seen: ["msg-throw", "error:err-msg:function", "close:1011"],
    });

    const drainRes = runHook("drain");
    expect(drainRes.exitCode).toBe(0);
    expect(JSON.parse(drainRes.stdout.toString())).toEqual({
      code: 1011,
      wasClean: true,
      seen: ["bp", "drain-throw", "error:err-drain:function", "close:1011"],
    });

    const closeRes = runHook("close");
    expect(closeRes.exitCode).toBe(0);
    expect(JSON.parse(closeRes.stdout.toString())).toEqual({
      code: 1000,
      wasClean: true,
      seen: ["close:1000", "close-throw", "error:err-close:function"],
    });

    const nestedRes = runHook("error-throws");
    expect(nestedRes.exitCode).toBe(1);
  });
});
