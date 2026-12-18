const assert = require('assert');
const http = require('http');
const fs = require('fs');
const path = require('path');

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET =
  process.env.JWT_SECRET ||
  'test_jwt_secret_must_be_minimum_32_characters_long!';

const { chromium } = require('@playwright/test');
const db = require('../backend/database');
const {
  calculateWorkingHours,
  formatDurationHHMM,
  getKolkataDate
} = require('../backend/utils/time');
const attendanceController = require('../backend/controllers/attendanceController');
const reportController = require('../backend/controllers/reportController');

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

function startStaticDistServer() {
  const distDir = path.resolve(__dirname, '../frontend/dist');
  const mimeTypes = {
    '.html': 'text/html',
    '.js': 'application/javascript',
    '.css': 'text/css',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
    '.json': 'application/json'
  };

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
      const addr = server.address();
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

async function runTests() {
  console.log('='.repeat(78));
  console.log('CLE SOCIETY - TOTAL WORKING HOURS COLUMN VERIFICATION SUITE');
  console.log('='.repeat(78));

  // 1. Unit tests for calculateWorkingHours & formatDurationHHMM
  assert.strictEqual(formatDurationHHMM(0), '00:00');
  assert.strictEqual(formatDurationHHMM((8 * 60 + 30) * 60000), '08:30');
  assert.strictEqual(formatDurationHHMM((14 * 60 + 5) * 60000), '14:05');

  // Completed shift on same date
  const sameDay = calculateWorkingHours({
    date: '2026-12-06',
    punch_in_utc: '2026-12-06T03:30:00.000Z',
    punch_out_utc: '2026-12-06T12:00:00.000Z',
    punch_in_time: '9:00:00 AM',
    punch_out_time: '5:30:00 PM',
    status: 'present'
  });
  assert.strictEqual(sameDay.totalWorkingHours, '08:30');
  assert.strictEqual(sameDay.isOnDuty, false);

  // Completed shift crossing midnight (both UTC ISO and time-only fallback)
  const crossMidnightUtc = calculateWorkingHours({
    date: '2026-12-06',
    punch_in_utc: '2026-12-06T16:30:00.000Z', // 10:00 PM IST Dec 6
    punch_out_utc: '2026-12-07T00:45:00.000Z', // 06:15 AM IST Dec 7
    punch_in_time: '10:00:00 PM',
    punch_out_time: '6:15:00 AM',
    status: 'present'
  });
  assert.strictEqual(crossMidnightUtc.totalWorkingHours, '08:15');
  assert.strictEqual(crossMidnightUtc.isOnDuty, false);

  const crossMidnightFallback = calculateWorkingHours({
    date: '2026-12-06',
    punch_in_time: '10:00:00 PM',
    punch_out_time: '6:15:00 AM',
    status: 'present'
  });
  assert.strictEqual(crossMidnightFallback.totalWorkingHours, '08:15');

  // Active on-duty across midnight
  const openCrossMidnight = calculateWorkingHours(
    {
      date: '2026-12-06',
      punch_in_utc: '2026-12-06T17:30:00.000Z', // 11:00 PM IST Dec 6
      punch_in_time: '11:00:00 PM',
      punch_out_time: null,
      status: 'present'
    },
    new Date('2026-12-06T20:15:00.000Z') // 01:45 AM IST Dec 7
  );
  assert.strictEqual(openCrossMidnight.totalWorkingHours, '02:45');
  assert.strictEqual(openCrossMidnight.isOnDuty, true);

  // Absent & no-record cases
  assert.strictEqual(calculateWorkingHours(null).totalWorkingHours, '-');
  assert.strictEqual(calculateWorkingHours({ date: '2026-12-06', status: 'absent' }).totalWorkingHours, '-');
  console.log('[PASS] 1. Unit checks: HH:MM formatting, same-day, cross-midnight (UTC & fallback), open shift, absent = -');

  // 2. Verify schema migration 028
  const cols = db.prepare('PRAGMA table_info(attendance)').all();
  assert(cols.some((c) => c.name === 'total_working_hours'), 'attendance table must have total_working_hours column');
  console.log('[PASS] 2. Database schema verified: total_working_hours column exists cleanly');

  // 3. Database + Controller integration tests in test DB (punch-out persistence + daily report)
  const createdUserIds = [];
  const todayStr = getKolkataDate(new Date());
  const prevDateStr = '2026-12-05';

  const insertUser = db.prepare(`
    INSERT INTO users (name, phone, department, designation, employee_id, role, status)
    VALUES (?, ?, ?, ?, ?, 'staff', 'active')
  `);

  let browserSrv;
  try {
    // Clean any leftover TWH test users first
    db.prepare("DELETE FROM users WHERE employee_id LIKE 'EMP-TWH-%'").run();

    const uOnDutyId = insertUser.run('TWH OnDuty Staff', '9111000101', 'CS', 'Lecturer', 'EMP-TWH-1').lastInsertRowid;
    const uPunchedId = insertUser.run('TWH PunchedOut Staff', '9111000102', 'Math', 'Lecturer', 'EMP-TWH-2').lastInsertRowid;
    const uAbsentId = insertUser.run('TWH Absent Staff', '9111000103', 'Physics', 'Lecturer', 'EMP-TWH-3').lastInsertRowid;
    const uLeaveId = insertUser.run('TWH Leave Staff', '9111000104', 'Chem', 'Lecturer', 'EMP-TWH-4').lastInsertRowid;
    createdUserIds.push(uOnDutyId, uPunchedId, uAbsentId, uLeaveId);

    // Approved leave for uLeaveId (no attendance record)
    db.prepare(`
      INSERT INTO leaves (user_id, type, start_date, end_date, reason, status)
      VALUES (?, 'Casual Leave', ?, ?, 'Personal leave', 'approved')
    `).run(uLeaveId, todayStr, todayStr);

    // Seed On-Duty record (punched in 2h 15m ago)
    const twoHours15MinAgo = new Date(Date.now() - 135 * 60 * 1000);
    db.prepare(`
      INSERT INTO attendance (user_id, date, punch_in_time, punch_in_utc, location_lat, location_lng, is_late, role, distance, status)
      VALUES (?, ?, '09:00:00 AM', ?, 16.426026, 74.589250, 0, 'STAFF', 5, 'present')
    `).run(uOnDutyId, todayStr, twoHours15MinAgo.toISOString());

    // Seed uPunchedId punched in 3h 20m ago on todayStr, then perform REAL punch-out via attendanceController.punch!
    const threeHours20MinAgo = new Date(Date.now() - 200 * 60 * 1000);
    db.prepare(`
      INSERT INTO attendance (user_id, date, punch_in_time, punch_in_utc, location_lat, location_lng, is_late, role, distance, status)
      VALUES (?, ?, '08:40:00 AM', ?, 16.426026, 74.589250, 0, 'STAFF', 5, 'present')
    `).run(uPunchedId, todayStr, threeHours20MinAgo.toISOString());

    // Also seed cross-midnight completed record on prevDateStr for uOnDutyId (separate date calculation!)
    db.prepare(`
      INSERT INTO attendance (user_id, date, punch_in_time, punch_out_time, punch_in_utc, punch_out_utc, location_lat, location_lng, is_late, role, distance, status, total_working_hours)
      VALUES (?, ?, '10:00:00 PM', '06:30:00 AM', '2026-12-05T16:30:00.000Z', '2026-12-06T01:00:00.000Z', 16.426026, 74.589250, 0, 'STAFF', 5, 'present', '08:30')
    `).run(uOnDutyId, prevDateStr);

    // Punch out uPunchedId via real controller
    const punchOutRes = createMockRes();
    attendanceController.punch(
      { user: { id: uPunchedId, role: 'staff' }, body: { lat: 16.426026, lng: 74.589250 } },
      punchOutRes
    );
    assert.strictEqual(punchOutRes.getStatus(), 200);
    const punchedOutDb = db.prepare('SELECT total_working_hours, punch_out_utc FROM attendance WHERE user_id = ? AND date = ?').get(uPunchedId, todayStr);
    assert(punchedOutDb && punchedOutDb.total_working_hours, 'Punch-out must save total_working_hours in attendance table');
    assert(['03:19', '03:20'].includes(punchedOutDb.total_working_hours), `Expected ~03:20 saved, got ${punchedOutDb.total_working_hours}`);

    // Query daily report for todayStr (Admin view)
    const dailyTodayRes = createMockRes();
    reportController.getDailyReport({ user: { id: 155, role: 'admin' }, query: { date: todayStr } }, dailyTodayRes);
    assert.strictEqual(dailyTodayRes.getStatus(), 200);
    const todayData = dailyTodayRes.getData();
    assert(todayData.server_time_utc, 'Daily report must include server_time_utc');

    const rowOnDuty = todayData.report.find((r) => r.id === uOnDutyId);
    const rowPunched = todayData.report.find((r) => r.id === uPunchedId);
    const rowAbsent = todayData.report.find((r) => r.id === uAbsentId);
    const rowLeave = todayData.report.find((r) => r.id === uLeaveId);

    assert.strictEqual(rowOnDuty.is_on_duty, true);
    assert(['02:14', '02:15'].includes(rowOnDuty.total_working_hours), `On-duty hours expected ~02:15, got ${rowOnDuty.total_working_hours}`);
    assert(rowOnDuty.punch_in_utc, 'On-duty row must include punch_in_utc');

    assert.strictEqual(rowPunched.is_on_duty, false);
    assert.strictEqual(rowPunched.total_working_hours, punchedOutDb.total_working_hours);

    assert.strictEqual(rowAbsent.status, 'absent');
    assert.strictEqual(rowAbsent.total_working_hours, '-');

    assert.strictEqual(rowLeave.status, 'leave');
    assert.strictEqual(rowLeave.total_working_hours, '-');

    // Query daily report for prevDateStr -> verify per-date isolation!
    const dailyPrevRes = createMockRes();
    reportController.getDailyReport({ user: { id: 155, role: 'admin' }, query: { date: prevDateStr } }, dailyPrevRes);
    const prevRowOnDuty = dailyPrevRes.getData().report.find((r) => r.id === uOnDutyId);
    assert.strictEqual(prevRowOnDuty.total_working_hours, '08:30');
    assert.strictEqual(prevRowOnDuty.is_on_duty, false);
    console.log('[PASS] 3. Punch-out persistence & per-staff/per-date Daily Roll-Call backend calculations verified');

    // 4. Playwright Browser UI verification (column placement, live timer tick, absent/no-record, desktop/tablet/mobile responsiveness)
    browserSrv = await startStaticDistServer();
    const browser = await chromium.launch({ headless: true });

    try {
      const baseMs = Date.UTC(2026, 11, 6, 12, 0, 0); // 12:00:00Z
      const twoHoursBefore = new Date(baseMs - 120 * 60 * 1000).toISOString(); // 02:00 elapsed at baseMs

      const mockDailyPayload = (nowMs) => ({
        date: todayStr,
        server_time_utc: new Date(nowMs).toISOString(),
        summary: { totalStaff: 4, present: 2, absent: 1, late: 0, onTime: 2, onLeave: 1, onOD: 0 },
        report: [
          {
            id: 9001,
            name: 'Live Duty Lecturer',
            role: 'staff',
            status: 'present',
            punch_in: '10:00:00 AM',
            punch_out: '-',
            punch_in_utc: twoHoursBefore,
            punch_out_utc: null,
            is_on_duty: true,
            total_working_hours: formatDurationHHMM(nowMs - Date.parse(twoHoursBefore)),
            location: 'In: 16.4260, 74.5893',
            leave_reason: '-',
            od_purpose: '-'
          },
          {
            id: 9002,
            name: 'Completed Shift Lecturer',
            role: 'staff',
            status: 'present',
            punch_in: '09:00:00 AM',
            punch_out: '05:45:00 PM',
            punch_in_utc: '2026-12-06T03:30:00.000Z',
            punch_out_utc: '2026-12-06T12:15:00.000Z',
            is_on_duty: false,
            total_working_hours: '08:45',
            location: 'In: 16.4260, 74.5893 | Out: 16.4260, 74.5893',
            leave_reason: '-',
            od_purpose: '-'
          },
          {
            id: 9003,
            name: 'Absent Lecturer',
            role: 'staff',
            status: 'absent',
            punch_in: '-',
            punch_out: '-',
            punch_in_utc: null,
            punch_out_utc: null,
            is_on_duty: false,
            total_working_hours: '-',
            location: '-',
            leave_reason: '-',
            od_purpose: '-'
          },
          {
            id: 9004,
            name: 'Approved Leave Lecturer',
            role: 'staff',
            status: 'leave',
            punch_in: '-',
            punch_out: '-',
            punch_in_utc: null,
            punch_out_utc: null,
            is_on_duty: false,
            total_working_hours: '-',
            location: '-',
            leave_reason: 'Medical Leave',
            od_purpose: '-'
          }
        ]
      });

      const viewports = [
        { name: 'Desktop', width: 1366, height: 900 },
        { name: 'Tablet', width: 768, height: 1024 },
        { name: 'Mobile', width: 375, height: 812 }
      ];

      for (const vp of viewports) {
        const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
        const page = await context.newPage();

        // Install Playwright fake clock for deterministic time assertions across viewports
        await page.clock.install({ time: baseMs });

        await page.route('**/*', async (route) => {
          const u = new URL(route.request().url());
          if (!u.pathname.startsWith('/api/')) return route.continue();
          if (u.pathname.endsWith('/auth/verify-token')) {
            return route.fulfill({
              status: 200,
              contentType: 'application/json',
              body: JSON.stringify({ user: { id: 155, name: 'System Administrator', phone: '9448378417', role: 'admin' } })
            });
          }
          if (u.pathname.includes('/reports/daily')) {
            const currentClockMs = await page.evaluate(() => Date.now());
            return route.fulfill({
              status: 200,
              contentType: 'application/json',
              body: JSON.stringify(mockDailyPayload(currentClockMs))
            });
          }
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({}) });
        });

        await page.addInitScript(() => {
          localStorage.setItem('token', 'mock-admin-token');
        });

        await page.goto(`${browserSrv.url}/reports`, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('[data-testid="daily-working-hours-9001"]', { timeout: 10000 });

        // Verify exact column headers and ordering
        const headers = await page.$$eval('[data-testid="daily-attendance-table"] thead th', (ths) =>
          ths.map((th) => th.textContent.trim().toLowerCase())
        );
        assert.deepStrictEqual(headers, [
          'staff member',
          'status',
          'punch in',
          'punch out',
          'remarks / geofence',
          'total working hours'
        ]);

        // Verify initial row values
        assert.strictEqual(await page.locator('[data-testid="daily-working-hours-9001"]').innerText(), '02:00');
        assert.strictEqual(await page.locator('[data-testid="daily-working-hours-9002"]').innerText(), '08:45');
        assert.strictEqual(await page.locator('[data-testid="daily-working-hours-9003"]').innerText(), '-');
        assert.strictEqual(await page.locator('[data-testid="daily-working-hours-9004"]').innerText(), '-');

        // Verify Total Working Hours cell & header are rendered within DOM cleanly & page has no unintended page-wide overflow
        const layoutCheck = await page.evaluate(() => {
          const table = document.querySelector('[data-testid="daily-attendance-table"]');
          const lastTh = table.querySelector('thead th:last-child');
          const scrollParent = table.closest('.overflow-x-auto');
          return {
            headerText: lastTh?.textContent?.trim(),
            hasScrollWrapper: Boolean(scrollParent),
            docOverflowPx: document.documentElement.scrollWidth - window.innerWidth
          };
        });
        assert.strictEqual(layoutCheck.headerText, 'Total Working Hours');
        assert.strictEqual(layoutCheck.hasScrollWrapper, true);
        assert(layoutCheck.docOverflowPx <= 2, `${vp.name} viewport leaked horizontal page overflow: ${layoutCheck.docOverflowPx}px`);

        // Verify live automatic ticking on duty without page reload
        if (vp.name === 'Desktop') {
          await page.clock.runFor(65000); // advance 65 seconds (past 1-min tick and 10s interval)
          const updatedHours = await page.locator('[data-testid="daily-working-hours-9001"]').innerText();
          assert.strictEqual(updatedHours, '02:01', `Expected live working hours to auto-update to 02:01, got ${updatedHours}`);
        }

        await context.close();
        console.log(`[PASS] 4 (${vp.name} ${vp.width}x${vp.height}): Column order, values, responsiveness verified`);
      }
    } finally {
      await browser.close();
    }

    console.log('='.repeat(78));
    console.log('ALL TOTAL WORKING HOURS REQUIREMENTS VERIFIED SUCCESSFULLY!');
    console.log('='.repeat(78));
  } finally {
    for (const uid of createdUserIds) {
      try {
        db.prepare('DELETE FROM employee_locations WHERE user_id = ?').run(uid);
        db.prepare('DELETE FROM leaves WHERE user_id = ?').run(uid);
        db.prepare('DELETE FROM attendance WHERE user_id = ?').run(uid);
        db.prepare('DELETE FROM users WHERE id = ?').run(uid);
      } catch {}
    }
    if (browserSrv) await new Promise((r) => browserSrv.server.close(r));
  }
}

runTests().catch((err) => {
  console.error('[TEST FAILED]', err);
  process.exit(1);
});
