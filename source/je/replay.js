(function(g){
  const clean=v=>typeof v==='number'&&Number.isFinite(v)?Number(v.toPrecision(15)):
    typeof v==='string'?v.trim()||null:v??null;
  function signature(fields){return JSON.stringify(fields.map(clean));}
  function occurrences(items, identify, sourceIds=new Set()) {
    const pools=new Map(), pinned=new Map();
    const sourceKey=r=>JSON.stringify([r.source_id,r.sheet_name||r.source_sheet||'',r.source_row]);
    for(const item of items){
      const key=identify(item);
      if(item.source_row!=null&&sourceIds.has(item.source_id)){
        const location=sourceKey(item), group=pinned.get(location)||new Map();
        const matches=group.get(key)||[];
        matches.push(item);group.set(key,matches);pinned.set(location,group);
      }else{
        const pool=pools.get(key)||{items:[],next:0};pool.items.push(item);pools.set(key,pool);
      }
    }
    return (key, row)=>{
      const exact=row&&pinned.get(sourceKey(row))?.get(key)?.shift();
      if(exact)return exact;
      const pool=pools.get(key);
      return pool&&pool.next<pool.items.length?pool.items[pool.next++]:null;
    };
  }
  g.JEImportRows={signature,occurrences};
})(typeof window!=='undefined'?window:globalThis);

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

;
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

;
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

  global.JEAccountMapping = { cashKey, cashDefaults, validCashCurrency, normalizeBankMappings, mappingRows };
  if (typeof module !== 'undefined' && module.exports) module.exports = global.JEAccountMapping;
})(typeof window !== 'undefined' ? window : globalThis);

;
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
  function classifyFlow(flow, masterIdx, master, rules) {
    const ctx = rowContext(flow, masterIdx, master);
    const sorted = [...rules].filter(r => r.enabled !== false).sort((a, b) => (a.priority == null ? 100 : a.priority) - (b.priority == null ? 100 : b.priority));
    for (const rule of sorted) {
      if (!rule.match_expr) continue;
      const ruleCtx = Object.assign({}, ctx, { expression_version: rule.expression_version || 'legacy' });
      let hit;
      try { hit = F.evaluate(rule.match_expr, ruleCtx); }
      catch (e) { return Object.assign({ rule, error: `规则 ${rule.code} 匹配公式出错: ${e.message}` }, trace([flow])); }
      if (hit === 1 || hit === true) return { rule, ctx: ruleCtx };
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
      const resAcc = rule.pairing.residual_account;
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

;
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

;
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
  function shape(input) {
    if (!plain(input) || !plain(input.stores)) throw new Error('备份文件格式无效：缺少 stores');
    if (input._ver != null && ![1, 2, 3, 4].includes(input._ver)) throw new Error('不支持的备份版本：' + input._ver);
    if (input._app != null && !['je-engine', 'je-engine-db'].includes(input._app)) throw new Error('备份不属于 je-engine');
    Object.keys(input.stores).forEach(s => { if (!STORES.includes(s)) throw new Error('未知数据表：' + s); });
    const dump = clone(input);
    STORES.forEach(s => {
      if (!(s in dump.stores)) dump.stores[s] = [];
      if (!Array.isArray(dump.stores[s])) throw new Error('stores.' + s + ' 必须是数组');
      const seen = new Set();
      dump.stores[s].forEach(row => {
        if (!plain(row)) throw new Error('stores.' + s + ' 必须是记录对象');
        if (row.id != null) {
          if (!validId(row.id)) throw new Error(s + ' 的 ID 无效');
          if (seen.has(key(row.id))) throw new Error(s + ' 含重复 ID：' + row.id);
          seen.add(key(row.id));
        }
      });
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
  function voucherFlows(voucher, allFlows) {
    const stable = Array.isArray(voucher.source_ids) && voucher.source_ids.length;
    const ids = stable ? voucher.source_ids : (voucher.source_rows || []), flows = [], issues = [];
    ids.forEach(id => {
      const matches = allFlows.filter(f => key(stable ? f.id : f.row) === key(id));
      if (matches.length !== 1 || flows.includes(matches[0])) issues.push(issue('vouchers', voucher, 'ambiguous_voucher_sources', '凭证来源流水缺失、重复或有歧义', { reference: id, candidates: matches.map(f => f.id) }));
      else flows.push(matches[0]);
    });
    return { flows, issues, legacy: !stable };
  }
  function migrate(input) {
    const dump = shape(input), from = input._ver == null ? 1 : input._ver;
    const report = { from_version: from, to_version: 4, issues: [], books_created: 0, inherited: 0 };
    const before = JSON.stringify(dump); dump._app = dump._app || 'je-engine';
    if (from === 4) { validate(dump); return { dump, report, changed: before !== JSON.stringify(dump) }; }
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
  function historicalQuality(dump, row) {
    return row.reference_state === 'historical' || row.status === 'historical' || row.status === 'stale' ||
      (row.run_id != null && dump.stores.quality_runs.some(r => key(r.id) === key(row.run_id) && r.book_id === row.book_id && r.status === 'stale'));
  }
  // 在删除业务/规则数组前调用；removed 为 {flows:[ids], vouchers:[ids], ...}，省略表示该主体全量清理。
  // 任一相关变更都会使整次 fingerprint 过期，因此该主体全部运行/问题一起历史化。
  function archiveQualityRefs(dump, bookId, removed, reason = 'business_data_changed') {
    const relevant = removed == null || Object.entries(removed).some(([s, ids]) =>
      ['flows', 'vouchers', 'checkpoints', 'quality_rules', 'coa', 'bank_accounts', 'fx', 'investments'].includes(s) && Array.isArray(ids) && ids.length);
    if (!relevant) return { run_ids: [], issue_ids: [] };
    const at = new Date().toISOString(), report = { run_ids: [], issue_ids: [] };
    dump.stores.quality_issues.filter(r => r.book_id === bookId).forEach(row => {
      const snapshot = plain(row.snapshot) ? clone(row.snapshot) : {};
      if (snapshot.book_id == null) snapshot.book_id = bookId;
      const objects = Array.isArray(snapshot.objects) ? snapshot.objects : [];
      const capture = (value, field, target) => {
        if (value[field] == null) return;
        const found = dump.stores[target].find(r => key(r.id) === key(value[field]) && r.book_id === bookId);
        if (found && !objects.some(o => o.store === target && key(o.id) === key(found.id))) objects.push({ store: target, id: found.id, book_id: bookId, record: clone(found) });
      };
      [row, ...(row.source_refs || [])].forEach(value => QUALITY_REFS.forEach(([field, target]) => capture(value, field, target)));
      snapshot.objects = objects; row.snapshot = snapshot;
      row.reference_state = 'historical'; row.status = 'historical'; row.stale_at = row.stale_at || at; row.stale_reason = row.stale_reason || reason;
      report.issue_ids.push(row.id);
    });
    dump.stores.quality_runs.filter(r => r.book_id === bookId).forEach(row => {
      row.status = 'stale'; row.stale_at = row.stale_at || at; row.stale_reason = row.stale_reason || reason; report.run_ids.push(row.id);
    });
    return report;
  }
  function diagnose(dump) {
    const issues = [], books = new Set(dump.stores.books.map(b => b.id));
    SCOPED.forEach(s => dump.stores[s].forEach(r => {
      if (r.book_id == null) issues.push(issue(s, r, 'unresolved_owner', '记录尚未分配主体账套'));
      else if (!books.has(r.book_id)) issues.push(issue(s, r, 'unknown_book', 'book_id 指向不存在的主体'));
    }));
    const available = new Set(dump.stores.sources.map(s => s.id)), gaps = declaredSourceGaps(dump);
    [...SCOPED, 'batch_books'].forEach(s => dump.stores[s].forEach(r => {
      if (QUALITY.includes(s) && historicalQuality(dump, r)) return;
      const missing = new Set([r.source_id, ...(r.source_refs || []).map(x => x.source_id)].filter(id => id && !available.has(id)));
      missing.forEach(source_id => {
        const declared = gaps.has(r.book_id) && gaps.get(r.book_id).has(source_id);
        issues.push(issue(s, r, 'missing_source', declared ? '导出时已明确排除原件字节；账务可继续，原件尚未取得/验证' : '原件字节缺失，需核对来源', { source_id, severity: declared ? 'warn' : 'error' }));
      });
    }));
    dump.stores.batch_books.filter(r => r.book_id == null).forEach(r => issues.push(issue('batch_books', r, 'unresolved_owner', '批次与主体关联尚未确定')));
    dump.stores.vouchers.forEach(v => {
      const resolved = voucherFlows(v, dump.stores.flows); issues.push(...resolved.issues);
      if (resolved.flows.some(f => f.book_id !== v.book_id)) issues.push(issue('vouchers', v, 'cross_book_voucher', '凭证与来源流水归属不一致'));
    });
    return issues;
  }
  function validate(input) {
    if (input._ver !== 4) throw new Error('账套必须为 schema 4');
    const dump = shape(input);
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
    const gaps = declaredSourceGaps(dump);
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
      const historical = historicalQuality(dump, row);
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
        const resolved = voucherFlows(r, dump.stores.flows);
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
    validate(dump);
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
  const api = { version: 4, stores: STORES.slice(), scopedStores: SCOPED.slice(), purposes: PURPOSES.slice(), migrate, validate, ensure, allocateId, put, appendNew, replaceExisting, del, scope, sourceUsage, diagnose, cleanupImpact, archiveQualityRefs, clearBatch, clearBook };
  global.JEBooks = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);

;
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
      const bytes = api.bytes(record), sha256 = await digest(bytes);
      if (record.id !== sha256 || record.sha256 !== sha256 || record.size !== bytes.length) throw new Error('原件哈希或大小与内容不一致');
      return true;
    },
    archive(record) {
      // 同一内容被不同导入角色同时归档时，别名合并也必须串行。
      const work = archiveQueue.then(async () => {
        const incoming = JSON.parse(JSON.stringify(record));
        await api.verifyRecord(incoming);
        const sha256 = incoming.sha256;
        const s = store(), old = await s.get('sources', sha256);
        if (old && (old.sha256 !== sha256 || old.content_b64 !== incoming.content_b64)) throw new Error('同一原件 ID 的内容冲突');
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

;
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

;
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

;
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
    const state = O.projection(dump, id, { noSourceBytes: true });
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
  function historicalCopy(issue, dump, bookId, stale) {
    const item = copy(issue); let missing = false;
    for (const [field, store] of [['flow_id','flows'], ['voucher_id','vouchers'], ['quality_rule_id','quality_rules']]) {
      if (item[field] != null && !owned(dump, store, bookId).some(r => same(r.id, item[field]))) {
        item.snapshot = item.snapshot || {}; item.snapshot[field] = item[field]; item[field] = null; missing = true;
      }
    }
    if (item.flow_ids) { item.snapshot = item.snapshot || {}; item.snapshot.flow_ids = item.snapshot.flow_ids || item.flow_ids.slice(); item.flow_ids = item.flow_ids.filter(id => owned(dump, 'flows', bookId).some(f => same(f.id,id))); }
    const gaps = (dump.stores.meta || []).filter(m => m.key === 'source_gaps' && same(m.book_id,bookId)).flatMap(m => m.value && m.value.source_ids || []);
    if ((item.source_refs || []).some(r => r.source_id && !(dump.stores.sources || []).some(s => same(s.id,r.source_id)) && !gaps.some(id => same(id,r.source_id)))) missing = true;
    if (stale || missing) { item.status = 'historical'; item.reference_state = 'historical'; }
    item.stale = !!stale || missing; return item;
  }
  function invalidate(dump, bookIds) {
    if (!dump || !dump.stores) throw new Error('缺少候选账套 stores');
    const ids = bookIds == null ? (dump.stores.books || []).map(b => b.id) : Array.isArray(bookIds) ? bookIds : [bookIds];
    ids.forEach(id => {
      const b = (dump.stores.books || []).find(x => same(x.id, id));
      if (!b) return;
      const fp = fingerprint(dump, id), staleRuns = new Set();
      owned(dump, 'quality_runs', id).forEach(r => {
        const invalidRefs = owned(dump, 'quality_issues', id).filter(i => same(i.run_id,r.id)).some(i => historicalCopy(i,dump,id,false).stale);
        if (r.status === 'stale' || r.fingerprint !== fp || r.checker_version !== VERSION || invalidRefs) {
          if (r.status !== 'stale') r.original_status = r.status;
          r.status = 'stale'; staleRuns.add(String(r.id));
        }
      });
      if (Array.isArray(dump.stores.quality_issues)) dump.stores.quality_issues = dump.stores.quality_issues.map(i => same(i.book_id,id) ? historicalCopy(i,dump,id,staleRuns.has(String(i.run_id))) : i);
    });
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
    dump.stores.quality_issues = dump.stores.quality_issues.map(i => same(i.book_id, bookId) ? historicalCopy(i, dump, bookId, true) : i);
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

;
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
  function projection(dump, bookId, { flowsOnly = false, noSourceBytes = false } = {}) {
    const result = { book_id: bookId, bookName: ((dump.stores.books || []).find(b => same(b.id, bookId)) || {}).name || '', coa: {}, fx: {} };
    for (const key of (flowsOnly ? ['flows', 'rules', 'bank_accounts', 'investments'] : ['flows', 'checkpoints', 'rules', 'vouchers', 'bank_accounts', 'investments', 'quality_rules', 'quality_runs', 'quality_issues'])) result[key] = clone(rows(dump, key, bookId));
    rows(dump, 'coa', bookId).forEach(a => { (result.coa[a.entity] = result.coa[a.entity] || []).push(clone(a)); });
    rows(dump, 'fx', bookId).forEach(a => { result.fx[a.month + '|' + a.ccy] = clone(a.rates || []); });
    result.dailyFx=global.JEEngine.dailyCashFx(dump.stores.meta,bookId);
    result.fxNativeRounding=global.JEEngine.cashFxRounding(dump.stores.meta,bookId);
    result.rules.sort((a, b) => Number(a.priority == null ? 100 : a.priority) - Number(b.priority == null ? 100 : b.priority));
    if (flowsOnly) return result;
    result.batch_books = clone(rows(dump, 'batch_books', bookId));
    result.batches = clone((dump.stores.batches || []).filter(b => result.batch_books.some(p => same(p.batch_id, b.id))));
    result.sources = noSourceBytes ? [] : clone(dump.stores.sources || []);
    result.meta = clone(dump.stores.meta || []);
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
    const { W } = deps(), results = [], frozen = new Set((options && options.skipFlowIds || []).map(String));
    for (const id of bookIds) {
      deps().B.scope(dump, id);
      const sourceOnly=sourceOnlyIds(dump,id,options);
      const subset=Array.isArray(options?.scopedFlowIds)?new Set(options.scopedFlowIds):null;
      const state = projection(dump, id, { flowsOnly: true }), result = W.classify(state.flows.filter(f => (!subset||subset.has(String(f.id)))&&!f.historical_cash&&!sourceOnly.has(String(f.id))&&!lockedRow(f,options,dump)&&inPeriod(f,options)), state.rules, master(state));
      const held=businessHeld(dump,id,options), editable = result.flows.filter(f => !f.voucher_id && !frozen.has(String(f.id)));
      W.pairKeys(editable.filter(f=>!held.has(String(f.id))), state.rules, master(state));
      deps().B.replaceExisting(dump,'flows',editable.map(f => ({ ...f, book_id: id })));
      results.push({ book_id: id, stats: result.stats });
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
    const { B, E, W } = deps(); B.scope(dump, bookId);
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
    const { B } = deps(); B.scope(dump, bookId);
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
    const {B,Q}=deps(); B.scope(dump,bookId);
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
    for (const id of [...new Set(bookIds)]) {
      B.scope(dump, id);
      const pending=subset?[]:global.JECashPreprocess?.issues(dump,id,options)||[];
      const pendingIds=new Set(pending.map(e=>String(e.flow_id)));
      if(!subset)ensureQuality(dump, id);
      const before = projection(dump, id,{noSourceBytes:true}), blocked = new Set((deps().Q ? deps().Q.blockingFlowIds(dump, id) : []).map(String));
      pendingIds.forEach(fid=>blocked.add(fid));
      const sourceOnly=sourceOnlyIds(dump,id,options);
      const open = f => (!subset||subset.has(String(f.id)))&&!f.historical_cash&&!f.interest_transfer_reconciled&&!sourceOnly.has(String(f.id))&&!lockedRow(f,options,dump)&&inPeriod(f,options);
      const held=businessHeld(dump,id,options);
      const outsidePairKeys = new Set(before.flows.filter(f=>f.manual_pair && !inPeriod(f,options)).map(f=>f.manual_pair.key));
      const cross = new Set(before.flows.filter(f=>open(f) && f.manual_pair && outsidePairKeys.has(f.manual_pair.key)).map(f=>String(f.id)));
      cross.forEach(fid=>blocked.add(fid));
      report.businessPending+=before.flows.filter(f=>open(f)&&!f.voucher_id&&held.has(String(f.id))).length;
      classify(dump, [id], { ...options, skipFlowIds: [...blocked] });
      if (deps().Q) deps().Q.blockingFlowIds(dump, id).forEach(flowId => blocked.add(String(flowId)));
      const directlyBlocked = new Set(blocked);
      const blockedPairs = new Set(before.flows.filter(f => open(f) && !f.voucher_id && f.manual_pair && blocked.has(String(f.id))).map(f => f.manual_pair.key));
      before.flows.filter(f => open(f) && !f.voucher_id && f.manual_pair && blockedPairs.has(f.manual_pair.key)).forEach(f => blocked.add(String(f.id)));
      before.flows.filter(f => open(f) && blocked.has(String(f.id)) && !f.voucher_id).forEach(f => B.put(dump, 'flows', f));
      const state = projection(dump, id,subset?{flowsOnly:true}:{noSourceBytes:true}), data = master(state), index = E.buildMasterIndex(data);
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
      let created = 0;
      for (let voucher of result.vouchers) {
        if (!inPeriod(voucher,options) || dateLocked(voucher.date,options?.cutoffFor?.(id))) {
          errors.push(generationError({ msg: '凭证日期不在本次开放期间，未保存', flow_ids: voucher.source_ids || [] }, state, 'PERIOD_LOCKED')); continue;
        }
        if (!W.voucherBalance(voucher).balanced) {
          errors.push(generationError({ msg: '凭证借贷不平，未保存', flow_ids: voucher.source_ids || [], source_refs: voucher.source_refs || [], rule_code: voucher.rule_code }, state, 'VOUCHER_UNBALANCED')); continue;
        }
        voucher.book_id = id;
        if(global.JESummary) voucher=global.JESummary.attach(voucher,global.JESummary.bank(voucher,W.sourceFlows(voucher,openFlows)));
        voucher.id = B.put(dump, 'vouchers', voucher);
        voucher.no = 'JE-' + voucher.period + '-' + String(voucher.id).padStart(5, '0');
        B.put(dump, 'vouchers', voucher);
        for (const flow of W.sourceFlows(voucher, openFlows)) B.put(dump, 'flows', { ...flow, book_id: id, voucher_id: voucher.id, status: 'vouchered' });
        created++;
      }
      for (const skip of result.skipped) {
        const matches = openFlows.filter(f => skip.flow_id != null ? same(f.id, skip.flow_id) : same(f.row, skip.row));
        if (matches.length === 1 && !matches[0].voucher_id && !blocked.has(String(matches[0].id))) B.put(dump, 'flows', { ...matches[0], book_id: id, status: 'tiny', include: false, note: skip.reason });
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

;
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

;
/* Versioned journal summary. Free review notes and source paths are never template inputs. */
(function(g){
  'use strict';
  const VERSION=1, text=x=>x==null?'':String(x).trim(), valid=d=>g.JEEngine.validDate(d);
  const key=(a,b)=>JSON.stringify([text(a),text(b)]);
  const labels={BANK_INTEREST:'银行结息',BANK_CHARGES:'银行手续费',CUSTODY_FEE:'托管费',
    FX_TRANSFER:'换汇',INTERNAL_TRANSFER:'内部转账',DIVIDEND_INCOME:'收到股息',WITHHOLDING_TAX:'股息预扣税'};
  const investmentLabels={BUY:'买入',SELL:'卖出',MARK:'期末估值调整',OPENING:'期初持仓',
    DIV_ACCRUAL:'计提股息',DIV_SETTLED:'收到股息（核销）',DIV_INCOME:'收到股息',SPLIT:'拆股'};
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
    function bankSummary(v){
      if(v.biz_event_id){
        const r=biz.get(key(v.book_id,v.biz_event_id)), e=r?.value;
        return business(r,bookAsset(v.book_id,e?.asset_key),flows.get(key(v.book_id,e?.flow_id)),v);
      }
      return bank(v,(v.source_ids||[]).map(id=>flows.get(key(v.book_id,id))).filter(Boolean));
    }
    const investSummary=(id,v)=>investment(id,v,events.get(key(id,v.key)),bookAsset(id,v.asset));
    const preserve=v=>v.historical_import||g.JEPeriods?.isReference(d,v.book_id,v.date);
    const projected=(v,make)=>v.summary_version===VERSION&&typeof v.summary==='string'&&v.summary?
      {...v,description:v.summary,lines:(v.lines||[]).map(l=>({...l,desc:v.summary}))}:attach(v,make());
    return {bank:bankSummary,investment:investSummary,
      viewBank:v=>preserve(v)?v:projected(v,()=>bankSummary(v)),
      viewInvestment:(id,v)=>projected(v,()=>investSummary(id,v)),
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
  const api={VERSION,canonical,bank,business,investment,attach,create,investmentNumber};
  g.JESummary=api;
  if(typeof module!=='undefined'&&module.exports)module.exports=api;
})(typeof window!=='undefined'?window:globalThis);

;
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

;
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
      const available = !!(source && typeof source.content_b64 === 'string' && (!coverage || coverage.included !== false));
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
          for(const [c,value] of [[JC.voucher,jeId],[JC.line,i+1],[JC.entity,v.entity],[JC.period,v.period],[JC.currency,l.currency],[JC.desc,l.desc],[JC.project,l.project],[JC.rule,hm?'HISTORICAL_FINAL':monthly?'CUSTODY_FEE':'FX_TRANSFER'],[JC.source,rawLink.file_name+' / '+label],[JC.status,hm?'定稿历史导入':monthly?'托管费月汇总':'已核佣金']])put(journal,c,row,value);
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
          put(journal,JC.desc,row,l.desc);put(journal,JC.project,row,l.project);put(journal,JC.flow,row,source||'');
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
        put(journal, JC.desc, row, `FX 残差（配对 ${flow.date}）`, `"FX 残差（配对 "&TEXT(${fr('date')},"yyyy-mm-dd")&"）"`, 'cross'); put(journal, JC.project, row, '', '""', 'formula');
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

;
/* Investment subledger. Pure replay; the bank accounting engine is independent. */
(function (g) {
  'use strict';
  const TYPES = { OPENING:'期初持仓', BUY:'买入', SELL:'卖出', DIV_ACCRUAL:'红利计提', DIV_SETTLED:'红利到账（冲应收）',
    DIV_INCOME:'红利到账（直接确认）', MARK:'期末估值', SPLIT:'拆股（只调整数量）', REVIEW:'待确认类型' };
  const ROLES = { cost:'投资成本', fee:'交易费用', realized:'已实现投资损益', fx:'已实现汇兑损益',
    receivable:'应收股息', dividend:'股息收入', tax:'股息预扣税', fvAsset:'投资估值调整', fvPnl:'未实现投资损益' };
  // The four mappings follow the supplied Buy/Sell journal. An account must
  // actually exist in the selected book. The remaining roles need local setup.
  const DEFAULT = { cost:'1211000', fee:'5100055', realized:'6100001', fx:'6100003',
    receivable:'', dividend:'', tax:'', fvAsset:'', fvPnl:'' };
  const text = v => v == null ? '' : String(v).trim();
  const present = v => v != null && v !== '';
  const clone = v => JSON.parse(JSON.stringify(v));
  const numeric = (x, label, optional = false) => {
    if (!present(x)) { if (optional) return null; throw new Error('缺少'+label); }
    if (typeof x !== 'number' || !Number.isFinite(x)) throw new Error(label+'不是有效数字');
    return x;
  };
  const round = x => { const n = Math.round(x); if (!Number.isSafeInteger(n)) throw new Error('金额超出安全分值范围'); return n === 0 ? 0 : n; };
  const cents = x => round(x * 100);
  const units = x => { if (!Number.isFinite(x) || Math.abs(x) > 1e12) throw new Error('数量超出范围'); return Number(x.toFixed(8)); };
  const dateOK = s => g.JEEngine.validDate(s);
  const subtotal = (lines, field) => lines.reduce((sum,line) => round(sum + (line.dr_cr === 'D' ? 1 : -1) * line[field]), 0);
  const COST_POLICY = 'h2-cost-v1';
  const valuationRole = role => role==='fvAsset'||role==='fvPnl';
  const activePolicy = (book,day) => dateOK(book?.operating_start)&&dateOK(day)&&
    day>=book.operating_start&&day>='2026-07-01';
  const yearEnd = day => ['03-31','06-30','09-30','12-31'].includes(day.slice(5));
  const reportMark = (book,event,existing) => event.kind==='MARK'&&!existing&&
    activePolicy(book,event.date)&&!yearEnd(event.date);
  function rate(event, rates, usePolicy, existing) {
    const ccy = event.ccy, observed = numeric(event.rate, '原币/USD汇率', true);
    if (observed !== null && (!(observed > 0) || (ccy === 'USD' && observed !== 1))) throw new Error('原币/USD汇率无效');
    // The saved conversion remains the input for historical cost reconstruction.
    if (existing && existing.entry_mode!=='manual' && existing.fx!=null) {
      return {value:existing.fx,source:existing.fxSource,basis:existing.fxBasis};
    }
    if (observed !== null) return {value:observed,source:'流水汇率',basis:{date:event.date,ccy,method:'event'}};
    if (ccy === 'USD') return {value:1,source:'USD',basis:{date:event.date,ccy,method:'usd'}};
    let daily = rates.get(event.date+'|'+ccy);
    if (!daily && usePolicy && !existing) {
      for (const row of rates.values()) {
        if (row.ccy===ccy && row.date<event.date && row.rate>0 && (!daily || row.date>daily.date)) daily=row;
      }
    }
    if (!daily || !(daily.rate > 0)) throw new Error(usePolicy&&!existing?
      '缺少交易日及之前可用的原币/USD汇率：'+event.date+' '+ccy:
      '缺少交易日原币/USD汇率：'+event.date+' '+ccy);
    const prior=daily.date!==event.date;
    return {value:daily.rate,source:prior?'前一可用日汇率':'每日汇率',
      basis:{date:daily.date,ccy,method:prior?'previous':'daily',ref:daily.key||daily.date+'|'+ccy,
        source_id:daily.source_id||null,sheet_name:daily.sheet_name||null,source_row:daily.source_row??null,
        file_name:daily.file_name||null,manual_override:daily.manual_override===true}};
  }
  function mappings(input) {
    const coa = new Map((input.coa || []).map(r => [text(r.code), r]));
    const idx = g.JEEngine.buildMasterIndex({coa:input.coa || [],bank_accounts:input.cash || []});
    const accounts = {...DEFAULT,...(input.policy || {})};
    return {coa,idx,accounts,owner:input.book.name};
  }
  function bind(lines, config, event, anchor) {
    const {coa,idx,accounts,owner}=config;
    return lines.map(line => {
      let code;
      if (line.role === 'cash') {
        const k = idx.bankKey(owner,event.bank,event.ccy);
        if (!event.bank || idx.mappingConflictIdx.has(k) || !idx.bankIdx.has(k)) throw new Error('请维护主体＋银行/券商＋币种的 Cash 科目');
        code = idx.bankIdx.get(k).cash_code;
      } else code = line.code || accounts[line.role] ||
        (anchor && (event.kind==='SELL'||event.kind==='MARK') &&
          (line.role==='fvAsset'?anchor.assetCode:line.role==='fvPnl'?anchor.pnlCode:''));
      const account = coa.get(text(code));
      if (!account) throw new Error('请在投资凭证科目中映射“'+(ROLES[line.role] || '现金')+'”到有效科目');
      return {...line, code:text(code), account:account.name || text(code)};
    });
  }
  const balance = asset => ({asset:asset.key, ccy:asset.ccy, qty:0, costC:0,costU:0,fvC:0,fvU:0,
    realizedC:0,realizedU:0,fxU:0,divU:0,taxU:0,feeU:0, initial:null, mark:null, markValid:false, receivables:[], fvAccounts:[]});
  function valuationBalance(position,lines) {
    for (const line of lines) {
      if (!valuationRole(line.role)) continue;
      const code=line.code||'', sign=line.dr_cr==='D'?1:-1;
      let item=position.fvAccounts.find(x=>x.role===line.role&&x.code===code);
      if (!item) {
        item={role:line.role,code,c:0,u:0};
        position.fvAccounts.push(item);
      }
      item.c=round(item.c+sign*line.amount_cents);
      item.u=round(item.u+sign*line.usd_cents);
    }
  }
  function verifiedUsdCash(event, gross, commission) {
    const raw=event.raw||{};
    if (!Object.hasOwn(raw,'Broker_Net_Cash')) return null;
    const amount=raw.Broker_Net_Cash, buy=event.kind==='BUY';
    if (event.ccy!=='USD'||event.bank!=='IBKR'||!['BUY','SELL'].includes(event.kind)||
        !/^[a-f0-9]{64}$/i.test(raw.Original_SHA256||'')||raw.Original_Section!=='Trades'||
        !/^\d+$/.test(raw.Original_Locator||'')||raw.Broker_Account!==event.brokerAccount||
        !Number.isFinite(amount)||(buy?amount>=0:amount<=0)||
        !Number.isFinite(gross)||!Number.isFinite(commission)||commission<0||
        Math.abs(Math.abs(amount)-(buy?gross+commission:gross-commission))>0.010001) {
      throw Error('券商净收付与成交方向、本金、佣金或原件定位不符');
    }
    const net=cents(Math.abs(amount)), principal=cents(gross);
    const fee=buy?net-principal:principal-net;
    if (net<=0||fee<0||Math.abs(fee-cents(commission))>1) throw Error('券商净收付差额超过一分');
    return {net,fee};
  }
  function economic(p, event, rates, anchor, usePolicy, referenceMark, existing) {
    const kind=event.kind, ccy=event.ccy, lines=[], alerts=[];
    let fx=null, grossC=null, grossU=null, feeC=0, feeU=0, cashC=0, cashU=0, costOutC=0,costOutU=0, accrualKey=null;
    let deltaQty=0, valueC=null, valueU=null, wac=null;
    const post=(role, amount, usd, code)=>{
      amount=round(amount);usd=round(usd);
      if (!amount && !usd) return;
      if (amount && usd && Math.sign(amount)!==Math.sign(usd)) {
        post(role,amount,0,code);post(role,0,usd,code);return;
      }
      lines.push({ role, currency:ccy, dr_cr:(amount||usd)>0?'D':'C',amount_cents:Math.abs(amount),usd_cents:Math.abs(usd),...(code?{code}:{}) });
    };
    const spot=()=>fx||(fx=rate(event,rates,usePolicy,existing));
    const report=(amount,supplied,label)=>{
      const explicit=numeric(supplied,label,true);
      if (explicit !== null && explicit < 0) throw new Error(label+'须为非负数');
      if (explicit !== null && ccy==='USD' && cents(explicit)!==amount) throw new Error('USD 原币和报告币金额不一致：'+label);
      return explicit===null ? (amount===0?0:round(amount/spot().value)) : cents(explicit);
    };
    const qty=(label='数量')=>{
      const supplied=numeric(event.qty,label), v=units(supplied);
      if (!(v>0)) throw new Error(label+'须大于零');
      if(v!==supplied)throw new Error(label+'最多支持八位小数，请核对来源精度');
      return v;
    };
    const nonneg=(value,label)=>{const v=numeric(value,label);if (v<0) throw new Error(label+'须为非负数');return v;};
    const adjust=(c,u)=>{
      post('fvAsset',c,u);post('fvPnl',-c,-u);p.fvC=round(p.fvC+c);p.fvU=round(p.fvU+u);
    };
    const legacyBooked = existing&&existing.entry_mode!=='manual'&&existing.investmentPolicy!==COST_POLICY;
    const replayValuation=()=>{
      for (const line of existing.lines.filter(l=>valuationRole(l.role))) {
        const sign=line.dr_cr==='D'?1:-1;
        lines.push(line);
        if (line.role==='fvAsset') {
          p.fvC=round(p.fvC+sign*line.amount_cents);
          p.fvU=round(p.fvU+sign*line.usd_cents);
        }
      }
    };
    if (kind==='OPENING') {
      if (p.initial || p.qty!==0 || p.costC || p.costU) throw new Error('期初持仓须早于该标的第一笔持仓变动，且只可录入一次');
      deltaQty=qty('期初数量');p.qty=deltaQty;
      p.costC=cents(nonneg(event.gross,'期初成本原币'));p.costU=report(p.costC,event.grossUsd,'期初成本USD');
      p.initial=event.date;p.markValid=false;
      // Opening carrying value is an inherited balance, never a new period JE.
      if (event.carryOpeningFV===true) {
        if (!present(event.markValue) || !present(event.markUsd)) throw new Error('期初公允价值须同时提供原币及USD');
        valueC=cents(nonneg(event.markValue,'期初公允价值原币'));
        valueU=report(valueC,event.markUsd,'期初公允价值USD');
        p.fvC=anchor?.usdOnly&&ccy!=='USD'?0:round(valueC-p.costC);p.fvU=round(valueU-p.costU);
        p.mark={date:event.date,event:event.key,price:null,valueC,valueU,qty:p.qty};p.markValid=true;
      }
    } else if (kind==='BUY'||kind==='SELL') {
      const size=qty(), isBuy=kind==='BUY';
      if (!isBuy && size>p.qty) throw new Error('卖出超过已核对持仓；请补录期初或之前的持仓变动');
      const direct=numeric(event.gross,'成交本金',true);
      grossC=cents(direct!==null ? nonneg(direct,'成交本金') : size*nonneg(event.price,'成交单价'));
      if (isBuy && grossC<=0) throw new Error('买入本金须大于零');
      spot();grossU=report(grossC,event.grossUsd,'成交本金USD');
      const feeExact=nonneg(event.fee ?? 0,'佣金/费用');
      const brokerCash=verifiedUsdCash(event,direct??size*event.price,feeExact);
      feeC=brokerCash?.fee??cents(feeExact);
      feeU=brokerCash?feeC:report(feeC,event.feeUsd,'佣金/费用USD');
      if (brokerCash&&feeC!==cents(feeExact)) alerts.push('现金按券商净额入账，一分尾差计入本笔交易费用');
      const control=numeric(event.sourceLocal,'来源金额',true);
      if (control!==null && !event.approved) {
        const signed = cents(Math.abs(control)), net = isBuy?grossC+feeC:grossC-feeC;
        if (signed!==grossC && signed!==net) throw new Error('来源金额与成交本金/净额不符，请在清洗页确认');
      }
      const sourceUsd=numeric(event.sourceUsd,'来源报告币金额',true);
      if (sourceUsd!==null && ![grossU, isBuy?grossU+feeU:grossU-feeU].includes(cents(Math.abs(sourceUsd)))) alerts.push('来源USD与本次本金/净额不同，请核对口径');
      if (isBuy) {
        deltaQty=size;p.qty=units(p.qty+size);p.costC=round(p.costC+grossC);p.costU=round(p.costU+grossU);
        p.initial ||= event.date;
        post('cost',grossC,grossU);post('fee',feeC,feeU);post('cash',-grossC-feeC,-grossU-feeU);
        cashC=-grossC-feeC;cashU=-grossU-feeU;
      } else {
        // FH-JE-MATH08: qty() and units() already enforce 8 decimal places.
        // Parse the decimal spelling, including 1e-8. Scaling a Number first can lose units.
        const scaled=q=>{
          const [digits,exp='0']=String(q).split('e');
          const [whole,fraction='']=digits.split('.');
          return BigInt(whole+fraction)*10n**BigInt(8+Number(exp)-fraction.length);
        };
        const sold=scaled(size), held=scaled(p.qty);
        const allocate=cost=>Number((2n*BigInt(cost)*sold+held)/(2n*held));
        costOutC=allocate(p.costC);costOutU=allocate(p.costU);
        const share=size===p.qty?1:size/p.qty; // Legacy valuation adjustment only.
        wac={before_qty:p.qty,before_cost_cents:p.costC,before_usd_cents:p.costU,sold_qty:size,cost_cents:costOutC,usd_cents:costOutU};
        const gainC=round(grossC-costOutC), gainU=round(gainC/fx.value), fxGainU=round(grossU-costOutU-gainU);
        post('cash',grossC,grossU);post('cost',-costOutC,-costOutU);post('realized',-gainC,-gainU);
        post('fx',0,-fxGainU);post('fee',feeC,feeU);post('cash',-feeC,-feeU);
        if (legacyBooked) replayValuation();
        else if (!usePolicy) adjust(-round(p.fvC*share),-round(p.fvU*share));
        deltaQty=-size;p.qty=units(p.qty-size);p.costC-=costOutC;p.costU-=costOutU;
        p.realizedC=round(p.realizedC+gainC);p.realizedU=round(p.realizedU+gainU);p.fxU=round(p.fxU+fxGainU);
        cashC=grossC-feeC;cashU=grossU-feeU;
      }
      p.markValid=false;p.feeU=round(p.feeU+feeU);
    } else if (kind==='SPLIT') {
      if (!(p.qty>0)) throw new Error('拆股前没有已核对的持仓');
      const after=units(nonneg(event.qtyAfter,'拆股后数量'));if (!(after>0)) throw new Error('拆股后数量须大于零');
      if(present(event.qtyBefore)&&units(nonneg(event.qtyBefore,'拆股前数量'))!==p.qty)
        throw new Error('拆股前持仓与原件不一致，先核对前序交易');
      if(Object.hasOwn(event,'splitNumerator')||Object.hasOwn(event,'splitDenominator')){
        const n=event.splitNumerator,d=event.splitDenominator;
        if(![n,d].every(x=>Number.isSafeInteger(x)&&x>0)||units(p.qty*n/d)!==after)
          throw new Error('拆股比例与前后数量不符，不能重放');
      }
      deltaQty=units(after-p.qty);p.qty=after;p.markValid=false;
    } else if (kind==='MARK') {
      const cleanup=usePolicy&&!referenceMark&&p.qty===0;
      const total=numeric(event.markValue,'公允价值原币',true), price=numeric(event.markPrice,'估值单价',true);
      if (!cleanup && total===null && price===null) throw new Error('请填估值单价或公允价值原币');
      if (total<0 || price<0) throw new Error('估值不得为负数');
      const derived=price===null?null:cents(p.qty*price);
      valueC=total===null?(derived??0):cents(total);
      if (derived!==null && total!==null && derived!==valueC && !event.approved) throw new Error('估值单价 × 持仓数量与来源市值不同，请确认使用的总额');
      if (!p.qty && valueC!==0) throw new Error('无已核对持仓，不可登记非零估值');
      valueU=report(valueC,event.markUsd,'公允价值USD');
      if (!p.qty && valueU!==0) throw new Error('无已核对持仓，不可登记非零估值');
      if (legacyBooked) replayValuation();
      else if (!referenceMark && usePolicy) {
        for (const item of p.fvAccounts) post(item.role,-item.c,-item.u,item.code);
        p.fvC=0;p.fvU=0;
        adjust(valueC-p.costC,valueU-p.costU);
      } else if (!referenceMark) adjust(valueC-p.costC-p.fvC,valueU-p.costU-p.fvU);
      p.mark={date:event.date,event:event.key,price,valueC,valueU,qty:p.qty};p.markValid=true;
    } else if (['DIV_ACCRUAL','DIV_SETTLED','DIV_INCOME'].includes(kind)) {
      const taxC=cents(nonneg(event.tax ?? 0,'预扣税原币'));
      const stated=numeric(event.dividend,'股息金额',true);
      if (taxC && !['gross','net'].includes(event.dividendBasis)) throw new Error('有预扣税，请确认股息金额为税前或税后');
      if (stated!==null && stated<0) throw new Error('股息金额须为非负数');
      grossC=stated===null?null:cents(stated)+(event.dividendBasis==='net'?taxC:0);
      if (kind==='DIV_SETTLED') {
        const ref=text(event.dividendRef);
        const matches=p.receivables.filter(x=>!x.settled && (ref ? x.ref===ref || x.key===ref : grossC!==null&&x.amountC===grossC));
        if (matches.length!==1) throw new Error('未找到唯一应收股息，请填对应计提编号');
        const due=matches[0];accrualKey=due.key;
        if (grossC===null) throw new Error('请录入到账股息金额，不能以应收余额代替实收');
        if (due.amountC!==grossC) throw new Error('到账税前金额与应收不符，请先核对；本功能不自动部分冲销');
        spot();grossU=report(grossC,event.dividendUsd,'股息税前USD');
        const taxU=report(taxC,event.taxUsd,'预扣税USD');
        if (taxC>grossC||taxU>grossU) throw new Error('预扣税大于股息总额');
        cashC=grossC-taxC;cashU=grossU-taxU;
        post('cash',cashC,cashU);post('tax',taxC,taxU);post('receivable',-due.amountC,-due.amountU);
        post('fx',0,due.amountU-grossU);
        due.settled=true;p.fxU=round(p.fxU+grossU-due.amountU);p.taxU=round(p.taxU+taxU);
      } else {
        if (!(grossC>0)) throw new Error('股息税前金额须大于零');
        grossU=report(grossC,event.dividendUsd,'股息税前USD');
        if (kind==='DIV_ACCRUAL') {
          const ref=text(event.dividendRef)||event.key;
          if (p.receivables.some(x=>x.ref===ref)) throw new Error('股息计提编号重复');
          p.receivables.push({ref,key:event.key,amountC:grossC,amountU:grossU,settled:false});
          post('receivable',grossC,grossU);post('dividend',-grossC,-grossU);
        } else {
          const taxU=report(taxC,event.taxUsd,'预扣税USD');
          if (taxC>grossC||taxU>grossU) throw new Error('预扣税大于股息总额');
          cashC=grossC-taxC;cashU=grossU-taxU;post('cash',cashC,cashU);post('tax',taxC,taxU);post('dividend',-grossC,-grossU);
          p.taxU=round(p.taxU+taxU);
        }
        p.divU=round(p.divU+grossU);
      }
    } else throw new Error('该流水类型需先复核');
    if (subtotal(lines,'amount_cents') || subtotal(lines,'usd_cents')) throw new Error('投资凭证借贷不平');
    if (present(event.qtyCheck) && ['OPENING','BUY','SELL','SPLIT','MARK'].includes(kind) && units(event.qtyCheck)!==p.qty && !event.approved)
      throw new Error('重算数量与来源持仓数量不一致，请先核对历史或拆股');
    return {lines, fx, alerts, deltaQty,grossC,grossU,feeC,feeU,cashC,cashU,costOutC,costOutU,valueC,valueU,accrualKey,wac};
  }
  function verifiedAnchors(input,events,config) {
    const anchors=new Map(), counts=new Map(), saved=input.saved||[], book=input.book||{};
    if(!dateOK(input.anchorDate)||!dateOK(book.operating_start))return anchors;
    const preceding=new Date(book.operating_start+'T00:00:00Z');preceding.setUTCDate(preceding.getUTCDate()-1);
    if(preceding.toISOString().slice(0,10)!==input.anchorDate)return anchors;
    const sha=v=>/^[a-f0-9]{64}$/.test(text(v));
    for(const e of events)if(e.kind==='OPENING'&&e.raw?.Opening_Anchor_As_Of){
      counts.set(e.asset,1+(counts.get(e.asset)||0));
      const raw=e.raw, scope=text(raw.Opening_Scope), assetCode=text(raw.Opening_FV_Asset_Code), pnlCode=text(raw.Opening_FV_PnL_Code);
      if(e.ignored||e.date!==book.operating_start||text(raw.Opening_Anchor_As_Of)!==input.anchorDate||!e.carryOpeningFV||
        !sha(e.source_id)||!sha(raw.Original_SHA256)||!sha(raw.Opening_Holding_SHA256)||
        !text(raw.Original_File)||!text(raw.Original_Locator)||!text(raw.Opening_Holding_File)||!text(raw.Opening_Holding_Locator)||
        !['ACCOUNT','PORTFOLIO'].includes(scope)||!e.bank||(scope==='ACCOUNT')!==!!e.brokerAccount||
        !e.golden?.basis||!g.JEInvestmentData?.goldenReady(e,input)||
        !config.coa.has(assetCode)||!config.coa.has(pnlCode)||assetCode===pnlCode||
        saved.some(j=>j.asset===e.asset&&j.date<e.date))continue;
      anchors.set(e.asset,{e,assetCode,pnlCode,usdOnly:text(raw.Opening_FV_Original_Currency)==='USD_ONLY'});
    }
    for(const [asset,n] of counts)if(n!==1)anchors.delete(asset);
    return anchors;
  }
  function replay(input, cutoff) {
    if (cutoff && !dateOK(cutoff)) throw new Error('截止日期无效');
    const assets=new Map((input.assets||[]).map(a=>[a.key,a])), rates=new Map((input.fx||[]).map(r=>[r.date+'|'+r.ccy,r]));
    const positions=new Map(), stopped=new Map(), rows=[], marks=new Set(), config=mappings(input);
    const phase=e=>e.kind==='OPENING'?-1:e.kind==='MARK'?1:0;
    const events=(input.events||[]).filter(e=>!cutoff||!dateOK(e.date)||e.date<=cutoff).slice().sort((a,b)=>
      String(dateOK(a.date)?a.date:'').localeCompare(String(dateOK(b.date)?b.date:'')) || phase(a)-phase(b) ||
      (a.order||0)-(b.order||0) || String(a.key).localeCompare(String(b.key)));
    const anchors=verifiedAnchors(input,events,config);
    const book=input.book||{}, archiveDay=input.anchorDate, archiveStart=input.anchorStart;
    const archivedOpening=dateOK(archiveStart)&&dateOK(archiveDay)&&archiveStart<=archiveDay&&
      activePolicy(book,book.operating_start)&&Date.parse(book.operating_start)-Date.parse(archiveDay)===86400000;
    const unverifiedArchivedMarks=new Set();
    const saved=new Map((input.saved||[]).filter(j=>!j.manual_source_key).map(j=>[j.key,j]));
    for(const event of events) {
      const asset=assets.get(event.asset), existing=saved.get(event.key);
      const referenceMark=reportMark(input.book,event,existing);
      // A verified archive already supplies the posted opening TB. Its mark can carry
      // valuation state, but must not require a current-period posting mapping.
      const archivedMark=archivedOpening&&event.kind==='MARK'&&!existing&&dateOK(event.date)&&
        event.date>=archiveStart&&event.date<=archiveDay;
      const usePolicy=activePolicy(input.book,event.date)&&(!existing||existing.investmentPolicy===COST_POLICY);
      const row={event,asset,status:'review',issues:[],alerts:[],draft:null,effect:null,valuationReference:referenceMark||archivedMark};
      rows.push(row);
      if (event.ignored) { row.status='ignored'; continue; }
      const anchor=anchors.get(event.asset);
      if(anchor&&dateOK(event.date)&&event.date<anchor.e.date){row.status='reference';continue;}
      if(event.kind==='OPENING'&&event.raw?.Opening_Anchor_As_Of&&anchor?.e!==event){
        row.issues.push('期初持仓接续缺有效定稿、原件确认或唯一范围');stopped.set(event.asset,event.key);continue;
      }
      if (!asset) {row.issues.push('未匹配投资标的');stopped.set(event.asset,event.key);continue;}
      if (stopped.has(asset.key)) {row.issues.push('同一标的此前有待复核流水：'+stopped.get(asset.key));continue;}
      const old=positions.get(asset.key)||balance(asset), next=clone(old);
      if(!positions.has(asset.key))positions.set(asset.key,old);
      try {
        if (!dateOK(event.date)) throw new Error('交易或估值日期缺失/无效');
        if (event.settleDate && (!dateOK(event.settleDate)||event.settleDate<event.date)) throw new Error('清算日期无效或早于成交日');
        if (!/^[A-Z]{3}$/.test(event.ccy)||event.ccy!==asset.ccy) throw new Error('标的币种与流水币种不一致');
        const awaitingSettlement=event.kind!=='REVIEW'&&event.workbook_review?.sheet==='Raw IBKR'&&
          event.problem==='待券商原件补实际交收日'&&!event.settleDate;
        if (event.problem && !event.approved && !awaitingSettlement) throw new Error(event.problem);
        if (event.kind==='MARK'&&marks.has(asset.key+'|'+event.date)) throw new Error('同一主体标的在同日已有估值，须先核对重复');
        if(event.kind==='MARK'&&usePolicy&&!referenceMark&&!existing&&unverifiedArchivedMarks.has(asset.key))
          throw new Error('定稿期末估值金额尚未核实，不能生成期末估值转回。');
        const effect=economic(next,event,rates,anchor,usePolicy,referenceMark,existing);
        if (event.kind==='OPENING'&&event.carryOpeningFV) {
          next.fvAccounts=[
            {role:'fvAsset',code:anchor?.assetCode||config.accounts.fvAsset||'',c:next.fvC,u:next.fvU},
            {role:'fvPnl',code:anchor?.pnlCode||config.accounts.fvPnl||'',c:-next.fvC,u:-next.fvU},
          ];
        }
        if (event.kind==='MARK') marks.add(asset.key+'|'+event.date);
        positions.set(asset.key,next);
        row.effect={...effect, costC:next.costC-old.costC,costU:next.costU-old.costU,fvC:next.fvC-old.fvC,fvU:next.fvU-old.fvU,
          realizedC:next.realizedC-old.realizedC,realizedU:next.realizedU-old.realizedU,fxU:next.fxU-old.fxU,
          dividendU:next.divU-old.divU,taxU:next.taxU-old.taxU, qtyEnd:next.qty};
        row.alerts=effect.alerts;
        if(archivedMark){
          unverifiedArchivedMarks.delete(asset.key);
          row.status='reference';
          valuationBalance(next,effect.lines.map(l=>({...l,code:l.code||config.accounts[l.role]||''})));
          continue;
        }
        if (!effect.lines.length) {row.status='no_je'; continue;}
        try {
          const lines=bind(effect.lines,config,event,anchor);
          row.draft={key:event.key,asset:asset.key,date:event.date,kind:event.kind,fx:effect.fx?.value??null,
            fxSource:effect.fx?.source??(event.markUsd!=null||event.dividendUsd!=null?'来源报告币':null),
            ...(usePolicy?{investmentPolicy:COST_POLICY,...(effect.fx?.basis?{fxBasis:effect.fx.basis}:{})}:{}),
            accrualKey:effect.accrualKey, ...(effect.wac?{wac:effect.wac}:{}), lines,
            source_id:event.source_id||null, sheet_name:event.sheet_name||null,source_row:event.source_row??null};
          if(g.JESummary)row.draft=g.JESummary.attach(row.draft,g.JESummary.investment(input.book.id,row.draft,event,asset));
          row.status='ready';
        } catch(err) {
          row.status='mapping';row.issues.push(err.message);
        }
        valuationBalance(next,existing&&samePosting(existing,row)?existing.lines:effect.lines.map(l=>({
          ...l,code:l.code||config.accounts[l.role]||(l.role==='fvAsset'?anchor?.assetCode:anchor?.pnlCode)||'',
        })));
      } catch(err) {
        row.issues.push(err.message);
        if(archivedMark){
          row.status='reference';
          unverifiedArchivedMarks.add(asset.key);
        }else if (!referenceMark) stopped.set(asset.key,event.key);
      }
    }
    return {rows, positions:[...positions.values()].map(p=>({...p,blocked:stopped.has(p.asset)})), blocked:[...stopped.keys()]};
  }
  function samePosting(journal,row){
    if(!row?.effect)return false;
    const {event, effect}=row, economic=lines=>lines.map(l=>[l.role,l.currency,l.dr_cr,l.amount_cents,l.usd_cents]);
    return journal.asset===event.asset&&journal.date===event.date&&journal.kind===event.kind&&
      (journal.fx??null)===(effect.fx?.value??null)&&(journal.accrualKey??null)===(effect.accrualKey??null)&&
      (!effect.wac||Object.keys(effect.wac).every(k=>effect.wac[k]===journal.wac?.[k]))&&
      JSON.stringify(economic(journal.lines))===JSON.stringify(economic(effect.lines));
  }
  const api={TYPES,ROLES,DEFAULT,replay,subtotal,cents,units,samePosting,activePolicy,reportMark,verifiedUsdCash};
  g.JEInvestmentEngine=api;
  if(typeof module!=='undefined'&&module.exports)module.exports=api;
})(typeof window!=='undefined'?window:globalThis);

;
/* Typed investment records in the existing book-scoped meta/source stores. */
(function(g){
  'use strict';
  const N={asset:'inv.asset',event:'inv.event',fx:'inv.fx',policy:'inv.policy',journal:'inv.journal',import:'inv.import'};
  const text=v=>v==null?'':String(v).trim(), copy=v=>JSON.parse(JSON.stringify(v));
  const first=(...values)=>values.find(v=>v!=null&&v!=='');
  const numeric=v=>{
    if(v==null||v==='')return null;
    if(typeof v==='number')return Number.isFinite(v)?v:null;
    const s=text(v);
    if(!/^[-+]?(?:\d+(?:,\d{3})*(?:\.\d+)?|\.\d+)$/.test(s))return null;
    const n=Number(s.replace(/,/g,''));return Number.isFinite(n)?n:null;
  };
  const norm=v=>text(v).toLowerCase().replace(/[\s_\-./()（）]/g,'');
  const assetCategory=v=>{
    const key=norm(v);
    if(['primary','privateequity','directequity','unlisted','一级','一级股权','一级市场','股权','fund'].includes(key))return 'primary';
    if(['secondary','listed','二级','二级市场','二级证券','证券'].includes(key))return 'secondary';
    return null;
  };
  const abs=v=>v===null?null:Math.abs(v);
  const ordered=v=>Array.isArray(v)?v.map(ordered):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,ordered(v[k])])):v;
  const canon=v=>JSON.stringify(ordered(v));
  const dateOK=d=>g.JEEngine.validDate(d);
  const dateLocked=(day,cutoff)=>!!cutoff&&(!dateOK(day)||day<=cutoff);
  function requireOpen(day,id,options){
    const cutoff=options?.cutoffFor?.(id);
    if(dateLocked(day,cutoff))throw new Error('已锁账至 '+cutoff+'（含当日），请使用有效的开放期间日期');
  }
  function parseDate(value,X,date1904){
    if(value==null||value==='')return '';
    if(typeof value==='number'){
      const d=X.SSF.parse_date_code(value,{date1904});return d?formatDate(d.y,d.m,d.d):'';
    }
    const s=text(value);
    let m=/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T].*)?$/.exec(s);
    if(m)return formatDate(m[1],m[2],m[3]);
    m=/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
    return m?formatDate(m[3],m[2],m[1]):'';
  }
  function formatDate(y,m,d){
    const s=[String(y).padStart(4,'0'),String(m).padStart(2,'0'),String(d).padStart(2,'0')].join('-');
    return dateOK(s)?s:'';
  }
  function assetId(ccy,ticker,bbg,market){
    const id=text(bbg).toUpperCase()||[text(ticker).toUpperCase(),text(market).toUpperCase()].filter(Boolean).join('@');
    return /^[A-Z]{3}$/.test(ccy)&&id?ccy+'|'+id:'';
  }
  const enumKind=(raw,sub)=>{
    const t=norm(raw), s=norm(sub);
    if(['buy','买入'].includes(t))return 'BUY';
    if(['sell','卖出'].includes(t))return 'SELL';
    if(['opening','期初持仓','期初'].includes(t))return 'OPENING';
    if(['split','拆股'].includes(t))return 'SPLIT';
    if(['fvupdate','mark','navasat','期末估值','公允价值'].includes(t))return 'MARK';
    if(['divaccrual','红利计提','股息计提'].includes(t))return 'DIV_ACCRUAL';
    if(['divsettled','红利到账冲应收'].includes(t))return 'DIV_SETTLED';
    if(['divincome','红利到账直接确认'].includes(t))return 'DIV_INCOME';
    if(['cashdividend','现金股息','现金红利'].includes(t)){
      if(s==='accrual')return 'DIV_ACCRUAL';
      if(s==='settled')return 'DIV_SETTLED';
      if(s==='income')return 'DIV_INCOME';
    }
    return 'REVIEW';
  };
  function model(get){
    const ccy=text(get('CCY','Currency','币种')).toUpperCase();
    const ticker=text(get('Ticker','Symbol','证券代码')), bbg=text(get('BBG_ID','Identifier - BBG','标的标识'));
    const explicit=text(get('Market','Exchange','市场')), market=explicit||(/\s([A-Z]{2})\s+(?:Equity|Index)$/i.exec(bbg)||[])[1]||'';
    const name=text(get('Security_Name','Security Name','Investment','标的名称'));
    const classification=text(get('Investment_Type','Investment type','资产类型','标的类型'));
    const category=assetCategory(classification)||'secondary';
    return {key:assetId(ccy,ticker||name,bbg,market),ticker,bbg,market,name:name||ticker||bbg,ccy,category,
      classification,country:text(get('Country','国家地区')),sector:text(get('Sector','行业')),level:text(get('Level','估值层级')),
      method:text(get('Valuation methodology','估值方法'))};
  }
  // Keep these field aliases and locator grammar in sync with tools/investment_control.py.
  const ACCOUNT_FIELDS=['Broker_Account','券商账户','资金账号','Account_ID','投资者代码','股东代码'];
  const EXEC_FIELDS=['Exec_ID','Execution_ID','Broker_Trade_ID'];
  const REF_FIELDS=['Trade_ID','Transaction_ID','成交编号','交易编号','Source_ID','来源记录ID'];
  const BANK_FIELDS=['Bank','Broker','Summary_Broker','Broker_Source','银行/券商','银行','券商'];
  const rawField=(raw,...keys)=>{
    const fields=new Map(Object.entries(raw||{}).map(([k,v])=>[norm(k),text(v)]));
    return keys.map(k=>fields.get(norm(k))).find(Boolean)||'';
  };
  const accountOf=e=>text(e.brokerAccount)||rawField(e.raw,...ACCOUNT_FIELDS);
  function tradeOf(e){
    const saved=text(e.tradeId), exec=rawField(e.raw,...EXEC_FIELDS);
    const ref=rawField(e.raw,...REF_FIELDS);
    // Older imports gave Trade_ID precedence. Recover the explicit execution ID from their raw fields.
    return exec&&(!saved||saved===ref)?exec:saved||exec||ref||text(e.sourceKey);
  }
  const bankOf=e=>(text(e.bank)||rawField(e.raw,...BANK_FIELDS)).toUpperCase();
  const isExecution=e=>['BUY','SELL'].includes(e.kind);
  const ordinal=s=>s.replace(/^0+(?=[0-9])/, '');
  const spaces=s=>s.replace(/\s+/g,' ').trim();
  const label=s=>spaces(s).toLowerCase();
  const legOf=e=>{
    const leg=rawField(e.raw,'Original_Leg_ID');
    const m=/^(?:leg[ :#-]*|分腿[ :#-]*)?([0-9]+)$/i.exec(leg);
    return m?ordinal(m[1]):leg;
  };
  const pageAt=/^(?:pdf\s*)?(?:pages?|p\.?|第)\s*[:#]?\s*([0-9]+)(?:\s*页)?(?=$|[\s:;,，；/|])/i;
  const lineAt=/^(?:(?:pymupdf\s+)?(?:extracted\s+|text\s+)?)?(?:(?:rows?|lines?|r|l)\.?\s*[:#]?\s*)?([0-9]+)(?:\s*[-–—]\s*[0-9]+)?$/i;
  const afterPage=s=>s.replace(/^[\s:;,，；/|]+/,'');
  const originalLocation=e=>[
    rawField(e.raw,'Original_File'),
    rawField(e.raw,'Original_Section','Original_Worksheet','Original_Sheet','Original_Page'),
    rawField(e.raw,'Original_Locator','Original_Row')
  ];
  function originParts(e){
    const r=e?.raw, [,displaySection,locator]=originalLocation(e||{});
    const sha=rawField(r,'Original_SHA256').toLowerCase();
    if(!/^[a-f0-9]{64}$/.test(sha)||!locator)return null;
    const worksheet=rawField(r,'Original_Worksheet','Original_Sheet'), display=locator;
    const page=pageAt.exec(display), pageField=rawField(r,'Original_Page');
    const sectionPage=pageAt.exec(displaySection)||pageAt.exec(worksheet);
    const pageNo=page?.[1]||(/^[0-9]+$/.test(pageField)?pageField:pageAt.exec(pageField)?.[1])||sectionPage?.[1];
    const cell=/^(?:(.+)!\s*)?(?:\$?[a-z]{1,3}\$?([0-9]+))(?:\s*:\s*\$?[a-z]{1,3}\$?[0-9]+)?$/i.exec(display);
    const sheetRow=/^(.+)!\s*(.+)$/.exec(display);
    const sheetName=s=>s.trim().replace(/^'(.*)'$/,'$1').replace(/''/g,"'").toLowerCase();
    let position;
    if(pageNo){
      const detail=page?afterPage(display.slice(page[0].length)):display;
      if(!detail)return null; // A page by itself does not identify a trade.
      const line=lineAt.exec(detail);
      position=['pdf:'+ordinal(pageNo),line?'row:'+ordinal(line[1]):'label:'+spaces(detail)];
    }else{
      const line=lineAt.exec(sheetRow?.[2]||display);
      const row=line?.[1]||cell?.[2];
      const sheet=sheetName(sheetRow?.[1]||worksheet||displaySection);
      if(!sheet)return null;
      position=['sheet:'+sheet,row?'row:'+ordinal(row):'label:'+spaces(display)];
    }
    return {sha,section:label(displaySection),locator,leg:rawField(r,'Original_Leg_ID'),position};
  }
  const originKey=p=>p?JSON.stringify([p.sha,...p.position]):'';
  const compatible=(a,b)=>!a||!b||a===b;
  const originOverlap=(a,b)=>compatible(accountOf(a),accountOf(b))&&compatible(legOf(a),legOf(b));
  const tradeKey=e=>bankOf(e)&&accountOf(e)&&tradeOf(e)?'TRADE:'+JSON.stringify([bankOf(e),accountOf(e),tradeOf(e)]):'';
  const transportKey=(source,sheet,row)=>source&&sheet&&row?JSON.stringify([source,sheet,row]):'';
  const addIndex=(map,key,value)=>{if(key){if(!map.has(key))map.set(key,[]);map.get(key).push(value);}};
  const TRADE_ELEMENTS={
    entity:{label:'主体',tier:'complete'},
    broker:{label:'券商或券商账户',tier:'complete'},
    security:{label:'证券标识',tier:'blocking'},
    security_id:{label:'完整证券标识（BBG_ID 或 代码加市场）',tier:'complete'},
    direction:{label:'买卖方向',tier:'blocking'},
    trade_date:{label:'交易日',tier:'blocking'},
    settle_date:{label:'交收日',tier:'complete'},
    quantity:{label:'数量',tier:'blocking'},
    amount:{label:'可核价格或成交金额',tier:'blocking'},
    currency:{label:'币种',tier:'blocking'},
    costs:{label:'明确费用或净额',tier:'complete'},
    trace:{label:'成交编号或原件定位',tier:'complete'},
    execution:{label:'买卖金额或日期待核',tier:'complete'},
    instrument:{label:'外汇、期权或期货须使用对应类别',tier:'blocking'}
  };
  const gap=(code,tier)=>({code,label:TRADE_ELEMENTS[code].label,tier:tier||TRADE_ELEMENTS[code].tier});
  function verifiedOptionExpiry(r,raw,contract) {
    const m=contract.match(/^[A-Z0-9.]+ ([0-9]{2})([A-Z]{3})([0-9]{2}) /);
    const months='JAN FEB MAR APR MAY JUN JUL AUG SEP OCT NOV DEC'.split(' ');
    const month=m?months.indexOf(m[2])+1:0;
    const expiry=month?'20'+m[3]+'-'+String(month).padStart(2,'0')+'-'+m[1]:'';
    const code=rawField(raw,'Option_Statement_Code').split(';');
    return r.kind==='SELL' && !r.settleDate && dateOK(expiry) && r.date===expiry &&
      rawField(raw,'Option_Event')==='EXPIRY' && rawField(raw,'Original_Section')==='Trades' &&
      code.includes('C') && code.includes('Ep') && r.price===0 && r.gross===0 && r.fee===0 &&
      r.sourceLocal===0 && numeric(rawField(raw,'Option_Premium_Quote'))===0 &&
      numeric(rawField(raw,'Original_Signed_Net_Cash'))===0;
  }
  function validListedOption(r, asset, raw) {
    const contract=rawField(raw,'Option_Contract');
    const account=accountOf(r);
    const quote=numeric(rawField(raw,'Option_Premium_Quote'));
    const multiplier=numeric(rawField(raw,'Option_Multiplier'));
    const direction=rawField(raw,'Option_Open_Close');
    const toCents=g.JEEngine.toCents;
    return rawField(raw,'AssetClass')==='Equity and Index Options' &&
      bankOf(r)==='IBKR' && /^U[0-9]+$/.test(account) && asset?.ccy==='USD' &&
      /^[A-Z0-9.]+ [0-9]{2}[A-Z]{3}[0-9]{2} [0-9]+(?:\.[0-9]+)? [CP]$/.test(contract) &&
      asset.key==='USD|'+contract+'@IBKR:'+account && asset.ticker===contract &&
      direction===(r.kind==='BUY'?'O':'C') && multiplier===100 &&
      Number.isSafeInteger(r.qty) && r.qty>0 && (verifiedOptionExpiry(r,raw,contract) ||
        quote>0 && r.price>0 && r.gross>0 && r.sourceLocal>0 &&
        toCents(r.price)===toCents(quote*multiplier) &&
        toCents(r.gross)===toCents(r.qty*quote*multiplier)) &&
      !!originParts(r) && !!originalLocation(r)[0];
  }
  // A broker execution is registrable only with a computable security, direction, trade date, quantity and amount.
  // Advisory elements (broker account, settlement date, explicit fees, traceability) are required by the clean package policy.
  function tradeGaps(r,{strict=false}={}){
    if(!r)return [];
    if(r.kind==='REVIEW')return [gap('direction','complete')];
    if(r.kind!=='BUY'&&r.kind!=='SELL')return [];
    const gaps=[], a=r.asset||{}, raw=r.raw||{};
    const expiry=verifiedOptionExpiry(r,raw,rawField(raw,'Option_Contract')) && validListedOption(r,a,raw);
    const classes=['AssetClass','Asset_Class','Asset_Category','Investment_Type','资产类别','投资类型'].map(k=>rawField(raw,k));
    classes.push(rawField(raw,'Original_Section','Original_Worksheet','Original_Sheet'));
    if((classes.some(x=>/(?:^|[\s/])(?:opt|options?|forex|futures?|fx|cash)(?:$|[\s/])|期权|期货|换汇/u.test(text(x).toLowerCase())) ||
        rawField(raw,'Option_Contract')) && !validListedOption(r,a,raw))
      gaps.push(gap('instrument'));
    if(!/^[A-Z]{3}$/.test(a.ccy||''))gaps.push(gap('currency'));
    else if(!a.key)gaps.push(gap('security'));
    else if(a.category==='secondary'&&!a.bbg&&!(a.ticker&&a.market))gaps.push(gap('security_id'));
    if(!dateOK(r.date))gaps.push(gap('trade_date'));
    if(!(r.qty>0))gaps.push(gap('quantity'));
    if(!expiry&&!(r.price>0)&&!(r.gross>0)&&!(r.sourceLocal>0))gaps.push(gap('amount'));
    if(strict?!(bankOf(r)&&accountOf(r)):(!r.broker&&!accountOf(r)&&!bankOf(r)))gaps.push(gap('broker'));
    if(!expiry&&!r.settleDate&&!strict)gaps.push(gap('settle_date'));
    if(r.fee==null&&(strict||r.sourceLocal==null))gaps.push(gap('costs'));
    if(strict&&!expiry&&!(r.price>0||r.gross>0)&&!gaps.some(x=>x.code==='amount'))gaps.push(gap('amount'));
    const imported=r.import_match==='business_fields'&&r.source_id&&r.sheet_name&&Number.isSafeInteger(r.source_row);
    if((strict&&!text(r.source_id))||!imported&&!(strict?tradeKey(r):tradeOf(r))&&!(originParts(r)&&(!strict||originalLocation(r)[0])))
      gaps.push(gap('trace'));
    const awaitingSettlement=r.workbook_review?.sheet==='Raw IBKR'&&!r.settleDate&&r.problem==='待券商原件补实际交收日';
    if(strict&&r.problem&&!awaitingSettlement)gaps.push({...gap('execution'),label:r.problem});
    else if(strict&&r.fee!=null&&(r.price>0||r.gross>0)){
      const toCents=g.JEEngine.toCents,gross=toCents(r.gross??r.qty*r.price),fee=toCents(r.fee);
      const quoted=r.price==null?null:toCents(r.qty*r.price);
      let brokerCash;
      try { brokerCash=g.JEInvestmentEngine.verifiedUsdCash(r,r.gross??r.qty*r.price,r.fee); }
      catch(error) { gaps.push({...gap('execution'),label:error.message}); }
      const net=brokerCash?.net??(r.kind==='BUY'?gross+fee:gross-fee);
      const originalPrice=['Traded_Price','Price','成交单价'].map(key=>raw[key]).find(value=>text(value));
      if(originalPrice!=null&&numeric(String(originalPrice).replace(/,/g,''))!==r.price)
        gaps.push({...gap('execution'),label:'成交单价与券商原件不一致'});
      if(!Number.isSafeInteger(gross)||gross<=0||r.price!=null&&(!(r.price>0)||!Number.isSafeInteger(quoted)||
          r.gross!=null&&Math.abs(quoted-gross)>1))
        gaps.push({...gap('execution'),label:'成交单价×数量与本金不一致'});
      else if(!Number.isSafeInteger(fee)||fee<0||!Number.isSafeInteger(net)||!(net>0)||
          r.sourceLocal!=null&&toCents(r.sourceLocal)!==net)
        gaps.push({...gap('execution'),label:'券商净额与成交本金及费用不一致'});
    }
    return gaps;
  }
  function operationalSourceGaps(book,e,asset) {
    if(!book?.operating_start||e?.ignored||!['BUY','SELL','REVIEW'].includes(e?.kind)||
       (e.date&&e.date<book.operating_start))return [];
    return tradeGaps({...e,asset},{strict:true});
  }
  // Stable identity of a broker execution: original trade id, else original file position (sha + section + row + leg).
  function eventIdentity(r){
    if(r.kind==='MARK')return '';
    const trade=tradeKey(r), leg=isExecution(r)?legOf(r):'';
    if(trade)return leg?trade.slice(0,-1)+','+JSON.stringify(leg)+']':trade;
    if(tradeOf(r))return 'TRADE:'+tradeOf(r);
    const p=originParts(r);
    return p?'ORIGIN:'+[p.sha,p.section,p.locator,p.leg].join('|'):'';
  }
  function storedIdentity(e){
    if(e.kind==='MARK')return '';
    if(e.identity)return e.identity;
    return eventIdentity(e);
  }
  function payloadOf(e,assetKey){
    const p=k=>e&&e[k]!==undefined&&e[k]!==null?e[k]:null;
    const key=assetKey||(typeof e.asset==='string'?e.asset:(e.asset&&e.asset.key)||null);
    return JSON.stringify([p('kind'),p('date'),p('settleDate'),key,p('ccy'),bankOf(e),accountOf(e),p('qty'),p('price'),p('gross'),p('fee'),p('sourceLocal'),p('sourceUsd')]);
  }
  function parse(buffer, mode, X=g.XLSX){
    if(!X)throw new Error('缺少Excel读取组件');
    const wb=X.read(buffer,{type:'array',raw:true,codepage:65001,cellDates:false,cellFormula:false});
    const wanted={trades:['unifiedtrades','ttradeledger','投资流水','tradeledger'],marks:['估值','投资估值','fairvalue','nav','ttradeledger'],
      fx:['每日汇率','汇率','fx','rates'],assets:['投资标的','标的','assets','investmentassets']}[mode];
    if(!wanted)throw new Error('未知投资导入用途');
    const sheetName=wanted.map(key=>wb.SheetNames.find(s=>norm(s)===key)).find(Boolean)||(wb.SheetNames.length===1?wb.SheetNames[0]:null);
    if(!sheetName)throw new Error('未找到对应工作表，请选择标准流水或下载模板');
    const sheet=wb.Sheets[sheetName], range=X.utils.decode_range(sheet['!ref']||'A1');
    if(range.e.r-range.s.r>49999||range.e.c-range.s.c>125)throw new Error('工作表范围过大，请将有效数据另存为导入模板');
    const rows=X.utils.sheet_to_json(sheet,{header:1,raw:true,defval:null,blankrows:true}), p1904=!!wb.Workbook?.WBProps?.date1904;
    // Formatted cells keep identifiers as written: leading zeros are never stripped from account and trade numbers.
    const shown=mode==='trades'?X.utils.sheet_to_json(sheet,{header:1,raw:false,defval:null,blankrows:true}):rows;
    const dateHeaders=['Movement_Date','Trade_Date','Valuation_Date','NAV as at','Date','日期','交易日期','估值日期'];
    const index=rows.slice(0,14).findIndex(row=>{
      const heads=new Set(row.map(norm));
      if(mode==='assets')return ['标的名称','Security_Name','Investment'].some(h=>heads.has(norm(h)))&&['CCY','Currency','币种'].some(h=>heads.has(norm(h)));
      return dateHeaders.some(h=>heads.has(norm(h)))&&
        (mode==='fx'?['CCY','Currency','币种'].some(h=>heads.has(norm(h))) :
          ['Ticker','BBG_ID','标的名称','Security_Name','标的标识','Investment'].some(h=>heads.has(norm(h))));
    });
    if(index<0)throw new Error(mode==='fx'?'汇率导入需要日期、币种和原币/USD汇率列':'未识别投资数据表头，请使用模板');
    const heads=rows[index].map(text), seen=new Set();
    heads.filter(Boolean).forEach(h=>{const n=norm(h);if(seen.has(n))throw new Error('表头重复：'+h);seen.add(n);});
    if(mode==='trades'&&!['movementtype','tradetype','交易类型'].some(k=>seen.has(k)))throw new Error('缺少 Movement_Type / 交易类型列');
    const records=[];
    const evidence=new Map(), evidenceSheet=mode==='trades'&&norm(sheetName)==='unifiedtrades'&&wb.Sheets['Unified Evidence'];
    const evidenceFields=/^(?:Original_[A-Za-z0-9_]+|Broker_[A-Za-z0-9_]+|Currency_Source_[A-Za-z0-9_]+|Raw_Currency|AssetClass)$/;
    if(evidenceSheet){
      for(const entry of X.utils.sheet_to_json(evidenceSheet,{raw:true,defval:null})){
        const id=text(entry.Source_ID);
        if(!id||evidence.has(id))throw Error('Unified Evidence 的 Source_ID 缺失或重复');
        evidence.set(id,Object.fromEntries(Object.entries(entry).filter(([key,value])=>
          key!=='Broker_Account'&&evidenceFields.test(key)&&value!=null&&text(value)!=='')));
      }
    }
    rows.slice(index+1).forEach((row,i)=>{
      if(!row.some(v=>v!==null&&text(v)!==''))return;
      const raw=Object.fromEntries(heads.flatMap((h,j)=>h&&row[j]!=null?[[h,row[j]]]:[]));
      for(const [key,value] of Object.entries(evidence.get(text(raw.Source_ID))||{})){
        if(!Object.hasOwn(raw,key))raw[key]=value;
      }
      const mapped=Object.fromEntries(Object.entries(raw).map(([k,v])=>[norm(k),v]));
      const get=(...keys)=>first(...keys.map(k=>mapped[norm(k)]));
      const shownRow=mode==='trades'?(shown[index+1+i]||[]):[];
      const idText=(...names)=>{
        for(const n of names){
          const j=heads.findIndex(h=>h&&norm(h)===norm(n));
          if(j>=0&&shownRow[j]!=null&&text(shownRow[j])!=='')return text(shownRow[j]);
        }
        return '';
      };
      const source_row=range.s.r+index+i+2, owner=text(get('Sub_Account','Sub Account','Entity','主体','账套主体'));
      if(mode==='assets'){
        const asset=model(get), category=assetCategory(asset.classification);
        const problem=!text(get('Security_Name','Security Name','Investment','标的名称'))||!asset.key||!category?
          '需要标的名称、三位币种和一级股权/二级证券类型':
          category==='secondary'&&!asset.bbg&&!(asset.ticker&&asset.market)?'二级证券请填写 BBG_ID 或证券代码与市场':'';
        records.push({owner,source_row,asset,problem});return;
      }
      const explicitMovement=get(...dateHeaders);
      const date=parseDate(explicitMovement,X,p1904) ||
        (mode==='trades'&&norm(sheetName)==='unifiedtrades'&&!text(explicitMovement)?
          parseDate(get('Settlement_Date','清算日期','交收日'),X,p1904):'');
      if(mode==='fx'){
        const ccy=text(get('CCY','Currency','币种')).toUpperCase(), rate=numeric(get('FX_CCY_per_USD','Rate','FX','原币/USD汇率','汇率'));
        records.push({owner,source_row,date,ccy,rate,problem:!date||!/^[A-Z]{3}$/.test(ccy)||!(rate>0)||(ccy==='USD'&&rate!==1)?'日期、币种或汇率无效':''});
        return;
      }
      const asset=model(get), rawType=text(get('Movement_Type','Trade_Type','交易类型')), subtype=text(get('Dividend_SubType','股息子类'));
      const kind=mode==='marks'?'MARK':enumKind(rawType,subtype);
      if(mode==='marks'&&rawType&&enumKind(rawType,subtype)!=='MARK')return; // ledger sheet used solely for valuation
      const qtyRaw=numeric(get('Quantity','Qty','数量')), qtyCheck=numeric(get('Quantity_Balance','持仓数量'));
      const fee=numeric(get('Fee_CCY','佣金费用')), commission=numeric(get('Commission','Commission_CCY_Source','佣金')), expense=numeric(get('Expense','Expense_CCY_Source','费用'));
      const dividend=numeric(get('Dividend_CCY','股息原币')), tax=numeric(get('Withholding_Tax_CCY','预扣税原币'));
      const rawBank=rawField(raw,...BANK_FIELDS);
      const brokerAccount=idText(...ACCOUNT_FIELDS);
      const tradeId=idText(...EXEC_FIELDS,...REF_FIELDS);
      const settleRaw=get('Settlement_Date','清算日期','交收日');
      const markPrice=numeric(get('Market_Price_per_Share','NAV_Price','估值单价','净值单价'));
      const markValue=numeric(get('Market_Value_CCY','Fair_Value_CCY','公允价值原币','估值总额原币'));
      const markUsd=numeric(get('Market_Value_USD','Fair_Value_USD','公允价值USD','估值总额USD'));
      const carryOpeningFV=kind==='OPENING'&&/^(1|true|yes)$/i.test(text(get('Carry_Opening_FV')));
      const explicitGross=numeric(get('Gross_CCY','成交本金原币','期初成本原币'));
      const eqCost=numeric(get('Equity_Cost'));
      const amount=numeric(get('Total_Consideration_CCY'));
      const basis=text(get('Dividend_Basis','股息口径')).toLowerCase();
      const price=numeric(get('Traded_Price','Price','成交单价'));
      const splitTop=get('Split_Numerator','拆股新股数'),splitBottom=get('Split_Denominator','拆股旧股数');
      const splitNums=[numeric(splitTop),numeric(splitBottom)], qtyBefore=numeric(get('Quantity_Before','拆股前持仓数量'));
      let problem='';
      if(!asset.key||!asset.name)problem='标的或币种缺失';
      else if(mode==='trades'&&norm(sheetName)==='unifiedtrades'&&!date)problem='请填写有效交易日，或提供原件明确列示的交收日';
      else if(kind==='REVIEW')problem='请确认流水类型：'+(rawType||'未填');
      else if((kind==='BUY'&&qtyRaw<0)||(kind==='BUY'&&amount<0)||(kind==='SELL'&&numeric(get('Proceeds_CCY'))<0))problem='来源方向或净收款异常，须确认';
      else if(['BUY','SELL'].includes(kind)&&fee===null&&commission!==null&&expense!==null&&Math.round(commission*100)!==Math.round(expense*100))problem='佣金与费用列不同，须确认采用的合计费用';
      else if(settleRaw&&!parseDate(settleRaw,X,p1904))problem='来源清算日期无效';
      else if(settleRaw&&date&&parseDate(settleRaw,X,p1904)<date)problem='交收日早于成交日，请核对原件';
      else if(kind==='SPLIT'&&(splitTop!=null||splitBottom!=null)&&!splitNums.every(n=>Number.isSafeInteger(n)&&n>0))
        problem='拆股比例须同时提供有效的新股数和旧股数';
      const entry={owner,asset,source_row,raw,sourceKey:text(get('Source_ID','来源记录ID')),kind,rawType,subtype,
        date,settleDate:parseDate(settleRaw,X,p1904),ccy:asset.ccy,bank:rawBank,brokerAccount,tradeId,qty:abs(qtyRaw),qtyAfter:kind==='SPLIT'?qtyCheck:null,
        ...(kind==='SPLIT'&&(splitTop!=null||splitBottom!=null)?{splitNumerator:splitNums[0],splitDenominator:splitNums[1]}:{}),
        ...(kind==='SPLIT'&&qtyBefore!=null?{qtyBefore}:{}),
        qtyCheck,price,gross:first(explicitGross,kind==='OPENING'?abs(eqCost):null)??null,
        grossUsd:numeric(get('Gross_USD','成交本金USD','期初成本USD')),
        sourceLocal:kind==='BUY'?amount:kind==='SELL'?numeric(get('Proceeds_CCY')):null,
        sourceUsd:kind==='BUY'?numeric(get('Total_Consideration_USD')):kind==='SELL'?numeric(get('Proceeds_USD')):null,
        fee:first(fee,commission,expense)??null,feeUsd:numeric(get('Fee_USD','佣金费用USD')),
        markPrice,markValue,markUsd,...(carryOpeningFV?{carryOpeningFV}:{}),dividend:abs(dividend),
        dividendUsd:numeric(get('Gross_Dividend_USD','股息税前USD'))??(!tax?abs(numeric(get('Dividend_USD'))):null),
        tax:abs(tax),taxUsd:abs(numeric(get('Withholding_Tax_USD','预扣税USD'))),
        dividendBasis:['gross','税前'].includes(basis)?'gross':['net','税后'].includes(basis)?'net':'',
        dividendRef:text(get('Dividend_Ref','计提编号')),rate:numeric(get('FX_CCY_per_USD','原币/USD汇率','FX','FX Rate')),
        note:text(get('Remark','说明','备注')),problem,approved:false,ignored:false};
      entry.gaps=tradeGaps(entry);
      entry.identity=eventIdentity(entry);
      records.push(entry);
    });
    if(!records.length)throw new Error('没有可导入的记录');
    return {mode,sheetName,records};
  }
  const scoped=(d,id,type)=>d.stores.meta.filter(r=>r.book_id===id&&r.key===N[type]);
  const bookOf=(d,id)=>d.stores.books.find(b=>b.id===id);
  const values=(d,id,type)=>scoped(d,id,type).map(r=>({...copy(r.value),_trace:r._trace||null}));
  function put(d,id,type,value,prior){
    if(!bookOf(d,id))throw new Error('请选择有效主体账套');
    const previous=prior||scoped(d,id,type).find(r=>r.value.key===value.key);
    const row={...previous,book_id:id,key:N[type],value:copy(value)};
    if(value.source_id)row.source_id=value.source_id;
    return g.JEBooks.put(d,'meta',row);
  }
  function input(d,id){
    const book=bookOf(d,id);if(!book)throw new Error('请选择单一主体账套');
    const archive=d.stores.meta.find(m=>m.book_id===id&&m.key==='historical_opening_tb')?.value;
    const anchorDate=archive?.archive_mode==='source_final'&&archive.status==='verified'&&
      archive.archive_period?.end===archive.reference_date&&archive.source_id?archive.reference_date:'';
    return {book,assets:values(d,id,'asset'),events:values(d,id,'event'),fx:values(d,id,'fx'),
      policy:scoped(d,id,'policy')[0]?.value?.accounts||{},
      coa:d.stores.coa.filter(r=>r.book_id===id),cash:d.stores.bank_accounts.filter(r=>r.book_id===id),
      saved:values(d,id,'journal'),imports:values(d,id,'import'),anchorDate,anchorStart:anchorDate?archive.archive_period.start:''};
  }
  function resolveAsset(incoming,known){
    if(known.has(incoming.key))return [known.get(incoming.key)];
    const up=v=>text(v).toUpperCase(), bbg=up(incoming.bbg), ticker=up(incoming.ticker), market=up(incoming.market);
    const candidates=[...known.values()].filter(a=>a.ccy===incoming.ccy);
    if(bbg){
      const exact=candidates.filter(a=>up(a.bbg)===bbg);
      if(exact.length)return exact;
    }
    return candidates.filter(a=>(!bbg||!a.bbg)&&(!market||!a.market||market===up(a.market))&&
      (ticker?ticker===up(a.ticker):up(incoming.name)===up(a.name)));
  }
  function importSignature(e,asset){
    const r=e.raw||{};
    const fields=['kind','date','settleDate','ccy','qty','qtyBefore','qtyAfter','qtyCheck','splitNumerator','splitDenominator',
      'price','gross','grossUsd','fee','feeUsd','rate','sourceLocal','sourceUsd','markPrice','markValue','markUsd',
      'dividend','dividendUsd','dividendBasis','dividendRef','tax','taxUsd','note','carryOpeningFV'];
    const option=['Option_Contract','Option_Open_Close','Option_Statement_Code','Option_Event'];
    const cash=['Option_Multiplier','Option_Premium_Quote','Broker_Net_Cash'];
    return g.JEImportRows.signature([asset,bankOf(e),accountOf(e),...fields.map(k=>e[k]),
      ...option.map(k=>r[k]),...cash.map(k=>numeric(r[k]))]);
  }
  function plan(d,prepared,active,options={}){
    const {cutoffFor}=options||{};
    const fallback=bookOf(d,active), maps=new Map(), indexes=new Map(), assets=new Map(), rows=[], newest=new Map();
    const books=new Map(d.stores.books.map(b=>[b.name,b])), isAsset=prepared.mode==='assets', isFx=prepared.mode==='fx';
    for(const {book_id,value:j} of (isAsset||isFx?[]:d.stores.meta.filter(r=>r.key===N.journal))){
      const id=book_id+'\x00'+j.asset;
      if(!newest.has(id)||j.date>newest.get(id))newest.set(id,j.date);
    }
    const comparison=options.compareRows&&prepared.mode==='trades'&&options.comparison;
    if(comparison&&!comparison.investments){
      comparison.investments=g.JEImportRows.occurrences(
        scoped(options.comparisonBase,active,'event').map(x=>x.value),e=>importSignature(e,e.asset),comparison.tradeSources);
    }
    for(const r of prepared.records){
      const name=r.owner||fallback?.name;
      if(!name){rows.push({r,name:'',status:'error',message:'请选择主体或填写 Sub_Account'});continue;}
      const book=books.get(name);
      const cutoff=book&&cutoffFor?.(book.id);
      if(!isAsset&&dateLocked(r.date,cutoff)){
        rows.push({r,name,status:'locked',message:'已锁账至 '+cutoff+'（含当日），历史或日期无效记录未导入'});continue;
      }
      const complete=options?.brokerTradePolicy==='complete'||!!g.JEPeriods?.operatingScope(book)?.start;
      const isTrade=!isAsset&&!isFx&&['BUY','SELL','REVIEW'].includes(r.kind);
      const gaps=isTrade?tradeGaps(r,{strict:complete}).concat(complete&&!r.owner?[gap('entity')]:[]):[];
      const blocking=gaps.filter(x=>x.tier==='blocking'||complete);
      const advisory=gaps.filter(x=>x.tier!=='blocking'&&!complete);
      if(isTrade&&blocking.length){
        rows.push({r,name,status:'quarantine',gaps:blocking,
          message:'要素缺失，未登记为投资流水：'+blocking.map(x=>x.label).join('、')});
        continue;
      }
      let asset=r.asset;
      if(isFx||isAsset?r.problem:!asset.key){rows.push({r,name,status:'error',message:r.problem||'标的无效'});continue;}
      if(!isFx){
        if(!assets.has(name))assets.set(name,new Map((book?scoped(d,book.id,'asset'):[]).map(x=>[x.value.key,x.value])));
        const known=assets.get(name), candidates=resolveAsset(asset,known);
        if(candidates.length>1||(!candidates.length&&prepared.mode==='marks')){
          rows.push({r,name,status:'error',message:candidates.length?'标的匹配不唯一，请补充市场或 BBG_ID':'当前主体未找到该估值标的，请先维护标的或导入历史持仓'});
          continue;
        }
        if(isAsset){
          const old=candidates[0];
          if(old){
            const fields=['ticker','bbg','market','name','ccy','category','country','sector','level','method'];
            const same=fields.every(k=>!text(asset[k])||text(asset[k]).toLowerCase()===text(old[k]).toLowerCase());
            rows.push({r,name,key:old.key,status:same?'duplicate':'error',message:same?'已存在相同标的':'同一标的已有不同资料，保留原值；请到投资标的页核对'});
          }else{
            known.set(asset.key,asset);
            rows.push({r,name,key:asset.key,asset,status:'add',message:''});
          }
          continue;
        }
        asset=candidates[0]||asset;
      }
      const identity=isFx?'':eventIdentity(r);
      const key=isFx?r.date+'|'+r.ccy:((tradeKey(r)?identity:'')||r.sourceKey||prepared.source.id+':'+prepared.sheetName+':'+r.source_row);
      const mapKey=name+'\x00'+(isFx?'fx':'event');
      if(!maps.has(mapKey))maps.set(mapKey,new Map((book?scoped(d,book.id,isFx?'fx':'event'):[]).map(x=>[x.value.key,x.value])));
      const known=maps.get(mapKey);
      if(!isFx&&!indexes.has(mapKey)){
        const index={trade:new Map(),transport:new Map(),origin:new Map(),other:new Map()};
        for(const [k,e] of known){
          const hit={key:k,value:e};
          if(isExecution(e)){
            addIndex(index.trade,tradeKey(e),hit);
            addIndex(index.transport,transportKey(e.source_id,e.sheet_name,e.source_row),hit);
          }else addIndex(index.other,storedIdentity(e),hit);
          addIndex(index.origin,originKey(originParts(e)),hit);
        }
        indexes.set(mapKey,index);
      }
      const idx=indexes.get(mapKey), execution=isExecution(r);
      const transport=execution?transportKey(prepared.source.id,prepared.sheetName,r.source_row):'';
      const trade=execution?tradeKey(r):'', origin=isFx?'':originKey(originParts(r));
      const hits=execution?(idx.trade.get(trade)||[]).filter(x=>compatible(legOf(x.value),legOf(r))):
        (idx?.other.get(identity)||[]);
      const transportHits=idx?.transport.get(transport)||[];
      const originHits=(idx?.origin.get(origin)||[]).filter(x=>originOverlap(x.value,r));
      const matches=new Map();
      if(known.has(key))matches.set(key,known.get(key));
      for(const hit of [...hits,...transportHits,...originHits])matches.set(hit.key,hit.value);
      const firstMatch=matches.entries().next().value;
      const [hitKey,old]=firstMatch||[];
      if(old){
        // An exact transport row can be replayed even if legacy data already contains overlapping identities.
        const exactTransport=transportHits.some(x=>canon(x.value.raw)===canon(r.raw));
        const same=exactTransport||!comparison&&[...matches.values()].every(e=>isFx?e.rate===r.rate:
          compatible(tradeOf(e),tradeOf(r))&&compatible(legOf(e),legOf(r))&&
          ((canon(e.raw)===canon(r.raw))||payloadOf(e)===payloadOf(r,asset.key)));
        const other=originHits[0]?.value;
        rows.push({r,name,key:hitKey,status:same?'duplicate':'error',message:same?'已导入同一记录':
          other?'同一原件位置已关联第 '+other.source_row+' 行的另一条记录：'+originalLocation(r).join(' / ')+'。保留原值。':
          '相同编号或日期/币种已有不同内容，保留原值'});
        continue;
      }
      const posted=isFx?null:newest.get(book?.id+'\x00'+asset.key);
      if(posted&&(!r.date||r.date<=posted)){
        rows.push({r,name,key,status:'error',message:'该标的同日或以后已有凭证。请备份并清理受影响日期的凭证后再导入'});
        continue;
      }
      const value=isFx?r:{...r,asset:asset.key};
      known.set(key,value);
      if(idx){
        const hit={key,value};
        if(execution){
          addIndex(idx.trade,trade,hit);
          addIndex(idx.transport,transport,hit);
        }else addIndex(idx.other,identity,hit);
        addIndex(idx.origin,origin,hit);
      }
      if(!isFx)assets.get(name).set(asset.key,asset);
      rows.push({r,name,key,asset,status:'add',gaps:advisory,
        message:isFx?'':r.problem||(!r.date?'日期缺失/无效，待清洗':'')});
    }
    return rows;
  }
  function apply(d,prepared,active,options,planned){
    const rows=planned||plan(d,prepared,active,options), selected=rows.filter(x=>x.status==='add');
    if(!selected.length)throw new Error('没有新增记录；请核对重复或冲突');
    const source=prepared.source, old=d.stores.sources.find(s=>s.id===source.id);
    if(old&&old.content_b64!==source.content_b64)throw new Error('相同原件 SHA 的内容冲突');
    g.JEBooks.put(d,'sources',old?{...old,names:[...new Set([...(old.names||[]),old.name,source.name])],roles:[...new Set([...(old.roles||[]),'investment'])]}:source);
    const groups=new Map();
    selected.forEach(x=>{if(!groups.has(x.name))groups.set(x.name,[]);groups.get(x.name).push(x);});
    for(const [name,group] of groups){
      const book=g.JEBooks.ensure(d,name,g.JEDefaultRules.DEFAULT_RULES);g.JEQuality.ensure(d,book.id);
      let order=scoped(d,book.id,'event').reduce((n,r)=>Math.max(n,r.value.order||0),0);
      const assets=new Set(scoped(d,book.id,'asset').map(r=>r.value.key));
      const additions=[];
      const add=(type,value)=>additions.push(['meta',{book_id:book.id,key:N[type],value,...(value.source_id?{source_id:value.source_id}:{})}]);
      for(const {r,key,asset} of group){
        const link={source_id:source.id,sheet_name:prepared.sheetName,source_row:r.source_row,file_name:source.name};
        if(prepared.mode==='fx')add('fx',{key,date:r.date,ccy:r.ccy,rate:r.rate,...link});
        else if(prepared.mode==='assets')add('asset',{...asset,...link});
        else{
          if(!assets.has(asset.key)){add('asset',asset);assets.add(asset.key);}
          const {owner,asset:_inputAsset,...rest}=r;
          add('event',{...rest,asset:asset.key,key,order:++order,...link,...(options?.compareRows?{import_match:'business_fields'}:{})});
        }
      }
      g.JEBooks.appendNew(d,additions);
      put(d,book.id,'import',{key:source.id+'|'+prepared.mode+'|'+String(Date.now()),source_id:source.id,file_name:source.name,
        sheet_name:prepared.sheetName,mode:prepared.mode,count:group.length,at:new Date().toISOString()});
    }
    return {added:selected.length,review:selected.filter(x=>x.message).length,duplicates:rows.filter(x=>x.status==='duplicate').length,
      errors:rows.filter(x=>x.status==='error').length,locked:rows.filter(x=>x.status==='locked').length,
      quarantined:rows.filter(x=>x.status==='quarantine').length};
  }
  function saveAsset(d,id,a,oldKey){
    if(!a.name||!['primary','secondary'].includes(a.category)||!/^[A-Z]{3}$/.test(a.ccy))throw new Error('请填标的名称、类型和有效币种');
    const old=scoped(d,id,'asset').find(r=>r.value.key===oldKey);
    if(old&&old.value.ccy!==a.ccy&&scoped(d,id,'event').some(r=>r.value.asset===oldKey))throw new Error('已有流水的标的不可修改币种');
    const key=old?old.value.key:assetId(a.ccy,a.ticker||a.name,a.bbg,a.market);
    const identity=assetId(a.ccy,a.ticker||a.name,a.bbg,a.market);
    if(!identity||scoped(d,id,'asset').some(r=>r!==old&&(r.value.key===key||assetId(r.value.ccy,r.value.ticker||r.value.name,r.value.bbg,r.value.market)===identity)))
      throw new Error('标的标识无效或重复');
    put(d,id,'asset',{...(old?.value||{}),...a,key},old);
  }
  function canCorrectUnpostedBuyFee(config,before,after){
    if(!before||!after||before.kind!=='BUY'||before.ignored||before.approved||
      !g.JEInvestmentEngine.activePolicy(config.book,before.date)||!originParts(before))return false;
    const allowed=new Set(['fee','sourceLocal','reviewNote','golden','_trace']);
    const frozen=e=>Object.fromEntries(Object.entries(e).filter(([key])=>!allowed.has(key)));
    if(canon(frozen(before))!==canon(frozen(after)))return false;
    const posted=config.saved.filter(j=>j.asset===before.asset);
    if(!posted.some(j=>j.date===before.date)||posted.some(j=>j.key===before.key||j.date>before.date))return false;
    const cents=g.JEEngine.toCents;
    if(![before.fee,after.fee,after.gross,after.sourceLocal].every(Number.isFinite)||after.fee<0)return false;
    const correction=Math.abs(cents(after.fee)-cents(before.fee))===1&&text(after.reviewNote)&&
      cents(after.sourceLocal)===cents(after.gross)+cents(after.fee)&&(!after.golden||goldenReady(after));
    const confirmation=before.fee===after.fee&&before.sourceLocal===after.sourceLocal&&before.reviewNote===after.reviewNote&&
      canon(before.golden)!==canon(after.golden)&&!!after.golden&&goldenReady(after);
    if(!correction&&!confirmation)return false;
    const engine=g.JEInvestmentEngine;
    const checked=engine.replay({...config,events:config.events.map(e=>e.key===after.key?after:e)},before.date);
    const projected=new Map(checked.rows.map(row=>[row.event.key,row]));
    return projected.get(after.key)?.status==='ready'&&posted.every(j=>engine.samePosting(j,projected.get(j.key)));
  }
  function saveEvent(d,id,event,options){
    const prior=scoped(d,id,'event').find(r=>r.value.key===event.key);
    if(!prior&&event.key)throw new Error('记录不存在或已变化，请重新打开');
    const before=prior?.value||event;
    requireOpen(before.date,id,options);
    requireOpen(event.date,id,options);
    if((!dateOK(event.date)&&!(event.ignored&&event.date===''))||!g.JEInvestmentEngine.TYPES[event.kind]||!/^[A-Z]{3}$/.test(event.ccy))throw new Error('请核对日期、类型与币种');
    if((event.approved||event.ignored)&&!text(event.reviewNote))throw new Error('确认差异或排除须填写复核说明');
    if(!scoped(d,id,'asset').some(r=>r.value.key===event.asset&&r.value.ccy===event.ccy))throw new Error('请选择同币种的投资标的');
    const posted=scoped(d,id,'journal').some(r=>r.value.entry_mode!=='manual'&&[before.asset,event.asset].includes(r.value.asset)&&
      (!dateOK(before.date)||!dateOK(event.date)||r.value.date>=before.date||r.value.date>=event.date));
    if(posted&&(!prior||!canCorrectUnpostedBuyFee(input(d,id),before,{...before,...event})))
      throw new Error('已有该标的相关投资凭证。请先备份并清理投资凭证，再修改影响成本的流水');
    if(!prior){
      const order=scoped(d,id,'event').reduce((n,r)=>Math.max(n,r.value.order),0)+1;
      return put(d,id,'event',{...event,key:'MANUAL-'+g.JEBooks.allocateId(d,'meta')+'-'+Date.now(),order,raw:{},source_row:1});
    }
    put(d,id,'event',{...before,...event,key:before.key,order:before.order,raw:before.raw,source_id:before.source_id,
      source_row:before.source_row,sheet_name:before.sheet_name,file_name:before.file_name},prior);
  }
  function saveFx(d,id,r,oldKey,options){
    if(!dateOK(r.date)||!/^[A-Z]{3}$/.test(r.ccy)||!(r.rate>0)||!Number.isFinite(r.rate)||(r.ccy==='USD'&&r.rate!==1))throw new Error('日期、币种或原币/USD汇率无效');
    const key=r.date+'|'+r.ccy, prev=scoped(d,id,'fx').find(m=>m.value.key===oldKey);
    if(prev)requireOpen(prev.value.date,id,options);
    requireOpen(r.date,id,options);
    if(key!==oldKey&&scoped(d,id,'fx').some(m=>m.value.key===key))throw new Error('同一日期与币种已有汇率');
    const changed=prev&&(prev.value.key!==key||prev.value.rate!==r.rate);
    put(d,id,'fx',{...(prev?.value||{}),...r,key,...(changed?{manual_override:true}:{})},prev);
  }
  function savePolicy(d,id,accounts){
    const codes=new Set(d.stores.coa.filter(r=>r.book_id===id).map(r=>String(r.code)));
    const map=Object.fromEntries(Object.keys(g.JEInvestmentEngine.ROLES).map(role=>[role,text(accounts[role])]));
    if(Object.values(map).some(code=>code&&!codes.has(code)))throw new Error('请选择当前主体存在的科目');
    put(d,id,'policy',{key:'policy',accounts:map});
  }
  function generation(d,id,cutoff,applyChanges=false,onlyDay=true,options){
    if(!dateOK(cutoff))throw new Error('请选择有效的凭证日期');
    if(applyChanges)requireOpen(cutoff,id,options);
    const lockDay=options?.cutoffFor?.(id);
    const inRange = date => (!onlyDay||date===cutoff)&&(!options?.fromDate||date>=options.fromDate);
    const config=input(d,id), result=g.JEInvestmentEngine.replay(config,cutoff);
    const saved=new Map(config.saved.filter(j=>!j.manual_source_key).map(j=>[j.key,j])), invalid=new Set(), issues=[], ready=[];
    let matched=0, manual=config.saved.filter(j=>j.manual_source_key&&j.date<=cutoff&&inRange(j.date)).length;
    const projection=new Map(result.rows.map(r=>[r.event.key,r])), future=new Set([...saved.values()].filter(j=>j.date>cutoff).map(j=>j.asset));
    for(const j of saved.values()){
      if(cutoff&&j.date>cutoff)continue;
      const row=projection.get(j.key);
      if(j.entry_mode==='manual'&&inRange(j.date))manual++;
      if(!g.JEInvestmentEngine.samePosting(j,row)){
        if(j.entry_mode==='manual')continue;
        invalid.add(j.asset);
        issues.push({event:row?.event||j,reason:j.entry_mode==='manual'?
          '已保留手工凭证；分录和流水重算不同，后续凭证待复核。':
          '既有投资凭证与当前重算不同，复核后再受控重制。'});
      } else if(j.entry_mode!=='manual'&&inRange(j.date))matched++;
    }
    const awaiting=new Set(), unpostedBasis=new Set(), activeAssets=new Set(result.rows.filter(r=>inRange(r.event.date)).map(r=>r.event.asset));
    const missingTrade=new Map();
    const assets=new Map(config.assets.map(a=>[a.key,a])), book=bookOf(d,id);
    for(const row of result.rows){
      if(row.status==='reference'||row.valuationReference)continue;
      // A later incomplete transaction cannot invalidate the earlier, verified cost chain.
      // Earlier replay failures already block subsequent rows for that asset.
      if(row.status==='mapping'&&inRange(row.event.date)&&!saved.has(row.event.key))invalid.add(row.event.asset);
      const gaps=!saved.has(row.event.key)?operationalSourceGaps(book,row.event,assets.get(row.event.asset)):[];
      if(gaps.length){
        awaiting.add(row.event.asset);
        if(activeAssets.has(row.event.asset))issues.push({event:row.event,reason:'券商成交来源待核：'+gaps.map(x=>x.label).join('、')});
        continue;
      }
      if(!row.event.ignored&&!goldenReady(row.event,config)){
        awaiting.add(row.event.asset);
        if(activeAssets.has(row.event.asset))issues.push({event:row.event,reason:'待确认 Golden Source；请核对原件、期初及金额后确认'});
      }
      if(row.issues.length&&activeAssets.has(row.event.asset))issues.push({event:row.event,reason:row.issues.join('；')});
      const e=row.event;
      if(e.kind==='MARK'&&g.JEInvestmentEngine.activePolicy(book,e.date)&&unpostedBasis.has(e.asset)&&!saved.has(e.key)&&inRange(e.date)){
        issues.push({event:e,reason:'有未入账的前序买卖或期末估值，请先生成相关凭证。'});
        continue;
      }
      // The replay is sorted by trade date and execution order, even for one-day generation.
      if(e.kind==='SELL'&&row.status==='ready'&&inRange(e.date)&&!saved.has(e.key)&&missingTrade.has(e.asset)){
        const prior=missingTrade.get(e.asset);
        issues.push({event:e,reason:'前序'+(prior.kind==='BUY'?'买入':'卖出')+'未制证，无法结转成本。请先生成 '+prior.date+' 的凭证（'+prior.key+'）。'});
        continue;
      }
      if(row.status==='ready'&&inRange(e.date)&&!saved.has(e.key)&&goldenReady(e,config)){
        if(awaiting.has(e.asset))issues.push({event:e,reason:'同一标的有前序流水缺有效来源确认，请先处理前序流水。'});
        else if(invalid.has(e.asset))issues.push({event:e,reason:'同一标的成本链有未通过的流水或既有凭证差异，请查看该标的制证检查。'});
      }
      if(row.status==='ready'&&!awaiting.has(row.event.asset)&&!dateLocked(row.event.date,lockDay)&&inRange(row.event.date)&&!invalid.has(row.event.asset)&&!saved.has(row.event.key)){
        if(future.has(row.event.asset))issues.push({event:row.event,reason:'同一标的已有较晚日期的投资凭证，不能回插生成；请先核对后续凭证。'});
        else {
          const duplicate=g.JEDividendBridge?.conflict(d,id,'investment',row.draft);
          if(duplicate)issues.push({event:row.event,reason:'分红凭证与另一台账有重叠：'+duplicate.reason+' · '+duplicate.b});
          else ready.push(row.draft);
        }
      }
      if((['BUY','SELL'].includes(e.kind)||e.kind==='MARK'&&row.effect?.lines.length)&&
         g.JEInvestmentEngine.activePolicy(book,e.date)&&!e.ignored&&!saved.has(e.key)&&ready.at(-1)?.key!==e.key)
        unpostedBasis.add(e.asset);
      // Opening balances and historical reference trades carry cost without current journals.
      if((e.kind==='BUY'||e.kind==='SELL')&&row.effect?.lines.length&&!saved.has(e.key)&&
         ready.at(-1)?.key!==e.key&&!missingTrade.has(e.asset)&&
         !(book.operating_start&&e.date<book.operating_start)&&
         !(config.anchorStart&&e.date>=config.anchorStart&&e.date<=config.anchorDate))
        missingTrade.set(e.asset,e);
    }
    if(applyChanges)ready.forEach(j=>put(d,id,'journal',{...j,saved_at:new Date().toISOString()}));
    return {...result,ready,issues,existing:config.saved.length,matched,manual};
  }
  function goldenFields(e) {
    return Object.keys(e).filter(k=>!['golden','_trace','tradeEvidence'].includes(k)).sort().map(k=>[k,e[k]]);
  }
  function goldenBasis(e) {
    return JSON.stringify(['investment-source-v2',goldenFields(e)]);
  }
  function goldenReady(e) {
    if (!rawField(e.raw,'Original_SHA256')) return true;
    const s=e.golden;
    if (typeof s?.reason!=='string'||s.reason.length>500||
        typeof s.basis!=='string'||[...s.basis].length>150000) return false;
    try {
      const basis=JSON.parse(s.basis);
      if (!Array.isArray(basis)) return false;
      const fields=basis.length===2&&basis[0]==='investment-source-v2'?basis[1]:
        basis.length===3&&Array.isArray(basis[0])&&Array.isArray(basis[1])&&
          (basis[2]===null||typeof basis[2]==='number')?basis[0]:null;
      return canon(fields)===canon(goldenFields(e));
    } catch (_) {return false;}
  }
  function archivedBasis(d,id,row){
    if(row?.status!=='mapping'||row?.event?.kind!=='MARK'||!row.effect)return false;
    const archive=d.stores.meta.find(m=>m.book_id===id&&m.key==='historical_opening_tb'&&
      m.value?.archive_mode==='source_final'&&m.value?.status==='verified')?.value?.archive_period;
    return !!archive&&row.event.date>=archive.start&&row.event.date<=archive.end;
  }
  function checkGolden(d,id,config,event,stamp,archiveBasis){
    if(!event||stamp.reason.length>500||!/^[a-f0-9]{64}$/i.test(rawField(event.raw,'Original_SHA256'))||
       !(isExecution(event)?originParts(event)&&originalLocation(event)[0]:originalLocation(event).every(Boolean))||event.ignored)
      throw new Error('原件追溯或复核依据不完整');
    const gaps=operationalSourceGaps(config.book,event,config.assets.find(a=>a.key===event.asset));
    if(gaps.length)throw new Error('券商成交来源待核：'+gaps.map(x=>x.label).join('、'));
    const key=event.key;
    const checked=event.kind==='OPENING'&&event.raw?.Opening_Anchor_As_Of?
      {...config,events:config.events.map(e=>e.key===key?{...e,golden:stamp}:e)}:config;
    const res=g.JEInvestmentEngine.replay(checked,event.date), row=res.rows.find(x=>x.event.key===key);
    if(!row||!['ready','no_je'].includes(row.status)&&!(archiveBasis&&archivedBasis(d,id,row)))
      throw new Error(row?.issues.join('；')||'请先完成投资流水清洗');
  }
  function confirmGolden(d,id,key,reason,options) {
    const config=input(d,id), event=config.events.find(x=>x.key===key);
    const stamp={basis:event?goldenBasis(event):'',confirmed_at:new Date().toISOString(),reason:text(reason)};
    checkGolden(d,id,config,event,stamp,options?.archiveBasis);
    const {_trace,...value}=event;
    return saveEvent(d,id,{...value,golden:stamp},options);
  }
  function clearJournals(d,id,from,options){
    if(!dateOK(from))throw new Error('请选择清理投资凭证的起始日期');
    requireOpen(from,id,options);
    const rows=scoped(d,id,'journal').filter(r=>r.value.date>=from);
    rows.forEach(r=>g.JEBooks.del(d,'meta',r.id));return rows.length;
  }
  const api={N,parse,parseDate,numeric,model,plan,apply,input,saveAsset,saveEvent,saveFx,savePolicy,generation,clearJournals,scoped,
    confirmGolden,checkGolden,goldenBasis,goldenReady,originalLocation,archivedBasis,tradeGaps,operationalSourceGaps,canCorrectUnpostedBuyFee,eventIdentity,storedIdentity,originParts,payloadOf,TRADE_ELEMENTS};
  g.JEInvestmentData=api;if(typeof module!=='undefined'&&module.exports)module.exports=api;
})(typeof window!=='undefined'?window:globalThis);

;
/* Confirmed business records and the bank journal they generate. Amounts are integer cents. */
(function(g){
  'use strict';
  const KEY='biz.event', TYPES=['dividend','expense'], KINDS=['opening','accrual','settlement','withholding'];
  const text=x=>String(x??'').trim(), eq=(a,b)=>a!=null&&b!=null&&String(a)===String(b);
  const same=(a,b)=>text(a).toLocaleLowerCase()===text(b).toLocaleLowerCase();
  const entries=(d,bid)=>d.stores.meta.filter(r=>r.key===KEY&&(bid==null||r.book_id===bid));
  const journals=(d,bid)=>d.stores.vouchers.filter(r=>r.biz_event_id&&(bid==null||r.book_id===bid));
  const owner=(d,f)=>entries(d,f.book_id).find(r=>eq(r.value.flow_id,f.id));
  const eventFor=(d,id,bid)=>entries(d,bid).find(r=>r.id===id);
  const journalFor=(d,id,bid)=>journals(d,bid).find(r=>r.biz_event_id===id);
  const cashKind=kind=>kind==='settlement'||kind==='withholding';
  const isTaxFlow=f=>Number(f?.amount)<0&&(f.cash_preprocess?.selection?.type==='dividend_tax'||
    /withhold|\bwht\b|预扣税|代扣/i.test([f.rule_code,f.rule_override,f.account_name,f.description].join(' ')));
  const sameAsset=(a,b)=>a.asset_key&&b.asset_key?a.asset_key===b.asset_key:same(a.subject,b.subject);
  function dates(d,r){
    const e=r?.value;if(!e)return {};
    const pay=e.kind==='withholding'?eventFor(d,e.receipt_id,r.book_id)?.value:e.kind==='settlement'?e:null;
    const a=pay?.target?eventFor(d,pay.target,r.book_id)?.value:null;
    const taxDates=e.kind==='settlement'&&r.id?entries(d,r.book_id).filter(x=>x.value.receipt_id===r.id).map(x=>x.value.date):[];
    return {accrual:pay?(a?.date||pay.date):cashKind(e.kind)?null:e.date,receipt:pay?.date||null,
      withholding:e.kind==='withholding'?e.date:pay?.tax_cents?pay.date:[...new Set(taxDates)].sort().join('、')||null,
      opening:a?.kind==='opening'||e.kind==='opening'};
  }
  const hint=f=>{
    const P=g.JECashPreprocess, type=P?.typeFor(f);
    if(isTaxFlow(f)&&!['investment','broker_allocation','transfer','fx','interest'].includes(type))return 'dividend';
    if(['investment','broker_allocation','transfer','fx','interest'].includes(type))return 'bank';
    if(P?.managed(f)) {
      const route=P.decisionFor(f)?.route;
      if(route&&route!=='business') return 'bank';
      if(type==='fee'&&Number(f.amount)<0&&f.rule_code!=='BANK_CHARGES'&&f.account_name!=='Bank Charges')return 'expense';
      if(type==='dividend_tax'&&Number(f.amount)>0)return 'dividend';
      return 'bank';
    }
    const s=[f.rule_code,f.account_name,f.description].join(' ');return Number(f.amount)>0&&/dividend|股息|分红/i.test(s)?'dividend':Number(f.amount)<0&&!/BANK_CHARGES|^Bank Charges$/i.test(f.rule_code||f.account_name||'')&&/fees?|charges?|费用|管理费|手续费|托管费/i.test(s)?'expense':'bank';};
  function must(ok,msg){if(!ok)throw new Error(msg);}
  function cents(x){must(Number.isSafeInteger(x)&&x>=0,'金额必须为非负整数分');return x;}
  const proportion=(u,c,total)=>{const n=BigInt(cents(u))*BigInt(cents(c)),d=BigInt(total);return cents(Number((n*2n+d)/(2n*d)));};
  function canUse(r,x,vouchers){
    return r.id!==x.id&&r.book_id===x.book_id&&r.value.category===x.value.category&&
      ['opening','accrual'].includes(r.value.kind)&&r.value.date<=x.value.date&&r.value.ccy===x.value.ccy&&
      sameAsset(r.value,x.value)&&(r.value.kind==='opening'||vouchers.some(v=>v.biz_event_id===r.id));
  }
  function remaining(r,vouchers){
    const related=vouchers.filter(v=>v.biz_basis?.target===r.id);
    const c=r.value.amount_cents-related.reduce((s,v)=>s+v.biz_basis.applied_cents,0);
    const u=r.value.usd_cents-related.reduce((s,v)=>s+v.biz_basis.applied_usd,0);
    return {c,u,last:related.reduce((s,v)=>v.date>s?v.date:s,'')};
  }
  function investmentHints(d,bid,object,ccy,date){
    if(!text(object)||!g.JEInvestmentData)return [];
    const p=g.JEInvestmentData.input(d,bid), keys=new Set(p.assets.filter(a=>[a.key,a.ticker,a.bbg,a.name].some(s=>same(s,object))&&a.ccy===ccy).map(a=>a.key));
    const paid=new Set(p.saved.filter(j=>j.kind==='DIV_SETTLED'&&j.date<=date).map(j=>j.accrualKey));
    return p.saved.filter(j=>j.kind==='DIV_ACCRUAL'&&j.date<=date&&keys.has(j.asset)&&!paid.has(j.key));
  }
  // A source-final JE is a review clue. It does not establish an amount still open.
  function finalDividendHints(d,bid,flow,object=''){
    if(!flow||flow.book_id!==bid||hint(flow)!=='dividend'||!g.JEEngine.validDate(flow.date))return [];
    const generic=new Set('the from for of cash credit dividend dividends accrual accruals receivable income withholding tax bank broker ibkr interactive goldman sachs gs jpm jp morgan limited ltd company corp corporation inc plc cmn class adr equity public li ordinary shares stock as at'.split(' '));
    const words=value=>(text(value).normalize('NFKC').toLowerCase().match(/[a-z0-9]+|[\u3400-\u9fff]+/g)||[])
      .filter(x=>x.length>=2&&!generic.has(x)&&!/^(20\d\d|\d+[hq][12])$/.test(x));
    const typed=words(object), subject=new Set(typed.length?typed:words([flow.project,flow.description].join(' ')));
    const match=(w,against)=>w.length>0&&w.every(x=>against.has(x));
    const broker=value=>{
      const s=text(value).toLowerCase().replace(/\./g,'');
      if(/\b(ibkr|interactive brokers)\b/.test(s))return 'IBKR';
      if(/\b(jpm|jp ?morgan)\b/.test(s))return 'JPM';
      if(/\b(gs|goldman sachs)\b/.test(s))return 'GS';
      if(/\bubs\b/.test(s))return 'UBS';
      return '';
    };
    const flowBroker=broker(flow.bank);
    return d.stores.vouchers.flatMap(v=>{
      const origin=v.historical_import;
      if(v.book_id!==bid||origin?.kind!=='final-je'||!origin.original_file||!origin.original_sheet||v.date>flow.date)return [];
      return (v.lines||[]).flatMap(l=>{
        const desc=text(l.desc), p=words(l.project), short=desc.match(/[-:：]\s*([A-Z0-9.]{2,12})\s*$/i);
        const isAccrual=/accru(?:al|als|e|ed)|计提|應收|应收/i.test(desc), isDividend=/dividend|股息|分红|股利/i.test(desc);
        if(!isAccrual||!isDividend||/revers|settle|冲回|冲销|沖銷/i.test(desc)||l.dr_cr!=='D'||!(l.usd_cents>0)||
           !Number.isInteger(l.historical_source_row)||!(/receiv|应收|應收/i.test(l.account||'')||/receiv|应收|應收/i.test(desc)))return [];
        const priorBroker=broker([desc,l.project].join(' '));
        if(priorBroker&&flowBroker&&priorBroker!==flowBroker)return [];
        const matched=match(p,subject)||p.length>=3&&p.filter(x=>subject.has(x)).length>=Math.max(2,Math.ceil(p.length*0.6))||
          !!short&&match(words(short[1]),subject)||typed.length>0&&match(typed,new Set(p));
        if(!matched)return [];
        return [{voucher:v.no||String(v.id),date:l.historical_value_date||v.date,code:l.code,object:l.project||desc,
          description:desc,broker:priorBroker,usdCents:l.usd_cents,file:origin.original_file,sheet:origin.original_sheet,row:l.historical_source_row}];
      });
    }).sort((a,b)=>b.date.localeCompare(a.date)||a.row-b.row);
  }
  function candidates(d,x,prior=journals(d,x.book_id)){
    return entries(d,x.book_id).filter(r=>canUse(r,x,prior)).map(r=>({record:r,...remaining(r,prior)}))
      .filter(r=>r.c>0&&r.u>=0).sort((a,b)=>b.record.value.date.localeCompare(a.record.value.date));
  }
  function receipts(d,x){
    const v=x.value;
    return entries(d,x.book_id).filter(r=>r.id!==x.id&&r.value.kind==='settlement'&&r.value.category==='dividend'&&
      r.value.date<=v.date&&sameAsset(r.value,v))
      .sort((a,b)=>b.value.date.localeCompare(a.value.date)||a.id.localeCompare(b.id));
  }
  function context(d,b,p,m){
    p=p||g.JEBookOps.projection(d,b,{noSourceBytes:true});
    const master=m||g.JEBookOps.master(p);
    const coa=master.coa[p.bookName]||[];
    return {master,idx:g.JEEngine.buildMasterIndex(master),
      chart:new Set([...coa.map(a=>text(a.code)),...master.bank_accounts.map(a=>text(a.cash_code))]),
      flows:new Map(p.flows.map(f=>[String(f.id),f])),events:new Map(entries(d,b).map(r=>[r.id,r]))};
  }
  function preview(d,x,prior=journals(d,x.book_id),ctx){
    const E=g.JEEngine, b=x.book_id,e=x.value, {master,idx,chart,flows,events}=ctx||context(d,b);
    must(KINDS.includes(e.kind)&&TYPES.includes(e.category),'请选择有效的业务类型。');
    must(E.validDate(e.date)&&/^[A-Z]{3}$/.test(e.ccy),'请填写有效日期和币种。');
    must(text(e.subject),'请先选择核销对象或填写标的／费用对象。');
    must(text(e.note),'请填写业务说明。');
    const bank=cashKind(e.kind), dividend=e.category==='dividend', wht=e.kind==='withholding';
    must(!wht||dividend,'独立扣税只能登记为分红业务');
    must(!e.receipt_id||wht,'到账关联仅用于独立扣税');
    if(e.asset_key)must(d.stores.meta.some(r=>r.key==='inv.asset'&&r.book_id===b&&r.value.key===e.asset_key),'投资标的不属于当前账套');
    const lines=[], desc=text(e.note),project=text(e.project);
    const add=(role,code,c,u)=>{
      if(!c&&!u)return;
      code=text(code);
      must(chart.has(code),'缺少有效科目：'+(code||role));
      must(Number.isSafeInteger(c)&&Number.isSafeInteger(u)&&(!c||!u||Math.sign(c)===Math.sign(u)),'原币和报告币分录方向不一致，请先核对金额');
      lines.push({role,code,currency:e.ccy,dr_cr:(c||u)>0?'D':'C',amount_cents:Math.abs(c),usd_cents:Math.abs(u),desc,project});
    };
    const basis={target:null,applied_cents:0,applied_usd:0,spot_usd:0,gross_cents:0,gross_usd:0};
    const amt=cents(e.amount_cents), usd=cents(e.usd_cents);
    must(amt>0&&usd>0&&(e.ccy!=='USD'||amt===usd),'金额无效，USD 原币及报告币金额须一致');
    let flow=null;
    if(e.kind==='opening'){
      must(text(e.reference)&&chart.has(text(e.control)),'期初未结项须填历史凭证或明细账出处，并选择往来科目');
      return {lines,basis,flow};
    }
    if(!bank){
      const s=dividend?1:-1;
      add('control',e.control,s*amt,s*usd);add('pnl',e.pnl,-s*amt,-s*usd);
      must(lines[0].code!==lines[1].code,'往来与损益科目不能相同');
      return {lines,basis,flow};
    }
    flow=flows.get(String(e.flow_id));
    must(flow&&flow.date===e.date&&flow.currency===e.ccy,'银行来源日期或币种已变，请重新确认');
    const f=E.projectAmounts(flow,master), c=E.toCents(f.amount_rounded??f.amount), u=f.amount_usd==null?null:E.toCents(f.amount_usd);
    must(dividend&&!wht?c>0&&u>0:c<0&&u<0,'到账须为收款，费用及扣税须为付款，且要有有效报告币金额');
    must(amt===Math.abs(c)&&usd===Math.abs(u),'银行金额已变，请重新确认');
    const cash=idx.bankIdx.get(idx.bankKey(f.entity,f.bank,f.currency));
    must(cash,'未找到唯一 Cash 映射');
    if(dividend&&!wht)must(!d.stores.meta.some(r=>r.book_id===b&&r.key==='inv.journal'&&r.value.date===e.date&&
      ['DIV_SETTLED','DIV_INCOME'].includes(r.value.kind)&&r.value.lines.some(l=>l.role==='cash'&&l.code===cash.code&&l.currency===e.ccy&&
        l.dr_cr==='D'&&l.amount_cents===amt&&l.usd_cents===usd)),'投资工作台已有同日同额分红凭证，请先核对是否为同一笔收款');
    add('cash',cash.code,c,u);
    if(wht){
      must(isTaxFlow(flow),'请选择实际分红扣税流水');
      must(e.mode==='direct'&&!e.target&&!e.tax_cents&&!e.tax_usd,'独立扣税以本笔银行金额入账');
      const receipt=e.receipt_id?receipts(d,x).find(r=>r.id===e.receipt_id):null;
      if(e.receipt_id){
        must(receipt,'关联到账须同主体、同标的，且不晚于扣税日');
        must(!receipt.value.tax_cents,'关联到账已内含 WHT，请核对后再登记独立扣税');
      }else must(text(e.reference),'未关联到账时请填写已核实的历史到账出处');
      must(text(e.tax_code)!==cash.code,'预扣税科目不能与 Cash 科目相同');
      add('tax',e.tax_code,amt,usd);
      must(g.JEWorkflow.voucherBalance({lines}).balanced,'扣税分录未平衡');
      return {lines,basis,flow:f};
    }
    const tax=cents(e.tax_cents||0),taxUsd=cents(e.tax_usd||0);
    must((dividend||(!tax&&!taxUsd))&&(e.ccy!=='USD'||tax===taxUsd)&&!!tax===!!taxUsd,'预扣税仅用于分红，需确认原币和报告币金额');
    if(tax)add('tax',e.tax_code,tax,taxUsd);
    const gross=cents(amt+tax),gu=cents(usd+taxUsd),s=dividend?1:-1;
    basis.gross_cents=gross;basis.gross_usd=gu;
    if(e.mode==='direct'){
      must(!e.target,'直接入损益不能同时指定计提');
      add('pnl',e.pnl,-s*gross,-s*gu);
    }else{
      must(['partial','close'].includes(e.mode)&&e.target,'请明确选择计提和核销方式');
      const target=events.get(e.target), hit=target&&canUse(target,x,prior)?{record:target,...remaining(target,prior)}:null;
      must(hit&&hit.c>0&&hit.u>=0&&hit.last<=e.date,'计提已核销、已有更晚核销，或同主体/对象/币种不匹配');
        must(!e.exact_only||(!tax&&amt===hit.c&&usd===hit.u),
          '不计损益的结清要求实收原币及USD均等于应收账面金额。');
        const applied=e.mode==='close'?hit.c:gross;
      must(applied<=hit.c&&(e.mode!=='partial'||applied<hit.c),'部分核销金额须小于剩余原币金额；结清请选择全额');
      const au=applied===hit.c?hit.u:proportion(hit.u,applied,hit.c), spot=proportion(gu,applied,gross);
      Object.assign(basis,{target:e.target,applied_cents:applied,applied_usd:au,spot_usd:spot});
      add('control',hit.record.value.control,-s*applied,-s*au);
      add('pnl',e.pnl,-s*(gross-applied),-s*(gu-spot));
      add('fx',e.fx_code,0,s*(au-spot));
    }
    must(lines.slice(1).every(l=>l.code!==lines[0].code),'往来、损益、税或汇兑科目不能与本笔 Cash 科目相同');
    must(g.JEWorkflow.voucherBalance({lines}).balanced,'业务分录未平衡');
    return {lines,basis,flow:f};
  }
  function draft(d,bid,input,cutoff,id){
    const {JEBookOps:O,JEBooks:B,JEEngine:E}=g;
    const old=id&&eventFor(d,id,bid);
    must(!id||old,'业务记录已变化，请重新打开');
    must(!old||!journalFor(d,id,bid),'已生成凭证，请先撤回凭证');
    must(!old||!journals(d,bid).some(j=>j.biz_basis.target===id||eventFor(d,j.biz_event_id,bid)?.value.receipt_id===id),'已有核销或扣税凭证，不能覆盖原依据');
    const e={...input};
    if(e.ex_date)must(e.category==='dividend'&&e.kind==='accrual'&&e.asset_key&&
      E.validDate(e.ex_date)&&e.ex_date<=e.date,'除权日须有效、不晚于计提日，并关联投资标的。');
    if(e.ex_date)must(!entries(d,bid).some(r=>r.id!==id&&r.value.kind==='accrual'&&r.value.asset_key===e.asset_key&&
      r.value.ex_date===e.ex_date&&r.value.reference===e.reference),'同一标的、除权日及计提依据已有一笔记录。');
    if(cashKind(e.kind)){
      const f=d.stores.flows.find(f=>f.book_id===bid&&eq(f.id,e.flow_id));
      must(f&&!f.voucher_id&&!f.manual_pair,'银行流水已入账或参与配对，请先在原台账处理');
      const P=g.JECashPreprocess;
      if(P?.managed(f))must(P.typeFor(f)===(e.category==='expense'?'fee':'dividend_tax'),'请先在业务数据预处理选择对应的费用或红利类型。');
      if(e.kind==='withholding')must(isTaxFlow(f),'请选择实际分红扣税流水');
      must(!owner(d,f)||owner(d,f).id===id,'这笔银行流水已有业务记录');
      const proj=E.projectAmounts(f,O.master(O.projection(d,bid,{noSourceBytes:true})));
      must(proj.amount_usd!=null,'请先在原始流水补全有效汇率');
      Object.assign(e,{date:f.date,ccy:f.currency,amount_cents:Math.abs(E.toCents(proj.amount_rounded??proj.amount)),usd_cents:Math.abs(E.toCents(proj.amount_usd)),flow_id:f.id});
    }
    must(!O.dateLocked(e.date,cutoff)&&(!old||!O.dateLocked(old.value.date,cutoff)),'已锁期间不能新增或修改业务记录');
    const x={id:id||'biz:'+g.crypto.randomUUID(),book_id:bid,key:KEY,value:e};
    // An inline tax amount and an attached cash withholding are mutually exclusive.
    if(e.tax_cents)must(!entries(d,bid).some(r=>r.value.receipt_id===x.id),'已有独立扣税关联到本次到账');
    preview(d,x);
    return x;
  }
  function save(d,bid,input,cutoff,id){
    const x=draft(d,bid,input,cutoff,id);
    g.JEBooks.put(d,'meta',x);
    return x;
  }
  function post(d,bid,id,cutoff,expected,scope,periodRun=false){
    const {JEBookOps:O,JEBooks:B,JEEngine:E}=g, x=eventFor(d,id,bid), e=x?.value;
    must(x&&e.kind!=='opening'&&!journalFor(d,id,bid),'没有可生成的业务记录');
    must(!O.dateLocked(e.date,cutoff),'历史已锁');
    if(scope){
      must(scope.eventId===id&&scope.flowId===String(e.flow_id)&&e.date>=scope.period.start&&e.date<=scope.period.end&&
        e.kind==='settlement'&&(e.category==='expense'&&['direct','close'].includes(e.mode)||
          e.category==='dividend'&&['direct','partial','close'].includes(e.mode)&&!e.tax_cents&&!e.tax_usd),'该收付记录未纳入已核资金制证。');
    }else if(!periodRun) g.JECashPreprocess?.requireReady(d,bid,e.date,cutoff);
    if(e.receipt_id)must(journalFor(d,e.receipt_id,bid),'请先生成关联的分红到账凭证');
    const {lines,basis,flow}=preview(d,x);
    if(g.JECashPreprocess?.managed(flow)) must(g.JECashPreprocess.decisionFor(flow)?.route==='business','请从业务数据预处理确认本笔业务依据。');
    must(!expected||(JSON.stringify(expected.lines)===JSON.stringify(lines)&&JSON.stringify(expected.basis)===JSON.stringify(basis)),'核销余额或分录已变化，请重新预览确认');
    must(!flow?.voucher_id,'银行流水已有凭证');
    if(flow&&g.JEQuality)must(!g.JEQuality.blockingFlowIds(d,bid).some(fid=>eq(fid,flow.id)),'当前质量规则阻止该流水生成，请先核对质量问题');
    const book=d.stores.books.find(b=>b.id===bid);
    let v={book_id:bid,entity:book.name,date:e.date,period:e.date.slice(0,7).replace('-',''),description:e.note,
      rule_code:'BUSINESS',biz_event_id:id,biz_basis:basis,source_ids:flow?[flow.id]:[],source_rows:flow?[flow.row]:[],source_refs:flow?E.sourceRefs(flow):[],lines};
    const duplicate=g.JEDividendBridge?.conflict(d,bid,'bank',v);
    must(!duplicate,'分红凭证与另一台账有重叠：'+(duplicate?.reason||'')+' · '+(duplicate?.b||''));
    if(g.JESummary)v=g.JESummary.attach(v,g.JESummary.create(d).bank(v));
    v.id=B.put(d,'vouchers',v);
    v.no='JE-'+v.period+'-'+String(v.id).padStart(5,'0');B.put(d,'vouchers',v);
    if(flow)B.put(d,'flows',{...flow,voucher_id:v.id,include:true,status:'vouchered'});
    return v;
  }
  function undo(d,bid,id,cutoff){
    const {JEBooks:B,JEBookOps:O}=g, v=journalFor(d,id,bid);
    must(v&&!O.dateLocked(v.date,cutoff),'历史已锁或凭证已变化');
    must(!journals(d,bid).some(x=>x.biz_basis.target===id),'这笔计提有核销凭证，请先撤回后续核销');
    must(!entries(d,bid).some(x=>x.value.receipt_id===id&&journalFor(d,x.id,bid)),'已有独立扣税凭证，请先撤回扣税');
    const x=eventFor(d,id,bid);
    if(x.value.target)must(!journals(d,bid).some(j=>j.biz_basis.target===x.value.target&&j.id>v.id),'同一计提有后续核销，请按相反顺序撤回');
    B.archiveQualityRefs?.(d,bid,{vouchers:[v.id]},'business_withdraw');
    B.del(d,'vouchers',v.id);
    const f=d.stores.flows.find(f=>f.book_id===bid&&eq(f.voucher_id,v.id));
    if(f)B.put(d,'flows',{...f,voucher_id:null,include:false,status:'business_pending'});
  }
  function removeDraft(d,bid,id,cutoff){
    const x=eventFor(d,id,bid);
    must(x&&!journalFor(d,id,bid)&&!g.JEBookOps.dateLocked(x.value.date,cutoff),'不能删除已入账或已锁定的业务记录');
    must(!entries(d,bid).some(r=>r.value.target===id||r.value.receipt_id===id),'有业务引用此记录，请先更改关联');
    g.JEBooks.del(d,'meta',id);
  }
  function verifier(state,master){
    const vouchers=(state.vouchers||[]).filter(j=>j.biz_event_id), meta=state.meta||[];
    const d={stores:{meta,vouchers}}, caches=new Map();
    return v=>{
      if(!caches.has(v.book_id))caches.set(v.book_id,context(d,v.book_id,{bookName:v.entity,flows:(state.flows||[]).filter(f=>f.book_id===v.book_id)},
        {...master,bank_accounts:(master.bank_accounts||[]).filter(r=>!r.book_id||r.book_id===v.book_id)}));
      const ctx=caches.get(v.book_id), x=ctx.events.get(v.biz_event_id);
      must(x,'业务凭证缺少确认记录');
      return preview(d,x,vouchers.filter(j=>j.book_id===v.book_id&&j.id<v.id),ctx).lines;
    };
  }
  g.JEBusinessLedger={KEY,hint,isTaxFlow,dates,entries,journals,owner,eventFor,journalFor,candidates,receipts,investmentHints,finalDividendHints,remaining,preview,draft,save,post,undo,removeDraft,verifier};
})(typeof window!=='undefined'?window:globalThis);

;
/* Review of newly imported cash. Decisions live on the source flow; amounts and JEs stay in existing engines. */
(function (g) {
  'use strict';
  const VERSION = 1;
  const TYPES = Object.freeze({
    fx: 'FX Transfer', transfer: 'Internal Transfer', fee: 'Fees', interest: 'Bank Interest',
    broker_allocation: 'Broker Interest Allocation', dividend_tax: 'Dividend and Withholding Tax', investment: 'Security Trade',
    investment_distribution: 'Investment Distribution / Redemption', subscription: 'Capital Subscription', investment_contribution: 'Investment Contribution',
    capital_redemption: 'Capital Redemption / Distribution', investment_redemption: 'Investment Distribution / Redemption', other: 'Pending Supporting',
  });
  const ROUTES = Object.freeze({
    rule: '凭证生成规则', pair: '已核实的资金配对', business: '分红／费用业务', allocation: '同一现金科目，仅对账',
    investment: '投资流水及凭证', settlement: '仅对账', source_gap: '补来源资料', exclude: '人工确认排除',
    transfer_reconcile: '同一现金科目，仅对账',
    tiny_fx: '折算不足一分，仅对账',
    external_transfer: '跨主体资金，按已核科目入账',
  });
  const FIELDS = ['date','entity','bank','acct','currency','amount','amount_inputs','amount_rounded_override','amount_usd_override',
    'fx','description','account_name','project','source_id','batch_id','file_name','sheet_name','source_sheet','source_row',
    'source_cells','origin_evidence','rule_override','include_override','manual_pair','golden'];
  const RULE_FIELDS = ['code','priority','enabled','action','match_expr','direction','tiny_policy','pairing','lines','exclude_reason','expression_version'];
  const EVENT_FIELDS = ['key','kind','asset','date','settleDate','bank','ccy','source_id','source_row','sheet_name','file_name','qty','price',
    'gross','grossUsd','fee','feeUsd','sourceLocal','sourceUsd','rate','ignored','problem','approved','reviewNote','golden'];
  const text = v => v == null ? '' : String(v).trim();
  const norm = v => text(v).normalize('NFKC').toLowerCase().replace(/\s+/g,' ');
  const key = v => String(v);
  const own = (r,id) => r.book_id != null && key(r.book_id) === key(id);
  const active = r => r.enabled !== false;
  const exact = (s, choices) => choices.includes(s);
  const snapshot = (r,fields) => r ? fields.map(k=>r[k]??null) : null;
  const businessFacts=v=>v&&typeof v==='object'?Object.fromEntries(Object.entries(v).filter(([k])=>k!=='note')):v;
  const sameOrigin=(a,b)=>{
    if(g.JEPeriodImport?.sameOrigin)return g.JEPeriodImport.sameOrigin(a,b);
    const x=a.origin_evidence,y=b.origin_evidence;
    return !!(x?.sha256&&y?.sha256&&same([x.sha256,x.page,x.row],[y.sha256,y.page,y.row]));
  };
  const clone = v => JSON.parse(JSON.stringify(v));
  const stable = v => Array.isArray(v) ? v.map(stable) : v && typeof v === 'object'
    ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,stable(v[k])])) : v;
  const same = (a,b) => JSON.stringify(stable(a)) === JSON.stringify(stable(b));
  const locked = (f,opts) => !!opts?.cutoffFor?.(f.book_id) && g.JEEngine.validDate(f.date) && f.date <= opts.cutoffFor(f.book_id);
  const within = (date,period) => !period || (date >= period.start && date <= period.end);
  const protectedCash = f => !!(f.historical_cash || f.historical_import || f.interest_transfer_reconciled ||
    f.custody_monthly_id || f.fx_source_verified_id || f.fx_fee_verified_id);
  const managed = f => !!f && Object.hasOwn(f,'cash_preprocess');
  const reviewable = f => managed(f)||!!(f?.source_id&&f.batch_id);
  const canEnroll = f => typeof f?.source_id==='string'&&f.source_id.trim()&&typeof f.file_name==='string'&&f.file_name.trim()&&
    typeof (f.sheet_name||f.source_sheet)==='string'&&(f.sheet_name||f.source_sheet).trim()&&Number.isSafeInteger(f.source_row)&&f.source_row>0;
  const fail = message => { throw new Error(message); };
  const need = (ok,message) => { if(!ok) fail(message); };

  const investmentLabels = ['security trade','trade','investment','investment trade','投资交易','投资交收'];
  const nonSettlement = /\b(?:fx|forex|foreign exchange|currency (?:conversion|exchange)|dividend|withholding|interest|coupon|financing|margin|collateral|loan|repo|principal|subscription|redemption|split)\b|(?:换汇|结汇|购汇|分红|红利|股息|扣税|利息|融资|保证金|抵押|拆股|申购|赎回)/u;
  const securitySettlement = /\bshares? (?:purchase|sale|sold|sell|buy) proceeds\b|^(?:shares? (?:purchase|sale|sold|sell|buy)|(?:equity|securit(?:y|ies)|investment|trade) settlement|settlement (?:of|for) (?:trades?|securit(?:y|ies)|shares?)|purchase (?:of )?(?:shares|securities)|sale (?:of )?(?:shares|securities))\b|^(?:证券|股票|投资|买入|卖出)(?:交易)?(?:交收|清算|交割)/u;
  function settlementLanguage(account, memo) {
    const a=norm(account), m=norm(memo);
    // Broker trade confirmations may include an explicitly labelled regulatory fee in net proceeds.
    if(investmentLabels.includes(a)&&/^[\w .&'-]+ (?:sponsored )?(?:adr|cmn) (?:cmn )?class [a-z] avg\.price in accord(?:ance)? with the client's instructions reg fee of \$[\d,.]+ included in principal amoun(?:t)? order=/u.test(m))
      return true;
    if(nonSettlement.test(a)||nonSettlement.test(m)||/\b[a-z]{3}[./][a-z]{3}\b/u.test(m))return false;
    return securitySettlement.test(a)||securitySettlement.test(m)||
      (investmentLabels.includes(a)&&/\btrades? net of (?:comm(?:\.|ission)?|commission fees?)(?:\s|$|[.])/u.test(m));
  }

  // Trading cash is distinct from fees included in a trade's net proceeds.
  function identify(account, memo) {
    const a = norm(account), m = norm(memo);
    const allocation = s => /^(?:(?:ibkr|broker|brokerage) )?(?:interest (?:allocation|distribution|transfer)(?: between (?:broker )?sub-?accounts)?|sub-?account interest (?:allocation|transfer))$/.test(s)
      || /^(?:ibkr |券商)?(?:子账户)?利息(?:分配|划拨|调拨)(?:[：: ].*)?$/.test(s);
    if (allocation(a) || allocation(m)) return 'broker_allocation';
    if (settlementLanguage(a,m)) return 'investment';
    const signals = new Set();
    for (const s of [a,m]) {
      if (/^(?:(?:usd |non-usd )?fx transfer|fx conversion|foreign exchange conversion|外汇兑换|换汇|结汇|购汇|外汇)$/.test(s)
        || /^(?:fx conversion|换汇|结汇|购汇)(?:[：:]| (?:from|to)\b)/.test(s) || /^(?:fx (?:transfer )?[a-z]{3}(?:\s*(?:\.|\/|→|->|-| to )\s*)[a-z]{3}|[a-z]{3}(?:\.|\/)[a-z]{3} fx)(?: trades?)?$/.test(s)) signals.add('fx');
      if (/^(?:internal (?:usd |non-usd )?transfer(?:\s*\(pending supporting\))?|inter-?account transfer|related party transfer|内部转账|账户间转账|关联方转账|转账)$/.test(s)) signals.add('transfer');
      if (/^(?:bank |broker(?:age)? |margin )?interest(?: income| expense| received| paid)?$/.test(s)
        || /^(?:银行|券商)?(?:结息|利息收入|利息支出)$/.test(s)) signals.add('interest');
      if (/^(?:cash )?dividend(?: income| received| payment| withholding tax)?$/.test(s) ||
        /^(?:dividend )?withholding tax$/.test(s) || /^(?:股息|分红|红利)(?:收入|到账|预扣税)?$|^预扣税$/.test(s)) signals.add('dividend_tax');
      if (/^(?:(?:bank|custody|management|administration|audit|legal|service|broker(?:age)?) (?:fees?|charges?)|fees?|expenses?|bank charges|investment related expenses|secretarial and administration fees|银行手续费|托管费|管理费|行政费|审计费|律师费|手续费|费用)$/.test(s)) signals.add('fee');
    }
    if(/^(?:investment distribution(?:\s*\/\s*redemption)?|investment redemption|投资分配|对外投资赎回)$/.test(a)||
       /\b(?:investment distribution|(?:fund|lp|partnership) distribution|return of capital)\b|投资分配|返还本金/.test(m))
      signals.add('investment_distribution');
    if(/\b(?:capital call|capital contribution|drawdown notice)\b|资本催缴|出资缴款|对外投资/.test(m))
      signals.add('investment_contribution');
    const capitalLabel=Object.entries(capitalRules).find(([k,spec])=>k!=='investment_redemption'&&(spec.aliases||[spec.label]).some(l=>norm(l)===a));
    if(capitalLabel)signals.add(capitalLabel[0]);
    return signals.size === 1 ? [...signals][0] : investmentLabels.includes(a) ? 'investment' : 'other';
  }

  function original(f) {
    return {
      account_name: f.account_name??null, description: f.description??null, source_id: f.source_id??null,
      file_name: f.file_name||null, sheet_name: f.sheet_name||f.source_sheet||null, source_row: f.source_row??null,
    };
  }
  function enroll(flow) {
    if (managed(flow)) return flow;
    const o = original(flow);
    need(o.source_id && o.file_name && o.sheet_name && Number.isSafeInteger(o.source_row) && o.source_row>0,
      '资金流水缺原文件、工作表或行号，不能登记预处理。');
    return {...flow,cash_preprocess:{version:VERSION,original:o}};
  }
  function archivePeriod(d,bid) {
    if(!d?.stores||!bid)return null;
    const records=d.stores.meta.filter(r=>r.key==='historical_opening_tb'&&own(r,bid));
    if(records.length!==1)return null;
    const v=records[0].value,p=v?.archive_period,valid=g.JEEngine.validDate;
    return v?.status==='verified'&&v.archive_mode==='source_final'&&valid(p?.start)&&valid(p?.end)&&
      p.start<=p.end&&v.reference_date===p.end&&Array.isArray(v.rows)&&v.rows.length&&v.rows.every(a=>Number.isSafeInteger(a.reference))?p:null;
  }
  function context(d,bid,opts={}) {
    const E=g.JEEngine, s=d.stores;
    const book=s.books.find(b=>key(b.id)===key(bid));
    need(book,'请选择有效账套。');
    const scoped = name => (s[name]||[]).filter(r=>own(r,bid));
    const flows = scoped('flows').map(f=>reviewable(f)&&!managed(f)&&canEnroll(f)?enroll(f):f), rules = scoped('rules'), coa = scoped('coa'), cash = scoped('bank_accounts');
    const fx = Object.fromEntries(scoped('fx').map(r=>[r.month+'|'+r.ccy,r.rates]));
    const master = {coa,bank_accounts:cash,fx,dailyFx:E.dailyCashFx(s.meta,bid),fxNativeRounding:E.cashFxRounding(s.meta,bid),investments:scoped('investments')};
    const idx = E.buildMasterIndex(master);
    const cashByKey = new Map();
    for(const m of cash) {
      const k=idx.bankKey(m.entity,m.bank,m.currency);
      const entries=cashByKey.get(k)||[]; entries.push(m); cashByKey.set(k,entries);
    }
    const flowMap = new Map(flows.map(f=>[key(f.id),f])), links=new Map(), owners=new Map(), trades=new Map(), posted=new Set(), savedTrades=new Map();
    for(const f of flows) if(f.manual_pair?.key) {
      const k=f.manual_pair.key, group=links.get(k)||[];group.push(f);links.set(k,group);
    }
    for(const r of scoped('meta')) {
      if(r.key==='biz.event'&&r.value?.flow_id!=null) owners.set(key(r.value.flow_id),r);
      if(r.key==='inv.event'&&r.value?.key) trades.set(r.value.key,r.value);
      if(r.key==='inv.journal'&&r.value?.key) savedTrades.set(r.value.key,r.value);
    }
    for(const v of scoped('vouchers')) for(const id of v.source_ids||[])
      if(v.entry_mode!=='manual'||key(flowMap.get(key(id))?.voucher_id)===key(v.id))posted.add(key(id));
    const claimed = new Map();
    for(const f of flows) {
      const decision=f.cash_preprocess?.decision;
      if(decision?.route==='investment') {
        const group=claimed.get(decision.event_key)||[];group.push(key(f.id));claimed.set(decision.event_key,group);
      }
    }
    const journalCache = new Map();
    return {d,bid:book.id,book,opts,master,idx,coa,cashByKey,flows,flowMap,rules,links,owners,trades,savedTrades,posted,claimed,journalCache,archivePeriod:archivePeriod(d,book.id)};
  }
  function historyKind(ctx,f) {
    if(ctx.archivePeriod&&g.JEEngine.validDate(f.date)&&within(f.date,ctx.archivePeriod))return 'archive';
    if(g.JEPeriods?.isReference(ctx.d,ctx.bid,f.date))return 'reference';
    if(f.voucher_id!=null||ctx.posted.has(key(f.id)))return 'posted';
    if(locked(f,ctx.opts))return 'locked';
    if(protectedCash(f))return 'protected';
    return '';
  }
  const isHistory=(ctx,f)=>!!historyKind(ctx,f);
  function brokerSettlementReference(f){
    const ref=f.broker_settlement_reference, originalCash=f.cash_preprocess?.original||f;
    if(!ref||!f.origin_evidence||!['Raw GS','Raw JPM'].includes(ref.sheet)||
      !g.JEEngine.validDate(ref.settlement_date)||ref.cash_source!==f.source_id||ref.cash_row!==f.source_row||
      ref.cash_date!==f.date||ref.bank!==f.bank||ref.account!==f.acct||ref.currency!==f.currency||
      ref.net_cents!==g.JEEngine.toCents(f.amount)||
      ref.net_cents!==g.JEEngine.toCents(f.amount_rounded_override??f.amount_rounded??f.amount)||
      originalCash.description!==f.description||originalCash.account_name!==f.account_name)return null;
    return ref;
  }
  function sourceDisposition(ctx,f) {
    if(!reviewable(f)||isHistory(ctx,f)||f.manual_pair||ctx.owners.has(key(f.id)))return '';
    const o=f.cash_preprocess?.original||original(f), previous=f.cash_preprocess?.decision;
    if(identify(o.account_name,o.description)!=='investment'||previous&&previous.route!=='investment')return '';
    if(brokerSettlementReference(f))return 'settlement';
    if(settlementLanguage(o.account_name,o.description)&&canEnroll(f)&&g.JEEngine.validDate(f.date)&&
      text(f.bank)&&f.bank!=='TBD'&&text(f.acct)&&/^[A-Z]{3}$/.test(text(f.currency))&&
      typeof f.amount==='number'&&Number.isFinite(f.amount)&&f.amount!==0)return 'settlement';
    return previous?.route==='investment'?'':'source-gap';
  }
  function inferSavedSettlement(ctx,f){
    if(!f?.origin_evidence||!text(f.acct)||!g.JEEngine.validDate(f.date)||!cashMapping(ctx,f))return null;
    const hits=[...ctx.savedTrades.values()].filter(j=>{
      const e=ctx.trades.get(j.key);
      if(!e||!['BUY','SELL'].includes(e.kind)||e.ignored||e.problem||!e.golden||
          e.bank!==f.bank||e.brokerAccount!==f.acct||e.ccy!==f.currency||e.settleDate!==f.date)return false;
      return signedCash(j,cashMapping(ctx,f).code,f.currency)===g.JEEngine.toCents(f.amount_rounded??f.amount)&&
          (!ctx.claimed.get(j.key)||ctx.claimed.get(j.key).includes(key(f.id)));
    });
    if(hits.length!==1)return null;
    const amount=g.JEEngine.toCents(f.amount_rounded??f.amount);
    if(ctx.flows.filter(x=>x.bank===f.bank&&x.acct===f.acct&&x.currency===f.currency&&x.date===f.date&&
      g.JEEngine.toCents(x.amount_rounded??x.amount)===amount).length!==1)return null;
    return hits[0].key;
  }
  const settlementEvidence=(ctx,f)=>sourceDisposition(ctx,f)==='settlement'||
    decisionFor(f)?.route==='investment'&&status(ctx,f).state==='ready';
  const sourceDispositions=(d,bid,opts={})=>{
    if(!(d.stores.flows||[]).some(f=>own(f,bid)&&reviewable(f)))return [];
    const ctx=context(d,bid,opts);
    return ctx.flows.filter(f=>(!g.JEEngine.validDate(f.date)||within(f.date,opts.period))&&sourceDisposition(ctx,f));
  };
  const bankKey = (ctx,f) => ctx.idx.bankKey(f.entity,f.bank,f.currency);
  const cashMapping = (ctx,f) => ctx.idx.bankIdx.get(bankKey(ctx,f));
  const currencyRates = (ctx,f) => ctx.master.fx[text(f.date).slice(0,7)+'|'+f.currency]??null;
  const mappings = (ctx,f) => (ctx.cashByKey.get(bankKey(ctx,f))||[]).map(m=>
    snapshot(m,['entity','bank','currency','cash_code','account_name'])).sort((a,b)=>JSON.stringify(a)<JSON.stringify(b)?-1:JSON.stringify(a)>JSON.stringify(b)?1:0);
  function fingerprint(ctx,f) {
    return [snapshot(f,FIELDS),mappings(ctx,f),currencyRates(ctx,f),...(f.fx_commission?[f.fx_commission]:[])];
  }
  function classification(ctx,f,selection=f.cash_preprocess?.selection) {
    const o=f.cash_preprocess?.original||original(f);
    const proposed=identify(f.account_name,f.description), type=selection?.type||proposed;
    const sourceType=identify(o.account_name,o.description);
    // The strong signals identify cash handled by another ledger or another leg.
    const reserved=['fx','transfer','investment','broker_allocation'];
    const accountRisk=(a,type)=>investmentLabels.includes(norm(a))&&type!=='investment'?'other':identify(a,'');
    const risks=[...new Set([sourceType,proposed,accountRisk(o.account_name,sourceType),identify('',o.description),
      accountRisk(f.account_name,proposed),identify('',f.description)].filter(t=>reserved.includes(t)))];
    // A provisional import label may be superseded by a confirmed capital classification.
    const provisionalTransfer=/^internal (?:usd |non-usd )?transfer\s*\(pending supporting\)$/.test(norm(o.account_name));
    const capitalCorrection=Object.hasOwn(capitalRules,type)&&selection?.type===type&&provisionalTransfer&&
      norm(f.account_name)===norm(o.account_name)&&!f.manual_pair&&
      identify('',o.description)!=='transfer'&&identify('',f.description)!=='transfer';
    const guarded=risks.find(t=>t!==type&&!(t==='transfer'&&capitalCorrection))||null, conflict=!!guarded;
    const projected=g.JEEngine.projectAmounts(f,ctx.master);
    const auto=g.JEEngine.classifyFlow(projected,ctx.idx,ctx.master,ctx.rules);
    const overridden=Object.hasOwn(f,'rule_override');
    const rule=overridden?ctx.rules.find(r=>r.code===f.rule_override&&active(r)):auto.rule;
    const ruleError=overridden ? (f.rule_override&&!rule?'人工指定的规则已停用或删除。':'') : auto.error;
    const owner=ctx.owners.get(key(f.id));
    const amount=projected.amount_rounded??projected.amount;
    const label=norm(f.account_name);
    const bankFee=label==='bank charges'||rule?.code==='BANK_CHARGES';
    const directFee=(label==='custody fees'&&rule?.code==='CUSTODY_FEE')||
      (label==='investment related expenses'&&rule?.code==='BROKER_DATA_SERVICE_FEE');
    let route, business;
    if(type==='fx'||type==='transfer') route='pair';
    else if(type==='broker_allocation') route='allocation';
    else if(type==='investment') route='investment';
    else if(type==='dividend_tax'&&amount>0) {route='business';business='dividend';}
    else if(type==='fee'&&!bankFee&&!directFee&&!overridden) {route='business';business='expense';}
    else if(type==='other'&&rule?.action==='exclude'&&overridden) route='exclude';
    else route='rule';
    if(owner&&(type==='fee'||type==='dividend_tax'&&(amount>0||owner.value.kind==='withholding'))) {
      route='business';business=type==='fee'?'expense':'dividend';
    }
    if(type==='transfer'&&decisionFor(f)?.route==='transfer_reconcile')route='transfer_reconcile';
    if(type==='transfer'&&decisionFor(f)?.route==='external_transfer')route='external_transfer';
    if(type==='fx'&&decisionFor(f)?.route==='tiny_fx')route='tiny_fx';
    return {proposed,type,conflict,guarded,route,business,projected,rule,ruleError,overridden,owner};
  }
  // Only routes with a known bank-rule template may infer a rule from the chosen type.
  // Costs, taxes and other categories still need the original rule or an explicit decision.
  const capitalRules={
    subscription:{label:'Capital Subscription',aliases:['Capital Subscription','申购/缴款'],code:'CONFIRMED_SIGNED_PE_SUBSCRIPTION_3250100',account:'3250100',sign:1},
    investment_contribution:{label:'Investment Contribution',aliases:['Investment Contribution','对外投资'],code:'CONFIRMED_SIGNED_PE_SUBSCRIPTION_1211000',account:'1211000',sign:-1},
    capital_redemption:{label:'Capital Redemption / Distribution',aliases:['Capital Redemption / Distribution','Capital Redemption','Capital Distribution','提取/赎回'],code:'CONFIRMED_SIGNED_REDEMPTION_3250300',account:'3250300',sign:-1},
    investment_redemption:{label:'Investment Distribution / Redemption',aliases:['Investment Redemption','对外投资赎回'],code:'CONFIRMED_SIGNED_REDEMPTION_1211000',account:'1211000',sign:1},
  };
  const typeRules={fx:'FX_TRANSFER',transfer:'INTERNAL_TRANSFER',interest:'BANK_INTEREST',
    ...Object.fromEntries(Object.entries(capitalRules).map(([kind,spec])=>[kind,spec.code]))};
  const contributionCode='CONFIRMED_CASH_1211000';
  const contributionRule={
    code:contributionCode,name:'已核原件的私募出资',priority:10,enabled:true,action:'voucher',direction:'sign_flip',
    tiny_policy:'skip',pairing:{mode:'none'},expression_version:'preset-v1',match_expr:'(1 = 0)',
    lines:[['debit','CASHACC()'],['credit','"1211000"']].map(([side,account_expr])=>({
      side,account_expr,amount_expr:'ROUND(ABS({{amount_usd}}),2)',
      amount_orig_expr:'ROUND(ABS({{amount_rounded}}),2)',currency_expr:'{{currency}}',
      desc_expr:'{{description}}',project_expr:'{{project}}'
    }))
  };
  function validContributionRule(rule){
    return active(rule)&&['action','direction','tiny_policy','match_expr','expression_version','pairing','lines']
      .every(k=>same(rule[k],contributionRule[k]));
  }
  function chooseRule(ctx,f,mark,selection) {
    const next={...f};
    if(mark.auto_rule&&next.rule_override===mark.auto_rule)delete next.rule_override;
    delete mark.auto_rule;
    const target=typeRules[selection?.type], amount=f.amount_rounded_override??f.amount_rounded??f.amount;
    if(target&&!Object.hasOwn(next,'rule_override')&&(selection.type!=='interest'||amount>0)) {
      const candidate=ctx.rules.find(r=>active(r)&&r.code===target);
      const expected=({fx:'fx_convert',transfer:'internal_transfer'})[selection.type]||'none';
      if(candidate&&candidate.action!=='exclude'&&(candidate.pairing?.mode||'none')===expected) {
        next.rule_override=target;next.rule_code=target;mark.auto_rule=target;
      }
    }
    if(selection)mark.selection=selection;else delete mark.selection;
    return {...next,cash_preprocess:mark};
  }
  function suggest(ctx,f,type) {
    const selection=type?{type,reason:''}:null;
    return classification(ctx,chooseRule(ctx,f,clone(f.cash_preprocess),selection),selection);
  }
  const selected = f => f.cash_preprocess?.selection??null;
  const decisionFor = f => f.cash_preprocess?.decision??null;
  const allocationIds = (f, decision=decisionFor(f)) => decision?.route==='allocation'
    ? decision.allocation_flow_ids||[key(f.id),key(decision.peer_flow_id)].sort() : [];
  function eligible(ctx,f,matchKey=null) {
    need(managed(f)&&f.cash_preprocess?.version===VERSION,'这笔流水尚未登记或预处理版本无法识别。');
    need(!isHistory(ctx,f),'历史、已锁或已生成流水不可修改。');
    const disposition=sourceDisposition(ctx,f);
    need(!disposition||disposition==='source-gap'&&matchKey&&inferSavedSettlement(ctx,f)===matchKey,
      '交收对账和来源待核记录请在原始资料中核对。');
    need(g.JEEngine.validDate(f.date)&&within(f.date,ctx.opts.period),'流水不在所选开放期间。');
  }
  function requireMoney(ctx,f,c) {
    const E=g.JEEngine, p=c.projected;
    const mapping=cashMapping(ctx,f);
    need(mapping&&text(f.bank)&&f.bank!=='TBD'&&text(f.entity)===ctx.book.name,'缺唯一有效的银行／券商现金科目映射。');
    if(c.type==='fx'&&c.route==='pair'){
      const orig=E.toCents(f.amount);
      need(Number.isFinite(f.amount)&&Number.isSafeInteger(orig),'缺有效的现金原币金额。');
      return {orig,usd:Number.isFinite(p.amount_usd)?E.toCents(p.amount_usd):0,mapping};
    }
    need(Number.isFinite(p.amount_rounded)&&Number.isFinite(p.amount_usd),'缺有效原币或 USD 金额，请补金额和汇率。');
    const orig=E.toCents(p.amount_rounded), usd=E.toCents(p.amount_usd);
    need(Number.isSafeInteger(orig)&&Number.isSafeInteger(usd)&&(!orig||!usd||Math.sign(orig)===Math.sign(usd)),'原币与 USD 金额方向或分值不一致。');
    return {orig,usd,mapping};
  }
  function readyRule(ctx,f,c) {
    need(!c.ruleError,c.ruleError);
    need(c.rule&&active(c.rule),'未匹配有效凭证规则；请补规则或在流水中明确指定。');
    need(f.include_override!==false,'流水被手工设为不生成，请在来源流水中核对。');
    if(c.route==='rule') need(c.rule.action!=='exclude'&&(!c.rule.pairing?.mode||c.rule.pairing.mode==='none'),'所选规则并非单笔制证规则。');
  }
  function readyGolden(ctx,f,c) {
    if(f.origin_evidence) need(g.JEBookOps.goldenReady({...c.projected,rule_code:c.rule?.code??null,include:true},ctx.rules),
      '待保存当前流水的 Golden Source 确认。');
  }
  function signedCash(j,code,ccy) {
    const legs=(j?.lines||[]).filter(l=>l.role==='cash'&&text(l.code)===text(code)&&l.currency===ccy);
    if(!legs.length)return null;
    return legs.reduce((n,l)=>n+(l.dr_cr==='D'?1:-1)*l.amount_cents,0);
  }
  function tradeMatch(ctx,f,c,money,eventKey) {
    const event=ctx.trades.get(eventKey);
    need(event&&['BUY','SELL'].includes(event.kind)&&!event.ignored&&!event.problem&&event.source_id&&
      Number.isSafeInteger(event.source_row)&&event.source_row>0,'请选择已有原件、可用的投资买卖流水。');
    need(event.bank===f.bank&&event.ccy===f.currency&&(event.settleDate||event.date)===f.date&&
      (!event.brokerAccount||event.brokerAccount===f.acct),
      '投资流水的券商、币种和交收日期须与现金一致。');
    need(!ctx.claimed.get(event.key)?.some(id=>id!==key(f.id)),'该投资流水已关联另一笔现金流水，请先核对原关联。');
    need(g.JEInvestmentData&&g.JEInvestmentEngine,'未加载投资流水模块。');
    const posted=ctx.savedTrades.get(event.key);
    if(posted&&event.golden&&event.source_id===posted.source_id&&
       event.sheet_name===posted.sheet_name&&event.source_row===posted.source_row&&
       posted.asset===event.asset&&posted.kind===event.kind&&posted.date===event.date&&
       money.orig!==0&&signedCash(posted,money.mapping.code,f.currency)===money.orig)return event;
    if(!ctx.journalCache.has(event.date)) {
      const cfg=g.JEInvestmentData.input(ctx.d,ctx.bid);
      const res=g.JEInvestmentData.generation(ctx.d,ctx.bid,event.date,false,true,ctx.opts);
      ctx.journalCache.set(event.date,{ready:new Map(res.ready.map(r=>[r.key,r])),
        saved:new Map(cfg.saved.map(r=>[r.key,r])),rows:new Map(res.rows.map(r=>[r.event.key,r]))});
    }
    const set=ctx.journalCache.get(event.date), saved=set.saved.get(event.key);
    const j=saved&&g.JEInvestmentEngine.samePosting(saved,set.rows.get(event.key))?saved:set.ready.get(event.key);
    need(j&&money.orig!==0&&signedCash(j,money.mapping.code,f.currency)===money.orig,
      '投资凭证未就绪，或其现金净额与本笔流水不同；请先核对投资明细、科目及费用。');
    return event;
  }

  const fxIds = f => f.manual_pair?.kind==='fx_group'?f.manual_pair.member_ids||[]:[];
  function fxGroup(ctx,ids,link,strict=false) {
    need(Array.isArray(ids)&&ids.length>=2&&ids.length<=64&&new Set(ids).size===ids.length,
      '请选择 2 至 64 条不同的原件流水。');
    const seen=[],details=[],flows=[],rules=[];
    for(const id of ids){
      const original=ctx.flowMap.get(id);eligible(ctx,original);
      let member=original, c=classification(ctx,member);
      if(!strict&&c.type==='fx'&&!c.rule&&!c.ruleError&&!Object.hasOwn(member,'rule_override')){
        member=chooseRule(ctx,member,clone(member.cash_preprocess),selected(member)||{type:'fx',reason:''});
        c=classification(ctx,member);
      }
      const o=member.cash_preprocess.original;
      need(c.type==='fx'&&c.route==='pair'&&!c.conflict&&!c.owner&&member.origin_evidence&&
        (!member.manual_pair||strict&&same(member.manual_pair,link)),'所选流水有其他业务、已有配对，或缺少换汇原件。');
      need(!decisionFor(member)||strict&&same(decisionFor(member)?.fx_flow_ids,ids),
        '对手已用于其他确认，请先撤回。');
      need(!seen.some(x=>sameOrigin(x,member)||same([x.source_id,x.sheet_name||x.source_sheet,x.source_row],
        [o.source_id,o.sheet_name,o.source_row])),'同一原件行不能重复作为换汇对手。');
      seen.push(member);readyRule(ctx,member,c);requireMoney(ctx,member,c);
      if(strict)readyGolden(ctx,member,c);
      details.push([id,fingerprint(ctx,member),selected(member)]);
      flows.push({...c.projected,rule_code:c.rule.code,include:true});rules.push(c.rule);
    }
    const locateFee=g.JEEngine.cashFxFeeLocator;
    const selectedIds=new Set(ids), visits=new Set(flows.map(locateFee).filter(Boolean));
    need(!visits.size||!ctx.flows.some(f=>!selectedIds.has(key(f.id))&&visits.has(locateFee(f))&&
      (f.voucher_id!=null||ctx.posted.has(key(f.id))||!!f.manual_pair)),
      '该券商佣金明细已用于其他配对或凭证，请先核对重复来源。');
    const mode=new Set(flows.map(f=>f.currency)).size===2&&flows.some(f=>f.currency==='USD')?'usd':'cross';
    need(details.every(([, ,choice])=>!choice?.fx_mode||choice.fx_mode===mode),
      '所选流水与已保存的换汇类型不一致，请核对含美元或非美元互兑分类。');
    const fullLink=link||{key:'',kind:'fx_group',rule_code:rules[0].code,reason:'',member_ids:ids};
    return {...g.JEEngine.previewManualFxGroup(flows,rules,ctx.idx,ctx.master,fullLink),flows,details,link:fullLink};
  }
  function previewFxGroup(d,bid,ids,opts,input={}){
    try {
      const ctx=context(d,bid,opts),sorted=ids.map(key).sort();
      const saved=ctx.flowMap.get(sorted[0])?.manual_pair;
      const initial=saved?.kind==='fx_group'?null:fxGroup(ctx,sorted,null);
      const p=saved?.kind==='fx_group'&&same(saved.member_ids,sorted)
        ?fxGroup(ctx,sorted,saved,true)
        :fxGroup(ctx,sorted,{...initial.link,reason:text(input.reason)});
      return {ok:p.ok,message:p.message,currencies:p.currencies||[],usd_diff_cents:p.usd_diff_cents,needs_reason:!!p.needs_reason,
        residual:p.residual,fee_summary:p.fee_summary,preview_lines:p.preview_lines||[]};
    }catch(e){return {ok:false,message:e.message,currencies:[]};}
  }
  function confirmFxGroup(d,bid,ids,input={},opts){
    const reason=text(input.reason);need(reason.length<=300,'配对说明最多 300 字。');
    const scratch={...d,stores:{...d.stores,flows:d.stores.flows.slice()}};
    const sorted=ids.map(key).sort(),ctx=context(scratch,bid,opts);
    const initial=fxGroup(ctx,sorted,null);
    const link={...initial.link,key:'mp-'+g.crypto.randomUUID().replaceAll('-',''),reason};
    const prep=fxGroup(ctx,sorted,link);
    need(prep.ok,prep.message);
    for(const f of prep.flows)g.JEBooks.put(scratch,'flows',{...f,manual_pair:link});
    g.JEBookOps.confirmGolden(scratch,bid,sorted,reason,opts);
    const reviewed=context(scratch,bid,opts),at=new Date().toISOString();
    const changes=sorted.map(id=>{
      const f=reviewed.flowMap.get(id),r=evaluate(reviewed,f);
      need(r.eligible,r.message);
      return {...f,cash_preprocess:{...f.cash_preprocess,decision:{type:'fx',route:'pair',rule_code:r.ruleCode,
        reason,confirmed_at:at,basis:r.basis,...r.ref}}};
    });
    changes.forEach(f=>g.JEBooks.put(d,'flows',f));
    return changes.map(f=>f.id);
  }
  function sameAccountRounding(a,b) {
    const x=a.cash_preprocess?.original, y=b.cash_preprocess?.original;
    const raw=f=>f.amount_inputs?.amount??f.amount;
    const u=raw(a), v=raw(b);
    return a.date===b.date&&a.bank===b.bank&&a.acct===b.acct&&a.currency===b.currency&&
      x?.source_id&&x.source_id===y?.source_id&&x.sheet_name===y.sheet_name&&
      [x,y].every(o=>norm(o.description)==='internal transfer')&&
      Number.isFinite(u)&&Number.isFinite(v)&&u*v<0&&Math.abs(u+v)<0.005;
  }
  function internalMatch(ctx,ids,bankDay) {
    need(Array.isArray(ids)&&ids.length===2&&ids[0]<ids[1],'请选择两条不同的原件转账流水。');
    const pair=ids.map(id=>ctx.flowMap.get(id));
    for(const f of pair){
      eligible(ctx,f);
      const c=classification(ctx,f);
      need(c.type==='transfer'&&!c.conflict&&!c.owner&&!f.manual_pair&&f.origin_evidence,
        '仅对账须使用有原件、无其他业务的实际转账流水。');
      need(!decisionFor(f)||decisionFor(f).route==='transfer_reconcile'&&same(decisionFor(f).transfer_flow_ids,ids),
        '转账已用于其他确认。');
    }
    const [a,b]=pair,ca=cashMapping(ctx,a),cb=cashMapping(ctx,b),E=g.JEEngine;
    const orig=f=>E.toCents(E.projectAmounts(f,ctx.master).amount_rounded);
    const sameDay=bankDay?E.validDate(bankDay)&&within(bankDay,ctx.opts.period)&&!locked({...a,date:bankDay},ctx.opts)&&
      a.date.slice(0,7)===bankDay.slice(0,7)&&b.date.slice(0,7)===bankDay.slice(0,7):a.date===b.date;
    need(a.entity===ctx.book.name&&a.entity===b.entity&&a.currency===b.currency&&sameDay&&ca?.code&&ca.code===cb?.code&&
      text(a.acct)&&text(b.acct)&&(a.bank!==b.bank||a.acct!==b.acct||!bankDay&&sameAccountRounding(a,b))&&
      orig(a)!==0&&orig(a)===-orig(b),
      '仅对账须为同日同币种、同现金科目、原币分值精确相抵的内部转账；同账号须有原表内转及分位尾差依据。');
    const so=f=>[f.cash_preprocess.original.source_id,f.cash_preprocess.original.sheet_name,f.cash_preprocess.original.source_row];
    need(!sameOrigin(a,b)&&!same(so(a),so(b)),'同一原件行不能重复。');
    return {pair,detail:pair.map(f=>[key(f.id),fingerprint(ctx,f),selected(f)])};
  }
  function reconcileInternalTransfer(d,bid,ids,input={},opts){
    const reason=text(input.reason);need(reason&&reason.length<=500,'请填实际转账的原件定位（不超过 500 字）。');
    const sorted=ids.map(key).sort(),ctx=context(d,bid,opts),day=text(input.bankDay);
    const {pair,detail}=internalMatch(ctx,sorted,day),at=new Date().toISOString();
    for(const f of pair){
      const prior=decisionFor(f),mark={...f.cash_preprocess};
      if(prior) mark.history=[...(mark.history||[]),{type:prior.type,route:prior.route,reason:prior.reason,confirmed_at:prior.confirmed_at}];
      mark.decision={type:'transfer',route:'transfer_reconcile',reason,confirmed_at:at,
        transfer_flow_ids:sorted,...(day?{transfer_bank_day:day}:{}),basis:[fingerprint(ctx,f),selected(f),null,[day,detail]]};
      g.JEBooks.put(d,'flows',{...f,cash_preprocess:mark});
    }
    return pair.map(f=>f.id);
  }
  function tinyFxBasis(ctx,f,c) {
    need(c.type==='fx'&&!c.conflict&&!c.owner&&!f.manual_pair&&f.origin_evidence,
      '仅有已核换汇原件可以登记分位尾差。');
    const m=requireMoney(ctx,f,c);
    need(m.usd===0&&(f.currency==='USD'||Number(f.fx)>0&&Number(f.fx)!==1),
      'USD 折算必须为零，非 USD 必须有原件汇率。');
    return [fingerprint(ctx,f),selected(f),null,null];
  }
  function confirmTinyFx(d,bid,id,{reason}={},opts) {
    reason=text(reason);need(reason&&reason.length<=500,'请填写尾差原件定位。');
    const ctx=context(d,bid,opts),f=ctx.flowMap.get(key(id));eligible(ctx,f);
    need(!decisionFor(f),'请先撤回现有确认。');
    const basis=tinyFxBasis(ctx,f,classification(ctx,f));
    g.JEBooks.put(d,'flows',{...f,cash_preprocess:{...f.cash_preprocess,decision:{type:'fx',route:'tiny_fx',
      reason,basis,confirmed_at:new Date().toISOString()}}});
    return [f.id];
  }
  function confirmExternalTransfer(d,bid,id,{reason,reference}={},opts) {
    reason=text(reason);reference=text(reference);
    need(reason&&reason.length<=500&&reference&&reference.length<=500,'请提供跨主体资金的签署依据及原件定位。');
    const scratch={...d,stores:{...d.stores,flows:d.stores.flows.slice()}};
    const initial=context(scratch,bid,opts),f=initial.flowMap.get(key(id));eligible(initial,f);
    const c=classification(initial,f);
    need(c.type==='transfer'&&!c.conflict&&!c.owner&&!decisionFor(f)&&!f.manual_pair&&f.origin_evidence&&f.rule_override===c.rule?.code,
      '跨主体资金须单独指定一条有效规则，并保留对手和原件。');
    const mark={...f.cash_preprocess,decision:{type:'transfer',route:'external_transfer',reason,external_ref:reference,
      rule_code:c.rule?.code,confirmed_at:new Date().toISOString(),basis:[]}};
    const replacement={...c.projected,rule_code:c.rule.code,include:true,cash_preprocess:mark};
    g.JEBooks.put(scratch,'flows',replacement);
    g.JEBookOps.confirmGolden(scratch,bid,[id],reason,opts);
    const ctx=context(scratch,bid,opts),next=ctx.flowMap.get(key(id)),p=evaluate(ctx,next);
    need(p.eligible,p.message);
    g.JEBooks.put(d,'flows',{...next,cash_preprocess:{...mark,decision:{...mark.decision,basis:p.basis}}});
    return [f.id];
  }

  const feeReceiptError='这笔资金是转入，不能登记为费用付款。请按实际用途选类；若为费用退款，请核对原费用并按冲回规则处理。';
  const feeReceipt=c=>c.type==='fee'&&Number(c.projected.amount)>0;
  function evaluate(ctx,f,proposal={}) {
    const prior=decisionFor(f), choice=proposal.selection===undefined?selected(f):proposal.selection;
    const c=classification(ctx,f,choice), {type,route}=c;
    const baseline={flow:f,...c};
    try {
      eligible(ctx,f,proposal.event_key);
      need(!c.conflict,'来源包含「'+TYPES[c.guarded]+'」证据，不能转作其他单笔业务；请先核实原件。');
      need(route==='business'||!c.owner,'已有分红／费用业务记录，请先核对或撤销原业务确认。');
      need(!feeReceipt(c),feeReceiptError);
      const money=['exclude','transfer_reconcile'].includes(route)?null:requireMoney(ctx,f,c), links=[];
      let basisDetail=null, ref={};
      if(route==='tiny_fx'){
        tinyFxBasis(ctx,f,c);
      } else if(route==='transfer_reconcile'){
        const ids=prior?.transfer_flow_ids,day=prior?.transfer_bank_day||'',{pair,detail}=internalMatch(ctx,ids,day);
        links.push(...pair.filter(x=>key(x.id)!==key(f.id)));ref={transfer_flow_ids:ids,...(day?{transfer_bank_day:day}:{})};
        basisDetail=[day,detail];
      } else if(route==='allocation') {
        const group=proposal.allocation_flow_ids??(proposal.peer_flow_id!=null?[key(f.id),key(proposal.peer_flow_id)]:allocationIds(f,prior));
        need(Array.isArray(group)&&group.length>=2&&group.length<=64,'待核对券商分配：请选择 1 至 63 条实际对手流水。');
        const ids=[...new Set(group.map(key))].sort(), ownId=key(f.id);
        need(ids.length===group.length&&ids.includes(ownId),'分配组含重复或缺失流水。');
        const chosen=[], accounts=new Set(), sources=new Set();
        for(const id of ids){
          const member=ctx.flowMap.get(id);
          eligible(ctx,member);
          const selectedType=id===ownId?choice:proposal.group_selections?.has(id)?proposal.group_selections.get(id):selected(member);
          const x=id===ownId?c:classification(ctx,member,selectedType);
          need(x.type===type&&!x.conflict&&!x.owner&&!member.manual_pair,'对手类型须为券商结息分配，且没有其他业务或配对。');
          const vm=id===ownId?money:requireMoney(ctx,member,x);
          need(f.bank===member.bank&&f.currency===member.currency&&f.date===member.date&&text(member.acct)&&!accounts.has(text(member.acct))&&
            money.mapping.code===vm.mapping.code&&vm.orig!==0&&vm.usd!==0,'须同券商、同日同币种、同现金科目，且各子账户不同。');
          const existing=decisionFor(member);
          need(!existing||existing.route==='allocation'&&same(allocationIds(member,existing),ids),'对手已用于其他确认，请先撤回。');
          accounts.add(text(member.acct));
          const o=member.cash_preprocess.original;
          const source=JSON.stringify([o.source_id,o.sheet_name,o.source_row]);
          need(!sources.has(source)&&!chosen.some(prior=>sameOrigin(prior.member,member)),'分配组不能重复使用同一原表行。');
          sources.add(source);
          chosen.push({id,member,selectedType,vm});
        }
        const orig=chosen.reduce((n,x)=>n+BigInt(x.vm.orig),0n), usd=chosen.reduce((n,x)=>n+BigInt(x.vm.usd),0n);
        const pos=chosen.filter(x=>x.vm.orig>0).length;
        need(orig===0n&&usd===0n&&(pos===1||pos===chosen.length-1),'须一笔对多笔，且原币和 USD 分别精确相抵。真实结息请保留为单独流水。');
        links.push(...chosen.filter(x=>x.id!==ownId).map(x=>x.member));
        ref={allocation_flow_ids:ids,...(links.length===1?{peer_flow_id:links[0].id}:{})};
        basisDetail=chosen.map(x=>[x.id,fingerprint(ctx,x.member),x.selectedType]);
      } else if(route==='pair'&&f.manual_pair?.kind==='fx_group') {
        const ids=fxIds(f);
        need(type==='fx'&&ids.includes(key(f.id))&&same(ids,(ctx.links.get(f.manual_pair.key)||[]).map(f=>key(f.id)).sort()),
          '换汇对手清单已变化，请撤回后重新确认。');
        const group=fxGroup(ctx,ids,f.manual_pair,true);
        need(group.ok,group.message);
        links.push(...ids.filter(id=>id!==key(f.id)).map(id=>ctx.flowMap.get(id)));
        ref={fx_flow_ids:ids};basisDetail={fx_group:group.details};
      } else if(route==='pair') {
        const pairKey=f.manual_pair?.key, ids=pairKey?ctx.links.get(pairKey)||[]:[];
        const peer=ids.find(r=>key(r.id)!==key(f.id));
        need(peer&&key(peer.id)!==key(f.id),'待配对：请从原始流水确认实际对手；自动候选不算确认。');
        eligible(ctx,peer);
        const pc=classification(ctx,peer,proposal.peer_selection===undefined?selected(peer):proposal.peer_selection);
        need(pc.type===type&&!pc.conflict&&!pc.owner,'对手流水类型不同、已登记其他业务或与来源冲突。');
        requireMoney(ctx,peer,pc);
        need(ids.length===2&&pairKey&&same(f.manual_pair,peer.manual_pair),'未找到两笔一致的有效手动配对。');
        const mode=type==='fx'?'fx_convert':'internal_transfer';
        need(c.rule?.pairing?.mode===mode&&pc.rule?.pairing?.mode===mode&&c.rule.code===pc.rule.code,'两笔未采用同一条对应的换汇或转账规则。');
        readyRule(ctx,f,c);readyRule(ctx,peer,pc);readyGolden(ctx,f,c);readyGolden(ctx,peer,pc);
        const check=g.JEEngine.previewManualPair({...c.projected,include:true},{...pc.projected,include:true},
          c.rule,pc.rule,ctx.idx,ctx.master,f.manual_pair);
        need(check.ok&&g.JEWorkflow.voucherBalance(check.voucher).balanced&&within(check.voucher.date,ctx.opts.period),check.message||'配对分录不平或凭证日期不在本期。');
        const o=f.cash_preprocess.original, p=peer.cash_preprocess.original;
        need(!sameOrigin(f,peer)&&!same([o.source_id,o.sheet_name,o.source_row],[p.source_id,p.sheet_name,p.source_row]),'两边引用同一原表行，不能作为独立的对手流水。');
        links.push(peer);ref={peer_flow_id:peer.id};
        basisDetail=[fingerprint(ctx,peer),proposal.peer_selection===undefined?selected(peer):proposal.peer_selection,snapshot(pc.rule,RULE_FIELDS)];
      } else if(route==='business') {
        need(c.owner&&c.owner.value.category===c.business,'请先在对应业务入口保存到账或付款，并确认直接入损益或核销依据。');
        need(!f.manual_pair,'已参与配对，请先核对并解除原配对。');
        readyGolden(ctx,f,c);
        g.JEBusinessLedger.preview(ctx.d,c.owner);
        ref={business_event_id:c.owner.id};basisDetail=businessFacts(c.owner.value);
      } else if(route==='investment') {
        need(!f.manual_pair,'投资交收不可同时关联银行配对。');
        const event=tradeMatch(ctx,f,c,money,proposal.event_key??prior?.event_key);
        ref={event_key:event.key};basisDetail=snapshot(event,EVENT_FIELDS);
      } else {
        need(!f.manual_pair,'已参与配对，请先核对并解除原配对。');
        if(type==='investment_distribution'){
          need(money.orig>0&&money.usd>0,'投资分配须为到账，退款或冲销请使用对应处理。');
          need(c.rule,'请在当前表单填写本金、收益和分配依据后确认。');
        }
        if(c.rule?.code.startsWith('CASH_DIST_'))
          need(type==='investment_distribution'&&c.rule.code==='CASH_DIST_'+f.id,'投资分配/赎回拆分规则仅适用原流水。');
        if(c.rule?.code.startsWith('CAP_REDEMP_'))
          need(type==='capital_redemption'&&c.rule.code==='CAP_REDEMP_'+f.id,'投资人赎回/分配拆分规则仅适用原流水。');
        readyRule(ctx,f,c);
        const capital=Object.hasOwn(capitalRules,type)?capitalRules[type]:null;
        if(capital){
          need(money.orig*capital.sign>0&&money.usd*capital.sign>0,
            capital.label+(capital.sign>0?'须为到账。':'须为付款。'));
          const contribution=type==='investment_contribution'&&c.rule.code===contributionCode;
          const capSplit=type==='capital_redemption'&&c.rule.code==='CAP_REDEMP_'+f.id;
          need(c.rule.code===capital.code||(contribution&&validContributionRule(c.rule))||capSplit,'请选择本账套适用的'+capital.label+'规则。');
          if(contribution)need(text(f.project)&&text(f.project).length<=200,'请填写投资项目。');
        }
        if(route==='external_transfer'){
          need(text(prior?.external_ref)&&prior.external_ref.length<=500&&f.origin_evidence&&f.rule_override===c.rule.code&&
            c.rule.action!=='exclude'&&(!c.rule.pairing?.mode||c.rule.pairing.mode==='none')&&money.orig&&money.usd,
            '跨主体资金须有签署依据，并明确指定单笔凭证规则。');
          ref={external_ref:prior.external_ref};basisDetail=prior.external_ref;
        }
        if(type==='other') need(c.overridden&&!!f.rule_override,'其他类型须人工选择业务类型或明确指定适用规则。');
        if(type==='interest') need(money.orig!==0&&money.usd!==0,'请核实结息金额和汇率。');
        if(type==='fee'){
          const carryNative=g.JEEngine.zeroUsdCustody(c.projected,c.rule,ctx.master);
          if(c.rule?.code==='CUSTODY_FEE'&&money.usd===0&&!carryNative)
            fail('托管费折算为 USD 0.00 时，请核对原币金额和有效汇率。');
          need(money.orig<0&&(money.usd<0||carryNative),'费用须为付款；退款或更正请选择合适的人工类型。');
        }
        if(type==='dividend_tax') need(money.orig<0&&money.usd<0&&
          (c.rule.code==='WITHHOLDING_TAX'||c.overridden),'预扣税须为付款，并选用对应的预扣税规则。');
        if(route==='rule'||route==='external_transfer') {
          readyGolden(ctx,f,c);
          const attempt=g.JEEngine.generateVouchers([{flow:{...c.projected,rule_code:c.rule.code,include:true},rule:c.rule}],ctx.idx,ctx.master);
          need(!attempt.errors.length&&(attempt.skipped.length===1||
            attempt.vouchers.length===1&&g.JEWorkflow.voucherBalance(attempt.vouchers[0]).balanced),
            attempt.errors[0]?.msg||'当前规则不能产生借贷平衡的分录。');
          const v=attempt.vouchers[0];
          if(capital) {
            const counter=v?.lines.find(l=>text(l.code)===capital.account);
            const nonCash=v?.lines.filter(l=>text(l.code)!==money.mapping.code)||[];
            const capSplitOk=type==='capital_redemption'&&c.rule.code==='CAP_REDEMP_'+f.id&&
              v?.lines.length>=2&&v?.lines.length<=3&&nonCash.length>=1&&nonCash.every(l=>l.dr_cr==='D');
            need((v?.lines.length===2&&counter?.dr_cr===(capital.sign>0?'C':'D'))||capSplitOk,
              '单笔分录须使用对应的认购款或投资成本科目。');
          }
          if(v) {
            const chart=new Set(ctx.coa.filter(a=>a.entity===f.entity).map(a=>text(a.code)));
            const cash=v.lines.filter(l=>text(l.code)===money.mapping.code&&l.currency===f.currency);
            const total=k=>cash.reduce((n,l)=>n+(l.dr_cr==='D'?1:-1)*l[k],0);
            need(v.lines.every(l=>text(l.code)===money.mapping.code||chart.has(text(l.code))),'规则引用了缺失的科目，请核对科目映射。');
            need(cash.length&&total('amount_cents')===money.orig&&total('usd_cents')===money.usd,'规则分录未按本笔原币和 USD 金额入现金科目。');
          }
        }
      }
      const ruleCode=['rule','pair','exclude','external_transfer'].includes(route)?c.rule?.code:null;
      const basis=[fingerprint(ctx,f),choice,ruleCode?snapshot(c.rule,RULE_FIELDS):null,basisDetail];
      return {...baseline,eligible:true,basis,links,ref,ruleCode,
        quick:route==='rule'&&!choice&&!c.overridden&&['fee','interest'].includes(type)};
    } catch(e) {
      const feeRulePending=type==='fee'&&!c.conflict&&(
        (route==='business'&&!c.owner&&e.message.startsWith('请点击下方「登记费用付款」'))||
        (route==='rule'&&(/规则/.test(e.message)||/科目表无|月度汇总/.test(e.message))));
      return {...baseline,eligible:false,feeRulePending,message:e.message};
    }
  }

  const choiceType=v=>v&&typeof v==='object'?{type:v.type}:v;
  function economicBasis(basis,route) {
    if(!Array.isArray(basis)||basis.length!==4)return basis;
    const [facts,selection,rule,detail]=basis;
    const stripped=route==='business'?businessFacts(detail)
      :route==='pair'&&Array.isArray(detail)?[detail[0],choiceType(detail[1]),detail[2]]
      :route==='pair'&&Array.isArray(detail?.fx_group)?{fx_group:detail.fx_group.map(([id,f,choice])=>[id,f,choiceType(choice)])}
      :route==='transfer_reconcile'&&Array.isArray(detail?.[1])?[detail[0],detail[1].map(([id,f,c])=>[id,f,choiceType(c)])]
      :route==='allocation'&&Array.isArray(detail)?detail.map(r=>Array.isArray(r)?[r[0],r[1],choiceType(r[2])]:r)
      :detail;
    return [facts,choiceType(selection),rule,stripped];
  }
  function matches(result,decision) {
    return result.eligible&&decision&&decision.type===result.type&&decision.route===result.route&&
      (decision.rule_code??null)===(result.ruleCode??null)&&same(economicBasis(decision.basis,result.route),economicBasis(result.basis,result.route))&&
      same([decision.peer_flow_id??null,decision.business_event_id??null,decision.event_key??null,decision.allocation_flow_ids??null,decision.fx_flow_ids??null,decision.transfer_flow_ids??null,decision.transfer_bank_day??null,decision.external_ref??null],
        [result.ref.peer_flow_id??null,result.ref.business_event_id??null,result.ref.event_key??null,result.ref.allocation_flow_ids??null,result.ref.fx_flow_ids??null,result.ref.transfer_flow_ids??null,result.ref.transfer_bank_day??null,result.ref.external_ref??null]);
  }
  function status(ctx,f) {
    const history=historyKind(ctx,f);
    if(history) return {flow:f,state:'history',history};
    const disposition=sourceDisposition(ctx,f);
    if(disposition) return {flow:f,state:disposition,type:'investment',route:disposition==='settlement'?'settlement':'source_gap',
      message:disposition==='settlement'?'银行／券商资金交收仅作对账。投资凭证以券商交易资料为准。':'原始资料不足以判定证券交收。请核对原件或补充券商资料。'};
    if(!managed(f)) return reviewable(f)?{flow:f,state:'blocked',type:typeFor(f),message:'原文件、工作表或行号不足，请核对或补存来源。'}:{flow:f,state:'legacy'};
    const result=evaluate(ctx,f), decision=decisionFor(f);
    const zeroCustody=result.type==='fee'&&g.JEEngine.zeroUsdCustody(result.projected,result.rule,ctx.master);
    const zeroCustodyAuto=zeroCustody&&norm(f.cash_preprocess.original?.account_name)==='custody fees'&&
      f.amount_rounded_override==null&&f.amount_usd_override==null;
    const automatic=!decision&&(!zeroCustody||zeroCustodyAuto)&&result.eligible&&result.route==='rule'&&
      !selected(f)&&!result.overridden&&f.include_override!==false&&
      ['interest','fee','dividend_tax'].includes(result.type)&&g.JEBookOps.hasImportedCash(f);
    if(automatic)return {...result,automatic:true,state:'ready',message:zeroCustodyAuto?
      '小额托管费按规则自动通过，原币保留，折合 USD 0.00，可生成凭证。':'导入数据及规则通过，可生成凭证。'};
    let ready=matches(result,decision);
    if(ready&&result.links.length) ready=result.links.every(peer=>{
      const other=decisionFor(peer), back=evaluate(ctx,peer);
      return matches(back,other)&&(decision.transfer_flow_ids?same(other.transfer_flow_ids,decision.transfer_flow_ids):
        decision.fx_flow_ids?same(other.fx_flow_ids,decision.fx_flow_ids):
        result.route==='allocation'?same(other.allocation_flow_ids,decision.allocation_flow_ids):key(other.peer_flow_id)===key(f.id));
    });
    return {...result,state:ready?'ready':result.eligible?'review':'blocked',
      message:ready?'已完成预处理':result.message||(decision?'依据已变化，请重新确认。':
        zeroCustody?'原币金额有效，折合 USD 0.00。确认后可按原币金额制证。':'资料可核，待确认预处理。')};
  }
  function checkSelection(type,reason,fx_mode) {
    if(!type) return null;
    need(Object.hasOwn(TYPES,type),'业务类型无效。');
    need(text(reason).length<=500,'复核说明最多 500 字。');
    need(fx_mode===undefined||type==='fx'&&['usd','cross'].includes(fx_mode),'请选择有效的换汇类型。');
    return {type,reason:text(reason),...(fx_mode?{fx_mode}:{})};
  }
  function saveChoice(d,bid,id,input,opts) {
    const ctx=context(d,bid,opts), f=ctx.flowMap.get(key(id));
    eligible(ctx,f);
    const selection=checkSelection(input.type,input.reason,input.fx_mode);
    const mark=clone(f.cash_preprocess);
    // Retain the prior confirmation and its reason; a changed choice makes its basis stale.
    const next=chooseRule(ctx,f,mark,selection);
    need(!feeReceipt(classification(ctx,next,selection)),feeReceiptError);
    g.JEBooks.put(d,'flows',next);
    return selection;
  }
  function confirmSource(d,bid,id,reason,opts) {
    const ctx=context(d,bid,opts), f=ctx.flowMap.get(key(id));
    eligible(ctx,f);
    const c=classification(ctx,f);
    need(['rule','pair','business'].includes(c.route)&&!c.conflict,'当前业务不能从这里确认原件，请先核对类型。');
    const members=c.route==='pair'?ctx.links.get(f.manual_pair?.key)||[]:[f];
    need(c.route!=='pair'||members.length===(fxIds(f).length||2),'请先选择实际对手流水，再同时核对配对两边的原件。');
    const rows=members.map(member=>{
      eligible(ctx,member);
      const a=classification(ctx,member);
      need(member.origin_evidence&&!a.conflict&&a.rule?.code===c.rule?.code&&a.rule?.action!=='exclude'&&a.rule,
        '请先确认适用规则及原件定位。');
      requireMoney(ctx,member,a);
      return {...a.projected,rule_code:a.rule.code,include:true};
    });
    const indexed=new Map(rows.map(r=>[key(r.id),r]));
    const scratch={...d,stores:{...d.stores,flows:d.stores.flows.map(row=>indexed.get(key(row.id))||row)}};
    const ids=rows.map(r=>r.id), ops=g.JEBookOps;
    const count=ops.confirmGolden(scratch,bid,ids,reason,opts);
    for(const row of scratch.stores.flows) if(indexed.has(key(row.id)))g.JEBooks.put(d,'flows',row);
    return count;
  }
  function confirm(d,bid,id,input={},opts) {
    let ctx=context(d,bid,opts), f=ctx.flowMap.get(key(id));
    eligible(ctx,f,input.event_key);
    const selection=input.type===undefined?selected(f):checkSelection(input.type,input.reason,input.fx_mode);
    if(!same(selection,selected(f))) {
      // Evaluate a scratch row first so a failed confirmation makes no partial edit.
      const replacement=chooseRule(ctx,f,clone(f.cash_preprocess),selection);
      const scratch={...d,stores:{...d.stores,flows:d.stores.flows.map(row=>key(row.id)===key(f.id)?replacement:row)}};
      ctx=context(scratch,bid,opts);f=ctx.flowMap.get(key(id));
    }
    const group_selections=new Map([[key(f.id),selection]]);
    const p=evaluate(ctx,f,{...input,selection,group_selections});
    need(p.eligible,p.message);
    const reason=text(input.reason===undefined?selection?.reason:input.reason);
    need(reason.length<=500,'复核说明最多 500 字。');
    const batch=[[f,p,selection]];
    for(const peer of p.links) {
      const back=evaluate(ctx,peer,{peer_flow_id:f.id,selection:selected(peer),peer_selection:selection,group_selections,
        allocation_flow_ids:p.ref.allocation_flow_ids});
      need(back.eligible,back.message);
      batch.push([peer,back,selected(peer)]);
    }
    const at=new Date().toISOString();
    const changed=batch.map(([row,r,choice])=>{
      const mark=clone(row.cash_preprocess), prior=mark.decision;
      if(choice)mark.selection=choice;else delete mark.selection;
      const next={type:r.type,route:r.route,reason,confirmed_at:at,basis:r.basis,
        ...(r.ruleCode?{rule_code:r.ruleCode}:{}),...r.ref};
      if(matches(r,prior)&&same(selected(row),choice)&&prior.reason===reason) return row;
      if(prior) mark.history=[...(mark.history||[]),{
        type:prior.type,route:prior.route,reason:prior.reason,confirmed_at:prior.confirmed_at}];
      mark.decision=next;
      const confirmed=['rule','business','pair'].includes(r.route)&&g.JEBookOps.hasImportedCash(row)?
        {...row,rule_code:r.ruleCode||r.rule?.code||row.rule_code||null,include:true}:row;
      return {...confirmed,cash_preprocess:mark};
    });
    changed.forEach(row=>g.JEBooks.put(d,'flows',row));
    return changed.map(row=>row.id);
  }
  function reopen(d,bid,id,opts) {
    const ctx=context(d,bid,opts), f=ctx.flowMap.get(key(id));
    eligible(ctx,f);
    const decision=decisionFor(f);
    need(decision,'尚无已保存的确认。');
    const peer=ctx.flowMap.get(key(decision.peer_flow_id));
    const group=fxIds(f), recon=decision.transfer_flow_ids||[];
    const pair=group.length||recon.length?(group.length?group:recon).map(x=>ctx.flowMap.get(x)):decision.route==='allocation'
      ? [f,...allocationIds(f,decision).filter(id=>key(id)!==key(f.id)).map(id=>ctx.flowMap.get(key(id)))
        .filter(other=>other&&!isHistory(ctx,other)&&within(other.date,opts?.period)&&same(allocationIds(other),allocationIds(f,decision)))]
      : peer&&key(decisionFor(peer)?.peer_flow_id)===key(f.id)&&!isHistory(ctx,peer)&&within(peer.date,ctx.opts.period)?[f,peer]:[f];
    if(group.length)need(pair.every(row=>row&&same(row.manual_pair,f.manual_pair)&&!isHistory(ctx,row)&&within(row.date,ctx.opts.period)),
      '整组必须属于开放期间并且尚未制证。');
    if(recon.length)need(pair.every(row=>row&&same(decisionFor(row)?.transfer_flow_ids,recon)&&!isHistory(ctx,row)&&within(row.date,ctx.opts.period)),
      '转账对手须同时撤回。');
    for(const row of pair) {
      const mark=clone(row.cash_preprocess), prev=mark.decision;
      if(prev)mark.history=[...(mark.history||[]),{type:prev.type,route:prev.route,reason:prev.reason,confirmed_at:prev.confirmed_at}];
      delete mark.decision;
      const next={...row,cash_preprocess:mark};
      if(group.length){delete next.manual_pair;delete next.golden;next.pair_key='';next.pairing_unmatched=true;delete next.pairing_note;}
      g.JEBooks.put(d,'flows',next);
    }
    return pair.map(row=>row.id);
  }
  function confirmQuick(d,bid,ids,opts) {
    const ctx=context(d,bid,opts), unique=[...new Set(ids.map(key))];
    const chosen=unique.map(id=>ctx.flowMap.get(id)).map(f=>{
      eligible(ctx,f);
      const p=evaluate(ctx,f);
      need(p.eligible&&p.quick,p.message||'仅可批量确认规则明确的费用和结息。');
      return [f,p];
    });
    const at=new Date().toISOString();
    for(const [f,p] of chosen) {
      const mark=clone(f.cash_preprocess);
      if(matches(p,mark.decision)) continue;
      if(mark.decision) {
        const a=mark.decision;
        mark.history=[...(mark.history||[]),{type:a.type,route:a.route,reason:a.reason,confirmed_at:a.confirmed_at}];
      }
      mark.decision={type:p.type,route:p.route,rule_code:p.ruleCode,basis:p.basis,confirmed_at:at,reason:'批量复核来源类型及适用规则'};
      const posting=g.JEBookOps.hasImportedCash(f)?{rule_code:p.ruleCode,include:true}:{};
      g.JEBooks.put(d,'flows',{...f,...posting,cash_preprocess:mark});
    }
    return chosen.length;
  }
  function issues(d,bid,opts={}) {
    if(!(d.stores.flows||[]).some(f=>own(f,bid)&&reviewable(f))) return [];
    const ctx=context(d,bid,opts);
    return ctx.flows.filter(f=>reviewable(f)&&(!g.JEEngine.validDate(f.date)||within(f.date,opts.period))&&!isHistory(ctx,f)).flatMap(f=>{
      const r=status(ctx,f);
      if(['ready','settlement','source-gap'].includes(r.state))return [];
      const o=f.cash_preprocess?.original||original(f);
      const message=r.feeRulePending?'费用凭证：'+(r.route==='business'?'请核对借方科目或期初应付。':r.message):
        '制证检查：'+r.message.replace('待配对：请从原始流水确认实际对手；自动候选不算确认。','缺少对手交易，或同日候选未通过唯一性及金额检查。');
      return [{code:'CASH_PREPROCESS_PENDING',type:'bank',id:f.id,flow_id:f.id,flow_ids:[f.id],date:f.date,
        file:o.file_name,source:o.file_name,sheet:o.sheet_name,row:o.source_row,
        message,msg:message}];
    });
  }
  function requireReady(d,bid,date,cutoff) {
    const book=d.stores.books.find(b=>key(b.id)===key(bid));
    const period=g.JEPeriods?.periodFor(g.JEPeriods.kindFor(book),date);
    if(issues(d,bid,{period,cutoffFor:()=>cutoff}).length) fail('本期有未完成的资金流水，请先完成业务数据预处理。');
  }
  function scopedGeneration(d,bid,ids,opts={}) {
    need(Array.isArray(ids)&&ids.length>=1&&ids.length<=100&&ids.every(i=>typeof i==='string'&&/^[1-9][0-9]{0,15}$/.test(i))&&new Set(ids).size===ids.length,'请选择有效且不重复的资金流水。');
    const ctx=context(d,bid,opts), picked=new Set(ids), active=[], events=[];
    for(const id of ids){
      const f=ctx.flowMap.get(id);
      need(f&&g.JEEngine.validDate(f.date)&&within(f.date,opts.period)&&!locked(f,opts),'资金流水不属于本账套开放期间。');
      const d0=decisionFor(f);
      if(f.voucher_id&&ctx.posted.has(id))continue;
      const r=status(ctx,f);
      if(r.automatic){active.push(id);continue;}
      need((r.state==='ready'||f.needs_voucher_rebuild===true)&&f.origin_evidence&&f.include===true&&d0&&g.JEBookOps.goldenReady(f,ctx.rules),'须先保存有效的原件及预审确认：'+id);
      if(d0.route==='external_transfer'){
        need(d0.type==='transfer'&&r.ruleCode===f.rule_code&&f.rule_override===f.rule_code,'须使用已核跨主体资金及单笔入账规则。');
      }else if(d0.route==='rule'){
        need((['fee','interest'].includes(d0.type)||(['other','investment_distribution'].includes(d0.type)||Object.hasOwn(capitalRules,d0.type))&&f.rule_override===r.ruleCode)&&r.ruleCode===f.rule_code,
          '请选择已核利息、费用、投资分配或已指定规则的其他资金流水。');
      }else if(d0.route==='business'){
        const x=ctx.owners.get(id);
        const e=x?.value, target=e?.target&&g.JEBusinessLedger.entries(d,bid).find(r=>r.id===e.target)?.value;
        const open=target?.kind==='opening'&&target.category===e.category&&e.mode==='close'&&!e.tax_cents&&!e.tax_usd&&
          e.amount_cents===target.amount_cents&&e.usd_cents===target.usd_cents&&target.ccy===e.ccy;
        const dividend=d0.type==='dividend_tax'&&e?.category==='dividend'&&!e.tax_cents&&!e.tax_usd;
        need(x?.id===d0.business_event_id&&e.kind==='settlement'&&(
          d0.type==='fee'&&e.category==='expense'&&(e.mode==='direct'||open)||
          dividend&&['direct','partial','close'].includes(e.mode)),'仅可制证已核分红到账、直接付款或全额核销的定稿应付。');
        if(dividend)g.JEBusinessLedger.preview(d,x);
        events.push(x.id);
      }else if(d0.route==='pair'&&d0.type==='fx'&&d0.fx_flow_ids){
        need(same(d0.fx_flow_ids,fxIds(f))&&d0.fx_flow_ids.every(id=>picked.has(id)),'换汇必须整组制证。');
      }else if(d0.route==='pair'){
        const peer=ctx.flowMap.get(key(d0.peer_flow_id)), pd=decisionFor(peer);
        need(d0.type==='transfer'&&peer&&picked.has(key(peer.id))&&pd?.type==='transfer'&&pd.route==='pair'&&
          key(pd.peer_flow_id)===id&&f.date===peer.date&&f.currency===peer.currency&&f.currency==='USD'&&
          cashMapping(ctx,f)?.code!==cashMapping(ctx,peer)?.code,'仅可整组生成不同现金科目的同日 USD 转账。');
      }else fail('该流水仅用于对账或需单独处理：'+id);
      active.push(id);
    }
    return {active,events};
  }
  function businessVisible(ctx,f) {
    if(!ctx) return !reviewable(f);
    const state=status(ctx,ctx.flowMap.get(key(f.id))||f).state;
    return state==='history'||state==='ready'||state==='legacy'&&
      (['bookable','excluded','tiny','vouchered'].includes(f.status)||ctx.owners.has(key(f.id)));
  }
  function confirmContribution(d,bid,id,input,opts){
    const ctx=context(d,bid,opts), f=ctx.flowMap.get(key(id));
    eligible(ctx,f);
    const type='investment_contribution', reason=text(input.reason), project=text(input.project);
    need(project&&project.length<=200&&reason&&reason.length<=500,'请填写投资项目和出资依据。');
    const c=classification(ctx,f,{type,reason}), money=requireMoney(ctx,f,c);
    need(!c.conflict&&!c.owner&&!f.manual_pair&&f.origin_evidence&&money.orig<0&&money.usd<0,
      '请核对原件；对外投资出资须为尚未用于其他业务的付款流水。');
    need(ctx.coa.some(a=>a.entity===f.entity&&text(a.code)==='1211000')&&money.mapping.code!=='1211000',
      '本账套缺有效投资成本科目 1211000，请先维护科目。');
    const existing=ctx.rules.find(r=>r.code===contributionCode);
    need(!existing||validContributionRule(existing),'本账套的私募出资规则已停用或与标准分录不同，请核对凭证规则。');
    const scratch={...d,stores:{...d.stores,rules:d.stores.rules.slice(),flows:d.stores.flows.slice()}};
    if(!existing)g.JEBooks.put(scratch,'rules',{...clone(contributionRule),book_id:bid});
    const description=f.cash_preprocess.original.description??f.description;
    const mark=clone(f.cash_preprocess);
    delete mark.auto_rule;
    g.JEBooks.put(scratch,'flows',{...f,project,description,rule_override:contributionCode,include_override:true,cash_preprocess:mark});
    const ids=confirm(scratch,bid,id,{type,reason},opts);
    d.stores.rules=scratch.stores.rules;
    d.stores.flows=scratch.stores.flows;
    return ids;
  }
  function saveDistribution(d,bid,id,input,opts){
    const ctx=context(d,bid,opts), f=ctx.flowMap.get(key(id)), E=g.JEEngine;
    eligible(ctx,f);
    const reason=text(input.reason), project=text(input.project);
    need(reason&&reason.length<=500&&project&&project.length<=200,'请填写已核投资项目和分配依据。');
    const c=classification(ctx,f,{type:'investment_distribution'}), m=requireMoney(ctx,f,c);
    need(!c.conflict&&!c.owner&&!f.manual_pair&&m.orig>0&&m.usd>0,'只可拆分尚未用于其他业务的正向投资分配。');
    const capital=input.capital,income=input.income;
    need(Number.isSafeInteger(capital)&&Number.isSafeInteger(income)&&capital>=0&&income>=0&&capital+income===m.orig,
      '本金和投资收益须为非负金额，合计等于到账原币金额。');
    const chart=new Set(ctx.coa.filter(a=>a.entity===f.entity).map(a=>text(a.code)));
    const validCode=code=>/^[A-Za-z0-9_.-]+$/.test(code)&&chart.has(code)&&code!==m.mapping.code;
    need((!capital||validCode(input.costCode))&&(!income||validCode(input.incomeCode))&&
      (!(capital&&income)||input.costCode!==input.incomeCode),'请选择有效且不同的本金及收益科目。');
    const code='CASH_DIST_'+f.id, old=ctx.rules.find(r=>r.code===code);
    const capitalUsd=capital===m.orig?m.usd:capital===0?0:Number((2n*BigInt(m.usd)*BigInt(capital)+BigInt(m.orig))/(2n*BigInt(m.orig)));
    const line=(side,account,orig,usd)=>({side,account_expr:account,amount_expr:(usd/100).toFixed(2),
      amount_orig_expr:(orig/100).toFixed(2),currency_expr:'{{currency}}',desc_expr:'{{description}}',project_expr:'{{project}}'});
    const rule={...(old?{id:old.id}:{}),book_id:bid,code,name:'投资分配拆分 · '+project,enabled:true,priority:10,
      action:'voucher',direction:'fixed',tiny_policy:'keep',pairing:{mode:'none'},expression_version:'preset-v1',
      match_expr:'(1 = 0)',note:reason,
      lines:[line('debit','CASHACC()',m.orig,m.usd),
        ...(capital?[line('credit',JSON.stringify(input.costCode),capital,capitalUsd)]:[]),
        ...(income?[line('credit',JSON.stringify(input.incomeCode),income,m.usd-capitalUsd)]:[])]};
    const scratch={...d,stores:{...d.stores,rules:d.stores.rules.slice(),flows:d.stores.flows.slice()}};
    g.JEBooks.put(scratch,'rules',rule);
    g.JEBooks.put(scratch,'flows',{...f,project,rule_override:code,include_override:true});
    confirm(scratch,bid,id,{type:'investment_distribution',reason},opts);
    d.stores.rules=scratch.stores.rules;
    d.stores.flows=scratch.stores.flows;
  }
  function saveCapitalRedemption(d,bid,id,input,opts){
    const ctx=context(d,bid,opts), f=ctx.flowMap.get(key(id));
    eligible(ctx,f);
    const reason=text(input.reason);
    need(reason&&reason.length<=500,'请填写投资人赎回或分配依据。');
    const c=classification(ctx,f,{type:'capital_redemption'}), m=requireMoney(ctx,f,c);
    need(!c.conflict&&!c.owner&&!f.manual_pair&&m.orig<0&&m.usd<0,'只可对尚未用于其他业务的付款流水拆分 Redemptions 与 Capital Distributions。');
    const absOrig=Math.abs(m.orig), absUsd=Math.abs(m.usd);
    const redemption=input.redemption, distribution=input.distribution;
    need(Number.isSafeInteger(redemption)&&Number.isSafeInteger(distribution)&&redemption>=0&&distribution>=0&&redemption+distribution===absOrig,
      'Redemptions 与 Capital Distributions 须为非负金额，合计等于付款原币金额。');
    const chart=new Set(ctx.coa.filter(a=>a.entity===f.entity).map(a=>text(a.code)));
    const validCode=code=>/^[A-Za-z0-9_.-]+$/.test(code)&&chart.has(code)&&code!==m.mapping.code;
    need((!redemption||validCode(input.redemptionCode))&&(!distribution||validCode(input.distributionCode))&&
      (!(redemption&&distribution)||input.redemptionCode!==input.distributionCode),'请选择有效的 Redemptions 及 Capital Distributions 科目（同时拆两项时须为不同科目）。');
    const code='CAP_REDEMP_'+f.id, old=ctx.rules.find(r=>r.code===code);
    const redemptionUsd=redemption===absOrig?absUsd:redemption===0?0:Number((2n*BigInt(absUsd)*BigInt(redemption)+BigInt(absOrig))/(2n*BigInt(absOrig)));
    const line=(side,account,orig,usd)=>({side,account_expr:account,amount_expr:(usd/100).toFixed(2),
      amount_orig_expr:(orig/100).toFixed(2),currency_expr:'{{currency}}',desc_expr:'{{description}}',project_expr:'{{project}}'});
    const rule={...(old?{id:old.id}:{}),book_id:bid,code,name:'投资人赎回/分配拆分',enabled:true,priority:10,
      action:'voucher',direction:'fixed',tiny_policy:'keep',pairing:{mode:'none'},expression_version:'preset-v1',
      match_expr:'(1 = 0)',note:reason,
      lines:[
        ...(redemption?[line('debit',JSON.stringify(input.redemptionCode),redemption,redemptionUsd)]:[]),
        ...(distribution?[line('debit',JSON.stringify(input.distributionCode),distribution,absUsd-redemptionUsd)]:[]),
        line('credit','CASHACC()',absOrig,absUsd)
      ]};
    const scratch={...d,stores:{...d.stores,rules:d.stores.rules.slice(),flows:d.stores.flows.slice()}};
    g.JEBooks.put(scratch,'rules',rule);
    g.JEBooks.put(scratch,'flows',{...f,rule_override:code,include_override:true});
    confirm(scratch,bid,id,{type:'capital_redemption',reason},opts);
    d.stores.rules=scratch.stores.rules;
    d.stores.flows=scratch.stores.flows;
  }
  // Existing legacy expense heuristics must never override a recognized investment or broker movement.
  function typeFor(f) { return managed(f)?selected(f)?.type||identify(f.account_name,f.description):identify(f.account_name,f.description); }
  g.JECashPreprocess={VERSION,TYPES,ROUTES,enroll,managed,reviewable,original,identify,typeFor,context,status,issues,requireReady,scopedGeneration,decisionFor,archivePeriod,historyKind,
    businessVisible,suggest,saveChoice,confirmContribution,saveDistribution,saveCapitalRedemption,confirmSource,confirm,reopen,confirmQuick,settlementEvidence,brokerSettlementReference,sourceDisposition,sourceDispositions,
    previewFxGroup,confirmFxGroup,reconcileInternalTransfer,confirmTinyFx,confirmExternalTransfer};
  if(typeof module!=='undefined'&&module.exports)module.exports=g.JECashPreprocess;
})(typeof window!=='undefined'?window:globalThis);


;
/* File parsing and replacement planning are candidate-only. One server CAS saves the whole selection. */
(function (g) {
  'use strict';
  const categories = ['settings','fx','assets','bank','bank_balance','investment','investment_marks'];
  const eq = (a,b) => String(a) === String(b);
  const own = (r,id) => eq(r.book_id,id);
  const inside = (d,p) => g.JEEngine.validDate(d) && d >= p.start && d <= p.end;
  const text = v => v == null ? '' : String(v).trim();
  const copy = v => JSON.parse(JSON.stringify(v));
  const idOf = r => String(r.id);
  const modeFor = {investment:'trades',investment_marks:'marks',fx:'fx',assets:'assets'};
  const newCandidate = d => ({...d,stores:Object.fromEntries(Object.entries(d.stores).map(([key,rows])=>
    [key,key==='sources' ? rows.slice() : copy(rows)]))});
  const ordinal=v=>text(v).replace(/^0+(?=[0-9]+$)/,'');
  const bySource=(r,book)=>r.source_row==null?[]:[r.source_id,r.sheet_content_sha256].flatMap((id,i)=>id?
    [JSON.stringify([book,i,id,r.sheet_name||r.source_sheet||'',ordinal(r.source_row)])]:[]);
  function sheetFingerprint(detail,name){
    const normalized=[];
    detail.rows.forEach((row,i)=>{
      let end=row.length;
      while(end&&[null,undefined,''].includes(row[end-1]))end--;
      if(end)normalized.push([detail.row_numbers[i],row.slice(0,end)]);
    });
    return g.JESources.sha256Text(JSON.stringify([name,normalized]));
  }
  function origin(r,book) {
    const o=r.origin_evidence;
    if(!o||!o.row)return null;
    return {key:JSON.stringify([book,text(o.sha256).toLowerCase(),ordinal(o.row)]),
      scope:[text(o.sheet),text(o.section),o.sheet||o.section?'':ordinal(o.page)],leg:text(o.leg_id)};
  }
  // A legacy locator with an absent section/leg cannot establish a distinct record.
  const overlaps=(a,b)=>a?.key && a.key===b?.key &&
    !a.scope.some((x,i)=>x&&b.scope[i]&&x!==b.scope[i]) && !(a.leg&&b.leg&&a.leg!==b.leg);
  const content=(table,r)=>JSON.stringify([table,...['entity','bank','acct','currency','date','kind','amount','balance','description',
    'account_name','project','amount_inputs','cash_mapping_inputs','trade_id','bank_reference'].map(k=>r[k]??null)]);
  const norm=v=>text(v).normalize('NFKC').toLowerCase().replace(/\s+/g,' ');
  const bankLabel=v=>norm(v).replace(/[.\s]/g,'');
  const institution=v=>bankLabel(norm(v).split(/\s+-\s+/)[0]);
  const sameBank=(a,b)=>bankLabel(a)===bankLabel(b) ||
    (institution(a)===institution(b)&&[a,b].some(x=>bankLabel(x)===institution(x)));
  const acct=r=>text(r.acct);
  const ccy=r=>text(r.currency).toUpperCase();
  const rawAmount=r=>r.amount_inputs?.amount??r.amount;
  const sourceMemo=r=>r.cash_migration_memo??r.cash_preprocess?.original?.description??r.settlement_correction?.snapshot?.description??r.description;
  const canonicalCashAccountName=v=>{
    const n=norm(v);
    return {'申购/缴款':'Capital Subscription','capital subscription':'Capital Subscription',
      '对外投资':'Investment Contribution','investment contribution':'Investment Contribution',
      '提取/赎回':'Capital Redemption / Distribution','capital redemption':'Capital Redemption / Distribution','capital distribution':'Capital Redemption / Distribution','capital redemption / distribution':'Capital Redemption / Distribution',
      '对外投资赎回':'Investment Distribution / Redemption','investment redemption':'Investment Distribution / Redemption','investment distribution':'Investment Distribution / Redemption','investment distribution / redemption':'Investment Distribution / Redemption',
      'investment':'Security Trade','security trade':'Security Trade',
      'cash held at ib - usd':'USD FX transfer','usd fx transfer':'USD FX transfer',
      'accruals':'Fees','fees':'Fees',
      'internal transfer (pending supporting)':'Related Party Transfer','internal transfer(pending supporting)':'Related Party Transfer','related party transfer':'Related Party Transfer'}[n] || text(v).normalize('NFKC');
  };
  const canonicalCashText=v=>{
    let s=text(v);
    if(s.includes(' | ')){
      const parts=s.split(' | '), head=parts[0].trim(), tail=parts.slice(1).join(' | ');
      if(head&&/[㐀-鿿]/.test(tail))s=head;
    }
    return s.replace(/\s买入\s/g,' Buy ');
  };
  const memo=r=>norm(canonicalCashText(sourceMemo(r)));
  const explicitRef=r=>text(r.bank_reference||r.trade_id);
  const reference=r=>explicitRef(r)||text(text(sourceMemo(r)).match(/(?:^|[^\p{L}\p{N}])(?:bank ref(?:erence)?|transaction (?:id|ref(?:erence)?)|execution id|银行参考号|交易编号)\s*[:=#：]\s*([a-z0-9][a-z0-9_.-]*)/iu)?.[1]);
  const refsMatch=(a,b)=>reference(a)&&reference(b)&&reference(a)===reference(b);
  const differentRefs=(a,b)=>reference(a)&&reference(b)&&!refsMatch(a,b);
  const knownAccount=r=>!!(acct(r)&&institution(r.bank)&&institution(r.bank)!=='tbd'&&ccy(r));
  const sameAccountNumber=(a,b)=>a.entity===b.entity&&acct(a)===acct(b)&&sameBank(a.bank,b.bank);
  const sameAccount=(a,b)=>sameAccountNumber(a,b)&&ccy(a)===ccy(b);
  const cashReport=r=>!!(r.cash_source_date||r.cash_audit||r.anchor_day);
  const fileBase=v=>norm(text(v).split(/[\\/]/).at(-1));
  const strongOriginal=r=>/^[a-f0-9]{64}$/i.test(r.origin_evidence?.sha256||'')&&!!text(r.origin_evidence?.row);
  const checkDay=r=>r.cash_source_date||r.anchor_day||r.date;
  const checkKind=r=>r.anchor_day?'ending':(r.kind||r.checkpoint_type);
  const statedCheckDay=r=>{
    const m=text(r.description).match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})\s+(opening|ending)$/i);
    const day=m&&[m[1],m[2].padStart(2,'0'),m[3].padStart(2,'0')].join('-');
    return day&&norm(m[4])===checkKind(r)&&g.JEEngine.validDate(day)?day:null;
  };
  const nearAnchor=(a,b)=>checkKind(a)===checkKind(b)&&
    (checkDay(a)===checkDay(b)||statedCheckDay(a)===checkDay(b)||statedCheckDay(b)===checkDay(a));
  const sameBalance=(a,b)=>Number.isFinite(a.balance)&&Number.isFinite(b.balance)&&g.JEEngine.toCents(a.balance)===g.JEEngine.toCents(b.balance);
  function cashRowSignature(r){
    const a=g.JEAccountMapping, currency=ccy(r);
    return g.JEImportRows.signature([r.entity,bankLabel(a.sourceBank(r.entity,r.bank,r.acct,currency)),
      acct(r),r.date,currency,r.amount,canonicalCashAccountName(r.account_name),canonicalCashText(r.description),r.fx_commission?.usd]);
  }
  function compatibleOriginal(table,r,item,sharedOriginal) {
    const old=item.r;
    if(table!==item.table)return false;
    if(!cashReport(r)&&!cashReport(old))return content(table,r)===content(table,old);
    if(!sameAccount(r,old)||(!knownAccount(r)&&bankLabel(r.bank)!==bankLabel(old.bank)))return false;
    if(table==='checkpoints')return nearAnchor(r,old)&&sameBalance(r,old);
    // A shared immutable original can bridge a legacy cleaned copy whose date was normalized.
    const legacyDate=sharedOriginal&&r.cash_source_date!==old.cash_source_date&&
      [r,old].some(x=>!x.cash_source_date&&x.source_id);
    const dateCellConflict=r.source_id===old.source_id&&r.source_cells?.date&&old.source_cells?.date&&
      r.source_cells.date!==old.source_cells.date;
    const sameNumber=(a,b)=>a===b||sharedOriginal&&Number.isFinite(a)&&Number.isFinite(b)&&
      Math.abs(a-b)<=Math.min(0.0000001,4*Number.EPSILON*Math.max(Math.abs(a),Math.abs(b)));
    const migrated=sharedOriginal&&r.cash_migration_memo!=null&&r.date===old.date&&sameNumber(r.amount,old.amount);
    return (sameNumber(rawAmount(r),rawAmount(old))||migrated)&&memo(r)===memo(old)&&!differentRefs(r,old)&&
      (!explicitRef(r)||!explicitRef(old)||explicitRef(r)===explicitRef(old))&&
      !dateCellConflict&&(migrated||legacyDate||(r.cash_source_date||r.date)===(old.cash_source_date||old.date));
  }
  const coordinate=r=>JSON.stringify([r.entity,institution(r.bank),acct(r),ccy(r)]);
  const flowKey=(r,day=r.date)=>knownAccount(r)&&Number.isFinite(rawAmount(r))&&JSON.stringify([coordinate(r),day,rawAmount(r)]);
  const versionKey=r=>strongOriginal(r)&&fileBase(r.origin_evidence.file)&&
    JSON.stringify([r.entity,fileBase(r.origin_evidence.file),ordinal(r.origin_evidence.row)]);
  const referenceKey=r=>knownAccount(r)&&reference(r)&&JSON.stringify([coordinate(r),reference(r)]);
  const lookup=(map,key)=>key&&map.get(key)||[];
  function pushIndex(map,key,item) {
    if(!key)return;
    const list=lookup(map,key);if(!list.length)map.set(key,list);list.push(item);
  }
  function bankIndex(d,book,seed=true) {
    const transport=new Map(), originals=new Map(), cash=new Map(), checks=new Map(), versions=new Map(), refs=new Map();
    const add=(table,r)=>{
      const loc=origin(r,book), item={table,r,loc};
      for(const src of bySource(r,book))pushIndex(transport,src,item);
      pushIndex(originals,loc?.key,item);
      if(table==='flows'){
        const days=new Set([r.date,r.cash_source_date].filter(Boolean));
        if(r.settlement_correction?.status==='active'&&r.id!=null){
          const effect=g.JEStatementReconciliation?.reconciliationDay(d,book,r);
          if(effect?.effective)days.add(effect.day);
        }
        for(const day of days)pushIndex(cash,flowKey(r,day),item);
        pushIndex(refs,referenceKey(r),item);
        pushIndex(versions,versionKey(r),item);
      }else if(knownAccount(r))pushIndex(checks,coordinate(r),item);
    };
    if(seed)for(const table of ['flows','checkpoints'])for(const r of d.stores[table])if(own(r,book))add(table,r);
    return {add, matches:r=>{
      const loc=origin(r,book), exact=[...new Set(bySource(r,book).flatMap(src=>transport.get(src)||[]))];
      const same=lookup(originals,loc?.key).filter(x=>overlaps(loc,x.loc));
      return {same, all:[...new Set([...exact,...same])]};
    }, cash:r=>lookup(cash,flowKey(r)).filter(x=>sameAccount(r,x.r)),
      versions:r=>lookup(versions,versionKey(r)).filter(x=>x.loc?.key!==origin(r,book)?.key&&
        sameAccountNumber(r,x.r)&&!differentRefs(r,x.r)&&
        (refsMatch(r,x.r)||memo(r)&&memo(r)===memo(x.r)||rawAmount(r)===rawAmount(x.r)&&r.date===x.r.date)),
      refs:r=>lookup(refs,referenceKey(r)).filter(x=>sameAccount(r,x.r)),
      checks:r=>knownAccount(r)?lookup(checks,coordinate(r)).filter(x=>sameAccount(r,x.r)):[]};
  }
  function rowLocation(category,row) {
    const line=row.source_row??row.__source_row??row.row;
    return Number.isSafeInteger(line)&&line>0?{category,row:line,sheet:row.sheet_name||row.source_sheet||row.__source_sheet||''}:null;
  }
  const rowChoiceKey=(index,line)=>JSON.stringify([index,line.category,line.sheet,line.row]);
  function deferImportRow(entry,category,row) {
    const location=rowLocation(category,row);
    if(!location||!entry.defer?.(location))return false;
    tally(entry.item,category,'deferred',1,row);
    return true;
  }
  function tally(item,category,field,n=1,row=null) {
    if(row && item.locations) {
      const location=rowLocation(category,row);
      if(location) (item.locations[field]||=[]).push({
        ...location,file:row.file_name||item.name,
        ...(field==='added'?{date:row.date,currency:row.currency||row.ccy,
          amount:row.amount??row.sourceLocal??row.balance,description:row.description||row.note}:{}),
      });
    }
    item[field]=(item[field]||0)+n;
    const types=item.byCategory||={};
    const counts=types[category]||={added:0,removed:0,ignored:0};
    counts[field]=(counts[field]||0)+n;
  }
  const dateText = (date,p) => '日期 '+(date||'缺失或无效')+' 不在 '+p.start+' 至 '+p.end+' 内';
  const bounded=(period,through)=>through==null||through==='' ? period :
    (inside(through,period)?{...period,end:through}:null);
  function errMsg(result, file, row, message, severity='error', sheet='',category) {
    result.issues.push({file,row:row||null,message,severity,sheet,...(category?{category}:{})});
  }
  function matchNote(result,item,r,category,matches,reason,status) {
    const refs=matches.map(({r:old})=>({record_id:old.id??null,voucher_id:old.voucher_id??null,
      origin:old.origin_evidence??{sha256:old.source_id,file:old.file_name,sheet:old.sheet_name,row:old.source_row}}));
    const label=x=>[x.record_id!=null?'记录 '+x.record_id:'同批记录',x.voucher_id!=null?'凭证 '+x.voucher_id:'',
      x.origin?.file,x.origin?.sheet||x.origin?.section,x.origin?.page?'页 '+x.origin.page:'',
      x.origin?.row?'行 '+x.origin.row:''].filter(Boolean).join(' · ');
    errMsg(result,item.name,r.source_row,reason+'：'+refs.slice(0,6).map(label).join('；')+
      (refs.length>6?'；另有 '+(refs.length-6)+' 项':'')+'。',
      status==='conflict'?'error':status==='duplicate'?'info':'warning',r.sheet_name,category);
    const issue=result.issues.at(-1);
    Object.assign(issue,{code:status==='conflict'?'cash_origin_conflict':status==='duplicate'?'cash_already_exists':'cash_match_review',
      record_id:refs[0]?.record_id??null,voucher_id:refs[0]?.voucher_id??null,origin:r.origin_evidence??null,
      candidates:refs,source_id:r.source_id});
    if(status==='hold'){
      tally(item,category,'quarantined',1,r);
      result.quarantine.push(issue);
    }
  }
  function separateOriginal(a,b) {
    if(strongOriginal(a)&&strongOriginal(b)&&a.origin_evidence.sha256===b.origin_evidence.sha256)return true;
    return a.source_id&&a.source_id===b.source_id;
  }
  function crossCash(index,rows,matched,onMatch,onHold,onNew) {
    const entries=[], claims=new Map(), referenceClaims=new Map();
    for(const r of rows){
      const related=index.cash(r).filter(x=>!separateOriginal(r,x.r)&&!differentRefs(r,x.r)&&
        (cashReport(r)||cashReport(x.r)||strongOriginal(r)&&strongOriginal(x.r)));
      // A matching reference with a different amount/date, or a legacy date shift across
      // workbook versions, is a review candidate, never a date or amount override.
      const extra=[...new Set([...index.refs(r),...(cashReport(r)?index.versions(r):[])])].filter(x=>
        !separateOriginal(r,x.r)&&!differentRefs(r,x.r)&&!related.includes(x));
      for(const x of related){
        claims.set(x,(claims.get(x)||0)+1);
        if(refsMatch(r,x.r))referenceClaims.set(x,(referenceClaims.get(x)||0)+1);
      }
      entries.push({r,related,extra});
    }
    for(const {r,related,extra} of entries){
      const candidates=[...related,...extra];
      if(!candidates.length){onNew(r);continue;}
      const strongest=related.filter(x=>refsMatch(r,x.r));
      const eligible=strongest.length?strongest:related.filter(x=>memo(r)&&memo(r)===memo(x.r));
      const one=eligible[0];
      if(eligible.length===1&&!matched.has(one)&&!extra.length&&
        (strongest.length?referenceClaims.get(one)===1:
          related.length===1&&claims.get(one)===1)){
        matched.add(one);onMatch(r,[one]);
      }else onHold(r,candidates);
    }
  }
  function diagnostics(result,file,values,limitTo) {
    for(const d of values || []) {
      if(limitTo && d.entity && d.entity!==limitTo) continue;
      errMsg(result,file,d.source_row||d.row,d.msg||d.message,d.severity==='warn'||d.severity==='info'?'warning':'error',d.sheet||d.sheet_name||'');
    }
  }
  function sourceRecord(d,source,role) {
    const prior=d.stores.sources.find(r=>r.id===source.id);
    if(prior && prior.content_b64!==source.content_b64) throw new Error('同一 SHA 的原件字节不一致');
    g.JEBooks.put(d,'sources',prior?{...prior,names:[...new Set([prior.name,...(prior.names||[]),source.name])],
      roles:[...new Set([...(prior.roles||[]),role])]}:source);
  }
  function archiveBatch(d, source, book, category, purpose, at, sheets, flows, checkpoints) {
    const B=g.JEBooks;
    sourceRecord(d,source,purpose);
    const batch=B.put(d,'batches',{name:source.name,at,kind:purpose,purpose,origin_purpose:purpose,source_id:source.id,
      active:true,archive_only:false,sheet_names:sheets,flows,checkpoints});
    B.put(d,'batch_books',{book_id:book.id,batch_id:batch,source_id:source.id,purpose,origin_purpose:purpose,
      purpose_scoped:true,active:true,archive_only:false,at,flows,checkpoints,issues:[],period_category:category});
    return batch;
  }
  function protectedBank(d,id) {
    return new Set([
      ...d.stores.vouchers.filter(v=>own(v,id)).flatMap(v=>(v.source_ids||[]).map(String)),
      ...d.stores.meta.filter(r=>own(r,id)&&r.key==='biz.event').map(r=>String(r.value.flow_id))
    ]);
  }
  function bankProtected(r, linked) {
    return r.historical_cash || r.voucher_id || r.golden || r.manual_pair || r.custody_monthly_id ||
      r.fx_source_verified_id || r.fx_fee_verified_id || r.interest_transfer_reconciled ||
      r.cash_preprocess?.decision || r.cash_preprocess?.selection || linked.has(idOf(r));
  }
  function stageReplacement(d,book,p,selected,itemMap,result) {
    const linked=protectedBank(d,book.id), B=g.JEBooks, removed={flows:[],checkpoints:[],meta:[]};
    for(const [table,category] of [['flows','bank'],['checkpoints','bank_balance']]) {
      if(!selected.has(category)) continue;
      for(const r of d.stores[table]) if(own(r,book.id)&&inside(r.date,p)&&(r.source_id||r.batch_id||r.historical_cash)) {
        if(!r.source_id||!r.batch_id||bankProtected(r,linked)) errMsg(result,r.file_name||r.origin_evidence?.file||'原导入文件',r.source_row||r.row,
          '原有记录 '+r.date+' 缺完整原件关联，或已定稿、确认、配对、制证、关联业务，不能替换。可在业务流水中核对已有记录，或从业务页增量导入。','error',r.sheet_name,category);
        else { removed[table].push(idOf(r)); tally(itemMap.get(category),category,'removed',1,r); }
      }
    }
    const posted=new Map();
    d.stores.meta.filter(r=>own(r,book.id)&&r.key==='inv.journal').forEach(({value:v})=>{
      if(v.date>(posted.get(v.asset)||'')) posted.set(v.asset,v.date);
    });
    for(const r of d.stores.meta) {
      const v=r.value;
      if(!own(r,book.id)||!v||!['inv.event','inv.fx'].includes(r.key)||!v.source_id||!inside(v.date,p)) continue;
      const category=r.key==='inv.fx'?'fx':v.kind==='MARK'?'investment_marks':'investment';
      if(!selected.has(category)) continue;
      if(v.golden || (r.key==='inv.event' && (posted.get(v.asset)||'')>=v.date)) {
        errMsg(result,v.file_name||'原导入文件',v.source_row,'原有记录 '+v.date+' 已确认或存在同日或后续凭证，不能全量替换。','error',v.sheet_name,category);
      } else if(r.key==='inv.fx' && [...posted.values()].some(date=>date>=v.date)) {
        errMsg(result,v.file_name||'原导入文件',v.source_row,'原有汇率 '+v.date+' 可能被既有投资凭证使用，请保留汇率并改用增量。','error',v.sheet_name,category);
      } else { removed.meta.push(idOf(r)); tally(itemMap.get(category),category,'removed',1,v); }
    }
    if(result.issues.some(r=>r.severity==='error')) return;
    B.archiveQualityRefs(d,book.id,removed,'period_import_replaced');
    for(const [table,ids] of Object.entries(removed)) if(ids.length) {
      const keys=new Set(ids); d.stores[table]=d.stores[table].filter(r=>!keys.has(idOf(r)));
    }
  }
  async function bankInput(file,book,category,prepare,result,item,hasSeparateBalance) {
    const prepared=await prepare(file,'flows',book.name);
    const data={...prepared,flowSheets:prepared.flowSheets.slice()};
    let dedicated=false;
    if(category==='bank_balance' && !data.flowSheets.length) {
      for(const [name,original] of Object.entries(data.detailed||{})) {
        const at=original.rows.slice(0,20).findIndex(r=>{
          const m=g.JEImport.detectMapping(r);
          return ['entity','date','description','balance'].every(k=>m[k]!=null);
        });
        if(at<0)continue;
        data.flowSheets.push({name,detail:{...original,rows:original.rows.slice(at),row_numbers:original.row_numbers.slice(at),
          row_offset:original.row_numbers[at]-1},mapping:g.JEImport.detectMapping(original.rows[at])});
        dedicated=true;
      }
    }
    diagnostics(result,file.name,dedicated?data.headerErrors.filter(e=>e.sheet):data.headerErrors,book.name);
    const pairs=[], input=new Set();
    const bank=category==='bank';
    for(const s of data.flowSheets) {
      const parsed=g.JEImport.parseRows(s.detail,s.mapping,null,{source_id:data.source.id,sheet_name:s.name,file_name:file.name});
      pairs.push(parsed);
      const remember=row=>input.add(JSON.stringify([s.name,row.source_row]));
      if(bank)parsed.flows.filter(row=>row.entity===book.name).forEach(remember);
      if(!bank||!hasSeparateBalance)parsed.checkpoints.filter(row=>row.entity===book.name).forEach(remember);
      const balanceLines=new Set(s.detail.rows.flatMap((row,i)=>i && /(^|[^a-z])(opening|ending)(?=$|[^a-z])|期初|期末/i.test(text(row?.[s.mapping.description]))
        ? [s.detail.row_numbers?.[i] || (s.detail.row_offset||0)+i+1] : []));
      parsed.issues.filter(row=>row.source_row!==s.detail.row_numbers?.[0]&&
        (!row.entity||row.entity===book.name)&&!['warn','info'].includes(row.severity)&&
        (bank?(!hasSeparateBalance||!balanceLines.has(row.source_row)):balanceLines.has(row.source_row))).forEach(remember);
    }
    if(data.flowSheets.length&&!data.headerErrors.some(e=>!e.sheet))item.read=input.size;
    const balances=pairs.flatMap(r=>r.checkpoints);
    const owners=new Set((bank?pairs.flatMap(r=>r.flows):balances).map(r=>r.entity));
    return {data,balances,owners};
  }
  function addBank(d,book,p,entry,withBankBalance,result,at,newFlows,removedIndex) {
    const {category,file,item,parsed}=entry, isBank=category==='bank';
    // Reparse after mapping/FX have been applied. Original source cells remain the audit basis.
    const projected=g.JEBookOps.projection(d,book.id,{noSourceBytes:true}), master=g.JEBookOps.master(projected);
    const data=parsed.data, flows=[], balances=[], dailyFx=new Map(), index=bankIndex(d,book.id);
    for(const m of d.stores.meta){
      const x=m.value;
      if(m.book_id===book.id&&m.key==='inv.fx'&&x?.source_id&&Number.isFinite(x.rate)&&x.rate>0)
        dailyFx.set(x.date+'|'+x.ccy,{rate:x.rate,source_sha256:x.source_id,sheet:x.sheet_name,row:x.source_row,file:x.file_name});
    }
    const priorDay=new Date(Date.parse(p.start+'T00:00:00Z')-86400000).toISOString().slice(0,10);
    for(const sheet of data.flowSheets) {
      const isCashReport=!!sheet.detail.cash_audit;
      const batch=g.JEImport.parseRows(sheet.detail,sheet.mapping,master,{source_id:data.source.id,sheet_name:sheet.name,file_name:file.name,dailyFx,compareRows:!!entry.compareRows});
      if([...batch.flows,...batch.checkpoints].some(r=>!r.origin_evidence)){
        const contentId=sheetFingerprint(sheet.detail,sheet.name);
        for(const row of [...batch.flows,...batch.checkpoints])if(!row.origin_evidence)row.sheet_content_sha256=contentId;
      }
      const balanceLines=new Set(sheet.detail.rows.flatMap((r,i)=>i && /(^|[^a-z])(opening|ending)(?=$|[^a-z])|期初|期末/i.test(text(r?.[sheet.mapping.description]))
        ? [sheet.detail.row_numbers?.[i] || (sheet.detail.row_offset||0)+i+1] : []));
      diagnostics(result,file.name,batch.issues.filter(r=>r.source_row===sheet.detail.row_numbers?.[0]||
        (isBank?(!withBankBalance||!balanceLines.has(r.source_row)):balanceLines.has(r.source_row))),book.name);
      if(isBank)for(const f of batch.flows){
        if(isCashReport&&f.entity===book.name&&!inside(f.date,p))tally(item,'bank','ignored',1,f);
        else flows.push(f);
      }
      if(!isBank||!withBankBalance)for(const cp of batch.checkpoints){
        if(isCashReport&&cp.entity===book.name&&!inside(cp.date,p)){
          if(cp.date===priorDay&&cp.kind==='ending'){
            const anchors=index.matches(cp).all;
            const prior=index.checks(cp).filter(({r:x})=>x.date===priorDay&&(x.kind||x.checkpoint_type)==='ending'||
              x.date===p.start&&(x.kind||x.checkpoint_type)==='opening');
            if(anchors.some(x=>!compatibleOriginal('checkpoints',cp,x,false))||anchors.length>1||
                prior.some(({r:x})=>!sameBalance(x,cp))){
              matchNote(result,item,cp,'bank_balance',[...new Set([...anchors,...prior])],'期初承接冲突，请核对原件、账户及余额','conflict');
            }else if(prior.length||anchors.length){
              item.duplicates++;
              tally(item,'bank_balance','ignored',1,cp);
            }else balances.push({...cp,date:p.start,kind:'opening',anchor_day:cp.date});
          }else tally(item,'bank_balance','ignored',1,cp);
        }else balances.push(cp);
      }
    }
    const selectedFlows=flows.filter(r=>r.entity===book.name), selectedBalances=balances.filter(r=>r.entity===book.name);
    for(const r of flows) if(r.entity!==book.name) tally(item,'bank','ignored',1,r);
    for(const r of balances) if(r.entity!==book.name) tally(item,'bank_balance','ignored',1,r);
    if(isBank ? !selectedFlows.length : !selectedBalances.length) {
      errMsg(result,file.name,null,'未找到所选账套的'+(isBank?'银行流水（纯余额文件请选择「银行余额」）':'银行余额')+'。请核对主体及表头。'); return;
    }
    const changed=[], matched=new Set(), cross=[], incoming=bankIndex(d,book.id,false);
    const compareRows=entry.compareRows;
    for(const [table,rows] of [['flows',selectedFlows],['checkpoints',selectedBalances]]) {
      const category=table==='flows'?'bank':'bank_balance';
      const duplicate=(r,matches,show=false)=>{
        item.duplicates++;tally(item,category,'ignored',1,r);
        if(show)matchNote(result,item,r,category,matches,'已存在，保留原记录','duplicate');
      };
      const stage=r=>{
        index.add(table,r);
        if(!deferImportRow(entry,category,r))changed.push([table,r]);
      };
      for(const r of rows) {
        if(compareRows && table==='flows'){
          const old=compareRows.cash(cashRowSignature(r),r);
          if(old){duplicate(r,[{table,r:old}],true);continue;}
          const sameTransport=index.matches(r).all;
          if(sameTransport.length){
            matchNote(result,item,r,category,sameTransport,'同一原文件行已有不同内容，请核对导入批次','conflict');continue;
          }
          stage(r);continue;
        }
        const input=incoming.matches(r);
        if(input.all.length){
          if(input.all.length===1&&compatibleOriginal(table,r,input.all[0],input.same.includes(input.all[0])))
            duplicate(r,input.all);
          else matchNote(result,item,r,category,input.all,'同批原表记录冲突，请核对原表与映射','conflict');
          continue;
        }
        incoming.add(table,r);
        const matches=index.matches(r), current=matches.all;
        const prior=removedIndex?.matches(r);
        const existing=current.length?current:prior?.all||[];
        if(existing.length) {
          const agrees=existing.length===1&&(current.length?
            compatibleOriginal(table,r,existing[0],matches.same.includes(existing[0])):
            existing[0].table===table&&content(table,r)===content(table,existing[0].r));
          if(!agrees) {
            matchNote(result,item,r,category,existing,'原表记录冲突，请核对原表与映射','conflict');
            continue;
          }
          if(current.length){matched.add(current[0]);duplicate(r,current);continue;}
          stage(r);continue;
        }
        if(!inside(r.date,p)) { errMsg(result,file.name,r.source_row,dateText(r.date,p),'error',r.sheet_name); continue; }
        if(table==='flows'&&!removedIndex){cross.push(r);continue;}
        if(table==='checkpoints'&&!removedIndex&&cashReport(r)){
          const others=index.checks(r).filter(({r:x})=>nearAnchor(r,x)||r.date===x.date&&(r.kind||r.checkpoint_type)===(x.kind||x.checkpoint_type));
          if(others.length){
            if(others.some(({r:x})=>!sameBalance(r,x)))matchNote(result,item,r,category,others,'同账户余额检查点冲突，请核对原件','conflict');
            else duplicate(r,others);
            continue;
          }
        }
        stage(r);
      }
      if(table==='flows'&&cross.length){
        // Match one source occurrence to one saved record. Distinct rows of this input
        // remain distinct even if their economic fields are identical.
        crossCash(index,cross,matched,(r,m)=>duplicate(r,m,m.some(x=>x.r.voucher_id!=null)),
          (r,m)=>matchNote(result,item,r,category,m,'同额或参考号流水待人工核对，本行未导入','hold'),stage);
      }
    }
    if(!changed.length) return;
    const batch=archiveBatch(d,data.source,book,category,'flows',at,[...new Set(changed.map(([,r])=>r.sheet_name))],
      changed.filter(([t])=>t==='flows').length,changed.filter(([t])=>t==='checkpoints').length);
    const saved=g.JEBooks.appendNew(d,changed.map(([table,r])=>{
      const row={...r,book_id:book.id,batch_id:batch,...(table==='flows'?{file_name:r.file_name||file.name,status:'imported',include:false,voucher_id:null}:{})};
      return [table,table==='flows'&&g.JECashPreprocess?g.JECashPreprocess.enroll(row):row];
    }));
    saved.forEach((r,i)=>{if(changed[i][0]==='flows')newFlows.push(r);});
    for(const [table,r] of changed)tally(item,table==='flows'?'bank':'bank_balance','added',1,r);
  }
  const settingsOwner=(sheet,r)=>text(sheet==='Acct Mapping'?r.Entity:['科目表','银行账户'].includes(sheet)?r['主体']:r['账套主体']);
  async function addSettings(d,book,p,entry,result,at,mode,strictOwners) {
    const {file,item,parsed}=entry, canonical={};
    diagnostics(result,file.name,parsed.headerErrors,book.name);
    for(const [sheet,values] of Object.entries(parsed.canonical||{})) {
      const owner=r=>settingsOwner(sheet,r);
      const requireOwner=strictOwners||values.some(r=>owner(r));
      for(const r of values) {
        const name=owner(r);
        if(requireOwner&&!name) {
          errMsg(result,file.name,r.__source_row,'缺少账套主体。多账套读取或混合主体文件须逐行填写归属。','error',r.__source_sheet||sheet);
          continue;
        }
        if(name && name!==book.name) { tally(item,'settings','ignored',1,r); continue; }
        (canonical[sheet]||=[]).push(r);
      }
    }
    if(!Object.keys(canonical).length) { errMsg(result,file.name,null,'未找到该账套可导入的科目映射或设置。'); return; }
    const O=g.JEBookOps, state=O.projection(d,book.id,{noSourceBytes:true}), plan=g.JESettings.buildChanges(canonical,state,O.master(state),{purpose:'settings'});
    diagnostics(result,file.name,[...plan.errors,...plan.warnings],book.name);
    for(const r of plan.changes.fx) if(!inside(r.month+'-01',p))
      errMsg(result,file.name,r.source_row,dateText(r.month+'-01',p),'error',r.source_sheet);
    if(result.issues.some(r=>r.severity==='error')) return;
    const masterStores=['coa','bank_accounts','investments','fx'], prev=Object.fromEntries(masterStores.map(s=>[s,new Map(d.stores[s].map(r=>[idOf(r),r]))]));
    const batch=archiveBatch(d,parsed.source,book,'settings','settings',at,Object.keys(canonical),0,0);
    await plan.apply(O.store(d,book.id,{source_id:parsed.source.id,batch_id:batch,file_name:file.name}));
    const shape = r=>JSON.stringify(Object.fromEntries(Object.entries(r)
      .filter(([k])=>!['import_batch_id','source_refs','source_row','source_sheet','sheet_name','file_name','source_id'].includes(k)).sort(([a],[b])=>a.localeCompare(b))));
    for(const table of masterStores) d.stores[table]=d.stores[table].map(r=>{
      const old=prev[table].get(idOf(r));
      if(!old) {tally(item,'settings','added',1,r); return r;}
      if(old===r)return r;
      if(mode==='replace') {tally(item,'settings','added',1,r);return r;}
      if(shape(r)!==shape(old)) errMsg(result,file.name,r.source_row,'增量不能覆盖已有科目、映射、汇率或投资参考。请核对后改用全量模式。','error',r.source_sheet);
      else {item.duplicates++; tally(item,'settings','ignored',1,r);}
      return old;
    });
  }
  const investmentFiles = new WeakMap();
  async function parsedInvestment(file,mode) {
    let variants=investmentFiles.get(file);
    if(!variants)investmentFiles.set(file,variants=new Map());
    if(!variants.has(mode))variants.set(mode,(async()=>{
      const bytes=new Uint8Array(await file.arrayBuffer());
      return {...g.JEInvestmentData.parse(bytes,mode),source:await g.JESources.prepare(file.name,bytes,'investment')};
    })());
    return variants.get(mode);
  }
  const HEAD_NORM=v=>text(v).toLowerCase().replace(/[\s_\-./()（）]/g,'');
  const HEADER_GROUPS={
    movement:['movementtype','tradetype','交易类型'],
    quantity:['quantity','qty','数量','成交数量','股数'],
    security:['bbgid','ticker','symbol','证券代码','标的标识','securityname','标的名称','投资','投资名称'],
    settlement:['settlementdate','清算日期','交收日','结算日期'],
    price:['tradedprice','price','成交单价','单价'],
    gross:['grossccy','成交本金原币','grossusd','成交本金usd'],
    fee:['feeccy','commission','commissionccysource','expense','佣金费用','费用'],
    ccy:['ccy','currency','币种'],
    date:['movementdate','tradedate','valuationdate','date','日期','交易日期','估值日期','navasat'],
    rate:['fxccyperusd','rate','fx','原币/usd汇率','汇率'],
    entity:['subaccount','entity','主体','账套主体'],
    account:['bank','broker','银行','券商','acct','account','账号','账户'],
    balance:['balance','余额'],
    amount:['amount','金额','交易金额','发生额'],
    description:['description','摘要','说明','备注','memo'],
    kind:['investmenttype','资产类型','标的类型','投资类型'],
    code:['code','accountcode','科目代码','科目'],
    name:['name','科目名称','账户名称','名称']
  };
  const PACKAGE_ROLES={
    broker_trade:{label:'券商成交',categories:['investment']},
    cash_flow:{label:'银行流水',categories:['bank']},
    bank_balance:{label:'银行余额',categories:['bank_balance']},
    fx:{label:'每日汇率',categories:['fx']},
    assets:{label:'投资标的',categories:['assets']},
    settings:{label:'科目映射与设置',categories:['settings']},
    unknown:{label:'未识别',categories:[]}
  };
  function headerGroups(header){
    const set=new Set((header||[]).map(HEAD_NORM).filter(Boolean)), found={};
    for(const [k,list] of Object.entries(HEADER_GROUPS))found[k]=list.some(h=>set.has(HEAD_NORM(h)));
    return found;
  }
  // The role of a file comes from its sheet content, never from its name.
  function roleOf(g){
    if(g.movement&&g.quantity&&g.security&&g.date)return 'broker_trade';
    if(g.kind&&g.ccy&&g.security)return 'assets';
    if(g.code&&g.name&&g.entity&&!g.security)return 'settings';
    if(g.amount&&(g.account||g.entity)&&!g.security)return 'cash_flow';
    if(g.balance&&(g.account||g.entity)&&!g.security)return 'bank_balance';
    if(g.rate&&g.ccy&&g.date&&!g.security)return 'fx';
    return 'unknown';
  }
  async function inspectFile(file){
    const sheets=[];
    try{
      const bytes=new Uint8Array(await file.arrayBuffer());
      const wb=g.XLSX.read(bytes,{type:'array',raw:true,cellDates:false,cellFormula:false});
      for(const name of wb.SheetNames){
        const rows=g.XLSX.utils.sheet_to_json(wb.Sheets[name],{header:1,raw:true,defval:null,blankrows:true});
        const at=rows.findIndex(r=>Array.isArray(r)&&r.filter(v=>v!=null&&text(v)!=='').length>=2);
        const header=(at>=0?rows[at]:[]).map(text).filter(Boolean);
        const groups=headerGroups(header), mapping=g.JEImport.detectMapping(header);
        const role=['entity','bank','acct','date','currency','amount'].every(k=>mapping[k]!=null)&&!groups.security?
          'cash_flow':roleOf(groups);
        sheets.push({name,header,role,label:PACKAGE_ROLES[role].label,groups,
          rows:rows.filter(r=>Array.isArray(r)&&r.some(v=>v!=null&&text(v)!=='')).length,
          signature:g.JESources.sha256Text(JSON.stringify([name,header]))});
      }
    }catch(e){sheets.push({name:'',header:[],role:'unknown',label:PACKAGE_ROLES.unknown.label,groups:{},rows:0,signature:''});}
    const order=['broker_trade','cash_flow','bank_balance','fx','assets','settings'];
    const role=order.find(r=>sheets.some(s=>s.role===r))||'unknown';
    return {name:file.name,role,label:PACKAGE_ROLES[role].label,suggested_categories:PACKAGE_ROLES[role].categories,sheets,
      header_sha256:g.JESources.sha256Text(JSON.stringify(sheets.map(s=>s.signature)))};
  }
  async function inspectPackage(sources){
    const out=[];
    for(const src of sources||[]){
      const file=src&&src.file;
      if(!file||typeof file.arrayBuffer!=='function')continue;
      out.push(await inspectFile(file));
    }
    return out;
  }
  async function prepareInvestment(file,category,book,p,result,item,strictOwners,allowOtherOwners,reviewRows) {
    const mode=modeFor[category];
    let data;
    try{data=await parsedInvestment(file,mode);}
    catch(e){
      if(mode==='trades')throw new Error((e.message||String(e))+'；现金活动或期末余额资料请按「银行流水」「银行余额」导入，不能登记为投资流水');
      throw e;
    }
    const requireOwner=strictOwners||data.records.some(r=>r.owner), records=[];
    item.read=data.records.filter(r=>!r.owner||r.owner===book.name).length;
    for(const r of data.records) {
      if(requireOwner&&!r.owner) {
        const shared=['assets','fx'].includes(category)?'；无主体的共用资料可走「共用资料读取」':'';
        errMsg(result,file.name,r.source_row,'缺少账套主体（Sub_Account）'+shared+'。','error',data.sheetName);
      } else if(r.owner&&r.owner!==book.name||reviewRows&&mode==='trades'&&g.JEEngine.validDate(r.date)&&!inside(r.date,p)) {
        tally(item,r.kind==='MARK'?'investment_marks':category,'ignored',1,{...r,sheet_name:data.sheetName});
      } else records.push(r);
    }
    for(const r of records) {
      if(mode!=='assets'&&!inside(r.date,p)) errMsg(result,file.name,r.source_row,dateText(r.date,p),'error',data.sheetName);
      if(mode==='trades'&&['BUY','SELL'].includes(r.kind)) {
        if(/^(来源清算日期无效|交收日早于成交日)/.test(r.problem))
          errMsg(result,file.name,r.source_row,r.problem,'error',data.sheetName);
        else if(r.settleDate&&r.settleDate>p.end)
          errMsg(result,file.name,r.source_row,'交收日 '+r.settleDate+' 晚于本次资料截止日；本次仅收成交，交收不得视为已核。','warning',data.sheetName);
      }
    }
    if(!records.length && !(reviewRows&&mode==='trades'&&item.read) && !allowOtherOwners?.(new Set(data.records.map(r=>r.owner))))
      errMsg(result,file.name,null,'未找到所选账套的'+(mode==='fx'?'汇率':mode==='assets'?'标的':'投资记录')+'。', 'error',data.sheetName);
    return {...data,records,owners:new Set(data.records.map(r=>r.owner))};
  }
  function addInvestment(d,book,entry,result,options) {
    const {file,item,parsed}=entry, D=g.JEInvestmentData, rows=D.plan(d,parsed,book.id,options);
    for(const {r,status,message,gaps} of rows) {
      if(status==='quarantine'){
        item.quarantined=(item.quarantined||0)+1;
        result.quarantine.push({file:file.name,row:r.source_row,sheet:parsed.sheetName,
          gaps:(gaps||[]).map(x=>x.code),labels:(gaps||[]).map(x=>x.label),message});
        errMsg(result,file.name,r.source_row,message,'warning',parsed.sheetName);
        continue;
      }
      if(status==='error'||status==='locked') errMsg(result,file.name,r.source_row,message,'error',parsed.sheetName);
      else if(status==='add'&&message) errMsg(result,file.name,r.source_row,message,'warning',parsed.sheetName);
      else if(status==='duplicate') {item.duplicates++; tally(item,r.kind==='MARK'?'investment_marks':entry.category,'ignored',1,{...r,sheet_name:parsed.sheetName});}
      if(status==='add'&&gaps&&gaps.length){
        item.gaps=(item.gaps||0)+1;
        result.gaps.push({file:file.name,row:r.source_row,sheet:parsed.sheetName,
          gaps:gaps.map(x=>x.code),labels:gaps.map(x=>x.label),message:'待补要素：'+gaps.map(x=>x.label).join('、')});
      }
      if(status==='add'&&r.raw?.Original_SHA256&&['BUY','SELL'].includes(r.kind)&&!r.settleDate)
        errMsg(result,file.name,r.source_row,'未提供交收日期。可先导入成交，制证前请核同账户同币种净额及实际入账日期。','warning',parsed.sheetName);
      if(status==='add'&&r.kind==='SPLIT'&&!(r.qtyAfter>0))
        errMsg(result,file.name,r.source_row,'拆股缺有效的拆股后持仓数量。请核原持仓、拆股比例和变动数量。','warning',parsed.sheetName);
    }
    const held=rows.filter(x=>x.status==='quarantine');
    if(held.length&&held.length===rows.length){
      errMsg(result,file.name,held[0].r.source_row,'所选资料没有可登记的投资流水：'+held[0].message,'error',parsed.sheetName);
      return;
    }
    if(rows.some(x=>x.status==='error'||x.status==='locked') || !rows.some(x=>x.status==='add')) return;
    D.apply(d,parsed,book.id,options,rows);
    for(const {r,status} of rows) if(status==='add') tally(item,r.kind==='MARK'?'investment_marks':entry.category,'added',1,{...r,sheet_name:parsed.sheetName});
  }
  async function plan(base, request, options) {
    const result={ok:false,issues:[],items:[],summary:{added:0,removed:0,ignored:0,quarantined:0,gaps:0},duplicates:0,quarantine:[],gaps:[]};
    const {bookId,period,mode,sources,strictOwners,trackLines,byEntity,broker_trade_policy,package_manifest}=request||{};
    const reviewRows=request?.compareRows===true&&mode==='append';
    const exclusions=new Set(request?.excludedRows||[]), deferred=new Set();
    const book=base?.stores.books.find(b=>eq(b.id,bookId));
    const policy=broker_trade_policy==='complete'||g.JEPeriods.operatingScope(book)?.start?'complete':'legacy';
    const planOptions={...(options||{}),brokerTradePolicy:policy};
    const fail=message=>{errMsg(result,'',null,message);return {result};};
    if(!book||!g.JEPeriods.validWindow(period,g.JEPeriods.kindFor(book))) return fail('所选期间与账套会计周期不一致，请重新选择。');
    if(g.JEPeriods.operatingScope(book)?.start>period.start)return fail('历史参考期间只读；定稿请从定稿承接入口补齐。');
    const window=bounded(period,request.dataThrough);
    if(!window)return fail('资料截止日必须在所选会计周期内。');
    const cutoff=options.cutoffFor?.(book.id);
    if(cutoff && period.start<=cutoff) return fail('所选会计周期与已锁日期重叠（截至 '+cutoff+'）。');
    if(!['replace','append'].includes(mode)||!Array.isArray(sources)||!sources.length) return fail('请勾选导入类型并选择原文件。');
    const entries=[], itemMap=new Map(), explicit=new Set(sources.map(x=>x.category));
    const bookNames=new Set(base.stores.books.map(b=>b.name));
    const allowOtherOwners=byEntity===true ? owners=>owners.size>0&&!owners.has(book.name)&&[...owners].every(owner=>bookNames.has(owner)) : null;
    if(sources.length>64||sources.some(x=>!categories.includes(x.category)||!x.file||typeof x.file.arrayBuffer!=='function')) return fail('文件类型缺失或不支持；一次最多读取 64 份文件。');
    for(const {category,file} of sources) {
      const start=result.issues.length;
      const item={category,name:file.name,added:0,removed:0,ignored:0,duplicates:0,quarantined:0,gaps:0,read:null,...(trackLines?{locations:{}}:{})};
      result.items.push(item);
      try {
        const declared=(package_manifest?.files||[]).find(x=>x&&x.name===file.name&&x.role);
        if(declared){
          const seen=await inspectFile(file);
          if(seen.role!=='unknown'&&seen.role!==declared.role)
            errMsg(result,file.name,null,'导入包清单标注为「'+(PACKAGE_ROLES[declared.role]?.label||declared.role)+'」，文件内容识别为「'+seen.label+'」。请核对资料归属。','warning','',category);
        }
        let parsed, extraCategory='';
        if(category==='bank'||category==='bank_balance') {
          parsed=await bankInput(file,book,category,options.prepare,result,item,explicit.has('bank_balance'));
          if(category==='bank'&&!explicit.has('bank_balance')&&parsed.balances.some(r=>r.entity===book.name)) extraCategory='bank_balance';
        } else if(category==='settings') {
          parsed=await options.prepare(file,'settings',book.name);
          const sheets=Object.entries(parsed.canonical||{});
          if(sheets.length)item.read=sheets.reduce((n,[sheet,rows])=>n+rows.filter(r=>{
            const owner=settingsOwner(sheet,r); return !owner||owner===book.name;
          }).length,0);
          parsed={...parsed,owners:new Set(sheets.flatMap(([sheet,rows])=>rows.map(r=>settingsOwner(sheet,r))))};
        }
        else {
          parsed=await prepareInvestment(file,category,book,window,result,item,strictOwners||byEntity,allowOtherOwners,reviewRows);
          if(category==='investment'&&parsed.records.some(r=>r.kind==='MARK')) {
            if(!parsed.records.some(r=>r.kind!=='MARK'))
              errMsg(result,file.name,null,'此文件只有投资估值，请从「投资估值」导入。','error',parsed.sheetName);
            else if(explicit.has('investment_marks')) {
              item.read-=parsed.records.filter(r=>r.kind==='MARK').length;
              parsed.records=parsed.records.filter(r=>r.kind!=='MARK');
            }
            else extraCategory='investment_marks';
          }
        }
        if(byEntity===true) {
          const unknown=[...(parsed.owners||[])].filter(name=>name&&!bookNames.has(name));
          if(unknown.length)errMsg(result,file.name,null,'主体列包含未建账套：'+unknown.slice(0,8).join('、')+'。');
        }
        if(item.read===0 && allowOtherOwners?.(parsed.owners||new Set()) &&
            !result.issues.slice(start).some(r=>r.severity==='error')) {
          item.notCovered=true;
          errMsg(result,file.name,null,'文件无该主体记录，已跳过；原账套数据保留。','warning','',category);
        } else {
          if(!itemMap.has(category))itemMap.set(category,item);
          if(extraCategory&&!itemMap.has(extraCategory))itemMap.set(extraCategory,item);
          entries.push({category,file,item,parsed});
        }
      } catch(e) { errMsg(result,file.name,null,e.message||String(e)); }
      for(let i=start;i<result.issues.length;i++) result.issues[i].category=category;
    }
    const summarize=()=>{
      for(const field of Object.keys(result.summary)) result.summary[field]=result.items.reduce((n,item)=>n+item[field],0);
      result.duplicates=result.items.reduce((n,item)=>n+item.duplicates,0);
    };
    if(result.issues.some(r=>r.severity==='error')) { summarize(); return {result}; }
    if(exclusions.size&&(!reviewRows||!trackLines))return fail('逐行选择须在增量导入预览中应用。');
    if(!entries.length) {
      if(exclusions.size)return fail('待新增行已变化，请重新预览。');
      summarize();
      return {result:{...result,ok:true,noChange:true,noOwner:true,message:'所选文件无该主体记录，未写入。'},candidate:null};
    }
    const candidate=newCandidate(base), at=new Date().toISOString(), newFlows=[];
    const cashSources=new Set(entries.filter(x=>x.category==='bank').map(x=>x.parsed.data?.source?.id).filter(Boolean));
    const tradeSources=new Set(entries.filter(x=>x.category==='investment'&&x.parsed.mode==='trades')
      .map(x=>x.parsed.source?.id).filter(Boolean));
    const compareRows=reviewRows?{cash:g.JEImportRows.occurrences(
      base.stores.flows.filter(r=>own(r,book.id)),cashRowSignature,cashSources),investments:null,tradeSources}:null;
    const limit=request.dataThrough?{data_through:window.end}:{};
    const scope={book_id:book.id,kind:period.kind,start:period.start,end:period.end,mode,categories:[...itemMap.keys()],...limit,
      ...(reviewRows?{compare_rows:true}:{})};
    result.scope=scope;
    const receipt={key:'period_import',book_id:book.id,value:{period:{...period},mode,at,items:[],...limit}};
    receipt.id=g.JEBooks.put(candidate,'meta',receipt); // reserve a high ID before dropping any records
    const removedIndex=mode==='replace'?bankIndex(base,book.id):null;
    if(mode==='replace') stageReplacement(candidate,book,window,new Set(scope.categories),itemMap,result);
    if(result.issues.some(r=>r.severity==='error')) { summarize(); return {result}; }
    for(const entry of entries.sort((a,b)=>categories.indexOf(a.category)-categories.indexOf(b.category))) {
      const itemIndex=result.items.indexOf(entry.item);
      if(exclusions.size)entry.defer=line=>{
        const id=rowChoiceKey(itemIndex,line);
        if(!exclusions.has(id))return false;
        deferred.add(id);return true;
      };
      const start=result.issues.length;
      try {
        if(entry.category==='settings') await addSettings(candidate,book,window,entry,result,at,mode,strictOwners);
        else if(['bank','bank_balance'].includes(entry.category))
          addBank(candidate,book,window,{...entry,compareRows},explicit.has('bank_balance'),result,at,newFlows,removedIndex);
        else addInvestment(candidate,book,entry,result,{...planOptions,
          compareRows:entry.category==='investment'&&entry.parsed.mode==='trades'&&reviewRows&&!entry.audit,
          comparison:compareRows,comparisonBase:base});
      } catch(e) { errMsg(result,entry.file.name,null,e.message||String(e)); }
      for(let i=start;i<result.issues.length;i++) result.issues[i].category||=entry.category;
    }
    summarize();
    result.summary.deferred=result.items.reduce((n,item)=>n+(item.deferred||0),0);
    if(deferred.size!==exclusions.size)return fail('待新增行已变化，请重新预览。');
    if(result.issues.some(r=>r.severity==='error')) return {result};
    if(newFlows.length && !g.JECashPreprocess) {
      const O=g.JEBookOps, state=O.projection(candidate,book.id,{flowsOnly:true}), master=O.master(state);
      const classified=g.JEWorkflow.classify(newFlows,state.rules,master).flows;
      g.JEWorkflow.pairKeys(classified,state.rules,master);
      g.JEBooks.replaceExisting(candidate,'flows',classified);
    }
    const changed=!!(result.summary.added||result.summary.removed);
    if(changed) {
      receipt.value.items=result.items.flatMap(({byCategory,locations,read,duplicates,...item})=>byCategory ?
        Object.entries(byCategory).map(([category,counts])=>({name:item.name,category,...counts})) : [item]);
      g.JEBooks.put(candidate,'meta',receipt);
      g.JEQuality?.invalidate(candidate,[book.id]);
    }
    result.ok=true;
    result.noChange=!changed;
    if(!changed) result.message='所选资料没有可新增或替换的记录。';
    return {result,candidate:changed?candidate:null,scope};
  }
  async function planShared(base, request, options) {
    const result={ok:false,issues:[],items:[],books:[],summary:{added:0,removed:0,ignored:0}};
    const {bookIds,period,mode,sources}=request||{}, P=g.JEPeriods, D=g.JEInvestmentData, B=g.JEBooks;
    const fail=message=>{errMsg(result,'',null,message);return {result};};
    if(mode!=='append'||!Array.isArray(bookIds)||!bookIds.length||bookIds.length>100||
       new Set(bookIds.map(String)).size!==bookIds.length) return fail('请选择要应用共用资料的账套。');
    const selected=bookIds.map(id=>base.stores.books.find(b=>eq(b.id,id)));
    if(selected.some(b=>!b||!P.validWindow(period,P.kindFor(b)))) return fail('共用资料只能同时应用到会计周期相同的账套，请调整选择。');
    if(selected.some(b=>P.operatingScope(b)?.start>period.start))return fail('历史参考期间只读。');
    const window=bounded(period,request.dataThrough);
    if(!window)return fail('资料截止日必须在所选会计周期内。');
    const limit=request.dataThrough?{data_through:window.end}:{};
    for(const b of selected) {
      const cutoff=options.cutoffFor?.(b.id);
      if(cutoff && period.start<=cutoff) return fail('「'+b.name+'」所选会计周期与已锁日期重叠（截至 '+cutoff+'）。');
      if(b.quality_initialized!==true) return fail('「'+b.name+'」尚未初始化质量规则，请先到质量校验页处理。');
    }
    if(!Array.isArray(sources)||!sources.length||sources.length>64||
       sources.some(s=>!s||!['fx','assets'].includes(s.category)||typeof s.file?.arrayBuffer!=='function'))
      return fail('共用资料只接受每日汇率和投资标的文件。');
    const scope={book_ids:selected.map(b=>b.id),kind:period.kind,start:period.start,end:period.end,mode:'append_shared',
      categories:[...new Set(sources.map(s=>s.category))],...limit};
    result.scope=scope;
    const prepared=[];
    for(const {category,file} of sources) {
      const item={category,name:file.name,added:0,removed:0,ignored:0,read:null};
      result.items.push(item);
      try {
        const bytes=new Uint8Array(await file.arrayBuffer());
        const data=D.parse(bytes,modeFor[category]);
        item.read=data.records.length;
        if(!data.records.length) errMsg(result,file.name,null,'没有可读取的共用记录。','error',data.sheetName);
        for(const r of data.records) {
          if(r.owner) errMsg(result,file.name,r.source_row,'共用资料的主体列须留空；指定主体的文件请按账套读取。','error',data.sheetName);
          else if(category==='fx'&&!inside(r.date,window)) errMsg(result,file.name,r.source_row,dateText(r.date,window),'error',data.sheetName);
          else if(r.problem) errMsg(result,file.name,r.source_row,r.problem,'error',data.sheetName);
        }
        if(data.records.length) prepared.push({category,file,item,parsed:{...data,source:await g.JESources.prepare(file.name,bytes,'investment')}});
      } catch(e) {errMsg(result,file.name,null,e.message||String(e));}
    }
    if(result.issues.length) return {result};
    const candidate=newCandidate(base), at=new Date().toISOString();
    for(const book of selected) {
      const items=[], totals={bookId:book.id,name:book.name,added:0,ignored:0};
      result.books.push(totals);
      for(const {category,file,item,parsed} of prepared) {
        try {
          const rows=D.plan(candidate,parsed,book.id,options);
          for(const {r,status,message} of rows) if(status==='error'||status==='locked')
            result.issues.push({book:book.name,file:file.name,row:r.source_row,sheet:parsed.sheetName,message,severity:'error'});
          if(rows.some(x=>x.status==='error'||x.status==='locked')) continue;
          const added=rows.filter(x=>x.status==='add').length, ignored=rows.filter(x=>x.status==='duplicate').length;
          if(added) D.apply(candidate,parsed,book.id,options);
          items.push({category,name:file.name,added,removed:0,ignored});
          item.added+=added; item.ignored+=ignored;
          totals.added+=added; totals.ignored+=ignored;
        } catch(e) { result.issues.push({book:book.name,file:file.name,row:null,message:e.message||String(e),severity:'error'}); }
      }
      if(totals.added) {
        B.put(candidate,'meta',{key:'period_import',book_id:book.id,value:{period:{...period},mode:'append_shared',at,items,...limit}});
        g.JEQuality?.invalidate(candidate,[book.id]);
      }
    }
    for(const item of result.items) {
      result.summary.added+=item.added;
      result.summary.ignored+=item.ignored;
    }
    if(result.issues.length) return {result};
    result.ok=true;
    result.noChange=!result.summary.added;
    if(result.noChange) result.message='所有选中账套都已有相同资料，无需再读取。';
    return {result,candidate:result.noChange?null:candidate,scope};
  }
  const api={plan,planShared,newCandidate,inspectPackage,inspectFile,PACKAGE_ROLES,
    sameOrigin:(a,b)=>!!overlaps(origin(a,a.book_id),origin(b,b.book_id))};
  g.JEPeriodImport=api;
  if(typeof module!=='undefined'&&module.exports) module.exports=api;
})(typeof window!=='undefined'?window:globalThis);


;
/* Preview and commit the same period candidate. Investment replay retains earlier cost basis. */
(function(g){
  'use strict';
  const text=v=>v==null?'':String(v);
  const eq=(a,b)=>text(a)===text(b);
  const within=(date,p)=>g.JEEngine.validDate(date)&&date>=p.start&&date<=p.end;
  const typesAllowed=['bank','investment'];
  function makeIssue(type, item, reason) {
    return {type,date:item?.date,row:item?.source_row||item?.row,
      message:reason||item?.msg||item?.message||'待复核',
      source:item?.file_name||item?.file||item?.source||item?.source_refs?.[0]?.file_name||'',
      sheet:item?.sheet_name||item?.sheet||item?.source_refs?.[0]?.sheet_name||'',
      id:item?.id,...(type==='bank'&&item?.flow_id!=null?{flow_id:item.flow_id}:{}),
      ...(type==='investment'&&item?.key?{event_key:item.key}:{})};
  }
  // Only called with groups derived from original bytes by the local service.
  function q3SpecialPlan(base, book, period, flowIds, groups) {
    const B=g.JEBooks,E=g.JEEngine;
    const flows=new Map(base.stores.flows.filter(f=>f.book_id===book.id).map(f=>[text(f.id),f]));
    const vouchers=base.stores.vouchers.filter(v=>v.book_id===book.id);
    const occupied=new Set(vouchers.flatMap(v=>(v.source_ids||[]).map(text)));
    const ids=groups.flatMap(x=>x.flow_ids);
    if(groups.length!==3 || groups[0].type!=='custody' || groups[1].type!=='custody' || groups[2].type!=='fx' ||
       ids.length!==18 || new Set(ids).size!==18 || JSON.stringify(ids)!==JSON.stringify(flowIds) ||
       ids.some(id=>!flows.has(id)||occupied.has(id)||flows.get(id).voucher_id||!within(flows.get(id).date,period)))
      throw new Error('专项来源不完整、已入账或在会计期间外');
    const master={coa:base.stores.coa.filter(r=>r.book_id===book.id),
      bank_accounts:base.stores.bank_accounts.filter(r=>r.book_id===book.id)};
    const d=g.JEPeriodImport.newCandidate(base);
    for(const {type,flow_ids,basis} of groups) {
      if(!within(basis.date,period))throw new Error('专项凭证日期在会计期间外');
      const batch=flow_ids.map(id=>flows.get(id));
      let v, link;
      if(type==='custody'){
        const old=vouchers.find(v=>v.id===basis.supplement.prior_voucher_id);
        if(!old?.custody_monthly)throw new Error('缺旧托管费凭证');
        v=E.q3CustodySupplement(batch,old.source_ids.map(id=>flows.get(text(id))),old,master,basis);
        link='custody_monthly_id';
      } else {
        v=E.verifiedFxSource(batch,master,basis);
        const cmp=basis.daily_comparison, paid=v.lines.find(l=>l.currency==='JPY');
        const daily=-E.toCents(paid.amount_cents/100/cmp.rate_source.rate);
        if(daily!==cmp.day_jpy_usd_cents || -paid.usd_cents!==cmp.booked_jpy_usd_cents ||
           -paid.usd_cents-daily!==cmp.bridge_usd_cents)
          throw new Error('换汇日汇率比较桥与复算不符');
        link='fx_source_verified_id';
      }
      if(!g.JEWorkflow.voucherBalance(v).balanced)throw new Error('专项凭证借贷不平');
      v.id=B.put(d,'vouchers',v);
      v.no='JE-'+v.period+'-'+String(v.id).padStart(5,'0');
      B.put(d,'vouchers',v);
      for(const f of batch)B.put(d,'flows',{...f,voucher_id:v.id,status:'vouchered',[link]:v.id});
    }
    return {result:{ok:true,created:3,issues:[],summary:{bank:3,investment:0,blocked:0,skipped:0}},candidate:d};
  }
  async function plan(base,request,options) {
    options=options||{};
    const {bookId,period,types,includePreview,flowIds}=request||{}, book=base?.stores.books.find(b=>eq(b.id,bookId));
    const issues=[], summary={bank:0,investment:0,blocked:0,skipped:0};
    const fail=message=>({result:{ok:false,created:0,issues:[{message}],summary}});
    if(!book||!g.JEPeriods.validWindow(period,g.JEPeriods.kindFor(book)))return fail('所选期间与账套会计周期不一致，请重新选择。');
    if(!Array.isArray(types)||!types.length||types.some(t=>!typesAllowed.includes(t))||new Set(types).size!==types.length)
      return fail('请选择要生成的凭证类型。');
    const archived=base.stores.meta.find(r=>r.book_id===book.id&&r.key==='historical_opening_tb'&&r.value?.archive_mode==='source_final')?.value?.archive_period;
    if(archived&&period.start<=archived.end&&period.end>=archived.start)
      return fail('本期已承接定稿凭证，请在「审查凭证」查看；不会再次制证。');
    if(g.JEPeriods.operatingScope(book)?.start>period.start)return fail('历史参考期间只读，不参与本期制证。');
    const cutoff=options.cutoffFor?.(book.id);
    if(cutoff&&period.start<=cutoff)return fail('所选期间包含已锁日期（截至 '+cutoff+'），请改选开放期间。');
    if(options.q3SpecialGroups!==undefined){
      if(types.length!==1||types[0]!=='bank')return fail('原件专项只处理资金来源。');
      try{return q3SpecialPlan(base,book,period,flowIds,options.q3SpecialGroups);}
      catch(e){return fail(e.message);}
    }
    const P=g.JECashPreprocess;
    let scoped=null;
    if(flowIds!==undefined){
      if(types.length!==1||types[0]!=='bank')return fail('分批制证只处理资金来源。');
      try{scoped=P.scopedGeneration(base,book.id,flowIds,{...options,period});}
      catch(e){return fail(e.message);}
      if(!scoped.active.length)return {result:{ok:false,created:0,issues:[],summary,noChange:true}};
    }
    const pending=!scoped&&types.includes('bank')?(P?.issues(base,book.id,{...options,period})||[]):[];
    const selected=types;
    const d=g.JEPeriodImport.newCandidate(base), O=g.JEBookOps, D=g.JEInvestmentData, Q=g.JEQuality;
    // Always check the currently saved inputs. A stale result never authorizes posting.
    if(Q&&!scoped) {
      if(book.quality_initialized!==true) return fail('请先在「核对与关账 → 质量校验」初始化账套质量规则。');
      try { Q.blockingFlowIds(d,book.id); }
      catch(e) { return fail(e.message||'当前质量检查未完成。请到「核对与关账」查看。'); }
    }
    if(selected.includes('investment')) {
      const result=D.generation(d,book.id,period.end,true,false,{...options,fromDate:period.start});
      summary.investment=result.ready.length;
      summary.investmentMatched=result.matched;
      summary.investmentManual=result.manual;
      const seen=new Set();
      if(result.matched||result.manual)issues.push({severity:'warning',message:'区间已复算：沿用 '+result.matched+' 张相符自动凭证，保留 '+result.manual+' 张手工投资凭证。'});
      for(const x of result.issues) {
        const e=x.event, key=JSON.stringify([e.key,x.reason]);
        if(seen.has(key)||e.date>period.end)continue;
        seen.add(key);
        const reason=e.date && e.date<period.start?'前期投资依据：'+x.reason:x.reason;
        issues.push(makeIssue('investment',e,reason));
      }
    }
    if(selected.includes('bank')) {
      const r=await O.generate(d,[book.id],{...options,period,...(scoped?{scopedFlowIds:scoped.active}:{})});
      summary.bank=r.created; summary.skipped=r.skipped;
      const rows=new Map(d.stores.flows.filter(f=>eq(f.book_id,book.id)).map(f=>[text(f.id),f]));
      for(const error of r.errors)issues.push(makeIssue('bank',{...rows.get(text(error.flow_id)),...error}));
      const affected=new Set(r.errors.flatMap(e=>e.flow_ids||[e.flow_id]).map(text));
      const B=g.JEBusinessLedger, business=B?.entries(d,book.id)||[], existing=new Set((B?.journals(d,book.id)||[]).map(j=>j.biz_event_id));
      const rules=O.rows(d,'rules',book.id), linked=new Set(business.map(x=>text(x.value.flow_id)));
      for(const f of rows.values()) if(!scoped&&within(f.date,period)&&!f.historical_cash&&!f.voucher_id&&!linked.has(text(f.id))
        &&!P?.managed(f)&&!['excluded','tiny'].includes(f.status)&&!affected.has(text(f.id))) {
        if(B?.hint(f)!=='bank') issues.push(makeIssue('bank',f,'请先在业务流水核对分红或费用，并保存确认后的业务记录。'));
        else if(['imported','unmatched','error'].includes(f.status))
          issues.push(makeIssue('bank',f,f.note||'尚缺配对、规则或金额依据，请到业务流水核对。'));
      }
      const stage=e=>e.kind==='accrual'?0:e.kind==='settlement'?(e.mode==='partial'?1:2):e.kind==='withholding'?3:9;
      const next=business.filter(x=>within(x.value.date,period)&&x.value.kind!=='opening'&&!existing.has(x.id)&&(!scoped||scoped.events.includes(x.id)))
        .sort((a,b)=>a.value.date.localeCompare(b.value.date)||stage(a.value)-stage(b.value)||text(a.id).localeCompare(text(b.id)));
      for(const x of next) {
        const f=rows.get(text(x.value.flow_id));
        try {
          if(f&&affected.has(text(f.id)))continue;
          if(f&&!O.goldenReady({...f,include:true},rules)) throw new Error('先保存银行流水 Golden Source 确认，再生成本笔业务凭证。');
          B.post(d,book.id,x.id,cutoff,null,scoped?{period,flowId:text(f.id),eventId:x.id}:null,true);
          summary.bank++;
        } catch(e) {issues.push(makeIssue('bank',{...f,date:x.value.date,id:x.id},e.message));}
      }
      if(next.length && Q && !scoped && !options.authorityReplay)
        Q.run(d,book.id,{trigger:'generation',generationErrors:r.errors});
    }
    const created=summary.bank+summary.investment;
    summary.blocked=issues.filter(i=>i.severity!=='warning').length;
    const noChange=!created&&!issues.length;
    if(noChange)issues.push({message:'所选期间没有待生成的凭证；已保存凭证可在「审查凭证」查看。'});
    const result={ok:created>0,created,issues,summary,noChange,...(pending.length?{preprocessPending:true}:{})};
    if(includePreview) result.vouchers=previewVouchers(base,d,book.id,selected);
    return {result,candidate:created?d:null,scope:{book_id:book.id,kind:period.kind,start:period.start,end:period.end,mode:'generate',categories:selected.slice(),...(scoped?{flow_ids:flowIds}:{})}};
  }
  function previewVouchers(base,d,id,types) {
    const priorBank=new Set(base.stores.vouchers.filter(v=>eq(v.book_id,id)).map(v=>text(v.id)));
    const priorInvest=new Set(base.stores.meta.filter(r=>eq(r.book_id,id)&&r.key==='inv.journal').map(r=>r.value.key));
    const investmentEvents=new Map(d.stores.meta.filter(r=>eq(r.book_id,id)&&r.key==='inv.event').map(r=>[r.value.key,r.value]));
    const names=new Map(d.stores.coa.filter(r=>eq(r.book_id,id)).map(r=>[text(r.code),r.name]));
    const flowById=new Map(d.stores.flows.filter(r=>eq(r.book_id,id)).map(r=>[text(r.id),r]));
    const location=r=>{
      const refs=r?.source_refs?.length?r.source_refs:[r];
      return refs.filter(Boolean).map(x=>[x.file_name||x.file||x.source_file||r?.file_name||'',x.sheet_name||x.source_sheet||x.sheet||r?.sheet_name||'',
        x.source_row||x.row||r?.source_row||null]);
    };
    const describe=(type,v,origin)=>({
      type,date:v.date,description:v.description||v.summary||v.memo||v.note||v.lines?.[0]?.desc||origin.find(r=>r?.description)?.description||v.kind||v.rule_code||'',
      sources:[...new Map([...location(v),...origin.flatMap(location)].filter(ref=>ref.some(Boolean)).map(ref=>[JSON.stringify(ref),ref])).values()],
      lines:(v.lines||[]).map(l=>({direction:l.dr_cr,code:l.code,name:l.account||l.account_name||names.get(text(l.code))||'',currency:l.currency,
        usd:l.usd_cents,amount:l.amount_cents,description:l.desc||l.description||l.summary||l.memo||'',project:l.project||''})),
    });
    return [
      ...types.includes('bank')?d.stores.vouchers.filter(v=>eq(v.book_id,id)&&!priorBank.has(text(v.id))).map(v=>
        describe('bank',v,(v.source_ids||[]).map(fid=>flowById.get(text(fid))))):[],
      ...types.includes('investment')?d.stores.meta.filter(r=>eq(r.book_id,id)&&r.key==='inv.journal'&&!priorInvest.has(r.value.key)).map(r=>
        describe('investment',r.value,[investmentEvents.get(r.value.key)])):[],
    ];
  }
  g.JEPeriodGeneration={plan};
  if(typeof module!=='undefined'&&module.exports)module.exports=g.JEPeriodGeneration;
})(typeof window!=='undefined'?window:globalThis);

;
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
      const ws = X.utils.json_to_sheet(rows, headers ? { header: headers } : {});
      ws._excelOptions = { headerRow: 1, profile: sheet.profile };
      X.utils.book_append_sheet(wb, ws, name);
    }
    const bytes = style.write(wb, { XLSX: X, kind: 'report', at: options.at });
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

  global.JEReports = { jeExportRows, cashBalances, accountActivity, trialBalance, fullTrialBalance, storedTBOpening, fullTrialBalanceWorkbook, exportFullTB, readOpeningTB, exportWorkbook, buildFinancialStatements, exportFinancialStatements, readStatementMap, statementMapTemplate };
  if (typeof module !== 'undefined' && module.exports) module.exports = global.JEReports;
})(typeof window !== 'undefined' ? window : globalThis);

;
/* Read-only report scopes over the saved book snapshot. */
(function (g) {
  'use strict';
  const asText = v => v == null ? '' : String(v).trim();
  const rows = v => Array.isArray(v) ? v : [];
  const eachBook = { bank: ['flows','checkpoints','coa','bank_accounts','fx','investments'],
    journal: ['vouchers','flows','coa','meta'], tb: ['vouchers','flows','coa','bank_accounts','meta'],
    fs: ['vouchers','flows','coa','bank_accounts','meta'],
    investment: ['meta','coa','bank_accounts','vouchers','flows'] };
  const bankLabels = Object.freeze({
    pass:'通过', break:'差异', missing_opening:'缺期初，未执行', missing_ending:'缺期末，未执行',
    missing_opening_and_ending:'缺期初和期末，未执行', invalid_opening:'期初余额无效，未执行',
    opening_conflict:'期初余额重复或不一致，未执行', invalid_ending:'期末余额无效，未执行',
    ending_conflict:'期末余额重复，未执行', invalid_amount:'流水金额无效，未执行', invalid_date:'记录日期无效，未执行',
  });
  const investmentLabels = Object.freeze({soi:'SOI 投资明细',positions:'期末持仓余额',daily:'成交与清算'});
  const validDate = day => typeof day === 'string' && day >= '0001-01-01' && g.JEEngine.validDate(day);
  const inWindow = (day,scope) => validDate(day) && day >= scope.start && day <= scope.end;
  const dayBefore = day => new Date(Date.parse(day + 'T00:00:00Z') - 86400000).toISOString().slice(0,10);
  const moneyValue = cents => Number.isSafeInteger(cents) ? cents / 100 : null;
  const postingTypes = Object.freeze({ cash:'银行及业务', investment:'投资' });
  const compare = (a,b) => asText(a).localeCompare(asText(b),'zh-CN',{numeric:true});
  const amount = value => asText(value) && Number.isFinite(Number(value)) ? g.JEEngine.toCents(value) : null;
  const escapeFile = name => Array.from(asText(name).replace(/[\u0000-\u001f<>:"/\\|?*]/g,'_').replace(/[. ]+$/g,'')).slice(0,56).join('') || '主体';
  const byId = list => new Map(rows(list).map(x=>[asText(x.id || x.sha256),x]));
  const withRefs = x => x?.source_refs?.length ? x.source_refs : x ? [x] : [];

  function locator(ref, shared) {
    const sourceId = asText(ref.source_id);
    const name = ref.file_name || ref.source_file || ref.file || shared.sources.get(sourceId)?.name ||
      shared.batches.get(asText(ref.batch_id))?.name || sourceId;
    const sheet = ref.sheet_name || ref.source_sheet || ref.sheet;
    const at = ref.source_row ?? ref.row ?? ref.source_rows?.join('、');
    return [name,sheet,at == null || at === '' ? '' : '第 '+at+' 行'].filter(Boolean).join(' / ');
  }
  const evidence = (shared,refs) => [...new Set(refs.filter(Boolean).map(ref=>locator(ref,shared)).filter(Boolean))].join('；');

  function bankReport(stores,scope,shared) {
    const E = g.JEEngine, master = g.JEWorkpaper.normalizeMaster(stores), prior = dayBefore(scope.start);
    const flows = stores.flows.filter(f=>inWindow(f.date,scope)||!validDate(f.date));
    const cps = stores.checkpoints.filter(c=>inWindow(c.date,scope)||!validDate(c.date)||
      c.date===prior && E.checkpointKind(c)==='ending');
    const groups = new Map();
    function group(r) {
      const key=E.accountKey(r);
      if(!groups.has(key)) groups.set(key,{bank:r.bank,acct:r.acct,currency:r.currency,flows:[],cps:[],invalid:[]});
      return groups.get(key);
    }
    for (const f of flows) group(f)[validDate(f.date)?'flows':'invalid'].push(f);
    for (const cp of cps) group(cp)[validDate(cp.date)?'cps':'invalid'].push(cp);
    const reportRows = [...groups.values()].map(({bank,acct,currency,flows,cps,invalid})=>{
      const starts=cps.filter(c=>c.date===scope.start&&E.checkpointKind(c)==='opening');
      const priorEnds=cps.filter(c=>c.date===prior&&E.checkpointKind(c)==='ending');
      const ends=cps.filter(c=>c.date===scope.end&&E.checkpointKind(c)==='ending');
      const openingCandidates=[...starts,...priorEnds], start=openingCandidates[0], end=ends[0];
      const validBalance=cp=>cp && Number.isSafeInteger(amount(cp.balance));
      let openingProblem='';
      if (starts.length>1||priorEnds.length>1) openingProblem='opening_conflict';
      else if (!start) openingProblem='missing_opening';
      else if (openingCandidates.some(cp=>!validBalance(cp))) openingProblem='invalid_opening';
      else if (openingCandidates.length===2&&amount(starts[0].balance)!==amount(priorEnds[0].balance)) openingProblem='opening_conflict';
      const endingProblem=ends.length>1?'ending_conflict':!end?'missing_ending':!validBalance(end)?'invalid_ending':'';
      const anchors=[openingProblem?null:start,endingProblem?null:end].filter(Boolean);
      // Use the same projected integer-cents amounts as the existing reconciliation.
      const last=E.reconcile(flows,anchors,master).intervals.at(-1);
      const receipts=last?.receiptsCents??(flows.length?null:0), payments=last?.paymentsCents??(flows.length?null:0);
      const badAmounts=!(Number.isSafeInteger(receipts)&&Number.isSafeInteger(payments))||
        (!openingProblem&&!endingProblem&&!(Number.isSafeInteger(last?.diffCents)&&Number.isSafeInteger(last.expectedCents)));
      const status=invalid.length?'invalid_date':openingProblem==='missing_opening'&&endingProblem==='missing_ending'?
        'missing_opening_and_ending':openingProblem||endingProblem||(badAmounts?'invalid_amount':last?.pass?'pass':'break');
      const executed=status==='pass'||status==='break';
      const openingRefs=openingCandidates.flatMap(withRefs), endingRefs=ends.flatMap(withRefs);
      const otherRefs=(!openingCandidates.length&&!ends.length||invalid.length)?
        (invalid.length?invalid:[...cps,...flows.slice(0,1)]).flatMap(withRefs):[];
      return {bank,acct,currency,status,executed,pass:executed?status==='pass':null,statusLabel:bankLabels[status],
        opening_id:openingProblem?null:start.id, ending_id:endingProblem?null:end.id,
        opening_check_id:!openingProblem&&starts.length&&priorEnds.length?priorEnds[0].id:null,
        source_checkpoint_id:(endingProblem?null:end?.id)??openingCandidates[0]?.id??ends[0]?.id??cps[0]?.id??null,
        openingCents:openingProblem?null:amount(start.balance), actualCents:endingProblem?null:amount(end.balance),
        receiptsCents:invalid.length?null:receipts, paymentsCents:invalid.length?null:payments,
        expectedCents:executed?last.expectedCents:null, diffCents:executed?last.diffCents:null,
        flow_ids:flows.map(f=>f.id), source:evidence(shared,[...openingRefs,...endingRefs,...otherRefs])};
    }).sort((a,b)=>compare(a.bank,b.bank)||compare(a.acct,b.acct)||compare(a.currency,b.currency));
    const sourceIds=new Set([...flows,...cps].flatMap(r=>[r.source_id,...withRefs(r).map(ref=>ref.source_id)]).filter(Boolean));
    const sources=[...sourceIds].map(id=>shared.sources.get(asText(id))).filter(Boolean);
    return {rows:reportRows, state:{...stores,flows,checkpoints:cps,sources},
      master, executed:reportRows.filter(r=>r.executed).length};
  }

  function journalReport(stores,book,scope,shared) {
    const events=new Map(), names=new Map(stores.coa.map(a=>[asText(a.code),a.name]));
    const flowById=byId(stores.flows), found=new Map(), summaries=g.JESummary?.create({stores:{...stores,books:[book]}});
    for (const r of stores.meta) {
      if(r.key==='inv.event'&&r.value?.key) events.set(r.value.key,r.value);
    }
    function add(v, origin, id, meta) {
      if (!validDate(v?.date)) throw new Error('凭证日期无效，无法判断所属期间：'+(v?.no||id||'未编号'));
      if (!inWindow(v.date,scope)) return;
      if (!asText(id)) throw new Error('凭证缺少稳定编号，无法确认是否重复。');
      const k=JSON.stringify([origin,asText(id)]), type=postingTypes[origin];
      const signature=JSON.stringify([v.date, v.lines]);
      if (found.has(k)) {
        if (found.get(k).signature!==signature) throw new Error('同一来源凭证存在不同分录：'+(v.no||id));
        return;
      }
      if (!Array.isArray(v.lines)||!v.lines.length) throw new Error('凭证没有分录：'+(v.no||id));
      const event=origin==='investment'?events.get(v.key):null;
      const raw=event?.raw||{};
      const original=[raw.Original_File,raw.Original_Section||raw.Original_Worksheet,raw.Original_Locator||raw.Original_Row]
        .filter(Boolean).join(' / ');
      const referenced=origin==='cash'&&!v.source_refs?.length?rows(v.source_ids).flatMap(x=>withRefs(flowById.get(asText(x)))):[];
      const location=evidence(shared,[...withRefs(v),...withRefs(meta?.source_id?{source_id:meta.source_id}:null),...referenced,...withRefs(event)]);
      const shown=origin==='investment'?summaries?.viewInvestment(book.id,v):summaries?.viewBank(v);
      const lines=(shown||v).lines.map(l=>{
        const historical=v.historical_import;
        const historicalLoc=historical&&(historical.original_file||historical.file_name)?evidence(shared,[{
          file_name:historical.original_file||historical.file_name, sheet_name:historical.original_sheet||historical.sheet_name,
          source_row:l.historical_source_row??historical.original_rows?.join('、'),
        }]):'';
        return {...l,code:asText(l.code),account:l.account||names.get(asText(l.code))||'',
          report_source:[historicalLoc,original,location].filter(Boolean).join('；')};
      });
      found.set(k,{signature,voucher:{...(shown||v),lines,no:origin==='investment'?g.JESummary.investmentNumber(v,meta?.id):asText(v.no)||asText(id),entity:book.name,
        report_id:origin+':'+asText(id),report_type:type,report_source:location}});
    }
    stores.vouchers.forEach(v=>add(v,'cash',v.id));
    for (const r of stores.meta) if(r.key==='inv.journal') add(r.value,'investment',r.value?.key,r);
    const vouchers=[...found.values()].map(x=>x.voucher).sort((a,b)=>compare(a.date,b.date)||compare(a.report_id,b.report_id));
    const flat=vouchers.flatMap(v=>v.lines.map((l,i)=>{
      const dr=l.dr_cr==='D', cr=l.dr_cr==='C', usd=moneyValue(l.usd_cents);
      const native=l.historical_native_missing||l.historical_report_only?null:moneyValue(l.amount_cents);
      return {'主体':book.name,'日期':v.date,'凭证类型':v.report_type,'制证方式':v.entry_mode==='manual'?'手工':v.historical_import?'历史导入':'自动','凭证号':v.no,'记录标识':v.report_id,
        '分录行':i+1,'科目码':l.code,'科目名':l.account,'币种':l.currency||'',
        '借原币':dr?native:null,'贷原币':cr?native:null,'借USD':dr?usd:null,'贷USD':cr?usd:null,
        '方向':dr?'借':cr?'贷':'无效','摘要':l.desc||'','项目':l.project||'','来源定位':l.report_source||'',
        '价值日期':validDate(l.historical_value_date)?l.historical_value_date:'',
        '原凭证号':l.historical_original_number||'',
        '原币说明':l.historical_native_missing?'原件原币空白':l.historical_report_only?'仅报告币':l.historical_native_negative?'原件原币方向拆分':''};
    }));
    const bad=vouchers.filter(v=>v.lines.some(l=>!['D','C'].includes(l.dr_cr)||!l.code||
      !Number.isSafeInteger(l.usd_cents)||l.usd_cents<0||!Number.isSafeInteger(l.amount_cents)||l.amount_cents<0)||
      g.JEWorkflow.voucherBalance(v).balanced===false);
    return {vouchers,rows:flat,bad:bad.length};
  }

  function trialBalance(stores,book,scope,shared,openingFile,priorSeal) {
    const R=g.JEReports, openingDate=dayBefore(scope.start);
    const basis=stores.meta.filter(m=>m.key==='historical_opening_tb');
    if (!openingFile&&basis.length>1) throw new Error('账套有多份期初记录，请提供明确的期初 TB 文件。');
    const stored=basis[0]?.value;
    const carried=priorSeal?.cutoff===openingDate&&Array.isArray(priorSeal.tb_ending)&&priorSeal.tb_ending.length?priorSeal.tb_ending:null;
    const opening=openingFile ? R.readOpeningTB(openingFile.bytes,book.name,openingDate,scope.end,undefined,{csv:/\.csv$/i.test(openingFile.name)}) :
      carried || R.storedTBOpening(stored,openingDate,scope.end);
    if (!opening?.length) throw new Error('缺少截至 '+openingDate+' 的有效全科目期初 TB'+
      (stored?.date?'（账套期初日期：'+stored.date+'）':'')+'。请提供该主体和日期的期初文件。');
    if(book.period_kind){
      const have=new Set(opening.map(r=>asText(r.code)));
      const want=new Set([...stores.coa.map(r=>asText(r.code)),...(stores.bank_accounts||[]).map(r=>asText(r.cash_code))].filter(Boolean));
      const missing=[...want].filter(code=>!have.has(code)).sort();
      if(missing.length)throw new Error('全科目期初缺 '+missing.length+' 个科目：'+missing.slice(0,12).join('、'));
    }
    const withSource=opening.map(a=>({...a,source:a.source||
      (openingFile?openingFile.name:[stored?.file_name,stored?.sheet_name,openingDate].filter(Boolean).join(' / '))}));
    const journal=journalReport(stores,book,scope,shared);
    const tb=R.fullTrialBalance(book.name,scope.start,scope.end,withSource,journal.vouchers);
    const sourceProof=carried ? {kind:'previous_seal',sha256:priorSeal.tb_evidence?.sha256,revision:priorSeal.revision} :
      stored?.source_id&&shared.sources.has(asText(stored.source_id))?{kind:stored.archive_mode||'verified_opening',
        source_id:stored.source_id,archive_je_source_id:stored.archive_je_source_id||null}:null;
    return {rows:tb.rows,tb,openingDate,sourceProof,openingName:openingFile?.name||
      (carried?'已锁期末 '+openingDate:'账套已核期初／定稿期末')};
  }

  function investmentReport(stores,book,scope,shared) {
    const dump={stores:{...stores,books:[book]}}, input=g.JEInvestmentData.input(dump,book.id), cut=scope.end;
    const bridge=g.JEDividendBridge?.build(dump,book.id,scope.start,cut);
    if(bridge)input.dividendBridge=bridge;
    const dividend=new Map((bridge?.assets||[]).map(a=>[a.key,a])), uncertain=new Set(bridge?.uncertainAssets||[]);
    const replay=g.JEInvestmentEngine.replay(input,cut), assets=new Map(input.assets.map(a=>[a.key,a.name]));
    const checks=g.JEClosure.investmentStatus(input,replay,cut,e=>inWindow(e.date,scope));
    const entries=scope.investmentKind==='daily'?replay.rows.filter(({event:e})=>
      ['BUY','SELL'].includes(e.kind)&&(inWindow(e.date,scope)||inWindow(e.settleDate,scope))).map(({event:e,asset,effect,issues})=>({
      name:asset?.name||e.asset,ccy:e.ccy,date:e.date,settle:e.settleDate,kind:g.JEInvestmentEngine.TYPES[e.kind],
      qty:effect?e.qty:null,cashC:effect?.cashC,cashU:effect?.cashU,reason:issues.join('；'),source:evidence(shared,withRefs(e)),
    })):replay.positions.filter(p=>scope.investmentKind==='soi'||p.qty>0||p.blocked).map(p=>({
      name:assets.get(p.asset)||p.asset,ccy:p.ccy,qty:p.blocked?null:p.qty,costU:p.blocked?null:p.costU,
      valueU:!p.blocked&&p.markValid?p.mark?.valueU:null,mark:p.mark?.date,
      realizedU:p.blocked?null:p.realizedU,
      divU:uncertain.has(p.asset)?null:bridge?(dividend.get(p.asset)?.dividend??0):p.blocked?null:p.divU,
      taxU:uncertain.has(p.asset)?null:bridge?(dividend.get(p.asset)?.tax??0):p.blocked?null:p.taxU,
      reason:p.blocked?'历史待复核':p.qty>0&&!p.markValid?'缺少可用估值':p.qty>0&&p.mark?.date!==cut?'估值早于止日':'',
    }));
    if(scope.investmentKind==='soi'&&bridge){
      const positions=new Set(replay.positions.map(p=>p.asset));
      for(const a of bridge.assets)if(!positions.has(a.key))entries.push({name:a.name,qty:null,costU:null,valueU:null,
        ccy:input.assets.find(x=>x.key===a.key)?.ccy,divU:uncertain.has(a.key)?null:a.dividend,taxU:uncertain.has(a.key)?null:a.tax,
        reason:'有本期股息或扣税；持仓依据待补'});
    }
    return {rows:entries,input,bridge,hasEvents:replay.rows.length>0||!!bridge?.entries.length||!!bridge?.issues.length,
      notes:{review:checks.review.length,pending:checks.pending.length,stale:checks.stale.length,unmarked:checks.unmarked.length,
        dividendUnallocated:bridge?.unallocated.length||0,dividendConflicts:bridge?.conflicts.length||0,dividendIssues:bridge?.issues.length||0}};
  }

  function prepare(dump,kind,request) {
    const {bookIds,start,end,investmentKind='soi'}=request||{};
    if (!Object.hasOwn(eachBook,kind)) throw new Error('未知报表类型。');
    if (!validDate(start)||!validDate(end)||start>end||start==='0001-01-01') throw new Error('请选择有效的起止日，起日不能晚于止日。');
    if (kind==='investment'&&!Object.hasOwn(investmentLabels,investmentKind)) throw new Error('未知投资报表类型。');
    if (!Array.isArray(bookIds)||!bookIds.length) throw new Error('请至少选择一个主体。');
    const all=byId(dump?.stores?.books), books=[...new Set(bookIds)].map(id=>{
      const book=all.get(id);
      if (!book) throw new Error('所选主体已变更，请重新选择。');
      return book;
    });
    const scope={kind,start,end,investmentKind}, shared={sources:byId(dump.stores.sources),batches:byId(dump.stores.batches)};
    const owned=new Map(books.map(b=>[b.id,Object.fromEntries(eachBook[kind].map(k=>[k,[]]))]));
    for(const k of eachBook[kind]) for(const r of rows(dump.stores[k])) owned.get(r.book_id)?.[k].push(r);
    function compute(bookId,{openingFile,priorSeal,statementMap}={}) {
      const book=books.find(b=>b.id===bookId), stores=owned.get(bookId);
      if (!book||!stores) throw new Error('主体不在本次报表范围内。');
      try {
        let data=kind==='bank'?bankReport(stores,scope,shared):kind==='journal'?journalReport(stores,book,scope,shared):
          kind==='tb'||kind==='fs'?trialBalance(stores,book,scope,shared,openingFile,priorSeal):investmentReport(stores,book,scope,shared);
        if(kind==='fs'){
          const statement=g.JEReports.buildFinancialStatements(data.tb, statementMap);
          data={...data, statement, rows:statement.rows};
        }
        const status=!data.rows.length?'empty':kind==='fs'&&data.statement.blocked?'blocked':kind==='bank'&&!data.executed?'unexecuted':'ready';
        // A bank report with missing balances remains exportable as evidence, with blank result fields.
        const exportable=kind==='fs'?!!data.statement:kind==='investment'?data.hasEvents:!!data.rows.length;
        return {...scope,book,data,status,exportable};
      } catch(error) {
        return {...scope,book,status:'unexecuted',reason:error.message||String(error),exportable:false};
      }
    }
    return {scope,books,compute};
  }

  function exportResult(result) {
    if (!result?.exportable) throw new Error('当前主体没有可导出的报表。');
    const {kind,book,start,end,data,investmentKind}=result, key=escapeFile(book.name)+'_'+start+'_'+end;
    if(kind==='tb') return {name:'全科目TB_'+key+'.xlsx',blob:g.JEReports.exportFullTB(data.tb)};
    if(kind==='fs'){
      if(!data.statement) throw new Error('财务报表尚未生成。');
      return {name:(data.statement.blocked?'阻断_':'')+'财务报表_'+key+'.xlsx',blob:g.JEReports.exportFinancialStatements(data.statement)};
    }
    if(kind==='bank'){
      const work=g.JEWorkpaper.build(data.state,data.master,{book,bankWindow:{start,end,rows:data.rows}});
      return {name:'银行余额调节表_'+key+'.xlsx',blob:work.blob};
    }
    if(kind==='investment'){
      const file=g.JEInvestmentExports.build(investmentKind,[data.input],end,undefined,{start});
      return {name:investmentLabels[investmentKind]+'_'+key+'.xlsx',blob:file.blob};
    }
    const items=data.rows.map(({['来源定位']:source,...r})=>({...r,'日期':g.JEEngine.isoToSerial(r['日期'])}));
    return {name:'日记账_'+key+'.xlsx',blob:g.JEReports.exportWorkbook([
      {name:'日记账',rows:items,profile:'je'},
      {name:'期间',rows:[{'主体':book.name,'起日':start,'止日':end,'凭证数':data.vouchers.length,'待核对凭证数':data.bad}]},
    ])};
  }

  const api={prepare,exportResult,investmentLabels,validDate,moneyValue};
  g.JEReportData=api;
  if(typeof module!=='undefined'&&module.exports)module.exports=api;
})(typeof window!=='undefined'?window:globalThis);


;
/* Compare third-party statements with the saved ledger. settlement_correction records an original-document settlement date on a bank flow; the recorded date, amount, source, vouchers and TB stay unchanged. */
(function(g){
  'use strict';
  const str=x=>String(x??'').trim(), list=x=>Array.isArray(x)?x:[], ccy=x=>str(x).toUpperCase();
  const date=x=>typeof x==='string'&&x>='0001-01-01'&&g.JEEngine.validDate(x);
  const within=(x,s,e)=>date(x)&&s<=x&&x<=e;
  const key=(...values)=>JSON.stringify(values.map(str));
  const int=Number.isSafeInteger, MONEY=100, QTY=1e8;
  const minor=(x,scale)=>{
    if(typeof x!=='number'){
      const s=str(x), digits=(s.split('.')[1]||'').replace(/0+$/,'');
      if(!/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(s)||digits.length>Math.log10(scale))return null;
    }
    const n=Number(x), v=Math.round(n*scale);
    return int(v)&&n===v/scale?v:null;
  };
  const sum=(rs,fn)=>rs.reduce((n,r)=>{const v=fn(r);return int(n)&&int(v)&&int(n+v)?n+v:null;},0);
  const group=(rs,fn)=>{
    const out=new Map();
    for(const r of rs){const k=fn(r);if(!out.has(k))out.set(k,[]);out.get(k).push(r);}
    return out;
  };
  const statuses=Object.freeze({
    pass:'一致', matched:'一对一一致', matched_group:'按证据拆合一致', summary:'科目汇总一致 · 缺账户分账',
    summary_difference:'科目汇总有差异 · 缺账户分账', difference:'差异', missing_statement:'缺第三方对账单',
    statement_only:'第三方单边 · 缺账簿或映射', missing_ledger:'缺可用账簿余额', missing_dimension:'缺原币或账户分账维度',
    scope_pending:'余额口径待核', duplicate:'重复或冲突', input_issue:'来源输入错误', missing_input:'缺输入', bank_only:'银行单边',
    broker_only:'券商单边', ambiguous:'多候选', amount_difference:'交收净额差异', date_difference:'交收日差异',
    date_amount_difference:'交收日及净额差异', account_difference:'账户或币种差异', shared_source:'双方引用同一来源行', group_issue:'拆合依据或金额待复核',
    outside_period:'交收日在以后期间', pending:'未保存投资凭证', unverified:'凭证或来源待核实',
    qty_pending:'另有未保存或待核实持仓变动', no_evidence:'本期暂无可核的投资交收输入',
  });
  const schemas={
    cash:['Entity','As_Of','Institution','Account_ID','Currency','Closing_Balance','Balance_Basis','Coverage_Level','Institution_Type',
      'Original_File','Original_Locator'],
    positions:['Entity','As_Of','Institution','Account_ID','Security_ID','Basis','Quantity','Original_File','Original_Locator'],
    groups:['Entity','As_Of','Group_ID','Side','Record_ID','Original_File','Original_Locator'],
    activity:['Entity','As_Of','Institution','Account_ID','Currency','Settlement_Date','Net_Cash','Record_ID',
      'Original_File','Original_Locator','Original_SHA256'],
  };
  const names={cash:'资金余额',positions:'券商持仓',groups:'交收拆合',activity:'交收资金活动'};
  const cashCore=kind=>kind==='cash'?schemas.cash.filter(x=>!['Balance_Basis','Coverage_Level','Institution_Type'].includes(x)):schemas[kind];
  const scoped=(value,allowed)=>{const x=str(value).toUpperCase();return allowed.includes(x)?x:'UNKNOWN';};
  const cashScope=r=>({
    balanceBasis:scoped(r.balanceBasis??r.balance_basis??r.Balance_Basis,['ENDING','SETTLED']),
    coverageLevel:scoped(r.coverageLevel??r.coverage_level??r.Coverage_Level,['ACCOUNT','PORTFOLIO']),
    institutionType:scoped(r.institutionType??r.institution_type??r.Institution_Type,['BANK','BROKER']),
  });
  const eligibleCash=r=>{const x=cashScope(r);return x.balanceBasis==='ENDING'&&x.coverageLevel==='ACCOUNT'&&['BANK','BROKER'].includes(x.institutionType);};
  const cashScopeReason=r=>{
    const x=cashScope(r), missing=[['Balance_Basis',x.balanceBasis],['Coverage_Level',x.coverageLevel],['Institution_Type',x.institutionType]]
      .filter(([,value])=>value==='UNKNOWN').map(([field])=>field);
    if(x.balanceBasis==='SETTLED')return '已交收余额保留原始值；缺少到期末 Ending 口径的账上桥接，不参与 TB 自动核对。';
    if(x.coverageLevel==='PORTFOLIO')return '组合层级余额保留原始值；缺少账户拆分，不参与单账户 Ending TB 核对。';
    return (missing.length?missing.join('、')+' 缺失或待核；':'余额口径类型待核；')+'不参与 TB 自动核对。';
  };
  const scopeText=value=>value||'UNKNOWN';
  const template=kind=>schemas[kind].join(',')+'\r\n';
  const fromExcel=(value,X,epoch)=>{
    if(typeof value!=='number')return str(value);
    const p=X.SSF.parse_date_code(value,{date1904:epoch});
    return p&&Number.isInteger(value)?[String(p.y).padStart(4,'0'),String(p.m).padStart(2,'0'),String(p.d).padStart(2,'0')].join('-'):'';
  };
  const systemFile=x=>/^(?:SOI(?:[ _.\-]|$)|期末持仓余额(?:[ _.\-]|$)|成交与清算(?:[ _.\-]|$)|全科目TB(?:[ _.\-]|$))/i.test(str(x).split(/[\\/]/).at(-1));
  function parse(bytes,{name,kind,book,end},X=g.XLSX){
    if(!Object.hasOwn(schemas,kind)||!date(end)||!str(book?.name??book))throw Error('请指定主体、止日和对账单类型。');
    if(systemFile(name))throw Error('请选择独立第三方对账单。');
    const wb=X.read(bytes,{type:'array',raw:true,cellDates:false,cellFormula:true,codepage:65001});
    const header=schemas[kind], core=cashCore(kind), out=[], issues=[], groups=new Map();
    const candidates=wb.SheetNames.map(sheet=>{
      const ws=wb.Sheets[sheet], range=X.utils.decode_range(ws['!ref']||'A1');
      const records=X.utils.sheet_to_json(ws,{header:1,raw:true,defval:null,blankrows:true});
      const cols=list(records[0]).map(str);
      return {sheet,ws,range,records,cols};
    }).filter(r=>core.every(h=>r.cols.includes(h)));
    if(candidates.length!==1)throw Error('文件须恰有一张符合 '+names[kind]+' 核心模板表头的工作表。');
    const {sheet,ws,range,records,cols}=candidates[0];
    if(header.some(h=>cols.indexOf(h)!==cols.lastIndexOf(h)))throw Error('对账单表头存在重复字段。');
    for(let i=1;i<records.length;i++){
      if(!records[i].some(v=>str(v)!==''))continue;
      const get=h=>records[i][cols.indexOf(h)], row=i+range.s.r+1;
      const imported=[name,sheet,'第 '+row+' 行'].filter(Boolean).join(' / ');
      const originalFile=str(get('Original_File')), originalAt=str(get('Original_Locator'));
      const source=[originalFile,originalAt,imported].filter(Boolean).join(' / ');
      const asOf=fromExcel(get('As_Of'),X,!!wb.Workbook?.WBProps?.date1904), institution=str(get('Institution')), account=str(get('Account_ID'));
      const currency=ccy(get('Currency')), security=str(get('Security_ID')), basis=str(get('Basis')).toUpperCase();
      const balanceBasis=scoped(get('Balance_Basis'),['ENDING','SETTLED']), coverageLevel=scoped(get('Coverage_Level'),['ACCOUNT','PORTFOLIO']),
        institutionType=scoped(get('Institution_Type'),['BANK','BROKER']);
      const value=kind==='cash'?minor(get('Closing_Balance'),MONEY):kind==='activity'?minor(get('Net_Cash'),MONEY):minor(get('Quantity'),QTY);
      const groupId=str(get('Group_ID')), side=str(get('Side')).toUpperCase(), recordId=str(get('Record_ID'));
      const day=fromExcel(get('Settlement_Date'),X,!!wb.Workbook?.WBProps?.date1904), digest=str(get('Original_SHA256')).toLowerCase();
      let reason='';
      if(header.some(h=>ws[X.utils.encode_cell({r:row-1,c:range.s.c+cols.indexOf(h)})]?.f))reason='请从原件粘贴值；对账输入含公式。';
      else if(str(get('Entity'))!==str(book?.name??book)||asOf!==end)reason='主体或期末日期与报告范围不符。';
      else if(!originalFile||!originalAt||systemFile(originalFile))reason='需要独立原件文件名及页码、表名或行号。';
      else if(kind==='groups'&&(!groupId||!recordId||!['BANK','BROKER'].includes(side)||
        typeof get('Group_ID')!=='string'||typeof get('Record_ID')!=='string'))reason='Group_ID 和 Record_ID 须为文本，Side 填 BANK 或 BROKER。';
      else if(kind!=='groups'&&(!institution||!account||typeof get('Account_ID')!=='string'))reason='机构和账号必填；Excel 账号列须为文本，以保留前导零。';
      else if(kind==='cash'&&!/^[A-Z]{3,6}$/.test(currency))reason='币种无效。';
      else if(kind==='activity'&&(!/^[A-Z]{3}$/.test(currency)||!date(day)||day>end||!value||
        !recordId||typeof get('Record_ID')!=='string'||!(/^[a-f0-9]{64}$/.test(digest))))reason='交收资金活动缺少有效币种、交收日、净额、文本记录 ID 或原件 SHA256。';
      else if(kind==='positions'&&(!security||typeof get('Security_ID')!=='string'||basis!=='TRADE'))reason='证券标识须为文本；本报告要求 TRADE 成交日持仓口径。';
      else if(kind!=='groups'&&value===null)reason=kind==='cash'?'余额无效或超过两位小数。':'数量无效或超过八位小数。';
      if(reason)issues.push({status:'input_issue',source,reason});
      if(kind==='groups'&&groupId){
        const prior=groups.get(groupId)||{bankIds:[],tradeKeys:[],original:key(originalFile,originalAt),source,invalid:false};
        prior.invalid ||= !!reason||prior.original!==key(originalFile,originalAt);
        if(recordId&&['BANK','BROKER'].includes(side))prior[side==='BANK'?'bankIds':'tradeKeys'].push(recordId);
        groups.set(groupId,prior);
      }else if(kind==='activity'&&!reason)out.push({id:recordId,institution,account,currency,day,cents:value,source,
        originalKey:key(digest,originalAt.toLowerCase()),originalSha:digest,originalAt});
      else if(kind!=='groups'&&!reason)out.push({institution,account,currency,security,basis,asOf,value,source,originalFile,originalAt,
        balanceBasis,coverageLevel,institutionType});
    }
    return {rows:kind==='groups'?[...groups.values()].map(({bankIds,tradeKeys,source,invalid})=>
      ({bankIds,tradeKeys,source:invalid?'':source})):out,issues,kind,book:str(book?.name??book),end};
  }

  function matchSettlements(banks,trades,groups=[]){
    const results=[], usedB=new Set(),usedT=new Set();
    const B=group(banks,r=>str(r.id)),T=group(trades,r=>str(r.id));
    const dim=r=>key(r.institution,r.account,r.currency);
    const adequate=r=>!!(r.id&&r.institution&&r.account&&r.currency&&date(r.day)&&int(r.cents)&&r.cents!==0&&r.source);
    const shared=(b,t)=>b.source===t.source||!!b.sourceKey&&b.sourceKey===t.sourceKey||
      !!b.originalKey&&b.originalKey===t.originalKey||
      !!b.originalSha&&b.originalSha===t.originalSha&&str(b.originalAt).toLowerCase()===str(t.originalAt).toLowerCase();
    const row=(status,b=[],t=[],reason='',groupSource='')=>{
      const first=b[0]||t[0]||{};
      const external=b.length?sum(b,r=>r.cents):null, ledger=t.length?sum(t,r=>r.cents):null;
      return {status,institution:first.institution,account:first.account,currency:first.currency,
        external,ledger,delta:external!=null&&ledger!=null&&int(external-ledger)?external-ledger:null,
        day:b.map(x=>x.day).filter(Boolean).join(' / '), settlementDay:t.map(x=>x.day).filter(Boolean).join(' / '),
        originalDay:b.map(x=>x.originalDay).filter(Boolean).join(' / '),
        correctionSource:b.map(x=>x.correctionSource).filter(Boolean).join('；'),
        tradeDay:t.map(x=>x.tradeDay).filter(Boolean).join(' / '), tradeId:[...new Set([...b,...t].map(x=>x.tradeId).filter(Boolean))].join(' / '),
        bankIds:b.map(x=>x.id),tradeKeys:t.map(x=>x.id),source:[...b,...t].map(x=>x.source).filter(Boolean).concat(groupSource||[]).join('；'),reason};
    };
    for(const [index,x] of groups.entries()){
      const bIds=list(x?.bankIds).map(str), tIds=list(x?.tradeKeys).map(str);
      const b=bIds.flatMap(id=>B.get(id)||[]),t=tIds.flatMap(id=>T.get(id)||[]);
      const reused=groups.some((y,i)=>i!==index&&(list(y?.bankIds).some(id=>bIds.includes(str(id)))||list(y?.tradeKeys).some(id=>tIds.includes(str(id)))));
      const sameDim=new Set([...b,...t].map(x=>key(dim(x),x.day))).size===1;
      const bTotal=sum(b,x=>x.cents),tTotal=sum(t,x=>x.cents);
      if(!str(x?.source)||!b.length||!t.length||b.length+t.length<3||b.length!==bIds.length||t.length!==tIds.length||
        new Set(bIds).size!==b.length||new Set(tIds).size!==t.length||reused||!sameDim||![...b,...t].every(adequate)||
        b.some(x=>t.some(y=>shared(x,y)))||bTotal==null||bTotal!==tTotal){
        // Reserve referenced rows even for an invalid group so they cannot silently pass as individual matches.
        b.forEach(r=>usedB.add(r));t.forEach(r=>usedT.add(r));
        results.push(row('group_issue',b,t,'拆合需要唯一成员、原件依据、相同账号／币种／交收日以及相等的有符号净额。',str(x?.source)));
      }else{
        b.forEach(r=>usedB.add(r));t.forEach(r=>usedT.add(r));
        results.push(row('matched_group',b,t,'',str(x.source)));
      }
    }
    for(const [index,used,isBank] of [[B,usedB,true],[T,usedT,false]])for(const records of index.values()){
      for(const r of records){
        if(used.has(r))continue;
        if(!adequate(r)||records.length!==1){
          used.add(r);results.push(row(records.length===1?'missing_input':'duplicate',isBank?[r]:[],isBank?[]:[r],
            r.reason||'需要独立来源、稳定记录 ID、已核账号、币种、交收日和有符号非零净额。'));
        }
      }
    }
    const consume=(b,t,status,reason)=>{
      usedB.add(b);usedT.add(t);
      results.push(row(shared(b,t)?'shared_source':status,[b],[t],
        shared(b,t)?'需要独立的券商与银行原件。':reason));
    };
    const byID=(rs,used)=>group(rs.filter(r=>r.tradeId&&!used.has(r)),r=>r.tradeId);
    const bId=byID(banks,usedB),tId=byID(trades,usedT);
    const facts=(b,t)=>dim(b)!==dim(t)?'account_difference':b.day!==t.day&&b.cents!==t.cents?'date_amount_difference':
      b.day!==t.day?'date_difference':b.cents!==t.cents?'amount_difference':'matched';
    for(const [id,bs] of bId){
      const ts=tId.get(id);
      if(!ts?.length)continue;
      // IDs can repeat across distinct accounts; split only by exact account/currency.
      const byB=group(bs,dim),byT=group(ts,dim);
      for(const [k,b] of byB){
        const t=byT.get(k);
        if(!t)continue;
        if(b.length===1&&t.length===1)consume(b[0],t[0],facts(b[0],t[0]));
        else{b.forEach(x=>usedB.add(x));t.forEach(x=>usedT.add(x));results.push(row('ambiguous',b,t,'同一交易 ID 与账户下有多条记录，请核实拆合。'));}
      }
      const b=bs.filter(x=>!usedB.has(x)),t=ts.filter(x=>!usedT.has(x));
      if(b.length===1&&t.length===1)consume(b[0],t[0],'account_difference');
      else if(b.length&&t.length){
        b.forEach(x=>usedB.add(x));t.forEach(x=>usedT.add(x));results.push(row('ambiguous',b,t,'交易 ID 相同，账户或币种不能唯一确认。'));
      }
    }
    const available=(rs,used)=>rs.filter(r=>!used.has(r));
    const exact=r=>key(dim(r),r.day,r.cents);
    const byExactB=group(available(banks,usedB),exact),byExactT=group(available(trades,usedT),exact);
    for(const [k,b] of byExactB){
      const t=byExactT.get(k);
      if(!t?.length||(!b.some(x=>!x.tradeId)&&!t.some(x=>!x.tradeId)))continue;
      if(b.length===1&&t.length===1)consume(b[0],t[0],'matched');
      else{b.forEach(x=>usedB.add(x));t.forEach(x=>usedT.add(x));results.push(row('ambiguous',b,t,'账号／币种／交收日／有符号净额组合在双方未唯一。'));}
    }
    // Review candidates use same account/currency and date OR amount; they never become automatic matches.
    const tByDay=group(available(trades,usedT),r=>key(dim(r),r.day)),tByAmount=group(available(trades,usedT),r=>key(dim(r),r.cents));
    const candidates=new Map(), reverse=new Map();
    for(const b of available(banks,usedB)){
      const matches=[...new Set([...(tByDay.get(key(dim(b),b.day))||[]),...(tByAmount.get(key(dim(b),b.cents))||[])])]
        .filter(t=>!b.tradeId||!t.tradeId||b.tradeId===t.tradeId);
      candidates.set(b,matches);
      for(const t of matches){if(!reverse.has(t))reverse.set(t,[]);reverse.get(t).push(b);}
    }
    for(const [b,ts] of candidates){
      if(!ts.length)continue;
      if(ts.length===1&&reverse.get(ts[0]).length===1)consume(b,ts[0],facts(b,ts[0]));
      else{usedB.add(b);results.push(row('ambiguous',[b],ts,'同账号与币种下日期或金额接近，候选不能唯一确认。'));}
    }
    for(const b of available(banks,usedB))results.push(row('bank_only',[b]));
    for(const t of available(trades,usedT))results.push(row(reverse.has(t)?'ambiguous':'broker_only',[],[t],reverse.has(t)?'对应多个银行候选。':''));
    return results;
  }

  function createSource(dump){
    const stored=new Map(list(dump.stores.sources).map(s=>[str(s.id||s.sha256),s]));
    return record=>{
      const refs=[record,...list(record?.source_refs),record?.cash_preprocess?.original].filter(Boolean);
      for(const x of refs){
        const file=stored.get(str(x.source_id)), sheet=str(x.sheet_name||x.source_sheet), row=x.source_row??x.row;
        if(!file||!sheet||!Number.isSafeInteger(Number(row))||Number(row)<1)continue;
        const name=str(x.file_name||x.source_file||file.name);
        if(name)return name+' / '+sheet+' / 第 '+row+' 行 ['+x.source_id+']';
      }
      return '';
    };
  }
  const sourceKey=x=>x?.source_id&&x?.sheet_name&&x?.source_row?key(x.source_id,x.sheet_name,x.source_row):'';
  const bankAccount=x=>str(x?.acct??x?.account_id??x?.account);
  function accountNormalizer(dump,book){
    // Recognize a trailing four-digit identifier only with one explicit masked account
    // already present in that entity's own records for this institution.
    const seen=new Map();
    for(const r of [...list(dump.stores.flows),...list(dump.stores.checkpoints)]){
      if(r.book_id!==book.id)continue;
      const acct=bankAccount(r), masked=/^X{3}-X{2}(\d{3})-(\d)$/i.exec(acct), bank=str(r.bank);
      if(!masked||!bank)continue;
      const k=key(bank,masked[1]+masked[2]), options=seen.get(k)||new Set();
      options.add(acct);seen.set(k,options);
    }
    return (bank,account)=>{
      const options=/^\d{4}$/.test(account)?seen.get(key(bank,account)):null;
      return options?.size===1?[...options][0]:account;
    };
  }
  const eventAccount=x=>str(x.brokerAccount||x.account_id||x.acct||x.raw?.Account_ID||x.raw?.Broker_Account||x.raw?.Account_Number||x.raw?.['券商账号']||x.raw?.['账号']);
  const memoId=x=>str(x?.description).match(/(?:\b(?:trade|transaction|execution)\s*(?:id|no\.?)|成交编号|交易编号)\s*[:：#]\s*([A-Za-z0-9][A-Za-z0-9_.-]{0,79})/iu)?.[1]||'';
  const txId=x=>str(x.tradeId||x.trade_id||x.transaction_id||x.raw?.Trade_ID||x.raw?.Transaction_ID||x.raw?.['交易ID']||memoId(x));
  const lineSigned=l=>['D','C'].includes(l.dr_cr)&&int(l.amount_cents)&&l.amount_cents>=0?(l.dr_cr==='D'?1:-1)*l.amount_cents:null;
  const coord=r=>key(r.institution,r.account,r.currency);
  const positionCoord=r=>key(r.institution,r.account,r.security);

  function investments(dump,book,start,end,source,normalize){
    const I=g.JEInvestmentEngine, input=g.JEInvestmentData.input(dump,book.id), replay=I.replay(input,end);
    const saved=group(input.saved,x=>str(x.key)), eventKeys=group(input.events,x=>str(x.key)), verified=[], trades=[], unposted=[], future=[], cashTiming=[];
    const mapped=new Map(g.JEAccountMapping.normalizeBankMappings({bank_accounts:input.cash,coa:input.coa}).byKey);
    const positionTypes=new Set(['BUY','SELL','OPENING','SPLIT','REVIEW']);
    for(const r of replay.rows){
      const e=r.event;
      if(e.ignored||r.status==='reference'||!positionTypes.has(e.kind))continue;
      const refs=saved.get(str(e.key))||[], j=refs[0], locate=source(e), trade=['BUY','SELL'].includes(e.kind);
      const orig=g.JEInvestmentData.originalLocation?.(e), origin=g.JEInvestmentData.originParts?.(e);
      const item={id:e.key,institution:str(e.bank),account:normalize(e.bank,eventAccount(e)),currency:ccy(e.ccy),security:e.asset,
        day:e.settleDate,tradeDay:e.date,tradeId:txId(e),source:locate&&orig?.every(Boolean)?orig.join(' / ')+'；'+locate:locate,
        sourceKey:sourceKey(e),originalKey:origin?key(origin.sha,origin.section,origin.locator):'',originalSha:origin?.sha,
        originalAt:orig?.[2],cents:r.effect?.cashC??null};
      let reason='';
      if(!locate||!str(e.key)||eventKeys.get(str(e.key)).length!==1||!r.effect)reason=r.issues.join('；')||'原件、记录编号或重算依据缺失。';
      else if(g.JEInvestmentData.goldenReady?.(e,input)===false)reason='原件 Golden Source 待确认。';
      else if(trade&&refs.length!==1)reason=refs.length?'同一交易有多份已保存凭证。':'交易尚未保存投资凭证。';
      else if(trade&&(!Array.isArray(j.lines)||j.source_id!==e.source_id||j.sheet_name!==e.sheet_name||
        str(j.source_row)!==str(e.source_row)||!I.samePosting(j,r)))reason='已保存凭证与交易原件定位或重算结果不一致。';
      if(reason){
        unposted.push({...item,status:trade&&!refs.length&&locate&&r.effect?'pending':'unverified',reason,positionRelevant:true});
        continue;
      }
      verified.push({event:e,item});
      if(!trade)continue;
      const lines=j.lines.filter(l=>l.role==='cash'), net=sum(lines,lineSigned);
      const netUsd=sum(lines,l=>['D','C'].includes(l.dr_cr)&&int(l.usd_cents)?(l.dr_cr==='D'?1:-1)*l.usd_cents:null);
      const map=mapped.get(g.JEAccountMapping.cashKey(book.name,item.institution,item.currency));
      const cashValid=lines.length&&map&&lines.every(l=>ccy(l.currency)===item.currency&&str(l.code)===str(map.code))&&net===item.cents&&int(netUsd);
      if(date(item.day)&&item.day>end){
        if(within(e.date,start,end))future.push({...item,status:'outside_period',settlementDay:item.day,ledger:item.cents,tradeKeys:[item.id]});
        if(cashValid&&item.account)cashTiming.push({...item,status:'outside_period',code:str(map.code),settlementDay:item.day,tradeKeys:[item.id],
          ledger:net,reportingUsd:netUsd,adjustmentUsd:-netUsd,
          reason:'成交日已计入现金；比较已交收余额时扣除这笔尚未交收的现金影响。'});
        continue;
      }
      if(!within(item.day,start,end)&&!(within(e.date,start,end)&&!date(item.day)))continue;
      if(!cashValid){
        trades.push({...item,cents:null,reason:'投资凭证原币现金行与重算、币种或现金科目映射不一致。'});
      }else trades.push({...item,cents:net});
    }
    const live=new Set(input.events.filter(e=>!e.ignored&&positionTypes.has(e.kind)).map(e=>str(e.key)));
    for(const j of input.saved){
      if(!['BUY','SELL'].includes(j.kind)||live.has(str(j.key))||date(j.date)&&j.date>end)continue;
      unposted.push({id:j.key,security:j.asset,tradeDay:j.date,source:source(j),status:'unverified',
        positionRelevant:true,reason:'已保存投资凭证缺少对应的有效交易。'});
    }
    const actual=I.replay({...input,events:verified.map(x=>x.event)},end);
    return {input,verified,actual,trades,unposted,future,cashTiming,end};
  }

  function comparePositions(pos,external){
    const byAsset=group(pos.verified,x=>x.event.asset), extByAsset=group(external,r=>r.security);
    const pending=new Set(pos.unposted.filter(r=>r.positionRelevant).map(r=>r.security)), all=new Set([...byAsset.keys(),...extByAsset.keys(),...pending]);
    const actual=new Map(pos.actual.positions.map(p=>[p.asset,p]));
    const result=[];
    function put(status,rows,security,institution,account,ledger,reason=''){
      const external=rows.length?sum(rows,r=>r.value):null;
      const delta=external!=null&&ledger!=null&&int(external-ledger)?external-ledger:null;
      const es=(byAsset.get(security)||[]).filter(x=>!institution||x.item.institution===institution&&(!account||x.item.account===account));
      const loc=es.length?[es[0],...(es.length>1?[es.at(-1)]:[])].map(x=>x.item.source):[];
      result.push({status,security,institution,account,external,ledger,delta,reason,
        source:rows.map(r=>r.source).concat(loc.map(x=>'账簿：'+x)).join('；')});
    }
    for(const security of all){
      const ext=extByAsset.get(security)||[], entries=byAsset.get(security)||[], p=actual.get(security);
      const attribution=entries.every(x=>x.item.account&&x.item.institution);
      const repeated=[...group(ext,positionCoord).values()].some(rs=>rs.length>1);
      if(repeated){put('duplicate',ext,security,'','',null,'同账号及证券有多条期末数量。');continue;}
      if(!p||p.blocked||!entries.length){
        put(pending.has(security)||p?.blocked?'missing_ledger':'statement_only',ext,security,ext[0]?.institution,ext[0]?.account,null,'缺可重算的已入账交易或有来源的期初持仓。');
        continue;
      }
      const qty=minor(p.qty,QTY);
      if(!attribution){
        put(ext.length?'missing_dimension':'missing_statement',ext,security,'','标的汇总',qty,
          '账簿部分持仓变动缺券商账号；第三方数量只显示已提供账户小计。');
        continue;
      }
      const ins=group(entries,x=>positionCoord(x.item)), outs=group(ext,positionCoord);
      for(const k of new Set([...ins.keys(),...outs.keys()])){
        const rs=outs.get(k)||[], es=ins.get(k)||[], id=es[0]?.item||rs[0];
        let value=null;
        if(es.length){
          const ac=ins.size===1?pos.actual:g.JEInvestmentEngine.replay({...pos.input,events:es.map(x=>x.event)},pos.end);
          const px=ac.positions.find(x=>x.asset===security);
          value=px&&!px.blocked?minor(px.qty,QTY):null;
        }
        const status=!es.length?'statement_only':!rs.length?'missing_statement':value==null?'missing_ledger':
          rs[0].value!==value?'difference':pending.has(security)?'qty_pending':'pass';
        put(status,rs,security,id.institution,id.account,value,pending.has(security)?'本标的另有未入账或待核实变动，见下表。':'');
      }
    }
    return result;
  }

  function compareCash(dump,book,start,end,external,source,options,broker){
    const D=g.JEReportData, own=k=>list(dump.stores[k]).filter(r=>r.book_id===book.id);
    const roll=D.prepare(dump,'bank',{bookIds:[book.id],start,end}).compute(book.id);
    const tb=D.prepare(dump,'tb',{bookIds:[book.id],start,end}).compute(book.id,options);
    const closing=new Map(list(tb.data?.rows).map(r=>[str(r.code),r.closing]));
    const foreignLines=new Set([...own('vouchers'),...broker.input.saved].filter(v=>within(v.date,start,end))
      .flatMap(v=>list(v.lines)).filter(l=>ccy(l.currency)!=='USD'||l.historical_native_missing||l.historical_report_only||
        l.amount_cents!==l.usd_cents).map(l=>str(l.code)));
    const normalized=g.JEAccountMapping.normalizeBankMappings({bank_accounts:own('bank_accounts'),coa:own('coa')});
    const mappings=normalized.byKey, mapKey=(institution,currency)=>g.JEAccountMapping.cashKey(book.name,institution,currency);
    const mapByCode=group([...mappings.values()],r=>str(r.code));
    const conflicted=new Set(normalized.conflicts.flatMap(c=>c.rows.map(r=>str(r.code))));
    const cashCodeSet=new Set([...normalized.allRows.map(r=>str(r.code)),...own('coa').filter(r=>str(r.nature).toLowerCase()==='cash').map(r=>str(r.code))]);
    const bankRows=list(roll.data?.rows).map(r=>{
      if(r.status!=='missing_ending'||![r.openingCents,r.receiptsCents,r.paymentsCents].every(int))return r;
      const n=r.openingCents+r.receiptsCents-r.paymentsCents;
      return int(n)?{...r,expectedCents:n,statusLabel:'账上可滚动 · 缺内部期末检查点'}:r;
    });
    const seen=new Map(), expected=new Map(), unknownAccounts=new Set(), result=[];
    const remember=(institution,account,currency)=>{
      const k=coord({institution,account,currency});
      seen.set(k,{institution,account,currency}); return k;
    };
    for(const r of bankRows)remember(str(r.bank),bankAccount(r),ccy(r.currency));
    // Include accounts present anywhere in the book through cutoff to expose a missing ending statement on dormant accounts.
    const ownChecks=own('checkpoints').filter(c=>date(c.date)&&c.date<=end);
    for(const r of [...ownChecks,...own('flows').filter(f=>date(f.date)&&f.date<=end)])
      remember(str(r.bank),bankAccount(r),ccy(r.currency));
    for(const {item:r} of broker.verified)if(r.institution&&r.currency){
      if(r.account)remember(r.institution,r.account,r.currency);
      else unknownAccounts.add(mapKey(r.institution,r.currency));
    }
    for(const r of broker.unposted)if(r.institution&&r.currency&&r.account)remember(r.institution,r.account,r.currency);
    // Existing checkpoints may be management workpapers. They remain in the cash roll-forward;
    // a reconciled TB needs an independently supplied statement at the same endpoint.
    for(const r of external){
      const k=coord(r);
      if(cashScope(r).coverageLevel==='ACCOUNT'&&r.account)remember(r.institution,r.account,r.currency);
      if(!expected.has(k))expected.set(k,[]);
      expected.get(k).push(r);
    }
    const candidates=[...seen.values()];
    const knownMaps=new Set(candidates.filter(r=>r.account).map(r=>mapKey(r.institution,r.currency)));
    const hasEligible=k=>expected.get(k)?.some(eligibleCash);
    const byCode=group(candidates.filter(r=>{
      // The denominator is all known accounts, including those with no comparable uploaded row.
      if(r.account)return true;
      const k=mapKey(r.institution,r.currency);
      unknownAccounts.add(k);
      return !knownMaps.has(k)||hasEligible(coord(r));
    }),r=>str(mappings.get(mapKey(r.institution,r.currency))?.code));
    const addResult=(status,ids,code,value,ledger,source,reason='',scopeRows)=>{
      const delta=value!=null&&ledger!=null&&int(value-ledger)?value-ledger:null;
      const scopes=ids.flatMap(r=>(expected.get(coord(r))||[]).filter(eligibleCash));
      const scopeSource=scopeRows??(scopes.length?scopes:ids);
      const typedAccounts=ids.flatMap(r=>(expected.get(coord(r))||[])
        .filter(x=>cashScope(x).coverageLevel==='ACCOUNT'&&cashScope(x).institutionType));
      const institutionSource=scopeRows??(typedAccounts.length?typedAccounts:scopeSource);
      result.push({status,institution:[...new Set(ids.map(r=>r.institution))].join(' / '),
        account:ids.map(r=>r.account||'账号缺失').join(' / '),currency:[...new Set(ids.map(r=>r.currency))].join(' / '),
        code,external:value,ledger,delta,source,reason,
        balance_basis:[...new Set(scopeSource.map(cashScope).map(x=>scopeText(x.balanceBasis)))].join(' / '),
        coverage_level:[...new Set(scopeSource.map(cashScope).map(x=>scopeText(x.coverageLevel)))].join(' / '),
        institution_type:[...new Set(institutionSource.map(cashScope).map(x=>scopeText(x.institutionType)))].join(' / ')});
    };
    for(const [code,ids] of byCode){
      const sets=ids.map(r=>(expected.get(coord(r))||[]).filter(eligibleCash)), ss=sets.flat(), origin=ss.map(r=>r.source).join('；');
      const validCode=!!code;
      const verifiedTotal=sets.every(rs=>rs.length===1)?sum(ss,r=>r.value):null;
      const wrong=sets.some(rs=>rs.length>1);
      const otherScopes=ids.reduce((n,r)=>n+(expected.get(coord(r))||[]).filter(x=>!eligibleCash(x)).length,0);
      const otherScopeNote=otherScopes?'；另有 '+otherScopes+' 条非单账户 Ending 余额待核，未计入本结果。':'';
      if(code&&conflicted.has(code)){addResult('missing_dimension',ids,code,null,null,origin,'现金科目有冲突的账户映射。'+otherScopeNote);continue;}
      if(wrong){addResult('duplicate',ids,code,null,null,origin,'同口径期末余额重复、冲突或缺原件定位，请核实。');continue;}
      if(!validCode){
        for(let i=0;i<ids.length;i++)addResult(sets[i].length?'statement_only':'missing_statement',[ids[i]],code,sets[i][0]?.value??null,null,
          sets[i][0]?.source||'','缺有效的机构／币种现金科目映射。');
        continue;
      }
      const codeMaps=mapByCode.get(code)||[], currencies=new Set(codeMaps.map(r=>ccy(r.currency)));
      const ledger=closing.get(code)??null;
      const gaps=codeMaps.filter(r=>!ids.some(x=>mapKey(x.institution,x.currency)===mapKey(r.bank,r.currency)&&sets[ids.indexOf(x)].length));
      const summary=ids.length>1||codeMaps.length>1||ids.some(r=>!r.account||unknownAccounts.has(mapKey(r.institution,r.currency)));
      if(verifiedTotal==null||gaps.length)addResult('missing_statement',ids,code,null,null,origin,
        '缺单账户 Ending 余额：'+[...ids.filter((r,i)=>!sets[i].length).map(r=>r.institution+'/'+(r.account||'未知账号')+'/'+r.currency),
          ...gaps.map(r=>r.bank+'/'+r.currency)].join('、')+otherScopeNote);
      else if(ledger==null)addResult('missing_ledger',ids,code,verifiedTotal,null,origin,tb.reason||'TB 缺该现金科目余额。');
      else if(currencies.size!==1||!currencies.has('USD')||foreignLines.has(code))addResult('missing_dimension',ids,code,verifiedTotal,null,origin,'TB 余额为 USD 报告币，缺独立原币科目余额，无法直接比较。');
      else addResult(summary?(verifiedTotal===ledger?'summary':'summary_difference'):(verifiedTotal===ledger?'pass':'difference'),
        ids,code,verifiedTotal,ledger,origin,(summary?'按现金科目合计；TB 无子账户分账。':'')+otherScopeNote);
    }
    for(const code of cashCodeSet){
      if(!code||byCode.has(code))continue;
      const maps=mapByCode.get(code)||[];
      addResult('missing_statement',maps.map(r=>({institution:r.bank,account:'',currency:r.currency})),code,null,null,'','现金科目无可用单账户 Ending 对账单。');
    }
    for(const r of external.filter(x=>!eligibleCash(x))){
      addResult('scope_pending',[r],str(mappings.get(mapKey(r.institution,r.currency))?.code),r.value,null,r.source,cashScopeReason(r),[r]);
    }
    const timingSummary=[...group(broker.cashTiming,r=>r.code)].map(([code,rs])=>{
      const booked=closing.get(code), adjustment=sum(rs,r=>r.adjustmentUsd);
      const accountSet=new Set((byCode.get(code)||[]).map(coord));
      const accountScoped=rs.every(r=>accountSet.size===1&&accountSet.has(coord(r))&&!unknownAccounts.has(mapKey(r.institution,r.currency)));
      return {status:'outside_period',code,institution:[...new Set(rs.map(r=>r.institution))].join(' / '),
        account:[...new Set(rs.map(r=>r.account))].join(' / '),currency:'USD',ledger:booked,
        reportingUsd:sum(rs,r=>r.reportingUsd),adjustmentUsd:adjustment,
        adjustedUsd:int(booked)&&int(adjustment)&&int(booked+adjustment)?booked+adjustment:null,
        source:rs.map(r=>r.source).join('；'),tradeKeys:rs.map(r=>r.id),
        reason:accountScoped?'TB 期末＋未交收调整；另核原件口径及本期非交易资金。':'该科目含多个或未识别账户，调整后金额只作科目观察。'};
    });
    return {rows:result,roll:bankRows,timingSummary,reason:roll.reason};
  }

  const flowSnapshot=flow=>{
    const origin=flow?.origin_evidence||{};
    return {
      date:str(flow?.date),amount:flow?.amount??null,currency:ccy(flow?.currency),bank:str(flow?.bank),acct:str(flow?.acct),
      entity:str(flow?.entity),source_id:str(flow?.source_id),batch_id:str(flow?.batch_id),file_name:str(flow?.file_name),
      sheet_name:str(flow?.sheet_name),source_sheet:str(flow?.source_sheet),source_row:flow?.source_row??null,
      origin_sha256:str(origin.sha256).toLowerCase(),origin_file:str(origin.file),origin_row:str(origin.row),
      description:str(flow?.description),account_name:str(flow?.account_name),project:str(flow?.project),
      voucher_id:flow?.voucher_id??null,manual_pair:flow?.manual_pair??null,rule_code:str(flow?.rule_code),
    };
  };
  const sameJson=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
  const stampAt=value=>{
    const at=str(value);
    if(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(at))throw Error('更正时间须为 UTC ISO 时间。');
    return at;
  };
  const bookOf=(d,bid)=>list(d?.stores?.books).find(b=>str(b.id)===str(bid));
  const lockCutoff=(d,bid,opts)=>str(opts?.cutoff??d?._book_locks?.[bid]?.cutoff);
  function requireOpenDay(d,book,day,opts){
    const P=g.JEPeriods;
    if(!P||!date(day))throw Error('交收日或流水日不是有效会计日期。');
    if(P.isReference(d,book.id,day))throw Error('历史参考期间不能更正交收日。');
    const cutoff=lockCutoff(d,book.id,opts);
    if(cutoff&&day<=cutoff)throw Error('已锁期间不能更正或撤回交收日（截至 '+cutoff+'）。');
    if(book.operating_start&&day<book.operating_start)throw Error('会计启用日前的日期不在开放期间。');
    const ref=book.history_reference;
    if(ref?.start&&ref?.end&&ref.start<=day&&day<=ref.end)throw Error('历史参考期间不能更正交收日。');
  }
  function requireSameOpenPeriod(d,book,flowDay,settlement,opts){
    const P=g.JEPeriods, kind=P?.kindFor(book), left=P?.periodFor(kind,flowDay), right=P?.periodFor(kind,settlement);
    if(!left||!right||left.start!==right.start||left.end!==right.end)throw Error('原件交收日与流水日不在同一会计期间。');
    requireOpenDay(d,book,flowDay,opts);
    requireOpenDay(d,book,settlement,opts);
  }
  function flowVoucher(d,flow){
    if(flow.voucher_id!=null&&flow.voucher_id!=='')return true;
    const id=str(flow.id);
    return list(d.stores?.vouchers).some(v=>str(v.book_id)===str(flow.book_id)&&(
      list(v.source_ids).some(x=>str(x)===id)||str(v.source_flow_id)===id));
  }
  function cashSigned(journal){
    const lines=list(journal?.lines).filter(l=>l.role==='cash');
    const net=lines.length?sum(lines,lineSigned):null;
    return lines.length&&int(net)&&net!==0?net:null;
  }
  function correctionSourceText(mark){
    const o=mark?.original||{};
    return [o.file,o.section,o.locator,o.sha256,mark?.event_key||mark?.eventKey].filter(Boolean).join(' / ');
  }
  function historyFrom(mark,action,at,actionReason){
    return {action,at,reason:str(mark.reason),action_reason:actionReason,event_key:mark.event_key,
      settlement_date:mark.settlement_date,signed_cents:mark.signed_cents,original:mark.original,journal_id:mark.journal_id};
  }
  function priorHistory(mark){
    if(!mark)return [];
    if(mark.version!==1||!Array.isArray(mark.history))throw Error('交收日期更正结构无效。');
    if(mark.status==='withdrawn'){
      if(Object.keys(mark).some(k=>!['version','status','history'].includes(k)))throw Error('撤回记录含有无效字段。');
      return mark.history;
    }
    if(mark.status!=='active')throw Error('交收日期更正结构无效。');
    return mark.history;
  }
  function readLink(d,bid,flow,eventKey){
    const D=g.JEInvestmentData;
    if(!D?.input||!D.goldenReady)throw Error('缺少投资原件读取。');
    const book=bookOf(d,bid);
    if(!book||str(flow?.book_id)!==str(bid))throw Error('资金流水不在该账套。');
    const config=D.input(d,bid);
    const events=config.events.filter(e=>str(e.key)===str(eventKey));
    if(events.length!==1)throw Error('成交不存在或不是唯一已保存记录。');
    const event=events[0];
    const sha=str(event.raw?.Original_SHA256).toLowerCase();
    const file=str(event.raw?.Original_File), section=str(event.raw?.Original_Section||event.raw?.Original_Worksheet||event.raw?.Original_Sheet);
    const locator=str(event.raw?.Original_Locator||event.raw?.Original_Row);
    const settlement=str(event.settleDate), rawSettlement=str(event.raw?.Settlement_Date);
    if(!['BUY','SELL'].includes(event.kind)||event.ignored)throw Error('只能引用已保存的证券买卖成交。');
    if(!/^[a-f0-9]{64}$/.test(sha)||!file||!section||!locator)throw Error('成交缺少原件文件、章节、定位或 SHA256。');
    if(!date(settlement)||settlement!==rawSettlement)throw Error('交收日必须来自原件 Settlement_Date，不能推断。');
    if(D.goldenReady(event,config)!==true||typeof event.golden?.basis!=='string'||!str(event.golden?.reason))throw Error('成交缺少仍然有效的 Golden Source。');
    const local=minor(event.sourceLocal,MONEY), proceeds=minor(event.raw?.Proceeds_CCY,MONEY);
    if(local==null||local<=0||proceeds!==local)throw Error('原件成交净额无效。');
    const signed=event.kind==='SELL'?local:-local;
    const journals=list(d.stores.meta).filter(m=>str(m.book_id)===str(bid)&&m.key==='inv.journal'&&str(m.value?.key)===str(event.key));
    if(journals.length!==1)throw Error('成交须有且仅有一张已保存投资凭证。');
    const journal=journals[0], body=journal.value||{};
    const posted=cashSigned(body);
    if(posted!==signed||body.source_id!==event.source_id||body.sheet_name!==event.sheet_name||str(body.source_row)!==str(event.source_row))
      throw Error('已保存投资凭证的现金净额或原件定位与成交不一致。');
    if(str(flow.bank)!==str(event.bank)||str(flow.acct)!==str(event.brokerAccount)||ccy(flow.currency)!==ccy(event.ccy)||str(flow.entity)!==str(book.name))
      throw Error('流水与成交的主体、券商账号或币种不一致。');
    if(minor(flow.amount,MONEY)!==signed)throw Error('流水签名净额与成交不一致。');
    if(flowVoucher(d,flow))throw Error('已有普通银行凭证的流水不能作证券交收日期更正。');
    const route=flow.cash_preprocess?.decision?.route, rule=str(flow.rule_code);
    if(route&&route!=='investment')throw Error('该流水不是证券交收。');
    if(rule&&rule!=='INVESTMENT_TRADE')throw Error('该流水不是证券交收。');
    if(!rule&&str(flow.account_name).toLowerCase()!=='investment')throw Error('该流水不是证券交收。');
    return {
      eventKey:str(event.key),settlementDate:settlement,signedCents:signed,eventBasis:event.golden.basis,journalId:journal.id,
      original:{sha256:sha,file,section,locator},snapshot:flowSnapshot(flow),
    };
  }
  function activeLinks(d,exceptId){
    const out=[];
    for(const flow of list(d?.stores?.flows)){
      if(str(flow.id)===str(exceptId))continue;
      const mark=flow.settlement_correction;
      if(mark?.status==='active')out.push(mark);
    }
    return out;
  }
  const originIdentity=o=>[str(o?.sha256).toLowerCase(),str(o?.section).toLowerCase(),str(o?.locator).toLowerCase()].join('\n');
  function assertUnique(d,flowId,facts){
    const origin=originIdentity(facts.original);
    for(const mark of activeLinks(d,flowId)){
      if(str(mark.event_key)===facts.eventKey)throw Error('同一成交已被另一条流水引用。');
      if(originIdentity(mark.original)===origin)throw Error('同一原件交收记录已被另一条流水引用。');
    }
  }
  function reconciliationDay(d,bid,f,opts={}){
    const originalDay=str(f?.date);
    const base={day:originalDay,originalDay,effective:false,status:'recorded',settlementDate:'',eventKey:'',source:'',signedCents:null,reason:''};
    const mark=f?.settlement_correction;
    if(!mark)return base;
    if(mark.status==='withdrawn')return {...base,status:'withdrawn',source:correctionSourceText(mark.history?.at(-1))};
    if(mark.status!=='active'||mark.version!==1)return {...base,status:'stale',reason:'交收日期更正结构无效。'};
    const source=correctionSourceText(mark);
    if(!sameJson(mark.snapshot,flowSnapshot(f)))return {...base,status:'stale',eventKey:str(mark.event_key),settlementDate:str(mark.settlement_date),source,reason:'流水业务字段已变化，交收日期更正失效。'};
    try{
      const facts=readLink(d,f.book_id??bid,f,mark.event_key);
      const intact=facts.settlementDate===mark.settlement_date&&facts.signedCents===mark.signed_cents&&facts.eventBasis===mark.event_basis&&
        str(facts.journalId)===str(mark.journal_id)&&facts.signedCents===mark.journal_cash_cents&&sameJson(facts.original,mark.original)&&
        sameJson(facts.snapshot,mark.snapshot);
      if(!intact)return {...base,status:'stale',eventKey:facts.eventKey,settlementDate:str(mark.settlement_date),source,reason:'所引成交、原件或签名净额已变化，交收日期更正失效。'};
      return {day:facts.settlementDate,originalDay,effective:true,status:'corrected',settlementDate:facts.settlementDate,
        eventKey:facts.eventKey,source:correctionSourceText({...mark,event_key:facts.eventKey}),signedCents:facts.signedCents,reason:''};
    }catch(error){
      return {...base,status:'stale',eventKey:str(mark.event_key),settlementDate:str(mark.settlement_date),source,reason:error.message||'交收日期更正失效。'};
    }
  }
  function saveSettlementCorrection(d,bid,id,eventKey,opts={}){
    const action=str(opts.action||'apply');
    if(!['apply','supersede','withdraw'].includes(action))throw Error('交收日期更正只接受 apply、supersede 或 withdraw。');
    const book=bookOf(d,bid);
    const flow=list(d?.stores?.flows).find(r=>str(r.book_id)===str(bid)&&str(r.id)===str(id));
    if(!book||!flow)throw Error('请选择有效账套中的资金流水。');
    if(!g.JEBooks?.put)throw Error('缺少账套写入。');
    const at=stampAt(opts.at||new Date().toISOString()), reason=str(opts.reason);
    if(reason.length>500)throw Error('更正说明最多 500 字。');
    const prior=flow.settlement_correction||null;
    const history=priorHistory(prior);
    requireOpenDay(d,book,str(flow.date),opts);
    if(action==='withdraw'){
      if(prior?.status!=='active')throw Error('没有可撤回的交收日期更正。');
      if(str(eventKey)!==str(prior.event_key))throw Error('撤回须指向当前更正的成交。');
      requireSameOpenPeriod(d,book,str(flow.date),prior.settlement_date,opts);
      const next={version:1,status:'withdrawn',history:[...history,historyFrom(prior,'withdraw',at,reason)]};
      g.JEBooks.put(d,'flows',{...flow,settlement_correction:next});
      return next;
    }
    const facts=readLink(d,bid,flow,eventKey);
    requireSameOpenPeriod(d,book,str(flow.date),facts.settlementDate,opts);
    assertUnique(d,flow.id,facts);
    if(action==='apply'){
      if(prior?.status==='active')throw Error('该流水已有交收日期更正；请撤回或再次更正。');
      if(prior&&prior.status!=='withdrawn')throw Error('交收日期更正结构无效。');
    }else if(prior?.status!=='active')throw Error('再次更正须基于当前有效的交收日期更正。');
    else if(str(prior.event_key)===facts.eventKey&&prior.settlement_date===facts.settlementDate)throw Error('成交与交收日没有变化。');
    const active={version:1,status:'active',event_key:facts.eventKey,settlement_date:facts.settlementDate,signed_cents:facts.signedCents,
      original:facts.original,snapshot:facts.snapshot,event_basis:facts.eventBasis,journal_id:facts.journalId,
      journal_cash_cents:facts.signedCents,reason,history:[]};
    active.history=action==='apply'
      ?[...history,historyFrom(active,'apply',at,reason)]
      :[...history,historyFrom(prior,'supersede',at,reason)];
    g.JEBooks.put(d,'flows',{...flow,settlement_correction:active});
    return active;
  }

  function inspect(dump,bookId,options={}){
    const {start,end,openingFile,priorSeal,cash,positions,groups,activity,settlementGroups=[]}=options;
    const book=list(dump?.stores?.books).find(b=>b.id===bookId);
    if(!book||!date(start)||!date(end)||start>end)throw Error('请选择有效账套及期间。');
    const normalize=accountNormalizer(dump,book);
    const normalizeBankRows=rows=>list(rows).map(r=>{
      if(r.book_id!==book.id)return r;
      const account=bankAccount(r), acct=normalize(r.bank,account);
      return acct!==account?{...r,acct}:r;
    });
    dump={...dump,stores:{...dump.stores,flows:normalizeBankRows(dump.stores.flows),checkpoints:normalizeBankRows(dump.stores.checkpoints)}};
    const source=createSource(dump), issue=[], inputRows=(packet,kind)=>{
      if(!packet)return [];
      if(packet.kind!==kind||packet.book!==book.name||packet.end!==end){
        issue.push({status:'input_issue',kind,reason:'预览输入不属于本主体、期间或对账类别。'});return [];
      }
      issue.push(...list(packet.issues).map(r=>({...r,kind})));
      return list(packet.rows).map(r=>kind==='groups'?r:{...r,account:normalize(r.institution,r.account)});
    };
    const cashInput=inputRows(cash,'cash'),posInput=inputRows(positions,'positions'),groupInput=inputRows(groups,'groups');
    const independent=inputRows(activity,'activity').filter(r=>within(r.day,start,end));
    const C=g.JECashPreprocess, ctx=C?.context?.(dump,bookId,{period:{start,end}});
    const banks=[], missingBanks=[];
    for(const f of list(ctx?.flows??dump.stores.flows)){
      if(f.book_id!==book.id||!within(f.date,start,end))continue;
      const legacy=f.cash_preprocess?.decision?.route==='investment';
      const confirmed=C?.settlementEvidence?.(ctx,f)||legacy&&C?.status?.(ctx,f)?.state==='ready';
      const original=f.cash_preprocess?.original||f, origin=f.origin_evidence;
      const effect=reconciliationDay(dump,book.id,f,options);
      const locate=source(f), sourceAt=origin?.file&&origin.row?[origin.file,origin.section||origin.sheet||origin.page,origin.row].filter(Boolean).join(' / '):'';
      const institution=str(original.bank??f.bank);
      const recordedDay=str(f.date);
      const item={id:f.id,institution,account:normalize(institution,bankAccount(original)||bankAccount(f)),
        currency:ccy(original.currency??f.currency),day:effect.effective?effect.day:str(original.date??f.date),originalDay:recordedDay,
        correctionSource:effect.effective?effect.source:'',
        cents:minor(original.amount??f.amount,MONEY),tradeId:txId(original)||txId(f),
        source:[locate&&sourceAt?sourceAt+'；'+locate:locate,effect.effective?effect.source:''].filter(Boolean).join('；'),
        sourceKey:sourceKey(f)||sourceKey(original),originalKey:origin?.sha256&&origin.row?key(origin.sha256,str(origin.section||origin.sheet||origin.page).toLowerCase(),origin.row):''};
      if(effect.status==='stale')issue.push({status:'unverified',institution,account:item.account,currency:item.currency,
        day:recordedDay,originalDay:recordedDay,bankIds:[f.id],source:effect.source,reason:effect.reason});
      if(effect.effective||confirmed)banks.push(item);
      else if(C?.sourceDisposition?.(ctx,f)==='source-gap'||legacy&&C?.status?.(ctx,f)?.state!=='history'){
        missingBanks.push({...item,bankIds:[f.id],status:'missing_input',external:item.cents,
          reason:'资金流水缺可核实的交收依据，请核对原件。'});
      }
    }
    const broker=investments(dump,book,start,end,source,normalize);
    const cashResult=compareCash(dump,book,start,end,cashInput,source,{openingFile,priorSeal},broker);
    const holding=comparePositions(broker,posInput);
    const dims=r=>key(r.institution,r.account,r.currency,r.day,r.cents);
    const activityGroups=group(independent,dims), recorded=group(banks,dims);
    const duplicated=group(independent,r=>r.originalKey);
    const activityRows=[];
    for(const [k,rs] of activityGroups){
      for(const r of rs){
        if(duplicated.get(r.originalKey).length>1){
          issue.push({status:'input_issue',kind:'activity',source:r.source,reason:'同一原件交收资金记录重复，请保留唯一行。'});
          continue;
        }
        if(rs.length===1&&recorded.get(k)?.length===1)continue;
        activityRows.push(r);
      }
    }
    const settlements=[...matchSettlements([...banks,...activityRows],broker.trades,[...settlementGroups,...groupInput]),...missingBanks,...broker.future];
    if(!banks.length&&!activityRows.length&&!broker.trades.length&&!missingBanks.length)settlements.push({status:'no_evidence',reason:'本期暂无经确认的银行交收行或有已保存凭证的券商交收。'});
    if(!cashResult.rows.length)cashResult.rows.push({status:'missing_statement',reason:'未找到期末资金对账单或可核对的现金账户。'});
    if(!posInput.length)holding.unshift({status:'missing_statement',reason:'请提供期末第三方券商持仓。'});
    const unposted=broker.unposted;
    const entries=[...issue,...cashResult.rows,...holding,...settlements,...unposted];
    const info=new Set(['pass','matched','matched_group','outside_period','no_evidence']);
    const controls={reviewRequired:entries.some(r=>!info.has(r.status)),
      findings:entries.reduce((o,r)=>(o[r.status]=(o[r.status]||0)+1,o),{})};
    return {book,start,end,cash:cashResult.rows,cashRoll:cashResult.roll,positions:holding,settlements,cashTiming:broker.cashTiming,
      cashTimingSummary:cashResult.timingSummary,unposted,issues:issue,controls};
  }

  function exportCsv(result){
    const headings=['Section','Status','Institution','Account','Currency','Balance_Basis','Coverage_Level','Institution_Type','Security','Cash_Code','Bank_Date','Trade_Date','Settlement_Date',
      'Trade_ID','Bank_Flow_IDs','Trade_Keys','Statement','Ledger','Difference','Reason','Source','Posted_Cash_USD','Settlement_Adjustment_USD','Settlement_Basis_TB_USD',
      'Original_Bank_Date','Settlement_Correction_Source'];
    const q=v=>{
      const s=String(v??''), protect=typeof v!=='number'&&/^(?:[\t\r\n]|[\u0000-\u0020]*[=+@-])/.test(s);
      return '"'+(protect?"'":'')+s.replace(/"/g,'""')+'"';
    };
    const rows=[];
    for(const k of ['cash','positions','settlements','cashTiming','cashTimingSummary','unposted','issues','cashRoll']){
      for(const original of list(result[k])){
        const r=k==='cashRoll'?{...original,institution:original.bank,account:original.acct,external:original.actualCents,
          ledger:original.expectedCents,delta:original.diffCents}:original;
        const scale=k==='positions'?QTY:MONEY, val=x=>int(x)?x/scale:null;
        rows.push([k,r.statusLabel||statuses[r.status]||r.status,r.institution,r.account,r.currency,
          k==='cash'?r.balance_basis:null,k==='cash'?r.coverage_level:null,k==='cash'?r.institution_type:null,r.security,r.code,k==='unposted'?null:r.day,r.tradeDay,r.settlementDay??(k==='unposted'?r.day:null),
          r.tradeId,r.bankIds?.join(' / '),r.tradeKeys?.join(' / ')||r.id,val(r.external),val(r.ledger??r.cents),val(r.delta),r.reason,r.source,
          val(r.reportingUsd),val(r.adjustmentUsd),val(r.adjustedUsd),r.originalDay??'',r.correctionSource??'']);
      }
    }
    const name=result.book.name.replace(/[<>:"/\\|?*\x00-\x1f]/g,'_');
    return {name:'第三方对账_'+name+'_'+result.start+'_'+result.end+'.csv',
      blob:new Blob(['\ufeff',[headings,...rows].map(r=>r.map(q).join(',')).join('\r\n')],{type:'text/csv;charset=utf-8'})};
  }
  const api={parse,template,inspect,matchSettlements,exportCsv,statuses,saveSettlementCorrection,reconciliationDay};
  g.JEStatementReconciliation=api;
  if(typeof module!=='undefined'&&module.exports)module.exports=api;
})(typeof window!=='undefined'?window:globalThis);

;
/* Closing reconciliations over the exact current book snapshot. No writes. */
(function (g) {
  'use strict';
  const definitions = [
    ['bank_flows', '银行流水处理状态', 'cash-preprocess'],
    ['bank_balances', '银行余额与流水勾稽', 'validate'],
    ['bank_vouchers', '银行凭证平衡、来源与复算', 'validate'],
    ['bank_reports', '银行报表与凭证合计', 'reports'],
    ['full_tb', '全科目期初、发生额及期末 TB', 'report-tb'],
    ['quality', '适用质量规则与系统检查', 'quality'],
    ['investment_flows', '投资流水与来源差异', 'invest-flows'],
    ['investment_vouchers', '投资凭证与历史重算', 'invest-je'],
    ['investment_reports', '期末持仓与估值', 'invest-reports'],
  ];
  const same = (a,b) => String(a) === String(b);
  const inBook = (r,id) => !id || same(r.book_id,id);
  function businessDate(d,id) {
    const s = d.stores;
    const dates = [...s.flows, ...s.checkpoints, ...s.vouchers].filter(r => inBook(r,id)).map(r => r.date);
    for (const r of s.meta) if (inBook(r,id) && ['inv.event','inv.journal','biz.event'].includes(r.key)) dates.push(r.value?.date);
    return dates.reduce((last, day) => day > last && g.JEEngine.validDate(day) ? day : last, '');
  }
  function closingPeriod(book, cutoff) {
    if (!book) return null;
    const P = g.JEPeriods || (typeof module !== 'undefined' && module.exports ? require('./accounting_period.js') : null);
    const period = P.periodFor(P.kindFor(book),cutoff);
    return period && period.end === cutoff && !(P.operatingScope(book)?.start>period.start) ? period : null;
  }
  function inspectForClose(d,id,cutoff,options={}) {
    const book = d.stores.books.find(b=>same(b.id,id));
    if (!book) throw new Error('请选择要关账的主体');
    const period = closingPeriod(book,cutoff);
    if (!period) throw new Error('关账截止日必须是账套会计周期的期末日');
    return {...reconcileCutoff(d,book.id,cutoff,period.kind,options),period};
  }
  function bankPending(flows,rules,checkCash) {
    const active = new Map(rules.filter(r => r.enabled !== false).map(r => [r.code,r]));
    return flows.filter(f => {
      if (f.voucher_id != null) return false;
      const decision=checkCash?.(f);
      if(decision==='handled')return false;
      if(decision==='pending')return true;
      if (f.status === 'excluded' && (f.include_override === false || active.get(f.rule_code)?.action === 'exclude')) return false;
      if (f.status === 'tiny' && f.amount_usd != null) {
        try { if (g.JEEngine.toCents(f.amount_usd) === 0) return false; } catch (_) {}
      }
      return true;
    });
  }
  function investmentStatus(input,result,cutoff,active=()=>true) {
    const current=result.rows.filter(r=>active(r.event));
    const rows = new Map(result.rows.map(r => [r.event.key,r])), journals = input.saved.filter(j => (!cutoff || j.date <= cutoff)&&active(j));
    const saved = new Set(journals.map(j => j.key));
    const codes = new Set([...input.coa.map(a=>String(a.code)),...input.cash.map(a=>String(a.cash_code))]);
    const stale = journals.filter(j => !g.JEInvestmentEngine.samePosting(j,rows.get(j.key)) || j.lines.some(l=>!codes.has(String(l.code))));
    return {
      review: current.filter(r => r.status === 'review' || r.status === 'mapping' || (!r.event.approved && r.alerts.length)),
      pending: current.filter(r => r.status === 'ready' && !saved.has(r.event.key)),
      stale,
      unmarked: result.positions.filter(r => (r.qty > 0 || ['03-31','06-30','09-30','12-31'].includes(cutoff?.slice?.(5))&&
        r.fvAccounts.some(a=>a.c||a.u)) &&
        (!r.markValid || !r.mark || (cutoff && r.mark.date !== cutoff))),
      journals,
    };
  }
  // Date-based reconciliation remains available for diagnosis; locking must use inspectForClose.
  function inspect(d,id,cutoff,options={}) {
    return reconcileCutoff(d,id,cutoff,undefined,options);
  }
  function reconcileCutoff(d,id,cutoff,periodKind,options={}) {
    const {JEBookOps:O,JEEngine:E,JEValidate:V,JEQuality:Q,JEReports:R,JEInvestmentData:D,JEInvestmentEngine:I} = g;
    if (!E.validDate(cutoff)) throw new Error('请选择有效的关账截止日');
    const whole = O.projection(d,id,{noSourceBytes:true}), allInv = D.input(d,id), book=allInv.book, P=g.JEPeriods||(typeof module!=='undefined'&&module.exports?require('./accounting_period.js'):null);
    const natural=P.periodFor(P.kindFor(book),cutoff), setup=P.operatingScope(book);
    const start=book.period_kind||setup?natural.start:'0001-01-02';
    const history=r=>!!(r.historical_cash||r.historical_import||P.isReference(d,id,r.date));
    const inPeriod=r=>!history(r)&&(!E.validDate(r.date)||r.date>=start&&r.date<=cutoff);
    const through=r=>!E.validDate(r.date)||r.date<=cutoff;
    const p = {...whole, flows:whole.flows.filter(inPeriod), checkpoints:whole.checkpoints.filter(inPeriod), vouchers:whole.vouchers.filter(inPeriod)};
    const activeCheckpoints=p.checkpoints.length, prior=new Date(Date.parse(start+'T00:00:00Z')-86400000).toISOString().slice(0,10);
    const currentAccounts=new Set([...p.flows,...p.checkpoints].map(E.accountKey)), openingGroups=new Set(p.checkpoints
      .filter(c=>c.date===start&&E.checkpointKind(c)==='opening').map(E.accountKey));
    const cashAnchors=whole.checkpoints.filter(c=>c.date===prior&&E.checkpointKind(c)==='ending'&&currentAccounts.has(E.accountKey(c)));
    p.checkpoints.push(...cashAnchors.filter(c=>!openingGroups.has(E.accountKey(c))).map(c=>({...c,date:start,
      checkpoint_type:'opening',kind:'opening',source_refs:E.sourceRefs(c,true)})));
    const inv = {...allInv, events:allInv.events.filter(through), saved:allInv.saved.filter(through), fx:allInv.fx.filter(through)};
    const cashKey = r => g.JEAccountMapping.cashKey(r.entity,r.bank,r.currency);
    const bankKeys = new Set([...p.flows,...p.checkpoints].map(cashKey));
    p.bank_accounts = p.bank_accounts.filter(r => bankKeys.has(cashKey(r)));
    const bankCodes = new Set(p.bank_accounts.map(r=>String(r.cash_code)));
    for (const v of p.vouchers) for (const l of v.lines || []) bankCodes.add(String(l.code));
    p.coa = Object.fromEntries(Object.entries(p.coa).map(([entity,rows])=>[entity,rows.filter(r=>String(r.nature||'').trim().toLowerCase()!=='cash'||bankKeys.has(cashKey(r))||bankCodes.has(String(r.code)))]));
    p.fx = Object.fromEntries(Object.entries(p.fx).filter(([key])=>key.slice(0,7)<=cutoff.slice(0,7)));
    const master = O.master(p), checks = {}, blockers = [], entries = [];
    const biz=(d.stores.meta||[]).filter(r=>r.key==='biz.event'&&r.book_id===id);
    const bizHistorical=biz.filter(r=>inPeriod(r.value)), bizPosted=new Set(p.vouchers.map(v=>v.biz_event_id).filter(Boolean));
    const activeEvents=inv.events.filter(inPeriod), activeJournals=inv.saved.filter(inPeriod);
    const financialRows = p.flows.length + activeCheckpoints + p.vouchers.length + activeEvents.length + activeJournals.length+bizHistorical.length;
    const issue = (message, detail = '') => ({message, detail:String(detail||'')});
    if (!financialRows) blockers.push({...issue('截止日内没有可锁定的业务数据'),route:'books'});
    const add = (code,count,issues,applicable = count > 0) => {
      const status = issues.length ? 'blocked' : applicable ? 'pass' : 'na';
      checks[code] = {status,count: applicable ? count : 0};
      const [,label,route] = definitions.find(x => x[0] === code);
      entries.push({code,label,route,count,status,issues:issues.slice(0,20),totalIssues:issues.length});
      if (issues.length) blockers.push({message:label + '：' + issues.length + ' 项待处理',route});
    };
    const cash=g.JECashPreprocess, review=cash&&p.flows.some(f=>cash.reviewable(f)&&f.voucher_id==null)
      ?cash.context(d,id,{period:{start,end:cutoff}}):null;
    const investmentPosted=new Set(inv.saved.map(v=>v.key)), unresolved=new Set(), sourceGaps=[];
    const checkCash=review?f=>{
      if(!cash.reviewable(f))return '';
      const a=cash.status(review,review.flowMap.get(String(f.id))||f);
      if(a.state==='settlement')return 'handled';
      if(a.state==='source-gap'){sourceGaps.push(f);return 'handled';}
      if(a.state==='history'&&f.interest_transfer_reconciled&&f.include===false)return 'handled';
      if(a.state==='history')return 'pending';
      if(a.state!=='ready'){unresolved.add(String(f.id));return 'pending';}
      if(['allocation','exclude','transfer_reconcile','tiny_fx'].includes(a.route)||a.route==='investment'&&investmentPosted.has(a.ref?.event_key))return 'handled';
      return '';
    }:null;
    const pending = bankPending(p.flows,p.rules,checkCash), describeFlow = f => [f.date,f.bank,f.description,'来源行 '+(f.source_row||f.row||'—')].filter(Boolean).join(' · ');
    const flowIssues = pending.map(f => issue(unresolved.has(String(f.id))?'资金流水预处理未完成':f.pairing_unmatched ? '流水待配对' :
      f.include && f.rule_code ? '流水已勾选但还没有凭证' : '流水尚未分类或未确认排除',describeFlow(f)));
    const flowSide = new Map(whole.flows.map(f=>[String(f.id),inPeriod(f)])), voucherSide = new Map(whole.vouchers.map(v=>[String(v.id),inPeriod(v)]));
    const pairs = new Map();
    for (const f of whole.flows) {
      const side=inPeriod(f), pair=f.manual_pair?.key;
      if (pair) {
        if (pairs.has(pair)&&pairs.get(pair)!==side) flowIssues.push(issue('配对两笔流水跨越截止日',describeFlow(f)));
        else pairs.set(pair,side);
      }
      if (f.voucher_id!=null && voucherSide.has(String(f.voucher_id)) && voucherSide.get(String(f.voucher_id))!==side)
        flowIssues.push(issue('流水与凭证分属截止日两侧',describeFlow(f)));
    }
    for (const f of p.flows.filter(r=>!E.validDate(r.date))) flowIssues.push(issue('流水日期无效，无法判定期间',describeFlow(f)));
    add('bank_flows',p.flows.length,flowIssues);

    const bank = !!(p.flows.length || p.checkpoints.length || p.vouchers.length), v = V.buildValidation(p,master);
    const recon = Q.bankReconciliation(p,master), balanceIssues = [];
    const checkpoints = new Set();
    for(const c of cashAnchors) {
      const key=E.accountKey(c);
      if(cashAnchors.filter(other=>E.accountKey(other)===key).length>1||
         p.checkpoints.some(x=>x.date===start&&E.accountKey(x)===key&&E.checkpointKind(x)==='opening'&&E.toCents(x.balance)!==E.toCents(c.balance)))
        balanceIssues.push(issue('期初与前一期银行余额不一致或有重复',[c.bank,c.acct,c.currency,c.date].join(' · ')));
    }
    for (const cp of p.checkpoints) {
      const key=JSON.stringify([E.accountKey(cp),cp.date,E.checkpointKind(cp)]);
      if (checkpoints.has(key)) balanceIssues.push(issue('同一来源账号同日同类余额重复',[cp.bank,cp.acct,cp.currency,cp.date].filter(Boolean).join(' · ')));
      checkpoints.add(key);
    }
    for (const a of recon.breaks) balanceIssues.push(issue('银行期末余额与流水有差异', [a.bank,a.acct,a.currency,a.end_date,a.diff].filter(x=>x!=null&&x!=='').join(' · ')));
    for (const a of recon.issues) balanceIssues.push(issue('余额核对缺少资料或不能执行', [a.bank,a.acct,a.currency,a.end_date,a.status].filter(Boolean).join(' · ')));
    if (periodKind === 'week') {
      // Weekly statements can start mid-month or span a month end. Require a real
      // reconciled ending checkpoint for every account, not synthetic month anchors.
      const endings = new Set(recon.checks.filter(c=>c.executed && c.hasEnding).map(c=>c.fullkey));
      const accounts = new Map([...p.flows,...p.checkpoints].map(a=>[E.accountKey(a),a]));
      for (const [key,a] of accounts) if (!endings.has(key))
        balanceIssues.push(issue('银行账号缺少已核对的期末余额',[a.bank,a.acct,a.currency].filter(Boolean).join(' · ')));
    } else {
      for (const a of v.incomplete) balanceIssues.push(issue('按月核对资料不完整', [a.bank,a.acct,a.currency,a.month,a.status].filter(Boolean).join(' · ')));
      for (const a of v.periods.filter(r=>r.pass===false)) balanceIssues.push(issue('月度余额与流水有差异',[a.bank,a.acct,a.currency,a.month,a.diff].filter(x=>x!=null&&x!=='').join(' · ')));
    }
    if(periodKind&&(p.flows.length||activeCheckpoints)){
      const boundary=g.JEReportData?.prepare(d,'bank',{bookIds:[id],start,end:cutoff}).compute(id);
      if(boundary?.status==='unexecuted'&&!boundary.data)balanceIssues.push(issue(boundary.reason||'全期银行余额核对未执行'));
      for(const a of boundary?.data?.rows||[])if(a.status!=='pass'&&currentAccounts.has(E.accountKey({entity:book.name,...a})))
        balanceIssues.push(issue('全期银行余额未勾稽',[a.bank,a.acct,a.currency,a.statusLabel].join(' · ')));
    }
    if ((p.flows.length || p.checkpoints.length) && !recon.executedCount && !balanceIssues.length) balanceIssues.push(issue('未找到可完成的期初至期末余额区间'));
    add('bank_balances',recon.executedCount,balanceIssues,!!(p.flows.length || p.checkpoints.length));

    const postings = [...v.unbalanced.map(x => issue('凭证借贷或结构异常',x.no + ' · ' + x.issues.join('；'))),
      ...v.linkIssues.filter(x => x.voucher || x.msg !== '已勾选生成但尚未生成（需重新生成）').map(x => issue(x.msg,x.voucher || x.row)),
      ...v.totals.srcMismatch.map(x => issue(x.msg || '按来源重算的凭证不一致',x.no)),
      ...v.mappingIssues.map(x => issue(x.msg || 'Cash 映射冲突',x.key)),
      ...bizHistorical.filter(r=>r.value.kind!=='opening'&&!bizPosted.has(r.id)).map(r=>issue('业务流水尚未生成凭证',r.value.date+' · '+r.value.note))];
    for (const x of whole.vouchers) {
      if ((x.source_ids || []).some(fid=>flowSide.has(String(fid))&&flowSide.get(String(fid))!==inPeriod(x))) postings.push(issue('凭证引用了另一期间的流水',x.no||x.id));
      if (inPeriod(x)&&!E.validDate(x.date)) postings.push(issue('凭证日期无效，无法判定期间',x.no||x.id));
    }
    if (v.totals.unverifiedCount && !postings.length) postings.push(issue('部分凭证未能按来源复算',v.totals.unverifiedCount+' 张'));
    add('bank_vouchers',p.vouchers.length,postings,p.vouchers.length > 0 || postings.length > 0);

    const reportIssues = sourceGaps.map(f=>issue('证券资金用途或交易来源待核',describeFlow(f)));
    if(bank&&(balanceIssues.length||postings.length||pending.length))reportIssues.push(issue('银行余额、流水或凭证待核对'));
    add('bank_reports',bank?2:0,reportIssues,bank);
    let evidence=null;
    if(book.period_kind||setup){
      const full=g.JEReportData?.prepare(d,'tb',{bookIds:[id],start,end:cutoff}).compute(id,{priorSeal:options.priorSeal});
      const tb=full?.data?.tb, proof=full?.data?.sourceProof, problems=[];
      if(!tb)problems.push(issue(full?.reason||'全科目试算表未执行'));
      else {
        if(!proof||proof.kind==='previous_seal'&&!proof.sha256)problems.push(issue('全科目期初缺可验证的原件或已锁期末依据'));
        if(proof?.kind==='source_final'){
          const stored=d.stores.meta.find(r=>r.key==='historical_opening_tb'&&r.book_id===id)?.value;
          const originals=new Set(d.stores.sources.map(r=>r.id)), window=stored?.archive_period;
          const final=whole.vouchers.filter(v=>v.historical_import&&window&&v.date>=window.start&&v.date<=window.end);
          const amounts=new Map();
          for(const v of final)for(const l of v.lines)amounts.set(String(l.code),(amounts.get(String(l.code))||0)+(l.dr_cr==='D'?1:-1)*l.usd_cents);
          if(!proof.archive_je_source_id||!originals.has(proof.archive_je_source_id)||!final.length||
              final.some(v=>v.historical_import.source_id!==proof.archive_je_source_id)||
              stored.rows.some(r=>r.cents+(amounts.get(String(r.code))||0)!==r.reference)||
              [...amounts.keys()].some(code=>!stored.rows.some(r=>String(r.code)===code)))
            problems.push(issue('历史定稿原件或逐科目期末承接未勾稽'));
        }
        const sum=(rows,get)=>rows.reduce((n,x)=>n+get(x),0), lines=rs=>rs.flatMap(v=>v.lines);
        const dr=ls=>sum(ls,l=>l.dr_cr==='D'?l.usd_cents:0), cr=ls=>sum(ls,l=>l.dr_cr==='C'?l.usd_cents:0);
        const bankLines=lines(p.vouchers), investLines=lines(activeJournals), entryCount=bankLines.length+investLines.length;
        if(tb.entries.length!==entryCount||sum(tb.rows,r=>r.debit)!==dr(bankLines)+dr(investLines)||
           sum(tb.rows,r=>r.credit)!==cr(bankLines)+cr(investLines)||sum(tb.rows,r=>r.opening)!==0||
           sum(tb.rows,r=>r.closing)!==0||dr(bankLines)!==cr(bankLines)||dr(investLines)!==cr(investLines))
          problems.push(issue('银行及投资分账、全科目发生额或期末借贷不一致'));
        if(!problems.length)evidence={start,end:cutoff,revision:d._rev,proof,
          ending:tb.rows.map(r=>({code:r.code,name:r.name||r.code,cents:r.closing,source:'已锁期末 '+cutoff})),
          sha256:g.JESources.sha256Text(g.JESummary.canonical({start,end:cutoff,revision:d._rev,proof,
            rows:tb.rows.map(r=>[r.code,r.opening,r.debit,r.credit,r.closing]),entries:tb.entries.map(e=>[e.recordId,e.date,e.code,e.side,e.cents])}))};
      }
      add('full_tb',tb?.rows.length||0,problems,true);
    }


    const q = Q.evaluate(p,master,p.quality_rules,{validation:v,reconciliation:recon});
    const qualityIssues = q.issues.map(i => issue(Q.issueMessage(i),[i.code,i.period,i.source_refs?.[0]?.source_row].filter(Boolean).join(' · ')));
    q.checks.filter(c => c.enabled !== false && c.unexecuted_count > 0).forEach(c => qualityIssues.push(issue('适用规则有未执行资料',c.name)));
    if (q.status === 'failed' && !qualityIssues.length) qualityIssues.push(issue(q.error || '质量检查未能完成'));
    const executed=q.checks.filter(c=>c.executed).length;
    add('quality',executed,qualityIssues,!!(executed || qualityIssues.length));

    const invResult = I.replay(inv,cutoff), status = investmentStatus(inv,invResult,cutoff,inPeriod);
    const rowDetail = r => [r.event.date,r.asset?.name || r.event.asset,r.event.source_row && '来源行 ' + r.event.source_row].filter(Boolean).join(' · ');
    const bookAssets=new Map(inv.assets.map(a=>[a.key,a]));
    const gaps=activeEvents.filter(e=>!investmentPosted.has(e.key)).flatMap(e=>{
      const details=D.operationalSourceGaps?.(book,e,bookAssets.get(e.asset))||[];
      return details.length?[issue('券商成交来源待核：'+details.map(x=>x.label).join('、'),rowDetail({event:e,asset:bookAssets.get(e.asset)}))]:[];
    });
    add('investment_flows',activeEvents.length,[...gaps,...status.review.map(r => issue(r.issues.concat(r.event.approved?[]:r.alerts).join('；') || '需要复核',rowDetail(r)))]);
    add('investment_vouchers',status.journals.length,[
      ...status.pending.map(r=>issue('投资流水尚未保存凭证',rowDetail(r))),
      ...status.stale.map(j=>issue('已保存投资凭证的金额与重算不同，或历史科目已不存在',j.date+' · '+j.asset)),
    ],!!(activeEvents.length || activeJournals.length));
    const marks = status.unmarked.map(r=>issue('持仓缺少截止日有效估值',(inv.assets.find(a=>a.key===r.asset)?.name || r.asset)+' · '+(r.mark?.date || '无估值')));
    if (invResult.blocked.length || status.review.length || status.pending.length || status.stale.length) marks.push(issue('有投资流水或凭证尚未核对，报表不能关账'));
    const dividends=g.JEDividendBridge?.build(d,id,start,cutoff);
    if(dividends?.unallocated.length)marks.push(issue('已入账股息或扣税缺标的',dividends.unallocated.length+' 条分录待分配'));
    if(dividends?.conflicts.length)marks.push(issue('两台账分红来源待去重',dividends.conflicts.length+' 组'));
    if(dividends?.issues.length)marks.push(issue('银行分红科目待核对',dividends.issues.length+' 笔'));
    add('investment_reports',invResult.positions.length,marks,!!inv.events.length||!!dividends?.entries.length);
    const laterCount=[...whole.flows,...whole.checkpoints,...whole.vouchers,...allInv.events,...allInv.saved,...biz.map(r=>r.value)].filter(r=>r.date>cutoff).length;
    return {bookId:id,revision:d._rev,localRevision:d._local_rev,start,cutoff,entries,blockers,checks,financialRows,laterCount,evidence,ok:!blockers.length};
  }
  const api = {definitions,businessDate,closingPeriod,bankPending,investmentStatus,inspect,inspectForClose};
  g.JEClosure = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);

;
/* Only called by the local service with its locked, current disk snapshot. */
globalThis.TextEncoder = class {
  encode(text) {
    const bytes=[];
    for(const c of String(text)) {
      let n=c.codePointAt(0);
      if(n>=0xd800&&n<=0xdfff)n=0xfffd;
      if(n<0x80)bytes.push(n);
      else if(n<0x800)bytes.push(0xc0|(n>>6),0x80|(n&63));
      else if(n<0x10000)bytes.push(0xe0|(n>>12),0x80|((n>>6)&63),0x80|(n&63));
      else bytes.push(0xf0|(n>>18),0x80|((n>>12)&63),0x80|((n>>6)&63),0x80|(n&63));
    }
    return Uint8Array.from(bytes);
  }
};
async function replayAuthority({data,locks,request}) {
  const options={cutoffFor:id=>locks[id]||'',businessReview:!!request.scope,authorityReplay:true};
  if(request.type==='close') {
    const result=JEClosure.inspectForClose(data,request.book,request.cutoff,{priorSeal:request.priorSeal});
    return {ok:result.ok,checks:result.checks,period:result.period,blockers:result.blockers,
      evidence:result.evidence,revision:result.revision};
  }
  if(request.type==='dividend_conflict') {
    return request.items.map(r=>JEDividendBridge.conflict(data,r.book_id,r.product,r.voucher));
  }
  if(request.type==='summary') {
    const summaries=JESummary.create(data);
    return request.items.map(r=>r.product==='investment'?summaries.investment(r.book_id,r.voucher):summaries.bank(r.voucher));
  }
  if(request.type==='investment_fee_rounding') {
    const configs=new Map();
    return request.items.map(item=>{
      if(!configs.has(item.book))configs.set(item.book,JEInvestmentData.input(data,item.book));
      const config=configs.get(item.book), after=config.events.find(e=>e.key===item.key);
      return JEInvestmentData.canCorrectUnpostedBuyFee(config,item.before,after);
    });
  }
  if(request.type==='cash_fx_confirm') {
    const contexts=new Map(), pairChecks=new Map();
    return request.items.map(item=>{
      const key=JSON.stringify([item.book,item.start,item.end]);
      if(!contexts.has(key))contexts.set(key,JECashPreprocess.context(data,item.book,
        {...options,period:{start:item.start,end:item.end}}));
      const ctx=contexts.get(key), flow=ctx.flowMap.get(item.id), pair=flow?.manual_pair;
      const decision=flow?.cash_preprocess?.decision;
      if(!flow||pair?.kind!=='fx_group'||decision?.type!=='fx'||decision?.route!=='pair'||
        pair.rule_code!==decision.rule_code||pair.reason!==decision.reason||
        flow.date<item.start||flow.date>item.end)
        return '换汇确认日期或已保存的配对依据无效。';
      const pairKey=JSON.stringify([key,pair.key]);
      if(!pairChecks.has(pairKey)){
        const linked=pair.member_ids.map(id=>ctx.flowMap.get(id));
        const stable=linked.every(f=>f&&f.cash_preprocess?.decision?.reason===pair.reason&&
          JSON.stringify(f.manual_pair)===JSON.stringify(pair));
        const status=stable?JECashPreprocess.status(ctx,flow):null;
        pairChecks.set(pairKey,status?.state==='ready'?'':status?.message||'换汇对手或确认依据不一致。');
      }
      return pairChecks.get(pairKey);
    });
  }
  if(request.type==='investment_confirm') {
    const configs=new Map();
    return request.items.map(item=>{
      try {
        if(!configs.has(item.book))configs.set(item.book,JEInvestmentData.input(data,item.book));
        const config=configs.get(item.book), event=config.events.find(e=>e.key===item.key);
        JEInvestmentData.checkGolden(data,item.book,config,event,event.golden,true);
        return '';
      } catch(err) {return err.message;}
    });
  }
  if(request.type!=='posting')throw new Error('未知权威检查');
  const oldV=new Set(data.stores.vouchers.map(v=>String(v.id)));
  const oldI=new Set(data.stores.meta.filter(r=>r.key==='inv.journal').map(r=>JSON.stringify([r.book_id,r.value.key])));
  const scope=request.scope;
  let candidate=data;
  if(scope){
    const plan=await JEPeriodGeneration.plan(data,{bookId:scope.book_id,
      period:{kind:scope.kind,start:scope.start,end:scope.end},types:scope.categories,flowIds:scope.flow_ids},
      scope.q3_special?{...options,q3SpecialGroups:request.q3SpecialGroups}:options);
    if(!plan.candidate)return {bank:[],invest:[],flows:[],reason:plan.result.issues[0]?.message};
    candidate=plan.candidate;
  } else {
    for(const id of request.books)await JEBookOps.generate(candidate,[id],options);
  }
  const bank=candidate.stores.vouchers.filter(v=>!oldV.has(String(v.id)));
  const ids=new Set(bank.flatMap(v=>(v.source_ids||[]).map(String)));
  return {bank,invest:candidate.stores.meta.filter(r=>r.key==='inv.journal'&&!oldI.has(JSON.stringify([r.book_id,r.value.key]))),
    flows:candidate.stores.flows.filter(f=>ids.has(String(f.id)))};
}
