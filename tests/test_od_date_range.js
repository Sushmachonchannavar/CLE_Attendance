const assert = require('assert');
const path = require('path');

require('../backend/node_modules/dotenv').config({
  path: path.resolve(__dirname, '../backend/.env')
});

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET =
  process.env.JWT_SECRET ||
  'test_jwt_secret_must_be_minimum_32_characters_long!';

const express = require('../backend/node_modules/express');
const cookieParser = require('../backend/node_modules/cookie-parser');
const jwt = require('../backend/node_modules/jsonwebtoken');
const ExcelJS = require('../backend/node_modules/exceljs');
const { chromium } = require('@playwright/test');

const db = require('../backend/database');
const { getKolkataDate, countInclusiveCalendarDays, formatDateToKolkataYMD } = require('../backend/utils/time');
const requestController = require('../backend/controllers/requestController');
const reportController = require('../backend/controllers/reportController');
const requestRoutes = require('../backend/routes/requestRoutes');
const reportRoutes = require('../backend/routes/reportRoutes');
const authRoutes = require('../backend/routes/authRoutes');
const attendanceRoutes = require('../backend/routes/attendanceRoutes');
const auth = require('../backend/middleware/authMiddleware');
const roleMiddleware = require('../backend/middleware/roleMiddleware');

function createMockRes() {
  let statusCode = 200;
  let responseData = null;
  return {
    status(code) {
      statusCode = code;
      return {
        json(data) {
          responseData = data;
        }
      };
    },
    json(data) {
      responseData = data;
    },
    getStatus: () => statusCode,
    getData: () => responseData
  };
}

function startTestServer() {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());

  app.get('/api/auth/verify-token', auth, (req, res) => {
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    res.json({
      user: {
        ...user,
        instituteId: req.user.instituteId || user.institute_id || null
      }
    });
  });

  app.use('/api/auth', authRoutes);
  app.use('/api/attendance', attendanceRoutes);
  app.use('/api/requests', requestRoutes);
  app.use('/api/reports', reportRoutes);
  app.get('/api/staff-count', auth, roleMiddleware(['admin', 'hoi', 'principal']), reportController.getStaffCount);
  app.get('/api/staff', auth, roleMiddleware(['admin', 'hoi', 'principal']), reportController.getStaffList);

  const distDir = path.resolve(__dirname, '../frontend/dist');
  app.use(express.static(distDir));
  app.use((req, res) => {
    res.sendFile(path.join(distDir, 'index.html'));
  });

  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

async function attachApiProxy(page, serverUrl) {
  await page.route('**/api/**', async (route) => {
    const u = new URL(route.request().url());
    if (u.pathname.endsWith('/attendance/stream')) {
      return route.abort();
    }

    const target = `${serverUrl}${u.pathname}${u.search}`;
    const headers = { ...route.request().headers() };
    delete headers.host;

    const reqMethod = route.request().method();
    const postBuf = ['GET', 'HEAD'].includes(reqMethod) ? undefined : route.request().postDataBuffer();
    const fetchRes = await fetch(target, {
      method: reqMethod,
      headers,
      body: postBuf
    });
    const body = Buffer.from(await fetchRes.arrayBuffer());
    await route.fulfill({
      status: fetchRes.status,
      contentType: fetchRes.headers.get('content-type') || 'application/json',
      body
    });
  });
}

async function parseMonthlyRegisterWorkbook(user, month, year) {
  const chunks = [];
  const mockRes = {
    headers: {},
    setHeader(k, v) { this.headers[k] = v; },
    write(chunk) { chunks.push(Buffer.from(chunk)); return true; },
    end(chunk) { if (chunk) chunks.push(Buffer.from(chunk)); },
    on() {}, once() {}, emit() {}, removeListener() {},
    status(code) {
      return { json(err) { throw new Error(`Export error HTTP ${code}: ${JSON.stringify(err)}`); } };
    }
  };
  await reportController.downloadMonthlyLeaveODRegister({ user, query: { month: String(month), year: String(year) } }, mockRes);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(Buffer.concat(chunks));
  return wb;
}

