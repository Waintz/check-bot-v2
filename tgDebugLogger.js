import { Bot, InputFile } from "grammy";
import { logger } from "./logger.js";

const DEBUG_BOT_TOKEN = (process.env.DEBUG_BOT_TOKEN || "").trim();
const DEBUG_CHAT_ID = (process.env.DEBUG_CHAT_ID || "").trim();

const enabled = Boolean(DEBUG_BOT_TOKEN && DEBUG_CHAT_ID);
const debugBot = enabled ? new Bot(DEBUG_BOT_TOKEN) : null;

let debugQueue = Promise.resolve();

function enqueueDebug(task) {
  if (!enabled || !debugBot) return;
  debugQueue = debugQueue
    .then(() => task())
    .catch((err) => {
      logger.warn("DEBUG_TG", `Не вдалося відправити дебаг-лог: ${err.message}`);
    });
}

function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function formatUserHeader(from, chat) {
  const id = from?.id ?? "unknown";
  const username = from?.username ? `@${from.username}` : "без юзернейму";
  const fullName = [from?.first_name, from?.last_name].filter(Boolean).join(" ") || "Без імені";
  const chatInfo =
    chat && chat.id !== from?.id ? ` | Чат: <code>${chat.id}</code> (${esc(chat.type)})` : "";
  return `👤 <b>${esc(fullName)}</b> (${esc(username)}) | ID: <code>${id}</code>${chatInfo}`;
}

/**
 * Формує детальний блок діагностики OCR, визначення банку, ітерацій check.gov.ua та помилок
 */
function buildDiagnosticsBlock(diagnostics) {
  if (!diagnostics) return "";
  const { ocr, gov, pdfError } = diagnostics;
  const lines = ["", "🛠 <b>ДІАГНОСТИКА ПЕРЕВІРКИ:</b>"];

  if (ocr) {
    const bankDetected =
      ocr.bank && ocr.bank !== "unknown"
        ? `✅ <code>${esc(ocr.bank)}</code>`
        : "❌ <code>unknown</code> (не визначено, ввімкнено перебір)";
    lines.push(`• <b>OCR двигун:</b> <code>${esc(ocr.source)}</code> (prep ${ocr.timings?.prepMs ?? 0} мс, ocr ${ocr.timings?.ocrMs ?? 0} мс)`);
    lines.push(`• <b>Банк по чеку (OCR):</b> ${bankDetected}`);
    lines.push(`• <b>Сума по чеку (OCR):</b> <code>${ocr.amount ?? "NONE"}</code>`);
  }

  if (gov?.debug) {
    const d = gov.debug;
    if (gov.found) {
      lines.push(
        `• <b>Підтверджено банк:</b> <code>${esc(gov.bank)}</code> (знайдено з <b>${d.foundOnStep}-ї</b> спроби із ${d.totalSteps})`
      );
    } else {
      lines.push(`• <b>Результат check.gov.ua:</b> не знайдено (перевірено банків: ${d.totalSteps})`);
    }

    if (d.reconnected) {
      lines.push(`• <b>Браузер:</b> виконано реконект сторінки check.gov.ua`);
    }

    if (Array.isArray(d.attempts) && d.attempts.length > 0) {
      lines.push("• <b>Ітерації по банках:</b>");
      for (const att of d.attempts) {
        const icon = att.ok ? "✅" : "❌";
        lines.push(
          `   ${att.step}. ${icon} <code>${esc(att.bank)}</code> — ${esc(att.reason)} (${att.ms} мс)`
        );
      }
    }
  }

  // Збираємо всі помилки з OCR, check.gov.ua та завантаження PDF
  const allErrors = [
    ...(ocr?.errors || []).map((e) => `OCR: ${e}`),
    ...(gov?.debug?.errors || []).map((e) => `API: ${e}`),
    ...(pdfError ? [`PDF ПриватБанк: ${pdfError}`] : []),
  ];

  if (allErrors.length > 0) {
    lines.push("• <b>Помилки / відмови під час обробки:</b>");
    for (const err of allErrors) {
      lines.push(`   ⚠️ <code>${esc(err)}</code>`);
    }
  } else {
    lines.push("• <b>Помилки:</b> немає ✅");
  }

  return lines.join("\n");
}

