/* store.js — 内存记录仓 + 去重（对应 core/store.py）
 * 明细只在内存（刷新即走）；localStorage 只存分类修正与 UI 偏好，不存明细。
 * 幂等口径与 Python 一致：平台 + 交易单号；无单号时用内容指纹。
 */
(function (root) {
  'use strict';
  var BI = root.BI = root.BI || {};
  var classify = BI.classify || (typeof require !== 'undefined' ? require('./classify.js') : null);

  var records = [];          // 已入库记录（带 category 等派生字段）
  var batches = [];          // 上传批次回执
  var LS_KEY = 'billinsight.prefs.v1';

  function simpleHash(str) {
    // djb2 变体，够用即可（只做去重指纹，非安全用途）
    var h = 5381;
    for (var i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) | 0;
    // 转 20 位十六进制样式的字符串（对齐 Python sha1[:20] 的形态）
    var a = (h >>> 0).toString(16), b = ((h * 2654435761) >>> 0).toString(16);
    return (a + b + a + b).slice(0, 20);
  }

  function makeId(rec) {
    var order = String(rec.order_no || '').trim();
    if (order && order !== '/' && order !== '-') {
      return rec.platform + ':' + order;
    }
    var fingerprint = [rec.ts, rec.amount, rec.counterparty, rec.product, rec.direction]
      .map(function (v) { return String(v == null ? '' : v); }).join('|');
    return rec.platform + ':h:' + simpleHash(fingerprint);
  }

  // 把解析记录补全为入库记录（分类、语义字段）
  function decorate(rec) {
    var dt = new Date(rec.ts.replace(' ', 'T'));
    var month = rec.ts.slice(0, 7);
    var weekday = dt.getDay() === 0 ? 7 : dt.getDay(); // isoweekday: 周一=1..周日=7
    var hour = dt.getHours();
    var pair = classify.classify(rec);
    return Object.assign({}, rec, {
      id: makeId(rec),
      month: month, weekday: weekday, hour: hour,
      category: pair[0], category_reason: pair[1],
      merchant: classify.cleanMerchant(rec.counterparty),
      amount: Number(rec.amount) || 0,
      refunded_amount: Number(rec.refunded_amount) || 0,
      is_refund: !!rec.is_refund
    });
  }

  // 写入一批解析结果，返回回执（对齐 store.insert_records）
  function insertRecords(filename, parsed) {
    var seen = {};
    records.forEach(function (r) { seen[r.id] = true; });
    var inserted = 0, duplicated = 0, catCount = {};
    var newOnes = [];
    parsed.records.forEach(function (rec) {
      var d = decorate(rec);
      if (seen[d.id]) { duplicated++; return; }
      seen[d.id] = true;
      records.push(d);
      newOnes.push(d);
      inserted++;
      if (d.direction !== 'neutral') catCount[d.category] = (catCount[d.category] || 0) + 1;
    });
    var topCats = Object.keys(catCount).map(function (c) { return { category: c, count: catCount[c] }; })
      .sort(function (a, b) { return b.count - a.count; }).slice(0, 5);
    var batch = {
      filename: filename, platform: parsed.platform, total: parsed.records.length,
      inserted: inserted, duplicated: duplicated, created_at: new Date().toISOString()
    };
    batches.unshift(batch);
    return {
      batch_id: simpleHash(filename + parsed.platform + Date.now()),
      filename: filename, platform: parsed.platform, total: parsed.records.length,
      inserted: inserted, duplicated: duplicated,
      warnings: parsed.warnings || [], top_categories: topCats
    };
  }

  function reset() { records = []; batches = []; }

  function coverage() {
    if (!records.length) return { count: 0, first: null, last: null, platforms: [], batches: [] };
    var ts = records.map(function (r) { return r.ts; }).sort();
    var pmap = {};
    records.forEach(function (r) { pmap[r.platform] = (pmap[r.platform] || 0) + 1; });
    return {
      count: records.length, first: ts[0], last: ts[ts.length - 1],
      platforms: Object.keys(pmap).map(function (p) { return { platform: p, n: pmap[p] }; }),
      batches: batches.slice(0, 20)
    };
  }

  // ---- localStorage：只存偏好与分类修正，不存明细
  function loadPrefs() {
    try {
      var raw = localStorage.getItem(LS_KEY);
      return raw ? JSON.parse(raw) : {};
    } catch (e) { return {}; }
  }
  function savePrefs(prefs) {
    try { localStorage.setItem(LS_KEY, JSON.stringify(prefs)); } catch (e) { /* 隐私模式下忽略 */ }
  }
  function getMerchantCategory(merchant) {
    var p = loadPrefs();
    return (p.merchantCategories || {})[merchant] || null;
  }
  function setMerchantCategory(merchant, category) {
    var p = loadPrefs();
    p.merchantCategories = p.merchantCategories || {};
    p.merchantCategories[merchant] = category;
    savePrefs(p);
  }

  BI.store = {
    all: function () { return records; },
    insertRecords: insertRecords, reset: reset, coverage: coverage, makeId: makeId, decorate: decorate,
    getMerchantCategory: getMerchantCategory, setMerchantCategory: setMerchantCategory,
    loadPrefs: loadPrefs, savePrefs: savePrefs
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = BI.store;
})(typeof window !== 'undefined' ? window : globalThis);
