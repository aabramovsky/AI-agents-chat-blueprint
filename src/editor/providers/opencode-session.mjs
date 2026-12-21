import { questionsFor } from '../questions.mjs';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { programText } from '../layout.mjs';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DriverError, driverError, IdleBoundary, excerpt } from './contract.mjs';
import { sameOpenCodePath } from './opencode-profile.mjs';
import { OPEN_CODE_AGENT, openCodeLocation, openCodePermissions, verifyOpenCodeAuthority,
  verifyOpenCodeConfiguration, verifyOpenCodeSession } from './opencode-policy.mjs';
import { OpenCodeHttpError } from './opencode-transport.mjs';
import { openCodeModelId, OpenCodeTurn } from './opencode-events.mjs';

const sessionId = value=>typeof value==='string'&&/^ses[A-Za-z0-9_-]{1,128}$/.test(value);
const messageId = value=>typeof value==='string'&&/^msg_[A-Za-z0-9_-]{1,128}$/.test(value);
const permissionId = value=>typeof value==='string'&&/^per_[A-Za-z0-9_-]{1,128}$/.test(value);
const allowedApprovals = new Set(['read','glob','grep','edit','shell','external_directory']);
const rejectStatuses = new Set([400,401,403,404,409,422]);
const instructionKey = 'agents-chat';
const unknown = () => ({status:'unknown'});
const stopTimeout = 2500;

function chooseModel(catalogue,requested) {
  const [base,variant,...rest] = String(requested??'default').split('#');
  const model = base==='default' ? catalogue.find(item=>item.isDefault) : catalogue.find(item=>item.selectionId===base);
  if (!model||rest.length||(variant!==undefined&&variant!=='default'&&!model.variants?.some(item=>item.id===variant)))
    throw new Error('The requested OpenCode model or variant is unavailable');
  return {model,ref:{id:model.id,providerID:model.providerID,...(variant?{variant}:{})}};
}

export class OpenCodeSession {
  constructor(options,emit,acquire,catalogue) {
    this.options=options;
    this.emit=emit;
    this.catalogue=catalogue;
    this.lifecycle=new AbortController();
    this.input=new AbortController();
    this.idle=new IdleBoundary(()=>this.isIdle());
    this.approvals=new Set();
    this.unconfirmedPrompts=new Map();
    this.closed=false;
    this.initialized=false;
    this.ready=this.open(acquire).catch(async error=>{
      await this.release();
      const code=options.resume?'resume-failed':'start-failed';
      const failure=driverError(code,options.resume?'errors.opencode.resumeFailed':'errors.opencode.startFailed',
        {detail:error instanceof OpenCodeHttpError?error.message:'OpenCode could not verify the profile, model or authority'});
      failure.cause=error;
      throw failure;
    });
    this.ready.catch(()=>{});
  }

