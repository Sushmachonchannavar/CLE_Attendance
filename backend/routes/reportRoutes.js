const express = require('express');
const router = express.Router();
const reportController = require('../controllers/reportController');
const attendanceController = require('../controllers/attendanceController');
const auth = require('../middleware/authMiddleware');
const role = require('../middleware/roleMiddleware');

router.get('/staff-count', auth, role(['admin', 'hoi', 'principal']), reportController.getStaffCount);
router.get('/staff', auth, role(['admin', 'hoi', 'principal']), reportController.getStaffList);
router.get('/daily', auth, role(['admin', 'hoi', 'principal']), reportController.getDailyReport);
router.get('/stream', auth, role(['admin', 'hoi', 'principal']), attendanceController.streamAttendanceEvents);
router.get('/monthly', auth, role(['admin', 'hoi', 'principal']), reportController.getMonthlyReport);
router.get('/monthly/summary', auth, role(['admin', 'hoi', 'principal']), reportController.getMonthlySummary);
router.get('/monthly/leave-od', auth, role(['admin', 'hoi', 'principal']), reportController.getMonthlyLeaveODRegister);
router.get('/monthly/leave-od/download', auth, role(['admin', 'hoi', 'principal']), reportController.downloadMonthlyLeaveODRegister);
router.get('/monthly/download', auth, role(['admin', 'hoi', 'principal']), reportController.downloadMonthlyReport);
router.get('/database/backup', auth, role(['admin', 'hoi', 'principal']), reportController.downloadDatabaseBackup);
router.get('/database/health', auth, role(['admin', 'hoi', 'principal']), reportController.getDatabaseHealth);

module.exports = router;
