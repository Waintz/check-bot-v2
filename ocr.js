import sharp from "sharp";
import pdfParse from "pdf-parse";
import { logger } from "./logger.js";

sharp.concurrency(1);

const DEFAULT_OCR_KEYS = [
  "K8302382923547488957",
  "K8119104104623888957"
];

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
  return str.toUpperCase().replace(/[АВЕІКМНОРСТХЗЧ]/g, (ch) => CYR_TO_LAT[ch] || ch);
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
    .resize({ width: 1200, withoutEnlargement: true })
    .jpeg({ quality: 85, mozjpeg: false })
    .toBuffer();
}

async function prepareHighContrast(inputBuffer) {
  return sharp(inputBuffer)
    .rotate()
    .resize({ width: 1450, withoutEnlargement: false })
    .grayscale()
    .normalize()
    .sharpen()
    .jpeg({ quality: 90, mozjpeg: false })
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
    form.append("file", new Blob([jpegBuffer], { type: "image/jpeg" }), "receipt.jpg");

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

async function recognizeViaOcrSpace(jpegBuffer, engine = "2", timeoutMs = 12000, userTag = "") {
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
          `OCR ключ #${keyIdx + 1} (ліміт/ключ: ${err.message}) -> перемикаю на ключ #${((keyIdx + 1) % OCR_KEYS.length) + 1}`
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
  if (/^(MONOBANK|UNIVERSAL|PRIVATBANK|ABANK|RECEIPT|KVYTANTSIIA)/i.test(clean)) {
    return true;
  }
  return false;
}

function normalizeCodeCandidate(raw) {
  if (!raw) return null;
  const clean = translitCyrToLat(raw).replace(/[^A-Z0-9]/g, "");

  if (/^P24[A-Z0-9]{13,19}$/.test(clean) && /\d/.test(clean)) {
    return clean;
  }

  if (/^[A-Z0-9]{16}$/.test(clean) && /[A-Z]/.test(clean) && /\d/.test(clean)) {
    if (isFakeWordCode(clean)) return null;
    return clean;
  }

  if (/^\d{14,20}$/.test(clean)) {
    if (clean.length >= 15 && luhnValid(clean)) return null;
    return clean;
  }

  return null;
}

export function extractReceiptCode(text) {
  const cleaned = text.replace(/N\s*[º°]/gi, "№").replace(/\s+/g, " ");

  const p24Match = cleaned.match(/(?:^|[^A-Z0-9])(P24[A-Z0-9]{13,19})(?:[^A-Z0-9]|$)/i);
  if (p24Match?.[1]) {
    const code = normalizeCodeCandidate(p24Match[1]);
    if (code) return code;
  }

  const labeledMatches = [
    ...cleaned.matchAll(
      /(?:квитанц\S*|чек|receipt|код\*?|№|no\.?)\s*[:#№-]?\s*([A-ZА-ЯІЇЄ0-9]{4}(?:[\s-]?[A-ZА-ЯІЇЄ0-9]{4}){2,3}|\d{14,20})/gi
    ),
  ];
  for (const m of labeledMatches) {
    const code = normalizeCodeCandidate(m[1]);
    if (code) return code;
  }

  const groupedMatches = [
    ...cleaned.matchAll(
      /(?:^|[^A-ZА-ЯІЇЄ0-9])([A-ZА-ЯІЇЄ0-9]{4}(?:[\s-]?[A-ZА-ЯІЇЄ0-9]{4}){3})(?:[^A-ZА-ЯІЇЄ0-9]|$)/gi
    ),
  ];
  for (const m of groupedMatches) {
    const code = normalizeCodeCandidate(m[1]);
    if (code) return code;
  }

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
    return normalizeCodeCandidate(digits[1]);
  }

  return null;
}

function parseNumberAmount(raw) {
  if (!raw) return null;
  const num = Number.parseFloat(raw.replace(/[\s\u00A0]/g, "").replace(",", "."));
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

  const lines = mainText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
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
      /(?:отримувач|одержувач|банк отримувача|банк одержувача|рахунок отримувача)/i.test(
        `${prev} ${line}`
      )
    ) {
      continue;
    }

    filteredLines.push(line);
  }

  const senderText = filteredLines.join("\n").toLowerCase();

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

  if (
    lower.includes("власний рахунок") ||
    lower.includes("власнийрахунок") ||
    lower.includes("вст банк") ||
    senderText.includes("307123")
  ) {
    return "vlasnyirakhunok";
  }

  if (
    senderText.includes("307770") ||
    senderText.includes("а-банк") ||
    senderText.includes("абанк") ||
    senderText.includes("a-bank") ||
    senderText.includes("а- банк")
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
  const prepMs = Date.now() - tPrep;

  const tOcr = Date.now();
  const ocrErrors = [];
  let text = "";
  let parsed = { code: null, bank: "unknown", amount: null };
  let usedE1 = false;

  try {
    text = await recognizeViaOcrSpace(imgBuf, "2", 12000, userTag);
    parsed = parseReceipt(text);
  } catch (err) {
    ocrErrors.push(`E2: ${err.message}`);
    logger.warn(userTag, `OCR E2 помилка: ${err.message}`);
  }

  if (!parsed.code || parsed.bank === "unknown") {
    usedE1 = true;
    try {
      const textE1 = await recognizeViaOcrSpace(imgBuf, "1", 12000, userTag);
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

  const ocrMs = Date.now() - tOcr;

  if (!parsed.code) {
    logger.warn(
      userTag,
      "Код не знайдено після OCR",
      `rawText=${JSON.stringify(text.slice(0, 600))}`
    );
  }

  return {
    ...parsed,
    source: usedE1 ? "ocr.space (E2+E1)" : "ocr.space (E2)",
    errors: ocrErrors,
    timings: { prepMs, ocrMs },
  };
}

export async function recognizeReceiptFromPhotoHighRes(rawBuffer, prevCode, userTag = "") {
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