const db = require('../database');
const fs = require('fs');
const path = require('path');
const { getKolkataDate, isValidDateString, countInclusiveCalendarDays } = require('../utils/time');
const {
    MAX_OD_FILE_SIZE_MB,
    MAX_OD_FILE_SIZE_BYTES,
    resolveSafeDiskPath,
    getContentTypeForExt,
    sanitizeDownloadFilename,
    validateMagicBytes,
    computeSha256,
    readStoredODDocument
} = require('../utils/odStorage');
const {
    resolveInstituteScope,
    buildInstituteUserCondition,
    getUserInstituteId
} = require('../utils/institutes');

function verifyPrincipalRecordAccess(reqUser, targetUserId) {
    const scope = resolveInstituteScope(db, reqUser);
    if (!scope.authorized) {
        return { allowed: false, status: scope.status, error: scope.error, code: scope.code };
    }
    if (!scope.isScoped) {
        return { allowed: true, scope };
    }
    const targetUser = db.prepare('SELECT id, role, college, institute_id FROM users WHERE id = ?').get(targetUserId);
    const targetInstId = getUserInstituteId(targetUser);
    if (!targetUser || targetInstId !== scope.instituteId) {
        return {
            allowed: false,
            status: 403,
            code: 'INSTITUTE_ACCESS_DENIED',
            error: 'Forbidden. You can only manage records belonging to your selected institute.'
        };
    }
    return { allowed: true, scope };
}

function cleanupUploadedFile(file) {
    if (file && file.path) {
        try {
            if (fs.existsSync(file.path)) fs.unlinkSync(file.path);
        } catch (e) {}
    }
}

function resolveAuthorizedODDocument(req, res, actionVerb) {
    if (!req.user) {
        res.status(401).json({ error: 'Unauthorized' });
        return null;
    }
    const { id } = req.params;
    const od = db.prepare('SELECT * FROM od_requests WHERE id = ?').get(id);
    if (!od) {
        res.status(404).json({ error: 'OD request not found' });
        return null;
    }

    // Strict access control: owner, Admin, or Principal for Staff ODs only
    const userRole = req.user.role?.toLowerCase();
    const isOwner = od.user_id === req.user.id;
    const isAdmin = userRole === 'admin';
    const isPrincipal = userRole === 'hoi' || userRole === 'principal';
    const isPrincipalAuthorized = isPrincipal && (!od.role || od.role.toUpperCase() === 'STAFF');

    if (!isOwner && !isAdmin && !isPrincipalAuthorized) {
        res.status(403).json({ error: `Access denied. You do not have permission to ${actionVerb} this document.` });
        return null;
    }

    if (isPrincipal && !isOwner) {
        const instAccess = verifyPrincipalRecordAccess(req.user, od.user_id);
        if (!instAccess.allowed) {
            res.status(instAccess.status).json({ error: instAccess.error, code: instAccess.code });
            return null;
        }
    }

    const stored = readStoredODDocument(db, od);
    if (!stored) {
        if (!od.document_path && !od.document_name) {
            res.status(404).json({ error: 'No document uploaded for this request.' });
        } else {
            res.status(404).json({ error: 'Document file not found on server.' });
        }
        return null;
    }

    return { od, stored };
}

/**
 * Parses YYYY-MM-DD strictly as local calendar Date without UTC shift.
 */
function parseLocalDate(dateStr) {
    if (!isValidDateString(dateStr)) return new Date(dateStr);
    const [y, m, d] = dateStr.split('-').map(Number);
    return new Date(y, m - 1, d);
}

function normalizeODRecord(row) {
    if (!row) return null;
    const startDate = row.start_date || row.date;
    const endDate = row.end_date || startDate;
    const totalDays = (Number.isInteger(row.total_days) && row.total_days > 0)
        ? row.total_days
        : countInclusiveCalendarDays(startDate, endDate);
    return {
        ...row,
        date: startDate,
        start_date: startDate,
        end_date: endDate,
        total_days: totalDays
    };
}

