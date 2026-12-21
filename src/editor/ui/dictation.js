import { currentLanguage, t } from "./i18n.js";

// Only the current phrase is provisional. Keep an exact range through unrelated
// edits. If the user edits that range, they own it, even if inference is late.
export function voiceDraft(input, edited = () => {}) {
  let range, selection, writing = false, locked = 0;
  function beforeInput(event) {
    if (!range || writing) return;
    selection = { start: input.selectionStart, end: input.selectionEnd, type: event.inputType };
  }
  function changed(event) {
    const edit = selection;
    selection = null;
    if (writing || !range || (!edit && input.value === range.value)) return;
    const { value, from, to, phrase } = range, next = input.value;
    const delta = next.length - value.length;
    let { start, end } = edit ?? {};
    if (edit && edit.type === event?.inputType && /^(insert|delete)/.test(edit.type)) {
      if (start === end && delta < 0) {
        if (edit.type.endsWith('Backward')) start += delta;
        else if (edit.type.endsWith('Forward')) end -= delta;
      }
      if (start < 0 || end > value.length || end + delta < start ||
          !next.startsWith(value.slice(0, start)) || !next.endsWith(value.slice(end))) {
        start = 0; end = value.length;
      }
    } else {
      // No reliable beforeinput (e.g. undo). Cover all possible positions of
      // the edit when adjacent words are identical, never guess which survived.
      const n = Math.min(value.length, next.length);
      let prefix = 0, suffix = 0;
      while (prefix < n && value[prefix] === next[prefix]) prefix++;
      while (suffix < n && value.at(-1 - suffix) === next.at(-1 - suffix)) suffix++;
      start = Math.min(prefix, n - suffix);
      end = Math.max(value.length - suffix, prefix + value.length - n);
    }
    if (start >= to) range.value = next;
    else if (end <= from) {
      range = { ...range, value: next, from: from + delta, to: to + delta };
    } else {
      locked = phrase;
      edited(phrase, range.samples);
      range = null;
    }
  }
  function apply(phrase, text, final, samples) {
    changed();
    if (phrase <= locked) return;
    if (range?.phrase !== phrase) range = null;
    const value = input.value;
    const from = range?.from ?? input.selectionStart, to = range?.to ?? from;
    if (text || (range && final)) {
      const before = value.slice(0, from), after = value.slice(to);
      if (text && before && !/[\s([{«]$/.test(before) && !/^[.,!?:;]/.test(text)) text = ' ' + text;
      if (text && after && !/^[\s.,!?:;)\]}»]/.test(after)) text += ' ';
      const follow = input.selectionStart === to && input.selectionEnd === to;
      if (text !== value.slice(from, to)) {
        writing = true;
        try {
          input.setRangeText(text, from, to, 'preserve');
          if (follow) {
            input.setSelectionRange(from + text.length, from + text.length);
            if (!after) input.scrollTop = input.scrollHeight;
          }
          input.dispatchEvent(new Event('input', { bubbles: true }));
        } finally { writing = false; }
      }
      range = { value: input.value, from, to: from + text.length, phrase, samples };
    }
    if (final) range = null;
  }
  return { beforeInput, changed, apply, reset() { range = selection = null; } };
}

// Quiet periods do not run Whisper. A rolling lead-in preserves soft initial
// consonants. Finish on a pause or bound continuous speech to a short window.
export function phraseAudio(offer) {
  const buffer = new Int16Array(15 * 16000);
  let length = 0, voice = false, loud = 0, silence = 0, last = 0, phrase = 1;
  function reset() {
    length = loud = silence = last = 0;
    voice = false;
  }
  function finish() {
    if (voice) offer(phrase++, buffer.slice(0, length), true);
    reset();
  }
  function add(samples) {
    let energy = 0;
    for (const sample of samples) energy += sample * sample;
    const level = Math.sqrt(energy / samples.length) / 32768;
    if (length + samples.length > buffer.length) finish();
    buffer.set(samples, length);
    length += samples.length;
    // Ignore isolated clicks without discarding real speech during typing.
    // Keep the lead-in until three consecutive 40 ms blocks confirm activity.
    if (level > 0.006) {
      if (++loud >= 3) voice = true;
      silence = 0;
    } else {
      loud = 0;
      silence += samples.length;
    }
    if (!voice) {
      if (!loud && length > 3200) { buffer.copyWithin(0, length - 3200, length); length = 3200; }
    } else if (silence >= (length > 160000 ? 2560 : 9600) || length >= 224000) finish();
    else if (length - last >= 12800 && silence < 3200) {
      last = length;
      offer(phrase, buffer.slice(0, length), false);
    }
    return level;
  }
  function edited(id, spoken) {
    if (phrase !== id) return;
    // Continue with the sound received since the visible preview. Keep
    // recording even when the user edits in the middle of a long sentence.
    buffer.copyWithin(0, spoken, length);
    length -= spoken;
    phrase++;
    voice = length > silence;
    if (!length) loud = 0;
    last = silence = 0;
  }
  function discard() {
    // Even a quiet lead-in belongs to the previous draft.
    reset();
    phrase++;
  }
  return { add, finish, edited, discard };
}

