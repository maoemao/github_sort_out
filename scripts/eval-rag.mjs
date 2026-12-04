import { readFile } from 'node:fs/promises';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { RepositoryStore } from '../database.mjs';
import { initializeStore } from '../migration.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cases = JSON.parse(await readFile(path.join(root, 'scripts', 'rag-eval-cases.json'), 'utf8'));

function hitRank(names, expected) {
  const targets = new Set(expected.map(x => x.toLowerCase()));
  for (let i = 0; i < names.length; i++) {
    if (targets.has(String(names[i]).toLowerCase())) return i + 1;
  }
  return 0;
}

const dir = await mkdtemp(path.join(tmpdir(), 'rag-eval-'));
const store = new RepositoryStore(':memory:');
try {
  await initializeStore(store, dir, root);
  const account = 'maoemao';
  const totalRepos = store.stats(account).total;
  const totalChunks = store.stats(account).chunks;

  let likeHits = 0, likeMrr = 0;
  let ftsHits = 0, ftsMrr = 0;

  console.log(`开始评测 ${cases.length} 条基准查询（仓库总数: ${totalRepos}，切片总数: ${totalChunks}）\n`);

  for (const [idx, item] of cases.entries()) {
    const likeRes = store.search(account, { q: item.query, limit: 5 }).items.map(r => r.name);
    const ftsRaw = store.lexical(account, item.query, {}, 30);
    const ftsNames = [];
    const seen = new Set();
    for (const row of ftsRaw) {
      if (!seen.has(row.name)) { seen.add(row.name); ftsNames.push(row.name); }
      if (ftsNames.length >= 5) break;
    }

    const rLike = hitRank(likeRes, item.expected);
    const rFts = hitRank(ftsNames, item.expected);
    if (rLike) { likeHits++; likeMrr += 1 / rLike; }
    if (rFts) { ftsHits++; ftsMrr += 1 / rFts; }

    console.log(`[${String(idx + 1).padStart(2, '0')}] ${item.query}`);
    console.log(`     LIKE   Rank=${rLike || '-'} | Top1=${likeRes[0] || '无'}`);
    console.log(`     FTS5+  Rank=${rFts || '-'} | Top1=${ftsNames[0] || '无'}`);
  }

  const n = cases.length;
  console.log('\n--- 评测汇总 ---');
  console.log(`LIKE 精确匹配 : Recall@5 = ${likeHits}/${n} (${((likeHits / n) * 100).toFixed(1)}%), MRR = ${(likeMrr / n).toFixed(3)}`);
  console.log(`FTS5+Bigram   : Recall@5 = ${ftsHits}/${n} (${((ftsHits / n) * 100).toFixed(1)}%), MRR = ${(ftsMrr / n).toFixed(3)}`);
} finally {
  store.close();
  await rm(dir, { recursive: true, force: true });
}
