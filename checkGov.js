import { chromium } from "playwright";
import { logger } from "./logger.js";

const CHECK_URL = "https://check.gov.ua/";
const API_URL = "https://check.gov.ua/api/handler";
const SITE_KEY = "6Lft1MYUAAAAAJQ51w5cBYGmLmkcuJ_EjoDYG8Y4";

const PB_CHECK_URL = "https://privatbank.ua/check";
const PB_FIND_URL = "https://privatbank.ua/pb/ajax/find-document";

const HEADLESS = process.env.HEADLESS !== "false";
const BROWSER_CHANNEL = (process.env.BROWSER_CHANNEL || "").trim();
const CHROMIUM_PATH = (process.env.CHROMIUM_PATH || "").trim();
const PAGE_TIMEOUT_MS = Number(process.env.CHECK_GOV_TIMEOUT_MS || 15000);
const KEEPALIVE_INTERVAL_MS = Number(process.env.KEEPALIVE_INTERVAL_MS || 2 * 60 * 1000);

const FALLBACK_BANKS = [
  "monobank",
  "privatbank",
  "abank",
  "vostok",
  "pumb",
  "sensbank",
];

const BANK_ALIAS = {
  vlasnyirakhunok: "vostok",
};

let browser = null;
let launchingBrowser = null;
let page = null;
let pbPage = null;
let keepAliveTimer = null;

function createQueue() {
  let tail = Promise.resolve();
  return (fn) => {
    const run = tail.then(fn, fn);
    tail = run.catch(() => {});
    return run;
  };
}

const checkGovQueue = createQueue();
const privatPdfQueue = createQueue();

export function formatCodeForApi(code) {
  if (!code) return code;
  if (code.startsWith("P24A")) return code;
  const c = code.replace(/-/g, "");
  return c.length === 16 ? c.match(/.{4}/g).join("-") : code;
}

function isRateLimitMsg(msg = "") {
  return /допустима кількість запитів|rate limit|too many requests/i.test(msg);
}

function isSiteDownError(msg = "") {
  return /Timeout|ERR_CONNECTION_REFUSED|ERR_ADDRESS_UNREACHABLE|ERR_HTTP_RESPONSE_CODE_FAILURE|Failed to fetch|ERR_NAME_NOT_RESOLVED|ERR_TIMED_OUT|Target page, context or browser has been closed/i.test(
    msg
  );
}

async function launchBrowser() {
  const launchArgs = [
    "--no-sandbox",
    "--disable-setuid-sandbox",
    "--disable-blink-features=AutomationControlled",
    "--no-first-run",
    "--disable-dev-shm-usage",
    "--disable-extensions",
    "--disable-background-networking",
    "--disable-sync",
    "--disable-gpu",
    "--renderer-process-limit=1",
    "--js-flags=--max-old-space-size=256",
  ];

  if (CHROMIUM_PATH) {
    const b = await chromium.launch({
      executablePath: CHROMIUM_PATH,
      headless: HEADLESS,
      args: launchArgs,
    });
    logger.info("BROWSER", `Браузер запущено (exec): ${b.version()}`);
    return b;
  }

  const channels = BROWSER_CHANNEL ? [BROWSER_CHANNEL] : [undefined, "chrome", "msedge"];
  let lastErr;

  for (const channel of channels) {
    try {
      const opts = { headless: HEADLESS, args: launchArgs };
      if (channel) opts.channel = channel;

      const b = await chromium.launch(opts);
      logger.info("BROWSER", `Браузер запущено: ${channel || "chromium"} ${b.version()}`);
      return b;
    } catch (e) {
      lastErr = e;
      logger.warn(
        "BROWSER",
        `Не вдалося запустити ${channel || "chromium"}: ${e.message.split("\n")[0]}`
      );
    }
  }

  throw new Error(`Не вдалося запустити браузер: ${lastErr?.message}`);
}

async function ensureBrowser() {
  if (browser && browser.isConnected()) return browser;
  if (!launchingBrowser) {
    launchingBrowser = launchBrowser().finally(() => {
      launchingBrowser = null;
    });
  }
  browser = await launchingBrowser;
  return browser;
}

