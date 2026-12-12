(() => {
  "use strict";

  // Keep the existing API everywhere except the explicit loopback-only fixture page.
  const address = globalThis.location;
  const fixtureOrigin = address?.protocol === "http:" && address.hostname === "127.0.0.1" &&
    address.pathname === "/crm-preview-ui/";
  const rentalInterest = fixtureOrigin && address.search === "?local-preview=1&calendar=1&catalog=1";
  const sharedCalendar = rentalInterest || (fixtureOrigin && address.search === "?local-preview=1&calendar=1");
  const localPreview = fixtureOrigin && (address.search === "?local-preview=1" || sharedCalendar);
  const endpoint = localPreview ? "/crm-preview" : "https://epdwenynvnhpdfsmcxlk.supabase.co/functions/v1/crm";
  const $ = id => document.getElementById(id);
  const statuses = ["Новая", "В работе", "Ожидаем документы", "Назначена встреча", "Завершена", "Отменена"];
  const activeStatuses = new Set(statuses.slice(1, 4));
  const headings = {apps: "Заявки", clients: "Клиенты", tasks: "Календарь и задачи"};
  const maxPreviewStatusVersion = 2147483646;
  const previewUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const contactIso = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(Z|[+-](?:0\d|1\d|2[0-3]):[0-5]\d)$/;
  const confirmContact = "Подтверждаете, что уже связались с клиентом? Отметка сохраняется только в тестовой CRM. Уведомления не отправляются.";
  const meetingStatus = "Назначена встреча";
  const meetingActionLabel = "Назначить встречу";
  const meetingInputLabel = "Дата и время встречи (Новосибирск)";
  const novosibirskZone = "Asia/Novosibirsk";
  let novosibirskDisplayFormatter, novosibirskMinuteFormatter;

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

  function contactDate(value) {
    if (typeof value !== "string") return null;
    const match = contactIso.exec(value);
    if (!match) return null;
    const [, y, m, d, h, min, sec] = match;
    const year = +y, month = +m, day = +d;
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    const monthDays = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    if (month < 1 || month > 12 || day < 1 || day > monthDays[month - 1] ||
        +h > 23 || +min > 59 || +sec > 59) return null;
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? date : null;
  }

  function formatNovosibirsk(date) {
    novosibirskDisplayFormatter ??= new Intl.DateTimeFormat("ru-RU", {
      timeZone: novosibirskZone, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    });
    return novosibirskDisplayFormatter.format(date);
  }

  function validLocalMeetingMinute(value) {
    return typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value) &&
      !value.startsWith("0000-") && contactDate(value + ":00Z") !== null;
  }

  function meetingDate(value) {
    const date = contactDate(value);
    return date !== null && date.toISOString() === value &&
      date.getUTCSeconds() === 0 && date.getUTCMilliseconds() === 0 ? date : null;
  }

  function novosibirskMinute(date) {
    novosibirskMinuteFormatter ??= new Intl.DateTimeFormat("en-GB", {
      timeZone: novosibirskZone, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    });
    const parts = Object.fromEntries(novosibirskMinuteFormatter.formatToParts(date)
      .filter(({type}) => type !== "literal").map(({type, value}) => [type, value]));
    return parts.year.padStart(4, "0") + "-" + parts.month + "-" + parts.day + "T" + parts.hour + ":" + parts.minute;
  }

  function nextPreviewStatus(status) {
    if (status === "В работе") return "Ожидаем документы";
    if (status === "Ожидаем документы") return "В работе";
    return null;
  }

  function canVersionPreviewStatus(version) {
    return Number.isInteger(version) && version >= 1 && version <= maxPreviewStatusVersion;
  }

  function renderPreviewStatus(article, item, s, v) {
    const target = nextPreviewStatus(item.status);
    if (!localPreview || target === null || typeof item.id !== "string" || !previewUuid.test(item.id) ||
        !isAssigned(item) || !canVersionPreviewStatus(item.version) ||
        !Array.isArray(item.allowed_statuses) || item.allowed_statuses.length !== 1 ||
        item.allowed_statuses[0] !== target) return;
    const button = writeButton(target, () => {
      if (!current(s, v) || !listReady || writePending) return;
      return setPreviewStatus(item.id, target, item.version);
    });
    button.dataset.applicationStatusAction = target;
    article.append(button);
  }

  function renderPreviewMeeting(article, item, s, v) {
    if (!localPreview || typeof item.id !== "string" || !previewUuid.test(item.id) ||
        !Object.hasOwn(item, "meeting_at") || !Object.hasOwn(item, "can_schedule_meeting") ||
        typeof item.can_schedule_meeting !== "boolean") return;
    const scheduled = meetingDate(item.meeting_at);
    if (item.status === meetingStatus && scheduled && item.can_schedule_meeting === false) {
      const line = document.createElement("p");
      const time = document.createElement("time");
      time.dataset.meetingAt = "";
      time.dateTime = scheduled.toISOString();
      time.textContent = formatNovosibirsk(scheduled);
      line.append("Встреча: ", time, " (Новосибирск)");
      article.append(line);
    } else if (item.status === "В работе" && item.meeting_at === null &&
               item.can_schedule_meeting === true && isAssigned(item) && canVersionPreviewStatus(item.version)) {
      const label = document.createElement("label");
      const input = document.createElement("input");
      input.type = "datetime-local";
      input.step = "60";
      input.dataset.write = "";
      input.dataset.meetingLocal = "";
      label.append(meetingInputLabel, input);
      const button = writeButton(meetingActionLabel, () => {
        if (!current(s, v) || !listReady || writePending) return;
        return scheduleMeeting(item.id, input.value, item.version);
      });
      button.dataset.meetingAction = "";
      article.append(label, button);
    }
  }

  function renderFirstContact(article, item, s, v) {
    if (!localPreview || typeof item.id !== "string" || !previewUuid.test(item.id) ||
        !Object.hasOwn(item, "first_contact_at") || typeof item.can_mark_first_contact !== "boolean") return;
    const recorded = contactDate(item.first_contact_at);
    if (recorded) {
      const line = document.createElement("p");
      const time = document.createElement("time");
      time.dataset.firstContactAt = "";
      time.dateTime = recorded.toISOString();
      time.textContent = formatNovosibirsk(recorded);
      line.append("Первый контакт: ", time, " (Новосибирск)");
      article.append(line);
    } else if (item.first_contact_at === null && item.can_mark_first_contact === true &&
               activeStatuses.has(item.status) && isAssigned(item)) {
      const button = writeButton("Отметить первый контакт", () => {
        if (!current(s, v) || !listReady || writePending || !globalThis.confirm(confirmContact)) return;
        return markFirstContact(item.id);
      });
      button.dataset.firstContactAction = "";
      article.append(button);
    }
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
          if (rentalInterest && item.property && typeof item.property.id === "string" &&
              previewUuid.test(item.property.id) && typeof item.property.title === "string" &&
              item.property.title.trim().length && [...item.property.title].length <= 80) {
            const line = document.createElement("p");
            const property = document.createElement("a");
            property.href = "/catalog/" + item.property.id;
            property.textContent = item.property.title;
            property.dataset.previewRental = item.property.id;
            line.append("Объект аренды: ", property);
            article.append(line);
          }
          renderFirstContact(article, item, renderedSession, renderedView);
          renderPreviewStatus(article, item, renderedSession, renderedView);
          renderPreviewMeeting(article, item, renderedSession, renderedView);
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

  function parseCalendarMeetings(rows) {
    if (!Array.isArray(rows)) throw new Error("Invalid meeting list");
    const ids = new Set();
    return rows.map(row => {
      const date = meetingDate(row?.meeting_at);
      if (!date || typeof row.application_id !== "string" || !previewUuid.test(row.application_id) ||
          ids.has(row.application_id) || typeof row.service !== "string" || !row.service.trim() ||
          typeof row.assignee_label !== "string" || !row.assignee_label.trim()) {
        throw new Error("Invalid meeting");
      }
      ids.add(row.application_id);
      return {id: row.application_id, date, service: row.service, assignee: row.assignee_label};
    }).sort((a, b) => a.date - b.date || a.id.localeCompare(b.id));
  }

  function renderSharedMeetings(meetings) {
    const heading = document.createElement("h2");
    heading.textContent = "Встречи агентства";
    $("rows").append(heading);
    for (const meeting of meetings ?? []) {
      const article = card([
        "Встреча: " + meeting.service,
        "Ответственный: " + meeting.assignee,
        "ID тестовой заявки: " + meeting.id,
      ]);
      article.dataset.calendarMeeting = meeting.id;
      const time = document.createElement("time");
      time.dateTime = meeting.date.toISOString();
      time.textContent = formatNovosibirsk(meeting.date) + " (Новосибирск)";
      article.append(time);
      $("rows").append(article);
    }
    if (meetings === null) $("rows").append(card(["Не удалось загрузить встречи. Откройте календарь ещё раз."]));
    else if (!meetings.length) $("rows").append(card(["Нет назначенных встреч."]));
    const tasksHeading = document.createElement("h2");
    tasksHeading.textContent = "Задачи";
    $("rows").append(tasksHeading);
  }

  function renderCalendar(tasks, apps, meetings) {
    if (sharedCalendar) renderSharedMeetings(meetings);
    const renderedSession = session, renderedView = view;
    $("taskform").hidden = sharedCalendar;
    $("taskapp").replaceChildren(new Option("Без заявки", ""));
    for (const app of apps) $("taskapp").append(new Option(app.service + " — " + app.status, app.id));
    for (const task of tasks) {
      const due = new Date(task.due_at);
      const article = card([
        task.title, due.toLocaleString("ru-RU", {timeZone: "Asia/Novosibirsk"}),
        task.location, task.applications?.service,
        task.completed_at ? "Выполнено" : due < Date.now() ? "Просрочено" : "Запланировано",
      ]);
      if (!sharedCalendar && !task.completed_at) {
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
      const [data, apps, meetingRows] = action === "tasks"
        ? await Promise.all([api("tasks", {}, s), api("apps", {}, s),
          ...(sharedCalendar ? [api("list_meetings", {}, s).then(parseCalendarMeetings).catch(() => null)] : [])])
        : [await api(action, {}, s), []];
      if (!current(s, v)) return false;
      if (!Array.isArray(data) || !Array.isArray(apps)) throw new Error("Invalid list");
      items = data;
      listReady = true;
      if (action === "tasks") renderCalendar(data, apps, meetingRows);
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

  async function mutate(action, data, success, afterSuccess, validate = result => result?.ok === true) {
    if (!token || !listReady || writePending) return;
    const s = session, v = view, section = mode;
    writePending = true;
    syncControls();
    announce("Сохранение…");
    try {
      const result = await api(action, data, s);
      if (s !== session) return;
      if (!validate(result)) throw new Error("Unconfirmed write");
      if (afterSuccess) afterSuccess();
      if (current(s, v)) await refreshWithMessage(s, section, success(result));
    } catch (error) {
      if (!current(s, v)) return;
      if (error.status === 409) {
        await refreshWithMessage(s, section, "Запись уже изменилась. Проверьте актуальные данные перед повтором.");
      } else if (action === "mark_first_contact") {
        if (error.status === 404) announce("Заявка больше недоступна. Обновите список.");
        else if (error.status === 400 || error.status === 422) {
          announce("Сервер отклонил отметку. Обновите список и повторите.");
        } else {
          announce("Подтверждение отметки не получено. Обновите список перед повтором.");
        }
      } else if (action === "schedule_meeting") {
        if (error.status === 404) announce("Заявка больше недоступна. Обновите список.");
        else if (error.status === 400 || error.status === 422) {
          announce("Сервер отклонил дату или назначение встречи. Проверьте время и обновите список.");
        } else {
          announce("Назначение встречи не подтверждено. Обновите список перед повтором.");
        }
      } else if (action === "set_application_status") {
        if (error.status === 404) announce("Заявка больше недоступна. Обновите список.");
        else if (error.status === 400 || error.status === 422) {
          announce("Сервер отклонил смену статуса. Обновите список и повторите.");
        } else {
          announce("Смена статуса не подтверждена. Обновите список перед повтором.");
        }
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

  function markFirstContact(id) {
    if (!localPreview || typeof id !== "string" || !previewUuid.test(id)) return;
    return mutate("mark_first_contact", {id}, result => result.replayed
      ? "Первый контакт уже был отмечен. Уведомления не отправлялись."
      : "Первый контакт отмечен. Уведомления не отправлялись.",
    undefined, result => result?.ok === true && typeof result.replayed === "boolean" &&
      Object.hasOwn(result, "first_contact_at") && contactDate(result.first_contact_at) !== null);
  }

  function setPreviewStatus(id, status, version) {
    if (!localPreview || typeof id !== "string" || !previewUuid.test(id) ||
        nextPreviewStatus(status) === null || !canVersionPreviewStatus(version)) return;
    const accepts = result => result !== null && typeof result === "object" && !Array.isArray(result) &&
      Object.keys(result).length === 4 && ["ok", "status", "version", "notified"]
        .every(key => Object.hasOwn(result, key)) && result.ok === true && result.status === status &&
      result.version === version + 1 && result.notified === false;
    return mutate("set_application_status", {id, status, expected_version: version},
      () => "Статус сохранён. Уведомления не отправлялись.", undefined, accepts);
  }

  function scheduleMeeting(id, scheduledLocal, version) {
    if (!localPreview || typeof id !== "string" || !previewUuid.test(id) ||
        !canVersionPreviewStatus(version)) return;
    if (!validLocalMeetingMinute(scheduledLocal)) {
      announce("Укажите корректные дату и время встречи по Новосибирску.");
      return;
    }
    const accepts = result => {
      if (result === null || typeof result !== "object" || Array.isArray(result) ||
          Object.keys(result).length !== 5 || !["ok", "status", "version", "meeting_at", "notified"]
            .every(key => Object.hasOwn(result, key)) || result.ok !== true || result.status !== meetingStatus ||
          result.version !== version + 1 || result.notified !== false) return false;
      const scheduled = meetingDate(result.meeting_at);
      return scheduled !== null && novosibirskMinute(scheduled) === scheduledLocal;
    };
    return mutate("schedule_meeting", {id, scheduled_local: scheduledLocal, expected_version: version},
      () => "Встреча назначена. Уведомления не отправлялись.", undefined, accepts);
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
