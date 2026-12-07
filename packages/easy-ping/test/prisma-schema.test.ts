import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as NodeSqlite from "node:sqlite";
import mysql from "mysql2/promise";
import postgres from "postgres";
import { describe, expect, it } from "vitest";
import { digests } from "../src/plugins/digests";
import { coreSchema } from "../src/schema/declaration";
import { renderMysqlDdl } from "../src/schema/render-mysql";
import { renderPrismaSchema } from "../src/schema/render-prisma";
import { renderPostgresDdl } from "../src/schema/render-sql";
import { renderSqliteDdl } from "../src/schema/render-sqlite";
import { mysqlReachable, TEST_MYSQL_URL } from "./helpers/mysql";
import { postgresReachable, TEST_DATABASE_URL } from "./helpers/pg";
import { PRISMA_TEST_PLUGINS, prismaDir, prismaInitStatements, runPrisma } from "./helpers/prisma";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof NodeSqlite;

const schemas = [coreSchema, ...PRISMA_TEST_PLUGINS];
const hasPostgres = await postgresReachable();
const hasMysql = await mysqlReachable();

/**
 * `prisma migrate diff` from a database built with easy-ping's own DDL to the rendered models.
 * An empty diff means a Prisma user who migrates with the rendered models gets exactly the
 * columns, types, defaults, keys and indexes the adapter's SQL was written against.
 */
const diff = (provider: "postgresql" | "mysql" | "sqlite", url: string) =>
  runPrisma(
    provider,
    [
      "migrate",
      "diff",
      "--from-config-datasource",
      "--to-schema",
      join(prismaDir(provider), "schema.prisma"),
      "--script",
    ],
    url,
  );

const EMPTY = /This is an empty migration/;

describe("renderPrismaSchema", () => {
  it("prefixes models, maps snake_case columns and tables, and skips readOnly re-declarations", () => {
    const output = renderPrismaSchema({
      provider: "postgresql",
      plugins: [digests().schema ?? {}],
      prefix: "ep_",
    });

    expect(output).toContain("model EasyPingNotification {");
    expect(output).toContain('@@map("ep_notification")');
    expect(output).toContain('@map("user_id")');
    expect(output).not.toContain('@map("id")');
    expect(output).toContain('@@unique([userId, dedupeKey], map: "ep_notification_dedupe_idx")');
    expect(output).toContain("@@id([userId, type, channel])");
    // digests re-declares notification_preference read-only; it must appear once.
    expect(output.match(/@@map\("ep_notification_preference"\)/g)).toHaveLength(1);
    expect(output).toContain('@@map("ep_notification_digest_entry")');
  });

  it("uses text for SQLite dates and JSON, as the adapter reads and writes them", () => {
    const output = renderPrismaSchema({ provider: "sqlite", modelPrefix: "Ep" });
    expect(output).toContain("model EpNotification {");
    expect(output).not.toMatch(/\bDateTime\b|\bJson\b/);
    // easy-ping writes every date itself; see render-prisma.ts for why there is no default.
    expect(output).not.toMatch(/now\(\)|strftime|dbgenerated/);
    expect(output).toMatch(/status +String +@default\("pending"\)/);
  });
});

describe("rendered Prisma models match easy-ping's DDL", () => {
  it("sqlite: Prisma's own tables round-trip with no drift", () => {
    // Not compared with easy-ping's DDL: on SQLite the rendered models leave out the
    // strftime() date defaults (see render-prisma.ts), so the two differ there by design.
    // What matters is that `migrate dev` settles: no redefinition after the first migration.
    const dir = mkdtempSync(join(tmpdir(), "easy-ping-prisma-drift-"));
    try {
      const file = join(dir, "drift.db");
      const db = new DatabaseSync(file);
      for (const statement of prismaInitStatements("sqlite")) db.exec(statement);
      db.close();
      expect(diff("sqlite", `file:${file}`)).toMatch(EMPTY);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sqlite: same columns, types, keys and indexes as easy-ping's DDL", () => {
    const describeDb = (statements: readonly string[]) => {
      const db = new DatabaseSync(":memory:");
      for (const statement of statements) db.exec(statement);
      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all() as { name: string }[];
      const shape = tables.map(({ name }) => ({
        name,
        columns: (db.prepare(`PRAGMA table_info("${name}")`).all() as Record<string, unknown>[])
          .map(({ name, type, notnull, pk, dflt_value }) => ({
            name,
            type: String(type).toUpperCase(),
            notnull,
            pk,
            // Date defaults are the one intended difference.
            default: String(dflt_value ?? "").includes("strftime") ? null : (dflt_value ?? null),
          }))
          .sort((a, b) => String(a.name).localeCompare(String(b.name))),
        indexes: (db.prepare(`PRAGMA index_list("${name}")`).all() as Record<string, unknown>[])
          .filter(({ origin }) => origin === "c")
          .map(({ name, unique }) => ({
            name,
            unique,
            on: (db.prepare(`PRAGMA index_info("${name}")`).all() as { name: string }[]).map(
              (column) => column.name,
            ),
          }))
          .sort((a, b) => String(a.name).localeCompare(String(b.name))),
      }));
      db.close();
      return shape;
    };

    const ours = describeDb(schemas.flatMap((schema) => renderSqliteDdl(schema)));
    const prismas = describeDb(prismaInitStatements("sqlite")).map((table) => ({
      ...table,
      // Prisma spells booleans BOOLEAN and their defaults true/false; easy-ping writes INTEGER
      // and 1/0. SQLite stores both as the integers 0 and 1.
      columns: table.columns.map((column) =>
        column.type === "BOOLEAN"
          ? {
              ...column,
              type: "INTEGER",
              default:
                column.default === "true" ? "1" : column.default === "false" ? "0" : column.default,
            }
          : column,
      ),
    }));
    expect(prismas).toEqual(ours);
  });

  it.skipIf(!hasPostgres)("postgresql", async () => {
    const sql = postgres(TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
    try {
      await sql.unsafe("DROP SCHEMA IF EXISTS prisma_drift CASCADE");
      await sql.unsafe("CREATE SCHEMA prisma_drift");
      await sql.unsafe("SET search_path TO prisma_drift");
      for (const schema of schemas) for (const s of renderPostgresDdl(schema)) await sql.unsafe(s);
      const url = new URL(TEST_DATABASE_URL);
      url.searchParams.set("schema", "prisma_drift");
      expect(diff("postgresql", url.toString())).toMatch(EMPTY);
    } finally {
      await sql.unsafe("DROP SCHEMA IF EXISTS prisma_drift CASCADE");
      await sql.end();
    }
  });

  it.skipIf(!hasMysql)("mysql", async () => {
    const admin = await mysql.createConnection({ uri: TEST_MYSQL_URL });
    try {
      await admin.query("DROP DATABASE IF EXISTS prisma_drift");
      await admin.query("CREATE DATABASE prisma_drift");
      await admin.query("USE prisma_drift");
      for (const schema of schemas) for (const s of renderMysqlDdl(schema)) await admin.query(s);
      const url = new URL(TEST_MYSQL_URL);
      url.pathname = "/prisma_drift";
      expect(diff("mysql", url.toString())).toMatch(EMPTY);
    } finally {
      await admin.query("DROP DATABASE IF EXISTS prisma_drift");
      await admin.end();
    }
  });
});
