import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { renderPrismaSchema } from "../schema/render-prisma";

export type Framework = "next" | "hono" | "express" | "node";
export type Database =
  | "prisma"
  | "drizzle"
  | "pg"
  | "postgres-js"
  | "mysql"
  | "sqlite"
  | "better-sqlite3"
  | "mongodb";
export type Validator = "zod" | "valibot" | "arktype";
export type PrismaProvider = "postgresql" | "mysql" | "sqlite";

export const FRAMEWORKS: readonly Framework[] = ["next", "hono", "express", "node"];
export const DATABASES: readonly Database[] = [
  "prisma",
  "drizzle",
  "pg",
  "postgres-js",
  "mysql",
  "sqlite",
  "better-sqlite3",
  "mongodb",
];

export type Project = {
  root: string;
  framework: Framework;
  database: Database;
  validator: Validator;
  typescript: boolean;
  packageManager: "npm" | "pnpm" | "yarn" | "bun";
  /** Where the source lives: "src" when the project has one, otherwise the root. */
  sourceDir: string;
  /** Next.js only: the app router directory. */
  appDir: string | null;
  prisma: { schemaPath: string; provider: PrismaProvider } | null;
  /** A module that already exports the app's PrismaClient or Drizzle db, and the export's name. */
  client: { file: string; exportName: string } | null;
  /** Dependencies to add: easy-ping itself if missing, a validator, a driver. */
  missing: string[];
};

export type FileChange =
  | { kind: "create"; path: string; contents: string }
  | { kind: "append"; path: string; contents: string; reason: string }
  | { kind: "skip"; path: string; reason: string };

export type InitPlan = {
  project: Project;
  changes: FileChange[];
  nextSteps: string[];
};

export type InitOptions = {
  framework?: Framework | undefined;
  database?: Database | undefined;
  /** For tests: a fixed secret instead of a random one. */
  secret?: string | undefined;
};

type PackageJson = {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  prisma?: { schema?: string };
};

const readJson = (path: string): PackageJson | null => {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as PackageJson;
  } catch {
    return null;
  }
};

const isDir = (path: string) => existsSync(path) && statSync(path).isDirectory();

/** `./lib/db` from `src/notify.ts` to `src/lib/db.ts`, with forward slashes and no extension. */
export function importPath(fromFile: string, toFile: string): string {
  const path = relative(dirname(fromFile), toFile)
    .split(sep)
    .join("/")
    .replace(/\.(ts|tsx|mts|js|mjs)$/, "");
  return path.startsWith(".") ? path : `./${path}`;
}

/** schema.prisma's datasource provider, or null if it is not one easy-ping supports. */
export function prismaProvider(schema: string): PrismaProvider | null | "unsupported" {
  const block = schema.match(/datasource\s+\w+\s*\{([^}]*)\}/);
  const provider = block?.[1]?.match(/provider\s*=\s*"([^"]+)"/)?.[1];
  if (!provider) return null;
  if (provider === "postgresql" || provider === "postgres") return "postgresql";
  if (provider === "mysql" || provider === "sqlite") return provider;
  return "unsupported";
}

function findPrismaSchema(root: string, pkg: PackageJson): string | null {
  const candidates = [
    pkg.prisma?.schema,
    "prisma/schema.prisma",
    "schema.prisma",
    "prisma/schema",
  ].filter((candidate): candidate is string => Boolean(candidate));
  for (const candidate of candidates) {
    const path = join(root, candidate);
    if (existsSync(path)) return path;
  }
  return null;
}

/** A multi-file schema is a directory; the datasource lives in one of its files. */
function readPrismaSchema(path: string): string {
  if (!isDir(path)) return readFileSync(path, "utf8");
  return readdirSync(path)
    .filter((name) => name.endsWith(".prisma"))
    .map((name) => readFileSync(join(path, name), "utf8"))
    .join("\n");
}

const SOURCE_EXTENSIONS = /\.(ts|tsx|mts|js|mjs)$/;
const SKIP_DIRS = new Set(["node_modules", ".next", "dist", "build", ".git", "generated"]);

/** Looks a few levels down for `export const x = new PrismaClient(` or `= drizzle(`. */
function findClient(root: string, pattern: RegExp): Project["client"] {
  const visit = (dir: string, depth: number): Project["client"] => {
    if (depth > 4 || !isDir(dir)) return null;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".") || SKIP_DIRS.has(entry.name)) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        const found = visit(path, depth + 1);
        if (found) return found;
      } else if (SOURCE_EXTENSIONS.test(entry.name) && !entry.name.endsWith(".d.ts")) {
        const match = readFileSync(path, "utf8").match(pattern);
        if (match?.[1]) return { file: path, exportName: match[1] };
      }
    }
    return null;
  };
  return visit(root, 0);
}

