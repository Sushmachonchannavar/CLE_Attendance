module.exports = {
    up: (db) => {
        console.log('[MIGRATION 024] Creating college & government holiday calendar table...');

        db.prepare(`
            CREATE TABLE IF NOT EXISTS holidays (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                date TEXT NOT NULL UNIQUE,
                name TEXT NOT NULL,
                type TEXT NOT NULL DEFAULT 'government',
                created_at TEXT DEFAULT CURRENT_TIMESTAMP
            )
        `).run();

        db.prepare('CREATE INDEX IF NOT EXISTS idx_holidays_date ON holidays(date)').run();

        // Official Karnataka Government & CLE Society College Holiday Calendar (2025-2027)
        const holidays = [
            // Fixed National & Karnataka Statutory Holidays (2025)
            ['2025-01-14', 'Makara Sankranti', 'government'],
            ['2025-01-26', 'Republic Day', 'government'],
            ['2025-02-26', 'Maha Shivaratri', 'government'],
            ['2025-03-31', 'Id-ul-Fitr (Ramzan)', 'government'],
            ['2025-04-14', 'Dr. B.R. Ambedkar Jayanti', 'government'],
            ['2025-04-18', 'Good Friday', 'government'],
            ['2025-05-01', 'May Day (Labour Day)', 'government'],
            ['2025-08-15', 'Independence Day', 'government'],
            ['2025-08-27', 'Ganesh Chaturthi', 'government'],
            ['2025-10-02', 'Gandhi Jayanti / Vijayadashami', 'government'],
            ['2025-11-01', 'Karnataka Rajyotsava', 'government'],
            ['2025-12-25', 'Christmas Day', 'government'],

            // Official Karnataka Government General Holidays 2026
            ['2026-01-15', 'Uttarayana Punyakala / Makara Sankranti', 'government'],
            ['2026-01-26', 'Republic Day', 'government'],
            ['2026-02-15', 'Maha Shivaratri', 'government'],
            ['2026-03-19', 'Ugadi Festival', 'government'],
            ['2026-03-21', 'Khutub-E-Ramzan (Id-ul-Fitr)', 'government'],
            ['2026-03-31', 'Mahaveera Jayanthi', 'government'],
            ['2026-04-03', 'Good Friday', 'government'],
            ['2026-04-14', 'Dr. B.R. Ambedkar Jayanthi', 'government'],
            ['2026-04-20', 'Basava Jayanthi / Akshaya Tritiya', 'government'],
            ['2026-05-01', 'May Day (Labour Day)', 'government'],
            ['2026-05-28', 'Bakrid (Id-ul-Zuha)', 'government'],
            ['2026-06-26', 'Last Day of Moharam', 'government'],
            ['2026-08-15', 'Independence Day', 'government'],
            ['2026-08-26', 'Eid-Milad', 'government'],
            ['2026-09-14', 'Varasiddhi Vinayaka Vrata (Ganesh Chaturthi)', 'government'],
            ['2026-10-02', 'Gandhi Jayanthi', 'government'],
            ['2026-10-20', 'Mahanavami / Ayudhapooja', 'government'],
            ['2026-10-21', 'Vijayadasami', 'government'],
            ['2026-11-01', 'Karnataka Rajyotsava', 'government'],
            ['2026-11-10', 'Balipadyami / Deepavali', 'government'],
            ['2026-11-27', 'Kanakadasa Jayanthi', 'government'],
            ['2026-12-25', 'Christmas Day', 'government'],

            // Fixed National & Karnataka Statutory Holidays (2027)
            ['2027-01-26', 'Republic Day', 'government'],
            ['2027-05-01', 'May Day (Labour Day)', 'government'],
            ['2027-08-15', 'Independence Day', 'government'],
            ['2027-10-02', 'Gandhi Jayanti', 'government'],
            ['2027-11-01', 'Karnataka Rajyotsava', 'government'],
            ['2027-12-25', 'Christmas Day', 'government']
        ];

        const insertStmt = db.prepare(`
            INSERT OR IGNORE INTO holidays (date, name, type)
            VALUES (?, ?, ?)
        `);

        for (const [date, name, type] of holidays) {
            insertStmt.run(date, name, type);
        }

        console.log(`[MIGRATION 024] Seeded ${holidays.length} holiday calendar entries.`);
    }
};
