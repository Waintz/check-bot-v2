import sharp from "sharp";
import pdfParse from "pdf-parse";
import { logger } from "./logger.js";

sharp.concurrency(1);

const DEFAULT_OCR_KEYS = ["K8302382923547488957", "K8119104104623888957"];

const envKeys = (process.env.OCR_SPACE_API_KEY || "")
  .split(",")
  .map((k) => k.trim())
  .filter(Boolean);

const OCR_KEYS = envKeys.length > 0 ? envKeys : DEFAULT_OCR_KEYS;
if (OCR_KEYS.length === 0) {
  throw new Error("Не задан ни один ключ OCR.space");
}

let keyCursor = 0;

function getNextKeyStartIndex() {
  const idx = keyCursor % OCR_KEYS.length;
  keyCursor = (keyCursor + 1) % OCR_KEYS.length;
  return idx;
}

function isKeyLimitOrAuthError(msg = "") {
  return /HTTP (?:401|403|429)|limit|quota|exceeded|too many|perform this action|invalid api key|expired/i.test(
    msg
  );
}

const CYR_TO_LAT = {
  А: "A",
  В: "B",
  Е: "E",
  І: "I",
  К: "K",
  М: "M",
  Н: "H",
  О: "O",
  Р: "P",
  С: "C",
  Т: "T",
  Х: "X",
  З: "3",
  Ч: "4",
};

function translitCyrToLat(str) {
  return str
    .toUpperCase()
    .replace(/[АВЕІКМНОРСТХЗЧ]/g, (ch) => CYR_TO_LAT[ch] || ch);
}

