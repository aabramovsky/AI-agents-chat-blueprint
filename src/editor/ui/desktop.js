// Send the user action to the foreground native window, not the background host.
export function pickFolderInDesktop(path = "", { bridge = window.chrome.webview, timeoutMs = 0 } = {}) {
  const id = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    let timer;
    const finish = (error, value) => {
      clearTimeout(timer);
      bridge.removeEventListener("message", receive);
      error ? reject(new Error(error)) : resolve({ path: value ?? null });
    };
    const receive = ({ data }) => {
      if (data?.type === "folder-result" && data.id === id)
        finish(data.ok ? null : data.error || "Не удалось открыть выбор папки.", data.path);
    };
    // A person may keep the dialog open as long as needed. Tests can bound the wait.
    if (timeoutMs > 0) timer = setTimeout(() => finish("Окно не ответило на выбор папки."), timeoutMs);
    bridge.addEventListener("message", receive);
    try { bridge.postMessage({ type: "pick-folder", id, path }); }
    catch (error) { finish(error.message); }
  });
}

export function revealInDesktop(path, { bridge = window.chrome.webview, timeoutMs = 12000 } = {}) {
  const id = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    const finish = (error) => {
      clearTimeout(timer);
      bridge.removeEventListener("message", receive);
      error ? reject(new Error(error)) : resolve();
    };
    const receive = ({ data }) => {
      if (data?.type === "reveal-result" && data.id === id)
        finish(data.ok ? null : data.error || "Не удалось открыть Проводник.");
    };
    const timer = setTimeout(() => finish("Проводник не подтвердил открытие папки."), timeoutMs);
    bridge.addEventListener("message", receive);
    try { bridge.postMessage({ type: "reveal-file", id, path }); }
    catch (error) { finish(error.message); }
  });
}
function attachmentRequest(type, objects, { bridge = window.chrome.webview, timeoutMs = 15000, path } = {}) {
  const id = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    const finish = (error, data) => {
      clearTimeout(timer); bridge.removeEventListener("message", receive);
      error ? reject(new Error(error)) : resolve(data);
    };
    const receive = ({ data }) => {
      if (data?.type === "attachment-result" && data.id === id) finish(data.ok ? null : data.error || "Не удалось получить вложение", data.data);
    };
    const timer = setTimeout(() => finish("Окно не ответило на запрос вложения"), timeoutMs);
    bridge.addEventListener("message", receive);
    try {
      if (objects) bridge.postMessageWithAdditionalObjects({ type, id }, objects);
      else bridge.postMessage({ type, id, ...(path ? { path } : {}) });
    } catch (error) { finish(error.message); }
  });
}
export const readClipboardInDesktop = options => attachmentRequest("clipboard", null, options);
export const filePathsInDesktop = (files, options) => attachmentRequest("file-paths", files, options);
export const releaseClipboardInDesktop = (path, keep = false) => attachmentRequest(keep ? "clipboard-keep" : "clipboard-release", null, { path });
