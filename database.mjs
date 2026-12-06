/**
 * SQLite 仓库资料库存储层：
 * - 管理 accounts、repositories、repository_fts（trigram）、chunks、chunk_fts（bigram + 加权 BM25）与 embeddings；
 * - 通过 repository_categories / repository_uses 维护多对多标签；
 * - 依赖 content_hash 做增量更新，未改动内容不重建切片和向量。
 */
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';

import { labelValues } from './labels.mjs';
export { USES } from './labels.mjs';
export const digest = text => createHash('sha256').update(text).digest('hex');
const json = text => JSON.parse(text || '{}');
const like = term => `%${term.replace(/[\\%_]/g, '\\$&')}%`;
/** 对超长 Markdown 章节按自然段落聚合切块，超长单段再用滑窗兜底。 */
function splitLongBlock(text, size = 600, overlap = 80) {
  const clean = (text || '').trim();
  if (!clean) return [];
  if (clean.length <= size) return [clean];
  const paragraphs = clean.split(/\n{2,}/).map(p => p.trim()).filter(Boolean);
  const chunks = [];
  let buf = '';
  for (const para of paragraphs) {
    if (para.length > size) {
      if (buf) { chunks.push(buf); buf = ''; }
      const step = Math.max(100, size - overlap);
      for (let start = 0; start < para.length; start += step) {
        const part = para.slice(start, start + size).trim();
        if (part) chunks.push(part);
        if (start + size >= para.length) break;
      }
      continue;
    }
    const candidate = buf ? `${buf}\n\n${para}` : para;
    if (candidate.length <= size) {
      buf = candidate;
    } else {
      if (buf) chunks.push(buf);
      const tail = buf && overlap > 0 ? buf.slice(-overlap).trim() : '';
      buf = tail && tail.length + para.length + 2 <= size ? `${tail}\n\n${para}` : para;
    }
  }
  if (buf) chunks.push(buf);
  return chunks;
}
/**
 * Markdown 标题感知切块器：
 * 追踪代码块围栏状态，避免把代码块内的 `# 注释` 误判为章节标题。
 */
export function chunkMarkdown(text, size = 600, overlap = 80) {
  const normalized = String(text || '').replace(/\r\n/g, '\n').trim();
  if (!normalized) return [];
  const sections = [];
  let curHeading = '', curLines = [], inCodeBlock = false;
  for (const line of normalized.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.startsWith('```')) { inCodeBlock = !inCodeBlock; curLines.push(line); continue; }
    if (!inCodeBlock) {
      const m = trimmed.match(/^#{1,3}\s+(.+?)\s*$/);
      if (m) {
        if (curLines.some(l => l.trim())) sections.push({ heading: curHeading, lines: curLines });
        curHeading = m[1].trim().slice(0, 180);
        curLines = [];
        continue;
      }
    }
    curLines.push(line);
  }
  if (curLines.some(l => l.trim())) sections.push({ heading: curHeading, lines: curLines });
  const results = [];
  for (const { heading, lines } of sections) {
    const body = lines.join('\n').trim();
    for (const part of splitLongBlock(body, size, overlap)) results.push({ heading, content: part });
  }
  return results;
}
export function splitChunks(text, size = 600, overlap = 80) {
  return chunkMarkdown(text, size, overlap).map(c => c.content);
}
/**
 * 轻量中英文混合分词：
 * 英文技术词保留完整词元，中文连续片段展开为双字 bigram，
 * 让 SQLite FTS5 unicode61 也能对中文做 BM25 相关性排序。
 */
