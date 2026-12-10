import "dotenv/config";
import crypto from "node:crypto";
import dns from "node:dns";
dns.setDefaultResultOrder("ipv4first");

import { Bot, InputFile } from "grammy";
import { logger } from "./logger.js";
import {
  recognizeReceiptFromPhoto,
  recognizeReceiptFromPhotoHighRes,
  recognizeReceiptFromPdf,
  CONFUSABLE,
} from "./ocr.js";
import { recognizeReceiptLocal, warmupLocalOcr, closeLocalOcr } from "./ocrLocal.js";
import {
  verifyOnCheckGov,
  getPrivatPdfBuffer,
  warmupBrowsers,
  closeBrowser,
} from "./checkGov.js";
import {
  formatInitialProgressMessage,
  formatNoCodeMessage,
  formatFinalResult,
} from "./formatter.js";
import {
  logIncomingToDebugBot,
  logOutgoingToDebugBot,
  logErrorToDebugBot,
} from "./tgDebugLogger.js";

const BOT_TOKEN = process.env.BOT_TOKEN;
if (!BOT_TOKEN) throw new Error("Не задан BOT_TOKEN в .env");

const bot = new Bot(BOT_TOKEN);

const tgKeepAlive = setInterval(() => {
  bot.api.getMe().catch(() => {});
}, 50_000);
tgKeepAlive.unref?.();

const verifiedMessages = new Map();

const CACHE_TTL_MS = 10 * 60 * 1000;
const fileOcrCache = new Map();
const codeGovCache = new Map();

function getCached(map, key) {
  const item = map.get(key);
  if (!item) return null;
  if (Date.now() - item.ts > CACHE_TTL_MS) {
    map.delete(key);
    return null;
  }
  return item.val;
}

function setCached(map, key, val) {
  if (map.size > 300) {
    const oldestKey = map.keys().next().value;
    map.delete(oldestKey);
  }
  map.set(key, { val, ts: Date.now() });
}

function getUserTag(ctx) {
  const id = ctx.from?.id ?? "unknown";
  const username = ctx.from?.username ? `@${ctx.from.username}` : "-";
  return `${id} ${username}`;
}

function buildP24FuzzyCandidates(code) {
  if (!code || !code.startsWith("P24A") || code.length < 16) return [];

  const prefix = code.slice(0, 14);
  const tail = code.slice(14);
  const candidates = new Set();

  for (let i = 0; i < tail.length; i++) {
    if (tail[i] === "0") {
      candidates.add(prefix + tail.slice(0, i) + "D" + tail.slice(i + 1));
    }
  }

  if (tail.includes("O")) {
    candidates.add(prefix + tail.replace(/O/g, "0"));
  }
  if (tail.includes("D")) {
    candidates.add(prefix + tail.replace(/D/g, "0"));
  }

  candidates.delete(code);
  return [...candidates].slice(0, 3);
}

// Monobank / А-Банк и др.: подменяем по одному "похожему" символу (8<->B, 0<->O/D, 1<->I, 5<->S, 2<->Z)
function buildGenericFuzzyCandidates(code, max = 8) {
  if (!code || code.startsWith("P24") || code.length !== 16) return [];
  const out = new Set();
  for (let i = 0; i < code.length; i++) {
    for (const alt of CONFUSABLE[code[i]] || []) {
      out.add(code.slice(0, i) + alt + code.slice(i + 1));
      if (out.size >= max) return [...out];
    }
  }
  out.delete(code);
  return [...out];
}

