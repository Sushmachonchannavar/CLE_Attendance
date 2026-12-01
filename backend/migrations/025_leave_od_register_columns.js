module.exports = {
    up: (db) => {
        console.log('[MIGRATION 025] Adding persistent created_at timestamps to leaves and od_requests...');

        try {
            db.prepare('ALTER TABLE leaves ADD COLUMN created_at TEXT').run();
        } catch (e) {}

        try {
            db.prepare('ALTER TABLE od_requests ADD COLUMN created_at TEXT').run();
        } catch (e) {}

        // Backfill historical records without altering any existing status or decision data
        db.prepare(`
            UPDATE leaves
            SET created_at = COALESCE(decision_time, start_date)
            WHERE created_at IS NULL OR TRIM(created_at) = ''
        `).run();

        db.prepare(`
            UPDATE od_requests
            SET created_at = COALESCE(uploaded_at, decision_time, date)
            WHERE created_at IS NULL OR TRIM(created_at) = ''
        `).run();

        console.log('[MIGRATION 025] Leave & OD Register schema verification complete.');
    }
};
