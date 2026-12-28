import { describe, expect, test } from "bun:test";

import { composerRoutineState, latestPlanUtilization, planMeter, usagePill, usagePillLabel, latestRateLimit, planChip, planHasRows, planName, planReadoutRows, planSummaryLabel, planUtilizationLabel, planUtilizationLevel, rateLimitBadgeLabel, sessionCostLabel, sessionTotalsTitle, standingClearedSentence, standingSentence } from "./composer-status";
import { relativeReset } from "./dates";
import { isRateLimitStanding, PLAN_WARNING_UTILIZATION, RATE_LIMIT_ITEM_ID, type ConversationItem, type ScheduledWakeupItem } from "./types";
import type { RateLimitStanding } from "./composer-status";

const base = { cancelling: false, submitting: false, backgroundDeclared: true, backgroundTasks: [] as [] };

describe("session totals title", () => {
  const user = (createdAt: number): ConversationItem => ({ id: `m${createdAt}`, type: "user_message", createdAt, text: "hi" });
  test("a tally that began at or before the first message is the whole conversation", () => {
    expect(sessionTotalsTitle({}, [user(10)])).toBe("This conversation");
    expect(sessionTotalsTitle({ since: 5 }, [user(10)])).toBe("This conversation");
    expect(sessionTotalsTitle({ since: 10 }, [user(10)])).toBe("This conversation");
    expect(sessionTotalsTitle({ since: 10 }, [])).toBe("This conversation");
    // The oldest message decides, wherever the items put it.
    expect(sessionTotalsTitle({ since: 10 }, [user(20), user(30)])).toBe("This conversation");
  });

  test("a tally that began after the first message is stated since when, with the weekday once the local day has changed", () => {
    const since = Date.parse("2026-09-02T21:33:00");
    const items = [user(since - 3_600_000), user(since + 60_000)];
    expect(sessionTotalsTitle({ since }, items, since + 5_000)).toBe("This conversation · since 21:33");
    const weekday = new Date(since).toLocaleDateString([], { weekday: "short" });
    expect(sessionTotalsTitle({ since }, items, since + 2 * 86_400_000)).toBe(`This conversation · since ${weekday} 21:33`);
  });

  test("the local calendar day, not 24 hours elapsed, decides whether the weekday is shown", () => {
    // Started 23:00, read 00:30 the next local day: 1.5 h later, but yesterday.
    const lateStart = Date.parse("2026-09-25T23:00:00");
    const lateWeekday = new Date(lateStart).toLocaleDateString([], { weekday: "short" });
    const lateItems = [user(lateStart - 3_600_000), user(lateStart + 60_000)];
    expect(sessionTotalsTitle({ since: lateStart }, lateItems, Date.parse("2026-09-26T00:30:00"))).toBe(`This conversation · since ${lateWeekday} 23:00`);
    // Started 01:00, read 23:00 the same local day: 22 h later, but still today.
    const earlyStart = Date.parse("2026-09-26T01:00:00");
    const earlyItems = [user(earlyStart - 3_600_000), user(earlyStart + 60_000)];
    expect(sessionTotalsTitle({ since: earlyStart }, earlyItems, Date.parse("2026-09-26T23:00:00"))).toBe("This conversation · since 01:00");
  });
});

