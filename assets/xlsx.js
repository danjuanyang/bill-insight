/* xlsx.js — 极简 xlsx 读取器（纯前端，零依赖）
 * 对应 Python core/xlsx.py：zip 中央目录 + deflate-raw 解压 + 正则读 XML。
 * 只取第一个工作表，单元格转字符串，保持行列对齐。
 * 暴露到 window.BI.xlsx（浏览器）/ globalThis.BI.xlsx（Node）。
 */
(function (root) {
  'use strict';
  var BI = root.BI = root.BI || {};

  function u16(dv, p) { return dv.getUint16(p, true); }
  function u32(dv, p) { return dv.getUint32(p, true); }

  function findEOCD(dv) {
    var len = dv.byteLength;
    var min = Math.max(0, len - 65557);
    for (var p = len - 22; p >= min; p--) {
      if (u32(dv, p) === 0x06054b50) return p;
    }
    return -1;
  }

  // 解析中央目录 -> { name -> {method, csize, localOff} }
  function centralDirectory(dv) {
    var eocd = findEOCD(dv);
    if (eocd < 0) throw new Error('不是有效的 xlsx（找不到 zip 结束记录）');
    var count = u16(dv, eocd + 10);
    var off = u32(dv, eocd + 16);
    var entries = {};
    for (var i = 0; i < count; i++) {
      if (u32(dv, off) !== 0x02014b50) break;
      var method = u16(dv, off + 10);
      var csize = u32(dv, off + 20);
      var fnLen = u16(dv, off + 28);
      var exLen = u16(dv, off + 30);
      var cmLen = u16(dv, off + 32);
      var localOff = u32(dv, off + 42);
      var nameBytes = new Uint8Array(dv.buffer, dv.byteOffset + off + 46, fnLen);
      var name = new TextDecoder('utf-8').decode(nameBytes);
      entries[name] = { method: method, csize: csize, local: localOff };
      off += 46 + fnLen + exLen + cmLen;
    }
    return entries;
  }

  function dataOffset(dv, localOff) {
    return localOff + 30 + u16(dv, localOff + 26) + u16(dv, localOff + 28);
  }

  async function inflateRaw(u8) {
    if (typeof DecompressionStream === 'undefined') {
      throw new Error('当前环境不支持 DecompressionStream，需现代浏览器（Chrome 80+/Edge 80+/Safari 16.4+）');
    }
    var ds = new DecompressionStream('deflate-raw');
    var w = ds.writable.getWriter();
    w.write(u8); w.close();
    var buf = await new Response(ds.readable).arrayBuffer();
    return new Uint8Array(buf);
  }

  function xmlDecode(s) {
    return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
      .replace(/&#(\d+);/g, function (_, d) { return String.fromCharCode(+d); })
      .replace(/&#x([0-9a-fA-F]+);/g, function (_, h) { return String.fromCodePoint(parseInt(h, 16)); })
      .replace(/&amp;/g, '&'); // amp 最后，避免二次解码
  }

  function colIndex(ref) {
    var m = /^([A-Z]+)/.exec(ref || '');
    if (!m) return 0;
    var idx = 0;
    for (var i = 0; i < m[1].length; i++) idx = idx * 26 + (m[1].charCodeAt(i) - 64);
    return idx - 1;
  }

  function normNumber(raw) {
    if (raw == null || raw === '') return raw;
    var f = parseFloat(raw);
    if (!isFinite(f)) return raw;
    if (Number.isInteger(f)) return String(f);
    return f.toFixed(10).replace(/0+$/, '').replace(/\.$/, '');
  }

  // 正则读取 sharedStrings: ["文本", ...]
  function parseShared(text) {
    var out = [];
    var re = /<si\b[^>]*>([\s\S]*?)<\/si>/g, m;
    while ((m = re.exec(text)) !== null) {
      var t = '', tre = /<t\b[^>]*>([\s\S]*?)<\/t>/g, tm;
      while ((tm = tre.exec(m[1])) !== null) t += xmlDecode(tm[1]);
      out.push(t);
    }
    return out;
  }

  // 正则读取工作表 -> 二维数组
  function parseSheet(text, shared) {
    var rows = [];
    var rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/g, rm;
    while ((rm = rowRe.exec(text)) !== null) {
      var cells = {};
      var cellRe = /<c\b([^>]*)(?:\/>|>([\s\S]*?)<\/c>)/g, cm;
      while ((cm = cellRe.exec(rm[1])) !== null) {
        var attrs = cm[1] || '', body = cm[2] || '';
        var rMatch = /\br="([A-Z]+\d+)"/.exec(attrs);
        var idx = colIndex(rMatch ? rMatch[1] : '');
        var tMatch = /\bt="([^"]+)"/.exec(attrs);
        var ctype = tMatch ? tMatch[1] : null;
        var vMatch = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(body);
        var val;
        if (ctype === 's' && vMatch) {
          val = shared[parseInt(vMatch[1], 10)] != null ? shared[parseInt(vMatch[1], 10)] : '';
        } else if (ctype === 'inlineStr') {
          val = '';
          var tre = /<t\b[^>]*>([\s\S]*?)<\/t>/g, tm2;
          while ((tm2 = tre.exec(body)) !== null) val += xmlDecode(tm2[1]);
        } else if (vMatch) {
          var raw = xmlDecode(vMatch[1]);
          val = (ctype == null || ctype === 'n') ? normNumber(raw) : raw;
        } else {
          val = '';
        }
        cells[idx] = String(val || '').trim().replace(/\u3000/g, ' ').trim();
      }
      if (Object.keys(cells).length) {
        var width = Math.max.apply(null, Object.keys(cells).map(Number)) + 1;
        var arr = [];
        for (var i = 0; i < width; i++) arr.push(cells[i] != null ? cells[i] : '');
        rows.push(arr);
      } else {
        rows.push([]);
      }
    }
    return rows;
  }

  // 主入口：ArrayBuffer/Uint8Array -> Promise<二维字符串数组>
  async function readXlsx(data) {
    var bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    var dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) throw new Error('文件不是有效的 xlsx（zip 结构损坏）');
    var entries = centralDirectory(dv);
    var shared = [];
    if (entries['xl/sharedStrings.xml']) {
      try {
        var e = entries['xl/sharedStrings.xml'];
        var raw = bytes.subarray(dataOffset(dv, e.local), dataOffset(dv, e.local) + e.csize);
        var inflated = e.method === 0 ? raw : await inflateRaw(raw);
        shared = parseShared(new TextDecoder('utf-8').decode(inflated));
      } catch (_) { shared = []; }
    }
    var sheetName = entries['xl/worksheets/sheet1.xml'] ? 'xl/worksheets/sheet1.xml'
      : entries['xl/worksheets/sheet2.xml'] ? 'xl/worksheets/sheet2.xml' : null;
    if (!sheetName) {
      var cand = Object.keys(entries).filter(function (n) { return /^xl\/worksheets\/sheet\d+\.xml$/.test(n); }).sort();
      sheetName = cand[0];
    }
    if (!sheetName) throw new Error('xlsx 内没有工作表');
    var se = entries[sheetName];
    var sraw = bytes.subarray(dataOffset(dv, se.local), dataOffset(dv, se.local) + se.csize);
    var sinflated = se.method === 0 ? sraw : await inflateRaw(sraw);
    return parseSheet(new TextDecoder('utf-8').decode(sinflated), shared);
  }

  BI.xlsx = { readXlsx: readXlsx };
  if (typeof module !== 'undefined' && module.exports) module.exports = BI.xlsx;
})(typeof window !== 'undefined' ? window : globalThis);
