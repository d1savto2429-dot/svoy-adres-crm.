const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const html = fs.readFileSync(path.join(root, "index.html"), "utf8");
const source = fs.readFileSync(path.join(root, "crm.js"), "utf8");
const submit = {preventDefault() {}};

class Element {
  constructor(tagName = "div") {
    this.tagName = tagName;
    this.children = [];
    this.dataset = {};
    this.value = "";
  }
  set textContent(value) {
    this.valueText = String(value);
    this.children = [];
  }
  get textContent() {
    return (this.valueText || "") + this.children.map(child => typeof child === "string" ? child : child.textContent).join("");
  }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.valueText = ""; this.children = children; }
  setAttribute() {}
  buttons(label) {
    return this.children.flatMap(child => typeof child === "string" ? [] :
      [...(child.tagName === "button" && child.textContent === label ? [child] : []), ...child.buttons(label)]);
  }
  querySelectorAll(selector) {
    assert.equal(selector, "[data-write]");
    return this.children.flatMap(child => typeof child === "string" ? [] :
      [...("write" in child.dataset ? [child] : []), ...child.querySelectorAll(selector)]);
  }
}

function boot({location, expectLocal = false, confirm = () => true} = {}) {
  const elements = {};
  for (const [, tag, attrs, id] of html.matchAll(/<([a-z][a-z0-9]*) ([^>]*?\bid="([^"]+)"[^>]*)>/gi)) {
    elements[id] = new Element(tag);
    elements[id].hidden = /\bhidden\b/.test(attrs);
    if (/\bdata-write\b/.test(attrs)) elements[id].dataset.write = "";
  }
  const $ = id => {
    assert.ok(Object.hasOwn(elements, id), "Missing element in production entry point: " + id);
    return elements[id];
  };
  $("panel").append($("rows"), $("taskform"));
  $("taskform").append($("taskSubmit"));
  $("taskform").reset = () => {
    for (const id of ["tasktitle", "taskdate", "taskplace", "taskapp"]) $(id).value = "";
    $("kind").value = "task";
  };
  const requests = [];
  vm.runInNewContext(source, {
    document: {getElementById: $, createElement: tag => new Element(tag)},
    AbortController,
    location,
    confirm,
    Option: class extends Element {
      constructor(label, value) { super("option"); this.textContent = label; this.value = value; }
    },
    fetch: (url, opts) => new Promise(resolve => {
      assert.equal(url, expectLocal ? "/crm-preview" : "https://epdwenynvnhpdfsmcxlk.supabase.co/functions/v1/crm");
      assert.equal(opts.method, "POST");
      assert.equal(opts.cache, "no-store");
      assert.equal(opts.credentials, "omit");
      const data = JSON.parse(opts.body);
      requests.push({
        data, signal: opts.signal, authorization: opts.headers.Authorization,
        resolve: (value, status = 200) => resolve({status, ok: status === 200, json: async () => value}),
      });
    }),
  });
  const flush = () => new Promise(setImmediate);
  const next = action => {
    const req = requests.shift();
    assert.equal(req?.data.action, action);
    return req;
  };
  async function login(token = "fictional-client-token") {
    $("email").value = "test@example.invalid";
    $("password").value = "fictional-password";
    const pending = $("form").onsubmit(submit);
    next("login").resolve({token});
    await flush();
    return {pending, apps: next("apps")};
  }
  async function loginAndLoad(apps = []) {
    const result = await login();
    result.apps.resolve(apps);
    await result.pending;
  }
  async function openCalendar(tasks = [], apps = []) {
    const pending = $("calendar").onclick();
    next("tasks").resolve(tasks);
    next("apps").resolve(apps);
    await pending;
  }
  return {$, next, requests, flush, login, loginAndLoad, openCalendar};
}

const application = {id: "synthetic-app-1", service: "Покупка", status: "Новая", details: "Тестовая заявка"};

test("index.html connects exactly the tested script and retains the CRM entry point", () => {
  assert.match(html, /<script src="\.\/crm\.js" defer><\/script>/);
  assert.doesNotMatch(html, /<script>(?!<\/script>)/);
  assert.match(html, /id="panel" hidden/);
  assert.match(html, /id="taskform" hidden/);
});

test("double sign-in is blocked, password is cleared, authenticated read uses bearer", async () => {
  const {$, next, requests, flush} = boot();
  $("email").value = " test@example.invalid ";
  $("password").value = "some-test-password";
  const first = $("form").onsubmit(submit);
  await $("form").onsubmit(submit);
  assert.equal($("loginSubmit").disabled, true);
  assert.equal(requests.length, 1);
  const req = next("login");
  assert.equal(req.data.email, "test@example.invalid");
  assert.equal(req.authorization, undefined);
  req.resolve({token: "synthetic-token"});
  await flush();
  const applications = next("apps");
  assert.equal(applications.authorization, "Bearer synthetic-token");
  applications.resolve([application]);
  await first;
  assert.equal($("password").value, "");
  assert.equal($("panel").hidden, false);
  assert.match($("rows").textContent, /Тестовая заявка/);
});

test("older response cannot replace a newer tab", async () => {
  const {$, login, next} = boot();
  const {pending, apps} = await login();
  const clients = $("clients").onclick();
  next("clients").resolve([{full_name: "Тестовый клиент"}]);
  await clients;
  apps.resolve([application]);
  await pending;
  assert.equal($("heading").textContent, "Клиенты");
  assert.match($("rows").textContent, /Тестовый клиент/);
  assert.doesNotMatch($("rows").textContent, /Тестовая заявка/);
});

