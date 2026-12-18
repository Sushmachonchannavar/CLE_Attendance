module.exports = {
    version: 30,
    name: 'location_movement_history',
    up: (db) => {
        console.log('[MIGRATION 030] Creating employee_location_history table for continuous GPS trail storage...');

        db.transaction(() => {
            db.exec(`
                CREATE TABLE IF NOT EXISTS employee_location_history (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    user_id INTEGER NOT NULL,
                    attendance_id INTEGER,
                    date TEXT NOT NULL,
                    latitude REAL NOT NULL,
                    longitude REAL NOT NULL,
                    accuracy REAL,
                    is_inside_campus INTEGER NOT NULL DEFAULT 1,
                    point_type TEXT NOT NULL DEFAULT 'movement',
                    recorded_at TEXT NOT NULL,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                )
            `);

            db.exec(`
                CREATE INDEX IF NOT EXISTS idx_loc_history_user_date
                ON employee_location_history(user_id, date, recorded_at, id)
            `);
        })();

        console.log('[MIGRATION 030] employee_location_history ready.');
    }
};
