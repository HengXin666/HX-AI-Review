import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { checkMigrations, parseMigration, planMigrations, readMigrations } from "../scripts/migrations.ts";

const REPO = readMigrations(join(import.meta.dirname, "..", "migrations"));

test("every migration in the repository follows expand/contract", () => {
    assert.deepEqual(checkMigrations(REPO), []);
});

test("the published destructive migrations are detected and only pass as pre-rule history", () => {
    const destructive = REPO.filter((migration) => migration.contracts.length > 0).map((migration) => migration.name);
    assert.deepEqual(destructive, ["0003_rounds_prompts.sql", "0010_installation_columns.sql"]);
    const renumbered = REPO.filter((migration) => migration.contracts.length > 0).map((migration) => ({
        ...migration,
        name: `9${migration.name.slice(1)}`,
        number: 9000 + migration.number,
    }));
    assert.equal(checkMigrations([...REPO, ...renumbered]).length, 2);
});

test("a drop without contract-of is refused, wherever the statement wraps", () => {
    const drop = parseMigration("0017_drop_note.sql", "ALTER TABLE runs\n    DROP COLUMN note;\n");
    assert.deepEqual(drop.contracts, [{ kind: "drop-column", table: "runs", line: 1 }]);
    const [problem] = checkMigrations([...REPO, drop]);
    assert.match(problem, /0017_drop_note\.sql: line 1 drop-column runs/);

    const renames = parseMigration(
        "0017_renames.sql",
        "ALTER TABLE runs RENAME COLUMN a TO b;\nALTER TABLE runs RENAME TO jobs;\nDROP TABLE IF EXISTS `old`;\n",
    );
    assert.deepEqual(
        renames.contracts.map((op) => `${op.kind} ${op.table}`),
        ["rename-column runs", "rename-table jobs", "drop-table old"],
    );
    assert.equal(checkMigrations([...REPO, renames]).length, 1);
});

test("comments and additive statements are not contract operations", () => {
    const expand = parseMigration(
        "0017_add.sql",
        "-- DROP TABLE runs; is what 0018 will do\nALTER TABLE runs ADD COLUMN note TEXT NOT NULL DEFAULT '';\n" +
            "CREATE TABLE IF NOT EXISTS notes (id TEXT PRIMARY KEY);\nDROP INDEX IF EXISTS runs_note;\n",
    );
    assert.deepEqual(expand.contracts, []);
});

test("contract-of must name an earlier migration that exists", () => {
    const sql = "-- contract-of: %s\nALTER TABLE runs DROP COLUMN note;\n";
    const ok = parseMigration("0018_drop_note.sql", sql.replace("%s", "0017"));
    const expand = parseMigration("0017_add_note.sql", "ALTER TABLE runs ADD COLUMN note TEXT;\n");
    assert.equal(ok.contractOf, 17);
    assert.deepEqual(checkMigrations([...REPO, expand, ok]), []);
    const forward = parseMigration("0018_drop_note.sql", sql.replace("%s", "0019"));
    assert.match(checkMigrations([...REPO, expand, forward])[0], /must name an earlier migration/);
});

test("lossless-rebuild covers only the drop and rename of the rebuilt table", () => {
    const rebuild = [
        "-- lossless-rebuild: findings",
        "CREATE TABLE findings_next (id TEXT PRIMARY KEY);",
        "INSERT INTO findings_next SELECT id FROM findings;",
        "DROP TABLE findings;",
        "ALTER TABLE findings_next RENAME TO findings;",
    ].join("\n");
    assert.deepEqual(checkMigrations([...REPO, parseMigration("0017_widen.sql", rebuild)]), []);
    const sneaky = parseMigration("0017_widen.sql", `${rebuild}\nALTER TABLE runs DROP COLUMN note;`);
    assert.match(checkMigrations([...REPO, sneaky])[0], /drop-column runs/);
    const half = parseMigration("0017_widen.sql", "-- lossless-rebuild: findings\nDROP TABLE findings;");
    assert.match(checkMigrations([...REPO, half]).join("\n"), /needs both DROP TABLE findings and a RENAME TO/);
});

test("a database newer than the code is refused", () => {
    const applied = [...REPO.map((migration) => migration.name), "0099_from_a_newer_commit.sql"];
    const plan = planMigrations(REPO, applied);
    assert.deepEqual(plan.unknown, ["0099_from_a_newer_commit.sql"]);
    assert.match(plan.problems[0], /newer than the code/);
});

test("an expand and its contract never ship in the same deploy", () => {
    const expand = parseMigration("0017_add_note.sql", "ALTER TABLE runs ADD COLUMN note TEXT;\n");
    const contract = parseMigration("0018_drop_old.sql", "-- contract-of: 0017\nALTER TABLE runs DROP COLUMN old;\n");
    const repo = [...REPO, expand, contract];
    const released = REPO.map((migration) => migration.name);
    assert.match(planMigrations(repo, released).problems.join("\n"), /0018_drop_old\.sql contracts 0017/);
    const next = planMigrations(repo, [...released, expand.name]);
    assert.deepEqual(next.problems, []);
    assert.deepEqual(
        next.pending.map((migration) => migration.name),
        ["0018_drop_old.sql"],
    );
});