test("logout aborts reads, clears previous records, and ignores late responses", async () => {
  const {$, loginAndLoad, next} = boot();
  await loginAndLoad([application]);
  $("tasktitle").value = "Не сохранять после выхода";
  const clients = $("clients").onclick();
  const request = next("clients");
  $("logout").onclick();
  assert.equal(request.signal.aborted, true);
  assert.equal($("tasktitle").value, "");
  assert.equal($("email").value, "");
  request.resolve([{full_name: "Поздний ответ"}]);
  await clients;
  assert.equal($("panel").hidden, true);
  assert.equal($("rows").textContent, "");
  assert.equal($("message").textContent, "");
});

test("HTTP 403 on a CRM read returns to sign-in and clears records", async () => {
  const {$, loginAndLoad, next} = boot();
  await loginAndLoad([application]);
  const pending = $("clients").onclick();
  next("clients").resolve(null, 403);
  await pending;
  assert.equal($("panel").hidden, true);
  assert.equal($("rows").textContent, "");
  assert.match($("message").textContent, /Доступ к CRM не подтверждён/);
});

test("two clicks on a write send one POST; HTTP 409 refreshes rather than claiming success", async () => {
  const {$, loginAndLoad, next, requests, flush} = boot();
  await loginAndLoad([application]);
  const [take] = $("rows").buttons("Взять в работу");
  const pending = take.onclick();
  await take.onclick();
  assert.equal(take.disabled, true);
  assert.equal(requests.length, 1);
  next("change").resolve(null, 409);
  await flush();
  next("apps").resolve([{...application, assigned_telegram_id: "synthetic-owner", status: "В работе"}]);
  await pending;
  assert.match($("rows").textContent, /В работе/);
  assert.match($("message").textContent, /Запись уже изменилась/);
  assert.doesNotMatch($("message").textContent, /Сохранено/);
});

test("malformed write acknowledgement does not report success and preserves task fields", async () => {
  const {$, loginAndLoad, openCalendar, next, requests} = boot();
  await loginAndLoad();
  await openCalendar();
  $("kind").value = "task";
  $("tasktitle").value = "Проверка календаря";
  $("taskdate").value = "2026-12-10T12:15";
  const pending = $("taskform").onsubmit(submit);
  await $("taskform").onsubmit(submit);
  assert.equal(requests.length, 1);
  const request = next("task_add");
  assert.equal(request.data.due_at, "2026-12-10T12:15:00+07:00");
  request.resolve({unrelated: true});
  await pending;
  assert.equal($("tasktitle").value, "Проверка календаря");
  assert.match($("message").textContent, /Подтверждение записи не получено/);
});

test("acknowledged task write is success even if refresh fails; calendar never shows an old list", async () => {
  const {$, loginAndLoad, openCalendar, next, flush} = boot();
  await loginAndLoad();
  await openCalendar([{id: "synthetic-t1", title: "Старая задача", due_at: "2026-12-11T12:15:00+07:00"}]);
  $("kind").value = "task";
  $("tasktitle").value = "Добавить задачу";
  $("taskdate").value = "2026-12-10T12:15";
  const pending = $("taskform").onsubmit(submit);
  next("task_add").resolve({ok: true});
  await flush();
  next("tasks").resolve(null, 500);
  next("apps").resolve([]);
  await pending;
  assert.equal($("tasktitle").value, "");
  assert.doesNotMatch($("rows").textContent, /Старая задача/);
  assert.match($("message").textContent, /Задача добавлена\. Список не обновился/);
});

test("confirmed status and notification are shown only after a positive acknowledgement", async () => {
  const {$, loginAndLoad, next, flush} = boot();
  await loginAndLoad([application]);
  const [take] = $("rows").buttons("Взять в работу");
  const pending = take.onclick();
  next("change").resolve({ok: true, notified: true});
  await flush();
  next("apps").resolve([{...application, assigned_telegram_id: "synthetic-owner", status: "В работе"}]);
  await pending;
  assert.match($("rows").textContent, /В работе/);
  assert.equal($("message").textContent, "Сохранено. Клиент уведомлён.");
});

test("logout invalidates a pending write even if the server responds after a later sign-in", async () => {
  const {$, loginAndLoad, next, requests} = boot();
  await loginAndLoad([application]);
  const [take] = $("rows").buttons("Взять в работу");
  const pending = take.onclick();
  const oldWrite = next("change");
  $("logout").onclick();
  await loginAndLoad([{...application, details: "Новый сеанс"}]);
  assert.equal(oldWrite.signal.aborted, true);
  oldWrite.resolve({ok: true, notified: true});
  await pending;
  assert.equal(requests.length, 0);
  assert.match($("rows").textContent, /Новый сеанс/);
  assert.doesNotMatch($("message").textContent, /Сохранено/);
});

