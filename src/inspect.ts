// The probe: what a Poppy 1.0 Personal Agent sees at a Company's front door, signed out.
// Every request is a plain GET to a public discovery URL. Relay sends no Session header,
// no token, and no credentials, and it never calls an endpoint that acts on anything.

import { Invocation, isCut } from "./limits";
import { checkDestination, getOnce, normalizeHost, parseJsonObject } from "./net";
import { describeUrl, describeValue, displayUrl, nameOf, publicUrl, sanitizeText } from "./redact";
import { compatible, DEVICE_GRANT, IMPLEMENTED, LEGACY, parseVersion, SPEC_URL, SPEC_VERSION } from "./spec";
import type { Channel, Check, Fetcher, Level, Report, SignIn, Step, UcpInfo } from "./types";
import { isHttpsUrl, servedDomain, validateDocument } from "./validate";

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string";
const MAX_REDIRECTS = 5;
export const WELL_KNOWN = "/.well-known/poppy.json";

class StepBuilder {
  step: Step;
  constructor(title: string) {
    this.step = { title, exchanges: [], checks: [] };
  }
  add(id: string, level: Level, message: string, ref: string) {
    this.step.checks.push({ id, level, message, ref });
  }
}

export interface InspectOptions {
  /** Also implement 0.4, so a 0.4-only document is usable (3.4 lets an agent implement several versions). */
  fallback04?: boolean;
  /** Skip issuer discovery (steps 4 and 5). Signed-out search doesn't need it, and it saves two requests per Company. */
  signedOutOnly?: boolean;
  /** The invocation's limits. Callers that share a budget pass theirs; otherwise inspect makes its own. */
  invocation?: Invocation;
}

/** Validated data for making further requests, kept apart from the public report. */
export interface Routing {
  mcpEndpoint: string | null;
  /** From the profile's full capability list, before the public report caps it for display. */
  catalogSearch: boolean;
}

export const CATALOG_SEARCH = "dev.ucp.shopping.catalog.search";

/** 1.0 rules that 0.4 didn't have. Under the 0.4 fallback they're reported, not failed. */
const NEW_IN_1_0 = new Set(["agent.description"]);
/** Failures that only block signing in through Poppy, not signed-out use. */
const SIGN_IN_ONLY = new Set(["ucp.pkjwt", "ucp.direct"]);

export async function inspect(input: string, fetcher: Fetcher = fetch, now: Date = new Date(), opts: InspectOptions = {}): Promise<Report> {
  return (await inspectWithRouting(input, fetcher, now, opts)).report;
}

/**
 * Inspect a domain. `base` is the raw fetcher: every request goes through the invocation's
 * destination policy, budget, and deadline. The report is sanitized before it is returned;
 * `routing` holds the validated endpoint a caller may use next.
 */