describe("composer routine state", () => {
  test("each conversation status maps to a named state with an accessible label", () => {
    expect(composerRoutineState({ ...base, status: "running" })).toEqual({ stateName: "working", label: "Working" });
    expect(composerRoutineState({ ...base, status: "sending" })).toEqual({ stateName: "sending", label: "Sending" });
    expect(composerRoutineState({ ...base, status: "retrying", statusMessage: "attempt 2 of 10, HTTP 529" })).toEqual({ stateName: "retrying", label: "Retrying (attempt 2 of 10, HTTP 529)" });
    expect(composerRoutineState({ ...base, status: "retrying" })).toEqual({ stateName: "retrying", label: "Retrying" });
    expect(composerRoutineState({ ...base, status: "compacting" })).toEqual({ stateName: "compacting", label: "Compacting context" });
    expect(composerRoutineState({ ...base, status: "failed" })).toEqual({ stateName: "failed", label: "Failed" });
    expect(composerRoutineState({ ...base, status: "completed" })).toEqual({ stateName: "ready", label: "Completed" });
    expect(composerRoutineState({ ...base, status: undefined })).toEqual({ stateName: "ready", label: "Select a conversation" });
  });

  test("cancelling and sending outrank the conversation's own state; a retry is still a live turn", () => {
    expect(composerRoutineState({ ...base, status: "retrying", cancelling: true })).toEqual({ stateName: "cancelling", label: "Cancelling" });
    expect(composerRoutineState({ ...base, status: "completed", submitting: true })).toEqual({ stateName: "sending", label: "Sending" });
    // A submission during a live turn is held, so the turn's state stays.
    expect(composerRoutineState({ ...base, status: "compacting", submitting: true }).stateName).toBe("compacting");
  });

  test("background work names its count only where the agent declares it", () => {
    const task: ConversationItem = { id: "task:1", type: "background_task", createdAt: 1, taskId: "1", description: "Sleep then report", status: "running" };
    expect(composerRoutineState({ ...base, status: "background", backgroundTasks: [task] as never })).toEqual({ stateName: "background", label: "1 background task running · Sleep then report" });
    expect(composerRoutineState({ ...base, status: "background", backgroundDeclared: false })).toEqual({ stateName: "ready", label: "Ready" });
    // The status outlives the last task by the moment it takes the agent to
    // say the turn moved on; with nothing left to name, the composer reads
    // ready rather than announcing background work that has none.
    expect(composerRoutineState({ ...base, status: "background" })).toEqual({ stateName: "ready", label: "Ready" });
  });

  test("the scheduled state names the pending count and the next fire time, only where the agent declares it", () => {
    const now = new Date(2026, 8, 24, 20, 1).getTime();
    const wakeup = (id: string, nextFireAt?: number): ScheduledWakeupItem => ({ id: `wakeup:${id}`, type: "scheduled_wakeup", createdAt: 1, wakeupId: id, prompt: "check", recurring: false, schedule: "3 20 * * *", ...(nextFireAt === undefined ? {} : { nextFireAt }), status: "pending" });
    const soon = new Date(2026, 8, 24, 20, 3).getTime();
    const time = "20:03";
    expect(composerRoutineState({ ...base, status: "scheduled", scheduledDeclared: true, scheduledWakeups: [wakeup("a", soon)], now })).toEqual({ stateName: "scheduled", label: `1 wakeup scheduled · next about ${time}` });
    expect(composerRoutineState({ ...base, status: "scheduled", scheduledDeclared: true, scheduledWakeups: [wakeup("a", soon), wakeup("b")], now }).label).toBe(`2 wakeups scheduled · next about ${time}`);
    // A schedule the workspace could not read still names the state.
    expect(composerRoutineState({ ...base, status: "scheduled", scheduledDeclared: true, scheduledWakeups: [wakeup("a")], now }).label).toBe("1 wakeup scheduled");
    expect(composerRoutineState({ ...base, status: "scheduled", scheduledDeclared: false })).toEqual({ stateName: "ready", label: "Ready" });
    // Sending outranks it: a prompt typed in the scheduled state is on its way.
    expect(composerRoutineState({ ...base, status: "scheduled", scheduledDeclared: true, submitting: true }).stateName).toBe("sending");
  });
});

