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
const { chromium } = require('@playwright/test');
const db = require('../backend/database');
const {
  getKolkataDate,
  getKolkataTimeString,
  resolveSavedPunchTimeDisplay,
  normalizeAttendanceRecord
} = require('../backend/utils/time');
const attendanceController = require('../backend/controllers/attendanceController');
const reportController = require('../backend/controllers/reportController');
const attendanceRoutes = require('../backend/routes/attendanceRoutes');
const reportRoutes = require('../backend/routes/reportRoutes');
const authRoutes = require('../backend/routes/authRoutes');
const requestRoutes = require('../backend/routes/requestRoutes');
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
    cookie() {
      return this;
    },
    getStatus: () => statusCode,
    getData: () => responseData
  };
}

function startTestServer() {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());

  // Mock auth endpoint for logout/re-login browser flow without needing external SMS
  app.post('/api/test-login', (req, res) => {
    const user = db.prepare('SELECT * FROM users WHERE phone = ?').get(req.body.phone);
    if (!user) return res.status(404).json({ error: 'User not found' });
    const token = jwt.sign(
      { id: user.id, role: user.role, employeeId: user.employee_id },
      process.env.JWT_SECRET,
      { expiresIn: '1d' }
    );
    res.json({ token, user });
  });

  app.use('/api/auth', authRoutes);
  app.use('/api/attendance', attendanceRoutes);
  app.use('/api/requests', requestRoutes);
  app.use('/api/reports', reportRoutes);
  app.get('/api/staff-count', auth, roleMiddleware(['admin', 'hoi', 'principal']), reportController.getStaffCount);
  app.get('/api/staff', auth, roleMiddleware(['admin', 'hoi', 'principal']), reportController.getStaffList);
  app.post('/api/employee/location', auth, attendanceController.updateLocation);
  app.get('/api/admin/employee-locations', auth, roleMiddleware(['admin', 'hoi', 'principal']), attendanceController.getEmployeeLocations);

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
  console.log('CLE SOCIETY - PUNCH-OUT TIMESTAMP PERMANENCE & DISPLAY TEST SUITE');
  console.log('='.repeat(78));

  // 1. Unit tests for canonical IST formatter (never dependent on client/system current time)
  const utc530pm = '2026-12-08T12:00:00.000Z'; // 12:00 UTC === 17:30 IST (5:30:00 PM)
  assert.strictEqual(
    resolveSavedPunchTimeDisplay({ utcTimestamp: utc530pm, timeString: '18:58:00' }),
    '5:30:00 PM',
    'resolveSavedPunchTimeDisplay must format authoritative UTC in IST (5:30:00 PM)'
  );
  assert.strictEqual(
    resolveSavedPunchTimeDisplay({ utcTimestamp: null, timeString: '5:30:00 PM' }),
    '5:30:00 PM',
    'Legacy rows without punch_out_utc must retain stored punch_out_time'
  );
  assert.strictEqual(
    resolveSavedPunchTimeDisplay({ utcTimestamp: null, timeString: null, fallback: '-' }),
    '-',
    'Empty timestamps must return fallback rather than current clock'
  );
  const normalized = normalizeAttendanceRecord({
    id: 1,
    punch_in_utc: '2026-12-08T03:30:00.000Z',
    punch_in_time: '09:00:00',
    punch_out_utc: utc530pm,
    punch_out_time: '18:58:00'
  });
  assert.strictEqual(normalized.punch_in_time, '9:00:00 AM');
  assert.strictEqual(normalized.punch_out_time, '5:30:00 PM');
  console.log('[PASS] Unit checks for IST timestamp normalization (never using system current time)');

  const today = getKolkataDate();
  const suffix = Date.now().toString().slice(-6);
  const phones = {
    manual: `97110${suffix.slice(-5)}`,
    auto: `97220${suffix.slice(-5)}`,
    seeded530: `97330${suffix.slice(-5)}`,
    admin: `97440${suffix.slice(-5)}`
  };

  let createdIds = [];
  let serverObj = null;
  let browser = null;

  try {
    const inst = db.prepare('SELECT id FROM institutes LIMIT 1').get();
    const instId = inst ? inst.id : 1;

    const insertUser = db.prepare(`
      INSERT INTO users (employee_id, name, phone, role, department, status, institute_id)
      VALUES (?, ?, ?, ?, ?, 'active', ?)
    `);

    const manualUserId = insertUser.run(`PO-MAN-${suffix}`, 'PunchOut Manual Tester', phones.manual, 'staff', 'Computer Science', instId).lastInsertRowid;
    const autoUserId = insertUser.run(`PO-AUTO-${suffix}`, 'PunchOut Auto Tester', phones.auto, 'staff', 'Physics', instId).lastInsertRowid;
    const seededUserId = insertUser.run(`PO-530-${suffix}`, 'PunchOut 530PM Tester', phones.seeded530, 'staff', 'Mathematics', instId).lastInsertRowid;
    const adminUserId = insertUser.run(`PO-ADM-${suffix}`, 'PunchOut Admin Tester', phones.admin, 'admin', 'Administration', instId).lastInsertRowid;
    createdIds = [manualUserId, autoUserId, seededUserId, adminUserId];

    // 2. Backend API test: Manual Punch-In -> Punch-Out -> Duplicate / Overwrite Rejection (409)
    const manualUser = { id: manualUserId, role: 'staff', employeeId: `PO-MAN-${suffix}`, phone: phones.manual };
    const punchInRes = createMockRes();
    attendanceController.punch({ user: manualUser, body: { lat: 16.426026, lng: 74.58925, accuracy: 10 } }, punchInRes);
    assert.strictEqual(punchInRes.getStatus(), 200, 'Manual punch-in should succeed');

    const punchOutRes = createMockRes();
    attendanceController.punch({ user: manualUser, body: { lat: 16.426026, lng: 74.58925, accuracy: 10 } }, punchOutRes);
    assert.strictEqual(punchOutRes.getStatus(), 200, 'Manual punch-out should succeed');

    const dbAfterManualOut = db.prepare('SELECT * FROM attendance WHERE user_id = ? AND date = ?').get(manualUserId, today);
    assert.ok(dbAfterManualOut.punch_out_time, 'Manual punch_out_time must be stored in SQLite');
    assert.ok(dbAfterManualOut.punch_out_utc, 'Manual punch_out_utc must be stored in SQLite');
    assert.ok(dbAfterManualOut.total_working_hours, 'Manual total_working_hours must be stored in SQLite');

    // Attempt duplicate punch inside geofence (formerly wiped punch_out_time to NULL!) -> Must return 409
    const dupInsideRes = createMockRes();
    attendanceController.punch({ user: manualUser, body: { lat: 16.426026, lng: 74.58925, accuracy: 10 } }, dupInsideRes);
    assert.strictEqual(dupInsideRes.getStatus(), 409, 'Second punch inside campus must be rejected with 409');
    assert.strictEqual(dupInsideRes.getData().alreadyCompleted, true);

    // Attempt duplicate auto-exit punch outside geofence -> Must return 409
    const dupOutsideRes = createMockRes();
    attendanceController.punch({ user: manualUser, body: { lat: 16.44, lng: 74.60, accuracy: 10, isAutoExit: true } }, dupOutsideRes);
    assert.strictEqual(dupOutsideRes.getStatus(), 409, 'Duplicate auto-exit punch must be rejected with 409');

    const dbAfterDuplicates = db.prepare('SELECT * FROM attendance WHERE user_id = ? AND date = ?').get(manualUserId, today);
    assert.strictEqual(dbAfterDuplicates.punch_out_time, dbAfterManualOut.punch_out_time, 'DB punch_out_time must never be overwritten');
    assert.strictEqual(dbAfterDuplicates.punch_out_utc, dbAfterManualOut.punch_out_utc, 'DB punch_out_utc must never be overwritten');
    console.log('[PASS] Manual punch-out persists exact timestamp and blocks duplicates/overwrites with 409');

    // 3. Backend API test: Automatic Geofence Punch-Out permanence
    const autoUser = { id: autoUserId, role: 'staff', employeeId: `PO-AUTO-${suffix}`, phone: phones.auto };
    const autoInRes = createMockRes();
    attendanceController.punch({ user: autoUser, body: { lat: 16.426026, lng: 74.58925, accuracy: 10 } }, autoInRes);
    assert.strictEqual(autoInRes.getStatus(), 200);

    const autoOutRes = createMockRes();
    attendanceController.punch({ user: autoUser, body: { lat: 16.435, lng: 74.595, accuracy: 10, isAutoExit: true } }, autoOutRes);
    assert.strictEqual(autoOutRes.getStatus(), 200);
    assert.ok(autoOutRes.getData().message.includes('Automatic Punch-Out'));

    const dbAutoOut = db.prepare('SELECT * FROM attendance WHERE user_id = ? AND date = ?').get(autoUserId, today);
    assert.ok(dbAutoOut.punch_out_time && dbAutoOut.punch_out_utc, 'Auto punch-out must save DB timestamps');

    const autoDupRes = createMockRes();
    attendanceController.punch({ user: autoUser, body: { lat: 16.436, lng: 74.596, accuracy: 10, isAutoExit: true } }, autoDupRes);
    assert.strictEqual(autoDupRes.getStatus(), 409, 'Repeat auto-exit must return 409 and preserve original timestamp');
    console.log('[PASS] Automatic geofence punch-out persists exact backend timestamp and rejects duplicates');

    // 4. Seed exact 5:30:00 PM IST Punch-Out timestamp for today and test across Status, History & Daily Report
    // Use `today` at 17:30:00+05:30 (i.e. 12:00:00Z of today)
    const punchInUtcToday = new Date(`${today}T09:00:00+05:30`).toISOString();
    const punchOutUtcToday = new Date(`${today}T17:30:00+05:30`).toISOString();
    const expectedPunchIn530 = getKolkataTimeString(new Date(punchInUtcToday));   // '9:00:00 AM'
    const expectedPunchOut530 = getKolkataTimeString(new Date(punchOutUtcToday)); // '5:30:00 PM'
    assert.strictEqual(expectedPunchOut530, '5:30:00 PM');

    db.prepare(`
      INSERT INTO attendance (
        user_id, date, punch_in_time, punch_in_utc, punch_out_time, punch_out_utc,
        location_lat, location_lng, location_lat_out, location_lng_out,
        is_late, role, distance, distance_out, status, total_working_hours
      ) VALUES (?, ?, ?, ?, ?, ?, 16.426026, 74.58925, 16.426026, 74.58925, 0, 'STAFF', 5, 5, 'present', '08:30')
    `).run(seededUserId, today, expectedPunchIn530, punchInUtcToday, expectedPunchOut530, punchOutUtcToday);

    const statusRes = createMockRes();
    attendanceController.getStatus({ user: { id: seededUserId } }, statusRes);
    assert.strictEqual(statusRes.getData().punchedOut, true);
    assert.strictEqual(statusRes.getData().record.punch_out_time, '5:30:00 PM');

    const historyRes = createMockRes();
    attendanceController.getHistory({ user: { id: seededUserId } }, historyRes);
    assert.strictEqual(historyRes.getData()[0].punch_out_time, '5:30:00 PM');

    const dailyRes = createMockRes();
    reportController.getDailyReport({ user: { id: adminUserId, role: 'admin' }, query: { date: today } }, dailyRes);
    const reportRow = dailyRes.getData().report.find((r) => r.id === seededUserId);
    assert.ok(reportRow, '5:30 PM test staff row must appear in daily report');
    assert.strictEqual(reportRow.punch_out, '5:30:00 PM', 'Daily report must show saved 5:30:00 PM');
    console.log('[PASS] Saved 5:30:00 PM IST punch-out matches across Status, History, and Daily Roll-Call APIs');

    // 5. Browser E2E test with simulated 6:58 PM system clock & Refresh + Logout/Re-Login
    serverObj = await startTestServer();
    browser = await chromium.launch({ headless: true });

    const context = await browser.newContext({
      geolocation: { latitude: 16.426026, longitude: 74.58925, accuracy: 10 },
      permissions: ['geolocation']
    });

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

    // Freeze client Date to 6:58:00 PM IST on today! If UI ever uses `new Date()`, 6:58 PM would leak!
    const fake658UtcMs = Date.parse(`${today}T18:58:00+05:30`);
    await context.addInitScript(({ fakeNow }) => {
      const OrigDate = Date;
      class MockDate extends OrigDate {
        constructor(...args) {
          if (args.length === 0) {
            super(fakeNow);
          } else {
            super(...args);
          }
        }
        static now() {
          return fakeNow;
        }
      }
      window.Date = MockDate;
    }, { fakeNow: fake658UtcMs });

    const seededToken = jwt.sign(
      { id: seededUserId, role: 'staff', employeeId: `PO-530-${suffix}` },
      process.env.JWT_SECRET,
      { expiresIn: '1d' }
    );

    const page = await context.newPage();
    await attachApiProxy(page);
    await page.addInitScript(({ token, userObj }) => {
      localStorage.setItem('token', token);
      localStorage.setItem('user', JSON.stringify(userObj));
    }, {
      token: seededToken,
      userObj: { id: seededUserId, name: 'PunchOut 530PM Tester', role: 'staff', employee_id: `PO-530-${suffix}`, phone: phones.seeded530 }
    });

    await page.goto(`${serverObj.url}/dashboard`, { waitUntil: 'networkidle' });
    await page.waitForSelector('text=Shift Completed', { timeout: 10000 });
    let bodyText = await page.textContent('body');
    assert.ok(bodyText.includes('5:30:00 PM'), 'Staff dashboard must show 5:30:00 PM even when client clock is 6:58 PM');
    assert.ok(!bodyText.includes('6:58'), 'Dashboard must NOT display current 6:58 PM client clock time as Punch-Out');

    // Refresh browser page and verify 5:30:00 PM persists
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForSelector('text=Shift Completed', { timeout: 10000 });
    bodyText = await page.textContent('body');
    assert.ok(bodyText.includes('5:30:00 PM'), '5:30:00 PM must persist after page reload');

    // Navigate to Attendance History page and verify 5:30:00 PM persists
    await page.goto(`${serverObj.url}/attendance`, { waitUntil: 'networkidle' });
    await page.waitForSelector('text=5:30:00 PM', { timeout: 10000 });

    // Simulate Logout -> Re-Login
    await page.evaluate(() => {
      localStorage.removeItem('token');
      localStorage.removeItem('user');
    });
    const reloginRes = await page.evaluate(async ({ url, phone }) => {
      const res = await fetch(`${url}/api/test-login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone })
      });
      return res.json();
    }, { url: serverObj.url, phone: phones.seeded530 });

    const ctxRelogin = await browser.newContext({
      geolocation: { latitude: 16.426026, longitude: 74.58925, accuracy: 10 },
      permissions: ['geolocation']
    });
    const pageRelogin = await ctxRelogin.newPage();
    await attachApiProxy(pageRelogin);
    await pageRelogin.addInitScript(({ token, user, fakeNow }) => {
      const OrigDate = Date;
      class MockDate extends OrigDate {
        constructor(...args) {
          if (args.length === 0) super(fakeNow);
          else super(...args);
        }
        static now() { return fakeNow; }
      }
      window.Date = MockDate;
      localStorage.setItem('token', token);
      localStorage.setItem('user', JSON.stringify(user));
    }, { ...reloginRes, fakeNow: fake658UtcMs });

    await pageRelogin.goto(`${serverObj.url}/dashboard`, { waitUntil: 'networkidle' });
    await pageRelogin.waitForSelector('text=Shift Completed', { timeout: 10000 });
    bodyText = await pageRelogin.textContent('body');
    assert.ok(bodyText.includes('5:30:00 PM'), '5:30:00 PM must persist after logout and re-login');

    // Admin Daily Roll-Call browser check
    const adminToken = jwt.sign(
      { id: adminUserId, role: 'admin', employeeId: `PO-ADM-${suffix}` },
      process.env.JWT_SECRET,
      { expiresIn: '1d' }
    );
    const adminCtx = await browser.newContext();
    const adminPage = await adminCtx.newPage();
    await attachApiProxy(adminPage);
    await adminPage.addInitScript(({ token, userObj }) => {
      localStorage.setItem('token', token);
      localStorage.setItem('user', JSON.stringify(userObj));
    }, {
      token: adminToken,
      userObj: { id: adminUserId, name: 'PunchOut Admin Tester', role: 'admin', employee_id: `PO-ADM-${suffix}`, phone: phones.admin }
    });
    await adminPage.goto(`${serverObj.url}/reports`, { waitUntil: 'domcontentloaded' });
    await adminPage.waitForSelector('[data-testid="daily-attendance-table"]', { timeout: 10000 });
    await adminPage.waitForSelector('text=PunchOut 530PM Tester', { timeout: 10000 });
    const adminText = await adminPage.textContent('[data-testid="daily-attendance-table"]');
    assert.ok(adminText.includes('5:30:00 PM'), 'Admin Daily Roll-Call must render saved 5:30:00 PM');
    await adminCtx.close();
    await ctxRelogin.close();
    console.log('[PASS] Browser E2E: 5:30:00 PM remains unchanged under 6:58 PM mocked client clock, refresh, logout/login, history & Admin Roll-Call');

    // 6. Browser E2E test: Interactive Manual Punch-Out button & reload persistence
    const activePhone = phones.manual;
    db.prepare('DELETE FROM attendance WHERE user_id = ?').run(manualUserId);
    db.prepare(`
      INSERT INTO attendance (user_id, date, punch_in_time, punch_in_utc, location_lat, location_lng, is_late, role, distance, status)
      VALUES (?, ?, '9:00:00 AM', ?, 16.426026, 74.58925, 0, 'STAFF', 5, 'present')
    `).run(manualUserId, today, punchInUtcToday);

    const ctx2 = await browser.newContext({
      geolocation: { latitude: 16.426026, longitude: 74.58925, accuracy: 10 },
      permissions: ['geolocation']
    });
    const page2 = await ctx2.newPage();
    await attachApiProxy(page2);
    const manualToken = jwt.sign(
      { id: manualUserId, role: 'staff', employeeId: `PO-MAN-${suffix}` },
      process.env.JWT_SECRET,
      { expiresIn: '1d' }
    );
    await page2.addInitScript(({ token, userObj }) => {
      localStorage.setItem('token', token);
      localStorage.setItem('user', JSON.stringify(userObj));
    }, {
      token: manualToken,
      userObj: { id: manualUserId, name: 'PunchOut Manual Tester', role: 'staff', employee_id: `PO-MAN-${suffix}`, phone: activePhone }
    });
    await page2.goto(`${serverObj.url}/dashboard`, { waitUntil: 'networkidle' });
    await page2.waitForSelector('button:has-text("Punch Out (End Shift)")', { timeout: 10000 });
    await page2.click('button:has-text("Punch Out (End Shift)")');
    await page2.waitForSelector('text=Shift Completed', { timeout: 10000 });

    const persistedManualRow = db.prepare('SELECT * FROM attendance WHERE user_id = ? AND date = ?').get(manualUserId, today);
    assert.ok(persistedManualRow.punch_out_time, 'Interactive click must save punch_out_time in SQLite');
    const page2TextAfterClick = await page2.textContent('body');
    assert.ok(
      page2TextAfterClick.includes(persistedManualRow.punch_out_time),
      `UI must display exact DB time ${persistedManualRow.punch_out_time}`
    );
    await page2.reload({ waitUntil: 'networkidle' });
    await page2.waitForSelector('text=Shift Completed', { timeout: 10000 });
    const page2TextAfterReload = await page2.textContent('body');
    assert.ok(
      page2TextAfterReload.includes(persistedManualRow.punch_out_time),
      `Reloaded UI must continue displaying exact DB time ${persistedManualRow.punch_out_time}`
    );
    await ctx2.close();
    console.log('[PASS] Browser interactive Manual Punch-Out displays and persists exact SQLite backend timestamp');

    console.log('='.repeat(78));
    console.log('ALL PUNCH-OUT TIMESTAMP TESTS PASSED!');
    console.log('='.repeat(78));
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (serverObj) serverObj.server.close();
    if (createdIds.length > 0) {
      const placeholders = createdIds.map(() => '?').join(',');
      db.prepare(`DELETE FROM employee_location_history WHERE user_id IN (${placeholders})`).run(...createdIds);
      db.prepare(`DELETE FROM employee_locations WHERE user_id IN (${placeholders})`).run(...createdIds);
      db.prepare(`DELETE FROM attendance WHERE user_id IN (${placeholders})`).run(...createdIds);
      db.prepare(`DELETE FROM users WHERE id IN (${placeholders})`).run(...createdIds);
    }
    const testDbPath = path.resolve(__dirname, '../backend/database.test.sqlite');
    if (fs.existsSync(testDbPath)) {
      // Leave test harness clean if needed; no edits to production database.sqlite
    }
  }
}

runTests().catch((err) => {
  console.error('TEST FAILURE:', err);
  process.exit(1);
});