test("inbox search uses visible data, and status/service/assignment filters combine", async () => {
  const {$, loginAndLoad} = boot();
  await loginAndLoad([
    {...application, id: "invisible-app-key", clients: {full_name: "Тестовый Алёна", phone: "8 (000) 555-23-23"}},
    {...application, service: "Аренда", status: "В работе", details: "Тестовая аренда", assigned_telegram_id: "hidden-staff"},
  ]);
  assert.match($("listCount").textContent, /2 из 2/);
  $("search").value = "алена";
  $("search").oninput();
  assert.match($("rows").textContent, /Тестовый Алёна/);
  assert.match($("listCount").textContent, /1 из 2/);
  $("search").value = "+7 000 555 2323";
  $("search").oninput();
  assert.match($("rows").textContent, /Тестовый Алёна/);
  $("search").value = "hidden-staff";
  $("search").oninput();
  assert.match($("rows").textContent, /ничего не найдено/);
  $("clearFilters").onclick();
  $("serviceFilter").value = "Аренда";
  $("filter").value = "В работе";
  $("assignmentFilter").value = "assigned";
  $("assignmentFilter").onchange();
  assert.match($("rows").textContent, /Тестовая аренда/);
  assert.match($("listCount").textContent, /1 из 2/);
  $("assignmentFilter").value = "unassigned";
  $("assignmentFilter").onchange();
  assert.match($("listCount").textContent, /0 из 2/);
  $("clearFilters").onclick();
  assert.match($("listCount").textContent, /2 из 2/);
});

const localPage = {protocol: "http:", hostname: "127.0.0.1", pathname: "/crm-preview-ui/", search: "?local-preview=1"};
const previewFixture = {...application, assigned: false, version: 0};
const previewKey = "f".repeat(64);

test("preview must be explicitly opted in on the exact loopback URL", async () => {
  for (const address of [
    {...localPage, hostname: "localhost"},
    {...localPage, hostname: "example.invalid"},
    {...localPage, protocol: "https:"},
    {...localPage, pathname: "/"},
    {...localPage, search: ""},
    {...localPage, search: "?local-preview=1&extra=1"},
  ]) {
    const {$, next} = boot({location: address});
    assert.equal($("localPreviewNotice").hidden, true);
    assert.equal($("email").disabled, undefined);
    const attempt = $("form").onsubmit(submit);
    next("login").resolve(null, 401);
    await attempt;
    assert.equal($("panel").hidden, true);
  }
});

test("restricted preview uses only the bearer and a versioned take; never claims notification", async () => {
  const {$, next, requests, flush} = boot({location: localPage, expectLocal: true});
  assert.equal($("localPreviewNotice").hidden, false);
  assert.equal($("email").disabled, true);
  $("password").value = "wrong format";
  await $("form").onsubmit(submit);
  assert.equal(requests.length, 0);
  assert.match($("message").textContent, /Неверный временный ключ/);
  $("password").value = previewKey;
  const login = $("form").onsubmit(submit);
  const proof = next("apps");
  assert.deepEqual(proof.data, {action: "apps"});
  assert.equal(proof.authorization, "Bearer " + previewKey);
  proof.resolve([previewFixture]);
  await flush();
  next("apps").resolve([previewFixture]);
  await login;
  assert.equal($("password").value, "");
  assert.match($("rows").textContent, /ID тестовой заявки: synthetic-app-1/);
  const [take] = $("rows").buttons("Взять в работу");
  const pending = take.onclick();
  const change = next("change");
  assert.deepEqual(change.data, {action: "change", id: previewFixture.id, take: true, expected_version: 0});
  assert.equal(change.authorization, "Bearer " + previewKey);
  change.resolve({ok: true, status: "В работе", version: 1, notified: false});
  await flush();
  next("apps").resolve([{...previewFixture, assigned: true, status: "В работе", version: 1}]);
  await pending;
  assert.match($("rows").textContent, /В работе/);
  assert.equal($("rows").buttons("Сохранить статус").length, 0);
  assert.equal($("message").textContent, "Сохранено в тестовой очереди. Уведомления не отправлялись.");
});

test("production take request retains v5 shape without expected_version", async () => {
  const {$, loginAndLoad, next} = boot();
  await loginAndLoad([application]);
  const pending = $("rows").buttons("Взять в работу")[0].onclick();
  const change = next("change");
  assert.deepEqual(change.data, {action: "change", id: application.id, take: true});
  change.resolve(null, 400);
  await pending;
});

const contactFixture = {...previewFixture, id: "00000000-0000-4000-8000-000000000001",
  assigned: true, version: 1, status: "В работе", first_contact_at: null, can_mark_first_contact: true};
const recordedAt = "2026-12-10T17:14:00.000Z";
const recordedFixture = {...contactFixture, first_contact_at: recordedAt, can_mark_first_contact: false};
const contactLabel = "Отметить первый контакт";

async function openContactPreview(items, options = {}) {
  const page = boot({location: localPage, expectLocal: true, ...options});
  page.$("password").value = previewKey;
  const opening = page.$("form").onsubmit(submit);
  page.next("apps").resolve(items);
  await page.flush();
  page.next("apps").resolve(items);
  await opening;
  return page;
}

test("first contact is hidden on v5 and old, unauthorized or malformed preview rows", async () => {
  const normal = boot();
  await normal.loginAndLoad([contactFixture, recordedFixture]);
  assert.equal(normal.$("rows").buttons(contactLabel).length, 0);
  assert.doesNotMatch(normal.$("rows").textContent, /Первый контакт:/);
  const local = await openContactPreview([
    {...previewFixture, id: contactFixture.id, status: "В работе", assigned: true},
    {...contactFixture, id: "not-an-id"},
    {...contactFixture, can_mark_first_contact: false},
    {...contactFixture, can_mark_first_contact: "true"},
    {...contactFixture, first_contact_at: undefined},
    {...contactFixture, first_contact_at: "2026-02-31T12:01:00Z"},
    {...contactFixture, status: "Новая", assigned: false},
  ]);
  assert.equal(local.$("rows").buttons(contactLabel).length, 0);
  assert.doesNotMatch(local.$("rows").textContent, /Первый контакт:/);
  assert.deepEqual(local.requests, []);
});

