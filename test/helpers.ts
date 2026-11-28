import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Fetcher } from "../src/types";

export function fixture(name: string): string {
  return readFileSync(join(dirname(fileURLToPath(import.meta.url)), "fixtures", name), "utf8");
}

export type Route = { status?: number; body?: string; headers?: Record<string, string> } | string;

/** A fake network: URL -> response. Anything unlisted is a 404. Records what was requested. */
export function fakeNet(routes: Record<string, Route>): Fetcher & { calls: { url: string; init: RequestInit }[] } {
  const calls: { url: string; init: RequestInit }[] = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const r = routes[url];
    if (r === undefined) return new Response("Not found", { status: 404 });
    const route = typeof r === "string" ? { body: r } : r;
    return new Response(route.body ?? null, {
      status: route.status ?? 200,
      headers: { "content-type": "application/json", ...route.headers },
    });
  }) as Fetcher & { calls: typeof calls };
  f.calls = calls;
  return f;
}

export const SPEC_EXAMPLE_ROUTES: Record<string, Route> = {
  "https://example.com/.well-known/poppy.json": fixture("spec-example-1.0.poppy.json"),
  "https://example.com/.well-known/oauth-protected-resource": fixture("spec-example.prm.json"),
  "https://auth.example.com/.well-known/oauth-authorization-server": fixture("spec-example.as.json"),
};

export const PLATFORM_ROUTES: Record<string, Route> = {
  "https://www.records.example/.well-known/poppy.json": fixture("platform-0.4.poppy.json"),
  "https://www.records.example/.well-known/oauth-protected-resource": fixture("platform.prm.json"),
  "https://accounts.platform.example/.well-known/oauth-authorization-server/authentication/1001": fixture("platform.as.json"),
  "https://www.records.example/.well-known/ucp": fixture("platform.ucp.json"),
};
