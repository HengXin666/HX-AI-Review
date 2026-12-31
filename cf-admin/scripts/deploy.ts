// One-click Cloudflare deploy used by .github/workflows/deploy-cf.yml (and runnable locally with the same env).
// Idempotent: creates D1 and R2 when missing, applies migrations, then builds the overview SPA and ships it
// inside the Worker as static assets, so one Worker serves both the admin page and the API on one hostname.
// Lossless: every precondition (applied migrations, a Time Travel bookmark, the live Worker version) is read before
// anything changes, and a Worker that fails to deploy or to answer /healthz is rolled back to the version it replaced.
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type Migration, planMigrations, readMigrations } from "./migrations.ts";

const PACKAGE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const GENERATED_DIR = join(PACKAGE_DIR, ".deploy");
const PAGES_DIR = join(PACKAGE_DIR, "pages");
/** Where the overview SPA is built; the Worker serves it as static assets, so no Pages project is needed. */
const ASSETS_DIR = join(GENERATED_DIR, "assets");
const COMPATIBILITY_DATE = "2026-10-01";
const MIGRATIONS_DIR = join(PACKAGE_DIR, "migrations");
const RULE_BACKFILL = join(MIGRATIONS_DIR, "0004_rule_results.sql");
const SMOKE_ATTEMPTS = 5;
const SMOKE_DELAY_MS = 3000;
const TARGETS = ["all", "migrations", "worker"] as const;
/** Durable Object binding for the live channel; must match worker/realtime (REALTIME_BINDING, RealtimeHub). */
export const REALTIME_BINDING = "REALTIME";
export const REALTIME_CLASS = "RealtimeHub";
/**
 * Durable Object migrations, append-only like D1 migrations: a published tag is never edited or removed,
 * a new class or rename gets a new tag. v1 creates the SQLite-backed RealtimeHub.
 */
export const DO_MIGRATIONS: readonly { tag: string; newSqliteClasses: readonly string[] }[] = [
    { tag: "v1", newSqliteClasses: [REALTIME_CLASS] },
];

type Target = (typeof TARGETS)[number];

export type Settings = {
    target: Target;
    worker: string;
    database: string;
    bucket: string;
    overviewDomain: string;
    overviewUrl: string;
    accessAud: string;
    accessTeamDomain: string;
    providerKeyName: string;
    providerKeyValue: string;
    deploySha: string;
    deployRunUrl: string;
    adminUser: string;
    adminPassword: string;
};

function env(name: string, fallback = ""): string {
    return process.env[name]?.trim() || fallback;
}

export function settings(): Settings {
    const target = env("HX_DEPLOY_TARGET", "all") as Target;
    if (!TARGETS.includes(target)) {
        throw new Error(`HX_DEPLOY_TARGET must be one of ${TARGETS.join(", ")}`);
    }
    for (const required of ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"]) {
        if (!env(required)) {
            throw new Error(`${required} is required (repository secret)`);
        }
    }
    const providerKeyName = env("HX_PROVIDER_KEY_NAME");
    if (providerKeyName && !env("HX_PROVIDER_KEY_VALUE")) {
        throw new Error("provider-key-name is set but the HX_PROVIDER_API_KEY secret is empty");
    }
    if (providerKeyName && target !== "all" && target !== "worker") {
        throw new Error("provider-key-name only applies when target is all or worker");
    }
    return {
        target,
        worker: env("HX_WORKER_NAME", "hx-context-review"),
        database: env("HX_D1_NAME", "hx-context-review"),
        bucket: env("HX_R2_BUCKET", "hx-context-review"),
        overviewDomain: env("HX_OVERVIEW_DOMAIN"),
        overviewUrl: env("HX_OVERVIEW_URL"),
        accessAud: env("HX_ACCESS_AUD"),
        accessTeamDomain: env("HX_ACCESS_TEAM_DOMAIN"),
        providerKeyName,
        providerKeyValue: env("HX_PROVIDER_KEY_VALUE"),
        deploySha: env("DEPLOY_SHA", env("GITHUB_SHA")),
        deployRunUrl: env("DEPLOY_RUN_URL"),
        adminUser: env("HX_ADMIN_USER", "admin"),
        adminPassword: env("HX_ADMIN_PASSWORD", "hx-context-review"),
    };
}

