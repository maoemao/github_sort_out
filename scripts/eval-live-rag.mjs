/**
 * 端到端 Live RAG 评测脚本：
 * - 直接读取本地 data/repositories.sqlite 与 data/settings.json，跑真实 searchRepositories()；
 * - 按 Tier1 召回率、Tier1+2 精准率、噪声混入数计算 0~100 综合分；
 * - 自动把每次结果追加到 data/eval-history.jsonl，并与上一次同题得分做对比。
 *
 * 用法：
 *   npm run eval:live
 *   npm run eval:live -- --mode=local
 *   npm run eval:live -- --mode=cloud
 */
import { appendFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RepositoryStore } from '../database.mjs';
import { embeddingSpace } from '../ai.mjs';
import { searchRepositories } from '../search.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = path.join(root, 'data');
const casesFile = path.join(root, 'scripts', 'live-rag-eval-cases.json');
const historyFile = path.join(dataDir, 'eval-history.jsonl');

async function readJsonSafe(file, fallback) {
  try { return JSON.parse(await readFile(file, 'utf8')); } catch { return fallback; }
}

function resolveConfig(stored, modeOverride = '') {
  const envNames = { username: 'GITHUB_USERNAME', baseUrl: 'LLM_BASE_URL', model: 'LLM_MODEL', apiKey: 'LLM_API_KEY', embeddingModel: 'EMBEDDING_MODEL', embeddingBaseUrl: 'EMBEDDING_BASE_URL', embeddingApiKey: 'EMBEDDING_API_KEY' };
  const geminiFallbacks = { baseUrl: 'GEMINI_BASE_URL', model: 'GEMINI_MODEL', apiKey: 'GEMINI_API_KEY', embeddingBaseUrl: 'GEMINI_BASE_URL', embeddingApiKey: 'GEMINI_API_KEY' };
  const cloud = { username: 'maoemao', baseUrl: 'https://api.openai.com/v1', model: '', apiKey: '', embeddingModel: '', embeddingBaseUrl: '', embeddingApiKey: '' };
  for (const [key, env] of Object.entries(envNames)) {
    const gemEnv = geminiFallbacks[key];
    cloud[key] = (process.env[env] || (gemEnv && process.env[gemEnv]) || stored[key] || cloud[key] || '').trim();
  }
  if (!process.env.LLM_BASE_URL && !process.env.GEMINI_BASE_URL && !stored.baseUrl && process.env.GEMINI_API_KEY) {
    cloud.baseUrl = 'https://generativelanguage.googleapis.com/v1beta/openai';
  }
  cloud.baseUrl = cloud.baseUrl.replace(/\/+$/, '');
  cloud.embeddingBaseUrl = cloud.embeddingBaseUrl.replace(/\/+$/, '');

  const mode = modeOverride || (stored.providerMode === 'local' ? 'local' : 'cloud');
  if (mode === 'local') {
    const baseUrl = String(stored.localBaseUrl || 'http://127.0.0.1:11434/v1').trim().replace(/\/+$/, '');
    const embeddingBaseUrl = String(stored.localEmbeddingBaseUrl || '').trim().replace(/\/+$/, '') || baseUrl;
    return {
      ...cloud,
      providerMode: 'local',
      baseUrl,
      model: String(stored.localModel || '').trim(),
      apiKey: '',
      embeddingModel: String(stored.localEmbeddingModel || '').trim(),
      embeddingBaseUrl,
      embeddingApiKey: '',
    };
  }
  return { ...cloud, providerMode: 'cloud' };
}

async function readPreviousRuns() {
  try {
    const text = await readFile(historyFile, 'utf8');
    return text.split('\n').filter(Boolean).map(line => {
      try { return JSON.parse(line); } catch { return null; }
    }).filter(Boolean);
  } catch {
    return [];
  }
}

