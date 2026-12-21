// Stand-in for `claude -p` with JSON lines in both directions. It speaks the part of the protocol the
// driver relies on, as recorded from Claude Code 2.1.332, and calls no model. Words in the input steer it:
//   use-tool  a Write tool call (asks for permission in manual mode)     slow  the turn lasts about a second
//   late      input arriving during the turn is taken only after it      fail  the turn ends with an error
// Launch arguments are appended to the file named by STANDIN_LOG.
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
const option = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
if (args.includes('--version')) { console.log('9.9.9 (Stand-in)'); process.exit(0); }
if (process.env.STANDIN_LOG) appendFileSync(process.env.STANDIN_LOG, `${JSON.stringify({ args, effortEnv: process.env.CLAUDE_CODE_EFFORT_LEVEL ?? process.env.claude_code_effort_level, neighbor: process.env.STANDIN_NEIGHBOR })}\n`);
const resume = option('--resume');
if (resume === '00000000-0000-4000-8000-00000000dead') {
  // As the real tool does: the error on stderr, an error result, no answer to `initialize`, exit code 1.
  console.error(`No conversation found with session ID: ${resume}`);
  console.log(JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, result: `No conversation found with session ID: ${resume}` }));
  await new Promise(resolve => setTimeout(resolve, 300));
  process.exit(1);
}
const session = process.env.STANDIN_WRONG_SESSION ? 'unexpected-session' : resume ?? option('--session-id') ?? 'none';
let mode = args.includes('--dangerously-skip-permissions') ? (process.env.STANDIN_NO_BYPASS ? 'auto' : 'bypassPermissions')
  : option('--permission-mode') === 'manual' ? 'default' : option('--permission-mode') ?? 'auto';

const out = value => process.stdout.write(`${JSON.stringify(value)}\n`);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const userText = text => ({ role: 'user', content: [{ type: 'text', text }] });
let busy = false, count = 0, interrupted = false, approval = null, hold = false;
const queue = [], steered = [];
let model = option('--model') ?? 'haiku';
const resolved = name => name === 'sonnet' ? 'claude-standin-2' : 'claude-standin-1';
const replay = (text, uuid, id = session) => out({ type: 'user', session_id: id, uuid, isReplay: true, parent_tool_use_id: null, message: userText(text) });

async function turn({ text, uuid }) {
  busy = true; interrupted = false; hold = text.includes('late');
  out({ type: 'system', subtype: 'init', session_id: session, model: resolved(model), permissionMode: mode });
  if (text.includes('bad-replay')) {
    replay('service event', 'synthetic');
    replay(text, uuid, 'wrong-session');
  } else {
    replay(text, uuid);
    if (text.includes('duplicate-replay')) replay(text, uuid);
  }
  if (text === 'usage-on-final' || text === 'prior-message-replay') {
    const message = { id:'staged', model:resolved(model) };
    const usage = { input_tokens:25, cache_read_input_tokens:10, cache_creation_input_tokens:4, output_tokens:2 };
    out({ type:'stream_event', session_id:session, event:{type:'message_start',message} });
    for (const parent of ['nested',null,null]) {
      out({type:'assistant',session_id:session,parent_tool_use_id:parent,
        message:{...message,usage,content:[{type:'text',text:'staged'}]}});
    }
    out({type:'result',session_id:session,subtype:'success',result:'staged',
      ...(text==='usage-on-final' && {usage})});
    busy = false;
    return;
  }
  if (text === 'interactive') {
    const request_id='ask-'+uuid;
    const questions=[{question:'Colors?',header:'Palette',multiSelect:true,
      options:[{label:'Red',description:'First'},{label:'Blue',description:'Second'}]}];
    out({type:'control_request',request_id,request:{subtype:'can_use_tool',tool_name:'AskUserQuestion',input:{questions}}});
    const answer=await new Promise(resolve=>{approval={request_id,resolve};});
    steered.push(answer.updatedInput?.answers?.['Colors?']??answer.behavior);
  }
  if (text.includes('use-tool')) {
    const message = `msg_${++count}`, id = `toolu_${count}`, input = { file_path: 'note.txt', content: 'x' };
    out({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: message } } });
    out({ type: 'assistant', parent_tool_use_id: null, message: { id: message, content: [{ type: 'thinking', thinking: '' }] } });
    out({ type: 'assistant', parent_tool_use_id: null, message: { id: message, content: [{ type: 'tool_use', id, name: 'Write', input }] } });
    let answer = { behavior: 'allow' };
    if (mode === 'default') {
      const request_id = `perm-${count}`;
      out({ type: 'control_request', request_id, request: { subtype: 'can_use_tool', tool_name: 'Write', display_name: 'Write', input, description: 'Write note.txt', tool_use_id: id } });
      answer = await new Promise(resolve => { approval = { request_id, resolve }; });
    }
    const allowed = answer.behavior === 'allow';
    out({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error: !allowed,
      content: allowed ? [{ type: 'text', text: `created ${answer.updatedInput?.file_path ?? '?'}` }] : answer.message ?? 'denied' }] } });
  }
  if (text.includes('slow')) for (let i = 0; i < 40 && !interrupted; i++) await sleep(25);
  if (interrupted) {
    out({ type: 'user', parent_tool_use_id: null, message: userText('[Request interrupted by user]') });
    out({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: session, result: '' });
  } else if (text.includes('fail')) {
    out({ type: 'result', subtype: 'error_max_turns', is_error: true, session_id: session, errors: ['turn limit reached'] });
  } else {
    const message = `msg_${++count}`;
    const answer = `echo: ${text}${steered.splice(0).map(extra => ` +${extra}`).join('')}`;
    const measure = text.includes('measure-usage');
    const info = measure ? { model: 'claude-standin-1', usage: { input_tokens: 25, cache_creation_input_tokens: 4,
      cache_read_input_tokens: 10, output_tokens: 0 } } : {};
    out({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: message, ...info } } });
    for (let i = 0; i < answer.length; i += 6) {
      out({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: answer.slice(i, i + 6) } } });
    }
    out({ type: 'assistant', parent_tool_use_id: null, message: { id: message, content: [{ type: 'text', text: answer }] } });
    if (measure) {
      out({ type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 2 } } });
      out({ type: 'stream_event', parent_tool_use_id: 'child', event: { type: 'message_delta', usage: { output_tokens: 900 } } });
    }
    out({ type: 'rate_limit_event', rate_limit_info: {} });
    const usage = text.includes('measure-usage') ? { input_tokens: 50, cache_read_input_tokens: 15,
      cache_creation_input_tokens: 7, output_tokens: 3, output_tokens_details: { thinking_tokens: 1 } } : undefined;
    const modelUsage = measure ? { other: { contextWindow: 99 }, 'claude-standin-1': { contextWindow: 2000 } } : undefined;
    out({ type: 'result', subtype: 'success', is_error: false, session_id: session, result: answer, usage, modelUsage });
  }
  busy = false; hold = false;
  if (queue.length) turn(queue.shift());
}

