module.exports = {
    version: 27,
    name: 'permanent_principal_7411666177',
    up: (db) => {
        console.log('[MIGRATION 027] Removing demo Principal 8888888888 and setting permanent Principal 7411666177...');

        const NEW_PRINCIPAL_PHONE = '7411666177';
        const OLD_DEMO_PHONE = '8888888888';

        const tx = db.transaction(() => {
            const existingNew = db.prepare(`
                SELECT id, name, phone, role, employee_id, status
                FROM users
                WHERE phone IN (?, ?, ?) OR phone LIKE ?
                LIMIT 1
            `).get(NEW_PRINCIPAL_PHONE, `+91${NEW_PRINCIPAL_PHONE}`, `91${NEW_PRINCIPAL_PHONE}`, `%${NEW_PRINCIPAL_PHONE}%`);

            const existingPrincipals = db.prepare(`
                SELECT id, name, phone, role, employee_id, status
                FROM users
                WHERE LOWER(role) IN ('hoi', 'principal')
                   OR phone IN (?, ?, ?)
                   OR phone LIKE ?
                ORDER BY id ASC
            `).all(OLD_DEMO_PHONE, `+91${OLD_DEMO_PHONE}`, `91${OLD_DEMO_PHONE}`, `%${OLD_DEMO_PHONE}%`);

            let keptPrincipalId = null;

            if (existingNew) {
                // Ensure the permanent 7411666177 row is active Principal / HOI
                db.prepare(`
                    UPDATE users
                    SET phone = ?, role = 'hoi', status = 'active'
                    WHERE id = ?
                `).run(NEW_PRINCIPAL_PHONE, existingNew.id);
                keptPrincipalId = existingNew.id;

                // Reassign any historical records from old 8888888888 / previous Principal rows without losing data
                for (const oldRow of existingPrincipals) {
                    if (oldRow.id === existingNew.id) continue;
                    db.prepare('UPDATE attendance SET user_id = ? WHERE user_id = ?').run(existingNew.id, oldRow.id);
                    db.prepare('UPDATE leaves SET user_id = ? WHERE user_id = ?').run(existingNew.id, oldRow.id);
                    db.prepare('UPDATE leaves SET reviewed_by = ? WHERE reviewed_by = ?').run(existingNew.id, oldRow.id);
                    db.prepare('UPDATE od_requests SET user_id = ? WHERE user_id = ?').run(existingNew.id, oldRow.id);
                    db.prepare('UPDATE od_requests SET reviewed_by = ? WHERE reviewed_by = ?').run(existingNew.id, oldRow.id);
                    try { db.prepare('UPDATE od_documents SET user_id = ? WHERE user_id = ?').run(existingNew.id, oldRow.id); } catch {}
                    try { db.prepare('UPDATE approval_audit_logs SET reviewer_id = ? WHERE reviewer_id = ?').run(existingNew.id, oldRow.id); } catch {}
                    try { db.prepare('DELETE FROM employee_locations WHERE user_id = ?').run(oldRow.id); } catch {}
                    try { db.prepare('DELETE FROM user_sessions WHERE user_id = ?').run(oldRow.id); } catch {}
                    try { db.prepare('DELETE FROM trusted_devices WHERE user_id = ?').run(oldRow.id); } catch {}
                    db.prepare('DELETE FROM users WHERE id = ?').run(oldRow.id);
                }
            } else if (existingPrincipals.length > 0) {
                const primary = existingPrincipals.find(r => r.id === 2) || existingPrincipals[0];
                db.prepare(`
                    UPDATE users
                    SET phone = ?, role = 'hoi', status = 'active'
                    WHERE id = ?
                `).run(NEW_PRINCIPAL_PHONE, primary.id);
                keptPrincipalId = primary.id;

                for (const extra of existingPrincipals) {
                    if (extra.id === primary.id) continue;
                    db.prepare('UPDATE attendance SET user_id = ? WHERE user_id = ?').run(primary.id, extra.id);
                    db.prepare('UPDATE leaves SET user_id = ? WHERE user_id = ?').run(primary.id, extra.id);
                    db.prepare('UPDATE leaves SET reviewed_by = ? WHERE reviewed_by = ?').run(primary.id, extra.id);
                    db.prepare('UPDATE od_requests SET user_id = ? WHERE user_id = ?').run(primary.id, extra.id);
                    db.prepare('UPDATE od_requests SET reviewed_by = ? WHERE reviewed_by = ?').run(primary.id, extra.id);
                    try { db.prepare('UPDATE od_documents SET user_id = ? WHERE user_id = ?').run(primary.id, extra.id); } catch {}
                    try { db.prepare('UPDATE approval_audit_logs SET reviewer_id = ? WHERE reviewer_id = ?').run(primary.id, extra.id); } catch {}
                    try { db.prepare('DELETE FROM employee_locations WHERE user_id = ?').run(extra.id); } catch {}
                    try { db.prepare('DELETE FROM user_sessions WHERE user_id = ?').run(extra.id); } catch {}
                    try { db.prepare('DELETE FROM trusted_devices WHERE user_id = ?').run(extra.id); } catch {}
                    db.prepare('DELETE FROM users WHERE id = ?').run(extra.id);
                }
            } else {
                const idTaken = db.prepare('SELECT id FROM users WHERE id = 2').get();
                if (!idTaken) {
                    db.prepare(`
                        INSERT INTO users (id, name, phone, role, department, employee_id, status)
                        VALUES (2, 'Principal', ?, 'hoi', 'Executive Academic Administration', 'EMP001', 'active')
                    `).run(NEW_PRINCIPAL_PHONE);
                    keptPrincipalId = 2;
                } else {
                    const res = db.prepare(`
                        INSERT INTO users (name, phone, role, department, employee_id, status)
                        VALUES ('Principal', ?, 'hoi', 'Executive Academic Administration', 'EMP001', 'active')
                    `).run(NEW_PRINCIPAL_PHONE);
                    keptPrincipalId = Number(res.lastInsertRowid);
                }
            }

            // Purge any leftover OTPs/lockouts/sessions for removed demo number 8888888888
            db.prepare('DELETE FROM otps WHERE phone LIKE ?').run(`%${OLD_DEMO_PHONE}%`);
            try { db.prepare('DELETE FROM auth_lockouts WHERE identifier LIKE ?').run(`%${OLD_DEMO_PHONE}%`); } catch {}
            try { db.prepare('DELETE FROM auth_lockouts WHERE identifier LIKE ?').run(`%${NEW_PRINCIPAL_PHONE}%`); } catch {}
            db.prepare('DELETE FROM otps WHERE phone LIKE ?').run(`%${NEW_PRINCIPAL_PHONE}%`);

            console.log(`[MIGRATION 027] Permanent Principal active (user ID: ${keptPrincipalId}, phone: ${NEW_PRINCIPAL_PHONE}).`);
        });

        tx();

        try {
            db.pragma('wal_checkpoint(TRUNCATE)');
        } catch (e) {}
    }
};
