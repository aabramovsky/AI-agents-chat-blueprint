import { t } from "./i18n.js";

/** The window's own errors carry a code: the label follows the current language; other text is shown as given. */
function nativeError(data, fallbackKey) {
  switch (data.code) {
    case "picker-busy": return t("native.error.pickerBusy");
    case "too-many-files": return t("native.error.tooManyFiles");
    case "text-too-large": return t("native.error.textTooLarge");
    case "image-unreadable": return t("native.error.imageUnreadable");
    case "image-too-large": return t("native.error.imageTooLarge");
    case "invalid-path": return t("native.error.invalidPath");
    case "not-found": return t("native.error.notFound");
    case "foreground-failed": return t("native.error.foreground");
    default: return data.error || t(fallbackKey);
  }
}

// Only the foreground native window can ask the user for a destination.
function picker(request, responseType, { bridge = window.chrome.webview, timeoutMs = 0 } = {}) {
  const id = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    let timer;
    const finish = (error, value) => {
      clearTimeout(timer);
      bridge.removeEventListener("message", receive);
      error ? reject(Object.assign(new Error(error), { code: value?.code })) : resolve(value);
    };
    const receive = ({ data }) => {
      if (data?.type === responseType && data.id === id)
        finish(data.ok ? null : nativeError(data, "ui.desktop.pickFailed"), data);
    };
    // A person may keep the dialog open as long as needed. Tests can bound the wait.
    if (timeoutMs > 0) timer = setTimeout(() => finish(t("ui.desktop.pickTimeout")), timeoutMs);
    bridge.addEventListener("message", receive);
    try { bridge.postMessage({ ...request, id }); }
    catch (error) { finish(error.message); }
  });
}

export async function pickFolderInDesktop(path = "", options) {
  const result = await picker({ type: "pick-folder", path }, "folder-result", options);
  return { path: result.path ?? null };
}

export async function saveMessageInDesktop(format, content, options) {
  const result = await picker({ type: "save-message", format, content }, "save-result", options);
  return result.saved === true;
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
        finish(data.ok ? null : nativeError(data, "ui.desktop.revealFailed"));
    };
    const timer = setTimeout(() => finish(t("ui.desktop.revealTimeout")), timeoutMs);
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
      if (data?.type === "attachment-result" && data.id === id) finish(data.ok ? null : nativeError(data, "ui.desktop.attachmentFailed"), data.data);
    };
    const timer = setTimeout(() => finish(t("ui.desktop.attachmentTimeout")), timeoutMs);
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
