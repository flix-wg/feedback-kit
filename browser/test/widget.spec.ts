import { expect, test, type Page, type Route } from "@playwright/test";

// The FastAPI example on its own origin, with a strict Content-Security-Policy header.
const SAME = process.env.SAME ?? "";
// A page on another origin, sending to the container.
const PAGE = process.env.PAGE ?? "";
// The HTML example from docker compose, behind nginx.
const COMPOSE = process.env.COMPOSE ?? "";
const SHOTS = process.env.SHOTS ?? "test-results/shots";

// Playwright's screenshots in WebKit add a style element, which the page's CSP refuses.
const SHOT_STYLE = "Refused to apply a stylesheet because";
const shots = new WeakMap<Page, number>();

/** Collect console errors, which include every Content-Security-Policy violation. */
function watch(page: Page): string[] {
  const problems: string[] = [];
  page.on("console", (message) => {
    // Firefox reports its own favicon request, which the page's CSP blocks, on the page's console.
    if (message.type() === "error" && !message.text().includes("favicon.ico")) problems.push(message.text());
  });
  page.on("pageerror", (error) => problems.push(error.message));
  return problems;
}

/** The problems that screenshots did not cause. */
function unexpected(page: Page, problems: string[]): string[] {
  let left = shots.get(page) ?? 0;
  return problems.filter((text) => !(text.startsWith(SHOT_STYLE) && left-- > 0));
}

async function shot(page: Page, name: string): Promise<void> {
  await page.screenshot({ path: `${SHOTS}/${name}-${test.info().project.name}.png` });
  if (test.info().project.use.browserName === "webkit") shots.set(page, (shots.get(page) ?? 0) + 1);
}

