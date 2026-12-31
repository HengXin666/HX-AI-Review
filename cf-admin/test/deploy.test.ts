import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { type Io, type Settings, deploy, ensureWorkerRoute, findZone } from "../scripts/deploy.ts";
import { type Migration, parseMigration, readMigrations } from "../scripts/migrations.ts";

type Call = { url: string; method: string; body?: unknown };

/** Swap the global fetch for one scripted handler and restore it afterwards. */
function withFetch(handler: (call: Call) => Response | Promise<Response>, run: () => Promise<void>): Promise<void> {
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const call: Call = { url: String(input), method: init?.method ?? "GET" };
        if (typeof init?.body === "string") {
            call.body = JSON.parse(init.body);
        }
        return handler(call);
    }) as typeof fetch;
    return run().finally(() => {
        globalThis.fetch = original;
    });
}

function json(result: unknown, status = 200): Response {
    return new Response(JSON.stringify({ result }), { status, headers: { "content-type": "application/json" } });
}

process.env.CLOUDFLARE_API_TOKEN = "test-token";
process.env.CLOUDFLARE_ACCOUNT_ID = "account-id";

test("the zone is resolved by walking the hostname up to the first owned zone", async () => {
    const seen: string[] = [];
    await withFetch(
        (call) => {
            seen.push(call.url);
            const name = new URL(call.url).searchParams.get("name");
            return json(name === "woa.qzz.io" ? [{ id: "zone-1", name: "woa.qzz.io" }] : []);
        },
        async () => {
            const zone = await findZone("cr.woa.qzz.io");
            assert.deepEqual(zone, { id: "zone-1", name: "woa.qzz.io" });
        },
    );
    assert.deepEqual(
        seen.map((url) => new URL(url).searchParams.get("name")),
        ["woa.qzz.io"],
    );
});

test("a hostname with no owned zone is undefined, not an exception", async () => {
    await withFetch(
        () => json([]),
        async () => {
            assert.equal(await findZone("cr.example.com"), undefined);
        },
    );
});

test("an existing route to the same Worker is reused instead of duplicated", async () => {
    const posts: unknown[] = [];
    await withFetch(
        (call) => {
            if (call.method === "POST") {
                posts.push(call.body);
                return json({});
            }
            return json([{ pattern: "cr.woa.qzz.io/*", script: "hx-context-review" }]);
        },
        async () => {
            assert.equal(await ensureWorkerRoute("zone-1", "cr.woa.qzz.io", "hx-context-review"), "reused");
        },
    );
    assert.deepEqual(posts, []);
});

test("a missing route is created and reported", async () => {
    const bodies: unknown[] = [];
    await withFetch(
        (call) => {
            if (call.method === "POST") {
                bodies.push(call.body);
                return json({});
            }
            return json([]);
        },
        async () => {
            assert.equal(await ensureWorkerRoute("zone-1", "cr.woa.qzz.io", "hx-context-review"), "created");
        },
    );
    assert.deepEqual(bodies, [{ pattern: "cr.woa.qzz.io/*", script: "hx-context-review" }]);
});

test("a route pointing at another Worker is replaced, not silently kept", async () => {
    const bodies: unknown[] = [];
    await withFetch(
        (call) => {
            if (call.method === "POST") {
                bodies.push(call.body);
                return json({});
            }
            return json([{ pattern: "cr.woa.qzz.io/*", script: "some-other-worker" }]);
        },
        async () => {
            assert.equal(await ensureWorkerRoute("zone-1", "cr.woa.qzz.io", "hx-context-review"), "created");
        },
    );
    assert.deepEqual(bodies, [{ pattern: "cr.woa.qzz.io/*", script: "hx-context-review" }]);
});

// deploy() against a scripted Cloudflare account: D1 with its d1_migrations table, Time Travel, and Worker versions.
const RELEASED = readMigrations(join(import.meta.dirname, "..", "migrations"));
const EXPAND = parseMigration("0017_add_note.sql", "ALTER TABLE runs ADD COLUMN note TEXT NOT NULL DEFAULT '';\n");
const NEXT = [...RELEASED, EXPAND];

