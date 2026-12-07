import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DATABASES, type Database, FRAMEWORKS, type Framework, planInit } from "./init";

const HELP = `Usage: npx easy-ping init [options]

Sets up easy-ping in the current project: a notify file with a first notification type, the
route handler (Next.js), the Prisma models (Prisma), and a NOTIFY_SECRET in your env file.
Existing files are never overwritten.

Options:
  --framework <name>   ${FRAMEWORKS.join(" | ")} (detected from package.json)
  --database <name>    ${DATABASES.join(" | ")} (detected from package.json)
  --cwd <dir>          project root (default: the current directory)
  --dry-run            print what would change and write nothing
  -h, --help           show this help
`;

type Args = {
  command: string | undefined;
  framework?: Framework;
  database?: Database;
  cwd: string;
  dryRun: boolean;
  help: boolean;
};

export function parseArgs(argv: readonly string[]): Args {
  const args: Args = { command: undefined, cwd: process.cwd(), dryRun: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    const [flag, inline] = arg.startsWith("--") && arg.includes("=") ? arg.split(/=(.*)/s) : [arg];
    const value = () => {
      const next = inline ?? argv[++i];
      if (next === undefined) throw new Error(`${flag} needs a value.`);
      return next;
    };
    switch (flag) {
      case "-h":
      case "--help":
        args.help = true;
        break;
      case "--dry-run":
        args.dryRun = true;
        break;
      case "--cwd":
        args.cwd = resolve(value());
        break;
      case "--framework": {
        const framework = value() as Framework;
        if (!FRAMEWORKS.includes(framework)) {
          throw new Error(`Unknown framework "${framework}". Use ${FRAMEWORKS.join(", ")}.`);
        }
        args.framework = framework;
        break;
      }
      case "--database": {
        const database = value() as Database;
        if (!DATABASES.includes(database)) {
          throw new Error(`Unknown database "${database}". Use ${DATABASES.join(", ")}.`);
        }
        args.database = database;
        break;
      }
      default:
        if (arg.startsWith("-")) throw new Error(`Unknown option ${arg}.`);
        if (args.command) throw new Error(`Unexpected argument ${arg}.`);
        args.command = arg;
    }
  }
  return args;
}

export function run(argv: readonly string[], log = console.log): number {
  const args = parseArgs(argv);
  if (args.help || !args.command) {
    log(HELP);
    return args.help ? 0 : 1;
  }
  if (args.command !== "init") {
    log(`Unknown command "${args.command}".\n\n${HELP}`);
    return 1;
  }

  const plan = planInit(args.cwd, { framework: args.framework, database: args.database });
  const { project } = plan;

  log(
    `easy-ping init: ${project.framework} + ${project.database}${
      project.prisma ? ` (${project.prisma.provider})` : ""
    }, ${project.validator}, ${project.typescript ? "TypeScript" : "JavaScript"}\n`,
  );

  for (const change of plan.changes) {
    const path = resolve(args.cwd, change.path);
    if (change.kind === "skip") {
      log(`  skip    ${change.path} (${change.reason})`);
      continue;
    }
    if (!args.dryRun) {
      mkdirSync(dirname(path), { recursive: true });
      if (change.kind === "create") writeFileSync(path, change.contents, { flag: "wx" });
      else appendFileSync(path, change.contents);
    }
    log(
      change.kind === "create"
        ? `  create  ${change.path}`
        : `  update  ${change.path} (added ${change.reason})`,
    );
  }

  log(`\n${args.dryRun ? "Dry run: nothing was written. " : ""}Next steps:\n`);
  plan.nextSteps.forEach((step, index) => {
    log(`  ${index + 1}. ${step.replace(/\n/g, "\n     ")}\n`);
  });
  return 0;
}
