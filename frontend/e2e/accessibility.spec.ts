import { test, expect } from "@playwright/test";
import { injectAxe, getViolations } from "axe-playwright";
import type { RunOptions } from "axe-core";

test.describe("Accessibility audit", () => {
  test("landing page has no critical a11y violations", async ({ page }) => {
    await page.goto("/");
    // Let fade-in animations finish so axe measures final colours, not
    // mid-transition blends.
    await page.waitForFunction(() =>
      document.getAnimations().every((a) => a.playState !== "running"),
    );
    await injectAxe(page);
    const options: RunOptions = {
      runOnly: {
        type: "tag",
        values: ["wcag2a", "wcag2aa", "best-practice"],
      },
    };
    const violations = await getViolations(page, undefined, options);

    const critical = violations.filter(
      (v): v is NonNullable<typeof v.impact> extends never ? never : typeof v =>
        v.impact === "critical" || v.impact === "serious",
    );
    expect(critical, `Found ${critical.length} critical/serious a11y violations`).toEqual([]);
  });
});
