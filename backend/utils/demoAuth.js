const crypto = require('crypto');

/**
 * Checks whether demo login is enabled.
 * - Enabled by default unless explicitly disabled via DEMO_LOGIN_ENABLED=false.
 * - If DEMO_LOGIN_ENABLED=false is configured, all demo login is strictly disabled.
 */
function isDemoLoginEnabled() {
    return process.env.DEMO_LOGIN_ENABLED !== 'false';
}

/**
 * Returns the configured demo parameters.
 * Demo login is restricted EXCLUSIVELY to:
 * - Demo Admin (9999999999) with demo OTP 123456.
 * Principal (7411666177), Real Admin (9448378417), and Staff strictly require real SMS OTP.
 */
function getDemoConfig() {
    const demoAdminPhone = (process.env.DEMO_ADMIN_PHONE || '9999999999').replace(/\D/g, '').slice(-10);
    const demoOtp = (process.env.DEMO_OTP || '123456').trim();

    return {
        demoAdminPhone,
        demoOtp
    };
}

/**
 * Determines if a login request qualifies for demo login.
 * STRICT CRITERIA:
 * 1. Demo login must be enabled.
 * 2. Roles 'staff', 'hoi', and 'principal' NEVER use demo login and strictly require real SMS OTP.
 * 3. Principal permanent number (7411666177) and removed demo number (8888888888) NEVER qualify.
 * 4. Role 'admin' is authorized ONLY if phone matches DEMO_ADMIN_PHONE (9999999999).
 */
function isDemoLogin(phone, role) {
    if (!isDemoLoginEnabled()) return false;
    if (!phone || !role) return false;

    const roleNorm = role.toString().trim().toLowerCase();

    // Staff and Principal strictly require real SMS OTP; demo login is never allowed.
    if (roleNorm === 'staff' || roleNorm === 'hoi' || roleNorm === 'principal') {
        return false;
    }

    const cleanPhone = phone.toString().replace(/\D/g, '').slice(-10);
    if (cleanPhone.length !== 10) return false;

    if (cleanPhone === '8888888888' || cleanPhone === '7411666177') {
        return false;
    }

    const config = getDemoConfig();

    // Demo Admin: strictly authorized ONLY for DEMO_ADMIN_PHONE (9999999999) under role 'admin'
    if (roleNorm === 'admin') {
        return cleanPhone === config.demoAdminPhone;
    }

    return false;
}

/**
 * Handles OTP dispatch simulation for authorized Demo Admin account only.
 */
function handleDemoSendOtp(phone, role, db) {
    if (!isDemoLogin(phone, role)) {
        return { success: false, error: 'Unauthorized demo login attempt.' };
    }

    const cleanPhone = phone.toString().replace(/\D/g, '').slice(-10);
    const withPlus91 = '+91' + cleanPhone;
    const { demoOtp } = getDemoConfig();

    const hashedOtp = crypto.createHash('sha256').update(demoOtp).digest('hex');
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();

    try {
        db.prepare("DELETE FROM auth_lockouts WHERE identifier LIKE ? OR identifier LIKE ?").run(`%${cleanPhone}%`, `%${withPlus91}%`);
    } catch (lockoutResetErr) {
        // Non-fatal
    }

    db.prepare('INSERT OR REPLACE INTO otps (phone, otp, expires_at, attempts) VALUES (?, ?, ?, 0)').run(withPlus91, hashedOtp, expiresAt);
    db.prepare('INSERT OR REPLACE INTO otps (phone, otp, expires_at, attempts) VALUES (?, ?, ?, 0)').run(cleanPhone, hashedOtp, expiresAt);

    try {
        const userRow = db.prepare("SELECT employee_id FROM users WHERE phone = ? OR phone = ?").get(withPlus91, cleanPhone);
        if (userRow?.employee_id) {
            db.prepare('UPDATE attendance_otps SET is_used = 1 WHERE employee_id = ? AND is_used = 0').run(userRow.employee_id);
            db.prepare('INSERT INTO attendance_otps (employee_id, otp, expires_at, is_used, attempts) VALUES (?, ?, ?, 0, 0)').run(userRow.employee_id, hashedOtp, expiresAt);
        }
    } catch (syncErr) {
        // Non-fatal
    }

    return {
        success: true,
        message: 'OTP request submitted. Please check your registered mobile phone.'
    };
}

/**
 * Verifies demo OTP for authorized Demo Admin account only.
 */
function verifyDemoOtp(phone, role, otp, db) {
    if (!isDemoLogin(phone, role)) {
        return null;
    }

    const cleanPhone = phone.toString().replace(/\D/g, '').slice(-10);
    const withPlus91 = '+91' + cleanPhone;
    const { demoOtp } = getDemoConfig();
    const cleanOtp = (otp || '').toString().trim();

    if (cleanOtp !== demoOtp) {
        try {
            const row = db.prepare('SELECT attempts FROM otps WHERE phone = ? OR phone = ?').get(withPlus91, cleanPhone);
            const attempts = ((row && row.attempts) || 0) + 1;
            db.prepare('UPDATE otps SET attempts = ? WHERE phone = ? OR phone = ?').run(attempts, withPlus91, cleanPhone);

            if (attempts >= 5) {
                const lockUntil = new Date(Date.now() + 15 * 60 * 1000).toISOString();
                db.prepare('INSERT INTO auth_lockouts (identifier, locked_until, reason) VALUES (?, ?, ?)').run(
                    cleanPhone,
                    lockUntil,
                    'Exceeded 5 failed demo verification attempts'
                );
                db.prepare('DELETE FROM otps WHERE phone = ? OR phone = ?').run(withPlus91, cleanPhone);
                return {
                    success: false,
                    locked: true,
                    error: 'Account locked for 15 minutes due to 5 consecutive failed verification attempts.'
                };
            }

            const remaining = 5 - attempts;
            return {
                success: false,
                error: `Invalid OTP. (${remaining} attempt${remaining === 1 ? '' : 's'} remaining)`
            };
        } catch {
            return { success: false, error: 'Invalid OTP' };
        }
    }

    try {
        db.prepare('DELETE FROM otps WHERE phone = ? OR phone = ?').run(withPlus91, cleanPhone);
        const userRow = db.prepare("SELECT employee_id FROM users WHERE phone = ? OR phone = ?").get(withPlus91, cleanPhone);
        if (userRow?.employee_id) {
            db.prepare('DELETE FROM attendance_otps WHERE employee_id = ?').run(userRow.employee_id);
        }
    } catch (cleanupErr) {
        // Non-fatal
    }

    return { success: true };
}

module.exports = {
    isDemoLoginEnabled,
    getDemoConfig,
    isDemoLogin,
    handleDemoSendOtp,
    verifyDemoOtp
};
