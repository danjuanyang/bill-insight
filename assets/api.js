/* api.js — 本地 API 分发器
 * 保留前端 api(url, opts) 的调用签名与返回数据结构，把 /api/* 路由映射到本地 JS 模块。
 * 无网络请求、无后端；数据只在浏览器内存中。
 */
(function (root) {
  'use strict';
  var BI = root.BI = root.BI || {};

  var DEMO_FILES = [
    'samples/alipay_record_20240401_20241231.csv',
    'samples/alipay_record_new_format_2025_样例.csv',
    'samples/微信支付账单(20240101-20240630).csv',
    'samples/微信支付账单(20240701-20241231).xlsx'
  ];

  async function localApi(url, opts) {
    opts = opts || {};
    var qi = url.indexOf('?');
    var path = qi >= 0 ? url.slice(0, qi) : url;
    var query = qi >= 0 ? url.slice(qi + 1) : '';
    var params = new URLSearchParams(query);
    var all = BI.store.all();

    switch (path) {
      case '/api/coverage':
        return BI.store.coverage();

      case '/api/dashboard':
        return BI.analytics.dashboard(all,
          params.get('platform') || 'all',
          params.get('month') || 'all',
          params.get('scope') || 'consume');

      case '/api/records':
        return BI.analytics.records(all, {
          platform: params.get('platform') || 'all',
          month: params.get('month') || 'all',
          scope: params.get('scope') || 'consume',
          category: params.get('category') || 'all',
          q: params.get('q') || '',
          page: params.get('page') || '1',
          size: params.get('size') || '50'
        });

      case '/api/subscriptions':
        return BI.analytics.subscriptions(all);

      case '/api/anomalies':
        return BI.analytics.anomalies(all);

      case '/api/persona':
        return BI.analytics.persona(all);

      case '/api/share/data':
        return BI.analytics.shareData(all);

      case '/api/upload': {
        var name = 'bill.csv';
        var headers = opts.headers || {};
        if (headers['X-File-Name']) {
          try { name = decodeURIComponent(headers['X-File-Name']); } catch (e) { /* 保留原名 */ }
        }
        var body = opts.body;
        if (!body) throw new Error('没有文件内容');
        var buf = (typeof body.arrayBuffer === 'function') ? await body.arrayBuffer()
          : (body instanceof ArrayBuffer ? body : new Uint8Array(body));
        var parsed = await BI.parser.parseBill(buf, name);
        return BI.store.insertRecords(name, parsed);
      }

      case '/api/demo': {
        var receipts = [];
        for (var i = 0; i < DEMO_FILES.length; i++) {
          var file = DEMO_FILES[i];
          try {
            var res = await fetch(encodeURI(file));
            if (!res.ok) throw new Error('HTTP ' + res.status);
            var bytes = await res.arrayBuffer();
            var p = await BI.parser.parseBill(bytes, file.split('/').pop());
            receipts.push(BI.store.insertRecords(decodeURIComponent(file.split('/').pop()), p));
          } catch (e) {
            // file:// 下 fetch 样例可能被浏览器拦截，给出明确提示
            if (i === 0) throw new Error('无法通过本地服务载入示例（' + e.message + '）。请用 python -m http.server 启动后访问，或直接上传账单文件。');
          }
        }
        return { receipts: receipts };
      }

      case '/api/reset':
        BI.store.reset();
        return { ok: true };

      // 分享快照：纯前端无服务端存储，前端已将"生成链接"降级为"复制文案"，
      // 此路由仅保留兼容，返回提示。
      case '/api/share/snapshot':
        throw new Error('纯前端版本不支持服务端快照链接，请使用「复制文案」或「保存 PNG」');

      default:
        throw new Error('本地版本不支持此操作：' + path);
    }
  }

  BI.localApi = localApi;
  if (typeof module !== 'undefined' && module.exports) module.exports = localApi;
})(typeof window !== 'undefined' ? window : globalThis);
