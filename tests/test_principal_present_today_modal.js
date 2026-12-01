const assert = require('assert');
const fs = require('fs');
const path = require('path');
const db = require('../backend/database');
const reportController = require('../backend/controllers/reportController');
const { getKolkataDate } = require('../backend/utils/time');

console.log('[TEST] Verifying Principal Dashboard Present Today Modal & API Synchronization...');

// 1. Verify Dashboard.jsx shared modal structure, columns, empty state, and close buttons
const dashboardPath = path.resolve(__dirname, '../frontend/src/pages/Dashboard.jsx');
const content = fs.readFileSync(dashboardPath, 'utf8');

assert(content.includes('data-testid="card-present-today"'), 'Principal Present Today card must exist');
assert(content.includes("handleCardClick('present_today')"), 'Principal Present Today card must trigger handleCardClick');
assert(content.includes('data-testid="principal-details-modal"'), 'Must use shared dashboard modal');
assert(content.includes('data-testid="modal-present-staff-table"'), 'Must render modal-present-staff-table');

// Verify required columns
['Staff Member', 'Contact', 'Status', 'Punch In', 'Punch Out'].forEach((col) => {
    assert(content.includes(col), `Present Today table must contain column: ${col}`);
});

// Verify empty-state message & close controls
assert(content.includes('No staff members marked present today.'), 'Must contain exact empty-state message');
assert(content.includes('data-testid="modal-close-btn"'), 'Must have top-right X close button');
assert(content.includes('data-testid="modal-return-dashboard-btn"'), 'Must have footer close/return button');
assert(content.includes('isStaffPresentRecord'), 'Must use unified isStaffPresentRecord helper');

// 2. Verify backend getDailyReport returns identical staff attendance records for Principal and Admin
const staff = db.prepare("SELECT * FROM users WHERE LOWER(role) = 'staff' AND status IN ('active', 'approved') LIMIT 1").get();
assert(staff, 'At least one active staff record must exist in DB');

const today = getKolkataDate(new Date());
const existingForToday = db.prepare('SELECT id FROM attendance WHERE user_id = ? AND date = ?').all(staff.id, today);

let insertedId = null;
if (existingForToday.length === 0) {
    const res = db.prepare(`
        INSERT INTO attendance (user_id, date, punch_in_time, punch_out_time, location_lat, location_lng, is_late, role, status)
        VALUES (?, ?, '09:05:12 am', '04:30:45 pm', 16.423039, 74.530461, 0, 'STAFF', 'present')
    `).run(staff.id, today);
    insertedId = res.lastInsertRowid;
}

try {
    let principalData = null;
    reportController.getDailyReport(
        { user: { id: 2, role: 'hoi' }, query: { date: today } },
        {
            json: (data) => { principalData = data; },
            status: (code) => ({ json: (data) => { principalData = { code, ...data }; } })
        }
    );

    let adminData = null;
    reportController.getDailyReport(
        { user: { id: 155, role: 'admin' }, query: { date: today } },
        {
            json: (data) => { adminData = data; },
            status: (code) => ({ json: (data) => { adminData = { code, ...data }; } })
        }
    );

    assert(principalData && !principalData.code, 'Principal daily report request must succeed');
    assert(adminData && !adminData.code, 'Admin daily report request must succeed');
    assert.deepStrictEqual(principalData.summary, adminData.summary, 'Principal and Admin summaries must match identically');
    assert.deepStrictEqual(principalData.report, adminData.report, 'Principal and Admin report records must match identically');

    const staffEntry = principalData.report.find((u) => u.id === staff.id);
    assert(staffEntry, 'Staff entry must exist in daily report');
    assert.strictEqual(staffEntry.name, staff.name, 'Staff name must match');
    assert.strictEqual(staffEntry.phone, staff.phone, 'Staff phone must match');
    assert(['present', 'late'].includes((staffEntry.status || '').toLowerCase()), 'Staff status must be present/late');
    assert(staffEntry.punch_in && staffEntry.punch_in !== '-', 'Punch-in time must be populated');
    assert(staffEntry.punch_out, 'Punch-out field must be populated');

    console.log('[TEST SUCCESS] Principal Present Today modal structure, columns, empty state, and API parity with Admin verified!');
} finally {
    if (insertedId !== null) {
        db.prepare('DELETE FROM attendance WHERE id = ?').run(insertedId);
    }
}

process.exit(0);
