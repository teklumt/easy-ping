import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { PrismaClientLike, PrismaProvider } from "../../src/adapters/prisma/adapter";
import { mobilePushSchema } from "../../src/plugins/mobile-push";
import { pushSchema } from "../../src/plugins/push";
import { telegramSchema } from "../../src/plugins/telegram";
import { renderPrismaSchema } from "../../src/schema/render-prisma";

export const PRISMA_PROVIDERS: readonly PrismaProvider[] = ["postgresql", "mysql", "sqlite"];

/** The plugin tables the drift test checks alongside the core ones. */
export const PRISMA_TEST_PLUGINS = [pushSchema, telegramSchema, mobilePushSchema];

const root = join(dirname(fileURLToPath(import.meta.url)), "..", ".prisma");
const prismaCli = createRequire(import.meta.url).resolve("prisma/build/index.js");

export const prismaDir = (provider: PrismaProvider) => join(root, provider);

/** A complete schema.prisma: generator, datasource and the rendered easy-ping models. */
export function prismaSchemaFile(provider: PrismaProvider): string {
  return [
    `generator client {\n  provider = "prisma-client"\n  output   = "./client"\n}`,
    `datasource db {\n  provider = "${provider}"\n}`,
    renderPrismaSchema({ provider, plugins: PRISMA_TEST_PLUGINS }),
  ].join("\n\n");
}

/** Runs the Prisma CLI against a throwaway config that points at `url`. */
export function runPrisma(provider: PrismaProvider, args: readonly string[], url?: string): string {
  const dir = prismaDir(provider);
  const config = join(dir, `prisma.config.${process.pid}.mjs`);
  writeFileSync(
    config,
    `export default ${JSON.stringify({
      schema: join(dir, "schema.prisma"),
      ...(url ? { datasource: { url } } : {}),
    })};\n`,
  );
  try {
    return execFileSync(process.execPath, [prismaCli, ...args, "--config", config], {
      encoding: "utf8",
      env: { ...process.env, PRISMA_HIDE_UPDATE_MESSAGE: "1", CHECKPOINT_DISABLE: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
  } finally {
    rmSync(config, { force: true });
  }
}

/**
 * `migrate diff --from-empty` prints nothing at all unless the config names a datasource, though
 * it never connects to it. These are never dialled.
 */
const UNUSED_URL: Record<PrismaProvider, string> = {
  postgresql: "postgresql://unused@localhost:1/unused",
  mysql: "mysql://unused@localhost:1/unused",
  sqlite: "file:./unused.db",
};

/** Writes each provider's schema and generates its client. Called once, from global setup. */
export function generatePrismaClients(): void {
  for (const provider of PRISMA_PROVIDERS) {
    mkdirSync(prismaDir(provider), { recursive: true });
    writeFileSync(join(prismaDir(provider), "schema.prisma"), prismaSchemaFile(provider));
    runPrisma(provider, ["generate"]);
    // The DDL Prisma itself would write for these models, so a backend can build its tables the
    // way a Prisma user's `migrate dev` would.
    writeFileSync(
      join(prismaDir(provider), "init.sql"),
      runPrisma(
        provider,
        [
          "migrate",
          "diff",
          "--from-empty",
          "--to-schema",
          join(prismaDir(provider), "schema.prisma"),
          "--script",
        ],
        UNUSED_URL[provider],
      ),
    );
  }
}

/** Prisma's own DDL for the rendered models, one statement per entry. */
export function prismaInitStatements(provider: PrismaProvider): string[] {
  return readFileSync(join(prismaDir(provider), "init.sql"), "utf8")
    .split(/;\s*$/m)
    .map((statement) => statement.replace(/^\s*--.*$/gm, "").trim())
    .filter(Boolean);
}

type PrismaClientConstructor = new (options: {
  adapter: unknown;
}) => PrismaClientLike & {
  $disconnect(): Promise<void>;
};

/**
 * The generated PrismaClient for a provider. A computed import: the client only exists once
 * global setup has run, and typecheck must not depend on it.
 */
export async function loadPrismaClient(provider: PrismaProvider): Promise<PrismaClientConstructor> {
  const url = pathToFileURL(join(prismaDir(provider), "client", "client.ts")).href;
  const module = (await import(/* @vite-ignore */ url)) as {
    PrismaClient: PrismaClientConstructor;
  };
  return module.PrismaClient;
}