const SETTINGS: Settings = {
    target: "all",
    worker: "hx-context-review",
    database: "hx-context-review",
    bucket: "hx-context-review",
    overviewDomain: "",
    overviewUrl: "",
    accessAud: "",
    accessTeamDomain: "",
    providerKeyName: "",
    providerKeyValue: "",
    deploySha: "abc123",
    deployRunUrl: "",
    adminUser: "admin",
    adminPassword: "pw",
};

class FakeCloudflare {
    applied: string[] | undefined = RELEASED.map((migration) => migration.name);
    live: string | undefined = "v-old";
    log: string[] = [];
    fail = new Set<"bookmark" | "migrate" | "deploy" | "health">();
    private deploys = 0;

    io(): Io {
        return {
            wrangler: (args) => this.wrangler(args),
            buildAssets: () => {
                this.log.push("build");
            },
            fetch: (async () =>
                this.fail.has("health")
                    ? new Response("boom", { status: 500 })
                    : Response.json({ status: "ok" })) as typeof fetch,
            sleep: async () => {
                this.log.push("sleep");
            },
        };
    }

    private wrangler(args: string[]): string {
        const command = args.slice(0, 3).join(" ");
        if (command.startsWith("d1 list")) {
            return JSON.stringify([{ name: "hx-context-review", uuid: "db-1" }]);
        }
        if (command.startsWith("d1 execute") && args.includes("--command")) {
            if (!this.applied) {
                throw Object.assign(new Error("Command failed"), {
                    stderr: "no such table: d1_migrations: SQLITE_ERROR",
                });
            }
            return `warning first\n${JSON.stringify([{ results: this.applied.map((name) => ({ name })) }])}`;
        }
        const single = args[0] === "deploy" || args[0] === "rollback";
        this.log.push(command.startsWith("d1 execute") ? "backfill" : single ? args[0] : args.slice(0, 2).join(" "));
        if (command === "d1 time-travel info") {
            if (this.fail.has("bookmark")) {
                throw new Error("Time Travel is unavailable");
            }
            return JSON.stringify({ bookmark: "bm-1" });
        }
        if (command.startsWith("deployments status")) {
            if (!this.live) {
                throw Object.assign(new Error("Command failed"), { stderr: "The Worker x has no deployments." });
            }
            return JSON.stringify({ versions: [{ version_id: this.live, percentage: 100 }] });
        }
        if (command.startsWith("d1 migrations apply")) {
            if (this.fail.has("migrate")) {
                throw Object.assign(new Error("Command failed"), { stderr: "near DROP: syntax error" });
            }
            this.applied = NEXT.map((migration) => migration.name);
            return "";
        }
        if (args[0] === "deploy") {
            if (this.fail.has("deploy")) {
                throw Object.assign(new Error("Command failed"), { stderr: "Upload failed: script too large" });
            }
            this.deploys += 1;
            this.live = `v-new-${this.deploys}`;
            return "Deployed hx-context-review https://hx-context-review.acct.workers.dev";
        }
        if (args[0] === "rollback") {
            this.live = args[1];
            this.log.push(`to ${args[1]}`);
        }
        return "";
    }
}

async function run(cf: FakeCloudflare, repo: readonly Migration[], settings: Partial<Settings> = {}) {
    const report: string[] = [];
    let error: Error | undefined;
    try {
        await deploy({ ...SETTINGS, ...settings }, cf.io(), repo, report);
    } catch (caught) {
        error = caught as Error;
    }
    return { report: report.join("\n"), error };
}

