const http = require('http');
const fs = require('fs');
const path = require('path');
const { chromium } = require('@playwright/test');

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
  const { server, url } = await startStaticServer();
  console.log('[VERIFY] Static server listening at', url);
  const browser = await chromium.launch({ headless: true });

  try {
    const adminUser = { id: 155, name: 'System Administrator', phone: '9448378417', role: 'admin' };
    const principalUser = { id: 2, name: 'Principal', phone: '8888888888', role: 'hoi' };

    const mockReport = [
      { id: 1076, name: 'Sushma Chonchannavar', phone: '6360670247', department: 'B.Sc.', role: 'staff', status: 'present', punch_in: '09:05:12 am', punch_out: '-' },
      { id: 1077, name: 'Test Absent Staff', phone: '9876543210', department: 'M.Sc.', role: 'staff', status: 'absent', punch_in: '-', punch_out: '-' }
    ];
    const mockLeaves = [
      { id: 10, user_id: 1076, name: 'Sushma Chonchannavar', role: 'STAFF', department: 'B.Sc.', type: 'Casual', start_date: '2026-12-02', end_date: '2026-12-02', reason: 'Personal', status: 'pending' },
      { id: 11, user_id: 1076, name: 'Sushma Chonchannavar', role: 'STAFF', department: 'B.Sc.', type: 'Sick', start_date: '2026-11-28', end_date: '2026-11-28', reason: 'Fever', status: 'approved', reviewer_name: 'System Administrator' }
    ];
    const mockODs = [
      { id: 20, user_id: 1076, name: 'Sushma Chonchannavar', role: 'STAFF', department: 'B.Sc.', place: 'Belagavi', date: '2026-12-03', purpose: 'Conference', status: 'pending' },
      { id: 21, user_id: 1076, name: 'Sushma Chonchannavar', role: 'STAFF', department: 'B.Sc.', place: 'Hubballi', date: '2026-11-27', purpose: 'Seminar', status: 'rejected', reviewer_name: 'System Administrator' }
    ];

    async function runForUser(userObj, label, cards, viewport = { width: 1366, height: 900 }) {
      const context = await browser.newContext({ viewport });
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', err => errors.push(`PAGEERROR: ${err.message}`));
      page.on('console', msg => {
        if (msg.type() === 'error') errors.push(`CONSOLE_ERR: ${msg.text()}`);
      });

      await page.route('**/*', async (route) => {
        const reqUrl = route.request().url();
        const u = new URL(reqUrl);
        if (u.pathname.startsWith('/api/')) {
          const p = u.pathname;
          const json = (b) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(b) });
          if (p.endsWith('/auth/verify-token')) return json({ user: userObj });
          if (p.includes('/reports/daily')) return json({ report: mockReport, summary: { totalStaff: 2, present: 1, absent: 1, onLeave: 0, onOD: 0 } });
          if (p.includes('/reports/staff-count')) return json({ totalStaff: 2 });
          if (p.includes('/requests/leaves/all')) return json(mockLeaves);
          if (p.includes('/requests/od/all')) return json(mockODs);
          return json([]);
        }
        if (u.origin === url) {
          let filePath = path.join(distDir, u.pathname === '/' ? 'index.html' : u.pathname);
          if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
            filePath = path.join(distDir, 'index.html');
          }
          const ext = path.extname(filePath);
          return route.fulfill({
            status: 200,
            contentType: mimeTypes[ext] || 'application/octet-stream',
            body: fs.readFileSync(filePath)
          });
        }
        return route.abort();
      });

      await page.goto(`${url}/login`, { waitUntil: 'domcontentloaded' });
      await page.evaluate((u) => {
        localStorage.setItem('token', 'valid-token');
        localStorage.setItem('user', JSON.stringify(u));
      }, userObj);

      await page.goto(`${url}/dashboard`, { waitUntil: 'networkidle' });
      console.log(`[${label}] Loaded dashboard. Errors so far:`, errors.length);

      for (const c of cards) {
        const loc = page.getByTestId(c.testId);
        await loc.waitFor({ state: 'visible', timeout: 5000 });
        await loc.click();
        const modal = page.getByTestId('principal-details-modal');
        await modal.waitFor({ state: 'visible', timeout: 3000 });
        const title = await page.getByTestId('modal-title').innerText();
        const tableVisible = await page.getByTestId(c.tableId).isVisible();
        const rowVisible = c.rowId ? await page.getByTestId(c.rowId).isVisible() : true;
        console.log(`[${label}] Clicked ${c.testId} -> modal="${title}", table(${c.tableId})=${tableVisible}, row=${rowVisible}`);
        if (!tableVisible || !rowVisible) throw new Error(`${c.tableId} or ${c.rowId} was not visible!`);
        await page.getByTestId('modal-close-btn').click();
        await modal.waitFor({ state: 'hidden', timeout: 3000 });
      }
      if (errors.length > 0) console.log(`[${label}] Console/Page errors:`, errors);
      await context.close();
    }

    await runForUser(adminUser, 'ADMIN-DESKTOP', [
      { testId: 'admin-card-total-staff', tableId: 'modal-total-staff-table' },
      { testId: 'admin-card-pending-leaves', tableId: 'modal-pending-leaves-table', rowId: 'modal-staff-leave-row-10' },
      { testId: 'admin-card-pending-ods', tableId: 'modal-pending-ods-table', rowId: 'modal-staff-od-row-20' },
      { testId: 'admin-card-approved-requests', tableId: 'modal-application-reports-table', rowId: 'report-row-leave-11' },
      { testId: 'admin-card-rejected-requests', tableId: 'modal-application-reports-table', rowId: 'report-row-od-21' }
    ], { width: 1366, height: 900 });

    await runForUser(adminUser, 'ADMIN-MOBILE', [
      { testId: 'admin-card-total-staff', tableId: 'modal-total-staff-table' },
      { testId: 'admin-card-pending-leaves', tableId: 'modal-pending-leaves-table', rowId: 'modal-staff-leave-row-10' },
      { testId: 'admin-card-pending-ods', tableId: 'modal-pending-ods-table', rowId: 'modal-staff-od-row-20' },
      { testId: 'admin-card-approved-requests', tableId: 'modal-application-reports-table', rowId: 'report-row-leave-11' },
      { testId: 'admin-card-rejected-requests', tableId: 'modal-application-reports-table', rowId: 'report-row-od-21' }
    ], { width: 375, height: 812 });

    await runForUser(principalUser, 'PRINCIPAL-DESKTOP', [
      { testId: 'card-total-staff', tableId: 'modal-total-staff-table' },
      { testId: 'card-present-today', tableId: 'modal-present-staff-table' },
      { testId: 'card-absent-today', tableId: 'modal-absent-staff-table' },
      { testId: 'card-pending-leaves', tableId: 'modal-pending-leaves-table' },
      { testId: 'card-pending-ods', tableId: 'modal-pending-ods-table' }
    ], { width: 1366, height: 900 });

    console.log('[VERIFY SUCCESS] All Admin & Principal cards click and open modals cleanly in Chromium!');
  } finally {
    await browser.close();
    server.close();
  }
})();
