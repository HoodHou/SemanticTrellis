import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Agent session worktrees under .claude/ are complete checkouts of other
    // branches. Collecting them would run every suite twice.
    exclude: [...configDefaults.exclude, "**/.claude/**"],
  },
});
