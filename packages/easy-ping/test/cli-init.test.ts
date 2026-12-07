import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { run } from "../src/cli/index";
import { importPath, planInit, prismaProvider } from "../src/cli/init";

const dirs: string[] = [];

function project(files: Record<string, string | object>): string {
  const root = mkdtempSync(join(tmpdir(), "easy-ping-init-"));
  dirs.push(root);
  for (const [path, contents] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(
      join(root, path),
      typeof contents === "string" ? contents : JSON.stringify(contents),
    );
  }
  return root;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const read = (root: string, path: string) => readFileSync(join(root, path), "utf8");
const quiet = () => {};

const PRISMA_SCHEMA = `generator client {
  provider = "prisma-client"
  output   = "../src/generated/prisma"
}

datasource db {
  provider = "postgresql"
}

model User {
  id String @id
}
`;

describe("npx easy-ping init", () => {
  it("Next.js + Prisma: notify file on the existing client, route, models, secret", () => {
    const root = project({
      "package.json": { dependencies: { next: "16", "@prisma/client": "7", zod: "4" } },
      "tsconfig.json": "{}",
      "pnpm-lock.yaml": "",
      "prisma/schema.prisma": PRISMA_SCHEMA,
      "src/app/page.tsx": "export default function Page() { return null; }",
      "src/lib/db.ts":
        'import { PrismaClient } from "../generated/prisma/client";\nexport const db = new PrismaClient({ adapter });\n',
    });

    expect(run(["init", "--cwd", root], quiet)).toBe(0);

    const notify = read(root, "src/lib/notify.ts");
    expect(notify).toContain('import { db as prisma } from "./db";');
    expect(notify).toContain('prismaAdapter(prisma, { provider: "postgresql" })');
    expect(notify).toContain('import { z } from "zod";');
    expect(notify).toContain("welcome: defineNotification(");

    expect(read(root, "src/app/api/notifications/[[...notify]]/route.ts")).toContain(
      'import { notify } from "../../../../lib/notify";',
    );

    const schema = read(root, "prisma/schema.prisma");
    expect(schema.startsWith(PRISMA_SCHEMA)).toBe(true);
    expect(schema).toContain("model EasyPingNotification {");
    expect(read(root, ".env.local")).toMatch(/^NOTIFY_SECRET=[\w-]{43}\n$/);
  });

  it("is safe to run twice: nothing is overwritten or appended again", () => {
    const root = project({
      "package.json": { dependencies: { next: "16", "@prisma/client": "7" } },
      "tsconfig.json": "{}",
      "prisma/schema.prisma": PRISMA_SCHEMA,
      "app/layout.tsx": "",
    });
    run(["init", "--cwd", root], quiet);
    const before = {
      notify: read(root, "lib/notify.ts"),
      schema: read(root, "prisma/schema.prisma"),
      env: read(root, ".env.local"),
    };

    const plan = planInit(root);
    expect(plan.changes.every((change) => change.kind === "skip")).toBe(true);
    run(["init", "--cwd", root], quiet);

    expect(read(root, "lib/notify.ts")).toBe(before.notify);
    expect(read(root, "prisma/schema.prisma")).toBe(before.schema);
    expect(read(root, ".env.local")).toBe(before.env);
  });

  it("Express with no database: node:sqlite, the mount snippet, the missing installs", () => {
    const root = project({
      "package.json": { dependencies: { express: "5" } },
      "tsconfig.json": "{}",
      "src/server.ts": "",
      ".gitignore": "node_modules\n",
    });
    const plan = planInit(root, { secret: "s".repeat(43) });

    expect(plan.project).toMatchObject({ framework: "express", database: "sqlite" });
    const notify = plan.changes.find((change) => change.path === "src/notify.ts");
    expect(notify?.kind).toBe("create");
    expect(notify && "contents" in notify && notify.contents).toContain(
      'import { DatabaseSync } from "node:sqlite";',
    );
    expect(plan.nextSteps[0]).toBe("npm install easy-ping zod");
    expect(plan.nextSteps.join("\n")).toContain(
      'app.all("/api/notifications{/*path}", toNodeHandler(notify.handler.handle));',
    );
    expect(plan.nextSteps.join("\n")).toContain("Add .env to .gitignore");
  });

  it("JavaScript projects get a .js file without TypeScript syntax", () => {
    const root = project({ "package.json": { dependencies: { pg: "8", valibot: "1" } } });
    const plan = planInit(root);
    const notify = plan.changes.find((change) => change.path === "notify.js");
    const contents = notify && "contents" in notify ? notify.contents : "";
    expect(contents).toContain("postgresAdapter(query, { transaction: pgTransaction(pool) })");
    expect(contents).toContain("v.object({ name: v.string() })");
    expect(contents).not.toMatch(/: string|: Request|!,|!\)/);
  });

  it("appends to an existing env file without disturbing it", () => {
    const root = project({
      "package.json": { dependencies: { hono: "4", mysql2: "3" } },
      ".env": "DATABASE_URL=mysql://x",
    });
    run(["init", "--cwd", root], quiet);
    expect(read(root, ".env")).toMatch(/^DATABASE_URL=mysql:\/\/x\nNOTIFY_SECRET=[\w-]+\n$/);
  });

  it("--dry-run writes nothing", () => {
    const root = project({ "package.json": {} });
    const lines: string[] = [];
    expect(run(["init", "--cwd", root, "--dry-run"], (line) => lines.push(line))).toBe(0);
    expect(() => read(root, "notify.js")).toThrow();
    expect(lines.join("\n")).toContain("Dry run: nothing was written.");
  });

  it("explains what is wrong instead of guessing", () => {
    expect(() => planInit(project({}))).toThrow(/No package.json/);
    expect(() =>
      planInit(project({ "package.json": { dependencies: { "@prisma/client": "7" } } })),
    ).toThrow(/no schema.prisma/);
    expect(() =>
      planInit(
        project({
          "package.json": { dependencies: { prisma: "7" } },
          "prisma/schema.prisma": 'datasource db {\n  provider = "sqlserver"\n}',
        }),
      ),
    ).toThrow(/postgresql, mysql and sqlite/);
    expect(() => run(["init", "--database", "oracle"], quiet)).toThrow(/Unknown database/);
  });

  it("helpers", () => {
    expect(importPath("/a/src/lib/notify.ts", "/a/src/lib/db.ts")).toBe("./db");
    expect(importPath("/a/src/app/x/route.ts", "/a/src/lib/notify.ts")).toBe("../../lib/notify");
    expect(prismaProvider('datasource db {\n  provider = "postgres"\n  url = env("X")\n}')).toBe(
      "postgresql",
    );
    expect(prismaProvider("model A { id Int @id }")).toBeNull();
  });
});