async function getPage() {
  if (page && !page.isClosed()) {
    const alive = await page
      .evaluate(() => Boolean(window.grecaptcha && window.grecaptcha.execute))
      .catch(() => false);
    if (alive) return { pg: page, reconnected: false };
    await resetPage();
  }

  const b = await ensureBrowser();

  const context = await b.newContext({
    locale: "uk-UA",
    viewport: { width: 1280, height: 800 },
  });
  await context.addInitScript(() => {
    Object.defineProperty(navigator, "webdriver", { get: () => undefined });
  });
  await context.route("**/*", (route) => {
    const type = route.request().resourceType();
    const url = route.request().url();
    if (
      ["image", "font", "media", "stylesheet"].includes(type) ||
      /google-analytics|googletagmanager|doubleclick|facebook|hotjar/i.test(url)
    ) {
      return route.abort();
    }
    return route.continue();
  });

  page = await context.newPage();
  page.setDefaultTimeout(PAGE_TIMEOUT_MS);
  await page.goto(CHECK_URL, { waitUntil: "domcontentloaded", timeout: PAGE_TIMEOUT_MS });
  await page.waitForFunction(
    () => window.grecaptcha && window.grecaptcha.execute,
    null,
    { timeout: PAGE_TIMEOUT_MS }
  );
  logger.info("BROWSER", "Сторінка check.gov.ua відкрита, reCAPTCHA готова");
  return { pg: page, reconnected: true };
}

async function resetPage() {
  try {
    await page?.context().close();
  } catch {}
  page = null;
}

async function getPrivatPage() {
  if (pbPage && !pbPage.isClosed()) {
    const alive = await pbPage
      .evaluate(
        () => document.readyState === "complete" || document.readyState === "interactive"
      )
      .catch(() => false);
    if (alive) return pbPage;
    await resetPrivatPage();
  }

  const b = await ensureBrowser();

  const context = await b.newContext({
    locale: "uk-UA",
    viewport: { width: 393, height: 852 },
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1",
  });
  await context.addInitScript(() => {
    Object.defineProperty(navigator, "webdriver", { get: () => undefined });
  });
  await context.route("**/*", (route) => {
    const url = route.request().url();
    const type = route.request().resourceType();
    if (
      ["image", "font", "media", "stylesheet"].includes(type) ||
      /google|tiktok|facebook|mgid|matomo|telemetry/i.test(url)
    ) {
      return route.abort();
    }
    return route.continue();
  });

  pbPage = await context.newPage();
  pbPage.setDefaultTimeout(PAGE_TIMEOUT_MS);
  await pbPage.goto(PB_CHECK_URL, {
    waitUntil: "domcontentloaded",
    timeout: PAGE_TIMEOUT_MS,
  });
  await pbPage.waitForTimeout(300);
  logger.info("BROWSER", "Сторінка privatbank.ua/check готова");
  return pbPage;
}

async function resetPrivatPage() {
  try {
    await pbPage?.context().close();
  } catch {}
  pbPage = null;
}

export function startBrowserKeepAlive() {
  if (keepAliveTimer) return;
  keepAliveTimer = setInterval(() => {
    checkGovQueue(async () => {
      try {
        const { pg, reconnected } = await getPage();
        await pg.evaluate(
          () =>
            new Promise((resolve) => {
              if (window.grecaptcha?.ready) {
                window.grecaptcha.ready(() => resolve(true));
              } else {
                resolve(false);
              }
            })
        );
        if (reconnected) {
          logger.info("KEEPALIVE", "Перепідключено check.gov.ua у фоні");
        }
      } catch (e) {
        logger.warn("KEEPALIVE", `Помилка keep-alive check.gov.ua: ${e.message.split("\n")[0]}`);
        await resetPage();
      }
    }).catch(() => {});

    privatPdfQueue(async () => {
      try {
        await getPrivatPage();
      } catch (e) {
        logger.warn("KEEPALIVE", `Помилка keep-alive privatbank.ua: ${e.message.split("\n")[0]}`);
        await resetPrivatPage();
      }
    }).catch(() => {});
  }, KEEPALIVE_INTERVAL_MS);

  keepAliveTimer.unref?.();
  logger.info(
    "BROWSER",
    `Keep-alive прогрів активовано (кожні ${Math.round(KEEPALIVE_INTERVAL_MS / 1000)} с)`
  );
}

export async function warmupBrowsers() {
  await Promise.all([
    checkGovQueue(getPage).catch((e) =>
      logger.warn("BROWSER", `Прогрів check.gov.ua відкладено: ${e.message}`)
    ),
    privatPdfQueue(getPrivatPage).catch((e) =>
      logger.warn("BROWSER", `Прогрів privatbank.ua/check відкладено: ${e.message}`)
    ),
  ]);
  startBrowserKeepAlive();
}

export async function closeBrowser() {
  if (keepAliveTimer) {
    clearInterval(keepAliveTimer);
    keepAliveTimer = null;
  }
  await resetPage();
  await resetPrivatPage();
  if (browser) {
    await browser.close().catch(() => {});
    browser = null;
  }
}

