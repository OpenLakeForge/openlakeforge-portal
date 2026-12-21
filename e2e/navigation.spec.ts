import { expect, test } from "@playwright/test";

test("the sidebar marks the current page", async ({ page }) => {
  const nav = page.getByRole("navigation", { name: "Primary" });
  await page.goto("/services");
  await expect(nav.getByRole("link", { name: "Services" })).toHaveAttribute("aria-current", "page");
  await expect(nav.getByRole("link", { name: "Queries" })).not.toHaveAttribute("aria-current");
  await nav.getByRole("link", { name: "Queries" }).click();
  await expect(page).toHaveURL(/\/queries$/);
  await expect(nav.getByRole("link", { name: "Queries" })).toHaveAttribute("aria-current", "page");
  await expect(nav.getByRole("link", { name: "Services" })).not.toHaveAttribute("aria-current");
});

// Slim has no metrics backend, so the API's monitoring-capabilities reports metrics as disabled on every stage.
test("a Slim deployment offers Services, Queries and Files, and no Monitoring", async ({ page }) => {
  await page.route("**/api/v1/monitoring-capabilities", async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    for (const stage of body.stages) {
      for (const c of stage.capabilities) if (c.name === "metrics") c.status = "disabled";
    }
    await route.fulfill({ response: res, json: body });
  });
  await page.goto("/services");
  const nav = page.getByRole("navigation", { name: "Primary" });
  await expect(nav.getByRole("link", { name: "Files" })).toBeVisible();
  await expect(nav.getByRole("link")).toHaveText(["Services", "Queries", "Files"]);
});

test("a deployment whose API offers nothing keeps only Services", async ({ page }) => {
  await page.route("**/api/v1/monitoring-capabilities", (route) => route.fulfill({ json: { stages: [] } }));
  await page.route("**/api/v1/query-capabilities", (route) => route.fulfill({ json: { query_available: false, stages: [] } }));
  await page.route("**/api/v1/file-capabilities", (route) => route.fulfill({ json: { stages: [], max_upload_bytes: 0 } }));
  // The sidebar starts with Services alone, so asserting at once would pass whatever the answers say: wait for all
  // three, then for two frames, which is when React has rendered what they decided.
  const answered = Promise.all(["file", "query", "monitoring"].map((n) => page.waitForResponse((r) => r.url().includes(`/api/v1/${n}-capabilities`))));
  await page.goto("/services");
  await answered;
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  await expect(page.getByRole("navigation", { name: "Primary" }).getByRole("link")).toHaveText(["Services"]);
});
