// The spec Relay is pinned to, and links into it.

export const SPEC_VERSION = "1.0" as const;
export const SPEC_URL = "https://personalagentprotocol.org/docs/1.0/spec";
export const EXTENSIONS_URL = "https://personalagentprotocol.org/docs/1.0/extensions";

const SPEC_ANCHORS: Record<string, string> = {
  "3": "discovery",
  "3.1": "fields",
  "3.2": "oauth-server",
  "3.3": "extensions",
  "3.4": "versions",
  "4.1": "agent-identity",
  "4.2": "direct-sign-in",
  "4.3": "device-sign-in",
  "4.4": "refresh-tokens",
  "4.5": "access-tokens",
  "4.7": "scopes",
  "5.2": "session-header",
  "6": "web-browsing",
  "7": "apis",
  "8.1": "conversation-protocols",
  "9": "task-coverage",
};

const UCP_ANCHORS: Record<string, string> = {
  "2": "support",
  "3": "discovery",
  "4": "authorization",
  "5": "conversations",
};

/** "3.1" -> spec link, "UCP 3" -> UCP extension link. */
export function refUrl(ref: string): string {
  const ucp = /^UCP (\d+)$/.exec(ref);
  if (ucp) {
    const anchor = UCP_ANCHORS[ucp[1]!];
    return `${EXTENSIONS_URL}/ucp${anchor ? `#${anchor}` : ""}`;
  }
  const anchor = SPEC_ANCHORS[ref];
  return `${SPEC_URL}${anchor ? `#${anchor}` : ""}`;
}

/** Extensions defined on the spec site for 1.0, with the major versions defined there. */
export const KNOWN_EXTENSIONS: Record<string, string[]> = {
  "browser-control": ["1"],
  disclosures: ["1"],
  links: ["1"],
  "mediated-sign-in": ["1"],
  operations: ["3"],
  ucp: ["1"],
};

/** Conversation protocol types: `poppy` from spec 8.1, `ucp` from the UCP extension (UCP 5). */
export const KNOWN_CONVERSATION_TYPES = ["poppy", "ucp"];
export const KNOWN_API_TYPES = ["openapi", "mcp"];

export const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

export interface Version {
  major: number;
  minor: number;
}

export function parseVersion(v: unknown): Version | null {
  if (typeof v !== "string") return null;
  const m = /^(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(v);
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]) };
}

/** 3.4: same major, and before 1.0 the same minor too. */
export function compatible(a: Version, b: Version): boolean {
  if (a.major !== b.major) return false;
  if (a.major === 0) return a.minor === b.minor;
  return true;
}

export const IMPLEMENTED: Version = { major: 1, minor: 0 };
/** The fallback Relay also implements, because the documents live today still declare it. */
export const LEGACY: Version = { major: 0, minor: 4 };
