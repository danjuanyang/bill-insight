/* e2e.js — 用 CDP 驱动 headless Chrome 验证纯前端站点全流程。
 * 通过 --remote-debugging-port 连接，检查：载入示例→各视图渲染→人格→分享卡→外部请求=0→console 错误=0
 * 用法：先启动 chrome --headless=new --remote-debugging-port=9334 <url>，再 node tools/e2e.js
 */
const http = require('http');
const PORT = process.env.CDP_PORT || 9334;

function getJSON(path) {
  return new Promise((res, rej) => {
    http.get({ host: '127.0.0.1', port: PORT, path }, (r) => {
      let b = ''; r.on('data', (d) => b += d); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } });
    }).on('error', rej);
  });
}

(async () => {
  const targets = await getJSON('/json');
  const page = targets.find((t) => t.type === 'page' && t.url.includes('index') || t.type === 'page');
  if (!page) throw new Error('没有页面 target');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r) => ws.onopen = r);
  let id = 0;
  const pending = {};
  const events = { consoleErrors: [], exceptions: [], requests: [] };
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending[m.id]) { pending[m.id](m); delete pending[m.id]; return; }
    if (m.method === 'Runtime.exceptionThrown') events.exceptions.push(m.params.exceptionDetails.text + ' ' + (m.params.exceptionDetails.exception?.description || ''));
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') events.consoleErrors.push(m.params.args.map((a) => a.value || a.description).join(' '));
    if (m.method === 'Network.requestWillBeSent') events.requests.push(m.params.request.url);
  };
  const send = (method, params) => new Promise((res) => { const i = ++id; pending[i] = res; ws.send(JSON.stringify({ id: i, method, params: params || {} })); });
  const evalJS = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.result?.exceptionDetails) return { __err: r.result.exceptionDetails.text };
    return r.result?.result?.value;
  };

  await send('Runtime.enable');
  await send('Network.enable');
  await send('Page.enable');

  // 等页面就绪
  await new Promise((r) => setTimeout(r, 800));

  // 点击“载入示例数据”（顶部按钮）
  await evalJS("document.querySelector('#btnDemo')?.click()");
  // 等解析+渲染完成
  await new Promise((r) => setTimeout(r, 3500));

  const results = {};
  results.emptyHidden = await evalJS("document.querySelector('#emptyState').hidden");
  results.contentShown = await evalJS("!document.querySelector('#content').hidden");
  results.heroNet = await evalJS("document.querySelector('#heroNet')?.textContent");
  results.heroIncome = await evalJS("document.querySelector('#heroIncome')?.textContent");
  results.insightCount = await evalJS("document.querySelectorAll('#insights .insight').length");
  results.personaVisible = await evalJS("!document.querySelector('#personaCard').hidden");
  results.personaName = await evalJS("document.querySelector('#personaName')?.textContent");
  results.chartMonthCanvas = await evalJS("document.querySelectorAll('#chartMonth canvas').length");

  // 逐个切换视图
  const views = ['monthly', 'category', 'time', 'merchant', 'subscriptions', 'anomalies', 'records', 'data'];
  results.views = {};
  for (const v of views) {
    await evalJS("document.querySelector('.nav-item[data-view=\"" + v + "\"]')?.click()");
    await new Promise((r) => setTimeout(r, 500));
    results.views[v] = await evalJS("!!document.querySelector('#view-" + v + "')?.classList.contains('active')");
  }

  // 打开分享弹窗，生成文案
  await evalJS("document.querySelector('.nav-item[data-view=\"overview\"]')?.click()");
  await new Promise((r) => setTimeout(r, 400));
  await evalJS("document.querySelector('#btnShare')?.click()");
  await new Promise((r) => setTimeout(r, 1200));
  await evalJS("document.querySelector('#shareMakeLink')?.click()");
  await new Promise((r) => setTimeout(r, 400));
  results.shareText = await evalJS("(document.querySelector('#shareUrl')?.value || '').slice(0, 200)");
  results.shareCanvasSize = await evalJS("(()=>{const c=document.querySelector('#shareCanvas');return c? c.width+'x'+c.height : 'none'})()");

  // 外部请求检测（只允许本地/data:blob:）
  const external = events.requests.filter((u) => {
    try { const h = new URL(u).hostname; return h && h !== '127.0.0.1' && h !== 'localhost'; } catch (e) { return false; }
  });
  results.externalRequests = external;
  results.consoleErrors = events.consoleErrors;
  results.exceptions = events.exceptions;

  console.log(JSON.stringify(results, null, 2));
  ws.close();
})().catch((e) => { console.error('E2E ERROR', e); process.exit(2); });
