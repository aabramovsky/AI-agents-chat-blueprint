import { t } from "./i18n.js";

// One player per window. The server sends live cues to only one window.
export function createSounds({ el, button, api, filePaths, toast }) {
  const defaults = new Map(), loading = new Map(), live = new Map();
  let context, preview, lastWarning, windowKey = "";
  const headers = () => ({ "X-Attachment-Key": windowKey });
  let channel, reportState, seq = 0;
  function clearReport() {
    clearTimeout(reportState?.timer);
    reportState?.request?.abort();
    reportState = null;
  }
  async function sendReport(state, delay = 300) {
    const request = state.request = new AbortController();
    const deadline = setTimeout(() => request.abort(), 5000);
    try {
      await api("/api/settings/sounds/ready", "POST", { channel, ready: state.ready, seq: ++seq },
        { headers: headers(), signal: request.signal });
    } catch (error) {
      if (state !== reportState || error.code === "forbidden" || error.code === "unauthorized") return;
      state.timer = setTimeout(() => {
        if (state === reportState) sendReport(state, Math.min(15000, delay * 2));
      }, delay);
    } finally {
      clearTimeout(deadline);
      state.request = null;
    }
  }
  function report() {
    const ready = context.state === "running";
    if (!channel || reportState?.ready === ready) return;
    clearReport();
    reportState = { ready };
    sendReport(reportState);
  }
  function audio() {
    if (!context) {
      context = new AudioContext();
      context.onstatechange = report;
      const unlock = () => {
        if (context.state === "suspended") context.resume().catch(() => {});
      };
      window.addEventListener("pointerdown", unlock);
      window.addEventListener("keydown", unlock);
    }
    return context;
  }
  function listen(id) {
    clearReport();
    channel = id;
    if (!id) return;
    reportState = { ready: false }; // Each new stream starts unconfirmed.
    try { audio(); report(); }
    catch { /* No audio device. Keep chat and settings available. */ }
  }

  async function decodeDefault(kind) {
    const response = await fetch("/sounds/" + kind + ".wav", { signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error(t("settings.sounds.invalid"));
    return audio().decodeAudioData(await response.arrayBuffer());
  }

  function standard(kind) {
    if (!defaults.has(kind)) defaults.set(kind, decodeDefault(kind).catch(error => {
      defaults.delete(kind);
      throw error;
    }));
    return defaults.get(kind);
  }

  async function readClip(path, signal) {
    const response = await fetch("/api/settings/sounds/audio", {
      method: "POST", headers: { ...headers(), "Content-Type": "application/json" },
      body: JSON.stringify({ path }), signal,
    });
    if (!response.ok) throw new Error(t("settings.sounds.invalid"));
    const type = { wav: "audio/wav", mp3: "audio/mpeg", ogg: "audio/ogg" }[path.slice(-3).toLowerCase()];
    return new Blob([await response.arrayBuffer()], { type });
  }

  async function sharedClip(path, signal) {
    signal?.throwIfAborted();
    let entry = loading.get(path);
    if (!entry) {
      const controller = new AbortController();
      const deadline = setTimeout(() => controller.abort(), 5000);
      entry = { controller, users: 0, result: readClip(path, controller.signal).finally(() => {
        clearTimeout(deadline);
        if (loading.get(path) === entry) loading.delete(path);
      }) };
      loading.set(path, entry);
    }
    entry.users++;
    const release = () => {
      if (--entry.users || loading.get(path) !== entry) return;
      loading.delete(path);
      entry.controller.abort();
    };
    signal?.addEventListener("abort", release, { once: true });
    try { return await entry.result; }
    finally {
      signal?.removeEventListener("abort", release);
      if (!signal?.aborted) release();
    }
  }

  // Never expand an entire user-supplied compressed recording to PCM.
  async function custom(path, signal) {
    const blob = await sharedClip(path, signal);
    signal?.throwIfAborted();
    const media = new Audio();
    const url = URL.createObjectURL(blob);
    const dispose = () => {
      media.pause();
      media.removeAttribute("src");
      media.load();
      URL.revokeObjectURL(url);
    };
    let timer;
    try {
      await new Promise((resolve, reject) => {
        timer = setTimeout(reject, 5000);
        media.onloadeddata = resolve;
        media.onerror = reject;
        signal?.addEventListener("abort", reject, { once: true });
        media.src = url + "#t=0,5";
      });
      return { media, dispose };
    } catch (error) {
      dispose();
      throw error;
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", media.onerror);
      media.onloadeddata = media.onerror = null;
    }
  }

  function waitForBeat(cue, ms) {
    return new Promise(resolve => {
      const timer = setTimeout(resolve, ms);
      cue.source = { waiting: true, stop() { clearTimeout(timer); resolve(); } };
    });
  }

  async function playClip(ctx, path, cue) {
    const { media, dispose } = await custom(path, cue?.controller.signal);
    let node, timer, handle;
    try {
      if (cue) {
        // If both events use the very same clip, separate their attacks.
        // Let a short first note finish, cap its lead, then leave a brief gap.
        const other = [...live.values()].find(item => item !== cue && item.path === path && item.source?.media);
        if (other) {
          const first = other.source;
          const lead = Math.min(500, first.media.duration * 1000) - (performance.now() - first.start);
          if (lead > 0) await waitForBeat(cue, lead);
          if (cue.controller.signal.aborted) return;
          if (other.source === first) first.stop();
          await waitForBeat(cue, 100);
        }
        if (cue.controller.signal.aborted) return;
      }
      if (ctx.state !== "running") throw new Error(t("ui.sounds.blocked"));
      node = ctx.createMediaElementSource(media);
      const gain = ctx.createGain();
      node.connect(gain).connect(ctx.destination);
      // Bound output on the audio clock even if UI timers are throttled.
      const fade = seconds => {
        const now = ctx.currentTime;
        gain.gain.setValueAtTime(1, now + Math.max(0, seconds - .04));
        gain.gain.linearRampToValueAtTime(0, now + seconds);
      };
      fade(5);
      await new Promise((resolve, reject) => {
        handle = { stop: resolve, media, start: performance.now() };
        if (cue) cue.source = handle;
        else { preview?.stop(); preview = handle; }
        media.onended = resolve;
        media.onerror = media.onpause = reject;
        // A stuck start is a playback failure. The clip limit, in contrast,
        // is normal completion and must not trigger the fallback sound.
        timer = setTimeout(reject, 5000);
        media.play().then(() => {
          if (media.onended !== resolve) return;
          clearTimeout(timer);
          media.onpause = resolve;
          const remaining = Math.max(0, 5 - media.currentTime);
          if (!remaining) return resolve();
          gain.gain.cancelScheduledValues(ctx.currentTime);
          fade(remaining);
          timer = setTimeout(resolve, remaining * 1000);
        }).catch(reject);
      });
    } finally {
      clearTimeout(timer);
      if (cue) cue.source = null;
      if (preview === handle) preview = null;
      media.onended = media.onpause = media.onerror = null;
      node?.disconnect();
      dispose();
    }
  }

  async function play(kind, path, cue) {
    const ctx = audio();
    if (ctx.state === "suspended") {
      // Do not leave a pending sound to play on a much later user gesture.
      await Promise.race([ctx.resume(), new Promise(resolve => setTimeout(resolve, 800))]);
      if (ctx.state !== "running") throw new Error(t("ui.sounds.blocked"));
    }
    if (path) {
      try { return await playClip(ctx, path, cue); }
      catch {
        if (!cue) throw new Error(t("settings.sounds.invalid"));
        if (cue.controller.signal.aborted) return;
        if (lastWarning !== path) toast(t("ui.sounds.fallback"), true);
        lastWarning = path;
      }
    }
    const buffer = await standard(kind);
    if (cue?.controller.signal.aborted) return;
    if (ctx.state !== "running") throw new Error(t("ui.sounds.blocked"));
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    const gain = ctx.createGain();
    source.connect(gain).connect(ctx.destination);
    const duration = Math.min(5, buffer.duration), now = ctx.currentTime;
    gain.gain.setValueAtTime(1, now + Math.max(0, duration - .04));
    gain.gain.linearRampToValueAtTime(0, now + duration);
    if (!cue) {
      preview?.stop();
      preview = source;
      source.onended = () => { if (source === preview) preview = null; };
    }
    source.start(now, 0, duration);
    if (cue) {
      cue.source = source;
      await new Promise(resolve => { source.onended = resolve; });
      cue.source = null;
    }
  }

  async function notify({ kind, path }) {
    if (kind !== "attention" && kind !== "finished") return;
    const current = live.get(kind);
    if (current?.path === path) return;
    if (current) cancel(kind, current);
    // While the second beat waits, a repeat of the first belongs to the
    // same pair, even after the first player has released its media.
    for (const other of live.values()) if (other.path === path && other.source?.waiting) return;
    const cue = { path, controller: new AbortController() };
    live.set(kind, cue);
    try { await play(kind, path, cue); }
    catch {
      if (cue.controller.signal.aborted) return;
      if (lastWarning !== "play") toast(t("ui.sounds.blocked"), true);
      lastWarning = "play";
    } finally { if (live.get(kind) === cue) live.delete(kind); }
  }

  function cancel(kind, cue) {
    live.delete(kind);
    cue.controller.abort();
    cue.source?.stop();
  }

  function reconcile(settings) {
    for (const [kind, cue] of live) {
      const choice = settings[kind];
      if (choice.enabled && choice.path === cue.path) continue;
      cancel(kind, cue);
    }
  }

  function edit(settings) {
    const section = el("section", { class: "appearance-section sound-settings" },
      el("h3", {}, t("ui.sounds.title")), el("p", { class: "help" }, t("ui.sounds.scope")));
    const rows = [];
    function add(kind, label, description) {
      const initial = settings?.[kind] ?? { enabled: true, path: "" };
      const enabled = el("input", { type: "checkbox", checked: initial.enabled });
      const path = el("input", { type: "text", value: initial.path, maxlength: 4096, spellcheck: "false",
        placeholder: t("ui.sounds.default"), "aria-label": t("ui.sounds.path", { label }) });
      const warning = el("div", { class: "sound-warning", role: "alert" });
      const pick = el("input", { type: "file", accept: ".wav,.mp3,.ogg", hidden: "" });
      const browse = window.__agentsChatAttachments && window.chrome?.webview?.postMessageWithAdditionalObjects
        ? button(t("ui.sounds.browse"), () => pick.click(), "small") : null;
      pick.onchange = async () => {
        const file = pick.files?.[0];
        if (!file) return;
        pick.value = "";
        try {
          const result = await filePaths([file]);
          if (!result.paths?.[0]) throw new Error();
          path.value = result.paths[0];
          path.dispatchEvent(new Event("input", { bubbles: true }));
        } catch { warning.textContent = t("ui.sounds.manual"); }
      };
      path.oninput = () => { warning.textContent = ""; };
      const listen = button(t("ui.sounds.listen"), async () => {
        warning.textContent = "";
        listen.disabled = true;
        try { await play(kind, path.value.trim()); }
        catch (error) { warning.textContent = error.message; }
        finally { listen.disabled = false; }
      }, "small");
      const reset = button(t("ui.sounds.restore"), () => {
        path.value = "";
        path.dispatchEvent(new Event("input", { bubbles: true }));
      }, "small quiet");
      section.append(el("div", { class: "sound-row", "data-sound": kind },
        el("label", {}, enabled, label), el("p", { class: "help" }, description),
        el("div", { class: "sound-controls" }, path, browse, listen, reset), pick, warning));
      rows.push({ kind, enabled, path, initial });
    }
    add("finished", t("ui.sounds.finished"), t("ui.sounds.finishedHint"));
    add("attention", t("ui.sounds.attention"), t("ui.sounds.attentionHint"));
    section.append(el("p", { class: "help" }, t("ui.sounds.formats")));

    async function save() {
      const changes = {};
      for (const row of rows) {
        const { kind, path, enabled, initial } = row;
        const value = path.value.trim();
        const fields = {};
        if (initial.enabled !== enabled.checked || row.retry?.enabled !== undefined) fields.enabled = enabled.checked;
        if (initial.path !== value || row.retry?.path !== undefined) fields.path = value;
        if (!Object.keys(fields).length) continue;
        if (fields.path) {
          try { (await custom(value)).dispose(); }
          catch { throw Object.assign(new Error(t("settings.sounds.invalid")), { field: path }); }
        }
        changes[kind] = fields;
      }
      if (!Object.keys(changes).length) return null;
      let result;
      try { result = await api("/api/settings/sounds", "PATCH", changes, { headers: headers() }); }
      catch (error) {
        // The new file may already be visible. Retrying or reverting those
        // fields must reach the server, even if the controls match the old draft.
        if (error.code === "storage-unavailable")
          for (const row of rows) row.retry = changes[row.kind];
        throw error;
      }
      // A different section may still fail to save. On retry compare against
      // this draft, never copy a neighbour's fields into our next PATCH.
      for (const row of rows) if (changes[row.kind]) {
        row.initial = { ...row.initial, ...changes[row.kind] };
        row.retry = null;
      }
      lastWarning = null;
      return result;
    }
    return { section, save };
  }
  return { notify, edit, listen, reconcile, setWindowKey(key) { windowKey = key || ""; } };
}
