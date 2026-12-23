import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { policy, report, evaluate } from "./policy";
import { receive, validSignature } from "./github";

type Env = {
  Bindings: { DB: D1Database; WEBHOOK_SECRET: string; KEYS: string };
  Variables: { workspace: string; role: string; trace: string };
};
const app = new Hono<Env>();
const reject = (
  status: 400 | 401 | 403 | 404 | 409,
  message: string,
): never => {
  throw new HTTPException(status, { message });
};
app.use("*", async (c, next) => {
  c.set("trace", crypto.randomUUID());
  c.header("X-Request-ID", c.get("trace"));
  c.header("Cache-Control", "no-store");
  await next();
});
app.use("*", bodyLimit({ maxSize: 512 * 1024 }));
app.onError((err, c) => {
  const status =
    err instanceof HTTPException
      ? err.status
      : err instanceof SyntaxError || err instanceof z.ZodError
        ? 400
        : 500;
  return c.json(
    {
      error:
        err instanceof HTTPException
          ? err.message
          : status === 400
            ? "INVALID_INPUT"
            : "INTERNAL",
      trace: c.get("trace"),
      retryable: status >= 500,
    },
    status,
  );
});
app.get("/health", async (c) => {
  await c.env.DB.prepare("SELECT count(*) FROM repos").first();
  return c.json({ database: "ready", execution: "external-evidence-only" });
});
app.post("/webhooks/github", async (c) => {
  const raw = await c.req.arrayBuffer();
  if (
    !(await validSignature(
      raw,
      c.req.header("x-hub-signature-256") || "",
      c.env.WEBHOOK_SECRET,
    ))
  )
    reject(401, "INVALID_SIGNATURE");
  if (c.req.header("x-github-event") !== "pull_request")
    return c.body(null, 204);
  const result = await receive(
    c.env.DB,
    z.uuid().parse(c.req.header("x-github-delivery")),
    raw,
  );
  return result ? c.json(result, 202) : c.body(null, 204);
});
app.use("/v1/*", async (c, next) => {
  const keys: Record<string, { workspace: string; role: string }> = JSON.parse(
    c.env.KEYS,
  );
  const token = c.req
    .header("Authorization")
    ?.match(/^Bearer ([a-zA-Z0-9_-]{32,})$/)?.[1];
  if (!token || !Object.hasOwn(keys, token)) return reject(401, "UNAUTHORIZED");
  const key = keys[token];
  c.set("workspace", key.workspace);
  c.set("role", key.role);
  const writer = c.req.method === "POST" && c.req.path.endsWith("/evidence");
  if (key.role !== (writer ? "runner" : "owner")) reject(403, "FORBIDDEN");
  await next();
});
app.post("/v1/repositories", async (c) => {
  const v = z
    .strictObject({
      github: z.int().positive(),
      installation: z.int().positive(),
      name: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
      plan: policy,
    })
    .parse(await c.req.json());
  if (v.plan.validitySeconds <= v.plan.deadlineSeconds)
    reject(400, "INVALID_WINDOW");
  const id = crypto.randomUUID(),
    policyId = crypto.randomUUID();
  const result = await c.env.DB.prepare(
    "INSERT OR IGNORE INTO repos(id,workspace,installation,github,name,policyId,plan) VALUES(?,?,?,?,?,?,?)",
  )
    .bind(
      id,
      c.get("workspace"),
      v.installation,
      v.github,
      v.name,
      policyId,
      JSON.stringify(v.plan),
    )
    .run();
  if (!result.meta.changes) reject(409, "ALREADY_REGISTERED");
  return c.json({ id, policyId }, 201);
});
app.get("/v1/repositories", async (c) =>
  c.json(
    (
      await c.env.DB.prepare(
        "SELECT id,github,name,active,policyId FROM repos WHERE workspace=? ORDER BY id LIMIT 100",
      )
        .bind(c.get("workspace"))
        .all()
    ).results,
  ),
);
app.delete("/v1/repositories/:id", async (c) => {
  const result = await c.env.DB.prepare(
    "UPDATE repos SET active=0 WHERE id=? AND workspace=?",
  )
    .bind(c.req.param("id"), c.get("workspace"))
    .run();
  if (!result.meta.changes) reject(404, "NOT_FOUND");
  return c.body(null, 204);
});
type Run = {
  workspace: string;
  id: string;
  repo: string;
  number: number;
  head: string;
  base: string;
  policyId: string;
  plan: string;
  created: number;
  revision: number;
  canceled: number;
  updated: number;
  active: number;
  closed: number;
  ambiguous: number;
  child: string | null;
};
const query = `SELECT r.workspace,a.rowid cursor,a.*,p.updated,p.closed,p.ambiguous,r.active,(SELECT id FROM runs WHERE parent=a.id) child
 FROM runs a JOIN repos r ON a.repo=r.id JOIN pulls p ON a.repo=p.repo AND a.number=p.number WHERE r.workspace=?`;