  async open(acquire) {
    const {options}=this, {signal}=this.lifecycle;
    if (!['ask',null,undefined].includes(options.permissions)||options.effort)
      throw new Error('Only the fixed ask policy and explicit OpenCode variants are supported');
    if (typeof options.cwd!=='string'||!path.isAbsolute(options.cwd)) throw new Error('OpenCode requires a working directory');
    const cwd=realpathSync(options.cwd);
    this.lease=await acquire();
    signal.throwIfAborted();
    const {server,sessions,exitSignal}=this.lease;
    this.server=server;
    const profileId=server.profile.profileId;
    if (options.resume&&(!sessionId(options.resume)||options.profileId!==profileId)) throw new Error('OpenCode resume profile differs');
    await verifyOpenCodeConfiguration(server,cwd,signal);
    const location=await this.request('GET',openCodeLocation('/api/location',cwd));
    if (!sameOpenCodePath(location?.directory,cwd)||!location.project?.id) throw new Error('OpenCode resolved another location');
    await verifyOpenCodeAuthority(server,location,signal);
    this.location=location;
    this.permissions=openCodePermissions(location);
    const selected=chooseModel(await this.catalogue(server,cwd,signal),options.model);
    this.selected=selected;
    this.model=openCodeModelId(selected.ref);
    this.id=options.resume??'ses_'+randomUUID().replaceAll('-','');
    this.endpoint='/api/session/'+encodeURIComponent(this.id);
    if (sessions.has(this.id)) throw new Error('The OpenCode session is already attached');
    sessions.add(this.id);
    this.claimed=true;

    if (options.resume) {
      const saved=(await this.request('GET',this.endpoint))?.data;
      const upgrade=this.checkSession(saved,false,true);
      const active=await this.request('GET','/api/session/active');
      if (!active?.data||typeof active.data!=='object'||Array.isArray(active.data)||Object.hasOwn(active.data,this.id))
        throw new Error('The OpenCode session is already running');
      if (upgrade) await this.request('PATCH',this.endpoint,{body:{permissions:this.permissions}});
    } else {
      const created=await this.request('POST','/api/session',{body:{
        id:this.id,title:options.sessionTitle || 'Agents Chat',agent:OPEN_CODE_AGENT,model:selected.ref,location:{directory:cwd},
        permissions:this.permissions,metadata:{agentsChatProfile:profileId},
      }});
      this.checkSession(created?.data);
    }

    await this.request('POST',this.endpoint+'/model',{body:{model:selected.ref}});
    await this.confirmSession(true);
    if (options.instructions) {
      const base='/api/experimental/session/'+encodeURIComponent(this.id)+'/instructions/entries';
      await this.request('PUT',base+'/'+instructionKey,{body:{value:options.instructions}});
      const stored=await this.request('GET',base);
      if (!stored?.data?.some(item=>item.key===instructionKey&&item.value===options.instructions))
        throw new Error('OpenCode did not confirm the session instruction');
    }
    const timer=setTimeout(()=>this.lifecycle.abort(),8000);
    let stream;
    try {
      stream=await server.events(signal);
      const first=await stream.next();
      if (first.done||first.value?.type!=='server.connected') throw new Error('OpenCode event subscription was not confirmed');
    } finally { clearTimeout(timer); }
    signal.throwIfAborted();
    exitSignal.throwIfAborted();
    exitSignal.addEventListener('abort',()=>{
      this.finishClose(this.closeExpected??false).catch(()=>{});
    },{once:true,signal});
    this.initialized=true;
    this.eventTask=this.readEvents(stream);
    this.emit('permissions',{effective:'ask',pending:null,unavailable:{}});
    return {sessionId:this.id,model:this.model,profileId};
  }

  async request(method,endpoint,options={}) {
    return this.server.api(method,endpoint,{signal:this.lifecycle.signal,...options});
  }

  checkSession(session,modelRequired=false,allowLegacy=false) {
    if (session?.id!==this.id||session.metadata?.agentsChatProfile!==this.server.profile.profileId)
      throw new Error('OpenCode session identity differs');
    const legacy=verifyOpenCodeSession(session,this.location,this.permissions,allowLegacy);
    if (modelRequired&&openCodeModelId(session.model)!==this.model) throw new Error('OpenCode selected another model');
    return legacy;
  }

  async confirmSession(modelRequired=false) {
    const answer=await this.request('GET',this.endpoint);
    this.checkSession(answer?.data,modelRequired);
  }

  isIdle() { return this.initialized&&!this.closed&&!this.input.signal.aborted&&!this.flight&&!this.turn; }
  canSendInline() { return this.isIdle(); }
  waitForIdle(signal) { return this.idle.wait(signal); }
  inputBlock() {
    if (!this.flight?.uncertain) return null;
    const problem=driverError('conflict','errors.opencode.inputUnknown');
    return {kind:'input',error:problem.message,errorI18n:problem.i18n};
  }
  currentModelSettings() { return this.initialized ? {model:this.model,effort:null} : null; }

  async setPermissions(mode) {
    if (mode!=='ask') throw new DriverError('conflict','OpenCode uses the fixed ask policy');
    this.emit('permissions',{effective:'ask',pending:null,unavailable:{}});
  }

  checkInput(text,attachments,id) {
    if (attachments?.length) throw driverError('invalid','errors.opencode.attachments');
    if (!messageId(id)||typeof text!=='string'||!text.trim()) throw new DriverError('invalid','Invalid OpenCode input');
  }

  send(text,attachments=[],{messageId:id='msg_'+randomUUID(),trace,beforePrompt}={}) {
    this.checkInput(text,attachments,id);
    if (!this.canSendInline()) throw new DriverError('conflict','OpenCode is not ready for new input');
    this.sendTracked(text,attachments,{inputId:id,trace,beforePrompt}).then(receipt=>{
      if (receipt.status==='rejected') trace?.refused();
      if (receipt.status==='rejected'&&beforePrompt&&!this.closed&&!this.input.signal.aborted)
        this.emit('input-refused',{error:receipt.error});
      else if (receipt.status==='rejected'&&!this.closed&&!this.input.signal.aborted)
        this.emit('turn-completed',{turnId:id,outcome:'failed',error:receipt.error});
    }).catch(()=>{});
  }

