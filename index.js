// Portal-order worker — a generic headless-browser service for placing supplier orders
// on portals that CAN'T be driven by plain server HTTP (browser-only carts, bot walls).
// One Chromium, one endpoint; a small automation module per supplier under ./suppliers.
// The purchasing backend calls POST /place-order?supplier=STERLING with the lines.
//
// SYNC vs ASYNC: a big order takes many minutes (each line is several WebForms postbacks),
// longer than an HTTP request should hang. Pass { async: true } → the call returns a jobId
// immediately and processes in the background; poll GET /job/:id for the result. Without
// the flag it runs synchronously (fine for small/quick calls + dry-runs).
//
// SAFETY: placement is real and usually irreversible (no draft/sandbox on these portals).
// It places ONLY when the body has { execute: true }; otherwise it logs in + stages the
// cart and reports readiness without submitting. Fire exactly once — no auto-retry of a submit.

import express from 'express';
import { chromium } from 'playwright';

const PORT = process.env.PORT || 3000;
const SECRET = process.env.WORKER_SECRET;              // shared with the backend
const HEADLESS = process.env.HEADLESS !== 'false';

const app = express();
app.use(express.json({ limit: '2mb' }));

const jobs = new Map();                                // jobId -> { status, result, error, started, ended }

async function loadSupplier(name) {
  const key = String(name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  try { return await import(`./suppliers/${key}.js`); } catch { return null; }
}

async function launch() {
  return chromium.launch({ headless: HEADLESS, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });
}

// CLOSING THE BROWSER CAN HANG, AND IT TOOK THE ERROR WITH IT.
// browser.close() accepts no timeout, and Chromium will not exit while a renderer still holds an
// in-flight request — which is exactly the state after an aborted submit. `catch {}` catches a
// rejection, never a hang.
//
// Blaklader, 2026-09-04: the submit deadline fired correctly at 5 minutes and place() threw
// "orders/send did not answer" — then teardown hung and the result never came back. The backend
// gave up at its own 25-minute ceiling and logged ITS message, not the worker's, which is how we
// know the error was produced and lost rather than never raised. The order (BLK-1938749) existed at
// Blaklader the whole time. Same shape on 27 and 31 Aug and 1 and 3 Sept.
//
// A browser we cannot close is not worth a run: return the answer and let the process linger.
async function closeQuietly(browser, ms = 15000) {
  if (!browser) return { closed: true };
  let timer;
  try {
    const raced = await Promise.race([
      browser.close().then(() => 'closed'),
      new Promise((r) => { timer = setTimeout(() => r('timeout'), ms); }),
    ]);
    if (raced === 'timeout') console.error(`[worker] browser.close() still hanging after ${ms}ms — abandoning it and returning anyway`);
    return { closed: raced === 'closed' };
  } catch (e) { return { closed: false, error: String(e && e.message || e) }; }
  finally { clearTimeout(timer); }
}

// A CEILING ON THE WHOLE RUN, not just on the parts we already knew could hang.
// The backend gives up at 25 minutes; this worker had no limit of its own, so a hang anywhere
// meant the backend logged its own "job timed out" while the real reason — already computed,
// already attached to an error — sat here and never came back. Bounding browser.close() fixes the
// case we found; this bounds the ones we have not.
//
// It cannot stop the work, only stop waiting for it. So the result says plainly that an order MAY
// exist, which is the same thing the submit deadline says and what the backend's read-back is
// built to resolve. Never "failed": a run we stopped watching is not a run that did not place.
const JOB_CEILING_MS = Number(process.env.WORKER_JOB_CEILING_MS || 20 * 60 * 1000);
async function runOrder(args) {
  let timer;
  const started = Date.now();
  try {
    return await Promise.race([
      runOrderInner(args),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve({
          ok: false, supplier: args.supplier, ref: args.ref, jobCeilingHit: true,
          error: `worker abandoned this run after ${Math.round(JOB_CEILING_MS / 60000)} min — an order MAY have been placed. `
            + `CHECK THE SUPPLIER'S OWN ORDER LIST before retrying; a retry can order it twice.`,
          ms: Date.now() - started,
        }), JOB_CEILING_MS);
      }),
    ]);
  } finally { clearTimeout(timer); }
}