test("cancel or pending click cannot create a second contact request", async () => {
  const asked = [];
  let accepts = false;
  const page = await openContactPreview([contactFixture], {confirm(text) { asked.push(text); return accepts; }});
  const [mark] = page.$("rows").buttons(contactLabel);
  assert.ok(mark);
  assert.equal(mark.disabled, false);
  assert.equal(mark.onclick(), undefined);
  assert.deepEqual(page.requests, []);
  assert.match(asked[0], /уже связались с клиентом.*только в тестовой CRM.*Уведомления не отправляются/);
  accepts = true;
  const pending = mark.onclick();
  assert.equal(mark.disabled, true);
  assert.equal(mark.onclick(), undefined);
  assert.equal(asked.length, 2);
  assert.equal(page.requests.length, 1);
  assert.doesNotMatch(page.$("message").textContent, /Первый контакт отмечен/);
  const request = page.next("mark_first_contact");
  assert.deepEqual(request.data, {action: "mark_first_contact", id: contactFixture.id});
  assert.equal(request.authorization, "Bearer " + previewKey);
  request.resolve({ok: true, first_contact_at: recordedAt, replayed: false});
  await page.flush();
  page.next("apps").resolve([recordedFixture]);
  await pending;
  assert.equal(page.$("rows").buttons(contactLabel).length, 0);
  assert.match(page.$("rows").textContent, /Первый контакт: 11\.12\.2026,?\s+00:14 \(Новосибирск\)/);
  assert.equal(page.$("message").textContent, "Первый контакт отмечен. Уведомления не отправлялись.");
});

test("a replay can display the same first contact, not a new local timestamp", async () => {
  const page = await openContactPreview([contactFixture]);
  const pending = page.$("rows").buttons(contactLabel)[0].onclick();
  page.next("mark_first_contact").resolve({ok: true, first_contact_at: recordedAt, replayed: true});
  await page.flush();
  page.next("apps").resolve([recordedFixture]);
  await pending;
  assert.match(page.$("rows").textContent, /11\.12\.2026,?\s+00:14/);
  assert.equal(page.$("message").textContent, "Первый контакт уже был отмечен. Уведомления не отправлялись.");
});

test("HTTP errors or an invalid success receipt do not claim a saved contact", async () => {
  for (const [status, response, wanted] of [
    [400, null, /Сервер отклонил отметку/],
    [404, null, /Заявка больше недоступна/],
    [500, null, /Подтверждение отметки не получено/],
    [200, {ok: true}, /Подтверждение отметки не получено/],
    [200, {ok: true, first_contact_at: "2026-02-31T12:00:00Z", replayed: false}, /Подтверждение отметки не получено/],
    [200, {ok: true, first_contact_at: recordedAt, replayed: "false"}, /Подтверждение отметки не получено/],
  ]) {
    const page = await openContactPreview([contactFixture]);
    const [mark] = page.$("rows").buttons(contactLabel);
    const pending = mark.onclick();
    page.next("mark_first_contact").resolve(response, status);
    await pending;
    assert.equal(mark.disabled, false);
    assert.deepEqual(page.requests, []);
    assert.match(page.$("message").textContent, wanted);
    assert.doesNotMatch(page.$("message").textContent, /Первый контакт отмечен/);
  }
});

test("permission loss or expired session closes the preview without a contact receipt", async () => {
  for (const [status, wanted] of [[403, /Доступ к CRM не подтверждён/], [401, /Срок входа истёк/]]) {
    const page = await openContactPreview([contactFixture]);
    const pending = page.$("rows").buttons(contactLabel)[0].onclick();
    page.next("mark_first_contact").resolve(null, status);
    await pending;
    assert.equal(page.$("panel").hidden, true);
    assert.equal(page.$("rows").textContent, "");
    assert.match(page.$("message").textContent, wanted);
  }
});

test("logout aborts a pending contact confirmation and discards a late receipt", async () => {
  const page = await openContactPreview([contactFixture]);
  const pending = page.$("rows").buttons(contactLabel)[0].onclick();
  const request = page.next("mark_first_contact");
  page.$("logout").onclick();
  assert.equal(request.signal.aborted, true);
  request.resolve({ok: true, first_contact_at: recordedAt, replayed: false});
  await pending;
  assert.equal(page.$("rows").textContent, "");
  assert.equal(page.$("message").textContent, "");
  assert.deepEqual(page.requests, []);
});

const awaitDocs = "Ожидаем документы";
const inProgress = "В работе";
const statusFixture = {...recordedFixture, allowed_statuses: [awaitDocs]};
const waitingFixture = {...statusFixture, version: 2, status: awaitDocs, allowed_statuses: [inProgress]};