  async sendTracked(text,attachments=[],{inputId,trace,handoff,beforePrompt}={}) {
    try { this.checkInput(text,attachments,inputId); }
    catch (error) { return {status:'rejected',error:error.message,errorI18n:error.i18n,retryable:false}; }
    if (this.flight?.id===inputId&&this.flight.uncertain) return this.lookupInput(inputId);
    if (!this.canSendInline()) return {status:'rejected',error:'OpenCode is not ready for new input',retryable:true};
    const flight={id:inputId,replyPending:true,uncertain:false,completed:false};
    this.flight=flight;
    const signal=AbortSignal.any([this.lifecycle.signal,this.input.signal]);
    try {
      await verifyOpenCodeAuthority(this.server,this.location,signal);
      this.selected=chooseModel(await this.catalogue(this.server,this.location.directory,signal),this.model);
      await this.confirmSession(true);
      signal.throwIfAborted();
    } catch {
      this.clearFlight(flight);
      return {status:'rejected',error:'OpenCode could not confirm model or permissions before input',retryable:false};
    }
    // Stop fences preflight but waits for an already submitted prompt.
    const guarded = beforePrompt || handoff;
    let sent=!guarded;
    const check=()=>{
      signal.throwIfAborted();
      if (this.flight!==flight||this.turn||flight.started||flight.completed||this.closed) throw new Error('Session changed');
      beforePrompt?.();
    };
    if (guarded) {
      try { check(); }
      catch {
        this.clearFlight(flight);
        return {status:'rejected',error:'OpenCode input cancelled before transfer',retryable:false};
      }
    } else flight.observation=trace?.attempt('turn');
    flight.sent=Date.now();
    const request=this.request('POST',this.endpoint+'/prompt',{body:{id:inputId,text,delivery:'queue',resume:true},
      ...(guarded&&{beforeWrite:enqueue=>{
        check();
        flight.observation=trace?.attempt('turn');
        const write = () => { sent=true; enqueue?.(); };
        if (handoff) handoff(write);
        else write();
      }})});
    this.unconfirmedPrompts.set(inputId,request);
    try {
      const {data}=await request;
      if (data?.id===inputId&&data.sessionID===this.id&&data.type==='user') {
        this.unconfirmedPrompts.delete(inputId);
        return this.acceptInput(flight);
      }
    } catch (error) {
      if (!sent) {
        this.unconfirmedPrompts.delete(inputId);
        this.clearFlight(flight);
        return {status:'rejected',error:'OpenCode input cancelled before transfer',retryable:false};
      }
      if (error instanceof OpenCodeHttpError&&error.tag&&rejectStatuses.has(error.status)&&!flight.started&&!flight.delivered) {
        this.unconfirmedPrompts.delete(inputId);
        flight.observation?.report('rejected',null);
        this.clearFlight(flight);
        return {status:'rejected',error:error.message,retryable:false};
      }
    } finally {
      if (this.unconfirmedPrompts.get(inputId)===request) this.unconfirmedPrompts.set(inputId,null);
    }
    flight.replyPending=false;
    flight.uncertain=true;
    flight.observation?.report('unknown',null);
    if (!this.closed&&!this.input.signal.aborted) this.emit('input-blocked',this.inputBlock());
    return unknown();
  }

  acceptInput(flight) {
    flight?.observation?.report('admitted',null);
    if (flight&&this.flight===flight) {
      const wasUncertain=flight.uncertain;
      flight.replyPending=false;
      flight.uncertain=false;
      if (flight.completed) this.clearFlight(flight);
      else if (wasUncertain&&!this.closed&&!this.input.signal.aborted) this.emit('input-unblocked',{});
    }
    return {status:'accepted',threadId:this.id,turnId:flight.id};
  }

  clearFlight(flight) {
    if (this.flight!==flight) return;
    this.flight=null;
    this.idle.changed();
    if (this.isIdle()) queueMicrotask(()=>{if(this.isIdle())this.emit('input-unblocked',{});});
  }