test("upgrade, an older commit, then the upgrade again: one bookmark, one migration, D1 never rewound", async () => {
    const cf = new FakeCloudflare();
    const first = await run(cf, NEXT);
    assert.equal(first.error, undefined);
    assert.deepEqual(cf.log, [
        "d1 time-travel",
        "deployments status",
        "d1 migrations",
        "r2 bucket",
        "build",
        "deploy",
        "backfill",
    ]);
    assert.match(first.report, /wrangler d1 time-travel restore hx-context-review --bookmark=bm-1/);
    assert.match(first.report, /applied 0017_add_note\.sql/);

    cf.log = [];
    const older = await run(cf, RELEASED);
    assert.match(older.error?.message ?? "", /deploy refused: D1 has migrations this commit does not know/);
    assert.deepEqual(cf.log, [], "an older commit must not deploy over a newer schema");
    assert.equal(cf.live, "v-new-1");

    const again = await run(cf, NEXT);
    assert.equal(again.error, undefined);
    assert.deepEqual(cf.log, ["deployments status", "r2 bucket", "build", "deploy", "backfill"]);
    assert.match(again.report, /migrations: none pending/);
    assert.deepEqual(
        cf.applied,
        NEXT.map((migration) => migration.name),
    );
});

test("no bookmark, no migration: production is untouched", async () => {
    const cf = new FakeCloudflare();
    cf.fail.add("bookmark");
    const result = await run(cf, NEXT);
    assert.match(result.error?.message ?? "", /Time Travel is unavailable/);
    assert.deepEqual(cf.log, ["d1 time-travel"]);
    assert.deepEqual(
        cf.applied,
        RELEASED.map((migration) => migration.name),
    );
});

test("an expand and its contract pending together are refused before any change", async () => {
    const cf = new FakeCloudflare();
    const contract = parseMigration("0018_drop_old.sql", "-- contract-of: 0017\nALTER TABLE runs DROP COLUMN old;\n");
    const result = await run(cf, [...NEXT, contract]);
    assert.match(result.error?.message ?? "", /0018_drop_old\.sql contracts 0017/);
    assert.match(result.report, /refused before any change/);
    assert.deepEqual(cf.log, []);
});

test("a failed migration stops before the Worker and leaves the restore command in the summary", async () => {
    const cf = new FakeCloudflare();
    cf.fail.add("migrate");
    const result = await run(cf, NEXT);
    assert.ok(result.error);
    assert.deepEqual(cf.log, ["d1 time-travel", "deployments status", "d1 migrations"]);
    assert.match(result.report, /migrations FAILED: near DROP: syntax error/);
    assert.match(result.report, /--bookmark=bm-1/);
    assert.equal(cf.live, "v-old");
});

test("a failed wrangler deploy rolls back to the version that was live", async () => {
    const cf = new FakeCloudflare();
    cf.fail.add("deploy");
    const result = await run(cf, NEXT);
    assert.match(result.error?.message ?? "", /wrangler deploy failed: Upload failed/);
    assert.match(result.report, /rollback: not needed, v-old is still the live version/);
    assert.equal(cf.live, "v-old");
});

test("a Worker that fails /healthz is rolled back and the deploy fails", async () => {
    const cf = new FakeCloudflare();
    cf.fail.add("health");
    const result = await run(cf, RELEASED);
    assert.match(
        result.error?.message ?? "",
        /\/healthz at https:\/\/hx-context-review\.acct\.workers\.dev failed 5 times/,
    );
    assert.equal(cf.live, "v-old");
    assert.ok(cf.log.includes("to v-old"));
    assert.equal(cf.log.filter((entry) => entry === "sleep").length, 4);
    assert.ok(!cf.log.includes("backfill"), "nothing runs after a failed smoke test");
    assert.match(result.report, /rollback: Worker is back on v-old/);
});

test("the first deploy has nothing to roll back to and says so", async () => {
    const cf = new FakeCloudflare();
    cf.applied = undefined;
    cf.live = undefined;
    cf.fail.add("health");
    const result = await run(cf, RELEASED);
    assert.ok(result.error);
    assert.match(result.report, /D1 bookmark before migrating: bm-1/);
    assert.match(result.report, /rollback: no earlier Worker version exists/);
});

test("target=migrations migrates behind a bookmark and leaves the Worker alone", async () => {
    const cf = new FakeCloudflare();
    const result = await run(cf, NEXT, { target: "migrations" });
    assert.equal(result.error, undefined);
    assert.deepEqual(cf.log, ["d1 time-travel", "d1 migrations"]);
    assert.equal(cf.live, "v-old");
});
