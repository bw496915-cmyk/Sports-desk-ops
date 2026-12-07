declare module "cloudflare:workers" {
  export class DurableObject<Env = unknown> {
    protected readonly ctx: unknown;
    protected readonly env: Env;
    constructor(ctx: unknown, env: Env);
  }
}

interface Env {
  readonly PROOF_NONCE_LEDGER: {
    getByName(name: string): {
      consume(input: {
        readonly nonce: string;
        readonly surface: string;
        readonly issuedAtMs: number;
        readonly expiresAtMs: number;
      }): Promise<"OK" | "REPLAY">;
    };
  };
  readonly PROOF_NONCE_AUTH_TOKEN?: string;
}
