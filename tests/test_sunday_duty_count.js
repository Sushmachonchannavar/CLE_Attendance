const assert = require('assert');
const fs = require('fs');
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
const { getMonthlyWorkingDaysInfo, computeMonthlyStaffSummary } = require('../backend/utils/calendar');
const reportController = require('../backend/controllers/reportController');
const reportRoutes = require('../backend/routes/reportRoutes');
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

async function parseExportWorkbook(user, month, year) {
  const chunks = [];
  const mockRes = {
    headers: {},
    setHeader(k, v) {
      this.headers[k] = v;
    },
    write(chunk) {
      chunks.push(Buffer.from(chunk));
      return true;
    },
    end(chunk) {
      if (chunk) chunks.push(Buffer.from(chunk));
    },
    on() {},
    once() {},
    emit() {},
    removeListener() {},
    status(code) {
      return {
        json(err) {
          throw new Error(`Export failed HTTP ${code}: ${JSON.stringify(err)}`);
        }
      };
    }
  };
  await reportController.downloadMonthlyReport(
    { user, query: { month: String(month), year: String(year) } },
    mockRes
  );
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(Buffer.concat(chunks));
  return wb;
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

async function runTests() {
  console.log('='.repeat(78));
  console.log('CLE SOCIETY - SUNDAY DUTY COUNT MONTHLY AGGREGATES TEST SUITE');
  console.log('='.repeat(78));

  // Target past month: August 2025 (31 days; Sundays: Aug 3, 10, 17, 24, 31; Aug 15 Independence Day)
  // Working days = 31 - 5 Sundays - 1 holiday (Aug 15 Fri) = 25 (must stay 25 regardless of Sunday work!)
  const targetYear = 2025;
  const targetMonth = 8;

  const suffix = Date.now().toString().slice(-6);
  const phones = {
    zeroSunday: `98110${suffix.slice(-5)}`,
    oneSunday: `98220${suffix.slice(-5)}`,
    multiSunday: `98330${suffix.slice(-5)}`,
    otherInstSunday: `98440${suffix.slice(-5)}`,
    admin: `98550${suffix.slice(-5)}`
  };

  let createdIds = [];
  let serverObj = null;
  let browser = null;

  try {
    const insertUser = db.prepare(`
      INSERT INTO users (employee_id, name, phone, role, department, status, institute_id)
      VALUES (?, ?, ?, ?, ?, 'active', ?)
    `);

    const staff0Id = insertUser.run(`SD-0-${suffix}`, 'Sunday Zero Staff', phones.zeroSunday, 'staff', 'Mathematics', 1).lastInsertRowid;
    const staff1Id = insertUser.run(`SD-1-${suffix}`, 'Sunday One Staff', phones.oneSunday, 'staff', 'Physics', 1).lastInsertRowid;
    const staff3Id = insertUser.run(`SD-3-${suffix}`, 'Sunday Three Staff', phones.multiSunday, 'staff', 'Computer Science', 1).lastInsertRowid;
    const staffOtherInstId = insertUser.run(`SD-O-${suffix}`, 'Sunday HighSchool Staff', phones.otherInstSunday, 'staff', 'English', 2).lastInsertRowid;
    const adminId = insertUser.run(`SD-ADM-${suffix}`, 'Sunday Admin Tester', phones.admin, 'admin', 'Administration', 1).lastInsertRowid;
    createdIds = [staff0Id, staff1Id, staff3Id, staffOtherInstId, adminId];

    const insertAtt = db.prepare(`
      INSERT INTO attendance (
        user_id, date, punch_in_time, punch_in_utc, punch_out_time, punch_out_utc,
        location_lat, location_lng, status, role
      ) VALUES (?, ?, ?, ?, ?, ?, 16.426026, 74.58925, ?, 'STAFF')
    `);

    // Staff 0 (Inst 1): 2 completed weekday shifts + 1 incomplete Sunday (no punch_out) + 1 absent Sunday -> Sunday Duty Count MUST be 0
    insertAtt.run(staff0Id, '2025-08-04', '9:00:00 AM', '2025-08-04T03:30:00.000Z', '5:00:00 PM', '2025-08-04T11:30:00.000Z', 'present');
    insertAtt.run(staff0Id, '2025-08-05', '9:05:00 AM', '2025-08-05T03:35:00.000Z', '5:05:00 PM', '2025-08-05T11:35:00.000Z', 'present');
    insertAtt.run(staff0Id, '2025-08-03', '9:00:00 AM', '2025-08-03T03:30:00.000Z', null, null, 'present'); // Incomplete Sunday!
    insertAtt.run(staff0Id, '2025-08-10', '9:00:00 AM', '2025-08-10T03:30:00.000Z', '5:00:00 PM', '2025-08-10T11:30:00.000Z', 'absent'); // Absent Sunday!
    // Also a completed Sunday in July 2025 (2025-07-27) -> must NOT count for Aug 2025!
    insertAtt.run(staff0Id, '2025-07-27', '9:00:00 AM', '2025-07-27T03:30:00.000Z', '5:00:00 PM', '2025-07-27T11:30:00.000Z', 'present');

    // Staff 1 (Inst 1): 1 weekday shift + 1 completed Sunday shift (Aug 3) -> Sunday Duty Count MUST be 1
    insertAtt.run(staff1Id, '2025-08-04', '9:00:00 AM', '2025-08-04T03:30:00.000Z', '5:00:00 PM', '2025-08-04T11:30:00.000Z', 'present');
    insertAtt.run(staff1Id, '2025-08-03', '10:00:00 AM', '2025-08-03T04:30:00.000Z', '4:00:00 PM', '2025-08-03T10:30:00.000Z', 'present');

    // Staff 3 (Inst 1): 3 completed Sunday shifts (Aug 3, Aug 17, Aug 31; including a 'late' arrival with completed out) -> Sunday Duty Count MUST be 3
    insertAtt.run(staff3Id, '2025-08-03', '9:00:00 AM', '2025-08-03T03:30:00.000Z', '4:00:00 PM', '2025-08-03T10:30:00.000Z', 'present');
    insertAtt.run(staff3Id, '2025-08-17', '9:30:00 AM', '2025-08-17T04:00:00.000Z', '5:00:00 PM', '2025-08-17T11:30:00.000Z', 'late');
    insertAtt.run(staff3Id, '2025-08-31', '9:00:00 AM', '2025-08-31T03:30:00.000Z', '3:30:00 PM', '2025-08-31T10:00:00.000Z', 'present');

    // Staff Other Institute (Inst 2): 2 completed Sunday shifts (Aug 10, Aug 24)
    insertAtt.run(staffOtherInstId, '2025-08-10', '9:00:00 AM', '2025-08-10T03:30:00.000Z', '4:00:00 PM', '2025-08-10T10:30:00.000Z', 'present');
    insertAtt.run(staffOtherInstId, '2025-08-24', '9:00:00 AM', '2025-08-24T03:30:00.000Z', '4:00:00 PM', '2025-08-24T10:30:00.000Z', 'present');

    // 1. Direct backend calendar logic checks
    const calendarMeta = getMonthlyWorkingDaysInfo(targetYear, targetMonth, db);
    const augSummary = computeMonthlyStaffSummary(targetYear, targetMonth, db);
    assert.strictEqual(calendarMeta.sundaysCount, 5, 'Aug 2025 has 5 Sundays');
    assert.strictEqual(
      augSummary.totalWorkingDays,
      31 - augSummary.sundaysCount - augSummary.holidaysCount,
      'Aug 2025 Total Working Days must exclude all Sundays & non-Sunday holidays (Sundays not added)'
    );

    const row0 = augSummary.staffSummary.find((s) => s.id === staff0Id);
    const row1 = augSummary.staffSummary.find((s) => s.id === staff1Id);
    const row3 = augSummary.staffSummary.find((s) => s.id === staff3Id);
    const rowOther = augSummary.staffSummary.find((s) => s.id === staffOtherInstId);

    assert.strictEqual(row0.sundayDutyCount, 0, 'Incomplete/absent/cross-month Sunday records must yield 0');
    assert.strictEqual(row0.totalWorkingDays, augSummary.totalWorkingDays);
    assert.strictEqual(row1.sundayDutyCount, 1, '1 completed Sunday duty must yield 1');
    assert.strictEqual(row3.sundayDutyCount, 3, '3 completed Sunday duties must yield 3');
    assert.strictEqual(rowOther.sundayDutyCount, 2, '2 completed Sunday duties must yield 2');

    // Verify July 2025 shows 1 for Staff 0 and 0 for Staff 1 / Staff 3
    const julSummary = computeMonthlyStaffSummary(2025, 7, db);
    assert.strictEqual(julSummary.staffSummary.find((s) => s.id === staff0Id).sundayDutyCount, 1, 'July 2025 must show 1 for Staff 0');
    assert.strictEqual(julSummary.staffSummary.find((s) => s.id === staff1Id).sundayDutyCount, 0, 'July 2025 must show 0 for Staff 1');
    console.log('[PASS] 1. Calendar computation: 0, 1, 2, 3 Sunday duties, incomplete/absent exclusions, month scoping');

    // 2. Controller API checks: Admin (all institutes) & Principal (strict institute scoping)
    const adminRes = createMockRes();
    reportController.getMonthlySummary(
      { user: { id: adminId, role: 'admin' }, query: { month: String(targetMonth), year: String(targetYear) } },
      adminRes
    );
    assert.strictEqual(adminRes.getStatus(), 200);
    assert.strictEqual(adminRes.getData().staffSummary.find((s) => s.id === staff3Id).sundayDutyCount, 3);
    assert.strictEqual(adminRes.getData().staffSummary.find((s) => s.id === staffOtherInstId).sundayDutyCount, 2);

    const prinInst1Res = createMockRes();
    reportController.getMonthlySummary(
      { user: { id: 2, role: 'hoi', instituteId: 1 }, query: { month: String(targetMonth), year: String(targetYear) } },
      prinInst1Res
    );
    assert.strictEqual(prinInst1Res.getStatus(), 200);
    assert.strictEqual(prinInst1Res.getData().staffSummary.find((s) => s.id === staff1Id).sundayDutyCount, 1);
    assert.strictEqual(
      prinInst1Res.getData().staffSummary.find((s) => s.id === staffOtherInstId),
      undefined,
      'Principal (Institute 1) must not receive Institute 2 staff records'
    );

    const prinInst2Res = createMockRes();
    reportController.getMonthlySummary(
      { user: { id: 2, role: 'hoi', instituteId: 2 }, query: { month: String(targetMonth), year: String(targetYear) } },
      prinInst2Res
    );
    assert.strictEqual(prinInst2Res.getData().staffSummary.find((s) => s.id === staffOtherInstId).sundayDutyCount, 2);
    assert.strictEqual(prinInst2Res.getData().staffSummary.find((s) => s.id === staff3Id), undefined);
    console.log('[PASS] 2. API controller returns accurate counts for Admin & institute-isolated Principal');

    // 3. Excel Export verification (Admin & Principal)
    const adminWb = await parseExportWorkbook({ id: adminId, role: 'admin' }, targetMonth, targetYear);
    const adminSheet = adminWb.getWorksheet('Monthly Summary');
    const adminRows = [];
    adminSheet.eachRow((r) => adminRows.push(r.values.slice(1)));

    const headerRow = adminRows.find((r) => r[0] === 'Staff Member');
    assert.deepStrictEqual(
      headerRow,
      ['Staff Member', 'Total Working Days', 'Actual Present Days', 'Absent Days', 'Sunday Duty Count'],
      'Excel header columns must match exact specified order'
    );

    const xlsStaff0 = adminRows.find((r) => r[0] === 'Sunday Zero Staff');
    const xlsStaff1 = adminRows.find((r) => r[0] === 'Sunday One Staff');
    const xlsStaff3 = adminRows.find((r) => r[0] === 'Sunday Three Staff');
    assert.strictEqual(xlsStaff0[4], 0);
    assert.strictEqual(xlsStaff1[4], 1);
    assert.strictEqual(xlsStaff3[4], 3);

    const prin1Wb = await parseExportWorkbook({ id: 2, role: 'hoi', instituteId: 1 }, targetMonth, targetYear);
    const prin1Rows = [];
    prin1Wb.getWorksheet('Monthly Summary').eachRow((r) => prin1Rows.push(r.values.slice(1)));
    assert.strictEqual(prin1Rows.find((r) => r[0] === 'Sunday HighSchool Staff'), undefined, 'Principal Inst 1 Excel must exclude Inst 2 staff');
    console.log('[PASS] 3. Excel export includes Sunday Duty Count column & respects Principal institute scope');

    // 4. Playwright UI verification (Admin & Principal, reload persistence, Responsive Desktop & Mobile)
    serverObj = await startTestServer();
    browser = await chromium.launch({ headless: true });

    const adminToken = jwt.sign({ id: adminId, role: 'admin' }, process.env.JWT_SECRET, { expiresIn: '1d' });
    const prin1Token = jwt.sign({ id: 2, role: 'hoi', instituteId: 1 }, process.env.JWT_SECRET, { expiresIn: '1d' });

    const attachApiProxy = async (p) => {
      await p.route('**/api/**', async (route) => {
        const u = new URL(route.request().url());
        const target = `${serverObj.url}${u.pathname}${u.search}`;
        const headers = { ...route.request().headers() };
        delete headers.host;
        const fetchRes = await fetch(target, {
          method: route.request().method(),
          headers,
          body: ['GET', 'HEAD'].includes(route.request().method()) ? undefined : route.request().postData()
        });
        const body = Buffer.from(await fetchRes.arrayBuffer());
        await route.fulfill({
          status: fetchRes.status,
          contentType: fetchRes.headers.get('content-type') || 'application/json',
          body
        });
      });
    };

    // Admin Desktop & Mobile check
    for (const vp of [
      { name: 'Desktop', width: 1366, height: 900 },
      { name: 'Mobile', width: 390, height: 844 }
    ]) {
      const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
      const page = await ctx.newPage();
      await attachApiProxy(page);
      await page.addInitScript(({ token, user }) => {
        localStorage.setItem('token', token);
        localStorage.setItem('user', JSON.stringify(user));
      }, {
        token: adminToken,
        user: { id: adminId, name: 'Sunday Admin Tester', role: 'admin' }
      });

      await page.goto(`${serverObj.url}/reports`, { waitUntil: 'networkidle' });
      await page.getByRole('button', { name: 'Monthly Aggregates' }).click();
      await page.getByTestId('monthly-attendance-table').waitFor({ state: 'visible' });

      await page.locator('#report-month').fill(String(targetMonth));
      await page.locator('#report-year').fill(String(targetYear));
      await page.waitForSelector(`[data-testid="monthly-sunday-duty-${staff3Id}"]`, { timeout: 10000 });

      const headers = await page.$$eval('[data-testid="monthly-attendance-table"] thead th', (ths) =>
        ths.map((th) => th.textContent.trim())
      );
      assert.deepStrictEqual(
        headers,
        ['Staff Member', 'Total Working Days', 'Actual Present Days', 'Absent Days', 'Sunday Duty Count'],
        `[${vp.name}] Header columns mismatch`
      );

      assert.strictEqual(await page.locator(`[data-testid="monthly-sunday-duty-${staff0Id}"]`).innerText(), '0');
      assert.strictEqual(await page.locator(`[data-testid="monthly-sunday-duty-${staff1Id}"]`).innerText(), '1');
      assert.strictEqual(await page.locator(`[data-testid="monthly-sunday-duty-${staff3Id}"]`).innerText(), '3');
      assert.strictEqual(await page.locator(`[data-testid="monthly-sunday-duty-${staffOtherInstId}"]`).innerText(), '2');

      const docOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert(docOverflow <= 2, `[${vp.name}] Page overflowed horizontally by ${docOverflow}px`);

      if (vp.name === 'Desktop') {
        // Reload and re-verify persistence from backend DB
        await page.reload({ waitUntil: 'networkidle' });
        await page.getByRole('button', { name: 'Monthly Aggregates' }).click();
        await page.locator('#report-month').fill(String(targetMonth));
        await page.locator('#report-year').fill(String(targetYear));
        await page.waitForSelector(`[data-testid="monthly-sunday-duty-${staff3Id}"]`, { timeout: 10000 });
        assert.strictEqual(await page.locator(`[data-testid="monthly-sunday-duty-${staff3Id}"]`).innerText(), '3');
      }

      await ctx.close();
      console.log(`[PASS] 4 (${vp.name}): Admin Monthly Aggregates renders all 5 columns cleanly & persists across refresh`);
    }

    // Principal Institute 1 re-login & isolation check
    const prinCtx = await browser.newContext({ viewport: { width: 1366, height: 900 } });
    const prinPage = await prinCtx.newPage();
    await attachApiProxy(prinPage);
    await prinPage.addInitScript(({ token, user }) => {
      localStorage.setItem('token', token);
      localStorage.setItem('user', JSON.stringify(user));
    }, {
      token: prin1Token,
      user: { id: 2, name: 'Principal', role: 'hoi', instituteId: 1 }
    });

    await prinPage.goto(`${serverObj.url}/reports`, { waitUntil: 'networkidle' });
    await prinPage.getByRole('button', { name: 'Monthly Aggregates' }).click();
    await prinPage.locator('#report-month').fill(String(targetMonth));
    await prinPage.locator('#report-year').fill(String(targetYear));
    await prinPage.waitForSelector(`[data-testid="monthly-sunday-duty-${staff3Id}"]`, { timeout: 10000 });

    assert.strictEqual(await prinPage.locator(`[data-testid="monthly-sunday-duty-${staff0Id}"]`).innerText(), '0');
    assert.strictEqual(await prinPage.locator(`[data-testid="monthly-sunday-duty-${staff1Id}"]`).innerText(), '1');
    assert.strictEqual(await prinPage.locator(`[data-testid="monthly-sunday-duty-${staff3Id}"]`).innerText(), '3');
    assert.strictEqual(await prinPage.locator(`[data-testid="monthly-sunday-duty-${staffOtherInstId}"]`).count(), 0, 'Principal Inst 1 UI must not show Inst 2 staff');
    await prinCtx.close();
    console.log('[PASS] 5. Principal UI shows Sunday Duty Count scoped strictly to assigned institution');

    console.log('='.repeat(78));
    console.log('ALL SUNDAY DUTY COUNT TESTS PASSED!');
    console.log('='.repeat(78));
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (serverObj) serverObj.server.close();
    if (createdIds.length > 0) {
      const placeholders = createdIds.map(() => '?').join(',');
      db.prepare(`DELETE FROM attendance WHERE user_id IN (${placeholders})`).run(...createdIds);
      db.prepare(`DELETE FROM users WHERE id IN (${placeholders})`).run(...createdIds);
    }
  }
}

runTests().catch((err) => {
  console.error('TEST FAILURE:', err);
  process.exit(1);
});
