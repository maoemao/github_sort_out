import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { RepositoryStore, chunkMarkdown, tokenizeForFts } from '../database.mjs';
import { askRepositories, normalizeVector, embedTexts, modelText, parseDetailsMarkdown, parseJsonLenient, parseRerankOutput } from '../ai.mjs';
import { isLocalBaseUrl, classify, discoverLocalModels, readChatResponse, stripThinkTags, buildReadmeDigest, buildLocalChatRequest } from '../lib.mjs';
import { searchRepositories } from '../search.mjs';
import { getAuthUser } from '../auth.mjs';
import { enrich } from '../jobs.mjs';

const config = {
  username: 'maoemao',
  apiKey: 'test-key',
  model: 'mock-chat',
  baseUrl: 'https://example.test/v1',
  embeddingModel: 'mock-embedding',
};

const baseRepo = (id, extra = {}) => ({
  id,
  name: `repo-${id}`,
  fullName: `maoemao/repo-${id}`,
  url: `https://github.com/maoemao/repo-${id}`,
  owner: 'maoemao',
  description: 'demo',
  summary: '示例仓库',
  category: 'Agent 工具与 Skills',
  fork: true,
  classificationStatus: 'done',
  language: 'TypeScript',
  ...extra,
});

test('chunkMarkdown 识别章节标题、忽略代码块内井号并保留上下文重叠', () => {
  const md = [
    '## 第一节：输出护栏',
    '```python\n# 这不是章节标题\ndef check():\n    return True\n```',
    '输出护栏用于拦截模型虚报和幻觉。'.repeat(25),
    '## 第二节：长期记忆',
    '长期记忆保存在 SQLite 中，支持跨会话读取。',
  ].join('\n\n');

  const chunks = chunkMarkdown(md, 220, 40);
  assert.ok(chunks.length >= 3);
  assert.equal(chunks[0].heading, '第一节：输出护栏');
  assert.match(chunks[0].content, /# 这不是章节标题/);
  assert.equal(chunks.at(-1).heading, '第二节：长期记忆');
  assert.match(chunks.at(-1).content, /SQLite/);
});

test('tokenizeForFts 生成中文 bigram 与英文词元，BM25 命中标题/备注权重高于正文', () => {
  const tokens = tokenizeForFts('支持 HTTP2 与输出护栏机制');
  assert.match(tokens, /http2/);
  assert.match(tokens, /输出.*护栏/);

  const store = new RepositoryStore(':memory:');
  try {
    store.upsert('maoemao', baseRepo(1, { summary: '普通工具', readmeText: '正文里顺带提到了输出护栏。' }));
    store.upsert('maoemao', baseRepo(2, { summary: '输出护栏专精工具', notes: '核心就是输出护栏' }));
    const hits = store.lexical('maoemao', '输出护栏');
    assert.ok(hits.length >= 2);
    assert.equal(hits[0].repoId, 2);
  } finally {
    store.close();
  }
});

test('normalizeVector 归一化向量，且 minSimilarity 过滤低相关向量噪声', async () => {
  const norm = normalizeVector([3, 4]);
  assert.deepEqual(norm, [0.6, 0.8]);

  const store = new RepositoryStore(':memory:');
  try {
    store.upsert('maoemao', baseRepo(1, { summary: '相关语义仓库' }));
    store.upsert('maoemao', baseRepo(2, { summary: '低相关噪声仓库' }));
    const chunks = store.chunks('maoemao');
    const c1 = chunks.find(c => c.repoId === 1);
    const c2 = chunks.find(c => c.repoId === 2);
    store.saveEmbeddings(
      `8196117e2729864e7a0489e1f4d3b0b1`, // placeholder space overridden below
      [],
    );
    const { embeddingSpace } = await import('../ai.mjs');
    const space = embeddingSpace(config);
    store.saveEmbeddings(space, [
      { id: c1.id, text: c1.text, vector: normalizeVector([1, 0]) },
      { id: c2.id, text: c2.text, vector: normalizeVector([0.1, 0.995]) },
    ]);

    let calls = 0;
    const result = await askRepositories({
      store,
      account: 'maoemao',
      question: '语义检索测试',
      config: { ...config, minSimilarity: 0.35 },
      embed: async () => [[1, 0]],
      chat: async messages => {
        calls++;
        if (calls === 1) return JSON.stringify({ terms: [], filters: {} });
        const ev = JSON.parse(messages[1].content);
        assert.deepEqual(ev.sources.map(s => s.repoId), [1]);
        return JSON.stringify({ answer: '命中 [1]', sourceIds: [1] });
      },
    });
    assert.deepEqual(result.sources.map(s => s.repoId), [1]);
  } finally {
    store.close();
  }
});

test('相邻同章节片段自动扩展，且引用校验失败后自动触发一次改写并成功', async () => {
  const store = new RepositoryStore(':memory:');
  try {
    const longSec = '第一段核心机制说明。\n\n' + '第二段补充细节说明。'.repeat(25);
    store.upsert('maoemao', baseRepo(1, { summary: '护栏机制', readmeText: `## 核心机制\n\n${longSec}` }));

    let calls = 0;
    const result = await askRepositories({
      store,
      account: 'maoemao',
      question: '核心机制',
      config: { ...config, embeddingModel: '' },
      chat: async messages => {
        calls++;
        if (calls === 1) return JSON.stringify({ terms: ['核心机制'], filters: {} });
        if (calls === 2) {
          const ev = JSON.parse(messages[1].content);
          assert.match(ev.sources[0].excerpts[0], /第二段补充细节/);
          return JSON.stringify({ answer: '错误引用 [99]', sourceIds: [999] });
        }
        assert.equal(calls, 3);
        assert.match(messages.at(-1).content, /校验未通过/);
        return JSON.stringify({ answer: '修正后引用 [1]', sourceIds: [1] });
      },
    });
    assert.equal(calls, 3);
    assert.equal(result.answer, '修正后引用 [1]');
    assert.equal(result.sources[0].used, true);
  } finally {
    store.close();
  }
});

test('embedTexts 兼容省略 index 或批量全部返回 index:0 的响应（Gemini OpenAI 兼容接口）', async () => {
  const vectors = await embedTexts(
    ['a', 'b'],
    { ...config, embeddingModel: 'gemini-embedding-001' },
    async (_url, req) => {
      const body = JSON.parse(req.body);
      assert.equal(body.dimensions, 768);
      return Response.json({ data: [{ index: 0, embedding: [3, 4] }, { index: 0, embedding: [0, 5] }] });
    },
  );
  assert.deepEqual(vectors, [[0.6, 0.8], [0, 1]]);
});

test('本地模型服务（Ollama/LM Studio 等）支持免 API Key 调用分类、问答、Embedding 与 RAG', async () => {
  assert.equal(isLocalBaseUrl('http://127.0.0.1:11434/v1'), true);
  assert.equal(isLocalBaseUrl('http://localhost:1234/v1'), true);
  assert.equal(isLocalBaseUrl('http://192.168.1.10:11434/v1'), true);
  assert.equal(isLocalBaseUrl('https://api.openai.com/v1'), false);

  const localCfg = { username: 'maoemao', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:7b', apiKey: '', embeddingModel: 'nomic-embed-text' };

  const chatRes = await modelText([{ role: 'user', content: 'hi' }], localCfg, async (url, req) => {
    assert.equal(url, 'http://127.0.0.1:11434/v1/chat/completions');
    assert.equal(req.headers.Authorization, undefined);
    return Response.json({ choices: [{ message: { content: 'ok' } }] });
  });
  assert.equal(chatRes, 'ok');

  const cls = await classify(
    { full_name: 'maoemao/demo', fork: false, description: 'demo', language: 'JavaScript' },
    { text: 'README' },
    localCfg,
    async (url, req) => {
      assert.equal(url, 'http://127.0.0.1:11434/v1/chat/completions');
      assert.equal(req.headers.Authorization, undefined);
      return Response.json({ choices: [{ message: { content: JSON.stringify({ categories: ['Agent 工具与 Skills'], summary: '本地模型分类测试说明文本足够长。' }) } }] });
    },
  );
  assert.equal(cls.category, 'Agent 工具与 Skills');

  const vecs = await embedTexts(['hello'], localCfg, async (url, req) => {
    assert.equal(url, 'http://127.0.0.1:11434/v1/embeddings');
    assert.equal(req.headers.Authorization, undefined);
    return Response.json({ data: [{ index: 0, embedding: [3, 4] }] });
  });
  assert.deepEqual(vecs, [[0.6, 0.8]]);

  const store = new RepositoryStore(':memory:');
  try {
    store.upsert('maoemao', baseRepo(1, { summary: '本地模型检索测试' }));
    const searchRes = await searchRepositories({
      store,
      account: 'maoemao',
      query: '本地模型',
      config: localCfg,
      ask: async () => ({ answer: '命中 [1]', sources: [{ repoId: 1, name: 'repo-1' }], mode: 'SQLite 筛选 + 全文 RAG', warnings: [] }),
    });
    assert.equal(searchRes.engine, 'rag');
    assert.equal(searchRes.answer, '命中 [1]');
  } finally {
    store.close();
  }
});

test('本机直连（127.0.0.1/localhost）免登录，公网域名与反代请求仍需登录', () => {
  assert.ok(getAuthUser({ headers: { host: '127.0.0.1:4318' }, socket: { remoteAddress: '127.0.0.1' } }));
  assert.ok(getAuthUser({ headers: { host: 'localhost:4318' }, socket: { remoteAddress: '::1' } }));
  assert.equal(getAuthUser({ headers: { host: 'github.tonyzou.biz' }, socket: { remoteAddress: '127.0.0.1' } }), null);
  assert.equal(getAuthUser({ headers: { host: '127.0.0.1:4318', 'x-forwarded-for': '1.2.3.4' }, socket: { remoteAddress: '127.0.0.1' } }), null);
});

test('discoverLocalModels 自动探测本机 Ollama / LM Studio 并区分聊天与向量模型', async () => {
  const res = await discoverLocalModels({
    fetcher: async url => {
      if (url === 'http://127.0.0.1:11434/v1/models') {
        return Response.json({ data: [{ id: 'qwen2.5:7b' }, { id: 'nomic-embed-text' }] });
      }
      throw new Error('ECONNREFUSED');
    },
  });
  assert.equal(res.providers.length, 1);
  assert.equal(res.providers[0].name, 'Ollama');
  assert.deepEqual(res.providers[0].models, [
    { id: 'qwen2.5:7b', isEmbedding: false },
    { id: 'nomic-embed-text', isEmbedding: true },
  ]);
});

test('readChatResponse 支持 SSE 流式统计正文与思考吐字数，stripThinkTags 清理思考标签', async () => {
  assert.equal(stripThinkTags('<think>先思考一下</think>{"a":1}'), '{"a":1}');
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"reasoning":"思考中"}}]}\n\n'));
      controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"{\\"ok\\":true}"}}]}\n\n'));
      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      controller.close();
    },
  });
  const response = new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
  let lastProgress = null;
  const text = await readChatResponse(response, p => { lastProgress = p; });
  assert.equal(text, '{"ok":true}');
  assert.equal(lastProgress.outputChars, 11);
  assert.equal(lastProgress.reasoningChars, 3);
  assert.equal(lastProgress.totalChars, 14);
});

