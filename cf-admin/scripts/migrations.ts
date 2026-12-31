// D1 migrations follow expand/contract so the Worker that is live during and after a deploy, and the one a rollback
// brings back, always runs on a schema it understands. This file holds the pure rules; scripts/deploy.ts applies
// them to the live database and test/migrations.test.ts applies them to every file in migrations/.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

/**
 * 0001-0016 shipped before these rules. 0003 rebuilt findings and 0010 dropped retired tables and columns in the
 * same release that stopped using them; they are applied everywhere and published migrations are never edited.
 */
export const LAST_UNGUARDED = 16;

export type ContractOp = {
    kind: "drop-table" | "drop-column" | "rename-table" | "rename-column";
    table: string;
    line: number;
};

export type Migration = {
    name: string;
    number: number;
    contracts: ContractOp[];
    /** `-- contract-of: NNNN`: the expand migration whose release made these drops safe. */
    contractOf?: number;
    /** `-- lossless-rebuild: <table>`: tables rebuilt by copy, drop and rename to widen a CHECK. */
    rebuilds: string[];
};

const NAME = /^(\d{4})_[a-z0-9_]+\.sql$/;
const IDENT = String.raw`["\x60\[]?(\w+)["\x60\]]?`;
const OPS: { kind: ContractOp["kind"]; pattern: RegExp }[] = [
    { kind: "drop-table", pattern: new RegExp(String.raw`^\s*DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?${IDENT}`, "i") },
    {
        kind: "drop-column",
        pattern: new RegExp(String.raw`^\s*ALTER\s+TABLE\s+${IDENT}\s+DROP\s+(?:COLUMN\s+)?(?!CONSTRAINT)`, "i"),
    },
    { kind: "rename-column", pattern: new RegExp(String.raw`^\s*ALTER\s+TABLE\s+${IDENT}\s+RENAME\s+COLUMN\b`, "i") },
    {
        kind: "rename-table",
        pattern: new RegExp(String.raw`^\s*ALTER\s+TABLE\s+${IDENT}\s+RENAME\s+TO\s+${IDENT}`, "i"),
    },
];

function addContract(migration: Migration, statement: string, line: number): void {
    for (const op of OPS) {
        const found = op.pattern.exec(statement);
        if (found) {
            // A rename-table names the new table second; that is the table the rebuild produces.
            const table = op.kind === "rename-table" ? found[2] : found[1];
            migration.contracts.push({ kind: op.kind, table, line });
            return;
        }
    }
}

export function parseMigration(name: string, sql: string): Migration {
    const match = NAME.exec(name);
    if (!match) {
        throw new Error(`${name}: migration files are named NNNN_snake_case.sql`);
    }
    const migration: Migration = { name, number: Number(match[1]), contracts: [], rebuilds: [] };
    const lines = sql.split("\n");
    let statement = "";
    let start = 0;
    lines.forEach((text, index) => {
        const contractOf = /^\s*--\s*contract-of:\s*(\d{4})\s*$/i.exec(text);
        if (contractOf) {
            migration.contractOf = Number(contractOf[1]);
        }
        const rebuild = /^\s*--\s*lossless-rebuild:\s*(\w+)\s*$/i.exec(text);
        if (rebuild) {
            migration.rebuilds.push(rebuild[1]);
        }
        // Statements can span lines, so ops are matched per statement with comments stripped.
        const parts = text.replace(/--.*$/, "").split(";");
        for (const [offset, part] of parts.entries()) {
            if (!statement.trim()) {
                start = index + 1;
            }
            statement += ` ${part}`;
            if (offset < parts.length - 1) {
                addContract(migration, statement.replace(/\s+/g, " ").trim(), start);
                statement = "";
            }
        }
    });
    addContract(migration, statement.replace(/\s+/g, " ").trim(), start);
    return migration;
}

/** Contract operations a `lossless-rebuild` annotation does not cover. */
function uncovered(migration: Migration): ContractOp[] {
    return migration.contracts.filter((op) => {
        if (!migration.rebuilds.includes(op.table)) {
            return true;
        }
        // Only the drop of the old table and the rename of its copy onto the same name are part of a rebuild.
        return op.kind !== "drop-table" && op.kind !== "rename-table";
    });
}

/** Rule violations in the repository's migrations; empty means every file follows expand/contract. */
export function checkMigrations(migrations: readonly Migration[]): string[] {
    const problems: string[] = [];
    const numbers = new Set<number>();
    for (const migration of migrations) {
        if (numbers.has(migration.number)) {
            problems.push(`${migration.name}: number ${migration.number} is used twice`);
        }
        numbers.add(migration.number);
    }
    for (const migration of migrations) {
        if (migration.number <= LAST_UNGUARDED) {
            continue;
        }
        for (const table of migration.rebuilds) {
            const kinds = migration.contracts.filter((op) => op.table === table).map((op) => op.kind);
            if (!kinds.includes("drop-table") || !kinds.includes("rename-table")) {
                problems.push(
                    `${migration.name}: lossless-rebuild: ${table} needs both DROP TABLE ${table} and a RENAME TO ${table}`,
                );
            }
        }
        const left = uncovered(migration);
        if (left.length === 0) {
            continue;
        }
        if (migration.contractOf === undefined) {
            const where = left.map((op) => `line ${op.line} ${op.kind} ${op.table}`).join(", ");
            problems.push(
                `${migration.name}: ${where} removes or renames schema the live Worker may still read. Ship the ` +
                    `expand migration and the code that stops using it first, then add "-- contract-of: NNNN" here`,
            );
            continue;
        }
        if (migration.contractOf >= migration.number || !numbers.has(migration.contractOf)) {
            problems.push(`${migration.name}: contract-of ${migration.contractOf} must name an earlier migration`);
        }
    }
    return problems;
}

export type MigrationPlan = {
    pending: Migration[];
    /** Applied in D1 but absent from this commit: the database is newer than the code being deployed. */
    unknown: string[];
    problems: string[];
};

/**
 * What a deploy would apply, and why it must not. A contract shipping in the same deploy as its expand means no
 * release ever ran the expand with old code still live, so the deploy is refused and the contract waits.
 */
export function planMigrations(repo: readonly Migration[], applied: readonly string[]): MigrationPlan {
    const names = new Set(repo.map((migration) => migration.name));
    const done = new Set(applied);
    const pending = repo.filter((migration) => !done.has(migration.name));
    const unknown = applied.filter((name) => !names.has(name));
    const problems = checkMigrations(repo);
    if (unknown.length > 0) {
        problems.push(
            `D1 has migrations this commit does not know (${unknown.join(", ")}): it is newer than the code. ` +
                "Deploy a commit that contains them, or roll the Worker back with wrangler rollback instead",
        );
    }
    const pendingNumbers = new Set(pending.map((migration) => migration.number));
    for (const migration of pending) {
        if (migration.contractOf !== undefined && pendingNumbers.has(migration.contractOf)) {
            problems.push(
                `${migration.name} contracts ${String(migration.contractOf).padStart(4, "0")}, which is also ` +
                    "pending: deploy the expand first and the contract in a later release",
            );
        }
    }
    return { pending, unknown, problems };
}

export function readMigrations(dir: string): Migration[] {
    return readdirSync(dir)
        .filter((name) => name.endsWith(".sql"))
        .sort()
        .map((name) => parseMigration(name, readFileSync(join(dir, name), "utf8")));
}
