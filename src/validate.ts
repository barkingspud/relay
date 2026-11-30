// Field-level checks of a poppy.json document against the pinned 1.0 spec (section 3.1 and
// the sections it points to). Pure: no network. The inspector adds the checks that need fetches.

import { describeValue, nameOf } from "./redact";
import { KNOWN_API_TYPES, KNOWN_CONVERSATION_TYPES, knownExtensionVersions, parseVersion } from "./spec";
import type { Channel, Check, Level } from "./types";

type Json = Record<string, unknown>;

export interface DocumentFindings {
  checks: Check[];
  channels: Channel[];
  organization: { name?: string; domain?: string } | null;
}

const isObj = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string";

export function isHttpsUrl(v: unknown): v is string {
  if (!isStr(v)) return false;
  try {
    return new URL(v).protocol === "https:";
  } catch {
    return false;
  }
}

/** "example.com" or "example.com:8443", from a URL's host as served. */
export function servedDomain(url: URL): string {
  return url.port && url.port !== "443" ? `${url.hostname}:${url.port}` : url.hostname;
}

export function validateDocument(doc: Json, servedHost: string): DocumentFindings {
  const checks: Check[] = [];
  const channels: Channel[] = [];
  const add = (id: string, level: Level, message: string, ref: string) => checks.push({ id, level, message, ref });

  // protocol_version (3.1). Compatibility is judged by the inspector (3.4).
  if (!("protocol_version" in doc)) add("version.missing", "fail", "`protocol_version` is required.", "3.1");
  else if (!parseVersion(doc.protocol_version))
    add("version.format", "fail", `\`protocol_version\` must be "major.minor"; got ${describeValue(doc.protocol_version)}.`, "3.1");

  // organization (3.1)
  let organization: DocumentFindings["organization"] = null;
  const org = doc.organization;
  if (!isObj(org)) {
    add("org.missing", "fail", "`organization` is required, with `name` and `domain`.", "3.1");
  } else {
    organization = {
      ...(isStr(org.name) ? { name: org.name } : {}),
      ...(isStr(org.domain) ? { domain: org.domain } : {}),
    };
    if (!isStr(org.name) || !org.name.trim()) add("org.name", "fail", "`organization.name` is required.", "3.1");
    if (!isStr(org.domain)) {
      add("org.domain.missing", "fail", "`organization.domain` is required.", "3.1");
    } else if (org.domain.toLowerCase() !== servedHost.toLowerCase()) {
      add(
        "org.domain.mismatch",
        "fail",
        `\`organization.domain\` is ${describeValue(org.domain)}, but the document was served by "${servedHost}". A Personal Agent must not use a document that names another host.`,
        "3",
      );
    } else {
      add("org.domain.match", "pass", `\`organization.domain\` matches the host that served the document (${servedHost}).`, "3");
    }
    if ("logo_uri" in org && !isHttpsUrl(org.logo_uri)) add("org.logo", "fail", "`organization.logo_uri` must be an HTTPS URL.", "3.1");
  }

  // At least one channel (3.1)
  if (!("agent" in doc) && !("apis" in doc) && !("web" in doc)) {
    add("channels.none", "fail", "At least one of `agent`, `apis`, or `web` is required.", "3.1");
  }

  // auth (3.1, 4.7)
  const auth = doc.auth;
  if ("auth" in doc && !isObj(auth)) add("auth.type", "fail", "`auth` must be an object.", "3.1");
  if (isObj(auth)) {
    if ("issuer" in auth && !isHttpsUrl(auth.issuer)) add("auth.issuer.https", "fail", "`auth.issuer` must be an HTTPS URL.", "3");
    if ("disabled" in auth && typeof auth.disabled !== "boolean") add("auth.disabled.type", "fail", "`auth.disabled` must be true or false.", "3.1");
    const scopes = auth.scopes;
    if ("scopes" in auth) {
      if (!isObj(scopes)) add("auth.scopes.type", "fail", "`auth.scopes` must map scope names to descriptions.", "3.1");
      else
        for (const [name, desc] of Object.entries(scopes))
          if (!isStr(desc)) add("auth.scopes.desc", "fail", `Scope \`${nameOf(name)}\` needs a string description.`, "4.7");
    }
    const hints = auth.scope_hints;
    if ("scope_hints" in auth) {
      if (!isObj(hints)) add("auth.hints.type", "fail", "`auth.scope_hints` must map scope names to hints.", "3.1");
      else
        for (const [name, hint] of Object.entries(hints)) {
          if (!isObj(hint)) {
            add("auth.hints.entry", "fail", `Hint for \`${nameOf(name)}\` must be an object.`, "4.7");
            continue;
          }
          if (!("changes" in hint) || !("personal_data" in hint))
            add("auth.hints.fields", "fail", `Hint for \`${nameOf(name)}\` must include both \`changes\` and \`personal_data\`.`, "4.7");
          if ("changes" in hint && !["none", "reversible", "irreversible"].includes(hint.changes as string))
            add("auth.hints.changes", "warn", `Hint for \`${nameOf(name)}\` has \`changes\` ${describeValue(hint.changes)}; a Personal Agent treats it as "irreversible".`, "4.7");
          if ("personal_data" in hint && typeof hint.personal_data !== "boolean")
            add("auth.hints.personal", "fail", `Hint for \`${nameOf(name)}\`: \`personal_data\` must be true or false.`, "4.7");
          if (hint.changes === "irreversible")
            add("auth.hints.irreversible", "info", `Scope \`${nameOf(name)}\` is marked irreversible${hint.personal_data === true ? " and touches personal data" : ""}. A Personal Agent should ask the User before requesting it.`, "4.7");
        }
    }
  }

  // agent.protocols (3.1, 8.1)
  const extensions = isObj(doc.extensions) ? doc.extensions : {};
  if ("agent" in doc) {
    const agent = doc.agent;
    if (!isObj(agent) || !Array.isArray(agent.protocols)) {
      add("agent.protocols", "fail", "`agent.protocols` must be a list of conversation protocols.", "3.1");
    } else {
      agent.protocols.forEach((p, i) => {
        const where = `agent.protocols[${i}]`;
        if (!isObj(p)) return add("agent.entry", "fail", `\`${where}\` must be an object.`, "8.1");
        const type = isStr(p.type) ? p.type : "";
        if (!type) add("agent.type", "fail", `\`${where}\` needs a \`type\`.`, "8.1");
        if (!isHttpsUrl(p.endpoint)) add("agent.endpoint", "fail", `\`${where}.endpoint\` must be an HTTPS URL.`, "3");
        if (!isStr(p.description) || !p.description.trim())
          add(
            "agent.description",
            "fail",
            `\`${where}\` has no \`description\`. 1.0 requires one in every entry so a Personal Agent can tell what the agent there helps with (breaking change from 0.4).`,
            "8.1",
          );
        if ("access" in p && !["session", "signed_in"].includes(p.access as string))
          add("agent.access", "warn", `\`${where}.access\` is ${describeValue(p.access)}; unknown values are ignored.`, "3.2");
        const known = KNOWN_CONVERSATION_TYPES.includes(type);
        if (type === "ucp" && !("ucp" in extensions))
          add("agent.ucp.ext", "fail", "A `ucp` conversation entry requires the `ucp` extension in `extensions`.", "UCP 5");
        if (type && !known) add("agent.type.unknown", "info", `Conversation type \`${nameOf(type)}\` isn't defined by 1.0 or its extensions; a Personal Agent skips it.`, "8.1");
        channels.push({
          kind: "conversation",
          type: type || "(none)",
          ...(isStr(p.endpoint) ? { url: p.endpoint } : {}),
          ...(isStr(p.description) ? { description: p.description } : {}),
          known,
          ...(p.access === "signed_in" ? { note: "Needs sign-in before useful work" } : {}),
        });
      });
    }
  }

  // apis (3.1, 7)
  if ("apis" in doc) {
    if (!Array.isArray(doc.apis)) add("apis.type", "fail", "`apis` must be a list.", "3.1");
    else
      doc.apis.forEach((a, i) => {
        const where = `apis[${i}]`;
        if (!isObj(a)) return add("apis.entry", "fail", `\`${where}\` must be an object.`, "7");
        const type = isStr(a.type) ? a.type : "";
        if (!type) add("apis.entry.type", "fail", `\`${where}\` needs a \`type\`.`, "3.1");
        if (!isHttpsUrl(a.url)) add("apis.url", "fail", `\`${where}.url\` must be an HTTPS URL.`, "3");
        if (!isStr(a.description)) add("apis.description", "warn", `\`${where}\` has no \`description\` to help a Personal Agent pick it.`, "3.1");
        const known = KNOWN_API_TYPES.includes(type);
        if (type && !known) add("apis.type.unknown", "info", `API type \`${nameOf(type)}\` isn't defined by 1.0; a Personal Agent skips it.`, "7");
        channels.push({
          kind: "api",
          type: type || "(none)",
          ...(isStr(a.url) ? { url: a.url } : {}),
          ...(isStr(a.description) ? { description: a.description } : {}),
          known,
        });
      });
  }

  // web (3.1, 6)
  if ("web" in doc) {
    const web = doc.web;
    if (!isObj(web)) add("web.type", "fail", "`web` must be an object.", "3.1");
    else {
      if ("browser_session_endpoint" in web && !isHttpsUrl(web.browser_session_endpoint))
        add("web.join", "fail", "`web.browser_session_endpoint` must be an HTTPS URL.", "3");
      for (const flag of ["disabled", "unscoped"] as const)
        if (flag in web && typeof web[flag] !== "boolean") add(`web.${flag}`, "fail", `\`web.${flag}\` must be true or false.`, "3.1");
      if (web.unscoped === true)
        add("web.unscoped.note", "info", "`web.unscoped` is true: `poppy:browser-sign-in` gives the website the account's full access.", "6");
      channels.push({
        kind: "web",
        type: "website",
        known: true,
        note:
          web.disabled === true
            ? "The Company asks Personal Agents not to browse"
            : isStr(web.browser_session_endpoint)
              ? "Browser can join the Session"
              : "Browse as an ordinary signed-out visitor",
        ...(isStr(web.browser_session_endpoint) ? { url: web.browser_session_endpoint } : {}),
      });
    }
  }

  // tasks (3.1, 9)
  if ("tasks" in doc) {
    const tasks = doc.tasks;
    if (!isObj(tasks) || !isHttpsUrl(tasks.endpoint)) add("tasks.endpoint", "fail", "`tasks.endpoint` must be an HTTPS URL.", "3.1");
    else
      channels.push({
        kind: "tasks",
        type: "tasks",
        url: tasks.endpoint,
        known: true,
        note: "Excluded tasks, skills, feedback. Needs a signed Session header, so Relay doesn't call it yet.",
      });
  }

  // extensions (3.3)
  if ("extensions" in doc) {
    if (!isObj(doc.extensions)) add("ext.type", "fail", "`extensions` must map extension names to version entries.", "3.3");
    else
      for (const [name, entries] of Object.entries(doc.extensions)) {
        const plain = !name.includes("/");
        // Own entries only: an upstream name such as `constructor` or `__proto__` is never a table lookup.
        const knownVersions = knownExtensionVersions(name);
        if (plain && !knownVersions)
          add("ext.reserved", "warn", `\`${nameOf(name)}\` is a plain name, which is reserved for extensions defined with the protocol, and 1.0 defines no such extension.`, "3.3");
        if (!plain && !/^[a-z0-9-]+(\.[a-z0-9-]+)+\//i.test(name))
          add("ext.name", "warn", `\`${nameOf(name)}\` should start with a domain its author controls.`, "3.3");
        if (!Array.isArray(entries) || entries.length === 0) {
          add("ext.entries", "fail", `\`extensions.${nameOf(name)}\` must be a list with an entry for each version.`, "3.3");
          continue;
        }
        const versions: string[] = [];
        entries.forEach((e) => {
          if (!isObj(e) || !isStr(e.version)) add("ext.version", "fail", `Each \`extensions.${nameOf(name)}\` entry needs a string \`version\`.`, "3.3");
          else versions.push(e.version);
        });
        const known = !!knownVersions && versions.some((v) => knownVersions.includes(v));
        channels.push({
          kind: "extension",
          type: name,
          known,
          note: `v${versions.slice(0, 10).map(nameOf).join(", v") || "?"}${knownVersions && !known ? ` (1.0 defines v${knownVersions.join(", v")})` : ""}`,
        });
      }
  }

  // supported_versions (3.4): URLs must be HTTPS on the serving host.
  if ("supported_versions" in doc) {
    const sv = doc.supported_versions;
    if (!isObj(sv)) add("sv.type", "fail", "`supported_versions` must map versions to document URLs.", "3.4");
    else
      for (const [v, url] of Object.entries(sv)) {
        if (!parseVersion(v)) add("sv.key", "fail", `\`supported_versions\` key ${describeValue(v)} isn't "major.minor".`, "3.4");
        if (!isHttpsUrl(url)) add("sv.https", "fail", `\`supported_versions["${nameOf(v)}"]\` must be an HTTPS URL.`, "3.4");
        else if (servedDomain(new URL(url)).toLowerCase() !== servedHost.toLowerCase())
          add("sv.host", "fail", `\`supported_versions["${nameOf(v)}"]\` is on another host; a Personal Agent must not use it.`, "3.4");
      }
  }

  // Every URL the protocol exchanges is HTTPS (3). Catch stray http:// anywhere in the document.
  for (const path of findHttpUrls(doc))
    if (!checks.some((c) => c.level === "fail" && c.message.includes(`\`${path}\``)))
      add("https.everywhere", "fail", `\`${path}\` uses http://. Every URL in poppy.json must be HTTPS.`, "3");

  return { checks, channels, organization };
}

function findHttpUrls(value: unknown, path = ""): string[] {
  if (isStr(value)) return /^http:\/\//i.test(value) ? [path || "(root)"] : [];
  if (Array.isArray(value)) return value.flatMap((v, i) => findHttpUrls(v, `${path}[${i}]`));
  // Keys name the path in a message, so unusual ones are shown as a placeholder.
  if (isObj(value)) return Object.entries(value).flatMap(([k, v]) => findHttpUrls(v, path ? `${path}.${nameOf(k)}` : nameOf(k)));
  return [];
}