test('buildReadmeDigest 提炼长 README 大纲，buildLocalChatRequest 为 Ollama 生成防 Swap /api/chat 参数并支持 NDJSON 流', async () => {
  const longMd = '# 主标题\n\n开头介绍。\n\n' + '填充内容。'.repeat(500) + '\n\n## 核心功能\n\n细节说明';
  const digest = buildReadmeDigest(longMd, 120);
  assert.match(digest, /# 主标题/);
  assert.match(digest, /## 核心功能/);
  assert.ok(digest.length < 400);

  const req = buildLocalChatRequest('http://127.0.0.1:11434/v1', 'qwen3.5:4b', [{ role: 'user', content: 'hi' }]);
  assert.equal(req.endpoint, 'http://127.0.0.1:11434/api/chat');
  assert.equal(req.body.think, false);
  assert.equal(req.body.keep_alive, '15s');
  assert.equal(req.body.options.num_ctx, 2048);

  const encoder = new TextEncoder();
  const ndjson = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('{"message":{"content":"{\\"ok\\":"},"done":false}\n'));
      controller.enqueue(encoder.encode('{"message":{"content":"true}"},"done":true}\n'));
      controller.close();
    },
  });
  const res = new Response(ndjson, { headers: { 'content-type': 'application/x-ndjson' } });
  let progress = null;
  const text = await readChatResponse(res, p => { progress = p; });
  assert.equal(text, '{"ok":true}');
  assert.equal(progress.outputChars, 11);
});