async function callCheckGovApi(company, code, userTag = "") {
  return checkGovQueue(async () => {
    let lastErr;
    let wasReconnected = false;

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const { pg, reconnected } = await getPage();
        if (reconnected) wasReconnected = true;

        const major = (browser.version() || "131").split(".")[0];
        const body = {
          c: "check",
          company,
          check: code,
          browser: {
            name: "chrome",
            version: `${major}.0.0.0`,
            platform: "desktop",
            os: "windows",
            osVer: "10",
            language: "uk",
            adblockState: false,
          },
        };

        const res = await pg.evaluate(
          async ({ siteKey, url, body }) => {
            await new Promise((r) => window.grecaptcha.ready(r));
            const token = await window.grecaptcha.execute(siteKey, {
              action: "submit",
            });
            if (!token) throw new Error("Empty reCAPTCHA token");
            const r = await fetch(url, {
              method: "POST",
              headers: {
                accept: "*/*",
                "content-type": "text/plain; charset=UTF-8",
              },
              body: JSON.stringify({ ...body, recaptcha: token }),
            });
            return { status: r.status, text: await r.text() };
          },
          { siteKey: SITE_KEY, url: API_URL, body }
        );

        let json;
        try {
          json = JSON.parse(res.text);
        } catch {
          throw new Error(`Некоректна відповідь API (HTTP ${res.status})`);
        }
        return { json, reconnected: wasReconnected };
      } catch (e) {
        lastErr = e;
        const shortMsg = e.message.split("\n")[0];
        logger.warn(userTag, `Помилка API check.gov.ua (спроба ${attempt + 1}): ${shortMsg}`);
        await resetPage();
        wasReconnected = true;
        if (isSiteDownError(shortMsg)) break;
      }
    }
    throw lastErr;
  });
}

const flat = (v) => {
  if (v == null) return null;
  if (typeof v === "object") {
    return (
      Object.values(v)
        .filter((x) => typeof x === "string" || typeof x === "number")
        .join(" / ") || null
    );
  }
  return String(v);
};

export async function verifyOnCheckGov(code, { bankHint = "unknown", userTag = "" } = {}) {
  const tStart = Date.now();
  const formatted = formatCodeForApi(code);

  const normalizedBank =
    bankHint && bankHint !== "unknown"
      ? BANK_ALIAS[bankHint] || bankHint
      : formatted.startsWith("P24A")
        ? "privatbank"
        : null;

  const banksToTry = formatted.startsWith("P24A")
    ? ["privatbank"]
    : normalizedBank
      ? [normalizedBank]
      : FALLBACK_BANKS;

  let firstError = null;
  let lastBankTried = banksToTry[0];
  let anyReconnected = false;
  const attempts = [];
  const errors = [];

  for (let i = 0; i < banksToTry.length; i++) {
    const company = banksToTry[i];
    lastBankTried = company;
    const tAttempt = Date.now();

    if (i > 0) {
      await new Promise((r) => setTimeout(r, 100));
    }

    let apiRes;
    try {
      apiRes = await callCheckGovApi(company, formatted, userTag);
      if (apiRes.reconnected) anyReconnected = true;
    } catch (e) {
      const errMsg = e.message.split("\n")[0];
      firstError ??= errMsg;
      errors.push(`${company}: ${errMsg}`);
      attempts.push({
        step: i + 1,
        bank: company,
        ok: false,
        reason: errMsg,
        ms: Date.now() - tAttempt,
      });
      if (isSiteDownError(errMsg)) break;
      continue;
    }

    const { json } = apiRes;

    if (!json.e) {
      const p = json.payments?.[0] ?? {};
      const link =
        typeof json.link === "string" && json.link.startsWith("http")
          ? json.link
          : typeof p.link === "string" && p.link.startsWith("http")
            ? p.link
            : null;

      attempts.push({
        step: i + 1,
        bank: company,
        ok: true,
        reason: "OK",
        ms: Date.now() - tAttempt,
      });

      return {
        found: true,
        status: "ok",
        bank: company,
        code: formatted,
        message: "Квитанцію підтверджено",
        debug: {
          ocrBankHint: bankHint,
          normalizedBankHint: normalizedBank || "unknown",
          foundOnStep: i + 1,
          totalSteps: attempts.length,
          reconnected: anyReconnected,
          attempts,
          errors,
        },
        json: {
          raw: json,
          code: formatted,
          amount:
            typeof p.amount === "number"
              ? p.amount / 100
              : p.amount
                ? Number(p.amount) / 100
                : null,
          currency: "UAH",
          date: flat(p.date || p.paymentDate || p.createdAt),
          payerName: flat(p.sender),
          recipientName: flat(p.recipient),
          senderCard: flat(p.senderCard || p.fromCard),
          recipientCard: flat(p.recipientCard || p.toCard),
          purpose: flat(p.purpose || p.description),
          link,
        },
        durationMs: Date.now() - tStart,
      };
    }

    const errText = json.textUk || `Код помилки ${json.e}`;
    firstError ??= errText;
    errors.push(`${company}: ${errText}`);
    attempts.push({
      step: i + 1,
      bank: company,
      ok: false,
      reason: errText,
      ms: Date.now() - tAttempt,
    });

    if (isRateLimitMsg(errText)) {
      break;
    }
  }

  return {
    found: false,
    status: "not_found",
    bank: normalizedBank || lastBankTried,
    code: formatted,
    message: firstError || "Квитанцію не знайдено на check.gov.ua",
    debug: {
      ocrBankHint: bankHint,
      normalizedBankHint: normalizedBank || "unknown",
      foundOnStep: null,
      totalSteps: attempts.length,
      reconnected: anyReconnected,
      attempts,
      errors,
    },
    json: null,
    durationMs: Date.now() - tStart,
  };
}

