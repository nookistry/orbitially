import { z } from "zod";
export const sha = z.string().regex(/^[0-9a-f]{40}$/);
const label = z.string().regex(/^[a-zA-Z0-9._:-]{1,90}$/);
const unique = z
  .array(label)
  .min(1)
  .max(100)
  .refine((a) => new Set(a).size === a.length);
const scalar = z.union([z.number(), z.string().max(250), z.boolean()]);
export const policy = z.strictObject({
  checks: z
    .array(
      z.strictObject({
        name: label,
        cases: unique,
        assertions: z.record(label, scalar).default({}),
      }),
    )
    .min(1)
    .max(32)
    .refine((a) => new Set(a.map((x) => x.name)).size === a.length),
  deadlineSeconds: z.int().min(30).max(3600),
  validitySeconds: z.int().min(60).max(86400),
});
export const report = z.strictObject({
  head: sha,
  base: sha,
  policyId: z.uuid(),
  check: label,
  exitCode: z.int().min(0).max(255),
  cases: z
    .array(
      z.strictObject({
        name: label,
        result: z.enum(["passed", "failed", "skipped", "flaky"]),
      }),
    )
    .max(500),
  observations: z.record(label, scalar).default({}),
});
export type Plan = z.infer<typeof policy>;
export type Report = z.infer<typeof report>;
export function evaluate(
  plan: Plan,
  reports: Report[],
  age: number,
  invalid: string[] = [],
) {
  const reasons = [...invalid],
    pending: string[] = [];
  if (!plan.checks.length) reasons.push("EMPTY_PLAN");
  if (age >= plan.validitySeconds) reasons.push("EVIDENCE_EXPIRED");
  for (const rule of plan.checks) {
    const evidence = reports.filter((x) => x.check === rule.name);
    const fail = (reason: string) => reasons.push(rule.name + ":" + reason);
    if (!evidence.length) {
      if (age >= plan.deadlineSeconds) fail("REPORT_MISSING");
      else pending.push(rule.name);
      continue;
    }
    const [r] = evidence;
    if (evidence.length !== 1) fail("REPORT_CONFLICT");
    if (r.exitCode !== 0) fail("COMMAND_FAILED");
    if (!r.cases.length) fail("EMPTY_SUITE");
    if (new Set(r.cases.map((x) => x.name)).size !== r.cases.length)
      fail("DUPLICATE_CASE");
    if (r.cases.some((x) => x.result === "failed")) fail("TEST_FAILED");
    if (r.cases.some((x) => x.result === "flaky")) fail("UNRESOLVED_FLAKE");
    for (const name of rule.cases)
      if (!r.cases.some((x) => x.name === name && x.result === "passed"))
        fail("CASE_NOT_PASSED:" + name);
    for (const [key, value] of Object.entries(rule.assertions))
      if (r.observations[key] !== value) fail("ASSERTION_FAILED:" + key);
  }
  return {
    decision: reasons.length ? "BLOCK" : pending.length ? "WAIT" : "ALLOW",
    reasons,
    pending,
  };
}