test('后台任务支持通过 AbortSignal 立即取消，已完成条目保留', async () => {
  const store = new RepositoryStore(':memory:');
  try {
    store.upsert('maoemao', baseRepo(1, { readmeText: 'English readme 1' }));
    store.upsert('maoemao', baseRepo(2, { readmeText: 'English readme 2' }));
    const controller = new AbortController();
    const job = { running: true, phase: '', total: 0, skipped: 0, succeeded: 0, failed: 0, current: '', cancelled: false };
    let calls = 0;
    await enrich({
      store,
      config,
      job,
      signal: controller.signal,
      analyze: async () => {
        calls++;
        if (calls === 1) {
          controller.abort();
          job.cancelled = true;
          return { detailedDescription: '中文详细说明内容'.repeat(10), features: ['中文能力'], useCases: ['中文场景'], techStack: [], limitations: [] };
        }
        assert.fail('取消后不应继续处理下一条');
      },
    });
    assert.equal(calls, 1);
    assert.equal(job.phase, '已取消');
  } finally {
    store.close();
  }
});

test('parseDetailsMarkdown 按固定 Markdown 标题拆分为 5 个结构化字段并兼容 JSON 回退', () => {
  const md = `## 详细说明
这是一个基于 SQLite 与 Node.js 构建的本地仓库管理与智能检索工具，能够把英文项目文档自动整理成中文资料。

## 关键能力
- 自动同步公开仓库元数据
- 支持全文与向量混合检索

## 适用场景
1. 个人收藏仓库快速查找
2. 离线知识库整理

## 技术栈
- Node.js
- SQLite

## 限制与待确认
- 仅支持公开仓库`;
  const parsed = parseDetailsMarkdown(md);
  assert.match(parsed.detailedDescription, /本地仓库管理/);
  assert.deepEqual(parsed.features, ['自动同步公开仓库元数据', '支持全文与向量混合检索']);
  assert.deepEqual(parsed.useCases, ['个人收藏仓库快速查找', '离线知识库整理']);
  assert.deepEqual(parsed.techStack, ['Node.js', 'SQLite']);
  assert.deepEqual(parsed.limitations, ['仅支持公开仓库']);
});