function luhnValid(num) {
  let sum = 0;
  let dbl = false;
  for (let i = num.length - 1; i >= 0; i--) {
    let d = Number(num[i]);
    if (dbl) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

async function prepareForOcrSpace(inputBuffer) {
  return sharp(inputBuffer)
    .rotate()
    .resize({ width: 1350, withoutEnlargement: true })
    .jpeg({ quality: 88, mozjpeg: false })
    .toBuffer();
}

async function prepareHighContrast(inputBuffer) {
  return sharp(inputBuffer)
    .rotate()
    .resize({ width: 1800, withoutEnlargement: false })
    .grayscale()
    .normalize()
    .sharpen({ sigma: 1.2 })
    .jpeg({ quality: 92, mozjpeg: false })
    .toBuffer();
}

// Мелкий текст на скриншоте: вырезаем верхнюю часть с "Квитанція № ...", сильно увеличиваем
async function prepareCodeCrop(inputBuffer) {
  const rotated = await sharp(inputBuffer).rotate().toBuffer();
  const meta = await sharp(rotated).metadata();
  const top = Math.floor(meta.height * 0.12);
  const height = Math.max(1, Math.floor(meta.height * 0.55));
  return sharp(rotated)
    .extract({ left: 0, top, width: meta.width, height })
    .resize({ width: 2400 })
    .grayscale()
    .normalize()
    .sharpen({ sigma: 1.0 })
    .jpeg({ quality: 92, mozjpeg: false })
    .toBuffer();
}

async function sendOcrRequestWithKey(apiKey, jpegBuffer, engine, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const form = new FormData();
    form.append("apikey", apiKey);
    form.append("OCREngine", engine);
    form.append("language", "eng");
    form.append("isOverlayRequired", "false");
    form.append("scale", "true");
    form.append(
      "file",
      new Blob([jpegBuffer], { type: "image/jpeg" }),
      "receipt.jpg"
    );

    const res = await fetch("https://api.ocr.space/parse/image", {
      method: "POST",
      signal: controller.signal,
      body: form,
    });

    if (!res.ok) {
      throw new Error(`OCR.space HTTP ${res.status}`);
    }

    const data = await res.json();

    if (data.IsErroredOnProcessing) {
      const errMsg = Array.isArray(data.ErrorMessage)
        ? data.ErrorMessage.join("; ")
        : data.ErrorMessage || "OCR error";
      throw new Error(errMsg);
    }

    return (data.ParsedResults || [])
      .map((r) => r.ParsedText || "")
      .join("\n")
      .trim();
  } finally {
    clearTimeout(timer);
  }
}

// Временные сбои на стороне OCR.space (503/502/500, обрыв сети) — стоит повторить через паузу
function isTransientOcrError(msg = "") {
  return /HTTP 5\d\d|fetch failed|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|socket|network/i.test(
    msg
  );
}

const OCR_RETRY_DELAYS_MS = [700, 2000];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function recognizeViaOcrSpace(
  jpegBuffer,
  engine = "2",
  timeoutMs = 12000,
  userTag = ""
) {
  let lastErr;
  for (let round = 0; round <= OCR_RETRY_DELAYS_MS.length; round++) {
    try {
      return await recognizeViaOcrSpaceOnce(jpegBuffer, engine, timeoutMs, userTag);
    } catch (err) {
      lastErr = err;
      if (!isTransientOcrError(err.message) || round === OCR_RETRY_DELAYS_MS.length) break;
      logger.warn(
        userTag,
        `OCR тимчасова помилка (${err.message}), повтор ${round + 1}/${OCR_RETRY_DELAYS_MS.length} через ${OCR_RETRY_DELAYS_MS[round]}мс`
      );
      await sleep(OCR_RETRY_DELAYS_MS[round]);
    }
  }
  throw lastErr;
}

async function recognizeViaOcrSpaceOnce(
  jpegBuffer,
  engine = "2",
  timeoutMs = 12000,
  userTag = ""
) {
  const startIdx = getNextKeyStartIndex();
  let lastErr;

  for (let attempt = 0; attempt < OCR_KEYS.length; attempt++) {
    const keyIdx = (startIdx + attempt) % OCR_KEYS.length;
    const apiKey = OCR_KEYS[keyIdx];

    try {
      return await sendOcrRequestWithKey(apiKey, jpegBuffer, engine, timeoutMs);
    } catch (err) {
      lastErr = err;
      const isKeyIssue = isKeyLimitOrAuthError(err.message);
      const hasNextKey = attempt + 1 < OCR_KEYS.length;

      if (hasNextKey && isKeyIssue) {
        logger.warn(
          userTag,
          `OCR ключ #${keyIdx + 1} (ліміт/ключ: ${
            err.message
          }) -> перемикаю на ключ #${((keyIdx + 1) % OCR_KEYS.length) + 1}`
        );
        continue;
      }
      break;
    }
  }

  throw lastErr;
}

function isFakeWordCode(clean) {
  if (!/\d/.test(clean)) return true;
  if (
    /^(MONOBANK|UNIVERSAL|PRIVATBANK|ABANK|RECEIPT|KVYTANTSIIA)/i.test(clean)
  ) {
    return true;
  }
  return false;
}

// Символы, которые OCR путает с цифрами
const DIGIT_LOOKALIKE = { O: "0", D: "0", Q: "0", I: "1", L: "1", Z: "2", S: "5", B: "8" };

// Исправляем буквы->цифры ТОЛЬКО если после замены код становится полностью числовым
// (А-Банк: 2526-4187-8151-0420). Если в коде есть "настоящие" буквы, которые не похожи на цифры
// (A, P, X, T, M, E, C...) — это буквенно-цифровой код (Monobank), и B/O/D/S/Z/I трогать нельзя.
function fixMostlyNumericCode(clean) {
  if (clean.startsWith("P24")) return clean;
  if (clean.length !== 16) return clean;
  const hasRealLetters = [...clean].some((ch) => /[A-Z]/.test(ch) && !(ch in DIGIT_LOOKALIKE));
  if (hasRealLetters) return clean;
  return clean.replace(/[A-Z]/g, (ch) => DIGIT_LOOKALIKE[ch] ?? ch);
}

function normalizeCodeCandidate(raw, { allowGroupedDigits = false } = {}) {
  if (!raw) return null;
  const hadGroupSeparators = /[\s\-–—−]/.test(raw.trim());
  const rawClean = translitCyrToLat(raw).replace(/[^A-Z0-9]/g, "");
  const clean = fixMostlyNumericCode(rawClean);

  if (/^P24[A-Z0-9]{13,19}$/.test(clean) && /\d/.test(clean)) {
    return clean;
  }

  if (/^[A-Z0-9]{16}$/.test(clean) && /[A-Z]/.test(clean) && /\d/.test(clean)) {
    if (isFakeWordCode(clean)) return null;
    return clean;
  }

  if (/^\d{14,20}$/.test(clean)) {
    // Номер банковской карты (16 цифр подряд без дефисов) отсекаем по алгоритму Луна,
    // но сгруппированный код квитанции вида XXXX-XXXX-XXXX-XXXX не отбрасываем
    if (
      !hadGroupSeparators &&
      !allowGroupedDigits &&
      clean.length >= 15 &&
      luhnValid(clean)
    ) {
      return null;
    }
    return clean;
  }

  return null;
}

// Пары символов, которые OCR путает между собой (используется и в боте для перебора кандидатов)
export const CONFUSABLE = {
  "8": ["B"], B: ["8"],
  "0": ["O", "D"], O: ["0"], D: ["0"],
  "1": ["I"], I: ["1"],
  "5": ["S"], S: ["5"],
  "2": ["Z"], Z: ["2"],
};

// Запасной разбор: 4 группы по 4 символа, разделители любые (OCR теряет/портит дефисы, вставляет пробелы)
function looseGroupedCode(text) {
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    if (!/(?:квитанц|kвитанц|kвитанц|№|\bn[eo°º]\b|\bn\s*[º°]|receipt|чек)/i.test(line)) continue;
    const up = translitCyrToLat(line.replace(/[–—−]/g, "-"));
    const m = up.match(
      /([A-Z0-9]{4})[^A-Z0-9\n]{0,3}([A-Z0-9]{4})[^A-Z0-9\n]{0,3}([A-Z0-9]{4})[^A-Z0-9\n]{0,3}([A-Z0-9]{4})(?![A-Z0-9])/
    );
    if (m) {
      const code = normalizeCodeCandidate(m.slice(1, 5).join("-"), { allowGroupedDigits: true });
      if (code) return code;
    }
  }
  return null;
}