async function checkWithPrivatFuzzy(code, bankHint, userTag, shouldStop = null) {
  const cached = getCached(codeGovCache, code);
  if (cached) {
    return { gov: { ...cached, durationMs: 0 }, resolvedCode: code };
  }

  let gov = await verifyOnCheckGov(code, { bankHint, userTag });
  if (gov.found) {
    return { gov, resolvedCode: code };
  }

  if (code.startsWith("P24A")) {
    for (const candidate of buildP24FuzzyCandidates(code)) {
      if (shouldStop?.()) break;
      const altGov = await verifyOnCheckGov(candidate, {
        bankHint: "privatbank",
        userTag,
      });
      if (altGov.found) {
        logger.info(
          userTag,
          `Автовиправлення OCR коду ПриватБанку`,
          `було=${code} стало=${candidate}`
        );
        return { gov: altGov, resolvedCode: candidate };
      }
    }
  }

  if (!code.startsWith("P24")) {
    // Не знайдено — пробуємо варіанти з типовими OCR-підміною символів (8/B, 0/O/D, 1/I, 5/S, 2/Z)
    const limit = bankHint && bankHint !== "unknown" ? 8 : 2; // без банку кожна перевірка = до 6 запитів
    for (const candidate of buildGenericFuzzyCandidates(code, limit)) {
      if (shouldStop?.()) break;
      const altGov = await verifyOnCheckGov(candidate, { bankHint, userTag });
      if (altGov.found) {
        logger.info(userTag, `Автовиправлення OCR коду`, `було=${code} стало=${candidate}`);
        return { gov: altGov, resolvedCode: candidate };
      }
      if (/допустима кількість запитів|rate limit|too many requests/i.test(altGov.message || "")) break;
    }
  }

  return { gov, resolvedCode: code };
}

// Параллельный запуск двух OCR (OCR.space + локальный tesseract.js).
// Каждый движок, найдя код, сразу проверяет его на check.gov.ua. Побеждает первый, чей код ПОДТВЕРДИЛСЯ.
// Если не подтвердился ни один — берём лучший доступный результат (OCR.space в приоритете).
async function recognizePhotoRace(buffer, userTag) {
  let finished = false;
  const shouldStop = () => finished;
  const inflight = new Map(); // чтобы одинаковый код от двух движков проверялся один раз

  const verifyOnce = (code, bank) => {
    const key = `${code}|${bank}`;
    if (!inflight.has(key)) {
      inflight.set(key, checkWithPrivatFuzzy(code, bank, userTag, shouldStop));
    }
    return inflight.get(key);
  };

  const runEngine = async (name, recognize) => {
    let ocr;
    try {
      ocr = await recognize();
    } catch (err) {
      logger.warn(userTag, `OCR ${name} впав: ${err.message}`);
      return { name, ocr: null, gov: null, failed: true };
    }
    if (!ocr?.code || finished) return { name, ocr, gov: null };

    try {
      const { gov, resolvedCode } = await verifyOnce(ocr.code, ocr.bank);
      const fixed = resolvedCode !== ocr.code ? { ...ocr, code: resolvedCode } : ocr;
      logger.info(userTag, `Гонка OCR: ${name}`, `код=${fixed.code} found=${gov.found}`);
      return { name, ocr: fixed, gov };
    } catch (err) {
      logger.warn(userTag, `Перевірка коду (${name}) впала: ${err.message}`);
      return { name, ocr, gov: null };
    }
  };

  const tasks = [
    runEngine("ocr.space", () => recognizeReceiptFromPhoto(buffer, userTag)),
    runEngine("tesseract", () => recognizeReceiptLocal(buffer, userTag, shouldStop)),
  ];

  const outcome = await new Promise((resolve) => {
    const results = [];
    let pending = tasks.length;
    tasks.forEach((t, i) => {
      t.then((r) => {
        results[i] = r;
        if (r.gov?.found) resolve({ winner: r, results });
      }).finally(() => {
        if (--pending === 0) resolve({ winner: null, results });
      });
    });
  });

  finished = true;
  const [space, local] = outcome.results;

  if (outcome.winner) {
    return { ocr: outcome.winner.ocr, gov: outcome.winner.gov, engine: outcome.winner.name };
  }

  // никто не подтвердил: берём результат с кодом (OCR.space приоритетнее), иначе — что есть
  const pick = [space, local].find((r) => r?.ocr?.code) || space || local;
  const base = pick?.ocr || space?.ocr || local?.ocr || { code: null, bank: "unknown", amount: null, source: "none", errors: [], timings: { prepMs: 0, ocrMs: 0 } };
  const ocr = {
    ...base,
    // «сервис недоступен» только если OCR.space не ответил, а локальный тоже не сработал
    unavailable: Boolean(space?.ocr?.unavailable || space?.failed) && Boolean(!local?.ocr || local.ocr.failed),
  };
  return { ocr, gov: pick?.gov || null, engine: pick?.name || null };
}

