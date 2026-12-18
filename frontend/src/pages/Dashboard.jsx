import React, { useState, useEffect } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import Layout from '../components/Layout';
import AttendancePanel from '../components/AttendancePanel';
import ODAttachmentModal, { ODAttachmentActions, useODAttachmentViewer } from '../components/ODAttachmentModal';
import api from '../utils/api';
import { getTodayDate, getODDateSummary, formatToISTYMD } from '../utils/date';
import { useAttendanceSync } from '../hooks/useAttendanceSync';
import {
    Users,
    FileClock,
    ClipboardCheck,
    ClipboardX,
    ShieldAlert,
    ArrowRight,
    ArrowLeft,
    BookOpen,
    Clock,
    Calendar,
    CheckCircle2,
    CheckCircle,
    XCircle,
    FileText,
    Sparkles,
    X,
    Phone,
    UserCog,
    Filter,
    Landmark,
    ArrowLeftRight
} from 'lucide-react';
import { getInstituteNameById } from '../utils/institutes';

const isAdminRole = (role) => {
    if (!role) return false;
    const r = role.toString().toLowerCase();
    return r === 'admin' || r === 'hoi' || r === 'principal';
};

const isStaffPresentRecord = (u) => {
    const st = (u?.status || '').toLowerCase().trim();
    if (st === 'present' || st === 'late' || st === 'on_time' || st === 'half_day' || st === 'checked_in') {
        return true;
    }
    const hasPunchIn = Boolean(u?.punch_in && u.punch_in !== '-' && u.punch_in !== '—');
    return hasPunchIn && st !== 'absent' && st !== 'leave' && st !== 'od';
};

const getInitialDate = () => getTodayDate();