describe("rate-limit badge and plan utilization", () => {
  const notice = (id: string, code: string, level: "warning" | "error" | "info", resetsAt?: number): ConversationItem => ({ id, type: "notice", createdAt: 1, level, message: `${code} message`, code, ...(resetsAt === undefined ? {} : { resetsAt }) });

  test("the standing is the one item the agent keeps, and its absence means not limited", () => {
    const warning = notice(RATE_LIMIT_ITEM_ID, "rate-limit-warning", "warning", 1_788_400_000_000);
    const rejected = notice(RATE_LIMIT_ITEM_ID, "rate-limit-rejected", "error", 1_788_400_000_000);
    expect(latestRateLimit([warning])).toEqual({ level: "warning", message: "rate-limit-warning message", resetsAt: 1_788_400_000_000 });
    // The agent upserts that one id, so the projection holds the current
    // standing rather than a history to scan.
    expect(latestRateLimit([rejected])?.level).toBe("rejected");
    // Retired: the agent removed the item, so there is nothing to find.
    expect(latestRateLimit([])).toBeUndefined();
    // Found by its code, not by the id one producer happens to use — the
    // contract gives clients the code, and the timeline filters on it, so a
    // standing under another stable id must not vanish from both surfaces.
    const elsewhere = notice("agent:standing:7", "rate-limit-warning", "warning", 1_788_400_000_000);
    expect(latestRateLimit([elsewhere])?.level).toBe("warning");
    expect(isRateLimitStanding(elsewhere)).toBe(true);
    // Newest wins: one item id is a producer's property, not the wire's.
    expect(latestRateLimit([warning, { ...rejected, id: "agent:standing:8" }])?.level).toBe("rejected");
    // Exactly the two coded standings. A later rate-limit-adjacent notice
    // is someone else's message, not a standing to report as a warning.
    const adjacent = notice("notice:policy", "rate-limit-policy-changed", "info");
    expect(latestRateLimit([adjacent])).toBeUndefined();
    expect(isRateLimitStanding(adjacent)).toBe(false);
    expect(latestRateLimit([notice("n4", "refusal-fallback", "warning")])).toBeUndefined();
    expect(rateLimitBadgeLabel({ level: "rejected", message: "" })).toBe("Rate limited");
    expect(rateLimitBadgeLabel({ level: "warning", message: "", resetsAt: 1_788_400_000_000 })).toMatch(/^Near rate limit · resets /);
  });

  test("the chip folds the standing and the plan into one control", () => {
    const withWindows = { plan: { fiveHour: { utilization: 9 }, sevenDay: { utilization: 25 } } };
    const spentWindow = { plan: { fiveHour: { utilization: 9 }, sevenDay: { utilization: 83 } } };
    const noPlan = { plan: {}, session: { costUsd: 1.23, apiDurationMs: 42_000, durationMs: 90_000, linesAdded: 0, linesRemoved: 0, models: [] } };
    const warning: RateLimitStanding = { level: "warning", message: "Approaching your 7-day rate limit (77% used).", resetsAt: 1_788_400_000_000 };
    const rejected: RateLimitStanding = { level: "rejected", message: "Rate limit reached for your 7-day window.", resetsAt: 1_788_400_000_000 };

    // A rejection displaces the figures: blocked is the fact that matters.
    expect(planChip(withWindows, rejected)).toEqual({ text: expect.stringMatching(/^Rate limited · resets /), level: "rejected", kind: "rate-limit" });
    // A warning keeps them and raises the level — including for a window
    // the summary does not name, which is the whole reason the level is not
    // derived from the percentages.
    expect(planChip(withWindows, warning)).toEqual({ text: "Session 9% · Week 25%", level: "warning", kind: "plan" });
    expect(planChip(withWindows, undefined)).toEqual({ text: "Session 9% · Week 25%", level: "normal", kind: "plan" });
    expect(planChip(spentWindow, undefined)?.level).toBe("warning");
    // A login with no plan can still be rate limited; before this the fact
    // had nowhere to go.
    expect(planChip(noPlan, warning)).toEqual({ text: expect.stringMatching(/^Near rate limit · resets /), level: "warning", kind: "rate-limit" });
    expect(planChip(undefined, rejected)?.kind).toBe("rate-limit");
    // Unchanged without a standing: the cost chip, and nothing at all.
    expect(planChip(noPlan, undefined)).toEqual({ text: "$1.23 this conversation", level: "normal", kind: "cost" });
    expect(planChip(undefined, undefined)).toBeUndefined();
    expect(planChip({ plan: {} }, undefined)).toBeUndefined();
  });

  test("plan utilization reads the newest report and is absent without one", () => {
    const report: ConversationItem = { id: "context:1", type: "context_report", createdAt: 2, total: 100, max: 200_000, plan: { fiveHour: { utilization: 37.4, resetsAt: 1 }, sevenDay: { utilization: 12 } } };
    const apiKeyReport: ConversationItem = { id: "context:2", type: "context_report", createdAt: 3, total: 100, max: 200_000, plan: {} };
    const compactionReport: ConversationItem = { id: "context:3", type: "context_report", createdAt: 4, total: 40 };
    expect(planUtilizationLabel(latestPlanUtilization([report])!)).toBe("Session 37% · Week 12%");
    expect(planUtilizationLabel({ sevenDay: { utilization: 3 } })).toBe("Week 3%");
    expect(planUtilizationLabel({})).toBeUndefined();
    // An API-key session states an empty plan; the newest statement decides.
    expect(latestPlanUtilization([report, apiKeyReport])).toEqual({});
    // A compaction's post-count says nothing about the plan: the last one stands.
    expect(latestPlanUtilization([report, compactionReport])).toEqual(report.plan);
    expect(latestPlanUtilization([])).toBeUndefined();
  });

  test("the chip states the conversation's cost when the login reports no windows", () => {
    const session = { costUsd: 1.2345, apiDurationMs: 42_000, durationMs: 90_000, linesAdded: 12, linesRemoved: 3, models: [] };
    // Windows win wherever the login has them; the cost is the API-key,
    // Bedrock, and Vertex reading, whose plan comes back empty.
    expect(planSummaryLabel({ plan: { fiveHour: { utilization: 9 } }, session })).toBe("Session 9%");
    expect(planSummaryLabel({ plan: {}, session })).toBe("$1.23 this conversation");
    expect(planSummaryLabel({ session })).toBe("$1.23 this conversation");
    // Neither reading: nothing to say, and the chip stays hidden.
    expect(planSummaryLabel({ plan: {} })).toBeUndefined();
    expect(planSummaryLabel({})).toBeUndefined();
    // A cheap turn keeps its figure rather than rounding to nothing.
    expect(sessionCostLabel({ ...session, costUsd: 0.0123 })).toBe("$0.0123 this conversation");
    expect(sessionCostLabel({ ...session, costUsd: 0 })).toBe("$0.00 this conversation");
    expect(sessionCostLabel({ ...session, costUsd: 0.0036, costEstimated: true })).toBe("≈ $0.0036 this conversation");
  });

  test("a plan with rows but no base percentage is a plan, not a cost-only login", () => {
    const now = Date.parse("2026-09-02T10:00:00.000Z");
    const session = { costUsd: 1.2345, apiDurationMs: 42_000, durationMs: 90_000, linesAdded: 12, linesRemoved: 3, models: [] };
    // Only a model-scoped bucket: no base summary, yet a row to draw. The
    // chip names that row; the readout classifies as a plan and shows it.
    const modelOnly = { modelScoped: [{ label: "Fable", utilization: 83.4, resetsAt: now + 3_600_000 }] };
    expect(planUtilizationLabel(modelOnly)).toBeUndefined();
    expect(planHasRows(modelOnly)).toBe(true);
    expect(planReadoutRows(modelOnly, now).map(row => row.label)).toEqual(["Week · Fable"]);
    expect(planSummaryLabel({ plan: modelOnly, session })).toBe("Week · Fable 83%");
    // Base windows that came with a reset and no figure: rows with an empty
    // meter, a chip that names the plan rather than the cost.
    const resetOnly = { fiveHour: { resetsAt: now + 35 * 60_000 }, sevenDay: { resetsAt: now + 4 * 86_400_000 } };
    expect(planUtilizationLabel(resetOnly)).toBeUndefined();
    expect(planHasRows(resetOnly)).toBe(true);
    expect(planReadoutRows(resetOnly, now).map(row => [row.key, row.utilization])).toEqual([["session", undefined], ["week", undefined]]);
    expect(planSummaryLabel({ plan: resetOnly, session })).toBe("Plan usage");
    expect(planSummaryLabel({ plan: resetOnly })).toBe("Plan usage");
    // The genuinely empty plan is the one that falls through to the cost.
    expect(planHasRows({})).toBe(false);
    expect(planHasRows({ extraUsage: { enabled: false } })).toBe(false);
    expect(planSummaryLabel({ plan: { extraUsage: { enabled: false } }, session })).toBe("$1.23 this conversation");
  });

  test("the summary warns at 80% of any window, base or per-model, or of enabled extra usage", () => {
    expect(planUtilizationLevel({ fiveHour: { utilization: 9 }, sevenDay: { utilization: 79.9 } })).toBe("normal");
    expect(planUtilizationLevel({ fiveHour: { utilization: 80 } })).toBe("warning");
    expect(planUtilizationLevel({ fiveHour: { utilization: 9 }, modelScoped: [{ label: "Fable", utilization: 83 }] })).toBe("warning");
    expect(planUtilizationLevel({ fiveHour: { utilization: 9 }, sevenDayOpus: { utilization: 95 } })).toBe("warning");
    // Enabled extra usage is a meter the readout warns on, so the chip
    // warns with it; disabled or unmeasured credits say nothing.
    expect(planUtilizationLevel({ fiveHour: { utilization: 9 }, extraUsage: { enabled: true, utilization: 99 } })).toBe("warning");
    expect(planUtilizationLevel({ extraUsage: { enabled: true, utilization: 80 } })).toBe("warning");
    expect(planUtilizationLevel({ fiveHour: { utilization: 9 }, extraUsage: { enabled: false, utilization: 99 } })).toBe("normal");
    expect(planUtilizationLevel({ fiveHour: { utilization: 9 }, extraUsage: { enabled: true, usedCredits: 95, monthlyLimit: 100 } })).toBe("normal");
    expect(planUtilizationLevel({})).toBe("normal");
  });

  test("the chip warns at the one plan warning line the Claude standing also uses", () => {
    // Issue #463: the line lives in the shared types so the chip and the
    // Claude normalizer cannot drift apart.
    expect(PLAN_WARNING_UTILIZATION).toBe(80);
    expect(planUtilizationLevel({ sevenDay: { utilization: PLAN_WARNING_UTILIZATION - 0.1 } })).toBe("normal");
    expect(planUtilizationLevel({ sevenDay: { utilization: PLAN_WARNING_UTILIZATION } })).toBe("warning");
  });

  test("readout rows keep a fixed order and name per-model windows under their own labels", () => {
    const now = Date.parse("2026-09-02T10:00:00.000Z");
    const rows = planReadoutRows({
      subscription: "max",
      sevenDayOauthApps: { utilization: 0, resetsAt: now + 4 * 86_400_000 + 11 * 3_600_000 },
      modelScoped: [{ label: "Fable", utilization: 83, resetsAt: now + 4 * 86_400_000 + 11 * 3_600_000 }],
      sevenDaySonnet: { utilization: 4 },
      sevenDayOpus: { utilization: 61, resetsAt: now + 4 * 86_400_000 + 11 * 3_600_000 },
      sevenDay: { utilization: 25, resetsAt: now + 4 * 86_400_000 + 11 * 3_600_000 },
      fiveHour: { utilization: 9, resetsAt: now + 35 * 60_000 },
      extraUsage: { enabled: true, usedCredits: 12.5, monthlyLimit: 100, utilization: 12.5, currency: "USD" },
    }, now);
    expect(rows.map(row => row.label)).toEqual(["Session", "Week", "Week · Opus", "Week · Sonnet", "Week · Fable", "Week · OAuth apps", "Extra usage"]);
    expect(rows[0]).toMatchObject({ key: "session", utilization: 9 });
    expect(rows[0]!.resetLabel).toMatch(/^resets \d{1,2}:\d{2}( [AP]M)? · in 35m$/);
    expect(rows[1]!.resetLabel).toMatch(/^resets \w{3} \d{1,2}:\d{2}( [AP]M)? · in 4d 11h$/);
    expect(rows[3]).toEqual({ key: "week-sonnet", label: "Week · Sonnet", utilization: 4, resetLabel: "" });
    expect(rows[6]).toMatchObject({ key: "extra-usage", utilization: 12.5, note: "$12.50 of $100.00" });
    expect(planName({ subscription: "max" })).toBe("Max plan");
    expect(planName({})).toBeUndefined();
    // Credits read as money in the login's currency; a derived 0% is a
    // figure, not a "?" (a Pro login with 85 € enabled and nothing spent).
    const euro = planReadoutRows({ fiveHour: { utilization: 30 }, extraUsage: { enabled: true, usedCredits: 0, monthlyLimit: 85, utilization: 0, currency: "EUR" } }, now);
    expect(euro[1]).toMatchObject({ key: "extra-usage", utilization: 0, note: "€0.00 of €85.00" });
    // A minimal report degrades to its two rows; disabled extra usage is not a row.
    expect(planReadoutRows({ fiveHour: { utilization: 1 }, sevenDay: { utilization: 2 }, extraUsage: { enabled: false } }, now).map(row => row.key)).toEqual(["session", "week"]);
    expect(planReadoutRows({}, now)).toEqual([]);
  });

  test("relative resets read in the largest useful unit", () => {
    const now = Date.parse("2026-09-02T10:00:00.000Z");
    expect(relativeReset(now + 35 * 60_000, now)).toBe("in 35m");
    expect(relativeReset(now + 2 * 3_600_000 + 5 * 60_000, now)).toBe("in 2h 05m");
    expect(relativeReset(now + 4 * 86_400_000 + 11 * 3_600_000 + 40 * 60_000, now)).toBe("in 4d 11h");
    expect(relativeReset(now + 10_000, now)).toBe("now");
    expect(relativeReset(now - 60_000, now)).toBe("now");
  });
});