async function downloadTelegramFile(ctx, fileId) {
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const file = await ctx.api.getFile(fileId);
      const url = `https://api.telegram.org/file/bot${BOT_TOKEN}/${file.file_path}`;
      const res = await fetch(url, { signal: controller.signal });
      if (!res.ok) {
        throw new Error(`Telegram file download HTTP ${res.status}`);
      }
      return Buffer.from(await res.arrayBuffer());
    } catch (err) {
      lastErr = err;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr;
}

async function safeEditHtml(chatId, messageId, html) {
  await bot.api
    .editMessageText(chatId, messageId, html, {
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
    })
    .catch(async () => {
      await bot.api.sendMessage(chatId, html, {
        parse_mode: "HTML",
        link_preview_options: { is_disabled: true },
      });
    });
}

async function replaceWithDocumentMessage(
  chatId,
  oldMessageId,
  pdfBuffer,
  filename,
  captionHtml
) {
  const sentDoc = await bot.api.sendDocument(
    chatId,
    new InputFile(pdfBuffer, filename),
    {
      caption: captionHtml,
      parse_mode: "HTML",
    }
  );
  await bot.api.deleteMessage(chatId, oldMessageId).catch(() => {});
  return sentDoc;
}

async function handleReceiptPipeline(ctx, { type, buffer, statusMsg, tStart }) {
  const userTag = getUserTag(ctx);
  const targetChatId = ctx.chat.id;
  const targetMessageId = statusMsg.message_id;

  logger.info(
    userTag,
    `Отримано вхідний чек (${type})`,
    `size=${buffer.length}B`
  );

  const fileHash = crypto.createHash("sha1").update(buffer).digest("hex");
  let ocr = getCached(fileOcrCache, fileHash);

  let raceGov = null;

  if (ocr) {
    ocr = { ...ocr, source: `${ocr.source} [cache]`, timings: { prepMs: 0, ocrMs: 0 } };
  } else if (type === "pdf") {
    ocr = await recognizeReceiptFromPdf(buffer);
  } else {
    const race = await recognizePhotoRace(buffer, userTag);
    ocr = race.ocr;
    raceGov = race.gov; // уже проверенный на check.gov.ua результат (если есть)
  }

  logger.info(
    userTag,
    `OCR завершено (${ocr.source})`,
    `код=${ocr.code || "NONE"} банк=${ocr.bank} сума=${
      ocr.amount ?? "NONE"
    } prep=${ocr.timings.prepMs}ms ocr=${ocr.timings.ocrMs}ms`
  );

  if (!ocr.code) {
    const totalMs = Date.now() - tStart;
    const noCodeHtml = ocr.unavailable
      ? [
          "⚠️ <b>Сервіс розпізнавання тимчасово недоступний</b>",
          "",
          "Це не проблема вашого скріншоту — спробуйте надіслати його ще раз через хвилину.",
          `⏱ <i>Час обробки: ${totalMs} мс</i>`,
        ].join("\n")
      : formatNoCodeMessage(ocr, totalMs);
    await safeEditHtml(targetChatId, targetMessageId, noCodeHtml);
    logOutgoingToDebugBot({
      from: ctx.from,
      chat: ctx.chat,
      replyHtml: noCodeHtml,
      diagnostics: { ocr, gov: null, pdfError: null },
    });
    return;
  }

  let gov;
  if (raceGov) {
    // код уже проверен внутри гонки OCR — повторно не ходим на check.gov.ua
    gov = raceGov;
  } else {
    const checked = await checkWithPrivatFuzzy(ocr.code, ocr.bank, userTag);
    gov = checked.gov;
    if (checked.resolvedCode !== ocr.code) {
      ocr = { ...ocr, code: checked.resolvedCode };
    }
  }

  // Если на фото не нашли — быстрый HighRes OCR + повторная fuzzy-проверка нового кода
  if (!gov.found && type === "photo") {
    const retryOcr = await recognizeReceiptFromPhotoHighRes(buffer, ocr.code, userTag);
    if (retryOcr?.code && retryOcr.code !== ocr.code) {
      logger.info(
        userTag,
        `Ретрай OCR знайшов уточнений код`,
        `старий=${ocr.code} новий=${retryOcr.code}`
      );
      ocr = {
        ...retryOcr,
        timings: {
          prepMs: ocr.timings.prepMs + retryOcr.timings.prepMs,
          ocrMs: ocr.timings.ocrMs + retryOcr.timings.ocrMs,
        },
      };
      const retryRes = await checkWithPrivatFuzzy(ocr.code, ocr.bank, userTag);
      gov = retryRes.gov;
      if (retryRes.resolvedCode !== ocr.code) {
        ocr = { ...ocr, code: retryRes.resolvedCode };
      }
    }
  }

  if (gov.found) {
    setCached(fileOcrCache, fileHash, ocr);
    setCached(codeGovCache, ocr.code, gov);
  }

  const totalMs = Date.now() - tStart;

  logger.info(
    userTag,
    `Перевірка check.gov.ua завершена`,
    `status=${gov.status} found=${gov.found} bank=${gov.bank} step=${
      gov.debug?.foundOnStep ?? "-"
    }/${gov.debug?.totalSteps ?? "-"} govMs=${
      gov.durationMs
    }ms totalMs=${totalMs}ms`
  );

  if (gov.json?.raw) {
    logger.info(userTag, "Дані реєстру JSON", JSON.stringify(gov.json.raw));
  }

  if (gov.found) {
    verifiedMessages.set(gov.code, {
      chatId: targetChatId,
      messageId: targetMessageId,
      savedAt: Date.now(),
    });
  }

  if (type === "pdf" && gov.found) {
    const doneHtml = formatFinalResult({
      ocr,
      gov,
      totalMs,
      pdfStatus: "downloaded",
    });
    const newMsg = await replaceWithDocumentMessage(
      targetChatId,
      targetMessageId,
      buffer,
      `${gov.code}.pdf`,
      doneHtml
    );
    verifiedMessages.set(gov.code, {
      chatId: targetChatId,
      messageId: newMsg.message_id,
      savedAt: Date.now(),
    });
    logOutgoingToDebugBot({
      from: ctx.from,
      chat: ctx.chat,
      replyHtml: doneHtml,
      pdfBuffer: buffer,
      pdfFilename: `${gov.code}.pdf`,
      diagnostics: { ocr, gov, pdfError: null },
    });
    return;
  }

  const isPrivatReceipt =
    gov.found &&
    (gov.bank === "privatbank" || ocr.bank === "privatbank") &&
    gov.code.startsWith("P24A");

  if (isPrivatReceipt) {
    const initialHtml = formatFinalResult({
      ocr,
      gov,
      totalMs,
      pdfStatus: "downloading",
    });

    await safeEditHtml(targetChatId, targetMessageId, initialHtml);

    (async () => {
      const tPdf = Date.now();
      const { buffer: pdfBuf, error: pdfError } = await getPrivatPdfBuffer(
        gov.code,
        userTag
      );
      const savedRef = verifiedMessages.get(gov.code) || {
        chatId: targetChatId,
        messageId: targetMessageId,
      };

      if (pdfBuf) {
        logger.info(
          userTag,
          `Оригінал PDF ПриватБанку отримано`,
          `pdfMs=${Date.now() - tPdf}ms size=${pdfBuf.length}B`
        );

        const doneHtml = formatFinalResult({
          ocr,
          gov,
          totalMs,
          pdfStatus: "downloaded",
        });

        const newDocMsg = await replaceWithDocumentMessage(
          savedRef.chatId,
          savedRef.messageId,
          pdfBuf,
          `${gov.code}.pdf`,
          doneHtml
        );

        verifiedMessages.set(gov.code, {
          chatId: savedRef.chatId,
          messageId: newDocMsg.message_id,
          savedAt: Date.now(),
        });

        logOutgoingToDebugBot({
          from: ctx.from,
          chat: ctx.chat,
          replyHtml: doneHtml,
          pdfBuffer: pdfBuf,
          pdfFilename: `${gov.code}.pdf`,
          diagnostics: { ocr, gov, pdfError: null },
        });
      } else {
        const failPdfHtml = formatFinalResult({
          ocr,
          gov,
          totalMs,
          pdfStatus: "failed",
        });

        await safeEditHtml(savedRef.chatId, savedRef.messageId, failPdfHtml);

        logOutgoingToDebugBot({
          from: ctx.from,
          chat: ctx.chat,
          replyHtml: failPdfHtml,
          diagnostics: { ocr, gov, pdfError },
        });
      }
    })().catch((e) => {
      logger.error(userTag, `Помилка фонової докачки PDF: ${e.message}`);
      logErrorToDebugBot({
        from: ctx.from,
        chat: ctx.chat,
        stage: "privat-pdf-download",
        error: e,
      });
    });

    return;
  }

  const finalHtml = formatFinalResult({
    ocr,
    gov,
    totalMs,
    pdfStatus: "none",
  });

  await safeEditHtml(targetChatId, targetMessageId, finalHtml);

  logOutgoingToDebugBot({
    from: ctx.from,
    chat: ctx.chat,
    replyHtml: finalHtml,
    diagnostics: { ocr, gov, pdfError: null },
  });
}

