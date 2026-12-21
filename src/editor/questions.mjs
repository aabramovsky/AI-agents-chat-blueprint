// Only normalized data crosses the UI boundary. Native IDs and answer callbacks stay in memory.
export function questionsFor(provider, input) {
  if (!Array.isArray(input) || !input.length || input.length > 24) return null;
  const fields = [];
  const keys = new Set();
  const valid = (value, max) => typeof value === 'string' && value.trim() && value.length <= max;
  for (const q of input) {
    const codex = provider === 'codex', form = provider === 'opencode';
    const prompt = form ? q?.description : q?.question;
    const key = form ? q?.key : codex ? q?.id : prompt;
    const header = (form ? q?.title : q?.header) ?? '';
    const options = q?.options ?? [];
    if (!valid(prompt, 4000) || !valid(key, 4000) || keys.has(key) ||
        typeof header !== 'string' || header.length > 300 ||
        !Array.isArray(options) || options.length > 40 ||
        options.some(o => !valid(o?.label, 500) || (o.description != null && typeof o.description !== 'string')
          || (form && o.value !== o.label)) ||
        new Set(options.map(o => o.label)).size !== options.length ||
        (form && (key !== 'q' + fields.length || !['string','multiselect'].includes(q.type)))) return null;
    const other = codex ? !options.length || q.isOther === true : !form || q.custom === true;
    if (!options.length && !other) return null;
    keys.add(key);
    fields.push({
      header, prompt, multiple: form ? q.type === 'multiselect' : !codex && q.multiSelect === true,
      other,
      secret: codex && q.isSecret === true,
      options: options.map(({label, description}) => ({label, description: description ?? ''})),
    });
  }
  return JSON.stringify(fields).length <= 32000 ? fields : null;
}

// Clients send option positions, never a replacement label or permission decision.
// null means skip the whole prompt. undefined means an invalid or incomplete submission.
export function questionAnswers(fields, data) {
  if (data?.skip === true && data.answers === undefined) return null;
  if (data?.skip || !Array.isArray(data?.answers) || data.answers.length !== fields.length) return;
  const result = [];
  for (const [i, field] of fields.entries()) {
    const { choices = [], text = '' } = data.answers[i] ?? {};
    if (!Array.isArray(choices) || choices.length > field.options.length ||
        new Set(choices).size !== choices.length || choices.some(n => !Number.isInteger(n) || !field.options[n]) ||
        typeof text !== 'string' || text.length > 4000 || (text && (!field.other || !text.trim()))) return;
    const values = choices.map(n => field.options[n].label);
    if (text) values.push(text);
    if (!values.length || (!field.multiple && values.length !== 1)) return;
    result.push(values);
  }
  return result;
}