export function extractReceiptCode(text) {
  const cleaned = text
    .replace(/Nº|N\s*[º°]/gi, "№")
    .replace(/[–—−]/g, "-")
    .replace(/\s+/g, " ");

  const p24Match = cleaned.match(
    /(?:^|[^A-Z0-9])(P24[A-Z0-9]{13,19})(?:[^A-Z0-9]|$)/i
  );
  if (p24Match?.[1]) {
    const code = normalizeCodeCandidate(p24Match[1]);
    if (code) return code;
  }

  // 1. Поиск после слова "Квитанція №" / "Чек №" (в т.ч. если кириллица частично искажена OCR как Kвитанцiя / №)
  const labeledMatches = [
    ...cleaned.matchAll(
      /(?:квитанц\S*|kвитанц\S*|чек|receipt|код\*?|№|no\.?)\s*[:#№-]?\s*([A-ZА-ЯІЇЄ0-9]{4}(?:[\s-]+[A-ZА-ЯІЇЄ0-9]{4}){2,3}|\d{14,20})/gi
    ),
  ];
  for (const m of labeledMatches) {
    const code = normalizeCodeCandidate(m[1], { allowGroupedDigits: true });
    if (code) return code;
  }

  // 2. Явный формат 4x4 с дефисами (например, А-Банк: 2526-4187-8151-0420)
  const hyphenated4x4 = [
    ...cleaned.matchAll(
      /(?:^|[^A-ZА-ЯІЇЄ0-9])([A-ZА-ЯІЇЄ0-9]{4}\s*-\s*[A-ZА-ЯІЇЄ0-9]{4}\s*-\s*[A-ZА-ЯІЇЄ0-9]{4}\s*-\s*[A-ZА-ЯІЇЄ0-9]{4})(?:[^A-ZА-ЯІЇЄ0-9]|$)/gi
    ),
  ];
  for (const m of hyphenated4x4) {
    const code = normalizeCodeCandidate(m[1], { allowGroupedDigits: true });
    if (code) return code;
  }

  // 3. Любой формат 4x4 с пробелами или дефисами (Monobank / А-Банк)
  const groupedMatches = [
    ...cleaned.matchAll(
      /(?:^|[^A-ZА-ЯІЇЄ0-9])([A-ZА-ЯІЇЄ0-9]{4}(?:[\s-]+[A-ZА-ЯІЇЄ0-9]{4}){3})(?:[^A-ZА-ЯІЇЄ0-9]|$)/gi
    ),
  ];
  for (const m of groupedMatches) {
    const code = normalizeCodeCandidate(m[1], { allowGroupedDigits: true });
    if (code) return code;
  }

  // 4. Сплошные 14-20 цифр вне строк с картами/счетами
  const lines = text.split(/\r?\n/);
  const filteredLines = lines.filter((line, idx) => {
    const prev = lines[idx - 1] || "";
    const combined = `${prev} ${line}`;
    return !/(?:платіжний\s*інструмент|платежный\s*инструмент|інструмент|карт|рахунок|отримувач|одержувач|відправник)/i.test(
      combined
    );
  });

  const digits = filteredLines.join(" ").match(/(?:^|\D)(\d{14,20})(?:\D|$)/);
  if (digits?.[1]) {
    const c = normalizeCodeCandidate(digits[1]);
    if (c) return c;
  }

  // 5. Запасной разбор с "кривыми" разделителями
  return looseGroupedCode(text);
}

function parseNumberAmount(raw) {
  if (!raw) return null;
  const num = Number.parseFloat(
    raw.replace(/[\s\u00A0]/g, "").replace(",", ".")
  );
  if (!Number.isNaN(num) && num > 0 && num < 10_000_000) {
    return num;
  }
  return null;
}

function stripPromoFooter(text) {
  const lines = text.split(/\r?\n/);
  const cutIndex = lines.findIndex((line) =>
    /(?:операційний\s*директор|отримайте\s*картку|рахунок\s*кешбеку|кешбек|підпис\s*платника|служб[аи]\s*підтримки)/i.test(
      line
    )
  );
  if (cutIndex !== -1) {
    return lines.slice(0, cutIndex).join("\n");
  }
  return text;
}

export function extractAmount(text) {
  const mainText = stripPromoFooter(text);

  const labeledMatches = [
    ...mainText.matchAll(
      /(?:сума(?!\s*літерами)(?:\s*(?:операції|переказу|платежу))?(?:\s*\([^)]*\))?|оплата|переказ|amount|total)\s*[:=-]?\s*[\r\n]*\s*(\d[\d\s\u00A0]*(?:[.,]\d{1,2})?)/gi
    ),
  ];
  for (const m of labeledMatches) {
    const val = parseNumberAmount(m[1]);
    if (val !== null) return val;
  }

  const lines = mainText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const hasSumHeader = lines.some((l) => /^сума\s*\(?грн\)?$/i.test(l));
  if (hasSumHeader) {
    for (const l of lines) {
      if (/^\d[\d\s\u00A0]*[.,]\d{2}$/.test(l)) {
        const val = parseNumberAmount(l);
        if (val !== null && val > 0) return val;
      }
    }
  }

  const currencyMatches = [
    ...mainText.matchAll(/(\d[\d\s\u00A0]*(?:[.,]\d{1,2})?)\s*(?:грн|uah|₴)/gi),
  ];
  for (const m of currencyMatches) {
    const val = parseNumberAmount(m[1]);
    if (val !== null) return val;
  }

  return null;
}

