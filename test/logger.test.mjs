import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { initLogger, logError, cleanupOldLogs, readRecentLogs, redactText } from '../logger.mjs';

test('redactText 脱敏 Bearer、Gemini/OpenAI/GitHub 密钥与查询参数', () => {
  const raw = 'Authorization: Bearer secret-tok-123 key=AIzaSyA1234567890abcdefghij sk-1234567890abcdefghij ghp_1234567890abcdefghijklm ?api_key=abc123';
  const safe = redactText(raw);
  assert.equal(safe.includes('secret-tok-123'), false);
  assert.equal(safe.includes('AIzaSyA'), false);
  assert.equal(safe.includes('sk-123456'), false);
  assert.equal(safe.includes('ghp_123456'), false);
  assert.equal(safe.includes('abc123'), false);
  assert.match(safe, /\[REDACTED\]/);
});

test('logError 按天写入 JSONL 并脱敏敏感字段，readRecentLogs 倒序读取', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'logger-test-'));
  try {
    initLogger({ logDir: dir, retentionDays: 3, silent: true });
    const t1 = new Date('2026-12-05T10:00:00Z');
    const t2 = new Date('2026-12-05T10:05:00Z');
    logError('ai.chat', '请求失败', { status: 503, model: 'gemini-3.8-flash', apiKey: 'AIzaSySecret123456789012345', detail: 'Bearer my-secret-token' }, t1);
    logError('ai.embedding', '请求超时', { status: 504, model: 'gemini-embedding-001' }, t2);

    const items = readRecentLogs({ logDir: dir, limit: 10 });
    assert.equal(items.length, 2);
    assert.equal(items[0].scope, 'ai.embedding');
    assert.equal(items[1].scope, 'ai.chat');
    assert.equal(items[1].apiKey, '[REDACTED]');
    assert.equal(items[1].detail.includes('my-secret-token'), false);
  } finally {
    initLogger({ logDir: null, silent: true });
    await rm(dir, { recursive: true, force: true });
  }
});

test('cleanupOldLogs 自动清除超过 3 天的日志文件并保留最近 3 天与非日志文件', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'logger-clean-'));
  try {
    await writeFile(path.join(dir, '2026-12-01.jsonl'), '{}\n'); // 4 天前 -> 删除
    await writeFile(path.join(dir, '2026-12-02.jsonl'), '{}\n'); // 3 天前 -> 删除
    await writeFile(path.join(dir, '2026-12-03.jsonl'), '{}\n'); // 2 天前 -> 保留
    await writeFile(path.join(dir, '2026-12-04.jsonl'), '{}\n'); // 1 天前 -> 保留
    await writeFile(path.join(dir, '2026-12-05.jsonl'), '{}\n'); // 今天   -> 保留
    await writeFile(path.join(dir, 'keep.txt'), 'note');         // 非日志 -> 保留

    const removed = cleanupOldLogs(dir, 3, new Date('2026-12-05T12:00:00Z'));
    assert.deepEqual(removed.sort(), ['2026-12-01.jsonl', '2026-12-02.jsonl']);

    const remaining = (await readdir(dir)).sort();
    assert.deepEqual(remaining, ['2026-12-03.jsonl', '2026-12-04.jsonl', '2026-12-05.jsonl', 'keep.txt']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