describe("a retired standing", () => {
  test("a cleared rejection says requests are allowed again; a cleared warning claims no block ended", () => {
    // A warning never blocked anything, so its retirement must not tell a
    // screen-reader user that requests are allowed again.
    expect(standingClearedSentence("rejected")).toBe("Rate limit cleared; requests are allowed again.");
    expect(standingClearedSentence("warning")).toBe("Rate-limit warning cleared.");
  });
});

describe("rate-limit reset wording", () => {
  const local = (day: number, hour: number, minute = 0) => new Date(2026, 8, day, hour, minute).getTime();
  const weekday = (at: number) => new Date(at).toLocaleDateString([], { weekday: "short" });
  const message = "Approaching your 7-day (overage included) rate limit (81% used).";

  test("a reset later today reads as a bare time with the time remaining", () => {
    const now = local(21, 20);
    const reset = local(21, 23);
    expect(standingSentence({ message, resetsAt: reset }, now)).toBe(`${message} Resets 23:00 · in 3h 00m.`);
    expect(rateLimitBadgeLabel({ level: "warning", message, resetsAt: reset }, now)).toBe(`Near rate limit · resets 23:00`);
  });

  test("a reset on another day names the weekday wherever the standing is stated", () => {
    const now = local(21, 19);
    const reset = local(24, 23);
    expect(standingSentence({ message, resetsAt: reset }, now)).toBe(`${message} Resets ${weekday(reset)} 23:00 · in 3d 4h.`);
    expect(rateLimitBadgeLabel({ level: "warning", message, resetsAt: reset }, now)).toBe(`Near rate limit · resets ${weekday(reset)} 23:00`);
    expect(rateLimitBadgeLabel({ level: "rejected", message, resetsAt: reset }, now)).toBe(`Rate limited · resets ${weekday(reset)} 23:00`);
  });

  test("a reset early tomorrow is not read as today", () => {
    const now = local(25, 23, 30);
    const reset = local(26, 6);
    expect(standingSentence({ message, resetsAt: reset }, now)).toContain(`Resets ${weekday(reset)} 06:00 · in 6h 30m.`);
  });

  test("a reset a week or more out names only its weekday", () => {
    const now = local(21, 19);
    const reset = local(30, 23);
    expect(standingSentence({ message, resetsAt: reset }, now)).toBe(`${message} Resets ${weekday(reset)} 23:00 · in 9d 4h.`);
    expect(rateLimitBadgeLabel({ level: "warning", message, resetsAt: reset }, now)).toBe(`Near rate limit · resets ${weekday(reset)} 23:00`);
  });

  test("a standing without a reset is just its message", () => {
    expect(standingSentence({ message }, local(21, 9))).toBe(message);
  });

  test("plan rows follow the same day rule", () => {
    const now = local(25, 23, 30);
    const reset = local(26, 6);
    const [row] = planReadoutRows({ fiveHour: { utilization: 40, resetsAt: reset } }, now);
    expect(row!.resetLabel).toBe(`resets ${weekday(reset)} 06:00 · in 6h 30m`);
  });
});

