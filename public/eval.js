'use strict';
const $ = id => document.getElementById(id);
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

let summary = { cases: [], latestByCase: {}, history: [], models: { local: {}, cloud: {} } };
let running = false;
let activeController = null;
let toastTimer;

function toast(msg) {
  $('toast').textContent = msg;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 4500);
}

function fmtSec(ms) {
  if (!Number.isFinite(ms)) return '—';
  return `${(ms / 1000).toFixed(1)}s`;
}

function fmtPct(v) {
  if (!Number.isFinite(v)) return '—';
  return `${(v * 100).toFixed(1)}%`;
}

function fmtTime(iso) {
  if (!iso) return '—';
  return new Date(iso).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

function scoreTone(score) {
  if (!Number.isFinite(score)) return '';
  if (score >= 85) return 'good';
  if (score >= 65) return 'mid';
  return 'low';
}

function renderModelBadges() {
  const { cloud = {}, local = {} } = summary.models || {};
  $('modelBadges').innerHTML = `
    <div class="model-chip cloud ${cloud.ready ? 'ready' : 'unready'}">
      <span class="chip-tag">云端</span>
      <strong>${esc(cloud.model || '未配置')}</strong>
      <span class="muted">向量 ${esc(cloud.vectorCoverage || '0/0')}</span>
    </div>
    <div class="model-chip local ${local.ready ? 'ready' : 'unready'}">
      <span class="chip-tag">本地</span>
      <strong>${esc(local.model || '未配置')}</strong>
      <span class="muted">向量 ${esc(local.vectorCoverage || '0/0')}</span>
    </div>
  `;
}

function populateCaseSelect() {
  const cur = $('caseSelect').value || 'all';
  $('caseSelect').innerHTML = `<option value="all">全部 ${summary.cases.length} 套测试集</option>` +
    summary.cases.map(c => `<option value="${esc(c.id)}">${esc(c.id)} · ${esc(c.query)}</option>`).join('');
  if ([...$('caseSelect').options].some(o => o.value === cur)) $('caseSelect').value = cur;
}

function aggregate(mode) {
  const rows = summary.cases.map(c => summary.latestByCase?.[c.id]?.[mode]).filter(r => r && r.engine === 'rag');
  if (!rows.length) return { count: 0, avgScore: null, avgRecall: null, avgPrecision: null, totalNoise: 0, avgMs: null };
  const n = rows.length;
  return {
    count: n,
    avgScore: +(rows.reduce((a, r) => a + (Number(r.score) || 0), 0) / n).toFixed(1),
    avgRecall: rows.reduce((a, r) => a + (Number(r.tier1Recall) || 0), 0) / n,
    avgPrecision: rows.reduce((a, r) => a + (Number(r.precision) || 0), 0) / n,
    totalNoise: rows.reduce((a, r) => a + (r.noiseHits?.length || 0), 0),
    avgMs: rows.reduce((a, r) => a + (Number(r.durationMs) || 0), 0) / n,
  };
}

function renderKpis() {
  const c = aggregate('cloud');
  const l = aggregate('local');
  const total = summary.cases.length;
  const delta = c.avgScore !== null && l.avgScore !== null ? +(c.avgScore - l.avgScore).toFixed(1) : null;
  const deltaBadge = delta === null ? '' : `<span class="delta-pill ${delta > 0 ? 'cloud-win' : delta < 0 ? 'local-win' : ''}">${delta > 0 ? `云端 +${delta}` : delta < 0 ? `本地 +${Math.abs(delta)}` : '打平'}</span>`;

  $('kpiGrid').innerHTML = `
    <div class="eval-kpi">
      <div class="kpi-label">综合平均分 ${deltaBadge}</div>
      <div class="kpi-pair">
        <div><span class="mini-tag cloud">云端</span><strong class="kpi-num ${scoreTone(c.avgScore)}">${c.avgScore ?? '—'}</strong><small>/100 (${c.count}/${total})</small></div>
        <div><span class="mini-tag local">本地</span><strong class="kpi-num ${scoreTone(l.avgScore)}">${l.avgScore ?? '—'}</strong><small>/100 (${l.count}/${total})</small></div>
      </div>
    </div>
    <div class="eval-kpi">
      <div class="kpi-label">平均 Tier1 核心召回率</div>
      <div class="kpi-pair">
        <div><span class="mini-tag cloud">云端</span><strong class="kpi-num">${fmtPct(c.avgRecall)}</strong></div>
        <div><span class="mini-tag local">本地</span><strong class="kpi-num">${fmtPct(l.avgRecall)}</strong></div>
      </div>
    </div>
    <div class="eval-kpi">
      <div class="kpi-label">平均 AI 精准率 / 噪声数</div>
      <div class="kpi-pair">
        <div><span class="mini-tag cloud">云端</span><strong class="kpi-num">${fmtPct(c.avgPrecision)}</strong><small>噪声 ${c.count ? c.totalNoise : '—'}</small></div>
        <div><span class="mini-tag local">本地</span><strong class="kpi-num">${fmtPct(l.avgPrecision)}</strong><small>噪声 ${l.count ? l.totalNoise : '—'}</small></div>
      </div>
    </div>
    <div class="eval-kpi">
      <div class="kpi-label">平均端到端耗时</div>
      <div class="kpi-pair">
        <div><span class="mini-tag cloud">云端</span><strong class="kpi-num">${fmtSec(c.avgMs)}</strong></div>
        <div><span class="mini-tag local">本地</span><strong class="kpi-num">${fmtSec(l.avgMs)}</strong></div>
      </div>
    </div>
  `;
}

function renderSideColumn(label, mode, rec, item) {
  if (!rec) {
    return `<div class="side-col empty-col"><div class="side-head"><span class="mini-tag ${mode}">${label}</span><span class="muted">尚未评测</span></div><p class="muted side-empty">点击「测${label}」或上方一键运行</p></div>`;
  }
  const fallback = rec.engine !== 'rag';
  const t1Total = item.tier1?.length || 0;
  const t1Hit = rec.tier1Hits?.length || 0;
  const noiseCount = rec.noiseHits?.length || 0;
  const tone = fallback ? 'low' : scoreTone(rec.score);
  return `
    <div class="side-col ${mode}">
      <div class="side-head">
        <span class="mini-tag ${mode}">${label}</span>
        <span class="side-model">${esc(rec.model || '未配置')}</span>
        <span class="score-pill ${tone}">${fallback ? '已降级' : `${rec.score} 分`}</span>
      </div>
      <div class="score-bar"><div class="score-fill ${tone}" style="width:${Math.max(0, Math.min(100, Number(rec.score) || 0))}%"></div></div>
      <div class="side-metrics">
        <span>Tier1: <strong>${t1Hit}/${t1Total}</strong> (${fmtPct(rec.tier1Recall)})</span>
        <span>精准率: <strong>${fmtPct(rec.precision)}</strong></span>
        <span>噪声: <strong class="${noiseCount ? 'err-text' : 'ok-text'}">${noiseCount}</strong></span>
        <span>耗时: <strong>${fmtSec(rec.durationMs)}</strong></span>
      </div>
      <div class="side-meta muted">向量 ${esc(rec.vectorCoverage || '—')} · 重排 ${esc(rec.rerankStatus || '—')}${rec.rerankRepaired ? '(自愈)' : ''} · 生成 ${rec.generateAttempts || 0} 次 · ${fmtTime(rec.time)}</div>
      <details class="side-details">
        <summary>查看命中与漏选明细</summary>
        <div class="detail-rows">
          <div><strong>✓ Tier1 命中：</strong>${esc((rec.tier1Hits || []).join('、') || '无')}</div>
          <div><strong>✗ Tier1 漏选：</strong><span class="${rec.tier1Missed?.length ? 'warn-text' : ''}">${esc((rec.tier1Missed || []).join('、') || '无')}</span></div>
          <div><strong>★ Tier2 命中：</strong>${esc((rec.tier2Hits || []).join('、') || '无')}</div>
          <div><strong>AI 全部选中 (${rec.aiCount || 0})：</strong>${esc((rec.aiNames || []).join('、') || '无')}</div>
          <div><strong>噪声混入：</strong><span class="${noiseCount ? 'err-text' : 'ok-text'}">${esc((rec.noiseHits || []).join('、') || '零噪声')}</span></div>
        </div>
      </details>
    </div>
  `;
}

function renderCompareList() {
  const total = summary.cases.length;
  const bothDone = summary.cases.filter(c => summary.latestByCase?.[c.id]?.cloud?.engine === 'rag' && summary.latestByCase?.[c.id]?.local?.engine === 'rag').length;
  $('compareCount').textContent = `共 ${total} 套测试集 · 已完成双端对比 ${bothDone}/${total}`;

  $('compareList').innerHTML = summary.cases.map(item => {
    const pair = summary.latestByCase?.[item.id] || {};
    const cRec = pair.cloud, lRec = pair.local;
    const diff = cRec?.engine === 'rag' && lRec?.engine === 'rag' ? +(cRec.score - lRec.score).toFixed(1) : null;
    const diffTag = diff === null ? '' : `<span class="delta-pill ${diff > 0 ? 'cloud-win' : diff < 0 ? 'local-win' : ''}">${diff > 0 ? `云端领先 +${diff}` : diff < 0 ? `本地领先 +${Math.abs(diff)}` : '双端打平'}</span>`;
    return `
      <article class="eval-case-card" data-case-id="${esc(item.id)}">
        <div class="case-head">
          <div class="case-info">
            <div class="case-title-row">
              <span class="case-id">${esc(item.id)}</span>
              <h3>${esc(item.query)}</h3>
              ${diffTag}
            </div>
            <p class="muted">${esc(item.description || '')}</p>
          </div>
          <div class="case-btns">
            <button type="button" class="text-button" data-run-mode="cloud" data-case="${esc(item.id)}" ${running ? 'disabled' : ''}>测云端</button>
            <button type="button" class="text-button" data-run-mode="local" data-case="${esc(item.id)}" ${running ? 'disabled' : ''}>测本地</button>
            <button type="button" class="text-button" data-run-mode="both" data-case="${esc(item.id)}" ${running ? 'disabled' : ''}>双端测</button>
          </div>
        </div>
        <div class="side-grid">
          ${renderSideColumn('云端', 'cloud', cRec, item)}
          ${renderSideColumn('本地', 'local', lRec, item)}
        </div>
      </article>
    `;
  }).join('');
}

function renderHistory() {
  const rows = (summary.history || []).slice(0, 30);
  if (!rows.length) {
    $('historyTableWrap').innerHTML = '<p class="muted">暂无历史记录。</p>';
    return;
  }
  $('historyTableWrap').innerHTML = `
    <table class="eval-table">
      <thead><tr><th>时间</th><th>模式</th><th>模型</th><th>用例</th><th>得分</th><th>Tier1</th><th>精准率</th><th>噪声</th><th>耗时</th></tr></thead>
      <tbody>
        ${rows.map(r => `<tr>
          <td>${fmtTime(r.time)}</td>
          <td><span class="mini-tag ${r.providerMode === 'local' ? 'local' : 'cloud'}">${r.providerMode === 'local' ? '本地' : '云端'}</span></td>
          <td>${esc(r.model || '—')}</td>
          <td>${esc(r.query || r.id)}</td>
          <td><strong>${r.engine === 'rag' ? r.score : '降级'}</strong></td>
          <td>${r.tier1Hits?.length ?? 0}/${(r.tier1Hits?.length ?? 0) + (r.tier1Missed?.length ?? 0)}</td>
          <td>${fmtPct(r.precision)}</td>
          <td>${r.noiseHits?.length ?? 0}</td>
          <td>${fmtSec(r.durationMs)}</td>
        </tr>`).join('')}
      </tbody>
    </table>
  `;
}

function renderAll() {
  renderModelBadges();
  populateCaseSelect();
  renderKpis();
  renderCompareList();
  renderHistory();
}

function setRunningState(active) {
  running = active;
  for (const id of ['runCloud', 'runLocal', 'runBoth', 'caseSelect']) $(id).disabled = active;
  $('stopEval').hidden = !active;
  for (const btn of document.querySelectorAll('[data-run-mode]')) btn.disabled = active;
}

async function loadSummary() {
  const res = await fetch('/api/eval/summary');
  if (!res.ok) throw new Error(`加载失败（HTTP ${res.status}）`);
  summary = await res.json();
  renderAll();
}

async function runEval(mode, caseId = $('caseSelect').value) {
  if (running) return;
  setRunningState(true);
  activeController = new AbortController();
  $('evalProgressPanel').hidden = false;
  $('evalError').hidden = true;
  $('evalPhase').textContent = '正在启动评测…';
  $('evalStepCount').textContent = '';
  $('evalProgressText').textContent = '';
  $('evalProgress').value = 0;
  $('evalProgress').max = 1;

  try {
    const res = await fetch('/api/eval/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode, caseId }),
      signal: activeController.signal,
    });
    if (!res.ok) {
      let err = {};
      try { err = await res.json(); } catch {}
      throw new Error(err.error || `评测请求失败（HTTP ${res.status}）`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let sep;
      while ((sep = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, sep);
        buf = buf.slice(sep + 2);
        let eventName = 'message', dataLine = '';
        for (const line of block.split('\n')) {
          if (line.startsWith('event:')) eventName = line.slice(6).trim();
          else if (line.startsWith('data:')) dataLine += line.slice(5).trim();
        }
        if (!dataLine) continue;
        const payload = JSON.parse(dataLine);
        if (eventName === 'start') {
          $('evalProgress').max = Math.max(1, payload.total);
          $('evalStepCount').textContent = `0 / ${payload.total}`;
        } else if (eventName === 'progress') {
          const mLabel = payload.mode === 'local' ? '本地模型' : '云端模型';
          $('evalPhase').textContent = `正在评测：${mLabel} (${payload.model})`;
          $('evalStepCount').textContent = `${payload.done} / ${payload.total}`;
          $('evalProgressText').textContent = `当前用例：[${payload.id}] ${payload.query}`;
          $('evalProgress').value = payload.done;
        } else if (eventName === 'case_done') {
          const rec = payload.record;
          $('evalProgress').value = payload.done;
          $('evalStepCount').textContent = `${payload.done} / ${payload.total}`;
          const m = rec.providerMode === 'local' ? 'local' : 'cloud';
          if (!summary.latestByCase[rec.id]) summary.latestByCase[rec.id] = { local: null, cloud: null };
          summary.latestByCase[rec.id][m] = rec;
          summary.history = [rec, ...(summary.history || [])].slice(0, 50);
          renderKpis();
          renderCompareList();
          renderHistory();
        } else if (eventName === 'done') {
          $('evalPhase').textContent = payload.aborted ? '评测已停止' : `评测完成（共 ${payload.done} 项）`;
          $('evalProgressText').textContent = '对比结果已实时刷新并写入 data/eval-history.jsonl。';
          toast(payload.aborted ? '已停止评测，已完成的结果已保留。' : 'Eval 评测全部完成！');
        } else if (eventName === 'error') {
          throw new Error(payload.error || '评测过程中发生错误。');
        }
      }
    }
  } catch (err) {
    if (err.name === 'AbortError') {
      $('evalPhase').textContent = '已手动停止评测';
      toast('已停止评测，已完成项已保存。');
    } else {
      $('evalError').hidden = false;
      $('evalError').textContent = err.message;
      toast(err.message);
    }
  } finally {
    activeController = null;
    setRunningState(false);
  }
}

$('runCloud').onclick = () => runEval('cloud');
$('runLocal').onclick = () => runEval('local');
$('runBoth').onclick = () => runEval('both');
$('stopEval').onclick = () => activeController?.abort();
$('compareList').onclick = e => {
  const btn = e.target.closest('[data-run-mode]');
  if (btn && !running) runEval(btn.dataset.runMode, btn.dataset.case);
};

loadSummary().catch(err => toast(err.message));
