---
"easy-ping": minor
---

**Prisma adapter.** `prismaAdapter(prisma, { provider })` from `easy-ping/adapters/prisma` runs easy-ping on the PrismaClient you already have, on Postgres, MySQL or SQLite. The tables are Prisma models: `renderPrismaSchema({ provider, plugins })` from `easy-ping/schema` renders them for schema.prisma, and they match easy-ping's own DDL exactly (checked with `prisma migrate diff`).

**`npx easy-ping init`.** Detects the framework (Next.js, Hono, Express, plain Node), the database and the validator, then writes a notify file with a first notification type, the Next.js route handler, the Prisma models when you use Prisma, and a random `NOTIFY_SECRET` in your env file. It never overwrites a file, so it is safe to run twice.

**CommonJS consumers get CommonJS types.** Every entry point's `require` condition now resolves to its `.d.cts` declarations instead of the ESM `.d.ts` ones, which TypeScript under `node16`/`nodenext` treated as ESM masquerading as CJS. publint and arethetypeswrong run in CI from now on.

**`send()` payloads are typed from the schema again.** `PayloadOf` matched only a required `schema` property, but `schema` is optional on a definition, so every payload fell back to `Record<string, unknown>` and a wrong payload type-checked. It is now an error at compile time, as the docs always said. Code that passed payloads not matching its schema will see new type errors.
