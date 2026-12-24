/* ============================================================
 * bom-tree.js — 多级 BOM 展开（成品 → 半成品 → 半成品…）
 *
 * 数据表 mdl_bom_link 字段语义（沿用旧字段名，兼容历史数据）：
 *   成品编码   = 父项编码（可为 成品 或 半成品）
 *   半成品编码 = 子件编码（半成品）
 *   单耗       = 每 1 个父项单位 耗用多少 子件主单位
 * 唯一键仍为 [父项, 子件]，同一父项对同一子件只允许一条。
 *
 * 展开口径（逐级）：
 *   子件需求量 = 父项计划生产量 × 单耗
 *   父项需求量（半成品）= max(0, 父项累计需求 − 父项当前库存)
 *   缺口       = max(0, 累计需求 − 库存 − 在途)
 *   父项计划生产量：默认等于净需求；若调用方传入 planOf（批量/补货策略），
 *                 则按建议生产量向下展开——批量生产会真实耗用下一层子件。
 *   多个父项共用同一半成品时先合并需求再扣一次库存（拓扑序保证）。
 * 异常处理：循环/自环不继续向下展开并标记；单耗缺失不传播，计入 missingUse。
 * ============================================================ */
(function (global) {
  'use strict';

  var PARENT_FIELD = '成品编码';
  var CHILD_FIELD = '半成品编码';
  var ACTIVE = { '已确认': 1, '已锁定': 1 };

  function r6(n) { return Math.round((+n || 0) * 1e6) / 1e6; }
  function pick(o, keys) {
    for (var i = 0; i < keys.length; i++) {
      if (o[keys[i]] !== undefined && o[keys[i]] !== null) return o[keys[i]];
    }
    return '';
  }

  /**
   * 归一化对应关系。
   * 兼容 成品编码/半成品编码 与 父项编码/子件编码 等字段名。
   * @returns [{parent, child, use, status, raw}]
   */
  function normalize(links) {
    var out = [];
    (links || []).forEach(function (l) {
      if (!l) return;
      var parent = String(pick(l, [PARENT_FIELD, '父项编码', '父项', 'parent'])).trim();
      var child = String(pick(l, [CHILD_FIELD, '子件编码', '子项编码', '子件', 'child'])).trim();
      if (!parent || !child) return;
      var raw = l.单耗;
      var use = (raw === '' || raw == null) ? null : parseFloat(raw);
      if (use == null || isNaN(use) || !(use > 0)) use = null;
      out.push({ parent: parent, child: child, use: use, status: l.状态 || '待确认', raw: l });
    });
    return out;
  }

  /** 只保留参与计算的对应关系（已确认 / 已锁定） */
  function activeOnly(links) {
    return normalize(links).filter(function (l) { return !!ACTIVE[l.status]; });
  }

  /** 判断 links 中是否存在 from → … → to 的通路（方向：父项 → 子件） */
  function hasPath(links, from, to) {
    if (!from || !to) return false;
    var byParent = {};
    normalize(links).forEach(function (l) {
      (byParent[l.parent] = byParent[l.parent] || []).push(l.child);
    });
    var seen = {}, stack = [String(from)];
    var target = String(to);
    while (stack.length) {
      var c = stack.pop();
      if (c === target) return true;
      if (seen[c]) continue;
      seen[c] = true;
      (byParent[c] || []).forEach(function (ch) { if (!seen[ch]) stack.push(ch); });
    }
    return false;
  }

  /** 新增/修改 parent → child 是否会造成循环（含自关联） */
  function wouldCreateCycle(links, parent, child) {
    parent = String(parent || ''); child = String(child || '');
    if (!parent || !child) return false;
    if (parent === child) return true;
    return hasPath(links, child, parent);
  }

  /**
   * 多级展开。
   * @param {Object} opts
   *   links  归一化后的对应关系（可用 activeOnly 过滤）
   *   roots  [{code, qty, base?, planQty?, inQty?, planned?, name?}] 顶层需求（成品）
   *   stock  {code: 数量} 半成品库存；无记录不要写入该键（或用 null）
   *   pending{code: 数量} 半成品在途；不传视为 0
   *   isSemi function(code) → bool，判断某编码是否为半成品（默认全部视为半成品）
   *   nameOf function(code) → 名称
   * @returns {items, list, cycles, blocked}
   */
  function explode(opts) {
    opts = opts || {};
    var links = opts.links || [];
    var roots = opts.roots || [];
    var stock = opts.stock || {};
    var pending = opts.pending || {};
    var isSemi = opts.isSemi || function () { return true; };
    var nameOf = opts.nameOf || function () { return ''; };

    var nodes = {};
    function node(code) {
      if (!nodes[code]) {
        nodes[code] = {
          code: code, level: 0, gross: 0, need: 0, gap: 0,
          stock: 0, hasStock: false, pending: 0,
          sources: [], missingUse: 0, cycle: false, selfLoop: false
        };
      }
      return nodes[code];
    }

    function mkSource(l, parent, qty) {
      return {
        type: parent.type || '',
        code: l.parent,
        name: parent.name || '',
        base: r6(parent.base),
        use: l.use,
        qty: r6(qty),
        missing: l.use == null,
        planned: !!parent.planned,
        planQty: parent.planQty == null ? null : +parent.planQty,
        inQty: parent.inQty == null ? null : +parent.inQty,
        level: parent.level == null ? 0 : parent.level
      };
    }

    /* 半成品节点集合 + 半成品之间的边 */
    var edges = [];
    links.forEach(function (l) {
      if (!isSemi(l.child)) return;
      var cn = node(l.child);
      if (l.parent === l.child) { cn.selfLoop = true; cn.cycle = true; return; }
      if (!isSemi(l.parent)) return;    /* 成品 → 半成品：由 roots 播种 */
      node(l.parent);
      edges.push(l);
    });

    /* 顶层（成品）播种：一次展开到直接子件 */
    roots.forEach(function (r) {
      var qty = +r.qty || 0;
      if (qty <= 0) return;
      var base = r.base == null ? qty : +r.base;
      links.forEach(function (l) {
        if (l.parent !== r.code) return;
        if (!isSemi(l.child)) return;
        var n = node(l.child);
        if (n.level < 1) n.level = 1;
        if (l.use == null) {
          n.missingUse++;
          n.sources.push(mkSource(l, { type: r.type || '成品', name: r.name || nameOf(r.code), base: base, planned: r.planned, planQty: r.planQty, inQty: r.inQty, level: 0 }, 0));
          return;
        }
        var q = qty * l.use;
        n.gross = r6(n.gross + q);
        n.sources.push(mkSource(l, { type: r.type || '成品', name: r.name || nameOf(r.code), base: base, planned: r.planned, planQty: r.planQty, inQty: r.inQty, level: 0 }, q));
      });
    });

    /* Kahn 拓扑排序：保证共用子件被多个父项累加后只扣一次库存 */
    var indeg = {};
    Object.keys(nodes).forEach(function (c) { indeg[c] = 0; });
    edges.forEach(function (e) { indeg[e.child] = (indeg[e.child] || 0) + 1; });
    var queue = Object.keys(nodes).filter(function (c) { return !indeg[c]; });
    var order = [];
    while (queue.length) {
      var cur = queue.shift();
      order.push(cur);
      edges.forEach(function (e) {
        if (e.parent !== cur) return;
        indeg[e.child]--;
        if (!indeg[e.child]) queue.push(e.child);
      });
    }

    function finalize(n) {
      var st = stock[n.code];
      n.hasStock = st != null && st !== '';
      n.stock = n.hasStock ? (+st || 0) : 0;
      n.pending = +pending[n.code] || 0;
      n.need = Math.max(0, r6(n.gross - n.stock));
      n.gap = Math.max(0, r6(n.gross - n.stock - n.pending));
    }

    order.forEach(function (c) {
      var n = nodes[c];
      finalize(n);
      /* 向下展开的数量：默认按净需求；若调用方提供批量策略(planOf)，
       * 则按「建议生产量」展开——批量生产会真实耗用下一层子件 */
      var plan = n.need;
      if (opts.planOf) {
        var pr = opts.planOf(n.code, { need: n.need, gap: n.gap, avail: n.stock + n.pending, stock: n.stock, pending: n.pending });
        if (pr) {
          n.planInfo = pr;
          /* 按实际建议生产量向下耗用：补货型可能只补一批、也可能因最大库存而少于净需求 */
          if (pr.qty != null && isFinite(+pr.qty) && +pr.qty >= 0) plan = +pr.qty;
        }
      }
      n.plan = plan;
      if (plan <= 0) return;   /* 无需生产，不再向子件传播 */
      edges.forEach(function (e) {
        if (e.parent !== c) return;
        var child = node(e.child);
        if (child.level < n.level + 1) child.level = n.level + 1;
        if (e.use == null) {
          child.missingUse++;
          child.sources.push(mkSource(e, { type: '半成品', name: nameOf(c), base: plan, level: n.level }, 0));
          return;
        }
        var q = plan * e.use;
        child.gross = r6(child.gross + q);
        child.sources.push(mkSource(e, { type: '半成品', name: nameOf(c), base: plan, level: n.level }, q));
      });
    });

    /* 未进入拓扑序 = 处于循环中或循环下游：不再展开，仅按已累计需求计算库存缺口 */
    var blocked = [];
    Object.keys(nodes).forEach(function (c) {
      if (order.indexOf(c) >= 0) return;
      nodes[c].cycle = true;
      finalize(nodes[c]);
      nodes[c].plan = nodes[c].need;
      blocked.push(c);
    });

    var list = Object.keys(nodes).map(function (c) { return nodes[c]; });
    list.sort(function (a, b) {
      if (a.level !== b.level) return a.level - b.level;
      return a.code < b.code ? -1 : a.code > b.code ? 1 : 0;
    });
    var cycles = list.filter(function (n) { return n.cycle; }).map(function (n) { return n.code; });

    return { items: nodes, list: list, cycles: cycles, blocked: blocked };
  }

  global.BomTree = {
    normalize: normalize,
    activeOnly: activeOnly,
    hasPath: hasPath,
    wouldCreateCycle: wouldCreateCycle,
    explode: explode,
    PARENT_FIELD: PARENT_FIELD,
    CHILD_FIELD: CHILD_FIELD
  };
})(window);
