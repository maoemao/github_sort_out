/**
 * 统一搜索入口：
 * - 空查询返回全部/筛选列表；
 * - 未配置 LLM Key 或模型名时自动走 SQLite 本地搜索；
 * - 配置完整时走 RAG，并将语义召回与字面匹配仓库合并去重；模型异常时安全降级为本地搜索。
 */
import { askRepositories } from './ai.mjs';
import { hasLlmAuth } from './lib.mjs';
import { logError } from './logger.mjs';

// 一个入口负责选择检索模式；无 Key 的路径不触碰聊天或 Embedding 服务。
export async function searchRepositories({store,account,query,filters={},config={},ask=askRepositories,onTrace=null}) {
  query=String(query||'').trim();
  if(query.length>3000){const error=new Error();error.safeMessage='搜索内容最多 3000 个字符。';throw error;}
  const scope={...filters};delete scope.q;delete scope.limit;
  const local=()=>store.search(account,{...scope,q:query});
  const plain=(reason,priorTrace=[])=>{
    const t0=Date.now();
    const res=local();
    const trace=query?[...priorTrace,{step:priorTrace.length+1,stage:'local',title:'SQLite 本地全字段检索',status:'done',durationMs:Date.now()-t0,summary:`命中 ${res.total} 个仓库${reason?`（${reason}）`:''}`,detail:{query,filters:scope,matched:res.total}}]:[];
    if(trace.length)onTrace?.(trace);
    const items=query?res.items.map(repo=>({...repo,_match:{group:'db',aiPicked:false,dbMatched:true,usedInAnswer:false,reranked:false,inContext:false,matchedBy:['数据库关键词'],similarity:null}})):res.items;
    return {...res,items,answer:'',sources:[],mode:'本地搜索 · SQLite',engine:'local',warnings:reason?[reason]:[],query,trace};
  };
  if(!query)return {...plain(),mode:'全部仓库 · SQLite'};
  if(!hasLlmAuth(config))return plain('未设置 LLM Key，已自动使用本地搜索。');
  if(!config.model)return plain('未设置 LLM 模型，已自动使用本地搜索。');
  let latestTrace=[];
  const forwardTrace=t=>{latestTrace=t;onTrace?.(t);};
  try{
    const result=await ask({store,account,question:query,filters:scope,config,onTrace:forwardTrace});
    const exact=local(), exactSet=new Set(exact.items.map(r=>r.id));
    const candMap=new Map((result.candidates||[]).map(c=>[c.repoId,c]));
    const sourceSet=new Set((result.sources||[]).map(s=>s.repoId));
    const citedSet=new Set((result.sources||[]).filter(s=>s.used).map(s=>s.repoId));
    const hasRerank=(result.candidates||[]).some(c=>c.reranked);
    const hasCitations=citedSet.size>0||(result.candidates||[]).some(c=>c.usedInAnswer);
    const seen=new Set(), aiItems=[], dbItems=[];
    const orderedIds=[...(result.sources||[]).map(s=>s.repoId),...(result.candidates||[]).map(c=>c.repoId),...exact.items.map(r=>r.id)];
    for(const id of orderedIds){
      if(seen.has(id))continue;const repo=store.get(account,id);
      if(!repo)continue;
      seen.add(id);
      const info=candMap.get(id);
      const usedInAnswer=citedSet.has(id)||!!info?.usedInAnswer;
      const reranked=!!info?.reranked;
      const inContext=sourceSet.has(id)||!!info?.inContext;
      // 当未触发重排（候选≤6）且模型已明确引用部分来源时，仅把模型实际引用的归入 AI 筛查，未被模型采用的背景上下文自动落入数据库补充区，无需强行调低重排阈值。
      const aiPicked=hasRerank?(usedInAnswer||reranked):hasCitations?usedInAnswer:inContext;
      const dbMatched=exactSet.has(id);
      const matchedBy=info?.matchedBy?[...info.matchedBy]:[];
      if(dbMatched&&!matchedBy.includes('字面'))matchedBy.push('字面');
      const enriched={
        ...repo,
        _match:{
          group:aiPicked?'ai':'db',
          aiPicked,
          dbMatched:aiPicked?dbMatched:true,
          usedInAnswer,
          reranked,
          inContext,
          matchedBy,
          similarity:info?.similarity??null,
        }
      };
      if(aiPicked)aiItems.push(enriched);
      else dbItems.push(enriched);
    }
    // AI 筛查组内部优先展示「回答引用」→「重排精选」→「送入模型上下文」；数据库补充组优先展示关键词精确命中项。
    aiItems.sort((a,b)=>(Number(b._match.usedInAnswer)-Number(a._match.usedInAnswer))||(Number(b._match.reranked)-Number(a._match.reranked)));
    dbItems.sort((a,b)=>Number(exactSet.has(b.id))-Number(exactSet.has(a.id)));
    const items=[...aiItems,...dbItems];
    return {...result,query,items,total:items.length,aiCount:aiItems.length,dbCount:dbItems.length,engine:'rag',mode:result.mode.includes('向量')?'Hybrid RAG · 全文 + 向量':'RAG · 全文检索（未启用向量）'};
  }catch(error){
    // 不回显服务异常，避免服务商错误内容夹带 Key 或其他请求资料；服务端日志做脱敏记录便于排障。
    logError('search.rag','RAG 检索异常，已自动降级为本地搜索',{query:query.slice(0,200),detail:error?.safeMessage||error?.message});
    return plain('模型服务暂不可用，已自动降级为本地搜索。',latestTrace);
  }
}
