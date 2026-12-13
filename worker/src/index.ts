/**
 * Cloudflare Worker entrypoint for unoci.
 * Thin adapter over `proxy/core.ts` backed by a native Cloudflare R2 binding (`env.BUCKET`).
 */

import unociWasm from "./unoci.wasm";
import { handleUnociRequest, type UnociConfig } from "../../proxy/core.ts";
import { R2Storage, type R2BucketBinding } from "../../proxy/storage/r2.ts";

interface AssetsBindingLike {
  fetch(request: Request): Promise<Response>;
}

interface ExecCtxLike {
  waitUntil(p: Promise<unknown>): void;
}

export interface Env extends UnociConfig {
  BUCKET: R2BucketBinding;
  ASSETS?: AssetsBindingLike;
}

export default {
  async fetch(request: Request, env: Env, ctx?: ExecCtxLike): Promise<Response> {
    const cache = (caches as unknown as { default?: Cache }).default;
    return handleUnociRequest(request, {
      storage: new R2Storage(env.BUCKET),
      wasmModule: unociWasm,
      config: env,
      cache,
      waitUntil: ctx ? (p) => ctx.waitUntil(p) : undefined,
      assetsFetch: env.ASSETS ? (req) => env.ASSETS!.fetch(req) : undefined,
    });
  },
};
