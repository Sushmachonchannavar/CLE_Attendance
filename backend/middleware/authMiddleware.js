const jwt = require('jsonwebtoken');

const FALLBACK_JWT_SECRET = 'cle_secret_key_minimum_32_characters_prod_fallback';
const getJwtSecret = () => process.env.JWT_SECRET || FALLBACK_JWT_SECRET;

function extractToken(req) {
    // 1. Authorization Bearer header (used by mobile apps, Capacitor, CLI, API clients)
    const authHeader = req.header ? req.header('Authorization') : req.headers?.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
        const bearer = authHeader.substring(7).trim();
        if (bearer) return bearer;
    }

    // 2. Cookie parser (req.cookies.token)
    if (req.cookies && req.cookies.token) {
        return req.cookies.token;
    }

    // 3. Fallback header cookie parsing
    if (req.headers && req.headers.cookie) {
        const match = req.headers.cookie.match(/(?:^|;\s*)token=([^;]+)/);
        if (match && match[1]) {
            return decodeURIComponent(match[1]);
        }
    }

    return null;
}

module.exports = (req, res, next) => {
    const jwtSecret = getJwtSecret();
    const token = extractToken(req);
    if (!token) {
        return res.status(401).json({ 
            error: 'Access denied. No valid authentication session or token provided.',
            code: 'NO_TOKEN'
        });
    }

    try {
        const decoded = jwt.verify(token, jwtSecret);
        if (!decoded || !decoded.id || !decoded.role) {
            return res.status(401).json({ error: 'Invalid token payload.', code: 'INVALID_TOKEN_PAYLOAD' });
        }

        const db = require('../database');
        const { getInstituteById } = require('../utils/institutes');
        let sessionRecord = null;
        let hasSessionRecord = false;

        // Verify if session has been explicitly revoked in SQLite and resolve session-level institute binding
        if (decoded.sessionId) {
            try {
                sessionRecord = db
                    .prepare('SELECT is_revoked, expires_at, selected_institute_id FROM user_sessions WHERE id = ?')
                    .get(decoded.sessionId);
                if (sessionRecord) {
                    hasSessionRecord = true;
                    if (sessionRecord.is_revoked === 1 || new Date(sessionRecord.expires_at) <= new Date()) {
                        return res.status(401).json({ 
                            error: 'Session has been revoked or expired.',
                            code: 'SESSION_REVOKED'
                        });
                    }
                }
            } catch (dbErr) {
                // Table might not exist yet during initial boot
            }
        }

        const roleLower = decoded.role.toLowerCase();
        let validatedInstituteId = null;
        if (roleLower === 'hoi' || roleLower === 'principal') {
            const rawInstId = hasSessionRecord
                ? sessionRecord.selected_institute_id
                : decoded.instituteId;
            const inst = getInstituteById(db, rawInstId);
            validatedInstituteId = inst ? inst.id : null;
        }

        req.user = {
            id: decoded.id,
            role: roleLower,
            employeeId: decoded.employeeId,
            phone: decoded.phone,
            instituteId: validatedInstituteId,
            sessionId: decoded.sessionId || null,
            deviceId: decoded.deviceId || (req.headers && (req.headers['x-device-id'] || req.headers['X-Device-Id'])) || (req.header ? req.header('x-device-id') : null) || null
        };
        next();
    } catch (ex) {
        const isExpired = ex.name === 'TokenExpiredError';
        return res.status(401).json({ 
            error: isExpired ? 'Access token has expired.' : 'Invalid or expired token.',
            code: isExpired ? 'TOKEN_EXPIRED' : 'INVALID_TOKEN'
        });
    }
};
