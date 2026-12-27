import assert from 'node:assert/strict';
import {mkdtemp} from 'node:fs/promises';import {tmpdir} from 'node:os';import {join} from 'node:path';
import {WeaveCompactionEngine} from '../lib/engine.js';import {resolveConfig} from '../lib/config.js';
import {registerCompactionTool,COMPACTION_ALL_TOOL_NAME} from '../lib/proactive.js';
const rows=[];async function test(name,fn){try{await fn();rows.push({name,pass:true});}catch(e){rows.push({name,pass:false,error:e.message,stack:e.stack});}}
async function fixture(config={}){
 const events=[],surface={nodes:[],replaceGeneration:0},hooks=new Map(),signal=new AbortController();let tokens=20000,calls=0,nextCalls=0;
 const session={id:'phase',surface,get seq(){return events.length;},eventAt:i=>events[i],snapshotEvents:()=>events,deriveEventMessage:e=>e?.type==='assistant/message'?e.data.message:e?.data,
 append(type,data,options={}){const e={seq:events.length,type,data};events.push(e);if(options.surfaceOp==='append')surface.nodes.push(e.seq);return e;}};
 session.append('turn/start',{turn:0});session.append('user/message',{role:'user',source:{kind:'user'},content:[{type:'text',text:'task'}]},{surfaceOp:'append'});
 const ctx={on:(n,f)=>hooks.set(n,f),provide(){},logger:{warn(){},info(){}}};
 const engine=new WeaveCompactionEngine(ctx,resolveConfig({auto:false,archiveDir:join(await mkdtemp(join(tmpdir(),'weave-phase-')),'history'),...config}).config);engine.historyToolsAvailable=true;engine.recoverPending=async()=>({recovered:0});
 engine._measure=async()=>({totalTokens:tokens,nodes:surface.nodes.map(seq=>({seq,tokens:tokens/surface.nodes.length}))});
 engine._compactManual=async(_a,_s,_id,cont,proactive)=>{assert.equal(cont,false);assert.equal(proactive,true);calls++;return {compactionId:'c1'};};
 const agent={session,runMaintenance:fn=>fn(new AbortController().signal)};let tool;const toolMap={};registerCompactionTool({tools:{register(spec){toolMap[spec.name]=spec;if(spec.name==='context_compact')tool=spec;}}},engine);
 const request=(reason='Stage one complete')=>tool.execute({reason,choice:'skip'},{agent,signal:signal.signal});
 const step=(messages=[])=>hooks.get('agent/pre-step')({agent,signal:signal.signal,messages},async()=>{nextCalls++;return {kind:'enter'};});
 return {engine,session,events,agent,tool,toolMap,hooks,request,step,signal,set tokens(n){tokens=n;},get calls(){return calls;},get nextCalls(){return nextCalls;}};
}
await test('queued-not-completed-inside-running-tool',async()=>{const f=await fixture();assert.equal(JSON.parse(await f.request()).status,'queued');assert.equal(f.calls,0);await f.step();assert.equal(f.calls,1);assert.equal(f.session.eventAt(f.session.surface.nodes.at(-1)).data.source.status,'compacted');assert.equal(f.nextCalls,1);});
await test('duplicate-tool-requests-coalesce-and-run-once',async()=>{const f=await fixture();const a=JSON.parse(await f.request()),b=JSON.parse(await f.request());assert.equal(a.requestId,b.requestId);await f.step();await f.step();assert.equal(f.calls,1);});
await test('small-context-keeps-prefix-with-zero-model-calls',async()=>{const f=await fixture();f.tokens=100;const old=JSON.stringify(f.events);await f.request();await f.step();assert.equal(f.calls,0);assert.equal(JSON.stringify(f.events.slice(0,-1)),old);assert.equal(f.events.at(-1).data.source.status,'skipped');});
await test('little-new-material-after-attempt-is-skipped',async()=>{const f=await fixture();await f.request();await f.step();await f.request();await f.step();assert.equal(f.calls,1);assert.equal(f.events.at(-1).data.source.status,'skipped');});
await test('failed-attempt-does-not-loop-or-claim-success',async()=>{const f=await fixture();let count=0;f.engine._compactManual=async()=>{count++;throw Object.assign(new Error('bad output'),{code:'CONSTRAINT_LOST'});};await f.request();await f.step();assert.equal(f.events.at(-1).data.source.status,'failed');await f.request();await f.step();assert.equal(count,1);});
await test('circuit-breaker-is-not-reset-by-tool',async()=>{const f=await fixture();f.engine.sessionState.update('phase',s=>({...s,failures:3,stopped:true}));assert.equal(JSON.parse(await f.request()).status,'blocked');await f.step();assert.equal(f.calls,0);assert.equal(f.engine.sessionState.read('phase').failures,3);});
await test('new-user-input-takes-precedence',async()=>{const f=await fixture();await f.request();await f.step([{source:{kind:'user'},content:[{type:'text',text:'Cancel previous task.'}]}]);assert.equal(f.calls,0);assert.equal(f.events.at(-1).data.source.status,'skipped');});
await test('aborted-tool-does-not-queue-work',async()=>{const f=await fixture();f.signal.abort();await assert.rejects(f.request());assert.equal(f.calls,0);});
await test('turn-change-cancels-stale-request',async()=>{const f=await fixture();await f.request();f.session.append('turn/end',{turn:0});f.session.append('turn/start',{turn:1});await f.step();assert.equal(f.calls,0);});
await test('requires-archive-and-history-tools',async()=>{const f=await fixture();f.engine.historyToolsAvailable=false;assert.equal(JSON.parse(await f.request()).status,'blocked');});
await test('explicit-configuration-can-disable-ai-entry',async()=>{const f=await fixture({proactiveEnabled:false});assert.equal(f.tool,undefined);});
await test('missing-agent-and-invalid-reason-are-clear',async()=>{const f=await fixture();assert.equal(JSON.parse(await f.tool.execute({reason:'done'},{})).status,'unavailable');assert.equal(JSON.parse(await f.request('')).status,'invalid');});
await test('no-idle-maintenance-reentry',async()=>{const f=await fixture();f.agent.runMaintenance=()=>assert.fail('tool must not enter idle maintenance');await f.request();await f.step();assert.equal(f.calls,1);});
await test('native-normalized-meter-recognizes-new-phase-growth',async()=>{
 const f=await fixture();await f.request();await f.step();assert.equal(f.calls,1);
 f.session.append('assistant/message',{message:{role:'assistant',content:[{type:'text',text:'Verified new phase evidence. '.repeat(3000)}]}},{surfaceOp:'append'});
 f.engine.ctx.tokenMeter={measure:()=>({totalTokens:32000,nodes:f.session.surface.nodes.map(seq=>({seq,tokens:8000,heuristicTokens:8000}))})};
 f.engine._measure=WeaveCompactionEngine.prototype._measure;await f.request();await f.step();assert.equal(f.calls,2);assert.equal(f.events.at(-1).data.source.status,'compacted');
});
await test('native-normalized-meter-still-skips-tiny-growth',async()=>{
 const f=await fixture();await f.request();await f.step();
 f.session.append('assistant/message',{message:{role:'assistant',content:[{type:'text',text:'Small update.'}]}},{surfaceOp:'append'});
 f.engine.ctx.tokenMeter={measure:()=>({totalTokens:32000,nodes:f.session.surface.nodes.map(seq=>({seq,tokens:20,heuristicTokens:20}))})};
 f.engine._measure=WeaveCompactionEngine.prototype._measure;await f.request();await f.step();assert.equal(f.calls,1);assert.equal(f.events.at(-1).data.source.status,'skipped');
});
await test('skipped-phase-still-runs-pressure-check-on-same-step',async()=>{
 const f=await fixture({auto:true});let pressure=0;f.engine.compactIfNeeded=async()=>{pressure++;return null;};f.engine._guardRequestBudget=async()=>{};f.tokens=100;
 await f.request();await f.step();assert.equal(f.calls,0);assert.equal(pressure,1);assert.equal(f.nextCalls,1);
});
await test('failed-phase-does-not-trigger-an-immediate-paid-retry',async()=>{
 const f=await fixture({auto:true});let pressure=0;f.engine.compactIfNeeded=async()=>{pressure++;};f.engine._guardRequestBudget=async()=>{};f.engine._compactManual=async()=>{throw new Error('controlled failure');};
 await f.request();await f.step();assert.equal(pressure,0);assert.equal(f.events.at(-1).data.source.status,'failed');
});
await test('keep-from-without-checkpoint-is-skipped',async()=>{
 const f=await fixture();
 const out=JSON.parse(await f.tool.execute({reason:'Stage one complete',choice:'skip',keepFrom:'task'},{agent:f.agent,signal:f.signal.signal}));
 assert.equal(out.status,'queued');await f.step();
 assert.equal(f.calls,0);assert.equal(f.events.at(-1).data.source.status,'skipped');
});
await test('keep-from-seq-zero-is-not-treated-as-absent',async()=>{
 const f=await fixture({retainTokens:999999});
 f.events[0]={seq:0,type:'user/message',data:{role:'user',source:{kind:'user'},content:[{type:'text',text:'anchor marker'}]}};
 f.session.surface.nodes.unshift(0);
 f.session.append('user/message',{role:'user',source:{kind:'compact-checkpoint'},content:[{type:'text',text:'checkpoint'}]},{surfaceOp:'append'});
 f.session.append('assistant/message',{message:{role:'assistant',content:[{type:'text',text:'fresh work after checkpoint'}]}},{surfaceOp:'append'});
 const out=JSON.parse(await f.tool.execute({reason:'Stage one complete',choice:'skip',keepFrom:'anchor marker'},{agent:f.agent,signal:f.signal.signal}));
 assert.equal(out.status,'queued');await f.step();
 assert.equal(f.calls,0);assert.equal(f.events.at(-1).data.source.status,'skipped');
});
await test('compact-all-tool-registers-with-guiding-chinese-description',async()=>{const f=await fixture();const t=f.toolMap[COMPACTION_ALL_TOOL_NAME];assert.ok(t,'all tool registered');assert.match(t.description,/全量压缩/);assert.match(t.description,/尽量不要用/);assert.match(t.description,/优先走 context_compact 增量/);assert.equal(typeof t.output?.render,'function');});
await test('compact-all-queues-until-turn-end-and-coalesces',async()=>{const f=await fixture();const call=(r)=>f.toolMap[COMPACTION_ALL_TOOL_NAME].execute({reason:r},{agent:f.agent,signal:f.signal.signal}).then(JSON.parse);const a=await call('全量');const b=await call('全量');assert.equal(a.status,'queued');assert.equal(a.requestId,b.requestId);assert.equal(f.calls,0);});
await test('consumeFull-runs-compactNow-fullFold-and-writes-receipt',async()=>{const f=await fixture();let got=null;f.engine._compactManual=async(_a,_s,_id,cont,proactive,opts)=>{got={cont,proactive,opts};return {compactionId:'cfull',compactionIds:['cfull'],shadowedSeqs:[1,2]};};const q=JSON.parse(await f.toolMap[COMPACTION_ALL_TOOL_NAME].execute({reason:'全量'},{agent:f.agent,signal:f.signal.signal}));assert.equal(q.status,'queued');const res=await f.engine.proactive.consumeFull(f.session,f.agent);assert.equal(res.status,'compacted');assert.ok(got);assert.equal(got.proactive,false);assert.equal(got.opts.fullFold,true);const rec=f.events.at(-1);assert.equal(rec.data.source.kind,'weave-compaction-status');assert.match(rec.data.content[0].text,/上下文压缩回执/);});
await test('turn-end-does-not-consume-full-until-agent-idle',async()=>{const f=await fixture();let called=0;f.engine._compactManual=async()=>{called++;return {compactionId:'cfull'};};const se=f.hooks.get('session/event'),st=f.hooks.get('agent/status');assert.equal(typeof se,'function');assert.equal(typeof st,'function');await f.toolMap[COMPACTION_ALL_TOOL_NAME].execute({reason:'全量'},{agent:f.agent,signal:f.signal.signal});f.engine._agentBySession.set(f.session,f.agent);const ev=f.session.append('turn/end',{turn:0,reason:{kind:'completed'}});se(f.session,ev);await new Promise(r=>setTimeout(r,20));assert.equal(called,0,'turn/end 时 agent 尚未回到 idle，不应当场跑 maintenance（会 busy）');st({agent:f.agent,status:'idle'});await new Promise(r=>setTimeout(r,20));assert.equal(called,1,'agent/status idle 才触发全量压缩');});
await test('agent-idle-without-full-request-is-noop',async()=>{const f=await fixture();const st=f.hooks.get('agent/status');assert.equal(typeof st,'function');st({agent:f.agent,status:'idle'});await new Promise(r=>setTimeout(r,10));assert.equal(f.calls,0);});
await test('full-fold-disabled-with-tool',async()=>{const f=await fixture({proactiveEnabled:false});assert.equal(f.tool,undefined);assert.equal(f.toolMap[COMPACTION_ALL_TOOL_NAME],undefined);});
await test('turn-end-error-drops-full-request',async()=>{const f=await fixture();let called=0;f.engine._compactManual=async()=>{called++;return {compactionId:'cfull'};};const handler=f.hooks.get('session/event');await f.toolMap[COMPACTION_ALL_TOOL_NAME].execute({reason:'全量'},{agent:f.agent,signal:f.signal.signal});f.engine._agentBySession.set(f.session,f.agent);const ev=f.session.append('turn/end',{turn:0,reason:{kind:'error'}});handler(f.session,ev);await new Promise(r=>setTimeout(r,10));assert.equal(called,0);const res=await f.engine.proactive.consumeFull(f.session,f.agent);assert.equal(res,null);});
await test('receipt-includes-estimated-context-from-host-token-meter',async()=>{
  const f=await fixture();
  f.engine.ctx.tokenMeter={measure:async()=>({totalTokens:12000})};
  f.session.requestContext=()=>({contextWindow:1000000});
  f.engine._compactManual=async()=>({compactionId:'c1',compactionIds:['c1']});
  await f.toolMap[COMPACTION_ALL_TOOL_NAME].execute({reason:'全量'},{agent:f.agent,signal:f.signal.signal});
  const res=await f.engine.proactive.consumeFull(f.session,f.agent);
  assert.equal(res.status,'compacted');
  const text=f.events.at(-1).data.content[0].text;
  const m=/上下文压缩回执：(\{.*\})（这是引擎状态/.exec(text);
  assert.ok(m,'receipt JSON parseable: '+text);
  const j=JSON.parse(m[1]);
  assert.deepEqual(j.estimatedContext,{usedTokens:12000,contextWindow:1000000,usedPercent:1.2});
});
await test('receipt-omits-estimated-context-when-token-meter-missing',async()=>{
  const f=await fixture();
  f.engine._compactManual=async()=>({compactionId:'c1',compactionIds:['c1']});
  await f.toolMap[COMPACTION_ALL_TOOL_NAME].execute({reason:'全量'},{agent:f.agent,signal:f.signal.signal});
  await f.engine.proactive.consumeFull(f.session,f.agent);
  const text=f.events.at(-1).data.content[0].text;
  assert.equal(text.includes('estimatedContext'),false);
  assert.ok(text.includes('上下文压缩回执：'));
});
console.log(JSON.stringify({passed:rows.filter(r=>r.pass).length,failed:rows.filter(r=>!r.pass).length,results:rows},null,2));if(rows.some(r=>!r.pass))process.exitCode=1;