const Dashboard = () => {
    const { user } = useAuth();
    const todayDate = React.useMemo(() => getInitialDate(), []);
    const [selectedDate, setSelectedDate] = useState(todayDate);
    const [dailyReport, setDailyReport] = useState([]);
    const [reportLoaded, setReportLoaded] = useState(false);
    const [dbSummary, setDbSummary] = useState(() => {
        try {
            const cached = sessionStorage.getItem('cle_db_summary');
            return cached ? JSON.parse(cached) : null;
        } catch {
            return null;
        }
    });
    const [leaves, setLeaves] = useState([]);
    const [ods, setOds] = useState([]);
    const [staffCount, setStaffCount] = useState(() => {
        try {
            const cached = sessionStorage.getItem('cle_staff_count');
            return cached ? parseInt(cached, 10) : null;
        } catch {
            return null;
        }
    });
    const [actionLoading, setActionLoading] = useState({});
    const [activeCardModal, setActiveCardModal] = useState(null);
    const { previewDoc, openAttachment, closeAttachment, downloadAttachment } = useODAttachmentViewer();
    const [activeStaffFilter, setActiveStaffFilter] = useState('all');
    const [activeReportTab, setActiveReportTab] = useState('all');

    const loadDashboardData = React.useCallback(async (targetDate = selectedDate) => {
        if (!user || !isAdminRole(user.role)) return;
        const r = user.role?.toLowerCase();
        if ((r === 'hoi' || r === 'principal') && !user.instituteId) return;
        try {
            const dateToQuery = targetDate || selectedDate || todayDate;
            const promises = [
                api.get(`/reports/daily?date=${dateToQuery}`),
                api.get('/requests/leaves/all'),
                api.get('/requests/od/all'),
                api.get('/reports/staff-count')
            ];
            const results = await Promise.allSettled(promises);
            if (results[0].status === 'fulfilled') {
                const resData = results[0].value.data;
                const reportList = resData.report || [];
                // Only academic/teaching staff (strictly exclude admin and principal accounts)
                const staffOnly = reportList.filter(u => {
                    const r = (u.role || '').toLowerCase();
                    const n = (u.name || '').toLowerCase();
                    if (r === 'admin' || r === 'hoi' || r === 'principal') return false;
                    if (n.includes('administrator') || n.includes('principal')) return false;
                    return r === 'staff' || !r;
                });
                setDailyReport(staffOnly);
                setReportLoaded(true);
                if (resData.summary) {
                    setDbSummary(resData.summary);
                    if (typeof resData.summary.totalStaff === 'number') {
                        setStaffCount(resData.summary.totalStaff);
                        try {
                            sessionStorage.setItem('cle_staff_count', String(resData.summary.totalStaff));
                        } catch { }
                    }
                    try {
                        sessionStorage.setItem('cle_db_summary', JSON.stringify(resData.summary));
                    } catch { }
                }
            }
            if (results[1].status === 'fulfilled') setLeaves(results[1].value.data || []);
            if (results[2].status === 'fulfilled') setOds(results[2].value.data || []);
            if (results[3] && results[3].status === 'fulfilled' && typeof results[3].value?.data?.totalStaff === 'number') {
                const liveCount = results[3].value.data.totalStaff;
                setStaffCount(liveCount);
                try {
                    sessionStorage.setItem('cle_staff_count', String(liveCount));
                } catch { }
            }
        } catch (err) {
            console.error('Failed to fetch dashboard data', err);
        }
    }, [user, user?.instituteId, selectedDate, todayDate]);

    useEffect(() => {
        loadDashboardData(selectedDate);
    }, [selectedDate, loadDashboardData]);

    useEffect(() => {
        const interval = setInterval(() => {
            loadDashboardData(selectedDate);
        }, 10000);
        return () => clearInterval(interval);
    }, [loadDashboardData, selectedDate]);

    const roleLowerForSync = (user?.role || '').toString().toLowerCase().trim();
    useAttendanceSync({
        enabled: Boolean(
            user &&
            isAdminRole(user.role) &&
            !((roleLowerForSync === 'hoi' || roleLowerForSync === 'principal') && !user.instituteId)
        ),
        onUpdate: () => {
            loadDashboardData(selectedDate);
        }
    });

    useEffect(() => {
        const handleKeyDown = (e) => {
            if (e.key === 'Escape' && !previewDoc) setActiveCardModal(null);
        };
        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [previewDoc]);

    const handleUpdateLeaveStatus = async (id, newStatus) => {
        if (actionLoading[`leave-${id}`]) return;
        const target = leaves.find(l => l.id === id || String(l.id) === String(id));
        const currentStatus = (target?.status || 'pending').toLowerCase().trim();
        if (currentStatus !== 'pending') return;

        if (newStatus === 'approved') {
            const confirmed = window.confirm('Are you sure you want to approve this leave request?');
            if (!confirmed) return;
        }

        setActionLoading(prev => ({ ...prev, [`leave-${id}`]: true }));
        // Optimistically remove/update the specific item immediately so it vanishes without waiting for network response
        setLeaves(prev => prev.map(l => (l.id === id || String(l.id) === String(id)) ? { ...l, status: newStatus } : l));
        try {
            await api.put(`/requests/leaves/${id}`, { status: newStatus });
            await loadDashboardData();
        } catch (err) {
            // Revert on failure by reloading true server state
            await loadDashboardData();
            const msg = err.response?.data?.error || err.message || 'Failed to update leave status';
            alert(`Error: ${msg}`);
            console.error('Failed to update leave status', err);
        } finally {
            setActionLoading(prev => ({ ...prev, [`leave-${id}`]: false }));
        }
    };

    const handleUpdateODStatus = async (id, newStatus) => {
        if (actionLoading[`od-${id}`]) return;
        const target = ods.find(o => o.id === id || String(o.id) === String(id));
        const currentStatus = (target?.status || 'pending').toLowerCase().trim();
        if (currentStatus !== 'pending') return;

        if (newStatus === 'approved') {
            const confirmed = window.confirm('Are you sure you want to approve this OD request?');
            if (!confirmed) return;
        }

        setActionLoading(prev => ({ ...prev, [`od-${id}`]: true }));
        // Optimistically remove/update the specific item immediately so it vanishes without waiting for network response
        setOds(prev => prev.map(o => (o.id === id || String(o.id) === String(id)) ? { ...o, status: newStatus } : o));
        try {
            await api.put(`/requests/od/${id}`, { status: newStatus });
            await loadDashboardData();
        } catch (err) {
            // Revert on failure by reloading true server state
            await loadDashboardData();
            const msg = err.response?.data?.error || err.message || 'Failed to update OD status';
            alert(`Error: ${msg}`);
            console.error('Failed to update OD status', err);
        } finally {
            setActionLoading(prev => ({ ...prev, [`od-${id}`]: false }));
        }
    };

    const handleUpdateEmploymentType = async (staffId, newEmploymentType) => {
        if (!staffId || !['Full-Time', 'Part-Time'].includes(newEmploymentType)) return;
        const key = `emp-type-${staffId}`;
        if (actionLoading[key]) return;

        setActionLoading(prev => ({ ...prev, [key]: true }));
        setDailyReport(prev => prev.map(s => (s.id === staffId ? { ...s, employment_type: newEmploymentType } : s)));
        try {
            await api.put('/auth/profile', {
                targetUserId: staffId,
                employmentType: newEmploymentType
            });
            await loadDashboardData(selectedDate);
        } catch (err) {
            await loadDashboardData(selectedDate);
            const msg = err.response?.data?.error || err.message || 'Failed to update employment type';
            alert(`Error: ${msg}`);
        } finally {
            setActionLoading(prev => ({ ...prev, [key]: false }));
        }
    };

    const renderEmploymentTypeControl = (staff, testIdPrefix) => {
        const currentVal = staff.employment_type || '';
        const pillClass = currentVal === 'Full-Time'
            ? 'bg-blue-50 text-blue-700 border-blue-200'
            : currentVal === 'Part-Time'
                ? 'bg-amber-50 text-amber-700 border-amber-200'
                : 'bg-slate-100 text-slate-600 border-slate-200';
        return (
            <select
                aria-label={`Employment Type for ${staff.name}`}
                data-testid={`${testIdPrefix}-${staff.id}`}
                value={currentVal}
                disabled={Boolean(actionLoading[`emp-type-${staff.id}`])}
                onChange={(e) => handleUpdateEmploymentType(staff.id, e.target.value)}
                className={`px-2.5 py-1 rounded-full text-[11px] font-bold border outline-none cursor-pointer transition-colors ${pillClass}`}
            >
                <option value="" disabled>Not Specified</option>
                <option value="Full-Time">Full-Time</option>
                <option value="Part-Time">Part-Time</option>
            </select>
        );
    };

    const getStatusBadge = (status) => {
        switch (status?.toLowerCase()) {
            case 'approved':
                return { label: 'Approved', className: 'bg-emerald-50 text-emerald-700 border-emerald-200' };
            case 'rejected':
                return { label: 'Rejected', className: 'bg-rose-50 text-rose-700 border-rose-200' };
            default:
                return { label: 'Pending', className: 'bg-amber-50 text-amber-700 border-amber-200' };
        }
    };

    const handleCardClick = (cardType) => {
        if (cardType === 'total_staff') {
            setActiveStaffFilter('all');
            setActiveCardModal('total_staff');
        } else if (cardType === 'present_today') {
            setActiveStaffFilter('present');
            setActiveCardModal('present_today');
        } else if (cardType === 'absent_today') {
            setActiveStaffFilter('absent');
            setActiveCardModal('absent_today');
        } else if (cardType === 'pending_leaves') {
            setActiveReportTab('pending_leaves');
            setActiveCardModal('pending_leaves');
        } else if (cardType === 'pending_ods') {
            setActiveReportTab('pending_ods');
            setActiveCardModal('pending_ods');
        } else if (cardType === 'approved_requests') {
            setActiveReportTab('approved');
            setActiveCardModal('approved_requests');
        } else if (cardType === 'rejected_requests') {
            setActiveReportTab('rejected');
            setActiveCardModal('rejected_requests');
        } else if (cardType === 'leave_od_report') {
            setActiveReportTab('all');
            setActiveCardModal('leave_od_report');
        } else {
            return;
        }
        loadDashboardData(selectedDate);
    };

    const isSelectedDateToday = selectedDate === todayDate;

    // Staff statistics (strictly role: staff, exclude administrative accounts)
    const staffReport = dailyReport.filter(u => {
        const r = (u.role || '').toLowerCase();
        const n = (u.name || '').toLowerCase();
        if (r === 'admin' || r === 'hoi' || r === 'principal') return false;
        if (n.includes('administrator') || n.includes('principal')) return false;
        return r === 'staff' || !r;
    });
    const presentStaffList = staffReport.filter(isStaffPresentRecord);
    const dbStaffCount = Math.max(staffCount ?? 0, dbSummary?.totalStaff ?? 0, staffReport.length);

    const userRole = (user?.role || '').toString().toLowerCase().trim();
    const isPrincipal = userRole === 'hoi' || userRole === 'principal';
    const isAdmin = userRole === 'admin' || userRole === 'administrator';
    const isStaff = !isPrincipal && !isAdmin;

    const roleName = isPrincipal ? 'Principal' : isAdmin ? 'Administrator' : 'Faculty Member';
    const selectedInstituteName = isPrincipal
        ? (user?.selectedInstitute?.name || getInstituteNameById(user?.instituteId) || 'CLE Society Campus')
        : 'CLE Society Campus';

    // Pending Staff Leaves (strictly pending requests awaiting review)
    const pendingStaffLeaves = leaves.filter(l =>
        (isAdmin ? true : l.user_id !== user?.id) &&
        (isAdmin ? true : (!l.role || l.role.toUpperCase() === 'STAFF')) &&
        (!l.status || l.status.toLowerCase() === 'pending')
    );

    // Pending Staff ODs (strictly pending requests awaiting review)
    const pendingStaffODs = ods.filter(o =>
        (isAdmin ? true : o.user_id !== user?.id) &&
        (isAdmin ? true : (!o.role || o.role.toUpperCase() === 'STAFF')) &&
        (!o.status || o.status.toLowerCase() === 'pending')
    );

    // Admin role calculations
    const totalStaffAdmin = dbStaffCount;
    const pendingLeavesAdmin = pendingStaffLeaves.length;
    const pendingODsAdmin = pendingStaffODs.length;
    const approvedRequestsAdmin = leaves.filter(l => (isAdmin ? true : (!l.role || l.role.toUpperCase() === 'STAFF')) && l.status?.toLowerCase() === 'approved').length +
        ods.filter(o => (isAdmin ? true : (!o.role || o.role.toUpperCase() === 'STAFF')) && o.status?.toLowerCase() === 'approved').length;
    const rejectedRequestsAdmin = leaves.filter(l => (isAdmin ? true : (!l.role || l.role.toUpperCase() === 'STAFF')) && l.status?.toLowerCase() === 'rejected').length +
        ods.filter(o => (isAdmin ? true : (!o.role || o.role.toUpperCase() === 'STAFF')) && o.status?.toLowerCase() === 'rejected').length;

    // Consolidated Staff Applications List for Reports
    const consolidatedApplications = [
        ...leaves.filter(l => isAdmin ? true : (!l.role || l.role.toUpperCase() === 'STAFF')).map(l => ({
            id: `leave-${l.id}`,
            rawId: l.id,
            category: 'leave',
            categoryLabel: `${l.type || 'Staff'} Leave`,
            name: l.name || 'Staff Member',
            employee_id: l.employee_id || '—',
            department: l.department || 'Academic',
            phone: l.phone || '—',
            description: l.reason || '—',
            typeDetail: l.type || 'Leave',
            dates: l.start_date === l.end_date ? l.start_date : `${l.start_date} → ${l.end_date}`,
            startDate: l.start_date,
            endDate: l.end_date,
            applicationDate: l.created_at ? new Date(l.created_at).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : (l.start_date || '—'),
            status: (l.status || 'pending').toLowerCase(),
            reviewerName: l.reviewer_name || null,
            decisionTime: l.decision_time || null,
            decisionReason: l.decision_reason || null
        })),
        ...ods.filter(o => isAdmin ? true : (!o.role || o.role.toUpperCase() === 'STAFF')).map(o => {
            const summary = getODDateSummary(o);
            return {
                id: `od-${o.id}`,
                rawId: o.id,
                category: 'od',
                categoryLabel: 'Official Duty (OD)',
                name: o.name || 'Staff Member',
                employee_id: o.employee_id || '—',
                department: o.department || 'Academic',
                phone: o.phone || '—',
                description: `${o.place ? o.place + ': ' : ''}${o.purpose || 'Official Duty'}`,
                typeDetail: o.place || 'Official Duty',
                dates: `${summary.rangeText} (${summary.days}d)`,
                startDate: summary.startDate,
                endDate: summary.endDate,
                applicationDate: o.uploaded_at ? formatToISTYMD(o.uploaded_at, summary.startDate) : (summary.startDate || '—'),
                documentName: o.document_name || null,
                hasAttachment: Boolean(o.has_attachment || o.document_path || o.document_name),
                status: (o.status || 'pending').toLowerCase(),
                reviewerName: o.reviewer_name || null,
                decisionTime: o.decision_time || null,
                decisionReason: o.decision_reason || null
            };
        })
    ].sort((a, b) => (b.startDate || '').localeCompare(a.startDate || ''));

    // Principal (hoi) role calculations - Direct DB calculations synchronized with report records
    const totalStaffPrincipal = dbStaffCount;
    const presentStaffPrincipal = reportLoaded
        ? presentStaffList.length
        : (dbSummary?.present !== undefined ? dbSummary.present : presentStaffList.length);
    const absentStaffPrincipal = dbSummary?.absent !== undefined
        ? dbSummary.absent
        : staffReport.filter(u => (u?.status || '').toLowerCase().trim() === 'absent').length;
    const leaveStaffPrincipal = dbSummary?.onLeave !== undefined
        ? dbSummary.onLeave
        : staffReport.filter(u => (u?.status || '').toLowerCase().trim() === 'leave').length;
    const odStaffPrincipal = dbSummary?.onOD !== undefined
        ? dbSummary.onOD
        : staffReport.filter(u => (u?.status || '').toLowerCase().trim() === 'od').length;

    const pendingLeavesPrincipal = pendingStaffLeaves.length;
    const pendingODsPrincipal = pendingStaffODs.length;

    const displayedStaffReport = staffReport.filter(staff => {
        if (activeStaffFilter === 'present') return isStaffPresentRecord(staff);
        if (activeStaffFilter === 'absent') return (staff?.status || '').toLowerCase().trim() === 'absent';
        return true;
    });

    // Formatted current date
    const todayFormatted = new Date().toLocaleDateString('en-US', {
        weekday: 'long',
        year: 'numeric',
        month: 'long',
        day: 'numeric'
    });

    return (
        <Layout>
            {/* Top Welcome Card */}
            <div className="mb-6 p-6 sm:p-8 rounded-3xl bg-gradient-to-r from-blue-900 via-blue-800 to-slate-900 text-white shadow-xl shadow-blue-950/20 border border-blue-700/30 relative overflow-hidden">
                <div className="absolute right-0 top-0 w-96 h-96 bg-blue-500/10 rounded-full blur-3xl pointer-events-none" />
                <div className="relative z-10 flex flex-col md:flex-row md:items-center justify-between gap-4">
                    <div>
                        <div className="flex items-center gap-2 mb-2 flex-wrap">
                            <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold bg-amber-400/20 text-amber-300 border border-amber-400/30">
                                <Sparkles className="w-3.5 h-3.5" />
                                {roleName} Portal
                            </span>
                            {isPrincipal && (
                                <span
                                    data-testid="principal-active-institute-badge"
                                    className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold bg-cyan-400/20 text-cyan-200 border border-cyan-300/30"
                                >
                                    <Landmark className="w-3.5 h-3.5" />
                                    {selectedInstituteName}
                                </span>
                            )}
                        </div>
                        <h2 className="text-2xl sm:text-3xl font-extrabold tracking-tight">
                            Welcome back, {user?.name || 'Authorized User'}
                        </h2>
                        <p className="text-blue-200 text-xs sm:text-sm mt-1 flex items-center gap-1.5">
                            <Calendar className="w-4 h-4 text-blue-300" />
                            {todayFormatted} • {selectedInstituteName}
                        </p>
                    </div>

                    <div className="flex items-center gap-3 flex-wrap">
                        {isPrincipal && (
                            <Link
                                to="/select-institute"
                                data-testid="change-institute-btn"
                                className="px-4 py-2.5 bg-cyan-500/20 hover:bg-cyan-500/30 active:scale-95 backdrop-blur-md rounded-2xl border border-cyan-300/30 text-cyan-100 text-xs font-bold flex items-center gap-2 transition-all shadow-sm"
                                title="Change Institute"
                            >
                                <ArrowLeftRight className="w-4 h-4 text-cyan-300" />
                                <span>Change Institute</span>
                            </Link>
                        )}
                        <Link
                            to="/profile"
                            data-testid="dashboard-edit-profile-btn"
                            className="px-4 py-2.5 bg-white/10 hover:bg-white/20 active:scale-95 backdrop-blur-md rounded-2xl border border-white/15 text-white text-xs font-bold flex items-center gap-2 transition-all shadow-sm"
                            title="Edit Profile"
                        >
                            <UserCog className="w-4 h-4 text-amber-300" />
                            <span>Edit Profile</span>
                        </Link>
                        <div className="px-4 py-2.5 bg-white/10 backdrop-blur-md rounded-2xl border border-white/10 text-right">
                            <span className="block text-[10px] text-blue-200 uppercase tracking-widest font-semibold">Active Session</span>
                            <span className="text-xs font-bold text-white flex items-center justify-end gap-1.5 mt-0.5">
                                <span className="w-2 h-2 rounded-full bg-emerald-400 animate-ping" />
                                Live GPS Connected
                            </span>
                        </div>
                    </div>
                </div>
            </div>

            {/* Dashboard Heading & Date Selection Control */}
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-6">
                <div>
                    <h3 className="text-2xl sm:text-3xl font-extrabold text-slate-800 tracking-tight">Dashboard</h3>
                    <p className="text-xs sm:text-sm text-slate-500 mt-0.5">
                        {isSelectedDateToday
                            ? 'Overview of real-time attendance and administrative activity'
                            : `Viewing historical attendance ledger for ${selectedDate}`}
                    </p>
                </div>

                {/* Date-Wise Attendance Selector & Monthly Leave/OD Register Link */}
                {(isPrincipal || isAdmin) && (
                    <div className="flex items-center gap-2 self-start sm:self-auto flex-wrap">
                        <Link
                            to="/reports?tab=leave-od"
                            data-testid="dashboard-monthly-leave-od-link"
                            className="px-3.5 py-2 bg-white hover:bg-blue-50 text-blue-700 border border-slate-200/80 hover:border-blue-300 rounded-2xl shadow-sm text-xs font-bold flex items-center gap-2 transition"
                        >
                            <FileText className="w-4 h-4 text-blue-600" />
                            <span>Monthly Leave &amp; OD Report</span>
                        </Link>
                        {isPrincipal && (
                            <div className="flex items-center gap-2 bg-white p-2 rounded-2xl shadow-sm border border-slate-200/80 flex-wrap">
                                <div className="flex items-center gap-1.5 px-3 py-1.5 bg-blue-50 text-blue-700 rounded-xl text-xs font-bold">
                                    <Calendar className="w-4 h-4 text-blue-600" />
                                    <span className="hidden sm:inline">Attendance Date:</span>
                                </div>
                                <input
                                    type="date"
                                    data-testid="principal-attendance-date-picker"
                                    aria-label="Attendance Date"
                                    value={selectedDate}
                                    onChange={(e) => {
                                        if (e.target.value) {
                                            setSelectedDate(e.target.value);
                                        }
                                    }}
                                    max={todayDate}
                                    className="px-3 py-1.5 text-xs font-bold text-slate-800 bg-slate-50 hover:bg-slate-100 border border-slate-200 rounded-xl outline-none focus:border-blue-500 cursor-pointer transition"
                                />
                                {!isSelectedDateToday && (
                                    <button
                                        type="button"
                                        data-testid="principal-date-today-btn"
                                        onClick={() => setSelectedDate(todayDate)}
                                        className="px-3 py-1.5 text-xs font-bold text-blue-600 hover:text-blue-800 bg-blue-50 hover:bg-blue-100 rounded-xl transition cursor-pointer"
                                        title="Reset to today's date"
                                    >
                                        Today
                                    </button>
                                )}
                            </div>
                        )}
                    </div>
                )}
            </div>

            {isPrincipal ? (
                /* ----------------- PRINCIPAL DASHBOARD ----------------- */
                <div className="space-y-8">
                    {/* Summary Cards Grid */}
                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5 gap-3.5 sm:gap-4">
                        {/* Total Staff */}
                        <div
                            role="button"
                            tabIndex={0}
                            data-testid="card-total-staff"
                            onClick={() => handleCardClick('total_staff')}
                            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); handleCardClick('total_staff'); } }}
                            className="bg-white p-4 sm:p-5 rounded-2xl shadow-sm border border-slate-200/80 flex items-center gap-3.5 sm:gap-4 hover:shadow-md hover:border-blue-400 active:scale-[0.99] transition-all cursor-pointer h-full"
                        >
                            <div className="w-12 h-12 sm:w-14 sm:h-14 bg-blue-50 text-blue-700 rounded-2xl border border-blue-100 shrink-0 flex items-center justify-center">
                                <Users className="w-5 h-5 sm:w-6 sm:h-6" />
                            </div>
                            <div className="min-w-0 flex-1 flex flex-col justify-center">
                                <h4 className="text-2xl font-black text-slate-800 leading-none">{totalStaffPrincipal}</h4>
                                <div className="text-[11px] sm:text-xs text-slate-500 font-bold uppercase tracking-wider mt-1.5 whitespace-nowrap truncate" title="Total Staff">Total Staff</div>
                            </div>
                        </div>

                        {/* Today's Present Staff */}
                        <div
                            role="button"
                            tabIndex={0}
                            data-testid="card-present-today"
                            onClick={() => handleCardClick('present_today')}
                            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); handleCardClick('present_today'); } }}
                            className="bg-white p-4 sm:p-5 rounded-2xl shadow-sm border border-slate-200/80 flex items-center gap-3.5 sm:gap-4 hover:shadow-md hover:border-emerald-400 active:scale-[0.99] transition-all cursor-pointer h-full"
                        >
                            <div className="w-12 h-12 sm:w-14 sm:h-14 bg-emerald-50 text-emerald-600 rounded-2xl border border-emerald-100 shrink-0 flex items-center justify-center">
                                <ClipboardCheck className="w-5 h-5 sm:w-6 sm:h-6" />
                            </div>
                            <div className="min-w-0 flex-1 flex flex-col justify-center">
                                <h4 className="text-2xl font-black text-slate-800 leading-none">{presentStaffPrincipal}</h4>
                                <div className="text-[11px] sm:text-xs text-slate-500 font-bold uppercase tracking-wider mt-1.5 whitespace-nowrap truncate" title={isSelectedDateToday ? 'Present Today' : `Present (${selectedDate})`}>
                                    {isSelectedDateToday ? 'Present Today' : `Present (${selectedDate})`}
                                </div>
                            </div>
                        </div>

                        {/* Today's Absent Staff */}
                        <div
                            role="button"
                            tabIndex={0}
                            data-testid="card-absent-today"
                            onClick={() => handleCardClick('absent_today')}
                            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); handleCardClick('absent_today'); } }}
                            className="bg-white p-4 sm:p-5 rounded-2xl shadow-sm border border-slate-200/80 flex items-center gap-3.5 sm:gap-4 hover:shadow-md hover:border-rose-400 active:scale-[0.99] transition-all cursor-pointer h-full"
                        >
                            <div className="w-12 h-12 sm:w-14 sm:h-14 bg-rose-50 text-rose-600 rounded-2xl border border-rose-100 shrink-0 flex items-center justify-center">
                                <ClipboardX className="w-5 h-5 sm:w-6 sm:h-6" />
                            </div>
                            <div className="min-w-0 flex-1 flex flex-col justify-center">
                                <h4 className="text-2xl font-black text-slate-800 leading-none">{absentStaffPrincipal}</h4>
                                <div className="text-[11px] sm:text-xs text-slate-500 font-bold uppercase tracking-wider mt-1.5 whitespace-nowrap truncate" title={isSelectedDateToday ? 'Absent Today' : `Absent (${selectedDate})`}>
                                    {isSelectedDateToday ? 'Absent Today' : `Absent (${selectedDate})`}
                                </div>
                            </div>
                        </div>

                        {/* Pending Leave Requests */}
                        <div
                            role="button"
                            tabIndex={0}
                            data-testid="card-pending-leaves"
                            onClick={() => handleCardClick('pending_leaves')}
                            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); handleCardClick('pending_leaves'); } }}
                            className="bg-white p-4 sm:p-5 rounded-2xl shadow-sm border border-slate-200/80 flex items-center gap-3.5 sm:gap-4 hover:shadow-md hover:border-amber-400 active:scale-[0.99] transition-all cursor-pointer h-full"
                        >
                            <div className="w-12 h-12 sm:w-14 sm:h-14 bg-amber-50 text-amber-600 rounded-2xl border border-amber-100 shrink-0 flex items-center justify-center">
                                <FileClock className="w-5 h-5 sm:w-6 sm:h-6" />
                            </div>
                            <div className="min-w-0 flex-1 flex flex-col justify-center">
                                <h4 className="text-2xl font-black text-slate-800 leading-none">{pendingLeavesPrincipal}</h4>
                                <div className="text-[11px] sm:text-xs text-slate-500 font-bold uppercase tracking-wider mt-1.5 whitespace-nowrap truncate" title="Pending Leaves">Pending Leaves</div>
                            </div>
                        </div>

                        {/* Pending OD Requests */}
                        <div
                            role="button"
                            tabIndex={0}
                            data-testid="card-pending-ods"
                            onClick={() => handleCardClick('pending_ods')}
                            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); handleCardClick('pending_ods'); } }}
                            className="bg-white p-4 sm:p-5 rounded-2xl shadow-sm border border-slate-200/80 flex items-center gap-3.5 sm:gap-4 hover:shadow-md hover:border-indigo-400 active:scale-[0.99] transition-all cursor-pointer h-full"
                        >
                            <div className="w-12 h-12 sm:w-14 sm:h-14 bg-indigo-50 text-indigo-600 rounded-2xl border border-indigo-100 shrink-0 flex items-center justify-center">
                                <ShieldAlert className="w-5 h-5 sm:w-6 sm:h-6" />
                            </div>
                            <div className="min-w-0 flex-1 flex flex-col justify-center">
                                <h4 className="text-2xl font-black text-slate-800 leading-none">{pendingODsPrincipal}</h4>
                                <div className="text-[11px] sm:text-xs text-slate-500 font-bold uppercase tracking-wider mt-1.5 whitespace-nowrap truncate" title="Pending ODs">Pending ODs</div>
                            </div>
                        </div>
                    </div>

                    {/* Attendance Summary Breakdown & Today's Attendance Table */}
                    <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
                        {/* Attendance Summary Panel */}
                        <div className="bg-white p-6 rounded-3xl shadow-sm border border-slate-200/80 lg:col-span-1">
                            <h4 className="text-base font-bold text-slate-800 mb-5 flex items-center gap-2">
                                <Clock className="text-blue-600 w-5 h-5" />
                                Attendance Distribution
                            </h4>
                            <div className="space-y-4">
                                <div>
                                    <div className="flex justify-between text-xs font-bold mb-1.5">
                                        <span className="text-slate-600">Present (On Time / Late)</span>
                                        <span className="text-emerald-600">{presentStaffPrincipal} / {totalStaffPrincipal}</span>
                                    </div>
                                    <div className="w-full bg-slate-100 rounded-full h-2.5 overflow-hidden">
                                        <div
                                            className="bg-emerald-500 h-2.5 rounded-full transition-all duration-500"
                                            style={{ width: `${totalStaffPrincipal > 0 ? (presentStaffPrincipal / totalStaffPrincipal) * 100 : 0}%` }}
                                        />
                                    </div>
                                </div>

                                <div>
                                    <div className="flex justify-between text-xs font-bold mb-1.5">
                                        <span className="text-slate-600">Absent</span>
                                        <span className="text-rose-600">{absentStaffPrincipal} / {totalStaffPrincipal}</span>
                                    </div>
                                    <div className="w-full bg-slate-100 rounded-full h-2.5 overflow-hidden">
                                        <div
                                            className="bg-rose-500 h-2.5 rounded-full transition-all duration-500"
                                            style={{ width: `${totalStaffPrincipal > 0 ? (absentStaffPrincipal / totalStaffPrincipal) * 100 : 0}%` }}
                                        />
                                    </div>
                                </div>

                                <div>
                                    <div className="flex justify-between text-xs font-bold mb-1.5">
                                        <span className="text-slate-600">Approved Leave</span>
                                        <span className="text-amber-600">{leaveStaffPrincipal} / {totalStaffPrincipal}</span>
                                    </div>
                                    <div className="w-full bg-slate-100 rounded-full h-2.5 overflow-hidden">
                                        <div
                                            className="bg-amber-500 h-2.5 rounded-full transition-all duration-500"
                                            style={{ width: `${totalStaffPrincipal > 0 ? (leaveStaffPrincipal / totalStaffPrincipal) * 100 : 0}%` }}
                                        />
                                    </div>
                                </div>

                                <div>
                                    <div className="flex justify-between text-xs font-bold mb-1.5">
                                        <span className="text-slate-600">On Duty (OD)</span>
                                        <span className="text-blue-600">{odStaffPrincipal} / {totalStaffPrincipal}</span>
                                    </div>
                                    <div className="w-full bg-slate-100 rounded-full h-2.5 overflow-hidden">
                                        <div
                                            className="bg-blue-600 h-2.5 rounded-full transition-all duration-500"
                                            style={{ width: `${totalStaffPrincipal > 0 ? (odStaffPrincipal / totalStaffPrincipal) * 100 : 0}%` }}
                                        />
                                    </div>
                                </div>
                            </div>
                        </div>

                        {/* Today's Staff Status Table */}
                        <div className="bg-white p-6 rounded-3xl shadow-sm border border-slate-200/80 lg:col-span-2 flex flex-col justify-between">
                            <div>
                                <div className="flex items-center justify-between mb-4">
                                    <h4 className="text-base font-bold text-slate-800 flex items-center gap-2">
                                        <BookOpen className="text-blue-600 w-5 h-5" />
                                        {isSelectedDateToday ? "Today's Staff Status" : `Staff Attendance Status (${selectedDate})`}
                                        {activeStaffFilter !== 'all' && (
                                            <span className="text-xs font-semibold px-2 py-0.5 rounded-full bg-blue-50 text-blue-700 border border-blue-200">
                                                Filtered: {activeStaffFilter === 'present' ? 'Present Only' : 'Absent Only'}
                                            </span>
                                        )}
                                    </h4>
                                    {activeStaffFilter !== 'all' && (
                                        <button
                                            type="button"
                                            onClick={() => setActiveStaffFilter('all')}
                                            className="text-xs font-semibold text-blue-600 hover:text-blue-800 underline"
                                        >
                                            Show All ({totalStaffPrincipal})
                                        </button>
                                    )}
                                </div>
                                <div className="overflow-x-auto max-h-72 custom-scrollbar">
                                    <table className="min-w-full leading-normal border-collapse">
                                        <thead>
                                            <tr>
                                                <th className="px-4 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 rounded-l-xl whitespace-nowrap">Name</th>
                                                <th className="px-4 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 whitespace-nowrap">Department</th>
                                                <th className="px-4 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 whitespace-nowrap">Status</th>
                                                <th className="px-4 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 rounded-r-xl whitespace-nowrap">Punch In</th>
                                            </tr>
                                        </thead>
                                        <tbody className="divide-y divide-slate-100">
                                            {displayedStaffReport.map((staff, idx) => (
                                                <tr key={idx} className="hover:bg-slate-50/70 transition-colors">
                                                    <td className="px-4 py-3.5 text-sm font-semibold text-slate-800 whitespace-nowrap align-middle">{staff.name}</td>
                                                    <td className="px-4 py-3.5 text-sm text-slate-500 whitespace-nowrap align-middle">{staff.department}</td>
                                                    <td className="px-4 py-3.5 text-sm whitespace-nowrap align-middle">
                                                        <span className={`inline-flex items-center px-2.5 py-1 rounded-full text-[11px] font-extrabold uppercase whitespace-nowrap ${staff.status === 'present' ? 'bg-emerald-50 text-emerald-700 border border-emerald-200' :
                                                                staff.status === 'late' ? 'bg-amber-50 text-amber-700 border border-amber-200' :
                                                                    staff.status === 'leave' ? 'bg-rose-50 text-rose-700 border border-rose-200' :
                                                                        staff.status === 'od' ? 'bg-blue-50 text-blue-700 border border-blue-200' : 'bg-slate-100 text-slate-700'
                                                            }`}>
                                                            {staff.status}
                                                        </span>
                                                    </td>
                                                    <td className="px-4 py-3.5 text-sm text-slate-600 font-semibold whitespace-nowrap align-middle">{staff.punch_in || '—'}</td>
                                                </tr>
                                            ))}
                                            {displayedStaffReport.length === 0 && (
                                                <tr>
                                                    <td colSpan="4" className="px-4 py-10 text-center text-slate-400 italic">
                                                        {staffReport.length === 0 ? 'No staff users registered.' : 'No staff users matching filter.'}
                                                    </td>
                                                </tr>
                                            )}
                                        </tbody>
                                    </table>
                                </div>
                            </div>
                        </div>
                    </div>

                    {/* Staff Leave Applications Approval Desk */}
                    <div className="bg-white p-6 rounded-3xl shadow-sm border border-slate-200/80">
                        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-5 pb-4 border-b border-slate-100">
                            <div>
                                <h4 className="text-base font-bold text-slate-800 flex items-center gap-2">
                                    <Calendar className="text-blue-600 w-5 h-5" />
                                    Staff Leave Applications
                                </h4>
                                <p className="text-xs text-slate-500 mt-0.5">Review and authorize faculty & staff leave requests</p>
                            </div>
                            <span className="text-xs font-bold text-amber-700 bg-amber-50 border border-amber-200 px-3 py-1 rounded-full self-start sm:self-auto">
                                {pendingStaffLeaves.length} Pending Review
                            </span>
                        </div>

                        {pendingStaffLeaves.length === 0 ? (
                            <div className="text-center py-10 text-slate-400">
                                <Calendar className="w-10 h-10 mx-auto mb-2 opacity-30 text-slate-500" />
                                <p className="text-xs font-semibold text-slate-600">No pending staff leave applications awaiting review.</p>
                            </div>
                        ) : (
                            <div className="overflow-x-auto custom-scrollbar">
                                <table className="min-w-full leading-normal border-collapse">
                                    <thead>
                                        <tr>
                                            <th className="px-4 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 rounded-l-xl whitespace-nowrap">Staff Member</th>
                                            <th className="px-4 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 whitespace-nowrap">Leave Type</th>
                                            <th className="px-4 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 whitespace-nowrap">Dates</th>
                                            <th className="px-4 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50">Reason</th>
                                            <th className="px-4 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 whitespace-nowrap">Status</th>
                                            <th className="px-4 py-3.5 text-xs font-bold tracking-wider text-right text-slate-500 uppercase bg-slate-50 rounded-r-xl whitespace-nowrap">Decision</th>
                                        </tr>
                                    </thead>
                                    <tbody className="divide-y divide-slate-100">
                                        {pendingStaffLeaves.map((leave) => {
                                            const badge = getStatusBadge(leave.status);
                                            const isActing = actionLoading[`leave-${leave.id}`];
                                            return (
                                                <tr key={leave.id} data-testid={`staff-leave-row-${leave.id}`} className="hover:bg-slate-50/70 transition-colors">
                                                    <td className="px-4 py-3.5 text-sm font-semibold text-slate-800 whitespace-nowrap align-middle">
                                                        <div className="font-bold text-slate-900">{leave.name || 'Staff Member'}</div>
                                                        <div className="text-xs text-slate-400 font-normal">{leave.department || 'Academic'}</div>
                                                    </td>
                                                    <td className="px-4 py-3.5 text-sm font-medium text-slate-700 capitalize whitespace-nowrap align-middle">
                                                        {leave.type}
                                                    </td>
                                                    <td className="px-4 py-3.5 text-xs font-semibold text-slate-600 whitespace-nowrap align-middle">
                                                        <span>{leave.start_date}</span>
                                                        {leave.start_date !== leave.end_date && (
                                                            <span> → {leave.end_date}</span>
                                                        )}
                                                    </td>
                                                    <td className="px-4 py-3.5 text-xs text-slate-600 max-w-xs truncate align-middle" title={leave.reason}>
                                                        {leave.reason || '—'}
                                                    </td>
                                                    <td className="px-4 py-3.5 text-sm whitespace-nowrap align-middle">
                                                        <span className={`inline-flex items-center px-2.5 py-1 rounded-full text-[11px] font-extrabold uppercase border ${badge.className}`}>
                                                            {badge.label}
                                                        </span>
                                                    </td>
                                                    <td className="px-4 py-3.5 text-sm text-right whitespace-nowrap align-middle">
                                                        {(!leave.status || leave.status.toString().toLowerCase().trim() === 'pending') && (
                                                            <div className="flex items-center justify-end gap-2">
                                                                <button
                                                                    type="button"
                                                                    data-testid={`approve-leave-${leave.id}`}
                                                                    disabled={isActing}
                                                                    onClick={() => handleUpdateLeaveStatus(leave.id, 'approved')}
                                                                    className="px-3 py-1.5 text-xs font-bold text-white bg-emerald-600 hover:bg-emerald-700 active:scale-95 rounded-xl shadow-sm transition flex items-center gap-1.5 disabled:opacity-50"
                                                                    title="Approve Leave"
                                                                >
                                                                    <CheckCircle className="w-3.5 h-3.5" />
                                                                    Approve
                                                                </button>
                                                                <button
                                                                    type="button"
                                                                    data-testid={`reject-leave-${leave.id}`}
                                                                    disabled={isActing}
                                                                    onClick={() => handleUpdateLeaveStatus(leave.id, 'rejected')}
                                                                    className="px-3 py-1.5 text-xs font-bold text-white bg-rose-600 hover:bg-rose-700 active:scale-95 rounded-xl shadow-sm transition flex items-center gap-1.5 disabled:opacity-50"
                                                                    title="Reject Leave"
                                                                >
                                                                    <XCircle className="w-3.5 h-3.5" />
                                                                    Reject
                                                                </button>
                                                            </div>
                                                        )}
                                                    </td>
                                                </tr>
                                            );
                                        })}
                                    </tbody>
                                </table>
                            </div>
                        )}
                    </div>

                    {/* Staff OD Requests Approval Desk */}
                    <div className="bg-white p-6 rounded-3xl shadow-sm border border-slate-200/80">
                        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-5 pb-4 border-b border-slate-100">
                            <div>
                                <h4 className="text-base font-bold text-slate-800 flex items-center gap-2">
                                    <FileText className="text-blue-600 w-5 h-5" />
                                    Staff OD Requests
                                </h4>
                                <p className="text-xs text-slate-500 mt-0.5">Review and authorize official duty submissions</p>
                            </div>
                            <span className="text-xs font-bold text-indigo-700 bg-indigo-50 border border-indigo-200 px-3 py-1 rounded-full self-start sm:self-auto">
                                {pendingStaffODs.length} Pending Review
                            </span>
                        </div>

                        {pendingStaffODs.length === 0 ? (
                            <div className="text-center py-10 text-slate-400">
                                <FileText className="w-10 h-10 mx-auto mb-2 opacity-30 text-slate-500" />
                                <p className="text-xs font-semibold text-slate-600">No pending staff OD requests awaiting review.</p>
                            </div>
                        ) : (
                            <div className="overflow-x-auto custom-scrollbar">
                                <table className="min-w-full leading-normal border-collapse">
                                    <thead>
                                        <tr>
                                            <th className="px-4 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 rounded-l-xl whitespace-nowrap">Staff Member</th>
                                            <th className="px-4 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 whitespace-nowrap">Date</th>
                                            <th className="px-4 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 whitespace-nowrap">Place</th>
                                            <th className="px-4 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50">Purpose</th>
                                            <th className="px-4 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 whitespace-nowrap">Attachment</th>
                                            <th className="px-4 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 whitespace-nowrap">Status</th>
                                            <th className="px-4 py-3.5 text-xs font-bold tracking-wider text-right text-slate-500 uppercase bg-slate-50 rounded-r-xl whitespace-nowrap">Decision</th>
                                        </tr>
                                    </thead>
                                    <tbody className="divide-y divide-slate-100">
                                        {pendingStaffODs.map((od) => {
                                            const badge = getStatusBadge(od.status);
                                            const isActing = actionLoading[`od-${od.id}`];
                                            const hasAttachment = Boolean(od.has_attachment || od.document_path || od.document_name);
                                            const dateSummary = getODDateSummary(od);
                                            return (
                                                <tr key={od.id} data-testid={`staff-od-row-${od.id}`} className="hover:bg-slate-50/70 transition-colors">
                                                    <td className="px-4 py-3.5 text-sm font-semibold text-slate-800 whitespace-nowrap align-middle">
                                                        <div className="font-bold text-slate-900">{od.name || 'Staff Member'}</div>
                                                        <div className="text-xs text-slate-400 font-normal">{od.department || 'Academic'}</div>
                                                    </td>
                                                    <td className="px-4 py-3.5 text-xs font-semibold text-slate-600 whitespace-nowrap align-middle">
                                                        <div>{dateSummary.rangeText}</div>
                                                        <div className="text-[10px] font-bold text-indigo-700 mt-0.5">
                                                            {dateSummary.days} {dateSummary.days === 1 ? 'Day' : 'Days'}
                                                        </div>
                                                    </td>
                                                    <td className="px-4 py-3.5 text-sm font-medium text-slate-700 whitespace-nowrap align-middle">
                                                        {od.place}
                                                    </td>
                                                    <td className="px-4 py-3.5 text-xs text-slate-600 max-w-xs truncate align-middle" title={od.purpose}>
                                                        {od.purpose || '—'}
                                                    </td>
                                                    <td className="px-4 py-3.5 text-xs whitespace-nowrap align-middle">
                                                        <ODAttachmentActions
                                                            odId={od.id}
                                                            documentName={od.document_name}
                                                            hasAttachment={hasAttachment}
                                                            onView={openAttachment}
                                                            onDownload={downloadAttachment}
                                                            testIdPrefix="principal-od"
                                                        />
                                                    </td>
                                                    <td className="px-4 py-3.5 text-sm whitespace-nowrap align-middle">
                                                        <span className={`inline-flex items-center px-2.5 py-1 rounded-full text-[11px] font-extrabold uppercase border ${badge.className}`}>
                                                            {badge.label}
                                                        </span>
                                                    </td>
                                                    <td className="px-4 py-3.5 text-sm text-right whitespace-nowrap align-middle">
                                                        {(!od.status || od.status.toString().toLowerCase().trim() === 'pending') && (
                                                            <div className="flex items-center justify-end gap-2">
                                                                <button
                                                                    type="button"
                                                                    data-testid={`approve-od-${od.id}`}
                                                                    disabled={isActing}
                                                                    onClick={() => handleUpdateODStatus(od.id, 'approved')}
                                                                    className="px-3 py-1.5 text-xs font-bold text-white bg-emerald-600 hover:bg-emerald-700 active:scale-95 rounded-xl shadow-sm transition flex items-center gap-1.5 disabled:opacity-50"
                                                                    title="Approve OD"
                                                                >
                                                                    <CheckCircle className="w-3.5 h-3.5" />
                                                                    Approve
                                                                </button>
                                                                <button
                                                                    type="button"
                                                                    data-testid={`reject-od-${od.id}`}
                                                                    disabled={isActing}
                                                                    onClick={() => handleUpdateODStatus(od.id, 'rejected')}
                                                                    className="px-3 py-1.5 text-xs font-bold text-white bg-rose-600 hover:bg-rose-700 active:scale-95 rounded-xl shadow-sm transition flex items-center gap-1.5 disabled:opacity-50"
                                                                    title="Reject OD"
                                                                >
                                                                    <XCircle className="w-3.5 h-3.5" />
                                                                    Reject
                                                                </button>
                                                            </div>
                                                        )}
                                                    </td>
                                                </tr>
                                            );
                                        })}
                                    </tbody>
                                </table>
                            </div>
                        )}
                    </div>
                </div>
            ) : isAdmin ? (
                /* ----------------- ADMIN DASHBOARD ----------------- */
                <div className="space-y-8">
                    {/* Summary Cards Grid */}
                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5 gap-3.5 sm:gap-4">
                        {/* Total Staff */}
                        <div
                            role="button"
                            tabIndex={0}
                            data-testid="admin-card-total-staff"
                            onClick={() => handleCardClick('total_staff')}
                            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); handleCardClick('total_staff'); } }}
                            className="bg-white p-4 sm:p-5 rounded-2xl shadow-sm border border-slate-200/80 flex items-center gap-3.5 sm:gap-4 hover:shadow-md hover:border-blue-400 active:scale-[0.99] transition-all cursor-pointer h-full"
                        >
                            <div className="w-12 h-12 sm:w-14 sm:h-14 bg-blue-50 text-blue-700 rounded-2xl border border-blue-100 shrink-0 flex items-center justify-center">
                                <Users className="w-5 h-5 sm:w-6 sm:h-6" />
                            </div>
                            <div className="min-w-0 flex-1 flex flex-col justify-center">
                                <h4 className="text-2xl font-black text-slate-800 leading-none">{totalStaffAdmin}</h4>
                                <div className="text-[11px] sm:text-xs text-slate-500 font-bold uppercase tracking-wider mt-1.5 whitespace-nowrap truncate" title="Total Staff">Total Staff</div>
                            </div>
                        </div>

                        {/* Pending Leave Requests */}
                        <div
                            role="button"
                            tabIndex={0}
                            data-testid="admin-card-pending-leaves"
                            onClick={() => handleCardClick('pending_leaves')}
                            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); handleCardClick('pending_leaves'); } }}
                            className="bg-white p-4 sm:p-5 rounded-2xl shadow-sm border border-slate-200/80 flex items-center gap-3.5 sm:gap-4 hover:shadow-md hover:border-amber-400 active:scale-[0.99] transition-all cursor-pointer h-full"
                        >
                            <div className="w-12 h-12 sm:w-14 sm:h-14 bg-amber-50 text-amber-600 rounded-2xl border border-amber-100 shrink-0 flex items-center justify-center">
                                <FileClock className="w-5 h-5 sm:w-6 sm:h-6" />
                            </div>
                            <div className="min-w-0 flex-1 flex flex-col justify-center">
                                <h4 className="text-2xl font-black text-slate-800 leading-none">{pendingLeavesAdmin}</h4>
                                <div className="text-[11px] sm:text-xs text-slate-500 font-bold uppercase tracking-wider mt-1.5 whitespace-nowrap truncate" title="Pending Leaves">Pending Leaves</div>
                            </div>
                        </div>

                        {/* Pending OD Requests */}
                        <div
                            role="button"
                            tabIndex={0}
                            data-testid="admin-card-pending-ods"
                            onClick={() => handleCardClick('pending_ods')}
                            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); handleCardClick('pending_ods'); } }}
                            className="bg-white p-4 sm:p-5 rounded-2xl shadow-sm border border-slate-200/80 flex items-center gap-3.5 sm:gap-4 hover:shadow-md hover:border-indigo-400 active:scale-[0.99] transition-all cursor-pointer h-full"
                        >
                            <div className="w-12 h-12 sm:w-14 sm:h-14 bg-indigo-50 text-indigo-600 rounded-2xl border border-indigo-100 shrink-0 flex items-center justify-center">
                                <ShieldAlert className="w-5 h-5 sm:w-6 sm:h-6" />
                            </div>
                            <div className="min-w-0 flex-1 flex flex-col justify-center">
                                <h4 className="text-2xl font-black text-slate-800 leading-none">{pendingODsAdmin}</h4>
                                <div className="text-[11px] sm:text-xs text-slate-500 font-bold uppercase tracking-wider mt-1.5 whitespace-nowrap truncate" title="Pending ODs">Pending ODs</div>
                            </div>
                        </div>

                        {/* Approved Requests */}
                        <div
                            role="button"
                            tabIndex={0}
                            data-testid="admin-card-approved-requests"
                            onClick={() => handleCardClick('approved_requests')}
                            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); handleCardClick('approved_requests'); } }}
                            className="bg-white p-4 sm:p-5 rounded-2xl shadow-sm border border-slate-200/80 flex items-center gap-3.5 sm:gap-4 hover:shadow-md hover:border-emerald-400 active:scale-[0.99] transition-all cursor-pointer h-full"
                        >
                            <div className="w-12 h-12 sm:w-14 sm:h-14 bg-emerald-50 text-emerald-600 rounded-2xl border border-emerald-100 shrink-0 flex items-center justify-center">
                                <ClipboardCheck className="w-5 h-5 sm:w-6 sm:h-6" />
                            </div>
                            <div className="min-w-0 flex-1 flex flex-col justify-center">
                                <h4 className="text-2xl font-black text-slate-800 leading-none">{approvedRequestsAdmin}</h4>
                                <div className="text-[11px] sm:text-xs text-slate-500 font-bold uppercase tracking-wider mt-1.5 whitespace-nowrap truncate" title="Approved">Approved</div>
                            </div>
                        </div>

                        {/* Rejected Requests */}
                        <div
                            role="button"
                            tabIndex={0}
                            data-testid="admin-card-rejected-requests"
                            onClick={() => handleCardClick('rejected_requests')}
                            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); handleCardClick('rejected_requests'); } }}
                            className="bg-white p-4 sm:p-5 rounded-2xl shadow-sm border border-slate-200/80 flex items-center gap-3.5 sm:gap-4 hover:shadow-md hover:border-rose-400 active:scale-[0.99] transition-all cursor-pointer h-full"
                        >
                            <div className="w-12 h-12 sm:w-14 sm:h-14 bg-rose-50 text-rose-600 rounded-2xl border border-rose-100 shrink-0 flex items-center justify-center">
                                <ClipboardX className="w-5 h-5 sm:w-6 sm:h-6" />
                            </div>
                            <div className="min-w-0 flex-1 flex flex-col justify-center">
                                <h4 className="text-2xl font-black text-slate-800 leading-none">{rejectedRequestsAdmin}</h4>
                                <div className="text-[11px] sm:text-xs text-slate-500 font-bold uppercase tracking-wider mt-1.5 whitespace-nowrap truncate" title="Rejected">Rejected</div>
                            </div>
                        </div>
                    </div>

                    {/* Quick Navigation Section */}
                    <div>
                        <h4 className="text-lg font-bold text-slate-800 mb-4 flex items-center gap-2">
                            <CheckCircle2 className="w-5 h-5 text-blue-600" />
                            Quick Management Modules
                        </h4>
                        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 sm:gap-6 items-stretch">
                            {/* Leave Requests Quick Nav */}
                            <Link to="/leave-requests" className="group bg-white p-6 rounded-3xl shadow-sm border border-slate-200/80 hover:shadow-lg hover:border-blue-300 transition-all duration-200 flex flex-col h-full min-h-[175px]">
                                <div className="flex-1">
                                    <div className="w-10 h-10 rounded-xl bg-amber-50 text-amber-600 flex items-center justify-center mb-3">
                                        <Calendar className="w-5 h-5" />
                                    </div>
                                    <h5 className="font-bold text-base text-slate-800 group-hover:text-blue-600 transition-colors">Staff Leave Approvals</h5>
                                    <p className="text-xs text-slate-500 mt-1 leading-relaxed">Review and manage staff leave applications.</p>
                                </div>
                                <div className="mt-auto pt-3 flex items-center text-xs font-bold text-blue-600 gap-1 self-end group-hover:gap-2 transition-all">
                                    Manage <ArrowRight className="w-4 h-4" />
                                </div>
                            </Link>

                            {/* OD Requests Quick Nav */}
                            <Link to="/od-requests" className="group bg-white p-6 rounded-3xl shadow-sm border border-slate-200/80 hover:shadow-lg hover:border-blue-300 transition-all duration-200 flex flex-col h-full min-h-[175px]">
                                <div className="flex-1">
                                    <div className="w-10 h-10 rounded-xl bg-blue-50 text-blue-600 flex items-center justify-center mb-3">
                                        <BookOpen className="w-5 h-5" />
                                    </div>
                                    <h5 className="font-bold text-base text-slate-800 group-hover:text-blue-600 transition-colors">Staff OD Approvals</h5>
                                    <p className="text-xs text-slate-500 mt-1 leading-relaxed">Review and authorize on-duty request submissions.</p>
                                </div>
                                <div className="mt-auto pt-3 flex items-center text-xs font-bold text-blue-600 gap-1 self-end group-hover:gap-2 transition-all">
                                    Manage <ArrowRight className="w-4 h-4" />
                                </div>
                            </Link>

                            {/* Location Tracking Quick Nav */}
                            <Link to="/admin/tracking" className="group bg-white p-6 rounded-3xl shadow-sm border border-slate-200/80 hover:shadow-lg hover:border-blue-300 transition-all duration-200 flex flex-col h-full min-h-[175px]">
                                <div className="flex-1">
                                    <div className="w-10 h-10 rounded-xl bg-emerald-50 text-emerald-600 flex items-center justify-center mb-3">
                                        <Clock className="w-5 h-5" />
                                    </div>
                                    <h5 className="font-bold text-base text-slate-800 group-hover:text-blue-600 transition-colors">Location Tracking</h5>
                                    <p className="text-xs text-slate-500 mt-1 leading-relaxed">Track punched-in staff live positions in real time.</p>
                                </div>
                                <div className="mt-auto pt-3 flex items-center text-xs font-bold text-blue-600 gap-1 self-end group-hover:gap-2 transition-all">
                                    Track Live <ArrowRight className="w-4 h-4" />
                                </div>
                            </Link>

                            {/* Reports Quick Nav */}
                            <Link to="/reports" className="group bg-white p-6 rounded-3xl shadow-sm border border-slate-200/80 hover:shadow-lg hover:border-blue-300 transition-all duration-200 flex flex-col h-full min-h-[175px]">
                                <div className="flex-1">
                                    <div className="w-10 h-10 rounded-xl bg-indigo-50 text-indigo-600 flex items-center justify-center mb-3">
                                        <Users className="w-5 h-5" />
                                    </div>
                                    <h5 className="font-bold text-base text-slate-800 group-hover:text-blue-600 transition-colors">Reports & Logs</h5>
                                    <p className="text-xs text-slate-500 mt-1 leading-relaxed">Access daily/monthly analytics and export Excel sheets.</p>
                                </div>
                                <div className="mt-auto pt-3 flex items-center text-xs font-bold text-blue-600 gap-1 self-end group-hover:gap-2 transition-all">
                                    View Reports <ArrowRight className="w-4 h-4" />
                                </div>
                            </Link>
                        </div>
                    </div>

                    {/* Staff Registration Roster & History */}
                    <div className="bg-white p-6 rounded-3xl shadow-sm border border-slate-200/80">
                        <div className="flex items-center justify-between mb-4">
                            <div>
                                <h4 className="text-base font-bold text-slate-800 flex items-center gap-2">
                                    <Users className="text-blue-600 w-5 h-5" />
                                    Staff Registration Roster & History
                                    <span className="text-xs font-semibold px-2 py-0.5 rounded-full bg-blue-50 text-blue-700 border border-blue-200">
                                        {totalStaffAdmin} Registered
                                    </span>
                                </h4>
                            </div>
                            <button
                                type="button"
                                onClick={() => handleCardClick('total_staff')}
                                className="text-xs font-bold text-blue-600 hover:text-blue-800 flex items-center gap-1 transition-colors"
                            >
                                View Full Roster <ArrowRight className="w-3.5 h-3.5" />
                            </button>
                        </div>
                        <div className="overflow-x-auto">
                            <table className="min-w-full leading-normal border-collapse">
                                <thead>
                                    <tr>
                                        <th className="px-4 py-3 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 rounded-l-xl">Staff Member</th>
                                        <th className="px-4 py-3 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50">Contact</th>
                                        <th className="px-4 py-3 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50">Department / Role</th>
                                        <th className="px-4 py-3 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 whitespace-nowrap">Employment Type</th>
                                        <th className="px-4 py-3 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50">Registration Date</th>
                                        <th className="px-4 py-3 text-xs font-bold tracking-wider text-right text-slate-500 uppercase bg-slate-50 rounded-r-xl">Status</th>
                                    </tr>
                                </thead>
                                <tbody className="divide-y divide-slate-100">
                                    {staffReport.map((staff, idx) => (
                                        <tr key={idx} className="hover:bg-slate-50/70 transition-colors">
                                            <td className="px-4 py-3 text-sm font-semibold text-slate-800">
                                                <div>{staff.name}</div>
                                                <div className="text-xs text-slate-400 font-normal">{staff.employee_id || '—'}</div>
                                            </td>
                                            <td className="px-4 py-3 text-xs font-medium text-slate-600">
                                                <div className="flex items-center gap-1.5">
                                                    <Phone className="w-3.5 h-3.5 text-slate-400" />
                                                    {staff.phone || '—'}
                                                </div>
                                            </td>
                                            <td className="px-4 py-3 text-xs font-medium text-slate-600">
                                                <div>{staff.designation || 'Faculty Member'}</div>
                                                <div className="text-slate-400">{staff.department || 'Academic'}</div>
                                            </td>
                                            <td className="px-4 py-3 text-xs font-medium whitespace-nowrap">
                                                {renderEmploymentTypeControl(staff, 'admin-staff-employment-type')}
                                            </td>
                                            <td className="px-4 py-3 text-xs font-medium text-slate-600">
                                                {staff.created_at ? new Date(staff.created_at).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '16 Nov 2026'}
                                            </td>
                                            <td className="px-4 py-3 text-xs font-bold text-right">
                                                <span className="px-2.5 py-1 rounded-full text-[11px] font-extrabold uppercase bg-emerald-50 text-emerald-700 border border-emerald-200">
                                                    {staff.status || 'Active'}
                                                </span>
                                            </td>
                                        </tr>
                                    ))}
                                    {staffReport.length === 0 && (
                                        <tr>
                                            <td colSpan="6" className="px-4 py-8 text-center text-slate-400 italic">
                                                No staff registered yet. New staff registrations will appear here permanently.
                                            </td>
                                        </tr>
                                    )}
                                </tbody>
                            </table>
                        </div>
                    </div>
                </div>
            ) : isStaff ? (
                /* ----------------- STAFF DASHBOARD ----------------- */
                <div className="mt-2">
                    <AttendancePanel />
                </div>
            ) : null}

            {/* Shared Dashboard Card Details Modal (Admin & Principal) */}
            {activeCardModal && (
                <div
                    className="fixed inset-0 bg-slate-900/60 backdrop-blur-sm z-50 flex items-center justify-center p-3 sm:p-6"
                    onClick={() => setActiveCardModal(null)}
                    data-testid="principal-details-modal"
                >
                    <div
                        className="bg-white rounded-3xl shadow-2xl border border-slate-100 w-full max-w-5xl max-h-[90vh] flex flex-col overflow-hidden animate-in fade-in zoom-in-95 duration-150"
                        onClick={(e) => e.stopPropagation()}
                    >
                        {/* Modal Header */}
                        <div className="p-5 sm:p-6 border-b border-slate-100 flex items-center justify-between bg-slate-50/50">
                            <div className="flex items-center gap-3">
                                <div className="p-2.5 rounded-2xl bg-blue-50 text-blue-600 border border-blue-100">
                                    {activeCardModal === 'total_staff' && <Users className="w-6 h-6" />}
                                    {activeCardModal === 'present_today' && <ClipboardCheck className="w-6 h-6 text-emerald-600" />}
                                    {activeCardModal === 'absent_today' && <ClipboardX className="w-6 h-6 text-rose-600" />}
                                    {activeCardModal === 'pending_leaves' && <FileClock className="w-6 h-6 text-amber-600" />}
                                    {activeCardModal === 'pending_ods' && <ShieldAlert className="w-6 h-6 text-indigo-600" />}
                                    {activeCardModal === 'approved_requests' && <ClipboardCheck className="w-6 h-6 text-emerald-600" />}
                                    {activeCardModal === 'rejected_requests' && <ClipboardX className="w-6 h-6 text-rose-600" />}
                                    {activeCardModal === 'leave_od_report' && <FileText className="w-6 h-6 text-indigo-600" />}
                                </div>
                                <div>
                                    <h3 className="text-lg sm:text-xl font-black text-slate-800" data-testid="modal-title">
                                        {activeCardModal === 'total_staff' && 'Total Staff Members'}
                                        {activeCardModal === 'present_today' && "Today's Present Staff"}
                                        {activeCardModal === 'absent_today' && "Today's Absent Staff"}
                                        {activeCardModal === 'pending_leaves' && 'Pending Staff Leave Applications'}
                                        {activeCardModal === 'pending_ods' && 'Pending Staff OD Requests'}
                                        {activeCardModal === 'approved_requests' && 'Approved Staff Requests Report'}
                                        {activeCardModal === 'rejected_requests' && 'Rejected Staff Requests Report'}
                                        {activeCardModal === 'leave_od_report' && 'Staff Applications & Requests Report'}
                                    </h3>
                                    <p className="text-xs text-slate-500 mt-0.5">
                                        {activeCardModal === 'total_staff' && `Full roster of ${dbStaffCount} registered staff members`}
                                        {activeCardModal === 'present_today' && `${presentStaffPrincipal} staff members reported present for ${selectedDate}`}
                                        {activeCardModal === 'absent_today' && `${absentStaffPrincipal} staff members marked absent for ${selectedDate}`}
                                        {activeCardModal === 'pending_leaves' && `${pendingStaffLeaves.length} staff leave submissions awaiting review`}
                                        {activeCardModal === 'pending_ods' && `${pendingStaffODs.length} staff official duty submissions awaiting authorization`}
                                        {activeCardModal === 'approved_requests' && `${approvedRequestsAdmin} staff leave and official duty requests authorized`}
                                        {activeCardModal === 'rejected_requests' && `${rejectedRequestsAdmin} staff leave and official duty requests rejected`}
                                        {activeCardModal === 'leave_od_report' && `Consolidated ledger of ${consolidatedApplications.length} staff application records`}
                                    </p>
                                </div>
                            </div>
                            <div className="flex items-center gap-2">
                                <button
                                    type="button"
                                    data-testid="modal-header-back-btn"
                                    onClick={() => setActiveCardModal(null)}
                                    className="hidden sm:flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold text-slate-600 hover:text-slate-900 bg-white hover:bg-slate-100 border border-slate-200 rounded-xl transition shadow-sm cursor-pointer"
                                    title="Return to Dashboard"
                                >
                                    <ArrowLeft className="w-3.5 h-3.5" />
                                    Dashboard
                                </button>
                                <button
                                    type="button"
                                    data-testid="modal-close-btn"
                                    aria-label="Close"
                                    onClick={() => setActiveCardModal(null)}
                                    className="p-2 rounded-xl text-slate-400 hover:text-slate-700 hover:bg-slate-100 transition-colors cursor-pointer"
                                    title="Close modal"
                                >
                                    <X className="w-5 h-5" />
                                </button>
                            </div>
                        </div>

                        {/* Modal Body */}
                        <div className="p-5 sm:p-6 overflow-y-auto custom-scrollbar flex-1">
                            {/* 1. TOTAL STAFF TABLE */}
                            {activeCardModal === 'total_staff' && (
                                <div className="overflow-x-auto custom-scrollbar">
                                    <table className="min-w-full leading-normal border-collapse" data-testid="modal-total-staff-table">
                                        <thead>
                                            <tr>
                                                <th className="px-4 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 rounded-l-xl whitespace-nowrap">Staff Member</th>
                                                <th className="px-4 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 whitespace-nowrap">Contact</th>
                                                <th className="px-4 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 whitespace-nowrap">Department / Role</th>
                                                <th className="px-4 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 whitespace-nowrap">Employment Type</th>
                                                <th className="px-4 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 whitespace-nowrap">Registration Date</th>
                                                <th className="px-4 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 whitespace-nowrap">Today's Status</th>
                                                <th className="px-4 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 whitespace-nowrap">Punch In</th>
                                                <th className="px-4 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 rounded-r-xl whitespace-nowrap">Punch Out</th>
                                            </tr>
                                        </thead>
                                        <tbody className="divide-y divide-slate-100">
                                            {staffReport.map((staff, idx) => (
                                                <tr key={idx} className="hover:bg-slate-50/70 transition-colors">
                                                    <td className="px-4 py-3.5 text-sm font-semibold text-slate-800 whitespace-nowrap align-middle">
                                                        <div className="font-bold text-slate-900">{staff.name}</div>
                                                        <div className="text-xs text-slate-400 font-normal">{staff.employee_id || '—'}</div>
                                                    </td>
                                                    <td className="px-4 py-3.5 text-xs font-medium text-slate-600 whitespace-nowrap align-middle">
                                                        <div className="flex items-center gap-1.5">
                                                            <Phone className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                                                            <span>{staff.phone || '—'}</span>
                                                        </div>
                                                    </td>
                                                    <td className="px-4 py-3.5 text-xs font-medium text-slate-600 whitespace-nowrap align-middle">
                                                        <div className="font-semibold text-slate-700">{staff.designation || 'Faculty Member'}</div>
                                                        <div className="text-slate-400">{staff.department || 'Academic'}</div>
                                                    </td>
                                                    <td className="px-4 py-3.5 text-xs font-medium whitespace-nowrap align-middle">
                                                        {renderEmploymentTypeControl(staff, 'modal-staff-employment-type')}
                                                    </td>
                                                    <td className="px-4 py-3.5 text-xs font-medium text-slate-600 whitespace-nowrap align-middle">
                                                        <div className="font-semibold text-slate-700">
                                                            {staff.created_at ? new Date(staff.created_at).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : '16 Nov 2026'}
                                                        </div>
                                                        <div className="text-slate-400 text-[11px]">
                                                            {staff.created_at ? new Date(staff.created_at).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true }) : '—'}
                                                        </div>
                                                    </td>
                                                    <td className="px-4 py-3.5 text-sm whitespace-nowrap align-middle">
                                                        <span className={`inline-flex items-center px-2.5 py-1 rounded-full text-[11px] font-extrabold uppercase whitespace-nowrap ${staff.status === 'present' ? 'bg-emerald-50 text-emerald-700 border border-emerald-200' :
                                                                staff.status === 'late' ? 'bg-amber-50 text-amber-700 border border-amber-200' :
                                                                    staff.status === 'leave' ? 'bg-rose-50 text-rose-700 border border-rose-200' :
                                                                        staff.status === 'od' ? 'bg-blue-50 text-blue-700 border border-blue-200' : 'bg-slate-100 text-slate-700 border border-slate-200'
                                                            }`}>
                                                            {staff.status}
                                                        </span>
                                                    </td>
                                                    <td className="px-4 py-3.5 text-xs font-semibold text-slate-700 whitespace-nowrap align-middle">{staff.punch_in || '—'}</td>
                                                    <td className="px-4 py-3.5 text-xs font-semibold text-slate-700 whitespace-nowrap align-middle">{staff.punch_out || '—'}</td>
                                                </tr>
                                            ))}
                                            {staffReport.length === 0 && (
                                                <tr>
                                                    <td colSpan="8" className="px-4 py-10 text-center text-slate-400 italic">No staff records found.</td>
                                                </tr>
                                            )}
                                        </tbody>
                                    </table>
                                </div>
                            )}

                            {/* 2. PRESENT TODAY TABLE */}
                            {activeCardModal === 'present_today' && (
                                <div className="overflow-x-auto custom-scrollbar">
                                    <table className="min-w-full leading-normal border-collapse" data-testid="modal-present-staff-table">
                                        <thead>
                                            <tr>
                                                <th className="px-4 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 rounded-l-xl whitespace-nowrap">Staff Member</th>
                                                <th className="px-4 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 whitespace-nowrap">Contact</th>
                                                <th className="px-4 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 whitespace-nowrap">Status</th>
                                                <th className="px-4 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 whitespace-nowrap">Punch In</th>
                                                <th className="px-4 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 rounded-r-xl whitespace-nowrap">Punch Out</th>
                                            </tr>
                                        </thead>
                                        <tbody className="divide-y divide-slate-100">
                                            {presentStaffList.map((staff, idx) => {
                                                const normalizedStatus = (staff.status || 'present').toLowerCase().trim();
                                                const isLate = normalizedStatus === 'late';
                                                const punchInDisplay = staff.punch_in && staff.punch_in !== '-' ? staff.punch_in : '—';
                                                const punchOutDisplay = staff.punch_out && staff.punch_out !== '-' ? staff.punch_out : '—';
                                                return (
                                                    <tr key={staff.id || idx} className="hover:bg-slate-50/70 transition-colors">
                                                        <td className="px-4 py-3.5 text-sm font-semibold text-slate-800 whitespace-nowrap align-middle">
                                                            <div className="font-bold text-slate-900">{staff.name}</div>
                                                            <div className="text-xs text-slate-400 font-normal">{staff.department || 'Academic'}</div>
                                                        </td>
                                                        <td className="px-4 py-3.5 text-xs font-medium text-slate-600 whitespace-nowrap align-middle">
                                                            <div className="flex items-center gap-1.5">
                                                                <Phone className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                                                                <span>{staff.phone || '—'}</span>
                                                            </div>
                                                        </td>
                                                        <td className="px-4 py-3.5 text-sm whitespace-nowrap align-middle">
                                                            <span className={`inline-flex items-center px-2.5 py-1 rounded-full text-[11px] font-extrabold uppercase whitespace-nowrap ${
                                                                isLate
                                                                    ? 'bg-amber-50 text-amber-700 border border-amber-200'
                                                                    : 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                                                            }`}>
                                                                {normalizedStatus}
                                                            </span>
                                                        </td>
                                                        <td className="px-4 py-3.5 text-xs font-bold text-emerald-700 whitespace-nowrap align-middle">{punchInDisplay}</td>
                                                        <td className="px-4 py-3.5 text-xs font-semibold text-slate-700 whitespace-nowrap align-middle">{punchOutDisplay}</td>
                                                    </tr>
                                                );
                                            })}
                                            {presentStaffList.length === 0 && (
                                                <tr>
                                                    <td colSpan="5" className="px-4 py-10 text-center text-slate-400 italic">No staff members marked present today.</td>
                                                </tr>
                                            )}
                                        </tbody>
                                    </table>
                                </div>
                            )}

                            {/* 3. ABSENT TODAY TABLE */}
                            {activeCardModal === 'absent_today' && (
                                <div className="overflow-x-auto custom-scrollbar">
                                    <table className="min-w-full leading-normal border-collapse" data-testid="modal-absent-staff-table">
                                        <thead>
                                            <tr>
                                                <th className="px-4 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 rounded-l-xl whitespace-nowrap">Staff Member</th>
                                                <th className="px-4 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 whitespace-nowrap">Department</th>
                                                <th className="px-4 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 whitespace-nowrap">Contact</th>
                                                <th className="px-4 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 rounded-r-xl whitespace-nowrap">Status</th>
                                            </tr>
                                        </thead>
                                        <tbody className="divide-y divide-slate-100">
                                            {staffReport.filter(u => u.status === 'absent').map((staff, idx) => (
                                                <tr key={idx} className="hover:bg-slate-50/70 transition-colors">
                                                    <td className="px-4 py-3.5 text-sm font-semibold text-slate-800 whitespace-nowrap align-middle">
                                                        <div className="font-bold text-slate-900">{staff.name}</div>
                                                    </td>
                                                    <td className="px-4 py-3.5 text-xs text-slate-500 whitespace-nowrap align-middle">{staff.department || 'Academic'}</td>
                                                    <td className="px-4 py-3.5 text-xs font-medium text-slate-600 whitespace-nowrap align-middle">
                                                        <div className="flex items-center gap-1.5">
                                                            <Phone className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                                                            <span>{staff.phone || '—'}</span>
                                                        </div>
                                                    </td>
                                                    <td className="px-4 py-3.5 text-sm whitespace-nowrap align-middle">
                                                        <span className="inline-flex items-center px-2.5 py-1 rounded-full text-[11px] font-extrabold uppercase whitespace-nowrap bg-rose-50 text-rose-700 border border-rose-200">
                                                            Absent
                                                        </span>
                                                    </td>
                                                </tr>
                                            ))}
                                            {staffReport.filter(u => u.status === 'absent').length === 0 && (
                                                <tr>
                                                    <td colSpan="4" className="px-4 py-10 text-center text-slate-400 italic">No staff members absent today.</td>
                                                </tr>
                                            )}
                                        </tbody>
                                    </table>
                                </div>
                            )}

                            {/* 4. PENDING LEAVES TABLE WITH APPROVE / REJECT */}
                            {activeCardModal === 'pending_leaves' && (
                                <div className="overflow-x-auto custom-scrollbar">
                                    <table className="min-w-full leading-normal border-collapse" data-testid="modal-pending-leaves-table">
                                        <thead>
                                            <tr>
                                                <th className="px-4 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 rounded-l-xl whitespace-nowrap">Staff Member</th>
                                                <th className="px-4 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 whitespace-nowrap">Leave Type</th>
                                                <th className="px-4 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50">Reason</th>
                                                <th className="px-4 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 whitespace-nowrap">Start Date</th>
                                                <th className="px-4 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 whitespace-nowrap">End Date</th>
                                                <th className="px-4 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 whitespace-nowrap">Application Date</th>
                                                <th className="px-4 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 whitespace-nowrap">Status</th>
                                                <th className="px-4 py-3.5 text-xs font-bold tracking-wider text-right text-slate-500 uppercase bg-slate-50 rounded-r-xl whitespace-nowrap">Decision</th>
                                            </tr>
                                        </thead>
                                        <tbody className="divide-y divide-slate-100">
                                            {pendingStaffLeaves.map((leave) => {
                                                const isActing = actionLoading[`leave-${leave.id}`];
                                                const appliedDate = leave.created_at
                                                    ? new Date(leave.created_at).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })
                                                    : (leave.start_date || '—');
                                                return (
                                                    <tr key={leave.id} data-testid={`modal-staff-leave-row-${leave.id}`} className="hover:bg-slate-50/70 transition-colors">
                                                        <td className="px-4 py-3.5 text-sm font-semibold text-slate-800 whitespace-nowrap align-middle">
                                                            <div className="font-bold text-slate-900">{leave.name || 'Staff Member'}</div>
                                                            <div className="text-xs text-slate-400 font-normal">
                                                                {leave.employee_id ? leave.employee_id + ' • ' : ''}{leave.department || 'Academic'}
                                                            </div>
                                                        </td>
                                                        <td className="px-4 py-3.5 text-sm font-medium text-slate-700 capitalize whitespace-nowrap align-middle">
                                                            <span className="px-2.5 py-1 rounded-full text-xs font-bold bg-amber-50 text-amber-800 border border-amber-200">
                                                                {leave.type}
                                                            </span>
                                                        </td>
                                                        <td className="px-4 py-3.5 text-xs text-slate-600 max-w-xs truncate align-middle" title={leave.reason}>
                                                            {leave.reason || '—'}
                                                        </td>
                                                        <td className="px-4 py-3.5 text-xs font-semibold text-slate-700 whitespace-nowrap align-middle">
                                                            {leave.start_date}
                                                        </td>
                                                        <td className="px-4 py-3.5 text-xs font-semibold text-slate-700 whitespace-nowrap align-middle">
                                                            {leave.end_date}
                                                        </td>
                                                        <td className="px-4 py-3.5 text-xs font-medium text-slate-500 whitespace-nowrap align-middle">
                                                            {appliedDate}
                                                        </td>
                                                        <td className="px-4 py-3.5 text-sm whitespace-nowrap align-middle">
                                                            <span className="inline-flex items-center px-2.5 py-1 rounded-full text-[11px] font-extrabold uppercase border bg-amber-50 text-amber-700 border-amber-200">
                                                                Pending
                                                            </span>
                                                        </td>
                                                        <td className="px-4 py-3.5 text-sm text-right whitespace-nowrap align-middle">
                                                            {(!leave.status || leave.status.toString().toLowerCase().trim() === 'pending') && (
                                                                <div className="flex items-center justify-end gap-2">
                                                                    <button
                                                                        type="button"
                                                                        data-testid={`modal-approve-leave-${leave.id}`}
                                                                        disabled={isActing}
                                                                        onClick={() => handleUpdateLeaveStatus(leave.id, 'approved')}
                                                                        className="px-3 py-1.5 text-xs font-bold text-white bg-emerald-600 hover:bg-emerald-700 active:scale-95 rounded-xl shadow-sm transition flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
                                                                        title="Approve Leave"
                                                                    >
                                                                        <CheckCircle className="w-3.5 h-3.5" />
                                                                        Approve
                                                                    </button>
                                                                    <button
                                                                        type="button"
                                                                        data-testid={`modal-reject-leave-${leave.id}`}
                                                                        disabled={isActing}
                                                                        onClick={() => handleUpdateLeaveStatus(leave.id, 'rejected')}
                                                                        className="px-3 py-1.5 text-xs font-bold text-white bg-rose-600 hover:bg-rose-700 active:scale-95 rounded-xl shadow-sm transition flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
                                                                        title="Reject Leave"
                                                                    >
                                                                        <XCircle className="w-3.5 h-3.5" />
                                                                        Reject
                                                                    </button>
                                                                </div>
                                                            )}
                                                        </td>
                                                    </tr>
                                                );
                                            })}
                                            {pendingStaffLeaves.length === 0 && (
                                                <tr>
                                                    <td colSpan="8" className="px-4 py-10 text-center text-slate-400 italic">No pending staff leave applications.</td>
                                                </tr>
                                            )}
                                        </tbody>
                                    </table>
                                </div>
                            )}

                            {/* 5. PENDING ODS TABLE WITH APPROVE / REJECT */}
                            {activeCardModal === 'pending_ods' && (
                                <div className="overflow-x-auto custom-scrollbar">
                                    <table className="min-w-full leading-normal border-collapse" data-testid="modal-pending-ods-table">
                                        <thead>
                                            <tr>
                                                <th className="px-4 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 rounded-l-xl whitespace-nowrap">Staff Member</th>
                                                <th className="px-4 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50">OD Reason / Place</th>
                                                <th className="px-4 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50">Purpose</th>
                                                <th className="px-4 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 whitespace-nowrap">Event Date</th>
                                                <th className="px-4 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 whitespace-nowrap">Application Details</th>
                                                <th className="px-4 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 whitespace-nowrap">Status</th>
                                                <th className="px-4 py-3.5 text-xs font-bold tracking-wider text-right text-slate-500 uppercase bg-slate-50 rounded-r-xl whitespace-nowrap">Decision</th>
                                            </tr>
                                        </thead>
                                        <tbody className="divide-y divide-slate-100">
                                            {pendingStaffODs.map((od) => {
                                                const isActing = actionLoading[`od-${od.id}`];
                                                const dateSummary = getODDateSummary(od);
                                                const appliedDetails = od.uploaded_at
                                                    ? formatToISTYMD(od.uploaded_at, dateSummary.startDate)
                                                    : (dateSummary.startDate || '—');
                                                return (
                                                    <tr key={od.id} data-testid={`modal-staff-od-row-${od.id}`} className="hover:bg-slate-50/70 transition-colors">
                                                        <td className="px-4 py-3.5 text-sm font-semibold text-slate-800 whitespace-nowrap align-middle">
                                                            <div className="font-bold text-slate-900">{od.name || 'Staff Member'}</div>
                                                            <div className="text-xs text-slate-400 font-normal">
                                                                {od.employee_id ? od.employee_id + ' • ' : ''}{od.department || 'Academic'}
                                                            </div>
                                                        </td>
                                                        <td className="px-4 py-3.5 text-sm font-medium text-slate-700 whitespace-nowrap align-middle">
                                                            <span className="font-semibold text-slate-800">{od.place || '—'}</span>
                                                        </td>
                                                        <td className="px-4 py-3.5 text-xs text-slate-600 max-w-xs truncate align-middle" title={od.purpose}>
                                                            {od.purpose || '—'}
                                                        </td>
                                                        <td className="px-4 py-3.5 text-xs font-semibold text-slate-700 whitespace-nowrap align-middle">
                                                            <div>{dateSummary.rangeText}</div>
                                                            <div className="text-[10px] font-bold text-indigo-700 mt-0.5">
                                                                {dateSummary.days} {dateSummary.days === 1 ? 'Day' : 'Days'}
                                                            </div>
                                                        </td>
                                                        <td className="px-4 py-3.5 text-xs text-slate-500 whitespace-nowrap align-middle">
                                                            <div>Applied: {appliedDetails}</div>
                                                            {(od.has_attachment || od.document_path || od.document_name) && (
                                                                <div className="mt-1">
                                                                    <ODAttachmentActions
                                                                        odId={od.id}
                                                                        documentName={od.document_name}
                                                                        hasAttachment={true}
                                                                        onView={openAttachment}
                                                                        onDownload={downloadAttachment}
                                                                        testIdPrefix="modal-pending-od"
                                                                    />
                                                                </div>
                                                            )}
                                                        </td>
                                                        <td className="px-4 py-3.5 text-sm whitespace-nowrap align-middle">
                                                            <span className="inline-flex items-center px-2.5 py-1 rounded-full text-[11px] font-extrabold uppercase border bg-amber-50 text-amber-700 border-amber-200">
                                                                Pending
                                                            </span>
                                                        </td>
                                                        <td className="px-4 py-3.5 text-sm text-right whitespace-nowrap align-middle">
                                                            {(!od.status || od.status.toString().toLowerCase().trim() === 'pending') && (
                                                                <div className="flex items-center justify-end gap-2">
                                                                    <button
                                                                        type="button"
                                                                        data-testid={`modal-approve-od-${od.id}`}
                                                                        disabled={isActing}
                                                                        onClick={() => handleUpdateODStatus(od.id, 'approved')}
                                                                        className="px-3 py-1.5 text-xs font-bold text-white bg-emerald-600 hover:bg-emerald-700 active:scale-95 rounded-xl shadow-sm transition flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
                                                                        title="Approve OD"
                                                                    >
                                                                        <CheckCircle className="w-3.5 h-3.5" />
                                                                        Approve
                                                                    </button>
                                                                    <button
                                                                        type="button"
                                                                        data-testid={`modal-reject-od-${od.id}`}
                                                                        disabled={isActing}
                                                                        onClick={() => handleUpdateODStatus(od.id, 'rejected')}
                                                                        className="px-3 py-1.5 text-xs font-bold text-white bg-rose-600 hover:bg-rose-700 active:scale-95 rounded-xl shadow-sm transition flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
                                                                        title="Reject OD"
                                                                    >
                                                                        <XCircle className="w-3.5 h-3.5" />
                                                                        Reject
                                                                    </button>
                                                                </div>
                                                            )}
                                                        </td>
                                                    </tr>
                                                );
                                            })}
                                            {pendingStaffODs.length === 0 && (
                                                <tr>
                                                    <td colSpan="7" className="px-4 py-10 text-center text-slate-400 italic">No pending staff OD requests.</td>
                                                </tr>
                                            )}
                                        </tbody>
                                    </table>
                                </div>
                            )}

                            {/* 6. CONSOLIDATED APPLICATION REPORTS TABLE (Approved, Rejected, All Reports) */}
                            {(activeCardModal === 'approved_requests' || activeCardModal === 'rejected_requests' || activeCardModal === 'leave_od_report') && (
                                <div>
                                    {/* Quick Filter Tabs */}
                                    <div className="flex flex-wrap items-center gap-2 mb-5 pb-3 border-b border-slate-100">
                                        <button
                                            type="button"
                                            data-testid="tab-all-applications"
                                            onClick={() => setActiveReportTab('all')}
                                            className={`px-3.5 py-1.5 text-xs font-bold rounded-xl transition cursor-pointer flex items-center gap-1.5 ${activeReportTab === 'all'
                                                    ? 'bg-blue-600 text-white shadow-sm'
                                                    : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                                                }`}
                                        >
                                            All Applications ({consolidatedApplications.length})
                                        </button>
                                        <button
                                            type="button"
                                            data-testid="tab-approved-applications"
                                            onClick={() => setActiveReportTab('approved')}
                                            className={`px-3.5 py-1.5 text-xs font-bold rounded-xl transition cursor-pointer flex items-center gap-1.5 ${activeReportTab === 'approved'
                                                    ? 'bg-emerald-600 text-white shadow-sm'
                                                    : 'bg-emerald-50 text-emerald-700 hover:bg-emerald-100 border border-emerald-200'
                                                }`}
                                        >
                                            <CheckCircle className="w-3.5 h-3.5" />
                                            Approved ({approvedRequestsAdmin})
                                        </button>
                                        <button
                                            type="button"
                                            data-testid="tab-rejected-applications"
                                            onClick={() => setActiveReportTab('rejected')}
                                            className={`px-3.5 py-1.5 text-xs font-bold rounded-xl transition cursor-pointer flex items-center gap-1.5 ${activeReportTab === 'rejected'
                                                    ? 'bg-rose-600 text-white shadow-sm'
                                                    : 'bg-rose-50 text-rose-700 hover:bg-rose-100 border border-rose-200'
                                                }`}
                                        >
                                            <XCircle className="w-3.5 h-3.5" />
                                            Rejected ({rejectedRequestsAdmin})
                                        </button>
                                        <button
                                            type="button"
                                            data-testid="tab-pending-leaves"
                                            onClick={() => setActiveReportTab('pending_leaves')}
                                            className={`px-3.5 py-1.5 text-xs font-bold rounded-xl transition cursor-pointer flex items-center gap-1.5 ${activeReportTab === 'pending_leaves'
                                                    ? 'bg-amber-600 text-white shadow-sm'
                                                    : 'bg-amber-50 text-amber-700 hover:bg-amber-100 border border-amber-200'
                                                }`}
                                        >
                                            <FileClock className="w-3.5 h-3.5" />
                                            Pending Leaves ({pendingStaffLeaves.length})
                                        </button>
                                        <button
                                            type="button"
                                            data-testid="tab-pending-ods"
                                            onClick={() => setActiveReportTab('pending_ods')}
                                            className={`px-3.5 py-1.5 text-xs font-bold rounded-xl transition cursor-pointer flex items-center gap-1.5 ${activeReportTab === 'pending_ods'
                                                    ? 'bg-indigo-600 text-white shadow-sm'
                                                    : 'bg-indigo-50 text-indigo-700 hover:bg-indigo-100 border border-indigo-200'
                                                }`}
                                        >
                                            <ShieldAlert className="w-3.5 h-3.5" />
                                            Pending ODs ({pendingStaffODs.length})
                                        </button>
                                    </div>

                                    {/* Consolidated Report Table */}
                                    <div className="overflow-x-auto custom-scrollbar">
                                        <table className="min-w-full leading-normal border-collapse" data-testid="modal-application-reports-table">
                                            <thead>
                                                <tr>
                                                    <th className="px-4 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 rounded-l-xl whitespace-nowrap">Staff Member</th>
                                                    <th className="px-4 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 whitespace-nowrap">Category</th>
                                                    <th className="px-4 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 whitespace-nowrap">Type / Details</th>
                                                    <th className="px-4 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 whitespace-nowrap">Dates / Schedule</th>
                                                    <th className="px-4 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50">Reason / Purpose</th>
                                                    <th className="px-4 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 whitespace-nowrap">Application Date</th>
                                                    <th className="px-4 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 whitespace-nowrap">Attachment</th>
                                                    <th className="px-4 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 whitespace-nowrap">Status</th>
                                                    <th className="px-4 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 rounded-r-xl whitespace-nowrap">Reviewer Notes</th>
                                                </tr>
                                            </thead>
                                            <tbody className="divide-y divide-slate-100">
                                                {consolidatedApplications
                                                    .filter(app => {
                                                        if (activeReportTab === 'approved') return app.status === 'approved';
                                                        if (activeReportTab === 'rejected') return app.status === 'rejected';
                                                        if (activeReportTab === 'pending_leaves') return app.category === 'leave' && app.status === 'pending';
                                                        if (activeReportTab === 'pending_ods') return app.category === 'od' && app.status === 'pending';
                                                        return true; // 'all'
                                                    })
                                                    .map((item) => (
                                                        <tr key={item.id} data-testid={`report-row-${item.id}`} className="hover:bg-slate-50/70 transition-colors">
                                                            <td className="px-4 py-3.5 text-sm font-semibold text-slate-800 whitespace-nowrap align-middle">
                                                                <div className="font-bold text-slate-900">{item.name}</div>
                                                                <div className="text-xs text-slate-400 font-normal">
                                                                    {item.employee_id ? item.employee_id + ' • ' : ''}{item.department}
                                                                </div>
                                                            </td>
                                                            <td className="px-4 py-3.5 text-xs font-bold whitespace-nowrap align-middle">
                                                                <span className={`inline-flex items-center px-2.5 py-1 rounded-full text-[11px] font-extrabold uppercase border ${item.category === 'leave'
                                                                        ? 'bg-amber-50 text-amber-800 border-amber-200'
                                                                        : 'bg-indigo-50 text-indigo-800 border-indigo-200'
                                                                    }`}>
                                                                    {item.category === 'leave' ? 'Leave' : 'Official Duty'}
                                                                </span>
                                                            </td>
                                                            <td className="px-4 py-3.5 text-sm font-medium text-slate-700 whitespace-nowrap align-middle">
                                                                {item.typeDetail}
                                                            </td>
                                                            <td className="px-4 py-3.5 text-xs font-semibold text-slate-700 whitespace-nowrap align-middle">
                                                                {item.dates}
                                                            </td>
                                                            <td className="px-4 py-3.5 text-xs text-slate-600 max-w-xs truncate align-middle" title={item.description}>
                                                                {item.description}
                                                            </td>
                                                            <td className="px-4 py-3.5 text-xs font-medium text-slate-500 whitespace-nowrap align-middle">
                                                                {item.applicationDate}
                                                            </td>
                                                            <td className="px-4 py-3.5 text-xs whitespace-nowrap align-middle">
                                                                {item.category === 'od' ? (
                                                                    <ODAttachmentActions
                                                                        odId={item.rawId}
                                                                        documentName={item.documentName}
                                                                        hasAttachment={item.hasAttachment}
                                                                        onView={openAttachment}
                                                                        onDownload={downloadAttachment}
                                                                        testIdPrefix="report"
                                                                    />
                                                                ) : (
                                                                    <span className="text-xs text-slate-400">—</span>
                                                                )}
                                                            </td>
                                                            <td className="px-4 py-3.5 text-sm whitespace-nowrap align-middle">
                                                                <span className={`inline-flex items-center px-2.5 py-1 rounded-full text-[11px] font-extrabold uppercase border ${item.status === 'approved' ? 'bg-emerald-50 text-emerald-700 border-emerald-200' :
                                                                        item.status === 'rejected' ? 'bg-rose-50 text-rose-700 border-rose-200' :
                                                                            'bg-amber-50 text-amber-700 border-amber-200'
                                                                    }`}>
                                                                    {item.status}
                                                                </span>
                                                            </td>
                                                            <td className="px-4 py-3.5 text-xs text-slate-500 whitespace-nowrap align-middle">
                                                                {item.reviewerName || item.decisionReason ? (
                                                                    <div>
                                                                        <div className="font-semibold text-slate-700">{item.reviewerName ? `By ${item.reviewerName}` : 'Authorized'}</div>
                                                                        {item.decisionReason && <div className="text-slate-400 italic text-[11px] truncate max-w-xs">{item.decisionReason}</div>}
                                                                    </div>
                                                                ) : (
                                                                    <span className="text-slate-400">—</span>
                                                                )}
                                                            </td>
                                                        </tr>
                                                    ))}
                                                {consolidatedApplications.filter(app => {
                                                    if (activeReportTab === 'approved') return app.status === 'approved';
                                                    if (activeReportTab === 'rejected') return app.status === 'rejected';
                                                    if (activeReportTab === 'pending_leaves') return app.category === 'leave' && app.status === 'pending';
                                                    if (activeReportTab === 'pending_ods') return app.category === 'od' && app.status === 'pending';
                                                    return true;
                                                }).length === 0 && (
                                                        <tr>
                                                            <td colSpan="9" className="px-4 py-10 text-center text-slate-400 italic">No applications found in this report category.</td>
                                                        </tr>
                                                    )}
                                            </tbody>
                                        </table>
                                    </div>
                                </div>
                            )}
                        </div>

                        {/* Modal Footer */}
                        <div className="p-4 bg-slate-50 border-t border-slate-100 flex items-center justify-between">
                            <div className="text-xs text-slate-500 font-medium hidden sm:block">
                                Press <kbd className="px-1.5 py-0.5 text-[10px] font-semibold text-slate-600 bg-white border border-slate-300 rounded shadow-sm">ESC</kbd> or click outside to dismiss
                            </div>
                            <button
                                type="button"
                                data-testid="modal-return-dashboard-btn"
                                aria-label="Close"
                                title="Close"
                                onClick={() => setActiveCardModal(null)}
                                className="px-4 py-2 text-xs font-bold text-slate-700 hover:text-slate-900 bg-white hover:bg-slate-100 border border-slate-200 rounded-xl transition shadow-sm flex items-center gap-1.5 cursor-pointer ml-auto"
                            >
                                <ArrowLeft className="w-3.5 h-3.5" />
                                Back to Dashboard
                            </button>
                        </div>
                    </div>
                </div>
            )}
            <ODAttachmentModal
                previewDoc={previewDoc}
                onClose={closeAttachment}
                onDownload={downloadAttachment}
            />
        </Layout>
    );
};

export default Dashboard;
