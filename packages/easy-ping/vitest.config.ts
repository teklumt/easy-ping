import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    // The react-native entry imports a module that only exists inside an app.
    alias: {
      "react-native": new URL("./test/helpers/react-native-stub.ts", import.meta.url).pathname,
    },
  },
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    // Generates the Prisma clients the prisma-* backends use. Seconds, not minutes.
    globalSetup: ["test/helpers/prisma-global-setup.ts"],
  },
});
