/**
 * College Holiday Calendar & Monthly Working Days Calculation Utility
 * Handles Sundays, government/college holidays, leap years, and varying month lengths.
 */

const { getKolkataDate } = require('./time');

const FIXED_ANNUAL_HOLIDAYS = [
    { mmdd: '01-26', name: 'Republic Day', type: 'government' },
    { mmdd: '05-01', name: 'May Day (Labour Day)', type: 'government' },
    { mmdd: '08-15', name: 'Independence Day', type: 'government' },
    { mmdd: '10-02', name: 'Gandhi Jayanthi', type: 'government' },
    { mmdd: '11-01', name: 'Karnataka Rajyotsava', type: 'government' },
    { mmdd: '12-25', name: 'Christmas Day', type: 'government' }
];

function pad2(n) {
    return String(n).padStart(2, '0');
}

/**
 * Computes exact number of days in a calendar month (handles Feb & leap years).
 */
function getDaysInMonth(year, month) {
    return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/**
 * Computes total working days, Sundays, and holidays for (year, month)
 * without double-counting holidays that fall on Sundays.
 */
function getMonthlyWorkingDaysInfo(year, month, db) {
    const daysInMonth = getDaysInMonth(year, month);
    const monthStr = pad2(month);
    const startDate = `${year}-${monthStr}-01`;
    const endDate = `${year}-${monthStr}-${pad2(daysInMonth)}`;

    // Load configured holidays from SQLite holidays table
    const holidayMap = new Map();
    try {
        const dbRows = db.prepare(`
            SELECT date, name, type
            FROM holidays
            WHERE date BETWEEN ? AND ?
            ORDER BY date ASC
        `).all(startDate, endDate);
        for (const row of dbRows) {
            holidayMap.set(row.date, { date: row.date, name: row.name, type: row.type || 'government' });
        }
    } catch (err) {
        console.warn('[CALENDAR] Could not query holidays table:', err.message);
    }

    // Ensure fixed national/state annual statutory holidays are always accounted for across any year
    for (const fixed of FIXED_ANNUAL_HOLIDAYS) {
        if (fixed.mmdd.startsWith(`${monthStr}-`)) {
            const fullDate = `${year}-${fixed.mmdd}`;
            if (!holidayMap.has(fullDate)) {
                holidayMap.set(fullDate, { date: fullDate, name: fixed.name, type: fixed.type });
            }
        }
    }

    let sundaysCount = 0;
    let holidaysCount = 0;
    const workingDates = [];
    const holidays = [];

    for (let day = 1; day <= daysInMonth; day++) {
        const dateObj = new Date(Date.UTC(year, month - 1, day));
        const dateStr = `${year}-${monthStr}-${pad2(day)}`;
        const isSunday = dateObj.getUTCDay() === 0;
        const holiday = holidayMap.get(dateStr);

        if (isSunday) {
            sundaysCount++;
            if (holiday) {
                holidays.push({ ...holiday, onSunday: true });
            }
            continue;
        }

        if (holiday) {
            holidaysCount++;
            holidays.push({ ...holiday, onSunday: false });
            continue;
        }

        workingDates.push(dateStr);
    }

    return {
        month,
        year,
        startDate,
        endDate,
        daysInMonth,
        totalWorkingDays: workingDates.length,
        sundaysCount,
        holidaysCount,
        holidays,
        workingDates
    };
}

/**
 * Computes per-staff monthly attendance aggregates:
 * - Total Working Days (entire month excluding Sundays & holidays)
 * - Actual Present Days (distinct attendance dates in the month)
 * - Absent Days (ONLY completed past working days strictly before todayStr without
 *   attendance, approved Leave, or approved OD; never counts today or future dates)
 */
function computeMonthlyStaffSummary(year, month, db, referenceDate = new Date()) {
    const calendarInfo = getMonthlyWorkingDaysInfo(year, month, db);
    const { startDate, endDate, totalWorkingDays, workingDates } = calendarInfo;
    const todayStr = typeof referenceDate === 'string' ? referenceDate : getKolkataDate(referenceDate);
    const completedWorkingDates = workingDates.filter((d) => d < todayStr);

    const staffList = db.prepare(`
        SELECT id, name, department, employee_id, role, status
        FROM users
        WHERE LOWER(role) = 'staff' AND status IN ('active', 'approved')
        ORDER BY id ASC
    `).all();

    const attendanceRows = db.prepare(`
        SELECT DISTINCT a.user_id, a.date
        FROM attendance a
        JOIN users u ON a.user_id = u.id
        WHERE LOWER(u.role) = 'staff'
          AND u.status IN ('active', 'approved')
          AND a.date BETWEEN ? AND ?
          AND LOWER(COALESCE(a.status, 'present')) != 'absent'
    `).all(startDate, endDate);

    const approvedLeaveRows = db.prepare(`
        SELECT user_id, start_date, end_date
        FROM leaves
        WHERE status = 'approved'
          AND start_date <= ?
          AND end_date >= ?
    `).all(endDate, startDate);

    const approvedOdRows = db.prepare(`
        SELECT user_id, date
        FROM od_requests
        WHERE status = 'approved'
          AND date BETWEEN ? AND ?
    `).all(startDate, endDate);

    const presentMap = new Map();
    for (const row of attendanceRows) {
        if (!presentMap.has(row.user_id)) presentMap.set(row.user_id, new Set());
        presentMap.get(row.user_id).add(row.date);
    }

    const leaveMap = new Map();
    for (const row of approvedLeaveRows) {
        if (!leaveMap.has(row.user_id)) leaveMap.set(row.user_id, []);
        leaveMap.get(row.user_id).push({ start: row.start_date, end: row.end_date });
    }

    const odMap = new Map();
    for (const row of approvedOdRows) {
        if (!odMap.has(row.user_id)) odMap.set(row.user_id, new Set());
        odMap.get(row.user_id).add(row.date);
    }

    const staffSummary = staffList.map((staff) => {
        const presentDates = presentMap.get(staff.id) || new Set();
        const leaveRanges = leaveMap.get(staff.id) || [];
        const odDates = odMap.get(staff.id) || new Set();

        const actualPresentDays = presentDates.size;
        let absentDays = 0;

        for (const workDate of completedWorkingDates) {
            if (presentDates.has(workDate)) continue;
            if (odDates.has(workDate)) continue;
            const onApprovedLeave = leaveRanges.some((r) => workDate >= r.start && workDate <= r.end);
            if (onApprovedLeave) continue;
            absentDays++;
        }

        return {
            id: staff.id,
            name: staff.name,
            department: staff.department || 'Academic',
            employee_id: staff.employee_id || null,
            role: staff.role,
            totalWorkingDays,
            actualPresentDays,
            absentDays
        };
    });

    return {
        ...calendarInfo,
        completedWorkingDays: completedWorkingDates.length,
        asOfDate: todayStr,
        staffSummary
    };
}

function parseUTCDate(dateStr) {
    const [y, m, d] = dateStr.split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, d));
}

