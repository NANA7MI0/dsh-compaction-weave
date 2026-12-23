import {diagnosticFor,diagnosticText,failureExplanation} from './failure-diagnostics.js';
import {normalizeCompactTier} from './compact-tier.js';
// AI requests a phase-boundary compaction; replacement happens only at the next
// pre-step, after the whole tool batch has settled. Never enter idle maintenance
// from a running tool, and never silently renew an exhausted continuation budget.
import {randomUUID} from 'node:crypto';
import {inspectCompactionEntryState, toolPairingBalancedBefore} from './region.js';
import {isReferenceContextKind} from './source-provenance.js';
import {isReferencePrefixOnly,isSystemReminderOnly} from './instruction-source.js';
import {selectCachePreservingRange} from './cache-policy.js';
import { estimateHostHeuristicMessage } from './meter.js';
import { withStageTraceContext } from './stage-trace.js';
export const COMPACTION_TOOL_NAME='context_compact';
export const COMPACTION_STATUS_KIND='weave-compaction-status';

const ALLOWED_SURFACE_ERROR_CODES = new Set([
  'ABORTED', 'ARCHIVE_FAILED', 'ARCHIVE_SOURCE_INVALID',
  'BACKUP_RESTORE_INVALID', 'BACKUP_RESTORE_UNAVAILABLE',
  'BILI_BACKUP_FAILED', 'BILI_COEXISTENCE_CONFLICT', 'BILI_MIGRATION_FAILED', 'BILI_PROXY_CONFLICT',
  'BREAKER_BLOCK_POLICY', 'CHECKPOINT_PRESERVED_UNREADABLE',
  'COMPACTION_AUTOMATIC_BLOCKED', 'COMPACTION_CANCELLED', 'COMPACTION_CAPACITY_BLOCKED',
  'COMPACTION_FAILED', 'COMPACTION_INVALID_BUDGET', 'COMPACTION_REQUEST_BUDGET_EXCEEDED',
  'COMPACTION_RETAIN_EXCEEDS_THRESHOLD', 'COMPACTION_STOPPED',
  'CONSTRAINT_LOST', 'CONSTRAINT_POLARITY_LOST', 'CONTEXT_WINDOW_EXCEEDED',
  'CONTINUATION_ARCHIVE_INVALID', 'CONTINUATION_ARCHIVE_REQUIRED', 'CONTINUATION_BATCH_LIMIT',
  'CONTINUATION_CALL_BUDGET', 'CONTINUATION_CAPACITY', 'CONTINUATION_EMPTY',
  'CONTINUATION_NOT_SMALLER', 'CONTINUATION_PENDING_CHANGED', 'CONTINUATION_PENDING_INVALID',
  'CONTINUATION_PENDING_POLICY_CHANGED', 'CONTINUATION_PENDING_RANGE',
  'CONTINUATION_PENDING_SOURCE_CHANGED', 'CONTINUATION_PROGRESS_CHANGED',
  'CONTINUATION_PROGRESS_INVALID', 'CONTINUATION_REQUIREMENTS_TOO_LARGE',
  'CONTINUATION_STRUCTURE', 'CONTINUATION_TOOL_GROUP_OPEN', 'CONTINUATION_TOOL_OUTPUT',
  'CONTINUATION_TOO_LARGE', 'CORDIS_CONTEXT_ERROR',
  'EACCES', 'EBUSY', 'ECONNRESET', 'EIO', 'ENOENT', 'ENOSPC', 'ENOTDIR', 'EPERM', 'EPIPE', 'ETIMEDOUT',
  'INVALID_SESSION_ID', 'MAX_TOKENS', 'MEMORY_ARCHIVE_REQUIRED', 'MEMORY_SOURCE_UNAVAILABLE',
  'NOTHING_TO_COMPACT', 'NOT_BILI_SESSION', 'PROGRESS_FACT_CONFLICT', 'PROVENANCE_LOST',
  'RECOVERY_REQUIRED', 'RETIRED_MEMORY_REINTRODUCED', 'SPAN_CHANGED',
  'STATE_INVALID', 'STATE_LOCKED', 'STATE_UNAVAILABLE',
  'STREAM_ERROR', 'STREAM_INTERRUPTED', 'SUMMARY_ALL_FAILED', 'SUMMARY_BATCH_LIMIT',
  'SUMMARY_FOREIGN_BILI_FORMAT', 'SUMMARY_GROUP_TOO_LARGE', 'SUMMARY_INVALID',
  'SUMMARY_NOT_SMALLER', 'SUMMARY_TIMEOUT', 'TIMEOUT',
  'TOOL_PAIRING_BROKEN', 'TOOL_PAIRING_IMBALANCED', 'TRANSPORT',
  'UND_ERR_BODY_TIMEOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_SOCKET',
  'UNKNOWN', 'UNSUPPORTED_REASONING_EFFORT', 'WORK_REPORT_SOURCE_UNAVAILABLE',
  'busy', 'changed', 'commit', 'persistence', 'summary',
]);