  async inspectInput(inputId) {
    if (!this.initialized||this.closed||!messageId(inputId)) return null;
    try { await this.confirmSession(); } catch { return null; }
    const [inbox,history]=await Promise.allSettled([
      this.request('GET',this.endpoint+'/inbox'),
      this.request('GET',this.endpoint+'/message/'+encodeURIComponent(inputId)),
    ]);
    const pendingItems=inbox.status==='fulfilled'&&Array.isArray(inbox.value?.data)
      ? inbox.value.data.filter(item=>item?.id===inputId):[];
    if (pendingItems.length>1||pendingItems.some(item=>item.type!=='user'||item.sessionID!==this.id)) return null;
    // The v2 history record has no sessionID. The scoped route and validated
    // session establish identity; an explicit but conflicting ID is refusal.
    const record=history.status==='fulfilled'?history.value?.data:null;
    if (record&&(record.type!=='user'||record.id!==inputId||(record.sessionID!==undefined&&record.sessionID!==this.id))) return null;
    if (!pendingItems.length&&!record) return null;
    return record ? 'history' : 'inbox';
  }

  async lookupInput(inputId) {
    const found=await this.inspectInput(inputId);
    if (!found) return unknown();
    if (found==='history') this.unconfirmedPrompts.delete(inputId);
    return this.acceptInput(this.flight?.id===inputId?this.flight:{id:inputId});
  }

  async readEvents(stream) {
    try {
      for await (const event of stream) {
        if (this.closed) break;
        this.onEvent(event);
      }
    } catch { /* A lost stream cannot prove that a pending input was refused. */ }
    if (this.closed) return;
    try { await this.close(false); }
    catch { if (!this.closed) this.emit('stop-unconfirmed',{}); }
  }

