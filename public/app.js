'use strict';
const $=id=>document.getElementById(id),esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
let catalog={items:[],categories:[],uses:[],stats:{}},config={},auth={authenticated:false,username:null},category='all',polling=false,timer,requestId=0,activeRepo=null,searchResult=null,submittedQuery='',searchRequest=0,searchBusy=false,jobRunning=false,lastConfigNotice='',requestedJobId=null,requestedJobRoute='',lastResultJobId=null;
function toast(message){$('toast').textContent=message;$('toast').hidden=false;clearTimeout(timer);timer=setTimeout(()=>$('toast').hidden=true,4500);}
async function api(route,options={}){const response=await fetch(route,{...options,headers:{'Content-Type':'application/json',...options.headers}});let data;try{data=await response.json();}catch{throw Error('本地服务响应异常，请检查终端。');}if(!response.ok)throw Error(data.error||`请求失败（${response.status}）`);return data;}
function isConfigNotice(message){return /(?:请先|先在配置|未设置|尚未配置|未配置).*(?:Key|模型|LLM|Embedding)/i.test(message||'');}
function date(value){return value?new Date(value).toLocaleString('zh-CN',{hour12:false}):'尚未同步';}
const opts=(values,current)=>values.map(v=>`<option${current===v?' selected':''}>${esc(v)}</option>`).join('');
function filters(){return {category,origin:$('origin').value,status:$('status').value,personalUse:$('personalUse').value,owner:$('owner').value,language:$('language').value,sort:$('sort').value};}
function fillChoices(){for(const [id,label,values]of [['owner','全部用户',catalog.choices.map(r=>r.owner)],['language','全部语言',catalog.choices.map(r=>r.language)],['personalUse','全部用途',catalog.uses]]){const current=$(id).value;$(id).innerHTML=`<option value="all">${label}</option>`+opts([...new Set(values)].sort(),current);if(![...$(id).options].some(o=>o.value===current))$(id).value='all';}}
const symbolPaths={
 all:'<rect x="3.5" y="3.5" width="6" height="6" rx="1.3"/><rect x="14.5" y="3.5" width="6" height="6" rx="1.3"/><rect x="3.5" y="14.5" width="6" height="6" rx="1.3"/><rect x="14.5" y="14.5" width="6" height="6" rx="1.3"/>',
 book:'<path d="M12 5.5C9.5 3.8 6 3.8 3.5 5v14c2.5-1.2 6-1.2 8.5.5 2.5-1.7 6-1.7 8.5-.5V5C18 3.8 14.5 3.8 12 5.5Zm0 0v14"/>',
 code:'<path d="m8 7-5 5 5 5m8-10 5 5-5 5m-3-13-2 16"/>',
 tools:'<rect x="4" y="7" width="16" height="13" rx="2"/><path d="M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M4 12h16m-8-2v4"/>',
 doc:'<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9Zm0 0v6h6M8 13h8m-8 4h6"/>',
 design:'<rect x="3.5" y="3.5" width="17" height="17" rx="3"/><path d="M3.5 9h17M9 9v11.5"/>',
 video:'<rect x="3" y="5" width="18" height="14" rx="3"/><path d="m10 9 5 3-5 3Z"/>',
 audio:'<rect x="9" y="3" width="6" height="12" rx="3"/><path d="M5.5 10.5a6.5 6.5 0 0 0 13 0M12 17v4m-3 0h6"/>',
 phone:'<rect x="6" y="2.5" width="12" height="19" rx="3"/><path d="M10 6h4m-3 12h2"/>',
 image:'<rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="8" cy="8" r="1.5"/><path d="m3 17 5-5 4 4 3-3 6 6"/>',
 game:'<path d="M8 6h8a4 4 0 0 1 4 3l2 8a2.5 2.5 0 0 1-4 2l-3-3H9l-3 3a2.5 2.5 0 0 1-4-2l2-8a4 4 0 0 1 4-3ZM6 10v4m-2-2h4m8-1h0m3 3h0"/>',
 folder:'<path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Zm0 3h18"/>'
};
function symbol(name,className='ui-symbol'){return `<svg class="${className}" aria-hidden="true" viewBox="0 0 24 24" fill="none">${symbolPaths[name]||symbolPaths.folder}</svg>`;}
function categorySymbol(name){if(name==='all')return 'all';if(/学习|教育/.test(name))return 'book';if(/MCP|开发/.test(name))return 'code';if(/Skills|效率/.test(name))return 'tools';if(/知识库/.test(name))return 'doc';if(/设计/.test(name))return 'design';if(/动画/.test(name))return 'video';if(/语音/.test(name))return 'audio';if(/移动端/.test(name))return 'phone';if(/图像/.test(name))return 'image';if(/游戏/.test(name))return 'game';return 'folder';}
function matchBar(m,hasAiGroup=false){
 if(!m)return '';
 const parts=[];
 if(m.aiPicked||m.group==='ai'){
  if(m.usedInAnswer)parts.push('<span class="match-pill ai cited">✓ AI 筛查 · 回答引用</span>');
  else if(m.reranked)parts.push('<span class="match-pill ai">AI 筛查 · 重排精选</span>');
  else parts.push('<span class="match-pill ai">AI 筛查</span>');
  if(m.dbMatched)parts.push('<span class="match-pill db">数据库匹配</span>');
 }else{
  parts.push(`<span class="match-pill db">${hasAiGroup?'数据库补充':'数据库匹配'}</span>`);
 }
 if(m.matchedBy?.length)parts.push(`<span class="match-pill">${esc(m.matchedBy.join(' + '))}</span>`);
 if(m.similarity!==null&&m.similarity!==undefined)parts.push(`<span class="match-pill">相似度 ${Number(m.similarity).toFixed(2)}</span>`);
 return parts.length?`<div class="match-bar">${parts.join('')}</div>`:'';
}
function renderCard(r,hasAiGroup=false){
 return `<article class="card"><div class="card-top"><div class="repo-heading"><span class="repo-symbol">${symbol(categorySymbol(r.categories?.[0]||r.category||'其他与待确认'))}</span><a class="name" href="https://github.com/${esc(r.fullName)}" target="_blank" rel="noopener noreferrer">${esc(r.name)}</a></div><span class="badge ${r.fork?'':'own'}">${r.fork?'Fork':'自有'}</span></div>${matchBar(r._match,hasAiGroup)}<p class="description">${esc(r.summary||r.description||'尚未完成分类')}</p><div class="tags">${(r.categories||[r.category||'其他与待确认']).map(t=>`<span class="tag">${esc(t)}</span>`).join('')}${(r.personalUses||[r.personalUse]).filter(t=>t&&t!=='未标记').map(t=>`<span class="tag purpose-tag">${esc(t)}</span>`).join('')}${[...new Set([...(r.topics||[]),...(r.tags||[])])].filter(t=>!(r.categories||[]).includes(t)&&!(r.personalUses||[]).includes(t)).slice(0,2).map(t=>`<span class="tag">${esc(t)}</span>`).join('')}</div>${r.notes?`<p class="note-preview">备注：${esc(r.notes.slice(0,100))}</p>`:''}<div class="card-bottom"><span>${r.classificationStatus==='done'?'已整理':r.classificationStatus==='failed'?'整理失败':'待整理'} · ${r.detailsSource==='llm'?'AI 详细说明':'原文资料'}${r.inCurrentSnapshot===false?' · 本次列表未出现':''}</span><button class="text-button" data-detail="${r.id}">详情与备注</button></div></article>`;
}
function render(){
 const stats=catalog.stats;
 $('profile').href=`https://github.com/${encodeURIComponent(catalog.username)}?tab=repositories`;
 $('sourceNote').textContent=`SQLite 已保存 ${stats.total||0} 条仓库、${stats.readmes||0} 份 README、${stats.chunks||0} 个检索片段。原 JSON 文件保留为迁移前备份；后续修改写入 data/repositories.sqlite。`;
 const llmReady=(config.hasApiKey||config.isLocalLlm)&&!!config.model;
 const providerLabel=config.providerMode==='local'?'本地模型':'线上模型';
 $('indexStatus').textContent=searchBusy?'正在搜索…':searchResult?.mode||(!llmReady?(config.providerMode==='local'?'本地搜索 · 未选择本地模型':'本地搜索 · 未设置 LLM Key'):config.embeddingModel&&stats.embedded?`Hybrid RAG · ${providerLabel} (${config.model}) + 向量`:`RAG · ${providerLabel} (${config.model})`);
 const counts=new Map((stats.categories||[]).map(c=>[c.category,c.count]));const nav=[['all','全部仓库',stats.total||0],...catalog.categories.map(c=>[c,c,counts.get(c)||0])];
 $('categories').innerHTML=nav.map(([id,name,count])=>`<button data-category="${esc(id)}" class="${category===id?'active':''}" aria-pressed="${category===id}"><span class="nav-name">${symbol(categorySymbol(id))}<span>${esc(name)}</span></span><span class="count">${count}</span></button>`).join('');
 $('heading').textContent=submittedQuery?`搜索结果：${submittedQuery}`:category==='all'?'全部仓库':category;$('resultCount').textContent=`${catalog.total} / ${stats.total||0} 个仓库`;
 if(!catalog.items.length){
  $('grid').innerHTML='<div class="empty">没有匹配结果。支持中英文子串、网址片段和多个空格分隔的关键词；试试减少条件。</div>';
 }else if(submittedQuery&&catalog.items.some(r=>r._match)){
  const aiItems=catalog.items.filter(r=>r._match?.group==='ai'||r._match?.aiPicked);
  const dbItems=catalog.items.filter(r=>!(r._match?.group==='ai'||r._match?.aiPicked));
  const hasAi=aiItems.length>0;
  const blocks=[];
  if(hasAi){
   blocks.push(`<div class="grid-section-head ai-head"><span class="section-pill ai">AI 筛查结果</span><strong>${aiItems.length} 个仓库</strong><span class="section-sub">由大模型筛选 / 引用；若数据库也命中会同时标注「数据库匹配」</span></div>`);
   blocks.push(aiItems.map(r=>renderCard(r,true)).join(''));
  }
  if(dbItems.length){
   blocks.push(`<div class="grid-section-head db-head"><span class="section-pill db">${hasAi?'数据库补充结果':'数据库关键词检索结果'}</span><strong>${dbItems.length} 个仓库</strong><span class="section-sub">${hasAi?'以下均由本地 SQLite 数据库补充召回，供交叉核对':'当前由本地 SQLite 关键词检索命中'}</span></div>`);
   blocks.push(dbItems.map(r=>renderCard(r,hasAi)).join(''));
  }
  $('grid').innerHTML=blocks.join('');
 }else{
  $('grid').innerHTML=catalog.items.map(r=>renderCard(r,false)).join('');
 }
}
async function refreshCatalog(){const current=++requestId;const result=await api('/api/repositories?'+new URLSearchParams(filters()));if(current!==requestId)return;catalog=result;fillChoices();if(searchResult&&submittedQuery){const currentItems=new Map(result.items.map(r=>[r.id,r]));catalog.items=searchResult.items.map(r=>{const fresh=currentItems.get(r.id);return fresh?{...fresh,_match:r._match}:null;}).filter(Boolean);catalog.total=catalog.items.length;}render();}
function updateAuthUI(){
  const btn=$('authButton');
  if(btn)btn.textContent=auth.authenticated?`${auth.username} · 退出`:'登录';
  searchControls();
}
function openLogin(msg){
  $('loginError').hidden=!msg;
  if(msg)$('loginError').textContent=msg;
  $('loginPassword').value='';
  if(!$('loginDialog').open)$('loginDialog').showModal();
  ($('loginUsername').value?$('loginPassword'):$('loginUsername')).focus();
}
function searchControls(){
  const locked=!auth.authenticated;
  for(const id of ['organize','enrich','index','settingsButton']){
    const el=$(id);
    el.disabled=locked||jobRunning||searchBusy;
    el.title=locked?'游客仅支持浏览，请先登录':'';
  }
  for(const id of ['origin','status','sort','owner','personalUse','language'])$(id).disabled=searchBusy;
  $('askButton').disabled=searchBusy;
}
const TRACE_STATUS_LABEL={running:'进行中',done:'完成',skipped:'跳过',fallback:'已降级',error:'失败'};
function renderTrace(steps){
 const panel=$('tracePanel'),list=$('traceList'),summary=$('traceSummary');
 if(!panel||!list)return;
 if(!Array.isArray(steps)||!steps.length){panel.hidden=true;list.innerHTML='';return;}
 panel.hidden=false;
 const doneCount=steps.filter(s=>s.status==='done').length;
 const totalMs=steps.reduce((acc,s)=>acc+(Number(s.durationMs)||0),0);
 const running=steps.find(s=>s.status==='running');
 summary.textContent=running?` · 正在执行：${running.title}`:` · 共 ${steps.length} 步（完成 ${doneCount} 步 · ${totalMs>=1000?(totalMs/1000).toFixed(1)+'s':totalMs+'ms'}）`;
 list.innerHTML=steps.map(s=>`<li class="trace-step status-${esc(s.status||'done')}"><div class="trace-head"><span class="trace-num">${Number(s.step)||''}</span><strong class="trace-title">${esc(s.title||'')}</strong><span class="trace-badge">${esc(TRACE_STATUS_LABEL[s.status]||s.status||'')}</span><span class="trace-ms">${s.durationMs>=1000?(s.durationMs/1000).toFixed(1)+'s':(s.durationMs||0)+'ms'}</span></div><p class="trace-summary">${esc(s.summary||'')}</p>${s.detail?`<details class="trace-detail"><summary>查看本步数据</summary><pre>${esc(JSON.stringify(s.detail,null,2))}</pre></details>`:''}</li>`).join('');
}
function showSearchResult(result){$('answerPanel').hidden=!submittedQuery;renderTrace(result.trace||[]);$('answer').textContent=result.answer||'';$('answer').hidden=!result.answer;$('answerMode').textContent=result.mode;const notices=(result.warnings||[]).filter(message=>!isConfigNotice(message));if(notices.length)toast(notices.join(' '));$('sources').innerHTML=(result.sources||[]).map((s,i)=>`<details class="citation"><summary>[${s.number||i+1}] ${esc(s.name)} · ${esc(s.category)}</summary><a href="${esc(s.url)}" target="_blank" rel="noopener noreferrer">${esc(s.url)}</a>${s.excerpts.map(text=>`<pre>${esc(text)}</pre>`).join('')}</details>`).join('');$('retrievalDetails').hidden=result.engine!=='rag';$('retrievalPlan').textContent=JSON.stringify({filters:result.filters,terms:result.terms,sqliteStatistics:result.statistics},null,2);}
async function runSearch(){
 if(searchBusy)return;const query=$('question').value.trim(),current=++searchRequest;submittedQuery=query;searchResult=null;
 if(!query){$('answerPanel').hidden=true;renderTrace([]);await refreshCatalog();return;}
 searchBusy=true;searchControls();$('answerPanel').hidden=false;$('tracePanel').open=true;renderTrace([{step:1,stage:'plan',title:'启动检索流水线',status:'running',durationMs:0,summary:'正在连接检索引擎…'}]);$('answer').hidden=true;$('answer').textContent='';$('sources').innerHTML='';$('answerMode').textContent='正在分析与检索…';$('retrievalDetails').hidden=true;$('indexStatus').textContent='正在搜索…';
 try{
  const response=await fetch('/api/search/stream',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({query,filters:filters()})});
  if(!response.ok){let errData={};try{errData=await response.json();}catch{}throw Error(errData.error||`请求失败（${response.status}）`);}
  const reader=response.body.getReader(),decoder=new TextDecoder();
  let buf='',finalResult=null;
  while(true){
   const {done,value}=await reader.read();
   if(done)break;
   buf+=decoder.decode(value,{stream:true});
   let sep;
   while((sep=buf.indexOf('\n\n'))>=0){
    const rawBlock=buf.slice(0,sep);buf=buf.slice(sep+2);
    let eventName='message',dataLine='';
    for(const line of rawBlock.split('\n')){
     if(line.startsWith('event:'))eventName=line.slice(6).trim();
     else if(line.startsWith('data:'))dataLine+=line.slice(5).trim();
    }
    if(!dataLine||current!==searchRequest)continue;
    const payload=JSON.parse(dataLine);
    if(eventName==='trace')renderTrace(payload);
    else if(eventName==='result')finalResult=payload;
    else if(eventName==='error')throw Error(payload.error||'搜索失败。');
   }
  }
  if(current!==searchRequest||!finalResult)return;
  searchResult=finalResult;showSearchResult(finalResult);await refreshCatalog();
 }
 catch(error){if(current===searchRequest){if(isConfigNotice(error.message)){toast(error.message);$('answerPanel').hidden=true;}else{$('answer').textContent=error.message;$('answer').hidden=false;$('answerMode').textContent='搜索未完成';}}}
 finally{searchBusy=false;searchControls();if(current===searchRequest&&searchResult)$('indexStatus').textContent=searchResult.mode;else if(!submittedQuery)render();}
}

