const assert = require('assert');
const db = require('./database');
const requestController = require('./controllers/requestController');

console.log('[TEST] Starting Admin Leave & OD Approval Flow and Persistence Verification...');

// 1. Ensure test staff user exists
let testStaff = db.prepare("SELECT * FROM users WHERE phone = '6360670247'").get();
if (!testStaff) {
    testStaff = db.prepare("SELECT * FROM users WHERE role = 'staff' LIMIT 1").get();
}
assert(testStaff, 'A valid staff user must exist for testing leave/OD flows.');
const staffId = testStaff.id;

// 2. Insert test leave and test OD in pending state
const todayStr = new Date().toISOString().split('T')[0];
const testLeaveResult = db.prepare(`
    INSERT INTO leaves (user_id, start_date, end_date, type, reason, status)
    VALUES (?, ?, ?, 'Casual', 'Test Leave Approval Removal', 'pending')
`).run(staffId, todayStr, todayStr);
const testLeaveId = testLeaveResult.lastInsertRowid;

const testODResult = db.prepare(`
    INSERT INTO od_requests (user_id, date, place, purpose, status)
    VALUES (?, ?, 'Bangalore Conference', 'Official CLE Duty', 'pending')
`).run(staffId, todayStr);
const testODId = testODResult.lastInsertRowid;

console.log(`[TEST SETUP] Inserted test leave ID: ${testLeaveId}, test OD ID: ${testODId}`);

// Verify both appear in pending queries
const initialPendingLeaves = db.prepare("SELECT * FROM leaves WHERE status = 'pending' AND id = ?").all(testLeaveId);
assert.strictEqual(initialPendingLeaves.length, 1, 'Leave must be in pending status before review.');

const initialPendingODs = db.prepare("SELECT * FROM od_requests WHERE status = 'pending' AND id = ?").all(testODId);
assert.strictEqual(initialPendingODs.length, 1, 'OD must be in pending status before review.');

// 3. Admin approves the leave
const mockReqLeave = {
    user: { id: 155, role: 'admin', phone: '9448378417' },
    params: { id: testLeaveId },
    body: { status: 'approved', remarks: 'Authorized by System Administrator' }
};

let leaveResJson = null;
const mockResLeave = {
    json: (data) => { leaveResJson = data; return mockResLeave; },
    status: (code) => {
        return {
            json: (data) => { leaveResJson = { code, ...data }; return mockResLeave; }
        };
    }
};

requestController.updateLeaveStatus(mockReqLeave, mockResLeave);

// 4. Verify leave is approved in DB and audit log created
const updatedLeave = db.prepare("SELECT * FROM leaves WHERE id = ?").get(testLeaveId);
assert.strictEqual(updatedLeave.status, 'approved', 'Leave status must be approved in DB.');

const leaveAuditLog = db.prepare("SELECT * FROM approval_audit_logs WHERE request_type = 'leave' AND request_id = ?").get(testLeaveId);
assert(leaveAuditLog, 'Approval audit log must record leave decision.');
assert.strictEqual(leaveAuditLog.new_status, 'approved', 'Audit log must record new_status as approved.');

// Verify it is EXCLUDED from pending leaves query
const pendingLeavesAfter = db.prepare("SELECT * FROM leaves WHERE (status IS NULL OR status = 'pending') AND id = ?").all(testLeaveId);
assert.strictEqual(pendingLeavesAfter.length, 0, 'Approved leave must NOT appear in pending list.');

// 5. Admin rejects the OD request
const mockReqOD = {
    user: { id: 155, role: 'admin', phone: '9448378417' },
    params: { id: testODId },
    body: { status: 'rejected', remarks: 'Schedule clash' }
};

let odResJson = null;
const mockResOD = {
    json: (data) => { odResJson = data; return mockResOD; },
    status: (code) => {
        return {
            json: (data) => { odResJson = { code, ...data }; return mockResOD; }
        };
    }
};

requestController.updateODStatus(mockReqOD, mockResOD);

// 6. Verify OD is rejected in DB and audit log created
const updatedOD = db.prepare("SELECT * FROM od_requests WHERE id = ?").get(testODId);
assert.strictEqual(updatedOD.status, 'rejected', 'OD status must be rejected in DB.');

const odAuditLog = db.prepare("SELECT * FROM approval_audit_logs WHERE request_type = 'od' AND request_id = ?").get(testODId);
assert(odAuditLog, 'Approval audit log must record OD decision.');
assert.strictEqual(odAuditLog.new_status, 'rejected', 'Audit log must record new_status as rejected.');

// Verify it is EXCLUDED from pending ODs query
const pendingODsAfter = db.prepare("SELECT * FROM od_requests WHERE (status IS NULL OR status = 'pending') AND id = ?").all(testODId);
assert.strictEqual(pendingODsAfter.length, 0, 'Rejected OD must NOT appear in pending list.');

// 7. Cleanup test records
db.prepare("DELETE FROM approval_audit_logs WHERE request_id IN (?, ?)").run(testLeaveId, testODId);
db.prepare("DELETE FROM leaves WHERE id = ?").run(testLeaveId);
db.prepare("DELETE FROM od_requests WHERE id = ?").run(testODId);

console.log('[TEST SUCCESS] All Admin Leave & OD approval, audit logging, filtering, and persistence checks passed!');
process.exit(0);
