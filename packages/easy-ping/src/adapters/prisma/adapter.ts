import type { DatabaseAdapter } from "../../core/adapter";
import { mysqlAdapter } from "../mysql/adapter";
import { postgresAdapter, type SqlQuery } from "../postgres/adapter";
import type { Row, SqlExec } from "../sql/dialect";
import { sqliteAdapter } from "../sqlite/adapter";

/** The raw-SQL slice of a PrismaClient, or of the client an interactive transaction hands you. */
export type PrismaRawClientLike = {
  // biome-ignore lint/suspicious/noExplicitAny: must accept Prisma's own generic signature
  $queryRawUnsafe(query: string, ...values: any[]): PromiseLike<unknown>;
  // biome-ignore lint/suspicious/noExplicitAny: must accept Prisma's own generic signature
  $executeRawUnsafe(query: string, ...values: any[]): PromiseLike<number>;
};

/** A PrismaClient, structurally, so @prisma/client is not a dependency. */
export type PrismaClientLike = PrismaRawClientLike & {
  $transaction<R>(
    fn: (tx: PrismaRawClientLike) => Promise<R>,
    // biome-ignore lint/suspicious/noExplicitAny: Prisma's options object varies by version
    options?: any,
  ): Promise<R>;
};

/** The `provider` in your schema.prisma datasource block. */
export type PrismaProvider = "postgresql" | "mysql" | "sqlite";

export type PrismaAdapterOptions = {
  /** Must match the datasource `provider` in schema.prisma. CockroachDB is not supported. */
  provider: PrismaProvider;
  /** Table-name prefix. Must match the instance's `tablePrefix` and the one given to `renderPrismaSchema`. */
  prefix?: string;
  /**
   * Wrap multi-statement writes in `$transaction`. On by default. Passing an object sets the
   * interactive transaction's options (`maxWait`, `timeout`); `false` turns transactions off,
   * for a client whose driver cannot run interactive transactions.
   */
  transaction?: boolean | { maxWait?: number; timeout?: number };
};

const returnsRows = (text: string) =>
  /^\s*(select|with|pragma)\b/i.test(text) || /\breturning\b/i.test(text);

/** Postgres: every statement the adapter sends either returns rows or is ignored. */
const toSqlQuery =
  (client: PrismaRawClientLike): SqlQuery =>
  async (text, params) =>
    (await client.$queryRawUnsafe(text, ...params)) as Row[];

/** MySQL and SQLite need an affected-row count for writes, which only $executeRawUnsafe reports. */
const toSqlExec =
  (client: PrismaRawClientLike): SqlExec =>
  async (text, params) => {
    if (returnsRows(text)) {
      return { rows: (await client.$queryRawUnsafe(text, ...params)) as Row[], affectedRows: 0 };
    }
    return { rows: [], affectedRows: Number(await client.$executeRawUnsafe(text, ...params)) };
  };

/**
 * easy-ping on the PrismaClient you already have. Queries go through `$queryRawUnsafe` and
 * `$executeRawUnsafe` with bound parameters, using the same SQL as the postgres, mysql and
 * sqlite adapters; Prisma only supplies the connection. Add the tables to schema.prisma with
 * `renderPrismaSchema` (or `npx easy-ping init`) and migrate as usual.
 */
export function prismaAdapter(
  prisma: PrismaClientLike,
  options: PrismaAdapterOptions,
): DatabaseAdapter {
  const prefix = options.prefix;
  const txOptions = typeof options.transaction === "object" ? options.transaction : undefined;
  const transactional = options.transaction !== false;

  const inTransaction = <C, T>(wrap: (tx: PrismaRawClientLike) => C, fn: (exec: C) => Promise<T>) =>
    prisma.$transaction((tx) => fn(wrap(tx)), txOptions);

  let adapter: DatabaseAdapter;

  switch (options.provider) {
    case "postgresql":
      adapter = postgresAdapter(toSqlQuery(prisma), {
        ...(prefix !== undefined ? { prefix } : {}),
        ...(transactional
          ? { transaction: <T>(fn: (q: SqlQuery) => Promise<T>) => inTransaction(toSqlQuery, fn) }
          : {}),
      });
      break;
    case "mysql":
    case "sqlite": {
      const create = options.provider === "mysql" ? mysqlAdapter : sqliteAdapter;
      adapter = create(toSqlExec(prisma), {
        ...(prefix !== undefined ? { prefix } : {}),
        ...(transactional
          ? { transaction: <T>(fn: (e: SqlExec) => Promise<T>) => inTransaction(toSqlExec, fn) }
          : {}),
      });
      break;
    }
    default:
      throw new Error(
        `easy-ping: prismaAdapter does not support provider "${String(options.provider)}". ` +
          'Use "postgresql", "mysql" or "sqlite".',
      );
  }

  return { ...adapter, name: `prisma-${adapter.name}` };
}
