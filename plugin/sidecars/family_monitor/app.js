const $ = (id) => document.getElementById(id);
const labels = { gemini: 'Gemini Models', claude_gpt: 'Claude & GPT' };
const dates = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const money = (value, sign = '$', digits = 2) => Number.isFinite(value) ? sign + value.toFixed(digits) : '—';
const percent = (value) => Number.isFinite(value) ? value.toFixed(2) + '%' : '—';
const date = (value) => Number.isFinite(Date.parse(value)) ? dates.format(new Date(value)) : '—';
const escape = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[c]);

function syncTheme() {
  const root = document.documentElement;
  const hostBg = getComputedStyle(root).getPropertyValue('--background').trim();
  if (!hostBg) {
    const dark = window.matchMedia?.('(prefers-color-scheme: dark)').matches;
    root.dataset.theme = dark ? 'dark' : 'light';
    return;
  }
  const probe = document.createElement('span');
  probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--background)';
  root.appendChild(probe);
  const color = getComputedStyle(probe).color;
  probe.remove();
  const nums = (color.match(/[\d.]+/g) || []).map(Number);
  if (nums.length < 3) return;
  const scale = color.startsWith('color(') ? 1 : 255;
  const [r, g, b] = nums.slice(0, 3).map((v) => v / scale);
  const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  root.dataset.theme = lum < 0.5 ? 'dark' : 'light';
}
syncTheme();
new MutationObserver(syncTheme).observe(document.documentElement, {
  attributes: true,
  attributeFilter: ['style', 'class'],
});
window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener?.('change', syncTheme);

let state;
let panel = 'usage';
let pool = 'all';
let refreshing = false;
let usageSignature;
let pricingSignature;
let historyRequest = 0;
let detailRequest = 0;