function showOrganizationResult(job){
 if(job.running||!job.finishedAt||requestedJobRoute!=='/api/organize'||job.startedAt!==requestedJobId||lastResultJobId===job.startedAt||isConfigNotice(job.error))return;
 lastResultJobId=job.startedAt;
 $('resultTitle').textContent=job.cancelled?'已取消整理':job.error?'整理未完成':'整理完成';
 $('resultMessage').textContent=job.cancelled?'已中止本轮整理，已完成的结果已保存到本地数据库。':job.error||((job.failed||0)>0?'本轮整理完成，部分仓库失败，可稍后重试。':(job.pending||0)===0?'没有新增仓库，本轮无需重新整理。':`本轮新增整理 ${job.succeeded||0} 个仓库。`);
 if(job.githubCheckedAt)$('resultMessage').textContent+=` 已从 GitHub 获取最新列表（${date(job.githubCheckedAt)}）。`;
 $('resultStats').innerHTML=[['读取仓库',job.total],['已整理跳过',job.skipped],['本轮成功',job.succeeded],['失败',job.failed]].map(([label,value])=>`<div><dt>${label}</dt><dd>${Number(value)||0}</dd></div>`).join('');
 if(!$('resultDialog').open)$('resultDialog').showModal();
}
function renderJob(job){showOrganizationResult(job);const configNotice=!job.running&&isConfigNotice(job.error);$('jobPanel').hidden=configNotice||(!job.running&&(!job.error||(requestedJobRoute==='/api/organize'&&job.startedAt===requestedJobId)));jobRunning=job.running;searchControls();if(configNotice){const stamp=(job.startedAt||'')+'|'+job.error;if(requestedJobId&&job.startedAt===requestedJobId&&stamp!==lastConfigNotice){lastConfigNotice=stamp;toast(job.error);}$('jobError').hidden=true;$('jobError').textContent='';return;}$('phase').textContent=job.phase;$('organize').textContent=job.running?'处理中…':'整理仓库';const streamInfo=job.running&&job.stream?` · 模型已吐字 ${job.stream.outputChars} 字${job.stream.reasoningChars?`（思考 ${job.stream.reasoningChars} 字）`:''}${job.stream.charsPerSec?` · ${job.stream.charsPerSec} 字/s`:''} · ${job.stream.elapsedSec}s`:'';
$('progressText').textContent=job.startedAt?`本轮处理 ${job.total} 项 · 跳过 ${job.skipped} 项 · 成功 ${job.succeeded} 项 · 失败 ${job.failed} 项${job.current?` · 当前：${job.current}`:''}${streamInfo}`:'已完成分类直接跳过；补全详细说明与向量索引也分别增量执行。';const cancelBtn=$('cancelJob');
if(cancelBtn){cancelBtn.hidden=!job.running;cancelBtn.disabled=!!job.cancelled;cancelBtn.textContent=job.cancelled?'正在取消…':'取消任务';}
$('progress').hidden=!job.running;$('progress').max=Math.max(1,job.total);$('progress').value=Math.min(job.total,job.succeeded+job.failed);$('jobError').hidden=!job.error;$('jobError').textContent=job.error||'';}
async function poll(){if(polling)return;polling=true;try{const job=await api('/api/job');renderJob(job);await refreshCatalog();if(job.running)setTimeout(poll,1600);}catch(error){$('jobPanel').hidden=false;$('jobError').hidden=false;$('jobError').textContent=error.message;}finally{polling=false;}}
async function startJob(route,data={}){try{
 if(route==='/api/enrich'||route==='/api/index'){
  config=await api('/api/config');let notice='';
  if(route==='/api/enrich'&&((!config.hasApiKey&&!config.isLocalLlm)||!config.model))notice='请先配置 LLM 模型（云端服务还需 Key），再补全详细说明。';
  if(route==='/api/index'&&!config.embeddingModel)notice='请先配置 Embedding 模型，再建立向量索引。';
  else if(route==='/api/index'&&!config.hasEmbeddingKey&&!config.hasApiKey&&!config.isLocalEmbedding)notice='请先配置 Embedding Key 或 LLM Key（本地模型可留空），再建立向量索引。';
  if(notice){$('jobPanel').hidden=true;toast(notice);return;}
 }
 const started=await api(route,{method:'POST',body:JSON.stringify(data)});requestedJobId=started.startedAt;requestedJobRoute=route;renderJob(started);await poll();
}catch(error){if(isConfigNotice(error.message))$('jobPanel').hidden=true;toast(error.message);}}
async function detectLocalModels(){
 const status=$('localDetectStatus'),btn=$('detectLocalBtn'),fields=$('localSelectFields'),chatSel=$('localChatSelect'),embedSel=$('localEmbedSelect');
 if(!status||!btn)return;
 btn.disabled=true;status.textContent='正在检测本机 Ollama / LM Studio / 8080 服务…';
 try{
  const extra=$('localBaseUrlInput').value.trim();
  const data=await api('/api/local-models'+(extra?'?baseUrl='+encodeURIComponent(extra):''));
  const providers=data.providers||[];
  const chatModels=[],embedModels=[];
  for(const p of providers)for(const m of p.models)(m.isEmbedding?embedModels:chatModels).push({provider:p.name,baseUrl:p.baseUrl,id:m.id});
  if(!chatModels.length&&!embedModels.length){
   fields.hidden=true;
   $('localManualDetails').open=true;
   status.textContent='未检测到运行中的本地模型服务（已检测 Ollama 11434 / LM Studio 1234 / 8080），可在下方手动填写。';
   return;
  }
  const savedUrl=$('localBaseUrlInput').value.trim(),savedChat=$('localModelInput').value.trim(),savedEmbed=$('localEmbedModelInput').value.trim();
  chatSel.innerHTML=(chatModels.length?chatModels.map(m=>`<option value="${esc(JSON.stringify({baseUrl:m.baseUrl,id:m.id}))}">${esc(m.id)} · ${esc(m.provider)}</option>`).join(''):'<option value="">未检测到本地大语言模型</option>');
  embedSel.innerHTML='<option value="">不启用向量检索（仅全文 RAG）</option>'+embedModels.map(m=>`<option value="${esc(JSON.stringify({baseUrl:m.baseUrl,id:m.id}))}">${esc(m.id)} · ${esc(m.provider)}</option>`).join('');
  const matchedChat=chatModels.find(m=>m.id===savedChat&&(!savedUrl||m.baseUrl===savedUrl))||chatModels.find(m=>m.id===savedChat)||chatModels[0];
  if(matchedChat){
   chatSel.value=JSON.stringify({baseUrl:matchedChat.baseUrl,id:matchedChat.id});
   $('localBaseUrlInput').value=matchedChat.baseUrl;
   $('localModelInput').value=matchedChat.id;
  }
  const hasSavedLocal=Boolean(config.local?.model||config.local?.embeddingModel);
  const matchedEmbed=embedModels.find(m=>m.id===savedEmbed)||(!hasSavedLocal&&embedModels[0]?embedModels[0]:null);
  if(matchedEmbed){
   embedSel.value=JSON.stringify({baseUrl:matchedEmbed.baseUrl,id:matchedEmbed.id});
   $('localEmbedModelInput').value=matchedEmbed.id;
  }else{
   embedSel.value='';
  }
  fields.hidden=false;
  $('localManualDetails').open=false;
  status.textContent=`已检测到 ${chatModels.length} 个大语言模型、${embedModels.length} 个向量模型（本地免 Key）。`;
 }catch(error){status.textContent=error.message;}finally{btn.disabled=false;}
}
let editingProviderMode='cloud';
function applyProviderMode(mode){
 editingProviderMode=mode==='local'?'local':'cloud';
 const isLocal=editingProviderMode==='local';
 for(const btn of $('providerModeTabs').querySelectorAll('[data-provider-mode]')){
  const active=btn.dataset.providerMode===editingProviderMode;
  btn.classList.toggle('active',active);
  btn.setAttribute('aria-selected',String(active));
 }
 $('localDetectBox').hidden=!isLocal;
 $('cloudFields').hidden=isLocal;
 $('embeddingDetails').hidden=isLocal;
 $('baseUrl').required=!isLocal;
 $('localBaseUrlInput').required=isLocal;
 const cloud=config.cloud||config,local=config.local||{};
 $('username').value=config.username||'';
 $('username').disabled=!!config.envManaged?.username;
 $('baseUrl').value=cloud.baseUrl||'';
 $('model').value=cloud.model||'';
 $('embeddingModel').value=cloud.embeddingModel||'';
 $('embeddingBaseUrl').value=cloud.embeddingBaseUrl||'';
 $('localBaseUrlInput').value=local.baseUrl||'http://127.0.0.1:11434/v1';
 $('localModelInput').value=local.model||'';
 $('localEmbedModelInput').value=local.embeddingModel||'';
 for(const key of ['baseUrl','model','embeddingModel','embeddingBaseUrl'])$(key).disabled=!!config.envManaged?.[key];
 for(const key of ['apiKey','githubToken','embeddingApiKey']){$(key).value='';$(key).disabled=!!config.envManaged?.[key];$(key).placeholder=config.envManaged?.[key]?'已从服务器共享环境变量继承，无需填写':'输入 Key；已保存时留空保留';}
 for(const [id,key]of [['clearKey','apiKey'],['clearToken','githubToken'],['clearEmbeddingKey','embeddingApiKey']]){$(id).checked=false;$(id).disabled=!!config.envManaged?.[key];}
 $('keyHint').textContent=config.envManaged?.apiKey?'· 已由环境变量继承':cloud.hasApiKey?'· 已配置，留空保留':'· 未配置';
 $('tokenHint').textContent=config.hasGithubToken?'· 已配置':'';
 $('embeddingHint').textContent=config.envManaged?.embeddingApiKey?'· 已由环境变量继承':cloud.hasEmbeddingKey?'· 已配置独立 Key':'';
 if(isLocal)detectLocalModels();
}
function showConfig(){$('configError').hidden=true;applyProviderMode(config.providerMode==='local'?'local':'cloud');$('settings').showModal();}
$('providerModeTabs').onclick=e=>{const btn=e.target.closest('[data-provider-mode]');if(btn)applyProviderMode(btn.dataset.providerMode);};
$('detectLocalBtn').onclick=detectLocalModels;
$('localChatSelect').onchange=()=>{
 const raw=$('localChatSelect').value;if(!raw)return;
 const picked=JSON.parse(raw);
 $('localBaseUrlInput').value=picked.baseUrl;
 $('localModelInput').value=picked.id;
};
$('localEmbedSelect').onchange=()=>{
 const raw=$('localEmbedSelect').value;
 if(!raw){$('localEmbedModelInput').value='';return;}
 const picked=JSON.parse(raw);
 $('localEmbedModelInput').value=picked.id;
};
$('settingsButton').onclick=()=>{if(!auth.authenticated){openLogin('游客仅支持浏览，请先登录。');return;}showConfig();};$('closeSettings').onclick=()=>$('settings').close();
$('authButton').onclick=async()=>{if(!auth.authenticated){openLogin();return;}await api('/api/auth/logout',{method:'POST'});auth={authenticated:false,username:null};updateAuthUI();toast('已退出登录。');};
$('closeLogin').onclick=()=>$('loginDialog').close();
$('loginForm').onsubmit=async e=>{e.preventDefault();$('loginSubmit').disabled=true;$('loginError').hidden=true;try{auth=await api('/api/auth/login',{method:'POST',body:JSON.stringify({username:$('loginUsername').value.trim(),password:$('loginPassword').value})});config=await api('/api/config');$('loginDialog').close();updateAuthUI();render();toast(`已登录：${auth.username}`);}catch(err){$('loginError').hidden=false;$('loginError').textContent=err.message;}finally{$('loginSubmit').disabled=false;}};
$('configForm').onsubmit=async e=>{e.preventDefault();$('saveConfig').disabled=true;try{const values=editingProviderMode==='local'?{providerMode:'local',username:$('username').value,localBaseUrl:$('localBaseUrlInput').value,localModel:$('localModelInput').value,localEmbeddingModel:$('localEmbedModelInput').value,localEmbeddingBaseUrl:$('localEmbedSelect').value?JSON.parse($('localEmbedSelect').value).baseUrl:$('localBaseUrlInput').value,githubToken:$('githubToken').value}:{...Object.fromEntries(['username','baseUrl','model','apiKey','githubToken','embeddingModel','embeddingBaseUrl','embeddingApiKey'].map(k=>[k,$(k).value])),providerMode:'cloud'};for(const[id,key]of [['clearKey','apiKey'],['clearToken','githubToken'],['clearEmbeddingKey','embeddingApiKey']])if($(id).checked)values[key]=null;config=await api('/api/config',{method:'PUT',body:JSON.stringify(values)});for(const id of ['apiKey','githubToken','embeddingApiKey'])$(id).value='';$('settings').close();category='all';searchResult=null;submittedQuery='';$('question').value='';$('answerPanel').hidden=true;await refreshCatalog();toast(editingProviderMode==='local'?`已切换为本地模型：${config.model||'未指定'}`:'已切换为线上模型配置。');}catch(error){$('configError').hidden=false;$('configError').textContent=error.message;}finally{$('saveConfig').disabled=false;}};
$('organize').onclick=()=>startJob('/api/organize');$('enrich').onclick=()=>startJob('/api/enrich');$('index').onclick=()=>startJob('/api/index');
$('cancelJob').onclick=async()=>{
 $('cancelJob').disabled=true;$('cancelJob').textContent='正在取消…';
 try{const next=await api('/api/job/cancel',{method:'POST'});renderJob(next);toast('已发送取消指令，正在停止当前任务…');}
 catch(error){toast(error.message);$('cancelJob').disabled=false;$('cancelJob').textContent='取消任务';}
};
$('categories').onclick=e=>{const b=e.target.closest('[data-category]');if(b&&!searchBusy){category=b.dataset.category;(submittedQuery?runSearch():refreshCatalog()).catch(e=>toast(e.message));}};
for(const id of ['origin','status','sort','owner','personalUse','language'])$(id).addEventListener('change',()=>{(submittedQuery?runSearch():refreshCatalog()).catch(e=>toast(e.message));});
$('question').addEventListener('input',()=>{if(!$('question').value.trim()&&submittedQuery){++searchRequest;submittedQuery='';searchResult=null;$('answerPanel').hidden=true;refreshCatalog().catch(e=>toast(e.message));}});
function section(title,values){return Array.isArray(values)&&values.length?`<h3>${title}</h3><ul>${values.map(v=>`<li>${esc(v)}</li>`).join('')}</ul>`:'';}
function labelChoices(id,values,selected){const chosen=new Set(selected);$(id).innerHTML=values.map(value=>`<label class="label-choice"><input type="checkbox" value="${esc(value)}"${chosen.has(value)?' checked':''}><span>${esc(value)}</span></label>`).join('');}
function checkedLabels(id){return [...$(id).querySelectorAll('input:checked')].map(input=>input.value);}
async function openRepo(id){try{const r=await api('/api/repositories/'+id);activeRepo=r;$('repoTitle').textContent=r.name;$('repoContent').innerHTML=`<p><a href="https://github.com/${esc(r.fullName)}" target="_blank" rel="noopener noreferrer">${esc(r.url)}</a></p>${r.homepage?`<p class="muted">项目网址：${esc(r.homepage)}</p>`:''}<p class="muted">GitHub 用户：${esc(r.owner)} · 语言：${esc(r.language)} · 主题：${esc((r.categories||[r.category]).join('、'))}</p><h3>详细说明</h3><p class="muted">${r.detailsSource==='llm'?'由模型整理':'当前为已有说明与 README 摘录；可点击补全生成中文分析'}</p><div class="long-text">${esc(r.detailedDescription||r.summary||r.description)}</div>${section('关键能力',r.features)}${section('适用场景',r.useCases)}${section('技术栈',r.techStack)}${section('限制与待确认',r.limitations)}${r.detailError&&!isConfigNotice(r.detailError)?`<p class="error">上次补全：${esc(r.detailError)}</p>`:''}<details class="readme"><summary>README 原文（${r.readmeText?.length||0} 字符）</summary><pre>${esc(r.readmeText||'未缓存 README，可点击补全详细说明时重新获取。')}</pre></details>`;labelChoices('repoCategory',catalog.categories,r.categories||[r.category]);labelChoices('repoUse',catalog.uses.filter(u=>u!=='未标记'),r.personalUses||[r.personalUse]);$('repoNotes').value=r.notes||'';const readOnly=!auth.authenticated;for(const inp of $('personalForm').querySelectorAll('input,textarea,button'))inp.disabled=readOnly;$('repoDialog').showModal();}catch(error){toast(error.message);}}
$('grid').onclick=e=>{const b=e.target.closest('[data-detail]');if(b)openRepo(b.dataset.detail);};$('closeRepo').onclick=()=>$('repoDialog').close();
const repoDialog=$('repoDialog');
let backdropPointerDown=false;
function isRepoBackdrop(event){const rect=repoDialog.getBoundingClientRect();return event.target===repoDialog&&(event.clientX<rect.left||event.clientX>rect.right||event.clientY<rect.top||event.clientY>rect.bottom);}
repoDialog.addEventListener('pointerdown',event=>{backdropPointerDown=isRepoBackdrop(event);});
repoDialog.addEventListener('click',event=>{if(backdropPointerDown&&isRepoBackdrop(event))repoDialog.close();backdropPointerDown=false;});
repoDialog.addEventListener('close',()=>{backdropPointerDown=false;});