describe("usage age", () => {
  test("the age reads in the reader's units and staleness begins at ten minutes", async () => {
    const { usageAge, usageAsOf, usageStale, USAGE_STALE_MS } = await import("./composer-status");
    const readAt = Date.parse("2026-09-02T10:00:00.000Z");
    expect(usageAge(readAt, readAt + 20_000)).toBe("just now");
    expect(usageAge(readAt, readAt + 3 * 60_000)).toBe("3 min ago");
    expect(usageAge(readAt, readAt + 5 * 3_600_000)).toBe("5 h ago");
    expect(usageAge(readAt, readAt + 3 * 86_400_000)).toBe("3 d ago");
    expect(usageAge(readAt, readAt - 5_000)).toBe("just now");
    expect(usageStale(readAt, readAt + USAGE_STALE_MS - 1)).toBe(false);
    expect(usageStale(readAt, readAt + USAGE_STALE_MS)).toBe(true);
    expect(usageAsOf(readAt, readAt + 12 * 60_000)).toMatch(/^as of \d{1,2}:\d{2}(?: [AP]M)? · 12 min ago$/);
  });
});

describe("usage read failure", () => {
  test("names the agent that was asked; the other reasons read as before", async () => {
    const { usageReadFailureLabel } = await import("./composer-status");
    expect(usageReadFailureLabel("unavailable", "Claude Code")).toBe("Claude Code could not answer");
    expect(usageReadFailureLabel("unavailable", "Stub Agent")).toBe("Stub Agent could not answer");
    expect(usageReadFailureLabel("unavailable")).toBe("the agent could not answer");
    expect(usageReadFailureLabel("timeout", "Claude Code")).toBe("timed out");
    expect(usageReadFailureLabel("no-live-session", "Claude Code")).toBe("no session is running");
    expect(usageReadFailureLabel("network", "Claude Code")).toBe("the workspace did not answer");
  });
});

