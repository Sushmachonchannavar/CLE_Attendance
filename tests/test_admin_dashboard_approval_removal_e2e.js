const assert = require('assert');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { chromium } = require('@playwright/test');
const db = require('../backend/database');
const requestController = require('../backend/controllers/requestController');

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
  console.log('[TEST] Starting Admin Dashboard Leave & OD Approval Removal E2E Suite...');
  const staff = db.prepare("SELECT * FROM users WHERE LOWER(role) = 'staff' LIMIT 1").get();
  assert(staff, 'Staff user must exist in DB');
  const todayStr = new Date().toISOString().split('T')[0];

  // Insert real pending records in SQLite for full DB + UI round-trip
  const leave1Id = db.prepare(
    "INSERT INTO leaves (user_id, type, start_date, end_date, reason, status, role) VALUES (?, 'Casual', ?, ?, 'E2E Leave Approve', 'pending', 'STAFF')"
  ).run(staff.id, todayStr, todayStr).lastInsertRowid;
  const leave2Id = db.prepare(
    "INSERT INTO leaves (user_id, type, start_date, end_date, reason, status, role) VALUES (?, 'Medical', ?, ?, 'E2E Leave Reject', 'pending', 'STAFF')"
  ).run(staff.id, todayStr, todayStr).lastInsertRowid;

  const od1Id = db.prepare(
    "INSERT INTO od_requests (user_id, purpose, place, date, status, role) VALUES (?, 'E2E OD Approve', 'Belagavi', ?, 'pending', 'STAFF')"
  ).run(staff.id, todayStr).lastInsertRowid;
  const od2Id = db.prepare(
    "INSERT INTO od_requests (user_id, purpose, place, date, status, role) VALUES (?, 'E2E OD Reject', 'Hubballi', ?, 'pending', 'STAFF')"
  ).run(staff.id, todayStr).lastInsertRowid;

  const { server, url } = await startStaticServer();
  const browser = await chromium.launch({ headless: true });

  try {
    const adminUser = { id: 155, name: 'System Administrator', phone: '9448378417', role: 'admin' };

    async function setupAdminPage(viewport) {
      const context = await browser.newContext({ viewport });
      const page = await context.newPage();
      page.on('dialog', async (dialog) => {
        await dialog.accept();
      });

      await page.route('**/*', async (route) => {
        const u = new URL(route.request().url());
        if (u.pathname.startsWith('/api/')) {
          const p = u.pathname;
          const method = route.request().method();
          const respond = (statusCode, body) =>
            route.fulfill({ status: statusCode, contentType: 'application/json', body: JSON.stringify(body) });

          if (p.endsWith('/auth/verify-token')) return respond(200, { user: adminUser });
          if (p.includes('/reports/daily')) return respond(200, { report: [], summary: { totalStaff: 1, present: 0, absent: 1, onLeave: 0, onOD: 0 } });
          if (p.includes('/reports/staff-count')) return respond(200, { totalStaff: 1 });

          if (p.endsWith('/requests/leaves/all')) {
            let result = null;
            requestController.getAllLeaves({ user: adminUser, query: {} }, {
              status: () => ({ json: (b) => { result = b; } }),
              json: (b) => { result = b; }
            });
            return respond(200, result || []);
          }
          if (p.endsWith('/requests/od/all')) {
            let result = null;
            requestController.getAllODs({ user: adminUser, query: {} }, {
              status: () => ({ json: (b) => { result = b; } }),
              json: (b) => { result = b; }
            });
            return respond(200, result || []);
          }
          if (method === 'PUT' && p.includes('/requests/leaves/')) {
            const id = Number(p.split('/').pop());
            const body = route.request().postDataJSON();
            let code = 200, payload = null;
            requestController.updateLeaveStatus({ user: adminUser, params: { id }, body }, {
              status: (c) => ({ json: (b) => { code = c; payload = b; } }),
              json: (b) => { payload = b; }
            });
            return respond(code, payload);
          }
          if (method === 'PUT' && p.includes('/requests/od/')) {
            const id = Number(p.split('/').pop());
            const body = route.request().postDataJSON();
            let code = 200, payload = null;
            requestController.updateODStatus({ user: adminUser, params: { id }, body }, {
              status: (c) => ({ json: (b) => { code = c; payload = b; } }),
              json: (b) => { payload = b; }
            });
            return respond(code, payload);
          }
          return respond(200, []);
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
        localStorage.setItem('token', 'valid-admin-token');
        localStorage.setItem('user', JSON.stringify(u));
      }, adminUser);
      await page.goto(`${url}/dashboard`, { waitUntil: 'networkidle' });
      return { context, page };
    }

    // 1. Desktop (1366x900): Approve Leave 1 & Approve OD 1 -> verify immediate removal while Leave 2 & OD 2 remain
    {
      const { context, page } = await setupAdminPage({ width: 1366, height: 900 });
      await page.getByTestId('admin-card-pending-leaves').click();
      await page.getByTestId(`modal-staff-leave-row-${leave1Id}`).waitFor({ state: 'visible' });
      await page.getByTestId(`modal-staff-leave-row-${leave2Id}`).waitFor({ state: 'visible' });

      // Approve Leave 1 -> disappears immediately, Leave 2 remains
      await page.getByTestId(`modal-approve-leave-${leave1Id}`).click();
      await page.getByTestId(`modal-staff-leave-row-${leave1Id}`).waitFor({ state: 'hidden' });
      assert.strictEqual(await page.getByTestId(`modal-staff-leave-row-${leave2Id}`).isVisible(), true, 'Other pending leave must stay visible');
      await page.getByTestId('modal-return-dashboard-btn').click();

      // Approve OD 1 -> disappears immediately, OD 2 remains
      await page.getByTestId('admin-card-pending-ods').click();
      await page.getByTestId(`modal-staff-od-row-${od1Id}`).waitFor({ state: 'visible' });
      await page.getByTestId(`modal-staff-od-row-${od2Id}`).waitFor({ state: 'visible' });
      await page.getByTestId(`modal-approve-od-${od1Id}`).click();
      await page.getByTestId(`modal-staff-od-row-${od1Id}`).waitFor({ state: 'hidden' });
      assert.strictEqual(await page.getByTestId(`modal-staff-od-row-${od2Id}`).isVisible(), true, 'Other pending OD must stay visible');
      await page.getByTestId('modal-return-dashboard-btn').click();

      // Verify Approved Report preserves both Leave 1 and OD 1
      await page.getByTestId('admin-card-approved-requests').click();
      await page.getByTestId(`report-row-leave-${leave1Id}`).waitFor({ state: 'visible' });
      await page.getByTestId(`report-row-od-${od1Id}`).waitFor({ state: 'visible' });
      await page.getByTestId('modal-return-dashboard-btn').click();

      // Hard refresh -> Leave 1 & OD 1 stay absent from pending and present in Approved report
      await page.reload({ waitUntil: 'networkidle' });
      await page.getByTestId('admin-card-pending-leaves').click();
      assert.strictEqual(await page.getByTestId(`modal-staff-leave-row-${leave1Id}`).count(), 0);
      assert.strictEqual(await page.getByTestId(`modal-staff-leave-row-${leave2Id}`).isVisible(), true);
      await page.getByTestId('modal-return-dashboard-btn').click();

      console.log('[PASS] Desktop (1366x900) immediate approval removal, preservation of other pending items, and refresh persistence verified.');
      await context.close();
    }

    // 2. Tablet (768x1024): Reject Leave 2 -> disappears immediately and appears in Rejected report
    {
      const { context, page } = await setupAdminPage({ width: 768, height: 1024 });
      await page.getByTestId('admin-card-pending-leaves').click();
      await page.getByTestId(`modal-reject-leave-${leave2Id}`).click();
      await page.getByTestId(`modal-staff-leave-row-${leave2Id}`).waitFor({ state: 'hidden' });
      await page.getByTestId('modal-return-dashboard-btn').click();

      await page.getByTestId('admin-card-rejected-requests').click();
      await page.getByTestId(`report-row-leave-${leave2Id}`).waitFor({ state: 'visible' });
      await page.getByTestId('modal-return-dashboard-btn').click();
      console.log('[PASS] Tablet (768x1024) immediate rejection removal and report preservation verified.');
      await context.close();
    }

    // 3. Mobile (375x812): Reject OD 2 + simulate logout/login -> all decisions persisted cleanly
    {
      const { context, page } = await setupAdminPage({ width: 375, height: 812 });
      await page.getByTestId('admin-card-pending-ods').click();
      await page.getByTestId(`modal-reject-od-${od2Id}`).click();
      await page.getByTestId(`modal-staff-od-row-${od2Id}`).waitFor({ state: 'hidden' });
      await page.getByTestId('modal-return-dashboard-btn').click();

      // Simulate logout + login again
      await page.evaluate((u) => {
        localStorage.clear();
        localStorage.setItem('token', 'valid-admin-token-2');
        localStorage.setItem('user', JSON.stringify(u));
      }, adminUser);
      await page.goto(`${url}/dashboard`, { waitUntil: 'networkidle' });

      await page.getByTestId('admin-card-approved-requests').click();
      await page.getByTestId(`report-row-leave-${leave1Id}`).waitFor({ state: 'visible' });
      await page.getByTestId(`report-row-od-${od1Id}`).waitFor({ state: 'visible' });
      await page.getByTestId('modal-return-dashboard-btn').click();

      await page.getByTestId('admin-card-rejected-requests').click();
      await page.getByTestId(`report-row-leave-${leave2Id}`).waitFor({ state: 'visible' });
      await page.getByTestId(`report-row-od-${od2Id}`).waitFor({ state: 'visible' });
      await page.getByTestId('modal-return-dashboard-btn').click();

      console.log('[PASS] Mobile (375x812) immediate rejection removal and logout/login persistence verified.');
      await context.close();
    }

    // Verify permanent DB state & audit logs
    assert.strictEqual(db.prepare('SELECT status FROM leaves WHERE id = ?').get(leave1Id).status, 'approved');
    assert.strictEqual(db.prepare('SELECT status FROM leaves WHERE id = ?').get(leave2Id).status, 'rejected');
    assert.strictEqual(db.prepare('SELECT status FROM od_requests WHERE id = ?').get(od1Id).status, 'approved');
    assert.strictEqual(db.prepare('SELECT status FROM od_requests WHERE id = ?').get(od2Id).status, 'rejected');
    const logsCount = db.prepare(
      "SELECT COUNT(*) AS c FROM approval_audit_logs WHERE (request_type = 'leave' AND request_id IN (?, ?)) OR (request_type = 'od' AND request_id IN (?, ?))"
    ).get(leave1Id, leave2Id, od1Id, od2Id).c;
    assert.strictEqual(logsCount, 4, 'All 4 decisions must be recorded in approval_audit_logs');

    console.log('[TEST SUCCESS] All 9 Admin Dashboard approval & rejection removal requirements verified across Desktop, Tablet, Mobile, and SQLite!');
  } finally {
    await browser.close();
    server.close();
    db.prepare("DELETE FROM approval_audit_logs WHERE (request_type = 'leave' AND request_id IN (?, ?)) OR (request_type = 'od' AND request_id IN (?, ?))").run(leave1Id, leave2Id, od1Id, od2Id);
    db.prepare('DELETE FROM leaves WHERE id IN (?, ?)').run(leave1Id, leave2Id);
    db.prepare('DELETE FROM od_requests WHERE id IN (?, ?)').run(od1Id, od2Id);
  }
  process.exit(0);
})();