export function createDictation({ el, icon, button, field, api, toast }) {
  let current = null, windowKey = '';
  const headers = () => ({ 'X-Attachment-Key': windowKey });
  const command = (action, id, signal) => api('/api/dictation', 'POST', { action, id }, { headers: headers(), signal });
  function paint() {
    const control = document.querySelector('.dictate-button');
    if (!control) return;
    const mic = current, stopping = mic?.stopping;
    const label = t(stopping ? 'ui.dictation.finishing' : mic ? 'ui.dictation.stop' : 'ui.dictation.start');
    control.title = label;
    control.setAttribute('aria-label', label);
    control.setAttribute('aria-pressed', String(!!mic && !stopping));
    control.disabled = !!stopping || (!mic && control.dataset.available !== 'true');
    const box = control.parentElement;
    const meter = box.querySelector('meter');
    meter.hidden = !mic?.capture || !!stopping;
    if (mic) mic.meter = meter;
    box.querySelector('[role=status]').textContent = !mic ? '' : stopping ? label :
      !mic.capture ? t('ui.dictation.opening') : !mic.id ? t('ui.dictation.loading') : t('ui.dictation.listening');
    const send = box.parentElement.querySelector('.send-button');
    send.disabled = !!stopping || send.dataset.available !== 'true';
    send.title = t(stopping ? 'ui.dictation.finishing' : mic ? 'ui.dictation.sendVisible' : 'ui.composer.sendTitle');
  }
  function release(mic) {
    clearTimeout(mic.flush);
    mic.stream?.getTracks().forEach(track => track.stop());
    mic.node?.port.close();
    mic.source?.disconnect();
    mic.node?.disconnect();
    if (mic.context) void mic.context.close().catch(() => {});
    mic.context = mic.node = mic.source = mic.stream = null;
  }
  function leave(mic, message) {
    if (current !== mic) return;
    current = null;
    mic.input.removeEventListener('beforeinput', mic.draft.beforeInput);
    mic.input.removeEventListener('input', mic.draft.changed);
    release(mic);
    mic.abort.abort();
    mic.jobs.length = 0;
    if (mic.id) command('finish', mic.id).catch(() => {});
    paint();
    if (message) toast(message, true);
  }
  async function drain(mic) {
    if (current !== mic || mic.busy || !mic.id || mic.sending) return;
    mic.busy = true;
    try {
      while (mic.jobs.length && current === mic && !mic.sending) {
        const { phrase, data, final } = mic.jobs.shift();
        // A phrase only grows. Stop may finalize exactly the preview we
        // just recognized, including when Stop arrived during its request.
        if (mic.last?.phrase !== phrase || mic.last.samples !== data.length) {
          const { signal } = mic.abort;
          let reply;
          try {
            reply = await api('/api/dictation/pcm', 'POST', data, {
              signal,
              headers: { ...headers(), 'X-Dictation-Id': mic.id, 'Content-Type': 'application/octet-stream' },
            });
          } catch (error) {
            if (signal.aborted) continue;
            throw error;
          }
          if (signal.aborted) continue;
          mic.last = { phrase, samples: data.length, text: reply.text.trim() };
        }
        if (current !== mic) return;
        if (!mic.input.isConnected || mic.input.readOnly || mic.input.disabled) return leave(mic);
        mic.draft.apply(phrase, mic.last.text, final, data.length);
      }
      if (mic.done && !mic.sending) leave(mic);
    } catch (error) { leave(mic, error.message); }
    finally { mic.busy = false; }
  }
  // Sending takes exactly the text on screen. Keep capturing the next phrase
  // while the normal send path decides whether to clear or retain the draft.
  function beginSend(input) {
    const mic = current;
    if (!mic || mic.input !== input) return;
    mic.sending = true;
    mic.draft.reset();
    mic.audio.discard();
    mic.jobs.length = 0;
    mic.last = null;
    if (mic.id) {
      mic.abort.abort();
      mic.abort = new AbortController();
    }
    if (mic.capture && mic.node) {
      // Discard blocks already in transit and the worklet's partial block.
      mic.cuts++;
      mic.node.port.postMessage('cut');
    }
    return () => {
      mic.sending = false;
      void drain(mic);
    };
  }
  function flush(mic) {
    if (current !== mic || mic.done) return;
    release(mic);
    mic.audio.finish();
    mic.done = true;
    if (!mic.busy && !mic.jobs.length) leave(mic);
    else void drain(mic);
  }
  function stop() {
    const mic = current;
    if (!mic || mic.stopping) return;
    mic.stopping = true;
    mic.stream?.getTracks().forEach(track => track.stop());
    paint();
    if (!mic.capture) return leave(mic);
    mic.node.port.postMessage('flush');
    mic.flush = setTimeout(() => flush(mic), 150);
  }
  async function start(key, input) {
    if (current) return stop();
    if (!windowKey || !navigator.mediaDevices?.getUserMedia || !window.AudioWorkletNode)
      return toast(t('ui.dictation.unavailable'), true);
    const mic = current = { key, input, jobs: [], cuts: 0, abort: new AbortController() };
    mic.audio = phraseAudio((phrase, data, final) => {
      // Keep complete phrases in order, but never queue obsolete previews.
      if (mic.jobs.at(-1)?.phrase === phrase) mic.jobs.pop();
      mic.jobs.push({ phrase, data, final });
      // Stop at a phrase boundary, with all accepted speech still queued.
      // Even a cold start without an id will drain as soon as warm() returns.
      if (final && mic.jobs.length >= 8) {
        mic.stopping = mic.done = true;
        release(mic);
        paint();
        toast(t('ui.dictation.backlog'));
      }
      void drain(mic);
    });
    mic.draft = voiceDraft(input, (phrase, samples) => {
      mic.audio.edited(phrase, samples);
      mic.jobs = mic.jobs.filter(job => job.phrase !== phrase);
    });
    input.addEventListener('beforeinput', mic.draft.beforeInput);
    input.addEventListener('input', mic.draft.changed);
    input.focus({ preventScroll: true });
    paint();
    try {
      // Request only on a direct button gesture. Never reopen on reconnect.
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (current !== mic) { stream.getTracks().forEach(track => track.stop()); return; }
      mic.stream = stream;
      stream.getAudioTracks()[0].onended = () => {
        if (current === mic && !mic.stopping) { stop(); toast(t('ui.dictation.disconnected'), true); }
      };
      const ctx = mic.context = new AudioContext({ sampleRate: 16000 });
      await Promise.all([ctx.resume(), ctx.audioWorklet.addModule('/microphone.js')]);
      if (current !== mic) return;
      mic.source = ctx.createMediaStreamSource(stream);
      mic.node = new AudioWorkletNode(ctx, 'editor-microphone', { numberOfOutputs: 0,
        channelCount: 1, channelCountMode: 'explicit' });
      mic.node.onprocessorerror = () => leave(mic, t('ui.dictation.disconnected'));
      mic.node.port.onmessage = ({ data }) => {
        if (current !== mic || mic.done) return;
        if (data === 'cut') { mic.cuts--; return; }
        if (!data) return flush(mic);
        if (mic.cuts) return;
        mic.meter.value = Math.min(1, Math.sqrt(mic.audio.add(data) * 4));
      };
      mic.source.connect(mic.node);
      mic.capture = true;
      paint();
      const { id, generation } = await command('start', undefined, mic.abort.signal);
      if (current !== mic) return;
      mic.id = id;
      mic.generation = generation;
      if (mic.observed > generation) return unloaded(id);
      paint();
      void drain(mic);
    } catch (error) { leave(mic, mic.capture ? error.message : t('ui.dictation.microphone')); }
  }
  function control(key, input, enabled) {
    return el('div', { class: 'dictation' },
      el('span', { role: 'status' }),
      el('meter', { hidden: true, min: 0, max: 1, 'aria-label': t('ui.dictation.level') }),
      el('button', { type: 'button', class: 'dictate-button', 'data-available': enabled,
        onmousedown: event => event.preventDefault(), onclick: () => start(key, input()) }, icon('microphone')));
  }
  function mounted(key) {
    if (current && (key !== current.key || !current.input.isConnected || current.input.disabled ||
        (current.input.readOnly && !current.sending))) {
      leave(current);
    }
    paint();
  }
  function edit(minutes = 120, expanded = false) {
    const choices = [[15, 'ui.dictation.quarter'], [60, 'ui.dictation.hour'],
      [120, 'ui.dictation.twoHours'], [0, 'ui.dictation.never']];
    const select = el('select', {},
      choices.map(([value, label]) => el('option', { value, selected: value === minutes }, t(label))));
    const unload = button(t('ui.dictation.unload'), async () => {
      unload.disabled = true;
      try {
        if (current) leave(current);
        await command('unload');
        toast(t('ui.dictation.unloaded'));
      } catch (error) { toast(error.message, true); }
      finally { unload.disabled = false; }
    }, 'small quiet');
    const options = el('div', { class: 'speech-options' });
    const details = el('details', { class: 'speech-model' },
      el('summary', {}, t('ui.dictation.model')), options);
    let loading = false, initial, controls;
    details.ontoggle = async () => {
      if (!details.open || loading || controls) return;
      loading = true;
      options.replaceChildren(el('span', { role: 'status' }, t('ui.dictation.reading')));
      try {
        initial = await api('/api/settings/speech', 'GET', undefined, { headers: headers() });
        const locale = currentLanguage();
        const names = new Intl.DisplayNames(locale, { type: 'language' });
        const label = code => {
          const name = names.of(code) || code;
          return name[0].toLocaleUpperCase(locale) + name.slice(1) + ' (' + code + ')';
        };
        const pinned = ['auto', 'ru', 'en'];
        const rest = initial.languages.filter(code => !pinned.includes(code)).map(code => [code, label(code)]);
        rest.sort((a, b) => a[1].localeCompare(b[1], locale));
        if (!initial.languages.includes(initial.language)) rest.unshift([initial.language, initial.language]);
        const choose = (key, items) => el('select', { name: key }, items.map(([code, name]) =>
          el('option', { value: code, selected: code === initial[key] }, name)));
        const language = choose('language', [['auto', t('ui.dictation.autoLanguage')],
          ['ru', label('ru')], ['en', label('en')], ...rest]);
        const device = choose('device', [['auto', t('ui.dictation.autoDevice')], ['gpu', t('ui.dictation.gpu')],
          ['cpu', t('ui.dictation.cpu')]]);
        const threads = el('input', { name: 'threads', type: 'number', min: 1, max: 64, value: initial.threads });
        const glossary = el('textarea', { name: 'glossary', rows: 3, maxlength: 2000, value: initial.glossary });
        controls = { language, device, threads, glossary };
        options.replaceChildren(field(t('ui.dictation.language'), language, t('ui.dictation.languageHint')),
          field(t('ui.dictation.device'), device),
          el('details', {}, el('summary', {}, t('ui.dictation.advanced')),
            field(t('ui.dictation.threads'), threads), field(t('ui.dictation.glossary'), glossary)),
          el('p', { class: 'help' }, t('ui.dictation.scope')));
      } catch (error) {
        options.replaceChildren(el('p', { class: 'help', role: 'alert' }, error.message));
      } finally { loading = false; }
    };
    details.open = expanded;
    const section = el('section', { class: 'appearance-section' }, !expanded && el('h3', {}, t('ui.dictation.title')),
      details, field(t('ui.dictation.retention'), select), unload, el('p', { class: 'help' }, t('ui.dictation.help')));
    return { section, async save() {
      if (controls) {
        const patch = {};
        for (const [key, input] of Object.entries(controls)) {
          const value = key === 'threads' ? input.valueAsNumber : input.value;
          if (key === 'threads' && (!Number.isInteger(value) || !input.validity.valid)) {
            input.closest('details').open = details.open = true;
            throw Object.assign(new Error(t('ui.dictation.badThreads')), { field: input });
          }
          if (initial[key] !== value) patch[key] = value;
        }
        if (Object.keys(patch).length) {
          await api('/api/settings/speech', 'PATCH', patch, { headers: headers() });
          Object.assign(initial, patch);
        }
      }
      const value = Number(select.value);
      if (value === minutes) return;
      await api('/api/settings/dictation', 'PATCH', { minutes: value }, { headers: headers() });
      minutes = value;
      return value;
    }};
  }
  function cancel() { if (current) leave(current); }
  function unloaded(id) {
    if (!current || (id && current.id !== id)) return;
    cancel();
    toast(t('ui.dictation.unloaded'));
  }
  // History replay can hide an unload event. Start and the initial SSE
  // snapshot may arrive in either order, so expire only older recordings.
  function observeGeneration(generation) {
    if (!current) return;
    current.observed = Math.max(current.observed ?? 0, generation);
    if (current.observed > current.generation) unloaded(current.id);
  }
  window.addEventListener('pagehide', cancel);
  document.addEventListener('visibilitychange', () => { if (document.hidden) stop(); });
  return { control, mounted, cancel, unloaded, observeGeneration, edit, setWindowKey(value) { windowKey = value; },
    active: () => !!current, finishing: () => !!current?.stopping, beginSend };
}
