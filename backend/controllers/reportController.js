const db = require('../database');
const ExcelJS = require('exceljs');
const { getKolkataDate, isValidDateString, calculateWorkingHours, resolveSavedPunchTimeDisplay, formatDateToKolkataYMD } = require('../utils/time');
const { computeMonthlyStaffSummary, computeMonthlyLeaveODRegister } = require('../utils/calendar');
const { resolveInstituteScope, buildInstituteUserCondition } = require('../utils/institutes');

function getScopedUserSql(scope, alias = 'u') {
    if (!scope || !scope.isScoped) {
        return { sql: '', params: [] };
    }
    const filter = buildInstituteUserCondition(alias, scope.instituteId);
    return { sql: ` AND ${filter.clause}`, params: filter.params };
}

exports.getStaffCount = (req, res) => {
    try {
        const scope = resolveInstituteScope(db, req.user);
        if (!scope.authorized) {
            return res.status(scope.status).json({ error: scope.error, code: scope.code });
        }
        const inst = getScopedUserSql(scope, 'u');

        const countRow = db.prepare(`
            SELECT COUNT(*) AS count 
            FROM users u
            WHERE LOWER(u.role) = 'staff' AND u.status IN ('active', 'approved')${inst.sql}
        `).get(...inst.params);
        const totalStaff = countRow ? countRow.count : 0;

        return res.json({
            success: true,
            institute: scope.institute,
            totalStaff,
            count: totalStaff
        });
    } catch (err) {
        console.error('Error fetching staff count:', err.message || err);
        return res.status(500).json({ error: 'Failed to fetch staff count.' });
    }
};

exports.getStaffList = (req, res) => {
    try {
        const scope = resolveInstituteScope(db, req.user);
        if (!scope.authorized) {
            return res.status(scope.status).json({ error: scope.error, code: scope.code });
        }
        const inst = getScopedUserSql(scope, 'u');

        const staffList = db.prepare(`
            SELECT u.id, u.name, u.phone, u.college, u.institute_id, u.department, u.designation, u.employment_type, u.employee_id, u.role, u.status, u.created_at 
            FROM users u
            WHERE LOWER(u.role) = 'staff' AND u.status IN ('active', 'approved')${inst.sql}
            ORDER BY u.id ASC
        `).all(...inst.params);

        return res.json({
            success: true,
            institute: scope.institute,
            totalStaff: staffList.length,
            count: staffList.length,
            staff: staffList
        });
    } catch (err) {
        console.error('Error fetching staff list:', err.message || err);
        return res.status(500).json({ error: 'Failed to fetch staff list.' });
    }
};

