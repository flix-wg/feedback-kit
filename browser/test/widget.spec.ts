import { expect, test, type Page, type Route } from "@playwright/test";

// The FastAPI example on its own origin, with a strict Content-Security-Policy header.
const SAME = process.env.SAME ?? "";
// A page on another origin, sending to the container.
const PAGE = process.env.PAGE ?? "";
// The HTML example from docker compose, behind nginx.
const COMPOSE = process.env.COMPOSE ?? "";
const SHOTS = process.env.SHOTS ?? "test-results/shots";

/** Collect console errors, which include every Content-Security-Policy violation. */
function watch(page: Page): string[] {
  const problems: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") problems.push(message.text());
  });
  page.on("pageerror", (error) => problems.push(error.message));
  return problems;
}

async function shot(page: Page, name: string): Promise<void> {
  await page.screenshot({ path: `${SHOTS}/${name}-${test.info().project.name}.png` });
}

async function fits(page: Page): Promise<void> {
  const dialog = page.getByRole("dialog");
  const box = (await dialog.boundingBox())!;
  const { width, height } = page.viewportSize()!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.y + box.height).toBeLessThanOrEqual(height);
  // Centred.
  expect(Math.abs(box.x - (width - box.x - box.width))).toBeLessThanOrEqual(2);
  const overflow = await dialog.evaluate((element) => element.scrollWidth - element.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
}

/** Answer the send in the browser and return what it would have sent. */
async function intercept(page: Page, status = 201): Promise<() => Record<string, unknown>> {
  let sent: Record<string, unknown> = {};
  await page.route("**/api/feedback", async (route: Route) => {
    const headers = route.request().headers();
    sent = { ...route.request().postDataJSON(), cookie: headers.cookie, referer: headers.referer };
    await route.fulfill({ status, contentType: "application/json", body: status === 201 ? '{"id":"x"}' : '{"error":"x"}' });
  });
  return () => sent;
}

test.describe("same origin", () => {
  test.skip(!SAME, "SAME is not set");

  test("opens, previews and stores", async ({ page, context }) => {
    await context.addCookies([{ name: "session", value: "private", url: SAME }]);
    const problems = watch(page);
    await page.goto(`${SAME}/?q=private#search`);
    const button = page.getByRole("button", { name: "Feedback", exact: true });
    await button.click();
    const dialog = page.getByRole("dialog", { name: "Send feedback" });
    await expect(dialog).toBeVisible();
    const message = dialog.getByRole("textbox", { name: "Message" });
    await expect(message).toBeFocused();
    await message.fill("The filter for years does nothing.");
    await dialog.getByRole("radio", { name: "Idea" }).check();
    await dialog.getByRole("textbox", { name: /Email/ }).fill("ada@example.org");
    const preview = dialog.getByRole("region", { name: "What will be sent" });
    await expect(preview).toContainText("The filter for years does nothing.");
    await expect(preview).toContainText("Idea");
    await expect(preview).toContainText("ada@example.org");
    await expect(preview).not.toContainText("private");
    await fits(page);
    await shot(page, "form");

    const stored = page.waitForResponse((response) => response.url().endsWith("/api/feedback"));
    await dialog.getByRole("button", { name: "Send" }).click();
    expect((await stored).status()).toBe(201);
    const thanks = dialog.getByRole("heading", { name: "Thanks, your feedback was sent." });
    await expect(thanks).toBeFocused();
    await shot(page, "sent");
    await dialog.getByRole("button", { name: "Close" }).last().click();
    await expect(dialog).toBeHidden();
    await expect(button).toBeFocused();
    expect(problems).toEqual([]);
  });

  test("keeps the text when sending fails", async ({ page }) => {
    const problems = watch(page);
    await page.goto(SAME);
    await page.route("**/api/feedback", (route) => route.abort());
    await page.getByRole("button", { name: "Feedback", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("textbox", { name: "Message" }).fill("Still here?");
    await dialog.getByRole("button", { name: "Send" }).click();
    await expect(dialog.getByRole("alert")).toHaveText(
      "Not sent. Your text is still here, so you can try again.",
    );
    await expect(dialog.getByRole("textbox", { name: "Message" })).toHaveValue("Still here?");
    await fits(page);
    await shot(page, "failed");

    await page.unroute("**/api/feedback");
    await intercept(page, 429);
    await dialog.getByRole("button", { name: "Send" }).click();
    await expect(dialog.getByRole("alert")).toContainText("too many messages");
    await expect(dialog.getByRole("textbox", { name: "Message" })).toHaveValue("Still here?");
    // The page's own console error for the aborted request is the only one.
    expect(problems.filter((text) => !text.includes("Failed to load resource"))).toEqual([]);
  });

  test("sends the context of a data-feedback element, and nothing else", async ({ page, context }) => {
    await context.addCookies([{ name: "session", value: "private", url: SAME }]);
    await page.goto(`${SAME}/?q=private`);
    const sent = await intercept(page);
    const opener = page.getByRole("button", { name: "Something wrong with this paper?" });
    await opener.click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("radio", { name: "Something doesn’t work" })).toBeChecked();
    await expect(dialog.getByRole("region", { name: "What will be sent" })).toContainText("paper42");
    await dialog.getByRole("textbox", { name: "Message" }).fill("Wrong year");
    await dialog.getByRole("button", { name: "Send" }).click();
    await expect(dialog.getByRole("heading", { name: /Thanks/ })).toBeFocused();
    expect(sent()).toEqual({
      app: "demo",
      kind: "problem",
      message: "Wrong year",
      page: "/",
      context: { paper: "42" },
      email: "",
      cookie: undefined,
      referer: undefined,
    });
  });

  test("Escape closes, gives focus back and keeps the draft", async ({ page }) => {
    await page.goto(SAME);
    const opener = page.getByRole("button", { name: "Something wrong with this paper?" });
    await opener.click();
    await page.keyboard.type("Half a thought");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toBeHidden();
    await expect(opener).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("textbox", { name: "Message" })).toHaveValue("Half a thought");
    await page.keyboard.press("Tab");
    await expect(page.getByRole("textbox", { name: /Email/ })).toBeFocused();
  });

  test("sends a detail only once it is ticked", async ({ page }) => {
    await page.goto(SAME);
    const sent = await intercept(page);
    await page.evaluate(() =>
      (window as unknown as { feedbackKit: { open: (o: object) => void } }).feedbackKit.open({
        details: { search: "graph networks" },
      }),
    );
    const dialog = page.getByRole("dialog");
    const preview = dialog.getByRole("region", { name: "What will be sent" });
    const detail = dialog.getByRole("checkbox", { name: "search: graph networks" });
    await expect(detail).not.toBeChecked();
    await expect(preview).not.toContainText("graph networks");
    await detail.check();
    await expect(preview).toContainText("graph networks");
    await dialog.getByRole("textbox", { name: "Message" }).fill("Odd results");
    await fits(page);
    await shot(page, "details");
    await dialog.getByRole("button", { name: "Send" }).click();
    await expect(dialog.getByRole("heading", { name: /Thanks/ })).toBeVisible();
    expect(sent().context).toEqual({ search: "graph networks" });
  });
});