const PRISMA_CLIENT = /export\s+const\s+(\w+)\s*(?::[^=]+)?=\s*[^;]*new\s+PrismaClient\s*\(/;
const DRIZZLE_DB = /export\s+const\s+(\w+)\s*(?::[^=]+)?=\s*drizzle\s*\(/;

/** Reads package.json and the file layout. Throws with a readable message when it cannot proceed. */
export function detectProject(root: string, options: InitOptions = {}): Project {
  const pkg = readJson(join(root, "package.json"));
  if (!pkg) {
    throw new Error(`No package.json in ${root}. Run this from your app's root folder.`);
  }
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  const has = (name: string) => name in deps;

  const framework: Framework =
    options.framework ??
    (has("next") ? "next" : has("hono") ? "hono" : has("express") ? "express" : "node");

  const prismaSchemaPath = findPrismaSchema(root, pkg);
  let database: Database | undefined = options.database;
  if (!database) {
    if (has("@prisma/client") || has("prisma")) database = "prisma";
    else if (
      has("drizzle-orm") &&
      (has("pg") || has("postgres") || has("@neondatabase/serverless"))
    )
      database = "drizzle";
    else if (has("pg")) database = "pg";
    else if (has("postgres")) database = "postgres-js";
    else if (has("mysql2")) database = "mysql";
    else if (has("better-sqlite3")) database = "better-sqlite3";
    else if (has("mongodb")) database = "mongodb";
    else database = "sqlite";
  }

  let prisma: Project["prisma"] = null;
  if (database === "prisma") {
    if (!prismaSchemaPath) {
      throw new Error(
        "Found Prisma in package.json but no schema.prisma. Run `npx prisma init` first, or pass --database.",
      );
    }
    const provider = prismaProvider(readPrismaSchema(prismaSchemaPath));
    if (provider === "unsupported" || provider === null) {
      throw new Error(
        "The Prisma adapter supports the postgresql, mysql and sqlite providers. " +
          "For MongoDB pass --database mongodb.",
      );
    }
    prisma = { schemaPath: prismaSchemaPath, provider };
  }

  const validator: Validator = has("valibot") ? "valibot" : has("arktype") ? "arktype" : "zod";
  const typescript = existsSync(join(root, "tsconfig.json"));
  const packageManager = existsSync(join(root, "pnpm-lock.yaml"))
    ? "pnpm"
    : existsSync(join(root, "yarn.lock"))
      ? "yarn"
      : existsSync(join(root, "bun.lockb")) || existsSync(join(root, "bun.lock"))
        ? "bun"
        : "npm";

  const sourceDir = isDir(join(root, "src")) ? join(root, "src") : root;
  const appDir =
    framework !== "next"
      ? null
      : isDir(join(root, "src", "app"))
        ? join(root, "src", "app")
        : isDir(join(root, "app"))
          ? join(root, "app")
          : join(sourceDir, "app");

  const client =
    database === "prisma"
      ? findClient(root, PRISMA_CLIENT)
      : database === "drizzle"
        ? findClient(root, DRIZZLE_DB)
        : null;

  const driver: Partial<Record<Database, string>> = {
    pg: "pg",
    "postgres-js": "postgres",
    mysql: "mysql2",
    "better-sqlite3": "better-sqlite3",
    mongodb: "mongodb",
  };
  const driverPackage = driver[database];
  const missing = [
    has("easy-ping") ? null : "easy-ping",
    has(validator) ? null : validator,
    driverPackage && !has(driverPackage) ? driverPackage : null,
  ].filter((name): name is string => name !== null);

  return {
    root,
    framework,
    database,
    validator,
    typescript,
    packageManager,
    sourceDir,
    appDir,
    prisma,
    client,
    missing,
  };
}

const SCHEMA: Record<Validator, { import: string; welcome: string }> = {
  zod: { import: 'import { z } from "zod";', welcome: "z.object({ name: z.string() })" },
  valibot: { import: 'import * as v from "valibot";', welcome: "v.object({ name: v.string() })" },
  arktype: { import: 'import { type } from "arktype";', welcome: 'type({ name: "string" })' },
};

/** The database half of notify.ts: imports, setup lines and the `database` expression. */
function databaseSetup(project: Project, notifyFile: string, ts: boolean) {
  const bang = ts ? "!" : "";
  const fromClient = (fallback: string) =>
    project.client
      ? `import { ${project.client.exportName === fallback ? fallback : `${project.client.exportName} as ${fallback}`} } from "${importPath(notifyFile, project.client.file)}";`
      : `// TODO(easy-ping): import your ${fallback === "prisma" ? "PrismaClient instance" : "Drizzle db"} here.\nimport { ${fallback} } from "./db";`;

  switch (project.database) {
    case "prisma":
      return {
        imports: [
          'import { prismaAdapter } from "easy-ping/adapters/prisma";',
          fromClient("prisma"),
        ],
        setup: [],
        database: `prismaAdapter(prisma, { provider: "${project.prisma?.provider ?? "postgresql"}" })`,
      };
    case "drizzle":
      return {
        imports: ['import { drizzleAdapter } from "easy-ping/adapters/drizzle";', fromClient("db")],
        setup: [],
        database: "drizzleAdapter(db)",
      };
    case "pg":
      return {
        imports: [
          'import { createPostgresTables, pgTransaction, postgresAdapter } from "easy-ping/adapters/postgres";',
          'import { Pool } from "pg";',
        ],
        setup: [
          "const pool = new Pool({ connectionString: process.env.DATABASE_URL });",
          ts
            ? "const query = async (text: string, params: readonly unknown[]) =>\n  (await pool.query(text, [...params])).rows;"
            : "const query = async (text, params) => (await pool.query(text, [...params])).rows;",
          "",
          "// Creates easy-ping's tables if they are missing. Safe on every start.",
          "await createPostgresTables(query);",
        ],
        database: "postgresAdapter(query, { transaction: pgTransaction(pool) })",
      };
    case "postgres-js":
      return {
        imports: [
          'import { createPostgresTables, postgresAdapter } from "easy-ping/adapters/postgres";',
          'import postgres from "postgres";',
        ],
        setup: [
          `const sql = postgres(process.env.DATABASE_URL${bang});`,
          ts
            ? "const run = (client: postgres.Sql | postgres.TransactionSql) =>\n  async (text: string, params: readonly unknown[]) =>\n    (await client.unsafe(text, [...params] as never[])) as Record<string, unknown>[];"
            : "const run = (client) => async (text, params) => client.unsafe(text, [...params]);",
          "",
          "// Creates easy-ping's tables if they are missing. Safe on every start.",
          "await createPostgresTables(run(sql));",
        ],
        database: ts
          ? "postgresAdapter(run(sql), {\n    transaction: (fn) => sql.begin((tx) => fn(run(tx))) as never,\n  })"
          : "postgresAdapter(run(sql), { transaction: (fn) => sql.begin((tx) => fn(run(tx))) })",
      };
    case "mysql":
      return {
        imports: [
          'import { createMysqlTables, mysql2Query, mysqlAdapter, mysqlTransaction } from "easy-ping/adapters/mysql";',
          'import mysql from "mysql2/promise";',
        ],
        setup: [
          '// timezone "Z" is required: easy-ping writes DATETIME as UTC.',
          `const pool = mysql.createPool({ uri: process.env.DATABASE_URL${bang}, timezone: "Z" });`,
          "const query = mysql2Query(pool);",
          "",
          "// Creates easy-ping's tables if they are missing. Safe on every start.",
          "await createMysqlTables(query);",
        ],
        database: "mysqlAdapter(query, { transaction: mysqlTransaction(pool) })",
      };
    case "sqlite":
    case "better-sqlite3":
      return {
        imports: [
          'import { createSqliteTables, sqliteAdapter, sqliteQuery, sqliteTransaction } from "easy-ping/adapters/sqlite";',
          project.database === "sqlite"
            ? 'import { DatabaseSync } from "node:sqlite"; // Node 22.13+'
            : 'import Database from "better-sqlite3";',
        ],
        setup: [
          `const db = new ${project.database === "sqlite" ? "DatabaseSync" : "Database"}(process.env.SQLITE_PATH ?? "easy-ping.db");`,
          "const query = sqliteQuery(db);",
          "",
          "// Creates easy-ping's tables if they are missing. Safe on every start.",
          "await createSqliteTables(query);",
        ],
        database: "sqliteAdapter(query, { transaction: sqliteTransaction(db) })",
      };
    case "mongodb":
      return {
        imports: [
          'import { createMongoIndexes, mongoAdapter } from "easy-ping/adapters/mongodb";',
          'import { MongoClient } from "mongodb";',
        ],
        setup: [
          `const client = new MongoClient(process.env.MONGODB_URL${bang});`,
          "await client.connect();",
          "const db = client.db();",
          "",
          "// Creates easy-ping's indexes if they are missing. Safe on every start.",
          "await createMongoIndexes(db);",
        ],
        database: "mongoAdapter(db, { client })",
      };
  }
}

export function renderNotifyFile(project: Project, notifyFile: string): string {
  const ts = project.typescript;
  const bang = ts ? "!" : "";
  const db = databaseSetup(project, notifyFile, ts);
  const schema = SCHEMA[project.validator];
  const request = ts ? "_request: Request" : "_request";

  return `${[
    'import { defineNotification, easyPing } from "easy-ping";',
    ...db.imports,
    schema.import,
  ].join("\n")}
${db.setup.length ? `\n${db.setup.join("\n")}\n` : ""}
export const notify = easyPing({
  database: ${db.database},

  // At least 16 characters. \`npx easy-ping init\` put a random one in your env file.
  secret: process.env.NOTIFY_SECRET${bang},

  session: {
    // TODO(easy-ping): return the signed-in user's id from your auth, or null when signed out.
    // Until this is wired up nobody can read an inbox, which is the safe default.
    getUserId: async (${request}) => null,
  },

  // One call per send with every recipient's id. Load emails, time zones and locales here.
  getRecipients: async (userIds) =>
    userIds.map((userId) => ({ userId, timezone: "UTC", locale: "en" })),

  channels: { inApp: { enabled: true } },

  // Delivers during send(). See https://easy-pings.com/docs/delivery-modes for the others.
  delivery: { mode: "inline" },

  notifications: {
    welcome: defineNotification({
      schema: ${schema.welcome},
      channels: ["inApp"],
    }),
  },
});
`;
}

const ROUTE_FILE = (
  notifyImport: string,
) => `// Serves the inbox: the feed, read and seen, the live event stream.
// Double brackets so the bare /api/notifications path matches too.
import { notify } from "${notifyImport}";

export const { GET, POST } = notify.handler;
`;

function serverSnippet(project: Project, notifyImport: string): string | null {
  switch (project.framework) {
    case "hono":
      return `import { notify } from "${notifyImport}";

app.all("/api/notifications", (c) => notify.handler.handle(c.req.raw));
app.all("/api/notifications/*", (c) => notify.handler.handle(c.req.raw));`;
    case "express":
      return `import { toNodeHandler } from "easy-ping/node";
import { notify } from "${notifyImport}";

app.all("/api/notifications{/*path}", toNodeHandler(notify.handler.handle));`;
    case "node":
      return `import { toNodeHandler } from "easy-ping/node";
import { notify } from "${notifyImport}";

// An ordinary (req, res) handler for requests under /api/notifications.
const notificationsHandler = toNodeHandler(notify.handler.handle);`;
    case "next":
      return null;
  }
}

const installCommand = (project: Project, names: readonly string[]) => {
  const verb = project.packageManager === "npm" ? "install" : "add";
  return `${project.packageManager} ${verb} ${names.join(" ")}`;
};

/** Everything init would do, without touching the disk. */
export function planInit(root: string, options: InitOptions = {}): InitPlan {
  const project = detectProject(root, options);
  const ext = project.typescript ? "ts" : "js";
  const changes: FileChange[] = [];
  const nextSteps: string[] = [];
  const display = (path: string) => relative(root, path).split(sep).join("/");

  const notifyFile =
    project.framework === "next"
      ? join(project.sourceDir, "lib", `notify.${ext}`)
      : join(project.sourceDir, `notify.${ext}`);

  // An existing notify file is the user's; never overwrite it.
  const existingNotify = [
    notifyFile,
    notifyFile.replace(/\.(ts|js)$/, ext === "ts" ? ".js" : ".ts"),
  ]
    .filter(existsSync)
    .at(0);
  if (existingNotify) {
    changes.push({ kind: "skip", path: display(existingNotify), reason: "already exists" });
  } else {
    changes.push({
      kind: "create",
      path: display(notifyFile),
      contents: renderNotifyFile(project, notifyFile),
    });
  }

  if (project.framework === "next" && project.appDir) {
    const routeFile = join(project.appDir, "api", "notifications", "[[...notify]]", `route.${ext}`);
    if (existsSync(routeFile)) {
      changes.push({ kind: "skip", path: display(routeFile), reason: "already exists" });
    } else {
      changes.push({
        kind: "create",
        path: display(routeFile),
        contents: ROUTE_FILE(importPath(routeFile, notifyFile)),
      });
    }
  }

  if (project.prisma) {
    const { schemaPath, provider } = project.prisma;
    const models = renderPrismaSchema({ provider });
    const target = isDir(schemaPath) ? join(schemaPath, "easy-ping.prisma") : schemaPath;
    const current = existsSync(target) ? readFileSync(target, "utf8") : "";
    const everything = isDir(schemaPath) ? readPrismaSchema(schemaPath) : current;
    if (/model\s+EasyPingNotification\s*\{/.test(everything)) {
      changes.push({
        kind: "skip",
        path: display(target),
        reason: "easy-ping models already there",
      });
    } else if (isDir(schemaPath)) {
      changes.push({ kind: "create", path: display(target), contents: models });
    } else {
      changes.push({
        kind: "append",
        path: display(target),
        contents: `\n${models}`,
        reason: "easy-ping's models",
      });
    }
    nextSteps.push(
      `${project.packageManager === "npm" ? "npx" : `${project.packageManager} exec`} prisma migrate dev --name easy-ping`,
    );
  }

  // The secret: appended only when no env file already sets it.
  const envFile = join(root, project.framework === "next" ? ".env.local" : ".env");
  const envText = existsSync(envFile) ? readFileSync(envFile, "utf8") : "";
  if (/^\s*NOTIFY_SECRET\s*=/m.test(envText)) {
    changes.push({ kind: "skip", path: display(envFile), reason: "NOTIFY_SECRET is already set" });
  } else {
    const secret = options.secret ?? randomBytes(32).toString("base64url");
    const contents = `${envText && !envText.endsWith("\n") ? "\n" : ""}NOTIFY_SECRET=${secret}\n`;
    changes.push(
      existsSync(envFile)
        ? { kind: "append", path: display(envFile), contents, reason: "NOTIFY_SECRET" }
        : { kind: "create", path: display(envFile), contents },
    );
    const gitignore = existsSync(join(root, ".gitignore"))
      ? readFileSync(join(root, ".gitignore"), "utf8")
      : "";
    if (project.framework !== "next") {
      nextSteps.push(
        `Load ${display(envFile)} when the app starts: node --env-file=${display(envFile)}, or dotenv.`,
      );
    }
    if (!/^\.env/m.test(gitignore)) {
      nextSteps.push(`Add ${display(envFile)} to .gitignore: it now holds a secret.`);
    }
  }

  if (project.missing.length) nextSteps.unshift(installCommand(project, project.missing));

  if (project.database === "drizzle") {
    nextSteps.push(
      'Add easy-ping\'s tables to your Drizzle schema: export const { notification, notificationDelivery, notificationPreference } = createSchema(); (from "easy-ping/adapters/drizzle"), then run drizzle-kit.',
    );
  }
  if (
    project.client === null &&
    (project.database === "prisma" || project.database === "drizzle")
  ) {
    nextSteps.push(
      `Point the import marked TODO(easy-ping) in ${display(notifyFile)} at your ${project.database === "prisma" ? "PrismaClient" : "Drizzle db"}.`,
    );
  }
  if (["pg", "postgres-js", "mysql"].includes(project.database)) {
    nextSteps.push("Set DATABASE_URL in your environment.");
  }
  if (project.database === "mongodb") nextSteps.push("Set MONGODB_URL in your environment.");

  const notifyImport = (from: string) => importPath(from, notifyFile);
  const snippet = serverSnippet(project, notifyImport(join(project.sourceDir, `server.${ext}`)));
  if (snippet) nextSteps.push(`Mount the endpoints in your server:\n\n${indent(snippet)}`);

  nextSteps.push(
    `Wire session.getUserId in ${display(notifyFile)} to your auth (marked TODO(easy-ping)).`,
    `Send your first notification:\n\n${indent(
      'await notify.send("welcome", { to: userId, payload: { name: "Ada" } });',
    )}`,
    `Render the bell with useNotifications() from "easy-ping/react": https://easy-pings.com/docs/in-app-inbox`,
  );

  return { project, changes, nextSteps };
}

const indent = (text: string) =>
  text
    .split("\n")
    .map((line) => (line ? `    ${line}` : line))
    .join("\n");
