/* ============================================================
 * schedule-sim.js — 二期：时间推演（甘特图）
 *   口径一：当前剩余未生产的月计划（成品计划待产 / 半成品反推需求）
 *   口径二：已确定但未生产的生产订单（成品 prodorder / 半成品 prodorder_semi）
 *   按设备组逐日推演，从起始日向后填充每日工时，输出甘特与反算明细。
 *   纯只读：不生成订单、不写排产任务、不新增数据表。
 * ============================================================ */
(function (global) {
  'use strict';

  /* ---------------- 本地辅助 ---------------- */
  function $(s, r) { return (r || document).querySelector(s); }
  function $all(s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function fmtNum(n) { if (n == null || n === '' || isNaN(n)) return '—'; return (Math.round(n * 100) / 100).toLocaleString('zh-CN'); }
  function round2(n) { return Math.round((+n || 0) * 100) / 100; }
  function pad2(n) { return n < 10 ? '0' + n : '' + n; }
  function todayStr() { var d = new Date(); return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()); }
  function addDays(str, n) {
    var d = new Date(str + 'T00:00:00');
    d.setDate(d.getDate() + n);
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  }
  function weekShort(str) { return ['日', '一', '二', '三', '四', '五', '六'][new Date(str + 'T00:00:00').getDay()]; }
  function isWeekend(str) { var w = new Date(str + 'T00:00:00').getDay(); return w === 0 || w === 6; }
  function nowStr() { return new Date().toLocaleString('zh-CN', { hour12: false }); }
  function toast(msg, type) {
    var el = document.createElement('div');
    el.className = 'toast ' + (type || '');
    el.textContent = msg;
    var w = $('#toast-wrap');
    if (w) {
      w.appendChild(el);
      setTimeout(function () { el.style.opacity = '0'; el.style.transition = 'opacity .3s'; }, 2600);
      setTimeout(function () { el.remove(); }, 3000);
    } else { alert(msg); }
  }

  /* ---------------- 产线 / 工艺形态映射（与成品排产一致） ---------------- */
  var PRODUCTION_LINES = [
    { code: 'L01', name: '整粒香辛料分装线', seq: '①' },
    { code: 'L02', name: '粉碎与固态复合线', seq: '②' },
    { code: 'L03', name: '半固态（炒制/调配）线', seq: '③' },
    { code: 'L04', name: '液态调味料线', seq: '④' },
    { code: 'L05', name: '分装线', seq: '⑤' }
  ];
  var FORM_LINE_MAP = {
    '原始香辛料': { line: 'L01', section: '' },
    '粉料': { line: 'L02', section: '' },
    '块料': { line: 'L02', section: '' },
    '酱料': { line: 'L03', section: '' },
    '液态': { line: 'L04', section: '' },
    '分装': { line: 'L05', section: '' }
  };
  function lineOrder(code) {
    var i = 99;
    PRODUCTION_LINES.forEach(function (l, idx) { if (l.code === code) i = idx; });
    return i;
  }
  function lineShort(code) { return code ? 'L' + String(code).replace(/^L0?/, '') : ''; }
  function lineLabel(code) {
    var f = PRODUCTION_LINES.filter(function (l) { return l.code === code; })[0];
    return f ? (f.seq + ' ' + f.name) : (code || '');
  }

  /* ---------------- 状态 ---------------- */
  var state = {
    allMats: [], matMap: {}, semiMats: [],
    finSnaps: {}, semiSnaps: {},
    planMap: {}, boms: [], bomByCode: {},
    worksections: [], capacities: [], lineMap: {},
    semiWs: [], semiCaps: [],
    finOrders: [], semiOrders: [],
    cfg: {
      start: todayStr(), days: 30,
      hoursFin: 8, hoursSemi: 8, hoursManual: 8,
      incChange: true, incPick: true,
      simMonth: 'all'
    },
    mode: 'plan',
    fin: null, semi: null,
    bound: false, cfgReady: null
  };

  /* ---------------- 配置 ---------------- */
  function loadCfg() {
    return DB.all('replenish_cfg').then(function (rows) {
      (rows || []).forEach(function (r) {
        var v = r.值;
        switch (r.参数键) {
          case 'sim_start': if (v) state.cfg.start = String(v); break;
          case 'sim_days': if (+v >= 1) state.cfg.days = +v; break;
          case 'sim_hours_fin': if (+v > 0) state.cfg.hoursFin = +v; break;
          case 'sim_hours_semi': if (+v > 0) state.cfg.hoursSemi = +v; break;
          case 'sim_hours_manual': if (+v > 0) state.cfg.hoursManual = +v; break;
          case 'sim_inc_change': state.cfg.incChange = String(v) !== '0'; break;
          case 'sim_inc_pick': state.cfg.incPick = String(v) !== '0'; break;
          case 'sim_month': if (v) state.cfg.simMonth = String(v); break;
        }
      });
    });
  }
  function saveCfg() {
    var ts = nowStr();
    return DB.bulkPut('replenish_cfg', [
      { 参数键: 'sim_start', 值: state.cfg.start, 更新时间: ts },
      { 参数键: 'sim_days', 值: state.cfg.days, 更新时间: ts },
      { 参数键: 'sim_hours_fin', 值: state.cfg.hoursFin, 更新时间: ts },
      { 参数键: 'sim_hours_semi', 值: state.cfg.hoursSemi, 更新时间: ts },
      { 参数键: 'sim_hours_manual', 值: state.cfg.hoursManual, 更新时间: ts },
      { 参数键: 'sim_inc_change', 值: state.cfg.incChange ? '1' : '0', 更新时间: ts },
      { 参数键: 'sim_inc_pick', 值: state.cfg.incPick ? '1' : '0', 更新时间: ts },
      { 参数键: 'sim_month', 值: state.cfg.simMonth, 更新时间: ts }
    ]);
  }

  /* ---------------- 数据加载 ---------------- */
  function loadAll() {
    return Promise.all([
      DB.all('material'), DB.all('stock'), DB.all('plan'), DB.all('bom'),
      DB.all('worksection'), DB.all('capacity'), DB.all('line_map'),
      DB.all('worksection_semi'), DB.all('capacity_semi'),
      DB.all('prodorder'), DB.all('prodorder_semi')
    ]).then(function (r) {
      state.allMats = r[0] || [];
      state.matMap = {};
      state.allMats.forEach(function (m) { state.matMap[m.物料编码] = m; });
      state.semiMats = state.allMats.filter(function (m) { return m.库存属性 === '半成品'; });

      state.finSnaps = {}; state.semiSnaps = {};
      (r[1] || []).forEach(function (s) {
        var bag = s.库存类型 === '半成品' ? state.semiSnaps : (s.库存类型 === '成品' ? state.finSnaps : null);
        if (!bag) return;
        (bag[s.物料编码] = bag[s.物料编码] || []).push(s);
      });
      [state.finSnaps, state.semiSnaps].forEach(function (bag) {
        Object.keys(bag).forEach(function (c) {
          bag[c].sort(function (a, b) { return a.日期 < b.日期 ? -1 : (a.日期 > b.日期 ? 1 : 0); });
        });
      });

      state.planMap = {};
      (r[2] || []).forEach(function (p) { state.planMap[p.月份 + '|' + p.物料编码] = p; });

      state.boms = (r[3] || []).filter(function (b) { return b.状态 === '已确认' || b.状态 === '已锁定'; });
      state.bomByCode = {};
      state.boms.forEach(function (b) { (state.bomByCode[b.成品编码] = state.bomByCode[b.成品编码] || []).push(b); });

      state.worksections = (r[4] || []).filter(function (w) { return w.状态 !== '停用'; });
      state.capacities = r[5] || [];
      state.lineMap = {};
      (r[6] || []).forEach(function (x) {
        state.lineMap[comboKey(x.产品形态, x.包装形式)] = { line: x.生产线 || '', section: x.默认工段编号 || '' };
      });
      state.semiWs = (r[7] || []).filter(function (w) { return w.状态 !== '停用'; })
        .sort(function (a, b) { return (a.工段序号 || 0) - (b.工段序号 || 0); });
      state.semiCaps = r[8] || [];
      state.finOrders = (r[9] || []).filter(function (o) { return o.状态 === '待生产'; });
      state.semiOrders = (r[10] || []).filter(function (o) { return o.状态 === '待生产'; });
    });
  }

  /* ---------------- 成品：形态 / 产线 / 工时 ---------------- */
  function comboKey(base, pack) {
    base = String(base || '').trim();
    pack = String(pack || '').trim();
    return pack ? (base + '-' + pack) : base;
  }
  function comboOf(m) { m = m || {}; return comboKey(m.产品形态, m.包装形式); }
  function sectionsOfLine(line) {
    return state.worksections.filter(function (w) { return w.生产线 === line; })
      .sort(function (a, b) { return (a.工段序号 || 0) - (b.工段序号 || 0); });
  }
  function capOf(combo, sec) {
    var base = String(combo || '').split('-')[0];
    return state.capacities.filter(function (c) { return c.产品形态 === combo && c.工段编号 === sec; })[0]
      || state.capacities.filter(function (c) { return c.产品形态 === base && c.工段编号 === sec; })[0]
      || null;
  }
  function parseRateFin(cap) {
    if (!cap) return null;
    var arr = [cap.实测值, cap.借鉴值], bad = null;
    for (var i = 0; i < arr.length; i++) {
      var raw = arr[i];
      if (raw === '' || raw == null) continue;
      var s = String(raw), mm = s.match(/([\d.]+)/);
      if (!mm || !(+mm[1] > 0)) continue;
      var obj = { rate: +mm[1], raw: s, unitBad: /kg|公斤|千克/i.test(s), from: i === 0 ? '实测值' : '借鉴值' };
      if (!obj.unitBad) return obj;
      bad = bad || obj;
    }
    return bad;
  }
  function sectionInfoOf(m) {
    m = m || {};
    var combo = comboOf(m), base = String(m.产品形态 || '').trim();
    var rec = state.lineMap.hasOwnProperty(combo) ? state.lineMap[combo]
      : (state.lineMap.hasOwnProperty(base) ? state.lineMap[base]
        : (FORM_LINE_MAP[base] || { line: '', section: '' }));
    var line = String(m.生产线 || '').trim() || (rec && rec.line) || '';
    var sectionCode = String(m.默认工段 || '').trim() || (rec && rec.section) || '';
    if (!line && sectionCode) {
      var s = state.worksections.filter(function (w) { return w.工段编号 === sectionCode; })[0];
      if (s) line = s.生产线 || '';
    }
    if (line && !sectionCode) {
      var secs = sectionsOfLine(line);
      if (secs.length) sectionCode = secs[0].工段编号;
    }
    var sec = state.worksections.filter(function (w) { return w.工段编号 === sectionCode; })[0] || {};
    var cap = capOf(combo, sectionCode);
    return {
      line: line, combo: combo, sectionCode: sectionCode, sectionName: sec.工段名称 || '',
      deviceGroup: String((cap && cap.设备类型) || sec.设备类型 || '').trim(),
      secRow: sec, cap: cap
    };
  }
  function laborFinOf(code) {
    var m = state.matMap[code] || {};
    var info = sectionInfoOf(m);
    var out = {
      line: info.line, sectionCode: info.sectionCode, sectionName: info.sectionName,
      deviceGroup: info.deviceGroup, unitHours: 0, setupHours: 0, missing: ''
    };
    if (!info.combo) { out.missing = '未填产品形态/包装形式'; return out; }
    if (!info.line) { out.missing = '工艺形态未映射生产线'; return out; }
    if (!info.sectionCode) { out.missing = '未确定默认工段'; return out; }
    var cap = capOf(info.combo, info.sectionCode);
    var p = parseRateFin(cap);
    if (!cap) { out.missing = '默认工段「' + info.sectionCode + '」产能矩阵未维护'; return out; }
    if (!p) { out.missing = '默认工段产能无有效数值'; return out; }
    if (p.unitBad) { out.missing = '默认工段产能单位不是「箱/小时」：' + p.raw; return out; }
    out.unitHours = 1 / p.rate;
    out.setupHours = ((state.cfg.incChange ? (+cap.调试换线清场时间 || 0) : 0)
      + (state.cfg.incPick ? (+cap.领料时间 || 0) : 0)) / 60;
    return out;
  }

  /* ---------------- 半成品：形态 / 工时 ---------------- */
  function formKeyOf(m) {
    m = m || {};
    return [String(m['子分类(包装形态)'] || '').trim(), String(m.产品形态 || '').trim(), String(m.包装形式 || '').trim()].join(' / ');
  }
  function parseRateSemi(cap) {
    if (!cap) return null;
    var arr = [cap.实测值, cap.借鉴值];
    for (var i = 0; i < arr.length; i++) {
      var raw = arr[i];
      if (raw === '' || raw == null) continue;
      var s = String(raw), mm = s.match(/([\d.]+)/);
      if (!mm || !(+mm[1] > 0)) continue;
      return { rate: +mm[1], raw: s, unitBad: /箱/.test(s) };
    }
    return null;
  }
  function laborSemiOf(code) {
    var m = state.matMap[code] || {};
    var key = formKeyOf(m);
    var out = { line: '', sectionCode: '', sectionName: '', deviceGroup: '', unitHours: 0, setupHours: 0, missing: '' };
    var parts = key.split(' / ');
    if (!parts[0] || !parts[1] || !parts[2]) { out.missing = '物料主数据缺少 子分类 / 产品形态 / 包装形式'; return out; }
    var cands = state.semiCaps.filter(function (c) {
      return c.子分类 === parts[0] && c.产品形态 === parts[1] && c.包装形式 === parts[2];
    }).map(function (c) {
      var ws = state.semiWs.filter(function (w) { return w.工段编号 === c.工段编号; })[0];
      return ws ? { cap: c, ws: ws } : null;
    }).filter(Boolean).sort(function (a, b) { return (a.ws.工段序号 || 0) - (b.ws.工段序号 || 0); });
    if (!cands.length) { out.missing = '半成品产能矩阵未维护该形态的工段'; return out; }
    var hit = null, p = null;
    for (var i = 0; i < cands.length; i++) {
      p = parseRateSemi(cands[i].cap);
      if (p) { hit = cands[i]; break; }
    }
    if (!hit) { out.missing = '半成品产能矩阵无有效每小时产量'; return out; }
    out.line = hit.ws.生产线 || '';
    out.sectionCode = hit.ws.工段编号 || '';
    out.sectionName = hit.ws.工段名称 || '';
    out.deviceGroup = String(hit.cap.设备类型 || hit.ws.设备类型 || '').trim();
    out.unitHours = 1 / p.rate;
    out.setupHours = ((state.cfg.incChange ? (+hit.cap.调试换线清场时间 || 0) : 0)
      + (state.cfg.incPick ? (+hit.cap.领料时间 || 0) : 0)) / 60;
    return out;
  }

  /* ---------------- 需求：月份 / 库存 ---------------- */
  function coveredMonths() {
    var sYm = state.cfg.start.slice(0, 7);
    var eYm = addDays(state.cfg.start, Math.max(0, state.cfg.days - 1)).slice(0, 7);
    var y = +sYm.slice(0, 4), m = +sYm.slice(5, 7);
    var ey = +eYm.slice(0, 4), em = +eYm.slice(5, 7);
    var arr = [];
    while (y < ey || (y === ey && m <= em)) {
      arr.push(y + '-' + pad2(m));
      m++; if (m > 12) { m = 1; y++; }
    }
    return arr;
  }
  function monthEnd(ym) {
    var y = +ym.slice(0, 4), m = +ym.slice(5, 7);
    var d = new Date(y, m, 0);
    return y + '-' + pad2(m) + '-' + pad2(d.getDate());
  }
  function monthInQty(code, ym) {
    var rows = state.finSnaps[code] || [], hit = null;
    rows.forEach(function (s) { if (s.日期 >= ym + '-01' && s.日期 <= ym + '-31') hit = s; });
    return hit ? (+hit['入库数量'] || 0) : 0;
  }
  function unitSemi(code) {
    var m = state.matMap[code] || {};
    return String(m.主单位 || '').trim() || '公斤';
  }
  function categoryOf(code) {
    var m = state.matMap[code] || {};
    return String(m.产品系列 || '').trim() || String(m.产品形态 || '').trim() || '未分类';
  }

  /* ---------------- 月份筛选 ---------------- */
  /* 已确认月计划中出现过的不同月份（去重、升序），用于「推演月份」下拉 */
  function planMonthList() {
    var set = {};
    Object.keys(state.planMap).forEach(function (k) {
      var p = state.planMap[k];
      if (!p || p.状态 !== '已确认' || !p.月份) return;
      set[String(p.月份)] = 1;
    });
    return Object.keys(set).sort();
  }
  /* 本次推演纳入哪些月份的计划：选了具体月且该月确有已确认计划，则只用该月；否则用覆盖日期内的全部月份 */
  function planMonths() {
    var list = planMonthList();
    if (state.cfg.simMonth && state.cfg.simMonth !== 'all' && list.indexOf(state.cfg.simMonth) >= 0) {
      return [state.cfg.simMonth];
    }
    return coveredMonths();
  }
  /* 填充「推演月份」下拉选项，并按当前口径决定是否禁用（订单推演与月份无关） */
  function populateMonthOptions() {
    var sel = $('#sim-month');
    if (!sel) return;
    var list = planMonthList();
    var cur = (state.cfg.simMonth && list.indexOf(state.cfg.simMonth) >= 0) ? state.cfg.simMonth : 'all';
    state.cfg.simMonth = cur;   /* 边界归一：所选月份已无已确认计划时回退「全部」，避免空集 */
    sel.innerHTML = '<option value="all">全部（覆盖日期内）</option>'
      + list.map(function (ym) { return '<option value="' + esc(ym) + '">' + esc(ym) + '</option>'; }).join('');
    sel.value = cur;
    sel.disabled = (state.mode === 'order');
  }

  /* ---------------- 作业池 ---------------- */
  function makeItem(o) {
    var g = String(o.deviceGroup || '').trim();
    var line = o.line || '';
    return {
      code: o.code, name: o.name || '', category: o.category || '未分类',
      qty: round2(o.qty), unit: o.unit || '',
      unitHours: o.unitHours || 0, setupHours: o.setupHours || 0,
      line: line, sectionCode: o.sectionCode || '', sectionName: o.sectionName || '',
      deviceGroup: g || '手工生产组',
      rowKey: (line ? line : '-') + '|' + (g || '手工生产组'),
      deadline: o.deadline || '', source: o.source || '',
      schedulable: !!(line && o.unitHours > 0),
      missing: o.missing || (line ? '' : '未映射生产线'),
      finishDate: '', remaining: round2(o.qty)
    };
  }

  /* 口径一：月计划剩余 */
  function itemsFromPlan() {
    var months = planMonths();
    var fin = [], missing = [];

    months.forEach(function (ym) {
      Object.keys(state.planMap).forEach(function (k) {
        var p = state.planMap[k];
        if (!p || p.状态 !== '已确认') return;
        if (String(p.月份) !== ym) return;
        var code = p.物料编码;
        var m = state.matMap[code] || {};
        if (m.库存属性 === '半成品') return;
        var remain = Math.max(0, (+p.计划数量 || 0) - monthInQty(code, ym));
        if (remain <= 0) return;
        var lab = laborFinOf(code);
        var it = makeItem({
          code: code, name: m.物料名称 || '', category: categoryOf(code),
          qty: remain, unit: '箱',
          unitHours: lab.unitHours, setupHours: lab.setupHours,
          line: lab.line, sectionCode: lab.sectionCode, sectionName: lab.sectionName,
          deviceGroup: lab.deviceGroup, deadline: monthEnd(ym),
          source: ym + ' 月计划', missing: lab.missing
        });
        fin.push(it);
      });
    });

    /* 半成品：BOM 多级展开（成品 → 半成品 → 半成品…） − 半成品库存 − 半成品在途 */
    var pending = {};
    state.semiOrders.forEach(function (o) {
      pending[o.半成品编码] = (pending[o.半成品编码] || 0) + (+o.计划数量 || 0);
    });

    var roots = [], rootSeen = {}, deadlineOf = {};
    months.forEach(function (ym) {
      Object.keys(state.planMap).forEach(function (k) {
        var p = state.planMap[k];
        if (!p || p.状态 !== '已确认' || String(p.月份) !== ym) return;
        var m = state.matMap[p.物料编码] || {};
        if (m.库存属性 === '半成品') return;
        var remain = Math.max(0, (+p.计划数量 || 0) - monthInQty(p.物料编码, ym));
        if (remain <= 0) return;
        var r = rootSeen[p.物料编码];
        if (!r) { r = rootSeen[p.物料编码] = { code: p.物料编码, qty: 0, base: 0, type: '成品' }; roots.push(r); }
        r.qty += remain; r.base = r.qty;
        if (!deadlineOf[p.物料编码] || monthEnd(ym) > deadlineOf[p.物料编码]) deadlineOf[p.物料编码] = monthEnd(ym);
      });
    });

    var stock = {};
    Object.keys(state.semiSnaps).forEach(function (c) {
      var list = state.semiSnaps[c] || [];
      var last = list[list.length - 1];
      if (last) stock[c] = +last.数量 || 0;
    });

    var simRes = (typeof BomTree !== 'undefined' && BomTree.explode) ? BomTree.explode({
      links: BomTree.activeOnly(state.boms),
      roots: roots,
      stock: stock,
      pending: pending,
      isSemi: function (c) { return !!state.matMap[c] && state.matMap[c].库存属性 === '半成品'; },
      planOf: (typeof SemiBatch !== 'undefined') ? function (c, ctx) {
        return SemiBatch.suggest(SemiBatch.paramsOf(state.matMap[c] || {}), ctx);
      } : null
    }) : { list: [] };

    var semi = [];
    (simRes.list || []).forEach(function (it) {
      /* 交期取各父项交期的最大值（父项不在表内时退回覆盖期末月） */
      var dl = '';
      it.sources.forEach(function (s) {
        var pd = deadlineOf[s.code];
        if (pd && pd > dl) dl = pd;
      });
      if (!dl && months.length) dl = monthEnd(months[months.length - 1]);
      deadlineOf[it.code] = dl;
      if (!(it.gap > 0)) return;
      var code = it.code;
      var lab = laborSemiOf(code);
      semi.push(makeItem({
        code: code, name: (state.matMap[code] || {}).物料名称 || '', category: categoryOf(code),
        qty: it.gap, unit: unitSemi(code),
        unitHours: lab.unitHours, setupHours: lab.setupHours,
        line: lab.line, sectionCode: lab.sectionCode, sectionName: lab.sectionName,
        deviceGroup: lab.deviceGroup, deadline: dl,
        source: '月计划反推', missing: lab.missing
      }));
    });

    return { fin: fin, semi: semi, missing: missing };
  }

  /* 口径二：已确定未生产的订单 */
  function itemsFromOrders() {
    var fin = [];
    state.finOrders.forEach(function (o) {
      var remain = round2((+o.计划数量 || 0) - (o.完工数量 === '' || o.完工数量 == null ? 0 : +o.完工数量 || 0));
      if (remain <= 0) return;
      var lab = laborFinOf(o.物料编码);
      var unitHours = (+o.单件工时 > 0) ? +o.单件工时 : lab.unitHours;
      var dev = String(o.设备类型 || lab.deviceGroup || '').trim();
      fin.push(makeItem({
        code: o.物料编码, name: o.物料名称 || '', category: categoryOf(o.物料编码),
        qty: remain, unit: '箱',
        unitHours: unitHours, setupHours: lab.setupHours,
        line: o.生产线 || lab.line, sectionCode: o.工段编号 || lab.sectionCode,
        sectionName: o.工段名称 || lab.sectionName, deviceGroup: dev,
        deadline: o.投料日期 || o.排产日期 || '',
        source: '订单 ' + (o.订单号 || ''),
        missing: unitHours > 0 ? '' : lab.missing
      }));
    });

    var semi = [];
    state.semiOrders.forEach(function (o) {
      var remain = round2((+o.计划数量 || 0) - (o.完工数量 === '' || o.完工数量 == null ? 0 : +o.完工数量 || 0));
      if (remain <= 0) return;
      var lab = laborSemiOf(o.半成品编码);
      var unitHours = (+o.单件工时 > 0) ? +o.单件工时 : lab.unitHours;
      semi.push(makeItem({
        code: o.半成品编码, name: o.物料名称 || '', category: categoryOf(o.半成品编码),
        qty: remain, unit: o.单位 || unitSemi(o.半成品编码),
        unitHours: unitHours, setupHours: lab.setupHours,
        line: o.生产线 || lab.line, sectionCode: o.工段编号 || lab.sectionCode,
        sectionName: o.工段名称 || lab.sectionName, deviceGroup: String(o.设备组 || lab.deviceGroup || '').trim(),
        deadline: o.投料日期 || o.排产日期 || '',
        source: '订单 ' + (o.订单号 || ''),
        missing: unitHours > 0 ? '' : lab.missing
      }));
    });

    return { fin: fin, semi: semi, missing: [] };
  }

  /* ---------------- 逐日推演 ---------------- */
  function simulate(items, blockHours, dates) {
    var used = {}, alloc = {};
    var list = items.filter(function (it) { return it.schedulable; });
    list.sort(function (a, b) {
      var ad = a.deadline || '9999-12-31', bd = b.deadline || '9999-12-31';
      if (ad !== bd) return ad < bd ? -1 : 1;
      return (b.qty * b.unitHours) - (a.qty * a.unitHours);
    });
    list.forEach(function (it) {
      var remain = it.qty;
      var started = false;
      for (var i = 0; i < dates.length && remain > 0.0001; i++) {
        var d = dates[i];
        var capHours = it.deviceGroup === '手工生产组' ? state.cfg.hoursManual : blockHours;
        var key = d + '|' + it.rowKey;
        var avail = capHours - (used[key] || 0);
        if (avail <= 0.0001) continue;
        var setup = started ? 0 : it.setupHours;
        var allow = avail - setup;
        if (allow <= 0.0001) continue;
        var fit = Math.floor(allow / it.unitHours + 1e-9);
        if (fit < 1) continue;
        var qty = Math.min(remain, fit);
        var hours = qty * it.unitHours + setup;
        (alloc[key] = alloc[key] || []).push({
          code: it.code, name: it.name, category: it.category,
          qty: qty, hours: hours, deadline: it.deadline
        });
        used[key] = (used[key] || 0) + hours;
        remain -= qty;
        started = true;
        it.finishDate = d;
      }
      it.remaining = Math.max(0, round2(remain));
    });
    return { used: used, alloc: alloc };
  }

  function buildBlock(items, blockHours, dates) {
    var res = simulate(items, blockHours, dates);
    var used = res.used, alloc = res.alloc;

    /* 行（设备组） */
    var rowMap = {};
    Object.keys(alloc).forEach(function (k) {
      var parts = k.split('|');
      var date = parts[0], line = parts[1] || '-', group = parts[2] || '';
      var rk = line + '|' + group;
      rowMap[rk] = rowMap[rk] || { key: rk, line: line, group: group, hours: 0, byDate: {} };
      rowMap[rk].hours += alloc[k].reduce(function (s, x) { return s + x.hours; }, 0);
      rowMap[rk].byDate[date] = alloc[k];
    });
    var rows = Object.keys(rowMap).map(function (k) { return rowMap[k]; }).sort(function (a, b) {
      var la = lineOrder(a.line), lb = lineOrder(b.line);
      if (la !== lb) return la - lb;
      return a.group.localeCompare(b.group, 'zh-CN');
    });

    var totalHours = 0, finishMax = '', overdue = 0, unfinishedHours = 0, missing = [];
    Object.keys(alloc).forEach(function (k) {
      alloc[k].forEach(function (x) { totalHours += x.hours; });
    });
    items.forEach(function (it) {
      if (!it.schedulable) { missing.push(it); return; }
      if (it.finishDate && it.finishDate > finishMax) finishMax = it.finishDate;
      if (it.finishDate && it.deadline && it.finishDate > it.deadline) overdue++;
      if (it.remaining > 0.0001) unfinishedHours += it.remaining * it.unitHours;
    });
    var bottleneck = rows.slice().sort(function (a, b) { return b.hours - a.hours; })[0] || null;

    return {
      items: items, alloc: alloc, used: used, rows: rows, dates: dates,
      kpi: {
        count: items.filter(function (x) { return x.schedulable; }).length,
        totalHours: round2(totalHours), finishMax: finishMax,
        overdue: overdue, unfinishedHours: round2(unfinishedHours),
        bottleneck: bottleneck ? bottleneck.group : '',
        missing: missing.length
      },
      missing: missing
    };
  }

  /* ---------------- 渲染：参数 / KPI ---------------- */
  function renderParams() {
    var el;
    if ((el = $('#sim-start'))) el.value = state.cfg.start;
    if ((el = $('#sim-days'))) el.value = state.cfg.days;
    if ((el = $('#sim-hours-fin'))) el.value = state.cfg.hoursFin;
    if ((el = $('#sim-hours-semi'))) el.value = state.cfg.hoursSemi;
    if ((el = $('#sim-hours-manual'))) el.value = state.cfg.hoursManual;
    if ((el = $('#sim-inc-change'))) el.checked = !!state.cfg.incChange;
    if ((el = $('#sim-inc-pick'))) el.checked = !!state.cfg.incPick;
    $all('#sim-mode button').forEach(function (b) { b.classList.toggle('active', b.getAttribute('data-mode') === state.mode); });
  }

  function renderKpi(block, kind) {
    var el = document.getElementById('sim-' + kind + '-kpi');
    if (!el) return;
    if (!block) { el.innerHTML = ''; return; }
    var k = block.kpi;
    el.innerHTML = ''
      + kpiCard('推演作业数', k.count, '可排作业（缺产能不计入）')
      + kpiCard('总工时（h）', fmtNum(k.totalHours), '按设备组日工时逐日填充')
      + kpiCard('预计完成日', k.finishMax || '—', '最后一条作业完成日期')
      + kpiCard('超期作业', k.overdue, '完成日晚于截止日', k.overdue ? 'danger' : '')
      + kpiCard('期末未完成（h）', fmtNum(k.unfinishedHours), '推演期结束仍未排完', k.unfinishedHours > 0 ? 'warn' : '')
      + kpiCard('瓶颈设备组', k.bottleneck || '—', '占用工时最多的设备组');
  }
  function kpiCard(label, value, foot, cls) {
    return '<div class="kpi-card ' + (cls || '') + '"><div class="kpi-label">' + esc(label) + '</div>'
      + '<div class="kpi-value">' + esc(value) + '</div><div class="kpi-foot">' + esc(foot) + '</div></div>';
  }

  /* ---------------- 渲染：甘特 ---------------- */
  var PALETTE = ['#2563eb', '#0891b2', '#7c3aed', '#db2777', '#ea580c', '#16a34a', '#ca8a04', '#0d9488', '#4f46e5', '#dc2626'];
  function colorOf(cat) {
    var h = 0;
    for (var i = 0; i < cat.length; i++) h = (h * 31 + cat.charCodeAt(i)) % 997;
    return PALETTE[h % PALETTE.length];
  }

  function renderGantt(block, kind) {
    var box = document.getElementById('sim-' + kind + '-gantt');
    var legend = document.getElementById('sim-' + kind + '-legend');
    if (!box) return;
    if (!block || !block.rows.length) {
      box.innerHTML = '<div class="empty">' + (kind === 'fin' ? '成品' : '半成品') + '暂无需要推演的作业（或全部缺产能）</div>';
      if (legend) legend.innerHTML = '';
      return;
    }
    var dates = block.dates;
    var head = '<div class="sim-gantt-row sim-gantt-head"><div class="sim-gantt-name">设备组</div>'
      + dates.map(function (d) {
        var cls = 'sim-gantt-day';
        if (isWeekend(d)) cls += ' wk';
        if (d === todayStr()) cls += ' today';
        return '<div class="' + cls + '">' + d.slice(5) + '<br><span>' + weekShort(d) + '</span></div>';
      }).join('') + '</div>';
    var body = block.rows.map(function (row) {
      var cells = dates.map(function (d) {
        var segs = row.byDate[d] || [];
        var inner = segs.map(function (s) {
          var capH = row.group === '手工生产组' ? state.cfg.hoursManual : (kind === 'fin' ? state.cfg.hoursFin : state.cfg.hoursSemi);
          var w = Math.max(4, Math.min(100, (s.hours / (capH || 8)) * 100));
          var tip = s.code + ' ' + s.name + '\n品类：' + s.category + '\n数量：' + fmtNum(s.qty) + '\n工时：' + fmtNum(round2(s.hours)) + ' h'
            + (s.deadline ? '\n截止：' + s.deadline : '');
          return '<span class="sim-seg" style="width:' + w + '%;background:' + colorOf(s.category) + '" title="' + esc(tip) + '"></span>';
        }).join('');
        var cls = 'sim-gantt-cell';
        if (isWeekend(d)) cls += ' wk';
        if (d === todayStr()) cls += ' today';
        return '<div class="' + cls + '">' + inner + '</div>';
      }).join('');
      var lineTxt = row.line && row.line !== '-' ? lineShort(row.line) : '';
      return '<div class="sim-gantt-row"><div class="sim-gantt-name" title="' + esc(lineLabel(row.line) + ' / ' + row.group) + '">'
        + '<span class="sim-gantt-line">' + esc(lineTxt) + '</span>' + esc(row.group)
        + '<span class="sim-gantt-hours">' + fmtNum(round2(row.hours)) + 'h</span></div>' + cells + '</div>';
    }).join('');
    box.innerHTML = '<div class="sim-gantt-scroll"><div class="sim-gantt-inner">' + head + body + '</div></div>';

    if (legend) {
      var cats = {};
      block.rows.forEach(function (row) {
        Object.keys(row.byDate).forEach(function (d) {
          row.byDate[d].forEach(function (s) { cats[s.category] = 1; });
        });
      });
      legend.innerHTML = '<span class="muted">品类：</span>' + Object.keys(cats).map(function (c) {
        return '<span class="sim-legend-item"><span class="sim-legend-dot" style="background:' + colorOf(c) + '"></span>' + esc(c) + '</span>';
      }).join('');
    }
  }

  /* ---------------- 渲染：反算明细 ---------------- */
  function allocRows(block) {
    var rows = [];
    Object.keys(block.alloc).forEach(function (k) {
      var idx = k.indexOf('|');
      var date = k.slice(0, idx);
      var rowKey = k.slice(idx + 1);
      block.alloc[k].forEach(function (s) {
        rows.push({ date: date, rowKey: rowKey, code: s.code, name: s.name, category: s.category, qty: s.qty, hours: s.hours, deadline: s.deadline });
      });
    });
    rows.sort(function (a, b) {
      if (a.date !== b.date) return a.date < b.date ? -1 : 1;
      if (a.rowKey !== b.rowKey) return a.rowKey < b.rowKey ? -1 : 1;
      return b.qty - a.qty;
    });
    return rows;
  }
  function rowTitle(rowKey) {
    var p = rowKey.split('|');
    return (p[0] && p[0] !== '-' ? lineShort(p[0]) + ' / ' : '') + (p[1] || '');
  }

  function renderDetail(block, kind) {
    var tb = document.querySelector('#sim-' + kind + '-detail tbody');
    var sumBox = document.getElementById('sim-' + kind + '-cat');
    if (!tb) return;
    if (!block || !block.rows.length) {
      tb.innerHTML = '<tr><td colspan="7" class="empty">暂无数据</td></tr>';
      if (sumBox) sumBox.innerHTML = '';
      return;
    }
    var rows = allocRows(block);
    var MAX = 600;
    var shown = rows.slice(0, MAX);
    tb.innerHTML = shown.map(function (r) {
      return '<tr><td>' + esc(r.date) + '</td><td>' + esc(rowTitle(r.rowKey)) + '</td>'
        + '<td><span class="sim-legend-dot" style="background:' + colorOf(r.category) + '"></span>' + esc(r.category) + '</td>'
        + '<td class="code">' + esc(r.code) + '</td><td>' + esc(r.name) + '</td>'
        + '<td class="num">' + fmtNum(r.qty) + '</td><td class="num">' + fmtNum(round2(r.hours)) + '</td></tr>';
    }).join('') + (rows.length > MAX ? '<tr><td colspan="7" class="muted">仅显示前 ' + MAX + ' 行（共 ' + rows.length + ' 行）</td></tr>' : '');

    /* 品类反算：总数量 / 总工时 / 覆盖天数 / 日均 */
    var byCat = {};
    rows.forEach(function (r) {
      var c = byCat[r.category] = byCat[r.category] || { qty: 0, hours: 0, days: {} };
      c.qty += r.qty; c.hours += r.hours; c.days[r.date] = 1;
    });
    var list = Object.keys(byCat).map(function (c) {
      var x = byCat[c];
      return { cat: c, qty: x.qty, hours: x.hours, days: Object.keys(x.days).length };
    }).sort(function (a, b) { return b.qty - a.qty; });
    if (sumBox) {
      sumBox.innerHTML = '<div class="sim-cat-title">品类反算（按推演结果汇总）</div>'
        + '<div class="table-wrap"><table class="grid"><thead><tr>'
        + '<th>品类</th><th class="num">总数量</th><th class="num">总工时(h)</th><th class="num">覆盖天数</th><th class="num">日均数量</th><th class="num">日均工时(h)</th>'
        + '</tr></thead><tbody>'
        + list.map(function (x) {
          return '<tr><td><span class="sim-legend-dot" style="background:' + colorOf(x.cat) + '"></span>' + esc(x.cat) + '</td>'
            + '<td class="num">' + fmtNum(round2(x.qty)) + '</td>'
            + '<td class="num">' + fmtNum(round2(x.hours)) + '</td>'
            + '<td class="num">' + x.days + '</td>'
            + '<td class="num">' + fmtNum(round2(x.qty / (x.days || 1))) + '</td>'
            + '<td class="num">' + fmtNum(round2(x.hours / (x.days || 1))) + '</td></tr>';
        }).join('')
        + '</tbody></table></div>';
    }
  }

  function renderRisk(block, kind) {
    var box = document.getElementById('sim-' + kind + '-risk');
    if (!box) return;
    if (!block) { box.innerHTML = ''; return; }
    var rows = [];
    block.items.forEach(function (it) {
      if (!it.schedulable) {
        rows.push({ type: '无法排产', code: it.code, name: it.name, reason: it.missing || '缺产线/速率', deadline: it.deadline });
        return;
      }
      if (it.remaining > 0.0001) {
        rows.push({ type: '推演期未完成', code: it.code, name: it.name, reason: '剩余 ' + fmtNum(it.remaining) + ' ' + it.unit, deadline: it.deadline });
      } else if (it.finishDate && it.deadline && it.finishDate > it.deadline) {
        rows.push({ type: '超期完成', code: it.code, name: it.name, reason: '完成 ' + it.finishDate + ' > 截止 ' + it.deadline, deadline: it.deadline });
      }
    });
    if (!rows.length) {
      box.innerHTML = '<div class="sim-risk-ok">没有超期或无法排产的作业</div>';
      return;
    }
    box.innerHTML = '<div class="table-wrap"><table class="grid"><thead><tr>'
      + '<th>类型</th><th>编码</th><th>名称</th><th>原因</th><th>截止日</th></tr></thead><tbody>'
      + rows.slice(0, 200).map(function (r) {
        return '<tr class="row-overdue"><td><span class="tag tag-red">' + esc(r.type) + '</span></td>'
          + '<td class="code">' + esc(r.code) + '</td><td>' + esc(r.name) + '</td>'
          + '<td>' + esc(r.reason) + '</td><td>' + esc(r.deadline || '—') + '</td></tr>';
      }).join('')
      + '</tbody></table></div>';
  }

  /* ---------------- 主流程 ---------------- */
  function datesOf() {
    var arr = [];
    for (var i = 0; i < state.cfg.days; i++) arr.push(addDays(state.cfg.start, i));
    return arr;
  }
  function rebuild() {
    populateMonthOptions();
    var dates = datesOf();
    var pool = state.mode === 'plan' ? itemsFromPlan() : itemsFromOrders();
    state.fin = buildBlock(pool.fin, state.cfg.hoursFin, dates);
    state.semi = buildBlock(pool.semi, state.cfg.hoursSemi, dates);
    renderKpi(state.fin, 'fin'); renderKpi(state.semi, 'semi');
    renderGantt(state.fin, 'fin'); renderGantt(state.semi, 'semi');
    renderDetail(state.fin, 'fin'); renderDetail(state.semi, 'semi');
    renderRisk(state.fin, 'fin'); renderRisk(state.semi, 'semi');
  }

  function readParams() {
    var s = $('#sim-start').value;
    var d = +$('#sim-days').value;
    var hf = +$('#sim-hours-fin').value;
    var hs = +$('#sim-hours-semi').value;
    var hm = +$('#sim-hours-manual').value;
    if (!s) { toast('请选择起始日期', 'warn'); return false; }
    if (!(d >= 1)) { toast('推演天数需不小于 1', 'warn'); return false; }
    if (!(hf > 0) || !(hs > 0) || !(hm > 0)) { toast('每日工时需大于 0', 'warn'); return false; }
    state.cfg.start = s;
    state.cfg.days = Math.min(90, Math.round(d));
    state.cfg.hoursFin = hf;
    state.cfg.hoursSemi = hs;
    state.cfg.hoursManual = hm;
    state.cfg.incChange = !!$('#sim-inc-change').checked;
    state.cfg.incPick = !!$('#sim-inc-pick').checked;
    state.cfg.simMonth = ($('#sim-month') && $('#sim-month').value) ? $('#sim-month').value : 'all';
    return true;
  }

  function run() {
    if (!readParams()) return;
    saveCfg().then(function () { return loadAll(); }).then(function () {
      rebuild();
      toast('已按「' + (state.mode === 'plan' ? '月计划剩余' : '待生产订单') + '」重新推演', 'ok');
    }).catch(function (e) { toast('推演失败：' + (e.message || e), 'err'); });
  }

  /* ---------------- 对外 ---------------- */
  function init() {
    if (state.bound) return state.cfgReady || Promise.resolve();
    state.bound = true;
    state.cfgReady = loadCfg().then(renderParams);

    var runBtn = $('#sim-run');
    if (runBtn) runBtn.addEventListener('click', run);

    var modeBox = $('#sim-mode');
    if (modeBox) {
      modeBox.addEventListener('click', function (e) {
        var b = e.target.closest('button[data-mode]');
        if (!b) return;
        state.mode = b.getAttribute('data-mode');
        renderParams();
        rebuild();
      });
    }

    var monthSel = $('#sim-month');
    if (monthSel) {
      monthSel.addEventListener('change', function () {
        state.cfg.simMonth = monthSel.value || 'all';
        /* 月计划口径下切换月份立即重推演；订单口径下只保存偏好（下拉已禁用，不会触发） */
        saveCfg().then(function () {
          if (state.mode === 'plan') rebuild();
        }).catch(function (e) { toast('保存推演月份失败：' + (e.message || e), 'err'); });
      });
    }
    return state.cfgReady;
  }

  function render() {
    var box = document.getElementById('sched-tab-sim');
    if (box && box.hidden) return Promise.resolve();   /* 未切到该页签时不加载 */
    return init().then(loadAll).then(rebuild).catch(function (e) {
      toast('时间推演加载失败：' + (e.message || e), 'err');
    });
  }

  global.ScheduleSimView = { init: init, render: render, reload: function () { return loadAll().then(rebuild); }, state: state };
})(window);