test.describe("other origin", () => {
  test.skip(!PAGE, "PAGE is not set");

  test("works from a script tag, in German", async ({ page }, info) => {
    test.skip(!["light-1280", "dark-320"].includes(info.project.name), "the visitor limit is 5");
    const problems = watch(page);
    await page.goto(`${PAGE}/cross.html`);
    await page.getByRole("button", { name: "Feedback", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Feedback senden" });
    await dialog.getByRole("textbox", { name: "Nachricht" }).fill("Funktioniert auch von hier.");
    await shot(page, "german");
    await dialog.getByRole("button", { name: "Senden" }).click();
    await expect(dialog.getByRole("heading", { name: "Danke, das Feedback wurde gesendet." })).toBeFocused();
    expect(problems).toEqual([]);
  });

  test("works installed from npm", async ({ page }, info) => {
    test.skip(!["light-320", "dark-1280"].includes(info.project.name), "the visitor limit is 5");
    const problems = watch(page);
    await page.goto(`${PAGE}/npm.html`);
    await expect(page.getByRole("button", { name: "Feedback", exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "Something wrong with this paper?" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("radio", { name: "Wrong paper data" })).toBeChecked();
    await dialog.getByRole("checkbox", { name: "search: graph networks" }).check();
    await dialog.getByRole("textbox", { name: "Message" }).fill("The year is 2019, not 2009.");
    await fits(page);
    await shot(page, "npm");
    const stored = page.waitForResponse((response) => response.url().endsWith("/api/feedback"));
    await dialog.getByRole("button", { name: "Send" }).click();
    expect((await stored).status()).toBe(201);
    await expect(dialog.getByRole("heading", { name: /Thanks/ })).toBeFocused();
    expect(problems).toEqual([]);
  });
});

test.describe("docker compose example", () => {
  test.skip(!COMPOSE, "COMPOSE is not set");

  test("stores through nginx", async ({ page }) => {
    const problems = watch(page);
    await page.goto(COMPOSE);
    await page.getByRole("button", { name: "Something wrong with this paper?" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("textbox", { name: "Message" }).fill("Sent through the compose example.");
    const stored = page.waitForResponse((response) => response.url().endsWith("/api/feedback"));
    await dialog.getByRole("button", { name: "Send" }).click();
    expect((await stored).status()).toBe(201);
    await shot(page, "compose");
    expect(problems).toEqual([]);
  });
});
