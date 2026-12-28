// CSP violation reports inside the frame. Each `securitypolicyviolation`
// becomes a short summary (directive and blocked URL), deduplicated and
// capped per page load so a page that retries a blocked request cannot flood
// the host.

import { BRIDGE_LIMITS, type BridgeViolation } from "./protocol";

type ViolationLike = { effectiveDirective?: string; violatedDirective?: string; blockedURI?: string };

// The summary for one event. The directive is cut to its name; the URL to
// the protocol limit.
export function summarizeViolation(event: ViolationLike): BridgeViolation {
  const directive = (event.effectiveDirective || event.violatedDirective || "unknown").split(" ")[0]!;
  return {
    directive: directive.slice(0, BRIDGE_LIMITS.directive),
    blockedUrl: (event.blockedURI || "unknown").slice(0, BRIDGE_LIMITS.blockedUrl),
  };
}

// Returns a filter that passes each distinct summary once, up to the cap.
export function createViolationFilter(limit: number = BRIDGE_LIMITS.violationReports): (violation: BridgeViolation) => boolean {
  const seen = new Set<string>();
  return violation => {
    const key = `${violation.directive} ${violation.blockedUrl}`;
    if (seen.has(key) || seen.size >= limit) return false;
    seen.add(key);
    return true;
  };
}