test('askRepositories 通过 onTrace 实时输出 7 步白盒执行轨迹', async () => {
  const store = new RepositoryStore(':memory:');
  try {
    store.upsert('maoemao', baseRepo(1, { summary: '白盒追踪示例仓库' }));
    const snapshots = [];
    let calls = 0;
    const result = await askRepositories({
      store,
      account: 'maoemao',
      question: '白盒追踪',
      config: { ...config, embeddingModel: '' },
      onTrace: t => snapshots.push(t.map(s => s.stage)),
      chat: async () => (++calls === 1 ? JSON.stringify({ terms: ['白盒追踪'], filters: {} }) : JSON.stringify({ answer: '命中 [1]', sourceIds: [1] })),
    });
    assert.ok(snapshots.length >= 6);
    assert.deepEqual(result.trace.map(s => s.stage), ['plan', 'filter', 'lexical', 'vector', 'fusion', 'generate', 'guardrail']);
    assert.equal(result.trace.at(-1).status, 'done');
  } finally {
    store.close();
  }
});

test('候选仓库超过 6 个时自动触发两阶段大模型目录重排，淘汰弱相关项并记录轨迹', async () => {
  const store = new RepositoryStore(':memory:');
  try {
    for (let i = 1; i <= 8; i++) {
      store.upsert('maoemao', baseRepo(i, { name: `design-${i}`, summary: `设计工具合集第 ${i} 号` }));
    }
    let calls = 0;
    const result = await askRepositories({
      store,
      account: 'maoemao',
      question: '设计工具',
      config: { ...config, embeddingModel: '' },
      chat: async () => {
        calls++;
        if (calls === 1) return JSON.stringify({ terms: ['设计工具'], filters: {} });
        if (calls === 2) return JSON.stringify({ selected: [7, 8], reason: '仅 7 和 8 最符合需求' });
        return JSON.stringify({ answer: '最推荐 [1] 和 [2]', sourceIds: [resultIds()[0], resultIds()[1]] });
      },
    });
    function resultIds() { return [7, 8]; }
    assert.equal(calls, 3);
    assert.ok(result.trace.some(s => s.stage === 'rerank' && s.status === 'done'));
    const rerankTrace = result.trace.find(s => s.stage === 'rerank');
    assert.deepEqual(rerankTrace.detail.keptRepos, ['design-7', 'design-8']);
    assert.equal(rerankTrace.detail.droppedRepos.length, 6);
    assert.deepEqual(result.candidates.slice(0, 2).map(c => c.repoId), [7, 8]);
  } finally {
    store.close();
  }
});

