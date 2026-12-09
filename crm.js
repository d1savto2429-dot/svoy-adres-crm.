(() => {
  "use strict";

  // Keep the existing API everywhere except the explicit loopback-only fixture page.
  const address = globalThis.location;
  const localPreview = address?.protocol === "http:" && address.hostname === "127.0.0.1" &&
    address.pathname === "/crm-preview-ui/" && address.search === "?local-preview=1";
  const endpoint = localPreview ? "/crm-preview" : "https://epdwenynvnhpdfsmcxlk.supabase.co/functions/v1/crm";
  const $ = id => document.getElementById(id);
  const statuses = ["Новая", "В работе", "Ожидаем документы", "Назначена встреча", "Завершена", "Отменена"];
  const activeStatuses = new Set(statuses.slice(1, 4));
  const headings = {apps: "Заявки", clients: "Клиенты", tasks: "Календарь и задачи"};

  let token = "";
  let items = [];
  let mode = "apps";
  let session = 0;
  let view = 0;
  let controller = new AbortController();
  let loginPending = false;
  let writePending = false;
  let listReady = false;

  function announce(message) {
    $("message").textContent = message;
  }

  function current(s, v) {
    return s === session && v === view;
  }

  function syncControls() {
    $("loginSubmit").disabled = loginPending;
    for (const button of $("panel").querySelectorAll("[data-write]")) {
      button.disabled = !listReady || writePending;
    }
  }

  function resetSession(message = "") {
    session++;
    view++;
    controller.abort();
    controller = new AbortController();
    token = "";
    items = [];
    mode = "apps";
    loginPending = false;
    writePending = false;
    listReady = false;
    $("email").value = "";
    $("password").value = "";
    $("search").value = "";
    clearListFilters();
    setListVisibility(false);
    $("heading").textContent = "";
    $("rows").replaceChildren();
    $("stats").replaceChildren();
    $("taskform").reset();
    $("taskapp").replaceChildren(new Option("Без заявки", ""));
    $("taskform").hidden = true;
    $("panel").hidden = true;
    $("login").hidden = false;
    syncControls();
    announce(message);
  }

  class ApiError extends Error {
    constructor(status) {
      super("CRM request failed");
      this.status = status;
    }
  }

  async function api(action, body, requestSession = session, candidateToken) {
    const bearer = candidateToken ?? token;
    const response = await fetch(endpoint, {
      method: "POST",
      cache: "no-store",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      redirect: "error",
      signal: controller.signal,
      headers: {"Content-Type": "application/json", ...(bearer ? {Authorization: "Bearer " + bearer} : {})},
      body: JSON.stringify({action, ...body}),
    });
    if (requestSession !== session) return null;
    if (!response.ok) {
      if (action !== "login" && candidateToken === undefined && (response.status === 401 || response.status === 403)) {
        resetSession(response.status === 401
          ? "Срок входа истёк. Войдите снова."
          : "Доступ к CRM не подтверждён. Войдите снова.");
      }
      throw new ApiError(response.status);
    }
    return response.json();
  }

  function card(lines) {
    const article = document.createElement("article");
    const text = document.createElement("p");
    text.textContent = lines.filter(value => value != null && value !== "").join("\n");
    article.append(text);
    return article;
  }

  function writeButton(label, handler) {
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.write = "";
    button.textContent = label;
    button.onclick = handler;
    return button;
  }

  function setListVisibility(visible) {
    $("search").hidden = !visible;
    $("listTools").hidden = !visible || mode !== "apps";
    $("listCount").hidden = !visible;
    if (!visible) $("listCount").textContent = "";
  }

  function clearListFilters() {
    $("search").value = "";
    $("filter").value = "";
    $("serviceFilter").value = "";
    $("assignmentFilter").value = "";
  }

  function setServiceOptions(applications, previousValue = "") {
    const services = [...new Set(applications.map(app => app.service)
      .filter(value => typeof value === "string" && value.trim()))]
      .sort((a, b) => a.localeCompare(b, "ru", {sensitivity: "base"}));
    $("serviceFilter").replaceChildren(new Option("Все услуги", ""),
      ...services.map(service => new Option(service, service)));
    $("serviceFilter").value = services.includes(previousValue) ? previousValue : "";
  }

  function normalized(value) {
    return String(value ?? "").normalize("NFKC").toLocaleLowerCase("ru")
      .replace(/ё/g, "е").replace(/\s+/g, " ").trim();
  }

  function phoneDigits(value) {
    const digits = String(value ?? "").replace(/\D/g, "");
    return digits.length === 11 && digits.startsWith("8") ? "7" + digits.slice(1) : digits;
  }

  function searchMatches(item, query) {
    if (!query) return true;
    const client = mode === "apps" ? item.clients : item;
    const fields = [client?.full_name, client?.phone];
    if (mode === "apps") fields.push(item.service, item.status, item.details);
    if (fields.some(value => normalized(value).includes(query))) return true;
    const digits = phoneDigits(query);
    return /^[+\d\s().-]+$/.test(query) && digits.length >= 3 &&
      phoneDigits(client?.phone).includes(digits);
  }

  function isAssigned(item) {
    return localPreview ? item.assigned === true : Boolean(item.assigned_telegram_id);
  }

  function renderList() {
    if (!token || !listReady || mode === "tasks") return;
    const query = normalized($("search").value);
    const status = $("filter").value;
    const service = $("serviceFilter").value;
    const assignment = $("assignmentFilter").value;
    const data = items.filter(item => searchMatches(item, query) && (mode !== "apps" ||
      ((!status || item.status === status) && (!service || item.service === service) &&
       (!assignment || isAssigned(item) === (assignment === "assigned")))));
    $("listCount").textContent = "Показано: " + data.length + " из " + items.length + " загруженных.";
    $("clearFilters").disabled = !(query || status || service || assignment);
    setListVisibility(true);
    $("stats").replaceChildren();
    if (mode === "apps") {
      const counts = [
        ["Всего в списке", items.length],
        ["Новые", items.filter(item => item.status === "Новая").length],
        ["Активные", items.filter(item => activeStatuses.has(item.status)).length],
        ["Завершённые", items.filter(item => item.status === "Завершена").length],
      ];
      for (const [label, count] of counts) {
        const container = document.createElement("div");
        const number = document.createElement("strong");
        number.textContent = count;
        container.append(number, label);
        $("stats").append(container);
      }
    }

    $("rows").replaceChildren();
    const renderedSession = session, renderedView = view;
    for (const item of data) {
      const article = card(mode === "apps"
        ? [item.service, item.status, item.details]
        : [item.full_name, item.phone]);
      if (mode === "apps") {
        const contact = document.createElement("p");
        contact.textContent = [item.clients?.full_name, item.clients?.phone].filter(Boolean).join(" · ");
        article.append(contact);
        if (localPreview) {
          const previewId = document.createElement("p");
          previewId.dataset.previewApplicationId = item.id;
          previewId.textContent = "ID тестовой заявки: " + item.id;
          article.append(previewId);
        }
        if (!isAssigned(item) && item.status === "Новая" && (!localPreview || item.version === 0)) {
          article.append(writeButton("Взять в работу", () => {
            if (current(renderedSession, renderedView)) return change(item.id, localPreview ? {take: true, expected_version: item.version} : {take: true});
          }));
        }
        if (!localPreview && isAssigned(item)) {
          const select = document.createElement("select");
          select.setAttribute("aria-label", "Статус заявки");
          for (const status of statuses) select.append(new Option(status, status));
          select.value = item.status;
          article.append(select, writeButton("Сохранить статус", () => {
            if (current(renderedSession, renderedView) && statuses.includes(select.value)) {
              return change(item.id, {status: select.value});
            }
          }));
        }
      }
      $("rows").append(article);
    }
    if (!data.length) $("rows").append(card([items.length ? "По этим условиям ничего не найдено." : "Нет записей."]));
    syncControls();
  }

  function renderCalendar(tasks, apps) {
    const renderedSession = session, renderedView = view;
    $("taskform").hidden = false;
    $("taskapp").replaceChildren(new Option("Без заявки", ""));
    for (const app of apps) $("taskapp").append(new Option(app.service + " — " + app.status, app.id));
    for (const task of tasks) {
      const due = new Date(task.due_at);
      const article = card([
        task.title, due.toLocaleString("ru-RU", {timeZone: "Asia/Novosibirsk"}),
        task.location, task.applications?.service,
        task.completed_at ? "Выполнено" : due < Date.now() ? "Просрочено" : "Запланировано",
      ]);
      if (!task.completed_at) {
        article.append(writeButton("Выполнено", () => {
          if (current(renderedSession, renderedView)) {
            return mutate("task_done", {id: task.id}, () => "Задача выполнена.");
          }
        }));
      }
      $("rows").append(article);
    }
    if (!tasks.length) $("rows").append(card(["Нет задач."]));
    syncControls();
  }

  async function loadView(action, {keepFilters = false} = {}) {
    if (!token) return false;
    const s = session, v = ++view;
    const retain = keepFilters && action === mode;
    const previousService = retain ? $("serviceFilter").value : "";
    mode = action;
    items = [];
    listReady = false;
    $("heading").textContent = headings[action];
    $("stats").replaceChildren();
    $("rows").replaceChildren();
    if (!retain) clearListFilters();
    setListVisibility(false);
    $("taskform").hidden = true;
    $("taskapp").replaceChildren(new Option("Без заявки", ""));
    announce("Загрузка…");
    syncControls();
    try {
      const [data, apps] = action === "tasks"
        ? await Promise.all([api("tasks", {}, s), api("apps", {}, s)])
        : [await api(action, {}, s), []];
      if (!current(s, v)) return false;
      if (!Array.isArray(data) || !Array.isArray(apps)) throw new Error("Invalid list");
      items = data;
      listReady = true;
      if (action === "tasks") renderCalendar(data, apps);
      else {
        if (action === "apps") setServiceOptions(data, previousService);
        renderList();
      }
      announce("");
      return true;
    } catch {
      if (current(s, v)) {
        listReady = false;
        $("rows").replaceChildren();
        $("stats").replaceChildren();
        $("taskform").hidden = true;
        setListVisibility(false);
        syncControls();
        announce("Не удалось загрузить раздел. Откройте его ещё раз.");
      }
      return false;
    }
  }

  async function refreshWithMessage(s, action, message) {
    const refresh = loadView(action, {keepFilters: true});
    const v = view;
    const updated = await refresh;
    if (current(s, v)) announce(updated ? message : message + " Список не обновился. Откройте раздел ещё раз.");
  }

  async function mutate(action, data, success, afterSuccess) {
    if (!token || !listReady || writePending) return;
    const s = session, v = view, section = mode;
    writePending = true;
    syncControls();
    announce("Сохранение…");
    try {
      const result = await api(action, data, s);
      if (s !== session) return;
      if (result?.ok !== true) throw new Error("Unconfirmed write");
      if (afterSuccess) afterSuccess();
      if (current(s, v)) await refreshWithMessage(s, section, success(result));
    } catch (error) {
      if (!current(s, v)) return;
      if (error.status === 409) {
        await refreshWithMessage(s, section, "Запись уже изменилась. Проверьте актуальные данные перед повтором.");
      } else if (error.status === 400) {
        announce("Сервер отклонил введённые данные. Проверьте поля и повторите.");
      } else {
        announce("Подтверждение записи не получено. Обновите список перед повтором.");
      }
    } finally {
      if (s === session) {
        writePending = false;
        syncControls();
      }
    }
  }

  function change(id, data) {
    return mutate("change", {id, ...data}, result => localPreview
      ? "Сохранено в тестовой очереди. Уведомления не отправлялись."
      : result.notified === true
      ? "Сохранено. Клиент уведомлён."
      : "Сохранено. Уведомление не подтверждено.");
  }

  for (const status of statuses) $("filter").append(new Option(status, status));
  $("search").oninput = renderList;
  $("filter").onchange = renderList;
  $("serviceFilter").onchange = renderList;
  $("assignmentFilter").onchange = renderList;
  $("clearFilters").onclick = () => { clearListFilters(); renderList(); };
  $("apps").onclick = () => loadView("apps");
  $("clients").onclick = () => loadView("clients");
  $("calendar").onclick = () => loadView("tasks");
  $("logout").onclick = () => resetSession();

  $("taskform").onsubmit = event => {
    event.preventDefault();
    if (mode !== "tasks" || !listReady || writePending) return;
    const kind = $("kind").value;
    const title = $("tasktitle").value.trim();
    const date = $("taskdate").value;
    const location = $("taskplace").value;
    const applicationId = $("taskapp").value;
    if (!title || !date) {
      announce("Укажите название и время задачи.");
      return;
    }
    return mutate("task_add", {
      kind, title, due_at: date + ":00+07:00", location, application_id: applicationId || null,
    }, () => "Задача добавлена.", () => {
      if ($("tasktitle").value.trim() === title && $("taskdate").value === date &&
          $("kind").value === kind && $("taskplace").value === location &&
          $("taskapp").value === applicationId) $("taskform").reset();
    });
  };

  if (localPreview) {
    $("localPreviewNotice").hidden = false;
    $("localKeyLabel").hidden = false;
    $("email").disabled = true;
    $("email").hidden = true;
    $("password").placeholder = "Временный ключ из запуска";
    $("password").setAttribute("autocomplete", "off");
    $("password").maxLength = 64;
  }

  $("form").onsubmit = async event => {
    event.preventDefault();
    if (loginPending || token) return;
    const s = session;
    loginPending = true;
    syncControls();
    announce("Проверка входа…");
    try {
      if (localPreview) {
        const candidate = $("password").value;
        if (!/^[a-f0-9]{64}$/.test(candidate)) throw new ApiError(403);
        const queue = await api("apps", {}, s, candidate);
        if (s !== session) return;
        if (!Array.isArray(queue)) throw new Error("Invalid preview response");
        token = candidate;
      } else {
        const data = await api("login", {email: $("email").value.trim(), password: $("password").value}, s);
        if (s !== session) return;
        if (typeof data?.token !== "string" || !data.token.trim()) throw new Error("Missing token");
        token = data.token;
      }
      $("password").value = "";
      $("login").hidden = true;
      $("panel").hidden = false;
      await loadView("apps");
    } catch (error) {
      if (s === session) {
        $("password").value = "";
        if (localPreview) {
          announce(error.status === 403 ? "Неверный временный ключ."
            : "Не удалось открыть тестовую очередь. Включите локальный режим CRM.");
        } else {
          announce(error.status === 401 ? "Неверный email или пароль."
            : error.status === 403 ? "У этой учётной записи нет доступа к CRM."
            : "Не удалось войти. Проверьте соединение и повторите.");
        }
      }
    } finally {
      if (s === session) {
        loginPending = false;
        syncControls();
      }
    }
  };

  syncControls();
})();