export async function inspectWithRouting(
  input: string,
  base: Fetcher = fetch,
  now: Date = new Date(),
  opts: InspectOptions = {},
): Promise<{ report: Report; routing: Routing; cut: boolean; timedOut: boolean }> {
  const inv = opts.invocation ?? new Invocation();
  const fetcher = inv.fetcher(base);
  const routing: Routing = { mcpEndpoint: null, catalogSearch: false };
  const report: Report = {
    input: "",
    host: null,
    inspectedAt: now.toISOString(),
    spec: { version: SPEC_VERSION, url: SPEC_URL },
    verdict: "error",
    headline: "",
    declaredVersion: null,
    chosenVersion: null,
    organization: null,
    signIn: null,
    channels: [],
    signedOut: [],
    steps: [],
    counts: { pass: 0, fail: 0, warn: 0, info: 0 },
    fallback: false,
    signedOutOnly: false,
    ucp: null,
  };
  const finish = () => {
    for (const s of report.steps) for (const c of s.checks) report.counts[c.level]++;
    // Cut short means one of this invocation's own limits stopped a request: typed, not read from messages.
    const cut = report.steps.some((s) => s.exchanges.some((e) => isCut(e.outcome)));
    // A request that hit the upstream's own timeout (the first document, an alternate version, or
    // the UCP profile): the report stands as a trace, but callers don't treat its verdict as a
    // finding about the domain or keep it.
    const timedOut = report.steps.some((s) => s.exchanges.some((e) => e.outcome === "timeout"));
    return { report: sanitizeReport(report), routing, cut, timedOut };
  };

  const norm = normalizeHost(input);
  if ("error" in norm) {
    // Rejected input is never echoed back.
    report.headline = norm.error;
    return finish();
  }
  report.host = norm.host;
  report.input = norm.host;

  // Step 1: fetch the document, following redirects by hand (spec 3).
  const fetchStep = new StepBuilder("Fetch /.well-known/poppy.json");
  report.steps.push(fetchStep.step);
  let url = new URL(`https://${norm.host}${WELL_KNOWN}`);
  let fetched = await getOnce(fetcher, url.href, inv);
  fetchStep.step.exchanges.push(fetched.exchange);
  for (let hops = 0; fetched.response && fetched.response.status >= 300 && fetched.response.status < 400; hops++) {
    const location = fetched.response.headers.get("location");
    if (!location) {
      fetchStep.add("fetch.redirect.nolocation", "fail", `HTTP ${fetched.response.status} without a Location header.`, "3");
      break;
    }
    let next: URL;
    try {
      next = new URL(location, url);
    } catch {
      fetchStep.add("fetch.redirect.invalid", "fail", "The redirect's Location isn't a valid URL.", "3");
      report.verdict = "not-usable";
      report.headline = "poppy.json redirects to an invalid URL, so a Personal Agent must stop there.";
      return finish();
    }
    if (next.protocol !== "https:") {
      fetchStep.add("fetch.redirect.https", "fail", `Redirect to ${displayUrl(next.href)} isn't HTTPS. Every redirect must be to an HTTPS URL.`, "3");
      report.verdict = "not-usable";
      report.headline = "poppy.json redirects to a non-HTTPS URL, so a Personal Agent must stop there.";
      return finish();
    }
    // The same destination policy as every other request: userinfo, ports, IP literals, local names.
    const dest = checkDestination(next.href);
    if (!dest.ok) {
      fetchStep.add("fetch.redirect.address", "fail", `Redirect to ${next.hostname}: ${dest.reason}`, "3");
      report.verdict = "not-usable";
      report.headline = "poppy.json redirects somewhere a Personal Agent must not connect to.";
      return finish();
    }
    if (hops + 1 > MAX_REDIRECTS) {
      fetchStep.add("fetch.redirect.loop", "fail", `More than ${MAX_REDIRECTS} redirects.`, "3");
      report.headline = "Too many redirects.";
      return finish();
    }
    fetchStep.add("fetch.redirect", "info", `Redirected to ${displayUrl(next.href)}.`, "3");
    url = next;
    fetched = await getOnce(fetcher, url.href, inv);
    fetchStep.step.exchanges.push(fetched.exchange);
  }

  if (!fetched.response) {
    fetchStep.add("fetch.network", "fail", `Couldn't fetch ${displayUrl(url.href)}: ${fetched.exchange.error ?? "network error"}.`, "3");
    report.headline = `Couldn't reach ${norm.host}.`;
    return finish();
  }
  const status = fetched.response.status;
  if (status === 404 || status === 410) {
    fetchStep.add("fetch.notfound", "info", `No document at ${displayUrl(url.href)} (HTTP ${status}).`, "3");
    report.verdict = "not-found";
    report.headline = `${norm.host} doesn't publish poppy.json (HTTP ${status}).`;
    return finish();
  }
  if (status !== 200) {
    fetchStep.add("fetch.status", "fail", `HTTP ${status} from ${displayUrl(url.href)}.`, "3");
    report.verdict = "not-found";
    report.headline = `${norm.host} answered HTTP ${status} for poppy.json.`;
    return finish();
  }
  if (url.pathname !== WELL_KNOWN || url.search) {
    fetchStep.add(
      "fetch.finalpath",
      "fail",
      `The last URL is ${displayUrl(url.href)}. A Personal Agent uses the document only when the final path is exactly ${WELL_KNOWN} with no query.`,
      "3",
    );
    report.verdict = "not-usable";
    report.headline = "poppy.json redirects off the well-known path, so it can't speak for the domain.";
    return finish();
  }
  fetchStep.add("fetch.ok", "pass", `Served over HTTPS at ${displayUrl(url.href)}.`, "3");
  const contentType = fetched.response.headers.get("content-type") ?? "";
  if (!/json/i.test(contentType))
    fetchStep.add("fetch.contenttype", "warn", `Content-Type is ${contentType ? describeValue(contentType.split(";")[0]!.trim()) : "missing"}, not JSON.`, "3");

  const parsed = parseJsonObject(fetched.text);
  if (!parsed) {
    fetchStep.add("fetch.json", "fail", "The body isn't a JSON object.", "3.1");
    report.verdict = "not-usable";
    report.headline = "poppy.json isn't valid JSON.";
    return finish();
  }
  const servedHost = servedDomain(url);

  // Step 2: choose a version (3.4).
  const versionStep = new StepBuilder("Choose a protocol version");
  report.steps.push(versionStep.step);
  report.declaredVersion = isStr(parsed.protocol_version) ? parsed.protocol_version : null;
  let doc: Json = parsed;
  let advisory = false;
  const implemented = opts.fallback04 ? [IMPLEMENTED, LEGACY] : [IMPLEMENTED];
  const candidates: { version: string; url: string | null }[] = [];
  if (parseVersion(parsed.protocol_version)) candidates.push({ version: parsed.protocol_version as string, url: null });
  if (isObj(parsed.supported_versions))
    for (const [v, u] of Object.entries(parsed.supported_versions))
      if (parseVersion(v) && isHttpsUrl(u) && checkDestination(u).ok && servedDomain(new URL(u)).toLowerCase() === servedHost.toLowerCase())
        candidates.push({ version: v, url: u });
  const usable = candidates
    .filter((c) => implemented.some((i) => compatible(parseVersion(c.version)!, i)))
    .sort((a, b) => cmp(parseVersion(b.version)!, parseVersion(a.version)!));
  const chosen = usable[0];
  const others = isObj(parsed.supported_versions) ? Object.keys(parsed.supported_versions) : [];
  const shownOthers = others.filter((v) => parseVersion(v)).slice(0, 20);
  const hiddenOthers = others.length - shownOthers.length;
  versionStep.add(
    "version.declared",
    "info",
    `Declares protocol_version ${describeValue(parsed.protocol_version ?? null)}${others.length ? `, and also serves ${[...shownOthers, ...(hiddenOthers ? [`${hiddenOthers} other entr${hiddenOthers === 1 ? "y" : "ies"}`] : [])].join(", ")}` : ""}. Relay implements ${SPEC_VERSION}${opts.fallback04 ? ", and 0.4 as a fallback" : ""}.`,
    "3.4",
  );
  if (!chosen) {
    advisory = true;
    versionStep.add(
      "version.incompatible",
      "fail",
      `No version here is compatible with ${SPEC_VERSION}. Versions are compatible when they share a major version, and before 1.0 a minor version too, so a ${SPEC_VERSION} Personal Agent must not use this document. The checks below are advisory: what this document would need under ${SPEC_VERSION}.`,
      "3.4",
    );
  } else if (!chosen.url) {
    report.chosenVersion = chosen.version;
    if (parseVersion(chosen.version)!.major === 0) {
      report.fallback = true;
      versionStep.add(
        "version.fallback",
        "warn",
        `Using the 0.4 fallback. An agent that implements only ${SPEC_VERSION} must not use this document, but versions are chosen from the ones an agent implements, and Relay implements 0.4 too. Checks below follow ${SPEC_VERSION}; rules that are new in ${SPEC_VERSION} are reported as gaps, not failures.`,
        "3.4",
      );
    } else versionStep.add("version.ok", "pass", `${chosen.version} is compatible with ${SPEC_VERSION}.`, "3.4");
  } else {
    const alt = await getOnce(fetcher, chosen.url, inv);
    versionStep.step.exchanges.push(alt.exchange);
    const altDoc = alt.response?.status === 200 ? parseJsonObject(alt.text) : null;
    if (alt.response && alt.response.status >= 300 && alt.response.status < 400) {
      versionStep.add("version.alt.redirect", "fail", `The ${chosen.version} document redirects; a Personal Agent must not follow it.`, "3.4");
    } else if (!altDoc) {
      versionStep.add("version.alt.fetch", "fail", `Couldn't load the ${chosen.version} document at ${displayUrl(chosen.url)}.`, "3.4");
    } else if (altDoc.protocol_version !== chosen.version) {
      versionStep.add("version.alt.mismatch", "fail", `The document listed as ${chosen.version} declares ${describeValue(altDoc.protocol_version)}.`, "3.4");
    } else {
      if ("supported_versions" in altDoc)
        versionStep.add("version.alt.nested", "warn", `The ${chosen.version} document shouldn't have its own supported_versions.`, "3.4");
      doc = altDoc;
      report.chosenVersion = chosen.version;
      versionStep.add("version.alt.ok", "pass", `Using the ${chosen.version} document from supported_versions.`, "3.4");
    }
    if (!report.chosenVersion) advisory = true;
  }

  // Step 3: fields.
  const fieldStep = new StepBuilder("Check the document's fields");
  report.steps.push(fieldStep.step);
  const findings = validateDocument(doc, servedHost);
  fieldStep.step.checks.push(
    ...findings.checks.map((c): Check =>
      report.fallback && NEW_IN_1_0.has(c.id) && c.level === "fail" ? { ...c, level: "info", message: `${SPEC_VERSION} gap (0.4 didn't require it): ${c.message}` } : c,
    ),
  );
  report.organization = findings.organization;
  report.channels = findings.channels;
  const orgDomain =
    isStr(findings.organization?.domain) && findings.organization.domain.toLowerCase() === servedHost.toLowerCase()
      ? findings.organization.domain.toLowerCase()
      : servedHost.toLowerCase();

  // Step 4 and 5: issuer (3.2).
  const auth = isObj(doc.auth) ? doc.auth : {};
  const extensions = isObj(doc.extensions) ? doc.extensions : {};
  const agentEntries = isObj(doc.agent) && Array.isArray(doc.agent.protocols) ? doc.agent.protocols.filter(isObj) : [];
  const { signIn, authMethods } = opts.signedOutOnly
    ? skipIssuer(report, auth)
    : await findIssuer(fetcher, inv, report, orgDomain, auth, extensions, agentEntries);

  // Step 6: UCP profile, when the Company says it speaks UCP.
  let ucpCapabilities: string[] = [];
  if ("ucp" in extensions || agentEntries.some((p) => p.type === "ucp")) {
    report.ucp = await checkUcp(fetcher, inv, report, orgDomain, extensions, agentEntries, signIn, authMethods);
    routing.mcpEndpoint = report.ucp?.mcpEndpoint ?? null;
    ucpCapabilities = report.ucp?.capabilities ?? [];
    // The full list, not the display projection (which keeps the first 100).
    routing.catalogSearch = ucpCapabilities.includes(CATALOG_SEARCH);
  }

  if (advisory) for (const s of report.steps.slice(2)) markAdvisory(s);
  report.signIn = signIn;
  report.signedOut = signedOutSummary(report.channels, ucpCapabilities);

  const allFails = report.steps.filter((s) => !s.advisory).flatMap((s) => s.checks.filter((c) => c.level === "fail"));
  const realFails = allFails.filter((c) => !SIGN_IN_ONLY.has(c.id));
  report.signedOutOnly = !advisory && realFails.length === 0 && allFails.length > 0;
  const via = report.fallback ? " through the 0.4 fallback" : "";
  if (advisory) {
    report.verdict = "not-usable";
    report.headline = `poppy.json declares ${report.declaredVersion ?? "no valid version"}, which a ${SPEC_VERSION} Personal Agent must not use (3.4). The rest of the trace shows what ${SPEC_VERSION} would need.`;
  } else if (realFails.length) {
    report.verdict = "not-usable";
    report.headline = `poppy.json ${report.chosenVersion} found, but ${realFails.length} check${realFails.length === 1 ? "" : "s"} fail, so a ${SPEC_VERSION} Personal Agent shouldn't rely on it yet.`;
  } else if (report.signedOutOnly) {
    report.verdict = "usable";
    report.headline = `Usable signed out${via} (${report.chosenVersion}). Signing in through Poppy isn't possible yet: ${allFails.length} sign-in check${allFails.length === 1 ? "" : "s"} fail.`;
  } else {
    report.verdict = "usable";
    report.headline = report.fallback
      ? `Usable through the 0.4 fallback. An agent that implements only ${SPEC_VERSION} must not use it.`
      : `A ${SPEC_VERSION} Personal Agent can use this document (${report.chosenVersion}).`;
  }
  return finish();
}