async function runTests() {
  console.log('='.repeat(80));
  console.log('CLE SOCIETY - OD START DATE TO END DATE & TIMEZONE INTEGRITY TEST SUITE');
  console.log('='.repeat(80));

  // 1. Exact Example Test Cases for Inclusive Calendar Days
  assert.strictEqual(countInclusiveCalendarDays('2026-12-10', '2026-12-10'), 1, '10/12 -> 10/12 must be 1 day');
  assert.strictEqual(countInclusiveCalendarDays('2026-12-10', '2026-12-11'), 2, '10/12 -> 11/12 must be 2 days');
  assert.strictEqual(countInclusiveCalendarDays('2026-12-10', '2026-12-12'), 3, '10/12 -> 12/12 must be 3 days');
  assert.strictEqual(countInclusiveCalendarDays('2026-12-15', '2026-12-17'), 3, '15/12 -> 17/12 must be 3 days');
  assert.strictEqual(countInclusiveCalendarDays('2027-02-27', '2027-03-02'), 4, 'Cross-month must be exact');
  assert.strictEqual(countInclusiveCalendarDays('2026-12-12', '2026-12-10'), 0, 'Inverted dates must be 0');
  assert.strictEqual(formatDateToKolkataYMD('2026-12-15'), '2026-12-15', 'Literal YMD must never shift');
  console.log('[PASS] 1. Exact inclusive day count & zero-shift date helpers verified');

  const suffix = Date.now().toString().slice(-6);
  const staffPhone = `94110${suffix.slice(-5)}`;
  const adminPhone = `94220${suffix.slice(-5)}`;

  let createdUserIds = [];
  let createdOdIds = [];
  let serverObj = null;
  let browser = null;

  try {
    // Verify Migration 033 schema columns exist
    const odCols = db.prepare('PRAGMA table_info(od_requests)').all().map((c) => c.name);
    assert(odCols.includes('start_date') && odCols.includes('end_date') && odCols.includes('total_days'), 'Migration 033 columns missing');

    const staffId = db.prepare(`
      INSERT INTO users (employee_id, name, phone, role, department, employment_type, status, institute_id)
      VALUES (?, 'OD DateRange Staff', ?, 'staff', 'Computer Science', 'Full-Time', 'active', 1)
    `).run(`OD-DR-${suffix}`, staffPhone).lastInsertRowid;

    const adminId = db.prepare(`
      INSERT INTO users (employee_id, name, phone, role, department, status, institute_id)
      VALUES (?, 'OD DateRange Admin', ?, 'admin', 'Administration', 'active', 1)
    `).run(`OD-ADM-${suffix}`, adminPhone).lastInsertRowid;
    createdUserIds.push(staffId, adminId);

    // 2. Backend API validation + Multi-day OD persistence in future month (2027-06)
    const staffUser = { id: staffId, role: 'staff', name: 'OD DateRange Staff' };

    // Reject inverted date range
    const invalidRangeRes = createMockRes();
    requestController.applyOD({
      user: staffUser,
      body: { start_date: '2027-06-15', end_date: '2027-06-12', place: 'Belagavi', purpose: 'Invalid inverted dates' }
    }, invalidRangeRes);
    assert.strictEqual(invalidRangeRes.getStatus(), 400, 'Start > End must be rejected');

    // Submit 1-day, 2-day, and 3-day OD records via API (using exact example offsets in 2027-06)
    const apiCases = [
      { start: '2027-06-10', end: '2027-06-10', expectedDays: 1, purpose: 'Single Day Seminar' },
      { start: '2027-06-15', end: '2027-06-17', expectedDays: 3, purpose: 'Three Day Valuation Duty' }
    ];
    for (const c of apiCases) {
      const r = createMockRes();
      requestController.applyOD({
        user: staffUser,
        body: { start_date: c.start, end_date: c.end, place: 'VTU Belagavi', purpose: c.purpose }
      }, r);
      assert.strictEqual(r.getStatus(), 200, `Expected 200 for ${c.start}..${c.end}`);
      const d = r.getData();
      assert.strictEqual(d.start_date, c.start);
      assert.strictEqual(d.end_date, c.end);
      assert.strictEqual(d.total_days, c.expectedDays);
      createdOdIds.push(d.id);

      const dbRow = db.prepare('SELECT * FROM od_requests WHERE id = ?').get(d.id);
      assert.strictEqual(dbRow.start_date, c.start);
      assert.strictEqual(dbRow.end_date, c.end);
      assert.strictEqual(dbRow.total_days, c.expectedDays);
    }

    // Also test legacy single-date `date` submission preserves compatibility cleanly
    const legacyRes = createMockRes();
    requestController.applyOD({
      user: staffUser,
      body: { date: '2027-06-20', place: 'Hubballi', purpose: 'Legacy single date payload' }
    }, legacyRes);
    assert.strictEqual(legacyRes.getStatus(), 200);
    assert.strictEqual(legacyRes.getData().total_days, 1);
    createdOdIds.push(legacyRes.getData().id);
    console.log('[PASS] 2. Backend API validation, DB storage & backward compatibility verified');

    // 3. Browser E2E Flow under NEGATIVE UTC OFFSET ('America/Los_Angeles' UTC-8) AND IST ('Asia/Kolkata')
    // Using America/Los_Angeles (UTC-8) catches any hidden UTC/toISOString().split('T')[0] one-day shift bugs!
    serverObj = await startTestServer();
    browser = await chromium.launch({ headless: true });

    const staffToken = jwt.sign({ id: staffId, role: 'staff', phone: staffPhone }, process.env.JWT_SECRET, { expiresIn: '1d' });
    const prinToken = jwt.sign({ id: 2, role: 'hoi', instituteId: 1 }, process.env.JWT_SECRET, { expiresIn: '1d' });
    const adminToken = jwt.sign({ id: adminId, role: 'admin' }, process.env.JWT_SECRET, { expiresIn: '1d' });

    for (const tzCfg of [
      { tz: 'America/Los_Angeles', vp: { width: 390, height: 844 }, label: 'Mobile UTC-8', start: '2027-07-10', end: '2027-07-11', expectedDays: 2, place: 'Dharwad Exam Center' },
      { tz: 'Asia/Kolkata', vp: { width: 1280, height: 900 }, label: 'Desktop IST', start: '2027-07-15', end: '2027-07-17', expectedDays: 3, place: 'Bengaluru Workshop' }
    ]) {
      const ctx = await browser.newContext({
        viewport: tzCfg.vp,
        timezoneId: tzCfg.tz
      });
      const page = await ctx.newPage();
      await attachApiProxy(page, serverObj.url);
      await page.addInitScript(({ token, userObj }) => {
        localStorage.setItem('token', token);
        localStorage.setItem('user', JSON.stringify(userObj));
      }, { token: staffToken, userObj: { id: staffId, name: 'OD DateRange Staff', role: 'staff', phone: staffPhone, institute_id: 1 } });

      page.on('dialog', async (d) => {
        await d.accept();
      });

      await page.goto(`${serverObj.url}/od`, { waitUntil: 'domcontentloaded' });
      await page.click('button:has-text("Apply OD")');
      await page.waitForSelector('#od_start_date', { timeout: 10000 });

      await page.fill('#od_start_date', tzCfg.start);
      await page.fill('#od_end_date', tzCfg.end);

      await page.waitForSelector('[data-testid="od-calculated-days"]', { timeout: 5000 });
      const calcText = await page.locator('[data-testid="od-calculated-days"]').innerText();
      assert(calcText.includes(`${tzCfg.start} → ${tzCfg.end}`), `[${tzCfg.label}] Range display mismatch: ${calcText}`);
      assert(calcText.includes(`${tzCfg.expectedDays} ${tzCfg.expectedDays === 1 ? 'Day' : 'Days'}`), `[${tzCfg.label}] Day count mismatch: ${calcText}`);

      await page.fill('#od_place', tzCfg.place);
      await page.fill('#od_purpose', `E2E ${tzCfg.label} OD Test`);
      await page.click('button:has-text("Submit OD")');

      await page.locator(`text=${tzCfg.place} >> visible=true`).first().waitFor({ state: 'visible', timeout: 10000 });

      // Assert exact stored DB dates (no -1 / +1 shift!)
      const savedDbRow = db.prepare('SELECT * FROM od_requests WHERE user_id = ? AND place = ? ORDER BY id DESC LIMIT 1').get(staffId, tzCfg.place);
      assert.ok(savedDbRow, `[${tzCfg.label}] DB record missing`);
      assert.strictEqual(savedDbRow.start_date, tzCfg.start, `[${tzCfg.label}] DB start_date shifted!`);
      assert.strictEqual(savedDbRow.end_date, tzCfg.end, `[${tzCfg.label}] DB end_date shifted!`);
      assert.strictEqual(savedDbRow.total_days, tzCfg.expectedDays, `[${tzCfg.label}] DB total_days mismatch!`);
      createdOdIds.push(savedDbRow.id);

      const odBodyText = await page.textContent('body');
      assert(odBodyText.includes(`${tzCfg.start} → ${tzCfg.end}`), `[${tzCfg.label}] OD list must display exact range`);
      await ctx.close();
      console.log(`[PASS] 3 (${tzCfg.label}): UI selected ${tzCfg.start} -> ${tzCfg.end} (${tzCfg.expectedDays}d) saved & rendered with ZERO day shift`);
    }

    // 4. Principal & Admin Approval Flow + Exact Display in Dashboard, /od-requests & Monthly Reports
    // Open Principal (UTC-8 stress test!) on /od-requests and approve the 3-day OD (2027-07-15..2027-07-17)
    const threeDayRow = db.prepare("SELECT * FROM od_requests WHERE user_id = ? AND start_date = '2027-07-15'").get(staffId);
    const twoDayRow = db.prepare("SELECT * FROM od_requests WHERE user_id = ? AND start_date = '2027-07-10'").get(staffId);

    const prinCtx = await browser.newContext({ viewport: { width: 1280, height: 900 }, timezoneId: 'America/Los_Angeles' });
    const prinPage = await prinCtx.newPage();
    await attachApiProxy(prinPage, serverObj.url);
    await prinPage.addInitScript(({ token, userObj }) => {
      localStorage.setItem('token', token);
      localStorage.setItem('user', JSON.stringify(userObj));
    }, { token: prinToken, userObj: { id: 2, name: 'Principal', role: 'hoi', instituteId: 1 } });

    prinPage.on('dialog', async (d) => {
      await d.accept();
    });

    // Principal Dashboard pending table check
    await prinPage.goto(`${serverObj.url}/dashboard`, { waitUntil: 'domcontentloaded' });
    await prinPage.waitForSelector(`[data-testid="staff-od-row-${threeDayRow.id}"]`, { timeout: 10000 });
    const prinRowText = await prinPage.locator(`[data-testid="staff-od-row-${threeDayRow.id}"]`).innerText();
    assert(prinRowText.includes('2027-07-15 → 2027-07-17') && prinRowText.includes('3 Days'), `Principal dashboard must show exact OD range & 3 Days, got: ${prinRowText}`);

    // Principal /od-requests page -> verify & Approve 3-day OD
    await prinPage.goto(`${serverObj.url}/od-requests`, { waitUntil: 'domcontentloaded' });
    await prinPage.waitForSelector(`[data-testid="od-row-${threeDayRow.id}"]`, { timeout: 10000 });
    const odReqCardText = await prinPage.locator(`[data-testid="od-row-${threeDayRow.id}"]`).innerText();
    assert(odReqCardText.includes('2027-07-15 → 2027-07-17') && odReqCardText.includes('3 Days'), `ODRequests card must show exact range & 3 Days`);

    await prinPage.click(`[data-testid="approve-od-${threeDayRow.id}"]`);
    await prinPage.waitForSelector(`[data-testid="od-row-${threeDayRow.id}"] >> text=approved`, { timeout: 8000 });
    await prinCtx.close();
    console.log('[PASS] 4. Principal dashboard & /od-requests show exact dates/days and approve multi-day OD');

    // Verify Daily Roll-Call recognizes MIDDLE day (2027-07-16) AND end day (2027-07-17) as status 'od'
    const adminCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const adminPage = await adminCtx.newPage();
    await attachApiProxy(adminPage, serverObj.url);
    await adminPage.addInitScript(({ token, userObj }) => {
      localStorage.setItem('token', token);
      localStorage.setItem('user', JSON.stringify(userObj));
    }, { token: adminToken, userObj: { id: adminId, name: 'OD DateRange Admin', role: 'admin' } });

    // Check Admin sees remaining 2-day pending OD in Pending ODs Modal on Dashboard with exact dates
    await adminPage.goto(`${serverObj.url}/dashboard`, { waitUntil: 'domcontentloaded' });
    await adminPage.click('[data-testid="admin-card-pending-ods"]');
    await adminPage.waitForSelector(`[data-testid="modal-staff-od-row-${twoDayRow.id}"]`, { timeout: 10000 });
    const admRowText = await adminPage.locator(`[data-testid="modal-staff-od-row-${twoDayRow.id}"]`).innerText();
    assert(admRowText.includes('2027-07-10 → 2027-07-11') && admRowText.includes('2 Days'), `Admin dashboard must show exact 2-day OD: ${admRowText}`);

    // Check Monthly Leave & OD Register on /reports UI (July 2027) -> Total OD Days must equal 3!
    await adminPage.goto(`${serverObj.url}/reports`, { waitUntil: 'domcontentloaded' });
    await adminPage.click('[data-testid="tab-monthly-leave-od"]');
    await adminPage.locator('#report-month').fill('7');
    await adminPage.locator('#report-year').fill('2027');
    await adminPage.waitForSelector(`[data-testid="leave-od-staff-row-${staffId}"]`, { timeout: 10000 });
    const regRowText = await adminPage.locator(`[data-testid="leave-od-staff-row-${staffId}"]`).innerText();
    assert(regRowText.includes('3'), `Monthly register staff summary must show Total OD Days = 3, got: ${regRowText}`);
    const approvedRegText = await adminPage.locator(`[data-testid="register-row-approved-od-${threeDayRow.id}"]`).innerText();
    assert(approvedRegText.includes('2027-07-15 → 2027-07-17') && approvedRegText.includes('3 days'), `Register must list exact range & 3 days, got: ${approvedRegText}`);
    await adminCtx.close();

    // Daily Roll-Call backend check for start (2027-07-15), middle (2027-07-16), end (2027-07-17)
    for (const checkDate of ['2027-07-15', '2027-07-16', '2027-07-17']) {
      const dr = createMockRes();
      reportController.getDailyReport({ user: { id: adminId, role: 'admin' }, query: { date: checkDate } }, dr);
      const staffEntry = dr.getData().report.find((r) => r.id === staffId);
      assert.strictEqual(staffEntry.status, 'od', `Daily report on ${checkDate} must mark multi-day approved OD staff as 'od'`);
    }

    // Monthly Register Excel export check
    const wb = await parseMonthlyRegisterWorkbook({ id: adminId, role: 'admin' }, 7, 2027);
    const appRows = [];
    wb.getWorksheet('Approved Applications').eachRow((r) => appRows.push(r.values.slice(1)));
    const excelOdRow = appRows.find((r) => r[0] === 'OD DateRange Staff' && r[2] === 'Official Duty (OD)');
    assert.ok(excelOdRow, 'Excel Approved Applications sheet must include OD row');
    assert.strictEqual(excelOdRow[5], '2027-07-15', 'Excel Start Date must match 2027-07-15');
    assert.strictEqual(excelOdRow[6], '2027-07-17', 'Excel End Date must match 2027-07-17');
    assert.strictEqual(excelOdRow[7], 3, 'Excel Duration (Days) must equal 3');

    console.log('[PASS] 5. Admin dashboard, Daily Roll-Call, Monthly Leave & OD Register & Excel export match exact OD dates & days');
    console.log('='.repeat(80));
    console.log('ALL OD START-DATE TO END-DATE TESTS PASSED!');
    console.log('='.repeat(80));
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (serverObj) serverObj.server.close();
    if (createdOdIds.length > 0) {
      const ph = createdOdIds.map(() => '?').join(',');
      db.prepare(`DELETE FROM approval_audit_logs WHERE request_type = 'od' AND request_id IN (${ph})`).run(...createdOdIds);
      db.prepare(`DELETE FROM od_requests WHERE id IN (${ph})`).run(...createdOdIds);
    }
    if (createdUserIds.length > 0) {
      const ph = createdUserIds.map(() => '?').join(',');
      db.prepare(`DELETE FROM approval_audit_logs WHERE request_type = 'od' AND request_id IN (SELECT id FROM od_requests WHERE user_id IN (${ph}))`).run(...createdUserIds);
      db.prepare(`DELETE FROM od_requests WHERE user_id IN (${ph})`).run(...createdUserIds);
      db.prepare(`DELETE FROM users WHERE id IN (${ph})`).run(...createdUserIds);
    }
  }
}

runTests().catch((err) => {
  console.error('TEST FAILURE:', err);
  process.exit(1);
});