// The core order flow. NEVER throws — always resolves to a result object.
async function runOrderInner({ supplier, ref, lines, opts = {}, execute }) {
  const mod = await loadSupplier(supplier);
  if (!mod) return { ok: false, supplier, ref, error: `no automation module for supplier "${supplier}"` };
  const user = process.env[mod.config.envUser];
  const pass = process.env[mod.config.envPass];
  if (!user || !pass) return { ok: false, supplier, ref, error: `${mod.config.envUser}/${mod.config.envPass} not set` };

  // KEEP THE STAGING VERDICT FOR THE ERROR PATH. staged was only ever spread into the success and
  // dry-run returns, so when place() threw, everything stage() had established went with it —
  // cartMatches, browserCartId, hasStorefrontAuth. On 2026-09-07 Blaklader refused to submit with
  // "the browser session is not on the backend's cart", and that claim could not be checked against
  // anything, because the one function that measures it had already discarded its answer.
  let lastStaged = null;
  let browser; const t0 = Date.now();
  try {
    browser = await launch();
    const page = await (await browser.newContext()).newPage();
    await mod.login(page, { user, pass });
    // Log in and hand back the portal's session token (beeswift: one session per account, so the
    // run logs in seconds before its basket instead of trusting a token a staff login may have killed).
    if (opts.sessionToken && mod.sessionToken) { const st = await mod.sessionToken(page); await closeQuietly(browser); return { ok: true, sessionToken: true, supplier, ref, ...st, ms: Date.now() - t0 }; }
    // Supertouch: empty the basket only if it holds exactly the given rehearsal lines (after a failed rehearsal).
    if (opts.clearRehearsal && mod.clearOurRehearsal) { const cr = await mod.clearOurRehearsal(page, { expect: lines.map((l) => ({ code: l.stockCode || l.sku, qty: l.qty })), subtotal: opts.subtotal == null ? null : Number(opts.subtotal) }); await closeQuietly(browser); return { ok: true, clearRehearsal: true, supplier, ref, ...cr, ms: Date.now() - t0 }; }
    // Read-only page map (supertouch): which forms/inputs the order flow will need. Touches nothing.
    if (opts.clearBasket && mod.clearBasket) { const cb = await mod.clearBasket(page, { execute: execute === true }); await closeQuietly(browser); return { ok: true, clearBasket: true, supplier, ref, ...cb, ms: Date.now() - t0 }; }
    if (opts.explore && mod.explore) { const ex = await mod.explore(page, { codes: lines.map((l) => l.stockCode || l.sku).filter(Boolean) }); await closeQuietly(browser); return { ok: true, explore: true, supplier, ref, ...ex, ms: Date.now() - t0 }; }
    if (opts.inspect && mod.inspect) { const insp = await mod.inspect(page, { lines, creds: { user, pass } }); await closeQuietly(browser); return { ok: true, inspect: true, supplier, ref, ...insp, ms: Date.now() - t0 }; }
    if (opts.checkoutProbe && mod.checkoutProbe) { const staged = await mod.stage(page, { lines, creds: { user, pass }, ...opts }); const probe = await mod.checkoutProbe(page); await closeQuietly(browser); return { ok: true, checkoutProbe: true, supplier, ref, staged: { added: staged.added, cart: staged.cartCount, units: staged.units, ready: staged.ready }, ...probe, ms: Date.now() - t0 }; }
    // opts go through: hultafors.ordersList takes { match } so a caller can ask "is THIS PO in the
    // list?" and get the matching rows back rather than eyeballing 80 lines of table text. Sterling's
    // takes no options and ignores them.
    if (opts.ordersList && mod.ordersList) { const ol = await mod.ordersList(page, { ...opts, ref }); await closeQuietly(browser); return { ok: true, ordersList: true, supplier, ref, ...ol, ms: Date.now() - t0 }; }
    // Read-only page explorer (pencarrieweb back orders): what the page shows and the data calls it makes.
    // Release available back orders onto an existing order (pencarrieweb). Sends only with execute:true.
    if (opts.shipBackorders && mod.shipBackorders) { const sb = await mod.shipBackorders(page, { ...opts.shipBackorders, execute: execute === true }); await closeQuietly(browser); return { supplier, ref, shipBackorders: true, ...sb, ms: Date.now() - t0 }; }
    // Cancel named back orders (pencarrieweb). Sends only with execute:true and reads the list back.
    if (opts.cancelBackorders && mod.cancelBackorders) { const cb = await mod.cancelBackorders(page, { ...opts.cancelBackorders, execute: execute === true }); await closeQuietly(browser); return { supplier, ref, cancelBackorders: true, ...cb, ms: Date.now() - t0 }; }
    if (opts.backorders && mod.backorders) { const bo = await mod.backorders(page, { ...opts, ref }); await closeQuietly(browser); return { ok: true, backorders: true, supplier, ref, ...bo, ms: Date.now() - t0 }; }
    // Ask the portal WHY a line was dropped. Read-only: searches and reads, never touches the
    // basket or the checkout. opts.diagnose = ['<code>', …] (or true, to take them from lines[]).
    // Read-only: does the storefront session actually see the cart? (Blaklader 500 investigation)
    if (opts.cartProbe && mod.cartProbe) { const cp = await mod.cartProbe(page, { tries: opts.tries || 4 }); await closeQuietly(browser); return { ok: true, cartProbe: true, supplier, ref, ...cp, ms: Date.now() - t0 }; }
    if (opts.diagnose && mod.diagnose) {
      const codes = Array.isArray(opts.diagnose) ? opts.diagnose : lines.map((l) => l.stockCode || l.sku).filter(Boolean);
      const dg = await mod.diagnose(page, { codes, shots: opts.shots == null ? 2 : opts.shots });
      await closeQuietly(browser);
      return { ok: true, diagnose: true, supplier, ref, ...dg, ms: Date.now() - t0 };
    }
    const staged = await mod.stage(page, { lines, creds: { user, pass }, ...opts });
    lastStaged = staged;
    // bpimport: submit the Data Manager form as a TEST RUN (doit unticked) — BP reports, writes nothing.
    if (!execute && opts.testRun && mod.testRun) { const tr = await mod.testRun(page); await closeQuietly(browser); return { ok: true, dryRun: true, supplier, ref, ...staged, ...tr, ms: Date.now() - t0 }; }
    if (!execute) { await closeQuietly(browser); return { ok: true, dryRun: true, supplier, ref, ...staged, ms: Date.now() - t0 }; }
    if (!staged.ready) { await closeQuietly(browser); return { ok: false, error: 'not ready to place', supplier, ref, ...staged }; }
    // Supertouch: walk to the Complete Purchase page and stop (orders nothing, empties the basket).
    if (opts.payProbe) { const pp = await mod.place(page, { ref, probe: true }); await closeQuietly(browser); return { ok: true, payProbe: true, supplier, ref, ...staged, ...pp, ms: Date.now() - t0 }; }
    const placed = await mod.place(page, { ref });
    await closeQuietly(browser);
    return { ok: true, supplier, ref, ...staged, ...placed, ms: Date.now() - t0 };
  } catch (e) {
    let shot = null;
    try { if (browser) { const p = (await browser.contexts())[0]?.pages()?.[0]; if (p) shot = `data:image/png;base64,${(await p.screenshot()).toString('base64')}`; } } catch {}
    await closeQuietly(browser);
    // KEEP THE DIAGNOSTIC FIELDS THE THROWER ATTACHED. A supplier module does not just throw a
    // message: blaklader place() hangs err.cartView on it — whether the cart was opened, whether it
    // repriced, how many lines it held — precisely because a bare "orders/send 500" cost a full day
    // on 2026-08-26. Taking only e.message threw that away every time, so the 500 recurred on 08-31
    // with nothing new recorded and the lead (an empty storefront cart on the checkout screenshot)
    // had to be found by hand. Copy any own enumerable properties across, without letting them
    // overwrite ok/error/screenshot.
    const extra = {};
    try { for (const k of Object.keys(e || {})) if (!['ok', 'error', 'screenshot', 'supplier', 'ref'].includes(k)) extra[k] = e[k]; } catch {}
    const stagedInfo = lastStaged
      ? { cartMatches: lastStaged.cartMatches, browserCartId: lastStaged.browserCartId, cartId: lastStaged.cartId, hasStorefrontAuth: lastStaged.hasStorefrontAuth, stageNote: lastStaged.note, stagedLines: lastStaged.cartCount, stagedUnits: lastStaged.units }
      : null;
    return { ok: false, supplier, ref, ...extra, staged: stagedInfo, error: e.message, screenshot: shot };
  }
}

