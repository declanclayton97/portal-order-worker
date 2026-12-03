// Hultafors Group partner portal (partnerportal.hultaforsgroup.co.uk) — Snickers /
// Solid Gear / Hellberg. ASP.NET MVC where the CHECKOUT is a stateful, JS-button-driven
// flow that plain HTTP can't drive cleanly (antiforgery tokens + a paymentId→placeOrder
// handoff), so Playwright drives it: login → import the basket via the CSV import
// endpoints (in-page fetch on the authenticated session) → go to Checkout → set the PO
// number + invoice payment → (gated) proceed → place.
//
// Place-order chain (decoded from a real checkout HAR + the checkout JS 2026-08-13):
//   "Proceed to payment"  → POST Checkout/Summary → SummaryPayment   (summary, NOT a place)
//   #btnCheckout (frmPOS) → POST Checkout/CashOrCheckPaymentAsync    → returns a paymentId
//   checkPayment(id)      → GET  Payment/CheckPayment?paymentId=     → {BasketMsgAutoNo,TransNumber}
//   #btnPlaceOrder_<t>    → GET  Payment/ForceOrder?basketMsgAutoNo=&transactionId= → PLACES
// PO number field = #poNumber (name BasketHead.CustomerPurchaseOrderNo); payment = invoice.
//
// SAFETY: places ONLY via place() (execute:true). stage()/checkoutProbe() never submit.
// Lines: [{ stockCode|sku, qty }] — StockCode IS our BP Snickers SKU (e.g. 62189504100).

export const config = {
  base: process.env.HULTAFORS_BASE || 'https://partnerportal.hultaforsgroup.co.uk',
  envUser: 'HULTAFORS_USER',
  envPass: 'HULTAFORS_PASS',
};

// Some hops keep the same URL and churn through AJAX with no settling navigation, so
// waitForSelector couples to a never-ending load. Poll with page.$ instead.
async function pollFor(page, sel, { tries = 40, gap = 1500 } = {}) {
  for (let i = 0; i < tries; i++) { const el = await page.$(sel).catch(() => null); if (el) return el; await page.waitForTimeout(gap); }
  return null;
}

// Dismiss the cookie/consent modal if one is covering the page (it eats clicks).
// The widget is JS-injected and lives in an IFRAME on the login page, so a plain
// page.evaluate(document.querySelectorAll) can't reach it — use Playwright locators,
// which pierce iframes AND shadow DOM. Prefer the privacy-preserving choice (Decline
// all / Reject); fall back to Accept only if there's no decline. Last resort: hide any
// full-screen fixed overlay so the login button is clickable (grants no consent).
async function dismissConsent(page) {
  const names = [/decline all/i, /reject all/i, /only necessary/i, /^decline$/i, /accept all/i, /allow all/i];
  for (let attempt = 0; attempt < 6; attempt++) {
    for (const frame of page.frames()) {
      for (const re of names) {
        // role=button covers <button>; the locator fallback covers <a>/<input> styled as buttons.
        const locs = [frame.getByRole('button', { name: re }), frame.locator('button, a, input[type=button], input[type=submit]').filter({ hasText: re })];
        for (const loc of locs) {
          const n = await loc.count().catch(() => 0);
          for (let i = 0; i < n; i++) {
            const b = loc.nth(i);
            if (await b.isVisible().catch(() => false)) { await b.click({ timeout: 2500 }).catch(() => {}); await page.waitForTimeout(800); return re.source; }
          }
        }
      }
    }
    await page.waitForTimeout(1000);
  }
  // Fallback: remove any large fixed/absolute high-z overlay covering the page so clicks
  // land on the login form. This hides the banner without accepting cookies.
  await page.evaluate(() => {
    for (const e of document.querySelectorAll('body *')) {
      const s = getComputedStyle(e);
      if ((s.position === 'fixed' || s.position === 'absolute') && Number(s.zIndex) >= 1000) {
        const r = e.getBoundingClientRect();
        if (r.width > window.innerWidth * 0.5 && r.height > window.innerHeight * 0.3) e.style.display = 'none';
      }
    }
  }).catch(() => {});
  return 'overlay-hidden-fallback';
}