  onEvent(event) {
    if (!event) return;
    const {type,durable}=event;
    const data=type==='form.created'?event.data?.form:event.data;
    if (data?.sessionID!==this.id||(durable&&durable.aggregateID!==this.id)) return;
    const proven=durable?.aggregateID===this.id && Number.isSafeInteger(durable.seq) && durable.seq>=0;
    if (proven&&this.lastSequence!==undefined&&durable.seq<=this.lastSequence) return;
    const terminal=/^session\.execution\.(?:succeeded|interrupted|failed)$/.test(type);
    // All v2 execution terminals require a durable sequence, even when
    // a later gap has replaced the accumulator for the same pending input.
    if (terminal&&!proven) return;
    const gap=durable&&(!proven||this.lastSequence!==undefined&&durable.seq!==this.lastSequence+1);
    if (proven) this.lastSequence=durable.seq;
    const start=type==='session.execution.started';
    const interrupted=Boolean(this.turn&&(gap||start));
    const formClosed=type==='form.replied' || type==='form.cancelled';
    // A sequenced close still identifies the exact form across a gap. Settle it
    // before turn-gap releases the remaining forms and replaces their turn key.
    if (formClosed && (!interrupted || proven)) this.emit('question-closed',{nativeId:data.id});
    if (interrupted) {
      // A missed boundary invalidates the accumulator. Keep the session busy
      // and the outstanding RPC intact until a real terminal event arrives.
      this.provenExecution=false;
      this.approvals.clear();
      const turnId=randomUUID();
      this.emit('turn-gap',{turnId});
      if (!start) {
        // Detached output remains visible in the chat, outside the old turn.
        this.turn=new OpenCodeTurn(turnId,this.emit,{...this.selected.model,...this.selected.ref});
        this.turn.detached=true;
      }
    }
    if (formClosed) return;
    if (start) {
      this.provenExecution=proven;
      const id=(!interrupted&&this.flight?.id)||event.id||randomUUID();
      if (this.flight) this.flight.started=true;
      this.turn=new OpenCodeTurn(id,this.emit,{
        ...this.selected.model,...this.selected.ref,
      });
      if (proven) this.turn.measurement.execution='started';
      this.emit('turn-started',{turnId:id,...(interrupted&&{incomplete:true})});
      if (proven) this.emit('thinking',{turnId:id});
    } else if (type==='session.inbox.delivered') {
      if (!proven||!messageId(data.inboxID)) return;
      const flight=this.flight;
      if (!this.turn&&flight?.id===data.inboxID&&!flight.completed&&
          (!flight.replyPending||this.unconfirmedPrompts.has(flight.id))) {
        // We missed the start. Follow only the observed suffix for this exact
        // prompt. Its delivery cannot substitute for a start or settle its RPC.
        flight.delivered=true;
        this.provenExecution=false;
        this.turn=new OpenCodeTurn(randomUUID(),this.emit,{...this.selected.model,...this.selected.ref});
        this.turn.fragment=true;
        this.emit('turn-gap',{turnId:this.turn.id,fragment:true});
      } else if (this.turn&&this.provenExecution) {
        if (flight?.id===data.inboxID && !interrupted) this.turn.measurement.sent=flight.sent;
        this.emit('input-delivered',{messageId:data.inboxID});
      }
    } else if (type==='form.created' && data.metadata?.kind==='question') {
      if (this.input.signal.aborted || !/^frm_[a-zA-Z0-9_-]{1,128}$/.test(data.id)) return;
      const turn=this.turn;
      const endpoint=this.endpoint+'/form/'+data.id;
      const fields=questionsFor('opencode',data.fields);
      const signal=AbortSignal.any([this.lifecycle.signal,this.input.signal]);
      const cancel=message=>this.request('DELETE',endpoint+'?'+new URLSearchParams({message}),{signal});
      const release=()=>cancel('Question unavailable after a gap or unsupported form').catch(()=>{
        if (signal.aborted) return;
        this.emit('notice',{level:'warning',code:'question-unreleased',...programText('notices.driver.opencodeQuestionPending')});
        if (this.turn===turn && turn) return this.interrupt()?.catch(()=>{});
      });
      let uncertain=false;
      const skipped='User skipped the question';
      // A failed HTTP response may follow a committed answer. Verify this exact
      // form and payload without sending another reply or cancelling a new turn.
      const confirmed=async (answer,error)=>{
        const detail=(await this.request('GET',endpoint,{signal}).catch(()=>null))?.data;
        if (signal.aborted) throw error;
        if (!detail) {
          error.questionProbe=uncertain;
          uncertain=true;
          error.questionUnknown=true;
          throw error;
        }
        if (detail.id!==data.id || detail.sessionID!==this.id) throw error;
        const state=detail.state;
        if (answer && state?.status==='answered' && isDeepStrictEqual(state.answer,answer)) return true;
        if (!answer && state?.status==='cancelled' && state.message===skipped) return true;
        if (uncertain && ['answered','cancelled'].includes(state?.status)) {
          // The verification belongs to the previous attempt. The new one was never sent.
          error.previousQuestionClosed=true;
          throw error;
        }
        if (state?.status!=='pending' || this.turn!==turn) throw error;
        uncertain=false;
        error.questionPending=true;
        return false;
      };
      const reply=async answers=>{
        if (this.closed || this.turn!==turn) throw driverError('conflict','errors.question.closed');
        const answer=answers && Object.fromEntries(data.fields.map(({key},i)=>[key,fields[i].multiple?answers[i]:answers[i][0]]));
        if (uncertain && await confirmed(answer,new Error('Cannot verify the pending question'))) return;
        try {
          // Without a message, cancellation ends the step instead of reporting a skipped question.
          if (!answer) return await cancel(skipped);
          return await this.request('POST',endpoint+'/reply',{body:{answer},signal});
        } catch (error) {
          if (signal.aborted || !await confirmed(answer,error)) throw error;
        }
      };
      if (!turn || !fields) release();
      else this.emit('question',{nativeId:data.id,fields,reply,release});
    } else if (type==='permission.asked') {
      if (this.input.signal.aborted||this.approvals.has(data.id)) return;
      if (!permissionId(data.id)||!allowedApprovals.has(data.action)) {
        this.interrupt()?.catch(()=>{});
        return;
      }
      this.approvals.add(data.id);
      const detail=Array.isArray(data.resources)?data.resources.filter(value=>typeof value==='string').join('\n'):'';
      this.emit('approval',{approvalId:data.id,status:'requested',title:data.action,detail:excerpt(detail,1200)});
    } else if (type==='permission.replied') {
      this.approvals.delete(data.requestID);
    } else if (this.turn&&terminal) {
      const outcome=type.endsWith('succeeded')?'ok':type.endsWith('interrupted')?'interrupted':'failed';
      const turn=this.turn, flight=this.flight;
      this.turn=null;
      this.approvals.clear();
      if (flight) {
        flight.completed=true;
        if (!flight.replyPending&&!flight.uncertain) this.clearFlight(flight);
      }
      const result=turn.detached ? {turnId:turn.id,outcome,incomplete:true} : turn.result(outcome,turn.contextWindow);
      if (turn.fragment) result.incomplete=true;
      if (!turn.detached) result.measurement=turn.measurement.finish({fragment:turn.fragment});
      if (outcome==='failed') result.error='OpenCode execution failed';
      this.emit('turn-completed',result);
      this.idle.changed();
    } else if (this.turn) {
      this.turn.accept(event, proven && this.provenExecution);
      if (type==='session.step.ended'&&!this.turn.detached) this.contextWindow(data);
    }
  }

