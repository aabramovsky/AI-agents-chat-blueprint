// Stand-in for `codex app-server`: JSON-RPC over standard input and output, shaped after the schema and a
// live record of Codex 0.171.0-alpha.13. It calls no model. Words in the input steer it:
//   use-tool   a command that asks for approval unless the policy is `never`
//   slow       the turn lasts about a second       no-steer   turn/steer is refused during this turn
//   ask-user   malformed empty questions, interactive   valid structured questions
// STANDIN_LOG records requests. STANDIN_OUTPUT_LOG optionally records replies and notifications.
import { appendFileSync, existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import path from 'node:path';

const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('codex-cli 9.9.9'); process.exit(0); }
if (args[0] !== 'app-server') { console.error('unsupported'); process.exit(2); }

const out = value => {
  const line = `${JSON.stringify(value)}\n`;
  if (process.env.STANDIN_OUTPUT_LOG) appendFileSync(process.env.STANDIN_OUTPUT_LOG, line);
  return process.stdout.write(line);
};
const notify = (method, params) => out({ method, params });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitForGate(file) { while (file && !existsSync(file)) await sleep(10); }
let thread = null, policy = 'never', turns = 0, active = null, nextRequest = 100;
let settings = {};
const startSettings = params => {
  policy = params.approvalPolicy ?? 'never';
  settings = { model: params.model, effort: null, approvalPolicy: policy, approvalsReviewer: params.approvalsReviewer ?? 'user',
    sandboxPolicy: { type: params.sandbox === 'danger-full-access' ? 'dangerFullAccess' : 'workspaceWrite' } };
  return { thread: { id: thread }, model: params.model, ...settings, sandbox: settings.sandboxPolicy, cwd: params.cwd };
};
const answers = new Map(), steerGates = new Set();
const ask = (method, params) => new Promise(resolve => { const id = nextRequest++; answers.set(id, resolve); out({ id, method, params }); });

