/*!
 * TakeEats 操作ガイド（外付け） guide.js
 *
 * 拡張機能（試作）とタグ埋め込み（本番）の両方で、この同じファイルを使う。
 * 管理画面のコードには触れず、画面の上にガイドを重ねるだけ。
 * 何かに失敗したときは「何も出さない」で終わり、管理画面の動きは止めない。
 *
 * タグで使う場合（GTMのカスタムHTMLなど）：
 *   <script async src="https://…github.io/…/guide.js" data-source="https://…github.io/…/guides.json"></script>
 *   data-source … ガイド定義（guides.json）のURL
 *   data-log    … 記録の送り先（任意。なければ送らない）
 *   data-store  … ブランド名（省略時はサブドメインから判定。stores での絞り込みに使う）
 *   data-debug  … 付けるとコンソールに動作を出す
 */
(() => {
  'use strict';
  if (window.TEGuide) return;

  const VERSION = '0.6.0';
  const HOST_ID = 'te-guide-host';
  const RUN_ATTR = 'data-te-guide';
  const KEYS = { tour: 'teGuide.tour', cid: 'teGuide.cid', defs: 'teGuide.defs', fields: 'teGuide.fields', pv: 'teGuide.pv', seen: 'teGuide.seen', go: 'teGuide.go' };
  const DEFAULTS = {
    source: '', // ガイド定義のURL（GASウェブアプリ、またはJSONファイル）
    logUrl: '', // ログの送り先。空なら source と同じ（JSONファイルなら送らない）
    mode: 'tag', // 'tag' | 'extension'
    showTest: false, // 公開＝テスト の行も出すか（拡張機能では true）
    storeId: '',
    cacheSec: 300,
    hidden: false,
    helpCenterUrl: 'https://help.take-eats.jp/shop-help',
    transport: null,
    debug: false,
  };

  let cfg = { ...DEFAULTS };
  let defs = null; // { enabled, items }
  let started = false;
  let host = null;
  let ui = null;
  let bubble = null; // { anchor, mode, placement, tipId }
  let tour = null; // 表示中のツアーの手順
  let tourToken = 0;
  let picker = null;
  const tips = new Map(); // id -> { item, el, mk }
  const badges = new Map(); // id -> { item, el, mk, n }（設定項目の番号札）
  let pv = null; // お客様画面の小窓 { url, title, pad }
  let pg = null; // 画面のガイド（このページでできること） { steps, i, key, auto }
  let autoTimer = 0;
  const missing = new Set();
  const timers = [];
  let observer = null;
  let lastUrl = '';
  let missTimer = 0;
  let refreshTimer = 0;
  let lastRefresh = 0;
  let layoutPending = false;
  const queue = [];
  let flushTimer = 0;

  // ---------------------------------------------------------------- 小物
  const dlog = (...a) => { if (cfg.debug) console.log('[TEGuide]', ...a); };
  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const ls = () => window.localStorage;
  const ss = () => window.sessionStorage;
  const store = {
    get(k, s) { try { return JSON.parse(s().getItem(k)); } catch (e) { return null; } },
    set(k, v, s) { try { s().setItem(k, JSON.stringify(v)); } catch (e) { /* 保存できない環境でも動く */ } },
    del(k, s) { try { s().removeItem(k); } catch (e) { /* 同上 */ } },
  };
  // https のリンクか、管理画面の中のパス（/manage/… など）だけを通す
  const safeUrl = (u) => {
    const s = String(u || '').trim();
    return /^https?:\/\//i.test(s) || /^\/(?!\/)/.test(s) ? s : '';
  };
  const isInternal = (u) => /^\/(?!\/)/.test(u);
  function linkEl(href, label, cls, onclick) {
    const internal = isInternal(href);
    return h('a', { class: cls, href, target: internal ? null : '_blank', rel: internal ? null : 'noopener', onclick },
      internal ? (label.internal || 'この画面を開く →') : (label.external || '記事を読む ↗'));
  }
  // 店舗管理画面は ブランド名.take-eats.jp なので、サブドメインをブランドの識別に使う
  function brandOf(hostname) {
    const m = /^([^.]+)\.take-?eats\.jp$/i.exec(hostname || '');
    return m ? m[1] : '';
  }

  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
      else if (k === 'class') el.className = v;
      else el.setAttribute(k, v === true ? '' : String(v));
    }
    for (const kid of kids.flat()) {
      if (kid == null || kid === false) continue;
      el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
    }
    return el;
  }

  function deviceKind() {
    const ua = navigator.userAgent || '';
    if (/iPhone|Android.+Mobile/i.test(ua)) return 'phone';
    if (/iPad|Android/i.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'tablet';
    return 'pc';
  }

  function clientId() {
    let id = store.get(KEYS.cid, ls);
    if (!id) {
      id = Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
      store.set(KEYS.cid, id, ls);
    }
    return id;
  }

  // ---------------------------------------------------------------- 通信
  const defaultTransport = {
    async getJSON(url) {
      const r = await fetch(url, { credentials: 'omit', cache: 'no-store' });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    },
    post(url, body) {
      const data = JSON.stringify(body);
      try {
        if (navigator.sendBeacon && navigator.sendBeacon(url, new Blob([data], { type: 'text/plain;charset=utf-8' }))) return;
      } catch (e) { /* 次の手段へ */ }
      fetch(url, { method: 'POST', mode: 'no-cors', keepalive: true, body: data, headers: { 'Content-Type': 'text/plain;charset=utf-8' } }).catch(() => {});
    },
  };
  const transport = () => cfg.transport || defaultTransport;

  async function loadDefs(force) {
    const cached = store.get(KEYS.defs, ls);
    const fresh = cached && cached.src === cfg.source && Date.now() - cached.at < cfg.cacheSec * 1000;
    if (!force && fresh) return cached.data;
    try {
      const url = force ? cfg.source + (cfg.source.includes('?') ? '&' : '?') + 'nocache=1' : cfg.source;
      const data = await transport().getJSON(url);
      store.set(KEYS.defs, { src: cfg.source, at: Date.now(), data }, ls);
      return data;
    } catch (e) {
      if (cached && cached.src === cfg.source) { dlog('配信元に届かないので前回の定義を使う', e); return cached.data; }
      throw e;
    }
  }

  const TYPE = { help: 'help', 'ヘルプ': 'help', tip: 'tip', 'ヒント': 'tip', tour: 'tour', 'ツアー': 'tour', field: 'field', '項目': 'field', preview: 'preview', 'プレビュー': 'preview', page: 'page', 'ページ': 'page', suggest: 'suggest', 'おすすめ': 'suggest' };
  function normalize(raw) {
    const live = (s) => /^(公開|true|on|live)$/i.test(s);
    const test = (s) => /^(テスト|test)$/i.test(s);
    const items = ((raw && raw.items) || [])
      .map((x) => ({
        id: norm(x.id),
        status: norm(x.status == null ? '公開' : x.status),
        type: TYPE[norm(x.type).toLowerCase()] || TYPE[norm(x.type)] || '',
        page: String(x.page || ''),
        target: String(x.target || ''),
        title: String(x.title || '').trim(),
        body: String(x.body || '').trim(),
        shows: String(x.shows || '').trim(), // 項目：お客様の画面ではどう見えるか
        recipe: norm(x.recipe), // おすすめ：開く施策レシピ
        url: String(x.url || '').trim(), // プレビュー：お客様画面のパス（{1} は page の * に当たった部分）
        link: safeUrl(x.link),
        tour: norm(x.tour),
        step: Number(x.step) || 0,
        action: /^(click|クリック)$/i.test(norm(x.action)) ? 'click' : 'next',
        placement: norm(x.placement).toLowerCase() === 'left' || norm(x.placement) === '左' ? 'left'
          : norm(x.placement).toLowerCase() === 'top' || norm(x.placement) === '上' ? 'top' : '',
        stores: norm(x.stores),
        when: String(x.when || '').trim(), // 出す条件（この対象が見つかるときだけ出す）。例：filled:input[name="limitedItemStock"]
      }))
      .filter((x) => x.id && x.type && (live(x.status) || (cfg.showTest && test(x.status))))
      .filter((x) => {
        // 「店舗」列はブランド（サブドメイン）のカンマ区切り。拡張機能では絞らない
        if (!x.stores || cfg.mode === 'extension') return true;
        return x.stores.split(/[,、\s]+/).includes(String(cfg.storeId));
      });
    // exclude … ガイドを一切出さない画面（ログイン画面など）
    const cl = raw && raw.checklist;
    const checklist = cl && Array.isArray(cl.steps) && (live(norm(cl.status || '公開')) || (cfg.showTest && test(norm(cl.status))))
      ? {
        title: String(cl.title || '開店準備チェックリスト'),
        pages: String(cl.pages || ''),
        when: String(cl.when || ''),
        offPages: String(cl.offPages || ''),
        lead: String(cl.lead || ''),
        steps: cl.steps.map((x) => ({
          id: norm(x.id), title: String(x.title || ''), minutes: String(x.minutes || ''), benefit: String(x.benefit || ''),
          link: safeUrl(x.link), page: String(x.page || ''), done: String(x.done || ''), tour: norm(x.tour), manual: !!x.manual,
          check: String(x.check || ''), preview: safeUrl(x.preview),
        })).filter((x) => x.id && x.title),
        finish: cl.finish ? { title: String(cl.finish.title || ''), body: String(cl.finish.body || '') } : null,
      }
      : null;
    const rc = raw && raw.recipes;
    const recipes = rc && Array.isArray(rc.items) && (live(norm(rc.status || '公開')) || (cfg.showTest && test(norm(rc.status))))
      ? {
        title: String(rc.title || '集客・販促のやり方'),
        pages: String(rc.pages || ''),
        launchPages: String(rc.launchPages || ''),
        items: rc.items.map((r) => ({
          id: norm(r.id), title: String(r.title || ''), purpose: String(r.purpose || ''), forWhom: String(r.forWhom || ''),
          minutes: String(r.minutes || ''), customer: String(r.customer || ''), preview: safeUrl(r.preview),
          places: (r.places || []).map((x) => ({ label: String(x.label || ''), text: String(x.text || '') })),
          steps: (r.steps || []).map((x) => ({ text: String(x.text || ''), link: safeUrl(x.link), page: String(x.page || ''), target: String(x.target || ''), title: String(x.title || ''), body: String(x.body || '') })),
          copies: (r.copies || []).map((x) => ({ label: String(x.label || ''), text: String(x.text || '') })),
          fill: r.fill && r.fill.page ? { page: String(r.fill.page), label: String(r.fill.label || 'おすすめの設定を入れる'), note: String(r.fill.note || ''), fields: (r.fill.fields || []).map((f) => ({ sel: String(f.sel || ''), value: f.value })) } : null,
          note: String(r.note || ''),
        })).filter((r) => r.id && r.title),
      }
      : null;
    return { enabled: !(raw && raw.enabled === false), exclude: String((raw && raw.exclude) || ''), items, checklist, recipes };
  }

  // ---------------------------------------------------------------- ログ
  function logTarget() {
    const u = cfg.logUrl || cfg.source;
    if (!u || /\.json(\?|#|$)/i.test(u) || /^chrome-extension:/i.test(u)) return '';
    return u;
  }
  function log(ev, id, extra) {
    const e = { t: new Date().toISOString(), ev, id: id || '', path: location.pathname, extra: extra == null ? '' : String(extra) };
    dlog('log', e);
    if (!logTarget()) return;
    queue.push(e);
    if (queue.length >= 20) flush();
    else if (!flushTimer) flushTimer = setTimeout(flush, 5000);
  }
  function flush() {
    clearTimeout(flushTimer);
    flushTimer = 0;
    if (!queue.length || !logTarget()) return;
    const events = queue.splice(0);
    try {
      transport().post(logTarget(), { v: VERSION, mode: cfg.mode, cid: clientId(), store: cfg.storeId, device: deviceKind(), events });
    } catch (e) { dlog('ログ送信に失敗', e); }
  }

  // ---------------------------------------------------------------- 画面と対象の判定
  function escapeRe(s) { return s.replace(/[.+?^${}()|[\]\\]/g, '\\$&'); }
  // 一致すれば * ・ ** に当たった部分の配列、しなければ null
  function pageMatch(spec) {
    for (let p of String(spec || '').split(/\n|\|\|/)) {
      p = p.trim();
      if (!p) continue;
      if (p === '*') return [];
      if (/^re:/i.test(p)) {
        try { const m = new RegExp(p.slice(3)).exec(location.href); if (m) return m.slice(1); } catch (e) { /* 次へ */ }
        continue;
      }
      let subject = p.startsWith('/') ? location.pathname : location.host + location.pathname;
      if (p.includes('?')) subject += location.search;
      // * は「/ を含まない1区切り」、** は「何でも」
      const body = p.split('**').map((part) => part.split('*').map(escapeRe).join('([^/]*)')).join('(.*)');
      const m = new RegExp('^' + body + '/?$').exec(subject);
      if (m) return m.slice(1);
    }
    return null;
  }
  const pageMatches = (spec) => !!pageMatch(spec);

  function isOursEl(el) { return !!(host && el && (el === host || host.contains(el))); }
  function isVisible(el) {
    if (!el || !el.isConnected || isOursEl(el)) return false;
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return false;
    const cs = getComputedStyle(el);
    return cs.display !== 'none' && cs.visibility !== 'hidden' && cs.opacity !== '0';
  }
  const INTERACTIVE = 'button,a,[role="button"],[role="tab"],[role="menuitem"],input,select,textarea,summary,label';
  const TEXT_SEL = 'button,a,[role="button"],[role="tab"],[role="menuitem"],input[type="submit"],input[type="button"],label,summary,th,dt,legend,h1,h2,h3,h4,h5,h6,li,td,span,p,div';
  const textOf = (el) => norm(el.matches('input') ? el.value : el.textContent);
  const cleanLabel = (s) => norm(s).replace(/[*＊]|※?必須|任意/g, '').trim();

  function byText(t) {
    const want = norm(t);
    if (!want) return null;
    const exact = [];
    const partial = [];
    for (const el of document.querySelectorAll(TEXT_SEL)) {
      if (isOursEl(el)) continue;
      const raw = el.matches('input') ? el.value : el.textContent;
      if (!raw || raw.length > 200) continue;
      const s = norm(raw);
      if (s === want) exact.push(el);
      else if (s.includes(want) && s.length <= want.length + 20) partial.push(el);
    }
    const pick = (list) => {
      const vis = list.filter(isVisible);
      if (!vis.length) return null;
      return vis.find((el) => el.matches(INTERACTIVE)) || vis[vis.length - 1];
    };
    return pick(exact) || pick(partial.sort((a, b) => textOf(a).length - textOf(b).length));
  }

  const CONTROL = 'input:not([type="hidden"]),select,textarea';
  // 項目名のラベルが入力欄と結びついていない画面（<div><label>項目名</label><div>入力欄</div></div>）にも対応する
  function controlOfLabel(lb) {
    const c = lb.control || lb.querySelector(CONTROL);
    if (c) return c;
    const next = lb.nextElementSibling;
    return next ? Array.from(next.querySelectorAll(CONTROL + ',button')).find(isVisible) || null : null;
  }
  // mode: 'control' … 入力欄（label:）／'row' … 項目名と入力欄をまとめた行（row:）
  function byLabel(t, mode) {
    const want = cleanLabel(t);
    if (!want) return null;
    // 完全一致を先に探し、なければ部分一致（「受け渡し可能時間」が「特定の日の受け渡し可能時間」に当たらないように）
    for (const exact of [true, false]) {
      const match = (s) => { s = cleanLabel(s); return exact ? s === want : s.includes(want) && s.length <= want.length + 12; };
      for (const lb of document.querySelectorAll('label')) {
        if (isOursEl(lb) || !match(lb.textContent)) continue;
        if (mode === 'row') {
          const row = lb.htmlFor ? lb.closest('tr') || lb.parentElement : lb.parentElement;
          if (row && isVisible(row)) return row;
          continue;
        }
        const c = controlOfLabel(lb);
        if (c && isVisible(c)) return c;
        if (isVisible(lb)) return lb;
      }
      for (const th of document.querySelectorAll('th,dt')) {
        if (isOursEl(th) || !match(th.textContent)) continue;
        const cell = th.tagName === 'TH' ? th.closest('tr') : th.nextElementSibling;
        if (mode === 'row' && cell && isVisible(cell)) return cell;
        const c = cell && cell.querySelector(CONTROL + ',button');
        if (c && isVisible(c)) return c;
        if (isVisible(th)) return th;
      }
      if (mode === 'row') continue;
      for (const el of document.querySelectorAll('[aria-label],input[placeholder],textarea[placeholder]')) {
        if (match(el.getAttribute('aria-label') || el.getAttribute('placeholder')) && isVisible(el)) return el;
      }
    }
    return null;
  }

  // 長い文章の中の言葉で探す（いちばん小さい要素を返す）。例：textin:注文サイトはデモモードです
  function byTextIn(t) {
    const want = norm(t);
    if (!want) return null;
    let best = null;
    let bestLen = Infinity;
    for (const el of document.querySelectorAll('[role="alert"],div,p,section,li,td,span')) {
      const tx = el.textContent;
      if (!tx || tx.length >= bestLen || !norm(tx).includes(want) || !isVisible(el)) continue;
      best = el;
      bestLen = tx.length;
    }
    return best;
  }
  // 入力欄に値が入っているか（filled:）／空か（empty:）。条件に合えばその入力欄を返す
  function byValue(spec, wantFilled) {
    const el = findTarget(spec);
    if (!el) return null;
    const v = 'value' in el ? String(el.value).trim() : '';
    return (v !== '') === wantFilled ? el : null;
  }

  function byContains(spec) {
    const i = spec.lastIndexOf('|');
    if (i < 0) return null;
    const sel = spec.slice(0, i).trim();
    const want = norm(spec.slice(i + 1));
    return Array.from(document.querySelectorAll(sel)).find((el) => isVisible(el) && norm(el.textContent).includes(want)) || null;
  }
  // 「A && B」… すべて見つかるとき true
  function check(spec) {
    return String(spec || '').split('&&').every((x) => !x.trim() || !!findTarget(x.trim()));
  }

  function byTextRe(src) {
    let re;
    try { re = new RegExp(src); } catch (e) { return null; }
    let best = null;
    let bestLen = Infinity;
    for (const el of document.querySelectorAll('div,p,span,li,td,dd,strong,b')) {
      const tx = el.textContent;
      if (!tx || tx.length >= bestLen || !re.test(norm(tx)) || !isVisible(el)) continue;
      best = el;
      bestLen = tx.length;
    }
    return best;
  }

  function findOne(s) {
    if (/^textre:/i.test(s)) return byTextRe(s.slice(7));
    if (/^contains:/i.test(s)) return byContains(s.slice(9));
    if (/^textin:/i.test(s)) return byTextIn(s.slice(7));
    if (/^filled:/i.test(s)) return byValue(s.slice(7), true);
    if (/^empty:/i.test(s)) return byValue(s.slice(6), false);
    if (/^text:/i.test(s)) return byText(s.slice(5));
    if (/^label:/i.test(s)) return byLabel(s.slice(6), 'control');
    if (/^row:/i.test(s)) return byLabel(s.slice(4), 'row');
    return Array.from(document.querySelectorAll(s)).find(isVisible) || null;
  }

  /**
   * 「対象」の書き方
   *   CSSセレクタ / text:ボタンの文言 / label:項目名（入力欄） / row:項目名（項目の行全体）
   *   A >> B … Aの中の B。例：row:特定の日の受け渡し可能時間 >> button
   *   「||」で区切ると、前から順に試す
   */
  function findTarget(spec) {
    for (const raw of String(spec || '').split('||')) {
      const s = raw.trim();
      if (!s) continue;
      let el = null;
      try {
        // A >> B … Aの中にある B（CSSセレクタ）
        const [outer, inner] = s.split('>>').map((x) => x.trim());
        el = findOne(outer);
        if (el && inner) el = Array.from(el.querySelectorAll(inner)).find(isVisible) || null;
      } catch (e) { /* 書き方の誤りは次の候補へ */ }
      if (el) return el;
    }
    return null;
  }

  function waitFor(fn, ms) {
    return new Promise((res) => {
      const t0 = Date.now();
      (function loop() {
        let v = null;
        try { v = fn(); } catch (e) { v = null; }
        if (v || Date.now() - t0 > ms) return res(v || null);
        setTimeout(loop, 200);
      })();
    });
  }

  // ---------------------------------------------------------------- 見た目
  const CSS = `
:host{all:initial}
*,*::before,*::after{box-sizing:border-box}
[hidden]{display:none!important}
.r{--brand:#f05a1a;--ink:#1f1b17;--muted:#6c645c;--line:#e3ddd5;font-family:"Hiragino Sans","Hiragino Kaku Gothic ProN","Noto Sans JP","Yu Gothic UI",Meiryo,system-ui,sans-serif;font-size:14px;line-height:1.6;color:var(--ink);-webkit-font-smoothing:antialiased}
.r button,.r input,.r select,.r textarea{font-family:inherit;font-size:inherit;color:inherit}
.fab{position:fixed;right:max(16px,env(safe-area-inset-right));bottom:max(16px,env(safe-area-inset-bottom));z-index:5;width:52px;height:52px;border-radius:50%;border:0;background:var(--brand);color:#fff;font-size:24px;font-weight:700;box-shadow:0 4px 14px rgba(0,0,0,.22);cursor:pointer;display:flex;align-items:center;justify-content:center}
.fab:focus-visible,.btn:focus-visible,.tourbtn:focus-visible{outline:3px solid var(--ink);outline-offset:2px}
.panel{position:fixed;right:max(12px,env(safe-area-inset-right));bottom:calc(max(16px,env(safe-area-inset-bottom)) + 64px);z-index:6;width:min(360px,calc(100vw - 24px));max-height:min(70vh,560px);overflow:auto;-webkit-overflow-scrolling:touch;background:#fff;border-radius:14px;box-shadow:0 12px 40px rgba(0,0,0,.25);padding:16px;display:flex;flex-direction:column;gap:14px}
.panel h2{margin:0 36px 0 0;font-size:16px;line-height:1.4}
.sec{display:flex;flex-direction:column;gap:8px}
.sec h3{margin:0;font-size:12px;color:var(--muted);font-weight:700;letter-spacing:.04em}
.tourbtn{text-align:left;border:1px solid #f3c3a8;background:#fff1e8;color:#b8400c;border-radius:10px;padding:10px 12px;font-weight:600;cursor:pointer;min-height:44px;line-height:1.4}
.faq{border:1px solid var(--line);border-radius:10px;padding:10px 12px}
.faq b{display:block;font-size:14px;line-height:1.5}
.faq p{margin:4px 0 0;color:#4a433c;font-size:13px;white-space:pre-wrap}
.more{display:inline-block;margin-top:6px;color:#b8400c;font-weight:600;font-size:13px;text-decoration:none}
.foot{border-top:1px solid var(--line);padding-top:10px;font-size:13px}
.empty{color:var(--muted);font-size:13px}
.x{position:absolute;top:8px;right:8px;width:32px;height:32px;border:0;background:transparent;font-size:20px;line-height:1;color:var(--muted);cursor:pointer;border-radius:8px}
.mk{position:fixed;z-index:2;width:24px;height:24px;margin:-12px 0 0 -12px;padding:0;border-radius:50%;background:var(--brand);color:#fff;border:2px solid #fff;box-shadow:0 2px 6px rgba(0,0,0,.25);font-size:13px;font-weight:700;line-height:20px;text-align:center;cursor:pointer}
.mk::before{content:"";position:absolute;inset:-9px}
.spot{position:fixed;z-index:3;border-radius:8px;box-shadow:0 0 0 4px var(--brand),0 0 0 9999px rgba(20,16,12,.45);pointer-events:none;transition:left .15s,top .15s,width .15s,height .15s}
.bub{position:fixed;z-index:4;width:min(320px,calc(100vw - 24px));background:var(--ink);color:#fff;border-radius:12px;padding:14px 16px;box-shadow:0 10px 30px rgba(0,0,0,.3)}
.bub b{display:block;font-size:15px;line-height:1.5;margin-right:28px}
.bub p{margin:6px 0 0;font-size:13.5px;white-space:pre-wrap;color:#eee}
.bub a{color:#ffb08a;font-weight:600}
.bub .x{color:#bbb;top:6px;right:6px}
.nav{display:flex;align-items:center;gap:8px;margin-top:12px}
.cnt{font-size:12px;color:#aaa;margin-right:auto}
.btn{border:0;border-radius:8px;padding:8px 14px;font-weight:600;font-size:13px;line-height:1.2;cursor:pointer;min-height:36px}
.btn.pri{background:var(--brand);color:#fff}
.btn.sub{background:#3a342e;color:#fff}
.btn.lite{background:#f1ece6;color:var(--ink)}
.hint{margin-top:8px;font-size:12px;color:#ffb08a}
.toast{position:fixed;z-index:7;left:50%;bottom:90px;transform:translateX(-50%);background:var(--ink);color:#fff;padding:10px 16px;border-radius:999px;font-size:13px;max-width:calc(100vw - 32px)}
.hl{position:fixed;z-index:8;pointer-events:none;border:2px solid #3a6fd8;background:rgba(58,111,216,.12);border-radius:4px}
.pickbar{position:fixed;z-index:9;top:12px;left:50%;transform:translateX(-50%);background:#3a6fd8;color:#fff;padding:8px 16px;border-radius:999px;font-size:13px;box-shadow:0 4px 14px rgba(0,0,0,.2);white-space:nowrap}
.pick{position:fixed;z-index:9;left:12px;bottom:12px;width:min(440px,calc(100vw - 24px));max-height:calc(100vh - 24px);overflow:auto;background:#fff;border-radius:14px;box-shadow:0 12px 40px rgba(0,0,0,.3);padding:16px;display:flex;flex-direction:column;gap:10px}
.pick h2{margin:0 36px 0 0;font-size:15px}
.pick label.f{display:flex;flex-direction:column;gap:4px;font-size:12px;color:var(--muted);font-weight:600}
.pick input[type=text],.pick input[type=number],.pick select,.pick textarea{font-size:14px;border:1px solid #d6cfc6;border-radius:8px;padding:7px 9px;background:#fff;width:100%}
.pick textarea{min-height:64px;resize:vertical}
.row2{display:grid;grid-template-columns:1fr 1fr;gap:8px}
.cands{display:flex;flex-direction:column;gap:4px;border:1px solid var(--line);border-radius:8px;padding:8px}
.cand{display:flex;gap:8px;align-items:flex-start;font:12px/1.45 ui-monospace,Consolas,monospace;word-break:break-all;cursor:pointer}
.ok{color:#1f8a5b;font-weight:700}.ng{color:#b8400c;font-weight:700}
.msg{font-size:12px;color:#1f8a5b;min-height:1em}
.note{font-size:12px;color:var(--muted)}
.btns{display:flex;flex-wrap:wrap;gap:8px}
.num{position:fixed;z-index:2;min-width:24px;height:24px;margin:-12px 0 0 -12px;padding:0 6px;border-radius:12px;background:#2f6fd0;color:#fff;border:2px solid #fff;box-shadow:0 2px 6px rgba(0,0,0,.25);font-size:12px;font-weight:700;line-height:20px;text-align:center;cursor:pointer}
.num::before{content:"";position:absolute;inset:-8px}
.fhead{display:flex;align-items:center;gap:8px}
.fhead h3{margin-right:auto}
.tg{border:1px solid #bcd0f0;background:#eef4fd;color:#1f56a8;border-radius:999px;padding:4px 10px;font-size:12px;font-weight:700;cursor:pointer;min-height:30px}
.tg[aria-pressed=true]{background:#2f6fd0;border-color:#2f6fd0;color:#fff}
.fl{display:flex;flex-direction:column;gap:2px;margin:0;padding:0;list-style:none}
.fl button{display:flex;gap:10px;align-items:flex-start;width:100%;text-align:left;border:0;background:transparent;border-radius:8px;padding:7px 6px;cursor:pointer;line-height:1.45}
.fl button:hover{background:#f4f1ed}
.fl i{flex:none;min-width:22px;height:22px;border-radius:11px;background:#2f6fd0;color:#fff;font-size:12px;font-style:normal;font-weight:700;line-height:22px;text-align:center}
.fl b{display:block;font-size:13.5px}
.fl small{display:block;color:#5d564f;font-size:12.5px}
.fl .miss i{background:#b9b2aa}
.fl .miss b::after{content:"（今は画面に出ていません）";color:var(--muted);font-weight:400;font-size:11px}
.bub p.shows{margin-top:10px;padding:8px 10px;border-radius:8px;background:rgba(255,255,255,.1);color:#dfe9ff}
.pvbtn{text-align:left;border:1px solid #bcd0f0;background:#eef4fd;color:#1f56a8;border-radius:10px;padding:10px 12px;font-weight:600;cursor:pointer;min-height:44px;line-height:1.4}
.pv{position:fixed;z-index:5;top:0;right:0;bottom:0;width:420px;background:#f4f1ed;border-left:1px solid var(--line);box-shadow:-8px 0 30px rgba(0,0,0,.15);display:flex;flex-direction:column}
.pv.sheet{top:auto;left:0;width:auto;height:min(72vh,760px);border-left:0;border-radius:16px 16px 0 0;box-shadow:0 -8px 30px rgba(0,0,0,.25);overflow:hidden}
.pvh{display:flex;align-items:center;gap:6px;padding:10px 8px 8px 14px;background:#fff;border-bottom:1px solid var(--line)}
.pvh b{font-size:14px;margin-right:auto;line-height:1.3}
.pvh b small{display:block;font-size:11.5px;color:var(--muted);font-weight:400}
.pvh .btn{padding:6px 10px;min-height:32px;font-size:12px}
.pvh .x{position:static;flex:none}
.pvn{padding:6px 14px;font-size:11.5px;line-height:1.5;color:#5d564f;background:#fff8ef;border-bottom:1px solid var(--line)}
.pvb{flex:1;min-height:0;display:flex;justify-content:center;padding:10px}
.pvb iframe{width:390px;max-width:100%;height:100%;border:1px solid #d6cfc6;border-radius:18px;background:#fff;box-shadow:0 4px 16px rgba(0,0,0,.12)}
.r.pvwide .fab{right:436px}
.r.pvwide .panel{right:432px}
.r.pvsheet .fab{display:none}
.launch{position:fixed;z-index:5;right:calc(max(16px,env(safe-area-inset-right)) + 62px);bottom:calc(max(16px,env(safe-area-inset-bottom)) + 6px);height:40px;padding:0 16px 0 12px;border-radius:20px;border:2px solid var(--brand);background:#fff;color:#b8400c;font-weight:700;font-size:13.5px;line-height:1;box-shadow:0 4px 14px rgba(0,0,0,.18);cursor:pointer;display:flex;align-items:center;gap:6px;white-space:nowrap}
.launch:focus-visible{outline:3px solid var(--ink);outline-offset:2px}
.launch span:first-child{font-size:11px}
.r.pvwide .launch{right:498px}
.r.pvsheet .launch{display:none}
.launch.cl{border-color:#1f8a5b;color:#17704a}
.clp h2{margin-right:36px}
.clbar{height:8px;border-radius:4px;background:#eee7df;overflow:hidden}
.clbar i{display:block;height:100%;background:#1f8a5b;border-radius:4px}
.clsum{font-size:12.5px;color:var(--muted);margin-top:-6px}
.cll{display:flex;flex-direction:column;gap:8px;margin:0;padding:0;list-style:none}
.cll li{border:1px solid var(--line);border-radius:10px;padding:10px 12px;display:flex;gap:10px;align-items:flex-start}
.cll li.done{background:#f2faf6;border-color:#cfe9dc}
.cll .st{flex:none;width:22px;height:22px;border-radius:11px;border:2px solid #cfc7bd;display:flex;align-items:center;justify-content:center;font-size:13px;font-weight:700;color:#fff;margin-top:1px}
.cll li.done .st{background:#1f8a5b;border-color:#1f8a5b}
.cll li.next{border-color:#f3c3a8;background:#fff8f2}
.cll b{display:block;font-size:14px;line-height:1.4}
.cll small{display:block;color:#5d564f;font-size:12.5px;line-height:1.5;margin-top:2px}
.cll .min{display:inline-block;margin-left:6px;font-size:11px;font-weight:600;color:#8a8178;background:#f1ece6;border-radius:999px;padding:1px 7px;vertical-align:1px}
.cll .acts{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px}
.cll .acts .btn{padding:6px 10px;min-height:30px;font-size:12px}
.cll label.self{display:flex;align-items:center;gap:6px;font-size:12px;color:#5d564f;margin-top:6px;cursor:pointer}
.clfin{border-radius:10px;padding:12px;background:#fff1e8;border:1px solid #f3c3a8}
.clfin b{display:block;font-size:14.5px;margin-bottom:4px}
.clfin p{margin:0;font-size:13px;white-space:pre-wrap;color:#4a433c}
.clfin .btn{margin-top:10px}
.rcl{display:flex;flex-direction:column;gap:8px}
.rcl button{text-align:left;border:1px solid var(--line);background:#fff;border-radius:10px;padding:10px 12px;cursor:pointer;line-height:1.45}
.rcl button:hover{border-color:#f3c3a8;background:#fff8f2}
.rcl b{display:block;font-size:14px}
.rcl small{display:block;color:#5d564f;font-size:12.5px;margin-top:2px}
.rcp .back{background:none;border:0;color:#b8400c;font-weight:600;font-size:12.5px;cursor:pointer;padding:0;align-self:flex-start}
.rcp dl{margin:0;display:grid;grid-template-columns:auto 1fr;gap:4px 10px;font-size:13px}
.rcp dt{color:var(--muted);font-weight:700;font-size:12px}
.rcp dd{margin:0}
.rcbox{border-radius:10px;padding:10px 12px;background:#f4f8fd;border:1px solid #d6e3f5;font-size:13px}
.rcbox b{display:block;font-size:12px;color:#1f56a8;margin-bottom:4px}
.rcsteps{margin:0;padding-left:1.3em;display:flex;flex-direction:column;gap:8px;font-size:13.5px}
.rcsteps .btn{margin-top:4px;padding:5px 10px;min-height:28px;font-size:12px}
.rccp{border:1px solid var(--line);border-radius:10px;padding:8px 10px}
.rccp b{display:block;font-size:12px;color:var(--muted)}
.rccp pre{margin:4px 0 6px;white-space:pre-wrap;font:inherit;font-size:13px}
.rcpl{margin:0;padding:0;list-style:none;font-size:13px;display:flex;flex-direction:column;gap:4px}
.rcpl b{font-weight:700}
.sg{position:fixed;z-index:5;left:max(12px,env(safe-area-inset-left));bottom:calc(max(16px,env(safe-area-inset-bottom)) + 60px);width:min(340px,calc(100vw - 24px));background:#fff;border-radius:14px;box-shadow:0 10px 32px rgba(0,0,0,.22);padding:14px 16px;border-left:4px solid var(--brand)}
.sg b{display:block;font-size:14.5px;margin-right:24px;line-height:1.45}
.sg p{margin:6px 0 10px;font-size:13px;color:#4a433c;white-space:pre-wrap}
.r.pvsheet .sg{display:none}
.dim{position:fixed;inset:0;z-index:3;background:rgba(20,16,12,.5)}
.bub.intro{width:min(440px,calc(100vw - 24px));padding:20px 22px}
.bub.intro b{font-size:17px}
.bub .lead{font-size:12px;color:#ffb08a;font-weight:700;margin:0 0 4px}
.bub .skip{background:none;border:0;color:#bbb;font-size:12.5px;text-decoration:underline;cursor:pointer;margin-right:auto;padding:8px 0}
`;

  function ensureUI() {
    if (host && host.isConnected) return;
    host = h('div', { id: HOST_ID });
    host.style.cssText = 'all:initial;position:fixed;left:0;top:0;width:0;height:0;z-index:2147483000;';
    const root = host.attachShadow({ mode: 'open' });
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(CSS);
      root.adoptedStyleSheets = [sheet];
    } catch (e) {
      root.append(h('style', {}, CSS));
    }
    const r = h('div', { class: 'r' });
    ui = {
      root,
      layer: h('div'),
      spot: h('div', { class: 'spot', hidden: true }),
      bub: h('div', { class: 'bub', role: 'dialog', hidden: true }),
      fab: h('button', { class: 'fab', type: 'button', 'aria-label': 'この画面のヘルプ', title: 'この画面のヘルプ', hidden: true, onclick: togglePanel }, '?'),
      panel: h('div', { class: 'panel', role: 'dialog', 'aria-label': 'この画面のヘルプ', hidden: true }),
      pv: h('div', { class: 'pv', role: 'dialog', 'aria-label': 'お客様の画面', hidden: true }),
      sg: h('div', { class: 'sg', role: 'status', hidden: true }),
      dim: h('div', { class: 'dim', hidden: true }),
      launch: h('button', { class: 'launch', type: 'button', hidden: true }, h('span', { 'aria-hidden': 'true' }, '▶'), h('span', { class: 'lt' }, 'このページでできること')),
      toast: h('div', { class: 'toast', hidden: true }),
      hl: h('div', { class: 'hl', hidden: true }),
      pickbar: h('div', { class: 'pickbar', hidden: true }, 'ガイドを付けたい場所をクリック（Escで終了）'),
      pick: h('div', { class: 'pick', hidden: true }),
    };
    ui.r = r;
    r.append(ui.layer, ui.pv, ui.sg, ui.dim, ui.spot, ui.bub, ui.launch, ui.fab, ui.panel, ui.toast, ui.hl, ui.pickbar, ui.pick);
    root.append(r);
    // 入力中のキー操作を管理画面のショートカットに渡さない
    root.addEventListener('keydown', (e) => { if (e.key !== 'Escape') e.stopPropagation(); });
    document.documentElement.append(host);
  }

  function closeBtn(fn, label) {
    return h('button', { class: 'x', type: 'button', 'aria-label': label || '閉じる', onclick: fn }, '×');
  }
  function btn(label, kind, fn) {
    return h('button', { class: 'btn ' + kind, type: 'button', onclick: fn }, label);
  }
  let toastTimer = 0;
  function toast(msg) {
    ensureUI();
    ui.toast.textContent = msg;
    ui.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { ui.toast.hidden = true; }, 3500);
  }

  // ---------------------------------------------------------------- 吹き出し
  function openBubble(anchor, o) {
    ensureUI();
    const b = ui.bub;
    b.textContent = '';
    b.className = 'bub' + (o.cls ? ' ' + o.cls : '');
    b.append(closeBtn(() => (o.onClose ? o.onClose() : closeField())));
    if (o.lead) b.append(h('p', { class: 'lead' }, o.lead));
    if (o.title) b.append(h('b', {}, o.title));
    if (o.body) b.append(h('p', {}, o.body));
    if (o.shows) b.append(h('p', { class: 'shows' }, 'お客様の画面では：' + o.shows));
    if (o.link) b.append(h('p', {}, linkEl(o.link, { external: 'くわしい説明を開く ↗' }, '', o.onLink)));
    if (o.hint) b.append(h('div', { class: 'hint' }, o.hint));
    if (o.nav) b.append(o.nav);
    b.hidden = false;
    bubble = { anchor, mode: o.mode, placement: o.placement || '', tipId: o.tipId || '' };
    placeBubble();
  }
  function closeBubble() {
    if (!ui) return;
    ui.bub.hidden = true;
    bubble = null;
  }
  function placeBubble() {
    if (!bubble || !ui) return;
    const b = ui.bub;
    const vw = innerWidth;
    const vh = innerHeight;
    const bw = b.offsetWidth;
    const bh = b.offsetHeight;
    const a = bubble.anchor;
    const r = a && a.isConnected ? a.getBoundingClientRect() : null;
    let top;
    let left;
    if (!r || (r.width === 0 && r.height === 0)) {
      top = (vh - bh) / 2;
      left = (vw - bw) / 2;
    } else {
      const below = r.bottom + 12;
      const above = r.top - bh - 12;
      if (bubble.placement === 'top' && above >= 8) top = above;
      else if (below + bh <= vh - 8) top = below;
      else if (above >= 8) top = above;
      else top = r.top + 12;
      left = r.left + r.width / 2 - bw / 2;
    }
    b.style.left = clamp(left, 12, Math.max(12, vw - bw - 12)) + 'px';
    b.style.top = clamp(top, 8, Math.max(8, vh - bh - 8)) + 'px';
  }

  // ---------------------------------------------------------------- パネル（？ボタン）
  function togglePanel() {
    if (!ui.panel.hidden) return closePanel();
    renderPanel();
    ui.panel.hidden = false;
    log('panel_open', '', deviceKind());
  }
  function closePanel() { if (ui) ui.panel.hidden = true; }
  function renderPanel() {
    const page = pageItems();
    const p = ui.panel;
    p.textContent = '';
    p.classList.remove('clp', 'rcp');
    p.append(closeBtn(closePanel), h('h2', {}, 'この画面のヘルプ'));
    if (defs.recipes && pageMatches(defs.recipes.pages)) {
      p.append(h('div', { class: 'sec' }, h('h3', {}, '集客・販促のやり方（目的から選ぶ）'),
        defs.recipes.items.map((r) => h('button', { class: 'tourbtn', type: 'button', onclick: () => openRecipe(r.id) }, '▶ ' + r.title))));
    }
    if (page.fields.length) {
      p.append(h('div', { class: 'sec' }, h('button', { class: 'tourbtn', type: 'button', onclick: () => startPageGuide(false) }, '▶ このページでできること（ガイドを流す）')));
      const on = fieldsOn();
      p.append(h('div', { class: 'sec' },
        h('div', { class: 'fhead' }, h('h3', {}, 'この画面の設定項目'),
          h('button', { class: 'tg', type: 'button', 'aria-pressed': String(on), onclick: () => { setFieldsOn(!on); renderPanel(); } }, on ? '番号を消す' : '画面に番号を出す')),
        h('ol', { class: 'fl' }, page.fields.map((it, i) => {
          const el = findTarget(it.target);
          return h('li', {}, h('button', { type: 'button', class: el ? '' : 'miss', onclick: () => showField(it, i + 1) },
            h('i', {}, String(i + 1)),
            h('span', {}, h('b', {}, it.title), it.body ? h('small', {}, it.body) : null)));
        }))));
    }
    if (page.preview) {
      p.append(h('div', { class: 'sec' }, h('h3', {}, 'お客様からの見え方'),
        h('button', { class: 'pvbtn', type: 'button', onclick: () => { closePanel(); openPreview(true); } }, '▶ お客様の画面を横に開く' + (page.preview.title ? '（' + page.preview.title + '）' : ''))));
    }
    if (page.tours.length) {
      p.append(h('div', { class: 'sec' }, h('h3', {}, '画面で操作を案内'),
        page.tours.map((name) => h('button', { class: 'tourbtn', type: 'button', onclick: () => startTour(name) }, '▶ ' + name))));
    }
    if (page.helps.length) {
      p.append(h('div', { class: 'sec' }, h('h3', {}, 'よくある質問'),
        page.helps.map((it) => h('div', { class: 'faq' },
          h('b', {}, it.title),
          it.body ? h('p', {}, it.body) : null,
          it.link ? linkEl(it.link, {}, 'more', () => log('article_click', it.id)) : null))));
    }
    if (!page.tours.length && !page.helps.length && !page.fields.length && !page.preview) p.append(h('p', { class: 'empty' }, 'この画面のヘルプはまだありません。'));
    p.append(h('div', { class: 'foot' },
      h('a', { class: 'more', href: cfg.helpCenterUrl, target: '_blank', rel: 'noopener', onclick: () => log('helpcenter_click') }, 'ヘルプセンターで探す ↗')));
  }

  function tourSteps(name) {
    return defs.items.filter((x) => x.type === 'tour' && x.tour === name).sort((a, b) => a.step - b.step);
  }
  function pageItems() {
    const on = defs.items.filter((x) => pageMatches(x.page) && (!x.when || check(x.when)));
    const names = [...new Set(defs.items.filter((x) => x.type === 'tour' && x.tour).map((x) => x.tour))];
    return {
      helps: on.filter((x) => x.type === 'help'),
      tips: on.filter((x) => x.type === 'tip'),
      fields: on.filter((x) => x.type === 'field'),
      preview: on.find((x) => x.type === 'preview') || null,
      intro: on.find((x) => x.type === 'page') || null,
      suggests: on.filter((x) => x.type === 'suggest'),
      tours: names.filter((n) => { const s = tourSteps(n); return s.length && pageMatches(s[0].page); }),
    };
  }

  // ---------------------------------------------------------------- 設定項目（番号札と一覧）
  const fieldsOn = () => !!store.get(KEYS.fields, ss);
  function setFieldsOn(v) {
    if (v) store.set(KEYS.fields, 1, ss); else store.del(KEYS.fields, ss);
    log('field_mode', '', v ? 'on' : 'off');
    refresh();
  }
  function showField(it, n) {
    const el = findTarget(it.target);
    if (!el) { toast('この項目は今の画面に出ていません（別のタブや「詳細設定」の中かもしれません）'); return; }
    closePanel();
    const r = el.getBoundingClientRect();
    if (r.top < 60 || r.bottom > innerHeight - 40) el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    openBubble(el, { mode: 'field', tipId: 'f:' + it.id, title: n + '. ' + it.title, body: it.body, shows: it.shows, link: it.link, placement: it.placement });
    ui.spot.hidden = false;
    bubble.spot = el;
    scheduleLayout();
    log('field_open', it.id);
  }
  function makeBadge(it) {
    const mk = h('button', { class: 'num', type: 'button', hidden: true });
    mk.addEventListener('click', (e) => { e.stopPropagation(); if (pg) return; const b = badges.get(it.id); if (b) showField(b.item, b.n); });
    return mk;
  }
  function placeBadge(b) {
    const r = b.el && b.el.isConnected ? b.el.getBoundingClientRect() : null;
    if (!r || (r.width === 0 && r.height === 0) || r.bottom < 0 || r.top > innerHeight) { b.mk.hidden = true; return; }
    b.mk.hidden = false;
    // 項目の左の外側に置く（右側はヒントの ! が使う）
    b.mk.style.left = clamp(r.left - 14, 14, innerWidth - 14) + 'px';
    b.mk.style.top = clamp(r.top + Math.min(r.height, 36) / 2, 14, innerHeight - 14) + 'px';
  }
  function clearBadges() {
    for (const b of badges.values()) b.mk.remove();
    badges.clear();
  }

  // ---------------------------------------------------------------- 画面のガイド（このページでできること）
  // テックタッチ型：その画面を初めて開いたときに1回だけ自動で始まり、以後は「このページでできること」ボタンからいつでも流せる
  function pgKey(page) { return (page.intro && page.intro.id) || String(page.fields[0].page).split('\n')[0]; }
  const seenMap = () => store.get(KEYS.seen, ls) || {};
  function markSeen(key) { const m = seenMap(); m[key] = Date.now(); store.set(KEYS.seen, m, ls); }
  function guideSteps(page) {
    const steps = [{ kind: 'intro' }];
    page.fields.forEach((it, i) => { if (findTarget(it.target)) steps.push({ kind: 'field', it, n: i + 1 }); });
    steps.push({ kind: 'end' });
    return steps;
  }
  function startPageGuide(auto) {
    if (!defs || !ui) return;
    const page = pageItems();
    if (!page.fields.length) return;
    const steps = guideSteps(page);
    if (steps.length < 3) { toast('この画面のガイドの対象が見つかりませんでした'); return; }
    closePanel();
    closeField();
    if (tourState()) endTour(false, 'pageguide');
    pg = { steps, i: 0, key: pgKey(page), auto, intro: page.intro };
    markSeen(pg.key);
    log('pageguide_start', pg.key, auto ? 'auto' : 'manual');
    pgShow();
  }
  function pgShow() {
    if (!pg) return;
    const st = pg.steps[pg.i];
    const total = pg.steps.length - 2; // 項目の数（はじめと終わりを除く）
    ui.layer.hidden = true; // ガイド中は ! や番号札を隠して、光っている場所に目が行くようにする
    ui.spot.hidden = true;
    ui.dim.hidden = true;
    if (st.kind === 'intro') {
      ui.dim.hidden = false;
      const nav = h('div', { class: 'nav' },
        h('button', { class: 'skip', type: 'button', onclick: () => pgEnd(false, 'skip') }, 'スキップ'),
        btn('ガイドを見る（' + total + '項目）', 'pri', () => pgMove(1)));
      openBubble(null, {
        mode: 'pg', cls: 'intro',
        lead: pg.auto ? 'はじめてこの画面を開いた方へ' : '',
        title: (pg.intro && pg.intro.title) || 'この画面でできること',
        body: (pg.intro && pg.intro.body) || 'この画面の設定項目を、順番に紹介します。',
        nav,
        onClose: () => pgEnd(false, 'close'),
      });
    } else if (st.kind === 'field') {
      const el = findTarget(st.it.target);
      if (!el) { pg.steps.splice(pg.i, 1); return pgShow(); }
      const r = el.getBoundingClientRect();
      if (r.top < 60 || r.bottom > innerHeight - 160) el.scrollIntoView({ block: 'center', behavior: 'smooth' });
      const nav = h('div', { class: 'nav' }, h('span', { class: 'cnt' }, pg.i + ' / ' + total),
        btn('戻る', 'sub', () => pgMove(-1)), btn('次へ', 'pri', () => pgMove(1)));
      openBubble(el, { mode: 'pg', title: st.it.title, body: st.it.body, shows: st.it.shows, link: st.it.link, placement: st.it.placement, nav, onClose: () => pgEnd(false, 'close') });
      bubble.spot = el;
      ui.spot.hidden = false;
      log('pageguide_step', st.it.id, pg.i);
    } else {
      const anchor = ui.launch.hidden ? null : ui.launch;
      const nav = h('div', { class: 'nav' }, btn('戻る', 'sub', () => pgMove(-1)), btn('完了', 'pri', () => pgEnd(true)));
      openBubble(anchor, {
        mode: 'pg', placement: 'top',
        title: 'このガイドは、いつでも見直せます',
        body: '画面右下の「このページでできること」を押すと、今のガイドがもう一度流れます。項目ごとの説明は「？」ボタンからも見られます。',
        nav,
        onClose: () => pgEnd(true),
      });
      if (anchor) { bubble.spot = anchor; ui.spot.hidden = false; } else ui.dim.hidden = false;
    }
    scheduleLayout();
  }
  function pgMove(d) {
    if (!pg) return;
    pg.i = clamp(pg.i + d, 0, pg.steps.length - 1);
    pgShow();
  }
  function pgEnd(done, reason) {
    if (!pg) return;
    log(done ? 'pageguide_done' : 'pageguide_close', pg.key, reason || pg.i);
    pg = null;
    if (!ui) return;
    ui.layer.hidden = false;
    ui.dim.hidden = true;
    ui.spot.hidden = true;
    closeBubble();
  }
  function maybeAutoGuide() {
    if (!defs || !defs.enabled || defs.autoGuide === false || cfg.hidden || pg || tour || tourState() || picker) return;
    if (defs.exclude && pageMatches(defs.exclude)) return;
    const page = pageItems();
    if (!page.fields.length || seenMap()[pgKey(page)]) return;
    if (guideSteps(page).length < 3) return;
    startPageGuide(true);
  }

  // ---------------------------------------------------------------- お客様画面の小窓
  // 同じドメインにあるお客様画面をスマホ幅で横に出す。保存済みの内容が見える。注文はできないようにする
  function previewUrl(it) {
    const caps = pageMatch(it.page) || [];
    let u = (it.url || '/').replace(/\{(\d+)\}/g, (m, i) => caps[Number(i) - 1] || '\u0000').replace(/\{brand\}/g, cfg.storeId || '');
    if (u.includes('\u0000') || !/^\/(?!\/)/.test(u) || /^\/manage(\/|$)/.test(u)) u = '/';
    return u;
  }
  const PV_BLOCK = /注文(する|を確定|手続|へ|に進)|購入|支払|決済|確定|送信|ログイン|会員登録|新規登録|退会/;
  function guardFrame(ifr) {
    let w;
    let d;
    try { w = ifr.contentWindow; d = ifr.contentDocument; } catch (e) { return; }
    if (!d || d.__teGuard) return;
    // お客様画面の中から管理画面に入ってしまったら戻す
    if (/^\/manage(\/|$)/.test(w.location.pathname)) { ifr.src = pv ? pv.url : '/'; return; }
    d.__teGuard = true;
    const stop = (e, msg) => { e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation(); toast(msg || '小窓の中では注文や送信はできません（見え方の確認用です）'); };
    d.addEventListener('submit', (e) => stop(e), true);
    d.addEventListener('click', (e) => {
      const el = e.target && e.target.closest && e.target.closest('button,a,[role="button"],input[type="submit"],input[type="button"]');
      if (!el) return;
      const tx = norm(el.value || el.textContent).replace(/\s/g, '');
      if (PV_BLOCK.test(tx)) return stop(e);
      const a = el.closest('a[href]');
      if (!a) return;
      let u;
      try { u = new URL(a.getAttribute('href'), w.location.href); } catch (er) { return; }
      if (u.origin !== location.origin) { stop(e, '外部のページは新しいタブで開きます'); window.open(u.href, '_blank', 'noopener'); return; }
      if (/^\/manage(\/|$)/.test(u.pathname)) stop(e, '小窓の中では管理画面は開けません');
    }, true);
  }
  function pvLayout() {
    if (!ui) return;
    const open = !ui.pv.hidden;
    const wide = innerWidth >= 1000; // iPad の横向き（1024）までは横に並べる
    ui.pv.classList.toggle('sheet', open && !wide);
    ui.r.classList.toggle('pvwide', open && wide);
    ui.r.classList.toggle('pvsheet', open && !wide);
    // 横幅に余裕があるときは、管理画面を左に寄せて入力欄と並べて見られるようにする
    const pad = open && wide;
    if (pad !== !!(pv && pv.pad)) {
      document.documentElement.style.marginRight = pad ? '420px' : '';
      if (pv) pv.pad = pad;
      scheduleLayout();
    }
  }
  function openPreview(user, direct) {
    const it = direct || pageItems().preview;
    if (!it || !defs) return;
    ensureUI();
    const url = direct ? direct.url : previewUrl(it);
    if (pv && pv.url === url && !ui.pv.hidden) return;
    pv = { ...(pv || {}), url, title: it.title, direct: !!direct };
    store.set(KEYS.pv, 1, ss);
    const ifr = h('iframe', { title: 'お客様の画面', src: url });
    ifr.addEventListener('load', () => guardFrame(ifr));
    const p = ui.pv;
    p.textContent = '';
    p.append(
      h('div', { class: 'pvh' },
        h('b', {}, 'お客様の画面', h('small', {}, it.title || 'スマホでの見え方')),
        btn('再読み込み', 'lite', () => { try { ifr.contentWindow.location.reload(); } catch (e) { ifr.src = url; } }),
        h('a', { class: 'btn lite', href: url, target: '_blank', rel: 'noopener', style: 'text-decoration:none', onclick: () => log('preview_tab', it.id) }, '別タブ ↗'),
        closeBtn(closePreview, 'お客様の画面を閉じる')),
      h('div', { class: 'pvn' }, it.body || '保存した内容が表示されます。入力中の内容は、保存してから「再読み込み」で反映されます。小窓の中では注文できません。'),
      h('div', { class: 'pvb' }, ifr));
    p.hidden = false;
    pvLayout();
    if (user) log('preview_open', it.id, url);
  }
  function closePreview() {
    store.del(KEYS.pv, ss);
    if (!ui) return;
    ui.pv.hidden = true;
    ui.pv.textContent = '';
    pvLayout();
    pv = null;
  }

  // ---------------------------------------------------------------- 開店準備チェックリスト
  // デモモード中のブランドに、開店までの残りの段階を見せる。済んだかどうかは、その画面を開いたときに読み取って覚えておく
  const clKey = () => 'teGuide.check:' + location.host;
  const clState = () => store.get(clKey(), ls) || { done: {}, active: false };
  const clSave = (st) => store.set(clKey(), st, ls);
  function clOn() {
    const cl = defs && defs.checklist;
    return !!(cl && cl.steps.length && pageMatches(cl.pages) && clState().active);
  }
  function clRemain() {
    const cl = defs.checklist;
    const st = clState();
    return cl.steps.filter((x) => !st.done[x.id]).length;
  }
  // 画面を開くたびに：デモモードかどうか、どの段階が済んだかを読み取る
  function clUpdate() {
    const cl = defs && defs.checklist;
    if (!cl || !pageMatches(cl.pages)) return;
    const st = clState();
    let changed = false;
    if (cl.when && check(cl.when)) { if (!st.active) { st.active = true; changed = true; } }
    else if (cl.offPages && pageMatches(cl.offPages) && st.active) { st.active = false; changed = true; } // デモモードが解けた
    if (st.active) {
      for (const x of cl.steps) {
        if (x.manual || st.done[x.id] || !x.page || !x.done || !pageMatches(x.page) || !check(x.done)) continue;
        st.done[x.id] = Date.now();
        changed = true;
        log('checklist_done', x.id, 'auto');
        toast('「' + x.title + '」が済みました！ 開店まであと' + cl.steps.filter((y) => !st.done[y.id]).length + 'ステップ');
      }
    }
    if (changed) clSave(st);
  }
  function clGo(x) {
    closePanel();
    log('checklist_go', x.id);
    if (x.tour) {
      const steps = tourSteps(x.tour);
      if (steps.length) tourState({ name: x.tour, i: 0, at: Date.now() });
    }
    if (x.link && x.link !== location.pathname) location.href = x.link;
    else if (x.tour) showStep();
  }
  function clSet(x, on) {
    const st = clState();
    if (on) st.done[x.id] = Date.now(); else delete st.done[x.id];
    clSave(st);
    log('checklist_done', x.id, on ? 'self' : 'undo');
    renderChecklist();
    refresh();
  }
  function renderChecklist() {
    const cl = defs.checklist;
    const st = clState();
    const total = cl.steps.length;
    const done = cl.steps.filter((x) => st.done[x.id]).length;
    const next = cl.steps.find((x) => !st.done[x.id]);
    const p = ui.panel;
    p.textContent = '';
    p.classList.remove('rcp');
    p.classList.add('clp');
    p.append(closeBtn(closePanel), h('h2', {}, cl.title));
    if (cl.lead) p.append(h('p', { class: 'clsum' }, cl.lead));
    p.append(h('div', { class: 'clbar', role: 'progressbar', 'aria-valuenow': done, 'aria-valuemax': total }, h('i', { style: 'width:' + Math.round((done / total) * 100) + '%' })),
      h('p', { class: 'clsum' }, done + ' / ' + total + ' 完了' + (next ? '　開店まであと' + (total - done) + 'ステップ' : '')));
    p.append(h('ol', { class: 'cll' }, cl.steps.map((x, i) => {
      const ok = !!st.done[x.id];
      const acts = h('div', { class: 'acts' });
      if (!ok && (x.link || x.tour)) acts.append(btn(x.link && x.link !== location.pathname ? 'この設定へ' : '案内を始める', x === next ? 'pri' : 'lite', () => clGo(x)));
      if (x.preview) acts.append(btn('お客様の画面で確かめる', 'lite', () => { closePanel(); openPreview(true, { id: x.id, url: x.preview, title: x.title, body: x.check || '' }); }));
      const self = x.manual ? h('label', { class: 'self' }, h('input', { type: 'checkbox', checked: ok, onchange: (e) => clSet(x, e.target.checked) }), '済んだ（自分で確かめた）') : null;
      return h('li', { class: ok ? 'done' : x === next ? 'next' : '' },
        h('span', { class: 'st', 'aria-hidden': 'true' }, ok ? '✓' : ''),
        h('div', {},
          h('b', {}, (i + 1) + '. ' + x.title, x.minutes ? h('span', { class: 'min' }, x.minutes) : null),
          x.benefit ? h('small', {}, x.benefit) : null,
          x.manual && x.check && !ok ? h('small', {}, x.check) : null,
          acts.childNodes.length ? acts : null,
          self));
    })));
    if (!next && cl.finish) p.append(h('div', { class: 'clfin' }, h('b', {}, cl.finish.title), h('p', {}, cl.finish.body),
      defs.recipes ? btn('開店したらまずやること（集客のやり方）', 'pri', openRecipes) : null));
    const page = pageItems();
    const foot = h('div', { class: 'foot btns' }, btn('お店の注文ページを見る', 'lite', () => { closePanel(); openPreview(true, { id: 'cl', url: '/', title: 'あなたのお店の注文ページ', body: 'お客様にはこう見えます。設定を進めるほど、ここが整っていきます。小窓の中では注文できません。' }); }));
    if (page.fields.length) foot.append(btn('このページでできること', 'lite', () => startPageGuide(false)));
    p.append(foot);
  }
  function openChecklist() {
    ensureUI();
    renderChecklist();
    ui.panel.hidden = false;
    log('checklist_open', '', clRemain());
  }

  // ---------------------------------------------------------------- 施策レシピ（集客・販促のやり方）
  // 道具（クーポン・QR）ではなく「目的」から選び、お客様に起きること・置き場所・例文・手順まで見せる
  const fillTpl = (t) => String(t || '').replace(/\{URL\}/g, location.origin + '/');
  function rcList() { return (defs && defs.recipes && defs.recipes.items) || []; }
  function openRecipes() {
    ensureUI();
    closeField();
    const rc = defs.recipes;
    const p = ui.panel;
    p.textContent = '';
    p.classList.add('rcp');
    p.append(closeBtn(closePanel), h('h2', {}, rc.title),
      h('p', { class: 'clsum' }, 'やりたいことから選んでください。お客様に何が起きるか、何をすればいいかを順に案内します。'),
      h('div', { class: 'rcl' }, rc.items.map((r) => h('button', { type: 'button', onclick: () => openRecipe(r.id) },
        h('b', {}, r.title), h('small', {}, (r.minutes ? '目安 ' + r.minutes + '｜' : '') + r.forWhom)))));
    p.hidden = false;
    log('recipe_list');
  }
  function openRecipe(id) {
    const r = rcList().find((x) => x.id === id);
    if (!r) return;
    ensureUI();
    closeField();
    const p = ui.panel;
    p.textContent = '';
    p.classList.add('rcp');
    p.append(closeBtn(closePanel),
      h('button', { class: 'back', type: 'button', onclick: openRecipes }, '← ほかのやり方'),
      h('h2', {}, r.title),
      h('dl', {}, h('dt', {}, '目的'), h('dd', {}, r.purpose), h('dt', {}, 'こんなお店に'), h('dd', {}, r.forWhom), r.minutes ? [h('dt', {}, '目安'), h('dd', {}, r.minutes)] : null));
    if (r.customer) {
      p.append(h('div', { class: 'rcbox' }, h('b', {}, 'お客様に起きること'), r.customer,
        r.preview ? h('div', { class: 'btns', style: 'margin-top:8px' }, btn('お客様の画面で見る', 'lite', () => { closePanel(); openPreview(true, { id: r.id, url: r.preview, title: r.title, body: 'お客様のスマホではこう見えます。小窓の中では注文できません。' }); })) : null));
    }
    if (r.places.length) p.append(h('div', { class: 'sec' }, h('h3', {}, '置き場所・使い方の例'), h('ul', { class: 'rcpl' }, r.places.map((x) => h('li', {}, h('b', {}, x.label), '：' + x.text)))));
    if (r.steps.length) {
      p.append(h('div', { class: 'sec' }, h('h3', {}, 'やること'), h('ol', { class: 'rcsteps' }, r.steps.map((x) => {
        const here = x.target && (!x.page || pageMatches(x.page)) && findTarget(x.target);
        const go = here ? btn('この画面で場所を見る', 'lite', () => rcShow(x)) : x.link ? btn('この画面へ', 'lite', () => rcGo(x)) : null;
        return h('li', {}, x.text, go ? h('div', {}, go) : null);
      }))));
    }
    if (r.fill && pageMatches(r.fill.page)) {
      p.append(h('div', { class: 'clfin' }, h('b', {}, '入力を手伝います'), h('p', {}, r.fill.note || 'おすすめの値を入力欄に入れます。保存はしないので、内容を確かめてから保存してください。'),
        btn(r.fill.label, 'pri', () => rcFill(r))));
    }
    if (r.copies.length) {
      p.append(h('div', { class: 'sec' }, h('h3', {}, 'そのまま使える例文'), r.copies.map((c) => {
        const text = fillTpl(c.text);
        return h('div', { class: 'rccp' }, h('b', {}, c.label), h('pre', {}, text),
          btn('コピー', 'lite', async () => { const ok = await copyText(text); toast(ok ? 'コピーしました。お店の言葉に直して使ってください' : 'コピーできませんでした'); log('recipe_copy', r.id, c.label); }));
      })));
    }
    if (r.note) p.append(h('p', { class: 'note' }, r.note));
    p.hidden = false;
    log('recipe_open', r.id);
  }
  async function rcShow(x) {
    closePanel();
    const el = await waitFor(() => findTarget(x.target), 5000);
    if (!el) { toast('この画面では場所が見つかりませんでした'); return; }
    const r = el.getBoundingClientRect();
    if (r.top < 60 || r.bottom > innerHeight - 160) el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    openBubble(el, { mode: 'field', title: x.title || x.text, body: x.body });
    bubble.spot = el;
    ui.spot.hidden = false;
    scheduleLayout();
  }
  function rcGo(x) {
    if (x.target) store.set(KEYS.go, { target: x.target, title: x.title || x.text, body: x.body, page: x.page, at: Date.now() }, ss);
    closePanel();
    if (x.link && x.link !== location.pathname) location.href = x.link;
    else if (x.target) rcShow(x);
  }
  // 画面を移った先で、案内する場所を光らせる
  function rcResume() {
    const g = store.get(KEYS.go, ss);
    if (!g) return;
    if (Date.now() - g.at > 5 * 60 * 1000) { store.del(KEYS.go, ss); return; }
    if (g.page && !pageMatches(g.page)) return;
    store.del(KEYS.go, ss);
    setTimeout(() => rcShow(g), 600);
  }
  // 入力欄におすすめの値を入れる（保存はしない）
  function setVal(el, v) {
    if (el.type === 'checkbox' || el.type === 'radio') { if (!!v !== el.checked) el.click(); return; }
    const proto = el.tagName === 'SELECT' ? HTMLSelectElement.prototype : el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, String(v));
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }
  async function rcFill(r) {
    let n = 0;
    for (const f of r.fill.fields) {
      const el = await waitFor(() => document.querySelector(f.sel), 1500);
      if (!el) continue;
      setVal(el, f.value);
      n++;
      await new Promise((res) => setTimeout(res, 150)); // 選び直しで出てくる欄を待つ
    }
    closePanel();
    toast(n ? 'おすすめの設定を入れました（まだ保存されていません）。内容を確かめてから保存してください' : '入力欄が見つかりませんでした');
    log('recipe_fill', r.id, n);
  }
  // おすすめカード（ホームなどで、状況に合わせて1枚だけ出す）
  const sgKey = () => 'teGuide.sg:' + location.host;
  function sgUpdate(page) {
    if (!ui) return;
    // 開店前（チェックリストを出している間）は、集客の提案はまだ出さない
    if (pg || tour || !ui.panel.hidden || !ui.pv.hidden || clOn()) { ui.sg.hidden = true; return; }
    const st = store.get(sgKey(), ls) || {};
    const it = page.suggests.find((x) => !(st[x.id] > Date.now()) && (!x.recipe || rcList().some((r) => r.id === x.recipe)));
    if (!it) { ui.sg.hidden = true; return; }
    if (!ui.sg.hidden && ui.sg.dataset.id === it.id) return;
    const later = (days) => { const s2 = store.get(sgKey(), ls) || {}; s2[it.id] = Date.now() + days * 864e5; store.set(sgKey(), s2, ls); ui.sg.hidden = true; log('suggest_close', it.id, days); };
    ui.sg.dataset.id = it.id;
    ui.sg.textContent = '';
    ui.sg.append(closeBtn(() => later(7), 'あとで'), h('b', {}, it.title), it.body ? h('p', {}, it.body) : null,
      h('div', { class: 'btns' },
        it.recipe ? btn('やり方を見る', 'pri', () => { ui.sg.hidden = true; later(30); openRecipe(it.recipe); log('suggest_open', it.id); }) : null,
        btn('あとで', 'lite', () => later(7))));
    ui.sg.hidden = false;
    log('suggest_show', it.id);
  }

  // ---------------------------------------------------------------- ヒント（項目の横の ! マーク）
  function makeMarker(it) {
    const mk = h('button', { class: 'mk', type: 'button', 'aria-label': 'ヒント：' + it.title, hidden: true }, '!'); // 位置が決まるまで隠す
    const open = () => {
      const t = tips.get(it.id);
      if (!t) return;
      if (bubble && bubble.tipId === it.id) return;
      openBubble(t.el, { mode: 'tip', tipId: it.id, title: t.item.title, body: t.item.body, link: t.item.link, placement: t.item.placement, onLink: () => log('tip_link', it.id) });
      log('tip_open', it.id);
    };
    // マウスを乗せて開いた直後のクリックで閉じないよう、クリックは「開く」だけにする（閉じるのは×か外側）
    mk.addEventListener('click', (e) => { e.stopPropagation(); open(); });
    if (matchMedia('(hover: hover)').matches) mk.addEventListener('mouseenter', open);
    return mk;
  }
  function placeMarker(t) {
    const r = t.el && t.el.isConnected ? t.el.getBoundingClientRect() : null;
    if (!r || (r.width === 0 && r.height === 0) || r.bottom < 0 || r.top > innerHeight) { t.mk.hidden = true; return; }
    t.mk.hidden = false;
    // 対象の外側・縦の中央に置き、文字や入力欄に重ならないようにする
    const x = t.item.placement === 'left' ? r.left - 16 : r.right + 16;
    t.mk.style.left = clamp(x, 14, innerWidth - 14) + 'px';
    t.mk.style.top = clamp(r.top + Math.min(r.height, 40) / 2, 14, innerHeight - 14) + 'px';
  }
  function clearTips() {
    for (const t of tips.values()) t.mk.remove();
    tips.clear();
  }

  // ---------------------------------------------------------------- 更新の流れ
  function scheduleLayout() {
    if (layoutPending) return;
    layoutPending = true;
    requestAnimationFrame(layout);
  }
  function layout() {
    layoutPending = false;
    if (!ui) return;
    for (const t of tips.values()) placeMarker(t);
    for (const b of badges.values()) placeBadge(b);
    const spotEl = tour && tour.el ? tour.el : bubble && bubble.spot;
    if (spotEl && !ui.spot.hidden) {
      const r = spotEl.getBoundingClientRect();
      Object.assign(ui.spot.style, { left: r.left - 6 + 'px', top: r.top - 6 + 'px', width: r.width + 12 + 'px', height: r.height + 12 + 'px' });
    }
    placeBubble();
    if (picker && picker.cur) placeHl(picker.cur);
  }
  function scheduleRefresh() {
    if (refreshTimer) return;
    const wait = Math.max(150, 600 - (Date.now() - lastRefresh));
    refreshTimer = setTimeout(() => { refreshTimer = 0; lastRefresh = Date.now(); refresh(); }, wait);
  }
  function refresh() {
    if (!ui) return;
    if (!defs || !defs.enabled || cfg.hidden || (defs.exclude && pageMatches(defs.exclude))) {
      clearTips();
      clearBadges();
      pgEnd(false, 'hidden');
      ui.fab.hidden = true;
      ui.launch.hidden = true;
      ui.sg.hidden = true;
      closePanel();
      if (!ui.pv.hidden) { ui.pv.hidden = true; ui.pv.textContent = ''; pvLayout(); pv = null; }
      return;
    }
    const page = pageItems();
    clUpdate();
    const clActive = clOn();
    ui.fab.hidden = !(page.helps.length || page.tours.length || page.fields.length || page.preview || (defs.recipes && pageMatches(defs.recipes.pages)));
    if (clActive) {
      // 全部済んでもデモモードの間は、開店の申請の案内を開けるように残す
      ui.launch.hidden = false;
      ui.launch.classList.add('cl');
      ui.launch.lastChild.textContent = clRemain() > 0 ? '開店まであと' + clRemain() + 'ステップ' : '開店の申請へ';
      ui.launch.onclick = openChecklist;
    } else if (defs.recipes && defs.recipes.launchPages && pageMatches(defs.recipes.launchPages)) {
      ui.launch.hidden = false;
      ui.launch.classList.remove('cl');
      ui.launch.lastChild.textContent = '目的から選ぶ集客のやり方';
      ui.launch.onclick = openRecipes;
    } else {
      ui.launch.hidden = !page.fields.length;
      ui.launch.classList.remove('cl');
      ui.launch.lastChild.textContent = 'このページでできること';
      ui.launch.onclick = () => startPageGuide(false);
    }
    if (ui.fab.hidden && !clActive) closePanel();
    const seen = new Set();
    for (const it of page.tips) {
      const el = findTarget(it.target);
      if (!el) continue;
      seen.add(it.id);
      let t = tips.get(it.id);
      if (!t) {
        t = { item: it, el, mk: makeMarker(it) };
        tips.set(it.id, t);
        ui.layer.append(t.mk);
      }
      t.item = it;
      t.el = el;
    }
    for (const [id, t] of tips) {
      if (seen.has(id)) continue;
      t.mk.remove();
      tips.delete(id);
      if (bubble && bubble.tipId === id) closeBubble();
    }
    // 設定項目の番号札（「画面に番号を出す」を押したときだけ）
    const bseen = new Set();
    if (fieldsOn()) {
      page.fields.forEach((it, i) => {
        const el = findTarget(it.target);
        if (!el) return;
        bseen.add(it.id);
        let b = badges.get(it.id);
        if (!b) { b = { item: it, el, mk: makeBadge(it) }; badges.set(it.id, b); ui.layer.append(b.mk); }
        b.item = it;
        b.el = el;
        b.n = i + 1;
        b.mk.textContent = String(i + 1);
        b.mk.setAttribute('aria-label', (i + 1) + '. ' + it.title);
      });
    }
    for (const [id, b] of badges) { if (!bseen.has(id)) { b.mk.remove(); badges.delete(id); } }
    if (!page.preview && !ui.pv.hidden && !(pv && pv.direct)) closePreview();
    sgUpdate(page);
    scheduleLayout();
  }
  function onRoute() {
    pgEnd(false, 'route');
    closePanel();
    if (bubble && bubble.mode === 'tip') closeBubble();
    refresh();
    clearTimeout(missTimer);
    missTimer = setTimeout(checkMissing, 3500);
    resumeTour();
    rcResume();
    // 保存して画面が読み直されたら、小窓も開き直す（保存した内容が見える）
    if (store.get(KEYS.pv, ss) && defs && defs.enabled && !cfg.hidden && !(defs.exclude && pageMatches(defs.exclude))) openPreview(false);
    // 画面が落ち着いてから始める（項目が後から描かれる画面もあるため）
    clearTimeout(autoTimer);
    autoTimer = setTimeout(maybeAutoGuide, 1200);
  }
  // 画面の変更でヒントの対象が見つからなくなったら記録する（仕様変更に気づくため）
  function checkMissing() {
    if (!defs || cfg.hidden) return;
    for (const it of defs.items) {
      if ((it.type !== 'tip' && it.type !== 'field') || !pageMatches(it.page) || findTarget(it.target)) continue;
      const key = it.id + '@' + location.pathname;
      if (missing.has(key)) continue;
      missing.add(key);
      log('target_missing', it.id, it.type);
    }
  }

  function onOutside(e) {
    if (!ui || e.composedPath().includes(host)) return;
    closePanel();
    if (bubble && bubble.mode !== 'tour' && bubble.mode !== 'pg') closeField();
  }
  function onKey(e) {
    if (e.key !== 'Escape' || !ui) return;
    if (picker) return stopPick();
    if (pg) return pgEnd(false, 'esc');
    if (tour) return endTour(false, 'esc');
    closePanel();
    closeField();
  }
  function closeField() {
    if (bubble && bubble.mode === 'field' && ui && !tour) ui.spot.hidden = true;
    closeBubble();
  }

  function watch() {
    lastUrl = location.href;
    timers.push(setInterval(() => {
      if (location.href !== lastUrl) { lastUrl = location.href; onRoute(); }
    }, 400));
    observer = new MutationObserver(scheduleRefresh);
    observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'style', 'hidden', 'open'] });
    addEventListener('scroll', scheduleLayout, { capture: true, passive: true });
    addEventListener('resize', () => { pvLayout(); scheduleLayout(); }, { passive: true });
    document.addEventListener('pointerdown', onOutside, true);
    document.addEventListener('keydown', onKey, true);
    // 入力欄の値で出し分けるヒント（when: filled:/empty:）のため、入力のたびに見直す
    document.addEventListener('input', (e) => { if (!isOursEl(e.target)) scheduleRefresh(); }, true);
    addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flush(); });
  }

  // ---------------------------------------------------------------- ツアー（手順の案内）
  function tourState(v) {
    if (v === undefined) return store.get(KEYS.tour, ss);
    if (v === null) return store.del(KEYS.tour, ss);
    return store.set(KEYS.tour, v, ss);
  }
  function startTour(name) {
    pgEnd(false, 'tour');
    closePanel();
    closeField();
    tourState({ name, i: 0, at: Date.now() });
    log('tour_start', name);
    showStep();
  }
  function resumeTour() {
    const st = tourState();
    if (!st) return;
    if (Date.now() - st.at > 30 * 60 * 1000) { tourState(null); return; }
    showStep();
  }
  function hideTourUI() {
    if (tour && tour.cleanup) tour.cleanup();
    tour = null;
    if (!ui) return;
    ui.spot.hidden = true;
    if (bubble && bubble.mode === 'tour') closeBubble();
  }
  function endTour(done, reason) {
    const st = tourState();
    const at = tour ? tour.i + 1 : st ? st.i + 1 : '';
    tourToken++;
    hideTourUI();
    tourState(null);
    if (st) log(done ? 'tour_done' : 'tour_close', st.name, reason || at);
  }
  function moveTour(d) {
    const st = tourState();
    if (!st) return;
    const steps = tourSteps(st.name);
    const ni = st.i + d;
    if (ni >= steps.length) return endTour(true);
    if (ni < 0) return;
    tourState({ ...st, i: ni, at: Date.now() });
    if (!pageMatches(steps[ni].page)) {
      hideTourUI();
      toast('画面を移動すると、続きが表示されます');
      return;
    }
    showStep();
  }
  async function showStep() {
    const my = ++tourToken;
    const st = tourState();
    if (!st || !defs || cfg.hidden) return hideTourUI();
    const steps = tourSteps(st.name);
    const step = steps[st.i];
    if (!step) return endTour(true);
    if (!pageMatches(step.page)) return hideTourUI();
    const el = await waitFor(() => findTarget(step.target), 8000); // ダイアログが開くのを待つこともある
    if (my !== tourToken) return;
    if (!el) {
      log('target_missing', step.id, 'tour');
      if (st.i + 1 < steps.length) { tourState({ ...st, i: st.i + 1, at: Date.now() }); return showStep(); }
      return endTour(false, 'missing');
    }
    hideTourUI();
    ensureUI();
    const r = el.getBoundingClientRect();
    if (r.top < 0 || r.bottom > innerHeight) el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    tour = { name: st.name, i: st.i, el, step };
    ui.spot.hidden = false;
    const isClick = step.action === 'click';
    const last = st.i + 1 === steps.length;
    const nav = h('div', { class: 'nav' }, h('span', { class: 'cnt' }, `${st.i + 1} / ${steps.length}`));
    if (st.i > 0 && pageMatches(steps[st.i - 1].page)) nav.append(btn('戻る', 'sub', () => moveTour(-1)));
    if (!isClick) nav.append(btn(last ? '完了' : '次へ', 'pri', () => moveTour(1)));
    openBubble(el, {
      mode: 'tour',
      title: step.title || st.name,
      body: step.body,
      link: step.link,
      placement: step.placement,
      hint: isClick ? '光っている場所を押すと、次に進みます' : '',
      nav,
      onLink: () => log('tour_link', step.id),
      onClose: () => endTour(false),
    });
    if (isClick) {
      const fn = () => {
        if (my !== tourToken) return;
        const cur = tourState();
        if (!cur) return;
        if (last) return endTour(true);
        tourState({ ...cur, i: cur.i + 1, at: Date.now() });
        hideTourUI();
        setTimeout(showStep, 450); // 同じ画面で続くとき。画面が切り替わる場合は次の画面で再開する
      };
      // 文字だけを指していても、押されるのはボタン全体なので、押せる要素に付ける
      const hit = (el.closest && el.closest('button,a,[role="button"],label,summary')) || el;
      hit.addEventListener('click', fn, { capture: true, once: true });
      tour.cleanup = () => hit.removeEventListener('click', fn, true);
    }
    log('tour_step', step.id, st.i + 1);
    scheduleLayout();
  }

  // ---------------------------------------------------------------- 場所の指定ツール（拡張機能から使う）
  const PICK_EVENTS = [];
  const isOursEvent = (e) => !!host && e.composedPath().includes(host);
  function swallow(e) {
    if (isOursEvent(e)) return;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
  }
  function onPickMove(e) {
    if (isOursEvent(e) || !picker) return;
    picker.cur = e.target;
    placeHl(e.target);
  }
  function onPickClick(e) {
    if (isOursEvent(e) || !picker) return;
    swallow(e);
    stopPickListen();
    const el = primaryOf(picker.cur || e.target);
    picker.cur = el;
    placeHl(el);
    openPickForm(el);
  }
  PICK_EVENTS.push(['mousemove', onPickMove], ['mousedown', swallow], ['mouseup', swallow], ['pointerdown', swallow], ['pointerup', swallow], ['click', onPickClick]);
  function stopPickListen() {
    for (const [t, fn] of PICK_EVENTS) document.removeEventListener(t, fn, true);
    if (ui) ui.pickbar.hidden = true;
  }
  function pick() {
    ensureUI();
    stopPickListen();
    closePanel();
    closeBubble();
    picker = { cur: null };
    ui.pick.hidden = true;
    ui.pickbar.hidden = false;
    ui.hl.hidden = false;
    for (const [t, fn] of PICK_EVENTS) document.addEventListener(t, fn, true);
  }
  function stopPick() {
    stopPickListen();
    picker = null;
    if (!ui) return;
    ui.hl.hidden = true;
    ui.pick.hidden = true;
    if (bubble && bubble.mode === 'preview') closeBubble();
  }
  function placeHl(el) {
    if (!ui || !el || !el.getBoundingClientRect) return;
    const r = el.getBoundingClientRect();
    Object.assign(ui.hl.style, { left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px' });
  }
  function primaryOf(el) {
    return (el.closest && el.closest('button,a,input,select,textarea,[role="button"],[role="tab"],[role="menuitem"],summary')) || el;
  }
  const goodToken = (s) => s && s.length < 50 && !/\d{4,}|^\d|[:[\]]/.test(s) && !/^(ember|react|ng-|mui-|css-|sc-|jsx-|svelte-|v-)/i.test(s);

  function labelFor(el) {
    let s = '';
    if (el.labels && el.labels[0]) s = el.labels[0].textContent;
    else if (el.closest('tr') && el.closest('tr').querySelector('th') && !el.matches('th')) s = el.closest('tr').querySelector('th').textContent;
    else if (el.closest('dd') && el.closest('dd').previousElementSibling && el.closest('dd').previousElementSibling.tagName === 'DT') s = el.closest('dd').previousElementSibling.textContent;
    s = cleanLabel(s);
    return s && s.length <= 30 ? s : '';
  }
  // <div><label>項目名</label><div>…</div></div> の形の中にあれば、その項目名を返す
  function rowLabelOf(el) {
    let cur = el;
    for (let i = 0; i < 6 && cur && cur !== document.body; i++) {
      const first = cur.firstElementChild;
      if (first && first.tagName === 'LABEL' && !first.htmlFor && first !== el) {
        const s = cleanLabel(first.textContent);
        if (s && s.length <= 30) return s;
      }
      cur = cur.parentElement;
    }
    return '';
  }
  function cssPath(el) {
    const parts = [];
    let cur = el;
    while (cur && cur.nodeType === 1 && cur !== document.documentElement && parts.length < 6) {
      if (cur.id && goodToken(cur.id)) { parts.unshift('#' + CSS.escape(cur.id)); break; }
      let part = cur.tagName.toLowerCase();
      const cls = Array.from(cur.classList).filter(goodToken).slice(0, 2);
      if (cls.length) part += cls.map((c) => '.' + CSS.escape(c)).join('');
      const parent = cur.parentElement;
      if (parent) {
        const same = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
        if (same.length > 1) part += `:nth-of-type(${same.indexOf(cur) + 1})`;
      }
      parts.unshift(part);
      try { if (document.querySelectorAll(parts.join(' > ')).length === 1) break; } catch (e) { /* 続ける */ }
      cur = parent;
    }
    return parts.join(' > ');
  }
  function candidates(el) {
    const out = [];
    const add = (s) => { if (s && !out.includes(s)) out.push(s); };
    const tag = el.tagName.toLowerCase();
    if (el.id && goodToken(el.id)) add('#' + CSS.escape(el.id));
    for (const a of ['data-testid', 'data-test', 'data-qa', 'data-cy', 'name', 'aria-label']) {
      const v = el.getAttribute(a);
      if (v && v.length < 60) add(`${tag}[${a}="${v.replace(/"/g, '\\"')}"]`);
    }
    const lab = labelFor(el);
    if (lab) add('label:' + lab);
    const rowLab = rowLabelOf(el);
    if (rowLab) { add('row:' + rowLab); if (!lab) add('label:' + rowLab); }
    if (el.matches('button,a,[role="button"],[role="tab"],[role="menuitem"],input[type="submit"],input[type="button"],summary,label,th,h1,h2,h3,h4,li')) {
      const tx = textOf(el);
      if (tx && tx.length <= 30) add('text:' + tx);
    }
    add(cssPath(el));
    return out.map((sel) => {
      const r = findTarget(sel);
      return { sel, ok: !!r && (r === el || el.contains(r) || r.contains(el)) };
    });
  }
  function suggestPage() {
    return location.pathname.split('/').map((s) => (/^\d+$|^[0-9a-f-]{8,}$/i.test(s) ? '*' : s)).join('/') || '/';
  }
  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); return true; } catch (e) { /* 次の手段へ */ }
    const ta = h('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;left:-9999px;top:0;';
    document.body.append(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    ta.remove();
    return ok;
  }

  function openPickForm(el) {
    const p = ui.pick;
    p.textContent = '';
    const cands = candidates(el);
    let firstOk = 0;
    const checks = cands.map((c) => {
      const cb = h('input', { type: 'checkbox' });
      if (c.ok && firstOk < 2) { cb.checked = true; firstOk++; }
      return { c, cb };
    });
    const type = h('select', {}, h('option', { value: 'tip' }, 'ヒント（項目の横に ! を出す）'), h('option', { value: 'tour' }, 'ツアー（手順を順に案内）'), h('option', { value: 'help' }, 'ヘルプ（？ボタンの中のよくある質問）'), h('option', { value: 'field' }, '項目（この画面の設定項目の説明。番号が付く）'));
    const page = h('input', { type: 'text', value: suggestPage() });
    const title = h('input', { type: 'text', placeholder: '例：売り切れにしても注文画面に出るとき' });
    const body = h('textarea', { placeholder: '短く。2〜3行まで' });
    const link = h('input', { type: 'text', placeholder: 'https://help.take-eats.jp/…（任意）' });
    const shows = h('input', { type: 'text', placeholder: '例：注文画面の商品名の下に表示される' });
    const showsBox = h('label', { class: 'f' }, 'お客様の画面ではどう見えるか', shows);
    const tourName = h('input', { type: 'text', placeholder: '例：特別営業日を設定する' });
    const step = h('input', { type: 'number', min: '1', value: '1' });
    const action = h('select', {}, h('option', { value: '' }, '「次へ」で進む'), h('option', { value: 'クリック' }, 'その場所を押したら進む'));
    const msg = h('div', { class: 'msg' });
    const tourBox = h('div', { class: 'row2' }, h('label', { class: 'f' }, 'ツアー名', tourName), h('label', { class: 'f' }, '順番', step));
    const actBox = h('label', { class: 'f' }, '進み方', action);
    const candBox = h('div', { class: 'f' },
      h('div', { class: 'note' }, '対象の指定（✓ はこの場所を正しく指せるもの。上から順に試し、見つからなければ次を使う）'),
      h('div', { class: 'cands' }, checks.map(({ c, cb }) => h('label', { class: 'cand' }, cb, h('span', { class: c.ok ? 'ok' : 'ng' }, c.ok ? '✓' : '×'), h('span', {}, c.sel)))));
    const sync = () => {
      const t = type.value;
      tourBox.hidden = actBox.hidden = t !== 'tour';
      showsBox.hidden = t !== 'field';
      candBox.hidden = t === 'help';
    };
    type.addEventListener('change', sync);
    sync();
    const targets = () => checks.filter((x) => x.cb.checked).map((x) => x.c.sel);
    const preview = () => openBubble(el, { mode: 'preview', title: title.value || '（見出し）', body: body.value, shows: type.value === 'field' ? shows.value : '', link: safeUrl(link.value) });
    const copy = async () => {
      const t = type.value;
      if (t !== 'help' && !targets().length) { msg.className = 'msg ng'; msg.textContent = '対象の指定を1つ以上選んでください'; return; }
      const item = {
        id: 'NEW-' + Date.now().toString(36).toUpperCase(),
        status: 'テスト',
        type: { tip: 'ヒント', tour: 'ツアー', help: 'ヘルプ', field: '項目' }[t],
        page: page.value.trim(),
      };
      if (t !== 'help') item.target = targets().join(' || ');
      item.title = title.value.trim();
      if (body.value.trim()) item.body = body.value.trim();
      if (t === 'field' && shows.value.trim()) item.shows = shows.value.trim();
      if (link.value.trim()) item.link = link.value.trim();
      if (t === 'tour') {
        item.tour = tourName.value.trim();
        item.step = Number(step.value) || 1;
        if (action.value) item.action = action.value;
      }
      const ok = await copyText('    ' + JSON.stringify(item) + ',');
      msg.className = ok ? 'msg' : 'msg ng';
      msg.textContent = ok ? 'コピーしました。guides.json の "items" の中に1行として貼り付けてください。' : 'コピーできませんでした。';
    };
    p.append(
      closeBtn(stopPick, '終了'),
      h('h2', {}, 'ガイドを作る'),
      h('label', { class: 'f' }, '種類', type),
      h('label', { class: 'f' }, '出す画面（* は何でも可）', page),
      candBox,
      h('label', { class: 'f' }, '見出し', title),
      h('label', { class: 'f' }, '本文', body),
      showsBox,
      h('label', { class: 'f' }, 'リンク', link),
      tourBox,
      actBox,
      h('div', { class: 'btns' }, btn('定義をコピー', 'pri', copy), btn('試しに表示', 'lite', preview), btn('別の場所を選ぶ', 'lite', pick)),
      msg,
      h('div', { class: 'note' }, 'status は「テスト」で作られ、拡張機能を入れた人にだけ表示されます。確かめてから「公開」に変えてください。'),
    );
    p.hidden = false;
  }

  // ---------------------------------------------------------------- 公開する操作
  async function start(opts) {
    if (started) return;
    try { if (window.top !== window) return; } catch (e) { return; } // お客様画面の小窓などの中では動かない
    const de = document.documentElement;
    if (de.hasAttribute(RUN_ATTR)) return; // 拡張機能とタグの両方があるときは、先に動いた方だけ
    de.setAttribute(RUN_ATTR, (opts && opts.mode) || 'tag');
    started = true;
    cfg = { ...DEFAULTS, ...(opts || {}) };
    if (!cfg.storeId) cfg.storeId = brandOf(location.hostname);
    if (!cfg.source && !cfg.defs) return;
    if (cfg.source) cfg.source = new URL(cfg.source, location.href).href;
    try {
      defs = normalize(cfg.defs || (await loadDefs(false))); // defs … 定義を直接渡す（動作確認用）
    } catch (e) {
      dlog('ガイド定義を読めなかったので何も出さない', e);
      return;
    }
    dlog('定義', defs);
    if (!defs.enabled) return;
    ensureUI();
    watch();
    onRoute();
  }
  async function reload() {
    if (!started || !cfg.source) return false; // 直接渡した定義（defs）は読み直さない
    try {
      defs = normalize(await loadDefs(true));
    } catch (e) {
      dlog('読み直しに失敗', e);
      return false;
    }
    ensureUI();
    if (!observer) watch();
    clearTips();
    clearBadges();
    missing.clear();
    onRoute();
    return true;
  }
  function setHidden(v) {
    cfg.hidden = !!v;
    if (v) { hideTourUI(); pgEnd(false, 'hidden'); closeField(); if (ui && !ui.pv.hidden) { ui.pv.hidden = true; pvLayout(); } }
    refresh();
    if (!v) resumeTour();
  }

  window.TEGuide = {
    version: VERSION,
    start: (o) => start(o).catch((e) => dlog('起動に失敗', e)),
    reload,
    pick,
    stopPick,
    setHidden,
    findTarget,
    startPageGuide: () => startPageGuide(false),
    openChecklist: () => { if (defs && defs.checklist) openChecklist(); },
    openRecipes: () => { if (defs && defs.recipes) openRecipes(); },
    resetSuggest: () => store.del(sgKey(), ls),
    resetChecklist: () => store.del(clKey(), ls),
    resetSeen: () => store.del(KEYS.seen, ls),
    get running() { return started && !!defs; },
  };

  // タグで読み込まれた場合は、属性の設定で自動起動する
  const cs = document.currentScript;
  if (cs && cs.dataset && cs.dataset.source) {
    window.TEGuide.start({
      source: cs.dataset.source,
      logUrl: cs.dataset.log || '',
      storeId: cs.dataset.store || '',
      debug: 'debug' in cs.dataset,
      mode: 'tag',
    });
  }
})();
