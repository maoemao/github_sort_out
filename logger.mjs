/**
 * 服务端错误日志模块（零依赖，按天轮转 JSONL，默认保留 3 天自动清理）：
 * - 记录接口失败、LLM/Embedding/GitHub 外部请求异常与后台任务报错；
 * - 自动脱敏 API Key / Bearer Token / GitHub Token，避免敏感信息落盘；
 * - 启动时及跨天/定时自动删除超过 retentionDays 天的历史日志文件。
 */
import { appendFileSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import path from 'node:path';

const DATE_FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

let state = {
  logDir: null,
  retentionDays: 3,
  silent: true,
  lastCleanupDay: '',
  timer: null,
};

/** 脱敏常见密钥与令牌，并限制单字段长度防止日志膨胀。 */
export function redactText(value, maxLen = 1200) {
  if (value === undefined || value === null) return '';
  const text = String(value)
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]')
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, '[REDACTED_GEMINI_KEY]')
    .replace(/sk-[0-9A-Za-z_-]{16,}/g, '[REDACTED_API_KEY]')
    .replace(/ghp_[0-9A-Za-z]{20,}/g, '[REDACTED_GH_TOKEN]')
    .replace(/github_pat_[0-9A-Za-z_]{20,}/g, '[REDACTED_GH_TOKEN]')
    .replace(/([?&](?:key|api_key|token|access_token)=)[^&\s]+/gi, '$1[REDACTED]');
  return text.length > maxLen ? `${text.slice(0, maxLen)}…(truncated)` : text;
}

function sanitizeMeta(meta) {
  const out = {};
  for (const [k, v] of Object.entries(meta || {})) {
    if (v === undefined) continue;
    if (/key|token|password|secret|authorization/i.test(k)) {
      out[k] = '[REDACTED]';
    } else if (typeof v === 'string') {
      out[k] = redactText(v);
    } else if (typeof v === 'number' || typeof v === 'boolean' || v === null) {
      out[k] = v;
    } else {
      try { out[k] = redactText(JSON.stringify(v), 1500); } catch { out[k] = String(v); }
    }
  }
  return out;
}

/** 返回本地日期 YYYY-MM-DD，便于服务器直接按日期排查。 */
export function formatDateKey(now = new Date()) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** 清理超过 retentionDays 天的历史日志文件，返回被删除的文件名列表。 */
export function cleanupOldLogs(logDir = state.logDir, retentionDays = state.retentionDays, now = new Date()) {
  if (!logDir) return [];
  const keepDays = Math.max(1, Number(retentionDays) || 3);
  const todayUtc = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const removed = [];
  let files;
  try { files = readdirSync(logDir); } catch { return []; }
  for (const name of files) {
    const match = DATE_FILE.exec(name);
    if (!match) continue;
    const [y, m, d] = match[1].split('-').map(Number);
    const fileUtc = Date.UTC(y, m - 1, d);
    const ageDays = Math.floor((todayUtc - fileUtc) / MS_PER_DAY);
    if (ageDays >= keepDays) {
      try {
        unlinkSync(path.join(logDir, name));
        removed.push(name);
      } catch { /* ignore */ }
    }
  }
  return removed;
}

/** 初始化服务端文件日志并开启 3 天自动清理定时器。 */
export function initLogger({ logDir, retentionDays = Number(process.env.LOG_RETENTION_DAYS || 3), silent = false } = {}) {
  if (state.timer) { clearInterval(state.timer); state.timer = null; }
  state = {
    logDir: logDir || null,
    retentionDays: Math.max(1, Number(retentionDays) || 3),
    silent,
    lastCleanupDay: '',
    timer: null,
  };
  if (state.logDir) {
    mkdirSync(state.logDir, { recursive: true, mode: 0o700 });
    cleanupOldLogs(state.logDir, state.retentionDays);
    state.lastCleanupDay = formatDateKey();
    // 每 6 小时检查一次过期日志；unref 避免阻塞进程正常退出。
    state.timer = setInterval(() => {
      cleanupOldLogs(state.logDir, state.retentionDays);
      state.lastCleanupDay = formatDateKey();
    }, 6 * 60 * 60 * 1000);
    state.timer.unref?.();
  }
}

/** 写入一条结构化错误日志（同时输出到 stderr 与按天轮转的 JSONL 文件）。 */
export function logError(scope, message, meta = {}, now = new Date()) {
  const entry = {
    time: now.toISOString(),
    level: 'error',
    scope: String(scope || 'server'),
    message: redactText(message, 600),
    ...sanitizeMeta(meta),
  };
  if (!state.silent) {
    const summary = [entry.time, `[${entry.scope}]`, entry.message, entry.status ? `status=${entry.status}` : '', entry.model ? `model=${entry.model}` : '', entry.url ? `url=${entry.url}` : '', entry.detail ? `detail=${entry.detail}` : ''].filter(Boolean).join(' ');
    console.error(summary);
  }
  if (!state.logDir) return entry;
  try {
    const day = formatDateKey(now);
    if (day !== state.lastCleanupDay) {
      cleanupOldLogs(state.logDir, state.retentionDays, now);
      state.lastCleanupDay = day;
    }
    const file = path.join(state.logDir, `${day}.jsonl`);
    appendFileSync(file, JSON.stringify(entry) + '\n', { mode: 0o600 });
  } catch { /* 日志写入失败不阻断主业务 */ }
  return entry;
}

/** 读取最近 days 天内最多 limit 条错误日志（按时间倒序，供运维排查）。 */
export function readRecentLogs({ logDir = state.logDir, limit = 100, days = state.retentionDays } = {}) {
  if (!logDir) return [];
  const cap = Math.min(500, Math.max(1, Number(limit) || 100));
  let files;
  try { files = readdirSync(logDir).filter(f => DATE_FILE.test(f)).sort().reverse().slice(0, Math.max(1, Number(days) || 3)); }
  catch { return []; }
  const entries = [];
  for (const name of files) {
    let content;
    try { content = readFileSync(path.join(logDir, name), 'utf8'); } catch { continue; }
    const lines = content.trim().split('\n').filter(Boolean).reverse();
    for (const line of lines) {
      try { entries.push(JSON.parse(line)); } catch { /* ignore malformed line */ }
      if (entries.length >= cap) return entries;
    }
  }
  return entries;
}