test("only a well-formed permitted loopback row shows its reversible next status", async () => {
  const normal = boot();
  await normal.loginAndLoad([{...statusFixture, assigned_telegram_id: "synthetic-staff"}]);
  assert.equal(normal.$("rows").buttons(awaitDocs).length, 0);
  assert.equal(normal.$("rows").buttons("Сохранить статус").length, 1);

  const local = await openContactPreview([
    recordedFixture,
    {...statusFixture, id: "not-an-id"},
    {...statusFixture, assigned: false},
    {...statusFixture, status: "Новая"},
    {...statusFixture, status: "Завершена"},
    {...statusFixture, version: "1"},
    {...statusFixture, version: 1.5},
    {...statusFixture, version: 0},
    {...statusFixture, version: -1},
    {...statusFixture, version: 2147483647},
    {...statusFixture, allowed_statuses: awaitDocs},
    {...statusFixture, allowed_statuses: []},
    {...statusFixture, allowed_statuses: [inProgress]},
    {...statusFixture, allowed_statuses: [awaitDocs, awaitDocs]},
    {...statusFixture, allowed_statuses: [awaitDocs, "Завершена"]},
    statusFixture,
    waitingFixture,
  ]);
  assert.equal(local.$("rows").buttons(awaitDocs).length, 1);
  assert.equal(local.$("rows").buttons(inProgress).length, 1);
  assert.equal(local.$("rows").buttons("Сохранить статус").length, 0);
  assert.deepEqual(local.requests, []);
});

test("status uses the exact preview payload, permits only one in-flight write, and preserves contact across refreshes", async () => {
  const page = await openContactPreview([statusFixture]);
  const [$forward] = page.$("rows").buttons(awaitDocs);
  assert.equal($forward.dataset.applicationStatusAction, awaitDocs);
  const forward = $forward.onclick();
  assert.equal($forward.disabled, true);
  assert.equal($forward.onclick(), undefined);
  assert.equal(page.requests.length, 1);
  assert.doesNotMatch(page.$("message").textContent, /Статус сохранён/);
  const request = page.next("set_application_status");
  assert.equal(request.authorization, "Bearer " + previewKey);
  assert.deepEqual(request.data, {action: "set_application_status", id: statusFixture.id, status: awaitDocs, expected_version: 1});
  request.resolve({ok: true, status: awaitDocs, version: 2, notified: false});
  await page.flush();
  page.next("apps").resolve([waitingFixture]);
  await forward;
  assert.equal(page.$("message").textContent, "Статус сохранён. Уведомления не отправлялись.");
  assert.match(page.$("rows").textContent, /Первый контакт: 11\.12\.2026,?\s+00:14/);
  assert.equal($forward.onclick(), undefined);

  const [$backward] = page.$("rows").buttons(inProgress);
  const backward = $backward.onclick();
  const returning = page.next("set_application_status");
  assert.deepEqual(returning.data, {action: "set_application_status", id: statusFixture.id, status: inProgress, expected_version: 2});
  returning.resolve({ok: true, status: inProgress, version: 3, notified: false});
  await page.flush();
  page.next("apps").resolve([{...statusFixture, version: 3}]);
  await backward;
  assert.match(page.$("rows").textContent, /Первый контакт: 11\.12\.2026,?\s+00:14/);
  assert.equal(page.requests.length, 0);
});

test("status conflicts refresh the authoritative row with no success receipt", async () => {
  const page = await openContactPreview([statusFixture]);
  const pending = page.$("rows").buttons(awaitDocs)[0].onclick();
  page.next("set_application_status").resolve(null, 409);
  await page.flush();
  page.next("apps").resolve([waitingFixture]);
  await pending;
  assert.match(page.$("message").textContent, /Запись уже изменилась/);
  assert.doesNotMatch(page.$("message").textContent, /Статус сохранён/);
  assert.equal(page.$("rows").buttons(awaitDocs).length, 0);
  assert.equal(page.$("rows").buttons(inProgress).length, 1);
});

test("errors and malformed status acknowledgements never show a false save or notification", async () => {
  const exact = {ok: true, status: awaitDocs, version: 2, notified: false};
  for (const [http, reply, pattern] of [
    [400, null, /Сервер отклонил смену статуса/],
    [422, null, /Сервер отклонил смену статуса/],
    [404, null, /Заявка больше недоступна/],
    [500, null, /Смена статуса не подтверждена/],
    [200, {ok: true}, /Смена статуса не подтверждена/],
    [200, {...exact, status: inProgress}, /Смена статуса не подтверждена/],
    [200, {...exact, version: 1}, /Смена статуса не подтверждена/],
    [200, {...exact, version: 3}, /Смена статуса не подтверждена/],
    [200, {...exact, version: "2"}, /Смена статуса не подтверждена/],
    [200, {...exact, notified: true}, /Смена статуса не подтверждена/],
    [200, {...exact, debug: true}, /Смена статуса не подтверждена/],
  ]) {
    const page = await openContactPreview([statusFixture]);
    const [button] = page.$("rows").buttons(awaitDocs);
    const pending = button.onclick();
    page.next("set_application_status").resolve(reply, http);
    await pending;
    assert.match(page.$("message").textContent, pattern);
    assert.doesNotMatch(page.$("message").textContent, /Статус сохранён|Клиент уведомлён/);
    assert.equal(button.disabled, false);
    assert.deepEqual(page.requests, []);
  }
});

test("permission loss and logout cannot retain an application status write in the preview", async () => {
  const page = await openContactPreview([statusFixture]);
  const denied = page.$("rows").buttons(awaitDocs)[0].onclick();
  page.next("set_application_status").resolve(null, 403);
  await denied;
  assert.equal(page.$("panel").hidden, true);
  assert.match(page.$("message").textContent, /Доступ к CRM не подтверждён/);

  const second = await openContactPreview([statusFixture]);
  const pending = second.$("rows").buttons(awaitDocs)[0].onclick();
  const request = second.next("set_application_status");
  second.$("logout").onclick();
  assert.equal(request.signal.aborted, true);
  request.resolve({ok: true, status: awaitDocs, version: 2, notified: false});
  await pending;
  assert.equal(second.$("rows").textContent, "");
  assert.equal(second.$("message").textContent, "");
  assert.deepEqual(second.requests, []);
});