createInterface({ input: process.stdin }).on('line', line => {
  let event;
  try { event = JSON.parse(line); } catch { return; }
  if (event.type === 'control_request' && event.request?.subtype === 'initialize') {
    out({ type: 'control_response', response: { subtype: 'success', request_id: event.request_id, response: { current_permission_mode: mode, account: { hidden: true },
      models: [{ value: 'haiku', resolvedModel: 'claude-standin-1', displayName: 'Stand-in Haiku', supportsEffort: true, supportedEffortLevels: ['low', 'high'] },
        { value: 'sonnet', resolvedModel: 'claude-standin-2', displayName: 'Stand-in Sonnet', supportsEffort: true, supportedEffortLevels: ['low', 'high'] },
        { value: 'default', displayName: 'Default', supportsEffort: false }] } } });
  } else if (event.type === 'control_request' && ['set_model', 'apply_flag_settings'].includes(event.request?.subtype)) {
    if (process.env.STANDIN_CONTROL_LOG) appendFileSync(process.env.STANDIN_CONTROL_LOG, `${JSON.stringify(event.request)}\n`);
    const run = () => {
      const reply = (subtype, fields) => out({ type: 'control_response', response: { subtype, request_id: event.request_id, ...fields } });
      if (event.request.subtype === 'set_model') {
        if (process.env.STANDIN_REJECT_MODEL === event.request.model) return reply('error', { error: 'model refused' });
        model = event.request.model;
        replay('set model', 'service-model-replay');
        return reply('success', { response: { model: resolved(model) } });
      }
      if (process.env.STANDIN_REJECT_EFFORT === event.request.settings?.effortLevel) return reply('error', { error: 'effort refused' });
      reply('success', {});
    };
    setTimeout(run, Number(process.env.STANDIN_MODEL_DELAY ?? 0));
  } else if (event.type === 'control_request' && event.request?.subtype === 'set_permission_mode') {
    if (process.env.STANDIN_NO_BYPASS && event.request.mode === 'bypassPermissions') {
      out({ type: 'control_response', response: { subtype: 'error', request_id: event.request_id, error: 'Cannot set permission mode to bypassPermissions because it is disabled by settings or configuration' } });
    } else {
      mode = event.request.mode;
      out({ type: 'system', subtype: 'status', permissionMode: mode });
      out({ type: 'control_response', response: { subtype: 'success', request_id: event.request_id, response: { mode } } });
    }
  } else if (event.type === 'control_request' && event.request?.subtype === 'interrupt') {
    interrupted = true;
    if (approval) { const waiting = approval; approval = null; waiting.resolve({ behavior: 'deny', message: 'interrupted' }); }
    out({ type: 'control_response', response: { subtype: 'success', request_id: event.request_id, response: { still_queued: [] } } });
  } else if (event.type === 'control_response' && approval?.request_id === event.response?.request_id) {
    const waiting = approval; approval = null;
    waiting.resolve(event.response.response ?? {});
  } else if (event.type === 'user') {
    if (process.env.STANDIN_INPUT_LOG) appendFileSync(process.env.STANDIN_INPUT_LOG, `${JSON.stringify(event)}\n`);
    const text = event.message?.content?.[0]?.text ?? '';
    if (!busy) turn({ text, uuid: event.uuid });
    else if (hold) queue.push({ text, uuid: event.uuid });           // taken only after the running turn
    else { replay(text, event.uuid); steered.push(text); }
  }
}).on('close', () => process.exit(0));
