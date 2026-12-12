/* =========================================================================
 * je-engine 公式引擎 — Excel 风格表达式解析与求值
 * 支持运算符: + - * / ^ & (文本连接) = <> < <= > >= 、一元负号
 * 支持函数: IF AND OR NOT ISBLANK ROUND ROUNDUP ROUNDDOWN ABS INT MOD MIN MAX
 *           LEFT RIGHT MID LEN TRIM UPPER LOWER CONCAT FIND SEARCH SUBSTITUTE
 *           DATE YEAR MONTH DAY EOMONTH TEXT SUM IN REGEXMATCH
 *           FXRATE CASHACC ACCNAME INVEST  (引擎注入的上下文函数)
 * 字段: 上下文提供的具名字段（大小写不敏感），如 amount_usd / description
 * ========================================================================= */
(function (global) {
  'use strict';

  function FormulaError(msg) { const e = new Error(msg); e.name = 'FormulaError'; return e; }

  /* ---------------- 词法分析 ---------------- */
  const ID_START = /[A-Za-z_\u4e00-\u9fff]/;
  const ID_CHAR = /[A-Za-z0-9_.\u4e00-\u9fff]/;
  const own = (o, k) => o != null && Object.prototype.hasOwnProperty.call(o, k);
  const CONTEXT_FUNCTIONS = new Set(['cashacc', 'accname', 'fxrate', 'invest']);
  const OP_WIDTH = Object.freeze({ '＞': '>', '＜': '<', '＝': '=' });

  function tokenize(src) {
    if (typeof src !== 'string') throw FormulaError('表达式必须是文本');
    if (src.length > 32768) throw FormulaError('表达式超过32768字符');
    const toks = []; let i = 0;
    while (i < src.length) {
      const c = src[i];
      if (c === ' ' || c === '\t' || c === '\n' || c === '\r') { i++; continue; }
      if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(src[i + 1] || ''))) {
        const text = src.slice(i).match(/^(?:\d+(?:\.\d*)?|\.\d+)/)[0];
        const j = i + text.length, v = Number(text);
        if (!Number.isFinite(v) || src[j] === '.') throw FormulaError(`非法数字 "${src.slice(i, j + (src[j] === '.' ? 1 : 0))}"`);
        toks.push({ t: 'num', v }); i = j; continue;
      }
      if (c === '"') {
        let j = i + 1, s = '';
        while (j < src.length) {
          if (src[j] === '"') { if (src[j + 1] === '"') { s += '"'; j += 2; continue; } break; }
          s += src[j]; j++;
        }
        if (j >= src.length) throw FormulaError('字符串未闭合（缺少结束引号）');
        toks.push({ t: 'str', v: s }); i = j + 1; continue;
      }
      if (src.slice(i, i + 2) === '{{') {
        const end = src.indexOf('}}', i + 2);
        if (end < 0) throw FormulaError('字段引用未闭合（缺少 }}）');
        const name = src.slice(i + 2, end).trim();
        if (!name || !/^[A-Za-z_\u4e00-\u9fff][A-Za-z0-9_. \u4e00-\u9fff]*$/.test(name)) throw FormulaError('无效字段引用 "' + name + '"');
        toks.push({ t: 'field', v: name }); i = end + 2; continue;
      }
      if (ID_START.test(c)) {
        let j = i; while (j < src.length && ID_CHAR.test(src[j])) j++;
        toks.push({ t: 'id', v: src.slice(i, j) }); i = j; continue;
      }
      // Normalize only operator tokens, after string/field tokenization. Literal contents stay byte-for-byte.
      const op = own(OP_WIDTH, c) ? OP_WIDTH[c] : c;
      const nc = src[i + 1], nextOp = own(OP_WIDTH, nc) ? OP_WIDTH[nc] : nc;
      const two = op + nextOp;
      if (two === '<=' || two === '>=' || two === '<>') { toks.push({ t: 'op', v: two }); i += 2; continue; }
      if ('+-*/^&=<>(),'.includes(op)) { toks.push({ t: 'op', v: op }); i++; continue; }
      throw FormulaError(`无法识别的字符 "${c}"（位置 ${i + 1}）`);
    }
    return toks;
  }

  /* ---------------- 语法分析（优先级爬升） ---------------- */
  const PREC = { '=': 1, '<>': 1, '<': 1, '>': 1, '<=': 1, '>=': 1, '&': 2, '+': 3, '-': 3, '*': 4, '/': 4, '^': 5 };

  function parse(src) {
    const toks = tokenize(src);
    let pos = 0;
    const peek = () => toks[pos];
    const next = () => toks[pos++];
    const expect = (v) => { const t = next(); if (!t || t.t !== 'op' || t.v !== v) throw FormulaError(`期望 "${v}"`); return t; };

    function parseExpr(minPrec) {
      let left = parseUnary();
      for (;;) {
        const t = peek();
        // 中缀 AND / OR（后面不是 "(" 时按运算符处理；带括号则走函数调用）
        if (t && t.t === 'id' && /^(AND|OR)$/i.test(t.v)) {
          const nx = toks[pos + 1];
          if (!(nx && nx.t === 'op' && nx.v === '(')) {
            const op = t.v.toUpperCase() === 'AND' ? 'AND' : 'OR';
            const prec = op === 'AND' ? 0.6 : 0.5;
            if (prec < minPrec) break;
            next();
            const right = parseExpr(prec + 0.1);
            left = { k: 'bin', op, l: left, r: right };
            continue;
          }
        }
        if (!t || t.t !== 'op' || !own(PREC, t.v) || PREC[t.v] < minPrec) break;
        next();
        const right = PREC[t.v] === 5 ? parseExpr(5) : parseExpr(PREC[t.v] + 1);
        left = { k: 'bin', op: t.v, l: left, r: right };
      }
      return left;
    }
    function parseUnary() {
      const t = peek();
      if (t && t.t === 'op' && t.v === '-') { next(); return { k: 'neg', v: parseUnary() }; }
      if (t && t.t === 'op' && t.v === '+') { next(); return parseUnary(); }
      // 前缀 NOT（后面不是 "(" 时按一元运算符处理，优先级介于比较和 AND 之间）
      if (t && t.t === 'id' && /^NOT$/i.test(t.v)) {
        const nx = toks[pos + 1];
        if (!(nx && nx.t === 'op' && nx.v === '(')) {
          next();
          return { k: 'not', v: parseExpr(0.7) };
        }
      }
      return parsePrimary();
    }
    function parsePrimary() {
      const t = next();
      if (!t) throw FormulaError('表达式意外结束');
      if (t.t === 'num') return { k: 'num', v: t.v };
      if (t.t === 'str') return { k: 'str', v: t.v };
      if (t.t === 'field') return { k: 'field', name: t.v };
      if (t.t === 'id') {
        const name = t.v;
        if (/^true$/i.test(name)) return { k: 'num', v: 1 };
        if (/^false$/i.test(name)) return { k: 'num', v: 0 };
        if (peek() && peek().t === 'op' && peek().v === '(') {
          next();
          const args = [];
          if (!(peek() && peek().v === ')')) {
            args.push(parseExpr(0));
            while (peek() && peek().v === ',') { next(); args.push(parseExpr(0)); }
          }
          expect(')');
          return { k: 'call', name, args };
        }
        return { k: 'field', name };
      }
      if (t.t === 'op' && t.v === '(') { const e = parseExpr(0); expect(')'); return e; }
      throw FormulaError(`意外的符号 "${t.v}"`);
    }
    const ast = parseExpr(0);
    if (pos < toks.length) throw FormulaError(`表达式末尾有多余内容 "${toks[pos].v}"`);
    return ast;
  }

  /* ---------------- 日期（Excel 序列数） ---------------- */
  const EPOCH = Date.UTC(1899, 11, 30);
  function toSerial(v) {
    if (v == null) return null;
    if (typeof v === 'number') return v;
    if (v instanceof Date) return Math.round((v.getTime() - EPOCH) / 86400000);
    const s = String(v);
    const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (m) return Math.round((Date.UTC(+m[1], +m[2] - 1, +m[3]) - EPOCH) / 86400000);
    const t = Date.parse(s);
    if (!isNaN(t)) return Math.round((t - EPOCH) / 86400000);
    throw FormulaError(`无法识别的日期 "${s}"`);
  }
  function fromSerial(n) { return new Date(EPOCH + Math.round(n) * 86400000); }
  function pad2(n) { return (n < 10 ? '0' : '') + n; }

  /* ---------------- 值语义（Excel 风格） ---------------- */
  function isNumLike(v) { return typeof v === 'number' || (typeof v === 'string' && v.trim() !== '' && !isNaN(Number(v))); }
  function toNum(v) { return typeof v === 'number' ? v : parseFloat(v); }
  function truthy(v) {
    if (v == null) return false;
    if (typeof v === 'number') return v !== 0;
    if (typeof v === 'string') { if (/^true$/i.test(v)) return true; if (/^false$/i.test(v) || v.trim() === '') return false; return v.trim() !== ''; }
    return !!v;
  }
  function compare(op, a, b) {
    if (a == null) a = (b == null || typeof b === 'number' || isNumLike(b)) ? 0 : '';
    if (b == null) b = (typeof a === 'number' || isNumLike(a)) ? 0 : '';
    let x, y;
    if (isNumLike(a) && isNumLike(b)) { x = toNum(a); y = toNum(b); }
    else { const normCmp = v => String(v).normalize('NFKC').replace(/\s*([()])\s*/g, ' $1 ').replace(/\s+/g, ' ').trim().toLowerCase(); x = normCmp(a); y = normCmp(b); }
    switch (op) {
      case '=': return x === y;
      case '<>': return x !== y;
      case '<': return x < y;
      case '>': return x > y;
      case '<=': return x <= y;
      case '>=': return x >= y;
    }
    throw FormulaError(`未知比较符 ${op}`);
  }

  /* ---------------- 内置函数 ---------------- */
  const numArgs = (args, n, name) => { if (args.length < n) throw FormulaError(`${name} 至少需要 ${n} 个参数`); };
  const num = (v, name) => { if (!isNumLike(v)) throw FormulaError(`${name} 需要数字参数，收到 "${v}"`); return toNum(v); };
  const str = (v) => v == null ? '' : String(v);

  const FUNCS = {
    IF: (a) => { if (a.length < 3) throw FormulaError('IF 需要 3 个参数'); return truthy(a[0]) ? a[1] : a[2]; },
    AND: (a) => a.every(truthy) ? 1 : 0,
    OR: (a) => a.some(truthy) ? 1 : 0,
    NOT: (a) => truthy(a[0]) ? 0 : 1,
    ISBLANK: (a) => (a[0] == null || a[0] === '') ? 1 : 0,
    ROUND: (a) => { numArgs(a, 2, 'ROUND'); const p = Math.pow(10, Math.round(num(a[1], 'ROUND'))); return Math.sign(num(a[0], 'ROUND')) * Math.round(Math.abs(num(a[0], 'ROUND')) * p + 1e-9) / p; },
    ROUNDUP: (a) => { numArgs(a, 2, 'ROUNDUP'); const p = Math.pow(10, Math.round(num(a[1], 'ROUNDUP'))); return Math.sign(num(a[0], 'ROUNDUP')) * Math.ceil(Math.abs(num(a[0], 'ROUNDUP')) * p - 1e-9) / p; },
    ROUNDDOWN: (a) => { numArgs(a, 2, 'ROUNDDOWN'); const p = Math.pow(10, Math.round(num(a[1], 'ROUNDDOWN'))); return Math.sign(num(a[0], 'ROUNDDOWN')) * Math.floor(Math.abs(num(a[0], 'ROUNDDOWN')) * p + 1e-9) / p; },
    ABS: (a) => Math.abs(num(a[0], 'ABS')),
    INT: (a) => Math.floor(num(a[0], 'INT')),
    MOD: (a) => { numArgs(a, 2, 'MOD'); const d = num(a[1], 'MOD'); return num(a[0], 'MOD') - d * Math.floor(num(a[0], 'MOD') / d); },
    MIN: (a) => Math.min(...a.map(v => num(v, 'MIN'))),
    MAX: (a) => Math.max(...a.map(v => num(v, 'MAX'))),
    SUM: (a) => a.reduce((s, v) => s + num(v, 'SUM'), 0),
    LEFT: (a) => { numArgs(a, 2, 'LEFT'); return str(a[0]).slice(0, Math.round(num(a[1], 'LEFT'))); },
    RIGHT: (a) => { numArgs(a, 2, 'RIGHT'); const n = Math.round(num(a[1], 'RIGHT')); return n <= 0 ? '' : str(a[0]).slice(-n); },
    MID: (a) => { numArgs(a, 3, 'MID'); return str(a[0]).substr(Math.round(num(a[1], 'MID')) - 1, Math.round(num(a[2], 'MID'))); },
    LEN: (a) => str(a[0]).length,
    TRIM: (a) => str(a[0]).trim(),
    UPPER: (a) => str(a[0]).toUpperCase(),
    LOWER: (a) => str(a[0]).toLowerCase(),
    CONCAT: (a) => a.map(str).join(''),
    FIND: (a) => { numArgs(a, 2, 'FIND'); const i = str(a[1]).indexOf(str(a[0])); if (i < 0) throw FormulaError('FIND 未找到子串'); return i + 1; },
    SEARCH: (a) => { numArgs(a, 2, 'SEARCH'); const i = str(a[1]).toLowerCase().indexOf(str(a[0]).toLowerCase()); if (i < 0) throw FormulaError('SEARCH 未找到子串'); return i + 1; },
    SUBSTITUTE: (a) => { numArgs(a, 3, 'SUBSTITUTE'); return str(a[0]).split(str(a[1])).join(str(a[2])); },
    DATE: (a) => { numArgs(a, 3, 'DATE'); return Math.round((Date.UTC(Math.round(num(a[0], 'DATE')), Math.round(num(a[1], 'DATE')) - 1, Math.round(num(a[2], 'DATE'))) - EPOCH) / 86400000); },
    YEAR: (a) => { const s = toSerial(a[0]); return s == null ? null : fromSerial(s).getUTCFullYear(); },
    MONTH: (a) => { const s = toSerial(a[0]); return s == null ? null : fromSerial(s).getUTCMonth() + 1; },
    DAY: (a) => { const s = toSerial(a[0]); return s == null ? null : fromSerial(s).getUTCDate(); },
    EOMONTH: (a) => { numArgs(a, 2, 'EOMONTH'); const s = toSerial(a[0]); const d = fromSerial(s); const e = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1 + Math.round(num(a[1], 'EOMONTH')), 0)); return Math.round((e.getTime() - EPOCH) / 86400000); },
    TODAY: () => Math.floor(Date.now() / 86400000) - Math.floor(EPOCH / 86400000) + 1,
    TEXT: (a) => {
      numArgs(a, 2, 'TEXT'); const fmt = str(a[1]);
      const v = a[0];
      if (/y/i.test(fmt)) {
        const s = toSerial(v); if (s == null) return '';
        const d = fromSerial(s);
        return fmt.replace(/yyyy/gi, String(d.getUTCFullYear())).replace(/mm/gi, pad2(d.getUTCMonth() + 1)).replace(/dd/gi, pad2(d.getUTCDate()));
      }
      const n = num(v, 'TEXT');
      if (/0[,.]*0*/.test(fmt)) {
        const dec = (fmt.split('.')[1] || '').length;
        return n.toLocaleString('en-US', { minimumFractionDigits: dec, maximumFractionDigits: dec });
      }
      return String(n);
    },
    IN: (a) => { numArgs(a, 2, 'IN'); const v = a[0]; return a.slice(1).some(x => compare('=', v, x)) ? 1 : 0; },
    REGEXMATCH: (a) => { numArgs(a, 2, 'REGEXMATCH'); try { return new RegExp(str(a[1]), 'i').test(str(a[0])) ? 1 : 0; } catch (e) { throw FormulaError(`REGEXMATCH 正则无效: ${e.message}`); } },
  };

  /* ---------------- 求值 ---------------- */
  function evalNode(node, ctx) {
    switch (node.k) {
      case 'num': return node.v;
      case 'str': return node.v;
      case 'neg': return -num(evalNode(node.v, ctx), '一元负号');
      case 'field': {
        const key = node.name.toLowerCase();
        if (own(ctx.fields, key)) return ctx.fields[key];
        if (CONTEXT_FUNCTIONS.has(key) && own(ctx.fns, key) && typeof ctx.fns[key] === 'function') return ctx.fns[key]();
        throw FormulaError(`未知字段 "${node.name}"（可用字段见公式帮助面板）`);
      }
      case 'call': {
        const name = node.name.toLowerCase();
        // New IF skips the inactive branch. Legacy retains its eager argument evaluation.
        if (name === 'if' && ctx.expression_version === 'preset-v1') {
          return evalNode(truthy(evalNode(node.args[0], ctx)) ? node.args[1] : node.args[2], ctx);
        }
        // Only the engine's four named business actions may use an injected implementation.
        if (CONTEXT_FUNCTIONS.has(name) && own(ctx.fns, name) && typeof ctx.fns[name] === 'function') {
          const args = node.args.map(a => evalNode(a, ctx));
          const fn = ctx.fns[name];
          return fn.length === 0 ? fn() : fn(args);
        }
        if (FUNCS_LOWER.has(name)) {
          const args = node.args.map(a => evalNode(a, ctx));
          return FUNCS[FUNCS_LOWER.get(name)](args);
        }
        throw FormulaError(`未知函数 "${node.name}"`);
      }
      case 'not':
        return truthy(evalNode(node.v, ctx)) ? 0 : 1;
      case 'bin': {
        const op = node.op;
        if (op === '&') return str(evalNode(node.l, ctx)) + str(evalNode(node.r, ctx));
        if (op === 'AND') return (truthy(evalNode(node.l, ctx)) && truthy(evalNode(node.r, ctx))) ? 1 : 0;
        if (op === 'OR') return (truthy(evalNode(node.l, ctx)) || truthy(evalNode(node.r, ctx))) ? 1 : 0;
        if (['=', '<>', '<', '>', '<=', '>='].includes(op)) {
          return compare(op, evalNode(node.l, ctx), evalNode(node.r, ctx)) ? 1 : 0;
        }
        const a = evalNode(node.l, ctx), b = evalNode(node.r, ctx);
        switch (op) {
          case '+': return num(a, '+') + num(b, '+');
          case '-': return num(a, '-') - num(b, '-');
          case '*': return num(a, '*') * num(b, '*');
          case '/': { const d = num(b, '/'); if (d === 0) throw FormulaError('除以零'); return num(a, '/') / d; }
          case '^': return Math.pow(num(a, '^'), num(b, '^'));
        }
        throw FormulaError(`未知运算符 ${op}`);
      }
    }
    throw FormulaError('内部错误：未知 AST 节点');
  }

  /* ---------------- 对外接口 ---------------- */
  const cache = new Map(), checked = new Map();
  Object.freeze(FUNCS);
  const FUNCS_LOWER = new Map(Object.keys(FUNCS).map(k => [k.toLowerCase(), k]));
  function catalog() {
    if (global.JERuleCatalog) return global.JERuleCatalog;
    if (typeof require === 'function') return require('./rule_catalog.js');
    throw FormulaError('规则字段目录未加载');
  }
  function semantics(options) {
    const opts = options || {}, version = opts.expression_version || (opts.legacy === false ? 'preset-v1' : 'legacy');
    if (version !== 'legacy' && version !== 'preset-v1') throw FormulaError('未知表达式版本 "' + version + '"');
    return { expression_version: version, target: opts.target || 'flow', legacy: version === 'legacy' };
  }
  function check(ast, src, opts) {
    const key = opts.target + '\u0000' + opts.expression_version + '\u0000' + src;
    if (!checked.has(key)) {
      const errors = catalog().validateAst(ast, opts);
      if (errors.length) throw FormulaError(errors.join('；'));
      if (checked.size >= 2000) checked.clear();
      checked.set(key, true);
    }
  }
  /** Compile validates names, signatures and types even in unreachable branches. */
  function compile(src, options) {
    if (typeof src !== 'string' || src.trim() === '') return null;
    let ast = cache.get(src);
    if (!ast) { ast = parse(src); if (cache.size >= 2000) cache.clear(); cache.set(src, ast); }
    const opts = semantics(options);
    check(ast, src, opts);
    return {
      src,
      eval(ctx) {
        ctx = ctx || {};
        const effective = semantics(Object.assign({}, ctx, options || {}));
        check(ast, src, effective);
        return evalNode(ast, Object.assign({}, ctx, effective));
      },
    };
  }
  function evaluate(src, ctx) { const c = compile(src, semantics(ctx)); return c ? c.eval(ctx) : null; }

  global.JEFormula = {
    compile, evaluate, tokenize, parse,
    FUNCS,
    listFunctions() {
      return Object.keys(FUNCS).map(k => ({ name: k }));
    },
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = global.JEFormula;
})(typeof window !== 'undefined' ? window : globalThis);


/* Shared, closed rule vocabulary for generation and quality rules. */
(function (global) {
  'use strict';
  const own = (o, k) => o != null && Object.prototype.hasOwnProperty.call(o, k);
  const TARGETS = ['flow', 'voucher', 'line', 'balance'];
  const QUALITY_TARGETS = TARGETS.map(t => 'quality_' + t);
  const field = (key, label, type, aliases, derived, description) => Object.freeze({ key, label, type,
    aliases: Object.freeze(aliases || []), derived: !!derived, ...(description ? { description } : {}) });
  const COMMON = [field('entity', '主体', 'string', ['主体', '实体']), field('bank', '银行', 'string', ['银行']),
    field('acct_no', '来源账号', 'string', ['账号', '账户']), field('currency', '币种', 'string', ['币种']),
    field('book_id', '账套ID', 'string'), field('id', '记录ID', 'string')];
  const DATES = [field('date', '日期序列数', 'date', ['日期']), field('date_iso', '日期文本', 'string')];
  const FIELDS = Object.freeze({
    flow: COMMON.concat(DATES, [field('year', '年份', 'number', [], true), field('month', '月份', 'number', [], true),
      field('amount', '原币金额', 'number', ['金额', '原币金额']), field('amount_rounded', '取整金额', 'number', ['取整金额']),
      field('amount_usd', '美元金额', 'number', ['美元金额', 'usd金额']), field('fx', '行内汇率', 'number', ['汇率']),
      field('effective_fx', '有效汇率', 'number', ['有效汇率'], true), field('fx_source', '汇率来源', 'string', ['汇率来源'], true),
      field('description', '摘要', 'string', ['描述', '摘要']), field('account_name', '业务类型', 'string', ['业务类型', 'account name', '科目名']),
      field('project', '项目', 'string', ['项目']), field('row', '来源行号', 'number'), field('rule_override', '指定规则', 'string'),
      field('include_in_je', '参与生成JE', 'boolean')]),
    voucher: COMMON.concat(DATES, [field('period', '期间', 'string'), field('status', '凭证状态', 'string'), field('rule_code', '规则代码', 'string'),
      field('paired', '配对凭证', 'boolean'), field('line_count', '分录行数', 'number', [], true), field('source_count', '来源笔数', 'number', [], true),
      field('debit_cents', '借方USD分值', 'number', [], true), field('credit_cents', '贷方USD分值', 'number', [], true),
      field('diff_cents', '借减贷USD分值', 'number', [], true), field('debit_usd', '借方USD合计', 'number', [], true),
      field('credit_usd', '贷方USD合计', 'number', [], true), field('diff_usd', '借减贷USD差额', 'number', [], true)]),
    line: COMMON.concat(DATES, [field('period', '期间', 'string'), field('rule_code', '规则代码', 'string'), field('dr_cr', '借贷方向', 'string'),
      field('code', '科目代码', 'string'), field('amount_cents', '原币分值', 'number'), field('usd_cents', 'USD分值', 'number'),
      field('amount', '原币金额', 'number', [], true), field('amount_usd', '美元金额', 'number', [], true), field('desc', '摘要', 'string'),
      field('project', '项目', 'string'), field('source_flow_id', '来源流水ID', 'string'), field('rule_line_index', '规则行序号', 'number'),
      field('residual', '残差行', 'boolean')]),
    balance: COMMON.concat([field('start_date', '区间开始日', 'string'), field('end_date', '区间结束日', 'string'),
      field('checkpoint_id', '余额记录ID', 'string'), field('checkpoint_type', '余额类型', 'string'),
      ...['opening', 'receipts', 'payments', 'flow', 'expected', 'actual', 'diff'].map((k, i) => field(k + '_cents',
        ['期初', '收入', '支出', '净流水', '应有期末', '银行期末', '银行减应有差额'][i] + '分值', 'number', [], true)),
      ...['opening', 'receipts', 'payments', 'expected', 'actual', 'diff'].map((k, i) => field(k,
        ['期初', '收入', '支出', '应有期末', '银行期末', '银行减应有差额'][i], 'number', [], true)),
      field('executed', '已执行核对', 'boolean'), field('pass', '核对通过', 'boolean'), field('status', '核对状态', 'string'),
      field('has_opening', '有期初', 'boolean'), field('has_ending', '有期末', 'boolean')]),
  });
  // Quality facts must never enter fields('flow'): that vocabulary is also an Excel generation contract.
  const qfield = (key, label, type, description) => field(key, label, type, [], true, description);
  const QUALITY_FIELDS = Object.freeze({
    quality_flow: FIELDS.flow.concat([
      qfield('row_fx_invalid', '行内汇率无效或非正', 'boolean', '原行 fx 非空且不是有限数，或数值 ≤0；空白可交由有效汇率判断。月度回退不会掩盖行内坏值。'),
      qfield('effective_fx_valid', '有效汇率为正且唯一', 'boolean', 'JEEngine.amountModel 的 effectiveFx 为有限正数；沿用行内→唯一月度→USD=1的取值顺序。'),
      qfield('date_valid', '原始日期有效', 'boolean', '原行 date 经引擎 validDate 严格核对；2026-02-30 等归一化日期无效。'),
      qfield('currency_valid', '原始币种有效', 'boolean', '原行 currency 去首尾空格后严格为大写 A–Z 三字母。'),
      qfield('amount_valid', '原始金额有效', 'boolean', '原行 amount 非空且可转为有限数；0有效，不使用覆盖值或模型金额替代必填检查。'),
      qfield('mapping_conflict', '现金映射存在冲突', 'boolean', '共享主数据索引按主体＋银行＋币种判断冲突，保留冲突全部来源。'),
      qfield('cash_code', '映射现金科目', 'string', '共享主数据索引的 cash_code；无映射或冲突时为空。不猜首条/末条。'),
      field('status', '流水分类状态', 'string', [], false, '原行 status，如 bookable、excluded、unmatched、error、tiny。'),
      field('pairing_unmatched', '配对失败标记', 'boolean', [], false, '凭证配对结果。为真表示本笔没有形成可用配对；质量规则用此值决定是否报告。'),
      field('voucher_id', '关联JE ID', 'string', [], false, '原行 voucher_id；尚无关联时为空。'),
      field('rule_code', '生成规则代码', 'string', [], false, '原行 rule_code。'),
      qfield('generation_error', '本次生成错误候选', 'boolean', '来自本次 generationErrors 的独立候选；普通流水候选为否。'),
      qfield('generation_message', '本次生成错误说明', 'string', 'generationErrors 的 msg/message；没有关联流水时其他流水字段为空。'),
      qfield('duplicate_count', '相同业务要素笔数', 'number', '疑似重复口径：原 canonical 键分组，含单笔组；同组仅判断一次并关联整组。其他逐笔口径为1。'),
      qfield('candidate_kind', '候选来源类型', 'string', 'flow普通流水、mapping无流水主数据冲突、generation_error生成错误、duplicate_group重复分组。'),
    ]),
    quality_voucher: FIELDS.voucher.concat([
      qfield('recalc_executed', '来源复算已执行', 'boolean', '共享 JEValidate 按 rule_snapshot、全部来源和当前主数据成功重建一张 JE 时为真。缺资料或失败时为否。'),
      qfield('recalc_pass', '来源复算一致', 'boolean', '已执行且全部分录方向、科目、币种、金额分值、摘要及项目逐行一致。'),
      qfield('expected_debit_cents', '复算借方分值', 'number', '共享复算的 expectedDebitCents；单币种按原币，跨币种按USD。未执行时为空。'),
      qfield('actual_debit_cents', '现存借方分值', 'number', '共享复算的 actualDebitCents，口径同复算借方分值；未执行时为空。'),
      qfield('recalc_message', '来源复算说明', 'string', '共享复算的不一致、缺资料或运行错误说明。'),
      qfield('candidate_kind', '候选来源类型', 'string', 'voucher逐张JE；共享校验整体失败时仅有错误及未执行事实，其他字段为空。'),
    ]),
    quality_line: FIELDS.line,
    quality_balance: FIELDS.balance.concat([
      qfield('group_ambiguous', '银行组有歧义', 'boolean', '空账号＋同日＋同类余额有多条；按整组暂停区间，不把未执行视为余额错账。'),
      qfield('collision_count', '冲突日期及类型组数', 'number', '分组歧义口径：同日同类余额重复的槽位数。普通区间候选无此值。'),
      qfield('checkpoint_count', '整组余额记录数', 'number', '分组歧义口径：该主体＋银行＋账号＋币种全部余额记录数。'),
      qfield('flow_count', '整组流水笔数', 'number', '分组歧义口径：整组关联流水数，问题定位保留全部flow IDs。'),
      qfield('candidate_kind', '候选来源类型', 'string', 'interval银行区间或坏日期；bank_group整组歧义检查。executed为否时差额为空；首个opening仅为锚点。'),
    ]),
  });
  function fields(target) {
    target = target || 'flow';
    if (own(QUALITY_FIELDS, target)) return QUALITY_FIELDS[target].slice();
    if (!own(FIELDS, target)) throw new Error('未知规则对象 "' + target + '"');
    return FIELDS[target].slice();
  }
  function lookup(target) {
    const map = new Map();
    fields(target).forEach(f => [f.key].concat(f.aliases).forEach(k => map.set(k.toLowerCase(), f)));
    return map;
  }
  const SIGS = [];
  function sig(name, min, max, args, result, group, label, template, targets) {
    SIGS.push(Object.freeze({ name, minArgs: min, maxArgs: max, args: Object.freeze(args), result, group, label: label || name,
      template: template || name + '()', targets: Object.freeze((targets || TARGETS).flatMap(t => [t, 'quality_' + t])) }));
  }
  sig('IF', 3, 3, ['logical', 'scalar', 'scalar'], 'branch', 'logic', '条件取值', 'IF(条件,成立时值,否则值)');
  sig('AND', 1, Infinity, ['logical'], 'boolean', 'logic', '全部成立', 'AND(条件一,条件二)');
  sig('OR', 1, Infinity, ['logical'], 'boolean', 'logic', '任一成立', 'OR(条件一,条件二)');
  sig('NOT', 1, 1, ['logical'], 'boolean', 'logic', '取反', 'NOT(条件)');
  sig('ISBLANK', 1, 1, ['scalar'], 'boolean', 'logic', '为空', 'ISBLANK({{currency}})');
  sig('IN', 2, Infinity, ['scalar'], 'boolean', 'logic', '属于候选集合', 'IN({{currency}},"USD","EUR")');
  ['ROUND', 'ROUNDUP', 'ROUNDDOWN'].forEach(n => sig(n, 2, 2, ['number', 'number'], 'number', 'math', n, n + '({{amount_usd}},2)'));
  ['ABS', 'INT'].forEach(n => sig(n, 1, 1, ['number'], 'number', 'math', n, n + '({{amount_usd}})'));
  sig('MOD', 2, 2, ['number', 'number'], 'number', 'math', '余数', 'MOD({{amount_usd}},2)');
  ['MIN', 'MAX', 'SUM'].forEach(n => sig(n, 1, Infinity, ['number'], 'number', 'math', n, n + '({{amount_usd}},0)'));
  ['LEFT', 'RIGHT'].forEach(n => sig(n, 2, 2, ['string', 'number'], 'string', 'text', n, n + '({{description}},10)'));
  sig('MID', 3, 3, ['string', 'number', 'number'], 'string', 'text', '截取摘要', 'MID({{description}},1,10)');
  ['LEN', 'TRIM', 'UPPER', 'LOWER'].forEach(n => sig(n, 1, 1, ['string'], n === 'LEN' ? 'number' : 'string', 'text', n, n + '({{description}})'));
  sig('CONCAT', 1, Infinity, ['scalar'], 'string', 'text', '连接摘要', 'CONCAT({{description}}," ",{{project}})');
  ['FIND', 'SEARCH'].forEach(n => sig(n, 2, 2, ['string', 'string'], 'number', 'text', n, n + '("关键词",{{description}})'));
  sig('SUBSTITUTE', 3, 3, ['string', 'string', 'string'], 'string', 'text', '替换摘要', 'SUBSTITUTE({{description}},"原文","新文")');
  sig('REGEXMATCH', 2, 2, ['string', 'string'], 'boolean', 'text', '摘要模式匹配', 'REGEXMATCH({{description}},"关键词")');
  sig('DATE', 3, 3, ['number', 'number', 'number'], 'date', 'date', '日期', 'DATE(2026,1,1)');
  ['YEAR', 'MONTH', 'DAY'].forEach(n => sig(n, 1, 1, ['date'], 'number', 'date', n, n + '({{date}})'));
  sig('EOMONTH', 2, 2, ['date', 'number'], 'date', 'date', '月末', 'EOMONTH({{date}},0)');
  sig('TODAY', 0, 0, [], 'date', 'date', '今天', 'TODAY()');
  sig('TEXT', 2, 2, ['scalar', 'string'], 'string', 'date', '日期或金额格式化', 'TEXT({{date}},"yyyy-mm-dd")');
  sig('CASHACC', 0, 0, [], 'string', 'business', '现金科目', 'CASHACC()', ['flow']);
  sig('ACCNAME', 1, 2, ['code', 'string'], 'string', 'business', '科目名称', 'ACCNAME(CASHACC())', ['flow']);
  sig('FXRATE', 0, 2, ['string', 'date'], 'number', 'business', '月度汇率查找', 'FXRATE({{currency}},{{date}})', ['flow']);
  sig('INVEST', 1, 1, ['string'], 'string', 'business', '投资参考', 'INVEST({{project}})', ['flow']);
  const FUNCTIONS = new Map(SIGS.map(s => [s.name.toLowerCase(), s]));
  function functions(target) { fields(target); return SIGS.filter(s => s.targets.includes(target || 'flow')).slice(); }
  function formula() { return global.JEFormula || (typeof require === 'function' ? require('./formula.js') : null); }
  function validateAst(ast, options) {
    const opts = options || {}, target = opts.target || 'flow', errors = [], legacy = opts.legacy !== false;
    let names;
    try { names = lookup(target); } catch (e) { return [e.message]; }
    function error(msg) { if (!errors.includes(msg)) errors.push(msg); }
    const numeric = t => ['number', 'date', 'boolean'].includes(t);
    function accepts(expected, type, node) {
      if (type === 'unknown' || type === 'null' || expected === 'scalar') return true;
      if (expected === 'logical') return legacy || numeric(type);
      if (expected === 'code') return ['string', 'number'].includes(type);
      if (expected === 'date') {
        if (node.k === 'str') return !Number.isNaN(Date.parse(node.v));
        return ['date', 'number', 'string'].includes(type);
      }
      if (expected === 'number') {
        if (node.k === 'str') return node.v.trim() !== '' && Number.isFinite(Number(node.v));
        return numeric(type) || (legacy && type === 'string');
      }
      return expected === type || (legacy && expected === 'string');
    }
    function walk(n) {
      if (!n || typeof n !== 'object') { error('无效AST节点'); return 'unknown'; }
      if (n.k === 'num') return 'number';
      if (n.k === 'str') return 'string';
      if (n.k === 'field') {
        const key = String(n.name).toLowerCase();
        if (names.has(key)) return names.get(key).type;
        // Legacy permits the four engine functions without parentheses only when zero arguments are valid.
        const s = FUNCTIONS.get(key);
        if (legacy && s && s.minArgs === 0 && s.group === 'business' && s.targets.includes(target)) return s.result;
        error('未知字段 "' + n.name + '"（当前对象 ' + target + '）'); return 'unknown';
      }
      if (n.k === 'call') {
        const types = n.args.map(walk), s = FUNCTIONS.get(String(n.name).toLowerCase());
        if (!s || !s.targets.includes(target)) { error('未知函数 "' + n.name + '"（当前对象 ' + target + '）'); return 'unknown'; }
        // Old IF evaluates all arguments, including ignored trailing arguments. Keep this arity in legacy.
        const max = legacy && s.name === 'IF' ? Infinity : s.maxArgs;
        const min = legacy && ['AND', 'OR', 'SUM', 'CONCAT', 'MIN', 'MAX'].includes(s.name) ? 0 : s.minArgs;
        if (n.args.length < min || n.args.length > max) error(s.name + ' 参数数量应为 ' +
          (min === max ? min : min + '–' + (Number.isFinite(max) ? max : '多')) + '，收到 ' + n.args.length);
        types.forEach((t, i) => {
          const expected = s.args[Math.min(i, s.args.length - 1)];
          if (expected && !accepts(expected, t, n.args[i])) error(s.name + ' 第' + (i + 1) + '参数类型应为 ' + expected + '，收到 ' + t);
        });
        if (s.name === 'REGEXMATCH' && n.args[1] && n.args[1].k === 'str') {
          try { new RegExp(n.args[1].v, 'i'); } catch (e) { error('REGEXMATCH 正则无效: ' + e.message); }
        }
        if (!legacy && s.name === 'IN' && types.length) {
          types.slice(1).forEach((t, i) => {
            const a = types[0], value = n.args[i + 1];
            if (a !== 'unknown' && t !== 'unknown' && a !== t && !(numeric(a) && numeric(t)) &&
                !(value.k === 'str' && accepts('number', t, value) && numeric(a)) &&
                !(n.args[0].k === 'str' && accepts('number', a, n.args[0]) && numeric(t)))
              error('IN 第' + (i + 2) + '参数类型与待比较字段不一致');
          });
        }
        if (s.name === 'IF') {
          if (!legacy && types[1] && types[2] && types[1] !== 'unknown' && types[2] !== 'unknown' &&
              types[1] !== types[2] && !(numeric(types[1]) && numeric(types[2]))) error('IF 两个取值分支类型不一致');
          return types[1] === types[2] ? types[1] : (numeric(types[1]) && numeric(types[2]) ? 'number' : 'unknown');
        }
        return s.result;
      }
      if (n.k === 'neg' || n.k === 'not') {
        const t = walk(n.v);
        if (!accepts(n.k === 'neg' ? 'number' : 'logical', t, n.v)) error((n.k === 'neg' ? '一元负号' : 'NOT') + ' 参数类型错误');
        return n.k === 'neg' ? 'number' : 'boolean';
      }
      if (n.k === 'bin') {
        const a = walk(n.l), b = walk(n.r);
        if (n.op === '&') return 'string';
        if (['AND', 'OR'].includes(n.op)) {
          if (!accepts('logical', a, n.l) || !accepts('logical', b, n.r)) error(n.op + ' 需要逻辑条件');
          return 'boolean';
        }
        if (['=', '<>', '<', '<=', '>', '>='].includes(n.op)) {
          if (!legacy && a !== 'unknown' && b !== 'unknown' && a !== b && !(numeric(a) && numeric(b)) &&
              !(n.l.k === 'str' && accepts('number', a, n.l) && numeric(b)) &&
              !(n.r.k === 'str' && accepts('number', b, n.r) && numeric(a))) error('比较两侧类型不一致: ' + a + ' / ' + b);
          return 'boolean';
        }
        if (!['+', '-', '*', '/', '^'].includes(n.op)) error('未知运算符 ' + n.op);
        if (!accepts('number', a, n.l) || !accepts('number', b, n.r)) error(n.op + ' 需要数字参数');
        return 'number';
      }
      error('未知AST节点 ' + n.k); return 'unknown';
    }
    const resultType = walk(ast);
    if (opts.expectedType && !accepts(opts.expectedType, resultType, ast)) error('表达式结果类型应为 ' + opts.expectedType + '，收到 ' + resultType);
    return errors;
  }
  function validateExpression(src, options) {
    if (typeof src !== 'string' || !src.trim()) return ['表达式不能为空'];
    const opts = Object.assign({ legacy: false }, options || {});
    try { return validateAst(formula().parse(src), opts); } catch (e) { return [e.message]; }
  }
  function presets(target) {
    const keys = new Set(fields(target).map(f => f.key));
    const items = functions(target).map(s => ({ id: s.name.toLowerCase(), label: s.label, group: s.group, template: s.template,
      description: s.name + '：' + s.minArgs + (s.maxArgs === s.minArgs ? '' : '–' + (Number.isFinite(s.maxArgs) ? s.maxArgs : '多')) + '个参数' }));
    items.push({ id: 'equal', label: '等于', group: 'logic', template: '{{currency}}="USD"', description: '精确比较；沿用引擎大小写及空格语义' },
      { id: 'not_equal', label: '不等于', group: 'logic', template: '{{currency}}<>"USD"', description: '不等比较' },
      { id: 'greater', label: '大于', group: 'logic', template: '{{amount_usd}}>0', description: '数值比较' },
      { id: 'less_equal', label: '小于等于', group: 'logic', template: '{{amount_usd}}<=0', description: '数值比较' });
    const replacements = {
      description: keys.has('description') ? 'description' : keys.has('desc') ? 'desc' : 'entity',
      amount_usd: keys.has('amount_usd') ? 'amount_usd' : keys.has('diff_usd') ? 'diff_usd' : 'diff',
      date: keys.has('date') ? 'date' : 'end_date',
      project: keys.has('project') ? 'project' : 'entity',
    };
    // These are shipped templates, never user expression source or quoted user text.
    return items.map(p => Object.assign({}, p, { template: p.template.replace(/\{\{([^}]+)\}\}/g,
      (token, key) => '{{' + (own(replacements, key) ? replacements[key] : key) + '}}') }))
      .filter(p => [...p.template.matchAll(/\{\{([^}]+)\}\}/g)].every(m => keys.has(m[1])));
  }
  function expressionEntries(rule) {
    const result = [];
    function collect(o, prefix) {
      if (!o || typeof o !== 'object') return;
      Object.keys(o).forEach(k => { if ((/_expr$/.test(k) || k === 'expression') && typeof o[k] === 'string' && o[k].trim())
        result.push({ object: o, key: k, path: prefix + k, src: o[k] }); });
    }
    collect(rule, ''); collect(rule.pairing, 'pairing.');
    (Array.isArray(rule.lines) ? rule.lines : []).forEach((l, i) => collect(l, 'lines[' + i + '].'));
    return result;
  }
  function toPresetRule(rule) {
    if (!rule || typeof rule !== 'object' || Array.isArray(rule)) {
      const diagnostics = ['规则必须是对象'];
      return { ok: false, diagnostics, errors: diagnostics.slice(), rule: rule == null ? null : JSON.parse(JSON.stringify(rule)) };
    }
    const copy = JSON.parse(JSON.stringify(rule)), diagnostics = [], target = copy.target || 'flow';
    const entries = expressionEntries(copy), names = lookup(TARGETS.concat(QUALITY_TARGETS).includes(target) ? target : 'flow');
    const current = copy.expression_version || 'legacy';
    if (!['legacy', 'preset-v1'].includes(current)) diagnostics.push('未知表达式版本 ' + current);
    function pending() {
      copy.expression_migration = { status: 'pending', diagnostics: diagnostics.slice() };
      return { ok: false, diagnostics, errors: diagnostics.slice(), rule: copy };
    }
    function render(n) {
      if (n.k === 'num') return String(n.v);
      if (n.k === 'str') return '"' + n.v.replace(/"/g, '""') + '"';
      if (n.k === 'field') {
        const key = n.name.toLowerCase();
        if (names.has(key)) return '{{' + names.get(key).key + '}}';
        return n.name.toUpperCase() + '()';
      }
      if (n.k === 'neg') return '(-' + render(n.v) + ')';
      if (n.k === 'not') return '(NOT ' + render(n.v) + ')';
      if (n.k === 'bin') return '(' + render(n.l) + ' ' + n.op + ' ' + render(n.r) + ')';
      if (n.k === 'call') return n.name.toUpperCase() + '(' + n.args.map(render).join(',') + ')';
      throw new Error('未知AST节点');
    }
    // Legacy eagerly evaluates IF. Only total literal branches can be migrated without hiding a possible error.
    function total(n) {
      return n.k === 'num' || n.k === 'str' || (n.k === 'neg' && total(n.v) && n.v.k === 'num');
    }
    function inspect(n, path) {
      if (n.k === 'call') {
        if (n.name.toUpperCase() === 'IF' && (!total(n.args[1]) || !total(n.args[2]) || n.args.length !== 3))
          diagnostics.push(path + ': 旧IF会计算全部分支，无法证明短路转换等价，请手动确认后转换');
        n.args.forEach(a => inspect(a, path));
      } else if (n.k === 'bin') { inspect(n.l, path); inspect(n.r, path); }
      else if (n.k === 'not' || n.k === 'neg') inspect(n.v, path);
    }
    const rewrites = [];
    entries.forEach(e => {
      const errs = validateExpression(e.src, { target, legacy: current === 'legacy' });
      diagnostics.push(...errs.map(msg => e.path + ': ' + msg));
      if (errs.length) return;
      const ast = formula().parse(e.src);
      if (current === 'legacy') inspect(ast, e.path);
      const text = current === 'preset-v1' ? e.src : render(ast);
      diagnostics.push(...validateExpression(text, { target, legacy: false }).map(msg => e.path + ': ' + msg));
      rewrites.push({ e, text });
    });
    if (diagnostics.length) return pending();
    if (current === 'legacy') {
      copy.legacy_expressions = Object.assign({}, copy.legacy_expressions || {});
      rewrites.forEach(({ e, text }) => { if (!own(copy.legacy_expressions, e.path)) copy.legacy_expressions[e.path] = e.src; e.object[e.key] = text; });
      copy.expression_migration = { status: 'converted', from: 'legacy' };
    }
    copy.expression_version = 'preset-v1';
    return copy;
  }
  global.JERuleCatalog = { fields, functions, presets, validateExpression, validateAst, toPresetRule, expressionEntries,
    targets: TARGETS.slice(), qualityTargets: QUALITY_TARGETS.slice(), version: 'preset-v1' };
  if (typeof module !== 'undefined' && module.exports) module.exports = global.JERuleCatalog;
})(typeof window !== 'undefined' ? window : globalThis);


/* Acct Mapping：现金科目仅按 Entity + bank + Currency；旧账号只保留为来源信息。 */
(function (global) {
  'use strict';
  const text = value => value == null ? '' : String(value).trim();
  const isCash = nature => text(nature).toLowerCase() === 'cash';
  const validCashCurrency = value => /^(?:[A-Z]{3}|USDC)$/.test(text(value));
  const accountKey = (entity, code) => JSON.stringify([text(entity), text(code)]);

  function cashDefaults(bank, currency) {
    const b = text(bank), c = text(currency).toUpperCase(), warnings = [];
    if (!b) warnings.push({ field: 'bank', original_value: bank == null ? null : bank, value: 'TBD', default_value: 'TBD', severity: 'warn', msg: 'Cash 缺少 Bank，已默认 TBD' });
    if (!c) warnings.push({ field: 'currency', original_value: currency == null ? null : currency, value: 'USD', default_value: 'USD', severity: 'warn', msg: 'Cash 缺少 Currency，已默认 USD' });
    return { bank: b || 'TBD', currency: c || 'USD', warnings };
  }
  function cashKey(entity, bank, currency) {
    const defaults = cashDefaults(bank, currency);
    return [text(entity), defaults.bank, defaults.currency].join('\u0001');
  }
  function coaRows(master) {
    if (Array.isArray(master && master.coa)) return master.coa.map(r => ({ ...r, entity: text(r.entity), code: text(r.code), name: text(r.name) }));
    return Object.entries(master && master.coa || {}).flatMap(([entity, rows]) => (rows || []).map(r => ({ ...r, entity: text(entity), code: text(r.code), name: text(r.name) })));
  }
  function reference(row, index) {
    return { id: row.id == null ? null : row.id, source_id: row.source_id == null ? null : row.source_id,
      sheet: row.source_sheet || row.sheet || 'bank_accounts', row: row.source_row == null ? (row.row == null ? index + 1 : row.row) : row.source_row,
      acct_no: row.acct_no == null ? null : row.acct_no };
  }

  /** rows/byKey 仅含可用唯一三键；allRows 保留冲突目标，conflicts 不会使整页抛错。 */
  function normalizeBankMappings(masterOrBankRows) {
    const master = Array.isArray(masterOrBankRows) ? {} : masterOrBankRows || {};
    const bankRows = Array.isArray(masterOrBankRows) ? masterOrBankRows : master.bank_accounts || [];
    const names = new Map(), warnings = [], groups = new Map();
    const addName = (entity, code, name) => {
      if (!name) return;
      const key = accountKey(entity, code);
      if (!names.has(key)) names.set(key, new Set());
      names.get(key).add(name);
    };
    coaRows(master).forEach(r => addName(r.entity, r.code, r.name));
    bankRows.forEach(r => {
      if (r && (!text(r.nature) || isCash(r.nature))) addName(text(r.entity), text(r.cash_code == null ? r.code : r.cash_code), text(r.account_name == null ? r.name : r.account_name));
    });
    bankRows.forEach((raw, index) => {
      if (!raw || (text(raw.nature) && !isCash(raw.nature))) return;
      const defaults = cashDefaults(raw.bank, raw.currency), ref = reference(raw, index);
      defaults.warnings.forEach(w => warnings.push({ ...w, ...ref }));
      const entity = text(raw.entity), code = text(raw.cash_code == null ? raw.code : raw.cash_code);
      const availableNames = names.get(accountKey(entity, code)) || new Set();
      const name = text(raw.account_name == null ? raw.name : raw.account_name) || (availableNames.size === 1 ? [...availableNames][0] : '');
      const row = { ...raw, entity, bank: defaults.bank, currency: defaults.currency, code, name, cash_code: code, account_name: name, nature: 'Cash',
        source_refs: Array.isArray(raw.source_refs) && raw.source_refs.length ? raw.source_refs.map(r => ({ ...ref, ...r,
          sheet: r.sheet || r.sheet_name || ref.sheet, row: r.row == null ? (r.source_row == null ? ref.row : r.source_row) : r.row })) : [ref] };
      const key = cashKey(entity, row.bank, row.currency);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
    });
    const rows = [], allRows = [], byKey = new Map(), conflicts = [];
    const accountNameConflicts = [...names.entries()].filter(([, ns]) => ns.size > 1).map(([key, ns]) => {
      const [entity, code] = JSON.parse(key);
      return { entity, code, names: [...ns], msg: `科目名称冲突：${entity}/${code} 对应多个 Account Name：${[...ns].join(' / ')}` };
    });
    for (const [key, entries] of groups) {
      const targets = new Map();
      for (const row of entries) {
        const signature = JSON.stringify([row.code, row.name]);
        if (!targets.has(signature)) targets.set(signature, { ...row, source_refs: row.source_refs.slice() });
        else targets.get(signature).source_refs.push(...row.source_refs);
      }
      const distinct = [...targets.values()]; allRows.push(...distinct);
      const first = entries[0], label = `${first.entity}/${first.bank}/${first.currency}`;
      let msg = '';
      if (distinct.length > 1) msg = `现金科目映射冲突：${label} 对应多个 Account number / Account Name`;
      else if (!first.entity || !first.code || !/^[A-Z][A-Z0-9]{0,5}$/.test(first.currency)) msg = `现金科目映射无效：${label} 缺 Entity/Account number 或 Currency 不是有效代码/占位码`;
      else if ((names.get(accountKey(first.entity, first.code)) || new Set()).size > 1) msg = `现金科目映射冲突：${label} 的科目 ${first.code} 对应多个 Account Name：${[...names.get(accountKey(first.entity, first.code))].join(' / ')}`;
      if (msg) {
        const refs = entries.flatMap(r => r.source_refs);
        const locations = refs.map(r => `${r.sheet || 'Acct Mapping'}!${r.row == null ? '?' : r.row}${r.id == null ? '' : ` (id ${r.id})`}`).join('、');
        conflicts.push({ key, entity: first.entity, bank: first.bank, currency: first.currency, rows: distinct, source_refs: refs, msg: msg + (locations ? `；来源 ${locations}` : '') });
      } else { rows.push(distinct[0]); byKey.set(key, distinct[0]); }
    }
    return { rows, byKey, allRows, conflicts, warnings, accountNameConflicts };
  }

  /** 统一对象行：entity/bank/currency/code/name/nature；不导出银行账号列。 */
  function mappingRows(master) {
    master = master || {};
    const normalized = normalizeBankMappings(master), cash = normalized.allRows;
    const cashCodes = new Set(cash.map(r => accountKey(r.entity, r.code)));
    const out = [];
    for (const row of coaRows(master)) {
      const nature = text(row.nature);
      if (cashCodes.has(accountKey(row.entity, row.code)) && (!nature || isCash(nature))) {
        const mapped = cash.filter(r => accountKey(r.entity, r.code) === accountKey(row.entity, row.code));
        // 名称冲突时也保留 COA 的目标；导出再导入不能静默丢掉这个冲突。
        if (row.name && !mapped.some(r => r.name === row.name)) mapped.forEach(r => out.push({ entity: row.entity, bank: r.bank, currency: r.currency, code: row.code, name: row.name, nature: 'Cash' }));
        continue;
      }
      if (isCash(nature)) {
        const defaults = cashDefaults(row.bank, row.currency);
        out.push({ entity: row.entity, bank: defaults.bank, currency: defaults.currency, code: row.code, name: row.name, nature: 'Cash' });
      } else out.push({ entity: row.entity, bank: text(row.bank), currency: text(row.currency), code: row.code, name: row.name, nature });
    }
    cash.forEach(r => out.push({ entity: r.entity, bank: r.bank, currency: r.currency, code: r.code, name: r.name, nature: 'Cash' }));
    const seen = new Set();
    return out.filter(r => { const key = JSON.stringify([r.entity, r.bank, r.currency, r.code, r.name, r.nature]); if (seen.has(key)) return false; seen.add(key); return true; })
      .sort((a, b) => [a.entity, a.bank, a.currency, a.code, a.name, a.nature].join('\u0001').localeCompare([b.entity, b.bank, b.currency, b.code, b.name, b.nature].join('\u0001')));
  }


  const profile = global.FHBookProfiles?.merged || {}, mergedEntity = profile.book || '';
  const legacyOwners = new Set(profile.owners || []);
  const sourceEntity = value => mergedEntity && legacyOwners.has(text(value)) ? mergedEntity : text(value);
  const accountMap = new Map(Object.entries(profile.accounts || {}).map(([k,v])=>[k.toUpperCase(), v]));
  const bankNames = new Set([...(profile.bankLabels || []), ...accountMap.values()].map(x=>x.toUpperCase()));
  const allowsCash = (currency,bank) => text(currency).toUpperCase()===profile.currency &&
        [...accountMap.values()].includes(text(bank));
  function sourceBank(entity,bank,acct,currency) {
    const label=text(bank);
    if (!mergedEntity || sourceEntity(entity)!==mergedEntity ||
        text(currency).toUpperCase()!==profile.currency || !bankNames.has(label.toUpperCase())) return label;
    return accountMap.get(text(acct).toUpperCase()) || label;
  }
  global.JEAccountMapping = {cashKey,cashDefaults,validCashCurrency,normalizeBankMappings,mappingRows,
      sourceEntity,sourceBank,mergedEntity,allowsCash,ownerAliases:profile.aliases || []};
  if (typeof module !== 'undefined' && module.exports) module.exports = global.JEAccountMapping;
})(typeof window !== 'undefined' ? window : globalThis);


/* =========================================================================
 * je-engine 核心引擎
 * - 金额一律转为"分"(整数) 计算，避免浮点误差；勾稽零容差（分值严格相等）
 * - 分类：规则按 priority 升序，首个 match_expr 为真的规则生效
 * - 凭证：继承 Excel 宏约定 sign_flip（原币金额<0 → 借贷互换，金额取绝对值）
 * - 配对：同日分组内一正一负配对，合并一张凭证，USD 残差入汇兑损益行
 * - 勾稽：每账户 期初 + Σ流水 = 各期 ending，分值严格相等，任何非零差异即断点
 * ========================================================================= */
(function (global) {
  'use strict';

  const F = global.JEFormula;

  /* ---------------- 金额精度 ---------------- */
  function toCents(x) {
    if (x == null || x === '') return 0;
    if (!isFinite(Number(x))) throw new Error(`非法金额 "${x}"`);
    return Math.round(Number(x) * 100);
  }
  const centsToNum = (c) => c / 100;
  function isoToSerial(iso) {
    if (!iso) return null;
    const m = String(iso).match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (!m) return null;
    return Math.round((Date.UTC(+m[1], +m[2] - 1, +m[3]) - Date.UTC(1899, 11, 30)) / 86400000);
  }

  const present = v => v != null && !(typeof v === 'string' && v.trim() === '');
  const clone = v => v == null ? v : JSON.parse(JSON.stringify(v));
  const sameInput = (a, b) => !present(a) && !present(b) || (present(a) && present(b) && Number(a) === Number(b));

  /**
   * 金额编译契约（工具/Excel 共用；不修改 flow 或 master）：
   * amount_inputs = 导入时 {amount,fx,amount_rounded,amount_usd} 的原值快照。
   * raw amount/fx 未变时用基线的来源金额（可正确撤销一次编辑）；变化后严格沿用
   * importer 的 Math.round(raw*100)/100、Math.round(raw/effectiveFx*100)/100。
   * effectiveFx 优先行内非零 FX、当月唯一非零 FX、USD=1；USD 从 raw 而非 rounded 折算。
   * 两个 *_override 非空时最后覆盖，0 有效。无基线的历史记录不重算。
   * fx 始终保留行内输入；effectiveFx/fxSource 是派生值，不能写回 amount_inputs。
   */
  function amountModel(flow, master) {
    const base = flow.amount_inputs;
    const hasBaseline = !!base && typeof base === 'object';
    const rawChanged = hasBaseline && !sameInput(flow.amount, base.amount);
    const fxChanged = hasBaseline && !sameInput(flow.fx, base.fx);
    const recomputed = rawChanged || fxChanged;
    const issues = [];
    const numeric = (value, field) => {
      if (!present(value) || !isFinite(Number(value))) {
        issues.push({ field, msg: `${field} 缺失或不是有效数值` });
        return null;
      }
      return Number(value);
    };
    let rounded = hasBaseline ? base.amount_rounded : flow.amount_rounded;
    let usd = hasBaseline ? base.amount_usd : flow.amount_usd;
    const missingImportFx = !present(flow.fx) && !present(usd) &&
      ['missing_fx','formula_fallback','external_conflict'].includes(flow.cash_audit?.fx?.source);
    const dailyRate = missingImportFx ? master?.dailyFx?.get(flow.date+'|'+flow.currency)?.rate : null;
    let effectiveFx = null, fxSource = null;
    if (dailyRate > 0) {
      effectiveFx=dailyRate; fxSource='daily';
    } else if (present(flow.fx) && isFinite(Number(flow.fx)) && Number(flow.fx) !== 0) {
      effectiveFx = Number(flow.fx); fxSource = 'row';
    } else {
      const rates = master && master.fx && master.fx[`${String(flow.date || '').slice(0, 7)}|${flow.currency}`];
      if (Array.isArray(rates) && rates.length === 1 && present(rates[0]) && isFinite(Number(rates[0])) && Number(rates[0]) !== 0) {
        effectiveFx = Number(rates[0]); fxSource = 'monthly';
      } else if (flow.currency === 'USD') { effectiveFx = 1; fxSource = 'usd'; }
    }
    if (recomputed || dailyRate > 0) {
      const raw = numeric(flow.amount, 'amount');
      rounded = raw == null ? null : Math.round(raw * 100) / 100;
      usd = raw == null || effectiveFx == null ? null : Math.round(raw / effectiveFx * 100) / 100;
      if (present(flow.fx) && !isFinite(Number(flow.fx))) issues.push({ field: 'fx', msg: '行内汇率不是有效数值' });
      if (effectiveFx == null) issues.push({ field: 'amount_usd', msg: '无法确定 USD 金额（无行内汇率且 FX 表该月无唯一汇率）' });
    }
    if (present(flow.amount_rounded_override)) rounded = numeric(flow.amount_rounded_override, 'amount_rounded_override');
    if (present(flow.amount_usd_override)) usd = numeric(flow.amount_usd_override, 'amount_usd_override');
    return {
      amount: flow.amount, fx: flow.fx, amount_rounded: rounded, amount_usd: usd,
      effectiveFx, fxSource, hasBaseline, rawChanged, fxChanged, recomputed, issues,
    };
  }

  function projectAmounts(flow, master) {
    const m = amountModel(flow, master);
    return Object.assign({}, flow, { amount_rounded: m.amount_rounded, amount_usd: m.amount_usd });
  }
  function amountError(flow, model) {
    const fatal = model.issues.filter(i => i.field.endsWith('_override') || i.field === 'amount' || i.field === 'fx');
    for (const key of ['amount_rounded', 'amount_usd']) {
      if (present(flow[key]) && !isFinite(Number(flow[key]))) fatal.push({ msg: `${key} 不是有效数值` });
    }
    if (model.recomputed && (!present(flow.amount_rounded) || !present(flow.amount_usd))) {
      return model.issues.map(i => i.msg).join('；') || '金额投影缺失';
    }
    return fatal.length ? fatal.map(i => i.msg).join('；') : null;
  }

  /** 稳定来源引用；source_row 是 Excel 行号，flow_id 是流水主键，两者不可替代。 */
  function sourceRefs(record, checkpoint) {
    const defaults = {
      flow_id: checkpoint ? null : (record.id == null ? null : record.id),
      source_id: record.source_id == null ? null : record.source_id,
      file_name: record.file_name || record.source_file || record.file || null,
      sheet_name: record.sheet_name || record.source_sheet || record.sheet || null,
      source_row: record.source_row == null ? (record.row == null ? null : record.row) : record.source_row,
      batch_id: record.batch_id == null ? null : record.batch_id,
    };
    if (checkpoint) defaults.checkpoint_id = record.id == null ? null : record.id;
    if (Array.isArray(record.source_refs) && record.source_refs.length) {
      return record.source_refs.map(r => Object.assign({}, defaults, clone(r), { flow_id: defaults.flow_id }));
    }
    return [defaults];
  }
  function trace(flows) {
    return {
      flow_id: flows[0] && flows[0].id != null ? flows[0].id : null,
      flow_ids: flows.filter(f => f.id != null).map(f => f.id),
      source_refs: flows.flatMap(f => sourceRefs(f)),
    };
  }
  function voucherSources(flows) {
    return {
      source_ids: flows.filter(f => f.id != null).map(f => f.id),
      source_refs: flows.flatMap(f => sourceRefs(f)),
      source_rows: flows.map(f => f.row),
    };
  }

  function voucherSourceIndex(flows) {
    const ids = new Map(), rows = new Map();
    flows.forEach(f => {
      if (f.id != null) { const k = String(f.id); if (!ids.has(k)) ids.set(k, []); ids.get(k).push(f); }
      if (f.row != null) { const k = String(f.row); if (!rows.has(k)) rows.set(k, []); rows.get(k).push(f); }
    });
    return { ids, rows };
  }
  /** 新凭证按 source_ids 解析；历史凭证仅在 row 在全体流水中唯一时回溯。 */
  function resolveVoucherSources(voucher, flows, index) {
    const { ids, rows } = index || voucherSourceIndex(flows);
    const resolved = [], issues = [];
    const stable = Array.isArray(voucher.source_ids) && voucher.source_ids.length > 0;
    const keys = stable ? voucher.source_ids : (voucher.source_rows || []);
    const seen = new Set();
    keys.forEach(key => {
      const matches = (stable ? ids : rows).get(String(key)) || [];
      if (matches.length !== 1) {
        issues.push({ flow_id: stable ? key : null, row: stable ? null : key,
          msg: matches.length ? `来源${stable ? ' ID' : '行号'} ${key} 有歧义（${matches.length} 行），无法回溯` : `找不到来源${stable ? ' ID' : '行号'} ${key}` });
      } else if (seen.has(matches[0])) issues.push({ msg: '凭证来源列表重复引用同一流水', flow_id: matches[0].id, row: matches[0].row });
      else { resolved.push(matches[0]); seen.add(matches[0]); }
    });
    if (!keys.length && !voucher.historical_import) issues.push({ msg: '找不到来源流水行' });
    return { flows: resolved, issues, legacy: !stable };
  }

  /* ---------------- 主数据索引 ---------------- */
  function accountMapping() {
    if (global.JEAccountMapping) return global.JEAccountMapping;
    if (typeof require === 'function') return require('./account_mapping.js');
    throw new Error('Acct Mapping 组件未加载');
  }
  function buildMasterIndex(master) {
    master = master || {};
    const A = accountMapping(), bankMappings = A.normalizeBankMappings(master);
    const bankKey = A.cashKey, bankIdx = bankMappings.byKey;
    const mappingConflictIdx = new Map(bankMappings.conflicts.map(c => [c.key, c]));
    const coaIdx = new Map(), coaConflictIdx = new Map(); // entity|code -> 唯一名称
    const addName = (entity, code, name) => {
      const key = `${String(entity).trim()}|${String(code).trim()}`;
      if (!present(name) || coaConflictIdx.has(key)) return;
      name = String(name).trim();
      if (coaIdx.has(key) && coaIdx.get(key) !== name) {
        coaConflictIdx.set(key, `科目名称冲突: ${entity}/${code} 对应多个 Account Name`); coaIdx.delete(key);
      } else coaIdx.set(key, name);
    };
    if (Array.isArray(master.coa)) master.coa.forEach(a => addName(a.entity, a.code, a.name));
    else Object.entries(master.coa || {}).forEach(([ent, arr]) => arr.forEach(a => addName(ent, a.code, a.name)));
    bankMappings.allRows.forEach(a => addName(a.entity, a.code, a.name));
    const fxIdx = new Map(); // month|ccy -> [rates]
    Object.entries(master.fx || {}).forEach(([k, rates]) => fxIdx.set(k, rates));
    const invIdx = new Map(); // name lower -> inv
    (master.investments || []).forEach(i => { if (i.name) invIdx.set(String(i.name).trim().toLowerCase(), i); });
    return { bankIdx, coaIdx, fxIdx, invIdx, bankKey, bankMappings, mappingConflictIdx, coaConflictIdx,
      mappingConflicts: bankMappings.conflicts, mappingWarnings: bankMappings.warnings };
  }

  /* ---------------- 行上下文（公式可见的字段与函数） ---------------- */
  function rowContext(flow, masterIdx, master, options) {
    const model = amountModel(flow, master);
    flow = projectAmounts(flow, master);
    const serial = isoToSerial(flow.date);
    const d = serial != null ? new Date(Date.UTC(1899, 11, 30) + serial * 86400000) : null;
    const fields = {
      entity: flow.entity, bank: flow.bank, acct_no: flow.acct,
      date: serial, date_iso: flow.date,
      year: d ? d.getUTCFullYear() : null, month: d ? d.getUTCMonth() + 1 : null,
      currency: flow.currency, amount: flow.amount,
      amount_rounded: flow.amount_rounded, amount_usd: flow.amount_usd, fx: flow.fx,
      effective_fx: model.effectiveFx, fx_source: model.fxSource,
      description: flow.description || '', account_name: flow.account_name || '',
      project: flow.project || '', row: flow.row,
      id: flow.id == null ? null : String(flow.id), book_id: flow.book_id == null ? null : String(flow.book_id),
      rule_override: flow.rule_override || '', include_in_je: flow.include !== false,
    };
    const catalog = global.JERuleCatalog || (typeof require === 'function' ? require('./rule_catalog.js') : null);
    if (!catalog) throw new Error('规则字段目录未加载');
    catalog.fields('flow').forEach(f => f.aliases.forEach(a => { fields[a.toLowerCase()] = fields[f.key]; }));

    const fns = {
      // 现金科目：严格 Entity + bank + Currency；账号仅参与银行余额对账。
      cashacc: (args) => {
        const key = masterIdx.bankKey(flow.entity, flow.bank, flow.currency);
        const conflict = masterIdx.mappingConflictIdx.get(key);
        if (conflict) throw new Error(conflict.msg);
        const ba = masterIdx.bankIdx.get(key);
        if (!ba || !ba.cash_code) {
          const defaults = accountMapping().cashDefaults(flow.bank, flow.currency);
          throw new Error(`Acct Mapping 未配置现金科目: ${flow.entity}/${defaults.bank}/${defaults.currency}`);
        }
        return ba.cash_code;
      },
      // 汇率：FXRATE(币种) 或 FXRATE(币种, 日期)，查 FX 表（月度），找不到回退行内 fx
      fxrate: (args) => {
        const ccy = args && args.length ? args[0] : flow.currency;
        if (String(ccy).toUpperCase() === 'USD') return 1;
        const dateArg = args && args.length > 1 ? args[1] : serial;
        let month = null;
        if (dateArg != null) {
          const s = typeof dateArg === 'number' ? new Date(Date.UTC(1899, 11, 30) + Math.round(dateArg) * 86400000) : null;
          if (s) month = `${s.getUTCFullYear()}-${String(s.getUTCMonth() + 1).padStart(2, '0')}`;
          else if (typeof dateArg === 'string') month = dateArg.slice(0, 7);
        }
        const rates = masterIdx.fxIdx.get(`${month}|${ccy}`);
        if (rates && rates.length === 1) return rates[0];
        if (rates && rates.length > 1) return rates[rates.length - 1]; // 多汇率月取最后（导入时行内汇率优先）
        if (flow.fx) return flow.fx;
        throw new Error(`FX 表无 ${ccy} ${month} 的汇率，且行内无汇率`);
      },
      // 科目名：按 实体+码 双键查（修复原 VLOOKUP 名称错位问题）
      accname: (args) => {
        if (!args || !args.length) throw new Error('ACCNAME 需要科目码参数');
        const code = String(args[0]).trim();
        const ent = String(args.length > 1 ? args[1] : flow.entity).trim();
        const conflict = masterIdx.coaConflictIdx.get(`${ent}|${code}`);
        if (conflict) throw new Error(conflict);
        const n = masterIdx.coaIdx.get(`${ent}|${code}`);
        if (n == null) throw new Error(`科目表无 ${ent} 的科目 ${code}`);
        return n;
      },
      invest: (args) => {
        const key = str(args && args[0]);
        const inv = masterIdx.invIdx.get(String(key).trim().toLowerCase());
        if (!inv) throw new Error(`投资参考表无 "${key}"`);
        return inv.entity || inv.deal || inv.name || '';
      },
    };
    return { fields, fns, flow, masterIdx, master, target: 'flow',
      expression_version: options && options.expression_version || 'legacy' };
  }
  function str(v) { return v == null ? '' : String(v); }

  /* ---------------- 分类 ---------------- */
  function classifyFlow(flow, masterIdx, master, rules, steps) {
    const ctx = rowContext(flow, masterIdx, master);
    const sorted = [...rules].filter(r => r.enabled !== false).sort((a, b) => (a.priority == null ? 100 : a.priority) - (b.priority == null ? 100 : b.priority));
    for (const rule of sorted) {
      if (!rule.match_expr) continue;
      const ruleCtx = Object.assign({}, ctx, { expression_version: rule.expression_version || 'legacy' });
      let hit;
      try { hit = F.evaluate(rule.match_expr, ruleCtx); }
      catch (e) {
        steps?.push({rule,outcome:'公式错误',detail:e.message});
        return Object.assign({ rule, error: `规则 ${rule.code} 匹配公式出错: ${e.message}` }, trace([flow]));
      }
      const matched=hit===1||hit===true;
      steps?.push({rule,outcome:matched?'命中':'未命中'});
      if(matched) return {rule,ctx:ruleCtx};
    }
    return { rule: null, ctx };
  }

  /* ---------------- 凭证行生成 ---------------- */
  // 继承宏约定：翻转依据 = 原币取整金额符号
  function ruleLines(flow, rule, ctx) {
    const master = ctx && ctx.master || {};
    flow = projectAmounts(flow, master);
    ctx = Object.assign({}, ctx || rowContext(flow, buildMasterIndex(master), master),
      { target: 'flow', expression_version: rule.expression_version || 'legacy' });
    const model = amountModel(flow, master);
    const invalidAmount = amountError(flow, model);
    if (invalidAmount) throw new Error(invalidAmount);
    const origCents = toCents(flow.amount_rounded != null ? flow.amount_rounded : flow.amount);
    const flip = rule.direction !== 'fixed' && origCents < 0;
    const lines = [];
    for (const [rule_line_index, L] of (rule.lines || []).entries()) {
      let dr_cr = (L.side === 'debit') ? 'D' : (L.side === 'credit') ? 'C' : (lines.filter(x => x.dr_cr === 'D').length === 0 ? 'D' : 'C');
      if (flip) dr_cr = dr_cr === 'D' ? 'C' : 'D';
      const code = str(F.evaluate(L.account_expr, ctx));
      if (!code) throw new Error(`规则 ${rule.code} 行科目取值为空`);
      const usdRaw = F.evaluate(L.amount_expr || 'amount_usd', ctx);
      const usdCents = Math.abs(toCents(usdRaw));
      let origC;
      if (L.amount_orig_expr) origC = Math.abs(toCents(F.evaluate(L.amount_orig_expr, ctx)));
      else if (flow.currency === 'USD') origC = usdCents;
      else origC = Math.abs(toCents(flow.amount_rounded != null ? flow.amount_rounded : flow.amount));
      const currency = str(F.evaluate(L.currency_expr || '"USD"', ctx)) || 'USD';
      const desc = str(F.evaluate(L.desc_expr || 'description', ctx));
      const project = str(F.evaluate(L.project_expr || 'project', ctx));
      lines.push({ dr_cr, code, currency, amount_cents: origC, usd_cents: usdCents, desc, project,
        source_flow_id: flow.id == null ? null : flow.id, rule_line_index });
    }
    return lines;
  }

  // Monthly custody expense uses the same native cash legs; no synthetic bank transaction is created.
  function verifiedFxSource(flows, master, b) {
    if (!b || !validDate(b.date) || !Array.isArray(b.cc) || b.cc.length!==2 || new Set(b.cc).size!==2 ||
        !['usd','cross'].includes(b.basis) || b.cc.includes('USD')!==(b.basis==='usd') ||
        !Number.isSafeInteger(b.fee)||b.fee<0||!Array.isArray(b.trade_refs)||!b.trade_refs.length||
        flows.length!==2*b.trade_refs.length) throw new Error('原件换汇范围无效');
    const first=flows[0], idx=buildMasterIndex(master), totals=Object.fromEntries(b.cc.map(c=>[c,0])), codes={};
    const count=Object.fromEntries(b.cc.map(c=>[c,0]));
    for(const f of flows){
      const cash=idx.bankIdx.get(idx.bankKey(f.entity,f.bank,f.currency));
      if(!Object.hasOwn(totals,f.currency)||!cash||f.entity!==first.entity||f.book_id!==first.book_id||
        f.date!==b.date||f.bank!==b.bank||f.acct!==b.account||f.include!==true||f.rule_code!=='FX_TRANSFER'||
        !Number.isFinite(f.amount)||f.amount===0||f.amount_rounded_override!=null||f.amount_usd_override!=null)throw new Error('原件换汇双边条件不符');
      totals[f.currency]+=toCents(f.amount);codes[f.currency]=cash.cash_code;count[f.currency]++;
    }
    if(b.cc.some(c=>!Number.isSafeInteger(b.gross?.[c])||!b.gross[c]||count[c]!==b.trade_refs.length||
      totals[c]!==b.gross[c]-(c==='USD'?b.fee:0))||Math.sign(b.gross[b.cc[0]])===Math.sign(b.gross[b.cc[1]]))
      throw new Error('本金、佣金和双边现金不能勾稽');
    const desc='原件换汇 '+b.cc.join('/')+' · '+b.date;
    const ln=(code,c,n,u)=>({dr_cr:(u||n)>0?'D':'C',code,currency:c,amount_cents:Math.abs(n),usd_cents:Math.abs(u),desc,project:''});
    const lines=[];
    if(b.basis==='usd'){
      for(const c of b.cc)lines.push(ln(codes[c],c,totals[c],c==='USD'?totals[c]:-b.gross.USD));
      if(b.fee){if(!idx.coaIdx.get(first.entity+'|5100026'))throw new Error('缺银行费用 5100026');lines.push(ln('5100026','USD',b.fee,b.fee));}
    }else{
      if(b.fee)throw new Error('非 USD 换汇缺佣金现金腿');
      let net=0;
      for(const c of b.cc){
        const q=b.quotes?.[c];
        if(!(q?.rate>0)||!q.source_ref)throw new Error('缺独立汇率');
        const u=toCents(totals[c]/100/q.rate);net+=u;lines.push(ln(codes[c],c,totals[c],u));
      }
      if(net){const gl=net>0?'6100003':'6100004';if(!idx.coaIdx.get(first.entity+'|'+gl))throw new Error('缺汇兑损益科目');lines.push(ln(gl,'USD',0,-net));}
    }
    return Object.assign({entity:first.entity,book_id:first.book_id,date:b.date,period:b.date.slice(0,7).replace('-',''),status:'posted',
      rule_code:'FX_TRANSFER',fx_source_verified:b,lines},voucherSources(flows));
  }
  function verifiedFxFee(flows,master,b) {
    if(!b||!validDate(b.date)||!b.account||!Number.isSafeInteger(b.count)||b.count<1||
       !Number.isSafeInteger(b.gross_usd_cents)||!Number.isSafeInteger(b.fee_usd_cents)||b.gross_usd_cents<=0||b.fee_usd_cents<=b.gross_usd_cents||
       flows.length!==2*b.count)throw new Error('USD/HKD 佣金组金额或来源数无效');
    const first=flows[0], idx=buildMasterIndex(master), vals={USD:[0,0,'',0],HKD:[0,0,'',0]};
    if(!idx.coaIdx.get(first.entity+'|5100026'))throw new Error('缺银行费用科目5100026');
    for(const f of flows){
      const z=vals[f.currency], model=amountModel(f,master), cash=idx.bankIdx.get(idx.bankKey(f.entity,f.bank,f.currency));
      if(!z||!cash||f.entity!==first.entity||f.book_id!==first.book_id||f.date!==b.date||f.bank!=='IBKR'||f.acct!==b.account||
         f.rule_code!=='FX_TRANSFER'||f.include!==true||!(f.amount<0)||f.amount_rounded_override!=null||f.amount_usd_override!=null||
         !/USD[.]HKD/i.test(f.description||'')||!(model.amount_usd<0))throw new Error('USD/HKD 佣金来源方向、日期或科目不符');
      z[0]-=toCents(model.amount_rounded);z[1]-=toCents(model.amount_usd);z[2]=cash.cash_code;z[3]++;
    }
    if(vals.USD[3]!==b.count||vals.HKD[3]!==b.count||vals.USD[0]!==vals.USD[1]||vals.USD[1]!==b.fee_usd_cents-b.gross_usd_cents||
        vals.HKD[1]!==b.gross_usd_cents||vals.HKD[0]<=0)throw new Error('净现金未完全由已核佣金解释');
    const line=(dr_cr,code,currency,amount_cents,usd_cents)=>({dr_cr,code,currency,amount_cents,usd_cents,desc:'IBKR USD/HKD 佣金核对（无折算差）',project:''});
    return Object.assign({entity:first.entity,book_id:first.book_id,date:b.date,period:b.date.slice(0,7).replace('-',''),status:'posted',rule_code:'FX_TRANSFER',fx_fee_verified:b,
      lines:[line('D','5100026','USD',b.fee_usd_cents,b.fee_usd_cents),...Object.entries(vals).map(([c,[a,u,code]])=>line('C',code,c,a,u))]},voucherSources(flows));
  }
  function monthlyCustody(flows, master, b) {
    if (!b || !validDate(b.date) || !/^[A-Z]{3}$/.test(b.currency) ||
        !(Number.isFinite(b.rate) && b.rate > 0) || (b.currency === 'USD') !== (b.rate === 1) ||
        !flows.length || !b.rate_source || typeof b.rate_source.source_id !== 'string') throw new Error('月汇总缺有效期间、币种或汇率依据');
    const next = new Date(b.date+'T00:00:00Z'); next.setUTCDate(next.getUTCDate()+1);
    const first=flows[0], idx=buildMasterIndex(master), name=idx.coaIdx.get(first.entity+'|5100004');
    if (next.getUTCDate()!==1 || !name) throw new Error('托管费要求月末及托管费科目 5100004');
    let native=0, cashCode=null;
    for(const f of flows){
      if(f.entity!==first.entity || f.book_id!==first.book_id || f.bank!=='IBKR' || f.currency!==b.currency ||
          !validDate(f.date) || f.date.slice(0,7)!==b.date.slice(0,7) || f.include!==true || f.rule_code!=='CUSTODY_FEE' ||
          !(f.amount<0) || f.amount_rounded_override!=null || f.amount_usd_override!=null ||
          !/custod|safekeep/i.test(f.description||'')) throw new Error('月汇总来源范围、费用类型或金额被改动');
      const m=idx.bankIdx.get(idx.bankKey(f.entity,f.bank,f.currency));
      if(!m || (cashCode && cashCode!==m.cash_code) || !m.cash_code)throw new Error('托管费现金三键无法对应同一科目');
      cashCode=m.cash_code;
      native-=toCents(f.amount);
    }
    const usd=toCents(native/100/b.rate);
    if(!Number.isSafeInteger(native)||native<=0||!Number.isSafeInteger(usd)||usd<=0)throw new Error('月汇总金额无效');
    const line=(dr_cr,code)=>({dr_cr,code,currency:b.currency,amount_cents:native,usd_cents:usd,
      desc:b.date.slice(0,7)+' IBKR 托管费月度汇总',project:''});
    return Object.assign({entity:first.entity,book_id:first.book_id,date:b.date,period:b.date.slice(0,7).replace('-',''),
      status:'posted',rule_code:'CUSTODY_FEE',custody_monthly:b,lines:[line('D','5100004'),line('C',cashCode)]},voucherSources(flows));
  }
  // The service checks the full original Fees rows. Replay independently rebuilds
  // both monthly totals from the saved flows and the untouched prior voucher.
  function q3CustodySupplement(flows, priorFlows, prior, master, basis) {
    const s=basis.supplement;
    const old=monthlyCustody(priorFlows,master,prior.custody_monthly);
    const all=monthlyCustody([...priorFlows,...flows],master,basis);
    const v=monthlyCustody(flows,master,basis);
    const shape=lines=>JSON.stringify(lines.map(l=>[l.dr_cr,l.code,l.currency,l.amount_cents,l.usd_cents]));
    if(!s || prior.id!==s.prior_voucher_id || prior.date!==basis.date ||
       prior.custody_monthly?.rate!==basis.rate || shape(old.lines)!==shape(prior.lines) ||
       all.lines[0].amount_cents!==s.full_native_cents || old.lines[0].usd_cents!==s.prior_usd_cents)
      throw new Error('托管费全月总额或旧凭证与复算不符');
    const usd=all.lines[0].usd_cents-old.lines[0].usd_cents;
    if(!Number.isSafeInteger(usd)||usd<=0)throw new Error('托管费补记金额无效');
    for(const line of v.lines) {
      line.usd_cents=usd;
      line.desc=basis.date.slice(0,7)+' IBKR 托管费月度补记';
    }
    return v;
  }
  function makeVoucher(flow, rule, ctx, extra) {
    const lines = ruleLines(flow, rule, ctx);
    return Object.assign({
      entity: flow.entity, date: flow.date,
      period: flow.date ? flow.date.slice(0, 7).replace('-', '') : '',
      status: 'draft', rule_code: rule.code, rule_snapshot: clone(rule), lines,
    }, voucherSources([flow]), extra || {});
  }

  /* ---------------- 生成一批凭证（含配对） ---------------- */
  function cashFxKey(flow) {
    const norm=value=>str(value).trim().normalize('NFKC').toLowerCase().replace(/\s+/g,' ');
    return JSON.stringify([flow.book_id, norm(flow.entity), flow.date, norm(flow.bank), norm(flow.description)]);
  }

  function dailyCashFx(records, bookId) {
    const rates=new Map();
    for(const row of records||[]){
      const x=row.value;
      if(String(row.book_id)!==String(bookId)||row.key!=='inv.fx'||!x?.source_id||
        !Number.isFinite(x.rate)||x.rate<=0)continue;
      const key=x.date+'|'+x.ccy;
      if(rates.has(key)&&rates.get(key)?.rate!==x.rate)rates.set(key,null);
      else rates.set(key,x);
    }
    return rates;
  }

  function cashFxFeeLocator(flow) {
    const source=str(flow.fx_commission?.source).normalize('NFKC').trim().toLowerCase().replace(/\s+/g,' ');
    return /第\s*\d+\s*行|\b(?:row|line)\s*#?\s*\d+\b/i.test(source)?source:'';
  }

  function cashFxRounding(meta, bookId) {
    const value=(meta||[]).find(r=>r.book_id===bookId&&r.key==='accounting.fx_native_rounding')?.value;
    return value?.mode==='voucher_currency'?'voucher_currency':'source_line';
  }

  function fxNativeCents(values) {
    const parts=values.map(value=>{
      const [mantissa,exponent='0']=String(value).split('e');
      const [whole,fraction='']=mantissa.split('.');
      return {units:BigInt(whole+fraction),scale:fraction.length-Number(exponent)};
    });
    const scale=Math.max(2,...parts.map(x=>x.scale));
    const total=parts.reduce((sum,x)=>sum+x.units*10n**BigInt(scale-x.scale),0n);
    const divisor=10n**BigInt(scale-2), sign=total<0n?-1n:1n;
    return Number(sign*((2n*total*sign+divisor)/(2n*divisor)));
  }

  function cashFxVoucher(flows, rule, idx, master) {
    const fail=message=>({ok:false,message});
    if(flows.length<2||flows.length>64)return fail('换汇组须为 2 至 64 条流水。');
    const first=flows[0], key=cashFxKey(first);
    if(!first.book_id||!validDate(first.date)||!str(first.bank).trim()||!str(first.description).trim()||
      flows.some(f=>cashFxKey(f)!==key))return fail('换汇须属于同一主体、同日、同一银行或券商及同一摘要。');
    const combined=master.fxNativeRounding==='voucher_currency';
    const sides=new Map(), accounts=new Set(), ids=new Set(), cashLines=[], rates=[];
    for(const f of flows){
      if(!Number.isFinite(f.amount))return fail('请核对有效原币金额。');
      const amount=fxNativeCents([f.amount]), cash=idx.bankIdx.get(idx.bankKey(f.entity,f.bank,f.currency));
      if(!Number.isSafeInteger(amount)||!cash?.cash_code||!/^[A-Z]{3}$/.test(f.currency))
        return fail('请核对有效原币金额、币种和现金科目。');
      if(f.id!=null){
        if(ids.has(str(f.id)))return fail('同一资金流水只能使用一次。');
        ids.add(str(f.id));
      }
      const line={dr_cr:amount>=0?'D':'C',code:String(cash.cash_code),currency:f.currency,
        amount_cents:Math.abs(amount),usd_cents:f.currency==='USD'?Math.abs(amount):0,desc:str(f.description),project:str(f.project),
        source_flow_id:f.id,rule_line_index:0};
      const side=sides.get(f.currency)||[];
      side.push({line,f,amount,evidence:f.fx_commission});sides.set(f.currency,side);
      cashLines.push(line);accounts.add(line.code);
    }
    if(combined){
      for(const side of sides.values()){
        const groupCents=fxNativeCents(side.map(({f})=>f.amount));
        const delta=groupCents-side.reduce((sum,item)=>sum+item.amount,0);
        if(!Number.isSafeInteger(groupCents)||!Number.isSafeInteger(delta))return fail('换汇组原币合计超过有效范围。');
        if(!delta)continue;
        // Allocate the group's rounding difference to a stable source row for the
        // commission and USD calculations. The journal shows the consolidated line.
        const receiver=side.slice().sort((a,b)=>Math.abs(b.f.amount)-Math.abs(a.f.amount)||
          (Number(a.f.source_row)||0)-(Number(b.f.source_row)||0)||str(a.f.id).localeCompare(str(b.f.id)))[0];
        receiver.amount+=delta;
        if(!Number.isSafeInteger(receiver.amount))return fail('换汇组原币合计超过有效范围。');
        receiver.line.dr_cr=receiver.amount>=0?'D':'C';
        receiver.line.amount_cents=Math.abs(receiver.amount);
        if(receiver.line.currency==='USD')receiver.line.usd_cents=receiver.line.amount_cents;
      }
    }
    const usd=sides.get('USD'), distinct=sides.size, feeOnlyUSD=!!usd&&distinct===3;
    if(distinct!==2&&!feeOnlyUSD)return fail('换汇须有两个成交币种。非美元互兑的独立 USD 佣金需有实际扣款流水。');
    if(accounts.size!==distinct)return fail('不同币种须对应不同的现金科目。');
    const foreign=[...sides].filter(([ccy])=>ccy!=='USD');
    const reported=foreign.flatMap(([,xs])=>xs.filter(({evidence})=>evidence?.usd!=null||str(evidence?.source).trim()));
    if(usd&&reported.length)return fail('请在 USD 流水填写佣金和出处，另一币种留空。');
    const payers=usd||reported;
    if(!payers.length)return fail('缺券商佣金依据。经原件确认未收佣金请填 0，资料缺失请留空待核。');
    const commissions=[], usedProof=new Set();
    let totalFee=0;
    for(const item of payers){
      const {evidence,f}=item, source=str(evidence?.source).trim();
      if(typeof evidence?.usd!=='number'||!Number.isFinite(evidence.usd)||evidence.usd<0||!source)
        return fail('缺有效佣金金额或券商出处。经原件确认未收佣金请填 0，资料缺失请留空待核。');
      const locator=cashFxFeeLocator(f);
      if(locator&&usedProof.has(locator))return fail('同一券商明细行的换汇佣金只能入账一次。');
      if(locator)usedProof.add(locator);
      const fee=toCents(evidence.usd);
      if(!Number.isSafeInteger(fee)||!Number.isSafeInteger(totalFee+fee))return fail('换汇佣金超过有效范围。');
      if(feeOnlyUSD&&(!fee||item.amount!==-fee))return fail('非美元互兑的实际 USD 扣款必须等于券商佣金。');
      if(!usd&&evidence.usd>0)return fail('非美元互兑缺实际 USD 佣金扣款流水，请补原件。');
      item.gross=usd?item.amount+fee:null;
      if(usd&&!Number.isSafeInteger(item.gross))return fail('USD 成交金额超过有效范围。');
      totalFee+=fee;
      commissions.push({source,source_flow_id:f.id,usd_cents:fee,usd_gross_cents:usd&&!feeOnlyUSD?item.gross:null});
    }
    const daily=!usd||feeOnlyUSD;
    const signs=(items,field)=>new Set(items.map(x=>Math.sign(x[field])));
    const conversionSides=daily?foreign.map(([,items])=>signs(items,'amount')):[signs(usd,'gross'),signs(foreign[0][1],'amount')];
    const [a,b]=conversionSides;
    if(a.size!==1||b.size!==1||a.has(0)||b.has(0)||[...a][0]===[...b][0])
      return fail('两个币种按成交本金须一收一付。同日双向换汇请在摘要上区分。');
    if(daily){
      for(const [currency,side] of foreign){
        const rateRow=master.dailyFx?.get(first.date+'|'+currency);
        if(!rateRow)return fail(first.date+' '+currency+' 缺唯一的当日公共汇率。');
        rates.push({currency,rate:rateRow.rate,source_id:rateRow.source_id,row:rateRow.source_row});
        if(combined){
          side[0].line.usd_cents=toCents(Math.abs(side.reduce((sum,{f})=>sum+f.amount,0))/rateRow.rate);
        }else{
          for(const {line,f} of side)line.usd_cents=toCents(Math.abs(f.amount)/rateRow.rate);
        }
      }
    }else{
      const fx=foreign[0][1];
      const byAccount=items=>{
        const groups=new Map();
        for(const item of items){
          const account=str(item.f.acct).trim(), list=groups.get(account)||[];
          list.push(item);groups.set(account,list);
        }
        return groups;
      };
      const u=byAccount(usd), n=byAccount(fx);
      // Account is only used to allocate the converted total inside the voucher.
      const partitions=u.size===n.size&&[...u.keys()].every(k=>k&&n.has(k))
        ?[...u.keys()].map(k=>[u.get(k),n.get(k)]):[[usd,fx]];
      for(const [base, counter] of partitions){
        const gross=base.reduce((s,x)=>s+Math.abs(x.gross),0), native=counter.reduce((s,x)=>s+Math.abs(x.amount),0);
        if(!Number.isSafeInteger(gross)||!Number.isSafeInteger(native))return fail('换汇组金额超过有效范围。');
        const sameGross=base.length===counter.length&&base.every(x=>x.gross===base[0].gross);
        if(counter.length===1||sameGross){
          for(const {line} of counter)line.usd_cents=gross/counter.length;
          continue;
        }
        // With several amounts, allocate to the original foreign cash rows by native amount.
        const ordered=counter.slice().sort((x,y)=>(Number(x.f.source_row)||0)-(Number(y.f.source_row)||0)||str(x.f.id).localeCompare(str(y.f.id)));
        const total=BigInt(native), dollars=BigInt(gross);
        let running=0n, posted=0n;
        for(const {line} of ordered){
          running+=BigInt(line.amount_cents);
          const rounded=(2n*running*dollars+total)/(2n*total);
          line.usd_cents=Number(rounded-posted);posted=rounded;
        }
      }
    }
    const signed=(line,field)=>(line.dr_cr==='D'?1:-1)*line[field];
    const lines=combined?[...sides.values()].flatMap(side=>{
      if(side.length===1)return [side[0].line];
      const amount=side.reduce((sum,{line})=>sum+signed(line,'amount_cents'),0);
      const usd=side.reduce((sum,{line})=>sum+signed(line,'usd_cents'),0);
      if(!amount&&!usd)return [];
      return [{...side[0].line,dr_cr:(amount||usd)>0?'D':'C',
        amount_cents:Math.abs(amount),usd_cents:Math.abs(usd),source_flow_id:null,
        source_flow_ids:side.map(item=>item.f.id).filter(id=>id!=null)}];
    }):cashLines.slice();
    const feeCode='5100026';
    if(totalFee){
      if(accounts.has(feeCode)||!idx.coaIdx.has(first.entity+'|'+feeCode))return fail('缺换汇佣金科目 5100026 银行费用。');
      lines.push({dr_cr:'D',code:feeCode,currency:'USD',amount_cents:totalFee,usd_cents:totalFee,
        desc:'FX commission · '+str(first.description),project:'',source_flow_id:null,rule_line_index:null,fx_commission:true});
    }
    const diff=lines.reduce((sum,line)=>sum+signed(line,'usd_cents'),0);
    const currencies=[...sides].map(([currency,side])=>({currency,
      amount_cents:side.reduce((sum,{line})=>sum+signed(line,'amount_cents'),0),
      usd_cents:side.reduce((sum,{line})=>sum+signed(line,'usd_cents'),0)}));
    if(!Number.isSafeInteger(diff)||lines.some(l=>!Number.isSafeInteger(l.usd_cents))||
      currencies.some(c=>!Number.isSafeInteger(c.amount_cents)||!Number.isSafeInteger(c.usd_cents)))
      return fail('换汇组 USD 或原币合计超过有效范围。');
    let residual;
    if(diff){
      if(!daily)return fail('含美元换汇的现金、本金和佣金未平衡。');
      const preferred=diff>0?'6100003':'6100004';
      const code=[preferred,'6100003',str(rule.pairing?.residual_account)]
        .find(code=>code&&!accounts.has(code)&&code!==feeCode&&idx.coaIdx.has(first.entity+'|'+code));
      if(!code)return fail('非美元互兑缺有效的已实现汇兑损益科目。');
      residual={code,usd_cents:diff};
      lines.push({dr_cr:diff>0?'C':'D',code,currency:'USD',amount_cents:Math.abs(diff),
        usd_cents:Math.abs(diff),desc:'Realized FX '+(diff>0?'gain':'loss')+' · '+str(first.description),project:'',
        source_flow_id:null,rule_line_index:null,residual:true});
    }
    const voucher=Object.assign({entity:first.entity,date:first.date,period:first.date.slice(0,7).replace('-',''),
      status:'draft',rule_code:rule.code,rule_snapshot:clone(rule),lines,paired:true,
      cash_fx_basis:{method:daily?'daily_cross_commission':'usd_net_commission',rates,commissions,...(combined?{native_rounding:'voucher_currency'}:{})}},voucherSources(flows));
    return {ok:true,currencies,usd_diff_cents:diff,residual,preview_lines:lines,voucher};
  }

  const pairGroup = (flow, rule, idx, master) => {
    if (rule?.code === 'FX_TRANSFER') return cashFxKey(flow);
    return str(F.evaluate(
      rule.pairing.group_expr || 'TEXT(date,"yyyy-mm-dd")&"|"&entity', rowContext(flow, idx, master, rule)));
  };

  function makePairedVoucher(a, b, rule, masterIdx, master, manual) {
    const lines = [...ruleLines(a, rule, rowContext(a, masterIdx, master)), ...ruleLines(b, rule, rowContext(b, masterIdx, master))];
    const dr = lines.filter(l => l.dr_cr === 'D').reduce((s, l) => s + l.usd_cents, 0);
    const cr = lines.filter(l => l.dr_cr === 'C').reduce((s, l) => s + l.usd_cents, 0);
    const resid = dr - cr;
    if (resid !== 0) {
      const accountFor = code => masterIdx?.coaIdx?.get(a.entity + '|' + String(code)) ? String(code) : null;
      const configured = rule.pairing.residual_account ? String(rule.pairing.residual_account) : null;
      const resAcc = resid > 0
        ? (accountFor('6100003') || accountFor(configured) || configured)
        : (accountFor('6100004') || accountFor(configured) || configured);
      if (!resAcc) return { error: Object.assign({ row: `${a.row}+${b.row}`, rows: [a.row, b.row],
        msg: `配对残差 ${Math.abs(resid) / 100} USD：规则未配置残差科目（residual_account），凭证未生成` }, trace([a, b])) };
      lines.push({ dr_cr: resid < 0 ? 'D' : 'C', code: String(resAcc), currency: 'USD',
        amount_cents: Math.abs(resid), usd_cents: Math.abs(resid), desc: `FX 残差（配对 ${a.date}）`, project: '',
        source_flow_id: null, rule_line_index: null, residual: true });
    }
    const voucher = Object.assign({ entity: a.entity, date: a.date, period: a.date ? a.date.slice(0, 7).replace('-', '') : '',
      status: 'draft', rule_code: rule.code, rule_snapshot: clone(rule), lines, paired: true }, voucherSources([a, b]));
    if (manual) Object.assign(voucher, { pairing_method: 'manual', manual_pair_snapshot: clone(manual) });
    return { voucher };
  }

  // A manual choice fixes the two sources; rule expressions and integer cents
  // still use the same accounting path as automatic generation.
  function manualPairCheck(first, second, firstRule, secondRule, masterIdx, master) {
    const fail = message => ({ ok: false, message });
    if (!first || !second || first.id == null || second.id == null || String(first.id) === String(second.id)) return fail('请选择另一条流水');
    if (!first.book_id || first.book_id !== second.book_id || first.entity !== second.entity) return fail('只能配对同一主体账套的流水');
    if (first.voucher_id || second.voucher_id) return fail('已生成凭证的流水不可改配；先清理该凭证');
    if (first.include !== true || second.include !== true) return fail('两笔流水均须勾选生成JE');
    if (!firstRule || !secondRule || firstRule.code !== secondRule.code || firstRule.enabled === false || secondRule.enabled === false ||
        firstRule.action === 'exclude' || secondRule.action === 'exclude') return fail('两笔须采用同一条有效的凭证生成规则');
    const pair = firstRule.pairing || {}, mode = pair.mode, policy = pair.manual_policy || 'same_group';
    if (!['fx_convert', 'internal_transfer'].includes(mode)) return fail('当前凭证规则未设置换汇或转账配对');
    if (!['same_group', 'within_days'].includes(policy)) return fail('Admin 已禁止此规则的手动配对');
    if (!validDate(first.date) || !validDate(second.date) || first.date.slice(0, 7) !== second.date.slice(0, 7)) return fail('手动配对须在同一会计月');
    const a = projectAmounts(first, master), b = projectAmounts(second, master);
    for (const f of [a, b]) {
      const err = amountError(f, amountModel(f, master));
      if (err || !present(f.amount_usd) || !present(f.amount_rounded)) return fail(err || '先补齐有效原币金额和美元金额');
    }
    const ac = toCents(a.amount_usd), bc = toCents(b.amount_usd), ao = toCents(a.amount_rounded), bo = toCents(b.amount_rounded);
    if (!ac || !bc || !ao || !bo || Math.sign(ac) === Math.sign(bc) || Math.sign(ac) !== Math.sign(ao) || Math.sign(bc) !== Math.sign(bo)) return fail('两笔金额须一收一付，且原币与USD方向一致、分值非零');
    const cc = f => str(f.currency).trim().toUpperCase(), bank = f => str(f.bank).trim().toUpperCase(), acct = f => str(f.acct).trim();
    if (mode === 'fx_convert' && cc(a) === cc(b)) return fail('换汇须使用不同币种');
    if (mode === 'internal_transfer') {
      if (cc(a) !== cc(b)) return fail('内部转账须使用同一币种');
      if (!bank(a) || !bank(b) || (bank(a) === bank(b) && (!acct(a) || !acct(b) || acct(a) === acct(b)))) return fail('内部转账须为不同来源账户；同银行请补齐双方不同来源账号');
      if (Math.abs(ao) !== Math.abs(bo)) return fail('内部转账原币分值须相等；手续费请单独记账');
    }
    let crossGroup;
    try { crossGroup = pairGroup(a, firstRule, masterIdx, master) !== pairGroup(b, firstRule, masterIdx, master); }
    catch (e) { return fail('配对分组公式出错：' + e.message); }
    const days = Math.abs(Date.parse(a.date + 'T00:00:00Z') - Date.parse(b.date + 'T00:00:00Z')) / 86400000;
    if (policy === 'same_group' && crossGroup) return fail('两笔不在当前规则的同一分组；跨组须由 Admin 明确允许');
    if (policy === 'within_days' && (!Number.isInteger(pair.manual_max_days) || pair.manual_max_days < 0 || pair.manual_max_days > 31 || days > pair.manual_max_days)) return fail('日差超过规则允许范围');
    return { ok: true, positive: ac > 0 ? a : b, negative: ac > 0 ? b : a, crossGroup, days, usdDiff: Math.abs(ac + bc) };
  }

  function previewManualPair(a, b, ra, rb, masterIdx, master, link) {
    if(ra?.code==='FX_TRANSFER'&&rb?.code===ra.code){
      if(!a||!b||String(a.id)===String(b.id)||a.voucher_id||b.voucher_id||a.include!==true||b.include!==true)
        return {ok:false,message:'两笔不同的流水都须确认参与制证，且尚未制证。'};
      const policy=ra.pairing?.manual_policy||'same_group';
      if(link?.rule_code!==ra.code||ra.enabled===false||rb.enabled===false||ra.action==='exclude'||
        ra.pairing?.mode!=='fx_convert'||!['same_group','within_days'].includes(policy))
        return {ok:false,message:'换汇规则已变化或未允许手动配对，请重新核对。'};
      const p=cashFxVoucher([a,b],ra,masterIdx,master);
      if(p.ok)Object.assign(p.voucher,{pairing_method:'manual',manual_pair_snapshot:clone(link)});
      return p;
    }
    const check = manualPairCheck(a, b, ra, rb, masterIdx, master);
    if (!check.ok) return check;
    if (!link || link.rule_code !== ra.code) return { ok: false, message: '当前生成规则已变化，请解除后重新配对' };
    if (check.crossGroup && !String(link.reason || '').trim()) return { ...check, ok: false, message: '跨分组配对须填写原因' };
    try {
      const built = makePairedVoucher(check.positive, check.negative, ra, masterIdx, master, link);
      if (built.error) return { ...check, ok: false, message: built.error.msg };
      return { ...check, voucher: built.voucher };
    } catch (err) { return { ...check, ok: false, message: '配对生成失败：' + err.message }; }
  }

  // A split FX deal has two currency sides. Keep each original cash leg on
  // the voucher so that account balances and source references remain auditable.
  function previewManualFxGroup(flows, rules, masterIdx, master, link) {
    const fail=(message,info={})=>({...info,ok:false,message});
    if(!Array.isArray(flows)||flows.length<2||flows.length>64||!link||link.kind!=='fx_group'||
      !Array.isArray(link.member_ids)||link.member_ids.join('|')!==flows.map(f=>String(f.id)).sort().join('|')||
      new Set(link.member_ids).size!==flows.length)return fail('请选择 2 至 64 条不同的原件流水。');
    const first=flows[0],rule=rules[0],pair=rule?.pairing||{},policy=pair.manual_policy||'same_group';
    if(link.bank_scope&&(!str(first.bank).trim()||flows.some(f=>str(f.bank).trim()!==str(first.bank).trim())))
      return fail('合并换汇须属于同一账套、同日及同一家银行或券商。');
    if(!rule||rule.code!==link.rule_code||rule.enabled===false||rule.action==='exclude'||pair.mode!=='fx_convert'||
      !['same_group','within_days'].includes(policy)||rules.some(r=>!r||r.code!==rule.code))
      return fail('整组流水须采用同一条允许手动配对的换汇规则。');
    if(!validDate(first.date)||flows.some(f=>f.book_id!==first.book_id||f.entity!==first.entity||f.date!==first.date||
      f.include!==true||f.voucher_id||!str(f.acct).trim()||!f.origin_evidence))
      return fail('换汇组须使用同账套、同交收日、尚未制证且有原件的流水。');
    const fee=link.fee, usdCount=flows.filter(f=>f.currency==='USD').length;
    if(flows.length===2&&usdCount===1&&link.bank_scope===true&&!fee&&!link.residual&&
       flows.every(f=>!(f.fx_commission?.usd>0))&&
       String(first.acct).trim()===String(flows[1].acct).trim()){
      const usd=flows.find(f=>f.currency==='USD'), foreign=flows.find(f=>f.currency!=='USD');
      const u=amountModel(usd,master), n=amountModel(foreign,master), rate=Number(foreign.fx);
      const signed=toCents(n.amount_rounded);
      const codes=flows.map(f=>masterIdx.bankIdx.get(masterIdx.bankKey(f.entity,f.bank,f.currency))?.cash_code);
      if(/^[A-Z]{3}$/.test(foreign.currency)&&codes.every(Boolean)&&codes[0]!==codes[1]&&
        flows.every(f=>f.amount_rounded_override==null&&f.amount_usd_override==null)&&
        !amountError(usd,u)&&!amountError(foreign,n)&&u.amount_rounded===0&&u.amount_usd===0&&n.amount_usd===0&&
        Number.isFinite(usd.amount)&&Number.isFinite(foreign.amount)&&Number.isFinite(rate)&&rate>0&&rate!==1&&
        usd.amount*foreign.amount<0&&Math.abs(usd.amount)<0.005&&Math.abs(foreign.amount/rate)<0.005&&
        Math.abs(signed)===1&&toCents(foreign.amount)===signed&&toCents(usd.amount*rate)===-signed){
        const lines=flows.map((f,i)=>({
          dr_cr:f.amount>0?'D':'C',code:codes[i],currency:foreign.currency,amount_cents:1,usd_cents:0,
          desc:'零美元换汇尾差 · '+str(f.description),project:str(f.project),
          source_flow_id:f.id,rule_line_index:0
        }));
        const info={currencies:flows.map(f=>({currency:f.currency,account:[f.bank,f.acct].join(' / '),
          amount_cents:f===usd?0:signed,usd_cents:0})),usd_diff_cents:0,needs_reason:true,
          preview_lines:lines,zero_usd_fx:true};
        if(!str(link.reason).trim())return fail('两笔折合 USD 0.00。请填写券商原件和底稿凭证行号，再按外币原币金额确认。',info);
        const voucher=Object.assign({entity:first.entity,date:first.date,period:first.date.slice(0,7).replace('-',''),
          status:'draft',rule_code:rule.code,rule_snapshot:clone(rule),lines,paired:true,
          pairing_method:'manual',manual_pair_snapshot:clone(link)},voucherSources(flows));
        return {...info,ok:true,voucher};
      }
    }
    const result=cashFxVoucher(flows,rule,masterIdx,master);
    if(result.ok)Object.assign(result.voucher,{pairing_method:'manual',manual_pair_snapshot:clone(link)});
    return result;
  }
  /**
   * flows: 已分类的流水数组 [{flow, rule}]
   * 返回 {vouchers, errors, skipped}
   */
  function zeroUsdCustody(flow,rule,master) {
    if(rule?.code!=='CUSTODY_FEE'||rule.action==='exclude'||(rule.pairing?.mode||'none')!=='none'||
      String(flow.account_name??'').trim().toLowerCase()!=='custody fees'||
      !/^[A-Z]{3}$/.test(flow.currency)||flow.currency==='USD'||!flow.origin_evidence||
      !Number.isFinite(flow.amount)||flow.amount>=0)return false;
    const model=amountModel(flow,master),rate=model.effectiveFx;
    return Number.isFinite(rate)&&rate>0&&rate!==1&&Number.isFinite(model.amount_rounded)&&
      toCents(model.amount_rounded)<0&&toCents(model.amount_rounded)===toCents(flow.amount)&&
      model.amount_usd!=null&&toCents(model.amount_usd)===0&&Math.abs(flow.amount/rate)<0.005;
  }

  function generateVouchers(classified, masterIdx, master) {
    const vouchers = [], errors = [], skipped = [];
    const singles = [], paired = Object.create(null), manualGroups = new Map();
    for (const item of classified) {
      const { rule, error } = item;
      if (item.flow.manual_pair) {
        const key = JSON.stringify([item.flow.book_id, item.flow.manual_pair.key]);
        (manualGroups.get(key) || manualGroups.set(key, []).get(key)).push(item);
        continue; // a locked leg never falls back to automatic or single-row generation
      }
      const flow = projectAmounts(item.flow, master);
      if (error) { errors.push(Object.assign({ row: flow.row, msg: error }, trace([flow]))); continue; }
      if(rule?.code==='FX_TRANSFER'&&rule.action!=='exclude'){
        (paired[rule.code]=paired[rule.code]||[]).push({flow,rule});
        continue;
      }
      const model = amountModel(flow, master);
      const invalidAmount = amountError(flow, model);
      if (invalidAmount) {
        errors.push(Object.assign({ row: flow.row, msg: invalidAmount }, trace([flow])));
        continue;
      }
      if (!rule) { continue; }
      if (rule.action === 'exclude') {
        skipped.push(Object.assign({ row: flow.row, reason: rule.exclude_reason || `规则 ${rule.code} 排除` }, trace([flow])));
        continue;
      }
      // 真实的外币托管费仍须冲减原币现金，即使 USD 不足以显示一分。
      const carryNative=zeroUsdCustody(flow,rule,master);
      if (!carryNative && (rule.tiny_policy === 'skip' || rule.tiny_policy == null)) {
        const uc = toCents(flow.amount_usd != null ? flow.amount_usd : flow.amount_rounded);
        if (Math.abs(uc) < 1) { skipped.push(Object.assign({ row: flow.row, reason: 'USD 取整后为零的微小金额' }, trace([flow]))); continue; }
      }
      if (rule.pairing && rule.pairing.mode && rule.pairing.mode !== 'none') {
        (paired[rule.code] = paired[rule.code] || []).push({ flow, rule });
      } else {
        singles.push({ flow, rule, carryNative });
      }
    }
    for (const { flow, rule, carryNative } of singles) {
      try {
        const ctx = rowContext(flow, masterIdx, master);
        const voucher=makeVoucher(flow, rule, ctx);
        if(carryNative){
          const cash=masterIdx.bankIdx.get(masterIdx.bankKey(flow.entity,flow.bank,flow.currency))?.cash_code;
          const native=Math.abs(toCents(flow.amount_rounded));
          if(!cash||String(cash)==='5100004'||voucher.lines.length!==2||
            !voucher.lines.every(l=>l.currency===flow.currency&&l.amount_cents===native&&l.usd_cents===0)||
            !voucher.lines.some(l=>l.dr_cr==='D'&&l.code==='5100004')||
            !voucher.lines.some(l=>l.dr_cr==='C'&&l.code===String(cash)))
            throw Error('微额托管费须借记托管费、贷记对应外币现金，并按实际原币金额平衡。');
        }
        vouchers.push(voucher);
      } catch (e) { errors.push(Object.assign({ row: flow.row, msg: `生成凭证失败: ${e.message}` }, trace([flow]))); }
    }
    for (const items of manualGroups.values()) {
      const flows = items.map(i => i.flow), link = flows[0].manual_pair;
      if(link.kind==='fx_group'){
        const byId=new Map(items.map(x=>[String(x.flow.id),x]));
        const ordered=(link.member_ids||[]).map(id=>byId.get(id));
        const consistent=ordered.length===items.length&&ordered.every(x=>x&&!x.error&&
          JSON.stringify(x.flow.manual_pair)===JSON.stringify(link));
        const result=consistent?previewManualFxGroup(ordered.map(x=>x.flow),ordered.map(x=>x.rule),masterIdx,master,link):
          {ok:false,message:'实际对手缺失、配对依据变化或不在本次生成范围'};
        if(result.ok)vouchers.push(result.voucher);
        else errors.push(Object.assign({row:flows.map(f=>f.row).join('+'),msg:'换汇组需处理：'+result.message,code:'MANUAL_PAIR_INVALID'},trace(flows)));
        continue;
      }
      const problem = items.length !== 2 ? '对手流水缺失、未勾选或不在本次生成范围' :
        items.some(i => i.error) ? items.find(i => i.error).error :
        flows.some(f => !f.manual_pair || f.manual_pair.rule_code !== link.rule_code || f.manual_pair.reason !== link.reason) ? '两笔流水的配对记录不一致' : '';
      const result = problem ? { ok: false, message: problem } : previewManualPair(flows[0], flows[1], items[0].rule, items[1].rule, masterIdx, master, link);
      if (result.ok) vouchers.push(result.voucher);
      else errors.push(Object.assign({ row: flows.map(f => f.row).join('+'), msg: '手动配对需处理：' + result.message, code: 'MANUAL_PAIR_INVALID' }, trace(flows)));
    }
    // 配对规则
    for (const ruleCode of Object.keys(paired)) {
      const items = paired[ruleCode];
      const rule = items[0].rule;
      const mode = rule.pairing.mode;
      const groups = new Map();
      for (const { flow } of items) {
        let key;
        try { key = pairGroup(flow, rule, masterIdx, master); }
        catch (e) { errors.push(Object.assign({ row: flow.row, msg: `配对分组公式出错: ${e.message}` }, trace([flow]))); continue; }
        (groups.get(key) || groups.set(key, []).get(key)).push(flow);
      }
      for (const [key, flows] of groups) {
        if(rule.code==='FX_TRANSFER'){
          const p=cashFxVoucher(flows,rule,masterIdx,master);
          if(p.ok)vouchers.push(p.voucher);
          else errors.push(Object.assign({row:flows.map(f=>f.row).join('+'),msg:p.message},trace(flows)));
          continue;
        }
        // 组内配对：一正一负
        const pos = flows.filter(f => toCents(f.amount_usd != null ? f.amount_usd : f.amount_rounded) > 0);
        const neg = flows.filter(f => toCents(f.amount_usd != null ? f.amount_usd : f.amount_rounded) < 0)
          .sort((a, b) => Math.abs(toCents(a.amount_usd)) - Math.abs(toCents(b.amount_usd)));
        const usedNeg = new Set();
        for (const a of pos.sort((x, y) => Math.abs(toCents(x.amount_usd)) - Math.abs(toCents(y.amount_usd)))) {
          const aC = Math.abs(toCents(a.amount_usd != null ? a.amount_usd : a.amount_rounded));
          let best = null, bestDiff = Infinity;
          for (let i = 0; i < neg.length; i++) {
            if (usedNeg.has(i)) continue;
            const b = neg[i];
            if (b.entity !== a.entity) continue;
            if (mode === 'fx_convert' && b.currency === a.currency) continue;
            if (mode === 'internal_transfer' && (b.currency !== a.currency || b.acct === a.acct)) continue;
            const bC = Math.abs(toCents(b.amount_usd != null ? b.amount_usd : b.amount_rounded));
            const diff = Math.abs(aC - bC);
            if (diff < bestDiff) { bestDiff = diff; best = i; }
            if (diff === 0) break;
          }
          if (best == null) { errors.push(Object.assign({ row: a.row, msg: `按凭证规则 ${ruleCode} 未找到符合条件的另一笔流水` }, trace([a]))); continue; }
          usedNeg.add(best);
          const b = neg[best];
          try {
            const result = makePairedVoucher(a, b, rule, masterIdx, master);
            if (result.error) errors.push(result.error); else vouchers.push(result.voucher);
          } catch (e) { errors.push(Object.assign({ row: a.row, msg: `配对生成失败: ${e.message}` }, trace([a, b]))); }
        }
        neg.forEach((b, i) => {
          if (!usedNeg.has(i)) errors.push(Object.assign({ row: b.row, msg: `按凭证规则 ${ruleCode} 未找到符合条件的另一笔流水` }, trace([b])));
        });
      }
    }
    // 平衡校验（USD 分值）
    vouchers.forEach(v => {
      const dr = v.lines.filter(l => l.dr_cr === 'D').reduce((s, l) => s + l.usd_cents, 0);
      const cr = v.lines.filter(l => l.dr_cr === 'C').reduce((s, l) => s + l.usd_cents, 0);
      if (dr !== cr) errors.push({ row: v.source_rows.join(','), flow_id: v.source_ids[0] == null ? null : v.source_ids[0],
        flow_ids: v.source_ids.slice(), source_refs: clone(v.source_refs), msg: `凭证借贷不平衡 Dr ${dr / 100} vs Cr ${cr / 100}` });
    });
    return { vouchers, errors, skipped };
  }

  /* ---------------- 余额勾稽（零容差） ---------------- */
  function checkpointKind(c) {
    const explicit = String(c.checkpoint_type || c.kind || c.type || '').toLowerCase();
    if (explicit === 'opening' || explicit === 'ending') return explicit;
    return /opening|期初/i.test(c.description || '') ? 'opening' : 'ending';
  }
  const accountKey = f => [f.entity || '', f.bank || '', f.acct || '', f.currency || ''].join('\u0001');
  const validDate = value => {
    const text = String(value || '');
    return /^\d{4}-\d{2}-\d{2}$/.test(text) && !isNaN(Date.parse(text)) && new Date(text).toISOString().slice(0, 10) === text;
  };

  /**
   * 返回 {checks,breaks,intervals,issues,executedCount,passedCount,complete}。
   * checks 每检查点一条（包括未执行的首期/缺值），breaks 仅含已执行的非零差异。
   * intervals 另包含末检查点之后的缺期末区间。所有区间均带：
   * fullkey=entity\\u0001bank\\u0001acct\\u0001currency，group=[entity,acct,currency]；
   * openingCents/receiptsCents/paymentsCents/flowCents/expectedCents/actualCents/diffCents；
   * 同名不带 Cents 的数值为货币单位，diff=银行-应有，payments 为正的支出合计；
   * flow_ids/source_refs/start_date/end_date/start_inclusive/end_inclusive。
   * executed:false 时 pass:null、expected/diff:null，绝不把首个 ending 或空值当零期初。
   */
  function reconcile(flows, checkpoints, master) {
    const groups = new Map();
    const add = (record, type, index) => {
      const key = accountKey(record);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push({ record, type, date: record.date, index,
        order: type === 'flow' ? 1 : checkpointKind(record) === 'opening' ? 0 : 2 });
    };
    (flows || []).forEach((f, i) => add(projectAmounts(f, master), 'flow', i));
    (checkpoints || []).forEach((c, i) => add(c, 'cp', i));
    const checks = [], breaks = [], intervals = [], issues = [];
    const number = v => present(v) && isFinite(Number(v)) ? toCents(v) : null;
    for (const [fullkey, events] of groups) {
      const [entity, bank, acct, currency] = fullkey.split('\u0001');
      const meta = { fullkey, group: [entity, acct, currency], entity, bank, acct, currency };
      let anchor = null, pending = [];
      const interval = (ev, trailing) => {
        const cp = ev && ev.record;
        const kind = cp ? checkpointKind(cp) : null;
        const actualCents = cp ? number(cp.balance) : null;
        const amounts = pending.map(f => number(present(f.amount_rounded_override) ? f.amount_rounded_override : (present(f.amount_rounded) ? f.amount_rounded : f.amount)));
        const validFlows = amounts.every(c => c != null);
        const receiptsCents = validFlows ? amounts.filter(c => c > 0).reduce((s, c) => s + c, 0) : null;
        const paymentsCents = validFlows ? -amounts.filter(c => c < 0).reduce((s, c) => s + c, 0) : null;
        const openingCents = anchor ? anchor.cents : null;
        const flowCents = validFlows ? receiptsCents - paymentsCents : null;
        const expectedCents = openingCents != null && flowCents != null ? openingCents + flowCents : null;
        const executed = expectedCents != null && actualCents != null;
        const diffCents = executed ? actualCents - expectedCents : null;
        let status = executed ? (diffCents === 0 ? 'pass' : 'break') : 'missing_opening';
        if (trailing) status = anchor ? 'missing_ending' : 'missing_opening_and_ending';
        else if (!validFlows) status = 'invalid_amount';
        else if (actualCents == null) status = 'missing_balance';
        else if (!anchor && kind === 'opening' && !pending.length) status = 'opening';
        const source_refs = [
          ...(anchor ? sourceRefs(anchor.record, true) : []),
          ...pending.flatMap(f => sourceRefs(f)),
          ...(cp ? sourceRefs(cp, true) : []),
        ];
        const rec = Object.assign({}, meta, {
          checkpoint_id: cp && cp.id != null ? cp.id : null,
          checkpoint_type: kind, opening: openingCents == null ? null : openingCents / 100,
          label: cp ? (cp.description || kind) : '缺期末余额',
          isOpening: kind === 'opening', hasOpening: !!anchor,
          hasEnding: !!cp && kind === 'ending' && actualCents != null,
          executed, pass: executed ? diffCents === 0 : null, status,
          openingCents, receiptsCents, paymentsCents, flowCents, expectedCents, actualCents, diffCents,
          receipts: receiptsCents == null ? null : receiptsCents / 100,
          payments: paymentsCents == null ? null : paymentsCents / 100,
          expected: expectedCents == null ? null : expectedCents / 100,
          actual: actualCents == null ? null : actualCents / 100,
          diff: diffCents == null ? null : diffCents / 100,
          flow_ids: pending.filter(f => f.id != null).map(f => f.id),
          flow_rows: pending.map(f => f.row), source_refs,
          opening_ref: anchor ? sourceRefs(anchor.record, true)[0] : null,
          ending_ref: cp ? sourceRefs(cp, true)[0] : null,
          start_date: anchor ? anchor.record.date : (pending[0] && pending[0].date || cp && cp.date || null),
          end_date: cp ? cp.date : (pending.length ? pending[pending.length - 1].date : null),
          start_inclusive: !anchor || checkpointKind(anchor.record) === 'opening',
          end_inclusive: !cp || kind === 'ending',
        });
        // 首个显式 opening 本身是有据的期初，并非一次通过的余额检验。
        if (status === 'opening') { rec.openingCents = actualCents; rec.opening = actualCents / 100; rec.hasOpening = true; }
        return rec;
      };
      events.sort((a, b) => String(a.date || '').localeCompare(String(b.date || '')) || a.order - b.order || a.index - b.index);
      for (const ev of events) {
        if (!validDate(ev.date)) {
          const rec = Object.assign({}, meta, { label: ev.record.description || '', status: 'invalid_date',
            executed: false, pass: null, expected: null, actual: null, diff: null, diffCents: null,
            flow_ids: ev.type === 'flow' && ev.record.id != null ? [ev.record.id] : [],
            source_refs: sourceRefs(ev.record, ev.type === 'cp'), start_date: null, end_date: null });
          issues.push(rec);
          if (ev.type === 'cp') checks.push(rec);
          continue;
        }
        if (ev.type === 'flow') { pending.push(ev.record); continue; }
        const rec = interval(ev, false);
        checks.push(rec); intervals.push(rec);
        if (rec.executed && !rec.pass) breaks.push(rec);
        if (!rec.executed && rec.status !== 'opening') issues.push(rec);
        const cents = number(ev.record.balance);
        if (cents != null) { anchor = { record: ev.record, cents }; pending = []; }
      }
      if (pending.length) {
        const rec = interval(null, true); intervals.push(rec); issues.push(rec);
      }
    }
    const executedCount = checks.filter(c => c.executed).length;
    return { checks, breaks, intervals, issues, executedCount,
      passedCount: checks.filter(c => c.executed && c.pass).length,
      complete: executedCount > 0 && !issues.length && !breaks.length };
  }

  const JEEngine = {
    toCents, centsToNum, isoToSerial, buildMasterIndex, rowContext,
    amountModel, projectAmounts, zeroUsdCustody, sourceRefs, resolveVoucherSources, voucherSourceIndex, ruleLines, monthlyCustody, verifiedFxFee, verifiedFxSource, q3CustodySupplement,
    checkpointKind, accountKey, validDate, classifyFlow, generateVouchers, reconcile, manualPairCheck, previewManualPair, previewManualFxGroup, cashFxKey, dailyCashFx, cashFxFeeLocator, cashFxVoucher, cashFxRounding,
  };
  global.JEEngine = JEEngine;
  if (typeof module !== 'undefined' && module.exports) module.exports = JEEngine;
})(typeof window !== 'undefined' ? window : globalThis);


/* =========================================================================
 * je-engine 默认规则种子 —— 从 cash-macro.xlsm 现有 281 笔已入账凭证提炼
 * 所有条件/金额/科目均为公式，可在规则编辑器中自由改写
 * ========================================================================= */
(function (global) {
  'use strict';

  const AMT = {
    amount_expr: 'ROUND(ABS(amount_usd),2)',
    amount_orig_expr: 'ROUND(ABS(amount_rounded),2)',
    currency_expr: 'currency',
    desc_expr: 'description',
    project_expr: 'project',
  };

  const DEFAULT_RULES = [
    {
      code: 'BANK_INTEREST', name: 'Bank Interest Income（银行利息）',
      priority: 10, enabled: true, action: 'voucher',
      match_expr: 'account_name="Bank Interest Income"',
      direction: 'sign_flip', tiny_policy: 'skip', pairing: { mode: 'none' },
      lines: [
        { side: 'debit', account_expr: 'cashacc()', ...AMT },
        { side: 'credit', account_expr: '"4100002"', ...AMT },
      ],
      note: '贷方 4100002 = Bank Interest Income（利息收入）',
    },
    {
      code: 'CUSTODY_FEE', name: 'Custody Fees（托管费）',
      priority: 10, enabled: true, action: 'voucher',
      match_expr: 'account_name="Custody Fees"',
      direction: 'sign_flip', tiny_policy: 'skip', pairing: { mode: 'none' },
      lines: [
        { side: 'debit', account_expr: 'cashacc()', ...AMT },
        { side: 'credit', account_expr: '"5100004"', ...AMT },
      ],
      note: '贷方 5100004 = Custody Fees（托管费）',
    },
    {
      code: 'DIVIDEND_INCOME', name: 'Dividend Income（分红）',
      priority: 10, enabled: true, action: 'voucher',
      match_expr: 'account_name="Dividend Income"',
      direction: 'sign_flip', tiny_policy: 'skip', pairing: { mode: 'none' },
      lines: [
        { side: 'debit', account_expr: 'cashacc()', ...AMT },
        { side: 'credit', account_expr: '"4100006"', ...AMT },
      ],
      note: '贷方 4100006 = Dividend Income',
    },
    {
      code: 'WITHHOLDING_TAX', name: 'Withholding Tax（预提税）',
      priority: 10, enabled: true, action: 'voucher',
      match_expr: 'account_name="Withholding Tax"',
      direction: 'sign_flip', tiny_policy: 'skip', pairing: { mode: 'none' },
      lines: [
        { side: 'debit', account_expr: 'cashacc()', ...AMT },
        { side: 'credit', account_expr: '"5100053"', ...AMT },
      ],
      note: '贷方 5100053 = Withholding Tax',
    },
    {
      code: 'BANK_CHARGES', name: 'Bank Charges（银行手续费）',
      priority: 10, enabled: true, action: 'voucher',
      match_expr: 'account_name="Bank Charges"',
      direction: 'sign_flip', tiny_policy: 'skip', pairing: { mode: 'none' },
      lines: [
        { side: 'debit', account_expr: 'cashacc()', ...AMT },
        { side: 'credit', account_expr: '"5100026"', ...AMT },
      ],
      note: '贷方 5100026 = Bank Charges',
    },
    {
      code: 'FX_TRANSFER', name: 'USD FX transfer（换汇，配对生成一张凭证）',
      priority: 20, enabled: true, action: 'voucher',
      match_expr: 'account_name="USD FX transfer"',
      direction: 'sign_flip', tiny_policy: 'skip',
      pairing: {
        mode: 'fx_convert',
        group_expr: 'TEXT(date,"yyyy-mm-dd")&"|"&entity',
        leg_expr: null,
        residual_account: '6100003',   // Realised FX Gain（残差为负时借记同码，也可改为 6100004 Realised FX Loss）
      },
      lines: [
        { side: 'auto', account_expr: 'cashacc()', ...AMT },
      ],
      note: '同日同主体内一正一负、两个币种自动配对，合并一张凭证；残差入 residual_account',
    },
    {
      code: 'INTERNAL_TRANSFER', name: 'Internal Transfer（内部转账，配对生成一张凭证）',
      priority: 20, enabled: true, action: 'voucher',
      match_expr: 'IN(account_name, "Internal USD transfer", "Internal Non-USD transfer", "Internal transfer (Pending Supporting)")',
      direction: 'sign_flip', tiny_policy: 'skip',
      pairing: {
        mode: 'internal_transfer',
        group_expr: 'TEXT(date,"yyyy-mm-dd")&"|"&entity&"|"&currency',
        leg_expr: null,
        residual_account: '',
      },
      lines: [
        { side: 'auto', account_expr: 'cashacc()', ...AMT },
      ],
      note: '同日同主体同币种、不同账户一正一负自动配对（现金对转，无残差）',
    },
    {
      code: 'INVESTMENT_TRADE', name: 'Security Trade（二级证券交收，暂不入账）',
      priority: 20, enabled: true, action: 'exclude',
      match_expr: 'IN(account_name, "Security Trade", "Investment")',
      exclude_reason: '投资交易另走投资流程（待启用投资凭证规则）',
      direction: 'sign_flip', tiny_policy: 'skip', pairing: { mode: 'none' },
      lines: [],
      note: '当前沿用现有流程：投资交易不在现金 JE 中入账；后续可改为多行投资凭证',
    },
  ];

  global.JEDefaultRules = { DEFAULT_RULES, AMT };
  if (typeof module !== 'undefined' && module.exports) module.exports = global.JEDefaultRules;
})(typeof window !== 'undefined' ? window : globalThis);


/* Excel/CSV → 流水与 opening/ending 检查点；原件位置和导入金额基线随记录保留。 */
(function (global) {
  'use strict';
  function accountMapping() {
    if (global.JEAccountMapping) return global.JEAccountMapping;
    if (typeof require === 'function') return require('./account_mapping.js');
    throw new Error('Acct Mapping 组件未加载');
  }
  const COLUMN_ALIASES = {
    entity: ['主体', '实体', 'entity', 'book'], bank: ['bank', '银行', '银行／券商', '银行/券商', 'institution'],
    acct: ['account', '账号', '账户号码', '银行账号', 'acct_no', 'account no', 'account number', 'accountnumber', 'account_no'],
    date: ['日期', 'date', 'value date', '交易日'], currency: ['币种', 'currency', 'ccy'],
    amount: ['amount', 'amount (orig)', 'original amount', '金额（原币)', '金额(原币)', '金额', '原币金额'],
    amount_rounded: ['amount rounded', 'amount_rounded', '金额（原币)-rounding', '金额(原币)-rounding', '取整金额'],
    amount_usd: ['amount usd', 'amount_usd', 'round2(usd)', 'usd金额', '美元金额'],
    fx_commission_usd:['fx commission', 'fx_commission', 'FX Commission USD', '换汇佣金USD', '换汇佣金'],
    fx_commission_source:['FX Commission Source', '换汇佣金来源'],
    fx: ['fx', 'fx rate', '汇率'], description: ['description', '描述', '摘要', '备注', '标准化备注'],
    account_name: ['transaction type', 'transaction_type', 'account name', 'accountname', 'account_name', '业务类型', '类型', '科目名'],
    trade_id: ['Trade_ID','Trade ID','Broker_Trade_ID','Execution_ID','Transaction_ID','成交编号','交易编号'],
    balance: ['余额-from bank statement（仅opening&ending）', '余额', 'balance'], project: ['project', '项目'],
    origin_sha: ['Original_SHA256'], origin_file: ['Original_File'], origin_page: ['Original_Page'], origin_row: ['Cash_Report_Row','Original_Row'],
    origin_sheet: ['Original_Sheet'], origin_section: ['Original_Section'], origin_leg: ['Original_Leg_ID','Original_Record_ID'],
  };
  const normalize = value => String(value == null ? '' : value).normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
  const bankReferenceHeaders = ['bank reference','bank ref','bank transaction reference','statement reference','银行参考号','银行流水号'].map(normalize);
  const present = value => value != null && !(typeof value === 'string' && value.trim() === '');
  const accountNameHeader = h => /account[ _-]*name|科目|账户名称|account[ _-]*code|general ledger|\bg[ /]?l\b/.test(normalize(h));
  function detectMapping(headers) {
    const map = {}, hs = headers.map(normalize);
    const commissionHeader = /(?:^|[^a-z])fx[\s\p{P}]*commission(?:$|[^a-z])|换汇[\s\p{P}]*佣金/u;
    Object.entries(COLUMN_ALIASES).forEach(([field, aliases]) => {
      for (const alias of aliases) {
        const idx = hs.indexOf(normalize(alias));
        if (idx >= 0) { map[field] = idx; return; }
      }
      for (const alias of aliases) {
        const a = normalize(alias);
        const idx = hs.findIndex(h => {
          if (!h || commissionHeader.test(h) || field.startsWith('fx_')) return false;
          if (field === 'acct') return !accountNameHeader(h) && /(?:account|acct)[ _-]*(?:no\.?|number)\b|银行账号|账户号码/.test(h);
          if (field === 'amount' && /usd|round|取整|美元/.test(h)) return false;
          if (field === 'bank' && /account|acct|账号|账户/.test(h)) return false;
          if (/^[a-z ]+$/.test(a)) return new RegExp('(^|[^a-z])' + a.replace(/ /g, '[ _-]+') + '($|[^a-z])').test(h);
          return h.includes(a);
        });
        if (idx >= 0) { map[field] = idx; return; }
      }
    });
    const bankReference = hs.findIndex(h => bankReferenceHeaders.includes(h.replace(/[_-]+/g,' ')));
    if (bankReference >= 0) map.bank_reference = bankReference;
    return map;
  }
  function columnLetter(index) {
    let out = '';
    for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) out = String.fromCharCode(65 + (n - 1) % 26) + out;
    return out;
  }
  function numberValue(value) {
    if (!present(value)) return { value: null, missing: true };
    if (typeof value === 'number') return Number.isFinite(value) ? { value } : { error: '不是有限数值' };
    if (typeof value !== 'string') return { error: '不是有效金额/汇率' };
    let text = value.trim().replace(/\u2212/g, '-'), negative = false;
    if (text.startsWith('(') && text.endsWith(')')) { negative = true; text = text.slice(1, -1).trim(); }
    // 千分位必须按三位分组，拒绝把 1,23 静默解析为 123。
    if (!/^[+-]?(?:(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(text) || (negative && /^[+-]/.test(text))) return { error: '数值格式无效（千分位应为 1,234.56）' };
    const number = Number(text.replace(/,/g, '')) * (negative ? -1 : 1);
    return Number.isFinite(number) ? { value: number } : { error: '不是有限数值' };
  }
  function dateValue(value) {
    const pad = n => String(n).padStart(2, '0');
    function iso(y, m, d) {
      const date = new Date(0); date.setUTCFullYear(y, m - 1, d); date.setUTCHours(0, 0, 0, 0);
      if (y < 1 || y > 9999 || date.getUTCFullYear() !== y || date.getUTCMonth() + 1 !== m || date.getUTCDate() !== d) return null;
      return String(y).padStart(4, '0') + '-' + pad(m) + '-' + pad(d);
    }
    if (Object.prototype.toString.call(value) === '[object Date]') {
      if (!Number.isFinite(value.getTime())) return null;
      const d = (value.getHours() === 23 && value.getMinutes() >= 59 && value.getSeconds() >= 59)
        ? new Date(value.getTime() + 2000) : value;
      return iso(d.getFullYear(), d.getMonth() + 1, d.getDate());
    }
    if (typeof value === 'number') {
      const serial = Math.floor(value);
      if (!Number.isFinite(value) || serial < 1 || serial === 60 || serial > 2958465) return null;
      const date = new Date(Date.UTC(1899, 11, 30) + (serial + (serial < 60 ? 1 : 0)) * 86400000);
      return iso(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate());
    }
    if (typeof value !== 'string') return null;
    const text = value.trim();
    let match = text.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/) || text.match(/^(\d{4})(\d{2})(\d{2})$/);
    if(!match){
      const slash=text.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
      if(slash&&+slash[1]<=12&&+slash[2]>12)return iso(+slash[3],+slash[1],+slash[2]);
      if(slash&&+slash[1]>12&&+slash[2]<=12)return iso(+slash[3],+slash[2],+slash[1]);
    }
    if (!match && /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?$/.test(text) && Number.isFinite(Date.parse(text))) match = text.match(/^(\d{4})-(\d{2})-(\d{2})/);
    return match ? iso(+match[1], +match[2], +match[3]) : null;
  }

const CASH_REQUIRED_FIELDS = ['entity', 'bank', 'acct', 'date', 'currency', 'amount',
    'description', 'account_name', 'balance'];
  function isCashHeader(row) {
    if (!Array.isArray(row)) return false;
    const map = detectMapping(row);
    return CASH_REQUIRED_FIELDS.every(field => Number.isInteger(map[field]) && map[field] >= 0);
  }
  function cashFormulaAudit(ws, range) {
    const cells = {};
    for (let r = range.s.r; r <= range.e.r; r++) {
      for (let c = range.s.c; c <= range.e.c; c++) {
        const address = columnLetter(c) + (r + 1), cell = ws[address];
        if (cell && (cell.f != null || cell.v != null)) cells[address] = { value: cell.v, formula: cell.f };
      }
    }
    return cells;
  }
  function dailyFxIndex(detailed) {
    const rates = new Map(), conflicts = new Set(), evidence = new Map();
    const rateHeader = row => {
      const map = {};
      (row || []).forEach((header, index) => {
        const name = normalize(header);
        if (name === 'date') map.date = index;
        if (['currency_id', 'currency', '币种', '货币'].includes(name)) map.currency = index;
        if (['px_last', 'rate', '汇率'].includes(name)) map.rate = index;
      });
      return map.date != null && map.currency != null && map.rate != null ? map : null;
    };
    for (const sheet of Object.values(detailed)) {
      if (!Array.isArray(sheet.rows) || !sheet.rows.length) continue;
      const mapping = rateHeader(sheet.rows[0]);
      if (!mapping) continue;
      for (let index = 1; index < sheet.rows.length; index++) {
        const row = sheet.rows[index], date = dateValue(row[mapping.date]),
          currency = String(row[mapping.currency] == null ? '' : row[mapping.currency]).trim().toUpperCase(),
          rate = numberValue(row[mapping.rate]);
        if (!date || !currency || rate.value == null || rate.value <= 0) continue;
        const key = date + '|' + currency, rowNumber = sheet.row_numbers[index];
        if (rates.has(key) && rates.get(key) !== rate.value) conflicts.add(key);
        else rates.set(key, rate.value);
        evidence.set(key, { sheet: sheet.sheet_name, cell: (sheet.column_letters?.[mapping.rate] || columnLetter(mapping.rate)) + rowNumber, value: rate.value, row: rowNumber });
      }
      if (rates.size) break;
    }
    for (const key of conflicts) rates.delete(key);
    return { rates, evidence, conflicts };
  }

  /** rows 为首行表头的二维数组，或 readWorkbookDetailed 的单 sheet 对象。 */
  function parseRows(input, map, master, options) {
    const detailed = Array.isArray(input) ? null : input;
    const rows = detailed ? detailed.rows : input;
    if (!Array.isArray(rows)) throw new Error('流水表必须是二维数组');
    options = options || {}; map = map || {};
    const sheet = options.sheet_name || (detailed && detailed.sheet_name) || '';
    const rowOffset = options.row_offset == null ? ((detailed && detailed.row_offset) || 0) : options.row_offset;
    const colOffset = options.column_offset == null ? ((detailed && detailed.column_offset) || 0) : options.column_offset;
    const rowNumbers = options.row_numbers || (detailed && detailed.row_numbers);
    if (!Number.isSafeInteger(rowOffset) || rowOffset < 0 || !Number.isSafeInteger(colOffset) || colOffset < 0) throw new Error('来源行列偏移无效');
    if (rowNumbers && (!Array.isArray(rowNumbers) || rowNumbers.length !== rows.length || rowNumbers.some(n => !Number.isSafeInteger(n) || n < 1))) throw new Error('来源行号元数据无效');

    const flows = [], checkpoints = [], issues = [], header = rows[0] || [];
    const compact = map.fx_commission_usd != null && map.fx_commission_source == null;
    const trace = detailed?.cash_trace;
    function location(r) {
      const source_row = rowNumbers ? rowNumbers[r] : rowOffset + r + 1, source_cells = {};
      Object.entries(map).forEach(([field, col]) => { if (Number.isInteger(col) && col >= 0) source_cells[field] = columnLetter(col + colOffset) + source_row; });
      return { row: source_row, source_id: options.source_id == null ? null : options.source_id,
        sheet_name: sheet, source_sheet: sheet, source_row, source_cells,
        batch_id: options.batch_id == null ? null : options.batch_id };
    }
    function issue(r, field, msg, severity, detail) {
      const loc = location(r), cell = loc.source_cells[field] || String(loc.source_row);
      const original = rows[r], entity = Array.isArray(original) && map.entity != null ? String(original[map.entity] == null ? '' : original[map.entity]).trim() : '';
      issues.push({ ...loc, entity, field, cell, severity: severity || 'error', ...detail, msg: (sheet ? sheet + '!' : '') + cell + '：' + msg });
    }
    let badMapping = false;
    Object.entries(map).forEach(([field, index]) => {
      if (index != null && (!Number.isSafeInteger(index) || index < 0 || index >= header.length)) { issue(0, field, '列映射超出表头范围'); badMapping = true; }
    });
    ['entity', 'date'].forEach(field => {
      if (map[field] == null) { issue(0, field, '缺少必要列映射：' + field); badMapping = true; }
    });
    if (map.acct != null && (accountNameHeader(header[map.acct]) || map.acct === map.account_name)) {
      issue(0, 'acct', '银行账号误映射到 Account Name/科目列，请选择账户号码列'); badMapping = true;
    }
    if (badMapping) return { flows, checkpoints, issues, rejected_rows: Math.max(0, rows.length - 1) };
    let rejected = 0;
    for (let r = 1; r < rows.length; r++) {
      const row = rows[r];
      if (!row) continue;
      if (!Array.isArray(row)) { issue(r, '', '流水行必须是数组'); rejected++; continue; }
      if (row.every(v => !present(v))) continue;
      const get = field => map[field] != null ? row[map[field]] : null;
      const text = field => present(get(field)) ? String(get(field)).trim() : '';
      const defaults = accountMapping().cashDefaults(get('bank'), get('currency'));
      const originalEntity = text('entity'), acct = text('acct'), currency = defaults.currency;
      const entity = accountMapping().sourceEntity(originalEntity);
      const bank = accountMapping().sourceBank(entity, defaults.bank, acct, currency);
      defaults.warnings.forEach(w => issue(r, w.field, (map[w.field] == null ? '缺少列映射；' : '') + w.msg, 'warn',
        { original_value: w.original_value, default_value: w.value }));
      const description = text('description'), account_name = text('account_name'), date = dateValue(get('date'));
      let invalid = false;
      const fail = (field, msg) => { issue(r, field, msg); invalid = true; };
      if (!entity) fail('entity', '主体不能为空');
      for (const field of ['bank', 'currency', 'acct']) {
        const value = get(field);
        if (present(value) && (!['string', 'number'].includes(typeof value) || (typeof value === 'number' && !Number.isFinite(value)))) fail(field, '显式值必须是文本或有限数字');
      }
      if (typeof get('acct') === 'number' && (!Number.isSafeInteger(get('acct')) || Math.abs(get('acct')) >= 1e15)) fail('acct', '数字账号可能已丢失精度，请将原账号列保存为文本');
      if (typeof get('trade_id') === 'number' && (!Number.isSafeInteger(get('trade_id')) || Math.abs(get('trade_id')) >= 1e15))
        fail('trade_id', '成交编号可能已丢失精度，请将原编号列保存为文本');
      if (typeof get('bank_reference') === 'number' && (!Number.isSafeInteger(get('bank_reference')) || Math.abs(get('bank_reference')) >= 1e15))
        fail('bank_reference', '银行参考号可能已丢失精度，请将原编号列保存为文本');
      if (!accountMapping().validCashCurrency(currency)) fail('currency', '币种须为有效代码，如 USD、HKD 或 USDC');
      if (!date) fail('date', '日期为空或无效，请使用真实日期或 YYYY-MM-DD');
      const isOpening = /(^|[^a-z])opening(?=$|[^a-z])/i.test(description) || /期初/.test(description);
      const isEnding = /(^|[^a-z])ending(?=$|[^a-z])/i.test(description) || /期末/.test(description);
      if (isOpening && isEnding) fail('description', '同一行不能同时作为 opening 和 ending');
      const loc = location(r);
      const auditRow = trace?.get(loc.source_row);
      if (auditRow) {
        const fingerprint = JSON.stringify([originalEntity,text('bank'),acct,date,text('currency'),
          numberValue(get('amount')).value,account_name,description,numberValue(get('balance')).value]);
        if (JSON.stringify(auditRow.fingerprint) === fingerprint && !options.compareRows) {
          loc.origin_evidence = auditRow.origin;
          if(auditRow.memo)loc.cash_migration_memo=auditRow.memo;
        }
      }
      // 默认后的字段与原始输入分开保存，含缺列 null；原件及单元格定位仍可追溯。
      loc.cash_mapping_inputs = { bank: get('bank') == null ? null : get('bank'), currency: get('currency') == null ? null : get('currency') };
      if (['origin_sha','origin_file','origin_page','origin_row','origin_sheet','origin_section','origin_leg'].some(k=>present(get(k)))) {
        if (!/^[a-f0-9]{64}$/i.test(text('origin_sha'))||!text('origin_file')||!text('origin_row'))
          fail('origin_sha','原件追溯须提供 SHA256、文件和原表行；页码可另作补证');
        else loc.origin_evidence={sha256:text('origin_sha').toLowerCase(),file:text('origin_file'),page:text('origin_page'),row:text('origin_row'),
          ...(text('origin_sheet')?{sheet:text('origin_sheet')}:{}),
          ...(text('origin_section')?{section:text('origin_section')}:{}),
          ...(text('origin_leg')?{leg_id:text('origin_leg')}:{})};
      }
      if (!loc.origin_evidence&&detailed?.cash_audit&&/^[a-f0-9]{64}$/i.test(options.source_id||'')&&options.file_name)
        loc.origin_evidence={sha256:options.source_id.toLowerCase(),file:options.file_name,page:'',row:String(loc.source_row),sheet};
      if (options.file_name) loc.file_name = options.file_name;
      if (detailed?.cash_audit) loc.cash_source_date = date;
      if (text('trade_id')) loc.trade_id = text('trade_id');
      if (text('bank_reference')) loc.bank_reference = text('bank_reference');
      function numeric(field, required) {
        const parsed = numberValue(get(field));
        if (parsed.error || (parsed.missing && required)) { fail(field, parsed.error || (field + ' 不能为空')); return null; }
        if (parsed.value != null && Math.abs(parsed.value) * 100 > Number.MAX_SAFE_INTEGER) { fail(field, '数值超出安全金额范围'); return null; }
        return parsed.value;
      }
      if (isOpening || isEnding) {
        const balanceField = present(get('balance')) ? 'balance' : 'amount';
        const balance = numeric(balanceField, true);
        if (invalid) { rejected++; continue; }
        checkpoints.push({ ...loc, entity, bank, acct, currency, date, description,
          kind: isOpening ? 'opening' : 'ending', balance });
        continue;
      }
      const amount = numeric('amount', true);
      let fx = numeric('fx', false);
      if (fx != null && fx <= 0) fail('fx', '汇率必须大于零');
      const cashAudit = detailed && detailed.cash_audit && detailed.cash_audit.formula_cells
        ? detailed.cash_audit : null;
      let amount_rounded = numeric('amount_rounded', false), amount_usd = numeric('amount_usd', false);
      let fxDecision = null, roundedAudit = null, usdAudit = null;
      if (cashAudit) {
        const audit = cashAudit, cache = audit.formula_cells || {}, locAudit = location(r);
        const fxCell = map.fx != null ? columnLetter(map.fx + colOffset) + locAudit.source_row : null;
        const fxCache = fxCell ? cache[fxCell] : null;
        const formula = String(fxCache?.formula || '').replace(/\s+/g, '').toUpperCase();
        const fallbackFormula = /^IF\(SUMIFS\([A-Z0-9!:]+,[A-Z0-9!:]+,[A-Z0-9]+,[A-Z0-9!:]+,[A-Z0-9]+\)=0,1,SUMIFS\(/.test(formula);
        const currencyCode = currency.toUpperCase(), key = date + '|' + currencyCode;
        const persisted=options.dailyFx?.get(key), embedded=audit.daily_fx?.rates?.get?.(key);
        const externalRate=persisted?.rate??embedded;
        const externalConflict = !persisted&&audit.daily_fx?.conflicts?.has?.(key) || false;
        const externalEvidence = persisted||audit.daily_fx?.evidence?.get?.(key)||null;
        let effectiveFx, source, verified;
        if (currencyCode === 'USD') {
          effectiveFx = 1; source = 'currency_identity'; verified = true;
        } else if (externalConflict) {
          effectiveFx = null; source = 'external_conflict'; verified = false;
        } else if (Number.isFinite(externalRate) && externalRate > 0) {
          effectiveFx = externalRate; source = 'external_daily'; verified = true;
          if (fxCache?.value != null) {
            const cached = numberValue(fxCache.value).value;
            if (cached != null && Math.abs(cached - effectiveFx) > 0.000000001)
              issue(r, 'fx', 'FX 缓存与同文件逐日汇率不一致；本次按外部逐日汇率重算', 'warn');
          }
        } else if (fallbackFormula&&!(fx>0&&fx!==1)) {
          effectiveFx = null; source = 'formula_fallback'; verified = false;
          issue(r, 'fx', 'FX 公式缺逐日汇率并回退 1；保留原币，USD 金额待核', 'warn');
        } else if (fx != null && fx > 0 && fx!==1 && !fxCache?.formula) {
          effectiveFx = fx; source = 'original_row_fx'; verified = true;
        } else {
          effectiveFx = null; source = 'missing_fx'; verified = false;
          issue(r, 'fx', '非 USD 缺少有依据的汇率，USD 金额待核', 'warn');
        }
        if (externalConflict) issue(r, 'fx', '同日汇率存在冲突，无法确定 USD 金额', 'warn');
        fx=effectiveFx;
        if (effectiveFx == null) {
          amount_rounded=Math.round(amount*100)/100;amount_usd=null;
          fxDecision={cell:fxCell,cached:fxCache?.value??null,formula:fxCache?.formula??null,effective_fx:null,source,verified:false,evidence:null};
        }
        else {
          const rawRounded = Math.round(amount * 100) / 100;
          const rawUsd = Math.round(amount / effectiveFx * 100) / 100;
          const roundedCell = map.amount_rounded != null ? columnLetter(map.amount_rounded + colOffset) + locAudit.source_row : null;
          const usdCell = map.amount_usd != null ? columnLetter(map.amount_usd + colOffset) + locAudit.source_row : null;
          const roundedCache = roundedCell ? numberValue(cache[roundedCell]?.value).value : null;
          const usdCache = usdCell ? numberValue(cache[usdCell]?.value).value : null;
          roundedAudit = { cell: roundedCell, cached: roundedCache, recalculated: rawRounded,
            missing: roundedCache == null, mismatch: roundedCache != null && Math.abs(roundedCache - rawRounded) > 0.01 };
          usdAudit = { cell: usdCell, cached: usdCache, recalculated: rawUsd,
            missing: usdCache == null, mismatch: usdCache != null && Math.abs(usdCache - rawUsd) > 0.01 };
          if (roundedAudit.mismatch) issue(r, 'amount_rounded', 'rounded 缓存与原币两位小数重算不一致；本次按重算值', 'warn');
          else if (roundedAudit.missing && currencyCode !== 'USD') issue(r, 'amount_rounded', 'rounded 缓存缺失；已按原币重算，待核', 'warn');
          if (usdAudit.mismatch) issue(r, 'amount_usd', 'USD 缓存与独立重算不一致；本次按重算值', 'warn');
          else if (usdAudit.missing && !verified) issue(r, 'amount_usd', 'USD 缓存缺失；重算结果待核', 'warn');
          amount_rounded = rawRounded;
          if (verified || source !== 'external_conflict') amount_usd = rawUsd;
          else amount_usd = null;
          fxDecision = { cell: fxCell, cached: fxCache?.value ?? null, formula: fxCache?.formula ?? null,
            effective_fx: effectiveFx, source, verified,
            evidence: externalEvidence ? { ...externalEvidence, source_sha256: externalEvidence.source_sha256||options.source_id } : null };
        }
      }
      const hasFxFee=present(get('fx_commission_usd'));
      const fxFee=hasFxFee?numberValue(get('fx_commission_usd')).value:null;
      const fxRow=/^(?:USD |Non-USD )?FX(?: transfer| conversion)?$/i.test(account_name) ||
        /外币兑换|外汇兑换|换汇/.test(account_name) || /(?:^|\s)FX(?:\s|$)/i.test(description);
      let fxProof=text('fx_commission_source');
      if (compact && fxRow && hasFxFee)
        fxProof=[options.file_name||'Cash Report',sheet||'Cash report','row '+loc.source_row,'FX commission'].join(' / ');
      if (compact && !fxRow && hasFxFee) fail('fx_commission_usd','换汇佣金只在换汇流水填写');
      if(hasFxFee&&(!Number.isFinite(fxFee)||fxFee<0||fxFee*100>Number.MAX_SAFE_INTEGER))
        issue(r,'fx_commission_usd','换汇佣金须为非负 USD 数字。该笔留待核。','warn');
      const fxCommission=hasFxFee||fxProof||compact&&fxRow?{usd:fxFee,source:fxProof}:null;
      if (invalid) { rejected++; continue; }
      amount_rounded = Math.round((cashAudit && roundedAudit ? amount_rounded : (amount_rounded == null ? amount : amount_rounded)) * 100) / 100;
      if (amount_usd == null && !cashAudit) {
        let effectiveFx = fx;
        if (effectiveFx == null) {
          const rowMaster = typeof options.masterForEntity === 'function' ? options.masterForEntity(entity) : master;
          let rates = rowMaster && rowMaster.fx && rowMaster.fx[date.slice(0, 7) + '|' + currency];
          if (!rates && rowMaster && Array.isArray(rowMaster.fx)) rates = rowMaster.fx.filter(rate => String(rate.month || rate.date || '').slice(0, 7) === date.slice(0, 7) && rate.currency === currency).map(rate => rate.rate);
          if (Array.isArray(rates) && rates.length === 1 && numberValue(rates[0]).value > 0) effectiveFx = numberValue(rates[0]).value;
          else if (currency === 'USD') effectiveFx = 1;
        }
        if (effectiveFx != null) {
          amount_usd = Math.round(amount / effectiveFx * 100) / 100;
          if (!Number.isFinite(amount_usd) || Math.abs(amount_usd) * 100 > Number.MAX_SAFE_INTEGER) { fail('amount_usd', '折算 USD 金额超出安全范围'); rejected++; continue; }
        } else issue(r, 'amount_usd', '无法确定 USD 金额（无行内汇率且 FX 表该月无唯一汇率）', 'warn');
      }
      flows.push({ ...loc, entity, bank, acct, date, currency, amount, amount_rounded, amount_usd, fx,
        amount_inputs: { amount, fx, amount_rounded, amount_usd }, description, account_name: account_name || null,
        project: text('project') || auditRow?.project || null, ...(fxCommission?{fx_commission:fxCommission}:{}), _import: true });
      if (fxDecision || roundedAudit || usdAudit) {
        flows.at(-1).cash_audit = {
          original_row: loc.source_row,
          ...(fxDecision ? { fx: fxDecision } : {}),
          ...(roundedAudit ? { amount_rounded: roundedAudit } : {}),
          ...(usdAudit ? { amount_usd: usdAudit } : {}),
        };
      }
    }
    return { flows, checkpoints, issues, rejected_rows: rejected };
  }
  function spreadsheet() {
    if (global.XLSX) return global.XLSX;
    if (typeof require === 'function') return require('../vendor/xlsx.full.min.js');
    throw new Error('Excel 读取组件未加载');
  }
  function readWorkbookDetailed(fileBuf, sheetFilter) {
    const XLSX = spreadsheet(), wb = XLSX.read(fileBuf, { type: 'array', cellDates: true, raw: true, codepage: 65001 }), out = {};
    wb.SheetNames.forEach(name => {
      if (sheetFilter) { sheetFilter.lastIndex = 0; if (!sheetFilter.test(name)) return; }
      const ws = wb.Sheets[name], ref = ws['!ref'];
      const range = ref ? XLSX.utils.decode_range(ref) : null;
      // 起始列固定 A，保留前导空行；行号与原工作簿一一对应。
      let rows = range ? XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: null, blankrows: true,
        range: { s: { r: range.s.r, c: 0 }, e: range.e } }) : [];
      const cashAt = rows.findIndex(isCashHeader);
      if (cashAt >= 0) {
        const row_offset = (range ? range.s.r : 0) + cashAt;
        out[name] = { sheet_name: name, rows: rows.slice(cashAt), row_offset, column_offset: 0,
          row_numbers: rows.slice(cashAt).map((_, index) => row_offset + index + 1),
          column_letters: range ? Array.from({ length: range.e.c + 1 }, (_, index) => columnLetter(index)) : [], ref: ref || null,
          cash_audit: { header_row: row_offset + 1, formula_cells: cashFormulaAudit(ws, range) } };
        return;
      }
      // 样式/曾用单元格可能把 !ref 扩展到 A1；仅去掉表头之前的全空行，并保留偏移。
      const first = rows.findIndex(row => row.some(present));
      const row_offset = (range ? range.s.r : 0) + Math.max(0, first);
      rows = first < 0 ? [] : rows.slice(first);
      out[name] = { sheet_name: name, rows, row_offset, column_offset: 0,
        row_numbers: rows.map((_, i) => row_offset + i + 1), column_letters: range ? Array.from({ length: range.e.c + 1 }, (_, i) => columnLetter(i)) : [], ref: ref || null };
    });
    const daily_fx = dailyFxIndex(out);
    const traceSheet=out['Cash Trace']?.rows;
    const trace=new Map();
    if(traceSheet && traceSheet[0]?.slice(0,4).join('|')==='Cash_Row|Fingerprint|Origin|Project'){
      for(const [row,fingerprint,raw,project,memo] of traceSheet.slice(1)){
        if(![row,fingerprint,raw,project].some(present))continue;
        let origin,fields;
        try{origin=JSON.parse(raw);fields=JSON.parse(fingerprint);}catch{throw Error('Cash Trace 原件定位无效');}
        if(!Number.isSafeInteger(row)||row<2||trace.has(row)||!Array.isArray(fields)||
          !/^[a-f0-9]{64}$/.test(origin?.sha256||'')||!origin.file||!origin.row)
          throw Error('Cash Trace 行号或原件定位无效');
        trace.set(row,{fingerprint:fields,origin,project,memo});
      }
    }
    Object.values(out).forEach(sheet => { if (sheet.cash_audit) {
      sheet.cash_audit.daily_fx = daily_fx;
      if(sheet.sheet_name==='Cash report'&&trace.size)sheet.cash_trace=trace;
    } });
    return out;
  }
  /** 兼容原入口，返回 {sheetName: rows[][]}，详细定位请用 readWorkbookDetailed。 */
  function readWorkbook(fileBuf, sheetFilter) {
    const out = {}, detailed = readWorkbookDetailed(fileBuf, sheetFilter);
    Object.keys(detailed).forEach(name => { out[name] = detailed[name].rows; });
    return out;
  }
  global.JEImport = { COLUMN_ALIASES, detectMapping, parseRows, readWorkbook, readWorkbookDetailed };
  if (typeof module !== 'undefined' && module.exports) module.exports = global.JEImport;
})(typeof window !== 'undefined' ? window : globalThis);


/* UTF-8, store-only ZIP writer. Keeps original bytes, Unicode names and empty files. */
(function (global) {
  'use strict';
  const utf8 = s => new TextEncoder().encode(String(s));
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  function bytes(value) {
    if (typeof value === 'string') return utf8(value);
    if (value instanceof Uint8Array) return value;
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    if (Array.isArray(value)) return Uint8Array.from(value);
    throw new TypeError('ZIP 内容必须为文本或字节');
  }
  function crc32(value) {
    let c = 0xffffffff;
    for (const b of bytes(value)) c = table[(c ^ b) & 255] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }
  function concat(parts) {
    const size = parts.reduce((n, p) => n + p.length, 0);
    const out = new Uint8Array(size); let at = 0;
    for (const p of parts) { out.set(p, at); at += p.length; }
    return out;
  }
  function path(name) {
    const p = String(name).replace(/\\/g, '/');
    if (!p || /^(?:\/|[a-z]:)/i.test(p) || p.split('/').some(x => !x || x === '.' || x === '..') || /[\u0000-\u001f]/.test(p)) {
      throw new Error('ZIP 路径无效');
    }
    return p;
  }
  function build(entries, options) {
    if (!Array.isArray(entries) || entries.length > 65535) throw new Error('ZIP 条目过多（不支持 ZIP64）');
    const at = options && options.at ? new Date(options.at) : new Date();
    const d = isFinite(at.getTime()) ? at : new Date('2026-01-01T00:00:00Z');
    const dosTime = (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | (d.getUTCSeconds() >> 1);
    const dosDate = (Math.max(0, Math.min(127, d.getUTCFullYear() - 1980)) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate();
    const locals = [], central = [], seen = new Set(); let offset = 0;
    for (const entry of entries) {
      const name = path(entry.name), key = name.toLowerCase();
      if (seen.has(key)) throw new Error('ZIP 存在重名路径');
      seen.add(key);
      const nb = utf8(name), data = bytes(entry.bytes !== undefined ? entry.bytes : entry.data);
      if (nb.length > 65535 || data.length > 0xffffffff || offset + data.length + nb.length + 30 > 0xffffffff) throw new Error('ZIP 超出 4GB 限制');
      const crc = crc32(data);
      const local = new Uint8Array(30), lv = new DataView(local.buffer);
      lv.setUint32(0, 0x04034b50, true); lv.setUint16(4, 20, true); lv.setUint16(6, 0x0800, true);
      lv.setUint16(10, dosTime, true); lv.setUint16(12, dosDate, true); lv.setUint32(14, crc, true);
      lv.setUint32(18, data.length, true); lv.setUint32(22, data.length, true); lv.setUint16(26, nb.length, true);
      locals.push(local, nb, data);
      const cd = new Uint8Array(46), cv = new DataView(cd.buffer);
      cv.setUint32(0, 0x02014b50, true); cv.setUint16(4, 20, true); cv.setUint16(6, 20, true); cv.setUint16(8, 0x0800, true);
      cv.setUint16(12, dosTime, true); cv.setUint16(14, dosDate, true); cv.setUint32(16, crc, true);
      cv.setUint32(20, data.length, true); cv.setUint32(24, data.length, true); cv.setUint16(28, nb.length, true);
      if (entry.readonly) cv.setUint32(38, 1, true);
      cv.setUint32(42, offset, true); central.push(cd, nb); offset += local.length + nb.length + data.length;
    }
    const centralSize = central.reduce((n, p) => n + p.length, 0);
    if (offset + centralSize > 0xffffffff) throw new Error('ZIP 超出 4GB 限制');
    const end = new Uint8Array(22), ev = new DataView(end.buffer);
    ev.setUint32(0, 0x06054b50, true); ev.setUint16(8, entries.length, true); ev.setUint16(10, entries.length, true);
    ev.setUint32(12, centralSize, true); ev.setUint32(16, offset, true);
    return concat([...locals, ...central, end]);
  }
  // XLSX is an ASCII-named OPC package. SheetJS's reader inflates its parts; this writer preserves them.
  function read(value, XLSX) {
    const data = bytes(value);
    const cfb = XLSX.CFB.read(data, { type: 'array' });
    return cfb.FileIndex.map((f, i) => ({ f, p: cfb.FullPaths[i] })).filter(({ f, p }) => f.type === 2 && f.content && !p.includes('\u0001Sh33tJ5'))
      .map(({ f, p }) => ({ name: p.replace(/^[^/]+\//, '').replace(/^\//, ''), bytes: bytes(f.content) }));
  }
  const api = { build, bytes, utf8, crc32, concat, read };
  global.JEZip = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);


/* Shared, dependency-free XLSX presentation. Values, types, formulas and original files stay untouched. */
(function (global) {
  'use strict';
  const ACCOUNTING_2 = String.raw`_ * #,##0.00_ ;_ * \-#,##0.00_ ;_ * "-"??_ ;_ @_ `;
  const ACCOUNTING_4 = String.raw`_ * #,##0.0000_ ;_ * \-#,##0.0000_ ;_ * "-"??_ ;_ @_ `;
  const PE_JE_HEADERS=['Journal No.','Period','Value Date','Code','Account','Currency','FX Rate','Debit SUM','Credit SUM','Converted Debit SUM','Converted Credit SUM','Amount','Description','Project','Counterparty','Amount Check'];
  const ORANGE = { name: 'orange', reference: null, font: 'Calibri', size: 11, headerFont: 'Calibri', headerSize: 10, headerFill: 'F4B183', headerColor: '000000', headerBold: true, titleColor: 'C55A11', bandFill: 'FFF2E6', border: 'D9D9D9', headerBorder: 'bottom', bodyBorder: 'none', headerHeight: 20 };
  // Public formatting constants only. No original paths, body values or source identifiers are shipped.
  // Plain source headers receive the user's orange theme; JE keeps its existing styled header.
  const PROFILES = {
    orange: ORANGE,
    peje: { ...ORANGE, name: 'peje', reference: 'PE JE!A1:P1', headerPolicy: 'source', headerFill: '44546A', headerColor: 'FFFFFF',
      headerBold: true, headerBorder: 'none', bodyBorder: 'none', bodyBold: false, bandFill: 'E2EFDA', font: 'Calibri', size: 10,
      amountFormat: ACCOUNTING_2, dateFormat: 'mm-dd-yy', widths: { 'Journal No.':15.28515625,'Period':9.140625,'Value Date':11.85546875,
      'Code':8.7109375,'Account':34.140625,'Currency':13.5703125,'FX Rate':12.28515625,'Debit SUM':14.85546875,'Credit SUM':15.5703125,
      'Converted Debit SUM':17,'Converted Credit SUM':21.42578125,'Amount':21.42578125,'Description':64.28515625,'Project':35.42578125,
      'Counterparty':15.85546875,'Amount Check':16.5703125 } },
    cash: { ...ORANGE, name: 'cash', reference: 'Cash report H2!A1:O1', headerPolicy: 'orange_for_plain_source_header', bandFill: '', amountFormat: ACCOUNTING_2, rateFormat: ACCOUNTING_4, dateFormat: 'mm-dd-yy', inputFill: 'FFC000', widths: { '主体': 27.42578125, '银行': 14.140625, 'bank': 14.140625, '账号': 17.28515625, 'account': 17.28515625, '日期': 14.85546875, '币种': 10, '金额（原币)': 18.7109375, '原始金额（可改）': 18.7109375, '取整金额手工覆盖': 20.28515625, 'USD手工覆盖': 19, '有效原币': 20.28515625, '有效USD': 19, 'FX': 14.42578125, '行内FX（可改）': 14.42578125, '重算使用FX': 14.42578125, '描述': 59.7109375, '摘要（可改）': 59.7109375, '来源ID': 66, 'Account Name': 25.7109375, '业务类型（固定）': 25.7109375, '余额': 28.7109375 } },
    je: { ...ORANGE, name: 'je', reference: 'JE!A1:N1', headerPolicy: 'source', headerFill: '333F50', sourceHeaderTheme: { theme: 3, tint: -0.249977111117893, base: '44546A' }, headerColor: 'FFFFFF', headerBold: false, headerBorder: 'none', titleColor: '333F50', bandFill: '', amountFormat: ACCOUNTING_2, rateFormat: 'General', dateFormat: 'mm-dd-yy', widths: { 'Entity': 20.5703125, '主体': 20.5703125, 'Period': 6.140625, '期间': 6.140625, 'Value Date': 9.42578125, '日期': 9.42578125, 'Code': 9.42578125, '科目码': 9.42578125, 'Account': 27.7109375, '科目名': 27.7109375, 'Currency': 8, '币种': 8, 'FX rate': 12, 'FX': 12, 'Debit SUM': 12.5703125, '借 Dr 原币': 12.5703125, 'Credit SUM': 12.5703125, '贷 Cr 原币': 12.5703125, 'Converted Debit SUM': 18.7109375, '借 Dr USD': 18.7109375, 'Converted Credit SUM': 19.28515625, '贷 Cr USD': 19.28515625, 'Amount': 10.7109375, 'USD净额': 10.7109375, 'Description': 99.140625, '摘要': 99.140625, 'Project': 11.140625, '项目': 11.140625 } },
    coa: { ...ORANGE, name: 'coa', reference: 'Acct Mapping!A1:F1', headerPolicy: 'orange_for_plain_source_header', bandFill: '', widths: { '主体': 25.7109375, 'Entity': 25.7109375, '银行': 14.42578125, 'bank': 14.42578125, '币种': 8.7109375, 'Currency': 8.7109375, '科目码': 9.140625, 'Account number': 14, '科目名': 50.85546875, 'Account Name': 50.85546875, '科目名（可改）': 50.85546875, 'Nature': 12 } },
    bank: { ...ORANGE, name: 'bank', reference: 'Acct Mapping!A1:F1', headerPolicy: 'orange_for_plain_source_header', bandFill: '', widths: { '主体': 25.7109375, '银行': 14.42578125, '币种': 8.7109375, '现金科目': 12, '现金科目（可改）': 12, '科目名（联动科目表）': 50.85546875, 'Nature': 12, '映射检查': 38, '默认值提示': 38 } },
    investment: { ...ORANGE, name: 'investment', reference: 'investment!A1:B1', headerPolicy: 'orange_for_plain_source_header', font: 'Arial', headerFont: 'Arial', bandFill: '', widths: { '名称': 89.28515625, '主体': 21.85546875, '实体': 21.85546875, '交易代码': 22, 'Deal': 22 } },
    tb: { ...ORANGE, name: 'tb', reference: 'TB!C7:H7', headerPolicy: 'orange_for_plain_source_header', bandFill: '', amountFormat: ACCOUNTING_2, widths: { 'code': 21.42578125, '科目码': 21.42578125, 'Account': 48.140625, '科目名': 48.140625, 'opening': 30.85546875, 'dr': 24.140625, 'cr': 24.140625, 'closing': 30.85546875 } },
  };
  const SHEET_PROFILES = { 'Cash report': 'cash', '流水': 'cash', 'JE': 'je', '公式JE': 'je', 'PE JE': 'peje', 'Acct Mapping': 'coa', '科目': 'coa', '科目表': 'coa', '现金科目映射': 'bank', '银行账户': 'bank', '投资参考': 'investment', '试算平衡': 'tb', 'TB': 'tb' };
  const INPUT_SHEETS = new Set(['Cash report', 'Acct Mapping', '科目表', '现金科目映射', '银行账户', '投资参考', '规则', '规则行']);
  const TEXT = v => v == null ? '' : String(v);
  const escape = v => TEXT(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const color = v => {
    const match = /^(?:[A-F0-9]{2})?([A-F0-9]{6})$/i.exec(TEXT(v));
    return match ? match[1].toUpperCase() : '000000';
  };
  function column(index) { let s = ''; for (index++; index; index = Math.floor((index - 1) / 26)) s = String.fromCharCode(65 + (index - 1) % 26) + s; return s; }
  function position(address) { const m = /^([A-Z]+)(\d+)$/.exec(address); if (!m) return null; let c = 0; for (const x of m[1]) c = c * 26 + x.charCodeAt(0) - 64; return { c: c - 1, r: Number(m[2]) - 1 }; }
  function bounds(ws) { const ref = ws['!ref'] || 'A1'; const pair = ref.split(':'); return { s: position(pair[0]) || { c: 0, r: 0 }, e: position(pair[pair.length - 1]) || { c: 0, r: 0 } }; }
  function semantic(header) {
    const s = TEXT(header).trim().toLowerCase();
    if (/^(fx|fx rate|fxrate|rate|汇率|行内fx（可改）|行内汇率|汇率（可改）|重算使用fx)$/.test(s)) return 'rate';
    if (/(金额|余额|借.*原币|贷.*原币|借.*usd|贷.*usd|美元|^amount$|^有效原币$|^有效usd$|^usd净额$|^usd手工覆盖$|^debit sum$|^credit sum$|^converted (debit|credit) sum$|^opening$|^closing$|^flow_sum$|^bank_closing$|^expected$|^actual$|^diff$|^dr$|^cr$|^net$|^收入$|^支出$|^期初$)/.test(s) && !/(表达式|公式|政策|覆盖.*提示)/.test(s)) return 'amount';
    if (/(^日期$|^date$|^value date$|^date_iso$|^last_cp$)/.test(s)) return 'date';
    if (s === '提示内容' || s === '消息' || /(摘要|描述|description|备注|说明|排除原因|表达式|公式)/.test(s)) return 'long';
    if (/(^主体$|^实体$|^entity$|^account$|^account name$|^科目名|^名称$|^银行$)/.test(s)) return 'name';
    if (/^(币种|currency|ccy)$/.test(s)) return 'currency';
    if (/^(月份|期间|period|month)$/.test(s)) return 'date_label';
    if (/(状态|status|^操作$|^operation$|^action$|^动作$|^启用$|^导出时勾选$)/.test(s)) return 'status';
    if (/(数量|优先级|priority|quantity|^qty$|分值$|^流水数$|^je数$|^检查点数$)/.test(s)) return 'number';
    if (/(账号|账户|acct|科目码|科目代码|现金科目|^account number$|^code$|^period$|^期间$)/.test(s)) return 'code';
    if (/(^行号$|^工具行号$|^来源行$|^原始行$|^批次$|^批次id$|^je编号$|id$)/.test(s)) return 'identifier';
    return 'text';
  }
  function measure(text, fontSize) {
    let pixels = 0;
    for (const ch of TEXT(text)) {
      if (/\p{Mark}/u.test(ch)) continue;
      pixels += fontSize * 96 / 72 * (ch.charCodeAt(0) > 255 ? 1 : /[ilI1.,:;!'|\-]/.test(ch) ? 0.29 : /[MW@%]/.test(ch) ? 0.78 : 0.49);
    }
    return pixels;
  }
  function wrapLines(text, width, fontSize) {
    const usable = Math.max(14, width * 7 + 2); let count = 0;
    for (const line of TEXT(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')) {
      let current = 0; count++;
      const tokens = line.match(/[\u2E80-\uFFFF]|[^\s\u2E80-\uFFFF]+|\s+/g) || [];
      for (const token of tokens) {
        const size = measure(token, fontSize);
        if (size > usable) {
          if (current > 0) { count++; current = 0; }
          const lines = Math.ceil(size / usable); count += lines - 1; current = size - (lines - 1) * usable;
        } else if (current > 0 && current + size > usable) { count++; current = /^\s+$/.test(token) ? 0 : size; }
        else current += size;
      }
    }
    return Math.max(1, count);
  }
  function rowHeight(cells, widths, fontSize) {
    let lines = 1;
    cells.forEach((cell, c) => { if (cell && cell.v != null && cell.v !== '') lines = Math.max(lines, wrapLines(cell.v, widths[c] || 16, fontSize)); });
    return Math.min(409, lines === 1 ? 15 : Math.ceil(lines * (fontSize + 2) + 2));
  }
  function legacyStyle(index) {
    if (index >= 8 && index <= 19) { const t = index - 8; return { role: ['static', 'input', 'formula', 'cross'][t % 4], format: ['yyyy-mm-dd', '#,##0.00', '0.00000000'][Math.floor(t / 4)] }; }
    if (index === 20) return { role: 'static', horizontal: 'center' };
    return { role: ['static', 'static', 'input', 'formula', 'cross', 'warning', 'header', 'title'][index] || 'static' };
  }
  const TAB_COLORS = { raw: '2F75B5', processed: 'D49622', validation: '8054A8', soiSummary: '558ED5', soiDetail: 'FF0000' };
  const REPORT_HEADER_GRAY = 'E7E6E6';
  const NO_FILL_XML = '<fill><patternFill patternType="none"/></fill>';
  function plainReportCellStyle(spec, header) {
    if (!spec.native) return {...spec, color:'000000', fill:header ? REPORT_HEADER_GRAY : '', bold:header || spec.bold};
    const originalFont = spec.native.font.replace(/<color\b[^>]*\/>/g, '');
    const font = (header ? originalFont.replace(/<b\b[^>]*\/>/g, '') : originalFont)
      .replace('</font>', '<color rgb="FF000000"/>' + (header ? '<b/>' : '') + '</font>');
    const fill = header ? `<fill><patternFill patternType="solid"><fgColor rgb="FF${REPORT_HEADER_GRAY}"/><bgColor indexed="64"/></patternFill></fill>` : NO_FILL_XML;
    return {...spec, native:{...spec.native, font, fill}};
  }
  function styleWorkbook(workbook, options) {
    options = options || {};
    const kind = options.kind || 'report', catalog = [], catalogKeys = new Map();
    const register = spec => { const k = JSON.stringify(spec); if (!catalogKeys.has(k)) { catalogKeys.set(k, catalog.length); catalog.push(spec); } return catalogKeys.get(k); };
    register({ font: 'Calibri', size: 11, color: '000000', fill: '', border: 'none', horizontal: 'left', format: 'General', unlocked: false });
    for (const name of workbook.SheetNames) {
      const ws = workbook.Sheets[name], b = bounds(ws), custom = Object.assign({}, options.sheets && options.sheets[name] || {}, ws._excelOptions || {});
      const sheetType = custom.sheetType || ws._sheetType || ({ '使用说明': 'help', '导出基线': 'base', '计算过程': 'calc' })[name] || '';
      const workpaper = custom.workpaper == null ? kind === 'workpaper' : custom.workpaper;
      const profileName = custom.profile || ({ flows: 'cash', je: 'je', coa: 'coa', banks: 'bank', inv: 'investment' })[sheetType] || SHEET_PROFILES[name] || 'orange';
      const p = Object.assign({}, ORANGE, PROFILES[profileName] || ORANGE, custom.palette || {});
      const headerRow = custom.headerRow || (workpaper ? 4 : 1), dataStart = headerRow + 1;
      const plainReport = options.plainReport || (kind === 'report' &&
        (['日记账', 'PE JE', 'JE', 'JE清单'].includes(name) || name === '期间' && !!workbook.Sheets['日记账']));
      const present = (spec, row) => plainReport ? plainReportCellStyle(spec, row === headerRow || row === custom.unitHeaderRow) : spec;
      const headers = Array.from({ length: b.e.c + 1 }, (_, c) => TEXT((ws[column(c) + headerRow] || {}).v));
      const types = headers.map((h, c) => custom.columns && custom.columns[c] && custom.columns[c].type || semantic(h));
      const alignments = types.map((type, c) => custom.columns && custom.columns[c] && custom.columns[c].align || (['amount', 'rate', 'number'].includes(type) ? 'right' : ['date', 'date_label', 'currency', 'status'].includes(type) ? 'center' : 'left'));
      const indents = headers.map((_, c) => Math.max(0, Math.min(250, Number(custom.columns && custom.columns[c] && custom.columns[c].indent) || 0)));
      // Wide workpapers may be printed in column bands. Banner merges must stop at the first band.
      if (workpaper && custom.bannerColumns > 0) {
        const end = Math.min(b.e.c, Math.floor(custom.bannerColumns) - 1);
        ws['!merges'] = (ws['!merges'] || []).map(m => m.s.c === 0 && m.s.r === m.e.r && m.s.r < 2 ? { s: { ...m.s }, e: { ...m.e, c: end } } : m);
      }
      const widths = headers.map((h, c) => {
        const type = types[c], existing = ws['!cols'] && ws['!cols'][c];
        let widest = 0;
        for (let r = dataStart; r <= b.e.r + 1; r++) { const cell = ws[column(c) + r]; if (cell) widest = Math.max(widest, measure(cell.v, p.size) / 7 + 2); }
        const minimum = type === 'long' ? 30 : type === 'name' ? 20 : type === 'date' ? 13 : type === 'amount' || type === 'rate' ? 15 : type === 'identifier' ? 12 : 12;
        const maximum = type === 'long' ? 52 : type === 'name' ? 36 : type === 'code' ? 24 : type === 'identifier' ? 24 : 40;
        const configured = custom.columnWidths && custom.columnWidths[c] || p.widths && (p.widths[h] || p.widths[type]);
        if (configured) return Number(configured);
        if (sheetType === 'help') return c === 0 ? 24 : 110;
        return Math.max(minimum, Math.min(maximum, Math.max(widest, workpaper && existing ? Number(existing.wch || 0) : 0)));
      });
      if (custom.exactWidths) ws['!cols'] = widths.map((width, c) => Object.assign({}, ws['!cols'] && ws['!cols'][c] || {}, { width: Number(width) }));
      else ws['!cols'] = widths.map((wch, c) => Object.assign({}, ws['!cols'] && ws['!cols'][c] || {}, { wch }));
      ws['!rows'] = ws['!rows'] || [];
      ws._excelStyles = {};
      for (const [address, cell] of Object.entries(ws)) {
        const at = position(address); if (!at || !cell || typeof cell !== 'object') continue;
        const row = at.r + 1, c = at.c, type = types[c];
        const cellOverride = custom.cellStyle && custom.cellStyle(row, c + 1, cell);
        if (cellOverride) {
          ws._excelStyles[address] = register(present(options.nativeOverrides ? {font:p.font,size:p.size,...cellOverride} : cellOverride, row));
          continue;
        }
        let meta = workpaper ? legacyStyle((ws._styles || {})[address] == null ? 1 : ws._styles[address]) : { role: custom.input === true || INPUT_SHEETS.has(name) ? 'input' : 'static' };
        if (row === headerRow) meta = { role: 'header' };
        else if (row === 1 && (workpaper || custom.titleRow && c === 0)) meta = { role: 'title' };
        else if (workpaper && row === 2) meta = { role: 'caption' };
        const role = meta.role;
        let format = meta.format || cell.z || 'General';
        if (format === 'General' && role !== 'header' && role !== 'title' && role !== 'caption') {
          if (type === 'amount' && cell.t === 'n') format = '#,##0.00';
          else if (type === 'rate' && cell.t === 'n') format = '0.00000000';
          else if (type === 'date' && cell.t === 'n') format = 'yyyy-mm-dd';
          else if (type === 'code' && cell.t === 's') format = '@';
        }
        if (!['header', 'title', 'caption'].includes(role)) {
          if (p.amountFormat && (type === 'amount' || meta.format === '#,##0.00')) format = p.amountFormat;
          else if (p.rateFormat && (type === 'rate' || meta.format === '0.00000000')) format = p.rateFormat;
          else if (p.dateFormat && (type === 'date' || meta.format === 'yyyy-mm-dd')) format = p.dateFormat;
        }
        const bodyFill = p.inputFill && role === 'input' && (type === 'amount' || meta.format === '#,##0.00') ? p.inputFill : p.bandFill && row >= dataStart && (row - dataStart) % 2 ? p.bandFill : '';
        const roleColors = { input: '0000FF', formula: '000000', cross: '008000', warning: 'FF0000', caption: '777777' };
        const linkColor = cell.l && custom.linkColor;
        let spec = {
          font: role === 'header' ? p.headerFont || p.font : p.font,
          size: role === 'title' ? 16 : role === 'header' ? p.headerSize || p.size : role === 'caption' ? 10 : p.size,
          color: linkColor || (role === 'header' ? p.headerColor : role === 'title' ? p.titleColor : roleColors[role] || p.bodyColor || '000000'),
          underline: !!linkColor,
          bold: role === 'title' || (role === 'header' ? p.headerBold !== false : p.bodyBold === true), fill: role === 'header' ? p.headerFill : bodyFill,
          border: role === 'header' ? p.headerBorder : row >= dataStart ? p.bodyBorder : 'none', borderColor: p.border,
          divider: row >= dataStart && c < b.e.c ? 'right' : '',
          horizontal: ['title', 'caption'].includes(role) ? 'left' : alignments[c],
          indent: ['title', 'caption'].includes(role) ? undefined : indents[c] || undefined,
          format, unlocked: role === 'input' || (custom.fillFormulas === true && row >= dataStart && !!cell.f), wrap: true,
        };
        if (role === 'header' && p.headerColumns && p.headerColumns[headers[c]]) Object.assign(spec, p.headerColumns[headers[c]], { horizontal: alignments[c] });
        spec = present(spec, row);
        ws._excelStyles[address] = register(spec);
        // Keep the in-memory workbook useful, while write() also serializes these styles for CE SheetJS.
        cell.s = { font: { name: spec.font, sz: spec.size, bold: spec.bold, ...(spec.underline ? { underline: true } : {}), color: { rgb: spec.color } }, fill: spec.fill ? { patternType: 'solid', fgColor: { rgb: spec.fill } } : undefined, alignment: { horizontal: spec.horizontal, vertical: 'center', wrapText: spec.wrap !== false, indent: spec.indent }, protection: { locked: !spec.unlocked } };
      }
      ws._excelBlankStyles = {};
      for (let r = dataStart; r <= b.e.r + 1; r++) {
        // Serialize style-only blank cells for uninterrupted column dividers, without changing values/types.
        for (let c = 0; c <= b.e.c; c++) {
          const address = column(c) + r;
          if (ws[address]) continue;
          const blankOverride = custom.cellStyle && custom.cellStyle(r, c + 1, null);
          const blankSpec = blankOverride ? (options.nativeOverrides ? {font:p.font,size:p.size,...blankOverride} : blankOverride) : { font: p.font, size: p.size, color: '000000', fill: p.bandFill && (r - dataStart) % 2 ? p.bandFill : '', border: p.bodyBorder, borderColor: p.border, divider: c < b.e.c ? 'right' : '', horizontal: alignments[c], indent: indents[c] || undefined, format: 'General', unlocked: false, wrap: true };
          ws._excelBlankStyles[address] = register(present(blankSpec, r));
        }
        const cells = headers.map((_, c) => ws[column(c) + r]);
        ws['!rows'][r - 1] = Object.assign({}, ws['!rows'][r - 1] || {}, { hpt: custom.noWrap ? 18 : rowHeight(cells, widths.map((w, c) => w - indents[c] * 3), p.size) });
      }
      const headerLines = Math.max(...headers.map((h, c) => wrapLines(h, widths[c] - indents[c] * 3, p.headerSize || p.size)), 1);
      ws['!rows'][headerRow - 1] = { hpt: custom.noWrap ? 22 : Math.max(p.headerHeight || 20, headerLines === 1 ? 20 : Math.ceil(headerLines * ((p.headerSize || p.size) + 2) + 2)) };
      for (const [row, hpt] of Object.entries(custom.rowHeights || {})) ws['!rows'][Number(row) - 1] = { ...(ws['!rows'][Number(row) - 1] || {}), hpt: Number(hpt) };
      if (workpaper || custom.titleRow) {
        const bannerWidth = row => {
          const merge = (ws['!merges'] || []).find(m => m.s.r === row && m.s.c === 0 && m.e.r === row);
          return widths.slice(0, merge ? merge.e.c + 1 : 1).reduce((a, v) => a + v, 0);
        };
        ws['!rows'][0] = { hpt: Math.max(28, rowHeight([{ v: (ws.A1 || {}).v }], [bannerWidth(0)], 16)) };
        if (workpaper) {
          ws['!rows'][1] = { hpt: Math.max(28, rowHeight([{ v: (ws.A2 || {}).v }], [bannerWidth(1)], 10)) };
          ws['!rows'][2] = { hpt: 6 };
        }
      }
      if (custom.nativeLayout) {
        const { height, style } = custom.nativeLayout;
        for (let row = 1; row <= b.e.r + 1; row++) {
          ws['!rows'][row - 1] = { hpt: height(row) ?? 15 };
          for (let c = 0; c <= b.e.c; c++) {
            const address = column(c) + row, native = style(row, c, ws[address]);
            if (!native) continue;
            const styles = ws[address] ? ws._excelStyles : ws._excelBlankStyles;
            styles[address] = register(present({ native, format: native.format }, row));
          }
        }
      }
      if (rowHeight([], widths, p.size) !== 15) throw new Error('内部行高基线错误');
      ws._excelLayout = { sheetType, profile: profileName, headerRow, dataStart, freezeRows: custom.freezeRows == null ? headerRow : Number(custom.freezeRows), freezeColumns: Number(custom.freezeColumns || 0), gridLines: false, protect: custom.protect == null ? workpaper : custom.protect, onePage: custom.onePage == null ? sheetType === 'help' : custom.onePage, hidden: !!custom.hidden, tabColor: TAB_COLORS[custom.tab], alignments, types, indents, bannerColumns: custom.bannerColumns };
      if (b.e.r + 1 >= headerRow && custom.autoFilter !== false && !['help', 'base'].includes(sheetType)) ws['!autofilter'] = { ref: `A${headerRow}:${column(b.e.c)}${b.e.r + 1}` };
      else delete ws['!autofilter'];
      if (custom.hidden != null) {
        workbook.Workbook = workbook.Workbook || {};
        workbook.Workbook.Sheets = workbook.Workbook.Sheets || workbook.SheetNames.map(n => ({ name: n }));
        const item = workbook.Workbook.Sheets[workbook.SheetNames.indexOf(name)] || {};
        workbook.Workbook.Sheets[workbook.SheetNames.indexOf(name)] = { ...item, name, Hidden: custom.hidden ? 1 : 0 };
      }
    }
    workbook._excelStyleCatalog = catalog;
    workbook._excelStyleKind = kind;
    return workbook;
  }
  function stylesXML(catalog) {
    const fonts = [], fills = ['', 'gray125'], borders = [], numFormats = [], fontMap = new Map(), fillMap = new Map([['', 0], ['gray125', 1]]), borderMap = new Map(), formatMap = new Map([['General', 0], ['@', 49]]);
    const themeOrRgb = value => {
      if (value == null || value === '') return { rgb: '000000', theme: null, tint: null };
      if (typeof value === 'object') {
        const theme = Number(value.theme ?? 0), tint = value.tint == null ? null : Number(value.tint);
        return { rgb: null, theme: Number.isFinite(theme) ? theme : 0, tint: Number.isFinite(tint) ? tint : null };
      }
      return { rgb: color(value), theme: null, tint: null };
    };
    const fontId = s => { const data = s.native ? { xml: s.native.font } : { name: s.font, size: Number(s.size), color: themeOrRgb(s.color), bold: !!s.bold, underline: !!s.underline }; const k = JSON.stringify(data); if (!fontMap.has(k)) { fontMap.set(k, fonts.length); fonts.push(data); } return fontMap.get(k); };
    const fillId = (fill, native) => {
      if (native) {
        if (native.fill === NO_FILL_XML) return 0;
        if (!fillMap.has(native.fill)) { fillMap.set(native.fill, fills.length); fills.push({ xml: native.fill }); }
        return fillMap.get(native.fill);
      }
      if (!fill) return 0;
      if (fill === 'gray125') return 1;
      const k = JSON.stringify(fill);
      if (!fillMap.has(k)) {
        const value = themeOrRgb(fill);
        if (value.rgb != null) fillMap.set(k, fills.length), fills.push(value.rgb);
        else fillMap.set(k, fills.length), fills.push(value);
      }
      return fillMap.get(k);
    };
    const borderId = s => {
      if (s.native) {
        if (!borderMap.has(s.native.border)) { borderMap.set(s.native.border, borders.length); borders.push({ xml: s.native.border }); }
        return borderMap.get(s.native.border);
      }
      const key = JSON.stringify({ border: s.border || 'none', borderColor: s.borderColor || '', divider: s.divider || '', sides: s.borderSides || {} });
      if (!borderMap.has(key)) {
        borderMap.set(key, borders.length);
        const value = themeOrRgb(s.borderColor || 'D9D9D9');
        borders.push({ type: s.border || 'none', color: value.rgb || 'D9D9D9', theme: value.theme, tint: value.tint, divider: s.divider || '', sides: s.borderSides || {} });
      }
      return borderMap.get(key);
    };
    const fmtId = fmt => { if (!formatMap.has(fmt || 'General')) { formatMap.set(fmt, 164 + numFormats.length); numFormats.push(fmt); } return formatMap.get(fmt || 'General'); };
    const xfs = catalog.map(s => { const f = fontId(s), fill = fillId(s.fill, s.native), border = borderId(s), fmt = fmtId(s.format); if (s.native) return `<xf numFmtId="${fmt}" fontId="${f}" fillId="${fill}" borderId="${border}" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1" applyProtection="1"${fmt ? ' applyNumberFormat="1"' : ''}>${s.native.alignment}${s.native.protection}</xf>`; return `<xf numFmtId="${fmt}" fontId="${f}" fillId="${fill}" borderId="${border}" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1" applyProtection="1"${fmt ? ' applyNumberFormat="1"' : ''}><alignment horizontal="${s.horizontal || 'left'}" vertical="center" wrapText="${s.wrap === false ? '0' : '1'}"${s.indent ? ` indent="${s.indent}"` : ''}/><protection locked="${s.unlocked ? 0 : 1}"/></xf>`; });
    const colorXML = value => value.theme == null ? `<color rgb="FF${value.rgb || '000000'}"/>` : `<color theme="${value.theme}"${value.tint == null ? '' : ` tint="${value.tint}"`}/>`;
    const borderXML = b => {
      if (b.xml) return b.xml;
      const borderColor = colorXML(b.theme == null ? { rgb: b.color || 'D9D9D9' } : { theme: b.theme, tint: b.tint });
      return `<border>${['left', 'right', 'top', 'bottom'].map(side => {
        const custom = (b.sides || {})[side];
        if (custom) return `<${side} style="${custom}">${borderColor}</${side}>`;
        if (b.divider === side) return `<${side} style="dashed"><color rgb="FFD9D9D9"/></${side}>`;
        if (b.type === 'all' || b.type === side) return `<${side} style="thin">${borderColor}</${side}>`;
        return `<${side}/>`;
      }).join('')}<diagonal/></border>`;
    };
    const fillXML = f => f.xml || (f === '' ? '<fill><patternFill patternType="none"/></fill>'
      : f === 'gray125' ? '<fill><patternFill patternType="gray125"/></fill>'
      : f.theme == null ? `<fill><patternFill patternType="solid"><fgColor rgb="FF${f}"/><bgColor indexed="64"/></patternFill></fill>`
      : `<fill><patternFill patternType="solid"><fgColor theme="${f.theme}"${f.tint == null ? '' : ` tint="${f.tint}"`}/><bgColor indexed="64"/></patternFill></fill>`);
    const fontXML = f => f.xml || `<font><sz val="${f.size}"/>${colorXML(f.color)}<name val="${escape(f.name)}"/>${f.bold ? '<b/>' : ''}${f.underline ? '<u/>' : ''}</font>`;
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="${numFormats.length}">${numFormats.map((f, i) => `<numFmt numFmtId="${164 + i}" formatCode="${escape(f)}"/>`).join('')}</numFmts><fonts count="${fonts.length}">${fonts.map(fontXML).join('')}</fonts><fills count="${fills.length}">${fills.map(fillXML).join('')}</fills><borders count="${borders.length}">${borders.map(borderXML).join('')}</borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="${xfs.length}">${xfs.join('')}</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles><dxfs count="1"><dxf><font><color rgb="FFFF0000"/></font></dxf></dxfs></styleSheet>`;
  }
  function insertLate(xml, addition) { return xml.replace(/<(?:dataValidations|hyperlinks|printOptions|pageMargins|pageSetup|headerFooter|rowBreaks|colBreaks|ignoredErrors|drawing|legacyDrawing|extLst)\b|<\/worksheet>/, m => addition + m); }
  function write(workbook, options) {
    options = options || {};
    const X = options.XLSX || global.XLSX, Z = global.JEZip || (typeof module !== 'undefined' && module.exports ? require('./zip.js') : null);
    if (!X || !Z) throw new Error('Excel样式导出缺少XLSX / JEZip模块');
    styleWorkbook(workbook, { kind: options.kind || workbook._excelStyleKind || 'report', sheets: options.sheets, nativeOverrides: !!options.themeColors, plainReport: options.plainReport === true });
    const raw = X.write(workbook, { bookType: 'xlsx', type: 'array', compression: false, cellStyles: true });
    const entries = Z.read(raw, X), decoder = new TextDecoder('utf-8');
    for (const entry of entries) {
      if (entry.name === 'xl/styles.xml') entry.bytes = Z.utf8(stylesXML(workbook._excelStyleCatalog));
      else if (entry.name === 'xl/theme/theme1.xml' && options.themeColors) {
        const xml = decoder.decode(entry.bytes).replace(/(<a:clrScheme\b[^>]*>)([\s\S]*?)(<\/a:clrScheme>)/, (_, start, colors, end) =>
          start + colors.replace(/(<a:(\w+)>)(<a:(?:srgbClr|sysClr)\b[^>]*\/>)(<\/a:\2>)/g,
            (part, open, key, color, close) => {
              const rgb = options.themeColors[key];
              if (!/^[0-9A-F]{6}$/i.test(rgb || '')) return part;
              const attribute = color.startsWith('<a:sysClr') ? 'lastClr' : 'val';
              return open + color.replace(new RegExp(attribute + '="[^"]*"'), attribute + '="' + rgb + '"') + close;
            }) + end);
        entry.bytes = Z.utf8(xml);
      } else if (entry.name === 'xl/workbook.xml' && options.recalculate) {
        const xml = decoder.decode(entry.bytes).replace(/<calcPr\b[^>]*(?:\/>|>[\s\S]*?<\/calcPr>)/g, '').replace('</workbook>', '<calcPr calcId="0" calcMode="auto" fullCalcOnLoad="1" forceFullCalc="1"/></workbook>');
        entry.bytes = Z.utf8(xml);
      } else if (entry.name.endsWith('.vml')) {
        const part = /^xl\/drawings\/vmlDrawing(\d+)\.vml$/.exec(entry.name);
        const sheet = part && workbook.Sheets[workbook.SheetNames[Number(part[1]) - 1]];
        if (!sheet?._excelOptions?.wideNotes) continue;
        const xml = decoder.decode(entry.bytes)
          .replaceAll('width:104pt;height:64pt','width:290pt;height:132pt')
          .replace(/<x:Anchor>(\d+(?:,\d+){7})<\/x:Anchor>/g, (_, coordinates) => {
            const bounds = coordinates.split(',').map(Number);
            bounds[4] += 3;
            bounds[6] = Math.min(1048575, bounds[6] + 4);
            return '<x:Anchor>' + bounds.join(',') + '</x:Anchor>';
          });
        entry.bytes = Z.utf8(xml);
      } else {
      const match = /^xl\/worksheets\/sheet(\d+)\.xml$/.exec(entry.name); if (!match) continue;
        const ws = workbook.Sheets[workbook.SheetNames[Number(match[1]) - 1]], l = ws._excelLayout;
        const currentName = workbook.SheetNames[Number(match[1]) - 1];
        const custom = Object.assign({}, options.sheets && options.sheets[currentName] || {}, ws._excelOptions || {});
        let xml = decoder.decode(entry.bytes).replace(/<c\b([^>]*\br="([A-Z]+\d+)"[^>]*)>/g, (_, attrs, address) => `<c${attrs.replace(/\s+s="\d+"/g, '')} s="${ws._excelStyles[address] == null ? 0 : ws._excelStyles[address]}">`);
        const blankRows = new Map();
        for (const [address, style] of Object.entries(ws._excelBlankStyles || {})) {
          const row = position(address).r + 1;
          if (!blankRows.has(row)) blankRows.set(row, []);
          blankRows.get(row).push(`<c r="${address}" s="${style}"/>`);
        }
        xml = xml.replace(/<row\b([^>]*\br="(\d+)"[^>]*)>([\s\S]*?)<\/row>/g, (full, attrs, row, body) => {
          if (!blankRows.has(Number(row))) return full;
          const cells = [...body.matchAll(/<c\b[^>]*?(?:\/>|>[\s\S]*?<\/c>)/g)].map(m => m[0]);
          cells.push(...blankRows.get(Number(row)));
          cells.sort((a, b) => position(/\br="([A-Z]+\d+)"/.exec(a)[1]).c - position(/\br="([A-Z]+\d+)"/.exec(b)[1]).c);
          return `<row${attrs}>${cells.join('')}</row>`;
        });
      const freezeRows = l.freezeRows || 0, freezeColumns = l.freezeColumns || 0;
      const paneRequired = freezeRows || freezeColumns;
      const topLeft = `${column(freezeColumns)}${freezeRows + 1}`;
      const activePane = freezeRows && freezeColumns ? 'bottomRight' : freezeRows ? 'bottomLeft' : 'topRight';
      const pane = paneRequired ? `<pane xSplit="${freezeColumns}" ySplit="${freezeRows}" topLeftCell="${topLeft}" activePane="${activePane}" state="frozen"/><selection pane="${activePane}" activeCell="${topLeft}" sqref="${topLeft}"/>` : '';
      const native = custom.nativeLayout;
      const viewAttrs = native ? (native.zoom ? ` zoomScale="${native.zoom}" zoomScaleNormal="${native.zoom}"` : '') : ' showGridLines="0"';
      const view = `<sheetViews><sheetView workbookViewId="0"${viewAttrs}>${pane}</sheetView></sheetViews>`;
        xml = /<sheetViews\b/.test(xml) ? xml.replace(/<sheetViews[\s\S]*?<\/sheetViews>/, view) : xml.replace(/(<dimension\b[^>]*\/>)/, '$1' + view);
        if (l.protect) xml = xml.replace('</sheetData>', '</sheetData><sheetProtection sheet="1" objects="1" scenarios="1" insertColumns="1" insertRows="1" deleteColumns="1" deleteRows="1" sort="1" autoFilter="0" selectLockedCells="0" selectUnlockedCells="0"/>');
        if (ws._statusCells && ws._statusCells.length) {
          const cf = ws._statusCells.map((a, i) => `<conditionalFormatting sqref="${a}"><cfRule type="expression" dxfId="0" priority="${i + 1}"><formula>AND(${a}&lt;&gt;"",${a}&lt;&gt;"通过",${a}&lt;&gt;"期初基准")</formula></cfRule></conditionalFormatting>`).join('');
          xml = insertLate(xml, cf);
        }
        if (l.tabColor || l.onePage || native?.tab) {
          const tab = native?.tab ? '<tabColor '+Object.entries(native.tab).map(([k,v])=>k+'="'+escape(v)+'"').join(' ')+'/>' :
            l.tabColor ? '<tabColor rgb="FF' + l.tabColor + '"/>' : '';
          const setup = l.onePage ? '<pageSetUpPr fitToPage="1"/>' : '';
          if (/<sheetPr\b[^>]*\/>/.test(xml)) {
            xml = xml.replace(/<sheetPr\b([^>]*?)\/>/, '<sheetPr$1>' + tab + setup + '</sheetPr>');
          } else if (/<sheetPr\b/.test(xml)) {
            xml = xml.replace(/<sheetPr\b[^>]*>[\s\S]*?<\/sheetPr>/, part => {
              if (tab) part = part.replace(/<tabColor\b[^>]*\/>/, '').replace(/(<sheetPr\b[^>]*>)/, '$1' + tab);
              if (setup && !/<pageSetUpPr\b/.test(part)) part = part.replace('</sheetPr>', setup + '</sheetPr>');
              return part;
            });
          } else xml = xml.replace(/(<worksheet\b[^>]*>)/, '$1<sheetPr>' + tab + setup + '</sheetPr>');
        }
        if (l.onePage) {
          xml = xml.replace(/<pageSetup\b[^>]*\/>/g, '');
          xml = xml.replace(/<(?:headerFooter|rowBreaks|colBreaks|customProperties|cellWatches|ignoredErrors|drawing|legacyDrawing|extLst)\b|<\/worksheet>/, m => '<pageSetup paperSize="9" orientation="portrait" fitToWidth="1" fitToHeight="1"/>' + m);
        }
        if (native) {
          const covered = native.columns[native.columns.length - 1][1];
          const cols = native.columns.map(([min, max, width, hidden, outline]) =>
            `<col min="${min}" max="${max}" width="${width}" customWidth="1"${hidden ? ' hidden="1"' : ''}${outline ? ` outlineLevel="${outline}"` : ''}/>`);
          for (let c = covered; c < (ws['!cols'] || []).length; c++) {
            const spec = ws['!cols'][c];
            if (spec?.hidden) cols.push(`<col min="${c + 1}" max="${c + 1}" width="12" customWidth="1" hidden="1"/>`);
          }
          xml = xml.replace(/<row\b([^>]*\br="(\d+)"[^>]*)>/g, (whole, attrs, row) =>
            native.height(Number(row)) == null ? '<row' + attrs.replace(/\s+(?:ht|customHeight)="[^"]*"/g, '') + '>' : whole);
          xml = xml.replace(/<sheetFormatPr\b[^>]*\/>/, '');
          const format = `<sheetFormatPr baseColWidth="8" defaultRowHeight="15"${native.columns.some(c => c[4]) ? ' outlineLevelCol="1"' : ''}/>`;
          const columns = format + `<cols>${cols.join('')}</cols>`;
          if (/<cols>[\s\S]*?<\/cols>/.test(xml)) xml = xml.replace(/<cols>[\s\S]*?<\/cols>/, columns);
          else xml = xml.replace('<sheetData>', columns + '<sheetData>');
        } else if (custom.exactWidths) {
          const cols = (ws['!cols'] || []).map((spec, c) => {
            if (!spec) return '';
            const width = Number(spec.width ?? spec.wch);
            if (!Number.isFinite(width)) return '';
            return `<col min="${c + 1}" max="${c + 1}" width="${width}" customWidth="1"${spec.hidden ? ' hidden="true"' : ''}/>`;
          }).filter(Boolean).join('');
          const replacement = cols ? `<cols>${cols}</cols>` : '';
          if (/<cols>[\s\S]*?<\/cols>/.test(xml)) xml = xml.replace(/<cols>[\s\S]*?<\/cols>/, replacement);
          else if (replacement) xml = xml.replace(/<sheetData>/, replacement + '<sheetData>');
        }
        entry.bytes = Z.utf8(xml);
      }
    }
    return Z.build(entries, { at: options.at });
  }
  const api = { styleWorkbook, write, profiles: PROFILES, sheetProfiles: SHEET_PROFILES, rowHeight, wrapLines, semantic };
  global.JEExcelStyle = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);


/* =========================================================================
 * je-engine 报表与导出
 * - JE 清单导出（沿用现有 14 列格式，可直接供外部系统导入）
 * - 现金余额表（银行视角：期初+流水=期末，对照检查点零容差差异列）
 * - 科目发生额 / 试算平衡（账簿视角：从已生成凭证汇总）
 * ========================================================================= */
(function (global) {
  'use strict';
  const E = global.JEEngine;
  const F = global.JEFormula;
  const PE_JE_HEADERS = ['Journal No.','Period','Value Date','Code','Account','Currency','FX Rate','Debit SUM','Credit SUM','Converted Debit SUM','Converted Credit SUM','Amount','Description','Project','Counterparty','Amount Check'];
  const text = value => value == null ? '' : String(value);

  /** JE 清单行（宏格式）—— voucher → 两行（借/贷） */
  function jeExportRows(vouchers, master) {
    const rows = [];
    const nameOf = (ent, code) => {
      const arr = (master.coa || {})[ent] || [];
      const hit = arr.find(a => a.code === code);
      return hit ? hit.name : '';
    };
    for (const v of vouchers) {
      for (const l of v.lines) {
        rows.push({
          'Entity': v.entity,
          'Period': v.period,
          'Value Date': v.date,
          'Code': l.code,
          'Account': nameOf(v.entity, l.code),
          'Currency': l.currency,
          'FX rate': l.currency === 'USD' ? 1 : null,
          'Debit SUM': l.dr_cr === 'D' ? E.centsToNum(l.amount_cents) : null,
          'Credit SUM': l.dr_cr === 'C' ? E.centsToNum(l.amount_cents) : null,
          'Converted Debit SUM': l.dr_cr === 'D' ? E.centsToNum(l.usd_cents) : null,
          'Converted Credit SUM': l.dr_cr === 'C' ? E.centsToNum(l.usd_cents) : null,
          'Amount': E.centsToNum((l.dr_cr === 'D' ? 1 : -1) * l.usd_cents),
          'Description': l.desc,
          'Project': l.project || '',
        });
      }
    }
    return rows;
  }

  function peJEExportRows(vouchers, master) {
    const nameOf = (ent, code) => {
      const arr = (master.coa || {})[ent] || [];
      const hit = arr.find(a => a.code === code);
      return hit ? hit.name : '';
    };
    const rows = [PE_JE_HEADERS.slice()];
    for (const v of vouchers || []) {
      const no = text(v.no || v.id), period = text(v.period || v.date?.slice(0, 4));
      for (const l of v.lines || []) {
        const row = rows.length + 1, debitUsd = l.dr_cr === 'D' ? E.centsToNum(l.usd_cents) : 0,
          creditUsd = l.dr_cr === 'C' ? E.centsToNum(l.usd_cents) : 0, amount = debitUsd - creditUsd;
        rows.push([no, period, v.date, l.code, nameOf(v.entity, l.code), l.currency,
          l.currency === 'USD' ? 1 : null,
          l.dr_cr === 'D' ? E.centsToNum(l.amount_cents) : null,
          l.dr_cr === 'C' ? E.centsToNum(l.amount_cents) : null,
          l.dr_cr === 'D' ? E.centsToNum(l.usd_cents) : null,
          l.dr_cr === 'C' ? E.centsToNum(l.usd_cents) : null,
          { t: 'n', v: amount, f: 'J' + row + '-K' + row, z: '#,##0.00' },
          l.desc, l.project || '', '', { t: 'b', v: true, f: 'ABS(L' + row + ')=(J' + row + '+K' + row + ')' }]);
      }
    }
    return rows;
  }

  /** 现金余额表（银行视角，零容差） */
  function cashBalances(flows, checkpoints, master, reconciliation) {
    const rec = reconciliation || E.reconcile(flows, checkpoints, master);
    const out = rec.intervals.map(interval => Object.assign({}, interval, {
      flow_sum: interval.flowCents == null ? null : E.centsToNum(interval.flowCents),
      bank_closing: interval.hasEnding ? interval.actual : null,
      // 与引擎/校验统一：银行余额 - 应有余额；未执行保持 null。
      diff: interval.diff,
      last_cp: interval.ending_ref ? interval.end_date : null,
    }));
    out.sort((a, b) => a.fullkey.localeCompare(b.fullkey) || String(a.end_date || '').localeCompare(String(b.end_date || '')));
    out._issues = rec.issues;
    return out;
  }

  /** 科目发生额（从凭证汇总，USD 口径） */
  function accountActivity(vouchers) {
    const map = new Map(); // period|entity|code -> {dr, cr}
    for (const v of vouchers) {
      for (const l of v.lines) {
        const k = `${v.period}|${v.entity}|${l.code}`;
        const o = map.get(k) || { period: v.period, entity: v.entity, code: l.code, dr: 0, cr: 0 };
        if (l.dr_cr === 'D') o.dr += l.usd_cents; else o.cr += l.usd_cents;
        map.set(k, o);
      }
    }
    return [...map.values()].map(o => ({
      period: o.period, entity: o.entity, code: o.code,
      dr: E.centsToNum(o.dr), cr: E.centsToNum(o.cr), net: E.centsToNum(o.dr - o.cr),
    })).sort((a, b) => (a.period + a.code).localeCompare(b.period + b.code));
  }

  /** 试算平衡（现金科目以银行检查点为期初；其余科目期初 0） */
  function trialBalance(vouchers, flows, checkpoints, master) {
    const tbNotes = [];
    const act = accountActivity(vouchers);
    const tb = new Map(); // entity|code -> {opening, dr, cr}
    const get = (entity, code) => {
      const k = `${entity}|${code}`;
      return tb.get(k) || tb.set(k, { entity, code, opening: 0, dr: 0, cr: 0 }).get(k);
    };
    act.forEach(a => { const o = get(a.entity, a.code); o.dr += Math.round(a.dr * 100); o.cr += Math.round(a.cr * 100); });
    // 先保留银行/来源账号的独立期初，再用 Entity+bank+Currency 映射到现金科目汇总。
    const mapping = global.JEAccountMapping || (typeof module !== 'undefined' && module.exports ? require('./account_mapping.js') : null);
    if (!mapping) throw new Error('试算平衡缺少JEAccountMapping科目映射模块');
    const normalized = mapping.normalizeBankMappings(master), cashOpening = new Map();
    checkpoints.forEach(c => {
      const k = JSON.stringify([String(c.entity == null ? '' : c.entity).trim(), mapping.cashDefaults(c.bank, c.currency).bank, String(c.acct == null ? '' : c.acct).trim(), mapping.cashDefaults(c.bank, c.currency).currency]);
      if (c.balance == null || String(c.balance).trim() === '' || !isFinite(Number(c.balance)) || !c.date) return;
      const old = cashOpening.get(k);
      if (!old || String(c.date) < String(old.date)) cashOpening.set(k, c);
    });
    if (normalized.conflicts.length) tbNotes.push(...normalized.conflicts.map(c => c.msg || c.message || '现金科目三字段映射冲突，相关期初未计入'));
    if (normalized.warnings.length) tbNotes.push(...new Set(normalized.warnings.map(w => w.msg || w.message || 'Cash缺Bank/Currency，已默认TBD/USD')));
    const fxIdx = new Map();
    Object.entries(master.fx || {}).forEach(([k, rates]) => fxIdx.set(k, rates));
    // 原币余额 → USD：优先用期初当月 FX 表汇率；无当月则用该币种最早可用月份；USD 直接计
    const rateFor = (ccy, date) => {
      if (ccy === 'USD') return 1;
      const month = (date || '').slice(0, 7);
      const r1 = fxIdx.get(`${month}|${ccy}`);
      if (r1 && r1.length) return r1[0];
      const earlier = [...fxIdx.entries()]
        .filter(([k, v]) => k.endsWith('|' + ccy) && v.length)
        .sort((x, y) => x[0].localeCompare(y[0]));
      if (earlier.length) return earlier[0][1][0];
      return null;
    };
    const approx = [];
    for (const [, c] of cashOpening) {
      const ba = normalized.byKey.get(mapping.cashKey(c.entity, c.bank, c.currency));
      if (!ba) { tbNotes.push(`期初现金科目映射缺失或冲突，未计入：${c.entity}/${c.bank || 'TBD'}/${c.acct || '无来源账号'}/${c.currency || 'USD'}`); continue; }
      const opening = E.toCents(c.balance);
      const o = get(ba.entity, ba.cash_code == null ? ba.code : ba.cash_code);
      if (opening === 0) continue;
      const rate = rateFor(mapping.cashDefaults(c.bank, c.currency).currency, c.date);
      if (rate == null || !isFinite(Number(rate)) || Number(rate) === 0) { approx.push(`${c.acct || '无来源账号'}/${c.currency || 'USD'}`); continue; }
      o.opening += Math.round(opening / rate);
    }
    if (approx.length) tbNotes.push(`期初原币无汇率可折算（按 0 计）：${approx.join('、')}`);
    const rowsOut = [...tb.values()].map(o => ({
      entity: o.entity, code: o.code,
      opening: E.centsToNum(o.opening), dr: E.centsToNum(o.dr), cr: E.centsToNum(o.cr),
      closing: E.centsToNum(o.opening + o.dr - o.cr),
    })).sort((a, b) => (a.entity + a.code).localeCompare(b.entity + b.code));
    rowsOut._notes = tbNotes;
    return rowsOut;
  }

  /** Full reporting-currency trial balance from an explicit signed opening TB. */
  function fullTrialBalance(entity, from, through, opening, vouchers) {
    if (!entity || !E.validDate(from) || !E.validDate(through) || from > through) throw new Error('请选择主体及有效的报表期间');
    if (!Array.isArray(opening) || !opening.length) throw new Error('请提供全科目期初 TB');
    const byCode = new Map(), entries = [];
    const sum = (a,b) => { const c=a+b;if(!Number.isSafeInteger(c))throw new Error('TB 金额超出安全分值');return c; };
    const codeOf = x => String(x??'').trim();
    const init = (code,name='') => ({code,name,opening:0,debit:0,credit:0,reference:null,source:''});
    for (const a of opening) {
      const code=codeOf(a.code);
      if(!code||byCode.has(code)||!Number.isSafeInteger(a.cents)||!(a.reference==null||Number.isSafeInteger(a.reference)))throw new Error('期初 TB 缺少有效科目／余额，或科目重复：'+code);
      byCode.set(code,{...init(code,a.name),opening:a.cents,reference:a.reference??null,source:a.source||''});
    }
    if ([...byCode.values()].reduce((n,a)=>sum(n,a.opening),0)!==0) throw new Error('期初 TB 借贷不平，请核对全科目期初');
    for (const v of vouchers) {
      if(v.entity!==entity||v.date<from||v.date>through)continue;
      if(!E.validDate(v.date)||!Array.isArray(v.lines)||!v.lines.length)throw new Error('期间内存在无效凭证');
      let net=0;
      for (const l of v.lines) {
        const code=codeOf(l.code), side=l.dr_cr;
        if(!code||!['D','C'].includes(side)||!Number.isSafeInteger(l.usd_cents)||l.usd_cents<0)throw new Error('凭证包含无效科目或金额：'+(v.no||v.id||''));
        const a=byCode.get(code)||init(code,l.account);byCode.set(code,a);
        const f=side==='D'?'debit':'credit';a[f]=sum(a[f],l.usd_cents);
        net=sum(net,side==='D'?l.usd_cents:-l.usd_cents);
        entries.push({voucher:v.no||v.key||String(v.id??''),date:v.date,code,side,cents:l.usd_cents,
          ...(v.report_id?{recordId:v.report_id,type:v.report_type,source:l.report_source||v.report_source||''}:{})});
      }
      if(net!==0)throw new Error('凭证 USD 不平：'+(v.no||v.id||''));
    }
    const rows=[...byCode.values()].map(a=>({...a,closing:sum(sum(a.opening,a.debit),-a.credit)})).sort((a,b)=>a.code.localeCompare(b.code));
    return {entity,from,through,rows,entries};
  }

  function storedTBOpening(stored, openingDate, through) {
    if (stored?.status !== 'verified' || !Array.isArray(stored.rows) || !stored.rows.length) return null;
    if (stored.date === openingDate)
      return stored.rows.map(row => ({ ...row, reference: through === stored.reference_date ? row.reference : null }));
    if (stored.archive_mode !== 'source_final' || stored.archive_period?.end !== openingDate ||
        stored.reference_date !== openingDate || !stored.rows.every(row => Number.isSafeInteger(row.reference))) return null;
    // The independent closing balance was matched by account when the final journals were archived.
    return stored.rows.map(row => ({
      code: row.code, name: row.name, cents: row.reference, reference: null,
      source: [row.original_file, row.original_sheet, row.original_row ? '第 '+row.original_row+' 行' : '',
        openingDate+' 定稿期末'].filter(Boolean).join(' · '),
    }));
  }

  function fullTrialBalanceWorkbook(tb, X=global.XLSX) {
    const w=X.utils.book_new(), cash=x=>x==null?null:x/100, f=(formula,v)=>({t:v==null?'s':'n',f:formula,v:v==null?'':v/100,z:'#,##0.00;[Red](#,##0.00)'});
    const provenance=tb.entries.some(l=>l.recordId);
    const entries=[['凭证','日期','科目','借USD','贷USD',...(provenance?['记录标识','凭证类型','来源定位']:[])],
      ...tb.entries.map(l=>[l.voucher,l.date,l.code,l.side==='D'?cash(l.cents):0,l.side==='C'?cash(l.cents):0,
        ...(provenance?[l.recordId,l.type,l.source]:[])])];
    const data=[['主体',tb.entity,'起日',tb.from,'止日',tb.through],['科目','名称','期初USD','借USD','贷USD','期末USD','同期独立参考USD','差异USD','期初来源'],...tb.rows.map((a,i)=>{
      const r=i+3;
      const active='$A'+r+'=""', code='"="&SUBSTITUTE(SUBSTITUTE(SUBSTITUTE($A'+r+',"~","~~"),"*","~*"),"?","~?")';
      const sum=c=>f('IF('+active+',"",ROUND(SUMIF(\'JE 明细\'!$C:$C,'+code+',\'JE 明细\'!$'+c+':$'+c+'),2))',c==='D'?a.debit:a.credit);
      return [a.code,a.name,cash(a.opening),sum('D'),sum('E'),f('IF('+active+',"",ROUND(C'+r+'+D'+r+'-E'+r+',2))',a.closing),
        cash(a.reference),f('IF(OR('+active+',NOT(ISNUMBER(G'+r+'))),"",ROUND(F'+r+'-G'+r+',2))',a.reference==null?null:a.closing-a.reference),a.source];
    })];
    const last=2+tb.rows.length;
    data.push(['总计','',...['C','D','E','F'].map((c,i)=>f('ROUND(SUM('+c+'3:'+c+last+'),2)',tb.rows.reduce((s,a)=>s+a[['opening','debit','credit','closing'][i]],0)))]);
    X.utils.book_append_sheet(w,X.utils.aoa_to_sheet(data),'全科目 TB');
    X.utils.book_append_sheet(w,X.utils.aoa_to_sheet(entries),'JE 明细',true);
    w.Sheets['全科目 TB']._excelOptions={headerRow:2,tab:'processed'};
    w.Sheets['JE 明细']._excelOptions={headerRow:1,tab:'raw'};
    w.Workbook={Sheets:[{Hidden:0},{Hidden:1}]};
    return w;
  }
  function exportFullTB(tb,X=global.XLSX) {
    const w=fullTrialBalanceWorkbook(tb,X), style=global.JEExcelStyle;
    if(!style)throw new Error('Excel 公共样式组件未加载');
    return new Blob([style.write(w,{XLSX:X,kind:'report',recalculate:true})],{type:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'});
  }

  function readOpeningTB(bytes, entity, date, through, X=global.XLSX, options={}) {
    const w=X.read(bytes,{type:'array',raw:true,cellDates:true,...(options.csv?{codepage:65001}:{})});
    const sheet=w.Sheets['期初 TB']||w.Sheets[w.SheetNames[0]], day=v=>v instanceof Date?v.toISOString().slice(0,10):String(v??'').trim();
    const a=X.utils.sheet_to_json(sheet,{header:1,defval:null,blankrows:false});
    const header=(a.shift()||[]).map(v=>String(v??'').trim());
    const col=key=>header.indexOf(key), required=['Entity','Opening_Date','Account_Code','Account_Name','Opening_USD'];
    if(required.some(k=>col(k)<0))throw new Error('期初 TB 表头须为 '+required.join('、'));
    const get=(r,k)=>col(k)<0?null:r[col(k)];
    const money=x=>{
      if(!/^[+-]?\d+(?:\.\d{1,2})?$/.test(String(x??'').trim())||!Number.isSafeInteger(E.toCents(x)))throw new Error('期初／参考 USD 须为有效分值');
      return E.toCents(x);
    };
    const inputs=a.filter(r=>r.some(x=>x!=null&&String(x).trim()));
    const shared=w.SheetNames.includes('期初 TB')&&new Set(inputs.map(r=>String(get(r,'Entity')??'').trim())).size>1;
    return (shared?inputs.filter(r=>String(get(r,'Entity')??'').trim()===entity):inputs).map((r,i)=>{
      if(String(get(r,'Entity')??'').trim()!==entity||day(get(r,'Opening_Date'))!==date)throw new Error('期初 TB 第 '+(i+2)+' 行主体或截止日与选项不一致');
      const raw=get(r,'Reference_USD');
      if(raw!=null&&raw!==''&&day(get(r,'Reference_Date'))!==through)throw new Error('对照 TB 日期须等于本次期末日期');
      return {code:String(get(r,'Account_Code')??'').trim(),name:String(get(r,'Account_Name')??''),cents:money(get(r,'Opening_USD')),
        reference:raw==null||raw===''?null:money(raw),source:String(get(r,'Opening_Source')??'')};
    });
  }

  /** 所有模板与静态报表共用真实OOXML样式写入；表头/字段/字符串语义不变。 */
  function exportWorkbook(sheets, options) {
    options = options || {};
    const X = options.XLSX || global.XLSX, style = global.JEExcelStyle || (typeof module !== 'undefined' && module.exports ? require('./excel_style.js') : null);
    if (!X || !style) throw new Error('Excel导出缺少XLSX / JEExcelStyle公共样式模块');
    const wb = X.utils.book_new();
    const emptyHeaders = {
      'JE': ['Entity', 'Period', 'Value Date', 'Code', 'Account', 'Currency', 'FX rate', 'Debit SUM', 'Credit SUM', 'Converted Debit SUM', 'Converted Credit SUM', 'Amount', 'Description', 'Project'],
      'Acct Mapping': ['Entity', 'bank', 'Currency', 'Account number', 'Account Name', 'Nature'],
      '科目表': ['主体', '科目码', '科目名'], '现金科目映射': ['主体', '银行', '币种', '现金科目', '科目名', 'Nature'],
      '投资参考': ['名称', '主体', '交易代码'],
    };
    for (const sheet of sheets) {
      const rows = sheet.rows || [], name = String(sheet.name).slice(0, 31);
      const spec = global.JESettings && Object.values(global.JESettings.SHEET_SPECS).find(s => s.name === name);
      const headers = sheet.headers || (!rows.length ? spec && spec.cols || emptyHeaders[name] : null);
      const isAOA = rows.length && Array.isArray(rows[0]);
      const ws = isAOA ? X.utils.aoa_to_sheet(rows) : X.utils.json_to_sheet(rows, headers ? { header: headers } : {});
      ws._excelOptions = { headerRow: 1, profile: sheet.profile, ...sheet.layout };
      X.utils.book_append_sheet(wb, ws, name);
    }
    const bytes = style.write(wb, { XLSX: X, kind: 'report', at: options.at, plainReport: options.plainReport === true });
    return new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  }

  /* Financial statements from one saved TB.
     Cumulative = signed closing balance at the selected end date.
     Period = signed movement between the selected start and end.
     The balance sheet uses only the cumulative result. */
  const FS_LINES = Object.freeze([
    {id:'investment_cost', section:'asset', role:'detail', sign:1, name:'投资成本', en:'Investment at Cost'},
    {id:'unrealised_asset', section:'asset', role:'detail', sign:1, name:'投资未实现变动', en:'Unrealised Gain/(Loss) on Investments'},
    {id:'investments_fv', section:'asset', role:'total', parts:['investment_cost','unrealised_asset'], name:'投资公允价值', en:'Investments at Fair Value'},
    {id:'cash', section:'asset', role:'detail', sign:1, name:'现金及现金等价物', en:'Cash and Cash Equivalents'},
    {id:'other_assets', section:'asset', role:'detail', sign:1, name:'其他资产', en:'Other Assets'},
    {id:'receivable_affiliates', section:'asset', role:'detail', sign:1, name:'关联方应收', en:'Receivable from Affiliates'},
    {id:'receivable_investors', section:'asset', role:'detail', sign:1, name:'投资人应收', en:'Receivable from Investors'},
    {id:'receivable_investments', section:'asset', role:'detail', sign:1, name:'投资款应收', en:'Receivable for Investments'},
    {id:'accounts_receivable', section:'asset', role:'detail', sign:1, name:'应收账款', en:'Accounts Receivable'},
    {id:'prepayments', section:'asset', role:'detail', sign:1, name:'预付款', en:'Prepayments'},
    {id:'total_assets', section:'asset', role:'total', parts:['investments_fv','cash','other_assets','receivable_affiliates','receivable_investors','receivable_investments','accounts_receivable','prepayments'], name:'资产合计', en:'Total Assets'},
    {id:'accounts_payable', section:'liability', role:'detail', sign:-1, name:'应付及预提', en:'Accounts Payable and Accrued Expenses'},
    {id:'payable_investments', section:'liability', role:'detail', sign:-1, name:'投资应付款', en:'Payable for Investments'},
    {id:'payable_affiliates', section:'liability', role:'detail', sign:-1, name:'关联方应付款', en:'Payable to Affiliates'},
    {id:'payable_investors', section:'liability', role:'detail', sign:-1, name:'投资人应付款', en:'Payable to Investors'},
    {id:'other_liabilities', section:'liability', role:'detail', sign:-1, name:'其他负债', en:'Other Liabilities'},
    {id:'share_capital', section:'equity', role:'detail', sign:-1, name:'股本', en:'Share Capital'},
    {id:'retained_earnings', section:'equity', role:'detail', sign:-1, name:'留存收益', en:'Retained Earnings'},
    {id:'current_earnings', section:'equity', role:'rollup', name:'累计损益', en:'Cumulative result from operations'},
    {id:'total_liabilities_equity', section:'equity', role:'total', parts:['accounts_payable','payable_investments','payable_affiliates','payable_investors','other_liabilities','share_capital','retained_earnings','current_earnings'], name:'负债及权益合计', en:'Total Liabilities & Equity'},
    {id:'balance_difference', section:'check', role:'check', name:'资产负债表轧差', en:'Assets minus liabilities and equity'},
    {id:'portfolio_income', section:'income', role:'detail', sign:-1, name:'组合投资收益', en:'Portfolio Income'},
    {id:'dividend_income', section:'income', role:'detail', sign:-1, name:'股息收入', en:'Portfolio Dividend Income'},
    {id:'bank_interest', section:'income', role:'detail', sign:-1, name:'银行利息收入', en:'Bank Interest'},
    {id:'other_income', section:'income', role:'detail', sign:-1, name:'其他收入', en:'Other Income'},
    {id:'total_income', section:'income', role:'total', parts:['portfolio_income','dividend_income','bank_interest','other_income'], name:'收入合计', en:'Total Income'},
    {id:'management_fee_gross', section:'expense', role:'detail', sign:1, name:'管理费', en:'Management Fee Gross'},
    {id:'management_fee_rebate', section:'expense', role:'detail', sign:1, name:'管理费返还', en:'Management Fee Rebate'},
    {id:'broken_deal', section:'expense', role:'detail', sign:1, name:'失败项目费用', en:'Broken Deal Fees'},
    {id:'investment_expenses', section:'expense', role:'detail', sign:1, name:'投资相关费用', en:'Investment Related Expenses'},
    {id:'professional_fees', section:'expense', role:'detail', sign:1, name:'专业费用', en:'Professional Fees'},
    {id:'directors_fees', section:'expense', role:'detail', sign:1, name:'董事费', en:"Directors' Fees"},
    {id:'insurance', section:'expense', role:'detail', sign:1, name:'保险费', en:'Insurance'},
    {id:'admin_fees', section:'expense', role:'detail', sign:1, name:'会计及行政费', en:'Accounting and Administration Fees'},
    {id:'audit_fees', section:'expense', role:'detail', sign:1, name:'审计费', en:'Audit Fees'},
    {id:'secretarial_fees', section:'expense', role:'detail', sign:1, name:'秘书及行政费', en:'Secretarial and Administration Fees'},
    {id:'custody_fees', section:'expense', role:'detail', sign:1, name:'托管费', en:'Custody Fees'},
    {id:'legal_fees', section:'expense', role:'detail', sign:1, name:'法律费', en:'Legal Fees'},
    {id:'organisation_costs', section:'expense', role:'detail', sign:1, name:'开办费', en:'Organisation Costs'},
    {id:'travel', section:'expense', role:'detail', sign:1, name:'差旅费', en:'Travel and Entertainment'},
    {id:'tax_fees', section:'expense', role:'detail', sign:1, name:'税费', en:'Tax Fees'},
    {id:'bank_charge', section:'expense', role:'detail', sign:1, name:'银行手续费', en:'Bank Charge'},
    {id:'total_expenses', section:'expense', role:'total', parts:['management_fee_gross','management_fee_rebate','broken_deal','investment_expenses','professional_fees','directors_fees','insurance','admin_fees','audit_fees','secretarial_fees','custody_fees','legal_fees','organisation_costs','travel','tax_fees','bank_charge'], name:'费用合计', en:'Total Expenses'},
    {id:'net_operating', section:'expense', role:'total', op:'sub', parts:['total_income','total_expenses'], name:'经营净收益', en:'Net Operating Income / (Deficit)'},
    {id:'realised_investment', section:'gain', role:'detail', sign:-1, name:'已实现投资损益', en:'Net Realised Gain / (Loss) on Investments'},
    {id:'realised_fx', section:'gain', role:'detail', sign:-1, name:'已实现汇兑损益', en:'Net Realised Gain / (Loss) on FX'},
    {id:'unrealised_pnl', section:'gain', role:'detail', sign:-1, name:'未实现投资损益', en:'Net Unrealised Gain / (Loss) on Investments'},
    {id:'unrealised_fx', section:'gain', role:'detail', sign:-1, name:'未实现汇兑损益', en:'Net Unrealised Gain / (Loss) on FX'},
    {id:'total_gains', section:'gain', role:'total', parts:['realised_investment','realised_fx','unrealised_pnl','unrealised_fx'], name:'已实现及未实现损益合计', en:'Net Realized and Unrealized Gain / (Loss)'},
    {id:'net_result', section:'gain', role:'total', parts:['net_operating','total_gains'], name:'经营所致净资产变动', en:'Change in net assets from operations'},
  ]);
  const FS_BY_ID = new Map(FS_LINES.map(line => [line.id, line]));
  const FS_DETAIL = new Set(FS_LINES.filter(line => line.role === 'detail').map(line => line.id));
  const FS_TEMPLATE_ROWS = Object.freeze([
    ['1100001','cash','Cash at bank - USD'], ['1100002','cash','Cash at bank - GBP'], ['1100003','cash','Cash at bank - HKD'],
    ['1100004','cash','Cash held at Sample custodian A - USD'], ['1100005','cash','Cash held at Sample custodian A - GBP'],
    ['1100006','cash','Cash held at Sample custodian A - CNY'], ['1100007','cash','Cash held at Sample custodian A - HKD'],
    ['1100008','cash','Cash held at Sample custodian B'], ['1100009','cash','Cash held at Sample custodian A - JPY'],
    ['1100010','cash','Cash held at Sample custodian A - EUR'], ['1100011','cash','Cash held at Sample custodian C - USD'],
    ['1100012','cash','Cash at bank - JPY'], ['1100013','cash','Cash held at Sample custodian A - SGD'],
    ['1100014','cash','Cash / cash margin'], ['1100015','cash','Cash'], ['1100021','cash','Cash at custodian'],
    ['1100030','cash','Cash held at broker - USD'], ['1100031','cash','Cash held at broker - HKD'], ['1100032','cash','Cash held at broker - GBP'],
    ['1100033','cash','Cash held at broker - CNY'], ['1100034','cash','Cash held at broker - JPY'],
    ['1100035','cash','Cash held at broker - EUR'], ['1100036','cash','Cash held at broker - TWD'],
    ['1100037','cash','Cash held at broker - KRW'],
    ['1211000','investment_cost','Investment - Cost'], ['1211001','other_assets','Other Assets - Cost'],
    ['1211002','investment_cost','Investment pending delivery - Cost'],
    ['1212000','unrealised_asset','Investment - Change in Value'], ['1212001','unrealised_asset','Investment pending delivery - Change in Value'],
    ['1216000','investment_cost','Subsidiary - Cost'], ['1217000','unrealised_asset','Subsidiary - Change in Value'],
    ['1311000','receivable_investments','Amounts Receivable from Investments'],
    ['1312000','receivable_investors','Amounts Receivable from Investors'],
    ['1317000','receivable_affiliates','Amounts receivable from related parties'],
    ['1319999','accounts_receivable','Accounts Receivable'], ['1551000','prepayments','Prepayments'],
    ['2111000','payable_investments','Amounts Payable to Investments'],
    ['2111001','payable_investments','Amounts Payable to Investments - Subsidiary Inv'],
    ['2112000','payable_investors','Amounts Payable to Investors'], ['2113000','other_liabilities','Other Amounts Payable'],
    ['2115000','accounts_payable','Loans Payable'], ['2117000','payable_affiliates','Amounts payable to related parties'],
    ['2118001','payable_affiliates','Loan - Intercompany Payable'], ['2121000','accounts_payable','Accruals'],
    ['2121600','accounts_payable','Accruals - Credit Facility Interest'],
    ['3250100','share_capital','Subscriptions'], ['3250300','share_capital','Capital Distributions'],
    ['3399999','retained_earnings','Reserves'],
    ['4100002','bank_interest','Bank Interest Income'], ['4100005','other_income','Other Income'],
    ['4100006','dividend_income','Dividend Income'], ['4100010','portfolio_income','Investment Income'],
    ['5100001','management_fee_gross','Management Fees'], ['5100002','legal_fees','Legal Fees'],
    ['5100003','audit_fees','Audit Fees'], ['5100004','custody_fees','Custody Fees'],
    ['5100006','tax_fees','Tax Fees'], ['5100008','directors_fees','Directors Fees'],
    ['5100010','professional_fees','Professional Fees'], ['5100011','secretarial_fees','Secretarial and Administration Fees'],
    ['5100026','bank_charge','Bank Charges'], ['5100042','organisation_costs','Organisational Fees'],
    ['5100053','tax_fees','Withholding Tax'], ['5100055','investment_expenses','Investment Related Expenses'],
    ['5100057','admin_fees','Administration Fees'],
    ['6100001','realised_investment','Realised Investment Gains'], ['6100003','realised_fx','Realised FX Gain'],
    ['6100004','realised_fx','Realised FX Loss'], ['6200001','unrealised_pnl','Unrealised Investment Gain'],
    ['6200003','unrealised_fx','Unrealised FX Gain'], ['6200004','unrealised_fx','Unrealised FX Losses'],
  ]);
  const FS_TEMPLATE = new Map(FS_TEMPLATE_ROWS.map(([code, line]) => [code, line]));
  const FS_TEMPLATE_NAME = new Map(FS_TEMPLATE_ROWS.map(([code, , name]) => [code, name]));

  function fsCsvCell(value) {
    const text = value == null ? '' : String(value);
    return /[",\r\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
  }
  function fsParseCsv(text) {
    const source = String(text || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const rows = [];
    let row = [], cell = '', quoted = false;
    for (let i = 0; i < source.length; i++) {
      const ch = source[i];
      if (quoted) {
        if (ch === '"') {
          if (source[i + 1] === '"') { cell += '"'; i++; }
          else quoted = false;
        } else cell += ch;
      } else if (ch === '"') quoted = true;
      else if (ch === ',') { row.push(cell); cell = ''; }
      else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
      else cell += ch;
    }
    if (cell.length || row.length) { row.push(cell); rows.push(row); }
    return rows.filter(item => item.some(value => String(value).trim()));
  }
  function fsCode(value) {
    if (typeof value === 'number') {
      if (!Number.isSafeInteger(value)) throw new Error('科目码必须是文本或整数：' + value);
      return String(value);
    }
    return String(value ?? '').trim();
  }
  function fsRowsFromAoa(aoa) {
    const header = (aoa[0] || []).map(value => String(value ?? '').trim());
    const at = (...names) => names.reduce((found, name) => found >= 0 ? found : header.indexOf(name), -1);
    const codeCol = at('Account_Code', '科目码'), lineCol = at('Line_Code', '报表行'), nameCol = at('Account_Name', '科目名');
    if (codeCol < 0 || lineCol < 0) throw new Error('映射表头须包含 Account_Code 和 Line_Code');
    const out = [], seen = new Set();
    for (const [index, raw] of aoa.slice(1).entries()) {
      if (!raw || !raw.some(value => String(value ?? '').trim())) continue;
      const code = fsCode(raw[codeCol]);
      if (!code) throw new Error('映射第 ' + (index + 2) + ' 行缺少科目码');
      if (seen.has(code)) throw new Error('同一科目有多行映射：' + code);
      seen.add(code);
      const line = String(raw[lineCol] ?? '').trim();
      if (line && !FS_DETAIL.has(line)) throw new Error('未知报表行：' + line + '（科目 ' + code + '）。合计行不能作为映射目标。');
      out.push({code, line, name:nameCol >= 0 ? String(raw[nameCol] ?? '').trim() : ''});
    }
    if (!out.length) throw new Error('映射文件没有科目行');
    return out;
  }
  function statementMapTemplate() {
    const lines = ['Account_Code,Account_Name,Line_Code,Note'];
    for (const [code, line, name] of FS_TEMPLATE_ROWS) {
      lines.push([code, name, line, FS_BY_ID.get(line).en].map(fsCsvCell).join(','));
    }
    return lines.join('\r\n') + '\r\n';
  }
  function readStatementMap(bytes, options = {}) {
    const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (buf.length >= 2 && buf[0] === 0x50 && buf[1] === 0x4B) {
      const X = options.XLSX || global.XLSX;
      if (!X) throw new Error('读取映射工作簿需要 XLSX');
      const book = X.read(buf, {type:'array', raw:true});
      const sheet = book.Sheets['映射'] || book.Sheets[book.SheetNames[0]];
      return fsRowsFromAoa(X.utils.sheet_to_json(sheet, {header:1, defval:'', raw:true, blankrows:false}));
    }
    return fsRowsFromAoa(fsParseCsv(new TextDecoder('utf-8').decode(buf)));
  }
  function fsResolveMap(uploaded) {
    const map = new Map(FS_TEMPLATE), origin = new Map([...FS_TEMPLATE.keys()].map(code => [code, '通用科目模板']));
    const rows = uploaded || [];
    const seen = new Set();
    for (const row of rows) {
      const code = fsCode(row.code);
      if (!code) throw new Error('映射缺少科目码');
      if (seen.has(code)) throw new Error('同一科目有多行映射：' + code);
      seen.add(code);
      const line = String(row.line ?? '').trim();
      if (line && !FS_DETAIL.has(line)) throw new Error('未知报表行：' + line + '（科目 ' + code + '）。合计行不能作为映射目标。');
      if (line) { map.set(code, line); origin.set(code, '上传映射'); }
      else { map.delete(code); origin.set(code, '上传明确不映射'); }
    }
    return {map, origin};
  }
  function fsAccumulate(seed) {
    const bucket = {...seed}, pending = FS_LINES.filter(line => line.role !== 'detail');
    for (let guard = 0; pending.length && guard < 12; guard++) {
      for (let i = pending.length - 1; i >= 0; i--) {
        const line = pending[i];
        if (line.id === 'current_earnings') {
          if (bucket.net_result == null) continue;
          bucket.current_earnings = bucket.net_result;
        } else if (line.id === 'balance_difference') {
          if (bucket.total_assets == null || bucket.total_liabilities_equity == null) continue;
          bucket.balance_difference = bucket.total_assets - bucket.total_liabilities_equity;
        } else {
          if (line.parts.some(id => bucket[id] == null)) continue;
          const values = line.parts.map(id => bucket[id]);
          bucket[line.id] = line.op === 'sub' ? values[0] - values[1] : values.reduce((sum, value) => sum + value, 0);
        }
        pending.splice(i, 1);
      }
    }
    if (pending.length) throw new Error('报表行未能汇总：' + pending.map(line => line.id).join('、'));
    return bucket;
  }
  function buildFinancialStatements(tb, uploaded) {
    if (!tb || !Array.isArray(tb.rows)) throw new Error('财务报表需要同一份全科目 TB');
    const {map, origin} = fsResolveMap(uploaded);
    const grouped = new Map(FS_LINES.filter(line => line.role === 'detail').map(line => [line.id, []]));
    const accounts = tb.rows.map(account => {
      const line = map.get(account.code) || '';
      const spec = line ? FS_BY_ID.get(line) : null;
      const nonzero = account.opening !== 0 || account.debit !== 0 || account.credit !== 0 || account.closing !== 0;
      const item = {...account, line, sign:spec ? spec.sign : null, mapSource:origin.get(account.code) || '无映射',
        openingSource:account.source || '', nonzero,
        cumulative:spec ? spec.sign * account.closing : null,
        period:spec ? spec.sign * (account.debit - account.credit) : null};
      if (spec) grouped.get(line).push(item);
      return item;
    });
    const amountSeed = {}, periodSeed = {}, counts = {};
    for (const line of FS_LINES) if (line.role === 'detail') {
      const items = grouped.get(line.id);
      amountSeed[line.id] = items.reduce((sum, item) => sum + item.cumulative, 0);
      periodSeed[line.id] = items.reduce((sum, item) => sum + item.period, 0);
      counts[line.id] = items.length;
    }
    const amount = fsAccumulate(amountSeed), period = fsAccumulate(periodSeed);
    const pnlLines = new Set(FS_LINES.filter(line => line.role === 'detail' && ['income','expense','gain'].includes(line.section)).map(line => line.id));
    const pnlAccounts = accounts.filter(account => pnlLines.has(account.line));
    const blockers = accounts.filter(account => account.nonzero && !account.line);
    const unmappedZero = accounts.filter(account => !account.line && !account.nonzero);
    const tbClosing = tb.rows.reduce((sum, account) => sum + account.closing, 0);
    const reasons = [];
    if (blockers.length) reasons.push('未映射非零科目：' + blockers.map(account => account.code + (account.name ? ' ' + account.name : '')).join('、'));
    if (tbClosing !== 0) reasons.push('TB 期末合计不为 0');
    if (!blockers.length && tbClosing === 0 && amount.balance_difference !== 0) reasons.push('资产负债表轧差不为 0');
    const basis = {
      cumulative:'累计余额＝截至 ' + tb.through + ' 的 TB 期末；收入和收益以贷方为正，费用以借方为正。资产负债表只取这一列。',
      period:'本期发生＝' + tb.from + ' 至 ' + tb.through + ' 的借贷差额，使用同一符号，不计入资产负债表。',
      pnlOpening:!pnlAccounts.length ? '没有已映射的损益科目。'
        : pnlAccounts.every(account => account.opening === 0) ? '已映射损益科目的期初均为 0，累计余额等于这些科目自期初起的发生额。'
        : '已映射损益科目存在期初余额，累计余额包含期初，不等于本期发生。',
    };
    return {
      entity:tb.entity, from:tb.from, through:tb.through, asOf:tb.through, accounts, blockers, unmappedZero,
      blocked:reasons.length > 0, reasons, basis, balanceCents:amount.balance_difference, tbClosingCents:tbClosing,
      mapping:{
        template:accounts.filter(account => account.mapSource === '通用科目模板').length,
        uploaded:accounts.filter(account => account.mapSource === '上传映射').length,
        explicitUnmapped:accounts.filter(account => account.mapSource === '上传明确不映射').length,
        unmapped:accounts.filter(account => !account.line).length,
      },
      rows:FS_LINES.map(line => ({
        id:line.id, section:line.section, role:line.role, name:line.name, en:line.en,
        cumulative:amount[line.id],
        period:['income','expense','gain'].includes(line.section) ? period[line.id] : null,
        accounts:line.role === 'detail' ? counts[line.id] || 0 : null,
      })),
    };
  }
  function exportFinancialStatements(statement, X = global.XLSX) {
    if (!statement?.rows || !statement.accounts) throw new Error('没有可导出的财务报表');
    const style = global.JEExcelStyle;
    if (!X || !style) throw new Error('Excel导出缺少XLSX / JEExcelStyle公共样式模块');
    const money = '#,##0.00;[Red](#,##0.00)';
    const num = cents => ({t:'n', v:cents / 100, z:money});
    const formula = (f, cents) => ({t:'n', f, v:cents / 100, z:money});
    const accounts = statement.accounts, last = accounts.length + 1;
    const tb = [['科目','名称','期初USD','借USD','贷USD','期末USD','报表行','符号','累计USD','本期USD','映射来源','期初来源']];
    accounts.forEach((account, index) => {
      const row = index + 2;
      tb.push([account.code, account.name || '', num(account.opening), num(account.debit), num(account.credit),
        formula('ROUND(C' + row + '+D' + row + '-E' + row + ',2)', account.closing), account.line, account.sign == null ? '' : account.sign,
        account.line ? formula('ROUND(F' + row + '*H' + row + ',2)', account.cumulative) : '',
        account.line ? formula('ROUND((D' + row + '-E' + row + ')*H' + row + ',2)', account.period) : '',
        account.mapSource, account.openingSource]);
    });
    const sums = ['opening','debit','credit','closing'].map(key => accounts.reduce((sum, account) => sum + account[key], 0));
    tb.push(['合计','', ...['C','D','E','F'].map((column, index) => formula('ROUND(SUM(' + column + '2:' + column + last + '),2)', sums[index])), '', '', '', '', '', '']);
    const range = '$G$2:$G$' + last, presented = '$I$2:$I$' + last, movement = '$J$2:$J$' + last;
    const book = X.utils.book_new();
    function add(name, aoa, headerRow) {
      const sheet = X.utils.aoa_to_sheet(aoa);
      sheet._excelOptions = {headerRow, autoFilter:name === 'TB' || name === '未映射', tab:name === 'TB' ? 'raw' : 'processed'};
      X.utils.book_append_sheet(book, sheet, name);
      return sheet;
    }
    function place(lines) {
      const aoa = [], at = new Map();
      lines.forEach(line => {
        at.set(line.id, aoa.length);
        const row = statement.rows.find(item => item.id === line.id);
        const note = line.id === 'current_earnings' ? '等于损益表累计净额，不引用本期发生'
          : line.id === 'balance_difference' ? '不为 0 表示未轧平，不使用轧差插件'
          : line.en || '';
        aoa.push([line.id, line.name, null, null, note]);
      });
      return {aoa, at};
    }
    const bsLines = FS_LINES.filter(line => ['asset','liability','equity','check'].includes(line.section));
    const plLines = FS_LINES.filter(line => ['income','expense','gain'].includes(line.section));
    const bs = place(bsLines), pl = place(plLines);
    const bsHeader = 6, plHeader = 6;
    function fill(target, headerRow, column) {
      const amountOf = id => statement.rows.find(row => row.id === id)[column === 'C' ? 'cumulative' : 'period'];
      target.aoa.forEach((cells, index) => {
        const line = FS_BY_ID.get(cells[0]), excelRow = headerRow + 1 + index;
        if (line.id === 'current_earnings') {
          cells[2] = formula("'损益表'!C" + (plHeader + 1 + pl.at.get('net_result')), amountOf('net_result'));
          cells[3] = '不取本期发生';
          return;
        }
        if (line.role === 'detail') {
          const source = column === 'C' ? presented : movement;
          const value = amountOf(line.id);
          cells[column === 'C' ? 2 : 3] = formula('ROUND(SUMIF(TB!' + range + ',A' + excelRow + ',TB!' + source + '),2)', value || 0);
          if (column === 'C') cells[3] = line.section === 'asset' || line.section === 'liability' || line.section === 'equity' ? line.en : '';
          return;
        }
        const refs = line.id === 'balance_difference'
          ? [target.at.get('total_assets'), target.at.get('total_liabilities_equity')].map(offset => column + (headerRow + 1 + offset))
          : line.parts.map(id => column + (headerRow + 1 + target.at.get(id)));
        const expression = line.id === 'balance_difference' ? refs[0] + '-' + refs[1] : line.op === 'sub' ? refs[0] + '-' + refs[1] : refs.join('+');
        const value = line.id === 'balance_difference' ? statement.balanceCents : amountOf(line.id);
        cells[column === 'C' ? 2 : 3] = formula('ROUND(' + expression + ',2)', value || 0);
      });
    }
    fill(bs, bsHeader, 'C');
    fill(pl, plHeader, 'C');
    fill(pl, plHeader, 'D');
    const bsAoa = [
      ['资产负债表', statement.entity, '截至', statement.through],
      ['累计余额', statement.basis.cumulative],
      ['本期发生', '本表金额全部取累计余额，不取损益表的本期发生列。'],
      ['损益期初', statement.basis.pnlOpening],
      ['状态', statement.blocked ? '阻断' : '已轧平', statement.reasons.join('；')],
      ['代码','项目','累计余额USD','说明','英文项目'],
      ...bs.aoa,
    ];
    const plAoa = [
      ['损益表', statement.entity, '起日', statement.from, '截至', statement.through],
      ['累计余额', statement.basis.cumulative],
      ['本期发生', statement.basis.period],
      ['损益期初', statement.basis.pnlOpening],
      ['引用', '资产负债表累计损益只引用本表「经营所致净资产变动」的累计余额列。'],
      ['代码','项目','累计余额USD','本期发生USD','英文项目'],
      ...pl.aoa,
    ];
    const unmapped = statement.accounts.filter(account => !account.line);
    const unmappedAoa = [['科目','名称','期初USD','借USD','贷USD','期末USD','映射来源','处理'],
      ...unmapped.map(account => [account.code, account.name || '', num(account.opening), num(account.debit), num(account.credit), num(account.closing), account.mapSource, account.nonzero ? '非零阻断' : '零余额不计入'])];
    if (!unmapped.length) unmappedAoa.push(['', '无未映射科目', '', '', '', '', '', '']);
    unmappedAoa.push(['未映射期末合计', '', '', '', '', formula('ROUND(SUMIF(TB!' + range + ',"",TB!$F$2:$F$' + last + '),2)',
      unmapped.reduce((sum, account) => sum + account.closing, 0)), '', 'TB 符号，不轧进报表']);
    const cover = [
      ['状态', statement.blocked ? '阻断' : '已轧平'],
      ['主体', statement.entity],
      ['起日', statement.from],
      ['截至日', statement.through],
      ['累计余额', statement.basis.cumulative],
      ['本期发生', statement.basis.period],
      ['损益期初', statement.basis.pnlOpening],
      ['阻断原因', statement.reasons.join('；') || '无'],
      ['日期', '截至日取本次所选止日；期初及期间范围见上方。'],
      ['取整', '金额保留分，不把报表行四舍五入到元，也不使用 1 元轧差。'],
      ['映射', '通用模板 ' + statement.mapping.template + '，上传 ' + statement.mapping.uploaded + '，未映射 ' + statement.mapping.unmapped],
    ];
    add('口径', cover, 1);
    add('资产负债表', bsAoa, bsHeader);
    add('损益表', plAoa, plHeader);
    add('TB', tb, 1);
    add('未映射', unmappedAoa, 1);
    return new Blob([style.write(book, {XLSX:X, kind:'report', recalculate:true})], {type:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'});
  }

  global.JEReports = { jeExportRows, peJEExportRows, cashBalances, accountActivity, trialBalance, fullTrialBalance, storedTBOpening, fullTrialBalanceWorkbook, exportFullTB, readOpeningTB, exportWorkbook, buildFinancialStatements, exportFinancialStatements, readStatementMap, statementMapTemplate };
  if (typeof module !== 'undefined' && module.exports) module.exports = global.JEReports;
})(typeof window !== 'undefined' ? window : globalThis);


/* 主体账套 v4：所有变更先作用于候选 dump；不访问存储或默认规则全局变量。 */
(function (global) {
  'use strict';
  const QUALITY = ['quality_rules', 'quality_runs', 'quality_issues'];
  const STORES = ['meta', 'flows', 'checkpoints', 'rules', 'coa', 'bank_accounts', 'fx', 'investments', 'vouchers', 'batches', 'sources', 'books', 'batch_books', ...QUALITY];
  const SCOPED = ['flows', 'checkpoints', 'rules', 'coa', 'bank_accounts', 'fx', 'investments', 'vouchers', ...QUALITY];
  const PURPOSES = ['flows', 'settings', 'generation_rules', 'quality_rules', 'mixed'];
  const QUALITY_REFS = [['flow_id', 'flows'], ['voucher_id', 'vouchers'], ['checkpoint_id', 'checkpoints'], ['coa_id', 'coa'], ['bank_account_id', 'bank_accounts'], ['fx_id', 'fx'], ['investment_id', 'investments'], ['quality_rule_id', 'quality_rules']];
  const OWNED = ['flows', 'checkpoints', 'coa', 'bank_accounts', 'vouchers'];
  const GLOBAL = ['rules', 'fx', 'investments'];
  const plain = v => v !== null && Object.prototype.toString.call(v) === '[object Object]';
  const validId = id => typeof id === 'string' ? !!id.trim() : Number.isSafeInteger(id) && id > 0;
  const key = id => String(id);
  function jsonCheck(v, seen = new Set()) {
    if (v === null || ['string', 'boolean'].includes(typeof v) || (typeof v === 'number' && Number.isFinite(v))) return;
    if ((!plain(v) && !Array.isArray(v)) || seen.has(v)) throw new Error('账套包含无效 JSON / NaN / Infinity');
    seen.add(v); Object.keys(v).filter(k => Array.isArray(v) || v[k] !== undefined).forEach(k => jsonCheck(v[k], seen)); seen.delete(v);
  }
  function clone(v) { jsonCheck(v); return JSON.parse(JSON.stringify(v)); }
  const LARGE_RO_STORES = new Set(['quality_issues', 'quality_runs', 'sources']);
  const RO_OK = globalThis._jeVerifiedRo || (globalThis._jeVerifiedRo = new WeakSet());
  function shape(input, { readOnly = false } = {}) {
    if (!plain(input) || !plain(input.stores)) throw new Error('备份文件格式无效：缺少 stores');
    if (input._ver != null && ![1, 2, 3, 4].includes(input._ver)) throw new Error('不支持的备份版本：' + input._ver);
    if (input._app != null && !['je-engine', 'je-engine-db'].includes(input._app)) throw new Error('备份不属于 je-engine');
    Object.keys(input.stores).forEach(s => { if (!STORES.includes(s)) throw new Error('未知数据表：' + s); });
    const dump = { stores: {} };
    Object.keys(input).forEach(k => { if (k !== 'stores') dump[k] = readOnly ? input[k] : clone(input[k]); });
    STORES.forEach(s => {
      const rawRows = input.stores[s];
      if (rawRows === undefined) { dump.stores[s] = []; return; }
      if (!Array.isArray(rawRows)) throw new Error('stores.' + s + ' 必须是数组');
      const seen = new Set(), isLargeRo = LARGE_RO_STORES.has(s);
      rawRows.forEach(row => {
        if (!plain(row)) throw new Error('stores.' + s + ' 必须是记录对象');
        if (!readOnly && isLargeRo && !RO_OK.has(row)) { jsonCheck(row); RO_OK.add(row); }
        if (row.id != null) {
          if (!validId(row.id)) throw new Error(s + ' 的 ID 无效');
          if (seen.has(key(row.id))) throw new Error(s + ' 含重复 ID：' + row.id);
          seen.add(key(row.id));
        }
      });
      dump.stores[s] = readOnly ? rawRows : (isLargeRo ? rawRows.slice() : clone(rawRows));
    });
    return dump;
  }
  function allocateId(dump, store) {
    if (store && !STORES.includes(store)) throw new Error('未知数据表：' + store);
    const rows = Object.values(dump.stores).flat(), used = new Set(rows.filter(r => r.id != null).map(r => key(r.id)));
    let id = rows.reduce((n, r) => typeof r.id === 'number' ? Math.max(n, r.id) : n, 0) + 1;
    while (used.has(key(id))) id++;
    if (!Number.isSafeInteger(id)) throw new Error('自动 ID 已超出安全范围');
    return id;
  }
  function put(dump, store, row) {
    if (!STORES.includes(store) || !Array.isArray(dump.stores[store])) throw new Error('未知数据表：' + store);
    if (!plain(row)) throw new Error('必须是记录对象');
    const next = clone(row);
    if (next.id == null) next.id = allocateId(dump, store);
    if (!validId(next.id)) throw new Error('ID 无效');
    const index = dump.stores[store].findIndex(r => key(r.id) === key(next.id));
    if (index < 0) dump.stores[store].push(next); else dump.stores[store][index] = next;
    return next.id;
  }
  // A batch of new rows shares the same ID scan as one individual insertion.
  function appendNew(dump, entries) {
    if (!entries.length) return [];
    const used = new Set();
    let max = 0;
    for (const rows of Object.values(dump.stores)) for (const row of rows) {
      if (row.id != null) used.add(key(row.id));
      if (typeof row.id === 'number') max = Math.max(max,row.id);
    }
    const pending = entries.map(([name,value]) => {
      if (!STORES.includes(name) || !Array.isArray(dump.stores[name]) || !plain(value) || value.id != null) throw new Error('批量新增只接收无 ID 的有效新记录');
      do { max++; if (!Number.isSafeInteger(max)) throw new Error('自动 ID 已超出安全范围'); } while (used.has(key(max)));
      return [name,{...clone(value),id:max}];
    });
    for (const [name,row] of pending) dump.stores[name].push(row);
    return pending.map(([,row])=>row);
  }
  function replaceExisting(dump,name,rows) {
    if (!STORES.includes(name) || !Array.isArray(dump.stores[name])) throw new Error('未知数据表：'+name);
    if (!rows.length) return;
    const target = dump.stores[name], idx = new Map(target.map((row,i)=>[key(row.id),i]));
    const changes = rows.map(row=>{
      if (!plain(row)||!validId(row.id)||!idx.has(key(row.id))) throw new Error('批量更新必须是已有记录');
      return [idx.get(key(row.id)),clone(row)];
    });
    for (const [i,row] of changes) target[i]=row;
  }
  function del(dump, store, id) {
    if (!STORES.includes(store)) throw new Error('未知数据表：' + store);
    if (['flows', 'vouchers', 'checkpoints', 'quality_rules'].includes(store)) {
      const row = dump.stores[store].find(r => key(r.id) === key(id));
      if (row && row.book_id) archiveQualityRefs(dump, row.book_id, { [store]: [id] }, store + '_deleted');
    }
    dump.stores[store] = dump.stores[store].filter(r => key(r.id) !== key(id));
  }
  function delMany(dump, store, ids) {
    if (!STORES.includes(store)) throw new Error('未知数据表：' + store);
    if (!Array.isArray(ids) || !ids.length) return;
    const drop = new Set(ids.map(key));
    if (['flows', 'vouchers', 'checkpoints', 'quality_rules'].includes(store)) {
      const byBook = new Map();
      for (const row of dump.stores[store]) {
        if (drop.has(key(row.id)) && row.book_id) {
          if (!byBook.has(row.book_id)) byBook.set(row.book_id, []);
          byBook.get(row.book_id).push(row.id);
        }
      }
      for (const [bookId, bookIds] of byBook) archiveQualityRefs(dump, bookId, { [store]: bookIds }, store + '_deleted');
    }
    dump.stores[store] = dump.stores[store].filter(r => !drop.has(key(r.id)));
  }
  function bookId(dump, name) {
    // 不做大小写折叠或 Unicode 规范化；确定性编码同时用于 JS/Python 迁移。
    const stem = 'book_' + Array.from(name).map(c => c.codePointAt(0).toString(16)).join('_');
    let id = stem, n = 1;
    while (Object.values(dump.stores).some(rows => rows.some(r => key(r.id) === id))) id = stem + '_' + n++;
    return id;
  }
  function ensure(dump, name, defaultRules) {
    if (dump._ver !== 4 || !dump.stores || !Array.isArray(dump.stores.books)) throw new Error('请先迁移为 v4 账套');
    if (typeof name !== 'string' || !name.trim()) throw new Error('主体名称不能为空');
    if (defaultRules !== undefined && !Array.isArray(defaultRules)) throw new Error('defaultRules 必须是显式规则数组');
    const existing = dump.stores.books.find(b => b.name === name);
    if (existing) return existing;
    const book = { id: bookId(dump, name), name, created_at: dump._at || new Date().toISOString() };
    dump.stores.books.push(book);
    (defaultRules || []).forEach(rule => {
      const copy = clone(rule), origin = copy.id;
      delete copy.id; copy.book_id = book.id;
      if (origin != null) copy.origin_id = origin;
      copy.inherited_from = 'default-rules'; put(dump, 'rules', copy);
    });
    return book;
  }
  function issue(store, row, code, message, extra) {
    return Object.assign({ store, id: row.id, book_id: row.book_id == null ? null : row.book_id, code, severity: 'error', message }, extra || {});
  }
  function flowIndexFor(allFlows) {
    const byId = new Map(), byRow = new Map();
    for (let i = 0; i < allFlows.length; i++) {
      const f = allFlows[i], kId = key(f.id);
      if (!byId.has(kId)) byId.set(kId, [f]); else byId.get(kId).push(f);
      if (f.row != null) {
        const kRow = key(f.row);
        if (!byRow.has(kRow)) byRow.set(kRow, [f]); else byRow.get(kRow).push(f);
      }
    }
    return { byId, byRow };
  }
  function voucherFlows(voucher, allFlows, cachedIdx) {
    const stable = Array.isArray(voucher.source_ids) && voucher.source_ids.length;
    const ids = stable ? voucher.source_ids : (voucher.source_rows || []), flows = [], issues = [];
    const idx = cachedIdx || flowIndexFor(allFlows), map = stable ? idx.byId : idx.byRow;
    ids.forEach(id => {
      const matches = map.get(key(id)) || [];
      if (matches.length !== 1 || flows.includes(matches[0])) issues.push(issue('vouchers', voucher, 'ambiguous_voucher_sources', '凭证来源流水缺失、重复或有歧义', { reference: id, candidates: matches.map(f => f.id) }));
      else flows.push(matches[0]);
    });
    return { flows, issues, legacy: !stable };
  }
  function migrate(input) {
    const dump = shape(input), from = input._ver == null ? 1 : input._ver;
    const report = { from_version: from, to_version: 4, issues: [], books_created: 0, inherited: 0 };
    const changedApp = !dump._app;
    dump._app = dump._app || 'je-engine';
    if (from === 4) { validate(dump); return { dump, report, changed: changedApp }; }
    dump._ver = 4;
    if (from === 3) {
      put(dump, 'meta', { id: 'migration_v4', key: 'migration_v4', value: clone(report) });
      validate(dump); return { dump, report, changed: true };
    }
    // 缺失 ID 仅在 v1/v2 中补全；显式业务 ID、金额基线和 JE 快照原样保留。
    STORES.forEach(s => dump.stores[s].forEach(row => { if (row.id == null) row.id = allocateId(dump, s); }));
    const initialCount = dump.stores.books.length;
    OWNED.forEach(s => dump.stores[s].forEach(row => {
      if (typeof row.entity === 'string' && row.entity.trim()) ensure(dump, row.entity);
    }));
    report.books_created = dump.stores.books.length - initialCount;
    const names = new Map(dump.stores.books.map(b => [b.name, b.id]));
    OWNED.forEach(s => dump.stores[s].forEach(row => {
      const expected = names.get(row.entity);
      if (expected && (row.book_id == null || row.book_id === expected)) row.book_id = expected;
      else { row.book_id = null; report.issues.push(issue(s, row, 'unresolved_owner', '没有明确主体，或主体与既有归属冲突')); }
    }));
    // 在完整流水中判定旧 source_rows，绝不能先分区而掩盖同一 Excel 行号的歧义。
    dump.stores.vouchers.forEach(v => {
      const resolved = voucherFlows(v, dump.stores.flows);
      report.issues.push(...resolved.issues);
      const owners = new Set(resolved.flows.map(f => f.book_id));
      if (resolved.issues.length || (owners.size && (owners.size !== 1 || !owners.has(v.book_id)))) {
        v.book_id = null;
        if (!resolved.issues.length) report.issues.push(issue('vouchers', v, 'cross_book_voucher', '凭证引用跨主体或归属不明的流水'));
      } else if (resolved.legacy && resolved.flows.length) v.source_ids = resolved.flows.map(f => f.id);
    });
    const ruleMap = new Map();
    GLOBAL.forEach(s => {
      const old = dump.stores[s].slice(); dump.stores[s] = [];
      // 先预留原 ID；新继承 ID 必须超过原全库编号。
      dump.stores[s] = old;
      old.forEach(row => {
        if (row.book_id && dump.stores.books.some(b => b.id === row.book_id)) return;
        if (!dump.stores.books.length) {
          row.book_id = null; report.issues.push(issue(s, row, 'unresolved_global', '尚无明确主体，保留未分配的历史全局设置')); return;
        }
        row.book_id = null;
        dump.stores.books.forEach(book => {
          const inherited = clone(row); delete inherited.id;
          inherited.book_id = book.id; inherited.origin_id = row.id; inherited.inherited_from = 'legacy-global';
          const id = put(dump, s, inherited); report.inherited++;
          if (s === 'rules') ruleMap.set(book.id + '|' + key(row.id), id);
        });
      });
      dump.stores[s] = dump.stores[s].filter(r => !old.includes(r) || r.book_id !== null || !dump.stores.books.length);
    });
    const ownedRef = (store, row, target, id, field) => {
      if (id == null || !row.book_id) return;
      const matches = dump.stores[target].filter(r => key(r.id) === key(id));
      if (matches.length !== 1 || matches[0].book_id !== row.book_id) {
        row.book_id = null; report.issues.push(issue(store, row, 'unresolved_reference', field + ' 引用缺失或跨主体', { reference: id }));
      }
    };
    SCOPED.forEach(s => dump.stores[s].forEach(row => {
      if (!QUALITY.includes(s) && row.rule_id != null && row.book_id) {
        const id = ruleMap.get(row.book_id + '|' + key(row.rule_id));
        if (id != null) row.rule_id = id;
        ownedRef(s, row, 'rules', row.rule_id, 'rule_id');
      }
    }));
    // 来源或依赖无法确定时隔离整条记录；循环传播到依赖凭证，保留历史数据原值。
    for (let pass = 0; pass <= SCOPED.reduce((n, s) => n + dump.stores[s].length, 0); pass++) {
      let changed = false;
      SCOPED.forEach(s => dump.stores[s].forEach(row => {
        if (!row.book_id) return;
        const owner = row.book_id;
        const refs = [{ source_id: row.source_id, batch_id: row.batch_id }, { batch_id: row.import_batch_id }, ...(row.source_refs || [])];
        if (refs.some(r => r.book_id != null && r.book_id !== owner)) {
          row.book_id = null; report.issues.push(issue(s, row, 'unresolved_source', '来源引用的主体与记录不一致'));
        }
        for (const ref of refs) {
          for (const [field, target] of [['source_id', 'sources'], ['batch_id', 'batches'], ['flow_id', 'flows'], ['checkpoint_id', 'checkpoints']]) {
            if (ref[field] == null) continue;
            const found = dump.stores[target].find(r => key(r.id) === key(ref[field]));
            if (!found || (['flows', 'checkpoints'].includes(target) && found.book_id !== owner)) {
              row.book_id = null; report.issues.push(issue(s, row, 'unresolved_source', field + ' 来源缺失或归属不明', { reference: ref[field] }));
            }
          }
        }
        if (s === 'flows') ownedRef(s, row, 'vouchers', row.voucher_id, 'voucher_id');
        if (s === 'vouchers' && voucherFlows(row, dump.stores.flows).flows.some(f => f.book_id !== row.book_id)) {
          row.book_id = null; report.issues.push(issue(s, row, 'cross_book_voucher', '凭证来源流水的归属尚未解决'));
        }
        if (!row.book_id) changed = true;
      }));
      if (!changed) break;
    }
    // batch 是文件事件；关系只根据明确的业务行/批次主体建立，不依文件名猜测。
    const relations = new Set();
    const addRelation = (book_id, batch, source_id, purpose) => {
      if (source_id && !dump.stores.sources.some(s => s.id === source_id)) {
        report.issues.push(issue('batches', batch, 'unresolved_source', '批次原件缺失，关联待确认', { source_id })); book_id = null;
      }
      const sig = JSON.stringify([book_id, batch.id, source_id || null, purpose]);
      if (relations.has(sig)) return; relations.add(sig);
      put(dump, 'batch_books', { book_id, batch_id: batch.id, source_id: source_id || null, purpose, active: batch.active !== false, inherited_from: 'legacy-batch' });
    };
    dump.stores.batch_books.forEach(r => relations.add(JSON.stringify([r.book_id, r.batch_id, r.source_id || null, r.purpose])));
    dump.stores.batches.forEach(batch => {
      const rows = SCOPED.flatMap(s => dump.stores[s]).filter(r => r.batch_id != null && key(r.batch_id) === key(batch.id));
      const byBook = new Map();
      rows.forEach(r => { if (r.book_id) { if (!byBook.has(r.book_id)) byBook.set(r.book_id, []); byBook.get(r.book_id).push(r); } });
      const explicit = names.get(batch.entity); if (explicit && !byBook.has(explicit)) byBook.set(explicit, []);
      byBook.forEach((records, owner) => {
        const sources = new Set(records.map(r => r.source_id).filter(Boolean));
        if (batch.source_id) sources.add(batch.source_id);
        if (!sources.size) addRelation(owner, batch, null, batch.kind || 'flows');
        sources.forEach(id => addRelation(owner, batch, id, batch.kind || 'flows'));
      });
    });
    // 问题持久化；保留历史 rule_snapshot 完全不改。
    put(dump, 'meta', { id: 'migration_v3', key: 'migration_v3', value: { ...clone(report), to_version: 3 } });
    put(dump, 'meta', { id: 'migration_v4', key: 'migration_v4', value: clone(report) });
    validate(dump);
    return { dump, report, changed: true };
  }
  function declaredSourceGaps(dump) {
    const gaps = new Map(), owners = new Set(dump.stores.books.map(b => b.id));
    dump.stores.meta.filter(m => m.key === 'source_gaps').forEach(m => {
      if (!owners.has(m.book_id) || m.id !== 'source_gaps:' + m.book_id || !plain(m.value) || m.value.reason !== 'excluded_by_export' || !Array.isArray(m.value.source_ids) || m.value.source_ids.some(s => typeof s !== 'string' || !/^[0-9a-f]{64}$/.test(s))) throw new Error('source_gaps 缺件声明无效');
      gaps.set(m.book_id, new Set(m.value.source_ids));
    });
    return gaps;
  }
  function staleRunSet(dump) {
    const set = new Set();
    for (const r of dump.stores.quality_runs) if (r.status === 'stale' && r.book_id != null && r.id != null) set.add(r.book_id + '|' + key(r.id));
    return set;
  }
  function historicalQuality(dump, row, staleRuns) {
    const runStale = row.run_id != null && (staleRuns ? staleRuns.has(row.book_id + '|' + key(row.run_id)) :
      dump.stores.quality_runs.some(r => key(r.id) === key(row.run_id) && r.book_id === row.book_id && r.status === 'stale'));
    return row.reference_state === 'historical' || row.status === 'historical' || row.status === 'stale' || runStale;
  }
  // 在删除业务/规则数组前调用；removed 为 {flows:[ids], vouchers:[ids], ...}，省略表示该主体全量清理。
  // 任一相关变更都会使整次 fingerprint 过期，因此该主体全部运行/问题一起历史化。
  function archiveQualityRefs(dump, bookId, removed, reason = 'business_data_changed') {
    const relevant = removed == null || Object.entries(removed).some(([s, ids]) =>
      ['flows', 'vouchers', 'checkpoints', 'quality_rules', 'coa', 'bank_accounts', 'fx', 'investments'].includes(s) && Array.isArray(ids) && ids.length);
    if (!relevant) return { run_ids: [], issue_ids: [] };
    const at = new Date().toISOString(), report = { run_ids: [], issue_ids: [] };
    const targetMaps = new Map();
    for (const [, target] of QUALITY_REFS) {
      if (targetMaps.has(target)) continue;
      const m = new Map();
      for (const r of dump.stores[target]) if (r.book_id === bookId) m.set(key(r.id), r);
      targetMaps.set(target, m);
    }
    dump.stores.quality_issues = dump.stores.quality_issues.map(orig => {
      if (orig.book_id !== bookId) return orig;
      const row = clone(orig);
      const snapshot = plain(row.snapshot) ? clone(row.snapshot) : {};
      if (snapshot.book_id == null) snapshot.book_id = bookId;
      const objects = Array.isArray(snapshot.objects) ? snapshot.objects : [];
      const seenObjects = new Set(objects.map(o => o.store + '|' + key(o.id)));
      const capture = (value, field, target) => {
        if (value[field] == null) return;
        const found = targetMaps.get(target)?.get(key(value[field]));
        const objKey = found ? target + '|' + key(found.id) : '';
        if (found && !seenObjects.has(objKey)) { seenObjects.add(objKey); objects.push({ store: target, id: found.id, book_id: bookId, record: clone(found) }); }
      };
      [row, ...(row.source_refs || [])].forEach(value => QUALITY_REFS.forEach(([field, target]) => capture(value, field, target)));
      snapshot.objects = objects; row.snapshot = snapshot;
      row.reference_state = 'historical'; row.status = 'historical'; row.stale_at = row.stale_at || at; row.stale_reason = row.stale_reason || reason;
      report.issue_ids.push(row.id);
      return row;
    });
    dump.stores.quality_runs = dump.stores.quality_runs.map(orig => {
      if (orig.book_id !== bookId) return orig;
      report.run_ids.push(orig.id);
      return { ...clone(orig), status: 'stale', stale_at: orig.stale_at || at, stale_reason: orig.stale_reason || reason };
    });
    return report;
  }
  function diagnose(dump, staleRunsParam) {
    const issues = [], books = new Set(dump.stores.books.map(b => b.id)), staleRuns = staleRunsParam || staleRunSet(dump);
    SCOPED.forEach(s => dump.stores[s].forEach(r => {
      if (r.book_id == null) issues.push(issue(s, r, 'unresolved_owner', '记录尚未分配主体账套'));
      else if (!books.has(r.book_id)) issues.push(issue(s, r, 'unknown_book', 'book_id 指向不存在的主体'));
    }));
    const available = new Set(dump.stores.sources.map(s => s.id)), gaps = declaredSourceGaps(dump);
    [...SCOPED, 'batch_books'].forEach(s => dump.stores[s].forEach(r => {
      if (QUALITY.includes(s) && historicalQuality(dump, r, staleRuns)) return;
      const missing = new Set([r.source_id, ...(r.source_refs || []).map(x => x.source_id)].filter(id => id && !available.has(id)));
      missing.forEach(source_id => {
        const declared = gaps.has(r.book_id) && gaps.get(r.book_id).has(source_id);
        issues.push(issue(s, r, 'missing_source', declared ? '导出时已明确排除原件字节；账务可继续，原件尚未取得/验证' : '原件字节缺失，需核对来源', { source_id, severity: declared ? 'warn' : 'error' }));
      });
    }));
    dump.stores.batch_books.filter(r => r.book_id == null).forEach(r => issues.push(issue('batch_books', r, 'unresolved_owner', '批次与主体关联尚未确定')));
    const diagFlowIdx = flowIndexFor(dump.stores.flows);
    dump.stores.vouchers.forEach(v => {
      const resolved = voucherFlows(v, dump.stores.flows, diagFlowIdx); issues.push(...resolved.issues);
      if (resolved.flows.some(f => f.book_id !== v.book_id)) issues.push(issue('vouchers', v, 'cross_book_voucher', '凭证与来源流水归属不一致'));
    });
    return issues;
  }
  function validate(input, opts) {
    if (input._ver !== 4) throw new Error('账套必须为 schema 4');
    const dump = shape(input, opts);
    if (dump._rev != null && (!Number.isSafeInteger(dump._rev) || dump._rev < 0)) throw new Error('数据库 revision 无效');
    const books = new Map(), names = new Set();
    dump.stores.books.forEach(b => {
      if (typeof b.id !== 'string' || typeof b.name !== 'string' || !b.name.trim() || typeof b.created_at !== 'string' || !b.created_at) throw new Error('主体需要字符串 id/name/created_at');
      if (b.quality_initialized != null && typeof b.quality_initialized !== 'boolean') throw new Error('quality_initialized 必须为布尔值');
      if (names.has(b.name)) throw new Error('主体名称重复：' + b.name);
      books.set(b.id, b); names.add(b.name);
    });
    const maps = {};
    STORES.forEach(s => {
      maps[s] = new Map(); dump.stores[s].forEach(r => {
        if (!validId(r.id)) throw new Error(s + ' 记录缺少有效 ID'); maps[s].set(key(r.id), r);
      });
    });
    const gaps = declaredSourceGaps(dump), staleRuns = staleRunSet(dump);
    const ref = (row, target, id, label, scoped, historical = false) => {
      if (id == null) return;
      if (!validId(id)) throw new Error(label + ' 引用 ID 无效');
      const found = maps[target].get(key(id));
      if (!found && (historical || (target === 'sources' && gaps.has(row.book_id) && gaps.get(row.book_id).has(id)))) return;
      if (!found || (scoped && found.book_id !== row.book_id)) throw new Error(label + ' 引用缺失或跨主体：' + id);
    };
    const qualityRef = (row, value, historical) => {
      if (!plain(value) || (value.book_id != null && value.book_id !== row.book_id)) throw new Error('质量定位证据归属跨主体或无效');
      QUALITY_REFS.forEach(([field, target]) => ref(row, target, value[field], 'quality.' + field, true, historical));
      for (const [field, target] of [['source_id', 'sources'], ['batch_id', 'batches'], ['import_batch_id', 'batches']]) ref(row, target, value[field], 'quality.' + field, false, historical);
    };
    const quality = (store, row) => {
      const historical = historicalQuality(dump, row, staleRuns);
      if (store === 'quality_runs') {
        if (!['completed', 'failed', 'stale'].includes(row.status)) throw new Error('quality_runs.status 无效');
        if (typeof row.fingerprint !== 'string' || !row.fingerprint || !Array.isArray(row.rules_snapshot) || !plain(row.summary) || !Array.isArray(row.checks)) throw new Error('quality_runs 需要 fingerprint/rules_snapshot/summary/checks');
        // 恢复时保留的版本快照是原检查证据，内部旧 ID/owner 不按当前外键解释。
        if (row.rules_snapshot.some(snapshot => !plain(snapshot))) throw new Error('质量规则版本快照必须为记录对象');
      }
      if (store === 'quality_issues') {
        if (!validId(row.run_id)) throw new Error('quality_issues 需要有效 run_id');
        ref(row, 'quality_runs', row.run_id, 'quality_issues.run_id', true);
        if (row.status != null && !['open', 'historical'].includes(row.status)) throw new Error('quality_issues.status 无效');
        if (row.reference_state != null && !['active', 'historical'].includes(row.reference_state)) throw new Error('quality_issues.reference_state 无效');
      }
      for (const field of ['snapshot', 'object_snapshot']) if (row[field] != null && !plain(row[field])) throw new Error('质量对象快照必须为记录对象');
      qualityRef(row, row, historical);
      (row.source_refs || []).forEach(value => qualityRef(row, value, historical));
    };
    const valFlowIdx = flowIndexFor(dump.stores.flows);
    SCOPED.forEach(s => dump.stores[s].forEach(r => {
      if (!Object.prototype.hasOwnProperty.call(r, 'book_id') || (r.book_id !== null && !books.has(r.book_id))) throw new Error(s + ' book_id 无效');
      for (const field of ['source_refs', 'source_ids', 'source_rows']) if (r[field] != null && !Array.isArray(r[field])) throw new Error(s + '.' + field + ' 必须为数组');
      if (r.book_id === null) {
        if (QUALITY.includes(s)) throw new Error(s + ' 必须指定主体');
        return; // 旧业务迁移隔离区；不能用于 scope/清理。
      }
      if (QUALITY.includes(s)) { quality(s, r); return; }
      ref(r, 'rules', r.rule_id, s + '.rule_id', true);
      ref(r, 'sources', r.source_id, s + '.source_id');
      ref(r, 'batches', r.batch_id, s + '.batch_id');
      ref(r, 'batches', r.import_batch_id, s + '.import_batch_id');
      if (s === 'flows') ref(r, 'vouchers', r.voucher_id, 'flow.voucher_id', true);
      if (s === 'vouchers') {
        const resolved = voucherFlows(r, dump.stores.flows, valFlowIdx);
        if (resolved.issues.length || resolved.flows.some(f => f.book_id !== r.book_id)) throw new Error('凭证来源流水有歧义或跨主体：' + r.id);
      }
      (r.source_refs || []).forEach(x => {
        if (!plain(x) || (x.book_id != null && x.book_id !== r.book_id)) throw new Error(s + '.source_refs 归属跨主体或无效');
        ref(r, 'sources', x.source_id, s + '.source_refs.source_id');
        ref(r, 'batches', x.batch_id, s + '.source_refs.batch_id');
        ref(r, 'flows', x.flow_id, s + '.source_refs.flow_id', true);
        ref(r, 'checkpoints', x.checkpoint_id, s + '.source_refs.checkpoint_id', true);
      });
    }));
    dump.stores.batch_books.forEach(r => {
      if (r.book_id !== null && !books.has(r.book_id)) throw new Error('batch_books.book_id 无效');
      if (r.active != null && typeof r.active !== 'boolean') throw new Error('batch_books.active 必须为布尔值');
      if (!PURPOSES.includes(r.purpose)) throw new Error('batch_books.purpose 必须为 flows/settings/generation_rules/quality_rules（兼容旧 mixed）');
      if (r.book_id !== null) { ref(r, 'batches', r.batch_id, 'batch_books.batch_id'); ref(r, 'sources', r.source_id, 'batch_books.source_id'); }
    });
    return true;
  }
  function sourceUsage(dump, sourceId) {
    const references = [], bookIds = new Set(); let uncertain = false;
    const add = (store, row, field, owner) => { references.push({ store, id: row.id, field, book_id: owner || null }); if (owner) bookIds.add(owner); };
    STORES.filter(s => s !== 'sources').forEach(s => dump.stores[s].forEach(row => {
      // source_ids 在凭证中是 flow IDs，绝不能当原件 ID。
      const scan = (value, field, owner) => {
        if (!value || typeof value !== 'object') return;
        if (!Array.isArray(value) && value.source_id === sourceId) add(s, row, field + '.source_id', value.book_id || owner);
        if (!Array.isArray(value) && value.source_id == null && (value.source_row != null || value.source_file || value.file_name)) uncertain = true;
        Object.keys(value).filter(k => !['rule_snapshot', 'rules_snapshot', 'snapshot', 'object_snapshot', 'dump', 'source_ids'].includes(k)).forEach(k => scan(value[k], field + '.' + k, value.book_id || owner));
      };
      scan(row, s, row.book_id);
      if ((s === 'flows' || s === 'checkpoints') && !row.source_id && !(row.source_refs || []).some(r => r.source_id)) uncertain = true;
      if (s === 'batches' && !row.source_id) uncertain = true;
    }));
    dump.stores.meta.filter(m => m.key === 'source_gaps' && m.value && Array.isArray(m.value.source_ids) && m.value.source_ids.includes(sourceId)).forEach(m => add('meta', m, 'value.source_ids', m.book_id));
    const migration = dump.stores.meta.find(m => m.id === 'migration_v3');
    if (migration && migration.value && migration.value.from_version < 3 && !references.length) uncertain = true;
    return { source_id: sourceId, references, book_ids: [...bookIds], referenced: !!references.length, uncertain, can_delete: !references.length && !uncertain };
  }
  function assertScope(dump, id) {
    validate(dump, { readOnly: true });
    if (!dump.stores.books.some(b => b.id === id)) throw new Error('主体不存在：' + id);
    const issues = diagnose(dump).filter(i => i.severity !== 'warn' && (i.book_id == null || i.book_id === id));
    if (issues.length) { const e = new Error('账套存在待确认归属或来源歧义，操作已停止：' + issues[0].message); e.issues = issues; throw e; }
  }
  function scope(dump, bookId) {
    assertScope(dump, bookId);
    const next = clone(dump); next.stores.books = next.stores.books.filter(b => b.id === bookId);
    const filterMeta = value => {
      if (Array.isArray(value)) return value.filter(v => !plain(v) || !v.book_id || v.book_id === bookId).map(filterMeta);
      if (!plain(value)) return value;
      const result = {}; Object.keys(value).filter(k => k !== 'dump').forEach(k => { result[k] = filterMeta(value[k]); }); return result;
    };
    next.stores.meta = next.stores.meta.filter(m => !m.book_id || m.book_id === bookId).filter(m => !/^migration_backup_v[34]$/.test(m.id)).map(filterMeta);
    SCOPED.forEach(s => { next.stores[s] = next.stores[s].filter(r => r.book_id === bookId); });
    next.stores.batch_books = next.stores.batch_books.filter(r => r.book_id === bookId);
    const batchIds = new Set(next.stores.batch_books.map(r => key(r.batch_id)));
    SCOPED.forEach(s => next.stores[s].forEach(r => { if (r.batch_id != null) batchIds.add(key(r.batch_id)); if (r.import_batch_id != null) batchIds.add(key(r.import_batch_id)); (r.source_refs || []).forEach(x => { if (x.batch_id != null) batchIds.add(key(x.batch_id)); }); }));
    next.stores.batches = next.stores.batches.filter(r => batchIds.has(key(r.id)));
    next.stores.sources = next.stores.sources.filter(s => sourceUsage(next, s.id).referenced);
    return next;
  }
  function cleanupImpact(dump, bookId, options = {}) {
    assertScope(dump, bookId);
    const flows = dump.stores.flows.filter(f => f.book_id === bookId && (options.batch_id == null || key(f.batch_id) === key(options.batch_id)));
    const ids = new Set(flows.map(f => key(f.id)));
    const vouchers = dump.stores.vouchers.filter(v => v.book_id === bookId && (options.batch_id == null || voucherFlows(v, dump.stores.flows).flows.some(f => ids.has(key(f.id))) || flows.some(f => key(f.voucher_id) === key(v.id))));
    return { book_id: bookId, flow_ids: flows.map(f => f.id), voucher_ids: vouchers.map(v => v.id), checkpoint_ids: dump.stores.checkpoints.filter(c => c.book_id === bookId && (options.batch_id == null || key(c.batch_id) === key(options.batch_id))).map(c => c.id) };
  }
  function clearBatch(input, bookId, batchId) {
    const report = cleanupImpact(input, bookId, { batch_id: batchId }), dump = clone(input);
    report.quality = archiveQualityRefs(dump, bookId, { flows: report.flow_ids, vouchers: report.voucher_ids, checkpoints: report.checkpoint_ids }, 'batch_cleared');
    for (const [s, field] of [['flows', 'flow_ids'], ['checkpoints', 'checkpoint_ids'], ['vouchers', 'voucher_ids']]) {
      const ids = new Set(report[field].map(key)); dump.stores[s] = dump.stores[s].filter(r => r.book_id !== bookId || !ids.has(key(r.id)));
    }
    const removed = new Set(report.voucher_ids.map(key));
    dump.stores.flows.forEach(f => { if (f.book_id === bookId && f.voucher_id != null && removed.has(key(f.voucher_id))) { f.voucher_id = null; if (f.status === 'vouchered') f.status = 'imported'; } });
    dump.stores.batch_books.forEach(r => { if (r.book_id === bookId && key(r.batch_id) === key(batchId)) { r.active = false; r.cleared_at = new Date().toISOString(); } });
    validate(dump); return { dump, report };
  }
  function clearBook(input, bookId) {
    const report = cleanupImpact(input, bookId), dump = clone(input);
    report.quality = archiveQualityRefs(dump, bookId, null, 'book_cleared');
    SCOPED.filter(s => !['quality_runs', 'quality_issues'].includes(s)).forEach(s => { dump.stores[s] = dump.stores[s].filter(r => r.book_id !== bookId); });
    dump.stores.meta = dump.stores.meta.filter(r => r.book_id !== bookId || !String(r.key).startsWith('inv.'));
    dump.stores.batch_books.forEach(r => { if (r.book_id === bookId) { r.active = false; r.cleared_at = new Date().toISOString(); } });
    validate(dump); return { dump, report };
  }
  const api = { version: 4, stores: STORES.slice(), scopedStores: SCOPED.slice(), purposes: PURPOSES.slice(), migrate, validate, ensure, allocateId, put, appendNew, replaceExisting, del, delMany, scope, assertScope, sourceUsage, diagnose, cleanupImpact, archiveQualityRefs, clearBatch, clearBook };
  global.JEBooks = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);


/* je-engine 本地存储：v4 主体账套、原子候选提交、server revision CAS。 */
(function (global) {
  'use strict';
  const DB_NAME = 'je-engine', DB_VER = 4;
  const flowVersionKey = Symbol('flow version');
  const flowVersion = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value) ? value : null;
  const responseFlowVersion = response => flowVersion(response.headers?.get?.('X-JE-Flow-Version'));
  const STORES = ['meta', 'flows', 'checkpoints', 'rules', 'coa', 'bank_accounts', 'fx', 'investments', 'vouchers', 'batches', 'sources', 'books', 'batch_books', 'quality_rules', 'quality_runs', 'quality_issues'];
  let idb = null, mem = Object.create(null);
  const listeners = new Set();
  const books = () => global.JEBooks || (typeof require === 'function' ? require('./books') : null);
  const sources = () => global.JESources || (typeof require === 'function' ? require('./source_files') : null);
  const plain = v => v !== null && Object.prototype.toString.call(v) === '[object Object]';
  const copy = v => v === undefined ? undefined : JSON.parse(JSON.stringify(v, (_key, value) => {
    if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('金额或数值必须是有限数，不能保存 NaN/Infinity');
    return value;
  }));
  const validId = id => typeof id === 'string' ? !!id.trim() : Number.isSafeInteger(id) && id > 0;
  function checkStore(s) { if (!STORES.includes(s)) throw new Error('未知数据表：' + s); }
  function memStore(s) { checkStore(s); return mem[s] || (mem[s] = { rows: new Map(), seq: 1 }); }
  function checkJSON(v, path, seen) {
    if (v === null || typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) return;
    if ((!Array.isArray(v) && !plain(v)) || seen.has(v)) throw new Error(path + ' 不是有效的 JSON 数据');
    seen.add(v); Object.keys(v).forEach(k => checkJSON(v[k], path + '.' + k, seen)); seen.delete(v);
  }
  const LARGE_RO_STORES = new Set(['quality_issues', 'quality_runs', 'sources']);
  const RO_OK = globalThis._jeVerifiedRo || (globalThis._jeVerifiedRo = new WeakSet());
  function checkedRows(rows, label, { skipCloneIfRo = false } = {}) {
    if (!Array.isArray(rows)) throw new Error(label + ' 必须是数组');
    rows.forEach((row, i) => {
      if (!plain(row)) throw new Error(label + '[' + i + '] 必须是记录对象');
      if (!skipCloneIfRo || !RO_OK.has(row)) {
        checkJSON(row, label + '[' + i + ']', new Set());
        if (skipCloneIfRo) RO_OK.add(row);
      }
      if (row.id != null && !validId(row.id)) throw new Error(label + '[' + i + '] 的 ID 无效');
    });
    return skipCloneIfRo ? rows.slice() : JSON.parse(JSON.stringify(rows));
  }
  function newStore(rows, label, opts) {
    const list = checkedRows(rows, label, opts), st = { rows: new Map(), seq: 1 }, used = new Set();
    list.forEach(o => { if (typeof o.id === 'number') st.seq = Math.max(st.seq, o.id + 1); });
    list.forEach(o => {
      if (o.id == null) {
        if (!Number.isSafeInteger(st.seq)) throw new Error(label + ' 的自动 ID 已超出安全范围');
        o.id = st.seq++;
      }
      const key = String(o.id);
      if (used.has(key)) throw new Error(label + ' 含重复 ID：' + o.id);
      used.add(key);
      st.rows.set(o.id, o);
    });
    return st;
  }
  function fromDump(dump) { const next = Object.create(null); STORES.forEach(s => { next[s] = newStore(dump.stores[s] || [], 'stores.' + s, { skipCloneIfRo: LARGE_RO_STORES.has(s) }); }); return next; }
  function normalize(dump) {
    const b = books(); if (!b) throw new Error('主体账套组件未加载');
    const result = b.migrate(dump); b.validate(result.dump); return result;
  }
  function takeBookLocks(raw) {
    const locks = plain(raw?._book_locks) ? raw._book_locks : {};
    if (raw && Object.prototype.hasOwnProperty.call(raw, '_book_locks')) delete raw._book_locks;
    return new Map(Object.entries(locks));
  }
  const ROW_DELTA = 'je-row-delta-v1';
  const sameSourceBytes = (prior, row) => prior && prior.id === row.id && prior.sha256 === row.sha256 &&
    prior.size === row.size && prior.content_b64 === row.content_b64;
  async function verifySources(dump, base) {
    if (!dump.stores.sources.length) return;
    const s = sources(); if (!s || !s.verifyRecord) throw new Error('原件校验组件未加载');
    const checked = new Map((base?.stores.sources || []).map(row => [row.id,row]));
    for (const record of dump.stores.sources) {
      if (!sameSourceBytes(checked.get(record.id),record)) await s.verifyRecord(record);
    }
  }
  function rowDelta(body, base) {
    const stores = {};
    for (const name of STORES) {
      const previous = base.stores[name], rows = body.stores[name];
      const byId = new Map(previous.map((row,index) => [String(row.id),{row,index}]));
      let sameOrder = rows.length === previous.length;
      const recipe = rows.map((row,index) => {
        const id = String(row.id), hit = byId.get(id);
        let same = !!hit;
        if (same && hit.row === row) {
          same = true;
        } else if (same && name === 'sources') {
          same = sameSourceBytes(hit.row,row) &&
            JSON.stringify({...hit.row,content_b64:undefined}) === JSON.stringify({...row,content_b64:undefined});
        } else if (same) {
          same = JSON.stringify(hit.row) === JSON.stringify(row);
        }
        if (!same || hit.index !== index) sameOrder = false;
        return same ? id : row;
      });
      if (!sameOrder) stores[name] = recipe;
    }
    return {...body, _transport:ROW_DELTA, stores};
  }
  const fastCopy = v => typeof structuredClone === 'function' ? structuredClone(v) : JSON.parse(JSON.stringify(v));
  function dumpMemory() {
    const stores = {};
    STORES.forEach(s => {
      const vals = [...memStore(s).rows.values()];
      if (LARGE_RO_STORES.has(s)) {
        vals.forEach(r => RO_OK.add(r));
        stores[s] = vals;
      } else {
        stores[s] = fastCopy(vals);
      }
    });
    return { _app: 'je-engine-db', _ver: DB_VER, _rev: api._dbRevision, _local_rev: api._revision, _at: new Date().toISOString(), stores };
  }
  function emit(name, detail) {
    if (typeof global.dispatchEvent === 'function' && typeof global.CustomEvent === 'function') global.dispatchEvent(new global.CustomEvent(name, { detail: copy(detail) }));
  }
  function openIdb() {
    return new Promise(resolve => {
      if (!global.indexedDB) { resolve(false); return; }
      let req, settled = false;
      const done = value => { if (!settled) { settled = true; resolve(value); } };
      try { req = global.indexedDB.open(DB_NAME, DB_VER); } catch (_) { done(false); return; }
      req.onupgradeneeded = ev => { const db = ev.target.result; STORES.forEach(s => { if (!db.objectStoreNames.contains(s)) db.createObjectStore(s, { keyPath: 'id', autoIncrement: true }); }); };
      req.onsuccess = () => { if (settled) { req.result.close(); return; } idb = req.result; idb.onversionchange = () => idb.close(); done(true); };
      req.onerror = () => done(false); req.onblocked = () => done(false);
    });
  }
  function idbCall(stores, mode, fn) {
    return new Promise((resolve, reject) => {
      let t, result, caught;
      try { t = idb.transaction(stores, mode); } catch (e) { reject(e); return; }
      t.oncomplete = () => resolve(copy(result && typeof result === 'object' && 'result' in result ? result.result : result));
      t.onerror = () => reject(caught || t.error || new Error('存储事务失败'));
      t.onabort = () => reject(caught || t.error || new Error('存储事务已回滚'));
      try { result = fn(t); } catch (e) { caught = e; t.abort(); }
    });
  }
  async function writeIdb(dump) {
    await idbCall(STORES, 'readwrite', t => { STORES.forEach(s => { const os = t.objectStore(s); os.clear(); dump.stores[s].forEach(r => os.put(r)); }); });
  }
  async function backupReceipt(raw) {
    const text = JSON.stringify(raw), bytes = typeof Buffer !== 'undefined' ? Buffer.from(text, 'utf8') : new TextEncoder().encode(text);
    const component = sources(); if (!component || !component.prepare) throw new Error('迁移备份哈希组件未加载');
    const record = await component.prepare('migration-v4.json', bytes, 'migration-backup');
    return { sha256: record.sha256, size: bytes.length, created_at: new Date().toISOString(), storage: 'indexeddb-meta', dump: copy(raw) };
  }
  function compatibleRow(store, row) {
    if (books().scopedStores.includes(store) && !Object.prototype.hasOwnProperty.call(row, 'book_id')) row.book_id = null;
    return row;
  }
  function candidateRows(store, rows, upsert) {
    const dump = dumpMemory(), next = upsert ? newStore(dump.stores[store], store) : { rows: new Map(), seq: memStore(store).seq };
    // 显式 ID 先预留；自动 ID 扫描全库，保证主体间新增记录不碰撞。
    rows.forEach(r => { if (r.id != null) next.rows.set(r.id, r); });
    dump.stores[store] = [...next.rows.values()];
    rows.forEach(r => {
      compatibleRow(store, r);
      if (r.id == null) { r.id = books().allocateId(dump, store); dump.stores[store].push(r); }
      next.rows.set(r.id, r);
    });
    return newStore([...next.rows.values()], store);
  }
  const api = {
    mode: 'memory', fallback: false, ready: false, version: DB_VER, stores: STORES.slice(),
    migrationReport: null, migrationBackup: null,
    workspace: null, loginRequired: false, _baseDump: null, _recovery: null, _recoveryArchive: null,
    _flowVersion: null, _snapshotWorkspace: null,
    _saveTimer: null, _drain: null, _revision: 0, _savedRevision: 0, _dbRevision: 0, _pending: 0,
    _saving: false, _error: null, _lastSavedAt: null, _committing: false, _queue: Promise.resolve(),
    getSaveState() {
      return { mode: this.mode, dirty: this._revision > this._savedRevision || this._pending > 0 || !!this._recovery, saving: this._saving,
        pending: this._pending, error: this._error, revision: this._revision, savedRevision: this._savedRevision,
        dbRevision: this._dbRevision, lastSavedAt: this._lastSavedAt, volatile: this.mode === 'memory', recovery: !!this._recovery };
    },
    onSaveState(listener) { listeners.add(listener); listener(this.getSaveState()); return () => listeners.delete(listener); },
    _notify() { const state = this.getSaveState(); listeners.forEach(fn => { try { fn(copy(state)); } catch (e) { console.warn(e); } }); emit('je:storage-state', state); },
    _failed(e) { this._error = e && e.message ? e.message : String(e); this._notify(); emit('je:storage-error', this.getSaveState()); },
    async init() {
      if (this.ready) return this;
      let response, raw;
      const strict = global.location && /^https?:$/.test(global.location.protocol);
      try {
        if (strict) {
          const info = await global.fetch('api/workspace', { cache: 'no-store' });
          if (!info.ok) throw new Error('本机服务不匹配，请使用完整新版便携包重新启动');
          this.workspace = await info.json();
          if (this.workspace.ok !== true || !this.workspace.instance) throw new Error('本机服务未提供有效的数据目录信息');
          if (global.JEAppearance) global.JEAppearance.apply(this.workspace.appearance);
          if (this.workspace.identity_required && this.workspace.configured) {
            if (!global.JEIdentity) throw new Error('账户组件缺失，请使用完整新版便携包');
            this.loginRequired = !await global.JEIdentity.resume(this.workspace);
            if (this.loginRequired) { this.mode = 'server'; return this; }
          }
        }
        try { response = await global.fetch('api/db?omit_source_bytes=1&t=' + Date.now(), { cache: 'no-store', headers: this.requestHeaders() }); }
        catch (e) { if (strict) throw new Error('无法连接本机服务；已停止读写，请保留窗口并检查服务'); }
        if (response && response.ok) { raw = await response.json(); this._flowVersion = responseFlowVersion(response); this.mode = 'server'; }
        else if (strict) throw new Error('读取本机数据失败（HTTP ' + (response ? response.status : '无响应') + '），已停止读写');
        else if (response && response.status >= 500) throw new Error('读取本地账套失败（HTTP ' + response.status + '）');
        else if (await openIdb()) {
          this.mode = 'idb'; const reads = {};
          await idbCall(STORES, 'readonly', t => { STORES.forEach(s => { reads[s] = t.objectStore(s).getAll(); }); });
          const stores = {}; STORES.forEach(s => { stores[s] = reads[s].result; });
          const version = stores.meta.some(r => r.id === 'schema_v4') ? 4 : stores.meta.some(r => r.id === 'schema_v3') ? 3 : 2;
          raw = { _app: 'je-engine-db', _ver: version, stores };
        } else { this.mode = 'memory'; this.fallback = true; raw = { _ver: 4, stores: {} }; }
        const locks = takeBookLocks(raw);
        const result = normalize(raw); await verifySources(result.dump);
        this._bookLocks = locks;
        this._dbRevision = Number.isSafeInteger(raw._rev) ? raw._rev : 0;
        const migration = result.dump.stores.meta.find(r => r.id === 'migration_v4');
        this.migrationReport = result.report.from_version < 4 ? copy(result.report) : (migration ? copy(migration.value) : null);
        if (result.changed && result.report.from_version < 4 && Object.values(raw.stores).some(rows => rows.length)) {
          if (this.mode === 'idb') {
            this.migrationBackup = await backupReceipt(raw);
            books().put(result.dump, 'meta', { id: 'migration_backup_' + 'v4', key: 'migration_backup_' + 'v4', value: this.migrationBackup });
            books().put(result.dump, 'meta', { id: 'schema_v4', key: 'schema_v4', value: 4 });
            await writeIdb(result.dump);
          } else if (this.mode === 'server') {
            const saved = await this._send(result.dump); Object.assign(result.dump, saved.dump || {});
            this.migrationBackup = saved.backup || null;
          }
        } else if (this.mode === 'idb' && !raw.stores.meta.some(r => r.id === 'schema_v4')) {
          books().put(result.dump, 'meta', { id: 'schema_v4', key: 'schema_v4', value: 4 }); await writeIdb(result.dump);
        }
        if (!this.migrationBackup && migration && migration.value) this.migrationBackup = migration.value.backup || null;
        if (!this.migrationBackup) { const backup = result.dump.stores.meta.find(r => r.id === 'migration_backup_' + 'v4'); if (backup) this.migrationBackup = copy(backup.value); }
        mem = fromDump(result.dump); this._baseDump = copy(result.dump);
        this._snapshotWorkspace = this.workspace?.id || null;
      } catch (e) { this._failed(e); throw e; }
      if (typeof global.addEventListener === 'function') {
        global.addEventListener('beforeunload', e => { if (!this.getSaveState().dirty) return; if (this.mode === 'server') this.flush().catch(() => {}); e.preventDefault(); e.returnValue = '仍有数据未保存，请等待保存完成后再关闭。'; return e.returnValue; });
        global.addEventListener('visibilitychange', () => { if (global.document && global.document.visibilityState === 'hidden' && this.mode === 'server') this.flush().catch(() => {}); });
      }
      this.ready = true; this._notify(); return this;
    },
    _touch() {
      this._revision++; this._error = null; this._notify();
      if (this.mode !== 'server' || this._saveTimer !== null) return;
      this._saveTimer = setTimeout(() => { this._saveTimer = null; this.flush().catch(() => {}); }, 0);
    },
    async _send(dump, options) {
      const body = {...dump,_rev:this._dbRevision}; delete body._local_rev;
      let response;
      const preserve = message => {
        this._recovery = { base: copy(this._baseDump), mine: copy(body), message, at: new Date().toISOString() };
        emit('je:save-conflict', { message });
      };
      const headers = this.requestHeaders({ 'Content-Type': 'application/json', 'If-Match': '"' + this._dbRevision + '"' });
      if (options && options.operation) headers['X-JE-Operation'] = options.operation;
      if (options && options.periodScope) headers['X-JE-Period-Scope'] = encodeURIComponent(JSON.stringify(options.periodScope));
      const delta = this.workspace?.save_transport === ROW_DELTA && this._snapshotWorkspace === this.workspace.id &&
        this._baseDump?._rev === this._dbRevision && (!options?.operation || options.operation === 'manual_voucher') &&
        Object.keys(body).every(key => ['_app','_ver','_rev','_at','stores'].includes(key));
      const packet = delta ? rowDelta(body,this._baseDump) : body;
      try { response = await global.fetch('api/db', { method: 'PUT', headers, body: JSON.stringify(packet) }); }
      catch (e) { preserve('服务连接中断，保存结果尚未确认；请比较磁盘版本后继续'); throw e; }
      let receipt = {}; if (typeof response.json === 'function') { try { receipt = await response.json(); } catch (_) { /* 旧测试/服务可不返回 JSON 回执。 */ } }
      if (!response.ok) {
        const error = new Error(response.status === 409 && !options?.periodScope ? '保存冲突（HTTP 409）：其他窗口已更新账套，请重新载入后再操作；未覆盖新数据。' : '保存失败（HTTP ' + response.status + '），数据仍未保存' + (receipt.message ? '：' + receipt.message : ''));
        error.status = response.status; preserve(error.message); throw error;
      }
      if (receipt.ok === false || (this.workspace && (!Number.isSafeInteger(receipt.revision) || receipt.revision !== this._dbRevision + 1))) {
        preserve('服务回执未确认保存版本，请比较磁盘版本后继续');
        throw new Error(receipt.message || '服务未确认保存成功');
      }
      this._dbRevision = Number.isSafeInteger(receipt.revision) ? receipt.revision : this._dbRevision + 1;
      this._flowVersion = flowVersion(receipt.flow_version);
      if (receipt.migration_meta) books().put(dump, 'meta', receipt.migration_meta);
      if (Array.isArray(receipt.flow_traces)) {
        const traces = new Map(receipt.flow_traces.map(row => [(row.store === 'meta' ? 'meta' : 'flows') + ':' + row.id, row.trace]));
        for (const store of ['flows','meta']) for (const item of dump.stores[store]) {
          const trace = traces.get(store + ':' + item.id); if (trace) item._trace = copy(trace);
        }
      }
      if (delta && this._baseDump && this._baseDump.stores) {
        const nextStores = { ...this._baseDump.stores };
        for (const sname of Object.keys(packet.stores || {})) {
          nextStores[sname] = LARGE_RO_STORES.has(sname) ? dump.stores[sname].slice() : fastCopy(dump.stores[sname]);
        }
        this._baseDump = { ...dump, stores: nextStores, _rev: this._dbRevision };
      } else {
        const nextStores = {};
        for (const sname of STORES) {
          nextStores[sname] = LARGE_RO_STORES.has(sname) ? (dump.stores[sname] || []).slice() : fastCopy(dump.stores[sname] || []);
        }
        this._baseDump = { ...fastCopy({ ...dump, stores: undefined }), stores: nextStores, _rev: this._dbRevision };
      }
      this._recovery = null;
      return receipt;
    },
    requestHeaders(extra) {
      const token = global.JEIdentity && global.JEIdentity.token();
      return Object.assign({}, extra || {}, this.workspace && this.workspace.id ? { 'X-JE-Workspace': this.workspace.id } : {}, token ? { 'X-JE-Login': token } : {});
    },
    canReadFlowSnapshot() {
      return this.mode !== 'server' || !this.workspace?.id || this._snapshotWorkspace === this.workspace.id;
    },
    getFlowQueryContext() {
      if (this.mode !== 'server' || !this.ready || this.loginRequired || !this.workspace?.id ||
          !this.canReadFlowSnapshot() || !this._flowVersion || this.isSaving || this.isDirty) return null;
      const headers = this.requestHeaders();
      if (!headers['X-JE-Login']) return null;
      return { workspaceId: this.workspace.id, instance: this.workspace.instance, revision: this._dbRevision,
        localRevision: this._revision, dataVersion: this._flowVersion, headers };
    },
    async getRecoveryDraft() { return copy((this._recovery || this._recoveryArchive || {}).mine || dumpMemory()); },
    getRecovery() { return copy(this._recovery || this._recoveryArchive); },
    bookLock(id) { return copy(this._bookLocks?.get(String(id)) || null); },
    bookCutoff(id) { return this._bookLocks?.get(String(id))?.cutoff || ''; },
    async readLatest(acceptBookLocks = false) {
      const response = await global.fetch('api/db?omit_source_bytes=1&t=' + Date.now(), { cache: 'no-store', headers: this.requestHeaders() });
      const raw = await response.json();
      if (!response.ok) throw new Error(raw.message || '未能读取最新账套');
      const locks = takeBookLocks(raw);
      const result = normalize(raw); await verifySources(result.dump);
      Object.defineProperty(result.dump, flowVersionKey, { value: responseFlowVersion(response) });
      if (acceptBookLocks) this._bookLocks = locks;
      return result.dump;
    },
    async refreshFromServer() {
      if (this._pending || this._saving || this._committing) throw new Error('操作尚在结束，请稍后加载');
      const latest = await this.readLatest(true);
      if (this._saveTimer !== null) { clearTimeout(this._saveTimer); this._saveTimer = null; }
      if (this._recovery) this._recoveryArchive = copy(this._recovery);
      else if (this.getSaveState().dirty) this._recoveryArchive = { mine: dumpMemory(), base: copy(this._baseDump), at: new Date().toISOString() };
      mem = fromDump(latest); this._dbRevision = latest._rev; this._baseDump = copy(latest);
      this._flowVersion = latest[flowVersionKey] || null;
      this._snapshotWorkspace = this.workspace?.id || null;
      this._revision++; this._savedRevision = this._revision; this._recovery = null; this._error = null; this._notify();
      return this.backup();
    },
    flush() {
      if (this._saveTimer !== null) { clearTimeout(this._saveTimer); this._saveTimer = null; }
      if (this.mode !== 'server') return this._queue.then(() => this.getSaveState());
      if (this._drain) return this._drain;
      if (this._savedRevision >= this._revision) return Promise.resolve(this.getSaveState());
      this._drain = Promise.resolve().then(async () => {
        this._saving = true; this._notify();
        try {
          while (this._savedRevision < this._revision) {
            const revision = this._revision, candidate = normalize(dumpMemory()).dump;
            await verifySources(candidate,this._baseDump); await this._send(candidate);
            this._savedRevision = revision; this._lastSavedAt = new Date().toISOString(); this._error = null; this._notify();
          }
        } catch (e) { this._failed(e); throw e; }
        finally { this._saving = false; this._drain = null; this._notify(); }
        return this.getSaveState();
      });
      return this._drain;
    },
    _guard() { if (this._committing) throw new Error('整库提交进行中，请等待保存完成后再编辑'); },
    _enqueue(fn) { const operation = this._queue.then(fn); this._queue = operation.catch(() => {}); return operation; },
    async _publishStore(store, next) {
      if (['quality_rules', 'quality_runs', 'quality_issues'].includes(store)) {
        const candidate = dumpMemory(); candidate.stores[store] = [...next.rows.values()]; books().validate(candidate);
      }
      if (this.mode === 'idb') {
        this._pending++; this._notify();
        try { await idbCall(store, 'readwrite', t => { const os = t.objectStore(store); os.clear(); next.rows.forEach(row => os.put(row)); }); this._lastSavedAt = new Date().toISOString(); }
        catch (e) { this._failed(e); throw e; }
        finally { this._pending--; this._notify(); }
      }
      mem[store] = next; this._touch(); if (this.mode === 'idb') { this._savedRevision = this._revision; this._notify(); }
    },
    async all(store) { checkStore(store); return copy(Array.from(memStore(store).rows.values())); },
    async get(store, id) { checkStore(store); return copy(memStore(store).rows.get(id)); },
    async put(store, obj) {
      checkStore(store); this._guard(); const row = checkedRows([copy(obj)], store)[0];
      const action = async () => { const next = candidateRows(store, [row], true); await this._publishStore(store, next); return row.id; };
      return this.mode === 'idb' ? this._enqueue(action) : action();
    },
    async bulkPut(store, arr) {
      checkStore(store); this._guard(); const rows = checkedRows(copy(arr || []), store); if (!rows.length) return 0;
      const action = async () => { await this._publishStore(store, candidateRows(store, rows, true)); return rows.length; };
      return this.mode === 'idb' ? this._enqueue(action) : action();
    },
    async del(store, id) {
      checkStore(store); this._guard(); const action = async () => { const st = memStore(store), next = { rows: new Map(st.rows), seq: st.seq }; next.rows.delete(id); await this._publishStore(store, next); };
      return this.mode === 'idb' ? this._enqueue(action) : action();
    },
    async clear(store) { return this.replaceAll(store, []); },
    async count(store) { checkStore(store); return memStore(store).rows.size; },
    async replaceAll(store, rows) {
      checkStore(store); this._guard(); const checked = checkedRows(rows || [], store);
      // 保留 replaceAll 对显式重复 ID 的拒绝。
      newStore(checked, store);
      const action = async () => this._publishStore(store, candidateRows(store, checked, false));
      return this.mode === 'idb' ? this._enqueue(action) : action();
    },
    async backup() { const dump = dumpMemory(); dump._app = 'je-engine'; return dump; },
    validateDump(dump) { return normalize(dump).dump; },
    async commit(input, options) {
      this._guard(); const localRevision = this._revision, expected = input && input._rev, localExpected = input && input._local_rev;
      const result = normalize(input), candidate = result.dump; // 克隆/结构校验发生在 await 之前。
      if ((expected != null && expected !== this._dbRevision) || (localExpected != null && localExpected !== localRevision)) throw new Error('保存冲突：候选账套已陈旧，请重新读取');
      this._committing = true; this._pending++; this._notify();
      try {
        await this._queue;
        if (this._revision !== localRevision) throw new Error('保存冲突：候选生成后已有其他修改');
        await verifySources(candidate,this.mode === 'server' && !options?.operation ? this._baseDump : null);
        if (this.mode === 'server') {
          await this.flush(); this._saving = true; this._notify();
          const receipt = await this._send(candidate, options);
          if (receipt.dump) Object.assign(candidate, receipt.dump);
          if (receipt.backup) this.migrationBackup = copy(receipt.backup);
        } else if (this.mode === 'idb') {
          // 从外部导入旧版时，原输入与当前账套都在同一事务的 meta 中保全。
          if (result.report.from_version < 4) books().put(candidate, 'meta', { id: 'migration_backup_' + 'v4', key: 'migration_backup_' + 'v4', value: await backupReceipt(input) });
          for (const id of ['migration_backup_v3', 'migration_backup_' + 'v4']) {
            const previous = memStore('meta').rows.get(id);
            if (previous && !candidate.stores.meta.some(r => r.id === previous.id)) candidate.stores.meta.push(copy(previous));
          }
          books().put(candidate, 'meta', { id: 'schema_v4', key: 'schema_v4', value: 4 });
          await writeIdb(candidate);
        }
        mem = fromDump(candidate); this._revision++; this._savedRevision = this._revision;
        this._lastSavedAt = new Date().toISOString(); this._error = null;
        if (result.report.from_version < 4) this.migrationReport = copy(result.report);
        return this.backup();
      } catch (e) { this._failed(e); throw e; }
      finally { this._committing = false; this._pending--; this._saving = false; this._notify(); }
    },
    async restore(dump) { return this.commit(dump); },
    async wipe() { return this.commit({ _ver: DB_VER, stores: {} }); },
  };
  Object.defineProperties(api, {
    saveState: { get() { return api.getSaveState(); } }, lastSaveError: { get() { return api._error; } },
    isSaving: { get() { return api._saving || api._pending > 0; } }, isDirty: { get() { return api.getSaveState().dirty; } },
  });
  global.JEStore = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);


/* Read-only paged cash query. The offline path uses the same filter and ID contract. */
(function (g) {
  'use strict';
  const sorts = ['id', 'date', 'entity', 'bank', 'account', 'currency', 'type', 'kind',
    'status', 'description', 'amount', 'usd', 'source', 'source_row', 'rule_code'];
  const labels = Object.freeze({
    historical: '历史摘录', reconciled: '仅对账', waiting_pair: '待配对',
    imported: '待分类', bookable: '待生成', unmatched: '待选规则', excluded: '不生成',
    tiny: '微小金额', vouchered: '已生成', error: '需处理', business_pending: '待处理业务',
    pending: '待保存确认依据', recorded: '已留确认依据', history: '历史只读',
  });
  const preprocessTypes = Object.freeze({
    fx: '外汇', transfer: '转账', fee: '费用', interest: '结息', broker_allocation: '券商结息分配',
    dividend_tax: '红利及税', investment: '投资交收', other: '其他（人工）',
  });
  const protectedFields = ['historical_cash', 'historical_import', 'interest_transfer_reconciled',
    'custody_monthly_id', 'fx_source_verified_id', 'fx_fee_verified_id'];
  const isId = value => typeof value === 'string' || (Number.isSafeInteger(value) && value > 0);
  const txt = value => ['number', 'string'].includes(typeof value) ? String(value).trim() : '';
  const first = (...values) => values.map(txt).find(Boolean) || '';
  const norm = value => value.normalize('NFKC').toLowerCase();
  const wordsFor = value => [...new Set(norm(value).split(/\s+/u).filter(Boolean))];
  const finite = value => {
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (typeof value !== 'string' || !/^[+-]?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/.test(value.trim())) return null;
    return Number.isFinite(Number(value)) ? Number(value) : null;
  };
  const byId = rows => new Map((rows || []).map(row => [String(row.id), row.name]));
  const day = value => !value || (/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(value) && value.slice(0, 4) !== '0000' &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value);
  const keywordControls = /[\x00-\x08\x0b\x0c\x0e-\x1f]/u;
  const controls = /[\x00-\x1f]/u;

  function optionsFor(input) {
    const { view = 'cash', bookId, from = '', through = '', type = '', status = '', keyword = '',
      sort = 'date', direction = 'desc', page = 1, pageSize = 50 } = input || {};
    if (!isId(bookId)) throw new TypeError('请明确选择账套范围');
    const book = String(bookId);
    for (const [value, max, pattern] of [[book, 256, controls], [type, 256, controls],
      [status, 256, controls], [keyword, 200, keywordControls]]) {
      if (typeof value !== 'string' || [...value].length > max || pattern.test(value)) throw new RangeError('查询条件无效或过长');
    }
    if (!['cash', 'preprocess'].includes(view) || !sorts.includes(sort) || !['asc', 'desc'].includes(direction))
      throw new RangeError('不支持此流水清单或排序方式');
    if (typeof from !== 'string' || typeof through !== 'string' || !day(from) || !day(through) || (from && through && from > through))
      throw new RangeError('请输入有效的起止日期');
    if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 200)
      throw new RangeError('每页 1–200 条，页码从 1 开始');
    const words = wordsFor(keyword);
    if (words.length > 20) throw new RangeError('关键词最多 20 项');
    return { view, book, from, through, type: type.trim(), status: status.trim(), keyword, words, sort, direction, page, pageSize };
  }

  function cashStatus(row) {
    return row.historical_cash ? 'historical' : row.voucher_id != null ? 'vouchered' :
      row.interest_transfer_reconciled ? 'reconciled' : row.pairing_unmatched ? 'waiting_pair' : txt(row.status);
  }

  // Local baseline compatibility when cash_preprocess.js is not loaded. When present,
  // use the product's classifier. The server's display projection is tested against it.
  function identify(account, memo) {
    const values = [account, memo].map(value => norm(txt(value)).replace(/\s+/gu, ' '));
    const allocation = /^(?:(?:ibkr|broker|brokerage) )?(?:interest (?:allocation|distribution|transfer)(?: between (?:broker )?sub-?accounts)?|sub-?account interest (?:allocation|transfer))$|^(?:ibkr |券商)?(?:子账户)?利息(?:分配|划拨|调拨)(?:[：: ].*)?$/;
    const investment = /^(?:shares? (?:purchase|sale|sell|buy)|(?:equity|securit(?:y|ies)|investment|trade) settlement|settlement (?:of|for) (?:trade|securit|shares?)|purchase (?:of )?(?:shares|securities)|sale (?:of )?(?:shares|securities))\b|^(?:证券|股票|投资|买入|卖出)(?:交易)?(?:交收|清算|交割)/;
    if (values.some(v => allocation.test(v))) return 'broker_allocation';
    if (['investment', 'investment trade', '投资交易', '投资交收'].includes(values[0]) ||
        values.some(v => investment.test(v) || /\bshares? (?:purchase|sale|sell|buy) proceeds\b/u.test(v))) return 'investment';
    const signals = [
      ['fx', /^(?:(?:usd |non-usd )?fx transfer|fx conversion|foreign exchange conversion|外汇兑换|换汇|结汇|购汇|外汇)$|^(?:fx conversion|换汇|结汇|购汇)(?:[：:]| (?:from|to)\b)|^(?:fx (?:transfer )?[a-z]{3}(?:\s*(?:\.|\/|→|->|-| to )\s*)[a-z]{3}|[a-z]{3}(?:\.|\/)[a-z]{3} fx)(?: #\d{1,3})?(?: trades?)?$/],
      ['transfer', /^(?:internal (?:usd |non-usd )?transfer(?:\s*\(pending supporting\))?|inter-?account transfer|内部转账|账户间转账|转账)$/],
      ['interest', /^(?:(?:bank |broker(?:age)? |margin )?interest(?: income| expense| received| paid)?|(?:银行|券商)?(?:结息|利息收入|利息支出))$/],
      ['dividend_tax', /^(?:(?:cash )?dividend(?: income| received| payment| withholding tax)?|(?:dividend )?withholding tax|(?:股息|分红|红利)(?:收入|到账|预扣税)?|预扣税)$/],
      ['fee', /^(?:(?:bank|custody|management|administration|audit|legal|service|broker(?:age)?) (?:fees?|charges?)|fees?|expenses?|bank charges|investment related expenses|secretarial and administration fees|银行手续费|托管费|管理费|行政费|审计费|律师费|手续费|费用)$/],
    ].filter(([, pattern]) => values.some(value => pattern.test(value)));
    return signals.length === 1 ? signals[0][0] : 'other';
  }

  const postedKey = (book, id) => JSON.stringify([String(book), String(id)]);
  function preprocessValues(row, { cutoff = '', posted = false, archive = null, opening = '' } = {}) {
    if (!Object.hasOwn(row, 'cash_preprocess') && !(row.source_id && row.batch_id)) return null;
    const state = row.cash_preprocess || {};
    const type = g.JECashPreprocess?.typeFor(row) || state.selection?.type || identify(row.account_name, row.description);
    const history = row.voucher_id != null || posted || (opening&&day(row.date)&&row.date<opening) || (cutoff && row.date && day(row.date) && row.date <= cutoff) ||
      (archive && row.date && day(row.date) && row.date >= archive.start && row.date <= archive.end) ||
      protectedFields.some(key => row[key]);
    return { type, status: history ? 'history' : state.decision ? 'recorded' : 'pending' };
  }

  function evidence(row, sources, batches) {
    const names = new Set();
    for (const record of [row, row.historical_cash]) {
      if (!record || typeof record !== 'object' || Array.isArray(record)) continue;
      for (const ref of Array.isArray(record.source_refs) && record.source_refs.length ? record.source_refs : [record]) {
        if (!ref || typeof ref !== 'object' || Array.isArray(ref)) continue;
        const src = first(ref.source_id, record.source_id), batch = first(ref.batch_id, record.batch_id);
        const name = first(ref.file_name, ref.source_file, ref.file, record.file_name, sources.get(src), batches.get(batch), src);
        const sheet = first(ref.sheet_name, ref.source_sheet, ref.sheet, record.sheet_name);
        const line = first(ref.source_row, ref.row) || (Array.isArray(ref.source_rows) ? ref.source_rows.map(txt).join('、') : '');
        const label = [name, sheet, line ? '第 ' + line + ' 行' : ''].filter(Boolean).join(' / ');
        if (label) names.add(label);
      }
      const raw = record.raw;
      const label = [raw?.Original_File, raw?.Original_Section, raw?.Original_Locator].map(txt).filter(Boolean).join(' / ');
      if (label) names.add(label);
    }
    return [...names].join('；');
  }

  function viewRows(dump, view, books, sources, batches, cutoffFor) {
    const result = [];
    const archives = new Map(view==='preprocess'&&g.JECashPreprocess?.archivePeriod
      ? [...books.keys()].map(id=>[id,g.JECashPreprocess.archivePeriod(dump,id)]) : []);
    const operating=new Map((dump.stores.books||[]).map(b=>[String(b.id),g.JEPeriods?.operatingScope(b)?.start||b.operating_start||'']));
    const posted = new Set(view === 'preprocess' ? (dump.stores.vouchers || []).flatMap(v =>
      (v.source_ids || []).map(id => postedKey(v.book_id, id))) : []);
    for (const row of dump.stores.flows || []) {
      const kind = view === 'cash' ? { type: first(row.account_name, row.rule_code), status: cashStatus(row) } :
        preprocessValues(row, { cutoff: cutoffFor(String(row.book_id)), posted: posted.has(postedKey(row.book_id, row.id)),
          archive: archives.get(String(row.book_id)),opening:operating.get(String(row.book_id)) });
      if (!kind) continue;
      const id = String(row.id), book = row.book_id == null ? '' : String(row.book_id), date = txt(row.date);
      const entity = first(books.get(book), row.entity, '未归属');
      const [bank, account, currency, description, rule_code] =
        [row.bank, row.acct, row.currency, row.description, row.rule_code].map(txt);
      const amount = row.amount_rounded ?? row.amount, usd = row.amount_usd;
      const source = evidence(row, sources, batches), sourceRow = first(row.source_row, row.row);
      const mark = view === 'preprocess' && row.cash_preprocess;
      const haystack = norm([id, date, entity, bank, account, currency, description, rule_code, source, sourceRow, row.entity,
        row.account_name, row.project, row.note, row.voucher_id, kind.type, kind.status, labels[kind.status],
        ...(view === 'preprocess' ? [preprocessTypes[kind.type], mark?.original?.account_name, mark?.original?.description, mark?.selection?.reason, mark?.decision?.reason] : [])].map(txt).join(' '));
      result.push({ row, book, id, date, entity, bank, account, currency, description, rule_code, source,
        ...kind, kind: kind.type, amount: finite(amount), usd: finite(usd), source_row: finite(sourceRow), haystack });
    }
    return result;
  }

  const supplementary = /[\u{10000}-\u{10FFFF}]/u;
  function compare(a, b) {
    if (a === b) return 0;
    // JS uses UTF-16 and SQLite uses UTF-8. Compare code points if supplementary characters occur.
    if (supplementary.test(a) || supplementary.test(b)) {
      const left = [...a], right = [...b];
      for (let i = 0; i < Math.min(left.length, right.length); i++) {
        const diff = left[i].codePointAt(0) - right[i].codePointAt(0);
        if (diff) return diff;
      }
      return left.length - right.length;
    }
    return a < b ? -1 : 1;
  }

  class FlowQueryBlocked extends Error {
    constructor(reason, message) {
      super(message);
      this.name = 'FlowQueryBlocked';
      this.reason = reason;
    }
  }

  // Optional cached projection for an immutable, already loaded JS snapshot.
  function createLocalReader(dump, { cutoffFor = id => dump._book_locks?.[id]?.cutoff || '' } = {}) {
    const books = byId(dump.stores.books), sources = byId(dump.stores.sources), batches = byId(dump.stores.batches);
    const views = new Map();
    function sorted(options) {
      if (options.book && !books.has(options.book)) throw new FlowQueryBlocked('unknown-book', '该主体不在当前账套工作区');
      if (!views.has(options.view)) views.set(options.view, viewRows(dump, options.view, books, sources, batches, cutoffFor));
      const filtered = views.get(options.view).filter(row =>
        (!options.book || row.book === options.book) && (!options.from || row.date >= options.from) &&
        (!options.through || (row.date && row.date <= options.through)) && (!options.type || row.type === options.type) &&
        (!options.status || row.status === options.status) && options.words.every(word => row.haystack.includes(word)));
      const direction = options.direction === 'asc' ? 1 : -1, sort = options.sort;
      filtered.sort((a, b) => {
        const left = a[sort], right = b[sort], missingLeft = left == null || left === '', missingRight = right == null || right === '';
        if (missingLeft !== missingRight) return missingLeft ? 1 : -1;
        const diff = missingLeft ? 0 : typeof left === 'number' ? left - right : compare(left, right);
        return diff * direction || compare(a.id, b.id);
      });
      return filtered;
    }
    function scan(options) {
      const filtered=sorted(options);
      const total = filtered.length, pageSize = options.pageSize, page = Math.min(options.page, Math.max(1, Math.ceil(total / pageSize)));
      const rows = filtered.slice((page - 1) * pageSize, page * pageSize).map(entry => entry.row);
      return { ok: true, source: 'js', view: options.view, rows, ids: rows.map(row => row.id), total, page, pageSize,
        revision: Number.isSafeInteger(dump._rev) ? dump._rev : null, workspaceId: null, dataVersion: null };
    }
    return { scan, query: input => scan(optionsFor(input)), scanAll: input => sorted(optionsFor(input)).map(entry=>entry.row) };
  }

  function queryLocal(dump, input, context) { return createLocalReader(dump, context).query(input); }

  function sameContext(a, b) {
    return !!a && !!b && a.workspaceId === b.workspaceId && a.instance === b.instance && a.revision === b.revision &&
      a.localRevision === b.localRevision && a.dataVersion === b.dataVersion &&
      a.headers['X-JE-Login'] === b.headers['X-JE-Login'];
  }

  async function query(input, { store = g.JEStore, getSnapshot, signal, fetch = g.fetch?.bind(g) } = {}) {
    const options = optionsFor(input);
    if (signal?.aborted) return null;
    const readContext = () => store?.getFlowQueryContext?.() || null;
    const context = readContext(), loaded = getSnapshot?.();
    const fallback = reason => {
      if (signal?.aborted || (context && !sameContext(context, readContext()))) return null;
      if (store?.canReadFlowSnapshot?.() === false) throw new FlowQueryBlocked('workspace-changed', '本机账套已改变，请重新打开窗口');
      if (store?.workspace?.identity_required &&
          (store.loginRequired || !store.requestHeaders?.()['X-JE-Login'])) {
        throw new FlowQueryBlocked('login', '请选择登录用户后继续');
      }
      const dump = getSnapshot?.();
      if (!dump) return null;
      const reader = createLocalReader(dump, { cutoffFor: store?.bookCutoff?.bind(store) });
      return { ...reader.scan(options), workspaceId: store?.workspace?.id || null, fallbackReason: reason };
    };
    if (!context || !fetch) return fallback(context ? 'unavailable' : 'local-snapshot');
    // getSnapshot should return an existing, immutable snapshot reference, never copy the whole account here.
    if (loaded && loaded._rev !== context.revision) return null;
    const { view, book, from, through, type, status, keyword, sort, direction, page, pageSize } = options;
    const params = new URLSearchParams({ view, book, from, through, type, status, keyword, sort, direction,
      page, pageSize, revision: context.revision, dataVersion: context.dataVersion });
    let response, result;
    try {
      response = await fetch('api/flow-query?' + params, {
        method: 'GET', cache: 'no-store', mode: 'same-origin', credentials: 'same-origin',
        redirect: 'error', headers: context.headers, signal,
      });
      result = await response.json().catch(() => null);
    } catch (_) {
      return fallback('unavailable');
    }
    if (signal?.aborted || !sameContext(context, readContext()) || (loaded && getSnapshot?.() !== loaded)) return null;
    const blocked = { 401: 'login', 403: 'origin', 409: 'snapshot-changed' }[response.status];
    if (blocked || result?.reason === 'unknown-book')
      throw new FlowQueryBlocked(result?.reason || blocked, result?.message || '请重新载入本机账套后继续');
    if (!response.ok || !result?.ok) return fallback('unavailable');
    if (result.workspaceId !== context.workspaceId || result.revision !== context.revision || result.dataVersion !== context.dataVersion)
      throw new FlowQueryBlocked('snapshot-changed', '账套快照已经变化，请载入最新数据');
    if (result.view !== view || result.pageSize !== pageSize || !Number.isSafeInteger(result.total) || result.total < 0 ||
        result.page !== Math.min(page, Math.max(1, Math.ceil(result.total / pageSize))) ||
        !Array.isArray(result.rows) || !Array.isArray(result.ids) ||
        result.rows.length !== Math.min(pageSize, result.total - (result.page - 1) * pageSize) ||
        result.rows.length !== result.ids.length ||
        result.rows.some((row, i) => !row || !isId(row.id) || row.id !== result.ids[i] || (book && String(row.book_id) !== book)))
      return fallback('unavailable');
    return { ...result, source: 'sqlite' };
  }

  const api = { query, queryLocal, createLocalReader, cashStatus, preprocessValues, labels, preprocessTypes,
    sorts: Object.freeze(sorts), FlowQueryBlocked };
  g.JEFlowQuery = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);


/* 原件仅保存在本机账套，SHA-256 去重；浏览器和 Node 共用，无第三方依赖。 */
(function (global) {
  'use strict';
  let archiveQueue = Promise.resolve();
  function asBytes(value) {
    if (Object.prototype.toString.call(value) === '[object ArrayBuffer]') return new Uint8Array(value.slice(0));
    if (ArrayBuffer.isView(value)) return new Uint8Array(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
    throw new TypeError('原件必须是 ArrayBuffer 或 Uint8Array');
  }
  function encode(bytes) {
    if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64');
    const parts = [];
    for (let i = 0; i < bytes.length; i += 0x8000) parts.push(String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000)));
    return global.btoa(parts.join(''));
  }
  function decode(text) {
    if (typeof text !== 'string' || (text.length % 4 || /[^A-Za-z0-9+/=]/.test(text) || text.indexOf("=") !== -1 && !/^[^=]*={1,2}$/.test(text))) throw new Error('原件 base64 无效');
    if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(text, 'base64'));
    const binary = global.atob(text), bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }
  // file:// 某些浏览器未提供 SubtleCrypto，保留纯 JS SHA-256 兜底。
  function sha256JS(input) {
    const k = [0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
      0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
      0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
      0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
      0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
      0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
      0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
      0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2];
    const h = [0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19];
    const padded = new Uint8Array(Math.ceil((input.length + 9) / 64) * 64), w = new Int32Array(64);
    padded.set(input); padded[input.length] = 0x80;
    const view = new DataView(padded.buffer);
    view.setUint32(padded.length - 8, Math.floor(input.length / 0x20000000));
    view.setUint32(padded.length - 4, (input.length * 8) >>> 0);
    const rr = (v, n) => (v >>> n) | (v << (32 - n));
    for (let offset = 0; offset < padded.length; offset += 64) {
      for (let i = 0; i < 16; i++) w[i] = view.getInt32(offset + i * 4);
      for (let i = 16; i < 64; i++) {
        const a = w[i - 15], b = w[i - 2];
        w[i] = (w[i - 16] + (rr(a, 7) ^ rr(a, 18) ^ (a >>> 3)) + w[i - 7] + (rr(b, 17) ^ rr(b, 19) ^ (b >>> 10))) | 0;
      }
      let [a,b,c,d,e,f,g,z] = h;
      for (let i = 0; i < 64; i++) {
        const t1 = (z + (rr(e, 6) ^ rr(e, 11) ^ rr(e, 25)) + ((e & f) ^ (~e & g)) + k[i] + w[i]) | 0;
        const t2 = ((rr(a, 2) ^ rr(a, 13) ^ rr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
        z = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
      }
      [a,b,c,d,e,f,g,z].forEach((v, i) => { h[i] = (h[i] + v) | 0; });
    }
    return h.map(v => (v >>> 0).toString(16).padStart(8, '0')).join('');
  }
  async function digest(bytes) {
    if (global.crypto && global.crypto.subtle) {
      const result = await global.crypto.subtle.digest('SHA-256', bytes);
      return Array.from(new Uint8Array(result), b => b.toString(16).padStart(2, '0')).join('');
    }
    if (typeof require === 'function') return require('node:crypto').createHash('sha256').update(bytes).digest('hex');
    return sha256JS(bytes);
  }
  function names(values) { return Array.from(new Set(values.flat().filter(v => typeof v === 'string' && v.trim()).map(v => v.trim()))); }
  function store() {
    if (global.JEStore) return global.JEStore;
    if (typeof require === 'function') return require('./storage');
    throw new Error('本地存储尚未就绪');
  }
  function safeFilename(name) {
    return typeof name === 'string' && name.length > 0 && name.length <= 255 && name === name.trim() &&
      !/[\x00-\x1f\x7f<>:"/\\|?*]/.test(name) && !/[. ]$/.test(name) &&
      !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name) && /\.(xlsx|xls|csv)$/i.test(name);
  }
  const api = {
    lastOpenResult: null,
    sha256Text(text) { return sha256JS(new TextEncoder().encode(text)); },
    async prepare(name, buffer, kind) {
      if (typeof name !== 'string' || !name.trim()) throw new Error('原件文件名不能为空');
      const bytes = asBytes(buffer), sha256 = await digest(bytes), role = typeof kind === 'string' ? kind.trim() : 'import';
      return { id: sha256, sha256, name: name.trim(), names: [name.trim()], kind: role || 'import',
        kinds: [role || 'import'], roles: [role || 'import'], content_b64: encode(bytes), size: bytes.length, at: new Date().toISOString() };
    },
    async verifyRecord(record) {
      if (!record || typeof record.name !== 'string' || !record.name.trim()) throw new Error('原件缺少文件名');
      for (const field of ['names', 'roles', 'kinds']) {
        if (record[field] != null && (!Array.isArray(record[field]) || record[field].some(value => typeof value !== 'string'))) throw new Error('原件 ' + field + ' 必须是字符串数组');
      }
      if (record.stored_on_server === true && record.content_b64 == null) {
        if (!/^[0-9a-f]{64}$/.test(String(record.id || '')) || record.id !== record.sha256) throw new Error('原件哈希无效');
        return true;
      }
      const bytes = api.bytes(record), sha256 = await digest(bytes);
      if (record.id !== sha256 || record.sha256 !== sha256 || record.size !== bytes.length) throw new Error('原件哈希或大小与内容不一致');
      return true;
    },
    async ensureBytes(record) {
      if (!record || typeof record !== 'object') throw new Error('原件记录无效');
      if (typeof record.content_b64 === 'string') return record;
      if (record.stored_on_server === true && global.JEStore && global.JEStore.mode === 'server') {
        const res = await global.fetch('api/sources/' + encodeURIComponent(record.id), { headers: global.JEStore.requestHeaders() });
        const data = await res.json();
        if (!res.ok || !data.ok || typeof data.content_b64 !== 'string') throw new Error(data.message || '读取原件内容失败');
        record.content_b64 = data.content_b64;
        return record;
      }
      throw new Error('原件缺少内容');
    },
    archive(record) {
      // 同一内容被不同导入角色同时归档时，别名合并也必须串行。
      const work = archiveQueue.then(async () => {
        const incoming = JSON.parse(JSON.stringify(record));
        await api.verifyRecord(incoming);
        const sha256 = incoming.sha256;
        const s = store(), old = await s.get('sources', sha256);
        if (old && (old.sha256 !== sha256 || (old.content_b64 != null && old.content_b64 !== incoming.content_b64) || (old.size != null && old.size !== incoming.size))) throw new Error('同一原件 ID 的内容冲突');
        const merged = { ...incoming, ...(old || {}), id: sha256, sha256,
          names: names([old && old.name, old && old.names, incoming.name, incoming.names]),
          kinds: names([old && old.kind, old && old.kinds, incoming.kind, incoming.kinds]),
          roles: names([old && old.role, old && old.roles, old && old.kind, incoming.role, incoming.roles, incoming.kind]) };
        if (!merged.names.length) throw new Error('原件缺少文件名');
        merged.name = (old && old.name) || incoming.name || merged.names[0];
        await s.put('sources', merged);
        await s.flush();
        return JSON.parse(JSON.stringify(merged));
      });
      archiveQueue = work.catch(() => {});
      return work;
    },
    bytes(record) {
      if (!record || typeof record !== 'object') throw new Error('原件记录无效');
      const bytes = decode(record.content_b64);
      if (record.size != null && (!Number.isSafeInteger(record.size) || record.size < 0 || record.size !== bytes.length)) throw new Error('原件字节数不一致');
      return bytes;
    },
    downloadBlob(record) {
      const ext = String(record.name || '').split('.').pop().toLowerCase();
      const type = { xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', xls: 'application/vnd.ms-excel', csv: 'text/csv' }[ext] || 'application/octet-stream';
      return new Blob([api.bytes(record)], { type });
    },
    async openExcel(name, blob) {
      let result;
      try {
        if (!safeFilename(name)) throw new Error('文件名无效，仅支持安全的 .xlsx/.xls/.csv 文件名');
        if (global.JEStore && global.JEStore.mode !== 'server') throw new Error('当前模式不支持直接打开 Excel，请下载文件');
        if (!blob || typeof blob.arrayBuffer !== 'function') throw new Error('待打开文件无效');
        const content_b64 = encode(new Uint8Array(await blob.arrayBuffer()));
        const headers = global.JEStore && global.JEStore.requestHeaders ? global.JEStore.requestHeaders({ 'Content-Type': 'application/json' }) : { 'Content-Type': 'application/json' };
        const response = await global.fetch('api/open-excel', { method: 'POST', headers, body: JSON.stringify({ filename: name, content_b64 }) });
        result = await response.json();
        result.ok = response.ok && (result.ok === true || result.ok === 1);
        if (!result.ok) result.message = result.message || result.error || '未能打开 Excel，请下载文件';
      } catch (e) { result = { ok: false, message: e.message }; }
      api.lastOpenResult = result;
      if (typeof global.dispatchEvent === 'function' && typeof global.CustomEvent === 'function') global.dispatchEvent(new global.CustomEvent('je:open-excel', { detail: result }));
      return result.ok === true;
    },
  };
  global.JESources = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);


/* Versioned journal summary. Free review notes and source paths are never template inputs. */
(function(g){
  'use strict';
  const VERSION=1, text=x=>x==null?'':String(x).trim(), valid=d=>g.JEEngine.validDate(d);
  const key=(a,b)=>JSON.stringify([text(a),text(b)]);
  const labels={BANK_INTEREST:'银行结息',BANK_CHARGES:'银行手续费',CUSTODY_FEE:'托管费',
    FX_TRANSFER:'换汇',INTERNAL_TRANSFER:'内部转账',DIVIDEND_INCOME:'收到股息',WITHHOLDING_TAX:'股息预扣税'};
  const investmentLabels={BUY:'买入',SELL:'卖出',MARK:'期末估值调整',OPENING:'期初持仓',
    DIV_ACCRUAL:'计提股息',DIV_SETTLED:'收到股息（核销）',DIV_INCOME:'收到股息',SPLIT:'拆股'};
  const hasCJK=s=>/[\u4e00-\u9fff]/.test(text(s));
  const enRuleLabels={BANK_INTEREST:'Bank Interest',BANK_CHARGES:'Bank Charges',CUSTODY_FEE:'Custody Fee',
    FX_TRANSFER:'FX Transfer',INTERNAL_TRANSFER:'Internal Transfer',DIVIDEND_INCOME:'Dividend Income',
    WITHHOLDING_TAX:'Withholding Tax',RELATED_PARTY_IN:'Related Party Transfer In',
    RELATED_PARTY_OUT:'Related Party Transfer Out',RELATED_PARTY_ADVANCE_OUT:'Related Party Advance',
    BROKER_DATA_SERVICE_FEE:'Broker Data Service Fee',H2_Q3_BORROW_FEE:'Borrow Fee',
    CONFIRMED_CASH_1211000:'Investment Contribution',
    CONFIRMED_SIGNED_PE_SUBSCRIPTION_1211000:'Investment Contribution',
    CONFIRMED_SIGNED_PE_SUBSCRIPTION_3250100:'Capital Subscription',
    CONFIRMED_SIGNED_REDEMPTION_1211000:'Investment Redemption',
    CONFIRMED_SIGNED_REDEMPTION_3250300:'Capital Redemption',
    VERIFIED_ACCRUAL_PAYMENT_2121000:'Accrual Payment',BUSINESS:'Business Entry'};
  const enInvestLabels={BUY:'Buy',SELL:'Sell',MARK:'Valuation Adjustment',OPENING:'Opening Position',
    DIV_ACCRUAL:'Dividend Accrual',DIV_SETTLED:'Dividend Received',DIV_INCOME:'Dividend Income',SPLIT:'Stock Split'};
  const cashTypes={fx:'FX Transfer','fx-usd':'FX Transfer (with USD)','fx-cross':'FX Transfer (non-USD)',
    transfer:'Internal Transfer','@related-party':'Related Party Transfer',interest:'Bank Interest',
    broker_allocation:'Broker Interest Allocation',fee:'Fees',dividend_tax:'Dividend and Withholding Tax',
    investment:'Security Trade',investment_contribution:'Investment Contribution',investment_distribution:'Investment Distribution / Redemption',
    investment_redemption:'Investment Distribution / Redemption',subscription:'Capital Subscription',capital_redemption:'Capital Redemption / Distribution',
    other:'Pending Supporting',no_voucher:'No Journal Entry'};
  const activityLabels={BUY:'Share purchase',SELL:'Share sale',MARK:'NAV as at',DIV_ACCRUAL:'Dividend receivable',
    DIV_SETTLED:'Settle dividend receivable',DIV_INCOME:'Dividend income'};
  const cashTypeAliases={'申购/缴款':'Capital Subscription','对外投资':'Investment Contribution',
    '提取/赎回':'Capital Redemption / Distribution','Capital Redemption':'Capital Redemption / Distribution',
    '对外投资赎回':'Investment Distribution / Redemption','Investment Redemption':'Investment Distribution / Redemption','Investment Distribution':'Investment Distribution / Redemption',
    'Investment':'Security Trade','Cash held at IB - USD':'USD FX transfer','Accruals':'Fees',
    'Internal transfer（Pending Supporting）':'Related Party Transfer','Internal transfer (Pending Supporting)':'Related Party Transfer',
    'Other':'Pending Supporting'};
  const cashType=kind=>cashTypes[kind]||enRuleLabels[kind]||cashTypeAliases[kind]||(!hasCJK(kind)?text(kind):'');
  const businessType=e=>(e.category==='dividend'?
    {opening:'Opening Dividend Receivable',accrual:'Dividend Accrual',settlement:'Dividend Receipt',withholding:'Withholding Tax'}:
    {opening:'Opening Expense Payable',accrual:'Expense Accrual',settlement:'Expense Payment'})[e.kind]||'Business Entry';
  const investmentActivity=(kind,option=false)=>(option&&{BUY:'Option purchase',SELL:'Option sale'}[kind])||
    activityLabels[kind]||enInvestLabels[kind]||'Unclassified';
  function cleanCashDesc(f){
    let cur=text(f?.description);
    if(cur.includes(' | ')){
      const parts=cur.split(' | '), head=parts[0].trim(), tail=parts.slice(1).join(' | ');
      if(head&&hasCJK(tail))cur=head;
    }
    if(cur&&!hasCJK(cur))return cur;
    const orig=text(f?.cash_preprocess?.original?.description);
    if(orig&&!hasCJK(orig))return orig;
    const acct=text(f?.account_name);
    if(acct&&!hasCJK(acct))return acct;
    return '';
  }
  const cashSourceType=(f,type=g.JECashPreprocess?.typeFor(f))=>cashType(f?.account_name)||cashType(type)||'Bank Transaction';
  const cashDescription=f=>cleanCashDesc(f)||cashSourceType(f);
  function translateManualDesc(raw,fallbackDate){
    const s=text(raw);
    if(s&&!hasCJK(s))return s;
    let out=s
      .replace(/分红到账/g,'Dividend receipt')
      .replace(/预扣税计提/g,'withholding tax accrual')
      .replace(/预扣税/g,'withholding tax')
      .replace(/调整/g,'adjustment')
      .replace(/计提/g,'accrual')
      .replace(/手工凭证/g,'Manual Journal Entry')
      .replace(/，/g,', ').replace(/；/g,'; ').replace(/：/g,': ').replace(/。/g,'')
      .replace(/\s+/g,' ').replace(/\s+,/g,',').trim();
    if(out&&!hasCJK(out))return out;
    const ascii=out.replace(/[\u4e00-\u9fff]+/g,' ').replace(/\s+/g,' ').trim();
    return ascii?(ascii+' - Manual Journal Entry'):join('Manual Journal Entry',day(fallbackDate));
  }
  function englishBankDesc(v,list,bizRecord,asset){
    if(v?.entry_mode==='manual')return translateManualDesc(text(v.description||v.lines?.[0]?.desc),v.date);
    const descs=[...new Set((list||[]).map(cleanCashDesc).filter(Boolean))];
    if(v?.custody_monthly)return descs.length===1?descs[0]:('IBKR Monthly Custody Fee - '+(day(v.date)||'').slice(0,7));
    if(descs.length===1)return descs[0];
    if(descs.length>1){
      if(v?.rule_code==='FX_TRANSFER')return descs.find(d=>/^FX\b/i.test(d))||descs.slice(0,2).join(' / ');
      if(descs.length===2)return descs.join(' / ');
      return descs[0];
    }
    if(bizRecord?.value){
      const e=bizRecord.value;
      if(text(e.note)&&!hasCJK(e.note))return text(e.note);
      const subj=!hasCJK(asset?.name)?text(asset?.name):(!hasCJK(e.subject)?text(e.subject):'');
      return [e.category==='dividend'?'Dividend':'Expense',
        e.kind==='accrual'?'Accrual':e.kind==='withholding'?'Withholding Tax':'Settlement',
        subj,currency(e.ccy),day(e.date||v?.date)].filter(Boolean).join(' | ');
    }
    const ruleLabel=enRuleLabels[v?.rule_code]||(!hasCJK(v?.rule_code)?text(v?.rule_code):'')||'Journal Entry';
    const fallback=[ruleLabel,text(list?.[0]?.bank),currency(list?.[0]?.currency||v?.lines?.[0]?.currency),day(v?.date)].filter(Boolean).join(' | ');
    return !hasCJK(fallback)?fallback:('Journal Entry | '+day(v?.date));
  }
  function englishInvestment(v,e,asset){
    const kind=e?.kind||v?.kind, label=e?.raw?.Option_Event==='EXPIRY'?'Option expiration':enInvestLabels[kind]||'Investment Entry';
    const rawName=!hasCJK(asset?.name)?text(asset?.name):'', rawTicker=!hasCJK(asset?.ticker||asset?.bbg)?text(asset?.ticker||asset?.bbg):'';
    const assetLabel=rawName&&rawTicker&&!rawName.toUpperCase().includes(rawTicker.toUpperCase())?(rawName+' ('+rawTicker+')'):
      (rawName||rawTicker||(!hasCJK(v?.asset)?text(v?.asset):''));
    const qty=Number.isFinite(e?.qty)&&['BUY','SELL','OPENING'].includes(kind)?
      String(e.qty)+(asset?.classification==='Listed Option'?' contracts':' shares'):'';
    const ccy=currency(e?.ccy||asset?.ccy||v?.lines?.[0]?.currency);
    const dt=day(e?.date||v?.date), st=day(e?.settleDate);
    return [label,assetLabel,qty,ccy,dt&&['BUY','SELL'].includes(kind)?'Trade '+dt:dt,st?'Settle '+st:''].filter(Boolean).join(' | ');
  }
  const join=(...a)=>a.filter(x=>x!=null&&x!=='').join('｜');
  const canonical=x=>x==null?'null':Array.isArray(x)?'['+x.map(canonical).join(',')+']':
    typeof x==='object'?'{'+Object.keys(x).filter(k=>x[k]!==undefined).sort().map(k=>JSON.stringify(k)+':'+canonical(x[k])).join(',')+'}':JSON.stringify(x);
  const pick=(x,keys)=>Object.fromEntries(keys.map(k=>[k,x?.[k]??null]));
  const cents=x=>Number.isFinite(x)&&Number.isSafeInteger(Math.round(x*100))?g.JEEngine.toCents(x):null;
  const day=x=>valid(x)?x:null;
  const assetText=a=>a?Array.from(new Set([text(a.name),text(a.bbg||a.ticker||a.key)].filter(Boolean))).join(' '):'标的待确认';
  const currency=x=>/^[A-Z][A-Z0-9]{2,9}$/.test(text(x))?text(x):'';
  const financial=v=>(v?.lines||[]).map(l=>pick(l,['role','dr_cr','code','currency','amount_cents','usd_cents','project','source_flow_id']));
  const locator=f=>[f?.source_id??null,f?.sheet_name??f?.source_sheet??null,f?.source_row??null,
    f?.origin_evidence?pick(f.origin_evidence,['sha256','sheet','section','page','row','leg_id']):null];
  const flowFact=f=>[text(f.id),day(f.date),text(f.bank),text(f.acct),currency(f.currency),
    cents(f.amount),cents(f.amount_rounded_override??f.amount_rounded??f.amount),cents(f.amount_usd_override??f.amount_usd),locator(f)];
  const ruleFact=r=>r?{...pick(r,['code','action','match_expr','direction','priority','tiny_policy','pairing','expression_version','effective_from','effective_to']),
    lines:(r.lines||[]).map(l=>Object.fromEntries(Object.entries(l).filter(([k])=>k!=='desc_expr'&&k!=='description')))}:null;
  function stamp(summary,basis,missing=[]) {
    return {summary,summary_version:VERSION,
      summary_basis_hash:g.JESources.sha256Text(canonical([VERSION,basis,summary])),missing};
  }
  function bank(v,flows=[]) {
    const f=flows[0], code=text(v.rule_code||f?.rule_code), date=day(v.date||f?.date);
    const sorted=flows.map(flowFact).sort((a,b)=>a[0]<b[0]?-1:a[0]>b[0]?1:0);
    const missing=[];
    if(!flows.length||flows.some(x=>!x.source_id&&!x.origin_evidence))missing.push('原件定位待补');
    const fee=v.manual_pair_snapshot?.fee;
    const signed=f=>(f.amount_rounded_override??f.amount_rounded??f.amount)+(f.currency==='USD'&&fee?fee.usd_cents/100:0);
    const first=flows.filter(f=>signed(f)<0), second=flows.filter(f=>signed(f)>0);
    const only=xs=>Array.from(new Set(xs.filter(Boolean))).sort().join('/');
    const banks=only(flows.map(f=>text(f.bank))), ccys=only(flows.map(f=>currency(f.currency)));
    let summary;
    if(v.custody_monthly)summary=join('月度托管费',banks,currency(v.custody_monthly.currency),day(v.custody_monthly.date)?.slice(0,7));
    else if(v.fx_fee_verified)summary=join('换汇佣金',banks,ccys,date);
    else if(code==='FX_TRANSFER'||v.fx_source_verified) {
      const a=only(first.map(f=>currency(f.currency))), b=only(second.map(f=>currency(f.currency)));
      if(!a||!b)missing.push('换汇双边待确认');
      summary=join('换汇',a&&b?a+'→'+b:'方向待确认',fee?'含 USD 手续费':'',banks,date);
    } else if(code==='INTERNAL_TRANSFER'||v.paired||v.manual_pair_snapshot) {
      const a=only(first.map(f=>text(f.acct))), b=only(second.map(f=>text(f.acct)));
      if(!a||!b)missing.push('配对对手待确认');
      summary=join(labels[code]||'配对入账',a&&b?a+'→'+b:'对手待确认',ccys,date);
    } else {
      if(!code)missing.push('适用规则待确认');
      summary=join(labels[code]||(code?'按规则入账':'银行流水待确认'),labels[code]?'':code,banks,ccys,date);
    }
    return stamp(summary,{product:'bank',book:v.book_id??f?.book_id,date,code,rows:sorted,lines:financial(v),
      rule:ruleFact(v.rule_snapshot),custody:pick(v.custody_monthly,['date','currency','rate']),
      fx:pick(v.fx_source_verified,['date','basis','cc','gross','fee']),fx_fee:pick(v.fx_fee_verified,['gross_usd_cents','fee_usd_cents'])},missing);
  }
  function business(row,asset,flow,v) {
    const e=row?.value||row, bid=row?.book_id??v?.book_id, missing=[];
    if(!e)return stamp(join('业务依据待补',day(v?.date)),[bid,v?.biz_event_id,day(v?.date)],['业务确认记录待补']);
    const div=e.category==='dividend', cash=['settlement','withholding'].includes(e.kind), c=currency(e.ccy);
    const action=div?{opening:'期初应收股息',accrual:'计提股息',settlement:'收到股息',withholding:'股息预扣税'}[e.kind]:
      {opening:'期初未付费用',accrual:'计提费用',settlement:'支付费用'}[e.kind];
    if(div&&!asset)missing.push('标的待确认');
    if(cash? !flow||!flow.source_id&&!flow.origin_evidence : !e.source_id&&!e.evidence_refs?.length)
      missing.push('原件定位待补');
    const label=div?assetText(asset):labels[flow?.rule_code]||'';
    const summary=join(action||'业务待确认',label,text(flow?.bank),c,day(e.date));
    const facts=pick(e,['kind','category','date','ccy','flow_id','asset_key','mode','target','receipt_id','amount_cents','usd_cents',
      'tax_cents','tax_usd','control','pnl','fx_code','tax_code','project']);
    return stamp(summary,{product:'business',book:bid,event:row?.id??v?.biz_event_id??null,facts,source:flow?flowFact(flow):null,
      applied:v?.biz_basis??null,lines:financial(v),identifier:asset?.bbg||asset?.ticker||asset?.key||null},missing);
  }
  function investment(bid,v,event,asset) {
    const e=event||v, missing=[];
    if(!asset)missing.push('标的待确认');
    if(!event||!event.source_id&&!event.raw?.Original_SHA256)missing.push('原件定位待补');
    const qty=Number.isFinite(e.qty)&&['BUY','SELL','OPENING'].includes(e.kind)?
      String(e.qty)+(asset?.classification==='Listed Option'?'张':'股'):'';
    const date=day(e.date), settle=day(e.settleDate);
    const summary=join(investmentLabels[e.kind]||'投资事项待确认',assetText(asset),currency(e.ccy||asset?.ccy),qty,
      date&&['BUY','SELL'].includes(e.kind)?'成交'+date:date,settle?'交收'+settle:'');
    return stamp(summary,{product:'investment',book:bid,key:v.key,
      facts:pick(e,['asset','kind','date','settleDate','ccy','qty','qtyAfter','bank','dividendBasis','dividendRef']),
      original:pick(e.raw,['Original_SHA256','Original_Worksheet','Original_Section','Original_Row','Original_Locator']),
      source:locator(e),accrual:v.accrualKey??null,fx:v.fx??null,wac:v.wac??null,lines:financial(v),
      identifier:asset?.bbg||asset?.ticker||asset?.key||null},missing);
  }
  function attach(v,summary) {
    const {missing,...fields}=summary;
    return {...v,...fields,description:fields.summary,lines:(v.lines||[]).map(l=>({...l,desc:fields.summary}))};
  }
  function create(d) {
    const s=d.stores, lookup=name=>new Map((s.meta||[]).filter(r=>r.key===name).map(r=>[key(r.book_id,r.value.key),r.value]));
    const flows=new Map((s.flows||[]).map(f=>[key(f.book_id,f.id),f]));
    const biz=new Map((s.meta||[]).filter(r=>r.key==='biz.event').map(r=>[key(r.book_id,r.id),r]));
    const assets=lookup('inv.asset'), events=lookup('inv.event');
    const bookAsset=(id,a)=>assets.get(key(id,a));
    const bookAssetList=new Map();
    for(const r of (s.meta||[])){
      if(r.key==='inv.asset'&&r.value?.key){
        const bid=text(r.book_id);
        if(!bookAssetList.has(bid))bookAssetList.set(bid,[]);
        bookAssetList.get(bid).push(r.value);
      }
    }
    const SOI_CODES=new Set(['1211000','1211001','1212000','1216000','1217000','4100006','4100010','5100053','6100001','6200001']);
    const NON_SOI_RULES=new Set(['BANK_INTEREST','BANK_CHARGES','CUSTODY_FEE','FX_TRANSFER','INTERNAL_TRANSFER',
      'RELATED_PARTY_IN','RELATED_PARTY_OUT','RELATED_PARTY_ADVANCE_OUT','BROKER_DATA_SERVICE_FEE','H2_Q3_BORROW_FEE',
      'CONFIRMED_SIGNED_PE_SUBSCRIPTION_3250100','CONFIRMED_SIGNED_REDEMPTION_3250300']);
    const matchBookAsset=(bookId,hint)=>{
      const raw=text(hint).toUpperCase();
      if(!raw)return '';
      const list=bookAssetList.get(text(bookId))||[];
      if(!list.length)return '';
      let bestName='', bestScore=0;
      const norm=x=>String(x||'').toUpperCase().replace(/[^A-Z0-9\u4e00-\u9fff]+/g,' ').trim();
      const rawNorm=' '+norm(raw)+' ';
      for(const a of list){
        const name=text(a.name), deal=text(a.deal), ticker=text(a.ticker||a.bbg);
        const candidates=[[name,100],[deal,80]];
        if(ticker){
          const baseT=ticker.split('.')[0].trim();
          if(baseT.length>=3)candidates.push([baseT,70]);
          if(ticker.length>=3)candidates.push([ticker,75]);
        }
        for(const [cand,base] of candidates){
          const cn=norm(cand);
          if(cn.length<3)continue;
          if(rawNorm.includes(' '+cn+' ')){
            const score=base+cn.length;
            if(score>bestScore){bestScore=score;bestName=name||deal;}
          }
        }
      }
      if(bestName)return bestName;
      if(/\bGOLDWIND\b/.test(raw)){
        const gw=list.find(a=>/GOLDWIND|2208/i.test(text(a.name)+' '+text(a.ticker)+' '+text(a.bbg)));
        if(gw)return text(gw.name||gw.deal);
      }
      if(/\bMICROSOFT\b/.test(raw)){
        const msft=list.find(a=>/MICROSOFT|MSFT/i.test(text(a.name)+' '+text(a.ticker)+' '+text(a.bbg)));
        if(msft)return text(msft.name||msft.deal);
      }
      if(/\bBYD\b/.test(raw)){
        const byd=list.find(a=>/\bBYD\b|1211/i.test(text(a.name)+' '+text(a.ticker)+' '+text(a.bbg)));
        if(byd)return text(byd.name||byd.deal);
      }
      if(/\bUNITE GROUP\b/.test(raw)){
        const utg=list.find(a=>/UNITE|UTG/i.test(text(a.name)+' '+text(a.ticker)+' '+text(a.bbg)));
        if(utg)return text(utg.name||utg.deal);
      }
      if(/\bBRITISH LAND\b/.test(raw)){
        const bl=list.find(a=>/BRITISH LAND|BLND/i.test(text(a.name)+' '+text(a.ticker)+' '+text(a.bbg)));
        if(bl)return text(bl.name||bl.deal);
      }
      if(/\bALPHABET INC\b/.test(raw)){
        const clsC=/\bCL\s*C\b|\bCLASS\s*C\b/i.test(raw);
        const goog=list.find(a=>clsC?/GOOG\b/i.test(text(a.ticker||a.bbg)):/GOOGL|CL\s*A/i.test(text(a.name)+' '+text(a.ticker||a.bbg)));
        if(goog)return text(goog.name||goog.deal);
      }
      return '';
    };
    const resolveBankSoiProject=(v,list,r,a)=>{
      if(NON_SOI_RULES.has(text(v?.rule_code)))return '';
      if(a&&(text(a.name)||text(a.deal)))return text(a.name||a.deal);
      const e=r?.value;
      const hints=[v?.description,e?.subject,...(list||[]).map(f=>f.description),...(v?.lines||[]).map(l=>l.desc)].filter(Boolean).join(' ');
      if(e&&(e.category==='investment'||e.category==='dividend')){
        const matched=matchBookAsset(v.book_id,e.subject)||matchBookAsset(v.book_id,hints);
        return matched||text(e.subject);
      }
      const rc=text(v?.rule_code);
      const hasSoiLine=(v?.lines||[]).some(l=>SOI_CODES.has(text(l.code)));
      const isSoiRule=rc==='DIVIDEND_INCOME'||rc==='WITHHOLDING_TAX'||rc==='CONFIRMED_CASH_1211000'||
        rc==='CONFIRMED_SIGNED_PE_SUBSCRIPTION_1211000'||rc==='CONFIRMED_SIGNED_REDEMPTION_1211000'||rc.startsWith('CASH_DIST_');
      if(!isSoiRule&&!hasSoiLine)return '';
      for(const f of (list||[])){
        const dec=f.cash_preprocess?.decision;
        if(dec?.asset_key){const da=bookAsset(v.book_id,dec.asset_key);if(da)return text(da.name||da.deal);}
        if(dec?.event_key){const ev=events.get(key(v.book_id,dec.event_key));const ea=ev?bookAsset(v.book_id,ev.asset):null;if(ea)return text(ea.name||ea.deal);}
        if(text(f.project))return matchBookAsset(v.book_id,f.project)||text(f.project);
        if(rc==='CONFIRMED_SIGNED_REDEMPTION_1211000'||rc==='CONFIRMED_SIGNED_PE_SUBSCRIPTION_1211000'){
          const reason=text(dec?.reason);
          if(/收回对\s*FHA\b/.test(reason))return 'FHA';
          if(/收回对\s*FHB\b|来自\s*FHB\b/.test(reason))return 'FHB';
          if(/收回对\s*FHC\b|对\s*FHC\b/.test(reason))return 'FHC';
          const fd=text(f.description).toUpperCase();
          const segment=fd.match(/\bFH SAMPLE\s+(FHA|FHB|FHC)\b/);
          if(segment)return segment[1];

        }
      }
      return matchBookAsset(v.book_id,hints);
    };
    function bankSummary(v){
      if(v.biz_event_id){
        const r=biz.get(key(v.book_id,v.biz_event_id)), e=r?.value;
        return business(r,bookAsset(v.book_id,e?.asset_key),flows.get(key(v.book_id,e?.flow_id)),v);
      }
      return bank(v,(v.source_ids||[]).map(id=>flows.get(key(v.book_id,id))).filter(Boolean));
    }
    const investSummary=(id,v)=>investment(id,v,events.get(key(id,v.key)),bookAsset(id,v.asset));
    const preserve=v=>v.historical_import||g.JEPeriods?.isReference(d,v.book_id,v.date);
    const exportBank=v=>{
      const r=v.biz_event_id?biz.get(key(v.book_id,v.biz_event_id)):null, e=r?.value;
      const list=(v.source_ids||[]).map(id=>flows.get(key(v.book_id,id))).filter(Boolean);
      if(e?.flow_id!=null&&!list.length){const bf=flows.get(key(v.book_id,e.flow_id));if(bf)list.push(bf);}
      const a=bookAsset(v.book_id,e?.asset_key);
      const proj=resolveBankSoiProject(v,list,r,a);
      if(preserve(v)){
        if(!proj||!(v.lines||[]).some(l=>!text(l.project)))return v;
        return {...v,lines:(v.lines||[]).map(l=>({...l,project:text(l.project)||proj}))};
      }
      const desc=englishBankDesc(v,list,r,a);
      return {...v,description:desc,lines:(v.lines||[]).map(l=>({...l,desc,project:text(l.project)||proj}))};
    };
    const exportInvestment=(id,v)=>{
      const a=bookAsset(id,v.asset), e=events.get(key(id,v.key));
      const desc=englishInvestment(v,e,a);
      const proj=text(a?.name||a?.deal||v.asset);
      return {...v,description:desc,lines:(v.lines||[]).map(l=>({...l,desc,project:text(l.project)||proj}))};
    };
    return {bank:bankSummary,investment:investSummary,exportBank,exportInvestment,
      displayBusiness:r=>{
        const e=r.value, flow=flows.get(key(r.book_id,e.flow_id));
        return englishBankDesc({date:e.date,rule_code:'BUSINESS'},flow?[flow]:[],r,bookAsset(r.book_id,e.asset_key));
      },
      business:r=>business(r,bookAsset(r.book_id,r.value.asset_key),flows.get(key(r.book_id,r.value.flow_id))),
      investmentEvent:r=>investment(r.book_id,r.value,r.value,bookAsset(r.book_id,r.value.asset)),
      flow:f=>{
        const decision=f.cash_preprocess?.decision;
        if(decision?.route==='investment'){
          const e=events.get(key(f.book_id,decision.event_key)), a=bookAsset(f.book_id,e?.asset);
          return stamp(join('投资交收',assetText(a),f.bank,currency(f.currency),day(f.date)),
            [f.book_id,flowFact(f),decision.event_key,e?.asset??null],a?[]:['标的待确认']);
        }
        if(decision?.route==='transfer_reconcile'||decision?.route==='tiny_fx')return stamp(
          join(decision.route==='transfer_reconcile'?'内部转账，仅对账':'换汇分位尾差，仅对账',f.bank,currency(f.currency),day(decision.transfer_bank_day||f.date)),
          [f.book_id,flowFact(f),decision.transfer_flow_ids??null,decision.transfer_bank_day??null]);
        if(decision?.route==='allocation'||f.interest_transfer_reconciled)return stamp(
          join('券商利息分配',f.bank,currency(f.currency),day(f.date)),[f.book_id,flowFact(f),decision?.allocation_ids??null]);
        const members=decision?.fx_flow_ids?.map(id=>flows.get(key(f.book_id,id))).filter(Boolean);
        const peer=decision?.route==='pair'?flows.get(key(f.book_id,decision.peer_flow_id)):null;
        return bank({book_id:f.book_id,date:peer?.date>f.date?peer.date:f.date,
          rule_code:decision?.rule_code||f.rule_code,paired:!!peer||members?.length>1,manual_pair_snapshot:f.manual_pair},members?.length?members:peer?[f,peer]:[f]);
      }};
  }
  function investmentNumber(v,rowId) {
    if(!valid(v.date))return '';
    return 'INV-'+v.date.replaceAll('-','')+(rowId==null||rowId===''?'':'-'+String(rowId).padStart(5,'0'));
  }
  const api={VERSION,canonical,bank,business,investment,attach,create,investmentNumber,englishInvestment,cleanCashDesc,
    cashType,cashSourceType,cashDescription,businessType,investmentActivity};
  g.JESummary=api;
  if(typeof module!=='undefined'&&module.exports)module.exports=api;
})(typeof window!=='undefined'?window:globalThis);


/* Period dividend/tax bridge over saved posting lines, with explicit unallocated items. */
(function(g){
  'use strict';
  const kindSet=new Set(['DIV_ACCRUAL','DIV_SETTLED','DIV_INCOME']);
  const eq=(a,b)=>String(a)===String(b);
  const positive=(l,side)=> (l.dr_cr===side?1:-1)*l.usd_cents;
  const ref=(source,sheet,row)=>source&&sheet&&row!=null?JSON.stringify([source,sheet,String(row)]):null;
  function origin(raw) {
    if(!raw?.sha256||!raw.row)return null;
    return JSON.stringify([raw.sha256,raw.sheet||'',raw.section||'',raw.page||'',String(raw.row),raw.leg_id||'']);
  }
  function records(d,bid) {
    const s=d.stores, meta=(s.meta||[]).filter(r=>r.book_id===bid);
    const assets=new Map(meta.filter(r=>r.key==='inv.asset').map(r=>[r.value.key,r.value]));
    const biz=new Map(meta.filter(r=>r.key==='biz.event').map(r=>[String(r.id),r.value]));
    const inv=new Map(meta.filter(r=>r.key==='inv.event').map(r=>[r.value.key,r.value]));
    const flows=new Map((s.flows||[]).filter(r=>r.book_id===bid).map(r=>[String(r.id),r]));
    function get(product,v,rowId) {
      const investment=product==='investment', e=investment?inv.get(v.manual_source_key||v.key):biz.get(String(v.biz_event_id));
      const ruleCode=investment?null:v.rule_code;
      if(investment?!kindSet.has(v.kind):e?.category!=='dividend'&&!['DIVIDEND_INCOME','WITHHOLDING_TAX'].includes(ruleCode))return null;
      const flow=!investment?flows.get(String(e?.flow_id??v.source_ids?.[0])):null, raw=e?.raw||{};
      const id=investment?v.key:String(v.id??v.biz_event_id??'预览');
      const targetId=investment?v.accrualKey:v.biz_basis?.target;
      const target=targetId?(investment?inv.get(targetId):biz.get(String(targetId))):null;
      const targetKey=investment?target?.asset:
        target?.category==='dividend'&&['accrual','opening'].includes(target.kind)?target.asset_key:null;
      const key=(investment?v.asset:e?.asset_key||targetKey)||null;
      const refs=new Set([ref(e?.source_id,e?.sheet_name,e?.source_row),ref(v.source_id,v.sheet_name,v.source_row),
        ref(flow?.source_id,flow?.sheet_name||flow?.source_sheet,flow?.source_row),origin(flow?.origin_evidence),
        origin({sha256:raw.Original_SHA256,sheet:raw.Original_Worksheet,section:raw.Original_Section,page:raw.Original_Page,
          row:raw.Original_Row||raw.Original_Locator,leg_id:raw.Original_Leg_ID})].filter(Boolean));
      for(const x of v.source_refs||[]){const k=ref(x.source_id,x.sheet_name||x.source_sheet,x.source_row||x.row);if(k)refs.add(k);}
      const supportedCode=ruleCode==='DIVIDEND_INCOME'?'4100006':ruleCode==='WITHHOLDING_TAX'?'5100053':null;
      const lines=(v.lines||[]).flatMap(l=>{
        const role=investment?l.role==='dividend'?'dividend':l.role==='tax'?'tax':null:
          e?.category==='dividend'?l.role==='pnl'?'dividend':l.role==='tax'?'tax':null:
          String(l.code)===supportedCode?(ruleCode==='DIVIDEND_INCOME'?'dividend':'tax'):null;
        return role?[{role,code:String(l.code),cents:positive(l,role==='dividend'?'C':'D')}]:[];
      });
      const locate=investment?[raw.Original_File||e?.file_name,e?.sheet_name||v.sheet_name,e?.source_row||v.source_row]:
        [flow?.origin_evidence?.file||flow?.file_name,flow?.origin_evidence?.sheet||flow?.sheet_name,
          flow?.origin_evidence?.row||flow?.source_row];
      const cash=(v.lines||[]).filter(l=>l.role==='cash'&&l.dr_cr==='D')
        .map(l=>JSON.stringify([l.code,l.currency,l.amount_cents,l.usd_cents]));
      const accrual=investment?v.kind==='DIV_ACCRUAL':e?.kind==='accrual';
      const due=(v.lines||[]).filter(l=>['control','receivable'].includes(l.role)&&l.dr_cr==='D')
        .map(l=>JSON.stringify([l.code,l.currency,l.amount_cents,l.usd_cents]));
      const activity=investment?v.kind:accrual?'DIV_ACCRUAL':
        e?.kind==='settlement'||ruleCode==='DIVIDEND_INCOME'?(targetId?'DIV_SETTLED':'DIV_INCOME'):null;
      const amounts=new Map();
      const collect=(label,l,normal)=> {
        if(!amounts.has(l.currency))amounts.set(l.currency,{});
        const row=amounts.get(l.currency), sign=l.dr_cr===normal?1:-1, sum=row[label]||[0,0];
        row[label]=[sum[0]+sign*l.amount_cents,sum[1]+sign*l.usd_cents];
      };
      if(activity)for(const l of v.lines||[]){
        if(['receivable','control'].includes(l.role))collect(accrual?'accrued':'applied',l,accrual?'D':'C');
        else if(l.role==='cash')collect('cash',l,'D');
        else if(lines.length&&(l.role===(investment?'dividend':'pnl')||ruleCode==='DIVIDEND_INCOME'&&String(l.code)===supportedCode))
          collect('income',l,'C');
        else if(l.role==='fx')collect('fx',l,'C');
        else if(l.role==='tax')collect('tax',l,'D');
      }
      const allocationConflict=!!(targetKey&&key!==targetKey);
      const voucher=v.no||(investment?g.JESummary?.investmentNumber(v,rowId):null)||id;
      return {product,id,voucher,book_id:bid,date:v.date,asset_key:key,
        asset:allocationConflict?null:assets.get(key)?.name||null,allocationConflict,
        activity,amounts,
        accrualRef:targetId?target?.reference||target?.dividendRef||targetId:null,
        reference:e?.reference||e?.dividendRef||null,
        bank:flow?.bank||e?.bank||'',refs,cash,accrual,due,lines,
        unavailable:!!supportedCode&&!lines.length,
        source:[...locate.filter(Boolean)].join(' / ')};
    }
    const saved=[...(s.vouchers||[]).filter(v=>v.book_id===bid).map(v=>get('bank',v)),
      ...meta.filter(r=>r.key==='inv.journal').map(r=>get('investment',r.value,r.id))].filter(Boolean);
    return {saved,get};
  }
  function match(a,b) {
    if(a.product===b.product)return '';
    if([...a.refs].some(r=>b.refs.has(r)))return '共用同一原件记录';
    if(a.date!==b.date||a.bank&&b.bank&&a.bank!==b.bank)return '';
    if(a.cash.some(c=>b.cash.includes(c)))return '同日同账户及金额的分红现金腿';
    if(a.accrual&&b.accrual&&a.asset_key&&a.asset_key===b.asset_key&&a.due.some(x=>b.due.includes(x))&&
        a.lines.some(l=>l.role==='dividend'&&b.lines.some(r=>r.role===l.role&&r.code===l.code&&r.cents===l.cents)))
      return '同标的同日及相同应收、收益分录';
    return '';
  }
  function conflict(d,bid,product,v) {
    const {saved,get}=records(d,bid), next=get(product,v);
    if(!next)return null;
    for(const old of saved){
      const reason=match(next,old);
      if(reason)return {a:next.id,b:old.id,reason};
    }
    return null;
  }
  function build(d,bid,start,end) {
    const saved=records(d,bid).saved.filter(r=>r.date<=end), period=saved.filter(r=>r.date>=start), conflicts=[], excluded=new Set();
    const active=new Set(period);
    for(const a of period)for(const b of saved)if(a!==b&&(!active.has(b)||a.product==='bank')){
      const reason=match(a,b);
      if(reason){
        excluded.add(a);excluded.add(b);
        conflicts.push({date:a.date,product:a.product,id:a.id,otherDate:b.date,otherProduct:b.product,otherId:b.id,
          asset_key:a.asset_key||b.asset_key,reason});
      }
    }
    const entries=[], activities=[], byAsset=new Map(), byCode=new Map(), uncertainAssets=new Set(), issues=[];
    const tally=(obj,k,c)=>{const n=(obj[k]||0)+c;if(!Number.isSafeInteger(n))throw new Error('SOI 股息/税金额超出整数分范围');obj[k]=n;};
    for(const r of period){
      const status=excluded.has(r)?'duplicate_review':r.asset?'allocated':'unallocated';
      if(excluded.has(r)&&r.asset_key)uncertainAssets.add(r.asset_key);
      if(r.unavailable)issues.push({id:r.id,date:r.date,reason:'银行分红规则的收益或预扣税科目待核对'});
      if(r.activity&&!excluded.has(r)){
        if(status==='allocated'){
          for(const [ccy,amounts] of r.amounts) activities.push({asset_key:r.asset_key,activity:r.activity,date:r.date,
            product:r.product,id:r.id,ccy,...amounts,voucher:r.voucher,reference:r.accrualRef||r.reference});
        }else issues.push({id:r.voucher,date:r.date,reason:r.allocationConflict?'分红到账与计提的标的不一致':
          '已制证的分红计提或到账未关联本主体的投资标的'});
      }
      for(const l of r.lines){
        const entry={book_id:bid,asset_key:r.asset_key,asset:r.asset,date:r.date,product:r.product,id:r.id,
          voucher:r.voucher,source:r.source,status,...l};
        entries.push(entry);
        const code=JSON.stringify([l.code,l.role]);
        if(!byCode.has(code))byCode.set(code,{code:l.code,role:l.role,posted:0,allocated:0,unallocated:0,duplicate_review:0});
        tally(byCode.get(code),'posted',l.cents);tally(byCode.get(code),status,l.cents);
        if(status==='allocated'){
          if(!byAsset.has(r.asset_key))byAsset.set(r.asset_key,{key:r.asset_key,name:r.asset,dividend:0,tax:0});
          tally(byAsset.get(r.asset_key),l.role,l.cents);
        }
      }
    }
    return {start,end,entries,activities,assets:[...byAsset.values()],tb:[...byCode.values()],
      unallocated:entries.filter(r=>r.status==='unallocated'),conflicts,uncertainAssets:[...uncertainAssets],issues};
  }
  g.JEDividendBridge={build,conflict};
  if(typeof module!=='undefined'&&module.exports)module.exports=g.JEDividendBridge;
})(typeof window!=='undefined'?window:globalThis);


/* Local offline updater. */
(function (global) {
  'use strict';
  let workspace, isBusy, timer, sentBusy;
  const client = crypto.randomUUID();
  const restartKey = 'je-offline-restart';
  const errorKey = 'je-offline-shown-error';
  const modes = { full: '全量', patch: '补丁', dir: '已解压' };

  async function request(action, body, upload) {
    const info = workspace();
    const headers = global.JEStore.requestHeaders({
      'Content-Type': upload ? 'application/zip' : 'application/json',
      'X-JE-Session': info.session_token,
    });
    if (upload) headers['X-JE-Package-Name'] = encodeURIComponent(upload.name);
    const response = await fetch('api/updates/' + action, {
      method: 'POST', cache: 'no-store', headers, body: upload || JSON.stringify(body || {}),
      keepalive: body?.closing === true,
    });
    const result = await response.json();
    if (!response.ok || !result.ok) throw new Error(result.message || '程序升级操作失败');
    return result;
  }

  function heartbeat(force = false) {
    const busy = !!isBusy?.();
    if (!force && sentBusy === busy) return;
    sentBusy = busy;
    return request('status', { client, busy }).catch(() => { sentBusy = undefined; });
  }

  function announce(info) {
    const local = info?.local_upgrade;
    if (!local) return;
    const pending = sessionStorage.getItem(restartKey);
    const failure = local.error && JSON.stringify(local.error);
    if (failure && failure !== sessionStorage.getItem(errorKey)) {
      sessionStorage.setItem(errorKey, failure);
      global.alert(local.error.message);
    } else if (!failure && pending) {
      global.alert('程序已切换至 v' + local.current + '。');
    }
    sessionStorage.removeItem(restartKey);
  }

  function attach(readWorkspace, busy) {
    workspace = readWorkspace;
    isBusy = busy;
    if (timer) return;
    announce(workspace());
    if (!workspace()?.local_upgrade?.launcher) return;
    timer = global.setInterval(() => heartbeat(true), 3000);
    document.addEventListener('visibilitychange', () => heartbeat(true));
    global.addEventListener('pagehide', () => request('status', { client, busy: false, closing: true }).catch(() => {}));
    void heartbeat(true);
  }

  async function waitForRestart(initial, result, output) {
    sessionStorage.setItem(restartKey, result.version);
    const deadline = Date.now() + 85000;
    while (Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 700));
      try {
        const response = await fetch('api/ping', { cache: 'no-store', signal: AbortSignal.timeout(1800) });
        const ping = await response.json();
        if (!ping.ok || ping.instance === initial.instance || ping.workspace !== initial.id) continue;
        const next = await (await fetch('api/workspace', { cache: 'no-store',
          signal: AbortSignal.timeout(1800) })).json();
        if (next.instance !== ping.instance || next.local_upgrade?.settled === false) continue;
        if (next.local_upgrade?.error ||
            (ping.app_version === result.version && next.local_upgrade?.location === result.location)) {
          global.location.reload();
          return true;
        }
      } catch (_) {
        output.textContent = '程序正在重启，正在等候本机服务。';
      }
    }
    sessionStorage.removeItem(restartKey);
    throw new Error('还未收到重启结果。请查看启动日志，或通过 Start.bat 重新打开程序。');
  }

  function render(dialog, ctx) {
    const { h, row, DB } = ctx;
    const initial = DB.workspace;
    const info = initial.local_upgrade;
    if (!info) return;
    const admin = ctx.isAdmin?.() && !DB.loginRequired;
    const host = h('section', { class: 'card je-local-update', 'aria-label': '程序升级' },
      h('h4', null, '程序升级'),
      h('p', null, 'v' + info.current + ' · ' + (info.location === 'slot' ? '升级槽位' : '随包程序')),
      h('p', { class: 'small je-update-path' }, '程序位置　' + info.running_path),
      h('p', { class: 'small je-update-path' }, '程序指纹　' + info.fingerprint),
      h('p', { class: 'small je-update-path' }, '账套目录　' + (initial.path || '尚未连接')),
      h('p', { class: 'small' }, '升级不改动账套数据。'));
    dialog.append(host);
    if (!info.launcher) host.append(h('p', { class: 'warnbox' },
      '当前以独立脚本启动，需通过 Start.bat / launcher.py 启动方可使用自动重启升级。'));
    dialog.dataset.jeUpdateWorkspace = 'true';
    if (!admin || !info.program_root) return;
    if (info.error) host.append(h('p', { class: 'warnbox' }, info.error.message));
    const status = h('p', { role: 'status', class: 'small' }, '扫描文件夹，或选择本地升级包。');
    const preview = h('div', { class: 'je-update-result' });
    const list = h('ul', { class: 'je-update-list' });
    const history = h('ul', { class: 'je-update-list' });
    const location = h('input', { id: 'je-update-location', type: 'text', value: 'updates_inbox', spellcheck: 'false' });
    const allowSame = h('input', { type: 'checkbox' });
    const input = h('input', { type: 'file', accept: '.zip,application/zip', hidden: true,
      'aria-label': '选择本地 ZIP 升级包' });
    let checked, running = false;
    const action = (caption, handler, attrs = {}) => h('button', {
      type: 'button', onclick: () => { void handler(); }, ...attrs,
    }, caption);
    const exclusive = operation => async () => {
      if (running) return;
      running = true;
      host.setAttribute('aria-busy', 'true');
      status.className = 'small';
      try { await operation(); }
      catch (error) { status.className = 'small warnbox'; status.textContent = error.message; }
      finally { running = false; host.removeAttribute('aria-busy'); }
    };
    const inspect = async task => {
      checked = null;
      allowSame.checked = false;
      preview.replaceChildren();
      apply.disabled = true;
      status.textContent = '正在核对文件、大小和 SHA-256…';
      try { checked = await task(); }
      catch (error) {
        preview.append(h('p', { class: 'warnbox' }, 'SHA-256 / 文件预检 FAIL · ' + error.message));
        throw error;
      }
      preview.append(h('strong', null,
        'v' + info.current + ' → v' + checked.version + ' · ' + modes[checked.mode] + ' · ' + checked.files + ' 个文件'),
      h('p', { class: 'small' }, 'SHA-256 / 文件预检 PASS'),
      h('details', null, h('summary', null, '文件变更（' + checked.changes.length + '）'),
        h('ul', { class: 'je-update-list' }, checked.changes.map(change =>
          h('li', null, change.action + '　' + change.path)))));
      if (checked.same_version_allowed) {
        preview.append(h('label', null, allowSame, ' 允许将同版补丁安装到独立槽位'));
      }
      status.textContent = checked.newer || checked.same_version_allowed ? '预检通过。' : '校验通过，目标版本不高于当前版本。';
      updateApply();
    };
    const updateApply = () => {
      apply.disabled = !info.launcher || !checked ||
        !(checked.newer || (checked.same_version_allowed && allowSame.checked));
    };
    allowSame.addEventListener('change', updateApply);

    async function restart(prepare) {
      if (isBusy?.() || DB.getSaveState().recovery) throw new Error('请先完成当前编辑，并处理未保存的草稿。');
      if (!await ctx.canSwitch()) return;
      if (isBusy?.()) throw new Error('请先完成当前编辑，再重试升级。');
      await DB.flush();
      const peers = await heartbeat(true);
      if (peers?.busy || isBusy?.()) throw new Error('其他窗口正在编辑或保存，请先完成后再重启。');
      const overlay = h('dialog', { class: 'workspace-dialog', 'aria-label': '等待程序重启' },
        h('h3', null, '等待程序重启'));
      const message = h('p', { role: 'status' }, '正在校验并准备程序槽位…');
      overlay.addEventListener('cancel', event => event.preventDefault());
      overlay.append(message);
      document.body.append(overlay);
      overlay.dataset.jeUpdateWorkspace = 'true';
      overlay.showModal();
      let reloading = false;
      try {
        const staged = await prepare();
        if (isBusy?.()) throw new Error('正在保存账套。升级包已准备好，请在保存完成后重试。');
        await request('restart', {});
        message.textContent = '已提交重启，正在等待 v' + staged.version + '。';
        reloading = await waitForRestart(initial, staged, message);
      } finally {
        if (!reloading) { overlay.close(); overlay.remove(); }
      }
    }

    const apply = action('应用升级并重启', exclusive(() => restart(() =>
      request('local/stage', { ticket: checked.ticket, allow_same: allowSame.checked }))),
      { class: 'primary', disabled: true });
    const scan = action('扫描升级包', exclusive(async () => {
      checked = null; preview.replaceChildren(); updateApply();
      list.replaceChildren(h('li', null, '正在扫描…'));
      status.textContent = '';
      try {
        const result = await request('local/scan', { path: location.value.trim() });
        list.replaceChildren(...result.candidates.map(candidate => h('li', null,
          action(candidate.name, exclusive(() => inspect(() => request('local/inspect', { path: candidate.path })))),
          h('span', { class: 'small' }, ' ' + modes[candidate.mode] + ' · ' +
            (candidate.bytes === null ? '目录' : (candidate.bytes / 1024 / 1024).toFixed(2) + ' MB') +
            ' · ' + new Date(candidate.modified_at * 1000).toLocaleString() + ' · ' +
            (candidate.basic_ok ? (candidate.newer ? '可预检' : '同版或历史版本') : '清单异常')))));
        if (!result.candidates.length) list.append(h('li', null, '没有找到升级包。可将 ZIP 放入此文件夹，或使用上传。'));
      } catch (error) {
        list.replaceChildren(h('li', null, '扫描未完成，请检查路径后重试。'));
        throw error;
      }
    }));
    const githubList = h('ul', { class: 'je-update-list' });
    const githubCheck = action('检查 GitHub 更新', exclusive(async () => {
      githubList.replaceChildren();
      checked = null;
      preview.replaceChildren();
      updateApply();
      status.textContent = '正在检查 GitHub 发布…';
      const result = await request('github/check');
      if (!result.newer) {
        status.textContent = result.latest ? '当前程序已是最新便携版。' : '仓库还没有可安装的便携版发布。';
        return;
      }
      status.textContent = '发现新版本 v' + result.latest + '，选择升级包下载并预检。';
      githubList.replaceChildren(...result.candidates.map(pkg => h('li', null,
        action('下载并预检 ' + pkg.name, exclusive(() => inspect(() =>
          request('github/fetch', { version: pkg.version, mode: pkg.mode }))), { disabled: !info.launcher }),
        h('span', { class: 'small' }, ' ' + modes[pkg.mode] + ' · ' + (pkg.bytes / 1024 / 1024).toFixed(2) + ' MB'))));
    }));
    input.addEventListener('change', exclusive(async () => {
      const file = input.files[0];
      input.value = '';
      if (!file) return;
      await inspect(() => {
        if (file.size > 64 * 1024 * 1024) throw new Error('升级 ZIP 不能超过 64 MB');
        return request('local/upload', null, file);
      });
    }));
    const refreshHistory = async () => {
      const data = await request('local/history', {});
      history.replaceChildren(...data.versions.map(version => {
        const select = { version: version.version, location: version.location };
        return h('li', null, 'v' + version.version + (version.location === 'base' ? ' · 随包程序' : ' · 升级槽位') +
          (version.active ? ' · 正在运行' : '') + ' ',
          version.active || !info.launcher ? null : action('回退并重启', exclusive(() => restart(() =>
            request('local/rollback', select)))),
          !info.launcher || !version.removable ? null : action('清理槽位', exclusive(async () => {
            if (!await ctx.ask('清理 v' + version.version + ' 的程序槽位后，此槽位将不再可回退。',
              '清理程序槽位', '确认清理')) return;
            await request('local/cleanup', select);
            await refreshHistory();
          })));
      }));
      if (!data.versions.length) history.append(h('li', null, '尚无可用历史槽位。'));
    };
    const historyPanel = h('details', null, h('summary', null, '升级历史与回退'), history);
    historyPanel.addEventListener('toggle', () => { if (historyPanel.open) void exclusive(refreshHistory)(); });
    host.append(
      info.github_repository ? h('section', { 'aria-label': 'GitHub 升级' },
        h('h5', null, 'GitHub 升级'), h('p', { class: 'small' }, info.github_repository), row(githubCheck), githubList) : null,
      h('section', { 'aria-label': '本地离线升级' }, h('h5', null, '本地离线升级'),
        h('label', { for: location.id }, '程序路径（相对目录）'), location,
        row(scan, info.launcher ? action('上传本地 .zip 升级包', () => input.click()) : null), input, list),
      status, preview, apply, historyPanel);
  }

  global.JEUpdater = { attach, render };
})(window);

/* =========================================================================
 * je-engine 设置导入/导出（Excel）
 * 按用途分开科目设置、凭证生成规则及质量规则；旧混合表仅按当前用途读取。
 * 导出合并现金映射与非现金科目；导入按逻辑键 upsert，整批规则先校验后生效
 * ========================================================================= */
(function (global) {
  'use strict';
  const F = global.JEFormula;
  const text = value => value == null ? '' : String(value).trim();
  const isCash = nature => text(nature).toLowerCase() === 'cash';
  function accountMapping() {
    if (global.JEAccountMapping) return global.JEAccountMapping;
    if (typeof require === 'function') return require('./account_mapping.js');
    throw new Error('Acct Mapping 组件未加载');
  }

  /* ---------------- 表定义 ---------------- */
  const SHEET_SPECS = {
    mapping: { name: 'Acct Mapping', key: ['Entity', 'bank', 'Currency'], cols: ['Entity', 'bank', 'Currency', 'Account number', 'Account Name', 'Nature'],
      required: ['Entity', 'Account number', 'Account Name'], aliases: {
        Entity: ['Entity', '主体', '实体', 'book'], bank: ['bank', 'Bank name', '银行', '银行名称'],
        Currency: ['Currency', 'Currency code', '币种', '币别', '货币', '货币代码', 'ccy'],
        'Account number': ['Account number', 'Account no', 'Account no.', 'Account code', 'GL account', 'GL code', '科目码', '科目代码', '会计科目', '会计科目代码'],
        'Account Name': ['Account Name', 'AccountName', 'GL account name', '科目名', '科目名称', '会计科目名称'],
        Nature: ['Nature', '性质', '科目性质', '科目类别'],
      } },
    coa:      { name: '科目表',  key: ['主体', '科目码'],  cols: ['主体', '科目码', '科目名'] },
    bank:     { name: '银行账户', key: ['主体', '银行', '账号', '币种'], cols: ['主体', '银行', '账号', '币种', '现金科目'] },
    inv:      { name: '投资参考', key: ['名称'], optional: ['账套主体'], cols: ['账套主体', '名称', '主体', '交易代码'] },
    rules:    { name: '规则', key: ['代码'], optional: ['账套主体', '表达式版本', '手动配对', '最大日差'], cols: ['账套主体', '优先级', '代码', '名称', '匹配公式', '动作', '排除原因', '方向', '微小金额政策', '配对模式', '分组公式', '残差科目', '启用', '表达式版本', '手动配对', '最大日差'] },
    quality: { name: '质量规则', key: ['代码'], optional: ['账套主体', '阻止生成', '启用', '规则版本', '检查口径', '表达式版本'], cols: ['账套主体', '代码', '名称', '检查对象', '触发条件', '严重级别', '阻止生成', '启用', '提示内容', '规则版本', '检查口径', '表达式版本'] },
    rulelines:{ name: '规则行', key: ['规则代码', '行号'], optional: ['账套主体'], cols: ['账套主体', '规则代码', '行号', '借贷方向', '科目公式', 'USD金额公式', '原币金额公式', '币种公式', '摘要公式', '项目公式'] },
    fx: { name: '月度汇率', key: ['月份', '币种'], optional: ['账套主体'], cols: ['账套主体', '月份', '币种', '汇率'] },
  };

  const PURPOSE_SHEETS = {
    settings: ['Acct Mapping', '科目表', '银行账户', '投资参考', '月度汇率'],
    generation_rules: ['规则', '规则行'],
    quality_rules: ['质量规则'],
    flows: [],
  };
  const PURPOSE_LABELS = { settings: '科目映射和设置', generation_rules: '凭证生成规则', quality_rules: '质量校验规则', flows: '业务流水' };
  function allowedSheets(purpose) {
    if (!Object.prototype.hasOwnProperty.call(PURPOSE_SHEETS, purpose)) throw new Error('未知导入用途：' + purpose);
    return PURPOSE_SHEETS[purpose].slice();
  }
  function selectCanonical(canonical, purpose) {
    const allowed = new Set(allowedSheets(purpose));
    return Object.fromEntries(Object.entries(canonical || {}).filter(([name]) => allowed.has(name)));
  }

  /* ---------------- 导出 ---------------- */
  function exportSheets(state, masterData, options) {
    state = state || {}; masterData = masterData || {};
    const purpose = typeof options === 'string' ? options : options && options.purpose || 'settings';
    const allowed = new Set(allowedSheets(purpose));
    const mappingRows = accountMapping().mappingRows(masterData).map(r => ({
      Entity: r.entity, bank: r.bank, Currency: r.currency,
      'Account number': r.code, 'Account Name': r.name, Nature: r.nature,
    }));

    const invRows = (masterData.investments || []).map(v => ({
      '名称': v.name, '主体': v.entity || '', '交易代码': v.deal || '',
    }));

    const ruleRows = (state.rules || []).map(r => ({
      '优先级': r.priority == null ? 100 : r.priority, '代码': r.code, '名称': r.name || '',
      '匹配公式': r.match_expr || '',
      '动作': r.action === 'exclude' ? '排除' : '生成凭证',
      '排除原因': r.exclude_reason || '',
      '方向': r.direction === 'fixed' ? '固定' : '符号翻转',
      '微小金额政策': r.tiny_policy === 'book' ? '强制入账' : '跳过',
      '配对模式': r.pairing && r.pairing.mode === 'fx_convert' ? '同日换汇'
                : r.pairing && r.pairing.mode === 'internal_transfer' ? '同币种转账' : '无',
      '分组公式': (r.pairing && r.pairing.group_expr) || '',
      '残差科目': (r.pairing && r.pairing.residual_account) || '',
      '手动配对': ({ off: '禁用', same_group: '仅同分组', within_days: '限日差跨组' })[(r.pairing || {}).manual_policy] || '',
      '最大日差': (r.pairing || {}).manual_max_days ?? '',
      '启用': r.enabled === false ? '否' : '是',
      '表达式版本': r.expression_version || 'legacy',
    }));

    const lineRows = [];
    (state.rules || []).forEach(r =>
      (r.lines || []).forEach((L, i) => lineRows.push({
        '规则代码': r.code, '行号': i + 1,
        '借贷方向': L.side === 'credit' ? '贷' : L.side === 'debit' ? '借' : '自动',
        '科目公式': L.account_expr || '', 'USD金额公式': L.amount_expr || '',
        '原币金额公式': L.amount_orig_expr || '', '币种公式': L.currency_expr || '',
        '摘要公式': L.desc_expr || '', '项目公式': L.project_expr || '',
      })));

    const owner = state.bookName ? { '账套主体': state.bookName } : {};
    const fxRows = Object.entries(masterData.fx || {}).flatMap(([key, rates]) => {
      const split = key.lastIndexOf('|');
      return (Array.isArray(rates) ? rates : []).map(rate => ({ ...owner, '月份': key.slice(0, split), '币种': key.slice(split + 1), '汇率': rate }));
    });
    const qualityRows = (state.quality_rules || []).filter(r => r.system !== true).map(original => {
      const r = global.JEQuality && global.JEQuality.materializeRule ? global.JEQuality.materializeRule(original) : original;
      return { ...owner, '代码': r.code, '名称': r.name || '', '检查对象': r.target || 'flow',
        '触发条件': r.match_expr || '', '严重级别': r.severity === 'warn' ? 'warning' : r.severity || 'warning',
        '阻止生成': r.block_generation ? '是' : '否', '启用': r.enabled === false ? '否' : '是',
        '提示内容': r.message || '', '规则版本': r.version || 1, '检查口径': r.check_kind || 'expression', '表达式版本': r.expression_version || 'legacy' };
    });
    return [
      { name: SHEET_SPECS.mapping.name, rows: mappingRows, headers: SHEET_SPECS.mapping.cols },
      { name: SHEET_SPECS.inv.name, rows: invRows.map(r => ({ ...owner, ...r })), headers: SHEET_SPECS.inv.cols },
      { name: SHEET_SPECS.rules.name, rows: ruleRows.map(r => ({ ...owner, ...r })), headers: SHEET_SPECS.rules.cols },
      { name: SHEET_SPECS.rulelines.name, rows: lineRows.map(r => ({ ...owner, ...r })), headers: SHEET_SPECS.rulelines.cols },
      { name: SHEET_SPECS.fx.name, rows: fxRows, headers: SHEET_SPECS.fx.cols },
      { name: SHEET_SPECS.quality.name, rows: qualityRows, headers: SHEET_SPECS.quality.cols },
    ].filter(sheet => allowed.has(sheet.name));
  }
  function exportGenerationRules(rules, bookName) {
    return exportSheets({ rules, bookName }, {}, 'generation_rules');
  }
  function exportQualityRules(rules, bookName) {
    return exportSheets({ quality_rules: rules, bookName }, {}, 'quality_rules');
  }

  /* ---------------- 导入：识别 + 校验 ---------------- */
  function detectSheets(sheetsByName) {
    // sheetsByName: {Excel表名: rows[][]} → {canonical: rows}
    const found = {};
    for (const [excelName, rows] of Object.entries(sheetsByName || {})) {
      const rawName = String(excelName).trim();
      const nm = /^(acct[ _-]*mapping|account[ _-]*mapping|科目映射(?:表)?)$/i.test(rawName) ? SHEET_SPECS.mapping.name : rawName;
      for (const spec of Object.values(SHEET_SPECS)) {
        if (nm === spec.name && rows && rows.length) { found[spec.name] = rows; break; }
      }
    }
    return found;
  }

  function colIndex(header, colName) {
    const hs = header.map(h => String(h == null ? '' : h).trim());
    let i = hs.indexOf(colName);
    if (i >= 0) return i;
    i = hs.findIndex(h => h && h.includes(colName));
    return i;
  }

  function parseTable(input, spec, options) {
    // 可传 readWorkbookDetailed 的 sheet；真实行号用非枚举元数据保留，辅助列不入表。
    const detailed = Array.isArray(input) ? null : input, rows = detailed ? detailed.rows : input;
    options = options || detailed || {};
    if (!Array.isArray(rows) || !rows.length || !spec || !Array.isArray(rows[0])) return null;
    if (options.row_numbers && (!Array.isArray(options.row_numbers) || options.row_numbers.length !== rows.length || options.row_numbers.some(n => !Number.isSafeInteger(n) || n < 1))) return null;
    const header = rows[0], normalizeHeader = v => text(v).normalize('NFKC').toLowerCase().replace(/[ _-]+/g, ' ');
    const required = spec.required || spec.cols.filter(c => !(spec.optional || []).includes(c)), idx = {};
    for (const c of spec.cols) {
      const aliases = spec.aliases && spec.aliases[c];
      // findIndex 从左向右：重复 Entity 必须取第一个，不能读取后面的辅助 Entity。
      idx[c] = aliases ? header.findIndex(h => aliases.some(a => normalizeHeader(h) === normalizeHeader(a))) : colIndex(header, c);
      if (idx[c] < 0 && required.includes(c)) return null;
    }
    const positions = Object.values(idx).filter(i => i >= 0);
    if (new Set(positions).size !== positions.length) return null;
    const out = [];
    for (let r = 1; r < rows.length; r++) {
      const row = rows[r];
      if (row == null) continue;
      if (!Array.isArray(row)) return null;
      if (row.every(v => v == null || String(v).trim() === '')) continue;
      // G/H/I 等辅助列单独有值时不生成伪科目行。
      if (positions.every(i => !text(row[i]))) continue;
      const obj = {};
      for (const c of spec.cols) obj[c] = idx[c] < 0 ? '' : text(row[idx[c]]);
      const A=accountMapping();
      const ownerField=spec.name==='Acct Mapping'?'Entity':['科目表','银行账户'].includes(spec.name)?'主体':null;
      if(ownerField) obj[ownerField]=A.sourceEntity(obj[ownerField]);
      if(A.mergedEntity && spec.name==='Acct Mapping'&&obj.Entity===A.mergedEntity&&
         isCash(obj.Nature)&&!A.allowsCash(obj.Currency,obj.bank))continue;
      if(A.mergedEntity && spec.name==='银行账户'&&obj['主体']===A.mergedEntity){
        obj['银行']=A.sourceBank(obj['主体'],obj['银行'],obj['账号'],obj['币种']);
        if(!A.allowsCash(obj['币种'],obj['银行']))continue;
      }
      const sourceRow = options.row_numbers ? options.row_numbers[r] : (options.row_offset || 0) + r + 1;
      Object.defineProperty(obj, '__source_row', { value: sourceRow });
      Object.defineProperty(obj, '__source_sheet', { value: options.sheet_name || spec.name });
      const cellAddress = index => {
        let letters = '';
        for (let n = index + (options.column_offset || 0) + 1; n > 0; n = Math.floor((n - 1) / 26)) letters = String.fromCharCode(65 + (n - 1) % 26) + letters;
        return letters + sourceRow;
      };
      Object.defineProperty(obj, '__source_cells', { value: Object.fromEntries(Object.entries(idx).filter(([, i]) => i >= 0).map(([c, i]) => [c, cellAddress(i)])) });
      out.push(obj);
    }
    return out;
  }

  const BOOL = (v, dflt) => /^(是|y|yes|true|1|启用)$/i.test(String(v).trim()) ? true
    : /^(否|n|no|false|0|停用)$/i.test(String(v).trim()) ? false : dflt;

  function mapEnum(v, map, dflt) {
    const s = String(v || '').trim();
    for (const [label, code] of Object.entries(map)) if (s === label || s.toLowerCase() === code.toLowerCase()) return code;
    return dflt === undefined ? '' : dflt;
  }

  /** UI 和 Excel 共用：返回错误字符串数组；编辑时同 id（或同对象）不算重码。 */
  function validateRule(rule, existingRules) {
    const errors = [];
    if (!rule || typeof rule !== 'object' || Array.isArray(rule)) return ['规则必须是对象'];
    const code = typeof rule.code === 'string' ? rule.code.trim() : '';
    if (!code) errors.push('规则代码不能为空');
    if ((existingRules || []).some(r => r !== rule &&
      !(rule.id != null && r.id != null && String(rule.id) === String(r.id)) && String(r.code || '').trim() === code)) {
      errors.push(`规则代码 ${code} 已存在`);
    }
    if (typeof rule.enabled !== 'boolean') errors.push('enabled 必须是布尔值');
    if (!['voucher', 'exclude'].includes(rule.action)) errors.push('动作必须是 voucher 或 exclude');
    if (typeof rule.priority !== 'number' || !Number.isFinite(rule.priority) || !Number.isInteger(rule.priority) || rule.priority < 0) {
      errors.push('优先级必须是非负整数');
    }
    if (rule.direction != null && !['sign_flip', 'fixed'].includes(rule.direction)) errors.push('方向必须是 sign_flip 或 fixed');
    if (rule.tiny_policy != null && !['skip', 'book'].includes(rule.tiny_policy)) errors.push('微小金额政策必须是 skip 或 book');
    const expression = (expr, label, required) => {
      if (expr == null || expr === '') { if (required) errors.push(`${label} 不能为空`); return; }
      if (typeof expr !== 'string' || !expr.trim()) { errors.push(`${label} 必须是非空表达式`); return; }
      try {
        F.compile(expr, { target: 'flow', expression_version: rule.expression_version });
        if (global.JERuleCatalog) errors.push(...global.JERuleCatalog.validateExpression(expr, { target: 'flow', legacy: rule.expression_version !== 'preset-v1' }).map(message => label + '：' + message));
      } catch (e) { errors.push(`${label} 公式无效: ${e.message}`); }
    };
    if (rule.expression_version != null && !['legacy', 'preset-v1'].includes(rule.expression_version)) errors.push('不支持的表达式版本');
    expression(rule.match_expr, '匹配公式', true);
    const pairing = rule.pairing;
    if (pairing != null && (typeof pairing !== 'object' || Array.isArray(pairing))) errors.push('配对设置必须是对象');
    const mode = pairing && pairing.mode || 'none';
    if (!['none', 'fx_convert', 'internal_transfer'].includes(mode)) errors.push('配对模式无效');
    if (pairing && typeof pairing === 'object') {
      Object.entries(pairing).filter(([key]) => key.endsWith('_expr')).forEach(([key, value]) => expression(value, `配对 ${key}`, false));
      if (pairing.residual_account != null && pairing.residual_account !== '' &&
        !['string', 'number'].includes(typeof pairing.residual_account)) errors.push('残差科目必须是科目码');
      if (pairing.manual_policy != null && !['off', 'same_group', 'within_days'].includes(pairing.manual_policy)) errors.push('手动配对策略无效');
      if (pairing.manual_policy === 'within_days' && (!Number.isInteger(pairing.manual_max_days) || pairing.manual_max_days < 0 || pairing.manual_max_days > 31)) errors.push('最大日差须为 0–31 的整数');
    }
    if (rule.lines != null && !Array.isArray(rule.lines)) errors.push('凭证行必须是数组');
    const lines = Array.isArray(rule.lines) ? rule.lines : [];
    if (rule.action === 'voucher' && !lines.length) errors.push('生成凭证规则至少需要一行分录');
    if (rule.action === 'voucher' && mode === 'none' && lines.length === 1) errors.push('非配对规则至少需要两行分录');
    lines.forEach((line, i) => {
      const prefix = `第 ${i + 1} 行`;
      if (!line || typeof line !== 'object' || Array.isArray(line)) { errors.push(`${prefix}分录必须是对象`); return; }
      if (!['debit', 'credit', 'auto'].includes(line.side)) errors.push(`${prefix}借贷方向无效`);
      expression(line.account_expr, `${prefix}科目公式`, true);
      if (typeof line.account_expr === 'string' && /^\s*"\s*"\s*$/.test(line.account_expr)) errors.push(`${prefix}科目不能是空字符串`);
      Object.entries(line).filter(([key]) => key.endsWith('_expr') && key !== 'account_expr')
        .forEach(([key, value]) => expression(value, `${prefix}${key}`, false));
    });
    if (rule.action === 'voucher' && mode === 'none' && lines.length > 1 && !lines.some(l => l && l.side === 'auto') &&
      (!lines.some(l => l && l.side === 'debit') || !lines.some(l => l && l.side === 'credit'))) {
      errors.push('非配对规则需同时包含借方和贷方分录');
    }
    if (!global.JERuleCatalog && rule.expression_version === 'preset-v1') errors.push('预设字段组件未加载，无法保存新版规则');
    return [...new Set(errors)];
  }

  function buildQualityChanges(canonical, currentState) {
    const errors = [], warnings = [], submitted = [], seen = new Set();
    const existing = new Map((currentState.quality_rules || []).map(rule => [rule.code, rule]));
    const values = canonical['质量规则'] || [], st = { total: values.length, new: 0, update: 0 };
    for (let i = 0; i < values.length; i++) {
      const row = values[i], code = text(row['代码']), old = existing.get(code), sourceRow = row.__source_row == null ? i + 2 : row.__source_row;
      if (seen.has(code)) { errors.push({ severity: 'error', sheet: '质量规则', row: sourceRow, msg: '同一主体的质量规则代码重复：' + code }); continue; }
      seen.add(code);
      const severity = text(row['严重级别']) === 'warn' ? 'warning' : mapEnum(row['严重级别'], { '错误': 'error', '警告': 'warning', '提示': 'info' }, '__invalid__');
      const rule = { ...(old || {}), code, name: text(row['名称']),
        target: mapEnum(row['检查对象'], { '流水': 'flow', '凭证': 'voucher', '分录': 'line', '余额': 'balance' }, '__invalid__'),
        match_expr: text(row['触发条件']), severity, system: false,
        enabled: BOOL(row['启用'], !text(row['启用']) ? true : undefined),
        block_generation: BOOL(row['阻止生成'], !text(row['阻止生成']) ? false : undefined),
        message: text(row['提示内容']), version: text(row['规则版本']) ? Number(row['规则版本']) : (old && old.version || 1),
        check_kind: text(row['检查口径']) || old && old.check_kind || (global.JEQuality && global.JEQuality.checkKind ? global.JEQuality.checkKind({ code }) : 'expression'),
        expression_version: text(row['表达式版本']) || old && old.expression_version || (text(row['触发条件']) ? 'legacy' : undefined),
        source_sheet: row.__source_sheet || '质量规则', source_row: sourceRow,
        source_cells: { ...(row.__source_cells || {}) },
      };
      rule.policy = rule.block_generation ? 'block' : rule.severity === 'info' ? 'info' : 'warn';
      const issues = global.JEQuality ? global.JEQuality.validateRule(rule, [...existing.values()].filter(r => r !== old)) : ['质量检查组件未加载'];
      if (issues.length) { errors.push(...issues.map(msg => ({ severity: 'error', sheet: '质量规则', row: sourceRow, msg }))); continue; }
      submitted.push(rule); existing.set(code, rule); old ? st.update++ : st.new++;
    }
    return { errors, warnings, stats: { '质量规则': st }, changes: { quality_rules: submitted }, blocked: errors.length > 0,
      async apply(storeOverride) {
        if (errors.length) throw new Error('质量规则整批未应用：' + errors.map(e => e.msg).join('；'));
        const target = storeOverride || global.JEStore, current = await target.all('quality_rules');
        const candidates = submitted.map(rule => {
          const old = current.find(r => r.code === rule.code);
          return { ...rule, ...(old ? { id: old.id } : {}) };
        });
        for (const rule of candidates) {
          const issues = global.JEQuality.validateRule(rule, current.filter(r => r.code !== rule.code));
          if (issues.length) throw new Error('质量规则已改变，请重新预览：' + issues.join('；'));
        }
        for (const rule of candidates) await target.put('quality_rules', rule);
      },
    };
  }

  /**
   * 校验导入（不改数据）。
   * canonical: {'科目表': rows, '规则': rows, ...}（parseTable 之后的规范化行）
   * 返回 {errors,warnings,blocked,stats,changes,apply}；三键冲突 blocked，坏必填行仅隔离。
   */
  function buildChanges(canonical, currentState, masterData, options) {
    currentState = currentState || {}; masterData = masterData || {};
    const purpose = typeof options === 'string' ? options : options && options.purpose || 'settings';
    const originalCanonical = canonical || {};
    canonical = selectCanonical(originalCanonical, purpose);
    if (purpose === 'quality_rules') return buildQualityChanges(canonical, currentState);
    const errors = [], warnings = [], stats = {}, A = accountMapping();
    Object.keys(originalCanonical).filter(name => !(name in canonical)).forEach(sheet => warnings.push({ severity: 'info', sheet, row: 1, msg: '当前' + PURPOSE_LABELS[purpose] + '入口不应用此表，请在对应入口导入' }));
    const changes = { coa: [], bank: [], inv: [], fx: [], rules: [], blocked: false };
    const sourceRow = (r, i) => r.__source_row == null ? (r.source_row == null ? i + 2 : r.source_row) : r.__source_row;
    const diagnostic = (severity, sheet, row, msg, field, default_value) => ({ severity, sheet, row, msg,
      ...(field ? { field } : {}), ...(default_value == null ? {} : { default_value }) });
    const currentCoa = Array.isArray(masterData.coa) ? masterData.coa : Object.entries(masterData.coa || {}).flatMap(([entity, rows]) => rows.map(r => ({ ...r, entity })));
    const coaKey = r => JSON.stringify([text(r.entity), text(r.code)]);
    const knownCoa = new Map(currentCoa.map(r => [coaKey(r), r]));
    const importedCoa = [];
    const addCoa = (row, sheet, at, st) => {
      row = { ...row, source_sheet: sheet, source_row: at };
      if (knownCoa.has(coaKey(row))) st.update++; else st.new++;
      knownCoa.set(coaKey(row), row); changes.coa.push(row);
      if (st === stats['Acct Mapping']) importedCoa.push({ ...row, source_sheet: sheet, source_row: at });
    };
    const addBank = (row, sheet, at) => {
      const defaults = A.cashDefaults(row.bank, row.currency);
      defaults.warnings.forEach(w => warnings.push(diagnostic('warn', sheet, at, w.msg, w.field, w.value)));
      // 映射键允许占位币种（如 TBD1/TBD2 区分同银行同币种的不同账户）；流水币种仍须三位代码
      if (!/^[A-Z][A-Z0-9]{0,5}$/.test(defaults.currency)) {
        errors.push(diagnostic('error', sheet, at, 'Currency 需为三位代码（如 USD）或1–6位占位代码（如 TBD1）', 'currency')); return;
      }
      changes.bank.push({ ...row, bank: defaults.bank, currency: defaults.currency, nature: 'Cash', source_sheet: sheet, source_row: at });
    };

    const compile = (expr, sheet, row, col) => {
      if (!expr) return;
      try { F.compile(expr); } catch (e) { errors.push({ sheet, row, msg: `${col} 公式无效: ${e.message}` }); }
    };

    // 旧三列科目表仍可回导；新表统一为 Acct Mapping。
    if (canonical['科目表']) {
      const st = stats['科目表'] = { total: canonical['科目表'].length, new: 0, update: 0 };
      canonical['科目表'].forEach((r, i) => {
        const at = sourceRow(r, i), entity = text(r['主体']), code = text(r['科目码']), name = text(r['科目名']);
        if (!entity || !code || !name) { errors.push(diagnostic('error', '科目表', at, '主体/科目码/科目名 不能为空')); return; }
        addCoa({ entity, code, name }, '科目表', at, st);
      });
    }
    if (canonical['Acct Mapping']) {
      const st = stats['Acct Mapping'] = { total: canonical['Acct Mapping'].length, new: 0, update: 0 };
      canonical['Acct Mapping'].forEach((r, i) => {
        const at = sourceRow(r, i), sheet = r.__source_sheet || 'Acct Mapping', entity = text(r.Entity), code = text(r['Account number']), name = text(r['Account Name']);
        if (!entity || !code || !name) {
          errors.push(diagnostic('error', sheet, at, 'Entity / Account number / Account Name 不能为空；该行已隔离')); return;
        }
        const nature = isCash(r.Nature) ? 'Cash' : text(r.Nature), bank = text(r.bank), currency = text(r.Currency);
        if (isCash(nature)) {
          if (currency && !/^[A-Z][A-Z0-9]{0,5}$/.test(currency.toUpperCase())) {
            errors.push(diagnostic('error', sheet, at, 'Currency 需为三位代码（如 USD）或1–6位占位代码（如 TBD1）；该行已隔离', 'currency')); return;
          }
          addCoa({ entity, code, name, nature }, sheet, at, st);
          addBank({ entity, bank, currency, cash_code: code, account_name: name, nature }, sheet, at);
        } else addCoa({ entity, code, name, nature, bank, currency }, sheet, at, st);
      });
    } else if (Object.prototype.hasOwnProperty.call(canonical, 'Acct Mapping') && canonical['Acct Mapping'] == null) {
      errors.push(diagnostic('error', 'Acct Mapping', 1, '表头缺少 Entity / Account number / Account Name'));
    }
    // 旧银行账号模板只读取其现金科目；账号不参与逻辑键。
    if (canonical['银行账户']) {
      const st = stats['银行账户'] = { total: canonical['银行账户'].length, new: 0, update: 0 };
      const existing = new Set((masterData.bank_accounts || []).map(b => A.cashKey(b.entity, b.bank, b.currency)));
      canonical['银行账户'].forEach((r, i) => {
        const at = sourceRow(r, i), entity = text(r['主体']), code = text(r['现金科目']);
        if (!entity || !code) { errors.push(diagnostic('error', '银行账户', at, '主体/现金科目 不能为空')); return; }
        const account = knownCoa.get(coaKey({ entity, code }));
        if (!account) { errors.push(diagnostic('error', '银行账户', at, `现金科目 ${code} 不在 ${entity} 的科目表中`)); return; }
        const before = changes.bank.length;
        addBank({ entity, bank: text(r['银行']), acct_no: text(r['账号']), currency: text(r['币种']), cash_code: code, account_name: text(account.name), nature: 'Cash' }, '银行账户', at);
        if (changes.bank.length === before) return;
        const key = A.cashKey(entity, r['银行'], r['币种']);
        if (existing.has(key)) st.update++; else { st.new++; existing.add(key); }
      });
    }
    const blockConflict = conflict => {
      changes.blocked = true;
      const refs = conflict.source_refs || [{ sheet: 'Acct Mapping', row: 1 }];
      refs.forEach(ref => errors.push(diagnostic('error', ref.sheet || 'Acct Mapping', ref.row, conflict.msg, 'cash_mapping')));
    };
    const importedNames = new Map();
    importedCoa.forEach(r => {
      if (!importedNames.has(coaKey(r))) importedNames.set(coaKey(r), []);
      importedNames.get(coaKey(r)).push(r);
    });
    for (const entries of importedNames.values()) {
      if (new Set(entries.map(r => r.name)).size > 1) blockConflict({ msg: `科目名称冲突：${entries[0].entity}/${entries[0].code} 对应多个 Account Name`,
        source_refs: entries.map(r => ({ sheet: r.source_sheet, row: r.source_row })) });
    }
    const submittedBanks = A.normalizeBankMappings(changes.bank);
    submittedBanks.conflicts.forEach(blockConflict);
    // 完全相同的目标折叠；冲突目标保留供预览，apply 有独立阻断守卫。
    changes.bank = submittedBanks.allRows.map(r => {
      const { code, name, ...bank } = r; return bank;
    });
    const touchedKeys = new Set(changes.bank.map(r => A.cashKey(r.entity, r.bank, r.currency)));
    const touchedCoa = new Set(changes.coa.map(coaKey));
    function stagedCoa(rows) {
      const updates = new Map(changes.coa.map(r => [coaKey(r), r])), seen = new Set();
      const next = rows.map(r => { const key = coaKey(r); seen.add(key); return updates.has(key) ? { ...r, ...updates.get(key) } : { ...r }; });
      updates.forEach((r, key) => { if (!seen.has(key)) next.push({ ...r }); });
      return next;
    }
    function stagedBanks(rows) {
      const updates = new Map(changes.bank.map(r => [A.cashKey(r.entity, r.bank, r.currency), r]));
      const names = new Map(changes.coa.map(r => [coaKey(r), r.name])), seen = new Set();
      const next = rows.map(raw => {
        const key = A.cashKey(raw.entity, raw.bank, raw.currency), update = updates.get(key); seen.add(key);
        // 更新这个三键的所有旧 id，保留每条旧账号作为来源信息。
        const row = update ? { ...raw, ...update, id: raw.id, acct_no: raw.acct_no == null ? update.acct_no : raw.acct_no } : { ...raw };
        const name = names.get(coaKey({ entity: row.entity, code: row.cash_code }));
        if (name != null) row.account_name = name;
        return row;
      });
      updates.forEach((r, key) => { if (!seen.has(key)) { const row = { ...r }; delete row.id; next.push(row); } });
      return next;
    }
    function prospectiveConflicts(coa, banks) {
      return A.normalizeBankMappings({ coa: stagedCoa(coa), bank_accounts: stagedBanks(banks) }).conflicts.filter(c =>
        touchedKeys.has(c.key) || c.rows.some(r => touchedCoa.has(coaKey(r))));
    }
    if (!changes.blocked) prospectiveConflicts(currentCoa, masterData.bank_accounts || []).forEach(blockConflict);
    // 投资参考
    if (canonical['投资参考']) {
      const st = stats['投资参考'] = { total: canonical['投资参考'].length, new: 0, update: 0 };
      const existKey = new Set((masterData.investments || []).map(v => String(v.name).trim().toLowerCase()));
      canonical['投资参考'].forEach((r, i) => {
        if (!r['名称']) { errors.push({ sheet: '投资参考', row: i + 2, msg: '名称 不能为空' }); return; }
        const k = String(r['名称']).trim().toLowerCase();
        if (existKey.has(k)) st.update++; else { st.new++; existKey.add(k); }
        changes.inv.push({ name: r['名称'], entity: r['主体'] || null, deal: r['交易代码'] || undefined, source_sheet: r.__source_sheet || '投资参考', source_row: sourceRow(r, i) });
      });
    }
    // 规则与规则行：任何坏行会拒收所属规则，不产生半条有效规则。
    const lineSheet = canonical['规则行'] || [];
    const linesByRule = new Map(), badLineCodes = new Set(), lineNumbers = new Map();
    const submittedCodes = new Set((canonical['规则'] || []).map(r => r['代码']));
    lineSheet.forEach((r, i) => {
      const code = r['规则代码'];
      if (!code) { errors.push({ sheet: '规则行', row: i + 2, msg: '规则代码 不能为空' }); return; }
      const before = errors.length;
      if (!submittedCodes.has(code)) errors.push({ sheet: '规则行', row: i + 2, msg: `规则 ${code} 需同时在「规则」表中提供` });
      const lineNo = Number(r['行号']);
      if (!Number.isInteger(lineNo) || lineNo < 1) errors.push({ sheet: '规则行', row: i + 2, msg: '行号必须是正整数' });
      if (!lineNumbers.has(code)) lineNumbers.set(code, new Set());
      if (lineNumbers.get(code).has(lineNo)) errors.push({ sheet: '规则行', row: i + 2, msg: '同一规则的行号重复' });
      lineNumbers.get(code).add(lineNo);
      if (!r['科目公式']) errors.push({ sheet: '规则行', row: i + 2, msg: '科目公式不能为空' });
      for (const col of ['科目公式', 'USD金额公式', '原币金额公式', '币种公式', '摘要公式', '项目公式']) compile(r[col], '规则行', i + 2, col);
      if (!mapEnum(r['借贷方向'], { '借': 'debit', '贷': 'credit', '自动': 'auto' })) errors.push({ sheet: '规则行', row: i + 2, msg: '借贷方向无效' });
      if (errors.length > before) badLineCodes.add(code);
      if (!linesByRule.has(code)) linesByRule.set(code, []);
      linesByRule.get(code).push(r);
    });
    if (canonical['规则']) {
      const st = stats['规则'] = { total: canonical['规则'].length, new: 0, update: 0 };
      const existing = new Map((currentState.rules || []).map(r => [r.code, r]));
      const enumValue = (value, values, fallback) => !value ? fallback : mapEnum(value, values, '__invalid__');
      canonical['规则'].forEach((r, i) => {
        if (!r['代码']) { errors.push({ sheet: '规则', row: i + 2, msg: '代码 不能为空' }); return; }
        if (badLineCodes.has(r['代码'])) return;
        const ex = existing.get(r['代码']);
        const lines = linesByRule.get(r['代码']);
        const action = enumValue(r['动作'], { '生成凭证': 'voucher', '排除': 'exclude' }, 'voucher');
        const mode = enumValue(r['配对模式'], { '无': 'none', '同日换汇': 'fx_convert', '同币种转账': 'internal_transfer' }, 'none');
        const priorPair = (ex || {}).pairing || {};
        const manualPolicy = enumValue(r['手动配对'], { '禁用': 'off', '仅同分组': 'same_group', '限日差跨组': 'within_days' }, priorPair.manual_policy);
        const rawDays = text(r['最大日差']);
        const manualDays = rawDays ? Number(rawDays) : (!r['手动配对'] ? priorPair.manual_max_days : undefined);
        const rule = Object.assign({}, ex || {}, {
          code: r['代码'], name: r['名称'] || r['代码'], source_sheet: r.__source_sheet || '规则', source_row: sourceRow(r, i),
          expression_version: text(r['表达式版本']) || 'legacy',
          priority: r['优先级'] == null || r['优先级'] === '' ? 100 : Number(r['优先级']),
          enabled: r['启用'] == null || r['启用'] === '' ? true : BOOL(r['启用'], undefined),
          action, exclude_reason: r['排除原因'] || '',
          direction: enumValue(r['方向'], { '符号翻转': 'sign_flip', '固定': 'fixed' }, 'sign_flip'),
          tiny_policy: enumValue(r['微小金额政策'], { '跳过': 'skip', '强制入账': 'book' }, 'skip'),
          pairing: { mode, group_expr: r['分组公式'] || undefined, residual_account: r['残差科目'] || undefined },
          match_expr: r['匹配公式'] || '',
        });
        if (manualPolicy !== undefined) rule.pairing.manual_policy = manualPolicy;
        if (manualPolicy === 'within_days' && manualDays !== undefined) rule.pairing.manual_max_days = manualDays;
        rule.lines = lines && lines.length ? lines.slice().sort((a, b) => Number(a['行号']) - Number(b['行号'])).map(L => ({
          side: mapEnum(L['借贷方向'], { '借': 'debit', '贷': 'credit', '自动': 'auto' }),
          account_expr: L['科目公式'],
          amount_expr: L['USD金额公式'] || 'ROUND(ABS(amount_usd),2)',
          amount_orig_expr: L['原币金额公式'] || undefined,
          currency_expr: L['币种公式'] || undefined,
          desc_expr: L['摘要公式'] || undefined,
          project_expr: L['项目公式'] || undefined,
        })) : (ex && ex.lines || []);
        const ruleErrors = validateRule(rule, [...existing.values()].filter(other => other !== ex));
        if (ruleErrors.length) { ruleErrors.forEach(msg => errors.push({ sheet: '规则', row: i + 2, msg })); return; }
        if (ex) st.update++; else st.new++;
        changes.rules.push({ rule, hasLines: !!(lines && lines.length) });
        existing.set(rule.code, rule);
      });
    }

    if (canonical['月度汇率']) {
      const values = new Map(), st = stats['月度汇率'] = { total: canonical['月度汇率'].length, new: 0, update: 0 };
      canonical['月度汇率'].forEach((r, i) => {
        const month = text(r['月份']), ccy = text(r['币种']).toUpperCase(), rate = Number(r['汇率']);
        if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || !/^[A-Z]{3}$/.test(ccy) || !text(r['汇率']) || !Number.isFinite(rate) || rate <= 0) {
          errors.push(diagnostic('error', '月度汇率', sourceRow(r, i), '月份须为YYYY-MM、币种须为三位代码、汇率须大于零')); return;
        }
        const key = month + '|' + ccy;
        if (!values.has(key)) values.set(key, { month, ccy, rates: [], source_sheet: r.__source_sheet || '月度汇率', source_row: sourceRow(r, i) });
        values.get(key).rates.push(rate);
      });
      changes.fx = [...values.values()];
      changes.fx.forEach(r => { if (masterData.fx && masterData.fx[r.month + '|' + r.ccy]) st.update++; else st.new++; });
    }

    if (purpose === 'generation_rules' && errors.length) changes.blocked = true;
    /* 应用（upsert） */
    async function apply(storeOverride) {
      const Sref = storeOverride || global.JEStore;
      if (changes.blocked) throw new Error((purpose === 'settings' ? 'Acct Mapping 存在冲突' : PURPOSE_LABELS[purpose] + '存在错误') + '，整批未应用：' + errors.map(e => e.msg).join('；'));
      if (purpose !== 'generation_rules' && changes.rules.length) throw new Error('当前入口不能更新凭证生成规则');
      if (changes.rules.length) {
        const current = await Sref.all('rules');
        for (const change of changes.rules) {
          const issues = validateRule(change.rule, current.filter(r => r.code !== change.rule.code));
          if (issues.length) throw new Error('规则已改变，请重新预览：' + issues.join('；'));
        }
      }
      if (changes.coa.length || changes.bank.length) {
        // 写任何设置前重验最新主数据，防止预览后的另一次编辑引入冲突。
        const coa = await Sref.all('coa'), banks = await Sref.all('bank_accounts');
        const conflicts = prospectiveConflicts(coa, banks);
        if (conflicts.length) throw new Error('Acct Mapping 存在冲突，未应用设置：' + conflicts.map(c => c.msg).join('；'));
        for (const target of stagedCoa(coa).filter(r => touchedCoa.has(coaKey(r)))) await Sref.put('coa', target);
        for (const target of stagedBanks(banks).filter(r => touchedKeys.has(A.cashKey(r.entity, r.bank, r.currency)) || touchedCoa.has(coaKey({ entity: r.entity, code: r.cash_code })))) {
          await Sref.put('bank_accounts', target);
        }
      }
      if (changes.inv.length) {
        const rows = await Sref.all('investments');
        const idx = new Map(rows.map(r => [String(r.name).trim().toLowerCase(), r]));
        for (const c of changes.inv) {
          const ex = idx.get(String(c.name).trim().toLowerCase());
          const target = ex ? Object.assign(ex, c) : Object.assign({}, c);
          const id = await Sref.put('investments', target);
          if (target.id == null) target.id = id;
          idx.set(String(c.name).trim().toLowerCase(), target);
        }
      }
      if (changes.rules.length) {
        const rows = await Sref.all('rules');
        const idx = new Map(rows.map(r => [r.code, r]));
        for (const c of changes.rules) {
          const ex = idx.get(c.rule.code);
          const target = ex ? Object.assign(ex, c.rule, { id: ex.id }) : Object.assign({}, c.rule);
          if (!target.lines) target.lines = [];
          const id = await Sref.put('rules', target);
          if (target.id == null) target.id = id;
          idx.set(target.code, target);
        }
      }
      if (changes.fx.length) {
        const existing = await Sref.all('fx');
        for (const value of changes.fx) {
          const old = existing.find(r => r.month === value.month && r.ccy === value.ccy);
          await Sref.put('fx', old ? { ...old, ...value } : value);
        }
      }
      if (!storeOverride && global.JEApp && global.JEApp.loadAll) await global.JEApp.loadAll();
    }

    errors.forEach(e => { if (!e.severity) e.severity = 'error'; });
    return { errors, warnings, stats, changes, blocked: changes.blocked, apply };
  }

  global.JESettings = { SHEET_SPECS, PURPOSE_LABELS, allowedSheets, selectCanonical, exportSheets, exportGenerationRules, exportQualityRules, detectSheets, parseTable, validateRule, buildChanges };
  if (typeof module !== 'undefined' && module.exports) module.exports = global.JESettings;
})(typeof window !== 'undefined' ? window : globalThis);


/* =========================================================================
 * JEGrid —— 轻量数据表格组件（无依赖）
 *   列拖动排序（拖动表头） / 列宽拖拽调整 / 点击表头排序
 *   表头第二行：列筛选（文本包含 / 金额 ＞ ＜ ＝ ≠ ≥ ≤ / 枚举下拉）
 *   仅列序、列宽持久化；筛选与排序仅限当前页面，避免残留条件隐藏数据
 * ========================================================================= */
(function (global) {
  'use strict';

  function el(tag, attrs, ...children) {
    const e = document.createElement(tag);
    if (attrs) for (const [k, v] of Object.entries(attrs)) {
      if (k === 'class') e.className = v;
      else if (k === 'style') e.style.cssText = v;
      else if (k.startsWith('on') && typeof v === 'function') e.addEventListener(k.slice(2), v);
      else if (k === 'value') e.value = v;
      else if (k === 'checked') e.checked = v;
      else if (k === 'selected') e.selected = v;
      else if (v != null) e.setAttribute(k, v);
    }
    for (const c of children.flat()) {
      if (c == null) continue;
      e.append(c.nodeType ? c : document.createTextNode(String(c)));
    }
    return e;
  }

  function loadState(id) {
    try { return JSON.parse(localStorage.getItem('je_grid_' + id)) || {}; } catch (e) { return {}; }
  }
  function saveState(id, st) {
    try { localStorage.setItem('je_grid_' + id, JSON.stringify({ order: st.order, widths: st.widths, layout: 2, fit: st.fit })); } catch (e) { /* 忽略 */ }
  }

  function numMatch(v, op, target) {
    if (!op || target === '' || target == null) return true;
    const n = Number(v);
    if (isNaN(n)) return false;
    const t = Number(target);
    switch (op) {
      case '=': return n === t;
      case '≠': return n !== t;
      case '>': return n > t;
      case '<': return n < t;
      case '≥': return n >= t;
      case '≤': return n <= t;
    }
    return true;
  }

  function columnLayout(columns, widths, fit, openKey) {
    // A filter editor needs more room than its closed button.
    const editorWidth = c => c.key === openKey ? (c.type === 'amount' ? 144 : 118) : 0;
    const natural = c => Math.max(24, editorWidth(c), Number(widths[c.key]) || Number(c.width) || 110);
    if (!fit) return { minWidth: 0, width: columns.reduce((sum, c) => sum + natural(c), 0) + 'px', columns: columns.map(c => natural(c) + 'px') };
    const minimums = columns.map(c => Math.max(24, editorWidth(c), Number(c.minWidth) || 70));
    const minWidth = minimums.reduce((sum, value) => sum + value, 0);
    const weights = columns.map((c, i) => c.flex === 0 ? 0 : Math.max(1, natural(c) - minimums[i]));
    const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
    return {
      minWidth, width: '100%',
      columns: columns.map((c, i) => {
        if (!weights[i] || !totalWeight) return minimums[i] + 'px';
        const share = weights[i] / totalWeight;
        const offset = minimums[i] - minWidth * share;
        return `calc(${share * 100}% ${offset < 0 ? '-' : '+'} ${Math.abs(offset)}px)`;
      }),
    };
  }

  /**
   * createGrid({
   *   id,                                  // 布局/筛选持久化键
   *   columns: [{
   *     key, label, en, width,             // 基础
   *     type: 'text'|'amount'|'select'|'none',
   *     value?: row => 排序/筛选用的原始值（默认 row[key]）
   *     filterOptions?: rows => [值...]     // select 型筛选的可选项
   *     cls?: 'desc' 等
   *   }],
   *   cell: (row, col) => 节点|字符串,      // 每格渲染
   *   rowClass?: row => class,
   *   onFilterChange?: fn                  // 任一筛选变化（供外层重算分页）
   * })
   * 实例：filterSort(rows) 应用列筛选+排序；render(container, pageRows, allRows)
   */
  function createGrid(cfg) {
    // 注意：filters/sort 不持久化（避免上次会话的筛选残留导致"看不到数据"），只记忆列序与列宽
    const saved = loadState(cfg.id) || {};
    const st = {
      order: (Array.isArray(saved.order) && saved.order.length) ? saved.order : cfg.columns.map(c => c.key),
      widths: saved.widths || {},
      fit: saved.layout === 2 ? saved.fit === true : cfg.fitToContainer === true && saved.fit !== false,
      sort: null,
      filters: {},
      ui: { open: null },   // 当前展开编辑的筛选列（点击才展开，点击搜索才应用）
    };
    cfg.columns.forEach(c => { if (!st.order.includes(c.key)) st.order.push(c.key); });
    st.order = st.order.filter(k => cfg.columns.some(c => c.key === k));

    const colByKey = {};
    cfg.columns.forEach(c => { colByKey[c.key] = c; });
    const colByKeyOrdered = () => st.order.map(k => colByKey[k]).filter(Boolean);

    const rawVal = (c, r) => (c.value ? c.value(r) : r[c.key]);

    function filterSort(rows) {
      let out = rows.filter(r => {
        for (const k of Object.keys(st.filters)) {
          const f = st.filters[k] || {};
          const hasText = f.text != null && f.text !== '';
          const hasOp = !!f.op;
          if (!hasText && !hasOp) continue;
          const c = colByKey[k];
          if (!c) continue;
          const raw = rawVal(c, r);
          if (c.type === 'amount') {
            if (hasOp && !numMatch(raw, f.op, f.value)) return false;
          }
          else if (hasText) {
            if (!String(raw == null ? '' : raw).toLowerCase().includes(String(f.text).toLowerCase())) return false;
          }
        }
        return true;
      });
      if (st.sort && st.sort.key && colByKey[st.sort.key]) {
        const c = colByKey[st.sort.key];
        const dir = st.sort.dir === 'desc' ? -1 : 1;
        out = out.slice().sort((a, b) => {
          const va = rawVal(c, a), vb = rawVal(c, b);
          if (c.type === 'amount') return (((va == null ? 0 : Number(va))) - ((vb == null ? 0 : Number(vb)))) * dir;
          return String(va == null ? '' : va).localeCompare(String(vb == null ? '' : vb)) * dir;
        });
      }
      return out;
    }

    let currentRows = [], currentAll = [], host = null;
    /* 输入过程不重渲染；应用筛选后把焦点还给对应控件，避免“打一个字就失焦”。 */
    const focusFilter = (key, kind) => {
      setTimeout(() => {
        if (!host) return;
        const node = host.querySelector(`[data-fkey="${key}"]`);
        if (!node) return;
        if (kind === 'toggle') { node.focus(); return; }
        node.focus();
        if (node.setSelectionRange && node.value != null) { const n = String(node.value).length; node.setSelectionRange(n, n); }
      }, 0);
    };

    function render(container, pageRows, allRows) {
      currentRows = pageRows; currentAll = allRows || pageRows; host = container;
      container.innerHTML = '';
      const cols = colByKeyOrdered();
      const naturalWidths = {};
      const measure = cols.some(c => c.measure) && document.createElement('canvas').getContext?.('2d');
      if (measure) {
        const style = getComputedStyle(container);
        const font = (style.getPropertyValue('--sheet-font-size').trim() || '11px') + ' ' + style.fontFamily;
        const sample = (allRows || pageRows).slice(0, 160).concat(pageRows);
        for (const c of cols) if (c.measure && !st.widths[c.key]) {
          measure.font = '600 ' + font;
          const labelWidth = measure.measureText(c.label + (c.en ? ' ' + c.en : '')).width + 22;
          measure.font = font;
          let width = labelWidth;
          for (const record of sample) {
            const value = typeof c.measure === 'function' ? c.measure(record) : rawVal(c, record);
            width = Math.max(width, measure.measureText(String(value ?? '').replace(/\s+/g, ' ').slice(0, 96)).width + 14);
            if (width >= c.width) break;
          }
          naturalWidths[c.key] = Math.min(c.width, Math.max(c.minWidth || 24, Math.ceil(width)));
        }
      }
      const layout = columnLayout(cols, { ...naturalWidths, ...st.widths }, st.fit, st.ui.open);
      const table = el('table', { class: 'flat je-grid' + (st.fit ? ' je-grid-fit' : ''), style: 'width:' + layout.width + ';min-width:' + layout.minWidth + 'px;table-layout:fixed' });
      const cg = el('colgroup');
      cols.forEach((c, i) => cg.append(el('col', { style: 'width:' + layout.columns[i] })));
      table.append(cg);

      /* ---- 表头（排序 + 拖动列序 + 拖拽列宽） ---- */
      const hr = el('tr', { class: 'je-head-row' });
      cols.forEach(c => {
        const align = c.align || (c.type === 'amount' ? 'right' : 'left');
        const t = el('th', { class: 'je-th', 'data-key': c.key, 'data-align': align, style: 'text-align:' + align, draggable: 'true' });
        const lbl = el('span', { class: 'je-th-label', title: c.label + (c.en ? ' · ' + c.en : ''), style: c.sortable === false ? '' : 'cursor:pointer' },
          el('span', null, c.label),
          c.en ? el('span', { class: 'en' }, c.en) : null,
          (st.sort && st.sort.key === c.key) ? el('span', { class: 'sort-ind' }, st.sort.dir === 'desc' ? '▼' : '▲') : null);
        if (c.sortable !== false) {
          lbl.addEventListener('click', () => {
            if (!st.sort || st.sort.key !== c.key) st.sort = { key: c.key, dir: 'asc' };
            else if (st.sort.dir === 'asc') st.sort = { key: c.key, dir: 'desc' };
            else st.sort = null;
            saveState(cfg.id, st);
            cfg.onFilterChange ? cfg.onFilterChange() : render(container, currentRows, currentAll);
          });
        }
        /* 列序拖动 */
        t.addEventListener('dragstart', e => {
          e.dataTransfer.setData('text/plain', c.key);
          e.dataTransfer.effectAllowed = 'move';
          t.classList.add('dragging');
        });
        t.addEventListener('dragend', () => t.classList.remove('dragging'));
        t.addEventListener('dragover', e => {
          if (e.dataTransfer.types.includes('text/plain')) { e.preventDefault(); t.classList.add('drop-target'); }
        });
        t.addEventListener('dragleave', () => t.classList.remove('drop-target'));
        t.addEventListener('drop', e => {
          e.preventDefault();
          t.classList.remove('drop-target');
          const srcKey = e.dataTransfer.getData('text/plain');
          if (!srcKey || srcKey === c.key || !colByKey[srcKey]) return;
          const from = st.order.indexOf(srcKey);
          const to = st.order.indexOf(c.key);
          st.order.splice(from, 1);
          st.order.splice(st.order.indexOf(c.key) + (from < to ? 1 : 0), 0, srcKey);
          saveState(cfg.id, st);
          render(container, currentRows, currentAll);
        });
        /* 列宽拖拽 */
        const rz = el('span', { class: 'je-resize', title: '拖动调整列宽' });
        rz.addEventListener('mousedown', e => {
          e.preventDefault(); e.stopPropagation();
          const startX = e.clientX;
          cols.forEach((column, i) => { st.widths[column.key] = Math.max(24, Math.round(cg.children[i].getBoundingClientRect().width)); });
          st.fit = false;
          table.classList.remove('je-grid-fit');
          table.style.minWidth = '0';
          cols.forEach((column, i) => { cg.children[i].style.width = st.widths[column.key] + 'px'; });
          table.style.width = cols.reduce((sum, column) => sum + st.widths[column.key], 0) + 'px';
          const startW = st.widths[c.key];
          const move = ev => {
            const w = Math.max(56, startW + ev.clientX - startX);
            st.widths[c.key] = w;
            const idx = st.order.indexOf(c.key);
            if (cg.children[idx]) cg.children[idx].style.width = w + 'px';
            table.style.width = cols.reduce((s, cc) => s + (st.widths[cc.key] || cc.width || 110), 0) + 'px';
          };
          const up = () => {
            document.removeEventListener('mousemove', move);
            document.removeEventListener('mouseup', up);
            saveState(cfg.id, st);
          };
          document.addEventListener('mousemove', move);
          document.addEventListener('mouseup', up);
        });
        t.append(lbl, rz);
        hr.append(t);
      });
      const head = el('thead');
      head.append(hr);

      /* ---- 筛选行：点击🔍展开输入，点击“搜索”或回车才应用；输入过程零重渲染 ---- */
      const fr = el('tr', { class: 'je-filter-row' });
      cols.forEach(c => {
        const align = c.align || (c.type === 'amount' ? 'right' : 'left');
        const td = el('td', { class: 'je-filter-cell', 'data-key': c.key, 'data-align': align, style: 'text-align:' + align });
        if (c.type === 'none' || c.filterable === false) {
          td.append(el('span', { class: 'muted' }, '—'));
          fr.append(td);
          return;
        }
        const f = st.filters[c.key] || {};
        const applied = (f.text != null && f.text !== '') || !!f.op;
        const apply = next => {
          if (next && ((next.text != null && next.text !== '') || next.op)) st.filters[c.key] = next;
          else delete st.filters[c.key];
          saveState(cfg.id, st);
          cfg.onFilterChange ? cfg.onFilterChange() : render(host, currentRows, currentAll);
        };
        if (st.ui.open !== c.key) {
          const hint = c.type === 'amount'
            ? `${f.op || ''} ${f.value == null ? '' : f.value}`.trim()
            : String(f.text || '');
          const short = hint.length > 6 ? hint.slice(0, 6) + '…' : hint;
          const btn = el('button', {
            class: 'je-f-toggle' + (applied ? ' on' : ''), 'data-fkey': c.key,
            title: applied ? `筛选中：${hint}（点击修改）` : '点击展开搜索',
          }, applied ? '✓ ' + short : '🔍');
          btn.addEventListener('click', () => {
            st.ui.open = c.key;
            render(host, currentRows, currentAll);
            focusFilter(c.key, c.type === 'select' && c.filterOptions ? 'select' : 'input');
          });
          td.append(btn);
          fr.append(td);
          return;
        }
        /* 展开态：input/select 只更新本地草稿，不触发渲染 */
        const draft = { text: f.text != null ? String(f.text) : '', op: f.op || '', value: f.value != null ? f.value : '' };
        const closeOnly = () => { st.ui.open = null; render(host, currentRows, currentAll); focusFilter(c.key, 'toggle'); };
        const run = payload => { st.ui.open = null; apply(payload); focusFilter(c.key, 'toggle'); };
        const go = el('button', { class: 'je-f-go', title: '按当前输入搜索（回车同效）' }, '搜索');
        const cancel = el('button', { class: 'je-f-x', title: '收起且不应用本次输入' }, '×');
        cancel.addEventListener('click', closeOnly);
        if (c.type === 'amount') {
          const box = el('span', { class: 'je-f-box' });
          const ops = el('select', { class: 'je-f-op' },
            [['', ''], ['>', '＞'], ['<', '＜'], ['=', '＝'], ['≥', '≥'], ['≤', '≤'], ['≠', '≠']]
              .map(([v, t2]) => el('option', { value: v }, t2)));
          ops.value = draft.op;
          const val = el('input', { class: 'je-f-val', placeholder: '金额', value: draft.value, 'data-fkey': c.key });
          ops.addEventListener('change', () => { draft.op = ops.value; });
          val.addEventListener('input', () => { draft.value = val.value; });
          val.addEventListener('keydown', e => {
            if (e.key === 'Enter') { e.preventDefault(); run({ op: draft.op, value: draft.value, text: '' }); }
          });
          go.addEventListener('click', () => run({ op: draft.op, value: draft.value, text: '' }));
          box.append(el('span', { class: 'je-f-amount' }, ops, val), go, cancel);
          td.append(box);
        }
        else if (c.type === 'select' && c.filterOptions) {
          const box = el('span', { class: 'je-f-box' });
          const options = ['', ...c.filterOptions(currentAll || [])];
          const sel = el('select', { class: 'je-f-text', 'data-fkey': c.key },
            options.map(v => el('option', { value: v }, v === '' ? '全部 All' : v)));
          sel.value = f.text || '';
          /* 下拉是明确的单击选择，立即应用并保持展开；焦点在重渲染后还给下拉 */
          sel.addEventListener('change', () => {
            apply({ text: sel.value, op: '', value: '' });
            focusFilter(c.key, 'select');
          });
          box.append(sel, cancel);
          td.append(box);
        }
        else {
          const box = el('span', { class: 'je-f-box' });
          const i = el('input', { class: 'je-f-text', placeholder: '包含 Contains…', value: draft.text, 'data-fkey': c.key });
          i.addEventListener('input', () => { draft.text = i.value; });
          i.addEventListener('keydown', e => {
            if (e.key === 'Enter') { e.preventDefault(); run({ text: i.value, op: '', value: '' }); }
          });
          go.addEventListener('click', () => run({ text: i.value, op: '', value: '' }));
          box.append(i, go, cancel);
          td.append(box);
        }
        fr.append(td);
      });
      head.append(fr); table.append(head);

      /* ---- 表体 ---- */
      const tbody = el('tbody');
      pageRows.forEach(r => {
        const tr = el('tr', { class: cfg.rowClass ? cfg.rowClass(r) : '', 'data-row-id': cfg.rowId ? cfg.rowId(r) : r.id });
        cols.forEach(c => {
          const align = c.align || (c.type === 'amount' ? 'right' : 'left');
          const td = el('td', { class: (c.cls ? c.cls + ' ' : '') + (align === 'right' ? 'r' : ''), 'data-key': c.key, 'data-align': align, style: 'text-align:' + align });
          const content = cfg.cell ? cfg.cell(r, c) : c.cell ? c.cell(r, c) : (r[c.key] == null ? '' : String(r[c.key]));
          if (content instanceof Node) {
            td.classList.add('grid-control');
            td.append(content);
          } else {
            td.title = content == null ? '' : String(content);
            td.append(document.createTextNode(content == null ? '' : String(content)));
          }
          tr.append(td);
        });
        tbody.append(tr);
      });
      table.append(tbody);
      container.append(el('div', { class: 'je-table-wrap', tabindex: '0', role: 'region', 'aria-label': '流水表格' }, table));
    }

    const activeFilterCount = () => Object.values(st.filters)
      .filter(f => f && ((f.text != null && f.text !== '') || f.op)).length;
    const clearFilters = () => { Object.keys(st.filters).forEach(k => delete st.filters[k]); st.sort = null; if (st.ui) st.ui.open = null; };
    const fitColumns = () => { st.fit = true; saveState(cfg.id, st); };
    const compactColumns = () => { st.fit = false; st.widths = {}; saveState(cfg.id, st); };
    return { filterSort, render, state: st, activeFilterCount, clearFilters, fitColumns, compactColumns };
  }

  global.JEGrid = { createGrid };
  if (typeof module !== 'undefined' && module.exports) module.exports = global.JEGrid;
})(typeof window !== 'undefined' ? window : globalThis);


/* Worksheet-style view controls. The caller supplies the entire scoped result before paging. */
(function(g) {
  'use strict';
  const str = v => v == null ? '' : String(v);
  const norm = v => str(v).normalize('NFKC').toLowerCase();
  const title = v => str(v) || '（空白）';
  const collator = new Intl.Collator('zh-CN', {numeric:true,sensitivity:'base'});
  const tokens = v => [...new Set(norm(v).trim().split(/\s+/u).filter(Boolean))];
  const ROWS_PER_PICKER_PAGE = 100;
  const measure = (th,col) => {
    const width=Math.round(th?.getBoundingClientRect().width||0);
    return width||Math.max(62,Number(col.width)||96,Number(col.minWidth)||0);
  };
  function filterDay(value){
    if(value instanceof Date&&Number.isFinite(value.getTime()))return value.toISOString().slice(0,10);
    const s=str(value).trim();
    const m=s.match(/^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})(?:日|[T ].*)?$/);
    const slash=s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    const parts=m?m.slice(1):slash&&+slash[1]<=12&&+slash[2]>12?[slash[3],slash[1],slash[2]]:
      slash&&+slash[1]>12&&+slash[2]<=12?[slash[3],slash[2],slash[1]]:null;
    if(!parts)return '';
    const iso=parts.map((v,i)=>i?v.padStart(2,'0'):v).join('-');
    return g.JEEngine.validDate(iso)?iso:'';
  }
  function create({h,id,columns}) {
    if(typeof h!=='function'||!id||!Array.isArray(columns)||!columns.length||
      columns.some(c=>!c.key||!c.label||typeof c.value!=='function')||
      new Set(columns.map(c=>c.key)).size!==columns.length)throw new TypeError('表格列设置无效');
    const choices = columns.filter(c=>c.searchable!==false), searchable = new Set(choices.map(c=>c.key));
    let fields = new Set(searchable), words = [], query = '', widths = Object.create(null);
    const filters = new Map();
    const pref = 'je.sheetWidths.v1.'+id;
    try {
      const stored=JSON.parse(g.localStorage?.getItem(pref)||'{}');
      for(const c of columns) if(Number.isFinite(stored?.[c.key])&&stored[c.key]>=44&&stored[c.key]<=960)
        widths[c.key]=stored[c.key];
    } catch(_) {}
    const saveWidths=()=>{try{g.localStorage?.setItem(pref,JSON.stringify(widths));}catch(_){}};
    const value=(c,row)=>{
      const raw=c.value(row);
      return c.date&&raw instanceof Date?filterDay(raw):str(raw);
    };
    function apply(rows,omit) {
      if(!words.length&&!filters.size)return rows;
      const exact=[...filters].filter(([key])=>key!==omit).map(([key,values])=>[columns.find(c=>c.key===key),values]);
      const picked=words.length?choices.filter(c=>fields.has(c.key)):[];
      return rows.filter(row=>{
        if(exact.some(([col,values])=>!values.has(value(col,row))))return false;
        if(!words.length)return true;
        if(!picked.length)return false;
        const hay=picked.map(c=>norm(c.searchText?c.searchText(row):c.value(row)));
        return words.every(word=>hay.some(v=>v.includes(word)));
      });
    }
    function active(){return words.length>0||filters.size>0;}
    function clear(){filters.clear();query='';words=[];fields=new Set(searchable);}
    function controls({onChange,searchLabel='搜索表格',placeholder='搜索',buttonText='搜索',autoSearch=false}={}) {
      const input=h('input',{type:'search','aria-label':searchLabel,placeholder,value:query,maxlength:300,...(autoSearch?{'data-je-autosearch':id}:{})});
      const all=h('input',{type:'checkbox','aria-label':'全部搜索字段'});
      const notice=h('summary',{'aria-label':'搜索字段'},'搜索字段');
      const draft=new Set(fields);
      const items=choices.map(c=>{
        const cb=h('input',{type:'checkbox',checked:draft.has(c.key)});
        return [c,cb,h('label',null,cb,c.label)];
      });
      const refresh=()=>{
        all.checked=draft.size===choices.length;
        all.indeterminate=draft.size>0&&draft.size<choices.length;
        notice.textContent=draft.size===choices.length?'搜索字段：全部':'搜索字段：'+draft.size;
      };
      all.addEventListener('change',()=>{
        draft.clear();if(all.checked)for(const key of searchable)draft.add(key);
        for(const [c,cb] of items)cb.checked=draft.has(c.key);
        refresh();
      });
      for(const [c,cb] of items) cb.addEventListener('change',()=>{
        cb.checked?draft.add(c.key):draft.delete(c.key);
        refresh();
      });
      const commit=()=>{fields=new Set(draft);query=input.value.trim();words=tokens(query);panel.open=false;onChange?.();};
      refresh();
      const panel=h('details',{class:'je-sheet-fields'},notice,h('div',{class:'je-sheet-fields-pop'},
        h('label',{class:'je-sheet-all'},all,'全部字段'),items.map(([, ,label])=>label),
        h('button',{type:'button',onclick:commit},'应用字段')));
      let debounceTimer=0;
      if(autoSearch){
        input.addEventListener('input',()=>{
          clearTimeout(debounceTimer);
          debounceTimer=setTimeout(()=>{
            const s=input.selectionStart, e=input.selectionEnd;
            query=input.value.trim();words=tokens(query);onChange?.();
            queueMicrotask(()=>{
              const cur=document.querySelector('[data-je-autosearch="'+id+'"]');
              if(cur){cur.focus();try{cur.setSelectionRange(s,e);}catch(_){}}
            });
          },200);
        });
      }
      input.addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();e.stopPropagation();clearTimeout(debounceTimer);commit();}});
      const submit=autoSearch?null:h('button',{type:'button',onclick:commit},buttonText);
      return h('div',{class:'je-sheet-search'},panel,input,submit);
    }
    function openPicker(col,source,onChange,trigger) {
      const rows=typeof source==='function'?source():source;
      if(!Array.isArray(rows))throw new TypeError('筛选须读取完整表格结果');
      const current=filters.get(col.key), counts=new Map();
      for(const row of apply(rows,col.key)){
        const val=value(col,row);counts.set(val,(counts.get(val)||0)+1);
      }
      for(const val of current||[])if(!counts.has(val))counts.set(val,0);
      const vals=[...counts.keys()].sort((a,b)=>a===''?b===''?0:1:b===''?-1:collator.compare(a,b));
      const marked=current?new Set(current):new Set(vals);
      let displayed=[],shown=ROWS_PER_PICKER_PAGE,boxes=[];
      const openGroups=new Set(), days=new Map(col.date?vals.map(v=>[v,filterDay(v)]):[]);
      const document=trigger.ownerDocument;
      const search=h('input',{type:'search','aria-label':'搜索筛选值',placeholder:'搜索值'});
      const list=h('div',{class:'je-sheet-value-list'});
      const info=h('span',{role:'status'});
      const done=(changed)=>{
        dialog.close();
        dialog.remove();
        if(changed)onChange?.();
        else trigger.focus();
      };
      const update=()=>{
        for(const {box,keys} of boxes){
          const n=keys.filter(v=>marked.has(v)).length;
          box.checked=n===keys.length;box.indeterminate=n>0&&n<keys.length;
        }
        info.textContent='已选 '+marked.size+' 项 · '+displayed.length+' 个匹配值';
      };
      const checkbox=(keys,label)=>{
        const box=h('input',{type:'checkbox','aria-label':label,onchange:e=>{
          for(const key of keys)e.target.checked?marked.add(key):marked.delete(key);
          update();
        }});
        boxes.push({box,keys});return box;
      };
      const leaf=(keys,label=title(keys[0]))=>h('label',{title:label},
        checkbox(keys,label),h('span',null,label),h('small',null,keys.reduce((n,key)=>n+counts.get(key),0)));
      function tree(){
        const years=new Map(), other=[];
        for(const v of displayed){
          const day=days.get(v);
          if(!day){other.push(v);continue;}
          const [year,month]=day.split('-');
          if(!years.has(year))years.set(year,new Map());
          const months=years.get(year);
          if(!months.has(month))months.set(month,new Map());
          const dateKeys=months.get(month);
          if(!dateKeys.has(day))dateKeys.set(day,[]);
          dateKeys.get(day).push(v);
        }
        const group=(key,label,keys,children,initial)=>{
          const details=h('details',{class:'je-sheet-date-group',open:openGroups.has(key)||initial?true:null},
            h('summary',null,h('label',null,checkbox(keys,label),h('span',null,label))),children);
          details.addEventListener('toggle',()=>details.open?openGroups.add(key):openGroups.delete(key));
          return details;
        };
        const flatten=dateKeys=>[...dateKeys.values()].flat();
        return [...[...years].sort().map(([year,months])=>group(year,year+'年',[...months.values()].flatMap(flatten),
          [...months].sort().map(([month,dateKeys])=>group(year+'-'+month,year+'年'+Number(month)+'月',flatten(dateKeys),
            [...dateKeys].sort().map(([date,keys])=>leaf(keys,date)),!!search.value.trim())),
          years.size===1||!!search.value.trim())),...other.map(v=>leaf([v]))];
      }
      const repaint=()=>{
        const needle=norm(search.value).trim();
        displayed=vals.filter(v=>norm(title(v)).includes(needle)||(days.get(v)||'').includes(needle));
        boxes=[];
        list.replaceChildren(...(col.date?tree():displayed.slice(0,shown).map(v=>leaf([v]))));
        more.hidden=col.date||displayed.length<=shown;
        update();
      };
      const button=(name,fn)=>h('button',{type:'button',onclick:fn},name);
      const more=button('再显示 100 项',()=>{shown+=ROWS_PER_PICKER_PAGE;repaint();});
      const dialog=h('dialog',{class:'je-sheet-picker','aria-label':'筛选：'+col.label},
        h('h3',null,'筛选：'+col.label),
        h('div',{class:'je-sheet-picker-tools'},search,button('全选',()=>{displayed.forEach(v=>marked.add(v));repaint();}),
          button('全不选',()=>{displayed.forEach(v=>marked.delete(v));repaint();})),
        info,list,more,h('div',{class:'je-sheet-picker-actions'},
          button('清除此列',()=>{filters.delete(col.key);done(true);}),button('取消',()=>done(false)),
          h('button',{type:'button',class:'primary',onclick:()=>{
            if(vals.every(v=>marked.has(v)))filters.delete(col.key);else filters.set(col.key,new Set(marked));
            done(true);
          }},'应用筛选')));
      search.addEventListener('input',()=>{shown=ROWS_PER_PICKER_PAGE;repaint();});
      search.addEventListener('keydown',e=>{if(e.key==='Enter')e.preventDefault();});
      dialog.addEventListener('cancel',e=>{e.preventDefault();done(false);});
      document.body.append(dialog);repaint();dialog.showModal();search.focus();
    }
    const tables=new WeakMap();
    function decorate(wrapper,{source,onChange}={}) {
      if(!wrapper)return wrapper;
      const table=wrapper.tagName==='TABLE'?wrapper:wrapper.querySelector('table');
      const ths=[...(table?.tHead?.rows[table.tHead.rows.length-1]?.cells||[])];
      if(!table||ths.length!==columns.length)return wrapper;
      if(tables.has(table)){tables.get(table).config={source,onChange};return wrapper;}
      const meta={config:{source,onChange},basis:null};tables.set(table,meta);
      table.classList.add('je-sheet-grid');
      if(table!==wrapper)wrapper.classList.add('je-sheet-scroll');
      const doc=table.ownerDocument;
      let group=table.querySelector(':scope > colgroup');
      if(!group||group.children.length!==columns.length){
        group?.remove();group=doc.createElement('colgroup');
        columns.forEach(()=>group.append(doc.createElement('col')));
        table.insertBefore(group,table.tHead);
      }
      const cols=[...group.children], original=cols.map(c=>c.style.width);
      const oldWidth=table.style.width,oldLayout=table.style.tableLayout,oldMin=table.style.minWidth;
      const widthOf=(c,i)=>Math.max(44,Number(c.minWidth)||44,widths[c.key]||meta.basis[i]);
      const paint=()=>{
        if(!Object.keys(widths).length){
          table.classList.remove('je-sheet-sized');table.style.width=oldWidth;table.style.minWidth=oldMin;table.style.tableLayout=oldLayout;
          cols.forEach((c,i)=>{c.style.width=original[i];});meta.basis=null;return;
        }
        if(!meta.basis)meta.basis=ths.map((th,i)=>measure(th,columns[i]));
        const list=columns.map(widthOf), sum=list.reduce((a,b)=>a+b,0);
        table.classList.add('je-sheet-sized');
        table.style.width='100%';table.style.minWidth=sum+'px';table.style.tableLayout='fixed';
        cols.forEach((col,i)=>{col.style.width=list[i]+'px';});
      };
      ths.forEach((th,i)=>{
        const c=columns[i], parts=[...th.childNodes];
        const content=h('span',{class:'je-sheet-caption'},parts);
        const filter=h('button',{type:'button',class:'je-sheet-filter','aria-label':'筛选：'+c.label,
          'aria-pressed':filters.has(c.key)?'true':'false',title:'筛选：'+c.label,
          onclick:e=>{e.stopPropagation();openPicker(c,meta.config.source,meta.config.onChange,filter);}
        },'▾');
        const handle=h('button',{type:'button',class:'je-sheet-resize','aria-label':'调整'+c.label+'列宽',
          title:'拖拽调整列宽，双击恢复'});
        const box=h('div',{class:'je-sheet-th'},content,c.filterable===false?null:filter,handle);
        th.replaceChildren(box);
        let drag;
        const start=()=>{
          if(!meta.basis)meta.basis=ths.map((cell,k)=>measure(cell,columns[k]));
          return measure(th,c);
        };
        const resize=n=>{
          widths[c.key]=Math.max(44,Number(c.minWidth)||44,Math.min(960,Math.round(n)));
          paint();
        };
        handle.addEventListener('pointerdown',e=>{
          if(e.button!==0)return;
          e.stopPropagation();e.preventDefault();
          drag={pointer:e.pointerId,x:e.clientX,width:start(),moved:false};
          handle.setPointerCapture?.(e.pointerId);
        });
        handle.addEventListener('pointermove',e=>{
          if(!drag||drag.pointer!==e.pointerId)return;
          const dx=e.clientX-drag.x;if(!drag.moved&&Math.abs(dx)<2)return;
          drag.moved=true;resize(drag.width+dx);
        });
        const end=()=>{if(drag?.moved)saveWidths();drag=null;};
        handle.addEventListener('pointerup',end);
        handle.addEventListener('lostpointercapture',end);
        handle.addEventListener('pointercancel',end);
        handle.addEventListener('dblclick',e=>{e.stopPropagation();delete widths[c.key];paint();saveWidths();});
        handle.addEventListener('click',e=>e.stopPropagation());
        handle.addEventListener('keydown',e=>{
          if(e.key==='ArrowLeft'||e.key==='ArrowRight'){
            e.preventDefault();e.stopPropagation();resize(start()+(e.key==='ArrowLeft'?-12:12));saveWidths();
          } else if(e.key==='Home'){
            e.preventDefault();e.stopPropagation();delete widths[c.key];paint();saveWidths();
          }
        });
      });
      if(table.isConnected)paint();else queueMicrotask(()=>{if(table.isConnected)paint();});
      return wrapper;
    }
    return {controls,decorate,apply,active,clear};
  }
  const api={create};
  g.JESheetGrid=api;
  if(typeof module==='object'&&module.exports)module.exports=api;
})(typeof window!=='undefined'?window:globalThis);


/* =========================================================================
 * je-engine 校验：稳定来源关联、逐张按生成规则复算、月度完整性及统一余额区间。
 * 不把缺期初/期末或未执行的检查显示为通过；金额沿用引擎整数分值口径。
 * ========================================================================= */
(function (global) {
  'use strict';
  const E = global.JEEngine;
  const present = v => v != null && !(typeof v === 'string' && v.trim() === '');
  const balanceCents = cp => cp && present(cp.balance) && isFinite(Number(cp.balance)) ? E.toCents(cp.balance) : null;
  const monthStart = m => m + '-01';
  function monthEnd(m) {
    const [y, n] = m.split('-').map(Number);
    return new Date(Date.UTC(y, n, 0)).toISOString().slice(0, 10);
  }
  function nextMonth(m) {
    const [y, n] = m.split('-').map(Number);
    return new Date(Date.UTC(y, n, 1)).toISOString().slice(0, 7);
  }

  function monthlyPeriods(flows, checkpoints) {
    const groups = new Map();
    const add = (record, type) => {
      const key = E.accountKey(record);
      if (!groups.has(key)) groups.set(key, { flows: [], checkpoints: [] });
      groups.get(key)[type].push(record);
    };
    flows.forEach(f => add(f, 'flows'));
    checkpoints.forEach(c => add(c, 'checkpoints'));
    const periods = [], incomplete = [];
    for (const [fullkey, g] of groups) {
      const [entity, bank, acct, ccy] = fullkey.split('\u0001');
      const dates = [...g.flows, ...g.checkpoints].map(r => r.date).filter(E.validDate).sort();
      if (!dates.length) continue;
      const first = dates[0].slice(0, 7), last = dates[dates.length - 1].slice(0, 7);
      let previousEnd = null;
      for (let month = first; month <= last; month = nextMonth(month)) {
        const fs = g.flows.filter(f => E.validDate(f.date) && f.date.slice(0, 7) === month);
        const cps = g.checkpoints.filter(c => E.validDate(c.date) && c.date.slice(0, 7) === month)
          .sort((a, b) => a.date.localeCompare(b.date));
        const opening = cps.find(c => c.date === monthStart(month) && E.checkpointKind(c) === 'opening' && balanceCents(c) != null) || previousEnd;
        const endings = cps.filter(c => E.checkpointKind(c) === 'ending');
        const ending = endings.length ? endings[endings.length - 1] : null;
        // 月内末次余额之后仍有流水/新的 opening 时，不能称为完整月末。
        const coversMonth = !!ending && !fs.some(f => f.date > ending.date) && !cps.some(c => c.date > ending.date);
        const openingCents = balanceCents(opening);
        const endingCents = coversMonth ? balanceCents(ending) : null;
        const movements = fs.map(f => {
          const v = present(f.amount_rounded_override) ? f.amount_rounded_override : (present(f.amount_rounded) ? f.amount_rounded : f.amount);
          return present(v) && isFinite(Number(v)) ? E.toCents(v) : null;
        });
        const validFlows = movements.every(c => c != null);
        const receiptsCents = validFlows ? movements.filter(c => c > 0).reduce((s, c) => s + c, 0) : null;
        const paymentsCents = validFlows ? -movements.filter(c => c < 0).reduce((s, c) => s + c, 0) : null;
        const flowCents = validFlows ? receiptsCents - paymentsCents : null;
        const expectedCents = openingCents != null && flowCents != null ? openingCents + flowCents : null;
        const missing = [];
        if (!fs.length && !cps.length) missing.push('month');
        if (openingCents == null) missing.push('opening');
        if (endingCents == null) missing.push('ending');
        if (!validFlows) missing.push('amount');
        const executed = !missing.length;
        const diffCents = executed ? endingCents - expectedCents : null;
        const labels = { month: '缺月份（无流水及余额检查点）', opening: '缺期初余额', ending: '缺期末余额（周期不完整）', amount: '流水金额缺失或无效' };
        const rec = {
          fullkey, group: [entity, acct, ccy], entity, bank, acct, ccy, currency: ccy, month,
          hasOpening: openingCents != null, hasEnding: endingCents != null,
          openingCents, receiptsCents, paymentsCents, flowCents, endingCents,
          expectedCents, actualCents: endingCents, diffCents, diff: diffCents == null ? null : diffCents / 100,
          executed, pass: executed ? diffCents === 0 : null, missing,
          status: executed ? (diffCents === 0 ? '平 ✓' : '不平 ✗') : missing.map(m => labels[m]).join('；'),
          status_code: executed ? (diffCents === 0 ? 'pass' : 'break') : 'missing_' + missing.join('_and_'),
          start_date: monthStart(month), end_date: monthEnd(month),
          flow_ids: fs.filter(f => f.id != null).map(f => f.id),
          source_refs: [...(opening ? E.sourceRefs(opening, true) : []), ...fs.flatMap(f => E.sourceRefs(f)), ...(ending ? E.sourceRefs(ending, true) : [])],
        };
        periods.push(rec);
        if (!executed) incomplete.push(rec);
        previousEnd = endingCents != null ? ending : null;
      }
    }
    return { periods, incomplete };
  }

  function buildValidation(state, masterData) {
    const master = masterData || {};
    const flows = (state.flows || []).map(f => E.projectAmounts(f, master));
    const cps = state.checkpoints || [];
    const vouchers = state.vouchers || [];
    const rules = state.rules || [];
    const idx = E.buildMasterIndex(master);
    const mappingIssues = (idx.mappingConflicts || []).map(conflict => {
      const linkedFlows = flows.filter(f => idx.bankKey(f.entity, f.bank, f.currency) === conflict.key);
      const linkedCheckpoints = cps.filter(c => idx.bankKey(c.entity, c.bank, c.currency) === conflict.key);
      return { ...conflict, severity: 'error', sheet: 'Acct Mapping',
        flow_ids: linkedFlows.filter(f => f.id != null).map(f => f.id),
        flow_rows: linkedFlows.map(f => f.source_row == null ? f.row : f.source_row),
        flow_source_refs: linkedFlows.flatMap(f => E.sourceRefs(f)),
        checkpoint_source_refs: linkedCheckpoints.flatMap(c => E.sourceRefs(c, true)) };
    });
    const counts = {
      flowRows: flows.length, checkpoints: cps.length,
      include: flows.filter(f => f.include === true).length,
      generated: flows.filter(f => f.voucher_id != null).length,
      bookableNotGenerated: flows.filter(f => f.include === true && f.voucher_id == null && f.rule_code).length,
      excludedByRule: flows.filter(f => f.status === 'excluded').length,
      tiny: flows.filter(f => f.status === 'tiny').length,
      unmatched: flows.filter(f => f.status === 'unmatched' || f.status === 'error').length,
      vouchers: vouchers.length,
      voucherLines: vouchers.reduce((s, v) => s + (v.lines || []).length, 0),
    };

    const linkIssues = [], links = new Map(), byVoucher = new Map();
    const sourceIndex = E.voucherSourceIndex(flows);
    vouchers.forEach(v => {
      if (v.id != null) byVoucher.set(String(v.id), v);
      const result = v.biz_event_id&&!v.source_ids?.length?{flows:[],issues:[]}:E.resolveVoucherSources(v, flows, sourceIndex);
      links.set(v, result);
      result.issues.forEach(issue => linkIssues.push(Object.assign({ voucher: v.no || v.id }, issue)));
      result.flows.forEach(f => {
        if (f.voucher_id == null || v.id == null || String(f.voucher_id) !== String(v.id)) {
          linkIssues.push({ voucher: v.no || v.id, row: f.row, flow_id: f.id, source_refs: E.sourceRefs(f), msg: '流水指向的凭证与来源列表不一致' });
        }
        if (f.include !== true) linkIssues.push({ voucher: v.no || v.id, row: f.row, flow_id: f.id, source_refs: E.sourceRefs(f), msg: '已生成凭证但「生成」标记为否' });
      });
      if (!v.historical_import && !v.biz_event_id && !v.rule_snapshot && !rules.some(r => r.code === v.rule_code)) linkIssues.push({ voucher: v.no || v.id, msg: '已生成凭证但找不到规则或规则快照' });
    });
    flows.forEach(f => {
      if (f.voucher_id != null) {
        const voucher = byVoucher.get(String(f.voucher_id));
        if (!voucher || !links.get(voucher).flows.includes(f)) linkIssues.push({ row: f.row, flow_id: f.id, source_refs: E.sourceRefs(f), msg: '流水指向凭证但凭证未引用此来源' });
      } else if (f.include === true && f.rule_code && f.status !== 'tiny') {
        linkIssues.push({ row: f.row, flow_id: f.id, source_refs: E.sourceRefs(f), msg: '已勾选生成但尚未生成（需重新生成）' });
      }
    });

    const unbalanced = [];
    const lineTotal = (lines, side, field) => lines.filter(l => l.dr_cr === side).reduce((sum, l) => sum + l[field], 0);
    vouchers.forEach(v => {
      const lines = v.lines || [], issues = [];
      if (!lines.length) issues.push('无分录行');
      const invalid = lines.some(l => !['D', 'C'].includes(l.dr_cr) ||
        !Number.isSafeInteger(l.amount_cents) || !Number.isSafeInteger(l.usd_cents) || l.amount_cents < 0 || l.usd_cents < 0);
      if (invalid) issues.push('分录方向或整数分值无效');
      else {
        const ccys = [...new Set(lines.map(l => l.currency || '?'))];
        const basis = !v.historical_import && ccys.length === 1 ? 'amount_cents' : 'usd_cents';
        if (lineTotal(lines, 'D', basis) !== lineTotal(lines, 'C', basis)) issues.push(!v.historical_import && ccys.length === 1 ? `${ccys[0]} 原币借贷不平` : 'USD 借贷不平');
        if (!v.historical_import && ccys.length === 1 && lineTotal(lines, 'D', 'usd_cents') !== lineTotal(lines, 'C', 'usd_cents')) issues.push('USD 借贷不平');
      }
      if (issues.length) unbalanced.push({ no: v.no || v.id, rule: v.rule_code, issues, flow_ids: v.source_ids || [], source_refs: v.source_refs || [] });
    });

    // 按来源及保存的规则重跑同一生成器。配对残差、多行拆分均由生成器决定。
    const srcMismatch = [], sourceChecks = [];
    const verifyBusiness = vouchers.some(v=>v.biz_event_id)?global.JEBusinessLedger?.verifier(state,master):null;
    let expectedDrC = 0, expectedCrC = 0;
    vouchers.forEach(v => {
      const resolved = links.get(v), sources = resolved.flows;
      const candidates = rules.filter(r => r.code === v.rule_code);
      const rule = v.rule_snapshot || (candidates.length === 1 ? candidates[0] : null);
      const check = { no: v.no || v.id, flow_ids: sources.filter(f => f.id != null).map(f => f.id),
        source_refs: sources.flatMap(f => E.sourceRefs(f)), executed: false, pass: null };
      if(v.historical_import&&!resolved.issues.length) {
        sourceChecks.push({...check,source_refs:v.source_refs||[],historical:true,basis:'定稿原件；不适用规则重放'}); return;
      }
      let problem = null;
      if (resolved.issues.length) problem = resolved.issues.map(i => i.msg).join('；');
      else if (!rule&&!v.biz_event_id) problem = '缺少唯一规则或规则快照，无法复算来源分录';
      else {
        try {
          const monthly=v.custody_monthly, previous=monthly?.supplement&&byVoucher.get(String(monthly.supplement.prior_voucher_id));
          const checkCustody=()=>monthly.supplement?
            E.q3CustodySupplement(sources,links.get(previous)?.flows||[],previous,master,monthly):
            E.monthlyCustody(sources,master,monthly);
          const gen = v.fx_source_verified?{vouchers:[E.verifiedFxSource(sources,master,v.fx_source_verified)],errors:[],skipped:[]}:v.fx_fee_verified?{vouchers:[E.verifiedFxFee(sources,master,v.fx_fee_verified)],errors:[],skipped:[]}:monthly?{vouchers:[checkCustody()],errors:[],skipped:[]}:v.biz_event_id?{vouchers:[{lines:verifyBusiness(v)}],errors:[],skipped:[]}:E.generateVouchers(sources.map(flow => ({ flow: v.manual_pair_snapshot
            ? { ...flow, include: true, voucher_id: null, manual_pair: v.manual_pair_snapshot } : flow, rule })), idx, master);
          if (gen.errors.length || gen.vouchers.length !== 1 || gen.skipped.length) problem = '按当前主数据、来源和规则无法重建一张凭证（需重新生成）' +
            (gen.errors.length ? '：' + gen.errors.map(e => e.msg).join('；') : '');
          else {
            const expected = gen.vouchers[0].lines.map(l => v.reversal_of == null ? l : Object.assign({}, l, { dr_cr: l.dr_cr === 'D' ? 'C' : 'D' }));
            const actual = v.lines || [];
            const fields=['dr_cr','code','currency','amount_cents','usd_cents','project'];
            if(!v.summary_version)fields.push('desc');
            const same = expected.length === actual.length && expected.every((l, i) =>
              fields.every(field => (l[field] == null ? '' : l[field]) === (actual[i][field] == null ? '' : actual[i][field])));
            const ccys = [...new Set(expected.map(l => l.currency))];
            check.basis = ccys.length === 1 ? ccys[0] : 'USD';
            check.executed = true; check.pass = same;
            check.expectedDebitCents = lineTotal(expected, 'D', ccys.length === 1 ? 'amount_cents' : 'usd_cents');
            check.actualDebitCents = lineTotal(actual, 'D', ccys.length === 1 ? 'amount_cents' : 'usd_cents');
            expectedDrC += lineTotal(expected, 'D', 'usd_cents');
            expectedCrC += lineTotal(expected, 'C', 'usd_cents');
            if (!same) problem = '来源按规则生成的分录与当前凭证不一致（需重新生成）';
          }
        } catch (e) { problem = `来源规则复算失败: ${e.message}`; }
      }
      if (problem) srcMismatch.push(Object.assign({}, check, { msg: problem }));
      sourceChecks.push(check);
    });
    const drC = vouchers.reduce((s, v) => s + lineTotal(v.lines || [], 'D', 'usd_cents'), 0);
    const crC = vouchers.reduce((s, v) => s + lineTotal(v.lines || [], 'C', 'usd_cents'), 0);
    const comparedCount = sourceChecks.filter(c => c.executed).length;
    const allCompared = vouchers.length > 0 && comparedCount === vouchers.length;
    const totals = {
      generatedFlowUsd: allCompared ? expectedDrC / 100 : null,
      expectedVoucherDrUsd: allCompared ? expectedDrC / 100 : null,
      expectedVoucherCrUsd: allCompared ? expectedCrC / 100 : null,
      voucherDrUsd: drC / 100, voucherCrUsd: crC / 100,
      drCrDiff: (drC - crC) / 100,
      flowVsVoucherDiff: allCompared ? (expectedDrC - drC) / 100 : null,
      executed: allCompared, pass: allCompared ? srcMismatch.length === 0 : null,
      comparedCount, unverifiedCount: vouchers.length - comparedCount, srcMismatch, sourceChecks,
      note: '来源按保存的规则逐张重算：配对的两笔流水及差额按实际分录计，多行规则按全部借贷行计；单币种核原币，跨币种核 USD。',
    };

    const reconciliation = E.reconcile(flows, cps, master);
    const { periods, incomplete } = monthlyPeriods(flows, cps);
    const reconcileBreaks = reconciliation.breaks.map(b => Object.assign({}, b, { ccy: b.currency }));
    return {
      counts, linkIssues, unbalanced, periods, incomplete, reconcileBreaks, totals, mappingIssues,
      mappingWarnings: idx.mappingWarnings || [],
      reconciliation, reconciliationIssues: reconciliation.issues,
      generatedAt: new Date().toISOString(),
    };
  }

  global.JEValidate = { buildValidation };
  if (typeof module !== 'undefined' && module.exports) module.exports = global.JEValidate;
})(typeof window !== 'undefined' ? window : globalThis);


/* 会计工作流程：人工选择和自动分类分开保存，页面与回归测试共用。 */
(function (global) {
  'use strict';
  const E = global.JEEngine;
  const clone = value => JSON.parse(JSON.stringify(value));

  function classify(flows, rules, master, options) {
    const opts = options || {};
    const mi = E.buildMasterIndex(master);
    const stats = { bookable: 0, excluded: 0, pending: 0 };
    const result = flows.map(original => {
      const f = clone(original);
      if (f.voucher_id) return f;
      if(f.interest_transfer_reconciled){ f.status='excluded'; f.include=false; f.note='IBKR 子账户利息分配：双边已核对，同一现金科目，不制凭证'; stats.excluded++; return f; }
      if (opts.resetOverrides) {
        delete f.rule_override;
        delete f.include_override;
      } else if (!f.classified_at && /人工|批量/.test(f.note || '')) {
        if (typeof f.include === 'boolean') f.include_override = f.include;
        if (/指定规则/.test(f.note || '')) f.rule_override = f.rule_code || '';
      }
      Object.assign(f, E.projectAmounts ? E.projectAmounts(f, master) : f);
      const auto = E.classifyFlow(f, mi, master, rules);
      f.auto_rule_code = auto.rule ? auto.rule.code : null;
      let rule = auto.rule, error = auto.error;
      if (Object.prototype.hasOwnProperty.call(f, 'rule_override')) {
        rule = f.rule_override ? rules.find(r => r.code === f.rule_override && r.enabled !== false) : null;
        error = f.rule_override && !rule ? '人工指定的规则已停用或删除，请重新选择。' : null;
      }
      f.classified_at = new Date().toISOString();
      f.rule_code = rule ? rule.code : null;
      f.note = '';
      if (error) {
        f.status = 'error'; f.include = false; f.note = error; stats.pending++;
      } else if (!rule) {
        f.status = 'unmatched'; f.include = false;
        f.note = f.rule_override === '' ? '人工选择不生成' : '业务类型未匹配规则，请选择规则或补充业务类型。';
        stats.pending++;
      } else if (rule.action === 'exclude') {
        f.status = 'excluded'; f.include = false;
        f.note = rule.exclude_reason || '按规则另行处理'; stats.excluded++;
      } else if (rule.code!=='FX_TRANSFER' && (f.amount_usd == null || !Number.isFinite(Number(f.amount_usd)))) {
        f.status = 'error'; f.include = false; f.note = '美元金额无法确定，请补充汇率或美元金额。'; stats.pending++;
      } else {
        f.include = typeof f.include_override === 'boolean' ? f.include_override : true;
        f.status = f.include ? 'bookable' : 'excluded';
        if (!f.include) { f.note = '人工选择不生成'; stats.excluded++; }
        else { f.note = f.rule_override ? '人工指定规则' : ''; stats.bookable++; }
      }
      return f;
    });
    return { flows: result, stats };
  }

  function sourceFlows(voucher, flows) {
    if (Array.isArray(voucher.source_ids) && voucher.source_ids.length) {
      const ids = new Set(voucher.source_ids.map(String));
      return flows.filter(f => ids.has(String(f.id)));
    }
    const rows = voucher.source_rows || [];
    const matches = rows.map(row => flows.filter(f => String(f.row) === String(row)));
    if (matches.some(a => a.length !== 1)) return [];
    return matches.map(a => a[0]);
  }

  function pairKeys(flows, rules, master) {
    const mi = E.buildMasterIndex(master);
    const classified = flows.filter(f => !f.voucher_id && (f.manual_pair || f.include === true && f.rule_code))
      .map(flow => ({ flow, rule: rules.find(r => r.code === flow.rule_code && r.enabled !== false) }))
      .filter(x => x.flow.manual_pair || (x.rule && x.rule.action !== 'exclude' && x.rule.pairing && x.rule.pairing.mode !== 'none'));
    const generated = E.generateVouchers(classified, mi, master);
    flows.forEach(f => { f.pair_key = ''; f.pairing_unmatched = false; delete f.pairing_note; });
    generated.vouchers.filter(v => v.paired && (v.pairing_method !== 'manual' || voucherBalance(v).balanced)).forEach((v, i) => {
      sourceFlows(v, flows).forEach(f => { f.pair_key = v.pairing_method === 'manual' ? v.manual_pair_snapshot.key : 'PAIR-' + String(i + 1).padStart(3, '0'); });
    });
    const problems = new Map(generated.errors.flatMap(e => (e.flow_ids || []).map(id => [String(id), e.msg])));
    classified.forEach(({ flow }) => {
      flow.pairing_unmatched = !flow.pair_key;
      if (flow.manual_pair && flow.pairing_unmatched) flow.pairing_note = problems.get(String(flow.id)) || '手动配对的试算未平衡';
    });
    return generated;
  }

  function setIncluded(flows, ids, included, rules) {
    const selected = new Set(ids.map(String));
    let changed = 0, skipped = 0;
    flows.forEach(f => {
      if (!selected.has(String(f.id)) || f.voucher_id) return;
      const rule = rules.find(r => r.code === f.rule_code && r.enabled !== false && r.action !== 'exclude');
      if (included && !rule) { skipped++; return; }
      f.include_override = !!included;
      f.include = !!included;
      f.status = included ? 'bookable' : 'excluded';
      f.note = included ? '' : '人工选择不生成';
      changed++;
    });
    return { changed, skipped };
  }

  function voucherBalance(v) {
    const lines = v.lines || [];
    const dr = lines.filter(l => l.dr_cr === 'D').reduce((s, l) => s + l.usd_cents, 0);
    const cr = lines.filter(l => l.dr_cr === 'C').reduce((s, l) => s + l.usd_cents, 0);
    const currencies = [...new Set(lines.map(l => l.currency))];
    let originalDiff = 0;
    if (currencies.length === 1 && !v.historical_import) {
      originalDiff = lines.reduce((s, l) => s + (l.dr_cr === 'D' ? 1 : -1) * l.amount_cents, 0);
    }
    let balanced=!!lines.length&&dr===cr&&(originalDiff===0||!!v.historical_import);
    if(balanced&&dr===0&&!v.historical_import){
      const native=new Map();
      balanced=lines.every(l=>{
        if(!['D','C'].includes(l.dr_cr)||!/^[A-Z]{3}$/.test(l.currency)||l.currency==='USD'||
          !Number.isSafeInteger(l.amount_cents)||l.amount_cents<=0||l.usd_cents!==0)return false;
        native.set(l.currency,(native.get(l.currency)||0n)+(l.dr_cr==='D'?1n:-1n)*BigInt(l.amount_cents));
        return true;
      })&&[...native.values()].every(n=>n===0n);
    }
    return { dr, cr, diff: dr - cr, originalDiff, balanced };
  }

  global.JEWorkflow = { classify, sourceFlows, pairKeys, setIncluded, voucherBalance };
  if (typeof module !== 'undefined' && module.exports) module.exports = global.JEWorkflow;
})(typeof window !== 'undefined' ? window : globalThis);


/* Quality checks operate on caller-owned candidates only. All dependencies are late-bound.
 * Business rule match_expr means "an issue exists"; mandatory JE checks cannot be disabled.
 * run never saves storage. History keeps snapshots, not dangling live references.
 */
(function (global) {
  'use strict';
  const VERSION = '1.12.0-quality-2';
  const REPORT_FORMAT = 3;
  const same = (a, b) => a != null && b != null && String(a) === String(b);
  const text = v => v == null ? '' : String(v).trim();
  const present = v => v != null && !(typeof v === 'string' && !v.trim());
  const finite = v => present(v) && Number.isFinite(Number(v));
  const severity = v => v === 'warn' ? 'warning' : v;
  const copy = v => v == null ? v : JSON.parse(JSON.stringify(v, (_k, x) => typeof x === 'number' && !Number.isFinite(x) ? String(x) : x));
  const builtin = [
    ['FX_NON_USD_ONE', '非 USD 有效汇率为 1', 'flow', 'error', true, '非 USD 有效汇率为 1，须核对来源折算口径。'],
    ['FX_VALID', '汇率缺失、无效或非正', 'flow', 'error', true, '补充有效正汇率；不得猜测汇率。'],
    ['FLOW_REQUIRED', '流水基本必填资料', 'flow', 'error', true, '主体、银行、日期、币种及原币金额须有效。'],
    ['CASH_MAPPING', '现金科目映射完整唯一', 'flow', 'error', true, '按主体、银行、币种核对 Cash 映射。'],
    ['JE_RECALC', 'JE 来源及金额复算', 'voucher', 'error', true, '按已保存规则及当前主数据复算 JE。'],
    ['GENERATION_STATUS', '未生成、未命中及配对失败', 'flow', 'warning', false, '核对尚未生成或生成失败的流水。'],
    ['BANK_BALANCE', '银行余额资料及差异', 'balance', 'error', false, '按明确账号分组核对余额，缺资料时未执行。'],
    ['BANK_GROUP_AMBIGUITY', '空账号余额分组歧义', 'balance', 'error', false, '同银行币种空账号存在同日同类多条余额，须确认分组。'],
    ['DUPLICATE_SUSPECT', '疑似重复流水', 'flow', 'warning', false, '疑似重复仅供核查，保留全部原记录。'],
  ];
  const systems = [
    ['SYS_JE_STRUCTURE', 'JE 整数分值与方向', 'voucher'],
    ['SYS_JE_BALANCE', '逐 JE 原币及 USD 平衡', 'voucher'],
    ['SYS_JE_REFERENCE', 'JE 来源引用完整一致', 'voucher'],
  ];
  const builtCodes = new Set(builtin.map(x => x[0]));
  const systemCodes = new Set(systems.map(x => x[0]));
  // Copies retain built-in behavior through a portable code suffix, including after Excel export/import.
  const builtinCode = code => builtCodes.has(code) ? code : builtin.map(x => x[0]).find(base => String(code).startsWith(base) && /^(?:_COPY(?:_\d+)?)+$/.test(String(code).slice(base.length))) || null;
  const deps = () => {
    const E = global.JEEngine, V = global.JEValidate, W = global.JEWorkflow;
    if (!E || !E.amountModel || !E.resolveVoucherSources || !V || !V.buildValidation || !W || !W.voucherBalance) throw new Error('质量检查依赖尚未载入（JEEngine / JEValidate / JEWorkflow）');
    return { E, V, W };
  };
  const conditions = Object.freeze({
    FX_NON_USD_ONE: 'AND(UPPER(TRIM({{currency}}))<>"USD",{{effective_fx}}=1)',
    FX_VALID: 'OR({{row_fx_invalid}},NOT({{effective_fx_valid}}))',
    FLOW_REQUIRED: 'OR(ISBLANK(TRIM({{entity}})),ISBLANK(TRIM({{bank}})),NOT({{date_valid}}),NOT({{currency_valid}}),NOT({{amount_valid}}))',
    CASH_MAPPING: 'OR({{mapping_conflict}},ISBLANK({{cash_code}}))',
    JE_RECALC: 'OR(NOT({{recalc_executed}}),NOT({{recalc_pass}}))',
    GENERATION_STATUS: 'OR({{generation_error}},{{pairing_unmatched}},IN({{status}},"unmatched","error"),AND({{include_in_je}},ISBLANK({{voucher_id}}),{{status}}<>"tiny"))',
    BANK_BALANCE: 'AND({{status}}<>"opening",{{status}}<>"ambiguous_group",OR(NOT({{executed}}),{{diff_cents}}<>0))',
    BANK_GROUP_AMBIGUITY: '{{group_ambiguous}}',
    DUPLICATE_SUSPECT: '{{duplicate_count}}>1',
  });
  const candidateNotes = Object.freeze({
    FX_NON_USD_ONE: '逐笔检查全部流水，包括已生成、排除和未勾选的流水。有效汇率来自金额模型，保留行内、月度或 USD 默认来源。',
    FX_VALID: '逐笔检查全部流水。行内 FX 已填写但无效或非正时，即使月度汇率可回退也报告；有效汇率必须唯一且为正。',
    FLOW_REQUIRED: '逐笔检查原始流水。日期严格核实真实日历，币种为大写三字母，金额须有值且可转为有限数；0 是有效金额。',
    CASH_MAPPING: '逐笔检查主体＋银行＋币种 Cash 映射，另含尚无流水引用的主数据冲突。无流水的候选没有金额、日期或业务函数上下文。',
    JE_RECALC: '每张 JE 依保存的 rule_snapshot（缺快照时取唯一现行规则）重跑共享生成器，比较全部分录。缺规则、来源或重建失败均为未执行，不能认定金额错账。',
    GENERATION_STATUS: '检查全部流水及本次凭证生成反馈。未配对标记来自凭证规则的配对结果；这里的条件决定是否报告。生成错误单独检查并保留来源；无关联流水时业务字段为空。',
    BANK_BALANCE: '候选含全部银行区间及坏日期记录，月度完整性另保留在执行覆盖中。缺期初、期末、金额或分组不清时未执行，差额为空；首个 opening 仅作锚点，不计为一次核对或未执行。默认分组歧义由专门规则报告。',
    BANK_GROUP_AMBIGUITY: '按主体＋银行＋账号＋币种整组检查。空账号同日同类余额重复时，该组全部区间暂停；问题保留整组流水、余额及冲突日期。',
    DUPLICATE_SUSPECT: '按原有主体、银行、账号、币种、日期、模型原币及 USD 金额、去首尾空格的摘要和业务类型分组。一组仅一条问题；单笔组也参加条件判断，阈值可放宽为 >0。',
  });
  const expressionTarget = target => 'quality_' + (target || 'flow');
  function checkKind(rule) {
    return text(rule && rule.check_kind) || builtinCode(rule && rule.code) || 'expression';
  }
  // These views never mutate caller records or historical snapshots. Only an explicit save/copy/export materializes them.
  function effectiveRule(rule) {
    const result = copy(rule), kind = checkKind(rule);
    result.check_kind = kind;
    if (!text(result.match_expr) && builtCodes.has(kind)) {
      result.match_expr = conditions[kind];
      result.expression_version = result.expression_version || 'preset-v1';
    } else result.expression_version = result.expression_version || 'legacy';
    return result;
  }
  function materializeRule(rule) { return effectiveRule(rule); }
  function conditionInfo(rule) {
    const kind = checkKind(rule), def = builtin.find(x => x[0] === kind);
    return { check_kind: kind, name: def ? def[1] : '按对象逐条表达式',
      description: candidateNotes[kind] || '按当前对象全部记录逐条判断；没有适用对象时为未执行。余额缺资料仍可报告，但保持未执行及空差额。' };
  }
  function defaults() {
    return builtin.map(([code, name, target, level, block, message]) => ({ code, name, target, check_kind: code, match_expr: conditions[code], expression_version: 'preset-v1', severity: level, enabled: true, block_generation: block, message, system: false, version: 1 }));
  }
  function expressionErrors(src, target, version) {
    if (version != null && !['legacy', 'preset-v1'].includes(version)) return ['不支持的表达式版本：' + version];
    const C = global.JERuleCatalog, internalTarget = expressionTarget(target);
    if (C && C.validateExpression) {
      const result = C.validateExpression(src, { target: internalTarget, legacy: version !== 'preset-v1' });
      const errors = Array.isArray(result) ? result : (result && result.errors || []);
      return errors.map(x => typeof x === 'string' ? x : x.message || x.msg || String(x));
    }
    if (!global.JEFormula) return ['公式引擎尚未载入'];
    try { global.JEFormula.compile(src, { target: internalTarget, expression_version: version }); return []; } catch (e) { return [e.message]; }
  }
  function validateRule(rule, existing) {
    if (!rule || typeof rule !== 'object' || Array.isArray(rule)) return ['质量规则必须为对象'];
    const errors = [], code = text(rule.code);
    if (!code) errors.push('代码不能为空');
    if (!text(rule.name)) errors.push('名称不能为空');
    if (systemCodes.has(code) || rule.system === true) errors.push('系统检查不能导入或覆盖为业务规则');
    if (!['flow', 'voucher', 'line', 'balance'].includes(rule.target)) errors.push('检查对象须为 flow / voucher / line / balance');
    if (!['error', 'warning', 'info'].includes(severity(rule.severity))) errors.push('严重级别须为 error / warning / info');
    if (typeof rule.enabled !== 'boolean') errors.push('启用须为布尔值');
    if (typeof rule.block_generation !== 'boolean') errors.push('阻止生成须为布尔值');
    if (rule.version != null && (!Number.isSafeInteger(rule.version) || rule.version < 1)) errors.push('规则版本须为正整数');
    if ((existing || []).some(r => r !== rule && !same(r.id, rule.id) && text(r.code).toLowerCase() === code.toLowerCase())) errors.push('规则代码重复：' + code);
    const kind = checkKind(rule), effective = effectiveRule(rule);
    if (!builtCodes.has(kind) && kind !== 'expression') errors.push('未知检查口径：' + kind);
    if (builtCodes.has(kind)) {
      const original = builtin.find(x => x[0] === kind);
      if (rule.target !== original[2]) errors.push('内置检查对象须为 ' + original[2]);
    } else if (!text(rule.match_expr)) errors.push('自定义质量规则的触发条件不能为空');
    if (rule.expression_version != null && !['legacy', 'preset-v1'].includes(rule.expression_version)) errors.push('不支持的表达式版本：' + rule.expression_version);
    if (text(effective.match_expr)) errors.push(...expressionErrors(effective.match_expr, rule.target, effective.expression_version));
    return [...new Set(errors)];
  }
  const owned = (dump, table, id) => (dump.stores[table] || []).filter(r => same(r.book_id, id));
  function book(dump, id) {
    if (!dump || !dump.stores) throw new Error('缺少候选账套 stores');
    const found = (dump.stores.books || []).find(b => same(b.id, id));
    if (!found) throw new Error('请选择有效主体账套');
    return found;
  }
  function tables(dump) {
    for (const name of ['quality_rules', 'quality_runs', 'quality_issues']) {
      if (dump.stores[name] == null) dump.stores[name] = [];
      if (!Array.isArray(dump.stores[name])) throw new Error(name + ' 须为数组');
    }
  }
  function allocator(dump) {
    const used = new Set(Object.values(dump.stores).filter(Array.isArray).flat().map(r => String(r.id)));
    let next = 1;
    Object.values(dump.stores).filter(Array.isArray).flat().forEach(r => { if (Number.isSafeInteger(r.id)) next = Math.max(next, r.id + 1); });
    return () => {
      while (used.has(String(next))) next++;
      if (!Number.isSafeInteger(next)) throw new Error('质量记录 ID 超出安全范围');
      used.add(String(next)); return next++;
    };
  }
  function ensure(dump, bookId) {
    const b = book(dump, bookId); tables(dump);
    if (b.quality_initialized === true) return dump;
    const next = allocator(dump), codes = new Set(owned(dump, 'quality_rules', bookId).map(r => r.code));
    defaults().forEach(r => { if (!codes.has(r.code)) dump.stores.quality_rules.push({ ...r, id: next(), book_id: b.id }); });
    b.quality_initialized = true;
    return dump;
  }
  // Exclude only operational metadata, never business date/period/rules or amount baselines.
  const transient = k => /^(?:_trace|_?(?:rev|revision|local_rev|at|timestamp)|(?:created|updated|modified|generated|classified|checked|cleared|imported|saved|ran|started|finished)_at|quality_initialized)$/.test(k);
  function canonical(value) {
    if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
    if (value && typeof value === 'object') return '{' + Object.keys(value).filter(k => !transient(k) && value[k] !== undefined).sort().map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
    if (typeof value === 'number' && !Number.isFinite(value)) return JSON.stringify(String(value));
    return JSON.stringify(value == null ? null : value);
  }
  // Synchronous SHA-256 allows identical browser/Node fingerprints without load-order dependencies.
  function sha256(value) {
    const bytes = unescape(encodeURIComponent(value)), words = [], bitLength = bytes.length * 8;
    for (let i = 0; i < bytes.length; i++) words[i >> 2] = (words[i >> 2] || 0) | bytes.charCodeAt(i) << (24 - (i % 4) * 8);
    words[bytes.length >> 2] = (words[bytes.length >> 2] || 0) | 0x80 << (24 - (bytes.length % 4) * 8);
    words[(((bytes.length + 8) >> 6) + 1) * 16 - 1] = bitLength;
    const K = [0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2];
    const H = [0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19], rotr = (x, n) => x >>> n | x << (32 - n);
    for (let i = 0; i < words.length; i += 16) {
      const w = new Array(64);
      for (let j = 0; j < 64; j++) {
        if (j < 16) w[j] = words[i + j] | 0;
        else { const a = w[j - 15], b = w[j - 2]; w[j] = ((rotr(a,7) ^ rotr(a,18) ^ a >>> 3) + w[j-16] + (rotr(b,17) ^ rotr(b,19) ^ b >>> 10) + w[j-7]) | 0; }
      }
      let [a,b,c,d,e,f,g,h] = H;
      for (let j = 0; j < 64; j++) {
        const t1 = (h + (rotr(e,6) ^ rotr(e,11) ^ rotr(e,25)) + (e & f ^ ~e & g) + K[j] + w[j]) | 0;
        const t2 = ((rotr(a,2) ^ rotr(a,13) ^ rotr(a,22)) + (a & b ^ a & c ^ b & c)) | 0;
        h=g; g=f; f=e; e=(d+t1)|0; d=c; c=b; b=a; a=(t1+t2)|0;
      }
      [a,b,c,d,e,f,g,h].forEach((n,j) => { H[j] = (H[j]+n)|0; });
    }
    return H.map(n => (n >>> 0).toString(16).padStart(8, '0')).join('');
  }
  function project(dump, id) {
    book(dump, id);
    const O = global.JEBookOps;
    if (!O || !O.projection || !O.master) throw new Error('主体投影组件尚未载入');
    const state = O.projection(dump, id, { noSourceBytes: true, readOnlyMeta: true });
    const begin=global.JEPeriods?.operatingScope(book(dump,id))?.start;
    if(begin)for(const name of ['flows','checkpoints','vouchers'])
      state[name]=state[name].filter(r=>!r.historical_cash&&!r.historical_import&&(!global.JEEngine.validDate(r.date)||r.date>=begin));
    return { state, master: O.master(state), rules: owned(dump, 'quality_rules', id) };
  }
  function fingerprint(dump, id) {
    const b = book(dump, id), state = {};
    for (const name of ['flows', 'checkpoints', 'rules', 'coa', 'bank_accounts', 'fx', 'investments', 'vouchers']) state[name] = owned(dump, name, id);
    const business=(dump.stores.meta||[]).filter(r=>r.key==='biz.event'&&r.book_id===id);
    if(business.length)state.business=business;
    // IDs are real source hashes; bytes are not rehashed or copied into the quality database.
    const sourceIds = new Set();
    const collectSources = value => {
      if (!value || typeof value !== 'object') return;
      if (value.source_id) sourceIds.add(String(value.source_id));
      Object.values(value).forEach(collectSources);
    };
    collectSources(state);
    const sources = (dump.stores.sources || []).filter(s => sourceIds.has(String(s.id))).map(s => ({ id: s.id, sha256: s.sha256 || null, size: s.size == null ? null : s.size }));
    return sha256(canonical({ checker_version: VERSION, book: { id: b.id, name: b.name }, state, sources, quality_rules: owned(dump, 'quality_rules', id) }));
  }
  function refsFor(record, isVoucher) {
    if (!record) return [];
    const refs = Array.isArray(record.source_refs) && record.source_refs.length ? record.source_refs : (isVoucher ? [] : [record]);
    return refs.map(r => {
      const source = r.source_id || record.source_id || null, sha = r.sha256 || r.source_sha256 || (/^[a-f0-9]{64}$/i.test(String(source)) ? source : null);
      return { source_id: source, sha256: sha,
        file_name: r.file_name || record.file_name || record.source_file || null,
        sheet_name: r.sheet_name || r.source_sheet || record.sheet_name || record.source_sheet || null,
        source_row: r.source_row == null ? (record.source_row == null ? null : record.source_row) : r.source_row,
        source_cells: copy(r.source_cells || record.source_cells || null) };
    });
  }
  function mergeRefs(records) {
    const unique = new Map(); records.flat().forEach(r => unique.set(canonical(r), r)); return [...unique.values()];
  }
  function ambiguity(state, E) {
    const groups = new Map(), ambiguous = new Map();
    (state.checkpoints || []).forEach(cp => {
      if (present(cp.acct) || !E.validDate(cp.date)) return;
      const key = E.accountKey(cp), slot = cp.date + '|' + E.checkpointKind(cp);
      if (!groups.has(key)) groups.set(key, new Map());
      const group = groups.get(key); if (!group.has(slot)) group.set(slot, []); group.get(slot).push(cp);
    });
    groups.forEach((slots, key) => {
      const collisions = [...slots.values()].filter(rows => rows.length > 1);
      if (collisions.length) ambiguous.set(key, { key, collisions, checkpoints: (state.checkpoints || []).filter(c => E.accountKey(c) === key), flows: (state.flows || []).filter(f => E.accountKey(f) === key) });
    });
    return ambiguous;
  }
  function bankReconciliation(state, master) {
    const E = global.JEEngine;
    if (!E || !E.reconcile || !E.amountModel) throw new Error('银行核对引擎尚未载入');
    const raw = E.reconcile(state.flows || [], state.checkpoints || [], master || {}), groups = ambiguity(state, E);
    const unexecuted = interval => groups.has(interval.fullkey) ? { ...interval, executed: false, pass: null, diff: null, diffCents: null, expected: null, expectedCents: null, status: 'ambiguous_group' } : interval;
    const checks = raw.checks.map(unexecuted), intervals = raw.intervals.map(unexecuted);
    const issues = raw.issues.filter(i => !groups.has(i.fullkey));
    groups.forEach(g => issues.push({ fullkey: g.key, entity: g.checkpoints[0].entity, bank: g.checkpoints[0].bank, acct: '', currency: g.checkpoints[0].currency, status: 'ambiguous_group', executed: false, pass: null, diff: null, diffCents: null, flow_ids: g.flows.map(f => f.id), source_refs: mergeRefs([g.checkpoints.flatMap(cp => refsFor(cp)), g.flows.flatMap(f => refsFor(f))]), message: '空账号同日多余额，须确认分组；该组区间未执行' }));
    const breaks = raw.breaks.filter(i => !groups.has(i.fullkey));
    return { ...raw, checks, intervals, issues, breaks, ambiguityCount: groups.size, executedCount: checks.filter(i => i.executed).length, passedCount: checks.filter(i => i.executed && i.pass).length, complete: checks.some(i => i.executed) && !issues.length && !breaks.length };
  }
  function summaryOf(issues, checks, status) {
    const result = { status, issues: issues.length, error: 0, warning: 0, info: 0, blocking: 0,
      checks: checks.length, executed: checks.filter(c => c.enabled !== false && c.executed).length,
      unexecuted: checks.filter(c => c.enabled !== false && (!c.executed || c.unexecuted_count > 0)).length,
      unexecuted_items: checks.reduce((n,c) => n + (c.enabled !== false ? c.unexecuted_count || 0 : 0), 0),
      failed_checks: checks.filter(c => c.pass === false).length, pass: null };
    issues.forEach(i => { const s = severity(i.severity); if (s in result) result[s]++; if (i.block_generation) result.blocking++; });
    result.pass = status === 'failed' ? false : result.error || result.failed_checks ? false : result.executed && !result.unexecuted ? true : null;
    return result;
  }
  function rulePrompt(rule) {
    return text(rule.message) ? String(rule.message) : String(rule.name || rule.code || '');
  }
  function issueMessage(issue) {
    // A saved effective rule certifies this was a rule hit. Project legacy
    // issues from that same snapshot and keep their original records intact.
    const applied = issue.snapshot?.effective_rule;
    if (!issue.system && applied) return rulePrompt(applied) || String(issue.message || '');
    // v1.15.1 stored the original system/failure detail separately.
    return String(issue.detail_message || issue.message || '');
  }
  function evaluate(state, master, rules, options) {
    const { E, V, W } = deps(), opts = options || {}, flows = state.flows || [], vouchers = state.vouchers || [], cps = state.checkpoints || [];
    const idx = E.buildMasterIndex(master || {});
    let validations, validationFailure = null;
    try { validations = opts.validation || V.buildValidation(state, master || {}); }
    catch (e) { validationFailure = e.message; validations = { totals: { sourceChecks: [], srcMismatch: [] }, periods: [] }; }
    const issues = [], checks = [], blocked = new Set(), byFlow = new Map(flows.map(f => [String(f.id), f]));
    const sourceIndex = E.voucherSourceIndex(flows), links = new Map(), referenced = new Map();
    const sourcesFor = voucher => {
      if (!links.has(voucher)) links.set(voucher,voucher.biz_event_id&&!voucher.source_ids?.length?{flows:[],issues:[]}:E.resolveVoucherSources(voucher,flows,sourceIndex));
      return links.get(voucher);
    };
    for (const voucher of vouchers) {
      if (voucher.id == null) continue;
      const key = String(voucher.id);
      if (!referenced.has(key)) referenced.set(key,new Set());
      for (const f of sourcesFor(voucher).flows) referenced.get(key).add(String(f.id));
    }
    const ambiguous = ambiguity(state, E), amountModels = new Map(flows.map(f => [f, E.amountModel(f, master || {})]));
    const reconciliation = opts.reconciliation || bankReconciliation(state, master);
    const intervals = [...reconciliation.intervals, ...reconciliation.issues.filter(i => i.status === 'invalid_date')];
    let failure = !!validationFailure;
    const addCheck = (rule, system) => {
      const c = { code: rule.code, name: rule.name, target: rule.target, quality_rule_id: system ? null : rule.id == null ? null : rule.id, system: !!system,
        enabled: rule.enabled !== false, executed: false, pass: null, checked_count: 0, unexecuted_count: 0, issue_count: 0, executed_issue_count: 0 };
      checks.push(c); return c;
    };
    function addIssue(rule, check, message, data) {
      data = data || {}; const f = data.flow, v = data.voucher;
      const flowIds = [...new Set([...(f && f.id != null ? [f.id] : []), ...(data.flow_ids || [])])];
      const suppliedRefs = (data.source_refs || []).flatMap(r => {
        const original = r.flow_id != null ? byFlow.get(String(r.flow_id)) : r.checkpoint_id != null ? cps.find(cp => same(cp.id,r.checkpoint_id)) : null;
        return refsFor(original || r);
      });
      const item = { code: rule.code, quality_rule_id: check.quality_rule_id, system: check.system, severity: severity(rule.severity || 'error'),
        block_generation: check.system || rule.block_generation === true, message,
        status: 'open', reference_state: 'active', executed: data.executed !== false, pass: data.executed === false ? null : false,
        flow_id: f && f.id != null ? f.id : (flowIds[0] == null ? null : flowIds[0]), voucher_id: v && v.id != null ? v.id : null,
        flow_ids: flowIds, period: data.period || f && text(f.date).slice(0, 7) || v && (v.period || text(v.date).slice(0, 7)) || null,
        source_refs: mergeRefs([refsFor(f), refsFor(v, true), suppliedRefs, ...flowIds.map(id => refsFor(byFlow.get(String(id))))]),
        snapshot: { ...(f ? { flow: copy(f) } : {}), ...(v ? { voucher: copy(v) } : {}), rule: copy(rule), ...(data.snapshot ? copy(data.snapshot) : {}) } };
      if (data.line_index != null) item.line_index = data.line_index;
      const proof = data.snapshot || {}, interval = proof.interval;
      // Distinct candidates may display the same configured prompt, but
      // should keep their own issues and source evidence.
      const candidate = { kind: proof.quality_values?.candidate_kind, generation: proof.generation_error,
        mapping: proof.mapping_conflict?.key, group: proof.fullkey,
        interval: interval && [interval.fullkey, interval.checkpoint_id, interval.start_date, interval.end_date, interval.status] };
      item.fingerprint = sha256(canonical({ code: item.code, quality_rule_id: item.quality_rule_id, flow_id: item.flow_id, voucher_id: item.voucher_id, flow_ids: flowIds, line_index: item.line_index, message, source_refs: item.source_refs, candidate }));
      if (issues.some(i => i.fingerprint === item.fingerprint)) return;
      issues.push(item); check.issue_count++; if (item.executed) check.executed_issue_count++;
      if (item.block_generation) flowIds.forEach(id => blocked.add(id));
    }
    function test(check, count, unexecuted) { check.checked_count += count == null ? 1 : count; check.unexecuted_count += unexecuted || 0; }
    function finish(check) {
      check.executed = check.enabled && check.checked_count > 0;
      check.pass = check.executed_issue_count && check.executed ? false : check.executed && !check.unexecuted_count ? true : null;
      if (!check.executed) check.reason = check.enabled ? '缺少可执行数据或所需资料' : '规则已停用';
    }
    systems.forEach(([code, name, target]) => {
      const rule = { code, name, target, severity: 'error', enabled: true, block_generation: true }, c = addCheck(rule, true);
      vouchers.forEach(v => {
        test(c); const resolved = sourcesFor(v), data = { voucher: v, flow_ids: resolved.flows.map(f => f.id) };
        if (code === 'SYS_JE_STRUCTURE') {
          const lines = v.lines;
          if (!Array.isArray(lines) || !lines.length) addIssue(rule, c, 'JE 缺少分录行', data);
          else lines.forEach((l, n) => {
            if (!l || !['D', 'C'].includes(l.dr_cr) || !Number.isSafeInteger(l.amount_cents) || !Number.isSafeInteger(l.usd_cents) || l.amount_cents < 0 || l.usd_cents < 0 || !text(l.code) || !global.JEAccountMapping.validCashCurrency(l.currency)) addIssue(rule, c, '第 ' + (n + 1) + ' 行方向、科目、币种或非负整数分值无效', { ...data, line_index: n });
          });
        } else if (code === 'SYS_JE_BALANCE') {
          const valid = Array.isArray(v.lines) && v.lines.length && v.lines.every(l => l && ['D', 'C'].includes(l.dr_cr) && Number.isSafeInteger(l.amount_cents) && Number.isSafeInteger(l.usd_cents) && l.amount_cents >= 0 && l.usd_cents >= 0);
          if (!valid) { c.checked_count--; c.unexecuted_count++; return; }
          const balance = W.voucherBalance(v);
          if (!balance.balanced) addIssue(rule, c, 'JE 借贷不平：USD 差额分值 ' + balance.diff + '；单币种原币差额分值 ' + balance.originalDiff, data);
        } else {
          const problems = resolved.issues.map(i => i.msg);
          resolved.flows.forEach(f => {
            if(v.entry_mode==='manual'&&!same(f.voucher_id,v.id))return;
            if (!same(f.voucher_id, v.id)) problems.push('流水指向凭证与 JE 来源列表不一致');
            if (f.include !== true) problems.push('已生成 JE 的来源未勾选生成');
          });
          if (v.entry_mode!=='manual'&&!v.historical_import&&!v.biz_event_id&&!v.rule_snapshot && !(state.rules || []).some(r => r.code === v.rule_code)) problems.push('缺少生成规则或规则快照');
          if (problems.length) addIssue(rule, c, [...new Set(problems)].join('；'), data);
        }
      });
      if (code === 'SYS_JE_REFERENCE') flows.filter(f => f.voucher_id != null && !referenced.get(String(f.voucher_id))?.has(String(f.id))).forEach(f => {
        test(c); addIssue(rule, c, '流水指向不存在或未反向引用的 JE', { flow: f });
      });
      finish(c);
    });
    // Candidate pools are independent of predicates. Loosening a condition can discover previously passing records.
    const flowCache = new Map(), voucherCache = new Map();
    function flowRecord(flow) {
      if (flowCache.has(flow)) return flowCache.get(flow);
      const model = amountModels.get(flow), key = idx.bankKey(flow.entity, flow.bank, flow.currency);
      const conflict = idx.mappingConflictIdx.get(key), mapping = idx.bankIdx.get(key);
      const values = { ...E.rowContext(flow, idx, master).fields, include_in_je: flow.include === true,
        row_fx_invalid: present(flow.fx) && (!finite(flow.fx) || Number(flow.fx) <= 0),
        effective_fx_valid: finite(model.effectiveFx) && Number(model.effectiveFx) > 0,
        date_valid: E.validDate(flow.date), currency_valid: global.JEAccountMapping.validCashCurrency(flow.currency), amount_valid: finite(flow.amount),
        mapping_conflict: !!conflict, cash_code: mapping && mapping.cash_code || '', candidate_kind: 'flow',
        status: flow.status || '', pairing_unmatched: !!flow.pairing_unmatched,
        voucher_id: flow.voucher_id == null ? null : String(flow.voucher_id), rule_code: flow.rule_code || '',
        generation_error: false, generation_message: '', duplicate_count: 1 };
      const rec = { flow, values, snapshot: { amount_model: copy(model), mapping_conflict: conflict ? copy(conflict) : null } };
      flowCache.set(flow, rec); return rec;
    }
    function voucherRecord(voucher, n) {
      if (voucherCache.has(voucher)) return voucherCache.get(voucher);
      const b = W.voucherBalance(voucher), resolved = sourcesFor(voucher);
      const sc = (validations.totals.sourceChecks || [])[n], mismatch = sc && (validations.totals.srcMismatch || []).find(m => same(m.no, sc.no));
      const rec = { voucher, flow_ids: resolved.flows.map(f => f.id),
        values: { ...voucher, date: E.isoToSerial(voucher.date), date_iso: voucher.date,
          line_count: (voucher.lines || []).length, source_count: (voucher.source_ids || []).length,
          debit_cents: b.dr, credit_cents: b.cr, diff_cents: b.diff, debit_usd: b.dr / 100, credit_usd: b.cr / 100, diff_usd: b.diff / 100,
          recalc_executed: !!(sc && sc.executed), recalc_pass: !!(sc && sc.pass === true),
          expected_debit_cents: sc && sc.expectedDebitCents != null ? sc.expectedDebitCents : null,
          actual_debit_cents: sc && sc.actualDebitCents != null ? sc.actualDebitCents : null,
          recalc_message: validationFailure || mismatch && mismatch.msg || '', candidate_kind: 'voucher' },
        snapshot: { comparison: copy(mismatch || sc || null) } };
      voucherCache.set(voucher, rec); return rec;
    }
    function balanceRecord(interval) {
      const values = { ...interval, acct_no: interval.acct, has_opening: !!interval.hasOpening, has_ending: !!interval.hasEnding,
        group_ambiguous: ambiguous.has(interval.fullkey), candidate_kind: 'interval' };
      for (const field of ['opening','receipts','payments','flow','expected','actual','diff']) {
        values[field + '_cents'] = interval[field + 'Cents'] == null ? null : interval[field + 'Cents'];
        values[field] = values[field + '_cents'] == null ? null : values[field + '_cents'] / 100;
      }
      return { flow_ids: interval.flow_ids, period: text(interval.end_date || interval.start_date).slice(0, 7),
        source_refs: interval.source_refs || [], snapshot: { interval: copy(interval) }, values, executed: interval.executed,
        checked: interval.executed ? 1 : 0, unexecuted: interval.executed ? 0 : 1 };
    }
    function candidates(kind, target) {
      if (kind === 'DUPLICATE_SUSPECT') {
        const groups = new Map();
        flows.filter(f=>!f.historical_cash).forEach(f => {
          const m = amountModels.get(f), key = canonical([f.entity, f.bank, f.acct, f.currency, f.date, m.amount_rounded, m.amount_usd, text(f.description), text(f.account_name)]);
          if (!groups.has(key)) groups.set(key, []); groups.get(key).push(f);
        });
        return [...groups.values()].map(group => ({ ...flowRecord(group[0]), flow_ids: group.map(f => f.id), checked: group.length,
          values: { ...flowRecord(group[0]).values, duplicate_count: group.length, candidate_kind: 'duplicate_group' },
          snapshot: { flows: copy(group) } }));
      }
      if (kind === 'BANK_GROUP_AMBIGUITY') {
        const groups = new Map();
        for (const [records, field] of [[flows,'groupFlows'],[cps,'checkpoints']]) for (const record of records) {
          const key = E.accountKey(record);
          if (!groups.has(key)) groups.set(key,{groupFlows:[],checkpoints:[]});
          groups.get(key)[field].push(record);
        }
        return [...groups].map(([key,{groupFlows,checkpoints}]) => {
          const g = ambiguous.get(key);
          const first = checkpoints[0] || groupFlows[0];
          return { flow_ids: groupFlows.map(f => f.id), period: text(first.date).slice(0,7), source_refs: checkpoints.flatMap(cp => refsFor(cp)),
            values: { entity: first.entity, bank: first.bank, acct_no: first.acct, currency: first.currency,
              group_ambiguous: !!g, collision_count: g ? g.collisions.length : 0, checkpoint_count: checkpoints.length, flow_count: groupFlows.length,
              executed: !g, pass: !g, status: g ? 'ambiguous_group' : 'clear', candidate_kind: 'bank_group' },
            executed: !g, unexecuted: g ? 1 : 0,
            snapshot: { fullkey: key, checkpoints: copy(checkpoints), collision_dates: g ? g.collisions.map(rows => rows[0].date) : [] } };
        });
      }
      if (kind === 'JE_RECALC' && validationFailure) return [{ values: { recalc_executed: false, recalc_pass: false, recalc_message: validationFailure },
        checked: 0, unexecuted: vouchers.length || 1, executed: false, snapshot: { error: validationFailure } }];
      if (target === 'voucher') return vouchers.map((v,n) => {
        if(kind==='JE_RECALC'&&(v.historical_import||v.entry_mode==='manual'))return null;
        const rec = voucherRecord(v,n);
        return kind !== 'JE_RECALC' ? rec : { ...rec, checked: rec.values.recalc_executed ? 1 : 0, unexecuted: rec.values.recalc_executed ? 0 : 1,
          executed: rec.values.recalc_executed };
      }).filter(Boolean);
      if (target === 'line') return vouchers.flatMap(voucher => (voucher.lines || []).map((line, line_index) => ({ voucher, line_index,
        flow_ids: sourcesFor(voucher).flows.map(f => f.id),
        values: { ...line, date: E.isoToSerial(voucher.date), date_iso: voucher.date, rule_code: voucher.rule_code, period: voucher.period,
          entity: voucher.entity, amount: line.amount_cents / 100, amount_usd: line.usd_cents / 100 } })));
      if (target === 'balance') return intervals.filter(i => i.status !== 'opening').map(balanceRecord);
      const fxRateCheck=kind==='FX_VALID'||kind==='FX_NON_USD_ONE';
      const records = flows.filter(f=>(kind!=='GENERATION_STATUS'||!f.historical_cash)&&
        !(fxRateCheck&&f.rule_code==='FX_TRANSFER'&&f.manual_pair?.kind==='fx_group')).map(flowRecord);
      if (kind === 'CASH_MAPPING') (idx.mappingConflicts || []).filter(conflict => !flows.some(f => idx.bankKey(f.entity,f.bank,f.currency) === conflict.key)).forEach(conflict => {
        const rows = (master.bank_accounts || []).filter(r => idx.bankKey(r.entity,r.bank,r.currency) === conflict.key), first = rows[0] || conflict.rows && conflict.rows[0] || {};
        records.push({ values: { entity: first.entity, bank: first.bank, currency: first.currency, mapping_conflict: true, cash_code: '', candidate_kind: 'mapping' },
          source_refs: rows.flatMap(r => refsFor(r)), snapshot: { mapping_conflict: copy(conflict) } });
      });
      if (kind === 'GENERATION_STATUS') (opts.generationErrors || []).forEach(error => {
        if (error.book_id != null && state.book_id != null && !same(error.book_id, state.book_id)) return;
        const ids = error.flow_ids || (error.flow_id != null ? [error.flow_id] : []), linked = ids.map(id => byFlow.get(String(id))).filter(Boolean);
        records.push({ flow: linked[0], flow_ids: linked.map(f => f.id), source_refs: error.source_refs || [], snapshot: { generation_error: copy(error) },
          values: { ...(linked[0] ? flowRecord(linked[0]).values : {}), generation_error: true, generation_message: error.msg || error.message || '未知原因', candidate_kind: 'generation_error' } });
      });
      return records;
    }
    (rules || []).forEach(rule => {
      const c = addCheck(rule, false); if (rule.enabled === false) return finish(c);
      const errors = validateRule(rule, rules || []);
      if (errors.length) { failure = true; test(c); addIssue({ ...rule, severity: 'error' }, c, '质量规则无效：' + errors.join('；')); finish(c); return; }
      try {
        const effective = effectiveRule(rule), kind = effective.check_kind, message = rulePrompt(effective);
        c.check_kind = kind; c.match_expr = effective.match_expr; c.expression_version = effective.expression_version;
        if (kind === 'BANK_BALANCE') {
          c.intervals = copy(intervals); c.periods = copy((validations.periods || []).map(p => ambiguous.has(p.fullkey) ? { ...p, executed: false, pass: null, diff: null, diffCents: null, expectedCents: null, status_code: 'ambiguous_group' } : p));
        }
        candidates(kind, rule.target).forEach(rec => {
          test(c, rec.checked == null ? 1 : rec.checked, rec.unexecuted || 0);
          const ctx = rec.flow ? E.rowContext(rec.flow, idx, master) : { fields: {}, fns: {} };
          ctx.fields = { ...ctx.fields, ...rec.values }; ctx.target = expressionTarget(rule.target); ctx.expression_version = effective.expression_version;
          global.JERuleCatalog.fields(ctx.target).forEach(field => {
            const value = ctx.fields[field.key] === undefined ? null : ctx.fields[field.key];
            ctx.fields[field.key.toLowerCase()] = value;
            (field.aliases || []).forEach(alias => { ctx.fields[alias.toLowerCase()] = value; });
          });
          const hit = global.JEFormula.evaluate(effective.match_expr, ctx);
          if (hit === true || hit === 1) addIssue(rule, c, message,
            { ...rec, snapshot: { ...rec.snapshot, quality_values: copy(ctx.fields), effective_rule: copy(effective) } });
        });
      } catch (e) {
        failure = true; test(c); addIssue({ ...rule, severity: 'error' }, c, '检查运行失败：' + e.message, { snapshot: { error: e.message } });
      }
      finish(c);
    });
    const status = failure ? 'failed' : 'completed';
    return { issues, checks, blockingFlowIds: [...blocked], summary: summaryOf(issues, checks, status), status, checker_version: VERSION, ...(validationFailure ? { error: '共享来源校验失败：' + validationFailure } : {}) };
  }
  function refIndex(dump, bookId) {
    const idSet = store => new Set(owned(dump, store, bookId).map(r => String(r.id)));
    return {
      flows: idSet('flows'), vouchers: idSet('vouchers'), quality_rules: idSet('quality_rules'),
      sources: new Set((dump.stores.sources || []).map(s => String(s.id))),
      gaps: new Set((dump.stores.meta || []).filter(m => m.key === 'source_gaps' && same(m.book_id, bookId)).flatMap(m => m.value && m.value.source_ids || []).map(String)),
    };
  }
  function hasMissingRefs(issue, idx) {
    if (issue.flow_id != null && !idx.flows.has(String(issue.flow_id))) return true;
    if (issue.voucher_id != null && !idx.vouchers.has(String(issue.voucher_id))) return true;
    if (issue.quality_rule_id != null && !idx.quality_rules.has(String(issue.quality_rule_id))) return true;
    if (issue.flow_ids && issue.flow_ids.some(id => !idx.flows.has(String(id)))) return true;
    if ((issue.source_refs || []).some(r => r.source_id && !idx.sources.has(String(r.source_id)) && !idx.gaps.has(String(r.source_id)))) return true;
    return false;
  }
  function historicalCopyWithIdx(issue, idx, stale) {
    const item = copy(issue); let missing = false;
    for (const field of ['flow_id', 'voucher_id', 'quality_rule_id']) {
      if (item[field] != null && !idx[field === 'flow_id' ? 'flows' : field === 'voucher_id' ? 'vouchers' : 'quality_rules'].has(String(item[field]))) {
        item.snapshot = item.snapshot || {}; item.snapshot[field] = item[field]; item[field] = null; missing = true;
      }
    }
    if (item.flow_ids) {
      const kept = item.flow_ids.filter(id => idx.flows.has(String(id)));
      if (kept.length !== item.flow_ids.length) missing = true;
      item.snapshot = item.snapshot || {}; item.snapshot.flow_ids = item.snapshot.flow_ids || item.flow_ids.slice(); item.flow_ids = kept;
    }
    if ((item.source_refs || []).some(r => r.source_id && !idx.sources.has(String(r.source_id)) && !idx.gaps.has(String(r.source_id)))) missing = true;
    if (stale || missing) { item.status = 'historical'; item.reference_state = 'historical'; }
    item.stale = !!stale || missing; return item;
  }
  function historicalCopy(issue, dump, bookId, stale) {
    return historicalCopyWithIdx(issue, refIndex(dump, bookId), stale);
  }
  function invalidate(dump, bookIds) {
    if (!dump || !dump.stores) throw new Error('缺少候选账套 stores');
    const ids = bookIds == null ? (dump.stores.books || []).map(b => b.id) : Array.isArray(bookIds) ? bookIds : [bookIds];
    const bookSet = new Set((dump.stores.books || []).map(b => String(b.id)));
    const runs = Array.isArray(dump.stores.quality_runs) ? dump.stores.quality_runs : [];
    const issues = Array.isArray(dump.stores.quality_issues) ? dump.stores.quality_issues : null;
    let runsChanged = false, issuesChanged = false;
    const staleRunsByBook = new Map(), idxByBook = new Map();
    for (const id of ids) {
      if (!bookSet.has(String(id))) continue;
      const fp = fingerprint(dump, id), idx = refIndex(dump, id), staleRuns = new Set();
      idxByBook.set(String(id), idx);
      staleRunsByBook.set(String(id), staleRuns);
      for (const r of runs) {
        if (!same(r.book_id, id)) continue;
        if (r.status === 'stale') { staleRuns.add(String(r.id)); continue; }
        const needsStale = r.fingerprint !== fp || r.checker_version !== VERSION ||
          (issues ? issues.some(i => same(i.book_id, id) && same(i.run_id, r.id) && hasMissingRefs(i, idx)) : false);
        if (needsStale) staleRuns.add(String(r.id));
      }
    }
    if (staleRunsByBook.size) {
      const nextRuns = runs.map(r => {
        const sr = staleRunsByBook.get(String(r.book_id));
        if (sr && sr.has(String(r.id)) && r.status !== 'stale') {
          runsChanged = true;
          return { ...copy(r), original_status: r.status, status: 'stale' };
        }
        return r;
      });
      if (runsChanged) dump.stores.quality_runs = nextRuns;
    }
    if (issues && staleRunsByBook.size) {
      const nextIssues = issues.map(i => {
        const sr = staleRunsByBook.get(String(i.book_id));
        if (!sr) return i;
        const idx = idxByBook.get(String(i.book_id)), isRunStale = sr.has(String(i.run_id)), missing = hasMissingRefs(i, idx);
        const targetStale = isRunStale || missing;
        const alreadySynced = !missing && i.stale === targetStale && (!targetStale || (i.status === 'historical' && i.reference_state === 'historical'));
        if (alreadySynced) return i;
        issuesChanged = true;
        return historicalCopyWithIdx(i, idx, isRunStale);
      });
      if (issuesChanged) dump.stores.quality_issues = nextIssues;
    }
    return dump;
  }
  function latest(dump, bookId) {
    book(dump, bookId); const all = owned(dump, 'quality_runs', bookId), run = all.length ? all[all.length-1] : null;
    const stale = !!run && (run.status === 'stale' || run.fingerprint !== fingerprint(dump, bookId) || run.checker_version !== VERSION);
    const issues = run ? owned(dump, 'quality_issues', bookId).filter(i => same(i.run_id, run.id)).map(i => historicalCopy(i, dump, bookId, stale)) : [];
    const summary = run ? copy(run.summary) : { status: 'unexecuted', pass: null, issues: 0, executed: 0, unexecuted: 0 };
    if (stale) { summary.stale = true; summary.pass = null; }
    return { run: copy(run), issues, stale, summary, checks: copy(run && run.checks || []) };
  }
  function run(dump, bookId, options) {
    book(dump, bookId); tables(dump); invalidate(dump,[bookId]);
    const opts = options || {}, fp = fingerprint(dump, bookId);
    let result;
    try { const p = project(dump, bookId); result = evaluate(p.state, p.master, p.rules, opts); }
    catch (error) { result = { status: 'failed', issues: [], checks: [], blockingFlowIds: owned(dump,'flows',bookId).map(f=>f.id), error: error.message }; result.summary = summaryOf([], [], 'failed'); }
    // A presentation change prompts a new report on recheck without invalidating an old conclusion by itself.
    const signature = sha256(canonical({ report_format: REPORT_FORMAT, status: result.status, issues: result.issues.map(i => i.fingerprint), checks: result.checks, error: result.error || null }));
    const previous = owned(dump, 'quality_runs', bookId).slice(-1)[0];
    if (previous && previous.status === result.status && previous.fingerprint === fp && previous.result_signature === signature) {
      const current = latest(dump, bookId);
      return { ...current, blockingFlowIds: result.blockingFlowIds, reused: true };
    }
    const runIdx = refIndex(dump, bookId);
    dump.stores.quality_issues = dump.stores.quality_issues.map(i => {
      if (!same(i.book_id, bookId)) return i;
      if (!hasMissingRefs(i, runIdx) && i.stale === true && i.status === 'historical' && i.reference_state === 'historical') return i;
      return historicalCopyWithIdx(i, runIdx, true);
    });
    const next = allocator(dump), record = { id: next(), book_id: bookId, trigger: text(opts.trigger) || 'manual', fingerprint: fp, checker_version: VERSION,
      status: result.status, created_at: new Date().toISOString(), rules_snapshot: copy(owned(dump, 'quality_rules', bookId)), summary: result.summary, checks: copy(result.checks), result_signature: signature };
    if (result.error) record.error = result.error;
    dump.stores.quality_runs.push(record);
    const created = result.issues.map(issue => ({ ...copy(issue), id: next(), run_id: record.id, book_id: bookId }));
    dump.stores.quality_issues.push(...created);
    return { run: record, issues: created, checks: result.checks, summary: result.summary, stale: false, blockingFlowIds: result.blockingFlowIds, reused: false };
  }
  function blockingFlowIds(dump, bookId) {
    const p = project(dump, bookId), result = evaluate(p.state, p.master, p.rules, {});
    if (result.status === 'failed') throw new Error('质量检查失败，生成已停止；' + (result.error || '请查看检查规则与结果'));
    return result.blockingFlowIds;
  }
  const api = { version: VERSION, defaults, ensure, evaluate, run, latest, blockingFlowIds, invalidate, bankReconciliation, validateRule, fingerprint, refsFor,
    effectiveRule, materializeRule, checkKind, expressionTarget, expressionErrors, conditionInfo, issueMessage };
  global.JEQuality = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);


/* 主体业务操作：在独立候选快照中导入、分类、生成及修改设置。 */
(function (global) {
  'use strict';
  const clone = value => JSON.parse(JSON.stringify(value));
  const text = value => value == null ? '' : String(value).trim();
  const same = (a, b) => a != null && b != null && String(a) === String(b);
  const dateLocked = (date, cutoff) => !!cutoff && (!global.JEEngine.validDate(date) || date <= cutoff);
  const lockedRow = (row, options, dump) => dateLocked(row.date, options?.cutoffFor?.(row.book_id)) ||
    !!global.JEPeriods?.isReference(dump,row.book_id,row.date);
  const inPeriod = (row, options) => !options?.period ||
    (global.JEEngine.validDate(row.date) && row.date>=options.period.start && row.date<=options.period.end);
  function businessHeld(d,id,options){
    const ledger=global.JEBusinessLedger, P=global.JECashPreprocess;
    const held=new Set((ledger?.entries(d,id)||[]).map(r=>r.value.flow_id).filter(x=>x!=null).map(String));
    for(const f of rows(d,'flows',id)) {
      if(f.voucher_id)continue;
      if(P?.managed(f)) {
        const route=P.decisionFor(f)?.route, type=P.typeFor(f);
        // Pair suggestions remain available in the existing pairing UI; posting needs a saved review.
        if(route? !['rule','pair','external_transfer'].includes(route) : ['investment','broker_allocation'].includes(type)) held.add(String(f.id));
      } else if(ledger&&options?.businessReview&&ledger.hint(f)!=='bank') held.add(String(f.id));
    }
    return held;
  }
  const scoped = ['flows', 'checkpoints', 'rules', 'coa', 'bank_accounts', 'fx', 'investments', 'vouchers', 'quality_rules', 'quality_runs', 'quality_issues'];
  const purposes = ['flows', 'settings', 'generation_rules', 'quality_rules'];
  const purposeStores = { settings: ['coa', 'bank_accounts', 'fx', 'investments'], generation_rules: ['rules'], quality_rules: ['quality_rules'] };
  const deps = () => ({ B: global.JEBooks, E: global.JEEngine, W: global.JEWorkflow, A: global.JEAccountMapping, T: global.JESettings, I: global.JEImport, Q: global.JEQuality });
  const ensureQuality = (dump, bookId) => { const Q = deps().Q; if (Q) Q.ensure(dump, bookId); };
  const runQuality = (dump, bookId, trigger, generationErrors) => { const Q = deps().Q; return Q ? Q.run(dump, bookId, { trigger, generationErrors: generationErrors || [] }) : null; };
  const defaultRules = () => clone(global.JEDefaultRules && global.JEDefaultRules.DEFAULT_RULES || []);
  const uniqueRefs = refs => refs.filter((r, i, all) => all.findIndex(x => JSON.stringify(x) === JSON.stringify(r)) === i);
  function rows(dump, store, bookId) { return (dump.stores[store] || []).filter(r => same(r.book_id, bookId)); }
  const projCopy = v => typeof structuredClone === 'function' ? structuredClone(v) : clone(v);
  function projection(dump, bookId, { flowsOnly = false, noSourceBytes = false, readOnlyMeta = false } = {}) {
    const result = { book_id: bookId, bookName: ((dump.stores.books || []).find(b => same(b.id, bookId)) || {}).name || '', coa: {}, fx: {} };
    for (const key of (flowsOnly ? ['flows', 'rules', 'bank_accounts', 'investments'] : ['flows', 'checkpoints', 'rules', 'vouchers', 'bank_accounts', 'investments', 'quality_rules', 'quality_runs', 'quality_issues'])) {
      result[key] = (key === 'quality_runs' || key === 'quality_issues') ? rows(dump, key, bookId) : projCopy(rows(dump, key, bookId));
    }
    rows(dump, 'coa', bookId).forEach(a => { (result.coa[a.entity] = result.coa[a.entity] || []).push(projCopy(a)); });
    rows(dump, 'fx', bookId).forEach(a => { result.fx[a.month + '|' + a.ccy] = projCopy(a.rates || []); });
    result.dailyFx=global.JEEngine.dailyCashFx(dump.stores.meta,bookId);
    result.fxNativeRounding=global.JEEngine.cashFxRounding(dump.stores.meta,bookId);
    result.rules.sort((a, b) => Number(a.priority == null ? 100 : a.priority) - Number(b.priority == null ? 100 : b.priority));
    if (flowsOnly) return result;
    result.batch_books = projCopy(rows(dump, 'batch_books', bookId));
    result.batches = projCopy((dump.stores.batches || []).filter(b => result.batch_books.some(p => same(p.batch_id, b.id))));
    result.sources = noSourceBytes ? [] : (dump.stores.sources || []).slice();
    result.meta = readOnlyMeta ? (dump.stores.meta || []).slice() : projCopy(dump.stores.meta || []);
    return result;
  }
  function master(state) { return { coa: state.coa, bank_accounts: state.bank_accounts, fx: state.fx, dailyFx:state.dailyFx, fxNativeRounding:state.fxNativeRounding, investments: state.investments }; }
  function store(dump, bookId, source) {
    if (!(dump.stores.books || []).some(b => same(b.id, bookId))) throw new Error('请选择有效主体账套');
    const check = name => { if (!scoped.includes(name)) throw new Error('主体操作不能改写全局资料：' + name); };
    const api = {
      all: async name => { check(name); return clone(rows(dump, name, bookId)); },
      count: async name => { check(name); return rows(dump, name, bookId).length; },
      put: async (name, value) => {
        check(name);
        const row = clone(value), old = (dump.stores[name] || []).find(r => same(r.id, row.id));
        if ((row.book_id != null && !same(row.book_id, bookId)) || (old && !same(old.book_id, bookId))) throw new Error('操作已停止：记录不属于当前主体账套');
        row.book_id = bookId;
        if (source || ['rules', 'quality_rules'].includes(name)) {
          row.source_refs = uniqueRefs([...(old && old.source_refs || []), ...(row.source_refs || [])]);
          const previous = old || row, previousBatch = previous.import_batch_id;
          if (previousBatch != null && !row.source_refs.some(ref => same(ref.batch_id, previousBatch))) {
            const batch = (dump.stores.batches || []).find(b => same(b.id, previousBatch));
            row.source_refs.push({ book_id: bookId, batch_id: previousBatch, source_id: previous.source_id || batch && batch.source_id || null,
              file_name: previous.file_name || batch && batch.name || null, sheet_name: previous.source_sheet || previous.sheet_name || '', source_row: previous.source_row == null ? null : previous.source_row });
          }
          if (!row.source_refs.length) delete row.source_refs;
        }
        if (source) {
          row.import_batch_id = source.batch_id;
          const ref = { book_id: bookId, source_id: source.source_id, batch_id: source.batch_id, file_name: source.file_name,
            sheet_name: row.source_sheet || row.sheet_name || '', source_row: row.source_row == null ? null : row.source_row };
          row.source_refs = uniqueRefs([...(row.source_refs || []), ref]);
        } else if (['rules', 'quality_rules'].includes(name)) {
          // Manual edits/copies remain traceable but no longer belong to an old import's cleanup scope.
          delete row.import_batch_id;
        }
        return deps().B.put(dump, name, row);
      },
      del: async (name, id) => {
        check(name);
        const old = (dump.stores[name] || []).find(r => same(r.id, id));
        if (old && !same(old.book_id, bookId)) throw new Error('操作已停止：不能删除其他主体记录');
        return deps().B.del(dump, name, id);
      },
      clear: async name => { check(name); rows(dump, name, bookId).slice().forEach(r => deps().B.del(dump, name, r.id)); },
      flush: async () => true,
    };
    api.bulkPut = async (name, values) => { const ids = []; for (const value of values) ids.push(await api.put(name, value)); return ids; };
    return api;
  }
  const sourceOnlyIds=(dump,bookId,options)=>new Set((global.JECashPreprocess?.sourceDispositions(dump,bookId,options)||[]).map(f=>String(f.id)));
  function classify(dump, bookIds, options) {
    const { B, W } = deps(), results = [], frozen = new Set((options && options.skipFlowIds || []).map(String));
    for (const id of bookIds) {
      if (!options?.skipAssertScope) B.assertScope(dump, id);
      const sourceOnly=sourceOnlyIds(dump,id,options);
      const subset=Array.isArray(options?.scopedFlowIds)?new Set(options.scopedFlowIds):null;
      const state = projection(dump, id, { flowsOnly: true }), result = W.classify(state.flows.filter(f => (!subset||subset.has(String(f.id)))&&!f.historical_cash&&!sourceOnly.has(String(f.id))&&!lockedRow(f,options,dump)&&inPeriod(f,options)), state.rules, master(state));
      const beforeById = new Map(state.flows.map(f => [String(f.id), f]));
      const held=businessHeld(dump,id,options), editable = result.flows.filter(f => !f.voucher_id && !frozen.has(String(f.id)));
      W.pairKeys(editable.filter(f=>!held.has(String(f.id))), state.rules, master(state));
      const editableChanged = editable.some(f => JSON.stringify(f) !== JSON.stringify(beforeById.get(String(f.id))));
      if (editableChanged) deps().B.replaceExisting(dump,'flows',editable.map(f => ({ ...f, book_id: id })));
      results.push({ book_id: id, stats: result.stats, editableCount: editable.length, editableChanged });
    }
    return results;
  }
  function generationError(error, state, code) {
    const E = deps().E, ids = error.flow_ids || (error.flow_id != null ? [error.flow_id] : []);
    const linked = state.flows.filter(f => ids.some(id => same(f.id, id)));
    const result = { ...error, code: error.code || code, book_id: state.book_id, entity: state.bookName,
      flow_ids: linked.map(f => f.id), source_refs: uniqueRefs([...(error.source_refs || []), ...linked.flatMap(f => E.sourceRefs(f))]) };
    if (linked.length) result.flow_id = linked[0].id;
    // An unpersisted/rejected candidate has no voucher ID to cite.
    if (result.voucher_id != null && !state.vouchers.some(v => same(v.id, result.voucher_id))) delete result.voucher_id;
    if (!result.rule_code && linked.length) result.rule_code = linked[0].rule_code || undefined;
    return result;
  }
  function refreshPairs(dump, bookId, options) {
    const sourceOnly=sourceOnlyIds(dump,bookId,options);
    const { B, W } = deps(), state = projection(dump, bookId, { flowsOnly: true }), editable = state.flows.filter(f => !f.voucher_id && !sourceOnly.has(String(f.id)) && !lockedRow(f,options,dump));
    W.pairKeys(editable, state.rules, master(state));
    B.replaceExisting(dump,'flows',editable);
  }
  function linkPair(dump, bookId, firstId, secondId, key, reason, options) {
    const { B, E, W } = deps(); B.assertScope(dump, bookId);
    if (!/^mp-[a-f0-9]{32}$/.test(key)) throw new Error('手动配对编号无效');
    reason = text(reason); if (reason.length > 300) throw new Error('配对原因最多300字');
    classify(dump, [bookId], options);
    const state = projection(dump, bookId), a = state.flows.find(f => same(f.id, firstId)), b = state.flows.find(f => same(f.id, secondId));
    if (!a || !b) throw new Error('对手流水不在此主体账套');
    if ([a,b].some(f => lockedRow(f,options,dump))) throw new Error('配对的两笔流水都必须属于开放期间');
    const P=global.JECashPreprocess;
    if([a,b].some(f=>P?.managed(f))) {
      const periods=global.JEPeriods, book=dump.stores.books.find(book=>same(book.id,bookId));
      const first=periods?.periodFor(periods.kindFor(book),a.date), second=periods?.periodFor(periods.kindFor(book),b.date);
      if(![a,b].every(P.managed)||!first||first.start!==second?.start) throw new Error('预处理配对须使用本期已登记的两条资金流水。');
    }
    const sourceOnly=sourceOnlyIds(dump,bookId,options);
    if ([a,b].some(f=>sourceOnly.has(String(f.id)))) throw new Error('证券交收或来源待核记录不参与银行配对');
    if (a.manual_pair || b.manual_pair) throw new Error('流水已被手动锁定；请先解除原配对');
    if (state.flows.some(f => f.manual_pair && f.manual_pair.key === key)) throw new Error('配对编号已存在，请重新打开');
    const data = master(state), rule = f => state.rules.find(r => r.code === f.rule_code && r.enabled !== false);
    const link = { key, rule_code: a.rule_code || '', reason };
    const result = E.previewManualPair(a, b, rule(a), rule(b), E.buildMasterIndex(data), data, link);
    if (!result.ok) throw new Error(result.message);
    if (!W.voucherBalance(result.voucher).balanced) throw new Error('试算借贷不平，不能确认配对');
    [a, b].forEach(f => B.put(dump, 'flows', { ...f, manual_pair: clone(link) }));
    refreshPairs(dump, bookId, options);
    runQuality(dump, bookId, 'pairing');
    return { key, ids: [a.id, b.id] };
  }
  function unlinkPair(dump, bookId, flowId, options) {
    const { B } = deps(); B.assertScope(dump, bookId);
    const owned = rows(dump, 'flows', bookId), first = owned.find(f => same(f.id, flowId));
    if (!first || !first.manual_pair) throw new Error('当前流水没有手动配对');
    if(first.manual_pair.kind==='fx_group')return global.JECashPreprocess.reopen(dump,bookId,flowId,options);
    const group = owned.filter(f => f.manual_pair && f.manual_pair.key === first.manual_pair.key);
    if (group.some(f => lockedRow(f,options,dump))) throw new Error('不能解除已锁期间的配对');
    if (group.some(f => f.voucher_id)) throw new Error('已生成凭证的配对不可解除；先清理该凭证');
    for (const f of group) { const next = { ...f }; delete next.manual_pair; B.put(dump, 'flows', next); }
    classify(dump, [bookId], options);
    runQuality(dump, bookId, 'pairing');
    return group.map(f => f.id);
  }
  function goldenBasis(f, rule) {
    return JSON.stringify([[f.book_id,f.id,f.source_id,f.source_row,f.origin_evidence,f.date,f.entity,f.bank,f.acct,f.currency,
      f.amount,f.amount_inputs,f.amount_rounded_override,f.amount_usd_override,f.fx,f.description,f.account_name,f.project,
      f.rule_code,f.rule_override,f.include,f.manual_pair,...(f.fx_commission?[f.fx_commission]:[])],rule]);
  }
  function hasImportedCash(f){
    return !!(f?.origin_evidence&&/^[a-f0-9]{64}$/i.test(f.source_id||'')&&f.batch_id&&
      Number.isSafeInteger(f.source_row)&&f.source_row>0&&(f.sheet_name||f.source_sheet)&&!f.historical_cash);
  }
  function goldenReady(f,rules) {
    return hasImportedCash(f) || !f.origin_evidence || typeof f.golden?.reason==='string'&&f.golden.reason.length<=500 && f.golden.basis===goldenBasis(f,rules.find(r=>r.code===f.rule_code&&r.enabled!==false));
  }
  function confirmGolden(dump, bookId, ids, reason, options) {
    const {B,Q}=deps(); B.assertScope(dump,bookId);
    reason=text(reason); if(reason.length>500)throw new Error('复核说明最多 500 字。');
    const wanted=new Set(ids.map(String)), state=projection(dump,bookId,{flowsOnly:true}), chosen=state.flows.filter(f=>wanted.has(String(f.id)));
    if(!chosen.length||chosen.length!==wanted.size)throw new Error('请选择当前账套的流水');
    const blocked=new Set(Q.blockingFlowIds(dump,bookId).map(String));
    const checked=chosen.map(f=>{
      const rule=state.rules.find(r=>r.code===f.rule_code&&r.enabled!==false);
      if(!f.origin_evidence||lockedRow(f,options,dump)||f.voucher_id||f.include!==true||!rule||rule.action==='exclude'||blocked.has(String(f.id)))
        throw new Error('所选流水含无原件追溯、已锁、未选规则或质量拦截：'+(f.source_row||f.row));
      if(rule.code!=='FX_TRANSFER'&&f.currency!=='USD'&&(!(Number(f.fx)>0)||Number(f.fx)===1||f.amount_usd==null))
        throw new Error('标准化非 USD 流水须先核实逐行汇率：'+(f.source_row||f.row));
      if(rule.pairing?.mode&&rule.pairing.mode!=='none'){
        const peer=chosen.filter(g=>g.manual_pair?.key&&g.manual_pair.key===f.manual_pair?.key);
        const expected=f.manual_pair?.kind==='fx_group'?f.manual_pair.member_ids:[];
        if(expected.length?peer.length!==expected.length||!peer.every(r=>expected.includes(String(r.id))):peer.length!==2)
          throw new Error('需要配对的流水须先手工配对，并同时确认整组');
      }
      return {...f,golden:{basis:goldenBasis(f,rule),confirmed_at:new Date().toISOString(),reason}};
    });
    checked.forEach(f=>B.put(dump,'flows',f));
    return checked.length;
  }
  async function generate(dump, bookIds, options) {
    const { B, E, W } = deps(), report = { created: 0, errors: [], skipped: 0, blocked: 0, businessPending:0, books: [] };
    const subset=Array.isArray(options?.scopedFlowIds)?new Set(options.scopedFlowIds):null;
    const uniqueBooks = [...new Set(bookIds)];
    for (const id of uniqueBooks) {
      B.assertScope(dump, id);
      const pending=subset?[]:global.JECashPreprocess?.issues(dump,id,options)||[];
      const pendingIds=new Set(pending.map(e=>String(e.flow_id)));
      if(!subset)ensureQuality(dump, id);
      const before = projection(dump, id,{noSourceBytes:true,readOnlyMeta:true});
      const initialBlocked = uniqueBooks.length===1 && Array.isArray(options?.preCheckedBlocked) ? options.preCheckedBlocked : (deps().Q ? deps().Q.blockingFlowIds(dump, id) : []);
      const blocked = new Set(initialBlocked.map(String));
      pendingIds.forEach(fid=>blocked.add(fid));
      const sourceOnly=sourceOnlyIds(dump,id,options);
      const open = f => (!subset||subset.has(String(f.id)))&&!f.historical_cash&&!f.interest_transfer_reconciled&&!sourceOnly.has(String(f.id))&&!lockedRow(f,options,dump)&&inPeriod(f,options);
      const held=businessHeld(dump,id,options);
      const outsidePairKeys = new Set(before.flows.filter(f=>f.manual_pair && !inPeriod(f,options)).map(f=>f.manual_pair.key));
      const cross = new Set(before.flows.filter(f=>open(f) && f.manual_pair && outsidePairKeys.has(f.manual_pair.key)).map(f=>String(f.id)));
      cross.forEach(fid=>blocked.add(fid));
      report.businessPending+=before.flows.filter(f=>open(f)&&!f.voucher_id&&held.has(String(f.id))).length;
      const classifyRes = classify(dump, [id], { ...options, skipAssertScope: true, skipFlowIds: [...blocked] });
      if (deps().Q && classifyRes[0]?.editableChanged) deps().Q.blockingFlowIds(dump, id).forEach(flowId => blocked.add(String(flowId)));
      const directlyBlocked = new Set(blocked);
      const blockedPairs = new Set(before.flows.filter(f => open(f) && !f.voucher_id && f.manual_pair && blocked.has(String(f.id))).map(f => f.manual_pair.key));
      before.flows.filter(f => open(f) && !f.voucher_id && f.manual_pair && blockedPairs.has(f.manual_pair.key)).forEach(f => blocked.add(String(f.id)));
      const blockedToSync = before.flows.filter(f => open(f) && blocked.has(String(f.id)) && !f.voucher_id);
      if (blockedToSync.length) B.replaceExisting(dump, 'flows', blockedToSync);
      const state = projection(dump, id,subset?{flowsOnly:true}:{noSourceBytes:true,readOnlyMeta:true}), data = master(state), index = E.buildMasterIndex(data);
      if(subset)state.vouchers=rows(dump,'vouchers',id);
      const openFlows = state.flows.filter(f=>open(f)&&!held.has(String(f.id)));
      const blockedFlows = openFlows.filter(f => blocked.has(String(f.id)) && !f.voucher_id);
      const awaiting = openFlows.filter(f=>!pendingIds.has(String(f.id))&&!f.voucher_id&&f.include===true&&!goldenReady(f,state.rules));
      const paused = new Set(awaiting.map(f=>String(f.id)));
      const pausedPairs = new Set(awaiting.map(f=>f.manual_pair?.key).filter(Boolean));
      const classified = openFlows.filter(f => !blocked.has(String(f.id)) && !paused.has(String(f.id)) && !pausedPairs.has(f.manual_pair?.key) && f.include === true && !f.voucher_id && (f.rule_code || f.manual_pair))
        .map(flow => ({ flow, rule: state.rules.find(r => r.code === flow.rule_code && r.enabled !== false) })).filter(x => x.rule || x.flow.manual_pair);
      const result = E.generateVouchers(classified, index, data);
      const errors = [
        ...pending,
        ...blockedFlows.filter(f=>!pendingIds.has(String(f.id))).map(f => generationError({ flow_id: f.id, flow_ids: [f.id], row: f.row, msg: cross.has(String(f.id)) ? '配对的对手流水在其他会计期间，本期未生成' : directlyBlocked.has(String(f.id)) ? '质量校验阻止该流水生成，请核对当前质量问题' : '手动配对的对手流水被质量校验阻止，整组未生成' }, state, 'QUALITY_BLOCKED')),
        ...awaiting.map(f => generationError({flow_ids:[f.id],msg:'待确认 Golden Source；如已修改流水或规则，请重新复核'},state,'GOLDEN_PENDING')),
        ...result.errors.map(e => generationError(e, state, 'GENERATION_FAILED')),
      ];
      let created = 0, nextVoucherId = result.vouchers.length ? B.allocateId(dump, 'vouchers') : 0;
      const postedFlows = new Map();
      for (let voucher of result.vouchers) {
        if (!inPeriod(voucher,options) || dateLocked(voucher.date,options?.cutoffFor?.(id))) {
          errors.push(generationError({ msg: '凭证日期不在本次开放期间，未保存', flow_ids: voucher.source_ids || [] }, state, 'PERIOD_LOCKED')); continue;
        }
        if (!W.voucherBalance(voucher).balanced) {
          errors.push(generationError({ msg: '凭证借贷不平，未保存', flow_ids: voucher.source_ids || [], source_refs: voucher.source_refs || [], rule_code: voucher.rule_code }, state, 'VOUCHER_UNBALANCED')); continue;
        }
        voucher.book_id = id;
        const srcFlows = W.sourceFlows(voucher, openFlows);
        if(global.JESummary) voucher=global.JESummary.attach(voucher,global.JESummary.bank(voucher,srcFlows));
        voucher.id = nextVoucherId++;
        voucher.no = 'JE-' + voucher.period + '-' + String(voucher.id).padStart(5, '0');
        dump.stores.vouchers.push(clone(voucher));
        for (const flow of srcFlows) {
          const posted = { ...flow, book_id: id, voucher_id: voucher.id, status: 'vouchered' };
          delete posted.needs_voucher_rebuild;
          delete posted.superseded_voucher_id;
          delete posted.superseded_voucher_no;
          postedFlows.set(String(posted.id), posted);
        }
        created++;
      }
      if (postedFlows.size) B.replaceExisting(dump, 'flows', [...postedFlows.values()]);
      if (result.skipped.length) {
        const skipById = new Map(), skipByRow = new Map(), skippedUpdates = new Map();
        for (const f of openFlows) {
          if (f.id != null) skipById.set(String(f.id), f);
          if (f.row != null) { const k = String(f.row); if (!skipByRow.has(k)) skipByRow.set(k, []); skipByRow.get(k).push(f); }
        }
        for (const skip of result.skipped) {
          const matches = skip.flow_id != null ? (skipById.has(String(skip.flow_id)) ? [skipById.get(String(skip.flow_id))] : []) : (skipByRow.get(String(skip.row)) || []);
          const m = matches.length === 1 ? matches[0] : null;
          if (m && !m.voucher_id && !postedFlows.has(String(m.id)) && !blocked.has(String(m.id))) {
            skippedUpdates.set(String(m.id), { ...m, book_id: id, status: 'tiny', include: false, note: skip.reason });
          }
        }
        if (skippedUpdates.size) B.replaceExisting(dump, 'flows', [...skippedUpdates.values()]);
      }
      if(!subset&&!options?.authorityReplay)runQuality(dump, id, 'generation', errors);
      report.created += created; report.errors.push(...errors); report.skipped += result.skipped.length; report.blocked += blockedFlows.length;
      report.books.push({ book_id: id, name: state.bookName, created, errors: errors.length, skipped: result.skipped.length, blocked: blockedFlows.length });
    }
    return report;
  }
  function importPurposes(purpose) {
    if (purpose === 'mixed') return purposes.slice();
    if (!purposes.includes(purpose)) throw new Error('未知导入用途：' + purpose);
    return [purpose];
  }
  function hasPurposeEvidence(dump, part, purpose) {
    const batch = (dump.stores.batches || []).find(b => same(b.id, part.batch_id));
    const sheets = [...(part.sheet_names || []), ...(batch && batch.sheet_names || [])];
    if (deps().T.allowedSheets(purpose).some(name => sheets.includes(name))) return true;
    return (purposeStores[purpose] || []).some(name => rows(dump, name, part.book_id).some(r =>
      same(r.import_batch_id, part.batch_id) || (r.source_refs || []).some(ref => same(ref.batch_id, part.batch_id))));
  }
  function partPurposes(dump, part) {
    if (part.purpose !== 'mixed' && part.purpose_scoped === true) return [part.purpose];
    if (part.purpose === 'mixed') return ['flows', 'settings', 'generation_rules', ...(hasPurposeEvidence(dump, part, 'quality_rules') ? ['quality_rules'] : [])];
    if (part.purpose === 'settings') return ['settings', ...['generation_rules', 'quality_rules'].filter(p => hasPurposeEvidence(dump, part, p))];
    return [part.purpose];
  }
  const matchesPurpose = (dump, part, purpose) => importPurposes(purpose).some(p => partPurposes(dump, part).includes(p));
  const activeImport = (dump, part, bookId, sourceId, purpose) => same(part.book_id, bookId) && part.source_id === sourceId && matchesPurpose(dump, part, purpose) && part.active !== false && !part.archive_only;
  function buildImportChanges(canonical, state, purpose) {
    const changes = importPurposes(purpose).filter(p => p !== 'flows' && Object.keys(deps().T.selectCanonical(canonical, p)).length)
      .map(p => deps().T.buildChanges(deps().T.selectCanonical(canonical, p), state, master(state), { purpose: p }));
    if (purpose !== 'mixed' && changes.length === 1) return changes[0];
    return { blocked: changes.some(c => c.blocked), errors: changes.flatMap(c => c.errors), warnings: changes.flatMap(c => c.warnings),
      stats: Object.assign({}, ...changes.map(c => c.stats)), async apply(target) { for (const c of changes) await c.apply(target); } };
  }
  function hasLockedBatchRows(dump, id, batchId, cutoff) {
    return !!cutoff && ['flows','checkpoints'].some(name => rows(dump,name,id).some(r => same(r.batch_id,batchId) && dateLocked(r.date,cutoff)));
  }
  function planImport(prepared, fullDump, { cutoffFor } = {}) {
    const { B, T, I } = deps(), dump = clone(fullDump), groups = new Map(), unassigned = [], diagnostics = [];
    const selectedPurposes = importPurposes(prepared.purpose), acceptsFlows = selectedPurposes.includes('flows');
    const allowed = new Set(selectedPurposes.flatMap(p => T.allowedSheets(p)));
    // The operation boundary independently filters caller-provided canonical tables and flow sheets.
    const canonical = Object.fromEntries(Object.entries(prepared.canonical || {}).filter(([sheet]) => allowed.has(sheet)));
    const settingSheets = new Set(Object.values(T.SHEET_SPECS).map(spec => spec.name));
    const flowSheets = acceptsFlows ? (prepared.flowSheets || []).filter(s => !settingSheets.has(s.name)) : [];
    const flowNames = new Set(flowSheets.map(s => s.name));
    const supplied = new Set([...Object.keys(prepared.canonical || {}), ...Object.keys(prepared.found || {}),
      ...Object.keys(prepared.detailed || {}), ...(prepared.flowSheets || []).map(s => s.name)]);
    const ignored = new Set([...supplied].filter(sheet => !allowed.has(sheet) && !flowNames.has(sheet)));
    ignored.forEach(sheet => diagnostics.push({ severity: 'info', sheet, row: 1, code: 'IGNORED_PURPOSE_SHEET', msg: '当前' + (T.PURPOSE_LABELS[prepared.purpose] || '兼容混合') + '入口不应用此表，请在对应入口导入' }));
    const headerErrors = (prepared.headerErrors || []).filter(e => !e.sheet || allowed.has(e.sheet) || flowNames.has(e.sheet));
    const group = name => {
      name = text(name);
      if (!groups.has(name)) {
        const existing = (dump.stores.books || []).find(b => b.name === name);
        groups.set(name, { name, book_id: existing ? existing.id : null, isNew: !!name && !existing, flows: [], checkpoints: [], issues: [], canonical: {}, changes: null, blocked: !name });
      }
      return groups.get(name);
    };
    if (prepared.archiveOnly) group(prepared.targetName);
    else {
      if (acceptsFlows) {
        const stateFor = entity => {
          const book = (dump.stores.books || []).find(b => b.name === entity);
          return book ? master(projection(dump, book.id)) : { coa: {}, bank_accounts: [], fx: {}, investments: [] };
        };
        for (const sheet of flowSheets) {
          const parsed = I.parseRows(sheet.detail, sheet.mapping, null, { source_id: prepared.source && prepared.source.id, sheet_name: sheet.name, file_name: prepared.fileName, masterForEntity: stateFor });
          parsed.flows.forEach(f => group(f.entity).flows.push(f));
          parsed.checkpoints.forEach(c => group(c.entity).checkpoints.push(c));
          parsed.issues.forEach(i => group(i.entity).issues.push(i));
        }
      }
      const ruleOwners = new Map(), seenRules = new Set();
      const mappingNames = [...new Set((canonical['Acct Mapping'] || []).map(r => text(r.Entity)).filter(Boolean))];
      const targetName = text(prepared.targetName) || (mappingNames.length === 1 ? mappingNames[0] : '');
      (canonical['规则'] || []).forEach(r => {
        const name = text(r['账套主体']) || targetName, code = text(r['代码']), key = JSON.stringify([name, code]);
        if (seenRules.has(key)) unassigned.push({ severity: 'error', sheet: '规则', row: r.__source_row, msg: '同一主体的规则代码重复：' + code });
        seenRules.add(key);
        if (!ruleOwners.has(code)) ruleOwners.set(code, new Set()); ruleOwners.get(code).add(name);
      });
      for (const [sheet, values] of Object.entries(canonical)) {
        if (!Array.isArray(values)) { unassigned.push({ severity: 'error', sheet, row: 1, msg: '表头或规范化数据无效，请重新选择文件' }); continue; }
        for (const r of values) {
          let name = sheet === 'Acct Mapping' ? text(r.Entity) : ['科目表', '银行账户'].includes(sheet) ? text(r['主体']) : text(r['账套主体']);
          if (!name && sheet === '规则行') {
            const owners = ruleOwners.get(text(r['规则代码']));
            if (owners && owners.size === 1) name = [...owners][0];
            else if (owners && owners.size > 1) { unassigned.push({ severity: 'error', sheet, row: r.__source_row, msg: '同码规则属于多个主体，规则行须填写账套主体' }); continue; }
          }
          name = name || targetName;
          if (!name) { unassigned.push({ severity: 'error', sheet, row: r.__source_row, msg: '请为没有账套主体的设置或规则选择目标主体' }); continue; }
          const g = group(name); (g.canonical[sheet] = g.canonical[sheet] || []).push(r);
        }
      }
      for (const g of groups.values()) if (g.name && Object.keys(g.canonical).length) {
        const book = B.ensure(dump, g.name, defaultRules()); g.book_id = book.id; ensureQuality(dump, book.id);
        const state = projection(dump, book.id);
        g.changes = buildImportChanges(g.canonical, state, prepared.purpose);
        g.blocked = g.changes.blocked;
        g.issues.push(...g.changes.errors, ...g.changes.warnings);
      }
    }
    for (const g of groups.values()) {
      const existing = g.book_id ? (fullDump.stores.batch_books || []).filter(p => activeImport(fullDump,p,g.book_id,prepared.source && prepared.source.id,prepared.purpose)) : [];
      g.duplicate = existing.length > 0;
      g.mode = prepared.modes && prepared.modes[g.name] || (g.duplicate ? 'skip' : 'append');
      const cutoff = g.book_id && cutoffFor?.(g.book_id);
      if (cutoff && !prepared.archiveOnly && acceptsFlows) {
        const excluded = [...g.flows,...g.checkpoints].filter(r => dateLocked(r.date,cutoff));
        g.flows = g.flows.filter(r => !dateLocked(r.date,cutoff));
        g.checkpoints = g.checkpoints.filter(r => !dateLocked(r.date,cutoff));
        if (excluded.length) {
          g.lockedCount = excluded.length;
          g.issues.push({ severity:'warning', msg:'已锁账至 '+cutoff+'（含当日）；跳过 '+excluded.length+' 条历史或日期无效记录。' });
          for (const r of excluded.slice(0,10)) g.issues.push({ severity:'warning', row:r.source_row || r.row, msg:'第 '+(r.source_row || r.row || '—')+' 行，日期 '+(r.date || '无')+'，不导入' });
          if (!g.flows.length && !g.checkpoints.length && !Object.keys(g.canonical).length) { g.locked = true; g.mode = 'skip'; }
        }
        g.replaceLocked = existing.some(part => hasLockedBatchRows(fullDump,g.book_id,part.batch_id,cutoff));
        if (g.replaceLocked && g.mode === 'replace') {
          g.blocked = true;
          g.issues.push({ severity:'error', msg:'旧批次含已锁记录，不能替换；请选择跳过或另行导入开放期间文件。' });
        }
      }
      if (!['skip', 'append', 'replace'].includes(g.mode)) { g.blocked = true; g.issues.push({ severity: 'error', msg: '导入模式无效，请重新预览' }); }
    }
    return { groups: [...groups.values()], issues: [...headerErrors, ...unassigned, ...diagnostics], ignoredSheets: [...ignored], blocked: unassigned.length > 0 || headerErrors.length > 0 };
  }
  function splitImportParts(dump, bookId, batchId, purpose) {
    if (!purposes.includes(purpose)) throw new Error('仅支持按flows或settings或generation_rules或quality_rules拆分导入历史');
    const { B } = deps(); B.scope(dump, bookId);
    for (const part of (dump.stores.batch_books || []).filter(p => same(p.book_id, bookId) && same(p.batch_id, batchId)).slice()) {
      const scopes = partPurposes(dump, part);
      if (scopes.length < 2 || !scopes.includes(purpose)) continue;
      // Keep the requested purpose on the original ID: the caller may remove that history row next.
      B.put(dump, 'batch_books', { ...part, purpose, purpose_scoped: true });
      for (const otherPurpose of scopes.filter(p => p !== purpose)) {
        if (rows(dump, 'batch_books', bookId).some(p => same(p.batch_id, batchId) && p.purpose === otherPurpose && p.active === part.active && !!p.archive_only === !!part.archive_only)) continue;
        const other = { ...clone(part), purpose: otherPurpose, purpose_scoped: true }; delete other.id; B.put(dump, 'batch_books', other);
      }
    }
    return { book_id: bookId, batch_id: batchId, parts: rows(dump, 'batch_books', bookId).filter(p => same(p.batch_id, batchId)).map(clone) };
  }
  // Candidate-only cleanup; only still-owned import_batch_id keys may be removed.
  function clearImportData(dump, bookId, batchId, purpose) {
    if (!purposes.includes(purpose)) throw new Error('仅支持按flows或settings或generation_rules或quality_rules清理导入数据');
    const { B } = deps(); splitImportParts(dump, bookId, batchId, purpose);
    if (purpose === 'flows') {
      const retained = rows(dump, 'batch_books', bookId).filter(p => same(p.batch_id, batchId) && p.purpose !== 'flows').map(clone);
      const result = B.clearBatch(dump, bookId, batchId); Object.assign(dump, result.dump);
      retained.forEach(part => B.put(dump, 'batch_books', part));
      return { ...result.report, purpose };
    }
    const removed = purposeStores[purpose].flatMap(name => rows(dump, name, bookId)
      .filter(r => same(r.import_batch_id, batchId)).map(r => ({ store: name, id: r.id })));
    if (B.archiveQualityRefs && removed.length) {
      const byStore = {}; removed.forEach(r => { (byStore[r.store] = byStore[r.store] || []).push(r.id); });
      B.archiveQualityRefs(dump, bookId, byStore, 'import_' + purpose + '_cleared');
    }
    const ruleIds = new Set(removed.filter(r => r.store === 'rules').map(r => String(r.id)));
    removed.forEach(r => B.del(dump, r.store, r.id));
    rows(dump, 'flows', bookId).forEach(flow => { if (ruleIds.has(String(flow.rule_id))) delete flow.rule_id; });
    if (purpose !== 'quality_rules' && removed.length) classify(dump, [bookId]);
    const at = new Date().toISOString();
    rows(dump, 'batch_books', bookId).filter(p => same(p.batch_id, batchId) && p.purpose === purpose).forEach(p => { p.active = false; p.cleared_at = at; });
    return { book_id: bookId, purpose, removed, settings_count: removed.length, rules_count: ruleIds.size, quality_rules_count: removed.filter(r => r.store === 'quality_rules').length };
  }
  function snapshotImport(input) {
    // SheetJS date cells must remain Dates: importer reads their local calendar components.
    // JSON cloning would first turn local midnight into a UTC string with a different date.
    const copyFlowValue = value => {
      if (Object.prototype.toString.call(value) === '[object Date]') return new Date(value.getTime());
      if (Array.isArray(value)) return value.map(copyFlowValue);
      if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, copyFlowValue(item)]));
      return value;
    };
    const prepared = { ...input, modes: { ...(input.modes || {}) }, source: input.source ? clone(input.source) : undefined,
      detailed: clone(input.detailed || {}), flowSheets: copyFlowValue(input.flowSheets || []), headerErrors: clone(input.headerErrors || []) };
    prepared.canonical = Object.fromEntries(Object.entries(input.canonical || {}).map(([sheet, values]) => [sheet, Array.isArray(values) ? values.map(row => {
      const value = clone(row);
      for (const key of ['__source_row', '__source_sheet', '__source_cells']) if (row[key] != null) value[key] = clone(row[key]);
      return value;
    }) : values]));
    return prepared;
  }
  async function applyImport(dump, input, options) {
    const prepared = snapshotImport(input), { B } = deps(), plan = planImport(prepared, dump, options);
    const selected = plan.groups.filter(g => g.mode !== 'skip' && !(g.duplicate && g.mode === 'append'));
    if (plan.blocked || selected.some(g => g.blocked)) throw new Error('导入仍有主体归属或设置冲突，请修正预览后再确认');
    if (!selected.length) return { imported: 0, skipped: plan.groups.length, books: [], issues: plan.issues };
    const oldSource = (dump.stores.sources || []).find(s => s.id === prepared.source.id);
    if (oldSource) {
      B.put(dump, 'sources', { ...oldSource, names: [...new Set([oldSource.name, ...(oldSource.names || []), prepared.source.name])], roles: [...new Set([...(oldSource.roles || []), prepared.purpose])] });
    } else B.put(dump, 'sources', clone(prepared.source));
    const at = new Date().toISOString(), sheetNames = [...new Set([...Object.keys(prepared.detailed), ...Object.keys(prepared.canonical)])];
    const batch = { name: prepared.fileName, at, kind: prepared.purpose, purpose: prepared.purpose, origin_purpose: prepared.originPurpose || prepared.origin_purpose || prepared.purpose, source_id: prepared.source.id, active: true, archive_only: !!prepared.archiveOnly, sheet_names: sheetNames, flows: 0, checkpoints: 0 };
    batch.id = B.put(dump, 'batches', batch);
    const result = { imported: 0, skipped: 0, books: [], issues: plan.issues };
    for (const g of plan.groups) {
      if (g.mode === 'skip' || (g.duplicate && g.mode === 'append') || !g.name) { result.skipped++; continue; }
      const book = B.ensure(dump, g.name, defaultRules()); ensureQuality(dump, book.id);
      if (g.mode === 'replace' && g.duplicate) for (const purpose of importPurposes(prepared.purpose)) {
        const old = rows(dump, 'batch_books', book.id).filter(p => activeImport(dump, p, book.id, prepared.source.id, purpose));
        for (const batchId of [...new Set(old.map(p => p.batch_id))]) {
          if (purpose === 'flows') clearImportData(dump, book.id, batchId, 'flows');
          else splitImportParts(dump, book.id, batchId, purpose);
        }
        // All settings/rules replacements are upserts; omitted keys and historical evidence survive.
        rows(dump, 'batch_books', book.id).filter(p => activeImport(dump, p, book.id, prepared.source.id, purpose)).forEach(p => { p.active = false; p.replaced_at = at; });
      }
      if (!prepared.archiveOnly && Object.keys(g.canonical).length) {
        const changes = buildImportChanges(g.canonical, projection(dump, book.id), prepared.purpose);
        if (changes.blocked) throw new Error('主体' + g.name + '的设置或规则冲突已改变，请重新预览');
        await changes.apply(store(dump, book.id, { source_id: prepared.source.id, batch_id: batch.id, file_name: prepared.fileName }));
      }
      if (!prepared.archiveOnly && importPurposes(prepared.purpose).includes('flows')) {
        B.appendNew(dump,[
          ...g.flows.map(f => {
            const row={ ...f, book_id: book.id, batch_id: batch.id, file_name:f.file_name||prepared.fileName, status: 'imported', include: false, voucher_id: null };
            return ['flows',global.JECashPreprocess?.enroll(row)||row];
          }),
          ...g.checkpoints.map(c => ['checkpoints',{ ...c, book_id: book.id, batch_id: batch.id }]),
        ]);
      }
      const appliedPurposes = prepared.purpose === 'mixed' ? importPurposes('mixed').filter(p => p === 'flows' ? g.flows.length || g.checkpoints.length : Object.keys(deps().T.selectCanonical(g.canonical, p)).length) : [prepared.purpose];
      for (const purpose of appliedPurposes) B.put(dump, 'batch_books', { book_id: book.id, batch_id: batch.id, source_id: prepared.source.id, purpose, origin_purpose: prepared.originPurpose || prepared.origin_purpose || prepared.purpose, purpose_scoped: true, active: true, archive_only: !!prepared.archiveOnly, at, flows: purpose === 'flows' ? g.flows.length : 0, checkpoints: purpose === 'flows' ? g.checkpoints.length : 0, issues: clone(g.issues) });
      batch.flows += g.flows.length; batch.checkpoints += g.checkpoints.length;
      result.imported += g.flows.length + g.checkpoints.length;
      result.books.push({ book_id: book.id, name: book.name, flows: g.flows.length, checkpoints: g.checkpoints.length, issues: g.issues.length });
    }
    B.put(dump, 'batches', batch);
    classify(dump, result.books.map(b => b.book_id), options);
    if (!prepared.archiveOnly) result.books.forEach(b => runQuality(dump, b.book_id, 'import'));
    return result;
  }
  function mappingItems(dump, bookId) {
    const A = deps().A, coa = rows(dump, 'coa', bookId), bank_accounts = rows(dump, 'bank_accounts', bookId);
    const index = (list, key) => {
      const grouped = new Map();
      for (const row of list) { const id=key(row); if(!grouped.has(id)) grouped.set(id,[]); grouped.get(id).push(row); }
      return grouped;
    };
    const accountKey = a=>JSON.stringify([text(a.entity), text(a.code)]);
    const cashKey = a=>JSON.stringify([A.cashKey(a.entity,a.bank,a.currency),text(a.cash_code??a.code)]);
    const coaIndex=index(coa,accountKey), cashIndex=index(bank_accounts,cashKey);
    return A.mappingRows({coa,bank_accounts}).map((r,i)=>{
      const cash=text(r.nature).toLowerCase()==='cash', ids=(cash?cashIndex.get(cashKey(r)):coaIndex.get(accountKey(r)))||[];
      return {...r,key:(cash?'cash:':'coa:')+ids.map(a=>a.id).join(',')+':'+i,record_ids:ids.map(a=>a.id),store:cash?'bank_accounts':'coa'};
    });
  }
  function changeMappings(dump, bookId, items, patch, remove) {
    const { B, A } = deps(), bookName=dump.stores.books.find(b=>same(b.id,bookId))?.name, touchedCodes = new Set();
    if(!bookName)throw new Error('请选择有效主体账套');
    const original={stores:{coa:rows(dump,'coa',bookId),bank_accounts:rows(dump,'bank_accounts',bookId),batches:dump.stores.batches}}, removed=new Set();
    const edited = (value, origins = []) => {
      const records = [value, ...origins].filter(Boolean), refs = records.flatMap(r => clone(r.source_refs || []));
      for (const record of records) if (record.import_batch_id != null && !refs.some(ref => same(ref.batch_id, record.import_batch_id))) {
        const batch = (original.stores.batches || []).find(b => same(b.id, record.import_batch_id));
        refs.push({ book_id: bookId, batch_id: record.import_batch_id, source_id: record.source_id || batch && batch.source_id || null,
          file_name: record.file_name || batch && batch.name || null, sheet_name: record.source_sheet || record.sheet_name || '', source_row: record.source_row == null ? null : record.source_row });
      }
      const next = { ...value }; delete next.import_batch_id;
      if (refs.length) next.source_refs = uniqueRefs(refs); else delete next.source_refs;
      return next;
    };
    for (const item of items) {
      const targets = rows(original, item.store, bookId).filter(r => item.record_ids.some(id => same(r.id, id)));
      if (!targets.length) throw new Error('所选映射已改变，请刷新后重试');
      targets.forEach(r => { const key = item.store + ':' + r.id; if (!removed.has(key)) { B.del(dump, item.store, r.id); removed.add(key); } });
      const next = { ...item, ...patch }, cash = text(next.nature).toLowerCase() === 'cash';
      touchedCodes.add(text(item.code));
      if (remove) continue;
      if (!text(next.code) || !text(next.name)) throw new Error('科目码和科目名称不能为空');
      const existing = rows(dump, 'coa', bookId).find(r => text(r.code) === text(next.code));
      B.put(dump, 'coa', edited({ ...(existing || {}), book_id: bookId, entity: bookName, code: text(next.code), name: text(next.name), nature: cash ? 'Cash' : text(next.nature), ...(cash ? {} : { bank: text(next.bank), currency: text(next.currency) }) }, targets));
      for (const mapping of rows(dump, 'bank_accounts', bookId).filter(r => text(r.cash_code) === text(next.code))) B.put(dump, 'bank_accounts', edited({ ...mapping, account_name: text(next.name) }, targets));
      if (cash) {
        const defaults = A.cashDefaults(next.bank, next.currency);
        if (!/^[A-Z][A-Z0-9]{0,5}$/.test(defaults.currency)) throw new Error('现金映射币种须为三位代码或合法占位码');
        B.put(dump, 'bank_accounts', edited({ book_id: bookId, entity: bookName, bank: defaults.bank, currency: defaults.currency, cash_code: text(next.code), account_name: text(next.name), nature: 'Cash', edited_at: new Date().toISOString() }, [existing, ...targets]));
      }
    }
    for (const code of touchedCodes) {
      const used = rows(dump, 'bank_accounts', bookId).some(r => text(r.cash_code) === code);
      const old = rows(dump, 'coa', bookId).filter(r => text(r.code) === code && text(r.nature).toLowerCase() === 'cash');
      if (!used) old.forEach(r => { if (remove) B.del(dump, 'coa', r.id); else B.put(dump, 'coa', edited({ ...r, nature: '' })); });
    }
    const normalized=A.normalizeBankMappings({coa:rows(dump,'coa',bookId),bank_accounts:rows(dump,'bank_accounts',bookId)});
    if (normalized.conflicts.length || normalized.accountNameConflicts.length) throw new Error([...normalized.conflicts, ...normalized.accountNameConflicts].map(c => c.msg).join('；'));
    return { changed: items.length };
  }
  function mergeBackup(candidate, incoming) {
    const { B } = deps(); B.validate(incoming);
    const bookIds = new Set((incoming.stores.books || []).map(b => String(b.id)));
    if (!bookIds.size) throw new Error('备份未包含可恢复的主体账套');
    if (scoped.some(name => (incoming.stores[name] || []).some(r => !r.book_id))) throw new Error('备份含未归属记录，请先在独立环境核对归属后恢复');
    const names = new Map((candidate.stores.books || []).map(b => [b.name, b.id]));
    for (const book of incoming.stores.books) if (names.has(book.name) && !same(names.get(book.name), book.id)) throw new Error('当前已有同名但不同ID的主体：' + book.name + '。请先核对主体身份，恢复未执行');
    for (const name of [...scoped, 'batch_books']) candidate.stores[name] = (candidate.stores[name] || []).filter(r => !bookIds.has(String(r.book_id)));
    candidate.stores.meta = candidate.stores.meta.filter(r => !r.book_id || !bookIds.has(String(r.book_id)));
    const maps = {};
    let nextId = Math.max(B.allocateId(candidate, 'flows'), Object.values(incoming.stores).flat().reduce((next, row) => typeof row.id === 'number' ? Math.max(next, row.id + 1) : next, 1));
    for (const name of [...scoped, 'batches', 'batch_books']) {
      maps[name] = new Map();
      for (const original of incoming.stores[name] || []) {
        if (!Number.isSafeInteger(nextId)) throw new Error('恢复记录ID已超出安全范围');
        maps[name].set(String(original.id), nextId++);
      }
    }
    const referenceStores = { flow_id: 'flows', source_flow_id: 'flows', voucher_id: 'vouchers', checkpoint_id: 'checkpoints',
      coa_id: 'coa', bank_account_id: 'bank_accounts', fx_id: 'fx', investment_id: 'investments',
      generation_rule_id: 'rules', quality_rule_id: 'quality_rules', run_id: 'quality_runs', batch_id: 'batches', import_batch_id: 'batches' };
    const arrayStores = { source_ids: 'flows', flow_ids: 'flows', voucher_ids: 'vouchers', checkpoint_ids: 'checkpoints', quality_rule_ids: 'quality_rules', run_ids: 'quality_runs' };
    const objectStore = value => ({ flow: 'flows', voucher: 'vouchers', checkpoint: 'checkpoints', rule: 'rules', generation_rule: 'rules', quality_rule: 'quality_rules', run: 'quality_runs', quality_run: 'quality_runs', issue: 'quality_issues', quality_issue: 'quality_issues' }[value] || (maps[value] ? value : null));
    const mapped = (target, value) => target && value != null && maps[target].has(String(value)) ? maps[target].get(String(value)) : value;
    const rewrite = (value, key, table, parent) => {
      // Snapshots are immutable evidence: their IDs describe the pre-restore objects.
      if (['snapshot', 'object_snapshot', 'rule_snapshot', 'rules_snapshot'].includes(key)) return clone(value);
      if (table==='flows'&&((key==='basis'&&parent?.route)||(key==='original'&&parent?.version===1))) return clone(value);
      if (Array.isArray(value)) return arrayStores[key] ? value.map(id => mapped(arrayStores[key], id)) : value.map(v => rewrite(v, undefined, table));
      if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, rewrite(v, k, table, value)]));
      let target = referenceStores[key];
      if (key === 'rule_id') target = /^quality_/.test(table || '') ? 'quality_rules' : 'rules';
      if (table==='flows'&&parent?.route&&key === 'peer_flow_id') target = 'flows';
      if (table==='flows'&&parent?.route&&key === 'business_event_id') target = 'meta';
      if (parent && ['object_id', 'target_id', 'id'].includes(key)) target = objectStore(parent.object_type || parent.target_type || parent.store || parent.type);
      return mapped(target, value);
    };
    for (const book of incoming.stores.books) B.put(candidate, 'books', clone(book));
    for (const source of incoming.stores.sources || []) {
      const old = (candidate.stores.sources || []).find(s => s.id === source.id);
      B.put(candidate, 'sources', old ? { ...old, names: [...new Set([old.name, ...(old.names || []), source.name, ...(source.names || [])])] } : clone(source));
    }
    for (const name of [...scoped, 'batches', 'batch_books']) for (const original of incoming.stores[name] || []) {
      const record = rewrite(original, undefined, name); record.id = maps[name].get(String(original.id));
      if (name === 'quality_runs') { if (record.status !== 'stale') record.original_status = record.status; record.status = 'stale'; }
      if (name === 'quality_issues') { record.status = 'historical'; record.reference_state = 'historical'; }
      B.put(candidate, name, record);
    }
    for (const item of incoming.stores.meta || []) if (item.book_id && bookIds.has(String(item.book_id))) {
      const record = item.key === 'source_gaps' ? clone(item) : rewrite(item, undefined, 'meta');
      if (record.key === 'source_gaps') record.id = 'source_gaps:' + record.book_id;
      else if (candidate.stores.meta.some(r => same(r.id, record.id))) delete record.id;
      B.put(candidate, 'meta', record);
    }
    return { restored: bookIds.size };
  }
  global.JEBookOps = { scoped, purposes, rows, projection, master, store, dateLocked, classify, refreshPairs, linkPair, unlinkPair, confirmGolden, goldenReady, hasImportedCash, generate, planImport, hasLockedBatchRows, partPurposes, matchesPurpose, activeImport, splitImportParts, clearImportData, applyImport, mappingItems, changeMappings, mergeBackup };
  if (typeof module !== 'undefined' && module.exports) module.exports = global.JEBookOps;
})(typeof window !== 'undefined' ? window : globalThis);


/* Formula workpaper for Microsoft 365. A frozen rule/pairing plan with live, local inputs. */
(function (global) {
  'use strict';
  const E = global.JEEngine, F = global.JEFormula;
  const S = { flows: '流水', coa: '科目', banks: '现金科目映射', fx: '月度汇率', inv: '投资参考', rules: '规则快照', ruleLines: '规则行快照', je: '公式JE', cp: '检查点', checks: '核对', sources: '来源定位', calc: '计算过程', base: '导出基线', qualityRules: '质量规则快照', quality: '质量检查快照', flowBase: '原始流水', jeCalc: '分录计算', checkCalc: '核对计算' };
  const FC = { id: 0, row: 1, entity: 2, bank: 3, acct: 4, date: 5, currency: 6, amount: 7, fx: 8, amount_rounded_override: 9, amount_usd_override: 10, description: 11, account_name: 12, project: 13, include: 14, amount_rounded: 15, amount_usd: 16, effective_fx: 17, source_id: 18, sheet_name: 19, source_row: 20, batch_id: 21, rule_code: 22, warning: 23, orig_cents: 24, usd_cents: 25, fx_source: 26 };
  const JC = { voucher: 0, line: 1, entity: 2, period: 3, date: 4, code: 5, account: 6, currency: 7, fx: 8, dr_orig: 9, cr_orig: 10, dr_usd: 11, cr_usd: 12, net_usd: 13, desc: 14, project: 15, dr_cr: 16, amount: 17, usd: 18, flow: 19, rule: 20, source: 21, status: 22, warning: 23 };
  const FIRST = 5;
  const TXT = v => v == null ? '' : String(v);
  const clone = v => JSON.parse(JSON.stringify(v));
  const q = v => '"' + TXT(v).replace(/"/g, '""') + '"';
  const col = n => { let s = ''; for (n++; n; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + (n - 1) % 26) + s; return s; };
  const ref = (sheet, c, row, abs) => "'" + sheet.replace(/'/g, "''") + "'!" + (abs ? '$' : '') + col(c) + (abs ? '$' : '') + row;
  const range = (sheet, c, n) => ref(sheet, c, FIRST, true) + ':' + '$' + col(c) + '$' + Math.max(FIRST, FIRST + n - 1);
  const roundJS = x => `FLOOR((${x})*100+0.5,1)/100`;
  const cents = x => `FLOOR((${x})*100+0.5,1)`;
  const key = args => args.map(a => `LEN(${a}&"")&":"&${a}`).join('&');
  const keyValue = args => args.map(a => TXT(a).length + ':' + TXT(a)).join('');
  const sum = args => args.length ? `SUM(${args.join(',')})` : '0';
  function failure(reason, detail) {
    const d = Object.assign({ reason }, detail || {});
    const err = new Error(`底稿无法生成：规则 ${d.rule_code || '—'} / ${d.field || '输入'}${d.line_index != null ? ' / 第' + (d.line_index + 1) + '行' : ''}：${reason}`);
    err.name = 'JEWorkpaperError'; err.diagnostics = [d]; return err;
  }
  function normalizeMaster(value) {
    const m = value || {};
    const out = { coa: {}, bank_accounts: m.bank_accounts || [], fx: {}, investments: m.investments || [] };
    if (Array.isArray(m.coa)) m.coa.forEach(r => { const arr = out.coa[r.entity] || (out.coa[r.entity] = []); if (Array.isArray(r.accounts)) arr.push(...r.accounts); else arr.push(r); });
    else out.coa = m.coa || {};
    if (Array.isArray(m.fx)) m.fx.forEach(r => { const k = r.key || `${r.month}|${r.ccy || r.currency}`; if (Array.isArray(r.rates)) out.fx[k] = r.rates; else (out.fx[k] || (out.fx[k] = [])).push(r.rate); });
    else out.fx = m.fx || {};
    return out;
  }
  function fromDump(dump) {
    const stores = dump && dump.stores ? dump.stores : dump || {};
    return { state: stores, master: normalizeMaster(stores) };
  }
  const BOOK_STORES = ['flows', 'checkpoints', 'vouchers', 'rules', 'coa', 'bank_accounts', 'fx', 'investments', 'quality_rules', 'quality_runs', 'quality_issues'];
  const MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  // Only reference fields are followed. Never infer book ownership from a mutable entity/name.
  function references(value, sourceIds, batchIds) {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) { value.forEach(v => references(v, sourceIds, batchIds)); return; }
    for (const [k, v] of Object.entries(value)) {
      if (k === 'source_id' && v != null && v !== '') sourceIds.add(TXT(v));
      else if ((k === 'batch_id' || k === 'import_batch_id') && v != null && v !== '') batchIds.add(TXT(v));
      else if (k === 'batch_ids' && Array.isArray(v)) v.forEach(id => batchIds.add(TXT(id)));
      else if (v && typeof v === 'object') references(v, sourceIds, batchIds);
    }
  }
  function metaBook(row) { return row && (row.book_id != null ? TXT(row.book_id) : row.value && typeof row.value === 'object' && row.value.book_id != null ? TXT(row.value.book_id) : ''); }
  function portableMeta(row) {
    if (!row || /^(migration_v\d+|migration_backup.*|schema_v\d+)$/.test(TXT(row.id || row.key))) return false;
    const snapshot = value => value && typeof value === 'object' && Object.entries(value).some(([k, v]) => k === 'content_b64' || ((k === 'dump' || k === 'stores') && v && typeof v === 'object') || snapshot(v));
    return !snapshot(row);
  }
  function planBooks(dump, options) {
    options = options || {};
    const stores = dump && dump.stores ? dump.stores : dump || {}, hasBooks = Array.isArray(stores.books);
    const excelMode = options.excelMode || 'separate';
    if (!['separate', 'combined'].includes(excelMode)) throw failure('Excel模式必须是separate或combined', { field: 'excelMode' });
    const allBooks = hasBooks ? stores.books : [{ id: 'legacy', name: '历史账套' }], seen = new Set();
    for (const b of allBooks) {
      if (!b || typeof b.id !== 'string' || !b.id || seen.has(b.id)) throw failure('主体ID缺失或重复', { field: 'books.id' });
      seen.add(b.id);
    }
    if (options.bookIds != null && !Array.isArray(options.bookIds)) throw failure('bookIds必须是数组', { field: 'bookIds' });
    const ids = options.bookIds == null ? allBooks.map(b => b.id) : options.bookIds;
    if (!ids.length) throw failure('请至少选择一个主体', { field: 'bookIds' });
    for (const id of ids) if (typeof id !== 'string' || !seen.has(id)) throw failure('所选主体不存在', { field: 'bookIds', book_id: id });
    const selected = new Set(ids), order = [...seen].sort(), warnings = [];
    const books = allBooks.filter(b => selected.has(b.id)).sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id)).map(book => {
      const state = hasBooks ? Object.fromEntries(BOOK_STORES.map(k => [k, (stores[k] || []).filter(r => TXT(r.book_id) === book.id)])) : { ...stores };
      const links = hasBooks ? (stores.batch_books || []).filter(r => TXT(r.book_id) === book.id) : stores.batch_books || [];
      const meta = hasBooks ? (stores.meta || []).filter(r => metaBook(r) === book.id && portableMeta(r)) : stores.meta || [];
      const sourceIds = new Set(), batchIds = new Set();
      references([Object.fromEntries(BOOK_STORES.map(k => [k, state[k] || []])), links, meta], sourceIds, batchIds);
      // All historical links, including inactive settings links, are dependencies.
      let changed = true;
      while (changed) {
        const size = sourceIds.size + batchIds.size;
        for (const b of stores.batches || []) if (batchIds.has(TXT(b.id))) references(b, sourceIds, batchIds);
        changed = size !== sourceIds.size + batchIds.size;
      }
      state.batch_books = links; state.meta = meta;
      state.batches = hasBooks ? (stores.batches || []).filter(r => batchIds.has(TXT(r.id))) : stores.batches || [];
      state.sources = hasBooks ? (stores.sources || []).filter(r => sourceIds.has(TXT(r.id || r.sha256))) : stores.sources || [];
      // Check the complete global row population BEFORE narrowing to this book.
      for (const v of state.vouchers || []) {
        const stable = Array.isArray(v.source_ids) && v.source_ids.length || Array.isArray(v.source_refs) && v.source_refs.length && v.source_refs.every(r => r.flow_id != null);
        if (!stable) for (const n of v.source_rows || []) {
          const found = (stores.flows || []).filter(f => f.row === n);
          if (found.length !== 1) throw failure('历史JE来源行号不能在完整数据中唯一定位', { field: 'source_rows', voucher_id: v.id, book_id: book.id });
          if (hasBooks && TXT(found[0].book_id) !== book.id) throw failure('历史JE来源流水属于另一主体', { field: 'source_rows', voucher_id: v.id, book_id: book.id });
        }
      }
      const prefix = 'E' + String(order.indexOf(book.id) + 1).padStart(3, '0') + '_';
      const sheets = Object.fromEntries(Object.entries(S).map(([k, name]) => [k, excelMode === 'combined' ? prefix + name : name]));
      return { id: book.id, name: TXT(book.name || book.id), prefix, sheets, state, master: normalizeMaster(state), sourceIds: [...sourceIds], batchIds: [...batchIds] };
    });
    if (hasBooks) for (const k of BOOK_STORES) {
      const count = (stores[k] || []).filter(r => !seen.has(TXT(r.book_id))).length;
      if (count) warnings.push({ code: 'unassigned_records', record_type: k, count, message: '存在主体归属不明的记录，未猜测归属或并入所选主体。' });
    }
    return { books, bookIds: books.map(b => b.id), allBooks, excelMode, warnings, legacy: !hasBooks };
  }
  function qualityModule() { return global.JEQuality || (typeof module !== 'undefined' && module.exports ? require('./quality.js') : null); }
  function qualitySnapshot(dump, bookId) {
    const stores = dump && dump.stores ? dump.stores : dump || {}, Q = qualityModule();
    const rules = (stores.quality_rules || []).filter(r => bookId == null || TXT(r.book_id) === TXT(bookId));
    const canVerify = bookId != null && Array.isArray(stores.books) && Q && typeof Q.latest === 'function' && typeof Q.fingerprint === 'function';
    if (canVerify) return { ...clone(Q.latest(dump.stores ? dump : { stores }, bookId)), rules: clone(rules), current_fingerprint: Q.fingerprint(dump.stores ? dump : { stores }, bookId), verification: 'verified_at_export' };
    const runs = (stores.quality_runs || []).filter(r => bookId == null || TXT(r.book_id) === TXT(bookId)), run = runs[runs.length - 1] || null;
    return { rules: clone(rules), run: run && clone(run), issues: clone(run ? (stores.quality_issues || []).filter(i => TXT(i.run_id) === TXT(run.id) && (bookId == null || TXT(i.book_id) === TXT(bookId))) : []), checks: clone(run && run.checks || []), stale: run ? null : false, summary: run ? { ...clone(run.summary || {}), pass: null } : { status: 'unexecuted', pass: null }, current_fingerprint: null, verification: run ? 'unverified' : 'not_run' };
  }
  function makeSheet(wb, X, name, headers, note) {
    const ws = { '!ref': `A1:${col(Math.max(1, headers.length) - 1)}4`, '!merges': [{ s: { r: 0, c: 0 }, e: { r: 0, c: Math.max(1, headers.length) - 1 } }], '!cols': headers.map(() => ({ wch: 18 })), '!rows': [{ hpt: 30 }, { hpt: 32 }, { hpt: 8 }, { hpt: 30 }], _styles: {}, _statusCells: [], _name: name, _last: 4 };
    ws.A1 = { t: 's', v: name }; ws._styles.A1 = 7;
    ws.A2 = { t: 's', v: note || '' }; ws._styles.A2 = 1;
    ws['!merges'].push({ s: { r: 1, c: 0 }, e: { r: 1, c: Math.max(1, headers.length) - 1 } });
    headers.forEach((h, c) => { const a = col(c) + '4'; ws[a] = { t: 's', v: h }; ws._styles[a] = 6; });
    X.utils.book_append_sheet(wb, ws, name);
    return ws;
  }
  function put(ws, c, row, v, formula, role, format) {
    const a = col(c) + row;
    const cell = { t: typeof v === 'number' ? 'n' : typeof v === 'boolean' ? 'b' : 's', v: v == null ? '' : v };
    if (typeof v === 'number' && !isFinite(v)) throw failure('计算结果不是有限数值', { field: a });
    if (formula) {
      if (formula.length > 8192) throw failure('Excel 公式超过 8192 字符', { field: ws._name + '!' + a });
      cell.f = formula;
    }
    if (role === 'warning' && formula && ws._sheetType === 'checks' && c === 8) {
      role = 'formula'; ws._statusCells.push(a);
    }
    const base = { static: 1, input: 2, formula: 3, cross: 4, warning: 5 }[role || (formula ? 'cross' : 'static')];
    const fmt = format === 'date' ? 1 : format === 'amount' ? 2 : format === 'rate' ? 3 : 0;
    const style = fmt ? 8 + (fmt - 1) * 4 + ({ static: 0, input: 1, formula: 2, cross: 3 }[role] || 0) : base;
    cell.s = { font: { name: 'Aptos', sz: 11, color: { rgb: role === 'input' ? '0000FF' : role === 'cross' ? '008000' : role === 'warning' ? 'FF0000' : '000000' } } };
    if (format === 'amount') cell.z = '#,##0.00';
    if (format === 'date') cell.z = 'yyyy-mm-dd';
    if (format === 'rate') cell.z = '0.00000000';
    ws[a] = cell; ws._styles[a] = style; ws._last = Math.max(ws._last, row);
    return cell;
  }
  function link(ws, c, row, target, tooltip) { const cell = ws[col(c) + row]; if (cell) cell.l = { Target: target, Tooltip: tooltip || '查看来源位置' }; }
  function finishSheet(ws, headers, filter) {
    ws['!ref'] = `A1:${col(headers - 1)}${ws._last}`;
    if (filter && ws._last >= FIRST) ws['!autofilter'] = { ref: `A4:${col(headers - 1)}${ws._last}` };
  }
  function serialize(wb, X, Z, options) {
    const style = global.JEExcelStyle || (typeof module !== 'undefined' && module.exports ? require('./excel_style.js') : null);
    if (!style) throw failure('缺少JEExcelStyle公共样式模块');
    return style.write(wb, { XLSX: X, kind: 'workpaper', at: options && options.at, recalculate: true });
  }
  function build(state, masterArg, options) {
    options = options || {};
    const X = options.XLSX || global.XLSX, Z = global.JEZip;
    if (!X || !Z || !E || !F) throw failure('缺少 XLSX / JEZip / JEEngine / JEFormula 模块');
    const st = state && state.stores ? state.stores : state || {}, bankWindow = options.bankWindow;
    if (Array.isArray(st.books)) {
      const result = buildBooks(state, options);
      if (result.workbooks.length !== 1) throw failure('多主体请使用buildBooks及其下载结果', { field: 'books' });
      return result.workbooks[0];
    }
    const master = normalizeMaster(masterArg || st), S = Object.assign({}, api.sheets, options.sheetNames || {});
    const flows = st.flows || [], cps = st.checkpoints || [], vouchers = st.vouchers || [], rules = st.rules || [], sources = options.sources || st.sources || [];
    const mapping = global.JEAccountMapping || (typeof module !== 'undefined' && module.exports ? require('./account_mapping.js') : null);
    if (!mapping) throw failure('缺少JEAccountMapping科目映射模块');
    const cashMappings = mapping.normalizeBankMappings(master);
    const mappingConflicts = [...cashMappings.conflicts, ...(cashMappings.accountNameConflicts || [])];
    if (mappingConflicts.length) throw failure(mappingConflicts[0].msg || mappingConflicts[0].message || '现金科目映射存在冲突', { field: 'cash_mapping', conflicts: mappingConflicts });
    const bankRows = cashMappings.rows, bankN = bankRows.length;
    const mi = E.buildMasterIndex(master), warnings = cashMappings.warnings.map(w => ({ ...w, code: 'cash_mapping_default', message: w.msg || w.message || 'Cash缺Bank/Currency，已默认TBD/USD。' })), wb = X.utils.book_new();
    const at = options.at || new Date().toISOString();
    wb.Props = { Title: '会计公式底稿', Author: 'je-engine', CreatedDate: new Date(at) };
    const ws = {}, sizes = {}, locations = { sheets: S, flowColumns: FC, jeColumns: JC, flows: {}, checkpoints: {}, je: [], reconciliation: [], warnings: null };
    const hiddenSheets = new Set(['base', 'calc', 'jeCalc', 'checkCalc']);
    const rawSheets = new Set(['flowBase', 'sources', 'coa', 'banks', 'fx', 'inv', 'cp', 'rules', 'ruleLines', 'base', 'qualityRules']);
    const validationSheets = new Set(['checks', 'checkCalc', 'quality']);
    const fillSheets = new Set(['flows', 'coa', 'banks', 'fx', 'inv', 'rules', 'ruleLines', 'je', 'cp', 'checks']);
    const mk = (k, h, note) => {
      ws[k] = makeSheet(wb, X, S[k], h, note); sizes[k] = h.length;
      ws[k]._sheetType = k;
      ws[k]._excelOptions = { sheetType: k, headerRow: 4, workpaper: true, profile: ({ flows: 'cash', coa: 'coa', banks: 'bank', inv: 'investment', je: 'je' })[k] || 'orange', hidden: hiddenSheets.has(k), autoFilter: !hiddenSheets.has(k), protect: true, fillFormulas: fillSheets.has(k),
        tab: rawSheets.has(k) ? 'raw' : validationSheets.has(k) ? 'validation' : 'processed', book_id: options.book && options.book.id,
        bannerColumns: k === 'je' ? 14 : undefined,
        columns: k === 'fx' ? { 2: { indent: 1 }, 3: { indent: 1 } } : undefined };
      if (options.book) ws[k].A1.v = options.book.name + ' · ' + api.sheets[k];
      return ws[k];
    };
    mk('flows', ['流水ID', '工具行号', '主体', '银行', '账号', '日期', '币种', '原始金额（可改）', '行内FX（可改）', '取整金额手工覆盖', 'USD手工覆盖', '摘要（可改）', '业务类型（固定）', '项目（可改）', '导出时勾选', '有效原币', '有效USD', '重算使用FX', '来源ID', '来源工作表', '来源行', '批次ID', '已确认规则', '重生成提示', '原币分值', 'USD分值', '汇率来源', '基线索引'], '保持行数、ID、主体、银行、账号、日期、币种、分类及配对不变。改分类/配对/增删行须回工具重新生成。金额单位为各行币种 / USD。');
    mk('coa', ['主体', '科目码', '科目名（可改）', '双键', '名称检查', '标准科目名'], '科目名在本表修改，现金科目映射及JE名称同步。主体+科目码同码异名会报警并阻止名称查找。');
    mk('banks', ['主体', '银行', '币种', '现金科目（可改）', '科目名（联动科目表）', 'Nature', '三字段键', '映射检查', '默认值提示', '目标键', '标准主体', '标准银行', '标准币种', '标准科目'], '仅以Entity+bank+Currency查找现金科目及名称；账号仅保留在流水/检查点用于来源和分账号余额核对。Cash缺Bank/Currency默认TBD/USD并提示，无跨币种回退；同三键异科目或异名会阻断。名称在科目表修改。');
    mk('fx', ['月份', '币种', '汇率（可改）', '月度键'], '原币÷FX=USD；金额投影仅使用该月唯一非零汇率；规则FXRATE按该月最后汇率。');
    mk('inv', ['名称', '实体', 'Deal', '返回值', '名称键'], '规则 INVEST 返回 entity / deal / name 的首个非空值。');
    mk('rules', ['快照ID', '规则代码', '名称', '匹配表达式', '方向', '微小金额政策', '配对模式', '分组表达式', '差额科目（可改）', '动作', '结构警告', '表达式版本', '检查索引'], '规则与配对冻结。只允许差额科目映射调整；改变表达式需回工具重新生成。');
    mk('ruleLines', ['快照ID', '规则代码', '行号', '借贷约定', '科目表达式', '科目映射（可改）', 'USD表达式', '原币表达式', '币种表达式', '摘要表达式', '项目表达式', '结构警告', '检查索引'], '科目映射非空优先于科目表达式。表达式按导出时AST编译；修改表达式文本会报警。');
    const jeHeaders = ['JE编号', '行号', '主体', '期间', '日期', '科目码', '科目名', '币种', 'FX', '借 Dr 原币', '贷 Cr 原币', '借 Dr USD', '贷 Cr USD', 'USD净额', '摘要', '项目', '方向', '原币金额', 'USD金额', '流水ID', '规则代码', '来源定位', '状态快照', '重生成提示'];
    mk('je', [...jeHeaders, '计算索引'], '零差额预留行不入账。');
    mk('jeCalc', jeHeaders, '原凭证规则、历史凭证及已确认的配对计算。');
    const journal = ws.jeCalc, journalRef = (c, r) => ref(S.jeCalc, c, r);
    mk('cp', ['检查点ID', '主体', '银行', '账号', '币种', '日期', '类型', '银行余额（可改）', '来源定位', '结构警告', '检查索引'], '期初缺失的区间不执行勾稽；不得将缺失期初当作0。期末检查后下一段使用该银行余额起算。');
    const checkHeaders = ['核对类别', '项目', '期初', '收入', '支出', '应有余额 / 借方', '银行余额 / 贷方', '差额（银行-应有）', '状态', '来源 / JE定位'];
    mk('checks', [...checkHeaders, '计算索引'], bankWindow ? '期间 '+bankWindow.start+' 至 '+bankWindow.end+'；按来源账号核对，未执行差额留空。' : '未执行区间差额留空。');
    mk('checkCalc', checkHeaders, '导出范围内的银行区间、借贷及结构检查。');
    const checking = ws.checkCalc;
    mk('flowBase', ['流水ID', '原表金额', '原表行内FX', '原表取整金额', '原表USD', '来源ID', '来源工作表', '来源行', '批次ID', '结构检查'], '导出时的导入基线与来源。');
    mk('sources', ['来源类型', '记录ID', '来源ID', '原文件名', '工作表', '原始行', '批次', '原件状态', '原件定位', '本簿位置'], '资产包与本簿同目录解压后可打开原件；历史未归档原件如实显示缺失。');
    mk('calc', ['计算ID', '流水ID', '规则', '字段', '节点', '结果'], 'F.parse AST逐节点发射为真Excel公式，可追溯，不以缓存替代公式。');
    mk('base', ['区块', '记录ID', '字段', '导出值'], '导出时结构与金额基线；用于提示重生成并保留原导入USD/取整值。');
    mk('qualityRules', ['质量规则ID', '规则代码', '名称', '检查对象', '严重级别', '启用', '阻止生成', '触发条件', '消息', '规则版本', '表达式版本'], '已保存质量规则的只读快照；质量规则ID独立于JE生成规则ID。修改规则须回工具保存并重新检查。');
    mk('quality', ['记录类型', '运行ID', '质量规则ID', '检查代码', '检查对象', '级别', '执行状态', '通过状态', '阻止生成', '消息 / 说明', '流水ID', 'JE ID', '来源定位', '检查时间', '检查数据指纹', '导出时过期状态'], '程序质量检查的只读快照；未执行、失败或过期如实列示。Excel金额/借贷公式继续联动，但编辑本簿不会自动运行全部程序质量检查，须回工具重新检查。');
    const hideColumns = (sheet, columns) => columns.forEach(c => { sheet['!cols'][c].hidden = true; });
    hideColumns(ws.banks, [10, 11, 12, 13]);
    hideColumns(ws.flows, [27]);
    hideColumns(ws.flowBase, [9]);
    hideColumns(ws.je, [24]);
    hideColumns(ws.checks, [10]);
    hideColumns(ws.rules, [12]);
    hideColumns(ws.ruleLines, [12]);
    hideColumns(ws.cp, [10]);
    // The original rule and check calculations keep their frozen bindings. Result
    // columns take their input from the current row's immutable index.
    function projectRows(target, staged, n, pointer, columns, useFormula) {
      for (let i = 0; i < n; i++) {
        const row = FIRST + i, index = '$' + col(pointer) + row;
        put(target, pointer, row, i + 1);
        for (let c = 0; c < columns; c++) {
          const address = col(c) + row, old = staged[address];
          if (useFormula(c)) {
            const v = 'INDEX(' + range(staged._name, c, n) + ',' + index + ')';
            const formula = 'IF(' + index + '="","",IF(ISBLANK(' + v + '),"",' + v + '))';
            const cell = put(target, c, row, old?.v, formula, target === ws.checks && c === 8 ? 'warning' : 'cross');
            if (old?.z) cell.z = old.z;
            if (old?.l) cell.l = old.l;
          } else if (old) {
            target[address] = { ...old }; target._styles[address] = staged._styles[address];
            target._last = Math.max(target._last, row);
          }
        }
      }
    }
    const quality = options.qualitySnapshot || qualitySnapshot({ stores: st }, options.book && options.book.id);
    let br = FIRST, cr = FIRST;
    const baseline = (kind, id, field, value) => { const r = br++; [kind, TXT(id), field, value == null ? '' : value].forEach((v, c) => put(ws.base, c, r, v)); return ref(S.base, 3, r, true); };
    const WHITE = ' \t\r\n\v\f\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';
    put(ws.calc, 0, cr, 'TRIM空白集'); put(ws.calc, 5, cr, WHITE); const whiteRef = ref(S.calc, 5, cr++, true);
    const trimFormula = a => { const p = `ROW($A$1:INDEX($A:$A,MAX(1,LEN(${a}))))`; const nonwhite = `ISERROR(FIND(MID(${a},${p},1),${whiteRef}))`; const first = `_xlfn.AGGREGATE(15,6,${p}/(${nonwhite}),1)`, last = `_xlfn.AGGREGATE(14,6,${p}/(${nonwhite}),1)`; return `IFERROR(MID(${a},${first},${last}-${first}+1),"")`; };
    const calc = (flowId, rule, field, label, value, formula, role) => { const r = cr++; [r - FIRST, TXT(flowId), rule, field, label].forEach((v, c) => put(ws.calc, c, r, v)); put(ws.calc, 5, r, value, formula, role || (formula ? 'formula' : 'static')); return ref(S.calc, 5, r, true); };
    const guardCell = (sheet, output, row, pointer, id, kind, formula) => {
      const calcRow = cr;
      calc(id, '', kind, '结构检查', '', formula);
      const local = '$' + col(pointer) + row;
      put(sheet, pointer, row, calcRow);
      put(sheet, output, row, '', 'IF('+local+'="","",INDEX('+ref(S.calc,5,1,true)+':$F$1048576,'+local+'))', 'warning');
    };
    let coaN = 0;
    const coaNames = new Map();
    Object.entries(master.coa).forEach(([ent, arr]) => arr.forEach(a => {
      const r = FIRST + coaN++, entity = TXT(ent).trim(), code = TXT(a.code).trim(), name = TXT(a.name).trim();
      [entity, code, name].forEach((v, c) => put(ws.coa, c, r, v, null, c === 2 ? 'input' : 'static'));
      put(ws.coa, 3, r, keyValue([entity, code]), key([trimFormula(ref(S.coa, 0, r) + '&""'), trimFormula(ref(S.coa, 1, r) + '&""')]), 'formula');
      put(ws.coa, 5, r, name, trimFormula(ref(S.coa, 2, r) + '&""'), 'formula');
      coaNames.set(keyValue([entity, code]), name);
    }));
    const coaKeys = range(S.coa, 3, coaN), coaVals = range(S.coa, 5, coaN), coaStatus = range(S.coa, 4, coaN);
    const matches = (keys, k) => `SUMPRODUCT(--EXACT(${keys},${k}))`;
    const firstMatch = (k, keys, vals) => `INDEX(${vals},MATCH(1,INDEX(--EXACT(${keys},${k}),0),0))`;
    for (let i = 0; i < coaN; i++) {
      const r = FIRST + i;
      put(ws.coa, 4, r, '', `IF(SUMPRODUCT(--EXACT(${coaKeys},D${r}),--NOT(EXACT(${coaVals},F${r})))>0,"主体+科目码名称冲突","")`, 'warning');
    }
    const accountNameFormula = (entity, code, missing) => {
      const k = key([entity, code]);
      return `IF(${matches(coaKeys, k)}=0,${missing || '""'},IF(SUMPRODUCT(--EXACT(${coaKeys},${k}),--(${coaStatus}<>""))>0,NA(),${firstMatch(k, coaKeys, coaVals)}))`;
    };
    const bankKeys = range(S.banks, 6, bankN), bankCodes = range(S.banks, 3, bankN), bankStatus = range(S.banks, 7, bankN), bankTargets = range(S.banks, 9, bankN);
    const bankCountOK = `COUNTA('${S.banks}'!A5:A1048576)=${bankN}`;
    bankRows.forEach((b, i) => {
      const r = FIRST + i, code = TXT(b.cash_code == null ? b.code : b.cash_code), name = coaNames.get(keyValue([b.entity, code])) || '';
      [b.entity, b.bank, b.currency, code].forEach((v, c) => put(ws.banks, c, r, v, null, 'input'));
      [b.entity, b.bank, b.currency, code].forEach((v, c) => put(ws.banks, 10 + c, r, v, trimFormula(col(c) + r + '&""'), 'formula'));
      const [en, bn, cn, normalizedCode] = ['K','L','M','N'].map(c => '$' + c + r);
      const norm = [en, bn, cn];
      put(ws.banks, 4, r, name, accountNameFormula(norm[0], normalizedCode), 'cross');
      put(ws.banks, 5, r, 'Cash');
      const bank = `IF(${norm[1]}="","TBD",${norm[1]})`, currency = `IF(${norm[2]}="","USD",UPPER(${norm[2]}))`;
      put(ws.banks, 6, r, keyValue([b.entity, b.bank, b.currency]), key([norm[0], bank, currency]), 'formula');
      put(ws.banks, 9, r, keyValue([code, name]), key([trimFormula(ref(S.banks, 3, r) + '&""'), trimFormula(ref(S.banks, 4, r) + '&""')]), 'formula');
      // Same mapping grammar as JEAccountMapping: ^[A-Z][A-Z0-9]{0,5}$. Flows remain ISO-style three letters.
      const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', chars = letters + '0123456789';
      const invalid = `OR(${norm[0]}="",LEN(${trimFormula('D' + r + '&""')})=0,LOWER(${trimFormula('F' + r + '&""')})<>"cash",LEN(${currency})<1,LEN(${currency})>6,ISERROR(FIND(LEFT(${currency},1),"${letters}")),SUMPRODUCT(--ISNUMBER(FIND(MID(${currency},ROW($A$1:$A$6),1),"${chars}")),--(ROW($A$1:$A$6)<=LEN(${currency})))<>LEN(${currency}))`;
      const nameMismatch = `NOT(EXACT(${trimFormula('E' + r + '&""')},${accountNameFormula(norm[0], normalizedCode)}))`;
      put(ws.banks, 7, r, '', `IFERROR(IF(${invalid},"现金映射无效，检查主体/科目码/币种/Nature",IF(SUMPRODUCT(--EXACT(${bankKeys},G${r}),--NOT(EXACT(${bankTargets},J${r})))>0,"三键冲突：现金科目或科目名不一致",IF(${nameMismatch},"科目名称与科目表冲突",""))),"现金映射或科目名称冲突")`, 'warning');
      put(ws.banks, 8, r, '', `IF(${norm[1]}="","Cash缺Bank，默认TBD；","")&IF(${norm[2]}="","Cash缺Currency，默认USD","")`, 'warning');
    });
    let fxN = 0;
    Object.entries(master.fx).forEach(([k, rates]) => { const atBar = k.lastIndexOf('|'), month = k.slice(0, atBar), ccy = k.slice(atBar + 1); (rates || []).forEach(rate => { const r = FIRST + fxN++; put(ws.fx, 0, r, month); put(ws.fx, 1, r, ccy); put(ws.fx, 2, r, Number(rate), null, 'input', 'rate'); put(ws.fx, 3, r, k, ref(S.fx, 0, r) + '&"|"&' + ref(S.fx, 1, r), 'formula'); }); });
    if (!fxN) ws.fx.A2.v = '未配置月度参考汇率；可采用流水行内FX（USD缺省1）。需要月度参考汇率时请先配置。';
    if (!master.investments.length) ws.inv.A2.v = '未配置投资映射；未使用 INVEST 的规则不受影响，需要 INVEST 映射时请先配置。';
    master.investments.forEach((v, i) => { const r = FIRST + i; [v.name || '', v.entity || '', v.deal || ''].forEach((a, c) => put(ws.inv, c, r, a, null, 'input')); put(ws.inv, 3, r, v.entity || v.deal || v.name || '', `IF(B${r}<>"",B${r},IF(C${r}<>"",C${r},A${r}))`, 'formula'); put(ws.inv, 4, r, TXT(v.name).trim().toLowerCase(), `LOWER(${trimFormula('A' + r)})`, 'formula'); });
    const lookupLast = (k, keys, vals) => `LOOKUP(2,1/(${keys}=${k}),${vals})`;
    const fxKeys = range(S.fx, 3, fxN), fxRates = range(S.fx, 2, fxN);
    const exportSummaries = global.JESummary?.create({ stores: { ...st, books: options.book ? [options.book] : (st.books || []) } });
    const flowMap = new Map(), rawMap = new Map(), flowRows = new Map(), flowGuard = new Map();
    flows.forEach((f, i) => {
      const id = f.id == null ? '@row:' + f.row + ':' + i : TXT(f.id), row = FIRST + i;
      if (flowMap.has(id)) throw failure('流水ID重复', { field: 'flows.id', flow_id: id });
      const p = E.projectAmounts ? E.projectAmounts(f, master) : f;
      flowMap.set(id, p); rawMap.set(id, f); flowRows.set(id, row); locations.flows[id] = { row, sheet: S.flows };
      const fr = k => '$' + col(FC[k]) + row;
      const input = f.amount_inputs || { amount: f.amount, fx: f.fx, amount_rounded: f.amount_rounded, amount_usd: f.amount_usd };
      [id, input.amount, input.fx, input.amount_rounded, input.amount_usd, f.source_id, f.sheet_name, f.source_row, f.batch_id].forEach((v, c) => put(ws.flowBase, c, row, v, null, 'static', c === 2 ? 'rate' : [1,3,4].includes(c) ? 'amount' : undefined));
      const index = '$AB' + row;
      put(ws.flows, 27, row, i + 1);
      const base = c => 'INDEX(' + range(S.flowBase, c, flows.length) + ',' + index + ')';
      const [baseAmt, baseFx, baseOrig, baseUsd] = [1,2,3,4].map(base);
      const sameInput = (a, b) => `OR(AND(LEN(TRIM(${a}&""))=0,LEN(TRIM(${b}&""))=0),AND(LEN(TRIM(${a}&""))>0,LEN(TRIM(${b}&""))>0,IFERROR(VALUE(${a}),"#invalid")=IFERROR(VALUE(${b}),"#invalid")))`;
      const changed = `NOT(AND(${sameInput(fr('amount'), baseAmt)},${sameInput(fr('fx'), baseFx)}))`;
      const monthly = `TEXT(${fr('date')},"yyyy-mm")&"|"&${fr('currency')}`;
      const fallback = `IF(${fr('currency')}="USD",1,NA())`;
      const monthRate = fxN ? `IF(COUNTIF(${fxKeys},${monthly})=1,IF(${lookupLast(monthly, fxKeys, fxRates)}<>0,${lookupLast(monthly, fxKeys, fxRates)},${fallback}),${fallback})` : fallback;
      const effFx = `IF(AND(ISNUMBER(${fr('fx')}),${fr('fx')}<>0),${fr('fx')},${monthRate})`;
      const rounded = `IF(${fr('amount_rounded_override')}<>"",${fr('amount_rounded_override')},IF(${changed},${roundJS(fr('amount'))},${baseOrig}))`;
      const usd = `IF(${fr('amount_usd_override')}<>"",${fr('amount_usd_override')},IF(${changed},${roundJS(fr('amount') + '/' + fr('effective_fx'))},${baseUsd}))`;
      const staticVals = { id, row: f.row, entity: f.entity, bank: f.bank, acct: TXT(f.acct), date: E.isoToSerial(f.date), currency: f.currency, amount: f.amount, fx: f.fx, amount_rounded_override: f.amount_rounded_override, amount_usd_override: f.amount_usd_override, description: f.description || '', account_name: f.account_name || '', project: f.project || '', include: f.include === true ? 1 : 0, source_id: f.source_id || '', sheet_name: f.sheet_name || '', source_row: f.source_row == null ? '' : f.source_row, batch_id: f.batch_id == null ? '' : TXT(f.batch_id), rule_code: f.rule_code || '' };
      const editable = new Set(['amount', 'fx', 'amount_rounded_override', 'amount_usd_override', 'description', 'project']);
      Object.entries(staticVals).forEach(([k, v]) => put(ws.flows, FC[k], row, v, null, editable.has(k) ? 'input' : 'static', k === 'date' ? 'date' : ['amount', 'amount_rounded_override', 'amount_usd_override'].includes(k) ? 'amount' : k === 'fx' ? 'rate' : undefined));
      put(ws.flows, FC.amount_rounded, row, p.amount_rounded, rounded, 'formula', 'amount');
      put(ws.flows, FC.amount_usd, row, p.amount_usd, usd, 'formula', 'amount');
      const fxModel = E.amountModel ? E.amountModel(f, master) : null;
      // No FX is required until raw inputs change. Display an empty rate rather than a false rate of 0.
      put(ws.flows, FC.effective_fx, row, fxModel && fxModel.effectiveFx != null ? fxModel.effectiveFx : p.fx || (f.currency === 'USD' ? 1 : ''), `IFERROR(${effFx},"")`, 'formula', 'rate');
      const monthlyValid = fxN ? `IFERROR(AND(COUNTIF(${fxKeys},${monthly})=1,ISNUMBER(${lookupLast(monthly, fxKeys, fxRates)}),${lookupLast(monthly, fxKeys, fxRates)}<>0),FALSE)` : 'FALSE';
      put(ws.flows, FC.fx_source, row, fxModel && fxModel.fxSource || '', `IF(AND(ISNUMBER(${fr('fx')}),${fr('fx')}<>0),"row",IF(${monthlyValid},"monthly",IF(${fr('currency')}="USD","usd","")))`, 'formula');
      put(ws.flows, FC.orig_cents, row, E.toCents(p.amount_rounded != null ? p.amount_rounded : p.amount), cents(`IF(${fr('amount_rounded')}="",${fr('amount')},${fr('amount_rounded')})`), 'formula');
      put(ws.flows, FC.usd_cents, row, p.amount_usd==null?'':E.toCents(p.amount_usd), 'IF('+fr('amount_usd')+'="","",'+cents(fr('amount_usd'))+')', 'formula');
      const tests = ['id', 'row', 'entity', 'bank', 'acct', 'date', 'currency', 'account_name', 'include', 'source_id', 'sheet_name', 'source_row', 'batch_id', 'rule_code'].map(k => `${ref(S.flows, FC[k], row, true)}=${baseline('流水结构', id, k, staticVals[k])}`);
      flowGuard.set(id, tests);
      if (!f.amount_inputs) warnings.push({ code: 'legacy_amount_baseline', flow_id: id, message: '历史流水未存导入金额基线；本簿以导出时金额为编辑基线。' });
    });
    const rulePlans = [], plansByJSON = new Map();
    function planFor(rule) {
      const json = JSON.stringify(rule), old = plansByJSON.get(json); if (old) return old;
      const expression_version = rule.expression_version == null || rule.expression_version === '' ? 'legacy' : rule.expression_version;
      if (!['legacy', 'preset-v1'].includes(expression_version)) throw failure('未知表达式预设版本 ' + expression_version, { rule_code: rule.code, field: 'expression_version' });
      const row = FIRST + rulePlans.length, id = 'R' + (rulePlans.length + 1), p = rule.pairing || {};
      const plan = { rule, row, id, lineRows: [], json, expression_version };
      const values = [id, rule.code, rule.name || '', rule.match_expr || '', rule.direction || '', rule.tiny_policy || '', p.mode || 'none', p.group_expr || '', TXT(p.residual_account), rule.action || 'voucher'];
      values.forEach((v, c) => put(ws.rules, c, row, v, null, c === 8 ? 'input' : 'static'));
      const eqs = values.map((v, c) => c === 8 ? 'TRUE' : `${ref(S.rules, c, row)}=${baseline('规则', id, TXT(c), v)}`);
      put(ws.rules, 11, row, expression_version);
      eqs.push(`${ref(S.rules, 11, row)}=${baseline('规则', id, 'expression_version', expression_version)}`);
      guardCell(ws.rules, 10, row, 12, id, '规则', `IF(AND(${eqs.join(',')}),"","规则结构已改变，回工具重新生成")`);
      (rule.lines || []).forEach((l, ix) => {
        const r = FIRST + Object.keys(locations.ruleLines || {}).length;
        if (!locations.ruleLines) locations.ruleLines = {};
        locations.ruleLines[id + ':' + ix] = { row: r, sheet: S.ruleLines }; plan.lineRows.push(r);
        let mapping = '';
        try { const a = F.parse(l.account_expr); if (a.k === 'str' || a.k === 'num') mapping = TXT(a.v); } catch (e) { /* compile below supplies a precise field diagnostic */ }
        const vals = [id, rule.code, ix + 1, l.side || 'auto', l.account_expr || '', mapping, l.amount_expr || 'amount_usd', l.amount_orig_expr || '', l.currency_expr || '"USD"', l.desc_expr || 'description', l.project_expr || 'project'];
        vals.forEach((v, c) => put(ws.ruleLines, c, r, v, null, c === 5 ? 'input' : 'static'));
        const checks = vals.map((v, c) => c === 5 ? 'TRUE' : `${ref(S.ruleLines, c, r)}=${baseline('规则行', id + ':' + ix, TXT(c), v)}`);
        guardCell(ws.ruleLines, 11, r, 12, id+':'+ix, '规则行', `IF(AND(${checks.join(',')}),"","规则行结构已改变，回工具重新生成")`);
      });
      rulePlans.push(plan); plansByJSON.set(json, plan); return plan;
    }
    const astCache = new Map();
    function expression(src, id, plan, field, lineIndex) {
      const f = flowMap.get(id), r = flowRows.get(id), detail = { rule_code: plan.rule.code, field, line_index: lineIndex, flow_id: id };
      const cacheKey = `${id}|${plan.id}|${src}`; if (astCache.has(cacheKey)) return astCache.get(cacheKey);
      let ast; try { F.compile(src, { target: 'flow', expression_version: plan.expression_version }); ast = F.parse(src); } catch (e) { throw failure('表达式解析失败：' + e.message, detail); }
      const ctx = E.rowContext(f, mi, master);
      ctx.expression_version = plan.expression_version; ctx.target = 'flow';
      const fr = k => ref(S.flows, FC[k], r, true);
      const fields = { entity: fr('entity'), bank: fr('bank'), acct_no: fr('acct'), date: fr('date'), date_iso: `TEXT(${fr('date')},"yyyy-mm-dd")`, year: `YEAR(${fr('date')})`, month: `MONTH(${fr('date')})`, currency: fr('currency'), amount: fr('amount'), amount_rounded: fr('amount_rounded'), amount_usd: fr('amount_usd'), fx: fr('fx'), effective_fx: fr('effective_fx'), fx_source: fr('fx_source'), description: fr('description'), account_name: fr('account_name'), project: fr('project'), row: fr('row') };
      fields.id = fr('id');
      fields.book_id = baseline('流水结构', id, 'book_id', f.book_id || '');
      fields.rule_override = baseline('流水结构', id, 'rule_override', f.rule_override || '');
      fields.include_in_je = f.include == null ? 'TRUE' : `(${fr('include')}<>0)`;
      const aliases = { '主体': 'entity', '实体': 'entity', '银行': 'bank', '账号': 'acct_no', '账户': 'acct_no', '日期': 'date', '币种': 'currency', '金额': 'amount', '原币金额': 'amount', '取整金额': 'amount_rounded', '美元金额': 'amount_usd', 'usd金额': 'amount_usd', '汇率': 'fx', '有效汇率': 'effective_fx', '汇率来源': 'fx_source', '描述': 'description', '摘要': 'description', '业务类型': 'account_name', 'account name': 'account_name', '科目名': 'account_name', '项目': 'project' };
      Object.entries(aliases).forEach(([a, b]) => fields[a] = fields[b]);
      function astSrc(n) {
        if (n.k === 'num') return String(n.v); if (n.k === 'str') return q(n.v); if (n.k === 'field') return '{{' + n.name + '}}';
        if (n.k === 'neg') return '-(' + astSrc(n.v) + ')'; if (n.k === 'not') return 'NOT(' + astSrc(n.v) + ')';
        if (n.k === 'bin') return n.op === 'AND' || n.op === 'OR' ? n.op + '(' + astSrc(n.l) + ',' + astSrc(n.r) + ')' : '(' + astSrc(n.l) + ') ' + n.op + ' (' + astSrc(n.r) + ')';
        return n.name + '(' + n.args.map(astSrc).join(',') + ')';
      }
      function value(n) { try { return F.evaluate(astSrc(n), ctx); } catch (e) { throw failure('引擎表达式求值失败：' + e.message, detail); } }
      const normalized = new Map(), nullFlags = new Map();
      const jsTruth = v => v != null && (typeof v === 'number' ? v !== 0 : typeof v === 'string' ? !/^false$/i.test(v) && v.trim() !== '' : !!v);
      const jsNumeric = v => typeof v === 'number' || typeof v === 'string' && v.trim() !== '' && !isNaN(Number(v));
      function emit(n, when = 'TRUE', active = true) {
        let formula, v = active ? value(n) : '', label = n.k;
        // In preset-v1 an inactive IF branch still has live formulas, guarded at every
        // helper cell. Its lookup/arithmetic is never evaluated merely to fill a cache.
        const save = (label, val, formula, role) => {
          if (when !== 'TRUE') formula = `IF(${when},${formula == null ? typeof val === 'number' ? val : q(val) : formula},"")`;
          if (formula && formula.length > 8192) throw failure('公式超过Excel单元格8192字符限制', detail);
          return calc(id, plan.rule.code, field, label, active ? val : '', formula, role);
        };
        const standard = (a, val) => {
          const cacheKey = when + '|' + a;
          if (normalized.has(cacheKey)) return normalized.get(cacheKey);
          const trimmed = save('比较去空白', TXT(val).trim(), trimFormula(a + '&""'));
          const lower = save('比较大小写', TXT(val).trim().toLowerCase(), `LOWER(${trimmed})`);
          const number = save('比较数值', jsNumeric(val) ? Number(val) : '', `IFERROR(VALUE(${a}),"")`);
          const numeric = save('比较数字标记', jsNumeric(val), `ISNUMBER(${number})`);
          const out = { trimmed, lower, number, numeric, nullish: nullFlags.get(a) || 'FALSE' }; normalized.set(cacheKey, out); return out;
        };
        const truth = (a, val) => {
          const norm = standard(a, val);
          return save('布尔值', jsTruth(val), `IF(ISNUMBER(${a}),${a}<>0,AND(LOWER(${a}&"")<>"false",LEN(${norm.trimmed})>0))`);
        };
        const comparison = (a, b, av, bv, op) => {
          const x = standard(a, av), y = standard(b, bv);
          const val = active ? F.evaluate('amount' + op + 'fx', { fields: { amount: av, fx: bv }, target: 'flow', expression_version: plan.expression_version }) === 1 : false;
          // A null field is 0 against a numeric/null operand and empty text otherwise;
          // an actual empty string is never made numeric merely because it is blank.
          const xn = `OR(${x.numeric},AND(${x.nullish},OR(${y.nullish},${y.numeric})))`, yn = `OR(${y.numeric},AND(${y.nullish},OR(${x.nullish},${x.numeric})))`;
          return save('cmp ' + op, val, `IF(AND(${xn},${yn}),IF(${x.nullish},0,${x.number})${op}IF(${y.nullish},0,${y.number}),${x.lower}${op}${y.lower})`);
        };
        const child = n => emit(n, when, active), childValue = n => active ? value(n) : '';
        if (n.k === 'num' || n.k === 'str') return save('常量', n.v, n.k === 'str' ? q(n.v) : when === 'TRUE' ? null : String(n.v));
        if (n.k === 'field') {
          const name = n.name.toLowerCase();
          if (fields[name]) formula = typeof ctx.fields[name] === 'string' || ctx.fields[name] == null ? fields[name] + '&""' : fields[name];
          else if (['cashacc', 'fxrate'].includes(name)) return child({ k: 'call', name, args: [] });
          else throw failure('不支持字段 ' + n.name, detail);
          label = n.name;
        } else if (n.k === 'neg') formula = '-(' + child(n.v) + ')';
        else if (n.k === 'not') formula = `IF(${truth(child(n.v), childValue(n.v))},0,1)`;
        else if (n.k === 'bin') {
          const a = child(n.l), b = child(n.r); label = n.op;
          if (['=', '<>', '<', '>', '<=', '>='].includes(n.op)) formula = `IF(${comparison(a, b, childValue(n.l), childValue(n.r), n.op)},1,0)`;
          else if (n.op === 'AND' || n.op === 'OR') formula = `IF(${n.op}(${truth(a, childValue(n.l))},${truth(b, childValue(n.r))}),1,0)`;
          else if ('+-*/^&'.includes(n.op)) formula = `(${a}${n.op}${b})`;
          else throw failure('不支持运算符 ' + n.op, detail);
        } else if (n.k === 'call') {
          const name = n.name.toUpperCase(); label = name;
          const arity = (min, max) => { if (n.args.length < min || (max != null && n.args.length > max)) throw failure(name + ' 参数数量不支持', detail); };
          if (name === 'IF' && plan.expression_version === 'preset-v1') {
            arity(3, 3);
            const condition = truth(child(n.args[0]), childValue(n.args[0])), selected = active && jsTruth(childValue(n.args[0]));
            const yes = calc(id, plan.rule.code, field, 'IF真分支条件', selected, `IF(${when},${condition},FALSE)`);
            const no = calc(id, plan.rule.code, field, 'IF假分支条件', active && !selected, `IF(${when},NOT(${condition}),FALSE)`);
            const b = emit(n.args[1], yes, selected), c = emit(n.args[2], no, active && !selected);
            return save(label, v, `IF(${condition},${b},${c})`);
          }
          const args = n.args.map(child), a = args[0], b = args[1], c = args[2];
          const integer = t => `FLOOR((${t})+0.5,1)`;
          if (name === 'IF') { arity(3, 3); formula = `IF(${truth(a, childValue(n.args[0]))},${b},${c})`; }
          else if (name === 'AND' || name === 'OR') formula = args.length ? `IF(${name}(${args.map((arg, i) => truth(arg, childValue(n.args[i]))).join(',')}),1,0)` : name === 'AND' ? '1' : '0';
          else if (name === 'NOT') { arity(1, 1); formula = `IF(${truth(a, childValue(n.args[0]))},0,1)`; }
          else if (name === 'ISBLANK') { arity(1, 1); formula = `IF(${a}="",1,0)`; }
          else if (name === 'ROUND' || name === 'ROUNDUP' || name === 'ROUNDDOWN') {
            arity(2, 2); const p = `10^(${integer(b)})`, scaled = `ABS(${a})*(${p})`;
            const nround = name === 'ROUND' ? `FLOOR(${scaled}+0.5+0.000000001,1)` : name === 'ROUNDUP' ? `-FLOOR(-(${scaled}-0.000000001),1)` : `FLOOR(${scaled}+0.000000001,1)`;
            formula = `SIGN(${a})*(${nround})/(${p})`;
          } else if (name === 'ABS' || name === 'INT' || name === 'LEN' || name === 'UPPER' || name === 'LOWER') { arity(1, 1); formula = `${name}(${a})`; }
          else if (['SUM', 'MIN', 'MAX'].includes(name)) { arity(1); formula = `${name}(${args.join(',')})`; }
          else if (name === 'MOD') { arity(2, 2); formula = `MOD(${a},${b})`; }
          else if (name === 'CONCAT') formula = args.length ? args.map(a => `${a}&""`).join('&') : '""';
          else if (name === 'TRIM') { arity(1, 1); formula = trimFormula(a); }
          else if (name === 'LEFT') { arity(2, 2); const n = integer(b); formula = `LEFT(${a},MAX(0,IF(${n}<0,LEN(${a})+${n},${n})))`; }
          else if (name === 'RIGHT') { arity(2, 2); formula = `RIGHT(${a},MAX(0,${integer(b)}))`; }
          else if (name === 'MID') { arity(3, 3); const st = integer(b); formula = `MID(${a},MAX(1,IF(${st}<1,LEN(${a})+${st},${st})),MAX(0,${integer(c)}))`; }
          else if (name === 'FIND' || name === 'SEARCH') { arity(2, 2); const needle = name === 'SEARCH' ? `SUBSTITUTE(SUBSTITUTE(SUBSTITUTE(${a},"~","~~"),"*","~*"),"?","~?")` : a; formula = `${name}(${needle},${b})`; }
          else if (name === 'SUBSTITUTE') { arity(3, 3); formula = `SUBSTITUTE(${a},${b},${c})`; }
          else if (name === 'DATE') { arity(3, 3); formula = `DATE(${integer(a)},${integer(b)},${integer(c)})`; }
          else if (['YEAR', 'MONTH', 'DAY'].includes(name)) { arity(1, 1); formula = `IF(${a}="","",${name}(${a}))`; }
          else if (name === 'EOMONTH') { arity(2, 2); formula = `EOMONTH(${a},${integer(b)})`; }
          else if (name === 'TEXT') {
            arity(2, 2); if (n.args[1].k !== 'str') throw failure('TEXT格式须为字符串常量', detail);
            const fmt = n.args[1].v;
            if (/y/i.test(fmt)) { if (!/yyyy/i.test(fmt)) throw failure('TEXT日期仅支持yyyy/mm/dd格式', detail); formula = `TEXT(${a},${b})`; }
            else if (/0[,.]*0*/.test(fmt)) formula = `TEXT(${a},${q('#,##0' + (fmt.includes('.') ? '.' + '0'.repeat((fmt.split('.')[1] || '').length) : ''))})`;
            else formula = `${a}&""`;
          } else if (name === 'IN') { arity(2); formula = `IF(OR(${args.slice(1).map((x, i) => comparison(a, x, childValue(n.args[0]), childValue(n.args[i + 1]), '=')).join(',')}),1,0)`; }
          else if (name === 'CASHACC') {
            arity(0, 0);
            const normalized = ['entity', 'bank', 'currency'].map(field => save('CASHACC标准字段', TXT(f[field]).trim(), trimFormula(fr(field) + '&""')));
            const exact = key([normalized[0], `IF(${normalized[1]}="","TBD",${normalized[1]})`, `IF(${normalized[2]}="","USD",UPPER(${normalized[2]}))`]);
            const candidate = save('CASHACC三字段目标', v, firstMatch(exact, bankKeys, bankCodes), 'cross');
            formula = `IF(AND(${bankCountOK},${matches(bankKeys, exact)}>0,SUMPRODUCT(--(${bankStatus}<>""))=0),${trimFormula(candidate + '&""')},NA())&""`;
          } else if (name === 'ACCNAME') {
            arity(1, 2);
            const accountCode = save('ACCNAME标准科目码', TXT(childValue(n.args[0])).trim(), trimFormula(a + '&""'));
            const accountEntity = save('ACCNAME标准主体', TXT(n.args[1] ? childValue(n.args[1]) : f.entity).trim(), trimFormula((b || fr('entity')) + '&""'));
            formula = accountNameFormula(accountEntity, accountCode, 'NA()');
          } else if (name === 'FXRATE') {
            arity(0, 2); const ccy = a || fr('currency'), d = b || fr('date'), month = `IF(ISNUMBER(${d}),TEXT(${d},"yyyy-mm"),LEFT(${d},7))&"|"&${ccy}`;
            const rate = fxN ? `IFERROR(${lookupLast(month, fxKeys, fxRates)},IF(${fr('fx')}<>0,${fr('fx')},NA()))` : `IF(${fr('fx')}<>0,${fr('fx')},NA())`;
            formula = `IF(UPPER(${ccy})="USD",1,${rate})`;
          } else if (name === 'INVEST') { arity(1, 1); formula = lookupLast(`LOWER(${trimFormula(a)})`, range(S.inv, 4, master.investments.length), range(S.inv, 3, master.investments.length)); }
          else throw failure('不支持函数 ' + name + '，请在工具调整该表达式后重新导出', detail);
        } else throw failure('不支持AST节点 ' + n.k, detail);
        const out = save(label, v, formula, n.k === 'field' ? 'cross' : 'formula');
        if (n.k === 'field' && ctx.fields[n.name.toLowerCase()] == null) nullFlags.set(out, `${fields[n.name.toLowerCase()]}=""`);
        return out;
      }
      const out = { ref: emit(ast), value: value(ast), ast };
      astCache.set(cacheKey, out); return out;
    }
    // A bank-only export still carries current rule snapshots, without compiling them.
    rules.forEach(planFor);
    const sourceById = new Map(sources.map(s => [TXT(s.id || s.sha256), s])), sourceRow = new Map(); let sr = FIRST;
    const paths = options.sourcePaths || {};
    function sourceLocation(record, type, id, internal) {
      const r = sr++, source = sourceById.get(TXT(record.source_id)), sourcePath = paths instanceof Map ? paths.get(TXT(record.source_id)) : paths[TXT(record.source_id)];
      const coverage = (options.sourceCoverage || []).find(s => TXT(s.id || s.source_id) === TXT(record.source_id));
      const name = source ? source.name || (source.names || [])[0] || '' : record.file_name || record.source_file || coverage && (coverage.names || [])[0] || '';
      const available = !!(source && (typeof source.content_b64 === 'string' || source.stored_on_server === true) && (!coverage || coverage.included !== false));
      const p = sourcePath || (name ? '原件/' + TXT(name).replace(/^.*[\\/]/, '') : '');
      const status = coverage && coverage.included === false ? '原件按范围排除' : available ? '已归档' : '历史原件缺失';
      const scopeLabel = coverage && coverage.content_scope === 'shared' ? '（完整字节含其他主体）' : coverage && coverage.content_scope === 'unknown' ? '（内容范围未知）' : '';
      const vals = [type, TXT(id), record.source_id || '', name, record.sheet_name || '', record.source_row == null ? record.row || '' : record.source_row, record.batch_id == null ? '' : TXT(record.batch_id), status + scopeLabel, available ? p : '未取得原件', '打开本簿记录'];
      vals.forEach((v, c) => put(ws.sources, c, r, v, null, !available && c === 7 ? 'warning' : 'static'));
      if (available && p) {
        const target = p.split('/').map(encodeURIComponent).join('/') + (record.sheet_name ? "#'" + TXT(record.sheet_name).replace(/'/g, "''") + "'!A" + Math.max(1, Number(record.source_row || record.row) || 1) : '');
        link(ws.sources, 8, r, target, '打开归档原件（只读使用）');
      }
      if (internal) link(ws.sources, 9, r, internal);
      if (!available) warnings.push({ code: 'missing_source', record_type: type, record_id: TXT(id), source_id: record.source_id || null, message: '历史记录未取得原件；备份与来源位置仍保留。' });
      return r;
    }
    flows.forEach((f, i) => { const id = f.id == null ? '@row:' + f.row + ':' + i : TXT(f.id); sourceRow.set(id, sourceLocation(f, '流水', id, '#' + ref(S.flows, 0, FIRST + i))); });
    const cpRows = new Map();
    cps.forEach((p, i) => {
      const id = p.id == null ? '@checkpoint:' + i : TXT(p.id), r = FIRST + i, loc = sourceLocation(p, '检查点', id, '#' + ref(S.cp, 0, r)); cpRows.set(id, r); locations.checkpoints[id] = { row: r, sheet: S.cp };
      const balancePresent = p.balance != null && TXT(p.balance).trim() !== '' && isFinite(Number(p.balance));
      const vals = [id, p.entity, p.bank || '', TXT(p.acct), p.currency, E.isoToSerial(p.date), p.checkpoint_type || p.type || p.description || '', balancePresent ? Number(p.balance) : p.balance, '打开来源'];
      vals.forEach((v, c) => put(ws.cp, c, r, v, null, c === 7 ? 'input' : 'static', c === 5 ? 'date' : c === 7 ? 'amount' : undefined));
      link(ws.cp, 8, r, '#' + ref(S.sources, 0, loc));
      const tests = vals.slice(0, 7).map((v, c) => `${ref(S.cp, c, r)}=${baseline('检查点', id, TXT(c), v)}`);
      tests.push(`ISNUMBER(${ref(S.cp, 7, r)})=${balancePresent ? 'TRUE' : 'FALSE'}`);
      guardCell(ws.cp, 9, r, 10, id, '检查点', `IF(AND(${tests.join(',')}),"","检查点结构已改变，回工具重新生成")`);
    });
    const usedSources = new Set([...flows, ...cps].map(r => TXT(r.source_id)));
    sources.filter(s => !usedSources.has(TXT(s.id || s.sha256))).forEach(s => sourceLocation({ source_id: s.id || s.sha256 }, '导入原件', s.id || s.sha256));
    let jr = FIRST;
    const ruleFlowIds = new Set();
    function resolveFlows(v) {
      if (Array.isArray(v.source_ids) && v.source_ids.length) return v.source_ids.map(TXT).map(id => { if (!flowMap.has(id)) throw failure('凭证来源流水不存在', { field: 'source_ids', voucher_id: v.id }); return id; });
      if (Array.isArray(v.source_refs) && v.source_refs.length && v.source_refs.every(x => x.flow_id != null)) return v.source_refs.map(x => TXT(x.flow_id));
      warnings.push({ code: 'legacy_voucher_sources', voucher_id: v.id, message: '历史JE无稳定来源ID，已按唯一工具行号定位。' });
      return (v.source_rows || []).map(n => {
        const globalFound = (options.globalFlows || flows).filter(f => f.row === n);
        const found = [...flowMap].filter(([, f]) => f.row === n);
        if (globalFound.length !== 1 || found.length !== 1) throw failure('历史JE来源行号不能在完整数据中唯一定位', { field: 'source_rows', voucher_id: v.id });
        return found[0][0];
      });
    }
    vouchers.forEach((v, vi) => {
      if(v.historical_import||v.custody_monthly||v.fx_fee_verified||v.fx_source_verified){
        const jeId=TXT(v.id), points=[];
        v.lines.forEach((l,i)=>{
          const row=jr++, hm=v.historical_import, monthly=v.custody_monthly, fee=v.fx_fee_verified, fx=v.fx_source_verified;
          const rawLink=hm?{...hm,source_row:l.historical_source_row}:monthly?monthly.rate_source:(fee||fx).trade_refs[0];
          const label=rawLink.sheet_name+'!'+rawLink.source_row, orig=l.amount_cents/100, usd=l.usd_cents/100;
          const b=(field,value)=>baseline('定稿原件',jeId+'/'+i,field,value);
          for(const [c,value] of [[JC.voucher,jeId],[JC.line,i+1],[JC.entity,v.entity],[JC.period,v.period],[JC.currency,l.currency],[JC.desc,v.historical_import?l.desc:(exportSummaries?.exportBank(v)?.description||l.desc)],[JC.project,l.project],[JC.rule,hm?'HISTORICAL_FINAL':monthly?'CUSTODY_FEE':'FX_TRANSFER'],[JC.source,rawLink.file_name+' / '+label],[JC.status,hm?'定稿历史导入':monthly?'托管费月汇总':'已核佣金']])put(journal,c,row,value);
          put(journal,JC.date,row,E.isoToSerial(l.historical_value_date||v.date),null,'static','date');
          put(journal,JC.code,row,l.code,b('科目',l.code)+'&""','cross');
          put(journal,JC.account,row,l.account||'');
          put(journal,JC.dr_cr,row,l.dr_cr,b('方向',l.dr_cr)+'&""','cross');
          const srcSum=(cc,c)=>'ABS('+sum(v.source_ids.filter(id=>!cc||flowMap.get(TXT(id))?.currency===cc).map(id=>{
            const r=flowRows.get(TXT(id));if(!r)throw failure('佣金组缺原流水',{voucher_id:v.id});return ref(S.flows,c,r);
          }))+')/100';
          const rawSum=fx?(l.code==='5100026'?b('USD 佣金分',fx.fee)+'/100':l.code.startsWith('610')?'0':srcSum(l.currency,FC.orig_cents)):fee?(l.dr_cr==='D'?srcSum(null,FC.usd_cents):srcSum(l.currency,FC.orig_cents)):monthly?'ABS('+sum(v.source_ids.map(id=>{const r=flowRows.get(TXT(id));if(!r)throw failure('托管费月汇缺原流水',{voucher_id:v.id});return cents(ref(S.flows,FC.amount,r));}))+')/100':b('原币分',l.amount_cents)+'/100';
          if(rawSum.length>8192)throw failure('托管费公式超过Excel 8192字符',{voucher_id:v.id});
          put(journal,JC.amount,row,orig,rawSum,'formula','amount');
          const fxUsd=()=> {
            if(l.code==='5100026')return b('USD 佣金分',fx.fee)+'/100';
            if(l.code.startsWith('610'))return 'ABS('+fx.cc.map(c=>'ROUND('+b('原币本金分 '+c,fx.gross[c])+'/100/'+b('原币/USD '+c,fx.quotes[c].rate)+',2)').join('+')+')';
            if(fx.basis==='usd')return l.currency==='USD'?srcSum('USD',FC.orig_cents):'ABS('+b('实际 USD 本金分',fx.gross.USD)+')/100';
            return 'ROUND('+journalRef(JC.amount,row)+'/'+b('原币/USD '+l.currency,fx.quotes[l.currency].rate)+',2)';
          };
          const custodyUsd=()=>{
            const rate=b('月末汇率',monthly.rate), s=monthly.supplement, amt=journalRef(JC.amount,row);
            if(!s)return 'ROUND('+amt+'/'+rate+',2)';
            const oldNative=s.full_native_cents-l.amount_cents;
            return 'ROUND(ROUND(('+amt+'+'+b('已入账托管费原币分 '+s.prior_voucher_id,oldNative)+'/100)/'+rate+',2)-'+
              b('已入账托管费 USD 分 '+s.prior_voucher_id,s.prior_usd_cents)+'/100,2)';
          };
          put(journal,JC.usd,row,usd,fx?fxUsd():fee?srcSum(l.dr_cr==='D'?null:l.currency,FC.usd_cents):monthly?custodyUsd():b('USD 分',l.usd_cents)+'/100','formula','amount');
          for(const [c,d,a] of [[JC.dr_orig,'D',JC.amount],[JC.cr_orig,'C',JC.amount],[JC.dr_usd,'D',JC.usd],[JC.cr_usd,'C',JC.usd]])put(journal,c,row,l.dr_cr===d?(a===JC.amount?orig:usd):0,'IF('+journalRef(JC.dr_cr,row)+'='+q(d)+','+journalRef(a,row)+',0)','formula','amount');
          put(journal,JC.net_usd,row,(l.dr_cr==='D'?1:-1)*usd,journalRef(JC.dr_usd,row)+'-'+journalRef(JC.cr_usd,row),'formula','amount');
          const sr=sourceLocation(rawLink,hm?'定稿分录':monthly?'月末汇率':'券商成交',jeId+'/'+(i+1),'#'+ref(S.je,0,row));
          link(journal,JC.source,row,'#'+ref(S.sources,0,sr));
          points.push(row);locations.je.push({voucher_id:jeId,row,sheet:S.je,source_id:rawLink.source_id,source_row:rawLink.source_row});
        });
        const rr=FIRST+locations.reconciliation.length;
        const dr=v.lines.reduce((a,l)=>a+(l.dr_cr==='D'?l.usd_cents:0),0),cr=v.lines.reduce((a,l)=>a+(l.dr_cr==='C'?l.usd_cents:0),0);
        put(checking,0,rr,'定稿 JE 借贷');put(checking,1,rr,jeId);
        put(checking,5,rr,dr/100,'ROUND(SUM('+ref(S.je,JC.dr_usd,points[0])+':'+col(JC.dr_usd)+points.at(-1)+'),2)','cross','amount');
        put(checking,6,rr,cr/100,'ROUND(SUM('+ref(S.je,JC.cr_usd,points[0])+':'+col(JC.cr_usd)+points.at(-1)+'),2)','cross','amount');
        put(checking,7,rr,(cr-dr)/100,'ROUND(G'+rr+'-F'+rr+',2)','formula','amount');
        put(checking,8,rr,cr===dr?'通过':'差异','IF(H'+rr+'=0,"通过","差异")','warning');
        put(checking,9,rr,'打开JE');link(checking,9,rr,'#'+ref(S.je,0,points[0]));
        locations.reconciliation.push({type:'je',voucher_id:jeId,row:rr});return;
      }
      if(v.biz_event_id){
        const record=(state.meta||[]).find(r=>r.key==='biz.event'&&r.id===v.biz_event_id), e=record?.value, b=v.biz_basis, jeId=TXT(v.id);
        if(!e||!b)throw failure('业务凭证缺少确认依据',{voucher_id:v.id});
        const first=jr, source=e.flow_id==null?null:TXT(e.flow_id), frow=source==null?null:flowRows.get(source), points=[];
        if(source!==null&&!frow)throw failure('业务凭证缺少银行来源',{voucher_id:v.id});
        const bind=(field,value)=>baseline('业务确认',record.id,field,value);
        const sc=bind('原币分',e.amount_cents), su=bind('USD 分',e.usd_cents), tax=bind('预扣税原币分',e.tax_cents), taxU=bind('预扣税 USD 分',e.tax_usd);
        const ac=bind('核销原币分',b.applied_cents), au=bind('核销账面 USD 分',b.applied_usd);
        const c=frow?'ABS('+ref(S.flows,FC.orig_cents,frow)+')':sc, u=frow?'ABS('+ref(S.flows,FC.usd_cents,frow)+')':su;
        const gross='('+c+'+'+tax+')', gu='('+u+'+'+taxU+')', spot='IFERROR(ROUND('+gu+'*'+ac+'/'+gross+',0),0)';
        const detail=bind('核销方式与计提引用',e.mode+(e.target?' / '+e.target:'')), status='IF(OR('+c+'<>'+sc+','+u+'<>'+su+'),"来源已变，回工具重新确认","")';
        const dc=v.lines.reduce((n,l)=>n+(l.dr_cr==='D'?l.usd_cents:0),0), cc=v.lines.reduce((n,l)=>n+(l.dr_cr==='C'?l.usd_cents:0),0);
        v.lines.forEach((l,i)=>{
          const row=jr++, s=e.category==='dividend'&&e.kind!=='withholding'?1:-1;
          const pair=({cash:[c,u],tax:e.kind==='withholding'?[c,u]:[tax,taxU],control:e.kind==='accrual'?[sc,su]:[ac,au],
            pnl:e.kind==='accrual'?[sc,su]:e.mode==='direct'?[gross,gu]:[gross+'-'+ac,gu+'-'+spot],fx:['0',au+'-'+spot]})[l.role];
          if(!pair)throw failure('业务分录类别不支持',{voucher_id:v.id});
          const side=({cash:s,tax:1,control:e.kind==='accrual'?s:-s,pnl:-s,fx:s})[l.role];
          put(journal,JC.voucher,row,jeId);put(journal,JC.line,row,i+1);
          put(journal,JC.entity,row,v.entity);put(journal,JC.period,row,v.period);put(journal,JC.date,row,E.isoToSerial(v.date),null,'static','date');
          put(journal,JC.code,row,l.code,bind('科目 '+l.role,l.code)+'&""','cross');
          const name=(master.coa[v.entity]||[]).find(a=>TXT(a.code)===l.code)?.name||'';
          put(journal,JC.account,row,name,accountNameFormula(journalRef(JC.entity,row),journalRef(JC.code,row)),'cross');
          put(journal,JC.currency,row,l.currency);put(journal,JC.fx,row,e.ccy==='USD'?1:'',e.ccy==='USD'?'1':'""','formula','rate');
          const signed=side+'*IF(('+pair[0]+')<>0,('+pair[0]+'),('+pair[1]+'))';
          put(journal,JC.dr_cr,row,l.dr_cr,'IF('+signed+'>0,"D","C")','formula');
          put(journal,JC.amount,row,l.amount_cents/100,'ABS('+pair[0]+')/100','formula','amount');
          put(journal,JC.usd,row,l.usd_cents/100,'ABS('+pair[1]+')/100','formula','amount');
          for(const [col,dir,basis] of [[JC.dr_orig,'D',JC.amount],[JC.cr_orig,'C',JC.amount],[JC.dr_usd,'D',JC.usd],[JC.cr_usd,'C',JC.usd]]){
            put(journal,col,row,l.dr_cr===dir?(basis===JC.amount?l.amount_cents:l.usd_cents)/100:0,'IF('+journalRef(JC.dr_cr,row)+'='+q(dir)+','+journalRef(basis,row)+',0)','formula','amount');
          }
          put(journal,JC.net_usd,row,(l.dr_cr==='D'?1:-1)*l.usd_cents/100,journalRef(JC.dr_usd,row)+'-'+journalRef(JC.cr_usd,row),'formula','amount');
          put(journal,JC.desc,row,exportSummaries?.exportBank(v)?.description||l.desc);put(journal,JC.project,row,l.project);put(journal,JC.flow,row,source||'');
          put(journal,JC.rule,row,'BUSINESS');put(journal,JC.source,row,e.mode+(e.target?' / '+e.target:''),detail+'&""','cross');
          if(frow)link(journal,JC.source,row,'#'+ref(S.sources,0,sourceRow.get(source)));
          put(journal,JC.status,row,'已确认');put(journal,JC.warning,row,'',status,'warning');
          points.push(row);locations.je.push({voucher_id:jeId,row,sheet:S.je,flow_id:source,business_id:record.id});
        });
        const rr=FIRST+locations.reconciliation.length;
        put(checking,0,rr,'业务JE借贷');put(checking,1,rr,jeId);
        put(checking,5,rr,dc/100,sum(points.map(r=>cents(ref(S.je,JC.dr_usd,r))))+'/100','cross','amount');
        put(checking,6,rr,cc/100,sum(points.map(r=>cents(ref(S.je,JC.cr_usd,r))))+'/100','cross','amount');
        put(checking,7,rr,(cc-dc)/100,'('+cents('G'+rr)+'-'+cents('F'+rr)+')/100','formula','amount');
        put(checking,8,rr,dc===cc?'通过':'差异','IF('+status+'<>"","回工具重新确认",IF(H'+rr+'=0,"通过","差异"))','warning');
        put(checking,9,rr,'打开JE');link(checking,9,rr,'#'+ref(S.je,0,first));locations.reconciliation.push({type:'je',voucher_id:jeId,row:rr});
        return;
      }
      const ids = resolveFlows(v), rule = v.rule_snapshot || rules.find(r => r.code === v.rule_code);
      if (!rule) throw failure('缺少规则快照及同码规则', { rule_code: v.rule_code, field: 'rule_snapshot', voucher_id: v.id });
      if (!v.rule_snapshot) warnings.push({ code: 'legacy_rule_snapshot', voucher_id: v.id, rule_code: v.rule_code, message: '历史JE缺规则快照，已用当前同码规则编译并逐字段核对初值。' });
      const plan = planFor(rule), jeId = v.id == null ? 'JE-' + (vi + 1) : TXT(v.id), rows = [], caches = [];
      if (!ids.length) throw failure('凭证没有来源流水', { rule_code: rule.code, field: 'source_ids', voucher_id: v.id });
      ids.forEach(id => {
        ruleFlowIds.add(id);
        if (!flowMap.has(id)) throw failure('凭证来源流水不存在', { field: 'source_ids', voucher_id: v.id, flow_id: id });
        const flow = flowMap.get(id), fr = k => ref(S.flows, FC[k], flowRows.get(id), true), dirs = [];
        const flip = rule.direction !== 'fixed' && E.toCents(flow.amount_rounded != null ? flow.amount_rounded : flow.amount) < 0;
        const ctx = E.rowContext(flow, mi, master);
        (rule.lines || []).forEach((L, lix) => {
          const row = jr++, ruleRow = plan.lineRows[lix], args = { account: expression(L.account_expr, id, plan, 'account_expr', lix), usd: expression(L.amount_expr || 'amount_usd', id, plan, 'amount_expr', lix), currency: expression(L.currency_expr || '"USD"', id, plan, 'currency_expr', lix), desc: expression(L.desc_expr || 'description', id, plan, 'desc_expr', lix), project: expression(L.project_expr || 'project', id, plan, 'project_expr', lix) };
          const orig = L.amount_orig_expr ? expression(L.amount_orig_expr, id, plan, 'amount_orig_expr', lix) : null;
          let dir = L.side === 'debit' ? 'D' : L.side === 'credit' ? 'C' : dirs.some(d => d.value === 'D') ? 'C' : 'D'; if (flip) dir = dir === 'D' ? 'C' : 'D';
          const usdCents = Math.abs(E.toCents(args.usd.value)), origCents = orig ? Math.abs(E.toCents(orig.value)) : flow.currency === 'USD' ? usdCents : Math.abs(E.toCents(flow.amount_rounded != null ? flow.amount_rounded : flow.amount));
          const code = TXT(args.account.value), currency = TXT(args.currency.value) || 'USD', desc = TXT(args.desc.value), project = TXT(args.project.value);
          const nominal = L.side === 'debit' ? '"D"' : L.side === 'credit' ? '"C"' : `IF(${dirs.length ? dirs.map(d => `--(${d.ref}="D")`).join('+') : '0'}=0,"D","C")`;
          const dirFormula = rule.direction === 'fixed' ? nominal : `IF(${fr('orig_cents')}<0,IF(${nominal}="D","C","D"),${nominal})`;
          put(journal, JC.voucher, row, jeId); put(journal, JC.line, row, rows.length + 1);
          put(journal, JC.entity, row, flow.entity, fr('entity'), 'cross');
          put(journal, JC.period, row, (flow.date || '').slice(0, 7).replace('-', ''), `TEXT(${fr('date')},"yyyymm")`, 'cross');
          put(journal, JC.date, row, E.isoToSerial(flow.date), fr('date'), 'cross', 'date');
          put(journal, JC.code, row, code, `IF(${ref(S.ruleLines, 5, ruleRow)}<>"",${ref(S.ruleLines, 5, ruleRow)},${args.account.ref})&""`, 'cross');
          const account = (master.coa[flow.entity] || []).find(a => TXT(a.code) === code);
          put(journal, JC.account, row, account ? account.name : '', accountNameFormula(journalRef(JC.entity, row), journalRef(JC.code, row)), 'cross');
          put(journal, JC.currency, row, currency, `IF(${args.currency.ref}="","USD",${args.currency.ref})&""`, 'cross');
          const fxv = currency === 'USD' ? 1 : flow.fx == null || flow.fx === '' ? '' : flow.fx;
          put(journal, JC.fx, row, fxv, `IF(${journalRef(JC.currency, row)}="USD",1,IF(${fr('fx')}="","",${fr('fx')}))`, 'cross', 'rate');
          put(journal, JC.dr_cr, row, dir, dirFormula, 'cross');
          put(journal, JC.usd, row, usdCents / 100, `ABS(${cents(args.usd.ref)})/100`, 'cross', 'amount');
          put(journal, JC.amount, row, origCents / 100, orig ? `ABS(${cents(orig.ref)})/100` : `IF(${fr('currency')}="USD",${journalRef(JC.usd, row)},ABS(${fr('orig_cents')})/100)`, 'cross', 'amount');
          [[JC.dr_orig, 'D', JC.amount], [JC.cr_orig, 'C', JC.amount], [JC.dr_usd, 'D', JC.usd], [JC.cr_usd, 'C', JC.usd]].forEach(([c, side, ac]) => put(journal, c, row, dir === side ? (ac === JC.amount ? origCents : usdCents) / 100 : 0, `IF(${journalRef(JC.dr_cr, row)}=${q(side)},${journalRef(ac, row)},0)`, 'formula', 'amount'));
          put(journal, JC.net_usd, row, (dir === 'D' ? 1 : -1) * usdCents / 100, `${journalRef(JC.dr_usd, row)}-${journalRef(JC.cr_usd, row)}`, 'formula', 'amount');
          put(journal, JC.desc, row, desc, args.desc.ref + '&""', 'cross'); put(journal, JC.project, row, project, args.project.ref + '&""', 'cross');
          put(journal, JC.flow, row, id, fr('id'), 'cross'); put(journal, JC.rule, row, rule.code, ref(S.rules, 1, plan.row), 'cross');
          put(journal, JC.source, row, '来源行 ' + (flow.source_row || flow.row || ''), `"来源行 "&${fr('source_row')}`, 'cross'); link(journal, JC.source, row, '#' + ref(S.sources, 0, sourceRow.get(id)));
          put(journal, JC.status, row, v.status || 'draft');
          put(journal, JC.warning, row, '', `IFERROR(IF(OR(${fr('warning')}<>"",${ref(S.rules, 10, plan.row)}<>"",${ref(S.ruleLines, 11, ruleRow)}<>""),"回工具重新生成",IF(${journalRef(JC.account, row)}="","科目映射缺失","")),"科目映射冲突或缺失，请检查现金科目映射/科目表")`, 'warning');
          dirs.push({ ref: journalRef(JC.dr_cr, row), value: dir }); rows.push(row); caches.push({ source_flow_id: id, rule_line_index: lix, dr_cr: dir, code, currency, amount_cents: origCents, usd_cents: usdCents, desc, project });
          locations.je.push({ voucher_id: jeId, row, sheet: S.je, flow_id: id, rule_line_index: lix, residual: false });
        });
        if (v.paired) {
          const groupExpr = rule.pairing && rule.pairing.group_expr || 'TEXT(date,"yyyy-mm-dd")&"|"&entity';
          const grouping = expression(groupExpr, id, plan, 'pairing.group_expr');
          flowGuard.get(id).push(`${grouping.ref}=${baseline('配对', id, plan.id, grouping.value)}`);
          flowGuard.get(id).push(`SIGN(${fr('usd_cents')})=${Math.sign(E.toCents(flow.amount_usd != null ? flow.amount_usd : flow.amount_rounded))}`);
        }
      });
      // Audit cache values against the frozen engine result before exposing a formula workbook.
      const originalLines = (v.lines || []).filter(l => !l.residual);
      const expectedNormal = originalLines.length === caches.length ? originalLines : (v.lines || []).slice(0, caches.length);
      if (expectedNormal.length !== caches.length) throw failure('凭证行数与规则快照不符', { rule_code: rule.code, field: 'lines', voucher_id: v.id });
      expectedNormal.forEach((l, i) => {
        for (const field of ['dr_cr', 'code', 'currency', 'amount_cents', 'usd_cents', 'desc', 'project']) if (TXT(l[field]) !== TXT(caches[i][field])) throw failure('凭证初值与规则快照重算结果不符', { rule_code: rule.code, field, line_index: caches[i].rule_line_index, flow_id: caches[i].source_flow_id, voucher_id: v.id });
      });
      if (v.paired) {
        const row = jr++, resid = caches.reduce((s, l) => s + (l.dr_cr === 'D' ? l.usd_cents : -l.usd_cents), 0), all = rows.slice(), flow = flowMap.get(ids[0]), fr = k => ref(S.flows, FC[k], flowRows.get(ids[0]), true);
        const diff = calc(ids.join('+'), rule.code, 'pairing.residual', '借方-贷方（分）', resid, sum(all.map(r => `(${cents(journalRef(JC.dr_usd, r))}-${cents(journalRef(JC.cr_usd, r))})`)));
        const resAcc = TXT(rule.pairing && rule.pairing.residual_account), dir = resid < 0 ? 'D' : 'C';
        put(journal, 0, row, jeId); put(journal, 1, row, rows.length + 1);
        put(journal, JC.entity, row, flow.entity, fr('entity'), 'cross'); put(journal, JC.period, row, (flow.date || '').slice(0, 7).replace('-', ''), `TEXT(${fr('date')},"yyyymm")`, 'cross'); put(journal, JC.date, row, E.isoToSerial(flow.date), fr('date'), 'cross', 'date');
        put(journal, JC.code, row, resAcc, ref(S.rules, 8, plan.row) + '&""', 'cross');
        const account = (master.coa[flow.entity] || []).find(a => TXT(a.code) === resAcc);
        put(journal, JC.account, row, account ? account.name : '', accountNameFormula(journalRef(JC.entity, row), journalRef(JC.code, row)), 'cross');
        put(journal, JC.currency, row, 'USD', '"USD"', 'formula'); put(journal, JC.fx, row, 1, '1', 'formula', 'rate');
        put(journal, JC.dr_cr, row, dir, `IF(${diff}<0,"D","C")`, 'cross');
        [JC.amount, JC.usd].forEach(c => put(journal, c, row, Math.abs(resid) / 100, `ABS(${diff})/100`, 'cross', 'amount'));
        [[JC.dr_orig, 'D'], [JC.cr_orig, 'C'], [JC.dr_usd, 'D'], [JC.cr_usd, 'C']].forEach(([c, side]) => put(journal, c, row, dir === side ? Math.abs(resid) / 100 : 0, `IF(${journalRef(JC.dr_cr, row)}=${q(side)},ABS(${diff})/100,0)`, 'cross', 'amount'));
        put(journal, JC.net_usd, row, -resid / 100, `-${diff}/100`, 'cross', 'amount');
        put(journal, JC.desc, row, `FX Rounding Residual (${flow.date})`, `"FX Rounding Residual ("&TEXT(${fr('date')},"yyyy-mm-dd")&")"`, 'cross'); put(journal, JC.project, row, '', '""', 'formula');
        put(journal, JC.flow, row, ids.join('+'), ids.map(id => ref(S.flows, FC.id, flowRows.get(id)) + '&""').join('&"+"&'), 'cross'); put(journal, JC.rule, row, rule.code, ref(S.rules, 1, plan.row), 'cross');
        put(journal, JC.source, row, '配对来源', '"配对来源"', 'formula'); link(journal, JC.source, row, '#' + ref(S.sources, 0, sourceRow.get(ids[0]))); put(journal, JC.status, row, v.status || 'draft');
        put(journal, JC.warning, row, '', `IF(AND(${diff}<>0,${journalRef(JC.code, row)}=""),"配对差额无科目，回工具重新生成",IF(${ref(S.rules, 10, plan.row)}<>"","回工具重新生成",""))`, 'warning');
        rows.push(row); locations.je.push({ voucher_id: jeId, row, sheet: S.je, residual: true, flow_ids: ids });
      }
      const rr = FIRST + locations.reconciliation.length, dr = caches.filter(l => l.dr_cr === 'D').reduce((a, l) => a + l.usd_cents, 0), crC = caches.filter(l => l.dr_cr === 'C').reduce((a, l) => a + l.usd_cents, 0);
      const residual = v.paired ? dr - crC : 0, debits = dr + (residual < 0 ? -residual : 0), credits = crC + (residual > 0 ? residual : 0);
      put(checking, 0, rr, 'JE借贷'); put(checking, 1, rr, jeId); put(checking, 5, rr, debits / 100, sum(rows.map(r => cents(ref(S.je, JC.dr_usd, r)))) + '/100', 'cross', 'amount'); put(checking, 6, rr, credits / 100, sum(rows.map(r => cents(ref(S.je, JC.cr_usd, r)))) + '/100', 'cross', 'amount'); put(checking, 7, rr, (credits - debits) / 100, `(${cents('G' + rr)}-${cents('F' + rr)})/100`, 'formula', 'amount');
      put(checking, 8, rr, debits === credits ? '通过' : '差异', `IF(${cents('H' + rr)}=0,"通过","差异")`, 'warning'); put(checking, 9, rr, '打开JE'); link(checking, 9, rr, '#' + ref(S.je, 0, rows[0])); locations.reconciliation.push({ type: 'je', voucher_id: jeId, row: rr });
    });
    // Only automatically posted records need the entire classification AST in Excel.
    // Rows without such a posting still flag any edit that might require review.
    if (vouchers.length) {
      const sorted = [...rules].filter(r => r.enabled !== false && r.match_expr).sort((a, b) => (a.priority || 100) - (b.priority || 100));
      flows.forEach((f, i) => {
        const id = f.id == null ? '@row:' + f.row + ':' + i : TXT(f.id), p = flowMap.get(id), row = flowRows.get(id);
        const fr = k => ref(S.flows, FC[k], row, true);
        if (!ruleFlowIds.has(id) || f.historical_cash || f.interest_transfer_reconciled) {
          const editable = ['amount','fx','amount_rounded_override','amount_usd_override','description','project'];
          editable.forEach(k => {
            const saved = baseline('人工复核', id, k, f[k]);
            flowGuard.get(id).push(`EXACT(${fr(k)}&"",${saved}&"")`);
          });
          return;
        }
        if (!sorted.length) return;
        const matches = sorted.map(rule => { const plan = planFor(rule); return { rule, result: expression(rule.match_expr, id, plan, 'match_expr') }; });
        const active = matches.find(x => x.result.value === 1 || x.result.value === true);
        let current = '""'; for (let j = matches.length - 1; j >= 0; j--) current = `IF(${matches[j].result.ref}=1,${q(matches[j].rule.code)},${current})`;
        flowGuard.get(id).push(`${current}=${baseline('分类', id, '匹配规则', active ? active.rule.code : '')}`);
        const frozen = active && active.rule;
        if (frozen && frozen.action !== 'exclude' && (frozen.tiny_policy === 'skip' || frozen.tiny_policy == null)) flowGuard.get(id).push(`(${fr('usd_cents')}=0)=${E.toCents(p.amount_usd) === 0 ? 'TRUE' : 'FALSE'}`);
      });
    }
    flowGuard.forEach((tests, id) => {
      const r = flowRows.get(id), target = range(S.flowBase, 9, flows.length);
      put(ws.flowBase, 9, r, '', `IF(AND(${tests.join(',')}),"","数据、分类、来源或配对条件改变，回工具重新生成")`, 'warning');
      put(ws.flows, FC.warning, r, '', `IF($AB${r}="","",INDEX(${target},$AB${r}))`, 'warning');
    });
    // Reconcile uses the engine's frozen interval membership and honest missing-opening status.
    const Q = qualityModule(), recState = { flows: [...flowMap.values()], checkpoints: cps };
    const rec = bankWindow ? { checks: [], intervals: [] } : Q && typeof Q.bankReconciliation === 'function' ? Q.bankReconciliation(recState, master) : E.reconcile(recState.flows, cps, master), previousActual = new Map();
    if (rec.ambiguityCount) warnings.push({ code: 'bank_group_ambiguous', count: rec.ambiguityCount, message: '空账号存在同日同类多条余额，须确认银行分组；相关区间未执行，未将串接余额显示为已核对结果。' });
    // Large statements are summed in integer cents in groups, with Excel's
    // per-formula character and argument limits applying to each group.
    const bankTotals = (ids, side) => {
      const own = ids.filter(id => flowRows.has(id)), parts = [];
      for (let start = 0; start < own.length; start += 64) {
        const batch = own.slice(start, start + 64);
        const formula = sum(batch.map(id => `MAX(${side < 0 ? '-' : ''}${ref(S.flows, FC.orig_cents, flowRows.get(id), true)},0)`));
        if (own.length <= 64) return formula;
        const value = batch.reduce((n, id) => {
          const f = flowMap.get(id);
          return n + Math.max(side * E.toCents(f.amount_rounded != null ? f.amount_rounded : f.amount), 0);
        }, 0);
        parts.push({value, ref: calc('', '', 'bank_interval', side < 0 ? '支出小计（分）' : '收入小计（分）', value, formula)});
      }
      while (parts.length > 96) {
        const group = parts.splice(0, 64), formula = sum(group.map(p => p.ref));
        const value = group.reduce((n, p) => n + p.value, 0);
        parts.push({value, ref: calc('', '', 'bank_interval', '区间小计（分）', value, formula)});
      }
      return sum(parts.map(p => p.ref));
    };
    // The reporting window uses the same raw-input sheets and cents formulas,
    // but may only use the explicitly selected boundary checkpoints.
    if (bankWindow) for (const c of bankWindow.rows) {
      const row = FIRST + locations.reconciliation.length;
      const inputRow = id => id == null ? null : cpRows.get(TXT(id));
      const open = inputRow(c.opening_id), end = inputRow(c.ending_id), tie = inputRow(c.opening_check_id);
      const ids = c.flow_ids.map(TXT), source = inputRow(c.source_checkpoint_id);
      if (ids.some(id=>!flowRows.has(id)) || c.executed && (!open || !end || c.opening_check_id != null && !tie))
        throw failure('无法定位期间银行余额或流水', {field:'bankWindow'});
      const read = r => ref(S.cp, 7, r);
      const balance = r => r ? 'IF(ISNUMBER('+read(r)+'),'+cents(read(r))+'/100,"")' : '""';
      const hasAmounts = c.receiptsCents != null && c.paymentsCents != null;
      const receipt = hasAmounts ? bankTotals(ids, 1) : null, payment = hasAmounts ? bankTotals(ids, -1) : null;
      const equal = tie ? 'AND(ISNUMBER('+read(tie)+'),'+cents(read(tie))+'='+cents('C'+row)+')' : 'TRUE';
      const intact = c.executed ? 'AND('+[open,end,tie].filter(Boolean).map(r=>ref(S.cp, 9, r)+'=""').join(',')+')' : 'FALSE';
      const canCalculate = 'AND(ISNUMBER(C'+row+'),ISNUMBER(G'+row+'),'+equal+','+intact+')';
      put(checking, 0, row, '银行余额调节表');
      put(checking, 1, row, [c.bank, c.acct, c.currency, bankWindow.start+' 至 '+bankWindow.end].filter(Boolean).join(' / '));
      put(checking, 2, row, c.openingCents == null ? '' : c.openingCents/100, balance(open), 'cross', 'amount');
      put(checking, 3, row, hasAmounts ? c.receiptsCents/100 : '', receipt ? receipt+'/100' : '""', 'cross', 'amount');
      put(checking, 4, row, hasAmounts ? c.paymentsCents/100 : '', payment ? payment+'/100' : '""', 'cross', 'amount');
      put(checking, 5, row, c.executed ? c.expectedCents/100 : '',
        c.executed ? 'IFERROR(IF('+canCalculate+',('+cents('C'+row)+'+'+cents('D'+row)+'-'+cents('E'+row)+')/100,""),"")' : '""', 'cross', 'amount');
      put(checking, 6, row, c.actualCents == null ? '' : c.actualCents/100, balance(end), 'cross', 'amount');
      put(checking, 7, row, c.executed ? c.diffCents/100 : '',
        c.executed ? 'IF(ISNUMBER(F'+row+'),('+cents('G'+row)+'-'+cents('F'+row)+')/100,"")' : '""', 'formula', 'amount');
      put(checking, 8, row, c.statusLabel,
        c.executed ? 'IFERROR(IF(ISNUMBER(H'+row+'),IF(H'+row+'=0,"通过","差异"),"资料已改变，未执行；请回工具重生成"),"未执行")' : q(c.statusLabel), 'warning');
      const target = source ? ref(S.cp, 8, source) : ids.length && sourceRow.has(ids[0]) ? ref(S.sources, 0, sourceRow.get(ids[0])) : '';
      if (target) { put(checking, 9, row, '打开来源'); link(checking, 9, row, '#'+target); }
      locations.reconciliation.push({type:'bank_window',row,executed:c.executed,status:c.status});
    }
    rec.checks.forEach((c, i) => {
      let cpIndex = c.checkpoint_id != null ? cps.findIndex(p => TXT(p.id) === TXT(c.checkpoint_id)) : -1;
      if (cpIndex < 0 && c.source_refs) { const cpRef = c.source_refs.find(x => x.checkpoint_id != null || x.kind === 'checkpoint'); if (cpRef) cpIndex = cps.findIndex(p => TXT(p.id) === TXT(cpRef.checkpoint_id)); }
      if (cpIndex < 0) cpIndex = cps.findIndex((p, ix) => !locations.reconciliation.some(x => x.type === 'bank' && x.checkpoint_index === ix) && (!c.date || p.date === c.date) && (!c.label || p.description === c.label) && (!c.group || (Array.isArray(c.group) ? c.group[0] === p.entity && c.group[1] === p.acct && c.group[2] === p.currency : c.group === [p.entity, p.acct, p.currency].join('\u0001'))));
      if (cpIndex < 0) throw failure('无法定位勾稽检查点', { field: 'reconcile.checkpoint_id' });
      const cp = cps[cpIndex], cpId = cp.id == null ? '@checkpoint:' + cpIndex : TXT(cp.id), cpRow = cpRows.get(cpId), row = FIRST + locations.reconciliation.length;
      const group = c.fullkey || [cp.entity, cp.bank || '', cp.acct, cp.currency].join('\u0001');
      const old = previousActual.get(group), actualRef = ref(S.cp, 7, cpRow), executed = c.executed !== undefined ? c.executed : c.expected != null;
      const anchorRow = c.opening_ref && cpRows.get(TXT(c.opening_ref.checkpoint_id));
      const anchorRef = anchorRow ? ref(S.cp, 7, anchorRow) : old ? old.ref : null;
      let ids = (c.flow_ids || []).map(TXT);
      if (!c.flow_ids) ids = [...flowMap].filter(([, f]) => f.entity === cp.entity && f.acct === cp.acct && f.currency === cp.currency && (!old || f.date > old.date) && f.date <= cp.date).map(([id]) => id);
      const receipts = bankTotals(ids, 1), payments = bankTotals(ids, -1);
      const ambiguous = c.status === 'ambiguous_group';
      const openingValue = ambiguous ? '' : c.openingCents != null ? c.openingCents / 100 : old ? old.value : '';
      put(checking, 0, row, '银行余额'); put(checking, 1, row, [cp.entity, cp.bank || '', cp.acct, cp.currency, cp.date].join(' / '));
      put(checking, 2, row, openingValue, ambiguous ? '""' : anchorRef || (c.status === 'opening' ? actualRef : '""'), 'cross', 'amount');
      put(checking, 3, row, c.receiptsCents != null ? c.receiptsCents / 100 : ids.reduce((a, id) => a + Math.max(E.toCents(flowMap.get(id).amount_rounded), 0), 0) / 100, receipts + '/100', 'cross', 'amount');
      put(checking, 4, row, c.paymentsCents != null ? c.paymentsCents / 100 : ids.reduce((a, id) => a + Math.max(-E.toCents(flowMap.get(id).amount_rounded), 0), 0) / 100, payments + '/100', 'cross', 'amount');
      const expectedVal = c.expectedCents != null ? c.expectedCents / 100 : c.expected != null ? c.expected : '';
      put(checking, 5, row, executed ? expectedVal : '', executed ? `((${cents('C' + row)})+${receipts}-${payments})/100` : '""', 'cross', 'amount');
      put(checking, 6, row, c.actualCents != null ? c.actualCents / 100 : '', `IFERROR(IF(${actualRef}="","",${cents(`VALUE(${actualRef})`)}/100),"")`, 'cross', 'amount');
      put(checking, 7, row, executed ? (c.diffCents != null ? c.diffCents / 100 : Number(cp.balance) - Number(expectedVal)) : '', executed ? `(${cents('G' + row)}-${cents('F' + row)})/100` : '""', 'formula', 'amount');
      const statusLabels = { opening: '期初基准', missing_opening: '缺期初，未执行', missing_ending: '缺期末，未执行', missing_opening_and_ending: '缺期初和期末，未执行', missing_balance: '余额缺失，未执行', invalid_amount: '金额无效，未执行', invalid_date: '日期无效，未执行', ambiguous_group: '分组歧义，未执行' };
      const status = !executed ? statusLabels[c.status] || '未执行' : c.pass ? '通过' : '差异';
      put(checking, 8, row, status, executed ? `IF(${ref(S.cp, 9, cpRow)}<>"","回工具重新生成",IF(${cents('H' + row)}=0,"通过","差异"))` : q(status), 'warning');
      put(checking, 9, row, '打开检查点来源'); link(checking, 9, row, '#' + ref(S.cp, 8, cpRow));
      locations.reconciliation.push({ type: 'bank', checkpoint_id: cpId, checkpoint_index: cpIndex, row, executed });
      if (!ambiguous && c.actualCents != null) previousActual.set(group, { ref: actualRef, value: c.actualCents / 100, date: cp.date });
    });
    (rec.intervals || []).filter(c => !c.ending_ref && ['missing_ending', 'missing_opening_and_ending'].includes(c.status)).forEach(c => {
      const row = FIRST + locations.reconciliation.length, ids = (c.flow_ids || []).map(TXT).filter(id => flowRows.has(id));
      const receipt = bankTotals(ids, 1), payment = bankTotals(ids, -1);
      const openingRow = c.opening_ref && cpRows.get(TXT(c.opening_ref.checkpoint_id));
      const openingRef = openingRow ? ref(S.cp, 7, openingRow) : null;
      put(checking, 0, row, '银行区间'); put(checking, 1, row, [c.entity, c.bank, c.acct, c.currency, c.end_date].join(' / '));
      put(checking, 2, row, c.openingCents == null ? '' : c.openingCents / 100, openingRef || '""', 'cross', 'amount');
      put(checking, 3, row, c.receiptsCents == null ? '' : c.receiptsCents / 100, receipt + '/100', 'cross', 'amount');
      put(checking, 4, row, c.paymentsCents == null ? '' : c.paymentsCents / 100, payment + '/100', 'cross', 'amount');
      put(checking, 5, row, c.expectedCents == null ? '' : c.expectedCents / 100, openingRef ? `(${cents(openingRef)}+${receipt}-${payment})/100` : '""', 'cross', 'amount');
      put(checking, 6, row, '', '""', 'formula', 'amount'); put(checking, 7, row, '', '""', 'formula', 'amount');
      const label = c.status === 'missing_ending' ? '缺期末，未执行' : '缺期初和期末，未执行';
      put(checking, 8, row, label, q(label), 'warning');
      if (ids.length) { put(checking, 9, row, '打开区间首笔来源'); link(checking, 9, row, '#' + ref(S.sources, 0, sourceRow.get(ids[0]))); }
      locations.reconciliation.push({ type: 'interval', row, executed: false, status: c.status });
    });
    const mappingRow = FIRST + locations.reconciliation.length;
    put(checking, 0, mappingRow, '科目映射检查'); put(checking, 1, mappingRow, '现金三键及主体+科目码名称唯一性');
    put(checking, 8, mappingRow, '通过', `IFERROR(IF(AND(${bankCountOK},COUNTA('${S.coa}'!A5:A1048576)=${coaN},SUMPRODUCT(--(${bankStatus}<>""))=0,SUMPRODUCT(--(${coaStatus}<>""))=0),"通过","科目映射冲突、无效或行数改变，请修正后重新生成"),"科目映射冲突或无效，请修正后重新生成")`, 'warning');
    locations.mapping = { sheet: S.banks, rows: bankRows.map((b, i) => ({ row: FIRST + i, entity: b.entity, bank: b.bank, currency: b.currency, code: b.cash_code == null ? b.code : b.cash_code })), status: { sheet: S.checks, cell: 'I' + mappingRow } };
    locations.reconciliation.push({ type: 'mapping', row: mappingRow });
    const structural = FIRST + locations.reconciliation.length;
    put(checking, 0, structural, '结构检查'); put(checking, 1, structural, '输入/快照行数及修改警告');
    const counts = [['flows', flows.length], ['cp', cps.length], ['coa', coaN], ['banks', bankN], ['rules', rulePlans.length], ['ruleLines', Object.keys(locations.ruleLines || {}).length], ['je', jr - FIRST]];
    const countTests = counts.map(([k, n]) => `COUNTA(${q(S[k]).replace(/"/g, "'")}!A5:A1048576)=${n}`);
    const warningChecks = [flows.length ? `COUNTIF(${range(S.flows, FC.warning, flows.length)},"?*")=0` : 'TRUE', cps.length ? `COUNTIF(${range(S.cp, 9, cps.length)},"?*")=0` : 'TRUE', rulePlans.length ? `COUNTIF(${range(S.rules, 10, rulePlans.length)},"?*")=0` : 'TRUE', rulePlans.length ? `COUNTIF(${range(S.ruleLines, 11, Object.keys(locations.ruleLines || {}).length)},"?*")=0` : 'TRUE'];
    put(checking, 8, structural, '通过', `IFERROR(IF(AND(${[...countTests, ...warningChecks, ref(S.checks, 8, mappingRow) + '="通过"'].join(',')}),"通过","结构、分类、配对或科目映射改变，回工具重新生成"),"结构或科目映射无效，回工具重新生成")`, 'warning');
    locations.warnings = { sheet: S.checks, cell: 'I' + structural };
    projectRows(ws.je, journal, jr - FIRST, 24, jeHeaders.length, c => c >= 2 && c !== JC.source);
    projectRows(ws.checks, checking, structural - FIRST + 1, 10, checkHeaders.length, c => c >= 2 && c <= 8);
    const qualityRun = quality.run, checkedAt = qualityRun && (qualityRun.created_at || qualityRun.checked_at || qualityRun.at) || '';
    const qualityStatus = !qualityRun ? '未执行' : quality.stale ? '已过期，须回工具重新检查' : quality.verification === 'unverified' ? '未核验指纹，须回工具重新检查' : '导出时未过期；Excel编辑后须重新检查';
    const qualityInfo = { book_id: options.book && options.book.id || null, run_id: qualityRun && qualityRun.id || null, checked_at: checkedAt || null, exported_at: at, fingerprint: qualityRun && qualityRun.fingerprint || null, current_fingerprint: quality.current_fingerprint, checker_version: qualityRun && qualityRun.checker_version || null, stale: quality.stale, verification: quality.verification, status: qualityRun && qualityRun.status || 'unexecuted', summary: clone(quality.summary || {}), rules: (quality.rules || []).length, checks: (quality.checks || []).length, issues: (quality.issues || []).length, sheets: { rules: S.qualityRules, results: S.quality }, automatic_excel_recheck: false };
    const qualityPass = value => qualityRun && !quality.stale && quality.verification !== 'unverified' ? value === true ? '通过' : value === false ? '未通过' : '未执行 / 资料不全' : qualityRun ? '须重新检查' : '未执行';
    (quality.rules || []).forEach((rule, i) => [rule.id, rule.code, rule.name, rule.target, rule.severity, rule.enabled !== false, rule.block_generation === true, rule.match_expr || '', rule.message || '', rule.version == null ? '' : rule.version, rule.expression_version || 'legacy'].forEach((v, c) => put(ws.qualityRules, c, FIRST + i, v)));
    const summary = quality.summary || {}, runMessage = !qualityRun ? '本主体尚无已保存检查运行；不能据此判为通过。' : qualityRun.error || `执行${summary.executed || 0}项；未执行${summary.unexecuted || 0}项；问题${summary.issues || 0}项；检查器${qualityRun.checker_version || '未知'}。`;
    const qualityRow = (row, values) => [...values, checkedAt, qualityRun && qualityRun.fingerprint || '', qualityStatus].forEach((v, c) => put(ws.quality, c, row, v));
    qualityRow(FIRST, ['运行', qualityRun && qualityRun.id || '', '', '', '', '', qualityRun && qualityRun.status || 'unexecuted', qualityPass(summary.pass), '', runMessage, '', '', '']);
    let qr = FIRST + 1;
    (quality.checks || []).forEach(check => qualityRow(qr++, ['检查', qualityRun && qualityRun.id || '', check.quality_rule_id, check.code, check.target, '', check.enabled === false ? '已停用' : check.executed ? '已执行' : '未执行', qualityPass(check.pass), '', check.reason || check.name || '', '', '', '']));
    const showIssue = qualityModule()?.issueMessage || (issue => issue.message || '');
    (quality.issues || []).forEach(issue => {
      const sourceText = (issue.source_refs || []).map(r => [r.file_name || r.source_id || '', r.sheet_name || '', r.source_row == null ? '' : r.source_row].filter(v => v !== '').join(' / ')).join('；');
      const row = qr++, flowId = issue.flow_id == null ? (issue.flow_ids || [])[0] : issue.flow_id;
      qualityRow(row, ['问题 ' + TXT(issue.id), issue.run_id, issue.quality_rule_id, issue.code, issue.target || '', issue.severity, issue.executed === false ? '未执行' : issue.status || 'open', qualityPass(issue.pass), issue.block_generation === true, showIssue(issue), (issue.flow_ids || (flowId == null ? [] : [flowId])).map(TXT).join(', '), issue.voucher_id, sourceText]);
      if (sourceRow.has(TXT(flowId))) link(ws.quality, 12, row, '#' + ref(S.sources, 0, sourceRow.get(TXT(flowId))));
      else { const je = locations.je.find(l => TXT(l.voucher_id) === TXT(issue.voucher_id)); if (je) link(ws.quality, 12, row, '#' + ref(S.je, 0, je.row)); }
    });
    locations.quality = { ...qualityInfo, row: FIRST };
    if (quality.stale || quality.verification === 'unverified') warnings.push({ code: quality.stale ? 'quality_snapshot_stale' : 'quality_snapshot_unverified', message: qualityStatus + '；本簿仅保留历史检查快照，不自动执行程序质量规则。' });
    const uniqueWarnings = [...new Map(warnings.map(w => [JSON.stringify(w), w])).values()];
    Object.keys(ws).forEach(k => finishSheet(ws[k], sizes[k], !hiddenSheets.has(k)));
    wb.Workbook = wb.Workbook || {}; wb.Workbook.Sheets = wb.SheetNames.map(name => ({ name, Hidden: wb.Sheets[name]._excelOptions.hidden ? 1 : 0 }));
    const bytes = options.serialize === false ? null : serialize(wb, X, Z, { at });
    const stats = { flows: flows.length, vouchers: vouchers.length, je_rows: jr - FIRST, residual_rows: locations.je.filter(l => l.residual).length, checkpoints: cps.length, source_records: sources.length, formulas: wb.SheetNames.reduce((n, name) => n + Object.values(wb.Sheets[name]).filter(c => c && c.f).length, 0), warnings: uniqueWarnings.length };
    return { workbook: wb, bytes, blob: bytes ? new Blob([bytes], { type: MIME }) : null, warnings: uniqueWarnings, stats, locations, quality: qualityInfo, filename: '会计底稿.xlsx' };
  }
  function bookFilename(book) {
    const safe = TXT(book.name || book.id).replace(/[\u0000-\u001f<>:"/\\|?*]/g, '_').replace(/[. ]+$/g, '') || '未命名主体';
    return book.prefix + Array.from(safe).slice(0, 64).join('') + '_会计底稿.xlsx';
  }
  // Results already contain their FINAL sheet names. Assembly never rewrites formula text.
  function assemble(results, options) {
    options = options || {};
    const X = options.XLSX || global.XLSX, Z = global.JEZip, books = options.books || [], excelMode = options.excelMode || 'separate';
    if (!results.length) throw failure('请至少选择一个主体', { field: 'bookIds' });
    const at = options.at || new Date().toISOString(), stats = {};
    results.forEach(r => Object.entries(r.stats).forEach(([k, n]) => { stats[k] = (stats[k] || 0) + n; }));
    const warnings = [...(options.warnings || []), ...results.flatMap(r => r.warnings || [])];
    let workbooks;
    if (excelMode === 'combined') {
      const wb = X.utils.book_new(), headers = ['主体ID', '主体名称', '表组前缀', '流水', '公式JE', '核对', '流水数', 'JE数', '检查点数'];
      const directory = makeSheet(wb, X, '主体目录', headers, '各主体金额、主数据、规则映射和检查独立。点击表内链接进入对应主体，修改一个表组不会修改另一主体。');
      directory._sheetType = 'directory'; directory._excelOptions = { sheetType: 'directory', profile: 'orange', headerRow: 4, workpaper: true, protect: true, autoFilter: true, onePage: true, tab: 'processed' };
      books.forEach((b, i) => {
        const r = FIRST + i, result = results[i];
        [b.id, b.name, b.prefix, '打开流水', '打开公式JE', '打开核对', result.stats.flows, result.stats.vouchers, result.stats.checkpoints].forEach((v, c) => put(directory, c, r, v));
        [[3, 'flows'], [4, 'je'], [5, 'checks']].forEach(([c, k]) => link(directory, c, r, '#' + ref(b.sheets[k], 0, 1)));
      });
      finishSheet(directory, headers.length, true);
      for (const result of results) for (const name of result.workbook.SheetNames) {
        if (wb.Sheets[name]) throw failure('主体表名重复，无法合并', { field: 'sheetNames', sheet: name });
        X.utils.book_append_sheet(wb, result.workbook.Sheets[name], name);
      }
      wb.Props = { Title: '多主体会计公式底稿', Author: 'je-engine', CreatedDate: new Date(at) };
      wb.Workbook = { Sheets: wb.SheetNames.map(name => ({ name, Hidden: wb.Sheets[name]._excelOptions.hidden ? 1 : 0 })) };
      const bytes = serialize(wb, X, Z, { at });
      workbooks = [{ workbook: wb, bytes, blob: new Blob([bytes], { type: MIME }), filename: '多主体_会计底稿.xlsx', book_ids: books.map(b => b.id), stats, warnings, quality: results.map(r => r.quality), locations: { books: Object.fromEntries(books.map((b, i) => [b.id, results[i].locations])), directory: '主体目录' } }];
    } else {
      workbooks = results.map((r, i) => {
        const bytes = r.bytes || serialize(r.workbook, X, Z, { at });
        return { ...r, bytes, blob: new Blob([bytes], { type: MIME }), filename: options.legacy ? '会计底稿.xlsx' : bookFilename(books[i]), book_ids: [books[i].id] };
      });
    }
    let bytes, blob, filename;
    if (workbooks.length === 1) ({ bytes, blob, filename } = workbooks[0]);
    else {
      bytes = Z.build(workbooks.map(r => ({ name: r.filename, bytes: r.bytes })), { at });
      blob = new Blob([bytes], { type: 'application/zip' }); filename = '分主体_会计底稿.zip';
    }
    return { bytes, blob, filename, workbooks, books: books.map(({ id, name, prefix, sheets }) => ({ id, name, prefix, sheets })), quality: results.map(r => r.quality), warnings, stats, excelMode };
  }
  function buildBooks(dump, options) {
    options = options || {};
    const plan = planBooks(dump, options), sources = options.sources, coverage = options.sourceCoverage;
    const results = plan.books.map(b => {
      try {
        const ownSources = sources ? sources.filter(s => plan.legacy || b.sourceIds.includes(TXT(s.id || s.sha256))) : b.state.sources;
        const r = build(b.state, b.master, { ...options, sheetNames: b.sheets, sources: ownSources, sourceCoverage: coverage, globalFlows: (dump.stores || dump).flows || [], book: plan.legacy ? null : b, qualitySnapshot: qualitySnapshot(dump, plan.legacy ? null : b.id), serialize: false });
        r.warnings = r.warnings.map(w => ({ ...w, ...(plan.legacy ? {} : { book_id: b.id }) }));
        return r;
      } catch (e) {
        if (e.diagnostics) e.diagnostics = e.diagnostics.map(d => ({ ...d, book_id: b.id, book_name: b.name }));
        throw e;
      }
    });
    return assemble(results, { ...options, books: plan.books, warnings: plan.warnings, legacy: plan.legacy, excelMode: plan.excelMode });
  }
  const api = { build, buildBooks, planBooks, assemble, qualitySnapshot, references, metaBook, portableMeta, bookStores: BOOK_STORES, fromDump, normalizeMaster, sheets: S, flowColumns: FC, jeColumns: JC };
  global.JEWorkpaper = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);


/* Lossless originals + selected-book dependency closure + genuine formula workpapers. No store mutation. */
(function (global) {
  'use strict';
  const text = v => v == null ? '' : String(v);
  const copy = v => JSON.parse(JSON.stringify(v));
  function error(reason, fields) { const e = new Error('资产包无法生成：' + reason); e.name = 'JEAssetPackError'; e.diagnostics = [Object.assign({ reason }, fields || {})]; return e; }
  function safeName(value) {
    let s = String(value || '未命名原件').replace(/\\/g, '/').split('/').pop();
    s = s.replace(/[\u0000-\u001f<>:"/\\|?*]/g, '_').replace(/[. ]+$/g, '');
    if (!s || s === '.' || s === '..') s = '未命名原件';
    if (/^(CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\.|$)/i.test(s)) s = '_' + s;
    return s;
  }
  function uniqueName(name, used) {
    const safe = safeName(name), dot = safe.lastIndexOf('.'), base = dot > 0 ? safe.slice(0, dot) : safe, ext = dot > 0 ? safe.slice(dot) : '';
    let candidate = safe, i = 1;
    while (used.has(candidate.toLocaleLowerCase())) candidate = base + ' (' + (++i) + ')' + ext;
    used.add(candidate.toLocaleLowerCase()); return candidate;
  }
  function decodeBase64(value, sourceId) {
    if (typeof value !== 'string') throw error('原件内容不是Base64文本', { source_id: sourceId });
    const s = value.replace(/\s/g, '');
    if (s && (s.length % 4 || (s.length % 4 || /[^A-Za-z0-9+/=]/.test(s) || s.indexOf("=") !== -1 && !/^[^=]*={1,2}$/.test(s)))) throw error('原件Base64编码无效', { source_id: sourceId });
    if (typeof atob === 'function') { const raw = atob(s); return Uint8Array.from(raw, c => c.charCodeAt(0)); }
    if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(s, 'base64'));
    throw error('当前浏览器不支持Base64解码');
  }
  async function sha256(value) {
    const b = global.JEZip.bytes(value);
    if (global.crypto && global.crypto.subtle) return [...new Uint8Array(await global.crypto.subtle.digest('SHA-256', b))].map(n => n.toString(16).padStart(2, '0')).join('');
    if (typeof require === 'function') return require('crypto').createHash('sha256').update(b).digest('hex');
    throw error('当前环境无法校验SHA-256，请使用本机启动方式打开工具');
  }
  function locator(record, kind, reason) {
    return { record_type: kind, record_id: record.id == null ? null : record.id, book_id: record.book_id || null, source_id: record.source_id == null ? null : text(record.source_id), batch_id: record.batch_id == null ? null : record.batch_id, file_name: record.file_name || record.source_file || null, sheet_name: record.sheet_name || record.sheet || null, source_row: record.source_row == null ? record.row == null ? null : record.row : record.source_row, reason };
  }
  function unique(rows) { return [...new Map(rows.map(r => [JSON.stringify(r), r])).values()]; }
  // Pure preview: the same plan is consumed by build(), including the JSON byte policy.
  function plan(dump, options) {
    options = options || {};
    const W = global.JEWorkpaper;
    if (!dump || !dump.stores) throw error('备份格式必须包含stores');
    if (!W) throw error('缺少JEWorkpaper模块');
    const selected = W.planBooks(dump, options), stores = dump.stores, selectedIds = new Set(selected.bookIds);
    const sourceIds = new Set(selected.books.flatMap(b => b.sourceIds)), batchIds = new Set(selected.books.flatMap(b => b.batchIds));
    const includeSharedOriginals = options.includeSharedOriginals !== false, warnings = selected.warnings.slice(), owners = new Map(), unknown = new Set();
    const observe = (record, bookId) => {
      const sids = new Set(); W.references(record, sids, new Set());
      for (const sid of sids) {
        if (!owners.has(sid)) owners.set(sid, new Set());
        if (bookId) owners.get(sid).add(bookId); else unknown.add(sid);
      }
    };
    for (const kind of W.bookStores) for (const row of stores[kind] || []) observe(row, row.book_id && text(row.book_id));
    for (const row of stores.batch_books || []) {
      const bookId = row.book_id && text(row.book_id); observe(row, bookId);
      for (const batch of stores.batches || []) if (text(batch.id) === text(row.batch_id)) observe(batch, bookId);
    }
    for (const row of stores.meta || []) if (W.portableMeta(row)) observe(row, W.metaBook(row));
    const scopedStores = selected.legacy ? copy(stores) : Object.fromEntries(W.bookStores.map(k => [k, copy((stores[k] || []).filter(r => selectedIds.has(text(r.book_id))))]));
    if (!selected.legacy) {
      scopedStores.books = copy(selected.allBooks.filter(b => selectedIds.has(b.id)));
      scopedStores.batch_books = copy((stores.batch_books || []).filter(r => selectedIds.has(text(r.book_id))));
      scopedStores.batches = copy((stores.batches || []).filter(r => batchIds.has(text(r.id))));
      // Global migration/backup snapshots can contain the entire database. They are never copied.
      scopedStores.meta = copy((stores.meta || []).filter(r => selectedIds.has(W.metaBook(r)) && W.portableMeta(r)));
      const excludedMeta = (stores.meta || []).filter(r => selectedIds.has(W.metaBook(r)) && !W.portableMeta(r)).length;
      if (excludedMeta) warnings.push({ code: 'excluded_snapshot_meta', count: excludedMeta, message: '主体元数据中的嵌套全库快照或原件字节已剔除，避免选包携带未选主体。' });
      const schemaVersion = dump._ver >= 4 ? 4 : 3;
      scopedStores.meta.push({ id: 'schema_v' + schemaVersion, key: 'schema_v' + schemaVersion, value: schemaVersion });
      const count = (stores.sources || []).filter(s => !sourceIds.has(text(s.id || s.sha256)) && !(owners.get(text(s.id || s.sha256)) || new Set()).size).length;
      if (count) warnings.push({ code: 'unassigned_sources', count, message: '未关联主体的原件未猜测归属，未放入选包；原库保留。' });
    }
    const candidates = selected.legacy ? stores.sources || [] : (stores.sources || []).filter(s => sourceIds.has(text(s.id || s.sha256)));
    const seen = new Set(), originals = candidates.map(source => {
      const id = text(source.id || source.sha256);
      if (!id || seen.has(id)) throw error(id ? '原件ID重复' : '原件记录缺少ID', { field: 'sources.id', source_id: id });
      seen.add(id);
      const linked = [...(owners.get(id) || [])].sort(), declared = Array.isArray(source.content_book_ids) && source.content_book_ids.length ? source.content_book_ids.map(text) : null;
      const shared = linked.length > 1 || linked.some(id => !selectedIds.has(id)) || declared && (declared.length > 1 || declared.some(id => !selectedIds.has(id)));
      // A reference proves linkage, not the contents of every sheet in the archived file.
      const content_scope = shared ? 'shared' : selected.legacy || !declared || unknown.has(id) ? 'unknown' : 'selected';
      const included = includeSharedOriginals || content_scope === 'selected';
      const hasBytes = typeof source.content_b64 === 'string';
      const status = !included ? 'excluded' : hasBytes ? 'pending_verification' : 'missing';
      const item = { id, sha256: source.sha256 || null, names: [...new Set([source.name, ...(source.names || [])].filter(n => typeof n === 'string' && n !== ''))], kind: source.kind || '', at: source.at || null, status, included, content_scope, linked_book_ids: linked, content_book_ids: declared, may_contain_unselected: content_scope !== 'selected', bytes_in_json: included && hasBytes, paths: [], size: source.size == null ? null : source.size };
      if (content_scope !== 'selected') warnings.push({ code: content_scope === 'shared' ? 'shared_original_content' : 'unknown_original_content_scope', source_id: id, message: (content_scope === 'shared' ? '原件关联多个主体，完整字节可能包含未选主体。' : '原件内容范围未知；不能仅凭引用推断文件全部内容属于所选主体。') + (included && hasBytes ? 'ZIP原件及backup.json的Base64将同时保留完整字节。' : 'ZIP及backup.json均不携带此原件字节。') });
      if (included && !hasBytes) warnings.push({ code: 'missing_source_bytes', source_id: id, message: '原件记录存在但未保存原始字节；仅保留缺件定位。' });
      return item;
    });
    const byId = new Map(originals.map(s => [s.id, s])), missing_sources = [];
    function inspectRefs(record, kind) {
      if (!record || typeof record !== 'object') return;
      if (Array.isArray(record)) { record.forEach(r => inspectRefs(r, kind)); return; }
      if (record.source_id != null && record.source_id !== '') {
        const item = byId.get(text(record.source_id));
        if (!item || item.status === 'excluded' || item.status === 'missing') missing_sources.push(locator(record, kind, item && item.status === 'excluded' ? '原件按内容范围排除' : '原件字节未取得'));
      }
      for (const [k, value] of Object.entries(record)) if (value && typeof value === 'object') inspectRefs(value, kind + '.' + k);
    }
    for (const kind of [...W.bookStores, 'batches', 'batch_books', 'meta']) for (const row of scopedStores[kind] || []) {
      inspectRefs(row, kind);
      if (['flows', 'checkpoints'].includes(kind) && !row.source_id && !(row.source_refs || []).some(r => r.source_id)) missing_sources.push(locator(row, kind, '历史记录未保存原件ID'));
    }
    for (const sid of sourceIds) if (!byId.has(sid)) missing_sources.push({ record_type: 'dependency', source_id: sid, reason: '原件记录不存在' });
    const keep = new Set(originals.filter(s => s.included && s.bytes_in_json).map(s => s.id));
    scopedStores.sources = copy(candidates.filter(s => keep.has(text(s.id || s.sha256))));
    if (!selected.legacy) for (const book of selected.books) {
      const ids = book.sourceIds.filter(id => !keep.has(id));
      if (!ids.length) continue;
      const id = 'source_gaps:' + book.id, existing = scopedStores.meta.find(r => r.id === id);
      const prior = existing && existing.value && Array.isArray(existing.value.source_ids) ? existing.value.source_ids : [];
      const declaration = { id, book_id: book.id, key: 'source_gaps', value: { source_ids: [...new Set([...prior, ...ids])].sort(), reason: 'excluded_by_export' } };
      if (existing) Object.assign(existing, declaration); else scopedStores.meta.push(declaration);
    }
    const missing = unique(missing_sources);
    if ((!selected.legacy && missing.length) || originals.some(s => s.status === 'missing' || s.status === 'excluded')) {
      scopedStores.meta = scopedStores.meta || [];
      scopedStores.meta.push({ id: 'asset_pack_missing_sources', key: 'asset_pack_missing_sources', value: { sources: originals.filter(s => s.status === 'missing' || s.status === 'excluded'), records: missing } });
    }
    const scopedDump = { ...copy(dump), stores: scopedStores };
    // Revision/CAS state belongs to the live database, not a portable selected-book restore.
    if (!selected.legacy) { delete scopedDump._rev; delete scopedDump._local_rev; }
    return { ...selected, includeSharedOriginals, originals, missing_sources: missing, warnings: unique(warnings), scopedDump };
  }
  async function build(dump, options) {
    options = options || {};
    const Z = global.JEZip, W = global.JEWorkpaper;
    if (!Z || !W) throw error('缺少JEZip / JEWorkpaper模块');
    const detail = typeof options.onDetail === 'function' ? options.onDetail : null;
    if (detail) await detail('核对所选主体、备份范围与原件引用');
    const preview = plan(dump, options), sources = preview.scopedDump.stores.sources, entries = [], sourcePaths = {}, used = new Set();
    const at = options.at || new Date().toISOString();
    const manifest = { format: 'je-engine-asset-pack', version: 2, created_at: at, book_ids: preview.bookIds, books: preview.books.map(({ id, name, prefix, sheets }) => ({ id, name, prefix, sheets })), excel_mode: preview.excelMode, include_shared_originals: preview.includeSharedOriginals, workpaper: { target: 'Microsoft 365', scope: '分录及核对按本行索引取数；金额、FX、摘要与科目映射实时计算；规则及配对按导出时范围固定' }, workpapers: [], backup: { path: 'backup.json', format: dump._app || 'je-engine', version: dump._ver == null ? 1 : dump._ver, book_ids: preview.bookIds, original_bytes_policy: '与ZIP原件同范围；共享/未知范围包含完整字节时，JSON亦包含完整Base64' }, originals: copy(preview.originals), missing_sources: preview.missing_sources, files: [], warnings: [] };
    const retained = manifest.originals.filter(item => item.included && item.bytes_in_json);
    for (const [i, item] of retained.entries()) {
      if (detail && i % 16 === 0) await detail('校验原件 SHA（' + (i + 1) + '/' + retained.length + '）');
      const source = sources.find(s => text(s.id || s.sha256) === item.id), bytes = decodeBase64(source.content_b64, item.id), digest = await sha256(bytes);
      if (source.sha256 && text(source.sha256).toLowerCase() !== digest) throw error('原件SHA-256与归档记录不符', { source_id: item.id, field: 'sha256' });
      if (source.size != null && Number(source.size) !== bytes.length) throw error('原件字节数与归档记录不符', { source_id: item.id, field: 'size' });
      item.sha256 = digest; item.size = bytes.length; item.status = 'archived';
      for (const name of item.names.length ? item.names : [item.id + '.bin']) {
        const p = '原件/' + uniqueName(name, used); entries.push({ name: p, bytes, readonly: true }); item.paths.push(p);
        manifest.files.push({ path: p, kind: 'original', source_id: item.id, original_name: name, content_scope: item.content_scope, may_contain_unselected: item.may_contain_unselected, size: bytes.length, sha256: digest });
      }
      sourcePaths[item.id] = item.paths[0];
    }
    if (detail) await detail('生成各主体的真实公式 Excel');
    const built = W.buildBooks(dump, { ...(options.workpaper || {}), ...options, XLSX: options.XLSX || (options.workpaper || {}).XLSX, at, sources, sourcePaths, sourceCoverage: manifest.originals });
    for (const workpaper of built.workbooks) {
      entries.push({ name: workpaper.filename, bytes: workpaper.bytes });
      const item = { path: workpaper.filename, kind: 'workpaper', book_ids: workpaper.book_ids, stats: workpaper.stats, size: workpaper.bytes.length, sha256: await sha256(workpaper.bytes) };
      manifest.files.push(item); manifest.workpapers.push(item);
    }
    manifest.workpaper.path = built.workbooks.length === 1 ? built.workbooks[0].filename : null;
    manifest.workpaper.stats = built.stats;
    manifest.quality = { scope: '所选主体已保存的质量规则、运行与问题；Excel仅提供只读检查快照，编辑Excel后须回工具重新检查', automatic_excel_recheck: false, books: built.quality || [], stores: Object.fromEntries(['quality_rules', 'quality_runs', 'quality_issues'].map(k => [k, (preview.scopedDump.stores[k] || []).length])) };
    manifest.backup.scoped_stores = Object.keys(preview.scopedDump.stores);
    if (detail) await detail('序列化主体账套备份和文件清单');
    const backupBytes = Z.utf8(JSON.stringify(preview.scopedDump, null, 2));
    entries.push({ name: 'backup.json', bytes: backupBytes });
    const backupSha = await sha256(backupBytes);
    manifest.files.push({ path: 'backup.json', kind: 'backup', size: backupBytes.length, sha256: backupSha }); manifest.backup.sha256 = backupSha;
    const warnings = [...preview.warnings, ...built.warnings];
    if (manifest.missing_sources.length) warnings.push({ code: 'legacy_missing_originals', count: manifest.missing_sources.length, message: '部分来源原件缺失或按范围排除；定位见manifest和backup.meta，未补造无字节sources记录。' });
    manifest.warnings = unique(warnings);
    entries.push({ name: 'manifest.json', bytes: Z.utf8(JSON.stringify(manifest, null, 2)) });
    if (detail) await detail('打包 ZIP');
    const bytes = Z.build(entries, { at }), filename = options.filename || '会计资产包_' + at.slice(0, 10).replace(/-/g, '') + '.zip';
    return { blob: new Blob([bytes], { type: 'application/zip' }), bytes, manifest, filename, workpaper: built.workbooks.length === 1 ? built.workbooks[0] : built, workpapers: built.workbooks, workbooks: built.workbooks, books: built.books, warnings: manifest.warnings };
  }
  const api = { build, plan, preview: plan, safeName, uniqueName, sha256 };
  global.JEAssetPack = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);


/* Stable native-input autocomplete and closed preset insertion toolbar. */
(function (global) {
  'use strict';
  const attached = new WeakMap();
  let nextId = 1;
  function catalog() { return global.JERuleCatalog || (typeof require === 'function' ? require('./rule_catalog.js') : null); }
  function quotedAt(text, caret) {
    let quoted = false;
    for (let i = 0; i < caret; i++) {
      if (text[i] !== '"') continue;
      if (quoted && text[i + 1] === '"' && i + 1 < caret) { i++; continue; }
      quoted = !quoted;
    }
    return quoted;
  }
  function completionAt(text, caret) {
    text = String(text || ''); caret = Math.max(0, Math.min(text.length, caret));
    if (quotedAt(text, caret)) return null;
    const before = text.slice(0, caret), brace = before.match(/\{\{([^{}]*)$/);
    if (brace) {
      const start = caret - brace[0].length, rest = text.slice(caret).match(/^[A-Za-z0-9_. \u4e00-\u9fff]*(?:\}\})?/)[0];
      return { start, end: caret + rest.length, prefix: brace[1].trim().toLowerCase(), kind: 'field' };
    }
    const word = before.match(/[A-Za-z_\u4e00-\u9fff][A-Za-z0-9_.\u4e00-\u9fff]*$/);
    if (!word || /^(AND|OR|NOT|TRUE|FALSE)$/i.test(word[0])) return null;
    const suffix = text.slice(caret).match(/^[A-Za-z0-9_.\u4e00-\u9fff]*/)[0];
    if (text[caret + suffix.length] === '(') return null;
    return { start: caret - word[0].length, end: caret + suffix.length, prefix: word[0].toLowerCase(), kind: 'prefix' };
  }
  function candidates(text, caret, target) {
    const range = completionAt(text, caret);
    if (!range) return [];
    return catalog().fields(target || 'flow').filter(f => [f.key, f.label].concat(f.aliases || [])
      .some(s => s.toLowerCase().startsWith(range.prefix))).map(f => ({ key: f.key, label: f.label, type: f.type,
        text: '{{' + f.key + '}}', range }));
  }
  function attach(input, options) {
    if (!input || !input.ownerDocument || typeof input.addEventListener !== 'function') throw new Error('规则输入框必须是原生input或textarea');
    const opts = options || {}, target = opts.target || 'flow', C = catalog();
    C.fields(target); // Reject a wrong target before mutating DOM.
    if (attached.has(input)) attached.get(input).dispose();
    const doc = input.ownerDocument, win = doc.defaultView || global, listeners = [], restores = new Map();
    const popup = doc.createElement('div'), toolbar = opts.toolbar === false ? null : doc.createElement('div');
    const id = 'je-rule-options-' + nextId++;
    popup.id = id; popup.className = 'je-rule-input-popup'; popup.hidden = true;
    popup.setAttribute('role', 'listbox'); popup.setAttribute('aria-label', '规则插入候选');
    if (toolbar) { toolbar.className = 'je-rule-input-toolbar'; toolbar.setAttribute('role', 'toolbar'); toolbar.setAttribute('aria-label', '预设逻辑与业务动作'); }
    let disposed = false, composing = false, items = [], selected = 0, mode = 'fields';
    let selection = { start: input.selectionStart || 0, end: input.selectionEnd || 0 };
    function setAttr(name, value) {
      if (!restores.has(name)) restores.set(name, input.getAttribute(name));
      input.setAttribute(name, value);
    }
    setAttr('aria-autocomplete', 'list'); setAttr('aria-controls', id); setAttr('aria-expanded', 'false');
    setAttr('autocomplete', 'off'); setAttr('aria-activedescendant', '');
    function listen(el, name, fn, opts) { el.addEventListener(name, fn, opts); listeners.push([el, name, fn, opts]); }
    function remember() {
      if (typeof input.selectionStart === 'number') selection = { start: input.selectionStart, end: input.selectionEnd };
    }
    function close() {
      popup.hidden = true; items = []; input.setAttribute('aria-expanded', 'false'); input.removeAttribute('aria-activedescendant');
    }
    function position() {
      if (popup.hidden || !input.getBoundingClientRect) return;
      const r = input.getBoundingClientRect(), width = Math.max(240, Math.min(520, r.width));
      const vw = win.innerWidth || 1024, vh = win.innerHeight || 768;
      popup.style.width = Math.min(width, vw - 16) + 'px';
      popup.style.left = Math.max(8, Math.min(r.left, vw - width - 8)) + 'px';
      popup.style.top = Math.max(8, Math.min(r.bottom + 4, vh - Math.min(260, popup.scrollHeight || 260) - 8)) + 'px';
    }
    function focus() { try { input.focus({ preventScroll: true }); } catch (_) { input.focus(); } }
    function dispatch() {
      const EventCtor = win.Event || global.Event;
      input.dispatchEvent(new EventCtor('input', { bubbles: true }));
    }
    function insert(text, range) {
      if (disposed || input.disabled || input.readOnly) return false;
      if (!range && doc.activeElement === input) remember();
      const r = range || selection, value = String(input.value || ''), start = Math.min(r.start, value.length), end = Math.min(r.end, value.length);
      text = String(text);
      if (typeof input.setRangeText === 'function') input.setRangeText(text, start, end, 'end');
      else { input.value = value.slice(0, start) + text + value.slice(end); if (input.setSelectionRange) input.setSelectionRange(start + text.length, start + text.length); }
      focus(); selection = { start: start + text.length, end: start + text.length };
      close(); dispatch(); close();
      return true;
    }
    function choose(index) { const item = items[index]; if (item) insert(item.text, item.range); }
    function highlight(index) {
      selected = (index + items.length) % items.length;
      Array.from(popup.children).forEach((el, i) => { el.setAttribute('aria-selected', i === selected ? 'true' : 'false');
        el.classList.toggle('is-active', i === selected); });
      const active = popup.children[selected];
      if (active) { input.setAttribute('aria-activedescendant', active.id); if (active.scrollIntoView) active.scrollIntoView({ block: 'nearest' }); }
    }
    function show(list, kind) {
      close(); if (!list.length || disposed || composing || input.disabled || input.readOnly) return;
      mode = kind || 'fields'; items = list; selected = 0; popup.replaceChildren();
      items.forEach((item, i) => {
        const el = doc.createElement('button'); el.type = 'button'; el.id = id + '-' + i; el.tabIndex = -1;
        el.className = 'je-rule-input-option'; el.setAttribute('role', 'option');
        const name = doc.createElement('span'), detail = doc.createElement('small');
        name.textContent = item.label; detail.textContent = item.key ? '{{' + item.key + '}} · ' + item.type : item.text;
        el.append(name, detail);
        el.addEventListener('pointerdown', e => e.preventDefault());
        el.addEventListener('mousedown', e => e.preventDefault());
        el.addEventListener('click', e => { e.preventDefault(); choose(i); });
        popup.append(el);
      });
      popup.hidden = false; input.setAttribute('aria-expanded', 'true'); position(); highlight(0);
    }
    function refresh() {
      if (disposed || composing || doc.activeElement !== input) { close(); return; }
      remember(); if (selection.start !== selection.end) { close(); return; }
      show(candidates(input.value, selection.start, target), 'fields');
    }
    function showFields() {
      focus(); show(C.fields(target).map(f => ({ key: f.key, label: f.label, type: f.type, text: '{{' + f.key + '}}', range: selection })), 'toolbar');
    }
    if (toolbar) {
      function button(label, action) {
        const b = doc.createElement('button'); b.type = 'button'; b.textContent = label;
        listen(b, 'pointerdown', e => e.preventDefault()); listen(b, 'mousedown', e => e.preventDefault());
        listen(b, 'click', e => { e.preventDefault(); action(); }); toolbar.append(b);
      }
      button('字段', showFields);
      const labels = { logic: '预设逻辑', business: '业务动作', math: '金额', text: '摘要', date: '日期' }, all = C.presets(target);
      Object.keys(labels).forEach(group => {
        const presets = all.filter(p => p.group === group); if (!presets.length) return;
        button(labels[group], () => { focus(); show(presets.map(p => ({ label: p.label, text: p.template, range: selection })), 'toolbar'); });
      });
    }
    // Native dialogs put their descendants in the top layer; keep popup there too.
    const host = opts.popupHost || (input.closest && input.closest('dialog')) || doc.body || input.parentNode;
    host.append(popup);
    if (toolbar && input.parentNode) input.parentNode.insertBefore(toolbar, input.nextSibling);
    listen(input, 'input', refresh); listen(input, 'focus', remember); listen(input, 'select', remember);
    listen(input, 'click', refresh); listen(input, 'keyup', e => { remember(); if (!['ArrowDown', 'ArrowUp', 'Enter', 'Escape'].includes(e.key) && !composing) refresh(); });
    listen(input, 'blur', () => { remember(); close(); });
    listen(input, 'compositionstart', () => { composing = true; close(); });
    listen(input, 'compositionend', () => { composing = false; refresh(); });
    listen(input, 'keydown', e => {
      if (disposed || composing || e.isComposing || e.keyCode === 229) return;
      if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && popup.hidden) { refresh(); if (!popup.hidden) { e.preventDefault(); return; } }
      if (popup.hidden) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); highlight(selected + (e.key === 'ArrowDown' ? 1 : -1)); }
      else if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); choose(selected); }
      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
      else if (mode === 'toolbar' && e.key !== 'Tab') close();
    });
    if (win.addEventListener) { listen(win, 'resize', position); listen(win, 'scroll', position, true); }
    const api = { element: input, insert, refresh, close, showFields,
      dispose() {
        if (disposed) return; close(); disposed = true;
        listeners.forEach(([el, name, fn, o]) => el.removeEventListener(name, fn, o));
        popup.remove(); if (toolbar) toolbar.remove();
        restores.forEach((v, name) => { if (v == null) input.removeAttribute(name); else input.setAttribute(name, v); });
        if (attached.get(input) === api) attached.delete(input);
      },
    };
    attached.set(input, api); return api;
  }
  global.JERuleInput = { attach, candidates, completionAt };
  if (typeof module !== 'undefined' && module.exports) module.exports = global.JERuleInput;
})(typeof window !== 'undefined' ? window : globalThis);


/* Independent, framework-free rule editor. Integration: JERuleEditor.render(view, ctx).
 * ctx: {h,state,store,scopeId?,revision?,atomic?,engine,formula,masterData,
 *       loadAll,render,toast,saveFlows,reclassify,confirmBackup,confirm?,
 *       catalog?,ruleInput?,exportRules?(rows):Promise,downloadTemplate?():Promise}.
 * legacyTestFallback:true is an explicit, test-only path for pre-catalog fixtures.
 * Production without the preset modules is read-only; it never offers raw functions.
 * atomic(async scopedStore => ...) must commit/rollback all writes once; only its
 * scopedStore is used inside the callback. loadAll/render run after commit.
 * Hosts must await canLeave(view) or dispose(view) before navigation/book changes.
 * Both return false while busy or when a dirty discard is declined. No seeding/data reads.
 */
(function (global) {
  'use strict';

  // A view owns one stable dialog. Explicit book IDs survive replacement state projections.
  const views = new WeakMap();
  const scopeOf = ctx => ctx.scopeId == null ? ctx.state : String(ctx.scopeId);
  const own = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
  const clone = value => value == null ? value : JSON.parse(JSON.stringify(value));
  const text = value => value == null ? '' : String(value);
  const sameId = (a, b) => a != null && b != null && String(a) === String(b);
  const generated = flow => (flow.voucher_id != null && flow.voucher_id !== '') || flow.status === 'vouchered';
  const referenceFields = ['rule_code', 'auto_rule_code', 'rule_override', 'manual_rule_code', 'rule_override_code'];
  const lineFields = [
    ['account_expr', '科目公式'], ['amount_expr', 'USD 金额公式'],
    ['amount_orig_expr', '原币金额公式'], ['currency_expr', '币种公式'],
    ['desc_expr', '摘要公式'], ['project_expr', '项目公式'],
  ];
  const groupDefault = 'TEXT(date,"yyyy-mm-dd")&"|"&entity';
  const presetGroupDefault = 'TEXT({{date}},"yyyy-mm-dd")&"|"&{{entity}}';
  const ruleKey = rule => rule.id != null ? 'id:' + rule.id : 'code:' + rule.code;
  const literal = value => '"' + text(value).replace(/"/g, '""') + '"';

  function dependencies(ctx) {
    return {
      engine: ctx.engine || global.JEEngine,
      formula: ctx.formula || global.JEFormula,
      settings: ctx.settings || global.JESettings,
      catalog: ctx.catalog || global.JERuleCatalog,
      ruleInput: ctx.ruleInput || global.JERuleInput,
      legacyTestFallback: ctx.legacyTestFallback === true,
    };
  }

  // An edited/copied import keeps evidence, but no longer belongs to the old cleanup batch.
  function manualOwnership(rule, action, source) {
    const next = clone(rule), previousBatch = next.import_batch_id;
    if (previousBatch != null) {
      next.source_refs = clone(next.source_refs || []);
      if (!next.source_refs.some(ref => sameId(ref.batch_id, previousBatch))) next.source_refs.push({ batch_id: previousBatch });
      next.ownership_history = clone(next.ownership_history || []);
      next.ownership_history.push({ import_batch_id: previousBatch, action, at: new Date().toISOString() });
    }
    delete next.import_batch_id;
    next.ownershipversion = 1; next.ownership = 'manual';
    if (source) next.copied_from_rule = { id: source.id, code: source.code };
    return next;
  }

  function presetDraft(rule, options) {
    const deps = dependencies(options || {});
    if (deps.legacyTestFallback) return { rule: editable(rule), readOnly: false, diagnostics: [] };
    if (!deps.catalog || typeof deps.catalog.toPresetRule !== 'function' || !deps.ruleInput || typeof deps.ruleInput.attach !== 'function')
      return { rule: clone(rule), readOnly: true, diagnostics: ['预设规则组件尚未载入，请重新打开新版程序；当前仅可查看原规则。'] };
    try {
      const converted = deps.catalog.toPresetRule(clone(rule));
      if (!converted || converted.ok === false) return { rule: clone(rule), readOnly: true,
        diagnostics: converted && (converted.diagnostics || converted.errors) || ['旧表达式无法无损转换，请保留原规则并联系维护者。'] };
      const result = editable(converted);
      if (rule.expression_version !== 'preset-v1') {
        result.migration_snapshot = clone(rule);
        result.expression_version = 'preset-v1';
      }
      return { rule: result, readOnly: false, diagnostics: [] };
    } catch (failure) { return { rule: clone(rule), readOnly: true, diagnostics: ['旧规则转换失败：' + failure.message] }; }
  }

  function filterRules(rules, filter) {
    const query = text(filter && filter.query).trim().toLowerCase(), status = filter && filter.status || 'all';
    return (rules || []).filter(rule => (status === 'all' || bool(rule.enabled, true) === (status === 'enabled')) &&
      (!query || [rule.code, rule.name, rule.match_expr, rule.note].some(value => text(value).toLowerCase().includes(query))))
      .slice().sort((a, b) => Number(a.priority == null ? 100 : a.priority) - Number(b.priority == null ? 100 : b.priority));
  }

  // Legacy text booleans are converted at the editor boundary; persisted values are booleans.
  function bool(value, fallback) {
    if (typeof value === 'boolean') return value;
    if (/^(false|0|no|否|停用)$/i.test(text(value).trim())) return false;
    if (/^(true|1|yes|是|启用)$/i.test(text(value).trim())) return true;
    return fallback;
  }

  function editable(rule) {
    const draft = clone(rule);
    draft.enabled = bool(draft.enabled, true);
    draft.pairing = draft.pairing && typeof draft.pairing === 'object' ? draft.pairing : { mode: 'none' };
    draft.pairing.mode = draft.pairing.mode || 'none';
    draft.lines = Array.isArray(draft.lines) ? draft.lines.map(line => line && typeof line === 'object' && !Array.isArray(line) ? line : newLine()) : [];
    draft.direction = draft.direction || 'sign_flip';
    draft.tiny_policy = draft.tiny_policy || 'skip';
    return draft;
  }

  function newLine(side, options) {
    const field = name => options && options.legacyTestFallback ? name : '{{' + name + '}}';
    return {
      side: side || 'debit', account_expr: '', amount_expr: 'ROUND(ABS(' + field('amount_usd') + '),2)',
      amount_orig_expr: 'ROUND(ABS(' + field('amount_rounded') + '),2)', currency_expr: field('currency'),
      desc_expr: field('description'), project_expr: field('project'),
    };
  }

  function uniqueCode(base, rules) {
    const codes = new Set((rules || []).map(r => text(r.code).trim().toLowerCase()));
    let result = base, n = 2;
    while (codes.has(result.toLowerCase())) result = base + '_' + n++;
    return result;
  }

  function newRule(rules, options) {
    const rule = {
      code: uniqueCode('NEW_RULE', rules), name: '新规则', priority: 30, enabled: true,
      action: 'voucher', match_expr: '', direction: 'sign_flip', tiny_policy: 'skip',
      pairing: { mode: 'none' }, lines: [
        Object.assign(newLine('debit', options), { account_expr: 'CASHACC()' }), newLine('credit', options),
      ], note: '',
    };
    if (!options || !options.legacyTestFallback) rule.expression_version = 'preset-v1';
    return rule;
  }

  function splitArguments(expression) {
    const start = text(expression).indexOf('('), end = text(expression).lastIndexOf(')');
    if (start < 0 || end < start) return [];
    const args = []; let depth = 0, quoted = false, previous = start + 1;
    for (let i = previous; i < end; i++) {
      const ch = expression[i];
      if (ch === '"') { if (quoted && expression[i + 1] === '"') i++; else quoted = !quoted; }
      else if (!quoted) {
        if (ch === '(') depth++; else if (ch === ')') depth--;
        else if (ch === ',' && depth === 0) { args.push(expression.slice(previous, i).trim()); previous = i + 1; }
      }
    }
    args.push(expression.slice(previous, end).trim()); return args;
  }

  function templateExpression(template) {
    const parts = []; let end = 0;
    text(template).replace(/\{\{([^{}]+)\}\}/g, (token, key, index) => {
      if (index > end) parts.push(literal(template.slice(end, index)));
      parts.push('{{' + key.trim() + '}}'); end = index + token.length; return token;
    });
    if (end < text(template).length) parts.push(literal(template.slice(end)));
    return parts.join('&') || '""';
  }

  function normalizeErrors(result) {
    const errors = Array.isArray(result) ? result : (result && Array.isArray(result.errors) ? result.errors : []);
    return errors.map(error => typeof error === 'string' ? { path: '', msg: error } : Object.assign({}, error, {
      path: text(error.path || error.field), msg: text(error.msg || error.message || error.error || JSON.stringify(error)),
    }));
  }

  function validateRule(rule, existingRules, options) {
    const deps = dependencies(options || {}), errors = [];
    const add = (path, msg) => errors.push({ path, msg });
    if (!rule || typeof rule !== 'object') return [{ path: '', msg: '规则必须是对象' }];
    if (!text(rule.code).trim()) add('code', '代码不能为空');
    if (!text(rule.name).trim()) add('name', '名称不能为空');
    if (typeof rule.enabled !== 'boolean') add('enabled', '启用必须是 true / false 布尔值');
    if (!Number.isInteger(rule.priority) || rule.priority < 0) add('priority', '优先级须为非负整数（数值越小越优先）');
    if (!['voucher', 'exclude'].includes(rule.action)) add('action', '请选择生成 Journal Entries 或排除');
    if (!['sign_flip', 'fixed'].includes(rule.direction)) add('direction', '方向必须为符号翻转或固定');
    if (!['skip', 'book'].includes(rule.tiny_policy)) add('tiny_policy', '微小金额政策必须为跳过或强制入账');
    const duplicate = (existingRules || []).find(r => !sameId(r.id, rule.id) && text(r.code).trim().toLowerCase() === text(rule.code).trim().toLowerCase());
    if (duplicate) add('code', '规则代码已存在：' + duplicate.code);
    const expressions = [['match_expr', rule.match_expr, true]];
    const pairing = rule.pairing || {};
    if (!['none', 'fx_convert', 'internal_transfer'].includes(pairing.mode)) add('pairing.mode', '请选择有效的配对模式');
    if (pairing.manual_policy != null && !['off', 'same_group', 'within_days'].includes(pairing.manual_policy)) add('pairing.manual_policy', '请选择有效的手动配对策略');
    if (pairing.manual_policy === 'within_days' && (!Number.isInteger(pairing.manual_max_days) || pairing.manual_max_days < 0 || pairing.manual_max_days > 31)) add('pairing.manual_max_days', '最大日差须为 0–31 的整数');
    if (pairing.mode && pairing.mode !== 'none') expressions.push(['pairing.group_expr', pairing.group_expr, false]);
    if (rule.action === 'voucher') {
      if (!Array.isArray(rule.lines) || !rule.lines.length) add('lines', '生成 Journal Entries 至少需要一条分录行');
      (Array.isArray(rule.lines) ? rule.lines : []).forEach((line, i) => {
        const prefix = 'lines.' + i + '.';
        if (!line || typeof line !== 'object') { add('lines.' + i, '分录第 ' + (i + 1) + ' 行格式无效'); return; }
        if (!['debit', 'credit', 'auto'].includes(line.side)) add(prefix + 'side', '分录第 ' + (i + 1) + ' 行：请选择借 Dr / 贷 Cr / 自动');
        lineFields.forEach(([key]) => expressions.push([prefix + key, line[key], key === 'account_expr']));
      });
    }
    expressions.forEach(([path, expr, required]) => {
      if (!text(expr).trim()) { if (required) add(path, '公式不能为空'); return; }
      try {
        if (deps.catalog && typeof deps.catalog.validateExpression === 'function') {
          deps.catalog.validateExpression(expr, { target: 'flow', legacy: rule.expression_version !== 'preset-v1' })
            .forEach(message => add(path, message));
        } else if (!deps.legacyTestFallback) throw new Error('预设规则校验组件未载入，暂不能保存。');
        if (!deps.formula || typeof deps.formula.compile !== 'function') throw new Error('公式引擎未载入');
        deps.formula.compile(expr, { target: 'flow', expression_version: rule.expression_version });
      } catch (error) { add(path, error.message); }
    });
    // Shared settings validation is authoritative and is also used by Excel import.
    if (deps.settings && typeof deps.settings.validateRule === 'function') {
      try { errors.push(...normalizeErrors(deps.settings.validateRule(clone(rule), clone(existingRules || [])))); }
      catch (error) { add('', '共享规则校验失败：' + error.message); }
    }
    return errors.filter((error, i, all) => all.findIndex(x => x.path === error.path && x.msg === error.msg) === i);
  }

  function references(flow, rule) {
    if (referenceFields.some(key => flow[key] === rule.code)) return true;
    return sameId(flow.rule_id, rule.id);
  }

  // Empty manual override means an intentional exclusion and must never be cleared.
  function migrateReferences(flows, oldRule, nextCode) {
    return (flows || []).map(flow => {
      if (generated(flow) || !references(flow, oldRule)) return flow;
      const next = clone(flow);
      referenceFields.forEach(key => {
        if (next[key] !== oldRule.code) return;
        if (nextCode != null) next[key] = nextCode;
        else if (key === 'rule_override' || key === 'manual_rule_code' || key === 'rule_override_code') delete next[key];
        else next[key] = null;
      });
      if (nextCode == null && sameId(next.rule_id, oldRule.id)) delete next.rule_id;
      // Prevent the host's one-time legacy-note migration from resurrecting a deleted override.
      if (nextCode == null && !next.classified_at && /人工|批量/.test(next.note || '')) {
        if (typeof next.include_override !== 'boolean' && typeof next.include === 'boolean') next.include_override = next.include;
        next.note = '';
      }
      next.pair_key = '';
      return next;
    });
  }

  function sourceMeta(flow, engine) {
    return { row: flow.row, flow_id: flow.id, source_refs: engine && engine.sourceRefs ? engine.sourceRefs(flow) : (flow.source_refs || [{
      flow_id: flow.id, file_name: flow.file_name || flow.source_file,
      sheet_name: flow.sheet_name || flow.source_sheet, source_row: flow.source_row == null ? flow.row : flow.source_row,
    }]) };
  }

  function sourceLabel(ref) {
    return [ref.file_name, ref.sheet_name, ref.source_row == null ? '' : '第 ' + ref.source_row + ' 行'].filter(Boolean).join(' / ');
  }

  function inspectMatches(rule, flows, master, options) {
    const deps = dependencies(options || {}), E = deps.engine, F = deps.formula;
    const result = { matches: [], errors: [], pendingCount: 0, effectiveCount: 0 };
    const mi = E.buildMasterIndex(master);
    const existing = options && options.rules || [];
    const previous = existing.find(r => sameId(r.id, rule.id));
    const rules = existing.filter(r => !sameId(r.id, rule.id) && r.code !== rule.code).concat([rule]);
    (flows || []).filter(flow => !generated(flow)).forEach(flow => {
      result.pendingCount++;
      try {
        const hit = F.evaluate(rule.match_expr, Object.assign(E.rowContext(flow, mi, master), { expression_version: rule.expression_version }));
        if (hit === true || hit === 1) result.matches.push(flow);
      } catch (error) { result.errors.push(Object.assign(sourceMeta(flow, E), { path: 'match_expr', msg: error.message })); }
      if (!rule.enabled || flow.include_override === false) return;
      if (own(flow, 'rule_override') && flow.rule_override != null) {
        const override = previous && flow.rule_override === previous.code ? rule.code : flow.rule_override;
        if (override === rule.code) result.effectiveCount++;
        return;
      }
      try {
        const classified = E.classifyFlow(flow, mi, master, rules);
        if (!classified.error && classified.rule && classified.rule.code === rule.code) result.effectiveCount++;
      } catch (_) { /* Match-expression errors are already shown above for this draft. */ }
    });
    return result;
  }

  function trialRule(rule, flows, master, options) {
    const deps = dependencies(options || {}), E = deps.engine, F = deps.formula;
    const errors = validateRule(rule, options && options.rules || [], deps);
    const result = { matches: [], errors, vouchers: [], skipped: [], pendingCount: (flows || []).filter(flow => !generated(flow)).length, effectiveCount: 0 };
    if (errors.length) return result;
    try {
      const matches = inspectMatches(rule, flows, master, options);
      Object.assign(result, matches);
      const mi = E.buildMasterIndex(master);
      // Extra evaluation only locates failing fields; amounts/sides/pairing are never generated here.
      matches.matches.forEach(flow => {
        const rowCtx = Object.assign(E.rowContext(flow, mi, master), { expression_version: rule.expression_version });
        const expressions = [];
        if (rule.pairing && rule.pairing.mode !== 'none') expressions.push(['pairing.group_expr', rule.pairing.group_expr || groupDefault]);
        if (rule.action !== 'exclude') (rule.lines || []).forEach((line, i) => {
          lineFields.forEach(([key]) => { if (line[key]) expressions.push(['lines.' + i + '.' + key, line[key]]); });
        });
        expressions.forEach(([path, expr]) => {
          try { F.evaluate(expr, rowCtx); }
          catch (error) { result.errors.push(Object.assign(sourceMeta(flow, E), { path, msg: error.message })); }
        });
      });
      const classified = matches.matches.map(flow => ({ flow: clone(flow), rule: clone(rule) }));
      // All matching legs go to the actual engine together, including a complete pairing group.
      const actual = E.generateVouchers(classified, mi, master);
      result.vouchers = actual.vouchers || [];
      result.skipped = actual.skipped || [];
      result.errors.push(...normalizeErrors(actual.errors));
    } catch (error) { result.errors.push({ path: '', msg: '试算失败：' + error.message }); }
    return result;
  }

  function masterOf(ctx) {
    return typeof ctx.masterData === 'function' ? ctx.masterData() : ctx.masterData || {
      coa: ctx.state.coa || {}, bank_accounts: ctx.state.bank_accounts || [],
      fx: ctx.state.fx || {}, investments: ctx.state.investments || [],
    };
  }

  function createController(initialContext) {
    let ctx = initialContext, token = 0, disposed = false, listener = null, knownRevision = initialContext.revision;
    const scope = scopeOf(initialContext);
    const session = {
      draft: null, original: null, baseline: '', errors: [], preview: null,
      previewLimit: 20, deleting: null, busy: false, readOnly: false, compatibility: [],
      filterDraft: { query: '', status: 'all' }, filter: { query: '', status: 'all' },
      page: 1, pageSize: 20, selection: new Set(), batch: null,
    };
    const isRule = (a, b) => !!a && !!b && (sameId(a.id, b.id) || (a.id == null && b.id == null && a.code === b.code));
    function dirty() { return !!session.draft && JSON.stringify(session.draft) !== session.baseline; }
    function emit() { if (listener) listener(); }
    function error(msg) { session.errors = [{ path: '', msg }]; return false; }
    function notify(op, message, level) { if (op.ctx.toast) op.ctx.toast(message, level); }
    function reset() {
      session.draft = null; session.original = null; session.baseline = '';
      session.errors = []; session.preview = null; session.deleting = null;
      session.readOnly = false; session.compatibility = [];
    }
    function begin(rule, original) {
      const prepared = presetDraft(rule, ctx);
      session.draft = prepared.rule; session.readOnly = prepared.readOnly; session.compatibility = prepared.diagnostics;
      session.original = original ? clone(original) : null;
      session.baseline = JSON.stringify(session.draft); session.errors = [];
      session.preview = null; session.previewLimit = 20; session.deleting = null;
    }
    function check(op, revision) {
      if (disposed || token !== op.token || scopeOf(ctx) !== op.scope || scopeOf(op.source) !== op.scope || op.state.scopeId !== op.stateScope)
        throw new Error('主体已切换，已停止旧规则操作。');
      if (revision && (op.source.state !== op.state || ctx.state !== op.state || op.state.revision !== op.stateRevision || op.source.revision !== op.revision || ctx.revision !== op.revision))
        throw new Error('账套数据已更新，请重新试算并检查后再保存。');
    }
    async function step(op, promise, revision) {
      const value = await promise; check(op, revision !== false); return value;
    }
    async function perform(action, prefix) {
      if (session.busy || disposed) return false;
      const op = { ctx: Object.assign({}, ctx), source: ctx, state: ctx.state, scope, revision: ctx.revision,
        stateRevision: ctx.state.revision, stateScope: ctx.state.scopeId, token: ++token };
      // Capture book master data before any await; no later lookup can observe a new book.
      op.master = clone(masterOf(op.ctx));
      session.busy = true; emit();
      try { check(op, true); return await action(op); }
      catch (failure) { return error((prefix || '') + failure.message); }
      finally { session.busy = false; emit(); }
    }
    async function canDiscard(op, reason) {
      if (!dirty()) return true;
      if (!op.ctx.confirm) return error('当前有未保存草稿，请先保存或取消。');
      return !!await step(op, op.ctx.confirm('当前规则草稿尚未保存。放弃草稿并' + (reason || '关闭编辑') + '？'));
    }
    function ensureFresh(op, rule) {
      check(op, true);
      const current = (op.state.rules || []).find(r => isRule(r, rule));
      if (!current || JSON.stringify(current) !== JSON.stringify(rule)) throw new Error('规则已在别处改变，请取消草稿并重新打开后再操作。');
    }
    async function writeFlows(op, store, flows, atomic) {
      const pending = clone(flows.filter(flow => !generated(flow) && !op.ctx.isLockedFlow?.(flow)));
      if (!atomic && op.ctx.scopeId == null && op.ctx.saveFlows) await op.ctx.saveFlows(pending);
      else if (pending.length) await store.bulkPut('flows', pending);
    }
    async function classify(op, nextRules, nextFlows) {
      // Scoped hosts use the existing pure Workflow classifier, never a mutable host-state closure.
      const W = op.ctx.workflow || global.JEWorkflow;
      if (op.ctx.atomic && W && typeof W.classify === 'function') {
        const closed = op.ctx.isLockedFlow;
        const result = W.classify(clone(nextFlows.filter(f=>!closed?.(f))), clone(nextRules), op.master);
        if (typeof W.pairKeys === 'function') W.pairKeys(result.flows, nextRules, op.master);
        const original = closed ? new Map((op.state.flows || []).map(f=>[String(f.id),f])) : null;
        let index=0;
        return nextFlows.map(flow=>{
          if (closed?.(flow)) return original.get(String(flow.id)) || flow;
          const value=result.flows[index++];
          return generated(flow) ? flow : clone(value);
        });
      }
      if (!op.ctx.atomic && op.ctx.reclassify) {
        // Legacy single-book API: shield generated history from a broad host classifier.
        const state = op.state, previousRules = state.rules, previousFlows = state.flows;
        state.rules = clone(nextRules); state.flows = clone(nextFlows);
        try {
          await step(op, op.ctx.reclassify());
          return nextFlows.map((flow, i) => generated(flow) ? flow : clone(state.flows[i]));
        } finally { state.rules = previousRules; state.flows = previousFlows; }
      }
      const { engine: E } = dependencies(op.ctx), mi = E.buildMasterIndex(op.master);
      return nextFlows.map(input => {
        if (generated(input)) return input;
        const flow = clone(input), result = E.classifyFlow(flow, mi, op.master, nextRules);
        let selected = result.rule;
        if (own(flow, 'rule_override') && flow.rule_override != null) selected = nextRules.find(r => r.code === flow.rule_override && bool(r.enabled, true));
        flow.auto_rule_code = result.rule ? result.rule.code : null;
        flow.rule_code = selected ? selected.code : null;
        flow.status = result.error ? 'error' : !selected ? 'unmatched' : selected.action === 'exclude' ? 'excluded' : 'bookable';
        flow.include = !result.error && !!selected && selected.action !== 'exclude' && flow.include_override !== false;
        flow.note = result.error || (selected && selected.exclude_reason) || '';
        flow.pair_key = '';
        return flow;
      });
    }
    async function commit(op, nextRules, nextFlows, write, undo) {
      const deps = dependencies(op.ctx);
      if (!deps.legacyTestFallback && (!deps.catalog || !deps.ruleInput)) throw new Error('预设规则组件未载入，当前仅可查看规则。');
      if (!op.ctx.atomic && !deps.legacyTestFallback) throw new Error('规则保存需要主体原子事务，请重新打开新版程序。');
      const originalFlows = op.state.flows || [];
      let classified;
      if (op.ctx.atomic) {
        // The host owns commit/rollback/flush. Every write stays inside its candidate book store.
        await op.ctx.atomic(async scopedStore => {
          check(op, true);
          classified = await step(op, classify(op, nextRules, nextFlows));
          await step(op, write(scopedStore));
          await step(op, writeFlows(op, scopedStore, classified, true));
        });
        check(op, false); // A successful atomic commit may advance the host revision itself.
      } else {
        classified = await step(op, classify(op, nextRules, nextFlows));
        let wroteRule = false;
        try {
          wroteRule = true; await write(op.ctx.store); check(op, true);
          await step(op, writeFlows(op, op.ctx.store, classified, false));
          if (op.ctx.store.flush) await step(op, op.ctx.store.flush());
        } catch (failure) {
          if (wroteRule) {
            try {
              // Compensation deliberately uses the captured old store, even if a hostile host changed ctx.
              await undo(op.ctx.store); await writeFlows(op, op.ctx.store, originalFlows, false);
              if (op.ctx.store.flush) await op.ctx.store.flush();
            } catch (rollback) { throw new Error('保存中断且自动恢复未完成，请从操作前备份恢复：' + rollback.message + '；原错误：' + failure.message); }
          }
          throw failure;
        }
      }
      check(op, false);
      op.state.rules = nextRules; op.state.flows = classified;
      if (op.ctx.loadAll) {
        try { await step(op, op.ctx.loadAll(), false); }
        catch (failure) { check(op, false); notify(op, '规则和流水已保存，重新载入失败：' + failure.message, 'warn'); }
      }
    }
    const api = {
      session, dirty,
      updateContext(next) {
        if (disposed || scopeOf(next) !== scope) return false;
        if (next.revision !== knownRevision) { session.preview = null; knownRevision = next.revision; }
        ctx = next; return true;
      },
      subscribe(next) { listener = next; },
      async open(rule) {
        return perform(async op => {
          if (isRule(session.original, rule) && session.draft) return true;
          if (!await canDiscard(op, '打开另一条规则')) return false;
          check(op, true); begin(rule, rule); return true;
        });
      },
      async add(template) {
        return perform(async op => {
          if (!await canDiscard(op, '新增规则')) return false;
          check(op, true);
          const draft = template ? manualOwnership(editable(template), 'template') : newRule(op.state.rules, op.ctx);
          delete draft.id; draft.code = uniqueCode(draft.code, op.state.rules);
          begin(draft, null); return true;
        });
      },
      async copy(rule) {
        return perform(async op => {
          if (!await canDiscard(op, '复制规则')) return false;
          check(op, true);
          const draft = manualOwnership(editable(rule), 'copy', rule); delete draft.id;
          draft.code = uniqueCode(rule.code + '_COPY', op.state.rules);
          draft.name = (rule.name || rule.code) + '（副本）';
          begin(draft, null); return true;
        });
      },
      async cancel(reason) {
        return perform(async op => {
          if (!await canDiscard(op, reason || '关闭编辑')) return false;
          check(op, true); reset(); return true;
        });
      },
      async canLeave(reason) { return api.cancel(reason || '离开规则编辑器'); },
      dispose() { if (session.busy || dirty()) return false; disposed = true; token++; listener = null; reset(); return true; },
      async save() {
        if (!session.draft) return false;
        return perform(async op => {
          if (session.readOnly) return error('兼容规则仅供查看；原表达式、启停及历史快照保持原值。');
          const candidate = manualOwnership(session.draft, 'edit');
          if (!op.ctx.legacyTestFallback) candidate.expression_version = 'preset-v1';
          candidate.code = text(candidate.code).trim(); candidate.name = text(candidate.name).trim();
          session.errors = validateRule(candidate, op.state.rules, dependencies(op.ctx));
          if (session.errors.length) return false;
          if (session.original) ensureFresh(op, session.original);
          const previous = session.original;
          const nextRules = (op.state.rules || []).filter(r => !previous || !isRule(r, previous)).concat([candidate]);
          const nextFlows = previous && (previous.code !== candidate.code || !candidate.enabled)
            ? migrateReferences(op.state.flows, previous, candidate.enabled ? candidate.code : null) : op.state.flows || [];
          let savedId = candidate.id;
          await commit(op, nextRules, nextFlows, async store => {
            const saved = clone(candidate), id = await store.put('rules', saved);
            savedId = saved.id != null ? saved.id : id;
            if (savedId != null) candidate.id = savedId;
          }, async store => {
            if (previous) await store.put('rules', clone(previous));
            else if (savedId != null) await store.del('rules', savedId);
          });
          reset(); notify(op, '规则 ' + candidate.code + ' 已保存，待生成流水已重新分类。'); return true;
        }, '规则保存失败：');
      },
      async toggle(rule) {
        return perform(async op => {
          if (isRule(session.original, rule)) return error('请先保存或取消该规则的草稿，再启用或停用。');
          ensureFresh(op, rule);
          const next = manualOwnership(rule, 'toggle'); next.enabled = !bool(next.enabled, true);
          const nextRules = op.state.rules.map(r => isRule(r, rule) ? next : r);
          const nextFlows = next.enabled ? op.state.flows : migrateReferences(op.state.flows, rule, null);
          await commit(op, nextRules, nextFlows, store => store.put('rules', clone(next)), store => store.put('rules', clone(rule)));
          session.errors = []; notify(op, '规则 ' + rule.code + ' 已' + (next.enabled ? '启用' : '停用') + '，待生成流水已重新分类。'); return true;
        }, '启停失败：');
      },
      prepareDelete(rule) {
        if (session.busy || disposed) return false;
        session.batch = null; session.deleting = { rule: clone(rule), impact: api.impact(rule), scope,
          revision: ctx.revision, stateRevision: ctx.state.revision }; emit(); return true;
      },
      impact(rule) { return api.impactMany([rule]); },
      async remove() {
        if (!session.deleting) return false;
        return perform(async op => {
          const pendingDelete = session.deleting, { rule } = pendingDelete;
          if (pendingDelete.scope !== op.scope || pendingDelete.revision !== op.revision || pendingDelete.stateRevision !== op.stateRevision)
            throw new Error('删除预览已失效，账套数据已更新，请重新检查影响范围。');
          ensureFresh(op, rule);
          const impact = api.impact(rule);
          const message = '删除规则 ' + rule.code + '（' + (rule.name || '') + '）？影响 ' + impact.pending +
            ' 条待生成流水，其中人工指定 ' + impact.overrides + ' 条，将清除相关引用并重新分类。已有 ' + impact.history +
            ' 张 Journal Entries 及历史规则快照保持不变。';
          if (isRule(session.original, rule) && !await canDiscard(op, '删除这条规则')) return false;
          if (op.ctx.confirm && !await step(op, op.ctx.confirm(message))) return false;
          if (typeof op.ctx.confirmBackup !== 'function') return error('删除前需要账套备份，请接入 confirmBackup 后再操作。');
          if (!await step(op, op.ctx.confirmBackup(message))) return false;
          ensureFresh(op, rule);
          const nextRules = op.state.rules.filter(r => !isRule(r, rule));
          const nextFlows = migrateReferences(op.state.flows, rule, null);
          await commit(op, nextRules, nextFlows, store => store.del('rules', rule.id), store => store.put('rules', clone(rule)));
          if (isRule(session.original, rule)) reset();
          session.deleting = null; session.errors = []; session.selection.delete(ruleKey(rule));
          notify(op, '规则 ' + rule.code + ' 已删除；待生成流水已重新分类，历史 Journal Entries 保留。'); return true;
        }, '删除失败：');
      },
      filteredRules() { return filterRules(ctx.state.rules, session.filter); },
      selectedRules() { return (ctx.state.rules || []).filter(rule => session.selection.has(ruleKey(rule))); },
      select(rule, selected) {
        if (session.busy || disposed) return false;
        if (selected) session.selection.add(ruleKey(rule)); else session.selection.delete(ruleKey(rule));
        emit(); return true;
      },
      selectFiltered(selected) {
        if (session.busy || disposed) return false;
        api.filteredRules().forEach(rule => { if (selected) session.selection.add(ruleKey(rule)); else session.selection.delete(ruleKey(rule)); });
        emit(); return true;
      },
      clearSelection() { if (session.busy || disposed) return false; session.selection.clear(); emit(); return true; },
      applyFilter() {
        if (session.busy || disposed) return false;
        session.filter = clone(session.filterDraft); session.page = 1; emit(); return true;
      },
      setPage(page) { if (session.busy || disposed) return false; session.page = Math.max(1, page); emit(); return true; },
      setPageSize(size) { if (session.busy || disposed || ![20, 50, 100, 200].includes(Number(size))) return false; session.pageSize = Number(size); session.page = 1; emit(); return true; },
      impactMany(rules) {
        const pending = (ctx.state.flows || []).filter(flow => !generated(flow) && rules.some(rule => references(flow, rule)));
        return { pending: pending.length,
          overrides: pending.filter(flow => rules.some(rule => ['rule_override', 'manual_rule_code', 'rule_override_code'].some(key => flow[key] === rule.code))).length,
          history: (ctx.state.vouchers || []).filter(je => rules.some(rule => je.rule_code === rule.code || je.rule_snapshot &&
            (je.rule_snapshot.code === rule.code || sameId(je.rule_snapshot.id, rule.id)))).length };
      },
      prepareBulk(action, value) {
        if (session.busy || disposed || !['enable', 'disable', 'copy', 'delete', 'priority'].includes(action)) return false;
        const rows = clone(api.selectedRules());
        if (!rows.length) { error('请先选择规则。'); emit(); return false; }
        session.deleting = null;
        session.batch = { action, rows, priority: value == null ? 30 : Number(value), scope, revision: ctx.revision,
          stateRevision: ctx.state.revision, impact: api.impactMany(rows) };
        session.errors = []; emit(); return true;
      },
      cancelBulk() { if (session.busy || disposed) return false; session.batch = null; emit(); return true; },
      async applyBulk() {
        if (!session.batch) return false;
        return perform(async op => {
          const batch = Object.assign({}, session.batch, { rows: clone(session.batch.rows) }), rows = batch.rows;
          const fresh = () => {
            check(op, true);
            if (batch.scope !== op.scope || batch.revision !== op.revision || batch.stateRevision !== op.stateRevision)
              throw new Error('批量预览已失效，账套数据已更新，请重新选择并预览。');
            rows.forEach(rule => ensureFresh(op, rule));
          };
          fresh();
          if (session.draft && rows.some(rule => isRule(session.original, rule))) return error('请先保存或取消所选规则的草稿，再批量操作。');
          if (batch.action === 'priority' && (!Number.isInteger(batch.priority) || batch.priority < 0)) return error('批量优先级须为非负整数。');
          if (batch.action === 'delete') {
            const impact = api.impactMany(rows), message = '删除所选 ' + rows.length + ' 条规则？影响 ' + impact.pending + ' 条待生成流水（人工指定 ' + impact.overrides +
              ' 条），将重新分类；保留 ' + impact.history + ' 张历史 Journal Entries 及规则快照。';
            if (op.ctx.confirm && !await step(op, op.ctx.confirm(message))) return false;
            if (typeof op.ctx.confirmBackup !== 'function') return error('删除前需要账套备份，请接入 confirmBackup 后再操作。');
            if (!await step(op, op.ctx.confirmBackup(message))) return false;
            fresh();
          }
          let nextRules = op.state.rules.slice(), nextFlows = op.state.flows || [], changedRows = [], assigned = [];
          if (batch.action === 'delete') {
            nextRules = nextRules.filter(rule => !rows.some(item => isRule(item, rule)));
            rows.forEach(rule => { nextFlows = migrateReferences(nextFlows, rule, null); });
          } else rows.forEach(rule => {
            const prepared = batch.action === 'copy' ? presetDraft(rule, op.ctx) : { rule };
            if (prepared.readOnly) throw new Error('规则 ' + rule.code + ' 无法无损复制为预设，请保留原兼容规则。');
            const next = manualOwnership(prepared.rule, batch.action, batch.action === 'copy' ? rule : null);
            if (batch.action === 'copy') {
              delete next.id; next.code = uniqueCode(rule.code + '_COPY', nextRules);
              next.name = (rule.name || rule.code) + '（副本）'; nextRules.push(next);
            } else {
              if (batch.action === 'priority') next.priority = batch.priority;
              else next.enabled = batch.action === 'enable';
              nextRules = nextRules.map(item => isRule(item, rule) ? next : item);
              if (batch.action === 'disable') nextFlows = migrateReferences(nextFlows, rule, null);
            }
            changedRows.push(next);
          });
          await commit(op, nextRules, nextFlows, async store => {
            if (batch.action === 'delete') { for (const rule of rows) await step(op, store.del('rules', rule.id)); }
            else for (const rule of changedRows) {
              const hadId = rule.id != null, saved = clone(rule), id = await store.put('rules', saved);
              if (!hadId) { rule.id = saved.id != null ? saved.id : id; assigned.push(rule.id); }
              check(op, true);
            }
          }, async store => {
            for (const id of assigned) if (id != null) await store.del('rules', id);
            if (batch.action !== 'copy') for (const rule of rows) await store.put('rules', clone(rule));
          });
          if (batch.action === 'delete') rows.forEach(rule => session.selection.delete(ruleKey(rule)));
          session.batch = null; session.errors = []; session.preview = null;
          notify(op, '已批量处理 ' + rows.length + ' 条规则；待生成流水已重新分类。'); return true;
        }, '批量操作失败：');
      },
      async exportSelected() {
        return perform(async op => {
          const rows = clone(api.selectedRules());
          if (!rows.length) return error('请先选择需要导出的规则。');
          rows.forEach(rule => ensureFresh(op, rule));
          if (typeof op.ctx.exportRules === 'function') await step(op, op.ctx.exportRules(rows));
          else {
            if (typeof op.ctx.download !== 'function') return error('规则导出未接入；请重新打开新版程序。');
            const blob = new Blob([JSON.stringify({ rules: rows }, null, 2)], { type: 'application/json;charset=utf-8' });
            await step(op, op.ctx.download('所选生成规则.json', blob));
          }
          notify(op, '已导出所选 ' + rows.length + ' 条规则。'); return true;
        }, '规则导出失败：');
      },
      async downloadTemplate() {
        return perform(async op => {
          if (typeof op.ctx.downloadTemplate !== 'function') return error('生成规则模板未接入，请重新打开新版程序。');
          await step(op, op.ctx.downloadTemplate()); return true;
        }, '模板下载失败：');
      },
      trial() {
        if (!session.draft || session.busy || disposed) return null;
        session.preview = trialRule(clone(session.draft), ctx.state.flows || [], masterOf(ctx), Object.assign(dependencies(ctx), { rules: ctx.state.rules || [] }));
        session.previewLimit = 20; return session.preview;
      },
    };
    return api;
  }

  const fieldHelp = [
    ['entity / 主体 / 实体', '流水所属实体。'], ['bank / 银行', '银行名称。'],
    ['acct_no / 账号 / 账户', '银行账号；公式里使用 acct_no。'], ['date / 日期', 'Excel 日期序列数，显示日期请用 TEXT(date,"yyyy-mm-dd")。'],
    ['date_iso', '原始日期文本，例如 2026-06-30。'], ['year / month', '日期对应的年、月。'],
    ['currency / 币种', '原币，例如 USD、CNY。'], ['amount / 金额 / 原币金额', '原始流水金额，支出通常为负。'],
    ['amount_rounded / 取整金额', '原币金额，也是符号翻转方向的依据。'], ['amount_usd / 美元金额', '美元金额，用于 USD 借贷和配对比较。'],
    ['fx / 汇率', '本条流水的汇率。'], ['description / 描述 / 摘要', '银行流水摘要文本。'],
    ['account_name / 业务类型', '银行流水业务类型，用于匹配条件。'], ['project / 项目', '项目名称。'], ['row', '来源流水行号，用于错误定位。'],
  ];

  function fixtures() {
    const master = {
      coa: { '示例基金': [
        { code: '1100001', name: '示例银行存款 USD' }, { code: '1100002', name: '示例银行存款 CNY' },
        { code: '4100002', name: '银行利息收入' }, { code: '5100026', name: '银行手续费' }, { code: '6100003', name: '已实现汇兑损益' },
      ] },
      bank_accounts: [
        { entity: '示例基金', bank: '虚构银行', acct_no: 'DEMO-USD', currency: 'USD', cash_code: '1100001' },
        { entity: '示例基金', bank: '虚构银行', acct_no: 'DEMO-CNY', currency: 'CNY', cash_code: '1100002' },
      ], fx: { '2026-06|USD': [1], '2026-06|CNY': [0.14] }, investments: [],
    };
    const flow = (row, amount, extra) => Object.assign({
      id: row, row, entity: '示例基金', bank: '虚构银行', acct: 'DEMO-USD', date: '2026-06-30',
      currency: 'USD', amount, amount_rounded: amount, amount_usd: amount, fx: 1, project: '',
    }, extra);
    return { master, samples: {
      interest: flow(1, 25.68, { account_name: 'Bank Interest', description: '季度银行利息' }),
      fee: flow(2, -12.5, { account_name: 'Bank Fee', description: 'BANK FEE 银行手续费' }),
      fx: flow(3, -1000, { acct: 'DEMO-CNY', currency: 'CNY', amount_usd: -140, fx: 0.14, account_name: 'FX Transfer', description: '换汇卖出人民币' }),
      fxReceive: flow(4, 140.25, { account_name: 'FX Transfer', description: '换汇收到美元' }),
    } };
  }

  const functionExamples = [
    { name: 'IF', sample: 'fee', input: 'amount_usd = -12.50', expr: 'IF(amount_usd<0,"支出","收入")', expected: '支出', use: '匹配条件或分录科目、摘要：按条件选择值。' },
    { name: 'AND', sample: 'interest', input: 'account_name = Bank Interest；amount_usd = 25.68', expr: 'AND(account_name="Bank Interest",amount_usd>0)', expected: 1, use: '匹配条件：两项都满足时为 1。' },
    { name: 'IN', sample: 'fee', input: 'account_name = Bank Fee', expr: 'IN(account_name,"Bank Fee","Custody Fee")', expected: 1, use: '匹配条件：业务类型属于给定列表。' },
    { name: 'ROUND', sample: 'interest', input: '数值 2.675，保留 2 位小数', expr: 'ROUND(2.675,2)', expected: 2.68, use: '分录 USD / 原币金额：按指定小数位取整。' },
    { name: 'ABS', sample: 'fee', input: 'amount_usd = -12.50', expr: 'ABS(amount_usd)', expected: 12.5, use: '分录金额：取绝对值；借贷方向由方向设置决定。' },
    { name: 'TEXT', sample: 'interest', input: 'date 对应 2026-06-30', expr: 'TEXT(date,"yyyy-mm-dd")', expected: '2026-06-30', use: '分录摘要或配对分组：把日期变为文本。' },
    { name: 'CASHACC', sample: 'interest', input: '示例基金 / 虚构银行 / DEMO-USD / USD → 现金科目 1100001', expr: 'CASHACC()', expected: '1100001', use: '分录科目：查当前流水的银行账户映射。' },
    { name: 'ACCNAME', sample: 'interest', input: '示例基金的 1100001 科目名称为“示例银行存款 USD”', expr: 'ACCNAME(CASHACC())', expected: '示例银行存款 USD', use: '分录摘要：按主体和科目码取科目名称。' },
    { name: 'FXRATE', sample: 'fx', input: 'currency = CNY；2026-06 示例汇率表为 0.14，行内 fx = 0.14', expr: 'FXRATE(currency,date)', expected: 0.14, use: '分录金额：查询月度主数据汇率；缺少时按当前引擎回退行内 fx。' },
    { name: 'REGEXMATCH', sample: 'fee', input: 'description = BANK FEE 银行手续费', expr: 'REGEXMATCH(description,"bank fee|手续费")', expected: 1, use: '匹配条件：摘要满足正则表达式时为 1（不区分大小写）。' },
  ];

  function businessExamples() {
    const sample = fixtures();
    const interest = newRule([], { legacyTestFallback: true });
    Object.assign(interest, { code: 'DEMO_INTEREST', name: '虚构银行利息', match_expr: 'AND(account_name="Bank Interest",amount_usd>0)' });
    interest.lines[1].account_expr = '"4100002"';
    const fee = clone(interest);
    Object.assign(fee, { code: 'DEMO_FEE', name: '虚构银行手续费', match_expr: 'AND(account_name="Bank Fee",amount_usd<0)' });
    fee.lines[1].account_expr = '"5100026"';
    const fx = clone(interest);
    Object.assign(fx, { code: 'DEMO_FX', name: '虚构换汇配对', match_expr: 'account_name="FX Transfer"', pairing: { mode: 'fx_convert', group_expr: groupDefault, residual_account: '6100003' }, lines: [Object.assign(newLine('auto', { legacyTestFallback: true }), { account_expr: 'CASHACC()' })] });
    return [
      { key: 'interest', rule: interest, flows: [sample.samples.interest], master: sample.master, input: '虚构利息收入 USD 25.68。', explanation: '匹配条件选中 Bank Interest 且金额为正的流水。分录借 Dr 银行存款、贷 Cr 4100002；两行金额均用 ROUND(ABS(amount_usd),2)。' },
      { key: 'fee', rule: fee, flows: [sample.samples.fee], master: sample.master, input: '虚构银行手续费 USD -12.50。', explanation: '匹配条件选中 Bank Fee 且金额为负的流水。模板借 Dr CASHACC()、贷 Cr 5100026；符号翻转后实际借 Dr 费用、贷 Cr 银行，金额为 12.50。' },
      { key: 'fx', rule: fx, flows: [sample.samples.fx, sample.samples.fxReceive], master: sample.master, input: '同日同主体：卖出 CNY 1,000（USD 140），收到 USD 140.25。', explanation: '匹配条件选中两条 FX Transfer。分组公式按日期和主体分组，跨币种一正一负配对；分录模板仅一行 CASHACC()，引擎合并两边现金并追加 0.25 USD 残差至 6100003，实际一张三行 Journal Entry。' },
    ];
  }

  function evaluateExample(expression, sampleKey, options) {
    const data = fixtures(), { engine: E, formula: F } = dependencies(options || {});
    const flow = data.samples[sampleKey];
    return F.evaluate(expression, E.rowContext(flow, E.buildMasterIndex(data.master), data.master));
  }

  function fieldId(path) {
    const match = /^lines\.(\d+)(?:\.(.+))?$/.exec(path || '');
    if (match) return 'je-rule-line-' + (Number(match[1]) + 1) + (match[2] ? '-' + match[2].replace(/[._]/g, '-') : '');
    return 'je-rule-' + text(path).replace(/[._]/g, '-');
  }

  function createView(view, initialContext) {
    let ctx = Object.assign({}, initialContext), activeScope = scopeOf(initialContext), controller = createController(initialContext), s = controller.session;
    const controllers = new Map([[activeScope, controller]]), h = ctx.h;
    const doc = view.ownerDocument || global.document, win = doc && doc.defaultView || global;
    const fields = new Map(), widgets = new Map();
    function disposeWidgets(container) {
      widgets.forEach((widget, input) => {
        if (!container || container === input || container.contains(input)) { try { widget.dispose(); } finally { widgets.delete(input); } }
      });
    }
    function attachInput(input) {
      const deps = dependencies(ctx);
      if (deps.legacyTestFallback || !deps.ruleInput || typeof deps.ruleInput.attach !== 'function' || widgets.has(input)) return;
      const widget = deps.ruleInput.attach(input, { target: 'flow', toolbar: true, popupHost: dialog });
      if (widget && typeof widget.dispose === 'function') widgets.set(input, widget);
    }
    let dirtyNote, previewHost, errorsHost, formDraft, shownPreview, returnFocus = null;
    let root, listHost, dialog, dialogTitle, dialogBody, deleteHost, listErrors, tableKey = '', disposed = false, internalCloses = 0;
    let helpCleanup = () => {}, helpClose = () => false, pageObserver = null;
    const wrapStyle = 'min-width:0;max-width:100%;overflow-wrap:anywhere';
    const gridStyle = 'grid-template-columns:repeat(auto-fit,minmax(min(100%,260px),1fr));min-width:0';
    const actionStyle = 'flex-wrap:wrap;gap:8px';
    const money = cents => (Number(cents || 0) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const button = (label, action, attrs) => h('button', Object.assign({ type: 'button', onclick: e => {
      if (s.busy) return false;
      return action(e);
    } }, attrs || {}), label);
    const elements = el => [el, ...Array.from(el.children || []).filter(child => child.nodeType === 1).flatMap(elements)];
    function setBusy() {
      if (!root) return;
      root.setAttribute('aria-busy', String(s.busy));
      elements(root).filter(el => ['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA'].includes(el.tagName)).forEach(el => {
        if (s.busy || el.getAttribute('data-locked') === 'true') el.setAttribute('disabled', 'disabled'); else el.removeAttribute('disabled');
      });
    }
    function changed() {
      s.preview = null; shownPreview = null;
      if (dirtyNote) dirtyNote.textContent = '独立草稿尚未保存；修改后请重新试算。';
      if (previewHost) previewHost.replaceChildren(h('p', { class: 'muted' }, '草稿已变更，点击“试算命中流水”查看最新结果。'));
    }
    function locate(path) {
      const el = fields.get(path);
      if (el) { el.focus(); if (el.scrollIntoView) el.scrollIntoView({ block: 'center' }); }
      return !!el;
    }
    function focusErrors() {
      const first = s.errors.find(error => fields.has(error.path));
      if (first) locate(first.path); else if (errorsHost) errorsHost.focus();
    }
    function rememberFocus(el) {
      returnFocus = el || (doc && (doc.activeElement || doc.focused));
    }
    async function run(action, refresh, opener) {
      if (s.busy || disposed) return false;
      if (opener) rememberFocus(opener);
      const started = controller, startedCtx = ctx, startedScope = activeScope;
      let success;
      try { success = await action(); }
      catch (failure) { s.errors = [{ path: '', msg: failure.message }]; }
      if (disposed || controller !== started || activeScope !== startedScope) return false;
      sync();
      if (!success && s.draft && s.errors.length) focusErrors();
      if (success && refresh && startedCtx.render) startedCtx.render();
      return !!success;
    }
    function requestClose(reason) { return run(() => controller.cancel(reason || '关闭编辑')); }
    function field(label, path, value, set, opts) {
      opts = opts || {};
      const id = opts.id || fieldId(path);
      const attrs = { id, name: id, style: 'width:100%;min-width:0;max-width:100%', 'aria-describedby': opts.hint ? id + '-hint' : undefined };
      if (s.busy) attrs.disabled = 'disabled';
      let input;
      if (opts.select) {
        input = h('select', Object.assign(attrs, { onchange: e => { set(e.target.value); changed(); } }),
          opts.select.map(([v, caption]) => h('option', { value: v, selected: text(value) === text(v) }, caption)));
        input.value = text(value);
      } else if (opts.area) {
        input = h('textarea', Object.assign(attrs, { rows: opts.rows || 2, class: 'mono', oninput: e => { set(e.target.value); changed(); } }));
        input.value = text(value);
      } else {
        input = h('input', Object.assign(attrs, { type: opts.number ? 'number' : 'text', value: text(value), oninput: e => { set(opts.number ? (e.target.value === '' ? NaN : Number(e.target.value)) : e.target.value); changed(); } }, opts.number ? { min: 0, step: 1 } : {}));
      }
      if (opts.readOnly) input.setAttribute('readonly', 'readonly');
      fields.set(path, input);
      const result = h('div', { class: 'frow je-rule-field', style: 'display:block;min-width:0' },
        h('label', { for: id, style: 'display:block;width:auto;margin-bottom:4px' }, label), input,
        opts.hint ? h('p', { id: id + '-hint', class: 'muted small' }, opts.hint) : null);
      if (opts.expression && !opts.readOnly) attachInput(input);
      return result;
    }
    function tokenFields() { return dependencies(ctx).catalog.fields('flow'); }
    function fieldOptions(type) {
      return tokenFields().filter(item => !type || item.type === type).map(item => [item.key, item.label + ' {{' + item.key + '}}']);
    }
    function accountField(label, path, value, set) {
      const control = field(label, path, value, set, { hint: '选择或填写当前主体科目代码。保留未在映射表内找到的原值。' });
      const id = fieldId(path) + '-choices', input = fields.get(path);
      input.setAttribute('list', id);
      const master = masterOf(ctx), codes = Object.values(master.coa || {}).flat();
      control.append(h('datalist', { id }, codes.map(item => h('option', { value: item.code }, item.code + ' · ' + item.name))));
      return control;
    }
    function expressionField(label, path, value, set, opts) {
      return field(label, path, value, set, Object.assign({ area: true, expression: true,
        hint: '输入 {{ 可联想字段；通过预设插入 IF / ELSE、AND、OR 与比较条件。文本值使用双引号。' }, opts || {}));
    }
    function valuePreset(label, path, value, set, kind) {
      const id = fieldId(path), deps = dependencies(ctx), initial = text(value);
      let mode = !initial ? 'default' : 'preset', raw = initial, ast;
      try { ast = deps.formula.parse(initial); } catch (_) { /* Validation identifies the exact field on save. */ }
      if (ast && ast.k === 'field') mode = 'field';
      else if (ast && (ast.k === 'str' || ast.k === 'num')) mode = 'fixed';
      else if (/^CASHACC\(\s*\)$/i.test(initial)) mode = 'cash';
      else if (/^ROUND\(ABS\(\{\{[^}]+\}\}\),2\)$/i.test(initial.replace(/\s+/g, ''))) mode = 'absolute';
      else if (ast && ast.k === 'call' && /^IF$/i.test(ast.name) && ast.args.length === 3) mode = 'conditional';
      const output = h('textarea', { id, class: 'mono je-rule-preset-output', rows: 2, readonly: 'readonly', 'aria-label': label + '生成的表达式' });
      output.value = initial;
      const controls = h('div', { class: 'je-rule-preset-controls' });
      const choices = [['default', '使用引擎默认值'], ...(kind === 'account' ? [['cash', '当前流水现金科目']] : []),
        ['fixed', kind === 'account' ? '指定科目' : kind === 'amount' ? '指定金额' : '固定值'], ['field', '取流水字段'],
        ...(kind === 'amount' ? [['absolute', '金额绝对值 · 保留两位']] : []), ['conditional', '条件选值 IF / ELSE'],
        ...(kind === 'text' ? [['template', '摘要 / 项目模板']] : []), ['preset', '组合预设计算']];
      const selector = field(label + '预设', path + '.preset', mode, v => { mode = v; draw(true); }, { select: choices });
      const box = h('section', { class: 'je-rule-value-preset', 'data-preset-field': path }, selector, controls,
        h('label', { for: id, class: 'muted small' }, '生成的表达式（随预设更新）'), output);
      function update(expr) { raw = expr; output.value = expr; set(expr); changed(); }
      function argument(pathName, caption, expr, onValue) { return expressionField(caption, path + '.' + pathName, expr, onValue); }
      function draw(change) {
        disposeWidgets(controls); controls.replaceChildren();
        const sub = path + '.value';
        if (mode === 'default') { if (change) update(''); }
        else if (mode === 'cash') { if (change) update('CASHACC()'); }
        else if (mode === 'field' || mode === 'absolute') {
          const options = fieldOptions(mode === 'absolute' || kind === 'amount' ? 'number' : ['currency', 'account'].includes(kind) ? 'string' : null);
          let chosen = mode === 'field' && ast && ast.k === 'field' ? ast.name : /\{\{([^}]+)\}\}/.exec(raw)?.[1];
          if (!options.some(item => item[0] === chosen)) chosen = options[0] && options[0][0] || '';
          controls.append(field(mode === 'absolute' ? '金额字段' : '字段', sub, chosen, name => update(mode === 'absolute' ? 'ROUND(ABS({{' + name + '}}),2)' : '{{' + name + '}}'), { select: options }));
          if (change) update(mode === 'absolute' ? 'ROUND(ABS({{' + chosen + '}}),2)' : '{{' + chosen + '}}');
        } else if (mode === 'fixed') {
          let content = !change && ast && (ast.k === 'str' || ast.k === 'num') ? text(ast.v) : '';
          const setter = v => update(kind === 'amount' ? text(v) : literal(v));
          controls.append(kind === 'account' ? accountField('指定科目代码', sub, content, setter) : field(kind === 'amount' ? '数值' : '固定文本', sub, content, setter));
          if (change) update(kind === 'amount' ? '0' : '""');
        } else if (mode === 'conditional') {
          let condition = '1', yes = kind === 'amount' ? '0' : '""', no = yes;
          if (!change && ast && ast.k === 'call' && /^IF$/i.test(ast.name)) {
            const split = splitArguments(raw); if (split.length === 3) [condition, yes, no] = split;
          }
          const apply = () => update('IF(' + condition + ',' + yes + ',' + no + ')');
          controls.append(argument('condition', 'IF · 满足条件', condition, v => { condition = v; apply(); }),
            argument('then', 'THEN · 满足时取值', yes, v => { yes = v; apply(); }),
            argument('else', 'ELSE · 其他情况取值', no, v => { no = v; apply(); }));
          if (change) apply();
        } else if (mode === 'template') {
          let template = '';
          const flatten = node => {
            if (node && node.k === 'bin' && node.op === '&') return flatten(node.l) + flatten(node.r);
            if (node && node.k === 'str') return node.v;
            if (node && node.k === 'field') return '{{' + node.name + '}}';
            return null;
          };
          if (!change && ast) template = flatten(ast) || '';
          controls.append(expressionField('模板文本（可插入 {{字段}}）', sub, template, v => update(templateExpression(v))));
          if (change) update('""');
        } else {
          controls.append(expressionField('预设计算（字段与已登记预设）', sub, raw, v => update(v)));
        }
        // Link a failing expression to a reachable editable control, not its read-only preview.
        const candidates = elements(controls).filter(el => ['INPUT', 'SELECT', 'TEXTAREA'].includes(el.tagName));
        fields.set(path, candidates[0] || fields.get(path + '.preset') || output);
      }
      draw(false); return box;
    }
    function errorsBox(errors, canLocate) {
      if (!errors || !errors.length) return null;
      return h('div', { class: 'warnbox je-rule-errors', role: 'alert', style: wrapStyle },
        h('strong', null, '发现 ' + errors.length + ' 项问题'),
        h('ul', null, errors.map(error => h('li', null,
          error.flow_id != null ? '流水 ID ' + error.flow_id + ' · ' : '',
          error.source_refs && error.source_refs.length ? error.source_refs.map(sourceLabel).join('；') + ' · ' : error.row != null ? '流水行 ' + error.row + ' · ' : '',
          error.path ? h(canLocate && fields.has(error.path) ? 'a' : 'span', canLocate && fields.has(error.path) ? {
            href: '#' + fieldId(error.path), onclick: e => { e.preventDefault(); locate(error.path); },
          } : {}, error.path.replace(/^lines\.(\d+)/, (_, i) => '分录第 ' + (Number(i) + 1) + ' 行')) : '',
          error.path ? '：' : '', error.msg))));
    }
    function preview(result, limit, more, canLocate) {
      if (!result) return h('p', { class: 'muted' }, '保存前可试算命中流水，结果仅供预览。');
      const box = h('section', { class: 'je-rule-trial', style: wrapStyle, 'aria-label': '试算 Journal Entries' },
        h('h4', null, '试算 Journal Entries'),
        h('p', { class: 'je-rule-match-count', role: 'status' }, '未生成流水 ' + result.pendingCount + ' 条；匹配条件命中 ' + result.matches.length + ' 条；按优先级及人工选择实际归属 ' + result.effectiveCount + ' 条。'),
        h('p', { class: 'muted small' }, '以下按本草稿匹配条件试算全部命中流水，配对成组交给正式引擎；停用草稿也可模拟。不会改动流水或保存 Journal Entries。'),
        result.matches.length ? h('p', { class: 'small' }, '命中来源行：' + result.matches.slice(0, 60).map(flow => flow.row).join('、') + (result.matches.length > 60 ? '……（共 ' + result.matches.length + ' 条）' : '')) : null,
        errorsBox(result.errors, canLocate === true),
        h('p', null, '生成 ' + result.vouchers.length + ' 张；跳过 ' + result.skipped.length + ' 条；错误 ' + result.errors.length + ' 项。'));
      if (!result.matches.length) box.append(h('p', { class: 'muted' }, result.pendingCount ? '没有命中的待生成流水，请检查匹配公式和业务类型。' : '没有待生成流水；可展开“业务例子”用虚构流水试算。'));
      result.vouchers.slice(0, limit).forEach((je, i) => {
        const card = h('article', { class: 'card je-rule-preview-je', style: wrapStyle },
          h('h4', null, 'Journal Entry ' + (i + 1) + ' · ' + text(je.date) + ' · ' + text(je.entity)),
          h('p', { class: 'muted small' }, '来源行：' + (je.source_rows || []).join('、') + (je.source_ids && je.source_ids.length ? '；流水 ID：' + je.source_ids.join('、') : '')),
          je.source_refs && je.source_refs.length ? h('p', { class: 'muted small', style: wrapStyle }, je.source_refs.map(sourceLabel).join('；')) : null);
        (je.lines || []).forEach((line, n) => card.append(h('div', { class: 'linebox je-rule-preview-line', style: wrapStyle },
          h('strong', null, (n + 1) + ' · ' + (line.dr_cr === 'D' ? '借 Dr' : '贷 Cr') + ' · ' + line.code),
          h('p', null, line.currency + ' ' + money(line.amount_cents) + '；USD ' + money(line.usd_cents)),
          h('p', { class: 'small' }, text(line.desc), line.project ? ' · 项目：' + line.project : ''))));
        const total = side => (je.lines || []).filter(line => line.dr_cr === side).reduce((sum, line) => sum + Number(line.usd_cents || 0), 0);
        card.append(h('p', { class: total('D') === total('C') ? 'small' : 'neg small' }, 'USD 借 Dr ' + money(total('D')) + ' / 贷 Cr ' + money(total('C')) + ' / 差额 ' + money(total('D') - total('C'))));
        box.append(card);
      });
      if (result.vouchers.length > limit && more) box.append(button('显示更多试算结果', more));
      if (result.skipped.length) box.append(h('details', { class: 'je-rule-skipped' }, h('summary', null, '查看跳过原因（' + result.skipped.length + ' 条）'),
        h('ul', null, result.skipped.map(row => h('li', null, '流水行 ' + row.row + '：' + row.reason)))));
      return box;
    }
    function updatePreview() {
      if (!previewHost) return;
      shownPreview = s.preview;
      previewHost.replaceChildren(preview(s.preview, s.previewLimit, () => { s.previewLimit += 20; updatePreview(); }, true));
    }
    function trialCurrentDraft() {
      const trial = () => { controller.trial(); updatePreview(); };
      if (!ctx.runTask) return trial();
      const current = controller, draft = s.draft;
      return ctx.runTask('试算凭证生成规则', 1, task => task.step('匹配候选流水并试算借贷分录', () => {
        if (current !== controller || draft !== s.draft || !dialog.open) { task.cancel(); return; }
        trial();
      }));
    }
    function editor() {
      const draft = s.draft, legacy = ctx.legacyTestFallback === true;
      const box = h('section', { class: 'je-rule-draft', style: wrapStyle, 'aria-label': '规则独立草稿' });
      if (s.readOnly) {
        errorsHost = h('div', { class: 'je-rule-form-errors', tabindex: '-1' });
        previewHost = h('div', { class: 'je-rule-preview', style: wrapStyle });
        box.append(h('div', { class: 'warnbox je-rule-compatibility', role: 'status', 'data-rule-readonly': 'true' },
          h('strong', null, '只读兼容规则 · 保留原表达式'),
          h('p', null, s.compatibility.join('；')),
          h('p', null, '当前规则的表达式、启停及历史 Journal Entries 均保留原值。无法无损转换时请先检查原规则，不能直接覆盖。')),
          h('pre', { class: 'je-rule-legacy-source' }, JSON.stringify(draft, null, 2)), errorsHost,
          button('关闭兼容规则', () => requestClose(), { 'data-action': 'cancel-rule' }),
          button('试算原规则', trialCurrentDraft, { 'data-action': 'trial-rule' }), previewHost, helpPanels());
        updatePreview(); return box;
      }
      if (!legacy && draft.legacy_expressions) box.append(h('details', { class: 'je-rule-migration-source' },
        h('summary', null, '已无损转换为预设规则 · 查看保留的原表达式'),
        h('p', { class: 'muted small' }, '保存时一并保留旧规则快照和原式；取消草稿不会迁移当前规则。'),
        h('pre', null, JSON.stringify(draft.legacy_expressions, null, 2))));
      dirtyNote = h('p', { class: 'muted small', role: 'status' }, controller.dirty() ? '独立草稿尚未保存。' : '修改保存在独立草稿中，点击保存才会生效。');
      const exclude = field('排除原因 Exclude Reason', 'exclude_reason', draft.exclude_reason, v => draft.exclude_reason = v);
      const voucher = h('section', { class: 'je-rule-voucher-fields' });
      const groupPresets = h('div', { class: 'je-rule-group-presets' });
      if (!legacy) [['同日同主体', presetGroupDefault], ['同日同主体及银行', presetGroupDefault + '&"|"&{{bank}}'],
        ['同日同主体及项目', presetGroupDefault + '&"|"&{{project}}']].forEach(([caption, expr]) => groupPresets.append(button(caption, () => {
          draft.pairing.group_expr = expr; const input = fields.get('pairing.group_expr'); if (input) input.value = expr; changed();
        }, { class: 'small', 'data-group-preset': caption })));
      const pairingFields = h('div', { class: 'grid2 je-rule-grid', style: gridStyle },
        legacy ? field('残差科目 Residual Account', 'pairing.residual_account', draft.pairing.residual_account, v => draft.pairing.residual_account = v, { hint: '填写科目代码本身，不加双引号；USD 借贷差额按正式引擎入账。' })
          : accountField('残差科目 Residual Account', 'pairing.residual_account', draft.pairing.residual_account, v => draft.pairing.residual_account = v),
        h('div', null, groupPresets, legacy ? field('配对分组公式 Group Expression', 'pairing.group_expr', draft.pairing.group_expr || '', v => draft.pairing.group_expr = v, { area: true, hint: '留空使用 ' + groupDefault + '。同一分组的命中流水会一起试算。' })
          : expressionField('配对分组', 'pairing.group_expr', draft.pairing.group_expr || '', v => draft.pairing.group_expr = v, { hint: '选择分组预设或插入字段；留空按同日同主体分组。同组命中流水会一起试算。' })));
      const manualDays = field('手动配对最大日差', 'pairing.manual_max_days', draft.pairing.manual_max_days ?? '', v => draft.pairing.manual_max_days = v, { number: true, hint: '0–31天；手动配对仍限同一会计月。' });
      pairingFields.append(field('手动配对策略', 'pairing.manual_policy', draft.pairing.manual_policy || 'same_group', value => {
        draft.pairing.manual_policy = value;
        if (value === 'within_days') {
          if (!Number.isInteger(draft.pairing.manual_max_days)) draft.pairing.manual_max_days = 3;
          fields.get('pairing.manual_max_days').value = draft.pairing.manual_max_days;
        } else delete draft.pairing.manual_max_days;
        manualDays.hidden = value !== 'within_days';
      }, { select: [['same_group', '仅允许同分组'], ['within_days', '允许按日差手动跨组'], ['off', '关闭手动配对']],
        hint: '只影响手动配对，自动配对仍按分组公式。跨组需填写原因；任一笔流水被质量规则阻断时整组不生成。' }), manualDays);
      manualDays.hidden = draft.pairing.manual_policy !== 'within_days';
      const visibility = () => { exclude.hidden = draft.action !== 'exclude'; voucher.hidden = draft.action !== 'voucher'; pairingFields.hidden = draft.pairing.mode === 'none'; };
      box.append(dirtyNote, h('div', { class: 'grid2 je-rule-grid', style: gridStyle },
        field('代码 Code', 'code', draft.code, v => draft.code = v),
        field('名称 Name', 'name', draft.name, v => draft.name = v),
        field('优先级 Priority', 'priority', draft.priority, v => draft.priority = v, { number: true }),
        field('启用 Enabled', 'enabled', draft.enabled, v => draft.enabled = v === 'true', { select: [['true', '启用'], ['false', '停用']] }),
        field('动作 Action', 'action', draft.action, v => { draft.action = v; visibility(); }, { select: [['voucher', '生成 Journal Entries'], ['exclude', '排除（不生成）']] }),
        field('方向 Direction', 'direction', draft.direction, v => draft.direction = v, { select: [['sign_flip', '负金额时借贷翻转'], ['fixed', '固定借贷方向']] }),
        field('微小金额 Tiny Amount', 'tiny_policy', draft.tiny_policy, v => draft.tiny_policy = v, { select: [['skip', 'USD 取整为零时跳过'], ['book', '强制入账']] }),
      ), legacy ? field('匹配条件公式 Match Condition', 'match_expr', draft.match_expr, v => draft.match_expr = v, {
        area: true, hint: '每条流水求值为 1 或 true 时命中；按优先级升序，首个命中生效。公式文本用双引号，例如 account_name="Bank Fee"。',
      }) : expressionField('匹配条件', 'match_expr', draft.match_expr, v => draft.match_expr = v), exclude, voucher);
      voucher.append(h('h4', null, '配对设置'),
        field('配对模式 Pairing Mode', 'pairing.mode', draft.pairing.mode, v => { draft.pairing.mode = v; visibility(); }, {
          select: [['none', '不配对'], ['fx_convert', '换汇：跨币种一正一负'], ['internal_transfer', '转账：同币种跨账户']],
        }), pairingFields,
        h('h4', { id: 'je-rule-lines' }, '分录行 Journal Entries · 借 Dr / 贷 Cr'),
        h('p', { class: 'muted small' }, legacy ? '每张卡片是一条分录模板。金额 / 币种 / 摘要在这里填写公式；空白可选公式使用正式引擎默认值。'
          : '每张卡片是一条分录模板。为科目、金额、币种、摘要和项目选择预设；支持条件选值和多行。空白可选值使用正式引擎默认值。'));
      const linesHost = h('div', { class: 'je-rule-lines' });
      fields.set('lines', linesHost); linesHost.setAttribute('tabindex', '-1');
      function drawLines() {
        disposeWidgets(linesHost);
        Array.from(fields.keys()).filter(key => key.startsWith('lines.')).forEach(key => fields.delete(key));
        linesHost.replaceChildren(...draft.lines.map((line, i) => {
          const card = h('section', { id: fieldId('lines.' + i), class: 'linebox je-rule-line-card', style: wrapStyle, tabindex: '-1' },
            h('div', { class: 'row gap je-rule-line-heading', style: actionStyle }, h('strong', null, '分录第 ' + (i + 1) + ' 行'),
              button('删除此分录行', () => { draft.lines.splice(i, 1); changed(); drawLines(); }, { class: 'small', 'aria-label': '删除分录第 ' + (i + 1) + ' 行' })),
            h('div', { class: 'grid2 je-rule-grid', style: gridStyle },
              field('借贷方向 Dr / Cr', 'lines.' + i + '.side', line.side, v => line.side = v, { select: [['debit', '借 Dr'], ['credit', '贷 Cr'], ['auto', '自动 Auto（首借后贷，负值翻转）']] }),
              ...lineFields.map(([key, label]) => legacy ? field(label, 'lines.' + i + '.' + key, line[key], v => line[key] = v)
                : valuePreset(label.replace('公式', ''), 'lines.' + i + '.' + key, line[key], v => line[key] = v,
                  key === 'account_expr' ? 'account' : /amount/.test(key) ? 'amount' : key === 'currency_expr' ? 'currency' : 'text'))));
          fields.set('lines.' + i, card); return card;
        }));
      }
      drawLines();
      voucher.append(linesHost, button('添加分录行', () => {
        draft.lines.push(newLine(draft.lines.length % 2 ? 'credit' : 'debit', ctx)); changed(); drawLines();
        locate('lines.' + (draft.lines.length - 1) + '.account_expr');
      }, { 'data-action': 'add-line' }));
      box.append(field('规则备注 Note', 'note', draft.note, v => draft.note = v, { area: true }));
      errorsHost = h('div', { class: 'je-rule-form-errors', tabindex: '-1' });
      box.append(errorsHost, h('div', { class: 'row gap je-rule-draft-actions', style: actionStyle },
        button('保存规则', () => run(() => controller.save(), true), { class: 'primary', 'data-action': 'save-rule' }),
        button('取消草稿', () => requestClose(), { 'data-action': 'cancel-rule' }),
        button('试算命中流水', trialCurrentDraft, { 'data-action': 'trial-rule' })));
      previewHost = h('div', { class: 'je-rule-preview', style: wrapStyle });
      box.append(previewHost, helpPanels()); visibility(); updatePreview();
      return box;
    }
    function helpContent(key) {
      if (!ctx.legacyTestFallback) {
        const deps = dependencies(ctx);
        if (!deps.catalog) return h('p', { class: 'warnbox' }, '预设规则组件未载入，请重新打开新版程序。');
        if (key === 'fields') return h('div', { id: 'je-rule-help-fields', class: 'je-rule-fields-help' },
          h('h3', null, '可用字段 · 输入 {{ 选择'), tokenFields().map(item => h('p', null,
            h('code', null, '{{' + item.key + '}}'), ' · ' + item.label + (item.derived ? '（派生字段）' : ''))));
        if (key === 'functions') return h('div', { id: 'je-rule-help-functions', class: 'je-rule-functions-help' },
          h('h3', null, '预设逻辑与计算'), h('p', { class: 'muted small' }, 'IF 选择满足或 ELSE 分支；AND 要求全部满足，OR 要求任一满足。输入框旁的预设按钮会插入模板。'),
          (deps.catalog.presets ? deps.catalog.presets('flow') : []).map(item => h('article', { class: 'card' },
            h('strong', null, item.label), h('p', null, item.description || ''), h('code', null, item.template))));
        if (key === 'examples') return h('div', { id: 'je-rule-help-examples', class: 'je-rule-business-help' },
          h('h3', null, '虚构业务预设'), businessExamples().map(example => h('article', { class: 'card' },
            h('h4', null, example.rule.name), h('p', null, example.input), h('p', null, example.explanation),
            button('用此例子新建草稿', () => run(() => controller.add(clone(example.rule))), { 'aria-label': '用' + example.rule.name + '新建草稿' }))));
      }
      if (key === 'fields') return h('div', { id: 'je-rule-help-fields', class: 'helpbox je-rule-fields-help', style: wrapStyle },
        h('h3', null, '可用字段'), h('p', { class: 'muted small' }, '示例值由虚构利息流水通过正式公式引擎计算。'),
        fieldHelp.map(([name, meaning]) => {
          const expressions = name === 'year / month' ? ['year', 'month'] : [name.split(' / ')[0]];
          let value;
          try { value = expressions.map(expr => text(evaluateExample(expr, 'interest', ctx))).join(' / '); }
          catch (failure) { value = '公式错误：' + failure.message; }
          return h('p', null, h('code', null, name), '：' + meaning, h('span', { class: 'je-rule-field-value small' }, ' 示例：' + value));
        }));
      if (key === 'functions') {
        const panel = h('div', { id: 'je-rule-help-functions', class: 'je-rule-functions-help', style: wrapStyle }, h('h3', null, '函数例子：输入 → 公式 → 结果'),
          h('p', { class: 'muted' }, '全部使用虚构银行和示例主数据。表达式可修改并计算，结果不会写入规则或流水。'));
        functionExamples.forEach(example => {
          const id = 'je-rule-demo-' + example.name.toLowerCase();
          const input = h('input', { id, class: 'mono', value: example.expr, style: 'width:100%;min-width:0' });
          const output = h('output', { for: id, class: 'je-rule-expression-result', 'aria-live': 'polite' });
          const compute = () => {
            try { output.textContent = '结果：' + text(evaluateExample(input.value, example.sample, ctx)); }
            catch (error) { output.textContent = '公式错误：' + error.message; }
          };
          compute();
          panel.append(h('article', { class: 'card je-rule-function-example', style: wrapStyle },
            h('h4', null, example.name), h('p', null, '输入：' + example.input), h('p', { class: 'small' }, example.use),
            h('label', { for: id }, example.name + ' 可试算表达式'), input,
            h('div', { class: 'row gap', style: actionStyle }, button('计算 ' + example.name + ' 表达式', compute), output)));
        });
        return panel;
      }
      if (key === 'examples') {
        const panel = h('div', { id: 'je-rule-help-examples', class: 'je-rule-business-help', style: wrapStyle }, h('h3', null, '虚构业务：匹配条件与分录公式'),
          h('p', { class: 'muted' }, '匹配条件决定用哪些流水；分录公式决定命中后生成的科目、金额、币种、摘要。两处分别填写，均调用同一公式引擎。'));
        businessExamples().forEach(example => {
          const id = 'je-rule-business-' + example.key;
          const condition = h('textarea', { id, class: 'mono wide', rows: 2, style: 'min-width:0;max-width:100%' });
          condition.value = example.rule.match_expr;
          const result = h('div', { class: 'je-rule-example-result', style: wrapStyle });
          panel.append(h('article', { class: 'card je-rule-business-example', style: wrapStyle },
            h('h4', null, example.rule.name), h('p', null, '输入：' + example.input), h('p', null, example.explanation),
            h('label', { for: id }, example.rule.name + '匹配条件（可修改试算）'), condition,
            example.rule.lines.map((line, i) => h('p', { class: 'mono', style: wrapStyle }, '模板第 ' + (i + 1) + ' 行：' +
              (line.side === 'credit' ? '贷 Cr' : line.side === 'debit' ? '借 Dr' : '自动 Auto') + '；科目 ' + line.account_expr + '；USD ' + line.amount_expr + '；原币 ' + line.amount_orig_expr + '；币种 ' + line.currency_expr + '；摘要 ' + line.desc_expr)),
            example.rule.pairing.mode !== 'none' ? h('p', { class: 'mono', style: wrapStyle }, '配对分组：' + example.rule.pairing.group_expr + '；残差科目：' + example.rule.pairing.residual_account) : null,
            h('div', { class: 'row gap', style: actionStyle },
              button('试算此业务例子', () => {
                const rule = clone(example.rule); rule.match_expr = condition.value;
                result.replaceChildren(preview(trialRule(rule, example.flows, example.master, dependencies(ctx)), 20));
              }, { 'aria-label': '试算' + example.rule.name }),
              button('用此例子新建草稿', () => run(() => controller.add(Object.assign(clone(example.rule), { match_expr: condition.value }))), { 'aria-label': '用' + example.rule.name + '新建草稿' })), result));
        });
        return panel;
      }
      return null;
    }
    function helpPanels() {
      const container = h('section', { class: 'je-rule-help', style: wrapStyle, 'aria-label': '规则编辑帮助' });
      const captions = { fields: '字段', functions: '函数', examples: '业务示例' };
      let active = null, openingTimer = null, closingTimer = null, observer = null, stopped = false;
      const connectors = new Map();
      const clearOpening = () => { if (openingTimer != null) win.clearTimeout(openingTimer); openingTimer = null; };
      const clearClosing = () => { if (closingTimer != null) win.clearTimeout(closingTimer); closingTimer = null; };
      function position() {
        if (!active) return;
        const { trigger, panel } = active;
        const anchor = trigger.getBoundingClientRect();
        const width = win.innerWidth || doc.documentElement && doc.documentElement.clientWidth || 1024;
        const height = win.innerHeight || doc.documentElement && doc.documentElement.clientHeight || 768;
        const margin = 12, gap = 6, panelWidth = Math.max(0, Math.min(680, width - margin * 2));
        const above = Math.max(0, anchor.top - margin - gap), below = Math.max(0, height - anchor.bottom - margin - gap);
        const up = above >= Math.min(240, height * .5) || above >= below;
        panel.style.width = panelWidth + 'px';
        panel.style.maxHeight = Math.min(480, up ? above : below) + 'px';
        panel.style.left = Math.max(margin, Math.min(anchor.left, width - margin - panelWidth)) + 'px';
        panel.style.top = up ? 'auto' : Math.max(margin, anchor.bottom + gap) + 'px';
        panel.style.bottom = up ? Math.max(margin, height - anchor.top + gap) + 'px' : 'auto';
        panel.setAttribute('data-placement', up ? 'above' : 'below');
      }
      function detachPosition() {
        if (observer) observer.disconnect(); observer = null;
        if (win.removeEventListener) win.removeEventListener('resize', position);
        if (dialog) dialog.removeEventListener('scroll', position, true);
      }
      function closeHelp(focus) {
        clearOpening(); clearClosing(); detachPosition();
        if (!active) return false;
        const old = active; active = null;
        old.trigger.setAttribute('aria-expanded', 'false'); old.panel.remove();
        if (focus) old.trigger.focus();
        return true;
      }
      function openHelp(key, focus) {
        if (stopped || s.busy || !s.draft || !dialog.open || disposed) return;
        clearOpening(); clearClosing();
        if (!active || active.key !== key) {
          closeHelp(false);
          const entry = connectors.get(key), content = helpContent(key);
          const panel = h('aside', { class: 'je-rule-help-popover', role: 'region', 'aria-label': captions[key] + '帮助', tabindex: '-1',
            onpointerenter: () => { clearClosing(); clearOpening(); }, onpointerleave: leave,
            onfocusin: () => clearClosing(), onfocusout: e => { if (!entry.wrapper.contains(e.relatedTarget)) leave(e); } },
            h('div', { class: 'je-rule-help-heading' }, h('strong', null, captions[key] + '帮助'),
              button('关闭帮助', () => closeHelp(true), { class: 'small', 'aria-label': '关闭' + captions[key] + '帮助' })), content);
          active = { key, trigger: entry.trigger, panel, wrapper: entry.wrapper };
          entry.trigger.setAttribute('aria-expanded', 'true'); entry.wrapper.append(panel);
          position();
          if (win.ResizeObserver) { observer = new win.ResizeObserver(position); observer.observe(dialog); }
          if (win.addEventListener) win.addEventListener('resize', position);
          dialog.addEventListener('scroll', position, true);
        }
        if (focus) active.panel.focus();
      }
      function leave(e) {
        if (stopped) return;
        clearOpening();
        const wrapper = e.currentTarget && e.currentTarget.getAttribute('data-help-connector') ? e.currentTarget : active && active.wrapper;
        if (wrapper && e.relatedTarget && wrapper.contains(e.relatedTarget)) { clearClosing(); return; }
        clearClosing();
        // Bridge the physical gap to a fixed popover; entering either surface cancels this timer.
        closingTimer = win.setTimeout(() => { closingTimer = null; closeHelp(false); }, 100);
      }
      function enter(key, e) {
        if (stopped) return;
        clearClosing();
        if (e.pointerType === 'touch' || s.busy || active && active.key === key) return;
        clearOpening(); openingTimer = win.setTimeout(() => { openingTimer = null; openHelp(key, false); }, 500);
      }
      Object.entries(captions).forEach(([key, caption]) => {
        const wrapper = h('span', { class: 'je-rule-help-connector', 'data-help-connector': key,
          onpointerenter: e => enter(key, e), onpointerleave: leave });
        const trigger = button(caption, () => { if (active && active.key === key) closeHelp(false); else openHelp(key, false); }, {
          class: 'small je-rule-help-trigger', 'data-help': key, 'aria-expanded': 'false', 'aria-controls': 'je-rule-help-' + key,
          onpointerenter: e => enter(key, e), onpointerleave: e => leave({ currentTarget: wrapper, relatedTarget: e.relatedTarget }),
          onkeydown: e => { if (e.key === 'ArrowDown' || e.key === 'F1') { e.preventDefault(); openHelp(key, true); } },
        });
        wrapper.append(trigger); connectors.set(key, { wrapper, trigger }); container.append(wrapper);
      });
      helpClose = focus => closeHelp(focus);
      helpCleanup = () => { stopped = true; closeHelp(false); helpClose = () => false; };
      return container;
    }
    function drawList() {
      const rules = controller.filteredRules(), allRules = ctx.state.rules || [];
      const pages = Math.max(1, Math.ceil(rules.length / s.pageSize)); s.page = Math.min(s.page, pages);
      const key = JSON.stringify([allRules, s.original && s.original.code, s.filter, s.page, s.pageSize, Array.from(s.selection)]);
      if (key === tableKey) return;
      tableKey = key;
      const columns = [
        ['select', '选择', 'center'], ['priority', '优先级', 'right'], ['code', '代码', 'left'], ['name', '名称', 'left'], ['enabled', '启停', 'center'],
        ['action', '动作', 'left'], ['pairing', '配对模式', 'left'], ['match_expr', '匹配条件', 'left'], ['operations', '操作', 'center'],
      ];
      const attrsFor = (column, align) => ({ class: 'je-rule-col-' + column, 'data-align': align, style: 'text-align:' + align });
      const body = h('tbody'), pageRules = rules.slice((s.page - 1) * s.pageSize, s.page * s.pageSize);
      const pairingName = { none: '不配对', fx_convert: '换汇配对', internal_transfer: '内部转账' };
      pageRules.forEach(rule => {
        const active = bool(rule.enabled, true), selected = s.original && (sameId(s.original.id, rule.id) || rule.id == null && rule.code === s.original.code);
        const attrs = { class: 'small', 'data-rule-code': rule.code };
        const operations = h('div', { class: 'row gap je-rule-summary-actions', style: actionStyle + ';justify-content:center' },
          button('编辑', e => run(() => controller.open(rule), false, e.currentTarget || e.target), Object.assign({}, attrs, { 'data-action': 'edit-rule', 'aria-label': '编辑规则 ' + rule.code, 'aria-haspopup': 'dialog' })),
          button('复制', e => run(() => controller.copy(rule), false, e.currentTarget || e.target), Object.assign({}, attrs, { 'data-action': 'copy-rule', 'aria-label': '复制规则 ' + rule.code, 'aria-haspopup': 'dialog' })),
          button(active ? '停用' : '启用', () => run(() => controller.toggle(rule), true), Object.assign({}, attrs, { 'data-action': 'toggle-rule', 'aria-label': (active ? '停用' : '启用') + '规则 ' + rule.code })),
          button('删除', () => { controller.prepareDelete(rule); sync(); }, Object.assign({}, attrs, { 'data-action': 'delete-rule', 'aria-label': '删除规则 ' + rule.code })));
        const check = h('input', { type: 'checkbox', checked: s.selection.has(ruleKey(rule)), 'data-action': 'select-rule', 'data-rule-code': rule.code,
          'aria-label': '选择规则 ' + rule.code, onchange: e => controller.select(rule, e.target.checked) });
        const values = [check, text(rule.priority), h('code', null, rule.code), text(rule.name), h('span', { class: 'badge ' + (active ? 'ok' : 'warn') }, active ? '启用' : '停用'),
          rule.action === 'exclude' ? '排除' : '生成 Journal Entries', pairingName[(rule.pairing || {}).mode || 'none'] || text((rule.pairing || {}).mode),
          h('code', null, rule.match_expr || '尚未填写匹配条件'), operations];
        body.append(h('tr', { class: 'je-rule-summary' + (selected ? ' je-rule-selected' : '') + (s.selection.has(ruleKey(rule)) ? ' je-rule-checked' : ''), 'data-rule-code': rule.code },
          columns.map(([column, , align], i) => h('td', { ...attrsFor(column, align),
            title: column === 'match_expr' ? rule.match_expr || null : column === 'name' ? rule.name || null : null }, values[i]))));
      });
      const table = h('table', { class: 'je-rule-table', 'aria-label': '全部规则（包括停用规则）' },
        h('thead', null, h('tr', null, columns.map(([column, caption, align]) => h('th', Object.assign({ scope: 'col' }, attrsFor(column, align)), caption)))), body);
      const size = h('select', { id: 'je-rule-page-size', 'aria-label': '每页规则条数', onchange: e => controller.setPageSize(e.target.value) },
        [20, 50, 100, 200].map(value => h('option', { value, selected: s.pageSize === value }, value + ' 条 / 页')));
      size.value = text(s.pageSize);
      listHost.replaceChildren(h('p', { class: 'muted small je-rule-count', role: 'status' }, '共 ' + allRules.length + ' 条规则（包括停用规则）；筛选 ' + rules.length + ' 条；已选 ' + controller.selectedRules().length + ' 条（跨页保留）。'),
        h('div', { class: 'row gap je-rule-selection-toolbar', style: actionStyle },
          button('全选筛选结果（' + rules.length + ' 条）', () => controller.selectFiltered(true), { 'data-action': 'select-filtered-rules' }),
          button('清空选择', () => controller.clearSelection(), { 'data-action': 'clear-rule-selection' })),
        h('div', { class: 'je-rule-table-scroll', tabindex: '0', role: 'region', 'aria-label': '凭证生成规则表格' }, table),
        h('div', { class: 'row gap je-rule-pagination', style: actionStyle },
          button('上一页', () => controller.setPage(s.page - 1), { 'data-action': 'previous-rule-page', 'data-locked': String(s.page === 1) }),
          h('span', { role: 'status', 'data-rule-page': 'status' }, '第 ' + s.page + ' / ' + pages + ' 页'),
          button('下一页', () => controller.setPage(Math.min(pages, s.page + 1)), { 'data-action': 'next-rule-page', 'data-locked': String(s.page === pages) }), size),
        ...(!rules.length ? [h('div', { class: 'card je-rule-empty' }, allRules.length ? '没有匹配的规则。修改搜索条件后点击“搜索”。' : '暂无规则。点击“新增规则”创建，保存前不会写入账套。')] : []));
    }
    function drawDelete() {
      if (s.batch) {
        const batch = s.batch, captions = { enable: '启用', disable: '停用', copy: '复制', delete: '删除', priority: '设置优先级' };
        const content = h('section', { class: 'warnbox je-rule-bulk-preview', role: 'region', 'aria-label': '批量规则操作预览' },
          h('h3', null, '批量' + captions[batch.action] + ' · ' + batch.rows.length + ' 条规则'),
          h('p', null, '已固定所选规则：' + batch.rows.map(rule => rule.code).join('、')),
          h('p', null, '相关待生成流水 ' + batch.impact.pending + ' 条（人工指定 ' + batch.impact.overrides + ' 条）；已有 ' + batch.impact.history + ' 张 Journal Entries 及历史快照保留。'));
        if (batch.action === 'delete') content.append(h('p', null, '确认后先完成账套备份，再整批删除并重新分类。任一写入失败整批回滚。'));
        if (batch.action === 'copy') content.append(h('p', null, '副本自动分配唯一代码，保留来源追溯，解除旧导入批归属。'));
        if (batch.action === 'priority') content.append(field('所选规则的新优先级', 'bulk.priority', batch.priority, v => batch.priority = v, { number: true }));
        content.append(h('div', { class: 'row gap', style: actionStyle },
          button('确认批量' + captions[batch.action], () => run(() => controller.applyBulk(), true), { 'data-action': 'confirm-bulk-rules' }),
          button('取消批量操作', () => controller.cancelBulk(), { 'data-action': 'cancel-bulk-rules' })));
        deleteHost.replaceChildren(content); return;
      }
      if (!s.deleting) { deleteHost.replaceChildren(); return; }
      const { rule, impact } = s.deleting;
      deleteHost.replaceChildren(h('section', { class: 'warnbox je-rule-delete-confirm', role: 'region', 'aria-label': '删除规则确认', style: wrapStyle },
        h('h3', null, '删除规则 ' + rule.code),
        h('p', null, '影响 ' + impact.pending + ' 条待生成流水（人工指定 ' + impact.overrides + ' 条）。删除后清除规则引用并重新分类。'),
        h('p', null, '已有 ' + impact.history + ' 张 Journal Entries 及规则历史快照保留。删除前自动备份；删除最后一条后规则列表保持为空。'),
        h('div', { class: 'row gap', style: actionStyle },
          button('确认删除规则', () => run(() => controller.remove(), true), { 'data-action': 'confirm-delete-rule' }),
          button('取消删除', () => { s.deleting = null; sync(); }, { 'data-action': 'cancel-delete-rule' }))));
    }
    function restoreFocus() {
      let target = returnFocus;
      if (!target || !view.contains(target)) {
        const action = target && target.getAttribute('data-action'), code = target && target.getAttribute('data-rule-code');
        target = elements(root).find(el => action && el.getAttribute('data-action') === action && el.getAttribute('data-rule-code') === code)
          || elements(root).find(el => el.getAttribute('data-action') === 'new-rule');
      }
      if (target && target.focus) target.focus();
      returnFocus = null;
    }
    function closeDialog() {
      helpCleanup(); disposeWidgets();
      if (pageObserver) pageObserver.disconnect(); pageObserver = null;
      if (!dialog.open) return;
      if (dialog.close) { internalCloses++; dialog.close(); } else dialog.removeAttribute('open');
      restoreFocus();
    }
    function monitorPage() {
      if (pageObserver || !win.MutationObserver || !doc.documentElement) return;
      pageObserver = new win.MutationObserver(() => {
        if (!view.isConnected || !view.contains(root)) {
          helpCleanup(); disposeWidgets();
          if (dialog.open) { if (dialog.close) { internalCloses++; dialog.close(); } else dialog.removeAttribute('open'); }
          if (pageObserver) pageObserver.disconnect(); pageObserver = null;
        }
      });
      pageObserver.observe(doc.documentElement, { childList: true, subtree: true });
    }
    function sync() {
      if (disposed) return;
      if (root && root.isConnected === false) { helpCleanup(); disposeWidgets(); return; }
      drawList(); drawDelete();
      if (s.draft) {
        if (formDraft !== s.draft) {
          helpCleanup(); disposeWidgets(); fields.clear(); formDraft = s.draft;
          dialogTitle.textContent = s.original ? '编辑规则 · ' + s.original.code : '新增规则 · 尚未保存';
          dialogBody.replaceChildren(editor());
        }
        if (!dialog.open) {
          if (!returnFocus) rememberFocus();
          if (dialog.showModal) dialog.showModal(); else dialog.setAttribute('open', '');
          locate('code');
        }
        monitorPage();
        errorsHost.replaceChildren(...(s.errors.length ? [errorsBox(s.errors, true)] : []));
        if (shownPreview !== s.preview) updatePreview();
        listErrors.replaceChildren();
      } else {
        closeDialog();
        if (formDraft) { dialogBody.replaceChildren(); fields.clear(); formDraft = null; dirtyNote = null; previewHost = null; errorsHost = null; }
        listErrors.replaceChildren(...(s.errors.length ? [errorsBox(s.errors, false)] : []));
      }
      setBusy();
    }
    dialogTitle = h('h3', { id: 'je-rule-dialog-title' });
    dialogBody = h('div', { class: 'je-rule-dialog-body' });
    dialog = h('dialog', { class: 'je-rule-dialog', 'aria-labelledby': 'je-rule-dialog-title', 'data-rule-dialog': 'editor',
      oncancel: e => { e.preventDefault(); if (!helpClose(true)) return requestClose('关闭编辑'); },
      onkeydown: e => { if (e.key === 'Escape') { e.preventDefault(); if (e.stopPropagation) e.stopPropagation(); if (!helpClose(true)) return requestClose('关闭编辑'); } },
      onclose: () => {
        // Native/programmatic closes use the same guard; internal close already cleared the draft.
        if (internalCloses) { internalCloses--; return; }
        if (s.draft && !disposed) { if (!dialog.open && dialog.showModal) dialog.showModal(); return requestClose('关闭编辑'); }
      },
    }, h('div', { class: 'je-rule-dialog-heading' }, dialogTitle,
      button('关闭', () => requestClose(), { class: 'small', 'data-action': 'close-rule', 'aria-label': '关闭规则编辑' })), dialogBody);
    listHost = h('section', { class: 'je-rule-list', style: wrapStyle });
    deleteHost = h('div', { class: 'je-rule-delete-host' }); listErrors = h('div', { class: 'je-rule-list-errors' });
    const searchInput = h('input', { id: 'je-rule-search', type: 'search', placeholder: '代码、名称、匹配条件、备注', 'aria-label': '搜索生成规则',
      oninput: e => s.filterDraft.query = e.target.value,
      onkeydown: e => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); controller.applyFilter(); } } });
    const statusInput = h('select', { id: 'je-rule-status-filter', 'aria-label': '规则启停筛选', onchange: e => s.filterDraft.status = e.target.value,
      onkeydown: e => { if (e.key === 'Enter') { e.preventDefault(); controller.applyFilter(); } } },
      [['all', '全部（含停用）'], ['enabled', '仅启用'], ['disabled', '仅停用']].map(([value, caption]) => h('option', { value }, caption)));
    statusInput.value = 'all';
    root = h('div', { class: 'je-rule-editor', style: wrapStyle },
      h('h2', null, '生成规则编辑器'),
      h('p', { class: 'muted' }, '按优先级升序匹配，首个命中生效。规则修改只影响待生成流水；已有 Journal Entries 及历史快照保留。'),
      h('div', { class: 'row gap je-rule-toolbar', style: actionStyle },
        button('新增规则', e => run(() => controller.add(), false, e.currentTarget || e.target), { class: 'primary', 'data-action': 'new-rule', 'aria-haspopup': 'dialog' }),
        button('下载生成规则模板', () => run(() => controller.downloadTemplate()), { 'data-action': 'download-rule-template' })),
      h('div', { class: 'row gap je-rule-search-toolbar', style: actionStyle },
        h('label', { for: 'je-rule-search' }, '搜索规则'), searchInput,
        h('label', { for: 'je-rule-status-filter' }, '启停'), statusInput,
        button('搜索', () => controller.applyFilter(), { 'data-action': 'search-rules' })),
      h('div', { class: 'row gap je-rule-bulk-toolbar', style: actionStyle },
        ...[['enable', '批量启用'], ['disable', '批量停用'], ['copy', '批量复制'], ['priority', '批量优先级'], ['delete', '批量删除']].map(([action, caption]) =>
          button(caption, () => controller.prepareBulk(action), { 'data-action': 'bulk-' + action + '-rules' })),
        button('导出所选规则', () => run(() => controller.exportSelected()), { 'data-action': 'export-selected-rules' })),
      listHost, deleteHost, listErrors, dialog);
    view.replaceChildren(root);
    controller.subscribe(sync); sync();
    return {
      get controller() { return controller; },
      update(next) {
        if (scopeOf(next) !== activeScope) {
          if (s.busy || controller.dirty()) {
            if (next.toast) next.toast('规则草稿未保存或操作进行中，请先完成离开确认。', 'warn');
            return controller;
          }
          closeDialog(); controller.subscribe(null);
          controller = controllers.get(scopeOf(next));
          if (!controller) { controller = createController(next); controllers.set(scopeOf(next), controller); }
          s = controller.session; formDraft = null; fields.clear(); tableKey = '';
          searchInput.value = s.filterDraft.query; statusInput.value = s.filterDraft.status;
          dialogBody.replaceChildren(); controller.subscribe(sync);
        }
        ctx = Object.assign({}, next); activeScope = scopeOf(next); controller.updateContext(next);
        if (!view.contains(root)) view.replaceChildren(root);
        sync(); return controller;
      },
      async canLeave(reason) {
        const active = controller, allowed = await active.canLeave(reason);
        if (allowed && controller === active) { helpCleanup(); sync(); }
        return allowed && controller === active;
      },
      async dispose(reason) {
        const active = controller;
        if (!await this.canLeave(reason) || controller !== active || s.busy || s.draft) return false;
        helpCleanup(); if (pageObserver) pageObserver.disconnect(); pageObserver = null;
        controllers.forEach(item => item.dispose()); controllers.clear(); disposed = true;
        root.remove(); return true;
      },
    };
  }

  function render(view, ctx) {
    if (!view || !ctx || !ctx.h || !ctx.state) throw new Error('JERuleEditor.render 需要 view、h 和 state');
    let record = views.get(view);
    if (!record) { record = createView(view, ctx); views.set(view, record); }
    else record.update(ctx);
    return record.controller;
  }
  async function canLeave(view, reason) {
    const record = views.get(view); return record ? record.canLeave(reason) : true;
  }
  async function dispose(view, reason) {
    const record = views.get(view);
    if (!record) return true;
    const allowed = await record.dispose(reason);
    if (allowed) views.delete(view);
    return allowed;
  }

  const api = { render, canLeave, dispose, createController, validateRule, inspectMatches, trialRule, migrateReferences,
    newRule, newLine, fixtures, functionExamples, businessExamples, evaluateExample };
  global.JERuleEditor = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);


/* Quality UI: host-owned atomic candidate commits, stable native dialog, no storage saves. */
(function (global) {
  'use strict';
  const clone = v => v == null ? v : JSON.parse(JSON.stringify(v));
  const text = v => v == null ? '' : String(v);
  const same = (a,b) => a != null && b != null && String(a) === String(b);
  const levels = [['error','错误'],['warning','警告'],['info','提示']];
  const targets = [['flow','流水'],['voucher','JE'],['line','JE 分录行'],['balance','银行余额区间']];
  function create(ctx) {
    const { h, row, table } = ctx;
    const canEditRules = () => !ctx.canEditRules || ctx.canEditRules();
    const requireEditor = () => { if(!canEditRules()) throw new Error('修改质量规则仅限 Admin'); };
    const dump = () => ctx.getDump(), active = () => typeof ctx.activeBookId === 'function' ? ctx.activeBookId() : ctx.activeBookId;
    const Q = () => global.JEQuality;
    const owned = (d,t,id) => (d.stores[t] || []).filter(r => same(r.book_id,id));
    const state = { tab: 'results', page: 1, pageSize: 20, selected: new Set(), busy: false, editor: null,
      filters: { book: '', period: '', severity: '', code: '', status: 'current', query: '' }, ruleFilters: { query: '', severity: '', enabled: '', target: '' } };
    let view = null, scopeSeen = null, disposed = false;
    const scope = () => active() || state.filters.book;
    const error = e => ctx.toast(e && e.message || String(e), 'err');
    const button = (label, fn, attrs) => h('button', { type: 'button', ...attrs, onclick: async e => { try { await fn(e); } catch (ex) { error(ex); } } }, label);
    const input = (label, value, attrs) => h('input', { 'aria-label': label, value: text(value), ...attrs });
    function select(label, value, values, attrs) {
      const el = h('select', { 'aria-label': label, ...attrs }, values.map(([v,t]) => h('option', { value: v }, t)));
      el.value = text(value); return el;
    }
    function capture(id) {
      const d = dump();
      if (!id || !(d.stores.books || []).some(b => same(b.id,id))) throw new Error('请先选择一个主体账套');
      return { id, active: active(), rev: d._rev, local: d._local_rev, fingerprint: Q().fingerprint(d,id) };
    }
    function guard(token, candidate) {
      const d = candidate || dump();
      if (!same(scope(),token.id) || text(active()) !== text(token.active)) throw new Error('主体上下文已改变，请重新操作');
      if (d._rev !== token.rev || d._local_rev !== token.local || Q().fingerprint(d,token.id) !== token.fingerprint) throw new Error('账套已有更新，请重新打开或选择后操作');
    }
    async function atomic(token, writer, meta) {
      guard(token);
      const result = await ctx.mutate(async candidate => { guard(token,candidate); const result = await writer(candidate); Q().invalidate(candidate,[token.id]); return result; }, undefined, meta);
      return result;
    }
    const refresh = () => { if (view && !disposed) render(view); };
    function uniqueCode(base, rows) {
      const used = new Set(rows.map(r => text(r.code).toLowerCase())); let code = base, n = 2;
      while (used.has(code.toLowerCase())) code = base + '_' + n++;
      return code;
    }
    function rules(id) { return owned(dump(),'quality_rules',id || scope()); }
    function dirty() { return !!state.editor && JSON.stringify(state.editor.draft) !== state.editor.baseline; }
    function releaseEditor() {
      const e = state.editor; if (!e) return;
      if (e.attachment) { if (typeof e.attachment === 'function') e.attachment(); else if (e.attachment.dispose) e.attachment.dispose(); else if (e.attachment.destroy) e.attachment.destroy(); }
      e.dialog.close(); e.dialog.remove(); state.editor = null;
    }
    async function closeEditor(force) {
      if (state.busy) return false;
      if (!force && dirty() && !await ctx.ask('质量规则草稿尚未保存，是否放弃本次修改？','关闭编辑')) return false;
      releaseEditor(); return true;
    }
    async function canLeave() {
      if (state.busy) { ctx.toast('质量操作正在保存，请稍候'); return false; }
      return closeEditor(false);
    }
    async function dispose() { if (!await canLeave()) return false; disposed = true; view = null; return true; }
    async function runChecks() {
      if (state.busy || state.editor) throw new Error('请先保存或关闭规则编辑');
      const token = capture(scope()); state.busy = true;
      try {
        const result = await atomic(token, d => Q().run(d,token.id,{ trigger: 'manual' }), {
          title: '运行质量检查', work: '按当前规则检查数据并生成结果快照',
          result: (task, result) => {
            if (result.run.status === 'failed') task.fail('质量检查运行失败，请查看结果与规则错误');
            else task.summary(result.reused ? '数据与规则未变，沿用本次检查结果' : '已保存检查结果；请核对命中的问题');
          },
        });
        ctx.toast(result.run.status === 'failed' ? '质量检查运行失败，请查看结果与规则错误' : result.reused ? '数据与规则未变，沿用本次检查结果' : '质量检查完成', result.run.status === 'failed' ? 'err' : undefined);
        return result;
      } finally { state.busy = false; refresh(); }
    }
    function bulkPreview(kind, token, selectedRules, fields) {
      const labels = { enable: '批量启用', disable: '批量停用', copy: '批量复制', delete: '批量删除', severity: '批量修改严重级别', policy: '批量修改生成策略' };
      if (!Object.prototype.hasOwnProperty.call(labels,kind)) throw new Error('不支持的质量规则操作');
      const name = ((dump().stores.books || []).find(b => same(b.id,token.id)) || {}).name || token.id;
      const blocking = selectedRules.filter(r => r.enabled !== false && r.block_generation === true).length;
      let impact;
      if (kind === 'enable') impact = '启用所选业务检查；其中 ' + selectedRules.filter(r => r.block_generation === true).length + ' 条设置为阻止生成，命中时会拦截相关流水。';
      else if (kind === 'disable' || kind === 'delete') impact = (kind === 'delete' ? '删除' : '停用') + '所选业务检查；其中当前启用且阻止生成的 ' + blocking + ' 条将不再据此拦截相关流水。';
      else if (kind === 'copy') impact = '新增 ' + selectedRules.length + ' 条规则，副本沿用启用状态和生成策略；其中 ' + blocking + ' 条启用且阻止生成，后续可能增加问题或生成拦截。';
      else if (kind === 'severity') {
        const level = levels.find(([value]) => value === fields.severity);
        if (!level) throw new Error('请选择有效的严重级别');
        impact = '严重级别改为“' + level[1] + '”；阻止生成策略保持，所选规则中仍有 ' + blocking + ' 条启用且阻止生成。';
      } else {
        if (typeof fields.block_generation !== 'boolean') throw new Error('请选择有效的生成策略');
        impact = fields.block_generation ? '生成策略改为“阻止生成”；所选规则中 ' + selectedRules.filter(r => r.enabled !== false).length + ' 条已启用，命中时会拦截相关流水。' : '生成策略改为“仅记录”；所选业务规则将不再拦截生成，启用状态及严重级别保持。';
      }
      return ['主体：' + name, '操作：' + labels[kind], '所选条数：' + selectedRules.length + ' 条', '对生成的影响：' + impact,
        '系统 JE 结构、平衡及来源引用检查始终启用；现有 JE 保持原样。',
        '应用后旧检查结果将标为过期，请重新运行质量检查；后续生成采用修改后的规则。',
        ...(kind === 'delete' ? ['删除前仍须成功备份，历史检查及对象快照保留。'] : [])].join('\n');
    }
    async function runBulk(kind, ids, patch) {
      requireEditor();
      if (state.busy) throw new Error('质量操作正在保存');
      // Capture every input before confirmation; no later selection or control value can redirect this action.
      const token = Object.freeze(capture(scope())), selected = Object.freeze([...new Set([...(ids || state.selected)].map(String))]);
      const fields = Object.freeze(clone(patch || {})), before = clone(rules(token.id).filter(r => selected.includes(String(r.id))));
      if (!before.length) throw new Error('请先选择质量规则');
      const preview = bulkPreview(kind,token,before,fields);
      state.busy = true;
      try {
        if (!await ctx.ask(preview,kind === 'delete' ? '删除质量规则预览' : '质量规则批量操作预览',kind === 'delete' ? '确认删除' : '确认应用')) return false;
        guard(token);
        if (kind === 'delete') {
          if (!await ctx.confirmBackup('删除质量规则')) return false;
          guard(token);
        }
        await atomic(token,async d => {
          const current = owned(d,'quality_rules',token.id), chosen = current.filter(r => selected.includes(String(r.id)));
          if (chosen.length !== before.length) throw new Error('规则选择已变更，请重选');
          const target = global.JEBookOps.store(d,token.id);
          if (kind === 'delete') { for (const original of chosen) await target.del('quality_rules',original.id); }
          else for (const original of chosen) {
            let next = clone(original);
            if (kind === 'copy') { next = Q().materializeRule(next); delete next.id; next.code = uniqueCode(original.code + '_COPY',owned(d,'quality_rules',token.id)); next.name += '（副本）'; next.version = 1; }
            else if (kind === 'enable' || kind === 'disable') next.enabled = kind === 'enable';
            else if (kind === 'severity') next.severity = fields.severity;
            else if (kind === 'policy') next.block_generation = fields.block_generation;
            if (kind !== 'copy') next.version = (Number(next.version) || 1) + 1;
            const errors = Q().validateRule(next,owned(d,'quality_rules',token.id));
            if (errors.length) throw new Error(errors.join('；'));
            await target.put('quality_rules',next);
          }
        });
        if (kind === 'delete') selected.forEach(id => state.selected.delete(id));
        ctx.toast('质量规则已更新，旧检查结果已标为过期'); return true;
      } finally {
        state.busy = false;
        if (same(scope(),token.id) && text(active()) === text(token.active)) refresh();
      }
    }
    async function batch(kind, ids, patch) { return runBulk(kind,ids,patch); }
    async function saveDraft() {
      requireEditor();
      const e = state.editor;
      if (!e || state.busy) return false;
      e.errors.replaceChildren(); const next = Q().materializeRule(e.draft);
      next.code = text(next.code).trim(); next.name = text(next.name).trim(); next.version = e.original ? (Number(e.original.version) || 1) + 1 : 1;
      const errors = Q().validateRule(next,rules(e.token.id));
      if (errors.length) { e.errors.append(h('p',{ role: 'alert' },errors.join('；'))); return false; }
      state.busy = true; e.save.disabled = true;
      try {
        await atomic(e.token,async d => {
          const current = owned(d,'quality_rules',e.token.id);
          const problems = Q().validateRule(next,current); if (problems.length) throw new Error(problems.join('；'));
          next.book_id = e.token.id; await global.JEBookOps.store(d,e.token.id).put('quality_rules',next);
        });
        releaseEditor(); ctx.toast('质量规则已保存，请重新运行检查'); return true;
      } catch (ex) { e.errors.append(h('p',{ role: 'alert' },ex.message)); return false; }
      finally { state.busy = false; e.save.disabled = false; refresh(); }
    }
    async function openEditor(value) {
      requireEditor();
      if (state.busy) throw new Error('质量操作正在保存');
      const token = capture(scope()), originalId = typeof value === 'object' && value ? value.id : value;
      const original = originalId == null ? null : clone(rules(token.id).find(r => same(r.id,originalId)));
      if (value != null && !original) throw new Error('质量规则已不存在或不属于当前主体');
      if (state.editor && !await closeEditor(false)) return null;
      guard(token);
      const draft = original ? Q().materializeRule(original) : { code: uniqueCode('QUALITY_RULE',rules(token.id)), name: '新质量规则', target: 'flow', check_kind: 'expression', expression_version: 'preset-v1', match_expr: '', severity: 'warning', block_generation: false, enabled: true, message: '', version: 1, system: false, book_id: token.id };
      const dialog = h('dialog',{ class: 'quality-editor', 'aria-label': '编辑质量规则' }), errors = h('div',{ class: 'quality-editor-errors', 'aria-live': 'polite' });
      const e = { token, draft, original: clone(original), dialog, errors, baseline: JSON.stringify(draft), attachment: null };
      state.editor = e;
      const field = (label, control) => h('label',{ class: 'quality-field' },h('span',null,label),control);
      const code = input('质量规则代码',draft.code,{ oninput: ev => { draft.code = ev.target.value; } });
      const name = input('质量规则名称',draft.name,{ oninput: ev => { draft.name = ev.target.value; } });
      const target = select('质量检查对象',draft.target,targets,{ onchange: ev => { draft.target = ev.target.value; attach(); presets(); help(); } });
      const level = select('质量严重级别',draft.severity === 'warn' ? 'warning' : draft.severity,levels,{ onchange: ev => { draft.severity = ev.target.value; } });
      const policy = select('质量生成策略',draft.block_generation ? 'block' : 'report',[['report','记录问题，允许生成'],['block','记录问题并阻止相关流水生成']],{ onchange: ev => { draft.block_generation = ev.target.value === 'block'; } });
      const enabled = h('input',{ type: 'checkbox', checked: draft.enabled !== false, 'aria-label': '质量规则启用', onchange: ev => { draft.enabled = ev.target.checked; } });
      const expression = h('textarea',{ rows: 5, 'aria-label': '质量触发条件', oninput: ev => { draft.match_expr = ev.target.value; } }); expression.value = draft.match_expr || '';
      const message = h('textarea',{ rows: 2, 'aria-label': '质量提示内容', oninput: ev => { draft.message = ev.target.value; } }); message.value = draft.message || '';
      const presetHost = h('div',{ class: 'quality-presets' }), helpHost = h('div',{ class: 'quality-condition-help', 'aria-label': '质量条件字段说明' });
      function help() {
        helpHost.replaceChildren(); const C = global.JERuleCatalog, info = Q().conditionInfo(draft);
        helpHost.append(h('p',null,'检查口径：'+info.name+'（'+info.check_kind+'）；表达式版本：'+draft.expression_version),h('p',null,info.description),
          h('p',null,'修改代码会保留检查口径。条件为真时报告问题；缺资料仍保留未执行及来源证据。旧空条件只在显示或执行时解析，保存、复制或导出时才固化。内置口径清空条件后保存会采用该口径默认条件；关闭“启用”可停用业务检查。'));
        if (!C || !C.fields) return;
        const sources = { effective_fx:'金额模型 effectiveFx：行内非零 FX、唯一月度 FX、USD默认1；有效性另由 effective_fx_valid 判断。',
          fx_source:'金额模型 fxSource：row行内、monthly月度、usd默认；不回写原行fx。', date:'原行 date 转 Excel 日期序列数；原始日期真实性由 date_valid 判断。',
          date_iso:'原始日期文本。', amount:'原行 amount；必填有效性由 amount_valid 判断。', amount_rounded:'共享金额模型，沿用导入基线及手工覆盖。',
          amount_usd:'共享金额模型，沿用导入基线、有效FX及手工覆盖。', include_in_je:'仅原行 include 严格为true时为真。',
          executed:'共享复算是否有足够资料执行。为否时差额为空；不是一次余额差异判断。', pass:'共享核对结果；未执行时为空。' };
        const list = C.fields(Q().expressionTarget(draft.target));
        helpHost.append(h('details',null,h('summary',null,'字段、中文含义与计算来源（'+list.length+'项）'),
          table(['字段','中文含义','计算来源 / 缺资料含义'],list.map(f=>h('tr',null,h('td',null,'{{'+f.key+'}}'),h('td',null,f.label),h('td',null,f.description||sources[f.key]||(f.derived?'共享引擎按当前对象派生；无适用资料时为空。':'当前对象的 '+f.key+' 字段；无适用值时为空。')))))));
      }
      function attach() {
        if (e.attachment) { if (typeof e.attachment === 'function') e.attachment(); else if (e.attachment.dispose) e.attachment.dispose(); else if (e.attachment.destroy) e.attachment.destroy(); }
        e.attachment = global.JERuleInput && global.JERuleInput.attach ? global.JERuleInput.attach(expression,{ target: Q().expressionTarget(draft.target), legacy: draft.expression_version !== 'preset-v1', toolbar: true }) : null;
      }
      function presets() {
        const C = global.JERuleCatalog; presetHost.replaceChildren();
        if (!C || !C.presets) { presetHost.append(h('span',{ class: 'muted' },'预设逻辑组件尚未载入')); return; }
        const choices = C.presets(Q().expressionTarget(draft.target)) || [];
        const list = select('质量预设逻辑','',[['','选择预设逻辑'],...choices.map(p => [p.id,p.label])]);
        presetHost.append(list,button('应用预设逻辑',() => {
          const p = choices.find(x => x.id === list.value); if (!p) return;
          expression.value = p.template; draft.match_expr = p.template;
          expression.dispatchEvent(new expression.ownerDocument.defaultView.Event('input',{ bubbles: true })); expression.focus();
        }));
      }
      e.save = button('保存质量规则',saveDraft,{ class: 'primary' });
      dialog.append(h('h3',null,original ? '编辑质量规则' : '新增质量规则'),
        h('div',{ class: 'quality-form-grid' },field('代码',code),field('名称',name),field('检查对象',target),field('严重级别',level),field('生成策略',policy),field('启用',enabled)),
        field('触发条件（为真时报告问题；默认条件可直接修改）',expression),presetHost,
        h('p',{ class: 'muted small' },'输入 {{ 可联想当前对象字段；预设条件仍可修改。逻辑字段直接使用 {{字段}} 或 NOT({{字段}})。系统 JE 结构、平衡和来源引用检查始终启用。'),helpHost,
        field('提示内容（留空时显示规则名称）',message),errors,row(button('取消',() => closeEditor(false)),e.save));
      dialog.addEventListener('cancel',ev => { ev.preventDefault(); void closeEditor(false); });
      const doc = view && view.ownerDocument || global.document; doc.body.append(dialog); dialog.showModal(); attach(); presets(); help(); code.focus();
      return e;
    }
    function issueRows() {
      const d = dump(), id = scope(), selectedBooks = id ? [id] : (d.stores.books || []).map(b => b.id);
      const records = [];
      selectedBooks.forEach(bookId => {
        const latest = Q().latest(d,bookId);
        const source = state.filters.status === 'current' ? latest.issues : owned(d,'quality_issues',bookId).map(i => {
          const r = owned(d,'quality_runs',bookId).find(r => same(r.id,i.run_id));
          const stale = !r || r.status === 'stale' || r.fingerprint !== Q().fingerprint(d,bookId);
          return { ...i, stale, status: stale ? 'historical' : i.status };
        });
        source.forEach(i => records.push({ ...i, book_id: bookId, book_name: ((d.stores.books || []).find(b => same(b.id,bookId)) || {}).name || bookId }));
      });
      const f = state.filters;
      return records.filter(i => (!f.period || text(i.period).replace('-','') === f.period.replace('-','')) && (!f.severity || (i.severity === 'warn' ? 'warning' : i.severity) === f.severity) && (!f.code || i.code === f.code) && (!f.query || Q().issueMessage(i).toLowerCase().includes(f.query.toLowerCase())) && (!['open','historical','unexecuted'].includes(f.status) || (f.status === 'unexecuted' ? i.executed === false : i.status === f.status)));
    }
    async function exportIssues() {
      const build = () => {
      const rows = issueRows().map(i => ({ 主体: i.book_name, 期间: i.period, 规则: i.code, 级别: i.severity, 状态: i.stale ? '过期/历史' : i.executed === false ? '未执行' : i.status,
        提示: Q().issueMessage(i), 执行条件: i.snapshot?.effective_rule?.match_expr || null,
        flow_id: i.flow_id, voucher_id: i.voucher_id, run_id: i.run_id, quality_rule_id: i.quality_rule_id, source_refs: i.source_refs, snapshot: i.snapshot }));
        return new Blob([JSON.stringify(rows,null,2)],{ type: 'application/json;charset=utf-8' });
      };
      return ctx.fileDownload ? ctx.fileDownload('导出质量检查问题','质量检查问题.json',build) : ctx.download('质量检查问题.json',build());
    }
    function filterBar() {
      const f = state.filters;
      const on = key => ev => { f[key] = ev.target.value; state.page = 1; refresh(); };
      const bookSelect = select('质量主体筛选',active() || f.book,[['','全部主体'],...(dump().stores.books || []).map(b => [b.id,b.name])],{ disabled: !!active() || state.busy, onchange: on('book') });
      const period = input('质量期间筛选',f.period,{ type: 'month', onchange: on('period') });
      const level = select('质量严重性筛选',f.severity,[['','全部级别'],...levels],{ onchange: on('severity') });
      const codes = [...new Set((dump().stores.quality_issues || []).filter(i => !scope() || same(i.book_id,scope())).map(i => i.code))];
      const code = select('质量规则筛选',f.code,[['','全部规则'],...codes.map(c => [c,c])],{ onchange: on('code') });
      const status = select('质量状态筛选',f.status,[['current','最近一次结果'],['all','全部运行历史'],['open','活动问题'],['historical','历史或过期'],['unexecuted','未执行']],{ onchange: on('status') });
      const keyword = input('质量问题搜索',f.query,{ placeholder: '问题关键词' });
      const search = () => { f.query = keyword.value; state.page = 1; refresh(); }; keyword.addEventListener('keydown',ev => { if (ev.key === 'Enter') { ev.preventDefault(); search(); } });
      return row(bookSelect,period,level,code,status,keyword,button('搜索问题',search));
    }
    function pagination(total) {
      const pages = Math.max(1,Math.ceil(total/state.pageSize)); state.page = Math.min(state.page,pages);
      return row(h('span',{ class: 'muted' },'共 ' + total + ' 条，第 ' + state.page + ' / ' + pages + ' 页'),
        button('上一页',() => { state.page--; refresh(); },{ disabled: state.page <= 1 }),button('下一页',() => { state.page++; refresh(); },{ disabled: state.page >= pages }),
        select('质量每页条数',state.pageSize,[['20','每页20条'],['50','每页50条'],['100','每页100条']],{ onchange: ev => { state.pageSize = Number(ev.target.value); state.page = 1; refresh(); } }));
    }
    function sourceLabel(i) { return (i.source_refs || []).map(r => [r.file_name,r.sheet_name,r.source_row == null ? '' : 'Excel行'+r.source_row,r.source_cells ? Object.values(r.source_cells).join(' ') : '',r.sha256 ? 'SHA '+r.sha256 : ''].filter(Boolean).join(' / ')).join('\n'); }
    async function locateIssue(i,voucher) {
      const id = i.book_id, d = dump();
      const ids = (i.flow_ids || (i.flow_id == null ? [] : [i.flow_id])).filter(fid => owned(d,'flows',id).some(f => same(f.id,fid)));
      if (voucher && i.voucher_id != null && owned(d,'vouchers',id).some(v => same(v.id,i.voucher_id))) return ctx.locateVoucher(id,i.voucher_id);
      if (!voucher && ids.length) return ctx.locateFlows(id,ids);
      ctx.toast('该问题对应历史对象已清理，请查看保留的对象快照与来源定位');
    }
    function conditionFields(rule, values) {
      if (!rule?.match_expr || !values) return [];
      try {
        const tokens = global.JEFormula.tokenize(rule.match_expr), seen = new Set();
        const fields = new Map(global.JERuleCatalog.fields(Q().expressionTarget(rule.target))
          .flatMap(f => [f.key, ...(f.aliases || [])].map(alias => [alias.toLowerCase(), f])));
        return tokens.flatMap((token, n) => {
          if (token.t !== 'field' && (token.t !== 'id' || tokens[n + 1]?.v === '(')) return [];
          const key = token.v.toLowerCase(), field = fields.get(key);
          if (!field || seen.has(field.key) || !Object.prototype.hasOwnProperty.call(values, key)) return [];
          seen.add(field.key);
          const value = values[key];
          return [[field, value == null || value === '' ? '—' : String(value)]];
        });
      } catch (_) { return []; } // The raw snapshot remains available for older expressions.
    }
    function showSnapshot(i) {
      const applied = i.snapshot?.effective_rule, values = i.snapshot?.quality_values;
      const fields = conditionFields(applied, values), ruleCode = i.snapshot?.generation_error?.rule_code || values?.rule_code;
      const dialog = h('dialog',{ class: 'quality-editor', 'aria-label': '质量问题快照' },h('h3',null,'问题与历史来源快照'),
        h('p',null,h('strong',null,i.code),applied?.name ? ' · ' + applied.name : null),
        h('p',{ class: 'quality-message' },Q().issueMessage(i)),
        applied?.match_expr ? h('section',{ class: 'quality-condition-help' },h('strong',null,'当时执行的触发条件'),
          h('pre',{ class: 'quality-snapshot' },applied.match_expr),
          fields.length ? table(['条件字段','当时的值'],fields.map(([field,value]) => h('tr',null,
            h('td',null,field.label+' · '+field.key),h('td',null,value)))) : null,
          ruleCode ? h('p',null,'凭证规则：'+ruleCode) : null) : null,
        sourceLabel(i) ? h('p',{ class: 'quality-source' },'来源：' + sourceLabel(i)) : null,
        h('details',null,h('summary',null,'完整检查与来源快照'),h('pre',{ class: 'quality-snapshot' },JSON.stringify(i,null,2))));
      dialog.append(button('关闭快照',() => { dialog.close(); dialog.remove(); })); view.ownerDocument.body.append(dialog); dialog.showModal();
      dialog.addEventListener('cancel',ev => { ev.preventDefault(); dialog.close(); dialog.remove(); });
    }
    function renderResults(host) {
      host.append(filterBar(),row(button('运行质量检查',runChecks,{ class: 'primary', disabled: !scope() || state.busy || !!state.editor }),button('导出筛选问题',exportIssues)));
      const ids = scope() ? [scope()] : (dump().stores.books || []).map(b=>b.id);
      ids.forEach(id => {
        const result = Q().latest(dump(),id), book = (dump().stores.books || []).find(b=>same(b.id,id));
        const s = result.summary || {}, label = !result.run ? '尚未运行' : result.stale ? '结果已过期，请重新运行' : result.run.status === 'failed' ? '检查失败' : s.pass === true ? '已执行检查通过' : s.pass === null ? '存在未执行检查' : '检查发现问题';
        host.append(h('div',{ class: 'quality-summary ' + (result.stale || !result.run ? 'quality-neutral' : result.run.status === 'failed' || s.pass === false ? 'quality-alert' : s.pass === true ? 'quality-pass' : 'quality-neutral') },h('b',null,(book && book.name || id)+' · '+label),h('span',null,'错误 '+(s.error||0)+' / 警告 '+(s.warning||0)+' / 提示 '+(s.info||0)+' / 未执行 '+(s.unexecuted||0)),h('small',null,result.run ? '运行ID '+result.run.id+' · '+result.run.created_at : '先导入资料并运行检查。')));
        if (result.run && result.run.error) host.append(h('p',{ role: 'alert' },result.run.error));
        if (scope() && result.checks.length) host.append(h('details',{ class: 'quality-checks' },h('summary',null,'检查执行状态（含不可停用系统检查）'),table(['检查','类型','执行状态','结果','已检查 / 未执行'],result.checks.map(c=>h('tr',null,h('td',null,c.name || c.code),h('td',null,c.system?'系统':'业务'),h('td',null,c.enabled===false?'停用':c.executed?'已执行':'未执行'),h('td',null,c.pass===true?'通过':c.pass===false?'有问题':'未完成'),h('td',null,text(c.checked_count||0)+' / '+text(c.unexecuted_count||0)))))));
      });
      const records = issueRows(); host.append(pagination(records.length));
      if (!records.length) { host.append(h('p',{ class: 'quality-empty' },'当前条件下没有问题记录。尚未运行、运行失败或结果过期时，应先运行检查；空列表不代表资料完整。')); return; }
      const page = records.slice((state.page-1)*state.pageSize,state.page*state.pageSize);
      host.append(table(['主体 / 期间','严重性 / 状态','质量规则','提示内容','来源定位','操作'],page.map(i=>h('tr',null,
        h('td',null,i.book_name,' · ',i.period||'未记录期间'),h('td',null,(levels.find(x=>x[0]===(i.severity==='warn'?'warning':i.severity))||[0,i.severity])[1],' · ',i.stale||i.status==='historical'?'历史/过期':i.executed===false?'未执行':'待处理'),h('td',null,i.code),h('td',{ class: 'quality-wrap quality-message' },Q().issueMessage(i)),h('td',{ class: 'quality-source', title: sourceLabel(i) },sourceLabel(i)),
        h('td',null,row(button('定位流水',()=>locateIssue(i,false),{ disabled: !(i.flow_ids||[]).length && i.flow_id==null }),button('定位JE',()=>locateIssue(i,true),{ disabled: i.voucher_id==null }),button('查看快照',()=>showSnapshot(i))))))));
    }
    function renderRules(host) {
      const editable=canEditRules();
      if (!scope()) { host.append(h('p',{ class: 'quality-empty' },'请先在顶部选择主体，或在检查结果中选择一个主体。')); return; }
      const all = rules().map(r=>Q().effectiveRule(r)), validIds = new Set(all.map(r=>String(r.id))); state.selected.forEach(id=>{if(!validIds.has(id))state.selected.delete(id);});
      const filters = state.ruleFilters;
      const filtered = all.filter(r => (!filters.query || [r.code,r.name,r.match_expr,r.message].some(v=>text(v).toLowerCase().includes(filters.query.toLowerCase()))) && (!filters.severity || (r.severity==='warn'?'warning':r.severity)===filters.severity) && (!filters.target || r.target===filters.target) && (!filters.enabled || (r.enabled!==false) === (filters.enabled==='true')));
      const query = input('质量规则库搜索',filters.query,{placeholder:'代码、名称或条件'});
      const applySearch = () => { filters.query=query.value;state.page=1;refresh(); };
      query.addEventListener('keydown',ev=>{if(ev.key==='Enter'){ev.preventDefault();applySearch();}});
      const changeFilter = field => ev => {filters[field]=ev.target.value;state.page=1;refresh();};
      host.append(row(query,button('搜索质量规则',applySearch),select('规则库级别筛选',filters.severity,[['','全部级别'],...levels],{onchange:changeFilter('severity')}),select('规则库对象筛选',filters.target,[['','全部对象'],...targets],{onchange:changeFilter('target')}),select('规则库启用筛选',filters.enabled,[['','全部启用状态'],['true','启用'],['false','停用']],{onchange:changeFilter('enabled')})));
      const ruleCells = r => [h('td',null,r.code,' · ',r.name),h('td',null,(targets.find(x=>x[0]===r.target)||[0,r.target])[1]),
        h('td',null,r.severity),h('td',null,r.enabled===false?'停用':'启用',' · ',r.block_generation?'阻止生成':'仅记录'),
        h('td',{class:'quality-wrap'},r.match_expr||'内置检查',' · ',r.message)];
      const ruleHeaders=['代码 / 名称','对象','严重级别','启用 / 生成策略','触发条件 / 提示内容'];
      if(!editable){
        host.append(pagination(filtered.length));
        host.append(filtered.length?table(ruleHeaders,filtered.slice((state.page-1)*state.pageSize,state.page*state.pageSize).map(r=>h('tr',null,...ruleCells(r))))
          :h('p',{class:'quality-empty'},'当前条件下没有业务规则。'));
        return;
      }
      const b = (dump().stores.books || []).find(b=>same(b.id,scope()));
      if (b && b.quality_initialized !== true) host.append(button('初始化质量规则',async()=>{ const t=capture(scope()); await atomic(t,d=>Q().ensure(d,t.id)); refresh(); }));
      const imports = h('div',{ class: 'quality-imports' }); host.append(imports); if(ctx.renderImports)ctx.renderImports(imports,'quality_rules');
      const selectedRows = () => all.filter(r=>state.selected.has(String(r.id)));
      const level = select('批量质量级别','warning',levels), policy = select('批量质量策略','report',[['report','仅记录'],['block','阻止生成']]);
      const hasSelection = !state.selected.size || state.busy;
      host.append(row(button('新增质量规则',()=>openEditor(null),{class:'primary',disabled:state.busy}),button('导出规则',()=>ctx.exportRules(selectedRows().length?selectedRows():filtered)),button('下载质量模板',()=>ctx.downloadTemplate())),
        row(button('全选筛选结果',()=>{filtered.forEach(r=>state.selected.add(String(r.id)));refresh();}),button('清除质量选择',()=>{state.selected.clear();refresh();}),h('span',null,'跨页已选 '+state.selected.size+' 条'),button('批量启用',()=>batch('enable'),{disabled:hasSelection}),button('批量停用',()=>batch('disable'),{disabled:hasSelection}),button('批量复制',()=>batch('copy'),{disabled:hasSelection}),button('批量删除',()=>batch('delete'),{disabled:hasSelection,class:'danger'})),
        row(level,button('应用严重级别',()=>batch('severity',undefined,{severity:level.value}),{disabled:hasSelection}),policy,button('应用生成策略',()=>batch('policy',undefined,{block_generation:policy.value==='block'}),{disabled:hasSelection})),pagination(filtered.length));
      if (!filtered.length) { host.append(h('p',{class:'quality-empty'},all.length?'当前筛选下没有规则，请调整筛选条件。':'业务质量规则库为空。可新增或导入规则；系统检查仍会执行。')); return; }
      const page=filtered.slice((state.page-1)*state.pageSize,state.page*state.pageSize);
      host.append(table(['选择',...ruleHeaders,'编辑'],page.map(r=>h('tr',null,
        h('td',null,h('input',{type:'checkbox',checked:state.selected.has(String(r.id)),'aria-label':'选择质量规则 '+r.code,onchange:ev=>{if(ev.target.checked)state.selected.add(String(r.id));else state.selected.delete(String(r.id));refresh();}})),
        ...ruleCells(r),h('td',null,button('编辑 '+r.code,()=>openEditor(r),{disabled:state.busy}))))));
    }
    function render(target) {
      view=target; disposed=false;
      const currentScope=text(scope());
      if(scopeSeen!==currentScope){ state.selected.clear();state.page=1;scopeSeen=currentScope; }
      const scopeBar = view.querySelector && view.querySelector('.book-scope-bar');
      view.replaceChildren(); if (scopeBar) view.append(scopeBar);
      const host=h('section',{class:'quality-page'});
      host.append(h('h2',null,'质量检查'),row(button('检查结果',()=>{state.tab='results';state.page=1;refresh();},{class:state.tab==='results'?'tab-active':'tab-button','aria-pressed':String(state.tab==='results')}),button('校验规则库',()=>{state.tab='rules';state.page=1;refresh();},{class:state.tab==='rules'?'tab-active':'tab-button','aria-pressed':String(state.tab==='rules')})));
      if(state.tab==='rules')renderRules(host);else renderResults(host); view.append(host); return api;
    }
    const api={render,canLeave,dispose,openEditor,closeEditor,saveDraft,runBulk,batch,run:runChecks,exportIssues,issueRows,state}; return api;
  }
  global.JEQualityUI={create};
  if(typeof module!=='undefined'&&module.exports)module.exports=global.JEQualityUI;
})(typeof window!=='undefined'?window:globalThis);


/* Natural accounting periods over canonical YYYY-MM-DD civil dates. */
(function (g) {
  'use strict';
  const KIND_LABELS = Object.freeze({ week:'周度', month:'月度', quarter:'季度', half_year:'半年度' });
  const isKind = kind => typeof kind === 'string' && Object.prototype.hasOwnProperty.call(KIND_LABELS, kind);
  const kindFor = book => isKind(book?.period_kind) ? book.period_kind : 'quarter';

  // Use UTC for civil-day arithmetic; the user's local time zone never shifts a stored date.
  function utc(year, month, day) {
    const date = new Date(0);
    date.setUTCFullYear(year, month, day);
    return date;
  }
  function iso(date) {
    const year = date.getUTCFullYear();
    return year >= 1 && year <= 9999 ? date.toISOString().slice(0, 10) : null;
  }
  function parse(day) {
    if (typeof day !== 'string' || day.length !== 10 || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
    const date = utc(+day.slice(0, 4), +day.slice(5, 7) - 1, +day.slice(8, 10));
    return iso(date) === day ? date : null;
  }
  // Invalid kinds/dates, or periods outside the supported ISO year range, return null.
  function periodFor(kind, isoDay) {
    const day = isKind(kind) && parse(isoDay);
    if (!day) return null;
    const y = day.getUTCFullYear(), m = day.getUTCMonth(), d = day.getUTCDate();
    let start, end;
    if (kind === 'week') {
      const monday = d - (day.getUTCDay() + 6) % 7;
      start = iso(utc(y, m, monday));
      end = iso(utc(y, m, monday + 6));
    } else {
      const months = { month:1, quarter:3, half_year:6 }[kind];
      const first = m - m % months;
      start = iso(utc(y, first, 1));
      end = iso(utc(y, first + months, 0));
    }
    return start && end ? { kind, start, end } : null;
  }
  function validWindow(scope, kind = scope?.kind) {
    if (!scope || (scope.kind != null && scope.kind !== kind)) return false;
    const period = periodFor(kind, scope.start);
    return !!period && period.start === scope.start && period.end === scope.end;
  }
  function label(scope) {
    return parse(scope?.start) && parse(scope.end) && scope.start <= scope.end ? scope.start + ' 至 ' + scope.end : '';
  }
  const shanghai = new Intl.DateTimeFormat('en-CA', { timeZone:'Asia/Shanghai', year:'numeric', month:'2-digit', day:'2-digit' });
  function today() {
    const parts = Object.fromEntries(shanghai.formatToParts(Date.now()).map(p => [p.type, p.value]));
    return parts.year.padStart(4, '0') + '-' + parts.month + '-' + parts.day;
  }

  function operatingScope(book) {
    const start=book?.operating_start, through=book?.review_through, reference=book?.history_reference;
    const period=periodFor(kindFor(book),start);
    return period?.start===start && parse(through) && through>=start && through<=period.end &&
      parse(reference?.start) && parse(reference?.end) && reference.start<=reference.end && reference.end<start
      ? {period,start,through,reference} : null;
  }
  function defaultScope(book, latest) {
    const setup=operatingScope(book);
    if(setup) return setup;
    const through=parse(latest)?latest:today(), period=periodFor(kindFor(book),through);
    return {period,start:period.start,through,reference:null};
  }
  function isReference(d,bid,date) {
    if(!parse(date))return false;
    const book=d?.stores?.books?.find(b=>String(b.id)===String(bid));
    const setup=operatingScope(book);
    if(setup)return date<setup.start;
    const archive=g.JECashPreprocess?.archivePeriod(d,bid);
    return !!archive&&date>=archive.start&&date<=archive.end;
  }
  const api = { KIND_LABELS, kindFor, periodFor, validWindow, label, today, operatingScope, defaultScope, isReference };
  g.JEPeriods = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);


/* 主体管理、四类独立导入、按用途清理历史与导出范围选择。 */
(function (global) {
  'use strict';
  const clone = value => JSON.parse(JSON.stringify(value));
  const text = value => value == null ? '' : String(value).trim();
  const same = (a, b) => a != null && b != null && String(a) === String(b);
  function create(ctx) {
    const { h, row, table } = ctx, B = global.JEBooks, O = global.JEBookOps, T = global.JESettings, A = global.JEAccountMapping;
    const P = global.JEPeriods || (typeof module !== 'undefined' && module.exports ? require('./accounting_period.js') : null);
    const admin = () => !ctx.isAdmin || ctx.isAdmin();
    const locked = id => !!ctx.isLocked?.(id);
    const cutoffFor = id => ctx.cutoffFor?.(id) || '';
    const importOptions = {cutoffFor};
    const assertOpen = id => { if (locked(id)) throw new Error('整账套清理会改动已锁历史；请仅清理开放期间，或由 Admin 解锁'); };
    const requireAdmin = () => { if (!admin()) throw new Error('此操作仅限 Admin'); };
    let pending = [], cleaning = false;
    const purposes = ['flows', 'settings', 'generation_rules', 'quality_rules'];
    const entries = {
      flows: { route: 'import', entry: '业务流水导入', input: 'import-files', download: 'downloadFlowTemplate', template: '下载流水模板', hint: '支持一次选择多个文件、一个文件包含多个主体。期初与期末余额用于核对，来源账号选填。' },
      settings: { route: 'master', entry: '科目映射与设置管理', input: 'settings-files', download: 'downloadSettingsTemplate', template: '下载设置模板', hint: '仅应用Acct Mapping、投资参考和月度汇率（兼容旧科目表、银行账户）。Acct Mapping按Entity分主体；其他表可填写“账套主体”。' },
      generation_rules: { route: 'rules', entry: '凭证生成规则管理', input: 'generation-rules-files', download: 'downloadGenerationRulesTemplate', template: '下载凭证生成规则模板', hint: '仅应用“规则”和“规则行”。可填写“账套主体”，旧表缺少归属时在预览中指定。' },
      quality_rules: { route: 'quality', entry: '质量校验', input: 'quality-rules-files', download: 'downloadQualityRulesTemplate', template: '下载质量规则模板', hint: '仅应用“质量规则”。检查对象、触发条件和严重级别在本入口校验，缺少“账套主体”时在预览中指定。' },
    };
    const checkPurpose = purpose => { T.allowedSheets(purpose); if (['generation_rules', 'quality_rules'].includes(purpose)) requireAdmin(); return purpose; };
    const purposeLabel = purpose => T.PURPOSE_LABELS[purpose];
    const storesFor = purpose => ({ flows: ['flows', 'checkpoints'], settings: ['coa', 'bank_accounts', 'fx', 'investments'], generation_rules: ['rules'], quality_rules: ['quality_rules'] }[purpose]);
    const dump = () => ctx.getDump();
    const books = () => dump().stores.books || [];
    const active = () => ctx.activeBookId();
    const activeName = () => (books().find(b => same(b.id, active())) || {}).name || '';
    const action = (label, onclick, attrs) => h('button', { ...attrs, onclick }, label);
    const close = dialog => { dialog.close(); dialog.remove(); };
    const direct = (_, work) => work();
    const run = (title, total, work) => ctx.runTask ? ctx.runTask(title, total, work) : work({ step: direct, phase: direct, summary() {}, fail() {} });
    const errors = items => items.map(i => ctx.diagnosticText ? ctx.diagnosticText(i) : i.msg || i.message || String(i));
    function bookSelect(label, selected, empty) {
      const select = h('select', { 'aria-label': label }, h('option', { value: '' }, empty || '请选择主体'), books().map(b => h('option', { value: b.id }, b.name)));
      select.value = selected || ''; return select;
    }
    function stats(book) {
      const s = O.projection(dump(), book.id), data = O.master(s), cash = A.normalizeBankMappings(data);
      const validation = global.JEValidate.buildValidation(s, data);
      return { s, cash, validation, pending: s.flows.filter(f => !f.historical_cash&&!P.isReference(dump(),book.id,f.date)&&!['vouchered','excluded','tiny'].includes(f.status)).length };
    }
    function qualitySummary(book) {
      if (!global.JEQuality) return h('span', { class: 'muted' }, '尚未检查');
      const latest = global.JEQuality.latest(dump(), book.id), summary = latest.summary || {};
      const passed = !!latest.run && latest.run.status === 'completed' && !latest.stale && summary.pass === true && summary.executed > 0 && !summary.unexecuted;
      const status = !latest.run ? '尚未检查' : latest.stale ? '结果已过期，需重查' : latest.run.status === 'failed' || summary.status === 'failed' ? '检查执行失败' : passed ? '检查通过' : summary.pass === false ? '有待处理事项' : '存在未执行检查或待补资料';
      return h('div', { class: 'small', 'data-quality-status': latest.stale ? 'stale' : !latest.run ? 'unexecuted' : passed ? 'passed' : 'pending' }, h('div', null, status), latest.run ? h('div', { class: 'muted' }, '错误' + (summary.error || 0) + ' / 警告' + (summary.warning || 0) + ' / 已执行' + (summary.executed || 0) + ' / 未执行' + (summary.unexecuted || 0)) : null, admin() ? action('查看质量校验', async () => { if (await ctx.switchBook(book.id) === false) return; await ctx.go('quality'); }, { class: 'small' }) : null);
    }
    function overview(view, route) {
      view.append(h('h2', null, '全部主体 · ' + ({ flows: '流水处理', vouchers: 'Journal Entries', validate: '会计核对', master: '科目映射', rules: '凭证生成规则', quality: '质量校验', reports: '报表' }[route] || '账套概览')));
      if (!books().length) { view.append(h('div', { class: 'card' }, '尚无主体账套，可先新建，或从设置及流水文件的Entity创建。', row(action('导入业务流水', () => ctx.go('import'), { class: 'primary' }), action('新建主体账套', createBook), action('科目设置管理', () => ctx.go('master')), admin() ? action('凭证生成规则管理', () => ctx.go('rules')) : null, admin() ? action('质量校验', () => ctx.go('quality')) : null))); return; }
      view.append(table(['主体账套', '科目数', 'Cash映射', '映射冲突', '流水数', 'JE数', '待处理', '核对事项', '质量校验', '操作'], books().map(b => {
        const result = stats(b), s = result.s;
        return h('tr', null, h('td', { class: 'wrapok' }, b.name), h('td', null, Object.values(s.coa).flat().length), h('td', null, result.cash.rows.length), h('td', null, result.cash.conflicts.length), h('td', null, s.flows.length), h('td', null, s.vouchers.length), h('td', null, result.pending), h('td', null, result.validation.unbalanced.length + (result.validation.mappingIssues || []).length + global.JEEngine.reconcile(s.flows, s.checkpoints).breaks.length), h('td', null, qualitySummary(b)), h('td', null, action('进入主体', async () => { if (await ctx.switchBook(b.id) === false) return; await ctx.go(route); }, { class: 'small' })));
      })));
    }
    function periodSelect(label, selected) {
      const select = h('select', { 'aria-label': label }, Object.entries(P.KIND_LABELS).map(([kind, name]) => h('option', { value: kind }, name)));
      select.value = selected;
      return select;
    }
    function selectedKind(select) {
      if (!Object.prototype.hasOwnProperty.call(P.KIND_LABELS, select.value)) throw new Error('请选择有效的会计周期');
      return select.value;
    }
    function createBook() {
      const name = h('input', { 'aria-label': '新主体名称', placeholder: '填写与导入文件Entity一致的主体名称' });
      const copyFrom = bookSelect('复制设置来源', '', '使用默认规则，科目与汇率留空');
      const period = periodSelect('新账套会计周期', P.kindFor());
      const dialog = h('dialog', { class: 'confirm-dialog' }, h('h3', null, '新建主体账套'), h('div', { class: 'field' }, h('label', null, '主体名称'), name), h('div', { class: 'field' }, h('label', null, '会计周期'), period), h('div', { class: 'field' }, h('label', null, '初始设置'), copyFrom), h('p', { class: 'small muted' }, admin() ? '复制包含科目、现金映射、凭证生成规则、质量规则、汇率和投资参考。规则公式中的固定主体名称仍需自行核对。' : '可复制科目、现金映射、汇率和投资参考；新账套使用系统默认规则，自定义规则请由 Admin 设置。'));
      dialog.append(row(action('取消', () => close(dialog)), action('创建账套', async () => {
        const value = text(name.value);
        if (!value) throw new Error('请填写主体名称');
        if (books().some(b => b.name === value)) throw new Error('该主体已存在，请直接切换');
        const kind = selectedKind(period);
        let created;
        await ctx.mutate(candidate => {
          if (candidate.stores.books.some(b => b.name === value)) throw new Error('该主体已存在，请直接切换');
          created = B.ensure(candidate, value, clone(global.JEDefaultRules.DEFAULT_RULES));
          created.period_kind = kind;
          if (global.JEQuality) global.JEQuality.ensure(candidate, created.id);
          if (copyFrom.value) for (const storeName of (admin() ? ['coa', 'bank_accounts', 'rules', 'quality_rules', 'fx', 'investments'] : ['coa', 'bank_accounts', 'fx', 'investments'])) {
            const sourceBook = candidate.stores.books.find(b => same(b.id, copyFrom.value));
            if (storeName === 'quality_rules' && !(sourceBook || {}).quality_initialized && !O.rows(candidate, storeName, copyFrom.value).length) continue;
            candidate.stores[storeName] = candidate.stores[storeName].filter(r => !same(r.book_id, created.id));
            for (const original of O.rows(candidate, storeName, copyFrom.value).slice()) {
              const record = { ...clone(original), book_id: created.id, origin_id: original.id, inherited_from: copyFrom.value };
              delete record.id; delete record.import_batch_id;
              if (record.source_refs) record.source_refs = record.source_refs.map(ref => ({ ...ref, book_id: created.id }));
              if (storeName === 'coa' || storeName === 'bank_accounts') record.entity = value;
              B.put(candidate, storeName, record);
            }
          }
        });
        close(dialog); await ctx.switchBook(created.id); ctx.toast('主体账套已创建');
      }, { class: 'primary' })));
      document.body.append(dialog); dialog.showModal(); name.focus();
    }
    function periodCell(book) {
      const original = P.kindFor(book);
      if (!admin()||P.operatingScope(book)) return P.KIND_LABELS[original];
      const select = periodSelect(book.name + ' 会计周期', original);
      return row(select, action('保存周期', async () => {
        requireAdmin();
        const kind = selectedKind(select);
        if (book.period_kind === kind) return;
        await ctx.mutate(candidate => {
          requireAdmin();
          const current = candidate.stores.books.find(b => same(b.id, book.id));
          if (!current || P.kindFor(current) !== original) throw new Error('会计周期已变更，请刷新账套后再保存');
          current.period_kind = kind;
        });
        ctx.toast('会计周期已保存'); ctx.render();
      }, { class: 'small', 'aria-label': '保存 ' + book.name + ' 会计周期' }));
    }
    function renderBooks(view) {
      view.append(h('h2', null, '主体账套管理'), h('p', { class: 'muted' }, admin() ? '按主体管理科目、现金映射、凭证生成规则、质量规则、汇率、流水与Journal Entries。四类导入分别在对应管理入口预览和确认。' : '按主体维护科目、现金映射、汇率、流水和凭证。规则及质量检查管理由 Admin 负责。'), row(action('导入业务流水', () => ctx.go('import'), { class: 'primary' }), action('新建主体账套', createBook), action('科目设置管理', () => ctx.go('master')), admin() ? action('凭证生成规则管理', () => ctx.go('rules')) : null, admin() ? action('质量校验', () => ctx.go('quality')) : null));
      const bases=new Map((dump().stores.meta||[]).filter(m=>m.key==='historical_opening_tb').map(m=>[m.book_id,m.value]));
      function closingState(book) {
        const seal=cutoffFor(book.id), basis=bases.get(book.id);
        if(seal)return h('span',{class:'badge ok'},'已锁至 '+seal);
        if(basis?.archive_mode==='source_final')return h('div',null,
          h('span',{class:'badge ok'},basis.reference_date+' 定稿已落档'),h('div',{class:'small muted'},'凭证及 TB 已保护 · 未正式锁账'));
        return h('span',{class:'badge warn'},P.operatingScope(book)?'历史参考 · 独立定稿及期初待补':'未锁账');
      }
      if (books().length) view.append(table(['主体账套', '会计周期', '关账状态', '科目数', 'Cash映射', '流水数', 'JE数', '待处理', '管理'], books().map(book => {
        const r = stats(book), s = r.s;
        return h('tr', null, h('td', { class: 'wrapok' }, book.name, same(book.id, active()) ? h('span', { class: 'badge ok' }, '当前') : null), h('td', null, periodCell(book)), h('td',null,closingState(book)), ...[Object.values(s.coa).flat().length, r.cash.rows.length, s.flows.length, s.vouchers.length, r.pending].map(n => h('td', null, n)), h('td', null, row(action('打开账套', () => ctx.switchBook(book.id), { class: 'small' }), action('科目管理', async () => { if (await ctx.switchBook(book.id) === false) return; await ctx.go('master'); }, { class: 'small' }), admin()&&!P.operatingScope(book) ? action('清理账套', () => clearBook(book), { class: 'small danger' }) : null)));
      })));
      else view.append(h('div', { class: 'card' }, '尚无主体账套。新建后可配置科目，也可直接按导入文件中的主体创建。'));
      const unassigned = O.scoped.flatMap(key => (dump().stores[key] || []).filter(r => !r.book_id).map(r => ({ store: key, row: r })));
      if (unassigned.length) view.append(h('section', { class: 'warnbox' }, h('b', null, '历史资料待归属：' + unassigned.length + '条'), h('p', null, '这些旧记录无法可靠判断所属主体，已完整保留。请先下载备份并核对来源，未归属记录不参加主体生成。'), action('查看待归属记录', () => ctx.showWarnings(unassigned.map(x => ({ message: x.store + ' / ID ' + x.row.id + ' / ' + (x.row.entity || x.row.name || x.row.code || '未记录主体') })), '待归属资料'))));
      const unknownHistory = (dump().stores.batch_books || []).filter(part => !historyPurposes(part, dump()).length);
      if (unknownHistory.length) view.append(h('section', { class: 'warnbox' }, h('h3', null, '历史用途待核对：' + unknownHistory.length + '项'), h('p', null, '旧历史未保存可确认的导入用途，已保留原件与关联。核实用途前不能按某一用途清理。'), table(['历史文件', '主体', '操作'], unknownHistory.map(part => {
        const batch = dump().stores.batches.find(b => same(b.id, part.batch_id)) || {}, book = books().find(b => same(b.id, part.book_id));
        return h('tr', null, h('td', null, batch.name || '未记录文件名'), h('td', null, book ? book.name : '待归属'), h('td', null, action('原始Excel', () => ctx.openSource({ source_id: part.source_id }), { class: 'small', disabled: !dump().stores.sources.some(s => same(s.id, part.source_id)) })));
      }))));
      if (ctx.migrationReport && ctx.migrationReport()) view.append(h('details', { class: 'card' }, h('summary', null, '旧版账套迁移记录'), h('p', { class: 'small prewrap' }, JSON.stringify(ctx.migrationReport(), null, 2))));
    }
    async function clearBook(book) {
      assertOpen(book.id);
      requireAdmin();
      const r = stats(book);
      if (!await ctx.ask(book.name + '\n将清理该主体的' + r.s.flows.length + '笔银行流水、' + r.s.checkpoints.length + '条余额、' + r.s.vouchers.length + '张银行JE及科目、规则等设置，也清理该主体的投资记录及投资凭证。其他主体及共享原件保留，清理前保存备份。', '清理主体账套')) return;
      if (!await ctx.confirmBackup('清理主体账套')) return;
      await ctx.mutate(candidate => { const result = B.clearBook(candidate, book.id); Object.assign(candidate, result.dump); }, ctx.identityEnabled ? { operation: 'clear_book' } : undefined);
      ctx.toast('该主体已清理，其他主体和共享原件保留'); ctx.render();
    }
    function sheetInventory(detailed, found, flowSheets, parsed) {
      return Object.entries(detailed).map(([name, detail]) => {
        const recognized = Object.keys(found).find(key => found[key] === detail.rows);
        const flow = flowSheets.find(sheet => sheet.name === name);
        const purpose = recognized ? purposes.find(p => T.allowedSheets(p).includes(recognized)) : flow ? 'flows' : null;
        const values = flow ? flow.detail.rows : detail.rows;
        const count = recognized && parsed[recognized] ? parsed[recognized].length : values.slice(1).filter(r => Array.isArray(r) && r.some(v => text(v))).length;
        return { name, canonical: recognized || name, purpose, count };
      });
    }
    function hasApplicableRows(prepared) {
      return prepared.archiveOnly || (prepared.purpose === 'flows' ? prepared.flowSheets.some(s => s.detail.rows.slice(1).some(r => Array.isArray(r) && r.some(v => text(v)))) : Object.values(T.selectCanonical(prepared.canonical, prepared.purpose)).some(values => values.length));
    }
    async function prepare(file, archiveOnly, purpose, step = direct, startingTargetName = activeName(), keepPreview = true) {
      // Capture scope before reading either file bytes or the source hash asynchronously.
      const fixedPurpose = checkPurpose(purpose || 'flows'), onlyArchive = !!archiveOnly;
      const allowed = new Set(T.allowedSheets(fixedPurpose));
      const bytes = new Uint8Array(await step('读取文件字节', () => file.arrayBuffer()));
      const parsedFile = await step('解析工作表、识别表头', () => {
      const detailed = global.JEImport.readWorkbookDetailed(bytes);
      const found = T.detectSheets(Object.fromEntries(Object.entries(detailed).map(([name, d]) => [name, d.rows])));
      const flowSheets = ctx.flowSheets(detailed, found), parsedAll = {}, headerErrors = [];
      for (const [name, values] of Object.entries(found)) {
        const spec = Object.values(T.SHEET_SPECS).find(s => s.name === name), origin = Object.entries(detailed).find(([, d]) => d.rows === values);
        const parsed = T.parseTable(values, spec, { row_numbers: origin[1].row_numbers, sheet_name: origin[0] });
        if (parsed) parsedAll[name] = parsed;
        else if (!onlyArchive && allowed.has(name)) headerErrors.push({ severity: 'error', sheet: origin[0], row: origin[1].row_numbers[0], msg: '必要表头不完整，请核对' + purposeLabel(fixedPurpose) + '模板' });
      }
      const canonical = T.selectCanonical(parsedAll, fixedPurpose), inventory = sheetInventory(detailed, found, flowSheets, parsedAll);
      // Mapping.Entity is the only legacy owner hint; investment.Entity is business output.
      const mappingNames = [...new Set((parsedAll['Acct Mapping'] || []).map(r => text(r.Entity)).filter(Boolean))];
      const targetName = mappingNames.length === 1 ? mappingNames[0] : startingTargetName;
      return { detailed, found, flowSheets, canonical, inventory, headerErrors, targetName };
      });
      const source = await step('计算原件 SHA、准备追溯信息', () => global.JESources.prepare(file.name, bytes, fixedPurpose));
      const prepared = { key: source.id + '-' + Date.now(), fileName: file.name, source, ...parsedFile, modes: Object.create(null) };
      Object.defineProperties(prepared, {
        purpose: { value: fixedPurpose, enumerable: true }, originPurpose: { value: fixedPurpose, enumerable: true }, archiveOnly: { value: onlyArchive, enumerable: true },
      });
      if (!hasApplicableRows(prepared)) prepared.headerErrors.push({ severity: 'error', msg: '没有可应用的' + purposeLabel(fixedPurpose) + '记录。本入口仅接受' + (fixedPurpose === 'flows' ? '业务流水和银行余额' : T.allowedSheets(fixedPurpose).join('、')) + '；其他表请从对应管理入口导入。' });
      if (keepPreview) pending.push(prepared); return prepared;
    }
    function readSelection(selection, archiveOnly, purpose) {
      const files = Array.from(selection || []), owner = activeName();
      if (!files.length) return;
      return run((archiveOnly ? '读取历史原件' : '预览' + purposeLabel(purpose)) + '（' + files.length + ' 个文件）', files.length + 1, async task => {
        let failed = 0;
        for (const [i, file] of files.entries()) {
          const prefix = '文件 ' + (i + 1) + '/' + files.length + '：';
          await task.step(prefix + '准备读取', async () => {
            try { await prepare(file, archiveOnly, purpose, (label, work) => task.phase(prefix + label, work), owner); }
            catch (err) { failed++; ctx.reportError(new Error(file.name + '：' + err.message)); }
          });
        }
        await task.step('显示导入预览', ctx.render);
        if (failed === files.length) task.fail('所有文件读取失败，请检查文件和表头');
        else task.summary('已读取 ' + (files.length - failed) + ' 个文件' + (failed ? '，' + failed + ' 个读取失败' : '') + '；请核对预览');
      });
    }
    async function apply(prepared) {
      if (prepared.inFlight) throw new Error('该导入正在确认或保存，请等待本次操作结束');
      checkPurpose(prepared.purpose);
      const snapshot = { ...prepared, canonical: T.selectCanonical(prepared.canonical, prepared.purpose), modes: Object.assign(Object.create(null), prepared.modes), targetName: prepared.targetName };
      if (!hasApplicableRows(snapshot)) throw new Error('没有可应用的' + purposeLabel(snapshot.purpose) + '记录，请使用文件内容对应的管理入口');
      const base = dump(), expected = { rev: base._rev, local: base._local_rev };
      prepared.inFlight = true;
      try {
        const plan = await run('核对' + purposeLabel(snapshot.purpose) + '导入范围', 1, task => task.step('匹配账套、检查重复项和冲突', () => {
          const plan = O.planImport(snapshot, base, importOptions);
          if (plan.blocked || plan.groups.some(g => g.mode !== 'skip' && (g.blocked || !g.name))) throw new Error('请先修正归属或设置冲突，再确认导入');
          return plan;
        }));
        const selected = plan.groups.filter(g => g.mode !== 'skip');
        if (!selected.length) { pending = pending.filter(p => p !== prepared); ctx.toast(plan.groups.some(g=>g.lockedCount)?'未导入已锁记录':'已跳过重复文件'); return; }
        ctx.render();
        const replace = selected.some(g => g.duplicate && g.mode === 'replace');
        if (!await ctx.ask(snapshot.fileName + '\n用途：' + purposeLabel(snapshot.purpose) + '\n' + selected.map(g => g.name + '：' + (snapshot.archiveOnly ? '仅补存原件' : snapshot.purpose === 'flows' ? g.flows.length + '笔流水、' + g.checkpoints.length + '条余额' : Object.entries(g.canonical || {}).map(([name, values]) => name + ' ' + values.length + '条').join('、')) + (g.mode === 'replace' ? '，替换本主体该用途的上次导入历史' : '')).join('\n') + '\n其他用途工作表不应用，原文件字节将随账套留存。', '确认' + (snapshot.archiveOnly ? '补存原件' : '导入' + purposeLabel(snapshot.purpose)))) return;
        if (replace && !await ctx.confirmBackup('替换选定主体导入')) return;
        const result = await ctx.mutate(candidate => {
          if (candidate._rev !== expected.rev || candidate._local_rev !== expected.local) throw new Error('确认期间账套已有更新，请重新预览后导入');
          return O.applyImport(candidate, snapshot, importOptions);
        }, undefined, { title: snapshot.archiveOnly ? '补存历史原件' : '导入' + purposeLabel(snapshot.purpose), work: '校验并应用选定主体的数据' });
        pending = pending.filter(p => p !== prepared);
        ctx.toast('已处理' + result.books.length + '个主体的' + purposeLabel(snapshot.purpose) + (snapshot.archiveOnly ? '原件' : snapshot.purpose === 'flows' ? '；' + result.imported + '条流水/余额' : '') + '，跳过' + result.skipped + '个重复分项');
        return result;
      } finally { prepared.inFlight = false; ctx.render(); }
    }
    function preview(prepared) {
      const plan = O.planImport(prepared, dump(), importOptions), box = h('section', { class: 'card import-preview', 'data-purpose': prepared.purpose }, h('h3', null, prepared.fileName), h('p', { class: 'small' }, '本次用途：' + purposeLabel(prepared.purpose) + (prepared.archiveOnly ? '（仅补存原件，不应用表内数据）' : '')));
      if (prepared.purpose !== 'flows' || prepared.archiveOnly) {
        const target = bookSelect('无账套主体的' + purposeLabel(prepared.purpose) + '导入到', '', prepared.targetName && !books().some(b => b.name === prepared.targetName) ? '新主体：' + prepared.targetName : '请选择目标主体');
        target.disabled = !!prepared.inFlight;
        const selected = books().find(b => b.name === prepared.targetName); if (selected) target.value = selected.id;
        target.addEventListener('change', () => { prepared.targetName = (books().find(b => same(b.id, target.value)) || {}).name || ''; ctx.render(); });
        box.append(row(h('span', { class: 'small' }, prepared.archiveOnly ? '原件关联主体' : '无“账套主体”列的记录归属'), target));
      }
      const inventory = prepared.inventory || sheetInventory(prepared.detailed, prepared.found, prepared.flowSheets, prepared.canonical);
      if (inventory.length) box.append(table(['工作表', '记录数', '本次处理', '对应入口'], inventory.map(item => h('tr', { 'data-sheet': item.canonical, 'data-purpose': item.purpose || 'unrecognized' }, h('td', { class: 'wrapok' }, item.name), h('td', null, item.count), h('td', null, prepared.archiveOnly ? '仅留存原件' : item.purpose === prepared.purpose ? '应用' : item.purpose ? '忽略（其他用途）' : '忽略（未识别）'), h('td', null, item.purpose ? action(entries[item.purpose].entry, () => ctx.go(entries[item.purpose].route), { class: 'small', 'data-purpose': item.purpose, disabled: !!prepared.inFlight }) : '请核对表名及表头')))));
      if (!prepared.archiveOnly && inventory.some(item => item.purpose && item.purpose !== prepared.purpose)) box.append(h('p', { class: 'small muted' }, '混合文件只应用当前用途的工作表。以上“忽略”表需前往对应入口重新选择本文件，文件原始字节完整保留。'));
      if (plan.groups.length) box.append(table(['主体账套', ...(prepared.purpose === 'flows' ? ['流水数', '余额数'] : ['本次应用记录']), '错误数', '提示数', '本次处理'], plan.groups.map(g => {
        const mode = h('select', { 'aria-label': g.name + '导入方式', onchange: e => { prepared.modes[g.name] = e.target.value; ctx.render(); } }, g.duplicate ? [h('option', { value: 'skip' }, '跳过重复分项'), h('option', { value: 'replace', disabled:!!g.replaceLocked }, g.replaceLocked?'含已锁记录，不能替换':prepared.purpose === 'flows' ? '替换该主体上次导入' : '更新设置并替换有效历史')] : [h('option', { value: 'append' }, g.lockedCount ? '导入开放期间记录' : '导入该主体'), h('option', { value: 'skip' }, '本次不导入')]);
        if (g.locked) mode.replaceChildren(h('option', { value: 'skip' }, '无可导入的开放记录'));
        mode.value = g.mode; mode.disabled = !!prepared.inFlight || !!g.locked;
        const counts = prepared.purpose === 'flows' ? [g.flows.length, g.checkpoints.length] : [prepared.archiveOnly ? '仅补存原件' : Object.entries(g.canonical || {}).map(([name, values]) => name + ' ' + values.length + '条').join('、')];
        return h('tr', null, h('td', { class: 'wrapok' }, g.name || '未填写主体', g.isNew && g.name ? h('span', { class: 'badge' }, '将新建') : null,
          g.lockedCount ? h('div',{class:'small'},'跳过历史或无有效日期：'+g.lockedCount+' 条') : null), ...[...counts, g.issues.filter(i => i.severity === 'error').length, g.issues.filter(i => i.severity !== 'error').length].map(n => h('td', null, n)), h('td', null, mode));
      })));
      const issues = [...plan.issues, ...plan.groups.flatMap(g => g.issues.map(i => ({ ...i, entity: g.name })))];
      if (issues.length) box.append(h('details', { open: plan.blocked || plan.groups.some(g => g.blocked) }, h('summary', null, issues.length + '项导入诊断'), h('div', { class: 'issue-list' }, issues.map(i => h('p', null, (i.entity ? i.entity + ' / ' : '') + (i.severity === 'error' ? '需修正：' : '提示：') + errors([i])[0])))));
      const sample = plan.groups.flatMap(g => g.flows.slice(0, 3));
      if (sample.length) box.append(table(['主体', '来源行', '日期', '银行', '币种', '原币金额', 'USD金额'], sample.map(f => h('tr', null, [f.entity, f.source_row, f.date, f.bank, f.currency, ctx.money(f.amount_rounded), ctx.money(f.amount_usd)].map(v => h('td', null, v))))));
      box.append(row(action('确认' + (prepared.archiveOnly ? '补存原件' : '导入'), () => apply(prepared), { class: 'primary', disabled: !!prepared.inFlight || !hasApplicableRows(prepared) || plan.blocked || plan.groups.some(g => g.mode !== 'skip' && g.blocked) || !plan.groups.length || (plan.groups.some(g=>g.locked)&&plan.groups.every(g=>g.mode==='skip')) }), action('取消这次导入', () => { pending = pending.filter(p => p !== prepared); ctx.render(); }, { disabled: !!prepared.inFlight })));
      return box;
    }
    function upload(view, purpose) {
      const info = entries[checkPurpose(purpose)];
      const input = h('input', { id: info.input, 'data-purpose': purpose, type: 'file', accept: '.xlsx,.xls,.xlsm,.csv', multiple: true, 'aria-label': '选择' + purposeLabel(purpose) + '文件', onchange: e => readSelection(e.target.files, false, purpose) });
      const downloadTemplate = () => {
        if (typeof ctx[info.download] === 'function') return ctx[info.download]();
        if (typeof ctx.downloadTemplate === 'function') return ctx.downloadTemplate(purpose);
        throw new Error(purposeLabel(purpose) + '模板下载未接入');
      };
      view.append(h('section', { class: 'card import-upload', 'data-purpose': purpose }, h('h3', null, '导入' + purposeLabel(purpose)), input, h('p', { class: 'small muted' }, info.hint), row(action(info.template, downloadTemplate, { 'data-purpose': purpose }))));
      pending.filter(p => p.originPurpose === purpose).forEach(p => view.append(preview(p)));
    }
    function renderRuleImports(view, purpose) {
      if (!['generation_rules', 'quality_rules'].includes(purpose)) throw new Error('规则导入用途必须为 generation_rules 或 quality_rules');
      upload(view, purpose); history(view, purpose);
    }
    function renderImport(view) {
      view.append(h('h2', null, '业务流水导入'), h('p', { class: 'muted' }, '按文件中的主体分别入账，预览后确认导入。科目与Cash检查在科目映射页管理。'));
      upload(view, 'flows'); history(view, 'flows');
    }
    function renderImportArchive(view) {
      view.append(h('h2',null,'原件与导入历史'),row(action('返回导入工作台',()=>ctx.go('import'))));
      pending.filter(p=>p.originPurpose==='flows'&&p.archiveOnly).forEach(p=>view.append(preview(p)));
      history(view,'flows');
    }
    function currentSettingRows(candidate, part, purpose) {
      return storesFor(purpose).flatMap(name => O.rows(candidate, name, part.book_id).filter(r => same(r.import_batch_id, part.batch_id)).map(r => ({ store: name, row: r })));
    }
    function historyPurposes(part, full) { return O.partPurposes(full, part).filter(p => purposes.includes(p)); }
    function history(view, purpose) {
      checkPurpose(purpose);
      const full = dump(), parts = (full.stores.batch_books || []).filter(p => (!active() || same(p.book_id, active())) && O.matchesPurpose(full, p, purpose));
      const selected = new Set(), selections = [], selectionCount = h('span', { class: 'small', 'aria-live': 'polite' }, '已选0项');
      const box = h('section', { class: 'card import-history', 'data-purpose': purpose }, h('h3', null, purposeLabel(purpose) + '导入历史与原件'));
      if (!parts.length) box.append(h('p', { class: 'muted' }, '尚无此类导入历史，导入后可在这里查看原件、诊断和清理分项。'));
      else {
        box.append(table(['选择', '文件', '主体账套', '导入时间', '状态', { label: purpose === 'flows' ? '有效流水/余额' : '有效记录数', align: 'right' }, '操作'], parts.slice().sort((a, b) => text(b.at).localeCompare(text(a.at))).map(part => {
          const batch = (full.stores.batches || []).find(b => same(b.id, part.batch_id)) || {}, source = (full.stores.sources || []).find(s => same(s.id, part.source_id)), book = books().find(b => same(b.id, part.book_id));
          const n = storesFor('flows').map(name => O.rows(full, name, part.book_id).filter(r => same(r.batch_id, part.batch_id)).length);
          const select = h('input', { type: 'checkbox', 'aria-label': '选择' + purposeLabel(purpose) + '历史' + part.id, 'data-purpose': purpose, disabled: !book, onchange: e => { e.target.checked ? selected.add(part.id) : selected.delete(part.id); selectionCount.textContent = '已选' + selected.size + '项'; } });
          selections.push({ part, input: select });
          return h('tr', { 'data-purpose': purpose, 'data-part-id': part.id }, h('td', null, select), h('td', { class: 'wrapok' }, batch.name || (source || {}).name || '历史文件'), h('td', { class: 'wrapok' }, (book || {}).name || '待归属'), h('td', null, part.at || batch.at ? new Date(part.at || batch.at).toLocaleString() : '未记录'), h('td', null, part.active === false ? '已清理/替换' : part.archive_only ? source ? '原件留存' : '原件待补' : '已导入'), h('td', null, part.archive_only ? '仅原件' : part.association_only ? '未保留行级关联' : purpose === 'flows' ? n.join(' / ') : currentSettingRows(full, part, purpose).length), h('td', null, row(action('原始Excel', () => ctx.openSource({ source_id: part.source_id }), { class: 'small', disabled: !source }), (part.issues || []).length ? action('导入提示', () => ctx.showWarnings(part.issues, '导入诊断'), { class: 'small' }) : null, action('清理', () => cleanPart(part, purpose), { class: 'small danger', disabled: !book }))));
        })));
        box.append(row(selectionCount, action('全选此类历史', () => { selections.filter(s => !s.input.disabled).forEach(s => { selected.add(s.part.id); s.input.checked = true; }); selectionCount.textContent = '已选' + selected.size + '项'; }), action('取消选择', () => { selected.clear(); selections.forEach(s => { s.input.checked = false; }); selectionCount.textContent = '已选0项'; }), action('批量清理所选历史', () => { const items = parts.filter(p => selected.has(p.id)); if (!items.length) throw new Error('请先选择此用途的导入历史'); cleanPart(items, purpose); }, { class: 'danger', 'data-purpose': purpose })));
      }
      const supplement = h('input', { id: purpose.replace(/_/g, '-') + '-supplement-files', 'data-purpose': purpose, type: 'file', accept: '.xlsx,.xls,.xlsm,.csv', multiple: true, 'aria-label': '补存' + purposeLabel(purpose) + '历史原件', onchange: e => readSelection(e.target.files, true, purpose) });
      box.append(h('details', null, h('summary', null, '补存历史原件'), h('p', { class: 'small muted' }, '仅关联主体及留存字节，记录用途为' + purposeLabel(purpose) + '，不猜测已有记录的来源行。'), supplement)); view.append(box);
      const unlinked = (full.stores.batches || []).filter(b => !(full.stores.batch_books || []).some(p => same(p.batch_id, b.id)) && historyPurposes({ ...b, batch_id: b.id, purpose: b.purpose || b.kind }, full).includes(purpose));
      if (unlinked.length) {
        const legacy = h('section', { class: 'warnbox' }, h('h3', null, '历史文件待确认主体'), h('p', { class: 'small' }, '旧版本未保存这些设置或文件的主体关联。可显式关联为该主体的历史原件；行级归属仍不猜测，科目关系请在当前列表批量管理。'));
        legacy.append(table(['历史文件', '导入时间', '目标主体', '操作'], unlinked.map(batch => {
          const target = bookSelect('历史文件' + batch.id + '关联主体', active()); let linking = false;
          return h('tr', null, h('td', { class: 'wrapok' }, batch.name || '未记录文件名'), h('td', null, batch.at ? new Date(batch.at).toLocaleString() : '未记录'), h('td', null, target), h('td', null, action('关联历史原件', async () => {
            if (linking) throw new Error('该历史原件正在确认关联，请等待完成');
            const id = target.value, book = books().find(b => same(b.id, id)); if (!book) throw new Error('请选择该文件所属主体');
            const expected = { rev: dump()._rev, local: dump()._local_rev }; linking = true; target.disabled = true;
            try {
              if (!await ctx.ask('将把“' + (batch.name || '历史文件') + '”作为' + purposeLabel(purpose) + '原件关联到' + book.name + '，不改写流水、JE及科目关系。', '确认历史主体')) return;
              await ctx.mutate(candidate => {
                if (candidate._rev !== expected.rev || candidate._local_rev !== expected.local) throw new Error('确认期间账套已有更新，请重新查看历史关联');
                let sid = batch.source_id || null;
                if (sid && !(candidate.stores.sources || []).some(s => s.id === sid)) sid = null;
                B.put(candidate, 'batch_books', { book_id: id, batch_id: batch.id, source_id: sid, purpose, origin_purpose: purpose, purpose_scoped: true, active: true, archive_only: true, association_only: true, at: batch.at || new Date().toISOString(), linked_at: new Date().toISOString() });
              });
              ctx.render(); ctx.toast('历史主体关联已保存，原行级来源保持原状');
            } finally { linking = false; target.disabled = false; }
          }, { class: 'small' })));
        }))); view.append(legacy);
      }
    }
    async function cleanHistory(part, purpose, choices) {
      if (cleaning) throw new Error('已有历史清理正在确认或保存，请等待完成');
      checkPurpose(purpose);
      const selected = { data: !!choices.data, history: !!choices.history, purge: !!choices.purge }, items = clone(Array.isArray(part) ? part : [part]);
      if (!selected.data && !selected.history && !selected.purge) throw new Error('请选择需要清理的项目');
      if (!items.length || new Set(items.map(p => String(p.id))).size !== items.length) throw new Error('请选择有效且不重复的历史分项');
      const base = dump(), expected = { rev: base._rev, local: base._local_rev };
      for (const item of items) {
        if (!books().some(b => same(b.id, item.book_id))) throw new Error('该历史分项尚未确认主体');
        if ((selected.data || selected.history) && O.hasLockedBatchRows(base,item.book_id,item.batch_id,cutoffFor(item.book_id))) throw new Error('该批次包含已锁流水或余额，不能清理整个批次');
        const current = (base.stores.batch_books || []).find(p => same(p.id, item.id));
        if (!current || !same(current.book_id, item.book_id) || !same(current.batch_id, item.batch_id) || current.source_id !== item.source_id || !O.matchesPurpose(base, current, purpose)) throw new Error('所选历史用途或范围已改变，请重新查看清理范围');
      }
      cleaning = true;
      try {
        if (!await ctx.confirmBackup('清理选定' + purposeLabel(purpose) + '导入分项')) return false;
        await ctx.mutate(candidate => {
          if (candidate._rev !== expected.rev || candidate._local_rev !== expected.local) throw new Error('确认期间账套已有更新，请重新查看清理范围');
          for (const item of items) {
            if (selected.data && !item.archive_only) O.clearImportData(candidate, item.book_id, item.batch_id, purpose);
            if (selected.history) {
              const hasData = !item.archive_only && (purpose === 'flows' ? storesFor(purpose).some(name => O.rows(candidate, name, item.book_id).some(r => same(r.batch_id, item.batch_id))) : currentSettingRows(candidate, item, purpose).length > 0);
              if (hasData) throw new Error('仍有有效数据，请同时选择清理数据后移除历史');
              O.splitImportParts(candidate, item.book_id, item.batch_id, purpose);
              // The storage operation keeps the requested legacy part on its original ID.
              B.del(candidate, 'batch_books', item.id);
              const linked = O.scoped.some(name => (candidate.stores[name] || []).some(r => same(r.batch_id, item.batch_id) || same(r.import_batch_id, item.batch_id) || (r.source_refs || []).some(ref => same(ref.batch_id, item.batch_id))));
              if (!linked && !candidate.stores.batch_books.some(p => same(p.batch_id, item.batch_id))) B.del(candidate, 'batches', item.batch_id);
            }
          }
          if (selected.purge) for (const sourceId of new Set(items.map(item => item.source_id).filter(Boolean))) {
            if (!B.sourceUsage(candidate, sourceId).can_delete) throw new Error('原件仍有引用或范围尚未确认，不能删除；可先仅清理本主体数据/历史');
            B.del(candidate, 'sources', sourceId);
          }
        });
        return true;
      } finally { cleaning = false; }
    }
    function cleanPart(part, purpose) {
      const items = clone(Array.isArray(part) ? part : [part]), full = dump();
      if (items.some(item => !books().some(b => same(b.id, item.book_id)))) throw new Error('该历史分项尚未确认主体，请先核对归属');
      const descriptions = items.map(item => {
        const book = books().find(b => same(b.id, item.book_id)), batch = full.stores.batches.find(b => same(b.id, item.batch_id)) || {};
        if (item.archive_only) return book.name + ' / ' + (batch.name || '历史原件') + '：仅原件关联';
        if (purpose !== 'flows') return book.name + ' / ' + (batch.name || '历史文件') + '：' + currentSettingRows(full, item, purpose).length + '条当前仍由该批次提供的' + purposeLabel(purpose);
        const flows = O.rows(full, 'flows', book.id).filter(f => same(f.batch_id, item.batch_id)), ids = new Set(flows.map(f => String(f.id)));
        const affected = O.rows(full, 'vouchers', book.id).filter(v => (v.source_ids || []).some(id => ids.has(String(id))) || flows.some(f => same(f.voucher_id, v.id)));
        return book.name + ' / ' + (batch.name || '历史文件') + '：' + flows.length + '笔流水、' + affected.length + '张关联JE，及本批次余额';
      });
      const data = h('input', { type: 'checkbox', checked: items.some(item => item.active !== false && !item.archive_only), disabled: items.every(item => item.archive_only), 'aria-label': '清理该分项当前数据' });
      const removeHistory = h('input', { type: 'checkbox', 'aria-label': '移除该主体历史关联' });
      const purge = h('input', { type: 'checkbox', 'aria-label': '删除无引用原件' });
      const dialog = h('dialog', { class: 'confirm-dialog', 'data-purpose': purpose }, h('h3', null, '清理' + purposeLabel(purpose) + '导入分项（' + items.length + '项）'), ...descriptions.map(value => h('p', null, value)), h('p', { class: 'small muted' }, purpose === 'flows' ? '关联JE若包含其他批次流水，也会解除其JE引用。' : '仅清理当前用途仍属本批次的记录。后续导入或手工编辑的内容、历史JE快照保留。'), h('label', { class: 'check-option' }, data, '清理当前用途的有效数据'), h('label', { class: 'check-option' }, removeHistory, '移除所选主体的这些历史关联'), h('label', { class: 'check-option' }, purge, '同时删除已无任何引用的原件'), h('p', { class: 'small muted' }, '共享原件仍被其他主体、设置、业务或保留历史引用时不能删除。仅清理数据时默认保留历史及原件。'));
      let busy = false;
      dialog.append(row(action('取消', () => { if (!busy) close(dialog); }), action('备份后清理', async () => {
        if (busy) return;
        const choices = { data: data.checked, history: removeHistory.checked, purge: purge.checked };
        busy = true; [data, removeHistory, purge].forEach(input => { input.disabled = true; });
        try {
          if (!await cleanHistory(items, purpose, choices)) return;
          close(dialog); ctx.render(); ctx.toast('已按所选范围清理' + purposeLabel(purpose) + '，其他用途及未选主体数据保留');
        } finally { busy = false; [data, removeHistory, purge].forEach(input => { input.disabled = false; }); data.disabled = items.every(item => item.archive_only); }
      }, { class: 'danger' })));
      dialog.addEventListener('cancel', e => { if (busy) e.preventDefault(); });
      document.body.append(dialog); dialog.showModal();
    }
    function applyMappingGroups(d, items, patch, remove) {
      const groups=new Map();
      for(const item of items) {
        const id=item.book_id??active();
        if(!id||!books().some(b=>same(b.id,id)))throw new Error('科目所属账套已变化，请刷新');
        if(!groups.has(id))groups.set(id,[]);
        groups.get(id).push(item);
      }
      for(const [id,list] of groups)O.changeMappings(d,id,list,patch,remove);
    }
    function mappingEditor(items) {
      const multiple = items.length > 1, first = items[0] || {}, dialog = h('dialog', { class: 'detail-dialog' }, h('h3', null, multiple ? '批量修改' + items.length + '条映射' : '修改科目及现金关系'));
      const fields = {}, enabled = {};
      for (const [key, label] of [['bank', '银行'], ['currency', '映射币种'], ['code', '科目码'], ['name', '科目名称'], ['nature', 'Nature（Cash或普通科目）']]) {
        enabled[key] = h('input', { type: 'checkbox', checked: !multiple, 'aria-label': '应用' + label });
        fields[key] = key === 'nature' ? h('select', { 'aria-label': label }, h('option', { value: '' }, '普通科目'), h('option', { value: 'Cash' }, 'Cash')) : h('input', { 'aria-label': label, value: multiple ? '' : first[key] || '' });
        if (key === 'nature') fields[key].value = multiple ? '' : first.nature || '';
        dialog.append(h('div', { class: 'field' }, h('label', { class: 'check-option' }, enabled[key], label), fields[key]));
      }
      const errorBox = h('div', { class: 'mapping-errors', role: 'alert' });
      dialog.append(h('p', { class: 'small muted' }, '勾选的字段才会应用；空Bank/Currency在Cash行中按TBD/USD处理。保存先校验整个主体的映射，历史JE保留并提示重新生成。'), errorBox, row(action('取消', () => close(dialog)), action('校验并保存', async () => {
        const patch = {}; for (const key of Object.keys(fields)) if (enabled[key].checked) patch[key] = fields[key].value;
        if (!Object.keys(patch).length) throw new Error('请勾选要修改的字段');
        try {
          const base=dump(), preview={...base,stores:{...base.stores,coa:base.stores.coa.slice(),bank_accounts:base.stores.bank_accounts.slice()}};
          applyMappingGroups(preview, items, patch, false); B.validate(preview);
          if (multiple && !await ctx.confirmBackup('批量修改科目映射')) return;
          await ctx.mutate(candidate => applyMappingGroups(candidate, items, patch, false));
          close(dialog); ctx.render(); ctx.toast('映射已更新；已有JE需重新生成后采用新设置');
        } catch (err) { errorBox.textContent = err.message; throw err; }
      }, { class: 'primary' })));
      document.body.append(dialog); dialog.showModal();
    }
    function chooseMasterBook(id,label,handler) {
      if(id)return handler(id);
      const select=bookSelect('选择账套',active()), dialog=h('dialog',{class:'confirm-dialog'},h('h3',null,label),select,
        row(action('取消',()=>close(dialog)),action('继续',()=>{
          const picked=books().find(b=>same(b.id,select.value));
          if(!picked)throw new Error('请先选择账套');
          close(dialog);return handler(picked.id);
        },{class:'primary'})));
      document.body.append(dialog);dialog.showModal();
    }
    let masterFilter='';
    function renderMaster(view) {
      const d=dump(), all=books(), host=h('section',{class:'je-master-workspace'});
      if(masterFilter&&!all.some(b=>same(b.id,masterFilter)))masterFilter='';
      const chosen=()=>all.find(b=>same(b.id,masterFilter))?.id||'';
      host.append(h('h2',null,'科目映射与设置管理'));
      if(ctx.openImport) host.append(row(action('导入科目映射和设置',()=>ctx.openImport({category:'settings',bookId:chosen()}),{class:'primary'}),
        action('下载设置导入模板',ctx.downloadSettingsTemplate),
        action('导入历史和原件',()=>ctx.go('import-history'))));
      else upload(host,'settings');
      view.append(host);
      if(!all.length) {host.append(h('p',null,'尚无账套'),action('新建主体账套',createBook));return;}
      const selector=bookSelect('筛选账套',masterFilter,'全部主体'), tab=h('select',{'aria-label':'主数据类别'},
        [['mapping','全部科目映射'],['cash','仅 Cash'],['conflict','仅冲突'],['investment','投资参考'],['fx','月度汇率']].map(([value,label])=>h('option',{value},label)));
      const input=h('input',{type:'search','aria-label':'搜索科目映射',placeholder:'主体、银行、币种或科目'}), selected=new Set(), box=h('div'), count=h('span',{role:'status'}), pager=h('div',{class:'hub-pager'});
      const mappings=all.flatMap(b=>{
        const state={coa:O.rows(d,'coa',b.id),bank_accounts:O.rows(d,'bank_accounts',b.id)};
        const normalized=A.normalizeBankMappings(state), conflictKeys=new Set(normalized.conflicts.map(c=>c.key));
        const conflictedCodes=new Set(normalized.accountNameConflicts.flatMap(c=>(c.rows||[]).map(a=>text(a.code))));
        return O.mappingItems(d,b.id).map(i=>({...i,book_id:b.id,bookName:b.name,key:String(b.id)+':'+i.key,
          conflict:conflictKeys.has(A.cashKey(i.entity,i.bank,i.currency))||conflictedCodes.has(i.code)}));
      });
      const byId=new Map(all.map(b=>[String(b.id),b.name]));
      const refs=store=>d.stores[store].filter(v=>byId.has(String(v.book_id)));
      let page=0, query='';
      const inScope=v=>(!masterFilter||same(v.book_id,masterFilter));
      const matches=values=>!query||values.join(' ').toLocaleLowerCase().includes(query);
      const filtered=()=>mappings.filter(i=>inScope(i)&&(tab.value!=='cash'||text(i.nature).toLowerCase()==='cash')&&
        (tab.value!=='conflict'||i.conflict)&&matches([i.bookName,i.bank,i.currency,i.code,i.name,i.nature]));
      const selectedItems=()=>mappings.filter(i=>selected.has(i.key));
      const reset=()=>{page=0;selected.clear();draw();};
      const size=60;
      const updateCount=(total,shown)=>{count.textContent='共 '+total+' 条 · 本页 '+shown+' 条'+(selected.size?' · 已选 '+selected.size+' 条':'');};
      function draw() {
        const inv=tab.value==='investment', isRef=inv||tab.value==='fx', store=inv?'investments':'fx';
        const values=isRef?refs(store).filter(v=>inScope(v)&&matches([byId.get(String(v.book_id)),v.name,v.entity,v.deal,v.month,v.ccy,(v.rates||[]).join(',')])):filtered();
        const pages=Math.max(1,Math.ceil(values.length/size));page=Math.max(0,Math.min(page,pages-1));
        const visible=values.slice(page*size,(page+1)*size);
        const td=(v)=>h('td',{class:'wrapok'},v??'');
        if(isRef) {
          box.replaceChildren(table(inv?['账套','投资名称','主体/交易输出','交易代码','操作']:['账套','月份','币种','汇率','操作'],
            visible.map(v=>h('tr',null,...[byId.get(String(v.book_id)),...(inv?[v.name,v.entity,v.deal]:[v.month,v.ccy,(v.rates||[]).join(' / ')])].map(td),
            h('td',null,row(action('编辑',()=>editReference(store,v,v.book_id),{class:'small'}),action('删除',()=>deleteReference(store,v,v.book_id),{class:'small danger'}))))),'je-master-grid'));
        } else {
          box.replaceChildren(table(['选择','账套','银行','币种','科目','科目名称','Nature','操作'],
            visible.map(i=>h('tr',{'data-book-id':i.book_id},h('td',null,h('input',{type:'checkbox',checked:selected.has(i.key),
              'aria-label':'选择映射 '+i.bookName+' '+i.code+' '+i.bank,onchange:e=>{if(e.target.checked)selected.add(i.key);else selected.delete(i.key);updateCount(values.length,visible.length);}})),
              ...[i.bookName,i.bank,i.currency,i.code,i.name,i.nature].map(td),
              h('td',null,action('编辑',()=>mappingEditor([i]),{class:'small','aria-label':'编辑 '+i.bookName+' '+i.code})))),'je-master-grid'));
        }
        if(!visible.length)box.append(h('p',{class:'muted'},'没有符合条件的记录'));
        updateCount(values.length,visible.length);
        pager.replaceChildren(action('上一页',()=>{page--;draw();},{disabled:page===0}),h('span',null,(page+1)+' / '+pages),
          action('下一页',()=>{page++;draw();},{disabled:page+1>=pages}));
      }
      selector.addEventListener('change',()=>{masterFilter=selector.value;reset();});
      tab.addEventListener('change',reset);
      const exportSettings = () => {
        const name='会计设置_'+(byId.get(String(chosen()))||'全部主体')+'.xlsx', sheetMap=new Map();
        for(const book of all.filter(b=>!chosen()||same(b.id,chosen()))) {
          const state=O.projection(dump(),book.id,{flowsOnly:true});
          for(const sheet of T.exportSheets(state,O.master(state))) {
            if(!sheetMap.has(sheet.name))sheetMap.set(sheet.name,{...sheet,rows:[]});
            sheetMap.get(sheet.name).rows.push(...sheet.rows);
          }
        }
        const build=()=>global.JEReports.exportWorkbook([...sheetMap.values()]);
        return ctx.fileDownload?ctx.fileDownload('导出设置',name,build):ctx.download(name,build());
      };
      host.append(row(selector,tab,input,ctx.searchButton(input,()=>{query=input.value.trim().toLocaleLowerCase();reset();}),
        action('清除筛选',()=>{masterFilter=selector.value=query=input.value='';tab.value='mapping';reset();}),
        action('新增科目/映射',()=>chooseMasterBook(chosen(),'新增科目/映射',addMapping)),action('导出设置',exportSettings)),
        row(count,action('全选筛选结果',()=>{if(['investment','fx'].includes(tab.value))return;filtered().forEach(i=>selected.add(i.key));draw();}),
        action('取消选择',()=>{selected.clear();draw();}),action('批量修改',()=>{const list=selectedItems();if(!list.length)throw new Error('请先选择科目映射');mappingEditor(list);}),
        action('批量清除',async()=>{
          const list=selectedItems();
          if(!list.length)throw new Error('请先选择要清除的科目映射');
          if(!await ctx.ask('将清除选中的 '+list.length+' 条科目/现金关系。历史凭证仍保留。','批量清除科目关系'))return;
          if(!await ctx.confirmBackup('批量清除科目关系'))return;
          await ctx.mutate(candidate=>applyMappingGroups(candidate,list,{},true));ctx.render();
        },{class:'danger'})),box,pager,
        row(action('新增投资参考',()=>chooseMasterBook(chosen(),'新增投资参考',id=>editReference('investments',null,id))),
          action('新增月度汇率',()=>chooseMasterBook(chosen(),'新增月度汇率',id=>editReference('fx',null,id)))));
      draw();
    }
    function addMapping(bookId=active()) {
      const name=books().find(b=>same(b.id,bookId))?.name, dialog=h('dialog',{class:'confirm-dialog'},h('h3',null,'新增科目/现金映射'),h('strong',null,name));
      if(!name)throw new Error('请选择有效账套');
      const values = {};
      for (const [key, label] of [['code', '科目码'], ['name', '科目名称'], ['bank', '银行'], ['currency', '映射币种']]) { values[key] = h('input', { 'aria-label': label }); dialog.append(h('div', { class: 'field' }, h('label', null, label), values[key])); }
      const cash = h('input', { type: 'checkbox', 'aria-label': '设为Cash映射' }); dialog.append(h('label', { class: 'check-option' }, cash, '设为Cash映射'));
      dialog.append(row(action('取消', () => close(dialog)), action('保存科目', async () => {
        const r = Object.fromEntries(Object.entries(values).map(([key, input]) => [key, input.value])), defaults = A.cashDefaults(r.bank, r.currency);
        if (!text(r.code) || !text(r.name)) throw new Error('科目码和科目名称不能为空');
        await ctx.mutate(async candidate => {
          const s = O.projection(candidate, bookId), canonical = { 'Acct Mapping': [{ Entity: name, bank: r.bank, Currency: r.currency, 'Account number': r.code, 'Account Name': r.name, Nature: cash.checked ? 'Cash' : '' }] };
          const changes = T.buildChanges(canonical, s, O.master(s));
          if (changes.blocked || changes.errors.length) throw new Error(errors(changes.errors).join('\n'));
          await changes.apply(O.store(candidate, bookId));
        });
        close(dialog); ctx.render(); ctx.toast('科目设置已保存' + (cash.checked && (!r.bank || !r.currency) ? '，Cash默认值为' + defaults.bank + '/' + defaults.currency : ''));
      }, { class: 'primary' })));
      document.body.append(dialog); dialog.showModal();
    }
    function editReference(storeName, original, id=active()) {
      const inv = storeName === 'investments', fields = inv ? [['name', '投资名称'], ['entity', '主体/交易输出'], ['deal', '交易代码']] : [['month', '月份YYYY-MM'], ['ccy', '币种'], ['rates', '汇率（原币/USD）']];
      const dialog = h('dialog', { class: 'confirm-dialog' }, h('h3', null, (original ? '编辑' : '新增') + (inv ? '投资参考' : '月度汇率'))), inputs = {};
      fields.forEach(([key, label]) => { inputs[key] = h('input', { 'aria-label': label, value: original ? Array.isArray(original[key]) ? original[key].join(',') : original[key] || '' : '' }); dialog.append(h('div', { class: 'field' }, h('label', null, label), inputs[key])); });
      dialog.append(row(action('取消', () => close(dialog)), action('保存', async () => {
        const value = { ...(original || {}), ...Object.fromEntries(fields.map(([key]) => [key, text(inputs[key].value)])), edited_at: new Date().toISOString() };
        delete value.import_batch_id;
        if (inv && !value.name) throw new Error('投资名称不能为空');
        if (!inv) { value.ccy = value.ccy.toUpperCase(); value.rates = value.rates.split(',').map(Number); if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(value.month) || !/^[A-Z]{3}$/.test(value.ccy) || value.rates.some(n => !Number.isFinite(n) || n <= 0)) throw new Error('请填写有效月份、三位币种及大于零的汇率'); }
        await ctx.mutate(async candidate => {
          const duplicate = O.rows(candidate, storeName, id).find(r => !same(r.id, value.id) && (inv ? r.name.toLowerCase() === value.name.toLowerCase() : r.month === value.month && r.ccy === value.ccy));
          if (duplicate) throw new Error('该主体已有同名投资或同月币种汇率，请编辑已有记录');
          await O.store(candidate, id).put(storeName, value);
        });
        close(dialog); ctx.render();
      }, { class: 'primary' })));
      document.body.append(dialog); dialog.showModal();
    }
    async function deleteReference(storeName, value, id=active()) {
      if (!await ctx.ask('将删除该主体的' + (value.name || value.month + '/' + value.ccy) + '，已有JE保留。', '删除设置')) return;
      if (!await ctx.confirmBackup('删除设置')) return;
      await ctx.mutate(candidate => O.store(candidate, id).del(storeName, value.id)); ctx.render();
    }
    function exportDialog(kind) {
      if (!books().length) throw new Error('尚无主体账套，请先导入或新建');
      const checks = books().map(b => ({ book: b, input: h('input', { type: 'checkbox', checked: !active() || same(b.id, active()), 'aria-label': '导出主体' + b.name }) }));
      const mode = h('select', { 'aria-label': 'Excel组织方式' }, h('option', { value: 'separate' }, '每主体一个Excel'), h('option', { value: 'combined' }, '合并为一个Excel（各主体独立工作表组）'));
      const originals = h('input', { type: 'checkbox', checked: true, 'aria-label': '包含共享或内容范围未确认原件' });
      const warning = h('div', { class: 'small prewrap export-scope-warning' }), dialog = h('dialog', { class: 'detail-dialog' }, h('h3', null, kind === 'asset' ? '选择资产包导出范围' : '选择公式底稿导出范围'), h('div', { class: 'book-checks' }, checks.map(c => h('label', { class: 'check-option' }, c.input, c.book.name))), mode);
      const options = () => ({ bookIds: checks.filter(c => c.input.checked).map(c => c.book.id), excelMode: mode.value, includeSharedOriginals: originals.checked });
      function previewScope() {
        try {
          const selected = options();
          if (!selected.bookIds.length) { warning.textContent = '请至少选择一个主体'; return; }
          if (kind !== 'asset') { warning.textContent = '各主体独立使用科目、规则、汇率及公式输入。金额、摘要和科目关系可在Excel联动；结构改变后回工具重新生成。'; return; }
          const plan = global.JEAssetPack.plan(dump(), selected), shared = plan.originals.filter(s => s.may_contain_unselected || s.content_scope === 'shared' || s.content_scope === 'unknown');
          warning.textContent = '本包账务及JSON仅含所选主体。' + (shared.length ? '\n' + shared.length + '份依赖原件由多主体共用或内容范围未核实：' + shared.map(s => (s.names || [s.name || s.id]).join('、')).join('；') + '\n' + (originals.checked ? '完整原件及JSON中的原件字节可能包含未选主体、其他工作表或隐藏内容，导出保留其原字节。' : '这些原件字节将同时从ZIP和JSON排除，来源定位与缺件原因仍保留。') : '\n未发现已登记的跨主体原件关联。');
        } catch (err) { warning.textContent = err.message; }
      }
      if (kind === 'asset') dialog.append(h('label', { class: 'check-option' }, originals, '包含共享或内容范围未确认的完整原件'));
      dialog.append(warning, row(action('取消', () => close(dialog)), action('导出', async () => {
        const selected = options(); if (!selected.bookIds.length) throw new Error('请至少选择一个主体');
        const result = await run(kind === 'asset' ? '导出公式资产包' : '导出公式底稿', 3, async task => {
          const snapshot = await task.step('读取选定账套的快照', async () => { const d = await ctx.freshDump(); if (kind === 'asset' && global.JESources?.ensureBytes) { for (const s of (d.stores?.sources || [])) { if (s.stored_on_server && s.content_b64 == null) await global.JESources.ensureBytes(s); } } return d; });
          const built = await task.step(kind === 'asset' ? '生成公式底稿、归档原件和备份' : '生成各主体公式 Excel', () => kind === 'asset' ? global.JEAssetPack.build(snapshot, { ...selected, onDetail: task.detail }) : global.JEWorkpaper.buildBooks(snapshot, selected));
          await task.step('请求浏览器下载文件', () => ctx.download(built.filename, built.blob));
          task.summary('已请求下载：' + built.filename); return built;
        });
        close(dialog); ctx.toast('已请求下载' + result.filename);
        if ((result.warnings || []).length) ctx.showWarnings(result.warnings, '导出提示');
      }, { class: 'primary' })));
      checks.forEach(c => c.input.addEventListener('change', previewScope)); originals.addEventListener('change', previewScope); mode.addEventListener('change', previewScope);
      document.body.append(dialog); dialog.showModal(); previewScope();
    }
    let restoring = false;
    async function restoreBackup(input, replaceAll, fromFile = false) {
      requireAdmin();
      if (restoring) throw new Error('已有恢复操作正在确认或保存，请等待完成');
      const title = replaceAll ? '恢复整个工作区' : '按主体恢复';
      restoring = true;
      try {
        const incoming = await run('核验恢复文件', 2, async task => {
          const business = await task.step('读取并解析 JSON', async () => fromFile ? JSON.parse(await input.text()) : clone(input));
          return task.step('检查版本、表结构和账套关系', () => {
            if ([7,8,9].includes(business?._ver)) throw new Error('含本机控制记录的磁盘文件请复制整个目录后从“数据位置与程序”打开');
            if (ctx.identityEnabled && business && [5,6].includes(business._ver)) { business._ver = 4; delete business._control; }
            const incoming = B.migrate(business).dump;
            const seal = books().find(b=>locked(b.id)&&(replaceAll||incoming.stores.books.some(i=>same(i.id,b.id)||i.name===b.name)));
            if (seal) throw new Error('整账套恢复会替换「'+seal.name+'」的已锁历史，请先由 Admin 解锁');
            B.validate(incoming); return incoming;
          });
        });
        const expected = { rev: dump()._rev, local: dump()._local_rev }, names = incoming.stores.books.map(b => b.name).join('、') || '空工作区';
        if (!await ctx.ask(replaceAll ? '将用备份中的' + names + '完整替换当前工作区。当前所有主体、流水、JE、设置、历史及原件将由该备份替换，备份未包含的主体也会移除。确认后先保存当前完整备份。' : '将恢复文件所含的' + names + '。同一主体ID的现有资料将替换，其他主体保留；恢复前保存完整备份。', title)) return;
        if (!await ctx.confirmBackup(title)) return;
        await ctx.mutate(candidate => {
          if (candidate._rev !== expected.rev || candidate._local_rev !== expected.local) throw new Error('确认期间账套已有更新，请重新选择恢复文件');
          if (replaceAll) candidate.stores = clone(incoming.stores);
          else O.mergeBackup(candidate, incoming);
        }, ctx.identityEnabled ? { operation: 'restore' } : undefined, { title, work: '迁移并合并备份数据' });
        pending = []; ctx.render(); ctx.toast(replaceAll ? '整个工作区已恢复，操作前备份已保留' : '所含主体已恢复，其他主体保留');
      } finally { restoring = false; }
    }
    function renderBackup(view) {
      view.append(h('h2', null, '资产包、备份与恢复'), h('section', { class: 'card' }, h('h3', null, '按主体导出'), row(action('导出公式资产包', () => exportDialog('asset'), { class: 'primary' }), action('只导出公式底稿', () => exportDialog('workpaper')), action('导出全工作区JSON备份', ctx.doBackup))));
      if (ctx.identityEnabled) view.append(h('p', { class: 'small muted' }, '业务导出不包含账户清单或审计历史。恢复业务备份由 Admin 操作，当前账户和审计记录会保留。'));
      if (!admin()) return;
      const restoreInput = (label, replaceAll) => h('input', { type: 'file', accept: '.json', 'aria-label': label, onchange: async e => {
        const file = e.target.files[0]; if (!file) return;
        await restoreBackup(file, replaceAll, true);
      } });
      view.append(h('section', { class: 'card' }, h('h3', null, '按主体恢复JSON备份'), restoreInput('选择JSON恢复', false), h('p', { class: 'small muted' }, '迁移、结构和原件校验全部通过后一次提交。ID冲突由引用映射处理，恢复不会清空其他主体。')),
        h('details', { class: 'card' }, h('summary', null, '恢复整个工作区（替换所有主体）'), h('p', { class: 'small muted' }, '适用于整套迁移或回退。此操作替换整个工作区，备份中未包含的主体也会移除；执行前先保存当前完整备份。'), restoreInput('选择全工作区JSON恢复', true)));
    }
    return { renderBooks, renderImport, renderImportArchive, renderMaster, renderRuleImports, renderBackup, overview, createBook, prepare, apply, cleanHistory, restoreBackup, exportDialog, reset: () => { pending = []; masterFilter=''; }, get pending() { return pending; } };
  }
  global.JESubjectUI = { create };
  if (typeof module !== 'undefined' && module.exports) module.exports = global.JESubjectUI;
})(typeof window !== 'undefined' ? window : globalThis);


/* Presentation only: retain original controls, handlers, dialogs and business scope. */
(function (root) {
  'use strict';
  let context = null, observer = null, queued = false, running = false;
  const text = node => String(node && node.textContent || '').trim();
  const setText = (node, value) => { if (node && text(node) !== value) node.textContent = value; };
  function make(tag, cls, value) { const node = document.createElement(tag); if (cls) node.className = cls; if (value) node.textContent = value; return node; }
  function toggle(node, cls, yes) { if (node && node.classList.contains(cls) !== !!yes) node.classList.toggle(cls, !!yes); }
  function findButton(host, caption) { return [...host.querySelectorAll('button')].find(node => text(node) === caption); }
  function relocateImports(view) {
    if (view.querySelector('.import-preview')) return;
    const ruleHost = view.querySelector('.rules-host'), generation = view.querySelector('.generation-rule-imports');
    if (ruleHost && generation && generation.nextElementSibling === ruleHost) view.insertBefore(ruleHost, generation);
    const quality = view.querySelector('.quality-imports');
    if (quality && quality.parentElement.lastElementChild !== quality) quality.parentElement.append(quality);
    if (context.route === 'master') {
      const upload = view.querySelector('.import-upload'), history = view.querySelector('.import-history');
      if (upload && history && upload.nextElementSibling !== history) view.insertBefore(upload, history);
    }
    const purpose = context.route === 'rules' ? 'generation_rules' : context.route === 'master' ? 'settings' : context.route === 'quality' ? 'quality_rules' : null;
    const upload = purpose && view.querySelector('.import-upload[data-purpose="' + purpose + '"]');
    if (upload) {
      const title = view.querySelector('h2');
      if (title && !view.querySelector('.ux-import-trigger')) {
        const button = make('button', 'small ux-import-trigger', '导入文件…');
        button.type = 'button'; button.onclick = () => { const input = upload.querySelector('input[type=file]'); if (input) input.click(); };
        title.insertAdjacentElement('afterend', button);
      }
    }
    for (const caption of ['下载生成规则模板', '下载质量模板']) {
      const buttons = [...view.querySelectorAll('button')].filter(b => text(b) === caption);
      buttons.forEach(b => toggle(b, 'ux-duplicate-template', !!view.querySelector('.import-upload')));
    }
  }
  function selection(view) {
    const bar = view.querySelector('.selection-bar');
    if (bar) {
      const count = Number((text(bar.querySelector('strong')).match(/\d+/) || [0])[0]);
      const all = findButton(bar, '全选筛选结果');
      if (all && !bar.previousElementSibling?.classList.contains('ux-select-trigger')) {
        const trigger = make('div', 'ux-select-trigger'); trigger.append(all); bar.before(trigger);
      }
      toggle(bar, 'ux-no-selection', count === 0);
    }
    const editor = view.querySelector('.je-rule-editor');
    if (editor) {
      const countMatch = text(editor).match(/已选\s*(\d+)\s*条/);
      toggle(editor.querySelector('.je-rule-bulk-toolbar'), 'ux-no-selection', !countMatch || Number(countMatch[1]) === 0);
      const remove = findButton(editor, '批量删除'); if (remove) remove.classList.add('danger');
    }
    const quality = view.querySelector('.quality-page');
    if (quality) {
      const countMatch = text(quality).match(/跨页已选\s*(\d+)\s*条/), empty = !countMatch || Number(countMatch[1]) === 0;
      for (const b of quality.querySelectorAll('button')) if (/^(批量|应用严重级别|应用生成策略|清除质量选择)/.test(text(b))) toggle(b, 'ux-no-selection', empty);
      for (const label of ['批量质量级别', '批量质量策略']) toggle(quality.querySelector('[aria-label="' + label + '"]'), 'ux-no-selection', empty);
    }
    if (context.route === 'master') for (const toolbar of view.querySelectorAll('.toolbar')) {
      const match = text(toolbar).match(/已选\s*(\d+)\s*条/);
      if (match) for (const b of toolbar.querySelectorAll('button')) if (/^(批量|取消选择)/.test(text(b))) toggle(b, 'ux-no-selection', Number(match[1]) === 0);
    }
  }
  function menus(view) {
    for (const history of view.querySelectorAll('.import-history')) {
      const match = text(history).match(/已选\s*(\d+)\s*项/);
      for (const b of history.querySelectorAll('button')) if (/^(取消选择|批量清理)/.test(text(b))) toggle(b, 'ux-no-selection', !match || Number(match[1]) === 0);
    }
    if (context.route === 'master') { const add = findButton(view, '新增科目/映射'); if (add) add.classList.add('primary'); }
    for (const actions of view.querySelectorAll('.je-rule-summary-actions')) {
      if (actions.querySelector('.ux-row-menu')) continue;
      const secondary = [...actions.querySelectorAll('button')].filter(b => b.getAttribute('data-action') !== 'edit-rule');
      if (!secondary.length) continue;
      const menu = make('details', 'ux-action-menu ux-row-menu'), summary = make('summary', '', '更多');
      summary.setAttribute('aria-label', '更多规则操作 ' + secondary[0].getAttribute('data-rule-code'));
      const items = make('div', 'ux-menu-items'); menu.append(summary, items); actions.append(menu);
      secondary.forEach(b => items.append(b));
    }
    const clear = findButton(view, '清空凭证重新生成');
    if (clear && !clear.closest('.ux-action-menu')) {
      const menu = make('details', 'ux-action-menu'), summary = make('summary', '', '修正与重生成');
      const items = make('div', 'ux-menu-items'); clear.before(menu); menu.append(summary, items); items.append(clear); clear.classList.add('danger');
    }
  }
  function dialogs() {
    for (const dialog of document.querySelectorAll('dialog.je-rule-dialog[open]')) {
      const actions = dialog.querySelector('.je-rule-draft-actions');
      if (actions && !actions.classList.contains('ux-dialog-footer')) {
        for (const previous of dialog.querySelectorAll(':scope > .ux-dialog-footer')) previous.remove();
        actions.classList.add('ux-dialog-footer'); dialog.append(actions);
      }
    }
    for (const dialog of document.querySelectorAll('dialog.quality-editor[open]')) {
      if (dialog.querySelector(':scope > .ux-dialog-body')) continue;
      const heading = dialog.querySelector('h3'), footer = dialog.querySelector(':scope > .toolbar');
      if (!heading || !footer) continue;
      const body = make('div', 'ux-dialog-body');
      for (const child of [...dialog.children]) if (child !== heading && child !== footer && !child.classList.contains('je-rule-input-popup')) body.append(child);
      footer.classList.add('ux-dialog-footer'); dialog.insertBefore(body, footer);
    }
  }
  function apply() {
    queued = false; if (running || !context || typeof document === 'undefined') return;
    const view = document.getElementById('view'); if (!view) return;
    running = true;
    try {
      relocateImports(view); selection(view); menus(view); dialogs();
      const generate = findButton(view, '生成勾选的JE');
      if (generate) {
        const flows = typeof context.flows === 'function' ? context.flows() : context.flows || [];
        const count = flows.filter(f => f.include === true && !f.voucher_id).length;
        if (generate.getAttribute('data-count') !== String(count)) generate.setAttribute('data-count', String(count));
        generate.id = 'generate-je-action';
        if (!count || context.locked) { if (!generate.disabled) generate.disabled = true; generate.setAttribute('data-ux-empty', 'true'); }
        else if (generate.getAttribute('data-ux-empty') === 'true') { generate.removeAttribute('data-ux-empty'); generate.disabled = false; }
        generate.title = count ? '生成当前主体开放期间的已勾选流水，含其他页和筛选隐藏项。' : '开放期间没有已勾选的待生成流水。';
      }
      if (context.generationReport && !view.querySelector('.ux-generation-result')) {
        const report = context.generationReport, line = make('div', 'ux-generation-result');
        line.append(make('strong', '', '本次生成 ' + report.created + '张 JE · ' + report.errors.length + '项待处理'));
        const button = make('button', 'small', report.errors.length ? '资金流水' : '审查凭证');
        button.onclick = () => context.go(report.errors.length ? 'cash-preprocess' : 'voucher-review'); line.append(button);
        const heading = view.querySelector('h2'); if (heading) heading.insertAdjacentElement('afterend', line);
      }
    } finally { running = false; }
  }
  function schedule() { if (!queued) { queued = true; setTimeout(apply, 0); } }
  root.JEUX = {
    enhance(value) {
      context = value;
      if (!observer && typeof MutationObserver !== 'undefined') { observer = new MutationObserver(schedule); observer.observe(document.body, { childList: true, subtree: true, characterData: true }); }
      apply();
    },
  };
})(typeof window !== 'undefined' ? window : globalThis);