export function scoreEvalCase(item, result) {
  const toLower = list => new Set((list || []).map(x => String(x).toLowerCase()));
  const t1Set = toLower(item.tier1);
  const t2Set = toLower(item.tier2);
  const relSet = new Set([...t1Set, ...t2Set]);
  const noiseSet = toLower(item.noise);

  const aiItems = (result.items || []).filter(r => r._match?.group === 'ai' || r._match?.aiPicked);
  const aiNames = aiItems.map(r => r.name);
  const aiLower = toLower(aiNames);

  const tier1Hits = (item.tier1 || []).filter(n => aiLower.has(n.toLowerCase()));
  const tier1Missed = (item.tier1 || []).filter(n => !aiLower.has(n.toLowerCase()));
  const tier2Hits = (item.tier2 || []).filter(n => aiLower.has(n.toLowerCase()));
  const relevantHits = aiNames.filter(n => relSet.has(n.toLowerCase()));
  const noiseHits = aiNames.filter(n => noiseSet.has(n.toLowerCase()));

  const tier1Recall = item.tier1?.length ? tier1Hits.length / item.tier1.length : 1;
  const precision = aiNames.length ? relevantHits.length / aiNames.length : 0;
  const noiseScore = Math.max(0, 20 - noiseHits.length * 7);
  const score = +(tier1Recall * 50 + precision * 30 + noiseScore).toFixed(1);

  const trace = result.trace || [];
  const rerankStep = trace.find(s => s.stage === 'rerank');
  const genSteps = trace.filter(s => s.stage === 'generate');

  return {
    id: item.id,
    query: item.query,
    engine: result.engine,
    mode: result.mode,
    aiCount: aiNames.length,
    aiNames,
    tier1Hits,
    tier1Missed,
    tier2Hits,
    noiseHits,
    tier1Recall: +tier1Recall.toFixed(4),
    precision: +precision.toFixed(4),
    score,
    rerankStatus: rerankStep?.status || 'skipped',
    rerankRepaired: Boolean(rerankStep?.detail?.jsonAutoRepaired),
    generateAttempts: genSteps.length,
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const modeArg = process.argv.find(a => a.startsWith('--mode='))?.split('=')[1] || '';
  const idArg = process.argv.find(a => a.startsWith('--id='))?.split('=')[1] || '';
  const stored = await readJsonSafe(path.join(dataDir, 'settings.json'), {});
  const config = resolveConfig(stored, modeArg);
  const allCases = await readJsonSafe(casesFile, []);
  const cases = idArg ? allCases.filter(c => c.id === idArg) : allCases;
  if (!cases.length) {
    console.error(`未找到评测用例：${idArg}（可选：${allCases.map(c => c.id).join(', ')}）`);
    process.exit(1);
  }
  const previous = await readPreviousRuns();
  const store = new RepositoryStore(path.join(dataDir, 'repositories.sqlite'));

  try {
    const account = config.username || 'maoemao';
    const space = embeddingSpace(config);
    const stats = store.stats(account, space);
    const covPct = stats.chunks ? ((stats.embedded / stats.chunks) * 100).toFixed(1) : '0.0';

    console.log(`\n=== Live RAG Eval ===`);
    console.log(`模式: ${config.providerMode} | 模型: ${config.model || '未配置'} | 向量: ${config.embeddingModel || '未启用'}`);
    console.log(`数据: ${stats.total} 仓库 / ${stats.chunks} 切片 | 向量覆盖: ${stats.embedded}/${stats.chunks} (${covPct}%)\n`);

    const records = [];
    for (const item of cases) {
      const started = Date.now();
      const result = await searchRepositories({ store, account, query: item.query, config });
      const durationMs = Date.now() - started;
      const metrics = scoreEvalCase(item, result);
      const prev = [...previous].reverse().find(r => r.id === item.id);
      const delta = prev ? +(metrics.score - prev.score).toFixed(1) : null;
      const deltaStr = delta === null ? '' : ` (较上次 ${delta >= 0 ? '+' : ''}${delta})`;

      console.log(`[${item.id}] 查询: "${item.query}" | 耗时 ${(durationMs / 1000).toFixed(1)}s | 引擎: ${metrics.engine}`);
      console.log(`  综合得分     : ${metrics.score} / 100${deltaStr}`);
      console.log(`  Tier1 召回率 : ${metrics.tier1Hits.length}/${item.tier1.length} (${(metrics.tier1Recall * 100).toFixed(1)}%)`);
      console.log(`    ✓ 命中     : ${metrics.tier1Hits.join(', ') || '无'}`);
      console.log(`    ✗ 漏选     : ${metrics.tier1Missed.join(', ') || '无'}`);
      console.log(`  Tier2 命中   : ${metrics.tier2Hits.join(', ') || '无'}`);
      console.log(`  AI 精准率    : ${(metrics.precision * 100).toFixed(1)}% (AI 选中 ${metrics.aiCount} 个: ${metrics.aiNames.join(', ') || '无'})`);
      console.log(`  噪声混入     : ${metrics.noiseHits.length} 个${metrics.noiseHits.length ? ` (${metrics.noiseHits.join(', ')})` : ' ✓ 零噪声'}`);
      console.log(`  轨迹诊断     : 重排=${metrics.rerankStatus}${metrics.rerankRepaired ? '(JSON自愈)' : ''} · 生成尝试=${metrics.generateAttempts} 次\n`);

      const record = {
        time: new Date().toISOString(),
        providerMode: config.providerMode,
        model: config.model,
        embeddingModel: config.embeddingModel,
        vectorCoverage: `${stats.embedded}/${stats.chunks}`,
        durationMs,
        ...metrics,
      };
      records.push(record);
      await appendFile(historyFile, JSON.stringify(record) + '\n', 'utf8');
    }

    const avg = records.length ? (records.reduce((a, b) => a + b.score, 0) / records.length).toFixed(1) : '0.0';
    console.log(`--- 评测完成 | 平均分: ${avg} / 100 | 历史记录已追加到 data/eval-history.jsonl ---\n`);
  } finally {
    store.close();
  }
}
