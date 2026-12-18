/**
 * College Holiday Calendar & Monthly Working Days Calculation Utility
 * Handles Sundays, government/college holidays, leap years, and varying month lengths.
 */

const { getKolkataDate } = require('./time');
const { buildInstituteUserCondition } = require('./institutes');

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
    const sundayDates = [];
    const holidays = [];

    for (let day = 1; day <= daysInMonth; day++) {
        const dateObj = new Date(Date.UTC(year, month - 1, day));
        const dateStr = `${year}-${monthStr}-${pad2(day)}`;
        const isSunday = dateObj.getUTCDay() === 0;
        const holiday = holidayMap.get(dateStr);

        if (isSunday) {
            sundaysCount++;
            sundayDates.push(dateStr);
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
        workingDates,
        sundayDates
    };
}

/**
 * Computes per-staff monthly attendance aggregates:
 * - Total Working Days (entire month excluding Sundays & holidays)
 * - Actual Present Days (distinct attendance dates in the month)
 * - Absent Days (ONLY completed past working days strictly before todayStr without
 *   attendance, approved Leave, or approved OD; never counts today or future dates)
 */
function computeMonthlyStaffSummary(year, month, db, referenceDate = new Date(), options = {}) {
    const calendarInfo = getMonthlyWorkingDaysInfo(year, month, db);
    const { startDate, endDate, totalWorkingDays, workingDates, sundayDates } = calendarInfo;
    const sundayDateSet = new Set(sundayDates);
    const todayStr = typeof referenceDate === 'string' ? referenceDate : getKolkataDate(referenceDate);
    const completedWorkingDates = workingDates.filter((d) => d < todayStr);
    const instFilter = options?.instituteId ? buildInstituteUserCondition('u', options.instituteId) : null;
    const instSql = instFilter ? ` AND ${instFilter.clause}` : '';
    const instParams = instFilter ? instFilter.params : [];

    const hasValidTimestamp = (val) => {
        if (typeof val !== 'string') return false;
        const clean = val.trim();
        return clean !== '' && clean !== '-' && clean !== '—';
    };

    const staffList = db.prepare(`
        SELECT u.id, u.name, u.department, u.college, u.institute_id, u.employee_id, u.role, u.status
        FROM users u
        WHERE LOWER(u.role) = 'staff' AND u.status IN ('active', 'approved')${instSql}
        ORDER BY u.id ASC
    `).all(...instParams);

    const attendanceRows = db.prepare(`
        SELECT a.user_id, a.date, a.punch_in_time, a.punch_in_utc, a.punch_out_time, a.punch_out_utc, a.status
        FROM attendance a
        JOIN users u ON a.user_id = u.id
        WHERE LOWER(u.role) = 'staff'
          AND u.status IN ('active', 'approved')
          AND a.date BETWEEN ? AND ?
          AND LOWER(COALESCE(a.status, 'present')) != 'absent'${instSql}
    `).all(startDate, endDate, ...instParams);

    const approvedLeaveRows = db.prepare(`
        SELECT l.user_id, l.start_date, l.end_date
        FROM leaves l
        JOIN users u ON l.user_id = u.id
        WHERE l.status = 'approved'
          AND l.start_date <= ?
          AND l.end_date >= ?${instSql}
    `).all(endDate, startDate, ...instParams);

    const approvedOdRows = db.prepare(`
        SELECT o.user_id, COALESCE(o.start_date, o.date) AS start_date, COALESCE(o.end_date, o.date) AS end_date
        FROM od_requests o
        JOIN users u ON o.user_id = u.id
        WHERE o.status = 'approved'
          AND COALESCE(o.start_date, o.date) <= ?
          AND COALESCE(o.end_date, o.date) >= ?${instSql}
    `).all(endDate, startDate, ...instParams);

    const presentMap = new Map();
    const sundayDutyMap = new Map();
    for (const row of attendanceRows) {
        if (!presentMap.has(row.user_id)) presentMap.set(row.user_id, new Set());
        presentMap.get(row.user_id).add(row.date);

        // Count only completed and valid Sunday attendance records once per Sunday
        if (sundayDateSet.has(row.date)) {
            const hasValidIn = hasValidTimestamp(row.punch_in_time) || hasValidTimestamp(row.punch_in_utc);
            const hasCompletedOut = hasValidTimestamp(row.punch_out_time) || hasValidTimestamp(row.punch_out_utc);
            if (hasValidIn && hasCompletedOut) {
                if (!sundayDutyMap.has(row.user_id)) sundayDutyMap.set(row.user_id, new Set());
                sundayDutyMap.get(row.user_id).add(row.date);
            }
        }
    }

    const leaveMap = new Map();
    for (const row of approvedLeaveRows) {
        if (!leaveMap.has(row.user_id)) leaveMap.set(row.user_id, []);
        leaveMap.get(row.user_id).push({ start: row.start_date, end: row.end_date });
    }

    const odMap = new Map();
    for (const row of approvedOdRows) {
        if (!odMap.has(row.user_id)) odMap.set(row.user_id, new Set());
        for (const d of enumerateDatesInRange(row.start_date, row.end_date)) {
            odMap.get(row.user_id).add(d);
        }
    }

    const staffSummary = staffList.map((staff) => {
        const presentDates = presentMap.get(staff.id) || new Set();
        const sundayDutyDates = sundayDutyMap.get(staff.id) || new Set();
        const leaveRanges = leaveMap.get(staff.id) || [];
        const odDates = odMap.get(staff.id) || new Set();

        const actualPresentDays = presentDates.size;
        const sundayDutyCount = sundayDutyDates.size;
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
            absentDays,
            sundayDutyCount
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
    const instFilter = isPrincipal && viewerUser.instituteId
        ? buildInstituteUserCondition('u', viewerUser.instituteId)
        : null;

    let leaveConditions = ['l.start_date <= ?', 'l.end_date >= ?'];
    let leaveParams = [endDate, startDate];
    let odConditions = ['COALESCE(o.start_date, o.date) <= ?', 'COALESCE(o.end_date, o.date) >= ?'];
    let odParams = [endDate, startDate];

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
        if (instFilter) {
            leaveConditions.push(instFilter.clause);
            leaveParams.push(...instFilter.params);
            odConditions.push(instFilter.clause);
            odParams.push(...instFilter.params);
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
        SELECT o.id, o.user_id, o.purpose, o.place, o.date,
               COALESCE(o.start_date, o.date) AS start_date,
               COALESCE(o.end_date, o.date) AS end_date,
               o.total_days, o.status, o.role,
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
        ORDER BY COALESCE(o.start_date, o.date) DESC, o.id DESC
    `).all(...odParams);

    const staffWhereParts = ["LOWER(u.role) = 'staff'", "u.status IN ('active', 'approved')"];
    const staffParams = [];
    if (instFilter) {
        staffWhereParts.push(instFilter.clause);
        staffParams.push(...instFilter.params);
    }

    const staffRows = db.prepare(`
        SELECT u.id, u.name, u.department, u.employee_id, u.role
        FROM users u
        WHERE ${staffWhereParts.join(' AND ')}
        ORDER BY u.id ASC
    `).all(...staffParams);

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
        const oStart = o.start_date || o.date;
        const oEnd = o.end_date || oStart;
        const durationDays = countCalendarDaysInclusive(oStart, oEnd);
        const clampedStart = oStart > startDate ? oStart : startDate;
        const clampedEnd = oEnd < endDate ? oEnd : endDate;
        const daysInSelectedMonth = countCalendarDaysInclusive(clampedStart, clampedEnd);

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
            applicationDate: o.created_at || o.uploaded_at || o.decision_time || oStart,
            startDate: oStart,
            endDate: oEnd,
            durationDays,
            daysInSelectedMonth,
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
            for (const d of enumerateDatesInRange(clampedStart, clampedEnd)) {
                bucket.approvedODDates.add(d);
            }
        } else if (status === 'rejected') {
            bucket.rejectedCount++;
        } else {
            bucket.pendingCount++;
            for (const d of enumerateDatesInRange(clampedStart, clampedEnd)) {
                bucket.pendingODDates.add(d);
            }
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