/** The server's 201, after any repeats the widget makes, for example while a new database warms up. */
function committed(page: Page): Promise<unknown> {
  return page.waitForResponse(
    (response) => response.url().endsWith("/api/feedback") && response.status() === 201,
    { timeout: 20_000 },
  );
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
    // At most the origin, never the page's path or query.
    const referer = headers.referer === new URL(route.request().url()).origin + "/" ? undefined : headers.referer;
    sent = { ...route.request().postDataJSON(), cookie: headers.cookie, referer };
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
    // A form feed, as pasted from a PDF, goes as a space, which the server takes. Set directly,
    // since Firefox's fill drops it.
    await message.evaluate((box: HTMLTextAreaElement) => {
      box.value = "The filter for years\fdoes nothing.";
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await dialog.getByRole("radio", { name: "Idea" }).check();
    await dialog.getByRole("textbox", { name: /Email/ }).fill("ada@example.org");
    const preview = dialog.getByRole("region", { name: "What will be sent" });
    await expect(preview).toContainText("The filter for years does nothing.");
    await expect(preview).toContainText("Idea");
    await expect(preview).toContainText("ada@example.org");
    await expect(preview).not.toContainText("private");
    await fits(page);
    await shot(page, "form");

    // Real sends from each engine, four in all, since the visitor limit is 5.
    const real = ["chromium-light-1280", "chromium-dark-320", "firefox-light-320", "webkit-light-320"];
    if (!real.includes(test.info().project.name)) await intercept(page);
    const stored = committed(page);
    await dialog.getByRole("button", { name: "Send" }).click();
    await stored;
    const thanks = dialog.getByRole("heading", { name: "Thanks, your feedback was sent." });
    await expect(thanks).toBeFocused();
    await shot(page, "sent");
    await dialog.getByRole("button", { name: "Close" }).last().click();
    await expect(dialog).toBeHidden();
    await expect(button).toBeFocused();
    expect(unexpected(page, problems)).toEqual([]);
  });

  test("keeps the text when sending fails", async ({ page }) => {
    const problems = watch(page);
    await page.goto(SAME);
    const ids: string[] = [];
    await page.route("**/api/feedback", (route) => {
      ids.push(route.request().postDataJSON().id);
      return route.abort();
    });
    await page.getByRole("button", { name: "Feedback", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("textbox", { name: "Message" }).fill("Still here?");
    await dialog.getByRole("button", { name: "Send" }).click();
    await expect(dialog.getByRole("button", { name: "Sending…" })).toBeDisabled();
    // Three repeats after 1, 2 and 4 seconds.
    await expect(dialog.getByRole("alert")).toHaveText("Not sent. Your text is still here.", { timeout: 15_000 });
    expect(ids).toHaveLength(4);
    expect(new Set(ids).size).toBe(1);
    await expect(dialog.getByRole("textbox", { name: "Message" })).toHaveValue("Still here?");
    await fits(page);
    await shot(page, "failed");

    // A Retry-After longer than the repeats wait for ends them at once.
    await page.unroute("**/api/feedback");
    await page.route("**/api/feedback", (route) =>
      route.fulfill({ status: 429, headers: { "Retry-After": "360" }, body: '{"error":"rate_limited"}' }),
    );
    await dialog.getByRole("button", { name: "Try again" }).click();
    await expect(dialog.getByRole("alert")).toContainText("too many messages");
    await expect(dialog.getByRole("textbox", { name: "Message" })).toHaveValue("Still here?");

    // Trying again later sends the same entry.
    await page.unroute("**/api/feedback");
    const sent = await intercept(page);
    await dialog.getByRole("button", { name: "Try again" }).click();
    await expect(dialog.getByRole("heading", { name: /Thanks/ })).toBeFocused();
    expect(sent().id).toBe(ids[0]);
    // The page's own console error for the aborted request is the only one.
    expect(unexpected(page, problems).filter((text) => !text.includes("Failed to load resource"))).toEqual([]);
  });

  test("sends the context of a data-feedback element, and nothing else", async ({ page, context }) => {
    await context.addCookies([{ name: "session", value: "private", url: SAME }]);
    await page.goto(`${SAME}/?q=private`);
    const sent = await intercept(page);
    const opener = page.getByRole("button", { name: "Something wrong with this paper?" });
    await opener.click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("radio", { name: "Something doesn’t work" })).toBeChecked();
    const preview = dialog.getByRole("region", { name: "What will be sent" });
    await expect(preview).toContainText("paper42");
    await expect(preview).toContainText("Page titlefeedback-kit with FastAPI");
    await dialog.getByRole("textbox", { name: "Message" }).fill("Wrong year");
    await dialog.getByRole("button", { name: "Send" }).click();
    await expect(dialog.getByRole("heading", { name: /Thanks/ })).toBeFocused();
    const { id, ...rest } = sent();
    const language = await page.evaluate(() => navigator.language);
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(rest).toEqual({
      app: "demo",
      kind: "problem",
      message: "Wrong year",
      page: "/",
      context: {
        title: "feedback-kit with FastAPI",
        width: `${page.viewportSize()!.width} px`,
        language,
        paper: "42",
      },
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

  test("shows a send under way when the form is opened again", async ({ page }) => {
    await page.goto(SAME);
    let answer = (): void => {};
    let requests = 0;
    await page.route("**/api/feedback", async (route: Route) => {
      requests++;
      await new Promise<void>((resolve) => (answer = resolve));
      await route.fulfill({ status: 201, contentType: "application/json", body: '{"id":"x"}' });
    });
    const opener = page.getByRole("button", { name: "Something wrong with this paper?" });
    await opener.click();
    const dialog = page.getByRole("dialog");
    const message = dialog.getByRole("textbox", { name: "Message" });
    await message.fill("Slow network");
    await dialog.getByRole("button", { name: "Send" }).click();
    await expect(dialog.getByRole("button", { name: "Sending…" })).toBeDisabled();
    await expect(message).not.toBeEditable();
    await dialog.getByRole("button", { name: "Close" }).click();
    await expect(dialog).toBeHidden();
    await opener.click();
    await expect(dialog.getByRole("button", { name: "Sending…" })).toBeVisible();
    answer();
    await expect(dialog.getByRole("heading", { name: /Thanks/ })).toBeFocused();
    expect(requests).toBe(1);
  });

  test("sends exactly what the preview shows, within the server's limits", async ({ page }) => {
    await page.goto(SAME);
    const sent = await intercept(page);
    const context = Object.fromEntries(Array.from({ length: 12 }, (_, n) => [`field ${n}`, "x".repeat(1200)]));
    await page.evaluate(
      (context) =>
        (window as unknown as { feedbackKit: { open: (o: object) => void } }).feedbackKit.open({
          context: { title: "Set by the app", "Copied\n": "page\vbreak", ...context },
        }),
      context,
    );
    const dialog = page.getByRole("dialog");
    const preview = dialog.getByRole("region", { name: "What will be sent" });
    await expect(preview).toContainText("titleSet by the app");
    await expect(preview).not.toContainText("Page title");
    await dialog.getByRole("textbox", { name: "Message" }).fill("Long context");
    const shown = await preview.locator("dd").allTextContents();
    await dialog.getByRole("button", { name: "Send" }).click();
    await expect(dialog.getByRole("heading", { name: /Thanks/ })).toBeVisible();
    const fields = sent().context as Record<string, string>;
    expect(Object.keys(fields)).toHaveLength(10);
    expect(fields.title).toBe("Set by the app");
    expect(fields.Copied).toBe("page break");
    expect(Math.max(...Object.values(fields).map((value) => value.length))).toBe(1000);
    for (const value of Object.values(fields)) expect(shown).toContain(value);
  });

  test("starts with the requested details and keeps only draft choices for unchanged values", async ({ page }) => {
    await page.goto(SAME);
    const sent = await intercept(page);
    const report = (search: string) =>
      page.evaluate((search) =>
        (window as unknown as { feedbackKit: { open: (o: object) => void } }).feedbackKit.open({
          details: { ref: "E42", search, code: "A1" },
          ticked: ["ref", "code", "unknown"],
        }), search);
    await report("graphs");
    const dialog = page.getByRole("dialog");
    const ref = dialog.getByRole("checkbox", { name: "ref: E42" });
    const search = dialog.getByRole("checkbox", { name: /search:/ });
    const preview = dialog.getByRole("region", { name: "What will be sent" });
    await expect(ref).toBeChecked();
    await expect(preview).toContainText("E42");
    await expect(search).not.toBeChecked();
    await ref.uncheck();
    await search.check();
    await dialog.getByRole("textbox", { name: "Message" }).fill("Broken link");
    await page.keyboard.press("Escape");
    await report("graphs");
    await expect(ref).not.toBeChecked();
    await expect(search).toBeChecked();
    await report("other");
    await expect(search).not.toBeChecked();
    await expect(preview).not.toContainText("E42");
    await dialog.getByRole("button", { name: "Send", exact: true }).click();
    await dialog.getByRole("button", { name: "Send more" }).click();
    expect(sent().context).toEqual({
      title: expect.any(String),
      width: expect.any(String),
      language: expect.any(String),
      code: "A1",
    });
    await expect(dialog.getByRole("checkbox", { checked: true })).toHaveCount(0);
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
    expect(sent().context).toEqual({
      title: expect.any(String),
      width: expect.any(String),
      language: expect.any(String),
      search: "graph networks",
    });
  });
});

test.describe("repeats", () => {
  test.skip(!SAME, "SAME is not set");

  test("waits as long as Retry-After says", async ({ page }) => {
    await page.goto(SAME);
    const times: number[] = [];
    await page.route("**/api/feedback", (route) => {
      times.push(Date.now());
      return times.length === 1
        ? route.fulfill({ status: 503, headers: { "Retry-After": "3" }, body: '{"error":"busy"}' })
        : route.fulfill({ status: 201, contentType: "application/json", body: '{"id":"x"}' });
    });
    await page.getByRole("button", { name: "Feedback", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("textbox", { name: "Message" }).fill("Busy?");
    await dialog.getByRole("button", { name: "Send" }).click();
    await expect(dialog.getByRole("heading", { name: /Thanks/ })).toBeFocused({ timeout: 10_000 });
    expect(times[1] - times[0]).toBeGreaterThanOrEqual(3_000);
  });
});

test.describe("other origin", () => {
  test.skip(!PAGE, "PAGE is not set");

  test("works from a script tag, in German", async ({ page }, info) => {
    test.skip(!["chromium-light-1280", "chromium-dark-320"].includes(info.project.name), "the visitor limit is 5");
    const problems = watch(page);
    await page.goto(`${PAGE}/cross.html`);
    await page.getByRole("button", { name: "Feedback", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Feedback senden" });
    await dialog.getByRole("textbox", { name: "Nachricht" }).fill("Funktioniert auch von hier.");
    const preview = dialog.getByRole("region", { name: "Das wird gesendet" });
    await expect(preview).toContainText("SeitentitelAndere Herkunft");
    await expect(preview).toContainText("Version1.2.3");
    await shot(page, "german");
    await dialog.getByRole("button", { name: "Senden" }).click();
    await expect(dialog.getByRole("heading", { name: "Danke, das Feedback wurde gesendet." })).toBeFocused();
    expect(unexpected(page, problems)).toEqual([]);
  });

  test("works installed from npm", async ({ page }, info) => {
    test.skip(!["chromium-light-320", "chromium-dark-1280"].includes(info.project.name), "the visitor limit is 5");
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
    const stored = committed(page);
    await dialog.getByRole("button", { name: "Send" }).click();
    await stored;
    await expect(dialog.getByRole("heading", { name: /Thanks/ })).toBeFocused();
    expect(unexpected(page, problems)).toEqual([]);
  });
});

test.describe("account", () => {
  test.skip(!PAGE, "PAGE is not set");

  test("uses the headers from opening only for contact and clears consent on an account switch", async ({ page }) => {
    await page.goto(`${PAGE}/npm.html?same`);
    const switchAccount = (token: string) => page.evaluate((token) => {
      const session = window as unknown as { headers?: Record<string, string> };
      session.headers ??= { "content-TYPE": "text/plain" };
      session.headers["X-Session"] = token;
    }, token);
    await switchAccount("first");
    const report = page.getByRole("button", { name: /Something wrong/ });
    await report.click();
    const tick = page.getByRole("checkbox", { name: /You may contact/ });
    await tick.check();
    const message = page.getByRole("textbox", { name: "Message" });
    await message.fill("Please write back.");
    await switchAccount("second");
    await intercept(page, 403);
    const request = page.waitForRequest("**/api/feedback");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    expect((await request).headers()).toMatchObject({ "x-session": "first", "content-type": "application/json" });
    await expect(page.getByRole("alert")).toContainText("Not sent");
    await page.keyboard.press("Escape");
    await report.click();
    await expect(message).toHaveValue("Please write back.");
    await expect(tick).not.toBeChecked();
    const anonymous = page.waitForRequest("**/api/feedback");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    expect((await anonymous).headers()).not.toHaveProperty("x-session");
  });

  test("does not offer account contact on another origin", async ({ page }) => {
    await page.goto(`${PAGE}/npm.html`);
    await page.evaluate(() => document.body.setAttribute("data-signed-in", ""));
    await page.getByRole("button", { name: /Something wrong/ }).click();
    await expect(page.getByRole("textbox", { name: /Email/ })).toBeVisible();
  });

  test("offers a signed-in person the account, and keeps the text when the session is over", async ({ page }) => {
    const problems = watch(page);
    await page.goto(`${PAGE}/npm.html?same`);
    await page.evaluate(() => document.body.setAttribute("data-signed-in", ""));
    const bodies: Record<string, unknown>[] = [];
    await page.route("**/api/feedback", (route) => {
      bodies.push(route.request().postDataJSON());
      return route.fulfill({ status: 401, contentType: "application/json", body: '{"error":"signed_out"}' });
    });
    await page.getByRole("button", { name: "Something wrong with this paper?" }).click();
    const dialog = page.getByRole("dialog");
    const preview = dialog.getByRole("region", { name: "What will be sent" });
    const message = dialog.getByRole("textbox", { name: "Message" });
    await expect(dialog.getByRole("textbox", { name: /Email/ })).toHaveCount(0);
    const tick = dialog.getByRole("checkbox", { name: /You may contact me about this/ });
    await expect(tick).not.toBeChecked();
    await tick.check();
    await expect(preview).toContainText("We use the email address of your account.");
    await message.fill("Please write back.");
    await fits(page);
    await shot(page, "account");
    await dialog.getByRole("button", { name: "Send" }).click();
    await expect(dialog.getByRole("alert")).toHaveText(
      "Not sent: you are no longer signed in. Send it without the tick, or copy your text before you sign in again.",
    );
    await expect(message).toHaveValue("Please write back.");
    const unsent = () => page.evaluate(() => (window as unknown as { unsent: () => boolean }).unsent());
    expect(await unsent()).toBe(true);
    // Not repeated, and only the yes: no address, no account.
    expect(bodies).toHaveLength(1);
    expect(bodies[0].contact).toBe(true);
    expect(bodies[0]).not.toHaveProperty("email");

    await page.unroute("**/api/feedback");
    const sent = await intercept(page);
    await tick.uncheck();
    await expect(preview).not.toContainText("your account");
    await dialog.getByRole("button", { name: "Try again" }).click();
    await expect(dialog.getByRole("heading", { name: /Thanks/ })).toBeFocused();
    expect(sent()).not.toHaveProperty("contact");
    expect(sent()).not.toHaveProperty("email");
    expect(sent().id).not.toBe(bodies[0].id);
    expect(await unsent()).toBe(false);
    expect(unexpected(page, problems).filter((text) => !text.includes("Failed to load resource"))).toEqual([]);
  });
});

test.describe("docker compose example", () => {
  test.skip(!COMPOSE, "COMPOSE is not set");

  test("stores through nginx", async ({ page }, info) => {
    test.skip(!["chromium-light-320", "chromium-dark-1280"].includes(info.project.name), "the visitor limit is 5");
    const problems = watch(page);
    await page.goto(COMPOSE);
    await page.getByRole("button", { name: "Something wrong with this paper?" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("textbox", { name: "Message" }).fill("Sent through the compose example.");
    const stored = committed(page);
    await dialog.getByRole("button", { name: "Send" }).click();
    await stored;
    await shot(page, "compose");
    expect(unexpected(page, problems)).toEqual([]);
  });

  test("repeats a lost answer, and the server stores it once", async ({ page }, info) => {
    test.skip(info.project.name !== "chromium-light-1280", "the visitor limit is 5");
    await page.goto(COMPOSE);
    const delivered: [string, number][] = [];
    await page.route("**/api/feedback", async (route) => {
      const id = route.request().postDataJSON().id;
      if (delivered.length) {
        delivered.push([id, 0]);
        return route.continue();
      }
      // The server stores it, but the answer never reaches the page.
      const response = await route.fetch();
      delivered.push([id, response.status()]);
      return route.abort("connectionreset");
    });
    await page.getByRole("button", { name: "Feedback", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("textbox", { name: "Message" }).fill("Lost answer");
    const confirmed = page.waitForResponse((response) => response.status() === 201);
    await dialog.getByRole("button", { name: "Send" }).click();
    await confirmed;
    await expect(dialog.getByRole("heading", { name: /Thanks/ })).toBeFocused();
    expect(delivered).toHaveLength(2);
    expect(delivered[0][1]).toBe(201);
    expect(delivered[1][0]).toBe(delivered[0][0]);
  });
});
