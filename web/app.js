/* 账单显微镜 · 前端逻辑（原生 JS + ECharts，无构建步骤）
   布局：左侧导航，右侧单视图；分析视图点击图表元素就地展开下钻详情。 */
(() => {
  'use strict';

  const $ = (s) => document.querySelector(s);
  const $$ = (s) => Array.from(document.querySelectorAll(s));

  const state = {
    view: 'overview',
    platform: 'all',
    scope: 'consume',
    month: 'all',
    category: 'all',
    q: '',
    page: 1,
    size: 50,
    data: null,        // 当前 dashboard 聚合
    allRecords: null,  // 全量明细（用于类目/时段/商家的就地聚合下钻）
    allRecordsKey: null, // allRecords 对应的口径标识，防止切口径后误用旧数据
    subs: null,        // 订阅识别结果
    anomalies: null,   // 异常/夜间检测结果
    persona: null,     // 消费人格结果
    personaLoading: false,
    shareData: null,   // 分享卡片用的脱敏聚合数据
    shareLoading: false,
    shareUrl: null,    // 最近一次生成的快照链接
    user: null,        // 当前登录用户 {id, username}
    token: null,       // 会话令牌
    authMode: 'login', // login / register
  };

  const CAT_COLORS = {
    餐饮美食: '#b45309', 交通出行: '#0f766e', 购物百货: '#0d9488', 日用生活: '#0369a1',
    休闲娱乐: '#ea580c', 医疗健康: '#047857', 教育培训: '#4d7c0f', 通讯数码: '#0e7490',
    服饰美妆: '#a16207', 金融保险: '#475569', 人情往来: '#c2410c', 其他: '#94a3b8',
  };
  const PLATFORM_LABEL = { wechat: '微信支付', alipay: '支付宝' };
  const WEEK = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
  const VIEW_LABEL = {
    overview: '总览', monthly: '月度趋势', category: '消费类目',
    time: '消费时间', merchant: '商家排行',
    subscriptions: '订阅与固定支出', anomalies: '消费观察',
    records: '交易明细', data: '数据管理',
  };
  const VIEW_GROUP = {
    overview: '总览', monthly: '分析', category: '分析', time: '分析',
    merchant: '分析', subscriptions: '分析', anomalies: '分析',
    records: '数据', data: '数据',
  };
  const ANALYSIS_VIEWS = ['monthly', 'category', 'time', 'merchant', 'subscriptions', 'anomalies'];

  /* ------------------------------------------------------------ 工具 */
  const money = (v, decimals) => {
    const n = Number(v || 0);
    const d = decimals === undefined ? (Math.abs(n) >= 1000 ? 0 : 2) : decimals;
    return n.toLocaleString('zh-CN', { minimumFractionDigits: d, maximumFractionDigits: d });
  };
  const moneyWan = (v) => {
    const n = Number(v || 0);
    if (Math.abs(n) >= 100000) return (n / 10000).toFixed(1) + '万';
    if (Math.abs(n) >= 10000) return (n / 10000).toFixed(2) + '万';
    return money(n, 0);
  };
  const yuan = (v, d) => '¥' + money(v, d);

  let toastTimer = null;
  function toast(msg, kind) {
    const el = $('#toast');
    el.textContent = msg;
    el.classList.remove('ok', 'err');
    if (kind) el.classList.add(kind);
    el.classList.add('show');
    clearTimeout(toastTimer);
    // 错误提示停留更久，避免一闪而过看不到
    toastTimer = setTimeout(() => el.classList.remove('show'), kind === 'err' ? 5200 : 2600);
  }

  const TOKEN_KEY = 'bill-insight-token';
  // 仅登录/注册是公开接口；/api/auth/me、/api/auth/logout 同样需要带 token
  const isPublicAuth = (url) => /^\/api\/auth\/(login|register)(\?|$)/.test(url);

  async function api(url, opts) {
    opts = opts || {};
    opts.headers = Object.assign({}, opts.headers);
    if (state.token && !isPublicAuth(url)) {
      opts.headers['Authorization'] = 'Bearer ' + state.token;
    }
    let res;
    try {
      res = await fetch(url, opts);
    } catch (e) {
      throw new Error('无法连接服务，请确认后端已启动（python app.py）');
    }
    let json = null;
    try { json = await res.json(); } catch (e) {
      throw new Error('服务端返回异常（HTTP ' + res.status + '），请查看后端控制台');
    }
    if (res.status === 401 && !isPublicAuth(url)) {
      // 会话失效：清理登录态并回到登录页
      onAuthFailure('登录已过期，请重新登录');
      const e = new Error('登录已过期，请重新登录');
      e.authExpired = true;
      throw e;
    }
    if (!res.ok || !json || json.ok === false) {
      throw new Error((json && json.error) || ('请求失败（HTTP ' + res.status + '）'));
    }
    return json.data;
  }

  /* ------------------------------------------------------------ 登录 / 注册 */
  function loadToken() {
    try { state.token = localStorage.getItem(TOKEN_KEY) || null; } catch (e) { state.token = null; }
  }
  function saveToken(token) {
    state.token = token;
    try {
      if (token) localStorage.setItem(TOKEN_KEY, token);
      else localStorage.removeItem(TOKEN_KEY);
    } catch (e) { /* 隐私模式下 localStorage 不可用，退化为内存会话 */ }
  }

  function showAuth(show) {
    $('#authScreen').hidden = !show;
    document.body.classList.toggle('auth-hidden', show);
  }

  function applyUserInfo(user) {
    state.user = user;
    $('#userName').textContent = user.username;
    $('#userAvatar').textContent = (user.username || 'U').slice(0, 1).toUpperCase();
  }

  // 退出/会话失效时清空所有账号相关缓存，避免换账号后残留上一个账号的数据
  function clearUserData() {
    state.data = null;
    state.allRecords = null;
    state.allRecordsKey = null;
    state.subs = null;
    state.anomalies = null;
    state.persona = null;
    state.personaLoading = false;
    state.shareData = null;
    state.shareLoading = false;
    state.shareUrl = null;
    state.view = 'overview';
    state.platform = 'all';
    state.scope = 'consume';
    state.month = 'all';
    state.category = 'all';
    state.q = '';
    state.page = 1;
  }

  function onAuthFailure(msg) {
    saveToken(null);
    state.user = null;
    clearUserData();
    showAuth(true);
    $('#authError').textContent = msg || '';
  }

  async function submitAuth(e) {
    if (e) e.preventDefault();
    const username = $('#authUsername').value.trim();
    const password = $('#authPassword').value;
    const errBox = $('#authError');
    errBox.textContent = '';
    if (!username || !password) { errBox.textContent = '请填写用户名和密码'; return; }
    const btn = $('#authSubmit');
    btn.disabled = true;
    btn.textContent = state.authMode === 'login' ? '登录中…' : '注册中…';
    try {
      if (state.authMode === 'login') {
        const data = await api('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username, password }),
        });
        saveToken(data.token);
        applyUserInfo(data.user);
        showAuth(false);
        boot();
      } else {
        await api('/api/auth/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username, password }),
        });
        // 注册成功自动登录
        const data = await api('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username, password }),
        });
        saveToken(data.token);
        applyUserInfo(data.user);
        showAuth(false);
        toast('注册成功，欢迎使用', 'ok');
        boot();
      }
    } catch (err) {
      errBox.textContent = err.message;
    } finally {
      btn.disabled = false;
      btn.textContent = state.authMode === 'login' ? '登录' : '注册';
    }
  }

  function setAuthMode(mode) {
    state.authMode = mode;
    $$('.auth-tab').forEach((t) => t.classList.toggle('active', t.dataset.authMode === mode));
    $('#authSubmit').textContent = mode === 'login' ? '登录' : '注册';
    $('#authPassword').setAttribute('autocomplete', mode === 'login' ? 'current-password' : 'new-password');
    $('#authError').textContent = '';
  }

  async function doLogout() {
    try { await api('/api/auth/logout', { method: 'POST' }); } catch (e) { /* 忽略网络错误 */ }
    onAuthFailure('');
    $('#authUsername').value = '';
    $('#authPassword').value = '';
    toast('已退出登录，本地登录记录已清除', 'ok');
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (m) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[m]));
  }

  const dashQs = (extra) => new URLSearchParams(Object.assign({
    platform: state.platform, month: state.month, scope: state.scope,
  }, extra || {})).toString();

  /* ------------------------------------------------------------ 视图路由 */
  function switchView(view) {
    if (!VIEW_LABEL[view]) return;
    state.view = view;
    $$('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
    $$('.view').forEach((v) => v.classList.toggle('active', v.id === 'view-' + view));
    const group = VIEW_GROUP[view];
    $('#crumbs').innerHTML = view === 'overview'
      ? '总览'
      : '<span class="crumb-parent">' + group + '</span><span class="crumb-sep">/</span>' + VIEW_LABEL[view];
    $('#toolbar').hidden = view === 'data';
    // 切换视图时收起所有下钻面板，回到干净的入口态
    $$('.drill-slot').forEach((s) => { s.innerHTML = ''; });
    if (state.data) renderView(view, state.data);
    requestAnimationFrame(() => resizeCharts());
    window.scrollTo({ top: 0, behavior: 'auto' });
  }

  $$('.nav-item').forEach((b) => b.addEventListener('click', () => switchView(b.dataset.view)));
  $$('.module-card').forEach((b) => b.addEventListener('click', () => switchView(b.dataset.view)));

  /* ------------------------------------------------------------ 上传 */
  const drop = $('#drop');
  const fileInput = $('#fileInput');
  const uploadList = $('#uploadList');

  function pickFiles() { fileInput.click(); }
  $('#btnUploadTop').addEventListener('click', pickFiles);
  drop.addEventListener('click', pickFiles);
  fileInput.addEventListener('change', () => {
    handleFiles(Array.from(fileInput.files || []));
    fileInput.value = '';
  });
  ['dragenter', 'dragover'].forEach((ev) =>
    drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('hover'); })
  );
  ['dragleave', 'drop'].forEach((ev) =>
    drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('hover'); })
  );
  drop.addEventListener('drop', (e) => handleFiles(Array.from((e.dataTransfer && e.dataTransfer.files) || [])));

  async function handleFiles(files) {
    if (!files.length) return;
    let okCount = 0, errCount = 0, firstErr = '';
    for (const file of files) {
      const row = document.createElement('div');
      row.className = 'up-item';
      row.innerHTML = '<div class="grow"><div class="fname">' + escapeHtml(file.name) +
        '</div><div class="tagline">解析中…</div></div>';
      uploadList.prepend(row);
      try {
        const receipt = await api('/api/upload', {
          method: 'POST',
          headers: { 'X-File-Name': encodeURIComponent(file.name) },
          body: file,
        });
        row.classList.add('ok');
        const dup = receipt.duplicated ? ' · 去重 ' + receipt.duplicated + ' 笔' : '';
        row.querySelector('.tagline').textContent =
          (PLATFORM_LABEL[receipt.platform] || '账单') + ' · 新增 ' + receipt.inserted + ' 笔' + dup;
        if (receipt.warnings && receipt.warnings.length) {
          row.querySelector('.tagline').textContent += ' · ' + receipt.warnings.join('；');
        }
        okCount++;
      } catch (err) {
        row.classList.add('err');
        row.querySelector('.tagline').textContent = '导入失败：' + err.message;
        errCount++;
        // 后端报错已带文件名，这里不重复拼接
        if (!firstErr) firstErr = err.message.indexOf(file.name) >= 0 ? err.message : (file.name + '：' + err.message);
      }
    }
    // 汇总提示：无论当前在哪个视图，都能立刻看到结果
    if (errCount && okCount) {
      toast('成功 ' + okCount + ' 个，失败 ' + errCount + ' 个 · ' + firstErr, 'err');
    } else if (errCount) {
      toast('导入失败：' + firstErr, 'err');
    } else if (okCount) {
      toast('成功导入 ' + okCount + ' 个账单文件', 'ok');
    }
    await boot();
  }

  $('#btnDemo').addEventListener('click', loadDemo);
  $('#btnDemo2').addEventListener('click', loadDemo);
  async function loadDemo() {
    toast('正在载入示例数据…');
    try {
      const data = await api('/api/demo', { method: 'POST' });
      const inserted = data.receipts.reduce((s, r) => s + (r.inserted || 0), 0);
      const dup = data.receipts.reduce((s, r) => s + (r.duplicated || 0), 0);
      toast('示例数据已就绪：新增 ' + inserted + ' 笔' + (dup ? '，去重 ' + dup + ' 笔' : ''));
      await boot();
    } catch (err) { toast(err.message); }
  }

  $('#btnReset').addEventListener('click', async () => {
    if (!confirm('确定清空本地所有账单数据？此操作不可撤销。')) return;
    try {
      await api('/api/reset', { method: 'POST' });
      toast('已清空');
      uploadList.innerHTML = '';
      await boot();
    } catch (err) { toast(err.message); }
  });

  $('#calibreMore').addEventListener('click', () => {
    const el = $('#calibreDetail');
    el.hidden = !el.hidden;
  });

  /* ------------------------------------------------------------ 筛选 */
  $('#segPlatform').addEventListener('click', (e) => {
    const btn = e.target.closest('.seg-item');
    if (!btn) return;
    $$('#segPlatform .seg-item').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    state.platform = btn.dataset.platform;
    state.month = 'all';
    refresh();
  });
  $('#segScope').addEventListener('click', (e) => {
    const btn = e.target.closest('.seg-item');
    if (!btn) return;
    $$('#segScope .seg-item').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    state.scope = btn.dataset.scope;
    refresh();
  });
  $('#monthSelect').addEventListener('change', (e) => { state.month = e.target.value; refresh(); });

  let searchTimer = null;
  $('#search').addEventListener('input', (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { state.q = e.target.value.trim(); loadRecords(true); }, 320);
  });
  $('#catFilter').addEventListener('change', (e) => { state.category = e.target.value; loadRecords(true); });
  $('#loadMore').addEventListener('click', () => { state.page += 1; loadRecords(false); });

  /* ------------------------------------------------------------ 启动 / 刷新 */
  let loading = false;
  async function boot() {
    let coverage;
    try { coverage = await api('/api/coverage'); }
    catch (err) { toast(err.message); return; }
    const empty = !coverage.count;
    $('#emptyState').hidden = !empty;
    $('#content').hidden = empty;
    $('#toolbar').hidden = empty || state.view === 'data';
    $('#btnShare').hidden = empty;
    if (empty) return;
    renderCoverage(coverage);
    invalidateInsights();
    await refresh();
  }

  async function refresh() {
    if (loading) return;
    loading = true;
    try {
      state.data = await api('/api/dashboard?' + dashQs());
      renderView(state.view, state.data);
      // 异步拉全量明细供下钻聚合（失败不影响主视图）
      loadAllRecords().catch(() => {});
      if (state.view === 'records') loadRecords(true);
    } catch (err) {
      toast(err.message);
    } finally { loading = false; }
  }

  // 按「当前口径」拉取下钻所需全量明细。
  // 修复：旧实现只在默认口径加载，切到某平台/某月/全部支出口径后置 null，
  // 导致类目/时段/商家下钻全聚合成 0（金额¥0、进度条灰）。现在口径参数随 state 走。
  const recordsKey = () => state.platform + '|' + state.scope + '|' + state.month;
  async function loadAllRecords() {
    const key = recordsKey();
    const base = { platform: state.platform, scope: state.scope, month: state.month };
    const qs = (page) => new URLSearchParams(Object.assign({}, base, { page: String(page), size: '200' }));
    const first = await api('/api/records?' + qs(1));
    let items = first.items.slice();
    const pages = Math.min(Math.ceil(first.total / 200), 30);
    for (let p = 2; p <= pages; p++) {
      const chunk = await api('/api/records?' + qs(p));
      items = items.concat(chunk.items);
    }
    // 拉取期间口径可能又被切换，只有 key 仍一致才落地，避免竞态串味
    if (recordsKey() === key) {
      state.allRecords = items;
      state.allRecordsKey = key;
    }
  }

  // 下钻前确保 allRecords 是「当前口径」的；若口径变了或还没拉好就现拉
  async function ensureAllRecords() {
    if (state.allRecords && state.allRecordsKey === recordsKey()) return;
    await loadAllRecords();
  }

  function renderView(view, d) {
    switch (view) {
      case 'overview': renderOverview(d); break;
      case 'monthly': renderMonthSelect(d); renderMonthChart(d); $('#monthlyNote').textContent = d.months.length + ' 个月份'; break;
      case 'category': renderCatChart(d); $('#categoryNote').textContent = d.categories.length + ' 个类目'; break;
      case 'time': renderHeatChart(d); renderHourChart(d); $('#timeNote').textContent = '共 ' + d.summary.count + ' 笔支出'; break;
      case 'merchant': renderMerchantChart(d); $('#merchantNote').textContent = 'TOP ' + d.merchants.length; break;
      case 'subscriptions': renderSubView(state.subs); loadInsights('subscriptions'); break;
      case 'anomalies': renderAnomalyView(state.anomalies); loadInsights('anomalies'); break;
      case 'records': fillCatFilter(d); loadRecords(true); break;
      case 'data': renderCoverageFromState(); break;
    }
  }

  /* ------------------------------------------------------------ 总览 */
  function renderOverview(d) {
    const s = d.summary;
    const c = d.calibre;
    $('#heroNet').textContent = money(s.net_expense, 0);
    $('#heroIncome').textContent = '¥' + moneyWan(s.income);
    $('#heroGross').textContent = '¥' + moneyWan(s.gross_expense);
    $('#heroRefund').textContent = '¥' + money(s.refund, 2);
    $('#heroAvg').textContent = '¥' + money(s.avg_day, 0);
    $('#heroAvgTx').textContent = '¥' + money(s.avg_tx, 2);
    $('#heroBalance').textContent = '¥' + moneyWan(s.balance);
    $('#heroScope').textContent = state.scope === 'consume' ? '消费口径' : '全部支出';
    $('#heroCount').textContent = s.count.toLocaleString() + ' 笔收支 · ' + s.days + ' 天';
    $('#heroNeutral').textContent = '已剔除资金流转 ¥' + moneyWan(c.neutral);
    $('#heroRange').textContent = s.first_ts && s.last_ts ? s.first_ts.slice(0, 10) + ' — ' + s.last_ts.slice(0, 10) : '';
    $('#calibreText').textContent = '净支出 = 毛支出 ¥' + moneyWan(c.gross) + ' − 退款 ¥' +
      money(c.refund, 2) + '；不计收支 ¥' + moneyWan(c.neutral) + ' 已剔除';

    $('#insights').innerHTML = (d.insights || []).slice(0, 4).map((it, i) => {
      const cls = it.title.indexOf('环比') >= 0 ? (it.up ? 'up' : 'down') : '';
      return '<div class="insight"><div class="insight-title"><i>' + String(i + 1).padStart(2, '0') +
        '</i>' + escapeHtml(it.title) + '</div><div class="insight-value ' + cls + '">' +
        escapeHtml(it.value) + '</div><div class="insight-desc">' + escapeHtml(it.desc) + '</div></div>';
    }).join('');

    const topCat = d.categories[0];
    const topMerchant = d.merchants[0];
    const peakHour = d.hours.indexOf(Math.max.apply(null, d.hours));
    $('#modMonthly').textContent = d.months.length + ' 个月份 · 最高 ' +
      (d.months.length ? d.months.reduce((a, b) => (a.expense > b.expense ? a : b)).month : '—');
    $('#modCategory').textContent = topCat ? topCat.category + ' ' + yuan(topCat.amount, 0) + ' 居首' : '暂无支出';
    $('#modTime').textContent = d.hours.some((v) => v > 0) ? String(peakHour).padStart(2, '0') + ':00 前后支出最多' : '暂无支出';
    $('#modMerchant').textContent = topMerchant ? topMerchant.merchant + ' ' + yuan(topMerchant.amount, 0) : '暂无商户';
    loadPersona();
  }

  function renderMonthSelect(d) {
    const sel = $('#monthSelect');
    const months = d.available_months.slice().reverse();
    sel.innerHTML = '<option value="all">全部月份（' + months.length + '）</option>' +
      months.map((m) => '<option value="' + m.month + '">' + m.month + '　¥' + moneyWan(m.gross) + '</option>').join('');
    sel.value = state.month;
  }

  /* ------------------------------------------------------------ 图表通用 */
  const charts = {};
  const baseText = { color: '#94a3b8', fontSize: 12 };
  const tooltipBase = {
    backgroundColor: '#0f172a', borderWidth: 0, padding: [9, 12],
    textStyle: { color: '#fff', fontSize: 12 },
    extraCssText: 'border-radius:8px;box-shadow:0 10px 30px -10px rgba(0,0,0,.5);',
  };
  function axisMoney(v) {
    const n = Math.abs(Number(v) || 0);
    if (n >= 10000) { const w = n / 10000; return (Number.isInteger(w) ? w : w.toFixed(1)) + '万'; }
    return v;
  }
  function initChart(id) {
    const el = document.getElementById(id);
    if (!el || !el.offsetParent) return null;
    if (charts[id]) { charts[id].resize(); return charts[id]; }
    charts[id] = echarts.init(el, null, { renderer: 'canvas' });
    return charts[id];
  }
  function resizeCharts() { Object.values(charts).forEach((c) => c && c.resize()); }

  /* ------------------------------------------------------------ 月度图（点击下钻） */
  function renderMonthChart(d) {
    const chart = initChart('chartMonth');
    if (!chart || !d.months.length) return;
    const months = d.months;
    chart.setOption({
      grid: { left: 6, right: 12, top: 24, bottom: 4, containLabel: true },
      legend: { top: 0, right: 0, itemWidth: 10, itemHeight: 10, itemGap: 16, textStyle: { color: '#64748b', fontSize: 11 }, data: ['净支出', '收入'] },
      tooltip: Object.assign({ trigger: 'axis', axisPointer: { type: 'shadow' } }, tooltipBase, {
        formatter(params) {
          const m = months[params[0].dataIndex];
          let html = '<b>' + m.month + '</b><br/>净支出　¥' + money(m.expense, 2);
          if (m.refund > 0) html += '<br/>退款　　¥' + money(m.refund, 2);
          if (m.income > 0) html += '<br/>收入　　¥' + money(m.income, 2);
          return html + '<br/>笔数　　' + m.count + ' 笔<br/><span style="color:#5eead4">点击展开该月明细</span>';
        },
      }),
      xAxis: { type: 'category', data: months.map((m) => Number(m.month.slice(5)) + '月'), axisLine: { lineStyle: { color: '#e2e8f0' } }, axisTick: { show: false }, axisLabel: baseText },
      yAxis: { type: 'value', splitLine: { lineStyle: { color: '#eef2f7' } }, axisLabel: Object.assign({}, baseText, { formatter: axisMoney }) },
      series: [
        { name: '净支出', type: 'bar', z: 3, data: months.map((m) => m.expense), barWidth: '42%',
          itemStyle: { borderRadius: [5, 5, 0, 0], color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [{ offset: 0, color: '#fbbf24' }, { offset: 1, color: '#b45309' }]) },
          emphasis: { itemStyle: { color: '#92400e' } } },
        { name: '收入', type: 'line', z: 2, silent: true, data: months.map((m) => m.income), smooth: true, symbol: 'circle', symbolSize: 6,
          lineStyle: { width: 2, color: '#059669' }, itemStyle: { color: '#059669' },
          areaStyle: { color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [{ offset: 0, color: 'rgba(5,150,105,.16)' }, { offset: 1, color: 'rgba(5,150,105,0)' }]) } },
      ],
    }, true);
    // 收入折线的渐变面积会盖住柱子并拦截 series 点击，导致柱子中上部点不到。
    // 改在 zrender 层按 x 坐标换算月份：绘图区内任意位置（柱子/折线/空白）都能下钻，
    // tooltip 仍照常显示收入。用具名 handler 避免重复绑定。
    chart.off('click');
    if (chart._monthClickHandler) chart.getZr().off('click', chart._monthClickHandler);
    chart._monthClickHandler = (e) => {
      const pt = [e.offsetX, e.offsetY];
      if (!chart.containPixel('grid', pt)) return;
      const coord = chart.convertFromPixel({ gridIndex: 0 }, pt);
      const idx = Math.round(Array.isArray(coord) ? coord[0] : coord);
      if (idx >= 0 && idx < months.length) drillMonth(months[idx].month);
    };
    chart.getZr().on('click', chart._monthClickHandler);
  }

  /* ------------------------------------------------------------ 类目图（点击下钻） */
  function renderCatChart(d) {
    const chart = initChart('chartCat');
    const list = $('#catList');
    const cats = d.categories.filter((c) => c.amount > 0);
    $('#catHint').textContent = cats.length ? '点击类目展开明细' : '';
    if (!cats.length) {
      if (chart) chart.clear();
      list.innerHTML = '<li class="drill-empty">暂无支出</li>';
      return;
    }
    const total = cats.reduce((s, c) => s + c.amount, 0);
    if (chart) {
      chart.setOption({
        tooltip: Object.assign({ trigger: 'item' }, tooltipBase, { formatter: (p) => p.name + '<br/>¥' + money(p.value, 2) + ' · ' + p.percent + '%' }),
        series: [{
          type: 'pie', radius: ['66%', '88%'], center: ['50%', '50%'], avoidLabelOverlap: true,
          itemStyle: { borderColor: '#fff', borderWidth: 2, borderRadius: 3 },
          label: { show: true, position: 'center', formatter: () => '{a|总支出}\n{b|¥' + moneyWan(total) + '}',
            rich: { a: { fontSize: 10, color: '#94a3b8', lineHeight: 17 }, b: { fontSize: 17, color: '#0f172a', fontWeight: 700, lineHeight: 24 } } },
          emphasis: { label: { show: true }, scaleSize: 4 }, labelLine: { show: false },
          data: cats.map((c) => ({ name: c.category, value: c.amount, itemStyle: { color: CAT_COLORS[c.category] || '#cbd5e1' } })),
        }],
      }, true);
      chart.off('click');
      chart.on('click', (p) => { if (p.name) drillCategory(p.name); });
    }
    const top = cats.slice(0, 8);
    if (cats.length > 8) top.push({ category: '其余 ' + (cats.length - 8) + ' 类', amount: cats.slice(8).reduce((s, c) => s + c.amount, 0) });
    list.innerHTML = top.map((c) => {
      const color = CAT_COLORS[c.category] || '#cbd5e1';
      const pct = (c.amount / total) * 100;
      return '<li><button class="cat-item" data-cat="' + escapeHtml(c.category) + '"><div class="cat-line">' +
        '<span class="cat-name"><i style="width:7px;height:7px;border-radius:2px;display:inline-block;background:' + color + '"></i>' +
        escapeHtml(c.category) + '</span><span><span class="cat-amt">¥' + moneyWan(c.amount) + '</span>' +
        '<span class="cat-pct">' + pct.toFixed(1) + '%</span></span></div>' +
        '<div class="cat-bar" style="height:3px;border-radius:3px;background:#f0f2f6;margin-top:4px;overflow:hidden">' +
        '<span style="display:block;height:100%;border-radius:3px;width:' + Math.max(pct, 1.5) + '%;background:' + color + '"></span></div></button></li>';
    }).join('');
    list.querySelectorAll('.cat-item').forEach((b) =>
      b.addEventListener('click', () => drillCategory(b.dataset.cat))
    );
  }

  /* ------------------------------------------------------------ 时间图（点击下钻） */
  function renderHeatChart(d) {
    const chart = initChart('chartHeat');
    if (!chart) return;
    const heat = d.heatmap || [];
    const points = [];
    let max = 0;
    for (let w = 0; w < 7; w++) {
      for (let h = 0; h < 24; h++) {
        const v = (heat[w] && heat[w][h]) || 0;
        if (v > max) max = v;
        points.push([h, w, Math.round(v)]);
      }
    }
    if (!max) { chart.clear(); return; }
    chart.setOption({
      grid: { left: 2, right: 6, top: 4, bottom: 2, containLabel: true },
      tooltip: Object.assign({}, tooltipBase, {
        formatter: (p) => '<b>' + WEEK[p.value[1]] + ' ' + String(p.value[0]).padStart(2, '0') + ':00</b><br/>¥' +
          money(p.value[2], 2) + ' · ' + ((d.heatmap_counts[p.value[1]] || [])[p.value[0]] || 0) + ' 笔',
      }),
      xAxis: { type: 'category', data: Array.from({ length: 24 }, (_, i) => i), splitArea: { show: false }, axisTick: { show: false }, axisLine: { show: false }, axisLabel: Object.assign({}, baseText, { interval: 3, formatter: (v) => v + ':00' }) },
      yAxis: { type: 'category', data: WEEK, inverse: true, axisTick: { show: false }, axisLine: { show: false }, axisLabel: Object.assign({}, baseText, { color: '#64748b' }) },
      visualMap: { show: false, min: 0, max: max, inRange: { color: ['#f5f8f7', '#ccfbf1', '#5eead4', '#fbbf24', '#b45309'] } },
      series: [{ type: 'heatmap', data: points, itemStyle: { borderRadius: 2, borderColor: '#fff', borderWidth: 2 }, emphasis: { itemStyle: { shadowBlur: 8, shadowColor: 'rgba(15,23,42,.25)' } } }],
    }, true);
    chart.off('click');
    chart.on('click', (p) => { if (p.value) drillTime(p.value[1], p.value[0]); });
  }

  function renderHourChart(d) {
    const chart = initChart('chartHour');
    if (!chart) return;
    const hours = d.hours || [];
    if (!hours.some((v) => v > 0)) { chart.clear(); return; }
    chart.setOption({
      grid: { left: 4, right: 8, top: 16, bottom: 2, containLabel: true },
      tooltip: Object.assign({ trigger: 'axis' }, tooltipBase, {
        formatter: (ps) => '<b>' + String(ps[0].dataIndex).padStart(2, '0') + ':00</b><br/>¥' +
          money(ps[0].value, 2) + ' · ' + ((d.hour_counts || [])[ps[0].dataIndex] || 0) + ' 笔',
      }),
      xAxis: { type: 'category', data: Array.from({ length: 24 }, (_, i) => i), axisTick: { show: false }, axisLine: { lineStyle: { color: '#e2e8f0' } }, axisLabel: Object.assign({}, baseText, { interval: 1, formatter: (v) => v + ':00' }) },
      yAxis: { type: 'value', splitLine: { lineStyle: { color: '#eef2f7' } }, axisLabel: Object.assign({}, baseText, { formatter: axisMoney }) },
      series: [{ type: 'bar', data: hours.map((v) => Number(v.toFixed(2))), barWidth: '62%', itemStyle: { borderRadius: [4, 4, 0, 0], color: '#0f766e' } }],
    }, true);
    chart.off('click');
    chart.on('click', (p) => { if (p.componentType === 'series') drillTime(null, p.dataIndex); });
  }

  /* ------------------------------------------------------------ 商家图（点击下钻） */
  function renderMerchantChart(d) {
    const chart = initChart('chartMerchant');
    if (!chart) return;
    const list = d.merchants.slice().reverse();
    if (!list.length) { chart.clear(); return; }
    chart.setOption({
      grid: { left: 6, right: 60, top: 8, bottom: 4, containLabel: true },
      tooltip: Object.assign({ trigger: 'axis', axisPointer: { type: 'shadow' } }, tooltipBase, {
        formatter: (ps) => { const m = list[ps[0].dataIndex]; return '<b>' + escapeHtml(m.merchant) + '</b><br/>¥' + money(m.amount, 2) + ' · ' + m.count + ' 笔'; },
      }),
      xAxis: { type: 'value', splitLine: { lineStyle: { color: '#eef2f7' } }, axisLabel: Object.assign({}, baseText, { formatter: axisMoney }) },
      yAxis: { type: 'category', data: list.map((m) => m.merchant), axisTick: { show: false }, axisLine: { show: false }, axisLabel: Object.assign({}, baseText, { color: '#334155', width: 110, overflow: 'truncate' }) },
      series: [{ name: '支出', type: 'bar', data: list.map((m) => m.amount), barWidth: '58%',
        itemStyle: { borderRadius: [0, 5, 5, 0], color: new echarts.graphic.LinearGradient(0, 0, 1, 0, [{ offset: 0, color: '#0f766e' }, { offset: 1, color: '#5eead4' }]) },
        label: { show: true, position: 'right', formatter: (p) => '¥' + moneyWan(p.value), color: '#64748b', fontSize: 11 } }],
    }, true);
    chart.off('click');
    chart.on('click', (p) => { if (p.componentType === 'series') drillMerchant(list[p.dataIndex].merchant); });
  }

  /* ------------------------------------------------------------ 下钻：通用渲染 */
  function drillShell(slot, title, subHtml, bodyHtml) {
    const host = $('#drill-' + slot);
    host.innerHTML =
      '<article class="drill"><div class="drill-head"><div><h3>' + title + '</h3>' +
      '<div class="drill-sub">' + subHtml + '</div></div>' +
      '<button class="drill-close" aria-label="收起">×</button></div>' +
      '<div class="drill-body">' + bodyHtml + '</div></article>';
    host.querySelector('.drill-close').addEventListener('click', () => {
      host.innerHTML = '';
      requestAnimationFrame(() => resizeCharts());
    });
    requestAnimationFrame(() => resizeCharts());
    host.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    return host;
  }

  function stat(label, value, cls) {
    return '<div class="drill-stat"><div class="ds-label">' + label + '</div>' +
      '<div class="ds-value ' + (cls || '') + '">' + value + '</div></div>';
  }

  function barsHtml(pairs, total, color) {
    if (!pairs.length) return '<div class="drill-empty">无支出记录</div>';
    const max = Math.max.apply(null, pairs.map((p) => p[1])) || 1;
    return pairs.map((p) =>
      '<div class="bar-row"><span class="bar-label" title="' + escapeHtml(p[0]) + '">' + escapeHtml(p[0]) + '</span>' +
      '<span class="bar-track"><span class="bar-fill" style="width:' + (p[1] / max * 100).toFixed(1) + '%;background:' + (color || 'var(--brand)') + '"></span></span>' +
      '<span class="bar-val">' + yuan(p[1], 0) + '</span></div>'
    ).join('');
  }

  function rowsHtml(items, limit) {
    const rows = items.slice(0, limit || 8);
    if (!rows.length) return '<div class="drill-empty">无交易记录</div>';
    return '<div class="drill-rows">' + rows.map((r) => {
      const dir = r.direction;
      const cls = dir === 'income' ? 'income' : dir === 'neutral' ? '' : 'expense';
      const sign = dir === 'income' ? '+' : dir === 'expense' ? '−' : '';
      const name = r.counterparty || r.product || '—';
      return '<div class="drill-row"><span class="dr-name">' + escapeHtml(name) +
        '<span class="dr-time">' + escapeHtml((r.ts || '').slice(5, 16)) + '</span></span>' +
        '<span class="dr-amt ' + cls + '">' + sign + yuan(r.amount, 2) + '</span></div>';
    }).join('') + '</div>';
  }

  function moreBtn(label, onclick) {
    const id = 'drillMore_' + Math.random().toString(36).slice(2, 8);
    setTimeout(() => { const el = document.getElementById(id); if (el) el.addEventListener('click', onclick); }, 0);
    return '<button class="drill-more" id="' + id + '">' + label + ' →</button>';
  }

  function gotoRecords(filter) {
    state.month = filter.month || 'all';
    state.category = filter.category || 'all';
    state.q = filter.q || '';
    const sel = $('#monthSelect');
    if (filter.month && sel) {
      const opt = Array.from(sel.options).find((o) => o.value === filter.month);
      if (!opt) sel.insertAdjacentHTML('beforeend', '<option value="' + filter.month + '">' + filter.month + '</option>');
      sel.value = filter.month;
    }
    $('#search').value = state.q;
    switchView('records');
    loadRecords(true);
  }

  /* ------------------------------------------------------------ 下钻：月度（调 dashboard 保口径一致） */
  async function drillMonth(month) {
    const slot = drillShell('monthly', month + ' 明细', '加载中…', '<div class="drill-empty">正在汇总该月数据…</div>');
    try {
      const d = await api('/api/dashboard?' + dashQs({ month }));
      const s = d.summary;
      const cats = d.categories.filter((c) => c.amount > 0).slice(0, 6);
      const merch = d.merchants.slice(0, 6);
      const sub = s.first_ts && s.last_ts ? s.first_ts.slice(0, 10) + ' — ' + s.last_ts.slice(0, 10) : '';
      const body =
        '<div class="drill-stats cols-4">' +
          stat('净支出', yuan(s.net_expense, 0), 'expense') +
          stat('毛支出', yuan(s.gross_expense, 0)) +
          stat('退款', yuan(s.refund, 2)) +
          stat('支出笔数', s.count + ' 笔') +
        '</div>' +
        '<div class="drill-cols">' +
          '<div class="drill-section"><h4>类目分布</h4>' + barsHtml(cats.map((c) => [c.category, c.amount]), null, 'var(--expense)') + '</div>' +
          '<div class="drill-section"><h4>TOP 商家</h4>' + barsHtml(merch.map((m) => [m.merchant, m.amount]), null, 'var(--brand)') + '</div>' +
        '</div>' +
        moreBtn('查看 ' + month + ' 全部明细', () => gotoRecords({ month }));
      drillShell('monthly', month + ' 明细',
        sub + ' · 净支出 ' + yuan(s.net_expense, 2) + ' · ' + s.count + ' 笔收支', body);
    } catch (err) {
      drillShell('monthly', month + ' 明细', '', '<div class="drill-empty">' + escapeHtml(err.message) + '</div>');
    }
    void slot;
  }

  /* ------------------------------------------------------------ 下钻：类目（全量明细聚合） */
  async function drillCategory(category) {
    await ensureAllRecords();
    const all = (state.allRecords || []).filter((r) => r.direction === 'expense' && r.category === category);
    const total = all.reduce((s, r) => s + r.amount, 0);
    const byMerchant = groupSum(all, (r) => r.merchant || r.counterparty || '未知商户');
    const byMonth = groupSum(all, (r) => (r.ts || '').slice(0, 7));
    const body =
      '<div class="drill-stats cols-3">' +
        stat('支出合计', yuan(total, 2), 'expense') +
        stat('笔数', all.length + ' 笔') +
        stat('笔均', yuan(all.length ? total / all.length : 0, 2)) +
      '</div>' +
      '<div class="drill-cols">' +
        '<div class="drill-section"><h4>主要商家</h4>' + barsHtml(topPairs(byMerchant, 6), total) + '</div>' +
        '<div class="drill-section"><h4>逐月分布</h4>' + barsHtml(topPairs(byMonth, 8), total, 'var(--income)') + '</div>' +
      '</div>' +
      '<div class="drill-section" style="margin-top:18px"><h4>最近交易</h4>' + rowsHtml(all, 8) + '</div>' +
      moreBtn('查看「' + category + '」全部明细', () => gotoRecords({ category }));
    drillShell('category', category,
      calibreLabel() + ' · ' + all.length + ' 笔', body);
  }

  /* ------------------------------------------------------------ 下钻：时段（全量明细聚合） */
  async function drillTime(weekday, hour) {
    await ensureAllRecords();
    const label = (weekday === null || weekday === undefined ? '全天' : WEEK[weekday]) +
      ' · ' + String(hour).padStart(2, '0') + ':00';
    const all = (state.allRecords || []).filter((r) => {
      if (r.direction !== 'expense') return false;
      const ts = r.ts || '';
      const h = Number(ts.slice(11, 13));
      if (hour !== null && hour !== undefined && h !== hour) return false;
      if (weekday !== null && weekday !== undefined) {
        const d = new Date(ts.replace(' ', 'T'));
        const w = (d.getDay() + 6) % 7;
        if (w !== weekday) return false;
      }
      return true;
    });
    const total = all.reduce((s, r) => s + r.amount, 0);
    const byCat = groupSum(all, (r) => r.category || '其他');
    const body =
      '<div class="drill-stats cols-3">' +
        stat('支出合计', yuan(total, 2), 'expense') +
        stat('笔数', all.length + ' 笔') +
        stat('笔均', yuan(all.length ? total / all.length : 0, 2)) +
      '</div>' +
      '<div class="drill-section"><h4>类目分布</h4>' + barsHtml(topPairs(byCat, 8), total, 'var(--expense)') + '</div>' +
      '<div class="drill-section" style="margin-top:18px"><h4>该时段交易</h4>' + rowsHtml(all, 12) + '</div>';
    drillShell('time', label, calibreLabel() + ' · ' + all.length + ' 笔', body);
  }

  /* ------------------------------------------------------------ 下钻：商家（全量明细聚合） */
  async function drillMerchant(merchant) {
    await ensureAllRecords();
    const all = (state.allRecords || []).filter((r) =>
      r.direction === 'expense' && (r.merchant || r.counterparty || '未知商户') === merchant);
    const total = all.reduce((s, r) => s + r.amount, 0);
    const byCat = groupSum(all, (r) => r.category || '其他');
    const byMonth = groupSum(all, (r) => (r.ts || '').slice(0, 7));
    const body =
      '<div class="drill-stats cols-3">' +
        stat('累计支出', yuan(total, 2), 'expense') +
        stat('交易笔数', all.length + ' 笔') +
        stat('笔均', yuan(all.length ? total / all.length : 0, 2)) +
      '</div>' +
      '<div class="drill-cols">' +
        '<div class="drill-section"><h4>消费类目</h4>' + barsHtml(topPairs(byCat, 8), total, 'var(--expense)') + '</div>' +
        '<div class="drill-section"><h4>逐月分布</h4>' + barsHtml(topPairs(byMonth, 8), total, 'var(--brand)') + '</div>' +
      '</div>' +
      '<div class="drill-section" style="margin-top:18px"><h4>最近交易</h4>' + rowsHtml(all, 10) + '</div>' +
      moreBtn('查看「' + merchant + '」全部明细', () => gotoRecords({ q: merchant }));
    drillShell('merchant', merchant, calibreLabel() + ' · ' + all.length + ' 笔', body);
  }

  function calibreLabel() {
    const parts = [];
    parts.push(state.platform === 'all' ? '全部来源' : PLATFORM_LABEL[state.platform]);
    if (state.month !== 'all') parts.push(state.month);
    parts.push(state.scope === 'consume' ? '消费口径' : '全部支出');
    return parts.join(' · ');
  }

  function groupSum(items, keyFn) {
    const map = new Map();
    items.forEach((r) => {
      const k = keyFn(r) || '未知';
      map.set(k, (map.get(k) || 0) + r.amount);
    });
    return map;
  }
  function topPairs(map, n) {
    return Array.from(map.entries()).sort((a, b) => b[1] - a[1]).slice(0, n);
  }

  /* ------------------------------------------------------------ 明细表 */
  function fillCatFilter(d) {
    const sel = $('#catFilter');
    if (!sel.dataset.filled) {
      sel.innerHTML = '<option value="all">全部类目</option>' +
        (d.categories || []).map((c) => '<option value="' + c.category + '">' + c.category + '</option>').join('');
      sel.dataset.filled = '1';
    }
    sel.value = state.category;
  }

  async function loadRecords(reset) {
    const box = $('#records');
    if (reset) state.page = 1;
    const params = new URLSearchParams({
      platform: state.platform, month: state.month, scope: state.scope,
      category: state.category, q: state.q, page: String(state.page), size: String(state.size),
    });
    let data;
    try { data = await api('/api/records?' + params.toString()); }
    catch (err) { toast(err.message); return; }
    if (reset) box.innerHTML = '';
    $('#recordTotal').textContent = data.total.toLocaleString() + ' 笔记录';
    if (!data.items.length && reset) {
      box.innerHTML = '<tr><td colspan="7" style="text-align:center;color:#94a3b8;padding:28px 0">没有符合条件的记录</td></tr>';
      $('#loadMore').hidden = true;
      return;
    }
    const html = data.items.map((r) => {
      const dir = r.direction;
      const sign = dir === 'income' ? '+' : dir === 'expense' ? '−' : '';
      const cls = dir === 'income' ? 'income' : dir === 'neutral' ? 'neutral' : 'expense';
      const cat = dir === 'neutral' ? '不计收支' : (r.category || '其他');
      const product = r.product ? r.product : '—';
      return '<tr class="tx-row"><td class="mono">' + escapeHtml(r.ts.slice(0, 16)) + '</td>' +
        '<td><span class="platform platform-' + r.platform + '">' + escapeHtml(PLATFORM_LABEL[r.platform] || r.platform) + '</span></td>' +
        '<td><div class="tx-name">' + escapeHtml(r.counterparty || product) + '</div><div class="tx-sub">' + escapeHtml(product) + '</div></td>' +
        '<td><span class="tx-category">' + escapeHtml(cat) + '</span></td>' +
        '<td>' + escapeHtml(r.method || '—') + '</td><td>' + escapeHtml(r.status || '—') + '</td>' +
        '<td class="align-right"><span class="tx-amount ' + cls + '">' + sign + '¥' + money(r.amount, 2) + '</span></td></tr>' +
        '<tr class="detail-row" style="display:none"><td colspan="7"><div class="detail-box">' +
        '<span><b>分类依据</b>' + escapeHtml(r.category_reason || '—') + '</span>' +
        '<span><b>交易单号</b>' + escapeHtml(r.order_no || '—') + '</span>' +
        '<span><b>商户单号</b>' + escapeHtml(r.merchant_no || '—') + '</span>' +
        (r.remark ? '<span><b>备注</b>' + escapeHtml(r.remark) + '</span>' : '') + '</div></td></tr>';
    }).join('');
    box.insertAdjacentHTML('beforeend', html);
    box.querySelectorAll('.tx-row').forEach((row) => {
      if (row.dataset.bound) return;
      row.dataset.bound = '1';
      row.addEventListener('click', () => {
        const detail = row.nextElementSibling;
        if (detail && detail.classList.contains('detail-row')) {
          detail.style.display = detail.style.display === 'none' ? '' : 'none';
        }
      });
    });
    const shown = box.querySelectorAll('.tx-row').length;
    $('#loadMore').hidden = shown >= data.total;
    $('#loadMore').textContent = '加载更多（已显示 ' + shown + ' / ' + data.total + '）';
  }

  /* ------------------------------------------------------------ 订阅识别 */
  let insightLoading = { subscriptions: false, anomalies: false };
  async function loadInsights(which) {
    if (insightLoading[which]) return;
    insightLoading[which] = true;
    try {
      if (which === 'subscriptions') {
        state.subs = await api('/api/subscriptions');
        renderSubView(state.subs);
        const mod = $('#modSub');
        if (mod) mod.textContent = state.subs.summary.count + ' 项 · 年化 ' +
          yuanWan(state.subs.summary.annual_total);
      } else {
        state.anomalies = await api('/api/anomalies');
        renderAnomalyView(state.anomalies);
        const mod = $('#modAnomaly');
        if (mod) mod.textContent = state.anomalies.summary.big_count + ' 笔偏高 · ' +
          state.anomalies.night.count + ' 笔夜间';
      }
    } catch (err) {
      toast(err.message, 'err');
      const box = which === 'subscriptions' ? $('#subTable') : $('#bigTable');
      if (box) box.innerHTML = '<div class="drill-empty">' + escapeHtml(err.message) + '</div>';
    } finally {
      insightLoading[which] = false;
    }
  }

  /* ------------------------------------------------------------ 消费人格 */
  async function loadPersona() {
    const card = $('#personaCard');
    const loading = $('#personaLoading');
    const body = $('#personaBody');
    if (!card) return;
    card.hidden = false;
    if (state.persona) { renderPersona(state.persona); return; }
    if (state.personaLoading) return;
    state.personaLoading = true;
    loading.hidden = false;
    body.hidden = true;
    try {
      state.persona = await api('/api/persona');
      renderPersona(state.persona);
    } catch (err) {
      loading.textContent = '消费画像暂时无法生成：' + err.message;
    } finally {
      state.personaLoading = false;
    }
  }

  function renderPersona(p) {
    const card = $('#personaCard');
    const loading = $('#personaLoading');
    const body = $('#personaBody');
    if (!card) return;
    card.hidden = false;
    loading.hidden = true;
    body.hidden = false;
    $('#personaName').textContent = p.name;
    $('#personaHeadline').textContent = p.headline;
    $('#personaNarrative').textContent = p.narrative;

    $('#personaTags').innerHTML = (p.tags || []).map((t) =>
      '<span class="persona-chip"><b>' + escapeHtml(t.label) + '</b><em>' + escapeHtml(t.kind) + ' · ' + escapeHtml(t.basis) + '</em></span>'
    ).join('');

    const facets = p.facets || [];
    $('#personaFacets').innerHTML = facets.length
      ? facets.map((f) =>
          '<div class="persona-facet"><span>' + escapeHtml(f.label) + '</span>' +
          '<span class="track"><span class="fill" style="width:' + Math.max(0, Math.min(100, f.value)) + '%"></span></span>' +
          '<b>' + f.value + '%</b></div>'
        ).join('')
      : '<div class="persona-note">暂无类目数据</div>';

    $('#personaEvidence').innerHTML = (p.evidence || []).map((e) =>
      '<li>' + escapeHtml(e) + '</li>'
    ).join('');
  }

  // 上次导入后数据变了，需要让订阅/异常/人格缓存失效；boot 时统一清空
  function invalidateInsights() { state.subs = null; state.anomalies = null; state.persona = null; state.shareData = null; }

  /* ============================================================ 分享卡片 */
  // 三套海报配色：青绿（品牌）/ 墨夜（沉稳）/ 暖阳（跳脱）
  const SHARE_THEMES = {
    jade: {
      name: '青绿',
      bg1: '#0f766e', bg2: '#0b4f4a', accent: '#fbbf24', accentDeep: '#b45309',
      ink: '#0f2a27', ink2: '#33514c', muted: '#5b6f6b', faint: '#93a8a4',
      page: '#f4f9f7', card: '#ffffff', line: '#dfeae7',
      chipBg: '#ccfbf1', chipInk: '#0f766e', deco: 'rgba(255,255,255,.10)',
      bars: ['#0f766e', '#14b8a6', '#f59e0b', '#0ea5e9', '#f97316', '#8b5cf6'],
    },
    night: {
      name: '墨夜',
      bg1: '#243447', bg2: '#0d1826', accent: '#fcd34d', accentDeep: '#f59e0b',
      ink: '#eef2f6', ink2: '#c3d0dc', muted: '#94a7ba', faint: '#64798f',
      page: '#0d1826', card: '#16263a', line: '#2b4056',
      chipBg: '#22374d', chipInk: '#fcd34d', deco: 'rgba(255,255,255,.08)',
      bars: ['#5eead4', '#fcd34d', '#38bdf8', '#f472b6', '#a78bfa', '#4ade80'],
    },
    sunrise: {
      name: '暖阳',
      bg1: '#ea580c', bg2: '#9a3412', accent: '#fde68a', accentDeep: '#b45309',
      ink: '#1c1917', ink2: '#57534e', muted: '#7c6f66', faint: '#a8a29e',
      page: '#fffaf5', card: '#ffffff', line: '#f1e4d8',
      chipBg: '#ffedd5', chipInk: '#c2410c', deco: 'rgba(255,255,255,.12)',
      bars: ['#ea580c', '#f59e0b', '#0d9488', '#2563eb', '#db2777', '#7c3aed'],
    },
  };

  function shareConfig() {
    const modules = {};
    $$('.mod-check input[data-mod]').forEach((el) => { modules[el.dataset.mod] = el.checked; });
    const activeTheme = $('.theme-opt.active');
    return {
      title: ($('#shareTitle').value || '').trim() || '我的消费画像',
      byline: ($('#shareByline').value || '').trim(),
      theme: activeTheme ? activeTheme.dataset.theme : 'jade',
      modules,
    };
  }

  async function ensureShareData(force) {
    if (state.shareData && !force) return state.shareData;
    state.shareData = await api('/api/share/data');
    return state.shareData;
  }

  // 圆角矩形路径
  function canvasRR(ctx, x, y, w, h, r) {
    r = Math.max(0, Math.min(r, w / 2, h / 2));
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  // 在给定宽度内换行绘制文本，返回结束时的 y
  function canvasWrap(ctx, text, x, y, maxW, lineH, maxLines) {
    const chars = Array.from(String(text == null ? '' : text));
    let line = '', used = 0;
    for (let i = 0; i < chars.length; i++) {
      const test = line + chars[i];
      if (ctx.measureText(test).width > maxW && line) {
        ctx.fillText(line, x, y + used * lineH);
        used++;
        line = chars[i];
        if (maxLines && used >= maxLines) return y + (used - 1) * lineH;
      } else {
        line = test;
      }
    }
    if (line && (!maxLines || used < maxLines)) {
      ctx.fillText(line, x, y + used * lineH);
      used++;
    }
    return y + Math.max(0, used - 1) * lineH;
  }

  function canvasLabel(ctx, text, x, y) {
    ctx.fillStyle = SHARE_C.faint;
    ctx.font = '500 20px -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif';
    ctx.fillText(text, x, y);
  }

  /* 绘制完整卡片，返回 offscreen canvas（含精确高度）。
     qrUrl 非空时在底部绘制二维码；同一函数供预览/导出/快照使用，保证所见即所得。 */
  // 估算换行行数（字宽逻辑与 canvasWrap 一致），用于预留卡片背景高度
  function measureLines(ctx, text, maxW, maxLines) {
    const chars = Array.from(String(text == null ? '' : text));
    let line = '', used = 0;
    for (let i = 0; i < chars.length; i++) {
      const test = line + chars[i];
      if (ctx.measureText(test).width > maxW && line) {
        used++; line = chars[i];
        if (maxLines && used >= maxLines) return used;
      } else {
        line = test;
      }
    }
    if (line) used++;
    return Math.max(1, used);
  }

  /* 绘制完整卡片，返回 offscreen canvas（含精确高度）。
     海报竖版：渐变 Hero + 巨型数字 + 人格徽章卡 + 精致条形 + 品牌落款。
     qrUrl 非空时底部绘制二维码；同一函数供预览/导出/快照使用，保证所见即所得。 */
  function drawShareCard(data, cfg, qrUrl) {
    const T = SHARE_THEMES[cfg.theme] || SHARE_THEMES.jade;
    const W = 750, PAD = 48, CW = W - PAD * 2;
    const tmp = document.createElement('canvas');
    tmp.width = W; tmp.height = 3400;
    const ctx = tmp.getContext('2d');
    const FONT = '-apple-system, "PingFang SC", "Microsoft YaHei", sans-serif';
    const ov = data.overview || {};
    const setFont = (size, weight) => { ctx.font = (weight || 400) + ' ' + size + 'px ' + FONT; };
    const fill = (c) => { ctx.fillStyle = c; };
    const sectionTitle = (text, x, yy) => {
      fill(T.accent); ctx.fillRect(x, yy - 16, 5, 20);
      fill(T.ink); setFont(22, 700); ctx.fillText(text, x + 18, yy);
    };

    // 页面底色
    fill(T.page); ctx.fillRect(0, 0, W, tmp.height);

    // ===== Hero 顶部渐变 =====
    const heroH = 344;
    const grad = ctx.createLinearGradient(0, 0, W, heroH);
    grad.addColorStop(0, T.bg1); grad.addColorStop(1, T.bg2);
    fill(grad); ctx.fillRect(0, 0, W, heroH);

    // 装饰几何：右上同心圆弧 + 底部短线
    ctx.save();
    ctx.strokeStyle = T.deco; ctx.lineWidth = 2;
    for (let r = 54; r <= 310; r += 38) { ctx.beginPath(); ctx.arc(W - 26, -16, r, 0, Math.PI * 2); ctx.stroke(); }
    ctx.fillStyle = T.deco; ctx.fillRect(PAD, heroH - 16, 52, 6);
    ctx.restore();

    fill('rgba(255,255,255,.80)'); setFont(17, 600);
    ctx.fillText('BILL INSIGHT   ·   消费画像', PAD, 56);
    fill('#ffffff'); setFont(38, 700);
    const titleLines = measureLines(ctx, cfg.title, CW, 2);
    canvasWrap(ctx, cfg.title, PAD, 110, CW, 46, 2);
    let below = 110 + (titleLines - 1) * 46 + 32;
    if (cfg.byline) {
      fill('rgba(255,255,255,.84)'); setFont(18, 400);
      ctx.fillText(cfg.byline, PAD, below);
    }
    fill('rgba(255,255,255,.72)'); setFont(17, 500);
    ctx.fillText('本期净支出 · 消费口径', PAD, 250);
    const amount = '¥' + money(ov.net, 0);
    let amtSize = 74; setFont(amtSize, 700);
    while (ctx.measureText(amount).width > CW - 8 && amtSize > 44) { amtSize -= 2; setFont(amtSize, 700); }
    fill('#ffffff'); ctx.fillText(amount, PAD - 2, 322);
    // 月份胶囊
    const cap = (ov.months || 0) + ' 个月';
    setFont(16, 600);
    const capW = ctx.measureText(cap).width + 28;
    canvasRR(ctx, W - PAD - capW, 286, capW, 34, 17); fill('rgba(255,255,255,.18)'); ctx.fill();
    fill('#ffffff'); ctx.fillText(cap, W - PAD - capW + 14, 309);

    let y = heroH + 40;

    // ===== 消费人格徽章卡 =====
    if (cfg.modules.persona && data.persona) {
      const p = data.persona;
      setFont(19, 400);
      const narrLines = measureLines(ctx, p.narrative || '', CW - 56, 4);
      const tagLabels = (p.tags || []).slice(0, 3).map((t) => t.label + ' · ' + t.kind);
      setFont(17, 500);
      let ttx = PAD + 28, tagRows = 1;
      tagLabels.forEach((l) => {
        const w = ctx.measureText(l).width + 26;
        if (ttx + w > W - PAD - 28) { ttx = PAD + 28; tagRows++; }
        ttx += w + 10;
      });
      const cardTop = y;
      const cardH = 34 + 24 + 16 + 46 + 8 + (p.headline ? 28 : 0) + 14 + narrLines * 32 + 16 + tagRows * 40 + 24;
      canvasRR(ctx, PAD, cardTop, CW, cardH, 20); fill(T.card); ctx.fill();
      ctx.strokeStyle = T.line; ctx.lineWidth = 1; ctx.stroke();
      ctx.save(); canvasRR(ctx, PAD, cardTop, 6, cardH, 3); fill(T.accent); ctx.fill(); ctx.restore();
      let cy = cardTop + 38;
      fill(T.faint); setFont(16, 600); ctx.fillText('CONSUMPTION PERSONA  /  消费人格', PAD + 28, cy); cy += 34;
      fill(T.ink); setFont(40, 700); ctx.fillText(p.name || '', PAD + 28, cy + 6); cy += 54;
      if (p.headline) { fill(T.ink2); setFont(19, 500); ctx.fillText(p.headline, PAD + 28, cy); cy += 34; }
      cy += 6;
      fill(T.muted); setFont(19, 400); cy = canvasWrap(ctx, p.narrative, PAD + 28, cy, CW - 56, 32, 4) + 32;
      cy += 14;
      setFont(17, 500); ttx = PAD + 28;
      tagLabels.forEach((l) => {
        const w = ctx.measureText(l).width + 26;
        if (ttx + w > W - PAD - 28) { ttx = PAD + 28; cy += 40; }
        canvasRR(ctx, ttx, cy, w, 32, 16); fill(T.chipBg); ctx.fill();
        fill(T.chipInk); ctx.fillText(l, ttx + 13, cy + 22);
        ttx += w + 10;
      });
      y = cardTop + cardH + 42;
    }

    // ===== 消费构成 =====
    if (cfg.modules.categories && data.categories && data.categories.length) {
      sectionTitle('消费构成', PAD, y); y += 42;
      const cats = data.categories.slice(0, 5);
      cats.forEach((c, i) => {
        fill(T.ink2); setFont(19, 500); ctx.fillText(c.label, PAD, y + 18);
        const barW = CW - 150, bx = PAD + 140;
        canvasRR(ctx, bx, y + 2, barW, 16, 8); fill(T.line); ctx.fill();
        const w = Math.max(10, barW * (c.ratio || 0) / 100);
        const bg = ctx.createLinearGradient(bx, 0, bx + w, 0);
        bg.addColorStop(0, T.bars[i % T.bars.length]); bg.addColorStop(1, T.accent);
        canvasRR(ctx, bx, y + 2, w, 16, 8); fill(bg); ctx.fill();
        fill(T.ink); setFont(18, 700); ctx.fillText(Math.round(c.ratio) + '%', W - PAD - 46, y + 18);
        y += 44;
      });
      y += 28;
    }

    // ===== 最大开支 =====
    if (cfg.modules.biggest && data.biggest) {
      const cardTop = y;
      canvasRR(ctx, PAD, cardTop, CW, 118, 18); fill(T.card); ctx.fill();
      ctx.strokeStyle = T.line; ctx.lineWidth = 1; ctx.stroke();
      fill(T.faint); setFont(16, 600); ctx.fillText('最大单笔开支', PAD + 24, cardTop + 36);
      fill(T.accentDeep); setFont(38, 700); ctx.fillText('¥' + money(data.biggest.amount, 0), PAD + 24, cardTop + 86);
      const ctLabel = '类目 · ' + (data.biggest.category || '其他');
      setFont(17, 400); fill(T.muted);
      ctx.fillText(ctLabel, W - PAD - 24 - ctx.measureText(ctLabel).width, cardTop + 84);
      y = cardTop + 118 + 38;
    }

    // ===== 月度趋势 =====
    if (cfg.modules.monthly && data.months && data.months.length) {
      sectionTitle('月度趋势', PAD, y); y += 42;
      const months = data.months.slice(-12);
      const maxV = Math.max.apply(null, months.map((mm) => mm.value)) || 1;
      const chartH = 128, gap = 8;
      const bw = Math.max(8, (CW - gap * (months.length - 1)) / months.length);
      months.forEach((mm, i) => {
        const bh = Math.max(4, chartH * mm.value / maxV);
        const bx = PAD + i * (bw + gap), by = y + chartH - bh;
        canvasRR(ctx, bx, by, bw, bh, Math.min(6, bw / 2));
        fill(i === months.length - 1 ? T.accent : T.bars[i % T.bars.length]);
        ctx.globalAlpha = i === months.length - 1 ? 1 : 0.75; ctx.fill(); ctx.globalAlpha = 1;
      });
      y += chartH + 8;
      fill(T.faint); setFont(15, 400);
      ctx.fillText(months[0].label, PAD, y + 16);
      const ll = months[months.length - 1].label;
      ctx.fillText(ll, W - PAD - ctx.measureText(ll).width, y + 16);
      y += 46;
    }

    // ===== 商家 TOP（敏感）=====
    if (cfg.modules.merchants && data.merchants && data.merchants.length) {
      sectionTitle('商家 TOP', PAD, y); y += 42;
      data.merchants.slice(0, 5).forEach((mc, i) => {
        fill(i === 0 ? T.accentDeep : T.faint); setFont(19, 700);
        ctx.fillText(String(i + 1).padStart(2, '0'), PAD, y + 18);
        fill(T.ink2); setFont(18, 500);
        const nm = mc.label.length > 12 ? mc.label.slice(0, 12) + '…' : mc.label;
        ctx.fillText(nm, PAD + 52, y + 18);
        fill(T.ink); setFont(18, 700);
        const amt = '¥' + money(mc.value, 0);
        ctx.fillText(amt, W - PAD - ctx.measureText(amt).width, y + 18);
        y += 40;
      });
      y += 26;
    }

    // ===== 底部落款 =====
    y += 16;
    ctx.strokeStyle = T.line; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(PAD, y); ctx.lineTo(W - PAD, y); ctx.stroke();
    y += 32;
    // 菱形 logo
    ctx.save(); ctx.translate(PAD + 9, y - 6);
    fill(T.accent); ctx.beginPath();
    ctx.moveTo(0, -10); ctx.lineTo(10, 0); ctx.lineTo(0, 10); ctx.lineTo(-10, 0); ctx.closePath(); ctx.fill();
    ctx.restore();
    fill(T.ink); setFont(17, 700); ctx.fillText('账单显微镜', PAD + 30, y);
    const brandW = ctx.measureText('账单显微镜').width;
    fill(T.faint); setFont(13, 400); ctx.fillText('BILL INSIGHT', PAD + 30 + brandW + 14, y);
    const disclaimer = data.disclaimer || '数据仅存本机 · 脱敏快照，不含账单明细';
    fill(T.muted); setFont(15, 400);
    y = canvasWrap(ctx, disclaimer, PAD, y + 34, CW, 24, 2) + 24;
    y += 18;
    if (qrUrl && typeof window.qrcode === 'function') {
      const qrSize = 104;
      const qr = window.qrcode(0, 'M'); qr.addData(qrUrl); qr.make();
      const cnt = qr.getModuleCount(), cell = qrSize / cnt;
      const qx = W - PAD - qrSize, qy = y;
      canvasRR(ctx, qx - 8, qy - 8, qrSize + 16, qrSize + 16, 10); fill('#ffffff'); ctx.fill();
      for (let r = 0; r < cnt; r++) for (let c = 0; c < cnt; c++) {
        if (qr.isDark(r, c)) { fill(T.ink); ctx.fillRect(qx + c * cell, qy + r * cell, Math.ceil(cell), Math.ceil(cell)); }
      }
      fill(T.faint); setFont(14, 400); ctx.fillText('扫码查看快照', qx, qy + qrSize + 22);
      y += qrSize + 34;
    } else {
      y += 24;
    }
    y += 28;

    const finalH = Math.ceil(y);
    const out = document.createElement('canvas');
    out.width = W; out.height = finalH;
    out.getContext('2d').drawImage(tmp, 0, 0, W, finalH, 0, 0, W, finalH);
    return out;
  }


  function showCardOnCanvas(canvas) {
    const el = $('#shareCanvas');
    el.width = canvas.width;
    el.height = canvas.height;
    const ctx = el.getContext('2d');
    ctx.clearRect(0, 0, el.width, el.height);
    ctx.drawImage(canvas, 0, 0);
  }

  function currentCardCanvas() {
    const cfg = shareConfig();
    return drawShareCard(state.shareData, cfg, null);
  }

  async function openShareModal() {
    if (!state.shareData) {
      const btn = $('#btnShare');
      btn.disabled = true;
      try { await ensureShareData(true); }
      catch (err) { toast(err.message); return; }
      finally { btn.disabled = false; }
    }
    $('#shareLinkBox').hidden = true;
    state.shareUrl = null;
    $('#shareModal').hidden = false;
    // 用最新脱敏数据刷新预览
    refreshSharePreview();
  }

  function refreshSharePreview() {
    $('#shareLoading').hidden = false;
    setTimeout(() => {
      try {
        // 预览里若有链接则带二维码，保持所见即所得
        const cfg = shareConfig();
        const card = drawShareCard(state.shareData, cfg, state.shareUrl);
        showCardOnCanvas(card);
      } catch (err) {
        toast('卡片预览失败：' + err.message);
      } finally {
        $('#shareLoading').hidden = true;
      }
    }, 20);
  }

  function downloadCanvas(canvas, filename) {
    try {
      const url = canvas.toDataURL('image/png');
      const a = document.createElement('a');
      a.href = url;
      a.download = filename || '消费分享卡.png';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      return url;
    } catch (err) {
      toast('保存失败：' + err.message);
      return null;
    }
  }

  async function makeShareLink() {
    const box = $('#shareLinkBox');
    const btn = $('#shareMakeLink');
    btn.disabled = true;
    $('#shareTip').textContent = '正在生成脱敏快照页…';
    try {
      // 先生成不带二维码的卡片图，提交给后端存为快照页
      const card = currentCardCanvas();
      const image = card.toDataURL('image/png');
      const cfg = shareConfig();
      const res = await api('/api/share/snapshot', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          image,
          title: cfg.title,
          byline: cfg.byline,
          disclaimer: (state.shareData && state.shareData.disclaimer) || '',
        }),
      });
      const url = window.location.origin + res.path;
      state.shareUrl = url;
      $('#shareUrl').value = url;
      box.hidden = false;
      // 用带二维码的卡片重绘预览
      refreshSharePreview();
      $('#shareTip').textContent = '已生成脱敏快照：链接中不含任何账单明细或用户数据。';
    } catch (err) {
      $('#shareTip').textContent = '生成失败：' + err.message;
      toast(err.message);
    } finally {
      btn.disabled = false;
    }
  }

  function bindShareEvents() {
    $('#btnShare').addEventListener('click', openShareModal);
    $('#shareClose').addEventListener('click', () => { $('#shareModal').hidden = true; });
    $('#shareModal').addEventListener('click', (e) => { if (e.target.id === 'shareModal') $('#shareModal').hidden = true; });
    // 配置项变化时刷新预览
    $$('.mod-check input[data-mod]').forEach((el) => el.addEventListener('change', refreshSharePreview));
    $('#shareTitle').addEventListener('input', refreshSharePreview);
    $('#shareByline').addEventListener('input', refreshSharePreview);
    $$('.theme-opt').forEach((btn) => btn.addEventListener('click', () => {
      $$('.theme-opt').forEach((b) => b.classList.toggle('active', b === btn));
      refreshSharePreview();
    }));

    $('#shareSaveLocal').addEventListener('click', () => {
      const cfg = shareConfig();
      downloadCanvas(currentCardCanvas(), (cfg.title || '消费分享卡') + '.png');
      toast('卡片已保存到本地', 'ok');
    });

    $('#shareViewImage').addEventListener('click', () => {
      const card = currentCardCanvas();
      $('#shareBigImage').src = card.toDataURL('image/png');
      $('#imageModal').hidden = false;
    });
    $('#imageClose').addEventListener('click', () => { $('#imageModal').hidden = true; });
    $('#imageModal').addEventListener('click', (e) => { if (e.target.id === 'imageModal') $('#imageModal').hidden = true; });
    $('#imageDownload').addEventListener('click', () => {
      const cfg = shareConfig();
      downloadCanvas(currentCardCanvas(), (cfg.title || '消费分享卡') + '.png');
    });

    $('#shareMakeLink').addEventListener('click', makeShareLink);
    $('#shareCopyLink').addEventListener('click', async () => {
      const url = $('#shareUrl').value;
      try {
        await navigator.clipboard.writeText(url);
        toast('链接已复制', 'ok');
      } catch (e) {
        $('#shareUrl').select();
        document.execCommand && document.execCommand('copy');
        toast('链接已选中，请按 Ctrl+C 复制');
      }
    });
  }

  function subKpi(label, value, sub, cls) {
    return '<article class="kpi"><div class="kpi-head"><span>' + label + '</span></div>' +
      '<div class="kpi-value ' + (cls || '') + '">' + value + '</div>' +
      '<div class="kpi-foot"><span>' + sub + '</span></div></article>';
  }

  function renderSubView(data) {
    if (!data) {
      $('#subKpis').innerHTML = '';
      $('#subTable').innerHTML = '<div class="drill-empty">正在识别固定支出…</div>';
      $('#subCount').textContent = '';
      return;
    }
    const s = data.summary;
    $('#subKpis').innerHTML =
      subKpi('固定支出项', String(s.count), '连续多月重复扣款', 'expense') +
      subKpi('月均合计', yuan(s.monthly_total, 0), '约占月均净支出 ' + (s.ratio * 100).toFixed(1) + '%') +
      subKpi('年化成本', yuan(s.annual_total, 0), '按月均 ×12 估算');
    $('#subNote').textContent = s.count + ' 项 · 年化 ' + yuanWan(s.annual_total);
    $('#subCount').textContent = '共 ' + s.count + ' 项';

    if (!data.items.length) {
      $('#subTable').innerHTML = '<div class="drill-empty">未识别出固定支出。导入连续多个月的账单后再来看。</div>';
    } else {
      $('#subTable').innerHTML = '<table class="tx-table"><thead><tr>' +
        '<th>商户 / 项目</th><th>月均</th><th>年化</th><th>出现月份</th><th>金额波动</th><th>置信</th>' +
        '</tr></thead><tbody>' + data.items.map((it) =>
          '<tr class="tx-row sub-row" data-q="' + escapeHtml(it.merchant) + '">' +
          '<td><div class="tx-name">' + escapeHtml(it.merchant) + '</div>' +
          '<div class="tx-sub">' + it.tx_count + ' 笔 · 月均 ' + it.avg_per_month + ' 笔</div></td>' +
          '<td class="align-right">' + yuan(it.monthly, 2) + '</td>' +
          '<td class="align-right">' + yuan(it.annual, 0) + '</td>' +
          '<td>' + it.month_count + ' 个月<span class="sub-months">' + escapeHtml(it.months.slice(0, 3).join('、')) +
          (it.months.length > 3 ? '…' : '') + '</span></td>' +
          '<td>CV ' + it.cv.toFixed(3) + '</td>' +
          '<td><span class="tag-confidence ' + (it.confidence === '高度确定' ? 'high' : 'maybe') + '">' + it.confidence + '</span></td>' +
          '</tr>'
        ).join('') + '</tbody></table>';
      $('#subTable').querySelectorAll('.sub-row').forEach((row) => {
        row.addEventListener('click', () => gotoRecords({ q: row.dataset.q }));
      });
    }

    const hf = data.high_freq || [];
    if (hf.length) {
      $('#subHighPanel').hidden = false;
      $('#subHighTable').innerHTML = '<table class="tx-table"><thead><tr>' +
        '<th>商户</th><th>月均笔数</th><th>月均金额</th><th>金额波动</th></tr></thead><tbody>' +
        hf.map((it) => '<tr><td>' + escapeHtml(it.merchant) + '</td><td>' + it.avg_per_month +
          ' 笔</td><td class="align-right">' + yuan(it.monthly, 2) +
          '</td><td>CV ' + it.cv.toFixed(3) + '</td></tr>').join('') + '</tbody></table>';
    } else {
      $('#subHighPanel').hidden = true;
    }
  }

  function yuanWan(v) {
    const n = Number(v || 0);
    return n >= 10000 ? '¥' + (n / 10000).toFixed(2) + '万' : yuan(n, 0);
  }

  /* ------------------------------------------------------------ 消费观察 */
  function renderAnomalyView(data) {
    if (!data) {
      $('#anomalyKpis').innerHTML = '';
      $('#bigTable').innerHTML = '<div class="drill-empty">正在分析交易…</div>';
      return;
    }
    const s = data.summary, n = data.night;
    $('#anomalyKpis').innerHTML =
      subKpi('异常大额', s.big_count + ' 笔', '金额相对自身历史偏高', 'expense') +
      subKpi('涉及金额', yuan(s.big_amount, 0), '占支出 ' + (s.big_ratio * 100).toFixed(1) + '%') +
      subKpi('夜间交易', n.count + ' 笔', '23:00–05:00 · 占 ' + (n.ratio * 100).toFixed(1) + '%');
    $('#anomalyNote').textContent = s.big_count + ' 笔偏高 · ' + n.count + ' 笔夜间';
    $('#bigCount').textContent = s.big_count + ' 笔 / 共 ' + s.total_count + ' 笔支出';

    if (!data.big.length) {
      $('#bigTable').innerHTML = '<div class="drill-empty">样本账单金额分布规整，未发现明显偏高的单笔。真实账单若出现「平时几十、突然几百」的消费会在此列出。</div>';
    } else {
      $('#bigTable').innerHTML = '<table class="tx-table"><thead><tr>' +
        '<th>时间</th><th>商户</th><th>类目</th><th>金额</th><th>类目前5%门槛</th><th>相对常态</th>' +
        '</tr></thead><tbody>' + data.big.map((b) =>
          '<tr class="tx-row big-row" data-ts="' + escapeHtml(b.ts) + '" data-q="' + escapeHtml(b.merchant) + '">' +
          '<td class="mono">' + escapeHtml(b.ts.slice(0, 16)) + '</td>' +
          '<td>' + escapeHtml(b.merchant) + '</td>' +
          '<td><span class="tx-category">' + escapeHtml(b.category) + '</span></td>' +
          '<td class="align-right expense">' + yuan(b.amount, 2) + '</td>' +
          '<td class="align-right">' + yuan(b.p95, 2) + '</td>' +
          '<td class="align-right">' + b.multiple + ' 倍</td></tr>'
        ).join('') + '</tbody></table>';
      $('#bigTable').querySelectorAll('.big-row').forEach((row) => {
        row.addEventListener('click', () => gotoRecords({ q: row.dataset.q }));
      });
    }

    if (!n.count) {
      $('#nightBox').innerHTML = '<div class="drill-empty">当前账单没有 23:00–05:00 的支出记录。</div>';
    } else {
      $('#nightBox').innerHTML = '<div class="night-stats">' +
        '<div class="night-stat"><span>夜间笔数</span><b>' + n.count + ' 笔</b></div>' +
        '<div class="night-stat"><span>夜间金额</span><b class="expense">' + yuan(n.amount, 2) + '</b></div>' +
        '<div class="night-stat"><span>占支出</span><b>' + (n.ratio * 100).toFixed(1) + '%</b></div>' +
        '<div class="night-stat"><span>其中偏高</span><b>' + n.big_count + ' 笔</b></div>' +
        '</div>';
    }
  }

  /* ------------------------------------------------------------ 数据管理 */
  function renderCoverage(coverage) { state.coverage = coverage; renderCoverageFromState(); }
  function renderCoverageFromState() {
    const cov = state.coverage;
    const list = $('#coverageList');
    const note = $('#coverageNote');
    if (!cov) {
      api('/api/coverage').then((c) => { state.coverage = c; renderCoverageFromState(); }).catch(() => {});
      return;
    }
    const batches = cov.batches || [];
    note.textContent = cov.count ? (cov.count + ' 笔 · ' + (cov.first || '').slice(0, 10) + ' 至 ' + (cov.last || '').slice(0, 10)) : '';
    list.innerHTML = batches.length
      ? batches.map((b) => {
          const plat = PLATFORM_LABEL[b.platform] || b.platform || '账单';
          const meta = '解析 ' + (b.total || 0) + ' 笔 · 新增 ' + (b.inserted || 0) + (b.duplicated ? ' · 去重 ' + b.duplicated : '');
          return '<div class="cov-item"><span class="cov-name">' + escapeHtml(b.filename) +
            ' <span class="platform platform-' + b.platform + '">' + escapeHtml(plat) + '</span></span>' +
            '<span class="cov-meta">' + meta + ' · ' + escapeHtml((b.created_at || '').slice(0, 16)) + '</span></div>';
        }).join('')
      : '<div class="drill-empty">尚无导入批次</div>';
  }

  /* ------------------------------------------------------------ resize */
  let resizeTimer = null;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => resizeCharts(), 160);
  });

  /* ------------------------------------------------------------ 启动 */
  function initAuth() {
    $('#authForm').addEventListener('submit', submitAuth);
    $$('.auth-tab').forEach((t) =>
      t.addEventListener('click', () => setAuthMode(t.dataset.authMode))
    );
    $('#btnLogout').addEventListener('click', doLogout);
    bindShareEvents();
  }

  async function start() {
    initAuth();
    loadToken();
    if (!state.token) { showAuth(true); return; }
    // 有 token 先校验身份，有效才进主界面
    try {
      const user = await api('/api/auth/me');
      applyUserInfo(user);
      showAuth(false);
      await boot();
    } catch (e) {
      // api 内已处理 401 跳登录页
    }
  }

  start();
})();
