import type { FieldDeclaration, SchemaDeclaration, TableDeclaration } from "../core/plugin";
import { coreSchema, toSnakeCase } from "./declaration";

export type PrismaSchemaProvider = "postgresql" | "mysql" | "sqlite";

export type RenderPrismaSchemaOptions = {
  /** The datasource `provider` in schema.prisma. */
  provider: PrismaSchemaProvider;
  /** Plugin schemas whose tables you need, e.g. `pushSchema`. The core tables are always included. */
  plugins?: readonly SchemaDeclaration[];
  /** Table-name prefix. Must match the adapter's and the instance's `tablePrefix`. */
  prefix?: string;
  /**
   * Prepended to every model name so it cannot clash with your own models. Default "EasyPing":
   * the `notification` table becomes `model EasyPingNotification`.
   */
  modelPrefix?: string;
};

const pascal = (value: string) => value.charAt(0).toUpperCase() + value.slice(1);

/** The same widths renderMysqlDdl picks: InnoDB caps a key at 3072 bytes, TEXT cannot be a key or carry a default. */
function mysqlString(field: string, table: TableDeclaration, spec: FieldDeclaration): string {
  const keys = [
    ...(table.primaryKey ? [table.primaryKey] : []),
    ...(table.indexes ?? []).map((index) => index.on),
  ].filter((columns) => columns.includes(field));

  if (keys.some((columns) => columns.length > 1)) return "@db.VarChar(255)";
  if (keys.length > 0) return "@db.VarChar(768)";
  if (spec.default !== undefined) return "@db.VarChar(255)";
  return "@db.Text";
}

/**
 * Prisma type plus native-type attribute. The columns must come out exactly as the SQL renderers
 * write them, because the adapter reads and writes them with that SQL. On SQLite that means dates
 * and JSON are ISO and JSON text (Prisma's own DateTime is an integer there), so they are `String`.
 */
function fieldType(
  provider: PrismaSchemaProvider,
  field: string,
  table: TableDeclaration,
  spec: FieldDeclaration,
): [type: string, native: string | null] {
  switch (spec.type) {
    case "string":
      if (provider === "mysql") return ["String", mysqlString(field, table, spec)];
      return ["String", null];
    case "number":
      return ["Int", null];
    case "boolean":
      return ["Boolean", null];
    case "date":
      if (provider === "postgresql") return ["DateTime", "@db.Timestamptz"];
      if (provider === "mysql") return ["DateTime", "@db.DateTime(3)"];
      return ["String", null];
    case "json":
      if (provider === "sqlite") return ["String", null];
      return ["Json", null];
  }
}

function defaultAttribute(provider: PrismaSchemaProvider, spec: FieldDeclaration): string | null {
  if (spec.defaultNow) {
    // No default on SQLite. The only one that writes easy-ping's ISO text is a strftime()
    // expression, and Prisma's SQLite differ never matches a function default to what it reads
    // back, so every `prisma migrate dev` would redefine the tables. easy-ping always writes
    // these columns itself, from the app clock, so nothing relies on the default.
    return provider === "sqlite" ? null : "@default(now())";
  }
  if (spec.default === undefined) return null;
  return `@default(${typeof spec.default === "string" ? JSON.stringify(spec.default) : String(spec.default)})`;
}

function renderModel(
  key: string,
  table: TableDeclaration,
  options: Required<Omit<RenderPrismaSchemaOptions, "plugins">>,
): string {
  const { provider, prefix, modelPrefix } = options;
  const primaryKey = table.primaryKey ?? [];
  const singlePk = primaryKey.length === 1 ? primaryKey[0] : undefined;

  const rows = Object.entries(table.fields).map(([name, spec]) => {
    const [type, native] = fieldType(provider, name, table, spec);
    const attributes = [
      name === singlePk ? "@id" : null,
      defaultAttribute(provider, spec),
      toSnakeCase(name) === name ? null : `@map(${JSON.stringify(toSnakeCase(name))})`,
      native,
    ].filter(Boolean);
    return [name, `${type}${spec.required || name === singlePk ? "" : "?"}`, attributes.join(" ")];
  });

  const nameWidth = Math.max(...rows.map(([name]) => name?.length ?? 0));
  const typeWidth = Math.max(...rows.map(([, type]) => type?.length ?? 0));
  const lines = rows.map(([name, type, attributes]) =>
    `  ${name?.padEnd(nameWidth)} ${type?.padEnd(typeWidth)} ${attributes}`.trimEnd(),
  );

  const blocks: string[] = [];
  if (primaryKey.length > 1) blocks.push(`  @@id([${primaryKey.join(", ")}])`);
  for (const index of table.indexes ?? []) {
    const name = prefix + (index.name ?? `${table.tableName}_${index.on.join("_")}_idx`);
    blocks.push(
      `  @@${index.unique ? "unique" : "index"}([${index.on.join(", ")}], map: ${JSON.stringify(name)})`,
    );
  }
  blocks.push(`  @@map(${JSON.stringify(prefix + table.tableName)})`);

  return `model ${modelPrefix}${pascal(key)} {\n${lines.join("\n")}\n\n${blocks.join("\n")}\n}`;
}

/**
 * The easy-ping tables as Prisma models, to append to schema.prisma before `prisma migrate dev`.
 * Only models: your generator and datasource blocks stay as they are. Each column comes out
 * exactly as easy-ping's own DDL writes it, so a database created either way has no drift.
 */
export function renderPrismaSchema(options: RenderPrismaSchemaOptions): string {
  const resolved = { prefix: "", modelPrefix: "EasyPing", ...options };
  const seen = new Set<string>();
  const models: string[] = [];

  for (const schema of [coreSchema, ...(options.plugins ?? [])]) {
    for (const [key, table] of Object.entries(schema)) {
      // A plugin re-declares a core table it reads (readOnly); one model per table.
      if (table.readOnly || seen.has(table.tableName)) continue;
      seen.add(table.tableName);
      models.push(renderModel(key, table, resolved));
    }
  }

  return `// Generated by easy-ping. Do not edit by hand; re-run to update.\n\n${models.join("\n\n")}\n`;
}
