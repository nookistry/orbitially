import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { start } from "../scripts/local.mjs";
test("signed PR through evidence, retry, supersession and revocation", async (t) => {
  const { mf, url, owner, runner, other, webhook } = await start();
  t.after(() => mf.dispose());
  async function call(
    path,
    data,
    token = owner,
    status = 200,
    headers = {},
    method = data ? "POST" : "GET",
  ) {
    const res = await fetch(new URL(path, url), {
      method,
      headers: {
        authorization: "Bearer " + token,
        "Content-Type": "application/json",
        ...headers,
      },
      body: data ? JSON.stringify(data) : undefined,
    });
    const body = await res.text();
    assert.equal(res.status, status, path + body.slice(0, 180));
    return body ? JSON.parse(body) : null;
  }
  const repo = await call(
    "/v1/repositories",
    {
      github: 42,
      installation: 7,
      name: "test/shipping",
      plan: {
        checks: [
          { name: "quote", cases: ["five-kg"], assertions: { price: 250 } },
        ],
        deadlineSeconds: 300,
        validitySeconds: 900,
      },
    },
    owner,
    201,
  );
  const head = "a".repeat(40),
    base = "b".repeat(40);
  const payload = {
    repository: { id: 42 },
    installation: { id: 7 },
    number: 5,
    pull_request: {
      state: "open",
      updated_at: "2026-10-01T10:00:00Z",
      head: { sha: head },
      base: { sha: base },
    },
  };
  const send = (key = webhook, status = 202) =>
    call("/webhooks/github", payload, owner, status, {
      "x-github-delivery": randomUUID(),
      "x-github-event": "pull_request",
      "x-hub-signature-256":
        "sha256=" +
        createHmac("sha256", key).update(JSON.stringify(payload)).digest("hex"),
    });
  await send("wrong", 401);
  const { runId } = await send();
  assert.ok(runId);
  assert.equal((await send()).duplicate, true);
  const path = "/v1/runs/" + runId;
  await call(path, null, other, 404);
  await call(path, null, runner, 403);
  assert.equal((await call(path)).decision, "WAIT");
  const evidence = {
    base,
    head,
    check: "quote",
    policyId: repo.policyId,
    exitCode: 0,
    cases: [{ name: "five-kg", result: "passed" }],
    observations: { price: 250 },
  };
  const submit = (data, key = runner, status = 200) =>
    call(path + "/evidence", data, key, status);
  await submit(evidence, owner, 403);
  await submit({ ...evidence, head: base }, runner, 409);
  assert.equal((await submit(evidence)).decision, "ALLOW");
  assert.equal((await submit(evidence)).accepted, false);
  assert.equal((await submit({ ...evidence, exitCode: 1 })).decision, "BLOCK");
  assert.equal((await call(path + "/events")).length, 3);
  const next = await call(path + "/retry", {}, owner, 202);
  assert.equal((await call(path + "/retry", {})).id, next.id);
  const retry = "/v1/runs/" + next.id;
  assert.equal(
    (
      await call(
        retry + "/evidence",
        { ...evidence, observations: { price: 55 } },
        runner,
      )
    ).reasons[0],
    "quote:ASSERTION_FAILED:price",
  );
  await call(retry + "/cancel", {});
  assert.ok((await call(retry)).reasons.includes("CANCELED"));
  payload.pull_request.head.sha = "c".repeat(40);
  payload.pull_request.updated_at = "2026-10-01T10:02:00Z";
  const latest = await send();
  assert.ok(latest.runId);
  assert.ok((await call(path)).reasons.includes("SUPERSEDED"));
  assert.equal((await call("/v1/runs")).length, 3);
  assert.deepEqual(await call("/v1/overview"), {
    projects: 1,
    runs: 3,
    reports: 3,
  });
  assert.deepEqual(await call("/v1/overview", null, other), {
    projects: 0,
    runs: 0,
    reports: 0,
  });
  assert.equal(
    (await call("/v1/repositories/" + repo.id + "/pulls/5")).id,
    latest.runId,
  );
  await call("/v1/repositories/" + repo.id, null, owner, 204, {}, "DELETE");
  assert.deepEqual((await call("/v1/runs/" + latest.runId)).reasons, [
    "ACCESS_LOST",
  ]);
});
