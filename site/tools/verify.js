/* verify.js — Node 口径回归：四份样例喂给 JS 解析+聚合，逐字段断言对齐 Python 基准。
 * 基准来自 core/analytics.py 对同一批样例的实时输出（见 docs/JS版移植计划.md）。
 * 运行：node tools/verify.js
 */
const fs = require('fs');
const path = require('path');
require('../assets/xlsx.js');
require('../assets/parser.js');
require('../assets/classify.js');
require('../assets/store.js');
require('../assets/analytics.js');
const BI = globalThis.BI;

const BASE = {
  inserted: [453, 45, 433, 449], dupTotal: 2,
  calibre: { gross: 149503.31, refund: 748.0, income: 185000.0, neutral: 53199.74, net: 148755.31 },
  summary: { net_expense: 148755.31, gross_expense: 149503.31, refund: 748, income: 185000, neutral: 53199.74,
    balance: 36244.69, count: 1354, days: 725, avg_day: 205.18, avg_tx: 109.86 },
  monthCount: 13,
  firstMonth: { month: '2024-01', expense: 8675.05, gross: 8675.05, refund: 0, income: 0, count: 69 },
  topCat: { category: '餐饮美食', amount: 52781.76, count: 831, ratio: 0.353 },
  persona: { available: true, name: '人间烟火型', headline: '把日子过得有滋有味' },
  shareOverview: { net: 148755.31, count: 1354, months: 13, avg_tx: 109.86, range: '2024-01 — 2025-12' }
};

let pass = 0, fail = 0;
function eq(label, actual, expected, tol) {
  tol = tol || 0.011;
  let ok;
  if (typeof expected === 'number') ok = Math.abs(actual - expected) <= tol;
  else ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) { pass++; console.log('  PASS', label, '=', actual); }
  else { fail++; console.log('  FAIL', label, '实际=', actual, '期望=', expected); }
}

(async () => {
  const dir = path.join(__dirname, '..', 'samples');
  const files = [
    'alipay_record_20240401_20241231.csv',
    'alipay_record_new_format_2025_样例.csv',
    '微信支付账单(20240101-20240630).csv',
    '微信支付账单(20240701-20241231).xlsx'
  ];
  console.log('=== 解析 + 入库 ===');
  for (let i = 0; i < files.length; i++) {
    const data = fs.readFileSync(path.join(dir, files[i]));
    const parsed = await BI.parser.parseBill(data, files[i]);
    const r = BI.store.insertRecords(files[i], parsed);
    eq('inserted#' + i, r.inserted, BASE.inserted[i], 0);
  }
  const cov = BI.store.coverage();
  eq('总记录数', cov.count, 1380, 0);

  console.log('=== dashboard.calibre ===');
  const d = BI.analytics.dashboard(BI.store.all(), 'all', 'all', 'consume');
  Object.keys(BASE.calibre).forEach(k => eq('calibre.' + k, d.calibre[k], BASE.calibre[k]));

  console.log('=== dashboard.summary ===');
  Object.keys(BASE.summary).forEach(k => eq('summary.' + k, d.summary[k], BASE.summary[k]));

  console.log('=== 月度 / 类目 ===');
  eq('月份数', d.months.length, BASE.monthCount, 0);
  const fm = d.months[0];
  Object.keys(BASE.firstMonth).forEach(k => eq('firstMonth.' + k, fm[k], BASE.firstMonth[k]));
  const tc = d.categories[0];
  eq('topCat.category', tc.category, BASE.topCat.category);
  eq('topCat.amount', tc.amount, BASE.topCat.amount);
  eq('topCat.count', tc.count, BASE.topCat.count, 0);
  eq('topCat.ratio', tc.ratio, BASE.topCat.ratio, 0.001);

  console.log('=== 消费人格 ===');
  const p = BI.analytics.persona(BI.store.all());
  eq('persona.available', p.available, BASE.persona.available);
  eq('persona.name', p.name, BASE.persona.name);
  eq('persona.headline', p.headline, BASE.persona.headline);

  console.log('=== 分享数据（脱敏）===');
  const sd = BI.analytics.shareData(BI.store.all());
  Object.keys(BASE.shareOverview).forEach(k => eq('share.' + k, sd.overview[k], BASE.shareOverview[k]));

  console.log('');
  console.log('=== 结果: ' + pass + ' PASS, ' + fail + ' FAIL ===');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('ERROR', e); process.exit(2); });