export function detectBank(text, code = null) {
  const lower = text.toLowerCase();

  if (code && /^P24/i.test(code)) {
    return "privatbank";
  }

  const lines = text.split(/\r?\n/);
  const filteredLines = [];
  let inRecipientBlock = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    const prev = (lines[i - 1] || "").trim();

    if (/^(?:одержувач|отримувач|получатель|recipient)\b/i.test(line)) {
      inRecipientBlock = true;
      continue;
    }
    if (/^(?:деталі|сума|комісія|призначення|відправник|платник)/i.test(line)) {
      inRecipientBlock = false;
    }
    if (inRecipientBlock) {
      continue;
    }

    if (
      /(?:отримувач|одержувач|получател|банк\s*отримув|банк\s*одержув|рахунок\s*отримув|рахунок\s*одержув|код\s*отримув|код\s*одержув)/i.test(
        `${prev} ${line}`
      )
    ) {
      continue;
    }

    filteredLines.push(line);
  }

  const senderText = filteredLines.join("\n").toLowerCase();

  // 1. Власний Рахунок / АТ "ВСТ Банк" (проверяем до Monobank, т.к. получатели часто на Универсал Банк)
  if (
    senderText.includes("307123") ||
    senderText.includes("власний рахунок") ||
    senderText.includes("власнийрахунок") ||
    senderText.includes("вст банк") ||
    senderText.includes("встбанк") ||
    lower.includes("висоцька") ||
    lower.includes("курсантська")
  ) {
    return "vlasnyirakhunok";
  }

  // 2. Monobank / Универсал Банк (только по реквизитам отправителя)
  if (
    senderText.includes("322001") ||
    senderText.includes("monobank") ||
    senderText.includes("монобанк") ||
    senderText.includes("універсал банк") ||
    senderText.includes("універсалбанк") ||
    lower.includes("monodirect")
  ) {
    return "monobank";
  }

  // 3. ПриватБанк
  if (
    senderText.includes("305299") ||
    senderText.includes("приватбанк") ||
    senderText.includes("приват24") ||
    senderText.includes("privatbank") ||
    senderText.includes("privat24") ||
    senderText.includes("liqpay")
  ) {
    return "privatbank";
  }

  // 4. А-Банк
  if (
    senderText.includes("307770") ||
    senderText.includes("а-банк") ||
    senderText.includes("абанк") ||
    senderText.includes("a-bank") ||
    senderText.includes("а- банк") ||
    senderText.includes("акцент-банк") ||
    lower.includes("кандауров") ||
    lower.includes("a-bank.com.ua")
  ) {
    return "abank";
  }

  return "unknown";
}

