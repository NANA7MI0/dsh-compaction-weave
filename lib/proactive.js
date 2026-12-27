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

// 压缩完成后估算「真实上下文」：沿用原版 dsh-context-truth 的口径——直接读宿主 tokenMeter.measure(session).totalTokens
// （provider 用量基线 + 当前 surface 的增减），窗口取 requestContext().contextWindow（读不到再由 contextPressure 投影补）。
async function estimateContextAfterCompaction(engine,session){
  try{
    const meter=engine?.ctx?.tokenMeter;
    if(!meter||typeof meter.measure!=='function')return null;
    const m=await meter.measure(session);
    const used=Number.isFinite(m?.totalTokens)?m.totalTokens:(Number.isFinite(m?.total)?m.total:undefined);
    if(used===undefined)return null;
    let win;
    try{const rc=typeof session?.requestContext==='function'?session.requestContext():undefined;if(rc&&Number.isFinite(rc.contextWindow))win=rc.contextWindow;}catch{}
    if(win===undefined){
      try{const st=engine?.ctx?.sessionProjections?.stateOf?.(session,'contextPressure');if(st&&Number.isFinite(st.contextWindow))win=st.contextWindow;}catch{}
    }
    const out={usedTokens:used};
    if(Number.isFinite(win)&&win>0){out.contextWindow=win;out.usedPercent=Math.round(used/win*1000)/10;}
    return out;
  }catch{return null;}
}
export const COMPACTION_ALL_TOOL_NAME='context_compact_all';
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
    base = '阶段压缩被 weave/pre-compact 钩子取消；原上下文不变。';
  } else if (safeCode === 'RECOVERY_REQUIRED' || safeCode === 'commit' || safeCode === 'persistence') {
    base = `阶段压缩无法可靠提交或持久化（${safeCode}）；请先检查恢复状态再重试。`;
  } else if (
    safeCode === 'CONTEXT_WINDOW_EXCEEDED' ||
    safeCode === 'COMPACTION_INVALID_BUDGET' ||
    safeCode === 'COMPACTION_RETAIN_EXCEEDS_THRESHOLD' ||
    safeCode === 'SUMMARY_GROUP_TOO_LARGE' ||
    safeCode === 'COMPACTION_REQUEST_BUDGET_EXCEEDED'
  ) {
    base = `阶段压缩因上下文预算限制无法运行（${safeCode}）；原上下文不变。`;
  } else if (/TIMEOUT/.test(safeCode)) {
    base = `阶段压缩等待摘要目标超时（${safeCode}）；原上下文不变。`;
  } else if (/CONSTRAINT|COVERAGE|AUDIT|RETIRED_MEMORY|PROVENANCE|PROGRESS_FACT_CONFLICT/.test(safeCode)) {
    base = `阶段压缩未通过校验（${safeCode}）；未提交摘要。`;
  } else if (/CONTINUATION_|ARCHIVE_|STATE_|BACKUP_|CHECKPOINT_|TOOL_PAIRING|MEMORY_SOURCE/.test(safeCode)) {
    base = `阶段压缩因历史或状态无法核实而中止（${safeCode}）；原上下文不变。`;
  } else if (safeCode === 'busy' || safeCode === 'changed' || safeCode === 'SPAN_CHANGED') {
    base = `阶段压缩因会话变更或忙而被推迟（${safeCode}）。`;
  } else if (
    safeCode === 'UNSUPPORTED_REASONING_EFFORT' ||
    /STRUCTURE|EMPTY_SUMMARY|SUMMARY_INVALID|NOT_SMALLER|TOO_LARGE|MAX_TOKENS|SUMMARY_FOREIGN/.test(safeCode)
  ) {
    base = `阶段压缩摘要输出未通过格式或大小检查（${safeCode}）；原上下文不变。`;
  } else {
    base = `阶段压缩失败（${safeCode}）；请先看本地诊断再重试。`;
  }
  return diag?.id ? `${base} Diagnostic ID: ${diag.id}.` : base;
}