test("waiting for documents still permits the first-contact marker only with the separate grant", async () => {
  const row = {...waitingFixture, first_contact_at: null, can_mark_first_contact: true};
  const page = await openContactPreview([row, {...row, can_mark_first_contact: false}]);
  assert.equal(page.$("rows").buttons(contactLabel).length, 1);
  const pending = page.$("rows").buttons(contactLabel)[0].onclick();
  const request = page.next("mark_first_contact");
  assert.deepEqual(request.data, {action: "mark_first_contact", id: waitingFixture.id});
  request.resolve({ok: true, first_contact_at: recordedAt, replayed: false});
  await page.flush();
  page.next("apps").resolve([waitingFixture]);
  await pending;
  assert.equal(page.$("rows").buttons(contactLabel).length, 0);
  assert.equal(page.$("rows").buttons(inProgress).length, 1);
});

test("live v5 status form continues sending the original change action without a revision", async () => {
  const page = boot();
  const row = {...statusFixture, assigned_telegram_id: "synthetic-staff"};
  await page.loginAndLoad([row]);
  assert.equal(page.$("rows").buttons(awaitDocs).length, 0);
  const select = page.$("rows").children[0].children.find(element => element.tagName === "select");
  select.value = awaitDocs;
  const pending = page.$("rows").buttons("Сохранить статус")[0].onclick();
  const request = page.next("change");
  assert.deepEqual(request.data, {action: "change", id: row.id, status: awaitDocs});
  request.resolve({ok: true, notified: true});
  await page.flush();
  page.next("apps").resolve([{...row, status: awaitDocs}]);
  await pending;
  assert.equal(page.$("message").textContent, "Сохранено. Клиент уведомлён.");
});

const meetingLabel = "Назначить встречу";
const meetingInputLabel = "Дата и время встречи (Новосибирск)";
const meetingLocal = "2026-12-11T00:14";
const meetingAt = "2026-12-10T17:14:00.000Z";
const meetingFixture = {...statusFixture, meeting_at: null, can_schedule_meeting: true};
const appointment = {...meetingFixture, status: "Назначена встреча", version: 2,
  can_schedule_meeting: false, meeting_at: meetingAt, allowed_statuses: []};
const meetingReceipt = {ok: true, status: appointment.status, version: 2, meeting_at: meetingAt, notified: false};
const meetingInput = (page, card = 0) => page.$("rows").children[card].children
  .find(node => node.tagName === "label")?.children
  .find(node => node.tagName === "input" && Object.hasOwn(node.dataset, "meetingLocal"));

test("the date and booking control appear only with a valid loopback meeting grant", async () => {
  const variants = [
    statusFixture,
    {...meetingFixture, can_schedule_meeting: false},
    {...meetingFixture, can_schedule_meeting: "true"},
    {...meetingFixture, meeting_at: undefined},
    {...meetingFixture, meeting_at: "2026-02-31T12:00:00.000Z"},
    {...meetingFixture, meeting_at: meetingAt},
    {...meetingFixture, assigned: false},
    {...meetingFixture, id: "not-a-uuid"},
    {...meetingFixture, version: "1"},
    {...meetingFixture, version: -1},
    {...meetingFixture, version: 0},
    {...meetingFixture, version: 1.5},
    {...meetingFixture, version: 2147483647},
    {...meetingFixture, status: awaitDocs},
    {...meetingFixture, status: "Завершена"},
    {...appointment, can_schedule_meeting: true},
    {...appointment, meeting_at: "2026-12-10T17:14:00Z"},
  ];
  const page = await openContactPreview([...variants, meetingFixture]);
  assert.equal(page.$("rows").buttons(meetingLabel).length, 1);
  assert.match(page.$("rows").textContent, /Дата и время встречи \(Новосибирск\)/);
  assert.doesNotMatch(page.$("rows").textContent, /Встреча:/);
  const control = meetingInput(page, variants.length);
  assert.equal(control.type, "datetime-local");
  assert.equal(control.step, "60");
  assert.equal(control.value, "");
  assert.equal(control.disabled, false);
  assert.deepEqual(page.requests, []);
});

