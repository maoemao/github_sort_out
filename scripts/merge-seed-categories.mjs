/**
 * 将本地 seed.json 中的预分类（category/summary/tags）安全合并到已有 SQLite 数据库：
 * - 仅更新已存在且尚未分类完成（classificationStatus !== 'done'）的仓库；
 * - 完整保留数据库中已有的 detailedDescription、features、useCases、techStack、limitations、readmeText、个人用途和备注；
 * - 自动同步更新多对多标签表与 FTS5 索引。
 *
 * 用法：
 *   node scripts/merge-seed-categories.mjs [seed路径] [sqlite路径]
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RepositoryStore } from '../database.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const seedPath = process.argv[2] ? path.resolve(process.argv[2]) : path.join(root, 'seed.json');
const dbPath = process.argv[3]
  ? path.resolve(process.argv[3])
  : path.join(process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(root, 'data'), 'repositories.sqlite');

const seed = JSON.parse(await readFile(seedPath, 'utf8'));
const items = Array.isArray(seed.items) ? seed.items : [];
const account = (process.env.GITHUB_USERNAME || 'maoemao').trim().toLowerCase();

const store = new RepositoryStore(dbPath);
try {
  let merged = 0;
  let skippedDone = 0;
  let notFound = 0;

  store.transaction(() => {
    for (const item of items) {
      if (!item?.id || !item.category) continue;
      const existing = store.get(account, item.id);
      if (!existing) { notFound++; continue; }
      if (existing.classificationStatus === 'done' && existing.category !== '其他与待确认') {
        skippedDone++;
        continue;
      }
      store._upsert(account, {
        id: item.id,
        categories: Array.isArray(item.categories) && item.categories.length ? item.categories : [item.category],
        summary: existing.summary || item.summary || '',
        tags: Array.isArray(existing.tags) && existing.tags.length ? existing.tags : (item.tags || []),
        confidence: item.confidence || 'medium',
        classificationStatus: 'done',
        classifiedAt: item.classifiedAt || new Date().toISOString(),
        source: item.source || 'seed',
        error: null,
      });
      merged++;
    }
  });

  const stats = store.stats(account);
  console.log(`合并完成：更新分类 ${merged} 条，跳过已完成 ${skippedDone} 条，库中未匹配 ${notFound} 条。`);
  console.log(`当前账号 ${account} 共 ${stats.total} 条仓库，已分类 ${stats.done} 条，待分类 ${stats.total - stats.done} 条。`);
} finally {
  store.close();
}
