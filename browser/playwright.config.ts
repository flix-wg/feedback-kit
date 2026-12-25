import { defineConfig } from "@playwright/test";

const sizes = { 320: { width: 320, height: 640 }, 1280: { width: 1280, height: 800 } };

export default defineConfig({
  testDir: "test",
  retries: 0,
  workers: 1,
  reporter: "list",
  projects: (["light", "dark"] as const).flatMap((colorScheme) =>
    ([320, 1280] as const).map((width) => ({
      name: `${colorScheme}-${width}`,
      use: { browserName: "chromium" as const, colorScheme, viewport: sizes[width] },
    })),
  ),
});
