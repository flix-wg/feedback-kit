import { defineConfig } from "@playwright/test";

const sizes = { 320: { width: 320, height: 640 }, 1280: { width: 1280, height: 800 } };
const chromium = (["light", "dark"] as const).flatMap((colorScheme) =>
  ([320, 1280] as const).map((width) => ({ browserName: "chromium" as const, colorScheme, width })),
);
// Firefox and WebKit at the two corners, to keep the run short.
const others = (["firefox", "webkit"] as const).flatMap((browserName) => [
  { browserName, colorScheme: "light" as const, width: 320 as const },
  { browserName, colorScheme: "dark" as const, width: 1280 as const },
]);

export default defineConfig({
  testDir: "test",
  retries: 0,
  workers: 1,
  reporter: "list",
  projects: [...chromium, ...others].map(({ browserName, colorScheme, width }) => ({
    name: `${browserName}-${colorScheme}-${width}`,
    // A fresh Firefox takes from 10 s to minutes to its first page on a busy machine.
    timeout: browserName === "firefox" ? 240_000 : 30_000,
    use: { browserName, colorScheme, viewport: sizes[width] },
  })),
});
