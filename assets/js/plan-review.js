/* ============================================================
 * plan-review.js — 排产分析·计划复盘
 *   用途：按本月已确认成品生产计划与每日实际产出，分析计划达成情况。
 *   口径：
 *     1) 实际产出按「产出日期」归月（fact_output_daily），第一版只分析成品；
 *     2) 同物料同日若存在「生产订单完工自动写入」记录，忽略同日手工记录；
 *     3) 计划量按工艺形态映射的默认产线/工段归集到设备组，不做产能占比分摊，
 *        映射不到的单列「未匹配设备组」；
 *     4) 停用物料纳入统计，单独标记。
 *   纯前端计算：不新增数据表、不写库。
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
  function num(v) { var n = +v; return isFinite(n) ? n : 0; }
  function round2(n) { return Math.round((+n || 0) * 100) / 100; }
  function fmtNum(n) {
    if (n == null || n === '' || isNaN(n)) return '—';
    return round2(n).toLocaleString('zh-CN');
  }
  function pct(n) {
    if (n == null || !isFinite(n)) return '—';
    return (n * 100).toFixed(1) + '%';
  }
  function signedPct(n) {
    if (n == null || !isFinite(n)) return '—';
    return (n >= 0 ? '+' : '') + (n * 100).toFixed(1) + 'pp';
  }
  function pad2(n) { return n < 10 ? '0' + n : '' + n; }
  function todayStr() {
    var d = new Date();
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  }
  function shiftDate(str, days) {
    var d = new Date(str + 'T00:00:00');
    d.setDate(d.getDate() + days);
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  }
  function daysBetween(from, to) {
    if (!from || !to) return null;
    var a = new Date(from + 'T00:00:00'), b = new Date(to + 'T00:00:00');
    if (isNaN(a.getTime()) || isNaN(b.getTime())) return null;
    return Math.round((b - a) / 86400000);
  }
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

  /* ---------------- 默认映射（与排产一致） ---------------- */
  var FORM_LINE_MAP = {
    '原始香辛料': 'L01',
    '粉料': 'L02',
    '块料': 'L02',
    '酱料': 'L03',
    '液态': 'L04',
    '分装': 'L05'
  };
  var DIM_LABEL = { series: '产品系列', form: '产品形态', pack: '包装形式' };
  var TAG_ORDER = ['已完成', '正常', '滞后', '未开工', '未排产', '排了未完工', '计划外产出', '产能受限', '未匹配设备组', '停用'];
  /* 计划外物料库存/动销分析阈值 */
  var NONPLAN = { smallMove: 20, excessMonths: 3, severeMonths: 6, ageWarn: 90, ageDanger: 180 };
  var NONPLAN_TAG_ORDER = ['呆滞', '严重积压', '库存过高', '库龄≥180天', '库龄≥90天', '负库存', '月均<20', '无批次', '停用'];

  /* ---------------- 状态 ---------------- */
  var state = {
    materials: [], matMap: {}, plans: [], outputs: [], stocks: [],
    worksections: [], capacities: [], lineMap: {}, tasks: [], orders: [],
    month: '', filters: { device: '', series: '', form: '', pack: '' },
    detailTag: '', nonPlanTag: '',
    dim: 'series', model: null, bound: false, loading: null
  };

  function defaultMonth() { return todayStr().slice(0, 7); }

  /* ---------------- 数据加载 ---------------- */
  function loadAll() {
    return Promise.all([
      DB.all('material'), DB.all('plan'), DB.all('output'), DB.all('stock'),
      DB.all('worksection'), DB.all('capacity'), DB.all('line_map'),
      DB.all('schedule'), DB.all('prodorder')
    ]).then(function (r) {
      var mats = r[0] || [];
      state.materials = mats.filter(function (m) { return (m.库存属性 || '成品') === '成品'; });
      state.matMap = {};
      mats.forEach(function (m) { state.matMap[m.物料编码] = m; });
      state.plans = r[1] || [];
      state.outputs = r[2] || [];
      state.stocks = (r[3] || []).filter(function (s) { return s.库存类型 === '成品'; });
      state.worksections = (r[4] || []).filter(function (w) { return w.状态 !== '停用'; });
      state.capacities = r[5] || [];
      state.lineMap = {};
      (r[6] || []).forEach(function (x) {
        state.lineMap[comboKey(x.产品形态, x.包装形式)] = {
          line: x.生产线 || '', section: x.默认工段编号 || ''
        };
      });
      state.tasks = r[7] || [];
      state.orders = r[8] || [];
    });
  }

  /* ---------------- 形态 / 产线 / 设备组 ---------------- */
  function comboKey(base, pack) {
    base = String(base || '').trim();
    pack = String(pack || '').trim();
    return pack ? (base + '-' + pack) : base;
  }
  function isFinal(code) {
    var m = state.matMap[code];
    if (!m) return true;
    return (m.库存属性 || '成品') !== '半成品';
  }
  function findWs(code) {
    return state.worksections.filter(function (w) { return w.工段编号 === code; })[0] || null;
  }
  function sectionsOfLine(line) {
    return state.worksections.filter(function (w) { return w.生产线 === line; })
      .sort(function (a, b) { return (a.工段序号 || 0) - (b.工段序号 || 0); });
  }
  function capOf(base, combo, sec) {
    if (!sec) return null;
    return state.capacities.filter(function (c) { return c.产品形态 === combo && c.工段编号 === sec; })[0]
      || state.capacities.filter(function (c) { return c.产品形态 === base && c.工段编号 === sec; })[0]
      || null;
  }
  function parseRate(cap) {
    if (!cap) return null;
    var arr = [cap.实测值, cap.借鉴值], bad = null;
    for (var i = 0; i < arr.length; i++) {
      var raw = arr[i];
      if (raw === '' || raw == null) continue;
      var s = String(raw), mm = s.match(/([\d.]+)/);
      if (!mm || !(+mm[1] > 0)) continue;
      var obj = { rate: +mm[1], raw: s, unitBad: /kg|公斤|千克/i.test(s) };
      if (!obj.unitBad) return obj;
      bad = bad || obj;
    }
    return bad;
  }
  /* 与排产一致的归集顺序：物料主数据 > 工艺形态映射 > 默认映射 > 产线首个工段 */
  function resolveInfo(m) {
    m = m || {};
    var base = String(m.产品形态 || '').trim();
    var pack = String(m.包装形式 || '').trim();
    var combo = comboKey(base, pack);
    var rec = state.lineMap[combo] || (base ? state.lineMap[base] : null) || null;
    var line = String(m.生产线 || '').trim() || (rec && rec.line) || FORM_LINE_MAP[base] || '';
    var section = String(m.默认工段 || '').trim() || (rec && rec.section) || '';
    var ws = section ? findWs(section) : null;
    if (!line && ws) line = ws.生产线 || '';
    if (line && !section) {
      var secs = sectionsOfLine(line);
      if (secs.length) { ws = secs[0]; section = ws.工段编号; }
    }
    if (!ws && section) ws = findWs(section);
    var cap = capOf(base, combo, section);
    var device = String((cap && cap.设备类型) || (ws && ws.设备类型) || '').trim();
    var p = parseRate(cap);
    return {
      combo: combo, base: base, pack: pack, line: line, section: section,
      sectionName: ws ? (ws.工段名称 || '') : '',
      device: device, matched: !!device,
      rate: p && !p.unitBad ? p.rate : 0,
      unitHours: p && !p.unitBad ? 1 / p.rate : 0,
      rateMissing: !p,
      rateUnitBad: !!(p && p.unitBad)
    };
  }

  /* ---------------- 实际产出：归月 + 同日去重 ---------------- */
  function aggregateOutputs(month) {
    var groups = {};
    state.outputs.forEach(function (o) {
      var date = String(o.日期 || '');
      if (date.slice(0, 7) !== month) return;
      var code = String(o.物料编码 || '');
      if (!code || !isFinal(code)) return;
      var key = code + '|' + date;
      var g = groups[key] || (groups[key] = { code: code, day: +date.slice(8, 10), auto: [], manual: [] });
      if (/^生产订单完工自动写入/.test(String(o.备注 || ''))) g.auto.push(o);
      else g.manual.push(o);
    });
    var byCode = {}, byCodeDay = {}, ignored = 0;
    Object.keys(groups).forEach(function (k) {
      var g = groups[k];
      var use = g.auto.length ? g.auto : g.manual;
      if (g.auto.length && g.manual.length) ignored += g.manual.length;
      var qty = 0;
      use.forEach(function (o) { qty += num(o.产出数量); });
      byCode[g.code] = (byCode[g.code] || 0) + qty;
      var bag = byCodeDay[g.code] || (byCodeDay[g.code] = {});
      bag[g.day] = (bag[g.day] || 0) + qty;
    });
    return { byCode: byCode, byCodeDay: byCodeDay, ignored: ignored };
  }

  /* ---------------- 排产 / 订单是否已安排 ---------------- */
  function hasSchedule(code, month) {
    var hit = state.tasks.some(function (t) {
      return t.物料编码 === code && String(t.排产日期 || '').slice(0, 7) === month;
    });
    if (hit) return true;
    return state.orders.some(function (o) {
      if (o.物料编码 !== code) return false;
      return [o.排产日期, o.生产日期].some(function (d) {
        return String(d || '').slice(0, 7) === month;
      });
    });
  }

  /* ---------------- 计划外物料：库存 / 动销 / 库龄 ---------------- */
  /* 每日出库口径与「库存流水」一致：优先导入落库的当日出库，旧数据按月内累计差分 */
  function buildStockDaily() {
    var byCode = {}, latestDate = '';
    state.stocks.forEach(function (s) {
      if (!s.物料编码) return;
      (byCode[s.物料编码] = byCode[s.物料编码] || []).push(s);
    });
    Object.keys(byCode).forEach(function (code) {
      var arr = byCode[code];
      arr.sort(function (a, b) { return a.日期 < b.日期 ? -1 : (a.日期 > b.日期 ? 1 : 0); });
      var prevIn = null, prevOut = null, prevMonth = '';
      arr.forEach(function (s) {
        var month = String(s.日期 || '').slice(0, 7);
        if (month !== prevMonth) { prevIn = null; prevOut = null; prevMonth = month; }
        var din = s.当日入库, dout = s.当日出库;
        if (din == null || din === '') din = prevIn == null ? (+s.入库数量 || 0) : Math.max(0, (+s.入库数量 || 0) - prevIn);
        if (dout == null || dout === '') dout = prevOut == null ? (+s.出库数量 || 0) : Math.max(0, (+s.出库数量 || 0) - prevOut);
        prevIn = +s.入库数量 || 0;
        prevOut = +s.出库数量 || 0;
        s.__dout = +dout || 0;
        if (s.日期 > latestDate) latestDate = s.日期;
      });
    });
    return { byCode: byCode, latestDate: latestDate };
  }
  function sumOut(arr, from, to) {
    var sum = 0;
    arr.forEach(function (s) { if (s.日期 >= from && s.日期 <= to) sum += s.__dout; });
    return sum;
  }
  /* 按先进先出：当前库存从最新批次往前抵扣，取仍占用库存的最早批次生产日期 */
  function oldestBatchOf(code, stock) {
    var list = state.orders.filter(function (o) {
      return o.物料编码 === code && o.状态 === '已完工' && o.批次号;
    });
    if (!list.length || stock <= 0.0001) return { date: '', unfilled: stock > 0.0001 };
    list.sort(function (a, b) {
      var ad = a.生产日期 || (a.完工时间 || '').slice(0, 10) || a.创建时间 || '';
      var bd = b.生产日期 || (b.完工时间 || '').slice(0, 10) || b.创建时间 || '';
      if (ad !== bd) return ad < bd ? 1 : -1;
      return (b.id || 0) - (a.id || 0);
    });
    var remaining = stock, oldest = '';
    list.forEach(function (o) {
      if (remaining <= 0.0001) return;
      var qty = (o.完工数量 !== '' && o.完工数量 != null) ? (+o.完工数量 || 0) : (+o.计划数量 || 0);
      if (qty <= 0) return;
      var take = Math.min(qty, remaining);
      if (take > 0.0001) oldest = o.生产日期 || (o.完工时间 || '').slice(0, 10) || o.创建时间 || '';
      remaining -= take;
    });
    return { date: oldest, unfilled: remaining > 0.0001 };
  }
  function nonPlanTags(it) {
    var tags = [];
    if (it.stock < -0.0001) tags.push({ label: '负库存', cls: 'red' });
    if (it.stock > 0.0001 && it.out90 <= 0.0001) tags.push({ label: '呆滞', cls: 'red' });
    if (it.months != null) {
      if (it.months >= NONPLAN.severeMonths) tags.push({ label: '严重积压', cls: 'red' });
      else if (it.months >= NONPLAN.excessMonths) tags.push({ label: '库存过高', cls: 'amber' });
    }
    if (it.age != null) {
      if (it.age >= NONPLAN.ageDanger) tags.push({ label: '库龄≥' + NONPLAN.ageDanger + '天', cls: 'red' });
      else if (it.age >= NONPLAN.ageWarn) tags.push({ label: '库龄≥' + NONPLAN.ageWarn + '天', cls: 'amber' });
    } else if (it.stock > 0.0001) {
      tags.push({ label: '无批次', cls: 'gray' });
    }
    if (it.avg > 0 && it.avg < NONPLAN.smallMove) tags.push({ label: '月均<' + NONPLAN.smallMove, cls: 'gray' });
    if (String(it.m.状态 || '') === '停用') tags.push({ label: '停用', cls: 'gray' });
    return tags;
  }
  function riskScore(it) {
    var s = 0;
    if (it.stock > 0 && it.out90 <= 0.0001) s = 100;
    if (it.months != null && it.months >= NONPLAN.severeMonths) s = Math.max(s, 90);
    else if (it.months != null && it.months >= NONPLAN.excessMonths) s = Math.max(s, 70);
    if (it.age != null && it.age >= NONPLAN.ageDanger) s = Math.max(s, 60);
    else if (it.age != null && it.age >= NONPLAN.ageWarn) s = Math.max(s, 40);
    if (it.stock < -0.0001) s = Math.max(s, 50);
    return s;
  }
  function buildNonPlan(planCodes) {
    var daily = buildStockDaily();
    var asOf = daily.latestDate || todayStr();
    var from30 = shiftDate(asOf, -29), from90 = shiftDate(asOf, -89);
    var codeSet = {};
    state.materials.forEach(function (m) { codeSet[m.物料编码] = true; });
    Object.keys(daily.byCode).forEach(function (c) { codeSet[c] = true; });
    var items = [];
    Object.keys(codeSet).forEach(function (code) {
      if (planCodes[code] || !code) return;
      var m = state.matMap[code] || {};
      if ((m.库存属性 || '成品') === '半成品') return;
      var arr = daily.byCode[code] || [];
      var last = arr.length ? arr[arr.length - 1] : null;
      var stock = last ? num(last.数量) : 0;
      if (Math.abs(stock) <= 0.0001) return;
      if (state.filters.series && String(m.产品系列 || '').trim() !== state.filters.series) return;
      if (state.filters.form && String(m.产品形态 || '').trim() !== state.filters.form) return;
      if (state.filters.pack && String(m.包装形式 || '').trim() !== state.filters.pack) return;
      var out30 = sumOut(arr, from30, asOf);
      var out90 = sumOut(arr, from90, asOf);
      var avg = out90 / 3;
      var months = avg > 0 ? stock / avg : null;
      var b = oldestBatchOf(code, stock);
      var age = b.date ? daysBetween(b.date, todayStr()) : null;
      items.push({
        code: code, m: m,
        name: m.物料名称 || (last && last.物料名称) || '',
        series: String(m.产品系列 || '').trim(),
        form: String(m.产品形态 || '').trim(),
        pack: String(m.包装形式 || '').trim(),
        stock: stock, out30: out30, out90: out90, avg: avg, months: months,
        oldestDate: b.date, age: age
      });
    });
    items.forEach(function (it) { it.tags = nonPlanTags(it); it.score = riskScore(it); });
    items.sort(function (a, b) {
      if (b.score !== a.score) return b.score - a.score;
      var ma = a.months == null ? Infinity : a.months, mb = b.months == null ? Infinity : b.months;
      if (ma !== mb) return mb - ma;
      if ((b.age || 0) !== (a.age || 0)) return (b.age || 0) - (a.age || 0);
      return b.stock - a.stock;
    });
    return { items: items, asOf: asOf };
  }

  /* ---------------- 模型 ---------------- */
  function matchesFilters(it) {
    var f = state.filters;
    if (f.series && it.series !== f.series) return false;
    if (f.form && it.form !== f.form) return false;
    if (f.pack && it.pack !== f.pack) return false;
    if (f.device && (it.info.device || '未匹配设备组') !== f.device) return false;
    return true;
  }

  function buildModel() {
    var month = state.month || defaultMonth();
    var y = +month.slice(0, 4), mo = +month.slice(5, 7);
    var dim = new Date(y, mo, 0).getDate();
    var today = todayStr(), curYm = today.slice(0, 7);
    var elapsed = month < curYm ? dim : (month === curYm ? Math.min(dim, +today.slice(8, 10)) : 0);
    var timeProgress = dim ? elapsed / dim : 0;
    var remainingDays = Math.max(0, dim - elapsed);
    var agg = aggregateOutputs(month);

    var planByCode = {};
    state.plans.forEach(function (p) {
      if (p.月份 !== month || p.状态 !== '已确认') return;
      if (!isFinal(p.物料编码)) return;
      var q = num(p.计划数量);
      if (q <= 0) return;
      planByCode[p.物料编码] = (planByCode[p.物料编码] || 0) + q;
    });

    var codeSet = {};
    Object.keys(planByCode).forEach(function (c) { codeSet[c] = true; });
    Object.keys(agg.byCode).forEach(function (c) { codeSet[c] = true; });

    var allItems = Object.keys(codeSet).map(function (code) {
      var m = state.matMap[code] || {};
      var info = resolveInfo(m);
      return {
        code: code, m: m,
        name: m.物料名称 || '',
        series: String(m.产品系列 || '').trim(),
        form: String(m.产品形态 || '').trim(),
        pack: String(m.包装形式 || '').trim(),
        plan: planByCode[code] || 0,
        actual: agg.byCode[code] || 0,
        info: info,
        scheduled: hasSchedule(code, month),
        byDay: agg.byCodeDay[code] || {}
      };
    });

    var items = allItems.filter(matchesFilters);
    var totalPlan = 0, totalActual = 0;
    items.forEach(function (it) { totalPlan += it.plan; totalActual += it.actual; });
    var completion = totalPlan > 0 ? totalActual / totalPlan : null;
    var progressDiff = completion == null ? null : completion - timeProgress;
    var forecast = (totalPlan > 0 && elapsed > 0) ? ((totalActual / elapsed) * dim) / totalPlan : null;

    var byDay = {};
    items.forEach(function (it) {
      Object.keys(it.byDay).forEach(function (d) { byDay[d] = (byDay[d] || 0) + it.byDay[d]; });
    });

    var nonPlan = buildNonPlan(planByCode);

    return {
      month: month, y: y, mo: mo, dim: dim,
      elapsed: elapsed, timeProgress: timeProgress, remainingDays: remainingDays,
      ignored: agg.ignored,
      allItems: allItems, items: items,
      totalPlan: totalPlan, totalActual: totalActual,
      completion: completion, progressDiff: progressDiff,
      forecast: forecast, gap: Math.max(0, totalPlan - totalActual),
      byDay: byDay,
      nonPlan: nonPlan.items, nonPlanAsOf: nonPlan.asOf
    };
  }

  /* ---------------- 标签 ---------------- */
  function tagsOf(it, model) {
    var tags = [];
    if (it.plan > 0) {
      var rate = it.actual / it.plan;
      if (rate >= 1) tags.push({ label: '已完成', cls: 'green' });
      else if (it.actual <= 0 && model.elapsed > 0) {
        tags.push({ label: '未开工', cls: 'red' });
        tags.push(it.scheduled ? { label: '排了未完工', cls: 'amber' } : { label: '未排产', cls: 'gray' });
      } else if (rate + 0.0001 < model.timeProgress) tags.push({ label: '滞后', cls: 'amber' });
      else tags.push({ label: '正常', cls: 'blue' });

      if (rate < 1) {
        var remain = Math.max(0, it.plan - it.actual);
        if (!it.info.unitHours) tags.push({ label: '产能受限', cls: 'red' });
        else if (model.remainingDays > 0 && remain * it.info.unitHours > model.remainingDays * 8) {
          tags.push({ label: '产能受限', cls: 'red' });
        }
      }
    } else if (it.actual > 0) {
      tags.push({ label: '计划外产出', cls: 'gray' });
    }
    if (!it.info.matched) tags.push({ label: '未匹配设备组', cls: 'amber' });
    if (String(it.m.状态 || '') === '停用') tags.push({ label: '停用', cls: 'gray' });
    return tags;
  }
  function tagHtml(tag) {
    return '<span class="tag tag-' + tag.cls + '">' + esc(tag.label) + '</span>';
  }

  /* ---------------- 筛选下拉 ---------------- */
  function uniqSorted(arr) {
    var set = {};
    arr.forEach(function (v) {
      v = String(v || '').trim();
      if (v) set[v] = true;
    });
    return Object.keys(set).sort(function (a, b) { return a.localeCompare(b, 'zh-CN'); });
  }
  function fillSelect(id, values, current, allText) {
    var sel = document.getElementById(id);
    if (!sel) return '';
    var opts = ['<option value="">' + esc(allText) + '</option>'];
    values.forEach(function (v) {
      opts.push('<option value="' + esc(v) + '">' + esc(v) + '</option>');
    });
    sel.innerHTML = opts.join('');
    var use = values.indexOf(current) >= 0 ? current : '';
    sel.value = use;
    return use;
  }
  function syncTagFilter(id, key, counts, order) {
    var sel = document.getElementById(id);
    if (!sel) return '';
    order = order || [];
    var labels = Object.keys(counts).sort(function (a, b) {
      var ai = order.indexOf(a), bi = order.indexOf(b);
      if (ai < 0 && bi < 0) return a.localeCompare(b, 'zh-CN');
      if (ai < 0) return 1;
      if (bi < 0) return -1;
      return ai - bi;
    });
    var use = counts[state[key]] ? state[key] : '';
    var opts = ['<option value="">全部标签</option>'];
    labels.forEach(function (label) {
      opts.push('<option value="' + esc(label) + '">' + esc(label) + '（' + counts[label] + '）</option>');
    });
    sel.innerHTML = opts.join('');
    sel.value = use;
    state[key] = use;
    return use;
  }
  function syncFilterOptions(model) {
    var changed = false;
    function set(key, id, values, allText) {
      var use = fillSelect(id, values, state.filters[key], allText);
      if (use !== state.filters[key]) { state.filters[key] = use; changed = true; }
    }
    set('series', 'pr-series', uniqSorted(model.allItems.map(function (it) { return it.series; })), '全部系列');
    set('form', 'pr-form', uniqSorted(model.allItems.map(function (it) { return it.form; })), '全部形态');
    set('pack', 'pr-pack', uniqSorted(model.allItems.map(function (it) { return it.pack; })), '全部包装');
    set('device', 'pr-device', uniqSorted(model.allItems.map(function (it) { return it.info.device || '未匹配设备组'; })), '全部设备组');
    return changed;
  }

  /* ---------------- 渲染：KPI ---------------- */
  function kpiCard(label, value, foot, cls) {
    return '<div class="kpi-card' + (cls ? ' ' + cls : '') + '">'
      + '<div class="kpi-label">' + esc(label) + '</div>'
      + '<div class="kpi-value">' + value + '</div>'
      + '<div class="kpi-foot">' + esc(foot) + '</div></div>';
  }
  function renderKpi(m) {
    var box = $('#pr-kpi');
    if (!box) return;
    var dedupe = m.ignored > 0 ? (' · 已忽略 ' + m.ignored + ' 条手工记录') : '';
    var html = '';
    html += kpiCard('计划量（箱）', fmtNum(m.totalPlan), '本月已确认成品计划');
    html += kpiCard('实际产出（箱）', fmtNum(m.totalActual), '按产出日期归月' + dedupe);
    html += kpiCard('计划完成率', pct(m.completion), '实际产出 ÷ 计划量');
    html += kpiCard('时间进度', pct(m.timeProgress), '已过 ' + m.elapsed + ' / ' + m.dim + ' 天');
    html += kpiCard('进度差', signedPct(m.progressDiff), '完成率 − 时间进度', m.progressDiff < 0 ? 'danger' : '');
    html += kpiCard('预计月末完成率', m.forecast == null ? '—' : pct(m.forecast), m.elapsed > 0 ? '按当前日均外推' : '本月尚未开始', (m.forecast != null && m.forecast < 1) ? 'warn' : '');
    html += kpiCard('未完成缺口（箱）', fmtNum(m.gap), m.remainingDays > 0 ? ('剩余 ' + m.remainingDays + ' 天') : '本月已结束', m.gap > 0 ? 'warn' : '');
    box.innerHTML = html;
  }

  /* ---------------- 渲染：设备组达成 ---------------- */
  function renderDevices(m) {
    var tb = $('#pr-device-table tbody');
    if (!tb) return;
    if (!m.items.length) {
      tb.innerHTML = '<tr><td colspan="7" class="empty">当前筛选下暂无数据</td></tr>';
      return;
    }
    var map = {};
    m.items.forEach(function (it) {
      var d = it.info.device || '未匹配设备组';
      var o = map[d] || (map[d] = { device: d, plan: 0, actual: 0, unmatched: !it.info.matched });
      o.plan += it.plan;
      o.actual += it.actual;
      if (it.info.matched) o.unmatched = false;
    });
    var rows = Object.keys(map).map(function (k) { return map[k]; }).sort(function (a, b) {
      var ga = a.plan - a.actual, gb = b.plan - b.actual;
      if (Math.abs(gb - ga) > 0.0001) return gb - ga;
      return String(a.device).localeCompare(String(b.device), 'zh-CN');
    });
    var html = '';
    rows.forEach(function (r) {
      var rate = r.plan > 0 ? r.actual / r.plan : null;
      var diff = rate == null ? null : rate - m.timeProgress;
      var remain = Math.max(0, r.plan - r.actual);
      var daily = m.remainingDays > 0 ? remain / m.remainingDays : null;
      html += '<tr' + (r.unmatched ? ' class="pr-unmatched"' : '') + '>'
        + '<td>' + esc(r.device) + '</td>'
        + '<td class="num">' + fmtNum(r.plan) + '</td>'
        + '<td class="num">' + fmtNum(r.actual) + '</td>'
        + '<td class="num' + (rate != null && rate < m.timeProgress ? ' neg' : '') + '">' + (rate == null ? '—' : pct(rate)) + '</td>'
        + '<td class="num' + (remain > 0 ? ' neg' : '') + '">' + fmtNum(remain) + '</td>'
        + '<td class="num' + (diff != null && diff < 0 ? ' neg' : '') + '">' + (diff == null ? '—' : signedPct(diff)) + '</td>'
        + '<td class="num">' + (daily == null ? '—' : fmtNum(daily)) + '</td></tr>';
    });
    var tRate = m.totalPlan > 0 ? m.totalActual / m.totalPlan : null;
    var tRemain = Math.max(0, m.totalPlan - m.totalActual);
    html += '<tr class="group-row"><td>合计</td>'
      + '<td class="num">' + fmtNum(m.totalPlan) + '</td>'
      + '<td class="num">' + fmtNum(m.totalActual) + '</td>'
      + '<td class="num">' + (tRate == null ? '—' : pct(tRate)) + '</td>'
      + '<td class="num">' + fmtNum(tRemain) + '</td>'
      + '<td class="num">' + signedPct(m.progressDiff) + '</td>'
      + '<td class="num">' + (m.remainingDays > 0 ? fmtNum(tRemain / m.remainingDays) : '—') + '</td></tr>';
    tb.innerHTML = html;
  }

  /* ---------------- 渲染：结构对比 ---------------- */
  function renderStructure(m) {
    var box = $('#pr-structure');
    if (!box) return;
    var key = state.dim;
    if (!m.items.length) { box.innerHTML = '<div class="empty">当前筛选下暂无数据</div>'; return; }
    var map = {};
    m.items.forEach(function (it) {
      var v = it[key] || '未填';
      var o = map[v] || (map[v] = { label: v, plan: 0, actual: 0 });
      o.plan += it.plan;
      o.actual += it.actual;
    });
    var rows = Object.keys(map).map(function (k) { return map[k]; }).sort(function (a, b) {
      if (Math.abs(b.plan - a.plan) > 0.0001) return b.plan - a.plan;
      return b.actual - a.actual;
    });
    var html = '<div class="pr-legend"><span><span class="dot finish"></span>计划占比</span>'
      + '<span><span class="dot semi"></span>实际占比</span>'
      + '<span class="hint">维度：' + esc(DIM_LABEL[key]) + '</span></div>';
    rows.forEach(function (r) {
      var ps = m.totalPlan > 0 ? r.plan / m.totalPlan : 0;
      var as = m.totalActual > 0 ? r.actual / m.totalActual : 0;
      html += '<div class="pr-cmp-row">'
        + '<div class="pr-cmp-label" title="' + esc(r.label) + '">' + esc(r.label) + '</div>'
        + '<div class="pr-cmp-bars">'
        + '<div class="pr-cmp-bar"><span>计划</span><div class="bar-track"><div class="bar-fill" style="width:' + (ps * 100).toFixed(1) + '%"></div></div><span class="pr-cmp-pct" title="计划 ' + fmtNum(r.plan) + ' 箱">' + (ps * 100).toFixed(1) + '%</span></div>'
        + '<div class="pr-cmp-bar"><span>实际</span><div class="bar-track"><div class="bar-fill form" style="width:' + (as * 100).toFixed(1) + '%"></div></div><span class="pr-cmp-pct" title="实际 ' + fmtNum(r.actual) + ' 箱">' + (as * 100).toFixed(1) + '%</span></div>'
        + '</div></div>';
    });
    box.innerHTML = html;
  }

  /* ---------------- 渲染：进度节奏 ---------------- */
  function renderRhythm(m) {
    var box = $('#pr-rhythm-chart');
    var meta = $('#pr-rhythm-meta');
    if (!box) return;
    if (!m.totalPlan && !m.totalActual) {
      box.innerHTML = '<div class="empty">当前筛选下暂无可复盘数据</div>';
      if (meta) meta.innerHTML = '';
      return;
    }
    var W = 760, H = 230, L = 54, R = 16, T = 16, B = 30;
    var IW = W - L - R, IH = H - T - B;
    var maxV = Math.max(m.totalPlan, m.totalActual, 1) * 1.08;
    function X(d) { return L + (m.dim > 0 ? d / m.dim : 0) * IW; }
    function Y(v) { return T + IH - (v / maxV) * IH; }
    function pts(arr) {
      return arr.map(function (p) { return X(p[0]).toFixed(1) + ',' + Y(p[1]).toFixed(1); }).join(' ');
    }

    var planPts = [[0, 0]];
    for (var d = 1; d <= m.dim; d++) planPts.push([d, m.totalPlan * d / m.dim]);

    var maxDay = 0;
    Object.keys(m.byDay).forEach(function (k) { if (+k > maxDay) maxDay = +k; });
    var actualEnd = Math.max(m.elapsed, maxDay);
    var actualPts = [[0, 0]], cum = 0, dots = '';
    for (var i = 1; i <= actualEnd; i++) {
      cum += (m.byDay[i] || 0);
      actualPts.push([i, cum]);
      dots += '<circle class="pr-actual-dot" cx="' + X(i).toFixed(1) + '" cy="' + Y(cum).toFixed(1) + '" r="2.4">'
        + '<title>第 ' + i + ' 天 · 累计 ' + fmtNum(cum) + ' 箱</title></circle>';
    }

    var svg = '<svg class="pr-svg" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="进度节奏图">';
    for (var g = 0; g <= 3; g++) {
      var gv = maxV * g / 3, gy = Y(gv);
      svg += '<line class="pr-grid-line" x1="' + L + '" y1="' + gy.toFixed(1) + '" x2="' + (W - R) + '" y2="' + gy.toFixed(1) + '"></line>';
      svg += '<text x="' + (L - 6) + '" y="' + (gy + 3).toFixed(1) + '" text-anchor="end">' + fmtNum(gv) + '</text>';
    }
    svg += '<line class="pr-axis" x1="' + L + '" y1="' + T + '" x2="' + L + '" y2="' + (T + IH) + '"></line>';
    svg += '<line class="pr-axis" x1="' + L + '" y1="' + (T + IH) + '" x2="' + (W - R) + '" y2="' + (T + IH) + '"></line>';
    if (m.elapsed > 0 && m.elapsed < m.dim) {
      svg += '<rect class="pr-future" x="' + X(m.elapsed).toFixed(1) + '" y="' + T + '" width="' + (W - R - X(m.elapsed)).toFixed(1) + '" height="' + IH + '"></rect>';
    }
    var ticks = {}, tickArr = [1, 5, 10, 15, 20, 25, m.dim];
    tickArr.forEach(function (d) { if (d >= 1 && d <= m.dim) ticks[d] = true; });
    Object.keys(ticks).map(Number).sort(function (a, b) { return a - b; }).forEach(function (d) {
      svg += '<text x="' + X(d).toFixed(1) + '" y="' + (T + IH + 16) + '" text-anchor="middle">' + d + '</text>';
    });
    svg += '<polyline class="pr-plan-line" points="' + pts(planPts) + '"></polyline>';
    svg += '<polyline class="pr-actual-line" points="' + pts(actualPts) + '"></polyline>';
    svg += dots;
    if (m.month === todayStr().slice(0, 7) && m.elapsed > 0) {
      var tx = X(m.elapsed).toFixed(1);
      svg += '<line class="pr-today-line" x1="' + tx + '" y1="' + T + '" x2="' + tx + '" y2="' + (T + IH) + '"></line>';
      svg += '<text class="pr-today-text" x="' + tx + '" y="' + (T - 4) + '" text-anchor="middle">今日</text>';
    }
    svg += '</svg>';

    box.innerHTML = '<div class="pr-legend"><span><span class="dot finish"></span>计划线性累计</span>'
      + '<span><span class="dot semi"></span>实际累计</span>'
      + '<span><span class="dot" style="background:#ef4444"></span>今日</span></div>'
      + '<div class="pr-chart-wrap">' + svg + '</div>';

    if (!meta) return;
    var expected = m.totalPlan * m.elapsed / m.dim;
    var lag = m.totalPlan > 0 ? Math.max(0, m.elapsed - (m.totalActual / m.totalPlan) * m.dim) : null;
    var remain = Math.max(0, m.totalPlan - m.totalActual);
    var needDaily = m.remainingDays > 0 ? remain / m.remainingDays : null;
    var start = Math.max(1, m.elapsed - 6), sum7 = 0, cnt7 = 0;
    for (var d7 = start; d7 <= m.elapsed; d7++) { sum7 += (m.byDay[d7] || 0); cnt7++; }
    var avg7 = cnt7 ? sum7 / cnt7 : 0;
    var avgMonth = m.elapsed > 0 ? m.totalActual / m.elapsed : null;
    function chip(label, value, warn) {
      return '<span class="pr-meta-item' + (warn ? ' warn' : '') + '">' + esc(label) + '<b>' + value + '</b></span>';
    }
    meta.innerHTML = chip('今日应完成（线性）', fmtNum(expected) + ' 箱')
      + chip('实际累计', fmtNum(m.totalActual) + ' 箱')
      + chip('滞后天数', lag == null ? '—' : (round2(lag) + ' 天'), lag != null && lag > 0)
      + chip('剩余需日均', needDaily == null ? '—' : fmtNum(needDaily) + ' 箱/天')
      + chip('近 7 天实际日均', fmtNum(avg7) + ' 箱/天')
      + chip('本月实际日均', avgMonth == null ? '—' : fmtNum(avgMonth) + ' 箱/天');
  }

  /* ---------------- 渲染：品种明细 + 风险标签 ---------------- */
  function renderDetail(m) {
    var tb = $('#pr-detail-table tbody');
    var sumBox = $('#pr-tag-summary');
    if (!tb) return;

    /* 标签选项与顶部统计均基于全局筛选后的完整清单，不受本表标签筛选影响 */
    var counts = {};
    m.items.forEach(function (it) {
      tagsOf(it, m).forEach(function (t) { counts[t.label] = (counts[t.label] || 0) + 1; });
    });
    var selected = syncTagFilter('pr-detail-tag', 'detailTag', counts, TAG_ORDER);

    if (sumBox) {
      var chips = [];
      TAG_ORDER.forEach(function (label) {
        if (counts[label]) {
          var cls = { '已完成': 'green', '正常': 'blue', '滞后': 'amber', '未开工': 'red', '未排产': 'gray', '排了未完工': 'amber', '计划外产出': 'gray', '产能受限': 'red', '未匹配设备组': 'amber', '停用': 'gray' }[label] || 'gray';
          chips.push('<span class="tag tag-' + cls + '">' + esc(label) + ' ' + counts[label] + '</span>');
        }
      });
      sumBox.innerHTML = !m.items.length ? '' : (chips.length ? chips.join(' ') : '<span class="hint">全部品种均正常，暂无风险标签</span>');
    }

    var rows = m.items.filter(function (it) {
      return !selected || tagsOf(it, m).some(function (t) { return t.label === selected; });
    }).sort(function (a, b) {
      var ga = Math.max(0, a.plan - a.actual), gb = Math.max(0, b.plan - b.actual);
      if (Math.abs(gb - ga) > 0.0001) return gb - ga;
      return String(a.code).localeCompare(String(b.code));
    });
    if (!rows.length) {
      tb.innerHTML = '<tr><td colspan="10" class="empty">' + (selected ? '当前标签筛选下暂无数据' : '当前筛选下暂无数据') + '</td></tr>';
      return;
    }
    var html = '';
    rows.forEach(function (it) {
      var tags = tagsOf(it, m);
      var rate = it.plan > 0 ? it.actual / it.plan : null;
      var gap = Math.max(0, it.plan - it.actual);
      var off = String(it.m.状态 || '') === '停用';
      html += '<tr' + (off ? ' class="pr-off"' : '') + '>'
        + '<td class="code">' + esc(it.code) + '</td>'
        + '<td><span class="cell-ellipsis" title="' + esc(it.name) + '">' + esc(it.name || '—') + '</span></td>'
        + '<td>' + esc(it.series || '—') + '</td>'
        + '<td>' + esc(it.info.combo || '—') + '</td>'
        + '<td>' + esc(it.info.device || '未匹配设备组') + '</td>'
        + '<td class="num">' + fmtNum(it.plan) + '</td>'
        + '<td class="num">' + fmtNum(it.actual) + '</td>'
        + '<td class="num' + (rate != null && rate < m.timeProgress ? ' neg' : '') + '">' + (rate == null ? '—' : pct(rate)) + '</td>'
        + '<td class="num' + (gap > 0 ? ' neg' : '') + '">' + fmtNum(gap) + '</td>'
        + '<td>' + tags.map(tagHtml).join(' ') + '</td></tr>';
    });
    tb.innerHTML = html;
  }

  /* ---------------- 渲染：计划外物料库存与动销 ---------------- */
  function renderNonPlan(m) {
    var box = $('#pr-nonplan-kpi');
    var tb = $('#pr-nonplan-table tbody');
    var list = m.nonPlan || [];
    var asOf = m.nonPlanAsOf || '—';
    var stockSum = 0, deadStock = 0, over3 = 0, over6 = 0, maxAge = 0;
    list.forEach(function (it) {
      stockSum += it.stock;
      if (it.stock > 0 && it.out90 <= 0.0001) deadStock += it.stock;
      if (it.months != null && it.months >= NONPLAN.excessMonths) over3++;
      if (it.months != null && it.months >= NONPLAN.severeMonths) over6++;
      if (it.age != null && it.age > maxAge) maxAge = it.age;
    });
    if (box) {
      function chip(label, value, warn) {
        return '<span class="pr-meta-item' + (warn ? ' warn' : '') + '">' + esc(label) + '<b>' + value + '</b></span>';
      }
      box.innerHTML = chip('数据截至', esc(asOf))
        + chip('计划外品种（有库存）', list.length + ' 项')
        + chip('库存合计', fmtNum(stockSum) + ' 箱')
        + chip('呆滞库存', fmtNum(deadStock) + ' 箱', deadStock > 0)
        + chip('可售≥' + NONPLAN.excessMonths + '月', over3 + ' 项', over3 > 0)
        + chip('可售≥' + NONPLAN.severeMonths + '月', over6 + ' 项', over6 > 0)
        + chip('最长库龄', maxAge ? (maxAge + ' 天') : '—', maxAge >= NONPLAN.ageWarn);
    }
    var counts = {};
    list.forEach(function (it) {
      it.tags.forEach(function (t) { counts[t.label] = (counts[t.label] || 0) + 1; });
    });
    var selected = syncTagFilter('pr-nonplan-tag', 'nonPlanTag', counts, NONPLAN_TAG_ORDER);
    var rows = list.filter(function (it) {
      return !selected || it.tags.some(function (t) { return t.label === selected; });
    });
    if (!tb) return;
    if (!rows.length) {
      tb.innerHTML = '<tr><td colspan="10" class="empty">' + (selected ? '当前标签筛选下暂无数据' : '本月计划外且仍有库存的成品暂无数据') + '</td></tr>';
      return;
    }
    var html = '';
    rows.forEach(function (it) {
      var off = String(it.m.状态 || '') === '停用';
      var monthsTxt = it.months == null ? (it.stock > 0 ? '∞' : '—') : fmtNum(it.months);
      var cls = [];
      if (it.score >= 90) cls.push('row-overdue');
      if (off) cls.push('pr-off');
      html += '<tr' + (cls.length ? ' class="' + cls.join(' ') + '"' : '') + '>'
        + '<td class="code">' + esc(it.code) + '</td>'
        + '<td><span class="cell-ellipsis" title="' + esc(it.name) + '">' + esc(it.name || '—') + '</span></td>'
        + '<td>' + esc(it.series || '—') + '</td>'
        + '<td class="num' + (it.stock < -0.0001 ? ' neg' : '') + '">' + fmtNum(it.stock) + '</td>'
        + '<td class="num">' + fmtNum(it.out30) + '</td>'
        + '<td class="num">' + fmtNum(it.avg) + '</td>'
        + '<td class="num" title="当前库存 ÷ 月均动销">' + monthsTxt + '</td>'
        + '<td>' + esc(it.oldestDate || '—') + '</td>'
        + '<td class="num' + (it.age != null && it.age >= NONPLAN.ageWarn ? ' neg' : '') + '">' + (it.age == null ? '—' : it.age) + '</td>'
        + '<td>' + it.tags.map(tagHtml).join(' ') + '</td></tr>';
    });
    tb.innerHTML = html;
  }

  /* ---------------- 总渲染 ---------------- */
  function buildAndRender() {
    var m = buildModel();
    if (syncFilterOptions(m)) m = buildModel();
    state.model = m;
    renderKpi(m);
    renderDevices(m);
    renderStructure(m);
    renderRhythm(m);
    renderDetail(m);
    renderNonPlan(m);
  }

  function bindEvents() {
    if (state.bound) return;
    state.bound = true;

    var month = $('#pr-month');
    if (month) {
      month.addEventListener('change', function () {
        state.month = this.value || defaultMonth();
        buildAndRender();
      });
    }
    ['device', 'series', 'form', 'pack'].forEach(function (k) {
      var el = $('#pr-' + k);
      if (el) el.addEventListener('change', function () {
        state.filters[k] = this.value;
        buildAndRender();
      });
    });
    var reset = $('#pr-reset');
    if (reset) reset.addEventListener('click', function () {
      state.filters = { device: '', series: '', form: '', pack: '' };
      state.detailTag = '';
      state.nonPlanTag = '';
      buildAndRender();
    });
    [
      ['pr-detail-tag', 'detailTag', renderDetail],
      ['pr-nonplan-tag', 'nonPlanTag', renderNonPlan]
    ].forEach(function (cfg) {
      var el = $('#' + cfg[0]);
      if (el) el.addEventListener('change', function () {
        state[cfg[1]] = this.value;
        if (state.model) cfg[2](state.model);
      });
    });
    var dimBar = $('#pr-dim');
    if (dimBar) dimBar.addEventListener('click', function (e) {
      var b = e.target.closest('button[data-dim]');
      if (!b) return;
      state.dim = b.getAttribute('data-dim');
      $all('#pr-dim button').forEach(function (x) { x.classList.toggle('active', x === b); });
      if (state.model) renderStructure(state.model);
    });
  }

  function render() {
    bindEvents();
    if (!state.month) state.month = defaultMonth();
    var monthInput = $('#pr-month');
    if (monthInput && monthInput.value !== state.month) monthInput.value = state.month;
    return loadAll().then(function () {
      buildAndRender();
    }).catch(function (e) {
      toast('计划复盘数据加载失败：' + (e.message || e), 'err');
    });
  }

  global.PlanReviewView = {
    init: bindEvents,
    render: render,
    reload: render,
    state: state
  };
})(window);