export function logIncomingToDebugBot({
  from,
  chat,
  kind,
  text = "",
  buffer = null,
  filename = "",
}) {
  if (!enabled) return;

  enqueueDebug(async () => {
    const header = [
      "📥 <b>ВХІДНЕ ПОВІДОМЛЕННЯ</b>",
      formatUserHeader(from, chat),
      `📌 <b>Тип:</b> <code>${esc(kind)}</code>`,
    ];

    if (text) {
      header.push(`💬 <b>Текст / підпис:</b>\n<pre>${esc(text.slice(0, 800))}</pre>`);
    }

    const caption = header.join("\n");

    if (buffer && kind === "photo") {
      await debugBot.api.sendPhoto(DEBUG_CHAT_ID, new InputFile(buffer, filename || "input.jpg"), {
        caption: caption.slice(0, 1024),
        parse_mode: "HTML",
      });
      return;
    }

    if (buffer && (kind === "pdf" || kind === "document")) {
      await debugBot.api.sendDocument(
        DEBUG_CHAT_ID,
        new InputFile(buffer, filename || "document.bin"),
        {
          caption: caption.slice(0, 1024),
          parse_mode: "HTML",
        }
      );
      return;
    }

    await debugBot.api.sendMessage(DEBUG_CHAT_ID, caption.slice(0, 4096), {
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
    });
  });
}

/**
 * Логування фінальної відповіді юзеру + діагностика ітерацій/помилок в 1 повідомленні
 */
export function logOutgoingToDebugBot({
  from,
  chat,
  replyHtml,
  pdfBuffer = null,
  pdfFilename = "",
  diagnostics = null,
}) {
  if (!enabled) return;

  enqueueDebug(async () => {
    const diagBlock = buildDiagnosticsBlock(diagnostics);
    const fullBody = [
      "📤 <b>ВІДПОВІДЬ БОТА КОРИСТУВАЧУ</b>",
      formatUserHeader(from, chat),
      "────────────────────",
      replyHtml,
      diagBlock,
    ]
      .filter(Boolean)
      .join("\n");

    if (pdfBuffer) {
      // Якщо загальний текст влазить у caption (до 1024 символів) — шлемо 1 повідомленням з файлом зверху
      if (fullBody.length <= 1024) {
        await debugBot.api.sendDocument(
          DEBUG_CHAT_ID,
          new InputFile(pdfBuffer, pdfFilename || "receipt.pdf"),
          {
            caption: fullBody,
            parse_mode: "HTML",
          }
        );
      } else {
        // Якщо діагностика довга і перевищує ліміт caption Telegram (1024 симв.) —
        // файл + відповідь юзеру зверху, а детальна діагностика реплаєм до цього ж файлу
        const shortCaption = [
          "📤 <b>ВІДПОВІДЬ БОТА КОРИСТУВАЧУ</b>",
          formatUserHeader(from, chat),
          "────────────────────",
          replyHtml,
        ]
          .join("\n")
          .slice(0, 1024);

        const sentDoc = await debugBot.api.sendDocument(
          DEBUG_CHAT_ID,
          new InputFile(pdfBuffer, pdfFilename || "receipt.pdf"),
          {
            caption: shortCaption,
            parse_mode: "HTML",
          }
        );

        if (diagBlock) {
          await debugBot.api.sendMessage(DEBUG_CHAT_ID, diagBlock.trim().slice(0, 4096), {
            parse_mode: "HTML",
            reply_parameters: { message_id: sentDoc.message_id },
          });
        }
      }
      return;
    }

    await debugBot.api.sendMessage(DEBUG_CHAT_ID, fullBody.slice(0, 4096), {
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
    });
  });
}

export function logErrorToDebugBot({ from, chat, stage, error }) {
  if (!enabled) return;

  enqueueDebug(async () => {
    const msg = [
      "🚨 <b>ПОМИЛКА В БОТІ</b>",
      formatUserHeader(from, chat),
      `⚙️ <b>Етап:</b> <code>${esc(stage)}</code>`,
      `<pre>${esc(String(error?.stack || error?.message || error).slice(0, 3000))}</pre>`,
    ].join("\n");

    await debugBot.api.sendMessage(DEBUG_CHAT_ID, msg.slice(0, 4096), {
      parse_mode: "HTML",
    });
  });
}