async function load(db: D1Database, ws: string, id: string) {
  return (
    (await db
      .prepare(query + " AND a.id=?")
      .bind(ws, id)
      .first<Run>()) ?? reject(404, "NOT_FOUND")
  );
}
function invalid(r: Run) {
  return [
    !r.active && "ACCESS_LOST",
    r.closed && "CLOSED",
    r.ambiguous && "AMBIGUOUS_REVISION",
    r.updated !== r.revision && "SUPERSEDED",
    r.child && "RETRIED",
    r.canceled && "CANCELED",
  ].filter(Boolean) as string[];
}
async function view(db: D1Database, r: Run) {
  const [snapshot, data] = await db.batch<Run & { body: string }>([
    db.prepare(query + " AND a.id=?").bind(r.workspace, r.id),
    db
      .prepare(
        "SELECT body FROM evidence WHERE run=? ORDER BY name,received LIMIT 65",
      )
      .bind(r.id),
  ]);
  const plan = policy.parse(JSON.parse(r.plan));
  const rows = data.results.map((x) => report.parse(JSON.parse(x.body)));
  const current = snapshot.results[0] ?? reject(404, "NOT_FOUND");
  return {
    ...current,
    plan,
    ...evaluate(plan, rows, (Date.now() - r.created) / 1000, invalid(current!)),
    reviewOnly: true,
  };
}
app.get("/v1/runs/:id", async (c) =>
  c.json(
    await view(
      c.env.DB,
      await load(c.env.DB, c.get("workspace"), c.req.param("id")),
    ),
  ),
);
app.get("/v1/runs", async (c) => {
  const rows = await c.env.DB.prepare(
    query + " AND a.rowid < ? ORDER BY a.rowid DESC LIMIT 25",
  )
    .bind(
      c.get("workspace"),
      z.coerce
        .number()
        .int()
        .positive()
        .parse(c.req.query("before") ?? Number.MAX_SAFE_INTEGER),
    )
    .all<Run>();
  return c.json(await Promise.all(rows.results.map((r) => view(c.env.DB, r))));
});
app.post("/v1/runs/:id/evidence", async (c) => {
  const db = c.env.DB,
    r = await load(db, c.get("workspace"), c.req.param("id"));
  const x = report.parse(await c.req.json()),
    plan = policy.parse(JSON.parse(r.plan));
  if (
    invalid(r).length ||
    r.head !== x.head ||
    r.base !== x.base ||
    r.policyId !== x.policyId ||
    !plan.checks.some((k) => k.name === x.check)
  )
    reject(409, "SUBJECT_MISMATCH");
  const now = Date.now();
  if (now >= r.created + plan.deadlineSeconds * 1000) reject(409, "DEADLINE");
  x.cases.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  x.observations = Object.fromEntries(
    Object.entries(x.observations).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    ),
  );
  const result = await db
    .prepare(
      "INSERT OR IGNORE INTO evidence SELECT ?,?,?,? WHERE (SELECT COUNT(*) FROM evidence WHERE run=? AND name=?)<2",
    )
    .bind(r.id, x.check, JSON.stringify(x), now, r.id, x.check)
    .run();
  return c.json({ accepted: !!result.meta.changes, ...(await view(db, r)) });
});
app.get("/v1/runs/:id/events", async (c) => {
  const r = await load(c.env.DB, c.get("workspace"), c.req.param("id"));
  const after = z.coerce
    .number()
    .int()
    .nonnegative()
    .parse(c.req.query("after") ?? 0);
  return c.json(
    (
      await c.env.DB.prepare(
        "SELECT seq,type,at FROM events WHERE run=? AND seq>? ORDER BY seq LIMIT 100",
      )
        .bind(r.id, after)
        .all()
    ).results,
  );
});
app.post("/v1/runs/:id/cancel", async (c) => {
  const db = c.env.DB,
    r = await load(db, c.get("workspace"), c.req.param("id"));
  await db
    .prepare("UPDATE runs SET canceled=? WHERE id=? AND canceled=0")
    .bind(Date.now(), r.id)
    .run();
  return c.json(await view(db, await load(db, c.get("workspace"), r.id)));
});
app.post("/v1/runs/:id/retry", async (c) => {
  const db = c.env.DB,
    r = await load(db, c.get("workspace"), c.req.param("id"));
  if (r.child) return c.json({ id: r.child });
  if (invalid(r).some((x) => x !== "CANCELED")) reject(409, "INACTIVE");
  const id = crypto.randomUUID();
  await db
    .prepare(
      "INSERT OR IGNORE INTO runs(id,repo,number,head,base,revision,policyId,plan,created,parent) VALUES(?,?,?,?,?,?,?,?,?,?)",
    )
    .bind(
      id,
      r.repo,
      r.number,
      r.head,
      r.base,
      r.revision,
      r.policyId,
      r.plan,
      Date.now(),
      r.id,
    )
    .run();
  return c.json({ id: (await load(db, c.get("workspace"), r.id)).child }, 202);
});
app.get("/v1/repositories/:id/pulls/:number", async (c) => {
  const db = c.env.DB;
  const r = await db
    .prepare(
      query + " AND a.repo=? AND a.number=? ORDER BY a.rowid DESC LIMIT 1",
    )
    .bind(
      c.get("workspace"),
      c.req.param("id"),
      z.coerce.number().int().positive().parse(c.req.param("number")),
    )
    .first<Run>();
  if (!r) return reject(404, "NOT_FOUND");
  return c.json(await view(db, r));
});
app.get("/v1/overview", async (c) => {
  const db = c.env.DB,
    ws = c.get("workspace");
  const [projects, runs, reports] = await db.batch<{ total: number }>([
    db
      .prepare(
        "SELECT count(*) total FROM repos WHERE workspace=? AND active=1",
      )
      .bind(ws),
    db
      .prepare(
        "SELECT count(*) total FROM runs a JOIN repos r ON a.repo=r.id WHERE r.workspace=?",
      )
      .bind(ws),
    db
      .prepare(
        "SELECT count(*) total FROM evidence e JOIN runs a ON a.id=e.run JOIN repos r ON a.repo=r.id WHERE r.workspace=?",
      )
      .bind(ws),
  ]);
  return c.json({
    projects: projects.results[0].total,
    runs: runs.results[0].total,
    reports: reports.results[0].total,
  });
});
export default app;
