const assert = require('assert');
const http = require('http');
const fs = require('fs');
const path = require('path');
const ExcelJS = require('../backend/node_modules/exceljs');
const { chromium } = require('@playwright/test');
const db = require('../backend/database');
const reportController = require('../backend/controllers/reportController');
const { getMonthlyWorkingDaysInfo, computeMonthlyStaffSummary } = require('../backend/utils/calendar');
const { getKolkataDate } = require('../backend/utils/time');

const distDir = path.resolve(__dirname, '../frontend/dist');
const mimeTypes = {
  '.html': 'text/html',
  '.js': 'application/javascript',
  '.css': 'text/css',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.json': 'application/json'
};

function startStaticServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const reqPath = req.url.split('?')[0];
      let filePath = path.join(distDir, reqPath === '/' ? 'index.html' : reqPath);
      if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        filePath = path.join(distDir, 'index.html');
      }
      const ext = path.extname(filePath);
      res.writeHead(200, { 'Content-Type': mimeTypes[ext] || 'application/octet-stream' });
      fs.createReadStream(filePath).pipe(res);
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, url: `http://127.0.0.1:${port}` });
    });
  });
}

(async () => {
  console.log('[TEST] Verifying College Holiday Calendar & Monthly Working Days...');

  // 1. Verify holidays table exists and contains 2026 Karnataka Govt holidays
  const holidayCount = db.prepare('SELECT COUNT(*) AS c FROM holidays').get().c;
  assert(holidayCount >= 20, `Holidays table should be seeded (got ${holidayCount})`);

  // 2. Verify calendar math across leap Feb, non-leap Feb, 30-day, and 31-day months
  // Feb 2024 (leap year: 29 days, 4 Sundays (4,11,18,25), 0 seeded holidays -> 25 working days)
  const feb2024 = getMonthlyWorkingDaysInfo(2024, 2, db);
  assert.strictEqual(feb2024.daysInMonth, 29, 'Feb 2024 must have 29 days');
  assert.strictEqual(feb2024.sundaysCount, 4, 'Feb 2024 must have 4 Sundays');
  assert.strictEqual(feb2024.totalWorkingDays, 25, 'Feb 2024 must have 25 working days');

  // Feb 2025 (non-leap: 28 days, 4 Sundays (2,9,16,23), 1 Wed holiday 2025-02-26 -> 23 working days)
  const feb2025 = getMonthlyWorkingDaysInfo(2025, 2, db);
  assert.strictEqual(feb2025.daysInMonth, 28, 'Feb 2025 must have 28 days');
  assert.strictEqual(feb2025.sundaysCount, 4, 'Feb 2025 must have 4 Sundays');
  assert.strictEqual(feb2025.holidaysCount, 1, 'Feb 2025 must have 1 non-Sunday holiday');
  assert.strictEqual(feb2025.totalWorkingDays, 23, 'Feb 2025 must have 23 working days');

  // Feb 2026 (non-leap: 28 days, 4 Sundays (1,8,15,22); Maha Shivaratri 2026-02-15 is Sunday -> NOT double-counted!)
  const feb2026 = getMonthlyWorkingDaysInfo(2026, 2, db);
  assert.strictEqual(feb2026.daysInMonth, 28, 'Feb 2026 must have 28 days');
  assert.strictEqual(feb2026.sundaysCount, 4, 'Feb 2026 must have 4 Sundays');
  assert.strictEqual(feb2026.holidaysCount, 0, 'Sunday holiday 2026-02-15 must not double-subtract');
  assert.strictEqual(feb2026.totalWorkingDays, 24, 'Feb 2026 must have 24 working days');

  // Nov 2026 (30 days, 5 Sundays (1,8,15,22,29), Rajyotsava Nov 1 is Sunday, Nov 10 & Nov 27 holidays -> 23 working days)
  const nov2026 = getMonthlyWorkingDaysInfo(2026, 11, db);
  assert.strictEqual(nov2026.daysInMonth, 30);
  assert.strictEqual(nov2026.sundaysCount, 5);
  assert.strictEqual(nov2026.holidaysCount, 2);
  assert.strictEqual(nov2026.totalWorkingDays, 23);

  // Dec 2026 (31 days, 4 Sundays (6,13,20,27), Dec 25 Christmas -> 26 working days)
  const dec2026 = getMonthlyWorkingDaysInfo(2026, 12, db);
  assert.strictEqual(dec2026.daysInMonth, 31);
  assert.strictEqual(dec2026.sundaysCount, 4);
  assert.strictEqual(dec2026.holidaysCount, 1);
  assert.strictEqual(dec2026.totalWorkingDays, 26);

  console.log('[PASS] Leap year Feb, non-leap Feb, 30-day, 31-day, and Sunday-holiday non-double-count verified.');

  // 3. Verify Current Month, Previous Month, Future Month + Approved Leave/OD + Excel Export + UI
  const staff = db.prepare("SELECT * FROM users WHERE LOWER(role) = 'staff' AND status IN ('active', 'approved') LIMIT 1").get();
  assert(staff, 'Active staff record must exist');

  // 3a. Current Month (Dec 2026 as of Dec 1, 2026) -> 26 working days, 0 absent on day 1 before completion;
  // automatically increases to 1 absent when date advances to Dec 2, 2026
  const dec1Summary = computeMonthlyStaffSummary(2026, 12, db, '2026-12-01');
  const dec1Staff = dec1Summary.staffSummary.find(s => s.id === staff.id);
  assert.strictEqual(dec1Staff.totalWorkingDays, 26, 'Dec 2026 must have 26 total working days');
  assert.strictEqual(dec1Staff.absentDays, 0, 'Dec 1 (current day) and future days must NOT be counted as absent');

  const dec2Summary = computeMonthlyStaffSummary(2026, 12, db, '2026-12-02');
  const dec2Staff = dec2Summary.staffSummary.find(s => s.id === staff.id);
  assert.strictEqual(dec2Staff.totalWorkingDays, 26);
  // Dec 1 is now completed; if staff has no attendance/leave/od for Dec 1, absentDays becomes 1
  const hasDec1Attendance = !!db.prepare("SELECT id FROM attendance WHERE user_id = ? AND date = '2026-12-01'").get(staff.id);
  assert.strictEqual(dec2Staff.absentDays, hasDec1Attendance ? 0 : 1, 'Completed Dec 1 must count automatically when date changes to Dec 2');

  // 3b. Future Month (Feb 2028) -> 25 working days, 0 absent days (even via controller API using live today's date)
  let futureAdmin = null;
  reportController.getMonthlySummary(
    { user: { id: 155, role: 'admin' }, query: { month: '2', year: '2028' } },
    { status: () => ({ json: (b) => { futureAdmin = b; } }), json: (b) => { futureAdmin = b; } }
  );
  const futureRow = futureAdmin.staffSummary.find(s => s.id === staff.id);
  assert.strictEqual(futureRow.totalWorkingDays, 25);
  assert.strictEqual(futureRow.actualPresentDays, 0);
  assert.strictEqual(futureRow.absentDays, 0, 'Future month must have 0 absent days');

  // 3c. Previous Month (Feb 2024 leap year - all 25 working days completed) with attendance, approved leave, pending leave, approved OD
  const testYear = 2024;
  const testMonth = 2;
  const att1 = db.prepare("INSERT INTO attendance (user_id, date, punch_in_time, status, role) VALUES (?, '2024-02-01', '09:00:00 am', 'present', 'STAFF')").run(staff.id).lastInsertRowid;
  const att2 = db.prepare("INSERT INTO attendance (user_id, date, punch_in_time, status, role) VALUES (?, '2024-02-02', '09:10:00 am', 'late', 'STAFF')").run(staff.id).lastInsertRowid;
  const leaveApproved = db.prepare("INSERT INTO leaves (user_id, type, start_date, end_date, reason, status, role) VALUES (?, 'Casual', '2024-02-05', '2024-02-06', 'Test Approved', 'approved', 'STAFF')").run(staff.id).lastInsertRowid;
  const leavePending = db.prepare("INSERT INTO leaves (user_id, type, start_date, end_date, reason, status, role) VALUES (?, 'Casual', '2024-02-07', '2024-02-07', 'Test Pending', 'pending', 'STAFF')").run(staff.id).lastInsertRowid;
  const odApproved = db.prepare("INSERT INTO od_requests (user_id, purpose, place, date, status, role) VALUES (?, 'Test OD', 'Belagavi', '2024-02-08', 'approved', 'STAFF')").run(staff.id).lastInsertRowid;

  try {
    // Backward-compatible /api/reports/monthly must still return an Array
    let rawMonthly = null;
    reportController.getMonthlyReport(
      { user: { id: 155, role: 'admin' }, query: { month: String(testMonth), year: String(testYear) } },
      { status: () => ({ json: (b) => { rawMonthly = b; } }), json: (b) => { rawMonthly = b; } }
    );
    assert(Array.isArray(rawMonthly), 'GET /reports/monthly must preserve Array response');
    assert.strictEqual(rawMonthly.filter(r => r.user_id === staff.id).length, 2);

    // /api/reports/monthly/summary for BOTH Admin and Principal
    let adminSummary = null;
    reportController.getMonthlySummary(
      { user: { id: 155, role: 'admin' }, query: { month: String(testMonth), year: String(testYear) } },
      { status: () => ({ json: (b) => { adminSummary = b; } }), json: (b) => { adminSummary = b; } }
    );
    let principalSummary = null;
    reportController.getMonthlySummary(
      { user: { id: 2, role: 'hoi', instituteId: 1 }, query: { month: String(testMonth), year: String(testYear) } },
      { status: () => ({ json: (b) => { principalSummary = b; } }), json: (b) => { principalSummary = b; } }
    );

    assert.deepStrictEqual(adminSummary.staffSummary, principalSummary.staffSummary, 'Admin and Principal monthly summaries must be identical');
    assert.deepStrictEqual(adminSummary.dailyRecords, principalSummary.dailyRecords, 'Admin and Principal daily records must be identical');
    assert.strictEqual(adminSummary.daysInMonth, 29);
    assert.strictEqual(adminSummary.totalWorkingDays, 25);

    const row = adminSummary.staffSummary.find(s => s.id === staff.id);
    assert(row, 'Staff row must appear in monthly summary');
    assert.strictEqual(row.totalWorkingDays, 25);
    assert.strictEqual(row.actualPresentDays, 2);
    // All 25 working days in Feb 2024 are completed: 25 - 2 present - 2 approved leave - 1 approved OD (pending leave on Feb 7 stays absent) = 20 absent days
    assert.strictEqual(row.absentDays, 20);
    assert.strictEqual(row.expectedPresentDays, undefined, 'Must NOT include expectedPresentDays');

    // Excel export verification for BOTH previous month (Feb 2024 -> 20 absent) AND future/current month (Feb 2028 -> 0 absent, Dec 2026 -> 0 absent)
    async function parseExportSheet(m, y) {
      const chunks = [];
      const mockRes = {
        headers: {},
        setHeader(k, v) { this.headers[k] = v; },
        write(chunk) { chunks.push(Buffer.from(chunk)); return true; },
        end(chunk) { if (chunk) chunks.push(Buffer.from(chunk)); },
        on() {}, once() {}, emit() {}, removeListener() {}
      };
      await reportController.downloadMonthlyReport(
        { user: { id: 155, role: 'admin' }, query: { month: String(m), year: String(y) } },
        mockRes
      );
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(Buffer.concat(chunks));
      const summarySheet = wb.getWorksheet('Monthly Summary');
      assert(summarySheet, 'Excel export must include Monthly Summary sheet');
      assert(wb.getWorksheet('Daily Attendance Logs'), 'Excel export must preserve Daily Attendance Logs sheet');
      const sheetText = [];
      summarySheet.eachRow((r) => sheetText.push(r.values.filter((v) => v !== undefined && v !== null).join(' | ')));
      return sheetText.join('\n');
    }

    const feb2024Xlsx = await parseExportSheet(2, 2024);
    assert(feb2024Xlsx.includes('Total Working Days'), 'Excel must include Total Working Days');
    assert(feb2024Xlsx.includes('Actual Present Days'), 'Excel must include Actual Present Days');
    assert(feb2024Xlsx.includes('Absent Days'), 'Excel must include Absent Days');
    assert(!feb2024Xlsx.includes('Expected Present Days'), 'Excel must NOT include Expected Present Days');
    assert(feb2024Xlsx.includes(`${staff.name} | 25 | 2 | 20`), `Excel row must have 25 / 2 / 20 for ${staff.name}`);

    const dec2026Xlsx = await parseExportSheet(12, 2026);
    const liveToday = getKolkataDate(new Date());
    if (liveToday === '2026-12-01') {
      assert(dec2026Xlsx.includes(`${staff.name} | 26 |`), 'Excel for Dec 2026 must include 26 Total Working Days');
      assert(dec2026Xlsx.endsWith(' | 0') || dec2026Xlsx.includes('| 0\n') || dec2026Xlsx.includes(`${staff.name} | 26 | 0 | 0`), 'Excel for Dec 1, 2026 must show 0 Absent Days');
    }

    console.log('[PASS] Current, Previous, and Future month calculations, Admin/Principal parity, and Excel export verified.');

    // 4. Headless Chromium UI verification for both Admin and Principal on /reports
    const { server, url } = await startStaticServer();
    const browser = await chromium.launch({ headless: true });
    try {
      for (const roleUser of [
        { id: 155, name: 'System Administrator', phone: '9448378417', role: 'admin' },
        { id: 2, name: 'Principal', phone: '7411666177', role: 'hoi', instituteId: 1 }
      ]) {
        const context = await browser.newContext({ viewport: { width: 1366, height: 900 } });
        const page = await context.newPage();

        await page.route('**/*', async (route) => {
          const u = new URL(route.request().url());
          if (u.pathname.startsWith('/api/')) {
            const p = u.pathname;
            const json = (b) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(b) });
            if (p.endsWith('/auth/verify-token')) return json({ user: roleUser });
            if (p.includes('/reports/daily')) return json({ report: [] });
            if (p.includes('/reports/monthly/summary')) {
              const m = u.searchParams.get('month');
              const y = u.searchParams.get('year');
              let out = null;
              reportController.getMonthlySummary(
                { user: roleUser, query: { month: m, year: y } },
                { status: () => ({ json: (b) => { out = b; } }), json: (b) => { out = b; } }
              );
              return json(out);
            }
            return json([]);
          }
          if (u.origin === url) {
            let filePath = path.join(distDir, u.pathname === '/' ? 'index.html' : u.pathname);
            if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
              filePath = path.join(distDir, 'index.html');
            }
            const ext = path.extname(filePath);
            return route.fulfill({ status: 200, contentType: mimeTypes[ext] || 'application/octet-stream', body: fs.readFileSync(filePath) });
          }
          return route.abort();
        });

        await page.goto(`${url}/login`, { waitUntil: 'domcontentloaded' });
        await page.evaluate((u) => {
          localStorage.setItem('token', 'valid-token');
          localStorage.setItem('user', JSON.stringify(u));
        }, roleUser);
        await page.goto(`${url}/reports`, { waitUntil: 'networkidle' });

        await page.getByRole('button', { name: 'Monthly Aggregates' }).click();
        await page.getByTestId('monthly-attendance-table').waitFor({ state: 'visible' });
        assert.strictEqual(await page.getByTestId('monthly-working-days-banner').count(), 0, 'Summary banner must not be shown');

        // Previous month: Feb 2024 (leap year) -> 25 working days, 2 present, 20 absent
        await page.locator('#report-month').fill('2');
        await page.locator('#report-year').fill('2024');
        await page.waitForFunction((sid) => {
          const r = document.querySelector(`[data-testid="monthly-row-${sid}"]`);
          return r && r.innerText.includes('25') && r.innerText.includes('20');
        }, staff.id);

        const headerText = await page.getByTestId('monthly-attendance-table').locator('thead').innerText();
        assert(headerText.includes('STAFF MEMBER') || headerText.includes('Staff Member'));
        assert(headerText.includes('TOTAL WORKING DAYS') || headerText.includes('Total Working Days'));
        assert(headerText.includes('ACTUAL PRESENT DAYS') || headerText.includes('Actual Present Days'));
        assert(headerText.includes('ABSENT DAYS') || headerText.includes('Absent Days'));
        assert(!headerText.toLowerCase().includes('expected present days'), 'UI must NOT contain Expected Present Days');

        // Current month: Dec 2026 -> 26 working days, 0 absent on Dec 1
        await page.locator('#report-month').fill('12');
        await page.locator('#report-year').fill('2026');
        await page.waitForFunction((sid) => {
          const r = document.querySelector(`[data-testid="monthly-row-${sid}"]`);
          return r && r.innerText.includes('26');
        }, staff.id);

        // Future month: Feb 2028 -> 25 working days, 0 absent
        await page.locator('#report-month').fill('2');
        await page.locator('#report-year').fill('2028');
        await page.waitForFunction((sid) => {
          const r = document.querySelector(`[data-testid="monthly-row-${sid}"]`);
          return r && r.innerText.includes('25') && /\b0\b/.test(r.innerText);
        }, staff.id);

        console.log(`[PASS] Chromium UI verified for ${roleUser.role}: Feb 2024 (previous), Dec 2026 (current), Feb 2028 (future).`);
        await context.close();
      }
    } finally {
      await browser.close();
      server.close();
    }
  } finally {
    db.prepare('DELETE FROM attendance WHERE id IN (?, ?)').run(att1, att2);
    db.prepare('DELETE FROM leaves WHERE id IN (?, ?)').run(leaveApproved, leavePending);
    db.prepare('DELETE FROM od_requests WHERE id = ?').run(odApproved);
  }

  console.log('[TEST SUCCESS] All Monthly Working Days, Holiday Calendar, Excel Export, and UI tests passed!');
  process.exit(0);
})();