  contextWindow(data) {
    const tokens=data.tokens, limit=this.selected.model.limit?.context;
    const values=[tokens?.input,tokens?.cache?.read,tokens?.cache?.write];
    if (!values.every(value=>Number.isSafeInteger(value)&&value>=0)||!Number.isSafeInteger(limit)||limit<=0) return;
    const step=this.turn.steps.get(data.assistantMessageID);
    if (step?.model!==this.model) return;
    const used=values.reduce((sum,value)=>sum+value,0);
    if (!Number.isSafeInteger(used)||used<=0) return;
    this.turn.contextWindow={used,limit};
    this.emit('context-window',{turnId:this.turn.id,contextWindow:this.turn.contextWindow});
  }

  async approve(id,decision) {
    if (!this.approvals.has(id)||this.closed||this.input.signal.aborted||!['allow','deny'].includes(decision))
      throw new DriverError('conflict','OpenCode approval is no longer pending');
    await this.request('POST',this.endpoint+'/permission/'+encodeURIComponent(id)+'/reply',{
      body:{decision:decision==='allow'?'once':'reject'},signal:AbortSignal.any([this.lifecycle.signal,this.input.signal]),
    });
    this.approvals.delete(id);
  }

  interrupt() {
    if (this.initialized&&!this.closed) return this.request('POST',this.endpoint+'/interrupt?resume=false');
  }
  stopInput() { this.input.abort(); }

  async release() {
    const lease=this.lease;
    this.lease=null;
    if (!lease) return;
    if (this.claimed) lease.sessions.delete(this.id);
    await lease.release().catch(()=>{});
  }

  finishClose(expected) {
    if (this.finishTask) return this.finishTask;
    this.closed=true;
    this.stopInput();
    this.lifecycle.abort();
    this.unconfirmedPrompts.clear();
    this.finishTask=this.release().then(()=>{
      const turn=this.turn;
      this.turn=null;
      const fragment=turn && !turn.detached && turn.measurement.calls.size
        ? {turnId:turn.id,measurement:turn.measurement.finish({fragment:true})} : null;
      this.emit('exit',{expected,code:null,...(fragment&&{fragment})});
    });
    return this.finishTask;
  }

  async confirmStopped() {
    await Promise.allSettled(this.unconfirmedPrompts.values());
    if (this.closed) return;

    let interruptError;
    try {
      const answer=await this.request('POST',this.endpoint+'/interrupt?resume=false',{timeout:stopTimeout});
      if (typeof answer?.interrupted!=='boolean') throw new Error('Invalid OpenCode interrupt response');
    } catch (error) { interruptError=error; }

    // The inbox can show admission before the prompt wakes execution. Only
    // the RPC acknowledgement or delivery into history settles that race.
    await Promise.all([...this.unconfirmedPrompts.keys()].map(id=>this.lookupInput(id)));
    if (this.unconfirmedPrompts.size) throw interruptError??new Error('OpenCode prompt is still unconfirmed');

    const deadline=Date.now()+stopTimeout;
    for (;;) {
      const timeout=Math.max(1,deadline-Date.now());
      const {data}=await this.request('GET','/api/session/active',{timeout}).catch(error=>{ throw interruptError??error; });
      if (!data||typeof data!=='object'||Array.isArray(data)||Object.entries(data).some(([id,value])=>
        !sessionId(id)||value?.type!=='running')) throw interruptError??new Error('Invalid OpenCode active sessions response');
      if (!Object.hasOwn(data,this.id)) return;
      if (interruptError instanceof OpenCodeHttpError||Date.now()>=deadline)
        throw interruptError??new Error('OpenCode session is still active');
      await delay(50,undefined,{signal:this.lifecycle.signal});
    }
  }

  close(expected=true) {
    if (this.closeTask) return this.closeTask;
    if (this.finishTask) return this.finishTask;
    this.closeExpected=expected;
    this.stopInput();
    this.closeTask=(async()=>{
      if (!this.initialized) this.lifecycle.abort();
      await this.ready.catch(()=>{});
      if (this.initialized&&!this.closed) {
        try { await this.confirmStopped(); }
        catch (cause) {
          if (!this.closed) {
            const error=new DriverError('stop-unconfirmed','OpenCode could not confirm that the session stopped');
            error.cause=cause;
            throw error;
          }
        }
      }
      await this.finishClose(expected);
    })().finally(()=>{
      this.closeTask=null;
      this.closeExpected=undefined;
    });
    return this.closeTask;
  }
}
