// Browser acceptance for the real CRM entry point. All HTTP is intercepted.
const {chromium, devices} = require("playwright");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const origin = "https://crm.test";
const endpoint = "https://epdwenynvnhpdfsmcxlk.supabase.co/functions/v1/crm";
const root = path.join(__dirname, "..");
const html = fs.readFileSync(path.join(root, "index.html"), "utf8");
const script = fs.readFileSync(path.join(root, "crm.js"), "utf8");
const syntheticToken = "synthetic-browser-token";
const applicationId = "synthetic-app-1";
const fixture = {id: applicationId, service: "Покупка", status: "Новая", details: "Тестовая заявка"};
const client = {full_name: "Алёна Тестовая", phone: "8 (000) 555-23-23"};
const secondApplication = {id: "synthetic-app-2", service: "Аренда", status: "В работе",
  assigned_telegram_id: "synthetic-other-staff", details: "Тестовая аренда"};
const cors = {
  "access-control-allow-origin": origin,
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers": "authorization, content-type",
};
const defer = () => {
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  return {wait, release};
};

async function run(browser, options, mode) {
  const context = await browser.newContext({...options, serviceWorkers: "block"});
  const pending = new Map();
  const unexpected = [];
  const calls = [];
  let app = {...fixture, clients: client};
  let tasks = [];
  const pauseNext = action => {
    assert.ok(!pending.has(action));
    const hold = defer(), started = defer();
    pending.set(action, {...hold, started: started.release});
    return {
      async start() {
        let timer;
        try {
          await Promise.race([
            started.wait,
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(new Error("Did not see request: " + action)), 5000);
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
      },
      release: hold.release,
    };
  };

  try {
    await context.route("**/*", async route => {
      const request = route.request();
      const url = request.url();
      if (request.method() === "GET" && url === origin + "/") {
        return route.fulfill({contentType: "text/html; charset=utf-8", body: html});
      }
      if (request.method() === "GET" && url === origin + "/crm.js") {
        return route.fulfill({contentType: "text/javascript; charset=utf-8", body: script});
      }
      if (request.method() === "GET" && url === origin + "/favicon.ico") {
        return route.fulfill({status: 204});
      }
      if (url !== endpoint || !["POST", "OPTIONS"].includes(request.method())) {
        unexpected.push("Blocked unintended browser request");
        return route.abort();
      }
      if (request.method() === "OPTIONS") return route.fulfill({status: 204, headers: cors});
      const data = request.postDataJSON();
      const action = data?.action;
      calls.push(action);
      const authenticated = request.headers().authorization === "Bearer " + syntheticToken;
      let status = 200, json;
      if (action === "login" && data.email === "crm@example.invalid" && data.password === "synthetic-pass") {
        json = {token: syntheticToken};
      } else if (authenticated && action === "apps") {
        json = [{...app}, secondApplication];
      } else if (authenticated && action === "clients") {
        json = [client];
      } else if (authenticated && action === "tasks") {
        json = tasks.map(task => ({...task}));
      } else if (authenticated && action === "change" && data.id === applicationId && data.take === true) {
        app = {...app, status: "В работе", assigned_telegram_id: "synthetic-staff"};
        json = {ok: true, notified: true};
      } else if (authenticated && action === "change" && data.id === applicationId && data.status === "Завершена") {
        status = 409;
        json = {};
      } else if (authenticated && action === "task_add" && data.title === "Тестовая встреча" &&
                 data.due_at === "2026-12-10T12:15:00+07:00" && data.application_id === applicationId) {
        tasks = [{id: "synthetic-task-1", title: data.title, due_at: data.due_at}];
        json = {ok: true};
      } else if (authenticated && action === "task_done" && data.id === "synthetic-task-1") {
        tasks[0].completed_at = "2026-12-10T05:30:00Z";
        json = {ok: true};
      } else {
        unexpected.push("Unexpected synthetic API input: " + action);
        status = 400;
        json = {};
      }
      const gate = pending.get(action);
      if (gate) {
        pending.delete(action);
        gate.started();
        await gate.wait;
      }
      try {
        await route.fulfill({status, headers: cors, json});
      } catch (error) {
        if (!gate) throw error;
        // A logout may abort precisely the request that was held for the race test.
      }
    });

    const page = await context.newPage();
    page.on("pageerror", error => unexpected.push(error.message));
    page.setDefaultTimeout(5000);
    await page.goto(origin + "/");
    await page.locator("#email").fill("crm@example.invalid");
    await page.locator("#password").fill("synthetic-pass");
    await page.locator("#loginSubmit").evaluate(button => { button.click(); button.click(); });
    await page.getByText("Тестовая заявка").waitFor();
    assert.equal(calls.filter(action => action === "login").length, 1);
    assert.equal(await page.locator("#password").inputValue(), "");
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));

    const rows = page.locator("#rows");
    const count = page.locator("#listCount");
    const query = page.locator("#search");
    const status = page.locator("#filter");
    const service = page.locator("#serviceFilter");
    const assignment = page.locator("#assignmentFilter");
    const clear = page.locator("#clearFilters");
    assert.equal(await count.textContent(), "Показано: 2 из 2 загруженных.");

    await query.fill(mode === "desktop" ? "АЛЕНА" : "+7 (000) 555-23-23");
    await rows.getByText("Тестовая заявка").waitFor();
    assert.equal(await count.textContent(), "Показано: 1 из 2 загруженных.");
    await query.fill("synthetic-other-staff");
    await rows.getByText("По этим условиям ничего не найдено.").waitFor();
    assert.equal(await count.textContent(), "Показано: 0 из 2 загруженных.");
    await clear.click();
    await service.selectOption("Аренда");
    await status.selectOption("В работе");
    await assignment.selectOption("assigned");
    await rows.getByText("Тестовая аренда").waitFor();
    assert.equal(await count.textContent(), "Показано: 1 из 2 загруженных.");
    await assignment.selectOption("unassigned");
    assert.equal(await count.textContent(), "Показано: 0 из 2 загруженных.");
    await clear.click();
    assert.equal(await count.textContent(), "Показано: 2 из 2 загруженных.");

    if (mode === "desktop") {
      await service.selectOption("Покупка");
      await assignment.selectOption("unassigned");
      const save = pauseNext("change");
      const take = page.getByRole("button", {name: "Взять в работу", exact: true});
      await take.evaluate(button => { button.click(); button.click(); });
      await save.start();
      assert.equal(calls.filter(action => action === "change").length, 1);
      assert.ok(await take.isDisabled());
      save.release();
      await page.getByText("Сохранено. Клиент уведомлён.", {exact: true}).waitFor();
      assert.equal(await count.textContent(), "Показано: 0 из 2 загруженных.");
      assert.equal(await assignment.inputValue(), "unassigned");
      assert.equal(await service.inputValue(), "Покупка");
      await assignment.selectOption("assigned");
      await page.getByLabel("Статус заявки").selectOption("Завершена");
      await page.getByRole("button", {name: "Сохранить статус"}).click();
      await page.getByText(/Запись уже изменилась/).waitFor();
      assert.equal(await page.getByLabel("Статус заявки").inputValue(), "В работе");

      const old = pauseNext("apps");
      await page.locator("#apps").click();
      await old.start();
      await page.locator("#clients").click();
      await rows.getByText("Алёна Тестовая").waitFor();
      const response = page.waitForResponse(r => r.url() === endpoint && r.request().method() === "POST" &&
        r.request().postDataJSON().action === "apps");
      old.release();
      await (await response).finished();
      // Give the fetch callback once its complete response body is available.
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.equal(await page.locator("#heading").textContent(), "Клиенты");
      assert.match(await rows.textContent(), /Алёна Тестовая/);
      assert.doesNotMatch(await rows.textContent(), /Тестовая заявка|Тестовая аренда/);

      const afterLogout = pauseNext("apps");
      await page.locator("#apps").click();
      await afterLogout.start();
      const aborted = page.waitForEvent("requestfailed", {predicate: request => request.url() === endpoint &&
        request.method() === "POST" && request.postDataJSON().action === "apps"});
      await page.locator("#logout").click();
      afterLogout.release();
      await aborted;
      assert.ok(await page.locator("#login").isVisible());
      assert.equal(await page.locator("#rows").textContent(), "");
      assert.equal(await page.locator("#email").inputValue(), "");
    } else {
      await page.locator("#calendar").click();
      await page.getByText("Нет задач.", {exact: true}).waitFor();
      await page.locator("#kind").selectOption("meeting");
      await page.locator("#tasktitle").fill("Тестовая встреча");
      await page.locator("#taskdate").fill("2026-12-10T12:15");
      await page.locator("#taskapp").selectOption(applicationId);
      await page.locator("#taskSubmit").click();
      await page.getByText("Задача добавлена.", {exact: true}).waitFor();
      await page.getByText(/Тестовая встреча.*12:15/s).waitFor();
      await page.getByRole("button", {name: "Выполнено", exact: true}).click();
      await page.getByText("Задача выполнена.", {exact: true}).waitFor();
      assert.equal(calls.filter(action => action === "task_add").length, 1);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    }
    assert.deepEqual(unexpected, []);
    console.log("PASS " + mode + ": " + calls.join(" → "));
  } finally {
    await context.close();
  }
}

(async () => {
  const browser = await chromium.launch({
    ...(process.env.CHROMIUM_EXECUTABLE ? {executablePath: process.env.CHROMIUM_EXECUTABLE} : {}),
    args: ["--host-resolver-rules=MAP * ~NOTFOUND"],
  });
  try {
    console.log("Chromium " + browser.version());
    await run(browser, {viewport: {width: 1366, height: 900}}, "desktop");
    await run(browser, devices["iPhone 13"], "mobile Chromium viewport");
  } finally {
    await browser.close();
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