$('personalForm').onsubmit=async e=>{e.preventDefault();$('savePersonal').disabled=true;try{await api('/api/repositories/'+activeRepo.id,{method:'PUT',body:JSON.stringify({categories:checkedLabels('repoCategory'),personalUses:checkedLabels('repoUse'),notes:$('repoNotes').value})});$('repoDialog').close();await refreshCatalog();toast('已保存到 SQLite，搜索与检索片段已更新；若使用向量检索，请重建缺失的向量索引。');}catch(error){toast(error.message);}finally{$('savePersonal').disabled=false;}};
$('enrichOne').onclick=()=>{const id=activeRepo.id;$('repoDialog').close();startJob('/api/enrich',{ids:[id]});};
$('askForm').onsubmit=e=>{e.preventDefault();runSearch().catch(error=>toast(error.message));};
$('export').onclick=async()=>{try{const result=await api('/api/export');const url=URL.createObjectURL(new Blob([JSON.stringify(result,null,2)],{type:'application/json'}));const link=document.createElement('a');link.href=url;link.download='github-sort-out-sqlite-export.json';link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}catch(error){toast(error.message);}};
(async()=>{try{config=await api('/api/config');auth={authenticated:!!config.authenticated,username:config.usernameAuth||null};updateAuthUI();await poll();}catch(error){toast(error.message);}})();

$('closeResult').onclick=()=>$('resultDialog').close();
const resultDialog=$('resultDialog');let resultBackdropDown=false;
function isResultBackdrop(event){const rect=resultDialog.getBoundingClientRect();return event.target===resultDialog&&(event.clientX<rect.left||event.clientX>rect.right||event.clientY<rect.top||event.clientY>rect.bottom);}
resultDialog.addEventListener('pointerdown',event=>{resultBackdropDown=isResultBackdrop(event);});
resultDialog.addEventListener('click',event=>{if(resultBackdropDown&&isResultBackdrop(event))resultDialog.close();resultBackdropDown=false;});
resultDialog.addEventListener('close',()=>{resultBackdropDown=false;});
