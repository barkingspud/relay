// Shapes shared by the inspector, the API, and the page.

export type Level = "pass" | "fail" | "warn" | "info";

export interface Check {
  /** Stable id, so tests and the field-note tally can refer to a rule. */
  id: string;
  level: Level;
  message: string;
  /** Section of the pinned spec (e.g. "3.1") or of an extension (e.g. "UCP 3"). */
  ref: string;
}

export interface HttpExchange {
  method: "GET" | "POST";
  url: string;
  status: number | null;
  /** Only an allowlist of response headers is kept; cookies never are. */
  headers: Record<string, string>;
  /** Redacted, truncated body text, for display. */
  body?: string;
  error?: string;
  /** Typed outcome when the request didn't complete: an invocation limit (`budget`, `deadline`), this request's own `timeout`, or another failure. */
  outcome?: import("./limits").FetchOutcome;
  ms: number;
  /** For POSTs: what Relay sent, for the trace. */
  requestBody?: string;
}

export interface Step {
  title: string;
  exchanges: HttpExchange[];
  checks: Check[];
  /** Advisory steps judge a document a 1.0 Personal Agent would not use anyway. */
  advisory?: boolean;
}

export interface Channel {
  kind: "conversation" | "api" | "web" | "tasks" | "extension";
  type: string;
  url?: string;
  description?: string;
  /** Whether a Personal Agent implementing only the pinned spec (plus listed extensions) knows this type. */
  known: boolean;
  note?: string;
}

export interface SignIn {
  issuer: string | null;
  disabled: boolean;
  direct: boolean;
  device: boolean;
  par: "required" | "offered" | "no";
  dpop: boolean;
  scopes: string[];
}

export type Verdict =
  | "usable" // a strict 1.0 Personal Agent can use this document
  | "not-usable" // a document exists, but a 1.0 Personal Agent MUST NOT use it
  | "not-found" // no poppy.json at the well-known URL
  | "error"; // the inspector could not complete (bad input, network)

export interface Report {
  input: string;
  host: string | null;
  inspectedAt: string;
  spec: { version: "1.0"; url: string };
  verdict: Verdict;
  headline: string;
  declaredVersion: string | null;
  chosenVersion: string | null;
  organization: { name?: string; domain?: string } | null;
  signIn: SignIn | null;
  channels: Channel[];
  /** What a Personal Agent can do here without signing the User in. */
  signedOut: string[];
  steps: Step[];
  counts: Record<Level, number>;
  /** True when the document was used through the 0.4 fallback. */
  fallback: boolean;
  /** True when only sign-in checks fail, so the document is usable signed out. */
  signedOutOnly: boolean;
  ucp: UcpInfo | null;
}

export interface UcpInfo {
  profileUrl: string;
  version: string | null;
  /** For display, capped at 100 names. Catalog eligibility is decided from the full list, before this cap. */
  capabilities: string[];
  /** The dev.ucp.shopping MCP endpoint, where catalog search lives. */
  mcpEndpoint: string | null;
}

export type Fetcher = (url: string, init: RequestInit) => Promise<Response>;
