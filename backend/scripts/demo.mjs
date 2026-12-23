import { start } from "./local.mjs";
import { createHmac, randomUUID } from "node:crypto";
const { mf, url, owner, runner, webhook } = await start();
async function api(path, body, key = owner, headers = {}) {
  const response = await fetch(new URL(path, url), {
    method: body ? "POST" : "GET",
    body: JSON.stringify(body),
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + key,
      ...headers,
    },
  });
  if (!response.ok) throw Error(await response.text());
  return response.json();
}
try {
  const { policyId } = await api("/v1/repositories", {
    name: "example/shipping",
    github: 1,
    installation: 2,
    plan: {
      deadlineSeconds: 60,
      validitySeconds: 600,
      checks: [
        { name: "quote", cases: ["five-kg"], assertions: { price: 250 } },
      ],
    },
  });
  const base = "a".repeat(40);
  for (const [head, price] of [
    ["b".repeat(40), 55],
    ["c".repeat(40), 250],
  ]) {
    const event = {
      number: 9,
      installation: { id: 2 },
      repository: { id: 1 },
      pull_request: {
        state: "open",
        head: { sha: head },
        base: { sha: base },
        updated_at: new Date().toISOString(),
      },
    };
    const { runId } = await api("/webhooks/github", event, "", {
      "X-GitHub-Delivery": randomUUID(),
      "X-GitHub-Event": "pull_request",
      "X-Hub-Signature-256":
        "sha256=" +
        createHmac("sha256", webhook)
          .update(JSON.stringify(event))
          .digest("hex"),
    });
    const path = "/v1/runs/" + runId;
    const before = await api(path);
    const result = await api(
      path + "/evidence",
      {
        head,
        base,
        policyId,
        check: "quote",
        exitCode: 0,
        cases: [{ name: "five-kg", result: "passed" }],
        observations: { price },
      },
      runner,
    );
    console.log(
      head.slice(0, 7),
      "price",
      price,
      before.decision,
      "→",
      result.decision,
      result.reasons,
    );
  }
  console.log(await api("/v1/overview"));
} finally {
  await mf.dispose();
}