export async function getPrivatPdfBuffer(docId, userTag = "") {
  if (!docId || !docId.startsWith("P24A")) return { buffer: null, error: "Не код ПриватБанку" };

  return privatPdfQueue(async () => {
    let lastReason = "Невідома помилка";

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const pg = await getPrivatPage();
        const res = await pg.evaluate(
          async ({ findUrl, id }) => {
            const body = `document%5Btype%5D=receipt&document%5Bid%5D=${encodeURIComponent(id)}`;
            const r = await fetch(findUrl, {
              method: "POST",
              headers: {
                accept: "*/*",
                "content-type": "application/x-www-form-urlencoded; charset=UTF-8",
                "x-requested-with": "XMLHttpRequest",
              },
              body,
            });
            const text = await r.text();
            let json = null;
            try {
              json = JSON.parse(text);
            } catch {}
            if (!json?.status) return { ok: false, reason: text.slice(0, 150) };

            const token = json.token ? String(json.token) : "";
            const candidates = [
              {
                url: `https://privatbank.ua/pb/get-doc/download/receipt/${encodeURIComponent(id)}${
                  token ? `?csrf=${encodeURIComponent(token)}` : ""
                }`,
                init: { method: "GET" },
              },
              {
                url: "https://privatbank.ua/pb/get-doc/download",
                init: {
                  method: "POST",
                  headers: { "content-type": "application/x-www-form-urlencoded" },
                  body: `document%5Btype%5D=receipt&document%5Bid%5D=${encodeURIComponent(id)}${
                    token ? `&csrf=${encodeURIComponent(token)}` : ""
                  }`,
                },
              },
              {
                url: `https://privatbank.ua/pb/get-doc/download?document%5Btype%5D=receipt&document%5Bid%5D=${encodeURIComponent(
                  id
                )}${token ? `&csrf=${encodeURIComponent(token)}` : ""}`,
                init: { method: "GET" },
              },
            ];

            for (const c of candidates) {
              const pdfRes = await fetch(c.url, c.init);
              const ct = (pdfRes.headers.get("content-type") || "").toLowerCase();
              if (pdfRes.ok && (ct.includes("pdf") || ct.includes("octet-stream"))) {
                const buf = await pdfRes.arrayBuffer();
                const bytes = new Uint8Array(buf);
                let bin = "";
                for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
                return { ok: true, base64: btoa(bin) };
              }
            }

            return { ok: false, reason: "Не вдалося завантажити PDF за токеном" };
          },
          { findUrl: PB_FIND_URL, id: docId }
        );

        if (res.ok && res.base64) {
          return { buffer: Buffer.from(res.base64, "base64"), error: null };
        }

        lastReason = res.reason || "Порожня відповідь privatbank.ua";
        logger.warn(userTag, `PrivatBank PDF не отримано (спроба ${attempt + 1}): ${lastReason}`);
        await resetPrivatPage();
      } catch (e) {
        lastReason = e.message.split("\n")[0];
        logger.warn(userTag, `Помилка завантаження PDF ПриватБанку: ${lastReason}`);
        await resetPrivatPage();
      }
    }
    return { buffer: null, error: lastReason };
  });
}