function safeSurfaceErrorCode(error, fallback = 'COMPACTION_FAILED') {
  return typeof error?.code === 'string' && ALLOWED_SURFACE_ERROR_CODES.has(error.code)
    ? error.code
    : fallback;
}

function surfaceFailureReason(error, safeCode, diag) {
  let base;
  if (error?.hookCancelled === true) {
    base = 'Phase compaction was cancelled by the weave/pre-compact hook; original context stays unchanged.';
  } else if (safeCode === 'RECOVERY_REQUIRED' || safeCode === 'commit' || safeCode === 'persistence') {
    base = `Phase compaction could not commit or persist reliably (${safeCode}); inspect recovery status before retrying.`;
  } else if (
    safeCode === 'CONTEXT_WINDOW_EXCEEDED' ||
    safeCode === 'COMPACTION_INVALID_BUDGET' ||
    safeCode === 'COMPACTION_RETAIN_EXCEEDS_THRESHOLD' ||
    safeCode === 'SUMMARY_GROUP_TOO_LARGE' ||
    safeCode === 'COMPACTION_REQUEST_BUDGET_EXCEEDED'
  ) {
    base = `Phase compaction could not run due to context budget constraints (${safeCode}); original context stays unchanged.`;
  } else if (/TIMEOUT/.test(safeCode)) {
    base = `Phase compaction timed out while awaiting the summary target (${safeCode}); original context stays unchanged.`;
  } else if (/CONSTRAINT|COVERAGE|AUDIT|RETIRED_MEMORY|PROVENANCE|PROGRESS_FACT_CONFLICT/.test(safeCode)) {
    base = `Phase compaction did not pass validation (${safeCode}); no summary was committed.`;
  } else if (/CONTINUATION_|ARCHIVE_|STATE_|BACKUP_|CHECKPOINT_|TOOL_PAIRING|MEMORY_SOURCE/.test(safeCode)) {
    base = `Phase compaction stopped because history or state could not be verified (${safeCode}); original context stays unchanged.`;
  } else if (safeCode === 'busy' || safeCode === 'changed' || safeCode === 'SPAN_CHANGED') {
    base = `Phase compaction was deferred because the session changed or was busy (${safeCode}).`;
  } else if (
    safeCode === 'UNSUPPORTED_REASONING_EFFORT' ||
    /STRUCTURE|EMPTY_SUMMARY|SUMMARY_INVALID|NOT_SMALLER|TOO_LARGE|MAX_TOKENS|SUMMARY_FOREIGN/.test(safeCode)
  ) {
    base = `Phase compaction summary output did not meet format or size checks (${safeCode}); original context stays unchanged.`;
  } else {
    base = `Phase compaction failed (${safeCode}); inspect local diagnostics before retrying.`;
  }
  return diag?.id ? `${base} Diagnostic ID: ${diag.id}.` : base;
}

