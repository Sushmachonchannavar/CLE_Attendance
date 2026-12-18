module.exports = {
    version: 33,
    name: 'add_od_date_range',
    up: (db) => {
        console.log('[MIGRATION 033] Adding start_date, end_date, and total_days columns to od_requests...');

        db.transaction(() => {
            const cols = db.prepare('PRAGMA table_info(od_requests)').all().map((c) => c.name);
            if (!cols.includes('start_date')) {
                db.exec('ALTER TABLE od_requests ADD COLUMN start_date TEXT');
            }
            if (!cols.includes('end_date')) {
                db.exec('ALTER TABLE od_requests ADD COLUMN end_date TEXT');
            }
            if (!cols.includes('total_days')) {
                db.exec('ALTER TABLE od_requests ADD COLUMN total_days INTEGER DEFAULT 1');
            }

            // Preserve all historical single-day OD records without altering original dates
            db.exec(`
                UPDATE od_requests
                SET start_date = COALESCE(NULLIF(TRIM(start_date), ''), date),
                    end_date = COALESCE(NULLIF(TRIM(end_date), ''), NULLIF(TRIM(start_date), ''), date),
                    total_days = COALESCE(total_days, 1)
                WHERE start_date IS NULL OR TRIM(start_date) = ''
                   OR end_date IS NULL OR TRIM(end_date) = ''
                   OR total_days IS NULL
            `);
        })();

        console.log('[MIGRATION 033] od_requests start_date, end_date, total_days ready.');
    }
};