exports.getDailyReport = (req, res) => {
    try {
        const scope = resolveInstituteScope(db, req.user);
        if (!scope.authorized) {
            return res.status(scope.status).json({ error: scope.error, code: scope.code });
        }
        const inst = getScopedUserSql(scope, 'u');

        const { date } = req.query; // YYYY-MM-DD
        const reportNow = new Date();
        const todayStr = getKolkataDate(reportNow);
        const queryDate = isValidDateString(date) ? date : todayStr;
        const isFutureDate = queryDate > todayStr;
        const [qy, qm, qd] = queryDate.split('-').map(Number);
        const isSunday = new Date(Date.UTC(qy, qm - 1, qd)).getUTCDay() === 0;

        // Calculate counts directly from permanent SQLite database
        const totalStaffRow = db.prepare(`
            SELECT COUNT(*) AS count 
            FROM users u
            WHERE LOWER(u.role) = 'staff' AND u.status IN ('active', 'approved')${inst.sql}
        `).get(...inst.params);
        const totalStaff = totalStaffRow ? totalStaffRow.count : 0;

        const presentRow = db.prepare(`
            SELECT COUNT(DISTINCT a.user_id) AS count 
            FROM attendance a
            JOIN users u ON a.user_id = u.id
            WHERE a.date = ? AND LOWER(u.role) = 'staff' AND u.status IN ('active', 'approved')${inst.sql}
        `).get(queryDate, ...inst.params);
        const presentCount = presentRow ? presentRow.count : 0;

        const lateRow = db.prepare(`
            SELECT COUNT(DISTINCT a.user_id) AS count 
            FROM attendance a
            JOIN users u ON a.user_id = u.id
            WHERE a.date = ? AND LOWER(u.role) = 'staff' AND u.status IN ('active', 'approved')
              AND (a.is_late = 1 OR LOWER(a.status) = 'late')${inst.sql}
        `).get(queryDate, ...inst.params);
        const lateCount = lateRow ? lateRow.count : 0;
        const onTimeCount = Math.max(0, presentCount - lateCount);

        const leaveRow = db.prepare(`
            SELECT COUNT(DISTINCT l.user_id) AS count 
            FROM leaves l
            JOIN users u ON l.user_id = u.id
            WHERE ? BETWEEN l.start_date AND l.end_date 
              AND l.status = 'approved' 
              AND LOWER(u.role) = 'staff' AND u.status IN ('active', 'approved')
              AND l.user_id NOT IN (SELECT user_id FROM attendance WHERE date = ?)${inst.sql}
        `).get(queryDate, queryDate, ...inst.params);
        const leaveCount = leaveRow ? leaveRow.count : 0;

        const odRow = db.prepare(`
            SELECT COUNT(DISTINCT o.user_id) AS count 
            FROM od_requests o
            JOIN users u ON o.user_id = u.id
            WHERE ? BETWEEN COALESCE(o.start_date, o.date) AND COALESCE(o.end_date, o.date)
              AND o.status = 'approved' 
              AND LOWER(u.role) = 'staff' AND u.status IN ('active', 'approved')
              AND o.user_id NOT IN (SELECT user_id FROM attendance WHERE date = ?)${inst.sql}
        `).get(queryDate, queryDate, ...inst.params);
        const odCount = odRow ? odRow.count : 0;

        const absentCount = isFutureDate ? 0 : Math.max(0, totalStaff - presentCount - leaveCount - odCount);

        // Get all active/approved staff users scoped to institute (if Principal)
        const users = db.prepare(`
            SELECT u.id, u.name, u.phone, u.college, u.institute_id, u.department, u.designation, u.employment_type, u.employee_id, u.role, u.status, u.created_at 
            FROM users u
            WHERE LOWER(u.role) = 'staff' AND u.status IN ('active', 'approved')${inst.sql}
            ORDER BY u.id ASC
        `).all(...inst.params);

        const report = users.map(user => {
            // Check latest attendance record for this specific date
            const attendance = db.prepare('SELECT * FROM attendance WHERE user_id = ? AND date = ? ORDER BY id DESC LIMIT 1').get(user.id, queryDate);

            // Check approved leave covering this date
            const leave = db.prepare('SELECT * FROM leaves WHERE user_id = ? AND ? BETWEEN start_date AND end_date AND status = ?')
                .get(user.id, queryDate, 'approved');

            // Check approved OD covering this date
            const od = db.prepare('SELECT * FROM od_requests WHERE user_id = ? AND ? BETWEEN COALESCE(start_date, date) AND COALESCE(end_date, date) AND status = ?')
                .get(user.id, queryDate, 'approved');

            let status = isFutureDate ? 'upcoming' : 'absent';
            if (attendance) {
                const s = attendance.status ? attendance.status.toLowerCase() : null;
                status = (s && s !== 'absent') ? s : (attendance.is_late ? 'late' : 'present');
            } else if (leave) {
                status = 'leave';
            } else if (od) {
                status = 'od';
            }

            let locationStr = '-';
            if (attendance && attendance.location_lat != null && attendance.location_lng != null) {
                locationStr = `In: ${Number(attendance.location_lat).toFixed(4)}, ${Number(attendance.location_lng).toFixed(4)}`;
                if (attendance.location_lat_out != null && attendance.location_lng_out != null) {
                    locationStr += ` | Out: ${Number(attendance.location_lat_out).toFixed(4)}, ${Number(attendance.location_lng_out).toFixed(4)}`;
                }
            }

            let workingInfo = {
                totalWorkingHours: '-',
                punchInUtc: null,
                punchOutUtc: null,
                isOnDuty: false
            };

            if (attendance && status !== 'absent') {
                workingInfo = calculateWorkingHours(attendance, reportNow);
            }

            const isSundayDuty = Boolean(isSunday && !isFutureDate && attendance && status !== 'absent');

            return {
                ...user,
                status,
                is_sunday_duty: isSundayDuty,
                punch_in: resolveSavedPunchTimeDisplay({
                    utcTimestamp: attendance?.punch_in_utc,
                    timeString: attendance?.punch_in_time,
                    fallback: '-'
                }),
                punch_out: resolveSavedPunchTimeDisplay({
                    utcTimestamp: attendance?.punch_out_utc,
                    timeString: attendance?.punch_out_time,
                    fallback: '-'
                }),
                punch_in_utc: workingInfo.punchInUtc,
                punch_out_utc: workingInfo.punchOutUtc,
                is_on_duty: workingInfo.isOnDuty,
                total_working_hours: workingInfo.totalWorkingHours,
                location: locationStr,
                leave_reason: leave?.reason || '-',
                od_purpose: od?.purpose || '-'
            };
        });

        res.json({
            date: queryDate,
            is_future: isFutureDate,
            is_sunday: isSunday,
            institute: scope.institute,
            server_time_utc: reportNow.toISOString(),
            summary: {
                totalStaff,
                present: presentCount,
                absent: absentCount,
                late: lateCount,
                onTime: onTimeCount,
                onLeave: leaveCount,
                onOD: odCount
            },
            report
        });
    } catch (err) {
        console.error('Error generating daily report:', err.message || err);
        res.status(500).json({ error: 'Failed to generate daily report.' });
    }
};

