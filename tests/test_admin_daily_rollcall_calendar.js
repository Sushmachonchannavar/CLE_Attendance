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
const { chromium } = require('@playwright/test');

const db = require('../backend/database');
const { getKolkataDate } = require('../backend/utils/time');
const authRoutes = require('../backend/routes/authRoutes');
const attendanceRoutes = require('../backend/routes/attendanceRoutes');
const requestRoutes = require('../backend/routes/requestRoutes');
const reportRoutes = require('../backend/routes/reportRoutes');
const reportController = require('../backend/controllers/reportController');
const auth = require('../backend/middleware/authMiddleware');
const roleMiddleware = require('../backend/middleware/roleMiddleware');

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'
];

function pad2(n) {
  return String(n).padStart(2, '0');
}

function addDaysYMD(ymd, deltaDays) {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

function formatMonthYearLabel(ymd) {
  const [y, m] = ymd.split('-').map(Number);
  return `${MONTH_NAMES[m - 1]}, ${y}`;
}

function formatTriggerYMD(ymd) {
  const [y, m, d] = ymd.split('-');
  return `${d}/${m}/${y}`;
}

function findRecentSunday(ymd) {
  for (let i = 0; i <= 6; i += 1) {
    const candidate = addDaysYMD(ymd, -i);
    const [y, m, d] = candidate.split('-').map(Number);
    if (new Date(Date.UTC(y, m - 1, d)).getUTCDay() === 0) {
      return candidate;
    }
  }
  return ymd;
}

function findPastWeekday(ymd) {
  for (let i = 1; i <= 10; i += 1) {
    const candidate = addDaysYMD(ymd, -i);
    const [y, m, d] = candidate.split('-').map(Number);
    if (new Date(Date.UTC(y, m - 1, d)).getUTCDay() !== 0) {
      return candidate;
    }
  }
  return addDaysYMD(ymd, -1);
}

function findPrevMonthDate(ymd, day = 15) {
  const [y, m] = ymd.split('-').map(Number);
  const prevY = m === 1 ? y - 1 : y;
  const prevM = m === 1 ? 12 : m - 1;
  return `${prevY}-${pad2(prevM)}-${pad2(day)}`;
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

async function attachApiProxy(page, serverUrl, tracker) {
  await page.route('**/api/**', async (route) => {
    const u = new URL(route.request().url());
    if (u.pathname.endsWith('/attendance/stream')) {
      return route.abort();
    }

    if (tracker && u.pathname === '/api/reports/daily') {
      tracker.dailyUrls.push(`${u.pathname}${u.search}`);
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

async function navigateCalendarToMonth(page, targetYMD) {
  const [targetY, targetM] = targetYMD.split('-').map(Number);
  const toggleBtn = page.getByTestId('daily-rollcall-calendar-month-year-toggle');
  await toggleBtn.click();
  await page.getByTestId('daily-rollcall-calendar-month-select').selectOption(String(targetM - 1));
  await page.getByTestId('daily-rollcall-calendar-year-select').selectOption(String(targetY));
  await toggleBtn.click(); // close month/year panel cleanly
  const headerText = (await toggleBtn.innerText()).trim();
  assert.strictEqual(headerText, formatMonthYearLabel(targetYMD), `Expected header ${formatMonthYearLabel(targetYMD)}, got ${headerText}`);
}

async function runTests() {
  console.log('='.repeat(78));
  console.log('ADMIN DAILY ROLL-CALL CALENDAR PICKER E2E VERIFICATION SUITE');
  console.log('='.repeat(78));

  const adminUser = db.prepare("SELECT * FROM users WHERE LOWER(role) = 'admin' ORDER BY id ASC LIMIT 1").get();
  assert(adminUser, 'Admin user must exist in database');

  const principalUser = db.prepare("SELECT * FROM users WHERE LOWER(role) IN ('hoi', 'principal') ORDER BY id ASC LIMIT 1").get();
  const degInstitute = db.prepare("SELECT * FROM institutes ORDER BY id ASC LIMIT 1").get();

  const todayIST = getKolkataDate(new Date());
  const sundayDate = findRecentSunday(todayIST);
  const weekdayDate = findPastWeekday(todayIST);
  const prevMonthDate = findPrevMonthDate(todayIST, 15);
  const futureDate = addDaysYMD(todayIST, 5);

  console.log(`Dates -> todayIST=${todayIST}, sunday=${sundayDate}, weekday=${weekdayDate}, prevMonth=${prevMonthDate}, future=${futureDate}`);

  const createdUserIds = [];
  let srv;
  let browser;

  try {
    // Cleanup stale test fixtures
    db.prepare("DELETE FROM users WHERE employee_id LIKE 'EMP-CAL-%'").run();

    const insertStaff = db.prepare(`
      INSERT INTO users (name, phone, department, designation, employment_type, employee_id, role, status, institute_id)
      VALUES (?, ?, 'CS', 'Lecturer', 'Full-Time', ?, 'staff', 'active', ?)
    `);

    const instId = degInstitute ? degInstitute.id : 1;
    const uPresentId = insertStaff.run('CAL Present Staff', '9888000101', 'EMP-CAL-1', instId).lastInsertRowid;
    const uAbsentId = insertStaff.run('CAL Absent Staff', '9888000102', 'EMP-CAL-2', instId).lastInsertRowid;
    const uLeaveId = insertStaff.run('CAL Leave Staff', '9888000103', 'EMP-CAL-3', instId).lastInsertRowid;
    const uOdId = insertStaff.run('CAL OD Staff', '9888000104', 'EMP-CAL-4', instId).lastInsertRowid;
    createdUserIds.push(uPresentId, uAbsentId, uLeaveId, uOdId);

    // Seed weekdayDate: Present, Absent (no record), Approved Leave, Approved OD
    db.prepare(`
      INSERT INTO attendance (user_id, date, punch_in_time, punch_out_time, punch_in_utc, punch_out_utc, location_lat, location_lng, is_late, role, distance, status, total_working_hours)
      VALUES (?, ?, '09:00:00 AM', '05:30:00 PM', ?, ?, 16.426026, 74.589250, 0, 'STAFF', 5, 'present', '08:30')
    `).run(uPresentId, weekdayDate, `${weekdayDate}T03:30:00.000Z`, `${weekdayDate}T12:00:00.000Z`);

    db.prepare(`
      INSERT INTO leaves (user_id, type, start_date, end_date, reason, status)
      VALUES (?, 'Casual Leave', ?, ?, 'Calendar Test Leave', 'approved')
    `).run(uLeaveId, weekdayDate, weekdayDate);

    db.prepare(`
      INSERT INTO od_requests (user_id, date, start_date, end_date, total_days, purpose, status)
      VALUES (?, ?, ?, ?, 1, 'Calendar Test OD', 'approved')
    `).run(uOdId, weekdayDate, weekdayDate, weekdayDate);

    // Seed prevMonthDate: Late punch
    db.prepare(`
      INSERT INTO attendance (user_id, date, punch_in_time, punch_out_time, punch_in_utc, punch_out_utc, location_lat, location_lng, is_late, role, distance, status, total_working_hours)
      VALUES (?, ?, '10:30:00 AM', '05:30:00 PM', ?, ?, 16.426026, 74.589250, 1, 'STAFF', 5, 'late', '07:00')
    `).run(uPresentId, prevMonthDate, `${prevMonthDate}T05:00:00.000Z`, `${prevMonthDate}T12:00:00.000Z`);

    // Seed sundayDate: Sunday Extra Duty punch
    db.prepare(`
      INSERT INTO attendance (user_id, date, punch_in_time, punch_out_time, punch_in_utc, punch_out_utc, location_lat, location_lng, is_late, role, distance, status, total_working_hours)
      VALUES (?, ?, '10:00:00 AM', '04:00:00 PM', ?, ?, 16.426026, 74.589250, 0, 'STAFF', 5, 'present', '06:00')
    `).run(uPresentId, sundayDate, `${sundayDate}T04:30:00.000Z`, `${sundayDate}T10:30:00.000Z`);

    // 1. Direct Backend API check for Future Date vs Past Date vs Sunday Duty
    srv = await startTestServer();
    const adminToken = jwt.sign(
      { id: adminUser.id, role: adminUser.role, phone: adminUser.phone },
      process.env.JWT_SECRET,
      { expiresIn: '2h' }
    );

    const futureApiRes = await fetch(`${srv.url}/api/reports/daily?date=${futureDate}`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.strictEqual(futureApiRes.status, 200);
    const futurePayload = await futureApiRes.json();
    assert.strictEqual(futurePayload.is_future, true);
    assert.strictEqual(futurePayload.summary.absent, 0, 'Future date summary.absent must be 0');
    const futureRow = futurePayload.report.find((r) => r.id === uAbsentId);
    assert.strictEqual(futureRow.status, 'upcoming', 'Future date must not mark staff absent');

    const sundayApiRes = await fetch(`${srv.url}/api/reports/daily?date=${sundayDate}`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    const sundayPayload = await sundayApiRes.json();
    assert.strictEqual(sundayPayload.is_sunday, true);
    const sundayWorker = sundayPayload.report.find((r) => r.id === uPresentId);
    assert.strictEqual(sundayWorker.is_sunday_duty, true, 'Sunday attendance must set is_sunday_duty = true');
    console.log('[PASS] 1. Backend /api/reports/daily handles future dates (no absent) and Sunday Extra Duty');

    // 2. Playwright E2E tests across UTC-8 (America/Los_Angeles) + IST and Desktop/Mobile viewports
    browser = await chromium.launch({ headless: true });

    const matrix = [
      { label: 'Desktop UTC-8', viewport: { width: 1280, height: 900 }, timezoneId: 'America/Los_Angeles' },
      { label: 'Mobile IST', viewport: { width: 390, height: 844 }, timezoneId: 'Asia/Kolkata' }
    ];

    for (const cfg of matrix) {
      const tracker = { dailyUrls: [] };
      const context = await browser.newContext({
        viewport: cfg.viewport,
        timezoneId: cfg.timezoneId
      });
      await context.addInitScript((token, userObj) => {
        localStorage.setItem('token', token);
        localStorage.setItem('user', JSON.stringify(userObj));
      }, adminToken, { ...adminUser, instituteId: null });

      const page = await context.newPage();
      await attachApiProxy(page, srv.url, tracker);

      await page.goto(`${srv.url}/reports?tab=daily`, { waitUntil: 'networkidle' });
      await page.getByTestId('daily-attendance-table').waitFor({ state: 'visible', timeout: 10000 });

      // Trigger shows custom calendar button (not native input[type="date"]) and initial date is todayIST
      const trigger = page.getByTestId('daily-rollcall-calendar-trigger');
      await trigger.waitFor({ state: 'visible' });
      assert.strictEqual(await trigger.getAttribute('data-value'), todayIST);
      assert.strictEqual((await trigger.innerText()).trim(), formatTriggerYMD(todayIST));

      // Open calendar popover
      await trigger.click();
      const popover = page.getByTestId('daily-rollcall-calendar-popover');
      await popover.waitFor({ state: 'visible' });

      // Check zero horizontal overflow on mobile even while popover is open
      const overflowCheck = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth
      }));
      assert(
        overflowCheck.scrollWidth <= overflowCheck.clientWidth + 1,
        `${cfg.label} horizontal overflow: scrollWidth=${overflowCheck.scrollWidth} > clientWidth=${overflowCheck.clientWidth}`
      );

      // Verify Month, Year header
      const monthYearHeader = (await page.getByTestId('daily-rollcall-calendar-month-year-toggle').innerText()).trim();
      assert.strictEqual(monthYearHeader, formatMonthYearLabel(todayIST));

      // Verify weekdays order strictly Su, Mo, Tu, We, Th, Fr, Sa
      const weekdayLabels = await page.getByTestId('daily-rollcall-calendar-weekdays').locator('div').allInnerTexts();
      assert.deepStrictEqual(weekdayLabels.map((s) => s.trim()), ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa']);

      // Verify 42 cells, prev/next grey styling, blue selected highlight, and today distinct highlight
      const dayButtons = page.getByTestId('daily-rollcall-calendar-grid').locator('button');
      assert.strictEqual(await dayButtons.count(), 42, 'Calendar grid should render 42 day cells');

      const todayCell = page.getByTestId(`daily-rollcall-calendar-day-${todayIST}`);
      assert.strictEqual(await todayCell.getAttribute('data-today'), 'true');
      assert.strictEqual(await todayCell.getAttribute('data-selected'), 'true');
      assert((await todayCell.getAttribute('class')).includes('bg-blue-600'), 'Selected date must be highlighted in blue');

      const nonCurrentCount = await page.locator('[data-testid="daily-rollcall-calendar-grid"] button[data-current-month="false"]').count();
      assert(nonCurrentCount >= 0 && nonCurrentCount < 42);
      if (nonCurrentCount > 0) {
        const greyClass = await page.locator('[data-testid="daily-rollcall-calendar-grid"] button[data-current-month="false"]').first().getAttribute('class');
        assert(greyClass.includes('text-slate-300'), 'Previous/Next month dates must use lighter grey text');
      }

      // Verify Prev/Next Month navigation arrows work accurately
      await page.getByTestId('daily-rollcall-calendar-prev-month').click();
      const afterPrevHeader = (await page.getByTestId('daily-rollcall-calendar-month-year-toggle').innerText()).trim();
      assert.strictEqual(afterPrevHeader, formatMonthYearLabel(prevMonthDate));
      // Verify todayCell when in another month is NOT highlighted solid blue if looking at same month, wait -> let's jump back with Next Month arrow
      await page.getByTestId('daily-rollcall-calendar-next-month').click();
      assert.strictEqual(
        (await page.getByTestId('daily-rollcall-calendar-month-year-toggle').innerText()).trim(),
        formatMonthYearLabel(todayIST)
      );

      // Select prevMonthDate using Month & Year selector dropdowns
      await navigateCalendarToMonth(page, prevMonthDate);
      const lateWait = page.waitForResponse((r) => r.url().includes(`/api/reports/daily?date=${prevMonthDate}`));
      await page.getByTestId(`daily-rollcall-calendar-day-${prevMonthDate}`).click();
      await lateWait;
      assert.strictEqual(await trigger.getAttribute('data-value'), prevMonthDate);
      const prevRowText = await page.locator('tbody tr', { hasText: 'CAL Present Staff' }).innerText();
      assert(prevRowText.toUpperCase().includes('LATE'), `Expected LATE on ${prevMonthDate}, got ${prevRowText}`);

      // Select weekdayDate (Present, Absent, Leave, OD)
      await trigger.click();
      await navigateCalendarToMonth(page, weekdayDate);
      const weekdayWait = page.waitForResponse((r) => r.url().includes(`/api/reports/daily?date=${weekdayDate}`));
      await page.getByTestId(`daily-rollcall-calendar-day-${weekdayDate}`).click();
      await weekdayWait;
      assert.strictEqual(await trigger.getAttribute('data-value'), weekdayDate);
      assert((await page.locator('tbody tr', { hasText: 'CAL Present Staff' }).innerText()).toUpperCase().includes('PRESENT'));
      assert((await page.locator('tbody tr', { hasText: 'CAL Absent Staff' }).innerText()).toUpperCase().includes('ABSENT'));
      assert((await page.locator('tbody tr', { hasText: 'CAL Leave Staff' }).innerText()).toUpperCase().includes('LEAVE'));
      assert((await page.locator('tbody tr', { hasText: 'CAL OD Staff' }).innerText()).toUpperCase().includes('OD'));

      // Check distinct Today ring vs Selected blue when weekdayDate !== todayIST
      await trigger.click();
      await navigateCalendarToMonth(page, todayIST);
      const todayUnselectedClass = await page.getByTestId(`daily-rollcall-calendar-day-${todayIST}`).getAttribute('class');
      assert(
        todayUnselectedClass.includes('border-blue-500') && todayUnselectedClass.includes('bg-blue-50'),
        `Today must remain distinctly highlighted when another date is selected, got class=${todayUnselectedClass}`
      );

      // Select sundayDate -> verify Sunday Extra Duty badge
      await navigateCalendarToMonth(page, sundayDate);
      const sundayWait = page.waitForResponse((r) => r.url().includes(`/api/reports/daily?date=${sundayDate}`));
      await page.getByTestId(`daily-rollcall-calendar-day-${sundayDate}`).click();
      await sundayWait;
      const sundayStaffRowText = await page.locator('tbody tr', { hasText: 'CAL Present Staff' }).innerText();
      assert(sundayStaffRowText.toUpperCase().includes('SUNDAY EXTRA DUTY'), `Expected SUNDAY EXTRA DUTY badge, got ${sundayStaffRowText}`);

      // Verify tomorrow and future dates are blocked/disabled (today & past dates only)
      const tomorrowDate = addDaysYMD(todayIST, 1);
      await trigger.click();
      await navigateCalendarToMonth(page, todayIST);
      assert.strictEqual(await page.getByTestId('daily-rollcall-calendar-next-month').isDisabled(), true, 'Next month button must be disabled when viewing maxDate month');
      const tomorrowCell = page.getByTestId(`daily-rollcall-calendar-day-${tomorrowDate}`);
      assert.strictEqual(await tomorrowCell.isDisabled(), true, `Tomorrow (${tomorrowDate}) must be disabled`);
      assert.strictEqual(await tomorrowCell.getAttribute('data-disabled'), 'true');
      const beforeBlockedClick = await trigger.getAttribute('data-value');
      await tomorrowCell.click({ force: true });
      assert.strictEqual(await trigger.getAttribute('data-value'), beforeBlockedClick, 'Clicking disabled tomorrow date must not select it');
      // Close popover before Clear step
      await page.keyboard.press('Escape');

      // Test Clear button
      const callsBeforeClear = tracker.dailyUrls.length;
      await trigger.click();
      await page.getByTestId('daily-rollcall-calendar-clear').click();
      assert.strictEqual(await trigger.getAttribute('data-value'), '');
      assert.strictEqual((await trigger.innerText()).trim(), 'dd/mm/yyyy');
      await page.waitForTimeout(250);
      assert.strictEqual(tracker.dailyUrls.length, callsBeforeClear, 'Clear must not trigger invalid /api/reports/daily?date=');
      const emptyPrompt = await page.locator('tbody').innerText();
      assert(emptyPrompt.includes('No date selected'), `Expected empty prompt after Clear, got ${emptyPrompt}`);

      // Test Today button -> immediately selects todayIST and loads today's roll call
      await trigger.click();
      const todayWait = page.waitForResponse((r) => r.url().includes(`/api/reports/daily?date=${todayIST}`));
      await page.getByTestId('daily-rollcall-calendar-today').click();
      await todayWait;
      assert.strictEqual(await trigger.getAttribute('data-value'), todayIST);
      assert.strictEqual((await trigger.innerText()).trim(), formatTriggerYMD(todayIST));

      await context.close();
      console.log(`[PASS] 2. Calendar UI, Month/Year picker, Prev/Next, Today, Clear, Future/Sunday/OD/Leave & zero-shift verified (${cfg.label})`);
    }

    // 3. Verify Principal portal /reports still uses native #report-date untouched
    if (principalUser) {
      const pContext = await browser.newContext({ viewport: { width: 1280, height: 800 }, timezoneId: 'Asia/Kolkata' });
      const pToken = jwt.sign(
        { id: principalUser.id, role: principalUser.role, phone: principalUser.phone, instituteId: instId },
        process.env.JWT_SECRET,
        { expiresIn: '2h' }
      );
      await pContext.addInitScript((token, userObj) => {
        localStorage.setItem('token', token);
        localStorage.setItem('user', JSON.stringify(userObj));
      }, pToken, { ...principalUser, instituteId: instId, selectedInstitute: { id: instId, name: degInstitute?.name || 'Degree College' } });

      const pPage = await pContext.newPage();
      await attachApiProxy(pPage, srv.url, null);
      await pPage.goto(`${srv.url}/reports?tab=daily`, { waitUntil: 'networkidle' });
      await pPage.waitForSelector('input#report-date[type="date"]', { timeout: 10000 });
      await pContext.close();
      console.log('[PASS] 3. Principal Reports daily date input preserved untouched');
    }

    console.log('ALL ADMIN DAILY ROLL-CALL CALENDAR CHECKS PASSED!');
  } finally {
    if (browser) await browser.close();
    if (srv && srv.server) srv.server.close();
    if (createdUserIds.length > 0) {
      const ph = createdUserIds.map(() => '?').join(',');
      db.prepare(`DELETE FROM attendance WHERE user_id IN (${ph})`).run(...createdUserIds);
      db.prepare(`DELETE FROM leaves WHERE user_id IN (${ph})`).run(...createdUserIds);
      db.prepare(`DELETE FROM od_requests WHERE user_id IN (${ph})`).run(...createdUserIds);
      db.prepare(`DELETE FROM users WHERE id IN (${ph})`).run(...createdUserIds);
    }
  }
}

runTests().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
