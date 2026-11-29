// Sprint 1's sample: independent record stores and labels whose shops run on Shopify, which
// publishes poppy.json for its merchants. Picked by hand on 2026-11-28 as stores a crate digger
// would actually use. The sample report is aggregate only: it describes what the spec meets in
// the wild, and never grades a store or a platform.

import { inspectWithRouting } from "./inspect";
import { type Coverage, Invocation, mapLimit, STORE_CONCURRENCY } from "./limits";
import type { Fetcher, Level, Report } from "./types";

export const SAMPLE_DOMAINS = [
  "www.newburycomics.com",
  "thesoundofvinyl.us",
  "www.turntablelab.com",
  "www.thirdmanstore.com",
  "lightintheattic.net",
  "sacredbonesrecords.com",
  "craftrecordings.com",
  "www.waterloorecords.com",
  "www.twistandshout.com",
];

export interface SampleSummary {
  inspectedAt: string;
  spec: Report["spec"];
  domains: number;
  verdicts: Record<string, number>;
  declaredVersions: Record<string, number>;
  /** How many documents raised each check, by level and id, with one example message. */
  findings: { level: Level; id: string; ref: string; count: number; example: string; advisory: boolean }[];
  channelTypes: Record<string, number>;
  signIn: { withIssuer: number; direct: number; device: number; dpop: number; parRequired: number };
  /** Whether every domain was inspected within the request's limits. */
  coverage: Coverage & { domainsIncomplete: number };
}

export async function runSample(fetcher: Fetcher = fetch, domains = SAMPLE_DOMAINS, now = new Date(), invocation = new Invocation()): Promise<SampleSummary> {
  // A few domains at a time, all against one shared budget and deadline.
  const results = await mapLimit(domains, STORE_CONCURRENCY, (d) => inspectWithRouting(d, fetcher, now, { invocation }));
  // A domain whose discovery hit the upstream's own timeout is tallied as an error, not by the
  // verdict the rest of its documents would give.
  const inspected = results.filter((r) => !r.cut).map((r) => (r.timedOut ? { ...r.report, verdict: "error" as const } : r.report));
  const incomplete = results.length - inspected.length;
  const coverage = invocation.coverage();
  // A domain left out of the tally always makes the sample incomplete, whatever else happened.
  return { ...summarize(inspected, now, results.length), coverage: { ...coverage, complete: coverage.complete && incomplete === 0, domainsIncomplete: incomplete } };
}

/** Tally reports. Reports cut short by a limit are left out of the tally and counted in `coverage`. */
export function summarize(reports: Report[], now = new Date(), domains = reports.length): Omit<SampleSummary, "coverage"> {
  const tally = <K extends string>(rec: Record<K, number>, key: K) => {
    rec[key] = (rec[key] ?? 0) + 1;
  };
  const verdicts: Record<string, number> = {};
  const declaredVersions: Record<string, number> = {};
  const channelTypes: Record<string, number> = {};
  const findings = new Map<string, SampleSummary["findings"][number]>();
  const signIn = { withIssuer: 0, direct: 0, device: 0, dpop: 0, parRequired: 0 };

  for (const r of reports) {
    tally(verdicts, r.verdict);
    if (r.verdict === "not-found" || r.verdict === "error") continue;
    tally(declaredVersions, r.declaredVersion ?? "(none)");
    for (const c of new Set(r.channels.map((c) => `${c.kind}:${c.type}`))) tally(channelTypes, c);
    if (r.signIn?.issuer) {
      signIn.withIssuer++;
      if (r.signIn.direct) signIn.direct++;
      if (r.signIn.device) signIn.device++;
      if (r.signIn.dpop) signIn.dpop++;
      if (r.signIn.par === "required") signIn.parRequired++;
    }
    const seen = new Set<string>();
    for (const step of r.steps)
      for (const c of step.checks) {
        if (c.level === "pass") continue;
        const key = `${c.level}:${c.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const f = findings.get(key);
        if (f) f.count++;
        // Keep the example generic: drop anything that names the store.
        else findings.set(key, { level: c.level, id: c.id, ref: c.ref, count: 1, example: genericize(c.message, r), advisory: !!step.advisory });
      }
  }
  const order: Record<Level, number> = { fail: 0, warn: 1, info: 2, pass: 3 };
  return {
    inspectedAt: now.toISOString(),
    spec: reports[0]?.spec ?? { version: "1.0", url: "" },
    domains,
    verdicts,
    declaredVersions,
    findings: [...findings.values()].sort((a, b) => order[a.level] - order[b.level] || b.count - a.count),
    channelTypes,
    signIn,
  };
}

function genericize(message: string, r: Report): string {
  let m = message;
  const names = [r.host, r.organization?.domain, r.organization?.name, r.signIn?.issuer].filter((x): x is string => !!x);
  for (const n of names) m = m.split(n).join("…");
  // Also the store's own name inside other hosts, such as a platform subdomain.
  const brand = r.host?.replace(/^www\./, "").split(".")[0];
  if (brand && brand.length > 3) m = m.replace(new RegExp(`[a-z0-9-]*${brand}(?:[a-z0-9.-]*[a-z0-9])?`, "gi"), "…");
  return m.replace(/https:\/\/[^\s,)"`]+/g, "https://…");
}
