/**
 * 本地 HTTP 服务入口（仅监听 127.0.0.1）：
 * - 校验 Host / Origin / Sec-Fetch-Site 防止跨站请求；
 * - 管理 data/settings.json（0600 权限）与环境变量优先级；
 * - 协调后台任务锁（job.running）与检索锁（asking），提供静态资源与 /api/* 接口。
 */
import dns from 'node:dns';
import http from 'node:http';
dns.setDefaultResultOrder('ipv4first');
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile, appendFile, mkdir, chmod } from 'node:fs/promises';
import { CATEGORIES, readJson, atomicJson, validateConfig, safeError, isLocalBaseUrl, discoverLocalModels, hasLlmAuth } from './lib.mjs';
import { RepositoryStore, USES } from './database.mjs';
import { initializeStore } from './migration.mjs';
import { organize, enrich } from './jobs.mjs';
import { validateLabelPatch } from './labels.mjs';
import { embeddingSpace, indexEmbeddings, askRepositories } from './ai.mjs';
import { searchRepositories } from './search.mjs';
import { getAuthUser, handleAuthRoutes, isAllowedHost, isSameOrigin } from './auth.mjs';
import { initLogger, logError, readRecentLogs } from './logger.mjs';
import { scoreEvalCase } from './scripts/eval-live-rag.mjs';
const root=path.dirname(fileURLToPath(import.meta.url));
const dataDir=process.env.DATA_DIR?path.resolve(process.env.DATA_DIR):path.join(root,'data');
await mkdir(dataDir,{recursive:true,mode:0o700});
await chmod(dataDir,0o700);
initLogger({logDir:path.join(dataDir,'logs'),retentionDays:Number(process.env.LOG_RETENTION_DAYS||3)});
const configFile=path.join(dataDir,'settings.json');let stored=await readJson(configFile,{});
const dbFile=path.join(dataDir,'repositories.sqlite');const store=new RepositoryStore(dbFile);
await chmod(dbFile,0o600);await initializeStore(store,dataDir,root);
const envNames={username:'GITHUB_USERNAME',baseUrl:'LLM_BASE_URL',model:'LLM_MODEL',apiKey:'LLM_API_KEY',githubToken:'GITHUB_TOKEN',embeddingModel:'EMBEDDING_MODEL',embeddingBaseUrl:'EMBEDDING_BASE_URL',embeddingApiKey:'EMBEDDING_API_KEY'};
const geminiFallbacks={baseUrl:'GEMINI_BASE_URL',model:'GEMINI_MODEL',apiKey:'GEMINI_API_KEY',embeddingBaseUrl:'GEMINI_BASE_URL',embeddingApiKey:'GEMINI_API_KEY'};
function cloudConfig(){
  const c={username:'maoemao',baseUrl:'https://api.openai.com/v1',model:'',apiKey:'',githubToken:'',embeddingModel:'',embeddingBaseUrl:'',embeddingApiKey:''};
  for(const [key,env]of Object.entries(envNames)){
    const gemEnv=geminiFallbacks[key];
    c[key]=(process.env[env]||(gemEnv&&process.env[gemEnv])||stored[key]||c[key]||'').trim();
  }
  if(!process.env.LLM_BASE_URL&&!process.env.GEMINI_BASE_URL&&!stored.baseUrl&&process.env.GEMINI_API_KEY){
    c.baseUrl='https://generativelanguage.googleapis.com/v1beta/openai';
  }
  c.baseUrl=c.baseUrl.replace(/\/+$/,'');
  c.embeddingBaseUrl=c.embeddingBaseUrl.replace(/\/+$/,'');
  return c;
}
function localConfig(){
  const baseUrl=String(stored.localBaseUrl||'http://127.0.0.1:11434/v1').trim().replace(/\/+$/,'');
  const embeddingBaseUrl=String(stored.localEmbeddingBaseUrl||'').trim().replace(/\/+$/,'');
  return {
    baseUrl,
    model:String(stored.localModel||'').trim(),
    embeddingModel:String(stored.localEmbeddingModel||'').trim(),
    embeddingBaseUrl,
  };
}
function configForMode(mode){
  const cloud=cloudConfig();
  if(mode==='local'){
    const local=localConfig();
    return {...cloud,providerMode:'local',baseUrl:local.baseUrl,model:local.model,apiKey:'',embeddingModel:local.embeddingModel,embeddingBaseUrl:local.embeddingBaseUrl||local.baseUrl,embeddingApiKey:''};
  }
  return {...cloud,providerMode:'cloud'};
}
function effectiveConfig(){
  return configForMode(stored.providerMode==='local'?'local':'cloud');
}
const evalCasesFile=path.join(root,'scripts','live-rag-eval-cases.json');
const evalHistoryFile=path.join(dataDir,'eval-history.jsonl');
async function readEvalCases(){return await readJson(evalCasesFile,[]);}
async function readEvalHistory(){
  try{
    const text=await readFile(evalHistoryFile,'utf8');
    return text.split('\n').filter(Boolean).map(l=>{try{return JSON.parse(l);}catch{return null;}}).filter(Boolean).reverse();
  }catch{return [];}
}
function publicConfig(req){
  const c=effectiveConfig(),cloud=cloudConfig(),local=localConfig(),user=req?getAuthUser(req):null;
  return {
    providerMode:c.providerMode,
    username:c.username,baseUrl:c.baseUrl,model:c.model,embeddingModel:c.embeddingModel,embeddingBaseUrl:c.embeddingBaseUrl,
    hasApiKey:!!c.apiKey,hasGithubToken:!!c.githubToken,hasEmbeddingKey:!!c.embeddingApiKey,
    isLocalLlm:isLocalBaseUrl(c.baseUrl),isLocalEmbedding:isLocalBaseUrl(c.embeddingBaseUrl||c.baseUrl),
    cloud:{baseUrl:cloud.baseUrl,model:cloud.model,embeddingModel:cloud.embeddingModel,embeddingBaseUrl:cloud.embeddingBaseUrl,hasApiKey:!!cloud.apiKey,hasEmbeddingKey:!!cloud.embeddingApiKey},
    local,
    authenticated:!!user,usernameAuth:user,
    envManaged:Object.fromEntries(Object.entries(envNames).map(([key,env])=>[key,!!(process.env[env]||(geminiFallbacks[key]&&process.env[geminiFallbacks[key]]))]))
  };
}
let job={running:false,phase:'等待整理',total:0,skipped:0,succeeded:0,failed:0,current:'',error:null,cancelled:false};let jobController=null;let asking=false;
function send(res,status,data,type='application/json; charset=utf-8'){res.writeHead(status,{'Content-Type':type,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','Content-Security-Policy':"default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'self' https://tonyzou.biz https://www.tonyzou.biz; base-uri 'none'"});res.end(type.startsWith('application/json')?JSON.stringify(data):data);}
function invalid(message){const e=new Error(message);e.safeMessage=message;throw e;}
async function body(req){let content='';for await(const chunk of req){content+=chunk;if(content.length>50000)invalid('请求内容过大。');}try{return JSON.parse(content||'{}');}catch{invalid('JSON 格式无效。');}}
function beginJob(work,name='job'){
  jobController=new AbortController();
  job={running:true,phase:'准备处理',total:0,skipped:0,succeeded:0,failed:0,current:'',error:null,cancelled:false,stream:null,startedAt:new Date().toISOString()};
  Promise.resolve().then(()=>work(job,jobController.signal)).catch(error=>{
    if(job.cancelled||jobController?.signal.aborted){job.phase='已取消';job.error=null;return;}
    job.error=safeError(error);job.phase='本轮未完成';
    logError('job',job.error,{task:name,current:job.current,detail:error?.message,code:error?.code});
  }).finally(()=>{
    if(job.cancelled)job.phase='已取消';
    job.running=false;job.current='';job.stream=null;job.finishedAt=new Date().toISOString();jobController=null;
  });
  return job;
}
const server=http.createServer(async(req,res)=>{
  const host=req.headers.host||'';if(!isAllowedHost(host))return send(res,403,{error:'不允许的访问域名。'});
  if(!isSameOrigin(req))return send(res,403,{error:'拒绝跨站访问。'});
  try{
    const url=new URL(req.url,`http://${host}`),route=url.pathname,config=effectiveConfig(),account=config.username.toLowerCase();
    if(await handleAuthRoutes(req,res,route,send,body))return;
    const authUser=getAuthUser(req);
    if(req.method==='GET'&&route==='/api/config')return send(res,200,publicConfig(req));
    if(req.method==='GET'&&route==='/api/local-models'){
      if(!authUser)return send(res,401,{error:'请先登录后再检测本地模型。'});
      const extraBaseUrl=url.searchParams.get('baseUrl')||config.baseUrl;
      return send(res,200,await discoverLocalModels({extraBaseUrl}));
    }
    if(req.method==='PUT'&&route==='/api/config'){
      if(!authUser)return send(res,401,{error:'游客仅支持浏览，请先登录后再修改配置。'});
      if(job.running||asking)return send(res,409,{error:'处理期间请等待完成后再修改配置。'});
      const input=await body(req);
      const mode=input.providerMode==='local'?'local':input.providerMode==='cloud'?'cloud':(stored.providerMode==='local'?'local':'cloud');
      const next={...stored,providerMode:mode};
      if(mode==='local'){
        const checked=validateConfig({username:input.username||cloudConfig().username,baseUrl:input.localBaseUrl??input.baseUrl??localConfig().baseUrl,model:input.localModel??input.model??''});
        next.username=checked.username;
        next.localBaseUrl=checked.baseUrl;
        next.localModel=checked.model;
        next.localEmbeddingModel=String(input.localEmbeddingModel??input.embeddingModel??'').trim().slice(0,200);
        next.localEmbeddingBaseUrl=String(input.localEmbeddingBaseUrl??input.embeddingBaseUrl??'').trim().replace(/\/+$/,'');
        if(next.localEmbeddingBaseUrl)validateConfig({...checked,baseUrl:next.localEmbeddingBaseUrl});
      }else{
        const checked=validateConfig(input);
        Object.assign(next,checked);
        next.embeddingModel=String(input.embeddingModel||'').trim().slice(0,200);
        next.embeddingBaseUrl=String(input.embeddingBaseUrl||'').trim().replace(/\/+$/,'');
        if(next.embeddingBaseUrl)validateConfig({...next,baseUrl:next.embeddingBaseUrl});
      }
      for(const key of ['apiKey','githubToken','embeddingApiKey']){if(input[key]===null)next[key]='';else if(typeof input[key]==='string'&&input[key].trim()){if(input[key].length>2000)invalid('Key 长度异常。');next[key]=input[key].trim();}}
      await atomicJson(configFile,next);stored=next;return send(res,200,publicConfig(req));
    }
    if(req.method==='GET'&&route==='/api/repositories'){
      const options=Object.fromEntries(url.searchParams);const result=store.search(account,options),stats=store.stats(account,embeddingSpace(config));
      const choices=store.db.prepare('SELECT DISTINCT owner,language,personal_use AS personalUse FROM repositories WHERE account=?').all(account);
      return send(res,200,{username:account,categories:CATEGORIES,uses:USES,...result,items:result.items.map(({readmeText,...r})=>r),stats,...store.getAccount(account),choices});
    }
    const repoMatch=route.match(/^\/api\/repositories\/(\d+)$/);
    if(repoMatch&&req.method==='GET'){const repo=store.get(account,repoMatch[1]);return send(res,repo?200:404,repo||{error:'仓库不存在。'});}
    if(repoMatch&&req.method==='PUT'){
      if(!authUser)return send(res,401,{error:'游客仅支持浏览，请先登录后再保存整理。'});
      if(!store.get(account,repoMatch[1]))return send(res,404,{error:'仓库不存在。'});
      const input=await body(req),patch={id:Number(repoMatch[1]),...validateLabelPatch(input)};
      if(input.notes!==undefined){if(typeof input.notes!=='string'||input.notes.length>20000)invalid('备注最多 20000 个字符。');patch.notes=input.notes;}
      const updated=store.upsert(account,patch);return send(res,200,updated);
    }
    if(req.method==='GET'&&route==='/api/job')return send(res,200,job);
    if(req.method==='POST'&&route==='/api/job/cancel'){
      if(!authUser)return send(res,401,{error:'请先登录后再取消任务。'});
      if(!job.running)return send(res,200,{...job,cancelled:false});
      job.cancelled=true;job.phase='正在取消…';
      jobController?.abort(new Error('用户已取消任务'));
      return send(res,200,job);
    }
    if(req.method==='POST'&&['/api/organize','/api/enrich','/api/index'].includes(route)){
      if(!authUser)return send(res,401,{error:'游客仅支持浏览，请先登录后再执行更新任务。'});
      if(job.running||asking)return send(res,409,{error:'已有任务正在进行，请等待完成。'});validateConfig(config);
      const input=await body(req);const onlyIds=Array.isArray(input.ids)?input.ids.filter(Number.isSafeInteger).slice(0,10000):undefined;
      const work=route==='/api/organize'?(j,sig)=>organize({store,config,job:j,signal:sig}):route==='/api/enrich'?(j,sig)=>enrich({store,config,job:j,onlyIds,signal:sig}):(j,sig)=>indexEmbeddings(store,account,config,j,undefined,sig);
      return send(res,202,beginJob(work,route));
    }
    if(req.method==='POST'&&route==='/api/search/stream'){
      if(asking)return send(res,409,{error:'上一次搜索正在进行，请稍候。'});
      const input=await body(req);asking=true;
      const busyLocal=job.running&&isLocalBaseUrl(config.baseUrl);
      const searchCfg=authUser&&!busyLocal?config:{...config,apiKey:'',model:''};
      req.setTimeout?.(0);res.setTimeout?.(0);
      res.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-store','X-Accel-Buffering':'no','X-Content-Type-Options':'nosniff'});
      const emit=(event,payload)=>{if(!res.writableEnded)res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);};
      try{
        const resData=await searchRepositories({store,account,query:input.query,filters:input.filters||{},config:searchCfg,onTrace:t=>emit('trace',t)});
        if(busyLocal&&resData.engine==='local')resData.warnings=['本地模型正在后台处理任务，本次已自动使用 SQLite 极速检索。'];
        emit('result',resData);
      }catch(error){
        emit('error',{error:safeError(error)});
      }finally{
        asking=false;if(!res.writableEnded)res.end();
      }
      return;
    }
    if(req.method==='POST'&&route==='/api/search'){
      if(asking)return send(res,409,{error:'上一次搜索正在进行，请稍候。'});
      const input=await body(req);asking=true;
      // 本机模型正在跑后台批处理任务时，搜索直接走本地 SQLite，避免与 Ollama 抢占 GPU 导致双双超时卡死。
      const busyLocal=job.running&&isLocalBaseUrl(config.baseUrl);
      const searchCfg=authUser&&!busyLocal?config:{...config,apiKey:'',model:''};
      try{
        const resData=await searchRepositories({store,account,query:input.query,filters:input.filters||{},config:searchCfg});
        if(busyLocal&&resData.engine==='local')resData.warnings=['本地模型正在后台处理任务，本次已自动使用 SQLite 极速检索。'];
        return send(res,200,resData);
      }finally{asking=false;}
    }
    if(req.method==='POST'&&route==='/api/ask'){
      if(!authUser)return send(res,401,{error:'游客仅支持本地搜索，请先登录后再使用 AI 问答。'});
      if(asking)return send(res,409,{error:'上一条问题正在回答，请稍候。'});
      const input=await body(req);asking=true;try{return send(res,200,await askRepositories({store,account,question:input.question,filters:input.filters||{},config}));}finally{asking=false;}
    }
    if(req.method==='GET'&&route==='/api/logs'){
      if(!authUser)return send(res,401,{error:'请先登录后再查看服务端日志。'});
      const limit=Number(url.searchParams.get('limit')||100);
      return send(res,200,{retentionDays:Number(process.env.LOG_RETENTION_DAYS||3),items:readRecentLogs({limit})});
    }
    if(req.method==='GET'&&route==='/api/eval/summary'){
      const cases=await readEvalCases();
      const history=await readEvalHistory();
      const latestByCase={};
      for(const c of cases)latestByCase[c.id]={local:null,cloud:null};
      for(const row of history){
        if(!latestByCase[row.id])continue;
        const m=row.providerMode==='local'?'local':'cloud';
        const cur=latestByCase[row.id][m];
        if(!cur||(cur.engine!=='rag'&&row.engine==='rag'))latestByCase[row.id][m]=row;
      }
      const lCfg=configForMode('local'), cCfg=configForMode('cloud');
      const lStats=store.stats(account,embeddingSpace(lCfg));
      const cStats=store.stats(account,embeddingSpace(cCfg));
      return send(res,200,{
        cases,
        latestByCase,
        history:history.slice(0,50),
        models:{
          local:{model:lCfg.model||'',embeddingModel:lCfg.embeddingModel||'',ready:Boolean(lCfg.model),vectorCoverage:`${lStats.embedded}/${lStats.chunks}`},
          cloud:{model:cCfg.model||'',embeddingModel:cCfg.embeddingModel||'',ready:Boolean(hasLlmAuth(cCfg)&&cCfg.model),vectorCoverage:`${cStats.embedded}/${cStats.chunks}`},
        },
      });
    }
    if(req.method==='POST'&&route==='/api/eval/run'){
      if(!authUser)return send(res,401,{error:'游客仅支持查看评测结果，请先登录后再运行评测。'});
      if(asking||job.running)return send(res,409,{error:'已有任务或搜索正在进行，请稍候再试。'});
      const input=await body(req);
      const reqMode=['local','cloud','both'].includes(input.mode)?input.mode:'both';
      const modes=reqMode==='both'?['cloud','local']:[reqMode];
      const allCases=await readEvalCases();
      const targetCases=input.caseId&&input.caseId!=='all'?allCases.filter(c=>c.id===input.caseId):allCases;
      if(!targetCases.length)return send(res,400,{error:'未找到指定的评测用例。'});
      asking=true;
      let aborted=false;
      req.on('close',()=>{aborted=true;});
      req.setTimeout?.(0);res.setTimeout?.(0);
      res.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-store','X-Accel-Buffering':'no','X-Content-Type-Options':'nosniff'});
      const emit=(event,payload)=>{if(!res.writableEnded)res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);};
      const tasks=[];
      for(const m of modes)for(const item of targetCases)tasks.push({mode:m,item});
      emit('start',{total:tasks.length,modes,caseCount:targetCases.length});
      try{
        let done=0;
        for(const {mode:m,item} of tasks){
          if(aborted)break;
          const runCfg=configForMode(m);
          const stats=store.stats(account,embeddingSpace(runCfg));
          emit('progress',{done,total:tasks.length,mode:m,id:item.id,query:item.query,model:runCfg.model||'未配置'});
          const started=Date.now();
          const result=await searchRepositories({store,account,query:item.query,config:runCfg});
          const durationMs=Date.now()-started;
          const metrics=scoreEvalCase(item,result);
          const record={
            time:new Date().toISOString(),
            providerMode:m,
            model:runCfg.model||'',
            embeddingModel:runCfg.embeddingModel||'',
            vectorCoverage:`${stats.embedded}/${stats.chunks}`,
            durationMs,
            ...metrics,
          };
          await appendFile(evalHistoryFile,JSON.stringify(record)+'\n','utf8');
          done++;
          emit('case_done',{done,total:tasks.length,record});
        }
        emit('done',{aborted,done});
      }catch(error){
        emit('error',{error:safeError(error)});
      }finally{
        asking=false;if(!res.writableEnded)res.end();
      }
      return;
    }
    if(req.method==='GET'&&route==='/api/export')return send(res,200,store.export());
    const files={'/':['index.html','text/html; charset=utf-8'],'/app.js':['app.js','text/javascript; charset=utf-8'],'/style.css':['style.css','text/css; charset=utf-8'],'/eval.html':['eval.html','text/html; charset=utf-8'],'/eval.js':['eval.js','text/javascript; charset=utf-8']};
    if(req.method==='GET'&&files[route]){const[name,type]=files[route];return send(res,200,await readFile(path.join(root,'public',name)),type);}
    send(res,404,{error:'页面不存在。'});
  }catch(error){
    logError('http',safeError(error),{method:req.method,route:req.url,detail:error?.message,code:error?.code});
    send(res,400,{error:safeError(error)});
  }
});
server.requestTimeout=30000;
server.listen(Number(process.env.PORT||4318),'127.0.0.1',()=>console.log(`GitHub Sort Out · SQLite 已启动：http://127.0.0.1:${server.address().port}`));
server.on('error',error=>{console.error(error.code==='EADDRINUSE'?'端口占用，请使用 PORT=4319 npm start。':`服务启动失败：${error.code}`);store.close();process.exitCode=1;});
for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>server.close(()=>{store.close();process.exit(0);}));