describe("touch plan usage meter and pill", () => {
  test("fills to the most-used window and bands at 75% and 90%", () => {
    expect(planMeter({ fiveHour: { utilization: 12 }, sevenDay: { utilization: 39 } })).toEqual({ key: "week", utilization: 39, label: "Week 39%", band: "normal" });
    expect(planMeter({ fiveHour: { utilization: 50 } })?.band).toBe("normal");
    expect(planMeter({ fiveHour: { utilization: 75 } })?.band).toBe("warning");
    expect(planMeter({ sevenDay: { utilization: 80 } })?.band).toBe("warning");
    expect(planMeter({ sevenDay: { utilization: 90 } })?.band).toBe("danger");
    expect(planMeter({ sevenDayOpus: { utilization: 95 }, fiveHour: { utilization: 10 } })).toMatchObject({ utilization: 95, band: "danger" });
    // Clamped to the track; a rejected standing is red whatever the figure.
    expect(planMeter({ fiveHour: { utilization: 130 } })?.utilization).toBe(100);
    expect(planMeter({ fiveHour: { utilization: 20 } }, "rejected")?.band).toBe("danger");
  });

  test("bands on the unrounded figure and rounds only what it shows", () => {
    expect(planMeter({ fiveHour: { utilization: 74.5 } })).toEqual({ key: "session", utilization: 75, label: "Session 75%", band: "normal" });
    expect(planMeter({ fiveHour: { utilization: 74.9 } })?.band).toBe("normal");
    expect(planMeter({ fiveHour: { utilization: 89.5 } })).toEqual({ key: "session", utilization: 90, label: "Session 90%", band: "warning" });
    expect(planMeter({ fiveHour: { utilization: 90 } })?.band).toBe("danger");
  });

  test("a warning standing raises the band to at least amber", () => {
    expect(planMeter({ sevenDay: { utilization: 25 } }, "warning")?.band).toBe("warning");
    expect(planMeter({ sevenDay: { utilization: 95 } }, "warning")?.band).toBe("danger");
  });

  test("the pill names the most-used window over its figure, cost, or a standing's reset", () => {
    const now = Date.UTC(2026, 10, 25, 10, 0);
    expect(usagePill({ plan: { fiveHour: { utilization: 12 }, sevenDay: { utilization: 39 } } }, undefined, "normal")).toEqual({ name: "Week", value: "39%", band: "normal" });
    expect(usagePill({ plan: { fiveHour: { utilization: 82 }, sevenDay: { utilization: 39 } } }, undefined, "warning")).toEqual({ name: "5h", value: "82%", band: "warning" });
    expect(usagePill({ plan: { modelScoped: [{ label: "Fable", utilization: 95 }] } }, undefined, "normal")).toEqual({ name: "Fable", value: "95%", band: "danger" });
    expect(usagePill({ session: { costUsd: 1.234 } as never }, undefined, "normal")).toMatchObject({ name: "Cost", band: "normal" });
    const resetsAt = now + 3_600_000;
    expect(usagePill(undefined, { message: "Near", level: "warning", resetsAt } as never, "warning", now)).toMatchObject({ name: "Limit", band: "warning" });
    expect(usagePill(undefined, { message: "Hit", level: "rejected", resetsAt } as never, "rejected", now)).toMatchObject({ name: "Limit", band: "danger" });
    expect(usagePill(undefined, undefined, "normal")).toBeUndefined();
  });

  test("a plan window without a figure reads as that window, not the cost", () => {
    const pill = usagePill({ plan: { sevenDay: { resetsAt: 1 } }, session: { costUsd: 1.5 } as never }, undefined, "normal");
    expect(pill).toEqual({ name: "Week", value: "?", band: "normal" });
  });

  test("the touch name starts with what the pill shows, then the standing and the other windows", () => {
    const plan = { fiveHour: { utilization: 9 }, sevenDay: { utilization: 25 }, modelScoped: [{ label: "Fable", utilization: 83 }] };
    const pill = usagePill({ plan }, undefined, "normal")!;
    expect(pill).toMatchObject({ name: "Fable", value: "83%" });
    expect(usagePillLabel(pill, { plan }, undefined)).toBe("Plan usage: Fable 83% · Session 9% · Week 25%");
    const resetsAt = Date.now() + 3_600_000;
    const rejected = { message: "Rate limit reached.", level: "rejected", resetsAt } as RateLimitStanding;
    const limited = usagePill({ plan }, rejected, "rejected")!;
    const label = usagePillLabel(limited, { plan }, rejected);
    expect(label.startsWith("Plan usage: Fable 83% · Rate limited · resets ")).toBe(true);
    const only = usagePill(undefined, rejected, "rejected")!;
    expect(usagePillLabel(only, undefined, rejected).startsWith("Limit: Rate limited · resets ")).toBe(true);
    const cost = usagePill({ session: { costUsd: 1.5 } as never }, undefined, "normal")!;
    expect(usagePillLabel(cost, { session: { costUsd: 1.5 } as never }, undefined)).toBe("Conversation cost: $1.50 this conversation");
  });

  test("the touch name lists the other windows the readout lists, per-model ones included", () => {
    const plan = { fiveHour: { utilization: 9 }, sevenDay: { utilization: 77 }, modelScoped: [{ label: "Fable", utilization: 5 }] };
    const pill = usagePill({ plan }, undefined, "normal")!;
    expect(usagePillLabel(pill, { plan }, undefined)).toBe("Plan usage: Week 77% · Session 9% · Week · Fable 5%");
  });

  test("is absent where the plan reports no figure", () => {
    expect(planMeter({})).toBeUndefined();
    expect(planMeter({ fiveHour: { resetsAt: 1 } })).toBeUndefined();
  });

  test("marks a list-price estimate on the touch cost pill and its accessible name", () => {
    const estimated = { costUsd: 0.0036, costEstimated: true as const } as never;
    const pill = usagePill({ session: estimated }, undefined, "normal")!;
    expect(pill).toEqual({ name: "Cost", value: "≈ $0.0036", band: "normal" });
    expect(usagePillLabel(pill, { session: estimated }, undefined)).toBe("Conversation cost: ≈ $0.0036 this conversation · list-price estimate");

    const native = { costUsd: 1.5 } as never;
    const nativePill = usagePill({ session: native }, undefined, "normal")!;
    expect(nativePill).toEqual({ name: "Cost", value: "$1.50", band: "normal" });
    expect(usagePillLabel(nativePill, { session: native }, undefined)).toBe("Conversation cost: $1.50 this conversation");
  });
});
