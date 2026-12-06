/**
 * 后台增量批处理任务：
 * - organize：拉取 GitHub 公开仓库列表，仅对新增或失败项调用 LLM 分类；
 * - enrich：仅对尚未生成 AI 详细说明（detailsVersion !== 1）的仓库补全分析；
 * - 均支持单条实时落盘，以及连续失败 3 次自动熔断暂停。
 */
import { listRepositories,fetchReadme,classify,metadata,safeError,hasLlmAuth,isLocalBaseUrl } from './lib.mjs';
import { detailedAnalysis } from './ai.mjs';
import { logError } from './logger.mjs';
const fail=message=>{const error=new Error(message);error.safeMessage=message;throw error;};
function cooldown(ms, signal) {
  if (!ms || signal?.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener?.('abort', () => { clearTimeout(t); resolve(); }, { once: true });
  });
}
export async function organize({store,config,job,signal=null,list=listRepositories,readme=fetchReadme,classifyRepo=classify}) {
  job.phase='正在从 GitHub 获取最新仓库列表';job.githubRequests=[];
  const repos=await list(config.username,config.githubToken,fetch,'https://api.github.com',entry=>{
    job.githubRequests.push(entry);
    console.log(`[GitHub sync] ${entry.requestedAt} GET ${entry.url} -> ${entry.status??'网络失败'}${entry.requestId?' request-id='+entry.requestId:''}`);
  });
  if(signal?.aborted||job.cancelled){job.phase='已取消';return;}
  job.githubCheckedAt=new Date().toISOString();job.dataSource='github';job.total=repos.length;
  const pending=repos.filter(r=>store.get(config.username,r.id)?.classificationStatus!=='done');job.skipped=repos.length-pending.length;job.pending=pending.length;
  store.sync(config.username,repos.map(metadata),new Date().toISOString());
  if(pending.length&&(!hasLlmAuth(config)||!config.model))fail(`发现 ${pending.length} 个待整理仓库，已存入 SQLite。请先配置 LLM 模型（云端服务还需 Key）。`);
  let consecutive=0;
  const localPauseMs=classifyRepo===classify&&isLocalBaseUrl(config.baseUrl)?1500:0;
  for(const [i,repo]of pending.entries()){
    if(signal?.aborted||job.cancelled){job.phase='已取消';job.current='';job.stream=null;return;}
    if(i>0&&localPauseMs)await cooldown(localPauseMs,signal);
    if(signal?.aborted||job.cancelled){job.phase='已取消';job.current='';job.stream=null;return;}
    job.phase=`正在整理 ${i+1} / ${pending.length}`;job.current=repo.name;job.stream=null;
    try{const doc=await readme(repo,config.githubToken);const result=await classifyRepo(repo,doc,config,fetch,p=>{job.stream=p;},signal);if(signal?.aborted||job.cancelled){job.phase='已取消';return;}store.upsert(config.username,{id:repo.id,...result,readmeText:doc.text,readmeStatus:doc.status,classificationStatus:'done',classifiedAt:new Date().toISOString(),source:'llm',error:null});job.succeeded++;consecutive=0;}
    catch(error){if(signal?.aborted||job.cancelled){job.phase='已取消';job.current='';job.stream=null;return;}const msg=safeError(error);logError('job.organize',msg,{repo:repo.full_name||repo.name,detail:error?.message});store.upsert(config.username,{id:repo.id,classificationStatus:'failed',error:msg});job.failed++;consecutive++;}
    if(consecutive>=3)fail('连续 3 个仓库失败，已暂停。完成结果已保存，修正配置后重试。');
  }
  job.phase=pending.length?'整理完成':'没有新增仓库，已全部跳过';job.current='';job.stream=null;
}
export async function enrich({store,config,job,onlyIds,signal=null,readme=fetchReadme,analyze=detailedAnalysis}) {
  if(!hasLlmAuth(config)||!config.model)fail('请先配置 LLM 模型（云端服务还需 Key），再补全详细说明。');
  const repos=store.list(config.username), ids=onlyIds?new Set(onlyIds):null;
  const pending=repos.filter(r=>(!ids||ids.has(r.id))&&r.detailsVersion!==1);job.total=pending.length;job.skipped=repos.length-pending.length;
  let consecutive=0;
  const localPauseMs=analyze===detailedAnalysis&&isLocalBaseUrl(config.baseUrl)?1500:0;
  for(const [i,repo]of pending.entries()){
    if(signal?.aborted||job.cancelled){job.phase='已取消';job.current='';job.stream=null;return;}
    if(i>0&&localPauseMs)await cooldown(localPauseMs,signal);
    if(signal?.aborted||job.cancelled){job.phase='已取消';job.current='';job.stream=null;return;}
    job.phase=`补全中文详细说明 ${i+1} / ${pending.length}`;job.current=repo.name;job.stream=null;
    try{const doc=repo.readmeText?{text:repo.readmeText,status:'ok'}:await readme({full_name:repo.fullName},config.githubToken);const details=await analyze(repo,doc,config,fetch,p=>{job.stream=p;},signal);if(signal?.aborted||job.cancelled){job.phase='已取消';return;}
      store.upsert(config.username,{id:repo.id,...details,detailsVersion:1,detailsSource:'llm',detailsAt:new Date().toISOString(),readmeText:doc.text,readmeStatus:doc.status,detailError:null});job.succeeded++;consecutive=0;
    }catch(error){if(signal?.aborted||job.cancelled){job.phase='已取消';job.current='';job.stream=null;return;}const msg=safeError(error);logError('job.enrich',msg,{repo:repo.fullName||repo.name,detail:error?.message});store.upsert(config.username,{id:repo.id,detailError:msg});job.failed++;consecutive++;}
    if(consecutive>=3)fail('连续 3 条详细说明生成失败，已暂停。已有说明与分类保留。');
  }
  job.phase=pending.length?'中文详细说明补全完成':'详细说明已完整，全部跳过';job.current='';job.stream=null;
}
