/* analytics.js — 聚合统计层（对应 core/analytics.py，761 行）
 * 所有口径在这里对"记录数组"一次算清，纯函数、无副作用、零依赖。
 * 关键口径：
 *  1. 支出 = direction=expense 的金额合计（毛额）
 *  2. 退款：支付宝 refunded_amount 列 + 微信独立退款流水行，两套机制用 merchant_no 闸门防重复
 *  3. 净支出 = 毛支出 - 退款（主口径）
 *  4. 不计收支（还款/理财申赎/内部转账）永远不进消费统计，只作资金流转
 */
(function (root) {
  'use strict';
  var BI = root.BI = root.BI || {};

  var WEEKDAY_LABEL = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
  var NON_CONSUME = ['人情往来', '金融保险'];

  function round(v, n) { var p = Math.pow(10, n == null ? 2 : n); return Math.round((v + Number.EPSILON) * p) / p; }
  function sum(arr, fn) { var s = 0; for (var i = 0; i < arr.length; i++) s += fn ? fn(arr[i]) : arr[i]; return s; }
  function groupBy(arr, fn) {
    var m = {};
    arr.forEach(function (x) { var k = fn(x); (m[k] = m[k] || []).push(x); });
    return m;
  }

  // -------- 筛选（对齐 _where）
  // scope=consume 只约束支出：收入/退款/资金流转不被类目口径过滤
  function filterRecords(all, opts) {
    opts = opts || {};
    var platform = opts.platform || 'all', month = opts.month || 'all', scope = opts.scope || 'consume';
    return all.filter(function (r) {
      if (platform === 'wechat' || platform === 'alipay') {
        if (r.platform !== platform) return false;
      }
      if (month && month !== 'all' && r.month !== month) return false;
      if (scope === 'consume' && r.direction === 'expense' && NON_CONSUME.indexOf(r.category) >= 0) return false;
      return true;
    });
  }

  // 退款金额（对齐 REFUND_EXPR）：
  //  支出行的 refunded_amount + 独立退款流水行（若同商户单号已有带退款列的支出行，则不重复计）
  function refundOf(rows) {
    var colPart = sum(rows.filter(function (r) { return r.direction === 'expense'; }), function (r) { return r.refunded_amount || 0; });
    var gate = {};
    rows.forEach(function (r) {
      if (r.direction === 'expense' && (r.refunded_amount || 0) > 0 && r.merchant_no) gate[r.merchant_no] = true;
    });
    var rowPart = sum(rows.filter(function (r) {
      return r.is_refund && !(r.merchant_no && gate[r.merchant_no]);
    }), function (r) { return r.amount || 0; });
    return colPart + rowPart;
  }

  function fmt(v) {
    v = Number(v || 0);
    if (v >= 10000) return (v / 10000).toFixed(1) + '万';
    if (v >= 1000) return Math.round(v).toLocaleString('en-US');
    return String(Math.round(v));
  }
  function hourBucket(h) {
    var buckets = [[0, 5, '凌晨 0-6 点'], [6, 8, '早晨 6-9 点'], [9, 11, '上午 9-12 点'],
      [12, 13, '午间 12-14 点'], [14, 17, '下午 14-18 点'], [18, 21, '傍晚 18-22 点'], [22, 23, '深夜 22-24 点']];
    for (var i = 0; i < buckets.length; i++) if (h >= buckets[i][0] && h <= buckets[i][1]) return buckets[i][2];
    return h + ' 点';
  }

  // -------- dashboard（对齐 _dashboard）
  function dashboard(all, platform, month, scope) {
    platform = platform || 'all'; month = month || 'all'; scope = scope || 'consume';
    var rows = filterRecords(all, { platform: platform, month: month, scope: scope });
    var gross = round(sum(rows.filter(function (r) { return r.direction === 'expense'; }), function (r) { return r.amount; }));
    var refund = round(refundOf(rows));
    var income = round(sum(rows.filter(function (r) { return r.direction === 'income' && !r.is_refund; }), function (r) { return r.amount; }));
    var neutral = round(sum(rows.filter(function (r) { return r.direction === 'neutral'; }), function (r) { return r.amount; }));
    var net = round(gross - refund);
    var cnt = rows.filter(function (r) { return r.direction === 'expense' || r.direction === 'income'; }).length;
    var ts = rows.map(function (r) { return r.ts; }).sort();
    var days = 1;
    if (ts.length) {
      var d1 = new Date(ts[0].replace(' ', 'T')), d2 = new Date(ts[ts.length - 1].replace(' ', 'T'));
      // Python timedelta.days 是向下取整（floor），非 round
      days = Math.max(Math.floor((d2 - d1) / 86400000) + 1, 1);
    }

    // 月度趋势
    var byMonth = groupBy(rows, function (r) { return r.month; });
    var months = Object.keys(byMonth).sort().map(function (m) {
      var rs = byMonth[m];
      var g = round(sum(rs.filter(function (r) { return r.direction === 'expense'; }), function (r) { return r.amount; }));
      var rf = round(refundOf(rs));
      return {
        month: m, expense: round(g - rf), gross: g, refund: rf,
        income: round(sum(rs.filter(function (r) { return r.direction === 'income' && !r.is_refund; }), function (r) { return r.amount; })),
        count: rs.filter(function (r) { return r.direction === 'expense'; }).length
      };
    });

    // 类目
    var expRows = rows.filter(function (r) { return r.direction === 'expense'; });
    var byCat = groupBy(expRows, function (r) { return r.category || '其他'; });
    var catTotal = sum(Object.keys(byCat).map(function (c) { return sum(byCat[c], function (r) { return r.amount; }); })) || 1;
    var categories = Object.keys(byCat).map(function (c) {
      var amt = sum(byCat[c], function (r) { return r.amount; });
      return { category: c, amount: round(amt), count: byCat[c].length, ratio: round(amt / catTotal, 4) };
    }).sort(function (a, b) { return b.amount - a.amount; });

    // 时段 / 星期 / 热力图
    var hours = new Array(24).fill(0), hourCnt = new Array(24).fill(0);
    var weekdays = new Array(7).fill(0);
    var heat = Array.from({ length: 7 }, function () { return new Array(24).fill(0); });
    var heatCnt = Array.from({ length: 7 }, function () { return new Array(24).fill(0); });
    expRows.forEach(function (r) {
      var h = r.hour, w = r.weekday - 1;
      hours[h] += r.amount; hourCnt[h]++;
      weekdays[w] += r.amount; heat[w][h] += r.amount; heatCnt[w][h]++;
    });

    // 商家 Top
    var byMerchant = groupBy(expRows.filter(function (r) { return r.amount > 0; }), function (r) { return r.merchant; });
    var merchants = Object.keys(byMerchant).map(function (m) {
      var rs = byMerchant[m];
      return { merchant: rs[0].merchant || rs[0].counterparty || '未知商户', amount: round(sum(rs, function (r) { return r.amount; })), count: rs.length };
    }).sort(function (a, b) { return b.amount - a.amount; }).slice(0, 10);

    // 平台分布
    var byPlat = groupBy(expRows, function (r) { return r.platform; });
    var platforms = Object.keys(byPlat).map(function (p) {
      return { platform: p, amount: round(sum(byPlat[p], function (r) { return r.amount; })), count: byPlat[p].length };
    });

    // 日粒度
    var byDay = groupBy(expRows, function (r) { return r.ts.slice(0, 10); });
    var daily = Object.keys(byDay).sort().map(function (d) {
      return { date: d, amount: round(sum(byDay[d], function (r) { return r.amount; })) };
    });

    // 单笔 Top
    var topTx = expRows.slice().sort(function (a, b) { return b.amount - a.amount; }).slice(0, 5).map(function (r) {
      return { ts: r.ts, counterparty: r.counterparty, product: r.product, category: r.category, amount: round(r.amount), platform: r.platform };
    });

    // 可选月份（不受筛选影响）
    var avByMonth = groupBy(all, function (r) { return r.month; });
    var avMonths = Object.keys(avByMonth).sort().map(function (m) {
      var rs = avByMonth[m].filter(function (r) { return r.direction === 'expense'; });
      return { month: m, gross: round(sum(rs, function (r) { return r.amount; })), count: rs.length };
    });

    var insights = _insights(months, categories, hours, weekdays, net, cnt, topTx);
    return {
      calibre: { scope: scope, platform: platform, month: month, gross: gross, refund: refund, income: income, neutral: neutral, net: net },
      summary: {
        net_expense: net, gross_expense: gross, refund: refund, income: income, neutral: neutral,
        balance: round(income - net), count: cnt, days: days,
        avg_day: round(net / days), avg_tx: cnt ? round(net / cnt) : 0,
        first_ts: ts[0] || null, last_ts: ts[ts.length - 1] || null
      },
      months: months, available_months: avMonths, categories: categories,
      hours: hours.map(function (x) { return round(x); }), hour_counts: hourCnt,
      weekdays: weekdays.map(function (x) { return round(x); }), weekday_labels: WEEKDAY_LABEL,
      heatmap: heat.map(function (row) { return row.map(function (x) { return round(x); }); }), heatmap_counts: heatCnt,
      merchants: merchants, platforms: platforms, daily: daily, top_transactions: topTx, insights: insights
    };
  }

  function _insights(months, categories, hours, weekdays, net, cnt, topTx) {
    var out = [];
    if (categories.length) {
      var top = categories[0];
      out.push({ icon: 'chart', title: '最大支出类目', value: top.category, desc: '¥' + fmt(top.amount) + ' · 占 ' + (top.ratio * 100).toFixed(1) + '%' });
    }
    if (hours.some(function (x) { return x > 0; })) {
      var peak = hours.indexOf(Math.max.apply(null, hours));
      out.push({ icon: 'clock', title: '最烧钱时段', value: hourBucket(peak), desc: '累计 ¥' + fmt(hours[peak]) });
    }
    if (weekdays.some(function (x) { return x > 0; })) {
      var w = weekdays.indexOf(Math.max.apply(null, weekdays));
      out.push({ icon: 'calendar', title: '最费钱的星期', value: WEEKDAY_LABEL[w], desc: '合计 ¥' + fmt(weekdays[w]) });
    }
    if (months.length >= 2) {
      var cur = months[months.length - 1], prev = months[months.length - 2];
      if (prev.expense) {
        var chg = (cur.expense - prev.expense) / prev.expense * 100;
        out.push({ icon: 'trend', title: cur.month + ' 环比', value: (chg >= 0 ? '+' : '') + chg.toFixed(1) + '%', desc: prev.month + ' ¥' + fmt(prev.expense) + ' → ¥' + fmt(cur.expense), up: chg > 0 });
      }
    }
    if (topTx.length) {
      var t = topTx[0];
      out.push({ icon: 'flame', title: '单笔最高', value: '¥' + fmt(t.amount), desc: (t.counterparty || t.product) + ' · ' + t.ts.slice(0, 10) });
    }
    return out;
  }

  // -------- records（对齐 analytics.records）
  function records(all, opts) {
    opts = opts || {};
    var category = opts.category || 'all', q = opts.q || '', page = Math.max(1, parseInt(opts.page) || 1);
    var size = Math.min(Math.max(parseInt(opts.size) || 50, 10), 200);
    // Python: scope 只在 category != all 时生效
    var scope = category !== 'all' ? (opts.scope || 'consume') : 'all';
    var rows = filterRecords(all, { platform: opts.platform, month: opts.month, scope: scope });
    if (category !== 'all') rows = rows.filter(function (r) { return r.category === category; });
    if (q) {
      var ql = String(q).toLowerCase();
      rows = rows.filter(function (r) {
        return [r.counterparty, r.product, r.remark].some(function (v) { return String(v || '').toLowerCase().indexOf(ql) >= 0; });
      });
    }
    var sorted = rows.slice().sort(function (a, b) {
      if (a.ts !== b.ts) return a.ts < b.ts ? 1 : -1;
      return a.id < b.id ? 1 : -1;
    });
    var start = (page - 1) * size;
    var fields = ['ts', 'platform', 'type', 'counterparty', 'product', 'direction', 'amount', 'category',
      'category_reason', 'merchant', 'status', 'method', 'order_no', 'remark'];
    var items = sorted.slice(start, start + size).map(function (r) {
      var o = {}; fields.forEach(function (f) { o[f] = r[f] != null ? r[f] : ''; }); return o;
    });
    return {
      total: rows.length, page: page, size: size, items: items,
      categories: BI.classify ? BI.classify.ALL_CATEGORIES : []
    };
  }

  // ============================================================ 订阅 / 异常检测
  function mean(a) { return a.length ? sum(a) / a.length : 0; }
  function pstdev(a) {
    if (!a.length) return 0;
    var m = mean(a);
    return Math.sqrt(sum(a, function (x) { return (x - m) * (x - m); }) / a.length);
  }
  function percentile(sorted, p) {
    if (!sorted.length) return 0;
    return sorted[Math.min(Math.floor(sorted.length * p), sorted.length - 1)];
  }

  // 按 merchant 分组判定订阅（对齐 _analyze_subscriptions）
  // 关键：月均笔数 ≤2 约束，避免天天买咖啡被误判成订阅
  function analyzeSubscriptions(rows) {
    var exp = rows.filter(function (r) { return r.direction === 'expense' && r.amount > 0; });
    var groups = groupBy(exp, function (r) { return String(r.merchant || r.counterparty || '未知商户').trim(); });
    var items = [], highFreq = [], subNames = {};
    Object.keys(groups).forEach(function (name) {
      var pairs = groups[name];
      var months = Object.keys(groupBy(pairs, function (p) { return p.month; })).sort();
      var nMonth = months.length;
      if (nMonth < 3) return;
      var amounts = pairs.map(function (p) { return Number(p.amount || 0); });
      var meanAmt = mean(amounts);
      if (meanAmt <= 0) return;
      var cv = pstdev(amounts) / meanAmt;
      if (cv > 0.20) return;
      var monthlyCnt = pairs.length / nMonth;
      var monthlyAmt = sum(amounts) / nMonth;
      var entry = {
        merchant: name, monthly: round(monthlyAmt), annual: round(monthlyAmt * 12),
        months: months, month_count: nMonth, tx_count: pairs.length,
        avg_per_month: round(monthlyCnt, 1), cv: round(cv, 3),
        confidence: cv <= 0.05 ? '高度确定' : '疑似'
      };
      if (monthlyCnt <= 2 && monthlyAmt >= 5) { items.push(entry); subNames[name] = true; }
      else if (monthlyCnt > 2) highFreq.push(entry);
    });
    items.sort(function (a, b) { return b.monthly - a.monthly; });
    highFreq.sort(function (a, b) { return b.tx_count - a.tx_count; });
    return { items: items, high_freq: highFreq.slice(0, 12), sub_names: subNames };
  }

  function subscriptions(all) {
    var rows = filterRecords(all, { platform: 'all', month: 'all', scope: 'consume' });
    var res = analyzeSubscriptions(rows);
    var net = round(sum(rows.filter(function (r) { return r.direction === 'expense'; }), function (r) { return r.amount; }) - refundOf(rows));
    var nmonth = Math.max(Object.keys(groupBy(rows, function (r) { return r.month; })).length, 1);
    var monthlyNet = net / nmonth;
    var monthlyTotal = round(sum(res.items, function (i) { return i.monthly; }));
    var annualTotal = round(sum(res.items, function (i) { return i.annual; }));
    return {
      items: res.items, high_freq: res.high_freq,
      summary: {
        count: res.items.length, monthly_total: monthlyTotal, annual_total: annualTotal,
        ratio: monthlyNet > 0 ? round(monthlyTotal / monthlyNet, 4) : 0,
        monthly_net: round(monthlyNet)
      },
      calibre: { min_months: 3, max_avg_per_month: 2, max_cv: 0.20, min_monthly: 5 }
    };
  }

  function anomalies(all) {
    var rows = filterRecords(all, { platform: 'all', month: 'all', scope: 'consume' });
    var subNames = analyzeSubscriptions(rows).sub_names;
    var exp = rows.filter(function (r) { return r.direction === 'expense' && r.amount > 0; });
    var byCat = groupBy(exp, function (r) { return r.category || '其他'; });
    var byMerchantCat = groupBy(exp, function (r) { return (r.category || '其他') + '\u0000' + String(r.merchant || r.counterparty || '未知商户').trim(); });
    var pct = {};
    Object.keys(byCat).forEach(function (cat) {
      // 对齐 Python：_percentile() 参数虽叫 sorted_vals，但函数内不排序，
      // 调用处 by_cat[cat] 是记录原顺序 -> 直接按原顺序取索引（不要 sort！）
      var vals = byCat[cat].map(function (r) { return Number(r.amount || 0); });
      pct[cat] = { p50: percentile(vals, 0.50), p80: percentile(vals, 0.80), p95: percentile(vals, 0.95) };
    });
    var big = [], nightCount = 0, nightAmt = 0, nightBig = 0;
    exp.forEach(function (r) {
      var name = String(r.merchant || r.counterparty || '未知商户').trim();
      var amt = Number(r.amount || 0);
      var cat = r.category || '其他';
      var q = pct[cat] || { p50: 0, p80: 0, p95: 0 };
      var mvals = (byMerchantCat[cat + '\u0000' + name] || []).map(function (x) { return Number(x.amount || 0); }).sort(function (a, b) { return a - b; });
      var mp50 = mvals.length >= 3 ? percentile(mvals, 0.50) : q.p50;
      var base = Math.max(mp50, q.p50) || q.p50;
      var hour = parseInt(r.hour, 10) || 0;
      if (!subNames[name] && amt >= q.p95 && amt >= base * 2.5) {
        big.push({ ts: r.ts, merchant: name, category: cat, amount: round(amt), p95: round(q.p95), multiple: base ? round(amt / base, 1) : 0 });
      }
      if (hour >= 23 || hour <= 5) {
        nightCount++; nightAmt += amt;
        if (amt >= q.p80) nightBig++;
      }
    });
    big.sort(function (a, b) { return b.amount - a.amount; });
    var total = exp.length;
    var gross = sum(exp, function (r) { return Number(r.amount || 0); });
    var bigAmt = round(sum(big, function (b) { return b.amount; }));
    return {
      big: big.slice(0, 20),
      night: { count: nightCount, amount: round(nightAmt), big_count: nightBig, ratio: gross ? round(nightAmt / gross, 4) : 0 },
      summary: { big_count: big.length, big_amount: bigAmt, big_ratio: gross ? round(bigAmt / gross, 4) : 0, total_count: total, gross: round(gross) },
      calibre: { big: '≥类目P95 且 ≥自身常态×2.5，剔除固定支出', night: '23:00-05:00' }
    };
  }

  // ============================================================ 消费人格
  var ARCHETYPE = {
    '餐饮美食': ['人间烟火型', '把日子过得有滋有味', '你愿意把不少快乐都花在餐桌上'],
    '交通出行': ['城市漫游型', '脚步不停的生活家', '路上的每一段都算数'],
    '购物百货': ['品质采买型', '精挑细选的生活策展人', '你很在意买回来的东西是否称心'],
    '服饰美妆': ['精致悦己型', '把自己打理得很好', '你舍得为喜欢的样子投资'],
    '日用生活': ['顾家守护型', '把日子照护得妥妥当当', '你把钱花在了让生活稳妥的地方'],
    '休闲娱乐': ['自在悦己型', '懂得为快乐买单', '你很清楚怎么让自己开心'],
    '医疗健康': ['健康守护型', '把身体放在第一位', '你对自己的关心落到了实处'],
    '教育培训': ['成长投资型', '一直在给自己充电', '你愿意为将来的自己下注'],
    '通讯数码': ['数字生活型', '紧跟科技的节拍', '你乐于拥抱新工具'],
    '金融保险': ['稳健规划型', '给未来留好底气', '你习惯为不确定的日子做准备']
  };

  function persona(all) {
    var d = dashboard(all, 'all', 'all', 'consume');
    var s = d.summary, cats = d.categories, hours = d.hours;
    var gross = s.gross_expense || 0, net = s.net_expense || 0;
    var meta = { count: s.count, months: d.months.length, net: net, avg_tx: s.avg_tx };
    if (s.count < 10 || net <= 0) {
      return {
        available: false, name: '待解锁', headline: '你的消费人格还没显影',
        narrative: '目前只有 ' + s.count + ' 笔记录，样本还太少。导入更多账单后，我会从类目偏好、作息节奏和消费习惯三个角度，帮你画一幅属于自己的消费画像。',
        tags: [], facets: [], evidence: [], meta: meta
      };
    }
    var rows = filterRecords(all, { platform: 'all', month: 'all', scope: 'consume' });
    var subs = analyzeSubscriptions(rows).items;
    var subMonthly = round(sum(subs, function (i) { return i.monthly; }));
    var subRatio = net ? subMonthly / net : 0;

    var top = cats[0], r1 = top.ratio;
    var name, headline, poetic;
    if (r1 >= 0.30) {
      var a = ARCHETYPE[top.category] || ['生活探索型', '认真过好每一天', '你把钱花在了自己在意的地方'];
      name = a[0]; headline = a[1]; poetic = a[2];
    } else {
      name = '均衡生活型'; headline = '样样都来一点的生活家'; poetic = '你的支出分布得很均匀，没有特别偏爱的类目';
    }
    var nightAmt = sum([23, 0, 1, 2, 3, 4, 5], function (h) { return hours[h]; });
    var nightRatio = gross ? nightAmt / gross : 0;
    var peak = hours.some(function (x) { return x > 0; }) ? hours.indexOf(Math.max.apply(null, hours)) : -1;
    var refundRatio = gross ? s.refund / gross : 0;

    var tags = [];
    if (nightRatio >= 0.15) tags.push({ label: '夜猫子', kind: '作息', basis: '夜间支出占 ' + (nightRatio * 100).toFixed(1) + '%' });
    else if (peak >= 0 && peak <= 9) tags.push({ label: '早起鸟', kind: '作息', basis: pad2(peak) + ' 点前后花钱最多' });
    else tags.push({ label: '日间派', kind: '作息', basis: '消费集中在白天' });

    if (subRatio >= 0.15) tags.push({ label: '订阅达人', kind: '节奏', basis: '固定支出月均 ¥' + fmt(subMonthly) });
    else if (s.avg_tx >= 300) tags.push({ label: '大件决策者', kind: '节奏', basis: '笔均 ¥' + fmt(s.avg_tx) });
    else if (s.count >= 500 && s.avg_tx < 100) tags.push({ label: '高频小额', kind: '节奏', basis: fmt(s.count) + ' 笔 · 笔均 ¥' + fmt(s.avg_tx) });
    else tags.push({ label: '稳健日常', kind: '节奏', basis: '笔均 ¥' + fmt(s.avg_tx) });

    if (refundRatio >= 0.03) tags.push({ label: '精打细算', kind: '态度', basis: '累计退款 ¥' + fmt(s.refund) });
    else tags.push({ label: '清爽账本', kind: '态度', basis: '退款少，账目清楚' });

    var tail = [];
    if (nightRatio >= 0.15) tail.push('夜间支出占 ' + (nightRatio * 100).toFixed(1) + '%');
    if (subRatio >= 0.15) tail.push('每月固定支出约 ¥' + fmt(subMonthly));
    if (refundRatio >= 0.03) tail.push('累计退回 ¥' + fmt(s.refund));
    var narrative = '过去 ' + meta.months + ' 个月，你留下了 ' + fmt(s.count) + ' 笔消费记录，算得上一位' + name + '。'
      + top.category + '占 ' + (r1 * 100).toFixed(1) + '%，' + poetic + '。'
      + (tail.length ? ('另外，' + tail.join('；') + '。') : '整体节奏平稳，账目清清爽爽。');

    var facets = cats.slice(0, 4).map(function (c) { return { label: c.category, value: Math.round(c.ratio * 100) }; });
    var evidence = [top.category + ' 占 ' + (r1 * 100).toFixed(1) + '%'];
    if (nightRatio >= 0.15) evidence.push('夜间支出占 ' + (nightRatio * 100).toFixed(1) + '%');
    if (subRatio >= 0.15) evidence.push('固定支出月均 ¥' + fmt(subMonthly));
    if (refundRatio >= 0.03) evidence.push('累计退款 ¥' + fmt(s.refund));

    return {
      available: true, name: name, headline: headline, narrative: narrative,
      tags: tags, facets: facets, evidence: evidence, meta: meta
    };
    function pad2(n) { return n < 10 ? '0' + n : String(n); }
  }

  // -------- 分享数据（脱敏聚合，对齐 share_data）
  function shareData(all) {
    var d = dashboard(all, 'all', 'all', 'consume');
    var s = d.summary, months = d.months;
    var first = months.length ? months[0].month : '', last = months.length ? months[months.length - 1].month : '';
    var p = persona(all);
    var personaBlock = null;
    if (p.available) {
      personaBlock = {
        name: p.name, headline: p.headline, narrative: p.narrative,
        tags: p.tags.map(function (t) { return { label: t.label, kind: t.kind }; })
      };
    }
    var biggest = null;
    if (d.top_transactions.length) {
      var t = d.top_transactions[0];
      biggest = { amount: t.amount, category: t.category };
    }
    return {
      available: s.count > 0,
      overview: { net: s.net_expense, count: s.count, months: months.length, avg_tx: s.avg_tx, range: first ? (first + ' — ' + last) : '暂无数据' },
      persona: personaBlock,
      categories: d.categories.filter(function (c) { return c.amount > 0; }).slice(0, 6).map(function (c) {
        return { label: c.category, ratio: Math.round(c.ratio * 100) };
      }),
      months: months.map(function (m) { return { label: m.month, value: m.expense }; }),
      biggest: biggest,
      merchants: d.merchants.slice(0, 5).map(function (m) { return { label: m.merchant, value: m.amount }; }),
      disclaimer: '数据仅存本机 · 本卡片为脱敏聚合快照，不含账单明细'
    };
  }

  BI.analytics = {
    dashboard: dashboard, records: records, subscriptions: subscriptions,
    anomalies: anomalies, persona: persona, shareData: shareData,
    filterRecords: filterRecords, refundOf: refundOf, fmt: fmt,
    analyzeSubscriptions: analyzeSubscriptions
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = BI.analytics;
})(typeof window !== 'undefined' ? window : globalThis);
