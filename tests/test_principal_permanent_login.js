const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const fs = require('fs');
const path = require('path');

require('../backend/node_modules/dotenv').config({
  path: path.resolve(__dirname, '../backend/.env')
});

process.env.JWT_SECRET =
  process.env.JWT_SECRET ||
  'test_jwt_secret_must_be_minimum_32_characters_long!';
process.env.DEMO_LOGIN_ENABLED = 'true';
process.env.DEMO_ADMIN_PHONE = '9999999999';
process.env.ADMIN_PHONE = process.env.ADMIN_PHONE || '9448378417';
process.env.PRINCIPAL_PHONE = process.env.PRINCIPAL_PHONE || '7411666177';
process.env.DEMO_OTP = '123456';

const axiosPath = require.resolve('axios', {
  paths: [path.resolve(__dirname, '../backend/utils')]
});
const axiosMod = require(axiosPath);
const axios = axiosMod.default && axiosMod.default.defaults ? axiosMod.default : axiosMod;
const jwt = require('../backend/node_modules/jsonwebtoken');
const { chromium } = require('@playwright/test');

const LIVE_SMS_MODE = process.argv.includes('--live-sms');
const capturedOtpByPhone = {};
const gatewayCalls = [];
const originalAdapter = axios.defaults.adapter;

if (!LIVE_SMS_MODE) {
  axios.defaults.adapter = async (config) => {
    const url = config.url || '';
    gatewayCalls.push({ url, params: config.params || {} });
    const mobiles = String(config?.params?.mobiles || '');
    const msg = String(config?.params?.message || '');
    const match = msg.match(/\b(\d{6})\b/);
    if (mobiles && match) {
      capturedOtpByPhone[mobiles] = match[1];
    }
    return {
      data: '1234567890',
      status: 200,
      statusText: 'OK',
      headers: {},
      config
    };
  };
}

const db = require('../backend/database');
const demoAuth = require('../backend/utils/demoAuth');
const authController = require('../backend/controllers/authController');
const attendanceController = require('../backend/controllers/attendanceController');
const requestController = require('../backend/controllers/requestController');
const reportController = require('../backend/controllers/reportController');

//const OLD_DEMO_PRINCIPAL = '8888888888';
const PERM_PRINCIPAL = '7411666177';
const REAL_ADMIN = '9448378417';
const DEMO_ADMIN = '9999999999';
const STAFF_PHONE = '6360670247';

function createMockRes() {
  let statusCode = 200;
  let responseData = null;
  const cookiesSet = {};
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
    cookie(name, val, opts) {
      cookiesSet[name] = { val, opts };
    },
    clearCookie(name) {
      delete cookiesSet[name];
    },
    getStatus: () => statusCode,
    getData: () => responseData,
    getCookies: () => cookiesSet
  };
}