bot.command("start", async (ctx) => {
  logIncomingToDebugBot({
    from: ctx.from,
    chat: ctx.chat,
    kind: "command",
    text: ctx.message?.text || "/start",
  });

  const welcomeHtml =
    "👋 Надішли фото/скріншот або PDF-квитанцію — розпізнаю код, перевірю через <b>check.gov.ua</b> та підтягну оригінал PDF для ПриватБанку.";

  await ctx.reply(welcomeHtml, { parse_mode: "HTML" });
  logOutgoingToDebugBot({
    from: ctx.from,
    chat: ctx.chat,
    replyHtml: welcomeHtml,
  });
});

bot.on("message:photo", async (ctx) => {
  const tStart = Date.now();
  const userTag = getUserTag(ctx);

  const photos = ctx.message.photo;
  const bestPhoto = photos[photos.length - 1];

  const [statusMsg, buffer] = await Promise.all([
    ctx.reply(formatInitialProgressMessage("photo"), { parse_mode: "HTML" }),
    downloadTelegramFile(ctx, bestPhoto.file_id),
  ]).catch(async (err) => {
    logger.error(
      userTag,
      `Помилка старту обробки фото: ${err.stack || err.message}`
    );
    logErrorToDebugBot({
      from: ctx.from,
      chat: ctx.chat,
      stage: "message:photo:init",
      error: err,
    });
    await ctx
      .reply("❌ Сталася помилка під час завантаження фото.")
      .catch(() => {});
    return [null, null];
  });

  if (!statusMsg || !buffer) return;

  try {
    logIncomingToDebugBot({
      from: ctx.from,
      chat: ctx.chat,
      kind: "photo",
      text: ctx.message.caption || "",
      buffer,
      filename: `photo_${Date.now()}.jpg`,
    });

    await handleReceiptPipeline(ctx, {
      type: "photo",
      buffer,
      statusMsg,
      tStart,
    });
  } catch (err) {
    logger.error(userTag, `Помилка обробки фото: ${err.stack || err.message}`);
    logErrorToDebugBot({
      from: ctx.from,
      chat: ctx.chat,
      stage: "message:photo",
      error: err,
    });
    const errReply = "❌ Сталася помилка під час обробки фото.";
    await safeEditHtml(ctx.chat.id, statusMsg.message_id, errReply);
    logOutgoingToDebugBot({
      from: ctx.from,
      chat: ctx.chat,
      replyHtml: errReply,
    });
  }
});

