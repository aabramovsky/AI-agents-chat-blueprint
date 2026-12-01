import path from "node:path";
import { stat, realpath } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { classifyLink } from "./ui/links.js";

const invalid = (message) => Object.assign(new Error(message), { code: "invalid" });
export function fileTarget(target, { cwd, platform = process.platform } = {}) {
  const link = classifyLink(target, { explicit: true });
  if (link?.kind !== "file") throw invalid("Нужна ссылка на файл или папку.");
  const windows = platform === "win32", paths = windows ? path.win32 : path.posix;
  let value = target, location = null;
  const suffix = value.match(/(?::(\d+)(?::(\d+))?|#L(\d+)(?:C(\d+))?(?:-L?\d+(?:C\d+)?)?)$/);
  if (suffix) {
    value = value.slice(0, -suffix[0].length);
    location = { line: Number(suffix[1] || suffix[3]), column: Number(suffix[2] || suffix[4]) || null };
  }
  if (/^file:\/\//i.test(value)) {
    try {
      const url = new URL(value);
      if (url.search || url.hash) throw new Error("query/fragment");
      value = fileURLToPath(url, { windows });
    } catch { throw invalid("Некорректная файловая ссылка."); }
  }
  if (/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(value)) throw invalid("В пути есть невидимые управляющие символы.");
  if (windows) {
    if (/^\/[a-z]:[\\/]/i.test(value)) value = value.slice(1);
    value = value.replaceAll("/", "\\");
    if (/^\\\\[?.]\\/.test(value) || /[<>"|*?\u0000-\u001f]/.test(value) || /:/.test(value.replace(/^[a-z]:/i, "")))
      throw invalid("Неподдерживаемый путь Windows.");
    if (/^[a-z]:[^\\]/i.test(value) || (/^\\/.test(value) && !/^\\\\[^\\]+\\[^\\]+/.test(value)))
      throw invalid("Укажите полный путь с буквой диска или относительный путь.");
  } else if (/^[a-z]:[\\/]|^\\\\/i.test(value)) throw invalid("Этот путь предназначен для Windows.");
  const relative = !paths.isAbsolute(value);
  if (relative && (!cwd || !paths.isAbsolute(cwd))) throw invalid("Для относительной ссылки нужна рабочая папка агента.");
  return { path: paths.resolve(relative ? cwd : value, relative ? value : ""), base: relative ? cwd : null, location };
}

export async function resolveLink(target, context = {}, filesystem = { stat, realpath }) {
  const link = classifyLink(target, { explicit: true });
  if (!link) throw invalid("Поддерживаются веб-ссылки HTTP/HTTPS и ссылки на файлы.");
  if (link.kind === "web") return link;
  const result = { kind: "file", target, ...fileTarget(target, context), exists: false, physicalPath: null, entryType: null };
  result.networkHost = result.path.startsWith("\\\\") ? result.path.split("\\")[2] : null;
  if (result.networkHost && context.checkNetwork !== true)
    return { ...result, exists: null, requiresNetworkCheck: true };
  try {
    const info = await filesystem.stat(result.path);
    if (!info.isFile() && !info.isDirectory()) throw invalid("Путь не указывает на обычный файл или папку.");
    result.physicalPath = await filesystem.realpath(result.path);
    result.exists = true;
    result.entryType = info.isDirectory() ? "directory" : "file";
  } catch (error) {
    if (!["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes(error.code)) throw error;
    result.error = ["EACCES", "EPERM"].includes(error.code) ? "Нет доступа к этому пути." : "Файл или папка не найдены.";
  }
  return result;
}

export function linkContext(snapshot, { chatId, agentId } = {}) {
  const chat = snapshot.chats.find(c => c.id === chatId);
  const project = snapshot.projects.find(p => p.id === chat?.projectId);
  const agent = chat?.agents.find(a => a.id === agentId);
  return { cwd: agent?.session?.cwd || project?.paths?.[0] };
}