export function registerCompactionTool(ctx,engine) {
  if(!engine.config.proactiveEnabled)return false;
  try {
    ctx.tools.register({
      name:COMPACTION_TOOL_NAME,
      description:'压缩请求。choice 必选：files（附文件清单）或 skip；可选 tier、keepFrom；不选不执行。压缩后检查点带 History archive 指针，可用 history_search / history_read 回查原文。',
      parameters:{type:'object',properties:{reason:{type:'string',description:'原因（1–240 字）。'},choice:{type:'string',enum:['files','skip']},files:{type:'array',items:{type:'string'},description:'要保留并重注入的文件路径。'},tier:{type:'string',enum:['light','standard','heavy'],description:'保留档位：light（深压 8%）/ standard（标准 16%）/ heavy（浅压 24%）。'},keepFrom:{type:'string',description:'原文锚点：只压它之前的内容。'}},required:['reason','choice'],additionalProperties:false},
      output:{schema:{type:'string'},render:(_args,value)=>[{type:'text',text:value}]},
      timeoutMs:15000,
      execute:async(args,exec)=>JSON.stringify(await engine.proactive.request(exec?.agent,args?.reason,exec?.signal,args?.choice,args?.files,args?.tier,args?.keepFrom)),
    });
    ctx.tools.register({
      name:COMPACTION_ALL_TOOL_NAME,
      description:'全量压缩请求：把当前会话此前全部历史折成一个检查点（含本来会被保留的热尾，等同 /compact --all）。尽量不要用——优先走 context_compact 增量压缩（缓存命中更高）；除非用户明确要求全量压缩。reason 必填（1–240 字）。请求只排队，在本回合结束、回复发出后执行；回执见随后的上下文压缩回执。',
      parameters:{type:'object',properties:{reason:{type:'string',description:'为什么现在要全量压缩（1–240 字）。'}},required:['reason'],additionalProperties:false},
      output:{schema:{type:'string'},render:(_args,value)=>[{type:'text',text:typeof value==='string'?value:String(value??'')}]},
      timeoutMs:15000,
      execute:async(args,exec)=>JSON.stringify(await engine.proactive.requestFull(exec?.agent,args?.reason,exec?.signal)),
    });
    return true;
  }catch(error){ctx.logger?.warn?.(`[compaction-weave] context_compact registration failed: ${error.message}`);return false;}
}

