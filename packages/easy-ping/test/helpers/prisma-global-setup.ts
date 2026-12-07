import { generatePrismaClients } from "./prisma";

// Once per run, before any worker starts: the Prisma backends import the generated clients.
export default function setup() {
  generatePrismaClients();
}