export function parseReceipt(text) {
  const code = extractReceiptCode(text);
  const bank = detectBank(text, code);
  const amount = extractAmount(text);
  return { code, bank, amount };
}

export async function recognizeReceiptFromPhoto(rawBuffer, userTag = "") {
  const tPrep = Date.now();
  const imgBuf = await prepareForOcrSpace(rawBuffer);
  let prepMs = Date.now() - tPrep;

  const tOcr = Date.now();
  const ocrErrors = [];
  let text = "";
  let parsed = { code: null, bank: "unknown", amount: null };
  let usedE1 = false;
  let usedHighRes = false;
  let usedCrop = false;
  let okCalls = 0;
  const ocrDown = () => okCalls === 0 && ocrErrors.length >= 2; // E2 и E1 оба упали — сервис недоступен, не долбим дальше

  try {
    text = await recognizeViaOcrSpace(imgBuf, "2", 12000, userTag);
    okCalls++;
    parsed = parseReceipt(text);
  } catch (err) {
    ocrErrors.push(`E2: ${err.message}`);
    logger.warn(userTag, `OCR E2 помилка: ${err.message}`);
  }

  if (!parsed.code || parsed.bank === "unknown") {
    usedE1 = true;
    try {
      const textE1 = await recognizeViaOcrSpace(imgBuf, "1", 12000, userTag);
      okCalls++;
      const parsedE1 = parseReceipt(textE1);
      const parsedBoth = parseReceipt(`${text}\n${textE1}`);

      const mergedCode = parsed.code || parsedE1.code || parsedBoth.code;
      const mergedBank =
        parsed.bank !== "unknown"
          ? parsed.bank
          : parsedE1.bank !== "unknown"
          ? parsedE1.bank
          : detectBank(`${text}\n${textE1}`, mergedCode);

      parsed = {
        code: mergedCode,
        bank: mergedBank,
        amount: parsed.amount ?? parsedE1.amount ?? parsedBoth.amount,
      };
      text = `${text}\n--- E1 ---\n${textE1}`;
    } catch (err) {
      ocrErrors.push(`E1: ${err.message}`);
      logger.warn(userTag, `OCR E1 помилка: ${err.message}`);
    }
  }

  // Если код всё ещё не найден (например, мелкий шрифт в модальном окне А-Банка на скриншоте iPhone) —
  // запускаем High-Res проход (1800px + контраст/резкость)
  if (!parsed.code && !ocrDown()) {
    usedHighRes = true;
    try {
      const tHrPrep = Date.now();
      const hrBuf = await prepareHighContrast(rawBuffer);
      prepMs += Date.now() - tHrPrep;

      const textHr = await recognizeViaOcrSpace(hrBuf, "2", 12000, userTag);
      okCalls++;
      const parsedHr = parseReceipt(textHr);
      const parsedAll = parseReceipt(`${text}\n${textHr}`);

      const mergedCode = parsedHr.code || parsedAll.code;
      const mergedBank =
        parsed.bank !== "unknown"
          ? parsed.bank
          : parsedHr.bank !== "unknown"
          ? parsedHr.bank
          : detectBank(`${text}\n${textHr}`, mergedCode);

      parsed = {
        code: mergedCode,
        bank: mergedBank,
        amount: parsed.amount ?? parsedHr.amount ?? parsedAll.amount,
      };
      text = `${text}\n--- HR-E2 ---\n${textHr}`;
    } catch (err) {
      ocrErrors.push(`HR-E2: ${err.message}`);
      logger.warn(userTag, `OCR HighRes E2 помилка: ${err.message}`);
    }
  }

  // Последний шанс: увеличенный кроп верхней части (мелкий шрифт на скриншоте)
  if (!parsed.code && !ocrDown()) {
    try {
      const tCrop = Date.now();
      const cropBuf = await prepareCodeCrop(rawBuffer);
      prepMs += Date.now() - tCrop;

      const textCrop = await recognizeViaOcrSpace(cropBuf, "2", 12000, userTag);
      okCalls++;
      const parsedCrop = parseReceipt(textCrop);
      const parsedAll = parseReceipt(`${text}\n${textCrop}`);
      const mergedCode = parsedCrop.code || parsedAll.code;

      parsed = {
        code: mergedCode,
        bank: parsed.bank !== "unknown" ? parsed.bank : parsedCrop.bank !== "unknown" ? parsedCrop.bank : detectBank(`${text}\n${textCrop}`, mergedCode),
        amount: parsed.amount ?? parsedCrop.amount ?? parsedAll.amount,
      };
      text = `${text}\n--- CROP-E2 ---\n${textCrop}`;
      usedCrop = true;
    } catch (err) {
      ocrErrors.push(`CROP-E2: ${err.message}`);
      logger.warn(userTag, `OCR Crop E2 помилка: ${err.message}`);
    }
  }

  const ocrMs = Date.now() - tOcr;

  if (!parsed.code) {
    logger.warn(
      userTag,
      "Код не знайдено після OCR",
      `rawText=${JSON.stringify(text.slice(0, 600))}`
    );
  }

  const source = usedCrop
    ? "ocr.space (E2+E1+HR+CROP)"
    : usedHighRes
    ? "ocr.space (E2+E1+HR)"
    : usedE1
    ? "ocr.space (E2+E1)"
    : "ocr.space (E2)";

  return {
    ...parsed,
    source,
    errors: ocrErrors,
    // true — OCR.space не ответил ни разу (503/сеть): это не вина скриншота
    unavailable: !parsed.code && okCalls === 0 && ocrErrors.length > 0,
    timings: { prepMs, ocrMs },
  };
}

