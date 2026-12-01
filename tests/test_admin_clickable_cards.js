const fs = require('fs');
const assert = require('assert');
const path = require('path');

console.log('[TEST] Verifying Admin Dashboard Clickable Cards & Reports in Dashboard.jsx...');

const dashboardFile = path.resolve(__dirname, '../frontend/src/pages/Dashboard.jsx');
assert(fs.existsSync(dashboardFile), 'Dashboard.jsx must exist');
const content = fs.readFileSync(dashboardFile, 'utf8');

// 1. Check card click handlers
assert(content.includes('data-testid="admin-card-pending-leaves"'), 'Must have admin-card-pending-leaves');
assert(content.includes("handleCardClick('pending_leaves')"), 'Pending leaves card must call handleCardClick');

assert(content.includes('data-testid="admin-card-pending-ods"'), 'Must have admin-card-pending-ods');
assert(content.includes("handleCardClick('pending_ods')"), 'Pending ODs card must call handleCardClick');

assert(content.includes('data-testid="admin-card-approved-requests"'), 'Must have admin-card-approved-requests');
assert(content.includes("handleCardClick('approved_requests')"), 'Approved requests card must call handleCardClick');

assert(content.includes('data-testid="admin-card-rejected-requests"'), 'Must have admin-card-rejected-requests');
assert(content.includes("handleCardClick('rejected_requests')"), 'Rejected requests card must call handleCardClick');

// 2. Check Pending Leave table columns
assert(content.includes('data-testid="modal-pending-leaves-table"'), 'Must have modal-pending-leaves-table');
assert(content.includes('Staff Member') && content.includes('Leave Type') && content.includes('Reason'), 'Pending leaves table must have Staff Member, Leave Type, Reason');
assert(content.includes('Start Date') && content.includes('End Date'), 'Pending leaves table must have Start Date and End Date');
assert(content.includes('Application Date'), 'Pending leaves table must have Application Date');
assert(content.includes('data-testid={`modal-approve-leave-${leave.id}`}'), 'Must have approve leave button');
assert(content.includes('data-testid={`modal-reject-leave-${leave.id}`}'), 'Must have reject leave button');

// 3. Check Pending OD table columns
assert(content.includes('data-testid="modal-pending-ods-table"'), 'Must have modal-pending-ods-table');
assert(content.includes('OD Reason / Place'), 'Pending ODs table must have OD Reason / Place');
assert(content.includes('Purpose'), 'Pending ODs table must have Purpose');
assert(content.includes('Event Date') || content.includes('Date'), 'Pending ODs table must have Date');
assert(content.includes('Application Details'), 'Pending ODs table must have Application Details');
assert(content.includes('data-testid={`modal-approve-od-${od.id}`}'), 'Must have approve OD button');
assert(content.includes('data-testid={`modal-reject-od-${od.id}`}'), 'Must have reject OD button');

// 4. Check Consolidated Applications Report Table & Filter Tabs
assert(content.includes('data-testid="modal-application-reports-table"'), 'Must have modal-application-reports-table');
assert(content.includes('data-testid="tab-all-applications"'), 'Must have tab-all-applications');
assert(content.includes('data-testid="tab-approved-applications"'), 'Must have tab-approved-applications');
assert(content.includes('data-testid="tab-rejected-applications"'), 'Must have tab-rejected-applications');
assert(content.includes('data-testid="tab-pending-leaves"'), 'Must have tab-pending-leaves');
assert(content.includes('data-testid="tab-pending-ods"'), 'Must have tab-pending-ods');

// 5. Check Back to Dashboard navigation
assert(content.includes('data-testid="modal-return-dashboard-btn"'), 'Must have modal-return-dashboard-btn');
assert(content.includes('Back to Dashboard'), 'Must have Back to Dashboard button label');
assert(content.includes('data-testid="modal-header-back-btn"'), 'Must have modal-header-back-btn');

console.log('[TEST SUCCESS] All Admin Dashboard clickable cards, modal reports, and columns verified!');
process.exit(0);