test("booking validates the wall-clock minute, prevents repeated writes, and displays the stored meeting in Novosibirsk", async () => {
  const page = await openContactPreview([meetingFixture]);
  const [button] = page.$("rows").buttons(meetingLabel);
  assert.ok(Object.hasOwn(button.dataset, "meetingAction"));
  const input = meetingInput(page);
  assert.equal(page.$("rows").children[0].children.find(node => node.tagName === "label").textContent, meetingInputLabel);
  for (const bad of ["", "2026-02-29T00:14", "2026-12-10T25:30", "2026-12-10T17:14Z",
    "2026-12-10T17:14:30", "0000-12-10T17:14", "2026-12-10 17:14"]) {
    input.value = bad;
    assert.equal(button.onclick(), undefined);
    assert.match(page.$("message").textContent, /Укажите корректные дату и время встречи по Новосибирску/);
    assert.deepEqual(page.requests, []);
  }
  input.value = meetingLocal;
  const pending = button.onclick();
  assert.equal(button.disabled, true);
  assert.equal(input.disabled, true);
  assert.equal(button.onclick(), undefined);
  assert.equal(page.requests.length, 1);
  assert.doesNotMatch(page.$("message").textContent, /Встреча назначена/);
  const req = page.next("schedule_meeting");
  assert.equal(req.authorization, "Bearer " + previewKey);
  assert.deepEqual(req.data, {action: "schedule_meeting", id: meetingFixture.id, scheduled_local: meetingLocal, expected_version: 1});
  req.resolve(meetingReceipt);
  await page.flush();
  assert.doesNotMatch(page.$("message").textContent, /Встреча назначена/);
  page.next("apps").resolve([appointment]);
  await pending;
  assert.equal(page.$("message").textContent, "Встреча назначена. Уведомления не отправлялись.");
  assert.match(page.$("rows").textContent, /Встреча: 11\.12\.2026,?\s+00:14 \(Новосибирск\)/);
  assert.match(page.$("rows").textContent, /Первый контакт:/);
  assert.equal(page.$("rows").buttons(meetingLabel).length, 0);
  const rendered = page.$("rows").children[0].children.flatMap(node => node.children ?? []).find(node =>
    node.tagName === "time" && Object.hasOwn(node.dataset, "meetingAt"));
  assert.equal(rendered.dateTime, meetingAt);
  assert.equal(meetingInput(page), undefined);
  assert.deepEqual(page.requests, []);
});

test("a booking conflict refreshes server history instead of claiming the stale write", async () => {
  const page = await openContactPreview([meetingFixture]);
  meetingInput(page).value = meetingLocal;
  const pending = page.$("rows").buttons(meetingLabel)[0].onclick();
  page.next("schedule_meeting").resolve(null, 409);
  await page.flush();
  page.next("apps").resolve([appointment]);
  await pending;
  assert.match(page.$("message").textContent, /Запись уже изменилась/);
  assert.doesNotMatch(page.$("message").textContent, /Встреча назначена/);
  assert.equal(page.$("rows").buttons(meetingLabel).length, 0);
  assert.match(page.$("rows").textContent, /Встреча: 11\.12\.2026,?\s+00:14/);
});

test("booking errors and malformed or mismatched receipts never imply that a meeting was scheduled", async () => {
  for (const [http, reply, wanted] of [
    [400, null, /Сервер отклонил дату или назначение встречи/],
    [422, null, /Сервер отклонил дату или назначение встречи/],
    [404, null, /Заявка больше недоступна/],
    [500, null, /Назначение встречи не подтверждено/],
    [200, {ok: true}, /Назначение встречи не подтверждено/],
    [200, {...meetingReceipt, status: inProgress}, /Назначение встречи не подтверждено/],
    [200, {...meetingReceipt, version: 3}, /Назначение встречи не подтверждено/],
    [200, {...meetingReceipt, version: "2"}, /Назначение встречи не подтверждено/],
    [200, {...meetingReceipt, notified: true}, /Назначение встречи не подтверждено/],
    [200, {...meetingReceipt, debug: true}, /Назначение встречи не подтверждено/],
    [200, {...meetingReceipt, meeting_at: null}, /Назначение встречи не подтверждено/],
    [200, {...meetingReceipt, meeting_at: "2026-12-10T17:14:00Z"}, /Назначение встречи не подтверждено/],
    [200, {...meetingReceipt, meeting_at: "2026-12-11T00:14:00.000+07:00"}, /Назначение встречи не подтверждено/],
    [200, {...meetingReceipt, meeting_at: "2026-12-10T17:14:30.000Z"}, /Назначение встречи не подтверждено/],
    [200, {...meetingReceipt, meeting_at: "2026-12-10T17:15:00.000Z"}, /Назначение встречи не подтверждено/],
  ]) {
    const page = await openContactPreview([meetingFixture]);
    const input = meetingInput(page);
    input.value = meetingLocal;
    const [button] = page.$("rows").buttons(meetingLabel);
    const pending = button.onclick();
    page.next("schedule_meeting").resolve(reply, http);
    await pending;
    assert.match(page.$("message").textContent, wanted);
    assert.doesNotMatch(page.$("message").textContent, /Встреча назначена|Клиент уведомлён/);
    assert.equal(button.disabled, false);
    assert.equal(input.disabled, false);
    assert.equal(input.value, meetingLocal);
    assert.deepEqual(page.requests, []);
  }
});

test("denied booking or logout cannot leave a late success in the preview", async () => {
  const page = await openContactPreview([meetingFixture]);
  meetingInput(page).value = meetingLocal;
  const denied = page.$("rows").buttons(meetingLabel)[0].onclick();
  page.next("schedule_meeting").resolve(null, 403);
  await denied;
  assert.equal(page.$("panel").hidden, true);
  assert.match(page.$("message").textContent, /Доступ к CRM не подтверждён/);
  const second = await openContactPreview([meetingFixture]);
  meetingInput(second).value = meetingLocal;
  const pending = second.$("rows").buttons(meetingLabel)[0].onclick();
  const request = second.next("schedule_meeting");
  second.$("logout").onclick();
  assert.equal(request.signal.aborted, true);
  request.resolve(meetingReceipt);
  await pending;
  assert.equal(second.$("rows").textContent, "");
  assert.equal(second.$("message").textContent, "");
  assert.deepEqual(second.requests, []);
});

