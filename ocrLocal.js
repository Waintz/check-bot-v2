import path from "node:path";
import sharp from "sharp";
import { logger } from "./logger.js";
import { parseReceipt } from "./ocr.js";

// Локальный OCR (tesseract.js) — работает параллельно с OCR.space и не зависит от внешнего сервиса.
// Языковой файл eng.traineddata при первом запуске скачивается и кэшируется в TESSERACT_CACHE_DIR.
// Для полностью оффлайн-режима можно положить его туда вручную (eng.traineddata) и задать TESSERACT_LANG_PATH.
const ENABLED = (process.env.TESSERACT_ENABLED ?? "true") !== "false";
const LANG_PATH = (process.env.TESSERACT_LANG_PATH || "").trim() || undefined;
const CACHE_PATH = path.resolve(process.env.TESSERACT_CACHE_DIR || "./tessdata-cache");
const PASS_TIMEOUT_MS = Number(process.env.TESSERACT_TIMEOUT_MS || 25000);

let workerPromise = null;
let queue = Promise.resolve(); // один воркер -> задачи идут по очереди, чтобы не раздувать память/CPU

async function getWorker() {
  if (!workerPromise) {
    workerPromise = (async () => {
      const { createWorker, PSM } = await import("tesseract.js");
      const worker = await createWorker("eng", 1, {
        cachePath: CACHE_PATH,
        ...(LANG_PATH ? { langPath: LANG_PATH } : {}),
        errorHandler: (e) => logger.warn("TESSERACT", `worker error: ${e?.message || e}`),
      });
      await worker.setParameters({
        tessedit_pageseg_mode: PSM.SINGLE_BLOCK,
        preserve_interword_spaces: "1",
        user_defined_dpi: "300",
      });
      return worker;
    })().catch((err) => {
      workerPromise = null; // дадим шанс пересоздать при следующем запросе
      throw err;
    });
  }
  return workerPromise;
}

export async function warmupLocalOcr() {
  if (!ENABLED) return;
  try {
    await getWorker();
    logger.info("TESSERACT", "Локальний OCR готовий");
  } catch (err) {
    logger.warn("TESSERACT", `Не вдалося ініціалізувати локальний OCR: ${err.message}`);
  }
}

export async function closeLocalOcr() {
  if (!workerPromise) return;
  try {
    const w = await workerPromise;
    await w.terminate();
  } catch {}
  workerPromise = null;
}

function withTimeout(promise, ms, label) {
  let t;
  const timeout = new Promise((_, rej) => {
    t = setTimeout(() => rej(new Error(`${label} timeout ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(t));
}

// Варианты картинки: от дешёвого к более тяжёлому. Останавливаемся, как только нашли код.
async function buildVariants(rawBuffer) {
  const rotated = await sharp(rawBuffer).rotate().toBuffer();
  const meta = await sharp(rotated).metadata();

  const full = () =>
    sharp(rotated)
      .resize({ width: 1800, withoutEnlargement: false })
      .grayscale()
      .normalize()
      .sharpen({ sigma: 1.0 })
      .png()
      .toBuffer();

  const crop = () =>
    sharp(rotated)
      .extract({
        left: 0,
        top: Math.floor(meta.height * 0.12),
        width: meta.width,
        height: Math.max(1, Math.floor(meta.height * 0.55)),
      })
      .resize({ width: 2400 })
      .grayscale()
      .normalize()
      .sharpen({ sigma: 1.0 })
      .png()
      .toBuffer();

  return [
    { name: "full", make: full },
    { name: "crop", make: crop },
  ];
}

async function recognizeLocalInner(rawBuffer, userTag, shouldStop) {
  const tPrep = Date.now();
  const variants = await buildVariants(rawBuffer);
  let prepMs = Date.now() - tPrep;

  const tOcr = Date.now();
  const worker = await withTimeout(getWorker(), 60000, "tesseract init");

  let text = "";
  let parsed = { code: null, bank: "unknown", amount: null };
  const passes = [];

  for (const v of variants) {
    if (shouldStop?.()) break;
    const tp = Date.now();
    const img = await v.make();
    prepMs += Date.now() - tp;

    const { data } = await withTimeout(worker.recognize(img), PASS_TIMEOUT_MS, `tesseract ${v.name}`);
    text += `\n--- TESS-${v.name} ---\n${data.text || ""}`;
    passes.push(v.name);

    parsed = parseReceipt(text);
    if (parsed.code) break;
  }

  if (!parsed.code) {
    logger.warn(userTag, "Tesseract: код не знайдено", `rawText=${JSON.stringify(text.slice(0, 600))}`);
  }

  return {
    ...parsed,
    source: `tesseract.js (${passes.join("+") || "-"})`,
    errors: [],
    timings: { prepMs, ocrMs: Date.now() - tOcr - 0 },
  };
}

/**
 * Локальный OCR. Никогда не бросает исключение: при проблеме возвращает { code: null, failed: true }.
 * shouldStop — функция, которой гонка сообщает, что победитель уже определён.
 */
export async function recognizeReceiptLocal(rawBuffer, userTag = "", shouldStop = null) {
  if (!ENABLED) {
    return { code: null, bank: "unknown", amount: null, source: "tesseract.js (off)", errors: [], failed: true, timings: { prepMs: 0, ocrMs: 0 } };
  }

  const job = queue.then(() => recognizeLocalInner(rawBuffer, userTag, shouldStop));
  queue = job.catch(() => {});

  try {
    return await job;
  } catch (err) {
    logger.warn(userTag, `Tesseract помилка: ${err.message}`);
    return {
      code: null,
      bank: "unknown",
      amount: null,
      source: "tesseract.js (error)",
      errors: [`TESS: ${err.message}`],
      failed: true,
      timings: { prepMs: 0, ocrMs: 0 },
    };
  }
}
