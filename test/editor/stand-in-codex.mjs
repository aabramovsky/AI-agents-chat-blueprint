// Stand-in for `codex app-server`: JSON-RPC over standard input and output, shaped after the schema and a
// live record of Codex 0.171.0-alpha.13. It calls no model. Words in the input steer it:
//   use-tool   a command that asks for approval unless the policy is `never`
//   slow       the turn lasts about a second       no-steer   turn/steer is refused during this turn
//   ask-user   a request this client does not support
// Every message received is appended to the file named by STANDIN_LOG.
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('codex-cli 9.9.9'); process.exit(0); }
if (args[0] !== 'app-server') { console.error('unsupported'); process.exit(2); }

const out = value => process.stdout.write(`${JSON.stringify(value)}\n`);
const notify = (method, params) => out({ method, params });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let thread = null, policy = 'never', turns = 0, active = null, nextRequest = 100;
let settings = {};
const startSettings = params => {
  policy = params.approvalPolicy ?? 'never';
  settings = { approvalPolicy: policy, approvalsReviewer: params.approvalsReviewer ?? 'user',
    sandboxPolicy: { type: params.sandbox === 'danger-full-access' ? 'dangerFullAccess' : 'workspaceWrite' } };
  return { thread: { id: thread }, model: params.model, ...settings, sandbox: settings.sandboxPolicy, cwd: params.cwd };
};
const answers = new Map();
const ask = (method, params) => new Promise(resolve => { const id = nextRequest++; answers.set(id, resolve); out({ id, method, params }); });

async function turn(text, id) {
  const state = active = { id, steered: [], interrupted: false, refuseSteer: text.includes('no-steer') };
  const common = { threadId: thread, turnId: id };
  notify('thread/status/changed', { threadId: thread, status: { type: 'active', activeFlags: [] } });
  notify('turn/started', { threadId: thread, turn: { id, status: 'inProgress', error: null } });
  notify('item/completed', { item: { type: 'userMessage', id: `user-${id}`, content: [{ type: 'text', text }] }, ...common });
  if (text.includes('use-tool')) {
    const item = { type: 'commandExecution', id: `exec-${id}`, command: 'pwsh -Command "Set-Content note.txt x"', commandActions: [{ type: 'unknown', command: 'Set-Content note.txt x' }], cwd: '.' };
    notify('item/started', { item: { ...item, status: 'inProgress', aggregatedOutput: null, exitCode: null }, ...common });
    let decision = 'accept';
    if (policy !== 'never') decision = (await ask('item/commandExecution/requestApproval', { ...common, itemId: item.id, command: item.command, commandActions: item.commandActions, cwd: '.', availableDecisions: ['accept', 'cancel'] })).decision;
    const accepted = decision === 'accept';
    notify('item/completed', { item: { ...item, status: accepted ? 'completed' : 'declined', aggregatedOutput: accepted ? 'done\r\n' : 'exec command rejected by user', exitCode: accepted ? 0 : -1 }, ...common });
  }
  if (text.includes('ask-user')) {
    const answer = await ask('item/tool/requestUserInput', { ...common, itemId: `input-${id}`, questions: [] });
    state.steered.push(answer.error ? `refused:${answer.error.code}` : 'answered');
  }
  if (text.includes('slow')) {
    notify('item/started', { item: { type: 'commandExecution', id: `sleep-${id}`, command: 'Start-Sleep 40', commandActions: [], cwd: '.', status: 'inProgress' }, ...common });
    for (let i = 0; i < 40 && !state.interrupted; i++) await sleep(25);
  }
  if (!state.interrupted) {
    const answer = `echo: ${text}${state.steered.map(extra => ` +${extra}`).join('')}`;
    const message = `msg-${id}`;
    notify('item/started', { item: { type: 'agentMessage', id: message, text: '', phase: 'final_answer' }, ...common });
    for (let i = 0; i < answer.length; i += 6) notify('item/agentMessage/delta', { ...common, itemId: message, delta: answer.slice(i, i + 6) });
    notify('item/completed', { item: { type: 'reasoning', id: `think-${id}`, summary: [], content: [] }, ...common });
    notify('item/completed', { item: { type: 'agentMessage', id: message, text: answer, phase: 'final_answer' }, ...common });
  }
  active = null;
  notify('thread/status/changed', { threadId: thread, status: { type: 'idle' } });
  notify('turn/completed', { threadId: thread, turn: { id, status: state.interrupted ? 'interrupted' : text.includes('fail') ? 'failed' : 'completed',
    error: text.includes('fail') ? { message: 'model refused' } : null } });
}

const text = params => params.input?.[0]?.text ?? '';
createInterface({ input: process.stdin }).on('line', line => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (process.env.STANDIN_LOG) appendFileSync(process.env.STANDIN_LOG, `${line}\n`);
  const { id, method, params = {} } = message;
  if (!method) {                                                    // an answer to a request of this server
    const waiting = answers.get(id);
    answers.delete(id);
    waiting?.(message.error ? { error: message.error } : message.result ?? {});
    return;
  }
  const reply = result => out({ id, result });
  const refuse = text => out({ id, error: { code: -32600, message: text } });
  switch (method) {
    case 'initialize': return reply({ userAgent: 'stand-in' });
    case 'initialized': return;
    case 'model/list': return reply({ nextCursor: null, data: [
      { id: 'large', model: 'standin-large', displayName: 'Stand-in Large', hidden: false, isDefault: true, defaultReasoningEffort: 'low',
        supportedReasoningEfforts: [{ reasoningEffort: 'low', description: '' }, { reasoningEffort: 'high', description: '' }] },
      { id: 'secret', model: 'standin-hidden', displayName: 'Hidden', hidden: true, isDefault: false, supportedReasoningEfforts: [] }] });
    case 'thread/start':
      thread = 'thread-1'; policy = params.approvalPolicy ?? 'never';
      return reply(startSettings(params));
    case 'thread/resume':
      if (params.threadId === 'thread-missing') return refuse('thread not found: thread-missing');
      thread = process.env.STANDIN_WRONG_SESSION ? 'unexpected-thread' : params.threadId; policy = params.approvalPolicy ?? 'never';
      return reply(startSettings(params));
    case 'thread/settings/update':
      if (process.env.STANDIN_NO_SETTINGS) return refuse('unknown method: thread/settings/update');
      setTimeout(() => {
        settings = { approvalPolicy: params.approvalPolicy, approvalsReviewer: params.approvalsReviewer, sandboxPolicy: params.sandboxPolicy };
        policy = settings.approvalPolicy;
        notify('thread/settings/updated', { threadId: thread, threadSettings: settings });
        reply({});
      }, Number(process.env.STANDIN_SETTINGS_DELAY ?? 0));
      return;
    case 'turn/start': {
      if (text(params).includes('refuse-turn')) return refuse('the model is not available');
      const turnId = `turn-${++turns}`;
      reply({ turn: { id: turnId, status: 'inProgress' } });
      turn(text(params), turnId);
      return;
    }
    case 'turn/steer':
      if (!active || active.id !== params.expectedTurnId || active.refuseSteer) return refuse('no active turn to steer');
      active.steered.push(text(params));
      return reply({ turnId: active.id });
    case 'turn/interrupt':
      if (active) active.interrupted = true;
      for (const [request, waiting] of answers) { answers.delete(request); waiting({ decision: 'cancel' }); }
      return reply({});
    default: return refuse(`unknown method: ${method}`);
  }
}).on('close', () => process.exit(0));