export function tokenizeForFts(raw) {
  if (!raw) return '';
  const tokens = [];
  for (const m of String(raw).toLowerCase().matchAll(/[a-z0-9_+#.-]{2,}/g)) {
    const cleaned = m[0].replace(/[^a-z0-9_]/g, '');
    if (cleaned.length >= 2) tokens.push(cleaned);
  }
  for (const m of String(raw).matchAll(/[\u4e00-\u9fff]+/g)) {
    const zh = m[0];
    if (zh.length <= 2) tokens.push(zh);
    else for (let i = 0; i < zh.length - 1; i++) tokens.push(zh.slice(i, i + 2));
  }
  return tokens.join(' ');
}
export function searchText(r) {
  return [r.name,r.fullName,r.url,r.homepage,r.owner,r.description,r.summary,r.detailedDescription,...(r.features || []),...(r.useCases || []),...(r.techStack || []),...(r.limitations || []),...(r.categories || [r.category]),...(r.tags || []),...(r.topics || []),r.language,...(r.personalUses?.length ? r.personalUses : ['未标记']),r.notes,r.readmeText].filter(Boolean).join('\n');
}
export class RepositoryStore {
  constructor(file) {
    this.db = new DatabaseSync(file);
    this.db.exec(`PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS accounts (username TEXT PRIMARY KEY, last_sync TEXT, seeded_at TEXT);
      CREATE TABLE IF NOT EXISTS repositories (
        pk INTEGER PRIMARY KEY, account TEXT NOT NULL REFERENCES accounts(username), repo_id INTEGER NOT NULL,
        name TEXT NOT NULL, owner TEXT NOT NULL, url TEXT NOT NULL, homepage TEXT NOT NULL DEFAULT '',
        category TEXT NOT NULL DEFAULT '其他与待确认', language TEXT NOT NULL DEFAULT '未提供', fork INTEGER NOT NULL DEFAULT 0,
        archived INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'pending',
        personal_use TEXT NOT NULL DEFAULT '未标记', notes TEXT NOT NULL DEFAULT '',
        details TEXT NOT NULL DEFAULT '', readme TEXT NOT NULL DEFAULT '', search_text TEXT NOT NULL,
        content_hash TEXT NOT NULL, data_json TEXT NOT NULL, UNIQUE(account, repo_id));
      CREATE INDEX IF NOT EXISTS repo_account_category ON repositories(account,category);
      CREATE INDEX IF NOT EXISTS repo_status ON repositories(account,status);
      CREATE VIRTUAL TABLE IF NOT EXISTS repository_fts USING fts5(search_text, tokenize='trigram');
      CREATE TABLE IF NOT EXISTS chunks (id INTEGER PRIMARY KEY, repo_pk INTEGER NOT NULL REFERENCES repositories(pk) ON DELETE CASCADE, ordinal INTEGER NOT NULL, heading TEXT NOT NULL DEFAULT '', text TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS chunks_repo ON chunks(repo_pk);
      CREATE VIRTUAL TABLE IF NOT EXISTS chunk_fts USING fts5(meta, body, tokenize='unicode61');
      CREATE TABLE IF NOT EXISTS embeddings (chunk_id INTEGER NOT NULL REFERENCES chunks(id) ON DELETE CASCADE, space TEXT NOT NULL, vector_json TEXT NOT NULL, PRIMARY KEY(chunk_id,space));
      CREATE TABLE IF NOT EXISTS repository_categories (repo_pk INTEGER NOT NULL REFERENCES repositories(pk) ON DELETE CASCADE, category TEXT NOT NULL, position INTEGER NOT NULL, PRIMARY KEY(repo_pk,category));
      CREATE INDEX IF NOT EXISTS category_membership ON repository_categories(category,repo_pk);
      CREATE TABLE IF NOT EXISTS repository_uses (repo_pk INTEGER NOT NULL REFERENCES repositories(pk) ON DELETE CASCADE, personal_use TEXT NOT NULL, position INTEGER NOT NULL, PRIMARY KEY(repo_pk,personal_use));
      CREATE INDEX IF NOT EXISTS use_membership ON repository_uses(personal_use,repo_pk);`);
    this.upgradeChunkSchema();
    this.migrateLabels();
  }
  /** 无损升级旧库 chunks.heading 与 chunk_fts(meta, body) 结构，保留既有向量。 */
  upgradeChunkSchema() {
    const chunkCols = this.db.prepare('PRAGMA table_info(chunks)').all().map(c => c.name);
    if (!chunkCols.includes('heading')) this.db.exec("ALTER TABLE chunks ADD COLUMN heading TEXT NOT NULL DEFAULT ''");
    const ftsCols = this.db.prepare('PRAGMA table_info(chunk_fts)').all().map(c => c.name);
    if (!ftsCols.includes('meta')) {
      this.transaction(() => {
        this.db.exec("DROP TABLE IF EXISTS chunk_fts; CREATE VIRTUAL TABLE chunk_fts USING fts5(meta, body, tokenize='unicode61');");
        const rows = this.db.prepare('SELECT c.id, c.heading, c.text, r.name, r.owner, r.category, r.personal_use, r.notes FROM chunks c JOIN repositories r ON r.pk=c.repo_pk').all();
        const insert = this.db.prepare('INSERT INTO chunk_fts(rowid,meta,body) VALUES(?,?,?)');
        for (const row of rows) {
          const meta = `${row.owner}/${row.name} ${row.category} ${row.personal_use} ${row.notes} ${row.heading}`;
          insert.run(row.id, tokenizeForFts(meta), tokenizeForFts(row.text));
        }
      });
    }
  }
  migrateLabels() {
    if(this.db.prepare('SELECT 1 FROM meta WHERE key=?').get('multi_labels_v1'))return;
    this.transaction(()=>{
      const rows=this.db.prepare('SELECT account,data_json FROM repositories').all();
      for(const row of rows)this._upsert(row.account,json(row.data_json));
      this.db.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run('multi_labels_v1',new Date().toISOString());
      this.db.exec('PRAGMA user_version=2');
    });
  }
  close() { this.db.close(); }
  transaction(fn) { this.db.exec('BEGIN IMMEDIATE');try { const result = fn(); this.db.exec('COMMIT');return result; } catch(error) { this.db.exec('ROLLBACK');throw error; } }
  hasMigration() { return !!this.db.prepare('SELECT 1 FROM meta WHERE key=?').get('json_import_v1'); }
  migrate(state) {
    if (this.hasMigration()) return false;
    this.transaction(() => {
      for (const [account,value] of Object.entries(state.accounts || {})) {
        this.db.prepare('INSERT OR IGNORE INTO accounts(username,last_sync,seeded_at) VALUES(?,?,?)').run(account.toLowerCase(),value.lastSync || null,value.seededAt || null);
        for (const item of Object.values(value.repositories || {})) this._upsert(account,item);
      }
      this.db.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run('json_import_v1',new Date().toISOString());
    });
    return true;
  }
  getAccount(account) { return this.db.prepare('SELECT last_sync AS lastSync, seeded_at AS seedDate FROM accounts WHERE username=?').get(account.toLowerCase()) || { lastSync:null,seedDate:null }; }
  get(account,id) { const row = this.db.prepare('SELECT data_json FROM repositories WHERE account=? AND repo_id=?').get(account.toLowerCase(),Number(id));return row ? json(row.data_json) : null; }
  list(account) { return this.db.prepare('SELECT data_json FROM repositories WHERE account=? ORDER BY name COLLATE NOCASE').all(account.toLowerCase()).map(row=>json(row.data_json)); }
  /** 写入/更新单条仓库并维护多对多标签；仅在内容哈希变化时重建 FTS 与切片。 */
  _upsert(account,patch) {
    account = account.toLowerCase();
    this.db.prepare('INSERT OR IGNORE INTO accounts(username) VALUES(?)').run(account);
    const existing = this.db.prepare('SELECT * FROM repositories WHERE account=? AND repo_id=?').get(account,Number(patch.id));
    const previous=existing?json(existing.data_json):{};
    const r = { notes:'',detailedDescription:'',readmeText:'',...previous,...patch,...labelValues(patch,previous) };
    r.owner ||= (r.fullName || '').split('/')[0] || account;
    r.url = `https://github.com/${r.fullName || `${r.owner}/${r.name}`}`;
    const text = searchText(r), hash = digest(text);
    const columns = [account,r.id,r.name,r.owner,r.url,r.homepage || '',r.category || '其他与待确认',r.language || '未提供',Number(!!r.fork),Number(!!r.archived),r.classificationStatus || 'pending',r.personalUse,r.notes,r.detailedDescription,r.readmeText,text,hash,JSON.stringify(r)];
    const names = 'account,repo_id,name,owner,url,homepage,category,language,fork,archived,status,personal_use,notes,details,readme,search_text,content_hash,data_json';
    this.db.prepare(`INSERT INTO repositories(${names}) VALUES(${columns.map(()=>'?').join(',')}) ON CONFLICT(account,repo_id) DO UPDATE SET ${names.split(',').slice(2).map(n=>`${n}=excluded.${n}`).join(',')}`).run(...columns);
    const pk = existing?.pk || this.db.prepare('SELECT pk FROM repositories WHERE account=? AND repo_id=?').get(account,r.id).pk;
    this.db.prepare('DELETE FROM repository_categories WHERE repo_pk=?').run(pk);
    for(const [position,category]of r.categories.entries())this.db.prepare('INSERT INTO repository_categories(repo_pk,category,position) VALUES(?,?,?)').run(pk,category,position);
    this.db.prepare('DELETE FROM repository_uses WHERE repo_pk=?').run(pk);
    for(const [position,use]of r.personalUses.entries())this.db.prepare('INSERT INTO repository_uses(repo_pk,personal_use,position) VALUES(?,?,?)').run(pk,use,position);
    if (existing?.content_hash === hash) return r;
    this.db.prepare('DELETE FROM repository_fts WHERE rowid=?').run(pk);
    this.db.prepare('INSERT INTO repository_fts(rowid,search_text) VALUES(?,?)').run(pk,text);
    const heading = `${r.fullName}\n${r.url}\n主题：${r.categories.join('、')}\n个人用途：${r.personalUses.join('、') || '未标记'}\n备注：${r.notes}\n`;
    const readmeHeading = `${r.fullName}\n${r.url}\n`;
    const metaText = `${r.fullName} ${(r.categories || []).join(' ')} ${(r.personalUses || []).join(' ')} ${r.notes} ${(r.topics || []).join(' ')} ${(r.tags || []).join(' ')}`;
    // 将「元信息 + 中文详细说明 + 备注」与「原始 README」拆开切片，并按切片文本复用旧 chunk.id，
    // 这样改备注、改分类或补全详细说明时，几十条未变的 README 原始切片向量可直接保留，无需全部重算。
    const profileBody = [r.description,r.summary,r.detailedDescription,...(r.features || []),...(r.useCases || []),...(r.techStack || []),...(r.limitations || []),(r.tags || []).join(' '),(r.topics || []).join(' ')].filter(Boolean).join('\n\n');
    const profileParts = chunkMarkdown(profileBody || r.name);
    const readmeParts = r.readmeText ? chunkMarkdown(r.readmeText) : [];
    const desired = [];
    for (const part of (profileParts.length ? profileParts : [{ heading: '', content: r.name }])) {
      const sectionLine = part.heading ? `章节：${part.heading}\n` : '';
      desired.push({ heading: part.heading, text: heading + sectionLine + part.content, body: part.content });
    }
    for (const part of readmeParts) {
      const sectionLine = part.heading ? `章节：${part.heading}\n` : '';
      desired.push({ heading: part.heading, text: readmeHeading + sectionLine + part.content, body: part.content });
    }
    const oldRows = this.db.prepare('SELECT id, text FROM chunks WHERE repo_pk=? ORDER BY ordinal').all(pk);
    const reusable = new Map();
    for (const row of oldRows) {
      const list = reusable.get(row.text) || [];
      list.push(row.id);
      reusable.set(row.text, list);
    }
    const updateChunk = this.db.prepare('UPDATE chunks SET ordinal=?, heading=? WHERE id=?');
    const insertChunk = this.db.prepare('INSERT INTO chunks(repo_pk,ordinal,heading,text) VALUES(?,?,?,?)');
    const deleteFts = this.db.prepare('DELETE FROM chunk_fts WHERE rowid=?');
    const insertFts = this.db.prepare('INSERT INTO chunk_fts(rowid,meta,body) VALUES(?,?,?)');
    for (const [i, item] of desired.entries()) {
      const pool = reusable.get(item.text);
      let chunkId;
      if (pool && pool.length) {
        chunkId = pool.shift();
        updateChunk.run(i, item.heading, chunkId);
        deleteFts.run(chunkId);
      } else {
        chunkId = Number(insertChunk.run(pk, i, item.heading, item.text).lastInsertRowid);
      }
      insertFts.run(chunkId, tokenizeForFts(`${metaText} ${item.heading}`), tokenizeForFts(item.body));
    }
    const deleteChunk = this.db.prepare('DELETE FROM chunks WHERE id=?');
    for (const ids of reusable.values()) {
      for (const staleId of ids) {
        deleteFts.run(staleId);
        deleteChunk.run(staleId);
      }
    }
    return r;
  }
  upsert(account,patch) { return this.transaction(()=>this._upsert(account,patch)); }
  sync(account,repos,lastSync) {
    this.transaction(()=>{
      this.db.prepare('INSERT OR IGNORE INTO accounts(username) VALUES(?)').run(account.toLowerCase());
      const seen = new Set(repos.map(r=>r.id));
      for (const old of this.list(account)) if (!seen.has(old.id)) this._upsert(account,{id:old.id,inCurrentSnapshot:false});
      for (const r of repos) this._upsert(account,{...r,inCurrentSnapshot:true});
      this.db.prepare('UPDATE accounts SET last_sync=? WHERE username=?').run(lastSync,account.toLowerCase());
    });
  }
  /** 构建参数化 WHERE 子句与绑定参数；同一维度多选采用 OR，不同维度采用 AND。 */
  filters(account,options={}) {
    const clauses=['r.account=?'], args=[account.toLowerCase()];
    for (const [key,col] of [['language','language'],['owner','owner']]) if (options[key] && options[key]!=='all') {clauses.push(`r.${col}=? COLLATE NOCASE`);args.push(String(options[key]));}
    for(const [key,table,col]of [['category','repository_categories','category'],['personalUse','repository_uses','personal_use']]){
      const plural=key==='category'?'categories':'personalUses';
      const values=[...new Set((Array.isArray(options[plural])?options[plural]:options[key]&&options[key]!=='all'?[options[key]]:[]).filter(v=>typeof v==='string'&&v!=='all'))];
      if(!values.length)continue;
      const marked=values.filter(v=>v!=='未标记'), conditions=[];
      if(marked.length){conditions.push(`EXISTS (SELECT 1 FROM ${table} labels WHERE labels.repo_pk=r.pk AND labels.${col} IN (${marked.map(()=>'?').join(',')}))`);args.push(...marked);}
      if(key==='personalUse'&&values.includes('未标记'))conditions.push('NOT EXISTS (SELECT 1 FROM repository_uses labels WHERE labels.repo_pk=r.pk)');
      if(conditions.length)clauses.push('('+conditions.join(' OR ')+')');
    }
    if (['own','fork'].includes(options.origin)) {clauses.push('r.fork=?');args.push(Number(options.origin==='fork'));}
    if (options.status==='done') clauses.push("r.status='done'");
    if (options.status==='pending') clauses.push("r.status!='done'");
    if (options.archived===true || options.archived===false) {clauses.push('r.archived=?');args.push(Number(options.archived));}
    if (options.q) for(const term of String(options.q).trim().split(/\s+/u).filter(Boolean).slice(0,20)){clauses.push("r.search_text LIKE ? ESCAPE '\\'");args.push(like(term));}
    return {clauses,args};
  }
  search(account,options={}) {
    const {clauses,args}=this.filters(account,{...options,q:''});
    const terms=String(options.q || '').trim().split(/\s+/u).filter(Boolean).slice(0,20);
    // trigram 加速 >=3 字符片段，短中文/标点使用 LIKE；所有值均绑定参数。
    for (const term of terms) {
      if ([...term].length>=3) {clauses.push('r.pk IN (SELECT rowid FROM repository_fts WHERE repository_fts MATCH ?)');args.push('"'+term.replace(/"/g,'""')+'"');}
      else {clauses.push("r.search_text LIKE ? ESCAPE '\\'");args.push(like(term));}
    }
    const sort={name:'r.name COLLATE NOCASE',created:"json_extract(r.data_json,'$.created') DESC",pushed:"json_extract(r.data_json,'$.pushed') DESC",category:'r.category,r.name COLLATE NOCASE'}[options.sort] || 'r.category,r.name COLLATE NOCASE';
    const where=clauses.join(' AND ');
    const total=this.db.prepare(`SELECT count(*) AS total FROM repositories r WHERE ${where}`).get(...args).total;
    const limit=Math.min(10000,Math.max(1,Number(options.limit)||10000));
    return { total, items:this.db.prepare(`SELECT r.data_json FROM repositories r WHERE ${where} ORDER BY ${sort} LIMIT ?`).all(...args,limit).map(row=>json(row.data_json)) };
  }
  stats(account,space='') {
    const overview=this.db.prepare("SELECT count(*) AS total,sum(fork=0) AS own,sum(fork=1) AS forks,sum(status='done') AS done,sum(length(details)>0) AS detailed,sum(length(readme)>0) AS readmes FROM repositories WHERE account=?").get(account.toLowerCase());
    const chunks=this.db.prepare('SELECT count(*) AS count FROM chunks c JOIN repositories r ON r.pk=c.repo_pk WHERE r.account=?').get(account.toLowerCase()).count;
    const embedded=this.db.prepare('SELECT count(*) AS count FROM embeddings e JOIN chunks c ON c.id=e.chunk_id JOIN repositories r ON r.pk=c.repo_pk WHERE r.account=? AND e.space=?').get(account.toLowerCase(),space).count;
    const categories=this.db.prepare('SELECT labels.category,count(*) AS count FROM repository_categories labels JOIN repositories r ON r.pk=labels.repo_pk WHERE r.account=? GROUP BY labels.category').all(account.toLowerCase());
    return {...overview,chunks,embedded,categories};
  }
  chunks(account,options={}) {
    const {clauses,args}=this.filters(account,options);
    return this.db.prepare(`SELECT c.id,c.repo_pk AS repoPk,c.ordinal,c.heading,c.text,r.repo_id AS repoId,r.name,r.url,r.category FROM chunks c JOIN repositories r ON r.pk=c.repo_pk WHERE ${clauses.join(' AND ')} ORDER BY c.id`).all(...args);
  }
  nextChunk(repoPk, ordinal, heading) {
    if (repoPk === undefined || ordinal === undefined) return null;
    const row = this.db.prepare('SELECT id,text,heading FROM chunks WHERE repo_pk=? AND ordinal=?').get(repoPk, ordinal + 1);
    return row && (!heading || row.heading === heading) ? row : null;
  }
  /** 切片级全文检索：优先按 meta/body 加权 BM25 排序，再用 LIKE 补足中文单字与 URL 片段。 */
  lexical(account,query,options={},limit=30) {
    const {clauses,args}=this.filters(account,options), terms=(Array.isArray(query)?query:String(query).split(/\s+/u)).map(t=>String(t).trim()).filter(Boolean).slice(0,20);
    if (!terms.length) return [];
    const ftsTokens=[...new Set(tokenizeForFts(terms.join(' ')).split(/\s+/).filter(Boolean))].slice(0,24);
    const ranked=ftsTokens.length?this.db.prepare(`SELECT c.id,c.repo_pk AS repoPk,c.ordinal,c.heading,c.text,r.repo_id AS repoId,r.name,r.url,r.category,bm25(chunk_fts,3.0,1.0) AS rank FROM chunk_fts JOIN chunks c ON c.id=chunk_fts.rowid JOIN repositories r ON r.pk=c.repo_pk WHERE chunk_fts MATCH ? AND ${clauses.join(' AND ')} ORDER BY rank LIMIT ?`).all(ftsTokens.map(t=>'"'+t.replace(/"/g,'""')+'"').join(' OR '),...args,limit):[];
    // LIKE 补足任意中文单字、特殊符号和 URL 精确子串。
    const likes=terms.map(()=>"c.text LIKE ? ESCAPE '\\'").join(' OR ');
    const extra=this.db.prepare(`SELECT c.id,c.repo_pk AS repoPk,c.ordinal,c.heading,c.text,r.repo_id AS repoId,r.name,r.url,r.category FROM chunks c JOIN repositories r ON r.pk=c.repo_pk WHERE ${clauses.join(' AND ')} AND (${likes}) ORDER BY c.ordinal,c.id LIMIT ?`).all(...args,...terms.map(like),limit);
    const seen=new Set(ranked.map(c=>c.id));return [...ranked,...extra.filter(c=>!seen.has(c.id))].slice(0,limit);
  }
  embeddingRows(account,space,options={}) {
    const {clauses,args}=this.filters(account,options);
    return this.db.prepare(`SELECT c.id,c.repo_pk AS repoPk,c.ordinal,c.heading,c.text,r.repo_id AS repoId,r.name,r.url,r.category,e.vector_json FROM embeddings e JOIN chunks c ON c.id=e.chunk_id JOIN repositories r ON r.pk=c.repo_pk WHERE e.space=? AND ${clauses.join(' AND ')}`).all(space,...args).map(row=>({...row,vector:json(row.vector_json)}));
  }
  missingEmbeddings(account,space) { return this.db.prepare('SELECT c.id,c.text FROM chunks c JOIN repositories r ON r.pk=c.repo_pk LEFT JOIN embeddings e ON e.chunk_id=c.id AND e.space=? WHERE r.account=? AND e.chunk_id IS NULL ORDER BY c.id').all(space,account.toLowerCase()); }
  saveEmbeddings(space,rows) { this.transaction(()=>{for (const row of rows) this.db.prepare('INSERT OR REPLACE INTO embeddings(chunk_id,space,vector_json) SELECT id,?,? FROM chunks WHERE id=? AND text=?').run(space,JSON.stringify(row.vector),row.id,row.text);}); }
  export() {
    const accounts={};for (const row of this.db.prepare('SELECT * FROM accounts').all()) accounts[row.username]={lastSync:row.last_sync,seededAt:row.seeded_at,repositories:Object.fromEntries(this.list(row.username).map(r=>[r.id,r]))};
    return {version:1,storage:'sqlite',exportedAt:new Date().toISOString(),accounts};
  }
}