bot.on("message:document", async (ctx) => {
  const tStart = Date.now();
  const userTag = getUserTag(ctx);
  const doc = ctx.message.document;
  const mime = doc.mime_type || "";
  const isPdf =
    mime === "application/pdf" || doc.file_name?.toLowerCase().endsWith(".pdf");

  if (!isPdf) {
    logIncomingToDebugBot({
      from: ctx.from,
      chat: ctx.chat,
      kind: "document",
      text: ctx.message.caption || "",
      filename: doc.file_name || "file.bin",
    });
    const warnReply = "⚠️ Підтримуються лише зображення та PDF-квитанції.";
    await ctx.reply(warnReply);
    logOutgoingToDebugBot({
      from: ctx.from,
      chat: ctx.chat,
      replyHtml: warnReply,
    });
    return;
  }

  const [statusMsg, buffer] = await Promise.all([
    ctx.reply(formatInitialProgressMessage("pdf"), { parse_mode: "HTML" }),
    downloadTelegramFile(ctx, doc.file_id),
  ]).catch(async (err) => {
    logger.error(
      userTag,
      `Помилка старту обробки PDF: ${err.stack || err.message}`
    );
    logErrorToDebugBot({
      from: ctx.from,
      chat: ctx.chat,
      stage: "message:document:init",
      error: err,
    });
    await ctx
      .reply("❌ Сталася помилка під час завантаження PDF.")
      .catch(() => {});
    return [null, null];
  });

  if (!statusMsg || !buffer) return;

  try {
    logIncomingToDebugBot({
      from: ctx.from,
      chat: ctx.chat,
      kind: "pdf",
      text: ctx.message.caption || "",
      buffer,
      filename: doc.file_name || "receipt.pdf",
    });

    await handleReceiptPipeline(ctx, {
      type: "pdf",
      buffer,
      statusMsg,
      tStart,
    });
  } catch (err) {
    logger.error(
      userTag,
      `Помилка обробки документа: ${err.stack || err.message}`
    );
    logErrorToDebugBot({
      from: ctx.from,
      chat: ctx.chat,
      stage: "message:document",
      error: err,
    });
    const errReply = "❌ Сталася помилка під час обробки PDF.";
    await safeEditHtml(ctx.chat.id, statusMsg.message_id, errReply);
    logOutgoingToDebugBot({
      from: ctx.from,
      chat: ctx.chat,
      replyHtml: errReply,
    });
  }
});