async function turn(text, id) {
  const state = active = { id, steered: [], interrupted: false, refuseSteer: text.includes('no-steer') };
  const common = { threadId: thread, turnId: id };
  notify('thread/status/changed', { threadId: thread, status: { type: 'active', activeFlags: [] } });
  notify('turn/started', { threadId: thread, turn: { id, status: 'inProgress', error: null } });
  notify('item/completed', { item: { type: 'userMessage', id: `user-${id}`, content: [{ type: 'text', text }] }, ...common });
  if (text.startsWith('browser-call ')) {
    const params = JSON.parse(text.slice('browser-call '.length));
    const reply = await ask('item/tool/call', { ...common, callId: `browser-${id}`, ...params });
    state.browserReply = JSON.stringify(reply);
  }
  if (text.includes('use-tool')) {
    const item = { type: 'commandExecution', id: `exec-${id}`, command: 'pwsh -Command "Set-Content note.txt x"', commandActions: [{ type: 'unknown', command: 'Set-Content note.txt x' }], cwd: '.' };
    notify('item/started', { item: { ...item, status: 'inProgress', aggregatedOutput: null, exitCode: null }, ...common });
    let decision = 'accept';
    if (policy !== 'never') decision = (await ask('item/commandExecution/requestApproval', { ...common, itemId: item.id, command: item.command, commandActions: item.commandActions, cwd: '.', availableDecisions: ['accept', 'cancel'] })).decision;
    const accepted = decision === 'accept';
    notify('item/completed', { item: { ...item, status: accepted ? 'completed' : 'declined', aggregatedOutput: accepted ? 'done\r\n' : 'exec command rejected by user', exitCode: accepted ? 0 : -1 }, ...common });
  }
  if (text === 'interactive') {
    const answer=await ask('item/tool/requestUserInput',{...common,itemId:'qa-'+id,questions:[
      {id:'theme',header:'Theme',question:'Which?',options:[{label:'Dark',description:'Dark theme'}]},
      {id:'comment',header:'Note',question:'What else?',isOther:true}]});
    state.steered.push(JSON.stringify(answer.answers));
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
    const answer = state.browserReply ?? `echo: ${text}${state.steered.map(extra => ` +${extra}`).join('')}`;
    const message = `msg-${id}`;
    notify('item/started', { item: { type: 'agentMessage', id: message, text: '', phase: 'final_answer' }, ...common });
    for (let i = 0; i < answer.length; i += 6) notify('item/agentMessage/delta', { ...common, itemId: message, delta: answer.slice(i, i + 6) });
    notify('item/completed', { item: { type: 'reasoning', id: `think-${id}`, summary: [], content: [] }, ...common });
    notify('item/completed', { item: { type: 'agentMessage', id: message, text: answer, phase: 'final_answer' }, ...common });
  }
  if (text.includes('hold-result')) await waitForGate(process.env.STANDIN_RESULT_GATE);
  if (text.includes('measure-usage')) {
    const counts = n => ({ inputTokens: 100 * n, cachedInputTokens: 60 * n, outputTokens: 10 * n, reasoningOutputTokens: 4 * n });
    const sample = (n, identity = common) => notify('thread/tokenUsage/updated',
      { ...identity, tokenUsage: { total: counts(n), last: counts(1), modelContextWindow: n === 32 ? 500 : 1000 } });
    sample(10, { ...common, turnId: 'old' });
    sample(11);
    sample(11);
    notify('item/completed', { ...common, item: { type: 'contextCompaction' } });
    sample(12);
    sample(32, { ...common, threadId: 'other' });
  }
  if (text.includes('hold-replayed-turn')) await waitForGate(process.env.STANDIN_REPLAY_TURN_GATE);
  active = null;
  notify('thread/status/changed', { threadId: thread, status: { type: 'idle' } });
  const modelError = text.includes('model-missing');
  const failed = modelError || text.includes('fail');
  notify('turn/completed', { threadId: thread, turn: { id, status: state.interrupted ? 'interrupted' : failed ? 'failed' : 'completed',
    error: modelError ? { message: 'model not found', codexErrorInfo: 'modelNotFound' } : failed ? { message: 'model refused' } : null } });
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
    case 'account/rateLimits/read': return reply({ rateLimits: { limitId: 'codex',
      primary: { usedPercent: 24, windowDurationMins: 10080, resetsAt: 1800000000 } } });
    case 'model/list': return reply({ nextCursor: null, data: [
      { id: 'large', model: 'standin-large', displayName: 'Stand-in Large', hidden: false, isDefault: true, defaultReasoningEffort: 'low',
        supportedReasoningEfforts: [{ reasoningEffort: 'low', description: '' }, { reasoningEffort: 'high', description: '' }] },
      ...(process.env.STANDIN_MODEL_TEST ? [{ id: 'fast', model: 'standin-fast', displayName: 'Stand-in Fast',
        hidden: false, isDefault: false, defaultReasoningEffort: 'high', supportedReasoningEfforts: [{ reasoningEffort: 'high', description: '' }] }] : []),
      { id: 'secret', model: 'standin-hidden', displayName: 'Hidden', hidden: true, isDefault: false, supportedReasoningEfforts: [] }] });
    case 'thread/start':
      thread = 'thread-1'; policy = params.approvalPolicy ?? 'never';
      return reply(startSettings(params));
    case 'thread/name/set':
      if (process.env.STANDIN_NAME === 'ignore') return;
      if (process.env.STANDIN_NAME === 'reject') return refuse('unknown method: thread/name/set');
      return reply({});
    case 'thread/resume':
      if (params.threadId === 'thread-missing') return refuse('thread not found: thread-missing');
      thread = process.env.STANDIN_WRONG_SESSION ? 'unexpected-thread' : params.threadId; policy = params.approvalPolicy ?? 'never';
      return reply(startSettings(params));
    case 'thread/settings/update':
      if (process.env.STANDIN_NO_SETTINGS) return refuse('unknown method: thread/settings/update');
      setTimeout(async () => {
        if (!params.model) await waitForGate(process.env.STANDIN_PERMISSION_GATE);
        const { threadId, ...next } = params;
        settings = { ...settings, ...next };
        policy = settings.approvalPolicy;
        if (process.env.STANDIN_SETTINGS_ACK_FIRST) reply({});
        if (!process.env.STANDIN_NO_SETTINGS_EVENT) notify('thread/settings/updated', { threadId: thread, threadSettings: settings });
        if (!process.env.STANDIN_SETTINGS_ACK_FIRST) reply({});
      }, Number(process.env.STANDIN_SETTINGS_DELAY ?? 0));
      return;
    case 'thread/read':
      return reply({ thread: { id: process.env.STANDIN_READ_WRONG_ID ? 'wrong' : thread,
        model: settings.model, ...(process.env.STANDIN_READ_MISSING_EFFORT ? {} : { reasoningEffort: settings.effort }) } });
    case 'turn/start': {
      const input = text(params);
      if (input.includes('refuse-turn')) return refuse('the model is not available');
      const accept = async () => {
        if (input.includes('gated-start')) await waitForGate(process.env.STANDIN_START_GATE);
        if (input.includes('reject-start')) return refuse('invalid start request');
        const turnId = `turn-${++turns}`;
        const ack = () => reply(input.includes('missing-start-id') ? {} : { turn: { id: input.includes('bad-start-id') ? 'wrong-turn' : turnId, status: 'inProgress' } });
        if (input.includes('complete-before-ack')) {
          await turn(input, turnId);
          await waitForGate(process.env.STANDIN_ACK_GATE);
          ack();
        } else if (input.includes('started-before-ack')) {
          const completion = turn(input, turnId);
          await waitForGate(process.env.STANDIN_ACK_GATE);
          ack();
          await completion;
        } else {
          ack();
          if (input.includes('gated-start')) await waitForGate(process.env.STANDIN_ACK_GATE);
          await turn(input, turnId);
        }
      };
      void accept();
      return;
    }
    case 'turn/steer': {
      const gate = text(params).match(/\back-steer-([a-z]+)\b/);
      if (gate && process.env.STANDIN_STEER_REPLY_DIR && !steerGates.has(gate[1])) {
        steerGates.add(gate[1]);
        const accepted = active?.id === params.expectedTurnId && !active.refuseSteer && !text(params).includes('reject-steer');
        if (accepted) active.steered.push(text(params));
        void waitForGate(path.join(process.env.STANDIN_STEER_REPLY_DIR, gate[1])).then(() => {
          if (!accepted) return refuse('no active turn to steer');
          return reply({ turnId: text(params).includes('bad-steer-id') ? 'wrong-turn' : params.expectedTurnId });
        });
        return;
      }
      const steer = () => {
        if (!active || active.id !== params.expectedTurnId || active.refuseSteer) {
          if (process.env.STANDIN_STEER_GATE) {
            void waitForGate(process.env.STANDIN_STEER_GATE).then(() => refuse('no active turn to steer'));
            return;
          }
          if (process.env.STANDIN_STEER_DELAY) return setTimeout(() => refuse('no active turn to steer'), Number(process.env.STANDIN_STEER_DELAY));
          return refuse('no active turn to steer');
        }
        active.steered.push(text(params));
        return reply({ turnId: active.id });
      };
      if (gate?.[1] === 'second' && process.env.STANDIN_REPLAY_STEER_GATE) {
        void waitForGate(process.env.STANDIN_REPLAY_STEER_GATE).then(steer);
        return;
      }
      return steer();
    }
    case 'turn/interrupt':
      if (active) active.interrupted = true;
      for (const [request, waiting] of answers) { answers.delete(request); waiting({ decision: 'cancel' }); }
      return reply({});
    default: return refuse(`unknown method: ${method}`);
  }
}).on('close', () => process.exit(0));
