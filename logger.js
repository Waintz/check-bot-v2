import fs from "node:fs";
import path from "node:path";

const logsDir = path.resolve("logs");
if (!fs.existsSync(logsDir)) {
  fs.mkdirSync(logsDir, { recursive: true });
}

const logFile = path.join(logsDir, "bot.log");
const VERBOSE_LOGS = process.env.VERBOSE_LOGS === "true";

function timestamp() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(
    now.getHours()
  )}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
}

function write(level, userTag, message, extra = "") {
  if (level === "INFO" && !VERBOSE_LOGS) return;

  const line = `${timestamp()} [${level}]${userTag ? ` [${userTag}]` : ""} ${message}${
    extra ? ` | ${extra}` : ""
  }`;
  if (level === "ERROR") {
    console.error(line);
  } else {
    console.log(line);
  }
  fs.appendFile(logFile, line + "\n", () => {});
}

export const logger = {
  info: (userTag, msg, extra) => write("INFO", userTag, msg, extra),
  warn: (userTag, msg, extra) => write("WARN", userTag, msg, extra),
  error: (userTag, msg, extra) => write("ERROR", userTag, msg, extra),
};