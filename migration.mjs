/**
 * 首次启动数据初始化与旧版 JSON 迁移模块：
 * - 若存在 data/repositories.json 则单事务迁入 SQLite（原文件保持不变作为备份）；
 * - 若为全新安装则导入内置 seed.json 与 seed-readmes.json；
 * - 通过 meta 表标记保证幂等，后续重启不会覆盖用户修改。
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { readJson } from './lib.mjs';

function intro(text) {
  const clean=text.replace(/```[\s\S]*?```/g,'').replace(/<[^>]*>/g,' ').replace(/!\[[^\]]*\]\([^)]*\)/g,'').replace(/\[([^\]]+)\]\([^)]*\)/g,'$1');
  const paragraphs=clean.split(/\n\s*\n/).map(p=>p.replace(/^#+\s*/gm,'').trim()).filter(p=>p.length>35&&!/\|.*\|/.test(p)&&!/(api[_ -]?key|password|密码|token=|ghp_)/i.test(p));
  return paragraphs.slice(0,5).join('\n\n').slice(0,1800);
}
export async function initializeStore(store,dataDir,root) {
  if(store.hasMigration())return {migrated:false};
  const legacy=await readJson(path.join(dataDir,'repositories.json'),{version:1,accounts:{}});
  const seed=await readJson(path.join(root,'seed.json'),{items:[]});
  const metadata=new Map(seed.items.map(r=>[r.id,r]));
  if(legacy.version!==1||!legacy.accounts)throw Error('原 JSON 数据格式无效，已停止迁移。原文件不会被改写。');
  if(!Object.keys(legacy.accounts).length){legacy.accounts.maoemao={repositories:Object.fromEntries(seed.items.map(r=>[r.id,r])),lastSync:seed.snapshot,seededAt:seed.snapshot};}
  const docs=await readJson(path.join(root,'seed-readmes.json'),{});
  for(const [account,data]of Object.entries(legacy.accounts))for(const repo of Object.values(data.repositories||{})){
    const doc=account.toLowerCase()==='maoemao'?docs[repo.name]:null;
    const meta=metadata.get(repo.id);
    if(meta?.fullName===repo.fullName){repo.homepage ||=meta.homepage||'';repo.topics ||=meta.topics||[];}
    if(!repo.readmeText&&doc?.status==='ok'){repo.readmeText=doc.text.slice(0,60000);repo.readmeStatus='ok';}
    repo.owner||=(repo.fullName||'').split('/')[0]||account;
    repo.personalUse||=repo.status&&['未标记','正在开发','近期学习','参考代码','收藏备用','待整理'].includes(repo.status)?repo.status:'未标记';
    repo.notes||=repo.note||'';
    if(!repo.detailedDescription){const excerpt=repo.readmeText?intro(repo.readmeText):'';repo.detailedDescription=[repo.summary,repo.description&&repo.description!==repo.summary?`项目原描述：${repo.description}`:'',excerpt?`README 内容摘录（尚未由模型扩写）：\n${excerpt}`:'未取得 README，详细能力与适用条件待补充确认。'].filter(Boolean).join('\n\n');repo.detailsSource='readme-excerpt';}
  }
  store.migrate(legacy);return {migrated:true};
}
