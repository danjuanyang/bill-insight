/* parser.js — 账单解析：微信支付 / 支付宝
 * 逐行移植自 core/parse.py（390 行）。编码探测、语义表头识别、金额/时间归一化。
 * 因 xlsx 用 DecompressionStream（异步），parseBill 为 async。
 */
(function (root) {
  'use strict';
  var BI = root.BI = root.BI || {};
  var XLSX = BI.xlsx || (typeof require !== 'undefined' ? require('./xlsx.js') : null);

  var EXPENSE = 'expense', INCOME = 'income', NEUTRAL = 'neutral';
  var AMOUNT_RE = /-?\d+(?:\.\d+)?/;

  // -------- 解码 / 切行
  function decodeText(bytes) {
    if (bytes[0] === 0xff && bytes[1] === 0xfe) {
      return new TextDecoder('utf-16le').decode(bytes);
    }
    if (bytes[0] === 0xfe && bytes[1] === 0xff) {
      return new TextDecoder('utf-16be').decode(bytes);
    }
    // 必须用 fatal:true 严格模式，否则 GBK 字节会被 UTF-8 容错解成乱码而不抛错，
    // 与 Python 的严格 decode 行为不一致（Python 失败后才退回 gb18030）。
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes); // BOM 由 TextDecoder 自动吞掉
    } catch (e) { /* 落到 GB18030 */ }
    try {
      return new TextDecoder('gb18030').decode(bytes);
    } catch (e) {
      return new TextDecoder('gb18030', { fatal: false }).decode(bytes);
    }
  }

  // RFC4180 风格 CSV 切分（处理引号包裹的逗号/换行）
  function parseCSV(text) {
    text = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    var rows = [], row = [], field = '', inQuote = false;
    for (var i = 0; i < text.length; i++) {
      var ch = text[i];
      if (inQuote) {
        if (ch === '"') {
          if (text[i + 1] === '"') { field += '"'; i++; }
          else inQuote = false;
        } else field += ch;
      } else {
        if (ch === '"') inQuote = true;
        else if (ch === ',') { row.push(normCell(field)); field = ''; }
        else if (ch === '\n') { row.push(normCell(field)); rows.push(row); row = []; field = ''; }
        else field += ch;
      }
    }
    if (field !== '' || row.length) { row.push(normCell(field)); rows.push(row); }
    return rows;
  }
  function normCell(c) {
    return String(c || '').replace(/\u3000/g, ' ').trim();
  }

  async function tableRows(data) {
    var bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    if (bytes[0] === 0x50 && bytes[1] === 0x4b) {
      var raw = await XLSX.readXlsx(bytes);
      return raw.map(function (row) { return row.map(function (c) { return String(c || '').trim(); }); });
    }
    return parseCSV(decodeText(bytes));
  }

  // -------- 平台识别
  function detectPlatform(rows, filename) {
    var head = rows.slice(0, 120).map(function (r) { return r.join(' '); }).join(' ');
    var name = String(filename || '').toLowerCase();
    if (head.indexOf('支付宝') >= 0 || head.indexOf('alipay') >= 0 || head.indexOf('交易创建时间') >= 0 || head.indexOf('电子客户回单') >= 0) return 'alipay';
    if (head.indexOf('微信') >= 0 || head.indexOf('weixin') >= 0 || head.indexOf('微信支付账单') >= 0) return 'wechat';
    if (name.indexOf('支付宝') >= 0 || name.indexOf('alipay') >= 0) return 'alipay';
    if (name.indexOf('微信') >= 0 || name.indexOf('wechat') >= 0) return 'wechat';
    for (var r = 0; r < Math.min(120, rows.length); r++) {
      for (var i = 0; i < rows[r].length; i++) {
        if (rows[r][i].indexOf('交易分类') >= 0) return 'alipay';
        if (rows[r][i].indexOf('当前状态') >= 0) return 'wechat';
      }
    }
    throw new Error('认不出这是谁的账单：既不像微信支付账单，也不像支付宝账单');
  }

  // -------- 表头定位
  var FIELD_RULES = {
    ts: ['交易时间', '交易创建时间', '付款时间', '记录时间', '记账时间', '最近修改时间'],
    type: ['交易分类', '交易类型', '分类', '类型'],
    counterparty: ['交易对方', '对方账号', '对方名称'],
    product: ['商品说明', '商品名称', '商品'],
    direction: ['收支类型', '收/支', '收支', '收／支'],
    amount: ['金额（元）', '金额(元)', '金额'],
    method: ['收/付款方式', '支付方式', '付款方式', '账户'],
    status: ['当前状态', '交易状态'],
    order_no: ['交易订单号', '交易单号', '交易号'],
    merchant_no: ['商家订单号', '商户单号'],
    remark: ['备注'],
    refund: ['成功退款'],
    service_fee: ['服务费']
  };
  var MIN_HEADER_FIELDS = 4, MIN_HEADER_COLS = 4, SCAN_LIMIT = 800;
  var NOTE_MARKERS = ['微信支付账单明细', '导出信息', '特别提示', '微信昵称',
    '支付宝账户', '起始时间', '终止时间', '起始日期', '终止日期',
    '导出时间', '导出交易类型', '本回单', '本明细', '仅供',
    '账单明细列表', '电子客户回单', '账号:'];

  function matchRow(row, cands, used) {
    for (var c = 0; c < cands.length; c++) {
      for (var i = 0; i < row.length; i++) {
        if (used[i] || !row[i]) continue;
        if (row[i].indexOf(cands[c]) >= 0) return i;
      }
    }
    return -1;
  }
  function mapHeader(row) {
    var mapping = {}, used = {};
    Object.keys(FIELD_RULES).forEach(function (field) {
      var idx = matchRow(row, FIELD_RULES[field], used);
      if (idx >= 0) { mapping[field] = idx; used[idx] = true; }
    });
    return mapping;
  }
  function looksLikeNote(row) {
    var joined = row.filter(function (c) { return !!c; }).join(' ');
    if (!joined) return true;
    return NOTE_MARKERS.some(function (m) { return joined.indexOf(m) >= 0; });
  }
  function findHeader(rows) {
    var limit = Math.min(rows.length, SCAN_LIMIT);
    for (var r = 0; r < limit; r++) {
      var row = rows[r];
      if (looksLikeNote(row)) continue;
      var mapping = mapHeader(row);
      if (mapping.ts == null || mapping.amount == null) continue;
      if (Object.keys(mapping).length < MIN_HEADER_FIELDS) continue;
      var nonEmpty = row.filter(function (c) { return c && c.trim(); }).length;
      if (nonEmpty < MIN_HEADER_COLS) continue;
      var hasData = false;
      for (var p = r + 1; p <= r + 5 && p < rows.length; p++) {
        var probe = rows[p];
        var tsCell = mapping.ts < probe.length ? probe[mapping.ts] : '';
        if (parseTime(tsCell) != null) { hasData = true; break; }
      }
      if (!hasData) continue;
      return { index: r, mapping: mapping };
    }
    throw new Error('没找到账单表头：已扫描前 ' + SCAN_LIMIT + ' 行。请确认上传的是微信/支付宝导出的原始账单 CSV/XLSX，且包含「交易时间」和「金额」列');
  }

  // -------- 归一层
  function parseAmount(text) {
    if (!text) return 0;
    var cleaned = String(text).replace(/,/g, '').replace(/¥/g, '').replace(/￥/g, '').trim();
    var m = AMOUNT_RE.exec(cleaned);
    if (!m) return 0;
    var v = parseFloat(m[0]);
    return isFinite(v) ? Math.round(v * 100) / 100 : 0;
  }
  function pad(n, w) { var s = String(n); while (s.length < w) s = '0' + s; return s; }
  function parseTime(text) {
    if (text == null) return null;
    var raw = String(text).trim();
    if (!raw) return null;
    if (/^\d+(?:\.\d+)?$/.test(raw)) {
      var val = parseFloat(raw);
      if (val >= 1e12) return fromDate(new Date(val));
      if (val >= 1e9) return fromDate(new Date(val * 1000));
      if (val >= 1 && val <= 2958465) {
        // Excel 1900 系统，基准 1899-12-30，按总秒数 round 到整秒
        var baseMs = Date.UTC(1899, 11, 30);
        var ms = baseMs + Math.round(val * 86400) * 1000;
        return fromDate(new Date(ms), true);
      }
      return null;
    }
    var t = raw.replace(/\//g, '-').replace(/\./g, '-').replace(/\s+/g, ' ');
    var m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?: (\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?/.exec(t);
    if (m) {
      var y = +m[1], mo = +m[2], d = +m[3], h = +(m[4] || 0), mi = +(m[5] || 0), s = +(m[6] || 0);
      var dt = new Date(y, mo - 1, d, h, mi, s);
      if (!isNaN(dt.getTime())) return pad(y, 4) + '-' + pad(mo, 2) + '-' + pad(d, 2) + ' ' + pad(h, 2) + ':' + pad(mi, 2) + ':' + pad(s, 2);
    }
    return null;
    function fromDate(dt, utc) {
      if (isNaN(dt.getTime())) return null;
      var y = utc ? dt.getUTCFullYear() : dt.getFullYear();
      var mo = (utc ? dt.getUTCMonth() : dt.getMonth()) + 1;
      var d = utc ? dt.getUTCDate() : dt.getDate();
      var h = utc ? dt.getUTCHours() : dt.getHours();
      var mi = utc ? dt.getUTCMinutes() : dt.getMinutes();
      var s = utc ? dt.getUTCSeconds() : dt.getSeconds();
      return pad(y, 4) + '-' + pad(mo, 2) + '-' + pad(d, 2) + ' ' + pad(h, 2) + ':' + pad(mi, 2) + ':' + pad(s, 2);
    }
  }

  var DIRECTION_MAP = { '支出': EXPENSE, '收入': INCOME, '不计收支': NEUTRAL, '中性交易': NEUTRAL, '/': NEUTRAL, '': NEUTRAL };
  function normalizeDirection(raw) {
    raw = String(raw || '').trim();
    return DIRECTION_MAP[raw] != null ? DIRECTION_MAP[raw] : NEUTRAL;
  }
  var NEUTRAL_HINTS = ['还款', '余额宝', '零钱通', '理财通', '基金', '赎回', '转入', '转出',
    '提现', '充值', '借款', '借呗', '花呗还款', '自动转入', '亲密付还款',
    '信用卡', '定投', '买入', '卖出'];
  var REFUND_HINTS = ['退款', '退货', '已退'];
  var CLOSED_HINTS = ['已关闭', '交易关闭', '失败', '已撤销'];
  function anyIn(blob, hints) { return hints.some(function (h) { return blob.indexOf(h) >= 0; }); }
  function isNeutralGuess(typeText, product, counterparty) { return anyIn([typeText, product, counterparty].join(' '), NEUTRAL_HINTS); }
  function looksRefund(typeText, product, status) { return anyIn([typeText, product, status].join(' '), REFUND_HINTS); }
  function looksClosed(status) { return anyIn(String(status || ''), CLOSED_HINTS); }

  // -------- 主入口
  async function parseBill(data, filename) {
    filename = filename || 'bill.csv';
    var rows = await tableRows(data);
    var platform = detectPlatform(rows, filename);
    var hdr = findHeader(rows);
    var col = hdr.mapping, headerIdx = hdr.index;
    function cell(row, field, dflt) {
      dflt = dflt == null ? '' : dflt;
      var idx = col[field];
      if (idx == null || idx >= row.length) return dflt;
      return row[idx];
    }
    var records = [], skipped = 0;
    for (var i = headerIdx + 1; i < rows.length; i++) {
      var row = rows[i];
      if (!row || !row.some(function (c) { return !!c; })) continue;
      var headCell = (row[0] || '') + (row[1] || '');
      if (headCell.indexOf('---') === 0 || headCell.indexOf('明细列表') >= 0 || !headCell.trim()) continue;
      var ts = parseTime(cell(row, 'ts'));
      if (ts == null) { skipped++; continue; }
      var amount = parseAmount(cell(row, 'amount'));
      var direction = normalizeDirection(cell(row, 'direction'));
      var typeText = cell(row, 'type'), product = cell(row, 'product');
      var counterparty = cell(row, 'counterparty'), status = cell(row, 'status');
      var refunded = parseAmount(cell(row, 'refund'));
      if (direction === NEUTRAL && !cell(row, 'direction')) {
        if (isNeutralGuess(typeText, product, counterparty)) direction = NEUTRAL;
      }
      if (amount === 0 && direction === EXPENSE) { skipped++; continue; }
      if (looksClosed(status) && direction === EXPENSE) { skipped++; continue; }
      records.push({
        platform: platform,
        ts: ts,
        type: typeText,
        counterparty: counterparty,
        product: product,
        direction: direction,
        amount: amount,
        method: cell(row, 'method'),
        status: status,
        order_no: cell(row, 'order_no'),
        merchant_no: cell(row, 'merchant_no'),
        remark: cell(row, 'remark'),
        refunded_amount: refunded,
        is_refund: looksRefund((typeText || '') + (product || ''), product, status) && direction === INCOME,
        raw: row.filter(function (c) { return !!c; }).join(' | ').slice(0, 400)
      });
    }
    if (!records.length) throw new Error('表头认出来了，但一条有效交易都没解析到，检查一下文件是否导出完整');
    var warnings = [];
    if (skipped) warnings.push('跳过 ' + skipped + ' 行无效记录（已关闭/金额为 0/时间缺失）');
    return {
      platform: platform, records: records, header_row: headerIdx + 1,
      parsed: records.length, skipped: skipped, warnings: warnings,
      columns: Object.keys(col).sort()
    };
  }

  BI.parser = {
    parseBill: parseBill, decodeText: decodeText, tableRows: tableRows,
    detectPlatform: detectPlatform, findHeader: findHeader, parseAmount: parseAmount,
    parseTime: parseTime, normalizeDirection: normalizeDirection
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = BI.parser;
})(typeof window !== 'undefined' ? window : globalThis);
