/**
 * @file functions/_proof.ts
 * @description Cloudflare Pages Function for POST /_proof. Reads the signed
 * BuildAttestation and bundle manifest from the release environment, verifies
 * the runtime commit binding and returns a Pages-surface ProbeProof.
 */

import {
  handlePagesProofRequest,
  type PagesProofEnv,
} from "../lib/deployment_lab/pages_proof.ts";

interface PagesFunctionContext {
  readonly request: Request;
  readonly env: PagesProofEnv;
}

export async function onRequest(
  context: PagesFunctionContext,
): Promise<Response> {
  return handlePagesProofRequest(context.request, context.env);
}