/** Everything deploy() does to the outside world, so tests can script Cloudflare without credentials. */
export type Io = {
    wrangler(args: string[], options?: { input?: string; quiet?: boolean }): string;
    buildAssets(): void;
    fetch: typeof fetch;
    sleep(ms: number): Promise<void>;
};

function wrangler(args: string[], options: { input?: string; quiet?: boolean } = {}): string {
    process.stdout.write(`$ wrangler ${args.join(" ")}\n`);
    const output = execFileSync("pnpm", ["exec", "wrangler", ...args], {
        cwd: PACKAGE_DIR,
        encoding: "utf8",
        input: options.input,
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "true" },
    });
    if (!options.quiet) {
        process.stdout.write(output);
    }
    return output;
}

const realIo: Io = {
    wrangler,
    buildAssets: () => {
        // The SPA is built into the assets directory the Worker config points at, so one deploy ships both.
        execFileSync("pnpm", ["exec", "vite", "build", "--outDir", ASSETS_DIR, "--emptyOutDir"], {
            cwd: PAGES_DIR,
            stdio: "inherit",
        });
    },
    fetch: (input, init) => fetch(input, init),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

function errorText(error: unknown): string {
    const stderr = (error as { stderr?: unknown }).stderr;
    return [typeof stderr === "string" ? stderr : "", error instanceof Error ? error.message : String(error)].join(
        "\n",
    );
}

function firstLine(error: unknown): string {
    const text = errorText(error);
    return text.split("\n").find((line) => line.trim()) ?? text;
}

function tryWrangler(io: Io, args: string[]): boolean {
    try {
        io.wrangler(args);
        return true;
    } catch (error) {
        process.stdout.write(`(ignored) ${firstLine(error)}\n`);
        return false;
    }
}

/** Wrangler prints the JSON after any warnings, so parse from the first bracket. */
function jsonOutput<T>(output: string): T {
    const start = output.search(/[[{]/);
    if (start < 0) {
        throw new Error(`wrangler printed no JSON: ${output.slice(0, 200)}`);
    }
    return JSON.parse(output.slice(start)) as T;
}

function ensureDatabase(io: Io, name: string): string {
    const find = (): string | undefined => {
        const list = jsonOutput<{ name: string; uuid: string }[]>(
            io.wrangler(["d1", "list", "--json"], { quiet: true }),
        );
        return list.find((item) => item.name === name)?.uuid;
    };
    const existing = find();
    if (existing) {
        return existing;
    }
    io.wrangler(["d1", "create", name]);
    const created = find();
    if (!created) {
        throw new Error(`D1 database ${name} was not found after creation`);
    }
    return created;
}

/** Names wrangler recorded in d1_migrations; a database that never ran a migration has no such table yet. */
export function appliedMigrations(io: Io, database: string, config: string): string[] {
    let output: string;
    try {
        output = io.wrangler(
            [
                "d1",
                "execute",
                database,
                "--remote",
                "--config",
                config,
                "--json",
                "--command",
                "SELECT name FROM d1_migrations ORDER BY id",
            ],
            { quiet: true },
        );
    } catch (error) {
        if (/no such table: d1_migrations/.test(errorText(error))) {
            return [];
        }
        throw error;
    }
    return jsonOutput<{ results?: { name: string }[] }[]>(output).flatMap((batch) =>
        (batch.results ?? []).map((row) => row.name),
    );
}

/** The point to restore D1 to if a migration has to be undone; deploy() does not migrate without one. */
export function timeTravelBookmark(io: Io, database: string, config: string): string {
    const info = jsonOutput<{ bookmark?: string }>(
        io.wrangler(["d1", "time-travel", "info", database, "--json", "--config", config], { quiet: true }),
    );
    if (!info.bookmark) {
        throw new Error(`wrangler d1 time-travel info returned no bookmark for ${database}`);
    }
    return info.bookmark;
}

/** The version serving all traffic, or undefined for a Worker that has never been deployed. */
export function liveVersion(io: Io, config: string): string | undefined {
    let output: string;
    try {
        output = io.wrangler(["deployments", "status", "--json", "--config", config], { quiet: true });
    } catch (error) {
        if (/has no deployments|does not exist|not found/i.test(errorText(error))) {
            return undefined;
        }
        throw error;
    }
    const status = jsonOutput<{ versions?: { version_id: string; percentage: number }[] }>(output);
    const versions = [...(status.versions ?? [])].sort((a, b) => b.percentage - a.percentage);
    return versions[0]?.version_id;
}

/** /healthz must answer {status:"ok"}; the first attempts may still reach the old version while it propagates. */
export async function smoke(io: Io, baseUrl: string): Promise<string | undefined> {
    let last = "";
    for (let attempt = 1; attempt <= SMOKE_ATTEMPTS; attempt += 1) {
        try {
            const response = await io.fetch(new URL("/healthz", baseUrl).toString());
            const body = (await response.json().catch(() => ({}))) as { status?: string };
            if (response.ok && body.status === "ok") {
                return undefined;
            }
            last = `HTTP ${response.status} ${JSON.stringify(body).slice(0, 120)}`;
        } catch (error) {
            last = firstLine(error);
        }
        if (attempt < SMOKE_ATTEMPTS) {
            await io.sleep(SMOKE_DELAY_MS);
        }
    }
    return `/healthz at ${baseUrl} failed ${SMOKE_ATTEMPTS} times: ${last}`;
}

type Zone = { id: string; name: string };

/** Zone that owns the custom hostname, so the Worker route can be registered on it. */
export async function findZone(hostname: string): Promise<Zone | undefined> {
    const labels = hostname.split(".");
    for (let index = 1; index < labels.length - 1; index += 1) {
        const name = labels.slice(index).join(".");
        const url = `https://api.cloudflare.com/client/v4/zones?name=${encodeURIComponent(name)}`;
        const response = await fetch(url, { headers: { authorization: `Bearer ${env("CLOUDFLARE_API_TOKEN")}` } });
        if (!response.ok) {
            throw new Error(`Zone lookup failed for ${name}: ${response.status}`);
        }
        const body = (await response.json()) as { result?: Zone[] };
        const zone = body.result?.[0];
        if (zone) {
            return zone;
        }
    }
    return undefined;
}

/**
 * Route HX_OVERVIEW_DOMAIN to the Worker with a zone route. A Worker route does not need DNS:Edit: the hostname
 * only needs an existing proxied DNS record (a proxied A/CNAME at the placeholder IP), which is what a
 * "preferred IP" setup already has. Idempotent: an existing route with the same script is reused.
 */
export async function ensureWorkerRoute(zoneId: string, hostname: string, worker: string): Promise<string> {
    const pattern = `${hostname}/*`;
    const base = `https://api.cloudflare.com/client/v4/zones/${zoneId}/workers/routes`;
    const headers = {
        authorization: `Bearer ${env("CLOUDFLARE_API_TOKEN")}`,
        "content-type": "application/json",
    };
    const list = await fetch(base, { headers });
    if (!list.ok) {
        throw new Error(`Worker route lookup failed for ${hostname}: ${list.status}`);
    }
    const routes = (await list.json()) as { result?: { pattern: string; script: string }[] };
    const existing = routes.result?.find((route) => route.pattern === pattern);
    if (existing?.script === worker) {
        return "reused";
    }
    const response = await fetch(base, {
        method: "POST",
        headers,
        body: JSON.stringify({ pattern, script: worker }),
    });
    if (!response.ok) {
        const detail = await response.text();
        throw new Error(`routing ${hostname} to ${worker} failed: ${response.status} ${detail.slice(0, 300)}`);
    }
    return "created";
}

function toml(value: string): string {
    return JSON.stringify(value);
}

/** The [[durable_objects.bindings]] and [[migrations]] blocks of the generated config. */
export function durableObjectLines(): string[] {
    const lines = [
        "[[durable_objects.bindings]]",
        `name = ${toml(REALTIME_BINDING)}`,
        `class_name = ${toml(REALTIME_CLASS)}`,
        "",
    ];
    for (const migration of DO_MIGRATIONS) {
        lines.push(
            "[[migrations]]",
            `tag = ${toml(migration.tag)}`,
            `new_sqlite_classes = [${migration.newSqliteClasses.map(toml).join(", ")}]`,
            "",
        );
    }
    return lines;
}

/** Generated config with real ids and deploy metadata; the committed wrangler.toml stays a template. */
export function writeWorkerConfig(s: Settings, databaseId: string): string {
    mkdirSync(GENERATED_DIR, { recursive: true });
    const file = join(GENERATED_DIR, "wrangler.toml");
    const vars: Record<string, string> = {
        OVERVIEW_URL: s.overviewUrl,
        ACCESS_AUD: s.accessAud,
        ACCESS_TEAM_DOMAIN: s.accessTeamDomain,
        DEPLOY_SHA: s.deploySha,
        DEPLOYED_AT: new Date().toISOString(),
        DEPLOY_RUN_URL: s.deployRunUrl,
        ADMIN_USER: s.adminUser,
        ADMIN_PASSWORD: s.adminPassword,
    };
    const lines = [
        `name = ${toml(s.worker)}`,
        `main = "../worker/index.ts"`,
        `compatibility_date = ${toml(COMPATIBILITY_DATE)}`,
        `workers_dev = true`,
        "",
        "[assets]",
        `directory = ${toml(ASSETS_DIR)}`,
        `binding = "ASSETS"`,
        `not_found_handling = "single-page-application"`,
        `run_worker_first = true`,
        "",
        "[vars]",
        ...Object.entries(vars).map(([key, value]) => `${key} = ${toml(value)}`),
        "",
        "[[d1_databases]]",
        `binding = "DB"`,
        `database_name = ${toml(s.database)}`,
        `database_id = ${toml(databaseId)}`,
        `migrations_dir = "../migrations"`,
        "",
        "[[r2_buckets]]",
        `binding = "BLOBS"`,
        `bucket_name = ${toml(s.bucket)}`,
        "",
        ...durableObjectLines(),
    ];
    writeFileSync(file, lines.join("\n"));
    return file;
}

function summary(lines: string[]): void {
    const text = lines.join("\n") + "\n";
    process.stdout.write(text);
    const file = process.env.GITHUB_STEP_SUMMARY;
    if (file) {
        appendFileSync(file, text);
    }
}

/** Roll the Worker back to `previous` unless it is already the live version. Never throws: it reports. */
function rollback(io: Io, config: string, previous: string, reason: string, report: string[]): void {
    try {
        if (liveVersion(io, config) === previous) {
            report.push(`- rollback: not needed, ${previous} is still the live version`);
            return;
        }
    } catch (error) {
        report.push(`- rollback: could not read the live version (${firstLine(error)}), rolling back anyway`);
    }
    try {
        io.wrangler(["rollback", previous, "--config", config, "--message", reason.slice(0, 120), "--yes"]);
        report.push(`- rollback: Worker is back on ${previous}`);
    } catch (error) {
        report.push(
            `- rollback FAILED (${firstLine(error)}). Run: wrangler rollback ${previous} --name <worker> --yes`,
        );
    }
}

/**
 * The deploy as an ordered state machine. Phases that only read (database, plan, bookmark, live version) all run
 * before the first write, so a refused or failed precondition leaves production untouched. `report` collects the
 * run summary and is also complete when this throws.
 */
export async function deploy(s: Settings, io: Io, repo: readonly Migration[], report: string[]): Promise<void> {
    const all = s.target === "all";
    const worker = all || s.target === "worker";

    const databaseId = ensureDatabase(io, s.database);
    const config = writeWorkerConfig(s, databaseId);
    report.push(`- D1: ${s.database} (${databaseId})`);

    const plan = planMigrations(repo, appliedMigrations(io, s.database, config));
    if (plan.problems.length > 0) {
        report.push("- refused before any change:", ...plan.problems.map((problem) => `    - ${problem}`));
        throw new Error(`deploy refused: ${plan.problems[0]}`);
    }
    let bookmark: string | undefined;
    if (plan.pending.length > 0) {
        bookmark = timeTravelBookmark(io, s.database, config);
        report.push(
            `- D1 bookmark before migrating: ${bookmark}`,
            `    - undo the migrations: wrangler d1 time-travel restore ${s.database} --bookmark=${bookmark}`,
            "    - restoring also drops every write made after the bookmark; prefer a forward fix migration",
        );
    }
    const previous = worker ? liveVersion(io, config) : undefined;

    if (plan.pending.length > 0) {
        try {
            io.wrangler(["d1", "migrations", "apply", s.database, "--remote", "--config", config]);
        } catch (error) {
            report.push(`- migrations FAILED: ${firstLine(error)}. The Worker was not deployed.`);
            throw error;
        }
        report.push(`- migrations: applied ${plan.pending.map((migration) => migration.name).join(", ")}`);
    } else {
        report.push("- migrations: none pending");
    }
    // Migrations go first: they only expand (the contract rules in scripts/migrations.ts), so the old Worker keeps
    // serving on the new schema, and the new Worker never queries a column that does not exist yet. The same
    // property is what makes rolling the Worker back below safe without restoring D1.
    if (!worker) {
        return;
    }
    tryWrangler(io, ["r2", "bucket", "create", s.bucket]);
    io.buildAssets();
    report.push("- overview assets: built into the Worker");

    let failure: string | undefined;
    let url: string | undefined;
    try {
        const out = io.wrangler(["deploy", "--config", config]);
        url = /https:\/\/[\w.-]+\.workers\.dev/.exec(out)?.[0];
        report.push(`- Worker: ${s.worker} at ${url ?? "(see wrangler output)"} (use as HX_CTX_ENDPOINT)`);
    } catch (error) {
        failure = `wrangler deploy failed: ${firstLine(error)}`;
    }
    const smokeUrl = url ?? s.overviewUrl;
    if (!failure && smokeUrl) {
        failure = await smoke(io, smokeUrl);
        if (!failure) {
            report.push(`- smoke: ${smokeUrl}/healthz ok`);
        }
    } else if (!failure) {
        report.push("- smoke: skipped, no workers.dev URL in the deploy output and HX_OVERVIEW_URL is empty");
    }
    if (failure) {
        report.push(`- FAILED: ${failure}`);
        if (previous) {
            rollback(io, config, previous, `deploy-cf ${s.deploySha || "local"}: ${failure}`, report);
        } else {
            report.push("- rollback: no earlier Worker version exists");
        }
        throw new Error(failure);
    }

    io.wrangler(["d1", "execute", s.database, "--remote", "--config", config, "--file", RULE_BACKFILL]);
    report.push("- rule_results: backfill replayed after the Worker rollout");
    if (s.providerKeyName) {
        io.wrangler(["secret", "put", s.providerKeyName, "--config", config], { input: s.providerKeyValue });
        report.push(`- secret ${s.providerKeyName}: updated`);
    }
    if (s.overviewDomain) {
        const zone = await findZone(s.overviewDomain);
        if (!zone) {
            throw new Error(`no Cloudflare zone found for ${s.overviewDomain}: add the domain to this account first`);
        }
        const route = await ensureWorkerRoute(zone.id, s.overviewDomain, s.worker);
        report.push(`- Worker route: ${s.overviewDomain}/* (zone ${zone.name}, ${route})`);
        if (!s.overviewUrl) {
            report.push(`- OVERVIEW_URL is empty: set HX_OVERVIEW_URL=https://${s.overviewDomain} and redeploy.`);
        }
    }
}

async function main(): Promise<void> {
    const s = settings();
    const report = ["## hx-context-review deploy", "", `- target: ${s.target}`, `- commit: ${s.deploySha || "local"}`];
    try {
        await deploy(s, realIo, readMigrations(MIGRATIONS_DIR), report);
    } finally {
        if (!s.accessAud || !s.accessTeamDomain) {
            report.push(
                "",
                "Access is not configured. Password login still works when ADMIN_USER and ADMIN_PASSWORD are set " +
                    "(defaults admin / hx-context-review, override with HX_ADMIN_USER and HX_ADMIN_PASSWORD).",
            );
        }
        summary(report);
    }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
    main().catch((error: unknown) => {
        process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
        process.exit(1);
    });
}