exports.getMonthlyReport = (req, res) => {
    try {
        const scope = resolveInstituteScope(db, req.user);
        if (!scope.authorized) {
            return res.status(scope.status).json({ error: scope.error, code: scope.code });
        }
        const inst = getScopedUserSql(scope, 'u');

        const { month, year } = req.query;
        const m = parseInt(month, 10);
        const y = parseInt(year, 10);

        if (isNaN(m) || isNaN(y) || m < 1 || m > 12 || y < 2000 || y > 2100) {
            return res.status(400).json({ error: 'Valid Month (1-12) and Year (YYYY) required' });
        }

        const lastDay = new Date(y, m, 0).getDate();
        const startDate = `${y}-${m.toString().padStart(2, '0')}-01`;
        const endDate = `${y}-${m.toString().padStart(2, '0')}-${lastDay.toString().padStart(2, '0')}`;

        const attendance = db.prepare(`
            SELECT a.*, u.name, u.college, u.institute_id 
            FROM attendance a
            JOIN users u ON a.user_id = u.id
            WHERE LOWER(u.role) = 'staff' AND date BETWEEN ? AND ?${inst.sql}
            ORDER BY date ASC
        `).all(startDate, endDate, ...inst.params);

        res.json(attendance);
    } catch (err) {
        console.error('Error generating monthly report:', err.message || err);
        res.status(500).json({ error: 'Failed to generate monthly report.' });
    }
};

exports.getMonthlySummary = (req, res) => {
    try {
        const scope = resolveInstituteScope(db, req.user);
        if (!scope.authorized) {
            return res.status(scope.status).json({ error: scope.error, code: scope.code });
        }
        const inst = getScopedUserSql(scope, 'u');

        const { month, year } = req.query;
        const m = parseInt(month, 10);
        const y = parseInt(year, 10);

        if (isNaN(m) || isNaN(y) || m < 1 || m > 12 || y < 2000 || y > 2100) {
            return res.status(400).json({ error: 'Valid Month (1-12) and Year (YYYY) required' });
        }

        const summary = computeMonthlyStaffSummary(y, m, db, new Date(), { instituteId: scope.instituteId });

        const dailyRecords = db.prepare(`
            SELECT a.*, u.name, u.college, u.institute_id 
            FROM attendance a
            JOIN users u ON a.user_id = u.id
            WHERE LOWER(u.role) = 'staff' AND date BETWEEN ? AND ?${inst.sql}
            ORDER BY date ASC
        `).all(summary.startDate, summary.endDate, ...inst.params);

        res.json({
            month: summary.month,
            year: summary.year,
            institute: scope.institute,
            daysInMonth: summary.daysInMonth,
            totalWorkingDays: summary.totalWorkingDays,
            sundaysCount: summary.sundaysCount,
            holidaysCount: summary.holidaysCount,
            holidays: summary.holidays,
            staffSummary: summary.staffSummary,
            dailyRecords
        });
    } catch (err) {
        console.error('Error generating monthly summary:', err.message || err);
        res.status(500).json({ error: 'Failed to generate monthly summary.' });
    }
};