test('旧版 chunk_fts(text) 数据库自动无损升级为 (meta, body)，保留既有向量', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'rag-upgrade-test-'));
  const file = path.join(dir, 'legacy.sqlite');
  let raw;
  let store;
  try {
    raw = new DatabaseSync(file);
    raw.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE accounts (username TEXT PRIMARY KEY, last_sync TEXT, seeded_at TEXT);
      CREATE TABLE repositories (
        pk INTEGER PRIMARY KEY, account TEXT NOT NULL REFERENCES accounts(username), repo_id INTEGER NOT NULL,
        name TEXT NOT NULL, owner TEXT NOT NULL, url TEXT NOT NULL, homepage TEXT NOT NULL DEFAULT '',
        category TEXT NOT NULL DEFAULT '其他与待确认', language TEXT NOT NULL DEFAULT '未提供', fork INTEGER NOT NULL DEFAULT 0,
        archived INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'pending',
        personal_use TEXT NOT NULL DEFAULT '未标记', notes TEXT NOT NULL DEFAULT '',
        details TEXT NOT NULL DEFAULT '', readme TEXT NOT NULL DEFAULT '', search_text TEXT NOT NULL,
        content_hash TEXT NOT NULL, data_json TEXT NOT NULL, UNIQUE(account, repo_id)
      );
      CREATE VIRTUAL TABLE repository_fts USING fts5(search_text, tokenize='trigram');
      CREATE TABLE chunks (id INTEGER PRIMARY KEY, repo_pk INTEGER NOT NULL REFERENCES repositories(pk) ON DELETE CASCADE, ordinal INTEGER NOT NULL, text TEXT NOT NULL);
      CREATE VIRTUAL TABLE chunk_fts USING fts5(text, tokenize='unicode61');
      CREATE TABLE embeddings (chunk_id INTEGER NOT NULL REFERENCES chunks(id) ON DELETE CASCADE, space TEXT NOT NULL, vector_json TEXT NOT NULL, PRIMARY KEY(chunk_id,space));
    `);
    raw.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run('multi_labels_v1','2026-01-01');
    raw.prepare('INSERT INTO accounts(username) VALUES(?)').run('maoemao');
    raw.prepare('INSERT INTO repositories(pk,account,repo_id,name,owner,url,search_text,content_hash,data_json) VALUES(1,?,?,?,?,?,?,?,?)')
      .run('maoemao', 1, 'legacy-repo', 'maoemao', 'https://github.com/maoemao/legacy-repo', 'legacy-repo 输出护栏', 'h1', JSON.stringify(baseRepo(1, { name: 'legacy-repo', summary: '输出护栏' })));
    raw.prepare('INSERT INTO chunks(id,repo_pk,ordinal,text) VALUES(1,1,0,?)').run('legacy-repo 输出护栏内容');
    raw.prepare('INSERT INTO chunk_fts(rowid,text) VALUES(1,?)').run('legacy-repo 输出护栏内容');
    raw.prepare('INSERT INTO embeddings(chunk_id,space,vector_json) VALUES(1,?,?)').run('sp1', '[1,0]');
    raw.close();
    raw = null;

    store = new RepositoryStore(file);
    assert.equal(store.stats('maoemao', 'sp1').embedded, 1);
    const hits = store.lexical('maoemao', '输出护栏');
    assert.equal(hits.length, 1);
    assert.equal(hits[0].repoId, 1);
  } finally {
    raw?.close();
    store?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('JSON 容错自愈与 rerank 兜底提取：修复中文引号误闭合、忽略尾部废话并支持 Ollama JSON Schema', () => {
  // 真实线上翻车样本：reason 末尾用了中文右引号 `”` 且 `}` 后附带了额外废话
  const brokenRaw = '{"selected":[2,5,13,4,6,8,9,7],"reason":"优先选 Material/Apple/HIG/UI 规范库；兼顾游戏 UI 及通用工作流。”}。注意：原目录中第 9、7 项描述为“其他”或"';
  const parsed = parseJsonLenient(brokenRaw);
  assert.equal(parsed.repaired, true);
  assert.deepEqual(parsed.data.selected, [2, 5, 13, 4, 6, 8, 9, 7]);
  assert.match(parsed.data.reason, /Material/);

  // 即使 reason 被截断导致整个 JSON 不闭合，parseRerankOutput 依然能兜底保住 selected 编号
  const truncatedRaw = '{"selected":[1, 3, 8],"reason":"优先选择核心 UI 设计稿仓库，淘汰无关的';
  const recovered = parseRerankOutput(truncatedRaw);
  assert.equal(recovered.repaired, true);
  assert.deepEqual(recovered.selected, [1, 3, 8]);

  // Ollama 原生请求支持传入 JSON Schema 作为 format
  const schema = { type: 'object', properties: { selected: { type: 'array', items: { type: 'integer' } } }, required: ['selected'] };
  const req = buildLocalChatRequest('http://127.0.0.1:11434/v1', 'qwen3.5:4b', [{ role: 'user', content: 'hi' }], { jsonSchema: schema });
  assert.deepEqual(req.body.format, schema);
});

test('searchRepositories 将 AI 筛查结果与数据库补充结果分层排序并打标（双命中同时带数据库标记）', async () => {
  const store = new RepositoryStore(':memory:');
  try {
    store.upsert('maoemao', baseRepo(1, { name: 'ai-and-db', summary: 'UI设计稿 规范库' }));
    store.upsert('maoemao', baseRepo(2, { name: 'ai-only', summary: '界面视觉原型工具' }));
    store.upsert('maoemao', baseRepo(3, { name: 'db-only', summary: 'UI设计稿 历史归档' }));
    store.upsert('maoemao', baseRepo(4, { name: 'rrf-tail', summary: '其他前端组件' }));

    const res = await searchRepositories({
      store,
      account: 'maoemao',
      query: 'UI设计稿',
      config,
      ask: async () => ({
        answer: '推荐使用 [1] 和 [2]。',
        sources: [
          { number: 1, repoId: 2, name: 'ai-only', used: true },
          { number: 2, repoId: 1, name: 'ai-and-db', used: false },
        ],
        candidates: [
          { repoId: 2, name: 'ai-only', matchedBy: ['向量'], similarity: 0.82, inContext: true, usedInAnswer: true, reranked: true },
          { repoId: 1, name: 'ai-and-db', matchedBy: ['全文', '向量'], similarity: 0.75, inContext: true, usedInAnswer: false, reranked: true },
          { repoId: 4, name: 'rrf-tail', matchedBy: ['向量'], similarity: 0.41, inContext: false, usedInAnswer: false, reranked: false },
        ],
        mode: 'SQLite 筛选 + 全文 + 向量 RAG',
        warnings: [],
      }),
    });

    assert.equal(res.aiCount, 2);
    assert.equal(res.dbCount, 2);
    assert.deepEqual(res.items.map(r => r.id), [2, 1, 3, 4]);
    // 前 2 条为 AI 筛查组：repo 2 仅 AI 命中，repo 1 同时命中数据库
    assert.equal(res.items[0]._match.group, 'ai');
    assert.equal(res.items[0]._match.aiPicked, true);
    assert.equal(res.items[0]._match.dbMatched, false);
    assert.equal(res.items[1]._match.group, 'ai');
    assert.equal(res.items[1]._match.aiPicked, true);
    assert.equal(res.items[1]._match.dbMatched, true);
    // 后 2 条全为数据库补充组，均带 db 标记，且关键词精确命中的 repo 3 排在 repo 4 前面
    assert.equal(res.items[2]._match.group, 'db');
    assert.equal(res.items[2]._match.dbMatched, true);
    assert.equal(res.items[3]._match.group, 'db');
    assert.equal(res.items[3]._match.dbMatched, true);
  } finally {
    store.close();
  }
});

test('sourceIds 兼容 1-based 序号自动映射真实 repoId，且多次生成尝试各自保留独立轨迹步骤', async () => {
  const store = new RepositoryStore(':memory:');
  try {
    store.upsert('maoemao', baseRepo(900001, { name: 'design-a', summary: 'UI设计稿 规范库 A' }));
    store.upsert('maoemao', baseRepo(900002, { name: 'design-b', summary: 'UI设计稿 规范库 B' }));

    // 1) 模型把序号 [1, 2] 填进 sourceIds，自动映射到真实 repoId 900001 / 900002
    let stepCalls = 0;
    const okRes = await askRepositories({
      store,
      account: 'maoemao',
      question: 'UI设计稿',
      config: { ...config, embeddingModel: '' },
      chat: async () => ++stepCalls === 1
        ? JSON.stringify({ terms: ['UI设计稿'], filters: {} })
        : JSON.stringify({ answer: '推荐 [1] 和 [2]。', sourceIds: [1, 2] }),
    });
    assert.equal(okRes.sources.filter(s => s.used).length, 2);

    // 2) 两次均校验失败时，trace 完整保留第 1 次和第 2 次两次独立的 generate 步骤与各自原始输出
    let failCalls = 0;
    let latestTrace = [];
    await assert.rejects(askRepositories({
      store,
      account: 'maoemao',
      question: 'UI设计稿',
      config: { ...config, embeddingModel: '' },
      onTrace: t => { latestTrace = t; },
      chat: async () => {
        failCalls++;
        if (failCalls === 1) return JSON.stringify({ terms: ['UI设计稿'], filters: {} });
        if (failCalls === 2) return JSON.stringify({ answer: '第一次越界 [9]', sourceIds: [1] });
        return JSON.stringify({ answer: '第二次仍越界 [8]', sourceIds: [1] });
      },
    }));
    const genSteps = latestTrace.filter(s => s.stage === 'generate');
    assert.equal(genSteps.length, 2);
    assert.equal(genSteps[0].status, 'error');
    assert.match(genSteps[0].detail.rawOutput, /第一次越界/);
    assert.ok(genSteps[0].detail.feedbackSent);
    assert.equal(genSteps[1].status, 'error');
    assert.match(genSteps[1].detail.rawOutput, /第二次仍越界/);
  } finally {
    store.close();
  }
});

test('切片级向量复用：补全详细说明或修改备注时，未变化的原始 README 切片直接保留旧向量不重算', async () => {
  const store = new RepositoryStore(':memory:');
  try {
    const readmeText = [
      '# Section A', 'Alpha content '.repeat(35),
      '## Section B', 'Beta content '.repeat(35),
      '## Section C', 'Gamma content '.repeat(35),
    ].join('\n\n');
    store.upsert('maoemao', baseRepo(77, { name: 'chunk-reuse', summary: '原始摘要', readmeText }));
    const initialChunks = store.chunks('maoemao');
    assert.ok(initialChunks.length >= 4, `expected >= 4 chunks, got ${initialChunks.length}`);
    store.saveEmbeddings('sp-reuse', initialChunks.map(c => ({ ...c, vector: [1, 0] })));
    assert.equal(store.missingEmbeddings('maoemao', 'sp-reuse').length, 0);

    // 修改备注 + 补全详细说明，README 原文不变
    store.upsert('maoemao', {
      id: 77,
      notes: '新增个人备注',
      detailedDescription: '这是补全后的中文详细说明，长度足够用来验证只有摘要切片更新。',
    });

    const missing = store.missingEmbeddings('maoemao', 'sp-reuse');
    const embeddedCount = store.stats('maoemao', 'sp-reuse').embedded;
    // 只有发生变化的摘要/备注切片需要重算，所有未变的 README 原始切片向量均完整保留
    assert.equal(missing.length, 1);
    assert.ok(embeddedCount >= initialChunks.length - 1, `expected README chunks preserved, got ${embeddedCount}`);
    // 新备注仍能被全文检索立即命中
    assert.ok(store.lexical('maoemao', ['新增个人备注']).length > 0);
  } finally {
    store.close();
  }
});

test('未触发重排（候选≤6）且模型已有明确引用时，未被模型引用的上下文噪声自动降入数据库补充区', async () => {
  const store = new RepositoryStore(':memory:');
  try {
    store.upsert('maoemao', baseRepo(1, { name: 'pindou-a', summary: '拼豆图纸工具 A' }));
    store.upsert('maoemao', baseRepo(2, { name: 'comfyui', summary: '图像生成节点界面' }));
    const res = await searchRepositories({
      store,
      account: 'maoemao',
      query: '拼豆图纸',
      config,
      ask: async () => ({
        answer: '推荐 [1]。',
        sources: [
          { number: 1, repoId: 1, name: 'pindou-a', used: true },
          { number: 2, repoId: 2, name: 'comfyui', used: false },
        ],
        candidates: [
          { repoId: 1, name: 'pindou-a', matchedBy: ['全文'], similarity: null, inContext: true, usedInAnswer: true, reranked: false },
          { repoId: 2, name: 'comfyui', matchedBy: ['全文'], similarity: null, inContext: true, usedInAnswer: false, reranked: false },
        ],
        mode: 'SQLite 筛选 + 全文 RAG',
        warnings: [],
      }),
    });
    assert.equal(res.aiCount, 1);
    assert.equal(res.dbCount, 1);
    assert.equal(res.items[0].name, 'pindou-a');
    assert.equal(res.items[0]._match.group, 'ai');
    assert.equal(res.items[1].name, 'comfyui');
    assert.equal(res.items[1]._match.group, 'db');
  } finally {
    store.close();
  }
});