export function registerCompactionTool(ctx,engine) {
  if(!engine.config.proactiveEnabled)return false;
  try {
    ctx.tools.register({
      name:COMPACTION_TOOL_NAME,
      description:'Compaction request. choice 必选: files(附files)或skip; 可选 tier/keepFrom. 不选不执行.',
      parameters:{type:'object',properties:{reason:{type:'string',description:'Why'},choice:{type:'string',enum:['files','skip']},files:{type:'array',items:{type:'string'},description:'paths'},tier:{type:'string',enum:['light','standard','heavy'],description:'8%|16%|24%'},keepFrom:{type:'string',description:'anchor'}},required:['reason','choice'],additionalProperties:false},
      output:{schema:{type:'string'},render:(_args,value)=>[{type:'text',text:value}]},
      timeoutMs:15000,
      execute:async(args,exec)=>JSON.stringify(await engine.proactive.request(exec?.agent,args?.reason,exec?.signal,args?.choice,args?.files,args?.tier,args?.keepFrom)),
    });
    return true;
  }catch(error){ctx.logger?.warn?.(`[compaction-weave] context_compact registration failed: ${error.message}`);return false;}
}

export class ProactiveCompaction {
  constructor(engine){this.engine=engine;this.pending=new WeakMap();}
  dispose(){this.pending=new WeakMap();}
  async request(agent,reason,signal,choice,files,tier,keepFrom){
    signal?.throwIfAborted?.();
    const session=agent?.session;
    if(!session)return {status:'unavailable',reason:'Requires an active agent session.'};
    if(!this.engine.config.proactiveEnabled)return {status:'disabled'};
    if(typeof reason!=='string'||!reason.trim()||reason.length>240)return {status:'invalid',reason:'Provide a phase reason of 1–240 characters.'};
    const pick=typeof choice==='string'?choice.trim().toLowerCase():'';
    if(pick!=='files'&&pick!=='skip')return {status:'need-choice',reason:'必须先选：choice="files"（列要注入的文件，同时给 files 数组）或 choice="skip"（跳过选文件，直接压缩、不注入文件）；不选不执行压缩。'};
    let fileList=[];
    if(pick==='files'){
      if(!Array.isArray(files)||files.filter(x=>typeof x==='string'&&x.trim()).length===0)return {status:'need-files',reason:'choice=files 时必须在 files 数组里给出要注入的文件路径（工作区相对路径），不选文件就不执行压缩。'};
      fileList=files.filter(x=>typeof x==='string'&&x.trim()).map(x=>x.trim());
    }
    const tierNorm=normalizeCompactTier(tier);
    if(tierNorm===undefined)return {status:'invalid',reason:'tier 只能是 light（深压 8%）/ standard（标准 16%）/ heavy（浅压 24%）'};
    let keepFromSeq=null;
    if(keepFrom!==undefined&&keepFrom!==null&&keepFrom!==''){
      if(typeof keepFrom!=='string'||!keepFrom.trim())return {status:'invalid',reason:'keepFrom 必须是非空文本（当前对话里的原文子串）'};
      const needle=keepFrom.trim(),snodes=session.surface?.nodes??[];
      for(let i=snodes.length-1;i>=0;i--){
        const seq=snodes[i],msg=session.deriveEventMessage?.(session.eventAt?.(seq));
        let text='';if(typeof msg?.content==='string')text=msg.content;else if(Array.isArray(msg?.content))text=msg.content.map((b)=>typeof b?.text==='string'?b.text:'').join('\n');
        if(text&&text.includes(needle)){keepFromSeq=seq;break;}
      }
      if(keepFromSeq===null)return {status:'invalid',reason:'keepFrom 文本在当前表面消息里找不到'};
    }
    const previous=this.pending.get(session);
    if(previous)return {status:'queued',requestId:previous.id,reason:'A request is already queued; do not call again.'};
    try { this.engine._restoreState(session); }
    catch (error) { return {status:'blocked',reason:'state_unavailable',code:safeSurfaceErrorCode(error,'STATE_UNAVAILABLE')}; }
    if(this.engine._stopped.has(this.engine._keyOf(session)))return {status:'blocked',reason:'Compaction is stopped after prior failures; inspect the error or use the manual command. AI requests do not reset it.'};
    const historyToolsOk = this.engine.historyToolsAvailableFor?.(agent ?? session) ?? Boolean(this.engine.historyToolsAvailable);
    if(!this.engine.config.archiveEnabled||!historyToolsOk)return {status:'blocked',reason:'Verified archives and history retrieval tools are required.'};
    const request={id:randomUUID(),reason:reason.trim(),choice:pick,files:fileList,tier:tierNorm,keepFrom:keepFromSeq,turn:inspectCompactionEntryState(session).openTurn};
    this.pending.set(session,request);
    return {status:'queued',requestId:request.id,reason:'Will run once at the next safe step after this tool batch. Wait for the context-compaction receipt; compaction has not happened yet.'};
  }
  receipt(session,request,result){
    this.engine._appendSync(session,'user/message',{
      id:randomUUID(),role:'user',source:{kind:COMPACTION_STATUS_KIND,requestId:request.id,status:result.status},
      content:[{type:'text',text:'Context compaction receipt: '+JSON.stringify({requestId:request.id,...result})+' This is engine status, not a new user instruction.'}],
    },{surfaceOp:'append'});
  }
  async consume(agent,signal,claimed=[]){
    const engine=this.engine,session=agent.session,request=this.pending.get(session);
    if(!request)return null;
    this.pending.delete(session); // Exactly one attempt, even if it fails or is cancelled.
    signal?.throwIfAborted?.();
    if(request.turn!==inspectCompactionEntryState(session).openTurn)return {status:'cancelled'};
    let outcome;
    const beforeNodes=[...session.surface.nodes];
    try {
      try { engine._restoreState(session); }
      catch (error) {
        outcome={status:'blocked',reason:'state_unavailable',code:safeSurfaceErrorCode(error,'STATE_UNAVAILABLE')};
        this.receipt(session,request,outcome);
        return outcome;
      }
      const policy=engine._resolvePolicy(agent);
      if(claimed.some(m=>(m.source?.kind==='user'||!m.source?.kind)&&!isSystemReminderOnly(m)&&!isReferencePrefixOnly(m))){
        outcome={status:'skipped',skipReason:'new-user-input',reason:'New user input arrived. Incorporate it before requesting another phase compaction.'};
      }else if(engine._stopped.has(engine._keyOf(session))){
        outcome={status:'blocked',reason:'Compaction is stopped; no AI retry was performed.'};
      }else if(engine._busy.has(session)){
        outcome={status:'skipped',skipReason:'compaction-busy',reason:'Another compaction is already active.'};
      }else{
        const measurement=await engine._measure(session),nodes=session.surface.nodes;
        let anchor=-1;
        let hasCheckpoint=false;
        for(let i=0;i<nodes.length;i++){
          const source=session.eventAt(nodes[i])?.data?.source;
          if(source?.kind==='compact-checkpoint'){anchor=i;hasCheckpoint=true;}
          else if(source?.kind===COMPACTION_STATUS_KIND&&['compacted','failed','partial'].includes(source.status))anchor=i;
        }
        // _measure normalizes node objects to sequence numbers and puts prices
        // in pricedBySeq. Keep both forms usable; absent prices are not zero work.
        const costs=new Map(measurement?.pricedBySeq??[]);
        for(const n of measurement?.nodes??[])if(typeof n==='object'&&Number.isFinite(n.tokens??n.heuristicTokens))costs.set(n.seq,n.tokens??n.heuristicTokens);
        const growth=nodes.slice(anchor+1).reduce((sum,seq)=>{
          const event=session.eventAt(seq),message=session.deriveEventMessage(event);
          if(isReferenceContextKind(message?.source?.kind)||isSystemReminderOnly(message)||isReferencePrefixOnly(message))return sum;
          if(message?.role==='assistant'&&message.content?.some(b=>b.type==='tool-call'&&b.name===COMPACTION_TOOL_NAME))return sum;
          if(event?.type==='tool/result'&&(event.sourceEventSeqs??[]).some(n=>session.eventAt(n)?.data?.name===COMPACTION_TOOL_NAME))return sum;
          return sum+(costs.get(seq)??estimateHostHeuristicMessage(message));
        },0);
        if(!measurement||measurement.totalTokens<policy.proactiveMinTokens){
          outcome={status:'skipped',skipReason:'below-min-tokens',reason:'Context is still small; keeping the existing cached prefix.',minimumTokens:policy.proactiveMinTokens};
        }else if(anchor>=0&&growth<policy.proactiveMinGrowthTokens){
          outcome={status:'skipped',skipReason:'insufficient-growth',reason:'Too little new material since the last checkpoint or attempt; keeping the cached prefix.',minimumNewTokens:policy.proactiveMinGrowthTokens};
        }else{
          let cacheRange=null;
          let cacheSkipReason=null;
          if(hasCheckpoint){
            if(policy.cachePreservePrefix===false){
              cacheSkipReason='cache-preserve-disabled';
            }else{
              const retainTokens=policy.retainTokens??Math.max(4096,Math.floor(measurement.totalTokens*policy.retainRatio));
              let traceReason=null;
              cacheRange=withStageTraceContext(
                {enabled:true,onEvent:(ev)=>{if(ev.stage==='selectCachePreservingRange'&&ev.reason)traceReason=ev.reason;}},
                ()=>selectCachePreservingRange(session,measurement,retainTokens,policy,undefined,{continuation:false}),
              );
              if(!cacheRange)cacheSkipReason=traceReason??'no-cache-preserving-range';
            }
          }
          if(Number.isFinite(request.keepFrom)&&!hasCheckpoint)cacheSkipReason='keep-from-needs-checkpoint';
          if(!cacheSkipReason&&cacheRange&&Number.isFinite(request.keepFrom)){
            const snodes=session.surface.nodes;
            const aIdx=snodes.indexOf(request.keepFrom);
            const sIdx=snodes.indexOf(cacheRange.start);
            const cEndIdx=snodes.indexOf(cacheRange.end);
            let eIdx=Math.min(cEndIdx,aIdx-1);
            for(;eIdx>=sIdx;eIdx--){
              if(eIdx===snodes.length-1)break;
              if(toolPairingBalancedBefore(session,snodes[eIdx+1]))break;
            }
            if(aIdx<0||sIdx<0||aIdx<=sIdx||eIdx<sIdx)cacheSkipReason='keep-from-too-early';
            else cacheRange={start:snodes[sIdx],end:snodes[eIdx]};
          }
          if(cacheSkipReason){
            const hasKeepFrom=Number.isFinite(request.keepFrom);
            const canFallbackFull=cacheSkipReason!=='cache-preserve-disabled'&&cacheSkipReason!=='keep-from-too-early'&&!hasKeepFrom;
            if(canFallbackFull){
              if(request.tier){try{session.__weaveCompactTier=request.tier;}catch{}try{engine.sessionState?.update?.(session.id,(s)=>({...(s||{}),compactTier:request.tier}));}catch{}}
              try{session.__weaveReinjectChoice={choice:request.choice??null,files:Array.isArray(request.files)?request.files:[]};}catch{}
              let fr;
              try{fr=await engine._compactManual(agent,signal,undefined,false,true,{strictIncremental:false,busyAlreadyHeld:true});}catch(err){fr={status:'failed',code:err?.code,reason:err?.message??String(err)};}finally{try{delete session.__weaveReinjectChoice;}catch{}}
              if(['partial','failed','skipped'].includes(fr?.status)){
                outcome=fr;
              }else if(fr){
                const seqs=Array.isArray(fr.shadowedSeqs)&&fr.shadowedSeqs.length>0?fr.shadowedSeqs:null;
                const committedRange=fr.range??(seqs?{start:seqs[0],end:seqs.at(-1)}:null);
                outcome={status:'compacted',compactionIds:fr.compactionIds??[fr.compactionId],...(committedRange?{range:committedRange}:{}),reason:'增量被挡（'+cacheSkipReason+'），已回退为全量压缩（重写旧检查点/合并）并提交。继续用 history 工具查旧证据。'};
              }else{
                outcome={status:'skipped',skipReason:cacheSkipReason,reason:'增量与全量压缩都无可用范围。'};
              }
            }else{
              outcome={status:'skipped',skipReason:cacheSkipReason,reason:cacheSkipReason==='keep-from-needs-checkpoint'?'keepFrom anchor needs an existing checkpoint (incremental range); skipped to avoid compacting past the anchor.':hasKeepFrom?'keepFrom anchor cannot be honored in this phase (no incremental range before it); skipped to avoid compacting past the anchor.':cacheSkipReason==='cache-preserve-disabled'?'Prefix cache preservation is disabled for this route; skipping proactive incremental compaction.':'keepFrom anchor is too early: there is no balanced, shrinkable range before it.'};
            }
          }else{
            if(request.tier){try{session.__weaveCompactTier=request.tier;}catch{}try{engine.sessionState?.update?.(session.id,(s)=>({...(s||{}),compactTier:request.tier}));}catch{}}
            try{session.__weaveReinjectChoice={choice:request.choice??null,files:Array.isArray(request.files)?request.files:[]};}catch{}
            const compactOpts={...(cacheRange?{explicitRange:cacheRange}:{}),strictIncremental:true};
            let result;
            try{result=await engine._compactManual(agent,signal,undefined,false,true,compactOpts);}finally{try{delete session.__weaveReinjectChoice;}catch{}}
            if(['partial','failed','skipped'].includes(result?.status)){
              outcome=result;
            }else if(result){
              const seqs=Array.isArray(result.shadowedSeqs)&&result.shadowedSeqs.length>0?result.shadowedSeqs:null;
              const committedRange=result.range??(seqs?{start:seqs[0],end:seqs.at(-1)}:cacheRange??null);
              outcome={
                status:'compacted',
                compactionIds:result.compactionIds??[result.compactionId],
                ...(committedRange?{range:committedRange}:{}),
                reason:'Compaction committed incrementally after archiving and validation. Continue from the checkpoint; use history tools for exact earlier evidence.',
              };
            }else{
              outcome={status:'skipped',skipReason:'no-incremental-range',reason:'No balanced, shrinkable earlier span is available.'};
            }
          }
        }
      }
    }catch(error){
      if(signal?.aborted||error.name==='AbortError'||error.code==='ABORTED')throw error;
      await engine.diagnostics.capture(session,error,{trigger:'proactive'});
      const beforeNodeSet=new Set(beforeNodes);
      const changed=session.surface.nodes.some(seq=>!beforeNodeSet.has(seq)&&session.eventAt(seq)?.data?.source?.kind==='compact-checkpoint');
      const diag=diagnosticFor(error);
      engine.log('warn',`proactive compaction failed: ${failureExplanation(error)}${diagnosticText(error)}`);
      const safeCode=safeSurfaceErrorCode(error);
      const partialSeqs=changed&&Array.isArray(error?.shadowedSeqs)&&error.shadowedSeqs.length>0?error.shadowedSeqs:null;
      outcome={
        status:changed?'partial':'failed',
        code:safeCode,
        ...(changed&&Array.isArray(error?.compactionIds)?{compactionIds:error.compactionIds}:{}),
        ...(partialSeqs?{range:{start:partialSeqs[0],end:partialSeqs.at(-1)}}:{}),
        ...(diag?.id?{diagnosticId:diag.id}:{}),
        reason:surfaceFailureReason(error,safeCode,diag),
      };
      if(error.code==='RECOVERY_REQUIRED'||engine._recoveryBlocked.has(engine._keyOf(session)))throw error;
    }
    this.receipt(session,request,outcome);
    return outcome;
  }
}
