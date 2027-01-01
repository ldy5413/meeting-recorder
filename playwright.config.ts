import { defineConfig } from "@playwright/test";
// Browser-device fixtures must never start a real WASAPI stream.
process.env.MEETING_BROWSER_FIXTURE = "1";
export default defineConfig({
  testDir: "./tests/e2e",
  timeout: 60000,
  workers: 1,
  use: { trace: "retain-on-failure" },
  reporter: "list",
});
