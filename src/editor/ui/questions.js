import { questionAnswers } from '../questions.mjs';

// Hold live nodes across transcript refreshes. Nothing (including typed answers) goes into localStorage.
export function questionCards({ el, button, t, act }) {
  const cards = new Map();
  function prune(chats) {
    if (!cards.size) return;
    const stale = new Set(cards.keys());
    for (const chat of chats) for (const agent of chat.agents)
      for (const request of agent.questions ?? []) stale.delete(request.id);
    for (const id of stale) cards.delete(id);
  }

  function render(request, chatId, agentId) {
    const { id, fields } = request;
    if (cards.has(id)) {
      const card = cards.get(id);
      const heading = t('ui.question.waiting');
      if (card.getAttribute('aria-label') !== heading) {
        card.setAttribute('aria-label',heading);
        card.querySelector('.question-heading').textContent = heading;
        for (const hint of card.querySelectorAll('.question-multiple')) hint.textContent = t('ui.question.multiple');
        for (const input of card.querySelectorAll('.question-other')) {
          input.placeholder = t('ui.question.custom');
          input.setAttribute('aria-label',input.placeholder);
        }
        card.querySelector('.question-actions .primary').textContent = t('ui.question.submit');
        card.querySelector('.question-actions button:last-child').textContent = t('ui.question.skip');
        card.querySelector('.question-error').textContent = '';
      }
      return card;
    }
    const card = el('section', { class: 'question-card', 'aria-label': t('ui.question.waiting') },
      el('strong', { class: 'question-heading' }, t('ui.question.waiting')));
    const inputs = fields.map((field, index) => {
      const group = el('fieldset', {}, el('legend', {},
        field.header && el('small', {}, field.header), field.prompt));
      card.append(group);
      if (field.multiple) group.append(el('small', {class:'question-multiple'}, t('ui.question.multiple')));
      const choices = field.options.map(({label, description}) => {
        const input = el('input', { type: field.multiple ? 'checkbox' : 'radio', name: id + '-' + index });
        group.append(el('label', { class: 'question-choice' }, input,
          el('span', {}, label, description && el('small', {}, description))));
        return input;
      });
      let other;
      if (field.other) {
        const label = t('ui.question.custom');
        other = el('input', { type: field.secret ? 'password' : 'text', maxlength: 4000,
          'aria-label': label, placeholder: label, autocomplete: 'off', class: 'question-other' });
        group.append(other);
        if (!field.multiple) {
          other.oninput = () => { if (other.value) for (const input of choices) input.checked = false; };
          for (const input of choices) input.onchange = () => { if (input.checked) other.value = ''; };
        }
      }
      return { group, other, choices };
    });
    const warning = el('p', { role: 'alert', class: 'question-error' });
    let sending = false;
    async function submit(skip) {
      if (sending) return;
      const answers = inputs.map(({choices,other}) => ({
        choices: choices.flatMap((input,i) => input.checked ? [i] : []), text: other?.value.trim() ? other.value : '',
      }));
      const missing = skip ? -1 : answers.findIndex((answer,i) =>
        !questionAnswers([fields[i]], {answers:[answer]}));
      if (missing !== -1) {
        warning.textContent = t('errors.question.invalid');
        inputs[missing].group.querySelector('input')?.focus();
        return;
      }
      warning.textContent = '';
      sending = true;
      for (const control of card.querySelectorAll('button,fieldset')) control.disabled = true;
      let accepted = false;
      try {
        const result = await act('/api/chats/' + chatId + '/agents/' + agentId + '/question', skip ? {id,skip} : {id,answers});
        accepted = result?.ok === true;
      } finally {
        sending = accepted;
        if (!accepted) for (const control of card.querySelectorAll('button,fieldset')) control.disabled = false;
      }
    }
    card.append(warning, el('div', { class: 'question-actions' },
      button(t('ui.question.submit'), () => submit(false), 'primary small'),
      button(t('ui.question.skip'), () => submit(true), 'small')));
    cards.set(id,card);
    return card;
  }

  function restore(focus) {
    if (focus?.isConnected && focus.closest?.('.question-card') && document.activeElement !== focus)
      focus.focus({preventScroll:true});
  }
  return { prune, render, restore };
}
