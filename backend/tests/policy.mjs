import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluate, policy } from "../src/policy.ts";
const rule = { name: "api", cases: ["quote"], assertions: { price: 250 } };
const plan = policy.parse({
  checks: [rule],
  deadlineSeconds: 60,
  validitySeconds: 300,
});
const good = {
  check: "api",
  exitCode: 0,
  cases: [{ name: "quote", result: "passed" }],
  observations: { price: 250 },
};
for (const [name, reports, time, decision, reason] of [
  ["pending", [], 59, "WAIT"],
  ["missing", [], 60, "BLOCK", "api:REPORT_MISSING"],
  ["expired", [good], 300, "BLOCK", "EVIDENCE_EXPIRED"],
  ["empty suite", [{ ...good, cases: [] }], 10, "BLOCK", "api:EMPTY_SUITE"],
  [
    "skipped",
    [{ ...good, cases: [{ name: "quote", result: "skipped" }] }],
    10,
    "BLOCK",
    "api:CASE_NOT_PASSED:quote",
  ],
  [
    "flaky",
    [{ ...good, cases: [{ name: "quote", result: "flaky" }] }],
    10,
    "BLOCK",
    "api:UNRESOLVED_FLAKE",
  ],
  [
    "duplicate case",
    [{ ...good, cases: [...good.cases, ...good.cases] }],
    10,
    "BLOCK",
    "api:DUPLICATE_CASE",
  ],
  [
    "masked exit",
    [{ ...good, exitCode: 1 }],
    10,
    "BLOCK",
    "api:COMMAND_FAILED",
  ],
  [
    "disagreement",
    [good, { ...good, exitCode: 1 }],
    10,
    "BLOCK",
    "api:REPORT_CONFLICT",
  ],
  [
    "missing price",
    [{ ...good, observations: {} }],
    10,
    "BLOCK",
    "api:ASSERTION_FAILED:price",
  ],
  ["exact match", [good], 10, "ALLOW"],
])
  test(name, () => {
    const r = evaluate(plan, reports, time);
    assert.equal(r.decision, decision);
    if (reason) assert.ok(r.reasons.includes(reason));
  });
test("reject empty or duplicate policy", () => {
  for (const checks of [[], [rule, rule]])
    assert.equal(policy.safeParse({ ...plan, checks }).success, false);
});
