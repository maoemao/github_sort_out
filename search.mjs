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
export async function searchRepositories({store,account,query,filters={},config={},ask=askRepositories}) {
  query=String(query||'').trim();
  if(query.length>3000){const error=new Error();error.safeMessage='搜索内容最多 3000 个字符。';throw error;}
  const scope={...filters};delete scope.q;delete scope.limit;
  const local=()=>store.search(account,{...scope,q:query});
  const plain=(reason)=>({...local(),answer:'',sources:[],mode:'本地搜索 · SQLite',engine:'local',warnings:reason?[reason]:[],query});
  if(!query)return {...plain(),mode:'全部仓库 · SQLite'};
  if(!hasLlmAuth(config))return plain('未设置 LLM Key，已自动使用本地搜索。');
  if(!config.model)return plain('未设置 LLM 模型，已自动使用本地搜索。');
  try{
    const result=await ask({store,account,question:query,filters:scope,config});
    const exact=local(), seen=new Set(),items=[];
    for(const id of [...result.sources.map(s=>s.repoId),...exact.items.map(r=>r.id)]){
      if(seen.has(id))continue;const repo=store.get(account,id);if(repo){seen.add(id);items.push(repo);}
    }
    return {...result,query,items,total:items.length,engine:'rag',mode:result.mode.includes('向量')?'Hybrid RAG · 全文 + 向量':'RAG · 全文检索（未启用向量）'};
  }catch(error){
    // 不回显服务异常，避免服务商错误内容夹带 Key 或其他请求资料；服务端日志做脱敏记录便于排障。
    logError('search.rag','RAG 检索异常，已自动降级为本地搜索',{query:query.slice(0,200),detail:error?.safeMessage||error?.message});
    return plain('模型服务暂不可用，已自动降级为本地搜索。');
  }
}