test("a scheduled meeting is not first contact; an assigned actor needs the separate grant to mark it", async () => {
  const row = {...appointment, first_contact_at: null, can_mark_first_contact: true};
  const page = await openContactPreview([
    row, {...row, can_mark_first_contact: false}, {...row, assigned: false},
  ]);
  assert.equal(page.$("rows").buttons(contactLabel).length, 1);
  assert.doesNotMatch(page.$("rows").textContent, /Первый контакт:/);
  const pending = page.$("rows").buttons(contactLabel)[0].onclick();
  const req = page.next("mark_first_contact");
  assert.deepEqual(req.data, {action: "mark_first_contact", id: row.id});
  req.resolve({ok: true, first_contact_at: recordedAt, replayed: false});
  await page.flush();
  page.next("apps").resolve([appointment]);
  await pending;
  assert.match(page.$("rows").textContent, /Встреча:/);
  assert.match(page.$("rows").textContent, /Первый контакт:/);
});

test("v5 keeps the original meeting status action and never displays loopback booking fields", async () => {
  const normal = boot();
  const legacy = {...meetingFixture, assigned_telegram_id: "synthetic-staff"};
  await normal.loginAndLoad([legacy]);
  assert.equal(normal.$("rows").buttons(meetingLabel).length, 0);
  assert.equal(meetingInput(normal), undefined);
  const select = normal.$("rows").children[0].children.find(node => node.tagName === "select");
  select.value = appointment.status;
  const pending = normal.$("rows").buttons("Сохранить статус")[0].onclick();
  const request = normal.next("change");
  assert.deepEqual(request.data, {action: "change", id: legacy.id, status: appointment.status});
  request.resolve({ok: true, notified: false});
  await normal.flush();
  normal.next("apps").resolve([{...legacy, ...appointment}]);
  await pending;
  assert.doesNotMatch(normal.$("rows").textContent, /Встреча:/);
  assert.equal(normal.$("message").textContent, "Сохранено. Уведомление не подтверждено.");
});

const sharedCalendarPage = {...localPage, search: "?local-preview=1&calendar=1"};
const sharedMeeting = {
  application_id: contactFixture.id, meeting_at: "2026-12-12T17:10:00.000Z",
  service: "Аренда — Сдать", assignee_label: "Сотрудник 1 (тест)",
};
const existingTask = { title:"Звонок по объекту", due_at:"2026-12-13T06:00:00.000Z", completed_at:"2026-12-13T07:00:00.000Z" };
function requestSharedCalendar(page, meetings, code = 200) {
  const wait = page.$("calendar").onclick();
  page.next("tasks").resolve([existingTask]);
  page.next("apps").resolve([]);
  page.next("list_meetings").resolve(meetings,code);
  return wait;
}

test("shared calendar shows the saved meeting on its Novosibirsk date without replacing existing tasks", async () => {
  const page=await openContactPreview([], {location:sharedCalendarPage});
  await requestSharedCalendar(page,[sharedMeeting]);
  const rows=page.$("rows");
  assert.match(rows.textContent,/Встречи агентства/);
  assert.match(rows.textContent,/Ответственный: Сотрудник 1/);
  assert.match(rows.textContent,/13\.12\.2026.*00:10/);
  assert.match(rows.textContent,/Звонок по объекту/);
  assert.equal(rows.children.filter(r=>r.dataset.calendarMeeting===sharedMeeting.application_id).length,1);
  await requestSharedCalendar(page,[]);
  assert.match(rows.textContent,/Нет назначенных встреч/);
  assert.doesNotMatch(rows.textContent,/Аренда/);
});

test("duplicate or malformed meeting data cannot impersonate a valid calendar, existing tasks remain visible", async () => {
  const page=await openContactPreview([], {location:sharedCalendarPage});
  for(const [rows,code] of [
    [[sharedMeeting,sharedMeeting],200],
    [[{...sharedMeeting,meeting_at:"2026-12-32T17:10:00.000Z"}],200],
    [null,503],
  ]) {
    await requestSharedCalendar(page,rows,code);
    assert.match(page.$("rows").textContent,/Не удалось загрузить встречи/);
    assert.match(page.$("rows").textContent,/Звонок по объекту/);
    assert.doesNotMatch(page.$("rows").textContent,/Ответственный/);
  }
});

test("calendar reply arriving after logout never paints meetings", async () => {
  const page=await openContactPreview([], {location:sharedCalendarPage});
  const load=page.$("calendar").onclick();
  page.next("tasks").resolve([existingTask]);
  page.next("apps").resolve([]);
  const late=page.next("list_meetings");
  page.$("logout").onclick();
  late.resolve([sharedMeeting]);
  await load;
  assert.equal(page.$("rows").textContent,"");
  assert.equal(page.$("panel").hidden,true);
});

test("property link appears only in the exact local catalog mode with valid server data", async () => {
  const row = {...contactFixture, property:{id:"00000000-0000-4000-8000-000000000101",title:"Учебная квартира"}};
  const linkMode = {...localPage,search:"?local-preview=1&calendar=1&catalog=1"};
  const page = await openContactPreview([row],{location:linkMode});
  assert.match(page.$("rows").textContent,/Объект аренды: Учебная квартира/);
  const oldMode = await openContactPreview([row],{location:sharedCalendarPage});
  assert.doesNotMatch(oldMode.$("rows").textContent,/Объект аренды/);
  const invalid = await openContactPreview([{...row,property:{...row.property,id:"not-a-property"}}],{location:linkMode});
  assert.doesNotMatch(invalid.$("rows").textContent,/Объект аренды/);
});
