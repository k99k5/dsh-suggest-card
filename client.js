(() => {
  // logic.js
  var hereZh = /^(?:继续|留)?在(?:这里|本轮|(?:当前|本次?|这个)(?:会话|对话))(?![里中]?的)|^(?:这里|本轮|(?:当前|本次?|这个)(?:会话|对话))[里中]?$/u;
  var newZh = /^(?:在|到|转到)(?:一个)?新的?(?:会话|对话)(?![里中]?的)|^(?:另开|新开|创建|开启|打开)(?:一个)?(?:新的?)?(?:会话|对话)(?![里中]?的)|^(?:新的?(?:会话|对话)|(?:另开|新开)一个)$/u;
  var hereEn = /^(?:(?:continue|start|stay|work|proceed|do (?:it|this))(?: in)? |in )?(?:here|(?:this|(?:the )?current) (?:session|chat|conversation))$/i;
  var newEn = /^(?:(?:continue|start|work|proceed|do (?:it|this))(?: in)? |(?:in|open|create|switch to) )?(?:(?:a|an) )?(?:new|separate) (?:session|chat|conversation)$/i;
  function asksWhere(question) {
    if (question?.kind !== "question") return false;
    const here = (label) => hereZh.test(label) || hereEn.test(label);
    const fresh = (label) => newZh.test(label) || newEn.test(label);
    const [a2, b2] = question.labels;
    if (here(a2) && fresh(b2) || fresh(a2) && here(b2)) return true;
    const ask = question.description ?? "";
    return /^(?:要不要|是否(?:需要|要)?|需要|要|你(?:想|希望|要))(?:我|我们)?(?:在新(?:的)?(?:会话|对话)[里中]?(?:开始|继续)|(?:另开|新开|创建)(?:一个)?(?:新的?)?(?:会话|对话))[吗么]?[？?]$/u.test(ask) || /^(?:shall (?:I|we)|should (?:I|we)|would you like (?:me |us )?to) (?:open|create|start(?: in)?|continue in) a new (?:session|chat|conversation)\?$/i.test(ask);
  }

  // child-session.js
  var childSessionPath = "api/dsh-suggest-card.spawn";
  function newChildSessionId() {
    return "suggest-agent-" + crypto.randomUUID();
  }
  function isChildSessionId(id) {
    return typeof id === "string" && /^suggest-agent-[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/.test(id);
  }

  // actions.js
  function viewForTail(owner, view) {
    return view && view.seq === owner.turn.end?.seq ? view : null;
  }
  function reviewRouteForCard(card, route) {
    return !card || asksWhere(card) ? route : "";
  }
  async function loadReview(lookup, signal, request = fetch, rpc) {
    const url = `api/dsh-suggest-card.result?key=${encodeURIComponent(lookup)}`;
    async function read() {
      if (rpc?.call) {
        const result = await rpc.call("/dsh-suggest-card", "result", lookup, signal);
        if (!result.ok) throw Error(result.error.code);
        return result.value;
      }
      const response = await request(url, { signal, cache: "no-store" });
      if (!response.ok) throw Error(`HTTP ${response.status}`);
      return response.json();
    }
    const delays = [150, 350, 750];
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      const value = await read();
      if (value.status !== "missing" || attempt === delays.length) return value;
      signal.throwIfAborted();
      await new Promise((resolve, reject) => {
        const cancel = () => {
          clearTimeout(timer);
          reject(signal.reason);
        };
        const timer = setTimeout(() => {
          signal.removeEventListener("abort", cancel);
          resolve();
        }, delays[attempt]);
        signal.addEventListener("abort", cancel, { once: true });
      });
    }
  }
  function reviewedCard(local, reviewed) {
    return local && reviewed?.kind !== "session_choice" ? local : reviewed ?? local;
  }
  function cardForChildSessions(card, enabled) {
    if (enabled) return card;
    if (card?.kind === "session_choice") return { ...card, kind: "next_task" };
    return asksWhere(card) ? null : card;
  }
  function taskActions(kind, allowNew) {
    if (kind === "next_task") return allowNew ? ["new", "here"] : ["here"];
    return ["here", "new"];
  }
  function currentReceipt(receipt) {
    if (receipt.done || receipt.dismissed || receipt.action !== "new" || isChildSessionId(receipt.candidate)) return receipt;
    if (receipt.possiblySent) return { ...receipt, legacyUnconfirmed: true };
    return {};
  }
  function childRetryDisabled(receipt, childSessions) {
    return !childSessions && receipt.action === "new" && receipt.possiblySent === true;
  }
  async function createChildSession(sessions, parentId, sessionId, text, request = fetch, rpc) {
    const input = { parentId, sessionId, text };
    let status, receipt;
    if (rpc?.call) {
      const result = await rpc.call("/dsh-suggest-card-child", "spawn", input);
      if (!result.ok) throw Error(result.error.code);
      ({ status, receipt } = result.value);
    } else {
      const response = await request(childSessionPath, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) });
      status = response.status;
      receipt = await response.json().catch(() => null);
    }
    if (status !== 200 || receipt?.sessionId !== sessionId) {
      const messages = {
        "parent-unavailable": "Parent session unavailable",
        "session-archived": "The parent or child session is archived",
        "child-conflict": "The child session could not be matched",
        "capacity": "Subagent limit reached",
        "not-submitted": "Task was not submitted. Retry or choose another session."
      };
      const error = Error(Object.hasOwn(messages, receipt?.error) ? messages[receipt.error] : `Child session unavailable (${status})`);
      error.rejected = [400, 401, 403, 404, 415, 429].includes(status);
      error.notSubmitted = status === 409 && receipt?.error === "not-submitted";
      throw error;
    }
    const known = () => {
      const child = sessions.list.getSnapshot().byId[sessionId];
      return child?.origin === "subagent" && child.parentId === parentId;
    };
    if (!known()) await sessions.refresh();
    if (!known()) await sessions.refresh();
    if (!known()) throw Error("Child session not yet available");
    return sessionId;
  }
  async function deliver(ctx, attempt, placement, text, origin, remember, createChild = createChildSession) {
    if (placement === "new") {
      if (!isChildSessionId(attempt.candidate)) attempt.candidate = newChildSessionId();
      const uncertain = attempt.possiblySent;
      attempt.possiblySent = true;
      remember();
      try {
        attempt.target = await createChild(ctx.sessions, origin.id, attempt.candidate, text, void 0, ctx.get?.("connection")?.rpc);
      } catch (error) {
        if (error.notSubmitted) {
          delete attempt.candidate;
          attempt.possiblySent = false;
        } else if (error.rejected && !uncertain) attempt.possiblySent = false;
        remember();
        throw error;
      }
      attempt.done = true;
      remember();
      ctx.uiWorkspace.openSession(attempt.target);
      return;
    }
    attempt.target = origin.id;
    const result = await ctx.sessions.using(attempt.target, { source: "controllerOperation" }, ({ binding }) => {
      const snap = binding.session.getSnapshot();
      if (snap.openState !== "open") throw Error(snap.openError?.message || "Session unavailable");
      attempt.possiblySent = true;
      remember();
      return binding.session.prompt([{ type: "text", text }], "queue", void 0, attempt.requestId);
    });
    if (!result.ok || !result.value?.accepted) throw Error(result.error?.message || "No acceptance receipt");
    attempt.done = true;
    remember();
  }

  // autosave.js
  function createAutosave(form) {
    const pending = /* @__PURE__ */ new Map(), listeners = /* @__PURE__ */ new Set(), failed = /* @__PURE__ */ new Set();
    let running = false, scheduled = false, state = { draft: {}, saving: false, error: false };
    function notify() {
      state = { draft: Object.fromEntries([...pending].map(([k2, v2]) => [k2, v2.value])), saving: pending.size > 0, error: failed.size > 0 };
      for (const fn2 of listeners) fn2();
    }
    async function drain() {
      scheduled = false;
      if (running) return;
      running = true;
      try {
        while (pending.size) {
          const batch = [...pending];
          let ok = false;
          try {
            ok = await form.mutate(batch.map(([key, item]) => ({ op: "set", path: [key], value: item.value })));
          } catch {
          }
          for (const [key, item] of batch) {
            if (pending.get(key) !== item) continue;
            pending.delete(key);
            if (!ok) failed.add(key);
          }
          notify();
        }
      } finally {
        running = false;
      }
    }
    return { read: () => state, subscribe(fn2) {
      listeners.add(fn2);
      return () => listeners.delete(fn2);
    }, change(key, value) {
      if (!form.getSnapshot().writable) return;
      failed.delete(key);
      pending.set(key, { value });
      notify();
      if (!running && !scheduled) {
        scheduled = true;
        queueMicrotask(drain);
      }
    } };
  }

  // settings.js
  var settingsCopy = {
    zh: { page: "\u4E0B\u4E00\u6B65\u5EFA\u8BAE", enabled: "\u542F\u7528\u4E0B\u4E00\u6B65\u5EFA\u8BAE", childSessions: "\u542F\u7528\u5B50\u4F1A\u8BDD", model: "\u68C0\u67E5\u6A21\u578B", local: "\u4E0D\u8C03\u7528\u5916\u90E8\u6A21\u578B", loading: "\u6B63\u5728\u8BFB\u53D6\u8BBE\u7F6E\u2026", unavailableForm: "\u8BBE\u7F6E\u6682\u4E0D\u53EF\u7528", readonly: "\u5F53\u524D\u914D\u7F6E\u53EA\u8BFB", saving: "\u6B63\u5728\u4FDD\u5B58\u2026", saveError: "\u8BBE\u7F6E\u672A\u4FDD\u5B58\uFF0C\u8BF7\u91CD\u8BD5\u3002", catalogError: "\u672A\u80FD\u8BFB\u53D6\u6A21\u578B\u5217\u8868", empty: "\u6682\u65E0\u53EF\u9009\u6A21\u578B", retry: "\u91CD\u65B0\u52A0\u8F7D\u6A21\u578B", privacy: "\u9009\u62E9\u6A21\u578B\u540E\uFF0C\u672C\u8F6E\u7528\u6237\u6587\u5B57\u548C\u6700\u7EC8\u56DE\u590D\u4F1A\u53D1\u9001\u7ED9\u8BE5\u6A21\u578B\uFF0C\u53EF\u80FD\u4EA7\u751F\u8D39\u7528\u3002", reviewError: "\u672C\u8F6E\u5EFA\u8BAE\u68C0\u67E5\u672A\u5B8C\u6210\u3002" },
    en: { page: "Next step cards", enabled: "Enable next step cards", childSessions: "Enable child sessions", model: "Review model", local: "No external model", loading: "Loading settings\u2026", unavailableForm: "Settings unavailable", readonly: "These settings are read-only", saving: "Saving\u2026", saveError: "Settings not saved. Try again.", catalogError: "Could not load models", empty: "No models available", retry: "Reload models", privacy: "Selecting a model sends the user text and final reply from each turn to that model. Charges may apply.", reviewError: "The suggestion check did not complete." }
  };
  function visibleCard(snapshot) {
    return snapshot.status === "ready" && snapshot.value?.enabled === true;
  }
  function childSessionsEnabled(snapshot) {
    return snapshot?.status === "ready" && snapshot.value?.childSessions === true;
  }
  async function loadModels(catalog, signal, request = fetch) {
    let reason = "NO-RPC";
    try {
      const result = await catalog?.();
      if (result?.ok === false) reason = "RPC";
      else if (result) {
        const { groups, failures } = result.ok === true ? result.value : result;
        if (groups.length || !failures?.length) return groups.flatMap((p2) => p2.models.map((m2) => ({
          id: JSON.stringify([p2.id, m2.id]),
          label: `${p2.name || p2.id} \xB7 ${m2.name || m2.id}`
        })));
        reason = "PROVIDERS";
      }
    } catch {
      reason = "RPC";
    }
    signal?.throwIfAborted();
    let detail = "NETWORK";
    try {
      const response = await request("api/dsh-suggest-card.models", { signal, cache: "no-store" });
      if (response.ok) {
        detail = "FORMAT";
        const list = await response.json();
        if (Array.isArray(list) && (list.length || reason !== "PROVIDERS")) return list;
        if (Array.isArray(list)) detail = "EMPTY";
      } else detail = `HTTP ${response.status}`;
    } catch {
    }
    throw new Error(`${reason} / ${detail}`);
  }
  function createSettings(React, form, t2, catalog) {
    const h2 = React.createElement, subscribe = (fn2) => form.subscribe(fn2), read = () => form.getSnapshot();
    const editor = createAutosave(form);
    function useSettings() {
      return React.useSyncExternalStore(subscribe, read);
    }
    function Page() {
      const snap = useSettings(), { draft, saving, error } = React.useSyncExternalStore(editor.subscribe, editor.read);
      const [models, setModels] = React.useState(null), [load, setLoad] = React.useState(0), [catalogError, setCatalogError] = React.useState(false);
      React.useEffect(() => {
        const c2 = new AbortController();
        setCatalogError(false);
        setModels(null);
        loadModels(catalog, c2.signal).then((list) => {
          if (!c2.signal.aborted) setModels(list);
        }).catch((err) => {
          if (!c2.signal.aborted) setCatalogError(err.message);
        });
        return () => c2.abort();
      }, [load]);
      const route = draft.reviewModel ?? snap.value?.reviewModel ?? "", locked = !snap.writable, change = editor.change;
      const notice = snap.status !== "ready" ? snap.status === "loading" ? "loading" : "unavailableForm" : !snap.writable ? "readonly" : saving ? "saving" : error ? "saveError" : null;
      return h2("section", { className: "dsc-settings" }, h2("style", null, `
      .dsc-settings{color:var(--dsw-alias-label-primary);font:inherit}.dsc-settings h2{font-size:1.1em;margin:0 0 16px;font-weight:600}
      .dsc-setting{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:16px 0;border-bottom:1px solid var(--dsw-alias-border-l1);cursor:pointer}.dsc-setting span{min-width:0;overflow-wrap:anywhere}
      .dsc-setting input{appearance:none;position:relative;flex:none;width:36px;height:22px;margin:0;border:1px solid var(--dsw-alias-border-l2);border-radius:16px;background:var(--dsw-alias-bg-layer-2);cursor:pointer}
      .dsc-setting input::after{content:'';position:absolute;top:3px;left:3px;width:14px;height:14px;border-radius:50%;background:var(--dsw-alias-label-secondary)}.dsc-setting input:checked{background:var(--dsw-alias-label-primary)}.dsc-setting input:checked::after{left:17px;background:var(--dsw-alias-bg-base)}
      .dsc-setting input:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:3px}.dsc-setting input:disabled{opacity:.55;cursor:default}.dsc-settings p{color:var(--dsw-alias-label-secondary)}
      @media(forced-colors:active){.dsc-setting input{appearance:auto}.dsc-setting input::after{display:none}}
      .dsc-setting select{max-width:65%;min-width:0;font:inherit;color:inherit;background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l2);border-radius:6px;padding:5px}.dsc-settings small{color:var(--dsw-alias-label-secondary)}
    `), h2("h2", null, t2("page")), snap.status === "ready" && h2(
        React.Fragment,
        null,
        h2("label", { className: "dsc-setting" }, h2("span", null, t2("enabled")), h2("input", { type: "checkbox", role: "switch", checked: draft.enabled ?? visibleCard(snap), disabled: locked, onChange: (e2) => void change("enabled", e2.target.checked) })),
        h2("label", { className: "dsc-setting" }, h2("span", null, t2("childSessions")), h2("input", { type: "checkbox", role: "switch", checked: draft.childSessions ?? childSessionsEnabled(snap), disabled: locked, onChange: (e2) => void change("childSessions", e2.target.checked) })),
        h2("label", { className: "dsc-setting" }, t2("model"), h2("select", { value: route, disabled: locked, onChange: (e2) => void change("reviewModel", e2.target.value) }, h2("option", { value: "" }, t2("local")), route && !models?.some((m2) => m2.id === route) && h2("option", { value: route }, route), models?.map((m2) => h2("option", { key: m2.id, value: m2.id }, m2.label)))),
        h2("p", null, h2("small", null, t2("privacy"))),
        (catalogError || models?.length === 0) && h2("p", null, catalogError ? `${t2("catalogError")} (${catalogError})` : t2("empty"), " ", h2("button", { type: "button", onClick: () => setLoad((n2) => n2 + 1) }, t2("retry")))
      ), h2("p", { role: "status" }, notice ? t2(notice) : null));
    }
    return { Page, useSettings };
  }

  // node_modules/markdown-it/dist/browser/markdown-it.esm.min.mjs
  var e = Object.defineProperty;
  var t = (t2, n2) => {
    let r2 = {};
    for (var i2 in t2) e(r2, i2, {
      get: t2[i2],
      enumerable: true
    });
    return n2 || e(r2, Symbol.toStringTag, { value: "Module" }), r2;
  };
  var n = {};
  function r(e2) {
    let t2 = n[e2];
    if (t2) return t2;
    t2 = n[e2] = [];
    for (let e3 = 0; e3 < 128; e3++) {
      let n2 = String.fromCharCode(e3);
      t2.push(n2);
    }
    for (let n2 = 0; n2 < e2.length; n2++) {
      let r2 = e2.charCodeAt(n2);
      t2[r2] = "%" + ("0" + r2.toString(16).toUpperCase()).slice(-2);
    }
    return t2;
  }
  function i(e2, t2) {
    typeof t2 != "string" && (t2 = i.defaultChars);
    let n2 = r(t2);
    return e2.replace(/(%[a-f0-9]{2})+/gi, function(e3) {
      let t3 = "";
      for (let r2 = 0, i2 = e3.length; r2 < i2; r2 += 3) {
        let a2 = parseInt(e3.slice(r2 + 1, r2 + 3), 16);
        if (a2 < 128) t3 += n2[a2];
        else {
          if ((a2 & 224) == 192 && r2 + 3 < i2) {
            let n3 = parseInt(e3.slice(r2 + 4, r2 + 6), 16);
            if ((n3 & 192) == 128) {
              let e4 = a2 << 6 & 1984 | n3 & 63;
              t3 += e4 < 128 ? "\uFFFD\uFFFD" : String.fromCharCode(e4), r2 += 3;
              continue;
            }
          }
          if ((a2 & 240) == 224 && r2 + 6 < i2) {
            let n3 = parseInt(e3.slice(r2 + 4, r2 + 6), 16), i3 = parseInt(e3.slice(r2 + 7, r2 + 9), 16);
            if ((n3 & 192) == 128 && (i3 & 192) == 128) {
              let e4 = a2 << 12 & 61440 | n3 << 6 & 4032 | i3 & 63;
              t3 += e4 < 2048 || e4 >= 55296 && e4 <= 57343 ? "\uFFFD\uFFFD\uFFFD" : String.fromCharCode(e4), r2 += 6;
              continue;
            }
          }
          if ((a2 & 248) == 240 && r2 + 9 < i2) {
            let n3 = parseInt(e3.slice(r2 + 4, r2 + 6), 16), i3 = parseInt(e3.slice(r2 + 7, r2 + 9), 16), o2 = parseInt(e3.slice(r2 + 10, r2 + 12), 16);
            if ((n3 & 192) == 128 && (i3 & 192) == 128 && (o2 & 192) == 128) {
              let e4 = a2 << 18 & 1835008 | n3 << 12 & 258048 | i3 << 6 & 4032 | o2 & 63;
              e4 < 65536 || e4 > 1114111 ? t3 += "\uFFFD\uFFFD\uFFFD\uFFFD" : (e4 -= 65536, t3 += String.fromCharCode(55296 + (e4 >> 10), 56320 + (e4 & 1023))), r2 += 9;
              continue;
            }
          }
          t3 += "\uFFFD";
        }
      }
      return t3;
    });
  }
  i.defaultChars = ";/?:@&=+$,#", i.componentChars = "";
  var a = {};
  function o(e2) {
    let t2 = a[e2];
    if (t2) return t2;
    t2 = a[e2] = [];
    for (let e3 = 0; e3 < 128; e3++) {
      let n2 = String.fromCharCode(e3);
      /^[0-9a-z]$/i.test(n2) ? t2.push(n2) : t2.push("%" + ("0" + e3.toString(16).toUpperCase()).slice(-2));
    }
    for (let n2 = 0; n2 < e2.length; n2++) t2[e2.charCodeAt(n2)] = e2[n2];
    return t2;
  }
  function s(e2, t2, n2) {
    typeof t2 != "string" && (n2 = t2, t2 = s.defaultChars), n2 === void 0 && (n2 = true);
    let r2 = o(t2), i2 = "";
    for (let t3 = 0, a2 = e2.length; t3 < a2; t3++) {
      let o2 = e2.charCodeAt(t3);
      if (n2 && o2 === 37 && t3 + 2 < a2 && /^[0-9a-f]{2}$/i.test(e2.slice(t3 + 1, t3 + 3))) i2 += e2.slice(t3, t3 + 3), t3 += 2;
      else if (o2 < 128) i2 += r2[o2];
      else if (o2 >= 55296 && o2 <= 57343) {
        if (o2 >= 55296 && o2 <= 56319 && t3 + 1 < a2) {
          let n3 = e2.charCodeAt(t3 + 1);
          if (n3 >= 56320 && n3 <= 57343) {
            i2 += encodeURIComponent(e2[t3] + e2[t3 + 1]), t3++;
            continue;
          }
        }
        i2 += "%EF%BF%BD";
      } else i2 += encodeURIComponent(e2[t3]);
    }
    return i2;
  }
  s.defaultChars = ";/?:@&=+$,-_.!~*'()#", s.componentChars = "-_.!~*'()";
  function c(e2) {
    let t2 = "";
    return t2 += e2.protocol || "", t2 += e2.slashes ? "//" : "", t2 += e2.auth ? e2.auth + "@" : "", e2.hostname && e2.hostname.indexOf(":") !== -1 ? t2 += "[" + e2.hostname + "]" : t2 += e2.hostname || "", t2 += e2.port ? ":" + e2.port : "", t2 += e2.pathname || "", t2 += e2.search || "", t2 += e2.hash || "", t2;
  }
  function l() {
    this.protocol = null, this.slashes = null, this.auth = null, this.port = null, this.hostname = null, this.hash = null, this.search = null, this.pathname = null;
  }
  var u = /^([a-z0-9.+-]+:)/i;
  var d = /:[0-9]*$/;
  var f = /^(\/\/?(?!\/)[^\?\s]*)(\?[^\s]*)?$/;
  var p = [
    "%",
    "/",
    "?",
    ";",
    "#",
    "'",
    "{",
    "}",
    "|",
    "\\",
    "^",
    "`",
    "<",
    ">",
    '"',
    "`",
    " ",
    "\r",
    "\n",
    "	"
  ];
  var m = [
    "/",
    "?",
    "#"
  ];
  var h = 255;
  var g = /^[+a-z0-9A-Z_-]{0,63}$/;
  var _ = /^([+a-z0-9A-Z_-]{0,63})(.*)$/;
  var v = {
    javascript: true,
    "javascript:": true
  };
  var y = {
    http: true,
    https: true,
    ftp: true,
    gopher: true,
    file: true,
    "http:": true,
    "https:": true,
    "ftp:": true,
    "gopher:": true,
    "file:": true
  };
  function b(e2, t2) {
    if (e2 && e2 instanceof l) return e2;
    let n2 = new l();
    return n2.parse(e2, t2), n2;
  }
  l.prototype.parse = function(e2, t2) {
    let n2, r2, i2, a2 = e2;
    if (a2 = a2.trim(), !t2 && e2.split("#").length === 1) {
      let e3 = f.exec(a2);
      if (e3) return this.pathname = e3[1], e3[2] && (this.search = e3[2]), this;
    }
    let o2 = u.exec(a2);
    if (o2 && (o2 = o2[0], n2 = o2.toLowerCase(), this.protocol = o2, a2 = a2.substr(o2.length)), (t2 || o2 || a2.match(/^\/\/[^@\/]+@[^@\/]+/)) && (i2 = a2.substr(0, 2) === "//", i2 && !(o2 && v[o2]) && (a2 = a2.substr(2), this.slashes = true)), !v[o2] && (i2 || o2 && !y[o2])) {
      let e3 = -1;
      for (let t4 = 0; t4 < m.length; t4++) r2 = a2.indexOf(m[t4]), r2 !== -1 && (e3 === -1 || r2 < e3) && (e3 = r2);
      let t3, n3;
      n3 = e3 === -1 ? a2.lastIndexOf("@") : a2.lastIndexOf("@", e3), n3 !== -1 && (t3 = a2.slice(0, n3), a2 = a2.slice(n3 + 1), this.auth = t3), e3 = -1;
      for (let t4 = 0; t4 < p.length; t4++) r2 = a2.indexOf(p[t4]), r2 !== -1 && (e3 === -1 || r2 < e3) && (e3 = r2);
      e3 === -1 && (e3 = a2.length), a2[e3 - 1] === ":" && e3--;
      let i3 = a2.slice(0, e3);
      a2 = a2.slice(e3), this.parseHost(i3), this.hostname = this.hostname || "";
      let o3 = this.hostname[0] === "[" && this.hostname[this.hostname.length - 1] === "]";
      if (!o3) {
        let e4 = this.hostname.split(/\./);
        for (let t4 = 0, n4 = e4.length; t4 < n4; t4++) {
          let n5 = e4[t4];
          if (n5 && !n5.match(g)) {
            let r3 = "";
            for (let e5 = 0, t5 = n5.length; e5 < t5; e5++) n5.charCodeAt(e5) > 127 ? r3 += "x" : r3 += n5[e5];
            if (!r3.match(g)) {
              let r4 = e4.slice(0, t4), i4 = e4.slice(t4 + 1), o4 = n5.match(_);
              o4 && (r4.push(o4[1]), i4.unshift(o4[2])), i4.length && (a2 = i4.join(".") + a2), this.hostname = r4.join(".");
              break;
            }
          }
        }
      }
      this.hostname.length > h && (this.hostname = ""), o3 && (this.hostname = this.hostname.substr(1, this.hostname.length - 2));
    }
    let s2 = a2.indexOf("#");
    s2 !== -1 && (this.hash = a2.substr(s2), a2 = a2.slice(0, s2));
    let c2 = a2.indexOf("?");
    return c2 !== -1 && (this.search = a2.substr(c2), a2 = a2.slice(0, c2)), a2 && (this.pathname = a2), y[n2] && this.hostname && !this.pathname && (this.pathname = ""), this;
  }, l.prototype.parseHost = function(e2) {
    let t2 = d.exec(e2);
    t2 && (t2 = t2[0], t2 !== ":" && (this.port = t2.substr(1)), e2 = e2.substr(0, e2.length - t2.length)), e2 && (this.hostname = e2);
  };
  var x = /* @__PURE__ */ t({
    decode: () => i,
    encode: () => s,
    format: () => c,
    parse: () => b
  });
  var S = /* @__PURE__ */ t({
    Any: () => C,
    Cc: () => ee,
    Cf: () => te,
    P: () => ne,
    S: () => re,
    Z: () => ie
  });
  var C = /[\0-\uD7FF\uE000-\uFFFF]|[\uD800-\uDBFF][\uDC00-\uDFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:[^\uD800-\uDBFF]|^)[\uDC00-\uDFFF]/;
  var ee = /[\0-\x1F\x7F-\x9F]/;
  var te = /[\xAD\u0600-\u0605\u061C\u06DD\u070F\u0890\u0891\u08E2\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF\uFFF9-\uFFFB]|\uD804[\uDCBD\uDCCD]|\uD80D[\uDC30-\uDC3F]|\uD82F[\uDCA0-\uDCA3]|\uD834[\uDD73-\uDD7A]|\uDB40[\uDC01\uDC20-\uDC7F]/;
  var ne = /[!-#%-\*,-\/:;\?@\[-\]_\{\}\xA1\xA7\xAB\xB6\xB7\xBB\xBF\u037E\u0387\u055A-\u055F\u0589\u058A\u05BE\u05C0\u05C3\u05C6\u05F3\u05F4\u0609\u060A\u060C\u060D\u061B\u061D-\u061F\u066A-\u066D\u06D4\u0700-\u070D\u07F7-\u07F9\u0830-\u083E\u085E\u0964\u0965\u0970\u09FD\u0A76\u0AF0\u0C77\u0C84\u0DF4\u0E4F\u0E5A\u0E5B\u0F04-\u0F12\u0F14\u0F3A-\u0F3D\u0F85\u0FD0-\u0FD4\u0FD9\u0FDA\u104A-\u104F\u10FB\u1360-\u1368\u1400\u166E\u169B\u169C\u16EB-\u16ED\u1735\u1736\u17D4-\u17D6\u17D8-\u17DA\u1800-\u180A\u1944\u1945\u1A1E\u1A1F\u1AA0-\u1AA6\u1AA8-\u1AAD\u1B4E\u1B4F\u1B5A-\u1B60\u1B7D-\u1B7F\u1BFC-\u1BFF\u1C3B-\u1C3F\u1C7E\u1C7F\u1CC0-\u1CC7\u1CD3\u2010-\u2027\u2030-\u2043\u2045-\u2051\u2053-\u205E\u207D\u207E\u208D\u208E\u2308-\u230B\u2329\u232A\u2768-\u2775\u27C5\u27C6\u27E6-\u27EF\u2983-\u2998\u29D8-\u29DB\u29FC\u29FD\u2CF9-\u2CFC\u2CFE\u2CFF\u2D70\u2E00-\u2E2E\u2E30-\u2E4F\u2E52-\u2E5D\u3001-\u3003\u3008-\u3011\u3014-\u301F\u3030\u303D\u30A0\u30FB\uA4FE\uA4FF\uA60D-\uA60F\uA673\uA67E\uA6F2-\uA6F7\uA874-\uA877\uA8CE\uA8CF\uA8F8-\uA8FA\uA8FC\uA92E\uA92F\uA95F\uA9C1-\uA9CD\uA9DE\uA9DF\uAA5C-\uAA5F\uAADE\uAADF\uAAF0\uAAF1\uABEB\uFD3E\uFD3F\uFE10-\uFE19\uFE30-\uFE52\uFE54-\uFE61\uFE63\uFE68\uFE6A\uFE6B\uFF01-\uFF03\uFF05-\uFF0A\uFF0C-\uFF0F\uFF1A\uFF1B\uFF1F\uFF20\uFF3B-\uFF3D\uFF3F\uFF5B\uFF5D\uFF5F-\uFF65]|\uD800[\uDD00-\uDD02\uDF9F\uDFD0]|\uD801\uDD6F|\uD802[\uDC57\uDD1F\uDD3F\uDE50-\uDE58\uDE7F\uDEF0-\uDEF6\uDF39-\uDF3F\uDF99-\uDF9C]|\uD803[\uDD6E\uDEAD\uDED0\uDF55-\uDF59\uDF86-\uDF89]|\uD804[\uDC47-\uDC4D\uDCBB\uDCBC\uDCBE-\uDCC1\uDD40-\uDD43\uDD74\uDD75\uDDC5-\uDDC8\uDDCD\uDDDB\uDDDD-\uDDDF\uDE38-\uDE3D\uDEA9\uDFD4\uDFD5\uDFD7\uDFD8]|\uD805[\uDC4B-\uDC4F\uDC5A\uDC5B\uDC5D\uDCC6\uDDC1-\uDDD7\uDE41-\uDE43\uDE60-\uDE6C\uDEB9\uDF3C-\uDF3E]|\uD806[\uDC3B\uDD44-\uDD46\uDDE2\uDE3F-\uDE46\uDE9A-\uDE9C\uDE9E-\uDEA2\uDF00-\uDF09\uDFE1]|\uD807[\uDC41-\uDC45\uDC70\uDC71\uDEF7\uDEF8\uDF43-\uDF4F\uDFFF]|\uD809[\uDC70-\uDC74]|\uD80B[\uDFF1\uDFF2]|\uD81A[\uDE6E\uDE6F\uDEF5\uDF37-\uDF3B\uDF44]|\uD81B[\uDD6D-\uDD6F\uDE97-\uDE9A\uDFE2]|\uD82F\uDC9F|\uD836[\uDE87-\uDE8B]|\uD839\uDDFF|\uD83A[\uDD5E\uDD5F]/;
  var re = /[\$\+<->\^`\|~\xA2-\xA6\xA8\xA9\xAC\xAE-\xB1\xB4\xB8\xD7\xF7\u02C2-\u02C5\u02D2-\u02DF\u02E5-\u02EB\u02ED\u02EF-\u02FF\u0375\u0384\u0385\u03F6\u0482\u058D-\u058F\u0606-\u0608\u060B\u060E\u060F\u06DE\u06E9\u06FD\u06FE\u07F6\u07FE\u07FF\u0888\u09F2\u09F3\u09FA\u09FB\u0AF1\u0B70\u0BF3-\u0BFA\u0C7F\u0D4F\u0D79\u0E3F\u0F01-\u0F03\u0F13\u0F15-\u0F17\u0F1A-\u0F1F\u0F34\u0F36\u0F38\u0FBE-\u0FC5\u0FC7-\u0FCC\u0FCE\u0FCF\u0FD5-\u0FD8\u109E\u109F\u1390-\u1399\u166D\u17DB\u1940\u19DE-\u19FF\u1B61-\u1B6A\u1B74-\u1B7C\u1FBD\u1FBF-\u1FC1\u1FCD-\u1FCF\u1FDD-\u1FDF\u1FED-\u1FEF\u1FFD\u1FFE\u2044\u2052\u207A-\u207C\u208A-\u208C\u20A0-\u20C1\u2100\u2101\u2103-\u2106\u2108\u2109\u2114\u2116-\u2118\u211E-\u2123\u2125\u2127\u2129\u212E\u213A\u213B\u2140-\u2144\u214A-\u214D\u214F\u218A\u218B\u2190-\u2307\u230C-\u2328\u232B-\u2429\u2440-\u244A\u249C-\u24E9\u2500-\u2767\u2794-\u27C4\u27C7-\u27E5\u27F0-\u2982\u2999-\u29D7\u29DC-\u29FB\u29FE-\u2B73\u2B76-\u2BFF\u2CE5-\u2CEA\u2E50\u2E51\u2E80-\u2E99\u2E9B-\u2EF3\u2F00-\u2FD5\u2FF0-\u2FFF\u3004\u3012\u3013\u3020\u3036\u3037\u303E\u303F\u309B\u309C\u3190\u3191\u3196-\u319F\u31C0-\u31E5\u31EF\u3200-\u321E\u322A-\u3247\u3250\u3260-\u327F\u328A-\u32B0\u32C0-\u33FF\u4DC0-\u4DFF\uA490-\uA4C6\uA700-\uA716\uA720\uA721\uA789\uA78A\uA828-\uA82B\uA836-\uA839\uAA77-\uAA79\uAB5B\uAB6A\uAB6B\uFB29\uFBB2-\uFBD2\uFD40-\uFD4F\uFD90\uFD91\uFDC8-\uFDCF\uFDFC-\uFDFF\uFE62\uFE64-\uFE66\uFE69\uFF04\uFF0B\uFF1C-\uFF1E\uFF3E\uFF40\uFF5C\uFF5E\uFFE0-\uFFE6\uFFE8-\uFFEE\uFFFC\uFFFD]|\uD800[\uDD37-\uDD3F\uDD79-\uDD89\uDD8C-\uDD8E\uDD90-\uDD9C\uDDA0\uDDD0-\uDDFC]|\uD802[\uDC77\uDC78\uDEC8]|\uD803[\uDD8E\uDD8F\uDED1-\uDED8]|\uD805\uDF3F|\uD807[\uDFD5-\uDFF1]|\uD81A[\uDF3C-\uDF3F\uDF45]|\uD82F\uDC9C|\uD833[\uDC00-\uDCEF\uDCFA-\uDCFC\uDD00-\uDEB3\uDEBA-\uDED0\uDEE0-\uDEF0\uDF50-\uDFC3]|\uD834[\uDC00-\uDCF5\uDD00-\uDD26\uDD29-\uDD64\uDD6A-\uDD6C\uDD83\uDD84\uDD8C-\uDDA9\uDDAE-\uDDEA\uDE00-\uDE41\uDE45\uDF00-\uDF56]|\uD835[\uDEC1\uDEDB\uDEFB\uDF15\uDF35\uDF4F\uDF6F\uDF89\uDFA9\uDFC3]|\uD836[\uDC00-\uDDFF\uDE37-\uDE3A\uDE6D-\uDE74\uDE76-\uDE83\uDE85\uDE86]|\uD838[\uDD4F\uDEFF]|\uD83B[\uDCAC\uDCB0\uDD2E\uDEF0\uDEF1]|\uD83C[\uDC00-\uDC2B\uDC30-\uDC93\uDCA0-\uDCAE\uDCB1-\uDCBF\uDCC1-\uDCCF\uDCD1-\uDCF5\uDD0D-\uDDAD\uDDE6-\uDE02\uDE10-\uDE3B\uDE40-\uDE48\uDE50\uDE51\uDE60-\uDE65\uDF00-\uDFFF]|\uD83D[\uDC00-\uDED8\uDEDC-\uDEEC\uDEF0-\uDEFC\uDF00-\uDFD9\uDFE0-\uDFEB\uDFF0]|\uD83E[\uDC00-\uDC0B\uDC10-\uDC47\uDC50-\uDC59\uDC60-\uDC87\uDC90-\uDCAD\uDCB0-\uDCBB\uDCC0\uDCC1\uDCD0-\uDCD8\uDD00-\uDE57\uDE60-\uDE6D\uDE70-\uDE7C\uDE80-\uDE8A\uDE8E-\uDEC6\uDEC8\uDECD-\uDEDC\uDEDF-\uDEEA\uDEEF-\uDEF8\uDF00-\uDF92\uDF94-\uDFEF\uDFFA]/;
  var ie = /[ \xA0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000]/;
  var ae = [
    8364,
    0,
    8218,
    402,
    8222,
    8230,
    8224,
    8225,
    710,
    8240,
    352,
    8249,
    338,
    0,
    381,
    0,
    0,
    8216,
    8217,
    8220,
    8221,
    8226,
    8211,
    8212,
    732,
    8482,
    353,
    8250,
    339,
    0,
    382,
    376
  ];
  function oe(e2) {
    return e2 === 0 || e2 >= 55296 && e2 <= 57343 || e2 > 1114111;
  }
  function se(e2) {
    return oe(e2) ? 65533 : e2 >= 128 && e2 <= 159 && ae[e2 - 128] || e2;
  }
  function ce(e2) {
    return e2 - 1 >>> 0 < 127 || e2 - 160 >>> 0 < 55136 ? String.fromCharCode(e2) : String.fromCodePoint(se(e2));
  }
  var w = /* @__PURE__ */ (() => {
    let e2 = /* @__PURE__ */ new Uint8Array(127), t2 = 0;
    for (let n2 = 33; n2 <= 126; n2++) n2 !== 34 && n2 !== 36 && n2 !== 92 && (e2[n2] = t2++);
    return e2;
  })();
  function le(e2, t2, n2, r2, i2, a2) {
    let o2 = e2.length, s2 = a2 * 90, c2 = 0, l2 = () => {
      let t3 = w[e2.charCodeAt(c2++)];
      return t3 < a2 ? t3 : t3 * 91 - s2 + w[e2.charCodeAt(c2++)];
    }, u2 = n2 - r2, d2 = n2 + i2, f2 = new Int32Array(d2);
    f2.fill(-1, r2, a2), f2.fill(-1, a2 + u2, d2);
    let p2 = new Int32Array(d2), m2 = new Int32Array(d2);
    function h2(t3, n3) {
      let r3 = 0, i3 = n3, a3 = n3 + t3;
      for (; i3 < a3; ) {
        let t4 = w[e2.charCodeAt(c2++)];
        if (t4 < 89) r3 += t4, f2[i3++] = r3;
        else if (t4 === 89) {
          let t5 = w[e2.charCodeAt(c2++)] + 2;
          for (; t5--; ) f2[i3++] = ++r3;
        } else {
          let t5 = w[e2.charCodeAt(c2++)];
          r3 += 89 + (t5 < 90 ? t5 * 91 + w[e2.charCodeAt(c2++)] : w[e2.charCodeAt(c2++)] * 8281 + w[e2.charCodeAt(c2++)] * 91 + w[e2.charCodeAt(c2++)]), f2[i3++] = r3;
        }
      }
    }
    h2(r2, 0), h2(u2, a2);
    let g2 = new Int32Array(i2 * 2), _2 = 0, v2 = 0;
    function y2(e3, t3) {
      for (let n3 = 0; n3 < e3; n3++) {
        let e4 = t3 + n3, r3 = l2(), i3 = l2();
        g2[v2 * 2] = r3, g2[v2 * 2 + 1] = i3, v2 += 1, p2[e4] = _2;
        let a3 = (f2[r3] < 0 ? m2[r3] : 1) + (f2[i3] < 0 ? m2[i3] : 1);
        m2[e4] = a3, _2 += a3;
      }
    }
    y2(i2 - a2 + r2, a2 + u2), y2(a2 - r2, r2);
    let b2 = new Uint16Array(_2), x2 = 0;
    for (let e3 = 0; e3 < v2; e3++) for (let t3 = 0; t3 < 2; t3++) {
      let n3 = g2[e3 * 2 + t3], r3 = f2[n3];
      if (r3 < 0) {
        let e4 = p2[n3], t4 = e4 + m2[n3];
        for (; e4 < t4; ) b2[x2++] = b2[e4++];
      } else b2[x2++] = r3;
    }
    let S2 = new Uint16Array(t2), C2 = 0;
    for (; c2 < o2; ) {
      let t3 = w[e2.charCodeAt(c2++)];
      t3 >= a2 && (t3 = t3 * 91 - s2 + w[e2.charCodeAt(c2++)]);
      let n3 = f2[t3];
      if (n3 < 0) {
        let e3 = p2[t3], n4 = e3 + m2[t3];
        for (; e3 < n4; ) S2[C2++] = b2[e3++];
      } else S2[C2++] = n3;
    }
    return S2;
  }
  var ue = /* @__PURE__ */ le("!}.&u%}'&}*'~!6*)%&,~!J~!J~%L~y<~!R,~~%Lu~~#GD~~#|)1#%}^%}2%+#.##%##%}&%##%'#%##&%#%#'%#&#%#&#'#%%#&#%##%#)%''%&%#%#'%#%%#%%}%%%#%#&(23#%%#&-%0%('1#(##%#'##+%'*.:1}#%#6-+(%'%%#%%%}#L'2351&('%}&/N'(0(/*-%(%%}#'+&T%7.2}#&%&#%#36/5##%&%%#&#%%#))2%%##%&&'0~!#*+&'%1~!%).'3q?&%'1~!.##%6(~!+%%%(Gw'rT~!E#<nA%#jZ~!H%(~!42##~!*31&~!G%U~#)5~#`3~!J~!Z~%]~%Y~%C~!q~!u~#kz~%#~!6'~!D~!U~!?~#T~!c%~!G#'~%7|~!G~!J~!G&~#pb~(Df}#%}*&}#%##%##%##&#-}&'#'&%#.++}%mI,#,@&(}*%}*'%&##&#%##%}&0}#.},U},%}+%}&%}#%##&}B%(}(%}+%)})%##%#&}&%##%&}<%}>%#%&}*%}(%}9%}/%})%}*%}*%}?&}&%}3%}&*#%})%#%#)}#&#-#+*%E%%'%'#%}#*V##&##I}#&&##%&%#&&Qf%%))w/0+&%#(#.%-''''++++7}>%4'',##1,#%#&%##&#'##&#*#9)%&%}#*}%,#+P(%A&%#'&##wSD',9E00#y#@}(+}&%&>~!#~!X}#*}(&&}(&}(,%}%&#+&}#&}I%#%}%)#(},'%#*}4%%#%}(''}#/##(##),%-##%%)#&}(.}&%#&}%%}*&#%},&&}&%}#%*'#%})%}D&}&%}-&}6&#&}-,%}#%})-(~+`~,=?~I9'9%~!,#%})%})%}@%}?%}(~!?~#<~#pP~#BG~#=1#%K+~#?#~%;)~#A~#mF1~#A'~'X%'~#lR~#N~'N~#r~#m#-~#i'?%#'%~#B%##%,%#~#_%#0%~#]732~,w~2+#:&#%&'0%&>%}#>##F+)#%&&#(+_}4&}-%}(&}@&}O7Fdf0@+/v4}&WU##&/0#&'('B#%}.%}'+#%}#%%&#&%#%##+#&#)#6#'#.},%}c%},%#%##%&#&%#&~#>'*-.%##%##%}#%%}%'~#)D1}#%*&~#_%%'(~#S2%'.}#~#=##*'*-%}&'%'##&&~'E%.#&~#M4}%%##&'%#~#O1##%&#'+~#<B%##%%'%+~#;#@%}#&%#&&%#(~#H1}'%'##&&~#?A}&'~#D#%32}'&&&&~#[}'(#%}'~#;C})&}%%#%~#=&%,3}%'(#%%~#^'#&&)#%'~#Y%-~#d-%'~#^%%&#&&&}#~#b~2t*&'~&(~&@~0%~e~3}%*''0})&}+~!9##-}#%-hD*)1fC#%/&/fB#40~!+#)*4~!+~!K'&:~!/*7~!.#~!H~!L':~%x&~!H#~!*~%1~!I#~!+A~#p'~!F~~#-#~,,(~.Z~!V~%;'B'mq-W~!N~%I%#&&#&}#%},%%}'%}+X#%}#&}(%}'%}<%}#%}%%'}'%}:~![)9@~%>~#UA%-%##&~!C%~!-.9:~!1~!-^2/:a~!y,D*J#-5)/4~%23,~#G~!L1~!0X3`~!2+~!!0-~&E~!W~!o,>Y&]~%cZx_&~#O*9#A#'#+I'%#)~!0B*-5A+-((F&*M#)(-7-5+'-3a5Vi~!Y~!?+[)%3),ERHm~!+:D,VG.+)?fB%%*(%)'(#&80%1'8`K8?`+'Z#&O&'H5#*9)A%%5&3))0%39+.*7#()&&*=4@**L)<'_&*+..;(#*+)./&0#3)%')-8(4ixD(&.}%,('aI:,)%,k2231T)I'#/-W7,/'Q#.'Y24+h')37</31&83##&0#),H(?'&?/1##%#&&#%''-%&&&#(&''&#.-'%#%%(,')*'&#&#'##%(%(#%('#&##%%%%('%#%#%%#%#&%##h>w+v<ayvyvcg.uuhKr}g/v|g>u9i[~>g5uI~=RvdwEg;v/g;uk!!TTSx]@RT!U!#!@VBRUU!'UTe-d0c`e&gSdicedFcrdTaqb.kYcAohdYd@a3e+d}dMdtd.aJ#bqcK`dle/e.e'dwdPdodddjbEb}ogd^ofdpduc6j?l%d{drdqc)d7bacOdQ%T#Y)X.sR[yH>6Vyv3[xwLu>vo'!*.[yBacahoj>6Rew3[xqdZa#!a&#^(X-[yG>6Vyu3[xvg3sEr|g.u/Ri9db0T#^(Xa)!-[y;>6Vylg4wKs{JwNZt3@3r=c4Z([xlg;wKt!cpq's@v7A'*a(a+!-a#[y<3Dt?3Dt'>6Vym3[xmg9rxsNJwLZt4~?r?db1T#`-!(Xa,!0[yS>6Vz%NuQs.g4wKtnJwNZtS@3r>c4Z([y%g;wKtrdga8!a(!#&T*Y-Xa#!a0<or[yc3Dtq>6Vz43[y3JwNZtf@3s!Ju}!%Dti:pm3c_%X#tjB5pkd6q!r]u?voC'*-a.a2!0a&a+[yI3DtI3Ds~3DtH>6Vyw3[xx;:s#~<5pKJwNZtE@3r~d`a)!a2T#a.(!+U.X1[yT3Dt`3Dtv>6Vz&3[y&g9rxwzcxstPu.<rAJwLZtT~?r@dZa%!a.&^*Za(/Reu[ya>6Vz23[y1g3sEr}wkg{NuQRg{ci(U#5@b`~,cg#U(2WnH5wugcRh7dX#T(Y,a'Ta!!a,[yZ<]mj>6Vz,3[y+Pv#5ReZKu+=,%!H}7ABwkaS?Rh:BcW(X#<]mrj:ubv/ARekdg%!(!a.*Ta(Y.X1!#sP>Rl*Dt6[y>>6Vyo3Wf*jOvuumvuRgRJuq*!:9<B@bX~3jVv&v@s@5Re[d/rQt{uAvo&a&a*)a2!,0Wf!3Dt0=Bs'>6Re}3[xy~<5s%JwJZt1~Gs)c;&!#2sJkNuXvzq7rxu,Re8dka4!a8(aEZ+a@Y.X1Xa)[yd=Bs(3DtP>6Vz53[y4cX#X&Re:avRe9~<5s&JwJZtQ~Gs*i^rzvdRg+Jv{%!2sbB@bX}kdga,!Za?&^*T1/!a'Dt+[y6>6Vyf3Wf%g/u;s4hGu6?Rh-JvZ,!c%#&RoX54Rivj7uyvf8RgTKvZB%*!2sGh<vu5Rgq<=C::9bb~#dZ#T&Ta6Y.X*Dt>[y93Wf)coZ(T,6VyifluvRgC@95@B@bX~/hFu34cC#T,k/unq8w8Q5RkUklwQuzunq8w8Q5Rk8d/rJu?v8w9)-&!a0a;a&aIWejg3sEr/h1s<DtDJvyZqY5aws3Jvy!&Wei~Hr1:au5@Bag>23E~5c:Z&bX};kKv?w&unuVu5Rjc;>bs)#~@:Rh.=ay<a]C;b`}Vd6s/t{uAvoaxa()!a,a7%-a#a2Dt,[yF2Wo[>6Vyt3[xuNuPRi&NuPwpi#RoWh?vf8Ri%Jv]!%Ri:KvxD!.'2WeAjZu`q9rxu,Re7woeAg-unLq(qA_/*2Wg_g3u5q^9:4E}/jTrxrzv=Wkkd~0UX#^^Xa-a1a5T&a=U1a'*aEa]!a*aPaA-adok[y54Rn>;:p3~Dp5g9rpsFNvZqjg3uJp4~<5p0Pw;5qlJwNZt*@3p1Pw:5p/Ou!5p2JvG'!6Vye=<qnJvh_[xhg3v,Rh3kOwOw-sDuev/Re^dha[a%!%!a+#Ta7)-5TaCaO!aka!a)sf[yb2>Rl!9ARiq5E}Qg=ucRkBE|oJrJ_@Wk~@Wk{JrJ_@Wk|@WkyJrJ_@Wk}@WkzJvO_[y2g-vMRmiKuYC!)&>Ri;>Ri<@3RkNc](X#@9Rk=g5vuRmhKvDB!+'=]meg3u4Rmgd)#Y'Vz3CARmfd`a+!%T'!+#Ta1Ta6TaM-sTDt9[yA9sYd'%Y#s[[xpj:ueunaXRgEjRq,v-vuqdd2'`#6Rev<32@5>:2<E}5xIo9a*X#Y(;5RePJvD_g>vyRgNj8w)v8<wggs:RgXiZt|vjx,hSq3ah!-(~@:Ro/Ou!5RhWj^v(pyw8unRhUdx-UY#^Ua.a3a70!)%UX1TaDa)'omRiRRhE[y:3Dsz=Br,>6Vyj3[xkg6ruwjcqsrPw;5r*Ku]D'Zt-@3r(~?r.i[vwv]dU1a--U#`a4(g/vsRhPOu!5RhLj:rmu9Wo!~@:wdh@g/vsRiTjXuvvNr}:RhBj^v(pyw8unRn]dz1UYa'a+^Y(!aETZalaRY.Ta?a4[yDJw1!#qLsW>6Vyrfzq-pLflpwRe|Js>%!Dt@3Dt&Jvy_[xs~HrnjMuwpsw'RecKu+D#'!t<~Grl~?rjg5u-x,gwp{ah!-(~@:Rg~Ou!5Rh'jXuvvNr}:Rh#cW#X/c;&!#2sLi[v7u7RgpJv)(!iLrxu,Re6j7v@s@5Se[e7d`aW!Za(a`T.a#!a3!&aDa-!9)Dt_=6s+3[x~~DR|h~DS6avhGun5RkZj3w)v-]mkKunB!&*]kb97R|i<ARk<c:Z(6Vy}Juh'!wziMRoS:F|vkLuauJv5vtvQRh1d='T+Y#VyO~DR|jcF#T'7R|g97R|kJv3'!ay<Rj,Jvh&!:ReXcsa6*a+#a#_aIRf9aLRf?c,Z&Rf5Rf7c.Z&Rf;Rf>cQ#%T'p-Rf8Rf=ct#%'(*!,p,Rf4p+Rf6Rf:Rf<d~'Ua%U*^UYa(!a,-!#a4YaTalaEX0a8a<Weo3Dt/3Dsx=Br93Wen~Dr;~<5p<JwNZt2@3p=Pw:5p;Ou!5r3c7&!#:p>3Ds}KvGB)_6Vyk2sM=<r7x'eovA(!hFu1ARf}cV#X&@r5j6rvwQa^Rf3c=Za'wkghJv__g;unRggA53B9=b^}%j6uduo5Jq;!(hIv%2Re`Ou4ARe_e%a#^^^Xa&!a*a2!&a6YaP!*ad!#a:aE/5Rn?[y@>6Vyp;:pE~DrY~<5pBJwNZt8@3pCh=rt3rWPw:5pAJup_[xoNuPpF9c!#'45pD5ARn)d8#X'X*3@rU72s]h>v<<sSjJpqvewOJq/(!hNw'5ReBk0s2u3w/w'5ReE5@Jq.!a+JQ!&WeU23d(#Y&RjG5]jBk!u7w&u0udARjEe#+^^^Ub#!a2/a`Z(agT1!a-a;|@TaG!aS[yV=Re~fow'RguNuPRe?bz#'>RoUWeL>:Cbb|?JwPZtVg6ruRmzJvD'!6Vz(g/vmRh~Jvy_[y(g9voRgyx*cy(#2>Ri2B9b]~9kIw9u7rluJu3Rg]dI#a%UY'@=p%CAx.gQZ&RhwwygtRm{x5g_Z'+ABqR9Woa=Bp&dV#^*Xa'!&@o{g4v]Rk;Jv{!%Rk[wkkiA5RkiwwfUB=x,fUuqC&*!>RfTg8v0RfV~ARfSd;rJsAuAv9wR'ae+/aO!a@aza/a#[yQ@Wg!2Wemg3sEr0JvB_g>uvReWg2v+Re=KupB_+[y!2AbY~-~Hr2AJwD!(h<~El>h<~El?Kun@+_:9b`}Kg-v/Ri3g;vtwyk_9]k_d=&T#*U.6qh@Ab`|K9:H|CJv[!&3Dtex'fDwC%!Rf[9WlMd[(^X,!a%Z06Vz!@WgBg=v~Rgvg,QRe@awd,#Y+jTv|Q~EfWj]uNr|~FRfXdy#Y&^Ua%!aO.!(a)Ua;=!a@aKap!a-,a!Ta]a[rSa]p?[y82sK=Bq~;:p:~<5p8Pw:5p7d'#Y'Wf(;RnRi[u4w&RgJJvG'!6Vyh=<r#ijuuv/sIKuYD'ZtG@3p9~Gr&d2#`(g<vtRgFj`u5w&rqpxRf2CJuY!+:wfnTOu!5Rg}jNs1ucv&RfwJvA!&3@q|BDcC#T,k/unq8w8Q5RkTklwQuzunq8w8Q5Rk9dga#!a'!a=#a0!:+Tb*b@aO.a4!aba8aFJv^}?!VyR~Dr<g;u%Rn.~<5p[x'e`wNZtR@3p]Pw:5pZhNvjBp.woe_g5u-r4JwF!%DtO3:ooc7&!#:p^3DtpLuGw(!+%)Dtk6Vz#2sd=<r8d'#Y([y#<x3gJt`w@!)%}MRiowzikRij=]ilxAf3,U(#B2Rf#g0v-Rm[ck{`U#]giKv3>)!&6Ri154s,KuGB_%@r68r:dJ|t`#X(9<E|u2@H|rx3gJu?w'!+'1Nu7Reg4=H~+9<wxgY95Rm]xLggZ-`(X}U2:Ri4h<uOawRmsJv__5@bb{jbV~3dka#a'a]!,#a+U=a>b6a3b%!/aKa/)!arwve^VyJ;:pR~DpTg3uJpS~<5pOPw;5qmPw:5pNOu!5pQJvG'!6Vyx=<qoJvA!{~Jup!%@qk7Rn/KvyD!}''[xz;>wkh'?Rh,x8gyt`w5D!&),(SgyccRgztJ@3pPB5p#d'(Y#<]mmifubw&RgoJvE&!82s^JvF&!8Rf,ADb]~;x=h'rNu]vK!,%'*0RnORh)4Rh*AqQg-vaRnNg;wHwkh'ba~4cE#Ta*x3gctyw@'!+%RnFRnD<4Rn@hFvK5RnCxWg[#`&a0Ua()`1Rm75Rg[c]%X#qi8Rg^NvdRj>BwzgZauwji7Rm6A4wgg]d1#&(*,.0a#Rm;Rm<Rm=Rm>Rm?Rm@RmARmBe%#^^^Xaea?aC/b+(,!a+a#!a/!>a&Ta<aKbD!2wphBRnk[yPw}hE|.=Br-3Dtm>6Vy~g6urRf.x,hPrNav!%'RnqRo%Ro#Nu;q[Pw;5r+JwNZtM@3r)d'#Y'Weh;xChL#`&RnmRnoKu}>%(!Rne~Bs-;2wjcussJv+'!aYSO}6@B<5?ba~8LrNvj!.%*ROwungw~ng~:9;Ri^>wtnig;wHRnixDh@|(UZ.x1h@|)!#:2<H|*xHn]#-UX'3Ro)z=iT}6ARns=Bwsn_wpnaRncw]aR(#UXa&Ua*a/=]iPd'#Y&Ro'WnXf{QRm2hNvj]nZd`'T~&1`{|`#9b]{}c:'!#Wl{>@=be}]?cl{{U#:5Abb}Jds#^YaF!a*b4a#a3aPa>&Tb!bH!*a_!Eau?/a&RjY<]gj>6Vz*;:pe~DrZg,QRj1JwNZtX@wihspcJvZ&!VyX9WmOJu|!|N2WmHJvh&!]ht~Bpbcn&T(!#RmQ<s7Nu;padH#X'`+WmJ@>RmKCARhnKup=!)&Wf+:RhqNuPpf9c!#'45pd5AwghpARn(Ls@w!%,)!RmP@Wfe<E|IJva!&WmNg8vsRmLd`*.`#Y'Xa!axRn*]hrA8Rhug5s@rXg8u!RmMd8#X'X*3@rV72smdI*#UY&RmICARho~GsgxVgd)Ta'U-Y&Xa!T#RnEWnA@Wffg1uDRi0hFvK5RnBxGnG&#`%owp)@wsf+bX}Ze-*1!a*^^^Ua|!#a.aq&Ya2!a>.a6!a:aO`aJDtL[y`@Wg#>6Vz12@wzoYRoZNuPRi!NuPRhzg=ucRi,@=b`{Yg=ucRi-ACJvB!&Sh[ebSh]ebi`wUuFRm4Jw2_[y0JvB!.<Ju(!&SoG}6Shd}6<Ju(!&SoH}6She}6Kur@._g5vHRieJvx!{L2G{Kx6gd'T#?Rh82Wi5cZ#X(g1w)Rm5dW-Y(Ta#!a)!#aYa=wnfE=su2>>bU{0j9udv:<svj8uQv-7RgHdE%#^'sq9sp=>Bb_{TJv`!&g/r|snj6v(us5d,#Y(56H}[978H}]Jw5!&g1rushJvB!+j;v{u5?zDhd}6}bj;v{u5?zDhe}6}ce*#`(^^^a[aea!=!a6a*aoXb1a.!aAbL!b>,b'aL!aV@Wf|2Wlg3[y/JwNZt^@3piPw:5pgJunZou3@rsJva&!Vy_g<v~Rm#JvG'!6Vz0=<r{Ju{%!:pj@WfsiXuJu3Rm:JvZ&!WfA~Bph@c4Z&Dtwax5rubx(#:awRk1@d,#Y&RfjRfid1#,Y(@Wfp2Wlrg5s@ryKu[@!,'=]ig9wlk?Rk>g5u-rqJvy'!@9RkQcH(T#=>Ri~@<wkj(Wj(KuZB*!&<7rw@9RkRcH(T#=>Ri}@<wkj)Wj)dg(Ta2Xa9X#`-!a*CARhg@@=I}d9x;c~#X%so=<sj>2@@=aybb}XjWv0Q~EfEj3vLv;<d,#Y(56H}`978H}_dgaPaFa'a/!#a3Y0a_a;a|!1(a7-[yE3[xt;:pJNvZrrg3uJrvJwNZt=@3pIh=rt3rxPw:5pGOu!5rpJvG'!6Vys=<rz@c4Z&Dt(ax5rtJvZ!&~BpH@wsfNg-vaRlNci*U#=<wei<F}a5@Jq.!a*JQ!%@qZ23d(#Y&RjH5]jCk!u7w&u0udARjFd/prq=tyvpaEa(a:.!a1aZ(@@=I}:9wpd%=<sX55w_h}@@=I{t=ay<aU@@=I}T=ay<2@@=I})?C9:9au@9Cb]}DP~=x-fAZ(2Wl1=ay<aU@@=I}>5@d##Y+jTv|vV~EfFj]uNpn~FRfGdgaK!Z2&!a8a-Tb({E!acTbM*!a(DtY[yYd'%Y#sl[y*hHvh>Re5x2c{Z}.j4uCvcawRiMd+#X+_x&d!},<5RkX;2Hzw@x,gavfB-!{CcF&T#Roe;RodwWbBg5urRgaKvHC*_6Vz+<4opieuew&Rmq@d]&Y)X,T#X0Rh}<BqP=4qS9:ReMg/ujReNJw0!/<Jui%!bd{kawwnemRelAxUa?a3#*.&UX(Ya+a/RhvRnQ<o}9Wmtd-#Y&RgSRmw9;Rmxay=Rmyg-vaRmuxEhSrNu,v-voC!%(aR.a(a7+1Ro1>Ro5CE{A9b]{@;5x#eO{:g;urRi+KrNA!%(Ro3>Ro79;Ri_Ku@>{;&!x%gX|{KunA_+g5QRj/g3u5Rj#g>uERj%wio/xRhS&!,!#^1U}wba{8>>@=be}qC@:D5ba{7Ku+A&!}x?ba}t>>@=be}se(aA^^^Uat!b0#{pa+awUazbGa#aLb9bgaWac'a5TbS=Br!d1#`%scp_Jvl!#rT>Re0JvX&!VyN=H{Fcm#U&:pY=ReaJv2&!]h0=]nUJvG'!6Vy|=<r%JrM_=]h2@Wlud'#)U'Wf'b]{i=]h/Jvh!&~BpWg=v]RnMx+ny#'Nu;pVwjnu=]nwxJnx,T#`&Reqwjnt=]nvieu9vrRjLLuYwP(#+!th@wih5pX~Gr'g5v/Rh4KunA'!-CARnP@wwiN:Rm_9x'cvw>!|l=<saKvAA!0&3@q}>w^e1bp#&Re2Re3BDx7gH#T|f5H|eKuZ>!%(:qNAH{]Jv6!+3B2B9=b^{X<5<B92:E{ZLvhwA(a;a%!igQuyRmad+#Y}m@3Rh5d8#X'X*:AqUAHzmaxwbh<aXRnVcF}RT#Nw&cj#U(BWnug/vsRntdka)(a3+.Zb7aYYan1!bVa@Xa}[y^@b[{G=H{+hFu73Rj&Pv#5ReQcK%T#sig1v{Rj'Ku+D#'!t]~Grm~?rkKuMB!01d5#`'Vy.ta3Dtu~Hroc8#'{^45s85AwZbP&!#Rn!wghxWn#KvEA!)&2RlA2RlBx:h|#(T,=]j09Wobz>x]z/@awRoTd+#Y(az]hFhCrm4d,#Y+jTv|Q~EfMj]uNr|~FRfOdCa!Xa9_X#@<plJvf!%b`{(9;Rgwc;.!#2x7cw#T|UDb]|T5Ju={(!=@E{&Jv)&!Ab`{'awJvf!~*>>@=be{#KuY>!+&4Ezyi[ugv&RjIdea+T)#UXa&T-T&a!Rh9auRmW=]kLg5vuRn+g3u4Rn-Ow6ARn,hHus5xNk?#UX(U~)/g8v0RkD~AwkkF?Ri.OuNBwkkA?Ri/d|a2`a*^UYa.!aBTZaTa'Xa;!(!2!-a#b2[yC>6Vyq3[xr2Wi?g1rusVh%s?DtF~<5rbJs;%!DtBfswKtCj[uvuSsEu3RgVx3o:u+wN'*Zt;@3rd~Grh~?rfg8w)Lq)qE&-a%!>bI|`jWv0vV~EfCjTv|vV~Ef@j]uNpn~FRfBcK#T']gWNu7x,k7q4ai(0!hHv8<RhmkMu9vrsBuev/RhlCJvB!,g<v{wchh~@:Rhji[vrv{wchi~@:RhkdS&a5UY#Ta!RgPwwiI5BwciI~@:Rh`x'iJvj'!5]iJPu8Bwch]~@:Rhach)U#h3rp]gLh@t|Ax,hTq3ah!-(~@:Ro0Ou!5RhXj^v(pyw8unRhVd|)`,^UYas!a?/a2Z'a^Ta{Tb7Ta(a#!a,Wf&9sZ3DtAadamov=Bqt3[xig8vsRm~>waiL2b`{QJv*_Ouv2qgj<v]v2BqfdR'X*X#Y-@3qr~Gqv~?p6hHv-]glPup5Lq+q?_%*b_{qF{n9b^{rOu4ARhpKvCD!+&~Bqp:5Dbb}nwoiKl&unuTuBv]v+ueunaXRf0=Jvh!0nKufu8v1w&w7q%w&uHrz:Rgnj5w,uxDJq/(!hNw'5ReCk0s2u3w/w'5ReFd>Za&!*UaA=<wkgsRnSJv^!%Refifw3vyRgOKu_B'!,<]gkiiu:w&Rh<=C@a^<B57@2F{[<B5@aW:=3away9A5aW=<B=C@a^<B57@2F{Ie-#`(^^^bCara.b8aza6!/bZ,!adTbnTbOb+aFaS!aAT9@Wf~2Wli3Dtl2@d,#Y&RfnRfmJwJZtN~GqyJva&!VyMg<v~Rm%iXuJu3Rm9Jv[_=]ih9wlkDRkCd1#`(@Wg>2Wls3cH#T(@<Rj*=>Ri|b~'#23s9h<~El.d'#Y&Dtxi^rzvdRl#d*#U%(o|B2s`hJwSaxRmDKv4B&!1:Rmdd5#`'Vx}to~Hq{x'f1v3(!BA5ba|bJv_&!Wfug1v]ReIdO+U/Y#&G}-8wze=Rh{g1v]ReHg/uQRf/by#)ibQwERl/cH#T(@<Rj+=>Ri{cNu+vlax-!(#a0qa9<Rii2;;bU{H;x<i=&X#Rk`<4wwi=C9H~8xAI(Y#<azRi@45wXI<B9;5bb~7dL(X#Xa(+!aL6Vy{g5QqOau:5au2@ay547EzbxOcU(UX-T#Ta#:Cbb|A?wjh/b_|SOw6ARgtihr}u7Rhy<d1#T)X1@@=I|~=ay<2@@=aybb}Sj3vLv;<d,#Y(56H}A978H}@dGpvs@uAu`vcw9*!aFa+ai%(b!aXa8.a?a[ozWey=sU2@G}Nch&U#Rf_WexKu+D#'!t:~Gr`~?r^j]uNr|~FRg*j^psurwJt|RmcKv)@&!)7Rkv~Br[@wxfO:Rl3co#U'6Rezj_q#vIuavjRltwzeyh@vr5JqD0!>aY?C9:9au@9Cb]}9cl#U*5;5<H||jbuus1ucv&Rfvg1v~d/pppzqFr^a--a~!aMat1(hFv;Wiz@@=Izoj5uuv-7Rix~Cw`fk2WlVcZ#X,k)u3vWs@u2]ktg;wEx'fBq(_2Wg/jTv|vV~EfoJv]!15x'hzqG!(P~EfU~CRl_j6v(us5x4i-#T(2WmZ?C2F|d>Kq<aj1!*jTqIsBv=Wl`~Cw`fi2WlWj`v0u*~>RlR=c>Z,k#u3vWs@u2]kr<c1Z+jTqIsBv=Wla~Cw`fm2WlXdmb3!a{(arZa`bkTa%TbQTa-a9+c'!aM!/[yL=Bqug.w'RifhFvyDRj.g>vgwyk^9]k^Jv3_@WfbAARkhJw2_[x|JvB_wkoIRoKwkoJRoLd'(Y#<]gm=<9<H|yd'%_X#skDtb3awwqkgNulRkgdB#^',9:p'hJwSaxRmEBwVb8@4=H|qLu+w50&!)@3qs~?pU>Awwn;;Rn=c:Z'ARn<=<qwKvC@!/&~BqqJv6!&]eVb^z^xRge'/a%+^`#Sge}6<4Rn3=]n0Pw2>Rn8Jw0!&>Rn:>Rn6cY#a7+!a&=<wkaNw~h3z_c5Z{=wjh#=]nLKv^D!&)Vyz=bW|swYb<WetcG#T(2wxa@qVx@gD#Y&b^|V5JwG&!5bb|pg/w&RgD@x=kHs=uAvn!a%%/'+RmSRh694Ro`g-vaRmRhHv-]mlxCcS#`&ba~.5cD#Ta)P~=d,#Y(56H{>978H{Dd_#{2^Y%_+qbbb{6g3sERhsbU{?dfa.,`a(Xa<!aiX#(55RiG54RiHcI#T'WiU3RiVNvdwtfcRlKNvdd,#Y&RlHRlExQgf.1*^T'X#Sgf}6Wn4=]hfPrk>Rn7Jw0!&>Rn5>Rn9Lunw?&a2!,5<oq@@wqfdRlJj5Q~=d,#Y(~ARfcOuN]fdDKw;ay(}i!547E}j?cI#T(@5bV}iCbV}hdv(^^Tb?a40,b##Tbo!a*bR!a<b|a/!aKai!aU[yK=]o^g:v>ReGJwPZtK<7Rh+h<~El,Pv#5ReR@awwxjCg,ulRjDJv6&!]j!z?aQeeg>w=Sh<eeJw;!&axEzOg,Qosc!#*:wkeJ]eJ>x'h-u(!%Ro.w~h.zPdNZ(X,Ya![x{;9ReY;wkgxRiF:x?ap#Y&RmUg<s2Rkod]+UY0TZ'!a&A9sw<=bczLNvuw{gqzNhJwSaxRmCKuLay!#&s_Rf-55b^{uJvZa!!c%#(55Ri654wmiu5RiuawLu,vp!+}^%b_}Y9;wkgxba}o>A9:=b^}zKuh=a''!3awRk3c*'!#aHRk6c+Z&Rk5Rk4Jv)&!awRjSawd9*`#0?C2@EzMj8u<uJ5RmbjQrquJu3x,k>uq@_+=ayb^|W~ARkEOuN]k@7dhzV^X/X&a-#zRzSb`zXcJzTT#2WkVKvDBzW!%FzY9;5bbzWjQrquJu3Jw3%!b`zU=ayb^zQd:#X(T-a!6Vyywxh}=b]{Jg=u1RiAdGp~qHtzv!w(wA+a+a;<!aJaYai'anasb(=azRmV:Cbb{MLq2vb!%')RjuRjrRjtRjqx3jnqCw3!%')Rk(Rk+Rk&Rk)Lq2vb!%')Rj{RjxRjzRjwLq2vb!%')RjsRjpRjfRjex3jcqCw3!%')Rk'Rk*RjkRjl9<CbbzfOu4ARhxLq2vb!%')RjyRjvRjhRjgx=joq*uKvb!%')+-Rk.Rk%Rj~Rk-Rk#Rj}x=jdq*uKvb!%')+-Rk,Rk!Rj|RjmRjjRjidAq&qKs@uAv8Aa.'*-a@a&0!aM@a5[y73Dsy3Ds|3Dt):wxgI2sHJwJZt.~Gqxwsf0ikrzt}Rl0Jvy_[xj~HqzKv_A|D!&WfP8axRoVcf,U#k(v]v+ueunaXRf1Ju}'!g8u#Ri=jQw!sCunLprq>!,')~<5qeGzq9F{W=c##%s5au:5aU3CBE|;d4#X(D!a&6Vygx(b;#(=]ed?C2F{N<capoq2r[a&!aPa9,'Pw;5s:@@=I|,55w_h|@@=IzcP~=x'fCqB_2Wl2>aU@@=I|1OuNBc1Z+jTqIsBv=Wlc~Cw`fl2WlZ~AcTa%!Z+jTqIsBv=Wlb~Cw`fh2WlYk+uNqJsBv=WlSg,u3dca3#UXaMYa)TaB-=cM|7T#<bI}l5@B932:aV2G{BOuNBJq:|M!5Ezt=<B=C@a^<B57@2F{v>cB{/T#=ay<bI{3Jv6!a.6BKq0ah&+!5E}HP~Ef{978BaU@@=Iza<7d#.Y#978BaU@@=IzH~AJq0!(@@=IzG978BaU@@=IzFe,aU*Y&^^^bvJb,b:bFad!a,c2Ta>aL.bo6!a#CbTa'T#Re{2Wlh2@G{yg6t~Ro_NvdRfticuRQRllJv3&!x&c|zs@Jw3!%RflwpfkRlpKuL;%(!Re<@G|C2GzdhIvuBwgjAg-u0RjAKQB%!(GzZ@G|5NuuRl7d='T+Y#Vy[g<v~Rm!==G|>JvA!)@wma=]m1ifuaw&RmnLs@vT'!|/+[y,g:v>ReTJw1!#qX=x!eC{bLu+wT&)ZtZauq_~Graci&U#F|89:r_Lupvq!.)&2RlG8RfaC=x!eF{_h?rpWlmd&'!#X|&]k::xJey#`'T|+<E|&2@H|%dE#(^,g;u.RiEg6vjRiC9xCkA{O|zY#g=ucRmXKs0@!&*@G|m@awRknJuh!,3d(}gY}eJvj!%Rm):Jw3!%Rm+Rm-Ls0w(&!a(a#@b[|6cZ#X'7RkxWgAOu4ARn'dH'U#Y*Vz-Wm'CARm}d]*#a%^a*T'aK!a<9bV{PC=p*Jw4!&SgxcbB5r]idw(wBRmF7xFkt#&`(Rm/Rm8E|!JuY_9:Rl5=wrgr2:bbxd@xXfB(a*#T+!.X0X1Ta/a'T&RlDRfL>RlyARl9b[z[>RfZ:RlL:RfRwlg/ARl;9;RlxKv,A/!%7s69<74=BA5ba{-8Bde#`a<XaKYa1,a'P~=wxfB2bZ}}?C972@@=I}r8@55B9;5bb}G978B2@@=aybb}3j3vLv;<Jw3&!>Rfk=ayb^}4~Ad1#`*@@=aybb{w2@>==<bbz]dx+UY#^UaF!a9!bB'Ya1.!ajXa#%olRhD[y=3Dt#Ov5BrHKuMB%!(Rf^Wep~HrJwkiQjKr|~FRg)Ku+D#'!t5~GrF~?rDdV)UY,Z/_7RkuG{<~BrBg,rlsO:235B@bX}|d?a1!#`(6Vyn5@d##Y+jTv|vV~EfIj]uNpn~FRfH7Lq2vb1!a9-978BaU@@=Iz9978BbU}#~AJq0!(@@=Iz8978BaU@@=Iz7~AJQ|}!978BbU}!JvkaK!AdUa21-U#`a+(g/vsRn~Ou!5RPj:rmu9WhOjXuvvNr}:RhAj^v(pyw8unRn[kPr}p|u7vwv]RiSBd;pppzq@qHQa?(b.!a.a`@.|xa(hFv;Wiyj5uuv-7Riw~Cw`fg2WlU978BbU|wOuNBJqG!(P~EfD~CRlQcZ#X,k)u3vWs@u2]ksg;wEx'f@q1_2Wg.j]uNpn~FRfqJv]!15x'h{qG!(@@=IzK~CRl^j6v(us5x4i,#T(2WmY?C2F{1>Kq<aj1!*jTqIsBv=Wld~Cw`fj2Wl[j`v0u*~>RlT=c>Z,k#u3vWs@u2]kq<c1Z+jTqIsBv=Wle~Cw`fn2Wl]dn1#c(a(b^a2!b/bAT(bj!aDa7bu,a_a{c0!2T0g:v>ReD2@G{42@G{5~DpM~<5rc=Bx6i>{RT#RnI@zCx]y]z:2Jv[!zr5Awyk]9]k]dD(Y+X#6Vz.g=wKtgwhaCwgmTWj2Lu,w%_+/[y-B;b^xeg3u3Rj-2@bX{*KrJ<!+'@Wg(g?QRlC@Jv`!%b[zIwsfII}8JQ_@w|kW|=Jv(%!AqcOuNBJvEzh!bYzjLs@wP#(0!oy@>RkdJwMZtc3Dtd@BcG#T'9bWxg2@2Fznd*#Y+;2x'c}w<zizixNgwa#Z'U+!/!a'!a+w~g~z6wcn{Rn}wcnzRn|5Rh%=]nJg5vuRmvNvdRlvcprJu}w*az*a#!%.a.'Bot9qT]kj@Wg'ay2Gzv@Jv`!%b[zEwsfHI}1;ck#Ux`<Cbbx_Lu+w!a&0*!wko*wwo,So,}6Juqxf!E}PigQuyRm`d3(`#8>Rn%:A5B;bZ~%KvhCa!a2!x>k7#Uxb@b{#xaRk7Jw0!)>wwhlShl}6>wwhmShm}6CJvB!.x'hhvj{!!5Bwkhhbaz}x'hivjz~!5Bwkhibaz|xEhTrNu,v-vpD!a%&/)a3a.,%Ro2t[CE{)@3re9b]{%wjo09:rgc:Z&Ro6=<riifuaw&RmoKrNA!%(Ro4>Ro89;Ri`dSaL'UYzxZb)7Rka3xRhT&!,!#^1U}vbaz{>>@=be}yC@:D5bazzKu+A&!}{?ba}y>>@=be}wxBh[t`u~vJvr!%a!a()a,a0a4RoC=]o;Ju(!%RoGRhdwjh`=]oAg>w#Ro?g5vuRo=NvdRl|Ku]C.!&;RoEJvB!%RoORoMBx'h[v+_?w~h`}~5?w~hd~!xKh]oiptu-utv.vp!#%&a30a@a'a+(a/aOp(o~p!RoDJu(!%RoHRhewjha=]oBNvdRl}g>w#Ro@g5vuRo>c[#X']o<CauRoRAd-#Y':RkpauRoQKu]C.!&;RoFJvB!%RoNRoPBx'h]v+_?w~ha}t5?w~he}ue!/UbhYacXaW^Tc&a;b:a-c/#b&aja1(!cL+!bKbt!bmcRc9aIc?8[yW3Dtt94Rg`Jv}!&SiRMzBhEebShEMNuPRe>x7gL#TzuwjirRipc<Z&>on;>z=h-MSh.Mwqczx'a7vj&!>Re4@=ResJt__NuPRi*NuPRi)j]uNr|~FRfzKrJ>_+@Wfy@Wf]2WocKrJ<!+'@Wg%g/QRl@@Jv`!&awRl<wsfFIzgLu(w*!.*&ShBMwvhIRhI9;RhNx1hK'!#Sn]Mx1hK~0!#:2<H~7cNu+w7D*'1ZtW>Rn1~?rOc:Z&Rn2=<rQ<7wjh&=BSnLMc]#X(6Vz)w[b=a!U#9wzgMc3#&(RgMRitRis<x,gKt`ax!&+SioM=BSilMc3#&(RgKRinRimKurB,!&SiQMzBhDebShDM6BJQ!(P~Efx978B2@@=I}WLrJw!!,a*&@G}O@9wkibRid@@x'fKwC!&SlDMSfLMjUv~Q~EfKKv3@a+!(hFv-]mpx/hYZ(C5RiWz<o/MwkhY?So/M@x,gbvfB*&!SgEM:SoeeehFu3:Rgbda(,^TZa)X/7Sg[eb:2RgI~BrMC@wgkc:wwkcRerx3h(uUvK!&*,SnOM4Sh*MArRg;wHRh(x=h;rJvPwI!a4',a'0@Wg&=BSh/Mg>w=Rh=g3w*wwgGRgGcW(X#;Sg}M2Gzk@Jv`!&awRl=wsfGIz`dKZ*T'Y-:RhR7RhQg5u-p`j6v(us5d,#Y+~Awkia?RicOuNBwkibba}Ld6p~tyu_vbAa'a+!a/'a3aEa8a!>Sh,ebJv{!&Sh@ebSaReb9;SgwebNuPRi(NvdRl)NuPRi'hHu^<Rm^Jvv_@Wl(g;u1Si/ebKu'B&!*Sh?eb@Wl'z@aPeb95Si.ebcpputyvjB)!,&a+0a%ShAMWeK@G}C@WfJ9;RhMwvhH9w{ia}ix,hJvRA1(!zAn[MRhHx1hJ~*!#hFv(BSn[MBJQ!(@@=I~'978B2@@=I}2db.Ua<'X}+T#a0XaG2G}E;wkg|wuh!Rh!x,hZu,@)!&So0MVy)C5RiXACJvB!&5RiY5RiZg8w)cG}*T#2@bU}=KsA>(!a.3wkhZba~(x,h^u(A!&(SoCMRhb5Bz=h[eb?w~hb~6x,h_u(A!&(SoDMRhc5Bz=h]eb?w~hc~6e)aA1T#T,^^^c-bMb&blcPaP(a/!0!bA=b5c@a(!bfbrc#2afwmhARnjwchORnp2Wlf3DtsNvdRl-2@wpa<]m0bx(#:awRk2@Jw3!%RfhwpfgRlnKQB%!(G{V@G|'NuuRl6d='T+Y#VyUg<v~Rl~==G|<Jv+'!aYShC}6@B<5?ba~8@Jw3'!g2QRljhLrpWlOd+#Y'g.w'rIg>w*wgj@g-u0Rj@Lu+wT&)ZtUauq]~GrGci&U#F|39:rELrNvj!.%*RhCwunfw~nf~:9;Ri]>wtnhg;wHRnhx3hDs@v~!/+'@Wfr@9RkSNu&Rlo=@<5GzoKs0@_+@Wl+@awRkmJuh!-3d(}pY#qWJvj!%Rm(:Jw3!%Rm,Rm*de&!1U-U#`)Re;@G|.@9Ri82@wjfvRlq=@<5GzpLvOvr!).&2RlF8Rf`C=x!eE{.Jw3_g2QRlkhLrpWlPde(!#U{s,UXa*Ta'[y'g:v>ReS;x0PZ&RnlRnn~HrKJw1}f!=x!eB|2w]aP(#Xa&a*Ta.Ua2a7=]iOd'#Y&Ro&WnWg;u.RiDg6vjRiBNvdRlzhNvj]nYJuW_2Wm3x)kFze{9d])!a.!,Y01!#&aC!a3RndC=ox~BrC@2b^{pg,rlse7x'ksuq!%Rm.E{xidw(wBRmGx9o+)X#wwo-So-}69:Rl4@xSf@a#XZ'X)X,Ta(/ARl8b[xc>RfY:RlI:RfQwlg.ARl:9;Rlwdn'#^XafaQa1X1TaHTa)@b[{zcZ#X'7RkwWg@Ou4ARn&x)kG#{,g7u/RkGdH'U#Y*Vz'Wm&CARm|bx#(A]gUbUzJj9Q~=d,#Y(56H}l978H{U7d,0#U*2>ABb_xZ978BbU{e~AJQ{g!978BbU{hxMh?ad{oUYZ.x1h?{l!#:2<H{mx3n[t{vl!,&a%3Ro(z=iS}6ARnr=Bwsn^wvn`Rnbd`*T}B0!#^X'BG{c9b]{a>>@=be}F?JvS!&BG{d7BG}(Bde#`a1X,Ya@!a'P~=wxf@2bZ}I56B2@@=aybb}08@55B9;5bb}<j3vLv;<Jw3&!>Rfg=ayb^}&OuNBKuLA!)a!P~=x#fD{f2@>==<bbzl?C972@@=Ix^d6rSu,v7w*C(0a)a6#B+a%!sQ[y?3Dt%3[xn~<5rLOu!5p@Ku+D#'!t7~GrP~?rNKvlaya7'!h+v-5qMg=t|cd,U#5AAaa5Abb{S@52B5@a[@52B5Gx[iXueu;d<#`a(!/549C;ag>23ExY5@Dah89b^~689Jv)!~2b[~1Lv'w(%*!a#bX|aPrmawRe]keu7uhv-q6rxu,q`xTo]/a5aU!bNaDXbi!b-!ao!b<bwA!#5@B932:aV2G|:d-)Y#hJrL>RhG<7@C5<H|_=Cau:5aj5@B932:bJ|ng>vIbs)#?C2F|9jPv0w.vISh-MKvUaz(.!9ABbb|[5;5<H|Eg>unwfh;9:4E|YjQsBt|vjx'hYq3!(?C2F|J:2<BaY?C2F|GOu!5x,g|p{ah!-(?C2F|c9:4E|OjXuvvNr}:Rh&i[w*t|cd+U#jJvsu)vsSn~Mkfrmu9p}u7vwv]So!McW#Xa!ax5@A5aY:5;5<H|>kJv~vYrquJu3x4ib#T)2@SmZM?C2F|Bj:rmu9@xPhI(a*a#U#`a3-5Abb|L~@:RhK9:4E|0@52B5G|#C::aY?C2F|-:2<BaY?C2F|.5Jvk!a)javYrquJu3x4ia#T)2@SmYM?C2F|HAxPhH(!a#U#`a*-5Abb|4~@:RhJ9:4E|R@52B5G|F:2<BaY?C2F|Sc^#Xa2j=Qq5CJvB!-g<v{z;hhM?C2F|Zi[vrv{z;hiM?C2F|XKsA>!a)-g<v{z;h[eb?C2F|]i[vrv{z;h]eb?C2F|^iZu.vix,hZq3ah!.(?C2F|QOu!5ShXM:2<BaY?C2F|P", 13494, 2713, 49, 25, 61);
  var T;
  (function(e2) {
    e2[e2.VALUE_LENGTH = 49152] = "VALUE_LENGTH", e2[e2.FLAG13 = 8192] = "FLAG13", e2[e2.BRANCH_LENGTH = 8064] = "BRANCH_LENGTH", e2[e2.JUMP_TABLE = 127] = "JUMP_TABLE", e2[e2.VALUE_MASK = 8191] = "VALUE_MASK";
  })(T || (T = {}));
  function E(e2) {
    "@babel/helpers - typeof";
    return E = typeof Symbol == "function" && typeof Symbol.iterator == "symbol" ? function(e3) {
      return typeof e3;
    } : function(e3) {
      return e3 && typeof Symbol == "function" && e3.constructor === Symbol && e3 !== Symbol.prototype ? "symbol" : typeof e3;
    }, E(e2);
  }
  function de(e2, t2) {
    if (E(e2) != "object" || !e2) return e2;
    var n2 = e2[Symbol.toPrimitive];
    if (n2 !== void 0) {
      var r2 = n2.call(e2, t2 || "default");
      if (E(r2) != "object") return r2;
      throw TypeError("@@toPrimitive must return a primitive value.");
    }
    return (t2 === "string" ? String : Number)(e2);
  }
  function fe(e2) {
    var t2 = de(e2, "string");
    return E(t2) == "symbol" ? t2 : t2 + "";
  }
  function D(e2, t2, n2) {
    return (t2 = fe(t2)) in e2 ? Object.defineProperty(e2, t2, {
      value: n2,
      enumerable: true,
      configurable: true,
      writable: true
    }) : e2[t2] = n2, e2;
  }
  var O;
  (function(e2) {
    e2[e2.AMP = 38] = "AMP", e2[e2.NUM = 35] = "NUM", e2[e2.SEMI = 59] = "SEMI", e2[e2.EQUALS = 61] = "EQUALS", e2[e2.ZERO = 48] = "ZERO", e2[e2.NINE = 57] = "NINE", e2[e2.LOWER_A = 97] = "LOWER_A", e2[e2.LOWER_X = 120] = "LOWER_X";
  })(O || (O = {}));
  var k = 32;
  var pe = 21;
  var me = 2097151;
  var he = 2047;
  var ge = 0;
  function _e(e2) {
    let t2 = e2 >>> pe;
    return t2 === he ? ge : t2;
  }
  function ve(e2) {
    return e2 - O.ZERO >>> 0 <= 9;
  }
  function ye(e2) {
    return (e2 | k) - O.LOWER_A >>> 0 <= 5;
  }
  function be(e2) {
    return (e2 | k) - O.LOWER_A >>> 0 <= 25;
  }
  function xe(e2) {
    return e2 === O.EQUALS || be(e2) || ve(e2);
  }
  var Se;
  (function(e2) {
    e2[e2.EntityStart = 0] = "EntityStart", e2[e2.NumericStart = 1] = "NumericStart", e2[e2.NumericDecimal = 2] = "NumericDecimal", e2[e2.NumericHex = 3] = "NumericHex", e2[e2.NamedEntity = 4] = "NamedEntity";
  })(Se || (Se = {}));
  var Ce;
  (function(e2) {
    e2[e2.Legacy = 0] = "Legacy", e2[e2.Strict = 1] = "Strict", e2[e2.Attribute = 2] = "Attribute";
  })(Ce || (Ce = {}));
  function we(e2, t2, n2, r2) {
    let i2 = (t2 & T.BRANCH_LENGTH) >> 7, a2 = t2 & T.JUMP_TABLE;
    if (a2) {
      if (i2 === 0) return r2 === a2 ? n2 : -1;
      let t3 = r2 - a2;
      if (t3 >>> 0 >= i2) return -1;
      let o3 = e2[n2 + t3];
      return o3 === 0 ? -1 : n2 + i2 + o3 - 1 & 65535;
    }
    if (i2 === 0) return -1;
    let o2 = i2 + 1 >> 1, s2 = n2 + o2 + i2;
    for (let t3 = 0; t3 < i2; t3++) {
      let i3 = e2[n2 + (t3 >> 1)] >> ((t3 & 1) << 3) & 255;
      if (i3 === r2) return s2 + e2[n2 + o2 + t3] & 65535;
      if (i3 > r2) return -1;
    }
    return -1;
  }
  function Te(e2, t2, n2) {
    return n2 === 1 ? String.fromCharCode(e2[t2] & T.VALUE_MASK) : n2 === 2 ? String.fromCharCode(e2[t2 + 1]) : String.fromCharCode(e2[t2 + 1], e2[t2 + 2]);
  }
  function Ee(e2, t2, n2) {
    let r2 = t2 + 1, i2 = 0, a2 = r2;
    if (r2 < n2 && (e2.charCodeAt(r2) | k) === O.LOWER_X) for (r2 += 1, a2 = r2; r2 < n2; ) {
      let t3 = e2.charCodeAt(r2);
      if (ve(t3)) i2 = i2 * 16 + (t3 - O.ZERO);
      else if (ye(t3)) i2 = i2 * 16 + ((t3 | k) - O.LOWER_A + 10);
      else break;
      r2 += 1;
    }
    else for (; r2 < n2; ) {
      let t3 = e2.charCodeAt(r2) - O.ZERO;
      if (t3 >>> 0 > 9) break;
      i2 = i2 * 10 + t3, r2 += 1;
    }
    if (r2 === a2) return 0;
    r2 < n2 && e2.charCodeAt(r2) === O.SEMI && (r2 += 1), i2 > 1114111 && (i2 = 1114112);
    let o2 = r2 - t2;
    return o2 >= he && (ge = o2, o2 = he), o2 << pe | i2;
  }
  function De(e2, t2, n2) {
    let r2 = ue, i2 = e2.indexOf("&");
    if (i2 < 0) return e2;
    let a2 = e2.length, o2 = 0, s2 = "", c2 = r2[0], l2 = c2 & T.JUMP_TABLE, u2 = (c2 & T.BRANCH_LENGTH) >> 7;
    do {
      let c3 = i2 + 1, d2 = e2.charCodeAt(c3), f2, p2;
      if (d2 === O.NUM) {
        let n3 = Ee(e2, c3, a2);
        f2 = _e(n3), t2 && f2 > 0 && e2.charCodeAt(c3 + f2 - 1) !== O.SEMI && (f2 = 0), p2 = f2 === 0 ? "" : ce(n3 & me);
      } else if (be(d2)) {
        f2 = 0, p2 = "";
        let n3 = d2 - l2, i3;
        if (n3 >>> 0 < u2) {
          let e3 = r2[1 + n3];
          i3 = e3 === 0 ? -1 : u2 + e3 & 65535;
        } else i3 = -1;
        let o3 = 0, s3 = 0, m2 = i3 < 0 ? 0 : r2[i3], h2 = c3 + 1;
        trie: for (; h2 < a2; ) {
          for (; (m2 & (T.VALUE_LENGTH | T.FLAG13)) === 0 && (m2 & T.JUMP_TABLE) !== 0; ) {
            let t3 = m2 & T.JUMP_TABLE, n5 = (m2 & T.BRANCH_LENGTH) >> 7;
            if (n5 === 0) {
              if (e2.charCodeAt(h2) !== t3) break trie;
              i3 += 1;
            } else {
              let a3 = e2.charCodeAt(h2) - t3;
              if (a3 >>> 0 >= n5) break trie;
              let o4 = r2[i3 + 1 + a3];
              if (o4 === 0) break trie;
              i3 = i3 + n5 + o4 & 65535;
            }
            if (m2 = r2[i3], h2 += 1, h2 >= a2) break trie;
          }
          if ((m2 & (T.VALUE_LENGTH | T.FLAG13)) === T.FLAG13) {
            let t3 = (m2 & T.BRANCH_LENGTH) >> 7;
            if (e2.charCodeAt(h2) !== (m2 & T.JUMP_TABLE)) break;
            h2 += 1;
            let n5 = t3 - 1, a3 = i3 + 1, o4 = 0;
            for (; o4 + 1 < n5; o4 += 2) {
              let t4 = r2[a3];
              if (e2.charCodeAt(h2) !== (t4 & 255) || (h2 += 1, e2.charCodeAt(h2) !== (t4 >> 8 & 255))) break trie;
              h2 += 1, a3 += 1;
            }
            if (o4 < n5) {
              if (e2.charCodeAt(h2) !== (r2[a3] & 255)) break;
              h2 += 1;
            }
            i3 += 1 + (t3 >> 1), m2 = r2[i3];
            continue;
          }
          let n4 = m2 >>> 14, l3 = e2.charCodeAt(h2);
          if (n4 !== 0) {
            if (l3 === O.SEMI) {
              f2 = h2 - c3 + 1, p2 = n4 === 1 ? String.fromCharCode(m2 & T.VALUE_MASK) : Te(r2, i3, n4);
              break;
            }
            if (!t2 && (m2 & T.FLAG13) === 0 && (f2 = h2 - c3, o3 = i3, s3 = n4), n4 === 1) break;
          }
          let u3 = we(r2, m2, i3 + (n4 || 1), l3);
          if (u3 < 0) break;
          i3 = u3, m2 = r2[i3], h2 += 1;
        }
        if (p2 === "") {
          let e3 = m2 >>> 14;
          e3 !== 0 && !t2 && (m2 & T.FLAG13) === 0 && (f2 = h2 - c3, o3 = i3, s3 = e3), f2 > 0 && (p2 = Te(r2, o3, s3));
        }
      } else f2 = 0, p2 = "";
      f2 === 0 || n2 && d2 !== O.NUM && e2.charCodeAt(c3 + f2 - 1) !== O.SEMI && c3 + f2 < a2 && xe(e2.charCodeAt(c3 + f2)) ? i2 = c3 : (o2 < i2 && (s2 += e2.slice(o2, i2)), s2 += p2, i2 = o2 = c3 + f2), e2.charCodeAt(i2) !== O.AMP && (i2 = e2.indexOf("&", i2));
    } while (i2 >= 0);
    return s2 + e2.slice(o2);
  }
  function Oe(e2) {
    return De(e2, true, false);
  }
  var ke = /* @__PURE__ */ t({
    arrayReplaceAt: () => je,
    asciiTrim: () => R,
    callable: () => Ae,
    escapeHtml: () => M,
    escapeRE: () => Ue,
    fromCodePoint: () => A,
    isMdAsciiPunct: () => I,
    isPunctChar: () => We,
    isPunctCharCode: () => F,
    isSpace: () => N,
    isValidEntityCode: () => Me,
    isWhiteSpace: () => P,
    lib: () => Ke,
    normalizeReference: () => L,
    unescapeAll: () => j,
    unescapeMd: () => Le
  });
  function Ae(e2) {
    let t2 = function(...n2) {
      return Reflect.construct(e2, n2, new.target && new.target !== t2 ? new.target : e2);
    };
    return Object.defineProperty(t2, "name", { value: e2.name }), Object.setPrototypeOf(t2, e2), t2.prototype = e2.prototype, t2;
  }
  function je(e2, t2, n2) {
    return [].concat(e2.slice(0, t2), n2, e2.slice(t2 + 1));
  }
  function Me(e2) {
    return !(e2 >= 55296 && e2 <= 57343 || e2 >= 64976 && e2 <= 65007 || (e2 & 65535) == 65535 || (e2 & 65535) == 65534 || e2 >= 0 && e2 <= 8 || e2 === 11 || e2 >= 14 && e2 <= 31 || e2 >= 127 && e2 <= 159 || e2 > 1114111);
  }
  function A(e2) {
    if (e2 > 65535) {
      e2 -= 65536;
      let t2 = 55296 + (e2 >> 10), n2 = 56320 + (e2 & 1023);
      return String.fromCharCode(t2, n2);
    }
    return String.fromCharCode(e2);
  }
  var Ne = /\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g;
  var Pe = RegExp(`${Ne.source}|&([a-z#][a-z0-9]{1,31});`, "gi");
  var Fe = /^#((?:x[a-f0-9]{1,8}|[0-9]{1,8}))$/i;
  function Ie(e2, t2) {
    if (t2.charCodeAt(0) === 35 && Fe.test(t2)) {
      let n3 = t2[1].toLowerCase() === "x" ? parseInt(t2.slice(2), 16) : parseInt(t2.slice(1), 10);
      return Me(n3) ? A(n3) : e2;
    }
    let n2 = Oe(e2);
    return n2 === e2 ? e2 : n2;
  }
  function Le(e2) {
    return e2.indexOf("\\") < 0 ? e2 : e2.replace(Ne, "$1");
  }
  function j(e2) {
    return e2.indexOf("\\") < 0 && e2.indexOf("&") < 0 ? e2 : e2.replace(Pe, function(e3, t2, n2) {
      return t2 || Ie(e3, n2);
    });
  }
  var Re = /[&<>"]/;
  var ze = /[&<>"]/g;
  var Be = {
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;"
  };
  function Ve(e2) {
    return Be[e2];
  }
  function M(e2) {
    return Re.test(e2) ? e2.replace(ze, Ve) : e2;
  }
  var He = /[.?*+^$[\]\\(){}|-]/g;
  function Ue(e2) {
    return e2.replace(He, "\\$&");
  }
  function N(e2) {
    switch (e2) {
      case 9:
      case 32:
        return true;
    }
    return false;
  }
  function P(e2) {
    if (e2 >= 8192 && e2 <= 8202) return true;
    switch (e2) {
      case 9:
      case 10:
      case 11:
      case 12:
      case 13:
      case 32:
      case 160:
      case 5760:
      case 8239:
      case 8287:
      case 12288:
        return true;
    }
    return false;
  }
  function We(e2) {
    return ne.test(e2) || re.test(e2);
  }
  function F(e2) {
    return We(A(e2));
  }
  function I(e2) {
    switch (e2) {
      case 33:
      case 34:
      case 35:
      case 36:
      case 37:
      case 38:
      case 39:
      case 40:
      case 41:
      case 42:
      case 43:
      case 44:
      case 45:
      case 46:
      case 47:
      case 58:
      case 59:
      case 60:
      case 61:
      case 62:
      case 63:
      case 64:
      case 91:
      case 92:
      case 93:
      case 94:
      case 95:
      case 96:
      case 123:
      case 124:
      case 125:
      case 126:
        return true;
      default:
        return false;
    }
  }
  function L(e2) {
    return e2 = e2.trim().replace(/\s+/g, " "), e2.toLowerCase().toUpperCase();
  }
  function Ge(e2) {
    return e2 === 32 || e2 === 9 || e2 === 10 || e2 === 13;
  }
  function R(e2) {
    let t2 = 0;
    for (; t2 < e2.length && Ge(e2.charCodeAt(t2)); t2++) ;
    let n2 = e2.length - 1;
    for (; n2 >= t2 && Ge(e2.charCodeAt(n2)); n2--) ;
    return e2.slice(t2, n2 + 1);
  }
  var Ke = {
    mdurl: x,
    ucmicro: S
  };
  function qe(e2, t2, n2) {
    let r2, i2, a2, o2, s2 = e2.posMax, c2 = e2.pos;
    for (e2.pos = t2 + 1, r2 = 1; e2.pos < s2; ) {
      if (a2 = e2.src.charCodeAt(e2.pos), a2 === 93 && (r2--, r2 === 0)) {
        i2 = true;
        break;
      }
      if (o2 = e2.pos, e2.md.inline.skipToken(e2), a2 === 91) {
        if (o2 === e2.pos - 1) r2++;
        else if (n2) return e2.pos = c2, -1;
      }
    }
    let l2 = -1;
    return i2 && (l2 = e2.pos), e2.pos = c2, l2;
  }
  function Je(e2, t2, n2) {
    let r2, i2 = t2, a2 = {
      ok: false,
      pos: 0,
      str: ""
    };
    if (e2.charCodeAt(i2) === 60) {
      for (i2++; i2 < n2; ) {
        if (r2 = e2.charCodeAt(i2), r2 === 10 || r2 === 60) return a2;
        if (r2 === 62) return a2.pos = i2 + 1, a2.str = j(e2.slice(t2 + 1, i2)), a2.ok = true, a2;
        r2 === 92 && i2 + 1 < n2 ? i2 += 2 : i2++;
      }
      return a2;
    }
    let o2 = 0;
    for (; i2 < n2 && (r2 = e2.charCodeAt(i2), !(r2 === 32 || r2 < 32 || r2 === 127)); ) if (r2 === 92 && i2 + 1 < n2) {
      if (e2.charCodeAt(i2 + 1) === 32) {
        i2++;
        continue;
      }
      i2 += 2;
    } else {
      if (r2 === 40 && (o2++, o2 > 32)) return a2;
      if (r2 === 41) {
        if (o2 === 0) break;
        o2--;
      }
      i2++;
    }
    return t2 === i2 || o2 !== 0 || (a2.str = j(e2.slice(t2, i2)), a2.pos = i2, a2.ok = true), a2;
  }
  function Ye(e2, t2, n2, r2) {
    let i2, a2 = t2, o2 = {
      ok: false,
      can_continue: false,
      pos: 0,
      str: "",
      marker: 0
    };
    if (r2) o2.str = r2.str, o2.marker = r2.marker;
    else {
      if (a2 >= n2) return o2;
      let r3 = e2.charCodeAt(a2);
      if (r3 !== 34 && r3 !== 39 && r3 !== 40) return o2;
      t2++, a2++, r3 === 40 && (r3 = 41), o2.marker = r3;
    }
    for (; a2 < n2; ) {
      if (i2 = e2.charCodeAt(a2), i2 === o2.marker) return o2.pos = a2 + 1, o2.str += j(e2.slice(t2, a2)), o2.ok = true, o2;
      if (i2 === 40 && o2.marker === 41) return o2;
      i2 === 92 && a2 + 1 < n2 && a2++, a2++;
    }
    return o2.can_continue = true, o2.str += j(e2.slice(t2, a2)), o2;
  }
  var Xe = /* @__PURE__ */ t({
    parseLinkDestination: () => Je,
    parseLinkLabel: () => qe,
    parseLinkTitle: () => Ye
  });
  var z = class {
    constructor(e2, t2, n2) {
      D(this, "map", null), D(this, "level", 0), D(this, "children", null), D(this, "content", ""), D(this, "markup", ""), D(this, "info", ""), D(this, "block", false), D(this, "hidden", false), this.type = e2, this.tag = t2, this.attrs = null, this.nesting = n2, this.meta = null;
    }
    attrIndex(e2) {
      if (!this.attrs) return -1;
      let t2 = this.attrs;
      for (let n2 = 0, r2 = t2.length; n2 < r2; n2++) if (t2[n2][0] === e2) return n2;
      return -1;
    }
    attrPush(e2) {
      this.attrs ? this.attrs.push(e2) : this.attrs = [e2];
    }
    attrSet(e2, t2) {
      let n2 = this.attrIndex(e2), r2 = [e2, t2];
      n2 < 0 ? this.attrPush(r2) : this.attrs[n2] = r2;
    }
    attrGet(e2) {
      let t2 = this.attrIndex(e2), n2 = null;
      return t2 >= 0 && (n2 = this.attrs[t2][1]), n2;
    }
    attrJoin(e2, t2) {
      let n2 = this.attrIndex(e2);
      n2 < 0 ? this.attrPush([e2, t2]) : this.attrs[n2][1] = `${this.attrs[n2][1]} ${t2}`;
    }
  };
  var B = class {
    constructor() {
      D(this, "__rules__", []), D(this, "__cache__", null);
    }
    __find__(e2) {
      for (let t2 = 0; t2 < this.__rules__.length; t2++) if (this.__rules__[t2].name === e2) return t2;
      return -1;
    }
    __compile__() {
      let e2 = /* @__PURE__ */ new Set();
      this.__rules__.forEach((t2) => {
        t2.enabled && t2.alt.forEach((t3) => {
          t3 && e2.add(t3);
        });
      }), this.__cache__ = /* @__PURE__ */ Object.create(null), this.__cache__[""] = [], this.__rules__.forEach((e3) => {
        e3.enabled && this.__cache__[""].push(e3.fn);
      }), e2.forEach((e3) => {
        this.__cache__[e3] = [], this.__rules__.forEach((t2) => {
          t2.enabled && t2.alt.indexOf(e3) >= 0 && this.__cache__[e3].push(t2.fn);
        });
      });
    }
    at(e2, t2, n2 = {}) {
      let r2 = this.__find__(e2);
      if (r2 === -1) throw Error(`Parser rule not found: ${e2}`);
      this.__rules__[r2].fn = t2, this.__rules__[r2].alt = n2.alt || [], this.__cache__ = null;
    }
    before(e2, t2, n2, r2 = {}) {
      let i2 = this.__find__(e2);
      if (i2 === -1) throw Error(`Parser rule not found: ${e2}`);
      this.__rules__.splice(i2, 0, {
        name: t2,
        enabled: true,
        fn: n2,
        alt: r2.alt || []
      }), this.__cache__ = null;
    }
    after(e2, t2, n2, r2 = {}) {
      let i2 = this.__find__(e2);
      if (i2 === -1) throw Error(`Parser rule not found: ${e2}`);
      this.__rules__.splice(i2 + 1, 0, {
        name: t2,
        enabled: true,
        fn: n2,
        alt: r2.alt || []
      }), this.__cache__ = null;
    }
    push(e2, t2, n2 = {}) {
      this.__rules__.push({
        name: e2,
        enabled: true,
        fn: t2,
        alt: n2.alt || []
      }), this.__cache__ = null;
    }
    enable(e2, t2 = false) {
      Array.isArray(e2) || (e2 = [e2]);
      let n2 = [];
      return e2.forEach((e3) => {
        let r2 = this.__find__(e3);
        if (r2 < 0) {
          if (t2) return;
          throw Error(`Rules manager: invalid rule name ${e3}`);
        }
        this.__rules__[r2].enabled = true, n2.push(e3);
      }), this.__cache__ = null, n2;
    }
    enableOnly(e2, t2 = false) {
      Array.isArray(e2) || (e2 = [e2]), this.__rules__.forEach((e3) => {
        e3.enabled = false;
      }), this.enable(e2, t2);
    }
    disable(e2, t2 = false) {
      Array.isArray(e2) || (e2 = [e2]);
      let n2 = [];
      return e2.forEach((e3) => {
        let r2 = this.__find__(e3);
        if (r2 < 0) {
          if (t2) return;
          throw Error(`Rules manager: invalid rule name ${e3}`);
        }
        this.__rules__[r2].enabled = false, n2.push(e3);
      }), this.__cache__ = null, n2;
    }
    getRules(e2) {
      return this.__cache__ || this.__compile__(), this.__cache__[e2] || [];
    }
  };
  var V = {};
  V.code_inline = function(e2, t2, n2, r2, i2) {
    let a2 = e2[t2];
    return `<code${i2.renderAttrs(a2)}>${M(a2.content)}</code>`;
  }, V.code_block = function(e2, t2, n2, r2, i2) {
    let a2 = e2[t2];
    return `<pre${i2.renderAttrs(a2)}><code>${M(e2[t2].content)}</code></pre>
`;
  }, V.fence = function(e2, t2, n2, r2, i2) {
    let a2 = e2[t2], o2 = a2.info ? j(a2.info).trim() : "", s2 = "", c2 = "";
    if (o2) {
      let e3 = o2.split(/(\s+)/g);
      s2 = e3[0], c2 = e3.slice(2).join("");
    }
    let l2;
    if (l2 = n2.highlight && n2.highlight(a2.content, s2, c2) || M(a2.content), l2.indexOf("<pre") === 0) return l2 + "\n";
    if (o2) {
      let e3 = a2.attrIndex("class"), t3 = a2.attrs ? a2.attrs.slice() : [];
      e3 < 0 ? t3.push(["class", `${n2.langPrefix}${s2}`]) : (t3[e3] = [t3[e3][0], t3[e3][1]], t3[e3][1] += ` ${n2.langPrefix}${s2}`);
      let r3 = { attrs: t3 };
      return `<pre><code${i2.renderAttrs(r3)}>${l2}</code></pre>
`;
    }
    return `<pre><code${i2.renderAttrs(a2)}>${l2}</code></pre>
`;
  }, V.image = function(e2, t2, n2, r2, i2) {
    let a2 = e2[t2];
    return a2.attrs[a2.attrIndex("alt")][1] = i2.renderInlineAsText(a2.children, n2, r2), i2.renderToken(e2, t2, n2);
  }, V.hardbreak = function(e2, t2, n2) {
    return n2.xhtmlOut ? "<br />\n" : "<br>\n";
  }, V.softbreak = function(e2, t2, n2) {
    return n2.breaks ? n2.xhtmlOut ? "<br />\n" : "<br>\n" : "\n";
  }, V.text = function(e2, t2) {
    return M(e2[t2].content);
  }, V.html_block = function(e2, t2) {
    return e2[t2].content;
  }, V.html_inline = function(e2, t2) {
    return e2[t2].content;
  };
  var Ze = class {
    constructor() {
      D(this, "rules", Object.assign({}, V));
    }
    renderAttrs(e2) {
      let t2, n2, r2;
      if (!e2.attrs) return "";
      for (r2 = "", t2 = 0, n2 = e2.attrs.length; t2 < n2; t2++) r2 += ` ${M(e2.attrs[t2][0])}="${M(String(e2.attrs[t2][1]))}"`;
      return r2;
    }
    renderToken(e2, t2, n2) {
      let r2 = e2[t2], i2 = "";
      if (r2.hidden) return "";
      let a2 = t2 - 1;
      for (; a2 >= 0 && e2[a2].hidden && e2[a2].nesting === 0; ) a2--;
      r2.block && r2.nesting !== -1 && a2 >= 0 && e2[a2].hidden && e2[a2].nesting === -1 && (i2 += "\n"), i2 += (r2.nesting === -1 ? "</" : "<") + r2.tag, i2 += this.renderAttrs(r2), r2.nesting === 0 && n2.xhtmlOut && (i2 += " /");
      let o2 = false;
      if (r2.block && (o2 = true, r2.nesting === 1)) {
        let n3 = t2 + 1;
        for (; n3 < e2.length && e2[n3].hidden && e2[n3].nesting === 0; ) n3++;
        if (n3 < e2.length) {
          let t3 = e2[n3];
          (t3.type === "inline" || t3.hidden || t3.nesting === -1 && t3.tag === r2.tag) && (o2 = false);
        }
      }
      return i2 += o2 ? ">\n" : ">", i2;
    }
    renderInline(e2, t2, n2) {
      let r2 = "", i2 = this.rules;
      for (let a2 = 0, o2 = e2.length; a2 < o2; a2++) {
        let o3 = e2[a2].type;
        i2[o3] === void 0 ? r2 += this.renderToken(e2, a2, t2) : r2 += i2[o3](e2, a2, t2, n2, this);
      }
      return r2;
    }
    renderInlineAsText(e2, t2, n2) {
      let r2 = "";
      for (let i2 = 0, a2 = e2.length; i2 < a2; i2++) switch (e2[i2].type) {
        case "text":
        case "code_inline":
          r2 += e2[i2].content;
          break;
        case "image":
          r2 += this.renderInlineAsText(e2[i2].children, t2, n2);
          break;
        case "html_inline":
        case "html_block":
          r2 += e2[i2].content;
          break;
        case "softbreak":
        case "hardbreak":
          r2 += "\n";
      }
      return r2;
    }
    render(e2, t2, n2) {
      let r2 = "", i2 = this.rules;
      for (let a2 = 0, o2 = e2.length; a2 < o2; a2++) {
        let o3 = e2[a2].type;
        o3 === "inline" ? r2 += this.renderInline(e2[a2].children, t2, n2) : i2[o3] === void 0 ? r2 += this.renderToken(e2, a2, t2) : r2 += i2[o3](e2, a2, t2, n2, this);
      }
      return r2;
    }
  };
  var Qe = class {
    constructor(e2, t2, n2) {
      D(this, "tokens", []), D(this, "inlineMode", false), D(this, "Token", z), this.src = e2, this.env = n2, this.md = t2;
    }
  };
  var $e = /\r\n?/g;
  var et = /\0/g;
  function tt(e2) {
    let t2;
    t2 = e2.src.replace($e, "\n"), t2 = t2.replace(et, "\uFFFD"), e2.src = t2;
  }
  function nt(e2) {
    let t2;
    e2.inlineMode ? (t2 = new e2.Token("inline", "", 0), t2.content = e2.src, t2.map = [0, 1], t2.children = [], e2.tokens.push(t2)) : e2.md.block.parse(e2.src, e2.md, e2.env, e2.tokens);
  }
  function rt(e2) {
    let t2 = e2.tokens, n2 = 0;
    for (let e3 = 0; e3 < t2.length; e3++) t2[e3].type !== "reference_definition" && (e3 !== n2 && (t2[n2] = t2[e3]), n2++);
    t2.length !== n2 && (t2.length = n2);
  }
  function it(e2) {
    let t2 = e2.tokens;
    for (let n2 = 0, r2 = t2.length; n2 < r2; n2++) {
      let r3 = t2[n2];
      r3.type === "inline" && e2.md.inline.parse(r3.content, e2.md, e2.env, r3.children);
    }
  }
  function at(e2) {
    return /^<a[>\s]/i.test(e2);
  }
  function ot(e2) {
    return /^<\/a\s*>/i.test(e2);
  }
  function st(e2) {
    let t2 = e2.tokens;
    if (e2.md.options.linkify) for (let n2 = 0, r2 = t2.length; n2 < r2; n2++) {
      if (t2[n2].type !== "inline" || !e2.md.linkify.test(t2[n2].content)) continue;
      let r3 = t2[n2].children, i2 = [], a2 = 0;
      for (let t3 = r3.length - 1; t3 >= 0; t3--) {
        let n3 = r3[t3];
        if (n3.type === "link_close") for (t3--; r3[t3].level !== n3.level && r3[t3].type !== "link_open"; ) t3--;
        else if (n3.type === "html_inline" && (at(n3.content) && a2 > 0 && a2--, ot(n3.content) && a2++), !(a2 > 0) && n3.type === "text" && e2.md.linkify.test(n3.content)) {
          let a3 = n3.content, o2 = e2.md.linkify.match(a3), s2 = [], c2 = n3.level, l2 = 0;
          o2.length > 0 && o2[0].index === 0 && t3 > 0 && r3[t3 - 1].type === "text_special" && (o2 = o2.slice(1));
          for (let t4 = 0; t4 < o2.length; t4++) {
            let n4 = o2[t4].url, r4 = e2.md.normalizeLink(n4);
            if (!e2.md.validateLink(r4)) continue;
            let i3 = o2[t4].text;
            i3 = o2[t4].schema ? o2[t4].schema === "mailto:" && !/^mailto:/i.test(i3) ? e2.md.normalizeLinkText(`mailto:${i3}`).replace(/^mailto:/, "") : e2.md.normalizeLinkText(i3) : e2.md.normalizeLinkText(`http://${i3}`).replace(/^http:\/\//, "");
            let u2 = o2[t4].index;
            if (u2 > l2) {
              let t5 = new e2.Token("text", "", 0);
              t5.content = a3.slice(l2, u2), t5.level = c2, s2.push(t5);
            }
            let d2 = new e2.Token("link_open", "a", 1);
            d2.attrs = [["href", r4]], d2.level = c2++, d2.markup = "linkify", d2.info = "auto", s2.push(d2);
            let f2 = new e2.Token("text", "", 0);
            f2.content = i3, f2.level = c2, s2.push(f2);
            let p2 = new e2.Token("link_close", "a", -1);
            p2.level = --c2, p2.markup = "linkify", p2.info = "auto", s2.push(p2), l2 = o2[t4].lastIndex;
          }
          if (l2 < a3.length) {
            let t4 = new e2.Token("text", "", 0);
            t4.content = a3.slice(l2), t4.level = c2, s2.push(t4);
          }
          i2.push({
            index: t3,
            nodes: s2
          });
        }
      }
      if (i2.length > 0) {
        let e3 = r3.length;
        for (let t3 of i2) e3 += t3.nodes.length - 1;
        let a3 = Array(e3), o2 = 0, s2 = 0;
        i2.reverse();
        for (let e4 = 0; e4 < r3.length; e4++) {
          let t3 = i2[o2];
          if ((t3 == null ? void 0 : t3.index) === e4) {
            for (let e5 of t3.nodes) a3[s2++] = e5;
            o2++;
          } else a3[s2++] = r3[e4];
        }
        t2[n2].children = a3;
      }
    }
  }
  var ct = /\+-|\.\.|\?\?\?\?|!!!!|,,|--/;
  var lt = /\((c|tm|r)\)/i;
  var ut = /\((c|tm|r)\)/gi;
  var dt = {
    c: "\xA9",
    r: "\xAE",
    tm: "\u2122"
  };
  function ft(e2, t2) {
    return dt[t2.toLowerCase()];
  }
  function pt(e2) {
    let t2 = 0;
    for (let n2 = e2.length - 1; n2 >= 0; n2--) {
      let r2 = e2[n2];
      r2.type === "text" && !t2 && (r2.content = r2.content.replace(ut, ft)), r2.type === "link_open" && r2.info === "auto" && t2--, r2.type === "link_close" && r2.info === "auto" && t2++;
    }
  }
  function mt(e2) {
    let t2 = 0;
    for (let n2 = e2.length - 1; n2 >= 0; n2--) {
      let r2 = e2[n2];
      r2.type === "text" && !t2 && ct.test(r2.content) && (r2.content = r2.content.replace(/\+-/g, "\xB1").replace(/\.{2,}/g, "\u2026").replace(/([?!])…/g, "$1..").replace(/([?!]){4,}/g, "$1$1$1").replace(/,{2,}/g, ",").replace(/(^|[^-])---(?=[^-]|$)/gm, "$1\u2014").replace(/(^|\s)--(?=\s|$)/gm, "$1\u2013").replace(/(^|[^-\s])--(?=[^-\s]|$)/gm, "$1\u2013")), r2.type === "link_open" && r2.info === "auto" && t2--, r2.type === "link_close" && r2.info === "auto" && t2++;
    }
  }
  function ht(e2) {
    let t2;
    if (e2.md.options.typographer) for (t2 = e2.tokens.length - 1; t2 >= 0; t2--) e2.tokens[t2].type === "inline" && (lt.test(e2.tokens[t2].content) && pt(e2.tokens[t2].children), ct.test(e2.tokens[t2].content) && mt(e2.tokens[t2].children));
  }
  var gt = /['"]/;
  var _t = /['"]/g;
  var vt = "\u2019";
  var yt = 1e3;
  function bt(e2, t2, n2) {
    for (; e2.length > n2; ) {
      let n3 = e2.pop();
      n3.isSingleQuote ? t2.single = n3.prevSameQuoteIdx : t2.double = n3.prevSameQuoteIdx;
    }
  }
  function H(e2, t2, n2, r2) {
    e2[t2] || (e2[t2] = []), e2[t2].push({
      pos: n2,
      ch: r2
    });
  }
  function xt(e2, t2) {
    let n2 = "", r2 = 0;
    t2.sort((e3, t3) => e3.pos - t3.pos);
    for (let i2 = 0; i2 < t2.length; i2++) {
      let a2 = t2[i2];
      n2 += e2.slice(r2, a2.pos) + a2.ch, r2 = a2.pos + 1;
    }
    return n2 + e2.slice(r2);
  }
  function St(e2, t2) {
    let n2, r2 = [], i2 = {
      single: -1,
      double: -1
    }, a2 = {};
    for (let o2 = 0; o2 < e2.length; o2++) {
      let s2 = e2[o2], c2 = e2[o2].level;
      for (n2 = r2.length - 1; n2 >= 0 && !(r2[n2].level <= c2); n2--) ;
      if (bt(r2, i2, n2 + 1), s2.type !== "text") continue;
      let l2 = s2.content, u2 = 0, d2 = l2.length;
      OUTER: for (; u2 < d2; ) {
        _t.lastIndex = u2;
        let s3 = _t.exec(l2);
        if (!s3) break;
        let f2 = true, p2 = true;
        u2 = s3.index + 1;
        let m2 = s3[0] === "'", h2 = 32;
        if (s3.index - 1 >= 0) h2 = l2.charCodeAt(s3.index - 1);
        else for (n2 = o2 - 1; n2 >= 0 && e2[n2].type !== "softbreak" && e2[n2].type !== "hardbreak"; n2--) if (e2[n2].content) {
          h2 = e2[n2].content.charCodeAt(e2[n2].content.length - 1);
          break;
        }
        let g2 = 32;
        if (u2 < d2) g2 = l2.charCodeAt(u2);
        else for (n2 = o2 + 1; n2 < e2.length && e2[n2].type !== "softbreak" && e2[n2].type !== "hardbreak"; n2++) if (e2[n2].content) {
          g2 = e2[n2].content.charCodeAt(0);
          break;
        }
        let _2 = I(h2) || F(h2), v2 = I(g2) || F(g2), y2 = P(h2), b2 = P(g2);
        if (b2 ? f2 = false : v2 && (y2 || _2 || (f2 = false)), y2 ? p2 = false : _2 && (b2 || v2 || (p2 = false)), g2 === 34 && s3[0] === '"' && h2 >= 48 && h2 <= 57 && (p2 = f2 = false), f2 && p2 && (f2 = _2, p2 = v2), !f2 && !p2) m2 && H(a2, o2, s3.index, vt);
        else {
          if (p2 && (n2 = m2 ? i2.single : i2.double, n2 >= 0 && r2[n2].level === c2)) {
            let e3 = r2[n2], c3, l3;
            m2 ? (c3 = t2.md.options.quotes[2], l3 = t2.md.options.quotes[3]) : (c3 = t2.md.options.quotes[0], l3 = t2.md.options.quotes[1]), H(a2, o2, s3.index, l3), H(a2, e3.tokenIdx, e3.contentPos, c3), bt(r2, i2, n2);
            continue OUTER;
          }
          if (f2) {
            if (r2.length >= yt) return;
            r2.push({
              tokenIdx: o2,
              contentPos: s3.index,
              isSingleQuote: m2,
              level: c2,
              prevSameQuoteIdx: m2 ? i2.single : i2.double
            }), m2 ? i2.single = r2.length - 1 : i2.double = r2.length - 1;
          } else p2 && m2 && H(a2, o2, s3.index, vt);
        }
      }
    }
    Object.keys(a2).forEach(function(t3) {
      let n3 = Number(t3);
      e2[n3].content = xt(e2[n3].content, a2[t3]);
    });
  }
  function Ct(e2) {
    if (e2.md.options.typographer) for (let t2 = e2.tokens.length - 1; t2 >= 0; t2--) e2.tokens[t2].type === "inline" && gt.test(e2.tokens[t2].content) && St(e2.tokens[t2].children, e2);
  }
  function wt(e2) {
    let t2, n2, r2 = e2.length;
    for (t2 = 0; t2 < r2; t2++) e2[t2].type === "text_special" && (e2[t2].type = "text");
    for (t2 = n2 = 0; t2 < r2; t2++) e2[t2].type === "text" && t2 + 1 < r2 && e2[t2 + 1].type === "text" ? e2[t2 + 1].content = e2[t2].content + e2[t2 + 1].content : (t2 !== n2 && (e2[n2] = e2[t2]), n2++);
    t2 !== n2 && (e2.length = n2);
  }
  function Tt(e2) {
    let t2, n2, r2 = e2.tokens, i2 = r2.length;
    for (let e3 = 0; e3 < i2; e3++) {
      if (r2[e3].type !== "inline") continue;
      let i3 = r2[e3].children, a2 = i3.length;
      for (t2 = 0; t2 < a2; t2++) i3[t2].type === "text_special" && (i3[t2].type = "text"), i3[t2].children && wt(i3[t2].children);
      for (t2 = n2 = 0; t2 < a2; t2++) i3[t2].type === "text" && t2 + 1 < a2 && i3[t2 + 1].type === "text" ? i3[t2 + 1].content = i3[t2].content + i3[t2 + 1].content : (t2 !== n2 && (i3[n2] = i3[t2]), n2++);
      t2 !== n2 && (i3.length = n2);
    }
  }
  var U = [
    ["normalize", tt],
    ["block", nt],
    ["strip_references", rt],
    ["inline", it],
    ["linkify", st],
    ["replacements", ht],
    ["smartquotes", Ct],
    ["text_join", Tt]
  ];
  var Et = class {
    constructor() {
      D(this, "ruler", new B()), D(this, "State", Qe);
      for (let e2 = 0; e2 < U.length; e2++) this.ruler.push(U[e2][0], U[e2][1]);
    }
    process(e2) {
      let t2 = this.ruler.getRules("");
      for (let n2 = 0, r2 = t2.length; n2 < r2; n2++) t2[n2](e2);
    }
  };
  var Dt = class {
    constructor(e2, t2, n2, r2) {
      D(this, "bMarks", []), D(this, "eMarks", []), D(this, "tShift", []), D(this, "sCount", []), D(this, "bsCount", []), D(this, "blkIndent", 0), D(this, "line", 0), D(this, "lineMax", 0), D(this, "tight", false), D(this, "listIndent", -1), D(this, "parentType", "root"), D(this, "level", 0), D(this, "Token", z), this.src = e2, this.md = t2, this.env = n2, this.tokens = r2;
      let i2 = this.src;
      for (let e3 = 0, t3 = 0, n3 = 0, r3 = 0, a2 = i2.length, o2 = false; t3 < a2; t3++) {
        let s2 = i2.charCodeAt(t3);
        if (!o2) {
          if (N(s2)) {
            n3++, s2 === 9 ? r3 += 4 - r3 % 4 : r3++;
            continue;
          }
          o2 = true;
        }
        (s2 === 10 || t3 === a2 - 1) && (s2 !== 10 && t3++, this.bMarks.push(e3), this.eMarks.push(t3), this.tShift.push(n3), this.sCount.push(r3), this.bsCount.push(0), o2 = false, n3 = 0, r3 = 0, e3 = t3 + 1);
      }
      this.bMarks.push(i2.length), this.eMarks.push(i2.length), this.tShift.push(0), this.sCount.push(0), this.bsCount.push(0), this.lineMax = this.bMarks.length - 1;
    }
    push(e2, t2, n2) {
      let r2 = new z(e2, t2, n2);
      return r2.block = true, n2 < 0 && this.level--, r2.level = this.level, n2 > 0 && this.level++, this.tokens.push(r2), r2;
    }
    isEmpty(e2) {
      return this.bMarks[e2] + this.tShift[e2] >= this.eMarks[e2];
    }
    skipEmptyLines(e2) {
      for (let t2 = this.lineMax; e2 < t2 && !(this.bMarks[e2] + this.tShift[e2] < this.eMarks[e2]); e2++) ;
      return e2;
    }
    skipSpaces(e2) {
      for (let t2 = this.src.length; e2 < t2 && N(this.src.charCodeAt(e2)); e2++) ;
      return e2;
    }
    skipSpacesBack(e2, t2) {
      if (e2 <= t2) return e2;
      for (; e2 > t2; ) if (!N(this.src.charCodeAt(--e2))) return e2 + 1;
      return e2;
    }
    skipChars(e2, t2) {
      for (let n2 = this.src.length; e2 < n2 && this.src.charCodeAt(e2) === t2; e2++) ;
      return e2;
    }
    skipCharsBack(e2, t2, n2) {
      if (e2 <= n2) return e2;
      for (; e2 > n2; ) if (t2 !== this.src.charCodeAt(--e2)) return e2 + 1;
      return e2;
    }
    getLines(e2, t2, n2, r2) {
      if (e2 >= t2) return "";
      let i2 = Array(t2 - e2);
      for (let a2 = 0, o2 = e2; o2 < t2; o2++, a2++) {
        let e3 = 0, s2 = this.bMarks[o2], c2 = s2, l2;
        for (l2 = o2 + 1 < t2 || r2 ? this.eMarks[o2] + 1 : this.eMarks[o2]; c2 < l2 && e3 < n2; ) {
          let t3 = this.src.charCodeAt(c2);
          if (N(t3)) t3 === 9 ? e3 += 4 - (e3 + this.bsCount[o2]) % 4 : e3++;
          else if (c2 - s2 < this.tShift[o2]) e3++;
          else break;
          c2++;
        }
        e3 > n2 ? i2[a2] = Array(e3 - n2 + 1).join(" ") + this.src.slice(c2, l2) : i2[a2] = this.src.slice(c2, l2);
      }
      return i2.join("");
    }
  };
  var Ot = 65536;
  function kt(e2, t2) {
    let n2 = e2.bMarks[t2] + e2.tShift[t2], r2 = e2.eMarks[t2];
    return e2.src.slice(n2, r2);
  }
  function At(e2) {
    let t2 = [], n2 = e2.length, r2 = 0, i2 = e2.charCodeAt(r2), a2 = false, o2 = 0, s2 = "";
    for (; r2 < n2; ) i2 === 124 && (a2 ? (s2 += e2.substring(o2, r2 - 1), o2 = r2) : (t2.push(s2 + e2.substring(o2, r2)), s2 = "", o2 = r2 + 1)), a2 = i2 === 92, r2++, i2 = e2.charCodeAt(r2);
    return t2.push(s2 + e2.substring(o2)), t2;
  }
  function jt(e2, t2, n2, r2) {
    if (t2 + 2 > n2) return false;
    let i2 = t2 + 1;
    if (e2.sCount[i2] < e2.blkIndent || e2.sCount[i2] - e2.blkIndent >= 4) return false;
    let a2 = e2.bMarks[i2] + e2.tShift[i2];
    if (a2 >= e2.eMarks[i2]) return false;
    let o2 = e2.src.charCodeAt(a2++);
    if (o2 !== 124 && o2 !== 45 && o2 !== 58 || a2 >= e2.eMarks[i2]) return false;
    let s2 = e2.src.charCodeAt(a2++);
    if (s2 !== 124 && s2 !== 45 && s2 !== 58 && !N(s2) || o2 === 45 && N(s2)) return false;
    for (; a2 < e2.eMarks[i2]; ) {
      let t3 = e2.src.charCodeAt(a2);
      if (t3 !== 124 && t3 !== 45 && t3 !== 58 && !N(t3)) return false;
      a2++;
    }
    let c2 = kt(e2, t2 + 1), l2 = c2.split("|"), u2 = [];
    for (let e3 = 0; e3 < l2.length; e3++) {
      let t3 = l2[e3].trim();
      if (!t3) {
        if (e3 === 0 || e3 === l2.length - 1) continue;
        return false;
      }
      if (!/^:?-+:?$/.test(t3)) return false;
      t3.charCodeAt(t3.length - 1) === 58 ? u2.push(t3.charCodeAt(0) === 58 ? "center" : "right") : t3.charCodeAt(0) === 58 ? u2.push("left") : u2.push("");
    }
    if (c2 = kt(e2, t2).trim(), c2.indexOf("|") === -1 || e2.sCount[t2] - e2.blkIndent >= 4) return false;
    l2 = At(c2), l2.length && l2[0] === "" && l2.shift(), l2.length && l2[l2.length - 1] === "" && l2.pop();
    let d2 = l2.length;
    if (d2 === 0 || d2 !== u2.length) return false;
    if (r2) return true;
    let f2 = e2.parentType;
    e2.parentType = "table";
    let p2 = e2.md.block.ruler.getRules("blockquote"), m2 = e2.push("table_open", "table", 1), h2 = [t2, 0];
    m2.map = h2;
    let g2 = e2.push("thead_open", "thead", 1);
    g2.map = [t2, t2 + 1];
    let _2 = e2.push("tr_open", "tr", 1);
    _2.map = [t2, t2 + 1];
    for (let t3 = 0; t3 < l2.length; t3++) {
      let n3 = e2.push("th_open", "th", 1);
      u2[t3] && (n3.attrs = [["style", `text-align:${u2[t3]}`]]);
      let r3 = e2.push("inline", "", 0);
      r3.content = l2[t3].trim(), r3.children = [], e2.push("th_close", "th", -1);
    }
    e2.push("tr_close", "tr", -1), e2.push("thead_close", "thead", -1);
    let v2, y2 = 0;
    for (i2 = t2 + 2; i2 < n2 && !(e2.sCount[i2] < e2.blkIndent); i2++) {
      let r3 = false;
      for (let t3 = 0, a4 = p2.length; t3 < a4; t3++) if (p2[t3](e2, i2, n2, true)) {
        r3 = true;
        break;
      }
      if (r3 || (c2 = kt(e2, i2).trim(), !c2) || e2.sCount[i2] - e2.blkIndent >= 4 || (l2 = At(c2), l2.length && l2[0] === "" && l2.shift(), l2.length && l2[l2.length - 1] === "" && l2.pop(), y2 += d2 - l2.length, y2 > Ot)) break;
      if (i2 === t2 + 2) {
        let n3 = e2.push("tbody_open", "tbody", 1);
        n3.map = v2 = [t2 + 2, 0];
      }
      let a3 = e2.push("tr_open", "tr", 1);
      a3.map = [i2, i2 + 1];
      for (let t3 = 0; t3 < d2; t3++) {
        let n3 = e2.push("td_open", "td", 1);
        u2[t3] && (n3.attrs = [["style", `text-align:${u2[t3]}`]]);
        let r4 = e2.push("inline", "", 0);
        r4.content = l2[t3] ? l2[t3].trim() : "", r4.children = [], e2.push("td_close", "td", -1);
      }
      e2.push("tr_close", "tr", -1);
    }
    return v2 && (e2.push("tbody_close", "tbody", -1), v2[1] = i2), e2.push("table_close", "table", -1), h2[1] = i2, e2.parentType = f2, e2.line = i2, true;
  }
  function Mt(e2, t2, n2) {
    if (e2.sCount[t2] - e2.blkIndent < 4) return false;
    let r2 = t2 + 1, i2 = r2;
    for (; r2 < n2; ) if (e2.isEmpty(r2)) r2++;
    else if (e2.sCount[r2] - e2.blkIndent >= 4) r2++, i2 = r2;
    else break;
    e2.line = i2;
    let a2 = e2.push("code_block", "code", 0);
    return a2.content = e2.getLines(t2, i2, 4 + e2.blkIndent, false) + "\n", a2.map = [t2, e2.line], true;
  }
  function Nt(e2, t2, n2, r2) {
    let i2 = e2.bMarks[t2] + e2.tShift[t2], a2 = e2.eMarks[t2];
    if (e2.sCount[t2] - e2.blkIndent >= 4 || i2 + 3 > a2) return false;
    let o2 = e2.src.charCodeAt(i2);
    if (o2 !== 126 && o2 !== 96) return false;
    let s2 = i2;
    i2 = e2.skipChars(i2, o2);
    let c2 = i2 - s2;
    if (c2 < 3) return false;
    let l2 = e2.src.slice(s2, i2), u2 = e2.src.slice(i2, a2);
    if (o2 === 96 && u2.indexOf(String.fromCharCode(o2)) >= 0) return false;
    if (r2) return true;
    let d2 = t2, f2 = false;
    for (; d2++, !(d2 >= n2 || (i2 = s2 = e2.bMarks[d2] + e2.tShift[d2], a2 = e2.eMarks[d2], i2 < a2 && e2.sCount[d2] < e2.blkIndent)); ) if (e2.src.charCodeAt(i2) === o2 && !(e2.sCount[d2] - e2.blkIndent >= 4) && (i2 = e2.skipChars(i2, o2), !(i2 - s2 < c2) && (i2 = e2.skipSpaces(i2), !(i2 < a2)))) {
      f2 = true;
      break;
    }
    c2 = e2.sCount[t2], e2.line = d2 + +!!f2;
    let p2 = e2.push("fence", "code", 0);
    return p2.info = u2, p2.content = e2.getLines(t2 + 1, d2, c2, true), p2.markup = l2, p2.map = [t2, e2.line], true;
  }
  function Pt(e2, t2, n2, r2) {
    let i2 = e2.bMarks[t2] + e2.tShift[t2], a2 = e2.eMarks[t2], o2 = e2.lineMax;
    if (e2.sCount[t2] - e2.blkIndent >= 4 || e2.src.charCodeAt(i2) !== 62) return false;
    if (r2) return true;
    let s2 = [], c2 = [], l2 = [], u2 = [], d2 = e2.md.block.ruler.getRules("blockquote"), f2 = e2.parentType;
    e2.parentType = "blockquote";
    let p2 = false, m2;
    for (m2 = t2; m2 < n2; m2++) {
      let t3 = e2.sCount[m2] < e2.blkIndent;
      if (i2 = e2.bMarks[m2] + e2.tShift[m2], a2 = e2.eMarks[m2], i2 >= a2) break;
      if (e2.src.charCodeAt(i2++) === 62 && !t3) {
        let t4 = e2.sCount[m2] + 1, n3, r4;
        e2.src.charCodeAt(i2) === 32 ? (i2++, t4++, r4 = false, n3 = true) : e2.src.charCodeAt(i2) === 9 ? (n3 = true, (e2.bsCount[m2] + t4) % 4 == 3 ? (i2++, t4++, r4 = false) : r4 = true) : n3 = false;
        let o3 = t4;
        for (s2.push(e2.bMarks[m2]), e2.bMarks[m2] = i2; i2 < a2; ) {
          let t5 = e2.src.charCodeAt(i2);
          if (N(t5)) t5 === 9 ? o3 += 4 - (o3 + e2.bsCount[m2] + +!!r4) % 4 : o3++;
          else break;
          i2++;
        }
        p2 = i2 >= a2, c2.push(e2.bsCount[m2]), e2.bsCount[m2] = e2.sCount[m2] + 1 + +!!n3, l2.push(e2.sCount[m2]), e2.sCount[m2] = o3 - t4, u2.push(e2.tShift[m2]), e2.tShift[m2] = i2 - e2.bMarks[m2];
        continue;
      }
      if (p2) break;
      let r3 = false;
      for (let t4 = 0, i3 = d2.length; t4 < i3; t4++) if (d2[t4](e2, m2, n2, true)) {
        r3 = true;
        break;
      }
      if (r3) {
        e2.lineMax = m2, e2.blkIndent !== 0 && (s2.push(e2.bMarks[m2]), c2.push(e2.bsCount[m2]), u2.push(e2.tShift[m2]), l2.push(e2.sCount[m2]), e2.sCount[m2] -= e2.blkIndent);
        break;
      }
      s2.push(e2.bMarks[m2]), c2.push(e2.bsCount[m2]), u2.push(e2.tShift[m2]), l2.push(e2.sCount[m2]), e2.sCount[m2] = -1;
    }
    let h2 = e2.blkIndent;
    e2.blkIndent = 0;
    let g2 = e2.push("blockquote_open", "blockquote", 1);
    g2.markup = ">";
    let _2 = [t2, 0];
    g2.map = _2, e2.md.block.tokenize(e2, t2, m2);
    let v2 = e2.push("blockquote_close", "blockquote", -1);
    v2.markup = ">", e2.lineMax = o2, e2.parentType = f2, _2[1] = e2.line;
    for (let n3 = 0; n3 < u2.length; n3++) e2.bMarks[n3 + t2] = s2[n3], e2.tShift[n3 + t2] = u2[n3], e2.sCount[n3 + t2] = l2[n3], e2.bsCount[n3 + t2] = c2[n3];
    return e2.blkIndent = h2, true;
  }
  function Ft(e2, t2, n2, r2) {
    let i2 = e2.eMarks[t2];
    if (e2.sCount[t2] - e2.blkIndent >= 4) return false;
    let a2 = e2.bMarks[t2] + e2.tShift[t2], o2 = e2.src.charCodeAt(a2++);
    if (o2 !== 42 && o2 !== 45 && o2 !== 95) return false;
    let s2 = 1;
    for (; a2 < i2; ) {
      let t3 = e2.src.charCodeAt(a2++);
      if (t3 !== o2 && !N(t3)) return false;
      t3 === o2 && s2++;
    }
    if (s2 < 3) return false;
    if (r2) return true;
    e2.line = t2 + 1;
    let c2 = e2.push("hr", "hr", 0);
    return c2.map = [t2, e2.line], c2.markup = Array(s2 + 1).join(String.fromCharCode(o2)), true;
  }
  function It(e2, t2) {
    let n2 = e2.eMarks[t2], r2 = e2.bMarks[t2] + e2.tShift[t2], i2 = e2.src.charCodeAt(r2++);
    return i2 !== 42 && i2 !== 45 && i2 !== 43 || r2 < n2 && !N(e2.src.charCodeAt(r2)) ? -1 : r2;
  }
  function Lt(e2, t2) {
    let n2 = e2.bMarks[t2] + e2.tShift[t2], r2 = e2.eMarks[t2], i2 = n2;
    if (i2 + 1 >= r2) return -1;
    let a2 = e2.src.charCodeAt(i2++);
    if (a2 < 48 || a2 > 57) return -1;
    for (; ; ) {
      if (i2 >= r2) return -1;
      if (a2 = e2.src.charCodeAt(i2++), a2 >= 48 && a2 <= 57) {
        if (i2 - n2 >= 10) return -1;
      } else {
        if (a2 === 41 || a2 === 46) break;
        return -1;
      }
    }
    return i2 < r2 && (a2 = e2.src.charCodeAt(i2), !N(a2)) ? -1 : i2;
  }
  function Rt(e2, t2) {
    let n2 = e2.level + 2;
    for (let r2 = t2 + 2, i2 = e2.tokens.length - 2; r2 < i2; r2++) e2.tokens[r2].level === n2 && e2.tokens[r2].type === "paragraph_open" && (e2.tokens[r2 + 2].hidden = true, e2.tokens[r2].hidden = true, r2 += 2);
  }
  function zt(e2, t2, n2, r2) {
    let i2, a2, o2, s2, c2 = t2, l2 = true;
    if (e2.sCount[c2] - e2.blkIndent >= 4 || e2.listIndent >= 0 && e2.sCount[c2] - e2.listIndent >= 4 && e2.sCount[c2] < e2.blkIndent) return false;
    let u2 = false;
    r2 && e2.parentType === "paragraph" && e2.sCount[c2] >= e2.blkIndent && (u2 = true);
    let d2, f2, p2;
    if ((p2 = Lt(e2, c2)) >= 0) {
      if (d2 = true, o2 = e2.bMarks[c2] + e2.tShift[c2], f2 = Number(e2.src.slice(o2, p2 - 1)), u2 && f2 !== 1) return false;
    } else if ((p2 = It(e2, c2)) >= 0) d2 = false;
    else return false;
    if (u2 && e2.skipSpaces(p2) >= e2.eMarks[c2]) return false;
    if (r2) return true;
    let m2 = e2.src.charCodeAt(p2 - 1), h2 = e2.tokens.length;
    d2 ? (s2 = e2.push("ordered_list_open", "ol", 1), f2 !== 1 && (s2.attrs = [["start", f2]])) : s2 = e2.push("bullet_list_open", "ul", 1);
    let g2 = [c2, 0];
    s2.map = g2, s2.markup = String.fromCharCode(m2);
    let _2 = false, v2 = e2.md.block.ruler.getRules("list"), y2 = e2.parentType;
    for (e2.parentType = "list"; c2 < n2; ) {
      a2 = p2, i2 = e2.eMarks[c2];
      let t3 = e2.sCount[c2] + p2 - (e2.bMarks[c2] + e2.tShift[c2]), r3 = t3;
      for (; a2 < i2; ) {
        let t4 = e2.src.charCodeAt(a2);
        if (t4 === 9) r3 += 4 - (r3 + e2.bsCount[c2]) % 4;
        else if (t4 === 32) r3++;
        else break;
        a2++;
      }
      let u3 = a2, f3;
      f3 = u3 >= i2 ? 1 : r3 - t3, f3 > 4 && (f3 = 1);
      let h3 = t3 + f3;
      s2 = e2.push("list_item_open", "li", 1), s2.markup = String.fromCharCode(m2);
      let g3 = [c2, 0];
      s2.map = g3, d2 && (s2.info = e2.src.slice(o2, p2 - 1));
      let y3 = e2.tight, b2 = e2.tShift[c2], x2 = e2.sCount[c2], S2 = e2.listIndent;
      if (e2.listIndent = e2.blkIndent, e2.blkIndent = h3, e2.tight = true, e2.tShift[c2] = u3 - e2.bMarks[c2], e2.sCount[c2] = r3, u3 >= i2 && e2.isEmpty(c2 + 1) ? e2.line = Math.min(e2.line + 2, n2) : e2.md.block.tokenize(e2, c2, n2), (!e2.tight || _2) && (l2 = false), _2 = e2.line - c2 > 1 && e2.isEmpty(e2.line - 1), e2.blkIndent = e2.listIndent, e2.listIndent = S2, e2.tShift[c2] = b2, e2.sCount[c2] = x2, e2.tight = y3, s2 = e2.push("list_item_close", "li", -1), s2.markup = String.fromCharCode(m2), c2 = e2.line, g3[1] = c2, c2 >= n2 || e2.sCount[c2] < e2.blkIndent || e2.sCount[c2] - e2.blkIndent >= 4) break;
      let C2 = false;
      for (let t4 = 0, r4 = v2.length; t4 < r4; t4++) if (v2[t4](e2, c2, n2, true)) {
        C2 = true;
        break;
      }
      if (C2) break;
      if (d2) {
        if (p2 = Lt(e2, c2), p2 < 0) break;
        o2 = e2.bMarks[c2] + e2.tShift[c2];
      } else if (p2 = It(e2, c2), p2 < 0) break;
      if (m2 !== e2.src.charCodeAt(p2 - 1)) break;
    }
    return s2 = d2 ? e2.push("ordered_list_close", "ol", -1) : e2.push("bullet_list_close", "ul", -1), s2.markup = String.fromCharCode(m2), g2[1] = c2, e2.line = c2, e2.parentType = y2, l2 && Rt(e2, h2), true;
  }
  var Bt = 999;
  function Vt(e2) {
    let t2 = e2.length;
    for (let n2 = 0; n2 < e2.length - 1; n2++) {
      let r2 = e2.charCodeAt(n2);
      if (r2 < 55296 || r2 > 56319) continue;
      let i2 = e2.charCodeAt(n2 + 1);
      i2 >= 56320 && i2 <= 57343 && (t2--, n2++);
    }
    return t2;
  }
  function W(e2, t2) {
    return Math.min(e2.eMarks[t2] + 1, e2.src.length);
  }
  function G(e2, t2) {
    let n2 = e2.lineMax;
    if (t2 >= n2 || e2.isEmpty(t2)) return -1;
    let r2 = false;
    if (e2.sCount[t2] - e2.blkIndent > 3 && (r2 = true), e2.sCount[t2] < 0 && (r2 = true), !r2) {
      let r3 = e2.md.block.ruler.getRules("reference"), i2 = e2.parentType;
      e2.parentType = "reference";
      let a2 = false;
      for (let i3 = 0, o2 = r3.length; i3 < o2; i3++) if (r3[i3](e2, t2, n2, true)) {
        a2 = true;
        break;
      }
      if (e2.parentType = i2, a2) return -1;
    }
    return e2.bMarks[t2] + e2.tShift[t2];
  }
  function Ht(e2, t2, n2, r2) {
    let i2 = e2.src, a2 = e2.bMarks[t2] + e2.tShift[t2], o2 = t2 + 1;
    if (e2.sCount[t2] - e2.blkIndent >= 4 || i2.charCodeAt(a2) !== 91) return false;
    let s2 = W(e2, t2), c2 = "", l2 = -1, u2 = ++a2;
    for (; a2 < s2; ) {
      if (c2.length + a2 - u2 > Bt * 2) return false;
      let t3 = i2.charCodeAt(a2);
      if (t3 === 91) return false;
      if (t3 === 93) {
        l2 = a2;
        break;
      }
      if (t3 === 92 && (t3 = i2.charCodeAt(++a2)), t3 === 10 && a2 < s2) {
        let t4 = G(e2, o2);
        if (t4 < 0) return false;
        c2 += i2.slice(u2, s2), a2 = u2 = t4, s2 = W(e2, o2++);
      } else a2++;
    }
    if (l2 < 0 || i2.charCodeAt(l2 + 1) !== 58 || (c2 += i2.slice(u2, l2), c2.length > Bt && Vt(c2) > Bt)) return false;
    for (a2 = l2 + 2; a2 < s2; ) {
      let t3 = i2.charCodeAt(a2);
      if (t3 === 10) {
        let t4 = G(e2, o2);
        if (t4 < 0) break;
        a2 = t4, s2 = W(e2, o2++);
      } else if (N(t3)) a2++;
      else break;
    }
    let d2 = e2.md.helpers.parseLinkDestination(i2, a2, s2);
    if (!d2.ok) return false;
    let f2 = e2.md.normalizeLink(d2.str);
    if (!e2.md.validateLink(f2)) return false;
    a2 = d2.pos;
    let p2 = a2, m2 = s2, h2 = o2;
    for (; a2 < s2; ) {
      let t3 = i2.charCodeAt(a2);
      if (t3 === 10) {
        let t4 = G(e2, o2);
        if (t4 < 0) break;
        a2 = t4, s2 = W(e2, o2++);
      } else if (N(t3)) a2++;
      else break;
    }
    let g2 = a2, _2 = e2.md.helpers.parseLinkTitle(i2, a2, s2);
    for (; _2.can_continue; ) {
      let t3 = G(e2, o2);
      if (t3 < 0) break;
      a2 = t3, s2 = W(e2, o2++), _2 = e2.md.helpers.parseLinkTitle(i2, a2, s2, _2);
    }
    let v2;
    for (g2 !== p2 && _2.ok ? (v2 = _2.str, a2 = _2.pos) : (v2 = "", a2 = p2, s2 = m2, o2 = h2); a2 < s2 && N(i2.charCodeAt(a2)); ) a2++;
    if (a2 < s2 && i2.charCodeAt(a2) !== 10 && v2) for (v2 = "", a2 = p2, s2 = m2, o2 = h2; a2 < s2 && N(i2.charCodeAt(a2)); ) a2++;
    if (a2 < s2 && i2.charCodeAt(a2) !== 10) return false;
    let y2 = L(c2);
    if (!y2) return false;
    if (r2) return true;
    e2.env.references === void 0 && (e2.env.references = {}), e2.env.references[y2] === void 0 && (e2.env.references[y2] = {
      title: v2,
      href: f2
    });
    let b2 = e2.push("reference_definition", "", 0);
    b2.map = [t2, o2], b2.hidden = true;
    let x2 = /* @__PURE__ */ Object.create(null);
    return x2.label = y2, b2.meta = x2, e2.line = o2, true;
  }
  var Ut = /* @__PURE__ */ "address.article.aside.base.basefont.blockquote.body.caption.center.col.colgroup.dd.details.dialog.dir.div.dl.dt.fieldset.figcaption.figure.footer.form.frame.frameset.h1.h2.h3.h4.h5.h6.head.header.hr.html.iframe.legend.li.link.main.menu.menuitem.nav.noframes.ol.optgroup.option.p.param.search.section.summary.table.tbody.td.tfoot.th.thead.title.tr.track.ul".split(".");
  var Wt = `<[A-Za-z][A-Za-z0-9\\-]*(?:\\s+[a-zA-Z_:][a-zA-Z0-9:._-]*(?:\\s*=\\s*(?:[^"'=<>\`\\x00-\\x20]+|'[^']*'|"[^"]*"))?)*\\s*\\/?>`;
  var Gt = "<\\/[A-Za-z][A-Za-z0-9\\-]*\\s*>";
  RegExp(`^(?:${Wt}|${Gt}|<!---?>|<!--(?:[^-]|-[^-]|--[^>])*-->|<[?][\\s\\S]*?[?]>|<![A-Za-z][^>]*>|<!\\[CDATA\\[[\\s\\S]*?\\]\\]>)`);
  var Kt = RegExp(`^(?:${Wt}|${Gt})`);
  var K = [
    [
      /^<(script|pre|style|textarea)(?=(\s|>|$))/i,
      /<\/(script|pre|style|textarea)>/i,
      true
    ],
    [
      /^<!--/,
      /-->/,
      true
    ],
    [
      /^<\?/,
      /\?>/,
      true
    ],
    [
      /^<![A-Za-z]/,
      />/,
      true
    ],
    [
      /^<!\[CDATA\[/,
      /\]\]>/,
      true
    ],
    [
      RegExp(`^</?(${Ut.join("|")})(?=(\\s|/?>|$))`, "i"),
      /^$/,
      true
    ],
    [
      RegExp(`${Kt.source}\\s*$`),
      /^$/,
      false
    ]
  ];
  function qt(e2, t2, n2, r2) {
    let i2 = e2.bMarks[t2] + e2.tShift[t2], a2 = e2.eMarks[t2];
    if (e2.sCount[t2] - e2.blkIndent >= 4 || !e2.md.options.html || e2.src.charCodeAt(i2) !== 60) return false;
    let o2 = e2.src.slice(i2, a2), s2 = 0;
    for (; s2 < K.length && !K[s2][0].test(o2); s2++) ;
    if (s2 === K.length) return false;
    if (r2) return K[s2][2];
    let c2 = t2 + 1, l2 = K[s2][1].test("");
    if (!K[s2][1].test(o2)) {
      for (; c2 < n2 && !(e2.sCount[c2] < e2.blkIndent && (l2 || !e2.isEmpty(c2))); c2++) if (i2 = e2.bMarks[c2] + e2.tShift[c2], a2 = e2.eMarks[c2], o2 = e2.src.slice(i2, a2), K[s2][1].test(o2)) {
        o2.length !== 0 && c2++;
        break;
      }
    }
    e2.line = c2;
    let u2 = e2.push("html_block", "", 0);
    return u2.map = [t2, c2], u2.content = e2.getLines(t2, c2, e2.blkIndent, true), true;
  }
  function Jt(e2, t2, n2, r2) {
    let i2 = e2.bMarks[t2] + e2.tShift[t2], a2 = e2.eMarks[t2];
    if (e2.sCount[t2] - e2.blkIndent >= 4) return false;
    let o2 = e2.src.charCodeAt(i2);
    if (o2 !== 35 || i2 >= a2) return false;
    let s2 = 1;
    for (o2 = e2.src.charCodeAt(++i2); o2 === 35 && i2 < a2 && s2 <= 6; ) s2++, o2 = e2.src.charCodeAt(++i2);
    if (s2 > 6 || i2 < a2 && !N(o2)) return false;
    if (r2) return true;
    a2 = e2.skipSpacesBack(a2, i2);
    let c2 = e2.skipCharsBack(a2, 35, i2);
    c2 > i2 && N(e2.src.charCodeAt(c2 - 1)) && (a2 = c2), e2.line = t2 + 1;
    let l2 = e2.push("heading_open", `h${s2}`, 1);
    l2.markup = "########".slice(0, s2), l2.map = [t2, e2.line];
    let u2 = e2.push("inline", "", 0);
    u2.content = R(e2.src.slice(i2, a2)), u2.map = [t2, e2.line], u2.children = [];
    let d2 = e2.push("heading_close", `h${s2}`, -1);
    return d2.markup = "########".slice(0, s2), true;
  }
  function Yt(e2, t2, n2) {
    let r2 = e2.md.block.ruler.getRules("paragraph");
    if (e2.sCount[t2] - e2.blkIndent >= 4) return false;
    let i2 = e2.parentType;
    e2.parentType = "paragraph";
    let a2 = 0, o2, s2 = t2 + 1;
    for (; s2 < n2 && !e2.isEmpty(s2); s2++) {
      if (e2.sCount[s2] - e2.blkIndent > 3) continue;
      if (e2.sCount[s2] >= e2.blkIndent) {
        let t4 = e2.bMarks[s2] + e2.tShift[s2], n3 = e2.eMarks[s2];
        if (t4 < n3 && (o2 = e2.src.charCodeAt(t4), (o2 === 45 || o2 === 61) && (t4 = e2.skipChars(t4, o2), t4 = e2.skipSpaces(t4), t4 >= n3))) {
          a2 = o2 === 61 ? 1 : 2;
          break;
        }
      }
      if (e2.sCount[s2] < 0) continue;
      let t3 = false;
      for (let i3 = 0, a3 = r2.length; i3 < a3; i3++) if (r2[i3](e2, s2, n2, true)) {
        t3 = true;
        break;
      }
      if (t3) break;
    }
    if (!a2) return e2.parentType = i2, false;
    let c2 = R(e2.getLines(t2, s2, e2.blkIndent, false));
    e2.line = s2 + 1;
    let l2 = e2.push("heading_open", `h${a2}`, 1);
    l2.markup = String.fromCharCode(o2), l2.map = [t2, e2.line];
    let u2 = e2.push("inline", "", 0);
    u2.content = c2, u2.map = [t2, e2.line - 1], u2.children = [];
    let d2 = e2.push("heading_close", `h${a2}`, -1);
    return d2.markup = String.fromCharCode(o2), e2.parentType = i2, true;
  }
  function Xt(e2, t2, n2) {
    let r2 = e2.md.block.ruler.getRules("paragraph"), i2 = e2.parentType, a2 = t2 + 1;
    for (e2.parentType = "paragraph"; a2 < n2 && !e2.isEmpty(a2); a2++) {
      if (e2.sCount[a2] - e2.blkIndent > 3 || e2.sCount[a2] < 0) continue;
      let t3 = false;
      for (let i3 = 0, o3 = r2.length; i3 < o3; i3++) if (r2[i3](e2, a2, n2, true)) {
        t3 = true;
        break;
      }
      if (t3) break;
    }
    let o2 = R(e2.getLines(t2, a2, e2.blkIndent, false));
    e2.line = a2;
    let s2 = e2.push("paragraph_open", "p", 1);
    s2.map = [t2, e2.line];
    let c2 = e2.push("inline", "", 0);
    return c2.content = o2, c2.map = [t2, e2.line], c2.children = [], e2.push("paragraph_close", "p", -1), e2.parentType = i2, true;
  }
  var q = [
    [
      "table",
      jt,
      ["paragraph", "reference"]
    ],
    ["code", Mt],
    [
      "fence",
      Nt,
      [
        "paragraph",
        "reference",
        "blockquote",
        "list"
      ]
    ],
    [
      "blockquote",
      Pt,
      [
        "paragraph",
        "reference",
        "blockquote",
        "list"
      ]
    ],
    [
      "hr",
      Ft,
      [
        "paragraph",
        "reference",
        "blockquote",
        "list"
      ]
    ],
    [
      "list",
      zt,
      [
        "paragraph",
        "reference",
        "blockquote"
      ]
    ],
    ["reference", Ht],
    [
      "html_block",
      qt,
      [
        "paragraph",
        "reference",
        "blockquote"
      ]
    ],
    [
      "heading",
      Jt,
      [
        "paragraph",
        "reference",
        "blockquote"
      ]
    ],
    ["lheading", Yt],
    ["paragraph", Xt]
  ];
  var Zt = class {
    constructor() {
      D(this, "ruler", new B()), D(this, "State", Dt);
      for (let e2 = 0; e2 < q.length; e2++) this.ruler.push(q[e2][0], q[e2][1], { alt: (q[e2][2] || []).slice() });
    }
    tokenize(e2, t2, n2) {
      let r2 = this.ruler.getRules(""), i2 = r2.length, a2 = e2.md.options.maxNesting, o2 = t2, s2 = false;
      for (; o2 < n2 && (e2.line = o2 = e2.skipEmptyLines(o2), !(o2 >= n2 || e2.sCount[o2] < e2.blkIndent)); ) {
        if (e2.level >= a2) {
          e2.line = n2;
          break;
        }
        let t3 = e2.line, c2 = false;
        for (let a3 = 0; a3 < i2; a3++) if (c2 = r2[a3](e2, o2, n2, false), c2) {
          if (t3 >= e2.line) throw Error("block rule didn't increment state.line");
          break;
        }
        if (!c2) throw Error("none of the block rules matched");
        e2.tight = !s2, e2.isEmpty(e2.line - 1) && (s2 = true), o2 = e2.line, o2 < n2 && e2.isEmpty(o2) && (s2 = true, o2++, e2.line = o2);
      }
    }
    parse(e2, t2, n2, r2) {
      if (!e2) return;
      let i2 = new this.State(e2, t2, n2, r2);
      this.tokenize(i2, i2.line, i2.lineMax);
    }
  };
  var Qt = class {
    constructor(e2, t2, n2, r2) {
      D(this, "pos", 0), D(this, "level", 0), D(this, "pending", ""), D(this, "pendingLevel", 0), D(this, "cache", {}), D(this, "backticks", {}), D(this, "backticksScanned", false), D(this, "skipHtmlSpecial", false), D(this, "linkLevel", 0), D(this, "delimiters", []), D(this, "_prev_delimiters", []), D(this, "Token", z), this.src = e2, this.env = n2, this.md = t2, this.tokens = r2, this.tokens_meta = Array(r2.length), this.posMax = this.src.length;
    }
    pushPending() {
      let e2 = new z("text", "", 0);
      return e2.content = this.pending, e2.level = this.pendingLevel, this.tokens.push(e2), this.pending = "", e2;
    }
    push(e2, t2, n2) {
      this.pending && this.pushPending();
      let r2 = new z(e2, t2, n2), i2;
      return n2 < 0 && (this.level--, this.delimiters = this._prev_delimiters.pop()), r2.level = this.level, n2 > 0 && (this.level++, this._prev_delimiters.push(this.delimiters), this.delimiters = [], i2 = { delimiters: this.delimiters }), this.pendingLevel = this.level, this.tokens.push(r2), this.tokens_meta.push(i2), r2;
    }
    scanDelims(e2, t2) {
      let n2 = this.posMax, r2 = this.src.charCodeAt(e2), i2;
      if (e2 === 0) i2 = 32;
      else if (e2 === 1) i2 = this.src.charCodeAt(0), (i2 & 63488) == 55296 && (i2 = 65533);
      else if (i2 = this.src.charCodeAt(e2 - 1), (i2 & 64512) == 56320) {
        let t3 = this.src.charCodeAt(e2 - 2);
        i2 = (t3 & 64512) == 55296 ? 65536 + (t3 - 55296 << 10) + (i2 - 56320) : 65533;
      } else (i2 & 64512) == 55296 && (i2 = 65533);
      let a2 = e2;
      for (; a2 < n2 && this.src.charCodeAt(a2) === r2; ) a2++;
      let o2 = a2 - e2, s2 = a2 < n2 ? this.src.charCodeAt(a2) : 32;
      if ((s2 & 64512) == 55296) {
        let e3 = this.src.charCodeAt(a2 + 1);
        s2 = (e3 & 64512) == 56320 ? 65536 + (s2 - 55296 << 10) + (e3 - 56320) : 65533;
      } else (s2 & 64512) == 56320 && (s2 = 65533);
      let c2 = I(i2) || F(i2), l2 = I(s2) || F(s2), u2 = P(i2), d2 = P(s2), f2 = !d2 && (!l2 || u2 || c2), p2 = !u2 && (!c2 || d2 || l2);
      return {
        can_open: f2 && (t2 || !p2 || c2),
        can_close: p2 && (t2 || !f2 || l2),
        length: o2
      };
    }
  };
  function $t(e2) {
    switch (e2) {
      case 10:
      case 33:
      case 35:
      case 36:
      case 37:
      case 38:
      case 42:
      case 43:
      case 45:
      case 58:
      case 60:
      case 61:
      case 62:
      case 64:
      case 91:
      case 92:
      case 93:
      case 94:
      case 95:
      case 96:
      case 123:
      case 125:
      case 126:
        return true;
      default:
        return false;
    }
  }
  function en(e2, t2) {
    let n2 = e2.pos;
    for (; n2 < e2.posMax && !$t(e2.src.charCodeAt(n2)); ) n2++;
    return n2 !== e2.pos && (t2 || (e2.pending += e2.src.slice(e2.pos, n2)), e2.pos = n2, true);
  }
  function tn(e2) {
    return e2 >= 65 && e2 <= 90 || e2 >= 97 && e2 <= 122;
  }
  function nn(e2) {
    return e2 >= 65 && e2 <= 90 || e2 >= 97 && e2 <= 122 || e2 >= 48 && e2 <= 57 || e2 === 43 || e2 === 45 || e2 === 46;
  }
  function rn(e2, t2) {
    if (!e2.md.options.linkify || e2.linkLevel > 0) return false;
    let n2 = e2.pos, r2 = e2.posMax;
    if (n2 + 3 > r2 || e2.src.charCodeAt(n2) !== 58 || e2.src.charCodeAt(n2 + 1) !== 47 || e2.src.charCodeAt(n2 + 2) !== 47) return false;
    let i2 = n2 - Math.min(10, e2.pending.length, n2), a2 = n2;
    for (; a2 > i2 && nn(e2.src.charCodeAt(a2 - 1)); ) a2--;
    if (a2 === n2 || !tn(e2.src.charCodeAt(a2))) return false;
    let o2 = n2 - a2, s2 = e2.md.linkify.matchAtStart(e2.src.slice(a2));
    if (!s2) return false;
    let c2 = s2.url;
    if (c2.length <= o2) return false;
    let l2 = c2.length;
    for (; l2 > 0 && c2.charCodeAt(l2 - 1) === 42; ) l2--;
    l2 !== c2.length && (c2 = c2.slice(0, l2));
    let u2 = e2.md.normalizeLink(c2);
    if (!e2.md.validateLink(u2)) return false;
    if (!t2) {
      e2.pending = e2.pending.slice(0, -o2);
      let t3 = e2.push("link_open", "a", 1);
      t3.attrs = [["href", u2]], t3.markup = "linkify", t3.info = "auto";
      let n3 = e2.push("text", "", 0);
      n3.content = e2.md.normalizeLinkText(c2);
      let r3 = e2.push("link_close", "a", -1);
      r3.markup = "linkify", r3.info = "auto";
    }
    return e2.pos += c2.length - o2, true;
  }
  function an(e2, t2) {
    let n2 = e2.pos;
    if (e2.src.charCodeAt(n2) !== 10) return false;
    let r2 = e2.pending.length - 1, i2 = e2.posMax;
    if (!t2) {
      if (r2 >= 0 && e2.pending.charCodeAt(r2) === 32) {
        if (r2 >= 1 && e2.pending.charCodeAt(r2 - 1) === 32) {
          let t3 = r2 - 1;
          for (; t3 >= 1 && e2.pending.charCodeAt(t3 - 1) === 32; ) t3--;
          e2.pending = e2.pending.slice(0, t3), e2.push("hardbreak", "br", 0);
        } else e2.pending = e2.pending.slice(0, -1), e2.push("softbreak", "br", 0);
      } else e2.push("softbreak", "br", 0);
    }
    for (n2++; n2 < i2 && N(e2.src.charCodeAt(n2)); ) n2++;
    return e2.pos = n2, true;
  }
  var on = [];
  for (let e2 = 0; e2 < 256; e2++) on.push(0);
  "\\!\"#$%&'()*+,./:;<=>?@[]^_`{|}~-".split("").forEach(function(e2) {
    on[e2.charCodeAt(0)] = 1;
  });
  function sn(e2, t2) {
    let n2 = e2.pos, r2 = e2.posMax;
    if (e2.src.charCodeAt(n2) !== 92 || (n2++, n2 >= r2)) return false;
    let i2 = e2.src.charCodeAt(n2);
    if (i2 === 10) {
      for (t2 || e2.push("hardbreak", "br", 0), n2++; n2 < r2 && (i2 = e2.src.charCodeAt(n2), N(i2)); ) n2++;
      return e2.pos = n2, true;
    }
    if (i2 === 32) {
      if (!t2) {
        let t3 = e2.push("text_special", "", 0);
        t3.content = "\\", t3.markup = "\\", t3.info = "escape";
      }
      return e2.pos = n2, true;
    }
    let a2 = e2.src[n2];
    if (i2 >= 55296 && i2 <= 56319 && n2 + 1 < r2) {
      let t3 = e2.src.charCodeAt(n2 + 1);
      t3 >= 56320 && t3 <= 57343 && (a2 += e2.src[n2 + 1], n2++);
    }
    let o2 = "\\" + a2;
    if (!t2) {
      let t3 = e2.push("text_special", "", 0);
      t3.content = i2 < 256 && on[i2] !== 0 ? a2 : o2, t3.markup = o2, t3.info = "escape";
    }
    return e2.pos = n2 + 1, true;
  }
  function cn(e2) {
    let t2 = {}, n2 = 0;
    for (; (n2 = e2.indexOf("`", n2)) !== -1; ) {
      let r2 = n2;
      for (; e2.charCodeAt(++n2) === 96; ) ;
      t2[n2 - r2] = r2;
    }
    return t2;
  }
  function ln(e2, t2) {
    var n2;
    let r2 = e2.pos;
    if (e2.src.charCodeAt(r2) !== 96) return false;
    let i2 = e2.posMax, a2 = r2 + 1;
    for (; a2 < i2 && e2.src.charCodeAt(a2) === 96; ) a2++;
    let o2 = e2.src.slice(r2, a2), s2 = o2.length;
    if (e2.backticksScanned || (e2.backticks = cn(e2.src), e2.backticksScanned = true), ((n2 = e2.backticks[s2]) == null ? -1 : n2) >= a2) {
      let n3 = a2, r3;
      for (; (r3 = e2.src.indexOf("`", n3)) !== -1 && r3 < i2; ) {
        for (n3 = r3 + 1; e2.src.charCodeAt(n3) === 96; ) n3++;
        if (n3 > i2) break;
        if (n3 - r3 === s2) {
          if (!t2) {
            let t3 = e2.push("code_inline", "code", 0);
            t3.markup = o2;
            let n4 = e2.src.slice(a2, r3).replace(/\n/g, " ");
            n4.startsWith(" ") && n4.endsWith(" ") && /[^ ]/.test(n4) && (n4 = n4.slice(1, -1)), t3.content = n4;
          }
          return e2.pos = n3, true;
        }
      }
    }
    return t2 || (e2.pending += o2), e2.pos = a2, true;
  }
  function un(e2, t2) {
    let n2 = e2.pos, r2 = e2.src.charCodeAt(n2);
    if (t2 || r2 !== 126) return false;
    let i2 = e2.scanDelims(e2.pos, true), a2 = i2.length, o2 = String.fromCharCode(r2);
    if (a2 < 2) return false;
    let s2;
    a2 % 2 && (s2 = e2.push("text", "", 0), s2.content = o2, a2--);
    for (let t3 = 0; t3 < a2; t3 += 2) s2 = e2.push("text", "", 0), s2.content = o2 + o2, e2.delimiters.push({
      marker: r2,
      length: 0,
      token: e2.tokens.length - 1,
      end: -1,
      open: i2.can_open,
      close: i2.can_close
    });
    return e2.pos += i2.length, true;
  }
  function dn(e2, t2) {
    let n2, r2 = [], i2 = t2.length;
    for (let a2 = 0; a2 < i2; a2++) {
      let i3 = t2[a2];
      if (i3.marker !== 126 || i3.end === -1) continue;
      let o2 = t2[i3.end];
      n2 = e2.tokens[i3.token], n2.type = "s_open", n2.tag = "s", n2.nesting = 1, n2.markup = "~~", n2.content = "", n2 = e2.tokens[o2.token], n2.type = "s_close", n2.tag = "s", n2.nesting = -1, n2.markup = "~~", n2.content = "", e2.tokens[o2.token - 1].type === "text" && e2.tokens[o2.token - 1].content === "~" && r2.push(o2.token - 1);
    }
    for (; r2.length; ) {
      let t3 = r2.pop(), i3 = t3 + 1;
      for (; i3 < e2.tokens.length && e2.tokens[i3].type === "s_close"; ) i3++;
      i3--, t3 !== i3 && (n2 = e2.tokens[i3], e2.tokens[i3] = e2.tokens[t3], e2.tokens[t3] = n2);
    }
  }
  function fn(e2) {
    let t2 = e2.tokens_meta, n2 = e2.tokens_meta.length;
    dn(e2, e2.delimiters);
    for (let i2 = 0; i2 < n2; i2++) {
      var r2;
      let n3 = (r2 = t2[i2]) == null ? void 0 : r2.delimiters;
      n3 && dn(e2, n3);
    }
  }
  var pn = {
    tokenize: un,
    postProcess: fn
  };
  function mn(e2, t2) {
    let n2 = e2.pos, r2 = e2.src.charCodeAt(n2);
    if (t2 || r2 !== 95 && r2 !== 42) return false;
    let i2 = e2.scanDelims(e2.pos, r2 === 42);
    for (let t3 = 0; t3 < i2.length; t3++) {
      let t4 = e2.push("text", "", 0);
      t4.content = String.fromCharCode(r2), e2.delimiters.push({
        marker: r2,
        length: i2.length,
        token: e2.tokens.length - 1,
        end: -1,
        open: i2.can_open,
        close: i2.can_close
      });
    }
    return e2.pos += i2.length, true;
  }
  function hn(e2, t2) {
    let n2 = t2.length;
    for (let r2 = n2 - 1; r2 >= 0; r2--) {
      let n3 = t2[r2];
      if (n3.marker !== 95 && n3.marker !== 42 || n3.end === -1) continue;
      let i2 = t2[n3.end], a2 = r2 > 0 && t2[r2 - 1].end === n3.end + 1 && t2[r2 - 1].marker === n3.marker && t2[r2 - 1].token === n3.token - 1 && t2[n3.end + 1].token === i2.token + 1, o2 = String.fromCharCode(n3.marker), s2 = e2.tokens[n3.token];
      s2.type = a2 ? "strong_open" : "em_open", s2.tag = a2 ? "strong" : "em", s2.nesting = 1, s2.markup = a2 ? o2 + o2 : o2, s2.content = "";
      let c2 = e2.tokens[i2.token];
      c2.type = a2 ? "strong_close" : "em_close", c2.tag = a2 ? "strong" : "em", c2.nesting = -1, c2.markup = a2 ? o2 + o2 : o2, c2.content = "", a2 && (e2.tokens[t2[r2 - 1].token].content = "", e2.tokens[t2[n3.end + 1].token].content = "", r2--);
    }
  }
  function gn(e2) {
    let t2 = e2.tokens_meta, n2 = e2.tokens_meta.length;
    hn(e2, e2.delimiters);
    for (let i2 = 0; i2 < n2; i2++) {
      var r2;
      let n3 = (r2 = t2[i2]) == null ? void 0 : r2.delimiters;
      n3 && hn(e2, n3);
    }
  }
  var _n = {
    tokenize: mn,
    postProcess: gn
  };
  function vn(e2, t2) {
    let n2, r2, i2, a2, o2 = "", s2 = "", c2 = e2.pos, l2 = true;
    if (e2.src.charCodeAt(e2.pos) !== 91) return false;
    let u2 = e2.pos, d2 = e2.posMax, f2 = e2.pos + 1, p2 = e2.md.helpers.parseLinkLabel(e2, e2.pos, true);
    if (p2 < 0) return false;
    let m2 = p2 + 1;
    if (m2 < d2 && e2.src.charCodeAt(m2) === 40) {
      for (l2 = false, m2++; m2 < d2 && (n2 = e2.src.charCodeAt(m2), N(n2) || n2 === 10); m2++) ;
      if (m2 >= d2) return false;
      if (c2 = m2, i2 = e2.md.helpers.parseLinkDestination(e2.src, m2, e2.posMax), i2.ok) {
        for (o2 = e2.md.normalizeLink(i2.str), e2.md.validateLink(o2) ? m2 = i2.pos : o2 = "", c2 = m2; m2 < d2 && (n2 = e2.src.charCodeAt(m2), N(n2) || n2 === 10); m2++) ;
        if (i2 = e2.md.helpers.parseLinkTitle(e2.src, m2, e2.posMax), m2 < d2 && c2 !== m2 && i2.ok) for (s2 = i2.str, m2 = i2.pos; m2 < d2 && (n2 = e2.src.charCodeAt(m2), N(n2) || n2 === 10); m2++) ;
      }
      (m2 >= d2 || e2.src.charCodeAt(m2) !== 41) && (l2 = true), m2++;
    }
    if (l2) {
      if (e2.env.references === void 0) return false;
      if (m2 < d2 && e2.src.charCodeAt(m2) === 91 ? (c2 = m2 + 1, m2 = e2.md.helpers.parseLinkLabel(e2, m2), m2 >= 0 ? r2 = e2.src.slice(c2, m2++) : m2 = p2 + 1) : m2 = p2 + 1, r2 || (r2 = e2.src.slice(f2, p2)), r2 = L(r2), a2 = e2.env.references[r2], !a2) return e2.pos = u2, false;
      o2 = a2.href, s2 = a2.title;
    }
    if (!t2) {
      e2.pos = f2, e2.posMax = p2;
      let t3 = e2.push("link_open", "a", 1), n3 = [["href", o2]];
      if (t3.attrs = n3, s2 && n3.push(["title", s2]), r2) {
        let e3 = /* @__PURE__ */ Object.create(null);
        e3.label = r2, t3.meta = e3;
      }
      e2.linkLevel++, e2.md.inline.tokenize(e2), e2.linkLevel--, e2.push("link_close", "a", -1);
    }
    return e2.pos = m2, e2.posMax = d2, true;
  }
  function yn(e2, t2) {
    let n2, r2, i2, a2, o2, s2, c2, l2, u2 = "", d2 = e2.pos, f2 = e2.posMax;
    if (e2.src.charCodeAt(e2.pos) !== 33 || e2.src.charCodeAt(e2.pos + 1) !== 91) return false;
    let p2 = e2.pos + 2, m2 = e2.md.helpers.parseLinkLabel(e2, e2.pos + 1, false);
    if (m2 < 0) return false;
    if (a2 = m2 + 1, a2 < f2 && e2.src.charCodeAt(a2) === 40) {
      for (a2++; a2 < f2 && (n2 = e2.src.charCodeAt(a2), N(n2) || n2 === 10); a2++) ;
      if (a2 >= f2) return false;
      for (l2 = a2, s2 = e2.md.helpers.parseLinkDestination(e2.src, a2, e2.posMax), s2.ok && (u2 = e2.md.normalizeLink(s2.str), e2.md.validateLink(u2) ? a2 = s2.pos : u2 = ""), l2 = a2; a2 < f2 && (n2 = e2.src.charCodeAt(a2), N(n2) || n2 === 10); a2++) ;
      if (s2 = e2.md.helpers.parseLinkTitle(e2.src, a2, e2.posMax), a2 < f2 && l2 !== a2 && s2.ok) for (c2 = s2.str, a2 = s2.pos; a2 < f2 && (n2 = e2.src.charCodeAt(a2), N(n2) || n2 === 10); a2++) ;
      else c2 = "";
      if (a2 >= f2 || e2.src.charCodeAt(a2) !== 41) return e2.pos = d2, false;
      a2++;
    } else {
      if (e2.env.references === void 0) return false;
      if (a2 < f2 && e2.src.charCodeAt(a2) === 91 ? (l2 = a2 + 1, a2 = e2.md.helpers.parseLinkLabel(e2, a2), a2 >= 0 ? i2 = e2.src.slice(l2, a2++) : a2 = m2 + 1) : a2 = m2 + 1, i2 || (i2 = e2.src.slice(p2, m2)), i2 = L(i2), o2 = e2.env.references[i2], !o2) return e2.pos = d2, false;
      u2 = o2.href, c2 = o2.title;
    }
    if (!t2) {
      r2 = e2.src.slice(p2, m2);
      let t3 = [];
      e2.md.inline.parse(r2, e2.md, e2.env, t3);
      let n3 = e2.push("image", "img", 0), a3 = [["src", u2], ["alt", ""]];
      if (n3.attrs = a3, n3.children = t3, n3.content = r2, c2 && a3.push(["title", c2]), i2) {
        let e3 = /* @__PURE__ */ Object.create(null);
        e3.label = i2, n3.meta = e3;
      }
    }
    return e2.pos = a2, e2.posMax = f2, true;
  }
  var bn = /^([a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*)$/;
  var xn = /^([a-zA-Z][a-zA-Z0-9+.-]{1,31}):([^<>\x00-\x20]*)$/;
  function Sn(e2, t2) {
    let n2 = e2.pos;
    if (e2.src.charCodeAt(n2) !== 60) return false;
    let r2 = e2.pos, i2 = e2.posMax;
    for (; ; ) {
      if (++n2 >= i2) return false;
      let t3 = e2.src.charCodeAt(n2);
      if (t3 === 60) return false;
      if (t3 === 62) break;
    }
    let a2 = e2.src.slice(r2 + 1, n2);
    if (xn.test(a2)) {
      let n3 = e2.md.normalizeLink(a2);
      if (!e2.md.validateLink(n3)) return false;
      if (!t2) {
        let t3 = e2.push("link_open", "a", 1);
        t3.attrs = [["href", n3]], t3.markup = "autolink", t3.info = "auto";
        let r3 = e2.push("text", "", 0);
        r3.content = e2.md.normalizeLinkText(a2);
        let i3 = e2.push("link_close", "a", -1);
        i3.markup = "autolink", i3.info = "auto";
      }
      return e2.pos += a2.length + 2, true;
    }
    if (bn.test(a2)) {
      let n3 = e2.md.normalizeLink(`mailto:${a2}`);
      if (!e2.md.validateLink(n3)) return false;
      if (!t2) {
        let t3 = e2.push("link_open", "a", 1);
        t3.attrs = [["href", n3]], t3.markup = "autolink", t3.info = "auto";
        let r3 = e2.push("text", "", 0);
        r3.content = e2.md.normalizeLinkText(a2);
        let i3 = e2.push("link_close", "a", -1);
        i3.markup = "autolink", i3.info = "auto";
      }
      return e2.pos += a2.length + 2, true;
    }
    return false;
  }
  function Cn(e2) {
    return /^<a[>\s]/i.test(e2);
  }
  function wn(e2) {
    return /^<\/a\s*>/i.test(e2);
  }
  function Tn(e2) {
    let t2 = e2 | 32;
    return t2 >= 97 && t2 <= 122;
  }
  function En(e2, t2) {
    let n2 = e2.src, r2, i2;
    if (n2.startsWith("<!--", t2)) {
      if (n2.startsWith(">", t2 + 4)) return t2 + 5;
      if (n2.startsWith("->", t2 + 4)) return t2 + 6;
      r2 = t2 + 4, i2 = "-->";
    } else if (n2.startsWith("<![CDATA[", t2)) r2 = t2 + 9, i2 = "]]>";
    else if (n2.charCodeAt(t2 + 1) === 63) r2 = t2 + 2, i2 = "?>";
    else if (Tn(n2.charCodeAt(t2 + 2))) r2 = t2 + 3, i2 = ">";
    else return -1;
    if (e2.skipHtmlSpecial) return -1;
    let a2 = n2.indexOf(i2, r2);
    return a2 < 0 ? (e2.skipHtmlSpecial = true, -1) : a2 + i2.length;
  }
  function Dn(e2, t2) {
    if (!e2.md.options.html) return false;
    let n2 = e2.posMax, r2 = e2.pos;
    if (e2.src.charCodeAt(r2) !== 60 || r2 + 2 >= n2) return false;
    let i2, a2 = e2.src.charCodeAt(r2 + 1);
    if (a2 === 33 || a2 === 63) i2 = En(e2, r2);
    else if (a2 === 47 || Tn(a2)) {
      let t3 = e2.src.slice(r2).match(Kt);
      i2 = t3 ? r2 + t3[0].length : -1;
    } else return false;
    if (i2 < 0) return false;
    if (!t2) {
      let t3 = e2.push("html_inline", "", 0);
      t3.content = e2.src.slice(r2, i2), Cn(t3.content) && e2.linkLevel++, wn(t3.content) && e2.linkLevel--;
    }
    return e2.pos = i2, true;
  }
  var On = /^&#((?:x[a-f0-9]{1,6}|[0-9]{1,7}));/i;
  var kn = /^&([a-z][a-z0-9]{1,31});/i;
  function An(e2, t2) {
    let n2 = e2.pos, r2 = e2.posMax;
    if (e2.src.charCodeAt(n2) !== 38 || n2 + 1 >= r2) return false;
    if (e2.src.charCodeAt(n2 + 1) === 35) {
      let r3 = e2.src.slice(n2).match(On);
      if (r3) {
        if (!t2) {
          let t3 = r3[1][0].toLowerCase() === "x" ? parseInt(r3[1].slice(1), 16) : parseInt(r3[1], 10), n3 = e2.push("text_special", "", 0);
          n3.content = Me(t3) ? A(t3) : A(65533), n3.markup = r3[0], n3.info = "entity";
        }
        return e2.pos += r3[0].length, true;
      }
    } else {
      let r3 = e2.src.slice(n2).match(kn);
      if (r3) {
        let n3 = Oe(r3[0]);
        if (n3 !== r3[0]) {
          if (!t2) {
            let t3 = e2.push("text_special", "", 0);
            t3.content = n3, t3.markup = r3[0], t3.info = "entity";
          }
          return e2.pos += r3[0].length, true;
        }
      }
    }
    return false;
  }
  function jn(e2) {
    let t2 = {}, n2 = e2.length;
    if (!n2) return;
    let r2 = 0, i2 = -2, a2 = [];
    for (let o2 = 0; o2 < n2; o2++) {
      let n3 = e2[o2];
      if (a2.push(0), (e2[r2].marker !== n3.marker || i2 !== n3.token - 1) && (r2 = o2), i2 = n3.token, n3.length = n3.length || 0, !n3.close) continue;
      t2.hasOwnProperty(n3.marker) || (t2[n3.marker] = [
        -1,
        -1,
        -1,
        -1,
        -1,
        -1
      ]);
      let s2 = t2[n3.marker][(n3.open ? 3 : 0) + n3.length % 3], c2 = r2 - a2[r2] - 1, l2 = c2;
      for (; c2 > s2; c2 -= a2[c2] + 1) {
        let t3 = e2[c2];
        if (t3.marker === n3.marker && t3.open && t3.end < 0) {
          let r3 = false;
          if ((t3.close || n3.open) && (t3.length + n3.length) % 3 == 0 && (t3.length % 3 != 0 || n3.length % 3 != 0) && (r3 = true), !r3) {
            let r4 = c2 > 0 && !e2[c2 - 1].open ? a2[c2 - 1] + 1 : 0;
            a2[o2] = o2 - c2 + r4, a2[c2] = r4, n3.open = false, t3.end = o2, t3.close = false, l2 = -1, i2 = -2;
            break;
          }
        }
      }
      l2 !== -1 && (t2[n3.marker][(n3.open ? 3 : 0) + (n3.length || 0) % 3] = l2);
    }
  }
  function Mn(e2) {
    let t2 = e2.tokens_meta, n2 = e2.tokens_meta.length;
    jn(e2.delimiters);
    for (let e3 = 0; e3 < n2; e3++) {
      var r2;
      let n3 = (r2 = t2[e3]) == null ? void 0 : r2.delimiters;
      n3 && jn(n3);
    }
  }
  function Nn(e2) {
    let t2, n2, r2 = 0, i2 = e2.tokens, a2 = e2.tokens.length;
    for (t2 = n2 = 0; t2 < a2; t2++) i2[t2].nesting < 0 && r2--, i2[t2].level = r2, i2[t2].nesting > 0 && r2++, i2[t2].type === "text" && t2 + 1 < a2 && i2[t2 + 1].type === "text" ? i2[t2 + 1].content = i2[t2].content + i2[t2 + 1].content : (t2 !== n2 && (i2[n2] = i2[t2]), n2++);
    t2 !== n2 && (i2.length = n2);
  }
  var Pn = [
    ["text", en],
    ["linkify", rn],
    ["newline", an],
    ["escape", sn],
    ["backticks", ln],
    ["strikethrough", pn.tokenize],
    ["emphasis", _n.tokenize],
    ["link", vn],
    ["image", yn],
    ["autolink", Sn],
    ["html_inline", Dn],
    ["entity", An]
  ];
  var Fn = [
    ["balance_pairs", Mn],
    ["strikethrough", pn.postProcess],
    ["emphasis", _n.postProcess],
    ["fragments_join", Nn]
  ];
  var In = class {
    constructor() {
      D(this, "ruler", new B()), D(this, "ruler2", new B()), D(this, "State", Qt);
      for (let e2 = 0; e2 < Pn.length; e2++) this.ruler.push(Pn[e2][0], Pn[e2][1]);
      for (let e2 = 0; e2 < Fn.length; e2++) this.ruler2.push(Fn[e2][0], Fn[e2][1]);
    }
    skipToken(e2) {
      let t2 = e2.pos, n2 = this.ruler.getRules(""), r2 = n2.length, i2 = e2.md.options.maxNesting, a2 = e2.cache;
      if (a2[t2] !== void 0) {
        e2.pos = a2[t2];
        return;
      }
      let o2 = false;
      if (e2.level < i2) {
        for (let i3 = 0; i3 < r2; i3++) if (e2.level++, o2 = n2[i3](e2, true), e2.level--, o2) {
          if (t2 >= e2.pos) throw Error("inline rule didn't increment state.pos");
          break;
        }
      } else e2.pos = e2.posMax;
      o2 || e2.pos++, a2[t2] = e2.pos;
    }
    tokenize(e2) {
      let t2 = this.ruler.getRules(""), n2 = t2.length, r2 = e2.posMax, i2 = e2.md.options.maxNesting;
      for (; e2.pos < r2; ) {
        let a2 = e2.pos, o2 = false;
        if (e2.level < i2) {
          for (let r3 = 0; r3 < n2; r3++) if (o2 = t2[r3](e2, false), o2) {
            if (a2 >= e2.pos) throw Error("inline rule didn't increment state.pos");
            break;
          }
        }
        if (o2) {
          if (e2.pos >= r2) break;
        } else e2.pending += e2.src[e2.pos++];
      }
      e2.pending && e2.pushPending();
    }
    parse(e2, t2, n2, r2) {
      let i2 = new this.State(e2, t2, n2, r2);
      this.tokenize(i2);
      let a2 = this.ruler2.getRules(""), o2 = a2.length;
      for (let e3 = 0; e3 < o2; e3++) a2[e3](i2);
    }
  };
  var Ln = class {
    constructor(e2 = {}) {
      D(this, "src_Any", C.source), D(this, "src_Cc", ee.source), D(this, "src_Z", ie.source), D(this, "src_P", ne.source), D(this, "src_ZPCc", [
        this.src_Z,
        this.src_P,
        this.src_Cc
      ].join("|")), D(this, "src_ZCc", [this.src_Z, this.src_Cc].join("|")), D(this, "cache", {}), D(this, "opts", {
        maxLength: 1e4,
        urlAuth: false,
        schema_names: []
      }), this.opts = {
        ...this.opts,
        ...e2
      };
    }
    set(e2 = {}) {
      return this.opts = {
        ...this.opts,
        ...e2
      }, this.cache = {}, this;
    }
    escapeRE(e2) {
      return e2.replace(/[.?*+^$[\]\\(){}|-]/g, "\\$&");
    }
    nestedPairRE(e2, t2, n2 = 4) {
      let r2 = this.escapeRE(e2), i2 = this.escapeRE(t2), a2 = `(?:(?!${this.src_ZCc}|${r2}|${i2}).)`, o2 = `${r2}${a2}{0,1000}${i2}`;
      for (let e3 = 2; e3 <= n2; e3++) o2 = `${r2}(?:${a2}|${o2}){0,1000}${i2}`;
      return o2;
    }
    get_text_separators() {
      var e2, t2;
      return (t2 = (e2 = this.cache).text_separators) == null ? e2.text_separators = /[><\uff5c]/ : t2;
    }
    get_pseudo_letter() {
      var e2, t2;
      return (t2 = (e2 = this.cache).src_pseudo_letter) == null ? e2.src_pseudo_letter = RegExp(`(?:(?!${this.get_text_separators().source}|${this.src_ZPCc})${this.src_Any})`) : t2;
    }
    get_ipv4_addr() {
      var e2, t2;
      return (t2 = (e2 = this.cache).src_ip4) == null ? e2.src_ip4 = /* @__PURE__ */ RegExp("(?:(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9][0-9]|[0-9])[.]){3}(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9][0-9]|[0-9])") : t2;
    }
    get_ipv6_addr() {
      var e2, t2;
      let n2 = "[0-9A-Fa-f]{1,4}", r2 = `(?:(?:${n2}:${n2})|${this.get_ipv4_addr().source})`;
      return (t2 = (e2 = this.cache).src_ip6_addr) == null ? e2.src_ip6_addr = RegExp(`(?:(?:${n2}:){6}${r2}|::(?:${n2}:){5}${r2}|(?:${n2})?::(?:${n2}:){4}${r2}|(?:(?:${n2}:){0,1}${n2})?::(?:${n2}:){3}${r2}|(?:(?:${n2}:){0,2}${n2})?::(?:${n2}:){2}${r2}|(?:(?:${n2}:){0,3}${n2})?::${n2}:${r2}|(?:(?:${n2}:){0,4}${n2})?::${r2}|(?:(?:${n2}:){0,5}${n2})?::${n2}|(?:(?:${n2}:){0,6}${n2})?::)`) : t2;
    }
    get_ipv6_url_host() {
      var e2, t2;
      return (t2 = (e2 = this.cache).src_ip6_host) == null ? e2.src_ip6_host = RegExp(`\\[${this.get_ipv6_addr().source}\\]`) : t2;
    }
    get_ipv6_mail_host() {
      var e2, t2;
      return (t2 = (e2 = this.cache).src_ipv6_mail_host) == null ? e2.src_ipv6_mail_host = RegExp(`\\[IPv6:${this.get_ipv6_addr().source}\\]`) : t2;
    }
    get_auth() {
      var e2, t2;
      return (t2 = (e2 = this.cache).src_auth) == null ? e2.src_auth = RegExp(`(?:(?:(?!${this.src_ZCc}|[@/\\[\\]()]).){1,50}@)?`) : t2;
    }
    get_port() {
      var e2, t2;
      return (t2 = (e2 = this.cache).src_port) == null ? e2.src_port = /* @__PURE__ */ RegExp("(?::(?:6(?:[0-4]\\d{3}|5(?:[0-4]\\d{2}|5(?:[0-2]\\d|3[0-5])))|[1-5]?\\d{1,4}))?") : t2;
    }
    get_host_terminator() {
      var e2, t2;
      return (t2 = (e2 = this.cache).src_host_terminator) == null ? e2.src_host_terminator = RegExp(`(?=$|${this.get_text_separators().source}|${this.src_ZPCc})(?!${this.opts["---"] ? "-(?!--)|" : "-|"}_|:\\d|\\.-|\\.(?!$|${this.src_ZPCc}))`) : t2;
    }
    get_path_terminator() {
      var e2, t2;
      return (t2 = (e2 = this.cache).src_path_terminator) == null ? e2.src_path_terminator = RegExp(`${this.src_ZPCc}|${this.get_text_separators().source}`) : t2;
    }
    get_path() {
      var e2, t2;
      return (t2 = (e2 = this.cache).src_path) == null ? e2.src_path = RegExp(`(?:[/?#](?:${this.nestedPairRE("[", "]")}|${this.nestedPairRE("(", ")")}|${this.nestedPairRE("{", "}")}|\\"(?:(?!${this.src_ZCc}|["]).){1,100}\\"|\\'(?:(?!${this.src_ZCc}|[']).){1,100}\\'|\\'(?=${this.get_pseudo_letter().source}|[-])|\\.{2,20}[:]?[a-zA-Z0-9%/&]|\\.(?!${this.src_ZCc}|[.]|$)|` + (this.opts["---"] ? "\\-(?!--(?:[^-]|$))(?:-{0,19})|" : "\\-{1,20}|") + `,(?!${this.src_ZCc}|$)|;(?!${this.src_ZCc}|$)|\\!{1,20}(?!${this.src_ZCc}|[!]|$)|\\?(?!${this.src_ZCc}|[?]|$)|` + this.get_path_extra().source + `[\\\\/:%@#&=_~*]|(?!${this.get_path_terminator().source}).){1,${this.opts.maxLength}}|\\/)?`) : t2;
    }
    get_mail_name() {
      var e2, t2;
      return (t2 = (e2 = this.cache).src_mail_name) == null ? e2.src_mail_name = /* @__PURE__ */ RegExp("[-!#$%&'*+/=?^_`{|}~a-zA-Z0-9](?:[-!#$%&'*+/=?^_`{|}~a-zA-Z0-9]|[.](?=[-!#$%&'*+/=?^_`{|}~a-zA-Z0-9])){0,63}") : t2;
    }
    get_xn() {
      var e2, t2;
      return (t2 = (e2 = this.cache).src_xn) == null ? e2.src_xn = /* @__PURE__ */ RegExp("xn--[a-z0-9\\-]{1,59}") : t2;
    }
    get_tld() {
      if (this.cache.tld) return this.cache.tld;
      let e2 = [...new Set(this.opts.tlds || [])].sort().reverse().join("|");
      return this.cache.tld = RegExp(`${e2 || "$#none#$"}|${this.get_xn().source}`), this.cache.tld;
    }
    get_domain_root() {
      var e2, t2;
      return (t2 = (e2 = this.cache).src_domain_root) == null ? e2.src_domain_root = RegExp("(?:" + this.get_xn().source + `|${this.get_pseudo_letter().source}{1,63})`) : t2;
    }
    get_domain() {
      var e2, t2;
      return (t2 = (e2 = this.cache).src_domain) == null ? e2.src_domain = RegExp("(?:" + this.get_xn().source + `|(?:${this.get_pseudo_letter().source})|(?:${this.get_pseudo_letter().source}(?:-|${this.get_pseudo_letter().source}){0,61}${this.get_pseudo_letter().source}))`) : t2;
    }
    get_url_host_port() {
      var e2, t2;
      return (t2 = (e2 = this.cache).url_host_port) == null ? e2.url_host_port = RegExp("(?:" + this.get_ipv6_url_host().source + `|(?:(?:(?:${this.get_domain().source})\\.){0,10}${this.get_domain().source}))` + this.get_port().source + this.get_host_terminator().source) : t2;
    }
    get_fuzzy_url_host_port() {
      var e2, t2;
      return (t2 = (e2 = this.cache).fuzzy_url_host_port) == null ? e2.fuzzy_url_host_port = RegExp("(?:" + (this.opts.fuzzyIP ? this.get_ipv4_addr().source + "|" : "") + `(?:(?:(?:${this.get_domain().source})\\.){1,10}(?:${this.get_tld().source})))` + this.get_host_terminator().source) : t2;
    }
    get_mail_host() {
      var e2, t2;
      return (t2 = (e2 = this.cache).src_mail_host) == null ? e2.src_mail_host = RegExp("(?:" + this.get_ipv6_mail_host().source + `|(?:(?:(?:${this.get_domain().source})\\.){0,4}${this.get_domain().source}))` + this.get_host_terminator().source) : t2;
    }
    get_fuzzy_mail_host() {
      var e2, t2;
      return (t2 = (e2 = this.cache).src_fuzzy_mail_host) == null ? e2.src_fuzzy_mail_host = RegExp("(?:" + this.get_ipv6_mail_host().source + `|(?:(?:(?:${this.get_domain().source})[.]){1,4}${this.get_domain_root().source}))` + this.get_host_terminator().source) : t2;
    }
    get_path_extra() {
      var e2, t2;
      return (t2 = (e2 = this.cache).src_path_extra) == null ? e2.src_path_extra = /* @__PURE__ */ RegExp("") : t2;
    }
    get_fuzzy_mail_host_search() {
      var e2, t2;
      return (t2 = (e2 = this.cache).mail_fuzzy_host_search) == null ? e2.mail_fuzzy_host_search = RegExp(`@${this.get_fuzzy_mail_host().source}`, "ig") : t2;
    }
    get_fuzzy_link_search() {
      var e2, t2;
      return (t2 = (e2 = this.cache).link_fuzzy_search) == null ? e2.link_fuzzy_search = RegExp(`(^|(?![.:/\\-_@])(?:[$+<=>^\`|\uFF5C]|${this.src_ZPCc}))(?:(?![$+<=>^\`|\uFF5C])${this.get_fuzzy_url_host_port().source}${this.get_path().source})`, "ig") : t2;
    }
    get_http_validator() {
      var e2, t2;
      return (t2 = (e2 = this.cache).http_validator) == null ? e2.http_validator = RegExp("\\/\\/" + (this.opts.urlAuth ? this.get_auth().source : "") + this.get_url_host_port().source + this.get_path().source, "iy") : t2;
    }
    get_relative_proto_validator() {
      var e2, t2;
      return (t2 = (e2 = this.cache).relative_proto_validator) == null ? e2.relative_proto_validator = RegExp((this.opts.urlAuth ? this.get_auth().source : "") + `(?:localhost|${this.get_ipv6_url_host().source}|(?:(?:${this.get_domain().source})[.]){1,10}${this.get_domain_root().source})` + this.get_port().source + this.get_host_terminator().source + this.get_path().source, "iy") : t2;
    }
    get_mail_name_validator() {
      var e2, t2;
      return (t2 = (e2 = this.cache).mail_name_validator) == null ? e2.mail_name_validator = RegExp(`(?:^|${this.get_text_separators().source}|"|\\(|${this.src_ZCc})(${this.get_mail_name().source})$`) : t2;
    }
    get_mailto_validator() {
      var e2, t2;
      return (t2 = (e2 = this.cache).mailto_validator) == null ? e2.mailto_validator = RegExp(`${this.get_mail_name().source}@${this.get_mail_host().source}`, "iy") : t2;
    }
    get_schema_names() {
      var e2, t2;
      return (t2 = (e2 = this.cache).schema_names) == null ? e2.schema_names = new RegExp((this.opts.schema_names || []).map((e3) => this.escapeRE(e3)).join("|")) : t2;
    }
    get_schema_search() {
      var e2, t2;
      return (t2 = (e2 = this.cache).schema_search) == null ? e2.schema_search = RegExp(`(^|(?!_)(?:[><\uFF5C]|${this.src_ZPCc}))(${this.get_schema_names().source})`, "ig") : t2;
    }
    get_schema_at_start() {
      var e2, t2;
      return (t2 = (e2 = this.cache).schema_at_start) == null ? e2.schema_at_start = RegExp(`^${this.get_schema_search().source}`, "i") : t2;
    }
  };
  var Rn = {
    validate: (e2, t2, n2) => {
      let r2 = n2.re.get_http_validator();
      r2.lastIndex = t2;
      let i2 = r2.exec(e2);
      return i2 ? i2[0].length : 0;
    },
    normalize: (e2, t2) => t2.normalize(e2)
  };
  var zn = {
    "http:": Rn,
    "https:": Rn,
    "ftp:": Rn,
    "//": {
      validate: function(e2, t2, n2) {
        let r2 = n2.re.get_relative_proto_validator();
        r2.lastIndex = t2;
        let i2 = r2.exec(e2);
        return i2 ? t2 >= 3 && e2[t2 - 3] === ":" || t2 >= 3 && e2[t2 - 3] === "/" ? 0 : i2[0].length : 0;
      },
      normalize: (e2, t2) => t2.normalize(e2)
    },
    "mailto:": {
      validate: function(e2, t2, n2) {
        let r2 = n2.re.get_mailto_validator();
        r2.lastIndex = t2;
        let i2 = r2.exec(e2);
        return i2 ? i2[0].length : 0;
      },
      normalize: (e2, t2) => t2.normalize(e2)
    }
  };
  var Bn = "a:cdefgilmnoqrstuwxz|b:abdefghijmnorstvwyz|c:acdfghiklmnoruvwxyz|d:ejkmoz|e:cegrstu|f:ijkmor|g:abdefghilmnpqrstuwy|h:kmnrtu|i:delmnoqrst|j:emop|k:eghimnprwyz|l:abcikrstuvy|m:acdeghklmnopqrstuvwxyz|n:acefgilopruz|o:m|p:aefghklmnrstwy|q:a|r:eosuw|s:abcdeghijklmnortuvxyz|t:cdfghjklmnortvwz|u:agksyz|v:aceginu|w:fs|y:et|z:amw";
  var Vn = "biz|com|edu|gov|net|org|pro|web|xxx|aero|asia|coop|info|museum|name|shop|\u0440\u0444";
  function Hn() {
    let e2 = Vn.split("|");
    return Bn.split("|").forEach((t2) => {
      let n2 = t2.indexOf(":"), r2 = t2.slice(0, n2);
      for (let i2 of t2.slice(n2 + 1)) e2.push(r2 + i2);
    }), e2;
  }
  var Un = {
    fuzzyLink: false,
    fuzzyEmail: true,
    fuzzyIP: false,
    "---": false,
    tlds: Hn(),
    urlAuth: false,
    maxLength: 1e4
  };
  var Wn = class {
    constructor(e2, t2, n2, r2) {
      D(this, "schema", void 0), D(this, "index", void 0), D(this, "lastIndex", void 0), D(this, "raw", void 0), D(this, "text", void 0), D(this, "url", void 0);
      let i2 = e2.slice(n2, r2);
      this.schema = t2.toLowerCase(), this.index = n2, this.lastIndex = r2, this.raw = i2, this.text = i2, this.url = i2;
    }
  };
  var Gn = class {
    constructor(e2 = {}) {
      D(this, "__opts__", void 0), D(this, "__schemas__", void 0), D(this, "re", void 0);
      let { rebuilder: t2, ...n2 } = e2;
      this.__opts__ = {
        ...Un,
        ...n2
      }, this.__schemas__ = { ...zn }, this.re = t2 || new Ln(), this.re.set({
        ...this.__opts__,
        schema_names: Object.keys(this.__schemas__)
      });
    }
    add(e2, t2 = null) {
      if (!t2) delete this.__schemas__[e2];
      else {
        let n2 = {
          normalize: (e3, t3) => t3.normalize(e3),
          ...t2
        };
        this.__schemas__[e2] = n2;
      }
      return this.re.set({
        ...this.__opts__,
        schema_names: Object.keys(this.__schemas__)
      }), this;
    }
    set(e2 = {}) {
      return this.__opts__ = {
        ...this.__opts__,
        ...e2
      }, this.re.set({
        ...this.__opts__,
        schema_names: Object.keys(this.__schemas__)
      }), this;
    }
    test(e2) {
      if (!e2.length) return false;
      let t2, n2;
      for (n2 = this.re.get_schema_search(), n2.lastIndex = 0; (t2 = n2.exec(e2)) !== null; ) if (this.testSchemaAt(e2, t2[2], n2.lastIndex)) return true;
      if (this.__opts__.fuzzyLink && this.__schemas__["http:"] && (n2 = this.re.get_fuzzy_link_search(), n2.lastIndex = 0, n2.exec(e2) !== null)) return true;
      if (this.__opts__.fuzzyEmail && this.__schemas__["mailto:"] && e2.indexOf("@") >= 0) {
        let n3 = this.re.get_fuzzy_mail_host_search(), r2 = this.re.get_mail_name_validator();
        for (n3.lastIndex = 0; (t2 = n3.exec(e2)) !== null; ) {
          let n4 = e2.slice(Math.max(0, t2.index - 65), t2.index);
          if (r2.test(n4)) return true;
        }
      }
      return false;
    }
    testSchemaAt(e2, t2, n2) {
      return this.__schemas__[t2.toLowerCase()] ? this.__schemas__[t2.toLowerCase()].validate(e2.slice(0, n2 + this.__opts__.maxLength), n2, this) : 0;
    }
    match(e2) {
      let t2 = [], n2 = this.re.get_schema_search(), r2, i2, a2, o2, s2, c2, l2 = false, u2 = false, d2 = false, f2 = 0;
      if (!e2.length) return null;
      for (n2.lastIndex = 0, this.__opts__.fuzzyLink && this.__schemas__["http:"] && (r2 = this.re.get_fuzzy_link_search(), r2.lastIndex = 0), this.__opts__.fuzzyEmail && this.__schemas__["mailto:"] && (i2 = this.re.get_fuzzy_mail_host_search(), i2.lastIndex = 0, a2 = this.re.get_mail_name_validator()); ; ) {
        let p2 = Math.max(f2 - 1, 0);
        if (i2 && a2 && !d2 && (!s2 || s2.index < f2)) for (i2.lastIndex < p2 && (i2.lastIndex = p2); ; ) {
          let t3 = i2.exec(e2);
          if (!t3) {
            d2 = true, s2 = void 0;
            break;
          }
          let n3 = a2.exec(e2.slice(Math.max(0, t3.index - 65), t3.index));
          if (n3) {
            if (s2 = {
              schema: "mailto:",
              index: t3.index - n3[1].length,
              lastIndex: t3.index + t3[0].length
            }, s2.index >= f2) break;
            i2.lastIndex < p2 && (i2.lastIndex = p2);
          }
        }
        if (r2 && !u2 && (!o2 || o2.index < f2)) for (r2.lastIndex < p2 && (r2.lastIndex = p2); ; ) {
          let t3 = r2.exec(e2);
          if (!t3) {
            u2 = true, o2 = void 0;
            break;
          }
          if (o2 = {
            schema: "",
            index: t3.index + t3[1].length,
            lastIndex: t3.index + t3[0].length
          }, o2.index >= f2) break;
          r2.lastIndex < p2 && (r2.lastIndex = p2);
        }
        let m2 = s2;
        (!m2 || o2 && (o2.index < m2.index || o2.index === m2.index && o2.lastIndex > m2.lastIndex)) && (m2 = o2);
        let h2;
        if (!l2) for (; ; ) {
          if (!c2) {
            n2.lastIndex < p2 && (n2.lastIndex = p2);
            let t4 = n2.exec(e2);
            if (!t4) {
              l2 = true;
              break;
            }
            c2 = {
              schema: t4[2],
              index: t4.index + t4[1].length,
              lastIndex: t4.index + t4[0].length
            };
          }
          if (c2.index < f2) {
            c2 = void 0;
            continue;
          }
          if (m2 && c2.index > m2.index) break;
          let t3 = c2;
          c2 = void 0;
          let r3 = this.testSchemaAt(e2, t3.schema, t3.lastIndex);
          if (r3) {
            h2 = {
              schema: t3.schema,
              index: t3.index,
              lastIndex: t3.lastIndex + r3
            };
            break;
          }
        }
        let g2 = h2;
        if ((!g2 || s2 && (s2.index < g2.index || s2.index === g2.index && s2.lastIndex > g2.lastIndex)) && (g2 = s2), (!g2 || o2 && (o2.index < g2.index || o2.index === g2.index && o2.lastIndex > g2.lastIndex)) && (g2 = o2), !g2) break;
        g2 === s2 ? s2 = void 0 : g2 === o2 && (o2 = void 0);
        let _2 = new Wn(e2, g2.schema, g2.index, g2.lastIndex);
        _2.schema ? this.__schemas__[_2.schema].normalize(_2, this) : this.normalize(_2), t2.push(_2), f2 = g2.lastIndex;
      }
      return t2.length ? t2 : null;
    }
    matchAtStart(e2) {
      if (!e2.length) return null;
      let t2 = this.re.get_schema_at_start().exec(e2);
      if (!t2) return null;
      let n2 = this.testSchemaAt(e2, t2[2], t2[0].length);
      if (!n2) return null;
      let r2 = new Wn(e2, t2[2], t2.index + t2[1].length, t2.index + t2[0].length + n2);
      return this.__schemas__[r2.schema].normalize(r2, this), r2;
    }
    tlds(e2, t2 = false) {
      return e2 = Array.isArray(e2) ? e2 : [e2], t2 ? this.__opts__.tlds = this.__opts__.tlds.concat(e2) : this.__opts__.tlds = e2, this.re.set({
        ...this.__opts__,
        schema_names: Object.keys(this.__schemas__)
      }), this;
    }
    normalize(e2) {
      e2.schema || (e2.url = `http://${e2.url}`), e2.schema === "mailto:" && !/^mailto:/i.test(e2.url) && (e2.url = `mailto:${e2.url}`);
    }
  };
  var J = 2147483647;
  var Y = 36;
  var Kn = 1;
  var X = 26;
  var qn = 38;
  var Jn = 700;
  var Yn = 72;
  var Xn = 128;
  var Zn = "-";
  var Qn = /^xn--/;
  var $n = /[^\0-\x7F]/;
  var er = /[\x2E\u3002\uFF0E\uFF61]/g;
  var tr = {
    overflow: "Overflow: input needs wider integers to process",
    "not-basic": "Illegal input >= 0x80 (not a basic code point)",
    "invalid-input": "Invalid input"
  };
  var nr = 35;
  var Z = Math.floor;
  var rr = String.fromCharCode;
  function Q(e2) {
    throw RangeError(tr[e2]);
  }
  function ir(e2, t2) {
    let n2 = [], r2 = e2.length;
    for (; r2--; ) n2[r2] = t2(e2[r2]);
    return n2;
  }
  function ar(e2, t2) {
    let n2 = e2.split("@"), r2 = "";
    n2.length > 1 && (r2 = n2[0] + "@", e2 = n2[1]), e2 = e2.replace(er, ".");
    let i2 = ir(e2.split("."), t2).join(".");
    return r2 + i2;
  }
  function or(e2) {
    let t2 = [], n2 = 0, r2 = e2.length;
    for (; n2 < r2; ) {
      let i2 = e2.charCodeAt(n2++);
      if (i2 >= 55296 && i2 <= 56319 && n2 < r2) {
        let r3 = e2.charCodeAt(n2++);
        (r3 & 64512) == 56320 ? t2.push(((i2 & 1023) << 10) + (r3 & 1023) + 65536) : (t2.push(i2), n2--);
      } else t2.push(i2);
    }
    return t2;
  }
  var sr = (e2) => String.fromCodePoint(...e2);
  var cr = function(e2) {
    return e2 >= 48 && e2 < 58 ? 26 + (e2 - 48) : e2 >= 65 && e2 < 91 ? e2 - 65 : e2 >= 97 && e2 < 123 ? e2 - 97 : Y;
  };
  var lr = function(e2, t2) {
    return e2 + 22 + 75 * (e2 < 26) - ((t2 != 0) << 5);
  };
  var ur = function(e2, t2, n2) {
    let r2 = 0;
    for (e2 = n2 ? Z(e2 / Jn) : e2 >> 1, e2 += Z(e2 / t2); e2 > 455; r2 += Y) e2 = Z(e2 / nr);
    return Z(r2 + 36 * e2 / (e2 + qn));
  };
  var dr = function(e2) {
    let t2 = [], n2 = e2.length, r2 = 0, i2 = Xn, a2 = Yn, o2 = e2.lastIndexOf(Zn);
    o2 < 0 && (o2 = 0);
    for (let n3 = 0; n3 < o2; ++n3) e2.charCodeAt(n3) >= 128 && Q("not-basic"), t2.push(e2.charCodeAt(n3));
    for (let s2 = o2 > 0 ? o2 + 1 : 0; s2 < n2; ) {
      let o3 = r2;
      for (let t3 = 1, i3 = Y; ; i3 += Y) {
        s2 >= n2 && Q("invalid-input");
        let o4 = cr(e2.charCodeAt(s2++));
        o4 >= Y && Q("invalid-input"), o4 > Z((J - r2) / t3) && Q("overflow"), r2 += o4 * t3;
        let c3 = i3 <= a2 ? Kn : i3 >= a2 + X ? X : i3 - a2;
        if (o4 < c3) break;
        let l2 = Y - c3;
        t3 > Z(J / l2) && Q("overflow"), t3 *= l2;
      }
      let c2 = t2.length + 1;
      a2 = ur(r2 - o3, c2, o3 == 0), Z(r2 / c2) > J - i2 && Q("overflow"), i2 += Z(r2 / c2), r2 %= c2, t2.splice(r2++, 0, i2);
    }
    return String.fromCodePoint(...t2);
  };
  var fr = function(e2) {
    let t2 = [];
    e2 = or(e2);
    let n2 = e2.length, r2 = Xn, i2 = 0, a2 = Yn;
    for (let n3 of e2) n3 < 128 && t2.push(rr(n3));
    let o2 = t2.length, s2 = o2;
    for (o2 && t2.push(Zn); s2 < n2; ) {
      let n3 = J;
      for (let t3 of e2) t3 >= r2 && t3 < n3 && (n3 = t3);
      let c2 = s2 + 1;
      n3 - r2 > Z((J - i2) / c2) && Q("overflow"), i2 += (n3 - r2) * c2, r2 = n3;
      for (let n4 of e2) if (n4 < r2 && ++i2 > J && Q("overflow"), n4 === r2) {
        let e3 = i2;
        for (let n5 = Y; ; n5 += Y) {
          let r3 = n5 <= a2 ? Kn : n5 >= a2 + X ? X : n5 - a2;
          if (e3 < r3) break;
          let i3 = e3 - r3, o3 = Y - r3;
          t2.push(rr(lr(r3 + i3 % o3, 0))), e3 = Z(i3 / o3);
        }
        t2.push(rr(lr(e3, 0))), a2 = ur(i2, c2, s2 === o2), i2 = 0, ++s2;
      }
      ++i2, ++r2;
    }
    return t2.join("");
  };
  var pr = {
    version: "2.3.1",
    ucs2: {
      decode: or,
      encode: sr
    },
    decode: dr,
    encode: fr,
    toASCII: function(e2) {
      return ar(e2, function(e3) {
        return $n.test(e3) ? "xn--" + fr(e3) : e3;
      });
    },
    toUnicode: function(e2) {
      return ar(e2, function(e3) {
        return Qn.test(e3) ? dr(e3.slice(4).toLowerCase()) : e3;
      });
    }
  };
  var mr = {
    default: {
      options: {
        html: false,
        xhtmlOut: false,
        breaks: false,
        langPrefix: "language-",
        linkify: false,
        typographer: false,
        quotes: "\u201C\u201D\u2018\u2019",
        highlight: null,
        maxNesting: 100
      },
      components: {
        core: {},
        block: {},
        inline: {}
      }
    },
    zero: {
      options: {
        html: false,
        xhtmlOut: false,
        breaks: false,
        langPrefix: "language-",
        linkify: false,
        typographer: false,
        quotes: "\u201C\u201D\u2018\u2019",
        highlight: null,
        maxNesting: 20
      },
      components: {
        core: { rules: [
          "normalize",
          "block",
          "strip_references",
          "inline",
          "text_join"
        ] },
        block: { rules: ["paragraph"] },
        inline: {
          rules: ["text"],
          rules2: ["balance_pairs", "fragments_join"]
        }
      }
    },
    commonmark: {
      options: {
        html: true,
        xhtmlOut: true,
        breaks: false,
        langPrefix: "language-",
        linkify: false,
        typographer: false,
        quotes: "\u201C\u201D\u2018\u2019",
        highlight: null,
        maxNesting: 20
      },
      components: {
        core: { rules: [
          "normalize",
          "block",
          "strip_references",
          "inline",
          "text_join"
        ] },
        block: { rules: [
          "blockquote",
          "code",
          "fence",
          "heading",
          "hr",
          "html_block",
          "lheading",
          "list",
          "reference",
          "paragraph"
        ] },
        inline: {
          rules: [
            "autolink",
            "backticks",
            "emphasis",
            "entity",
            "escape",
            "html_inline",
            "image",
            "link",
            "newline",
            "text"
          ],
          rules2: [
            "balance_pairs",
            "emphasis",
            "fragments_join"
          ]
        }
      }
    }
  };
  var hr = /^(vbscript|javascript|file|data):/;
  var gr = /^data:image\/(gif|png|jpeg|webp);/;
  var _r = [
    "http:",
    "https:",
    "mailto:"
  ];
  var $ = class {
    validateLink(e2) {
      let t2 = e2.trim().toLowerCase();
      return !hr.test(t2) || gr.test(t2);
    }
    normalizeLink(e2) {
      let t2 = b(e2, true);
      if (t2.hostname && (!t2.protocol || _r.indexOf(t2.protocol) >= 0)) try {
        t2.hostname = pr.toASCII(t2.hostname);
      } catch (e3) {
      }
      return t2.auth && (t2.auth = s(t2.auth)), t2.hostname && (t2.hostname = s(t2.hostname)), t2.pathname && (t2.pathname = s(t2.pathname)), t2.search && (t2.search = s(t2.search)), t2.hash && (t2.hash = s(t2.hash)), c(t2);
    }
    normalizeLinkText(e2) {
      let t2 = b(e2, true);
      if (t2.hostname && (!t2.protocol || _r.indexOf(t2.protocol) >= 0)) try {
        t2.hostname = pr.toUnicode(t2.hostname);
      } catch (e3) {
      }
      return i(c(t2), i.defaultChars + "%");
    }
    constructor(...e2) {
      D(this, "inline", new In()), D(this, "block", new Zt()), D(this, "core", new Et()), D(this, "renderer", new Ze()), D(this, "linkify", new Gn()), D(this, "utils", ke), D(this, "helpers", Object.assign({}, Xe));
      let [t2, n2] = e2;
      typeof t2 == "string" ? (this.configure(t2), n2 && this.set(n2)) : (this.configure("default"), this.set(t2 || {}));
    }
    set(e2) {
      return Object.assign(this.options, e2), this;
    }
    configure(e2) {
      let t2;
      if (typeof e2 == "string") {
        let n3 = e2;
        if (t2 = mr[n3], !t2) throw Error(`Wrong 'markdown-it' preset "${n3}", check name`);
      } else t2 = e2;
      if (!t2) throw Error("Wrong `markdown-it` preset, can't be empty");
      t2.options && (this.options = { ...t2.options });
      let n2 = t2.components;
      if (n2) {
        var r2;
        [
          "core",
          "block",
          "inline"
        ].forEach((e4) => {
          var t3;
          let r3 = (t3 = n2[e4]) == null ? void 0 : t3.rules;
          r3 && this[e4].ruler.enableOnly(r3);
        });
        let e3 = (r2 = n2.inline) == null ? void 0 : r2.rules2;
        e3 && this.inline.ruler2.enableOnly(e3);
      }
      return this;
    }
    enable(e2, t2 = false) {
      let n2 = [];
      Array.isArray(e2) || (e2 = [e2]), [
        "core",
        "block",
        "inline"
      ].forEach((t3) => {
        n2 = n2.concat(this[t3].ruler.enable(e2, true));
      }), n2 = n2.concat(this.inline.ruler2.enable(e2, true));
      let r2 = e2.filter((e3) => n2.indexOf(e3) < 0);
      if (r2.length && !t2) throw Error(`MarkdownIt. Failed to enable unknown rule(s): ${r2}`);
      return this;
    }
    disable(e2, t2 = false) {
      let n2 = [];
      Array.isArray(e2) || (e2 = [e2]), [
        "core",
        "block",
        "inline"
      ].forEach((t3) => {
        n2 = n2.concat(this[t3].ruler.disable(e2, true));
      }), n2 = n2.concat(this.inline.ruler2.disable(e2, true));
      let r2 = e2.filter((e3) => n2.indexOf(e3) < 0);
      if (r2.length && !t2) throw Error(`MarkdownIt. Failed to disable unknown rule(s): ${r2}`);
      return this;
    }
    use(e2, ...t2) {
      return e2.apply(e2, [this, ...t2]), this;
    }
    parse(e2, t2) {
      if (typeof e2 != "string") throw Error("Input data should be a String");
      let n2 = new this.core.State(e2, this, t2);
      return this.core.process(n2), n2.tokens;
    }
    render(e2, t2 = {}) {
      return this.renderer.render(this.parse(e2, t2), this.options, t2);
    }
    parseInline(e2, t2) {
      let n2 = new this.core.State(e2, this, t2);
      return n2.inlineMode = true, this.core.process(n2), n2.tokens;
    }
    renderInline(e2, t2 = {}) {
      return this.renderer.render(this.parseInline(e2, t2), this.options, t2);
    }
  };
  D($, "Token", z), D($, "Ruler", B), D($, "Renderer", Ze), D($, "ParserCore", Et), D($, "StateCore", Qe), D($, "ParserBlock", Zt), D($, "StateBlock", Dt), D($, "ParserInline", In), D($, "StateInline", Qt);
  var vr = Ae($);

  // card-markdown.js
  var md = new vr("zero", { html: false, breaks: true }).enable([
    "backticks",
    "emphasis",
    "strikethrough",
    "newline",
    "escape",
    "list",
    "blockquote",
    "code",
    "fence",
    "heading"
  ]);
  var escape = md.utils.escapeHtml;
  md.renderer.rules.fence = (tokens, i2) => {
    const { info, content } = tokens[i2];
    const label = info.trim() ? `<small>${escape(info.trim())}</small>` : "";
    return `<pre>${label}<code>${escape(content)}</code></pre>
`;
  };
  function cardMarkdown(source, inline = false) {
    const tokens = inline ? md.parseInline(source, {}) : md.parse(source, {});
    if (tokens.some((t2) => t2.level >= md.options.maxNesting - 1)) return `<span class="dsc-raw">${escape(source)}</span>`;
    return md.renderer.render(tokens, md.options, {});
  }

  // vendor/ui-workspace.generated.js
  function createWorkspaceClient(require2, useChildSessions) {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: `Module` });
    let _deepseek_ai_dsh_client_ui_primitives = require2("@deepseek-ai/dsh-client-ui-primitives");
    let react = require2("react");
    let _deepseek_ai_dsh_client_store = require2("@deepseek-ai/dsh-client-store");
    let _deepseek_ai_cordis = require2("@deepseek-ai/cordis");
    let react_jsx_runtime = require2("react/jsx-runtime");
    function SessionMenu({ target, dismiss, renderSlot }) {
      const hookContext = (0, react.useMemo)(() => [true, (open) => {
        if (!open) dismiss();
      }], [dismiss]);
      if (target.kind !== `session`) return null;
      return renderSlot(`sidebar.workspaces.session.menu.item`, target.value, { hookContext });
    }
    const menuOpenStateFactory = (_standard, state) => () => state;
    function createWorkspaceShortcutControls() {
      const state = (0, _deepseek_ai_dsh_client_store.createSnapshotStore)({ searchRequest: 0, addRequested: false, directoryBusy: false, renameTarget: null });
      return { state, search: () => {
        state.set({ ...state.getSnapshot(), searchRequest: state.getSnapshot().searchRequest + 1 });
      }, add: () => {
        state.set(state.getSnapshot().directoryBusy ? state.getSnapshot() : { ...state.getSnapshot(), addRequested: true });
      }, closeAdd: () => {
        state.set({ ...state.getSnapshot(), addRequested: false });
      }, directoryBusy: (busy) => {
        state.set({ ...state.getSnapshot(), directoryBusy: busy });
      }, rename: (sessionId, currentTitle) => {
        state.set({ ...state.getSnapshot(), renameTarget: { sessionId, currentTitle } });
      }, closeRename: () => {
        state.set({ ...state.getSnapshot(), renameTarget: null });
      } };
    }
    function installWorkspaceShortcuts(ctx, navigation, controls, archiveSession, reportForkFailure) {
      const t2 = ctx.locale.bind(`workspace`);
      const current = () => Object.values(ctx.sessions.list.getSnapshot().byId).find((row) => (row.retainedBy.mainView ?? 0) > 0);
      const addReason = () => ctx.slots.entries(`sidebar.workspaces.directoryFlow`).length === 0 ? t2(`shortcut.noPicker`) : controls.state.getSnapshot().directoryBusy ? t2(`shortcut.directoryBusy`) : null;
      const register = (id, label, aliases, code, modifiers, webModifiers, resolve) => {
        ctx.effect(() => ctx.shortcuts.register({ id, label, aliases, defaults: { "desktop:macos": { code, modifiers }, "desktop:windows": { code, modifiers }, "desktop:linux": { code, modifiers }, "web:macos": { code, modifiers: webModifiers }, "web:windows": { code, modifiers: webModifiers } }, regions: [`page`, `editable`], modals: [`sidebar`], resolve }), `ui-workspace: ${id}`);
      };
      register(`session.new`, () => t2(`session.new`), [`new session`, `new chat`], `KeyN`, [`primary`], [`primary`, `alt`], () => ({ status: `handled`, run: () => {
        navigation.startSession();
      } }));
      register(`session.search`, () => t2(`search.sessions.aria`), [`search sessions`], `KeyK`, [`primary`], [`primary`, `alt`], () => ({ status: `handled`, run: controls.search }));
      register(`workspace.add`, () => t2(`workspace.add`), [`add workspace`, `open folder`], `KeyO`, [`primary`], [`primary`, `alt`], () => {
        const reason = addReason();
        return reason === null ? { status: `handled`, run: controls.add } : { status: `blocked`, reason };
      });
      register(`session.rename`, () => t2(`rename.session.title`), [`rename session`], `KeyG`, [`primary`, `alt`], [`primary`, `alt`], (context) => {
        const target = current();
        return target === void 0 || target.blank || target.origin === `subagent` || context.modal !== null && context.modal !== `sidebar` || ctx.layout.panelInfo.getSnapshot().activePanelId !== null ? { status: `blocked`, reason: t2(`shortcut.noSession`) } : { status: `handled`, run: () => {
          controls.rename(target.id, target.title?.trim() ?? ``);
        } };
      });
      register(`session.fork`, () => t2(`menu.fork`), [`fork session`], `KeyF`, [`primary`, `alt`], [`primary`, `shift`], () => {
        const target = current();
        if (target === void 0) return { status: `blocked`, reason: t2(`shortcut.noSession`) };
        if (target.blank) return { status: `blocked`, reason: t2(`shortcut.noCompletedTurn`) };
        return { status: `handled`, run: () => {
          navigation.forkSession(target.id).catch((error) => {
            const unavailable = error instanceof Error && error.name === `SessionForkError` && error.rpcError.code === `session/fork-unavailable`;
            reportForkFailure(unavailable ? `unavailable` : `failed`);
            if (!unavailable) console.warn(`session fork rejected:`, error);
          });
        } };
      });
      register(`session.archive`, () => t2(`menu.archiveSession`), [`archive session`], `KeyA`, [`primary`, `shift`], [`primary`, `alt`], () => {
        const target = current();
        return target === void 0 || target.origin === `subagent` ? { status: `blocked`, reason: t2(`shortcut.noSession`) } : { status: `handled`, run: () => {
          archiveSession(target.id);
        } };
      });
    }
    const SIMPLE_ESCAPES = { '"': `"`, "\\": `\\`, "/": `/`, b: `\b`, f: `\f`, n: `
`, r: `\r`, t: `	` };
    const CONTENT_ESCAPE = /[\\\u0000-\u001f]/u;
    function isWhitespace(c2) {
      return c2 === ` ` || c2 === `
` || c2 === `\r` || c2 === `	`;
    }
    function isHex(c2) {
      return c2 >= `0` && c2 <= `9` || c2 >= `a` && c2 <= `f` || c2 >= `A` && c2 <= `F`;
    }
    var PartialArguments = class PartialArguments2 {
      static EMPTY = PartialArguments2.fromObject({});
      static fromText(text) {
        const view = new PartialArguments2();
        view.append(text);
        view.sealed = true;
        return view;
      }
      static fromObject(value) {
        const view = new PartialArguments2();
        view.object = typeof value === `object` && value !== null && !Array.isArray(value) ? value : {};
        view.sealed = true;
        return view;
      }
      chunks = [];
      object;
      sealed = false;
      #ends = [];
      #size = 0;
      #consumed = 0;
      #mode = `root`;
      #escape = false;
      #keyStart = 0;
      #keyEscaped = false;
      #key = ``;
      #current = null;
      #nestedEnds = [];
      #nestedInString = false;
      #invalidAt;
      #invalidValue = false;
      #entries = /* @__PURE__ */ new Map();
      #order = [];
      #reads = /* @__PURE__ */ new Map();
      get isSealed() {
        return this.sealed;
      }
      get invalid() {
        this.scan();
        return this.#mode === `invalid` || this.#invalidValue;
      }
      append(fragment) {
        if (this.sealed) throw new Error(`PartialArguments: cannot append to a sealed view`);
        if (fragment.length === 0) return;
        this.chunks.push(fragment);
        this.#size += fragment.length;
        this.#ends.push(this.#size);
      }
      settle(text) {
        if (this.object !== void 0 || text.length !== this.#size) return PartialArguments2.fromText(text);
        let offset = 0;
        for (const chunk of this.chunks) {
          if (!text.startsWith(chunk, offset)) return PartialArguments2.fromText(text);
          offset += chunk.length;
        }
        this.chunks = text.length === 0 ? [] : [text];
        this.#ends = text.length === 0 ? [] : [text.length];
        this.sealed = true;
        return this;
      }
      refresh() {
        if (this.#reads.size === 0) return false;
        this.scan();
        let changed = false;
        let completions = false;
        for (const read of this.#reads.values()) {
          if (read.completion) {
            completions = true;
            continue;
          }
          changed = this.refreshRead(read) || changed;
        }
        if (completions) {
          for (const read of this.#reads.values()) if (read.completion) changed = this.refreshRead(read) || changed;
        }
        if (this.sealed) this.#reads.clear();
        return changed;
      }
      refreshRead(read) {
        const now = read.answer();
        if (Object.is(now, read.last)) return false;
        read.last = now;
        return true;
      }
      closed() {
        return this.remember(`closed`, ``, () => this.closedNow());
      }
      keys() {
        return this.remember(`keys`, ``, () => this.keysNow(), (keys) => keys.length);
      }
      has(key) {
        return this.remember(`has`, key, () => this.hasNow(key));
      }
      complete(key) {
        return this.remember(`complete`, key, () => this.completeNow(key));
      }
      stringLength(key, options) {
        const step = Math.max(1, Math.floor(options?.step ?? 1));
        const offset = options?.offset ?? 0;
        return this.remember(`length:${step}:${offset}`, key, () => this.lengthNow(key), (length) => length === void 0 ? void 0 : Math.ceil((length + offset) / step));
      }
      stringExceeds(key, maxLength) {
        const limit = Math.max(0, Math.floor(maxLength));
        return this.remember(`exceeds:${limit}`, key, () => (this.lengthNow(key, limit + 1) ?? 0) > limit);
      }
      text(key) {
        return this.remember(`text`, key, () => this.textNow(key));
      }
      textPrefix(key, maxLength) {
        const limit = Math.max(1, Math.floor(maxLength));
        return this.remember(`prefix:${limit}`, key, () => this.textPrefixNow(key, limit));
      }
      value(key) {
        return this.remember(`value`, key, () => this.valueNow(key));
      }
      remember(kind, key, read, comparison) {
        this.scan();
        const result = read();
        if (!this.sealed) {
          const id = `${kind}/${key}`;
          if (!this.#reads.has(id)) this.#reads.set(id, { completion: kind === `complete`, answer: comparison === void 0 ? read : () => comparison(read()), last: comparison === void 0 ? result : comparison(result) });
        }
        return result;
      }
      closedNow() {
        return this.sealed || this.#mode === `closed` || this.#mode === `invalid`;
      }
      keysNow() {
        return this.object === void 0 ? this.#order : Object.keys(this.object);
      }
      hasNow(key) {
        return this.object === void 0 ? this.#entries.has(key) : Object.hasOwn(this.object, key);
      }
      completeNow(key) {
        if (this.object !== void 0) return Object.hasOwn(this.object, key);
        const entry = this.#entries.get(key);
        return entry !== void 0 && entry.end >= 0 && (entry.kind === `string` ? entry.invalidAt === void 0 : !entry.invalid);
      }
      lengthNow(key, limit = Number.POSITIVE_INFINITY) {
        if (this.object !== void 0) {
          const field = Object.hasOwn(this.object, key) ? this.object[key] : void 0;
          return typeof field === `string` ? field.length : void 0;
        }
        const entry = this.#entries.get(key);
        if (entry?.kind !== `string`) return void 0;
        if (entry.text !== void 0 && entry.text.at === entry.end) return entry.text.length;
        const read = entry.length ??= { at: entry.start, length: 0, text: `` };
        this.readString(entry, read, limit, false);
        return read.length;
      }
      textNow(key) {
        if (this.object !== void 0) {
          const field = Object.hasOwn(this.object, key) ? this.object[key] : void 0;
          return typeof field === `string` ? field : void 0;
        }
        const entry = this.#entries.get(key);
        if (entry?.kind !== `string`) return void 0;
        if (entry.text === void 0 && entry.end >= 0 && entry.needsDecoding && entry.invalidAt === void 0) {
          let text;
          try {
            text = JSON.parse(`"${this.slice(entry.start, entry.end)}"`);
          } catch (_error) {
          }
          if (text !== void 0) entry.text = { at: entry.end, length: text.length, text };
        }
        const read = entry.text ??= { at: entry.start, length: 0, text: `` };
        this.readString(entry, read, Number.POSITIVE_INFINITY, true);
        return read.text;
      }
      textPrefixNow(key, maxLength) {
        if (this.object !== void 0) {
          const field = Object.hasOwn(this.object, key) ? this.object[key] : void 0;
          return typeof field === `string` ? field.slice(0, maxLength) : void 0;
        }
        const entry = this.#entries.get(key);
        if (entry?.kind !== `string`) return void 0;
        const prefixes = entry.prefixes ??= /* @__PURE__ */ new Map();
        let read = prefixes.get(maxLength);
        if (read === void 0) {
          read = { at: entry.start, length: 0, text: `` };
          prefixes.set(maxLength, read);
        }
        this.readString(entry, read, maxLength, true);
        return read.text;
      }
      valueNow(key) {
        if (this.object !== void 0) {
          if (!Object.hasOwn(this.object, key)) return void 0;
          const field = this.object[key];
          return typeof field === `string` ? void 0 : field;
        }
        const entry = this.#entries.get(key);
        if (entry?.kind !== `value` || entry.end < 0 || entry.invalid) return void 0;
        if (entry.parsed === void 0) try {
          entry.parsed = JSON.parse(this.slice(entry.start, entry.end));
        } catch (_error) {
          entry.invalid = true;
          this.#invalidValue = true;
        }
        return entry.parsed;
      }
      chunkAt(at2) {
        let low = 0;
        let high = this.#ends.length;
        while (low < high) {
          const mid = low + high >>> 1;
          if (this.#ends[mid] <= at2) low = mid + 1;
          else high = mid;
        }
        return low;
      }
      slice(start, end) {
        if (start >= end) return ``;
        const first = this.chunkAt(start);
        const last = this.chunkAt(end - 1);
        const base = first === 0 ? 0 : this.#ends[first - 1];
        if (first === last) return this.chunks[first].slice(start - base, end - base);
        const parts = [this.chunks[first].slice(start - base)];
        for (let i2 = first + 1; i2 < last; i2++) parts.push(this.chunks[i2]);
        parts.push(this.chunks[last].slice(0, end - this.#ends[last - 1]));
        return parts.join(``);
      }
      readString(entry, read, limit, materialize) {
        const end = Math.min(entry.end < 0 ? this.#consumed : entry.end, entry.invalidAt ?? Number.POSITIVE_INFINITY, this.#invalidAt ?? Number.POSITIVE_INFINITY);
        if (!entry.needsDecoding) {
          const length = Math.min(end - read.at, limit - read.length);
          if (length <= 0) return;
          if (materialize) read.text += this.slice(read.at, read.at + length);
          read.at += length;
          read.length += length;
          return;
        }
        let chunkIndex = this.chunkAt(read.at);
        while (read.at < end && read.length < limit) {
          const base = chunkIndex === 0 ? 0 : this.#ends[chunkIndex - 1];
          const chunk = this.chunks[chunkIndex];
          const remaining = chunk.slice(read.at - base, Math.min(chunk.length, end - base));
          const boundary = remaining.search(CONTENT_ESCAPE);
          const length = Math.min(boundary < 0 ? remaining.length : boundary, limit - read.length);
          if (length > 0) {
            if (materialize) read.text += remaining.slice(0, length);
            read.at += length;
            read.length += length;
            if (read.at === base + chunk.length) chunkIndex++;
            continue;
          }
          const type = remaining.length > 1 ? remaining[1] : read.at + 1 < end ? this.chunks[chunkIndex + 1][0] : void 0;
          let decoded;
          let width = 2;
          if (remaining[0] === `\\` && type === void 0 && entry.end < 0) return;
          if (remaining[0] === `\\` && type === `u`) {
            const hex = this.slice(read.at + 2, Math.min(end, read.at + 6));
            let valid = true;
            for (let i2 = 0; i2 < hex.length; i2++) if (!isHex(hex[i2])) valid = false;
            if (valid) {
              if (hex.length < 4 && entry.end < 0) return;
              if (hex.length === 4) decoded = String.fromCharCode(Number.parseInt(hex, 16));
            }
            width = 6;
          } else if (remaining[0] === `\\` && type !== void 0) decoded = SIMPLE_ESCAPES[type];
          if (decoded === void 0) {
            entry.invalidAt = read.at;
            this.#invalidValue = true;
            return;
          }
          if (materialize) read.text += decoded;
          read.length++;
          read.at += width;
          while (chunkIndex < this.chunks.length && read.at >= this.#ends[chunkIndex]) chunkIndex++;
        }
      }
      scan() {
        if (this.object !== void 0 || this.#consumed === this.#size) return;
        for (let i2 = this.chunkAt(this.#consumed); i2 < this.chunks.length && this.#invalidAt === void 0; i2++) {
          const pending = this.chunks[i2];
          const base = i2 === 0 ? 0 : this.#ends[i2 - 1];
          for (let index = this.#consumed - base; index < pending.length && this.#mode !== `invalid`; index++) {
            if (this.#mode === `string` || this.#mode === `nested` && this.#nestedInString) {
              const end = this.stringBoundary(pending, index);
              this.#consumed += end - index;
              index = end;
              if (index === pending.length) break;
            }
            this.step(pending[index], this.#consumed);
            this.#consumed++;
          }
        }
      }
      stringBoundary(fragment, start) {
        let at2 = start;
        while (true) {
          const quote = fragment.indexOf(`"`, at2);
          const end = quote < 0 ? fragment.length : quote;
          if (this.#mode === `string`) {
            const entry = this.#current;
            if (!entry.needsDecoding && CONTENT_ESCAPE.test(fragment.slice(at2, end))) entry.needsDecoding = true;
          }
          let slashStart = end;
          while (slashStart > at2 && fragment[slashStart - 1] === `\\`) slashStart--;
          const escaped = (end - slashStart) % 2 === 1 !== (slashStart === at2 && this.#escape);
          this.#escape = quote < 0 && escaped;
          if (quote < 0 || !escaped) return end;
          at2 = quote + 1;
        }
      }
      step(c2, at2) {
        switch (this.#mode) {
          case `root`:
            if (isWhitespace(c2)) return;
            if (c2 === `{`) {
              this.#mode = `key-or-end`;
              return;
            }
            this.fail();
            return;
          case `key-or-end`:
            if (isWhitespace(c2)) return;
            if (c2 === `}`) {
              this.#mode = `closed`;
              return;
            }
            if (c2 === `"`) {
              this.beginKey(at2);
              return;
            }
            this.fail();
            return;
          case `key-only`:
            if (isWhitespace(c2)) return;
            if (c2 === `"`) {
              this.beginKey(at2);
              return;
            }
            this.fail();
            return;
          case `key`:
            this.stepKey(c2, at2);
            return;
          case `colon`:
            if (isWhitespace(c2)) return;
            if (c2 === `:`) {
              this.#mode = `value`;
              return;
            }
            this.fail();
            return;
          case `value`:
            this.beginValue(c2, at2);
            return;
          case `string`: {
            const entry = this.#current;
            entry.end = at2;
            this.#current = null;
            this.#mode = `comma-or-end`;
            return;
          }
          case `scalar`:
            this.stepScalar(c2, at2);
            return;
          case `nested`:
            this.stepNested(c2, at2);
            return;
          case `comma-or-end`:
            if (isWhitespace(c2)) return;
            if (c2 === `,`) {
              this.#mode = `key-only`;
              return;
            }
            if (c2 === `}`) {
              this.#mode = `closed`;
              return;
            }
            this.fail();
            return;
          case `closed`:
            if (isWhitespace(c2)) return;
            this.fail();
            return;
          case `invalid`:
            return;
          default:
            assertNever$1(this.#mode);
        }
      }
      fail() {
        this.#invalidAt = this.#consumed;
        this.#mode = `invalid`;
        this.#current = null;
      }
      beginKey(at2) {
        this.#mode = `key`;
        this.#keyStart = at2 + 1;
        this.#keyEscaped = false;
        this.#escape = false;
      }
      stepKey(c2, at2) {
        if (c2 < ` `) {
          this.fail();
          return;
        }
        if (this.#escape) {
          this.#escape = false;
          return;
        }
        if (c2 === `\\`) {
          this.#escape = true;
          this.#keyEscaped = true;
          return;
        }
        if (c2 !== `"`) return;
        const raw = this.slice(this.#keyStart, at2);
        if (this.#keyEscaped) try {
          this.#key = JSON.parse(`"${raw}"`);
        } catch (_error) {
          this.fail();
          return;
        }
        else this.#key = raw;
        this.#mode = `colon`;
      }
      open(entry) {
        if (!this.#entries.has(this.#key)) this.#order.push(this.#key);
        this.#entries.set(this.#key, entry);
        this.#current = entry;
      }
      beginValue(c2, at2) {
        if (isWhitespace(c2)) return;
        if (c2 === `"`) {
          this.open({ kind: `string`, start: at2 + 1, end: -1, needsDecoding: false, invalidAt: void 0, length: void 0, text: void 0, prefixes: void 0 });
          this.#escape = false;
          this.#mode = `string`;
          return;
        }
        if (c2 === `}` || c2 === `,` || c2 === `:` || c2 === `]`) {
          this.fail();
          return;
        }
        this.open({ kind: `value`, start: at2, end: -1, parsed: void 0, invalid: false });
        if (c2 === `{` || c2 === `[`) {
          this.#mode = `nested`;
          this.#nestedEnds = [c2 === `{` ? `}` : `]`];
          this.#nestedInString = false;
          this.#escape = false;
          return;
        }
        this.#mode = `scalar`;
      }
      stepScalar(c2, at2) {
        if (c2 !== `,` && c2 !== `}` && !isWhitespace(c2)) return;
        this.closeValue(at2);
        this.#mode = c2 === `,` ? `key-only` : c2 === `}` ? `closed` : `comma-or-end`;
      }
      stepNested(c2, at2) {
        if (this.#nestedInString) {
          this.#nestedInString = false;
          return;
        }
        if (c2 === `"`) {
          this.#nestedInString = true;
          return;
        }
        if (c2 === `{` || c2 === `[`) {
          this.#nestedEnds.push(c2 === `{` ? `}` : `]`);
          return;
        }
        if (c2 === `}` || c2 === `]`) {
          if (this.#nestedEnds.pop() !== c2) {
            this.fail();
            return;
          }
          if (this.#nestedEnds.length === 0) {
            this.closeValue(at2 + 1);
            this.#mode = `comma-or-end`;
          }
        }
      }
      closeValue(end) {
        const entry = this.#current;
        entry.end = end;
        this.#current = null;
      }
    };
    function assertNever$1(value, context) {
      const rendered = JSON.stringify(value) ?? String(value);
      throw new Error(`unreachable variant${context ? ` in ${context}` : ``}: ${rendered}`);
    }
    function isWindowsStylePath(value) {
      return /^[A-Za-z]:[/\\]/.test(value) || value.startsWith(`\\\\`);
    }
    function abbreviateHomePath(path, home) {
      if (home === void 0 || home === ``) return path;
      if (isWindowsStylePath(path) || isWindowsStylePath(home)) return path;
      const root = home.replace(/\/+$/, ``);
      if (root === `` || root === `/`) return path;
      if (path.replace(/\/+$/, ``) === root) return `~`;
      if (path.startsWith(`${root}/`)) return `~${path.slice(root.length)}`;
      return path;
    }
    function workspaceTitleOf(path) {
      const trimmed = path.replace(/[/\\]+$/, ``);
      const separator = Math.max(trimmed.lastIndexOf(`/`), trimmed.lastIndexOf(`\\`));
      return trimmed.slice(separator + 1);
    }
    const UNGROUPED_KEY = ``;
    function owningGroupKey(workspaces, sessionId) {
      return workspaces.find((workspace) => workspace.sessionIds.includes(sessionId))?.workspaceId ?? ``;
    }
    function mainSessionId(list) {
      return Object.values(list.byId).find((session) => (session.retainedBy.mainView ?? 0) > 0)?.id;
    }
    function workspaceLabel(cwd) {
      if (cwd === void 0 || cwd === ``) return ``;
      const base = workspaceTitleOf(cwd);
      return base !== `` ? base : cwd;
    }
    function orderByRecency(sessionIds, summaries) {
      return sessionIds.flatMap((id) => {
        const summary = summaries[id];
        if (summary === void 0) return [];
        return [{ id, rank: summary.updatedAt }];
      }).sort((a2, b2) => {
        if (a2.rank !== b2.rank) return b2.rank - a2.rank;
        return a2.id < b2.id ? -1 : 1;
      }).map((member) => member.id);
    }
    function reconcileManualOrder(memberIds, savedOrder, summaries, rowState) {
      const members = new Map(memberIds.map((id) => [id, id]));
      const included = /* @__PURE__ */ new Set();
      const ordered = [];
      for (const key of savedOrder ?? []) {
        const id = members.get(key);
        if (id === void 0 || included.has(key)) continue;
        ordered.push(id);
        included.add(key);
      }
      const archived = new Set(rowState?.archivedSessionIds);
      const pins = [];
      for (const sessionId of rowState?.pinnedSessionIds ?? []) {
        const id = members.get(sessionId);
        if (id === void 0 || included.has(id) || archived.has(id) || summaries[id] === void 0) continue;
        pins.push(id);
        included.add(id);
      }
      const ordinary = [];
      const archives = [];
      for (const id of orderByRecency([...members.values()].filter((id2) => !included.has(id2)), summaries)) if (archived.has(id)) archives.push(id);
      else ordinary.push(id);
      return [...pins, ...ordered, ...ordinary, ...archives];
    }
    function pinCurrentBlank(order, currentBlank) {
      if (currentBlank === void 0) return [...order];
      return [currentBlank, ...order.filter((id) => id !== currentBlank)];
    }
    function sessionVisible(session, current, archived, archivedFilter) {
      if (session.origin === `subagent`) return false;
      if (session.blank && session.id !== current) return false;
      switch (archivedFilter) {
        case `default`:
          return !archived.has(session.id);
        case `show`:
          return true;
        case `only`:
          return archived.has(session.id);
        default:
          return assertNever$1(archivedFilter);
      }
    }
    function sectionMembers(members, pinned, archived) {
      const placeholders = [];
      const leading = [];
      const rest = [];
      for (const member of members) if (member.blank) placeholders.push(member);
      else if (!archived.has(member.id) && pinned.has(member.id)) leading.push(member);
      else rest.push(member);
      return [...placeholders, ...leading, ...rest];
    }
    function sessionTitle(session) {
      return session.blank ? `` : session.title?.trim() ?? ``;
    }
    function buildGroup(key, workspaceId, cwd, createdAt, label, members) {
      return { key, workspaceId, cwd, createdAt, label, sessions: [...members] };
    }
    function orderedUngrouped(members, stored, summaries) {
      const byId = new Map(members.map((session) => [session.id, session]));
      return (stored === void 0 ? orderByRecency(members.map((session) => session.id), summaries) : reconcileManualOrder(members.map((session) => session.id), stored, summaries)).flatMap((id) => {
        const session = byId.get(id);
        return session === void 0 ? [] : [session];
      });
    }
    function groupByWorkspace(list, workspaces, archived, archivedFilter, ungroupedOrder) {
      const current = mainSessionId(list);
      const groups = [];
      const accounted = /* @__PURE__ */ new Set();
      for (const workspace of workspaces) {
        const members = [];
        for (const id of workspace.sessionIds) {
          const summary = list.byId[id];
          if (summary === void 0) continue;
          accounted.add(id);
          if (!sessionVisible(summary, current, archived, archivedFilter)) continue;
          members.push(summary);
        }
        if (archivedFilter === `only` && members.length === 0) continue;
        groups.push(buildGroup(workspace.workspaceId, workspace.workspaceId, workspace.path, Date.parse(workspace.createdAt), workspace.title, members));
      }
      const stray = list.ids.map((id) => list.byId[id]).filter((s2) => s2 !== void 0 && !accounted.has(s2.id) && sessionVisible(s2, current, archived, archivedFilter));
      if (stray.length > 0) groups.push(buildGroup(``, void 0, void 0, void 0, ``, orderedUngrouped(stray, ungroupedOrder, list.byId)));
      return groups;
    }
    function visiblePendingKind(kind) {
      switch (kind) {
        case `approval`:
        case `plan-review`:
        case `question`:
          return kind;
        default:
          return;
      }
    }
    function runningChildCount(list, parentId, statuses) {
      return list.projectionsBySession[parentId]?.values.subagentCatalog?.reduce((count, child) => count + ((statuses.get(child.id)?.running ?? list.byId[child.id]?.running) === true ? 1 : 0), 0) ?? 0;
    }
    function sessionNode(s2, list, statuses, pinned, archived) {
      const status = statuses.get(s2.id);
      const pendingInteraction = visiblePendingKind(status?.pendingInteraction?.kind);
      return { id: s2.id, title: sessionTitle(s2), blank: s2.blank, running: status?.running ?? s2.running, runningSubagentCount: runningChildCount(list, s2.id, statuses), completed: status?.completionUnread === true, pinned: !archived.has(s2.id) && pinned.has(s2.id), archived: archived.has(s2.id), updatedAt: s2.updatedAt, ...s2.cwd === void 0 || s2.cwd === `` ? {} : { cwd: s2.cwd }, ...pendingInteraction === void 0 ? {} : { pendingInteraction } };
    }
    function isTaskChild(id) {
      return /^suggest-child-[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/.test(id);
    }
    function workspaceRootSessionId(list, id) {
      const seen = /* @__PURE__ */ new Set();
      while (id !== void 0 && !seen.has(id)) {
        const row = list.byId[id];
        if (row === void 0) return void 0;
        if (row.origin !== `subagent`) return id;
        seen.add(id);
        id = row.parentId;
      }
    }
    function owningSessionGroup(list, workspaces, id, childSessions) {
      if (!childSessions) return id === void 0 ? void 0 : owningGroupKey(workspaces, id);
      const root = workspaceRootSessionId(list, id);
      return root === void 0 ? void 0 : owningGroupKey(workspaces, root);
    }
    function deriveGroups(list, workspaces, rowState, statuses, view, childSessions) {
      const archived = new Set(rowState.archivedSessionIds);
      const pinned = new Set(rowState.pinnedSessionIds);
      const expandedGroups = new Set(view.expandedGroups);
      const currentGroup = owningSessionGroup(list, workspaces, mainSessionId(list), childSessions);
      const subagentChildren = /* @__PURE__ */ new Map();
      if (childSessions && rowState.archivedFilter !== `only`) for (const summary of Object.values(list.byId)) {
        if (summary.origin !== `subagent` || summary.parentId === void 0 || archived.has(summary.id)) continue;
        const siblings = subagentChildren.get(summary.parentId);
        if (siblings === void 0) subagentChildren.set(summary.parentId, [summary]);
        else siblings.push(summary);
      }
      const groups = [];
      for (const g2 of groupByWorkspace(list, workspaces, archived, rowState.archivedFilter, view.ungroupedOrder)) {
        const expanded = expandedGroups.has(g2.key);
        const members = new Set(g2.sessions.map((row) => row.id));
        const taskChildren = /* @__PURE__ */ new Map();
        const nested = /* @__PURE__ */ new Set();
        if (childSessions) for (const summary of g2.sessions) {
          const parent = summary.parentId;
          if (!isTaskChild(summary.id) || parent === void 0 || parent === summary.id || archived.has(summary.id) || archived.has(parent) || pinned.has(summary.id)) continue;
          if (!members.has(parent)) {
            const root = workspaceRootSessionId(list, parent);
            if (root === void 0 || !members.has(root) || archived.has(root)) continue;
          }
          nested.add(summary.id);
          const siblings = taskChildren.get(parent);
          if (siblings === void 0) taskChildren.set(parent, [summary]);
          else siblings.push(summary);
        }
        const groupedNode = (summary, depth) => {
          const row = sessionNode(summary, list, statuses, pinned, archived);
          const children = row.archived ? [] : [...subagentChildren.get(row.id) ?? [], ...taskChildren.get(row.id) ?? []];
          const agent = summary.origin === `subagent`;
          return { ...row, ...depth === 0 ? {} : { subagentDepth: depth, ...agent ? { title: summary.title?.trim() || summary.displayTitle.trim(), blank: false, pinned: false } : { taskChild: true } }, ...children.length === 0 ? {} : { subagents: children.map((child) => groupedNode(child, depth + 1)) } };
        };
        const roots = sectionMembers(g2.sessions.filter((row) => !nested.has(row.id)), pinned, archived);
        groups.push({ key: g2.key, workspaceId: g2.workspaceId, cwd: g2.cwd, createdAt: g2.createdAt, label: g2.label, sessionCount: roots.length, expanded, containsCurrent: g2.key === currentGroup, sessions: expanded ? roots.map((summary) => groupedNode(summary, 0)) : [] });
      }
      return groups;
    }
    function sessionMemberIds(list) {
      return visibleSessionIds(list, [], `show`);
    }
    function visibleSessionIds(list, archivedSessionIds, archivedFilter) {
      const archived = new Set(archivedSessionIds);
      const current = mainSessionId(list);
      return list.ids.filter((id) => {
        const s2 = list.byId[id];
        return s2 !== void 0 && sessionVisible(s2, current, archived, archivedFilter);
      });
    }
    function deriveFlat(list, sessionIds, rowState, statuses) {
      const archived = new Set(rowState.archivedSessionIds);
      const pinned = new Set(rowState.pinnedSessionIds);
      const current = mainSessionId(list);
      return sectionMembers(sessionIds.flatMap((id) => {
        const session = list.byId[id];
        return session !== void 0 && sessionVisible(session, current, archived, rowState.archivedFilter) ? [session] : [];
      }), pinned, archived).map((session) => sessionNode(session, list, statuses, pinned, archived));
    }
    function deriveSearchResults(list, workspaces, query, archivedSessionIds, archivedFilter, statuses, content, limit) {
      const q2 = query.trim().toLowerCase();
      if (q2 === ``) return { items: [], hasMore: false };
      const archived = new Set(archivedSessionIds);
      const current = mainSessionId(list);
      const workspaceBySession = /* @__PURE__ */ new Map();
      for (const workspace of workspaces) for (const sessionId of workspace.sessionIds) if (!workspaceBySession.has(sessionId)) workspaceBySession.set(sessionId, workspace.title);
      const labelOf = (summary) => workspaceBySession.get(summary.id) ?? workspaceLabel(summary.cwd);
      const contentBySession = /* @__PURE__ */ new Map();
      for (const item of content.items) if (!contentBySession.has(item.sessionId)) contentBySession.set(item.sessionId, item);
      const local = [];
      for (const id of list.ids) {
        const summary = list.byId[id];
        if (summary === void 0 || summary.blank || !sessionVisible(summary, current, archived, archivedFilter)) continue;
        if (sessionTitle(summary).toLowerCase().includes(q2) || labelOf(summary).toLowerCase().includes(q2) || summary.id.toLowerCase().includes(q2)) local.push(summary);
      }
      const localById = new Map(local.map((summary) => [summary.id, summary]));
      const orderedLocal = orderByRecency(local.map((summary) => summary.id), list.byId).map((id) => localById.get(id));
      const ordered = [];
      const included = /* @__PURE__ */ new Set();
      const include = (summary) => {
        if (included.has(summary.id)) return;
        included.add(summary.id);
        ordered.push(summary);
      };
      for (const summary of orderedLocal) include(summary);
      for (const item of content.items) {
        const summary = list.byId[item.sessionId];
        if (summary !== void 0 && !summary.blank && sessionVisible(summary, current, archived, archivedFilter)) include(summary);
      }
      return { items: ordered.slice(0, limit).map((summary) => {
        const match = contentBySession.get(summary.id);
        const status = statuses.get(summary.id);
        const pendingInteraction = visiblePendingKind(status?.pendingInteraction?.kind);
        return { id: summary.id, title: sessionTitle(summary), workspace: labelOf(summary), running: status?.running ?? summary.running, runningSubagentCount: runningChildCount(list, summary.id, statuses), ...pendingInteraction === void 0 ? {} : { pendingInteraction }, completed: status?.completionUnread === true, archived: archived.has(summary.id), ...match === void 0 ? {} : { snippet: match.snippet } };
      }), hasMore: content.hasMore || ordered.length > limit };
    }
    function folderPath(path) {
      return (/^[A-Za-z]:[/\\]/.test(path) || path.startsWith(`\\\\`) ? path.replaceAll(`\\`, `/`) : path).replace(/\/+$/, ``);
    }
    function owningParentFolder(path, parents) {
      const child = folderPath(path);
      let owner;
      let length = -1;
      for (const parent of parents) {
        const root = folderPath(parent);
        if (root.length > length && child !== root && child.startsWith(`${root}/`)) {
          owner = parent;
          length = root.length;
        }
      }
      return owner;
    }
    const FLAT_SESSION_ORDER_KEY = `__flat_session_order__`;
    function copySessionOrders(orders) {
      return Object.fromEntries(Object.entries(orders).map(([key, order]) => [key, [...order]]));
    }
    function createWorkspaceViewStore() {
      return (0, _deepseek_ai_dsh_client_store.defineStore)({ init: () => ({ groupBy: `workspace`, orderBy: `updated`, groupExpansion: {}, sessionOrderByAccount: {}, archivedFilter: `default` }), persist: `dsh.workspace.view.v5`, actions: { setGroupBy: (d2, mode) => {
        d2.groupBy = mode;
      }, setOrderBy: (d2, mode, initialOrders) => {
        if (mode === d2.orderBy) return;
        d2.sessionOrderByAccount = mode === `manual` ? copySessionOrders(initialOrders) : {};
        d2.orderBy = mode;
      }, setGroupExpanded: (d2, key, expanded) => {
        d2.groupExpansion[key] = expanded;
      }, retainAccountKeys: (d2, workspaceKeys) => {
        const retained = new Set(workspaceKeys);
        d2.groupExpansion = Object.fromEntries(Object.entries(d2.groupExpansion).filter(([key]) => retained.has(key)));
        d2.sessionOrderByAccount = Object.fromEntries(Object.entries(d2.sessionOrderByAccount).filter(([key]) => retained.has(key)));
        delete d2.sessionUpdatedAtByAccount;
      }, syncSessionOrders: (d2, orders) => {
        if (d2.orderBy !== `manual`) return;
        Object.assign(d2.sessionOrderByAccount, copySessionOrders(orders));
      }, setSessionOrder: (d2, accountKey, order, initialOrders) => {
        if (d2.orderBy === `updated`) d2.sessionOrderByAccount = copySessionOrders(initialOrders);
        else Object.assign(d2.sessionOrderByAccount, copySessionOrders(initialOrders));
        d2.orderBy = `manual`;
        d2.sessionOrderByAccount[accountKey] = [...order];
      }, pinSessionOrder: (d2, sessionId, accountKeys, source) => {
        const selected = new Set(accountKeys);
        d2.sessionOrderByAccount = Object.fromEntries(Object.entries(source.members).map(([key, members]) => {
          const order = reconcileManualOrder(members, d2.sessionOrderByAccount[key], source.summaries, source.rowState);
          return [key, selected.has(key) ? [sessionId, ...order.filter((id) => id !== sessionId)] : order];
        }));
      }, setArchivedFilter: (d2, filter) => {
        d2.archivedFilter = filter;
      } } });
    }
    function pinOrderSource(workspaces, list, rowState) {
      const accounted = new Set(workspaces.flatMap((workspace) => workspace.sessionIds));
      return { members: Object.fromEntries([...workspaces.map((workspace) => [workspace.workspaceId, workspace.sessionIds]), [``, list.ids.filter((id) => list.byId[id] !== void 0 && !accounted.has(id))], [FLAT_SESSION_ORDER_KEY, sessionMemberIds(list)]]), summaries: list.byId, rowState };
    }
    function pinOrderAccounts(workspaces, sessionId) {
      return [owningGroupKey(workspaces, sessionId), FLAT_SESSION_ORDER_KEY];
    }
    var DirectoryBrowseError = class extends Error {
      rpcError;
      name = `DirectoryBrowseError`;
      constructor(rpcError) {
        super(`directory browse failed: ${rpcError.code}: ${rpcError.message}`);
        this.rpcError = rpcError;
      }
    };
    var UiWorkspaceService = class extends _deepseek_ai_cordis.Service {
      directoryPicker;
      workspaces;
      sessions;
      view;
      notify;
      connecting = /* @__PURE__ */ new Map();
      lifetime = new AbortController();
      selection = (0, _deepseek_ai_dsh_client_store.createSnapshotStore)({}, { persist: { name: `dsh.sessions.current` } });
      mainReference;
      restorationNavigation;
      constructor(ctx, directoryPicker, workspaces, sessions, view, notify, deferRestore = false) {
        super(ctx, `uiWorkspace`);
        this.directoryPicker = directoryPicker;
        this.workspaces = workspaces;
        this.sessions = sessions;
        this.view = view;
        this.notify = notify;
        if (deferRestore) ctx.inject([`conversation`], (ready) => {
          ready.effect(() => this.watchNavigation(), `ui-workspace: restore selection with conversation ready`);
        });
        ctx.effect(() => {
          const stop = deferRestore ? void 0 : this.watchNavigation();
          return () => {
            this.lifetime.abort();
            stop?.();
            const reference = this.mainReference;
            this.mainReference = void 0;
            reference?.release();
          };
        }, `ui-workspace: Workspace navigation policy`);
      }
      connectWorkspace(workspaceId, options = {}) {
        return this.connectBlank(workspaceId, options);
      }
      async connectBlank(workspaceId, reuse) {
        const workspace = this.workspaces.list.getSnapshot().items.find((item) => item.workspaceId === workspaceId);
        if (workspace === void 0) throw new Error(`uiWorkspace.connectWorkspace: unknown workspace ${workspaceId}`);
        const inflight = this.connecting.get(workspaceId);
        if (inflight !== void 0 && inflight.agentPreset === reuse.agentPreset) return inflight.attempt;
        const attempt = this.createInWorkspace(workspace, reuse).finally(() => {
          if (this.connecting.get(workspaceId)?.attempt === attempt) this.connecting.delete(workspaceId);
        });
        this.connecting.set(workspaceId, { agentPreset: reuse.agentPreset, attempt });
        return attempt;
      }
      createInWorkspace(workspace, options) {
        const archived = this.workspaces.list.getSnapshot().archivedSessionIds;
        const sessions = this.sessions.list.getSnapshot();
        const blank = sessions.ids.find((id) => {
          const summary = sessions.byId[id];
          const listed = summary?.projectionValues?.agentPreset;
          return summary !== void 0 && summary.blank && summary.cwd === workspace.path && !isTaskChild(id) && workspace.sessionIds.includes(id) && !archived.includes(id) && (options.agentPreset === void 0 || typeof listed !== `string` || listed === options.agentPreset);
        });
        return this.createNamed({ workspaceId: workspace.workspaceId, ...blank === void 0 ? {} : { sessionId: blank }, ...options.agentPreset === void 0 ? {} : { agentPreset: options.agentPreset } });
      }
      async createNamed(request) {
        const sessionId = await this.sessions.create(request);
        const named = request.sessionId;
        if (named !== void 0 && named !== sessionId) this.sessions.refreshProjections(named).catch((reason) => {
          console.warn(`declined blank Session projection reload failed:`, reason);
        });
        return sessionId;
      }
      async restoreBlank(workspaceId, sessionId) {
        await this.sessions.refreshProjections(sessionId);
        const recorded = this.sessions.list.getSnapshot().byId[sessionId]?.projectionValues?.agentPreset;
        const request = { workspaceId, sessionId };
        if (typeof recorded !== `string`) return this.createNamed(request);
        try {
          return await this.createNamed({ ...request, agentPreset: recorded });
        } catch (error) {
          const code = sessionCreateErrorOf(error)?.rpcError.code;
          if (code !== `agent-preset/not-found` && code !== `agent-preset/invalid`) throw error;
          return this.createNamed(request);
        }
      }
      openSession(target) {
        this.replaceMain(target, this.lifetime.signal, `reveal`);
      }
      openWorkspace(workspaceId, beforeOpen, options = {}) {
        return this.openWorkspaceSession(workspaceId, beforeOpen, options);
      }
      async openWorkspaceSession(workspaceId, beforeOpen, reuse) {
        const navigation = AbortSignal.any([this.ctx.layout.beginNavigation(), this.lifetime.signal]);
        let sessionId;
        try {
          sessionId = await this.connectBlank(workspaceId, reuse);
        } catch (error) {
          if (!navigation.aborted) this.notify({ kind: `createFailed`, message: creationFailureMessage(error) });
          throw error;
        }
        if (navigation.aborted) return;
        this.replaceMain(sessionId, navigation, `reveal`, beforeOpen);
      }
      async forkSession(sessionId, onCreated, options) {
        return this.sessions.fork({ sessionId, increaseTitle: true, ...onCreated === void 0 ? {} : { onCreated }, ...options?.allowMigration === void 0 ? {} : { allowMigration: options.allowMigration } });
      }
      startSession(workspaceId, options) {
        const { agentPreset, ...draft } = options ?? {};
        const draftOptions = options === void 0 ? void 0 : draft;
        const initializeDraft = draftOptions !== void 0 && (draftOptions.prompt !== void 0 || (draftOptions.whenDraftExists ?? (draftOptions.clearPreviousDraft === true ? `replace` : `keep`)) === `replace`);
        const workspace = this.workspaces.list.getSnapshot();
        const sessions = this.sessions.list.getSnapshot();
        const current = this.mainReference?.sessionId;
        const workspaceSession = workspaceRootSessionId(sessions, current) ?? current;
        const currentWorkspaceId = workspaceSession === void 0 ? void 0 : workspace.items.find((item) => item.sessionIds.includes(workspaceSession))?.workspaceId;
        const recent = workspace.phase === `ready` && sessions.phase === `ready` ? recentWorkspace(workspace.items, sessions.byId) : void 0;
        const target = workspaceId ?? currentWorkspaceId ?? recent;
        if (target === void 0) {
          if (initializeDraft) {
            this.notify({ kind: `createFailed`, message: this.ctx.locale.bind(`workspace`)(`draft.workspaceRequired`) });
            return;
          }
          this.clearMain();
          return;
        }
        this.openWorkspace(target, initializeDraft ? (id) => {
          const binding = this.sessions.binding(id);
          if (binding === void 0) this.draftPreparationFailed();
          this.prepareDraft(binding, draftOptions);
        } : void 0, agentPreset === void 0 ? {} : { agentPreset }).catch((reason) => {
          console.warn(`new session failed:`, reason);
        });
      }
      prepareDraft(binding, options) {
        const conversation = this.ctx.get(`conversation`);
        if (conversation === void 0) this.draftPreparationFailed();
        if (conversation.input.requestDraftInitialization(binding, options) === `blocked`) this.draftPreparationFailed();
      }
      draftPreparationFailed() {
        const message = this.ctx.locale.bind(`workspace`)(`draft.initializationFailed`);
        this.notify({ kind: `createFailed`, message });
        throw new Error(message);
      }
      async archiveSession(sessionId, options = {}) {
        await this.workspaces.archiveSession(sessionId, options);
        if (this.mainReference?.sessionId === sessionId) this.clearMain();
      }
      async unarchiveSession(sessionId) {
        await this.workspaces.unarchiveSession(sessionId);
      }
      async pinSession(sessionId) {
        await this.workspaces.pinSession(sessionId);
        const { items, pinnedSessionIds, archivedSessionIds } = this.workspaces.list.getSnapshot();
        this.view.pinSessionOrder(sessionId, pinOrderAccounts(items, sessionId), pinOrderSource(items, this.sessions.list.getSnapshot(), { pinnedSessionIds, archivedSessionIds }));
      }
      async unpinSession(sessionId) {
        await this.workspaces.unpinSession(sessionId);
      }
      async pickDirectory() {
        const result = await this.directoryPicker.pick();
        if (!result.ok) throw new Error(`directory picker failed: ${result.error.message}`);
        return result.value;
      }
      async listDirectory(path, signal) {
        const result = await this.directoryPicker.list(path, signal);
        if (!result.ok) throw new DirectoryBrowseError(result.error);
        return result.value;
      }
      async createDirectory(path, name) {
        const result = await this.directoryPicker.createDirectory(path, name);
        if (!result.ok) throw new DirectoryBrowseError(result.error);
        return result.value;
      }
      whenAccess(workspaceId, action, callback) {
        const access = this.ctx.get(`remoteAccess`);
        if (access === void 0) throw new Error(`ui-workspace: whenAccess requires the remoteAccess service`);
        return access.whenResourceAccess(`workspace`, workspaceId, action, callback);
      }
      watchNavigation() {
        let initial = `waiting`;
        const reconcile = () => {
          if (this.lifetime.signal.aborted) return;
          if (this.clearArchivedCurrent()) return;
          if (initial !== `waiting` || this.restorationNavigation?.aborted === true) return;
          const workspace = this.workspaces.list.getSnapshot();
          const sessions = this.sessions.list.getSnapshot();
          if (workspace.phase !== `ready` || sessions.phase !== `ready`) return;
          if (this.mainReference !== void 0) {
            initial = `done`;
            return;
          }
          initial = `connecting`;
          this.restoreSelection(workspace, sessions).then(() => {
            initial = `done`;
          }, (reason) => {
            if (this.lifetime.signal.aborted) return;
            initial = `waiting`;
            console.warn(`initial Session restoration failed:`, reason);
          });
        };
        const disposeWorkspaces = this.workspaces.list.subscribe(reconcile);
        const disposeSessions = this.sessions.list.subscribe(reconcile);
        reconcile();
        return () => {
          disposeSessions();
          disposeWorkspaces();
        };
      }
      async restoreSelection(workspaces, sessions) {
        const saved = this.selection.getSnapshot();
        if (saved.subagentAddress !== void 0) {
          this.replaceMain(saved.subagentAddress, this.lifetime.signal, `preserve`);
          return;
        }
        const summary = saved.sessionId === void 0 ? void 0 : sessions.byId[saved.sessionId];
        const workspace = summary === void 0 ? void 0 : workspaces.items.find((item) => item.sessionIds.includes(summary.id));
        if (summary !== void 0 && (!summary.blank || workspace === void 0)) {
          this.replaceMain(summary.id, this.lifetime.signal, `preserve`);
          return;
        }
        const navigation = AbortSignal.any([this.ctx.layout.beginNavigation(), this.lifetime.signal]);
        this.restorationNavigation = navigation;
        let sessionId;
        if (summary !== void 0 && workspace !== void 0 && summary.cwd === workspace.path && !workspaces.archivedSessionIds.includes(summary.id)) sessionId = await this.restoreBlank(workspace.workspaceId, summary.id);
        let target = workspace?.workspaceId ?? recentWorkspace(workspaces.items, sessions.byId);
        if (target === void 0 && workspaces.items.length === 0 && sessions.ids.length === 0) {
          const prepared = await this.initializeDefaultWorkspace(navigation);
          if (navigation.aborted) return;
          target = prepared?.workspaceId;
        }
        if (sessionId === void 0 && target !== void 0) sessionId = await this.connectWorkspace(target);
        if (sessionId !== void 0 && !navigation.aborted) this.replaceMain(sessionId, navigation, `preserve`);
      }
      async initializeDefaultWorkspace(signal) {
        try {
          return await this.workspaces.initializeDefault(signal);
        } catch (_error) {
          if (!signal.aborted) this.notify({ kind: `defaultWorkspaceFailed` });
          return;
        }
      }
      clearArchivedCurrent() {
        const current = this.mainReference?.sessionId;
        if (current === void 0 || !this.workspaces.list.getSnapshot().archivedSessionIds.includes(current)) return false;
        this.clearMain();
        return true;
      }
      clearMain() {
        const previous = this.mainReference;
        this.mainReference = void 0;
        this.selection.set({});
        previous?.release();
        this.ctx.layout.selectPanel(null);
      }
      replaceMain(target, signal, panel, beforeOpen) {
        signal.throwIfAborted();
        const reference = this.sessions.retain(target, { source: `mainView` });
        try {
          signal.throwIfAborted();
          beforeOpen?.(reference.sessionId);
          if (signal.aborted) {
            reference.release();
            return;
          }
          const subagentAddress = typeof target === `string` ? this.sessions.subagentAddress(reference.sessionId) : target;
          this.selection.set({ sessionId: reference.sessionId, ...subagentAddress === void 0 ? {} : { subagentAddress } });
        } catch (error) {
          reference.release();
          throw error;
        }
        const previous = this.mainReference;
        this.mainReference = reference;
        previous?.release();
        if (panel === `reveal`) this.ctx.layout.selectPanel(null);
      }
    };
    function sessionCreateErrorOf(error) {
      return error instanceof Error && error.name === `SessionCreateError` ? error : void 0;
    }
    function creationFailureMessage(error) {
      const refused = sessionCreateErrorOf(error);
      if (refused !== void 0) return `${refused.rpcError.code}: ${refused.rpcError.message}`;
      return error instanceof Error ? error.message : String(error);
    }
    function recentWorkspace(workspaces, sessions) {
      let selected;
      let selectedTime = Number.NEGATIVE_INFINITY;
      for (const workspace of workspaces) {
        let latest = Number.NEGATIVE_INFINITY;
        for (const sessionId of workspace.sessionIds) {
          const session = sessions[sessionId];
          if (session !== void 0) latest = Math.max(latest, session.updatedAt);
        }
        if (latest === Number.NEGATIVE_INFINITY) latest = Date.parse(workspace.createdAt);
        if (selected === void 0 || latest > selectedTime) {
          selected = workspace.workspaceId;
          selectedTime = latest;
        }
      }
      return selected;
    }
    function r2(e2) {
      var t2, f2, n2 = ``;
      if (`string` == typeof e2 || `number` == typeof e2) n2 += e2;
      else if (`object` == typeof e2) if (Array.isArray(e2)) {
        var o2 = e2.length;
        for (t2 = 0; t2 < o2; t2++) e2[t2] && (f2 = r2(e2[t2])) && (n2 && (n2 += ` `), n2 += f2);
      } else for (f2 in e2) e2[f2] && (n2 && (n2 += ` `), n2 += f2);
      return n2;
    }
    function clsx() {
      for (var e2, t2, f2 = 0, n2 = ``, o2 = arguments.length; f2 < o2; f2++) (e2 = arguments[f2]) && (t2 = r2(e2)) && (n2 && (n2 += ` `), n2 += t2);
      return n2;
    }
    const css$2 = `.m-OEWW_root{--workspace-toolbar-height:36px;--workspace-toolbar-gap:0px;box-sizing:border-box;flex-direction:column;flex:1;min-height:0;display:flex;position:relative}.m-OEWW_root:not(.m-OEWW_rail){flex:none;max-height:100cqh}.m-OEWW_root:not(.m-OEWW_rail):has(.m-OEWW_searchExpanded){height:100cqh}.m-OEWW_iconButton{border-radius:var(--dsw-radius-sm);cursor:pointer;width:28px;height:28px;color:var(--dsw-alias-label-secondary);background:0 0;border:none;flex:none;justify-content:center;align-items:center;padding:0;display:inline-flex}.m-OEWW_iconButton:focus-visible,.m-OEWW_searchButton:focus-visible,.m-OEWW_clearButton:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px}@media (hover:hover){.m-OEWW_iconButton:hover{background:var(--dsw-alias-interactive-bg-hover)}}.m-OEWW_viewOptionsMenu{min-width:200px}.m-OEWW_sectionHeader{height:var(--workspace-toolbar-height);padding-left:var(--dsh-sidebar-row-padding);margin-bottom:var(--workspace-toolbar-gap);box-sizing:border-box;border-radius:var(--dsw-radius-md);color:var(--dsw-alias-label-tertiary);flex:none;justify-content:flex-end;align-items:center;gap:4px;display:flex;overflow:hidden}.m-OEWW_root:not(.m-OEWW_rail) .m-OEWW_sectionHeader.m-OEWW_searchSpacingMotion{transition:margin-right .18s var(--ds-ease-in-out), padding-inline .18s var(--ds-ease-in-out), gap .18s var(--ds-ease-in-out)}.m-OEWW_root:not(.m-OEWW_rail) .m-OEWW_sectionHeader:not(:has(.m-OEWW_searchExpanded)){margin-right:-4px;padding-right:1px}.m-OEWW_sectionLabel{white-space:nowrap;opacity:1;visibility:visible;min-width:0;max-width:45%;transition:max-width .18s var(--ds-ease-in-out), margin-right .18s var(--ds-ease-in-out), opacity .12s var(--ds-ease-in-out), transform .18s var(--ds-ease-in-out), visibility 0s linear;flex:none;line-height:20px;position:relative;left:-1px;overflow:hidden}.m-OEWW_sectionLabelHidden{opacity:0;visibility:hidden;max-width:0;margin-right:-4px;transition-delay:0s,0s,0s,0s,.18s;transform:translate(-4px)}.m-OEWW_searchSlot{box-sizing:border-box;min-width:0;max-width:28px;transition:max-width .18s var(--ds-ease-in-out), padding-left .18s var(--ds-ease-in-out);flex:1;align-items:center;margin-left:auto;padding-left:0;display:flex}.m-OEWW_searchSlotExpanded{max-width:100%;padding-left:0}.m-OEWW_headerActions{opacity:1;visibility:visible;max-width:60px;transition:max-width .18s var(--ds-ease-in-out), opacity .12s var(--ds-ease-in-out), transform .18s var(--ds-ease-in-out), visibility 0s linear;flex:none;align-items:center;gap:4px;display:flex;overflow:hidden}.m-OEWW_headerActionsHidden{opacity:0;visibility:hidden;pointer-events:none;max-width:0;transition-delay:0s,0s,0s,.18s;transform:translate(4px)}.m-OEWW_search{box-sizing:border-box;border-radius:var(--dsw-radius-sm);cursor:text;width:100%;height:28px;color:var(--dsw-alias-label-secondary);transition:width .18s var(--ds-ease-in-out), padding .18s var(--ds-ease-in-out), border-color .18s var(--ds-ease-in-out), background-color .18s var(--ds-ease-in-out);background:0 0;border:none;flex:none;align-items:center;gap:0;margin:0;padding:0;display:flex;overflow:hidden}.m-OEWW_root:not(.m-OEWW_rail) .m-OEWW_sectionHeader:has(.m-OEWW_searchExpanded){padding-inline:calc(var(--dsh-sidebar-paint-inset) + 1px);gap:0;margin-right:0}.m-OEWW_sectionHeader:has(.m-OEWW_searchExpanded) .m-OEWW_sectionLabelHidden{margin-right:0}.m-OEWW_searchExpanded{border:.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-md);width:100%;height:32px;color:var(--dsw-alias-label-caption);background:0 0;margin-inline:0;padding:0 4px 0 0}.m-OEWW_searchButton{border-radius:var(--dsw-radius-sm);cursor:pointer;width:28px;height:28px;color:inherit;background:0 0;border:none;flex:none;justify-content:center;align-items:center;padding:0;display:inline-flex}.m-OEWW_searchExpanded .m-OEWW_searchButton{width:28px;height:32px}@media (hover:hover){.m-OEWW_searchButton:hover{background:var(--dsw-alias-interactive-bg-hover)}.m-OEWW_searchExpanded .m-OEWW_searchButton:hover{background:0 0}}.m-OEWW_searchInput{opacity:0;pointer-events:none;width:0;min-width:0;color:var(--dsw-alias-label-primary);transition:opacity .12s var(--ds-ease-in-out);background:0 0;border:none;outline:none;flex:1;font-size:13px;line-height:18px}.m-OEWW_searchExpanded .m-OEWW_searchInput{opacity:1;pointer-events:auto;margin-left:-2px}.m-OEWW_searchInput::placeholder{color:var(--dsw-alias-label-tertiary)}.m-OEWW_clearButton{border-radius:var(--dsw-radius-sm);cursor:pointer;width:24px;height:24px;color:var(--dsw-alias-label-secondary);background:0 0;border:none;flex:none;justify-content:center;align-items:center;padding:0;display:inline-flex}@media (hover:hover){.m-OEWW_clearButton:hover{background:var(--dsw-alias-interactive-bg-hover)}}.m-OEWW_rail .m-OEWW_sectionHeader{justify-content:flex-start;gap:0;margin-bottom:12px;padding-left:0}.m-OEWW_rail .m-OEWW_headerActions{max-width:none}.m-OEWW_rail .m-OEWW_iconButton{border-radius:var(--dsw-radius-md);width:36px;height:36px;color:var(--dsw-alias-label-primary)}.m-OEWW_rail .m-OEWW_search{border-radius:var(--dsw-radius-md);background:0 0;border-color:#0000;gap:0;width:36px;height:36px;margin:0 0 12px;padding:0}.m-OEWW_rail .m-OEWW_searchButton{border-radius:var(--dsw-radius-md);width:36px;height:36px;color:var(--dsw-alias-label-primary)}@media (hover:hover){.m-OEWW_rail .m-OEWW_searchButton:hover{background:var(--dsw-alias-interactive-bg-hover)}}.m-OEWW_listArea{flex-direction:column;flex:1;min-height:0;display:flex;overflow:visible}.m-OEWW_root:not(.m-OEWW_rail) .m-OEWW_listArea{margin-left:-4px;margin-right:calc(2px - var(--dsh-sidebar-inline-padding));padding-left:4px;padding-right:calc(var(--dsh-sidebar-inline-padding) - var(--dsh-scrollbar-width) - 2px);scrollbar-gutter:stable;display:block;overflow:hidden auto}@container scroll-state(scrollable:bottom){.m-OEWW_root:not(.m-OEWW_rail) .m-OEWW_listArea{overflow-y:hidden}}.m-OEWW_treeBody{flex-direction:column;flex:1;min-height:0;display:flex;position:relative}.m-OEWW_wide{animation:m-OEWW_wide-in .2s var(--ds-ease-in-out)}@keyframes m-OEWW_wide-in{0%{opacity:0}}.m-OEWW_list{flex:1;min-height:0;padding-bottom:16px;overflow:visible}.m-OEWW_flatList>*+*,.m-OEWW_searchTree>[role=treeitem]+[role=treeitem],.m-OEWW_groupSection>*+*{margin-top:2px}.m-OEWW_searchStatus{color:var(--dsw-alias-label-tertiary);padding:10px 12px;font-size:12px;line-height:18px}.m-OEWW_skeletonRow{align-items:flex-start;gap:var(--dsh-sidebar-label-gap);box-sizing:border-box;min-height:48px;padding:6px var(--dsh-sidebar-row-padding) 7px;display:flex}.m-OEWW_skeletonDot{corner-shape:round;border-radius:50%;flex:none;width:16px;height:16px}.m-OEWW_skeletonBars{flex-direction:column;flex:1;gap:6px;min-width:0;display:flex}.m-OEWW_skeletonDot,.m-OEWW_skeletonBar{background:var(--dsw-alias-bg-skeleton);animation:2s cubic-bezier(.36,0,.64,1) infinite m-OEWW_search-skeleton}.m-OEWW_skeletonBar{border-radius:var(--dsw-radius-xs);width:65%;height:16px}.m-OEWW_skeletonBarWide{width:90%;height:13px}@keyframes m-OEWW_search-skeleton{0%{opacity:1}40%{opacity:.6}80%,to{opacity:1}}.m-OEWW_groupSection{position:relative}.m-OEWW_groupSection+.m-OEWW_groupSection{margin-top:4px}.m-OEWW_listTopDropIndicator,.m-OEWW_workspaceDropBefore:before,.m-OEWW_workspaceDropAfter:after{content:"";z-index:1;background:linear-gradient(55deg, transparent calc(50% - 1px), var(--dsw-alias-state-business-primary) calc(50% - 1px) calc(50% + 1px), transparent calc(50% + 1px)) 0 0 / 5px 7px no-repeat, linear-gradient(125deg, transparent calc(50% - 1px), var(--dsw-alias-state-business-primary) calc(50% - 1px) calc(50% + 1px), transparent calc(50% + 1px)) 0 5px / 5px 7px no-repeat, linear-gradient(var(--dsw-alias-state-business-primary) 0 0) 4px 5px / calc(100% - 4px) 2px no-repeat;pointer-events:none;height:12px;position:absolute;left:0;right:0}.m-OEWW_listTopDropIndicator{top:-8px}.m-OEWW_listTopDropActive>.m-OEWW_workspaceDropBefore:first-child:before{display:none}.m-OEWW_workspaceDropBefore:before{top:-8px}.m-OEWW_workspaceDropAfter:after{bottom:-8px}.m-OEWW_sessionOverflowButton{border-radius:var(--dsw-radius-sm);width:100%;height:28px;padding:0 var(--dsh-sidebar-row-padding) 0 calc(var(--dsh-sidebar-row-padding) + 16px + var(--dsh-sidebar-label-gap) + var(--dsh-workspace-indent,0px));cursor:pointer;text-align:left;color:var(--dsw-alias-label-tertiary);background:0 0;border:none;font-size:12px}.m-OEWW_groupSection>.m-OEWW_sessionOverflowButton{margin-top:0}@media (hover:hover){.m-OEWW_sessionOverflowButton:hover{color:var(--dsw-alias-label-secondary);background:0 0}}.m-OEWW_empty{color:var(--dsw-alias-label-tertiary);padding:16px 12px;font-size:13px}.m-OEWW_emptyState{color:var(--dsw-alias-label-tertiary);flex-direction:column;align-items:center;gap:8px;margin-top:80px;padding:0 12px;font-size:13px;line-height:20px;display:flex}.m-OEWW_emptyState>svg{color:var(--dsw-alias-label-caption);margin-bottom:4px}.m-OEWW_emptyAction{cursor:pointer;color:var(--dsw-alias-link);background:0 0;border:none;padding:0;font-size:13px;line-height:20px}.m-OEWW_renameInput{box-sizing:border-box;border:.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-lg);width:100%;height:44px;color:var(--dsw-alias-label-primary);background:0 0;outline:none;padding:7px 14px;font-size:14px;font-weight:400;line-height:22px}.m-OEWW_renameInput:disabled{color:var(--dsw-alias-label-dimmed)}.m-OEWW_renameError{color:var(--dsw-alias-state-error-primary);margin-top:8px;font-size:12px;line-height:18px}.m-OEWW_deleteAction:not(:disabled){color:var(--dsw-alias-state-error-primary)}.m-OEWW_deleteStatus{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}.m-OEWW_archiveActivity{color:var(--dsw-alias-label-primary);margin:0 0 8px;padding-left:18px;font-size:13px;line-height:20px}.m-OEWW_archiveActivity li{overflow-wrap:anywhere}@media (pointer:coarse){.m-OEWW_searchInput,.m-OEWW_renameInput{font-size:16px}}@media (prefers-reduced-motion:reduce){.m-OEWW_wide,.m-OEWW_skeletonDot,.m-OEWW_skeletonBar{animation:none}.m-OEWW_root:not(.m-OEWW_rail) .m-OEWW_sectionHeader.m-OEWW_searchSpacingMotion,.m-OEWW_search,.m-OEWW_sectionLabel,.m-OEWW_searchSlot,.m-OEWW_searchInput,.m-OEWW_headerActions{transition:none}}`;
    const tagId$2 = `@k99k5/dsh-suggest-card/WorkspaceBrowser.module.css`;
    if (typeof document !== `undefined` && document.querySelector(`style[data-plugin-css=` + JSON.stringify(tagId$2) + `]`) === null) {
      const tag = document.createElement(`style`);
      tag.dataset.plugin = `@k99k5/dsh-suggest-card`;
      tag.dataset.pluginCss = tagId$2;
      tag.textContent = css$2;
      document.head.appendChild(tag);
    }
    var WorkspaceBrowser_module_css_default = { "archiveActivity": `m-OEWW_archiveActivity`, "clearButton": `m-OEWW_clearButton`, "deleteAction": `m-OEWW_deleteAction`, "deleteStatus": `m-OEWW_deleteStatus`, "empty": `m-OEWW_empty`, "emptyAction": `m-OEWW_emptyAction`, "emptyState": `m-OEWW_emptyState`, "flatList": `m-OEWW_flatList`, "groupSection": `m-OEWW_groupSection`, "headerActions": `m-OEWW_headerActions`, "headerActionsHidden": `m-OEWW_headerActionsHidden`, "iconButton": `m-OEWW_iconButton`, "list": `m-OEWW_list`, "listArea": `m-OEWW_listArea`, "listTopDropActive": `m-OEWW_listTopDropActive`, "listTopDropIndicator": `m-OEWW_listTopDropIndicator`, "rail": `m-OEWW_rail`, "renameError": `m-OEWW_renameError`, "renameInput": `m-OEWW_renameInput`, "root": `m-OEWW_root`, "search": `m-OEWW_search`, "search-skeleton": `m-OEWW_search-skeleton`, "searchButton": `m-OEWW_searchButton`, "searchExpanded": `m-OEWW_searchExpanded`, "searchInput": `m-OEWW_searchInput`, "searchSlot": `m-OEWW_searchSlot`, "searchSlotExpanded": `m-OEWW_searchSlotExpanded`, "searchSpacingMotion": `m-OEWW_searchSpacingMotion`, "searchStatus": `m-OEWW_searchStatus`, "searchTree": `m-OEWW_searchTree`, "sectionHeader": `m-OEWW_sectionHeader`, "sectionLabel": `m-OEWW_sectionLabel`, "sectionLabelHidden": `m-OEWW_sectionLabelHidden`, "sessionOverflowButton": `m-OEWW_sessionOverflowButton`, "skeletonBar": `m-OEWW_skeletonBar`, "skeletonBarWide": `m-OEWW_skeletonBarWide`, "skeletonBars": `m-OEWW_skeletonBars`, "skeletonDot": `m-OEWW_skeletonDot`, "skeletonRow": `m-OEWW_skeletonRow`, "treeBody": `m-OEWW_treeBody`, "viewOptionsMenu": `m-OEWW_viewOptionsMenu`, "wide": `m-OEWW_wide`, "wide-in": `m-OEWW_wide-in`, "workspaceDropAfter": `m-OEWW_workspaceDropAfter`, "workspaceDropBefore": `m-OEWW_workspaceDropBefore` };
    function WorkspaceDialogs({ request, workspaces, renameWorkspace, deleteWorkspace, settleWorkspaceAction, t: t2 }) {
      const composingRef = (0, react.useRef)(false);
      const renameTarget = request.action === `rename` ? request : null;
      const [renameDraft, setRenameDraft] = (0, react.useState)(request.displayTitle);
      const [renaming, setRenaming] = (0, react.useState)(false);
      const [renameError, setRenameError] = (0, react.useState)(null);
      const renameTrimmed = renameDraft.trim();
      const renameDuplicate = renameTarget !== null && renameTrimmed !== `` && workspaces.some((w2) => w2.workspaceId !== renameTarget.workspaceId && w2.title === renameTrimmed);
      const renameBlocked = renaming || renameTrimmed === `` || renameTarget === null || renameTrimmed === renameTarget.storedTitle || renameDuplicate;
      const closeRename = () => {
        if (renaming) return;
        settleWorkspaceAction();
        setRenameError(null);
      };
      const confirmRename = () => {
        if (renameBlocked) return;
        setRenaming(true);
        setRenameError(null);
        renameWorkspace(renameTarget.workspaceId, renameTrimmed).then(() => {
          setRenaming(false);
          settleWorkspaceAction();
        }).catch((reason) => {
          setRenaming(false);
          setRenameError(reason instanceof Error ? reason.message : String(reason));
        });
      };
      const deleteTarget = request.action === `delete` ? request : null;
      const [deleting, setDeleting] = (0, react.useState)(false);
      const [deleteCommittedId, setDeleteCommittedId] = (0, react.useState)(null);
      const [deleteError, setDeleteError] = (0, react.useState)(null);
      (0, react.useEffect)(() => {
        if (deleteCommittedId === null || workspaces.some((workspace) => workspace.workspaceId === deleteCommittedId)) return;
        setDeleting(false);
        setDeleteCommittedId(null);
        settleWorkspaceAction();
      }, [deleteCommittedId, workspaces, settleWorkspaceAction]);
      const closeDelete = () => {
        if (deleting) return;
        settleWorkspaceAction();
        setDeleteError(null);
      };
      const confirmDelete = () => {
        if (deleting || deleteTarget === null) return;
        setDeleting(true);
        setDeleteCommittedId(null);
        setDeleteError(null);
        deleteWorkspace(deleteTarget.workspaceId).then(() => {
          setDeleteCommittedId(deleteTarget.workspaceId);
        }).catch((reason) => {
          setDeleting(false);
          setDeleteError(reason instanceof Error ? reason.message : String(reason));
        });
      };
      return (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [(0, react_jsx_runtime.jsxs)(_deepseek_ai_dsh_client_ui_primitives.Modal, { open: renameTarget !== null, onClose: closeRename, closeLabel: t2(`close`), title: t2(`rename.workspace.title`), footer: (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [(0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Button, { variant: `outline`, disabled: renaming, onClick: closeRename, children: t2(`cancel`) }), (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Button, { variant: `primary`, disabled: renameBlocked, onClick: confirmRename, children: t2(`rename`) })] }), children: [(0, react_jsx_runtime.jsx)(`input`, { className: WorkspaceBrowser_module_css_default.renameInput, value: renameDraft, "aria-label": t2(`field.workspaceName`), "data-modal-autofocus": true, disabled: renaming, onFocus: (e2) => {
        e2.target.select();
      }, onChange: (e2) => {
        setRenameDraft(e2.target.value);
        setRenameError(null);
      }, onCompositionStart: () => {
        composingRef.current = true;
      }, onCompositionEnd: () => {
        composingRef.current = false;
      }, onKeyDown: (e2) => {
        if (e2.key === `Enter` && !composingRef.current) {
          e2.preventDefault();
          confirmRename();
        }
      } }), renameDuplicate && (0, react_jsx_runtime.jsx)(`div`, { className: WorkspaceBrowser_module_css_default.renameError, role: `alert`, children: t2(`conflict.named`, { name: renameTrimmed }) }), renameError !== null && (0, react_jsx_runtime.jsx)(`div`, { className: WorkspaceBrowser_module_css_default.renameError, role: `alert`, children: renameError })] }), (0, react_jsx_runtime.jsxs)(_deepseek_ai_dsh_client_ui_primitives.Modal, { open: deleteTarget !== null, onClose: closeDelete, closeLabel: t2(`close`), title: t2(`delete.workspace`), ...deleteTarget === null ? {} : { description: t2(`delete.desc`, { name: deleteTarget.displayTitle }) }, footer: (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [(0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Button, { variant: `outline`, disabled: deleting, onClick: closeDelete, children: t2(`cancel`) }), (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Button, { variant: `outline`, className: WorkspaceBrowser_module_css_default.deleteAction, disabled: deleting, onClick: confirmDelete, children: t2(`delete.workspace`) })] }), children: [deleting && (0, react_jsx_runtime.jsx)(`div`, { className: WorkspaceBrowser_module_css_default.deleteStatus, role: `status`, children: t2(`delete.pending`) }), deleteError !== null && (0, react_jsx_runtime.jsx)(`div`, { className: WorkspaceBrowser_module_css_default.renameError, role: `alert`, children: deleteError })] })] });
    }
    const DEFAULT_WORKSPACE_DIRECTORY = `default-workspace`;
    function workspaceDisplayTitle(title, localizedDefault) {
      return title === `default-workspace` ? localizedDefault : title;
    }
    const css$1 = `._2tPDOa_projectRow,._2tPDOa_sessionRow{align-items:center;gap:var(--dsh-sidebar-label-gap);border-radius:var(--dsw-radius-md);border-inline:var(--dsh-sidebar-paint-inset) solid transparent;box-sizing:border-box;padding:0 8px;cursor:pointer;-webkit-user-select:none;user-select:none;color:var(--dsw-alias-label-primary);background-clip:padding-box;padding-inline-start:calc(var(--dsh-sidebar-row-padding) - var(--dsh-sidebar-paint-inset) + var(--dsh-workspace-indent,0px));display:flex}@media (hover:hover){._2tPDOa_projectRow:hover{background-color:var(--dsw-alias-interactive-bg-hover)}}._2tPDOa_sessionRow._2tPDOa_selected{background-color:var(--dsw-alias-interactive-bg-hover)}._2tPDOa_dragPreview{background:var(--dsw-specific-sidebar-fill)}._2tPDOa_searchResultRow{box-sizing:border-box;border-radius:var(--dsw-radius-lg);width:100%;min-height:48px;padding:4px calc(var(--dsh-sidebar-row-padding) - var(--dsh-sidebar-paint-inset));border:none;border-inline:var(--dsh-sidebar-paint-inset) solid transparent;cursor:pointer;text-align:left;color:var(--dsw-alias-label-primary);background:padding-box padding-box;flex-direction:column;align-items:stretch;display:flex}@media (hover:hover){._2tPDOa_searchResultRow:hover{background-color:var(--dsw-alias-interactive-bg-hover)}}._2tPDOa_searchResultRow._2tPDOa_selected{background-color:var(--dsw-alias-interactive-bg-hover)}._2tPDOa_searchResultHeading{align-items:center;min-width:0;display:flex}._2tPDOa_searchResultTitle{min-width:0;margin:0 var(--dsh-sidebar-label-gap);text-overflow:ellipsis;white-space:nowrap;flex:0 auto;font-size:14px;line-height:20px;overflow:hidden}._2tPDOa_searchResultMeta{min-width:0;margin-left:calc(16px + var(--dsh-sidebar-label-gap));align-items:center;gap:6px;display:flex}._2tPDOa_searchResultWorkspace,._2tPDOa_searchResultSnippet{text-overflow:ellipsis;white-space:nowrap;font-size:12px;line-height:17px;overflow:hidden}._2tPDOa_searchResultWorkspace{max-width:40%;color:var(--dsw-alias-label-tertiary);flex:none}._2tPDOa_searchResultWorkspace:only-child{max-width:100%}._2tPDOa_searchResultSnippet{min-width:0;color:var(--dsw-alias-label-secondary);flex:1}._2tPDOa_projectRow{box-sizing:border-box;align-items:center;height:32px}._2tPDOa_projectRow ._2tPDOa_rowActions{height:20px}._2tPDOa_sessionRow{gap:0;height:32px}._2tPDOa_sessionRow ._2tPDOa_title{margin:0 6px 0 var(--dsh-sidebar-label-gap)}._2tPDOa_slot{width:16px;height:20px;color:var(--dsw-alias-label-tertiary);flex:none;justify-content:center;align-items:center;display:inline-flex}._2tPDOa_visuallyHidden{clip:rect(0 0 0 0);white-space:nowrap;width:1px;height:1px;position:absolute;overflow:hidden}._2tPDOa_folderActive{color:var(--dsw-alias-state-business-primary)}._2tPDOa_projectRow ._2tPDOa_chevron{display:none}@media (hover:hover){._2tPDOa_projectRow:hover ._2tPDOa_chevron{display:inline-flex}._2tPDOa_projectRow:hover ._2tPDOa_folder{display:none}}._2tPDOa_arrow{transition:transform .15s var(--ds-ease-in-out)}._2tPDOa_arrowOpen{transform:rotate(90deg)}._2tPDOa_projectText{flex-direction:column;flex:1;gap:2px;min-width:0;display:flex}._2tPDOa_title{text-overflow:ellipsis;white-space:nowrap;min-width:0;font-size:14px;line-height:20px;overflow:hidden}._2tPDOa_renameInput{border:.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-button-elevated-fill);min-width:0;color:inherit;outline:none;padding:0 2px;font-size:14px;line-height:20px}._2tPDOa_sessionRow ._2tPDOa_title{flex:1}._2tPDOa_sessionRow ._2tPDOa_title[data-scrolled]{mask-image:linear-gradient(90deg,#0000,#000 12px)}._2tPDOa_sessionRow ._2tPDOa_title[data-clipped]{mask-image:linear-gradient(270deg,#0000,#000 12px)}._2tPDOa_sessionRow ._2tPDOa_title[data-scrolled][data-clipped]{mask-image:linear-gradient(90deg,#0000,#000 12px calc(100% - 12px),#0000)}._2tPDOa_meta{text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:20px;overflow:hidden}._2tPDOa_time{color:var(--dsw-alias-label-tertiary);flex:none;margin-inline-end:-1px;font-size:10px;line-height:16px}._2tPDOa_pinIndicator{width:16px;height:20px;color:var(--dsw-alias-label-caption);flex:none;justify-content:center;align-items:center;margin-left:6px;display:inline-flex}._2tPDOa_sessionRow._2tPDOa_archived ._2tPDOa_title,._2tPDOa_searchResultRow._2tPDOa_archived ._2tPDOa_searchResultTitle,._2tPDOa_searchResultRow._2tPDOa_archived ._2tPDOa_searchResultWorkspace,._2tPDOa_searchResultRow._2tPDOa_archived ._2tPDOa_searchResultSnippet{color:var(--dsw-alias-label-caption)}._2tPDOa_dot{flex:none}._2tPDOa_rowActions{flex:none;align-items:center;gap:13px;display:none}@media (hover:hover){._2tPDOa_projectRow:hover ._2tPDOa_rowActions,._2tPDOa_searchResultRow:hover ._2tPDOa_rowActions{display:inline-flex}}._2tPDOa_projectRow._2tPDOa_menuOpen ._2tPDOa_rowActions{display:inline-flex}._2tPDOa_rowQuickActions{display:contents}._2tPDOa_searchResultHeading ._2tPDOa_rowActions{margin-left:auto}._2tPDOa_rowResting{color:var(--dsw-alias-label-tertiary);flex:none;align-items:center;gap:6px;display:inline-flex}._2tPDOa_rowResting ._2tPDOa_pinIndicator{margin-left:0}@media (hover:hover){._2tPDOa_sessionRow:hover{background-color:var(--dsw-alias-interactive-bg-hover)}._2tPDOa_sessionRow:hover ._2tPDOa_rowActions,._2tPDOa_sessionRow._2tPDOa_menuOpen ._2tPDOa_rowActions,html[data-input-modality=keyboard] ._2tPDOa_sessionRow:focus-within ._2tPDOa_rowActions{display:inline-flex}._2tPDOa_sessionRow:not([data-subagent],[data-task-child]):hover ._2tPDOa_rowResting,._2tPDOa_sessionRow[data-task-child]:hover ._2tPDOa_rowResting,._2tPDOa_sessionRow._2tPDOa_menuOpen ._2tPDOa_rowResting,html[data-input-modality=keyboard] ._2tPDOa_sessionRow:not([data-subagent]):focus-within ._2tPDOa_rowResting,html[data-input-modality=keyboard] ._2tPDOa_sessionRow[data-task-child]:focus-within ._2tPDOa_rowResting{display:none}._2tPDOa_sessionRow:hover ._2tPDOa_title,._2tPDOa_sessionRow._2tPDOa_menuOpen ._2tPDOa_title{text-overflow:clip}}@media (hover:none){._2tPDOa_projectRow ._2tPDOa_rowActions,._2tPDOa_searchResultRow ._2tPDOa_rowActions,._2tPDOa_sessionRow ._2tPDOa_rowActions{display:inline-flex}._2tPDOa_sessionRow ._2tPDOa_timestamp,._2tPDOa_sessionRow:has(._2tPDOa_pinnedAction) ._2tPDOa_pinIndicator,._2tPDOa_sessionRow ._2tPDOa_rowQuickActions>[data-slot]>:not(._2tPDOa_pinnedAction),._2tPDOa_projectRow[aria-expanded=false] ._2tPDOa_rowActions{display:none}._2tPDOa_sessionRow ._2tPDOa_pinnedAction{order:-1}}._2tPDOa_projectRow._2tPDOa_menuOpen,._2tPDOa_sessionRow._2tPDOa_menuOpen{background-color:var(--dsw-alias-interactive-bg-hover)}._2tPDOa_sessionRow._2tPDOa_dropBefore,._2tPDOa_sessionRow._2tPDOa_dropAfter{position:relative}._2tPDOa_sessionRow._2tPDOa_dropBefore:before,._2tPDOa_sessionRow._2tPDOa_dropAfter:after{content:"";z-index:1;left:calc(-1 * var(--dsh-sidebar-paint-inset));right:calc(4px - var(--dsh-sidebar-paint-inset));background:linear-gradient(55deg, transparent calc(50% - 1px), var(--dsw-alias-state-business-primary) calc(50% - 1px) calc(50% + 1px), transparent calc(50% + 1px)) 0 0 / 5px 7px no-repeat, linear-gradient(125deg, transparent calc(50% - 1px), var(--dsw-alias-state-business-primary) calc(50% - 1px) calc(50% + 1px), transparent calc(50% + 1px)) 0 5px / 5px 7px no-repeat, linear-gradient(var(--dsw-alias-state-business-primary) 0 0) 4px 5px / calc(100% - 4px) 2px no-repeat;pointer-events:none;height:12px;position:absolute}._2tPDOa_sessionRow._2tPDOa_dropBefore:before{top:-7px}._2tPDOa_sessionRow._2tPDOa_dropAfter:after{bottom:-7px}._2tPDOa_hoverContent{flex-direction:column;gap:8px;display:flex}._2tPDOa_hoverTitle{color:var(--dsw-alias-hovercard-label-primary);overflow-wrap:break-word;font-size:14px;line-height:20px}._2tPDOa_hoverPath{color:var(--dsw-alias-hovercard-label-secondary);word-break:break-all;font-size:12px;line-height:16px}._2tPDOa_hoverTime{color:var(--dsw-alias-hovercard-label-secondary);font-size:12px;line-height:16px}._2tPDOa_hoverStatus{color:var(--dsw-alias-hovercard-label-tertiary);align-items:center;gap:8px;font-size:12px;line-height:20px;display:flex}._2tPDOa_hoverArchived svg{flex-shrink:0;margin:0 -4px}._2tPDOa_iconButton{border-radius:var(--dsw-radius-xs);cursor:pointer;width:24px;height:24px;color:var(--dsw-alias-label-tertiary);background:0 0;border:none;flex:none;justify-content:center;align-items:center;margin:-4px;padding:0;display:inline-flex}._2tPDOa_sessionRow:has(>._2tPDOa_childToggle) ._2tPDOa_title{flex:0 auto}._2tPDOa_sessionRow ._2tPDOa_childToggle{margin:0;margin-inline-end:auto}._2tPDOa_iconButton:focus-visible{outline-offset:-2px}@media (hover:hover){._2tPDOa_iconButton:hover{color:var(--dsw-alias-label-primary)}}._2tPDOa_chevron{color:var(--dsw-alias-label-caption)}@media (prefers-reduced-motion:reduce){._2tPDOa_arrow{transition:none;animation:none}}`;
    const tagId$1 = `@k99k5/dsh-suggest-card/Rows.module.css`;
    if (typeof document !== `undefined` && document.querySelector(`style[data-plugin-css=` + JSON.stringify(tagId$1) + `]`) === null) {
      const tag = document.createElement(`style`);
      tag.dataset.plugin = `@k99k5/dsh-suggest-card`;
      tag.dataset.pluginCss = tagId$1;
      tag.textContent = css$1;
      document.head.appendChild(tag);
    }
    var Rows_module_css_default = { "archived": `_2tPDOa_archived`, "arrow": `_2tPDOa_arrow`, "arrowOpen": `_2tPDOa_arrowOpen`, "chevron": `_2tPDOa_chevron`, "childToggle": `_2tPDOa_childToggle`, "dot": `_2tPDOa_dot`, "dragPreview": `_2tPDOa_dragPreview`, "dropAfter": `_2tPDOa_dropAfter`, "dropBefore": `_2tPDOa_dropBefore`, "folder": `_2tPDOa_folder`, "folderActive": `_2tPDOa_folderActive`, "hoverArchived": `_2tPDOa_hoverArchived`, "hoverContent": `_2tPDOa_hoverContent`, "hoverPath": `_2tPDOa_hoverPath`, "hoverStatus": `_2tPDOa_hoverStatus`, "hoverTime": `_2tPDOa_hoverTime`, "hoverTitle": `_2tPDOa_hoverTitle`, "iconButton": `_2tPDOa_iconButton`, "menuOpen": `_2tPDOa_menuOpen`, "meta": `_2tPDOa_meta`, "pinIndicator": `_2tPDOa_pinIndicator`, "pinnedAction": `_2tPDOa_pinnedAction`, "projectRow": `_2tPDOa_projectRow`, "projectText": `_2tPDOa_projectText`, "renameInput": `_2tPDOa_renameInput`, "rowActions": `_2tPDOa_rowActions`, "rowQuickActions": `_2tPDOa_rowQuickActions`, "rowResting": `_2tPDOa_rowResting`, "searchResultHeading": `_2tPDOa_searchResultHeading`, "searchResultMeta": `_2tPDOa_searchResultMeta`, "searchResultRow": `_2tPDOa_searchResultRow`, "searchResultSnippet": `_2tPDOa_searchResultSnippet`, "searchResultTitle": `_2tPDOa_searchResultTitle`, "searchResultWorkspace": `_2tPDOa_searchResultWorkspace`, "selected": `_2tPDOa_selected`, "sessionRow": `_2tPDOa_sessionRow`, "slot": `_2tPDOa_slot`, "time": `_2tPDOa_time`, "timestamp": `_2tPDOa_timestamp`, "title": `_2tPDOa_title`, "visuallyHidden": `_2tPDOa_visuallyHidden` };
    const DRAG_PREVIEW_PROPERTIES = [`--dsh-sidebar-row-padding`, `--dsh-sidebar-label-gap`, `--dsh-sidebar-paint-inset`];
    function displayTitle(node, t2) {
      return node.blank ? t2(`session.new`) : node.title || t2(`session.untitled`);
    }
    const MIN_TITLE_REVEAL_PX = 8;
    const TITLE_MARQUEE_PX_PER_MS = 0.03;
    function placeTitle(title, left, range) {
      if (typeof title.scrollTo === `function`) title.scrollTo({ left, behavior: `instant` });
      else title.scrollLeft = left;
      if (left > 0) title.dataset.scrolled = ``;
      else delete title.dataset.scrolled;
      if (left < range) title.dataset.clipped = ``;
      else delete title.dataset.clipped;
    }
    function restTitle(title) {
      if (typeof title.scrollTo === `function`) title.scrollTo({ left: 0, behavior: `instant` });
      else title.scrollLeft = 0;
      delete title.dataset.scrolled;
      delete title.dataset.clipped;
    }
    function useTitleMarquee(title) {
      const frame = (0, react.useRef)(0);
      const revealing = (0, react.useRef)(false);
      (0, react.useEffect)(() => () => {
        cancelAnimationFrame(frame.current);
      }, []);
      return (0, react.useMemo)(() => ({ enter: (event) => {
        if (event?.pointerType === `touch`) return;
        if (title.current === null) return;
        if (revealing.current) return;
        revealing.current = true;
        const element = title.current;
        const range = element.scrollWidth - element.clientWidth;
        if (range <= MIN_TITLE_REVEAL_PX) return;
        if (window.matchMedia(`(prefers-reduced-motion: reduce)`).matches) {
          placeTitle(element, range, range);
          return;
        }
        cancelAnimationFrame(frame.current);
        let previous;
        let position = 0;
        const step = (now) => {
          position += previous === void 0 ? 0 : (now - previous) * TITLE_MARQUEE_PX_PER_MS;
          previous = now;
          placeTitle(element, Math.min(position, range), range);
          if (position < range) frame.current = requestAnimationFrame(step);
        };
        frame.current = requestAnimationFrame(step);
      }, leave: () => {
        revealing.current = false;
        cancelAnimationFrame(frame.current);
        if (title.current === null) return;
        restTitle(title.current);
      } }), [title]);
    }
    function timeLabel(updatedAt, now, t2) {
      const { unit, n: n2 } = (0, _deepseek_ai_dsh_client_ui_primitives.relativeTime)(updatedAt, now);
      return unit === `now` ? t2(`time.now`) : t2(`time.${unit}`, { n: n2 });
    }
    function hoverTimeLabel(updatedAt, now, t2) {
      const { unit, n: n2 } = (0, _deepseek_ai_dsh_client_ui_primitives.relativeTime)(updatedAt, now);
      return unit === `now` ? t2(`time.now`) : t2(`time.ago`, { t: t2(`time.${unit}`, { n: n2 }) });
    }
    function createdLabel(createdAt, t2) {
      const d2 = new Date(createdAt);
      const pad2 = (v2) => String(v2).padStart(2, `0`);
      return t2(`hover.created`, { time: `${t2(`date.ymd`, { y: d2.getFullYear(), m: d2.getMonth() + 1, d: d2.getDate() })} ${pad2(d2.getHours())}:${pad2(d2.getMinutes())}` });
    }
    function WorkspaceHoverContent({ label, cwd, createdAt, t: t2 }) {
      return (0, react_jsx_runtime.jsxs)(`div`, { className: Rows_module_css_default.hoverContent, children: [(0, react_jsx_runtime.jsx)(`div`, { className: Rows_module_css_default.hoverTitle, children: label }), (0, react_jsx_runtime.jsx)(`div`, { className: Rows_module_css_default.hoverPath, children: cwd }), (0, react_jsx_runtime.jsx)(`div`, { className: Rows_module_css_default.hoverTime, children: createdLabel(createdAt, t2) })] });
    }
    function rowHalf(e2) {
      const rect = e2.currentTarget.getBoundingClientRect();
      return e2.clientY < rect.top + rect.height / 2 ? `before` : `after`;
    }
    function ProjectRowItem(props) {
      const workspaceId = props.group.workspaceId;
      return workspaceId === void 0 ? (0, react_jsx_runtime.jsx)(UngroupedProjectRow, { ...props }) : (0, react_jsx_runtime.jsx)(WorkspaceProjectRow, { ...props, workspaceId });
    }
    function UngroupedProjectRow(props) {
      return (0, react_jsx_runtime.jsx)(ProjectRow, { ...props, actions: { reorder: false } });
    }
    function WorkspaceProjectRow({ workspaceId, ...props }) {
      const { useWorkspaceAccess } = props;
      const actions = { create: useWorkspaceAccess(workspaceId, `session/create`) ? () => {
        props.onCreate(workspaceId);
      } : void 0, reorder: useWorkspaceAccess(workspaceId, `workspace/insertBefore`) };
      return (0, react_jsx_runtime.jsx)(ProjectRow, { ...props, actions });
    }
    function ProjectRow({ group, containsCurrentDescendant = false, onToggle, drag: offeredDrag, home, newShortcut, t: t2, actions, renderFactorySlot, useContextMenuTarget, useContextMenu }) {
      const { getTriggerProps } = useContextMenu();
      const drag = actions.reorder ? offeredDrag : void 0;
      const create = actions.create;
      const row = group;
      const label = row.workspaceId === void 0 ? t2(`group.ungrouped`) : row.label;
      const active = containsCurrentDescendant || group.expanded && group.containsCurrent;
      const menuOpen = useContextMenuTarget((target) => target?.kind === `workspace` && target.value.workspaceId === row.workspaceId);
      const dragPreview = (0, _deepseek_ai_dsh_client_ui_primitives.useRowDragPreview)(Rows_module_css_default.dragPreview, DRAG_PREVIEW_PROPERTIES);
      const workspaceMenuTarget = row.workspaceId !== void 0 && row.cwd !== void 0 ? { workspaceId: row.workspaceId, path: row.cwd } : void 0;
      const ownRow = (0, react_jsx_runtime.jsxs)(`div`, { className: clsx(Rows_module_css_default.projectRow, menuOpen && Rows_module_css_default.menuOpen), "data-row-key": `workspace:${group.key}`, role: `treeitem`, "aria-expanded": row.expanded, onClick: onToggle, ...getTriggerProps(workspaceMenuTarget === void 0 ? void 0 : { kind: `workspace`, value: { ...workspaceMenuTarget, displayTitle: label } }), draggable: drag !== void 0, onDragStart: drag === void 0 ? void 0 : (e2) => {
        e2.dataTransfer.effectAllowed = `move`;
        e2.dataTransfer.setData(`text/plain`, row.key);
        drag.start();
        dragPreview.start(e2);
      }, onDragEnd: () => {
        if (dragPreview.clear()) drag?.end();
      }, children: [(0, react_jsx_runtime.jsx)(`span`, { className: clsx(Rows_module_css_default.slot, Rows_module_css_default.folder, active && Rows_module_css_default.folderActive), children: row.expanded ? (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconFolderOpenRegular, {}) : (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconFolderCloseRegular, {}) }), (0, react_jsx_runtime.jsx)(`span`, { className: clsx(Rows_module_css_default.slot, Rows_module_css_default.chevron), children: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconTriangleRightFillRegular, { className: clsx(Rows_module_css_default.arrow, row.expanded && Rows_module_css_default.arrowOpen) }) }), (0, react_jsx_runtime.jsx)(`span`, { className: Rows_module_css_default.projectText, children: (0, react_jsx_runtime.jsx)(`span`, { className: Rows_module_css_default.title, children: label }) }), (0, react_jsx_runtime.jsxs)(`span`, { className: Rows_module_css_default.rowActions, children: [workspaceMenuTarget !== void 0 && renderFactorySlot(`contextMenu.button`, { target: { kind: `workspace`, value: { ...workspaceMenuTarget, displayTitle: label } }, label: t2(`actions.workspace.aria`, { name: label }), ...react.version.startsWith("18.") ? { className: Rows_module_css_default.iconButton } : { size: "row" } }), create !== void 0 && (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Tooltip, { label: t2(`actions.newSession`), shortcutKeys: newShortcut?.keys, side: `bottom`, align: `end`, delayMs: 500, portal: true, children: (0, react_jsx_runtime.jsx)(`button`, { type: `button`, className: Rows_module_css_default.iconButton, "aria-keyshortcuts": newShortcut?.aria, "aria-label": t2(`actions.newSession.aria`, { name: label }), onClick: (e2) => {
        e2.stopPropagation();
        create();
      }, children: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconNewChatOutlineRegular, { size: 14 }) }) })] })] });
      if (row.createdAt === void 0) return ownRow;
      return (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.HoverCard, { anchor: ownRow, content: (0, react_jsx_runtime.jsx)(WorkspaceHoverContent, { label: row.label, cwd: row.cwd === void 0 ? void 0 : abbreviateHomePath(row.cwd, home), createdAt: row.createdAt, t: t2 }), openDelayMs: 800, grouped: true, disabled: menuOpen, copyText: row.cwd, copyLabel: t2(`copy`), copiedLabel: t2(`hover.copied`) });
    }
    function assertNever(value) {
      throw new Error(`unknown pending interaction: ${String(value)}`);
    }
    function sessionStatuses(node, t2) {
      const subagents = node.runningSubagentCount === 0 ? void 0 : { state: `ongoing`, label: t2(node.runningSubagentCount === 1 ? `status.subagentsRunning.one` : `status.subagentsRunning.other`, { n: node.runningSubagentCount }) };
      let pending;
      switch (node.pendingInteraction) {
        case `approval`:
          pending = { state: `warning`, label: t2(`status.waitingApproval`), trailingLabel: t2(`status.compact.approval`) };
          break;
        case `plan-review`:
          pending = { state: `warning`, label: t2(`status.planReview`), trailingLabel: t2(`status.compact.planReview`) };
          break;
        case `question`:
          pending = { state: `warning`, label: t2(`status.waitingAnswer`), trailingLabel: t2(`status.compact.answer`) };
          break;
        case void 0:
          break;
        default:
          return assertNever(node.pendingInteraction);
      }
      if (pending !== void 0) return subagents === void 0 ? [pending] : [pending, subagents];
      if (node.running) {
        const primary = { state: `ongoing`, label: t2(`status.running`) };
        return subagents === void 0 ? [primary] : [primary, subagents];
      }
      if (subagents !== void 0) return [subagents];
      if (node.completed) return [{ state: `done`, label: t2(`status.completed`) }];
      return [{ state: `idle`, label: t2(`status.idle`) }];
    }
    function SessionStatusDots({ statuses }) {
      return (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [(0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.StateDot, { state: statuses[0].state }), statuses.map((status) => (0, react_jsx_runtime.jsx)(`span`, { className: Rows_module_css_default.visuallyHidden, children: status.label }, status.label))] });
    }
    function PinnedIndicator({ t: t2 }) {
      const label = t2(`row.pinned`);
      return (0, react_jsx_runtime.jsx)(`span`, { className: Rows_module_css_default.pinIndicator, role: `img`, "aria-label": label, title: label, children: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconPinFillRegular, { size: 14 }) });
    }
    function SessionHoverContent({ node, cwd, now, renderSlot, t: t2 }) {
      const statuses = sessionStatuses(node, t2).filter((status) => !(node.archived && (status.state === `done` || status.state === `idle`)));
      return (0, react_jsx_runtime.jsxs)(`div`, { className: Rows_module_css_default.hoverContent, children: [(0, react_jsx_runtime.jsx)(`div`, { className: Rows_module_css_default.hoverTitle, children: displayTitle(node, t2) }), cwd !== void 0 && (0, react_jsx_runtime.jsx)(`div`, { className: Rows_module_css_default.hoverPath, children: cwd }), !node.blank && (node.subagentDepth === void 0 || node.updatedAt > 0) && (0, react_jsx_runtime.jsx)(`div`, { className: Rows_module_css_default.hoverTime, children: hoverTimeLabel(node.updatedAt, now, t2) }), renderSlot(`sidebar.session.row.hover`, { sessionId: node.id }), statuses.map((status) => (0, react_jsx_runtime.jsxs)(`div`, { className: Rows_module_css_default.hoverStatus, children: [(0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.StateDot, { state: status.state }), (0, react_jsx_runtime.jsx)(`span`, { children: status.label })] }, status.label)), node.archived && (0, react_jsx_runtime.jsxs)(`div`, { className: clsx(Rows_module_css_default.hoverStatus, Rows_module_css_default.hoverArchived), children: [(0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconArchiveOutlineRegular, { size: 14 }), (0, react_jsx_runtime.jsx)(`span`, { children: t2(`row.archived`) })] })] });
    }
    function SearchResultItem({ result, currentId, onOpen, onUnarchive, useSessionAccess, t: t2 }) {
      const selected = result.id === currentId;
      const canUnarchive = useSessionAccess(result.id, `workspace/unarchiveSession`);
      const statuses = sessionStatuses(result, t2);
      const primaryStatus = statuses[0];
      return (0, react_jsx_runtime.jsxs)(`div`, { className: clsx(Rows_module_css_default.searchResultRow, selected && Rows_module_css_default.selected, result.archived && Rows_module_css_default.archived), role: `treeitem`, "aria-selected": selected, "aria-description": result.archived ? t2(`toast.archivedNotOpenable`) : void 0, onClick: () => {
        onOpen(result.id);
      }, children: [(0, react_jsx_runtime.jsxs)(`span`, { className: Rows_module_css_default.searchResultHeading, children: [(0, react_jsx_runtime.jsx)(`span`, { className: Rows_module_css_default.slot, children: !result.archived && primaryStatus.state !== `idle` && (0, react_jsx_runtime.jsx)(SessionStatusDots, { statuses }) }), (0, react_jsx_runtime.jsx)(`span`, { className: Rows_module_css_default.searchResultTitle, children: result.title || t2(`session.untitled`) }), result.archived && canUnarchive && (0, react_jsx_runtime.jsx)(`span`, { className: Rows_module_css_default.rowActions, children: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Tooltip, { label: t2(`actions.unarchive`), side: `bottom`, align: `end`, delayMs: 500, portal: true, children: (0, react_jsx_runtime.jsx)(`button`, { type: `button`, className: Rows_module_css_default.iconButton, "aria-label": t2(`menu.unarchiveSession`), onClick: (e2) => {
        e2.stopPropagation();
        onUnarchive(result.id);
      }, children: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconUnarchiveOutlineRegular, { size: 14 }) }) }) })] }), (0, react_jsx_runtime.jsxs)(`span`, { className: Rows_module_css_default.searchResultMeta, children: [(0, react_jsx_runtime.jsx)(`span`, { className: Rows_module_css_default.searchResultWorkspace, children: result.workspace || t2(`group.ungrouped`) }), result.snippet !== void 0 && (0, react_jsx_runtime.jsx)(`span`, { className: Rows_module_css_default.searchResultSnippet, children: result.snippet })] })] });
    }
    function SessionNodeItem({ node, workspaceDepth = 0, currentId, now, onOpen, onRenameRequest, renderSlot, renderFactorySlot, useContextMenuTarget, useContextMenu, onReveal, revealSessionId, onSessionRevealed, childOpen, toggleChildBranch, onSubagentDragOver, drag, home, useSessionAccess, t: t2 }) {
      const { getTriggerProps } = useContextMenu();
      const row = node;
      const depth = row.subagentDepth;
      const nested = depth !== void 0;
      const subagent = nested && !row.taskChild;
      const branch = row.subagents !== void 0 && toggleChildBranch !== void 0;
      const expanded = branch && childOpen?.(row) === true;
      const canFollow = useSessionAccess(node.id, `session/follow`);
      const hasActions = !row.blank && !subagent;
      const title = displayTitle(node, t2);
      const selected = node.id === currentId;
      const statuses = sessionStatuses(node, t2);
      const primaryStatus = statuses[0];
      const showStatus = primaryStatus.state !== `idle`;
      const renamable = useSessionAccess(node.id, `session/rename`);
      const reorderable = useSessionAccess(node.id, `workspace/insertSessionBefore`);
      const draggable = drag !== void 0 && reorderable && !row.blank && !row.archived;
      const menuOpen = useContextMenuTarget((target) => target?.kind === `session` && target.value.sessionId === node.id);
      const dragPreview = (0, _deepseek_ai_dsh_client_ui_primitives.useRowDragPreview)(Rows_module_css_default.dragPreview, DRAG_PREVIEW_PROPERTIES);
      const rowRef = (0, react.useRef)(null);
      const titleRef = (0, react.useRef)(null);
      const renameArmed = (0, react.useRef)(false);
      const disarmRename = (0, react.useRef)(() => {
        renameArmed.current = false;
      }).current;
      const marquee = useTitleMarquee(titleRef);
      (0, react.useEffect)(() => {
        if (menuOpen || rowRef.current?.matches(`:hover`)) marquee.enter();
        else marquee.leave();
      }, [menuOpen, marquee]);
      (0, react.useEffect)(() => {
        if (onReveal === void 0 && revealSessionId !== node.id) return;
        rowRef.current?.scrollIntoView({ block: `nearest` });
        if (onReveal) onReveal();
        else onSessionRevealed?.(node.id);
      }, [onReveal, onSessionRevealed, revealSessionId, node.id]);
      if (nested && !canFollow) return null;
      return (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [(0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.HoverCard, { anchor: (0, react_jsx_runtime.jsxs)(`div`, { ref: rowRef, "data-row-key": `session:${node.id}`, "data-subagent": nested || void 0, "data-task-child": row.taskChild || void 0, className: clsx(Rows_module_css_default.sessionRow, selected && Rows_module_css_default.selected, menuOpen && Rows_module_css_default.menuOpen, row.archived && Rows_module_css_default.archived, drag?.marker === `before` && Rows_module_css_default.dropBefore, drag?.marker === `after` && Rows_module_css_default.dropAfter), role: `treeitem`, "aria-level": nested ? workspaceDepth + 1 + depth : void 0, "aria-expanded": branch ? expanded : void 0, "aria-selected": selected, "aria-description": row.archived ? t2(`toast.archivedNotOpenable`) : void 0, tabIndex: 0, onClick: () => {
        onOpen(node.id);
      }, ...getTriggerProps(hasActions ? { kind: `session`, value: { sessionId: node.id, displayTitle: row.title } } : void 0, { onKeyDown: (event) => {
        if (event.target !== event.currentTarget || event.key !== `Enter` && event.key !== ` `) return;
        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        event.preventDefault();
        onOpen(node.id);
      } }), onPointerEnter: marquee.enter, onPointerLeave: () => {
        if (!menuOpen) marquee.leave();
      }, draggable, onDragStart: !draggable ? void 0 : (e2) => {
        e2.dataTransfer.effectAllowed = `move`;
        e2.dataTransfer.setData(`text/plain`, node.id);
        drag.start();
        dragPreview.start(e2);
      }, onDragEnd: () => {
        if (dragPreview.clear()) drag?.end();
      }, onDragOver: drag === void 0 ? onSubagentDragOver : (e2) => {
        if (!drag.active) return;
        e2.preventDefault();
        e2.dataTransfer.dropEffect = `move`;
        drag.hover(rowHalf(e2));
      }, onDrop: drag === void 0 ? void 0 : (e2) => {
        if (!drag.active) return;
        e2.preventDefault();
        drag.drop(rowHalf(e2));
      }, children: [nested && (0, react_jsx_runtime.jsx)(`span`, { "data-session-indent": true, "aria-hidden": `true`, style: { flex: `0 0 ${depth * 12}px` } }), (0, react_jsx_runtime.jsx)(`span`, { className: Rows_module_css_default.slot, children: !row.archived && !row.blank && (showStatus ? (0, react_jsx_runtime.jsx)(SessionStatusDots, { statuses }) : renderSlot(`sidebar.session.row.leading`, { sessionId: node.id })) }), (0, react_jsx_runtime.jsx)(`span`, { ref: titleRef, className: Rows_module_css_default.title, onMouseDown: subagent ? void 0 : (e2) => {
        if (e2.detail !== 1) return;
        renameArmed.current = true;
        window.addEventListener(`blur`, disarmRename, { once: true });
      }, onDoubleClick: !hasActions || !renamable ? void 0 : (e2) => {
        e2.stopPropagation();
        if (!renameArmed.current) return;
        renameArmed.current = false;
        onRenameRequest(node.id, row.title);
      }, children: title }), branch && (0, react_jsx_runtime.jsx)(`button`, { type: `button`, className: clsx(Rows_module_css_default.iconButton, Rows_module_css_default.childToggle), "aria-label": t2(`sessions.children`), title: t2(`sessions.children`), "aria-expanded": expanded, onClick: (event) => {
        event.stopPropagation();
        toggleChildBranch(row);
      }, children: expanded ? (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconChevronDownOutlineRegular, { size: 12 }) : (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconChevronRightOutlineRegular, { size: 12 }) }), !row.blank && (0, react_jsx_runtime.jsxs)(`span`, { className: Rows_module_css_default.rowResting, children: [(0, react_jsx_runtime.jsx)(`span`, { className: clsx(Rows_module_css_default.time, primaryStatus.trailingLabel === void 0 && Rows_module_css_default.timestamp), "aria-hidden": primaryStatus.trailingLabel === void 0 ? void 0 : true, children: primaryStatus.trailingLabel ?? (!subagent || row.updatedAt > 0 ? timeLabel(row.updatedAt, now, t2) : null) }), renderSlot(`sidebar.session.row.trailing`, { sessionId: node.id }), row.pinned && !row.archived && (0, react_jsx_runtime.jsx)(PinnedIndicator, { t: t2 })] }), hasActions && (0, react_jsx_runtime.jsxs)(`span`, { className: Rows_module_css_default.rowActions, onClick: (e2) => {
        e2.stopPropagation();
      }, children: [renderFactorySlot(`contextMenu.button`, { target: { kind: `session`, value: { sessionId: node.id, displayTitle: row.title } }, label: t2(`actions.session.aria`, { name: title }), ...react.version.startsWith("18.") ? { className: Rows_module_css_default.iconButton } : { size: "row" } }), (0, react_jsx_runtime.jsx)(`span`, { className: Rows_module_css_default.rowQuickActions, children: renderSlot(`sidebar.workspaces.session.row.action`, { sessionId: node.id, displayTitle: row.title }) })] })] }), content: (0, react_jsx_runtime.jsx)(SessionHoverContent, { node, cwd: row.cwd === void 0 ? void 0 : abbreviateHomePath(row.cwd, home), now, renderSlot, t: t2 }), openDelayMs: 800, grouped: true, disabled: menuOpen || drag?.active === true, copyText: row.blank || row.title === `` ? void 0 : row.title, copyLabel: t2(`copy`), copiedLabel: t2(`hover.copied`) }), expanded && row.subagents?.map((child) => (0, react_jsx_runtime.jsx)(SessionNodeItem, { node: child, workspaceDepth, currentId, now, childOpen, toggleChildBranch, onOpen, onRenameRequest, onSubagentDragOver, revealSessionId, onSessionRevealed, renderSlot, renderFactorySlot, useContextMenu, useContextMenuTarget, home, useSessionAccess, t: t2 }, child.id))] });
    }
    function distinguishingPathSuffixes(workspaces) {
      const rows = workspaces.map((workspace) => ({ ...workspace, parts: workspace.path.split(/([\\/])/) }));
      const suffix = (parts, count) => parts.slice(-(2 * count - 1)).join(``);
      const suffixes = /* @__PURE__ */ new Map();
      for (const row of rows) {
        const peers = rows.filter((other) => other !== row && other.title === row.title);
        if (peers.length === 0) continue;
        let count = 1;
        while (2 * count - 1 < row.parts.length && (suffix(row.parts, count) === `` || peers.some((peer) => suffix(peer.parts, count) === suffix(row.parts, count)))) count++;
        suffixes.set(row.id, suffix(row.parts, count));
      }
      return suffixes;
    }
    const css2 = `.xKtmja_modalAction{min-width:72px}.xKtmja_modalError,.xKtmja_menuStatus{margin-top:8px;font-size:12px;line-height:18px}.xKtmja_modalError{color:var(--dsw-alias-state-error-primary)}.xKtmja_menuStatus,.xKtmja_pathSuffix{color:var(--dsw-alias-label-secondary)}.xKtmja_disambiguated{gap:4px;min-width:0;display:flex}.xKtmja_title,.xKtmja_pathSuffix{text-overflow:ellipsis;min-width:0;overflow:hidden}.xKtmja_pathSuffix{flex:none;max-width:75%}`;
    const tagId = `@k99k5/dsh-suggest-card/WorkspacePicker.module.css`;
    if (typeof document !== `undefined` && document.querySelector(`style[data-plugin-css=` + JSON.stringify(tagId) + `]`) === null) {
      const tag = document.createElement(`style`);
      tag.dataset.plugin = `@k99k5/dsh-suggest-card`;
      tag.dataset.pluginCss = tagId;
      tag.textContent = css2;
      document.head.appendChild(tag);
    }
    var WorkspacePicker_module_css_default = { "disambiguated": `xKtmja_disambiguated`, "menuStatus": `xKtmja_menuStatus`, "modalAction": `xKtmja_modalAction`, "modalError": `xKtmja_modalError`, "pathSuffix": `xKtmja_pathSuffix`, "title": `xKtmja_title` };
    const ADD_WORKSPACE = `::add-workspace`;
    function WorkspacePickFlow({ t: t2, open, anchorRef, useWorkspaces, createWorkspace, useDirectoryFlow, renderDirectoryFlow, onPick, onClose, addOnly = false, onBusyChange, side = `bottom`, selectedId }) {
      const absentAnchor = (0, react.useRef)(null);
      const workspaceSnapshot = useWorkspaces((state) => state);
      const workspaces = workspaceSnapshot.items;
      const [errorOpen, setErrorOpen] = (0, react.useState)(false);
      const [modalError, setModalError] = (0, react.useState)(null);
      const [flowOpen, setFlowOpen] = (0, react.useState)(false);
      const [pickingFolder, setPickingFolder] = (0, react.useState)(false);
      const flowBusy = flowOpen || pickingFolder;
      (0, react.useEffect)(() => {
        onBusyChange?.(flowBusy);
      }, [flowBusy, onBusyChange]);
      const flowAvailable = useDirectoryFlow((occupied) => occupied);
      (0, react.useEffect)(() => {
        if (flowOpen && !flowAvailable) setFlowOpen(false);
      }, [flowOpen, flowAvailable]);
      const addEntries = flowAvailable ? [{ id: ADD_WORKSPACE, label: t2(`menu.addWorkspace`), icon: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconPlusOutlineRegular, { size: 16 }), disabled: flowBusy }] : [];
      const pinAdd = !addOnly && workspaces.length > 0;
      const defaultWorkspaceName = t2(`workspace.defaultName`);
      const listed = (0, react.useMemo)(() => {
        if (!pinAdd) return [];
        const rows = workspaces.map((workspace) => ({ id: workspace.workspaceId, title: workspaceDisplayTitle(workspace.title, defaultWorkspaceName), path: workspace.path }));
        const suffixes = distinguishingPathSuffixes(rows);
        return rows.map((row) => ({ ...row, suffix: suffixes.get(row.id) }));
      }, [pinAdd, workspaces, defaultWorkspaceName]);
      const items = pinAdd ? listed.map(({ id, title, path, suffix }) => ({ id, label: suffix === void 0 ? title : (0, react_jsx_runtime.jsxs)(`span`, { className: WorkspacePicker_module_css_default.disambiguated, title: path, children: [(0, react_jsx_runtime.jsx)(`span`, { className: WorkspacePicker_module_css_default.title, children: title }), ` `, (0, react_jsx_runtime.jsx)(`span`, { className: WorkspacePicker_module_css_default.pathSuffix, children: suffix })] }), icon: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconFolderCloseRegular, { size: 16 }), disabled: flowBusy })) : addEntries;
      const menuIsEmpty = items.length === 0;
      const closeModal = () => {
        setErrorOpen(false);
        setModalError(null);
      };
      const adoptDirectory = (path) => createWorkspace({ path }).then((workspace) => {
        setFlowOpen(false);
        onPick(workspace.workspaceId);
      }).catch((reason) => {
        setModalError(reason instanceof Error ? reason.message : String(reason));
        setFlowOpen(false);
        setErrorOpen(true);
      });
      const openDirectoryFlow = (0, react.useCallback)(() => {
        onClose();
        setErrorOpen(false);
        setModalError(null);
        setFlowOpen(true);
      }, [onClose]);
      const listSettled = addOnly || workspaceSnapshot.phase === `ready`;
      const addIsTheOnlyEntry = !pinAdd && listSettled && addEntries.length === 1;
      (0, react.useEffect)(() => {
        if (open && addIsTheOnlyEntry && !flowBusy) openDirectoryFlow();
      }, [open, addIsTheOnlyEntry, flowBusy, openDirectoryFlow]);
      const flowOwner = { open: flowOpen, busy: pickingFolder, onPicked: (path) => {
        setPickingFolder(true);
        adoptDirectory(path).finally(() => {
          setPickingFolder(false);
        });
      }, onCancel: () => {
        setFlowOpen(false);
      }, onError: (message) => {
        setFlowOpen(false);
        setModalError(message);
        setErrorOpen(true);
      } };
      const handleSelect = (id) => {
        if (id === ADD_WORKSPACE) {
          openDirectoryFlow();
          return;
        }
        onPick(id);
      };
      return (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [(0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Menu, { open: open && !addIsTheOnlyEntry && !menuIsEmpty, anchor: null, items, ...pinAdd ? { footer: addEntries } : {}, selectedId, onSelect: handleSelect, onClose, side, portal: true, anchorRef: anchorRef ?? absentAnchor }), open && !addIsTheOnlyEntry && !menuIsEmpty && workspaceSnapshot.phase === `pending` && (0, react_jsx_runtime.jsx)(`div`, { className: WorkspacePicker_module_css_default.menuStatus, role: `status`, children: t2(`picker.loading`) }), renderDirectoryFlow(flowOwner), (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Modal, { open: errorOpen, onClose: closeModal, closeLabel: t2(`close`), title: t2(`folderError.title`), footer: (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [(0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Button, { variant: `outline`, className: WorkspacePicker_module_css_default.modalAction, onClick: closeModal, children: t2(`cancel`) }), (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Button, { variant: `primary`, className: WorkspacePicker_module_css_default.modalAction, disabled: !flowAvailable, onClick: openDirectoryFlow, children: t2(`folderError.retry`) })] }), children: (0, react_jsx_runtime.jsx)(`div`, { className: WorkspacePicker_module_css_default.modalError, role: `alert`, children: modalError }) })] });
    }
    function surfaceFlow({ t: t2, open, anchorRef, useWorkspaces, createWorkspace, useDirectoryFlow, selectedId, onPick, onClose }, renderDirectoryFlow) {
      return (0, react_jsx_runtime.jsx)(WorkspacePickFlow, { t: t2, open, anchorRef, useWorkspaces, createWorkspace, useDirectoryFlow, renderDirectoryFlow, selectedId, onPick, onClose });
    }
    function WorkspacePicker(props) {
      const { renderSlot } = props;
      return surfaceFlow(props, (owner) => renderSlot(`conversation.hero.workspace.directoryFlow`, owner));
    }
    function WorkspacePickerFactory(props) {
      const { renderSlot } = props;
      return surfaceFlow(props, (owner) => renderSlot(`workspace.picker.directoryFlow`, owner));
    }
    const EXPAND_SLIDE_MS = 300;
    const SEARCH_DEBOUNCE_MS = 250;
    const SEARCH_QUERY_MAX_CODE_UNITS = 500;
    const SESSION_WATERMARK_BASE = 5;
    const SESSION_WATERMARK_AUTO_MAX = 50;
    function watermarkRows(sessions, watermark) {
      let count = 0;
      const rows = sessions.filter((session) => {
        if (session.blank) return true;
        count += 1;
        return count <= watermark;
      });
      return { rows, hiddenCount: sessions.length - rows.length };
    }
    function branchContains(row, id) {
      return row.subagents?.some((child) => child.id === id || branchContains(child, id)) === true;
    }
    function requiredWatermark(sessions, current, revealSessionId) {
      let index = 0;
      let required = 0;
      for (const session of sessions) {
        if (session.blank) continue;
        index += 1;
        const attention = index <= SESSION_WATERMARK_AUTO_MAX && (session.running || session.runningSubagentCount > 0 || session.pendingInteraction !== void 0 || session.completed || session.id === current);
        const currentChild = current !== void 0 && branchContains(session, current);
        const revealed = revealSessionId !== void 0 && (session.id === revealSessionId || branchContains(session, revealSessionId));
        if (attention || currentChild || revealed) required = index;
      }
      return required;
    }
    function raiseWatermarks(marks, required) {
      let raised = marks;
      for (const [key, watermark] of required) if (watermark > (raised[key] ?? SESSION_WATERMARK_BASE)) raised = { ...raised, [key]: watermark };
      return raised;
    }
    function sanitizeSearchQuery(value) {
      const withoutNul = value.replaceAll(`\0`, ``);
      if (withoutNul.length <= SEARCH_QUERY_MAX_CODE_UNITS) return withoutNul;
      let end = SEARCH_QUERY_MAX_CODE_UNITS;
      const last = withoutNul.charCodeAt(end - 1);
      const next = withoutNul.charCodeAt(end);
      if (last >= 55296 && last <= 56319 && next >= 56320 && next <= 57343) end--;
      return withoutNul.slice(0, end);
    }
    function useNativeDragAcceptance(active) {
      (0, react.useEffect)(() => {
        if (!active) return;
        const acceptDrag = (event) => {
          event.preventDefault();
          if (event.dataTransfer !== null) event.dataTransfer.dropEffect = `move`;
        };
        const acceptDrop = (event) => {
          event.preventDefault();
        };
        document.addEventListener(`dragover`, acceptDrag);
        document.addEventListener(`drop`, acceptDrop);
        return () => {
          document.removeEventListener(`dragover`, acceptDrag);
          document.removeEventListener(`drop`, acceptDrop);
        };
      }, [active]);
    }
    function ViewOptionsMenu({ groupBy, orderBy, archivedFilter, onGroupPick, onOrderPick, onArchivedFilterPick, t: t2 }) {
      const [open, setOpen] = (0, react.useState)(false);
      return (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Menu, { open, onClose: () => {
        setOpen(false);
      }, items: [{ type: `label`, id: `group-by`, text: t2(`groupBy.label`) }, { id: `workspace`, label: t2(`groupBy.workspace`), icon: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconFolderCloseRegular, {}) }, { id: `workspace-tree`, label: t2(`groupBy.workspaceTree`), icon: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconWorkspaceTreeOutlineRegular, {}) }, { id: `flat`, label: t2(`groupBy.flat`), icon: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconFlatListOutlineRegular, {}) }, { type: `separator`, id: `order-by-separator` }, { type: `label`, id: `order-by`, text: t2(`orderBy.label`) }, { id: `manual`, label: t2(`orderBy.manual`), icon: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconChevronsUpDownOutlineRegular, {}) }, { id: `updated`, label: t2(`orderBy.updated`), icon: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconClockOutlineRegular, {}) }, { type: `separator`, id: `archived-filter-separator` }, { type: `label`, id: `filter-by`, text: t2(`filterBy.label`) }, { id: `hide-archived`, label: t2(`viewOptions.hideArchived`), icon: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconArchiveOffOutlineRegular, {}) }, { id: `show-archived`, label: t2(`viewOptions.showArchived`), icon: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconQueueOutlineRegular, {}) }, { id: `only-archived`, label: t2(`viewOptions.onlyArchived`), icon: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconArchiveCheckOutlineRegular, {}) }], selectedIds: [groupBy, orderBy, { default: `hide-archived`, show: `show-archived`, only: `only-archived` }[archivedFilter]], onSelect: (id) => {
        if (id === `workspace` || id === `workspace-tree` || id === `flat`) onGroupPick(id);
        else if (id === `manual` || id === `updated`) onOrderPick(id);
        else if (id === `hide-archived`) onArchivedFilterPick(`default`);
        else if (id === `show-archived`) onArchivedFilterPick(`show`);
        else if (id === `only-archived`) onArchivedFilterPick(`only`);
        setOpen(false);
      }, align: `end`, dense: true, listClassName: WorkspaceBrowser_module_css_default.viewOptionsMenu, portal: true, anchor: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Tooltip, { label: t2(`viewOptions.label`), side: `bottom`, delayMs: 500, portal: true, children: (0, react_jsx_runtime.jsx)(`button`, { type: `button`, className: clsx(WorkspaceBrowser_module_css_default.iconButton, WorkspaceBrowser_module_css_default.wide), "aria-label": t2(`viewOptions.label`), onClick: () => {
        setOpen((v2) => !v2);
      }, children: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconSlidersTwoOutlineRegular, {}) }) }) });
    }
    function sessionDragOrder(order, rows, drag, over) {
      const source = rows.find((row) => row.id === drag.sessionId);
      const target = rows.find((row) => row.id === over.id);
      if (source === void 0 || target === void 0 || source.blank || source.pinned !== drag.pinned || target.pinned !== drag.pinned || source.id === target.id || !order.includes(source.id)) return;
      const section = rows.filter((row) => row.pinned === drag.pinned);
      const sourceIndex = section.findIndex((row) => row.id === source.id);
      if (section.filter((row) => row.id !== source.id).findIndex((row) => row.id === target.id) + (over.half === `after` ? 1 : 0) === sourceIndex) return;
      const next = order.filter((id) => id !== source.id);
      const targetIndex = next.indexOf(target.id);
      if (targetIndex === -1) return;
      next.splice(targetIndex + (over.half === `after` ? 1 : 0), 0, source.id);
      return pinCurrentBlank(next, rows.find((row) => row.blank)?.id);
    }
    function workspaceGroupHalf(e2) {
      const rect = e2.currentTarget.getBoundingClientRect();
      return e2.clientY < rect.top + rect.height / 2 ? `before` : `after`;
    }
    function EmptySessions({ rowState, onLeaveArchivedOnly, t: t2 }) {
      const archivedOnly = rowState.archivedFilter === `only`;
      return (0, react_jsx_runtime.jsxs)(`div`, { className: WorkspaceBrowser_module_css_default.emptyState, "data-row-key": `empty`, children: [archivedOnly ? (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconArchiveOutlineRegular, { size: 24 }) : (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconQueueOutlineRegular, { size: 24 }), (0, react_jsx_runtime.jsx)(`div`, { children: archivedOnly ? t2(`empty.noneArchived`) : t2(`empty.none`) }), archivedOnly && (0, react_jsx_runtime.jsx)(`button`, { type: `button`, className: WorkspaceBrowser_module_css_default.emptyAction, onClick: onLeaveArchivedOnly, children: t2(`empty.viewOthers`) })] });
    }
    function SessionTree({ list, useSessionStatus, startSession, open, workspaces, ungroupedSessionIds, rowState, onLeaveArchivedOnly, workspaceReady, animationResetKey, usePanelInfo, useSessionAccess, useWorkspaceAccess, onSessionRenameRequest, renderSlot, renderFactorySlot, useContextMenuTarget, useContextMenu, insertWorkspaceBefore, nestWorkspaces, groupExpansion, setGroupExpanded, setSessionOrder, home, t: t2, revealSessionId, onSessionRevealed, shortcuts }) {
      const childSessions = useChildSessions();
      const panelActive = usePanelInfo((info) => info.activePanelId !== null);
      const statuses = useSessionStatus((s2) => s2);
      const current = panelActive ? void 0 : Object.values(list.byId).find((session) => (session.retainedBy.mainView ?? 0) > 0)?.id;
      const [branches, setBranches] = (0, react.useState)(() => /* @__PURE__ */ new Map());
      const [branchMotionKey, setBranchMotionKey] = (0, react.useState)(0);
      const childOpen = (row) => {
        if (row.subagents === void 0) return false;
        if (revealSessionId !== void 0 && branchContains(row, revealSessionId)) return true;
        const saved = branches.get(row.id);
        if (current !== void 0 && current !== saved?.current && branchContains(row, current)) return true;
        return saved?.open ?? false;
      };
      const toggleChildBranch = (row) => {
        const open2 = !childOpen(row);
        setBranches((previous) => new Map(previous).set(row.id, { open: open2, current }));
        setBranchMotionKey((key) => key + 1);
      };
      const revealGroup = revealSessionId === void 0 || !workspaceReady ? void 0 : owningSessionGroup(list, workspaces, revealSessionId, childSessions);
      const [storedWatermarks, setStoredWatermarks] = (0, react.useState)({});
      const [watermarkMotionKey, setWatermarkMotionKey] = (0, react.useState)(0);
      const [drag, setDrag] = (0, react.useState)(null);
      const sessionDropCommitted = (0, react.useRef)(false);
      const [workspaceDrag, setWorkspaceDrag] = (0, react.useState)(null);
      const workspaceDropCommitted = (0, react.useRef)(false);
      const nativeDragActive = drag !== null || workspaceDrag !== null;
      useNativeDragAcceptance(nativeDragActive);
      const currentGroup = current === void 0 || !workspaceReady ? void 0 : owningSessionGroup(list, workspaces, current, childSessions);
      (0, react.useEffect)(() => {
        if (current === void 0 || currentGroup === void 0 || Object.hasOwn(groupExpansion, currentGroup)) return;
        setGroupExpanded(currentGroup, true);
      }, [current, currentGroup, setGroupExpanded, groupExpansion]);
      const parents = (0, react.useMemo)(() => {
        if (!nestWorkspaces) return /* @__PURE__ */ new Map();
        const keysByPath = new Map(workspaces.map((workspace) => [workspace.path, workspace.workspaceId]));
        const paths = [...keysByPath.keys()];
        return new Map(workspaces.map((workspace) => {
          const path = owningParentFolder(workspace.path, paths);
          return [workspace.workspaceId, path === void 0 ? void 0 : keysByPath.get(path)];
        }));
      }, [nestWorkspaces, workspaces]);
      const currentAncestors = (0, react.useMemo)(() => {
        const keys = /* @__PURE__ */ new Set();
        for (let key = currentGroup === void 0 ? void 0 : parents.get(currentGroup); key !== void 0; key = parents.get(key)) keys.add(key);
        return keys;
      }, [currentGroup, parents]);
      const expandedGroups = (0, react.useMemo)(() => {
        const ancestorKeys = new Set(parents.values());
        return [...workspaces.map((workspace) => workspace.workspaceId), ``].filter((key) => groupExpansion[key] ?? ancestorKeys.has(key));
      }, [groupExpansion, parents, workspaces]);
      const groups = (0, react.useMemo)(() => deriveGroups(list, workspaces, rowState, statuses, { expandedGroups, ungroupedOrder: ungroupedSessionIds }, childSessions), [list, workspaces, rowState, statuses, expandedGroups, ungroupedSessionIds, childSessions]);
      (0, react.useEffect)(() => {
        for (let key = revealGroup; key !== void 0; key = parents.get(key)) if (groupExpansion[key] === false || key === revealGroup && groupExpansion[key] !== true) setGroupExpanded(key, true);
      }, [groupExpansion, parents, revealGroup, setGroupExpanded]);
      const baselines = new Map(groups.map((group) => [group.key, Math.max(SESSION_WATERMARK_BASE, requiredWatermark(group.sessions, current, group.key === revealGroup ? revealSessionId : void 0))]));
      const foldedKeys = new Set(groups.filter((group) => !group.expanded).map((group) => group.key));
      const underFoldedAncestor = (key) => {
        for (let owner = parents.get(key); owner !== void 0; owner = parents.get(owner)) if (foldedKeys.has(owner)) return true;
        return false;
      };
      const requiredWatermarks = new Map([...baselines].filter(([key]) => !underFoldedAncestor(key)));
      const sessionWatermarks = raiseWatermarks(storedWatermarks, requiredWatermarks);
      if (sessionWatermarks !== storedWatermarks) setStoredWatermarks((marks) => raiseWatermarks(marks, requiredWatermarks));
      const dropWatermarks = (drop) => {
        if (!Object.keys(storedWatermarks).some(drop)) return;
        setStoredWatermarks((marks) => Object.fromEntries(Object.entries(marks).filter(([key]) => !drop(key))));
        setWatermarkMotionKey((key) => key + 1);
      };
      const withinGroup = (key, root) => {
        for (let owner = key; owner !== void 0; owner = parents.get(owner)) if (owner === root) return true;
        return false;
      };
      const now = Date.now();
      const clearSessionDropTarget = () => {
        setDrag((active) => active?.over ? { ...active, over: null } : active);
      };
      const commitSessionDrag = (activeDrag, over) => {
        if (sessionDropCommitted.current) return;
        sessionDropCommitted.current = true;
        setDrag(null);
        const group = groups.find((candidate) => candidate.key === activeDrag.accountKey);
        if (group === void 0) return;
        if (over.id === activeDrag.sessionId) return;
        const accountSessionIds = activeDrag.accountKey === `` ? ungroupedSessionIds : workspaces.find((workspace) => workspace.workspaceId === activeDrag.accountKey)?.sessionIds;
        if (accountSessionIds === void 0) return;
        const renderedSessions = watermarkRows(group.sessions, sessionWatermarks[group.key] ?? SESSION_WATERMARK_BASE).rows;
        const nextOrder = sessionDragOrder(accountSessionIds, renderedSessions, activeDrag, over);
        if (nextOrder !== void 0) setSessionOrder(activeDrag.accountKey, nextOrder);
      };
      const commitWorkspaceDrag = (activeDrag, over) => {
        if (workspaceDropCommitted.current) return;
        workspaceDropCommitted.current = true;
        setWorkspaceDrag(null);
        const owner = parents.get(activeDrag.workspaceId);
        const siblings = workspaces.filter((workspace) => parents.get(workspace.workspaceId) === owner);
        const rowIndex = siblings.findIndex((workspace) => workspace.workspaceId === over.id);
        if (rowIndex === -1) return;
        const anchor = over.half === `before` ? over.id : siblings[rowIndex + 1]?.workspaceId;
        if (anchor === activeDrag.workspaceId) return;
        const sourceIndex = siblings.findIndex((workspace) => workspace.workspaceId === activeDrag.workspaceId);
        const anchorIndex = anchor === void 0 ? siblings.length : siblings.findIndex((workspace) => workspace.workspaceId === anchor);
        if (sourceIndex !== -1 && (anchorIndex === sourceIndex || anchorIndex === sourceIndex + 1)) return;
        insertWorkspaceBefore(activeDrag.workspaceId, anchor).catch((reason) => {
          console.warn(`workspace reorder rejected:`, reason);
        });
      };
      const childrenByParent = (0, react.useMemo)(() => {
        const rendered = new Set(groups.map((group) => group.key));
        const children = /* @__PURE__ */ new Map();
        for (const group of groups) {
          let parent = parents.get(group.key);
          while (parent !== void 0 && !rendered.has(parent)) parent = parents.get(parent);
          const siblings = children.get(parent);
          if (siblings === void 0) children.set(parent, [group]);
          else siblings.push(group);
        }
        return children;
      }, [groups, parents]);
      const rootGroups = childrenByParent.get(void 0) ?? [];
      const workspaceDropAtListStart = rootGroups[0]?.workspaceId !== void 0 && workspaceDrag?.over?.id === rootGroups[0].workspaceId && workspaceDrag.over.half === `before`;
      const rowKeys = groups.length === 0 ? [`empty`] : [];
      const renderGroup = (group, depth) => {
        const workspaceId = group.workspaceId;
        const children = childrenByParent.get(group.key) ?? [];
        const compatibleDrag = workspaceDrag !== null && parents.get(workspaceDrag.workspaceId) === parents.get(group.key);
        const watermark = sessionWatermarks[group.key] ?? SESSION_WATERMARK_BASE;
        const collapsed = watermarkRows(group.sessions, baselines.get(group.key) ?? SESSION_WATERMARK_BASE);
        const visible = watermarkRows(group.sessions, watermark);
        const sessionsExpanded = visible.hiddenCount === 0;
        rowKeys.push(`workspace:${group.key}`);
        const childRows = group.expanded ? children.map((child) => renderGroup(child, depth + 1)) : [];
        const sessions = visible.rows;
        const appendRowKey = (node) => {
          rowKeys.push(`session:${node.id}`);
          if (childOpen(node)) node.subagents?.forEach(appendRowKey);
        };
        sessions.forEach(appendRowKey);
        if (collapsed.hiddenCount > 0) rowKeys.push(`overflow:${group.key}`);
        const workspaceMarker = workspaceId !== void 0 && workspaceDrag?.over?.id === workspaceId ? workspaceDrag.over.half : null;
        const workspaceDragProps = workspaceId === void 0 ? void 0 : { start: () => {
          workspaceDropCommitted.current = false;
          setWorkspaceDrag({ workspaceId, over: null });
        }, end: () => {
          if (workspaceDrag?.over !== null && workspaceDrag?.over !== void 0) commitWorkspaceDrag(workspaceDrag, workspaceDrag.over);
          else setWorkspaceDrag(null);
          workspaceDropCommitted.current = false;
        } };
        const hoverWorkspace = workspaceId === void 0 || !compatibleDrag ? void 0 : (half) => {
          setWorkspaceDrag((active) => active === null ? active : { ...active, over: { id: workspaceId, half } });
        };
        const dropWorkspace = workspaceId === void 0 || !compatibleDrag ? void 0 : (half) => {
          commitWorkspaceDrag(workspaceDrag, { id: workspaceId, half });
        };
        return (0, react_jsx_runtime.jsxs)(`div`, { style: { "--dsh-workspace-indent": `${depth * 12}px` }, className: clsx(WorkspaceBrowser_module_css_default.groupSection, workspaceMarker === `before` && WorkspaceBrowser_module_css_default.workspaceDropBefore, workspaceMarker === `after` && WorkspaceBrowser_module_css_default.workspaceDropAfter), onDragOver: workspaceDrag === null ? void 0 : (e2) => {
          e2.preventDefault();
          if (hoverWorkspace === void 0 && parents.get(group.key) !== void 0) return;
          e2.stopPropagation();
          if (hoverWorkspace === void 0) {
            e2.dataTransfer.dropEffect = `none`;
            if (workspaceDrag.over !== null) setWorkspaceDrag({ ...workspaceDrag, over: null });
          } else {
            e2.dataTransfer.dropEffect = `move`;
            hoverWorkspace(workspaceGroupHalf(e2));
          }
        }, onDrop: workspaceDrag === null ? void 0 : (e2) => {
          e2.preventDefault();
          if (dropWorkspace === void 0 && parents.get(group.key) !== void 0) return;
          e2.stopPropagation();
          if (dropWorkspace === void 0) {
            workspaceDropCommitted.current = true;
            setWorkspaceDrag(null);
          } else dropWorkspace(workspaceGroupHalf(e2));
        }, children: [(0, react_jsx_runtime.jsx)(ProjectRowItem, { newShortcut: shortcuts.find((row) => row.id === `session.new`), group, renderFactorySlot, useContextMenu, useContextMenuTarget, useWorkspaceAccess, containsCurrentDescendant: currentAncestors.has(group.key), home, t: t2, onToggle: () => {
          if (group.expanded) dropWatermarks((key) => withinGroup(key, group.key));
          setGroupExpanded(group.key, !group.expanded);
        }, onCreate: (workspaceId2) => {
          setGroupExpanded(group.key, true);
          startSession(workspaceId2);
        }, drag: workspaceDragProps }), childRows.length > 0 && (0, react_jsx_runtime.jsx)(`div`, { role: `group`, children: childRows }), sessions.map((node) => {
          const sameGroupDrag = drag !== null && drag.accountKey === group.key;
          const compatibleTarget = sameGroupDrag && drag.pinned === node.pinned;
          const normalizeHalf = (half) => node.blank ? `after` : half;
          const dragProps = { start: () => {
            sessionDropCommitted.current = false;
            setDrag({ accountKey: group.key, sessionId: node.id, pinned: node.pinned, over: null });
          }, active: compatibleTarget, marker: sameGroupDrag && drag.over?.id === node.id ? drag.over.half : null, hover: (half) => {
            setDrag((d2) => d2 === null ? d2 : { ...d2, over: { id: node.id, half: normalizeHalf(half) } });
          }, drop: (half) => {
            if (drag === null) return;
            commitSessionDrag(drag, { id: node.id, half: normalizeHalf(half) });
          }, end: () => {
            if (drag?.over !== null && drag?.over !== void 0) commitSessionDrag(drag, drag.over);
            else setDrag(null);
            sessionDropCommitted.current = false;
          } };
          return (0, react_jsx_runtime.jsx)(SessionNodeItem, { node, workspaceDepth: depth, childOpen, toggleChildBranch, onSubagentDragOver: drag === null ? void 0 : clearSessionDropTarget, currentId: current, now, onOpen: open, onRenameRequest: onSessionRenameRequest, renderSlot, renderFactorySlot, useContextMenu, useContextMenuTarget, revealSessionId: group.key === revealGroup ? revealSessionId : void 0, onSessionRevealed, drag: dragProps, home, useSessionAccess, t: t2 }, node.id);
        }), collapsed.hiddenCount > 0 && (0, react_jsx_runtime.jsx)(`button`, { type: `button`, className: WorkspaceBrowser_module_css_default.sessionOverflowButton, "data-row-key": `overflow:${group.key}`, "aria-expanded": sessionsExpanded, onClick: () => {
          if (sessionsExpanded) {
            dropWatermarks((key) => key === group.key);
            return;
          }
          setStoredWatermarks((marks) => ({ ...marks, [group.key]: visible.hiddenCount <= SESSION_WATERMARK_BASE ? Infinity : watermark + SESSION_WATERMARK_BASE }));
          setWatermarkMotionKey((key) => key + 1);
        }, children: sessionsExpanded ? t2(`sessions.collapse`) : t2(`sessions.expand`, { n: visible.hiddenCount }) })] }, group.key);
      };
      const groupRows = rootGroups.map((group) => renderGroup(group, 0));
      return (0, react_jsx_runtime.jsxs)(_deepseek_ai_dsh_client_ui_primitives.HoverCardGroup, { className: clsx(WorkspaceBrowser_module_css_default.treeBody, WorkspaceBrowser_module_css_default.wide), children: [workspaceDropAtListStart && (0, react_jsx_runtime.jsx)(`span`, { className: WorkspaceBrowser_module_css_default.listTopDropIndicator, "aria-hidden": `true` }), (0, react_jsx_runtime.jsxs)(_deepseek_ai_dsh_client_ui_primitives.AnimatedRows, { className: clsx(WorkspaceBrowser_module_css_default.list, workspaceDropAtListStart && WorkspaceBrowser_module_css_default.listTopDropActive), role: `tree`, label: t2(`section.sessions`), rowKeys, ready: list.phase === `ready` && workspaceReady && !nativeDragActive, resetKey: JSON.stringify([animationResetKey, watermarkMotionKey, branchMotionKey]), children: [groups.length === 0 && (0, react_jsx_runtime.jsx)(EmptySessions, { rowState, onLeaveArchivedOnly, t: t2 }), groupRows] })] });
    }
    function FlatList({ list, sessionIds, rowState, onLeaveArchivedOnly, useSessionStatus, useSessionAccess, open, onSessionRenameRequest, usePanelInfo, setSessionOrder, workspaceReady, animationResetKey, revealSessionId, onSessionRevealed, renderSlot, renderFactorySlot, useContextMenuTarget, useContextMenu, home, t: t2 }) {
      const panelActive = usePanelInfo((info) => info.activePanelId !== null);
      const statuses = useSessionStatus((s2) => s2);
      const rows = (0, react.useMemo)(() => deriveFlat(list, sessionIds, rowState, statuses), [list, sessionIds, rowState, statuses]);
      const [drag, setDrag] = (0, react.useState)(null);
      const dropCommitted = (0, react.useRef)(false);
      useNativeDragAcceptance(drag !== null);
      const currentId = panelActive ? void 0 : Object.values(list.byId).find((session) => (session.retainedBy.mainView ?? 0) > 0)?.id;
      const commitDrag = (activeDrag, over) => {
        if (dropCommitted.current) return;
        dropCommitted.current = true;
        setDrag(null);
        const nextOrder = sessionDragOrder(sessionIds, rows, activeDrag, over);
        if (nextOrder !== void 0) setSessionOrder(FLAT_SESSION_ORDER_KEY, nextOrder);
      };
      const now = Date.now();
      return (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.HoverCardGroup, { className: clsx(WorkspaceBrowser_module_css_default.treeBody, WorkspaceBrowser_module_css_default.wide), children: (0, react_jsx_runtime.jsxs)(_deepseek_ai_dsh_client_ui_primitives.AnimatedRows, { className: clsx(WorkspaceBrowser_module_css_default.list, WorkspaceBrowser_module_css_default.flatList), role: `tree`, label: t2(`section.sessions`), rowKeys: rows.length === 0 ? [`empty`] : rows.map((row) => `session:${row.id}`), ready: list.phase === `ready` && workspaceReady && drag === null, resetKey: animationResetKey, children: [rows.length === 0 && (0, react_jsx_runtime.jsx)(EmptySessions, { rowState, onLeaveArchivedOnly, t: t2 }), rows.map((node) => {
        const active = drag !== null && drag.pinned === node.pinned;
        const normalizeHalf = (half) => node.blank ? `after` : half;
        return (0, react_jsx_runtime.jsx)(SessionNodeItem, { node, currentId, now, onOpen: open, onRenameRequest: onSessionRenameRequest, renderSlot, renderFactorySlot, useContextMenu, useContextMenuTarget, onReveal: node.id === revealSessionId ? () => {
          onSessionRevealed(node.id);
        } : void 0, useSessionAccess, drag: { start: () => {
          dropCommitted.current = false;
          setDrag({ accountKey: FLAT_SESSION_ORDER_KEY, sessionId: node.id, pinned: node.pinned, over: null });
        }, active, marker: active && drag.over?.id === node.id ? drag.over.half : null, hover: (half) => {
          setDrag((current) => current === null ? current : { ...current, over: { id: node.id, half: normalizeHalf(half) } });
        }, drop: (half) => {
          if (drag !== null) commitDrag(drag, { id: node.id, half: normalizeHalf(half) });
        }, end: () => {
          if (drag?.over !== null && drag?.over !== void 0) commitDrag(drag, drag.over);
          else setDrag(null);
          dropCommitted.current = false;
        } }, home, t: t2 }, node.id);
      })] }) });
    }
    function SearchResults({ useSessions, useSessionStatus, open, onUnarchive, workspaces, archivedSessionIds, archivedFilter, query, remote, resultLimit, usePanelInfo, useSessionAccess, t: t2 }) {
      const panelActive = usePanelInfo((info) => info.activePanelId !== null);
      const list = useSessions((s2) => s2);
      const statuses = useSessionStatus((s2) => s2);
      const currentRemote = remote.query === query ? remote : { query, status: `loading`, items: [], hasMore: false };
      const results = (0, react.useMemo)(() => deriveSearchResults(list, workspaces, query, archivedSessionIds, archivedFilter, statuses, currentRemote, resultLimit), [list, workspaces, query, archivedSessionIds, archivedFilter, statuses, currentRemote, resultLimit]);
      const pending = currentRemote.status === `loading`;
      const currentId = panelActive ? void 0 : Object.values(list.byId).find((session) => (session.retainedBy.mainView ?? 0) > 0)?.id;
      return (0, react_jsx_runtime.jsx)(`div`, { className: clsx(WorkspaceBrowser_module_css_default.treeBody, WorkspaceBrowser_module_css_default.wide), children: (0, react_jsx_runtime.jsxs)(`div`, { className: WorkspaceBrowser_module_css_default.list, children: [(0, react_jsx_runtime.jsx)(`div`, { className: WorkspaceBrowser_module_css_default.searchTree, role: `tree`, "aria-label": t2(`search.results.aria`), children: results.items.map((result) => (0, react_jsx_runtime.jsx)(SearchResultItem, { result, currentId, onOpen: open, onUnarchive, useSessionAccess, t: t2 }, result.id)) }), pending && (0, react_jsx_runtime.jsx)(`div`, { role: `status`, "aria-label": t2(`search.pending`), children: (results.items.length === 0 ? [0, 1] : [0]).map((i2) => (0, react_jsx_runtime.jsxs)(`div`, { className: WorkspaceBrowser_module_css_default.skeletonRow, "aria-hidden": `true`, children: [(0, react_jsx_runtime.jsx)(`span`, { className: WorkspaceBrowser_module_css_default.skeletonDot }), (0, react_jsx_runtime.jsxs)(`span`, { className: WorkspaceBrowser_module_css_default.skeletonBars, children: [(0, react_jsx_runtime.jsx)(`span`, { className: WorkspaceBrowser_module_css_default.skeletonBar }), (0, react_jsx_runtime.jsx)(`span`, { className: clsx(WorkspaceBrowser_module_css_default.skeletonBar, WorkspaceBrowser_module_css_default.skeletonBarWide) })] })] }, i2)) }), !pending && results.items.length === 0 && (0, react_jsx_runtime.jsx)(`div`, { className: WorkspaceBrowser_module_css_default.empty, children: t2(`search.noMatches`) }), results.hasMore && (0, react_jsx_runtime.jsx)(`div`, { className: WorkspaceBrowser_module_css_default.searchStatus, children: t2(`search.hasMore`, { n: resultLimit }) })] }) });
    }
    function WorkspaceBrowser({ wide, usePanelInfo, expandSidebar, useSectionScroller, useSessions, useSessionStatus, useSessionAccess, useWorkspaceAccess, useWorkspaces, useStore, actions, startSession, open, requestSessionRename, notifyArchivedNotOpenable, renameWorkspace, useWorkspaceActionRequest, settleWorkspaceAction, deleteWorkspace, insertWorkspaceBefore, unarchiveSession, createWorkspace, searchSessions, searchResultLimit, useDirectoryFlow, useHostInfo, useShortcuts, useWorkspaceShortcuts, requestSearch, requestAddWorkspace, closeAddWorkspace, setDirectoryBusy, renderSlot, renderFactorySlot, useContextMenuTarget, useContextMenu, t: t2 }) {
      const home = useHostInfo((info) => info.home);
      const shortcuts = useShortcuts((rows) => rows);
      const searchShortcut = shortcuts.find((row) => row.id === `session.search`);
      const addShortcut = shortcuts.find((row) => row.id === `workspace.add`);
      const shortcutState = useWorkspaceShortcuts((state) => state);
      const list = useSessions((state) => state);
      const storedWorkspaces = useWorkspaces((state) => state.items);
      const defaultWorkspaceName = t2(`workspace.defaultName`);
      const workspaces = (0, react.useMemo)(() => storedWorkspaces.map((workspace) => ({ ...workspace, title: workspaceDisplayTitle(workspace.title, defaultWorkspaceName) })), [storedWorkspaces, defaultWorkspaceName]);
      const workspacePhase = useWorkspaces((state) => state.phase);
      const workspaceStreamState = useWorkspaces((state) => state.state);
      const archivedSessionIds = useWorkspaces((state) => state.archivedSessionIds);
      const pinnedSessionIds = useWorkspaces((state) => state.pinnedSessionIds);
      const directoryFlowAvailable = useDirectoryFlow((occupied) => occupied);
      const groupBy = useStore((s2) => s2.groupBy);
      const orderBy = useStore((s2) => s2.orderBy);
      const archivedFilter = useStore((s2) => s2.archivedFilter ?? `default`);
      const groupExpansion = useStore((s2) => s2.groupExpansion);
      const sessionOrderByAccount = useStore((s2) => s2.sessionOrderByAccount);
      const guardedOpen = (sessionId) => {
        if (archivedSessionIds.includes(sessionId)) {
          notifyArchivedNotOpenable();
          return;
        }
        open(sessionId);
      };
      const leaveArchivedOnly = () => {
        actions.setArchivedFilter(`default`);
      };
      const workspaceReady = workspacePhase === `ready` && workspaceStreamState !== `loading`;
      const mainSessionId2 = Object.values(list.byId).find((session) => (session.retainedBy.mainView ?? 0) > 0)?.id;
      const currentBlank = mainSessionId2 !== void 0 && list.byId[mainSessionId2]?.blank === true ? mainSessionId2 : void 0;
      const ungroupedMemberIds = (0, react.useMemo)(() => {
        const accounted = new Set(workspaces.flatMap((workspace) => workspace.sessionIds));
        return list.ids.filter((id) => list.byId[id] !== void 0 && !accounted.has(id));
      }, [list, workspaces]);
      const orderState = (0, react.useMemo)(() => ({ pinnedSessionIds, archivedSessionIds }), [archivedSessionIds, pinnedSessionIds]);
      const rowState = (0, react.useMemo)(() => ({ ...orderState, archivedFilter }), [orderState, archivedFilter]);
      const flatMemberIds = (0, react.useMemo)(() => sessionMemberIds(list), [list]);
      const orderedWorkspaces = (0, react.useMemo)(() => workspaces.map((workspace) => {
        const memberIds = workspace.sessionIds;
        const baseOrder = orderBy === `updated` ? orderByRecency(memberIds, list.byId) : reconcileManualOrder(memberIds, sessionOrderByAccount[workspace.workspaceId], list.byId, orderState);
        return { ...workspace, sessionIds: pinCurrentBlank(baseOrder, currentBlank !== void 0 && memberIds.includes(currentBlank) ? currentBlank : void 0) };
      }), [currentBlank, list.byId, orderBy, orderState, sessionOrderByAccount, workspaces]);
      const orderedUngroupedSessionIds = (0, react.useMemo)(() => {
        return pinCurrentBlank(orderBy === `updated` ? orderByRecency(ungroupedMemberIds, list.byId) : reconcileManualOrder(ungroupedMemberIds, sessionOrderByAccount[``], list.byId, orderState), currentBlank !== void 0 && ungroupedMemberIds.includes(currentBlank) ? currentBlank : void 0);
      }, [currentBlank, list.byId, orderBy, orderState, sessionOrderByAccount, ungroupedMemberIds]);
      const orderedFlatSessionIds = (0, react.useMemo)(() => {
        return pinCurrentBlank(orderBy === `updated` ? orderByRecency(flatMemberIds, list.byId) : reconcileManualOrder(flatMemberIds, sessionOrderByAccount[FLAT_SESSION_ORDER_KEY], list.byId, orderState), currentBlank !== void 0 && flatMemberIds.includes(currentBlank) ? currentBlank : void 0);
      }, [currentBlank, flatMemberIds, list.byId, orderBy, orderState, sessionOrderByAccount]);
      const activeSessionOrders = (0, react.useMemo)(() => Object.fromEntries([...orderedWorkspaces.map((workspace) => [workspace.workspaceId, workspace.sessionIds]), [``, orderedUngroupedSessionIds], [FLAT_SESSION_ORDER_KEY, orderedFlatSessionIds]]), [orderedFlatSessionIds, orderedUngroupedSessionIds, orderedWorkspaces]);
      (0, react.useEffect)(() => {
        if (workspacePhase !== `ready`) return;
        actions.retainAccountKeys([``, FLAT_SESSION_ORDER_KEY, ...workspaces.map((workspace) => workspace.workspaceId)]);
      }, [actions.retainAccountKeys, workspacePhase, workspaces]);
      (0, react.useEffect)(() => {
        if (list.phase !== `ready` || workspaceReady || orderBy !== `manual` || currentBlank === void 0) return;
        const changed = {};
        for (const [key, ids] of Object.entries(activeSessionOrders)) {
          if (key !== `__flat_session_order__` && workspacePhase !== `ready`) continue;
          const saved = sessionOrderByAccount[key] ?? [];
          if (ids[0] !== currentBlank || saved[0] === currentBlank) continue;
          changed[key] = [currentBlank, ...saved.filter((id) => id !== currentBlank)];
        }
        if (Object.keys(changed).length > 0) actions.syncSessionOrders(changed);
      }, [actions.syncSessionOrders, activeSessionOrders, currentBlank, list.phase, orderBy, sessionOrderByAccount, workspacePhase, workspaceReady]);
      (0, react.useEffect)(() => {
        if (list.phase !== `ready` || !workspaceReady || orderBy !== `manual` || currentBlank === void 0) return;
        if (Object.entries(activeSessionOrders).some(([key, ids]) => ids[0] === currentBlank && sessionOrderByAccount[key]?.[0] !== currentBlank)) actions.syncSessionOrders(activeSessionOrders);
      }, [actions.syncSessionOrders, activeSessionOrders, currentBlank, list.phase, orderBy, sessionOrderByAccount, workspaceReady]);
      const saveSessionOrder = (accountKey, order) => {
        actions.setSessionOrder(accountKey, order, activeSessionOrders);
      };
      const [query, setQuery] = (0, react.useState)(``);
      const [searchExpanded, setSearchExpanded] = (0, react.useState)(false);
      const [searchSpacingMotionEnabled, setSearchSpacingMotionEnabled] = (0, react.useState)(false);
      const [searchOnExpand, setSearchOnExpand] = (0, react.useState)(false);
      const [lastSearchRequest, setLastSearchRequest] = (0, react.useState)(0);
      if (lastSearchRequest !== shortcutState.searchRequest) {
        setLastSearchRequest(shortcutState.searchRequest);
        if (shortcutState.searchRequest !== 0) {
          setSearchExpanded(true);
          setSearchSpacingMotionEnabled(wide);
          if (!wide) setSearchOnExpand(true);
        }
      }
      if (!wide && searchSpacingMotionEnabled) setSearchSpacingMotionEnabled(false);
      const changeSearchExpanded = (expanded) => {
        setSearchSpacingMotionEnabled(wide);
        setSearchExpanded(expanded);
      };
      const [revealSessionId, setRevealSessionId] = (0, react.useState)(void 0);
      const normalizedQuery = sanitizeSearchQuery(query).trim();
      const [remoteSearch, setRemoteSearch] = (0, react.useState)({ query: ``, status: `idle`, items: [], hasMore: false });
      const searchRoot = (0, react.useRef)(null);
      const searchInput = (0, react.useRef)(null);
      const { bindScrollerRef } = useSectionScroller();
      const focusSearch = (0, react.useCallback)(() => {
        searchInput.current?.focus({ preventScroll: true });
      }, []);
      const wsPickerOpen = shortcutState.addRequested;
      const wsPlusRef = (0, react.useRef)(null);
      const workspaceActionRequest = useWorkspaceActionRequest((value) => value);
      const openSearchResult = (sessionId) => {
        if (archivedSessionIds.includes(sessionId)) {
          notifyArchivedNotOpenable();
          return;
        }
        setRevealSessionId(sessionId);
        setQuery(``);
        changeSearchExpanded(false);
        open(sessionId);
      };
      const acknowledgeSessionReveal = (sessionId) => {
        setRevealSessionId((current) => current === sessionId ? void 0 : current);
      };
      (0, react.useEffect)(() => {
        if (normalizedQuery !== ``) setRevealSessionId(void 0);
      }, [normalizedQuery]);
      (0, react.useEffect)(() => {
        if (wide && searchOnExpand) {
          const timer = window.setTimeout(() => {
            focusSearch();
            setSearchOnExpand(false);
          }, EXPAND_SLIDE_MS);
          return () => {
            window.clearTimeout(timer);
          };
        }
      }, [wide, searchOnExpand, focusSearch]);
      (0, react.useEffect)(() => {
        if (shortcutState.searchRequest === 0) return;
        closeAddWorkspace();
        if (!wide || searchInput.current?.closest(`[inert]`)) {
          setSearchOnExpand(true);
          expandSidebar();
        } else focusSearch();
      }, [shortcutState.searchRequest, focusSearch]);
      (0, react.useEffect)(() => {
        if (!wide || !searchExpanded || searchOnExpand) return;
        focusSearch();
      }, [wide, searchExpanded, searchOnExpand, focusSearch]);
      (0, react.useEffect)(() => {
        if (!wide || !searchExpanded || searchOnExpand) return;
        const onClick = (event) => {
          if (!(event.target instanceof Node) || searchRoot.current?.contains(event.target) === true) return;
          searchInput.current?.blur();
          if (normalizedQuery !== ``) return;
          changeSearchExpanded(false);
        };
        document.addEventListener(`click`, onClick);
        return () => {
          document.removeEventListener(`click`, onClick);
        };
      }, [normalizedQuery, wide, searchExpanded, searchOnExpand]);
      (0, react.useEffect)(() => {
        if (normalizedQuery === ``) {
          setRemoteSearch({ query: ``, status: `idle`, items: [], hasMore: false });
          return;
        }
        const controller = new AbortController();
        setRemoteSearch({ query: normalizedQuery, status: `loading`, items: [], hasMore: false });
        const timer = window.setTimeout(() => {
          searchSessions(normalizedQuery, controller.signal).then((result) => {
            if (controller.signal.aborted) return;
            setRemoteSearch({ query: normalizedQuery, status: `ready`, items: result.items, hasMore: result.hasMore });
          }).catch(() => {
            if (controller.signal.aborted) return;
            setRemoteSearch({ query: normalizedQuery, status: `error`, items: [], hasMore: false });
          });
        }, SEARCH_DEBOUNCE_MS);
        return () => {
          window.clearTimeout(timer);
          controller.abort();
        };
      }, [normalizedQuery, searchSessions]);
      const onSessionUnarchive = (sessionId) => {
        unarchiveSession(sessionId).catch((reason) => {
          console.warn(`session unarchive rejected:`, reason);
        });
      };
      return (0, react_jsx_runtime.jsxs)(`div`, { className: clsx(WorkspaceBrowser_module_css_default.root, !wide && WorkspaceBrowser_module_css_default.rail), children: [(0, react_jsx_runtime.jsxs)(`div`, { className: clsx(WorkspaceBrowser_module_css_default.sectionHeader, wide && searchSpacingMotionEnabled && WorkspaceBrowser_module_css_default.searchSpacingMotion), "data-sidebar-workspace-header": ``, children: [wide && (0, react_jsx_runtime.jsx)(`span`, { className: clsx(WorkspaceBrowser_module_css_default.sectionLabel, WorkspaceBrowser_module_css_default.wide, searchExpanded && WorkspaceBrowser_module_css_default.sectionLabelHidden), children: groupBy === `flat` ? t2(`section.sessions`) : t2(`section.workspaces`) }), wide && (0, react_jsx_runtime.jsx)(`div`, { className: clsx(WorkspaceBrowser_module_css_default.searchSlot, searchExpanded && WorkspaceBrowser_module_css_default.searchSlotExpanded), children: (0, react_jsx_runtime.jsxs)(`div`, { ref: searchRoot, className: clsx(WorkspaceBrowser_module_css_default.search, searchExpanded && WorkspaceBrowser_module_css_default.searchExpanded), onClick: () => {
        closeAddWorkspace();
        changeSearchExpanded(true);
        focusSearch();
      }, children: [(0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Tooltip, { label: t2(`search`), shortcutKeys: searchShortcut?.keys, side: `bottom`, delayMs: 500, disabled: searchExpanded, portal: true, children: (0, react_jsx_runtime.jsx)(`button`, { type: `button`, className: WorkspaceBrowser_module_css_default.searchButton, "aria-label": t2(`search.sessions.aria`), "aria-keyshortcuts": searchShortcut?.aria, "aria-expanded": searchExpanded, onClick: () => {
        requestSearch();
      }, children: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconSearchOutlineRegular, { size: searchExpanded ? 11 : 14 }) }) }), (0, react_jsx_runtime.jsx)(`input`, { ref: searchInput, className: WorkspaceBrowser_module_css_default.searchInput, type: `text`, placeholder: t2(`search.placeholder`), maxLength: SEARCH_QUERY_MAX_CODE_UNITS, value: query, tabIndex: searchExpanded ? 0 : -1, onChange: (e2) => {
        setQuery(sanitizeSearchQuery(e2.target.value));
      }, onKeyDown: (e2) => {
        if (e2.key !== `Escape`) return;
        setQuery(``);
        changeSearchExpanded(false);
      } }), searchExpanded && (0, react_jsx_runtime.jsx)(`button`, { type: `button`, className: WorkspaceBrowser_module_css_default.clearButton, "aria-label": t2(`search.clear`), onClick: (e2) => {
        e2.stopPropagation();
        setQuery(``);
        changeSearchExpanded(false);
      }, children: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconCloseFillRegular, {}) })] }) }), (0, react_jsx_runtime.jsxs)(`div`, { className: clsx(WorkspaceBrowser_module_css_default.headerActions, wide && searchExpanded && WorkspaceBrowser_module_css_default.headerActionsHidden), children: [wide && (0, react_jsx_runtime.jsx)(ViewOptionsMenu, { groupBy, orderBy, archivedFilter, onGroupPick: actions.setGroupBy, onOrderPick: (mode) => {
        actions.setOrderBy(mode, activeSessionOrders);
      }, onArchivedFilterPick: actions.setArchivedFilter, t: t2 }), directoryFlowAvailable && (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Tooltip, { label: t2(`workspace.add`), shortcutKeys: addShortcut?.keys, side: `bottom`, delayMs: 500, portal: true, children: (0, react_jsx_runtime.jsx)(`button`, { ref: wsPlusRef, type: `button`, className: WorkspaceBrowser_module_css_default.iconButton, "aria-label": t2(`workspace.add`), "aria-keyshortcuts": addShortcut?.aria, onClick: () => {
        requestAddWorkspace();
      }, children: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconProjectAddOutlineRegular, { size: wide ? 16 : 18 }) }) })] }), (0, react_jsx_runtime.jsx)(WorkspacePickFlow, { t: t2, open: wsPickerOpen, anchorRef: wsPlusRef, useWorkspaces, createWorkspace, useDirectoryFlow, renderDirectoryFlow: (owner) => renderSlot(`sidebar.workspaces.directoryFlow`, owner), addOnly: true, onBusyChange: setDirectoryBusy, side: `right`, onPick: (workspaceId) => {
        closeAddWorkspace();
        startSession(workspaceId, { clearPreviousDraft: false });
      }, onClose: () => {
        closeAddWorkspace();
      } })] }), !wide && (0, react_jsx_runtime.jsx)(`div`, { className: WorkspaceBrowser_module_css_default.search, children: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Tooltip, { label: t2(`search`), shortcutKeys: searchShortcut?.keys, portal: true, children: (0, react_jsx_runtime.jsx)(`button`, { type: `button`, className: WorkspaceBrowser_module_css_default.searchButton, "aria-label": t2(`search.sessions.aria`), "aria-keyshortcuts": searchShortcut?.aria, onClick: () => {
        requestSearch();
      }, children: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconSearchOutlineRegular, { size: 18 }) }) }) }), (0, react_jsx_runtime.jsx)(`div`, { ref: wide ? bindScrollerRef : void 0, className: WorkspaceBrowser_module_css_default.listArea, "data-sidebar-list-area": ``, children: wide && (normalizedQuery !== `` ? (0, react_jsx_runtime.jsx)(SearchResults, { usePanelInfo, useSessionAccess, useSessions, useSessionStatus, open: openSearchResult, onUnarchive: onSessionUnarchive, workspaces, archivedSessionIds, archivedFilter, query: normalizedQuery, remote: remoteSearch, resultLimit: searchResultLimit, t: t2 }) : groupBy === `flat` ? (0, react_jsx_runtime.jsx)(FlatList, { useSessionAccess, usePanelInfo, list, sessionIds: orderedFlatSessionIds, rowState, onLeaveArchivedOnly: leaveArchivedOnly, workspaceReady, animationResetKey: `${groupBy}/${orderBy}/${archivedFilter}`, useSessionStatus, open: guardedOpen, onSessionRenameRequest: requestSessionRename, renderSlot, renderFactorySlot, useContextMenu, useContextMenuTarget, setSessionOrder: saveSessionOrder, revealSessionId, onSessionRevealed: acknowledgeSessionReveal, home, t: t2 }) : (0, react_jsx_runtime.jsx)(SessionTree, { useSessionAccess, useWorkspaceAccess, usePanelInfo, list, shortcuts, useSessionStatus, onSessionRenameRequest: requestSessionRename, renderSlot, renderFactorySlot, useContextMenu, useContextMenuTarget, workspaces: orderedWorkspaces, ungroupedSessionIds: orderedUngroupedSessionIds, workspaceReady, nestWorkspaces: groupBy === `workspace-tree`, animationResetKey: `${groupBy}/${orderBy}/${archivedFilter}`, groupExpansion, setGroupExpanded: actions.setGroupExpanded, setSessionOrder: saveSessionOrder, rowState, onLeaveArchivedOnly: leaveArchivedOnly, startSession, open: guardedOpen, insertWorkspaceBefore, revealSessionId, onSessionRevealed: acknowledgeSessionReveal, home, t: t2 })) }), workspaceActionRequest !== null && (0, react_jsx_runtime.jsx)(WorkspaceDialogs, { request: workspaceActionRequest, workspaces, renameWorkspace, deleteWorkspace, settleWorkspaceAction, t: t2 }, `${workspaceActionRequest.action}/${workspaceActionRequest.workspaceId}`)] });
    }
    function ArchiveSessionRowButton({ sessionId, useArchived, useSessionAccess, archiveSession, unarchiveSession, t: t2 }) {
      const archived = useArchived((set) => set.has(sessionId));
      if (!useSessionAccess(sessionId, archived ? `workspace/unarchiveSession` : `workspace/archiveSession`)) return null;
      return (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Tooltip, { label: t2(archived ? `actions.unarchive` : `actions.archive`), side: `bottom`, align: `end`, delayMs: 500, portal: true, children: (0, react_jsx_runtime.jsx)(`button`, { type: `button`, className: Rows_module_css_default.iconButton, "aria-label": t2(archived ? `menu.unarchiveSession` : `menu.archiveSession`), onClick: () => {
        (archived ? unarchiveSession : archiveSession)(sessionId);
      }, children: archived ? (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconUnarchiveOutlineRegular, { size: 14 }) : (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconArchiveOutlineRegular, { size: 14 }) }) });
    }
    function SessionArchiveConfirmDialog({ useArchiveRequest, settleSessionArchive, stopAndArchiveSession, t: t2 }) {
      const request = useArchiveRequest((pending) => pending);
      if (request === null) return null;
      return (0, react_jsx_runtime.jsx)(ArchiveConfirmForm, { request, stopAndArchiveSession, onSettle: settleSessionArchive, t: t2 }, request.sessionId);
    }
    function ArchiveConfirmForm({ request, stopAndArchiveSession, onSettle, t: t2 }) {
      const [archiving, setArchiving] = (0, react.useState)(false);
      const [error, setError] = (0, react.useState)(null);
      const close = () => {
        if (archiving) return;
        onSettle();
      };
      const confirm = () => {
        setArchiving(true);
        setError(null);
        stopAndArchiveSession(request.sessionId).then(() => {
          setArchiving(false);
          onSettle();
        }).catch((reason) => {
          setArchiving(false);
          setError(reason instanceof Error ? reason.message : String(reason));
        });
      };
      return (0, react_jsx_runtime.jsxs)(_deepseek_ai_dsh_client_ui_primitives.Modal, { open: true, onClose: close, closeLabel: t2(`close`), title: t2(`archive.confirm.title`), description: t2(`archive.confirm.desc`, { title: request.displayTitle }), footer: (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [(0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Button, { variant: `outline`, disabled: archiving, onClick: close, children: t2(`cancel`) }), (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Button, { variant: `outline`, className: WorkspaceBrowser_module_css_default.deleteAction, disabled: archiving, onClick: confirm, children: t2(`archive.confirm.action`) })] }), children: [(0, react_jsx_runtime.jsx)(`ul`, { className: WorkspaceBrowser_module_css_default.archiveActivity, "aria-label": t2(`archive.confirm.activity`), children: request.activity.map((entry, index) => (0, react_jsx_runtime.jsx)(`li`, { children: activityLine(entry, t2) }, `${entry.kind}-${String(index)}`)) }), archiving && (0, react_jsx_runtime.jsx)(`div`, { className: WorkspaceBrowser_module_css_default.deleteStatus, role: `status`, children: t2(`archive.confirm.pending`) }), error !== null && (0, react_jsx_runtime.jsx)(`div`, { className: WorkspaceBrowser_module_css_default.renameError, role: `alert`, children: error })] });
    }
    function activityLine(entry, t2) {
      const items = entry.items ?? [];
      const n2 = items.length;
      const names = items.map((item) => item.label ?? item.id).join(t2(`archive.confirm.listSeparator`));
      const plural = n2 === 1 ? `one` : `other`;
      switch (entry.kind) {
        case `turn`:
          return t2(`archive.confirm.turn`);
        case `subagent`:
          return t2(`archive.confirm.subagents.${plural}`, { n: n2, names });
        case `job`:
          return t2(`archive.confirm.jobs.${plural}`, { n: n2, names });
        case `schedule`:
          return t2(`archive.confirm.schedules.${plural}`, { n: n2, names });
        default:
          return t2(`archive.confirm.other.${plural}`, { kind: entry.kind, n: n2 });
      }
    }
    function derive(source, project) {
      let seen;
      let value;
      return { getSnapshot: () => {
        const snapshot = source.getSnapshot();
        if (value === void 0 || snapshot !== seen) {
          seen = snapshot;
          value = project(snapshot);
        }
        return value;
      }, subscribe: (listener) => source.subscribe(listener) };
    }
    function registerSessionMenus(ctx, actions) {
      const t2 = ctx.locale.bind(`workspace`);
      const register = (id, order, endpoints, resolve) => {
        ctx.effect(() => ctx.contextMenus.register({ id: `session.${id}`, target: `session`, order, observe: ({ sessionId }) => [ctx.workspaces.list, ctx.locale, ...endpoints.map((action) => ctx.remoteAccess.source(`session`, sessionId, action))], resolve }), `ui-workspace: ${id} menu`);
      };
      const allowed = (target, action) => ctx.remoteAccess.source(`session`, target.sessionId, action).getSnapshot();
      const archived = (target) => ctx.workspaces.list.getSnapshot().archivedSessionIds.includes(target.sessionId);
      register(`pin`, 100, [`workspace/pinSession`, `workspace/unpinSession`], (target) => {
        const pinned = ctx.workspaces.list.getSnapshot().pinnedSessionIds.includes(target.sessionId);
        if (archived(target) || !allowed(target, pinned ? `workspace/unpinSession` : `workspace/pinSession`)) return [];
        return [{ id: `pin`, label: t2(pinned ? `menu.unpinSession` : `menu.pinSession`), icon: { key: pinned ? `workspace.unpin` : `workspace.pin` }, run: () => {
          (pinned ? actions.unpinSession : actions.pinSession)(target.sessionId);
        } }];
      });
      register(`rename`, 200, [`session/rename`], (target) => allowed(target, `session/rename`) ? [{ id: `rename`, label: t2(`rename`), icon: { key: `workspace.rename` }, commandId: `session.rename`, run: () => {
        actions.requestSessionRename(target.sessionId, target.displayTitle);
      } }] : []);
      register(`fork`, 300, [`session/fork`], (target) => allowed(target, `session/fork`) ? [{ id: `fork`, label: t2(`menu.fork`), icon: { key: `workspace.fork` }, commandId: `session.fork`, run: () => {
        actions.forkSession(target.sessionId);
      } }] : []);
      register(`id`, 450, [], (target) => [{ id: `copy`, label: t2(`menu.sessionId`), icon: { key: `workspace.copy` }, separatorBefore: true, run: () => actions.copySessionId(target.sessionId) }]);
      register(`archive`, 600, [`workspace/archiveSession`, `workspace/unarchiveSession`], (target) => {
        const restoring = archived(target);
        if (!allowed(target, restoring ? `workspace/unarchiveSession` : `workspace/archiveSession`)) return [];
        return [{ id: `archive`, label: t2(restoring ? `menu.unarchiveSession` : `menu.archiveSession`), icon: { key: restoring ? `workspace.unarchive` : `workspace.archive` }, separatorBefore: true, afterContent: true, ...restoring ? {} : { commandId: `session.archive` }, run: () => {
          (restoring ? actions.unarchiveSession : actions.archiveSession)(target.sessionId);
        } }];
      });
    }
    function usePinState({ sessionId, usePinned, useArchived, useSessionAccess }) {
      const pinned = usePinned((set) => set.has(sessionId));
      return { pinned, archived: useArchived((archived) => archived.has(sessionId)), allowed: useSessionAccess(sessionId, pinned ? `workspace/unpinSession` : `workspace/pinSession`) };
    }
    function PinSessionRowButton(props) {
      const { sessionId, pinSession, unpinSession, t: t2 } = props;
      const { pinned, archived, allowed } = usePinState(props);
      if (archived || !allowed) return null;
      return (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Tooltip, { label: t2(pinned ? `actions.unpin` : `actions.pin`), side: `bottom`, align: `end`, delayMs: 500, portal: true, children: (0, react_jsx_runtime.jsx)(`button`, { type: `button`, className: clsx(Rows_module_css_default.iconButton, pinned && Rows_module_css_default.pinnedAction), "aria-label": t2(pinned ? `menu.unpinSession` : `menu.pinSession`), onClick: () => {
        (pinned ? unpinSession : pinSession)(sessionId);
      }, children: pinned ? (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconPinFillRegular, { size: 14 }) : (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconPinOutlineRegular, { size: 14 }) }) });
    }
    function SessionRenameDialog({ useRenameRequest, settleSessionRename, renameSession, t: t2 }) {
      const request = useRenameRequest((pending) => pending);
      if (request === null) return null;
      return (0, react_jsx_runtime.jsx)(RenameForm, { request, renameSession, onSettle: settleSessionRename, t: t2 }, request.sessionId);
    }
    function RenameForm({ request, renameSession, onSettle, t: t2 }) {
      const [draft, setDraft] = (0, react.useState)(request.currentTitle);
      const [renaming, setRenaming] = (0, react.useState)(false);
      const [error, setError] = (0, react.useState)(null);
      const composingRef = (0, react.useRef)(false);
      const trimmed = draft.trim();
      const blocked = renaming || trimmed === ``;
      const close = () => {
        if (renaming) return;
        onSettle();
      };
      const confirm = () => {
        if (blocked) return;
        setRenaming(true);
        setError(null);
        renameSession(request.sessionId, trimmed).then(() => {
          setRenaming(false);
          onSettle();
        }).catch((reason) => {
          setRenaming(false);
          setError(reason instanceof Error ? reason.message : String(reason));
        });
      };
      return (0, react_jsx_runtime.jsxs)(_deepseek_ai_dsh_client_ui_primitives.Modal, { open: true, onClose: close, closeLabel: t2(`close`), title: t2(`rename.session.title`), footer: (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [(0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Button, { variant: `outline`, disabled: renaming, onClick: close, children: t2(`cancel`) }), (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Button, { variant: `primary`, disabled: blocked, onClick: confirm, children: t2(`rename`) })] }), children: [(0, react_jsx_runtime.jsx)(`input`, { className: WorkspaceBrowser_module_css_default.renameInput, value: draft, "aria-label": t2(`field.sessionName`), "data-modal-autofocus": true, disabled: renaming, onFocus: (e2) => {
        e2.target.select();
      }, onChange: (e2) => {
        setDraft(e2.target.value);
        setError(null);
      }, onCompositionStart: () => {
        composingRef.current = true;
      }, onCompositionEnd: () => {
        composingRef.current = false;
      }, onKeyDown: (e2) => {
        if (e2.key === `Enter` && !composingRef.current) {
          e2.preventDefault();
          confirm();
        }
      } }), error !== null && (0, react_jsx_runtime.jsx)(`div`, { className: WorkspaceBrowser_module_css_default.renameError, role: `alert`, children: error })] });
    }
    function RowActionToast({ useToast, dismissToast, renderSlot }) {
      const notice = useToast((current) => current);
      if (notice === null) return null;
      return renderSlot(`workspace.toast`, { ...notice, dismissToast }, { entryKey: notice.kind });
    }
    function ToastEntry(props) {
      const { dismissToast, display, t: t2, renderFactorySlot, seq } = props;
      return renderFactorySlot(`workspace.toast.content`, { ...display(props, t2, dismissToast), seq, onDone: dismissToast });
    }
    function ArchiveToastEntry(props) {
      const { dismissToast, display, filterAction, useStore, t: t2, renderFactorySlot, seq } = props;
      const archivedVisible = useStore((state) => (state.archivedFilter ?? `default`) !== "default");
      const fields = display(props, t2, dismissToast);
      return renderFactorySlot(`workspace.toast.content`, { ...fields, actions: [...fields.actions ?? [], ...archivedVisible ? [] : [filterAction(t2, dismissToast)]], seq, onDone: dismissToast });
    }
    function WorkspaceToast({ seq, text, tone, holdMs, actions, onDone }) {
      return (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Toast, { text, onDone, ...tone === `success` ? { tone: `success` } : {}, ...tone === `warning` ? { icon: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconWarningOutlineRegular, {}) } : {}, ...holdMs === void 0 ? {} : { holdMs }, ...actions === void 0 ? {} : { actions } }, seq);
    }
    function registerToasts(ctx, viewStore, actions) {
      const archiveFilterAction = (t2, dismiss) => ({ prefix: t2(`toast.archivedOr`), label: t2(`toast.archivedFilter`), onClick: () => {
        dismiss();
        actions.showArchived();
      } });
      ctx.slots.registerFactory({ name: `workspace.toast.content`, scope: `root` }, WorkspaceToast);
      ctx.slots.inject(`workspace.toast`, function* () {
        yield ctx.slots.register({ name: `workspace.toast`, key: `sessionIdCopied`, locale: `workspace`, inject: () => ({ display: (_notice, t2) => ({ text: t2(`toast.sessionIdCopied`), tone: `success` }) }) }, ToastEntry);
        yield ctx.slots.register({ name: `workspace.toast`, key: `sessionIdCopyFailed`, locale: `workspace`, inject: () => ({ display: (_notice, t2) => ({ text: t2(`toast.sessionIdCopyFailed`), tone: `warning` }) }) }, ToastEntry);
        yield ctx.slots.register({ name: `workspace.toast`, key: `pinFailed`, locale: `workspace`, inject: () => ({ display: (_notice, t2) => ({ text: t2(`toast.pinFailed`), tone: `warning` }) }) }, ToastEntry);
        yield ctx.slots.register({ name: `workspace.toast`, key: `unpinFailed`, locale: `workspace`, inject: () => ({ display: (_notice, t2) => ({ text: t2(`toast.unpinFailed`), tone: `warning` }) }) }, ToastEntry);
        yield ctx.slots.register({ name: `workspace.toast`, key: `archivedNotOpenable`, locale: `workspace`, inject: () => ({ display: (_notice, t2) => ({ text: t2(`toast.archivedNotOpenable`), tone: `warning` }) }) }, ToastEntry);
        yield ctx.slots.register({ name: `workspace.toast`, key: `defaultWorkspaceFailed`, locale: `workspace`, inject: () => ({ display: (_notice, t2) => ({ text: t2(`defaultWorkspace.failed`), tone: `warning` }) }) }, ToastEntry);
        yield ctx.slots.register({ name: `workspace.toast`, key: `shortcutForkFailed`, locale: `workspace`, inject: () => ({ display: (notice, t2) => ({ text: t2(notice.reason === `unavailable` ? `shortcut.noCompletedTurn` : `shortcut.forkFailed`), tone: `plain` }) }) }, ToastEntry);
        yield ctx.slots.register({ name: `workspace.toast`, key: `createFailed`, locale: `workspace`, inject: () => ({ display: (notice, t2) => ({ text: t2(`toast.createFailed`, { message: notice.message }), tone: `warning`, holdMs: 6e3 }) }) }, ToastEntry);
        yield ctx.slots.register({ name: `workspace.toast`, key: `forkRequiresOpen`, locale: `workspace`, inject: () => ({ display: (notice, t2, dismiss) => ({ text: t2(`toast.forkRequiresOpen`), tone: `warning`, holdMs: 6e3, actions: [{ label: t2(`toast.openForkSource`), onClick: () => {
          dismiss();
          actions.openForkSource(notice.sessionId);
        } }] }) }) }, ToastEntry);
        for (const key of [`archived`, `stoppedAndArchived`]) yield ctx.slots.register({ name: `workspace.toast`, key, locale: `workspace`, store: viewStore, inject: () => ({ display: (notice, t2, dismiss) => ({ text: notice.message ?? t2(`toast.${notice.kind}`), tone: notice.tone ?? `success`, holdMs: 6e3, actions: [{ label: t2(`toast.archivedUndo`), onClick: () => {
          dismiss();
          actions.undoArchive(notice.sessionId);
        } }] }), filterAction: archiveFilterAction }) }, ArchiveToastEntry);
      });
    }
    const zh = { "defaultWorkspace.failed": `\u65E0\u6CD5\u521B\u5EFA\u9ED8\u8BA4\u5DE5\u4F5C\u533A\uFF0C\u8BF7\u901A\u8FC7\u201C\u9009\u62E9\u5DE5\u4F5C\u533A\u201D\u9009\u62E9\u6587\u4EF6\u5939`, "draft.workspaceRequired": `\u8BF7\u5148\u9009\u62E9\u5DE5\u4F5C\u533A`, "draft.initializationFailed": `\u6682\u65F6\u65E0\u6CD5\u586B\u5165\u8349\u7A3F\uFF0C\u8BF7\u7A0D\u540E\u91CD\u8BD5`, "group.ungrouped": `\u672A\u5206\u7EC4`, "session.new": `\u65B0\u4F1A\u8BDD`, "session.untitled": `\u672A\u547D\u540D`, "shortcut.noSession": `\u8BF7\u5148\u9009\u62E9\u4E00\u4E2A\u4F1A\u8BDD`, "shortcut.noPicker": `\u76EE\u5F55\u9009\u62E9\u5668\u4E0D\u53EF\u7528`, "shortcut.directoryBusy": `\u6B63\u5728\u9009\u62E9\u6216\u6DFB\u52A0\u5DE5\u4F5C\u533A`, "shortcut.noCompletedTurn": `\u5F53\u524D\u4F1A\u8BDD\u6CA1\u6709\u5DF2\u7ED3\u675F\u7684\u8F6E\u6B21`, "shortcut.forkFailed": `\u65E0\u6CD5\u5206\u53C9\u4F1A\u8BDD\uFF0C\u8BF7\u91CD\u8BD5`, "section.workspaces": `\u5DE5\u4F5C\u533A`, "section.sessions": `\u4F1A\u8BDD`, "viewOptions.label": `\u89C6\u56FE\u9009\u9879`, "groupBy.label": `\u5206\u7EC4\u65B9\u5F0F`, "groupBy.workspace": `\u6309\u5DE5\u4F5C\u533A`, "groupBy.workspaceTree": `\u6309\u5DE5\u4F5C\u533A\u6811`, "groupBy.flat": `\u5355\u5217\u8868`, "orderBy.label": `\u6392\u5E8F\u65B9\u5F0F`, "orderBy.manual": `\u624B\u52A8\u6392\u5E8F`, "orderBy.updated": `\u6700\u8FD1\u66F4\u65B0`, "filterBy.label": `\u7B5B\u9009\u4F1A\u8BDD`, "viewOptions.hideArchived": `\u9690\u85CF\u5DF2\u5F52\u6863`, "viewOptions.showArchived": `\u5168\u90E8\u5BF9\u8BDD\uFF08\u663E\u793A\u5DF2\u5F52\u6863\uFF09`, "viewOptions.onlyArchived": `\u4EC5\u663E\u793A\u5DF2\u5F52\u6863`, "sessions.expand": `\u5C55\u5F00\u5176\u4F59 {n} \u4E2A\u4F1A\u8BDD`, "sessions.collapse": `\u6536\u8D77`, "sessions.children": `\u5B50\u4F1A\u8BDD`, "empty.none": `\u6682\u65E0\u4F1A\u8BDD`, "empty.noneArchived": `\u6682\u65E0\u5DF2\u5F52\u6863\u4F1A\u8BDD`, "empty.viewOthers": `\u67E5\u770B\u5176\u4ED6\u4F1A\u8BDD`, "empty.noMatches": `\u65E0\u5339\u914D\u7ED3\u679C`, "workspace.add": `\u6DFB\u52A0\u5DE5\u4F5C\u533A`, "search.sessions.aria": `\u641C\u7D22\u4F1A\u8BDD`, "search.placeholder": `\u641C\u7D22\u4F1A\u8BDD\u540D\u79F0`, "search.clear": `\u6E05\u9664\u641C\u7D22`, "search.results.aria": `\u641C\u7D22\u7ED3\u679C`, "search.pending": `\u6B63\u5728\u641C\u7D22\u4F1A\u8BDD\u5386\u53F2\u2026`, "search.noMatches": `\u65E0\u5339\u914D\u4F1A\u8BDD`, "search.hasMore": `\u4EC5\u663E\u793A\u524D {n} \u6761\u7ED3\u679C\uFF0C\u8BF7\u7F29\u5C0F\u641C\u7D22\u8303\u56F4\u3002`, "menu.addWorkspace": `\u6DFB\u52A0\u5DE5\u4F5C\u533A\u2026`, "picker.loading": `\u6B63\u5728\u52A0\u8F7D\u5DE5\u4F5C\u533A\u2026`, "conflict.named": `\u5DF2\u5B58\u5728\u540D\u4E3A\u201C{name}\u201D\u7684\u5DE5\u4F5C\u533A\u3002`, "folderError.title": `\u65E0\u6CD5\u6253\u5F00\u6587\u4EF6\u5939`, "folderError.retry": `\u91CD\u65B0\u9009\u62E9`, "rename": `\u91CD\u547D\u540D`, "rename.workspace.title": `\u91CD\u547D\u540D\u5DE5\u4F5C\u533A`, "rename.session.title": `\u91CD\u547D\u540D\u4F1A\u8BDD`, "field.workspaceName": `\u5DE5\u4F5C\u533A\u540D\u79F0`, "field.sessionName": `\u4F1A\u8BDD\u540D\u79F0`, "delete.workspace": `\u5220\u9664\u5DE5\u4F5C\u533A`, "delete.desc": `\u5C06\u628A\u201C{name}\u201D\u4ECE\u5DE5\u4F5C\u533A\u5217\u8868\u4E2D\u79FB\u9664\u3002\u6587\u4EF6\u5939\u4E0E\u4F1A\u8BDD\u8BB0\u5F55\u4F1A\u4FDD\u7559\uFF0C\u5176\u4F1A\u8BDD\u5C06\u663E\u793A\u5728\u201C\u672A\u5206\u7EC4\u201D\u4E0B\u3002`, "delete.pending": `\u6B63\u5728\u5220\u9664\u5DE5\u4F5C\u533A\u2026`, "menu.fork": `\u5206\u53C9\u4F1A\u8BDD`, "menu.archiveSession": `\u5F52\u6863\u4F1A\u8BDD`, "menu.unarchiveSession": `\u53D6\u6D88\u5F52\u6863`, "menu.pinSession": `\u7F6E\u9876\u4F1A\u8BDD`, "menu.unpinSession": `\u53D6\u6D88\u7F6E\u9876`, "menu.sessionId": `\u590D\u5236 Session ID`, "toast.sessionIdCopied": `Session ID \u5DF2\u590D\u5236`, "toast.sessionIdCopyFailed": `\u590D\u5236\u5931\u8D25\uFF0C\u8BF7\u91CD\u8BD5`, "row.archived": `\u5DF2\u5F52\u6863`, "row.pinned": `\u5DF2\u7F6E\u9876`, "toast.archivedNotOpenable": `\u5DF2\u5F52\u6863\u5BF9\u8BDD\u6682\u65F6\u65E0\u6CD5\u67E5\u770B\uFF0C\u8BF7\u53D6\u6D88\u5F52\u6863\u540E\u67E5\u770B`, "toast.archived": `\u4F1A\u8BDD\u5DF2\u5F52\u6863\uFF0C\u53EF`, "toast.stoppedAndArchived": `\u5DF2\u505C\u6B62\u5E76\u5F52\u6863\uFF0C\u53EF`, "archive.confirm.title": `\u505C\u6B62\u5E76\u5F52\u6863\u6B64\u4F1A\u8BDD\uFF1F`, "archive.confirm.desc": `\u201C{title}\u201D\u4ECD\u6709\u6B63\u5728\u8FDB\u884C\u7684\u5DE5\u4F5C\u3002\u5F52\u6863\u4F1A\u5148\u505C\u6B62\u8FD9\u4E9B\u5DE5\u4F5C\uFF1B\u4E4B\u540E\u53EF\u5728\u4FA7\u680F\u7B5B\u9009\u201C\u5168\u90E8\u5BF9\u8BDD\uFF08\u663E\u793A\u5DF2\u5F52\u6863\uFF09\u201D\u4E2D\u6062\u590D\u4F1A\u8BDD\uFF0C\u88AB\u505C\u6B62\u7684\u5DE5\u4F5C\u4E0D\u4F1A\u81EA\u52A8\u7EE7\u7EED\u3002`, "archive.confirm.activity": `\u5C06\u88AB\u505C\u6B62\u7684\u5DE5\u4F5C`, "archive.confirm.turn": `\u8FDB\u884C\u4E2D\u7684\u56DE\u5408`, "archive.confirm.subagents.one": `{n} \u4E2A\u8FD0\u884C\u4E2D\u7684\u5B50\u667A\u80FD\u4F53\uFF1A{names}`, "archive.confirm.subagents.other": `{n} \u4E2A\u8FD0\u884C\u4E2D\u7684\u5B50\u667A\u80FD\u4F53\uFF1A{names}`, "archive.confirm.jobs.one": `{n} \u4E2A\u540E\u53F0\u4EFB\u52A1\uFF1A{names}`, "archive.confirm.jobs.other": `{n} \u4E2A\u540E\u53F0\u4EFB\u52A1\uFF1A{names}`, "archive.confirm.schedules.one": `{n} \u6761\u5B9A\u65F6\u63D0\u9192\uFF1A{names}`, "archive.confirm.schedules.other": `{n} \u6761\u5B9A\u65F6\u63D0\u9192\uFF1A{names}`, "archive.confirm.other.one": `{n} \u9879\u5176\u4ED6\u5DE5\u4F5C\uFF08{kind}\uFF09`, "archive.confirm.other.other": `{n} \u9879\u5176\u4ED6\u5DE5\u4F5C\uFF08{kind}\uFF09`, "archive.confirm.listSeparator": `\u3001`, "archive.confirm.action": `\u505C\u6B62\u5E76\u5F52\u6863`, "archive.confirm.pending": `\u6B63\u5728\u505C\u6B62\u5E76\u5F52\u6863\u2026`, "toast.archivedUndo": `\u64A4\u9500`, "toast.archivedOr": `\u6216`, "toast.archivedFilter": `\u7B5B\u9009\u5DF2\u5F52\u6863\u4F1A\u8BDD`, "toast.pinFailed": `\u7F6E\u9876\u5931\u8D25\uFF0C\u8BF7\u7A0D\u540E\u91CD\u8BD5`, "toast.unpinFailed": `\u53D6\u6D88\u7F6E\u9876\u5931\u8D25\uFF0C\u8BF7\u7A0D\u540E\u91CD\u8BD5`, "toast.createFailed": `\u65B0\u5EFA\u4F1A\u8BDD\u5931\u8D25\uFF1A{message}`, "toast.forkRequiresOpen": `\u8BF7\u5148\u6253\u5F00\u539F\u4F1A\u8BDD\u5B8C\u6210\u8FC1\u79FB\uFF0C\u518D\u521B\u5EFA\u5206\u652F`, "toast.openForkSource": `\u6253\u5F00\u539F\u4F1A\u8BDD`, "sessions.count.one": `{n} \u4E2A\u4F1A\u8BDD`, "sessions.count.other": `{n} \u4E2A\u4F1A\u8BDD`, "actions.workspace.aria": `\u5DE5\u4F5C\u533A\u201C{name}\u201D\u7684\u64CD\u4F5C`, "actions.session.aria": `\u4F1A\u8BDD\u201C{name}\u201D\u7684\u64CD\u4F5C`, "actions.archive": `\u5F52\u6863\u4F1A\u8BDD`, "actions.unarchive": `\u53D6\u6D88\u5F52\u6863`, "actions.pin": `\u7F6E\u9876\u4F1A\u8BDD`, "actions.unpin": `\u53D6\u6D88\u7F6E\u9876`, "actions.newSession": `\u65B0\u4F1A\u8BDD`, "actions.newSession.aria": `\u5728\u201C{name}\u201D\u4E2D\u65B0\u5EFA\u4F1A\u8BDD`, "status.running": `\u8FDB\u884C\u4E2D`, "status.subagentsRunning.one": `{n} \u4E2A\u5B50\u667A\u80FD\u4F53\u8FD0\u884C\u4E2D`, "status.subagentsRunning.other": `{n} \u4E2A\u5B50\u667A\u80FD\u4F53\u8FD0\u884C\u4E2D`, "status.idle": `\u7A7A\u95F2`, "status.waitingApproval": `\u7B49\u5F85\u5BA1\u6279`, "status.planReview": `\u8BA1\u5212\u5F85\u5BA1`, "status.waitingAnswer": `\u7B49\u5F85\u56DE\u7B54`, "status.compact.approval": `\u5F85\u5BA1\u6279`, "status.compact.planReview": `\u8BA1\u5212\u5F85\u5BA1`, "status.compact.answer": `\u5F85\u56DE\u7B54`, "status.completed": `\u5DF2\u5B8C\u6210`, "hover.created": `\u521B\u5EFA\u4E8E {time}`, "hover.copied": `\u5DF2\u590D\u5236`, "date.ymd": `{y}\u5E74{m}\u6708{d}\u65E5`, "time.now": `\u521A\u521A`, "time.minutes": `{n}\u5206\u949F`, "time.hours": `{n}\u5C0F\u65F6`, "time.days": `{n}\u5929`, "time.months": `{n}\u4E2A\u6708`, "time.years": `{n}\u5E74`, "time.ago": `{t}\u524D` };
    const en2 = { "defaultWorkspace.failed": `Unable to create default workspace. Use Choose workspace to select a folder.`, "draft.workspaceRequired": `Choose a workspace first.`, "draft.initializationFailed": `Could not fill the draft. Please try again shortly.`, "group.ungrouped": `Ungrouped`, "session.new": `New Session`, "session.untitled": `Untitled`, "shortcut.noSession": `Select a session first`, "shortcut.noPicker": `Directory picker unavailable`, "shortcut.directoryBusy": `Selecting or adding a workspace`, "shortcut.noCompletedTurn": `This session has no completed turn`, "shortcut.forkFailed": `Could not fork the session. Try again.`, "section.workspaces": `Workspaces`, "section.sessions": `Sessions`, "viewOptions.label": `View options`, "groupBy.label": `Group by`, "groupBy.workspace": `WorkSpace`, "groupBy.workspaceTree": `Workspace Tree`, "groupBy.flat": `In one list`, "orderBy.label": `Order by`, "orderBy.manual": `Manual`, "orderBy.updated": `Last updated`, "filterBy.label": `Filter sessions`, "viewOptions.hideArchived": `Hide archived`, "viewOptions.showArchived": `All conversations (show archived)`, "viewOptions.onlyArchived": `Archived only`, "sessions.expand": `Show {n} more sessions`, "sessions.collapse": `Show less`, "sessions.children": `Child sessions`, "empty.none": `No sessions yet`, "empty.noneArchived": `No archived sessions yet`, "empty.viewOthers": `View other sessions`, "empty.noMatches": `No matches`, "workspace.add": `Add workspace`, "search.sessions.aria": `Search sessions`, "search.placeholder": `Search session names`, "search.clear": `Clear search`, "search.results.aria": `Search results`, "search.pending": `Searching session history\u2026`, "search.noMatches": `No matching sessions`, "search.hasMore": `Showing the first {n} results. Narrow your search.`, "menu.addWorkspace": `Add workspace\u2026`, "picker.loading": `Loading workspaces\u2026`, "conflict.named": `A workspace named \u201C{name}\u201D already exists.`, "folderError.title": `Couldn\u2019t open folder`, "folderError.retry": `Choose again`, "rename": `Rename`, "rename.workspace.title": `Rename workspace`, "rename.session.title": `Rename session`, "field.workspaceName": `Workspace name`, "field.sessionName": `Session name`, "delete.workspace": `Delete workspace`, "delete.desc": `This removes \u201C{name}\u201D from the workspace list. The folder and session logs will be kept. Its sessions will appear under Ungrouped.`, "delete.pending": `Deleting workspace\u2026`, "menu.fork": `Fork session`, "menu.archiveSession": `Archive session`, "menu.unarchiveSession": `Unarchive session`, "menu.pinSession": `Pin session`, "menu.unpinSession": `Unpin session`, "menu.sessionId": `Copy Session ID`, "toast.sessionIdCopied": `Session ID copied`, "toast.sessionIdCopyFailed": `Copy failed. Try again.`, "row.archived": `Archived`, "row.pinned": `Pinned`, "toast.archivedNotOpenable": `Archived sessions cannot be opened. Unarchive it to view.`, "toast.archived": `Session archived. You can `, "toast.stoppedAndArchived": `Session stopped and archived. You can `, "archive.confirm.title": `Stop and archive this session?`, "archive.confirm.desc": `\u201C{title}\u201D still has work in progress. Archiving stops it first; you can restore the session later from the \u201CAll conversations (show archived)\u201D filter in the sidebar, and the stopped work will not resume on its own.`, "archive.confirm.activity": `Work that will be stopped`, "archive.confirm.turn": `The turn in progress`, "archive.confirm.subagents.one": `{n} running subagent: {names}`, "archive.confirm.subagents.other": `{n} running subagents: {names}`, "archive.confirm.jobs.one": `{n} background job: {names}`, "archive.confirm.jobs.other": `{n} background jobs: {names}`, "archive.confirm.schedules.one": `{n} scheduled reminder: {names}`, "archive.confirm.schedules.other": `{n} scheduled reminders: {names}`, "archive.confirm.other.one": `{n} other item of work ({kind})`, "archive.confirm.other.other": `{n} other items of work ({kind})`, "archive.confirm.listSeparator": `, `, "archive.confirm.action": `Stop and archive`, "archive.confirm.pending": `Stopping and archiving\u2026`, "toast.archivedUndo": `undo`, "toast.archivedOr": ` or `, "toast.archivedFilter": `filter archived sessions`, "toast.pinFailed": `Pin failed. Try again later.`, "toast.unpinFailed": `Unpin failed. Try again later.`, "toast.createFailed": `New session failed: {message}`, "toast.forkRequiresOpen": `Open the original session to complete migration before creating a branch.`, "toast.openForkSource": `Open original session`, "sessions.count.one": `{n} session`, "sessions.count.other": `{n} sessions`, "actions.workspace.aria": `Workspace actions for {name}`, "actions.session.aria": `Session actions for {name}`, "actions.archive": `Archive`, "actions.unarchive": `Unarchive`, "actions.pin": `Pin`, "actions.unpin": `Unpin`, "actions.newSession": `New session`, "actions.newSession.aria": `New session in {name}`, "status.running": `Running`, "status.subagentsRunning.one": `{n} subagent running`, "status.subagentsRunning.other": `{n} subagents running`, "status.idle": `Idle`, "status.waitingApproval": `Waiting for approval`, "status.planReview": `Plan awaiting review`, "status.waitingAnswer": `Waiting for answer`, "status.compact.approval": `Approval`, "status.compact.planReview": `Plan review`, "status.compact.answer": `Answer`, "status.completed": `Completed`, "hover.created": `Created {time}`, "hover.copied": `Copied`, "date.ymd": `{y}-{m}-{d}`, "time.now": `now`, "time.minutes": `{n}min`, "time.hours": `{n}h`, "time.days": `{n}d`, "time.months": `{n}mo`, "time.years": `{n}y`, "time.ago": `{t} ago` };
    const ja = { "defaultWorkspace.failed": `\u30C7\u30D5\u30A9\u30EB\u30C8\u306E\u30EF\u30FC\u30AF\u30B9\u30DA\u30FC\u30B9\u3092\u4F5C\u6210\u3067\u304D\u307E\u305B\u3093\u3002\u30EF\u30FC\u30AF\u30B9\u30DA\u30FC\u30B9\u3092\u9078\u629E\u3057\u3066\u30D5\u30A9\u30EB\u30C0\u30FC\u3092\u9078\u3093\u3067\u304F\u3060\u3055\u3044\u3002`, "draft.workspaceRequired": `\u5148\u306B\u30EF\u30FC\u30AF\u30B9\u30DA\u30FC\u30B9\u3092\u9078\u629E\u3057\u3066\u304F\u3060\u3055\u3044\u3002`, "draft.initializationFailed": `\u4E0B\u66F8\u304D\u3092\u57CB\u3081\u8FBC\u3081\u307E\u305B\u3093\u3067\u3057\u305F\u3002\u3057\u3070\u3089\u304F\u3057\u3066\u304B\u3089\u3082\u3046\u4E00\u5EA6\u304A\u8A66\u3057\u304F\u3060\u3055\u3044\u3002`, "group.ungrouped": `\u30B0\u30EB\u30FC\u30D7\u306A\u3057`, "session.new": `\u65B0\u3057\u3044\u30BB\u30C3\u30B7\u30E7\u30F3`, "session.untitled": `\u7121\u984C`, "shortcut.noSession": `\u5148\u306B\u30BB\u30C3\u30B7\u30E7\u30F3\u3092\u9078\u629E\u3057\u3066\u304F\u3060\u3055\u3044`, "shortcut.noPicker": `\u30C7\u30A3\u30EC\u30AF\u30C8\u30EA\u30D4\u30C3\u30AB\u30FC\u3092\u5229\u7528\u3067\u304D\u307E\u305B\u3093`, "shortcut.directoryBusy": `\u30EF\u30FC\u30AF\u30B9\u30DA\u30FC\u30B9\u3092\u9078\u629E\u307E\u305F\u306F\u8FFD\u52A0\u3057\u3066\u3044\u307E\u3059`, "shortcut.noCompletedTurn": `\u3053\u306E\u30BB\u30C3\u30B7\u30E7\u30F3\u306B\u306F\u5B8C\u4E86\u3057\u305F\u30BF\u30FC\u30F3\u304C\u3042\u308A\u307E\u305B\u3093`, "shortcut.forkFailed": `\u30BB\u30C3\u30B7\u30E7\u30F3\u3092\u30D5\u30A9\u30FC\u30AF\u3067\u304D\u307E\u305B\u3093\u3067\u3057\u305F\u3002\u3082\u3046\u4E00\u5EA6\u304A\u8A66\u3057\u304F\u3060\u3055\u3044\u3002`, "section.workspaces": `\u30EF\u30FC\u30AF\u30B9\u30DA\u30FC\u30B9`, "section.sessions": `\u30BB\u30C3\u30B7\u30E7\u30F3`, "viewOptions.label": `\u8868\u793A\u30AA\u30D7\u30B7\u30E7\u30F3`, "groupBy.label": `\u30B0\u30EB\u30FC\u30D7\u5316`, "groupBy.workspace": `\u30EF\u30FC\u30AF\u30B9\u30DA\u30FC\u30B9`, "groupBy.workspaceTree": `\u30EF\u30FC\u30AF\u30B9\u30DA\u30FC\u30B9\u30C4\u30EA\u30FC`, "groupBy.flat": `1\u3064\u306E\u30EA\u30B9\u30C8`, "orderBy.label": `\u4E26\u3073\u9806`, "orderBy.manual": `\u624B\u52D5`, "orderBy.updated": `\u6700\u7D42\u66F4\u65B0`, "filterBy.label": `\u30BB\u30C3\u30B7\u30E7\u30F3\u3092\u7D5E\u308A\u8FBC\u3080`, "viewOptions.hideArchived": `\u30A2\u30FC\u30AB\u30A4\u30D6\u3092\u975E\u8868\u793A`, "viewOptions.showArchived": `\u3059\u3079\u3066\u306E\u4F1A\u8A71\uFF08\u30A2\u30FC\u30AB\u30A4\u30D6\u3092\u8868\u793A\uFF09`, "viewOptions.onlyArchived": `\u30A2\u30FC\u30AB\u30A4\u30D6\u306E\u307F`, "sessions.expand": `\u3055\u3089\u306B{n}\u4EF6\u306E\u30BB\u30C3\u30B7\u30E7\u30F3\u3092\u8868\u793A`, "sessions.collapse": `\u6298\u308A\u305F\u305F\u3080`, "sessions.children": `\u5B50\u30BB\u30C3\u30B7\u30E7\u30F3`, "empty.none": `\u30BB\u30C3\u30B7\u30E7\u30F3\u306F\u307E\u3060\u3042\u308A\u307E\u305B\u3093`, "empty.noneArchived": `\u30A2\u30FC\u30AB\u30A4\u30D6\u3055\u308C\u305F\u30BB\u30C3\u30B7\u30E7\u30F3\u306F\u307E\u3060\u3042\u308A\u307E\u305B\u3093`, "empty.viewOthers": `\u4ED6\u306E\u30BB\u30C3\u30B7\u30E7\u30F3\u3092\u8868\u793A`, "empty.noMatches": `\u4E00\u81F4\u306A\u3057`, "workspace.add": `\u30EF\u30FC\u30AF\u30B9\u30DA\u30FC\u30B9\u3092\u8FFD\u52A0`, "search.sessions.aria": `\u30BB\u30C3\u30B7\u30E7\u30F3\u3092\u691C\u7D22`, "search.placeholder": `\u30BB\u30C3\u30B7\u30E7\u30F3\u540D\u3092\u691C\u7D22`, "search.clear": `\u691C\u7D22\u3092\u30AF\u30EA\u30A2`, "search.results.aria": `\u691C\u7D22\u7D50\u679C`, "search.pending": `\u30BB\u30C3\u30B7\u30E7\u30F3\u5C65\u6B74\u3092\u691C\u7D22\u4E2D\u2026`, "search.noMatches": `\u4E00\u81F4\u3059\u308B\u30BB\u30C3\u30B7\u30E7\u30F3\u306F\u3042\u308A\u307E\u305B\u3093`, "search.hasMore": `\u6700\u521D\u306E{n}\u4EF6\u306E\u7D50\u679C\u3092\u8868\u793A\u3057\u3066\u3044\u307E\u3059\u3002\u691C\u7D22\u3092\u7D5E\u308A\u8FBC\u3093\u3067\u304F\u3060\u3055\u3044\u3002`, "menu.addWorkspace": `\u30EF\u30FC\u30AF\u30B9\u30DA\u30FC\u30B9\u3092\u8FFD\u52A0\u2026`, "picker.loading": `\u30EF\u30FC\u30AF\u30B9\u30DA\u30FC\u30B9\u3092\u8AAD\u307F\u8FBC\u307F\u4E2D\u2026`, "conflict.named": `\u300C{name}\u300D\u3068\u3044\u3046\u540D\u524D\u306E\u30EF\u30FC\u30AF\u30B9\u30DA\u30FC\u30B9\u306F\u65E2\u306B\u5B58\u5728\u3057\u307E\u3059\u3002`, "folderError.title": `\u30D5\u30A9\u30EB\u30C0\u30FC\u3092\u958B\u3051\u307E\u305B\u3093\u3067\u3057\u305F`, "folderError.retry": `\u9078\u3073\u76F4\u3059`, "rename": `\u540D\u524D\u3092\u5909\u66F4`, "rename.workspace.title": `\u30EF\u30FC\u30AF\u30B9\u30DA\u30FC\u30B9\u540D\u3092\u5909\u66F4`, "rename.session.title": `\u30BB\u30C3\u30B7\u30E7\u30F3\u540D\u3092\u5909\u66F4`, "field.workspaceName": `\u30EF\u30FC\u30AF\u30B9\u30DA\u30FC\u30B9\u540D`, "field.sessionName": `\u30BB\u30C3\u30B7\u30E7\u30F3\u540D`, "delete.workspace": `\u30EF\u30FC\u30AF\u30B9\u30DA\u30FC\u30B9\u3092\u524A\u9664`, "delete.desc": `\u300C{name}\u300D\u3092\u30EF\u30FC\u30AF\u30B9\u30DA\u30FC\u30B9\u4E00\u89A7\u304B\u3089\u524A\u9664\u3057\u307E\u3059\u3002\u30D5\u30A9\u30EB\u30C0\u3068\u30BB\u30C3\u30B7\u30E7\u30F3\u30ED\u30B0\u306F\u4FDD\u6301\u3055\u308C\u307E\u3059\u3002\u3053\u306E\u30EF\u30FC\u30AF\u30B9\u30DA\u30FC\u30B9\u306E\u30BB\u30C3\u30B7\u30E7\u30F3\u306F\u300C\u672A\u5206\u985E\u300D\u306B\u8868\u793A\u3055\u308C\u307E\u3059\u3002`, "delete.pending": `\u30EF\u30FC\u30AF\u30B9\u30DA\u30FC\u30B9\u3092\u524A\u9664\u4E2D\u2026`, "menu.fork": `\u30BB\u30C3\u30B7\u30E7\u30F3\u3092\u30D5\u30A9\u30FC\u30AF`, "menu.archiveSession": `\u30BB\u30C3\u30B7\u30E7\u30F3\u3092\u30A2\u30FC\u30AB\u30A4\u30D6`, "menu.unarchiveSession": `\u30BB\u30C3\u30B7\u30E7\u30F3\u306E\u30A2\u30FC\u30AB\u30A4\u30D6\u3092\u89E3\u9664`, "menu.pinSession": `\u30BB\u30C3\u30B7\u30E7\u30F3\u3092\u30D4\u30F3\u7559\u3081`, "menu.unpinSession": `\u30BB\u30C3\u30B7\u30E7\u30F3\u306E\u30D4\u30F3\u7559\u3081\u3092\u89E3\u9664`, "menu.sessionId": `\u30BB\u30C3\u30B7\u30E7\u30F3ID\u3092\u30B3\u30D4\u30FC`, "toast.sessionIdCopied": `\u30BB\u30C3\u30B7\u30E7\u30F3ID\u3092\u30B3\u30D4\u30FC\u3057\u307E\u3057\u305F`, "toast.sessionIdCopyFailed": `\u30B3\u30D4\u30FC\u306B\u5931\u6557\u3057\u307E\u3057\u305F\u3002\u3082\u3046\u4E00\u5EA6\u304A\u8A66\u3057\u304F\u3060\u3055\u3044\u3002`, "row.archived": `\u30A2\u30FC\u30AB\u30A4\u30D6\u6E08\u307F`, "row.pinned": `\u30D4\u30F3\u7559\u3081\u6E08\u307F`, "toast.archivedNotOpenable": `\u30A2\u30FC\u30AB\u30A4\u30D6\u6E08\u307F\u30BB\u30C3\u30B7\u30E7\u30F3\u306F\u958B\u3051\u307E\u305B\u3093\u3002\u30A2\u30FC\u30AB\u30A4\u30D6\u3092\u89E3\u9664\u3057\u3066\u8868\u793A\u3057\u3066\u304F\u3060\u3055\u3044\u3002`, "toast.archived": `\u30BB\u30C3\u30B7\u30E7\u30F3\u3092\u30A2\u30FC\u30AB\u30A4\u30D6\u3057\u307E\u3057\u305F\u3002`, "toast.stoppedAndArchived": `\u30BB\u30C3\u30B7\u30E7\u30F3\u3092\u505C\u6B62\u3057\u3066\u30A2\u30FC\u30AB\u30A4\u30D6\u3057\u307E\u3057\u305F\u3002`, "archive.confirm.title": `\u3053\u306E\u30BB\u30C3\u30B7\u30E7\u30F3\u3092\u505C\u6B62\u3057\u3066\u30A2\u30FC\u30AB\u30A4\u30D6\u3057\u307E\u3059\u304B\uFF1F`, "archive.confirm.desc": `\u300C{title}\u300D\u306B\u306F\u9032\u884C\u4E2D\u306E\u4F5C\u696D\u304C\u3042\u308A\u307E\u3059\u3002\u30A2\u30FC\u30AB\u30A4\u30D6\u3059\u308B\u3068\u307E\u305A\u505C\u6B62\u3055\u308C\u307E\u3059\u3002\u30BB\u30C3\u30B7\u30E7\u30F3\u306F\u5F8C\u304B\u3089\u30B5\u30A4\u30C9\u30D0\u30FC\u306E\u300C\u3059\u3079\u3066\u306E\u4F1A\u8A71\uFF08\u30A2\u30FC\u30AB\u30A4\u30D6\u3092\u8868\u793A\uFF09\u300D\u30D5\u30A3\u30EB\u30BF\u30FC\u3067\u5FA9\u5143\u3067\u304D\u307E\u3059\u304C\u3001\u505C\u6B62\u3055\u308C\u305F\u4F5C\u696D\u306F\u81EA\u52D5\u7684\u306B\u518D\u958B\u3055\u308C\u307E\u305B\u3093\u3002`, "archive.confirm.activity": `\u505C\u6B62\u3055\u308C\u308B\u4F5C\u696D`, "archive.confirm.turn": `\u9032\u884C\u4E2D\u306E\u30BF\u30FC\u30F3`, "archive.confirm.subagents.one": `\u5B9F\u884C\u4E2D\u306E\u30B5\u30D6\u30A8\u30FC\u30B8\u30A7\u30F3\u30C8 {n} \u4EF6: {names}`, "archive.confirm.subagents.other": `\u5B9F\u884C\u4E2D\u306E\u30B5\u30D6\u30A8\u30FC\u30B8\u30A7\u30F3\u30C8 {n} \u4EF6: {names}`, "archive.confirm.jobs.one": `\u30D0\u30C3\u30AF\u30B0\u30E9\u30A6\u30F3\u30C9\u30B8\u30E7\u30D6 {n} \u4EF6: {names}`, "archive.confirm.jobs.other": `\u30D0\u30C3\u30AF\u30B0\u30E9\u30A6\u30F3\u30C9\u30B8\u30E7\u30D6 {n} \u4EF6: {names}`, "archive.confirm.schedules.one": `\u30B9\u30B1\u30B8\u30E5\u30FC\u30EB\u3055\u308C\u305F\u30EA\u30DE\u30A4\u30F3\u30C0\u30FC {n} \u4EF6: {names}`, "archive.confirm.schedules.other": `\u30B9\u30B1\u30B8\u30E5\u30FC\u30EB\u3055\u308C\u305F\u30EA\u30DE\u30A4\u30F3\u30C0\u30FC {n} \u4EF6: {names}`, "archive.confirm.other.one": `\u305D\u306E\u4ED6\u306E\u4F5C\u696D {n} \u4EF6\uFF08{kind}\uFF09`, "archive.confirm.other.other": `\u305D\u306E\u4ED6\u306E\u4F5C\u696D {n} \u4EF6\uFF08{kind}\uFF09`, "archive.confirm.listSeparator": `\u3001`, "archive.confirm.action": `\u505C\u6B62\u3057\u3066\u30A2\u30FC\u30AB\u30A4\u30D6`, "archive.confirm.pending": `\u505C\u6B62\u3057\u3066\u30A2\u30FC\u30AB\u30A4\u30D6\u4E2D\u2026`, "toast.archivedUndo": `\u5143\u306B\u623B\u3059`, "toast.archivedOr": ` \u307E\u305F\u306F `, "toast.archivedFilter": `\u30A2\u30FC\u30AB\u30A4\u30D6\u6E08\u307F\u30BB\u30C3\u30B7\u30E7\u30F3\u3092\u7D5E\u308A\u8FBC\u3080`, "toast.pinFailed": `\u30D4\u30F3\u7559\u3081\u306B\u5931\u6557\u3057\u307E\u3057\u305F\u3002\u5F8C\u3067\u3082\u3046\u4E00\u5EA6\u304A\u8A66\u3057\u304F\u3060\u3055\u3044\u3002`, "toast.unpinFailed": `\u30D4\u30F3\u7559\u3081\u306E\u89E3\u9664\u306B\u5931\u6557\u3057\u307E\u3057\u305F\u3002\u5F8C\u3067\u3082\u3046\u4E00\u5EA6\u304A\u8A66\u3057\u304F\u3060\u3055\u3044\u3002`, "toast.createFailed": `\u65B0\u3057\u3044\u30BB\u30C3\u30B7\u30E7\u30F3\u306E\u4F5C\u6210\u306B\u5931\u6557\u3057\u307E\u3057\u305F: {message}`, "toast.forkRequiresOpen": `\u30D6\u30E9\u30F3\u30C1\u3092\u4F5C\u6210\u3059\u308B\u524D\u306B\u3001\u79FB\u884C\u3092\u5B8C\u4E86\u3059\u308B\u305F\u3081\u5143\u306E\u30BB\u30C3\u30B7\u30E7\u30F3\u3092\u958B\u3044\u3066\u304F\u3060\u3055\u3044\u3002`, "toast.openForkSource": `\u5143\u306E\u30BB\u30C3\u30B7\u30E7\u30F3\u3092\u958B\u304F`, "sessions.count.one": `\u30BB\u30C3\u30B7\u30E7\u30F3 {n} \u4EF6`, "sessions.count.other": `\u30BB\u30C3\u30B7\u30E7\u30F3 {n} \u4EF6`, "actions.workspace.aria": `{name} \u306E\u30EF\u30FC\u30AF\u30B9\u30DA\u30FC\u30B9\u64CD\u4F5C`, "actions.session.aria": `{name} \u306E\u30BB\u30C3\u30B7\u30E7\u30F3\u64CD\u4F5C`, "actions.archive": `\u30A2\u30FC\u30AB\u30A4\u30D6`, "actions.unarchive": `\u30A2\u30FC\u30AB\u30A4\u30D6\u3092\u89E3\u9664`, "actions.pin": `\u30D4\u30F3\u7559\u3081`, "actions.unpin": `\u30D4\u30F3\u7559\u3081\u3092\u89E3\u9664`, "actions.newSession": `\u65B0\u3057\u3044\u30BB\u30C3\u30B7\u30E7\u30F3`, "actions.newSession.aria": `{name} \u3067\u65B0\u3057\u3044\u30BB\u30C3\u30B7\u30E7\u30F3`, "status.running": `\u5B9F\u884C\u4E2D`, "status.subagentsRunning.one": `\u30B5\u30D6\u30A8\u30FC\u30B8\u30A7\u30F3\u30C8 {n} \u4EF6\u304C\u5B9F\u884C\u4E2D`, "status.subagentsRunning.other": `\u30B5\u30D6\u30A8\u30FC\u30B8\u30A7\u30F3\u30C8 {n} \u4EF6\u304C\u5B9F\u884C\u4E2D`, "status.idle": `\u5F85\u6A5F\u4E2D`, "status.waitingApproval": `\u627F\u8A8D\u5F85\u3061`, "status.planReview": `\u8A08\u753B\u306E\u30EC\u30D3\u30E5\u30FC\u5F85\u3061`, "status.waitingAnswer": `\u56DE\u7B54\u5F85\u3061`, "status.compact.approval": `\u627F\u8A8D`, "status.compact.planReview": `\u8A08\u753B\u30EC\u30D3\u30E5\u30FC`, "status.compact.answer": `\u56DE\u7B54`, "status.completed": `\u5B8C\u4E86`, "hover.created": `\u4F5C\u6210\u65E5\u6642 {time}`, "hover.copied": `\u30B3\u30D4\u30FC\u3057\u307E\u3057\u305F`, "date.ymd": `{y}-{m}-{d}`, "time.now": `\u4ECA`, "time.minutes": `{n}\u5206`, "time.hours": `{n}\u6642\u9593`, "time.days": `{n}\u65E5`, "time.months": `{n}\u304B\u6708`, "time.years": `{n}\u5E74`, "time.ago": `{t}\u524D` };
    const es = { "defaultWorkspace.failed": `No se puede crear el espacio de trabajo predeterminado. Utilice Elegir espacio de trabajo para seleccionar una carpeta.`, "draft.workspaceRequired": `Elija un espacio de trabajo primero.`, "draft.initializationFailed": `No se pudo completar el borrador. Int\xE9ntelo de nuevo en breve.`, "group.ungrouped": `Desagrupados`, "session.new": `Nueva sesi\xF3n`, "session.untitled": `Sin t\xEDtulo`, "shortcut.noSession": `Seleccione una sesi\xF3n primero`, "shortcut.noPicker": `Selector de directorio no disponible`, "shortcut.directoryBusy": `Seleccionar o agregar un espacio de trabajo`, "shortcut.noCompletedTurn": `Esta sesi\xF3n no tiene turno completo`, "shortcut.forkFailed": `No se pudo bifurcar la sesi\xF3n. Intentar otra vez.`, "section.workspaces": `Espacios de trabajo`, "section.sessions": `Sesiones`, "viewOptions.label": `Ver opciones`, "groupBy.label": `Agrupar por`, "groupBy.workspace": `Espacio de trabajo`, "groupBy.workspaceTree": `\xC1rbol del espacio de trabajo`, "groupBy.flat": `en una lista`, "orderBy.label": `Ordenar por`, "orderBy.manual": `manuales`, "orderBy.updated": `\xDAltima actualizaci\xF3n`, "filterBy.label": `Filtrar sesiones`, "viewOptions.hideArchived": `Ocultar archivado`, "viewOptions.showArchived": `Todas las conversaciones (mostrar archivadas)`, "viewOptions.onlyArchived": `S\xF3lo archivado`, "sessions.expand": `Mostrar {n} m\xE1s sesiones`, "sessions.collapse": `Mostrar menos`, "sessions.children": `Sesiones secundarias`, "empty.none": `A\xFAn no hay sesiones`, "empty.noneArchived": `A\xFAn no hay sesiones archivadas`, "empty.viewOthers": `Ver otras sesiones`, "empty.noMatches": `No hay coincidencias`, "workspace.add": `Agregar espacio de trabajo`, "search.sessions.aria": `Buscar sesiones`, "search.placeholder": `Buscar nombres de sesiones`, "search.clear": `Borrar b\xFAsqueda`, "search.results.aria": `Resultados de la b\xFAsqueda`, "search.pending": `Buscando el historial de sesiones\u2026`, "search.noMatches": `No hay sesiones coincidentes`, "search.hasMore": `Mostrando los primeros resultados de {n}. Limita tu b\xFAsqueda.`, "menu.addWorkspace": `Agregar espacio de trabajo\u2026`, "picker.loading": `Cargando espacios de trabajo\u2026`, "conflict.named": `Ya existe un espacio de trabajo denominado "{name}".`, "folderError.title": `No se pudo abrir la carpeta`, "folderError.retry": `Elige de nuevo`, "rename": `Cambiar nombre`, "rename.workspace.title": `Cambiar nombre del espacio de trabajo`, "rename.session.title": `Cambiar nombre de sesi\xF3n`, "field.workspaceName": `Nombre del espacio de trabajo`, "field.sessionName": `Nombre de la sesi\xF3n`, "delete.workspace": `Eliminar espacio de trabajo`, "delete.desc": `Esto elimina "{name}" de la lista de espacios de trabajo. Se conservar\xE1n los registros de carpetas y sesiones. Sus sesiones aparecer\xE1n en Desagrupadas.`, "delete.pending": `Eliminando espacio de trabajo\u2026`, "menu.fork": `Crear una bifurcaci\xF3n de la sesi\xF3n`, "menu.archiveSession": `Sesi\xF3n de archivo`, "menu.unarchiveSession": `Desarchivar sesi\xF3n`, "menu.pinSession": `Fijar sesi\xF3n`, "menu.unpinSession": `Desfijar sesi\xF3n`, "menu.sessionId": `Copiar ID de sesi\xF3n`, "toast.sessionIdCopied": `ID de sesi\xF3n copiada`, "toast.sessionIdCopyFailed": `La copia fall\xF3. Intentar otra vez.`, "row.archived": `Archivado`, "row.pinned": `Fijado`, "toast.archivedNotOpenable": `Las sesiones archivadas no se pueden abrir. Desarchivarlo para verlo.`, "toast.archived": `Sesi\xF3n archivada. tu puedes `, "toast.stoppedAndArchived": `Sesi\xF3n detenida y archivada. tu puedes `, "archive.confirm.title": `\xBFDetener y archivar esta sesi\xF3n?`, "archive.confirm.desc": `\u201C{title}\u201D todav\xEDa tiene trabajo en progreso. Archivarlo lo detiene primero; puedes restaurar la sesi\xF3n m\xE1s tarde desde el filtro \u201CTodas las conversaciones (mostrar archivadas)\u201D en la barra lateral, y el trabajo detenido no se reanudar\xE1 por s\xED solo.`, "archive.confirm.activity": `Trabajo que ser\xE1 detenido`, "archive.confirm.turn": `El turno en curso`, "archive.confirm.subagents.one": `{n} ejecutando subagente: {names}`, "archive.confirm.subagents.other": `{n} ejecutando subagentes: {names}`, "archive.confirm.jobs.one": `Trabajo en segundo plano {n}: {names}`, "archive.confirm.jobs.other": `Trabajos en segundo plano {n}: {names}`, "archive.confirm.schedules.one": `Recordatorio programado {n}: {names}`, "archive.confirm.schedules.other": `{n} recordatorios programados: {names}`, "archive.confirm.other.one": `{n} otro elemento de trabajo ({kind})`, "archive.confirm.other.other": `{n} otros elementos de trabajo ({kind})`, "archive.confirm.listSeparator": `, `, "archive.confirm.action": `Detener y archivar`, "archive.confirm.pending": `Deteniendo y archivando\u2026`, "toast.archivedUndo": `deshacer`, "toast.archivedOr": ` o `, "toast.archivedFilter": `filtrar sesiones archivadas`, "toast.pinFailed": `No se pudo fijar. Int\xE9ntalo de nuevo m\xE1s tarde.`, "toast.unpinFailed": `No se pudo desfijar. Int\xE9ntalo de nuevo m\xE1s tarde.`, "toast.createFailed": `Nueva sesi\xF3n fall\xF3: {message}`, "toast.forkRequiresOpen": `Abra la sesi\xF3n original para completar la migraci\xF3n antes de crear una rama.`, "toast.openForkSource": `Abrir sesi\xF3n original`, "sessions.count.one": `Sesi\xF3n {n}`, "sessions.count.other": `Sesiones {n}`, "actions.workspace.aria": `Acciones del espacio de trabajo para {name}`, "actions.session.aria": `Acciones de sesi\xF3n para {name}`, "actions.archive": `Archivo`, "actions.unarchive": `Desarchivar`, "actions.pin": `Fijar`, "actions.unpin": `Desfijar`, "actions.newSession": `Nueva sesi\xF3n`, "actions.newSession.aria": `Nueva sesi\xF3n en {name}`, "status.running": `corriendo`, "status.subagentsRunning.one": `Subagente {n} ejecut\xE1ndose`, "status.subagentsRunning.other": `Subagentes {n} ejecut\xE1ndose`, "status.idle": `inactivo`, "status.waitingApproval": `Esperando aprobaci\xF3n`, "status.planReview": `Plan pendiente de revisi\xF3n`, "status.waitingAnswer": `esperando respuesta`, "status.compact.approval": `Aprobaci\xF3n`, "status.compact.planReview": `Revisi\xF3n del plan`, "status.compact.answer": `respuesta`, "status.completed": `Completado`, "hover.created": `Creado {time}`, "hover.copied": `Copiado`, "date.ymd": `{y}-{m}-{d}`, "time.now": `ahora`, "time.minutes": `{n}min`, "time.hours": `{n}h`, "time.days": `{n}d`, "time.months": `{n}mo`, "time.years": `{n}y`, "time.ago": `Hace {t}` };
    const fr2 = { "defaultWorkspace.failed": `Impossible de cr\xE9er un espace de travail par d\xE9faut. Utilisez Choisir un espace de travail pour s\xE9lectionner un dossier.`, "draft.workspaceRequired": `Choisissez d'abord un espace de travail.`, "draft.initializationFailed": `Impossible de remplir le projet. Veuillez r\xE9essayer sous peu.`, "group.ungrouped": `Non group\xE9`, "session.new": `Nouvelle s\xE9ance`, "session.untitled": `Sans titre`, "shortcut.noSession": `S\xE9lectionnez d'abord une session`, "shortcut.noPicker": `S\xE9lecteur de r\xE9pertoire indisponible`, "shortcut.directoryBusy": `S\xE9lection ou ajout d'un espace de travail`, "shortcut.noCompletedTurn": `Cette session n'a pas de tour termin\xE9`, "shortcut.forkFailed": `Impossible de bifurquer la session. Essayer \xE0 nouveau.`, "section.workspaces": `Espaces de travail`, "section.sessions": `S\xE9ances`, "viewOptions.label": `Afficher les options`, "groupBy.label": `Regrouper par`, "groupBy.workspace": `Espace de travail`, "groupBy.workspaceTree": `Arborescence de l'espace de travail`, "groupBy.flat": `Dans une liste`, "orderBy.label": `Commander par`, "orderBy.manual": `Manuel`, "orderBy.updated": `Derni\xE8re mise \xE0 jour`, "filterBy.label": `Filtrer les sessions`, "viewOptions.hideArchived": `Masquer les archives`, "viewOptions.showArchived": `Toutes les conversations (afficher les archives)`, "viewOptions.onlyArchived": `Archiv\xE9 uniquement`, "sessions.expand": `Afficher {n} plus de sessions`, "sessions.collapse": `Afficher moins`, "sessions.children": `Sessions enfants`, "empty.none": `Aucune s\xE9ance pour l'instant`, "empty.noneArchived": `Aucune session archiv\xE9e pour l'instant`, "empty.viewOthers": `Voir les autres s\xE9ances`, "empty.noMatches": `Aucune correspondance`, "workspace.add": `Ajouter un espace de travail`, "search.sessions.aria": `Rechercher des sessions`, "search.placeholder": `Rechercher des noms de sessions`, "search.clear": `Effacer la recherche`, "search.results.aria": `R\xE9sultats de la recherche`, "search.pending": `Recherche dans l'historique des sessions\u2026`, "search.noMatches": `Aucune session correspondante`, "search.hasMore": `Affichage des premiers r\xE9sultats {n}. Affinez votre recherche.`, "menu.addWorkspace": `Ajouter un espace de travail\u2026`, "picker.loading": `Chargement des espaces de travail\u2026`, "conflict.named": `Un espace de travail nomm\xE9 \xAB\xA0{name}\xA0\xBB existe d\xE9j\xE0.`, "folderError.title": `Impossible d'ouvrir le dossier`, "folderError.retry": `Choisir \xE0 nouveau`, "rename": `Renommer`, "rename.workspace.title": `Renommer l'espace de travail`, "rename.session.title": `Renommer la session`, "field.workspaceName": `Nom de l'espace de travail`, "field.sessionName": `Nom de la s\xE9ance`, "delete.workspace": `Supprimer l'espace de travail`, "delete.desc": `Cela supprime \xAB\xA0{name}\xA0\xBB de la liste des espaces de travail. Les journaux de dossiers et de sessions seront conserv\xE9s. Ses sessions appara\xEEtront sous Non group\xE9es.`, "delete.pending": `Suppression de l'espace de travail\u2026`, "menu.fork": `Cr\xE9er une branche de la session`, "menu.archiveSession": `S\xE9ance d'archivage`, "menu.unarchiveSession": `Session de d\xE9sarchivage`, "menu.pinSession": `\xC9pingler la session`, "menu.unpinSession": `D\xE9s\xE9pingler la session`, "menu.sessionId": `Copier l'ID de session`, "toast.sessionIdCopied": `ID de session copi\xE9`, "toast.sessionIdCopyFailed": `La copie a \xE9chou\xE9. Essayer \xE0 nouveau.`, "row.archived": `Archiv\xE9`, "row.pinned": `\xC9pingl\xE9`, "toast.archivedNotOpenable": `Les sessions archiv\xE9es ne peuvent pas \xEAtre ouvertes. D\xE9sarchivez-le pour le visualiser.`, "toast.archived": `S\xE9ance archiv\xE9e. Vous pouvez `, "toast.stoppedAndArchived": `Session arr\xEAt\xE9e et archiv\xE9e. Vous pouvez `, "archive.confirm.title": `Arr\xEAter et archiver cette session\xA0?`, "archive.confirm.desc": `\xAB\xA0{title}\xA0\xBB a encore des travaux en cours. L'archivage l'arr\xEAte en premier\xA0; vous pouvez restaurer la session plus tard \xE0 partir du filtre \xAB Toutes les conversations (afficher les archives) \xBB dans la barre lat\xE9rale, et le travail arr\xEAt\xE9 ne reprendra pas de lui-m\xEAme.`, "archive.confirm.activity": `Travaux qui seront arr\xEAt\xE9s`, "archive.confirm.turn": `Le tour en cours`, "archive.confirm.subagents.one": `Sous-agent en cours d'ex\xE9cution {n}\xA0: {names}`, "archive.confirm.subagents.other": `{n} ex\xE9cutant des sous-agents\xA0: {names}`, "archive.confirm.jobs.one": `Travail en arri\xE8re-plan {n}\xA0: {names}`, "archive.confirm.jobs.other": `Travaux en arri\xE8re-plan {n}\xA0: {names}`, "archive.confirm.schedules.one": `Rappel programm\xE9 {n}\xA0: {names}`, "archive.confirm.schedules.other": `Rappels programm\xE9s {n}\xA0: {names}`, "archive.confirm.other.one": `{n} autre \xE9l\xE9ment de travail ({kind})`, "archive.confirm.other.other": `{n} autres \xE9l\xE9ments de travail ({kind})`, "archive.confirm.listSeparator": `, `, "archive.confirm.action": `Arr\xEAter et archiver`, "archive.confirm.pending": `Arr\xEAt et archivage\u2026`, "toast.archivedUndo": `annuler`, "toast.archivedOr": ` ou `, "toast.archivedFilter": `filtrer les sessions archiv\xE9es`, "toast.pinFailed": `L\u2019\xE9pinglage a \xE9chou\xE9. R\xE9essayez plus tard.`, "toast.unpinFailed": `Impossible de d\xE9s\xE9pingler. R\xE9essayez plus tard.`, "toast.createFailed": `\xC9chec de la nouvelle session\xA0: {message}`, "toast.forkRequiresOpen": `Ouvrez la session d'origine pour terminer la migration avant de cr\xE9er une branche.`, "toast.openForkSource": `Ouvrir la session originale`, "sessions.count.one": `S\xE9ance {n}`, "sessions.count.other": `S\xE9ances {n}`, "actions.workspace.aria": `Actions de l'espace de travail pour {name}`, "actions.session.aria": `Actions de session pour {name}`, "actions.archive": `Archiver`, "actions.unarchive": `D\xE9sarchiver`, "actions.pin": `\xC9pingler`, "actions.unpin": `D\xE9s\xE9pingler`, "actions.newSession": `Nouvelle s\xE9ance`, "actions.newSession.aria": `Nouvelle s\xE9ance dans {name}`, "status.running": `Courir`, "status.subagentsRunning.one": `Sous-agent {n} en cours d'ex\xE9cution`, "status.subagentsRunning.other": `Sous-agents {n} en cours d'ex\xE9cution`, "status.idle": `Inactif`, "status.waitingApproval": `En attente d'approbation`, "status.planReview": `Plan en attente d'examen`, "status.waitingAnswer": `En attente de r\xE9ponse`, "status.compact.approval": `Approbation`, "status.compact.planReview": `R\xE9vision des plans`, "status.compact.answer": `R\xE9ponse`, "status.completed": `Termin\xE9`, "hover.created": `Cr\xE9\xE9 {time}`, "hover.copied": `Copi\xE9`, "date.ymd": `{y}-{m}-{d}`, "time.now": `maintenant`, "time.minutes": `{n}min`, "time.hours": `{n}h`, "time.days": `{n}d`, "time.months": `{n}mo`, "time.years": `{n}y`, "time.ago": `Il y a {t}` };
    const de2 = { "defaultWorkspace.failed": `Der Standardarbeitsbereich kann nicht erstellt werden. Verwenden Sie \u201EArbeitsbereich ausw\xE4hlen\u201C, um einen Ordner auszuw\xE4hlen.`, "draft.workspaceRequired": `W\xE4hlen Sie zun\xE4chst einen Arbeitsbereich.`, "draft.initializationFailed": `Der Entwurf konnte nicht ausgef\xFCllt werden. Bitte versuchen Sie es in K\xFCrze noch einmal.`, "group.ungrouped": `Nicht gruppiert`, "session.new": `Neue Sitzung`, "session.untitled": `Ohne Titel`, "shortcut.noSession": `W\xE4hlen Sie zun\xE4chst eine Sitzung aus`, "shortcut.noPicker": `Verzeichnisauswahl nicht verf\xFCgbar`, "shortcut.directoryBusy": `Ausw\xE4hlen oder Hinzuf\xFCgen eines Arbeitsbereichs`, "shortcut.noCompletedTurn": `Diese Sitzung hat keine abgeschlossene Runde`, "shortcut.forkFailed": `Die Sitzung konnte nicht aufgeteilt werden. Versuchen Sie es erneut.`, "section.workspaces": `Arbeitsbereiche`, "section.sessions": `Sitzungen`, "viewOptions.label": `Optionen anzeigen`, "groupBy.label": `Gruppieren nach`, "groupBy.workspace": `WorkSpace`, "groupBy.workspaceTree": `Arbeitsbereichsbaum`, "groupBy.flat": `In einer Liste`, "orderBy.label": `Bestellen nach`, "orderBy.manual": `Handbuch`, "orderBy.updated": `Zuletzt aktualisiert`, "filterBy.label": `Sitzungen filtern`, "viewOptions.hideArchived": `Archiviert ausblenden`, "viewOptions.showArchived": `Alle Gespr\xE4che (archiviert anzeigen)`, "viewOptions.onlyArchived": `Nur archiviert`, "sessions.expand": `Weitere Sitzungen anzeigen {n}`, "sessions.collapse": `Weniger anzeigen`, "sessions.children": `Untersitzungen`, "empty.none": `Noch keine Sitzungen`, "empty.noneArchived": `Noch keine archivierten Sitzungen`, "empty.viewOthers": `Andere Sitzungen anzeigen`, "empty.noMatches": `Keine \xDCbereinstimmungen`, "workspace.add": `Arbeitsbereich hinzuf\xFCgen`, "search.sessions.aria": `Sitzungen suchen`, "search.placeholder": `Suchen Sie nach Sitzungsnamen`, "search.clear": `Suche l\xF6schen`, "search.results.aria": `Suchergebnisse`, "search.pending": `Sitzungsverlauf wird durchsucht\u2026`, "search.noMatches": `Keine passenden Sitzungen`, "search.hasMore": `Zeigt die ersten {n}-Ergebnisse. Grenzen Sie Ihre Suche ein.`, "menu.addWorkspace": `Arbeitsbereich hinzuf\xFCgen\u2026`, "picker.loading": `Arbeitsbereiche werden geladen\u2026`, "conflict.named": `Ein Arbeitsbereich mit dem Namen \u201E{name}\u201C ist bereits vorhanden.`, "folderError.title": `Der Ordner konnte nicht ge\xF6ffnet werden`, "folderError.retry": `W\xE4hlen Sie erneut`, "rename": `Umbenennen`, "rename.workspace.title": `Arbeitsbereich umbenennen`, "rename.session.title": `Sitzung umbenennen`, "field.workspaceName": `Name des Arbeitsbereichs`, "field.sessionName": `Sitzungsname`, "delete.workspace": `Arbeitsbereich l\xF6schen`, "delete.desc": `Dadurch wird \u201E{name}\u201C aus der Arbeitsbereichsliste entfernt. Die Ordner- und Sitzungsprotokolle werden aufbewahrt. Seine Sitzungen werden unter \u201ENicht gruppiert\u201C angezeigt.`, "delete.pending": `Arbeitsbereich wird gel\xF6scht\u2026`, "menu.fork": `Sitzung abzweigen`, "menu.archiveSession": `Archivsitzung`, "menu.unarchiveSession": `Sitzung dearchivieren`, "menu.pinSession": `Sitzung anheften`, "menu.unpinSession": `Sitzung l\xF6sen`, "menu.sessionId": `Sitzungs-ID kopieren`, "toast.sessionIdCopied": `Sitzungs-ID kopiert`, "toast.sessionIdCopyFailed": `Der Kopiervorgang ist fehlgeschlagen. Versuchen Sie es erneut.`, "row.archived": `Archiviert`, "row.pinned": `Angepinnt`, "toast.archivedNotOpenable": `Archivierte Sitzungen k\xF6nnen nicht ge\xF6ffnet werden. Entpacken Sie es zur Ansicht.`, "toast.archived": `Sitzung archiviert. Du kannst `, "toast.stoppedAndArchived": `Sitzung gestoppt und archiviert. Du kannst `, "archive.confirm.title": `Diese Sitzung stoppen und archivieren?`, "archive.confirm.desc": `\u201E{title}\u201C ist noch in Arbeit. Die Archivierung stoppt es zun\xE4chst; Sie k\xF6nnen die Sitzung sp\xE4ter \xFCber den Filter \u201EAlle Konversationen (archivierte anzeigen)\u201C in der Seitenleiste wiederherstellen, und die angehaltene Arbeit wird nicht von alleine fortgesetzt.`, "archive.confirm.activity": `Arbeiten, die gestoppt werden`, "archive.confirm.turn": `Die laufende Runde`, "archive.confirm.subagents.one": `{n}, laufender Subagent: {names}`, "archive.confirm.subagents.other": `{n}, auf dem Subagenten ausgef\xFChrt werden: {names}`, "archive.confirm.jobs.one": `{n} Hintergrundjob: {names}`, "archive.confirm.jobs.other": `{n} Hintergrundjobs: {names}`, "archive.confirm.schedules.one": `{n} geplante Erinnerung: {names}`, "archive.confirm.schedules.other": `{n} geplante Erinnerungen: {names}`, "archive.confirm.other.one": `{n} sonstiger Arbeitsgegenstand ({kind})`, "archive.confirm.other.other": `{n} sonstige Arbeiten ({kind})`, "archive.confirm.listSeparator": `, `, "archive.confirm.action": `Stoppen und archivieren`, "archive.confirm.pending": `Stoppen und archivieren\u2026`, "toast.archivedUndo": `r\xFCckg\xE4ngig machen`, "toast.archivedOr": ` oder `, "toast.archivedFilter": `Archivierte Sitzungen filtern`, "toast.pinFailed": `Anheften fehlgeschlagen. Versuchen Sie es sp\xE4ter erneut.`, "toast.unpinFailed": `L\xF6sen fehlgeschlagen. Versuchen Sie es sp\xE4ter erneut.`, "toast.createFailed": `Neue Sitzung fehlgeschlagen: {message}`, "toast.forkRequiresOpen": `\xD6ffnen Sie die urspr\xFCngliche Sitzung, um die Migration abzuschlie\xDFen, bevor Sie einen Zweig erstellen.`, "toast.openForkSource": `\xD6ffnen Sie die urspr\xFCngliche Sitzung`, "sessions.count.one": `{n}-Sitzung`, "sessions.count.other": `{n}-Sitzungen`, "actions.workspace.aria": `Arbeitsbereichsaktionen f\xFCr {name}`, "actions.session.aria": `Sitzungsaktionen f\xFCr {name}`, "actions.archive": `Archiv`, "actions.unarchive": `Dearchivieren`, "actions.pin": `Anheften`, "actions.unpin": `L\xF6sen`, "actions.newSession": `Neue Sitzung`, "actions.newSession.aria": `Neue Sitzung in {name}`, "status.running": `Laufen`, "status.subagentsRunning.one": `{n}-Subagent l\xE4uft`, "status.subagentsRunning.other": `{n} Subagenten laufen`, "status.idle": `Leerlauf`, "status.waitingApproval": `Warten auf Genehmigung`, "status.planReview": `Plan wartet auf \xDCberpr\xFCfung`, "status.waitingAnswer": `Warte auf Antwort`, "status.compact.approval": `Zustimmung`, "status.compact.planReview": `Plan\xFCberpr\xFCfung`, "status.compact.answer": `Antwort`, "status.completed": `Abgeschlossen`, "hover.created": `Erstellt {time}`, "hover.copied": `Kopiert`, "date.ymd": `{y}-{m}-{d}`, "time.now": `jetzt`, "time.minutes": `{n}min`, "time.hours": `{n}h`, "time.days": `{n}d`, "time.months": `{n}mo`, "time.years": `{n}y`, "time.ago": `Vor {t}` };
    const ru = { "defaultWorkspace.failed": `\u041D\u0435\u0432\u043E\u0437\u043C\u043E\u0436\u043D\u043E \u0441\u043E\u0437\u0434\u0430\u0442\u044C \u0440\u0430\u0431\u043E\u0447\u0443\u044E \u043E\u0431\u043B\u0430\u0441\u0442\u044C \u043F\u043E \u0443\u043C\u043E\u043B\u0447\u0430\u043D\u0438\u044E. \u0418\u0441\u043F\u043E\u043B\u044C\u0437\u0443\u0439\u0442\u0435 \xAB\u0412\u044B\u0431\u0440\u0430\u0442\u044C \u0440\u0430\u0431\u043E\u0447\u0435\u0435 \u043F\u0440\u043E\u0441\u0442\u0440\u0430\u043D\u0441\u0442\u0432\u043E\xBB, \u0447\u0442\u043E\u0431\u044B \u0432\u044B\u0431\u0440\u0430\u0442\u044C \u043F\u0430\u043F\u043A\u0443.`, "draft.workspaceRequired": `\u0421\u043D\u0430\u0447\u0430\u043B\u0430 \u0432\u044B\u0431\u0435\u0440\u0438\u0442\u0435 \u0440\u0430\u0431\u043E\u0447\u0435\u0435 \u043C\u0435\u0441\u0442\u043E.`, "draft.initializationFailed": `\u041D\u0435 \u0443\u0434\u0430\u043B\u043E\u0441\u044C \u0437\u0430\u043F\u043E\u043B\u043D\u0438\u0442\u044C \u0447\u0435\u0440\u043D\u043E\u0432\u0438\u043A. \u041F\u043E\u0436\u0430\u043B\u0443\u0439\u0441\u0442\u0430, \u043F\u043E\u0432\u0442\u043E\u0440\u0438\u0442\u0435 \u043F\u043E\u043F\u044B\u0442\u043A\u0443 \u0432 \u0431\u043B\u0438\u0436\u0430\u0439\u0448\u0435\u0435 \u0432\u0440\u0435\u043C\u044F.`, "group.ungrouped": `\u0420\u0430\u0437\u0433\u0440\u0443\u043F\u043F\u0438\u0440\u043E\u0432\u0430\u043D\u043E`, "session.new": `\u041D\u043E\u0432\u0430\u044F \u0441\u0435\u0441\u0441\u0438\u044F`, "session.untitled": `\u0411\u0435\u0437 \u043D\u0430\u0437\u0432\u0430\u043D\u0438\u044F`, "shortcut.noSession": `\u0421\u043D\u0430\u0447\u0430\u043B\u0430 \u0432\u044B\u0431\u0435\u0440\u0438\u0442\u0435 \u0441\u0435\u0430\u043D\u0441`, "shortcut.noPicker": `\u0412\u044B\u0431\u043E\u0440 \u043A\u0430\u0442\u0430\u043B\u043E\u0433\u0430 \u043D\u0435\u0434\u043E\u0441\u0442\u0443\u043F\u0435\u043D.`, "shortcut.directoryBusy": `\u0412\u044B\u0431\u043E\u0440 \u0438\u043B\u0438 \u0434\u043E\u0431\u0430\u0432\u043B\u0435\u043D\u0438\u0435 \u0440\u0430\u0431\u043E\u0447\u0435\u0433\u043E \u043F\u0440\u043E\u0441\u0442\u0440\u0430\u043D\u0441\u0442\u0432\u0430`, "shortcut.noCompletedTurn": `\u0412 \u044D\u0442\u043E\u0439 \u0441\u0435\u0441\u0441\u0438\u0438 \u043D\u0435\u0442 \u0437\u0430\u0432\u0435\u0440\u0448\u0435\u043D\u043D\u044B\u0445 \u0445\u043E\u0434\u043E\u0432`, "shortcut.forkFailed": `\u041D\u0435 \u0443\u0434\u0430\u043B\u043E\u0441\u044C \u0440\u0430\u0437\u0432\u0435\u0442\u0432\u0438\u0442\u044C \u0441\u0435\u0430\u043D\u0441. \u041F\u043E\u043F\u0440\u043E\u0431\u0443\u0439\u0442\u0435 \u0435\u0449\u0435 \u0440\u0430\u0437.`, "section.workspaces": `\u0420\u0430\u0431\u043E\u0447\u0438\u0435 \u043F\u0440\u043E\u0441\u0442\u0440\u0430\u043D\u0441\u0442\u0432\u0430`, "section.sessions": `\u0421\u0435\u0441\u0441\u0438\u0438`, "viewOptions.label": `\u041F\u043E\u0441\u043C\u043E\u0442\u0440\u0435\u0442\u044C \u0432\u0430\u0440\u0438\u0430\u043D\u0442\u044B`, "groupBy.label": `\u0413\u0440\u0443\u043F\u043F\u0438\u0440\u043E\u0432\u0430\u0442\u044C \u043F\u043E`, "groupBy.workspace": `\u0420\u0430\u0431\u043E\u0447\u0435\u0435 \u043F\u0440\u043E\u0441\u0442\u0440\u0430\u043D\u0441\u0442\u0432\u043E`, "groupBy.workspaceTree": `\u0414\u0435\u0440\u0435\u0432\u043E \u0440\u0430\u0431\u043E\u0447\u0435\u0439 \u043E\u0431\u043B\u0430\u0441\u0442\u0438`, "groupBy.flat": `\u0412 \u043E\u0434\u043D\u043E\u043C \u0441\u043F\u0438\u0441\u043A\u0435`, "orderBy.label": `\u0417\u0430\u043A\u0430\u0437\u0430\u0442\u044C \u043F\u043E`, "orderBy.manual": `\u0420\u0443\u043A\u043E\u0432\u043E\u0434\u0441\u0442\u0432\u043E`, "orderBy.updated": `\u041F\u043E\u0441\u043B\u0435\u0434\u043D\u0435\u0435 \u043E\u0431\u043D\u043E\u0432\u043B\u0435\u043D\u0438\u0435`, "filterBy.label": `\u0424\u0438\u043B\u044C\u0442\u0440\u043E\u0432\u0430\u0442\u044C \u0441\u0435\u0430\u043D\u0441\u044B`, "viewOptions.hideArchived": `\u0421\u043A\u0440\u044B\u0442\u044C \u0432 \u0430\u0440\u0445\u0438\u0432\u0435`, "viewOptions.showArchived": `\u0412\u0441\u0435 \u0440\u0430\u0437\u0433\u043E\u0432\u043E\u0440\u044B (\u043F\u043E\u043A\u0430\u0437\u0430\u0442\u044C \u0432 \u0430\u0440\u0445\u0438\u0432\u0435)`, "viewOptions.onlyArchived": `\u0422\u043E\u043B\u044C\u043A\u043E \u0432 \u0430\u0440\u0445\u0438\u0432\u0435`, "sessions.expand": `\u041F\u043E\u043A\u0430\u0437\u0430\u0442\u044C \u0431\u043E\u043B\u044C\u0448\u0435 \u0441\u0435\u0430\u043D\u0441\u043E\u0432 {n}`, "sessions.collapse": `\u041F\u043E\u043A\u0430\u0437\u0430\u0442\u044C \u043C\u0435\u043D\u044C\u0448\u0435`, "sessions.children": `\u0414\u043E\u0447\u0435\u0440\u043D\u0438\u0435 \u0441\u0435\u0430\u043D\u0441\u044B`, "empty.none": `\u0421\u0435\u0430\u043D\u0441\u043E\u0432 \u043F\u043E\u043A\u0430 \u043D\u0435\u0442`, "empty.noneArchived": `\u0410\u0440\u0445\u0438\u0432\u0438\u0440\u043E\u0432\u0430\u043D\u043D\u044B\u0445 \u0441\u0435\u0441\u0441\u0438\u0439 \u043F\u043E\u043A\u0430 \u043D\u0435\u0442`, "empty.viewOthers": `\u041F\u043E\u0441\u043C\u043E\u0442\u0440\u0435\u0442\u044C \u0434\u0440\u0443\u0433\u0438\u0435 \u0441\u0435\u0441\u0441\u0438\u0438`, "empty.noMatches": `\u041D\u0435\u0442 \u0441\u043E\u0432\u043F\u0430\u0434\u0435\u043D\u0438\u0439`, "workspace.add": `\u0414\u043E\u0431\u0430\u0432\u0438\u0442\u044C \u0440\u0430\u0431\u043E\u0447\u0443\u044E \u043E\u0431\u043B\u0430\u0441\u0442\u044C`, "search.sessions.aria": `\u041F\u043E\u0438\u0441\u043A \u0441\u0435\u0430\u043D\u0441\u043E\u0432`, "search.placeholder": `\u041F\u043E\u0438\u0441\u043A \u043D\u0430\u0437\u0432\u0430\u043D\u0438\u0439 \u0441\u0435\u0430\u043D\u0441\u043E\u0432`, "search.clear": `\u041E\u0447\u0438\u0441\u0442\u0438\u0442\u044C \u043F\u043E\u0438\u0441\u043A`, "search.results.aria": `\u0420\u0435\u0437\u0443\u043B\u044C\u0442\u0430\u0442\u044B \u043F\u043E\u0438\u0441\u043A\u0430`, "search.pending": `\u041F\u043E\u0438\u0441\u043A \u0438\u0441\u0442\u043E\u0440\u0438\u0438 \u0441\u0435\u0430\u043D\u0441\u043E\u0432\u2026`, "search.noMatches": `\u041D\u0435\u0442 \u043F\u043E\u0434\u0445\u043E\u0434\u044F\u0449\u0438\u0445 \u0441\u0435\u0430\u043D\u0441\u043E\u0432`, "search.hasMore": `\u041F\u043E\u043A\u0430\u0437\u0430\u043D\u044B \u043F\u0435\u0440\u0432\u044B\u0435 \u0440\u0435\u0437\u0443\u043B\u044C\u0442\u0430\u0442\u044B {n}. \u0421\u0443\u0437\u044C\u0442\u0435 \u043E\u0431\u043B\u0430\u0441\u0442\u044C \u043F\u043E\u0438\u0441\u043A\u0430.`, "menu.addWorkspace": `\u0414\u043E\u0431\u0430\u0432\u0438\u0442\u044C \u0440\u0430\u0431\u043E\u0447\u0435\u0435 \u043F\u0440\u043E\u0441\u0442\u0440\u0430\u043D\u0441\u0442\u0432\u043E\u2026`, "picker.loading": `\u0417\u0430\u0433\u0440\u0443\u0437\u043A\u0430 \u0440\u0430\u0431\u043E\u0447\u0438\u0445 \u043E\u0431\u043B\u0430\u0441\u0442\u0435\u0439\u2026`, "conflict.named": `\u0420\u0430\u0431\u043E\u0447\u0430\u044F \u043E\u0431\u043B\u0430\u0441\u0442\u044C \u0441 \u0438\u043C\u0435\u043D\u0435\u043C \xAB{name}\xBB \u0443\u0436\u0435 \u0441\u0443\u0449\u0435\u0441\u0442\u0432\u0443\u0435\u0442.`, "folderError.title": `\u041D\u0435 \u0443\u0434\u0430\u043B\u043E\u0441\u044C \u043E\u0442\u043A\u0440\u044B\u0442\u044C \u043F\u0430\u043F\u043A\u0443`, "folderError.retry": `\u0412\u044B\u0431\u0440\u0430\u0442\u044C \u0435\u0449\u0435 \u0440\u0430\u0437`, "rename": `\u041F\u0435\u0440\u0435\u0438\u043C\u0435\u043D\u043E\u0432\u0430\u0442\u044C`, "rename.workspace.title": `\u041F\u0435\u0440\u0435\u0438\u043C\u0435\u043D\u043E\u0432\u0430\u0442\u044C \u0440\u0430\u0431\u043E\u0447\u0443\u044E \u043E\u0431\u043B\u0430\u0441\u0442\u044C`, "rename.session.title": `\u041F\u0435\u0440\u0435\u0438\u043C\u0435\u043D\u043E\u0432\u0430\u0442\u044C \u0441\u0435\u0430\u043D\u0441`, "field.workspaceName": `\u0418\u043C\u044F \u0440\u0430\u0431\u043E\u0447\u0435\u0439 \u043E\u0431\u043B\u0430\u0441\u0442\u0438`, "field.sessionName": `\u0418\u043C\u044F \u0441\u0435\u0430\u043D\u0441\u0430`, "delete.workspace": `\u0423\u0434\u0430\u043B\u0438\u0442\u044C \u0440\u0430\u0431\u043E\u0447\u0443\u044E \u043E\u0431\u043B\u0430\u0441\u0442\u044C`, "delete.desc": `\u042D\u0442\u043E \u0443\u0434\u0430\u043B\u0438\u0442 \xAB{name}\xBB \u0438\u0437 \u0441\u043F\u0438\u0441\u043A\u0430 \u0440\u0430\u0431\u043E\u0447\u0435\u0439 \u043E\u0431\u043B\u0430\u0441\u0442\u0438. \u0416\u0443\u0440\u043D\u0430\u043B\u044B \u043F\u0430\u043F\u043E\u043A \u0438 \u0441\u0435\u0430\u043D\u0441\u043E\u0432 \u0431\u0443\u0434\u0443\u0442 \u0441\u043E\u0445\u0440\u0430\u043D\u0435\u043D\u044B. \u0415\u0433\u043E \u0441\u0435\u0430\u043D\u0441\u044B \u043F\u043E\u044F\u0432\u044F\u0442\u0441\u044F \u0432 \u0440\u0430\u0437\u0434\u0435\u043B\u0435 \xAB\u0420\u0430\u0437\u0433\u0440\u0443\u043F\u043F\u0438\u0440\u043E\u0432\u0430\u043D\u043E\xBB.`, "delete.pending": `\u0423\u0434\u0430\u043B\u0435\u043D\u0438\u0435 \u0440\u0430\u0431\u043E\u0447\u0435\u0439 \u043E\u0431\u043B\u0430\u0441\u0442\u0438\u2026`, "menu.fork": `\u0421\u043E\u0437\u0434\u0430\u0442\u044C \u043E\u0442\u0432\u0435\u0442\u0432\u043B\u0435\u043D\u0438\u0435 \u0441\u0435\u0430\u043D\u0441\u0430`, "menu.archiveSession": `\u0410\u0440\u0445\u0438\u0432 \u0441\u0435\u0430\u043D\u0441\u0430`, "menu.unarchiveSession": `\u0420\u0430\u0437\u0430\u0440\u0445\u0438\u0432\u0438\u0440\u043E\u0432\u0430\u0442\u044C \u0441\u0435\u0430\u043D\u0441`, "menu.pinSession": `\u0417\u0430\u043A\u0440\u0435\u043F\u0438\u0442\u044C \u0441\u0435\u0430\u043D\u0441`, "menu.unpinSession": `\u041E\u0442\u043A\u0440\u0435\u043F\u0438\u0442\u044C \u0441\u0435\u0430\u043D\u0441`, "menu.sessionId": `\u041A\u043E\u043F\u0438\u0440\u043E\u0432\u0430\u0442\u044C \u0438\u0434\u0435\u043D\u0442\u0438\u0444\u0438\u043A\u0430\u0442\u043E\u0440 \u0441\u0435\u0430\u043D\u0441\u0430`, "toast.sessionIdCopied": `\u0418\u0434\u0435\u043D\u0442\u0438\u0444\u0438\u043A\u0430\u0442\u043E\u0440 \u0441\u0435\u0430\u043D\u0441\u0430 \u0441\u043A\u043E\u043F\u0438\u0440\u043E\u0432\u0430\u043D.`, "toast.sessionIdCopyFailed": `\u041A\u043E\u043F\u0438\u0440\u043E\u0432\u0430\u0442\u044C \u043D\u0435 \u0443\u0434\u0430\u043B\u043E\u0441\u044C. \u041F\u043E\u043F\u0440\u043E\u0431\u0443\u0439\u0442\u0435 \u0435\u0449\u0435 \u0440\u0430\u0437.`, "row.archived": `\u0412 \u0430\u0440\u0445\u0438\u0432\u0435`, "row.pinned": `\u0417\u0430\u043A\u0440\u0435\u043F\u043B\u0435\u043D\u043E`, "toast.archivedNotOpenable": `\u0410\u0440\u0445\u0438\u0432\u0438\u0440\u043E\u0432\u0430\u043D\u043D\u044B\u0435 \u0441\u0435\u0430\u043D\u0441\u044B \u043D\u0435\u0432\u043E\u0437\u043C\u043E\u0436\u043D\u043E \u043E\u0442\u043A\u0440\u044B\u0442\u044C. \u0420\u0430\u0437\u0430\u0440\u0445\u0438\u0432\u0438\u0440\u0443\u0439\u0442\u0435 \u0435\u0433\u043E \u0434\u043B\u044F \u043F\u0440\u043E\u0441\u043C\u043E\u0442\u0440\u0430.`, "toast.archived": `\u0421\u0435\u0441\u0441\u0438\u044F \u0437\u0430\u0430\u0440\u0445\u0438\u0432\u0438\u0440\u043E\u0432\u0430\u043D\u0430. \u0412\u044B \u043C\u043E\u0436\u0435\u0442\u0435 `, "toast.stoppedAndArchived": `\u0421\u0435\u0430\u043D\u0441 \u043E\u0441\u0442\u0430\u043D\u043E\u0432\u043B\u0435\u043D \u0438 \u0437\u0430\u0430\u0440\u0445\u0438\u0432\u0438\u0440\u043E\u0432\u0430\u043D. \u0412\u044B \u043C\u043E\u0436\u0435\u0442\u0435 `, "archive.confirm.title": `\u041E\u0441\u0442\u0430\u043D\u043E\u0432\u0438\u0442\u044C \u0438 \u0437\u0430\u0430\u0440\u0445\u0438\u0432\u0438\u0440\u043E\u0432\u0430\u0442\u044C \u044D\u0442\u043E\u0442 \u0441\u0435\u0430\u043D\u0441?`, "archive.confirm.desc": `\u041D\u0430\u0434 \xAB{title}\xBB \u0432\u0441\u0435 \u0435\u0449\u0435 \u0432\u0435\u0434\u0435\u0442\u0441\u044F \u0440\u0430\u0431\u043E\u0442\u0430. \u0410\u0440\u0445\u0438\u0432\u0438\u0440\u043E\u0432\u0430\u043D\u0438\u0435 \u043E\u0441\u0442\u0430\u043D\u0430\u0432\u043B\u0438\u0432\u0430\u0435\u0442 \u0435\u0433\u043E \u043F\u0435\u0440\u0432\u044B\u043C; \u0432\u043E\u0441\u0441\u0442\u0430\u043D\u043E\u0432\u0438\u0442\u044C \u0441\u0435\u0441\u0441\u0438\u044E \u043C\u043E\u0436\u043D\u043E \u043F\u043E\u0437\u0436\u0435 \u0438\u0437 \u0444\u0438\u043B\u044C\u0442\u0440\u0430 \xAB\u0412\u0441\u0435 \u0440\u0430\u0437\u0433\u043E\u0432\u043E\u0440\u044B (\u043F\u043E\u043A\u0430\u0437\u0430\u0442\u044C \u0432 \u0430\u0440\u0445\u0438\u0432\u0435)\xBB \u0432 \u0431\u043E\u043A\u043E\u0432\u043E\u0439 \u043F\u0430\u043D\u0435\u043B\u0438, \u043F\u0440\u0438 \u044D\u0442\u043E\u043C \u043E\u0441\u0442\u0430\u043D\u043E\u0432\u043B\u0435\u043D\u043D\u0430\u044F \u0440\u0430\u0431\u043E\u0442\u0430 \u043D\u0435 \u0432\u043E\u0437\u043E\u0431\u043D\u043E\u0432\u0438\u0442\u0441\u044F \u0441\u0430\u043C\u0430 \u043F\u043E \u0441\u0435\u0431\u0435.`, "archive.confirm.activity": `\u0420\u0430\u0431\u043E\u0442\u0430, \u043A\u043E\u0442\u043E\u0440\u0430\u044F \u0431\u0443\u0434\u0435\u0442 \u043E\u0441\u0442\u0430\u043D\u043E\u0432\u043B\u0435\u043D\u0430`, "archive.confirm.turn": `\u0422\u0435\u043A\u0443\u0449\u0438\u0439 \u0445\u043E\u0434`, "archive.confirm.subagents.one": `{n} \u0440\u0430\u0431\u043E\u0442\u0430\u044E\u0449\u0438\u0439 \u0441\u0443\u0431\u0430\u0433\u0435\u043D\u0442: {names}`, "archive.confirm.subagents.other": `{n} \u0440\u0430\u0431\u043E\u0442\u0430\u044E\u0449\u0438\u0435 \u0441\u0443\u0431\u0430\u0433\u0435\u043D\u0442\u044B: {names}`, "archive.confirm.jobs.one": `{n} \u0444\u043E\u043D\u043E\u0432\u043E\u0435 \u0437\u0430\u0434\u0430\u043D\u0438\u0435: {names}`, "archive.confirm.jobs.other": `{n} \u0444\u043E\u043D\u043E\u0432\u044B\u0435 \u0437\u0430\u0434\u0430\u043D\u0438\u044F: {names}`, "archive.confirm.schedules.one": `\u0417\u0430\u043F\u043B\u0430\u043D\u0438\u0440\u043E\u0432\u0430\u043D\u043D\u043E\u0435 \u043D\u0430\u043F\u043E\u043C\u0438\u043D\u0430\u043D\u0438\u0435 {n}: {names}`, "archive.confirm.schedules.other": `\u0417\u0430\u043F\u043B\u0430\u043D\u0438\u0440\u043E\u0432\u0430\u043D\u043D\u044B\u0435 \u043D\u0430\u043F\u043E\u043C\u0438\u043D\u0430\u043D\u0438\u044F {n}: {names}`, "archive.confirm.other.one": `{n} \u0434\u0440\u0443\u0433\u043E\u0439 \u044D\u043B\u0435\u043C\u0435\u043D\u0442 \u0440\u0430\u0431\u043E\u0442\u044B ({kind})`, "archive.confirm.other.other": `{n} \u043F\u0440\u043E\u0447\u0438\u0435 \u0440\u0430\u0431\u043E\u0442\u044B ({kind})`, "archive.confirm.listSeparator": `, `, "archive.confirm.action": `\u041E\u0441\u0442\u0430\u043D\u043E\u0432\u0438\u0442\u044C \u0438 \u0437\u0430\u0430\u0440\u0445\u0438\u0432\u0438\u0440\u043E\u0432\u0430\u0442\u044C`, "archive.confirm.pending": `\u041E\u0441\u0442\u0430\u043D\u043E\u0432\u043A\u0430 \u0438 \u0430\u0440\u0445\u0438\u0432\u0438\u0440\u043E\u0432\u0430\u043D\u0438\u0435\u2026`, "toast.archivedUndo": `\u043E\u0442\u043C\u0435\u043D\u0438\u0442\u044C`, "toast.archivedOr": ` \u0438\u043B\u0438 `, "toast.archivedFilter": `\u0444\u0438\u043B\u044C\u0442\u0440\u043E\u0432\u0430\u0442\u044C \u0430\u0440\u0445\u0438\u0432\u0438\u0440\u043E\u0432\u0430\u043D\u043D\u044B\u0435 \u0441\u0435\u0430\u043D\u0441\u044B`, "toast.pinFailed": `\u041D\u0435 \u0443\u0434\u0430\u043B\u043E\u0441\u044C \u0437\u0430\u043A\u0440\u0435\u043F\u0438\u0442\u044C. \u041F\u043E\u0432\u0442\u043E\u0440\u0438\u0442\u0435 \u043F\u043E\u043F\u044B\u0442\u043A\u0443 \u043F\u043E\u0437\u0436\u0435.`, "toast.unpinFailed": `\u041D\u0435 \u0443\u0434\u0430\u043B\u043E\u0441\u044C \u043E\u0442\u043A\u0440\u0435\u043F\u0438\u0442\u044C. \u041F\u043E\u0432\u0442\u043E\u0440\u0438\u0442\u0435 \u043F\u043E\u043F\u044B\u0442\u043A\u0443 \u043F\u043E\u0437\u0436\u0435.`, "toast.createFailed": `\u041D\u0435 \u0443\u0434\u0430\u043B\u043E\u0441\u044C \u0441\u043E\u0437\u0434\u0430\u0442\u044C \u043D\u043E\u0432\u044B\u0439 \u0441\u0435\u0430\u043D\u0441: {message}.`, "toast.forkRequiresOpen": `\u041E\u0442\u043A\u0440\u043E\u0439\u0442\u0435 \u0438\u0441\u0445\u043E\u0434\u043D\u044B\u0439 \u0441\u0435\u0430\u043D\u0441, \u0447\u0442\u043E\u0431\u044B \u0437\u0430\u0432\u0435\u0440\u0448\u0438\u0442\u044C \u043C\u0438\u0433\u0440\u0430\u0446\u0438\u044E, \u043F\u0440\u0435\u0436\u0434\u0435 \u0447\u0435\u043C \u0441\u043E\u0437\u0434\u0430\u0432\u0430\u0442\u044C \u0432\u0435\u0442\u043A\u0443.`, "toast.openForkSource": `\u041E\u0442\u043A\u0440\u044B\u0442\u044C \u0438\u0441\u0445\u043E\u0434\u043D\u044B\u0439 \u0441\u0435\u0430\u043D\u0441`, "sessions.count.one": `\u0421\u0435\u0430\u043D\u0441 {n}`, "sessions.count.other": `\u0421\u0435\u0441\u0441\u0438\u0438 {n}`, "actions.workspace.aria": `\u0414\u0435\u0439\u0441\u0442\u0432\u0438\u044F \u0440\u0430\u0431\u043E\u0447\u0435\u0439 \u043E\u0431\u043B\u0430\u0441\u0442\u0438 \u0434\u043B\u044F {name}`, "actions.session.aria": `\u0414\u0435\u0439\u0441\u0442\u0432\u0438\u044F \u0441\u0435\u0430\u043D\u0441\u0430 \u0434\u043B\u044F {name}`, "actions.archive": `\u0410\u0440\u0445\u0438\u0432`, "actions.unarchive": `\u0420\u0430\u0437\u0430\u0440\u0445\u0438\u0432\u0438\u0440\u043E\u0432\u0430\u0442\u044C`, "actions.pin": `\u0417\u0430\u043A\u0440\u0435\u043F\u0438\u0442\u044C`, "actions.unpin": `\u041E\u0442\u043A\u0440\u0435\u043F\u0438\u0442\u044C`, "actions.newSession": `\u041D\u043E\u0432\u0430\u044F \u0441\u0435\u0441\u0441\u0438\u044F`, "actions.newSession.aria": `\u041D\u043E\u0432\u0430\u044F \u0441\u0435\u0441\u0441\u0438\u044F \u0432 {name}`, "status.running": `\u0411\u0435\u0433`, "status.subagentsRunning.one": `\u0421\u0443\u0431\u0430\u0433\u0435\u043D\u0442 {n} \u0440\u0430\u0431\u043E\u0442\u0430\u0435\u0442`, "status.subagentsRunning.other": `\u0421\u0443\u0431\u0430\u0433\u0435\u043D\u0442\u044B {n} \u0440\u0430\u0431\u043E\u0442\u0430\u044E\u0442`, "status.idle": `\u041F\u0440\u043E\u0441\u0442\u043E\u0439`, "status.waitingApproval": `\u041E\u0436\u0438\u0434\u0430\u043D\u0438\u0435 \u043E\u0434\u043E\u0431\u0440\u0435\u043D\u0438\u044F`, "status.planReview": `\u041F\u043B\u0430\u043D \u043E\u0436\u0438\u0434\u0430\u0435\u0442 \u0440\u0430\u0441\u0441\u043C\u043E\u0442\u0440\u0435\u043D\u0438\u044F`, "status.waitingAnswer": `\u041E\u0436\u0438\u0434\u0430\u043D\u0438\u0435 \u043E\u0442\u0432\u0435\u0442\u0430`, "status.compact.approval": `\u041E\u0434\u043E\u0431\u0440\u0435\u043D\u0438\u0435`, "status.compact.planReview": `\u041E\u0431\u0437\u043E\u0440 \u043F\u043B\u0430\u043D\u0430`, "status.compact.answer": `\u041E\u0442\u0432\u0435\u0442`, "status.completed": `\u0417\u0430\u0432\u0435\u0440\u0448\u0435\u043D\u043E`, "hover.created": `\u0421\u043E\u0437\u0434\u0430\u043D\u043E {time}`, "hover.copied": `\u0421\u043A\u043E\u043F\u0438\u0440\u043E\u0432\u0430\u043D\u043E`, "date.ymd": `{y}-{m}-{d}`, "time.now": `\u0441\u0435\u0439\u0447\u0430\u0441`, "time.minutes": `{n}\u043C\u0438\u043D`, "time.hours": `{n}h`, "time.days": `{n}d`, "time.months": `{n}mo`, "time.years": `{n}y`, "time.ago": `{t} \u043D\u0430\u0437\u0430\u0434` };
    const pt2 = { "defaultWorkspace.failed": `N\xE3o foi poss\xEDvel criar o espa\xE7o de trabalho padr\xE3o. Use Escolher espa\xE7o de trabalho para selecionar uma pasta.`, "draft.workspaceRequired": `Escolha um espa\xE7o de trabalho primeiro.`, "draft.initializationFailed": `N\xE3o foi poss\xEDvel preencher o rascunho. Por favor, tente novamente em breve.`, "group.ungrouped": `Desagrupado`, "session.new": `Nova sess\xE3o`, "session.untitled": `Sem t\xEDtulo`, "shortcut.noSession": `Selecione uma sess\xE3o primeiro`, "shortcut.noPicker": `Seletor de diret\xF3rio indispon\xEDvel`, "shortcut.directoryBusy": `Selecionando ou adicionando um espa\xE7o de trabalho`, "shortcut.noCompletedTurn": `Esta sess\xE3o n\xE3o tem turno conclu\xEDdo`, "shortcut.forkFailed": `N\xE3o foi poss\xEDvel bifurcar a sess\xE3o. Tente novamente.`, "section.workspaces": `Espa\xE7os de trabalho`, "section.sessions": `Sess\xF5es`, "viewOptions.label": `Ver op\xE7\xF5es`, "groupBy.label": `Agrupar por`, "groupBy.workspace": `Espa\xE7o de trabalho`, "groupBy.workspaceTree": `\xC1rvore do espa\xE7o de trabalho`, "groupBy.flat": `Em uma lista`, "orderBy.label": `Encomendar por`, "orderBy.manual": `Manuais`, "orderBy.updated": `\xDAltima atualiza\xE7\xE3o`, "filterBy.label": `Filtrar sess\xF5es`, "viewOptions.hideArchived": `Ocultar arquivado`, "viewOptions.showArchived": `Todas as conversas (mostrar arquivadas)`, "viewOptions.onlyArchived": `Somente arquivado`, "sessions.expand": `Mostrar mais {n} sess\xF5es`, "sessions.collapse": `Mostrar menos`, "sessions.children": `Sess\xF5es filhas`, "empty.none": `Ainda n\xE3o h\xE1 sess\xF5es`, "empty.noneArchived": `Ainda n\xE3o h\xE1 sess\xF5es arquivadas`, "empty.viewOthers": `Ver outras sess\xF5es`, "empty.noMatches": `Nenhuma correspond\xEAncia`, "workspace.add": `Adicionar espa\xE7o de trabalho`, "search.sessions.aria": `Buscar sess\xF5es`, "search.placeholder": `Pesquisar nomes de sess\xF5es`, "search.clear": `Limpar pesquisa`, "search.results.aria": `Resultados da pesquisa`, "search.pending": `Pesquisando hist\xF3rico da sess\xE3o\u2026`, "search.noMatches": `Nenhuma sess\xE3o correspondente`, "search.hasMore": `Mostrando os primeiros {n} resultados. Restrinja sua pesquisa.`, "menu.addWorkspace": `Adicionar espa\xE7o de trabalho\u2026`, "picker.loading": `Carregando \xE1reas de trabalho\u2026`, "conflict.named": `J\xE1 existe um espa\xE7o de trabalho chamado \u201C{name}\u201D.`, "folderError.title": `N\xE3o foi poss\xEDvel abrir a pasta`, "folderError.retry": `Escolha novamente`, "rename": `Renomear`, "rename.workspace.title": `Renomear espa\xE7o de trabalho`, "rename.session.title": `Renomear sess\xE3o`, "field.workspaceName": `Nome do espa\xE7o de trabalho`, "field.sessionName": `Nome da sess\xE3o`, "delete.workspace": `Excluir espa\xE7o de trabalho`, "delete.desc": `Isso remove \u201C{name}\u201D da lista de espa\xE7os de trabalho. A pasta e os logs de sess\xE3o ser\xE3o mantidos. Suas sess\xF5es aparecer\xE3o em Desagrupado.`, "delete.pending": `Excluindo espa\xE7o de trabalho\u2026`, "menu.fork": `Bifurcar sess\xE3o`, "menu.archiveSession": `Sess\xE3o de arquivamento`, "menu.unarchiveSession": `Desarquivar sess\xE3o`, "menu.pinSession": `Fixar sess\xE3o`, "menu.unpinSession": `Desafixar sess\xE3o`, "menu.sessionId": `Copiar ID da sess\xE3o`, "toast.sessionIdCopied": `ID da sess\xE3o copiado`, "toast.sessionIdCopyFailed": `Falha na c\xF3pia. Tente novamente.`, "row.archived": `Arquivado`, "row.pinned": `Fixado`, "toast.archivedNotOpenable": `As sess\xF5es arquivadas n\xE3o podem ser abertas. Desarquive-o para visualizar.`, "toast.archived": `Sess\xE3o arquivada. Voc\xEA pode `, "toast.stoppedAndArchived": `Sess\xE3o interrompida e arquivada. Voc\xEA pode `, "archive.confirm.title": `Parar e arquivar esta sess\xE3o?`, "archive.confirm.desc": `\u201C{title}\u201D ainda tem trabalho em andamento. O arquivamento interrompe primeiro; voc\xEA pode restaurar a sess\xE3o posteriormente a partir do filtro \u201CTodas as conversas (mostrar arquivadas)\u201D na barra lateral, e o trabalho interrompido n\xE3o ser\xE1 retomado por conta pr\xF3pria.`, "archive.confirm.activity": `Obra que ser\xE1 interrompida`, "archive.confirm.turn": `O turno em andamento`, "archive.confirm.subagents.one": `{n} subagente em execu\xE7\xE3o: {names}`, "archive.confirm.subagents.other": `{n} executando subagentes: {names}`, "archive.confirm.jobs.one": `{n} trabalho em segundo plano: {names}`, "archive.confirm.jobs.other": `{n} trabalhos em segundo plano: {names}`, "archive.confirm.schedules.one": `{n} lembrete programado: {names}`, "archive.confirm.schedules.other": `{n} lembretes programados: {names}`, "archive.confirm.other.one": `{n} outro item de trabalho ({kind})`, "archive.confirm.other.other": `{n} outros itens de trabalho ({kind})`, "archive.confirm.listSeparator": `, `, "archive.confirm.action": `Pare e arquive`, "archive.confirm.pending": `Parando e arquivando\u2026`, "toast.archivedUndo": `desfazer`, "toast.archivedOr": ` ou `, "toast.archivedFilter": `filtrar sess\xF5es arquivadas`, "toast.pinFailed": `N\xE3o foi poss\xEDvel fixar. Tente novamente mais tarde.`, "toast.unpinFailed": `N\xE3o foi poss\xEDvel desafixar. Tente novamente mais tarde.`, "toast.createFailed": `Falha na nova sess\xE3o: {message}`, "toast.forkRequiresOpen": `Abra a sess\xE3o original para concluir a migra\xE7\xE3o antes de criar uma ramifica\xE7\xE3o.`, "toast.openForkSource": `Abrir sess\xE3o original`, "sessions.count.one": `{n} sess\xE3o`, "sessions.count.other": `{n} sess\xF5es`, "actions.workspace.aria": `A\xE7\xF5es do espa\xE7o de trabalho para {name}`, "actions.session.aria": `A\xE7\xF5es de sess\xE3o para {name}`, "actions.archive": `Arquivo`, "actions.unarchive": `Desarquivar`, "actions.pin": `Fixar`, "actions.unpin": `Desafixar`, "actions.newSession": `Nova sess\xE3o`, "actions.newSession.aria": `Nova sess\xE3o em {name}`, "status.running": `Correndo`, "status.subagentsRunning.one": `{n} subagente em execu\xE7\xE3o`, "status.subagentsRunning.other": `{n} subagentes em execu\xE7\xE3o`, "status.idle": `Inativo`, "status.waitingApproval": `Aguardando aprova\xE7\xE3o`, "status.planReview": `Plano aguardando revis\xE3o`, "status.waitingAnswer": `Esperando por resposta`, "status.compact.approval": `Aprova\xE7\xE3o`, "status.compact.planReview": `Revis\xE3o do plano`, "status.compact.answer": `Resposta`, "status.completed": `Conclu\xEDdo`, "hover.created": `Criado {time}`, "hover.copied": `Copiado`, "date.ymd": `{y}-{m}-{d}`, "time.now": `agora`, "time.minutes": `{n}min`, "time.hours": `{n}h`, "time.days": `{n}d`, "time.months": `{n} m\xEAs`, "time.years": `{n}s`, "time.ago": `{t} atr\xE1s` };
    const NS = `workspace`;
    const inject = [`contextMenus`, `slots`, `sessions`, `workspaces`, `locale`, `remote`, `remote.directoryPicker`, `layout`, `shortcuts`, `remoteAccess`];
    function apply(ctx) {
      const sessions = ctx.get(`sessions`);
      const workspaces = ctx.get(`workspaces`);
      const viewHandle = createWorkspaceViewStore();
      const viewInstance = viewHandle.create();
      const viewStore = { ...viewHandle, create: () => viewInstance };
      const rowToast = (0, _deepseek_ai_dsh_client_store.createSnapshotStore)(null);
      let toastSeq = 0;
      const notify = (toast) => {
        rowToast.set({ ...toast, seq: ++toastSeq });
      };
      const uiWorkspace = new UiWorkspaceService(ctx, ctx.remote.directoryPicker, workspaces, sessions, viewInstance.actions, notify, Boolean(ctx.get(`loader`)));
      ctx.slots.provideRoot({ hooks: { workspaces: workspaces.list }, keyedHooks: { workspaceAccess: (workspaceId, action) => action === void 0 ? void 0 : ctx.remoteAccess.source(`workspace`, workspaceId, action) } });
      ctx.effect(() => ctx.locale.register(NS, { zh, en: en2, ja, es, fr: fr2, de: de2, ru, pt: pt2 }), `ui-workspace: dictionaries`);
      const shortcutControls = createWorkspaceShortcutControls();
      const searchSessions = async (query, signal) => {
        const result = await sessions.search(query, signal);
        if (!result.ok) throw new Error(result.error.message);
        return result.value;
      };
      const flowSource = (hole) => ({ getSnapshot: () => ctx.slots.entries(hole).length > 0, subscribe: (listener) => ctx.slots.subscribe(hole, listener) });
      const browserFlowSource = flowSource(`sidebar.workspaces.directoryFlow`);
      const hostInfo = { getSnapshot: () => ctx.remote.$host, subscribe: (listener) => ctx.on(`connection/reset`, listener) };
      const pickerFlowSource = flowSource(`conversation.hero.workspace.directoryFlow`);
      const factoryFlowSource = flowSource(`workspace.picker.directoryFlow`);
      const openSession = (sessionId) => {
        uiWorkspace.openSession(sessionId);
      };
      const pinnedSet = derive(workspaces.list, (snapshot) => new Set(snapshot.pinnedSessionIds));
      const archivedSet = derive(workspaces.list, (snapshot) => new Set(snapshot.archivedSessionIds));
      const renameRequest = derive(shortcutControls.state, (state) => state.renameTarget);
      const archiveRequest = (0, _deepseek_ai_dsh_client_store.createSnapshotStore)(null);
      const requestSessionRename = shortcutControls.rename;
      const unarchiveSession = (sessionId) => {
        uiWorkspace.unarchiveSession(sessionId).catch((reason) => {
          console.warn(`session unarchive rejected:`, reason);
        });
      };
      const renameSession = async (sessionId, title) => {
        const result = await sessions.using(sessionId, { source: `workspaceOperation` }, (reference) => reference.binding.session.rename(title));
        if (!result.ok) throw new Error(result.error.message);
      };
      const pinInjected = () => ({ hooks: { pinned: pinnedSet, archived: archivedSet }, pinSession: (sessionId) => {
        uiWorkspace.pinSession(sessionId).catch(() => {
          notify({ kind: `pinFailed` });
        });
      }, unpinSession: (sessionId) => {
        uiWorkspace.unpinSession(sessionId).catch(() => {
          notify({ kind: `unpinFailed` });
        });
      } });
      ctx.on(`workspace/archive-followup-failed`, (sessionId, text) => {
        if (archivedSet.getSnapshot().has(sessionId)) notify({ kind: `archived`, sessionId, message: text, tone: `warning` });
      });
      ctx.on(`workspace/archive-followup-settled`, (sessionId) => {
        if (archivedSet.getSnapshot().has(sessionId)) notify({ kind: `archived`, sessionId });
      });
      const archiveNotice = async (sessionId, kind) => {
        let message;
        try {
          message = await ctx.waterfall(`workspace/archive-notice`, sessionId, () => Promise.resolve(void 0));
        } catch (error) {
          console.warn(`session archive notice unavailable:`, error);
        }
        notify({ kind, sessionId, ...message === void 0 ? {} : { message: message.text, tone: message.tone } });
      };
      const archiveInjected = () => ({ hooks: { archived: archivedSet }, archiveSession: (sessionId) => {
        uiWorkspace.archiveSession(sessionId).then(() => archiveNotice(sessionId, `archived`)).catch((reason) => {
          const activity = activeSessionRefusal(reason);
          if (activity === void 0) {
            console.warn(`session archive rejected:`, reason);
            return;
          }
          const displayTitle2 = sessions.list.getSnapshot().byId[sessionId]?.displayTitle ?? sessionId;
          archiveRequest.set({ sessionId, displayTitle: displayTitle2, activity });
        });
      }, unarchiveSession });
      installWorkspaceShortcuts(ctx, uiWorkspace, shortcutControls, archiveInjected().archiveSession, (reason) => {
        notify({ kind: `shortcutForkFailed`, reason });
      });
      const archiveConfirmInjected = () => ({ hooks: { archiveRequest }, settleSessionArchive: () => {
        archiveRequest.set(null);
      }, stopAndArchiveSession: async (sessionId) => {
        await uiWorkspace.archiveSession(sessionId, { stopActivity: true });
        await archiveNotice(sessionId, `stoppedAndArchived`);
      } });
      const forkInjected = () => ({ forkSession: (sessionId) => {
        uiWorkspace.forkSession(sessionId, (childId) => {
          ctx.get(`productAnalytics`)?.track(`branch_session_click`, { session_id: childId, parent_session_id: sessionId, click_position: `sidebar` });
        }, { allowMigration: false }).catch((error) => {
          if (error instanceof Error && error.name === `SessionForkError` && error.rpcError.code === `session/migration-required`) notify({ kind: `forkRequiresOpen`, sessionId });
        });
      } });
      const sessionIdInjected = () => ({ copySessionId: async (sessionId) => {
        notify({ kind: await (0, _deepseek_ai_dsh_client_ui_primitives.writeClipboard)(sessionId) ? `sessionIdCopied` : `sessionIdCopyFailed` });
      } });
      const renameInjected = () => ({ requestSessionRename });
      const renameDialogInjected = () => ({ hooks: { renameRequest }, settleSessionRename: shortcutControls.closeRename, renameSession });
      registerToasts(ctx, viewStore, { undoArchive: unarchiveSession, showArchived: () => {
        viewInstance.actions.setArchivedFilter(`show`);
      }, openForkSource: (sessionId) => {
        if (workspaces.list.getSnapshot().archivedSessionIds.includes(sessionId)) {
          notify({ kind: `archivedNotOpenable` });
          return;
        }
        openSession(sessionId);
      } });
      const rowToastInjected = () => ({ hooks: { toast: rowToast }, dismissToast: () => {
        rowToast.set(null);
      } });
      const workspaceActionRequest = (0, _deepseek_ai_dsh_client_store.createSnapshotStore)(null);
      const requestWorkspaceAction = (workspaceId, displayTitle2, action) => {
        const workspace = workspaces.list.getSnapshot().items.find((row) => row.workspaceId === workspaceId);
        if (workspace === void 0 || !ctx.remoteAccess.source(`workspace`, workspaceId, `workspace/${action}`).getSnapshot()) return;
        workspaceActionRequest.set({ action, workspaceId, displayTitle: displayTitle2, storedTitle: workspace.title });
      };
      ctx.slots.inject(`contextMenu.icon`, function* () {
        for (const [key, Icon] of Object.entries({ "workspace.rename": _deepseek_ai_dsh_client_ui_primitives.IconEditOutlineRegular, "workspace.delete": _deepseek_ai_dsh_client_ui_primitives.IconTrashOutlineRegular, "workspace.pin": _deepseek_ai_dsh_client_ui_primitives.IconPinOutlineRegular, "workspace.unpin": _deepseek_ai_dsh_client_ui_primitives.IconPinFillRegular, "workspace.archive": _deepseek_ai_dsh_client_ui_primitives.IconArchiveOutlineRegular, "workspace.unarchive": _deepseek_ai_dsh_client_ui_primitives.IconUnarchiveOutlineRegular, "workspace.fork": _deepseek_ai_dsh_client_ui_primitives.IconBranchOutlineRegular, "workspace.copy": _deepseek_ai_dsh_client_ui_primitives.IconCopyOutlineRegular })) yield ctx.slots.register({ name: `contextMenu.icon`, key }, Icon);
      });
      ctx.effect(() => ctx.contextMenus.register({ id: `workspace.rename`, target: `workspace`, order: 100, resolve: ({ workspaceId, displayTitle: displayTitle2 }) => ctx.remoteAccess.source(`workspace`, workspaceId, `workspace/rename`).getSnapshot() ? [{ id: `rename`, label: ctx.locale.bind(NS)(`rename`), icon: { key: `workspace.rename` }, run: () => {
        requestWorkspaceAction(workspaceId, displayTitle2, `rename`);
      } }] : [] }), `workspace: rename menu action`);
      ctx.effect(() => ctx.contextMenus.register({ id: `workspace.delete`, target: `workspace`, order: 300, resolve: ({ workspaceId, displayTitle: displayTitle2 }) => ctx.remoteAccess.source(`workspace`, workspaceId, `workspace/delete`).getSnapshot() ? [{ id: `delete`, label: ctx.locale.bind(NS)(`delete.workspace`), icon: { key: `workspace.delete` }, danger: true, separatorBefore: true, run: () => {
        requestWorkspaceAction(workspaceId, displayTitle2, `delete`);
      } }] : [] }), `workspace: delete menu action`);
      const browserInjected = () => ({ settleWorkspaceAction: () => {
        workspaceActionRequest.set(null);
      }, startSession: (workspaceId, options) => {
        uiWorkspace.startSession(workspaceId, options);
      }, open: openSession, searchSessions, searchResultLimit: sessions.searchResultLimit, requestSessionRename, notifyArchivedNotOpenable: () => {
        notify({ kind: `archivedNotOpenable` });
      }, renameWorkspace: async (workspaceId, title) => {
        await workspaces.rename(workspaceId, title);
      }, deleteWorkspace: async (workspaceId) => {
        await workspaces.delete(workspaceId);
      }, insertWorkspaceBefore: async (workspaceId, beforeWorkspaceId) => {
        await workspaces.insertBefore(workspaceId, beforeWorkspaceId);
      }, unarchiveSession: async (sessionId) => {
        await uiWorkspace.unarchiveSession(sessionId);
      }, createWorkspace: (input) => workspaces.create(input), requestSearch: shortcutControls.search, requestAddWorkspace: shortcutControls.add, closeAddWorkspace: shortcutControls.closeAdd, setDirectoryBusy: shortcutControls.directoryBusy, hooks: { workspaceActionRequest, contextMenuTarget: ctx.contextMenus.active, directoryFlow: browserFlowSource, hostInfo, workspaceShortcuts: shortcutControls.state, shortcuts: ctx.shortcuts.catalog } });
      const pickerInjected = (directoryFlow) => () => ({ createWorkspace: (input) => workspaces.create(input), hooks: { directoryFlow } });
      ctx.slots.inject(`sidebar.workspaces`, () => ctx.slots.register({ name: `sidebar.workspaces`, children: { "sidebar.workspaces.directoryFlow": { kind: `single`, scope: `root` }, "sidebar.workspaces.session.row.action": { kind: `list`, scope: `root` }, "sidebar.session.row.leading": { kind: `list`, scope: `root`, inline: true }, "sidebar.session.row.trailing": { kind: `list`, scope: `root`, inline: true }, "sidebar.session.row.hover": { kind: `list`, scope: `root` } }, store: viewStore, inject: browserInjected, locale: NS }, WorkspaceBrowser));
      ctx.slots.inject(`contextMenu.content`, () => ctx.slots.register({ name: `contextMenu.content`, key: `session`, children: { "sidebar.workspaces.session.menu.item": { kind: `list`, scope: `root`, inject: { hooks: { menuOpenState: menuOpenStateFactory, shortcuts: ctx.shortcuts.catalog } } } } }, SessionMenu));
      registerSessionMenus(ctx, { ...pinInjected(), ...archiveInjected(), ...renameInjected(), ...forkInjected(), ...sessionIdInjected() });
      ctx.slots.inject(`sidebar.workspaces.session.row.action`, function* () {
        yield ctx.slots.register({ name: `sidebar.workspaces.session.row.action`, id: `archive`, order: 100, locale: NS, inject: archiveInjected }, ArchiveSessionRowButton);
        yield ctx.slots.register({ name: `sidebar.workspaces.session.row.action`, id: `pin`, order: 200, locale: NS, inject: pinInjected }, PinSessionRowButton);
      });
      ctx.slots.inject(`shell.overlay`, function* () {
        yield ctx.slots.register({ name: `shell.overlay`, id: `workspace.session-rename`, locale: NS, inject: renameDialogInjected }, SessionRenameDialog);
        yield ctx.slots.register({ name: `shell.overlay`, id: `workspace.session-archive`, locale: NS, inject: archiveConfirmInjected }, SessionArchiveConfirmDialog);
        yield ctx.slots.register({ name: `shell.overlay`, id: `workspace.row-toast`, inject: rowToastInjected, children: { "workspace.toast": { kind: `keyed`, scope: `root` } } }, RowActionToast);
      });
      ctx.slots.inject(`conversation.hero.workspace`, () => ctx.slots.register({ name: `conversation.hero.workspace`, children: { "conversation.hero.workspace.directoryFlow": { kind: `single`, scope: `root` } }, inject: pickerInjected(pickerFlowSource), locale: NS }, WorkspacePicker));
      ctx.slots.registerFactory({ name: `workspace.picker`, scope: `root`, children: { "workspace.picker.directoryFlow": { kind: `single`, scope: `root` } }, inject: pickerInjected(factoryFlowSource), locale: NS }, WorkspacePickerFactory);
    }
    function activeSessionRefusal(reason) {
      if (!(reason instanceof Error) || reason.name !== `WorkspaceArchiveError`) return void 0;
      const { rpcError } = reason;
      return rpcError.code === `workspace/session-active` ? rpcError.details.activity : void 0;
    }
    exports.apply = apply;
    exports.inject = inject;
    return module.exports;
  }

  // vendor/environment-workspace.generated.js
  var workspaceMeta = () => ({ stylesheets: { "src/client/EditProjectDialog.module.css": { text: (context) => `.A9_Roa_dialog{width:min(480px,100%)}.A9_Roa_nameInput{box-sizing:border-box;border:.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-lg);width:100%;height:44px;color:var(--dsw-alias-label-primary);background:0 0;outline:none;padding:7px 14px;font-size:14px;font-weight:400;line-height:22px}.A9_Roa_nameInput:disabled{color:var(--dsw-alias-label-dimmed)}.A9_Roa_fieldLabel{font:var(--dsw-font-xxs-12);color:var(--dsw-alias-label-secondary);margin:16px 0 6px}.A9_Roa_hint{font:var(--dsw-font-xxs-12);color:var(--dsw-alias-label-tertiary);margin:8px 0 0}.A9_Roa_error{color:var(--dsw-alias-state-error-primary);margin-top:8px;font-size:12px;line-height:18px}.A9_Roa_folderList{border:.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-lg);overflow:hidden}.A9_Roa_folders{margin:0;padding:0;list-style:none}.A9_Roa_folderRow{min-height:40px;color:var(--dsw-alias-label-primary);align-items:center;gap:8px;padding:0 6px 0 14px;font-size:13px;line-height:20px;display:flex}.A9_Roa_folderRow+.A9_Roa_folderRow,.A9_Roa_folders:not(:empty)+.A9_Roa_addFolder{border-top:.5px solid var(--dsw-alias-border-l2)}.A9_Roa_folderIcon{color:var(--dsw-alias-menu-icon);flex:none;display:inline-flex}.A9_Roa_folder{white-space:nowrap;flex:1 1 0;align-items:baseline;min-width:0;display:flex}.A9_Roa_folderName{text-overflow:ellipsis;flex:0 auto;min-width:0;overflow:hidden}.A9_Roa_folderParent{min-width:0;color:var(--dsw-alias-label-tertiary);text-overflow:ellipsis;flex:1 1 0;overflow:hidden}.A9_Roa_folderParent:before{content:"\xB7" / "";padding:0 4px}.A9_Roa_unavailable{box-sizing:border-box;corner-shape:round;background:color-mix(in srgb, var(--dsw-alias-state-warn-primary) 16%, transparent);height:16px;color:var(--dsw-alias-state-warn-label);border-radius:999px;flex:none;align-items:center;margin-inline-start:8px;padding:0 5px;font-size:11px;font-weight:500;line-height:16px;display:inline-flex}.A9_Roa_folderRow[data-unavailable] .A9_Roa_folderIcon{color:var(--dsw-alias-state-warn-primary)}.A9_Roa_mainTag{font:var(--dsw-font-xxs-12);color:var(--dsw-alias-label-tertiary);flex:none;padding:0 10px}.A9_Roa_removeFolder{flex:none;padding:0 7px}.A9_Roa_addFolder{width:100%;min-height:40px;color:var(--dsw-alias-label-secondary);font:inherit;text-align:start;cursor:pointer;background:0 0;border:0;align-items:center;gap:8px;padding:0 14px;font-size:13px;line-height:20px;display:flex}.A9_Roa_addFolder:disabled{cursor:default}@media (hover:hover){.A9_Roa_addFolder:not(:disabled):hover{background:var(--dsw-alias-interactive-bg-hover)}}.A9_Roa_addFolder:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px}@media (pointer:coarse){.A9_Roa_nameInput{font-size:16px}}` }, "src/client/rows/WorkspaceBrowser.module.css": { text: (context) => `.GAkraW_root{--workspace-toolbar-height:36px;--workspace-toolbar-gap:0px;box-sizing:border-box;flex-direction:column;flex:1;min-height:0;display:flex;position:relative}.GAkraW_root:not(.GAkraW_rail){flex:none;max-height:100cqh}.GAkraW_root:not(.GAkraW_rail):has(.GAkraW_searchExpanded){height:100cqh}.GAkraW_iconButton,.GAkraW_headerActionList button{border-radius:var(--dsw-radius-sm);cursor:pointer;width:28px;height:28px;color:var(--dsw-alias-label-secondary);background:0 0;border:none;flex:none;justify-content:center;align-items:center;padding:0;display:inline-flex}.GAkraW_iconButton:focus-visible,.GAkraW_headerActionList button:focus-visible,.GAkraW_searchButton:focus-visible,.GAkraW_clearButton:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px}@media (hover:hover){.GAkraW_iconButton:hover,.GAkraW_headerActionList button:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}}.GAkraW_viewOptionsMenu{min-width:200px}.GAkraW_sectionHeader{height:var(--workspace-toolbar-height);padding-left:var(--dsh-sidebar-row-padding);margin-bottom:var(--workspace-toolbar-gap);box-sizing:border-box;border-radius:var(--dsw-radius-md);color:var(--dsw-alias-label-tertiary);flex:none;justify-content:flex-end;align-items:center;gap:4px;display:flex;overflow:hidden}.GAkraW_root:not(.GAkraW_rail) .GAkraW_sectionHeader.GAkraW_searchSpacingMotion{transition:margin-right .18s var(--ds-ease-in-out), padding-inline .18s var(--ds-ease-in-out), gap .18s var(--ds-ease-in-out)}.GAkraW_root:not(.GAkraW_rail) .GAkraW_sectionHeader:not(:has(.GAkraW_searchExpanded)){margin-right:-4px;padding-right:1px}.GAkraW_sectionLabel{white-space:nowrap;opacity:1;visibility:visible;min-width:0;max-width:45%;transition:max-width .18s var(--ds-ease-in-out), margin-right .18s var(--ds-ease-in-out), opacity .12s var(--ds-ease-in-out), transform .18s var(--ds-ease-in-out), visibility 0s linear;flex:none;line-height:20px;position:relative;left:-1px;overflow:hidden}.GAkraW_sectionLabelHidden{opacity:0;visibility:hidden;max-width:0;margin-right:-4px;transition-delay:0s,0s,0s,0s,.18s;transform:translate(-4px)}.GAkraW_searchSlot{box-sizing:border-box;min-width:0;max-width:28px;transition:max-width .18s var(--ds-ease-in-out), padding-left .18s var(--ds-ease-in-out);flex:1;align-items:center;margin-left:auto;padding-left:0;display:flex}.GAkraW_searchSlotExpanded{max-width:100%;padding-left:0}.GAkraW_headerActions{opacity:1;visibility:visible;max-width:60px;transition:max-width .18s var(--ds-ease-in-out), opacity .12s var(--ds-ease-in-out), transform .18s var(--ds-ease-in-out), visibility 0s linear;flex:none;align-items:center;gap:4px;display:flex;overflow:hidden}.GAkraW_headerActionList{max-width:calc(var(--workspace-header-action-count) * 32px - 4px);display:none}.GAkraW_headerActionList:has([data-slot-item]:not(:empty)){display:flex}.GAkraW_sectionLabel:has(~.GAkraW_headerActionList [data-slot-item]:not(:empty)){text-overflow:ellipsis;flex-shrink:1}.GAkraW_searchSlot:has(~.GAkraW_headerActionList [data-slot-item]:not(:empty)){min-width:28px}.GAkraW_headerActionsHidden{opacity:0;visibility:hidden;pointer-events:none;max-width:0;transition-delay:0s,0s,0s,.18s;transform:translate(4px)}.GAkraW_search{box-sizing:border-box;border-radius:var(--dsw-radius-sm);cursor:text;width:100%;height:28px;color:var(--dsw-alias-label-secondary);transition:width .18s var(--ds-ease-in-out), padding .18s var(--ds-ease-in-out), border-color .18s var(--ds-ease-in-out), background-color .18s var(--ds-ease-in-out);background:0 0;border:none;flex:none;align-items:center;gap:0;margin:0;padding:0;display:flex;overflow:hidden}.GAkraW_root:not(.GAkraW_rail) .GAkraW_sectionHeader:has(.GAkraW_searchExpanded){padding-inline:calc(var(--dsh-sidebar-paint-inset) + 1px);gap:0;margin-right:0}.GAkraW_sectionHeader .GAkraW_wide.GAkraW_sectionLabelHidden{margin-right:0}.GAkraW_searchExpanded{border:.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-md);width:100%;height:32px;color:var(--dsw-alias-label-tertiary);background:0 0;margin-inline:0;padding:0 4px 0 0}.GAkraW_searchButton{border-radius:var(--dsw-radius-sm);cursor:pointer;width:28px;height:28px;color:inherit;background:0 0;border:none;flex:none;justify-content:center;align-items:center;padding:0;display:inline-flex}.GAkraW_searchExpanded .GAkraW_searchButton{width:28px;height:32px}@media (hover:hover){.GAkraW_searchButton:hover{background:var(--dsw-alias-interactive-bg-hover)}.GAkraW_searchExpanded .GAkraW_searchButton:hover{background:0 0}}.GAkraW_searchInput{opacity:0;pointer-events:none;width:0;min-width:0;color:var(--dsw-alias-label-primary);transition:opacity .12s var(--ds-ease-in-out);background:0 0;border:none;outline:none;flex:1;font-size:13px;line-height:18px}.GAkraW_searchExpanded .GAkraW_searchInput{opacity:1;pointer-events:auto;margin-left:-2px}.GAkraW_searchInput::placeholder{color:var(--dsw-alias-label-tertiary)}.GAkraW_clearButton{border-radius:var(--dsw-radius-sm);cursor:pointer;width:24px;height:24px;color:var(--dsw-alias-label-secondary);background:0 0;border:none;flex:none;justify-content:center;align-items:center;padding:0;display:inline-flex}@media (hover:hover){.GAkraW_clearButton:hover{background:var(--dsw-alias-interactive-bg-hover)}}.GAkraW_rail .GAkraW_sectionHeader{justify-content:flex-start;gap:0;margin-bottom:12px;padding-left:0}.GAkraW_rail .GAkraW_headerActions{max-width:none}.GAkraW_rail .GAkraW_iconButton{border-radius:var(--dsw-radius-md);width:36px;height:36px;color:var(--dsw-alias-label-primary)}.GAkraW_rail .GAkraW_search{border-radius:var(--dsw-radius-md);background:0 0;border-color:#0000;gap:0;width:36px;height:36px;margin:0 0 12px;padding:0}.GAkraW_rail .GAkraW_searchButton{border-radius:var(--dsw-radius-md);width:36px;height:36px;color:var(--dsw-alias-label-primary)}@media (hover:hover){.GAkraW_rail .GAkraW_searchButton:hover{background:var(--dsw-alias-interactive-bg-hover)}}.GAkraW_listArea{flex-direction:column;flex:1;min-height:0;display:flex;overflow:visible}.GAkraW_listArea[data-sidebar-scrollbar-quiet]{--dsh-scrollbar-thumb:transparent;--dsh-scrollbar-thumb-hover:transparent;transition:--dsh-scrollbar-thumb .2s linear .5s,--dsh-scrollbar-thumb-hover .2s linear .5s}.GAkraW_listArea.GAkraW_collapsing[data-sidebar-scrollbar-quiet]{transition:none}@media (prefers-reduced-motion:reduce){.GAkraW_listArea[data-sidebar-scrollbar-quiet]{transition-duration:0s}}.GAkraW_root:not(.GAkraW_rail) .GAkraW_listArea{margin-left:-4px;margin-right:calc(2px - var(--dsh-sidebar-inline-padding));padding-left:4px;padding-right:calc(var(--dsh-sidebar-inline-padding) - var(--dsh-scrollbar-width) - 2px);scrollbar-gutter:stable;display:block;overflow:hidden auto}@container scroll-state(scrollable:bottom){.GAkraW_root:not(.GAkraW_rail) .GAkraW_listArea{overflow-y:hidden}}.GAkraW_treeBody{--dsh-scrollbar-thumb:var(--dsw-alias-scrollbar-bg-l2);--dsh-scrollbar-thumb-hover:var(--dsw-alias-scrollbar-hover-l2);flex-direction:column;flex:1;min-height:0;display:flex;position:relative}.GAkraW_wide{animation:GAkraW_wide-in .2s var(--ds-ease-in-out)}@keyframes GAkraW_wide-in{0%{opacity:0}}.GAkraW_list{flex:1;min-height:0;padding-bottom:16px;overflow:visible}.GAkraW_flatList>*,.GAkraW_searchTree>[role=treeitem]+[role=treeitem],.GAkraW_groupSection>*{margin-top:2px}.GAkraW_flatList>:where(:first-child),.GAkraW_groupSection>:where(:first-child){margin-top:0}.GAkraW_searchTail,.GAkraW_searchMore{overflow-anchor:none}.GAkraW_searchMore{border-radius:var(--dsw-radius-lg);cursor:pointer;background:0 0;border:0;width:100%;padding:0;display:block}@media (hover:hover){.GAkraW_searchMore:hover{background:var(--dsw-alias-interactive-bg-hover)}}.GAkraW_skeletonRow{align-items:flex-start;gap:var(--dsh-sidebar-label-gap);box-sizing:border-box;min-height:48px;padding:6px var(--dsh-sidebar-row-padding) 7px;display:flex}.GAkraW_skeletonDot{corner-shape:round;border-radius:50%;flex:none;width:16px;height:16px}.GAkraW_skeletonBars{flex-direction:column;flex:1;gap:6px;min-width:0;display:flex}.GAkraW_skeletonDot,.GAkraW_skeletonBar{background:var(--dsw-alias-bg-skeleton)}.GAkraW_skeletonPulse{animation:2s cubic-bezier(.36,0,.64,1) infinite GAkraW_search-skeleton;display:block}.GAkraW_skeletonBar{border-radius:var(--dsw-radius-xs);width:65%;height:16px}.GAkraW_skeletonBarWide{width:90%;height:13px}@keyframes GAkraW_search-skeleton{0%{opacity:1}40%{opacity:.6}80%,to{opacity:1}}.GAkraW_groupSection{position:relative}.GAkraW_groupSection+.GAkraW_groupSection{margin-top:4px}.GAkraW_listTopDropIndicator,.GAkraW_workspaceDropBefore:before,.GAkraW_workspaceDropAfter:after{content:"";z-index:1;background:linear-gradient(55deg, transparent calc(50% - 1px), var(--dsw-alias-state-business-primary) calc(50% - 1px) calc(50% + 1px), transparent calc(50% + 1px)) 0 0 / 5px 7px no-repeat, linear-gradient(125deg, transparent calc(50% - 1px), var(--dsw-alias-state-business-primary) calc(50% - 1px) calc(50% + 1px), transparent calc(50% + 1px)) 0 5px / 5px 7px no-repeat, linear-gradient(var(--dsw-alias-state-business-primary) 0 0) 4px 5px / calc(100% - 4px) 2px no-repeat;pointer-events:none;height:12px;position:absolute;left:0;right:0}.GAkraW_listTopDropIndicator{top:-8px}.GAkraW_listTopDropActive>.GAkraW_workspaceDropBefore:first-child:before{display:none}.GAkraW_workspaceDropBefore:before{top:-8px}.GAkraW_workspaceDropAfter:after{bottom:-8px}.GAkraW_sessionOverflowButton{border-radius:var(--dsw-radius-sm);width:100%;height:28px;padding:0 var(--dsh-sidebar-row-padding) 0 calc(var(--dsh-sidebar-row-padding) + 16px + var(--dsh-sidebar-label-gap) + var(--dsh-workspace-indent,0px));cursor:pointer;text-align:left;color:var(--dsw-alias-label-tertiary);background:0 0;border:none;font-size:12px}.GAkraW_groupSection>.GAkraW_sessionOverflowButton{margin-top:0}@media (hover:hover){.GAkraW_sessionOverflowButton:hover{color:var(--dsw-alias-label-secondary);background:0 0}}.GAkraW_empty{color:var(--dsw-alias-label-tertiary);padding:16px 12px;font-size:13px}.GAkraW_emptyState{color:var(--dsw-alias-label-tertiary);flex-direction:column;align-items:center;gap:8px;margin-top:80px;padding:0 12px;font-size:13px;line-height:20px;display:flex}.GAkraW_emptyState>svg{color:var(--dsw-alias-label-caption);margin-bottom:4px}.GAkraW_emptyAction{cursor:pointer;color:var(--dsw-alias-link);background:0 0;border:none;padding:0;font-size:13px;line-height:20px}.GAkraW_renameInput{box-sizing:border-box;border:.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-lg);width:100%;height:44px;color:var(--dsw-alias-label-primary);background:0 0;outline:none;padding:7px 14px;font-size:14px;font-weight:400;line-height:22px}.GAkraW_renameInput:disabled{color:var(--dsw-alias-label-dimmed)}.GAkraW_renameError{color:var(--dsw-alias-state-error-primary);margin-top:8px;font-size:12px;line-height:18px}.GAkraW_deleteAction:not(:disabled){color:var(--dsw-alias-state-error-primary)}.GAkraW_deleteStatus{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}.GAkraW_archiveActivity{color:var(--dsw-alias-label-primary);margin:0 0 8px;padding-left:18px;font-size:13px;line-height:20px}.GAkraW_archiveActivity li{overflow-wrap:anywhere}@media (pointer:coarse){.GAkraW_searchInput,.GAkraW_renameInput{font-size:16px}}@media (prefers-reduced-motion:reduce){.GAkraW_wide,.GAkraW_skeletonPulse{animation:none}.GAkraW_root:not(.GAkraW_rail) .GAkraW_sectionHeader.GAkraW_searchSpacingMotion,.GAkraW_search,.GAkraW_sectionLabel,.GAkraW_searchSlot,.GAkraW_searchInput,.GAkraW_headerActions{transition:none}}` }, "src/client/rows/Rows.module.css": { text: (context) => `.wnFoaW_projectRow,.wnFoaW_sessionRow{align-items:center;gap:var(--dsh-sidebar-label-gap);border-radius:var(--dsw-radius-md);border-inline:var(--dsh-sidebar-paint-inset) solid transparent;box-sizing:border-box;padding:0 8px;cursor:pointer;-webkit-user-select:none;user-select:none;color:var(--dsw-alias-label-primary);background-clip:padding-box;padding-inline-start:calc(var(--dsh-sidebar-row-padding) - var(--dsh-sidebar-paint-inset) + var(--dsh-workspace-indent,0px));display:flex}@media (hover:hover){.wnFoaW_projectRow:hover{background-color:var(--dsw-alias-interactive-bg-hover)}}.wnFoaW_sessionRow.wnFoaW_selected{background-color:var(--dsw-alias-interactive-bg-hover)}.wnFoaW_dragPreview{background:var(--dsw-specific-sidebar-fill)}.wnFoaW_searchResultRow{box-sizing:border-box;border-radius:var(--dsw-radius-lg);width:100%;min-height:48px;padding:6px calc(var(--dsh-sidebar-row-padding) - var(--dsh-sidebar-paint-inset));border:none;border-inline:var(--dsh-sidebar-paint-inset) solid transparent;cursor:pointer;text-align:left;color:var(--dsw-alias-label-primary);background:padding-box padding-box;flex-direction:column;align-items:stretch;gap:2px;display:flex}@media (hover:hover){.wnFoaW_searchResultRow:hover{background-color:var(--dsw-alias-interactive-bg-hover)}}.wnFoaW_searchResultRow.wnFoaW_selected{background-color:var(--dsw-alias-interactive-bg-hover)}.wnFoaW_searchResultHeading{align-items:center;min-width:0;display:flex}.wnFoaW_searchResultTitle{min-width:0;margin:0 var(--dsh-sidebar-label-gap);text-overflow:ellipsis;white-space:nowrap;flex:0 auto;font-size:14px;font-weight:400;line-height:20px;overflow:hidden}.wnFoaW_searchResultMeta{-webkit-line-clamp:2;line-clamp:2;min-width:0;margin-left:calc(16px + var(--dsh-sidebar-label-gap));overflow-wrap:anywhere;-webkit-box-orient:vertical;font-size:12px;line-height:17px;display:-webkit-box;overflow:hidden}.wnFoaW_searchResultWorkspace{text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-tertiary);display:block;overflow:hidden}.wnFoaW_searchResultSnippet{color:var(--dsw-alias-label-secondary);word-break:break-all}.wnFoaW_searchHighlight{color:color-mix(in srgb, var(--dsw-alias-label-primary) 80%, var(--dsw-alias-state-warn-secondary));font:inherit;text-decoration:underline color-mix(in srgb, var(--dsw-alias-state-warn-primary) 24%, var(--dsw-alias-state-warn-tertiary)) 1.1em;text-decoration-skip-ink:none;text-underline-offset:-.92em;background:0 0;font-weight:500}.wnFoaW_projectRow{box-sizing:border-box;align-items:center;height:32px}.wnFoaW_projectRow .wnFoaW_rowActions{height:20px}.wnFoaW_sessionRow{gap:0;height:32px}.wnFoaW_sessionRow .wnFoaW_title{margin:0 12px 0 var(--dsh-sidebar-label-gap)}.wnFoaW_slot{width:16px;height:20px;color:var(--dsw-alias-label-tertiary);flex:none;justify-content:center;align-items:center;display:inline-flex}.wnFoaW_visuallyHidden{clip:rect(0 0 0 0);white-space:nowrap;width:1px;height:1px;position:absolute;overflow:hidden}.wnFoaW_folderActive{color:var(--dsw-alias-state-business-primary)}.wnFoaW_projectRow .wnFoaW_chevron{display:none}@media (hover:hover){.wnFoaW_projectRow:hover .wnFoaW_chevron{display:inline-flex}.wnFoaW_projectRow:hover .wnFoaW_folder{display:none}}.wnFoaW_arrow{transition:transform .15s var(--ds-ease-in-out)}.wnFoaW_arrowOpen{transform:rotate(90deg)}.wnFoaW_projectText{flex-direction:column;flex:1;gap:2px;min-width:0;display:flex}.wnFoaW_title{text-overflow:ellipsis;white-space:nowrap;min-width:0;font-size:14px;line-height:20px;overflow:hidden}.wnFoaW_renameInput{border:.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-button-elevated-fill);min-width:0;color:inherit;outline:none;padding:0 2px;font-size:14px;line-height:20px}.wnFoaW_sessionRow .wnFoaW_title{flex:1}.wnFoaW_meta{text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:20px;overflow:hidden}.wnFoaW_time{color:var(--dsw-alias-label-tertiary);flex:none;margin-inline-end:-1px;font-size:10px;line-height:16px}.wnFoaW_pinIndicator{width:16px;height:20px;color:var(--dsw-alias-label-caption);flex:none;justify-content:center;align-items:center;margin-left:6px;display:inline-flex}.wnFoaW_sessionRow.wnFoaW_archived .wnFoaW_title,.wnFoaW_searchResultRow.wnFoaW_archived .wnFoaW_searchResultTitle,.wnFoaW_searchResultRow.wnFoaW_archived .wnFoaW_searchResultWorkspace,.wnFoaW_searchResultRow.wnFoaW_archived .wnFoaW_searchResultSnippet{color:var(--dsw-alias-label-caption)}.wnFoaW_dot{flex:none}.wnFoaW_rowActions{flex:none;align-items:center;gap:12px;display:none}.wnFoaW_sessionRow .wnFoaW_rowActions{margin-left:1px}@media (hover:hover){.wnFoaW_projectRow:hover .wnFoaW_rowActions,.wnFoaW_searchResultRow:hover .wnFoaW_rowActions{display:inline-flex}}.wnFoaW_projectRow.wnFoaW_menuOpen .wnFoaW_rowActions{display:inline-flex}.wnFoaW_rowQuickActions{display:contents}.wnFoaW_searchResultHeading .wnFoaW_rowActions{margin-left:auto}.wnFoaW_rowResting{color:var(--dsw-alias-label-tertiary);flex:none;align-items:center;gap:6px;display:inline-flex}.wnFoaW_rowResting .wnFoaW_pinIndicator{margin-left:0}@media (hover:hover){.wnFoaW_sessionRow:hover{background-color:var(--dsw-alias-interactive-bg-hover)}.wnFoaW_sessionRow:hover .wnFoaW_rowActions,.wnFoaW_sessionRow.wnFoaW_menuOpen .wnFoaW_rowActions,html[data-input-modality=keyboard] .wnFoaW_sessionRow:focus-within .wnFoaW_rowActions{display:inline-flex}.wnFoaW_sessionRow:hover .wnFoaW_rowResting,.wnFoaW_sessionRow.wnFoaW_menuOpen .wnFoaW_rowResting,html[data-input-modality=keyboard] .wnFoaW_sessionRow:focus-within .wnFoaW_rowResting{display:none}.wnFoaW_sessionRow:hover .wnFoaW_title,.wnFoaW_sessionRow.wnFoaW_menuOpen .wnFoaW_title{text-overflow:clip}}@media (hover:none){.wnFoaW_projectRow .wnFoaW_rowActions,.wnFoaW_searchResultRow .wnFoaW_rowActions,.wnFoaW_sessionRow .wnFoaW_rowActions{display:inline-flex}.wnFoaW_sessionRow .wnFoaW_timestamp,.wnFoaW_sessionRow:has(.wnFoaW_pinnedAction) .wnFoaW_pinIndicator,.wnFoaW_projectRow[aria-expanded=false] .wnFoaW_rowActions{display:none}.wnFoaW_sessionRow .wnFoaW_rowQuickActions>[data-slot]>*,.wnFoaW_sessionRow .wnFoaW_rowQuickActions>[data-slot]>[data-slot-item]>*{display:var(--workspace-touch-action-display,none)}.wnFoaW_sessionRow .wnFoaW_pinnedAction{--workspace-touch-action-display:inline-flex;order:-1}}.wnFoaW_projectRow.wnFoaW_menuOpen,.wnFoaW_sessionRow.wnFoaW_menuOpen{background-color:var(--dsw-alias-interactive-bg-hover)}.wnFoaW_sessionRow.wnFoaW_dropBefore,.wnFoaW_sessionRow.wnFoaW_dropAfter{position:relative}.wnFoaW_sessionRow.wnFoaW_dropBefore:before,.wnFoaW_sessionRow.wnFoaW_dropAfter:after{content:"";z-index:1;left:calc(-1 * var(--dsh-sidebar-paint-inset));right:calc(4px - var(--dsh-sidebar-paint-inset));background:linear-gradient(55deg, transparent calc(50% - 1px), var(--dsw-alias-state-business-primary) calc(50% - 1px) calc(50% + 1px), transparent calc(50% + 1px)) 0 0 / 5px 7px no-repeat, linear-gradient(125deg, transparent calc(50% - 1px), var(--dsw-alias-state-business-primary) calc(50% - 1px) calc(50% + 1px), transparent calc(50% + 1px)) 0 5px / 5px 7px no-repeat, linear-gradient(var(--dsw-alias-state-business-primary) 0 0) 4px 5px / calc(100% - 4px) 2px no-repeat;pointer-events:none;height:12px;position:absolute}.wnFoaW_sessionRow.wnFoaW_dropBefore:before{top:-7px}.wnFoaW_sessionRow.wnFoaW_dropAfter:after{bottom:-7px}.wnFoaW_hoverContent{flex-direction:column;gap:8px;display:flex}.wnFoaW_hoverTitle{color:var(--dsw-alias-hovercard-label-primary);overflow-wrap:break-word;font-size:14px;line-height:20px}.wnFoaW_hoverPath{color:var(--dsw-alias-hovercard-label-secondary);word-break:break-all;font-size:12px;line-height:16px}.wnFoaW_hoverTime{color:var(--dsw-alias-hovercard-label-secondary);font-size:12px;line-height:16px}.wnFoaW_hoverStatus{color:var(--dsw-alias-hovercard-label-tertiary);align-items:center;gap:8px;font-size:12px;line-height:20px;display:flex}.wnFoaW_hoverArchived svg{flex-shrink:0;margin:0 -4px}.wnFoaW_iconButton{border-radius:var(--dsw-radius-xs);cursor:pointer;width:24px;height:24px;color:var(--dsw-alias-label-tertiary);background:0 0;border:none;flex:none;justify-content:center;align-items:center;margin:-4px;padding:0;display:inline-flex}.wnFoaW_iconButton>svg{width:14px;height:14px}.wnFoaW_iconButton:focus-visible{outline-offset:-2px}@media (hover:hover){.wnFoaW_iconButton:hover{color:var(--dsw-alias-label-primary)}}.wnFoaW_chevron{color:var(--dsw-alias-label-caption)}@media (prefers-reduced-motion:reduce){.wnFoaW_arrow{transition:none;animation:none}}` }, "src/client/WorkspacePicker.module.css": { text: (context) => `.ZOVoma_modalAction{min-width:72px}.ZOVoma_modalError,.ZOVoma_menuStatus{margin-top:8px;font-size:12px;line-height:18px}.ZOVoma_modalError{color:var(--dsw-alias-state-error-primary)}.ZOVoma_menuStatus,.ZOVoma_pathSuffix{color:var(--dsw-alias-label-secondary)}.ZOVoma_disambiguated{gap:4px;min-width:0;display:flex}.ZOVoma_title,.ZOVoma_pathSuffix{text-overflow:ellipsis;min-width:0;overflow:hidden}.ZOVoma_pathSuffix{flex:none;max-width:75%}` } } });
  function createEnvironmentWorkspace(require2, useChildSessions, Branch) {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: `Module` });
    let _deepseek_ai_dsh_client_ui_primitives_client = require2("@deepseek-ai/dsh-client-ui-primitives/client");
    let react = require2("react");
    let _deepseek_ai_dsh_client_store = require2("@deepseek-ai/dsh-client-store");
    let react_jsx_runtime = require2("react/jsx-runtime");
    let _deepseek_ai_cordis = require2("@deepseek-ai/cordis");
    function SessionMenu({ target, dismiss, renderSlot }) {
      const hookContext = (0, react.useMemo)(() => [true, (open) => {
        if (!open) dismiss();
      }], [dismiss]);
      if (target.kind !== `session`) return null;
      return renderSlot(`sidebar.workspaces.session.menu.item`, target.value, { hookContext });
    }
    const menuOpenStateFactory = (_standard, state) => () => state;
    const DEFAULT_WORKSPACE_DIRECTORY = `default-workspace`;
    function workspaceDisplayTitle(title, localizedDefault) {
      return title === `default-workspace` ? localizedDefault : title;
    }
    function resolveWorkingDirectory(projected, fallback) {
      return typeof projected === `string` ? projected : fallback;
    }
    function listedWorkingDirectory(list, id) {
      const row = Object.hasOwn(list.byId, id) ? list.byId[id] : void 0;
      return resolveWorkingDirectory(row?.projectionValues?.workingDirectory, row?.cwd);
    }
    function isWindowsStylePath(value) {
      return /^[A-Za-z]:[/\\]/.test(value) || value.startsWith(`\\\\`);
    }
    function abbreviateHomePath(path, home) {
      if (home === void 0 || home === ``) return path;
      if (isWindowsStylePath(path) || isWindowsStylePath(home)) return path;
      const root = home.replace(/\/+$/, ``);
      if (root === `` || root === `/`) return path;
      if (path.replace(/\/+$/, ``) === root) return `~`;
      if (path.startsWith(`${root}/`)) return `~${path.slice(root.length)}`;
      return path;
    }
    function workspaceTitleOf(path) {
      const trimmed = path.replace(/[/\\]+$/, ``);
      const separator = Math.max(trimmed.lastIndexOf(`/`), trimmed.lastIndexOf(`\\`));
      return trimmed.slice(separator + 1);
    }
    function pathPartsOf(path) {
      const trimmed = path.replace(/[/\\]+$/, ``);
      if (trimmed === ``) return { directory: ``, name: path };
      const cut = Math.max(trimmed.lastIndexOf(`/`), trimmed.lastIndexOf(`\\`)) + 1;
      return { directory: trimmed.slice(0, cut), name: trimmed.slice(cut) };
    }
    var EditProjectDialog_module_css_default = { "addFolder": `A9_Roa_addFolder`, "dialog": `A9_Roa_dialog`, "error": `A9_Roa_error`, "fieldLabel": `A9_Roa_fieldLabel`, "folder": `A9_Roa_folder`, "folderIcon": `A9_Roa_folderIcon`, "folderList": `A9_Roa_folderList`, "folderName": `A9_Roa_folderName`, "folderParent": `A9_Roa_folderParent`, "folderRow": `A9_Roa_folderRow`, "folders": `A9_Roa_folders`, "hint": `A9_Roa_hint`, "mainTag": `A9_Roa_mainTag`, "nameInput": `A9_Roa_nameInput`, "removeFolder": `A9_Roa_removeFolder`, "unavailable": `A9_Roa_unavailable` };
    const ROOT = /^(?:[/\\]|[A-Za-z]:[/\\])$/;
    function failureOf(reason) {
      const code = reason instanceof Error && reason.name === `WorkspaceCommandError` ? reason.rpcError.code : void 0;
      if (code === `workspace/environment-resources-invalid`) return { kind: `foldersInvalid` };
      if (code === `workspace/not-found` || code === `workspace/environment-not-found`) return { kind: `gone` };
      return { kind: `saveFailed` };
    }
    function errorText(error, anyUnavailable, t2) {
      if (error.kind === `pick`) return error.message;
      if (error.kind === `foldersInvalid` && anyUnavailable) return t2(`project.error.foldersUnavailable`);
      return t2(`project.error.${error.kind}`);
    }
    function folderParts(path, home) {
      const { directory, name } = pathPartsOf(abbreviateHomePath(path, home));
      return { name, parent: ROOT.test(directory) ? directory : directory.replace(/[/\\]+$/, ``) };
    }
    function resourceListKey(resources) {
      return resources.map((resource) => `${resource.kind}\0${resource.path}`).join(`\0`);
    }
    function sameResources(left, right) {
      return resourceListKey(left) === resourceListKey(right);
    }
    function EditProjectDialog(props) {
      const workspaceId = props.useEditProjectRequest((value) => value);
      const project = props.useWorkspaces((snapshot2) => snapshot2.items.find((item) => item.workspaceId === workspaceId));
      if (project === void 0) return null;
      return (0, react_jsx_runtime.jsx)(ProjectForm, { ...props, project }, project.workspaceId);
    }
    function FolderRow({ path, home, main, sole, editable, unavailable, busy, onMakeMain, onRemove, t: t2 }) {
      const { name, parent } = folderParts(path, home);
      const makeMain = (0, react.useCallback)(() => {
        onMakeMain(path);
      }, [onMakeMain, path]);
      const remove = (0, react.useCallback)(() => {
        onRemove(path);
      }, [onRemove, path]);
      return (0, react_jsx_runtime.jsxs)(`li`, { className: EditProjectDialog_module_css_default.folderRow, "data-project-folder": ``, "data-unavailable": unavailable ? `` : void 0, children: [(0, react_jsx_runtime.jsx)(`span`, { className: EditProjectDialog_module_css_default.folderIcon, "aria-hidden": `true`, children: unavailable ? (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.IconWarningTriangleOutlineRegular, { size: 16 }) : (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.IconFolderCloseRegular, { size: 16 }) }), (0, react_jsx_runtime.jsxs)(`span`, { className: EditProjectDialog_module_css_default.folder, title: path, children: [(0, react_jsx_runtime.jsx)(`span`, { className: EditProjectDialog_module_css_default.folderName, children: name }), unavailable ? (0, react_jsx_runtime.jsx)(`span`, { className: EditProjectDialog_module_css_default.unavailable, title: t2(`project.folder.unavailableReason`), children: t2(`project.folder.unavailable`) }) : parent !== `` && (0, react_jsx_runtime.jsx)(`span`, { className: EditProjectDialog_module_css_default.folderParent, children: parent })] }), main && !sole && (0, react_jsx_runtime.jsx)(`span`, { className: EditProjectDialog_module_css_default.mainTag, children: t2(`project.folder.main`) }), !main && editable && (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.Button, { size: `sm`, disabled: busy || unavailable, onClick: makeMain, children: t2(`project.folder.makeMain`) }), editable && (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.Tooltip, { label: t2(`project.folder.remove`, { name }), side: `bottom`, delayMs: 500, portal: true, children: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.Button, { size: `sm`, className: EditProjectDialog_module_css_default.removeFolder, "aria-label": t2(`project.folder.remove`, { name }), disabled: busy || sole, onClick: remove, children: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.IconCloseOutlineRegular, { size: 14 }) }) })] });
    }
    function ProjectForm({ project, useEnvironments, useHostInfo, useDirectoryFlow, useUnavailableDirectories, useRemoteAccess, renderSlot, saveProject, settleEditProject, checkFolders, t: t2 }) {
      const savedResources = useEnvironments((list) => list.find((row) => row.environmentId === project.defaultEnvironmentId)?.resources);
      const home = useHostInfo((info) => info.home);
      const flowAvailable = useDirectoryFlow((occupied) => occupied);
      const foldersEditable = useRemoteAccess(`workspace/updateEnvironment`) && savedResources !== void 0;
      const listedFolders = (0, react.useMemo)(() => savedResources ?? [{ kind: `dir`, path: project.path }], [savedResources, project.path]);
      const shownTitle = workspaceDisplayTitle(project.title, t2(`workspace.defaultName`));
      const [editedName, setEditedName] = (0, react.useState)(null);
      const draft = editedName ?? shownTitle;
      const [editedFolders, setEditedFolders] = (0, react.useState)(null);
      const folders = editedFolders ?? listedFolders;
      const [flowOpen, setFlowOpen] = (0, react.useState)(false);
      (0, react.useEffect)(() => {
        if (flowOpen && !flowAvailable) setFlowOpen(false);
      }, [flowOpen, flowAvailable]);
      const unavailable = useUnavailableDirectories((paths) => paths);
      const mayCheckFolders = useRemoteAccess(`workspace/checkResources`);
      (0, react.useEffect)(() => {
        if (!mayCheckFolders) return void 0;
        const check = () => {
          checkFolders(listedFolders);
        };
        check();
        window.addEventListener(`focus`, check);
        return () => {
          window.removeEventListener(`focus`, check);
        };
      }, [checkFolders, listedFolders, mayCheckFolders]);
      const [saving, setSaving] = (0, react.useState)(false);
      const [error, setError] = (0, react.useState)(null);
      const composing = (0, react.useRef)(false);
      const foldersLabelId = (0, react.useId)();
      const trimmed = draft.trim();
      const titleChanged = trimmed !== project.title && trimmed !== shownTitle;
      const foldersChanged = !sameResources(folders, listedFolders);
      const blocked = saving || trimmed === ``;
      const close = (0, react.useCallback)(() => {
        if (!saving) settleEditProject();
      }, [saving, settleEditProject]);
      const save = (0, react.useCallback)(() => {
        if (blocked) return;
        if (!titleChanged && !foldersChanged) {
          settleEditProject();
          return;
        }
        setSaving(true);
        setError(null);
        saveProject(project, { ...titleChanged ? { title: trimmed } : {}, ...foldersChanged ? { resources: folders } : {} }).then(settleEditProject, (reason) => {
          const failure = failureOf(reason);
          setSaving(false);
          setError(failure);
          if (failure.kind === `foldersInvalid` && mayCheckFolders) checkFolders(folders);
        });
      }, [blocked, checkFolders, folders, foldersChanged, mayCheckFolders, project, saveProject, settleEditProject, titleChanged, trimmed]);
      const selectName = (0, react.useCallback)((event) => {
        event.target.select();
      }, []);
      const changeName = (0, react.useCallback)((event) => {
        setEditedName(event.target.value);
        setError(null);
      }, []);
      const startComposition = (0, react.useCallback)(() => {
        composing.current = true;
      }, []);
      const endComposition = (0, react.useCallback)(() => {
        composing.current = false;
      }, []);
      const saveOnEnter = (0, react.useCallback)((event) => {
        if (event.key !== `Enter` || composing.current) return;
        event.preventDefault();
        save();
      }, [save]);
      const changeFolders = (0, react.useCallback)((next) => {
        setEditedFolders(next);
        setError(null);
      }, []);
      const makeMain = (0, react.useCallback)((path) => {
        changeFolders([...folders.filter((other) => other.path === path), ...folders.filter((other) => other.path !== path)]);
      }, [changeFolders, folders]);
      const removeFolder = (0, react.useCallback)((path) => {
        changeFolders(folders.filter((other) => other.path !== path));
      }, [changeFolders, folders]);
      const openFlow = (0, react.useCallback)(() => {
        setFlowOpen(true);
      }, []);
      const addPicked = (0, react.useCallback)((path) => {
        setFlowOpen(false);
        setError(null);
        if (!folders.some((other) => other.path === path)) setEditedFolders([...folders, { kind: `dir`, path }]);
      }, [folders]);
      const cancelFlow = (0, react.useCallback)(() => {
        setFlowOpen(false);
      }, []);
      const failFlow = (0, react.useCallback)((message) => {
        setFlowOpen(false);
        setError({ kind: `pick`, message });
      }, []);
      const flowOwner = (0, react.useMemo)(() => ({ open: flowOpen, busy: false, onPicked: addPicked, onCancel: cancelFlow, onError: failFlow }), [addPicked, cancelFlow, failFlow, flowOpen]);
      return (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [(0, react_jsx_runtime.jsxs)(_deepseek_ai_dsh_client_ui_primitives_client.Modal, { open: true, onClose: close, closeLabel: t2(`close`), className: EditProjectDialog_module_css_default.dialog, title: t2(`project.edit.title`), footer: (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [(0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.Button, { variant: `outline`, disabled: saving, onClick: close, children: t2(`cancel`) }), (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.Button, { variant: `primary`, disabled: blocked, onClick: save, children: t2(`save`) })] }), children: [(0, react_jsx_runtime.jsx)(`input`, { className: EditProjectDialog_module_css_default.nameInput, value: draft, "aria-label": t2(`field.workspaceName`), "data-modal-autofocus": true, disabled: saving, onFocus: selectName, onChange: changeName, onCompositionStart: startComposition, onCompositionEnd: endComposition, onKeyDown: saveOnEnter }), (0, react_jsx_runtime.jsx)(`div`, { className: EditProjectDialog_module_css_default.fieldLabel, id: foldersLabelId, children: t2(`project.field.folders`) }), (0, react_jsx_runtime.jsxs)(`div`, { className: EditProjectDialog_module_css_default.folderList, children: [(0, react_jsx_runtime.jsx)(`ul`, { className: EditProjectDialog_module_css_default.folders, "aria-labelledby": foldersLabelId, children: folders.map(({ path }, index) => (0, react_jsx_runtime.jsx)(FolderRow, { path, home, main: index === 0, sole: folders.length === 1, editable: foldersEditable, unavailable: unavailable.has(path), busy: saving, onMakeMain: makeMain, onRemove: removeFolder, t: t2 }, path)) }), foldersEditable && flowAvailable && (0, react_jsx_runtime.jsxs)(`button`, { type: `button`, className: EditProjectDialog_module_css_default.addFolder, disabled: saving || flowOpen, onClick: openFlow, children: [(0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.IconPlusOutlineRegular, { size: 14 }), t2(`project.folder.add`)] })] }), foldersEditable && (0, react_jsx_runtime.jsx)(`p`, { className: EditProjectDialog_module_css_default.hint, children: t2(`project.field.foldersHint`) }), error !== null && (0, react_jsx_runtime.jsx)(`div`, { className: EditProjectDialog_module_css_default.error, role: `alert`, children: errorText(error, folders.some((folder) => unavailable.has(folder.path)), t2) })] }), renderSlot(`workspace.dialogs.directoryFlow`, flowOwner)] });
    }
    function createWorkspaceShortcutControls() {
      const state = (0, _deepseek_ai_dsh_client_store.createSnapshotStore)({ searchRequest: 0, addRequested: false, directoryBusy: false, renameTarget: null });
      return { state, search: () => {
        state.set({ ...state.getSnapshot(), searchRequest: state.getSnapshot().searchRequest + 1 });
      }, add: () => {
        state.set(state.getSnapshot().directoryBusy ? state.getSnapshot() : { ...state.getSnapshot(), addRequested: true });
      }, closeAdd: () => {
        state.set({ ...state.getSnapshot(), addRequested: false });
      }, directoryBusy: (busy) => {
        state.set({ ...state.getSnapshot(), directoryBusy: busy });
      }, rename: (sessionId, currentTitle) => {
        state.set({ ...state.getSnapshot(), renameTarget: { sessionId, currentTitle } });
      }, closeRename: () => {
        state.set({ ...state.getSnapshot(), renameTarget: null });
      } };
    }
    function installWorkspaceShortcuts(ctx, navigation, controls, archiveSession, reportForkFailure, markSession) {
      const t2 = ctx.locale.bind(`workspace`);
      const current = () => Object.values(ctx.sessions.list.getSnapshot().byId).find((row) => (row.retainedBy.mainView ?? 0) > 0);
      const addReason = () => ctx.slots.entries(`sidebar.workspaces.directoryFlow`).length === 0 ? t2(`shortcut.noPicker`) : controls.state.getSnapshot().directoryBusy ? t2(`shortcut.directoryBusy`) : null;
      const register = (id, label, aliases, code, modifiers, webModifiers, resolve) => {
        ctx.effect(() => ctx.shortcuts.register({ id, label, aliases, defaults: { "desktop:macos": { code, modifiers }, "desktop:windows": { code, modifiers }, "desktop:linux": { code, modifiers }, "web:macos": { code, modifiers: webModifiers }, "web:windows": { code, modifiers: webModifiers } }, regions: [`page`, `editable`], modals: [`sidebar`], resolve }), `ui-workspace: ${id}`);
      };
      register(`session.new`, () => t2(`session.new`), [`new session`, `new chat`], `KeyN`, [`primary`], [`primary`, `alt`], () => ({ status: `handled`, run: () => {
        navigation.startSession();
      } }));
      register(`session.search`, () => t2(`search.sessions.aria`), [`search sessions`], `KeyK`, [`primary`], [`primary`, `alt`], () => ({ status: `handled`, run: controls.search }));
      register(`workspace.add`, () => t2(`workspace.add`), [`add workspace`, `open folder`], `KeyO`, [`primary`], [`primary`, `alt`], () => {
        const reason = addReason();
        return reason === null ? { status: `handled`, run: controls.add } : { status: `blocked`, reason };
      });
      register(`session.rename`, () => t2(`rename.session.title`), [`rename session`], `KeyG`, [`primary`, `alt`], [`primary`, `alt`], (context) => {
        const target = current();
        return target === void 0 || target.blank || context.modal !== null && context.modal !== `sidebar` || ctx.layout.panelInfo.getSnapshot().activePanelId !== null ? { status: `blocked`, reason: t2(`shortcut.noSession`) } : { status: `handled`, run: () => {
          controls.rename(target.id, target.title?.trim() ?? ``);
        } };
      });
      register(`session.fork`, () => t2(`menu.fork`), [`fork session`], `KeyF`, [`primary`, `alt`], [`primary`, `shift`], () => {
        const target = current();
        if (target === void 0) return { status: `blocked`, reason: t2(`shortcut.noSession`) };
        if (target.blank) return { status: `blocked`, reason: t2(`shortcut.noCompletedTurn`) };
        return { status: `handled`, run: () => {
          navigation.forkSession(target.id).catch((error) => {
            const unavailable = error instanceof Error && error.name === `SessionForkError` && error.rpcError.code === `session/fork-unavailable`;
            reportForkFailure(unavailable ? `unavailable` : `failed`);
            if (!unavailable) console.warn(`session fork rejected:`, error);
          });
        } };
      });
      register(`session.archive`, () => t2(`menu.archiveSession`), [`archive session`], `KeyA`, [`primary`, `shift`], [`primary`, `alt`], () => {
        const target = current();
        return target === void 0 ? { status: `blocked`, reason: t2(`shortcut.noSession`) } : { status: `handled`, run: () => {
          archiveSession(target.id);
        } };
      });
      ctx.effect(() => ctx.shortcuts.register({ id: `session.toggleRead`, label: () => t2(`shortcut.toggleRead`), aliases: [`mark as read`, `mark as unread`, `toggle unread`], defaults: { "desktop:macos": { code: `KeyU`, modifiers: [`primary`, `shift`] }, "desktop:windows": { code: `KeyU`, modifiers: [`primary`, `shift`] }, "web:macos": { code: `KeyU`, modifiers: [`primary`, `shift`] }, "web:windows": { code: `KeyU`, modifiers: [`primary`, `shift`] } }, regions: [`page`, `editable`], modals: [], resolve: (context) => {
        const target = current();
        if (target === void 0 || target.blank) return { status: `blocked`, reason: t2(`shortcut.noSession`) };
        if (!ctx.remoteAccess.source(`session`, target.id, `sessionStatus/mark`).getSnapshot()) return { status: `pass` };
        if (context.modal !== null) return { status: `blocked`, reason: t2(`shortcut.closeDialog`) };
        if (ctx.layout.panelInfo.getSnapshot().activePanelId !== null) return { status: `blocked`, reason: t2(`shortcut.closePanel`) };
        if (ctx.workspaces.list.getSnapshot().archivedSessionIds.includes(target.id)) return { status: `blocked`, reason: t2(`shortcut.archivedReading`) };
        const status = ctx.uiSession.sessionStatus;
        if (!status.readingReady.getSnapshot()) return { status: `blocked`, reason: t2(`shortcut.readingUnavailable`) };
        const unread = status.getSnapshot().get(target.id)?.completionUnread === true;
        return { status: `handled`, run: () => {
          markSession(target.id, !unread);
        } };
      } }), `ui-workspace: session.toggleRead`);
    }
    function single(search, target) {
      if (!search || !target) return null;
      let query = getQuery(search);
      if (!isPrepared(target)) target = getPrepared(target);
      if ((query.bitflags & target._bitflags) !== query.bitflags) return null;
      let result = !query.hasSpace && query.lowerCodes.length === 2 ? algorithm2(query, target) : algorithm(query, target);
      return result && materialize(result);
    }
    function go(search, targets, options) {
      if (targets instanceof SnapshotTargets) return goSnapshot(search, targets, options);
      let key = options?.key;
      let keys = !key && options?.keys;
      let firstTarget = targets[0];
      if (!key && !keys && typeof firstTarget === `object` && firstTarget !== null && !isPrepared(firstTarget)) throw new Error(`fuzzysort: key or keys is required when searching object targets`);
      if (!search) return all(targets, options);
      let query = getQuery(search);
      if (keys) return goKeys(query, targets, options);
      let searchBitflags = query.bitflags;
      let twoChar = !query.hasSpace && query.lowerCodes.length === 2;
      let threshold = denormalizeScore(options?.threshold ?? 0.5);
      let limit = getLimit(options);
      let scoreFn = options?.scoreFn;
      let resultCount = 0;
      let limited = 0;
      let getter = key && makeGetter(key);
      for (let i2 = 0; i2 < targets.length; i2++) {
        let obj = targets[i2];
        let target = key ? getter === null ? obj[key] : getter(obj) : obj;
        if (!target) continue;
        if (!isPrepared(target)) target = getPrepared(target);
        if ((searchBitflags & target._bitflags) !== searchBitflags) continue;
        let result = twoChar ? algorithm2(query, target) : algorithm(query, target);
        if (result === null) continue;
        let resultScore = result._score;
        if (scoreFn) {
          result = materialize(result, key ? obj : void 0);
          resultScore = scoreFn(result);
          if (!resultScore) continue;
          result._score = resultScore = denormalizeScore(resultScore);
        }
        if (resultScore < threshold) continue;
        let room = resultCount < limit;
        if (room) resultCount++;
        else {
          limited++;
          if (resultScore <= heap.peek()._score) continue;
        }
        if (!scoreFn) result = materialize(result, key ? obj : void 0);
        room ? heap.add(result) : heap.replaceTop(result);
      }
      return finishResults(resultCount, limited);
    }
    function highlight(result, open = `<b>`, close = `</b>`, threshold = 0.5) {
      let callback = typeof open === `function` ? open : null;
      let target = result.target;
      if (result._bestKeyScore !== void 0 && normalizeScore(result._score) < normalizeScore(result._bestKeyScore) * threshold) return callback ? [target] : target;
      let raw = result._indexes;
      let indexes = raw === void 0 ? result.indexes : raw.slice(0, raw.len ?? raw.length).sort((a2, b2) => a2 - b2);
      if (!indexes.length) return callback ? [target] : target;
      let output = callback ? [] : ``;
      let lastIndex = 0;
      let matchI = 0;
      for (let i2 = 0; i2 < indexes.length; ) {
        let start = indexes[i2++];
        let end = start + 1;
        while (indexes[i2] === end) {
          i2++;
          end++;
        }
        let before = target.slice(lastIndex, start);
        let match = target.slice(start, end);
        if (callback) output.push(before, callback(match, matchI++));
        else output += before + open + match + close;
        lastIndex = end;
      }
      if (callback) output.push(target.slice(lastIndex));
      else output += target.slice(lastIndex);
      return output;
    }
    function score(result) {
      let value = result.score;
      return value === void 0 ? normalizeScore(result._score) : value;
    }
    function remap(mappings) {
      for (let char in mappings) {
        remappings[char] = mappings[char];
        if (char.charCodeAt(0) < 128) customAsciiRemappings = true;
      }
      cleanup();
    }
    function prepare(target) {
      return prepTarget(target);
    }
    function snapshot(targets, options) {
      return new SnapshotTargets(targets, options);
    }
    function cleanup() {
      targetCache.clear();
      searchCache.clear();
      heap.clear();
      simpleMatch = [];
      strictMatch = [];
      seen = [];
      seenAt = [];
      changes = [];
      partials = [];
      spaceScores = [];
      partIndexes = [];
      winnerIndexes = [];
      winnerScores = [];
      winnerKeys = [];
      keyTargets = [];
      keyResults = [];
      candidateBitOffsets = [];
      seenGeneration = 0;
    }
    function goSnapshotValues(search, snapshot2, options, singleChar) {
      let targets = snapshot2._targets;
      let objects = snapshot2._objects;
      let threshold = denormalizeScore(options?.threshold ?? 0.5);
      let limit = getLimit(options);
      let scoreFn = options?.scoreFn;
      let searchLen = search.lowerCodes.length;
      let shortSearch = !search.hasSpace && searchLen <= 3;
      let twoChar = !search.hasSpace && searchLen === 2;
      let rows = snapshot2._candidateRows;
      let rowsLength = snapshot2._candidateLength;
      let matchedRows = snapshot2._rows;
      let matchedCount = 0;
      let resultCount = 0;
      let limited = 0;
      for (let n2 = 0; n2 < rowsLength; n2++) {
        let i2 = rows === null ? n2 : rows[n2];
        let target = targets[i2];
        if (target === noTarget || (search.bitflags & target._bitflags) !== search.bitflags) continue;
        let targetShort = shortSearch && target.target.length < 65535;
        let cutoff = !scoreFn && threshold === -INF && resultCount >= limit ? heap.peek()._score : -INF;
        let result;
        if (singleChar && targetShort) result = algorithm1(search, target, snapshot2._first, i2);
        else if (twoChar && targetShort) {
          let start = snapshot2._offsets[i2];
          let end = snapshot2._offsets[i2 + 1];
          result = algorithm2(search, target, snapshot2._beginnings, start, end, cutoff);
        } else if (twoChar) result = algorithm2(search, target, null, 0, 0, cutoff);
        else if (targetShort) {
          let start = snapshot2._offsets[i2];
          let end = snapshot2._offsets[i2 + 1];
          result = algorithm(search, target, false, false, false, true, snapshot2._beginnings, start, end, cutoff);
        } else result = algorithm(search, target, false, false, false, true, null, 0, 0, cutoff);
        if (result === null) continue;
        matchedRows[matchedCount++] = i2;
        if (result === prunedMatch) {
          limited++;
          continue;
        }
        let resultScore = result._score;
        if (scoreFn) {
          result = materialize(result, objects?.[i2]);
          resultScore = scoreFn(result);
          if (!resultScore) continue;
          result._score = resultScore = denormalizeScore(resultScore);
        }
        if (resultScore < threshold) continue;
        let room = resultCount < limit;
        if (room) resultCount++;
        else {
          limited++;
          if (resultScore <= heap.peek()._score) continue;
        }
        if (objects && !scoreFn) result = materialize(result, objects[i2]);
        room ? heap.add(result) : heap.replaceTop(result);
      }
      snapshot2._matchedRowsLen = matchedCount;
      return finishResults(resultCount, limited, !objects && !scoreFn && materialize);
    }
    function goSnapshot(search, snapshot2, options) {
      if (options?.key || options?.keys) throw new Error(`fuzzysort: key/keys must be provided to snapshot(), not go()`);
      snapshot2._finish();
      if (!search) return allSnapshot(snapshot2, options);
      let query = getQuery(search);
      let backtrack = snapshot2._backtrack(query, options);
      if (backtrack) return backtrack;
      snapshot2._beginSearch(query);
      try {
        let results;
        if (snapshot2._mode < 2) {
          let searchLen = query.lowerCodes.length;
          let code = query.lowerCodes[0];
          results = goSnapshotValues(query, snapshot2, options, searchLen === 1 && code >= 97 && code <= 122);
        } else results = goKeys(query, snapshot2._objects, options, snapshot2);
        snapshot2._endSearch(query);
        snapshot2._remember(query, results, options);
        return results;
      } catch (error) {
        snapshot2._resetSearch();
        throw error;
      }
    }
    function goKeys(query, objects, options, snapshot2) {
      let indexed = snapshot2 !== void 0;
      let keys = indexed ? null : options.keys;
      let getters = indexed ? null : keys.map(makeGetter);
      let targets = indexed ? snapshot2._targets : null;
      let keysLength = indexed ? snapshot2._keysLength : keys.length;
      let searchBitflags = query.bitflags;
      let hasSpace = query.hasSpace;
      let spaceCount = query.parts.length;
      let threshold = denormalizeScore(options?.threshold ?? 0.5);
      let limit = getLimit(options);
      let searchLen = query.lowerCodes.length;
      let short = indexed && !hasSpace && searchLen <= 3;
      let twoChar = !hasSpace && searchLen === 2;
      let code = query.lowerCodes[0];
      let singleChar = short && searchLen === 1 && code >= 97 && code <= 122;
      let scoreFn = options?.scoreFn;
      let deferMaterialization = indexed && !scoreFn && (limit !== INF || threshold > -INF);
      let rows = indexed ? snapshot2._candidateRows : null;
      let rowsLength = indexed ? snapshot2._candidateLength : objects.length;
      let matchedRows = indexed ? snapshot2._rows : null;
      let matchedCount = 0;
      let resultCount = 0;
      let limited = 0;
      outer: for (let n2 = 0; n2 < rowsLength; n2++) {
        let i2 = rows === null ? n2 : rows[n2];
        let row = i2 * keysLength;
        if (indexed) {
          if ((searchBitflags & snapshot2._bitflags[i2]) !== searchBitflags) continue;
        } else {
          let obj = objects[i2];
          let keysBitflags = 0;
          for (let k2 = 0; k2 < keysLength; k2++) {
            let target = getters[k2] === null ? obj[keys[k2]] : getters[k2](obj);
            if (!target) target = noTarget;
            else if (!isPrepared(target)) target = getPrepared(target);
            keyTargets[k2] = target;
            keysBitflags |= target._bitflags;
          }
          if ((searchBitflags & keysBitflags) !== searchBitflags) continue;
        }
        if (hasSpace) for (let s2 = 0; s2 < spaceCount; s2++) {
          spaceScores[s2] = winnerScores[s2] = -INF;
          winnerKeys[s2] = -1;
        }
        for (let k2 = 0; k2 < keysLength; k2++) {
          let target = indexed ? targets[row + k2] : keyTargets[k2];
          if (target === noTarget) {
            keyResults[k2] = noTarget;
            continue;
          }
          if (hasSpace && indexed) {
            let possible = false;
            for (let s2 = 0; s2 < spaceCount; s2++) {
              let partBitflags = query.parts[s2].bitflags;
              if ((partBitflags & target._bitflags) === partBitflags) {
                possible = true;
                break;
              }
            }
            if (!possible) {
              keyResults[k2] = noTarget;
              continue;
            }
          } else if (!hasSpace && (searchBitflags & target._bitflags) !== searchBitflags) {
            keyResults[k2] = noTarget;
            continue;
          }
          let match;
          if (indexed) {
            let valueRow = row + k2;
            let targetShort = short && target.target.length < 65535;
            if (singleChar && targetShort) match = algorithm1(query, target, snapshot2._first, valueRow);
            else if (twoChar && targetShort) {
              let start = snapshot2._offsets[valueRow];
              let end = snapshot2._offsets[valueRow + 1];
              match = algorithm2(query, target, snapshot2._beginnings, start, end);
            } else if (twoChar) match = algorithm2(query, target);
            else if (targetShort) {
              let start = snapshot2._offsets[valueRow];
              let end = snapshot2._offsets[valueRow + 1];
              match = algorithm(query, target, false, false, false, true, snapshot2._beginnings, start, end);
            } else match = algorithm(query, target, false, hasSpace);
          } else match = twoChar ? algorithm2(query, target) : algorithm(query, target, false, hasSpace);
          if (match === null) {
            keyResults[k2] = noTarget;
            continue;
          }
          keyResults[k2] = deferMaterialization ? match : materialize(match);
          if (hasSpace) {
            mergePartScores(spaceCount);
            for (let s2 = 0; s2 < spaceCount; s2++) {
              let partScore = partials[s2];
              if (partScore <= winnerScores[s2]) continue;
              winnerScores[s2] = partScore;
              winnerKeys[s2] = k2;
              let source = partIndexes[s2];
              let winner = winnerIndexes[s2] ||= [];
              winner.length = source.length;
              for (let j2 = 0; j2 < source.length; j2++) winner[j2] = source[j2];
            }
          }
        }
        if (hasSpace) {
          for (let s2 = 0; s2 < spaceCount; s2++) if (winnerKeys[s2] !== -1) appendIndexes(keyResults[winnerKeys[s2]]._indexes, winnerIndexes[s2]);
        }
        let resultScore;
        if (hasSpace) {
          resultScore = 0;
          for (let s2 = 0; s2 < spaceCount; s2++) {
            let partScore = spaceScores[s2];
            if (partScore === -INF) continue outer;
            resultScore += partScore;
          }
        } else {
          resultScore = mergeScores(keyResults, keysLength);
          if (resultScore === -INF) continue;
        }
        if (indexed) matchedRows[matchedCount++] = i2;
        let result = deferMaterialization ? null : captureKeysResult(keyResults, keysLength, objects[i2], resultScore, hasSpace);
        if (scoreFn) {
          resultScore = scoreFn(result);
          if (!resultScore) continue;
          result._score = resultScore = denormalizeScore(resultScore);
        }
        if (resultScore < threshold) continue;
        let room = resultCount < limit;
        if (room) resultCount++;
        else {
          limited++;
          if (resultScore <= heap.peek()._score) continue;
        }
        if (result === null) result = captureKeysResult(keyResults, keysLength, objects[i2], resultScore, hasSpace);
        room ? heap.add(result) : heap.replaceTop(result);
      }
      if (indexed) snapshot2._matchedRowsLen = matchedCount;
      return finishResults(resultCount, limited, deferMaterialization && materializeKeys);
    }
    function allSnapshot(snapshot2, options) {
      let results = [];
      let targets = snapshot2._targets;
      let objects = snapshot2._objects;
      let keysLength = snapshot2._keysLength;
      let total = keysLength === void 0 ? targets.length : objects.length;
      results.total = total;
      let limit = getLimit(options);
      for (let i2 = 0, length = Math.min(total, limit); i2 < length; i2++) {
        if (keysLength === void 0) {
          results.push(newResult(targets[i2].target, -INF, objects?.[i2]));
          continue;
        }
        let row = i2 * keysLength;
        for (let k2 = 0; k2 < keysLength; k2++) {
          let target = targets[row + k2];
          keyResults[k2] = target === noTarget ? noTarget : newResult(target.target, -INF);
        }
        results.push(captureKeysResult(keyResults, keysLength, objects[i2], -INF));
      }
      return results;
    }
    function all(targets, options) {
      let results = [];
      results.total = targets.length;
      let limit = getLimit(options);
      let key = options?.key;
      let keys = !key && options?.keys;
      if (keys) {
        let getters = keys.map(makeGetter);
        for (let obj of targets) {
          for (let k2 = keys.length - 1; k2 >= 0; k2--) {
            let target = getters[k2] === null ? obj[keys[k2]] : getters[k2](obj);
            if (!target) keyResults[k2] = noTarget;
            else {
              if (!isPrepared(target)) target = getPrepared(target);
              target._score = -INF;
              target._indexes.len = 0;
              keyResults[k2] = target;
            }
          }
          results.push(captureKeysResult(keyResults, keys.length, obj, -INF));
          if (results.length >= limit) break;
        }
        return results;
      }
      let getter = key && makeGetter(key);
      for (let obj of targets) {
        let target = key ? getter === null ? obj[key] : getter(obj) : obj;
        if (target == null) continue;
        if (!isPrepared(target)) target = getPrepared(target);
        if (key) target = newResult(target.target, -INF, obj);
        else {
          target._score = -INF;
          target._indexes.len = 0;
        }
        results.push(target);
        if (results.length >= limit) break;
      }
      return results;
    }
    function finishResults(length, limited, transform) {
      if (!length) return noResults;
      let results = new Array(length);
      for (let i2 = length - 1; i2 >= 0; i2--) {
        let result = heap.poll();
        if (transform) result = transform(result);
        if (result instanceof KeysResult && !result._partWinners) markBestKeyScore(result);
        results[i2] = result;
      }
      results.total = length + limited;
      return results;
    }
    function materializeKeys(result) {
      for (let k2 = 0; k2 < result.length; k2++) if (result[k2] !== noTarget) result[k2] = materialize(result[k2]);
      return result;
    }
    function algorithm1(search, target, firstTable, row) {
      let matchI = target._targetLower.indexOf(search._lower);
      if (matchI === -1) return null;
      let beginning = firstTable[row * 26 + search.lowerCodes[0] - 97];
      let strict = beginning !== 0;
      if (strict) matchI = beginning - 1;
      let score2 = matchI === 0 ? 0 : -matchI * matchI * 0.2;
      if (!strict) score2 *= 1e3;
      else if (target._beginningsLen > 24) score2 *= (target._beginningsLen - 24) * 10;
      target._score = score2 - target._targetLowerCodes.length + 1;
      target._indexes[0] = matchI;
      target._indexes.len = 1;
      return target;
    }
    function algorithm2(search, target, beginnings = null, start = 0, end = 0, cutoff = -INF) {
      let targetCodes = target._targetLowerCodes;
      let targetLen = targetCodes.length;
      let firstCode = search.lowerCodes[0];
      let secondCode = search.lowerCodes[1];
      let first = 0;
      while (targetCodes[first] !== firstCode) if (++first >= targetLen) return null;
      let second = first + 1;
      while (targetCodes[second] !== secondCode) if (++second >= targetLen) return null;
      if (cutoff !== -INF && scoreCeiling(2, targetLen) <= cutoff) return prunedMatch;
      if (beginnings === null) {
        beginnings = target._beginnings;
        if (beginnings === null) target._beginnings = beginnings = makeBeginnings(target);
        end = beginnings.length;
      }
      let substringI = target._targetLower.indexOf(search._lower, first);
      let substring = substringI !== -1;
      let low = lowerBound(beginnings, start, end, substringI);
      let substringStart = substring && low < end && beginnings[low] === substringI;
      let strict = substringStart && substringI === first;
      if (!strict) {
        let firstBeginning = start;
        while (firstBeginning < end && beginnings[firstBeginning] < first) firstBeginning++;
        for (let backtracks = 0; firstBeginning < end; ) {
          let strictFirst = beginnings[firstBeginning];
          if (targetCodes[strictFirst] !== firstCode) {
            firstBeginning++;
            continue;
          }
          let consecutive = strictFirst + 1;
          if (targetCodes[consecutive] === secondCode) {
            first = strictFirst;
            second = consecutive;
            strict = true;
            break;
          }
          let secondBeginning = firstBeginning + 1;
          while (secondBeginning < end && beginnings[secondBeginning] <= consecutive) secondBeginning++;
          while (secondBeginning < end && targetCodes[beginnings[secondBeginning]] !== secondCode) secondBeginning++;
          if (secondBeginning < end) {
            first = strictFirst;
            second = beginnings[secondBeginning];
            strict = true;
            break;
          }
          if (++backtracks > 200) break;
          firstBeginning++;
        }
      }
      if (substring && !substringStart) {
        while (low < end && beginnings[low] <= substringI) low++;
        for (; low < end; low++) {
          let index = beginnings[low];
          if (targetCodes[index] === firstCode && targetCodes[index + 1] === secondCode) {
            substringI = index;
            substringStart = true;
            break;
          }
        }
      }
      if (substring && (!strict || substringStart)) {
        first = substringI;
        second = substringI + 1;
      }
      let resultScore = second - first === 1 ? 0 : first - second * 2 - 11;
      if (first) resultScore -= first * first * 0.2;
      if (!strict) resultScore *= 1e3;
      else if (end - start > 24) resultScore *= (end - start - 24) * 10;
      let lengthPenalty = (targetLen - 2) / 2;
      resultScore -= lengthPenalty;
      if (substring) resultScore /= 5;
      if (substringStart) resultScore /= 5;
      resultScore -= lengthPenalty;
      target._score = substring && second === first + 1 && (second + 1 === targetLen || isBeginning(beginnings, start, end, second + 1)) ? resultScore + Math.min(4, -resultScore / 2) : resultScore;
      target._indexes[0] = first;
      target._indexes[1] = second;
      target._indexes.len = 2;
      return target;
    }
    function algorithm(search, target, spaces = false, partial = false, changed = false, singleMatch = true, beginnings = null, start = 0, end = 0, cutoff = -INF) {
      if (!spaces && search.hasSpace) return algorithmSpaces(search, target, partial);
      let searchCodes = search.lowerCodes;
      let targetCodes = target._targetLowerCodes;
      let searchLen = searchCodes.length;
      let targetLen = targetCodes.length;
      let searchCode = searchCodes[0];
      let searchI = 0;
      let targetI = 0;
      for (; ; ) {
        if (searchCode === targetCodes[targetI]) {
          simpleMatch[searchI] = targetI;
          if (++searchI === searchLen) break;
          searchCode = searchCodes[searchI];
        }
        if (++targetI >= targetLen) return null;
      }
      if (cutoff !== -INF && searchLen > 1 && scoreCeiling(searchLen, targetLen) <= cutoff) return prunedMatch;
      if (searchLen === 1 && !changed && singleMatch) {
        let matchI;
        let strict2;
        if (target._singleMatchCode === searchCode) {
          matchI = target._singleMatchIndex;
          strict2 = target._singleMatchStrict;
        } else if (target._nextBeginningIndexes !== null) {
          let next2 = target._nextBeginningIndexes;
          targetI = simpleMatch[0] === 0 ? 0 : next2[simpleMatch[0] - 1];
          while (targetI < targetLen && searchCode !== targetCodes[targetI]) targetI = next2[targetI];
          strict2 = targetI < targetLen;
          matchI = strict2 ? targetI : simpleMatch[0];
        } else {
          prepareSingleMatch(target, searchCode, simpleMatch[0]);
          matchI = target._singleMatchIndex;
          strict2 = target._singleMatchStrict;
        }
        let resultScore = matchI === 0 ? 0 : -matchI * matchI * 0.2;
        if (!strict2) resultScore *= 1e3;
        else if (target._beginningsLen > 24) resultScore *= (target._beginningsLen - 24) * 10;
        target._score = resultScore - (targetLen - 1);
        target._indexes[0] = matchI;
        target._indexes.len = 1;
        return target;
      }
      searchI = 0;
      let strict = false;
      let strictLen = 0;
      let next = target._nextBeginningIndexes;
      if (beginnings === null && next === null) next = target._nextBeginningIndexes = makeNextBeginnings(target);
      let beginningLen = beginnings === null ? changed ? 0 : target._beginningsLen : end - start;
      if (!beginningLen) {
        beginningLen = 1;
        for (let i2 = next[0]; i2 < targetLen; i2 = next[i2]) beginningLen++;
        if (!changed) target._beginningsLen = beginningLen;
      }
      let substringI = searchLen <= 1 ? -1 : target._targetLower.indexOf(search._lower, simpleMatch[0]);
      let isSubstring = substringI !== -1;
      let substringStart = isSubstring && (substringI === 0 || (beginnings ? isBeginning(beginnings, start, end, substringI) : next[substringI - 1] === substringI));
      if (substringStart && substringI === simpleMatch[0]) strict = true;
      else {
        targetI = simpleMatch[0] === 0 ? 0 : beginnings ? nextBeginning(beginnings, start, end, simpleMatch[0] - 1, targetLen) : next[simpleMatch[0] - 1];
        let backtracks = 0;
        if (targetI !== targetLen) for (; ; ) if (targetI >= targetLen) {
          if (searchI <= 0 || ++backtracks > 200) break;
          searchI--;
          let previous = strictMatch[--strictLen];
          targetI = beginnings ? nextBeginning(beginnings, start, end, previous, targetLen) : next[previous];
        } else if (searchCodes[searchI] === targetCodes[targetI]) {
          strictMatch[strictLen++] = targetI;
          if (++searchI === searchLen) {
            strict = true;
            break;
          }
          targetI++;
        } else targetI = beginnings ? nextBeginning(beginnings, start, end, targetI, targetLen) : next[targetI];
      }
      if (isSubstring && !substringStart) if (beginnings) for (let b2 = start; b2 < end; b2++) {
        let i2 = beginnings[b2];
        if (i2 <= substringI) continue;
        let s2 = 0;
        for (; s2 < searchLen && searchCodes[s2] === targetCodes[i2 + s2]; s2++) ;
        if (s2 === searchLen) {
          substringI = i2;
          substringStart = true;
          break;
        }
      }
      else for (let i2 = 0; i2 < next.length; i2 = next[i2]) {
        if (i2 <= substringI) continue;
        let s2 = 0;
        for (; s2 < searchLen && searchCodes[s2] === targetCodes[i2 + s2]; s2++) ;
        if (s2 === searchLen) {
          substringI = i2;
          substringStart = true;
          break;
        }
      }
      let matches;
      if (!strict) {
        if (isSubstring) for (let i2 = 0; i2 < searchLen; i2++) simpleMatch[i2] = substringI + i2;
        matches = simpleMatch;
      } else if (substringStart) {
        for (let i2 = 0; i2 < searchLen; i2++) simpleMatch[i2] = substringI + i2;
        matches = simpleMatch;
      } else matches = strictMatch;
      let matchEnd = matches[searchLen - 1] + 1;
      let substringEnd = isSubstring && matchEnd - matches[0] === searchLen && (matchEnd === targetLen || (beginnings ? isBeginning(beginnings, start, end, matchEnd) : next[matchEnd - 1] === matchEnd));
      target._score = calculateScore(matches, searchLen, targetLen, strict, beginningLen, isSubstring, substringStart, substringEnd);
      for (let i2 = 0; i2 < searchLen; i2++) target._indexes[i2] = matches[i2];
      target._indexes.len = searchLen;
      return target;
    }
    function mergePartScores(length) {
      for (let i2 = 0; i2 < length; i2++) {
        let partial = partials[i2];
        let best = spaceScores[i2];
        if (partial > -1e3 && best > -INF) best = Math.max(best, (best + partial) / 4);
        spaceScores[i2] = Math.max(best, partial);
      }
    }
    function appendIndexes(indexes, additions) {
      let length = indexes.len;
      outer: for (let i2 = 0; i2 < additions.length; i2++) {
        let index = additions[i2];
        for (let j2 = 0; j2 < length; j2++) if (indexes[j2] === index) continue outer;
        indexes[length++] = index;
      }
      indexes.len = length;
    }
    function mergeScores(results, length) {
      let total = -INF;
      for (let i2 = 0; i2 < length; i2++) {
        let score2 = results[i2]._score;
        if (score2 > -1e3 && total > -INF) total = Math.max(total, (total + score2) / 4);
        if (score2 > total) total = score2;
      }
      return total;
    }
    function calculateScore(matches, searchLen, targetLen, strict, beginningLen, substring, substringStart, substringEnd) {
      let score2 = 0;
      let groups = 0;
      for (let i2 = 1; i2 < searchLen; i2++) if (matches[i2] - matches[i2 - 1] !== 1) {
        score2 -= matches[i2];
        groups++;
      }
      let unmatchedDistance = matches[searchLen - 1] - matches[0] - (searchLen - 1);
      score2 -= (12 + unmatchedDistance) * groups;
      if (matches[0] !== 0) score2 -= matches[0] * matches[0] * 0.2;
      if (!strict) score2 *= 1e3;
      else if (beginningLen > 24) score2 *= (beginningLen - 24) * 10;
      let lengthPenalty = (targetLen - searchLen) / 2;
      score2 -= lengthPenalty;
      let substringBonus = 1 + searchLen * searchLen;
      if (substring) score2 /= substringBonus;
      if (substringStart) score2 /= substringBonus;
      score2 -= lengthPenalty;
      return substringEnd ? score2 + Math.min(4, -score2 / 2) : score2;
    }
    function algorithmSpaces(search, target, partial) {
      let seenLen = 0;
      let generation = ++seenGeneration;
      let score2 = 0;
      let result = null;
      let previousFirst = 0;
      let searches = search.parts;
      let changesLen = 0;
      let matched = false;
      for (let i2 = 0; i2 < searches.length; i2++) {
        partials[i2] = -INF;
        if (partial) (partIndexes[i2] ||= []).length = 0;
        result = algorithm(searches[i2], target, false, false, changesLen !== 0, false);
        if (result === null) {
          if (partial) continue;
          resetBeginnings(target, changesLen);
          return null;
        }
        matched = true;
        if (i2 < searches.length - 1) {
          let indexes = result._indexes;
          let consecutive = true;
          for (let j2 = 0; j2 < indexes.len - 1; j2++) if (indexes[j2 + 1] - indexes[j2] !== 1) {
            consecutive = false;
            break;
          }
          if (consecutive) {
            let beginning = indexes[indexes.len - 1] + 1;
            let previous = target._nextBeginningIndexes[beginning - 1];
            for (let j2 = beginning - 1; j2 >= 0 && target._nextBeginningIndexes[j2] === previous; j2--) {
              target._nextBeginningIndexes[j2] = beginning;
              changes[changesLen * 2] = j2;
              changes[changesLen * 2 + 1] = previous;
              changesLen++;
            }
          }
        }
        if (partial) {
          let indexes = partIndexes[i2];
          indexes.length = result._indexes.len;
          for (let j2 = 0; j2 < indexes.length; j2++) indexes[j2] = result._indexes[j2];
        }
        let partScore = result._score / searches.length;
        score2 += partScore;
        partials[i2] = partScore;
        if (result._indexes[0] < previousFirst) score2 -= (previousFirst - result._indexes[0]) * 2;
        previousFirst = result._indexes[0];
        if (!partial) for (let j2 = 0; j2 < result._indexes.len; j2++) {
          let index = result._indexes[j2];
          if (seenAt[index] === generation) continue;
          seenAt[index] = generation;
          seen[seenLen++] = index;
        }
      }
      if (partial && !matched) return null;
      resetBeginnings(target, changesLen);
      if (target._bitflags & SPACE_BIT) {
        let spacedResult = algorithm(search, target, true);
        if (spacedResult !== null && spacedResult._score > score2) {
          if (partial) {
            let searchFrom = 0;
            for (let i2 = 0; i2 < searches.length; i2++) {
              partials[i2] = spacedResult._score / searches.length;
              let part = searches[i2]._lower;
              let searchI = search._lower.indexOf(part, searchFrom);
              let indexes = partIndexes[i2];
              indexes.length = part.length;
              for (let j2 = 0; j2 < part.length; j2++) indexes[j2] = spacedResult._indexes[searchI + j2];
              searchFrom = searchI + part.length;
            }
            if (spacedResult._score < GOOD_PART_SCORE) spacedResult._indexes.len = 0;
          }
          return spacedResult;
        }
      }
      if (partial) {
        result = target;
        let targetLower = target._targetLower;
        for (let i2 = 1; i2 < searches.length; i2++) {
          let previous = partIndexes[i2 - 1];
          if (!previous.length || !partIndexes[i2].length) continue;
          let previousEnd = previous[previous.length - 1] + 1;
          let at2 = previousEnd;
          let code;
          while ((code = targetLower.charCodeAt(at2)) === 32 || code >= 9 && code <= 13) at2++;
          let part = searches[i2]._lower;
          if (!targetLower.startsWith(part, at2)) continue;
          for (let j2 = previousEnd; j2 < at2; j2++) previous.push(j2);
          let indexes = partIndexes[i2];
          indexes.length = part.length;
          for (let j2 = 0; j2 < part.length; j2++) indexes[j2] = at2 + j2;
        }
        result._indexes.len = 0;
        for (let i2 = 0; i2 < searches.length; i2++) if (partials[i2] * searches.length >= GOOD_PART_SCORE) appendIndexes(result._indexes, partIndexes[i2]);
      } else {
        for (let i2 = 0; i2 < seenLen; i2++) result._indexes[i2] = seen[i2];
        result._indexes.len = seenLen;
      }
      result._score = score2;
      return result;
    }
    function resetBeginnings(target, changesLen) {
      for (let i2 = changesLen - 1; i2 >= 0; i2--) target._nextBeginningIndexes[changes[i2 * 2]] = changes[i2 * 2 + 1];
    }
    var SnapshotTargets = class {
      constructor(targets, options) {
        this._mode = options?.keys ? 2 : options?.key ? 1 : 0;
        this._keys = this._mode === 2 ? options.keys.slice() : [options?.key];
        this._input = targets.slice();
        this._index = 0;
        this._done = false;
        this._error = null;
        this._scheduled = null;
        if (targets.length === 0) this._finish();
        else this._schedule();
      }
      _schedule() {
        if (this._scheduled !== null) return;
        this._scheduled = scheduleTask((deadline) => {
          this._scheduled = null;
          this._run(deadline);
        });
      }
      _cancel() {
        if (this._scheduled !== null) this._scheduled();
        this._scheduled = null;
      }
      _initialize() {
        if (this._targets) return;
        let keysLength = this._mode === 2 ? this._keys.length : 1;
        let valueCount = this._input.length * keysLength;
        let rowCount = this._input.length;
        this._targets = new Array(valueCount);
        this._first = new Uint16Array(valueCount * 26);
        this._offsets = new Uint32Array(valueCount + 1);
        this._buildingBeginnings = [];
        this._rowCount = rowCount;
        this._rowWords = rowCount + 31 >> 5;
        this._rowBits = new Uint32Array(this._rowWords * 32);
        this._rows = new Uint32Array(rowCount);
        this._lastRowsLen = 0;
        this._matchedRowsLen = 0;
        this._lastQuery = null;
        this._candidateRows = null;
        this._candidateLength = rowCount;
        this._history = [];
        if (this._mode) {
          this._objects = this._input;
          this._getters = this._keys.map(makeGetter);
        }
        if (this._mode === 2) {
          this._keysLength = keysLength;
          this._bitflags = new Int32Array(rowCount);
        }
      }
      _run(deadline) {
        if (this._done || this._error) return;
        let end = Date.now() + 4;
        let hasTime = () => deadline && !deadline.didTimeout ? deadline.timeRemaining() > 1 : Date.now() < end;
        try {
          this._initialize();
          do
            this._prepareOne();
          while (this._index < this._input.length && hasTime());
          if (this._index === this._input.length) this._complete();
          else this._schedule();
        } catch (error) {
          this._error = error;
          this._done = true;
        }
      }
      _indexRow(row, bitflags) {
        let flags = bitflags >>> 0;
        let word = row >> 5;
        let mask = 1 << (row & 31);
        let words = this._rowWords;
        let bits = this._rowBits;
        while (flags) {
          let lowest = flags & -flags;
          let bit = 31 - Math.clz32(lowest);
          bits[bit * words + word] |= mask;
          flags = (flags & flags - 1) >>> 0;
        }
      }
      _prepareOne() {
        let i2 = this._index++;
        let mode = this._mode;
        let obj = this._input[i2];
        let keysLength = mode === 2 ? this._keysLength : 1;
        let bitflags = 0;
        for (let k2 = 0; k2 < keysLength; k2++) {
          let value = mode === 0 ? obj : this._getters[k2] === null ? obj[this._keys[k2]] : this._getters[k2](obj);
          let row = mode === 2 ? i2 * keysLength + k2 : i2;
          let prepared = this._targets[row] = value ? prepTarget(value) : noTarget;
          if (prepared !== noTarget) indexBeginnings(prepared, this._first, row, this._buildingBeginnings);
          this._offsets[row + 1] = this._buildingBeginnings.length;
          bitflags |= prepared._bitflags;
        }
        if (mode === 2) this._bitflags[i2] = bitflags;
        this._indexRow(i2, bitflags);
      }
      _complete() {
        this._beginnings = Uint16Array.from(this._buildingBeginnings);
        this._buildingBeginnings = this._input = this._getters = this._keys = null;
        this._done = true;
      }
      _bitOffsets(bitflags) {
        let offsetsLen = 0;
        let words = this._rowWords;
        for (let bit = 0; bit < 32; bit++) if (bitflags & 1 << bit) candidateBitOffsets[offsetsLen++] = bit * words;
        return offsetsLen;
      }
      _matchRows(bitflags, fill = false, stop = INF) {
        let offsetsLen = this._bitOffsets(bitflags);
        if (!offsetsLen) {
          if (fill) {
            this._candidateRows = null;
            this._candidateLength = this._rowCount;
          }
          return this._rowCount;
        }
        let bits = this._rowBits;
        let words = this._rowWords;
        let rowsLen = 0;
        for (let word = 0; word < words; word++) {
          let matches = bits[candidateBitOffsets[0] + word];
          for (let i2 = 1; i2 < offsetsLen && matches; i2++) matches &= bits[candidateBitOffsets[i2] + word];
          if (!fill) {
            rowsLen += bitCount(matches);
            if (rowsLen >= stop) return rowsLen;
            continue;
          }
          while (matches) {
            let lowest = matches & -matches;
            this._rows[rowsLen++] = (word << 5) + 31 - Math.clz32(lowest);
            matches = (matches & matches - 1) >>> 0;
          }
        }
        if (fill) {
          this._candidateRows = this._rows;
          this._candidateLength = rowsLen;
        }
        return rowsLen;
      }
      _beginSearch(query) {
        this._matchedRowsLen = 0;
        let previousQuery = this._lastQuery;
        let previousLength = this._lastRowsLen;
        this._lastQuery = null;
        let bitflags = query.bitflags >>> 0;
        if (previousQuery !== null && query._lower.startsWith(previousQuery)) {
          if (previousLength <= this._matchRows(bitflags, false, previousLength)) {
            this._candidateRows = this._rows;
            this._candidateLength = previousLength;
            return;
          }
        }
        this._matchRows(bitflags, true);
      }
      _endSearch(query) {
        this._lastRowsLen = this._matchedRowsLen;
        this._matchedRowsLen = 0;
        this._lastQuery = query._lower || null;
        this._candidateRows = null;
        this._candidateLength = 0;
      }
      _backtrack(query, options) {
        let history = this._history;
        if (history.length < 2 || options?.scoreFn || options?.threshold !== void 0) return null;
        let limit = getLimit(options);
        if (limit === INF) return null;
        let current = history[history.length - 1];
        let value = query._lower;
        if (current.query === value && current.limit === limit && current.results) return copyResults(current.results);
        if (value.length >= current.query.length || !current.query.startsWith(value)) return null;
        let i2 = history.length - 2;
        while (i2 >= 0 && history[i2].query.length > value.length) i2--;
        let entry = history[i2];
        if (!entry || entry.query !== value || entry.limit !== limit) return null;
        history.length = i2 + 1;
        if (!entry.results) return null;
        this._resetSearch();
        return copyResults(entry.results);
      }
      _remember(query, results, options) {
        let history = this._history;
        let limit = getLimit(options);
        if (options?.scoreFn || options?.threshold !== void 0 || limit === INF || results.length > 256) {
          history.length = 0;
          return;
        }
        let value = query._lower;
        let last = history[history.length - 1];
        if (last && !value.startsWith(last.query)) history.length = 0;
        else if (last?.query === value && last.limit === limit) history.pop();
        history.push({ query: value, limit, results: value.length <= 32 ? copyResults(results) : null });
      }
      _resetSearch() {
        this._lastQuery = null;
        this._lastRowsLen = this._matchedRowsLen = this._candidateLength = 0;
        this._candidateRows = null;
      }
      _finish() {
        if (this._error) throw this._error;
        if (this._done) return;
        this._cancel();
        try {
          this._initialize();
          while (this._index < this._input.length) this._prepareOne();
          this._complete();
        } catch (error) {
          this._error = error;
          this._done = true;
          throw error;
        }
      }
    };
    function copyResult(result) {
      if (result === noTarget) return noTarget;
      if (result instanceof KeysResult) {
        let copy2 = result.map(copyResult);
        copy2.obj = result.obj;
        copy2._score = result._score;
        if (result._partWinners) copy2._partWinners = true;
        return copy2;
      }
      let copy = materialize(result, result.obj);
      if (result._bestKeyScore !== void 0) copy._bestKeyScore = result._bestKeyScore;
      let indexes = result._indexes;
      copy._indexes = indexes.slice(0, indexes.len ?? indexes.length);
      copy._indexes.len = copy._indexes.length;
      return copy;
    }
    function copyResults(results) {
      let copies = results.map(copyResult);
      copies.total = results.total;
      return copies;
    }
    function prepTarget(target) {
      if (isPrepared(target)) target = target.target;
      else if (typeof target === `number`) target = `` + target;
      else if (typeof target !== `string`) target = ``;
      let info = lowerInfo(target);
      return newResult(target, -INF, null, info._lower, info.lowerCodes, info.bitflags);
    }
    function prepQuery(search) {
      if (typeof search === `number`) search = `` + search;
      else if (typeof search !== `string`) search = ``;
      search = remapChars(search).trim();
      let info = lowerInfoRemapped(search);
      info.bitflags &= ~SPACE_BIT;
      info.parts = info.hasSpace ? [...new Set(info._lower.split(/\s+/))].map(prepQuery) : [];
      return info;
    }
    function getPrepared(target) {
      if (target.length > 999) return prepTarget(target);
      let prepared = targetCache.get(target);
      if (prepared === void 0) targetCache.set(target, prepared = prepTarget(target));
      return prepared;
    }
    function getQuery(search) {
      if (search.length > 999) return prepQuery(search);
      let prepared = searchCache.get(search);
      if (prepared === void 0) {
        if (searchCache.size >= 512) searchCache.clear();
        searchCache.set(search, prepared = prepQuery(search));
      }
      return prepared;
    }
    function scanBeginnings(prepared, visit) {
      let target = remapChars(prepared.target);
      let wasUpper = false;
      let wasAlnum = false;
      let count = 0;
      for (let i2 = 0; i2 < target.length; i2++) {
        let code = target.charCodeAt(i2);
        let upper = code >= 65 && code <= 90;
        let alnum = upper || code >= 97 && code <= 122 || code >= 48 && code <= 57;
        let beginning = upper && !wasUpper || !wasAlnum || !alnum;
        wasUpper = upper;
        wasAlnum = alnum;
        if (beginning) {
          count++;
          visit(i2);
        }
      }
      prepared._beginningsLen = count;
    }
    function indexBeginnings(prepared, firstTable, row, packed) {
      if (prepared.target.length >= 65535) return;
      let target = remapChars(prepared.target);
      let lowerCodes = prepared._targetLowerCodes;
      let offset = row * 26;
      let wasUpper = false;
      let wasAlnum = false;
      let count = 0;
      for (let i2 = 0; i2 < target.length; i2++) {
        let code = target.charCodeAt(i2);
        let upper = code >= 65 && code <= 90;
        let alnum = upper || code >= 97 && code <= 122 || code >= 48 && code <= 57;
        let beginning = upper && !wasUpper || !wasAlnum || !alnum;
        wasUpper = upper;
        wasAlnum = alnum;
        if (!beginning) continue;
        count++;
        packed.push(i2);
        code = lowerCodes[i2];
        if (code >= 97 && code <= 122) {
          let slot = offset + code - 97;
          if (firstTable[slot] === 0) firstTable[slot] = i2 + 1;
        }
      }
      prepared._beginningsLen = count;
    }
    function prepareSingleMatch(prepared, searchCode, fallbackIndex) {
      let matchI = fallbackIndex;
      let strict = false;
      scanBeginnings(prepared, (i2) => {
        if (!strict && searchCode === prepared._targetLowerCodes[i2]) {
          matchI = i2;
          strict = true;
        }
      });
      prepared._singleMatchCode = searchCode;
      prepared._singleMatchIndex = matchI;
      prepared._singleMatchStrict = strict;
    }
    function makeBeginnings(prepared) {
      let beginnings = [];
      scanBeginnings(prepared, (i2) => beginnings.push(i2));
      return beginnings;
    }
    function makeNextBeginnings(prepared) {
      let next = [];
      let fill = 0;
      scanBeginnings(prepared, (i2) => {
        for (; fill < i2; fill++) next[fill] = i2;
      });
      for (; fill < prepared.target.length; fill++) next[fill] = prepared.target.length;
      return next;
    }
    function remapCharacter(char) {
      let remapped = remappings[char];
      if (remapped !== void 0) return remapped;
      if (char.charCodeAt(0) < 128) return char;
      remapped = char.normalize(`NFKD`).replace(/[\u0300-\u036f]/g, ``);
      return remapped.length === 1 ? remapped : char;
    }
    function remapChars(value) {
      if (customAsciiRemappings) return value.replace(/[\s\S]/g, remapCharacter);
      return /[^\x00-\x7F]|[\\"`]/.test(value) ? value.replace(/[^\x00-\x7F]|[\\"`]/g, remapCharacter) : value;
    }
    function lowerInfo(value) {
      return lowerInfoRemapped(remapChars(value));
    }
    function lowerInfoRemapped(value) {
      let lower = value.toLowerCase();
      let lowerCodes = [];
      let bitflags = 0;
      let hasSpace = false;
      for (let i2 = 0; i2 < lower.length; i2++) {
        let code = lowerCodes[i2] = lower.charCodeAt(i2);
        if (code === 32) {
          hasSpace = true;
          bitflags |= SPACE_BIT;
          continue;
        }
        let bit = code >= 97 && code <= 122 ? code - 97 : code >= 48 && code <= 57 ? 26 : code <= 127 ? 30 : 31;
        bitflags |= 1 << bit;
      }
      return { lowerCodes, bitflags, hasSpace, _lower: lower };
    }
    var Result = class {
      get ["indexes"]() {
        return this._indexes.slice(0, this._indexes.len).sort((a2, b2) => a2 - b2);
      }
      set ["indexes"](value) {
        this._indexes = value;
      }
      ["highlight"](open, close, threshold) {
        return highlight(this, open, close, threshold);
      }
      get ["score"]() {
        return normalizeScore(this._score);
      }
    };
    var KeysResult = class extends Array {
      get ["score"]() {
        return normalizeScore(this._score);
      }
    };
    function newResult(target, score2 = -INF, obj = null, lower = ``, lowerCodes = null, bitflags = 0) {
      let result = new Result();
      result.target = target;
      result.obj = obj;
      result._score = score2;
      result._indexes = [];
      result._targetLower = lower;
      result._targetLowerCodes = lowerCodes;
      result._nextBeginningIndexes = null;
      result._beginnings = null;
      result._beginningsLen = 0;
      result._singleMatchCode = result._singleMatchIndex = -1;
      result._singleMatchStrict = false;
      result._bitflags = bitflags;
      return result;
    }
    function materialize(prepared, obj = null) {
      let result = new Result();
      result.target = prepared.target;
      result.obj = obj;
      result._score = prepared._score;
      result._indexes = prepared._indexes;
      return result;
    }
    function markBestKeyScore(result) {
      let best = -INF;
      for (let i2 = 0; i2 < result.length; i2++) if (result[i2] !== noTarget && result[i2]._score > best) best = result[i2]._score;
      for (let i2 = 0; i2 < result.length; i2++) if (result[i2] !== noTarget) result[i2]._bestKeyScore = best;
      return result;
    }
    function captureKeysResult(matches, keysLength, obj, score2, partWinners = false) {
      let result = new KeysResult(keysLength);
      for (let k2 = 0; k2 < keysLength; k2++) result[k2] = matches[k2];
      result.obj = obj;
      result._score = score2;
      if (partWinners) result._partWinners = true;
      return result;
    }
    let normalizeScore = (value) => value === -INF ? 0 : value > 1 ? value : Math.E ** (((-value + 1) ** 0.04307 - 1) * -2);
    let denormalizeScore = (value) => value === 0 ? -INF : value > 1 ? value : 1 - Math.pow(Math.log(value) / -2 + 1, 1 / 0.04307);
    let GOOD_PART_SCORE = denormalizeScore(0.5);
    let isPrepared = (value) => typeof value === `object` && typeof value?._bitflags === `number`;
    function makeGetter(key) {
      if (typeof key === `function`) return key;
      let path = Array.isArray(key) ? key : typeof key === `string` && key.includes(`.`) ? key.split(`.`) : null;
      if (path === null) return null;
      return (obj) => {
        if (path !== key) {
          let direct = obj[key];
          if (direct !== void 0) return direct;
        }
        for (let i2 = 0; obj && i2 < path.length; i2++) obj = obj[path[i2]];
        return obj;
      };
    }
    function scoreCeiling(searchLen, targetLen) {
      let lengthPenalty = (targetLen - searchLen) / 2;
      let bonus = 1 + searchLen * searchLen;
      let score2 = -lengthPenalty - lengthPenalty / (bonus * bonus);
      return score2 + Math.min(4, -score2 / 2);
    }
    function bitCount(value) {
      value -= value >>> 1 & 1431655765;
      value = (value & 858993459) + (value >>> 2 & 858993459);
      return (value + (value >>> 4) & 252645135) * 16843009 >>> 24;
    }
    function lowerBound(values, start, end, value) {
      while (start < end) {
        let middle = start + end >> 1;
        if (values[middle] < value) start = middle + 1;
        else end = middle;
      }
      return start;
    }
    function nextBeginning(indexes, start, end, index, targetLen) {
      let next = lowerBound(indexes, start, end, index + 1);
      return next < end ? indexes[next] : targetLen;
    }
    function isBeginning(indexes, start, end, index) {
      let found = lowerBound(indexes, start, end, index);
      return found < end && indexes[found] === index;
    }
    function getLimit(options) {
      return (options?.limit ?? 10) || INF;
    }
    function scheduleTask(run) {
      let id;
      if (typeof requestIdleCallback === `function`) {
        id = requestIdleCallback(run, { timeout: 100 });
        return () => typeof cancelIdleCallback === `function` && cancelIdleCallback(id);
      }
      if (typeof setImmediate === `function`) {
        id = setImmediate(run);
        return () => typeof clearImmediate === `function` && clearImmediate(id);
      }
      id = setTimeout(run);
      return () => clearTimeout(id);
    }
    function createHeap() {
      let items = [];
      let length = 0;
      function down() {
        let index = 0;
        let item = items[0];
        for (let child = 1; child < length; child = 1 + index * 2) {
          let right = child + 1;
          index = right < length && items[right]._score < items[child]._score ? right : child;
          items[index - 1 >> 1] = items[index];
        }
        for (let parent = index - 1 >> 1; index > 0 && item._score < items[parent]._score; parent = (index = parent) - 1 >> 1) items[index] = items[parent];
        items[index] = item;
      }
      return { add(item) {
        let index = length++;
        for (let parent = index - 1 >> 1; index > 0 && item._score < items[parent]._score; parent = (index = parent) - 1 >> 1) items[index] = items[parent];
        items[index] = item;
      }, poll() {
        if (!length) return;
        let root = items[0];
        let last = items[--length];
        items[length] = void 0;
        if (length) {
          items[0] = last;
          down();
        }
        return root;
      }, peek() {
        return length ? items[0] : void 0;
      }, replaceTop(item) {
        items[0] = item;
        down();
      }, clear() {
        items.length = length = 0;
      } };
    }
    let INF = Infinity;
    let SPACE_BIT = 1 << 27;
    let noResults = [];
    noResults.total = 0;
    let targetCache = /* @__PURE__ */ new Map(), searchCache = /* @__PURE__ */ new Map();
    let simpleMatch = [], strictMatch = [];
    let seen = [], seenAt = [];
    let changes = [], partials = [], spaceScores = [];
    let partIndexes = [], winnerIndexes = [], winnerScores = [], winnerKeys = [];
    let keyTargets = [], keyResults = [];
    let candidateBitOffsets = [];
    let seenGeneration = 0;
    let remappings = {};
    let remapFrom = '\\"`\u2018\u2019\u201A\u201B\u201C\u201D\u201E\u201F\xAB\xBB\u2039\u203A\u2010\u2013\u2014\u2212\u2044\u2215\u2026\xF8\xD8\u0142\u0141\u0111\u0110\xF0\xD0\u0131\u0127\u0126\u0167\u0166';
    let remapTo = `/''''''''''''''----//.oOlLdDdDihHtT`;
    for (let i2 = 0; i2 < 35; i2++) remappings[remapFrom[i2]] = remapTo[i2];
    let customAsciiRemappings = false;
    let heap = createHeap();
    let noTarget = prepTarget(``);
    let prunedMatch = {};
    var fuzzysort_default = { single, go, highlight, score, remap, prepare, snapshot, cleanup };
    const FUZZY_PREFIX = 4;
    const FUZZY_SUBSTRING = 3;
    const FUZZY_SUBSEQUENCE = 2;
    const SUBSTRING = 1;
    const WORD_CHAR$1 = /[\p{L}\p{N}]/u;
    const UPPER = /\p{Lu}/u;
    const LOWER = /\p{Ll}/u;
    const UNSPACED = /[\p{scx=Han}\p{scx=Hira}\p{scx=Kana}\p{scx=Hang}]/u;
    function codePointAt(text, index) {
      return String.fromCodePoint(text.codePointAt(index));
    }
    function codePointBefore(text, index) {
      const low = text.charCodeAt(index - 1);
      return codePointAt(text, low >= 56320 && low <= 57343 && index >= 2 ? index - 2 : index - 1);
    }
    function wordStart(text, index) {
      if (index === 0) return true;
      const char = codePointAt(text, index);
      const previous = codePointBefore(text, index);
      return !WORD_CHAR$1.test(previous) || UNSPACED.test(char) || UPPER.test(char) && LOWER.test(previous);
    }
    const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;
    const DIACRITIC = /[\u0300-\u036f]/gu;
    const STROKED = { "\xF8": `o`, "\xD8": `O`, "\u0142": `l`, "\u0141": `L`, "\u0111": `d`, "\u0110": `D`, "\xF0": `d`, "\xD0": `D`, "\u0131": `i`, "\u0127": `h`, "\u0126": `H`, "\u0167": `t`, "\u0166": `T` };
    const STROKED_CHAR = /[øØłŁđĐðÐıħĦŧŦ]/gu;
    function strip(value) {
      if (PRINTABLE_ASCII.test(value)) return value;
      return value.normalize(`NFKD`).replace(DIACRITIC, ``).normalize(`NFKC`).replace(STROKED_CHAR, (char) => STROKED[char]);
    }
    function foldText(value) {
      return strip(value).toLowerCase();
    }
    function prepareKeys(keys, reuse, into) {
      return { fuzzy: (keys.fuzzy ?? []).flatMap((value) => {
        if (value === void 0 || value === ``) return [];
        let name = into.fuzzy.get(value) ?? reuse?.fuzzy.get(value);
        if (name === void 0) {
          const stripped = strip(value);
          name = { stripped, folded: stripped.toLowerCase(), starts: void 0, tails: /* @__PURE__ */ new Map() };
        }
        into.fuzzy.set(value, name);
        return [name];
      }), substring: (keys.substring ?? []).flatMap((value) => {
        if (value === void 0 || value === ``) return [];
        const folded = into.substring.get(value) ?? reuse?.substring.get(value) ?? foldText(value);
        into.substring.set(value, folded);
        return [folded];
      }) };
    }
    function build(items, keys, reuse) {
      const preparations = { fuzzy: /* @__PURE__ */ new Map(), substring: /* @__PURE__ */ new Map() };
      return { keys: items.map((item) => prepareKeys(keys(item), reuse, preparations)), preparations };
    }
    function inOrder(term, text) {
      let at2 = 0;
      for (const char of term) {
        at2 = text.indexOf(char, at2);
        if (at2 === -1) return false;
        at2 += char.length;
      }
      return true;
    }
    function fuzzyNameScore(term, name) {
      if (!inOrder(term.folded, name.folded)) return void 0;
      if (name.starts === void 0) {
        const starts = [];
        let index = 0;
        for (const char of name.stripped) {
          if (wordStart(name.stripped, index)) starts.push(index);
          index += char.length;
        }
        name.starts = starts;
      }
      const first = codePointAt(term.stripped, 0).toLowerCase();
      let best;
      for (const start of name.starts) {
        if (codePointAt(name.stripped, start).toLowerCase() !== first) continue;
        let tail = name.tails.get(start);
        if (tail === void 0) {
          tail = fuzzysort_default.prepare(name.stripped.slice(start));
          name.tails.set(start, tail);
        }
        const result = fuzzysort_default.single(term.stripped, tail);
        if (result !== null && wordStart(name.stripped, start + result.indexes[0])) best = best === void 0 ? result.score : Math.max(best, result.score);
      }
      return best;
    }
    function termScore(term, keys) {
      let best;
      const take = (score2) => {
        best = best === void 0 ? score2 : Math.max(best, score2);
      };
      for (const name of keys.fuzzy) {
        const at2 = name.folded.indexOf(term.folded);
        if (at2 === 0) take(FUZZY_PREFIX);
        else if (at2 > 0) take(FUZZY_SUBSTRING);
        else {
          const score2 = fuzzyNameScore(term, name);
          if (score2 !== void 0) take(FUZZY_SUBSEQUENCE + Math.min(score2, 0.99));
        }
      }
      for (const text of keys.substring) if (text.includes(term.folded)) take(SUBSTRING);
      return best;
    }
    var TextSearchIndex = class TextSearchIndex2 {
      #items;
      #keys;
      #preparations;
      constructor(items, keys) {
        const built = build(items, keys, void 0);
        this.#items = items;
        this.#keys = built.keys;
        this.#preparations = built.preparations;
      }
      update(items, keys) {
        const next = new TextSearchIndex2([], keys);
        const built = build(items, keys, this.#preparations);
        next.#items = items;
        next.#keys = built.keys;
        next.#preparations = built.preparations;
        return next;
      }
      search(query) {
        const terms = query.trim().split(/\s+/u).map((term) => ({ stripped: strip(term), folded: foldText(term) })).filter((term) => term.folded !== ``);
        if (terms.length === 0) return this.#items;
        const ranked = [];
        this.#keys.forEach((itemKeys, index) => {
          let score2 = 0;
          for (const term of terms) {
            const hit = termScore(term, itemKeys);
            if (hit === void 0) return;
            score2 += hit;
          }
          ranked.push({ index, score: score2 });
        });
        ranked.sort((left, right) => right.score - left.score || left.index - right.index);
        return ranked.map((entry) => this.#items[entry.index]);
      }
    };
    const SIMPLE_ESCAPES = { '"': `"`, "\\": `\\`, "/": `/`, b: `\b`, f: `\f`, n: `
`, r: `\r`, t: `	` };
    const CONTENT_ESCAPE = /[\\\u0000-\u001f]/u;
    function isWhitespace(c2) {
      return c2 === ` ` || c2 === `
` || c2 === `\r` || c2 === `	`;
    }
    function isHex(c2) {
      return c2 >= `0` && c2 <= `9` || c2 >= `a` && c2 <= `f` || c2 >= `A` && c2 <= `F`;
    }
    var PartialArguments = class PartialArguments2 {
      static EMPTY = PartialArguments2.fromObject({});
      static fromText(text) {
        const view = new PartialArguments2();
        view.append(text);
        view.sealed = true;
        return view;
      }
      static fromObject(value) {
        const view = new PartialArguments2();
        view.object = typeof value === `object` && value !== null && !Array.isArray(value) ? value : {};
        view.sealed = true;
        return view;
      }
      chunks = [];
      object;
      sealed = false;
      #ends = [];
      #size = 0;
      #consumed = 0;
      #mode = `root`;
      #escape = false;
      #keyStart = 0;
      #keyEscaped = false;
      #key = ``;
      #current = null;
      #nestedEnds = [];
      #nestedInString = false;
      #invalidAt;
      #invalidValue = false;
      #entries = /* @__PURE__ */ new Map();
      #order = [];
      #reads = /* @__PURE__ */ new Map();
      get isSealed() {
        return this.sealed;
      }
      get invalid() {
        this.scan();
        return this.#mode === `invalid` || this.#invalidValue;
      }
      append(fragment) {
        if (this.sealed) throw new Error(`PartialArguments: cannot append to a sealed view`);
        if (fragment.length === 0) return;
        this.chunks.push(fragment);
        this.#size += fragment.length;
        this.#ends.push(this.#size);
      }
      settle(text) {
        if (this.object !== void 0 || text.length !== this.#size) return PartialArguments2.fromText(text);
        let offset = 0;
        for (const chunk of this.chunks) {
          if (!text.startsWith(chunk, offset)) return PartialArguments2.fromText(text);
          offset += chunk.length;
        }
        this.chunks = text.length === 0 ? [] : [text];
        this.#ends = text.length === 0 ? [] : [text.length];
        this.sealed = true;
        return this;
      }
      refresh() {
        if (this.#reads.size === 0) return false;
        this.scan();
        let changed = false;
        let completions = false;
        for (const read of this.#reads.values()) {
          if (read.completion) {
            completions = true;
            continue;
          }
          changed = this.refreshRead(read) || changed;
        }
        if (completions) {
          for (const read of this.#reads.values()) if (read.completion) changed = this.refreshRead(read) || changed;
        }
        if (this.sealed) this.#reads.clear();
        return changed;
      }
      refreshRead(read) {
        const now = read.answer();
        if (Object.is(now, read.last)) return false;
        read.last = now;
        return true;
      }
      closed() {
        return this.remember(`closed`, ``, () => this.closedNow());
      }
      keys() {
        return this.remember(`keys`, ``, () => this.keysNow(), (keys) => keys.length);
      }
      has(key) {
        return this.remember(`has`, key, () => this.hasNow(key));
      }
      complete(key) {
        return this.remember(`complete`, key, () => this.completeNow(key));
      }
      stringLength(key, options) {
        const step = Math.max(1, Math.floor(options?.step ?? 1));
        const offset = options?.offset ?? 0;
        return this.remember(`length:${step}:${offset}`, key, () => this.lengthNow(key), (length) => length === void 0 ? void 0 : Math.ceil((length + offset) / step));
      }
      stringExceeds(key, maxLength) {
        const limit = Math.max(0, Math.floor(maxLength));
        return this.remember(`exceeds:${limit}`, key, () => (this.lengthNow(key, limit + 1) ?? 0) > limit);
      }
      text(key) {
        return this.remember(`text`, key, () => this.textNow(key));
      }
      textPrefix(key, maxLength) {
        const limit = Math.max(1, Math.floor(maxLength));
        return this.remember(`prefix:${limit}`, key, () => this.textPrefixNow(key, limit));
      }
      value(key) {
        return this.remember(`value`, key, () => this.valueNow(key));
      }
      remember(kind, key, read, comparison) {
        this.scan();
        const result = read();
        if (!this.sealed) {
          const id = `${kind}/${key}`;
          if (!this.#reads.has(id)) this.#reads.set(id, { completion: kind === `complete`, answer: comparison === void 0 ? read : () => comparison(read()), last: comparison === void 0 ? result : comparison(result) });
        }
        return result;
      }
      closedNow() {
        return this.sealed || this.#mode === `closed` || this.#mode === `invalid`;
      }
      keysNow() {
        return this.object === void 0 ? this.#order : Object.keys(this.object);
      }
      hasNow(key) {
        return this.object === void 0 ? this.#entries.has(key) : Object.hasOwn(this.object, key);
      }
      completeNow(key) {
        if (this.object !== void 0) return Object.hasOwn(this.object, key);
        const entry = this.#entries.get(key);
        return entry !== void 0 && entry.end >= 0 && (entry.kind === `string` ? entry.invalidAt === void 0 : !entry.invalid);
      }
      lengthNow(key, limit = Number.POSITIVE_INFINITY) {
        if (this.object !== void 0) {
          const field = Object.hasOwn(this.object, key) ? this.object[key] : void 0;
          return typeof field === `string` ? field.length : void 0;
        }
        const entry = this.#entries.get(key);
        if (entry?.kind !== `string`) return void 0;
        if (entry.text !== void 0 && entry.text.at === entry.end) return entry.text.length;
        const read = entry.length ??= { at: entry.start, length: 0, text: `` };
        this.readString(entry, read, limit, false);
        return read.length;
      }
      textNow(key) {
        if (this.object !== void 0) {
          const field = Object.hasOwn(this.object, key) ? this.object[key] : void 0;
          return typeof field === `string` ? field : void 0;
        }
        const entry = this.#entries.get(key);
        if (entry?.kind !== `string`) return void 0;
        if (entry.text === void 0 && entry.end >= 0 && entry.needsDecoding && entry.invalidAt === void 0) {
          let text;
          try {
            text = JSON.parse(`"${this.slice(entry.start, entry.end)}"`);
          } catch (_error) {
          }
          if (text !== void 0) entry.text = { at: entry.end, length: text.length, text };
        }
        const read = entry.text ??= { at: entry.start, length: 0, text: `` };
        this.readString(entry, read, Number.POSITIVE_INFINITY, true);
        return read.text;
      }
      textPrefixNow(key, maxLength) {
        if (this.object !== void 0) {
          const field = Object.hasOwn(this.object, key) ? this.object[key] : void 0;
          return typeof field === `string` ? field.slice(0, maxLength) : void 0;
        }
        const entry = this.#entries.get(key);
        if (entry?.kind !== `string`) return void 0;
        const prefixes = entry.prefixes ??= /* @__PURE__ */ new Map();
        let read = prefixes.get(maxLength);
        if (read === void 0) {
          read = { at: entry.start, length: 0, text: `` };
          prefixes.set(maxLength, read);
        }
        this.readString(entry, read, maxLength, true);
        return read.text;
      }
      valueNow(key) {
        if (this.object !== void 0) {
          if (!Object.hasOwn(this.object, key)) return void 0;
          const field = this.object[key];
          return typeof field === `string` ? void 0 : field;
        }
        const entry = this.#entries.get(key);
        if (entry?.kind !== `value` || entry.end < 0 || entry.invalid) return void 0;
        if (entry.parsed === void 0) try {
          entry.parsed = JSON.parse(this.slice(entry.start, entry.end));
        } catch (_error) {
          entry.invalid = true;
          this.#invalidValue = true;
        }
        return entry.parsed;
      }
      chunkAt(at2) {
        let low = 0;
        let high = this.#ends.length;
        while (low < high) {
          const mid = low + high >>> 1;
          if (this.#ends[mid] <= at2) low = mid + 1;
          else high = mid;
        }
        return low;
      }
      slice(start, end) {
        if (start >= end) return ``;
        const first = this.chunkAt(start);
        const last = this.chunkAt(end - 1);
        const base = first === 0 ? 0 : this.#ends[first - 1];
        if (first === last) return this.chunks[first].slice(start - base, end - base);
        const parts = [this.chunks[first].slice(start - base)];
        for (let i2 = first + 1; i2 < last; i2++) parts.push(this.chunks[i2]);
        parts.push(this.chunks[last].slice(0, end - this.#ends[last - 1]));
        return parts.join(``);
      }
      readString(entry, read, limit, materialize2) {
        const end = Math.min(entry.end < 0 ? this.#consumed : entry.end, entry.invalidAt ?? Number.POSITIVE_INFINITY, this.#invalidAt ?? Number.POSITIVE_INFINITY);
        if (!entry.needsDecoding) {
          const length = Math.min(end - read.at, limit - read.length);
          if (length <= 0) return;
          if (materialize2) read.text += this.slice(read.at, read.at + length);
          read.at += length;
          read.length += length;
          return;
        }
        let chunkIndex = this.chunkAt(read.at);
        while (read.at < end && read.length < limit) {
          const base = chunkIndex === 0 ? 0 : this.#ends[chunkIndex - 1];
          const chunk = this.chunks[chunkIndex];
          const remaining = chunk.slice(read.at - base, Math.min(chunk.length, end - base));
          const boundary = remaining.search(CONTENT_ESCAPE);
          const length = Math.min(boundary < 0 ? remaining.length : boundary, limit - read.length);
          if (length > 0) {
            if (materialize2) read.text += remaining.slice(0, length);
            read.at += length;
            read.length += length;
            if (read.at === base + chunk.length) chunkIndex++;
            continue;
          }
          const type = remaining.length > 1 ? remaining[1] : read.at + 1 < end ? this.chunks[chunkIndex + 1][0] : void 0;
          let decoded;
          let width = 2;
          if (remaining[0] === `\\` && type === void 0 && entry.end < 0) return;
          if (remaining[0] === `\\` && type === `u`) {
            const hex = this.slice(read.at + 2, Math.min(end, read.at + 6));
            let valid = true;
            for (let i2 = 0; i2 < hex.length; i2++) if (!isHex(hex[i2])) valid = false;
            if (valid) {
              if (hex.length < 4 && entry.end < 0) return;
              if (hex.length === 4) decoded = String.fromCharCode(Number.parseInt(hex, 16));
            }
            width = 6;
          } else if (remaining[0] === `\\` && type !== void 0) decoded = SIMPLE_ESCAPES[type];
          if (decoded === void 0) {
            entry.invalidAt = read.at;
            this.#invalidValue = true;
            return;
          }
          if (materialize2) read.text += decoded;
          read.length++;
          read.at += width;
          while (chunkIndex < this.chunks.length && read.at >= this.#ends[chunkIndex]) chunkIndex++;
        }
      }
      scan() {
        if (this.object !== void 0 || this.#consumed === this.#size) return;
        for (let i2 = this.chunkAt(this.#consumed); i2 < this.chunks.length && this.#invalidAt === void 0; i2++) {
          const pending = this.chunks[i2];
          const base = i2 === 0 ? 0 : this.#ends[i2 - 1];
          for (let index = this.#consumed - base; index < pending.length && this.#mode !== `invalid`; index++) {
            if (this.#mode === `string` || this.#mode === `nested` && this.#nestedInString) {
              const end = this.stringBoundary(pending, index);
              this.#consumed += end - index;
              index = end;
              if (index === pending.length) break;
            }
            this.step(pending[index], this.#consumed);
            this.#consumed++;
          }
        }
      }
      stringBoundary(fragment, start) {
        let at2 = start;
        while (true) {
          const quote = fragment.indexOf(`"`, at2);
          const end = quote < 0 ? fragment.length : quote;
          if (this.#mode === `string`) {
            const entry = this.#current;
            if (!entry.needsDecoding && CONTENT_ESCAPE.test(fragment.slice(at2, end))) entry.needsDecoding = true;
          }
          let slashStart = end;
          while (slashStart > at2 && fragment[slashStart - 1] === `\\`) slashStart--;
          const escaped = (end - slashStart) % 2 === 1 !== (slashStart === at2 && this.#escape);
          this.#escape = quote < 0 && escaped;
          if (quote < 0 || !escaped) return end;
          at2 = quote + 1;
        }
      }
      step(c2, at2) {
        switch (this.#mode) {
          case `root`:
            if (isWhitespace(c2)) return;
            if (c2 === `{`) {
              this.#mode = `key-or-end`;
              return;
            }
            this.fail();
            return;
          case `key-or-end`:
            if (isWhitespace(c2)) return;
            if (c2 === `}`) {
              this.#mode = `closed`;
              return;
            }
            if (c2 === `"`) {
              this.beginKey(at2);
              return;
            }
            this.fail();
            return;
          case `key-only`:
            if (isWhitespace(c2)) return;
            if (c2 === `"`) {
              this.beginKey(at2);
              return;
            }
            this.fail();
            return;
          case `key`:
            this.stepKey(c2, at2);
            return;
          case `colon`:
            if (isWhitespace(c2)) return;
            if (c2 === `:`) {
              this.#mode = `value`;
              return;
            }
            this.fail();
            return;
          case `value`:
            this.beginValue(c2, at2);
            return;
          case `string`: {
            const entry = this.#current;
            entry.end = at2;
            this.#current = null;
            this.#mode = `comma-or-end`;
            return;
          }
          case `scalar`:
            this.stepScalar(c2, at2);
            return;
          case `nested`:
            this.stepNested(c2, at2);
            return;
          case `comma-or-end`:
            if (isWhitespace(c2)) return;
            if (c2 === `,`) {
              this.#mode = `key-only`;
              return;
            }
            if (c2 === `}`) {
              this.#mode = `closed`;
              return;
            }
            this.fail();
            return;
          case `closed`:
            if (isWhitespace(c2)) return;
            this.fail();
            return;
          case `invalid`:
            return;
          default:
            assertNever$1(this.#mode);
        }
      }
      fail() {
        this.#invalidAt = this.#consumed;
        this.#mode = `invalid`;
        this.#current = null;
      }
      beginKey(at2) {
        this.#mode = `key`;
        this.#keyStart = at2 + 1;
        this.#keyEscaped = false;
        this.#escape = false;
      }
      stepKey(c2, at2) {
        if (c2 < ` `) {
          this.fail();
          return;
        }
        if (this.#escape) {
          this.#escape = false;
          return;
        }
        if (c2 === `\\`) {
          this.#escape = true;
          this.#keyEscaped = true;
          return;
        }
        if (c2 !== `"`) return;
        const raw = this.slice(this.#keyStart, at2);
        if (this.#keyEscaped) try {
          this.#key = JSON.parse(`"${raw}"`);
        } catch (_error) {
          this.fail();
          return;
        }
        else this.#key = raw;
        this.#mode = `colon`;
      }
      open(entry) {
        if (!this.#entries.has(this.#key)) this.#order.push(this.#key);
        this.#entries.set(this.#key, entry);
        this.#current = entry;
      }
      beginValue(c2, at2) {
        if (isWhitespace(c2)) return;
        if (c2 === `"`) {
          this.open({ kind: `string`, start: at2 + 1, end: -1, needsDecoding: false, invalidAt: void 0, length: void 0, text: void 0, prefixes: void 0 });
          this.#escape = false;
          this.#mode = `string`;
          return;
        }
        if (c2 === `}` || c2 === `,` || c2 === `:` || c2 === `]`) {
          this.fail();
          return;
        }
        this.open({ kind: `value`, start: at2, end: -1, parsed: void 0, invalid: false });
        if (c2 === `{` || c2 === `[`) {
          this.#mode = `nested`;
          this.#nestedEnds = [c2 === `{` ? `}` : `]`];
          this.#nestedInString = false;
          this.#escape = false;
          return;
        }
        this.#mode = `scalar`;
      }
      stepScalar(c2, at2) {
        if (c2 !== `,` && c2 !== `}` && !isWhitespace(c2)) return;
        this.closeValue(at2);
        this.#mode = c2 === `,` ? `key-only` : c2 === `}` ? `closed` : `comma-or-end`;
      }
      stepNested(c2, at2) {
        if (this.#nestedInString) {
          this.#nestedInString = false;
          return;
        }
        if (c2 === `"`) {
          this.#nestedInString = true;
          return;
        }
        if (c2 === `{` || c2 === `[`) {
          this.#nestedEnds.push(c2 === `{` ? `}` : `]`);
          return;
        }
        if (c2 === `}` || c2 === `]`) {
          if (this.#nestedEnds.pop() !== c2) {
            this.fail();
            return;
          }
          if (this.#nestedEnds.length === 0) {
            this.closeValue(at2 + 1);
            this.#mode = `comma-or-end`;
          }
        }
      }
      closeValue(end) {
        const entry = this.#current;
        entry.end = end;
        this.#current = null;
      }
    };
    function assertNever$1(value, context) {
      const rendered = JSON.stringify(value) ?? String(value);
      throw new Error(`unreachable variant${context ? ` in ${context}` : ``}: ${rendered}`);
    }
    const UNGROUPED_KEY = ``;
    function owningGroupKey(workspaces, sessionId) {
      return workspaces.find((workspace) => workspace.sessionIds.includes(sessionId))?.workspaceId ?? ``;
    }
    function currentRowSessionId(list) {
      let session = Object.values(list.byId).find((row) => (row.retainedBy.mainView ?? 0) > 0);
      const seen2 = /* @__PURE__ */ new Set();
      while ((session?.origin === `subagent` || session?.origin === `side`) && session.parentId !== void 0 && !seen2.has(session.id)) {
        seen2.add(session.id);
        const parent = list.byId[session.parentId];
        if (parent === void 0) break;
        session = parent;
      }
      return session?.id;
    }
    function workspaceLabel(cwd) {
      if (cwd === void 0 || cwd === ``) return ``;
      const base = workspaceTitleOf(cwd);
      return base !== `` ? base : cwd;
    }
    function orderByRecency(sessionIds, summaries) {
      return sessionIds.flatMap((id) => {
        const summary = summaries[id];
        if (summary === void 0) return [];
        return [{ id, rank: summary.updatedAt }];
      }).sort((a2, b2) => {
        if (a2.rank !== b2.rank) return b2.rank - a2.rank;
        return a2.id < b2.id ? -1 : 1;
      }).map((member) => member.id);
    }
    function reconcileManualOrder(memberIds, savedOrder, summaries, rowState) {
      const members = new Map(memberIds.map((id) => [id, id]));
      const included = /* @__PURE__ */ new Set();
      const ordered = [];
      for (const key of savedOrder ?? []) {
        const id = members.get(key);
        if (id === void 0 || included.has(key)) continue;
        ordered.push(id);
        included.add(key);
      }
      const archived = new Set(rowState?.archivedSessionIds);
      const pins = [];
      for (const sessionId of rowState?.pinnedSessionIds ?? []) {
        const id = members.get(sessionId);
        if (id === void 0 || included.has(id) || archived.has(id) || summaries[id] === void 0) continue;
        pins.push(id);
        included.add(id);
      }
      const ordinary = [];
      const archives = [];
      for (const id of orderByRecency([...members.values()].filter((id2) => !included.has(id2)), summaries)) if (archived.has(id)) archives.push(id);
      else ordinary.push(id);
      return [...pins, ...ordered, ...ordinary, ...archives];
    }
    function pinCurrentBlank(order, currentBlank) {
      if (currentBlank === void 0) return [...order];
      return [currentBlank, ...order.filter((id) => id !== currentBlank)];
    }
    function sessionVisible(session, current, archived, archivedFilter) {
      if (session.origin === `subagent` || session.origin === `side`) return false;
      if (session.blank && session.id !== current) return false;
      switch (archivedFilter) {
        case `default`:
          return !archived.has(session.id);
        case `show`:
          return true;
        case `only`:
          return archived.has(session.id);
        default:
          return assertNever$1(archivedFilter);
      }
    }
    function sectionMembers(members, pinned, archived) {
      const placeholders = [];
      const leading = [];
      const rest = [];
      for (const member of members) if (member.blank) placeholders.push(member);
      else if (!archived.has(member.id) && pinned.has(member.id)) leading.push(member);
      else rest.push(member);
      return [...placeholders, ...leading, ...rest];
    }
    function sessionTitle(session) {
      return session.blank ? `` : session.title?.trim() ?? ``;
    }
    function buildGroup(key, workspaceId, cwd, createdAt, label, members) {
      return { key, workspaceId, cwd, createdAt, label, sessions: [...members] };
    }
    function orderedUngrouped(members, stored, summaries) {
      const byId = new Map(members.map((session) => [session.id, session]));
      return (stored === void 0 ? orderByRecency(members.map((session) => session.id), summaries) : reconcileManualOrder(members.map((session) => session.id), stored, summaries)).flatMap((id) => {
        const session = byId.get(id);
        return session === void 0 ? [] : [session];
      });
    }
    function groupByWorkspace(list, workspaces, archived, archivedFilter, ungroupedOrder) {
      const current = currentRowSessionId(list);
      const groups = [];
      const accounted = /* @__PURE__ */ new Set();
      for (const workspace of workspaces) {
        const members = [];
        for (const id of workspace.sessionIds) {
          const summary = list.byId[id];
          if (summary === void 0) continue;
          accounted.add(id);
          if (!sessionVisible(summary, current, archived, archivedFilter)) continue;
          members.push(summary);
        }
        if (archivedFilter === `only` && members.length === 0) continue;
        groups.push(buildGroup(workspace.workspaceId, workspace.workspaceId, workspace.path, Date.parse(workspace.createdAt), workspace.title, members));
      }
      const stray = list.ids.map((id) => list.byId[id]).filter((s2) => s2 !== void 0 && !accounted.has(s2.id) && sessionVisible(s2, current, archived, archivedFilter));
      if (stray.length > 0) groups.push(buildGroup(``, void 0, void 0, void 0, ``, orderedUngrouped(stray, ungroupedOrder, list.byId)));
      return groups;
    }
    function visiblePendingKind(kind) {
      switch (kind) {
        case `approval`:
        case `plan-review`:
        case `question`:
          return kind;
        default:
          return;
      }
    }
    function runningChildCount(list, parentId, statuses) {
      return list.projectionsBySession[parentId]?.values.subagentCatalog?.reduce((count, child) => count + ((statuses.get(child.id)?.running ?? list.byId[child.id]?.running) === true ? 1 : 0), 0) ?? 0;
    }
    function sessionNode(s2, list, statuses, pinned, archived) {
      const status = statuses.get(s2.id);
      const pendingInteraction = visiblePendingKind(status?.pendingInteraction?.kind);
      const root = listedWorkingDirectory(list, s2.id);
      return { id: s2.id, title: sessionTitle(s2), blank: s2.blank, running: status?.running ?? s2.running, runningSubagentCount: runningChildCount(list, s2.id, statuses), completed: status?.completionUnread === true, failed: status?.completionFailed === true, pinned: !archived.has(s2.id) && pinned.has(s2.id), archived: archived.has(s2.id), updatedAt: s2.updatedAt, ...root === void 0 || root === `` ? {} : { cwd: root }, ...pendingInteraction === void 0 ? {} : { pendingInteraction } };
    }
    function mainSessionId(list) {
      return Object.values(list.byId).find((row) => row.retainedBy.mainView > 0)?.id;
    }
    function isTaskChild(id) {
      return /^suggest-child-[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/.test(id);
    }
    function workspaceRootSessionId(list, id) {
      const seen2 = /* @__PURE__ */ new Set();
      while (id !== void 0 && !seen2.has(id)) {
        const row = list.byId[id];
        if (row === void 0) return void 0;
        if (row.origin !== `subagent`) return id;
        seen2.add(id);
        id = row.parentId;
      }
    }
    function owningSessionGroup(list, workspaces, id, childSessions) {
      if (!childSessions) return id === void 0 ? void 0 : owningGroupKey(workspaces, id);
      const root = workspaceRootSessionId(list, id);
      return root === void 0 ? void 0 : owningGroupKey(workspaces, root);
    }
    function deriveGroups(list, workspaces, rowState, statuses, view, childSessions) {
      const archived = new Set(rowState.archivedSessionIds);
      const pinned = new Set(rowState.pinnedSessionIds);
      const expandedGroups = new Set(view.expandedGroups);
      const currentGroup = owningSessionGroup(list, workspaces, mainSessionId(list), childSessions);
      const subagentChildren = /* @__PURE__ */ new Map();
      if (childSessions && rowState.archivedFilter !== `only`) for (const summary of Object.values(list.byId)) {
        if (summary.origin !== `subagent` || summary.parentId === void 0 || archived.has(summary.id)) continue;
        const siblings = subagentChildren.get(summary.parentId);
        if (siblings === void 0) subagentChildren.set(summary.parentId, [summary]);
        else siblings.push(summary);
      }
      const groups = [];
      for (const g2 of groupByWorkspace(list, workspaces, archived, rowState.archivedFilter, view.ungroupedOrder)) {
        const expanded = expandedGroups.has(g2.key);
        const members = new Set(g2.sessions.map((row) => row.id));
        const taskChildren = /* @__PURE__ */ new Map();
        const nested = /* @__PURE__ */ new Set();
        if (childSessions) for (const summary of g2.sessions) {
          const parent = summary.parentId;
          if (!isTaskChild(summary.id) || parent === void 0 || parent === summary.id || archived.has(summary.id) || archived.has(parent) || pinned.has(summary.id)) continue;
          if (!members.has(parent)) {
            const root = workspaceRootSessionId(list, parent);
            if (root === void 0 || !members.has(root) || archived.has(root)) continue;
          }
          nested.add(summary.id);
          const siblings = taskChildren.get(parent);
          if (siblings === void 0) taskChildren.set(parent, [summary]);
          else siblings.push(summary);
        }
        const groupedNode = (summary, depth) => {
          const row = sessionNode(summary, list, statuses, pinned, archived);
          const children = row.archived ? [] : [...subagentChildren.get(row.id) ?? [], ...taskChildren.get(row.id) ?? []];
          const agent = summary.origin === `subagent`;
          return { ...row, ...depth === 0 ? {} : { subagentDepth: depth, ...agent ? { title: summary.title?.trim() || summary.displayTitle.trim(), blank: false, pinned: false } : { taskChild: true } }, ...children.length === 0 ? {} : { subagents: children.map((child) => groupedNode(child, depth + 1)) } };
        };
        const roots = sectionMembers(g2.sessions.filter((row) => !nested.has(row.id)), pinned, archived);
        groups.push({ key: g2.key, workspaceId: g2.workspaceId, cwd: g2.cwd, createdAt: g2.createdAt, label: g2.label, sessionCount: roots.length, expanded, containsCurrent: g2.key === currentGroup, sessions: expanded ? roots.map((summary) => groupedNode(summary, 0)) : [] });
      }
      return groups;
    }
    function sessionMemberIds(list) {
      return visibleSessionIds(list, [], `show`);
    }
    function visibleSessionIds(list, archivedSessionIds, archivedFilter) {
      const archived = new Set(archivedSessionIds);
      const current = currentRowSessionId(list);
      return list.ids.filter((id) => {
        const s2 = list.byId[id];
        return s2 !== void 0 && sessionVisible(s2, current, archived, archivedFilter);
      });
    }
    function deriveFlat(list, sessionIds, rowState, statuses) {
      const archived = new Set(rowState.archivedSessionIds);
      const pinned = new Set(rowState.pinnedSessionIds);
      const current = currentRowSessionId(list);
      return sectionMembers(sessionIds.flatMap((id) => {
        const session = list.byId[id];
        return session !== void 0 && sessionVisible(session, current, archived, rowState.archivedFilter) ? [session] : [];
      }), pinned, archived).map((session) => sessionNode(session, list, statuses, pinned, archived));
    }
    function workspaceLabels(workspaces) {
      const workspaceBySession = /* @__PURE__ */ new Map();
      for (const workspace of workspaces) for (const sessionId of workspace.sessionIds) if (!workspaceBySession.has(sessionId)) workspaceBySession.set(sessionId, workspace.title);
      return (summary) => workspaceBySession.get(summary.id) ?? workspaceLabel(summary.cwd);
    }
    function sessionSearchIndex(list, workspaces, archivedSessionIds, archivedFilter, previous) {
      const archived = new Set(archivedSessionIds);
      const current = currentRowSessionId(list);
      const labelOf = workspaceLabels(workspaces);
      const visible = list.ids.filter((id) => {
        const summary = list.byId[id];
        return summary !== void 0 && !summary.blank && sessionVisible(summary, current, archived, archivedFilter);
      });
      const sessions = orderByRecency(visible, list.byId).map((id) => list.byId[id]);
      const keys = (summary) => ({ fuzzy: [sessionTitle(summary), labelOf(summary)], substring: [summary.id] });
      return { list, text: previous === void 0 ? new TextSearchIndex(sessions, keys) : previous.text.update(sessions, keys), labelOf, visible: new Set(visible), archived };
    }
    const WORD_CHAR = /[\p{L}\p{N}\p{M}_]/u;
    const NO_SESSIONS = /* @__PURE__ */ new Set();
    const PHRASE_GAP = 3;
    function wordAt(text, index) {
      return index >= 0 && index < text.length && WORD_CHAR.test(text[index]);
    }
    function wholeWord(key, term) {
      for (let at2 = key.indexOf(term); at2 !== -1; at2 = key.indexOf(term, at2 + 1)) {
        const opens = !wordAt(term, 0) || !wordAt(key, at2 - 1);
        const closes = !wordAt(term, term.length - 1) || !wordAt(key, at2 + term.length);
        if (opens && closes) return true;
      }
      return false;
    }
    function phrase(key, terms) {
      const [first, ...rest] = terms;
      for (let at2 = key.indexOf(first); at2 !== -1; at2 = key.indexOf(first, at2 + 1)) {
        let end = at2 + first.length;
        if (rest.every((term) => {
          for (let gap = 0; gap <= 3; gap += 1) {
            if (gap > 0 && wordAt(key, end + gap - 1)) return false;
            if (key.startsWith(term, end + gap)) {
              end += gap + term.length;
              return true;
            }
          }
          return false;
        })) return true;
      }
      return false;
    }
    function matchSessionMetadata(index, query) {
      const phrases = [];
      const words = [];
      const partial = [];
      const fuzzy = [];
      const trimmed = query.trim();
      if (!trimmed) return void 0;
      const terms = trimmed.split(/\s+/u).map(foldText).filter((term) => term !== ``);
      for (const summary of index.text.search(trimmed)) {
        const keys = [sessionTitle(summary), index.labelOf(summary), summary.id].map(foldText);
        if (terms.length === 0 || !terms.every((term) => keys.some((key) => key.includes(term)))) fuzzy.push(summary);
        else if (terms.length > 1 && keys.some((key) => phrase(key, terms))) phrases.push(summary);
        else if (terms.every((term) => keys.some((key) => wholeWord(key, term)))) words.push(summary);
        else partial.push(summary);
      }
      return { index, literal: [...phrases, ...words], partial, fuzzy };
    }
    function deriveSearchResults(local, statuses, content, limit) {
      if (!local) return { items: [], hasMore: false };
      const { list, labelOf, archived, visible } = local.index;
      const ordered = /* @__PURE__ */ new Map();
      for (const summary of local.literal) {
        ordered.set(summary.id, summary);
        if (ordered.size > limit) break;
      }
      const contentBySession = /* @__PURE__ */ new Map();
      for (const item of content.items) {
        if (!visible.has(item.sessionId) || contentBySession.has(item.sessionId)) continue;
        contentBySession.set(item.sessionId, item);
        if (ordered.size <= limit) ordered.set(item.sessionId, list.byId[item.sessionId]);
      }
      for (const summary of [...local.partial, ...local.fuzzy]) {
        if (ordered.size > limit) break;
        ordered.set(summary.id, summary);
      }
      return { items: [...ordered.values()].slice(0, limit).map((summary) => {
        const match = contentBySession.get(summary.id);
        const node = sessionNode(summary, list, statuses, NO_SESSIONS, archived);
        return { ...node, title: node.title || (match?.title?.trim() ?? ``), workspace: labelOf(summary), ...match === void 0 ? {} : { field: match.field, snippet: match.snippet, highlights: match.highlights } };
      }), hasMore: content.hasMore || ordered.size > limit };
    }
    function folderPath(path) {
      return (/^[A-Za-z]:[/\\]/.test(path) || path.startsWith(`\\\\`) ? path.replaceAll(`\\`, `/`) : path).replace(/\/+$/, ``);
    }
    function owningParentFolder(path, parents) {
      const child = folderPath(path);
      let owner;
      let length = -1;
      for (const parent of parents) {
        const root = folderPath(parent);
        if (root.length > length && child !== root && child.startsWith(`${root}/`)) {
          owner = parent;
          length = root.length;
        }
      }
      return owner;
    }
    const FLAT_SESSION_ORDER_KEY = `__flat_session_order__`;
    function copySessionOrders(orders) {
      return Object.fromEntries(Object.entries(orders).map(([key, order]) => [key, [...order]]));
    }
    function createWorkspaceViewStore() {
      return (0, _deepseek_ai_dsh_client_store.defineStore)({ init: () => ({ groupBy: `workspace`, orderBy: `updated`, groupExpansion: {}, sessionOrderByAccount: {}, archivedFilter: `default` }), persist: `dsh.workspace.view.v5`, actions: { setGroupBy: (d2, mode) => {
        d2.groupBy = mode;
      }, setOrderBy: (d2, mode, initialOrders) => {
        if (mode === d2.orderBy) return;
        d2.sessionOrderByAccount = mode === `manual` ? copySessionOrders(initialOrders) : {};
        d2.orderBy = mode;
      }, setGroupExpanded: (d2, key, expanded) => {
        d2.groupExpansion[key] = expanded;
      }, retainAccountKeys: (d2, workspaceKeys) => {
        const retained = new Set(workspaceKeys);
        d2.groupExpansion = Object.fromEntries(Object.entries(d2.groupExpansion).filter(([key]) => retained.has(key)));
        d2.sessionOrderByAccount = Object.fromEntries(Object.entries(d2.sessionOrderByAccount).filter(([key]) => retained.has(key)));
        delete d2.sessionUpdatedAtByAccount;
      }, syncSessionOrders: (d2, orders) => {
        if (d2.orderBy !== `manual`) return;
        Object.assign(d2.sessionOrderByAccount, copySessionOrders(orders));
      }, setSessionOrder: (d2, accountKey, order, initialOrders) => {
        if (d2.orderBy === `updated`) d2.sessionOrderByAccount = copySessionOrders(initialOrders);
        else Object.assign(d2.sessionOrderByAccount, copySessionOrders(initialOrders));
        d2.orderBy = `manual`;
        d2.sessionOrderByAccount[accountKey] = [...order];
      }, pinSessionOrder: (d2, sessionId, accountKeys, source) => {
        const selected = new Set(accountKeys);
        d2.sessionOrderByAccount = Object.fromEntries(Object.entries(source.members).map(([key, members]) => {
          const order = reconcileManualOrder(members, d2.sessionOrderByAccount[key], source.summaries, source.rowState);
          return [key, selected.has(key) ? [sessionId, ...order.filter((id) => id !== sessionId)] : order];
        }));
      }, placeForkOrder: (d2, childId, sourceId, accountKeys, source) => {
        if (d2.orderBy !== `manual`) return;
        const selected = new Set(accountKeys);
        for (const [key, members] of Object.entries(source.members)) {
          if (!selected.has(key) || d2.sessionOrderByAccount[key]?.includes(childId)) continue;
          const order = reconcileManualOrder(members, d2.sessionOrderByAccount[key], source.summaries, source.rowState).filter((id) => id !== childId);
          const at2 = order.indexOf(sourceId);
          if (at2 === -1) continue;
          d2.sessionOrderByAccount[key] = [...order.slice(0, at2), childId, ...order.slice(at2)];
        }
      }, setArchivedFilter: (d2, filter) => {
        d2.archivedFilter = filter;
      } } });
    }
    function pinOrderSource(workspaces, list, rowState) {
      const accounted = new Set(workspaces.flatMap((workspace) => workspace.sessionIds));
      return { members: Object.fromEntries([...workspaces.map((workspace) => [workspace.workspaceId, workspace.sessionIds]), [``, list.ids.filter((id) => list.byId[id] !== void 0 && !accounted.has(id))], [FLAT_SESSION_ORDER_KEY, sessionMemberIds(list)]]), summaries: list.byId, rowState };
    }
    function pinOrderAccounts(workspaces, sessionId) {
      return [owningGroupKey(workspaces, sessionId), FLAT_SESSION_ORDER_KEY];
    }
    var RecentSessionViews = class {
      sessions;
      workspaces;
      status;
      limit;
      order = [];
      current;
      held = /* @__PURE__ */ new Map();
      syncing = false;
      requests = 0;
      constructor(sessions, workspaces, status, limit) {
        this.sessions = sessions;
        this.workspaces = workspaces;
        this.status = status;
        this.limit = limit;
      }
      show(sessionId) {
        const previous = this.current;
        if (previous !== void 0 && previous !== sessionId) this.order = [previous, ...this.order.filter((id) => id !== previous)];
        if (sessionId !== void 0) this.order = this.order.filter((id) => id !== sessionId);
        this.current = sessionId;
        this.sync();
      }
      start() {
        const sync = () => {
          this.sync();
        };
        const stops = [this.sessions.list.subscribe(sync), this.workspaces.list.subscribe(sync), this.status.subscribe(sync), this.limit.subscribe(sync)];
        return () => {
          for (const stop of stops) stop();
          this.order = [];
          this.current = void 0;
          this.sync();
        };
      }
      sync() {
        this.requests++;
        if (this.syncing) return;
        this.syncing = true;
        try {
          let handled;
          do {
            handled = this.requests;
            this.order = this.selected();
            const wanted = new Set(this.order);
            for (const sessionId of this.order) if (!this.held.has(sessionId)) this.acquire(sessionId);
            for (const [sessionId, reference] of [...this.held]) {
              if (wanted.has(sessionId)) continue;
              this.held.delete(sessionId);
              reference.release();
            }
          } while (this.requests !== handled);
        } finally {
          this.syncing = false;
        }
      }
      selected() {
        const { byId } = this.sessions.list.getSnapshot();
        const workspaces = this.workspaces.list.getSnapshot();
        const status = this.status.getSnapshot();
        const eligible = this.order.filter((id) => id !== this.current && isEligible(id, byId, workspaces));
        const counted = eligible.filter((id) => !needsAttention(id, byId, status) && (byId[id]?.retainedBy.mainView ?? 0) === 0);
        const countedIds = new Set(counted);
        const pinned = new Set(workspaces.pinnedSessionIds);
        const kept = new Set([...counted.filter((id) => pinned.has(id)), ...counted.filter((id) => !pinned.has(id))].slice(0, this.limit.getSnapshot() ?? Number.POSITIVE_INFINITY));
        return eligible.filter((id) => kept.has(id) || !countedIds.has(id));
      }
      acquire(sessionId) {
        const target = this.sessions.subagentAddress(sessionId) ?? sessionId;
        try {
          this.held.set(sessionId, this.sessions.retain(target, { source: `recentViews` }));
        } catch (error) {
          console.warn(`recent Session view retention failed:`, error);
          this.order = this.order.filter((id) => id !== sessionId);
          this.requests++;
        }
      }
    };
    function isEligible(sessionId, byId, workspaces) {
      const row = byId[sessionId];
      return row !== void 0 && !row.blank && !workspaces.archivedSessionIds.includes(sessionId);
    }
    function needsAttention(sessionId, byId, status) {
      const current = status.get(sessionId);
      return byId[sessionId]?.running === true || current?.running === true || current?.pendingInteraction !== void 0 || current?.completionUnread === true;
    }
    var DirectoryBrowseError = class extends Error {
      rpcError;
      name = `DirectoryBrowseError`;
      constructor(rpcError) {
        super(`directory browse failed: ${rpcError.code}: ${rpcError.message}`);
        this.rpcError = rpcError;
      }
    };
    var UiWorkspaceService = class extends _deepseek_ai_cordis.Service {
      directoryPicker;
      workspaces;
      sessions;
      view;
      notify;
      openEditProject;
      connecting = /* @__PURE__ */ new Map();
      lifetime = new AbortController();
      selection = (0, _deepseek_ai_dsh_client_store.createSnapshotStore)({}, { persist: { name: `dsh.sessions.current` } });
      mainReference;
      recentViews;
      restorationNavigation;
      constructor(ctx, directoryPicker, workspaces, sessions, view, notify, recentViewLimit, openEditProject) {
        super(ctx, `uiWorkspace`);
        this.directoryPicker = directoryPicker;
        this.workspaces = workspaces;
        this.sessions = sessions;
        this.view = view;
        this.notify = notify;
        this.openEditProject = openEditProject;
        this.recentViews = new RecentSessionViews(sessions, workspaces, ctx.uiSession.sessionStatus, recentViewLimit);
        ctx.effect(() => {
          const stop = this.watchNavigation();
          const stopRecentViews = this.recentViews.start();
          return () => {
            stop();
            this.lifetime.abort();
            const reference = this.mainReference;
            this.mainReference = void 0;
            reference?.release();
            stopRecentViews();
          };
        }, `ui-workspace: Workspace navigation policy`);
      }
      connectWorkspace(workspaceId, options = {}) {
        return this.connectBlank(workspaceId, options);
      }
      editProject(workspaceId) {
        this.openEditProject(workspaceId);
      }
      realignBlank(workspaceId) {
        const current = this.mainReference?.sessionId;
        const summary = current === void 0 ? void 0 : this.sessions.list.getSnapshot().byId[current];
        const workspace = this.workspaces.list.getSnapshot().items.find((item) => item.workspaceId === workspaceId);
        if (summary === void 0 || !summary.blank || workspace?.sessionIds.includes(summary.id) !== true) return;
        if (summary.cwd === this.mainFolder(workspace)) return;
        const listed = summary.projectionValues?.agentPreset;
        this.openWorkspace(workspaceId, void 0, typeof listed === `string` ? { agentPreset: listed } : {}).catch((reason) => {
          console.warn(`new session realignment failed:`, reason);
        });
      }
      mainFolder(workspace) {
        return this.workspaces.environments.getSnapshot().find((row) => row.environmentId === workspace.defaultEnvironmentId)?.resources[0]?.path ?? workspace.path;
      }
      async connectBlank(workspaceId, reuse) {
        const workspace = this.workspaces.list.getSnapshot().items.find((item) => item.workspaceId === workspaceId);
        if (workspace === void 0) throw new Error(`uiWorkspace.connectWorkspace: unknown workspace ${workspaceId}`);
        const inflight = this.connecting.get(workspaceId);
        if (inflight !== void 0 && inflight.agentPreset === reuse.agentPreset) return inflight.attempt;
        const attempt = this.createInWorkspace(workspace, reuse).finally(() => {
          if (this.connecting.get(workspaceId)?.attempt === attempt) this.connecting.delete(workspaceId);
        });
        this.connecting.set(workspaceId, { agentPreset: reuse.agentPreset, attempt });
        return attempt;
      }
      createInWorkspace(workspace, options) {
        const archived = this.workspaces.list.getSnapshot().archivedSessionIds;
        const sessions = this.sessions.list.getSnapshot();
        const start = this.mainFolder(workspace);
        const blank = sessions.ids.find((id) => {
          const summary = sessions.byId[id];
          const listed = summary?.projectionValues?.agentPreset;
          return summary !== void 0 && summary.blank && summary.cwd === start && workspace.sessionIds.includes(id) && !archived.includes(id) && (options.agentPreset === void 0 || typeof listed !== `string` || listed === options.agentPreset);
        });
        return this.createNamed({ workspaceId: workspace.workspaceId, ...blank === void 0 ? {} : { sessionId: blank }, ...options.agentPreset === void 0 ? {} : { agentPreset: options.agentPreset } });
      }
      async createNamed(request) {
        const sessionId = await this.sessions.create(request);
        const named = request.sessionId;
        if (named !== void 0 && named !== sessionId) this.sessions.refreshProjections(named).catch((reason) => {
          console.warn(`declined blank Session projection reload failed:`, reason);
        });
        return sessionId;
      }
      async restoreBlank(workspaceId, sessionId) {
        await this.sessions.refreshProjections(sessionId);
        const recorded = this.sessions.list.getSnapshot().byId[sessionId]?.projectionValues?.agentPreset;
        const request = { workspaceId, sessionId };
        if (typeof recorded !== `string`) return this.createNamed(request);
        try {
          return await this.createNamed({ ...request, agentPreset: recorded });
        } catch (error) {
          const code = sessionCreateErrorOf(error)?.rpcError.code;
          if (code !== `agent-preset/not-found` && code !== `agent-preset/invalid`) throw error;
          return this.createNamed(request);
        }
      }
      openSession(target) {
        this.replaceMain(target, this.lifetime.signal, `reveal`);
      }
      openWorkspace(workspaceId, beforeOpen, options = {}) {
        return this.openWorkspaceSession(workspaceId, beforeOpen, options);
      }
      async openWorkspaceSession(workspaceId, beforeOpen, reuse) {
        const navigation = AbortSignal.any([this.ctx.layout.beginNavigation(), this.lifetime.signal]);
        let sessionId;
        try {
          sessionId = await this.connectBlank(workspaceId, reuse);
        } catch (error) {
          if (!navigation.aborted) this.notify({ kind: `createFailed`, message: creationFailureMessage(error) });
          throw error;
        }
        if (navigation.aborted) return;
        this.replaceMain(sessionId, navigation, `reveal`, beforeOpen);
      }
      async forkSession(sessionId, onCreated, options) {
        return this.sessions.fork({ sessionId, increaseTitle: true, onCreated: (childId) => {
          onCreated?.(childId);
          this.placeFork(childId, sessionId);
        }, ...options?.allowMigration === void 0 ? {} : { allowMigration: options.allowMigration }, ...options?.atSeq === void 0 ? {} : { atSeq: options.atSeq } });
      }
      placeFork(childId, sourceId) {
        const { items, pinnedSessionIds, archivedSessionIds, phase } = this.workspaces.list.getSnapshot();
        if (this.lifetime.signal.aborted || phase !== `ready`) return;
        this.view.placeForkOrder(childId, sourceId, pinOrderAccounts(items, sourceId), pinOrderSource(items, this.sessions.list.getSnapshot(), { pinnedSessionIds, archivedSessionIds }));
      }
      startSession(workspaceId, options) {
        const { agentPreset, ...draft } = options ?? {};
        const draftOptions = options === void 0 ? void 0 : draft;
        const initializeDraft = draftOptions !== void 0 && (draftOptions.prompt !== void 0 || (draftOptions.whenDraftExists ?? (draftOptions.clearPreviousDraft === true ? `replace` : `keep`)) === `replace`);
        const workspace = this.workspaces.list.getSnapshot();
        const sessions = this.sessions.list.getSnapshot();
        const current = this.mainReference?.sessionId;
        const currentWorkspaceId = current === void 0 ? void 0 : workspace.items.find((item) => item.sessionIds.includes(current))?.workspaceId;
        const recent = workspace.phase === `ready` && sessions.phase === `ready` ? recentWorkspace(workspace.items, sessions.byId) : void 0;
        const target = workspaceId ?? currentWorkspaceId ?? recent;
        if (target === void 0) {
          if (initializeDraft) {
            this.notify({ kind: `createFailed`, message: this.ctx.locale.bind(`workspace`)(`draft.workspaceRequired`) });
            return;
          }
          this.clearMain();
          return;
        }
        this.openWorkspace(target, initializeDraft ? (id) => {
          const binding = this.sessions.binding(id);
          if (binding === void 0) this.draftPreparationFailed();
          this.prepareDraft(binding, draftOptions);
        } : void 0, agentPreset === void 0 ? {} : { agentPreset }).catch((reason) => {
          console.warn(`new session failed:`, reason);
        });
      }
      prepareDraft(binding, options) {
        const conversation = this.ctx.get(`conversation`);
        if (conversation === void 0) this.draftPreparationFailed();
        if (conversation.input.requestDraftInitialization(binding, options) === `blocked`) this.draftPreparationFailed();
      }
      draftPreparationFailed() {
        const message = this.ctx.locale.bind(`workspace`)(`draft.initializationFailed`);
        this.notify({ kind: `createFailed`, message });
        throw new Error(message);
      }
      async archiveSession(sessionId, options = {}) {
        await this.workspaces.archiveSession(sessionId, options);
        if (this.mainReference?.sessionId === sessionId) this.clearMain();
      }
      async unarchiveSession(sessionId) {
        await this.workspaces.unarchiveSession(sessionId);
      }
      async archiveAllSessions(workspaceId) {
        const archived = await this.workspaces.archiveAllSessions(workspaceId);
        const current = this.mainReference?.sessionId;
        if (current !== void 0 && archived.includes(current)) this.clearMain();
        return archived;
      }
      async pinSession(sessionId) {
        await this.workspaces.pinSession(sessionId);
        const { items, pinnedSessionIds, archivedSessionIds } = this.workspaces.list.getSnapshot();
        this.view.pinSessionOrder(sessionId, pinOrderAccounts(items, sessionId), pinOrderSource(items, this.sessions.list.getSnapshot(), { pinnedSessionIds, archivedSessionIds }));
      }
      async unpinSession(sessionId) {
        await this.workspaces.unpinSession(sessionId);
      }
      async pickDirectory() {
        const result = await this.directoryPicker.pick();
        if (!result.ok) throw new Error(`directory picker failed: ${result.error.message}`);
        return result.value;
      }
      async listDirectory(path, signal) {
        const result = await this.directoryPicker.list(path, signal);
        if (!result.ok) throw new DirectoryBrowseError(result.error);
        return result.value;
      }
      async createDirectory(path, name) {
        const result = await this.directoryPicker.createDirectory(path, name);
        if (!result.ok) throw new DirectoryBrowseError(result.error);
        return result.value;
      }
      whenAccess(workspaceId, action, callback) {
        const access = this.ctx.get(`remoteAccess`);
        if (access === void 0) throw new Error(`ui-workspace: whenAccess requires the remoteAccess service`);
        return access.whenResourceAccess(`workspace`, workspaceId, action, callback);
      }
      watchNavigation() {
        let initial = `waiting`;
        const reconcile = () => {
          if (this.lifetime.signal.aborted) return;
          if (this.clearArchivedCurrent()) return;
          if (initial !== `waiting` || this.restorationNavigation?.aborted === true) return;
          const workspace = this.workspaces.list.getSnapshot();
          const sessions = this.sessions.list.getSnapshot();
          if (workspace.phase !== `ready` || sessions.phase !== `ready`) return;
          if (this.mainReference !== void 0) {
            initial = `done`;
            return;
          }
          initial = `connecting`;
          this.restoreSelection(workspace, sessions).then(() => {
            initial = `done`;
          }, (reason) => {
            if (this.lifetime.signal.aborted) return;
            initial = `waiting`;
            console.warn(`initial Session restoration failed:`, reason);
          });
        };
        const disposeWorkspaces = this.workspaces.list.subscribe(reconcile);
        const disposeSessions = this.sessions.list.subscribe(reconcile);
        reconcile();
        return () => {
          this.lifetime.abort();
          disposeSessions();
          disposeWorkspaces();
        };
      }
      async restoreSelection(workspaces, sessions) {
        const saved = this.selection.getSnapshot();
        if (saved.subagentAddress !== void 0) {
          this.replaceMain(saved.subagentAddress, this.lifetime.signal, `preserve`);
          return;
        }
        const summary = saved.sessionId === void 0 ? void 0 : sessions.byId[saved.sessionId];
        const workspace = summary === void 0 ? void 0 : workspaces.items.find((item) => item.sessionIds.includes(summary.id));
        if (summary !== void 0 && (!summary.blank || workspace === void 0)) {
          this.replaceMain(summary.id, this.lifetime.signal, `preserve`);
          return;
        }
        const navigation = AbortSignal.any([this.ctx.layout.beginNavigation(), this.lifetime.signal]);
        this.restorationNavigation = navigation;
        let sessionId;
        if (summary !== void 0 && workspace !== void 0 && summary.cwd === this.mainFolder(workspace) && !workspaces.archivedSessionIds.includes(summary.id)) sessionId = await this.restoreBlank(workspace.workspaceId, summary.id);
        let target = workspace?.workspaceId ?? recentWorkspace(workspaces.items, sessions.byId);
        if (target === void 0 && workspaces.items.length === 0 && sessions.ids.length === 0) {
          const prepared = await this.initializeDefaultWorkspace(navigation);
          if (navigation.aborted) return;
          target = prepared?.workspaceId;
        }
        if (sessionId === void 0 && target !== void 0) sessionId = await this.connectWorkspace(target);
        if (sessionId !== void 0 && !navigation.aborted) this.replaceMain(sessionId, navigation, `preserve`);
      }
      async initializeDefaultWorkspace(signal) {
        try {
          return await this.workspaces.initializeDefault(signal);
        } catch (_error) {
          if (!signal.aborted) this.notify({ kind: `defaultWorkspaceFailed` });
          return;
        }
      }
      clearArchivedCurrent() {
        const current = this.mainReference?.sessionId;
        if (current === void 0 || !this.workspaces.list.getSnapshot().archivedSessionIds.includes(current)) return false;
        this.clearMain();
        return true;
      }
      clearMain() {
        const previous = this.mainReference;
        this.mainReference = void 0;
        this.selection.set({});
        this.recentViews.show(void 0);
        previous?.release();
        this.ctx.layout.selectPanel(null);
      }
      replaceMain(target, signal, panel, beforeOpen) {
        signal.throwIfAborted();
        const reference = this.sessions.retain(target, { source: `mainView`, facets: { conversation: true } });
        try {
          signal.throwIfAborted();
          beforeOpen?.(reference.sessionId);
          if (signal.aborted) {
            reference.release();
            return;
          }
          const subagentAddress = typeof target === `string` ? this.sessions.subagentAddress(reference.sessionId) : target;
          this.selection.set({ sessionId: reference.sessionId, ...subagentAddress === void 0 ? {} : { subagentAddress } });
        } catch (error) {
          reference.release();
          throw error;
        }
        const previous = this.mainReference;
        this.mainReference = reference;
        this.recentViews.show(reference.sessionId);
        previous?.release();
        if (panel === `reveal`) this.ctx.layout.selectPanel(null);
      }
    };
    function sessionCreateErrorOf(error) {
      return error instanceof Error && error.name === `SessionCreateError` ? error : void 0;
    }
    function creationFailureMessage(error) {
      const refused = sessionCreateErrorOf(error);
      if (refused !== void 0) return `${refused.rpcError.code}: ${refused.rpcError.message}`;
      return error instanceof Error ? error.message : String(error);
    }
    function recentWorkspace(workspaces, sessions) {
      let selected;
      let selectedTime = Number.NEGATIVE_INFINITY;
      for (const workspace of workspaces) {
        let latest = Number.NEGATIVE_INFINITY;
        for (const sessionId of workspace.sessionIds) {
          const session = sessions[sessionId];
          if (session !== void 0) latest = Math.max(latest, session.updatedAt);
        }
        if (latest === Number.NEGATIVE_INFINITY) latest = Date.parse(workspace.createdAt);
        if (selected === void 0 || latest > selectedTime) {
          selected = workspace.workspaceId;
          selectedTime = latest;
        }
      }
      return selected;
    }
    function r2(e2) {
      var t2, f2, n2 = ``;
      if (`string` == typeof e2 || `number` == typeof e2) n2 += e2;
      else if (`object` == typeof e2) if (Array.isArray(e2)) {
        var o2 = e2.length;
        for (t2 = 0; t2 < o2; t2++) e2[t2] && (f2 = r2(e2[t2])) && (n2 && (n2 += ` `), n2 += f2);
      } else for (f2 in e2) e2[f2] && (n2 && (n2 += ` `), n2 += f2);
      return n2;
    }
    function clsx() {
      for (var e2, t2, f2 = 0, n2 = ``, o2 = arguments.length; f2 < o2; f2++) (e2 = arguments[f2]) && (t2 = r2(e2)) && (n2 && (n2 += ` `), n2 += t2);
      return n2;
    }
    var WorkspaceBrowser_module_css_default = { "archiveActivity": `GAkraW_archiveActivity`, "clearButton": `GAkraW_clearButton`, "collapsing": `GAkraW_collapsing`, "deleteAction": `GAkraW_deleteAction`, "deleteStatus": `GAkraW_deleteStatus`, "empty": `GAkraW_empty`, "emptyAction": `GAkraW_emptyAction`, "emptyState": `GAkraW_emptyState`, "flatList": `GAkraW_flatList`, "groupSection": `GAkraW_groupSection`, "headerActionList": `GAkraW_headerActionList`, "headerActions": `GAkraW_headerActions`, "headerActionsHidden": `GAkraW_headerActionsHidden`, "iconButton": `GAkraW_iconButton`, "list": `GAkraW_list`, "listArea": `GAkraW_listArea`, "listTopDropActive": `GAkraW_listTopDropActive`, "listTopDropIndicator": `GAkraW_listTopDropIndicator`, "rail": `GAkraW_rail`, "renameError": `GAkraW_renameError`, "renameInput": `GAkraW_renameInput`, "root": `GAkraW_root`, "search": `GAkraW_search`, "search-skeleton": `GAkraW_search-skeleton`, "searchButton": `GAkraW_searchButton`, "searchExpanded": `GAkraW_searchExpanded`, "searchInput": `GAkraW_searchInput`, "searchMore": `GAkraW_searchMore`, "searchSlot": `GAkraW_searchSlot`, "searchSlotExpanded": `GAkraW_searchSlotExpanded`, "searchSpacingMotion": `GAkraW_searchSpacingMotion`, "searchTail": `GAkraW_searchTail`, "searchTree": `GAkraW_searchTree`, "sectionHeader": `GAkraW_sectionHeader`, "sectionLabel": `GAkraW_sectionLabel`, "sectionLabelHidden": `GAkraW_sectionLabelHidden`, "sessionOverflowButton": `GAkraW_sessionOverflowButton`, "skeletonBar": `GAkraW_skeletonBar`, "skeletonBarWide": `GAkraW_skeletonBarWide`, "skeletonBars": `GAkraW_skeletonBars`, "skeletonDot": `GAkraW_skeletonDot`, "skeletonPulse": `GAkraW_skeletonPulse`, "skeletonRow": `GAkraW_skeletonRow`, "treeBody": `GAkraW_treeBody`, "viewOptionsMenu": `GAkraW_viewOptionsMenu`, "wide": `GAkraW_wide`, "wide-in": `GAkraW_wide-in`, "workspaceDropAfter": `GAkraW_workspaceDropAfter`, "workspaceDropBefore": `GAkraW_workspaceDropBefore` };
    function WorkspaceDialogs({ request, workspaces, deleteWorkspace, settleWorkspaceAction, t: t2 }) {
      const [deleting, setDeleting] = (0, react.useState)(false);
      const [deleteCommittedId, setDeleteCommittedId] = (0, react.useState)(null);
      const [deleteError, setDeleteError] = (0, react.useState)(null);
      (0, react.useEffect)(() => {
        if (deleteCommittedId === null || workspaces.some((workspace) => workspace.workspaceId === deleteCommittedId)) return;
        setDeleting(false);
        setDeleteCommittedId(null);
        settleWorkspaceAction();
      }, [deleteCommittedId, workspaces, settleWorkspaceAction]);
      const closeDelete = (0, react.useCallback)(() => {
        if (deleting) return;
        settleWorkspaceAction();
        setDeleteError(null);
      }, [deleting, settleWorkspaceAction]);
      const confirmDelete = (0, react.useCallback)(() => {
        if (deleting) return;
        setDeleting(true);
        setDeleteCommittedId(null);
        setDeleteError(null);
        deleteWorkspace(request.workspaceId).then(() => {
          setDeleteCommittedId(request.workspaceId);
        }).catch((reason) => {
          setDeleting(false);
          setDeleteError(reason instanceof Error ? reason.message : String(reason));
        });
      }, [request.workspaceId, deleteWorkspace, deleting]);
      return (0, react_jsx_runtime.jsxs)(_deepseek_ai_dsh_client_ui_primitives_client.Modal, { open: true, onClose: closeDelete, closeLabel: t2(`close`), tone: `warning`, title: t2(`delete.workspace`), description: t2(`delete.desc`, { name: request.displayTitle }), footer: (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [(0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.Button, { variant: `outline`, disabled: deleting, onClick: closeDelete, children: t2(`cancel`) }), (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.Button, { variant: `outline`, className: WorkspaceBrowser_module_css_default.deleteAction, disabled: deleting, onClick: confirmDelete, children: t2(`delete`) })] }), children: [deleting && (0, react_jsx_runtime.jsx)(`div`, { className: WorkspaceBrowser_module_css_default.deleteStatus, role: `status`, children: t2(`delete.pending`) }), deleteError !== null && (0, react_jsx_runtime.jsx)(`div`, { className: WorkspaceBrowser_module_css_default.renameError, role: `alert`, children: deleteError })] });
    }
    var Rows_module_css_default = { "archived": `wnFoaW_archived`, "arrow": `wnFoaW_arrow`, "arrowOpen": `wnFoaW_arrowOpen`, "chevron": `wnFoaW_chevron`, "dot": `wnFoaW_dot`, "dragPreview": `wnFoaW_dragPreview`, "dropAfter": `wnFoaW_dropAfter`, "dropBefore": `wnFoaW_dropBefore`, "folder": `wnFoaW_folder`, "folderActive": `wnFoaW_folderActive`, "hoverArchived": `wnFoaW_hoverArchived`, "hoverContent": `wnFoaW_hoverContent`, "hoverPath": `wnFoaW_hoverPath`, "hoverStatus": `wnFoaW_hoverStatus`, "hoverTime": `wnFoaW_hoverTime`, "hoverTitle": `wnFoaW_hoverTitle`, "iconButton": `wnFoaW_iconButton`, "menuOpen": `wnFoaW_menuOpen`, "meta": `wnFoaW_meta`, "pinIndicator": `wnFoaW_pinIndicator`, "pinnedAction": `wnFoaW_pinnedAction`, "projectRow": `wnFoaW_projectRow`, "projectText": `wnFoaW_projectText`, "renameInput": `wnFoaW_renameInput`, "rowActions": `wnFoaW_rowActions`, "rowQuickActions": `wnFoaW_rowQuickActions`, "rowResting": `wnFoaW_rowResting`, "searchHighlight": `wnFoaW_searchHighlight`, "searchResultHeading": `wnFoaW_searchResultHeading`, "searchResultMeta": `wnFoaW_searchResultMeta`, "searchResultRow": `wnFoaW_searchResultRow`, "searchResultSnippet": `wnFoaW_searchResultSnippet`, "searchResultTitle": `wnFoaW_searchResultTitle`, "searchResultWorkspace": `wnFoaW_searchResultWorkspace`, "selected": `wnFoaW_selected`, "sessionRow": `wnFoaW_sessionRow`, "slot": `wnFoaW_slot`, "time": `wnFoaW_time`, "timestamp": `wnFoaW_timestamp`, "title": `wnFoaW_title`, "visuallyHidden": `wnFoaW_visuallyHidden` };
    const DRAG_PREVIEW_PROPERTIES = [`--dsh-sidebar-row-padding`, `--dsh-sidebar-label-gap`, `--dsh-sidebar-paint-inset`];
    const SESSION_DRAG_TYPE = `application/x-dsh-session`;
    function displayTitle(node, t2) {
      return node.blank ? t2(`session.new`) : node.title || t2(`session.untitled`);
    }
    function timeLabel(updatedAt, now, t2) {
      const { unit, n: n2 } = (0, _deepseek_ai_dsh_client_ui_primitives_client.relativeTime)(updatedAt, now);
      return unit === `now` ? t2(`time.now`) : t2(`time.${unit}`, { n: n2 });
    }
    function hoverTimeLabel(updatedAt, now, t2) {
      const { unit, n: n2 } = (0, _deepseek_ai_dsh_client_ui_primitives_client.relativeTime)(updatedAt, now);
      return unit === `now` ? t2(`time.now`) : t2(`time.ago`, { t: t2(`time.${unit}`, { n: n2 }) });
    }
    function createdLabel(createdAt, t2) {
      const d2 = new Date(createdAt);
      const pad2 = (v2) => String(v2).padStart(2, `0`);
      return t2(`hover.created`, { time: `${t2(`date.ymd`, { y: d2.getFullYear(), m: d2.getMonth() + 1, d: d2.getDate() })} ${pad2(d2.getHours())}:${pad2(d2.getMinutes())}` });
    }
    function WorkspaceHoverContent({ label, cwd, createdAt, t: t2 }) {
      return (0, react_jsx_runtime.jsxs)(`div`, { className: Rows_module_css_default.hoverContent, children: [(0, react_jsx_runtime.jsx)(`div`, { className: Rows_module_css_default.hoverTitle, children: label }), (0, react_jsx_runtime.jsx)(`div`, { className: Rows_module_css_default.hoverPath, children: cwd }), (0, react_jsx_runtime.jsx)(`div`, { className: Rows_module_css_default.hoverTime, children: createdLabel(createdAt, t2) })] });
    }
    function rowHalf(e2) {
      const rect = e2.currentTarget.getBoundingClientRect();
      return e2.clientY < rect.top + rect.height / 2 ? `before` : `after`;
    }
    function ProjectRowItem(props) {
      const workspaceId = props.group.workspaceId;
      return workspaceId === void 0 ? (0, react_jsx_runtime.jsx)(UngroupedProjectRow, { ...props }) : (0, react_jsx_runtime.jsx)(WorkspaceProjectRow, { ...props, workspaceId });
    }
    function UngroupedProjectRow(props) {
      return (0, react_jsx_runtime.jsx)(ProjectRow, { ...props, actions: { reorder: false } });
    }
    function WorkspaceProjectRow({ workspaceId, ...props }) {
      const { useWorkspaceAccess } = props;
      const actions = { create: useWorkspaceAccess(workspaceId, `session/create`) ? () => {
        props.onCreate(workspaceId);
      } : void 0, reorder: useWorkspaceAccess(workspaceId, `workspace/insertBefore`) };
      return (0, react_jsx_runtime.jsx)(ProjectRow, { ...props, actions });
    }
    function ProjectRow({ group, containsCurrentDescendant = false, onToggle, drag: offeredDrag, home, newShortcut, t: t2, actions, renderFactorySlot, useContextMenuOpener, useContextMenu }) {
      const { getTriggerProps } = useContextMenu();
      const drag = actions.reorder ? offeredDrag : void 0;
      const create = actions.create;
      const row = group;
      const label = row.workspaceId === void 0 ? t2(`group.ungrouped`) : row.label;
      const active = containsCurrentDescendant || group.expanded && group.containsCurrent;
      const menuOpener = (0, react.useId)();
      const menuOpen = useContextMenuOpener((opener) => opener === menuOpener);
      const dragPreview = (0, _deepseek_ai_dsh_client_ui_primitives_client.useRowDragPreview)(Rows_module_css_default.dragPreview, DRAG_PREVIEW_PROPERTIES);
      const workspaceMenuTarget = row.workspaceId !== void 0 && row.cwd !== void 0 ? { workspaceId: row.workspaceId, path: row.cwd } : void 0;
      const ownRow = (0, react_jsx_runtime.jsxs)(`div`, { className: clsx(Rows_module_css_default.projectRow, menuOpen && Rows_module_css_default.menuOpen), "data-row-key": `workspace:${group.key}`, role: `treeitem`, "aria-expanded": row.expanded, onClick: onToggle, ...getTriggerProps(workspaceMenuTarget === void 0 ? void 0 : { kind: `workspace`, value: { ...workspaceMenuTarget, displayTitle: label } }, void 0, menuOpener), draggable: drag !== void 0, onDragStart: drag === void 0 ? void 0 : (e2) => {
        e2.dataTransfer.effectAllowed = `move`;
        e2.dataTransfer.setData(`text/plain`, row.key);
        drag.start();
        dragPreview.start(e2);
      }, onDragEnd: () => {
        if (dragPreview.clear()) drag?.end();
      }, children: [(0, react_jsx_runtime.jsx)(`span`, { className: clsx(Rows_module_css_default.slot, Rows_module_css_default.folder, active && Rows_module_css_default.folderActive), children: row.expanded ? (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.IconFolderOpenRegular, {}) : (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.IconFolderCloseRegular, {}) }), (0, react_jsx_runtime.jsx)(`span`, { className: clsx(Rows_module_css_default.slot, Rows_module_css_default.chevron), children: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.IconTriangleRightFillRegular, { className: clsx(Rows_module_css_default.arrow, row.expanded && Rows_module_css_default.arrowOpen) }) }), (0, react_jsx_runtime.jsx)(`span`, { className: Rows_module_css_default.projectText, children: (0, react_jsx_runtime.jsx)(`span`, { className: Rows_module_css_default.title, children: label }) }), (0, react_jsx_runtime.jsxs)(`span`, { className: Rows_module_css_default.rowActions, children: [workspaceMenuTarget !== void 0 && renderFactorySlot(`contextMenu.button`, { target: { kind: `workspace`, value: { ...workspaceMenuTarget, displayTitle: label } }, label: t2(`actions.workspace.aria`, { name: label }), size: `row`, opener: menuOpener }), create !== void 0 && (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.Tooltip, { label: t2(`actions.newSession`), shortcutKeys: newShortcut?.keys, side: `bottom`, align: `end`, delayMs: 500, portal: true, children: (0, react_jsx_runtime.jsx)(`button`, { type: `button`, className: Rows_module_css_default.iconButton, "aria-keyshortcuts": newShortcut?.aria, "aria-label": t2(`actions.newSession.aria`, { name: label }), onClick: (e2) => {
        e2.stopPropagation();
        create();
      }, children: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.IconNewChatOutlineRegular, { size: 14 }) }) })] })] });
      if (row.createdAt === void 0) return ownRow;
      return (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.HoverCard, { anchor: ownRow, content: (0, react_jsx_runtime.jsx)(WorkspaceHoverContent, { label: row.label, cwd: row.cwd === void 0 ? void 0 : abbreviateHomePath(row.cwd, home), createdAt: row.createdAt, t: t2 }), openDelayMs: 800, grouped: true, disabled: menuOpen, copyText: row.cwd, copyLabel: t2(`copy`), copiedLabel: t2(`hover.copied`) });
    }
    function assertNever(value) {
      throw new Error(`unknown pending interaction: ${String(value)}`);
    }
    function sessionStatuses(node, t2) {
      const subagents = node.runningSubagentCount === 0 ? void 0 : { state: `ongoing`, label: t2(node.runningSubagentCount === 1 ? `status.subagentsRunning.one` : `status.subagentsRunning.other`, { n: node.runningSubagentCount }) };
      let pending;
      switch (node.pendingInteraction) {
        case `approval`:
          pending = { state: `warning`, label: t2(`status.waitingApproval`), trailingLabel: t2(`status.compact.approval`) };
          break;
        case `plan-review`:
          pending = { state: `warning`, label: t2(`status.planReview`), trailingLabel: t2(`status.compact.planReview`) };
          break;
        case `question`:
          pending = { state: `warning`, label: t2(`status.waitingAnswer`), trailingLabel: t2(`status.compact.answer`) };
          break;
        case void 0:
          break;
        default:
          return assertNever(node.pendingInteraction);
      }
      const completion = node.failed ? { state: `error`, label: t2(`status.failed`) } : { state: `done`, label: t2(`status.unread`) };
      const unread = node.completed ? [completion] : [];
      if (pending !== void 0) return subagents === void 0 ? [pending, ...unread] : [pending, subagents, ...unread];
      if (node.running) {
        const primary = { state: `ongoing`, label: t2(`status.running`) };
        return subagents === void 0 ? [primary, ...unread] : [primary, subagents, ...unread];
      }
      if (subagents !== void 0) return [subagents, ...unread];
      if (node.completed) return [completion];
      return [{ state: `idle`, label: t2(`status.idle`) }];
    }
    function SessionStatusDots({ statuses }) {
      return (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [(0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.StateDot, { state: statuses[0].state }), statuses.map((status) => (0, react_jsx_runtime.jsx)(`span`, { className: Rows_module_css_default.visuallyHidden, children: status.label }, status.label))] });
    }
    function PinnedIndicator({ t: t2 }) {
      const label = t2(`row.pinned`);
      return (0, react_jsx_runtime.jsx)(`span`, { className: Rows_module_css_default.pinIndicator, role: `img`, "aria-label": label, title: label, children: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.IconPinFillRegular, { size: 14 }) });
    }
    function SessionHoverContent({ node, cwd, now, renderSlot, t: t2 }) {
      const statuses = sessionStatuses(node.archived ? { ...node, completed: false } : node, t2).filter((status) => !(node.archived && status.state === `idle`));
      return (0, react_jsx_runtime.jsxs)(`div`, { className: Rows_module_css_default.hoverContent, children: [(0, react_jsx_runtime.jsx)(`div`, { className: Rows_module_css_default.hoverTitle, children: displayTitle(node, t2) }), cwd !== void 0 && (0, react_jsx_runtime.jsx)(`div`, { className: Rows_module_css_default.hoverPath, children: cwd }), !node.blank && (0, react_jsx_runtime.jsx)(`div`, { className: Rows_module_css_default.hoverTime, children: hoverTimeLabel(node.updatedAt, now, t2) }), renderSlot(`sidebar.session.row.hover`, { sessionId: node.id }), statuses.map((status) => (0, react_jsx_runtime.jsxs)(`div`, { className: Rows_module_css_default.hoverStatus, children: [(0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.StateDot, { state: status.state }), (0, react_jsx_runtime.jsx)(`span`, { children: status.label })] }, status.label)), node.archived && (0, react_jsx_runtime.jsxs)(`div`, { className: clsx(Rows_module_css_default.hoverStatus, Rows_module_css_default.hoverArchived), children: [(0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.IconArchiveOutlineRegular, { size: 14 }), (0, react_jsx_runtime.jsx)(`span`, { children: t2(`row.archived`) })] })] });
    }
    function SessionNodeItem({ node, branchToggle, currentId, now, onOpen, onRenameRequest, renderSlot, renderFactorySlot, useContextMenuOpener, useContextMenu, onReveal, drag, home, useSessionAccess, t: t2 }) {
      const { getTriggerProps } = useContextMenu();
      const row = node;
      const title = displayTitle(node, t2);
      const selected = node.id === currentId;
      const statuses = sessionStatuses(node, t2);
      const primaryStatus = statuses[0];
      const showStatus = primaryStatus.state !== `idle`;
      const renamable = useSessionAccess(node.id, `session/rename`);
      const reorderable = useSessionAccess(node.id, `workspace/insertSessionBefore`);
      const hasActions = !row.blank && (row.subagentDepth === void 0 || row.taskChild === true);
      const draggable = hasActions && !row.archived;
      const reorderDraggable = draggable && drag !== void 0 && reorderable;
      const menuOpener = (0, react.useId)();
      const menuOpen = useContextMenuOpener((opener) => opener === menuOpener);
      const dragPreview = (0, _deepseek_ai_dsh_client_ui_primitives_client.useRowDragPreview)(Rows_module_css_default.dragPreview, DRAG_PREVIEW_PROPERTIES);
      const rowRef = (0, react.useRef)(null);
      const titleRef = (0, react.useRef)(null);
      const renameArmed = (0, react.useRef)(false);
      const disarmRename = (0, react.useRef)(() => {
        renameArmed.current = false;
      }).current;
      const marquee = (0, _deepseek_ai_dsh_client_ui_primitives_client.useHoverMarquee)(titleRef, { hold: menuOpen });
      (0, react.useEffect)(() => {
        if (onReveal === void 0) return;
        rowRef.current?.scrollIntoView({ block: `nearest` });
        onReveal(node);
      }, [node, onReveal]);
      const armRename = (0, react.useCallback)((e2) => {
        if (e2.detail !== 1) return;
        renameArmed.current = true;
        window.addEventListener(`blur`, disarmRename, { once: true });
      }, [disarmRename]);
      const requestRename = (0, react.useCallback)((e2) => {
        e2.stopPropagation();
        if (!renameArmed.current) return;
        renameArmed.current = false;
        onRenameRequest(node.id, row.title);
      }, [node.id, onRenameRequest, row.title]);
      return (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.HoverCard, { anchor: (0, react_jsx_runtime.jsxs)(`div`, { ref: rowRef, "data-row-key": `session:${node.id}`, className: clsx(Rows_module_css_default.sessionRow, selected && Rows_module_css_default.selected, menuOpen && Rows_module_css_default.menuOpen, row.archived && Rows_module_css_default.archived, drag?.marker === `before` && Rows_module_css_default.dropBefore, drag?.marker === `after` && Rows_module_css_default.dropAfter), role: `treeitem`, "aria-selected": selected, "aria-description": row.archived ? t2(`toast.archivedNotOpenable`) : void 0, tabIndex: 0, onClick: () => {
        onOpen(node.id);
      }, ...getTriggerProps(!hasActions ? void 0 : { kind: `session`, value: { sessionId: node.id, displayTitle: row.title } }, { onKeyDown: (event) => {
        if (event.target !== event.currentTarget || event.key !== `Enter` && event.key !== ` `) return;
        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        event.preventDefault();
        onOpen(node.id);
      } }, menuOpener), onPointerEnter: marquee.onPointerEnter, onPointerLeave: marquee.onPointerLeave, draggable, onDragStart: !draggable ? void 0 : (e2) => {
        e2.dataTransfer.effectAllowed = reorderDraggable ? `copyMove` : `copy`;
        e2.dataTransfer.setData(SESSION_DRAG_TYPE, node.id);
        if (reorderDraggable) {
          e2.dataTransfer.setData(`text/plain`, node.id);
          drag.start();
        }
        dragPreview.start(e2);
      }, onDragEnd: (e2) => {
        if (dragPreview.clear()) drag?.end(e2.dataTransfer.dropEffect === `copy`);
      }, onDragOver: drag === void 0 ? void 0 : (e2) => {
        if (!drag.active) return;
        e2.preventDefault();
        e2.dataTransfer.dropEffect = `move`;
        drag.hover(rowHalf(e2));
      }, onDrop: drag === void 0 ? void 0 : (e2) => {
        if (!drag.active) return;
        e2.preventDefault();
        drag.drop(rowHalf(e2));
      }, children: [(0, react_jsx_runtime.jsx)(`span`, { className: Rows_module_css_default.slot, children: !row.archived && !row.blank && (showStatus ? (0, react_jsx_runtime.jsx)(SessionStatusDots, { statuses }) : renderSlot(`sidebar.session.row.leading`, { sessionId: node.id })) }), (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.MarqueeText, { ref: titleRef, className: Rows_module_css_default.title, onMouseDown: armRename, onDoubleClick: !hasActions || !renamable ? void 0 : requestRename, children: title }), branchToggle, !row.blank && (0, react_jsx_runtime.jsxs)(`span`, { className: Rows_module_css_default.rowResting, children: [(0, react_jsx_runtime.jsx)(`span`, { className: clsx(Rows_module_css_default.time, primaryStatus.trailingLabel === void 0 && Rows_module_css_default.timestamp), "aria-hidden": primaryStatus.trailingLabel === void 0 ? void 0 : true, children: primaryStatus.trailingLabel ?? timeLabel(row.updatedAt, now, t2) }), renderSlot(`sidebar.session.row.trailing`, { sessionId: node.id }), row.pinned && !row.archived && (0, react_jsx_runtime.jsx)(PinnedIndicator, { t: t2 })] }), hasActions && (0, react_jsx_runtime.jsxs)(`span`, { className: Rows_module_css_default.rowActions, onClick: (e2) => {
        e2.stopPropagation();
      }, children: [renderFactorySlot(`contextMenu.button`, { target: { kind: `session`, value: { sessionId: node.id, displayTitle: row.title } }, label: t2(`actions.session.aria`, { name: title }), size: `row`, opener: menuOpener }), (0, react_jsx_runtime.jsx)(`span`, { className: Rows_module_css_default.rowQuickActions, children: renderSlot(`sidebar.workspaces.session.row.action`, { sessionId: node.id, displayTitle: row.title }) })] })] }), content: (0, react_jsx_runtime.jsx)(SessionHoverContent, { node, cwd: row.cwd === void 0 ? void 0 : abbreviateHomePath(row.cwd, home), now, renderSlot, t: t2 }), openDelayMs: 800, grouped: true, disabled: menuOpen || drag?.active === true, copyText: row.blank || row.title === `` ? void 0 : row.title, copyLabel: t2(`copy`), copiedLabel: t2(`hover.copied`) });
    }
    function SearchResultItem({ result, query, currentId, onOpen, onUnarchive, useSessionAccess, now, renderSlot, home, t: t2 }) {
      const selected = result.id === currentId;
      const canUnarchive = useSessionAccess(result.id, `workspace/unarchiveSession`);
      const statuses = sessionStatuses(result, t2);
      const primaryStatus = statuses[0];
      const title = plainTitle(result.title);
      const workspace = result.workspace || t2(`group.ungrouped`);
      const excerpt = result.field === `title` ? void 0 : result.snippet;
      return (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.HoverCard, { anchor: (0, react_jsx_runtime.jsxs)(`div`, { className: clsx(Rows_module_css_default.searchResultRow, selected && Rows_module_css_default.selected, result.archived && Rows_module_css_default.archived), role: `treeitem`, "aria-selected": selected, "aria-description": result.archived ? t2(`toast.archivedNotOpenable`) : void 0, onClick: () => {
        onOpen(result.id);
      }, children: [(0, react_jsx_runtime.jsxs)(`span`, { className: Rows_module_css_default.searchResultHeading, children: [(0, react_jsx_runtime.jsx)(`span`, { className: Rows_module_css_default.slot, children: !result.archived && primaryStatus.state !== `idle` && (0, react_jsx_runtime.jsx)(SessionStatusDots, { statuses }) }), (0, react_jsx_runtime.jsx)(`span`, { className: Rows_module_css_default.searchResultTitle, children: title === `` ? t2(`session.untitled`) : markedText(title, queryRanges(title, query)) }), result.archived && canUnarchive && (0, react_jsx_runtime.jsx)(`span`, { className: Rows_module_css_default.rowActions, children: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.Tooltip, { label: t2(`actions.unarchive`), side: `bottom`, align: `end`, delayMs: 500, portal: true, children: (0, react_jsx_runtime.jsx)(`button`, { type: `button`, className: Rows_module_css_default.iconButton, "aria-label": t2(`menu.unarchiveSession`), onClick: (e2) => {
        e2.stopPropagation();
        onUnarchive(result.id);
      }, children: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.IconUnarchiveOutlineRegular, { size: 14 }) }) }) })] }), (0, react_jsx_runtime.jsx)(`span`, { className: Rows_module_css_default.searchResultMeta, children: excerpt === void 0 ? (0, react_jsx_runtime.jsx)(`span`, { className: Rows_module_css_default.searchResultWorkspace, children: markedText(workspace, queryRanges(workspace, query)) }) : (0, react_jsx_runtime.jsx)(`span`, { className: Rows_module_css_default.searchResultSnippet, children: highlightedSnippet(excerpt, result.highlights ?? [], result.field) }) })] }), content: (0, react_jsx_runtime.jsx)(SessionHoverContent, { node: result, cwd: result.cwd === void 0 ? void 0 : abbreviateHomePath(result.cwd, home), now, renderSlot, t: t2 }), openDelayMs: 800, grouped: true, copyText: result.title === `` ? void 0 : result.title, copyLabel: t2(`copy`), copiedLabel: t2(`hover.copied`) });
    }
    const SNIPPET_LEAD_CHARS = 16;
    const NON_WORD = /^[^\p{L}\p{N}\p{M}_]*$/u;
    function leadingMatch(text, ranges) {
      let best = { start: ranges[0]?.start ?? 0, length: 0 };
      let run = best;
      let previousEnd = -Infinity;
      for (const { start, end } of ranges) {
        run = start - previousEnd <= 3 && NON_WORD.test(text.slice(previousEnd, start)) ? { start: run.start, length: run.length + end - start } : { start, length: end - start };
        if (run.length > best.length) best = run;
        previousEnd = end;
      }
      return best.start;
    }
    function plainTitle(title) {
      return title.replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+)/u, ``).trim();
    }
    function queryRanges(text, query) {
      const lower = text.toLowerCase();
      if (lower.length !== text.length) return [];
      const found = [];
      for (const term of query.replaceAll(`"`, ` `).toLowerCase().split(/\s+/u)) {
        if (term === ``) continue;
        for (let at2 = lower.indexOf(term); at2 !== -1; at2 = lower.indexOf(term, at2 + 1)) found.push({ start: at2, end: at2 + term.length });
      }
      found.sort((left, right) => left.start - right.start || right.end - left.end);
      const merged = [];
      for (const range of found) {
        const last = merged.at(-1);
        if (last !== void 0 && range.start <= last.end) last.end = Math.max(last.end, range.end);
        else merged.push({ ...range });
      }
      return merged;
    }
    function markedText(text, ranges) {
      const parts = [];
      let cursor = 0;
      for (const { start, end } of ranges) {
        if (start > cursor) parts.push(text.slice(cursor, start));
        parts.push((0, react_jsx_runtime.jsx)(`mark`, { className: Rows_module_css_default.searchHighlight, children: text.slice(start, end) }, start));
        cursor = end;
      }
      if (cursor < text.length) parts.push(text.slice(cursor));
      return parts;
    }
    const JSON_ESCAPES = { '"': `"`, "\\": `\\`, "/": `/` };
    function displayedUnit(source) {
      if (source.startsWith(`\\u`)) return String.fromCharCode(Number.parseInt(source.slice(2), 16));
      return (source.length === 2 && source.startsWith(`\\`) ? JSON_ESCAPES[source[1]] : void 0) ?? ` `;
    }
    function readable(text, field) {
      const units = field === `tool-call` ? /(?:\s|\\[nrt])+|\\(?:u[0-9a-fA-F]{4}|["\\/])/gu : /\s+/gu;
      let shown = ``;
      const from = [];
      const to = [];
      let cursor = 0;
      const copy = (until) => {
        for (; cursor < until; cursor += 1) {
          from.push(shown.length);
          to.push(shown.length);
          shown += text[cursor];
        }
      };
      for (const unit of text.matchAll(units)) {
        copy(unit.index);
        const source = unit[0];
        const start = shown.length;
        shown += displayedUnit(source);
        from.push(start);
        to.push(start);
        for (let index = 1; index < source.length; index += 1) {
          from.push(start);
          to.push(shown.length);
        }
        cursor = unit.index + source.length;
      }
      copy(text.length);
      from.push(shown.length);
      to.push(shown.length);
      return { text: shown, from, to };
    }
    function highlightedSnippet(snippet, highlights, field) {
      const shown = readable(snippet, field);
      const ranges = highlights.flatMap(({ start, end }) => end <= start || end > snippet.length ? [] : [{ start: shown.from[start], end: shown.to[end] }]);
      const first = leadingMatch(shown.text, ranges);
      let cursor = first > SNIPPET_LEAD_CHARS ? first - SNIPPET_LEAD_CHARS : 0;
      const unit = shown.text.charCodeAt(cursor);
      if (cursor > 0 && unit >= 56320 && unit <= 57343) cursor -= 1;
      const parts = cursor === 0 ? [] : [`\u2026`];
      for (const { start, end } of ranges) {
        if (start < cursor || end <= start) continue;
        if (start > cursor) parts.push(shown.text.slice(cursor, start));
        parts.push((0, react_jsx_runtime.jsx)(`mark`, { className: Rows_module_css_default.searchHighlight, children: shown.text.slice(start, end) }, start));
        cursor = end;
      }
      if (cursor < shown.text.length) parts.push(shown.text.slice(cursor));
      return parts;
    }
    function distinguishingPathSuffixes(workspaces) {
      const rows = workspaces.map((workspace) => ({ ...workspace, parts: workspace.path.split(/([\\/])/) }));
      const suffix = (parts, count) => parts.slice(-(2 * count - 1)).join(``);
      const suffixes = /* @__PURE__ */ new Map();
      for (const row of rows) {
        const peers = rows.filter((other) => other !== row && other.title === row.title);
        if (peers.length === 0) continue;
        let count = 1;
        while (2 * count - 1 < row.parts.length && (suffix(row.parts, count) === `` || peers.some((peer) => suffix(peer.parts, count) === suffix(row.parts, count)))) count++;
        suffixes.set(row.id, suffix(row.parts, count));
      }
      return suffixes;
    }
    var WorkspacePicker_module_css_default = { "disambiguated": `ZOVoma_disambiguated`, "menuStatus": `ZOVoma_menuStatus`, "modalAction": `ZOVoma_modalAction`, "modalError": `ZOVoma_modalError`, "pathSuffix": `ZOVoma_pathSuffix`, "title": `ZOVoma_title` };
    const ADD_WORKSPACE = `::add-workspace`;
    const VISIBLE_WORKSPACE_ROWS = 6;
    function WorkspacePickFlow({ t: t2, open, anchorRef, useWorkspaces, createWorkspace, useDirectoryFlow, renderDirectoryFlow, onPick, onClose, addOnly = false, onBusyChange, side = `bottom`, selectedId, ref }) {
      const absentAnchor = (0, react.useRef)(null);
      const workspaceSnapshot = useWorkspaces((state) => state);
      const workspaces = workspaceSnapshot.items;
      const showSearch = !addOnly && workspaces.length > 1;
      const [query, setQuery] = (0, react.useState)(``);
      if ((!open || !showSearch) && query !== ``) setQuery(``);
      const [errorOpen, setErrorOpen] = (0, react.useState)(false);
      const [modalError, setModalError] = (0, react.useState)(null);
      const [errorRetryable, setErrorRetryable] = (0, react.useState)(true);
      const [flowOpen, setFlowOpen] = (0, react.useState)(false);
      const [pickingFolder, setPickingFolder] = (0, react.useState)(false);
      const flowBusy = flowOpen || pickingFolder;
      (0, react.useEffect)(() => {
        onBusyChange?.(flowBusy);
      }, [flowBusy, onBusyChange]);
      const adopting = (0, react.useRef)(false);
      const flowAvailable = useDirectoryFlow((occupied) => occupied);
      (0, react.useEffect)(() => {
        if (flowOpen && !flowAvailable) setFlowOpen(false);
      }, [flowOpen, flowAvailable]);
      const addEntries = flowAvailable ? [{ id: ADD_WORKSPACE, label: t2(`menu.addWorkspace`), icon: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.IconPlusOutlineRegular, { size: 16 }), disabled: flowBusy }] : [];
      const pinAdd = !addOnly && workspaces.length > 0;
      const defaultWorkspaceName = t2(`workspace.defaultName`);
      const listed = (0, react.useMemo)(() => {
        if (!pinAdd) return [];
        const rows = workspaces.map((workspace) => ({ id: workspace.workspaceId, title: workspaceDisplayTitle(workspace.title, defaultWorkspaceName), path: workspace.path }));
        const suffixes = distinguishingPathSuffixes(rows);
        return rows.map((row) => ({ ...row, suffix: suffixes.get(row.id) }));
      }, [pinAdd, workspaces, defaultWorkspaceName]);
      const matching = (0, react.useMemo)(() => open && showSearch ? new TextSearchIndex(listed, ({ title, path }) => ({ fuzzy: [title], substring: [path] })) : void 0, [open, showSearch, listed])?.search(query) ?? listed;
      const items = pinAdd ? matching.map(({ id, title, path, suffix }) => ({ id, label: suffix === void 0 ? title : (0, react_jsx_runtime.jsxs)(`span`, { className: WorkspacePicker_module_css_default.disambiguated, title: path, children: [(0, react_jsx_runtime.jsx)(`span`, { className: WorkspacePicker_module_css_default.title, children: title }), ` `, (0, react_jsx_runtime.jsx)(`span`, { className: WorkspacePicker_module_css_default.pathSuffix, children: suffix })] }), icon: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.IconFolderCloseRegular, { size: 16 }), disabled: flowBusy })) : addEntries;
      const menuIsEmpty = !pinAdd && addEntries.length === 0;
      const closeModal = (0, react.useCallback)(() => {
        setErrorOpen(false);
        setModalError(null);
      }, []);
      const adoptDirectory = (path, pickedInFlow) => {
        adopting.current = true;
        setPickingFolder(true);
        return createWorkspace({ path }).then((workspace) => {
          setFlowOpen(false);
          onPick(workspace.workspaceId);
          return true;
        }).catch((reason) => {
          setModalError(reason instanceof Error ? reason.message : String(reason));
          setErrorRetryable(pickedInFlow);
          setFlowOpen(false);
          setErrorOpen(true);
          return false;
        }).finally(() => {
          adopting.current = false;
          setPickingFolder(false);
        });
      };
      (0, react.useImperativeHandle)(ref, () => ({ adopt: (path) => flowOpen || adopting.current ? Promise.resolve(false) : adoptDirectory(path, false) }));
      const openDirectoryFlow = (0, react.useCallback)(() => {
        onClose();
        setErrorOpen(false);
        setModalError(null);
        setFlowOpen(true);
      }, [onClose]);
      const listSettled = addOnly || workspaceSnapshot.phase === `ready`;
      const addIsTheOnlyEntry = !pinAdd && listSettled && addEntries.length === 1;
      (0, react.useEffect)(() => {
        if (open && addIsTheOnlyEntry && !flowBusy) openDirectoryFlow();
      }, [open, addIsTheOnlyEntry, flowBusy, openDirectoryFlow]);
      const flowOwner = { open: flowOpen, busy: pickingFolder, onPicked: (path) => {
        adoptDirectory(path, true);
      }, onCancel: () => {
        setFlowOpen(false);
      }, onError: (message) => {
        setFlowOpen(false);
        setModalError(message);
        setErrorRetryable(true);
        setErrorOpen(true);
      } };
      const handleSelect = (0, react.useCallback)((id) => {
        if (id === ADD_WORKSPACE) {
          openDirectoryFlow();
          return;
        }
        onPick(id);
      }, [onPick, openDirectoryFlow]);
      return (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [(0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.Menu, { open: open && !addIsTheOnlyEntry && !menuIsEmpty, anchor: null, items, ...pinAdd ? { footer: addEntries } : {}, search: showSearch ? { label: t2(`picker.search`), value: query, onChange: setQuery, emptyMessage: t2(`picker.noResults`), skipAutoFocusOnTouch: true } : void 0, maxVisibleRows: pinAdd ? VISIBLE_WORKSPACE_ROWS : void 0, selectedId, onSelect: handleSelect, onClose, side, portal: true, anchorRef: anchorRef ?? absentAnchor }), open && !addIsTheOnlyEntry && !menuIsEmpty && workspaceSnapshot.phase === `pending` && (0, react_jsx_runtime.jsx)(`div`, { className: WorkspacePicker_module_css_default.menuStatus, role: `status`, children: t2(`picker.loading`) }), renderDirectoryFlow(flowOwner), (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.Modal, { open: errorOpen, onClose: closeModal, closeLabel: t2(`close`), title: t2(`folderError.title`), footer: (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [(0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.Button, { variant: `outline`, className: WorkspacePicker_module_css_default.modalAction, onClick: closeModal, children: t2(`cancel`) }), errorRetryable && (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.Button, { variant: `primary`, className: WorkspacePicker_module_css_default.modalAction, disabled: !flowAvailable, onClick: openDirectoryFlow, children: t2(`folderError.retry`) })] }), children: (0, react_jsx_runtime.jsx)(`div`, { className: WorkspacePicker_module_css_default.modalError, role: `alert`, children: modalError }) })] });
    }
    function surfaceFlow({ t: t2, open, anchorRef, useWorkspaces, createWorkspace, useDirectoryFlow, selectedId, onPick, onClose }, renderDirectoryFlow) {
      return (0, react_jsx_runtime.jsx)(WorkspacePickFlow, { t: t2, open, anchorRef, useWorkspaces, createWorkspace, useDirectoryFlow, renderDirectoryFlow, selectedId, onPick, onClose });
    }
    function WorkspacePicker(props) {
      const { renderSlot } = props;
      return surfaceFlow(props, (owner) => renderSlot(`conversation.hero.workspace.directoryFlow`, owner));
    }
    function WorkspacePickerFactory(props) {
      const { renderSlot } = props;
      return surfaceFlow(props, (owner) => renderSlot(`workspace.picker.directoryFlow`, owner));
    }
    const SEARCH_DEBOUNCE_MS = 150;
    const SEARCH_QUERY_MAX_CODE_UNITS = 500;
    const SESSION_WATERMARK_BASE = 5;
    const SESSION_WATERMARK_AUTO_MAX = 50;
    function watermarkRows(sessions, watermark) {
      let count = 0;
      const rows = sessions.filter((session) => {
        if (session.blank) return true;
        count += 1;
        return count <= watermark;
      });
      return { rows, hiddenCount: sessions.length - rows.length };
    }
    function requiredWatermark(sessions, current, revealSessionId) {
      let index = 0;
      let required = 0;
      for (const session of sessions) {
        if (session.blank) continue;
        index += 1;
        if (index <= SESSION_WATERMARK_AUTO_MAX && (session.running || session.runningSubagentCount > 0 || session.pendingInteraction !== void 0 || session.completed || session.id === current) || session.id === revealSessionId) required = index;
      }
      return required;
    }
    function raiseWatermarks(marks, required) {
      let raised = marks;
      for (const [key, watermark] of required) if (watermark > (raised[key] ?? SESSION_WATERMARK_BASE)) raised = { ...raised, [key]: watermark };
      return raised;
    }
    function sanitizeSearchQuery(value) {
      const withoutNul = value.replaceAll(`\0`, ``);
      if (withoutNul.length <= SEARCH_QUERY_MAX_CODE_UNITS) return withoutNul;
      let end = SEARCH_QUERY_MAX_CODE_UNITS;
      const last = withoutNul.charCodeAt(end - 1);
      const next = withoutNul.charCodeAt(end);
      if (last >= 55296 && last <= 56319 && next >= 56320 && next <= 57343) end--;
      return withoutNul.slice(0, end);
    }
    function useNativeDragAcceptance(active) {
      (0, react.useEffect)(() => {
        if (!active) return;
        const acceptDrag = (event) => {
          event.preventDefault();
          if (event.dataTransfer !== null) event.dataTransfer.dropEffect = `move`;
        };
        const acceptDrop = (event) => {
          event.preventDefault();
        };
        document.addEventListener(`dragover`, acceptDrag);
        document.addEventListener(`drop`, acceptDrop);
        return () => {
          document.removeEventListener(`dragover`, acceptDrag);
          document.removeEventListener(`drop`, acceptDrop);
        };
      }, [active]);
    }
    function ViewOptionsMenu({ groupBy, orderBy, archivedFilter, onGroupPick, onOrderPick, onArchivedFilterPick, t: t2 }) {
      const [open, setOpen] = (0, react.useState)(false);
      const closeOptions = (0, react.useCallback)(() => {
        setOpen(false);
      }, []);
      const selectOption = (0, react.useCallback)((id) => {
        if (id === `workspace` || id === `workspace-tree` || id === `flat`) onGroupPick(id);
        else if (id === `manual` || id === `updated`) onOrderPick(id);
        else if (id === `hide-archived`) onArchivedFilterPick(`default`);
        else if (id === `show-archived`) onArchivedFilterPick(`show`);
        else if (id === `only-archived`) onArchivedFilterPick(`only`);
        setOpen(false);
      }, [onArchivedFilterPick, onGroupPick, onOrderPick]);
      return (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.Menu, { open, onClose: closeOptions, items: [{ type: `label`, id: `group-by`, text: t2(`groupBy.label`) }, { id: `workspace`, label: t2(`groupBy.workspace`), icon: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.IconFolderCloseRegular, {}) }, { id: `workspace-tree`, label: t2(`groupBy.workspaceTree`), icon: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.IconWorkspaceTreeOutlineRegular, {}) }, { id: `flat`, label: t2(`groupBy.flat`), icon: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.IconFlatListOutlineRegular, {}) }, { type: `separator`, id: `order-by-separator` }, { type: `label`, id: `order-by`, text: t2(`orderBy.label`) }, { id: `manual`, label: t2(`orderBy.manual`), icon: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.IconChevronsUpDownOutlineRegular, {}) }, { id: `updated`, label: t2(`orderBy.updated`), icon: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.IconClockOutlineRegular, {}) }, { type: `separator`, id: `archived-filter-separator` }, { type: `label`, id: `filter-by`, text: t2(`filterBy.label`) }, { id: `hide-archived`, label: t2(`viewOptions.hideArchived`), icon: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.IconArchiveOffOutlineRegular, {}) }, { id: `show-archived`, label: t2(`viewOptions.showArchived`), icon: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.IconQueueOutlineRegular, {}) }, { id: `only-archived`, label: t2(`viewOptions.onlyArchived`), icon: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.IconArchiveCheckOutlineRegular, {}) }], selectedIds: [groupBy, orderBy, { default: `hide-archived`, show: `show-archived`, only: `only-archived` }[archivedFilter]], onSelect: selectOption, align: `end`, dense: true, listClassName: WorkspaceBrowser_module_css_default.viewOptionsMenu, portal: true, anchor: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.Tooltip, { label: t2(`viewOptions.label`), side: `bottom`, delayMs: 500, portal: true, children: (0, react_jsx_runtime.jsx)(`button`, { type: `button`, className: clsx(WorkspaceBrowser_module_css_default.iconButton, WorkspaceBrowser_module_css_default.wide), "aria-label": t2(`viewOptions.label`), onClick: () => {
        setOpen((v2) => !v2);
      }, children: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.IconSlidersTwoOutlineRegular, {}) }) }) });
    }
    function sessionDragOrder(order, rows, drag, over) {
      const source = rows.find((row) => row.id === drag.sessionId);
      const target = rows.find((row) => row.id === over.id);
      if (source === void 0 || target === void 0 || source.blank || source.pinned !== drag.pinned || target.pinned !== drag.pinned || source.id === target.id || !order.includes(source.id)) return;
      const section = rows.filter((row) => row.pinned === drag.pinned);
      const sourceIndex = section.findIndex((row) => row.id === source.id);
      if (section.filter((row) => row.id !== source.id).findIndex((row) => row.id === target.id) + (over.half === `after` ? 1 : 0) === sourceIndex) return;
      const next = order.filter((id) => id !== source.id);
      const targetIndex = next.indexOf(target.id);
      if (targetIndex === -1) return;
      next.splice(targetIndex + (over.half === `after` ? 1 : 0), 0, source.id);
      return pinCurrentBlank(next, rows.find((row) => row.blank)?.id);
    }
    function workspaceGroupHalf(e2) {
      const rect = e2.currentTarget.getBoundingClientRect();
      return e2.clientY < rect.top + rect.height / 2 ? `before` : `after`;
    }
    function EmptySessions({ rowState, onLeaveArchivedOnly, t: t2 }) {
      const archivedOnly = rowState.archivedFilter === `only`;
      return (0, react_jsx_runtime.jsxs)(`div`, { className: WorkspaceBrowser_module_css_default.emptyState, "data-row-key": `empty`, children: [archivedOnly ? (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.IconArchiveOutlineRegular, { size: 24 }) : (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.IconQueueOutlineRegular, { size: 24 }), (0, react_jsx_runtime.jsx)(`div`, { children: archivedOnly ? t2(`empty.noneArchived`) : t2(`empty.none`) }), archivedOnly && (0, react_jsx_runtime.jsx)(`button`, { type: `button`, className: WorkspaceBrowser_module_css_default.emptyAction, onClick: onLeaveArchivedOnly, children: t2(`empty.viewOthers`) })] });
    }
    function withinGroupOf(parents, key, root) {
      for (let owner = key; owner !== void 0; owner = parents.get(owner)) if (owner === root) return true;
      return false;
    }
    function GroupProjectRow({ group, parents, dropWatermarks, setGroupExpanded, startSession, ...rest }) {
      const toggle = (0, react.useCallback)(() => {
        if (group.expanded) dropWatermarks((key) => withinGroupOf(parents, key, group.key));
        setGroupExpanded(group.key, !group.expanded);
      }, [dropWatermarks, group.expanded, group.key, parents, setGroupExpanded]);
      const create = (0, react.useCallback)((workspaceId) => {
        setGroupExpanded(group.key, true);
        startSession(workspaceId);
      }, [group.key, setGroupExpanded, startSession]);
      return (0, react_jsx_runtime.jsx)(ProjectRowItem, { ...rest, group, onToggle: toggle, onCreate: create });
    }
    function SessionTree({ list, useSessionStatus, startSession, open, workspaces, ungroupedSessionIds, rowState, onLeaveArchivedOnly, workspaceReady, animationResetKey, usePanelInfo, useSessionAccess, useWorkspaceAccess, onSessionRenameRequest, renderSlot, renderFactorySlot, useContextMenuOpener, useContextMenu, insertWorkspaceBefore, nestWorkspaces, groupExpansion, setGroupExpanded, setSessionOrder, home, t: t2, revealSessionId, onSessionRevealed, shortcuts }) {
      const panelActive = usePanelInfo((info) => info.activePanelId !== null);
      const statuses = useSessionStatus((s2) => s2);
      const current = panelActive ? void 0 : currentRowSessionId(list);
      const revealGroup = revealSessionId === void 0 || !workspaceReady ? void 0 : owningGroupKey(workspaces, revealSessionId);
      const revealSession = (0, react.useCallback)((node) => {
        onSessionRevealed(node.id);
      }, [onSessionRevealed]);
      const [storedWatermarks, setStoredWatermarks] = (0, react.useState)({});
      const [watermarkMotionKey, setWatermarkMotionKey] = (0, react.useState)(0);
      const [drag, setDrag] = (0, react.useState)(null);
      const sessionDropCommitted = (0, react.useRef)(false);
      const [workspaceDrag, setWorkspaceDrag] = (0, react.useState)(null);
      const workspaceDropCommitted = (0, react.useRef)(false);
      const nativeDragActive = drag !== null || workspaceDrag !== null;
      useNativeDragAcceptance(nativeDragActive);
      const currentGroup = current === void 0 || !workspaceReady ? void 0 : owningGroupKey(workspaces, current);
      (0, react.useEffect)(() => {
        if (current === void 0 || currentGroup === void 0 || Object.hasOwn(groupExpansion, currentGroup)) return;
        setGroupExpanded(currentGroup, true);
      }, [current, currentGroup, setGroupExpanded, groupExpansion]);
      const parents = (0, react.useMemo)(() => {
        if (!nestWorkspaces) return /* @__PURE__ */ new Map();
        const keysByPath = new Map(workspaces.map((workspace) => [workspace.path, workspace.workspaceId]));
        const paths = [...keysByPath.keys()];
        return new Map(workspaces.map((workspace) => {
          const path = owningParentFolder(workspace.path, paths);
          return [workspace.workspaceId, path === void 0 ? void 0 : keysByPath.get(path)];
        }));
      }, [nestWorkspaces, workspaces]);
      const currentAncestors = (0, react.useMemo)(() => {
        const keys = /* @__PURE__ */ new Set();
        for (let key = currentGroup === void 0 ? void 0 : parents.get(currentGroup); key !== void 0; key = parents.get(key)) keys.add(key);
        return keys;
      }, [currentGroup, parents]);
      const expandedGroups = (0, react.useMemo)(() => {
        const ancestorKeys = new Set(parents.values());
        return [...workspaces.map((workspace) => workspace.workspaceId), ``].filter((key) => groupExpansion[key] ?? ancestorKeys.has(key));
      }, [groupExpansion, parents, workspaces]);
      const childSessions = useChildSessions();
      const selectedRow = childSessions && !panelActive ? mainSessionId(list) : current;
      const groups = (0, react.useMemo)(() => deriveGroups(list, workspaces, rowState, statuses, { expandedGroups, ungroupedOrder: ungroupedSessionIds }, childSessions), [list, workspaces, rowState, statuses, expandedGroups, ungroupedSessionIds, childSessions]);
      (0, react.useEffect)(() => {
        for (let key = revealGroup; key !== void 0; key = parents.get(key)) if (groupExpansion[key] === false || key === revealGroup && groupExpansion[key] !== true) setGroupExpanded(key, true);
      }, [groupExpansion, parents, revealGroup, setGroupExpanded]);
      const baselines = new Map(groups.map((group) => [group.key, Math.max(SESSION_WATERMARK_BASE, requiredWatermark(group.sessions, current, group.key === revealGroup ? revealSessionId : void 0))]));
      const foldedKeys = new Set(groups.filter((group) => !group.expanded).map((group) => group.key));
      const underFoldedAncestor = (key) => {
        for (let owner = parents.get(key); owner !== void 0; owner = parents.get(owner)) if (foldedKeys.has(owner)) return true;
        return false;
      };
      const requiredWatermarks = new Map([...baselines].filter(([key]) => !underFoldedAncestor(key)));
      const sessionWatermarks = raiseWatermarks(storedWatermarks, requiredWatermarks);
      if (sessionWatermarks !== storedWatermarks) setStoredWatermarks((marks) => raiseWatermarks(marks, requiredWatermarks));
      const dropWatermarks = (0, react.useCallback)((drop) => {
        if (!Object.keys(storedWatermarks).some(drop)) return;
        setStoredWatermarks((marks) => Object.fromEntries(Object.entries(marks).filter(([key]) => !drop(key))));
        setWatermarkMotionKey((key) => key + 1);
      }, [storedWatermarks]);
      const now = Date.now();
      const commitSessionDrag = (activeDrag, over) => {
        if (sessionDropCommitted.current) return;
        sessionDropCommitted.current = true;
        setDrag(null);
        const group = groups.find((candidate) => candidate.key === activeDrag.accountKey);
        if (group === void 0) return;
        if (over.id === activeDrag.sessionId) return;
        const accountSessionIds = activeDrag.accountKey === `` ? ungroupedSessionIds : workspaces.find((workspace) => workspace.workspaceId === activeDrag.accountKey)?.sessionIds;
        if (accountSessionIds === void 0) return;
        const renderedSessions = watermarkRows(group.sessions, sessionWatermarks[group.key] ?? SESSION_WATERMARK_BASE).rows;
        const nextOrder = sessionDragOrder(accountSessionIds, renderedSessions, activeDrag, over);
        if (nextOrder !== void 0) setSessionOrder(activeDrag.accountKey, nextOrder);
      };
      const commitWorkspaceDrag = (activeDrag, over) => {
        if (workspaceDropCommitted.current) return;
        workspaceDropCommitted.current = true;
        setWorkspaceDrag(null);
        const owner = parents.get(activeDrag.workspaceId);
        const siblings = workspaces.filter((workspace) => parents.get(workspace.workspaceId) === owner);
        const rowIndex = siblings.findIndex((workspace) => workspace.workspaceId === over.id);
        if (rowIndex === -1) return;
        const anchor = over.half === `before` ? over.id : siblings[rowIndex + 1]?.workspaceId;
        if (anchor === activeDrag.workspaceId) return;
        const sourceIndex = siblings.findIndex((workspace) => workspace.workspaceId === activeDrag.workspaceId);
        const anchorIndex = anchor === void 0 ? siblings.length : siblings.findIndex((workspace) => workspace.workspaceId === anchor);
        if (sourceIndex !== -1 && (anchorIndex === sourceIndex || anchorIndex === sourceIndex + 1)) return;
        insertWorkspaceBefore(activeDrag.workspaceId, anchor).catch((reason) => {
          console.warn(`workspace reorder rejected:`, reason);
        });
      };
      const childrenByParent = (0, react.useMemo)(() => {
        const rendered = new Set(groups.map((group) => group.key));
        const children = /* @__PURE__ */ new Map();
        for (const group of groups) {
          let parent = parents.get(group.key);
          while (parent !== void 0 && !rendered.has(parent)) parent = parents.get(parent);
          const siblings = children.get(parent);
          if (siblings === void 0) children.set(parent, [group]);
          else siblings.push(group);
        }
        return children;
      }, [groups, parents]);
      const rootGroups = childrenByParent.get(void 0) ?? [];
      const workspaceDropAtListStart = rootGroups[0]?.workspaceId !== void 0 && workspaceDrag?.over?.id === rootGroups[0].workspaceId && workspaceDrag.over.half === `before`;
      const rowKeys = groups.length === 0 ? [`empty`] : [];
      const renderGroup = (group, depth) => {
        const workspaceId = group.workspaceId;
        const children = childrenByParent.get(group.key) ?? [];
        const compatibleDrag = workspaceDrag !== null && parents.get(workspaceDrag.workspaceId) === parents.get(group.key);
        const watermark = sessionWatermarks[group.key] ?? SESSION_WATERMARK_BASE;
        const collapsed = watermarkRows(group.sessions, baselines.get(group.key) ?? SESSION_WATERMARK_BASE);
        const visible = watermarkRows(group.sessions, watermark);
        const sessionsExpanded = visible.hiddenCount === 0;
        rowKeys.push(`workspace:${group.key}`);
        const childRows = group.expanded ? children.map((child) => renderGroup(child, depth + 1)) : [];
        const sessions = visible.rows;
        for (const node of sessions) rowKeys.push(`session:${node.id}`);
        if (collapsed.hiddenCount > 0) rowKeys.push(`overflow:${group.key}`);
        const workspaceMarker = workspaceId !== void 0 && workspaceDrag?.over?.id === workspaceId ? workspaceDrag.over.half : null;
        const workspaceDragProps = workspaceId === void 0 ? void 0 : { start: () => {
          workspaceDropCommitted.current = false;
          setWorkspaceDrag({ workspaceId, over: null });
        }, end: () => {
          if (workspaceDrag?.over !== null && workspaceDrag?.over !== void 0) commitWorkspaceDrag(workspaceDrag, workspaceDrag.over);
          else setWorkspaceDrag(null);
          workspaceDropCommitted.current = false;
        } };
        const hoverWorkspace = workspaceId === void 0 || !compatibleDrag ? void 0 : (half) => {
          setWorkspaceDrag((active) => active === null ? active : { ...active, over: { id: workspaceId, half } });
        };
        const dropWorkspace = workspaceId === void 0 || !compatibleDrag ? void 0 : (half) => {
          commitWorkspaceDrag(workspaceDrag, { id: workspaceId, half });
        };
        return (0, react_jsx_runtime.jsxs)(`div`, { style: { "--dsh-workspace-indent": `${depth * 12}px` }, className: clsx(WorkspaceBrowser_module_css_default.groupSection, workspaceMarker === `before` && WorkspaceBrowser_module_css_default.workspaceDropBefore, workspaceMarker === `after` && WorkspaceBrowser_module_css_default.workspaceDropAfter), onDragOver: workspaceDrag === null ? void 0 : (e2) => {
          e2.preventDefault();
          if (hoverWorkspace === void 0 && parents.get(group.key) !== void 0) return;
          e2.stopPropagation();
          if (hoverWorkspace === void 0) {
            e2.dataTransfer.dropEffect = `none`;
            if (workspaceDrag.over !== null) setWorkspaceDrag({ ...workspaceDrag, over: null });
          } else {
            e2.dataTransfer.dropEffect = `move`;
            hoverWorkspace(workspaceGroupHalf(e2));
          }
        }, onDrop: workspaceDrag === null ? void 0 : (e2) => {
          e2.preventDefault();
          if (dropWorkspace === void 0 && parents.get(group.key) !== void 0) return;
          e2.stopPropagation();
          if (dropWorkspace === void 0) {
            workspaceDropCommitted.current = true;
            setWorkspaceDrag(null);
          } else dropWorkspace(workspaceGroupHalf(e2));
        }, children: [(0, react_jsx_runtime.jsx)(GroupProjectRow, { newShortcut: shortcuts.find((row) => row.id === `session.new`), group, renderFactorySlot, useContextMenu, useContextMenuOpener, useWorkspaceAccess, containsCurrentDescendant: currentAncestors.has(group.key), home, t: t2, parents, dropWatermarks, setGroupExpanded, startSession, drag: workspaceDragProps }), childRows.length > 0 && (0, react_jsx_runtime.jsx)(`div`, { role: `group`, children: childRows }), sessions.map((node) => {
          const sameGroupDrag = drag !== null && drag.accountKey === group.key;
          const compatibleTarget = sameGroupDrag && drag.pinned === node.pinned;
          const normalizeHalf = (half) => node.blank ? `after` : half;
          const dragProps = { start: () => {
            sessionDropCommitted.current = false;
            setDrag({ accountKey: group.key, sessionId: node.id, pinned: node.pinned, over: null });
          }, active: compatibleTarget, marker: sameGroupDrag && drag.over?.id === node.id ? drag.over.half : null, hover: (half) => {
            setDrag((d2) => d2 === null ? d2 : { ...d2, over: { id: node.id, half: normalizeHalf(half) } });
          }, drop: (half) => {
            if (drag === null) return;
            commitSessionDrag(drag, { id: node.id, half: normalizeHalf(half) });
          }, end: (claimed) => {
            if (!claimed && drag?.over !== null && drag?.over !== void 0) commitSessionDrag(drag, drag.over);
            else setDrag(null);
            sessionDropCommitted.current = false;
          } };
          return (0, react_jsx_runtime.jsx)(Branch, { Row: SessionNodeItem, node, currentId: selectedRow, now, onOpen: open, onRenameRequest: onSessionRenameRequest, renderSlot, renderFactorySlot, useContextMenu, useContextMenuOpener, onReveal: node.id === revealSessionId && group.key === revealGroup ? revealSession : void 0, drag: dragProps, home, useSessionAccess, t: t2 }, node.id);
        }), collapsed.hiddenCount > 0 && (0, react_jsx_runtime.jsx)(`button`, { type: `button`, className: WorkspaceBrowser_module_css_default.sessionOverflowButton, "data-row-key": `overflow:${group.key}`, "aria-expanded": sessionsExpanded, onClick: () => {
          if (sessionsExpanded) {
            dropWatermarks((key) => key === group.key);
            return;
          }
          setStoredWatermarks((marks) => ({ ...marks, [group.key]: visible.hiddenCount <= SESSION_WATERMARK_BASE ? Infinity : watermark + SESSION_WATERMARK_BASE }));
          setWatermarkMotionKey((key) => key + 1);
        }, children: sessionsExpanded ? t2(`sessions.collapse`) : t2(`sessions.expand`, { n: visible.hiddenCount }) })] }, group.key);
      };
      const groupRows = rootGroups.map((group) => renderGroup(group, 0));
      return (0, react_jsx_runtime.jsxs)(_deepseek_ai_dsh_client_ui_primitives_client.HoverCardGroup, { className: clsx(WorkspaceBrowser_module_css_default.treeBody, WorkspaceBrowser_module_css_default.wide), children: [workspaceDropAtListStart && (0, react_jsx_runtime.jsx)(`span`, { className: WorkspaceBrowser_module_css_default.listTopDropIndicator, "aria-hidden": `true` }), (0, react_jsx_runtime.jsxs)(_deepseek_ai_dsh_client_ui_primitives_client.AnimatedRows, { className: clsx(WorkspaceBrowser_module_css_default.list, workspaceDropAtListStart && WorkspaceBrowser_module_css_default.listTopDropActive), role: `tree`, label: t2(`section.sessions`), rowKeys, ready: list.phase === `ready` && workspaceReady && !nativeDragActive, resetKey: JSON.stringify([animationResetKey, watermarkMotionKey]), children: [groups.length === 0 && (0, react_jsx_runtime.jsx)(EmptySessions, { rowState, onLeaveArchivedOnly, t: t2 }), groupRows] })] });
    }
    function FlatList({ list, sessionIds, rowState, onLeaveArchivedOnly, useSessionStatus, useSessionAccess, open, onSessionRenameRequest, usePanelInfo, setSessionOrder, workspaceReady, animationResetKey, revealSessionId, onSessionRevealed, renderSlot, renderFactorySlot, useContextMenuOpener, useContextMenu, home, t: t2 }) {
      const revealSession = (0, react.useCallback)((node) => {
        onSessionRevealed(node.id);
      }, [onSessionRevealed]);
      const panelActive = usePanelInfo((info) => info.activePanelId !== null);
      const statuses = useSessionStatus((s2) => s2);
      const rows = (0, react.useMemo)(() => deriveFlat(list, sessionIds, rowState, statuses), [list, sessionIds, rowState, statuses]);
      const [drag, setDrag] = (0, react.useState)(null);
      const dropCommitted = (0, react.useRef)(false);
      useNativeDragAcceptance(drag !== null);
      const currentId = panelActive ? void 0 : currentRowSessionId(list);
      const commitDrag = (activeDrag, over) => {
        if (dropCommitted.current) return;
        dropCommitted.current = true;
        setDrag(null);
        const nextOrder = sessionDragOrder(sessionIds, rows, activeDrag, over);
        if (nextOrder !== void 0) setSessionOrder(FLAT_SESSION_ORDER_KEY, nextOrder);
      };
      const now = Date.now();
      return (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.HoverCardGroup, { className: clsx(WorkspaceBrowser_module_css_default.treeBody, WorkspaceBrowser_module_css_default.wide), children: (0, react_jsx_runtime.jsxs)(_deepseek_ai_dsh_client_ui_primitives_client.AnimatedRows, { className: clsx(WorkspaceBrowser_module_css_default.list, WorkspaceBrowser_module_css_default.flatList), role: `tree`, label: t2(`section.sessions`), rowKeys: rows.length === 0 ? [`empty`] : rows.map((row) => `session:${row.id}`), ready: list.phase === `ready` && workspaceReady && drag === null, resetKey: animationResetKey, children: [rows.length === 0 && (0, react_jsx_runtime.jsx)(EmptySessions, { rowState, onLeaveArchivedOnly, t: t2 }), rows.map((node) => {
        const active = drag !== null && drag.pinned === node.pinned;
        const normalizeHalf = (half) => node.blank ? `after` : half;
        return (0, react_jsx_runtime.jsx)(SessionNodeItem, { node, currentId, now, onOpen: open, onRenameRequest: onSessionRenameRequest, renderSlot, renderFactorySlot, useContextMenu, useContextMenuOpener, onReveal: node.id === revealSessionId ? revealSession : void 0, useSessionAccess, drag: { start: () => {
          dropCommitted.current = false;
          setDrag({ accountKey: FLAT_SESSION_ORDER_KEY, sessionId: node.id, pinned: node.pinned, over: null });
        }, active, marker: active && drag.over?.id === node.id ? drag.over.half : null, hover: (half) => {
          setDrag((current) => current === null ? current : { ...current, over: { id: node.id, half: normalizeHalf(half) } });
        }, drop: (half) => {
          if (drag !== null) commitDrag(drag, { id: node.id, half: normalizeHalf(half) });
        }, end: (claimed) => {
          if (!claimed && drag?.over !== null && drag?.over !== void 0) commitDrag(drag, drag.over);
          else setDrag(null);
          dropCommitted.current = false;
        } }, home, t: t2 }, node.id);
      })] }) });
    }
    const ARCHIVED_SEARCH = { default: `exclude`, show: `include`, only: `only` };
    function SearchResults({ useSessions, useSessionStatus, open, onUnarchive, workspaces, archivedSessionIds, archivedFilter, query, remote, resultLimit, showMore, usePanelInfo, useSessionAccess, renderSlot, home, t: t2 }) {
      const panelActive = usePanelInfo((info) => info.activePanelId !== null);
      const list = useSessions((s2) => s2);
      const statuses = useSessionStatus((s2) => s2);
      const currentRemote = remote.query === query ? remote : { query, status: `loading`, items: [], hasMore: false, complete: true };
      const [built, setBuilt] = (0, react.useState)(() => ({ list, workspaces, archivedSessionIds, archivedFilter, index: sessionSearchIndex(list, workspaces, archivedSessionIds, archivedFilter) }));
      let index = built.index;
      if (built.list !== list || built.workspaces !== workspaces || built.archivedSessionIds !== archivedSessionIds || built.archivedFilter !== archivedFilter) {
        index = sessionSearchIndex(list, workspaces, archivedSessionIds, archivedFilter, built.index);
        setBuilt({ list, workspaces, archivedSessionIds, archivedFilter, index });
      }
      const local = (0, react.useMemo)(() => matchSessionMetadata(index, query), [index, query]);
      const results = (0, react.useMemo)(() => deriveSearchResults(local, statuses, currentRemote, resultLimit), [local, statuses, currentRemote, resultLimit]);
      const now = Date.now();
      const loading = currentRemote.status === `loading`;
      const indexing = !currentRemote.complete && (currentRemote.progress?.state ?? `indexing`) === `indexing`;
      const skeleton = (loading || indexing || results.hasMore) && (0, react_jsx_runtime.jsxs)(`span`, { className: WorkspaceBrowser_module_css_default.skeletonRow, "aria-hidden": `true`, children: [(0, react_jsx_runtime.jsx)(`span`, { className: WorkspaceBrowser_module_css_default.skeletonDot }), (0, react_jsx_runtime.jsxs)(`span`, { className: WorkspaceBrowser_module_css_default.skeletonBars, children: [(0, react_jsx_runtime.jsx)(`span`, { className: WorkspaceBrowser_module_css_default.skeletonBar }), (0, react_jsx_runtime.jsx)(`span`, { className: clsx(WorkspaceBrowser_module_css_default.skeletonBar, WorkspaceBrowser_module_css_default.skeletonBarWide) })] })] });
      const currentId = panelActive ? void 0 : currentRowSessionId(list);
      const more = (0, react.useRef)(null);
      const moreShown = !loading && results.hasMore;
      (0, react.useEffect)(() => {
        if (!moreShown) return;
        const area = more.current?.closest(`[data-sidebar-list-area]`);
        if (area == null) return;
        const reachBottom = () => {
          if (area.ownerDocument.activeElement === more.current) return;
          if (area.scrollTop > 0 && Math.ceil(area.scrollTop + area.clientHeight) >= area.scrollHeight) showMore();
        };
        area.addEventListener(`scroll`, reachBottom, { passive: true });
        return () => {
          area.removeEventListener(`scroll`, reachBottom);
        };
      }, [moreShown, showMore]);
      return (0, react_jsx_runtime.jsx)(`div`, { className: clsx(WorkspaceBrowser_module_css_default.treeBody, WorkspaceBrowser_module_css_default.wide), children: (0, react_jsx_runtime.jsxs)(`div`, { className: WorkspaceBrowser_module_css_default.list, children: [(0, react_jsx_runtime.jsx)(`div`, { className: WorkspaceBrowser_module_css_default.searchTree, role: `tree`, "aria-label": t2(`search.results.aria`), children: results.items.map((result) => (0, react_jsx_runtime.jsx)(SearchResultItem, { result, query, currentId, onOpen: open, onUnarchive, useSessionAccess, now, renderSlot, home, t: t2 }, result.id)) }), moreShown ? (0, react_jsx_runtime.jsx)(`button`, { ref: more, type: `button`, className: WorkspaceBrowser_module_css_default.searchMore, "aria-label": t2(`search.more`), onClick: showMore, children: (0, react_jsx_runtime.jsx)(`span`, { className: WorkspaceBrowser_module_css_default.skeletonPulse, children: skeleton }) }) : skeleton && (0, react_jsx_runtime.jsxs)(`div`, { role: `status`, className: clsx(WorkspaceBrowser_module_css_default.searchTail, WorkspaceBrowser_module_css_default.skeletonPulse), "aria-label": t2(`search.pending`), children: [skeleton, results.items.length === 0 && skeleton] }), !skeleton && results.items.length === 0 && currentRemote.status === `unavailable` && (0, react_jsx_runtime.jsx)(`div`, { className: WorkspaceBrowser_module_css_default.empty, children: t2(`search.metadataOnly`) }), !skeleton && results.items.length === 0 && (currentRemote.status === `ready` || currentRemote.status === `error`) && (0, react_jsx_runtime.jsx)(`div`, { className: WorkspaceBrowser_module_css_default.empty, children: t2(`search.noMatches`) })] }) });
    }
    function WorkspaceBrowser({ wide, collapsed, usePanelInfo, expandSidebar, useSectionScroller, useSessions, useSessionStatus, useSessionAccess, useWorkspaceAccess, useWorkspaces, useStore, actions, startSession, open, requestSessionRename, notifyArchivedNotOpenable, useWorkspaceActionRequest, settleWorkspaceAction, deleteWorkspace, insertWorkspaceBefore, unarchiveSession, createWorkspace, searchSessions, searchResultLimit, useDirectoryFlow, useHeaderActionCount, useHostInfo, useSearchRetryMs, useSearchRetryMaxMs, useShortcuts, useWorkspaceShortcuts, requestSearch, requestAddWorkspace, closeAddWorkspace, setDirectoryBusy, renderSlot, renderFactorySlot, useContextMenuOpener, useContextMenu, t: t2 }) {
      const home = useHostInfo((info) => info.home);
      const searchRetryMs = useSearchRetryMs((ms) => ms);
      const searchRetryMaxMs = useSearchRetryMaxMs((ms) => ms);
      const shortcuts = useShortcuts((rows) => rows);
      const searchShortcut = shortcuts.find((row) => row.id === `session.search`);
      const addShortcut = shortcuts.find((row) => row.id === `workspace.add`);
      const shortcutState = useWorkspaceShortcuts((state) => state);
      const list = useSessions((state) => state);
      const storedWorkspaces = useWorkspaces((state) => state.items);
      const defaultWorkspaceName = t2(`workspace.defaultName`);
      const workspaces = (0, react.useMemo)(() => storedWorkspaces.map((workspace) => ({ ...workspace, title: workspaceDisplayTitle(workspace.title, defaultWorkspaceName) })), [storedWorkspaces, defaultWorkspaceName]);
      const workspacePhase = useWorkspaces((state) => state.phase);
      const workspaceStreamState = useWorkspaces((state) => state.state);
      const archivedSessionIds = useWorkspaces((state) => state.archivedSessionIds);
      const pinnedSessionIds = useWorkspaces((state) => state.pinnedSessionIds);
      const directoryFlowAvailable = useDirectoryFlow((occupied) => occupied);
      const headerActionCount = useHeaderActionCount((count) => count);
      const headerActions = wide ? headerActionCount : 0;
      const groupBy = useStore((s2) => s2.groupBy);
      const orderBy = useStore((s2) => s2.orderBy);
      const archivedFilter = useStore((s2) => s2.archivedFilter ?? `default`);
      const groupExpansion = useStore((s2) => s2.groupExpansion);
      const sessionOrderByAccount = useStore((s2) => s2.sessionOrderByAccount);
      const guardedOpen = (0, react.useCallback)((sessionId) => {
        if (archivedSessionIds.includes(sessionId)) {
          notifyArchivedNotOpenable();
          return;
        }
        open(sessionId);
      }, [archivedSessionIds, notifyArchivedNotOpenable, open]);
      const leaveArchivedOnly = (0, react.useCallback)(() => {
        actions.setArchivedFilter(`default`);
      }, [actions]);
      const workspaceReady = workspacePhase === `ready` && workspaceStreamState !== `loading`;
      const currentRowId = currentRowSessionId(list);
      const currentBlank = currentRowId !== void 0 && list.byId[currentRowId]?.blank === true ? currentRowId : void 0;
      const ungroupedMemberIds = (0, react.useMemo)(() => {
        const accounted = new Set(workspaces.flatMap((workspace) => workspace.sessionIds));
        return list.ids.filter((id) => list.byId[id] !== void 0 && !accounted.has(id));
      }, [list, workspaces]);
      const orderState = (0, react.useMemo)(() => ({ pinnedSessionIds, archivedSessionIds }), [archivedSessionIds, pinnedSessionIds]);
      const rowState = (0, react.useMemo)(() => ({ ...orderState, archivedFilter }), [orderState, archivedFilter]);
      const flatMemberIds = (0, react.useMemo)(() => sessionMemberIds(list), [list]);
      const orderedWorkspaces = (0, react.useMemo)(() => workspaces.map((workspace) => {
        const memberIds = workspace.sessionIds;
        const baseOrder = orderBy === `updated` ? orderByRecency(memberIds, list.byId) : reconcileManualOrder(memberIds, sessionOrderByAccount[workspace.workspaceId], list.byId, orderState);
        return { ...workspace, sessionIds: pinCurrentBlank(baseOrder, currentBlank !== void 0 && memberIds.includes(currentBlank) ? currentBlank : void 0) };
      }), [currentBlank, list.byId, orderBy, orderState, sessionOrderByAccount, workspaces]);
      const orderedUngroupedSessionIds = (0, react.useMemo)(() => {
        return pinCurrentBlank(orderBy === `updated` ? orderByRecency(ungroupedMemberIds, list.byId) : reconcileManualOrder(ungroupedMemberIds, sessionOrderByAccount[``], list.byId, orderState), currentBlank !== void 0 && ungroupedMemberIds.includes(currentBlank) ? currentBlank : void 0);
      }, [currentBlank, list.byId, orderBy, orderState, sessionOrderByAccount, ungroupedMemberIds]);
      const orderedFlatSessionIds = (0, react.useMemo)(() => {
        return pinCurrentBlank(orderBy === `updated` ? orderByRecency(flatMemberIds, list.byId) : reconcileManualOrder(flatMemberIds, sessionOrderByAccount[FLAT_SESSION_ORDER_KEY], list.byId, orderState), currentBlank !== void 0 && flatMemberIds.includes(currentBlank) ? currentBlank : void 0);
      }, [currentBlank, flatMemberIds, list.byId, orderBy, orderState, sessionOrderByAccount]);
      const activeSessionOrders = (0, react.useMemo)(() => Object.fromEntries([...orderedWorkspaces.map((workspace) => [workspace.workspaceId, workspace.sessionIds]), [``, orderedUngroupedSessionIds], [FLAT_SESSION_ORDER_KEY, orderedFlatSessionIds]]), [orderedFlatSessionIds, orderedUngroupedSessionIds, orderedWorkspaces]);
      (0, react.useEffect)(() => {
        if (workspacePhase !== `ready`) return;
        actions.retainAccountKeys([``, FLAT_SESSION_ORDER_KEY, ...workspaces.map((workspace) => workspace.workspaceId)]);
      }, [actions.retainAccountKeys, workspacePhase, workspaces]);
      (0, react.useEffect)(() => {
        if (list.phase !== `ready` || workspaceReady || orderBy !== `manual` || currentBlank === void 0) return;
        const changed = {};
        for (const [key, ids] of Object.entries(activeSessionOrders)) {
          if (key !== `__flat_session_order__` && workspacePhase !== `ready`) continue;
          const saved = sessionOrderByAccount[key] ?? [];
          if (ids[0] !== currentBlank || saved[0] === currentBlank) continue;
          changed[key] = [currentBlank, ...saved.filter((id) => id !== currentBlank)];
        }
        if (Object.keys(changed).length > 0) actions.syncSessionOrders(changed);
      }, [actions.syncSessionOrders, activeSessionOrders, currentBlank, list.phase, orderBy, sessionOrderByAccount, workspacePhase, workspaceReady]);
      (0, react.useEffect)(() => {
        if (list.phase !== `ready` || !workspaceReady || orderBy !== `manual` || currentBlank === void 0) return;
        if (Object.entries(activeSessionOrders).some(([key, ids]) => ids[0] === currentBlank && sessionOrderByAccount[key]?.[0] !== currentBlank)) actions.syncSessionOrders(activeSessionOrders);
      }, [actions.syncSessionOrders, activeSessionOrders, currentBlank, list.phase, orderBy, sessionOrderByAccount, workspaceReady]);
      const saveSessionOrder = (0, react.useCallback)((accountKey, order) => {
        actions.setSessionOrder(accountKey, order, activeSessionOrders);
      }, [actions, activeSessionOrders]);
      const [query, setQuery] = (0, react.useState)(``);
      const [searchExpanded, setSearchExpanded] = (0, react.useState)(false);
      const [searchSpacingMotionEnabled, setSearchSpacingMotionEnabled] = (0, react.useState)(false);
      const [lastSearchRequest, setLastSearchRequest] = (0, react.useState)(0);
      if (lastSearchRequest !== shortcutState.searchRequest) {
        setLastSearchRequest(shortcutState.searchRequest);
        if (shortcutState.searchRequest !== 0) {
          setSearchExpanded(true);
          setSearchSpacingMotionEnabled(wide);
        }
      }
      if (!wide && searchSpacingMotionEnabled) setSearchSpacingMotionEnabled(false);
      const changeSearchExpanded = (0, react.useCallback)((expanded) => {
        setSearchSpacingMotionEnabled(wide);
        setSearchExpanded(expanded);
      }, [wide]);
      const [revealSessionId, setRevealSessionId] = (0, react.useState)(void 0);
      const normalizedQuery = sanitizeSearchQuery(query).trim();
      const [remoteSearch, setRemoteSearch] = (0, react.useState)({ query: ``, status: `idle`, items: [], hasMore: false, complete: true });
      const searchRoot = (0, react.useRef)(null);
      const searchInput = (0, react.useRef)(null);
      const { bindScrollerRef } = useSectionScroller();
      const focusSearch = (0, react.useCallback)(() => {
        searchInput.current?.focus({ preventScroll: true });
      }, []);
      const wsPickerOpen = shortcutState.addRequested;
      const wsPlusRef = (0, react.useRef)(null);
      const pickFlow = (0, react.useRef)(null);
      const addWorkspace = (0, react.useCallback)(async (path) => await pickFlow.current?.adopt(path) ?? false, []);
      const workspaceActionRequest = useWorkspaceActionRequest((value) => value);
      const openSearchResult = (0, react.useCallback)((sessionId) => {
        if (archivedSessionIds.includes(sessionId)) {
          notifyArchivedNotOpenable();
          return;
        }
        setRevealSessionId(sessionId);
        setQuery(``);
        changeSearchExpanded(false);
        open(sessionId);
      }, [archivedSessionIds, changeSearchExpanded, notifyArchivedNotOpenable, open]);
      const acknowledgeSessionReveal = (0, react.useCallback)((sessionId) => {
        setRevealSessionId((current) => current === sessionId ? void 0 : current);
      }, []);
      (0, react.useEffect)(() => {
        if (normalizedQuery !== ``) setRevealSessionId(void 0);
      }, [normalizedQuery]);
      const searchFocusPending = (0, react.useRef)(false);
      (0, react.useEffect)(() => {
        searchFocusPending.current = searchExpanded;
      }, [searchExpanded]);
      (0, react.useEffect)(() => {
        if (shortcutState.searchRequest === 0) return;
        closeAddWorkspace();
        if (!wide || searchInput.current?.closest(`[inert]`)) {
          searchFocusPending.current = true;
          expandSidebar();
        } else focusSearch();
      }, [shortcutState.searchRequest, focusSearch]);
      (0, react.useEffect)(() => {
        if (!wide || collapsed || !searchExpanded || !searchFocusPending.current) return;
        searchFocusPending.current = false;
        focusSearch();
      }, [wide, collapsed, searchExpanded, focusSearch]);
      (0, react.useEffect)(() => {
        if (!wide || !searchExpanded) return;
        const onClick = (event) => {
          if (searchRoot.current?.contains(event.target) === true) return;
          searchInput.current?.blur();
          if (normalizedQuery !== ``) return;
          changeSearchExpanded(false);
        };
        document.addEventListener(`click`, onClick, true);
        return () => {
          document.removeEventListener(`click`, onClick, true);
        };
      }, [normalizedQuery, wide, searchExpanded, changeSearchExpanded]);
      const archivedSearch = ARCHIVED_SEARCH[archivedFilter];
      const searchedArchive = archivedSearch === `include` ? void 0 : archivedSessionIds;
      const scope = (0, react.useMemo)(() => ({ normalizedQuery, archivedSearch, searchedArchive, collapsed }), [normalizedQuery, archivedSearch, searchedArchive, collapsed]);
      const [page, setPage] = (0, react.useState)({ scope, limit: searchResultLimit });
      if (page.scope !== scope) setPage({ scope, limit: searchResultLimit });
      const { before } = page;
      const showMore = (0, react.useCallback)(() => {
        const fetch2 = remoteSearch.hasMore && remoteSearch.items.length <= page.limit;
        setPage({ scope, limit: page.limit + searchResultLimit, before: fetch2 ? remoteSearch.items : before });
      }, [scope, page.limit, searchResultLimit, before, remoteSearch]);
      (0, react.useEffect)(() => {
        if (collapsed || normalizedQuery === ``) {
          setRemoteSearch({ query: ``, status: `idle`, items: [], hasMore: false, complete: true });
          return;
        }
        const controller = new AbortController();
        const base = { query: normalizedQuery };
        const expanded = before !== void 0;
        setRemoteSearch((previous) => expanded ? { ...previous, status: `loading` } : { ...base, status: `loading`, items: [], hasMore: false, complete: true });
        const seen2 = before?.map((item) => item.sessionId);
        let windowItems = [];
        const run = async (refresh) => {
          const fresh = /* @__PURE__ */ new Map();
          const frames = searchSessions({ ...base, archived: archivedSearch, ...seen2 ? { expanded: true, seen: seen2 } : {}, ...refresh || expanded ? { continuation: true } : {} }, controller.signal);
          for await (const frame of frames) {
            if (controller.signal.aborted) return true;
            if (frame.type === `matches`) {
              for (const item of frame.items) fresh.set(item.sessionId, item);
              if (!refresh && !expanded) setRemoteSearch({ ...base, status: `loading`, items: [...fresh.values()], hasMore: false, complete: true });
            } else {
              const retained = [];
              for (const item of windowItems) {
                const updated = fresh.get(item.sessionId);
                if (updated) {
                  retained.push(updated);
                  fresh.delete(item.sessionId);
                }
              }
              windowItems = [...retained, ...fresh.values()];
              setRemoteSearch({ ...base, status: frame.available ? `ready` : `unavailable`, items: [...before ?? [], ...windowItems], complete: frame.complete, progress: frame.progress, hasMore: frame.hasMore && windowItems.length > 0 });
              return frame.complete || frame.progress !== void 0 && frame.progress.state !== `indexing`;
            }
          }
          return true;
        };
        let timer = 0;
        const retry = searchRetryMs === void 0 || searchRetryMaxMs === void 0 ? void 0 : { delay: Math.min(searchRetryMs, searchRetryMaxMs), max: searchRetryMaxMs };
        const schedule = (refresh, delay) => {
          timer = window.setTimeout(() => {
            run(refresh).then((complete) => {
              if (complete || controller.signal.aborted || retry === void 0) return;
              schedule(true, retry.delay);
              retry.delay = Math.min(retry.delay * 2, retry.max);
            }, () => {
              if (controller.signal.aborted) return;
              setRemoteSearch((previous) => ({ ...previous, status: `error`, complete: true, hasMore: false }));
            });
          }, delay);
        };
        schedule(false, expanded ? 0 : SEARCH_DEBOUNCE_MS);
        return () => {
          window.clearTimeout(timer);
          controller.abort();
        };
      }, [collapsed, normalizedQuery, archivedSearch, searchedArchive, before, searchSessions, searchRetryMs, searchRetryMaxMs]);
      const onSessionUnarchive = (0, react.useCallback)((sessionId) => {
        unarchiveSession(sessionId).catch((reason) => {
          console.warn(`session unarchive rejected:`, reason);
        });
      }, [unarchiveSession]);
      const pickOrder = (0, react.useCallback)((mode) => {
        actions.setOrderBy(mode, activeSessionOrders);
      }, [actions, activeSessionOrders]);
      const renderDirectoryFlow = (0, react.useCallback)((owner) => renderSlot(`sidebar.workspaces.directoryFlow`, owner), [renderSlot]);
      const pickWorkspace = (0, react.useCallback)((workspaceId) => {
        closeAddWorkspace();
        startSession(workspaceId, { clearPreviousDraft: false });
      }, [closeAddWorkspace, startSession]);
      const closePicker = (0, react.useCallback)(() => {
        closeAddWorkspace();
      }, [closeAddWorkspace]);
      return (0, react_jsx_runtime.jsxs)(`div`, { className: clsx(WorkspaceBrowser_module_css_default.root, !wide && WorkspaceBrowser_module_css_default.rail), children: [(0, react_jsx_runtime.jsxs)(`div`, { className: clsx(WorkspaceBrowser_module_css_default.sectionHeader, wide && searchSpacingMotionEnabled && WorkspaceBrowser_module_css_default.searchSpacingMotion), "data-sidebar-workspace-header": ``, children: [wide && (0, react_jsx_runtime.jsx)(`span`, { className: clsx(WorkspaceBrowser_module_css_default.sectionLabel, WorkspaceBrowser_module_css_default.wide, searchExpanded && WorkspaceBrowser_module_css_default.sectionLabelHidden), children: groupBy === `flat` ? t2(`section.sessions`) : t2(`section.workspaces`) }), wide && (0, react_jsx_runtime.jsx)(`div`, { className: clsx(WorkspaceBrowser_module_css_default.searchSlot, searchExpanded && WorkspaceBrowser_module_css_default.searchSlotExpanded), children: (0, react_jsx_runtime.jsxs)(`div`, { ref: searchRoot, className: clsx(WorkspaceBrowser_module_css_default.search, searchExpanded && WorkspaceBrowser_module_css_default.searchExpanded), onClick: () => {
        closeAddWorkspace();
        changeSearchExpanded(true);
        focusSearch();
      }, children: [(0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.Tooltip, { label: t2(`search`), shortcutKeys: searchShortcut?.keys, side: `bottom`, delayMs: 500, disabled: searchExpanded, portal: true, children: (0, react_jsx_runtime.jsx)(`button`, { type: `button`, className: WorkspaceBrowser_module_css_default.searchButton, "aria-label": t2(`search.sessions.aria`), "aria-keyshortcuts": searchShortcut?.aria, "aria-expanded": searchExpanded, onClick: () => {
        requestSearch();
      }, children: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.IconSearchOutlineRegular, { size: searchExpanded ? 11 : 14 }) }) }), (0, react_jsx_runtime.jsx)(`input`, { ref: searchInput, className: WorkspaceBrowser_module_css_default.searchInput, type: `text`, placeholder: t2(`search.placeholder`), maxLength: SEARCH_QUERY_MAX_CODE_UNITS, value: query, tabIndex: searchExpanded ? 0 : -1, onChange: (e2) => {
        setQuery(sanitizeSearchQuery(e2.target.value));
      }, onKeyDown: (e2) => {
        if (e2.key !== `Escape`) return;
        setQuery(``);
        changeSearchExpanded(false);
      } }), searchExpanded && (0, react_jsx_runtime.jsx)(`button`, { type: `button`, className: WorkspaceBrowser_module_css_default.clearButton, "aria-label": t2(`search.clear`), onClick: (e2) => {
        e2.stopPropagation();
        setQuery(``);
        changeSearchExpanded(false);
      }, children: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.IconCloseFillRegular, {}) })] }) }), (0, react_jsx_runtime.jsxs)(`div`, { className: clsx(WorkspaceBrowser_module_css_default.headerActions, wide && searchExpanded && WorkspaceBrowser_module_css_default.headerActionsHidden), children: [wide && (0, react_jsx_runtime.jsx)(ViewOptionsMenu, { groupBy, orderBy, archivedFilter, onGroupPick: actions.setGroupBy, onOrderPick: pickOrder, onArchivedFilterPick: actions.setArchivedFilter, t: t2 }), directoryFlowAvailable && (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.Tooltip, { label: t2(`workspace.add`), shortcutKeys: addShortcut?.keys, side: `bottom`, delayMs: 500, portal: true, children: (0, react_jsx_runtime.jsx)(`button`, { ref: wsPlusRef, type: `button`, className: WorkspaceBrowser_module_css_default.iconButton, "aria-label": t2(`workspace.add`), "aria-keyshortcuts": addShortcut?.aria, onClick: () => {
        requestAddWorkspace();
      }, children: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.IconProjectAddOutlineRegular, { size: wide ? 16 : 18 }) }) })] }), headerActions > 0 && (0, react_jsx_runtime.jsx)(`div`, { className: clsx(WorkspaceBrowser_module_css_default.headerActions, WorkspaceBrowser_module_css_default.headerActionList, searchExpanded && WorkspaceBrowser_module_css_default.headerActionsHidden), style: { "--workspace-header-action-count": headerActions }, children: renderSlot(`sidebar.workspaces.header.action`, { busy: shortcutState.directoryBusy, addWorkspace }) }), (0, react_jsx_runtime.jsx)(WorkspacePickFlow, { t: t2, open: wsPickerOpen, anchorRef: wsPlusRef, useWorkspaces, createWorkspace, useDirectoryFlow, renderDirectoryFlow, addOnly: true, ref: pickFlow, onBusyChange: setDirectoryBusy, side: `right`, onPick: pickWorkspace, onClose: closePicker })] }), !wide && (0, react_jsx_runtime.jsx)(`div`, { className: WorkspaceBrowser_module_css_default.search, children: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.Tooltip, { label: t2(`search`), shortcutKeys: searchShortcut?.keys, portal: true, children: (0, react_jsx_runtime.jsx)(`button`, { type: `button`, className: WorkspaceBrowser_module_css_default.searchButton, "aria-label": t2(`search.sessions.aria`), "aria-keyshortcuts": searchShortcut?.aria, onClick: () => {
        requestSearch();
      }, children: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.IconSearchOutlineRegular, { size: 18 }) }) }) }), (0, react_jsx_runtime.jsxs)(`div`, { ref: wide ? bindScrollerRef : void 0, className: clsx(WorkspaceBrowser_module_css_default.listArea, collapsed && WorkspaceBrowser_module_css_default.collapsing), "data-sidebar-list-area": ``, children: [wide && normalizedQuery !== `` && (0, react_jsx_runtime.jsx)(SearchResults, { usePanelInfo, useSessionAccess, useSessions, useSessionStatus, open: openSearchResult, onUnarchive: onSessionUnarchive, workspaces, archivedSessionIds, archivedFilter, query: normalizedQuery, remote: remoteSearch, resultLimit: page.limit, showMore, renderSlot, home, t: t2 }), wide && normalizedQuery === `` && (groupBy === `flat` ? (0, react_jsx_runtime.jsx)(FlatList, { useSessionAccess, usePanelInfo, list, sessionIds: orderedFlatSessionIds, rowState, onLeaveArchivedOnly: leaveArchivedOnly, workspaceReady, animationResetKey: `${groupBy}/${orderBy}/${archivedFilter}`, useSessionStatus, open: guardedOpen, onSessionRenameRequest: requestSessionRename, renderSlot, renderFactorySlot, useContextMenu, useContextMenuOpener, setSessionOrder: saveSessionOrder, revealSessionId, onSessionRevealed: acknowledgeSessionReveal, home, t: t2 }) : (0, react_jsx_runtime.jsx)(SessionTree, { useSessionAccess, useWorkspaceAccess, usePanelInfo, list, shortcuts, useSessionStatus, onSessionRenameRequest: requestSessionRename, renderSlot, renderFactorySlot, useContextMenu, useContextMenuOpener, workspaces: orderedWorkspaces, ungroupedSessionIds: orderedUngroupedSessionIds, workspaceReady, nestWorkspaces: groupBy === `workspace-tree`, animationResetKey: `${groupBy}/${orderBy}/${archivedFilter}`, groupExpansion, setGroupExpanded: actions.setGroupExpanded, setSessionOrder: saveSessionOrder, rowState, onLeaveArchivedOnly: leaveArchivedOnly, startSession, open: guardedOpen, insertWorkspaceBefore, revealSessionId, onSessionRevealed: acknowledgeSessionReveal, home, t: t2 }))] }), workspaceActionRequest !== null && (0, react_jsx_runtime.jsx)(WorkspaceDialogs, { request: workspaceActionRequest, workspaces, deleteWorkspace, settleWorkspaceAction, t: t2 }, `${workspaceActionRequest.action}/${workspaceActionRequest.workspaceId}`)] });
    }
    function ArchiveSessionRowButton({ sessionId, useArchived, useSessionAccess, archiveSession, unarchiveSession, t: t2 }) {
      const archived = useArchived((set) => set.has(sessionId));
      if (!useSessionAccess(sessionId, archived ? `workspace/unarchiveSession` : `workspace/archiveSession`)) return null;
      return (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.Tooltip, { label: t2(archived ? `actions.unarchive` : `actions.archive`), side: `bottom`, align: `end`, delayMs: 500, portal: true, children: (0, react_jsx_runtime.jsx)(`button`, { type: `button`, className: Rows_module_css_default.iconButton, "aria-label": t2(archived ? `menu.unarchiveSession` : `menu.archiveSession`), onClick: () => {
        (archived ? unarchiveSession : archiveSession)(sessionId);
      }, children: archived ? (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.IconUnarchiveOutlineRegular, { size: 14 }) : (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.IconArchiveOutlineRegular, { size: 14 }) }) });
    }
    function SessionArchiveConfirmDialog({ useArchiveRequest, settleSessionArchive, stopAndArchiveSession, t: t2 }) {
      const request = useArchiveRequest((pending) => pending);
      if (request === null) return null;
      return (0, react_jsx_runtime.jsx)(ArchiveConfirmForm, { request, stopAndArchiveSession, onSettle: settleSessionArchive, t: t2 }, request.sessionId);
    }
    function ArchiveConfirmForm({ request, stopAndArchiveSession, onSettle, t: t2 }) {
      const [archiving, setArchiving] = (0, react.useState)(false);
      const [error, setError] = (0, react.useState)(null);
      const close = (0, react.useCallback)(() => {
        if (archiving) return;
        onSettle();
      }, [archiving, onSettle]);
      const confirm = (0, react.useCallback)(() => {
        setArchiving(true);
        setError(null);
        stopAndArchiveSession(request.sessionId).then(() => {
          setArchiving(false);
          onSettle();
        }).catch((reason) => {
          setArchiving(false);
          setError(reason instanceof Error ? reason.message : String(reason));
        });
      }, [onSettle, request.sessionId, stopAndArchiveSession]);
      return (0, react_jsx_runtime.jsxs)(_deepseek_ai_dsh_client_ui_primitives_client.Modal, { open: true, onClose: close, closeLabel: t2(`close`), title: t2(`archive.confirm.title`), description: t2(`archive.confirm.desc`, { title: request.displayTitle }), footer: (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [(0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.Button, { variant: `outline`, disabled: archiving, onClick: close, children: t2(`cancel`) }), (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.Button, { variant: `outline`, className: WorkspaceBrowser_module_css_default.deleteAction, disabled: archiving, onClick: confirm, children: t2(`archive.confirm.action`) })] }), children: [(0, react_jsx_runtime.jsx)(`ul`, { className: WorkspaceBrowser_module_css_default.archiveActivity, "aria-label": t2(`archive.confirm.activity`), children: request.activity.map((entry, index) => (0, react_jsx_runtime.jsx)(`li`, { children: activityLine(entry, t2) }, `${entry.kind}-${String(index)}`)) }), archiving && (0, react_jsx_runtime.jsx)(`div`, { className: WorkspaceBrowser_module_css_default.deleteStatus, role: `status`, children: t2(`archive.confirm.pending`) }), error !== null && (0, react_jsx_runtime.jsx)(`div`, { className: WorkspaceBrowser_module_css_default.renameError, role: `alert`, children: error })] });
    }
    function activityLine(entry, t2) {
      const items = entry.items ?? [];
      const n2 = items.length;
      const names = items.map((item) => item.label ?? item.id).join(t2(`archive.confirm.listSeparator`));
      const plural = n2 === 1 ? `one` : `other`;
      switch (entry.kind) {
        case `turn`:
          return t2(`archive.confirm.turn`);
        case `subagent`:
          return t2(`archive.confirm.subagents.${plural}`, { n: n2, names });
        case `job`:
          return t2(`archive.confirm.jobs.${plural}`, { n: n2, names });
        case `schedule`:
          return t2(`archive.confirm.schedules.${plural}`, { n: n2, names });
        default:
          return t2(`archive.confirm.other.${plural}`, { kind: entry.kind, n: n2 });
      }
    }
    function derive(source, project) {
      let seen2;
      let value;
      return { getSnapshot: () => {
        const snapshot2 = source.getSnapshot();
        if (value === void 0 || snapshot2 !== seen2) {
          seen2 = snapshot2;
          value = project(snapshot2);
        }
        return value;
      }, subscribe: (listener) => source.subscribe(listener) };
    }
    function registerSessionMenus(ctx, actions) {
      const t2 = ctx.locale.bind(`workspace`);
      const register = (id, order, endpoints, resolve, sources = []) => {
        ctx.effect(() => ctx.contextMenus.register({ id: `session.${id}`, target: `session`, order, observe: ({ sessionId }) => [ctx.workspaces.list, ctx.locale, ...sources, ...endpoints.map((action) => ctx.remoteAccess.source(`session`, sessionId, action))], resolve }), `ui-workspace: ${id} menu`);
      };
      const allowed = (target, action) => ctx.remoteAccess.source(`session`, target.sessionId, action).getSnapshot();
      const archived = (target) => ctx.workspaces.list.getSnapshot().archivedSessionIds.includes(target.sessionId);
      register(`pin`, 100, [`workspace/pinSession`, `workspace/unpinSession`], (target) => {
        const pinned = ctx.workspaces.list.getSnapshot().pinnedSessionIds.includes(target.sessionId);
        if (archived(target) || !allowed(target, pinned ? `workspace/unpinSession` : `workspace/pinSession`)) return [];
        return [{ id: `pin`, label: t2(pinned ? `menu.unpinSession` : `menu.pinSession`), icon: { key: pinned ? `workspace.unpin` : `workspace.pin` }, run: () => {
          (pinned ? actions.unpinSession : actions.pinSession)(target.sessionId);
        } }];
      });
      register(`rename`, 200, [`session/rename`], (target) => allowed(target, `session/rename`) ? [{ id: `rename`, label: t2(`rename`), icon: { key: `workspace.rename` }, commandId: `session.rename`, run: () => {
        actions.requestSessionRename(target.sessionId, target.displayTitle);
      } }] : []);
      register(`read-state`, 250, [`sessionStatus/mark`], (target) => {
        if (archived(target) || !allowed(target, `sessionStatus/mark`)) return [];
        const status = ctx.uiSession.sessionStatus;
        const unread = status.getSnapshot().get(target.sessionId)?.completionUnread === true;
        return [{ id: `mark`, label: t2(unread ? `menu.markRead` : `menu.markUnread`), icon: { key: unread ? `workspace.markRead` : `workspace.markUnread` }, commandId: `session.toggleRead`, disabled: !status.readingReady.getSnapshot(), run: () => {
          actions.markSession(target.sessionId, !unread);
        } }];
      }, [ctx.uiSession.sessionStatus, ctx.uiSession.sessionStatus.readingReady]);
      register(`fork`, 300, [`session/fork`], (target) => allowed(target, `session/fork`) ? [{ id: `fork`, label: t2(`menu.fork`), icon: { key: `workspace.fork` }, commandId: `session.fork`, run: () => {
        actions.forkSession(target.sessionId);
      } }] : []);
      const copyId = (sessionId, separatorBefore) => ({ id: `copy`, label: t2(`menu.sessionId`), icon: { key: `workspace.copy` }, separatorBefore, run: () => actions.copySessionId(sessionId) });
      register(`id`, 450, [], (target) => [copyId(target.sessionId, true)]);
      ctx.effect(() => ctx.contextMenus.register({ id: `session.id`, target: `sessionHeader`, order: 200, observe: () => [ctx.locale], resolve: ({ sessionId }) => [copyId(sessionId, false)] }), `ui-workspace: header id menu`);
      register(`archive`, 600, [`workspace/archiveSession`, `workspace/unarchiveSession`], (target) => {
        const restoring = archived(target);
        if (!allowed(target, restoring ? `workspace/unarchiveSession` : `workspace/archiveSession`)) return [];
        return [{ id: `archive`, label: t2(restoring ? `menu.unarchiveSession` : `menu.archiveSession`), icon: { key: restoring ? `workspace.unarchive` : `workspace.archive` }, separatorBefore: true, afterContent: true, ...restoring ? {} : { commandId: `session.archive` }, run: () => {
          (restoring ? actions.unarchiveSession : actions.archiveSession)(target.sessionId);
        } }];
      });
    }
    function usePinState({ sessionId, usePinned, useArchived, useSessionAccess }) {
      const pinned = usePinned((set) => set.has(sessionId));
      return { pinned, archived: useArchived((archived) => archived.has(sessionId)), allowed: useSessionAccess(sessionId, pinned ? `workspace/unpinSession` : `workspace/pinSession`) };
    }
    function PinSessionRowButton(props) {
      const { sessionId, pinSession, unpinSession, t: t2 } = props;
      const { pinned, archived, allowed } = usePinState(props);
      if (archived || !allowed) return null;
      return (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.Tooltip, { label: t2(pinned ? `actions.unpin` : `actions.pin`), side: `bottom`, align: `end`, delayMs: 500, portal: true, children: (0, react_jsx_runtime.jsx)(`button`, { type: `button`, className: clsx(Rows_module_css_default.iconButton, pinned && Rows_module_css_default.pinnedAction), "aria-label": t2(pinned ? `menu.unpinSession` : `menu.pinSession`), onClick: () => {
        (pinned ? unpinSession : pinSession)(sessionId);
      }, children: pinned ? (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.IconPinFillRegular, { size: 14 }) : (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.IconPinOutlineRegular, { size: 14 }) }) });
    }
    function SessionRenameDialog({ useRenameRequest, settleSessionRename, renameSession, t: t2 }) {
      const request = useRenameRequest((pending) => pending);
      if (request === null) return null;
      return (0, react_jsx_runtime.jsx)(RenameForm, { request, renameSession, onSettle: settleSessionRename, t: t2 }, request.sessionId);
    }
    function RenameForm({ request, renameSession, onSettle, t: t2 }) {
      const [draft, setDraft] = (0, react.useState)(request.currentTitle);
      const [renaming, setRenaming] = (0, react.useState)(false);
      const [error, setError] = (0, react.useState)(null);
      const composingRef = (0, react.useRef)(false);
      const trimmed = draft.trim();
      const blocked = renaming || trimmed === ``;
      const close = (0, react.useCallback)(() => {
        if (renaming) return;
        onSettle();
      }, [onSettle, renaming]);
      const confirm = (0, react.useCallback)(() => {
        if (blocked) return;
        setRenaming(true);
        setError(null);
        renameSession(request.sessionId, trimmed).then(() => {
          setRenaming(false);
          onSettle();
        }).catch((reason) => {
          setRenaming(false);
          setError(reason instanceof Error ? reason.message : String(reason));
        });
      }, [blocked, onSettle, renameSession, request.sessionId, trimmed]);
      return (0, react_jsx_runtime.jsxs)(_deepseek_ai_dsh_client_ui_primitives_client.Modal, { open: true, onClose: close, closeLabel: t2(`close`), title: t2(`rename.session.title`), footer: (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [(0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.Button, { variant: `outline`, disabled: renaming, onClick: close, children: t2(`cancel`) }), (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.Button, { variant: `primary`, disabled: blocked, onClick: confirm, children: t2(`rename`) })] }), children: [(0, react_jsx_runtime.jsx)(`input`, { className: WorkspaceBrowser_module_css_default.renameInput, value: draft, "aria-label": t2(`field.sessionName`), "data-modal-autofocus": true, disabled: renaming, onFocus: (e2) => {
        e2.target.select();
      }, onChange: (e2) => {
        setDraft(e2.target.value);
        setError(null);
      }, onCompositionStart: () => {
        composingRef.current = true;
      }, onCompositionEnd: () => {
        composingRef.current = false;
      }, onKeyDown: (e2) => {
        if (e2.key === `Enter` && !composingRef.current) {
          e2.preventDefault();
          confirm();
        }
      } }), error !== null && (0, react_jsx_runtime.jsx)(`div`, { className: WorkspaceBrowser_module_css_default.renameError, role: `alert`, children: error })] });
    }
    function RowActionToast({ useToast, dismissToast, renderSlot }) {
      const notice = useToast((current) => current);
      if (notice === null) return null;
      return renderSlot(`workspace.toast`, { ...notice, dismissToast }, { entryKey: notice.kind });
    }
    function ToastEntry(props) {
      const { dismissToast, display, t: t2, renderFactorySlot, seq } = props;
      return renderFactorySlot(`workspace.toast.content`, { ...display(props, t2, dismissToast), seq, onDone: dismissToast });
    }
    function ArchiveToastEntry(props) {
      const { dismissToast, display, filterAction, useStore, t: t2, renderFactorySlot, seq } = props;
      const archivedVisible = useStore((state) => (state.archivedFilter ?? `default`) !== "default");
      const fields = display(props, t2, dismissToast);
      return renderFactorySlot(`workspace.toast.content`, { ...fields, actions: [...fields.actions ?? [], ...archivedVisible ? [] : [filterAction(props, t2, dismissToast)]], seq, onDone: dismissToast });
    }
    function WorkspaceToast({ seq, text, tone, holdMs, actions, onDone }) {
      return (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.Toast, { text, onDone, ...tone === `success` ? { tone: `success` } : {}, ...tone === `warning` ? { icon: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.IconWarningOutlineRegular, {}) } : {}, ...holdMs === void 0 ? {} : { holdMs }, ...actions === void 0 ? {} : { actions } }, seq);
    }
    function registerToasts(ctx, viewStore, actions) {
      const archiveInjected = () => ({ display: (notice, t2, dismiss) => {
        switch (notice.kind) {
          case `archived`:
          case `stoppedAndArchived`:
            return { text: notice.message ?? t2(`toast.${notice.kind}`), tone: notice.tone ?? `success`, holdMs: 6e3, actions: [{ label: t2(`toast.archivedUndo`), onClick: () => {
              dismiss();
              actions.undoArchive(notice.sessionId);
            } }] };
          case `workspaceSessionsArchived`:
            return { text: t2(notice.count === 1 ? `toast.workspaceSessionsArchived.one` : `toast.workspaceSessionsArchived.other`, { n: notice.count }), tone: `success`, holdMs: 6e3 };
          default:
            return assertNever$1(notice, `archive notice`);
        }
      }, filterAction: (notice, t2, dismiss) => ({ prefix: t2(notice.kind === `workspaceSessionsArchived` ? `toast.workspaceSessionsArchivedFilter` : `toast.archivedOr`), label: t2(`toast.archivedFilter`), onClick: () => {
        dismiss();
        actions.showArchived();
      } }) });
      ctx.slots.registerFactory({ name: `workspace.toast.content`, scope: `root` }, WorkspaceToast);
      ctx.slots.inject(`workspace.toast`, function* () {
        yield ctx.slots.register({ name: `workspace.toast`, key: `readingFailed`, locale: `workspace`, inject: () => ({ display: (_notice, t2) => ({ text: t2(`toast.readingFailed`), tone: `warning` }) }) }, ToastEntry);
        yield ctx.slots.register({ name: `workspace.toast`, key: `sessionIdCopied`, locale: `workspace`, inject: () => ({ display: (_notice, t2) => ({ text: t2(`toast.sessionIdCopied`), tone: `success` }) }) }, ToastEntry);
        yield ctx.slots.register({ name: `workspace.toast`, key: `sessionIdCopyFailed`, locale: `workspace`, inject: () => ({ display: (_notice, t2) => ({ text: t2(`toast.sessionIdCopyFailed`), tone: `warning` }) }) }, ToastEntry);
        yield ctx.slots.register({ name: `workspace.toast`, key: `pinFailed`, locale: `workspace`, inject: () => ({ display: (_notice, t2) => ({ text: t2(`toast.pinFailed`), tone: `warning` }) }) }, ToastEntry);
        yield ctx.slots.register({ name: `workspace.toast`, key: `unpinFailed`, locale: `workspace`, inject: () => ({ display: (_notice, t2) => ({ text: t2(`toast.unpinFailed`), tone: `warning` }) }) }, ToastEntry);
        yield ctx.slots.register({ name: `workspace.toast`, key: `archivedNotOpenable`, locale: `workspace`, inject: () => ({ display: (_notice, t2) => ({ text: t2(`toast.archivedNotOpenable`), tone: `warning` }) }) }, ToastEntry);
        yield ctx.slots.register({ name: `workspace.toast`, key: `defaultWorkspaceFailed`, locale: `workspace`, inject: () => ({ display: (_notice, t2) => ({ text: t2(`defaultWorkspace.failed`), tone: `warning` }) }) }, ToastEntry);
        yield ctx.slots.register({ name: `workspace.toast`, key: `shortcutForkFailed`, locale: `workspace`, inject: () => ({ display: (notice, t2) => ({ text: t2(notice.reason === `unavailable` ? `shortcut.noCompletedTurn` : `shortcut.forkFailed`), tone: `plain` }) }) }, ToastEntry);
        yield ctx.slots.register({ name: `workspace.toast`, key: `createFailed`, locale: `workspace`, inject: () => ({ display: (notice, t2) => ({ text: t2(`toast.createFailed`, { message: notice.message }), tone: `warning`, holdMs: 6e3 }) }) }, ToastEntry);
        yield ctx.slots.register({ name: `workspace.toast`, key: `forkRequiresOpen`, locale: `workspace`, inject: () => ({ display: (notice, t2, dismiss) => ({ text: t2(`toast.forkRequiresOpen`), tone: `warning`, holdMs: 6e3, actions: [{ label: t2(`toast.openForkSource`), onClick: () => {
          dismiss();
          actions.openForkSource(notice.sessionId);
        } }] }) }) }, ToastEntry);
        for (const key of [`archived`, `stoppedAndArchived`, `workspaceSessionsArchived`]) yield ctx.slots.register({ name: `workspace.toast`, key, locale: `workspace`, store: viewStore, inject: archiveInjected }, ArchiveToastEntry);
        yield ctx.slots.register({ name: `workspace.toast`, key: `workspaceSessionsActive`, locale: `workspace`, inject: () => ({ display: (notice, t2) => ({ text: t2(notice.count === 1 ? `toast.workspaceSessionsActive.one` : `toast.workspaceSessionsActive.other`, { n: notice.count }), tone: `warning`, holdMs: 6e3 }) }) }, ToastEntry);
        yield ctx.slots.register({ name: `workspace.toast`, key: `workspaceSessionsArchiveFailed`, locale: `workspace`, inject: () => ({ display: (_notice, t2) => ({ text: t2(`toast.workspaceSessionsArchiveFailed`), tone: `warning` }) }) }, ToastEntry);
      });
    }
    const zh = { "defaultWorkspace.failed": `\u65E0\u6CD5\u521B\u5EFA\u9ED8\u8BA4\u5DE5\u4F5C\u533A\uFF0C\u8BF7\u901A\u8FC7\u201C\u9009\u62E9\u5DE5\u4F5C\u533A\u201D\u9009\u62E9\u6587\u4EF6\u5939`, "draft.workspaceRequired": `\u8BF7\u5148\u9009\u62E9\u5DE5\u4F5C\u533A`, "draft.initializationFailed": `\u6682\u65F6\u65E0\u6CD5\u586B\u5165\u8349\u7A3F\uFF0C\u8BF7\u7A0D\u540E\u91CD\u8BD5`, "group.ungrouped": `\u672A\u5206\u7EC4`, "session.new": `\u65B0\u4F1A\u8BDD`, "session.untitled": `\u672A\u547D\u540D`, "shortcut.noSession": `\u8BF7\u5148\u9009\u62E9\u4E00\u4E2A\u4F1A\u8BDD`, "shortcut.closeDialog": `\u8BF7\u5148\u5173\u95ED\u6253\u5F00\u7684\u5BF9\u8BDD\u6846`, "shortcut.closePanel": `\u8BF7\u5148\u5173\u95ED\u6253\u5F00\u7684\u9762\u677F\uFF0C\u8FD4\u56DE\u4F1A\u8BDD`, "shortcut.archivedReading": `\u5DF2\u5F52\u6863\u7684\u4F1A\u8BDD\u6CA1\u6709\u672A\u8BFB\u63D0\u9192`, "shortcut.toggleRead": `\u5207\u6362\u5DF2\u8BFB/\u672A\u8BFB`, "shortcut.readingUnavailable": `\u5F53\u524D\u65E0\u6CD5\u4FEE\u6539\u9605\u8BFB\u72B6\u6001\uFF0C\u8BF7\u5237\u65B0\u9875\u9762\u4EE5\u91CD\u65B0\u8FDE\u63A5`, "shortcut.noPicker": `\u76EE\u5F55\u9009\u62E9\u5668\u4E0D\u53EF\u7528`, "shortcut.directoryBusy": `\u6B63\u5728\u9009\u62E9\u6216\u6DFB\u52A0\u5DE5\u4F5C\u533A`, "shortcut.noCompletedTurn": `\u5F53\u524D\u4F1A\u8BDD\u6CA1\u6709\u5DF2\u7ED3\u675F\u7684\u8F6E\u6B21`, "shortcut.forkFailed": `\u65E0\u6CD5\u5206\u53C9\u4F1A\u8BDD\uFF0C\u8BF7\u91CD\u8BD5`, "section.workspaces": `\u5DE5\u4F5C\u533A`, "section.sessions": `\u4F1A\u8BDD`, "viewOptions.label": `\u89C6\u56FE\u9009\u9879`, "groupBy.label": `\u5206\u7EC4\u65B9\u5F0F`, "groupBy.workspace": `\u6309\u5DE5\u4F5C\u533A`, "groupBy.workspaceTree": `\u6309\u5DE5\u4F5C\u533A\u6811`, "groupBy.flat": `\u5355\u5217\u8868`, "orderBy.label": `\u6392\u5E8F\u65B9\u5F0F`, "orderBy.manual": `\u624B\u52A8\u6392\u5E8F`, "orderBy.updated": `\u6700\u8FD1\u66F4\u65B0`, "filterBy.label": `\u7B5B\u9009\u4F1A\u8BDD`, "viewOptions.hideArchived": `\u9690\u85CF\u5DF2\u5F52\u6863`, "viewOptions.showArchived": `\u5168\u90E8\u5BF9\u8BDD\uFF08\u663E\u793A\u5DF2\u5F52\u6863\uFF09`, "viewOptions.onlyArchived": `\u4EC5\u663E\u793A\u5DF2\u5F52\u6863`, "sessions.expand": `\u5C55\u5F00\u5176\u4F59 {n} \u4E2A\u4F1A\u8BDD`, "sessions.collapse": `\u6536\u8D77`, "empty.none": `\u6682\u65E0\u4F1A\u8BDD`, "empty.noneArchived": `\u6682\u65E0\u5DF2\u5F52\u6863\u4F1A\u8BDD`, "empty.viewOthers": `\u67E5\u770B\u5176\u4ED6\u4F1A\u8BDD`, "empty.noMatches": `\u65E0\u5339\u914D\u7ED3\u679C`, "workspace.add": `\u6DFB\u52A0\u5DE5\u4F5C\u533A`, "search.sessions.aria": `\u641C\u7D22\u4F1A\u8BDD`, "search.placeholder": `\u641C\u7D22\u4F1A\u8BDD`, "search.clear": `\u6E05\u9664\u641C\u7D22`, "search.results.aria": `\u641C\u7D22\u7ED3\u679C`, "search.pending": `\u6B63\u5728\u641C\u7D22\u4F1A\u8BDD\u5386\u53F2\u2026`, "search.noMatches": `\u65E0\u5339\u914D\u4F1A\u8BDD`, "search.more": `\u66F4\u591A`, "search.metadataOnly": `\u4EC5\u641C\u7D22\u4F1A\u8BDD\u6807\u9898\u3001\u5DE5\u4F5C\u533A\u548C\u4F1A\u8BDD ID`, "menu.addWorkspace": `\u6DFB\u52A0\u5DE5\u4F5C\u533A\u2026`, "picker.loading": `\u6B63\u5728\u52A0\u8F7D\u5DE5\u4F5C\u533A\u2026`, "picker.search": `\u641C\u7D22\u5DE5\u4F5C\u533A`, "picker.noResults": `\u672A\u627E\u5230\u5339\u914D\u7684\u5DE5\u4F5C\u533A`, "folderError.title": `\u65E0\u6CD5\u6253\u5F00\u6587\u4EF6\u5939`, "folderError.retry": `\u91CD\u65B0\u9009\u62E9`, "rename": `\u91CD\u547D\u540D`, "rename.session.title": `\u91CD\u547D\u540D\u4F1A\u8BDD`, "field.workspaceName": `\u5DE5\u4F5C\u533A\u540D\u79F0`, "field.sessionName": `\u4F1A\u8BDD\u540D\u79F0`, "delete.workspace": `\u5220\u9664\u5DE5\u4F5C\u533A`, "delete.desc": `\u5C06\u628A\u201C{name}\u201D\u4ECE\u5DE5\u4F5C\u533A\u5217\u8868\u4E2D\u79FB\u9664\u3002\u6587\u4EF6\u5939\u4E0E\u4F1A\u8BDD\u8BB0\u5F55\u4F1A\u4FDD\u7559\uFF0C\u5176\u4F1A\u8BDD\u5C06\u663E\u793A\u5728\u201C\u672A\u5206\u7EC4\u201D\u4E0B\u3002`, "delete.pending": `\u6B63\u5728\u5220\u9664\u5DE5\u4F5C\u533A\u2026`, "menu.fork": `\u5206\u53C9\u4F1A\u8BDD`, "menu.archiveSession": `\u5F52\u6863\u4F1A\u8BDD`, "menu.unarchiveSession": `\u53D6\u6D88\u5F52\u6863`, "menu.archiveAllSessions": `\u5F52\u6863\u6240\u6709\u4F1A\u8BDD`, "toast.workspaceSessionsArchived.one": `\u5DF2\u5F52\u6863 {n} \u4E2A\u4F1A\u8BDD`, "toast.workspaceSessionsArchived.other": `\u5DF2\u5F52\u6863 {n} \u4E2A\u4F1A\u8BDD`, "toast.workspaceSessionsArchivedFilter": `\uFF0C\u53EF`, "toast.workspaceSessionsActive.one": `\u6709 {n} \u4E2A\u4F1A\u8BDD\u6B63\u5728\u6267\u884C\u4EFB\u52A1\uFF0C\u8BF7\u5148\u505C\u6B62\u540E\u91CD\u8BD5`, "toast.workspaceSessionsActive.other": `\u6709 {n} \u4E2A\u4F1A\u8BDD\u6B63\u5728\u6267\u884C\u4EFB\u52A1\uFF0C\u8BF7\u5148\u505C\u6B62\u540E\u91CD\u8BD5`, "toast.workspaceSessionsArchiveFailed": `\u5F52\u6863\u5931\u8D25\uFF0C\u8BF7\u7A0D\u540E\u91CD\u8BD5`, "menu.pinSession": `\u7F6E\u9876\u4F1A\u8BDD`, "menu.unpinSession": `\u53D6\u6D88\u7F6E\u9876`, "menu.sessionId": `\u590D\u5236 Session ID`, "toast.sessionIdCopied": `Session ID \u5DF2\u590D\u5236`, "toast.sessionIdCopyFailed": `\u590D\u5236\u5931\u8D25\uFF0C\u8BF7\u91CD\u8BD5`, "row.archived": `\u5DF2\u5F52\u6863`, "row.pinned": `\u5DF2\u7F6E\u9876`, "toast.archivedNotOpenable": `\u5DF2\u5F52\u6863\u5BF9\u8BDD\u6682\u65F6\u65E0\u6CD5\u67E5\u770B\uFF0C\u8BF7\u53D6\u6D88\u5F52\u6863\u540E\u67E5\u770B`, "toast.archived": `\u4F1A\u8BDD\u5DF2\u5F52\u6863\uFF0C\u53EF`, "toast.stoppedAndArchived": `\u5DF2\u505C\u6B62\u5E76\u5F52\u6863\uFF0C\u53EF`, "archive.confirm.title": `\u505C\u6B62\u5E76\u5F52\u6863\u6B64\u4F1A\u8BDD\uFF1F`, "archive.confirm.desc": `\u201C{title}\u201D\u4ECD\u6709\u6B63\u5728\u8FDB\u884C\u7684\u5DE5\u4F5C\u3002\u5F52\u6863\u4F1A\u5148\u505C\u6B62\u8FD9\u4E9B\u5DE5\u4F5C\uFF1B\u4E4B\u540E\u53EF\u5728\u4FA7\u680F\u7B5B\u9009\u201C\u5168\u90E8\u5BF9\u8BDD\uFF08\u663E\u793A\u5DF2\u5F52\u6863\uFF09\u201D\u4E2D\u6062\u590D\u4F1A\u8BDD\uFF0C\u88AB\u505C\u6B62\u7684\u5DE5\u4F5C\u4E0D\u4F1A\u81EA\u52A8\u7EE7\u7EED\u3002`, "archive.confirm.activity": `\u5C06\u88AB\u505C\u6B62\u7684\u5DE5\u4F5C`, "archive.confirm.turn": `\u8FDB\u884C\u4E2D\u7684\u56DE\u5408`, "archive.confirm.subagents.one": `{n} \u4E2A\u8FD0\u884C\u4E2D\u7684\u5B50\u667A\u80FD\u4F53\uFF1A{names}`, "archive.confirm.subagents.other": `{n} \u4E2A\u8FD0\u884C\u4E2D\u7684\u5B50\u667A\u80FD\u4F53\uFF1A{names}`, "archive.confirm.jobs.one": `{n} \u4E2A\u540E\u53F0\u4EFB\u52A1\uFF1A{names}`, "archive.confirm.jobs.other": `{n} \u4E2A\u540E\u53F0\u4EFB\u52A1\uFF1A{names}`, "archive.confirm.schedules.one": `{n} \u6761\u5B9A\u65F6\u63D0\u9192\uFF1A{names}`, "archive.confirm.schedules.other": `{n} \u6761\u5B9A\u65F6\u63D0\u9192\uFF1A{names}`, "archive.confirm.other.one": `{n} \u9879\u5176\u4ED6\u5DE5\u4F5C\uFF08{kind}\uFF09`, "archive.confirm.other.other": `{n} \u9879\u5176\u4ED6\u5DE5\u4F5C\uFF08{kind}\uFF09`, "archive.confirm.listSeparator": `\u3001`, "archive.confirm.action": `\u505C\u6B62\u5E76\u5F52\u6863`, "archive.confirm.pending": `\u6B63\u5728\u505C\u6B62\u5E76\u5F52\u6863\u2026`, "toast.archivedUndo": `\u64A4\u9500`, "toast.archivedOr": `\u6216`, "toast.archivedFilter": `\u7B5B\u9009\u5DF2\u5F52\u6863\u4F1A\u8BDD`, "toast.pinFailed": `\u7F6E\u9876\u5931\u8D25\uFF0C\u8BF7\u7A0D\u540E\u91CD\u8BD5`, "toast.unpinFailed": `\u53D6\u6D88\u7F6E\u9876\u5931\u8D25\uFF0C\u8BF7\u7A0D\u540E\u91CD\u8BD5`, "toast.createFailed": `\u65B0\u5EFA\u4F1A\u8BDD\u5931\u8D25\uFF1A{message}`, "toast.forkRequiresOpen": `\u8BF7\u5148\u6253\u5F00\u539F\u4F1A\u8BDD\u5B8C\u6210\u8FC1\u79FB\uFF0C\u518D\u521B\u5EFA\u5206\u652F`, "toast.openForkSource": `\u6253\u5F00\u539F\u4F1A\u8BDD`, "sessions.count.one": `{n} \u4E2A\u4F1A\u8BDD`, "sessions.count.other": `{n} \u4E2A\u4F1A\u8BDD`, "actions.workspace.aria": `\u5DE5\u4F5C\u533A\u201C{name}\u201D\u7684\u64CD\u4F5C`, "actions.session.aria": `\u4F1A\u8BDD\u201C{name}\u201D\u7684\u64CD\u4F5C`, "actions.archive": `\u5F52\u6863\u4F1A\u8BDD`, "actions.unarchive": `\u53D6\u6D88\u5F52\u6863`, "actions.pin": `\u7F6E\u9876\u4F1A\u8BDD`, "actions.unpin": `\u53D6\u6D88\u7F6E\u9876`, "actions.newSession": `\u65B0\u4F1A\u8BDD`, "actions.newSession.aria": `\u5728\u201C{name}\u201D\u4E2D\u65B0\u5EFA\u4F1A\u8BDD`, "status.running": `\u8FDB\u884C\u4E2D`, "status.subagentsRunning.one": `{n} \u4E2A\u5B50\u667A\u80FD\u4F53\u8FD0\u884C\u4E2D`, "status.subagentsRunning.other": `{n} \u4E2A\u5B50\u667A\u80FD\u4F53\u8FD0\u884C\u4E2D`, "status.idle": `\u7A7A\u95F2`, "status.waitingApproval": `\u7B49\u5F85\u5BA1\u6279`, "status.planReview": `\u8BA1\u5212\u5F85\u5BA1`, "status.waitingAnswer": `\u7B49\u5F85\u56DE\u7B54`, "status.compact.approval": `\u5F85\u5BA1\u6279`, "status.compact.planReview": `\u8BA1\u5212\u5F85\u5BA1`, "status.compact.answer": `\u5F85\u56DE\u7B54`, "status.unread": `\u672A\u8BFB`, "status.failed": `\u8FD0\u884C\u51FA\u9519`, "menu.markRead": `\u6807\u4E3A\u5DF2\u8BFB`, "menu.markUnread": `\u6807\u4E3A\u672A\u8BFB`, "toast.readingFailed": `\u672A\u80FD\u786E\u8BA4\u9605\u8BFB\u72B6\u6001\uFF0C\u8BF7\u91CD\u8BD5`, "hover.created": `\u521B\u5EFA\u4E8E {time}`, "hover.copied": `\u5DF2\u590D\u5236`, "date.ymd": `{y}\u5E74{m}\u6708{d}\u65E5`, "time.now": `\u521A\u521A`, "time.minutes": `{n}\u5206\u949F`, "time.hours": `{n}\u5C0F\u65F6`, "time.days": `{n}\u5929`, "time.months": `{n}\u4E2A\u6708`, "time.years": `{n}\u5E74`, "time.ago": `{t}\u524D`, "project.edit": `\u7F16\u8F91\u5DE5\u4F5C\u533A\u2026`, "project.edit.title": `\u7F16\u8F91\u5DE5\u4F5C\u533A`, "project.field.folders": `\u76EE\u5F55`, "project.field.foldersHint": `\u76EE\u5F55\u7684\u4FEE\u6539\u5BF9\u8FD9\u4E2A\u5DE5\u4F5C\u533A\u7684\u5168\u90E8\u4F1A\u8BDD\u751F\u6548\uFF0C\u5DF2\u6709\u4F1A\u8BDD\u4ECE\u4E0B\u4E00\u8F6E\u5F00\u59CB\u4F7F\u7528\u65B0\u7684\u76EE\u5F55`, "project.folder.main": `\u4E3B\u76EE\u5F55`, "project.folder.makeMain": `\u8BBE\u4E3A\u4E3B\u76EE\u5F55`, "project.folder.remove": `\u79FB\u9664 {name}`, "project.folder.add": `\u6DFB\u52A0\u6587\u4EF6\u5939`, "project.folder.unavailable": `\u4E0D\u53EF\u7528`, "project.folder.unavailableReason": `\u8FD9\u4E2A\u6587\u4EF6\u5939\u4E0D\u5B58\u5728\uFF0C\u6216\u8005\u4E0D\u662F\u6587\u4EF6\u5939`, "project.error.foldersUnavailable": `\u6807\u4E3A\u300C\u4E0D\u53EF\u7528\u300D\u7684\u6587\u4EF6\u5939\u4E0D\u5B58\u5728\u6216\u4E0D\u662F\u6587\u4EF6\u5939\uFF0C\u8BF7\u79FB\u9664\u540E\u91CD\u8BD5\u3002`, "project.error.foldersInvalid": `\u6709\u6587\u4EF6\u5939\u4E0D\u5B58\u5728\u6216\u4E0D\u662F\u6587\u4EF6\u5939\uFF0C\u8BF7\u79FB\u9664\u540E\u91CD\u8BD5\u3002`, "project.error.gone": `\u8FD9\u4E2A\u5DE5\u4F5C\u533A\u5DF2\u4E0D\u5B58\u5728\u3002`, "project.error.saveFailed": `\u4FDD\u5B58\u5931\u8D25\uFF0C\u8BF7\u91CD\u8BD5\u3002` };
    const en2 = { "defaultWorkspace.failed": `Unable to create default workspace. Use Choose workspace to select a folder.`, "draft.workspaceRequired": `Choose a workspace first.`, "draft.initializationFailed": `Could not fill the draft. Please try again shortly.`, "group.ungrouped": `Ungrouped`, "session.new": `New Session`, "session.untitled": `Untitled`, "shortcut.noSession": `Select a session first`, "shortcut.closeDialog": `Close the open dialog first`, "shortcut.closePanel": `Close the open panel to return to the session`, "shortcut.archivedReading": `Archived sessions have no unread reminders`, "shortcut.toggleRead": `Toggle read/unread`, "shortcut.readingUnavailable": `Reading state is unavailable. Reload the page to reconnect.`, "shortcut.noPicker": `Directory picker unavailable`, "shortcut.directoryBusy": `Selecting or adding a workspace`, "shortcut.noCompletedTurn": `This session has no completed turn`, "shortcut.forkFailed": `Could not fork the session. Try again.`, "section.workspaces": `Workspaces`, "section.sessions": `Sessions`, "viewOptions.label": `View options`, "groupBy.label": `Group by`, "groupBy.workspace": `WorkSpace`, "groupBy.workspaceTree": `Workspace Tree`, "groupBy.flat": `In one list`, "orderBy.label": `Order by`, "orderBy.manual": `Manual`, "orderBy.updated": `Last updated`, "filterBy.label": `Filter sessions`, "viewOptions.hideArchived": `Hide archived`, "viewOptions.showArchived": `All conversations (show archived)`, "viewOptions.onlyArchived": `Archived only`, "sessions.expand": `Show {n} more sessions`, "sessions.collapse": `Show less`, "empty.none": `No sessions yet`, "empty.noneArchived": `No archived sessions yet`, "empty.viewOthers": `View other sessions`, "empty.noMatches": `No matches`, "workspace.add": `Add workspace`, "search.sessions.aria": `Search sessions`, "search.placeholder": `Search sessions`, "search.clear": `Clear search`, "search.results.aria": `Search results`, "search.pending": `Searching session history\u2026`, "search.noMatches": `No matching sessions`, "search.more": `More`, "search.metadataOnly": `Search covers only session titles, workspaces, and session IDs.`, "menu.addWorkspace": `Add workspace\u2026`, "picker.loading": `Loading workspaces\u2026`, "picker.search": `Search workspaces`, "picker.noResults": `No matching workspaces`, "folderError.title": `Couldn\u2019t open folder`, "folderError.retry": `Choose again`, "rename": `Rename`, "rename.session.title": `Rename session`, "field.workspaceName": `Workspace name`, "field.sessionName": `Session name`, "delete.workspace": `Delete workspace`, "delete.desc": `This removes \u201C{name}\u201D from the workspace list. The folder and session logs will be kept. Its sessions will appear under Ungrouped.`, "delete.pending": `Deleting workspace\u2026`, "menu.fork": `Fork session`, "menu.archiveSession": `Archive session`, "menu.unarchiveSession": `Unarchive session`, "menu.archiveAllSessions": `Archive all sessions`, "toast.workspaceSessionsArchived.one": `Archived {n} session`, "toast.workspaceSessionsArchived.other": `Archived {n} sessions`, "toast.workspaceSessionsArchivedFilter": `. You can `, "toast.workspaceSessionsActive.one": `{n} session is still running. Stop it and try again.`, "toast.workspaceSessionsActive.other": `{n} sessions are still running. Stop them and try again.`, "toast.workspaceSessionsArchiveFailed": `Archive failed. Try again later.`, "menu.pinSession": `Pin session`, "menu.unpinSession": `Unpin session`, "menu.sessionId": `Copy Session ID`, "toast.sessionIdCopied": `Session ID copied`, "toast.sessionIdCopyFailed": `Copy failed. Try again.`, "row.archived": `Archived`, "row.pinned": `Pinned`, "toast.archivedNotOpenable": `Archived sessions cannot be opened. Unarchive it to view.`, "toast.archived": `Session archived. You can `, "toast.stoppedAndArchived": `Session stopped and archived. You can `, "archive.confirm.title": `Stop and archive this session?`, "archive.confirm.desc": `\u201C{title}\u201D still has work in progress. Archiving stops it first; you can restore the session later from the \u201CAll conversations (show archived)\u201D filter in the sidebar, and the stopped work will not resume on its own.`, "archive.confirm.activity": `Work that will be stopped`, "archive.confirm.turn": `The turn in progress`, "archive.confirm.subagents.one": `{n} running subagent: {names}`, "archive.confirm.subagents.other": `{n} running subagents: {names}`, "archive.confirm.jobs.one": `{n} background job: {names}`, "archive.confirm.jobs.other": `{n} background jobs: {names}`, "archive.confirm.schedules.one": `{n} scheduled reminder: {names}`, "archive.confirm.schedules.other": `{n} scheduled reminders: {names}`, "archive.confirm.other.one": `{n} other item of work ({kind})`, "archive.confirm.other.other": `{n} other items of work ({kind})`, "archive.confirm.listSeparator": `, `, "archive.confirm.action": `Stop and archive`, "archive.confirm.pending": `Stopping and archiving\u2026`, "toast.archivedUndo": `undo`, "toast.archivedOr": ` or `, "toast.archivedFilter": `filter archived sessions`, "toast.pinFailed": `Pin failed. Try again later.`, "toast.unpinFailed": `Unpin failed. Try again later.`, "toast.createFailed": `New session failed: {message}`, "toast.forkRequiresOpen": `Open the original session to complete migration before creating a branch.`, "toast.openForkSource": `Open original session`, "sessions.count.one": `{n} session`, "sessions.count.other": `{n} sessions`, "actions.workspace.aria": `Workspace actions for {name}`, "actions.session.aria": `Session actions for {name}`, "actions.archive": `Archive`, "actions.unarchive": `Unarchive`, "actions.pin": `Pin`, "actions.unpin": `Unpin`, "actions.newSession": `New session`, "actions.newSession.aria": `New session in {name}`, "status.running": `Running`, "status.subagentsRunning.one": `{n} subagent running`, "status.subagentsRunning.other": `{n} subagents running`, "status.idle": `Idle`, "status.waitingApproval": `Waiting for approval`, "status.planReview": `Plan awaiting review`, "status.waitingAnswer": `Waiting for answer`, "status.compact.approval": `Approval`, "status.compact.planReview": `Plan review`, "status.compact.answer": `Answer`, "status.unread": `Unread`, "status.failed": `Run failed`, "menu.markRead": `Mark as read`, "menu.markUnread": `Mark as unread`, "toast.readingFailed": `Could not confirm reading state. Try again.`, "hover.created": `Created {time}`, "hover.copied": `Copied`, "date.ymd": `{y}-{m}-{d}`, "time.now": `now`, "time.minutes": `{n}min`, "time.hours": `{n}h`, "time.days": `{n}d`, "time.months": `{n}mo`, "time.years": `{n}y`, "time.ago": `{t} ago`, "project.edit": `Edit workspace\u2026`, "project.edit.title": `Edit workspace`, "project.field.folders": `Folders`, "project.field.foldersHint": `Folder changes apply to every session in this workspace. Existing sessions use the new folders from their next turn.`, "project.folder.main": `Main folder`, "project.folder.makeMain": `Set as main folder`, "project.folder.remove": `Remove {name}`, "project.folder.add": `Add folder`, "project.folder.unavailable": `Unavailable`, "project.folder.unavailableReason": `This folder is missing or is not a folder`, "project.error.foldersUnavailable": `A folder marked Unavailable is missing or is not a folder. Remove it and try again.`, "project.error.foldersInvalid": `A folder in the list is missing or is not a folder. Remove it and try again.`, "project.error.gone": `This workspace no longer exists.`, "project.error.saveFailed": `Could not save the workspace. Try again.` };
    const ja = { "defaultWorkspace.failed": `\u30C7\u30D5\u30A9\u30EB\u30C8\u306E\u30EF\u30FC\u30AF\u30B9\u30DA\u30FC\u30B9\u3092\u4F5C\u6210\u3067\u304D\u307E\u305B\u3093\u3002\u30EF\u30FC\u30AF\u30B9\u30DA\u30FC\u30B9\u3092\u9078\u629E\u3057\u3066\u30D5\u30A9\u30EB\u30C0\u30FC\u3092\u9078\u3093\u3067\u304F\u3060\u3055\u3044\u3002`, "draft.workspaceRequired": `\u5148\u306B\u30EF\u30FC\u30AF\u30B9\u30DA\u30FC\u30B9\u3092\u9078\u629E\u3057\u3066\u304F\u3060\u3055\u3044\u3002`, "draft.initializationFailed": `\u4E0B\u66F8\u304D\u3092\u57CB\u3081\u8FBC\u3081\u307E\u305B\u3093\u3067\u3057\u305F\u3002\u3057\u3070\u3089\u304F\u3057\u3066\u304B\u3089\u3082\u3046\u4E00\u5EA6\u304A\u8A66\u3057\u304F\u3060\u3055\u3044\u3002`, "group.ungrouped": `\u30B0\u30EB\u30FC\u30D7\u306A\u3057`, "session.new": `\u65B0\u3057\u3044\u30BB\u30C3\u30B7\u30E7\u30F3`, "session.untitled": `\u7121\u984C`, "shortcut.noSession": `\u5148\u306B\u30BB\u30C3\u30B7\u30E7\u30F3\u3092\u9078\u629E\u3057\u3066\u304F\u3060\u3055\u3044`, "shortcut.closeDialog": `\u5148\u306B\u958B\u3044\u3066\u3044\u308B\u30C0\u30A4\u30A2\u30ED\u30B0\u3092\u9589\u3058\u3066\u304F\u3060\u3055\u3044`, "shortcut.closePanel": `\u958B\u3044\u3066\u3044\u308B\u30D1\u30CD\u30EB\u3092\u9589\u3058\u3066\u30BB\u30C3\u30B7\u30E7\u30F3\u306B\u623B\u3063\u3066\u304F\u3060\u3055\u3044`, "shortcut.archivedReading": `\u30A2\u30FC\u30AB\u30A4\u30D6\u6E08\u307F\u306E\u30BB\u30C3\u30B7\u30E7\u30F3\u306B\u306F\u672A\u8AAD\u306E\u901A\u77E5\u304C\u3042\u308A\u307E\u305B\u3093`, "shortcut.toggleRead": `\u65E2\u8AAD\u30FB\u672A\u8AAD\u3092\u5207\u308A\u66FF\u3048`, "shortcut.readingUnavailable": `\u73FE\u5728\u3001\u65E2\u8AAD\u72B6\u614B\u3092\u5909\u66F4\u3067\u304D\u307E\u305B\u3093\u3002\u30DA\u30FC\u30B8\u3092\u518D\u8AAD\u307F\u8FBC\u307F\u3057\u3066\u63A5\u7D9A\u3057\u76F4\u3057\u3066\u304F\u3060\u3055\u3044\u3002`, "shortcut.noPicker": `\u30C7\u30A3\u30EC\u30AF\u30C8\u30EA\u30D4\u30C3\u30AB\u30FC\u3092\u5229\u7528\u3067\u304D\u307E\u305B\u3093`, "shortcut.directoryBusy": `\u30EF\u30FC\u30AF\u30B9\u30DA\u30FC\u30B9\u3092\u9078\u629E\u307E\u305F\u306F\u8FFD\u52A0\u3057\u3066\u3044\u307E\u3059`, "shortcut.noCompletedTurn": `\u3053\u306E\u30BB\u30C3\u30B7\u30E7\u30F3\u306B\u306F\u5B8C\u4E86\u3057\u305F\u30BF\u30FC\u30F3\u304C\u3042\u308A\u307E\u305B\u3093`, "shortcut.forkFailed": `\u30BB\u30C3\u30B7\u30E7\u30F3\u3092\u30D5\u30A9\u30FC\u30AF\u3067\u304D\u307E\u305B\u3093\u3067\u3057\u305F\u3002\u3082\u3046\u4E00\u5EA6\u304A\u8A66\u3057\u304F\u3060\u3055\u3044\u3002`, "section.workspaces": `\u30EF\u30FC\u30AF\u30B9\u30DA\u30FC\u30B9`, "section.sessions": `\u30BB\u30C3\u30B7\u30E7\u30F3`, "viewOptions.label": `\u8868\u793A\u30AA\u30D7\u30B7\u30E7\u30F3`, "groupBy.label": `\u30B0\u30EB\u30FC\u30D7\u5316`, "groupBy.workspace": `\u30EF\u30FC\u30AF\u30B9\u30DA\u30FC\u30B9`, "groupBy.workspaceTree": `\u30EF\u30FC\u30AF\u30B9\u30DA\u30FC\u30B9\u30C4\u30EA\u30FC`, "groupBy.flat": `1\u3064\u306E\u30EA\u30B9\u30C8`, "orderBy.label": `\u4E26\u3073\u9806`, "orderBy.manual": `\u624B\u52D5`, "orderBy.updated": `\u6700\u7D42\u66F4\u65B0`, "filterBy.label": `\u30BB\u30C3\u30B7\u30E7\u30F3\u3092\u7D5E\u308A\u8FBC\u3080`, "viewOptions.hideArchived": `\u30A2\u30FC\u30AB\u30A4\u30D6\u3092\u975E\u8868\u793A`, "viewOptions.showArchived": `\u3059\u3079\u3066\u306E\u4F1A\u8A71\uFF08\u30A2\u30FC\u30AB\u30A4\u30D6\u3092\u8868\u793A\uFF09`, "viewOptions.onlyArchived": `\u30A2\u30FC\u30AB\u30A4\u30D6\u306E\u307F`, "sessions.expand": `\u3055\u3089\u306B{n}\u4EF6\u306E\u30BB\u30C3\u30B7\u30E7\u30F3\u3092\u8868\u793A`, "sessions.collapse": `\u6298\u308A\u305F\u305F\u3080`, "empty.none": `\u30BB\u30C3\u30B7\u30E7\u30F3\u306F\u307E\u3060\u3042\u308A\u307E\u305B\u3093`, "empty.noneArchived": `\u30A2\u30FC\u30AB\u30A4\u30D6\u3055\u308C\u305F\u30BB\u30C3\u30B7\u30E7\u30F3\u306F\u307E\u3060\u3042\u308A\u307E\u305B\u3093`, "empty.viewOthers": `\u4ED6\u306E\u30BB\u30C3\u30B7\u30E7\u30F3\u3092\u8868\u793A`, "empty.noMatches": `\u4E00\u81F4\u306A\u3057`, "workspace.add": `\u30EF\u30FC\u30AF\u30B9\u30DA\u30FC\u30B9\u3092\u8FFD\u52A0`, "search.sessions.aria": `\u30BB\u30C3\u30B7\u30E7\u30F3\u3092\u691C\u7D22`, "search.placeholder": `\u30BB\u30C3\u30B7\u30E7\u30F3\u3092\u691C\u7D22`, "search.clear": `\u691C\u7D22\u3092\u30AF\u30EA\u30A2`, "search.results.aria": `\u691C\u7D22\u7D50\u679C`, "search.pending": `\u30BB\u30C3\u30B7\u30E7\u30F3\u5C65\u6B74\u3092\u691C\u7D22\u4E2D\u2026`, "search.noMatches": `\u4E00\u81F4\u3059\u308B\u30BB\u30C3\u30B7\u30E7\u30F3\u306F\u3042\u308A\u307E\u305B\u3093`, "search.more": `\u3082\u3063\u3068\u898B\u308B`, "search.metadataOnly": `\u691C\u7D22\u5BFE\u8C61\u306F\u30BB\u30C3\u30B7\u30E7\u30F3\u306E\u30BF\u30A4\u30C8\u30EB\u3001\u30EF\u30FC\u30AF\u30B9\u30DA\u30FC\u30B9\u3001\u30BB\u30C3\u30B7\u30E7\u30F3 ID \u306E\u307F\u3067\u3059\u3002`, "menu.addWorkspace": `\u30EF\u30FC\u30AF\u30B9\u30DA\u30FC\u30B9\u3092\u8FFD\u52A0\u2026`, "picker.loading": `\u30EF\u30FC\u30AF\u30B9\u30DA\u30FC\u30B9\u3092\u8AAD\u307F\u8FBC\u307F\u4E2D\u2026`, "picker.search": `\u30EF\u30FC\u30AF\u30B9\u30DA\u30FC\u30B9\u3092\u691C\u7D22`, "picker.noResults": `\u4E00\u81F4\u3059\u308B\u30EF\u30FC\u30AF\u30B9\u30DA\u30FC\u30B9\u304C\u3042\u308A\u307E\u305B\u3093`, "folderError.title": `\u30D5\u30A9\u30EB\u30C0\u30FC\u3092\u958B\u3051\u307E\u305B\u3093\u3067\u3057\u305F`, "folderError.retry": `\u9078\u3073\u76F4\u3059`, "rename": `\u540D\u524D\u3092\u5909\u66F4`, "rename.session.title": `\u30BB\u30C3\u30B7\u30E7\u30F3\u540D\u3092\u5909\u66F4`, "field.workspaceName": `\u30EF\u30FC\u30AF\u30B9\u30DA\u30FC\u30B9\u540D`, "field.sessionName": `\u30BB\u30C3\u30B7\u30E7\u30F3\u540D`, "delete.workspace": `\u30EF\u30FC\u30AF\u30B9\u30DA\u30FC\u30B9\u3092\u524A\u9664`, "delete.desc": `\u300C{name}\u300D\u3092\u30EF\u30FC\u30AF\u30B9\u30DA\u30FC\u30B9\u4E00\u89A7\u304B\u3089\u524A\u9664\u3057\u307E\u3059\u3002\u30D5\u30A9\u30EB\u30C0\u3068\u30BB\u30C3\u30B7\u30E7\u30F3\u30ED\u30B0\u306F\u4FDD\u6301\u3055\u308C\u307E\u3059\u3002\u3053\u306E\u30EF\u30FC\u30AF\u30B9\u30DA\u30FC\u30B9\u306E\u30BB\u30C3\u30B7\u30E7\u30F3\u306F\u300C\u672A\u5206\u985E\u300D\u306B\u8868\u793A\u3055\u308C\u307E\u3059\u3002`, "delete.pending": `\u30EF\u30FC\u30AF\u30B9\u30DA\u30FC\u30B9\u3092\u524A\u9664\u4E2D\u2026`, "menu.fork": `\u30BB\u30C3\u30B7\u30E7\u30F3\u3092\u30D5\u30A9\u30FC\u30AF`, "menu.archiveSession": `\u30BB\u30C3\u30B7\u30E7\u30F3\u3092\u30A2\u30FC\u30AB\u30A4\u30D6`, "menu.unarchiveSession": `\u30BB\u30C3\u30B7\u30E7\u30F3\u306E\u30A2\u30FC\u30AB\u30A4\u30D6\u3092\u89E3\u9664`, "menu.archiveAllSessions": `\u3059\u3079\u3066\u306E\u30BB\u30C3\u30B7\u30E7\u30F3\u3092\u30A2\u30FC\u30AB\u30A4\u30D6`, "toast.workspaceSessionsArchived.one": `{n} \u4EF6\u306E\u30BB\u30C3\u30B7\u30E7\u30F3\u3092\u30A2\u30FC\u30AB\u30A4\u30D6\u3057\u307E\u3057\u305F`, "toast.workspaceSessionsArchived.other": `{n} \u4EF6\u306E\u30BB\u30C3\u30B7\u30E7\u30F3\u3092\u30A2\u30FC\u30AB\u30A4\u30D6\u3057\u307E\u3057\u305F`, "toast.workspaceSessionsArchivedFilter": `\u3002`, "toast.workspaceSessionsActive.one": `{n} \u4EF6\u306E\u30BB\u30C3\u30B7\u30E7\u30F3\u304C\u5B9F\u884C\u4E2D\u3067\u3059\u3002\u505C\u6B62\u3057\u3066\u304B\u3089\u3082\u3046\u4E00\u5EA6\u304A\u8A66\u3057\u304F\u3060\u3055\u3044\u3002`, "toast.workspaceSessionsActive.other": `{n} \u4EF6\u306E\u30BB\u30C3\u30B7\u30E7\u30F3\u304C\u5B9F\u884C\u4E2D\u3067\u3059\u3002\u505C\u6B62\u3057\u3066\u304B\u3089\u3082\u3046\u4E00\u5EA6\u304A\u8A66\u3057\u304F\u3060\u3055\u3044\u3002`, "toast.workspaceSessionsArchiveFailed": `\u30A2\u30FC\u30AB\u30A4\u30D6\u306B\u5931\u6557\u3057\u307E\u3057\u305F\u3002\u5F8C\u3067\u3082\u3046\u4E00\u5EA6\u304A\u8A66\u3057\u304F\u3060\u3055\u3044\u3002`, "menu.pinSession": `\u30BB\u30C3\u30B7\u30E7\u30F3\u3092\u30D4\u30F3\u7559\u3081`, "menu.unpinSession": `\u30BB\u30C3\u30B7\u30E7\u30F3\u306E\u30D4\u30F3\u7559\u3081\u3092\u89E3\u9664`, "menu.sessionId": `\u30BB\u30C3\u30B7\u30E7\u30F3ID\u3092\u30B3\u30D4\u30FC`, "toast.sessionIdCopied": `\u30BB\u30C3\u30B7\u30E7\u30F3ID\u3092\u30B3\u30D4\u30FC\u3057\u307E\u3057\u305F`, "toast.sessionIdCopyFailed": `\u30B3\u30D4\u30FC\u306B\u5931\u6557\u3057\u307E\u3057\u305F\u3002\u3082\u3046\u4E00\u5EA6\u304A\u8A66\u3057\u304F\u3060\u3055\u3044\u3002`, "row.archived": `\u30A2\u30FC\u30AB\u30A4\u30D6\u6E08\u307F`, "row.pinned": `\u30D4\u30F3\u7559\u3081\u6E08\u307F`, "toast.archivedNotOpenable": `\u30A2\u30FC\u30AB\u30A4\u30D6\u6E08\u307F\u30BB\u30C3\u30B7\u30E7\u30F3\u306F\u958B\u3051\u307E\u305B\u3093\u3002\u30A2\u30FC\u30AB\u30A4\u30D6\u3092\u89E3\u9664\u3057\u3066\u8868\u793A\u3057\u3066\u304F\u3060\u3055\u3044\u3002`, "toast.archived": `\u30BB\u30C3\u30B7\u30E7\u30F3\u3092\u30A2\u30FC\u30AB\u30A4\u30D6\u3057\u307E\u3057\u305F\u3002`, "toast.stoppedAndArchived": `\u30BB\u30C3\u30B7\u30E7\u30F3\u3092\u505C\u6B62\u3057\u3066\u30A2\u30FC\u30AB\u30A4\u30D6\u3057\u307E\u3057\u305F\u3002`, "archive.confirm.title": `\u3053\u306E\u30BB\u30C3\u30B7\u30E7\u30F3\u3092\u505C\u6B62\u3057\u3066\u30A2\u30FC\u30AB\u30A4\u30D6\u3057\u307E\u3059\u304B\uFF1F`, "archive.confirm.desc": `\u300C{title}\u300D\u306B\u306F\u9032\u884C\u4E2D\u306E\u4F5C\u696D\u304C\u3042\u308A\u307E\u3059\u3002\u30A2\u30FC\u30AB\u30A4\u30D6\u3059\u308B\u3068\u307E\u305A\u505C\u6B62\u3055\u308C\u307E\u3059\u3002\u30BB\u30C3\u30B7\u30E7\u30F3\u306F\u5F8C\u304B\u3089\u30B5\u30A4\u30C9\u30D0\u30FC\u306E\u300C\u3059\u3079\u3066\u306E\u4F1A\u8A71\uFF08\u30A2\u30FC\u30AB\u30A4\u30D6\u3092\u8868\u793A\uFF09\u300D\u30D5\u30A3\u30EB\u30BF\u30FC\u3067\u5FA9\u5143\u3067\u304D\u307E\u3059\u304C\u3001\u505C\u6B62\u3055\u308C\u305F\u4F5C\u696D\u306F\u81EA\u52D5\u7684\u306B\u518D\u958B\u3055\u308C\u307E\u305B\u3093\u3002`, "archive.confirm.activity": `\u505C\u6B62\u3055\u308C\u308B\u4F5C\u696D`, "archive.confirm.turn": `\u9032\u884C\u4E2D\u306E\u30BF\u30FC\u30F3`, "archive.confirm.subagents.one": `\u5B9F\u884C\u4E2D\u306E\u30B5\u30D6\u30A8\u30FC\u30B8\u30A7\u30F3\u30C8 {n} \u4EF6: {names}`, "archive.confirm.subagents.other": `\u5B9F\u884C\u4E2D\u306E\u30B5\u30D6\u30A8\u30FC\u30B8\u30A7\u30F3\u30C8 {n} \u4EF6: {names}`, "archive.confirm.jobs.one": `\u30D0\u30C3\u30AF\u30B0\u30E9\u30A6\u30F3\u30C9\u30B8\u30E7\u30D6 {n} \u4EF6: {names}`, "archive.confirm.jobs.other": `\u30D0\u30C3\u30AF\u30B0\u30E9\u30A6\u30F3\u30C9\u30B8\u30E7\u30D6 {n} \u4EF6: {names}`, "archive.confirm.schedules.one": `\u30B9\u30B1\u30B8\u30E5\u30FC\u30EB\u3055\u308C\u305F\u30EA\u30DE\u30A4\u30F3\u30C0\u30FC {n} \u4EF6: {names}`, "archive.confirm.schedules.other": `\u30B9\u30B1\u30B8\u30E5\u30FC\u30EB\u3055\u308C\u305F\u30EA\u30DE\u30A4\u30F3\u30C0\u30FC {n} \u4EF6: {names}`, "archive.confirm.other.one": `\u305D\u306E\u4ED6\u306E\u4F5C\u696D {n} \u4EF6\uFF08{kind}\uFF09`, "archive.confirm.other.other": `\u305D\u306E\u4ED6\u306E\u4F5C\u696D {n} \u4EF6\uFF08{kind}\uFF09`, "archive.confirm.listSeparator": `\u3001`, "archive.confirm.action": `\u505C\u6B62\u3057\u3066\u30A2\u30FC\u30AB\u30A4\u30D6`, "archive.confirm.pending": `\u505C\u6B62\u3057\u3066\u30A2\u30FC\u30AB\u30A4\u30D6\u4E2D\u2026`, "toast.archivedUndo": `\u5143\u306B\u623B\u3059`, "toast.archivedOr": ` \u307E\u305F\u306F `, "toast.archivedFilter": `\u30A2\u30FC\u30AB\u30A4\u30D6\u6E08\u307F\u30BB\u30C3\u30B7\u30E7\u30F3\u3092\u7D5E\u308A\u8FBC\u3080`, "toast.pinFailed": `\u30D4\u30F3\u7559\u3081\u306B\u5931\u6557\u3057\u307E\u3057\u305F\u3002\u5F8C\u3067\u3082\u3046\u4E00\u5EA6\u304A\u8A66\u3057\u304F\u3060\u3055\u3044\u3002`, "toast.unpinFailed": `\u30D4\u30F3\u7559\u3081\u306E\u89E3\u9664\u306B\u5931\u6557\u3057\u307E\u3057\u305F\u3002\u5F8C\u3067\u3082\u3046\u4E00\u5EA6\u304A\u8A66\u3057\u304F\u3060\u3055\u3044\u3002`, "toast.createFailed": `\u65B0\u3057\u3044\u30BB\u30C3\u30B7\u30E7\u30F3\u306E\u4F5C\u6210\u306B\u5931\u6557\u3057\u307E\u3057\u305F: {message}`, "toast.forkRequiresOpen": `\u30D6\u30E9\u30F3\u30C1\u3092\u4F5C\u6210\u3059\u308B\u524D\u306B\u3001\u79FB\u884C\u3092\u5B8C\u4E86\u3059\u308B\u305F\u3081\u5143\u306E\u30BB\u30C3\u30B7\u30E7\u30F3\u3092\u958B\u3044\u3066\u304F\u3060\u3055\u3044\u3002`, "toast.openForkSource": `\u5143\u306E\u30BB\u30C3\u30B7\u30E7\u30F3\u3092\u958B\u304F`, "sessions.count.one": `\u30BB\u30C3\u30B7\u30E7\u30F3 {n} \u4EF6`, "sessions.count.other": `\u30BB\u30C3\u30B7\u30E7\u30F3 {n} \u4EF6`, "actions.workspace.aria": `{name} \u306E\u30EF\u30FC\u30AF\u30B9\u30DA\u30FC\u30B9\u64CD\u4F5C`, "actions.session.aria": `{name} \u306E\u30BB\u30C3\u30B7\u30E7\u30F3\u64CD\u4F5C`, "actions.archive": `\u30A2\u30FC\u30AB\u30A4\u30D6`, "actions.unarchive": `\u30A2\u30FC\u30AB\u30A4\u30D6\u3092\u89E3\u9664`, "actions.pin": `\u30D4\u30F3\u7559\u3081`, "actions.unpin": `\u30D4\u30F3\u7559\u3081\u3092\u89E3\u9664`, "actions.newSession": `\u65B0\u3057\u3044\u30BB\u30C3\u30B7\u30E7\u30F3`, "actions.newSession.aria": `{name} \u3067\u65B0\u3057\u3044\u30BB\u30C3\u30B7\u30E7\u30F3`, "status.running": `\u5B9F\u884C\u4E2D`, "status.subagentsRunning.one": `\u30B5\u30D6\u30A8\u30FC\u30B8\u30A7\u30F3\u30C8 {n} \u4EF6\u304C\u5B9F\u884C\u4E2D`, "status.subagentsRunning.other": `\u30B5\u30D6\u30A8\u30FC\u30B8\u30A7\u30F3\u30C8 {n} \u4EF6\u304C\u5B9F\u884C\u4E2D`, "status.idle": `\u5F85\u6A5F\u4E2D`, "status.waitingApproval": `\u627F\u8A8D\u5F85\u3061`, "status.planReview": `\u8A08\u753B\u306E\u30EC\u30D3\u30E5\u30FC\u5F85\u3061`, "status.waitingAnswer": `\u56DE\u7B54\u5F85\u3061`, "status.compact.approval": `\u627F\u8A8D`, "status.compact.planReview": `\u8A08\u753B\u30EC\u30D3\u30E5\u30FC`, "status.compact.answer": `\u56DE\u7B54`, "status.unread": `\u672A\u8AAD`, "status.failed": `\u5B9F\u884C\u30A8\u30E9\u30FC`, "menu.markRead": `\u65E2\u8AAD\u306B\u3059\u308B`, "menu.markUnread": `\u672A\u8AAD\u306B\u3059\u308B`, "toast.readingFailed": `\u65E2\u8AAD\u72B6\u614B\u3092\u78BA\u8A8D\u3067\u304D\u307E\u305B\u3093\u3067\u3057\u305F\u3002\u518D\u8A66\u884C\u3057\u3066\u304F\u3060\u3055\u3044\u3002`, "hover.created": `\u4F5C\u6210\u65E5\u6642 {time}`, "hover.copied": `\u30B3\u30D4\u30FC\u3057\u307E\u3057\u305F`, "date.ymd": `{y}-{m}-{d}`, "time.now": `\u4ECA`, "time.minutes": `{n}\u5206`, "time.hours": `{n}\u6642\u9593`, "time.days": `{n}\u65E5`, "time.months": `{n}\u304B\u6708`, "time.years": `{n}\u5E74`, "time.ago": `{t}\u524D`, "project.edit": `\u30EF\u30FC\u30AF\u30B9\u30DA\u30FC\u30B9\u3092\u7DE8\u96C6\u2026`, "project.edit.title": `\u30EF\u30FC\u30AF\u30B9\u30DA\u30FC\u30B9\u3092\u7DE8\u96C6`, "project.field.folders": `\u30D5\u30A9\u30EB\u30C0\u30FC`, "project.field.foldersHint": `\u30D5\u30A9\u30EB\u30C0\u30FC\u306E\u5909\u66F4\u306F\u3001\u3053\u306E\u30EF\u30FC\u30AF\u30B9\u30DA\u30FC\u30B9\u306E\u3059\u3079\u3066\u306E\u30BB\u30C3\u30B7\u30E7\u30F3\u306B\u9069\u7528\u3055\u308C\u307E\u3059\u3002\u65E2\u5B58\u306E\u30BB\u30C3\u30B7\u30E7\u30F3\u306F\u6B21\u306E\u30BF\u30FC\u30F3\u304B\u3089\u65B0\u3057\u3044\u30D5\u30A9\u30EB\u30C0\u30FC\u3092\u4F7F\u3044\u307E\u3059\u3002`, "project.folder.main": `\u30E1\u30A4\u30F3\u30D5\u30A9\u30EB\u30C0\u30FC`, "project.folder.makeMain": `\u30E1\u30A4\u30F3\u30D5\u30A9\u30EB\u30C0\u30FC\u306B\u3059\u308B`, "project.folder.remove": `{name} \u3092\u524A\u9664`, "project.folder.add": `\u30D5\u30A9\u30EB\u30C0\u30FC\u3092\u8FFD\u52A0`, "project.folder.unavailable": `\u5229\u7528\u4E0D\u53EF`, "project.folder.unavailableReason": `\u3053\u306E\u30D5\u30A9\u30EB\u30C0\u30FC\u306F\u5B58\u5728\u3057\u306A\u3044\u304B\u3001\u30D5\u30A9\u30EB\u30C0\u30FC\u3067\u306F\u3042\u308A\u307E\u305B\u3093`, "project.error.foldersUnavailable": `\u300C\u5229\u7528\u4E0D\u53EF\u300D\u3068\u8868\u793A\u3055\u308C\u305F\u30D5\u30A9\u30EB\u30C0\u30FC\u306F\u3001\u5B58\u5728\u3057\u306A\u3044\u304B\u30D5\u30A9\u30EB\u30C0\u30FC\u3067\u306F\u3042\u308A\u307E\u305B\u3093\u3002\u524A\u9664\u3057\u3066\u304B\u3089\u3082\u3046\u4E00\u5EA6\u304A\u8A66\u3057\u304F\u3060\u3055\u3044\u3002`, "project.error.foldersInvalid": `\u4E00\u89A7\u306B\u3001\u5B58\u5728\u3057\u306A\u3044\u304B\u30D5\u30A9\u30EB\u30C0\u30FC\u3067\u306F\u306A\u3044\u9805\u76EE\u304C\u3042\u308A\u307E\u3059\u3002\u524A\u9664\u3057\u3066\u304B\u3089\u3082\u3046\u4E00\u5EA6\u304A\u8A66\u3057\u304F\u3060\u3055\u3044\u3002`, "project.error.gone": `\u3053\u306E\u30EF\u30FC\u30AF\u30B9\u30DA\u30FC\u30B9\u306F\u65E2\u306B\u5B58\u5728\u3057\u307E\u305B\u3093\u3002`, "project.error.saveFailed": `\u30EF\u30FC\u30AF\u30B9\u30DA\u30FC\u30B9\u3092\u4FDD\u5B58\u3067\u304D\u307E\u305B\u3093\u3067\u3057\u305F\u3002\u3082\u3046\u4E00\u5EA6\u304A\u8A66\u3057\u304F\u3060\u3055\u3044\u3002` };
    const es = { "defaultWorkspace.failed": `No se puede crear el espacio de trabajo predeterminado. Utilice Elegir espacio de trabajo para seleccionar una carpeta.`, "draft.workspaceRequired": `Elija un espacio de trabajo primero.`, "draft.initializationFailed": `No se pudo completar el borrador. Int\xE9ntelo de nuevo en breve.`, "group.ungrouped": `Desagrupados`, "session.new": `Nueva sesi\xF3n`, "session.untitled": `Sin t\xEDtulo`, "shortcut.noSession": `Seleccione una sesi\xF3n primero`, "shortcut.closeDialog": `Cierre primero el cuadro de di\xE1logo abierto`, "shortcut.closePanel": `Cierre el panel abierto para volver a la sesi\xF3n`, "shortcut.archivedReading": `Las sesiones archivadas no tienen avisos de no le\xEDdo`, "shortcut.toggleRead": `Alternar le\xEDdo/no le\xEDdo`, "shortcut.readingUnavailable": `El estado de lectura no est\xE1 disponible. Recarga la p\xE1gina para volver a conectarte.`, "shortcut.noPicker": `Selector de directorio no disponible`, "shortcut.directoryBusy": `Seleccionar o agregar un espacio de trabajo`, "shortcut.noCompletedTurn": `Esta sesi\xF3n no tiene turno completo`, "shortcut.forkFailed": `No se pudo bifurcar la sesi\xF3n. Intentar otra vez.`, "section.workspaces": `Espacios de trabajo`, "section.sessions": `Sesiones`, "viewOptions.label": `Ver opciones`, "groupBy.label": `Agrupar por`, "groupBy.workspace": `Espacio de trabajo`, "groupBy.workspaceTree": `\xC1rbol del espacio de trabajo`, "groupBy.flat": `en una lista`, "orderBy.label": `Ordenar por`, "orderBy.manual": `manuales`, "orderBy.updated": `\xDAltima actualizaci\xF3n`, "filterBy.label": `Filtrar sesiones`, "viewOptions.hideArchived": `Ocultar archivado`, "viewOptions.showArchived": `Todas las conversaciones (mostrar archivadas)`, "viewOptions.onlyArchived": `S\xF3lo archivado`, "sessions.expand": `Mostrar {n} m\xE1s sesiones`, "sessions.collapse": `Mostrar menos`, "empty.none": `A\xFAn no hay sesiones`, "empty.noneArchived": `A\xFAn no hay sesiones archivadas`, "empty.viewOthers": `Ver otras sesiones`, "empty.noMatches": `No hay coincidencias`, "workspace.add": `Agregar espacio de trabajo`, "search.sessions.aria": `Buscar sesiones`, "search.placeholder": `Buscar sesiones`, "search.clear": `Borrar b\xFAsqueda`, "search.results.aria": `Resultados de la b\xFAsqueda`, "search.pending": `Buscando el historial de sesiones\u2026`, "search.noMatches": `No hay sesiones coincidentes`, "search.more": `M\xE1s`, "search.metadataOnly": `La b\xFAsqueda solo incluye t\xEDtulos de sesi\xF3n, espacios de trabajo e ID de sesi\xF3n.`, "menu.addWorkspace": `Agregar espacio de trabajo\u2026`, "picker.loading": `Cargando espacios de trabajo\u2026`, "picker.search": `Buscar espacios de trabajo`, "picker.noResults": `No se encontraron espacios de trabajo`, "folderError.title": `No se pudo abrir la carpeta`, "folderError.retry": `Elige de nuevo`, "rename": `Cambiar nombre`, "rename.session.title": `Cambiar nombre de sesi\xF3n`, "field.workspaceName": `Nombre del espacio de trabajo`, "field.sessionName": `Nombre de la sesi\xF3n`, "delete.workspace": `Eliminar espacio de trabajo`, "delete.desc": `Esto elimina "{name}" de la lista de espacios de trabajo. Se conservar\xE1n los registros de carpetas y sesiones. Sus sesiones aparecer\xE1n en Desagrupadas.`, "delete.pending": `Eliminando espacio de trabajo\u2026`, "menu.fork": `Crear una bifurcaci\xF3n de la sesi\xF3n`, "menu.archiveSession": `Sesi\xF3n de archivo`, "menu.unarchiveSession": `Desarchivar sesi\xF3n`, "menu.archiveAllSessions": `Archivar todas las sesiones`, "toast.workspaceSessionsArchived.one": `Se archiv\xF3 {n} sesi\xF3n`, "toast.workspaceSessionsArchived.other": `Se archivaron {n} sesiones`, "toast.workspaceSessionsArchivedFilter": `. Puedes `, "toast.workspaceSessionsActive.one": `{n} sesi\xF3n sigue en ejecuci\xF3n. Detenla e int\xE9ntalo de nuevo.`, "toast.workspaceSessionsActive.other": `{n} sesiones siguen en ejecuci\xF3n. Detenlas e int\xE9ntalo de nuevo.`, "toast.workspaceSessionsArchiveFailed": `No se pudo archivar. Int\xE9ntalo de nuevo m\xE1s tarde.`, "menu.pinSession": `Fijar sesi\xF3n`, "menu.unpinSession": `Desfijar sesi\xF3n`, "menu.sessionId": `Copiar ID de sesi\xF3n`, "toast.sessionIdCopied": `ID de sesi\xF3n copiada`, "toast.sessionIdCopyFailed": `La copia fall\xF3. Intentar otra vez.`, "row.archived": `Archivado`, "row.pinned": `Fijado`, "toast.archivedNotOpenable": `Las sesiones archivadas no se pueden abrir. Desarchivarlo para verlo.`, "toast.archived": `Sesi\xF3n archivada. tu puedes `, "toast.stoppedAndArchived": `Sesi\xF3n detenida y archivada. tu puedes `, "archive.confirm.title": `\xBFDetener y archivar esta sesi\xF3n?`, "archive.confirm.desc": `\u201C{title}\u201D todav\xEDa tiene trabajo en progreso. Archivarlo lo detiene primero; puedes restaurar la sesi\xF3n m\xE1s tarde desde el filtro \u201CTodas las conversaciones (mostrar archivadas)\u201D en la barra lateral, y el trabajo detenido no se reanudar\xE1 por s\xED solo.`, "archive.confirm.activity": `Trabajo que ser\xE1 detenido`, "archive.confirm.turn": `El turno en curso`, "archive.confirm.subagents.one": `{n} ejecutando subagente: {names}`, "archive.confirm.subagents.other": `{n} ejecutando subagentes: {names}`, "archive.confirm.jobs.one": `Trabajo en segundo plano {n}: {names}`, "archive.confirm.jobs.other": `Trabajos en segundo plano {n}: {names}`, "archive.confirm.schedules.one": `Recordatorio programado {n}: {names}`, "archive.confirm.schedules.other": `{n} recordatorios programados: {names}`, "archive.confirm.other.one": `{n} otro elemento de trabajo ({kind})`, "archive.confirm.other.other": `{n} otros elementos de trabajo ({kind})`, "archive.confirm.listSeparator": `, `, "archive.confirm.action": `Detener y archivar`, "archive.confirm.pending": `Deteniendo y archivando\u2026`, "toast.archivedUndo": `deshacer`, "toast.archivedOr": ` o `, "toast.archivedFilter": `filtrar sesiones archivadas`, "toast.pinFailed": `No se pudo fijar. Int\xE9ntalo de nuevo m\xE1s tarde.`, "toast.unpinFailed": `No se pudo desfijar. Int\xE9ntalo de nuevo m\xE1s tarde.`, "toast.createFailed": `Nueva sesi\xF3n fall\xF3: {message}`, "toast.forkRequiresOpen": `Abra la sesi\xF3n original para completar la migraci\xF3n antes de crear una rama.`, "toast.openForkSource": `Abrir sesi\xF3n original`, "sessions.count.one": `Sesi\xF3n {n}`, "sessions.count.other": `Sesiones {n}`, "actions.workspace.aria": `Acciones del espacio de trabajo para {name}`, "actions.session.aria": `Acciones de sesi\xF3n para {name}`, "actions.archive": `Archivo`, "actions.unarchive": `Desarchivar`, "actions.pin": `Fijar`, "actions.unpin": `Desfijar`, "actions.newSession": `Nueva sesi\xF3n`, "actions.newSession.aria": `Nueva sesi\xF3n en {name}`, "status.running": `corriendo`, "status.subagentsRunning.one": `Subagente {n} ejecut\xE1ndose`, "status.subagentsRunning.other": `Subagentes {n} ejecut\xE1ndose`, "status.idle": `inactivo`, "status.waitingApproval": `Esperando aprobaci\xF3n`, "status.planReview": `Plan pendiente de revisi\xF3n`, "status.waitingAnswer": `esperando respuesta`, "status.compact.approval": `Aprobaci\xF3n`, "status.compact.planReview": `Revisi\xF3n del plan`, "status.compact.answer": `respuesta`, "status.unread": `No le\xEDdo`, "status.failed": `La ejecuci\xF3n ha fallado`, "menu.markRead": `Marcar como le\xEDdo`, "menu.markUnread": `Marcar como no le\xEDdo`, "toast.readingFailed": `No se pudo confirmar el estado de lectura. Int\xE9ntalo de nuevo.`, "hover.created": `Creado {time}`, "hover.copied": `Copiado`, "date.ymd": `{y}-{m}-{d}`, "time.now": `ahora`, "time.minutes": `{n}min`, "time.hours": `{n}h`, "time.days": `{n}d`, "time.months": `{n}mo`, "time.years": `{n}y`, "time.ago": `Hace {t}`, "project.edit": `Editar espacio de trabajo\u2026`, "project.edit.title": `Editar espacio de trabajo`, "project.field.folders": `Carpetas`, "project.field.foldersHint": `Los cambios en las carpetas se aplican a todas las sesiones de este espacio de trabajo. Las sesiones existentes usan las carpetas nuevas a partir de su siguiente turno.`, "project.folder.main": `Carpeta principal`, "project.folder.makeMain": `Usar como carpeta principal`, "project.folder.remove": `Quitar {name}`, "project.folder.add": `Agregar carpeta`, "project.folder.unavailable": `No disponible`, "project.folder.unavailableReason": `Esta carpeta no existe o no es una carpeta`, "project.error.foldersUnavailable": `Una carpeta marcada como \xABNo disponible\xBB no existe o no es una carpeta. Qu\xEDtala e int\xE9ntalo de nuevo.`, "project.error.foldersInvalid": `Una carpeta de la lista no existe o no es una carpeta. Qu\xEDtala e int\xE9ntalo de nuevo.`, "project.error.gone": `Este espacio de trabajo ya no existe.`, "project.error.saveFailed": `No se pudo guardar el espacio de trabajo. Int\xE9ntalo de nuevo.` };
    const fr2 = { "defaultWorkspace.failed": `Impossible de cr\xE9er un espace de travail par d\xE9faut. Utilisez Choisir un espace de travail pour s\xE9lectionner un dossier.`, "draft.workspaceRequired": `Choisissez d'abord un espace de travail.`, "draft.initializationFailed": `Impossible de remplir le projet. Veuillez r\xE9essayer sous peu.`, "group.ungrouped": `Non group\xE9`, "session.new": `Nouvelle s\xE9ance`, "session.untitled": `Sans titre`, "shortcut.noSession": `S\xE9lectionnez d'abord une session`, "shortcut.closeDialog": `Fermez d'abord la bo\xEEte de dialogue ouverte`, "shortcut.closePanel": `Fermez le panneau ouvert pour revenir \xE0 la session`, "shortcut.archivedReading": `Les sessions archiv\xE9es n'ont pas de rappel non lu`, "shortcut.toggleRead": `Basculer lu/non lu`, "shortcut.readingUnavailable": `Le statut de lecture est indisponible. Rechargez la page pour vous reconnecter.`, "shortcut.noPicker": `S\xE9lecteur de r\xE9pertoire indisponible`, "shortcut.directoryBusy": `S\xE9lection ou ajout d'un espace de travail`, "shortcut.noCompletedTurn": `Cette session n'a pas de tour termin\xE9`, "shortcut.forkFailed": `Impossible de bifurquer la session. Essayer \xE0 nouveau.`, "section.workspaces": `Espaces de travail`, "section.sessions": `S\xE9ances`, "viewOptions.label": `Afficher les options`, "groupBy.label": `Regrouper par`, "groupBy.workspace": `Espace de travail`, "groupBy.workspaceTree": `Arborescence de l'espace de travail`, "groupBy.flat": `Dans une liste`, "orderBy.label": `Commander par`, "orderBy.manual": `Manuel`, "orderBy.updated": `Derni\xE8re mise \xE0 jour`, "filterBy.label": `Filtrer les sessions`, "viewOptions.hideArchived": `Masquer les archives`, "viewOptions.showArchived": `Toutes les conversations (afficher les archives)`, "viewOptions.onlyArchived": `Archiv\xE9 uniquement`, "sessions.expand": `Afficher {n} plus de sessions`, "sessions.collapse": `Afficher moins`, "empty.none": `Aucune s\xE9ance pour l'instant`, "empty.noneArchived": `Aucune session archiv\xE9e pour l'instant`, "empty.viewOthers": `Voir les autres s\xE9ances`, "empty.noMatches": `Aucune correspondance`, "workspace.add": `Ajouter un espace de travail`, "search.sessions.aria": `Rechercher des sessions`, "search.placeholder": `Rechercher des sessions`, "search.clear": `Effacer la recherche`, "search.results.aria": `R\xE9sultats de la recherche`, "search.pending": `Recherche dans l'historique des sessions\u2026`, "search.noMatches": `Aucune session correspondante`, "search.more": `Plus`, "search.metadataOnly": `La recherche porte uniquement sur les titres de session, les espaces de travail et les identifiants de session.`, "menu.addWorkspace": `Ajouter un espace de travail\u2026`, "picker.loading": `Chargement des espaces de travail\u2026`, "picker.search": `Rechercher des espaces de travail`, "picker.noResults": `Aucun espace de travail correspondant`, "folderError.title": `Impossible d'ouvrir le dossier`, "folderError.retry": `Choisir \xE0 nouveau`, "rename": `Renommer`, "rename.session.title": `Renommer la session`, "field.workspaceName": `Nom de l'espace de travail`, "field.sessionName": `Nom de la s\xE9ance`, "delete.workspace": `Supprimer l'espace de travail`, "delete.desc": `Cela supprime \xAB\xA0{name}\xA0\xBB de la liste des espaces de travail. Les journaux de dossiers et de sessions seront conserv\xE9s. Ses sessions appara\xEEtront sous Non group\xE9es.`, "delete.pending": `Suppression de l'espace de travail\u2026`, "menu.fork": `Cr\xE9er une branche de la session`, "menu.archiveSession": `S\xE9ance d'archivage`, "menu.unarchiveSession": `Session de d\xE9sarchivage`, "menu.archiveAllSessions": `Archiver toutes les sessions`, "toast.workspaceSessionsArchived.one": `{n} session archiv\xE9e`, "toast.workspaceSessionsArchived.other": `{n} sessions archiv\xE9es`, "toast.workspaceSessionsArchivedFilter": `. Vous pouvez `, "toast.workspaceSessionsActive.one": `{n} session est encore en cours. Arr\xEAtez-la puis r\xE9essayez.`, "toast.workspaceSessionsActive.other": `{n} sessions sont encore en cours. Arr\xEAtez-les puis r\xE9essayez.`, "toast.workspaceSessionsArchiveFailed": `L\u2019archivage a \xE9chou\xE9. R\xE9essayez plus tard.`, "menu.pinSession": `\xC9pingler la session`, "menu.unpinSession": `D\xE9s\xE9pingler la session`, "menu.sessionId": `Copier l'ID de session`, "toast.sessionIdCopied": `ID de session copi\xE9`, "toast.sessionIdCopyFailed": `La copie a \xE9chou\xE9. Essayer \xE0 nouveau.`, "row.archived": `Archiv\xE9`, "row.pinned": `\xC9pingl\xE9`, "toast.archivedNotOpenable": `Les sessions archiv\xE9es ne peuvent pas \xEAtre ouvertes. D\xE9sarchivez-le pour le visualiser.`, "toast.archived": `S\xE9ance archiv\xE9e. Vous pouvez `, "toast.stoppedAndArchived": `Session arr\xEAt\xE9e et archiv\xE9e. Vous pouvez `, "archive.confirm.title": `Arr\xEAter et archiver cette session\xA0?`, "archive.confirm.desc": `\xAB\xA0{title}\xA0\xBB a encore des travaux en cours. L'archivage l'arr\xEAte en premier\xA0; vous pouvez restaurer la session plus tard \xE0 partir du filtre \xAB Toutes les conversations (afficher les archives) \xBB dans la barre lat\xE9rale, et le travail arr\xEAt\xE9 ne reprendra pas de lui-m\xEAme.`, "archive.confirm.activity": `Travaux qui seront arr\xEAt\xE9s`, "archive.confirm.turn": `Le tour en cours`, "archive.confirm.subagents.one": `Sous-agent en cours d'ex\xE9cution {n}\xA0: {names}`, "archive.confirm.subagents.other": `{n} ex\xE9cutant des sous-agents\xA0: {names}`, "archive.confirm.jobs.one": `Travail en arri\xE8re-plan {n}\xA0: {names}`, "archive.confirm.jobs.other": `Travaux en arri\xE8re-plan {n}\xA0: {names}`, "archive.confirm.schedules.one": `Rappel programm\xE9 {n}\xA0: {names}`, "archive.confirm.schedules.other": `Rappels programm\xE9s {n}\xA0: {names}`, "archive.confirm.other.one": `{n} autre \xE9l\xE9ment de travail ({kind})`, "archive.confirm.other.other": `{n} autres \xE9l\xE9ments de travail ({kind})`, "archive.confirm.listSeparator": `, `, "archive.confirm.action": `Arr\xEAter et archiver`, "archive.confirm.pending": `Arr\xEAt et archivage\u2026`, "toast.archivedUndo": `annuler`, "toast.archivedOr": ` ou `, "toast.archivedFilter": `filtrer les sessions archiv\xE9es`, "toast.pinFailed": `L\u2019\xE9pinglage a \xE9chou\xE9. R\xE9essayez plus tard.`, "toast.unpinFailed": `Impossible de d\xE9s\xE9pingler. R\xE9essayez plus tard.`, "toast.createFailed": `\xC9chec de la nouvelle session\xA0: {message}`, "toast.forkRequiresOpen": `Ouvrez la session d'origine pour terminer la migration avant de cr\xE9er une branche.`, "toast.openForkSource": `Ouvrir la session originale`, "sessions.count.one": `S\xE9ance {n}`, "sessions.count.other": `S\xE9ances {n}`, "actions.workspace.aria": `Actions de l'espace de travail pour {name}`, "actions.session.aria": `Actions de session pour {name}`, "actions.archive": `Archiver`, "actions.unarchive": `D\xE9sarchiver`, "actions.pin": `\xC9pingler`, "actions.unpin": `D\xE9s\xE9pingler`, "actions.newSession": `Nouvelle s\xE9ance`, "actions.newSession.aria": `Nouvelle s\xE9ance dans {name}`, "status.running": `Courir`, "status.subagentsRunning.one": `Sous-agent {n} en cours d'ex\xE9cution`, "status.subagentsRunning.other": `Sous-agents {n} en cours d'ex\xE9cution`, "status.idle": `Inactif`, "status.waitingApproval": `En attente d'approbation`, "status.planReview": `Plan en attente d'examen`, "status.waitingAnswer": `En attente de r\xE9ponse`, "status.compact.approval": `Approbation`, "status.compact.planReview": `R\xE9vision des plans`, "status.compact.answer": `R\xE9ponse`, "status.unread": `Non lu`, "status.failed": `\xC9chec de l\u2019ex\xE9cution`, "menu.markRead": `Marquer comme lu`, "menu.markUnread": `Marquer comme non lu`, "toast.readingFailed": `Impossible de confirmer le statut de lecture. R\xE9essayez.`, "hover.created": `Cr\xE9\xE9 {time}`, "hover.copied": `Copi\xE9`, "date.ymd": `{y}-{m}-{d}`, "time.now": `maintenant`, "time.minutes": `{n}min`, "time.hours": `{n}h`, "time.days": `{n}d`, "time.months": `{n}mo`, "time.years": `{n}y`, "time.ago": `Il y a {t}`, "project.edit": `Modifier l\u2019espace de travail\u2026`, "project.edit.title": `Modifier l\u2019espace de travail`, "project.field.folders": `Dossiers`, "project.field.foldersHint": `Les modifications des dossiers s\u2019appliquent \xE0 toutes les s\xE9ances de cet espace de travail. Les s\xE9ances existantes utilisent les nouveaux dossiers \xE0 partir de leur prochain tour.`, "project.folder.main": `Dossier principal`, "project.folder.makeMain": `D\xE9finir comme dossier principal`, "project.folder.remove": `Retirer {name}`, "project.folder.add": `Ajouter un dossier`, "project.folder.unavailable": `Indisponible`, "project.folder.unavailableReason": `Ce dossier est introuvable ou n\u2019est pas un dossier`, "project.error.foldersUnavailable": `Un dossier marqu\xE9 \xAB Indisponible \xBB est introuvable ou n\u2019est pas un dossier. Retirez-le, puis r\xE9essayez.`, "project.error.foldersInvalid": `Un dossier de la liste est introuvable ou n\u2019est pas un dossier. Retirez-le, puis r\xE9essayez.`, "project.error.gone": `Cet espace de travail n\u2019existe plus.`, "project.error.saveFailed": `Impossible d\u2019enregistrer l\u2019espace de travail. R\xE9essayez.` };
    const de2 = { "defaultWorkspace.failed": `Der Standardarbeitsbereich kann nicht erstellt werden. Verwenden Sie \u201EArbeitsbereich ausw\xE4hlen\u201C, um einen Ordner auszuw\xE4hlen.`, "draft.workspaceRequired": `W\xE4hlen Sie zun\xE4chst einen Arbeitsbereich.`, "draft.initializationFailed": `Der Entwurf konnte nicht ausgef\xFCllt werden. Bitte versuchen Sie es in K\xFCrze noch einmal.`, "group.ungrouped": `Nicht gruppiert`, "session.new": `Neue Sitzung`, "session.untitled": `Ohne Titel`, "shortcut.noSession": `W\xE4hlen Sie zun\xE4chst eine Sitzung aus`, "shortcut.closeDialog": `Schlie\xDFen Sie zuerst den ge\xF6ffneten Dialog`, "shortcut.closePanel": `Schlie\xDFen Sie das ge\xF6ffnete Panel, um zur Sitzung zur\xFCckzukehren`, "shortcut.archivedReading": `Archivierte Sitzungen haben keine Ungelesen-Hinweise`, "shortcut.toggleRead": `Gelesen/ungelesen umschalten`, "shortcut.readingUnavailable": `Der Lesestatus ist nicht verf\xFCgbar. Lade die Seite neu, um die Verbindung wiederherzustellen.`, "shortcut.noPicker": `Verzeichnisauswahl nicht verf\xFCgbar`, "shortcut.directoryBusy": `Ausw\xE4hlen oder Hinzuf\xFCgen eines Arbeitsbereichs`, "shortcut.noCompletedTurn": `Diese Sitzung hat keine abgeschlossene Runde`, "shortcut.forkFailed": `Die Sitzung konnte nicht aufgeteilt werden. Versuchen Sie es erneut.`, "section.workspaces": `Arbeitsbereiche`, "section.sessions": `Sitzungen`, "viewOptions.label": `Optionen anzeigen`, "groupBy.label": `Gruppieren nach`, "groupBy.workspace": `WorkSpace`, "groupBy.workspaceTree": `Arbeitsbereichsbaum`, "groupBy.flat": `In einer Liste`, "orderBy.label": `Bestellen nach`, "orderBy.manual": `Handbuch`, "orderBy.updated": `Zuletzt aktualisiert`, "filterBy.label": `Sitzungen filtern`, "viewOptions.hideArchived": `Archiviert ausblenden`, "viewOptions.showArchived": `Alle Gespr\xE4che (archiviert anzeigen)`, "viewOptions.onlyArchived": `Nur archiviert`, "sessions.expand": `Weitere Sitzungen anzeigen {n}`, "sessions.collapse": `Weniger anzeigen`, "empty.none": `Noch keine Sitzungen`, "empty.noneArchived": `Noch keine archivierten Sitzungen`, "empty.viewOthers": `Andere Sitzungen anzeigen`, "empty.noMatches": `Keine \xDCbereinstimmungen`, "workspace.add": `Arbeitsbereich hinzuf\xFCgen`, "search.sessions.aria": `Sitzungen suchen`, "search.placeholder": `Sitzungen durchsuchen`, "search.clear": `Suche l\xF6schen`, "search.results.aria": `Suchergebnisse`, "search.pending": `Sitzungsverlauf wird durchsucht\u2026`, "search.noMatches": `Keine passenden Sitzungen`, "search.more": `Mehr`, "search.metadataOnly": `Die Suche umfasst nur Sitzungstitel, Arbeitsbereiche und Sitzungs-IDs.`, "menu.addWorkspace": `Arbeitsbereich hinzuf\xFCgen\u2026`, "picker.loading": `Arbeitsbereiche werden geladen\u2026`, "picker.search": `Arbeitsbereiche suchen`, "picker.noResults": `Keine passenden Arbeitsbereiche`, "folderError.title": `Der Ordner konnte nicht ge\xF6ffnet werden`, "folderError.retry": `W\xE4hlen Sie erneut`, "rename": `Umbenennen`, "rename.session.title": `Sitzung umbenennen`, "field.workspaceName": `Name des Arbeitsbereichs`, "field.sessionName": `Sitzungsname`, "delete.workspace": `Arbeitsbereich l\xF6schen`, "delete.desc": `Dadurch wird \u201E{name}\u201C aus der Arbeitsbereichsliste entfernt. Die Ordner- und Sitzungsprotokolle werden aufbewahrt. Seine Sitzungen werden unter \u201ENicht gruppiert\u201C angezeigt.`, "delete.pending": `Arbeitsbereich wird gel\xF6scht\u2026`, "menu.fork": `Sitzung abzweigen`, "menu.archiveSession": `Archivsitzung`, "menu.unarchiveSession": `Sitzung dearchivieren`, "menu.archiveAllSessions": `Alle Sitzungen archivieren`, "toast.workspaceSessionsArchived.one": `{n} Sitzung archiviert`, "toast.workspaceSessionsArchived.other": `{n} Sitzungen archiviert`, "toast.workspaceSessionsArchivedFilter": `. Du kannst `, "toast.workspaceSessionsActive.one": `{n} Sitzung l\xE4uft noch. Beende sie und versuche es erneut.`, "toast.workspaceSessionsActive.other": `{n} Sitzungen laufen noch. Beende sie und versuche es erneut.`, "toast.workspaceSessionsArchiveFailed": `Archivieren fehlgeschlagen. Versuchen Sie es sp\xE4ter erneut.`, "menu.pinSession": `Sitzung anheften`, "menu.unpinSession": `Sitzung l\xF6sen`, "menu.sessionId": `Sitzungs-ID kopieren`, "toast.sessionIdCopied": `Sitzungs-ID kopiert`, "toast.sessionIdCopyFailed": `Der Kopiervorgang ist fehlgeschlagen. Versuchen Sie es erneut.`, "row.archived": `Archiviert`, "row.pinned": `Angepinnt`, "toast.archivedNotOpenable": `Archivierte Sitzungen k\xF6nnen nicht ge\xF6ffnet werden. Entpacken Sie es zur Ansicht.`, "toast.archived": `Sitzung archiviert. Du kannst `, "toast.stoppedAndArchived": `Sitzung gestoppt und archiviert. Du kannst `, "archive.confirm.title": `Diese Sitzung stoppen und archivieren?`, "archive.confirm.desc": `\u201E{title}\u201C ist noch in Arbeit. Die Archivierung stoppt es zun\xE4chst; Sie k\xF6nnen die Sitzung sp\xE4ter \xFCber den Filter \u201EAlle Konversationen (archivierte anzeigen)\u201C in der Seitenleiste wiederherstellen, und die angehaltene Arbeit wird nicht von alleine fortgesetzt.`, "archive.confirm.activity": `Arbeiten, die gestoppt werden`, "archive.confirm.turn": `Die laufende Runde`, "archive.confirm.subagents.one": `{n}, laufender Subagent: {names}`, "archive.confirm.subagents.other": `{n}, auf dem Subagenten ausgef\xFChrt werden: {names}`, "archive.confirm.jobs.one": `{n} Hintergrundjob: {names}`, "archive.confirm.jobs.other": `{n} Hintergrundjobs: {names}`, "archive.confirm.schedules.one": `{n} geplante Erinnerung: {names}`, "archive.confirm.schedules.other": `{n} geplante Erinnerungen: {names}`, "archive.confirm.other.one": `{n} sonstiger Arbeitsgegenstand ({kind})`, "archive.confirm.other.other": `{n} sonstige Arbeiten ({kind})`, "archive.confirm.listSeparator": `, `, "archive.confirm.action": `Stoppen und archivieren`, "archive.confirm.pending": `Stoppen und archivieren\u2026`, "toast.archivedUndo": `r\xFCckg\xE4ngig machen`, "toast.archivedOr": ` oder `, "toast.archivedFilter": `Archivierte Sitzungen filtern`, "toast.pinFailed": `Anheften fehlgeschlagen. Versuchen Sie es sp\xE4ter erneut.`, "toast.unpinFailed": `L\xF6sen fehlgeschlagen. Versuchen Sie es sp\xE4ter erneut.`, "toast.createFailed": `Neue Sitzung fehlgeschlagen: {message}`, "toast.forkRequiresOpen": `\xD6ffnen Sie die urspr\xFCngliche Sitzung, um die Migration abzuschlie\xDFen, bevor Sie einen Zweig erstellen.`, "toast.openForkSource": `\xD6ffnen Sie die urspr\xFCngliche Sitzung`, "sessions.count.one": `{n}-Sitzung`, "sessions.count.other": `{n}-Sitzungen`, "actions.workspace.aria": `Arbeitsbereichsaktionen f\xFCr {name}`, "actions.session.aria": `Sitzungsaktionen f\xFCr {name}`, "actions.archive": `Archiv`, "actions.unarchive": `Dearchivieren`, "actions.pin": `Anheften`, "actions.unpin": `L\xF6sen`, "actions.newSession": `Neue Sitzung`, "actions.newSession.aria": `Neue Sitzung in {name}`, "status.running": `Laufen`, "status.subagentsRunning.one": `{n}-Subagent l\xE4uft`, "status.subagentsRunning.other": `{n} Subagenten laufen`, "status.idle": `Leerlauf`, "status.waitingApproval": `Warten auf Genehmigung`, "status.planReview": `Plan wartet auf \xDCberpr\xFCfung`, "status.waitingAnswer": `Warte auf Antwort`, "status.compact.approval": `Zustimmung`, "status.compact.planReview": `Plan\xFCberpr\xFCfung`, "status.compact.answer": `Antwort`, "status.unread": `Ungelesen`, "status.failed": `Ausf\xFChrung fehlgeschlagen`, "menu.markRead": `Als gelesen markieren`, "menu.markUnread": `Als ungelesen markieren`, "toast.readingFailed": `Der Lesestatus konnte nicht best\xE4tigt werden. Versuche es erneut.`, "hover.created": `Erstellt {time}`, "hover.copied": `Kopiert`, "date.ymd": `{y}-{m}-{d}`, "time.now": `jetzt`, "time.minutes": `{n}min`, "time.hours": `{n}h`, "time.days": `{n}d`, "time.months": `{n}mo`, "time.years": `{n}y`, "time.ago": `Vor {t}`, "project.edit": `Arbeitsbereich bearbeiten\u2026`, "project.edit.title": `Arbeitsbereich bearbeiten`, "project.field.folders": `Ordner`, "project.field.foldersHint": `\xC4nderungen an den Ordnern gelten f\xFCr alle Sitzungen in diesem Arbeitsbereich. Bestehende Sitzungen verwenden die neuen Ordner ab ihrer n\xE4chsten Runde.`, "project.folder.main": `Hauptordner`, "project.folder.makeMain": `Als Hauptordner festlegen`, "project.folder.remove": `{name} entfernen`, "project.folder.add": `Ordner hinzuf\xFCgen`, "project.folder.unavailable": `Nicht verf\xFCgbar`, "project.folder.unavailableReason": `Dieser Ordner fehlt oder ist kein Ordner`, "project.error.foldersUnavailable": `Ein als \u201ENicht verf\xFCgbar\u201C markierter Ordner fehlt oder ist kein Ordner. Entfernen Sie ihn und versuchen Sie es erneut.`, "project.error.foldersInvalid": `Ein Ordner in der Liste fehlt oder ist kein Ordner. Entfernen Sie ihn und versuchen Sie es erneut.`, "project.error.gone": `Dieser Arbeitsbereich existiert nicht mehr.`, "project.error.saveFailed": `Der Arbeitsbereich konnte nicht gespeichert werden. Versuchen Sie es erneut.` };
    const ru = { "defaultWorkspace.failed": `\u041D\u0435 \u0443\u0434\u0430\u043B\u043E\u0441\u044C \u0441\u043E\u0437\u0434\u0430\u0442\u044C \u0440\u0430\u0431\u043E\u0447\u0435\u0435 \u043F\u0440\u043E\u0441\u0442\u0440\u0430\u043D\u0441\u0442\u0432\u043E \u043F\u043E \u0443\u043C\u043E\u043B\u0447\u0430\u043D\u0438\u044E. \u0418\u0441\u043F\u043E\u043B\u044C\u0437\u0443\u0439\u0442\u0435 \xAB\u0412\u044B\u0431\u0440\u0430\u0442\u044C \u0440\u0430\u0431\u043E\u0447\u0435\u0435 \u043F\u0440\u043E\u0441\u0442\u0440\u0430\u043D\u0441\u0442\u0432\u043E\xBB, \u0447\u0442\u043E\u0431\u044B \u0432\u044B\u0431\u0440\u0430\u0442\u044C \u043F\u0430\u043F\u043A\u0443.`, "draft.workspaceRequired": `\u0421\u043D\u0430\u0447\u0430\u043B\u0430 \u0432\u044B\u0431\u0435\u0440\u0438\u0442\u0435 \u0440\u0430\u0431\u043E\u0447\u0435\u0435 \u043F\u0440\u043E\u0441\u0442\u0440\u0430\u043D\u0441\u0442\u0432\u043E.`, "draft.initializationFailed": `\u041D\u0435 \u0443\u0434\u0430\u043B\u043E\u0441\u044C \u0437\u0430\u043F\u043E\u043B\u043D\u0438\u0442\u044C \u0447\u0435\u0440\u043D\u043E\u0432\u0438\u043A. \u041F\u043E\u0436\u0430\u043B\u0443\u0439\u0441\u0442\u0430, \u043F\u043E\u0432\u0442\u043E\u0440\u0438\u0442\u0435 \u043F\u043E\u043F\u044B\u0442\u043A\u0443 \u0447\u0443\u0442\u044C \u043F\u043E\u0437\u0436\u0435.`, "group.ungrouped": `\u0411\u0435\u0437 \u0433\u0440\u0443\u043F\u043F\u044B`, "session.new": `\u041D\u043E\u0432\u0430\u044F \u0441\u0435\u0441\u0441\u0438\u044F`, "session.untitled": `\u0411\u0435\u0437 \u043D\u0430\u0437\u0432\u0430\u043D\u0438\u044F`, "shortcut.noSession": `\u0421\u043D\u0430\u0447\u0430\u043B\u0430 \u0432\u044B\u0431\u0435\u0440\u0438\u0442\u0435 \u0441\u0435\u0441\u0441\u0438\u044E`, "shortcut.closeDialog": `\u0421\u043D\u0430\u0447\u0430\u043B\u0430 \u0437\u0430\u043A\u0440\u043E\u0439\u0442\u0435 \u043E\u0442\u043A\u0440\u044B\u0442\u043E\u0435 \u0434\u0438\u0430\u043B\u043E\u0433\u043E\u0432\u043E\u0435 \u043E\u043A\u043D\u043E`, "shortcut.closePanel": `\u0417\u0430\u043A\u0440\u043E\u0439\u0442\u0435 \u043E\u0442\u043A\u0440\u044B\u0442\u0443\u044E \u043F\u0430\u043D\u0435\u043B\u044C, \u0447\u0442\u043E\u0431\u044B \u0432\u0435\u0440\u043D\u0443\u0442\u044C\u0441\u044F \u043A \u0441\u0435\u0441\u0441\u0438\u0438`, "shortcut.archivedReading": `\u0423 \u0430\u0440\u0445\u0438\u0432\u0438\u0440\u043E\u0432\u0430\u043D\u043D\u044B\u0445 \u0441\u0435\u0441\u0441\u0438\u0439 \u043D\u0435\u0442 \u043D\u0430\u043F\u043E\u043C\u0438\u043D\u0430\u043D\u0438\u0439 \u043E \u043D\u0435\u043F\u0440\u043E\u0447\u0438\u0442\u0430\u043D\u043D\u043E\u043C`, "shortcut.toggleRead": `\u041E\u0442\u043C\u0435\u0442\u0438\u0442\u044C \u043A\u0430\u043A \u043F\u0440\u043E\u0447\u0438\u0442\u0430\u043D\u043D\u043E\u0435/\u043D\u0435\u043F\u0440\u043E\u0447\u0438\u0442\u0430\u043D\u043D\u043E\u0435`, "shortcut.readingUnavailable": `\u0421\u0442\u0430\u0442\u0443\u0441 \u043F\u0440\u043E\u0447\u0442\u0435\u043D\u0438\u044F \u043D\u0435\u0434\u043E\u0441\u0442\u0443\u043F\u0435\u043D. \u041F\u0435\u0440\u0435\u0437\u0430\u0433\u0440\u0443\u0437\u0438\u0442\u0435 \u0441\u0442\u0440\u0430\u043D\u0438\u0446\u0443 \u0434\u043B\u044F \u043F\u043E\u0432\u0442\u043E\u0440\u043D\u043E\u0433\u043E \u043F\u043E\u0434\u043A\u043B\u044E\u0447\u0435\u043D\u0438\u044F.`, "shortcut.noPicker": `\u0412\u044B\u0431\u043E\u0440 \u043A\u0430\u0442\u0430\u043B\u043E\u0433\u0430 \u043D\u0435\u0434\u043E\u0441\u0442\u0443\u043F\u0435\u043D`, "shortcut.directoryBusy": `\u0412\u044B\u0431\u043E\u0440 \u0438\u043B\u0438 \u0434\u043E\u0431\u0430\u0432\u043B\u0435\u043D\u0438\u0435 \u0440\u0430\u0431\u043E\u0447\u0435\u0433\u043E \u043F\u0440\u043E\u0441\u0442\u0440\u0430\u043D\u0441\u0442\u0432\u0430`, "shortcut.noCompletedTurn": `\u0412 \u044D\u0442\u043E\u0439 \u0441\u0435\u0441\u0441\u0438\u0438 \u043D\u0435\u0442 \u0437\u0430\u0432\u0435\u0440\u0448\u0435\u043D\u043D\u044B\u0445 \u0445\u043E\u0434\u043E\u0432`, "shortcut.forkFailed": `\u041D\u0435 \u0443\u0434\u0430\u043B\u043E\u0441\u044C \u043E\u0442\u0432\u0435\u0442\u0432\u0438\u0442\u044C \u0441\u0435\u0441\u0441\u0438\u044E. \u041F\u043E\u0432\u0442\u043E\u0440\u0438\u0442\u0435 \u043F\u043E\u043F\u044B\u0442\u043A\u0443.`, "section.workspaces": `\u0420\u0430\u0431\u043E\u0447\u0438\u0435 \u043F\u0440\u043E\u0441\u0442\u0440\u0430\u043D\u0441\u0442\u0432\u0430`, "section.sessions": `\u0421\u0435\u0441\u0441\u0438\u0438`, "viewOptions.label": `\u041F\u0430\u0440\u0430\u043C\u0435\u0442\u0440\u044B \u043F\u0440\u043E\u0441\u043C\u043E\u0442\u0440\u0430`, "groupBy.label": `\u0413\u0440\u0443\u043F\u043F\u0438\u0440\u043E\u0432\u0430\u0442\u044C \u043F\u043E`, "groupBy.workspace": `\u0420\u0430\u0431\u043E\u0447\u0435\u0435 \u043F\u0440\u043E\u0441\u0442\u0440\u0430\u043D\u0441\u0442\u0432\u043E`, "groupBy.workspaceTree": `\u0414\u0435\u0440\u0435\u0432\u043E \u0440\u0430\u0431\u043E\u0447\u0438\u0445 \u043F\u0440\u043E\u0441\u0442\u0440\u0430\u043D\u0441\u0442\u0432`, "groupBy.flat": `\u0412 \u043E\u0434\u043D\u043E\u043C \u0441\u043F\u0438\u0441\u043A\u0435`, "orderBy.label": `\u0421\u043E\u0440\u0442\u0438\u0440\u043E\u0432\u0430\u0442\u044C \u043F\u043E`, "orderBy.manual": `\u0412\u0440\u0443\u0447\u043D\u0443\u044E`, "orderBy.updated": `\u041F\u043E\u0441\u043B\u0435\u0434\u043D\u0435\u0435 \u043E\u0431\u043D\u043E\u0432\u043B\u0435\u043D\u0438\u0435`, "filterBy.label": `\u0424\u0438\u043B\u044C\u0442\u0440\u043E\u0432\u0430\u0442\u044C \u0441\u0435\u0441\u0441\u0438\u0438`, "viewOptions.hideArchived": `\u0421\u043A\u0440\u044B\u0442\u044C \u0430\u0440\u0445\u0438\u0432\u0438\u0440\u043E\u0432\u0430\u043D\u043D\u044B\u0435`, "viewOptions.showArchived": `\u0412\u0441\u0435 \u0434\u0438\u0430\u043B\u043E\u0433\u0438 (\u0432\u043A\u043B\u044E\u0447\u0430\u044F \u0430\u0440\u0445\u0438\u0432\u0438\u0440\u043E\u0432\u0430\u043D\u043D\u044B\u0435)`, "viewOptions.onlyArchived": `\u0422\u043E\u043B\u044C\u043A\u043E \u0430\u0440\u0445\u0438\u0432\u0438\u0440\u043E\u0432\u0430\u043D\u043D\u044B\u0435`, "sessions.expand": `\u041F\u043E\u043A\u0430\u0437\u0430\u0442\u044C \u0435\u0449\u0435 {n}`, "sessions.collapse": `\u0421\u0432\u0435\u0440\u043D\u0443\u0442\u044C`, "empty.none": `\u0421\u0435\u0441\u0441\u0438\u0439 \u043F\u043E\u043A\u0430 \u043D\u0435\u0442`, "empty.noneArchived": `\u0410\u0440\u0445\u0438\u0432\u0438\u0440\u043E\u0432\u0430\u043D\u043D\u044B\u0445 \u0441\u0435\u0441\u0441\u0438\u0439 \u043F\u043E\u043A\u0430 \u043D\u0435\u0442`, "empty.viewOthers": `\u041F\u043E\u0441\u043C\u043E\u0442\u0440\u0435\u0442\u044C \u0434\u0440\u0443\u0433\u0438\u0435 \u0441\u0435\u0441\u0441\u0438\u0438`, "empty.noMatches": `\u041D\u0435\u0442 \u0441\u043E\u0432\u043F\u0430\u0434\u0435\u043D\u0438\u0439`, "workspace.add": `\u0414\u043E\u0431\u0430\u0432\u0438\u0442\u044C \u0440\u0430\u0431\u043E\u0447\u0435\u0435 \u043F\u0440\u043E\u0441\u0442\u0440\u0430\u043D\u0441\u0442\u0432\u043E`, "search.sessions.aria": `\u041F\u043E\u0438\u0441\u043A \u0441\u0435\u0441\u0441\u0438\u0439`, "search.placeholder": `\u041F\u043E\u0438\u0441\u043A \u043F\u043E \u043D\u0430\u0437\u0432\u0430\u043D\u0438\u044F\u043C \u0441\u0435\u0441\u0441\u0438\u0439`, "search.clear": `\u041E\u0447\u0438\u0441\u0442\u0438\u0442\u044C \u043F\u043E\u0438\u0441\u043A`, "search.results.aria": `\u0420\u0435\u0437\u0443\u043B\u044C\u0442\u0430\u0442\u044B \u043F\u043E\u0438\u0441\u043A\u0430`, "search.pending": `\u041F\u043E\u0438\u0441\u043A \u0432 \u0438\u0441\u0442\u043E\u0440\u0438\u0438 \u0441\u0435\u0441\u0441\u0438\u0439\u2026`, "search.noMatches": `\u041D\u0435\u0442 \u043F\u043E\u0434\u0445\u043E\u0434\u044F\u0449\u0438\u0445 \u0441\u0435\u0441\u0441\u0438\u0439`, "search.more": `\u0415\u0449\u0451`, "search.metadataOnly": `\u041F\u043E\u0438\u0441\u043A \u0432\u044B\u043F\u043E\u043B\u043D\u044F\u0435\u0442\u0441\u044F \u0442\u043E\u043B\u044C\u043A\u043E \u043F\u043E \u043D\u0430\u0437\u0432\u0430\u043D\u0438\u044F\u043C \u0441\u0435\u0430\u043D\u0441\u043E\u0432, \u0440\u0430\u0431\u043E\u0447\u0438\u043C \u043E\u0431\u043B\u0430\u0441\u0442\u044F\u043C \u0438 \u0438\u0434\u0435\u043D\u0442\u0438\u0444\u0438\u043A\u0430\u0442\u043E\u0440\u0430\u043C \u0441\u0435\u0430\u043D\u0441\u043E\u0432.`, "menu.addWorkspace": `\u0414\u043E\u0431\u0430\u0432\u0438\u0442\u044C \u0440\u0430\u0431\u043E\u0447\u0435\u0435 \u043F\u0440\u043E\u0441\u0442\u0440\u0430\u043D\u0441\u0442\u0432\u043E\u2026`, "picker.loading": `\u0417\u0430\u0433\u0440\u0443\u0437\u043A\u0430 \u0440\u0430\u0431\u043E\u0447\u0438\u0445 \u043F\u0440\u043E\u0441\u0442\u0440\u0430\u043D\u0441\u0442\u0432\u2026`, "picker.search": `\u041F\u043E\u0438\u0441\u043A \u0440\u0430\u0431\u043E\u0447\u0438\u0445 \u043F\u0440\u043E\u0441\u0442\u0440\u0430\u043D\u0441\u0442\u0432`, "picker.noResults": `\u041F\u043E\u0434\u0445\u043E\u0434\u044F\u0449\u0438\u0435 \u0440\u0430\u0431\u043E\u0447\u0438\u0435 \u043F\u0440\u043E\u0441\u0442\u0440\u0430\u043D\u0441\u0442\u0432\u0430 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u044B`, "folderError.title": `\u041D\u0435 \u0443\u0434\u0430\u043B\u043E\u0441\u044C \u043E\u0442\u043A\u0440\u044B\u0442\u044C \u043F\u0430\u043F\u043A\u0443`, "folderError.retry": `\u0412\u044B\u0431\u0440\u0430\u0442\u044C \u0435\u0449\u0435 \u0440\u0430\u0437`, "rename": `\u041F\u0435\u0440\u0435\u0438\u043C\u0435\u043D\u043E\u0432\u0430\u0442\u044C`, "rename.session.title": `\u041F\u0435\u0440\u0435\u0438\u043C\u0435\u043D\u043E\u0432\u0430\u0442\u044C \u0441\u0435\u0441\u0441\u0438\u044E`, "field.workspaceName": `\u041D\u0430\u0437\u0432\u0430\u043D\u0438\u0435 \u0440\u0430\u0431\u043E\u0447\u0435\u0433\u043E \u043F\u0440\u043E\u0441\u0442\u0440\u0430\u043D\u0441\u0442\u0432\u0430`, "field.sessionName": `\u041D\u0430\u0437\u0432\u0430\u043D\u0438\u0435 \u0441\u0435\u0441\u0441\u0438\u0438`, "delete.workspace": `\u0423\u0434\u0430\u043B\u0438\u0442\u044C \u0440\u0430\u0431\u043E\u0447\u0435\u0435 \u043F\u0440\u043E\u0441\u0442\u0440\u0430\u043D\u0441\u0442\u0432\u043E`, "delete.desc": `\u0420\u0430\u0431\u043E\u0447\u0435\u0435 \u043F\u0440\u043E\u0441\u0442\u0440\u0430\u043D\u0441\u0442\u0432\u043E \xAB{name}\xBB \u0431\u0443\u0434\u0435\u0442 \u0443\u0434\u0430\u043B\u0435\u043D\u043E \u0438\u0437 \u0441\u043F\u0438\u0441\u043A\u0430. \u041F\u0430\u043F\u043A\u0430 \u0438 \u0436\u0443\u0440\u043D\u0430\u043B\u044B \u0441\u0435\u0441\u0441\u0438\u0439 \u0441\u043E\u0445\u0440\u0430\u043D\u044F\u0442\u0441\u044F. \u0415\u0433\u043E \u0441\u0435\u0441\u0441\u0438\u0438 \u043F\u043E\u044F\u0432\u044F\u0442\u0441\u044F \u0432 \u0440\u0430\u0437\u0434\u0435\u043B\u0435 \xAB\u0411\u0435\u0437 \u0433\u0440\u0443\u043F\u043F\u044B\xBB.`, "delete.pending": `\u0423\u0434\u0430\u043B\u0435\u043D\u0438\u0435 \u0440\u0430\u0431\u043E\u0447\u0435\u0433\u043E \u043F\u0440\u043E\u0441\u0442\u0440\u0430\u043D\u0441\u0442\u0432\u0430\u2026`, "menu.fork": `\u041E\u0442\u0432\u0435\u0442\u0432\u0438\u0442\u044C \u0441\u0435\u0441\u0441\u0438\u044E`, "menu.archiveSession": `\u0410\u0440\u0445\u0438\u0432\u0438\u0440\u043E\u0432\u0430\u0442\u044C \u0441\u0435\u0441\u0441\u0438\u044E`, "menu.unarchiveSession": `\u0420\u0430\u0437\u0430\u0440\u0445\u0438\u0432\u0438\u0440\u043E\u0432\u0430\u0442\u044C \u0441\u0435\u0441\u0441\u0438\u044E`, "menu.archiveAllSessions": `\u0410\u0440\u0445\u0438\u0432\u0438\u0440\u043E\u0432\u0430\u0442\u044C \u0432\u0441\u0435 \u0441\u0435\u0441\u0441\u0438\u0438`, "toast.workspaceSessionsArchived.one": `\u0417\u0430\u0430\u0440\u0445\u0438\u0432\u0438\u0440\u043E\u0432\u0430\u043D\u0430 {n} \u0441\u0435\u0441\u0441\u0438\u044F`, "toast.workspaceSessionsArchived.other": `\u0417\u0430\u0430\u0440\u0445\u0438\u0432\u0438\u0440\u043E\u0432\u0430\u043D\u043E \u0441\u0435\u0441\u0441\u0438\u0439: {n}`, "toast.workspaceSessionsArchivedFilter": `. \u0412\u044B \u043C\u043E\u0436\u0435\u0442\u0435 `, "toast.workspaceSessionsActive.one": `{n} \u0441\u0435\u0441\u0441\u0438\u044F \u0435\u0449\u0435 \u0432\u044B\u043F\u043E\u043B\u043D\u044F\u0435\u0442\u0441\u044F. \u041E\u0441\u0442\u0430\u043D\u043E\u0432\u0438\u0442\u0435 \u0435\u0435 \u0438 \u043F\u043E\u0432\u0442\u043E\u0440\u0438\u0442\u0435 \u043F\u043E\u043F\u044B\u0442\u043A\u0443.`, "toast.workspaceSessionsActive.other": `\u0412\u044B\u043F\u043E\u043B\u043D\u044F\u0435\u0442\u0441\u044F \u0441\u0435\u0441\u0441\u0438\u0439: {n}. \u041E\u0441\u0442\u0430\u043D\u043E\u0432\u0438\u0442\u0435 \u0438\u0445 \u0438 \u043F\u043E\u0432\u0442\u043E\u0440\u0438\u0442\u0435 \u043F\u043E\u043F\u044B\u0442\u043A\u0443.`, "toast.workspaceSessionsArchiveFailed": `\u041D\u0435 \u0443\u0434\u0430\u043B\u043E\u0441\u044C \u0437\u0430\u0430\u0440\u0445\u0438\u0432\u0438\u0440\u043E\u0432\u0430\u0442\u044C. \u041F\u043E\u0432\u0442\u043E\u0440\u0438\u0442\u0435 \u043F\u043E\u043F\u044B\u0442\u043A\u0443 \u043F\u043E\u0437\u0436\u0435.`, "menu.pinSession": `\u0417\u0430\u043A\u0440\u0435\u043F\u0438\u0442\u044C \u0441\u0435\u0441\u0441\u0438\u044E`, "menu.unpinSession": `\u041E\u0442\u043A\u0440\u0435\u043F\u0438\u0442\u044C \u0441\u0435\u0441\u0441\u0438\u044E`, "menu.sessionId": `\u041A\u043E\u043F\u0438\u0440\u043E\u0432\u0430\u0442\u044C ID \u0441\u0435\u0441\u0441\u0438\u0438`, "toast.sessionIdCopied": `ID \u0441\u0435\u0441\u0441\u0438\u0438 \u0441\u043A\u043E\u043F\u0438\u0440\u043E\u0432\u0430\u043D`, "toast.sessionIdCopyFailed": `\u041D\u0435 \u0443\u0434\u0430\u043B\u043E\u0441\u044C \u0441\u043A\u043E\u043F\u0438\u0440\u043E\u0432\u0430\u0442\u044C. \u041F\u043E\u0432\u0442\u043E\u0440\u0438\u0442\u0435 \u043F\u043E\u043F\u044B\u0442\u043A\u0443.`, "row.archived": `\u0412 \u0430\u0440\u0445\u0438\u0432\u0435`, "row.pinned": `\u0417\u0430\u043A\u0440\u0435\u043F\u043B\u0435\u043D\u043E`, "toast.archivedNotOpenable": `\u0410\u0440\u0445\u0438\u0432\u0438\u0440\u043E\u0432\u0430\u043D\u043D\u0443\u044E \u0441\u0435\u0441\u0441\u0438\u044E \u043D\u0435\u0432\u043E\u0437\u043C\u043E\u0436\u043D\u043E \u043E\u0442\u043A\u0440\u044B\u0442\u044C. \u0420\u0430\u0437\u0430\u0440\u0445\u0438\u0432\u0438\u0440\u0443\u0439\u0442\u0435 \u0435\u0435 \u0434\u043B\u044F \u043F\u0440\u043E\u0441\u043C\u043E\u0442\u0440\u0430.`, "toast.archived": `\u0421\u0435\u0441\u0441\u0438\u044F \u0437\u0430\u0430\u0440\u0445\u0438\u0432\u0438\u0440\u043E\u0432\u0430\u043D\u0430. \u0412\u044B \u043C\u043E\u0436\u0435\u0442\u0435 `, "toast.stoppedAndArchived": `\u0421\u0435\u0441\u0441\u0438\u044F \u043E\u0441\u0442\u0430\u043D\u043E\u0432\u043B\u0435\u043D\u0430 \u0438 \u0437\u0430\u0430\u0440\u0445\u0438\u0432\u0438\u0440\u043E\u0432\u0430\u043D\u0430. \u0412\u044B \u043C\u043E\u0436\u0435\u0442\u0435 `, "archive.confirm.title": `\u041E\u0441\u0442\u0430\u043D\u043E\u0432\u0438\u0442\u044C \u0438 \u0437\u0430\u0430\u0440\u0445\u0438\u0432\u0438\u0440\u043E\u0432\u0430\u0442\u044C \u044D\u0442\u0443 \u0441\u0435\u0441\u0441\u0438\u044E?`, "archive.confirm.desc": `\u0412 \u0441\u0435\u0441\u0441\u0438\u0438 \xAB{title}\xBB \u0435\u0449\u0435 \u0432\u044B\u043F\u043E\u043B\u043D\u044F\u0435\u0442\u0441\u044F \u0440\u0430\u0431\u043E\u0442\u0430. \u041F\u0440\u0438 \u0430\u0440\u0445\u0438\u0432\u0438\u0440\u043E\u0432\u0430\u043D\u0438\u0438 \u043E\u043D\u0430 \u0441\u043D\u0430\u0447\u0430\u043B\u0430 \u0431\u0443\u0434\u0435\u0442 \u043E\u0441\u0442\u0430\u043D\u043E\u0432\u043B\u0435\u043D\u0430; \u043F\u043E\u0437\u0436\u0435 \u0441\u0435\u0441\u0441\u0438\u044E \u043C\u043E\u0436\u043D\u043E \u0432\u043E\u0441\u0441\u0442\u0430\u043D\u043E\u0432\u0438\u0442\u044C \u0447\u0435\u0440\u0435\u0437 \u0444\u0438\u043B\u044C\u0442\u0440 \xAB\u0412\u0441\u0435 \u0434\u0438\u0430\u043B\u043E\u0433\u0438 (\u0432\u043A\u043B\u044E\u0447\u0430\u044F \u0430\u0440\u0445\u0438\u0432\u0438\u0440\u043E\u0432\u0430\u043D\u043D\u044B\u0435)\xBB \u043D\u0430 \u0431\u043E\u043A\u043E\u0432\u043E\u0439 \u043F\u0430\u043D\u0435\u043B\u0438, \u0430 \u043E\u0441\u0442\u0430\u043D\u043E\u0432\u043B\u0435\u043D\u043D\u0430\u044F \u0440\u0430\u0431\u043E\u0442\u0430 \u0441\u0430\u043C\u0430 \u043D\u0435 \u0432\u043E\u0437\u043E\u0431\u043D\u043E\u0432\u0438\u0442\u0441\u044F.`, "archive.confirm.activity": `\u0420\u0430\u0431\u043E\u0442\u0430, \u043A\u043E\u0442\u043E\u0440\u0430\u044F \u0431\u0443\u0434\u0435\u0442 \u043E\u0441\u0442\u0430\u043D\u043E\u0432\u043B\u0435\u043D\u0430`, "archive.confirm.turn": `\u0422\u0435\u043A\u0443\u0449\u0438\u0439 \u0445\u043E\u0434`, "archive.confirm.subagents.one": `{n} \u0440\u0430\u0431\u043E\u0442\u0430\u044E\u0449\u0438\u0439 \u0441\u0443\u0431\u0430\u0433\u0435\u043D\u0442: {names}`, "archive.confirm.subagents.other": `\u0420\u0430\u0431\u043E\u0442\u0430\u044E\u0449\u0438\u0435 \u0441\u0443\u0431\u0430\u0433\u0435\u043D\u0442\u044B ({n}): {names}`, "archive.confirm.jobs.one": `{n} \u0444\u043E\u043D\u043E\u0432\u0430\u044F \u0437\u0430\u0434\u0430\u0447\u0430: {names}`, "archive.confirm.jobs.other": `\u0424\u043E\u043D\u043E\u0432\u044B\u0435 \u0437\u0430\u0434\u0430\u0447\u0438 ({n}): {names}`, "archive.confirm.schedules.one": `{n} \u0437\u0430\u043F\u043B\u0430\u043D\u0438\u0440\u043E\u0432\u0430\u043D\u043D\u043E\u0435 \u043D\u0430\u043F\u043E\u043C\u0438\u043D\u0430\u043D\u0438\u0435: {names}`, "archive.confirm.schedules.other": `\u0417\u0430\u043F\u043B\u0430\u043D\u0438\u0440\u043E\u0432\u0430\u043D\u043D\u044B\u0435 \u043D\u0430\u043F\u043E\u043C\u0438\u043D\u0430\u043D\u0438\u044F ({n}): {names}`, "archive.confirm.other.one": `{n} \u0434\u0440\u0443\u0433\u043E\u0439 \u044D\u043B\u0435\u043C\u0435\u043D\u0442 \u0440\u0430\u0431\u043E\u0442\u044B ({kind})`, "archive.confirm.other.other": `\u0414\u0440\u0443\u0433\u0438\u0445 \u044D\u043B\u0435\u043C\u0435\u043D\u0442\u043E\u0432 \u0440\u0430\u0431\u043E\u0442\u044B ({kind}): {n}`, "archive.confirm.listSeparator": `, `, "archive.confirm.action": `\u041E\u0441\u0442\u0430\u043D\u043E\u0432\u0438\u0442\u044C \u0438 \u0437\u0430\u0430\u0440\u0445\u0438\u0432\u0438\u0440\u043E\u0432\u0430\u0442\u044C`, "archive.confirm.pending": `\u041E\u0441\u0442\u0430\u043D\u043E\u0432\u043A\u0430 \u0438 \u0430\u0440\u0445\u0438\u0432\u0438\u0440\u043E\u0432\u0430\u043D\u0438\u0435\u2026`, "toast.archivedUndo": `\u043E\u0442\u043C\u0435\u043D\u0438\u0442\u044C`, "toast.archivedOr": ` \u0438\u043B\u0438 `, "toast.archivedFilter": `\u043F\u043E\u043A\u0430\u0437\u0430\u0442\u044C \u0430\u0440\u0445\u0438\u0432\u0438\u0440\u043E\u0432\u0430\u043D\u043D\u044B\u0435 \u0441\u0435\u0441\u0441\u0438\u0438`, "toast.pinFailed": `\u041D\u0435 \u0443\u0434\u0430\u043B\u043E\u0441\u044C \u0437\u0430\u043A\u0440\u0435\u043F\u0438\u0442\u044C. \u041F\u043E\u0432\u0442\u043E\u0440\u0438\u0442\u0435 \u043F\u043E\u043F\u044B\u0442\u043A\u0443 \u043F\u043E\u0437\u0436\u0435.`, "toast.unpinFailed": `\u041D\u0435 \u0443\u0434\u0430\u043B\u043E\u0441\u044C \u043E\u0442\u043A\u0440\u0435\u043F\u0438\u0442\u044C. \u041F\u043E\u0432\u0442\u043E\u0440\u0438\u0442\u0435 \u043F\u043E\u043F\u044B\u0442\u043A\u0443 \u043F\u043E\u0437\u0436\u0435.`, "toast.createFailed": `\u041D\u0435 \u0443\u0434\u0430\u043B\u043E\u0441\u044C \u0441\u043E\u0437\u0434\u0430\u0442\u044C \u043D\u043E\u0432\u0443\u044E \u0441\u0435\u0441\u0441\u0438\u044E: {message}`, "toast.forkRequiresOpen": `\u041E\u0442\u043A\u0440\u043E\u0439\u0442\u0435 \u0438\u0441\u0445\u043E\u0434\u043D\u0443\u044E \u0441\u0435\u0441\u0441\u0438\u044E, \u0447\u0442\u043E\u0431\u044B \u0437\u0430\u0432\u0435\u0440\u0448\u0438\u0442\u044C \u043C\u0438\u0433\u0440\u0430\u0446\u0438\u044E, \u043F\u0440\u0435\u0436\u0434\u0435 \u0447\u0435\u043C \u0441\u043E\u0437\u0434\u0430\u0432\u0430\u0442\u044C \u043E\u0442\u0432\u0435\u0442\u0432\u043B\u0435\u043D\u0438\u0435.`, "toast.openForkSource": `\u041E\u0442\u043A\u0440\u044B\u0442\u044C \u0438\u0441\u0445\u043E\u0434\u043D\u0443\u044E \u0441\u0435\u0441\u0441\u0438\u044E`, "sessions.count.one": `{n} \u0441\u0435\u0441\u0441\u0438\u044F`, "sessions.count.other": `\u0421\u0435\u0441\u0441\u0438\u0439: {n}`, "actions.workspace.aria": `\u0414\u0435\u0439\u0441\u0442\u0432\u0438\u044F \u0441 \u0440\u0430\u0431\u043E\u0447\u0438\u043C \u043F\u0440\u043E\u0441\u0442\u0440\u0430\u043D\u0441\u0442\u0432\u043E\u043C {name}`, "actions.session.aria": `\u0414\u0435\u0439\u0441\u0442\u0432\u0438\u044F \u0441 \u0441\u0435\u0441\u0441\u0438\u0435\u0439 {name}`, "actions.archive": `\u0410\u0440\u0445\u0438\u0432\u0438\u0440\u043E\u0432\u0430\u0442\u044C`, "actions.unarchive": `\u0420\u0430\u0437\u0430\u0440\u0445\u0438\u0432\u0438\u0440\u043E\u0432\u0430\u0442\u044C`, "actions.pin": `\u0417\u0430\u043A\u0440\u0435\u043F\u0438\u0442\u044C`, "actions.unpin": `\u041E\u0442\u043A\u0440\u0435\u043F\u0438\u0442\u044C`, "actions.newSession": `\u041D\u043E\u0432\u0430\u044F \u0441\u0435\u0441\u0441\u0438\u044F`, "actions.newSession.aria": `\u041D\u043E\u0432\u0430\u044F \u0441\u0435\u0441\u0441\u0438\u044F \u0432 \u0440\u0430\u0431\u043E\u0447\u0435\u043C \u043F\u0440\u043E\u0441\u0442\u0440\u0430\u043D\u0441\u0442\u0432\u0435 {name}`, "status.running": `\u0412\u044B\u043F\u043E\u043B\u043D\u044F\u0435\u0442\u0441\u044F`, "status.subagentsRunning.one": `{n} \u0441\u0443\u0431\u0430\u0433\u0435\u043D\u0442 \u0440\u0430\u0431\u043E\u0442\u0430\u0435\u0442`, "status.subagentsRunning.other": `\u0420\u0430\u0431\u043E\u0442\u0430\u0435\u0442 \u0441\u0443\u0431\u0430\u0433\u0435\u043D\u0442\u043E\u0432: {n}`, "status.idle": `\u0411\u0435\u0437\u0434\u0435\u0439\u0441\u0442\u0432\u0443\u0435\u0442`, "status.waitingApproval": `\u041E\u0436\u0438\u0434\u0430\u043D\u0438\u0435 \u043E\u0434\u043E\u0431\u0440\u0435\u043D\u0438\u044F`, "status.planReview": `\u041F\u043B\u0430\u043D \u043E\u0436\u0438\u0434\u0430\u0435\u0442 \u043F\u0440\u043E\u0432\u0435\u0440\u043A\u0438`, "status.waitingAnswer": `\u041E\u0436\u0438\u0434\u0430\u043D\u0438\u0435 \u043E\u0442\u0432\u0435\u0442\u0430`, "status.compact.approval": `\u041E\u0434\u043E\u0431\u0440\u0435\u043D\u0438\u0435`, "status.compact.planReview": `\u041F\u0440\u043E\u0432\u0435\u0440\u043A\u0430 \u043F\u043B\u0430\u043D\u0430`, "status.compact.answer": `\u041E\u0442\u0432\u0435\u0442`, "status.unread": `\u041D\u0435 \u043F\u0440\u043E\u0447\u0438\u0442\u0430\u043D\u043E`, "status.failed": `\u041E\u0448\u0438\u0431\u043A\u0430 \u0432\u044B\u043F\u043E\u043B\u043D\u0435\u043D\u0438\u044F`, "menu.markRead": `\u041E\u0442\u043C\u0435\u0442\u0438\u0442\u044C \u043A\u0430\u043A \u043F\u0440\u043E\u0447\u0438\u0442\u0430\u043D\u043D\u043E\u0435`, "menu.markUnread": `\u041E\u0442\u043C\u0435\u0442\u0438\u0442\u044C \u043A\u0430\u043A \u043D\u0435\u043F\u0440\u043E\u0447\u0438\u0442\u0430\u043D\u043D\u043E\u0435`, "toast.readingFailed": `\u041D\u0435 \u0443\u0434\u0430\u043B\u043E\u0441\u044C \u043F\u043E\u0434\u0442\u0432\u0435\u0440\u0434\u0438\u0442\u044C \u0441\u0442\u0430\u0442\u0443\u0441 \u043F\u0440\u043E\u0447\u0442\u0435\u043D\u0438\u044F. \u041F\u043E\u0432\u0442\u043E\u0440\u0438\u0442\u0435 \u043F\u043E\u043F\u044B\u0442\u043A\u0443.`, "hover.created": `\u0421\u043E\u0437\u0434\u0430\u043D\u043E {time}`, "hover.copied": `\u0421\u043A\u043E\u043F\u0438\u0440\u043E\u0432\u0430\u043D\u043E`, "date.ymd": `{y}-{m}-{d}`, "time.now": `\u0442\u043E\u043B\u044C\u043A\u043E \u0447\u0442\u043E`, "time.minutes": `{n} \u043C\u0438\u043D`, "time.hours": `{n} \u0447`, "time.days": `{n} \u0434\u043D.`, "time.months": `{n} \u043C\u0435\u0441.`, "time.years": `{n} \u0433.`, "time.ago": `{t} \u043D\u0430\u0437\u0430\u0434`, "project.edit": `\u0418\u0437\u043C\u0435\u043D\u0438\u0442\u044C \u0440\u0430\u0431\u043E\u0447\u0435\u0435 \u043F\u0440\u043E\u0441\u0442\u0440\u0430\u043D\u0441\u0442\u0432\u043E\u2026`, "project.edit.title": `\u0418\u0437\u043C\u0435\u043D\u0438\u0442\u044C \u0440\u0430\u0431\u043E\u0447\u0435\u0435 \u043F\u0440\u043E\u0441\u0442\u0440\u0430\u043D\u0441\u0442\u0432\u043E`, "project.field.folders": `\u041F\u0430\u043F\u043A\u0438`, "project.field.foldersHint": `\u0418\u0437\u043C\u0435\u043D\u0435\u043D\u0438\u044F \u043F\u0430\u043F\u043E\u043A \u043F\u0440\u0438\u043C\u0435\u043D\u044F\u044E\u0442\u0441\u044F \u043A\u043E \u0432\u0441\u0435\u043C \u0441\u0435\u0441\u0441\u0438\u044F\u043C \u044D\u0442\u043E\u0433\u043E \u0440\u0430\u0431\u043E\u0447\u0435\u0433\u043E \u043F\u0440\u043E\u0441\u0442\u0440\u0430\u043D\u0441\u0442\u0432\u0430. \u0421\u0443\u0449\u0435\u0441\u0442\u0432\u0443\u044E\u0449\u0438\u0435 \u0441\u0435\u0441\u0441\u0438\u0438 \u0438\u0441\u043F\u043E\u043B\u044C\u0437\u0443\u044E\u0442 \u043D\u043E\u0432\u044B\u0435 \u043F\u0430\u043F\u043A\u0438 \u0441\u043E \u0441\u043B\u0435\u0434\u0443\u044E\u0449\u0435\u0433\u043E \u0445\u043E\u0434\u0430.`, "project.folder.main": `\u041E\u0441\u043D\u043E\u0432\u043D\u0430\u044F \u043F\u0430\u043F\u043A\u0430`, "project.folder.makeMain": `\u0421\u0434\u0435\u043B\u0430\u0442\u044C \u043E\u0441\u043D\u043E\u0432\u043D\u043E\u0439 \u043F\u0430\u043F\u043A\u043E\u0439`, "project.folder.remove": `\u0423\u0431\u0440\u0430\u0442\u044C \u043F\u0430\u043F\u043A\u0443 {name}`, "project.folder.add": `\u0414\u043E\u0431\u0430\u0432\u0438\u0442\u044C \u043F\u0430\u043F\u043A\u0443`, "project.folder.unavailable": `\u041D\u0435\u0434\u043E\u0441\u0442\u0443\u043F\u043D\u0430`, "project.folder.unavailableReason": `\u042D\u0442\u0430 \u043F\u0430\u043F\u043A\u0430 \u043E\u0442\u0441\u0443\u0442\u0441\u0442\u0432\u0443\u0435\u0442 \u0438\u043B\u0438 \u043D\u0435 \u044F\u0432\u043B\u044F\u0435\u0442\u0441\u044F \u043F\u0430\u043F\u043A\u043E\u0439`, "project.error.foldersUnavailable": `\u041F\u0430\u043F\u043A\u0430 \u0441 \u043F\u043E\u043C\u0435\u0442\u043A\u043E\u0439 \xAB\u041D\u0435\u0434\u043E\u0441\u0442\u0443\u043F\u043D\u0430\xBB \u043E\u0442\u0441\u0443\u0442\u0441\u0442\u0432\u0443\u0435\u0442 \u0438\u043B\u0438 \u043D\u0435 \u044F\u0432\u043B\u044F\u0435\u0442\u0441\u044F \u043F\u0430\u043F\u043A\u043E\u0439. \u0423\u0431\u0435\u0440\u0438\u0442\u0435 \u0435\u0435 \u0438 \u043F\u043E\u0432\u0442\u043E\u0440\u0438\u0442\u0435 \u043F\u043E\u043F\u044B\u0442\u043A\u0443.`, "project.error.foldersInvalid": `\u041E\u0434\u043D\u0430 \u0438\u0437 \u043F\u0430\u043F\u043E\u043A \u0432 \u0441\u043F\u0438\u0441\u043A\u0435 \u043E\u0442\u0441\u0443\u0442\u0441\u0442\u0432\u0443\u0435\u0442 \u0438\u043B\u0438 \u043D\u0435 \u044F\u0432\u043B\u044F\u0435\u0442\u0441\u044F \u043F\u0430\u043F\u043A\u043E\u0439. \u0423\u0431\u0435\u0440\u0438\u0442\u0435 \u0435\u0435 \u0438 \u043F\u043E\u0432\u0442\u043E\u0440\u0438\u0442\u0435 \u043F\u043E\u043F\u044B\u0442\u043A\u0443.`, "project.error.gone": `\u042D\u0442\u043E \u0440\u0430\u0431\u043E\u0447\u0435\u0435 \u043F\u0440\u043E\u0441\u0442\u0440\u0430\u043D\u0441\u0442\u0432\u043E \u0431\u043E\u043B\u044C\u0448\u0435 \u043D\u0435 \u0441\u0443\u0449\u0435\u0441\u0442\u0432\u0443\u0435\u0442.`, "project.error.saveFailed": `\u041D\u0435 \u0443\u0434\u0430\u043B\u043E\u0441\u044C \u0441\u043E\u0445\u0440\u0430\u043D\u0438\u0442\u044C \u0440\u0430\u0431\u043E\u0447\u0435\u0435 \u043F\u0440\u043E\u0441\u0442\u0440\u0430\u043D\u0441\u0442\u0432\u043E. \u041F\u043E\u0432\u0442\u043E\u0440\u0438\u0442\u0435 \u043F\u043E\u043F\u044B\u0442\u043A\u0443.` };
    const pt2 = { "defaultWorkspace.failed": `N\xE3o foi poss\xEDvel criar o espa\xE7o de trabalho padr\xE3o. Use Escolher espa\xE7o de trabalho para selecionar uma pasta.`, "draft.workspaceRequired": `Escolha um espa\xE7o de trabalho primeiro.`, "draft.initializationFailed": `N\xE3o foi poss\xEDvel preencher o rascunho. Por favor, tente novamente em breve.`, "group.ungrouped": `Desagrupado`, "session.new": `Nova sess\xE3o`, "session.untitled": `Sem t\xEDtulo`, "shortcut.noSession": `Selecione uma sess\xE3o primeiro`, "shortcut.closeDialog": `Feche primeiro a caixa de di\xE1logo aberta`, "shortcut.closePanel": `Feche o painel aberto para voltar \xE0 sess\xE3o`, "shortcut.archivedReading": `Sess\xF5es arquivadas n\xE3o t\xEAm avisos de n\xE3o lido`, "shortcut.toggleRead": `Alternar lido/n\xE3o lido`, "shortcut.readingUnavailable": `O estado de leitura est\xE1 indispon\xEDvel. Recarregue a p\xE1gina para voltar a conectar.`, "shortcut.noPicker": `Seletor de diret\xF3rio indispon\xEDvel`, "shortcut.directoryBusy": `Selecionando ou adicionando um espa\xE7o de trabalho`, "shortcut.noCompletedTurn": `Esta sess\xE3o n\xE3o tem turno conclu\xEDdo`, "shortcut.forkFailed": `N\xE3o foi poss\xEDvel bifurcar a sess\xE3o. Tente novamente.`, "section.workspaces": `Espa\xE7os de trabalho`, "section.sessions": `Sess\xF5es`, "viewOptions.label": `Ver op\xE7\xF5es`, "groupBy.label": `Agrupar por`, "groupBy.workspace": `Espa\xE7o de trabalho`, "groupBy.workspaceTree": `\xC1rvore do espa\xE7o de trabalho`, "groupBy.flat": `Em uma lista`, "orderBy.label": `Encomendar por`, "orderBy.manual": `Manuais`, "orderBy.updated": `\xDAltima atualiza\xE7\xE3o`, "filterBy.label": `Filtrar sess\xF5es`, "viewOptions.hideArchived": `Ocultar arquivado`, "viewOptions.showArchived": `Todas as conversas (mostrar arquivadas)`, "viewOptions.onlyArchived": `Somente arquivado`, "sessions.expand": `Mostrar mais {n} sess\xF5es`, "sessions.collapse": `Mostrar menos`, "empty.none": `Ainda n\xE3o h\xE1 sess\xF5es`, "empty.noneArchived": `Ainda n\xE3o h\xE1 sess\xF5es arquivadas`, "empty.viewOthers": `Ver outras sess\xF5es`, "empty.noMatches": `Nenhuma correspond\xEAncia`, "workspace.add": `Adicionar espa\xE7o de trabalho`, "search.sessions.aria": `Buscar sess\xF5es`, "search.placeholder": `Pesquisar sess\xF5es`, "search.clear": `Limpar pesquisa`, "search.results.aria": `Resultados da pesquisa`, "search.pending": `Pesquisando hist\xF3rico da sess\xE3o\u2026`, "search.noMatches": `Nenhuma sess\xE3o correspondente`, "search.more": `Mais`, "search.metadataOnly": `A busca abrange apenas t\xEDtulos de sess\xE3o, espa\xE7os de trabalho e IDs de sess\xE3o.`, "menu.addWorkspace": `Adicionar espa\xE7o de trabalho\u2026`, "picker.loading": `Carregando \xE1reas de trabalho\u2026`, "picker.search": `Buscar espa\xE7os de trabalho`, "picker.noResults": `Nenhum espa\xE7o de trabalho correspondente`, "folderError.title": `N\xE3o foi poss\xEDvel abrir a pasta`, "folderError.retry": `Escolha novamente`, "rename": `Renomear`, "rename.session.title": `Renomear sess\xE3o`, "field.workspaceName": `Nome do espa\xE7o de trabalho`, "field.sessionName": `Nome da sess\xE3o`, "delete.workspace": `Excluir espa\xE7o de trabalho`, "delete.desc": `Isso remove \u201C{name}\u201D da lista de espa\xE7os de trabalho. A pasta e os logs de sess\xE3o ser\xE3o mantidos. Suas sess\xF5es aparecer\xE3o em Desagrupado.`, "delete.pending": `Excluindo espa\xE7o de trabalho\u2026`, "menu.fork": `Bifurcar sess\xE3o`, "menu.archiveSession": `Sess\xE3o de arquivamento`, "menu.unarchiveSession": `Desarquivar sess\xE3o`, "menu.archiveAllSessions": `Arquivar todas as sess\xF5es`, "toast.workspaceSessionsArchived.one": `{n} sess\xE3o arquivada`, "toast.workspaceSessionsArchived.other": `{n} sess\xF5es arquivadas`, "toast.workspaceSessionsArchivedFilter": `. Voc\xEA pode `, "toast.workspaceSessionsActive.one": `{n} sess\xE3o ainda est\xE1 em execu\xE7\xE3o. Pare-a e tente novamente.`, "toast.workspaceSessionsActive.other": `{n} sess\xF5es ainda est\xE3o em execu\xE7\xE3o. Pare-as e tente novamente.`, "toast.workspaceSessionsArchiveFailed": `N\xE3o foi poss\xEDvel arquivar. Tente novamente mais tarde.`, "menu.pinSession": `Fixar sess\xE3o`, "menu.unpinSession": `Desafixar sess\xE3o`, "menu.sessionId": `Copiar ID da sess\xE3o`, "toast.sessionIdCopied": `ID da sess\xE3o copiado`, "toast.sessionIdCopyFailed": `Falha na c\xF3pia. Tente novamente.`, "row.archived": `Arquivado`, "row.pinned": `Fixado`, "toast.archivedNotOpenable": `As sess\xF5es arquivadas n\xE3o podem ser abertas. Desarquive-o para visualizar.`, "toast.archived": `Sess\xE3o arquivada. Voc\xEA pode `, "toast.stoppedAndArchived": `Sess\xE3o interrompida e arquivada. Voc\xEA pode `, "archive.confirm.title": `Parar e arquivar esta sess\xE3o?`, "archive.confirm.desc": `\u201C{title}\u201D ainda tem trabalho em andamento. O arquivamento interrompe primeiro; voc\xEA pode restaurar a sess\xE3o posteriormente a partir do filtro \u201CTodas as conversas (mostrar arquivadas)\u201D na barra lateral, e o trabalho interrompido n\xE3o ser\xE1 retomado por conta pr\xF3pria.`, "archive.confirm.activity": `Obra que ser\xE1 interrompida`, "archive.confirm.turn": `O turno em andamento`, "archive.confirm.subagents.one": `{n} subagente em execu\xE7\xE3o: {names}`, "archive.confirm.subagents.other": `{n} executando subagentes: {names}`, "archive.confirm.jobs.one": `{n} trabalho em segundo plano: {names}`, "archive.confirm.jobs.other": `{n} trabalhos em segundo plano: {names}`, "archive.confirm.schedules.one": `{n} lembrete programado: {names}`, "archive.confirm.schedules.other": `{n} lembretes programados: {names}`, "archive.confirm.other.one": `{n} outro item de trabalho ({kind})`, "archive.confirm.other.other": `{n} outros itens de trabalho ({kind})`, "archive.confirm.listSeparator": `, `, "archive.confirm.action": `Pare e arquive`, "archive.confirm.pending": `Parando e arquivando\u2026`, "toast.archivedUndo": `desfazer`, "toast.archivedOr": ` ou `, "toast.archivedFilter": `filtrar sess\xF5es arquivadas`, "toast.pinFailed": `N\xE3o foi poss\xEDvel fixar. Tente novamente mais tarde.`, "toast.unpinFailed": `N\xE3o foi poss\xEDvel desafixar. Tente novamente mais tarde.`, "toast.createFailed": `Falha na nova sess\xE3o: {message}`, "toast.forkRequiresOpen": `Abra a sess\xE3o original para concluir a migra\xE7\xE3o antes de criar uma ramifica\xE7\xE3o.`, "toast.openForkSource": `Abrir sess\xE3o original`, "sessions.count.one": `{n} sess\xE3o`, "sessions.count.other": `{n} sess\xF5es`, "actions.workspace.aria": `A\xE7\xF5es do espa\xE7o de trabalho para {name}`, "actions.session.aria": `A\xE7\xF5es de sess\xE3o para {name}`, "actions.archive": `Arquivo`, "actions.unarchive": `Desarquivar`, "actions.pin": `Fixar`, "actions.unpin": `Desafixar`, "actions.newSession": `Nova sess\xE3o`, "actions.newSession.aria": `Nova sess\xE3o em {name}`, "status.running": `Correndo`, "status.subagentsRunning.one": `{n} subagente em execu\xE7\xE3o`, "status.subagentsRunning.other": `{n} subagentes em execu\xE7\xE3o`, "status.idle": `Inativo`, "status.waitingApproval": `Aguardando aprova\xE7\xE3o`, "status.planReview": `Plano aguardando revis\xE3o`, "status.waitingAnswer": `Esperando por resposta`, "status.compact.approval": `Aprova\xE7\xE3o`, "status.compact.planReview": `Revis\xE3o do plano`, "status.compact.answer": `Resposta`, "status.unread": `N\xE3o lido`, "status.failed": `Falha na execu\xE7\xE3o`, "menu.markRead": `Marcar como lido`, "menu.markUnread": `Marcar como n\xE3o lido`, "toast.readingFailed": `N\xE3o foi poss\xEDvel confirmar o estado de leitura. Tente novamente.`, "hover.created": `Criado {time}`, "hover.copied": `Copiado`, "date.ymd": `{y}-{m}-{d}`, "time.now": `agora`, "time.minutes": `{n}min`, "time.hours": `{n}h`, "time.days": `{n}d`, "time.months": `{n} m\xEAs`, "time.years": `{n}s`, "time.ago": `{t} atr\xE1s`, "project.edit": `Editar espa\xE7o de trabalho\u2026`, "project.edit.title": `Editar espa\xE7o de trabalho`, "project.field.folders": `Pastas`, "project.field.foldersHint": `As altera\xE7\xF5es \xE0s pastas aplicam-se a todas as sess\xF5es deste espa\xE7o de trabalho. As sess\xF5es existentes usam as novas pastas a partir do turno seguinte.`, "project.folder.main": `Pasta principal`, "project.folder.makeMain": `Definir como pasta principal`, "project.folder.remove": `Remover {name}`, "project.folder.add": `Adicionar pasta`, "project.folder.unavailable": `Indispon\xEDvel`, "project.folder.unavailableReason": `Esta pasta n\xE3o existe ou n\xE3o \xE9 uma pasta`, "project.error.foldersUnavailable": `Uma pasta marcada como \xABIndispon\xEDvel\xBB n\xE3o existe ou n\xE3o \xE9 uma pasta. Remova-a e tente novamente.`, "project.error.foldersInvalid": `Uma pasta da lista n\xE3o existe ou n\xE3o \xE9 uma pasta. Remova-a e tente novamente.`, "project.error.gone": `Este espa\xE7o de trabalho j\xE1 n\xE3o existe.`, "project.error.saveFailed": `N\xE3o foi poss\xEDvel guardar o espa\xE7o de trabalho. Tente novamente.` };
    const NS = `workspace`;
    const inject = [`contextMenus`, `slots`, `sessions`, `workspaces`, `locale`, `remote`, `remote:directoryPicker`, `layout`, `shortcuts`, `remoteAccess`, `uiSession`, `uiSession:sessionStatus`];
    function apply(ctx, config) {
      const sessions = ctx.get(`sessions`);
      const workspaces = ctx.get(`workspaces`);
      const viewHandle = createWorkspaceViewStore();
      const viewInstance = viewHandle.create();
      const viewStore = { ...viewHandle, create: () => viewInstance };
      const rowToast = (0, _deepseek_ai_dsh_client_store.createSnapshotStore)(null);
      let toastSeq = 0;
      const notify = (toast) => {
        rowToast.set({ ...toast, seq: ++toastSeq });
      };
      const editProjectRequest = (0, _deepseek_ai_dsh_client_store.createSnapshotStore)(null);
      const requestProjectEdit = (workspaceId) => {
        if (!ctx.remoteAccess.source(`workspace`, workspaceId, `workspace/rename`).getSnapshot()) return;
        editProjectRequest.set(workspaceId);
      };
      const uiWorkspace = new UiWorkspaceService(ctx, ctx.remote.directoryPicker, workspaces, sessions, viewInstance.actions, notify, config.recentViewLimit, requestProjectEdit);
      ctx.slots.provideRoot({ hooks: { workspaces: workspaces.list }, keyedHooks: { workspaceAccess: (workspaceId, action) => action === void 0 ? void 0 : ctx.remoteAccess.source(`workspace`, workspaceId, action) } });
      ctx.effect(() => ctx.locale.register(NS, { zh, en: en2, ja, es, fr: fr2, de: de2, ru, pt: pt2 }), `ui-workspace: dictionaries`);
      const shortcutControls = createWorkspaceShortcutControls();
      const searchSessions = (request, signal) => sessions.searchStream(request, signal);
      const flowSource = (hole) => ({ getSnapshot: () => ctx.slots.entries(hole).length > 0, subscribe: (listener) => ctx.slots.subscribe(hole, listener) });
      const browserFlowSource = flowSource(`sidebar.workspaces.directoryFlow`);
      const headerActionCount = { getSnapshot: () => ctx.slots.entries(`sidebar.workspaces.header.action`).length, subscribe: (listener) => ctx.slots.subscribe(`sidebar.workspaces.header.action`, listener) };
      const hostInfo = { getSnapshot: () => ctx.remote.$host, subscribe: (listener) => ctx.on(`connection/reset`, listener) };
      const pickerFlowSource = flowSource(`conversation.hero.workspace.directoryFlow`);
      const factoryFlowSource = flowSource(`workspace.picker.directoryFlow`);
      const dialogsFlowSource = flowSource(`workspace.dialogs.directoryFlow`);
      const openSession = (sessionId) => {
        uiWorkspace.openSession(sessionId);
      };
      const pinnedSet = derive(workspaces.list, (snapshot2) => new Set(snapshot2.pinnedSessionIds));
      const archivedSet = derive(workspaces.list, (snapshot2) => new Set(snapshot2.archivedSessionIds));
      const markSession = (sessionId, unread) => {
        ctx.uiSession.sessionStatus.mark(sessionId, unread).catch(() => {
          notify({ kind: `readingFailed` });
        });
      };
      const renameRequest = derive(shortcutControls.state, (state) => state.renameTarget);
      const archiveRequest = (0, _deepseek_ai_dsh_client_store.createSnapshotStore)(null);
      const requestSessionRename = shortcutControls.rename;
      const unarchiveSession = (sessionId) => {
        uiWorkspace.unarchiveSession(sessionId).catch((reason) => {
          console.warn(`session unarchive rejected:`, reason);
        });
      };
      const renameSession = async (sessionId, title) => {
        const result = await sessions.using(sessionId, { source: `workspaceOperation` }, (reference) => reference.binding.session.rename(title));
        if (!result.ok) throw new Error(result.error.message);
      };
      const pinInjected = () => ({ hooks: { pinned: pinnedSet, archived: archivedSet }, pinSession: (sessionId) => {
        uiWorkspace.pinSession(sessionId).catch(() => {
          notify({ kind: `pinFailed` });
        });
      }, unpinSession: (sessionId) => {
        uiWorkspace.unpinSession(sessionId).catch(() => {
          notify({ kind: `unpinFailed` });
        });
      } });
      ctx.on(`workspace/archive-followup-failed`, (sessionId, text) => {
        if (archivedSet.getSnapshot().has(sessionId)) notify({ kind: `archived`, sessionId, message: text, tone: `warning` });
      });
      ctx.on(`workspace/archive-followup-settled`, (sessionId) => {
        if (archivedSet.getSnapshot().has(sessionId)) notify({ kind: `archived`, sessionId });
      });
      const archiveNotice = async (sessionId, kind) => {
        let message;
        try {
          message = await ctx.waterfall(`workspace/archive-notice`, sessionId, () => Promise.resolve(void 0));
        } catch (error) {
          console.warn(`session archive notice unavailable:`, error);
        }
        notify({ kind, sessionId, ...message === void 0 ? {} : { message: message.text, tone: message.tone } });
      };
      const archiveInjected = () => ({ hooks: { archived: archivedSet }, archiveSession: (sessionId) => {
        uiWorkspace.archiveSession(sessionId).then(() => archiveNotice(sessionId, `archived`)).catch((reason) => {
          const activity = activeSessionRefusal(reason);
          if (activity === void 0) {
            console.warn(`session archive rejected:`, reason);
            return;
          }
          const displayTitle2 = sessions.list.getSnapshot().byId[sessionId]?.displayTitle ?? sessionId;
          archiveRequest.set({ sessionId, displayTitle: displayTitle2, activity });
        });
      }, unarchiveSession });
      installWorkspaceShortcuts(ctx, uiWorkspace, shortcutControls, archiveInjected().archiveSession, (reason) => {
        notify({ kind: `shortcutForkFailed`, reason });
      }, markSession);
      const archiveConfirmInjected = () => ({ hooks: { archiveRequest }, settleSessionArchive: () => {
        archiveRequest.set(null);
      }, stopAndArchiveSession: async (sessionId) => {
        await uiWorkspace.archiveSession(sessionId, { stopActivity: true });
        await archiveNotice(sessionId, `stoppedAndArchived`);
      } });
      const forkInjected = () => ({ forkSession: (sessionId) => {
        uiWorkspace.forkSession(sessionId, (childId) => {
          ctx.get(`productAnalytics`)?.track(`branch_session_click`, { session_id: childId, parent_session_id: sessionId, click_position: `sidebar` });
        }, { allowMigration: false }).catch((error) => {
          if (error instanceof Error && error.name === `SessionForkError` && error.rpcError.code === `session/migration-required`) notify({ kind: `forkRequiresOpen`, sessionId });
        });
      } });
      const sessionIdInjected = () => ({ copySessionId: async (sessionId) => {
        notify({ kind: await (0, _deepseek_ai_dsh_client_ui_primitives_client.writeClipboard)(sessionId) ? `sessionIdCopied` : `sessionIdCopyFailed` });
      } });
      const renameInjected = () => ({ requestSessionRename });
      const renameDialogInjected = () => ({ hooks: { renameRequest }, settleSessionRename: shortcutControls.closeRename, renameSession });
      registerToasts(ctx, viewStore, { undoArchive: unarchiveSession, showArchived: () => {
        viewInstance.actions.setArchivedFilter(`show`);
      }, openForkSource: (sessionId) => {
        if (workspaces.list.getSnapshot().archivedSessionIds.includes(sessionId)) {
          notify({ kind: `archivedNotOpenable` });
          return;
        }
        openSession(sessionId);
      } });
      const rowToastInjected = () => ({ hooks: { toast: rowToast }, dismissToast: () => {
        rowToast.set(null);
      } });
      const workspaceActionRequest = (0, _deepseek_ai_dsh_client_store.createSnapshotStore)(null);
      const requestWorkspaceDelete = (workspaceId, displayTitle2) => {
        if (workspaces.list.getSnapshot().items.find((row) => row.workspaceId === workspaceId) === void 0 || !ctx.remoteAccess.source(`workspace`, workspaceId, `workspace/delete`).getSnapshot()) return;
        workspaceActionRequest.set({ action: `delete`, workspaceId, displayTitle: displayTitle2 });
      };
      const editProjectInjected = () => ({ hooks: { editProjectRequest, directoryFlow: dialogsFlowSource, hostInfo, environments: workspaces.environments, unavailableDirectories: workspaces.unavailableDirectories }, settleEditProject: () => {
        editProjectRequest.set(null);
      }, checkFolders: (resources) => {
        workspaces.checkResources(resources);
      }, saveProject: async ({ workspaceId, defaultEnvironmentId }, change) => {
        if (change.title !== void 0) await workspaces.rename(workspaceId, change.title);
        if (change.resources === void 0) return;
        await workspaces.updateEnvironment(defaultEnvironmentId, change.resources);
        uiWorkspace.realignBlank(workspaceId);
      } });
      ctx.slots.inject(`contextMenu.icon`, function* () {
        for (const [key, Icon] of Object.entries({ "workspace.rename": _deepseek_ai_dsh_client_ui_primitives_client.IconEditOutlineRegular, "workspace.delete": _deepseek_ai_dsh_client_ui_primitives_client.IconTrashOutlineRegular, "workspace.pin": _deepseek_ai_dsh_client_ui_primitives_client.IconPinOutlineRegular, "workspace.unpin": _deepseek_ai_dsh_client_ui_primitives_client.IconPinFillRegular, "workspace.archive": _deepseek_ai_dsh_client_ui_primitives_client.IconArchiveOutlineRegular, "workspace.unarchive": _deepseek_ai_dsh_client_ui_primitives_client.IconUnarchiveOutlineRegular, "workspace.fork": _deepseek_ai_dsh_client_ui_primitives_client.IconBranchOutlineRegular, "workspace.copy": _deepseek_ai_dsh_client_ui_primitives_client.IconCopyOutlineRegular, "workspace.markRead": _deepseek_ai_dsh_client_ui_primitives_client.IconMailReadOutlineRegular, "workspace.markUnread": _deepseek_ai_dsh_client_ui_primitives_client.IconMailUnreadOutlineRegular })) yield ctx.slots.register({ name: `contextMenu.icon`, key }, Icon);
      });
      ctx.effect(() => ctx.contextMenus.register({ id: `workspace.edit`, target: `workspace`, order: 100, resolve: ({ workspaceId }) => ctx.remoteAccess.source(`workspace`, workspaceId, `workspace/rename`).getSnapshot() ? [{ id: `edit`, label: ctx.locale.bind(NS)(`project.edit`), icon: { key: `workspace.rename` }, run: () => {
        requestProjectEdit(workspaceId);
      } }] : [] }), `workspace: edit project menu action`);
      ctx.effect(() => ctx.contextMenus.register({ id: `workspace.delete`, target: `workspace`, order: 300, resolve: ({ workspaceId, displayTitle: displayTitle2 }) => ctx.remoteAccess.source(`workspace`, workspaceId, `workspace/delete`).getSnapshot() ? [{ id: `delete`, label: ctx.locale.bind(NS)(`delete.workspace`), icon: { key: `workspace.delete` }, danger: true, separatorBefore: true, run: () => {
        requestWorkspaceDelete(workspaceId, displayTitle2);
      } }] : [] }), `workspace: delete menu action`);
      const archiveAllSessions = (workspaceId) => {
        uiWorkspace.archiveAllSessions(workspaceId).then((archived) => {
          notify({ kind: `workspaceSessionsArchived`, count: archived.length });
          if (archived.length > 0) ctx.emit(`workspace/sessions-archived`, archived);
        }).catch((reason) => {
          const failure = reason instanceof Error && reason.name === `WorkspaceArchiveError` ? reason.rpcError : void 0;
          if (failure?.code === `workspace/sessions-active`) {
            notify({ kind: `workspaceSessionsActive`, count: failure.details.sessions.length });
            return;
          }
          console.warn(`workspace sessions archive rejected:`, reason);
          notify({ kind: `workspaceSessionsArchiveFailed` });
        });
      };
      ctx.effect(() => ctx.contextMenus.register({ id: `workspace.archiveAllSessions`, target: `workspace`, order: 250, resolve: ({ workspaceId }) => {
        if (!ctx.remoteAccess.source(`workspace`, workspaceId, `workspace/archiveAllSessions`).getSnapshot()) return [];
        const snapshot2 = workspaces.list.getSnapshot();
        const archived = new Set(snapshot2.archivedSessionIds);
        const members = snapshot2.items.find((row) => row.workspaceId === workspaceId)?.sessionIds ?? [];
        return [{ id: `archiveAllSessions`, label: ctx.locale.bind(NS)(`menu.archiveAllSessions`), icon: { key: `workspace.archive` }, disabled: members.every((id) => archived.has(id)), run: () => {
          archiveAllSessions(workspaceId);
        } }];
      } }), `workspace: archive sessions menu action`);
      const browserInjected = () => ({ settleWorkspaceAction: () => {
        workspaceActionRequest.set(null);
      }, startSession: (workspaceId, options) => {
        uiWorkspace.startSession(workspaceId, options);
      }, open: openSession, searchSessions, searchResultLimit: sessions.searchResultLimit, requestSessionRename, notifyArchivedNotOpenable: () => {
        notify({ kind: `archivedNotOpenable` });
      }, deleteWorkspace: async (workspaceId) => {
        await workspaces.delete(workspaceId);
      }, insertWorkspaceBefore: async (workspaceId, beforeWorkspaceId) => {
        await workspaces.insertBefore(workspaceId, beforeWorkspaceId);
      }, unarchiveSession: async (sessionId) => {
        await uiWorkspace.unarchiveSession(sessionId);
      }, createWorkspace: (input) => workspaces.create(input), requestSearch: shortcutControls.search, requestAddWorkspace: shortcutControls.add, closeAddWorkspace: shortcutControls.closeAdd, setDirectoryBusy: shortcutControls.directoryBusy, hooks: { workspaceActionRequest, contextMenuOpener: ctx.contextMenus.opener, directoryFlow: browserFlowSource, hostInfo, headerActionCount, searchRetryMs: config.searchRetryMs, searchRetryMaxMs: config.searchRetryMaxMs, workspaceShortcuts: shortcutControls.state, shortcuts: ctx.shortcuts.catalog } });
      const pickerInjected = (directoryFlow) => () => ({ createWorkspace: (input) => workspaces.create(input), hooks: { directoryFlow } });
      ctx.slots.inject(`sidebar.workspaces`, () => ctx.slots.register({ name: `sidebar.workspaces`, children: { "sidebar.workspaces.directoryFlow": { kind: `single`, scope: `root` }, "sidebar.workspaces.header.action": { kind: `list`, scope: `root` }, "sidebar.workspaces.session.row.action": { kind: `list`, scope: `root` }, "sidebar.session.row.leading": { kind: `list`, scope: `root`, inline: true }, "sidebar.session.row.trailing": { kind: `list`, scope: `root`, inline: true }, "sidebar.session.row.hover": { kind: `list`, scope: `root` } }, store: viewStore, inject: browserInjected, locale: NS }, WorkspaceBrowser));
      ctx.slots.inject(`contextMenu.content`, () => ctx.slots.register({ name: `contextMenu.content`, key: `session`, children: { "sidebar.workspaces.session.menu.item": { kind: `list`, scope: `root`, inject: { hooks: { menuOpenState: menuOpenStateFactory, shortcuts: ctx.shortcuts.catalog } } } } }, SessionMenu));
      registerSessionMenus(ctx, { ...pinInjected(), ...archiveInjected(), ...renameInjected(), ...forkInjected(), ...sessionIdInjected(), markSession });
      ctx.slots.inject(`sidebar.workspaces.session.row.action`, function* () {
        yield ctx.slots.register({ name: `sidebar.workspaces.session.row.action`, id: `archive`, order: 100, locale: NS, inject: archiveInjected }, ArchiveSessionRowButton);
        yield ctx.slots.register({ name: `sidebar.workspaces.session.row.action`, id: `pin`, order: 200, locale: NS, inject: pinInjected }, PinSessionRowButton);
      });
      ctx.slots.inject(`shell.overlay`, function* () {
        yield ctx.slots.register({ name: `shell.overlay`, id: `workspace.session-rename`, locale: NS, inject: renameDialogInjected }, SessionRenameDialog);
        yield ctx.slots.register({ name: `shell.overlay`, id: `workspace.session-archive`, locale: NS, inject: archiveConfirmInjected }, SessionArchiveConfirmDialog);
        yield ctx.slots.register({ name: `shell.overlay`, id: `workspace.row-toast`, inject: rowToastInjected, children: { "workspace.toast": { kind: `keyed`, scope: `root` } } }, RowActionToast);
        yield ctx.slots.register({ name: `shell.overlay`, id: `workspace.edit-project`, locale: NS, inject: editProjectInjected, children: { "workspace.dialogs.directoryFlow": { kind: `single`, scope: `root` } } }, EditProjectDialog);
      });
      ctx.slots.inject(`conversation.hero.workspace`, () => ctx.slots.register({ name: `conversation.hero.workspace`, children: { "conversation.hero.workspace.directoryFlow": { kind: `single`, scope: `root` } }, inject: pickerInjected(pickerFlowSource), locale: NS }, WorkspacePicker));
      ctx.slots.registerFactory({ name: `workspace.picker`, scope: `root`, children: { "workspace.picker.directoryFlow": { kind: `single`, scope: `root` } }, inject: pickerInjected(factoryFlowSource), locale: NS }, WorkspacePickerFactory);
    }
    function activeSessionRefusal(reason) {
      if (!(reason instanceof Error) || reason.name !== `WorkspaceArchiveError`) return void 0;
      const { rpcError } = reason;
      return rpcError.code === `workspace/session-active` ? rpcError.details.activity : void 0;
    }
    exports.apply = apply;
    exports.inject = inject;
    return module.exports;
  }

  // workspace.js
  var constant = (value) => ({ getSnapshot: () => value, subscribe: () => () => {
  } });
  var workspaceDefaults = { recentViewLimit: constant(10), searchRetryMs: constant(2e3), searchRetryMaxMs: constant(3e4) };
  function contains(node, id) {
    return node.subagents?.some((child) => child.id === id || contains(child, id)) ?? false;
  }
  function createBranch(React) {
    const h2 = React.createElement;
    return function Branch({ Row, node, currentId, drag, onReveal, ...props }) {
      const active = currentId !== void 0 && contains(node, currentId);
      const [expanded, setExpanded] = React.useState(active);
      React.useEffect(() => {
        if (active) setExpanded(true);
      }, [active, currentId]);
      const toggle = node.subagents?.length ? h2("button", {
        type: "button",
        "aria-expanded": expanded,
        "aria-label": node.title,
        style: {
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
          flex: "none",
          width: 20,
          height: 20,
          padding: 0,
          border: 0,
          background: "transparent",
          color: "var(--dsw-alias-label-secondary, currentColor)",
          cursor: "pointer"
        },
        onMouseDown: (event) => event.stopPropagation(),
        onDoubleClick: (event) => event.stopPropagation(),
        onKeyDown: (event) => {
          if (event.key === "Enter" || event.key === " ") event.stopPropagation();
        },
        onClick: (event) => {
          event.stopPropagation();
          setExpanded((value) => !value);
        }
      }, h2(
        "svg",
        { width: 12, height: 12, viewBox: "0 0 12 12", "aria-hidden": true },
        h2("path", {
          d: expanded ? "M3 4.5 6 7.5 9 4.5" : "M4.5 3 7.5 6 4.5 9",
          fill: "none",
          stroke: "currentColor",
          strokeWidth: 1.5,
          strokeLinecap: "round",
          strokeLinejoin: "round"
        })
      )) : null;
      return h2(
        React.Fragment,
        null,
        h2(Row, { ...props, node, currentId, drag, onReveal, branchToggle: toggle }),
        expanded && node.subagents?.map((child) => h2(
          "div",
          { key: child.id, style: { paddingInlineStart: 16 } },
          h2(Branch, { ...props, Row, node: child, currentId })
        ))
      );
    };
  }

  // client-entry.js
  var ns = "dsh-suggest-card";
  var css = `
.dsc-wrap{max-width:37rem;min-width:0;margin-block:16px 0;color:var(--dsw-alias-label-primary);font:inherit;font-size:var(--dsh-content-font-size,14px);overflow-wrap:anywhere}
.dsc-card{box-sizing:border-box;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-base);border-radius:8px;color:inherit}
.dsc-card{width:100%;max-width:26rem;overflow:hidden;text-align:start;font:inherit}
.dsc-caption{padding:4px 12px;background:var(--dsw-alias-bg-layer-1);font-weight:550;line-height:1.4}
.dsc-wrap:has(>.dsc-next){width:85%}
.dsc-next{zoom:.85;width:auto;max-width:32rem;font-size:max(1rem,var(--dsh-content-font-size,1rem));box-shadow:0 2px 6px color-mix(in srgb,var(--dsw-alias-label-primary) 8%,transparent)}
.dsc-caption-next{display:flex;align-items:center;justify-content:space-between;gap:.5rem;padding:.625rem .75rem 0 1rem;background:transparent;font-size:1.0625em;font-weight:550}
.dsc-caption-next>.dsc-close{flex:none;padding:0;font-weight:400}
.dsc-body{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:start;gap:4px;padding:6px 8px 6px 12px}
.dsc-next .dsc-body{display:block;padding:.625rem 1rem 0}
.dsc-copy{display:grid;gap:2px}.dsc-title{font-weight:550;line-height:1.45}.dsc-desc{color:var(--dsw-alias-label-secondary);line-height:1.5;white-space:pre-wrap}
.dsc-next .dsc-copy{gap:.375rem}.dsc-next .dsc-title{font-weight:600}
.dsc-md{min-width:0;white-space:normal;overflow-wrap:anywhere}.dsc-md :where(p,ul,ol,li,pre,blockquote,h1,h2,h3,h4,h5,h6){margin:0}
.dsc-md :where(p,ul,ol,pre,blockquote,h1,h2,h3,h4,h5,h6)+:where(p,ul,ol,pre,blockquote,h1,h2,h3,h4,h5,h6){margin-block-start:.375em}
.dsc-md :where(h1,h2,h3,h4,h5,h6){font:inherit;font-weight:600}.dsc-md :where(ul,ol){padding-inline-start:1.4em}.dsc-md ul{list-style:disc}.dsc-md ol{list-style:decimal}
.dsc-md blockquote{padding-inline-start:.75em;border-inline-start:2px solid var(--dsw-alias-border-l1)}
.dsc-md code{padding:.08em .35em;border-radius:.25em;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font-family:ui-monospace,monospace;font-size:.94em;box-decoration-break:clone;-webkit-box-decoration-break:clone}
.dsc-md pre{padding:.5em .75em;border-radius:.375rem;background:var(--dsw-alias-bg-layer-1);white-space:pre-wrap;overflow-wrap:anywhere}.dsc-md pre code{padding:0;background:none}.dsc-md pre small{display:block}.dsc-raw{white-space:pre-wrap}
.dsc-actions,.dsc-placements,.dsc-replies{display:flex;flex-wrap:wrap;align-items:center;gap:6px}.dsc-actions,.dsc-replies{padding:0 12px 6px}.dsc-placements{max-width:100%;margin-inline-start:auto;justify-content:flex-end}.dsc-actions .dsc-btn:not(.dsc-primary){background:transparent}.dsc-question{padding:6px 12px}
.dsc-wrap button{cursor:pointer}.dsc-btn,.dsc-close{border:0;font:inherit;color:inherit}.dsc-btn{max-width:100%;padding:6px 12px;border-radius:6px;line-height:1.4;overflow-wrap:anywhere;background:var(--dsw-alias-bg-layer-1)}
.dsc-btn.dsc-primary{background:var(--dsw-alias-label-primary);color:var(--dsw-alias-bg-base)}.dsc-close{font-size:1.25em;background:transparent;line-height:1;width:28px;height:28px;border-radius:5px}
.dsc-next .dsc-actions{padding:.75rem 1rem .875rem}.dsc-next .dsc-primary{padding:.4em 1em;font-weight:550}
.dsc-wrap button:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}.dsc-wrap button:disabled{opacity:.6;cursor:default}
@media(hover:hover){.dsc-close:hover:not(:disabled),.dsc-btn:not(.dsc-primary):hover:not(:disabled){background:var(--dsw-alias-bg-layer-2)}.dsc-primary:hover:not(:disabled){opacity:.85}}
.dsc-note{color:var(--dsw-alias-label-secondary);margin-top:5px}.dsc-error{color:var(--dsw-alias-state-error-primary)}
.dsc-history{max-width:none;line-height:1.5}
.dsc-sent-status{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
.dsc-history>summary{display:flex;align-items:baseline;gap:.75em;width:fit-content;max-width:100%;cursor:pointer;font-weight:550;list-style:none}
.dsc-history>summary::-webkit-details-marker{display:none}
.dsc-history>summary::after{content:'';flex:none;width:.35em;height:.35em;margin-inline-end:.25em;border:solid var(--dsw-alias-label-secondary);border-width:0 1.5px 1.5px 0;transform:translateY(-.2em) rotate(-45deg)}
.dsc-history[open]>summary::after{transform:translateY(-.3em) rotate(45deg)}
.dsc-history>summary:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
.dsc-history>.dsc-desc,.dsc-history>ul{margin:.5em 0 0;color:var(--dsw-alias-label-secondary)}
.dsc-history>ul{padding-inline-start:2em;list-style:disc}
`;
  var dict = {
    zh: { next: "\u4E0B\u4E00\u6B65\u5EFA\u8BAE", placement: "\u9009\u62E9\u4F1A\u8BDD", here: "\u5728\u8FD9\u91CC\u505A", new: "\u5728\u5B50\u4F1A\u8BDD\u4E2D\u5F00\u59CB", close: "\u5173\u95ED\u5EFA\u8BAE", sent: "\u5DF2\u53D1\u9001", busy: "\u6B63\u5728\u53D1\u9001\u2026", failed: "\u672A\u786E\u8BA4\u53D1\u9001\uFF0C\u8BF7\u91CD\u8BD5\uFF1A", attachFailed: "\u4F1A\u8BDD\u5DF2\u521B\u5EFA\uFF0C\u4F46\u672A\u80FD\u52A0\u5165\u5DE5\u4F5C\u533A\uFF0C\u4EFB\u52A1\u672A\u53D1\u9001\u3002", reply: "\u5FEB\u6377\u56DE\u590D", replyHint: "\u8BF7\u9009\u62E9\u672C\u8F6E\u95EE\u9898\u7684\u7B54\u590D\u3002", unavailable: "\u5F53\u524D\u4E0D\u53EF\u53D1\u9001" },
    en: { next: "Suggested next step", placement: "Choose a session", here: "Do it here", new: "Start in a child session", close: "Dismiss suggestion", sent: "Sent", busy: "Sending\u2026", failed: "Delivery not confirmed. Retry: ", attachFailed: "The session was created but could not be added to the workspace. The task was not sent.", reply: "Quick reply", replyHint: "Choose a reply to the question above.", unavailable: "Sending unavailable" }
  };
  window.__ModuleLoader__.load({ id: "@k99k5/dsh-suggest-card", meta: workspaceMeta, factory(require2) {
    const React = require2("react"), h2 = React.createElement;
    let form;
    const listeners = /* @__PURE__ */ new Set();
    const notify = () => {
      for (const listener of listeners) listener();
    };
    const subscribe = (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    };
    const readChildSessions = () => childSessionsEnabled(form?.getSnapshot());
    const useChildSessions = () => React.useSyncExternalStore(subscribe, readChildSessions);
    return { inject: ["workspaces"], apply(ctx) {
      const environments = !!ctx.workspaces.environments;
      const workspace = environments ? createEnvironmentWorkspace(require2, useChildSessions, createBranch(React)) : createWorkspaceClient(require2, useChildSessions);
      ctx.inject(["configForms"], (child) => {
        child.effect(() => {
          form = child.configForms.get(ns);
          const stop = form.subscribe(notify);
          notify();
          return () => {
            stop();
            form = void 0;
            notify();
          };
        });
      });
      ctx.inject(workspace.inject, (child) => {
        workspace.apply(child, workspaceDefaults);
      });
      ctx.inject(["slots", "locale", "sessions", "uiWorkspace", "configForms"], (child) => {
        installCards(child, environments);
      });
    } };
    function installCards(ctx, environments) {
      const rpc = ctx.get("connection")?.rpc;
      const uiLocale = `${ns}.ui`;
      ctx.effect(() => ctx.locale.register(uiLocale, { zh: { ...dict.zh, ...settingsCopy.zh }, en: { ...dict.en, ...settingsCopy.en } }));
      ctx.effect(() => ctx.locale.register(`${uiLocale}.receipts`, {
        zh: { legacy: "\u65E7\u7248\u53EF\u80FD\u5DF2\u53D1\u9001\u8FD9\u9879\u4EFB\u52A1\uFF0C\u8BF7\u5728\u539F\u6765\u521B\u5EFA\u7684\u4F1A\u8BDD\u4E2D\u786E\u8BA4\u3002", childUnconfirmed: "\u672A\u786E\u8BA4\u4EFB\u52A1\u662F\u5426\u5DF2\u53D1\u9001\uFF0C\u8BF7\u5230\u5DF2\u521B\u5EFA\u7684\u5B50\u4F1A\u8BDD\u4E2D\u6838\u5BF9\u3002" },
        en: { legacy: "An earlier version may have already sent this task. Check the session it created.", childUnconfirmed: "Delivery not confirmed. Check the child session for this task." }
      }));
      const t2 = ctx.locale.bind(uiLocale);
      const tReceipt = ctx.locale.bind(`${uiLocale}.receipts`);
      let catalog;
      ctx.inject(["remote", environments ? "remote:models" : "remote.models"], (child) => {
        child.effect(() => {
          catalog = () => child.remote.models.catalog();
          return () => {
            catalog = void 0;
          };
        });
      });
      const { Page, useSettings } = createSettings(React, ctx.configForms.get(ns), t2, () => catalog?.());
      const TaskCopy = React.memo(function TaskCopy2({ title, description }) {
        return h2(
          "div",
          { className: "dsc-copy" },
          h2("div", { className: "dsc-title dsc-md", dangerouslySetInnerHTML: { __html: cardMarkdown(title, true) } }),
          h2("div", { className: "dsc-desc dsc-md", dangerouslySetInnerHTML: { __html: cardMarkdown(description) } })
        );
      });
      ctx.slots.inject("settings.section", () => ctx.slots.register({ name: "settings.section", id: ns, order: 95, label: () => t2("page"), locale: uiLocale }, Page));
      const history = /* @__PURE__ */ new Map();
      function History({ card, actions }) {
        const question = card.kind === "question";
        const body = question ? card.context : card.description;
        const labels = question ? card.labels : actions.map((where) => t2(where));
        return h2(
          "div",
          null,
          h2("style", null, css),
          h2("span", { className: "dsc-sent-status", role: "status" }, t2("sent")),
          h2(
            "details",
            { className: "dsc-wrap dsc-history", open: true },
            h2("summary", null, question ? card.description || t2("reply") : card.title),
            body && h2("div", { className: "dsc-desc dsc-md", dangerouslySetInnerHTML: { __html: cardMarkdown(body) } }),
            h2("ul", null, labels.map((label, i2) => h2("li", { key: i2 }, label)))
          )
        );
      }
      const memory = /* @__PURE__ */ new Map(), locks = /* @__PURE__ */ new Set();
      function save(key, state) {
        memory.set(key, state);
        try {
          sessionStorage.setItem(key, JSON.stringify(state));
        } catch {
        }
      }
      function load(key) {
        if (memory.has(key)) return memory.get(key);
        try {
          return currentReceipt(JSON.parse(sessionStorage.getItem(key)) || {});
        } catch {
          return {};
        }
      }
      function Card({ card, origin, identity, lookupKey, allowHere, allowNew, childSessions }) {
        const [receipt, setReceipt] = React.useState(() => load(identity));
        const [busy, setBusy] = React.useState(false), [error, setError] = React.useState("");
        const actions = taskActions(card.kind, allowNew);
        const remember = (state) => {
          save(identity, state);
          if (state.done) {
            history.set(lookupKey, { card, actions });
            if (history.size > 256) history.delete(history.keys().next().value);
            notify();
          }
          setReceipt({ ...state });
        };
        async function send(where, text2, action) {
          const prior = load(identity);
          if (locks.has(identity) || prior.done || prior.dismissed || prior.legacyUnconfirmed || (where === "new" ? !allowNew || !readChildSessions() : !allowHere) || prior.possiblySent && prior.action !== action) return;
          locks.add(identity);
          setBusy(true);
          setError("");
          try {
            const attempt = prior.action === action ? { ...prior } : { action, requestId: crypto.randomUUID() };
            remember(attempt);
            await deliver(ctx, attempt, where, text2, origin, () => remember(attempt));
          } catch (e2) {
            setError(e2.message || String(e2));
          } finally {
            locks.delete(identity);
            setBusy(false);
          }
        }
        if (receipt.dismissed) return null;
        if (receipt.done) return h2("div", { className: "dsc-wrap dsc-note", role: "status" }, t2("sent"));
        const text = card.kind === "question" ? "" : `${card.title}

${card.description}`;
        const disabled = (action, where) => busy || receipt.legacyUnconfirmed || !!(receipt.possiblySent && receipt.action !== action) || (where === "new" ? !allowNew : !allowHere);
        const btn = (label, action, where, value, primary) => h2("button", { type: "button", key: action, className: "dsc-btn" + (primary ? " dsc-primary" : ""), disabled: disabled(action, where), onClick: () => send(where, value, action) }, label);
        let content;
        if (card.kind === "question") content = h2(
          "div",
          { className: "dsc-card", role: "group", "aria-label": card.description || t2("reply") },
          h2("div", { className: "dsc-caption" }, t2("reply")),
          h2("div", { className: "dsc-question dsc-desc" }, card.description || t2("replyHint")),
          h2("div", { className: "dsc-replies" }, card.labels.map((label, i2) => btn(label, String(i2), "here", label, i2 === 0)))
        );
        else {
          const isNext = card.kind === "next_task";
          const primary = isNext ? "here" : "new";
          const close = h2("button", { type: "button", className: "dsc-close", disabled: busy, title: t2("close"), "aria-label": t2("close"), onClick: () => remember({ dismissed: true }) }, "\xD7");
          content = h2(
            "div",
            { className: isNext ? "dsc-card dsc-next" : "dsc-card", role: "group", "aria-label": card.title },
            h2("div", { className: isNext ? "dsc-caption dsc-caption-next" : "dsc-caption" }, t2(isNext ? "next" : "placement"), isNext && close),
            h2(
              "div",
              { className: "dsc-body" },
              h2(TaskCopy, { title: card.title, description: card.description }),
              !isNext && close
            ),
            h2("div", { className: "dsc-actions" }, h2("div", { className: "dsc-placements" }, actions.map((where) => btn(t2(where), where, where, text, where === primary))))
          );
        }
        const denied = !allowHere && (card.kind === "question" || !allowNew);
        const failure = receipt.legacyUnconfirmed ? tReceipt("legacy") : !busy && childRetryDisabled(receipt, childSessions) ? tReceipt("childUnconfirmed") : error ? t2("failed") + error : "";
        return h2("div", { className: "dsc-wrap" }, h2("style", null, css), content, h2("div", { role: "status", className: "dsc-note" + (failure ? " dsc-error" : "") }, failure || (busy ? t2("busy") : denied ? t2("unavailable") : null)));
      }
      function Reviewed({ lookup, local, childSessions, ...props }) {
        const [result, setResult] = React.useState(null);
        React.useEffect(() => {
          const c2 = new AbortController();
          function finish(value) {
            if (c2.signal.aborted) return;
            console.debug("[dsh-suggest-card] review", value.status ?? "legacy");
            setResult(value);
          }
          loadReview(lookup, c2.signal, fetch, rpc).then(finish, () => finish({ error: true, status: "request-error" }));
          return () => c2.abort();
        }, [lookup]);
        if (!result) return null;
        const candidate = reviewedCard(local, result.card);
        if (!candidate && result.error) return h2("small", { role: "status" }, t2("reviewError"));
        const card = cardForChildSessions(candidate, childSessions);
        return card ? h2(Card, { ...props, card, childSessions }) : null;
      }
      function Tail(p2) {
        const settings = useSettings();
        const view = p2.useProjection("suggestCardV2", (v2) => viewForTail(p2, v2));
        const allowHere = p2.useAccess("session/prompt");
        const allowCreate = p2.useRemoteAccess("session/create");
        const cwd = p2.useSessions((v2) => v2.byId[p2.sessionId]?.cwd);
        const lookup = `${p2.sessionId}:${p2.turn.end?.seq}`;
        const sent = React.useSyncExternalStore(subscribe, () => history.get(lookup));
        if (!visibleCard(settings)) return null;
        if (sent) return h2(History, { key: lookup, ...sent });
        if (!view) return null;
        const childSessions = childSessionsEnabled(settings);
        const route = reviewRouteForCard(view.card, settings.value.reviewModel);
        const identity = `${ns}:${lookup}:${route || "local"}`;
        const props = { key: identity, identity, lookupKey: lookup, allowHere, allowNew: childSessions && allowHere && allowCreate && !!cwd, childSessions, origin: { id: p2.sessionId } };
        if (route) return h2(Reviewed, { ...props, lookup, local: view.card });
        const card = cardForChildSessions(view.card, childSessions);
        return card ? h2(Card, { ...props, card }) : null;
      }
      ctx.slots.inject("conversation.chat.turnTail", () => ctx.slots.register({ name: "conversation.chat.turnTail", id: ns, order: -5 }, Tail));
    }
  } });
})();
/* @license
MIT License

Copyright (c) 2026 DeepSeek

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

Generated from the version-matched DSH workspace browser. See vendor/README.md.
*/
/* @license
MIT License

Copyright (c) 2026 DeepSeek

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
Generated by scripts/import-environment-workspace.mjs
*/
/*! Bundled license information:

markdown-it/dist/browser/markdown-it.esm.min.mjs:
  (*! markdown-it 15.0.3 https://github.com/markdown-it/markdown-it @license MIT *)
*/