exports.downloadMonthlyReport = async (req, res) => {
    try {
        const scope = resolveInstituteScope(db, req.user);
        if (!scope.authorized) {
            return res.status(scope.status).json({ error: scope.error, code: scope.code });
        }
        const inst = getScopedUserSql(scope, 'u');

        const { month, year } = req.query;
        const m = parseInt(month, 10);
        const y = parseInt(year, 10);

        if (isNaN(m) || isNaN(y) || m < 1 || m > 12 || y < 2000 || y > 2100) {
            return res.status(400).json({ error: 'Valid Month (1-12) and Year (YYYY) required' });
        }

        const summary = computeMonthlyStaffSummary(y, m, db, new Date(), { instituteId: scope.instituteId });

        const attendance = db.prepare(`
            SELECT a.*, u.name 
            FROM attendance a
            JOIN users u ON a.user_id = u.id
            WHERE LOWER(u.role) = 'staff' AND date BETWEEN ? AND ?${inst.sql}
            ORDER BY date ASC
        `).all(summary.startDate, summary.endDate, ...inst.params);

        const workbook = new ExcelJS.Workbook();

        // Sheet 1: Monthly Working Days & Attendance Summary
        const summarySheet = workbook.addWorksheet('Monthly Summary');
        const monthLabel = new Date(Date.UTC(y, m - 1, 1)).toLocaleString('en-US', { month: 'long', timeZone: 'UTC' });
        const instPrefix = scope.institute ? `${scope.institute.name}` : 'CLE Society';

        summarySheet.addRow([`${instPrefix} - Monthly Attendance Summary (${monthLabel} ${y})`]);
        summarySheet.addRow(['Total Working Days', summary.totalWorkingDays, 'Calendar Days', summary.daysInMonth]);
        summarySheet.addRow(['Sundays Excluded', summary.sundaysCount, 'Government/College Holidays Excluded', summary.holidaysCount]);

        const nonSundayHolidays = summary.holidays.filter(h => !h.onSunday);
        if (nonSundayHolidays.length > 0) {
            summarySheet.addRow([
                'Excluded Holidays',
                nonSundayHolidays.map(h => `${h.date} (${h.name})`).join(', ')
            ]);
        }
        summarySheet.addRow([]);

        const headerRow = summarySheet.addRow([
            'Staff Member',
            'Total Working Days',
            'Actual Present Days',
            'Absent Days',
            'Sunday Duty Count'
        ]);
        headerRow.font = { bold: true };

        summarySheet.columns = [
            { width: 28 },
            { width: 20 },
            { width: 20 },
            { width: 16 },
            { width: 20 }
        ];

        summary.staffSummary.forEach(staff => {
            summarySheet.addRow([
                staff.name,
                staff.totalWorkingDays,
                staff.actualPresentDays,
                staff.absentDays,
                staff.sundayDutyCount ?? 0
            ]);
        });

        // Sheet 2: Detailed Daily Attendance Logs (preserved)
        const worksheet = workbook.addWorksheet('Daily Attendance Logs');

        worksheet.columns = [
            { header: 'Name', key: 'name', width: 24 },
            { header: 'Date', key: 'date', width: 15 },
            { header: 'In Time', key: 'punch_in_time', width: 15 },
            { header: 'Out Time', key: 'punch_out_time', width: 15 },
            { header: 'Late', key: 'is_late', width: 10 },
        ];

        attendance.forEach(record => {
            worksheet.addRow({
                name: record.name,
                date: record.date,
                punch_in_time: record.punch_in_time || '-',
                punch_out_time: record.punch_out_time || '-',
                is_late: record.is_late ? 'Yes' : 'No'
            });
        });

        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename=Monthly_Report_${m}_${y}.xlsx`);

        await workbook.xlsx.write(res);
        res.end();
    } catch (err) {
        console.error('Error downloading monthly report:', err.message || err);
        res.status(500).json({ error: 'Failed to download monthly report.' });
    }
};

exports.getMonthlyLeaveODRegister = (req, res) => {
    try {
        const scope = resolveInstituteScope(db, req.user);
        if (!scope.authorized) {
            return res.status(scope.status).json({ error: scope.error, code: scope.code });
        }

        const { month, year } = req.query;
        const m = parseInt(month, 10);
        const y = parseInt(year, 10);

        if (isNaN(m) || isNaN(y) || m < 1 || m > 12 || y < 2000 || y > 2100) {
            return res.status(400).json({ error: 'Valid Month (1-12) and Year (YYYY) required' });
        }

        const scopedUser = { ...(req.user || {}), instituteId: scope.instituteId };
        const register = computeMonthlyLeaveODRegister(y, m, db, scopedUser);
        res.json({ ...register, institute: scope.institute });
    } catch (err) {
        console.error('Error generating monthly leave/OD register:', err.message || err);
        res.status(500).json({ error: 'Failed to generate monthly leave and OD register.' });
    }
};

exports.downloadMonthlyLeaveODRegister = async (req, res) => {
    try {
        const scope = resolveInstituteScope(db, req.user);
        if (!scope.authorized) {
            return res.status(scope.status).json({ error: scope.error, code: scope.code });
        }

        const { month, year } = req.query;
        const m = parseInt(month, 10);
        const y = parseInt(year, 10);

        if (isNaN(m) || isNaN(y) || m < 1 || m > 12 || y < 2000 || y > 2100) {
            return res.status(400).json({ error: 'Valid Month (1-12) and Year (YYYY) required' });
        }

        const scopedUser = { ...(req.user || {}), instituteId: scope.instituteId };
        const register = computeMonthlyLeaveODRegister(y, m, db, scopedUser);
        const workbook = new ExcelJS.Workbook();
        const monthLabel = new Date(Date.UTC(y, m - 1, 1)).toLocaleString('en-US', { month: 'long', timeZone: 'UTC' });
        const instPrefix = scope.institute ? `${scope.institute.name}` : 'CLE Society';

        // Sheet 1: Per-Staff Leave & OD Days Summary
        const summarySheet = workbook.addWorksheet('Staff Summary');
        summarySheet.addRow([`${instPrefix} - Monthly Leave & OD Register (${monthLabel} ${y})`]);
        summarySheet.addRow([
            'Pending Applications', register.counts.pending,
            'Approved Applications', register.counts.approved,
            'Rejected Applications', register.counts.rejected
        ]);
        summarySheet.addRow([]);

        const summaryHeader = summarySheet.addRow([
            'Staff Member',
            'Department',
            'Total Leave Days',
            'Total OD Days',
            'Pending',
            'Approved',
            'Rejected',
            'Total Applications'
        ]);
        summaryHeader.font = { bold: true };
        summarySheet.columns = [
            { width: 26 },
            { width: 20 },
            { width: 18 },
            { width: 16 },
            { width: 12 },
            { width: 12 },
            { width: 12 },
            { width: 18 }
        ];

        register.staffSummary.forEach((s) => {
            summarySheet.addRow([
                s.name,
                s.department,
                s.totalLeaveDays,
                s.totalODDays,
                s.pendingCount,
                s.approvedCount,
                s.rejectedCount,
                s.totalApplications
            ]);
        });

        const addApplicationsSheet = (sheetName, rows, includeReviewer) => {
            const sheet = workbook.addWorksheet(sheetName);
            const headers = [
                'Staff Member',
                'Department',
                'Category',
                'Type / Place',
                'Application Date',
                'Start Date',
                'End Date',
                'Duration (Days)',
                'Days in Month',
                'Reason / Purpose',
                'Attachment',
                'Status'
            ];
            if (includeReviewer) {
                headers.push('Reviewed By', 'Decision Time', 'Reviewer Notes');
            }
            const hRow = sheet.addRow(headers);
            hRow.font = { bold: true };
            sheet.columns = headers.map((h) => ({ width: Math.max(16, h.length + 6) }));

            rows.forEach((item) => {
                const attachmentLabel = item.category === 'od'
                    ? (item.hasAttachment ? (item.documentName || 'Attached') : 'None')
                    : '—';
                const rowVals = [
                    item.staffName,
                    item.department,
                    item.categoryLabel,
                    item.typeOrPlace,
                    formatDateToKolkataYMD(item.applicationDate, '—'),
                    item.startDate,
                    item.endDate,
                    item.durationDays,
                    item.daysInSelectedMonth,
                    item.reason,
                    attachmentLabel,
                    item.status.toUpperCase()
                ];
                if (includeReviewer) {
                    rowVals.push(
                        item.reviewerName || '—',
                        formatDateToKolkataYMD(item.decisionTime, '—'),
                        item.decisionReason || '—'
                    );
                }
                sheet.addRow(rowVals);
            });
        };

        addApplicationsSheet('Pending Applications', register.pending, false);
        addApplicationsSheet('Approved Applications', register.approved, true);
        addApplicationsSheet('Rejected Applications', register.rejected, true);

        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename=Monthly_Leave_OD_Register_${m}_${y}.xlsx`);

        await workbook.xlsx.write(res);
        res.end();
    } catch (err) {
        console.error('Error downloading monthly leave/OD register:', err.message || err);
        res.status(500).json({ error: 'Failed to download monthly leave and OD register.' });
    }
};

