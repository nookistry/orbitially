# Orbitially backend · local verification pilot

Node 24 and npm. No cloud account or runner required. From the extracted directory run

    npm ci
    npm test
    npm run demo
    npm start

The demo uses a temporary local D1 database and synthetic signed pull requests. A runner fixture claims a passing test in both runs. Independent price comparison rejects 55 and accepts 250. The integration test exercises the HTTP boundary through workerd and Miniflare, not a deployed Worker.

Start binds to 127.0.0.1:8787 with local persistence under .local. The terminal prints fresh development keys on startup. Keep these private. Do not expose the simulator or use real credentials or customer data. Stop with Ctrl+C. Use the owner value in the Authorization header as Bearer TOKEN. The other value represents an isolated second workspace. The runner value can only submit reports. The webhook secret is separate.

## HTTP surface

- GET /health checks D1.
- POST /v1/repositories registers a local fixture and pins its immutable policy. See scripts/demo.mjs for exact bodies and signing. GET lists up to 100 workspace repositories. DELETE /v1/repositories/:id invalidates access and decisions.
- POST /webhooks/github accepts signed pull_request JSON with installation and repository IDs, PR number, open/closed state, updated_at, base and head SHAs. Other events are ignored. The delivery ID must be a UUID.
- GET /v1/repositories/:id/pulls/:number returns the latest recorded attempt with current eligibility.
- GET /v1/runs returns up to 25 recent runs. Use ?before= with the last cursor. GET /v1/runs/:id includes pending checks and reasons. GET /v1/runs/:id/events?after=0 returns up to 100 ordered events.
- POST /v1/runs/:id/evidence accepts one named check with commit pair, policy ID, exit code, named case results and scalar observations. Conflicting reports block. Exact replays do not add events.
- POST /v1/runs/:id/cancel invalidates a run. POST /v1/runs/:id/retry creates one linked attempt per parent. No remote process is started or killed.
- GET /v1/overview counts active projects, attempts and distinct accepted reports, not billable minutes.

## Trust and limitations

ALLOW means local review eligibility only. Never use this pilot to approve a real merge. Reports are synthetic trusted inputs. The worker never clones, installs or runs customer code. The decision is calculated on read against the stored PR pointer. Equal-time conflicting updates block until a newer event. Missing reports wait until the deadline, then block. Older commits, revoked projects, cancellations, conflicting observations and expired evidence block. Timestamps use the local server clock.

Before live use, add verified GitHub App installation ownership, OAuth and membership authorization, permission reconciliation and current-head queries, durable dispatch and lease recovery, authenticated per-job evidence tied to artifacts, isolated Cloudflare execution, external check publishing, retention, operational limits and recovery tests. Replace the local key map and fixture registration endpoint. Validate D1 transaction semantics remotely. No email, billing, production deployment or frontend changes are included. The broader 44-case acceptance suite remains an independent release requirement.