async function api(path, body) {
  const options = body === undefined ? undefined : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  };
  const response = await (window.sidecar?.fetch ? window.sidecar.fetch(path, options) : fetch(path, options));
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`);
  return result;
}

function notify(message, error = false) {
  const notice = $('notice');
  notice.textContent = message || '';
  notice.dataset.kind = error ? 'error' : 'info';
  notice.hidden = !message;
}

async function busy(button, label, action) {
  const previous = button.textContent;
  button.disabled = true;
  button.textContent = label;
  notify('');
  try {
    await action();
  } catch (err) {
    notify(err.message, true);
  } finally {
    button.textContent = previous;
    button.disabled = false;
    renderStatus();
  }
}

function renderStatus() {
  if (!state) return;
  const { config, sync, configured } = state;
  const status = $('sync-state');
  const lastSync = sync.lastSyncAt ? ` · 上次同步 ${date(sync.lastSyncAt)}` : '';
  let [text, kind] = ['等待同步', 'idle'];
  if (!configured) text = '待配置';
  else if (!config.enabled) text = '同步已暂停';
  else if (refreshing || sync.inProgress) text = '正在同步';
  else if (sync.lastError) [text, kind] = ['上次同步失败', 'error'];
  else if (state.waitingForAccount) text = '有用量待确认账号';
  else if (!state.accountReady) text = '待确认账号';
  else if (sync.lastSyncAt) [text, kind] = ['已同步', 'success'];
  status.textContent = text + lastSync;
  status.dataset.kind = kind;
  status.title = sync.lastError || (state.waitingForAccount || !state.accountReady ? '请通过 CLI 状态栏或 bind-account 确认账号' : '');
  $('refresh').disabled = !configured || !config.enabled || refreshing;
  if (panel === 'settings') $('settings-form').elements.nickname.value = state.accountName;
}

function empty(message, settings = false) {
  return `<div class="card empty"><p>${escape(message)}</p>${settings
    ? '<button type="button" data-open-settings>打开设置</button>' : ''}</div>`;
}

function renderCountdowns() {
  for (const el of document.querySelectorAll('[data-reset]')) {
    const left = Date.parse(el.dataset.reset) - Date.now();
    if (!Number.isFinite(left)) continue;
    const minutes = Math.max(0, Math.ceil(left / 60_000));
    const days = Math.floor(minutes / 1440);
    const hours = Math.floor(minutes / 60) % 24;
    el.textContent = left <= 0 ? '等待下一次周额度更新'
      : days ? `距重置 ${days} 天 ${hours} 小时`
        : `距重置 ${hours} 小时 ${minutes % 60} 分钟`;
  }
}

function metricCard(stats, id, live = true) {
  const reset = stats?.next_reset_at;
  const range = stats?.last_reset_at
    ? `${date(stats.last_reset_at)} – ${date(reset)}` : '等待周重置时间';
  const snapshotAt = stats?.official_snapshot_at;
  const snapshot = live
    ? `<p class="snapshot-time">${Number.isFinite(Date.parse(snapshotAt))
      ? `额度快照 ${date(snapshotAt)}` : '尚未采集官方额度'}</p>`
    : '';
  return `<article class="card metric">
    <h3>${escape(labels[id] || stats.pool_label)}</h3>
    <p class="window">${range}${live && reset ? `<span class="countdown" data-reset="${escape(reset)}"></span>` : ''}</p>
    <dl class="metric-values">
      <div><dt>官方周已用</dt><dd>${percent(stats?.official_consumed_pct)}</dd></div>
      <div><dt>API 等价价值</dt><dd>${money(stats?.tracked_cost_usd)}<span class="unit">${money(stats?.tracked_cost_cny, '¥')}</span></dd></div>
      <div><dt>未归因损耗</dt><dd>${percent(stats?.unattributed_pct)}</dd></div>
    </dl>
    ${snapshot}
  </article>`;
}

function modelTable(models, title) {
  if (!models?.length) return '';
  return `<div class="detail-box">
    <h3>${escape(title)}</h3>
    <div class="table-scroll"><table>
      <thead><tr><th>模型</th><th class="num">输入单价</th><th class="num">缓存读取单价</th><th class="num">输出单价</th><th class="num">API 等价价值</th></tr></thead>
      <tbody>${models.map((model) => `<tr>
        <td>${escape(model.model_name)}</td>
        <td class="num">${money(model.input_per_1m, '$', 3)}</td>
        <td class="num">${money(model.cache_read_per_1m, '$', 3)}</td>
        <td class="num">${money(model.output_per_1m, '$', 3)}</td>
        <td class="num">${money(model.cost_usd)} <span class="muted">/</span> ${money(model.cost_cny, '¥')}</td>
      </tr>`).join('')}</tbody>
    </table></div>
    <p class="muted">单价为 USD / 百万 Token。</p>
  </div>`;
}

function trackedShareValue(entry, poolTrackedUsd) {
  if (!Number.isFinite(poolTrackedUsd) || poolTrackedUsd <= 0) return null;
  if (Number.isFinite(entry?.relative_share_pct)) return entry.relative_share_pct;
  if (Number.isFinite(entry?.cost_usd)) return (entry.cost_usd / poolTrackedUsd) * 100;
  return null;
}

function memberTable(members, pools, prefix, poolTrackedUsd) {
  if (!members?.length) return empty('本周暂无成员用量。');
  const overall = Boolean(pools);
  const benchmarkCells = (member) => overall
    ? Object.entries(labels).filter(([id]) => member.by_pool?.[id]).map(([id, label]) => (
      `<div class="for-pool"><span class="muted">${escape(label)}</span> ${percent(member.by_pool[id].benchmark_pct)}</div>`
    )).join('') || '—'
    : percent(member.benchmark_pct);
  const shareCells = (member) => overall
    ? Object.entries(labels).filter(([id]) => member.by_pool?.[id]).map(([id, label]) => {
      const share = trackedShareValue(member.by_pool[id], pools[id]?.tracked_cost_usd);
      return `<div class="for-pool"><span class="muted">${escape(label)}</span> ${percent(share)}</div>`;
    }).join('') || '—'
    : percent(trackedShareValue(member, poolTrackedUsd));

  return `<div class="card table-scroll"><table>
    <thead><tr>
      <th>成员</th>
      <th class="num">API 等价价值</th>
      <th class="num" title="按服务端周满额基准推算的百分比">周基准推算</th>
      <th class="num" title="该成员占当前池已追踪总用量的比例（所有成员合计 100%）">已追踪占比</th>
      <th class="num">最近活跃</th>
    </tr></thead>
    <tbody>${members.map((member, index) => {
      const details = overall ? Object.entries(labels).map(([id, label]) => {
        const row = pools[id]?.members?.find((entry) => entry.member_id === member.member_id);
        return modelTable(row?.by_model, label);
      }).join('') : modelTable(member.by_model, '按模型明细');
      const id = `${prefix}-member-${index}`;
      return `<tr class="member">
        <td>${details ? `<button class="member-toggle" type="button" aria-expanded="false" aria-controls="${id}">${escape(member.display_name)}</button>` : escape(member.display_name)}</td>
        <td class="num">${money(member.cost_usd ?? member.total_cost_usd)} <span class="muted">/</span> ${money(member.cost_cny ?? member.total_cost_cny, '¥')}</td>
        <td class="num">${benchmarkCells(member)}</td>
        <td class="num">${shareCells(member)}</td>
        <td class="num">${date(member.last_active_at)}</td>
      </tr>${details ? `<tr id="${id}" class="member-detail" hidden><td colspan="5">${details}</td></tr>` : ''}`;
    }).join('')}</tbody>
  </table></div>`;
}

function renderUsage() {
  if (!state) return;
  const { summary, configured, config } = state;
  const signature = JSON.stringify([pool, configured, config.enabled, summary]);
  if (signature === usageSignature) return;
  usageSignature = signature;
  const open = [...$('members').querySelectorAll('[aria-expanded="true"]')].map((el) => el.getAttribute('aria-controls'));
  if (!summary) {
    $('metrics').innerHTML = !configured ? empty('连接服务器后即可查看家庭组周额度。', true)
      : empty(config.enabled ? '等待首次同步。' : '同步已暂停。', !config.enabled);
    $('members').innerHTML = '';
    return;
  }
  const pools = summary.pools;
  const selected = pool === 'all' ? Object.keys(labels) : [pool];
  const overall = summary.overall;
  $('metrics').innerHTML = `${pool === 'all' && overall
    ? `<div class="metrics-head"><h2>两池 API 等价价值</h2><strong>${money(overall.tracked_cost_usd)} / ${money(overall.tracked_cost_cny, '¥')}</strong></div>` : ''}
    <div class="metric-grid">${selected.map((id) => metricCard(pools[id], id)).join('')}</div>`;
  const members = pool === 'all' ? overall?.members : pools[pool]?.members;
  $('members').innerHTML = '<div class="section-heading"><h2>成员用量</h2></div>'
    + memberTable(members, pool === 'all' ? pools : null, pool, pool === 'all' ? null : pools[pool]?.tracked_cost_usd);
  for (const id of open) {
    const button = $('members').querySelector(`[aria-controls="${id}"]`);
    if (button) toggleMember(button);
  }
  renderCountdowns();
}

function toggleMember(button) {
  const detail = $(button.getAttribute('aria-controls'));
  if (!detail) return;
  detail.hidden = !detail.hidden;
  button.setAttribute('aria-expanded', String(!detail.hidden));
}

function fillSettings() {
  if (!state) return;
  const form = $('settings-form').elements;
  const { config } = state;
  for (const key of ['serverUrl', 'syncIntervalSec']) form[key].value = config[key];
  form.nickname.value = state.accountName;
  form.groupToken.value = '';
  form.groupToken.placeholder = config.hasGroupToken ? '已保存，填写可替换' : '输入家庭组令牌';
  form.enabled.checked = config.enabled;
}

function renderPricing() {
  if (!state) return;
  const pricing = state.pricing_config;
  const signature = JSON.stringify([state.configured, pricing]);
  if (signature === pricingSignature) return;
  pricingSignature = signature;
  const models = pricing?.models || [];
  const updated = pricing?.updated_at ? ` · 更新于 ${date(pricing.updated_at)}` : '';
  const sourceHint = state.configured ? '' : '（当前尚未连接服务器，显示为本地默认参考值。）';
  $('pricing-content').innerHTML = `
    <p class="readonly-banner"><strong>只读展示</strong> · 单价与周基准仅支持在服务端本机修改，客户端同步后自动生效。${escape(sourceHint)}</p>
    <section class="card form-card">
      <h2>周额度基准与汇率</h2>
      <dl class="kv-grid">
        <div class="kv-item"><dt>Gemini Models 周基准</dt><dd>${money(pricing?.weekly_quota_usd?.gemini)}</dd></div>
        <div class="kv-item"><dt>Claude &amp; GPT 周基准</dt><dd>${money(pricing?.weekly_quota_usd?.claude_gpt)}</dd></div>
        <div class="kv-item"><dt>USD 兑 CNY</dt><dd>${Number.isFinite(pricing?.usd_to_cny) ? pricing.usd_to_cny : '—'}</dd></div>
        <div class="kv-item"><dt>套餐名称</dt><dd>${escape(pricing?.plan_hint || '—')}</dd></div>
        <div class="kv-item"><dt>配置版本</dt><dd>v${escape(pricing?.version ?? '—')}<span class="unit">${escape(updated.replace(/^ · /, ''))}</span></dd></div>
      </dl>
    </section>
    <section class="card form-card">
      <h2>模型 API 单价</h2>
      <p class="muted">单位为 USD / 百万 Token。按表格顺序匹配，默认规则放在最后。</p>
      <div class="table-scroll">
        <table>
          <thead><tr>
            <th scope="col">规则 / 模型</th>
            <th scope="col">额度池</th>
            <th scope="col">匹配词</th>
            <th scope="col" class="num">输入</th>
            <th scope="col" class="num">缓存读取</th>
            <th scope="col" class="num">输出</th>
          </tr></thead>
          <tbody>${models.map((model) => `<tr>
            <td><strong>${escape(model.label)}</strong><span class="rule-key">${escape(model.key)}</span></td>
            <td>${escape(labels[model.pool_id] || model.pool_id)}</td>
            <td class="pattern-cell">${model.key === 'default' ? '默认兜底规则' : escape((model.patterns || []).join('、') || '—')}</td>
            <td class="num">${money(model.input_per_1m, '$', 3)}</td>
            <td class="num">${money(model.cache_read_per_1m, '$', 3)}</td>
            <td class="num">${money(model.output_per_1m, '$', 3)}</td>
          </tr>`).join('')}</tbody>
        </table>
      </div>
    </section>`;
}

async function loadHistory() {
  const request = ++historyRequest;
  detailRequest++;
  const container = $('history-content');
  if (!state?.configured) {
    container.innerHTML = empty('连接服务器后即可查看历史周报。', true);
    return;
  }
  container.innerHTML = empty('正在读取周报…');
  try {
    const query = new URLSearchParams({ pool: $('history-pool').value });
    const history = await api('/api/history?' + query);
    if (request !== historyRequest) return;
    container.innerHTML = history.cycles.length ? `<div class="card">
      ${history.cycles.map((cycle) => `<div class="history-item">
        <div><strong>${escape(labels[cycle.pool_id] || cycle.pool_label)}</strong>
        <p class="muted">${date(cycle.last_reset_at)} – ${date(cycle.next_reset_at)} · ${money(cycle.tracked_cost_usd)} / ${money(cycle.tracked_cost_cny, '¥')}</p></div>
        <button type="button" data-cycle="${escape(cycle.cycle_id)}">查看周报</button>
      </div>`).join('')}
      </div><div id="history-detail" class="history-detail"></div>` : empty('暂无已归档的周报。');
    if (history.cached) notify('当前显示上次读取的周报。');
  } catch (err) {
    if (request === historyRequest) container.innerHTML = empty(err.message);
  }
}

async function showHistoryDetail(cycleId) {
  const request = ++detailRequest;
  const detail = $('history-detail');
  detail.innerHTML = empty('正在读取周报详情…');
  try {
    const cycle = await api('/api/history/detail?' + new URLSearchParams({ cycleId }));
    if (request !== detailRequest) return;
    detail.innerHTML = '<div class="metric-grid">' + metricCard(cycle, cycle.pool_id, false) + '</div>'
      + (cycle.members?.length ? memberTable(cycle.members, null, 'history', cycle.tracked_cost_usd) : empty('这份周报暂无成员用量。'));
    if (cycle.cached) notify('当前显示上次读取的周报详情。');
  } catch (err) {
    if (request === detailRequest) detail.innerHTML = empty(err.message);
  }
}

function openPanel(next) {
  panel = next;
  for (const button of document.querySelectorAll('[data-panel]')) {
    const selected = button.dataset.panel === next;
    button.setAttribute('aria-pressed', String(selected));
    $(button.dataset.panel).hidden = !selected;
  }
  notify('');
  if (next === 'usage') renderUsage();
  if (next === 'settings') fillSettings();
  if (next === 'pricing') renderPricing();
  if (next === 'history') void loadHistory();
}

async function loadState() {
  const initial = !state;
  state = await api('/api/state');
  renderStatus();
  if (panel === 'usage') renderUsage();
  if (panel === 'pricing') renderPricing();
  if (initial && panel !== 'usage') openPanel(panel);
}

function settingsPatch() {
  const form = $('settings-form').elements;
  return {
    serverUrl: form.serverUrl.value,
    ...(form.groupToken.value ? { groupToken: form.groupToken.value } : {}),
    syncIntervalSec: Number(form.syncIntervalSec.value),
    enabled: form.enabled.checked,
  };
}

document.addEventListener('click', (event) => {
  const button = event.target.closest('button');
  if (!button) return;
  if (button.dataset.panel) openPanel(button.dataset.panel);
  if (button.hasAttribute('data-open-settings')) openPanel('settings');
  if (button.dataset.pool) {
    pool = button.dataset.pool;
    for (const option of document.querySelectorAll('[data-pool]')) option.setAttribute('aria-pressed', String(option === button));
    renderUsage();
  }
  if (button.classList.contains('member-toggle')) toggleMember(button);
  if (button.dataset.cycle) void showHistoryDetail(button.dataset.cycle);
});

$('refresh').addEventListener('click', (event) => busy(event.currentTarget, '刷新中…', async () => {
  refreshing = true;
  renderStatus();
  try {
    const result = await api('/api/refresh', {});
    state = result;
    renderUsage();
    if (panel === 'pricing') renderPricing();
    if (!result.ok) notify(result.error || (result.status === 'busy' ? '同步正在进行。' : '当前无法同步。'), true);
  } finally {
    refreshing = false;
  }
}));

$('test-connection').addEventListener('click', (event) => busy(event.currentTarget, '测试中…', async () => {
  if (!$('settings-form').reportValidity()) return;
  const result = await api('/api/config/test', settingsPatch());
  if (result.healthy && result.authenticated) notify('服务器可连接，令牌有效。');
  else notify(result.reachable ? '服务器已响应。' + (result.error || '请检查令牌。') : result.error, true);
}));

$('settings-form').addEventListener('submit', (event) => {
  event.preventDefault();
  void busy(event.submitter, '保存中…', async () => {
    const patch = settingsPatch();
    state = await api('/api/config', { ...patch, sync: patch.enabled });
    fillSettings();
    notify(state.syncResult === 'error' ? `设置已保存，同步失败。 ${state.sync.lastError || ''}` : '设置已保存。',
      state.syncResult === 'error');
  });
});

$('history-pool').addEventListener('change', () => { void loadHistory(); });

loadState().catch((err) => notify(err.message, true));
setInterval(() => { if (!refreshing) loadState().catch((err) => notify(err.message, true)); }, 5000);
setInterval(renderCountdowns, 15_000);