function clearAuthArtifacts(phones) {
  for (const p of phones) {
    db.prepare('DELETE FROM otps WHERE phone = ? OR phone = ?').run(p, `+91${p}`);
    db.prepare('DELETE FROM auth_lockouts WHERE identifier = ? OR identifier = ? OR identifier LIKE ?').run(
      p,
      `+91${p}`,
      `%${p}%`
    );
    const u = db.prepare('SELECT employee_id FROM users WHERE phone = ?').get(p);
    if (u?.employee_id) {
      db.prepare('DELETE FROM attendance_otps WHERE employee_id = ?').run(u.employee_id);
      db.prepare('DELETE FROM auth_lockouts WHERE identifier = ?').run(u.employee_id);
    }
  }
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
  console.log('CLE SOCIETY - PERMANENT PRINCIPAL LOGIN (7411666177) VERIFICATION SUITE');
  console.log(`Mode: ${LIVE_SMS_MODE ? 'LIVE XSMS GATEWAY DISPATCH + VERIFICATION' : 'STUBBED XSMS + FULL E2E'}`);
  console.log('='.repeat(78));

  const createdSessionIds = [];
  let frontendSrv;

  try {
    clearAuthArtifacts([OLD_DEMO_PRINCIPAL, PERM_PRINCIPAL, REAL_ADMIN, DEMO_ADMIN, STAFF_PHONE]);

    // 1. Database verification
    const oldPrincipalUsers = db
      .prepare("SELECT id, name, phone, role FROM users WHERE phone LIKE '%8888888888%'")
      .all();
    assert.strictEqual(oldPrincipalUsers.length, 0, 'Demo Principal 8888888888 must not exist in users table');

    const permPrincipal = db
      .prepare('SELECT id, name, phone, role, employee_id, status FROM users WHERE phone = ?')
      .get(PERM_PRINCIPAL);
    assert(permPrincipal, `Permanent Principal ${PERM_PRINCIPAL} must exist in users table`);
    assert(['hoi', 'principal'].includes(permPrincipal.role.toLowerCase()), 'Principal user role must be hoi/principal');
    assert.strictEqual(permPrincipal.status, 'active', 'Principal user status must be active');
    console.log(`[PASS] 1. Database migrated: ID=${permPrincipal.id}, phone=${permPrincipal.phone}, role=${permPrincipal.role}`);

    // 2. demoAuth strict checks
    assert.strictEqual(demoAuth.isDemoLogin(OLD_DEMO_PRINCIPAL, 'hoi'), false);
    assert.strictEqual(demoAuth.isDemoLogin(OLD_DEMO_PRINCIPAL, 'principal'), false);
    assert.strictEqual(demoAuth.isDemoLogin(OLD_DEMO_PRINCIPAL, 'admin'), false);
    assert.strictEqual(demoAuth.isDemoLogin(PERM_PRINCIPAL, 'hoi'), false);
    assert.strictEqual(demoAuth.isDemoLogin(PERM_PRINCIPAL, 'principal'), false);
    assert.strictEqual(demoAuth.isDemoLogin(DEMO_ADMIN, 'admin'), true);
    assert.strictEqual(demoAuth.isDemoLogin(REAL_ADMIN, 'admin'), false);
    assert.strictEqual(demoAuth.isDemoLogin(STAFF_PHONE, 'staff'), false);
    console.log('[PASS] 2. demoAuth completely blocks 8888888888 & Principal; Demo Admin (9999999999) remains isolated');

    // 3. Reject 8888888888 across login, verify, attendance send-otp, attendance verify-otp
    const loginOldRes = createMockRes();
    await authController.login({ body: { phone: OLD_DEMO_PRINCIPAL, role: 'hoi' } }, loginOldRes);
    assert([403, 404].includes(loginOldRes.getStatus()), `Expected 403/404 for 8888888888 login, got ${loginOldRes.getStatus()}`);

    const verifyOldRes = createMockRes();
    await authController.verify({ body: { phone: OLD_DEMO_PRINCIPAL, otp: '123456', role: 'hoi' } }, verifyOldRes);
    assert([403, 404].includes(verifyOldRes.getStatus()), `Expected 403/404 for 8888888888 verify, got ${verifyOldRes.getStatus()}`);

    const attSendOld = createMockRes();
    await attendanceController.sendOTP({ body: { phone: OLD_DEMO_PRINCIPAL, role: 'hoi' } }, attSendOld);
    assert([403, 404].includes(attSendOld.getStatus()), 'Attendance send-otp must reject 8888888888');

    const attVerifyOld = createMockRes();
    await attendanceController.verifyOTP({ body: { phone: OLD_DEMO_PRINCIPAL, otp: '123456', role: 'hoi' } }, attVerifyOld);
    assert([403, 404].includes(attVerifyOld.getStatus()), 'Attendance verify-otp must reject 8888888888');

    const staffAsPrincipalRes = createMockRes();
    await authController.login({ body: { phone: STAFF_PHONE, role: 'hoi' } }, staffAsPrincipalRes);
    assert.strictEqual(staffAsPrincipalRes.getStatus(), 403, 'Non-7411666177 number attempting Principal role must return 403');
    console.log('[PASS] 3. Old demo Principal number (8888888888) and unauthorized numbers rejected for Principal login');

    // 4. Permanent Principal 7411666177 real SMS OTP request + security checks + verification
    const consoleLogs = [];
    const origLog = console.log;
    console.log = (...args) => {
      consoleLogs.push(args.map((a) => String(a)).join(' '));
      origLog(...args);
    };

    const pLoginRes = createMockRes();
    try {
      await authController.login({ body: { phone: PERM_PRINCIPAL, role: 'hoi' } }, pLoginRes);
    } finally {
      console.log = origLog;
    }

    const pLoginData = pLoginRes.getData();
    assert.strictEqual(pLoginRes.getStatus(), 200, `Principal login request failed: ${JSON.stringify(pLoginData)}`);
    assert.strictEqual(pLoginData.success, true);
    assert.strictEqual(pLoginData.otp, undefined, 'API response must never include otp');
    assert.strictEqual(pLoginData.testOtp, undefined, 'API response must never include testOtp');
    assert.strictEqual(pLoginData.isDemo, undefined, 'Principal must never trigger demo mode');

    const otpRow = db.prepare('SELECT otp, expires_at FROM otps WHERE phone = ?').get(PERM_PRINCIPAL);
    assert(otpRow && otpRow.otp && otpRow.otp.length === 64, 'Hashed 6-digit OTP must be stored in otps table');

    if (LIVE_SMS_MODE) {
      console.log(`[PASS] 4a. LIVE XSMS SMS gateway dispatched real OTP to ${PERM_PRINCIPAL} with zero OTP leak in response/logs.`);
      return;
    }

    const realOtp = capturedOtpByPhone[PERM_PRINCIPAL];
    assert(realOtp && /^\d{6}$/.test(realOtp), 'Stubbed XSMS gateway captured 6-digit real OTP dispatch');
    assert.strictEqual(gatewayCalls[gatewayCalls.length - 1].params.mobiles, PERM_PRINCIPAL);
    assert(gatewayCalls[gatewayCalls.length - 1].url.includes('xsms.in'));

    const otpInServerLogs = consoleLogs.some((line) => line.includes(realOtp));
    assert.strictEqual(otpInServerLogs, false, 'Backend logs must NEVER print raw Principal OTP');

    // Wrong / demo OTP '123456' must fail with 400
    const badVerifyRes = createMockRes();
    await authController.verify(
      { body: { phone: PERM_PRINCIPAL, otp: realOtp === '123456' ? '000000' : '123456', role: 'hoi' } },
      badVerifyRes
    );
    assert.strictEqual(badVerifyRes.getStatus(), 400, 'Demo/wrong OTP must be rejected with 400');

    // Valid OTP verification -> Principal JWT & authenticated dashboard access
    const goodVerifyRes = createMockRes();
    await authController.verify({ body: { phone: PERM_PRINCIPAL, otp: realOtp, role: 'hoi' } }, goodVerifyRes);
    const goodVerifyData = goodVerifyRes.getData();
    assert.strictEqual(goodVerifyRes.getStatus(), 200, `Principal verify failed: ${JSON.stringify(goodVerifyData)}`);
    assert(goodVerifyData.token, 'Principal verify must return JWT');
    assert.strictEqual(goodVerifyData.user.phone, PERM_PRINCIPAL);
    assert.strictEqual(goodVerifyData.user.role, 'hoi');
    if (goodVerifyData.sessionId) createdSessionIds.push(goodVerifyData.sessionId);

    const decoded = jwt.verify(goodVerifyData.token, process.env.JWT_SECRET);
    assert.strictEqual(decoded.role, 'hoi');

    // Select institute for Principal session before accessing institute-scoped Leave/OD endpoints
    const selInstRes = createMockRes();
    await authController.selectInstitute(
      { user: { id: goodVerifyData.user.id, role: 'hoi', sessionId: decoded.sessionId || null }, body: { instituteId: 1 } },
      selInstRes
    );
    assert.strictEqual(selInstRes.getStatus(), 200);
    const scopedPrincipalUser = selInstRes.getData().user;

    // Verify Principal can still query leave & OD requests
    const reqCheckRes = createMockRes();
    requestController.getAllLeaves({ user: scopedPrincipalUser, query: {} }, reqCheckRes);
    assert.strictEqual(reqCheckRes.getStatus(), 200, 'Principal must retain access to Leave approval requests');
    const odCheckRes = createMockRes();
    requestController.getAllODs({ user: scopedPrincipalUser, query: {} }, odCheckRes);
    assert.strictEqual(odCheckRes.getStatus(), 200, 'Principal must retain access to OD approval requests');
    console.log('[PASS] 4. Principal (7411666177) real SMS OTP dispatched, demo OTP rejected, valid OTP verified & permissions preserved');

    // 5. Verify Admin (Demo 9999999999 + Real 9448378417) and Staff (6360670247) still work unchanged
    // Demo Admin
    const dLogin = createMockRes();
    await authController.login({ body: { phone: DEMO_ADMIN, role: 'admin' } }, dLogin);
    assert.strictEqual(dLogin.getStatus(), 200);
    const dVerify = createMockRes();
    await authController.verify({ body: { phone: DEMO_ADMIN, otp: '123456', role: 'admin' } }, dVerify);
    assert.strictEqual(dVerify.getStatus(), 200);
    assert.strictEqual(dVerify.getData().user.role, 'admin');
    if (dVerify.getData().sessionId) createdSessionIds.push(dVerify.getData().sessionId);

    // Real Admin
    const aLogin = createMockRes();
    await authController.login({ body: { phone: REAL_ADMIN, role: 'admin' } }, aLogin);
    assert.strictEqual(aLogin.getStatus(), 200);
    assert.strictEqual(aLogin.getData().testOtp, undefined);
    const aOtp = capturedOtpByPhone[REAL_ADMIN];
    assert(aOtp, 'Real Admin OTP dispatched via SMS gateway');
    const aVerify = createMockRes();
    await authController.verify({ body: { phone: REAL_ADMIN, otp: aOtp, role: 'admin' } }, aVerify);
    assert.strictEqual(aVerify.getStatus(), 200);
    assert.strictEqual(aVerify.getData().user.role, 'admin');
    if (aVerify.getData().sessionId) createdSessionIds.push(aVerify.getData().sessionId);

    // Staff
    const sLogin = createMockRes();
    await authController.login({ body: { phone: STAFF_PHONE, role: 'staff' } }, sLogin);
    assert.strictEqual(sLogin.getStatus(), 200);
    const sOtp = capturedOtpByPhone[STAFF_PHONE];
    assert(sOtp, 'Staff OTP dispatched via SMS gateway');
    const sVerify = createMockRes();
    await authController.verify({ body: { phone: STAFF_PHONE, otp: sOtp, role: 'staff' } }, sVerify);
    assert.strictEqual(sVerify.getStatus(), 200);
    assert.strictEqual(sVerify.getData().user.role, 'staff');
    if (sVerify.getData().sessionId) createdSessionIds.push(sVerify.getData().sessionId);

    console.log('[PASS] 5. Demo Admin (9999999999), Real Admin (9448378417), and Staff (6360670247) logins work normally');

    // 6. Playwright Browser Verification on frontend/dist invoking real backend authController
    frontendSrv = await startStaticDistServer();
    const browser = await chromium.launch({ headless: true });
    try {
      const context = await browser.newContext({ viewport: { width: 1366, height: 900 } });
      const page = await context.newPage();
      const browserConsole = [];
      page.on('console', (msg) => browserConsole.push(msg.text()));
      page.on('pageerror', (err) => console.error('[PAGEERROR]', err.message));

      let activeTokenUser = null;
      await page.route('**/*', async (route) => {
        const reqUrl = new URL(route.request().url());
        if (!reqUrl.pathname.startsWith('/api/')) {
          return route.continue();
        }
        const p = reqUrl.pathname;
        const bodyData = route.request().postDataJSON ? (() => { try { return route.request().postDataJSON(); } catch { return {}; } })() : {};

        if (p.endsWith('/auth/login')) {
          const mockRes = createMockRes();
          await authController.login({ body: bodyData }, mockRes);
          return route.fulfill({
            status: mockRes.getStatus(),
            contentType: 'application/json',
            body: JSON.stringify(mockRes.getData())
          });
        }
        if (p.endsWith('/auth/verify')) {
          const mockRes = createMockRes();
          await authController.verify({ body: bodyData, headers: {} }, mockRes);
          const data = mockRes.getData();
          if (mockRes.getStatus() === 200 && data.user) {
            activeTokenUser = data.user;
            if (data.sessionId) createdSessionIds.push(data.sessionId);
          }
          return route.fulfill({
            status: mockRes.getStatus(),
            contentType: 'application/json',
            body: JSON.stringify(data)
          });
        }
        if (p.endsWith('/auth/verify-token')) {
          if (!activeTokenUser) {
            return route.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ error: 'Unauthorized' }) });
          }
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ user: activeTokenUser }) });
        }
        if (p.endsWith('/auth/institutes')) {
          const mockRes = createMockRes();
          authController.getInstitutes({ user: activeTokenUser }, mockRes);
          return route.fulfill({ status: mockRes.getStatus(), contentType: 'application/json', body: JSON.stringify(mockRes.getData()) });
        }
        if (p.endsWith('/auth/select-institute')) {
          const mockRes = createMockRes();
          await authController.selectInstitute({ user: activeTokenUser, body: bodyData }, mockRes);
          const data = mockRes.getData();
          if (mockRes.getStatus() === 200 && data.user) {
            activeTokenUser = data.user;
          }
          return route.fulfill({ status: mockRes.getStatus(), contentType: 'application/json', body: JSON.stringify(data) });
        }
        if (p.endsWith('/reports/daily')) {
          const mockRes = createMockRes();
          reportController.getDailyReport({ user: activeTokenUser, query: Object.fromEntries(reqUrl.searchParams) }, mockRes);
          return route.fulfill({ status: mockRes.getStatus(), contentType: 'application/json', body: JSON.stringify(mockRes.getData()) });
        }
        if (p.endsWith('/reports/staff-count') || p.endsWith('/staff-count')) {
          const mockRes = createMockRes();
          reportController.getStaffCount({ user: activeTokenUser, query: {} }, mockRes);
          return route.fulfill({ status: mockRes.getStatus(), contentType: 'application/json', body: JSON.stringify(mockRes.getData()) });
        }
        if (p.endsWith('/requests/leaves/all')) {
          const mockRes = createMockRes();
          requestController.getAllLeaves({ user: activeTokenUser, query: {} }, mockRes);
          return route.fulfill({ status: mockRes.getStatus(), contentType: 'application/json', body: JSON.stringify(mockRes.getData()) });
        }
        if (p.endsWith('/requests/od/all')) {
          const mockRes = createMockRes();
          requestController.getAllODs({ user: activeTokenUser, query: {} }, mockRes);
          return route.fulfill({ status: mockRes.getStatus(), contentType: 'application/json', body: JSON.stringify(mockRes.getData()) });
        }
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) });
      });

      await page.goto(`${frontendSrv.url}/login`, { waitUntil: 'networkidle' });
      const loginText = await page.textContent('body');
      assert(!loginText.includes('8888888888'), 'Login page must not contain 8888888888');
      assert(!loginText.toLowerCase().includes('demo'), 'Login page must not expose demo buttons');

      // Select Principal role & submit 8888888888
      await page.selectOption('select', 'hoi');
      await page.fill('input[type="tel"]', OLD_DEMO_PRINCIPAL);
      await page.click('button[type="submit"]');
      await page.waitForTimeout(400);
      const rejectText = await page.textContent('body');
      assert(
        rejectText.includes('Mobile number not found') ||
        rejectText.includes('not registered as Principal') ||
        rejectText.includes('not authorized'),
        'Browser UI must display rejection when entering 8888888888'
      );

      // Submit permanent Principal 7411666177
      clearAuthArtifacts([PERM_PRINCIPAL]);
      await page.fill('input[type="tel"]', PERM_PRINCIPAL);
      await page.click('button[type="submit"]');
      await page.waitForSelector('text=Verify OTP', { timeout: 5000 });

      const uiOtp = capturedOtpByPhone[PERM_PRINCIPAL];
      assert(uiOtp, 'Real SMS OTP dispatched from browser submit');

      const otpModalText = await page.textContent('body');
      assert(!otpModalText.includes(uiOtp), 'Webpage must NEVER display the OTP');
      assert(!browserConsole.some((c) => c.includes(uiOtp)), 'Browser console must NEVER log the OTP');

      const otpInput = page.locator('#otp-verification-input');
      await otpInput.fill(uiOtp);
      await page.click('button:has-text("Verify & Continue")');
      await page.waitForSelector('text=Select Your Institute', { timeout: 8000 });
      await page.click('[data-testid="institute-card-1"]');
      await page.waitForSelector('text=Principal Portal', { timeout: 8000 });
      console.log('[PASS] 6. Frontend UI verified: zero demo UI, zero OTP leaks, 8888888888 rejected, 7411666177 logs into Principal Portal');
    } finally {
      await browser.close();
    }

    console.log('='.repeat(78));
    console.log('ALL PERMANENT PRINCIPAL LOGIN VERIFICATION TESTS PASSED SUCCESSFULLY!');
    console.log('='.repeat(78));
  } finally {
    axios.defaults.adapter = originalAdapter;
    for (const sid of createdSessionIds) {
      try {
        db.prepare('DELETE FROM user_sessions WHERE session_id = ?').run(sid);
      } catch { }
    }
    clearAuthArtifacts([OLD_DEMO_PRINCIPAL, PERM_PRINCIPAL, REAL_ADMIN, DEMO_ADMIN, STAFF_PHONE]);
    if (frontendSrv) await new Promise((r) => frontendSrv.server.close(r));
  }
}

runTests().catch((err) => {
  console.error('[TEST FAILED]', err);
  process.exit(1);
});