function cmp(a: { major: number; minor: number }, b: { major: number; minor: number }) {
  return a.major - b.major || a.minor - b.minor;
}

function markAdvisory(step: Step) {
  step.advisory = true;
  step.checks = step.checks.map((c): Check => (c.level === "fail" ? { ...c, level: "warn", message: `Under ${SPEC_VERSION}: ${c.message}` } : c));
}

/** "https://Shop.Example/" -> "https://shop.example/" (host lowercased only, as 3.2 allows). */
function lowerHost(u: string): string {
  return u.replace(/^(https:\/\/)([^/?#]+)/i, (_, scheme: string, host: string) => `${scheme.toLowerCase()}${host.toLowerCase()}`);
}

export function authServerMetadataUrl(issuer: string): string {
  const u = new URL(issuer);
  const path = u.pathname === "/" ? "" : u.pathname.replace(/\/$/, "");
  return `${u.origin}/.well-known/oauth-authorization-server${path}`;
}

function skipIssuer(report: Report, auth: Json): { signIn: SignIn; authMethods: string[] | null } {
  const step = new StepBuilder("Find the OAuth issuer");
  step.add("issuer.skipped", "info", "Skipped: this is a signed-out search, so Relay doesn't look up the sign-in issuer.", "3.2");
  report.steps.push(step.step);
  return { signIn: { issuer: null, disabled: auth.disabled === true, direct: false, device: false, par: "no", dpop: false, scopes: [] }, authMethods: null };
}

async function findIssuer(
  fetcher: Fetcher,
  inv: Invocation,
  report: Report,
  domain: string,
  auth: Json,
  extensions: Json,
  agentEntries: Json[],
): Promise<{ signIn: SignIn; authMethods: string[] | null }> {
  let authMethods: string[] | null = null;
  const signIn: SignIn = { issuer: null, disabled: auth.disabled === true, direct: false, device: false, par: "no", dpop: false, scopes: [] };
  const step = new StepBuilder("Find the OAuth issuer");
  report.steps.push(step.step);
  const resource = `https://${domain}`;
  const prmUrl = `${resource}/.well-known/oauth-protected-resource`;
  const prm = await getOnce(fetcher, prmUrl, inv);
  step.step.exchanges.push(prm.exchange);
  const wantsSignedIn = agentEntries.some((p) => p.access === "signed_in");
  const scopeCount = isObj(auth.scopes) ? Object.keys(auth.scopes).length : 0;

  if (!prm.response) {
    step.add("issuer.network", "fail", `Couldn't fetch protected resource metadata (${prm.exchange.error ?? "network error"}). A Personal Agent must not assume there's no issuer after an error.`, "3.2");
    return { signIn, authMethods };
  }
  const status = prm.response.status;
  if (status === 404) {
    step.add("issuer.none", "info", `No protected resource metadata (HTTP 404): the Company has no issuer, offers no sign-in, and its identifier is ${resource}.`, "3.2");
    if ("issuer" in auth) step.add("issuer.none.conflict", "fail", "`auth.issuer` is set, but there's no protected resource metadata naming it.", "3.2");
    if (wantsSignedIn) step.add("issuer.none.signedin", "fail", "An `agent.protocols` entry says `access: signed_in`, which requires an issuer.", "3.2");
    if (scopeCount) step.add("issuer.none.scopes", "warn", `\`auth.scopes\` describes ${scopeCount} scope${scopeCount === 1 ? "" : "s"}, but without an issuer no one can sign in to use them.`, "3.2");
    return { signIn, authMethods };
  }
  if (status >= 300 && status < 400) {
    step.add("issuer.redirect", "warn", `Protected resource metadata redirects (HTTP ${status}); Relay doesn't follow it, so the issuer is unknown.`, "3.2");
    return { signIn, authMethods };
  }
  const meta = status === 200 ? parseJsonObject(prm.text) : null;
  if (!meta) {
    step.add("issuer.invalid", "fail", `Protected resource metadata is unusable (HTTP ${status}${status === 200 ? ", not a JSON object" : ""}). A Personal Agent must not fall back to treating the domain as the identifier.`, "3.2");
    return { signIn, authMethods };
  }
  if (meta.resource !== resource)
    step.add("issuer.resource", "fail", `\`resource\` is ${describeUrl(meta.resource)}; it must be exactly "${resource}".`, "3.2");
  else step.add("issuer.resource.ok", "pass", `\`resource\` is exactly ${resource}.`, "3.2");
  if (Array.isArray(meta.scopes_supported)) signIn.scopes.push(...meta.scopes_supported.filter(isStr));

  const servers = Array.isArray(meta.authorization_servers) ? meta.authorization_servers.filter(isStr) : [];
  if (servers.length === 0) {
    step.add("issuer.empty", "info", `No authorization servers listed: no issuer, so no sign-in. The identifier is ${resource}.`, "3.2");
    if ("issuer" in auth) step.add("issuer.empty.conflict", "fail", "`auth.issuer` is set, but the metadata lists no authorization servers.", "3.2");
    return { signIn, authMethods };
  }
  let issuer: string | null = null;
  if (servers.length === 1) {
    issuer = servers[0]!;
    if ("issuer" in auth && auth.issuer !== issuer) {
      step.add("issuer.mismatch", "fail", `\`auth.issuer\` is ${describeUrl(auth.issuer)}, but the only authorization server listed is ${describeUrl(issuer)}.`, "3.1");
      return { signIn, authMethods };
    }
  } else {
    if (!isStr(auth.issuer)) {
      step.add("issuer.ambiguous", "fail", `${servers.length} authorization servers are listed, so \`auth.issuer\` must name the one Personal Agents use.`, "3.1");
      return { signIn, authMethods };
    }
    if (!servers.includes(auth.issuer)) {
      step.add("issuer.notlisted", "fail", `\`auth.issuer\` (${describeUrl(auth.issuer)}) isn't among the listed authorization servers.`, "3.1");
      return { signIn, authMethods };
    }
    issuer = auth.issuer;
  }
  if (!isHttpsUrl(issuer)) {
    step.add("issuer.https", "fail", `Issuer ${describeValue(issuer)} isn't an HTTPS URL.`, "3");
    return { signIn, authMethods };
  }
  step.add("issuer.found", "pass", `Issuer: ${displayUrl(issuer)}. It is the Company's identifier, so Session audiences and User IDs are scoped to it.`, "3.2");
  if (signIn.disabled) {
    step.add("issuer.disabled", "info", "`auth.disabled` is true: the Company has an issuer but offers Personal Agents no sign-in.", "3.2");
    if (wantsSignedIn) step.add("issuer.disabled.signedin", "fail", "`access: signed_in` can't be combined with `auth.disabled`.", "3.2");
    if ("mediated-sign-in" in extensions) step.add("issuer.disabled.mediated", "fail", "The Mediated Sign-In extension can't be listed with `auth.disabled`.", "3.2");
  }

  // The issuer's own metadata must confirm the link (3.2).
  const asStep = new StepBuilder("Check the issuer's metadata");
  report.steps.push(asStep.step);
  const asUrl = authServerMetadataUrl(issuer);
  const as = await getOnce(fetcher, asUrl, inv);
  asStep.step.exchanges.push(as.exchange);
  const asMeta = as.response?.status === 200 ? parseJsonObject(as.text) : null;
  if (!asMeta) {
    asStep.add("as.fetch", "fail", `Couldn't load authorization server metadata at ${displayUrl(asUrl)} (${as.exchange.error ?? `HTTP ${as.exchange.status}`}). A Personal Agent must not use the document without it.`, "3.2");
    return { signIn, authMethods };
  }
  if (asMeta.issuer !== issuer) {
    asStep.add("as.issuer", "fail", `Metadata \`issuer\` is ${describeUrl(asMeta.issuer)}; it must match ${displayUrl(issuer)} character for character.`, "3.2");
    return { signIn, authMethods };
  }
  asStep.add("as.issuer.ok", "pass", "Metadata `issuer` matches exactly.", "3.2");
  const prs = Array.isArray(asMeta.protected_resources) ? asMeta.protected_resources.filter(isStr) : [];
  if (prs.map(lowerHost).includes(resource)) asStep.add("as.pr.ok", "pass", `\`protected_resources\` lists ${resource}, so the issuer vouches for this domain.`, "3.2");
  else {
    asStep.add("as.pr", "fail", `\`protected_resources\` doesn't list ${resource}. Without it any domain could claim this issuer.`, "3.2");
    return { signIn, authMethods };
  }
  signIn.issuer = issuer;

  for (const f of ["token_endpoint", "revocation_endpoint"] as const)
    if (!isHttpsUrl(asMeta[f])) asStep.add(`as.${f}`, "fail", `\`${f}\` is required and must be an HTTPS URL.`, "3.2");
  const grants = Array.isArray(asMeta.grant_types_supported) ? asMeta.grant_types_supported.filter(isStr) : null;
  if (!grants) asStep.add("as.grants", "fail", "`grant_types_supported` is required.", "3.2");
  else if (!grants.includes("refresh_token")) asStep.add("as.grants.refresh", "fail", "`grant_types_supported` must include `refresh_token`.", "3.2");
  if (grants?.includes("authorization_code")) {
    if (isHttpsUrl(asMeta.authorization_endpoint)) signIn.direct = true;
    else asStep.add("as.authz", "fail", "`authorization_endpoint` is required when `authorization_code` is listed.", "3.2");
  }
  if (grants?.includes(DEVICE_GRANT)) {
    if (isHttpsUrl(asMeta.device_authorization_endpoint)) signIn.device = true;
    else asStep.add("as.device", "fail", "`device_authorization_endpoint` is required when the device grant is listed.", "3.2");
  }
  signIn.par = asMeta.require_pushed_authorization_requests === true ? "required" : isHttpsUrl(asMeta.pushed_authorization_request_endpoint) ? "offered" : "no";
  if (signIn.par === "required" && !isHttpsUrl(asMeta.pushed_authorization_request_endpoint))
    asStep.add("as.par", "fail", "PAR is required, but `pushed_authorization_request_endpoint` is missing.", "4.2");
  signIn.dpop = Array.isArray(asMeta.dpop_signing_alg_values_supported) && asMeta.dpop_signing_alg_values_supported.length > 0;
  if (Array.isArray(asMeta.scopes_supported)) for (const s of asMeta.scopes_supported.filter(isStr)) if (!signIn.scopes.includes(s)) signIn.scopes.push(s);

  const types = [signIn.direct && "Direct Sign-In", signIn.device && "Device Sign-In"].filter(Boolean).join(" and ");
  if (signIn.disabled) asStep.add("as.signin.off", "info", "Sign-in is turned off for Personal Agents (`auth.disabled`).", "3.2");
  else if (types) asStep.add("as.signin", "pass", `Offers ${types}${signIn.par !== "no" ? `, PAR ${signIn.par}` : ""}${signIn.dpop ? ", DPoP" : ""}.`, "4");
  else asStep.add("as.signin.none", "warn", "Neither Direct nor Device Sign-In is advertised.", "4");
  if (!signIn.disabled && !signIn.direct && signIn.device) asStep.add("as.direct.should", "warn", "A Company that offers sign-in should offer Direct Sign-In.", "4");

  const methods = Array.isArray(asMeta.token_endpoint_auth_methods_supported) ? asMeta.token_endpoint_auth_methods_supported.filter(isStr) : null;
  authMethods = methods;
  if (methods && !methods.includes("private_key_jwt") && !("ucp" in extensions))
    asStep.add("as.pkjwt", "warn", "`token_endpoint_auth_methods_supported` doesn't list `private_key_jwt`, which is how Personal Agents authenticate.", "4.1");
  if (asMeta.client_id_metadata_document_supported === true)
    asStep.add("as.cimd", "info", "Advertises Client ID Metadata Document support, which Poppy's `client_id` relies on.", "4.1");

  const described = isObj(auth.scopes) ? Object.keys(auth.scopes) : [];
  const undeclared = described.filter((s) => !signIn.scopes.includes(s));
  if (undeclared.length && signIn.scopes.length)
    asStep.add("as.scopes.unlisted", "warn", `Described in auth.scopes but not in any \`scopes_supported\`: ${undeclared.slice(0, 20).map(nameOf).join(", ")}${undeclared.length > 20 ? `, and ${undeclared.length - 20} more` : ""}.`, "4.7");
  return { signIn, authMethods };
}

async function checkUcp(
  fetcher: Fetcher,
  inv: Invocation,
  report: Report,
  domain: string,
  extensions: Json,
  agentEntries: Json[],
  signIn: SignIn,
  authMethods: string[] | null,
): Promise<UcpInfo | null> {
  const step = new StepBuilder("Read the UCP profile");
  report.steps.push(step.step);
  const profileUrl = `https://${domain}/.well-known/ucp`;
  for (const p of agentEntries)
    if (p.type === "ucp" && p.endpoint !== profileUrl)
      step.add("ucp.endpoint", "fail", `The \`ucp\` conversation entry's endpoint is ${describeUrl(p.endpoint)}; it must be the UCP profile URL, ${profileUrl}.`, "UCP 5");
  const res = await getOnce(fetcher, profileUrl, inv);
  step.step.exchanges.push(res.exchange);
  if (res.response && res.response.status >= 300 && res.response.status < 400) {
    step.add("ucp.redirect", "fail", "The UCP profile redirects. A Personal Agent must not follow it or use a profile from another host.", "UCP 3");
    return null;
  }
  const body = res.response?.status === 200 ? parseJsonObject(res.text) : null;
  const ucp = body && isObj(body.ucp) ? body.ucp : null;
  if (!ucp) {
    step.add("ucp.fetch", "fail", `No usable UCP profile at ${profileUrl} (${res.exchange.error ?? `HTTP ${res.exchange.status}`}).`, "UCP 2");
    return null;
  }
  step.add("ucp.ok", "pass", `UCP profile found on the same host, UCP version ${describeValue(ucp.version ?? null)}.`, "UCP 3");
  const capabilities = isObj(ucp.capabilities) ? Object.keys(ucp.capabilities) : [];
  const services = isObj(ucp.services) ? ucp.services : {};
  const serviceLines: string[] = [];
  const hosts = new Set<string>();
  for (const [name, bindings] of Object.entries(services)) {
    const transports = Array.isArray(bindings) ? bindings.filter(isObj).map((b) => (b.transport === undefined ? "?" : nameOf(b.transport))) : [];
    if (serviceLines.length < 20) serviceLines.push(`${nameOf(name)} (${[...new Set(transports)].slice(0, 10).join(", ")})`);
    if (Array.isArray(bindings))
      for (const b of bindings.filter(isObj))
        if (isStr(b.endpoint))
          try {
            hosts.add(new URL(b.endpoint).host);
          } catch {
            /* ignore */
          }
  }
  const shopping = Array.isArray(services["dev.ucp.shopping"]) ? services["dev.ucp.shopping"].filter(isObj) : [];
  // The MCP endpoint is chosen from the profile, so it must pass the destination policy before Relay uses it.
  const mcpBindings = shopping.filter((b) => b.transport === "mcp" && isHttpsUrl(b.endpoint));
  const mcpBinding = mcpBindings.find((b) => checkDestination(b.endpoint as string).ok);
  const shoppingMcp = mcpBinding ? (mcpBinding.endpoint as string) : null;
  if (mcpBindings.length && !mcpBinding)
    step.add("ucp.mcp.blocked", "warn", "The catalog's MCP endpoint points somewhere Relay doesn't connect to (an IP address, a port, credentials in the URL, or a local name).", "UCP 2");
  if (serviceLines.length) step.add("ucp.services", "info", `Services: ${serviceLines.join("; ")}.`, "UCP 3");
  const elsewhere = [...hosts].filter((h) => h.toLowerCase() !== domain);
  if (elsewhere.length)
    step.add("ucp.hosts", "info", `UCP service endpoints are on ${elsewhere.join(", ")}. They still get the Session header as endpoints of this extension.`, "UCP 2");
  if (capabilities.length)
    step.add("ucp.capabilities", "info", `Capabilities: ${capabilities.slice(0, 100).map(nameOf).join(", ")}${capabilities.length > 100 ? `, and ${capabilities.length - 100} more` : ""}.`, "UCP 3");
  if (agentEntries.some((p) => p.type === "ucp") && !capabilities.includes("dev.ucp.common.ask"))
    step.add("ucp.ask", "fail", "A `ucp` conversation entry requires the profile to offer `dev.ucp.common.ask`.", "UCP 5");
  else if (agentEntries.some((p) => p.type === "ucp")) step.add("ucp.ask.ok", "pass", "The profile offers UCP Ask, so the `ucp` conversation entry is reachable.", "UCP 5");
  if (!("ucp" in extensions)) step.add("ucp.ext", "fail", "The `ucp` extension isn't listed in `extensions`.", "UCP 2");

  // A Company offering both Poppy sign-in and UCP identity linking makes them one (UCP 4).
  if (signIn.issuer && !signIn.disabled && capabilities.includes("dev.ucp.common.identity_linking")) {
    if (!signIn.direct) step.add("ucp.direct", "fail", "With Poppy sign-in and UCP identity linking, Direct Sign-In is required.", "UCP 4");
    if (!(authMethods ?? []).includes("private_key_jwt"))
      step.add("ucp.pkjwt", "fail", "With Poppy sign-in and UCP identity linking, the issuer must list `private_key_jwt` in `token_endpoint_auth_methods_supported`.", "UCP 4");
  }
  return { profileUrl, version: isStr(ucp.version) ? ucp.version : null, capabilities, mcpEndpoint: shoppingMcp };
}

const UCP_SIGNED_OUT: Record<string, string> = {
  "dev.ucp.shopping.catalog.search": "Search the catalog (UCP)",
  "dev.ucp.shopping.catalog.lookup": "Look up products (UCP)",
  "dev.ucp.shopping.cart": "Build a cart (UCP)",
  "dev.ucp.shopping.checkout": "Prepare a guest checkout for the buyer to complete (UCP)",
  "dev.ucp.common.ask": "Ask the store questions (UCP Ask)",
};

function signedOutSummary(channels: Channel[], ucpCapabilities: string[]): string[] {
  const out: string[] = [];
  for (const c of channels) {
    if (c.kind === "web" && !/not to browse/.test(c.note ?? "")) out.push(c.url ? "Browse the website, and join the browser to the Session" : "Browse the website as a signed-out visitor");
    if (c.kind === "conversation" && c.known && c.type === "poppy" && !c.note) out.push(`Talk to the Company Agent${c.description ? `: ${c.description}` : ""}`);
    if (c.kind === "api" && c.known) out.push(`Call the ${c.type === "mcp" ? "MCP server" : "OpenAPI API"}${c.description ? `: ${c.description}` : ""}`);
  }
  for (const cap of ucpCapabilities) if (UCP_SIGNED_OUT[cap]) out.push(UCP_SIGNED_OUT[cap]);
  return out;
}

/**
 * The public projection of a report, applied before it leaves `inspect`: every string that can
 * carry an upstream value is redacted, URLs lose userinfo, fragments, and sensitive query values,
 * and free text is length-capped. Routing data is kept separately and is not affected.
 */
function sanitizeReport(r: Report): Report {
  const t = (s: string) => sanitizeText(s);
  const u = (s: string) => displayUrl(s);
  return {
    ...r,
    host: r.host,
    headline: t(r.headline),
    declaredVersion: r.declaredVersion == null ? null : sanitizeText(r.declaredVersion, 40),
    chosenVersion: r.chosenVersion,
    organization: r.organization
      ? {
          ...(isStr(r.organization.name) ? { name: sanitizeText(r.organization.name, 200) } : {}),
          ...(isStr(r.organization.domain) ? { domain: sanitizeText(r.organization.domain, 253) } : {}),
        }
      : null,
    signIn: r.signIn ? { ...r.signIn, issuer: r.signIn.issuer == null ? null : u(r.signIn.issuer), scopes: r.signIn.scopes.slice(0, 100).map(nameOf) } : null,
    channels: r.channels.slice(0, 100).map((c) => ({
      ...c,
      type: c.type === "(none)" ? c.type : nameOf(c.type),
      ...(c.url != null ? { url: u(c.url) } : {}),
      ...(c.description != null ? { description: t(c.description) } : {}),
      ...(c.note != null ? { note: t(c.note) } : {}),
    })),
    signedOut: r.signedOut.map(t),
    steps: r.steps.map((s) => ({
      ...s,
      checks: s.checks.map((c) => ({ ...c, message: t(c.message) })),
      exchanges: s.exchanges.map((e) => ({
        ...e,
        url: u(e.url),
        headers: Object.fromEntries(Object.entries(e.headers).map(([k, v]) => [k, k === "location" ? (v.startsWith("[") ? v : u(v)) : sanitizeText(v, 300)])),
        ...(e.error != null ? { error: t(e.error) } : {}),
      })),
    })),
    ucp: r.ucp
      ? {
          profileUrl: u(r.ucp.profileUrl),
          version: r.ucp.version == null ? null : sanitizeText(r.ucp.version, 40),
          capabilities: r.ucp.capabilities.slice(0, 100).map(nameOf),
          // A routing URL is shown in full only when it carries nothing Relay would hide.
          mcpEndpoint: r.ucp.mcpEndpoint == null ? null : publicUrl(r.ucp.mcpEndpoint),
        }
      : null,
  };
}
