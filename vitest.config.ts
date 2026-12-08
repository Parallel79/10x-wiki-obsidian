import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  // test/obsidian.ts stands in for Obsidian, which exists only inside the app.
  resolve: { alias: { obsidian: fileURLToPath(new URL("./test/obsidian.ts", import.meta.url)) } },
  test: { include: ["src/**/*.test.ts", "test/**/*.test.ts"], environment: "node" },
});
