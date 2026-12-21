import { questionAnswers } from '../questions.mjs';

// One Telegram message per field. Buttons contain only a request ID, field number and action.
// A plain reply must refer to the exact bot message. Never reinterpret a stale answer as an agent command.
export function telegramQuestions({ manager, api, tr, enqueue, discard, route, current }) {
  const forms = new Map();
  const messages = new Map();
  const key = (chat, message) => chat + '/' + message;

  function keyboard(form) {
    const {id,fields,index,choices} = form;
    const row = (text, action) => [{text,callback_data: 'qa:' + id + ':' + index + ':' + action}];
    return {inline_keyboard:[
      ...fields[index].options.map(({label},i) => row((choices.includes(i) ? '✓ ' : '') +
        (i+1) + '. ' + Array.from(label).slice(0,44).join(''),i)),
      row(index+1 < fields.length ? tr('bot.question.next') : tr('ui.question.submit'),'ok'),
      row(tr('ui.question.skip'),'skip'),
    ]};
  }

  function content({fields,id},index) {
    const field = fields[index];
    const title = tr('bot.question.number',{number:index+1,total:fields.length});
    const lines = ['❓ ' + title + ' · #' + id.slice(0,8), field.header, field.prompt,
      ...field.options.map((o,i) => (i+1) + '. ' + o.label + (o.description ? ' — ' + o.description : '')),
      field.multiple && tr('ui.question.multiple'), field.other && tr('bot.question.other')];
    return lines.filter(Boolean).join('\n');
  }

  function show(form, notice = null) {
    const {target,id,index} = form;
    enqueue(target, notice ?? content(form,index), {
      alone:true, category:'qa:'+id, extra:notice ? null : {reply_markup:keyboard(form)},
      onSent(receipt) {
        if (forms.get(id) !== form || !receipt?.messageId) return;
        form.receipt = receipt;
        if (!notice) messages.set(key(target.telegramChatId,receipt.messageId),form);
      },
      onRefused() {
        // Only restore() may requeue a dropped question, and only while it is still live.
        if (forms.get(id) === form) forms.delete(id);
      },
    });
  }

  function open(event) {
    const target = route(event);
    if (!target) return;
    const prior = forms.get(event.id);
    if (prior) {
      if (prior.target.telegramChatId === target.telegramChatId && prior.target.revision === target.revision &&
          (!prior.receipt || current(prior))) return;
      close(event.id);
    }
    const editorOnly = event.editorOnly || event.fields.some(q => q.secret);
    if (editorOnly || event.fields.some((_,i)=>content(event,i).length > 3800)) {
      const form = {id:event.id,target,chatId:event.chatId,agentId:event.agentId};
      forms.set(form.id,form);
      show(form,tr(editorOnly ? 'bot.question.editorOnly' : 'bot.question.long'));
      return;
    }
    const form = {...event,target,index:0,choices:[],answers:[]};
    forms.set(form.id,form);
    show(form);
  }

  function detach(form) {
    if (!form.receipt) return;
    messages.delete(key(form.target.telegramChatId,form.receipt.messageId));
    form.receipt = null;
  }

  function close(id) {
    const form = forms.get(id);
    if (!form) return;
    if (!form.receipt) discard(form.target,'qa:'+id);
    detach(form);
    forms.delete(id);
  }

  function match(message, messageId) {
    const form = messages.get(key(message.chat.id,messageId));
    return form && current(form) && (form.target.private ? message.chat.type === 'private'
      : form.receipt.threadId === message.message_thread_id) ? form : null;
  }

  async function advance(form, skip, text = '') {
    if (form.busy) return tr('errors.question.closed');
    const field = form.fields[form.index];
    const choices = text && !field.multiple ? [] : form.choices;
    if (!skip && !questionAnswers([field],{answers:[{choices,text}]}))
      return tr('errors.question.invalid');
    form.busy = true;
    const answers = [...form.answers,{choices,text}];
    if (!skip && answers.length < form.fields.length) {
      detach(form);
      form.index++;
      form.choices = [];
      form.answers = answers;
      form.busy = false;
      show(form);
      return tr('bot.question.saved');
    }
    try {
      await manager.answerQuestion(form.chatId, form.agentId, form.id, skip ? {skip:true} : {answers}, 'telegram');
      if (forms.get(form.id) === form) close(form.id);
      return skip ? tr('bot.question.dismissed') : tr('bot.question.sent');
    } catch (e) {
      form.busy = false;
      return tr(e?.code === 'invalid' ? 'errors.question.invalid' : 'errors.question.unconfirmed');
    }
  }

  // Coalesce rapid toggles into at most one edit in flight and one pending redraw.
  async function redraw(form,client) {
    const receipt = form.receipt;
    if (form.editing === receipt) { form.dirty = true; return; }
    form.editing = receipt;
    do {
      form.dirty = false;
      await client.call('editMessageReplyMarkup',{
        chat_id:form.target.telegramChatId, message_id:receipt.messageId, reply_markup:keyboard(form),
      }).catch(()=>{});
    } while (form.dirty && form.receipt === receipt && current(form));
    if (form.editing === receipt) form.editing = null;
  }

  // Keep just the delivery identity on the queue, never a form or its answers.
  async function finish(form, skip, text) {
    const {target,receipt,chatId,agentId}=form;
    const client=api();
    const expected={target,receipt,chatId,agentId};
    const result=await advance(form,skip,text);
    if (api() === client && current(expected))
      enqueue(target,result,{alone:true,expected});
  }

  async function callback(query, ownerId, staleButtons) {
    const client = api();
    if (!client || !query.id) return;
    // Telegram may expire a click independently of provider delivery.
    const acknowledge = text => client.call('answerCallbackQuery',
      {callback_query_id:query.id,...(text && {text})}).catch(()=>{});
    const message = query.message;
    if (!ownerId || query.from?.id !== ownerId || query.from.is_bot || !message?.chat || !message.date ||
        message.forward_origin || message.via_bot || typeof query.data !== 'string') return acknowledge();
    const form = match(message,message.message_id);
    const button = form && keyboard(form).inline_keyboard.flat().find(b => b.callback_data === query.data);
    const action = button && query.data.split(':')[3];
    let text = tr('errors.question.closed');
    if (action && staleButtons) text = tr('bot.question.stale');
    else if (action && !form.busy) {
      if (action === 'skip' || action === 'ok') {
        if (action === 'skip' || form.index + 1 === form.fields.length) {
          const ack = acknowledge();
          // Claim synchronously, before yielding to another click.
          await finish(form, action === 'skip');
          return ack;
        }
        text = await advance(form, false);
      } else {
        const i = Number(action);
        form.choices = form.choices.includes(i) ? form.choices.filter(n => n !== i) :
          form.fields[form.index].multiple ? [...form.choices,i] : [i];
        text = form.choices.length ? tr('bot.question.selected',{list:form.choices.map(n=>n+1).join(', ')})
          : tr('bot.question.empty');
        void redraw(form,client);
      }
    }
    await acknowledge(text);
  }

  function answerText(message, botId) {
    const reply = message.reply_to_message;
    if (!reply) return null;
    const form = match(message,reply.message_id);
    // Some replies omit the original keyboard. The short reference only rejects
    // stale replies. Only a live, matching message ID can ever accept an answer.
    const marked = botId && reply.from?.id === botId && /^❓ [^\n]{1,80} · #[0-9a-f]{8}\n/.test(reply.text);
    if (!form && !marked && !reply.reply_markup?.inline_keyboard?.some(row => row.some(b=>b.callback_data?.startsWith('qa:'))))
      return null;
    if (!form || message.forward_origin || message.via_bot || !message.text)
      return Promise.resolve(tr('errors.question.closed'));
    return finish(form,false,message.text);
  }

  function canSend(extra, threadId, expected, target) {
    if (expected && (!current(expected) || expected.target.telegramChatId !== target.telegramChatId ||
        (!expected.target.private && expected.receipt.threadId !== threadId))) return false;
    const data = extra?.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data;
    if (!data?.startsWith('qa:')) return true;
    const [,id,index] = data.split(':');
    const form = forms.get(id);
    return form && String(form.index) === index && current({...form,receipt:{threadId}});
  }

  function restore(chatId) {
    for (const pending of manager.pendingQuestionNotices?.() ?? []) {
      if (!chatId || pending.chatId === chatId) open(pending);
    }
  }

  function clear(match = () => true) {
    for (const [id,form] of forms) if (match(form)) close(id);
  }
  return { open, close, callback, answerText, canSend, clear, restore };
}
