/* ============================================================
 * schedule-semi.js — 二期：半成品排产（独立一套）
 *   1. 需求测算：已确认月计划待产 × 单耗 − 半成品库存 − 半成品在途
 *      （口径与「半成品需求参考」一致）
 *   2. 产能：取「产能档案 → 半成品产能档案」中该形态已维护工段的
 *      实测值 / 借鉴值（单位 / 小时），产线沿用 L01~L05
 *   3. 排程：未来 N 天贪心填充，按产线累计工时
 *   4. 确认：生成半成品生产订单（fact_prod_order_semi）
 *   5. 完工：回写半成品每日实际产出（fact_output_daily_semi）
 * 数据表（v8）：fact_schedule_task_semi / fact_prod_order_semi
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
  function weekLabel(str) { return ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][new Date(str + 'T00:00:00').getDay()]; }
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

  /* ---------------- 生产线（与成品一致） ---------------- */
  var PRODUCTION_LINES = [
    { code: 'L01', name: '整粒香辛料分装线', seq: '①' },
    { code: 'L02', name: '粉碎与固态复合线', seq: '②' },
    { code: 'L03', name: '半固态（炒制/调配）线', seq: '③' },
    { code: 'L04', name: '液态调味料线', seq: '④' },
    { code: 'L05', name: '分装线', seq: '⑤' }
  ];
  function lineLabel(code) {
    var l = PRODUCTION_LINES.filter(function (x) { return x.code === code; })[0];
    return l ? (l.seq + ' ' + l.name) : (code || '');
  }
  function lineShort(code) {
    if (!code) return '';
    return 'L' + String(code).replace(/^L0?/, '');
  }

  /* ---------------- 状态 ---------------- */
  var state = {
    semiMaterials: [], semiMatMap: {}, allMatMap: {},
    semiSnapByCode: {}, finSnapByCode: {},
    plans: [], planMap: {}, boms: [], bomByCode: {},
    semiWs: [], semiCaps: [],
    tasks: [], orders: [], finProdOrders: [],
    cfg: { start: todayStr(), hours: 8, days: 3, batchMax: 0, incChange: true, incPick: true, confirmer: '' },
    demand: [], missing: [], dates: [], dayTasks: {}, used: {}, dayOverrides: {}, planRows: [],
    keyword: '', lineFilter: '', statusFilter: '', dayTab: '', dayFilter: 'confirmed',
    orderStatus: '', orderKeyword: '', expanded: {},
    bound: false, completeOrder: null, orderMode: '', batchDirty: false
  };

  /* ---------------- 配置读写 ---------------- */
  function loadCfg() {
    return DB.all('replenish_cfg').then(function (rows) {
      (rows || []).forEach(function (r) {
        var v = r.值;
        switch (r.参数键) {
          case 'semi_sched_start': if (v) state.cfg.start = String(v); break;
          case 'semi_sched_hours': if (+v > 0) state.cfg.hours = +v; break;
          case 'semi_sched_days': if (+v >= 1) state.cfg.days = +v; break;
          case 'semi_sched_batch_max': state.cfg.batchMax = +v || 0; break;
          case 'semi_sched_inc_change': state.cfg.incChange = String(v) !== '0'; break;
          case 'semi_sched_inc_pick': state.cfg.incPick = String(v) !== '0'; break;
          case 'semi_sched_confirmer': state.cfg.confirmer = String(v || ''); break;
        }
      });
    });
  }
  function saveCfg() {
    var ts = nowStr();
    return DB.bulkPut('replenish_cfg', [
      { 参数键: 'semi_sched_start', 值: state.cfg.start, 更新时间: ts },
      { 参数键: 'semi_sched_hours', 值: state.cfg.hours, 更新时间: ts },
      { 参数键: 'semi_sched_days', 值: state.cfg.days, 更新时间: ts },
      { 参数键: 'semi_sched_batch_max', 值: state.cfg.batchMax, 更新时间: ts },
      { 参数键: 'semi_sched_inc_change', 值: state.cfg.incChange ? '1' : '0', 更新时间: ts },
      { 参数键: 'semi_sched_inc_pick', 值: state.cfg.incPick ? '1' : '0', 更新时间: ts },
      { 参数键: 'semi_sched_confirmer', 值: state.cfg.confirmer, 更新时间: ts }
    ]);
  }

  /* ---------------- 数据加载 ---------------- */
  function loadAll() {
    return Promise.all([
      DB.all('material'), DB.all('stock'), DB.all('plan'), DB.all('bom'),
      DB.all('worksection_semi'), DB.all('capacity_semi'),
      DB.all('schedule_semi'), DB.all('prodorder_semi'), DB.all('prodorder')
    ]).then(function (r) {
      var mats = r[0] || [];
      state.allMatMap = {};
      mats.forEach(function (m) { state.allMatMap[m.物料编码] = m; });
      state.semiMaterials = mats.filter(function (m) { return m.库存属性 === '半成品'; });
      state.semiMatMap = {};
      state.semiMaterials.forEach(function (m) { state.semiMatMap[m.物料编码] = m; });

      /* 快照：成品（算月计划待产）与半成品（算库存）分开 */
      state.semiSnapByCode = {}; state.finSnapByCode = {};
      (r[1] || []).forEach(function (s) {
        var bag = s.库存类型 === '半成品' ? state.semiSnapByCode : (s.库存类型 === '成品' ? state.finSnapByCode : null);
        if (!bag) return;
        (bag[s.物料编码] = bag[s.物料编码] || []).push(s);
      });
      [state.semiSnapByCode, state.finSnapByCode].forEach(function (bag) {
        Object.keys(bag).forEach(function (c) {
          bag[c].sort(function (a, b) { return a.日期 < b.日期 ? -1 : (a.日期 > b.日期 ? 1 : 0); });
        });
      });

      state.plans = r[2] || [];
      state.planMap = {};
      state.plans.forEach(function (p) { state.planMap[p.月份 + '|' + p.物料编码] = p; });

      state.boms = (r[3] || []).filter(function (b) { return b.状态 === '已确认' || b.状态 === '已锁定'; });
      state.bomByCode = {};
      state.boms.forEach(function (b) { (state.bomByCode[b.成品编码] = state.bomByCode[b.成品编码] || []).push(b); });

      state.semiWs = (r[4] || []).filter(function (w) { return w.状态 !== '停用'; })
        .sort(function (a, b) { return (a.工段序号 || 0) - (b.工段序号 || 0); });
      state.semiCaps = r[5] || [];

      state.tasks = r[6] || [];
      state.orders = r[7] || [];
      state.finProdOrders = (r[8] || []).filter(function (o) { return o.状态 === '待生产'; });
    });
  }

  /* ---------------- 形态 / 产能（三键：子分类 / 产品形态 / 包装形式） ---------------- */
  function formKeyOf(m) {
    m = m || {};
    return [String(m['子分类(包装形态)'] || '').trim(), String(m.产品形态 || '').trim(), String(m.包装形式 || '').trim()].join(' / ');
  }
  function splitKey(key) {
    var p = String(key || '').split(' / ');
    return { sub: p[0] || '', form: p[1] || '', pack: p[2] || '' };
  }
  function keyComplete(key) {
    var f = splitKey(key);
    return !!(f.sub && f.form && f.pack);
  }
  function unitOf(code) {
    var m = state.semiMatMap[code] || {};
    return String(m.主单位 || '').trim() || '公斤';
  }

  /* 每小时产量解析：优先实测值，其次借鉴值；半成品单位应为 主单位/小时，出现「箱」标黄 */
  function parseRate(cap) {
    if (!cap) return null;
    var arr = [cap.实测值, cap.借鉴值];
    for (var i = 0; i < arr.length; i++) {
      var raw = arr[i];
      if (raw === '' || raw == null) continue;
      var s = String(raw);
      var mm = s.match(/([\d.]+)/);
      if (!mm || !(+mm[1] > 0)) continue;
      return { rate: +mm[1], raw: s, unitBad: /箱/.test(s), from: i === 0 ? '实测值' : '借鉴值' };
    }
    return null;
  }

  /* 取该半成品形态在产能矩阵中已维护、且工段存在的记录，按工段序号升序 */
  function capsOfForm(key) {
    var f = splitKey(key);
    return state.semiCaps.filter(function (c) {
      return c.子分类 === f.sub && c.产品形态 === f.form && c.包装形式 === f.pack;
    }).map(function (c) {
      var ws = state.semiWs.filter(function (w) { return w.工段编号 === c.工段编号; })[0] || null;
      return ws ? { cap: c, ws: ws } : null;
    }).filter(Boolean).sort(function (a, b) {
      return (a.ws.工段序号 || 0) - (b.ws.工段序号 || 0);
    });
  }

  /* 工时口径：单位工时 = 1 / 每小时产量（单位/小时） */
  function laborOf(key) {
    var out = {
      line: '', sectionCode: '', sectionName: '', deviceType: '',
      rate: 0, unitHours: 0, change: 0, pick: 0, from: '', raw: '',
      unitBad: '', missing: ''
    };
    if (!keyComplete(key)) { out.missing = '物料主数据缺少 子分类 / 产品形态 / 包装形式'; return out; }
    var cands = capsOfForm(key);
    if (!cands.length) { out.missing = '半成品产能矩阵未维护该形态的工段'; return out; }
    var hit = null, p = null;
    for (var i = 0; i < cands.length; i++) {
      p = parseRate(cands[i].cap);
      if (p) { hit = cands[i]; break; }
    }
    if (!hit) { out.missing = '半成品产能矩阵无有效每小时产量'; return out; }
    out.line = hit.ws.生产线 || '';
    out.sectionCode = hit.ws.工段编号 || '';
    out.sectionName = hit.ws.工段名称 || '';
    out.deviceType = String(hit.cap.设备类型 || hit.ws.设备类型 || '').trim();
    out.rate = p.rate;
    out.unitHours = 1 / p.rate;
    out.from = p.from; out.raw = p.raw;
    out.unitBad = p.unitBad ? ('每小时产量单位疑似不是主单位：' + p.raw) : '';
    out.change = +hit.cap.调试换线清场时间 || 0;
    out.pick = +hit.cap.领料时间 || 0;
    return out;
  }

  /* ---------------- 需求测算 ---------------- */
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
  /* 成品某月最后一条快照的月累计入库数量；无快照返回 null */
  function monthInQty(code, ym) {
    var rows = state.finSnapByCode[code] || [], hit = null;
    rows.forEach(function (s) { if (s.日期 >= ym + '-01' && s.日期 <= ym + '-31') hit = s; });
    return hit ? (+hit['入库数量'] || 0) : null;
  }
  function latestSemiSnap(code) {
    var list = state.semiSnapByCode[code] || [];
    return list.length ? list[list.length - 1] : null;
  }

  function buildDemand() {
    var months = coveredMonths();
    /* 半成品在途：已确认的半成品生产订单（待生产） */
    var pending = {};
    state.orders.forEach(function (o) {
      if (o.状态 !== '待生产') return;
      pending[o.半成品编码] = (pending[o.半成品编码] || 0) + (+o.计划数量 || 0);
    });
    /* 近期订单需求（仅用于优先级：成品待生产订单按单耗反推） */
    var orderNeed = {};
    state.finProdOrders.forEach(function (o) {
      (state.bomByCode[o.物料编码] || []).forEach(function (l) {
        orderNeed[l.半成品编码] = (orderNeed[l.半成品编码] || 0) + (+o.计划数量 || 0) * (+l.单耗 || 0);
      });
    });

    /* 顶层需求：覆盖月份内已确认月计划的待产数量（按成品汇总） */
    var roots = [], rootSeen = {};
    months.forEach(function (ym) {
      state.plans.forEach(function (p) {
        if (p.月份 !== ym || p.状态 !== '已确认') return;
        var planQty = +p.计划数量 || 0;
        if (planQty <= 0) return;
        var code = p.物料编码;
        var remain = Math.max(0, planQty - (monthInQty(code, ym) || 0));
        var r = rootSeen[code];
        if (!r) {
          var mat = state.allMatMap[code] || {};
          r = rootSeen[code] = { code: code, qty: 0, base: 0, planned: true, type: '成品', name: mat.物料名称 || '' };
          roots.push(r);
        }
        r.qty += remain;
        r.base = r.qty;
      });
    });

    /* 半成品库存：最新快照 */
    var stock = {};
    Object.keys(state.semiSnapByCode).forEach(function (c) {
      var st = latestSemiSnap(c);
      if (st) stock[c] = +st.数量 || 0;
    });

    var links = (typeof BomTree !== 'undefined' && BomTree.activeOnly) ? BomTree.activeOnly(state.boms) : [];
    function planOf(code, ctx) {
      if (typeof SemiBatch === 'undefined') return null;
      return SemiBatch.suggest(SemiBatch.paramsOf(state.semiMatMap[code] || {}), ctx);
    }
    var res = (typeof BomTree !== 'undefined' && BomTree.explode)
      ? BomTree.explode({
          links: links,
          roots: roots,
          stock: stock,
          pending: pending,
          isSemi: function (c) { return !!state.semiMatMap[c]; },
          nameOf: function (c) { return ((state.allMatMap[c] || {}).物料名称) || ''; },
          planOf: planOf
        })
      : { list: [] };

    var byCode = {};
    function slot(code) {
      if (!byCode[code]) {
        var m = state.semiMatMap[code] || {};
        byCode[code] = {
          code: code, name: m.物料名称 || '',
          sub: String(m['子分类(包装形态)'] || '').trim(), form: String(m.产品形态 || '').trim(), pack: String(m.包装形式 || '').trim(),
          key: formKeyOf(m), unit: unitOf(code),
          need: 0, sources: {}, stock: 0, hasStock: false, pending: pending[code] || 0,
          level: 0, cycle: false
        };
      }
      return byCode[code];
    }

    (res.list || []).forEach(function (it) {
      /* 建议生产量：按物料主数据的生产策略取整（跟单 / 补货点 / 外购），BomTree 已同步计算 */
      var sg = it.planInfo || { qty: it.plan || 0, surplus: 0, reason: '', buy: false };
      if (!(sg.qty > 0.0001)) return;   /* 库存/在途已覆盖，或补货点未触发、外购 */
      var r = slot(it.code);
      r.need = it.gross;
      r.netNeed = it.need;
      r.gap = round2(it.gap);
      r.suggestQty = sg.qty;
      r.surplus = sg.surplus;
      r.suggestReason = sg.reason;
      r.buy = sg.buy;
      r.qty = sg.qty;
      r.stock = it.stock;
      r.hasStock = it.hasStock;
      r.pending = it.pending;
      r.level = it.level;
      r.cycle = it.cycle;
      it.sources.forEach(function (s) {
        if (!(s.base > 0)) return;
        var src = r.sources[s.code] = r.sources[s.code] || {
          code: s.code, name: s.name || '', type: s.type || '成品', base: 0, use: s.use, qty: 0
        };
        src.base += s.base;
        src.qty += s.qty;
      });
    });

    var out = [];
    Object.keys(byCode).forEach(function (code) {
      var r = byCode[code];
      r.scheduled = 0;
      r.remaining = r.qty;
      var lab = laborOf(r.key);
      r.labor = lab;
      r.line = lab.line;
      r.rate = lab.rate;
      r.unitHours = lab.unitHours;
      r.sectionCode = lab.sectionCode;
      r.sectionName = lab.sectionName;
      r.deviceType = lab.deviceType;
      r.unitBad = lab.unitBad;
      r.setupHours = ((state.cfg.incChange ? lab.change : 0) + (state.cfg.incPick ? lab.pick : 0)) / 60;
      r.batches = state.cfg.batchMax > 0 ? Math.max(1, Math.ceil(r.qty / state.cfg.batchMax)) : 1;
      r.hours = r.qty * r.unitHours + r.batches * r.setupHours;
      /* 优先级：被已确认成品生产订单需要的排前 */
      var on = orderNeed[code] || 0;
      r.orderNeed = on;
      r.priority = (on > 0 && on > (r.stock - r.pending)) ? 1 : 2;
      r.sourceText = '月计划';
      out.push(r);
    });

    out.sort(function (a, b) {
      if (a.priority !== b.priority) return a.priority - b.priority;
      if (b.gap !== a.gap) return b.gap - a.gap;
      return a.code < b.code ? -1 : a.code > b.code ? 1 : 0;
    });
    return out;
  }

  /* ---------------- 排程（贪心） ---------------- */
  function taskKey(date, code) { return date + '|' + code; }

  function computePlan() {
    var dates = [];
    for (var i = 0; i < state.cfg.days; i++) dates.push(addDays(state.cfg.start, i));
    var used = {}, dayTasks = {}, byKey = {};
    dates.forEach(function (d) { dayTasks[d] = {}; });

    /* 已确认任务先占产能 */
    state.tasks.forEach(function (t) {
      if (t.状态 !== '已确认' || dates.indexOf(t.排产日期) < 0) return;
      var k = t.排产日期 + '|' + t.生产线;
      used[k] = (used[k] || 0) + (+t.所需工时 || 0);
      (dayTasks[t.排产日期][t.生产线] = dayTasks[t.排产日期][t.生产线] || []).push({
        date: t.排产日期, line: t.生产线, code: t.半成品编码,
        qty: +t.计划数量 || 0, hours: +t.所需工时 || 0,
        unitHours: +t.单件工时 || 0, setupHours: 0,
        priority: +t.优先级 || 9, source: t.来源 || '',
        sectionCode: t.工段编号 || '', sectionName: t.工段名称 || '',
        deviceType: t.设备类型 || '', unit: t.单位 || '',
        name: (state.semiMatMap[t.半成品编码] || {}).物料名称 || '',
        status: '已确认'
      });
      byKey[taskKey(t.排产日期, t.半成品编码)] = t;
    });

    var remaining = {};
    state.demand.forEach(function (r) { remaining[r.code] = r.qty; });
    var maxHours = state.cfg.hours;
    var codeStarted = {};

    dates.forEach(function (d) {
      state.demand.forEach(function (r) {
        var left = remaining[r.code] || 0;
        if (left <= 0) return;
        if (!r.line || !r.unitHours) return;
        var k = d + '|' + r.line;
        var free = maxHours - (used[k] || 0);
        if (free <= 0.0001) return;
        if (byKey[taskKey(d, r.code)]) return;
        var firstChunk = !codeStarted[r.code];
        var setup = r.setupHours || 0;
        var allow = free - (firstChunk ? setup : 0);
        if (allow <= 0.0001) return;
        var qtyFit = Math.floor(allow / r.unitHours);
        if (qtyFit < 1) return;
        var qty = Math.min(left, qtyFit);
        var hours = qty * r.unitHours + (firstChunk ? setup : 0);
        var task = {
          date: d, line: r.line, code: r.code, qty: qty, hours: hours,
          unitHours: r.unitHours, setupHours: setup,
          priority: r.priority, source: r.sourceText,
          sectionCode: r.sectionCode, sectionName: r.sectionName,
          deviceType: r.deviceType, unit: r.unit, name: r.name,
          status: '建议'
        };
        (dayTasks[d][r.line] = dayTasks[d][r.line] || []).push(task);
        used[k] = (used[k] || 0) + hours;
        remaining[r.code] = left - qty;
        r.scheduled += qty;
        codeStarted[r.code] = true;
      });
    });

    state.demand.forEach(function (r) { r.remaining = Math.max(0, r.qty - r.scheduled); });
    state.planRows = [];
    dates.forEach(function (d) {
      PRODUCTION_LINES.forEach(function (l) {
        (dayTasks[d][l.code] || []).forEach(function (t) { state.planRows.push(t); });
      });
    });
    state.dates = dates;
    state.used = used;
    state.dayTasks = dayTasks;
    if (!state.dayTab || dates.indexOf(state.dayTab) < 0) state.dayTab = dates[0] || '';
  }

  /* ---------------- 刷新 ---------------- */
  function refresh() {
    state.demand = buildDemand();
    state.missing = state.demand.filter(function (r) { return !!r.labor.missing; }).map(function (r) {
      return { code: r.code, name: r.name, key: r.key, gap: r.gap, reason: r.labor.missing + (r.unitBad ? '；' + r.unitBad : '') };
    });
    computePlan();
    renderParams();
    renderKpi();
    renderDemand();
    renderDayTabsTop();
    renderSuggestions();
    renderDay();
    renderOrders();
    renderMissing();
  }

  /* ---------------- 渲染：参数 / KPI ---------------- */
  function renderParams() {
    var el;
    if ((el = $('#ss-start'))) el.value = state.cfg.start;
    if ((el = $('#ss-hours'))) el.value = state.cfg.hours;
    if ((el = $('#ss-days'))) el.value = state.cfg.days;
    if ((el = $('#ss-batch-max'))) el.value = state.cfg.batchMax || '';
    if ((el = $('#ss-inc-change'))) el.checked = !!state.cfg.incChange;
    if ((el = $('#ss-inc-pick'))) el.checked = !!state.cfg.incPick;
    if ((el = $('#ss-confirmer'))) el.value = state.cfg.confirmer || '';
  }

  function renderKpi() {
    var pendingRows = state.demand.filter(function (r) { return r.remaining > 0.0001; });
    var qty = pendingRows.reduce(function (s, r) { return s + r.remaining; }, 0);
    var hours = state.planRows.reduce(function (s, t) { return s + (+t.hours || 0); }, 0);
    var unmapped = state.demand.filter(function (r) { return !!r.labor.missing; }).length;
    var set = function (id, v) { var el = document.getElementById(id); if (el) el.textContent = v; };
    set('ss-kpi-sku', pendingRows.length);
    set('ss-kpi-qty', fmtNum(qty));
    set('ss-kpi-hours', fmtNum(round2(hours)));
    set('ss-kpi-unmapped', unmapped);
  }

  /* ---------------- 渲染：需求清单 ---------------- */
  function priBadge(p) {
    if (p === 1) return '<span class="repl-badge urgent">近单缺料</span>';
    return '<span class="repl-badge warn">月计划</span>';
  }

  function demandMatches(r) {
    var kw = state.keyword.toLowerCase();
    if (kw) {
      var hay = [r.code, r.name, r.sub, r.form, r.pack, r.key].join(' ').toLowerCase();
      if (hay.indexOf(kw) < 0) return false;
    }
    if (state.lineFilter && r.line !== state.lineFilter) return false;
    if (state.statusFilter === 'pending' && !(r.remaining > 0.0001)) return false;
    if (state.statusFilter === 'done' && r.remaining > 0.0001) return false;
    if (state.statusFilter === 'unmapped' && !r.labor.missing) return false;
    return true;
  }

  function renderDemand() {
    var tb = $('#ss-demand-table tbody');
    if (!tb) return;
    var rows = state.demand.filter(demandMatches);
    if (!state.demand.length) {
      tb.innerHTML = '<tr><td colspan="17" class="empty">' + emptyDemandTip() + '</td></tr>';
      return;
    }
    if (!rows.length) {
      tb.innerHTML = '<tr><td colspan="17" class="empty">当前筛选下没有匹配的半成品</td></tr>';
      return;
    }
    var html = '';
    rows.forEach(function (r) {
      var open = !!state.expanded[r.code];
      var lineTxt = r.line ? lineShort(r.line) : '<span class="muted">未配置</span>';
      var rateTxt = r.rate ? (fmtNum(r.rate) + ' ' + esc(r.unit) + '/h') : '<span class="muted">—</span>';
      html += '<tr data-code="' + esc(r.code) + '">'
        + '<td>' + priBadge(r.priority) + '</td>'
        + '<td class="code">' + esc(r.code) + '</td>'
        + '<td>' + esc(r.name) + '</td>'
        + '<td><div>' + esc(r.sub) + ' · ' + esc(r.form) + '</div><div class="muted">' + esc(r.pack) + '</div></td>'
        + '<td class="num">' + fmtNum(r.need) + ' <span class="muted">' + esc(r.unit) + '</span></td>'
        + '<td class="num">' + (r.hasStock ? fmtNum(r.stock) : '<span class="muted">—</span>') + '</td>'
        + '<td class="num">' + (r.pending ? fmtNum(r.pending) : '—') + '</td>'
        + '<td class="num neg">' + fmtNum(r.gap) + '</td>'
        + '<td class="num">' + fmtNum(r.qty)
          + (r.qty < r.gap ? ' <span class="muted" title="建议生产量低于缺口：可能受最大库存或批量限制">⚠</span>' : '')
          + (r.surplus > 0 ? '<div class="muted" style="font-size:11px">结余 ' + fmtNum(r.surplus) + '</div>' : '')
          + (r.buy ? '<div class="muted" style="font-size:11px">外购</div>' : '') + '</td>'
        + '<td>' + lineTxt + '</td>'
        + '<td>' + esc(r.sectionCode || '—') + '</td>'
        + '<td>' + esc(r.deviceType || '手工生产组') + '</td>'
        + '<td class="num">' + rateTxt + (r.unitBad ? ' <span title="' + esc(r.unitBad) + '">⚠</span>' : '') + '</td>'
        + '<td class="num">' + fmtNum(round2(r.hours)) + '</td>'
        + '<td class="num">' + fmtNum(round2(r.scheduled)) + '</td>'
        + '<td class="num">' + fmtNum(round2(r.remaining)) + '</td>'
        + '<td><button class="btn btn-link btn-sm ss-detail-btn" data-code="' + esc(r.code) + '">' + (open ? '收起' : '详情') + '</button></td>'
        + '</tr>';
      if (open) {
        html += '<tr class="plan-detail-row"><td colspan="17"><div class="plan-detail">'
          + '<div class="plan-detail-left" style="flex:1 1 100%"><b>需求来源（' + Object.keys(r.sources).length + '）</b>'
          + sourceTable(r)
          + (r.labor.missing ? '<div class="muted" style="margin-top:6px">无法排产：' + esc(r.labor.missing) + '</div>' : '')
          + '</div></div></td></tr>';
      }
    });
    tb.innerHTML = html;
  }

  function sourceTable(r) {
    var list = Object.keys(r.sources).map(function (k) { return r.sources[k]; })
      .sort(function (a, b) { return b.qty - a.qty; });
    return '<div class="table-wrap" style="margin-top:8px"><table class="grid">'
      + '<thead><tr><th>类型</th><th>父项编码</th><th>父项名称</th>'
      + '<th class="num">父项基数</th><th class="num">单耗</th><th class="num">测算需求</th></tr></thead>'
      + '<tbody>' + list.map(function (s) {
        return '<tr><td><span class="tag ' + (s.type === '半成品' ? 'tag-blue' : 'tag-gray') + '">' + esc(s.type || '成品') + '</span></td>'
          + '<td class="code">' + esc(s.code) + '</td><td>' + esc(s.name) + '</td>'
          + '<td class="num">' + fmtNum(s.base) + '</td>'
          + '<td class="num">' + (s.use == null ? '<span class="muted">待补充</span>' : fmtNum(s.use)) + '</td>'
          + '<td class="num">' + fmtNum(s.qty) + ' ' + esc(r.unit) + '</td></tr>';
      }).join('') + '</tbody></table></div>';
  }

  function emptyDemandTip() {
    if (!state.semiMaterials.length) return '暂无「库存属性=半成品」物料，请先在物料主数据中维护';
    if (!state.boms.length) return '暂无「已确认/已锁定」的半成品对应关系，请先到「半成品」页维护单耗';
    return '覆盖日期内没有可测算的半成品需求（需有已确认的月度生产计划，且扣除库存与在途后仍有缺口）';
  }

  /* ---------------- 渲染：日期 / 推荐清单 ---------------- */
  function dayStatus(date) {
    var list = state.tasks.filter(function (t) { return t.排产日期 === date; });
    return {
      suggested: list.filter(function (t) { return t.状态 === '建议'; }).length,
      confirmed: list.filter(function (t) { return t.状态 === '已确认'; }).length
    };
  }

  function renderDayTabsTop() {
    var tabs = $('#ss-day-tabs-top');
    if (!tabs) return;
    var dates = state.dates || [];
    if (!dates.length) { tabs.innerHTML = ''; return; }
    tabs.innerHTML = dates.map(function (d) {
      var st = dayStatus(d);
      var dot = st.suggested ? '●' : (st.confirmed ? '✓' : '');
      return '<button class="sched-day-tab-btn ' + (state.dayTab === d ? 'active' : '') + '" data-day="' + d + '">'
        + d.slice(5) + ' ' + weekLabel(d) + ' <span class="muted">' + dot + '</span></button>';
    }).join('');
  }

  function renderSuggestions() {
    var tb = $('#ss-suggest-table tbody');
    var foot = $('#ss-suggest-foot');
    if (!tb) return;
    var dates = state.dates || [];
    if (!dates.length || !state.dayTab) {
      tb.innerHTML = '<tr><td colspan="11" class="empty">暂无排产建议，请先点「生成/刷新排产建议」</td></tr>';
      if (foot) foot.innerHTML = '';
      return;
    }
    var dt = state.dayTasks[state.dayTab] || {};
    var all = [];
    PRODUCTION_LINES.forEach(function (l) {
      (dt[l.code] || []).forEach(function (t) { all.push(t); });
    });
    all.sort(function (a, b) { return (a.priority || 9) - (b.priority || 9); });
    if (!all.length) {
      tb.innerHTML = '<tr><td colspan="11" class="empty">' + state.dayTab + ' 暂无推荐排产 · 可点下方「手动补充产品」</td></tr>';
      if (foot) foot.innerHTML = '';
      return;
    }
    var html = '';
    all.forEach(function (t, i) {
      var r = state.demand.filter(function (x) { return x.code === t.code; })[0];
      var unit = t.unit || (r ? r.unit : '') || unitOf(t.code);
      var ov = state.dayOverrides[t.date + '|' + t.code];
      var qtyDisp = ov ? ov.qty : t.qty;
      var editable = t.status === '建议';
      html += '<tr data-code="' + esc(t.code) + '" data-date="' + esc(t.date) + '">'
        + '<td class="num">' + (i + 1) + '</td>'
        + '<td class="code">' + esc(t.code) + '</td>'
        + '<td>' + esc(t.name || (r ? r.name : '')) + '</td>'
        + '<td>' + esc(t.sectionCode || '—') + (t.sectionName ? ' <span class="muted">' + esc(t.sectionName) + '</span>' : '') + '</td>'
        + '<td>' + esc(t.deviceType || '手工生产组') + '</td>'
        + '<td class="num">' + fmtNum(r ? r.stock : 0) + '</td>'
        + '<td class="num">'
          + (editable
            ? '<button class="btn btn-sm ss-qty-minus" data-code="' + esc(t.code) + '" data-qty="' + qtyDisp + '" data-date="' + esc(t.date) + '" title="减少">-</button>'
              + '<input class="ss-qty-input" style="width:64px;text-align:right;padding:2px 4px;border:1px solid var(--border);border-radius:4px" type="number" min="0" step="1" value="' + qtyDisp + '" data-code="' + esc(t.code) + '" data-qty="' + qtyDisp + '" data-date="' + esc(t.date) + '">'
              + '<button class="btn btn-sm ss-qty-plus" data-code="' + esc(t.code) + '" data-qty="' + qtyDisp + '" data-date="' + esc(t.date) + '" title="增加">+</button>'
            : fmtNum(qtyDisp)) + ' <span class="muted">' + esc(unit) + '</span>'
        + '</td>'
        + '<td class="num">' + fmtNum(round2(t.hours)) + '</td>'
        + '<td>' + priBadge(t.priority) + '</td>'
        + '<td>' + (t.status === '已确认'
          ? '<span class="sched-status-confirmed">已确认</span>'
          : (ov ? '<span class="repl-badge warn">已调整</span>' : '<span class="repl-sync-tag pending">建议</span>'))
        + '</td>'
        + '<td>' + (editable
          ? '<button class="btn btn-sm btn-danger ss-remove-row" data-code="' + esc(t.code) + '" data-date="' + esc(t.date) + '">移除</button>'
          : '<span class="muted">—</span>')
        + '</td></tr>';
    });
    tb.innerHTML = html;

    var sugCount = all.filter(function (t) { return t.status === '建议'; }).length;
    var sugQty = all.filter(function (t) { return t.status === '建议'; }).reduce(function (s, t) {
      var ov = state.dayOverrides[t.date + '|' + t.code];
      return s + (ov && ov.qty != null ? ov.qty : t.qty);
    }, 0);
    var totalHours = all.reduce(function (s, t) { return s + (+t.hours || 0); }, 0);
    if (foot) {
      foot.innerHTML = '<div class="sched-suggest-foot">'
        + '<span class="muted">合计 ' + all.length + ' 条（已确认 ' + (all.length - sugCount) + ' · 建议 ' + sugCount + '） · ' + fmtNum(sugQty) + ' · ' + fmtNum(round2(totalHours)) + ' h</span>'
        + '<span>'
        + '<button class="btn btn-sm" id="ss-suggest-add">+ 手动补充产品</button> '
        + (sugCount ? '<button class="btn btn-primary btn-sm" id="ss-suggest-confirm">全部确定（' + sugCount + ' 条）</button>' : '')
        + '</span></div>';
    }
  }

  /* ---------------- 渲染：设备组卡片 ---------------- */
  function renderDay() {
    var body = $('#ss-day-body');
    if (!body) return;
    var dates = state.dates || [];
    var mode = state.dayFilter || 'confirmed';
    if (!dates.length && mode !== 'allPending') { body.innerHTML = ''; return; }

    var date = state.dayTab;
    var allTasks = [];
    if (mode === 'allPending') {
      state.orders.forEach(function (o) {
        if (o.状态 !== '待生产') return;
        allTasks.push({
          date: o.排产日期 || '', line: o.生产线 || '', code: o.半成品编码,
          qty: +o.计划数量 || 0, hours: 0, priority: 9, source: '排产',
          sectionCode: o.工段编号 || '', deviceType: o.设备组 || '', unit: o.单位 || unitOf(o.半成品编码),
          name: o.物料名称 || '', status: '已确认', orderId: o.id
        });
      });
    } else {
      var dt = state.dayTasks[date] || {};
      Object.keys(dt).forEach(function (lineCode) {
        (dt[lineCode] || []).forEach(function (t) { if (t.status === '建议') allTasks.push(t); });
      });
      state.orders.forEach(function (o) {
        if ((o.排产日期 || '') !== date) return;
        if (o.状态 !== '待生产' && o.状态 !== '已完工') return;
        allTasks.push({
          date: date, line: o.生产线 || '', code: o.半成品编码,
          qty: +o.计划数量 || 0, hours: 0, priority: 9, source: '排产',
          sectionCode: o.工段编号 || '', deviceType: o.设备组 || '', unit: o.单位 || unitOf(o.半成品编码),
          name: o.物料名称 || '', status: o.状态 === '已完工' ? '已完工' : '已确认', orderId: o.id
        });
      });
      if (mode === 'confirmed') allTasks = allTasks.filter(function (t) { return t.status === '已确认'; });
    }

    var groups = {};
    allTasks.forEach(function (t) {
      var key = t.deviceType || '手工生产组';
      if (t.line && key !== '手工生产组') key = lineLabel(t.line) + ' / ' + key;
      (groups[key] = groups[key] || []).push(t);
    });

    if (!Object.keys(groups).length) {
      var tip = mode === 'allPending'
        ? '暂无待生产的半成品订单'
        : (mode === 'confirmed'
          ? '该日暂无已确认的半成品排产（可切到「全部」看建议）'
          : '该日暂无半成品排产任务');
      body.innerHTML = '<div class="empty">' + tip + '</div>';
      return;
    }

    var cards = '';
    Object.keys(groups).forEach(function (gkey) {
      var list = groups[gkey];
      var cls = gkey === '手工生产组' ? ' sched-manual-card' : '';
      cards += '<div class="sched-line-card' + cls + '">'
        + '<div class="sched-line-card-head"><b>' + esc(gkey) + '</b><span class="sched-load">' + list.length + ' SKU</span></div>'
        + '<table class="grid sched-day-group-table"><thead><tr>'
        + '<th class="code">物料编码</th><th>物料名称</th><th class="num">计划</th></tr></thead><tbody>'
        + list.map(function (t) {
          var ov = state.dayOverrides[t.date + '|' + t.code];
          var qtyDisp = ov ? ov.qty : t.qty;
          var unit = t.unit || unitOf(t.code);
          var tag = t.status === '已确认'
            ? '<span class="sched-status-confirmed">已确认</span>'
            : (ov ? '<span class="repl-badge warn">已调整</span>' : '<span class="repl-sync-tag pending">建议</span>');
          return '<tr><td class="code">' + esc(t.code) + '</td>'
            + '<td><span class="sched-name-cell" title="' + esc(t.name) + '"><span class="cell-ellipsis" style="max-width:100%">' + esc(t.name) + '</span>' + tag + '</span></td>'
            + '<td class="num">' + fmtNum(qtyDisp) + ' <span class="muted">' + esc(unit) + '</span></td></tr>';
        }).join('')
        + '</tbody></table></div>';
    });
    body.innerHTML = '<div class="sched-day-grid">' + cards + '</div>';
  }

  /* ---------------- 渲染：生产订单 ---------------- */
  function renderOrders() {
    var tb = $('#ss-order-table tbody');
    if (!tb) return;
    var kw = state.orderKeyword.toLowerCase();
    var list = state.orders.filter(function (o) {
      if (state.orderStatus && o.状态 !== state.orderStatus) return false;
      if (kw && (o.订单号 + ' ' + o.半成品编码 + ' ' + (o.批次号 || '') + ' ' + (o.物料名称 || '')).toLowerCase().indexOf(kw) < 0) return false;
      return true;
    }).sort(function (a, b) {
      var ad = a.排产日期 || '', bd = b.排产日期 || '';
      if (ad !== bd) return ad < bd ? 1 : -1;
      return (b.id || 0) - (a.id || 0);
    });
    if (!list.length) {
      tb.innerHTML = '<tr><td colspan="12" class="empty">暂无半成品生产订单（按天确定排产后自动生成）</td></tr>';
      return;
    }
    tb.innerHTML = list.map(function (o) {
      var unit = o.单位 || unitOf(o.半成品编码);
      var op = o.状态 === '待生产'
        ? '<button class="btn btn-sm ss-order-btn" data-id="' + o.id + '">编辑</button> '
          + '<button class="btn btn-primary btn-sm ss-order-btn" data-complete="' + o.id + '">完工录入</button>'
        : '<button class="btn btn-sm ss-order-btn" data-id="' + o.id + '">编辑</button>';
      return '<tr>'
        + '<td class="code">' + esc(o.订单号 || '—') + '</td>'
        + '<td>' + esc(o.排产日期 || '—') + '</td>'
        + '<td>' + esc(lineShort(o.生产线) || '—') + '</td>'
        + '<td class="code">' + esc(o.半成品编码 || '') + '</td>'
        + '<td>' + esc(o.物料名称 || '') + '</td>'
        + '<td class="num">' + fmtNum(o.计划数量) + ' <span class="muted">' + esc(unit) + '</span></td>'
        + '<td class="num">' + (o.状态 === '已完工' ? fmtNum(o.完工数量) : '—') + '</td>'
        + '<td>' + esc(o.批次号 || '—') + '</td>'
        + '<td>' + esc(o.班组 || '—') + '</td>'
        + '<td>' + esc(o.生产日期 || '—') + '</td>'
        + '<td>' + (o.状态 === '已完工'
          ? '<span class="repl-badge ok">已完工</span>'
          : '<span class="repl-badge warn">待生产</span>') + '</td>'
        + '<td>' + op + '</td></tr>';
    }).join('');
  }

  function renderMissing() {
    var panel = $('#ss-missing-panel');
    if (!panel) return;
    if (!state.missing.length) { panel.hidden = true; return; }
    panel.hidden = false;
    var cnt = $('#ss-missing-count');
    if (cnt) cnt.textContent = state.missing.length;
    var tb = $('#ss-missing-table tbody');
    if (!tb) return;
    tb.innerHTML = state.missing.map(function (x) {
      return '<tr><td class="code">' + esc(x.code) + '</td><td>' + esc(x.name) + '</td>'
        + '<td>' + esc(x.key) + '</td><td class="num">' + fmtNum(x.gap) + '</td>'
        + '<td>' + esc(x.reason) + '</td></tr>';
    }).join('');
  }

  /* ---------------- 交互：数量调整 / 移除 ---------------- */
  function findTask(date, code) {
    var dt = state.dayTasks[date] || {};
    var list = dt[lineByTask(date, code)] || [];
    return list.filter(function (t) { return t.code === code; })[0] || null;
  }
  function lineByTask(date, code) {
    var dt = state.dayTasks[date] || {};
    var found = '';
    Object.keys(dt).forEach(function (line) {
      (dt[line] || []).forEach(function (t) { if (t.code === code) found = line; });
    });
    return found;
  }

  function applyQtyOverride(date, code, newQty) {
    var task = findTask(date, code);
    if (!task) return;
    var r = state.demand.filter(function (x) { return x.code === code; })[0];
    var oldQty = task.qty;
    var oldHours = task.hours;
    var setup = r ? r.setupHours : 0;
    var newHours = newQty * (r ? r.unitHours : 0) + setup;
    state.used[date + '|' + task.line] = Math.max(0, (state.used[date + '|' + task.line] || 0) + (newHours - oldHours));
    task.qty = newQty;
    task.hours = newHours;
    if (newQty <= 0) {
      var list = state.dayTasks[date][task.line] || [];
      state.dayTasks[date][task.line] = list.filter(function (t) { return !(t.date === date && t.code === code); });
      state.dayOverrides[date + '|' + code] = { qty: 0 };
    } else {
      state.dayOverrides[date + '|' + code] = { qty: newQty };
    }
    if (r) {
      r.scheduled = Math.max(0, (r.scheduled || 0) + (newQty - oldQty));
      r.remaining = Math.max(0, r.qty - r.scheduled);
    }
    renderKpi(); renderDemand(); renderSuggestions(); renderDay();
  }

  function removeTaskRow(code, date) {
    var task = findTask(date, code);
    if (!task) { toast('未找到该排产任务', 'err'); return; }
    if (task.status !== '建议') { toast('已确认的任务不能移除', 'err'); return; }
    var r = state.demand.filter(function (x) { return x.code === code; })[0];
    if (r) {
      r.scheduled = Math.max(0, (r.scheduled || 0) - task.qty);
      r.remaining = Math.max(0, r.qty - r.scheduled);
    }
    state.used[date + '|' + task.line] = Math.max(0, (state.used[date + '|' + task.line] || 0) - (task.hours || 0));
    var list = state.dayTasks[date][task.line] || [];
    state.dayTasks[date][task.line] = list.filter(function (t) { return t.code !== code; });
    delete state.dayOverrides[date + '|' + code];
    toast('已移除 ' + code + ' 在 ' + date + ' 的排产', 'ok');
    renderKpi(); renderDemand(); renderSuggestions(); renderDay();
  }

  /* ---------------- 手动补充 ---------------- */
  function pickSuggestedTasks(date) {
    var dt = state.dayTasks[date] || {};
    var list = [];
    PRODUCTION_LINES.forEach(function (l) {
      (dt[l.code] || []).forEach(function (t) { if (t.status === '建议') list.push(t); });
    });
    list.sort(function (a, b) { return (+a.priority || 9) - (+b.priority || 9); });
    return list;
  }

  function openManualAdd() {
    if (!state.semiMaterials.length) { toast('暂无半成品物料主数据', 'warn'); return; }
    if (!state.dates || !state.dates.length) { toast('请先生成排产建议', 'warn'); return; }
    var html = '<div class="inline-form" id="ss-manual-form">'
      + '<label>日期* <select id="ss-ma-date">'
      + state.dates.map(function (d) {
        return '<option value="' + esc(d) + '"' + (d === state.dayTab ? ' selected' : '') + '>' + esc(d) + '（' + weekLabel(d) + '）</option>';
      }).join('') + '</select></label>'
      + '<label>数量* <input type="number" min="1" step="1" id="ss-ma-qty" value="100"></label>'
      + '<label class="ma-code-label">半成品（输入编码或名称搜索）*'
      + '<input type="text" id="ss-ma-search" autocomplete="off" placeholder="如 2001 或 五香粉">'
      + '<input type="hidden" id="ss-ma-code" value="">'
      + '<div class="combo-hint" id="ss-ma-hint">未选择</div>'
      + '<div class="combo-list" id="ss-ma-list"></div></label>'
      + '<div class="inline-form-actions">'
      + '<button class="btn btn-primary btn-sm" id="ss-ma-ok">确认添加</button> '
      + '<button class="btn btn-sm" id="ss-ma-cancel">取消</button></div></div>';
    $('#modal-title').textContent = '手动补充半成品排产';
    $('#modal-body').innerHTML = html;
    $('#modal-mask').hidden = false;

    var picked = '', activeIdx = -1, shown = [];
    function renderList(kw) {
      kw = String(kw || '').trim().toLowerCase();
      var pool = state.semiMaterials;
      if (kw) {
        pool = pool.filter(function (m) {
          return String(m.物料编码).toLowerCase().indexOf(kw) >= 0
            || String(m.物料名称 || '').toLowerCase().indexOf(kw) >= 0;
        });
      }
      shown = pool.slice(0, 60);
      activeIdx = -1;
      var list = $('#ss-ma-list');
      if (!shown.length) { list.innerHTML = '<div class="combo-empty">未匹配到半成品</div>'; return; }
      list.innerHTML = shown.map(function (m, i) {
        var lab = laborOf(formKeyOf(m));
        return '<div class="combo-item" data-idx="' + i + '" data-code="' + esc(m.物料编码) + '">'
          + '<span class="combo-item-code">' + esc(m.物料编码) + '</span>'
          + '<span class="combo-item-name">' + esc(m.物料名称 || '') + '</span>'
          + '<span class="combo-item-line">' + esc(lab.sectionCode ? (lab.sectionCode + ' ' + lineShort(lab.line)) : '未配置产能') + '</span></div>';
      }).join('') + (pool.length > shown.length ? '<div class="combo-more">仅显示前 ' + shown.length + ' 条，请继续输入缩小范围</div>' : '');
    }
    function pick(code) {
      var m = state.semiMatMap[code];
      if (!m) return;
      picked = code;
      $('#ss-ma-code').value = code;
      $('#ss-ma-search').value = code + ' ' + (m.物料名称 || '');
      var lab = laborOf(formKeyOf(m));
      $('#ss-ma-hint').innerHTML = '已选：<b>' + esc(m.物料名称 || '') + '</b> · 工段 ' + esc(lab.sectionCode || '未配置')
        + (lab.missing ? ' <span class="neg">（' + esc(lab.missing) + '）</span>' : '');
      $('#ss-ma-list').innerHTML = '';
    }
    var searchEl = $('#ss-ma-search');
    searchEl.addEventListener('input', function () {
      picked = ''; $('#ss-ma-code').value = ''; $('#ss-ma-hint').textContent = '未选择';
      renderList(this.value);
    });
    searchEl.addEventListener('keydown', function (e) {
      var items = $all('#ss-ma-list .combo-item');
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        if (!items.length) { renderList(''); items = $all('#ss-ma-list .combo-item'); }
        if (!items.length) return;
        activeIdx = e.key === 'ArrowDown' ? Math.min(items.length - 1, activeIdx + 1) : Math.max(0, activeIdx - 1);
        items.forEach(function (el, i) { el.classList.toggle('active', i === activeIdx); });
        if (items[activeIdx].scrollIntoView) items[activeIdx].scrollIntoView({ block: 'nearest' });
      } else if (e.key === 'Enter') {
        if (activeIdx >= 0 && items[activeIdx]) { e.preventDefault(); pick(items[activeIdx].getAttribute('data-code')); }
        else if (shown.length === 1) { e.preventDefault(); pick(shown[0].物料编码); }
      }
    });
    $('#ss-ma-list').addEventListener('click', function (e) {
      var it = e.target.closest('.combo-item');
      if (it) pick(it.getAttribute('data-code'));
    });
    $('#ss-ma-cancel').onclick = function () { $('#modal-mask').hidden = true; };
    $('#ss-ma-ok').onclick = function () {
      var date = $('#ss-ma-date').value;
      var qty = Math.round((+$('#ss-ma-qty').value || 0) * 100) / 100;
      if (!picked) { toast('请先输入并选择半成品', 'warn'); return; }
      if (!(qty > 0)) { toast('数量需大于 0', 'warn'); return; }
      if (addManualTask(date, picked, qty)) $('#modal-mask').hidden = true;
    };
    renderList('');
    searchEl.focus();
  }

  function addManualTask(date, code, qty) {
    var lab = laborOf(formKeyOf(state.semiMatMap[code] || {}));
    if (!lab.line) { toast('无法排产：' + (lab.missing || '未配置产线'), 'err'); return false; }
    if (!lab.unitHours) { toast('无法排产：产能为 0', 'err'); return false; }
    var setupHours = ((state.cfg.incChange ? lab.change : 0) + (state.cfg.incPick ? lab.pick : 0)) / 60;
    var list = (state.dayTasks[date] = state.dayTasks[date] || {});
    (list[lab.line] = list[lab.line] || []);
    var exist = list[lab.line].filter(function (t) { return t.code === code; })[0];
    if (exist) {
      toast('当天已有该半成品排产，已合并数量', 'warn');
      exist.qty = round2((exist.qty || 0) + qty);
      exist.hours = round2(exist.qty * (exist.unitHours || lab.unitHours) + (exist.setupHours != null ? exist.setupHours : setupHours));
    } else {
      list[lab.line].push({
        date: date, line: lab.line, code: code, qty: qty,
        hours: round2(qty * lab.unitHours + setupHours),
        unitHours: lab.unitHours, setupHours: setupHours,
        priority: 9, source: '手动补充',
        sectionCode: lab.sectionCode, sectionName: lab.sectionName,
        deviceType: lab.deviceType, unit: unitOf(code),
        name: (state.semiMatMap[code] || {}).物料名称 || '',
        status: '建议'
      });
    }
    state.used[date + '|' + lab.line] = list[lab.line].reduce(function (s, t) { return s + (+t.hours || 0); }, 0);
    var r = state.demand.filter(function (x) { return x.code === code; })[0];
    if (r) { r.scheduled = round2((r.scheduled || 0) + qty); r.remaining = Math.max(0, round2(r.qty - r.scheduled)); }
    toast('已添加 ' + code + ' ' + qty + ' 到 ' + date, 'ok');
    renderKpi(); renderDemand(); renderSuggestions(); renderDay();
    return true;
  }

  /* ---------------- 确认：落库 + 生成订单 ---------------- */
  function persistTasksToSchedule(tasks) {
    var ts = nowStr();
    var rows = tasks.map(function (t) {
      var m = state.semiMatMap[t.code] || {};
      return {
        排产日期: t.date, 半成品编码: t.code, 物料名称: m.物料名称 || '',
        子分类: String(m['子分类(包装形态)'] || '').trim(),
        产品形态: String(m.产品形态 || '').trim(),
        包装形式: String(m.包装形式 || '').trim(),
        单位: unitOf(t.code),
        生产线: t.line, 工段编号: t.sectionCode || '', 工段名称: t.sectionName || '',
        设备组: t.deviceType || '',
        计划数量: round2(t.qty), 优先级: +t.priority || 9, 来源: t.source || '',
        单件工时: round2(t.unitHours || 0), 所需工时: round2(t.hours || 0),
        状态: '建议', 确认人: '', 确认时间: '',
        创建时间: ts, 更新时间: ts
      };
    });
    var keys = rows.map(function (r) { return [r.排产日期, r.半成品编码]; });
    return Promise.all(keys.map(function (k) { return DB.del('schedule_semi', k); }))
      .then(function () { return DB.bulkPut('schedule_semi', rows); });
  }

  /* 联动半成品物料「计划补货数量」：确认 +计划 / 完工或撤销 -计划，≤0 置空 */
  function adjustReplenish(code, delta, reason) {
    if (!delta) return Promise.resolve();
    return DB.get('material', code).then(function (m) {
      if (!m) return;
      var cur = (m.计划补货数量 === '' || m.计划补货数量 == null) ? 0 : +m.计划补货数量;
      var next = round2(cur + delta);
      m.计划补货数量 = next > 0 ? next : '';
      return DB.put('material', m).then(function () {
        return DB.log({ 操作类型: '半成品计划补货联动', 详情: { 物料编码: code, 变更: delta, 结果: m.计划补货数量, 原因: reason || '' } });
      });
    });
  }
  function syncAppData() {
    if (!window.AppData) return Promise.resolve();
    return window.AppData.reload().then(function () { window.AppData.invalidate && window.AppData.invalidate(); });
  }

  function confirmTasks(date, tasks, confirmer, ts) {
    var prefix = 'SPO-' + date.replace(/-/g, '') + '-';
    var max = 0;
    state.orders.forEach(function (o) {
      if (String(o.订单号 || '').indexOf(prefix) === 0) {
        var n = +String(o.订单号).slice(prefix.length) || 0;
        if (n > max) max = n;
      }
    });
    var seq = function (n) { var s = String(n); while (s.length < 3) s = '0' + s; return s; };
    var orders = tasks.map(function (t) {
      var m = state.semiMatMap[t.code] || {};
      return {
        订单号: prefix + seq(++max), 批次号: '',
        半成品编码: t.code, 物料名称: m.物料名称 || '',
        子分类: String(m['子分类(包装形态)'] || '').trim(),
        产品形态: String(m.产品形态 || '').trim(),
        包装形式: String(m.包装形式 || '').trim(),
        单位: unitOf(t.code),
        生产线: t.line, 工段编号: t.sectionCode || '', 工段名称: t.sectionName || '',
        设备组: t.deviceType || '',
        生产日期: '', 计划数量: round2(t.qty), 完工数量: '', 班组: '',
        类型: '生产', 状态: '待生产', 排产日期: date,
        单件工时: round2(t.unitHours || 0), 所需工时: round2(t.hours || 0),
        备注: '', 创建时间: ts, 完工时间: '', 修改记录: [],
        已记计划补货: true
      };
    });
    var confirmed = tasks.map(function (t) {
      return DB.get('schedule_semi', [t.date, t.code]).then(function (row) {
        if (!row) return;
        row.状态 = '已确认';
        row.确认人 = confirmer;
        row.确认时间 = ts;
        row.更新时间 = ts;
        return DB.put('schedule_semi', row);
      });
    });
    return Promise.all(confirmed)
      .then(function () { return DB.bulkPut('prodorder_semi', orders); })
      .then(function () {
        var byCode = {};
        orders.forEach(function (o) { byCode[o.半成品编码] = (byCode[o.半成品编码] || 0) + (+o.计划数量 || 0); });
        return Promise.all(Object.keys(byCode).map(function (code) {
          return adjustReplenish(code, byCode[code], '半成品排产确认 ' + date);
        }));
      })
      .then(syncAppData)
      .then(function () {
        return DB.log({ 操作类型: '半成品排产确认', 详情: { 日期: date, 任务数: tasks.length, 订单数: orders.length, 确认人: confirmer } });
      });
  }

  function confirmAllSuggestions() {
    var date = state.dayTab;
    var all = pickSuggestedTasks(date);
    if (!all.length) { toast(date + ' 没有可确定的建议任务', 'warn'); return; }
    var confirmer = String(state.cfg.confirmer || '').trim();
    if (!confirmer) { toast('请先在半成品排产参数中填写确认人', 'warn'); return; }
    if (!confirm('确定 ' + date + ' 全部 ' + all.length + ' 条半成品排产，并生成待生产订单？')) return;
    var ts = nowStr();
    persistTasksToSchedule(all)
      .then(function () { return confirmTasks(date, all, confirmer, ts); })
      .then(function () { return loadAll(); })
      .then(function () {
        refresh();
        toast('已确定 ' + all.length + ' 条半成品排产，生成待生产订单', 'ok');
      })
      .catch(function (e) { toast('确定失败：' + (e.message || e), 'err'); console.error(e); });
  }

  /* ---------------- 订单：编辑 / 完工 / 删除 ---------------- */
  function findOrder(id) {
    return state.orders.filter(function (o) { return String(o.id) === String(id); })[0] || null;
  }
  function suggestBatch(code, date, team) {
    var d = String(date || todayStr()).replace(/-/g, '');
    var t = String(team || '').trim().toUpperCase();
    return String(code || '') + '-' + d + t;
  }

  function openOrder(id, mode) {
    var o = findOrder(id);
    if (!o) { toast('订单不存在', 'err'); return; }
    state.completeOrder = o;
    state.orderMode = mode;
    state.batchDirty = mode === 'edit' && !!o.批次号;
    var unit = o.单位 || unitOf(o.半成品编码);
    var isView = mode === 'view';
    var isComplete = mode === 'complete';
    var baseDate = o.投料日期 || o.排产日期 || todayStr();
    var html = '<div class="inline-form ss-order-form">'
      + '<label>订单号 <input type="text" id="ss-o-no" readonly value="' + esc(o.订单号 || '') + '" style="background:#f1f5f9"></label>'
      + '<label>半成品 <input type="text" id="ss-o-mat" readonly value="' + esc((o.半成品编码 || '') + ' ' + (o.物料名称 || '')) + '" style="background:#f1f5f9"></label>'
      + '<label>计划数量(' + esc(unit) + ') <input type="number" min="0" step="1" id="ss-o-plan" value="' + (o.计划数量 == null ? '' : o.计划数量) + '"></label>'
      + '<label>完工数量(' + esc(unit) + ') <input type="number" min="0" step="1" id="ss-o-qty" value="' + (o.完工数量 == null ? '' : o.完工数量) + '"></label>'
      + '<label>生产日期 <input type="date" id="ss-o-date" value="' + esc(isComplete ? todayStr() : (o.生产日期 || '')) + '"></label>'
      + '<label>班组（1~2 个大写字母） <input type="text" id="ss-o-team" maxlength="2" value="' + esc(o.班组 || '') + '"></label>'
      + '<label>批次号 <input type="text" id="ss-o-batch" value="' + esc(o.批次号 || (isView ? '' : suggestBatch(o.半成品编码, isComplete ? todayStr() : baseDate, o.班组 || ''))) + '"></label>'
      + '<label>备注 <input type="text" id="ss-o-remark" maxlength="80" value="' + esc(o.备注 || '') + '"></label>'
      + '<div class="inline-form-actions">'
      + (isView ? '' : '<button class="btn btn-primary btn-sm" id="ss-o-save">' + (isComplete ? '保存完工' : '保存') + '</button> ')
      + (mode === 'edit' ? '<button class="btn btn-danger-sm" id="ss-o-del">删除订单</button> ' : '')
      + '<button class="btn btn-sm" id="ss-o-cancel">关闭</button>'
      + '</div></div>';
    $('#modal-title').textContent = isView ? '半成品生产订单（已完工）' : (isComplete ? '半成品完工录入' : '编辑半成品订单');
    $('#modal-body').innerHTML = html;
    $('#modal-mask').hidden = false;

    if (isView) {
      $all('#modal-body input').forEach(function (el) { el.disabled = true; });
    }
    var dateEl = $('#ss-o-date');
    var planEl = $('#ss-o-plan');
    if (isComplete) {
      planEl.disabled = true;
      dateEl.disabled = false;
      if ($('#ss-o-qty')) $('#ss-o-qty').disabled = false;
    } else if (mode === 'edit') {
      /* 已完工订单只读计划数量，避免完工后再改计划导致补货数量重复联动 */
      planEl.disabled = o.状态 === '已完工';
      if ($('#ss-o-qty')) $('#ss-o-qty').disabled = true;
    }
    var cancel = $('#ss-o-cancel');
    if (cancel) cancel.onclick = function () { $('#modal-mask').hidden = true; };
    var save = $('#ss-o-save');
    if (save) save.onclick = function () { saveOrder(o, mode); };
    var del = $('#ss-o-del');
    if (del) del.onclick = function () { deleteOrder(o); };

    /* 批次号随班组/生产日期联动 */
    if (!isView) {
      var teamEl = $('#ss-o-team'), batchEl = $('#ss-o-batch');
      function syncBatch() {
        if (!batchEl || state.batchDirty) return;
        batchEl.value = suggestBatch(o.半成品编码, dateEl.value || baseDate, teamEl.value);
      }
      if (teamEl) teamEl.addEventListener('input', syncBatch);
      if (dateEl) dateEl.addEventListener('change', function () { state.batchDirty = false; syncBatch(); });
      if (batchEl) batchEl.addEventListener('input', function () { state.batchDirty = true; });
    }
  }

  function saveOrder(o, mode) {
    var date = $('#ss-o-date').value;
    var team = String($('#ss-o-team').value || '').trim().toUpperCase();
    var batch = String($('#ss-o-batch').value || '').trim();
    var remark = $('#ss-o-remark').value.trim();
    if (team && !/^[A-Z]{1,2}$/.test(team)) { toast('班组请填写 1~2 个大写英文字母', 'err'); return; }
    if (!batch) { toast('请填写批次号', 'err'); return; }
    var dup = state.orders.filter(function (x) { return x.id !== o.id && x.批次号 === batch && x.半成品编码 === o.半成品编码; });
    if (dup.length) { toast('批次号「' + batch + '」在该半成品下已存在', 'err'); return; }

    if (mode === 'edit') {
      var planQty = +$('#ss-o-plan').value;
      if (!(planQty > 0)) { toast('计划数量需为正数', 'err'); return; }
      var planDiff = round2(planQty - (+o.计划数量 || 0));
      var task = o.已记计划补货 && planDiff !== 0
        ? adjustReplenish(o.半成品编码, planDiff, '编辑半成品订单 ' + (o.订单号 || ''))
        : Promise.resolve();
      var rec = Object.assign({}, o, {
        计划数量: planQty, 班组: team, 批次号: batch, 备注: remark,
        单件工时: o.单件工时, 所需工时: round2(planQty * (+o.单件工时 || 0))
      });
      task.then(function () { return DB.put('prodorder_semi', rec); })
        .then(function () { return DB.log({ 操作类型: '半成品订单编辑', 详情: { 订单号: o.订单号, 计划数量: planQty, 班组: team, 批次号: batch } }); })
        .then(function () { return loadAll(); })
        .then(function () { refresh(); $('#modal-mask').hidden = true; toast('订单已保存', 'ok'); })
        .catch(function (e) { toast('保存失败：' + (e.message || e), 'err'); });
      return;
    }

    /* 完工录入 */
    var qty = +$('#ss-o-qty').value;
    if (!(qty >= 0)) { toast('完工数量需为不小于 0 的数字', 'err'); return; }
    if (!date) { toast('请选择生产日期', 'err'); return; }
    var ts = nowStr();
    var rec = Object.assign({}, o, {
      完工数量: round2(qty), 生产日期: date, 班组: team, 批次号: batch, 备注: remark,
      状态: '已完工', 完工时间: ts,
      修改记录: (o.修改记录 || []).concat([{ 时间: ts, 内容: '完工录入：数量 ' + qty + '，日期 ' + date + '，班组 ' + (team || '—') + '，批次号 ' + batch }])
    });
    var outRow = null;
    if (o.工段编号) {
      /* 三键以物料主数据为准（旧订单可能只存了旧字段，避免写入缺包装形式的产出记录） */
      var om = state.semiMatMap[o.半成品编码] || {};
      outRow = {
        日期: date, 工段编号: o.工段编号,
        子分类: String(om['子分类(包装形态)'] || o.子分类 || '').trim(),
        产品形态: String(om.产品形态 || o.产品形态 || '').trim(),
        包装形式: String(om.包装形式 || o.包装形式 || '').trim(),
        物料编码: o.半成品编码,
        产出数量: round2(qty),
        生产时间: round2(qty * (+o.单件工时 || 0)),
        换产清洗次数: 0,
        备注: '生产订单完工自动写入 ' + (o.订单号 || '')
      };
    }
    DB.put('prodorder_semi', rec)
      .then(function () { if (outRow) return DB.put('output_semi', outRow); })
      .then(function () {
        if (!o.已记计划补货) return;
        return adjustReplenish(o.半成品编码, -(+o.计划数量 || 0), '半成品订单完工 ' + (o.订单号 || ''));
      })
      .then(syncAppData)
      .then(function () {
        return DB.log({ 操作类型: '半成品订单完工', 详情: { 订单号: o.订单号, 半成品编码: o.半成品编码, 完工数量: qty, 批次号: batch, 班组: team, 生产日期: date, 自动写入产出: !!outRow } });
      })
      .then(function () { return loadAll(); })
      .then(function () {
        refresh();
        $('#modal-mask').hidden = true;
        toast('完工已保存，批次号 ' + batch + (outRow ? '；已写入半成品实际产出' : '（未写产出：缺工段编号）'), 'ok');
      })
      .catch(function (e) { toast('完工保存失败：' + (e.message || e), 'err'); });
  }

  function deleteOrder(o) {
    var isDone = o.状态 === '已完工';
    var doneQty = isDone ? (+o.完工数量 || 0) : 0;
    var tip = isDone
      ? '确认删除已完工订单 ' + (o.订单号 || '') + '？\n\n删除后将：\n'
        + '· 该订单及批次号一并删除\n'
        + '· 同步删除完工时自动写入的半成品实际产出（如有' + (doneQty ? '，完工数量 ' + fmtNum(doneQty) : '') + '）\n'
        + '· 对应排产任务回到「建议」状态\n'
        + '· 半成品计划补货数量回补 ' + fmtNum(o.计划数量 || 0)
      : '确认删除订单 ' + (o.订单号 || '') + '？\n\n删除后将：\n· 该订单不再生产\n'
        + '· 对应排产任务回到「建议」状态\n· 半成品计划补货数量扣回 ' + fmtNum(o.计划数量 || 0);
    if (!window.confirm(tip)) return;

    var removedOut = 0;
    var delOutput = Promise.resolve(0);
    if (isDone && o.订单号) {
      var autoRemark = '生产订单完工自动写入 ' + o.订单号;
      delOutput = DB.deleteWhere('output_semi', function (r) {
        return r.物料编码 === o.半成品编码 && String(r.备注 || '') === autoRemark;
      });
    }

    delOutput
      .then(function (n) { removedOut = n || 0; return DB.del('prodorder_semi', o.id); })
      .then(function () {
        if (!o.已记计划补货) return;
        /* 待生产：撤销创建时的加量；已完工：撤销完工时的扣量，把需求补回来 */
        var delta = isDone ? (+o.计划数量 || 0) : -(+o.计划数量 || 0);
        return adjustReplenish(o.半成品编码, delta, (isDone ? '删除已完工半成品订单 ' : '删除半成品订单 ') + (o.订单号 || ''));
      })
      .then(function () {
        if (!o.排产日期) return;
        /* 同半成品同排产日期还有其它订单时，不重置排产任务，避免重复需求 */
        return DB.all('prodorder_semi').then(function (rows) {
          var still = (rows || []).some(function (r) {
            return r.排产日期 === o.排产日期 && r.半成品编码 === o.半成品编码;
          });
          if (still) return;
          return DB.get('schedule_semi', [o.排产日期, o.半成品编码]).then(function (row) {
            if (!row) return;
            row.状态 = '建议'; row.确认人 = ''; row.确认时间 = '';
            return DB.put('schedule_semi', row);
          });
        });
      })
      .then(function () {
        return DB.log({
          操作类型: '半成品订单删除',
          详情: {
            订单号: o.订单号, 半成品编码: o.半成品编码, 计划数量: o.计划数量,
            完工数量: doneQty, 批次号: o.批次号 || '', 排产日期: o.排产日期,
            删除产出条数: removedOut, 说明: isDone ? '删除已完工订单' : '取消生产'
          }
        });
      })
      .then(function () { return loadAll(); })
      .then(function () {
        refresh();
        $('#modal-mask').hidden = true;
        toast(isDone ? '已删除完工订单，批次和自动产出已同步清除' : '订单已删除，排产任务恢复为建议', 'ok');
      })
      .catch(function (e) { toast('删除失败：' + (e.message || e), 'err'); });
  }

  /* ---------------- 参数读取 / 生成 ---------------- */
  function readParams() {
    var s = $('#ss-start').value;
    var h = +$('#ss-hours').value;
    var d = +$('#ss-days').value;
    var b = +$('#ss-batch-max').value || 0;
    if (!s) { toast('请选择起始日期', 'warn'); return false; }
    if (!(h > 0)) { toast('每日工时需大于 0', 'warn'); return false; }
    if (!(d >= 1)) { toast('确认天数需不小于 1', 'warn'); return false; }
    state.cfg.start = s;
    state.cfg.hours = h;
    state.cfg.days = Math.min(14, Math.round(d));
    state.cfg.batchMax = b > 0 ? b : 0;
    state.cfg.incChange = !!$('#ss-inc-change').checked;
    state.cfg.incPick = !!$('#ss-inc-pick').checked;
    state.cfg.confirmer = String($('#ss-confirmer').value || '').trim();
    return true;
  }

  function generate() {
    if (!readParams()) return;
    saveCfg().then(function () { return loadAll(); }).then(function () {
      state.dayOverrides = {};
      state.expanded = {};
      state.dayTab = '';
      refresh();
      toast('已生成半成品排产建议', 'ok');
    }).catch(function (e) { toast('生成失败：' + (e.message || e), 'err'); });
  }

  /* ---------------- Tab 切换 ---------------- */
  function switchTab(tab) {
    var fin = document.getElementById('sched-tab-final');
    var semi = document.getElementById('sched-tab-semi');
    var sim = document.getElementById('sched-tab-sim');
    var review = document.getElementById('sched-tab-review');
    if (fin) fin.hidden = tab !== 'final';
    if (semi) semi.hidden = tab !== 'semi';
    if (sim) sim.hidden = tab !== 'sim';
    if (review) review.hidden = tab !== 'review';
    $all('#sched-tab-bar .sched-tab').forEach(function (b) {
      b.classList.toggle('active', b.getAttribute('data-sched-tab') === tab);
    });
    if (tab === 'semi') {
      loadAll().then(refresh).catch(function (e) { toast('半成品排产加载失败：' + (e.message || e), 'err'); });
    }
    if (tab === 'sim' && window.ScheduleSimView) {
      ScheduleSimView.render().catch(function (e) { toast('时间推演加载失败：' + (e.message || e), 'err'); });
    }
    if (tab === 'review' && window.PlanReviewView) {
      PlanReviewView.render().catch(function (e) { toast('计划复盘加载失败：' + (e.message || e), 'err'); });
    }
  }

  /* ---------------- 事件绑定 ---------------- */
  function bindEvents() {
    if (state.bound) return;
    state.bound = true;

    var bar = document.getElementById('sched-tab-bar');
    if (bar) {
      bar.addEventListener('click', function (e) {
        var b = e.target.closest('.sched-tab');
        if (b) switchTab(b.getAttribute('data-sched-tab'));
      });
    }

    var gen = $('#ss-generate');
    if (gen) gen.addEventListener('click', generate);

    var search = $('#ss-search');
    if (search) search.addEventListener('input', function () { state.keyword = this.value.trim(); renderDemand(); });

    var lineSel = $('#ss-line-filter');
    if (lineSel) {
      lineSel.innerHTML = '<option value="">全部产线</option>' + PRODUCTION_LINES.map(function (l) {
        return '<option value="' + l.code + '">' + l.seq + ' ' + l.name + '</option>';
      }).join('');
      lineSel.addEventListener('change', function () { state.lineFilter = this.value; renderDemand(); });
    }

    var stFilter = $('#ss-status-filter');
    if (stFilter) {
      stFilter.addEventListener('click', function (e) {
        var b = e.target.closest('button[data-st]');
        if (!b) return;
        state.statusFilter = b.getAttribute('data-st');
        $all('#ss-status-filter button').forEach(function (x) { x.classList.toggle('active', x === b); });
        renderDemand();
      });
    }

    var demandTable = $('#ss-demand-table');
    if (demandTable) {
      demandTable.addEventListener('click', function (e) {
        var b = e.target.closest('.ss-detail-btn');
        if (!b) return;
        var code = b.getAttribute('data-code');
        state.expanded[code] = !state.expanded[code];
        renderDemand();
      });
    }

    var sugTable = $('#ss-suggest-table');
    if (sugTable) {
      sugTable.addEventListener('click', function (e) {
        var minus = e.target.closest('.ss-qty-minus');
        var plus = e.target.closest('.ss-qty-plus');
        if (minus || plus) {
          var code = (minus || plus).getAttribute('data-code');
          var date = (minus || plus).getAttribute('data-date');
          var cur = +(minus || plus).getAttribute('data-qty') || 0;
          applyQtyOverride(date, code, plus ? cur + 1 : Math.max(0, cur - 1));
          return;
        }
        var rm = e.target.closest('.ss-remove-row');
        if (rm) removeTaskRow(rm.getAttribute('data-code'), rm.getAttribute('data-date'));
      });
      sugTable.addEventListener('change', function (e) {
        var inp = e.target.closest('.ss-qty-input');
        if (!inp) return;
        var qty = Math.max(0, Math.round((+inp.value || 0) * 100) / 100);
        applyQtyOverride(inp.getAttribute('data-date'), inp.getAttribute('data-code'), qty);
      });
    }

    var sugFoot = $('#ss-suggest-foot');
    if (sugFoot) {
      sugFoot.addEventListener('click', function (e) {
        if (e.target.closest('#ss-suggest-add')) { openManualAdd(); return; }
        if (e.target.closest('#ss-suggest-confirm')) { confirmAllSuggestions(); return; }
      });
    }

    var tabsTop = $('#ss-day-tabs-top');
    if (tabsTop) {
      tabsTop.addEventListener('click', function (e) {
        var b = e.target.closest('.sched-day-tab-btn[data-day]');
        if (!b) return;
        state.dayTab = b.getAttribute('data-day');
        renderDayTabsTop(); renderSuggestions(); renderDay();
      });
    }

    var filterBar = document.querySelector('.ss-day-filter-bar');
    if (filterBar) {
      filterBar.addEventListener('click', function (e) {
        var b = e.target.closest('.ss-day-filter[data-f]');
        if (!b) return;
        state.dayFilter = b.getAttribute('data-f');
        updateDayFilterBtns();
        renderDay();
      });
    }

    var orderStatus = $('#ss-order-status');
    if (orderStatus) orderStatus.addEventListener('change', function () { state.orderStatus = this.value; renderOrders(); });
    var orderSearch = $('#ss-order-search');
    if (orderSearch) orderSearch.addEventListener('input', function () { state.orderKeyword = this.value.trim(); renderOrders(); });
    var orderTable = $('#ss-order-table');
    if (orderTable) {
      orderTable.addEventListener('click', function (e) {
        var b = e.target.closest('.ss-order-btn');
        if (!b) return;
        if (b.getAttribute('data-complete')) openOrder(b.getAttribute('data-complete'), 'complete');
        else if (b.getAttribute('data-view')) openOrder(b.getAttribute('data-view'), 'view');
        else openOrder(b.getAttribute('data-id'), 'edit');
      });
    }
    updateDayFilterBtns();
  }

  function updateDayFilterBtns() {
    $all('.ss-day-filter').forEach(function (b) {
      var isActive = b.getAttribute('data-f') === state.dayFilter;
      b.classList.toggle('btn-primary', isActive);
      b.classList.toggle('btn-ghost', !isActive);
    });
  }

  /* ---------------- 对外接口 ---------------- */
  var cfgReady = null;
  function init() {
    bindEvents();
    if (!cfgReady) cfgReady = loadCfg();
    return cfgReady;
  }
  function render() {
    return init().then(loadAll).then(refresh).catch(function (e) {
      toast('半成品排产数据加载失败：' + (e.message || e), 'err');
    });
  }

  global.SemiScheduleView = { init: init, render: render, reload: function () { return loadAll().then(refresh); }, state: state };
})(window);