export async function recognizeReceiptFromPhotoHighRes(
  rawBuffer,
  prevCode,
  userTag = ""
) {
  const tPrep = Date.now();
  const imgBuf = await prepareHighContrast(rawBuffer);
  const prepMs = Date.now() - tPrep;

  const tOcr = Date.now();
  const ocrErrors = [];
  let parsed = { code: null, bank: "unknown", amount: null };

  try {
    const text = await recognizeViaOcrSpace(imgBuf, "1", 10000, userTag);
    parsed = parseReceipt(text);
  } catch (err) {
    ocrErrors.push(`HR-E1: ${err.message}`);
    logger.warn(userTag, `OCR HighRes E1 помилка: ${err.message}`);
  }

  return {
    ...parsed,
    source: "ocr.space (HighRes retry)",
    errors: ocrErrors,
    timings: { prepMs, ocrMs: Date.now() - tOcr },
  };
}

export async function recognizeReceiptFromPdf(pdfBuffer) {
  const t0 = Date.now();
  const data = await pdfParse(pdfBuffer);
  const text = data.text || "";
  const parsed = parseReceipt(text);
  return {
    ...parsed,
    source: "pdf-text",
    errors: [],
    timings: { prepMs: 0, ocrMs: Date.now() - t0 },
  };
}