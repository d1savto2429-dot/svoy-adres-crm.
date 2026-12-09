// Full integration with the synthetic local preview. The actual CRM files are
// served as-is by Playwright; application reads and writes go to real localhost.
const {chromium, devices} = require("playwright");
const {randomBytes} = require("node:crypto");
const {readFileSync} = require("node:fs");
const path = require("node:path");
const {pathToFileURL} = require("node:url");
const assert = require("node:assert/strict");

const crmRoot = path.join(__dirname, "..");
const html = readFileSync(path.join(crmRoot, "index.html"), "utf8");
const script = readFileSync(path.join(crmRoot, "crm.js"), "utf8");
const previewPath = process.env.LOCAL_PREVIEW_DIR;
if (!previewPath || !path.isAbsolute(previewPath)) {
  throw new Error("Set LOCAL_PREVIEW_DIR to the absolute path of the synthetic preview module directory.");
}

async function run(browser, url, capability, name, viewportOptions) {
  const unexpected = [], pageErrors = [];
  const context = await browser.newContext({...viewportOptions, serviceWorkers: "block"});
  const crmUrl = url + "/crm-preview-ui/?local-preview=1";

  try {
    await context.route("**/*", route => {
      const current = new URL(route.request().url());
      const method = route.request().method();
      if (current.origin === url) {
        if (method === "GET" && current.href === crmUrl) {
          return route.fulfill({contentType: "text/html; charset=utf-8", body: html});
        }
        if (method === "GET" && current.pathname === "/crm-preview-ui/crm.js" && current.search === "") {
          return route.fulfill({contentType: "text/javascript; charset=utf-8", body: script});
        }
        if (method === "GET" && current.pathname === "/favicon.ico") {
          return route.fulfill({status: 204});
        }
        if (current.search === "" && ((method === "GET" && current.pathname === "/") ||
            (method === "POST" && ["/intake", "/crm-preview"].includes(current.pathname)))) {
          return route.continue();
        }
      }
      unexpected.push("Blocked a request outside the permitted synthetic preview routes.");
      return route.abort();
    });

    async function page() {
      const p = await context.newPage();
      p.setDefaultTimeout(7500);
      p.on("pageerror", error => pageErrors.push(error.message));
      return p;
    }

    async function login(p, credential) {
      await p.goto(crmUrl);
      await p.getByText(/^Локальный тест:/).waitFor();
      assert.equal(await p.locator("#email").isVisible(), false);
      await p.getByLabel("Временный ключ", {exact: true}).fill(credential);
      await p.getByRole("button", {name: "Войти", exact: true}).click();
    }

    const intake = await page();
    await intake.goto(url + "/");
    await intake.getByLabel("Услуга", {exact: true}).selectOption("rent-out");
    const posted = intake.waitForResponse(r => r.url() === url + "/intake" && r.request().method() === "POST");
    await intake.getByRole("button", {name: "Отправить", exact: true}).click();
    const response = await posted;
    assert.equal(response.status(), 201);
    const {applicationId} = await response.json();
    assert.match(applicationId, /^[a-f0-9-]{36}$/);
    await intake.getByText("Сервер подтвердил заявку: " + applicationId, {exact: true}).waitFor();

    const first = await page(), second = await page();
    await login(first, "0".repeat(64));
    await first.getByText("Неверный временный ключ.", {exact: true}).waitFor();
    assert.equal(await first.locator("#panel").isVisible(), false);
    await Promise.all([login(first, capability), login(second, capability)]);
    const idLabel = "ID тестовой заявки: " + applicationId;
    const findRow = p => p.locator("#rows article").filter({hasText: idLabel});
    const firstRow = findRow(first), secondRow = findRow(second);
    const firstTake = firstRow.getByRole("button", {name: "Взять в работу", exact: true});
    const secondTake = secondRow.getByRole("button", {name: "Взять в работу", exact: true});
    await Promise.all([firstTake.waitFor(), secondTake.waitFor()]);
    assert.equal(await first.locator("#password").inputValue(), "");
    assert.match(await firstRow.textContent(), /Новая/);
    const storage = await first.evaluate(() => [localStorage.length, sessionStorage.length]);
    assert.deepEqual(storage, [0, 0]);

    const waitAction = p => p.waitForResponse(r => r.url() === url + "/crm-preview" &&
      r.request().method() === "POST" && r.request().postDataJSON().action === "change");
    const saved = waitAction(first);
    await firstTake.click();
    const changed = await saved;
    assert.equal(changed.status(), 200);
    assert.deepEqual(changed.request().postDataJSON(), {
      action: "change", id: applicationId, take: true, expected_version: 0,
    });
    assert.deepEqual(await changed.json(), {ok: true, notified: false, status: "В работе", version: 1});
    await first.getByText("Сохранено в тестовой очереди. Уведомления не отправлялись.", {exact: true}).waitFor();
    assert.match(await firstRow.textContent(), /В работе/);
    assert.equal(await firstTake.count(), 0);

    const otherSaved = waitAction(second);
    await secondTake.click();
    assert.equal((await otherSaved).status(), 409);
    await second.getByText(/Запись уже изменилась/).waitFor();
    assert.match(await secondRow.textContent(), /В работе/);
    assert.equal(await secondTake.count(), 0);

    await first.locator("#logout").click();
    assert.equal(await first.locator("#rows").textContent(), "");
    assert.ok(await first.getByLabel("Временный ключ", {exact: true}).isVisible());
    assert.ok(await second.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    assert.deepEqual(unexpected, []);
    assert.deepEqual(pageErrors, []);
    console.log("PASS " + name + ": real form 201 → CRM same ID → take 200 → stale second session 409 → no notification");
    return applicationId;
  } finally {
    await context.close();
  }
}

async function main() {
  const {makeFixtureDatabase, previewServer, listenOnLoopback} = await import(
    pathToFileURL(path.join(previewPath, "preview.mjs")).href
  );
  const db = await makeFixtureDatabase();
  const capability = randomBytes(32).toString("hex");
  let server, browser;
  try {
    const version = (await db.query("SHOW server_version")).rows[0].server_version;
    assert.match(version, /^17\./);
    server = previewServer(db, {reviewCapability: capability, crmCompatibility: true});
    const url = await listenOnLoopback(server);
    assert.equal(server.address().address, "127.0.0.1");
    browser = await chromium.launch({
      ...(process.env.CHROMIUM_EXECUTABLE ? {executablePath: process.env.CHROMIUM_EXECUTABLE} : {}),
      args: ["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1", "--no-proxy-server"],
    });
    console.log("Chromium " + browser.version() + "; embedded PostgreSQL " + version + "; only 127.0.0.1.");
    const desktopId = await run(browser, url, capability, "desktop", {viewport: {width: 1366, height: 900}});
    const mobileId = await run(browser, url, capability, "mobile iPhone 13 viewport (Chromium)", devices["iPhone 13"]);
    assert.notEqual(desktopId, mobileId);
  } finally {
    await browser?.close();
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    await db.close();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