export async function login(page, { user, pass }) {
  await page.goto(`${config.base}/User/Login`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(800);
  await dismissConsent(page);           // banner covers the LOGIN button — must clear it first
  const userSel = 'input[name="User.UserName"]';
  const passSel = 'input[name="User.Password"]';
  if (await page.$(passSel).catch(() => null)) {
    await page.fill(userSel, user).catch(() => {});
    await page.fill(passSel, pass).catch(() => {});
    await dismissConsent(page);          // re-clear in case it re-appeared after fill
    // Prefer the form's submit button; fall back to Enter in the password field.
    const btn = await page.$('#loginform button[type=submit], #loginform input[type=submit], button:has-text("Log in"), input[type=submit][value*="Log" i]').catch(() => null);
    await Promise.all([
      page.waitForLoadState('domcontentloaded').catch(() => {}),
      btn ? btn.click().catch(() => {}) : page.press(passSel, 'Enter').catch(() => {}),
    ]);
    // Wait out the post-login redirect BEFORE reading the page, else page.$ throws
    // "Execution context was destroyed" mid-navigation.
    await page.waitForLoadState('domcontentloaded').catch(() => {});
    await page.waitForTimeout(2500);
  }
  // Logged in = the login form is gone (redirected to the portal home/dashboard).
  if (await page.$('#loginform').catch(() => null)) {
    const diag = await page.evaluate(() => ({
      url: location.href,
      err: /invalid|incorrect|not recognised|failed|try again|locked/i.test(document.body.innerText),
      inputs: [...document.querySelectorAll('input')].filter((e) => !/^__/i.test(e.name || '')).map((e) => `${e.type}:${e.name || e.id}`).slice(0, 10),
    })).catch(() => ({}));
    throw new Error(`Hultafors login failed (user=${(user || '').slice(0, 3)}***) — ${JSON.stringify(diag)}`);
  }
}

// Import the order lines into the basket via the portal's CSV import endpoints, run
// INSIDE the authenticated page (cookies + same-origin auto). REPLACES the basket.
// Mirrors the proven HTTP sequence: EmptyBasket → BasketProductImport (multipart) →
// ValidateBasketProductImport → ProcessBasketProductImport (loop while HasMoreProcessing).
async function importBasket(page, lines, { clearFirst = true } = {}) {
  const csv = 'StockCode,Qty\n' + lines.map((l) => `${l.stockCode || l.sku},${l.qty}`).join('\n') + '\n';
  return page.evaluate(async ({ base, csv, clearFirst }) => {
    const flags = (t) => ({
      HasMoreProcessing: (String(t).match(/HasMoreProcessing"\s+value="(\w+)"/i) || [])[1] || 'False',
      HasInvalidLines: (String(t).match(/HasInvalidLines"\s+value="(\w+)"/i) || [])[1] || 'False',
      IsDone: (String(t).match(/IsDone"\s+value="(\w+)"/i) || [])[1] || 'False',
    });
    const steps = [];
    if (clearFirst) { try { await fetch(base + '/en/Checkout/EmptyBasket', { credentials: 'include' }).then((r) => r.text()); } catch (e) {} }
    const force = 'false';
    const fd = new FormData();
    fd.append('file', new Blob([csv], { type: 'text/csv' }), 'order.csv');
    fd.append('forceUpload', force);
    let r = await fetch(base + '/en/cart/BasketProductImport', { method: 'POST', credentials: 'include', headers: { 'X-Requested-With': 'XMLHttpRequest' }, body: fd });
    let t = await r.text();
    let f = flags(t); steps.push({ name: 'upload', status: r.status, flags: f });
    const postForm = async (path, fl) => {
      const rr = await fetch(base + path, { method: 'POST', credentials: 'include', headers: { 'X-Requested-With': 'XMLHttpRequest', 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ forceUpload: force, ...fl }).toString() });
      const tt = await rr.text(); return { status: rr.status, flags: flags(tt) };
    };
    let v = await postForm('/en/cart/ValidateBasketProductImport', f); steps.push({ name: 'validate', ...v }); f = v.flags;
    let guard = 0;
    do { const p = await postForm('/en/cart/ProcessBasketProductImport', f); steps.push({ name: 'process' + guard, ...p }); f = p.flags; guard++; }
    while (guard < 6 && /true/i.test(f.HasMoreProcessing) && !/true/i.test(f.IsDone));
    return { steps, finalFlags: f };
  }, { base: config.base, csv, clearFirst });
}

// Best-effort basket read from the Checkout DOM: line count + total quantity.
async function basketInfo(page) {
  return page.evaluate(() => {
    const num = (s) => { const m = String(s || '').match(/(\d[\d,]*)/); return m ? Number(m[1].replace(/,/g, '')) : null; };
    // qty inputs on the basket/checkout grid
    const qtyBoxes = [...document.querySelectorAll('input[name*="Quantity" i], input[id*="qty" i], input.qty')].filter((e) => e.offsetParent !== null);
    const qtySum = qtyBoxes.reduce((a, e) => a + (Number(e.value) || 0), 0);
    const rows = document.querySelectorAll('.basket-row, tr[class*="line" i], .cart-line, [class*="basketRow" i]').length;
    const totalTxt = (document.querySelector('[class*="totalQuantity" i], [id*="totalQuantity" i], .cart-count, #cart-count') || {}).textContent;
    // Per-line prices + the cart's total COST, for the backend's price check (BP cost vs what
    // Hultafors will actually invoice). Parsed defensively: anything unrecognised comes back
    // null/[] and NEVER feeds `ready` — the unit-count gate stays the only placement guard.
    const money = (s) => { const m = String(s || '').match(/(\d[\d,]*\.\d{2})/); return m ? Number(m[1].replace(/,/g, '')) : null; };
    const bodyTxt = (document.body && document.body.innerText || '').replace(/ /g, ' ');
    const tm = bodyTxt.match(/Total cost:\s*([\d,]+\.\d{2})/i) || bodyTxt.match(/TOTAL:\s*([\d,]+\.\d{2})/i);
    const totalCost = tm ? Number(tm[1].replace(/,/g, '')) : null;
    // Grid row = any <tr> carrying a qty input. Column order is code · description · del.date ·
    // unit price · list price less discount · qty · line sum, so the first money value on the row
    // is the unit price we pay and the last is the line total (the date has no decimals, so it
    // can't be mistaken for money).
    const lines = [...document.querySelectorAll('tr')].map((tr) => {
      const q = tr.querySelector('input[name*="Quantity" i], input[id*="qty" i], input.qty');
      if (!q || tr.offsetParent === null) return null;
      const txt = (tr.innerText || '').replace(/ /g, ' ');
      const code = (txt.match(/\b[A-Z0-9][A-Z0-9-]{4,}\b/) || [])[0] || null;
      const ms = [...txt.matchAll(/(\d[\d,]*\.\d{2})/g)].map((m) => Number(m[1].replace(/,/g, '')));
      return { code, qty: Number(q.value) || 0, unit: ms.length ? ms[0] : null, sum: ms.length ? ms[ms.length - 1] : null };
    }).filter(Boolean);
    return { qtyBoxes: qtyBoxes.length, qtySum, rows, totalText: num(totalTxt), totalCost, lines };
  }).catch(() => ({}));
}

// Set the PO-number field (required at checkout) if present.
async function setPO(page, ref) {
  if (!ref) return { poSet: false, reason: 'no ref' };
  const sel = '#poNumber, input[name="BasketHead.CustomerPurchaseOrderNo"]';
  const el = await page.$(sel).catch(() => null);
  if (!el) return { poSet: false, reason: 'poNumber field not on page' };
  await el.fill(String(ref).slice(0, 50)).catch(async () => {
    await page.evaluate((v) => { const e = document.querySelector('#poNumber, input[name="BasketHead.CustomerPurchaseOrderNo"]'); if (e) { e.value = v; e.dispatchEvent(new Event('change', { bubbles: true })); e.dispatchEvent(new Event('blur', { bubbles: true })); } }, String(ref).slice(0, 50));
  });
  const val = await page.inputValue(sel).catch(() => '');
  return { poSet: !!val, value: val };
}

// Select the invoice/account payment option if the radio is present.
async function selectInvoicePayment(page) {
  const r = await page.$('.paymentOption[data-code="invoice"], input[name="paymentOption"][data-code="invoice"]').catch(() => null);
  if (!r) return { paymentSelected: false, reason: 'invoice option not found' };
  await r.check().catch(() => r.click().catch(() => {}));
  await page.waitForTimeout(500);
  return { paymentSelected: true };
}

// ADD ONE LINE FROM THE PRODUCT PAGE. The CSV import silently refuses some live, in-stock codes:
// 62109504154 (6210 Navy/Black 154) on 2 Dec 2026 showed "In stock 17" on the product page while
// three imports dropped it. The product page lists every article as its own row (stock code, EAN,
// size, stock, qty box, cart button), so a refused line can be added the way a person would: search
// the code, find the row whose text carries it, set the qty, press that row's cart button. Returns
// what it did; the unit-count gate in stage() still decides whether the order is ready.
// Read the matrix grid: every Products[i] group with its field values, so a code can be matched
// to a quantity cell. Used by addViaMatrix and (read-only) by diagnose.
async function readMatrix(page) {
  const tog = await page.evaluate(() => {
    const hits = [...document.querySelectorAll('a,button,span,div')]
      .filter((e) => e.offsetParent !== null && /switch to matrix view/i.test(e.innerText || ''))
      .sort((a, b) => (a.innerText || '').trim().length - (b.innerText || '').trim().length);
    const el = hits[0];
    if (!el) return null;
    if (!el.id) el.id = 'clx-mx-' + Math.floor(performance.now());
    return el.id;
  }).catch(() => null);
  if (tog) { await page.click('#' + tog).catch(() => {}); await page.waitForTimeout(2500); }
  return page.evaluate(() => {
    const groups = {};
    for (const e of document.querySelectorAll('input, select')) {
      const m = /^Products\[(\d+)\]\.(.+)$/.exec(e.name || '');
      if (!m) continue;
      const g = (groups[m[1]] = groups[m[1]] || { i: Number(m[1]), fields: {} });
      g.fields[m[2]] = e.value;
      if (/^quantity$/i.test(m[2])) { if (!e.id) e.id = 'clx-mq-' + m[1]; g.qtyId = e.id; g.visible = e.offsetParent !== null; g.max = e.max || null;
        // Attributes on the cell or its td can carry the article too.
        const td = e.closest('td'); g.attrs = [...e.attributes, ...(td ? [...td.attributes] : [])].map((a) => `${a.name}=${a.value}`).join(' ').slice(0, 300); }
    }
    return { toggled: true, groups: Object.values(groups) };
  }).catch((e) => ({ error: String(e.message || e), groups: [] }));
}

async function addViaMatrix(page, code, qty) {
  const out = { added: false };
  const mx = await readMatrix(page);
  out.groups = mx.groups.length;
  out.sample = mx.groups.slice(0, 3).map((g) => ({ fields: g.fields, attrs: g.attrs }));
  const hit = mx.groups.find((g) => Object.values(g.fields).some((v) => String(v || '').replace(/\s/g, '') === code)
    || String(g.attrs || '').includes(code));
  if (!hit) { out.reason = `no matrix cell carries ${code} (${mx.groups.length} cells read)`; return out; }
  if (!hit.qtyId) { out.reason = 'matrix cell has no quantity box'; return out; }
  out.cell = { i: hit.i, fields: hit.fields, max: hit.max, attrs: hit.attrs };
  if (/disabled|noQtyAvailable|not available to order/i.test(String(hit.attrs || ''))) { out.reason = 'matrix cell is locked: ' + String(hit.attrs).match(/placeholder=[^=]*?(?= \w+=)/)?.[0]; out.locked = true; return out; }
  const before = await page.evaluate(() => { const m = (document.body.innerText || '').match(/Cart contains:\s*(\d+)/i); return m ? Number(m[1]) : null; }).catch(() => null);
  await page.fill('#' + hit.qtyId, String(qty)).catch(() => {});
  await page.evaluate((qid) => { const q = document.getElementById(qid); if (q) { for (const t of ['input', 'keyup', 'change', 'blur']) q.dispatchEvent(new Event(t, { bubbles: true })); } }, hit.qtyId).catch(() => {});
  const btn = await page.evaluate((qid) => {
    const q = document.getElementById(qid);
    const form = q && q.closest('form');
    const desc = (x) => `${x.tagName}|${(x.innerText || x.value || '').trim().slice(0, 30)}|${x.className}|${x.getAttribute('type') || ''}|${x.getAttribute('data-toggle') || ''}`;
    const pool = [...document.querySelectorAll('button, input[type="submit"], input[type="button"], a')]
      .filter((x) => !x.getAttribute('data-toggle'));                 // tab headers are not submit buttons
    // 1) the matrix's own add control: same class stem as the qty boxes, without "-qty"
    let b = pool.find((x) => /matrix-add-to-basket(?!-qty)/i.test(x.className || ''));
    // 2) a submit inside the matrix's form
    if (!b && form) b = [...form.querySelectorAll('button, input[type="submit"]')].find((x) => !x.getAttribute('data-toggle'));
    // 3) any visible add-to-basket control that is not a tab
    if (!b) b = pool.filter((x) => x.offsetParent !== null).find((x) => /add to (basket|cart)|add$/i.test(`${x.innerText || ''} ${x.value || ''}`.trim()));
    const formBtns = form ? [...form.querySelectorAll('button, input[type="submit"], input[type="button"], a')].map(desc).slice(0, 12) : [];
    if (!b) return { id: null, formBtns, hasForm: !!form, formAction: form && form.getAttribute('action') };
    if (!b.id) b.id = 'clx-mxb-' + Math.floor(performance.now());
    return { id: b.id, html: b.outerHTML.slice(0, 250), formBtns, hasForm: !!form, formAction: form && form.getAttribute('action') };
  }, hit.qtyId).catch((e) => ({ id: null, error: String(e.message || e) }));
  out.button = btn;
  if (!btn || !btn.id) { out.reason = 'no Add to basket button for the matrix'; return out; }
  await page.click('#' + btn.id, { timeout: 5000 }).catch(async () => {
    out.clickFallback = true;
    await page.evaluate((id) => { const e = document.getElementById(id); if (e) e.click(); }, btn.id).catch(() => {});
  });
  await page.waitForTimeout(3500);
  const after = await page.evaluate(() => { const m = (document.body.innerText || '').match(/Cart contains:\s*(\d+)/i); return m ? Number(m[1]) : null; }).catch(() => null);
  out.cartBefore = before; out.cartAfter = after;
  out.added = before != null && after != null && after > before;
  if (!out.added) out.reason = `cart count ${before} -> ${after}`;
  return out;
}

async function addFromProductPage(page, code, qty) {
  const out = { code, qty, added: false };
  try {
    await page.goto(`${config.base}/en`, { waitUntil: 'domcontentloaded' }).catch(() => {});
    await dismissConsent(page);
    await page.waitForTimeout(800);
    const toggle = await page.evaluate(() => {
      const el = [...document.querySelectorAll('a, button')].find((e) => e.offsetParent !== null && /search/i.test((e.innerText || '') + ' ' + (e.getAttribute('aria-label') || '')));
      if (!el) return null; if (!el.id) el.id = 'clx-tg-' + Math.floor(performance.now()); return el.id;
    }).catch(() => null);
    if (toggle) { await page.click('#' + toggle).catch(() => {}); await page.waitForTimeout(1000); }
    const box = await page.evaluate(() => {
      const e = [...document.querySelectorAll('input')].find((x) => x.offsetParent !== null && x.type !== 'hidden' && (x.type === 'search' || /search/i.test(`${x.name} ${x.id} ${x.placeholder}`)));
      if (!e) return null; if (!e.id) e.id = 'clx-sb-' + Math.floor(performance.now()); return e.id;
    }).catch(() => null);
    if (!box) { out.reason = 'no search box'; return out; }
    await page.fill('#' + box, String(code)).catch(() => {});
    await page.press('#' + box, 'Enter').catch(() => {});
    await page.waitForLoadState('domcontentloaded').catch(() => {});
    await page.waitForTimeout(3000);
    out.url = page.url();
    const before = await page.evaluate(() => { const m = (document.body.innerText || '').match(/Cart contains:\s*(\d+)/i); return m ? Number(m[1]) : null; }).catch(() => null);
    // The row: the smallest element whose text carries the code AND that holds a qty input.
    const target = await page.evaluate((code) => {
      const rows = [...document.querySelectorAll('tr, li, .row, div')].filter((el) => el.offsetParent !== null
        && (el.innerText || '').replace(/\s/g, '').includes(code) && el.querySelector('input[name*="Quantity" i], input[type="number"], input.qty'));
      if (!rows.length) return null;
      rows.sort((a, b) => (a.innerText || '').length - (b.innerText || '').length);
      const row = rows[0];
      const inp = row.querySelector('input[name*="Quantity" i], input[type="number"], input.qty');
      const btns = [...row.querySelectorAll('button, a, input[type="submit"]')].filter((b) => b.offsetParent !== null && b !== inp);
      const btn = btns.find((b) => /cart|basket|add|buy|köp/i.test(`${b.className} ${b.id} ${b.getAttribute('title') || ''} ${b.getAttribute('aria-label') || ''} ${b.innerText || ''} ${b.innerHTML.slice(0, 200)}`)) || btns[btns.length - 1];
      if (!inp || !btn) return { rowText: (row.innerText || '').replace(/\s+/g, ' ').slice(0, 200), noControl: true };
      if (!inp.id) inp.id = 'clx-q-' + Math.floor(performance.now());
      if (!btn.id) btn.id = 'clx-b-' + Math.floor(performance.now());
      return { inp: inp.id, btn: btn.id, rowText: (row.innerText || '').replace(/\s+/g, ' ').slice(0, 200), btnHtml: btn.outerHTML.slice(0, 200) };
    }, String(code)).catch((e) => ({ error: String(e.message || e) }));
    out.target = target;
    if (!target || !target.inp) {
      // MATRIX VIEW (3 Dec 2026). The style page (e.g. /…--6210) has no per-article rows: colour and
      // size are dropdowns. "Switch to matrix view" renders a colour x size grid of Products[i].Quantity
      // boxes; each cell's hidden Products[i].* fields carry the article. Find the cell whose fields
      // hold the code, fill it, press the grid's Add to basket.
      const mx = await addViaMatrix(page, String(code), qty);
      out.matrix = mx;
      if (mx.added) { out.added = true; out.via = 'matrix'; }
      else out.reason = (target && target.noControl ? 'row found but no qty/cart control' : 'no row carrying the code') + `; matrix: ${mx.reason || 'not added'}`;
      return out;
    }
    await page.fill('#' + target.inp, String(qty)).catch(() => {});
    await page.click('#' + target.btn).catch(() => {});
    await page.waitForTimeout(3500);
    const after = await page.evaluate(() => { const m = (document.body.innerText || '').match(/Cart contains:\s*(\d+)/i); return m ? Number(m[1]) : null; }).catch(() => null);
    out.cartBefore = before; out.cartAfter = after;
    out.added = after != null && before != null ? after > before : null;
  } catch (e) { out.reason = String(e.message || e); }
  return out;
}

// stage: import the basket and get to a ready-to-place Checkout page (imports + PO + payment
// selected). NEVER places. Returns readiness + diagnostics.
export async function stage(page, { lines, keepBasket, purchaseOrder, ref } = {}) {
  const po = purchaseOrder || ref || null;
  const expectedUnits = lines.reduce((a, l) => a + (Number(l.qty) || 0), 0);
  const imp = await importBasket(page, lines, { clearFirst: !keepBasket });
  const f = imp.finalFlags || {};
  const importOk = /true/i.test(f.IsDone) || !/true/i.test(f.HasMoreProcessing);
  const hasInvalid = /true/i.test(f.HasInvalidLines);

  // Go to the checkout page so the PO/payment controls render. The cart page can
  // client-side re-render right after load, which destroys the execution context mid-read
  // ("Execution context was destroyed") — so settle, then read with a retry.
  await page.goto(`${config.base}/en/Checkout`, { waitUntil: 'domcontentloaded' }).catch(() => {});
  await dismissConsent(page);
  await page.waitForLoadState('domcontentloaded').catch(() => {});
  await page.waitForTimeout(2500);
  let cart = {}, pay = {}, poRes = {};
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      cart = await basketInfo(page);
      pay = await selectInvoicePayment(page);
      poRes = await setPO(page, po);
      break;
    } catch (e) { poRes = { poSet: false, reason: 'read retry: ' + e.message }; await page.waitForTimeout(2500); }
  }

  // ZERO IS A READING, NOT A MISSING READING. This was `cart.qtySum || cart.totalText || null`,
  // and qtySum of 0 is falsy — so an EMPTY basket collapsed to null, the gate read that as "could
  // not count the cart", and `ready` came back TRUE with nothing in it. Caught 2026-08-25 asking
  // for 2 units, getting 0, and being told it was ready to place. This is the only placement guard
  // there is, so it must not fail open on the one value that means "nothing went in".
  // Refused by the import but wanted: add from the product page, then read the basket again.
  let pageAdds = [];
  {
    const missing0 = diffRequestedAgainstCart(lines, cart.lines, typeof cart.qtySum === 'number');
    if (missing0.length && missing0.length <= 5) {
      for (const m of missing0) pageAdds.push(await addFromProductPage(page, m.stockCode, m.wanted - (m.inCart || 0)));
      await page.goto(`${config.base}/en/Checkout`, { waitUntil: 'domcontentloaded' }).catch(() => {});
      await dismissConsent(page);
      await page.waitForTimeout(2500);
      for (let attempt = 0; attempt < 3; attempt++) {
        try { cart = await basketInfo(page); pay = await selectInvoicePayment(page); poRes = await setPO(page, po); break; }
        catch (e) { await page.waitForTimeout(2500); }
      }
    }
  }
  const cartUnits = typeof cart.qtySum === 'number' ? cart.qtySum
    : (cart.totalText != null ? cart.totalText : null);
  const cartReadable = typeof cart.qtySum === 'number';
  const ready = importOk && !hasInvalid && expectedUnits > 0 && (cartUnits == null || cartUnits === expectedUnits);
  // WHICH lines did not make it in. The CSV import adds what it likes and says NOTHING about what
  // it refused — a discontinued code and a sub-pack quantity are simply absent, and the unit gate
  // above then blocks the order without naming either. On 2026-08-25 that stranded £4,350 on the
  // checkout page, and the two culprits (28003100004 discontinued, 20031-091 sold in 20s) were
  // only found by diffing the PO against this cart BY HAND.
  //
  // NOT the HasInvalidLines flag: it reads True on the UPLOAD step even on a completely healthy
  // run (observed on the good staging run the same day), so alerting on it would cry wolf on
  // every order. What is trustworthy is that we know what we asked for and can read what is there.
  //
  // STRICTLY DIAGNOSTIC — deliberately computed AFTER `ready` and never fed into it. The basket
  // codes are scraped from grid text with a loose pattern, so a mis-parse must be able to produce a
  // wrong `missingLines` entry without ever blocking an order that the unit count says is correct.
  const missingLines = diffRequestedAgainstCart(lines, cart.lines, cartReadable);
  const screenshot = ready ? null : `data:image/png;base64,${(await page.screenshot({ fullPage: true }).catch(() => Buffer.from(''))).toString('base64')}`;
  return {
    imported: importOk, hasInvalidLines: hasInvalid, importSteps: imp.steps,
    expectedUnits, cart, payment: pay, po: poRes, checkoutUrl: page.url(), ready, screenshot,
    missingLines, pageAdds,
  };
}

// Requested vs what the basket grid holds. Returns one entry per line that is absent or short:
//   { stockCode, wanted, inCart, reason: 'not in basket' | 'short' }
// Codes are compared case-insensitively with separators stripped, because the grid text is scraped
// rather than read from a field — "20031-091" there may be "20031091" here.
// Returns [] when the grid could not be parsed at all: "we could not read it" must never be
// reported as "these lines are missing".
// `readable` distinguishes the two cases that look identical from here: a basket we could not read,
// and a basket that is genuinely EMPTY. Without it, the run on 2026-08-25 where Hultafors rejected
// BOTH requested codes reported nothing missing — the one time every line was missing.
function diffRequestedAgainstCart(requested = [], cartLines, readable = false) {
  if (!Array.isArray(cartLines) || !cartLines.length) {
    if (!readable) return [];                       // could not read it — say nothing, never guess
    return requested.filter((r) => (r.stockCode || r.sku) && (Number(r.qty) || 0) > 0)
      .map((r) => ({ stockCode: r.stockCode || r.sku, wanted: Number(r.qty) || 0, inCart: 0, reason: 'not in basket' }));
  }
  const norm = (s) => String(s || '').toUpperCase().replace(/[\s_-]/g, '');
  const inCart = new Map();
  for (const l of cartLines) {
    const k = norm(l.code);
    if (k) inCart.set(k, (inCart.get(k) || 0) + (Number(l.qty) || 0));
  }
  const out = [];
  for (const r of requested) {
    const code = r.stockCode || r.sku;
    const want = Number(r.qty) || 0;
    if (!code || want <= 0) continue;
    const got = inCart.get(norm(code)) || 0;
    if (got === 0) out.push({ stockCode: code, wanted: want, inCart: 0, reason: 'not in basket' });
    else if (got < want) out.push({ stockCode: code, wanted: want, inCart: got, reason: 'short' });
  }
  return out;
}

// The Hultafors checkout is a fixed accordion, each step advanced by a STABLE button id
// (mapped live 2026-08-13):
//   cart --#btnCheckout--> step1 (address; PO here) --#btnDelivery--> delivery
//   --#btnPayment--> payment (invoice) --#btnSummary("NEXT")--> summary
//   --#btnConfirm("Confirm")--> PLACED.  #btnConfirm is the only irreversible click.
const WIZARD_ADVANCE = ['#btnDelivery', '#btnPayment', '#btnSummary'];
const CONFIRM_SEL = '#btnConfirm';

// Click a button by id if it's visible; JS-click fallback. Returns whether it clicked.
async function clickId(page, sel, waitMs = 3500) {
  const el = await page.$(sel).catch(() => null);
  if (!el || !(await el.isVisible().catch(() => false))) return false;
  await el.click({ timeout: 6000 }).catch(async () => { await page.evaluate((s) => document.querySelector(s)?.click(), sel).catch(() => {}); });
  await page.waitForTimeout(waitMs);
  return true;
}

// A snapshot of the current wizard step: url + visible buttons + PO field + payment options.
async function snapStep(page, label) {
  const s = await page.evaluate(() => ({
    url: location.href,
    buttons: [...document.querySelectorAll('button, a, input[type=submit], input[type=button]')].filter((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; }).map((e) => ({ id: e.id || '', txt: (e.innerText || e.value || '').trim().slice(0, 28) })).filter((b) => b.txt || b.id).slice(0, 24),
    hasPO: !!document.querySelector('#poNumber'),
    payOptions: [...document.querySelectorAll('.paymentOption')].map((e) => e.getAttribute('data-code')),
  })).catch(() => ({}));
  return { label, ...s };
}

// Walk cart → summary: CHECKOUT, set PO, then click each advance button in turn (selecting
// invoice along the way). STOPS at the summary step, before #btnConfirm. Returns the trail.
async function walkToConfirm(page, ref) {
  const trail = [];
  trail.push((await clickId(page, '#btnCheckout')) ? 'checkout' : 'checkout(missing)');
  const poRes = await setPO(page, ref);
  for (const sel of WIZARD_ADVANCE) {
    const ok = await clickId(page, sel);
    trail.push(sel + (ok ? '' : '(missing)'));
    await selectInvoicePayment(page).catch(() => {});
  }
  const atConfirm = !!(await page.$(CONFIRM_SEL));
  return { trail, poRes, atConfirm };
}

// Diagnostic: walk the wizard to the SUMMARY step and dump it — STOPPING before #btnConfirm.
// Sets the PO along the way. Never places.
export async function checkoutProbe(page, { ref } = {}) {
  const cart = await snapStep(page, 'cart');
  const w = await walkToConfirm(page, ref || 'PROBE-PO');
  const summary = await snapStep(page, 'summary');
  const screenshot = `data:image/png;base64,${(await page.screenshot({ fullPage: true }).catch(() => Buffer.from(''))).toString('base64')}`;
  return { cart, trail: w.trail, poSet: w.poRes, atConfirm: w.atConfirm, summary, screenshot };
}

// Read the account's order list. READ-ONLY: it navigates and scrapes, and never touches the basket
// or the checkout — index.js dispatches it before stage() for exactly that reason.
//
// This is the answer to "did it actually place?", which until now had none. Snickers is an
// `unreadable` supplier, so when place() clicks Confirm and no confirmation appears, nothing
// downstream can ask the portal — and a blind re-run buys the order twice. On 2026-09-11 PO 488518
// (84 units, £3k) sat in exactly that state and the only way to resolve it was a person logging in
// by hand. Hultafors move a processed order to CLOSED, so the order list is the authority.
//
// The URL is NOT hardcoded: it is found by following the portal's own navigation, because a guessed
// path that 404s would scrape an error page and report "no orders" — which reads exactly like "not
// placed" and is the most dangerous wrong answer this function could give. If the list cannot be
// read, that is reported as found:false WITH the links it saw and a screenshot; the caller must
// treat that as UNKNOWN, never as proof of anything.
export async function ordersList(page, { match = null } = {}) {
  const tried = [];
  // Land on the portal home FIRST. The nav is what carries the real orders link
  // (/en/Order/Search), and on the first live run it was there only because login happened to
  // leave us on a page that had it — the second run started somewhere else, collected NO links,
  // fell through to a guessed path and scraped the basket widget instead. Do not depend on where
  // the previous step left the browser.
  await page.goto(`${config.base}/en`, { waitUntil: 'domcontentloaded' }).catch(() => {});
  await page.waitForTimeout(2000);
  const navLinks = await page.evaluate(() => [...document.querySelectorAll('a[href]')]
    .map((a) => ({ href: a.getAttribute('href') || '', txt: (a.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 40) }))
    .filter((l) => /order/i.test(l.txt) || /order/i.test(l.href))
    .filter((l) => !/basket|cart|checkout|placeorder|forceorder|detail/i.test(l.href))
    .slice(0, 12)).catch(() => []);
  const candidates = [...new Set([...navLinks.map((l) => l.href), '/en/Order/Search', '/en/Order/Orders', '/en/Orders'])];
  // A page is the order list ONLY if it carries the list's own column header. The previous test —
  // two rows, one containing a 4-digit number — is satisfied by the basket widget ("Product Qty
  // Price" + line rows), and on the second live run it accepted exactly that and reported no
  // matching order. found:true must mean "I read the order list", or a false "not placed" gets a
  // GBP3k order bought twice.
  const isHeader = (t) => /order\s*no/i.test(t) && /(customer|order\s*status|order\s*date)/i.test(t);
  let rows = [], ordersUrl = null, headerSeen = null;
  for (const href of candidates) {
    if (!href || /^javascript:/i.test(href)) continue;
    const url = href.startsWith('http') ? href : `${config.base}${href.startsWith('/') ? '' : '/'}${href}`;
    tried.push(url);
    await page.goto(url, { waitUntil: 'domcontentloaded' }).catch(() => {});
    await page.waitForTimeout(2500);
    const found = await page.evaluate(() => [...document.querySelectorAll('tr')]
      .map((tr) => tr.innerText.replace(/\s+/g, ' ').trim())
      .filter((t) => t && t.length < 300).slice(0, 80)).catch(() => []);
    const hdr = found.find(isHeader);
    if (hdr) { rows = found; ordersUrl = page.url(); headerSeen = hdr; break; }
  }
  // Only the rows BELOW the header are orders; the basket widget renders on the same page and its
  // lines would otherwise be searched for the PO number too.
  const orderRows = headerSeen ? rows.slice(rows.indexOf(headerSeen) + 1) : [];
  const hit = match ? orderRows.filter((r) => r.includes(String(match))) : [];
  const screenshot = headerSeen ? null : `data:image/png;base64,${(await page.screenshot({ fullPage: true }).catch(() => Buffer.from(''))).toString('base64')}`;
  return { found: !!headerSeen, headerSeen, ordersUrl, rows, orderRows, tried, navLinks, ...(match ? { match: String(match), matched: hit } : {}), screenshot };
}

// GATED placement. Walks the wizard to the summary, then clicks #btnConfirm — the single
// irreversible step. Only runs on execute:true; fire exactly once (index.js never retries).
export async function place(page, { ref } = {}) {
  page.on('dialog', (d) => d.accept().catch(() => {}));
  const w = await walkToConfirm(page, ref);
  if (!w.atConfirm) {
    const shot = `data:image/png;base64,${(await page.screenshot({ fullPage: true }).catch(() => Buffer.from(''))).toString('base64')}`;
    return { placed: false, error: 'did not reach the Confirm step', trail: w.trail, poSet: w.poRes.value || null, url: page.url(), screenshot: shot };
  }
  // FINAL, irreversible: click Confirm.
  await clickId(page, CONFIRM_SEL, 2500);
  // Verify: order confirmation surfaced (text or URL).
  //
  // confirmGone is REPORTED but deliberately does not set `placed`. The comment here used to claim
  // placement was detected "or the Confirm button is gone" while the condition never looked at it,
  // so it was computed and thrown away every time — and a crash or a redirect removes the button
  // just as thoroughly as a successful order does, so promoting it to proof would invent placements.
  //
  // Reported because the NEGATIVE is worth a great deal. On 2026-09-11 PO 488518 staged all 84
  // units, clicked Confirm and then read the cart page for 60 seconds, and nobody could say whether
  // £3k had been spent. If the Confirm button is still sitting there, nothing was submitted and the
  // order can be re-run safely; only if it has gone is the answer genuinely unknown. That one
  // boolean is the difference between "retry it" and "go and look at the Hultafors order list".
  let placed = false, statusText = '', confirmGone = null;
  for (let i = 0; i < 30; i++) {
    await page.waitForTimeout(2000);
    const s = await page.evaluate(() => ({ text: document.body.innerText.slice(0, 4000), url: location.href, confirmGone: !document.querySelector('#btnConfirm') })).catch(() => ({}));
    statusText = s.text || statusText;
    if (typeof s.confirmGone === 'boolean') confirmGone = s.confirmGone;
    if (/order\s*confirmation|thank you|your order (has been|is) (placed|received|confirmed)|order (number|complete|received|placed)|orderconfirm|receipt/i.test(statusText) || /confirmation|receipt|thankyou|orderplaced|ordercomplete/i.test(s.url || '')) { placed = true; break; }
  }
  const orderNo = (String(statusText).match(/order\s*(?:no|number|confirmation)[^0-9]{0,12}(\d{4,})/i) || [])[1] || null;
  const screenshot = placed ? null : `data:image/png;base64,${(await page.screenshot({ fullPage: true }).catch(() => Buffer.from(''))).toString('base64')}`;
  return { placed, orderNo, confirmGone, trail: w.trail, url: page.url(), poSet: w.poRes.value || null, statusText: String(statusText).replace(/\s+/g, ' ').slice(0, 400), screenshot };
}

// ── WHY was a line dropped? ───────────────────────────────────────────────────
// missingLines names the codes; this goes and asks the portal about each one.
// The two causes seen so far are invisible from our side: 28003100004 was DISCONTINUED and
// 20031-091 is sold in PACKS OF 20 (owner, 2026-08-25). Both were diagnosed by a human logging in.
//
// DELIBERATELY EVIDENCE-FIRST. The Blaklader login cost three rounds of selector-guessing and was
// solved in one look at a screenshot, so this does NOT assume a page shape it has never seen: it
// FINDS the search control, then brings back the URL it landed on, the page text and a screenshot.
// The keyword extraction is a bonus on top of that evidence, never a substitute for it — when the
// parse misses, the text and the shot are still there to read, and `searchUrl` records the pattern
// so a later version can navigate straight to it.
// Read-only: it searches and reads. It never touches the basket or the checkout.
export async function diagnose(page, { codes = [], shots = 2 } = {}) {
  const results = [];
  for (const code of codes.slice(0, 12)) {
    const r = { code };
    try {
      await page.goto(`${config.base}/en`, { waitUntil: 'domcontentloaded' }).catch(() => {});
      await dismissConsent(page);
      await page.waitForTimeout(800);
      // CAPTURE THE LANDING PAGE FIRST. The first live run found no search box and returned
      // nothing at all — no url, no text, no shot — so there was no way to see WHY. A failure has
      // to come back with the evidence needed to fix it, or it is just a slower guess.
      r.landing = await page.evaluate(() => ({
        url: location.href,
        title: document.title,
        text: (document.body && document.body.innerText || '').replace(/\s+/g, ' ').slice(0, 1200),
        // What IS on the page, so the next version can stop guessing at the shape of the search UI.
        inputs: [...document.querySelectorAll('input')].filter((e) => e.offsetParent !== null && e.type !== 'hidden')
          .map((e) => `${e.type}|${e.name || ''}|${e.id || ''}|${e.placeholder || ''}`).slice(0, 15),
        navLinks: [...document.querySelectorAll('a')].filter((e) => e.offsetParent !== null)
          .map((e) => `${(e.innerText || '').trim().slice(0, 24)} -> ${e.getAttribute('href') || ''}`)
          .filter((s) => s && !s.startsWith(' ->')).slice(0, 25),
      })).catch(() => null);
      // OPEN THE SEARCH FIRST. The input does not exist until the header control is clicked: it is
      // an href="#" toggle, and the landing dump proved it — ZERO visible inputs on the page, with
      // "SEARCH PRODUCT -> #" in the nav. The first version scanned for an input that had not been
      // rendered yet and reported "no search input found", which reads as "this portal has no
      // search" when the truth was "I never opened it". Record what was clicked either way.
      r.searchToggle = await page.evaluate(() => {
        const el = [...document.querySelectorAll('a, button')].find((e) => {
          if (e.offsetParent === null) return false;
          const s = ((e.innerText || '') + ' ' + (e.getAttribute('aria-label') || '')).toLowerCase();
          return /search/.test(s);
        });
        if (!el) return null;
        if (!el.id) el.id = 'clx-toggle-' + Math.floor(performance.now());
        return { id: el.id, text: (el.innerText || '').trim().slice(0, 40), href: el.getAttribute('href') || null };
      }).catch(() => null);
      if (r.searchToggle) {
        await page.click('#' + r.searchToggle.id).catch(() => {});
        await page.waitForTimeout(1000);
      }
      // Find a search box by SHAPE, not by a memorised selector.
      const box = await page.evaluate(() => {
        const cand = [...document.querySelectorAll('input')].filter((e) => {
          if (e.offsetParent === null || e.type === 'hidden') return false;
          const s = `${e.type} ${e.name} ${e.id} ${e.placeholder} ${e.className}`.toLowerCase();
          return e.type === 'search' || /search|sok|sök|query|find|article|product/.test(s);
        });
        if (!cand.length) return null;
        const e = cand[0];
        if (!e.id) e.id = 'clx-search-' + Math.floor(performance.now());
        return { id: e.id, name: e.name || null, placeholder: e.placeholder || null };
      });
      r.searchBox = box;
      if (!box) {
        r.error = r.searchToggle ? 'search toggle clicked but no input appeared' : 'no search control found on the landing page';
        // Bring back a picture too — the landing dump above says what is there, the shot says what
        // it looks like, and between them the next version knows where search actually lives.
        if (results.length < shots) r.screenshot = `data:image/png;base64,${(await page.screenshot({ fullPage: false }).catch(() => Buffer.from(''))).toString('base64')}`;
        results.push(r); continue;
      }
      await page.fill(`#${box.id}`, String(code)).catch(() => {});
      await page.press(`#${box.id}`, 'Enter').catch(() => {});
      await page.waitForLoadState('domcontentloaded').catch(() => {});
      await page.waitForTimeout(2500);
      const seen = await page.evaluate(() => ({
        url: location.href,
        title: document.title,
        text: (document.body && document.body.innerText || '').replace(/\s+/g, ' ').slice(0, 3000),
      }));
      r.searchUrl = seen.url; r.title = seen.title; r.text = seen.text;
      // Best-effort flags. Multilingual because the portal is a Nordic group's and falls back to
      // Swedish strings in places (utgått = discontinued, förp = pack).
      const t = String(seen.text || '');
      r.flags = {
        discontinued: /discontinued|utg\u00e5tt|expired|no longer available|withdrawn|obsolete|end of life/i.test(t),
        noHits: /no (results|hits|products found)|inga tr\u00e4ffar|0 results/i.test(t),
        packHint: (t.match(/(?:pack(?:age)?\s*(?:size|of|qty)?|f\u00f6rp|multiple of|sold in)\D{0,12}(\d{1,4})/i) || [])[1] || null,
        minOrderHint: (t.match(/min(?:imum)?\s*(?:order)?\s*(?:qty|quantity)\D{0,12}(\d{1,4})/i) || [])[1] || null,
        outOfStock: /out of stock|no stock|slut i lager|not in stock/i.test(t),
      };
      // MATRIX VIEW. The product page carries one price and NO per-variant stock, which is why it
      // could not explain 28500400006: the style is live, not discontinued, not out of stock, and
      // Hultafors still drop that one code from the CSV import in silence. The grid behind "Switch
      // to matrix view" is where colour x size, the real article numbers and the per-variant
      // quantities live, so it is the only page that can say what 0400/006 actually IS on their side.
      //
      // Also worth remembering why the product page misled: its "Net price:" is EMPTY until a colour
      // and size are chosen. That was read as "no price on our account, cannot buy it" on 2026-08-28
      // and it was simply an unselected form.
      r.matrix = await (async () => {
        const tog = await page.evaluate(() => {
          // Match the INNERMOST element. innerText bubbles: the page wrapper contains the string
          // "Switch to matrix view" too, so a plain .find() picked the header div and clicked it.
          const hits = [...document.querySelectorAll('a,button,span,div')]
            .filter((e) => e.offsetParent !== null && /switch to matrix view/i.test(e.innerText || ''))
            .sort((a, b) => (a.innerText || '').trim().length - (b.innerText || '').trim().length);
          const el = hits[0];
          if (!el) return null;
          if (!el.id) el.id = 'clx-matrix-' + Math.floor(performance.now());
          return { id: el.id, text: (el.innerText || '').trim().slice(0, 40) };
        }).catch(() => null);
        if (!tog) return { toggle: null, note: 'no matrix-view control on this page' };
        await page.click('#' + tog.id).catch(() => {});
        await page.waitForTimeout(2500);
        const grid = await page.evaluate(() => {
          const txt = (document.body && document.body.innerText || '').replace(/\s+/g, ' ');
          // Article numbers on this portal are 11 digits: style(4) + colour(4) + size(3).
          const articles = [...new Set(txt.match(/\b\d{11}\b/g) || [])].slice(0, 80);
          // Quantity boxes usually carry the orderable ceiling, which is the stock figure we want.
          const cells = [...document.querySelectorAll('input')]
            .filter((e) => e.offsetParent !== null && e.type !== 'hidden')
            .map((e) => ({ name: e.name || null, id: e.id || null, max: e.max || null,
              title: e.getAttribute('title') || null, article: e.getAttribute('data-article') || e.getAttribute('data-articleno') || null }))
            .slice(0, 60);
          return { articles, cells, text: txt.slice(0, 2500) };
        }).catch(() => null);
        return { toggle: tog, ...(grid || { note: 'matrix opened but could not be read' }) };
      })();
      // How the matrix adds to the basket: every element whose class mentions add-to-basket, and the
      // site's own script code around "matrix-add-to-basket", so the add can be driven the site's way.
      r.matrixHandler = await page.evaluate(async () => {
        const els = [...document.querySelectorAll('[class*="add-to-basket"], [class*="addtobasket"], [data-url], [data-action]')]
          .filter((e) => !/attribute-matrix-add-to-basket-qty/.test(e.className || ''))
          .map((e) => `${e.tagName}|${(e.innerText || e.value || '').trim().slice(0, 30)}|${e.className}|${e.getAttribute('data-url') || e.getAttribute('data-action') || e.getAttribute('href') || ''}|vis=${e.offsetParent !== null}`).slice(0, 25);
        const hits = [];
        const srcs = [...document.scripts].map((sc) => sc.src).filter(Boolean);
        const inline = [...document.scripts].filter((sc) => !sc.src).map((sc) => sc.textContent);
        const scan = (txt, from) => { let i = -1; let n = 0; while ((i = txt.indexOf('add-to-basket', i + 1)) !== -1 && n < 6) { hits.push({ from, at: i, code: txt.slice(Math.max(0, i - 500), i + 900) }); n++; } };
        inline.forEach((t, k) => scan(t || '', 'inline#' + k));
        for (const u of srcs.slice(0, 25)) { try { const t = await (await fetch(u)).text(); if (/add-to-basket|AddToBasket|addToBasket/i.test(t)) scan(t, u); } catch {} }
        return { els, srcs: srcs.slice(0, 25), hits: hits.slice(0, 10) };
      }).catch((e) => ({ error: String(e.message || e) }));
      // The hidden Products[i].* fields behind each matrix cell — what addViaMatrix matches on.
      r.matrixFields = await page.evaluate((code) => {
        const groups = {};
        for (const e of document.querySelectorAll('input, select')) {
          const m = /^Products\[(\d+)\]\.(.+)$/.exec(e.name || '');
          if (!m) continue;
          (groups[m[1]] = groups[m[1]] || {})[m[2]] = e.value;
        }
        const all = Object.entries(groups);
        const hit = all.find(([, f]) => Object.values(f).some((v) => String(v || '').replace(/\s/g, '') === code));
        return { count: all.length, first: all.slice(0, 3), hit: hit || null };
      }, String(code)).catch((e) => ({ error: String(e.message || e) }));
      if (results.length < shots) {
        r.screenshot = `data:image/png;base64,${(await page.screenshot({ fullPage: false }).catch(() => Buffer.from(''))).toString('base64')}`;
      }
    } catch (e) { r.error = String(e.message || e).slice(0, 200); }
    results.push(r);
  }
  return { diagnosed: results.length, results };
}