bot.on("message", async (ctx) => {
  const msg = ctx.message;
  const kind = msg.text
    ? "text"
    : msg.sticker
    ? "sticker"
    : msg.voice
    ? "voice"
    : msg.video
    ? "video"
    : "other";

  logIncomingToDebugBot({
    from: ctx.from,
    chat: ctx.chat,
    kind,
    text:
      msg.text ||
      msg.caption ||
      (msg.sticker ? `sticker: ${msg.sticker.emoji || ""}` : ""),
  });

  const hintReply =
    "📎 Надішліть фото/скріншот або PDF-квитанцію для перевірки.";
  await ctx.reply(hintReply);
  logOutgoingToDebugBot({
    from: ctx.from,
    chat: ctx.chat,
    replyHtml: hintReply,
  });
});

process.once("SIGINT", async () => {
  logger.info("SYSTEM", "Зупинка бота (SIGINT)...");
  clearInterval(tgKeepAlive);
  await closeLocalOcr();
  await closeBrowser();
  process.exit(0);
});

process.once("SIGTERM", async () => {
  logger.info("SYSTEM", "Зупинка бота (SIGTERM)...");
  clearInterval(tgKeepAlive);
  await closeLocalOcr();
  await closeBrowser();
  process.exit(0);
});

logger.info("SYSTEM", "Прогрів браузера для check.gov.ua та privatbank.ua...");
await warmupBrowsers();
warmupLocalOcr(); // не блокируем старт: воркер tesseract поднимается в фоне

bot.start();
logger.info("SYSTEM", "check-bot-v2 запущено");