exports.downloadDatabaseBackup = async (req, res) => {
    try {
        const { createDatabaseBackup } = require('../utils/backup');
        const backupResult = await createDatabaseBackup(db, 'admin_export');
        if (!backupResult || !backupResult.path) {
            return res.status(500).json({ error: 'Failed to generate database backup snapshot.' });
        }
        res.download(backupResult.path, backupResult.filename, (err) => {
            if (err) {
                console.error('Error streaming backup file:', err);
            }
        });
    } catch (err) {
        console.error('Error generating database backup:', err);
        res.status(500).json({ error: 'Failed to create database backup.' });
    }
};

exports.getDatabaseHealth = (req, res) => {
    try {
        const scope = resolveInstituteScope(db, req.user);
        if (!scope.authorized) {
            return res.status(scope.status).json({ error: scope.error, code: scope.code });
        }
        const inst = getScopedUserSql(scope, 'u');

        const totalStaff = db.prepare(`SELECT COUNT(*) AS count FROM users u WHERE LOWER(u.role) = 'staff' AND u.status IN ('active', 'approved')${inst.sql}`).get(...inst.params)?.count || 0;
        const totalAttendance = scope.isScoped
            ? (db.prepare(`SELECT COUNT(*) AS count FROM attendance a JOIN users u ON a.user_id = u.id WHERE LOWER(u.role) = 'staff'${inst.sql}`).get(...inst.params)?.count || 0)
            : (db.prepare("SELECT COUNT(*) AS count FROM attendance").get()?.count || 0);
        const totalLeaves = scope.isScoped
            ? (db.prepare(`SELECT COUNT(*) AS count FROM leaves l JOIN users u ON l.user_id = u.id WHERE UPPER(COALESCE(l.role, 'STAFF')) = 'STAFF'${inst.sql}`).get(...inst.params)?.count || 0)
            : (db.prepare("SELECT COUNT(*) AS count FROM leaves").get()?.count || 0);
        const totalODs = scope.isScoped
            ? (db.prepare(`SELECT COUNT(*) AS count FROM od_requests o JOIN users u ON o.user_id = u.id WHERE UPPER(COALESCE(o.role, 'STAFF')) = 'STAFF'${inst.sql}`).get(...inst.params)?.count || 0)
            : (db.prepare("SELECT COUNT(*) AS count FROM od_requests").get()?.count || 0);
        const totalUsers = scope.isScoped
            ? totalStaff
            : (db.prepare("SELECT COUNT(*) AS count FROM users").get()?.count || 0);
        const totalSessions = db.prepare("SELECT COUNT(*) AS count FROM user_sessions WHERE is_revoked = 0").get()?.count || 0;

        res.json({
            status: 'healthy',
            institute: scope.institute,
            totalStaff,
            totalAttendance,
            totalLeaves,
            totalODs,
            totalUsers,
            activeSessions: totalSessions,
            timestamp: new Date().toISOString()
        });
    } catch (err) {
        console.error('Error retrieving database health:', err);
        res.status(500).json({ error: 'Failed to retrieve database health.' });
    }
};
