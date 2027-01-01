import { existsSync } from "node:fs";
import { defineConfig } from "@playwright/test";

const systemChromeCandidates = [
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser"
];

const detectedExecutable = systemChromeCandidates.find((p) => existsSync(p));

export default defineConfig({
  testDir: "./e2e",
  timeout: 45_000,
  retries: 0,
  workers: 1,
  reporter: "list",
  use: {
    headless: true,
    launchOptions: detectedExecutable
      ? { executablePath: detectedExecutable }
      : {}
  }
});