export class ProactiveCompaction {
  constructor(engine){this.engine=engine;this.pending=new WeakMap();this.fullPending=new WeakMap();}
  dispose(){this.pending=new WeakMap();this.fullPending=new WeakMap();}
  async request(agent,reason,signal,choice,files,tier,keepFrom){
    signal?.throwIfAborted?.();
    const session=agent?.session;
    if(!session)return {status:'unavailable',reason:'需要处于活动中的 agent 会话。'};
    if(!this.engine.config.proactiveEnabled)return {status:'disabled'};
    if(typeof reason!=='string'||!reason.trim()||reason.length>240)return {status:'invalid',reason:'请给出 1–240 字的阶段原因。'};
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
    if(previous)return {status:'queued',requestId:previous.id,reason:'已有请求排队，请勿重复调用。'};
    try { this.engine._restoreState(session); }
    catch (error) { return {status:'blocked',reason:'state_unavailable',code:safeSurfaceErrorCode(error,'STATE_UNAVAILABLE')}; }
    if(this.engine._stopped.has(this.engine._keyOf(session)))return {status:'blocked',reason:'先前失败后压缩已停止；请查看错误或用 /compact 手动命令。AI 请求不会重置它。'};
    const historyToolsOk = this.engine.historyToolsAvailableFor?.(agent ?? session) ?? Boolean(this.engine.historyToolsAvailable);
    if(!this.engine.config.archiveEnabled||!historyToolsOk)return {status:'blocked',reason:'需要已核验的归档与历史检索工具。'};
    const request={id:randomUUID(),reason:reason.trim(),choice:pick,files:fileList,tier:tierNorm,keepFrom:keepFromSeq,turn:inspectCompactionEntryState(session).openTurn};
    this.pending.set(session,request);
    return {status:'queued',requestId:request.id,reason:'会在本次工具批次后的下一个安全步骤执行一次。请等压缩回执；此刻尚未压缩。'};
  }
  async requestFull(agent,reason,signal){
    signal?.throwIfAborted?.();
    const session=agent?.session;
    if(!session)return {status:'unavailable',reason:'需要处于活动中的 agent 会话。'};
    if(!this.engine.config.proactiveEnabled)return {status:'disabled'};
    if(typeof reason!=='string'||!reason.trim()||reason.length>240)return {status:'invalid',reason:'请给出 1–240 字的阶段原因。'};
    const previous=this.fullPending.get(session);
    if(previous)return {status:'queued',requestId:previous.id,reason:'已有全量压缩请求排队，请勿重复调用。'};
    try { this.engine._restoreState(session); }
    catch (error) { return {status:'blocked',reason:'状态不可用',code:safeSurfaceErrorCode(error,'STATE_UNAVAILABLE')}; }
    if(this.engine._stopped.has(this.engine._keyOf(session)))return {status:'blocked',reason:'先前失败后压缩已停止；请查看错误或用 /compact 手动命令。AI 请求不会重置它。'};
    const historyToolsOk = this.engine.historyToolsAvailableFor?.(agent ?? session) ?? Boolean(this.engine.historyToolsAvailable);
    if(!this.engine.config.archiveEnabled||!historyToolsOk)return {status:'blocked',reason:'需要已核验的归档与历史检索工具。'};
    const request={id:randomUUID(),reason:reason.trim(),agent,turn:inspectCompactionEntryState(session).openTurn};
    this.fullPending.set(session,request);
    return {status:'queued',requestId:request.id,reason:'已排队：本回合结束后执行全量压缩（等同 /compact --all）；回执见随后的状态消息。'};
  }
  async consumeFull(session,agent=null){
    const request=this.fullPending.get(session);
    if(!request)return null;
    this.fullPending.delete(session);
    const engine=this.engine,a=agent??request.agent;
    if(!a||!session)return null;
    let outcome;
    try {
      engine._restoreState(session);
      if(engine._stopped.has(engine._keyOf(session))){outcome={status:'blocked',reason:'压缩已停止，未做 AI 重试。'};}
      else if(engine._busy.has(session)){outcome={status:'skipped',skipReason:'compaction-busy',reason:'另一个压缩正在进行中。'};}
      else {
        const result=await engine.compactNow(a,undefined,undefined,false,{fullFold:true});
        if(['partial','failed','skipped'].includes(result?.status))outcome=result;
        else if(result){
          const seqs=Array.isArray(result.shadowedSeqs)&&result.shadowedSeqs.length>0?result.shadowedSeqs:null;
          const committedRange=result.range??(seqs?{start:seqs[0],end:seqs.at(-1)}:null);
          outcome={status:'compacted',compactionIds:result.compactionIds??[result.compactionId],...(committedRange?{range:committedRange}:{}),reason:'已全量压缩（等同 /compact --all）。'};
        } else outcome={status:'skipped',skipReason:'no-full-fold-range',reason:'当前会话暂无可全量折叠的历史范围。'};
      }
    } catch (error) {
      if(error?.name==='AbortError'||error?.code==='ABORTED')throw error;
      await engine.diagnostics.capture(session,error,{trigger:'proactive'});
      const diag=diagnosticFor(error);
      engine.log('warn',`全量压缩失败：${failureExplanation(error)}${diagnosticText(error)}`);
      const safeCode=safeSurfaceErrorCode(error);
      outcome={status:'failed',code:safeCode,reason:surfaceFailureReason(error,safeCode,diag),...(diag?.id?{diagnosticId:diag.id}:{})};
    }
    await this.receipt(session,request,outcome);
    return outcome;
  }
  dropFull(session){this.fullPending.delete(session);}
  async receipt(session,request,result){
    let extra={};
    if(result&&result.status==='compacted'){
      const est=await estimateContextAfterCompaction(this.engine,session);
      if(est)extra={estimatedContext:est};
    }
    this.engine._appendSync(session,'user/message',{
      id:randomUUID(),role:'user',source:{kind:COMPACTION_STATUS_KIND,requestId:request.id,status:result.status},
      content:[{type:'text',text:'上下文压缩回执：'+JSON.stringify({requestId:request.id,...result,...extra})+'（这是引擎状态，不是新的用户指令。）'}],
    },{surfaceOp:'append'});
  }
  async consume(agent,signal,claimed=[]){
    const engine=this.engine,session=agent.session,request=this.pending.get(session);
    const fullRequest=this.fullPending.get(session);
    if(fullRequest&&fullRequest.turn!==inspectCompactionEntryState(session).openTurn)this.fullPending.delete(session);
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
        await this.receipt(session,request,outcome);
        return outcome;
      }
      const policy=engine._resolvePolicy(agent);
      if(claimed.some(m=>(m.source?.kind==='user'||!m.source?.kind)&&!isSystemReminderOnly(m)&&!isReferencePrefixOnly(m))){
        outcome={status:'skipped',skipReason:'new-user-input',reason:'有新的用户输入；请先处理，再申请下一次阶段压缩。'};
      }else if(engine._stopped.has(engine._keyOf(session))){
        outcome={status:'blocked',reason:'压缩已停止，未做 AI 重试。'};
      }else if(engine._busy.has(session)){
        outcome={status:'skipped',skipReason:'compaction-busy',reason:'另一个压缩正在进行中。'};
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
          outcome={status:'skipped',skipReason:'below-min-tokens',reason:'上下文还小；保留现有缓存前缀。',minimumTokens:policy.proactiveMinTokens};
        }else if(anchor>=0&&growth<policy.proactiveMinGrowthTokens){
          outcome={status:'skipped',skipReason:'insufficient-growth',reason:'自上次检查点或尝试以来新增内容太少；保留缓存前缀。',minimumNewTokens:policy.proactiveMinGrowthTokens};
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
              outcome={status:'skipped',skipReason:cacheSkipReason,reason:cacheSkipReason==='keep-from-needs-checkpoint'?'keepFrom 锚点需要已存在的检查点（增量区间）；已跳过，避免压过锚点。':hasKeepFrom?'此阶段无法按 keepFrom 锚点压缩（它之前没有增量区间）；已跳过，避免压过锚点。':cacheSkipReason==='cache-preserve-disabled'?'此路由已禁用前缀缓存保留；跳过主动增量压缩。':'keepFrom 锚点太早：它之前没有平衡且可收缩的区间。'};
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
                reason:'归档与校验后已增量提交压缩。从检查点继续；精确的早期证据可用 history 工具回查。',
              };
            }else{
              outcome={status:'skipped',skipReason:'no-incremental-range',reason:'没有平衡且可收缩的更早区间。'};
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
      engine.log('warn',`主动压缩失败：${failureExplanation(error)}${diagnosticText(error)}`);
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
    await this.receipt(session,request,outcome);
    return outcome;
  }
}