function countCalendarDaysInclusive(startStr, endStr) {
    if (!startStr || !endStr || endStr < startStr) return 0;
    const ms = parseUTCDate(endStr).getTime() - parseUTCDate(startStr).getTime();
    return Math.round(ms / 86400000) + 1;
}

function enumerateDatesInRange(startStr, endStr) {
    const dates = [];
    if (!startStr || !endStr || endStr < startStr) return dates;
    const cur = parseUTCDate(startStr);
    const endMs = parseUTCDate(endStr).getTime();
    while (cur.getTime() <= endMs) {
        const y = cur.getUTCFullYear();
        const m = pad2(cur.getUTCMonth() + 1);
        const d = pad2(cur.getUTCDate());
        dates.push(`${y}-${m}-${d}`);
        cur.setUTCDate(cur.getUTCDate() + 1);
    }
    return dates;
}

/**
 * Computes Monthly Leave & OD Register for Admin and Principal dashboards:
 * - Preserves all Pending, Approved, and Rejected applications in separate lists
 * - Computes total Leave days and OD days per staff member for the selected month
 * - Respects existing Admin & Principal role permissions
 */
function computeMonthlyLeaveODRegister(year, month, db, viewerUser = {}) {
    const daysInMonth = getDaysInMonth(year, month);
    const monthStr = pad2(month);
    const startDate = `${year}-${monthStr}-01`;
    const endDate = `${year}-${monthStr}-${pad2(daysInMonth)}`;

    const viewerRole = (viewerUser.role || '').toLowerCase();
    const isPrincipal = viewerRole === 'hoi' || viewerRole === 'principal';

    let leaveConditions = ['l.start_date <= ?', 'l.end_date >= ?'];
    let leaveParams = [endDate, startDate];
    let odConditions = ['o.date BETWEEN ? AND ?'];
    let odParams = [startDate, endDate];

    if (isPrincipal) {
        leaveConditions.push("UPPER(COALESCE(l.role, 'STAFF')) = 'STAFF'");
        if (viewerUser.id) {
            leaveConditions.push('l.user_id != ?');
            leaveParams.push(viewerUser.id);
        }
        odConditions.push("UPPER(COALESCE(o.role, 'STAFF')) = 'STAFF'");
        if (viewerUser.id) {
            odConditions.push('o.user_id != ?');
            odParams.push(viewerUser.id);
        }
    }

    const leaveRows = db.prepare(`
        SELECT l.id, l.user_id, l.type, l.start_date, l.end_date, l.reason, l.status, l.role,
               l.created_at, l.reviewed_by, l.decision_time, l.decision_reason,
               u.name AS staff_name, u.department, u.employee_id, u.phone,
               rev.name AS reviewer_name
        FROM leaves l
        LEFT JOIN users u ON l.user_id = u.id
        LEFT JOIN users rev ON l.reviewed_by = rev.id
        WHERE ${leaveConditions.join(' AND ')}
        ORDER BY l.start_date DESC, l.id DESC
    `).all(...leaveParams);

    const odRows = db.prepare(`
        SELECT o.id, o.user_id, o.purpose, o.place, o.date, o.status, o.role,
               o.document_name, o.document_path, o.document_mime, o.document_size, o.uploaded_at, o.created_at,
               CASE WHEN (o.document_path IS NOT NULL AND TRIM(o.document_path) != '')
                      OR EXISTS (SELECT 1 FROM od_documents d WHERE d.od_id = o.id)
                    THEN 1 ELSE 0 END AS has_attachment,
               o.reviewed_by, o.decision_time, o.decision_reason,
               u.name AS staff_name, u.department, u.employee_id, u.phone,
               rev.name AS reviewer_name
        FROM od_requests o
        LEFT JOIN users u ON o.user_id = u.id
        LEFT JOIN users rev ON o.reviewed_by = rev.id
        WHERE ${odConditions.join(' AND ')}
        ORDER BY o.date DESC, o.id DESC
    `).all(...odParams);

    const staffRows = db.prepare(`
        SELECT id, name, department, employee_id, role
        FROM users
        WHERE LOWER(role) = 'staff' AND status IN ('active', 'approved')
        ORDER BY id ASC
    `).all();

    const staffMap = new Map();
    const ensureStaffBucket = (u) => {
        if (!staffMap.has(u.id)) {
            staffMap.set(u.id, {
                id: u.id,
                name: u.name || 'Staff Member',
                department: u.department || 'Academic',
                employee_id: u.employee_id || null,
                role: u.role || 'staff',
                approvedLeaveDates: new Set(),
                approvedODDates: new Set(),
                pendingLeaveDates: new Set(),
                pendingODDates: new Set(),
                pendingCount: 0,
                approvedCount: 0,
                rejectedCount: 0,
                totalApplications: 0
            });
        }
        return staffMap.get(u.id);
    };

    for (const s of staffRows) {
        ensureStaffBucket(s);
    }

    const pending = [];
    const approved = [];
    const rejected = [];

    const pushByStatus = (entry) => {
        if (entry.status === 'approved') approved.push(entry);
        else if (entry.status === 'rejected') rejected.push(entry);
        else pending.push(entry);
    };

    for (const l of leaveRows) {
        const status = (l.status || 'pending').toLowerCase().trim();
        const durationDays = countCalendarDaysInclusive(l.start_date, l.end_date);
        const clampedStart = l.start_date > startDate ? l.start_date : startDate;
        const clampedEnd = l.end_date < endDate ? l.end_date : endDate;
        const daysInSelectedMonth = countCalendarDaysInclusive(clampedStart, clampedEnd);

        const entry = {
            uid: `leave-${l.id}`,
            id: l.id,
            user_id: l.user_id,
            category: 'leave',
            categoryLabel: 'Leave',
            staffName: l.staff_name || 'Staff Member',
            department: l.department || 'Academic',
            employee_id: l.employee_id || null,
            typeOrPlace: l.type || 'Leave',
            applicationDate: l.created_at || l.decision_time || l.start_date,
            startDate: l.start_date,
            endDate: l.end_date,
            durationDays,
            daysInSelectedMonth,
            reason: l.reason || '—',
            status,
            reviewerName: l.reviewer_name || null,
            decisionTime: l.decision_time || null,
            decisionReason: l.decision_reason || null
        };
        pushByStatus(entry);

        const bucket = ensureStaffBucket({
            id: l.user_id,
            name: l.staff_name,
            department: l.department,
            employee_id: l.employee_id,
            role: l.role || 'staff'
        });
        bucket.totalApplications++;
        if (status === 'approved') {
            bucket.approvedCount++;
            for (const d of enumerateDatesInRange(clampedStart, clampedEnd)) {
                bucket.approvedLeaveDates.add(d);
            }
        } else if (status === 'rejected') {
            bucket.rejectedCount++;
        } else {
            bucket.pendingCount++;
            for (const d of enumerateDatesInRange(clampedStart, clampedEnd)) {
                bucket.pendingLeaveDates.add(d);
            }
        }
    }

    for (const o of odRows) {
        const status = (o.status || 'pending').toLowerCase().trim();
        const entry = {
            uid: `od-${o.id}`,
            id: o.id,
            user_id: o.user_id,
            category: 'od',
            categoryLabel: 'Official Duty (OD)',
            staffName: o.staff_name || 'Staff Member',
            department: o.department || 'Academic',
            employee_id: o.employee_id || null,
            typeOrPlace: o.place || 'Official Duty',
            applicationDate: o.created_at || o.uploaded_at || o.decision_time || o.date,
            startDate: o.date,
            endDate: o.date,
            durationDays: 1,
            daysInSelectedMonth: 1,
            reason: o.purpose || '—',
            documentName: o.document_name || null,
            documentPath: o.document_path || null,
            documentMime: o.document_mime || null,
            documentSize: o.document_size || null,
            hasAttachment: Boolean(o.has_attachment || o.document_path || o.document_name),
            status,
            reviewerName: o.reviewer_name || null,
            decisionTime: o.decision_time || null,
            decisionReason: o.decision_reason || null
        };
        pushByStatus(entry);

        const bucket = ensureStaffBucket({
            id: o.user_id,
            name: o.staff_name,
            department: o.department,
            employee_id: o.employee_id,
            role: o.role || 'staff'
        });
        bucket.totalApplications++;
        if (status === 'approved') {
            bucket.approvedCount++;
            bucket.approvedODDates.add(o.date);
        } else if (status === 'rejected') {
            bucket.rejectedCount++;
        } else {
            bucket.pendingCount++;
            bucket.pendingODDates.add(o.date);
        }
    }

    const byDateDesc = (a, b) => (b.startDate || '').localeCompare(a.startDate || '') || b.id - a.id;
    pending.sort(byDateDesc);
    approved.sort(byDateDesc);
    rejected.sort(byDateDesc);

    const staffRegisterSummary = Array.from(staffMap.values()).map((b) => ({
        id: b.id,
        name: b.name,
        department: b.department,
        employee_id: b.employee_id,
        role: b.role,
        totalLeaveDays: b.approvedLeaveDates.size,
        totalODDays: b.approvedODDates.size,
        pendingLeaveDays: b.pendingLeaveDates.size,
        pendingODDays: b.pendingODDates.size,
        pendingCount: b.pendingCount,
        approvedCount: b.approvedCount,
        rejectedCount: b.rejectedCount,
        totalApplications: b.totalApplications
    }));

    return {
        month,
        year,
        startDate,
        endDate,
        counts: {
            pending: pending.length,
            approved: approved.length,
            rejected: rejected.length,
            total: pending.length + approved.length + rejected.length
        },
        staffSummary: staffRegisterSummary,
        pending,
        approved,
        rejected
    };
}

module.exports = {
    FIXED_ANNUAL_HOLIDAYS,
    getDaysInMonth,
    getMonthlyWorkingDaysInfo,
    computeMonthlyStaffSummary,
    computeMonthlyLeaveODRegister
};
