import { Measurement, openCodeStep } from '../measurement.mjs';
import { excerpt, toolTitle } from './contract.mjs';

export const openCodeModelId = model => model && typeof model.providerID==='string' && typeof model.id==='string'
  ? model.providerID+'/'+model.id+(model.variant&&model.variant!=='default'?'#'+model.variant:'') : null;
const count = value => Number.isSafeInteger(value)&&value>=0;
const price = value => typeof value==='number'&&Number.isFinite(value)&&value>=0;

function usageOf(tokens) {
  if (![tokens?.input,tokens?.output,tokens?.reasoning,tokens?.cache?.read,tokens?.cache?.write].every(count)) return null;
  return {
    input:tokens.input+tokens.cache.read+tokens.cache.write,cached:tokens.cache.read,
    output:tokens.output+tokens.reasoning,reasoning:tokens.reasoning,
  };
}
function stepCost(data, catalogue) {
  if (price(data.cost)&&data.cost>0) return {costUsd:data.cost,costSource:'reported'};
  if (data.cost!==0 || !usageOf(data.tokens)) return null;
  const pricing = catalogue?.cost;
  if (!Array.isArray(pricing)||pricing.length!==1||pricing[0].tier!==undefined) return null;
  const [table] = pricing, tokens = data.tokens;
  const categories = [[tokens.input,table.input],[tokens.output+tokens.reasoning,table.output],
    [tokens.cache.read,table.cache?.read],[tokens.cache.write,table.cache?.write]].filter(([used])=>used>0);
  return categories.length&&categories.every(([,rate])=>rate===0) ? {costUsd:0,costSource:'verified-zero'} : null;
}

export class OpenCodeTurn {
  constructor(id, emit, catalogue) {
    this.id = id;
    this.emit = emit;
    this.catalogue = catalogue;
    this.measurement = new Measurement('opencode');
    this.steps = new Map();
    this.tools = new Map();
    this.sequences = new Set();
  }

  accept(event, provenInExecution = false) {
    const {type,data,durable} = event;
    if (Number.isSafeInteger(durable?.seq)) {
      if (this.sequences.has(durable.seq)) return;
      this.sequences.add(durable.seq);
    }
    if (type==='session.step.started') {
      const id=data.assistantMessageID;
      let step=this.steps.get(id);
      if (!step) {
        step={model:openCodeModelId(data.model)};
        this.steps.set(id,step);
      }
      // Keep partial usage data. Only a verified start can signal a live step,
      // even if the same ID was first observed outside the sequenced stream.
      if (provenInExecution && !this.detached && typeof id==='string' && id &&
          !step.signalled && !Object.hasOwn(step,'usage')) {
        step.signalled=true;
        this.emit('thinking',{turnId:this.id});
      }
    } else if (type==='session.step.ended'||type==='session.step.failed') {
      const step = this.steps.get(data.assistantMessageID)??{};
      if (Object.hasOwn(step,'usage')) return;
      step.usage = usageOf(data.tokens);
      step.cost = stepCost(data,step.model===openCodeModelId(this.catalogue)?this.catalogue:null);
      this.steps.set(data.assistantMessageID,step);
      openCodeStep(this.measurement, data.assistantMessageID, step, data.tokens,
        step.model === openCodeModelId(this.catalogue) ? this.catalogue?.limit?.context : null);
    } else if (/^session\.(?:text|reasoning)\.(?:delta|ended)$/.test(type)) {
      const channel = type.includes('.reasoning.')?'reasoning':'answer';
      const itemId = `${data.assistantMessageID}:${channel}:${data.ordinal}`;
      if (type.endsWith('.delta')&&typeof data.delta==='string') this.emit('text',{itemId,channel,delta:data.delta});
      if (type.endsWith('.ended')&&typeof data.text==='string') this.emit('text',{itemId,channel,text:data.text,done:true});
    } else if (type==='session.tool.input.started'&&typeof data.name==='string') {
      this.tools.set(data.id,data.name);
      this.emit('tool',{itemId:data.id,name:data.name,title:data.name,status:'started'});
    } else if (type==='session.tool.called') {
      const name = this.tools.get(data.id);
      if (name) this.emit('tool',{itemId:data.id,name,title:toolTitle(name,data.input),status:'started'});
    } else if (type==='session.tool.success'||type==='session.tool.failed') {
      const name = this.tools.get(data.id);
      if (name) {
        this.tools.delete(data.id);
        const output = Array.isArray(data.content)?data.content.map(item=>item.text).filter(text=>typeof text==='string').join('\n'):'';
        this.emit('tool',{itemId:data.id,name,title:name,status:type.endsWith('success')?'completed':'failed',...(output?{output:excerpt(output)}:{})});
      }
    }
  }

  result(outcome, contextWindow) {
    const result = {turnId:this.id,outcome};
    if (contextWindow) result.contextWindow=contextWindow;
    const steps=[...this.steps.values()];
    if (!steps.length) return result;
    if (steps[0].model&&steps.every(step=>step.model===steps[0].model)) result.model=steps[0].model;
    else if (steps.some(step=>step.model)) result.modelSteps=steps.map(step=>({
      model:step.model??null, usage:step.usage??null,
    }));
    if (steps.every(step=>step.usage)) {
      const usage={input:0,cached:0,output:0,reasoning:0};
      for (const step of steps) for (const key of Object.keys(usage)) usage[key]+=step.usage[key];
      if (Object.values(usage).every(count)) result.usage=usage;
    }
    if (steps.every(step=>step.cost)) {
      const costUsd=steps.reduce((total,step)=>total+step.cost.costUsd,0);
      if (price(costUsd)) Object.assign(result,{costUsd,costSource:costUsd===0?'verified-zero':'reported'});
    }
    return result;
  }
}