const auth = (req) => !SECRET || req.get('x-worker-secret') === SECRET;

app.get('/health', (_req, res) => res.json({ ok: true, service: 'portal-order-worker', headless: HEADLESS, jobs: jobs.size }));

app.post('/place-order', async (req, res) => {
  if (!auth(req)) return res.status(401).json({ error: 'bad secret' });
  const body = req.body || {};
  if (!body.supplier) return res.status(400).json({ error: 'supplier required' });
  if (!Array.isArray(body.lines) || !body.lines.length) return res.status(400).json({ error: 'lines[] required' });

  if (body.async) {
    const jobId = `job_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    jobs.set(jobId, { status: 'running', started: Date.now() });
    runOrder(body)
      .then((r) => jobs.set(jobId, { status: 'done', result: r, started: jobs.get(jobId)?.started, ended: Date.now() }))
      .catch((e) => jobs.set(jobId, { status: 'error', error: e.message, started: jobs.get(jobId)?.started, ended: Date.now() }));
    return res.status(202).json({ jobId, status: 'running' });
  }
  return res.json(await runOrder(body));
});

app.get('/job/:id', (req, res) => {
  if (!auth(req)) return res.status(401).json({ error: 'bad secret' });
  const j = jobs.get(req.params.id);
  if (!j) return res.status(404).json({ error: 'unknown job (expired or wrong id)' });
  if (j.status === 'done') return res.json({ status: 'done', ...j.result });
  if (j.status === 'error') return res.json({ status: 'error', error: j.error });
  return res.json({ status: 'running', runningMs: Date.now() - (j.started || Date.now()) });
});

// PDF of a Brightpearl print view — exactly what "Print → Save as PDF" gives in
// Chrome, because it IS Chrome. Brightpearl only produces its own PDF inside the
// email flow (no download URL), so the backend hands us its logged-in session
// cookies and the template_print.php URL, and we print it with print media.
// Body: { url, cookies: [{ name, value, domain, path, secure?, httpOnly? }], waitMs? }
// Reply: { ok, bytes, pdfBase64, title }. Hosts are restricted to Brightpearl so
// this cannot be pointed at anything else.
const PRINT_HOSTS = /(^|.)brightpearlapp.com$/i;
app.post('/print-pdf', async (req, res) => {
  if (!auth(req)) return res.status(401).json({ error: 'bad secret' });
  const { url, cookies, waitMs = 1500 } = req.body || {};
  let host;
  try { host = new URL(url).hostname; } catch { return res.status(400).json({ error: 'url required' }); }
  if (!PRINT_HOSTS.test(host)) return res.status(400).json({ error: `refusing to print ${host}` });
  if (!Array.isArray(cookies) || !cookies.length) return res.status(400).json({ error: 'cookies[] required (a logged-in Brightpearl session)' });

  let browser;
  const started = Date.now();
  try {
    browser = await launch();
    const context = await browser.newContext({ viewport: { width: 1200, height: 1600 } });
    await context.addCookies(cookies.map((c) => ({
      name: c.name, value: c.value, domain: c.domain || host, path: c.path || '/',
      secure: c.secure !== false, httpOnly: !!c.httpOnly, sameSite: 'Lax',
    })));
    const page = await context.newPage();
    await page.goto(url, { waitUntil: 'networkidle', timeout: 60000 });
    const title = await page.title();
    // A session that has lapsed lands on the login page and would print THAT.
    if (/Brightpearl - Login/i.test(title) || await page.$('input[name="email_address"]')) {
      return res.status(401).json({ error: 'Brightpearl session not authenticated — the print page came back as the login form', title });
    }
    if (waitMs) await page.waitForTimeout(Math.min(Number(waitMs) || 0, 10000));
    await page.emulateMedia({ media: 'print' });
    const pdf = await page.pdf({ format: 'A4', printBackground: true, preferCSSPageSize: true,
      margin: { top: '10mm', bottom: '10mm', left: '10mm', right: '10mm' } });
    console.log(`[print-pdf] ${title} — ${pdf.length} bytes in ${Date.now() - started}ms`);
    res.json({ ok: true, bytes: pdf.length, title, pdfBase64: Buffer.from(pdf).toString('base64') });
  } catch (e) {
    console.error('[print-pdf] failed:', e.message);
    res.status(500).json({ error: e.message });
  } finally {
    await closeQuietly(browser);
  }
});

// forget finished jobs after 30 min so the map doesn't grow unbounded
setInterval(() => { const cutoff = Date.now() - 30 * 60 * 1000; for (const [k, v] of jobs) if (v.status !== 'running' && (v.ended || 0) < cutoff) jobs.delete(k); }, 10 * 60 * 1000);

app.listen(PORT, () => console.log(`portal-order-worker listening on ${PORT} (headless=${HEADLESS})`));
