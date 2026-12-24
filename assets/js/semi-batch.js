/* ============================================================
 * semi-batch.js — 半成品生产批量与补货策略
 *
 * 物料主数据（半成品）字段：
 *   供应方式   自制 / 外购（外购不排产，只提示采购）
 *   生产策略   跟单生产 / 补货点生产
 *   最小批量   低于此量按此量生产
 *   标准批量   建议生产量按它向上取整
 *   安全库存   保底库存
 *   补货点     可用库存低于它才触发补货型生产
 *   最大库存   防止超储 / 超保质期
 *
 * 口径：
 *   净需求 = 父项需求 × 单耗 − 库存（BomTree 已算好）
 *   跟单型：建议生产量 = 净需求按标准批量向上取整，且不低于最小批量（净需求为 0 时不排）
 *   补货型：本期需求消耗后可用库存低于补货点才补一批；建议量不超过最大库存余量
 *   预计结余 = 生产后可用库存 − 本期需求（不为负）
 * ============================================================ */
(function (global) {
  'use strict';

  function num(v) {
    if (v === '' || v == null) return null;
    var n = parseFloat(v);
    return isNaN(n) ? null : n;
  }
  function r2(n) { return Math.round((+n || 0) * 100) / 100; }

  /** 读取物料上的批量参数（空值统一为 null） */
  function paramsOf(mat) {
    var m = mat || {};
    return {
      供应方式: m.供应方式 || '',
      生产策略: m.生产策略 === '补货点生产' ? '补货点生产' : '跟单生产',
      min: num(m.最小批量),
      batch: num(m.标准批量),
      safety: num(m.安全库存),
      trigger: num(m.补货点),
      max: num(m.最大库存)
    };
  }

  /** 是否维护了批量（最小或标准） */
  function hasBatch(p) { return p.batch != null || p.min != null; }

  /**
   * 给出建议生产量。
   * @param {Object} p paramsOf() 的结果
   * @param {Object} q { need: 扣库存后的净需求, gap: 再扣在途后的缺口, avail: 当前可用（库存+在途） }
   * @returns {{qty:number, surplus:number, reason:string, needQty:number, buy:boolean}}
   */
  function suggest(p, q) {
    q = q || {};
    var need = Math.max(0, +q.need || 0);
    var gap = Math.max(0, q.gap == null ? need : (+q.gap || 0));
    var avail = Math.max(0, +q.avail || 0);
    var qty = 0, reason = '无需生产';

    if (p.供应方式 === '外购') {
      return { qty: 0, surplus: 0, reason: gap > 0 ? '外购，需采购' : '无需生产', needQty: need, buy: gap > 0 };
    }

    var batch = p.batch != null ? p.batch : p.min;

    if (p.生产策略 === '补货点生产') {
      var trig = p.trigger != null ? p.trigger : p.safety;
      if (batch == null) {
        /* 未维护批量：退回跟单口径，避免漏排 */
        qty = gap;
        reason = gap > 0 ? '未维护批量，按缺口' : '无需生产';
      } else if (trig == null) {
        qty = gap > 0 ? Math.max(batch, p.min != null ? p.min : 0) : 0;
        reason = gap > 0 ? '未维护补货点，按缺口补一批' : '无需生产';
      } else if (avail - need >= trig) {
        qty = 0;
        reason = '可用库存高于补货点';
      } else {
        qty = batch;
        if (p.min != null && qty < p.min) qty = p.min;
        if (p.max != null) {
          var room = p.max - avail;
          if (room <= 0) { qty = 0; reason = '已达最大库存'; }
          else if (qty > room) qty = room;
        }
        if (qty > 0) reason = '可用库存低于补货点';
      }
    } else {
      if (gap <= 0) {
        qty = 0; reason = '库存与在途已覆盖';
      } else if (batch == null) {
        qty = gap; reason = '未维护批量，按缺口';
      } else {
        qty = Math.ceil(gap / batch - 1e-9) * batch;
        var base = p.min != null ? p.min : batch;
        if (qty < base) qty = base;
        reason = '跟单生产';
      }
    }

    qty = r2(qty);
    /* 预计结余：生产后可用库存 − 本期需求（不生产时不算结余） */
    var surplus = qty > 0 ? r2(Math.max(0, avail + qty - need)) : 0;
    return { qty: qty, surplus: surplus, reason: reason, needQty: need, buy: false };
  }

  /** 保存前校验，返回错误文案（空数组表示通过） */
  function validate(p) {
    var errs = [];
    if (p.供应方式 && p.供应方式 !== '自制' && p.供应方式 !== '外购') errs.push('供应方式只能是 自制 / 外购');
    if (p.min != null && p.min <= 0) errs.push('最小批量需大于 0');
    if (p.batch != null && p.batch <= 0) errs.push('标准批量需大于 0');
    if (p.min != null && p.batch != null && p.min > p.batch) errs.push('最小批量不能大于标准批量');
    if (p.max != null && p.batch != null && p.batch > p.max) errs.push('标准批量不能大于最大库存');
    if (p.trigger != null && p.max != null && p.trigger > p.max) errs.push('补货点不能大于最大库存');
    if (p.safety != null && p.trigger != null && p.safety > p.trigger) errs.push('安全库存不能大于补货点');
    return errs;
  }

  global.SemiBatch = {
    paramsOf: paramsOf,
    hasBatch: hasBatch,
    suggest: suggest,
    validate: validate
  };
})(window);