// Leaves
exports.applyLeave = (req, res) => {
    try {
        const { type, start_date, end_date, reason } = req.body;
        if (!req.user) {
            return res.status(401).json({ error: 'Unauthorized' });
        }
        const userId = req.user.id;

        if (!type || !start_date || !end_date) {
            return res.status(400).json({ error: 'Missing required fields' });
        }

        // Strict Date Format & Calendar Validation
        if (!isValidDateString(start_date) || !isValidDateString(end_date)) {
            return res.status(400).json({ error: 'Invalid date format. Dates must be valid calendar dates in YYYY-MM-DD format.' });
        }

        const today = getKolkataDate();
        if (start_date < today) {
            return res.status(400).json({ error: 'Leave start date cannot be in the past. You can only select today or future dates.' });
        }

        if (end_date < today) {
            return res.status(400).json({ error: 'Leave end date cannot be in the past. You can only select today or future dates.' });
        }

        if (start_date > end_date) {
            return res.status(400).json({ error: 'Start date cannot be after end date.' });
        }

        // Check for overlapping active or pending leave applications
        const overlapping = db.prepare(`
            SELECT id, type, start_date, end_date, status 
            FROM leaves 
            WHERE user_id = ? 
              AND status != 'rejected' 
              AND NOT (end_date < ? OR start_date > ?)
            LIMIT 1
        `).get(userId, start_date, end_date);

        if (overlapping) {
            return res.status(400).json({
                error: `You already have an active or pending leave application covering this date range (${overlapping.start_date} to ${overlapping.end_date}).`
            });
        }

        const roleVal = (req.user.role === 'hoi' || req.user.role === 'principal') ? 'PRINCIPAL' : 'STAFF';
        const createdAt = new Date().toISOString();

        const result = db.prepare('INSERT INTO leaves (user_id, type, start_date, end_date, reason, role, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
            .run(userId, type, start_date, end_date, reason, roleVal, createdAt);

        res.json({ message: 'Leave applied successfully', id: result.lastInsertRowid });
    } catch (err) {
        console.error('Error applying leave:', err.stack || err.message || err);
        res.status(500).json({ error: 'Failed to apply leave due to an internal server error.' });
    }
};

exports.getLeaves = (req, res) => {
    try {
        if (!req.user) {
            return res.status(401).json({ error: 'Unauthorized' });
        }
        const userId = req.user.id;
        const leaves = db.prepare(`
            SELECT l.*, rev.name as reviewer_name 
            FROM leaves l
            LEFT JOIN users rev ON l.reviewed_by = rev.id
            WHERE l.user_id = ? 
            ORDER BY l.start_date DESC
        `).all(userId);
        res.json(leaves);
    } catch (err) {
        console.error('Error fetching leaves:', err.message || err);
        res.status(500).json({ error: 'Failed to fetch leaves' });
    }
};

exports.updateLeaveStatus = (req, res) => {
    try {
        if (!req.user) {
            return res.status(401).json({ error: 'Unauthorized' });
        }
        const { id } = req.params;
        const { status, reason } = req.body;
        const userRole = req.user.role?.toLowerCase();

        if (!['approved', 'rejected'].includes(status)) {
            return res.status(400).json({ error: 'Invalid status' });
        }

        // Check if leave exists
        const leave = db.prepare('SELECT * FROM leaves WHERE id = ?').get(id);
        if (!leave) {
            return res.status(404).json({ error: 'Leave request not found' });
        }

        // Prevent duplicate approval or rejection once a final status is recorded
        const currentStatus = (leave.status || 'pending').toLowerCase().trim();
        if (currentStatus === 'approved' || currentStatus === 'rejected') {
            return res.status(409).json({
                error: `This leave request has already been ${currentStatus}. Duplicate approval or rejection actions are not allowed.`
            });
        }

        // Role scope authorization
        if (userRole === 'admin') {
            // Admin has universal approval privilege
        } else if (userRole === 'hoi' || userRole === 'principal') {
            // Principal can only approve/reject STAFF leaves within their selected institute
            if (leave.role !== 'STAFF' || leave.user_id === req.user.id) {
                return res.status(403).json({ 
                    error: 'Forbidden. Principals are only authorized to review Staff leave requests and cannot approve their own requests.' 
                });
            }
            const instAccess = verifyPrincipalRecordAccess(req.user, leave.user_id);
            if (!instAccess.allowed) {
                return res.status(instAccess.status).json({ error: instAccess.error, code: instAccess.code });
            }
        } else {
            return res.status(403).json({ error: 'Forbidden. Insufficient permissions to update leave status.' });
        }

        // Rule: Cannot approve a leave application whose end date has already passed
        const todayStr = getKolkataDate();
        if (status === 'approved' && leave.end_date < todayStr) {
            return res.status(400).json({ error: 'Cannot approve an expired leave request. End date has already passed.' });
        }

        const decisionTime = new Date().toISOString();
        const decisionReason = reason && typeof reason === 'string' ? reason.trim() : null;
        const reviewerId = req.user.id;
        const reviewerRole = req.user.role?.toUpperCase() || 'UNKNOWN';
        const previousStatus = leave.status;

        const updateTx = db.transaction(() => {
            const updateResult = db.prepare(`
                UPDATE leaves 
                SET status = ?, reviewed_by = ?, decision_time = ?, decision_reason = ? 
                WHERE id = ? AND (status IS NULL OR LOWER(status) = 'pending')
            `).run(status, reviewerId, decisionTime, decisionReason, id);

            if (updateResult.changes === 0) {
                const err = new Error('This leave request has already been reviewed.');
                err.statusCode = 409;
                throw err;
            }

            db.prepare(`
                INSERT INTO approval_audit_logs 
                (request_type, request_id, reviewer_id, reviewer_role, previous_status, new_status, decision_reason)
                VALUES ('leave', ?, ?, ?, ?, ?, ?)
            `).run(id, reviewerId, reviewerRole, previousStatus, status, decisionReason);
        });

        updateTx();

        res.json({ message: 'Leave status updated successfully', status, decisionTime });
    } catch (err) {
        if (err.statusCode === 409) {
            return res.status(409).json({ error: err.message });
        }
        console.error('Error updating leave status:', err.stack || err.message || err);
        res.status(500).json({ error: 'Failed to update leave status due to an internal server error.' });
    }
};

// OD Requests
exports.applyOD = (req, res) => {
    try {
        const { purpose, place, date, start_date, end_date } = req.body;
        if (!req.user) {
            cleanupUploadedFile(req.file);
            return res.status(401).json({ error: 'Unauthorized' });
        }
        const userId = req.user.id;

        const effectiveStart = typeof start_date === 'string' && start_date.trim()
            ? start_date.trim()
            : (typeof date === 'string' ? date.trim() : '');
        const effectiveEnd = typeof end_date === 'string' && end_date.trim()
            ? end_date.trim()
            : effectiveStart;

        if (!purpose || !place || !effectiveStart || !effectiveEnd) {
            cleanupUploadedFile(req.file);
            return res.status(400).json({ error: 'Missing required fields' });
        }

        // Strict Date Format & Calendar Validation
        if (!isValidDateString(effectiveStart) || !isValidDateString(effectiveEnd)) {
            cleanupUploadedFile(req.file);
            return res.status(400).json({ error: 'Invalid date format. Dates must be valid calendar dates in YYYY-MM-DD format.' });
        }

        const today = getKolkataDate();
        if (effectiveStart < today) {
            cleanupUploadedFile(req.file);
            return res.status(400).json({ error: 'OD start date cannot be in the past. You can only select today or future dates.' });
        }
        if (effectiveEnd < today) {
            cleanupUploadedFile(req.file);
            return res.status(400).json({ error: 'OD end date cannot be in the past. You can only select today or future dates.' });
        }
        if (effectiveStart > effectiveEnd) {
            cleanupUploadedFile(req.file);
            return res.status(400).json({ error: 'OD start date cannot be after end date.' });
        }

        const totalDays = countInclusiveCalendarDays(effectiveStart, effectiveEnd);

        // Prevent duplicate/overlapping non-rejected OD applications for the same place and purpose
        const duplicateOD = db.prepare(`
            SELECT id, COALESCE(start_date, date) AS s_date, COALESCE(end_date, date) AS e_date
            FROM od_requests
            WHERE user_id = ?
              AND NOT (COALESCE(end_date, date) < ? OR COALESCE(start_date, date) > ?)
              AND LOWER(TRIM(place)) = LOWER(TRIM(?))
              AND LOWER(TRIM(purpose)) = LOWER(TRIM(?))
              AND status != 'rejected'
            LIMIT 1
        `).get(userId, effectiveStart, effectiveEnd, place, purpose);

        if (duplicateOD) {
            cleanupUploadedFile(req.file);
            const dupRange = duplicateOD.s_date === duplicateOD.e_date
                ? duplicateOD.s_date
                : `${duplicateOD.s_date} to ${duplicateOD.e_date}`;
            return res.status(400).json({
                error: `You already have an active or pending OD application covering ${dupRange} at ${place}.`
            });
        }

        let documentName = null;
        let documentPath = null;
        let documentMime = null;
        let documentSize = null;
        let fileBuffer = null;
        let fileSha256 = null;

        if (req.file) {
            const ext = path.extname(req.file.originalname || '').toLowerCase();
            if (!req.file.path || !fs.existsSync(req.file.path)) {
                return res.status(400).json({ error: 'Uploaded file could not be processed.' });
            }
            fileBuffer = fs.readFileSync(req.file.path);
            if (fileBuffer.length === 0) {
                cleanupUploadedFile(req.file);
                return res.status(400).json({ error: 'Uploaded file is empty. Please attach a valid JPG, JPEG, PNG, or PDF file.' });
            }
            if (fileBuffer.length > MAX_OD_FILE_SIZE_BYTES) {
                cleanupUploadedFile(req.file);
                return res.status(400).json({ error: `File size too large. Maximum limit is ${MAX_OD_FILE_SIZE_MB} MB.` });
            }
            const magicCheck = validateMagicBytes(fileBuffer, ext, req.file.mimetype);
            if (!magicCheck.valid) {
                cleanupUploadedFile(req.file);
                return res.status(400).json({ error: magicCheck.reason });
            }

            documentName = sanitizeDownloadFilename(req.file.originalname, req.file.filename);
            documentPath = req.file.filename;
            documentMime = getContentTypeForExt(documentName, req.file.mimetype);
            documentSize = fileBuffer.length;
            fileSha256 = computeSha256(fileBuffer);
        }

        const roleVal = (req.user.role === 'hoi' || req.user.role === 'principal') ? 'PRINCIPAL' : 'STAFF';
        const uploadedAt = req.file ? new Date().toISOString() : null;
        const createdAt = uploadedAt || new Date().toISOString();

        const insertTx = db.transaction(() => {
            const result = db.prepare(`
                INSERT INTO od_requests (user_id, purpose, place, date, start_date, end_date, total_days, role, document_name, document_path, document_mime, document_size, uploaded_at, created_at) 
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
                userId,
                purpose,
                place,
                effectiveStart,
                effectiveStart,
                effectiveEnd,
                totalDays,
                roleVal,
                documentName,
                documentPath,
                documentMime,
                documentSize,
                uploadedAt,
                createdAt
            );

            const odId = Number(result.lastInsertRowid);
            if (fileBuffer) {
                db.prepare(`
                    INSERT INTO od_documents (od_id, user_id, original_name, mime_type, file_size, sha256, storage_filename, file_data, created_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                `).run(
                    odId,
                    userId,
                    documentName,
                    documentMime,
                    documentSize,
                    fileSha256,
                    documentPath,
                    fileBuffer,
                    uploadedAt
                );
            }
            return odId;
        });

        const odId = insertTx();

        res.json({
            message: 'OD requested successfully',
            id: odId,
            date: effectiveStart,
            start_date: effectiveStart,
            end_date: effectiveEnd,
            total_days: totalDays,
            has_attachment: Boolean(fileBuffer),
            document_name: documentName
        });
    } catch (err) {
        console.error('Error applying OD:', err.stack || err.message || err);
        cleanupUploadedFile(req.file);
        res.status(500).json({ error: 'Failed to apply OD due to an internal server error.' });
    }
};

exports.getODs = (req, res) => {
    try {
        if (!req.user) {
            return res.status(401).json({ error: 'Unauthorized' });
        }
        const userId = req.user.id;
        const ods = db.prepare(`
            SELECT o.*, rev.name as reviewer_name,
                   CASE WHEN (o.document_path IS NOT NULL AND TRIM(o.document_path) != '')
                          OR EXISTS (SELECT 1 FROM od_documents d WHERE d.od_id = o.id)
                        THEN 1 ELSE 0 END AS has_attachment
            FROM od_requests o
            LEFT JOIN users rev ON o.reviewed_by = rev.id
            WHERE o.user_id = ? 
            ORDER BY COALESCE(o.start_date, o.date) DESC, o.id DESC
        `).all(userId);
        res.json(ods.map(normalizeODRecord));
    } catch (err) {
        console.error('Error fetching ODs:', err.message || err);
        res.status(500).json({ error: 'Failed to fetch ODs' });
    }
};

exports.updateODStatus = (req, res) => {
    try {
        if (!req.user) {
            return res.status(401).json({ error: 'Unauthorized' });
        }
        const { id } = req.params;
        const { status, reason } = req.body;
        const userRole = req.user.role?.toLowerCase();

        if (!['approved', 'rejected'].includes(status)) {
            return res.status(400).json({ error: 'Invalid status' });
        }

        // Check if OD exists
        const od = db.prepare('SELECT * FROM od_requests WHERE id = ?').get(id);
        if (!od) {
            return res.status(404).json({ error: 'OD request not found' });
        }

        // Prevent duplicate approval or rejection once a final status is recorded
        const currentStatus = (od.status || 'pending').toLowerCase().trim();
        if (currentStatus === 'approved' || currentStatus === 'rejected') {
            return res.status(409).json({
                error: `This OD request has already been ${currentStatus}. Duplicate approval or rejection actions are not allowed.`
            });
        }

        // Role scope authorization
        if (userRole === 'admin') {
            // Admin has universal approval privilege
        } else if (userRole === 'hoi' || userRole === 'principal') {
            // Principal can only approve/reject STAFF OD requests within their selected institute
            if (od.role !== 'STAFF' || od.user_id === req.user.id) {
                return res.status(403).json({ 
                    error: 'Forbidden. Principals are only authorized to review Staff OD requests and cannot approve their own requests.' 
                });
            }
            const instAccess = verifyPrincipalRecordAccess(req.user, od.user_id);
            if (!instAccess.allowed) {
                return res.status(instAccess.status).json({ error: instAccess.error, code: instAccess.code });
            }
        } else {
            return res.status(403).json({ error: 'Forbidden. Insufficient permissions to update OD status.' });
        }

        // Rule: Cannot approve an OD application whose end date has already passed
        const todayStrOD = getKolkataDate();
        const effectiveEndDate = od.end_date || od.date;
        if (status === 'approved' && effectiveEndDate < todayStrOD) {
            return res.status(400).json({ error: 'Cannot approve an expired OD request. End date has already passed.' });
        }

        const decisionTime = new Date().toISOString();
        const decisionReason = reason && typeof reason === 'string' ? reason.trim() : null;
        const reviewerId = req.user.id;
        const reviewerRole = req.user.role?.toUpperCase() || 'UNKNOWN';
        const previousStatus = od.status;

        const updateTx = db.transaction(() => {
            const updateResult = db.prepare(`
                UPDATE od_requests 
                SET status = ?, reviewed_by = ?, decision_time = ?, decision_reason = ? 
                WHERE id = ? AND (status IS NULL OR LOWER(status) = 'pending')
            `).run(status, reviewerId, decisionTime, decisionReason, id);

            if (updateResult.changes === 0) {
                const err = new Error('This OD request has already been reviewed.');
                err.statusCode = 409;
                throw err;
            }

            db.prepare(`
                INSERT INTO approval_audit_logs 
                (request_type, request_id, reviewer_id, reviewer_role, previous_status, new_status, decision_reason)
                VALUES ('od', ?, ?, ?, ?, ?, ?)
            `).run(id, reviewerId, reviewerRole, previousStatus, status, decisionReason);
        });

        updateTx();

        res.json({ message: 'OD status updated successfully', status, decisionTime });
    } catch (err) {
        if (err.statusCode === 409) {
            return res.status(409).json({ error: err.message });
        }
        console.error('Error updating OD status:', err.stack || err.message || err);
        res.status(500).json({ error: 'Failed to update OD status due to an internal server error.' });
    }
};

exports.getAllLeaves = (req, res) => {
    try {
        const userRole = req.user?.role?.toLowerCase();
        const { role } = req.query; // 'STAFF' or 'PRINCIPAL'
        
        let query = `
            SELECT l.id, l.user_id, l.type, l.start_date, l.end_date, l.reason, l.status, l.role,
                   l.created_at, l.reviewed_by, l.decision_time, l.decision_reason,
                   u.name, u.phone, u.department, u.college, u.institute_id,
                   rev.name AS reviewer_name
            FROM leaves l 
            LEFT JOIN users u ON l.user_id = u.id
            LEFT JOIN users rev ON l.reviewed_by = rev.id
        `;
        let params = [];
        let conditions = [];

        if (userRole === 'hoi' || userRole === 'principal') {
            const scope = resolveInstituteScope(db, req.user);
            if (!scope.authorized) {
                return res.status(scope.status).json({ error: scope.error, code: scope.code });
            }
            const instFilter = buildInstituteUserCondition('u', scope.instituteId);
            // Principals are scoped exclusively to staff requests within their selected institute
            conditions.push("l.role = 'STAFF'");
            conditions.push("l.user_id != ?");
            params.push(req.user.id);
            conditions.push(instFilter.clause);
            params.push(...instFilter.params);
        } else if (userRole === 'admin') {
            if (role) {
                conditions.push("l.role = ?");
                params.push(role.toUpperCase());
            }
        } else {
            return res.status(403).json({ error: 'Forbidden. Insufficient permissions to view all leaves.' });
        }

        if (conditions.length > 0) {
            query += ` WHERE ${conditions.join(' AND ')}`;
        }
        query += ` ORDER BY l.start_date DESC`;

        const leaves = db.prepare(query).all(...params);
        res.json(leaves);
    } catch (err) {
        console.error('Error fetching all leaves:', err.stack || err.message || err);
        res.status(500).json({ error: 'Failed to fetch leaves due to an internal server error.' });
    }
};

exports.getAllODs = (req, res) => {
    try {
        const userRole = req.user?.role?.toLowerCase();
        const { role } = req.query; // 'STAFF' or 'PRINCIPAL'

        let query = `
            SELECT o.id, o.user_id, o.purpose, o.place, o.date, o.start_date, o.end_date, o.total_days, o.status, o.role,
                   o.document_name, o.document_path, o.document_mime, o.document_size, o.uploaded_at, o.created_at,
                   CASE WHEN (o.document_path IS NOT NULL AND TRIM(o.document_path) != '')
                          OR EXISTS (SELECT 1 FROM od_documents d WHERE d.od_id = o.id)
                        THEN 1 ELSE 0 END AS has_attachment,
                   o.reviewed_by, o.decision_time, o.decision_reason,
                   u.name, u.phone, u.department, u.employee_id, u.college, u.institute_id,
                   rev.name AS reviewer_name
            FROM od_requests o 
            LEFT JOIN users u ON o.user_id = u.id
            LEFT JOIN users rev ON o.reviewed_by = rev.id
        `;
        let params = [];
        let conditions = [];

        if (userRole === 'hoi' || userRole === 'principal') {
            const scope = resolveInstituteScope(db, req.user);
            if (!scope.authorized) {
                return res.status(scope.status).json({ error: scope.error, code: scope.code });
            }
            const instFilter = buildInstituteUserCondition('u', scope.instituteId);
            // Principals are scoped exclusively to staff requests within their selected institute
            conditions.push("o.role = 'STAFF'");
            conditions.push("o.user_id != ?");
            params.push(req.user.id);
            conditions.push(instFilter.clause);
            params.push(...instFilter.params);
        } else if (userRole === 'admin') {
            if (role) {
                conditions.push("o.role = ?");
                params.push(role.toUpperCase());
            }
        } else {
            return res.status(403).json({ error: 'Forbidden. Insufficient permissions to view all ODs.' });
        }

        if (conditions.length > 0) {
            query += ` WHERE ${conditions.join(' AND ')}`;
        }
        query += ` ORDER BY COALESCE(o.start_date, o.date) DESC, o.id DESC`;

        const ods = db.prepare(query).all(...params);
        res.json(ods.map(normalizeODRecord));
    } catch (err) {
        console.error('Error fetching all ODs:', err.stack || err.message || err);
        res.status(500).json({ error: 'Failed to fetch ODs due to an internal server error.' });
    }
};

exports.getAuditHistory = (req, res) => {
    try {
        if (!req.user) {
            return res.status(401).json({ error: 'Unauthorized' });
        }
        const { type, id } = req.params;
        if (!['leave', 'od'].includes(type)) {
            return res.status(400).json({ error: 'Invalid request type. Must be leave or od.' });
        }

        let target;
        if (type === 'leave') {
            target = db.prepare('SELECT * FROM leaves WHERE id = ?').get(id);
        } else {
            target = db.prepare('SELECT * FROM od_requests WHERE id = ?').get(id);
        }

        if (!target) {
            return res.status(404).json({ error: 'Request not found.' });
        }

        const userRole = req.user.role?.toLowerCase();
        const isOwner = target.user_id === req.user.id;
        const isAdmin = userRole === 'admin';
        const isPrincipal = (userRole === 'hoi' || userRole === 'principal') && target.role === 'STAFF';

        if (!isOwner && !isAdmin && !isPrincipal) {
            return res.status(403).json({ error: 'Forbidden. You do not have permission to view this audit history.' });
        }

        if (isPrincipal && !isOwner) {
            const instAccess = verifyPrincipalRecordAccess(req.user, target.user_id);
            if (!instAccess.allowed) {
                return res.status(instAccess.status).json({ error: instAccess.error, code: instAccess.code });
            }
        }

        const logs = db.prepare(`
            SELECT a.id, a.request_type, a.request_id, a.reviewer_id, a.reviewer_role, 
                   a.previous_status, a.new_status, a.decision_reason, a.created_at,
                   u.name as reviewer_name
            FROM approval_audit_logs a
            LEFT JOIN users u ON a.reviewer_id = u.id
            WHERE a.request_type = ? AND a.request_id = ?
            ORDER BY a.created_at ASC
        `).all(type, id);

        res.json(logs);
    } catch (err) {
        console.error('Error fetching audit history:', err.message || err);
        res.status(500).json({ error: 'Failed to fetch audit history' });
    }
};

exports.deleteLeave = (req, res) => {
    try {
        const { id } = req.params;
        const leave = db.prepare('SELECT * FROM leaves WHERE id = ?').get(id);
        if (!leave) return res.status(404).json({ error: 'Leave not found' });

        const isOwner = leave.user_id === req.user.id;
        const isAdmin = req.user.role?.toLowerCase() === 'admin';
        const isPrincipal = req.user.role?.toLowerCase() === 'hoi' || req.user.role?.toLowerCase() === 'principal';

        if (isAdmin || (isPrincipal && leave.role === 'STAFF')) {
            if (isPrincipal && !isOwner) {
                const instAccess = verifyPrincipalRecordAccess(req.user, leave.user_id);
                if (!instAccess.allowed) {
                    return res.status(instAccess.status).json({ error: instAccess.error, code: instAccess.code });
                }
            }
            // Rule: Only after 1 month
            const applyDate = parseLocalDate(leave.start_date);
            const oneMonthAgo = new Date();
            oneMonthAgo.setMonth(oneMonthAgo.getMonth() - 1);
            if (applyDate > oneMonthAgo) {
                return res.status(403).json({ error: 'Admin/Principal can only clear applications older than 1 month' });
            }
        } else if (!isOwner) {
            return res.status(403).json({ error: 'You can only clear your own applications' });
        }

        db.prepare('DELETE FROM leaves WHERE id = ?').run(id);
        res.json({ message: 'Leave application cleared' });
    } catch (err) {
        console.error('Error deleting leave:', err.stack || err.message || err);
        res.status(500).json({ error: 'Failed to clear leave application.' });
    }
};

exports.deleteOD = (req, res) => {
    try {
        const { id } = req.params;
        const od = db.prepare('SELECT * FROM od_requests WHERE id = ?').get(id);
        if (!od) return res.status(404).json({ error: 'OD not found' });

        const isOwner = od.user_id === req.user.id;
        const isAdmin = req.user.role?.toLowerCase() === 'admin';
        const isPrincipal = req.user.role?.toLowerCase() === 'hoi' || req.user.role?.toLowerCase() === 'principal';

        if (isAdmin || (isPrincipal && (!od.role || od.role.toUpperCase() === 'STAFF'))) {
            if (isPrincipal && !isOwner) {
                const instAccess = verifyPrincipalRecordAccess(req.user, od.user_id);
                if (!instAccess.allowed) {
                    return res.status(instAccess.status).json({ error: instAccess.error, code: instAccess.code });
                }
            }
            // Rule: Only after 1 month
            const applyDate = parseLocalDate(od.start_date || od.date);
            const oneMonthAgo = new Date();
            oneMonthAgo.setMonth(oneMonthAgo.getMonth() - 1);
            if (applyDate > oneMonthAgo) {
                return res.status(403).json({ error: 'Admin/Principal can only clear applications older than 1 month' });
            }
        } else if (!isOwner) {
            return res.status(403).json({ error: 'You can only clear your own applications' });
        }

        // Clean up file if present
        if (od.document_path) {
            const filePath = resolveSafeDiskPath(od.document_path);
            if (filePath && fs.existsSync(filePath)) {
                try {
                    fs.unlinkSync(filePath);
                } catch (err) {
                    console.error('Failed to delete file from disk during deletion:', err.message);
                }
            }
        }

        db.prepare('DELETE FROM od_requests WHERE id = ?').run(id);
        res.json({ message: 'OD application cleared' });
    } catch (err) {
        console.error('Error deleting OD:', err.stack || err.message || err);
        res.status(500).json({ error: 'Failed to clear OD application.' });
    }
};

exports.viewODDocument = (req, res) => {
    try {
        const result = resolveAuthorizedODDocument(req, res, 'view');
        if (!result) return;
        const { stored } = result;

        res.setHeader('Content-Type', stored.mimeType);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cache-Control', 'private, no-store');
        res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(stored.filename)}"`);
        res.send(stored.buffer);
    } catch (err) {
        console.error('Error viewing document:', err.message || err);
        res.status(500).json({ error: 'Failed to view document.' });
    }
};

exports.downloadODDocument = (req, res) => {
    try {
        const result = resolveAuthorizedODDocument(req, res, 'download');
        if (!result) return;
        const { stored } = result;

        res.setHeader('Content-Type', stored.mimeType);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cache-Control', 'private, no-store');
        res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(stored.filename)}"`);
        res.send(stored.buffer);
    } catch (err) {
        console.error('Error downloading document:', err.message || err);
        res.status(500).json({ error: 'Failed to download document.' });
    }
};



