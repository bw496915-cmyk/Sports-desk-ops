/**
 * @file tests/support/deployment_lab_r2_fake.ts
 * @description In-memory CasR2ClientLike that enforces the same If-Match / If-None-Match
 * preconditions as R2. Tests never touch real credentials or the network.
 */

import type { CasR2ClientLike } from "../../lib/r2_manifest_cas.ts";
import { R2PreconditionFailedError } from "../../lib/r2_s3_client.ts";

interface ObjectRecord {
  readonly body: Uint8Array;
  readonly etag: string;
  readonly metadata?: Readonly<Record<string, string>>;
}

function digest(body: Uint8Array): string {
  return `"${new Bun.CryptoHasher("md5").update(body).digest("hex")}"`;
}

export class FakeDeploymentLabR2Client implements CasR2ClientLike {
  readonly objects = new Map<string, ObjectRecord>();
  readonly puts: Headers[] = [];

  async headEtag(key: string): Promise<string | null> {
    return this.objects.get(key)?.etag ?? null;
  }

  async write(key: string, data: Uint8Array | string): Promise<number> {
    const body =
      typeof data === "string" ? new TextEncoder().encode(data) : data;
    this.objects.set(key, { body, etag: digest(body) });
    return body.byteLength;
  }

  async writeWithMetadata(
    key: string,
    data: Uint8Array | string,
    options: {
      readonly ifMatch?: string;
      readonly ifNoneMatch?: string;
      readonly metadata?: Readonly<Record<string, string>>;
    } = {},
  ): Promise<number> {
    const headers = new Headers();
    if (options.ifMatch !== undefined) headers.set("if-match", options.ifMatch);
    if (options.ifNoneMatch !== undefined)
      headers.set("if-none-match", options.ifNoneMatch);
    this.puts.push(headers);
    const current = this.objects.get(key);
    if (
      options.ifMatch !== undefined &&
      (current === undefined || current.etag !== options.ifMatch)
    ) {
      throw new R2PreconditionFailedError(key);
    }
    if (options.ifNoneMatch === "*" && current !== undefined) {
      throw new R2PreconditionFailedError(key);
    }
    const body =
      typeof data === "string" ? new TextEncoder().encode(data) : data;
    this.objects.set(key, {
      body,
      etag: digest(body),
      ...(options.metadata === undefined ? {} : { metadata: options.metadata }),
    });
    return body.byteLength;
  }

  async getMetadata(
    key: string,
  ): Promise<Readonly<Record<string, string>> | null> {
    return this.objects.get(key)?.metadata ?? null;
  }

  file(key: string): {
    text(): Promise<string>;
    bytes(): Promise<Uint8Array>;
  } {
    return {
      text: async () => {
        const record = this.objects.get(key);
        if (record === undefined) throw new Error(`missing fake object ${key}`);
        return new TextDecoder().decode(record.body);
      },
      bytes: async () => {
        const record = this.objects.get(key);
        if (record === undefined) throw new Error(`missing fake object ${key}`);
        return record.body;
      },
    };
  }

  async stat(key: string): Promise<{ etag?: string; size?: number }> {
    const record = this.objects.get(key);
    if (record === undefined) return {};
    return { etag: record.etag, size: record.body.byteLength };
  }

  putRaw(key: string, body: string): void {
    const bytes = new TextEncoder().encode(body);
    this.objects.set(key, { body: bytes, etag: digest(bytes) });
  }
}
