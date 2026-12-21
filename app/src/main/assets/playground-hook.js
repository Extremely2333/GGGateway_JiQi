(function () {
    "use strict";
    if (location.origin !== "https://aistudio.google.com") return;
    if (window.__ggSignerInstalled) return;
    window.__ggSignerInstalled = true;

    const W = window;
    const BOOTSTRAP_MODEL = "gemini-3.8-flash";
    const TRIGGER_PROMPT = "hi";
    const RPC_CONTENT_TYPE = "application/json+protobuf; charset=UTF-8";
    const EMPTY_GENERATION = ")]}'\n[]";

    const state = {
        service: null,
        signerMethod: null,
        templateHeaders: {},
        apiKey: "",
        authuser: "0",
        email: "",
        observedGenerate: 0,
        allowDefaultHeaders: false,
        suppressNextGenerate: false,
        bootstrapping: null,
        lastError: ""
    };

    function postNative(type, payload) {
        try {
            if (W.webkit && W.webkit.messageHandlers && W.webkit.messageHandlers.ggSignerBridge) {
                W.webkit.messageHandlers.ggSignerBridge.postMessage(Object.assign({ type: type }, payload || {}));
            }
        } catch (_) {}
    }

    function promptsBasePath() {
        if (location.origin !== "https://aistudio.google.com") return "";
        return location.pathname.match(/^(\/(?:u\/\d+\/)?prompts)(?:\/|$)/)?.[1] || "";
    }

    function isPromptsPage() {
        return promptsBasePath() !== "";
    }

    function currentAccountIndex() {
        return promptsBasePath().match(/^\/u\/(\d+)\//)?.[1] || "0";
    }

    function isTemporaryChatPage() {
        const base = promptsBasePath();
        if (!base) return false;
        return location.pathname === base + "/new_chat" &&
            new URLSearchParams(location.search).get("temporary") === "true";
    }

    function rpcMethod(input, verb) {
        if (String(verb).toUpperCase() !== "POST") return "";
        const address = input && typeof input.url === "string" ? input.url : input;
        const url = new W.URL(address, location.href);
        if (url.protocol !== "https:" ||
            (url.hostname !== "aistudio.google.com" && !/^alkalimakersuite-pa\.clients\d+\.google\.com$/.test(url.hostname))) {
            return "";
        }
        return url.pathname.match(/^\/\$rpc\/(?:[^/]+\.)?MakerSuiteService\/(GenerateContent|SavePrompt|CreatePrompt)$/)?.[1] || "";
    }

    function extractValidEmail(raw) {
        if (typeof raw !== "string") return "";
        const m = raw.match(/([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/);
        if (!m) return "";
        const addr = m[1].trim();
        if (!addr || addr.length > 160 || addr.endsWith(".gserviceaccount.com")) return "";
        return addr;
    }

    function scanAccountEmail(wizData) {
        const prev = state.email || "";
        let found = "";

        if (wizData && typeof wizData === "object") {
            found = extractValidEmail(wizData.oPEP7c || "");
            if (!found) {
                for (const v of Object.values(wizData)) {
                    if (typeof v === "string" && v.includes("@") && !v.includes(" ")) {
                        const cand = extractValidEmail(v);
                        if (cand) { found = cand; break; }
                    }
                }
            }
        }

        if (!found && typeof document !== "undefined") {
            const els = document.querySelectorAll("[data-email], button[aria-label*='@'], a[aria-label*='@'], [title*='@'], img[alt*='@']");
            for (const el of els) {
                const candidateText = el.getAttribute("data-email")
                    || el.getAttribute("aria-label")
                    || el.getAttribute("title")
                    || el.getAttribute("alt")
                    || "";
                const cand = extractValidEmail(candidateText);
                if (cand) { found = cand; break; }
            }
        }

        if (found && found !== prev) {
            state.email = found;
            return true;
        }
        return false;
    }

    function scanGlobalMetadata() {
        const capturedAuthuser = state.templateHeaders["x-goog-authuser"];
        state.authuser = capturedAuthuser || currentAccountIndex();
        try {
            let data = W.WIZ_global_data;
            if (!data || !data.WIu0Nc) {
                for (const script of document.querySelectorAll('script[type="application/json"]')) {
                    const text = script.textContent || "";
                    if (!text.includes('"WIu0Nc"') && !text.includes('"oPEP7c"')) continue;
                    try {
                        const parsed = JSON.parse(text);
                        if (parsed && (parsed.WIu0Nc || parsed.oPEP7c)) {
                            data = parsed;
                            break;
                        }
                    } catch (_) {}
                }
            }
            if (!state.templateHeaders["x-goog-api-key"] && data && typeof data.WIu0Nc === "string" && data.WIu0Nc.length > 0 && data.WIu0Nc.length <= 256) {
                state.apiKey = data.WIu0Nc;
            }
            if (!capturedAuthuser && data && data.QrtxK != null) {
                state.authuser = String(data.QrtxK);
            }
            if (scanAccountEmail(data)) {
                postNative("accountMeta", statusSnapshot());
            }
        } catch (_) {}
    }

    function installPageHooks() {
        const dms = W.default_MakerSuite;
        if (!dms) return false;
        if (state.signerMethod && dms[state.signerMethod] && dms[state.signerMethod].__ggHooked) return true;

        let signerMethod = null;
        for (const key of Object.keys(dms)) {
            try {
                if (typeof dms[key] !== "function") continue;
                const s = dms[key].toString();
                if (s.includes(".snapshot") && s.includes("content") && s.includes("yield")) {
                    signerMethod = key;
                    break;
                }
            } catch (_) {}
        }
        if (!signerMethod) return false;

        const original = dms[signerMethod];
        const wrapped = function (...args) {
            const service = args[0];
            if (service && (typeof service === "object" || typeof service === "function")) {
                const firstCapture = !state.service;
                state.service = service;
                state.signerMethod = signerMethod;
                if (firstCapture) {
                    scanGlobalMetadata();
                    postNative(isSignerReady() ? "signerReady" : "status", statusSnapshot());
                }
            }
            return original.apply(this, args);
        };
        wrapped.__ggHooked = true;
        dms[signerMethod] = wrapped;
        state.signerMethod = signerMethod;
        return true;
    }

    function observeGenerate(headers) {
        const cleaned = Object.create(null);
        new W.Headers(headers).forEach((value, name) => {
            if (name === "host" || name === "content-length" || name === "authorization" || name === "cookie") return;
            cleaned[name] = value;
        });
        state.templateHeaders = { ...state.templateHeaders, ...cleaned };
        if (cleaned["x-goog-api-key"]) state.apiKey = cleaned["x-goog-api-key"];
        state.observedGenerate += 1;
        const suppress = state.suppressNextGenerate;
        state.suppressNextGenerate = false;
        postNative("templateCaptured", statusSnapshot());
        return suppress;
    }

    function installFetchHooks() {
        if (typeof W.fetch !== "function" || W.fetch.__ggHooked) return;
        const original = W.fetch;
        const wrapper = function (input, init) {
            if (!isTemporaryChatPage()) return original.apply(this, arguments);
            try {
                const method = rpcMethod(input, init?.method ?? input?.method ?? "GET");
                if (method === "SavePrompt" || method === "CreatePrompt") {
                    return Promise.resolve(new W.Response("[]", { headers: { "content-type": RPC_CONTENT_TYPE } }));
                }
                if (method === "GenerateContent") {
                    // RequestInit's headers replace the original Request headers when supplied.
                    const headers = init?.headers !== undefined ? init.headers : input?.headers;
                    if (observeGenerate(headers)) {
                        return Promise.resolve(new W.Response(EMPTY_GENERATION, { headers: { "content-type": RPC_CONTENT_TYPE } }));
                    }
                }
            } catch (_) {}
            return original.apply(this, arguments);
        };
        wrapper.__ggHooked = true;
        W.fetch = wrapper;
    }

    function installXhrHooks() {
        const proto = W.XMLHttpRequest && W.XMLHttpRequest.prototype;
        if (!proto || !proto.open || proto.open.__ggHooked) return;
        const origOpen = proto.open;
        const origSet = proto.setRequestHeader;
        const origSend = proto.send;
        const calls = new WeakMap();

        const open = function (method, url, async) {
            const previous = calls.get(this);
            for (const key of previous?.mockedFields || []) delete this[key];
            calls.delete(this);
            const result = origOpen.apply(this, arguments);
            if (isPromptsPage()) calls.set(this, { method, url, async: async !== false, headers: new W.Headers() });
            return result;
        };
        open.__ggHooked = true;

        const setHeader = function (name, value) {
            const result = origSet.apply(this, arguments);
            try { calls.get(this)?.headers.append(name, value); } catch (_) {}
            return result;
        };

        const send = function () {
            if (isTemporaryChatPage() && this.readyState === 1) {
                try {
                    const entry = calls.get(this);
                    const method = entry ? rpcMethod(entry.url, entry.method) : "";
                    if (method === "SavePrompt" || method === "CreatePrompt") {
                        respond(this, entry, "[]");
                        return;
                    }
                    if (method === "GenerateContent" && observeGenerate(entry.headers)) {
                        respond(this, entry, EMPTY_GENERATION);
                        return;
                    }
                } catch (_) {}
            }
            return origSend.apply(this, arguments);
        };

        function respond(xhr, entry, body) {
            const bytes = () => new W.TextEncoder().encode(body);
            let response = body;
            switch (xhr.responseType) {
            case "json": response = []; break;
            case "arraybuffer": response = bytes().buffer; break;
            case "blob": response = new W.Blob([body], { type: RPC_CONTENT_TYPE }); break;
            }
            const fields = {
                readyState: 4, status: 200, statusText: "OK", responseText: body, response,
                responseURL: new W.URL(entry.url, location.href).href,
                getResponseHeader: name => String(name).toLowerCase() === "content-type" ? RPC_CONTENT_TYPE : null,
                getAllResponseHeaders: () => "content-type: " + RPC_CONTENT_TYPE + "\r\n"
            };
            entry.mockedFields = [];
            for (const [key, value] of Object.entries(fields)) {
                try {
                    Object.defineProperty(xhr, key, { configurable: true, get: () => value });
                    entry.mockedFields.push(key);
                } catch (_) {}
            }
            const deliver = () => {
                for (const event of ["readystatechange", "load", "loadend"]) {
                    if (calls.get(xhr) !== entry) return;
                    xhr.dispatchEvent(new W.Event(event));
                }
            };
            if (entry.async) W.setTimeout(deliver, 0);
            else deliver();
        }

        proto.open = open;
        proto.setRequestHeader = setHeader;
        proto.send = send;
    }

    function findComposer() {
        const list = [...document.querySelectorAll("ms-prompt-box textarea, textarea")];
        return list.find(el => {
            try {
                return el.checkVisibility ? el.checkVisibility({ visibilityProperty: true }) : el.getClientRects().length > 0;
            } catch (_) {
                return false;
            }
        }) || list[0] || null;
    }

    function setComposerText(text) {
        const ta = findComposer();
        if (!ta) return false;
        const setter = Object.getOwnPropertyDescriptor(W.HTMLTextAreaElement.prototype, "value")?.set;
        if (setter) setter.call(ta, text); else ta.value = text;
        try {
            ta.dispatchEvent(new W.InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
        } catch (_) {
            ta.dispatchEvent(new W.Event("input", { bubbles: true }));
        }
        ta.dispatchEvent(new W.Event("change", { bubbles: true }));
        return true;
    }

    function clickRun() {
        const selectors = [
            "button.ctrl-enter-submits",
            "button.build-button",
            "button[aria-label*='Run']",
            "button[aria-label*='运行']"
        ];
        for (const sel of selectors) {
            const el = document.querySelector(sel);
            if (el && !el.disabled) {
                el.click();
                return true;
            }
        }
        const btns = [...document.querySelectorAll("button")];
        const hit = btns.find(b => !b.disabled && /^(Run|Build|运行|发送)$/i.test((b.innerText || "").trim()));
        if (hit) {
            hit.click();
            return true;
        }
        const ta = findComposer();
        if (ta) {
            ta.focus();
            ta.dispatchEvent(new W.KeyboardEvent("keydown", {
                key: "Enter",
                code: "Enter",
                keyCode: 13,
                which: 13,
                ctrlKey: true,
                bubbles: true,
                cancelable: true
            }));
            return true;
        }
        return false;
    }

    function detectModelAccessDialog() {
        for (const dialog of document.querySelectorAll('mat-dialog-container, mat-mdc-dialog-container, [role="dialog"], [role="alertdialog"], dialog[open]')) {
            const text = String(dialog.innerText || dialog.textContent || "").slice(0, 2000);
            if (/\bUnlock\s+Gemini\b/i.test(text) && /\bneeds a Google AI plan or a Gemini API key\b/i.test(text)) {
                return "Google AI Studio 当前默认模型未解锁，请在查看签名网页中切换可用模型后重试。";
            }
        }
        return "";
    }

    function isSignerReady() {
        return Boolean(state.service && state.signerMethod && (state.observedGenerate > 0 || state.allowDefaultHeaders));
    }

    function statusSnapshot() {
        scanGlobalMetadata();
        installPageHooks();
        return {
            href: location.href,
            isPromptsPage: isPromptsPage(),
            isTemporaryChat: isTemporaryChatPage(),
            signerReady: isSignerReady(),
            hasService: Boolean(state.service),
            signerMethod: state.signerMethod || "",
            apiKey: state.apiKey || "",
            authuser: state.authuser || "0",
            email: state.email || "",
            templateHeaders: state.templateHeaders || {},
            lastError: state.lastError || ""
        };
    }

    async function bootstrap(forceReset) {
        if (state.bootstrapping) return state.bootstrapping;
        let probeStarted = false;
        state.bootstrapping = (async () => {
            if (forceReset) {
                state.service = null;
                state.templateHeaders = {};
                state.observedGenerate = 0;
                state.allowDefaultHeaders = false;
            }
            state.lastError = "";
            const failed = message => {
                state.lastError = message;
                return Object.assign(statusSnapshot(), { ok: false, error: message });
            };
            if (location.hostname === "accounts.google.com") {
                return Object.assign(failed("当前账号需要重新登录 Google。"), { authRequired: true });
            }
            if (!isTemporaryChatPage()) {
                const base = promptsBasePath() || "/prompts";
                const target = "https://aistudio.google.com" + base + "/new_chat?temporary=true&model=" + BOOTSTRAP_MODEL;
                W.location.assign(target);
                return Object.assign(statusSnapshot(), { ok: false, navigating: true });
            }

            const deadline = Date.now() + 15000;
            while (Date.now() < deadline) {
                installPageHooks();
                installFetchHooks();
                installXhrHooks();
                scanGlobalMetadata();
                if (isSignerReady() || (state.signerMethod && findComposer())) break;
                await new Promise(r => W.setTimeout(r, 250));
            }

            if (!state.signerMethod) {
                return failed("未找到 AI Studio 签名函数，请检查 Google 登录状态。");
            }
            if (isSignerReady()) return Object.assign(statusSnapshot(), { ok: true });

            const observedBeforeProbe = state.observedGenerate;
            state.suppressNextGenerate = true;
            probeStarted = setComposerText(TRIGGER_PROMPT);
            if (!probeStarted) {
                if (state.service) {
                    state.allowDefaultHeaders = true;
                    return Object.assign(statusSnapshot(), { ok: true });
                }
                return failed("未找到 AI Studio 对话输入框。");
            }
            await new Promise(r => W.setTimeout(r, 250));
            if (!clickRun()) {
                return failed("未找到 AI Studio 运行按钮。");
            }

            const waitEnd = Date.now() + 12000;
            while (Date.now() < waitEnd) {
                if (state.service && state.signerMethod && state.observedGenerate > observedBeforeProbe) {
                    return Object.assign(statusSnapshot(), { ok: true });
                }
                const dialogError = detectModelAccessDialog();
                if (dialogError) return failed(dialogError);
                await new Promise(r => W.setTimeout(r, 150));
            }

            if (state.service && state.signerMethod) {
                state.allowDefaultHeaders = true;
                return Object.assign(statusSnapshot(), { ok: true });
            }
            return failed("AI Studio 签名准备超时，请检查登录状态。");
        })().finally(() => {
            state.suppressNextGenerate = false;
            if (probeStarted) setComposerText("");
            state.bootstrapping = null;
            postNative(isSignerReady() ? "signerReady" : "status", statusSnapshot());
        });
        return state.bootstrapping;
    }

    async function signDigest(digest) {
        if (!isSignerReady()) {
            const boot = await bootstrap(false);
            if (!boot.ok) {
                throw new Error(boot.error || (boot.navigating ? "正在跳转 AI Studio 临时聊天页，请稍后重试" : "签名服务未就绪"));
            }
        }
        const dms = W.default_MakerSuite;
        if (!dms || typeof dms[state.signerMethod] !== "function") {
            throw new Error("签名函数已失效");
        }
        const proof = await dms[state.signerMethod](state.service, String(digest || ""));
        if (typeof proof !== "string" || !proof.startsWith("!")) {
            throw new Error("签名结果格式无效");
        }
        scanGlobalMetadata();
        return {
            proof: proof,
            apiKey: state.apiKey || "",
            authuser: state.authuser || "0",
            email: state.email || "",
            templateHeaders: state.templateHeaders || {}
        };
    }

    window.__ggSignerBridge = {
        status: statusSnapshot,
        bootstrap: bootstrap,
        signDigest: signDigest
    };

    installFetchHooks();
    installXhrHooks();

    const tick = W.setInterval(() => {
        if (!isPromptsPage()) return;
        installPageHooks();
        installFetchHooks();
        installXhrHooks();
        scanGlobalMetadata();
    }, 350);

    W.addEventListener("beforeunload", () => W.clearInterval(tick));
})();
