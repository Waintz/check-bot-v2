const BANK_LABELS = {
  monobank: "Monobank",
  privatbank: "ПриватБанк",
  abank: "А-Банк",
  vostok: "Власний Рахунок (Банк Восток)",
  vlasnyirakhunok: "Власний Рахунок (Банк Восток)",
  pumb: "ПУМБ",
  sensbank: "Sense Bank",
  unknown: "Не визначено",
};

function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function formatMoney(val, currency = "UAH") {
  if (val === null || val === undefined || Number.isNaN(Number(val))) {
    return "—";
  }
  const num = Number(val);
  const formatted = num.toLocaleString("uk-UA", {
    minimumFractionDigits: num % 1 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  });
  return `${formatted} ${esc(currency)}`;
}

export function formatKyivDate(rawDate) {
  if (!rawDate) return null;
  const parsed = new Date(rawDate);
  if (Number.isNaN(parsed.getTime())) {
    return esc(rawDate);
  }

  return parsed.toLocaleString("uk-UA", {
    timeZone: "Europe/Kyiv",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function formatInitialProgressMessage(type = "photo") {
  const label = type === "pdf" ? "PDF-квитанцію" : "квитанцію";
  return `⏳ <b>Отримав ${label}, розпізнаю реквізити...</b>`;
}

export function formatCheckingMessage(ocrResult) {
  const bankLabel = BANK_LABELS[ocrResult.bank] || ocrResult.bank;
  return [
    "⏳ <b>Перевіряю квитанцію на check.gov.ua...</b>",
    "",
    `🧾 <b>Код:</b> <code>${esc(ocrResult.code)}</code>`,
    `🏦 <b>Банк:</b> ${esc(bankLabel)}`,
    `💰 <b>Сума (з чеку):</b> ${formatMoney(ocrResult.amount)}`,
  ].join("\n");
}

export function formatNoCodeMessage(ocrResult, totalMs) {
  return [
    "⚠️ <b>Не вдалося розпізнати код квитанції</b>",
    "",
    "Спробуйте надіслати чіткіший скріншот або PDF-квитанцію.",
    `⏱ <i>Час обробки: ${totalMs} мс (${esc(ocrResult.source)})</i>`,
  ].join("\n");
}

/**
 * pdfStatus: "none" | "downloading" | "downloaded" | "failed"
 */
export function formatFinalResult({ ocr, gov, totalMs, pdfStatus = "none" }) {
  const resolvedBankId = gov.bank || ocr.bank;
  const bankLabel = BANK_LABELS[resolvedBankId] || resolvedBankId;
  const govJson = gov.json || {};
  const govAmount =
    govJson.amount !== null && govJson.amount !== undefined ? Number(govJson.amount) : null;
  const code = gov.code || ocr.code;

  let amountMismatchWarning = "";
  if (
    ocr.amount !== null &&
    govAmount !== null &&
    govAmount > 0 &&
    Math.abs(ocr.amount - govAmount) > 0.01
  ) {
    amountMismatchWarning = `\n🚨 <b>Увага! Сума на скріншоті (${formatMoney(
      ocr.amount
    )}) не збігається з реєстром (${formatMoney(govAmount, govJson.currency)})!</b>`;
  }

  if (gov.found) {
    const lines = [
      "✅ <b>Квитанцію підтверджено!</b>",
      "",
      `🧾 <b>Код:</b> <code>${esc(code)}</code>`,
      `🏦 <b>Банк:</b> ${esc(bankLabel)}`,
      `💰 <b>Сума (чек):</b> ${formatMoney(ocr.amount)}`,
    ];

    if (govAmount !== null && govAmount > 0) {
      lines.push(`🏛 <b>Сума (check.gov.ua):</b> ${formatMoney(govAmount, govJson.currency)}`);
    }

    const formattedDate = formatKyivDate(govJson.date);
    if (formattedDate) {
      lines.push(`📅 <b>Дата операції (Київ):</b> ${esc(formattedDate)}`);
    }

    if (govJson.payerName) {
      lines.push(`👤 <b>Відправник:</b> ${esc(govJson.payerName)}`);
    }
    if (govJson.recipientName) {
      lines.push(`👥 <b>Одержувач:</b> ${esc(govJson.recipientName)}`);
    }
    if (govJson.senderCard) {
      lines.push(`💳 <b>Картка відправника:</b> ${esc(govJson.senderCard)}`);
    }
    if (govJson.recipientCard) {
      lines.push(`💳 <b>Картка отримувача:</b> ${esc(govJson.recipientCard)}`);
    }
    if (govJson.purpose) {
      lines.push(`📝 <b>Призначення:</b> ${esc(govJson.purpose)}`);
    }
    if (govJson.link) {
      lines.push(`🔗 <a href="${esc(govJson.link)}">Оригінал квитанції</a>`);
    }

    if (amountMismatchWarning) {
      lines.push(amountMismatchWarning);
    }

    if (pdfStatus === "downloading") {
      lines.push("", "⏳ <i>Скачую оригінал PDF з ПриватБанку…</i>");
    } else if (pdfStatus === "downloaded") {
      lines.push("", "✅ <i>PDF-квитанцію успішно завантажено (файл зверху)</i>");
    } else if (pdfStatus === "failed") {
      lines.push(
        "",
        "⚠️ <i>Не вдалося завантажити PDF автоматично.</i>",
        `🔗 Перевірити або скачати вручну: <a href="https://privatbank.ua/check">privatbank.ua/check</a>`,
        `📋 Код для пошуку (натисніть, щоб скопіювати): <code>${esc(code)}</code>`
      );
    }

    lines.push(
      "",
      `⏱ <i>OCR: ${ocr.timings.ocrMs} мс | check.gov.ua: ${gov.durationMs} мс | Разом: ${totalMs} мс</i>`
    );

    return lines.join("\n");
  }

  return [
    "❌ <b>Квитанцію НЕ знайдено на check.gov.ua</b>",
    "",
    `🧾 <b>Код:</b> <code>${esc(code)}</code>`,
    `🏦 <b>Банк:</b> ${esc(bankLabel)}`,
    `💰 <b>Сума (з чеку):</b> ${formatMoney(ocr.amount)}`,
    `📝 <b>Причина:</b> ${esc(gov.message)}`,
    "",
    `⏱ <i>OCR: ${ocr.timings.ocrMs} мс | check.gov.ua: ${gov.durationMs} мс | Разом: ${totalMs} мс</i>`,
  ].join("\n");
}