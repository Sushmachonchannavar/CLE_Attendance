import React, { useState, useEffect, useCallback } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import Layout from '../components/Layout';
import CalendarDatePicker from '../components/CalendarDatePicker';
import ODAttachmentModal, { ODAttachmentActions, useODAttachmentViewer } from '../components/ODAttachmentModal';
import { useAuth } from '../context/AuthContext';
import api from '../utils/api';
import { getTodayDate, getTodayPartsIST, resolveRowWorkingHours, formatToISTYMD } from '../utils/date';
import { useAttendanceSync } from '../hooks/useAttendanceSync';
import { getInstituteNameById } from '../utils/institutes';
import { BarChart, Calendar, Download, FileSpreadsheet, Clock, User, CheckCircle, XCircle, FileClock, Landmark, ArrowLeftRight } from 'lucide-react';

const getInitialDate = () => getTodayDate();

const Reports = () => {
    const { user } = useAuth();
    const userRole = user?.role?.toLowerCase();
    const isPrincipal = userRole === 'hoi' || userRole === 'principal';
    const activeInstituteName = isPrincipal
        ? (user?.selectedInstitute?.name || getInstituteNameById(user?.instituteId))
        : null;
    const initialIST = React.useMemo(() => getTodayPartsIST(), []);
    const [searchParams, setSearchParams] = useSearchParams();
    const initialTab = ['daily', 'monthly', 'leave-od'].includes(searchParams.get('tab')) ? searchParams.get('tab') : 'daily';
    const [activeTab, setActiveTab] = useState(initialTab);
    const [reportData, setReportData] = useState([]);
    const [monthlyMeta, setMonthlyMeta] = useState({
        totalWorkingDays: 0,
        daysInMonth: 0,
        sundaysCount: 0,
        holidaysCount: 0,
        holidays: []
    });
    const [registerData, setRegisterData] = useState({
        counts: { pending: 0, approved: 0, rejected: 0, total: 0 },
        staffSummary: [],
        pending: [],
        approved: [],
        rejected: []
    });
    const [date, setDate] = useState(getInitialDate);
    const [month, setMonth] = useState(initialIST.month);
    const [year, setYear] = useState(initialIST.year);
    const [loading, setLoading] = useState(false);
    const [downloading, setDownloading] = useState(false);
    const [serverClockOffsetMs, setServerClockOffsetMs] = useState(0);
    const [liveNowMs, setLiveNowMs] = useState(() => Date.now());
    const { previewDoc, openAttachment, closeAttachment, downloadAttachment } = useODAttachmentViewer();

    useEffect(() => {
        const paramTab = searchParams.get('tab');
        if (paramTab && ['daily', 'monthly', 'leave-od'].includes(paramTab) && paramTab !== activeTab) {
            setActiveTab(paramTab);
        }
    }, [searchParams, activeTab]);

    const handleTabChange = (nextTab) => {
        setActiveTab(nextTab);
        setSearchParams(nextTab === 'daily' ? {} : { tab: nextTab });
    };

    const fetchReport = useCallback(({ silent = false } = {}) => {
        if (activeTab === 'daily') {
            if (!date) {
                setReportData([]);
                setLoading(false);
                return;
            }
            if (!silent) setLoading(true);
            api.get(`/reports/daily?date=${date}`)
                .then(res => {
                    const serverTimeMs = res.data?.server_time_utc ? Date.parse(res.data.server_time_utc) : NaN;
                    const clientNow = Date.now();
                    if (Number.isFinite(serverTimeMs)) {
                        setServerClockOffsetMs(serverTimeMs - clientNow);
                    }
                    setLiveNowMs(clientNow);

                    const rawReport = res.data?.report || [];
                    // Ensure only actual staff members appear in attendance audits (never admin or principal/hoi)
                    const staffOnly = rawReport.filter(u => {
                        const r = (u.role || '').toLowerCase();
                        const n = (u.name || '').toLowerCase();
                        if (r === 'admin' || r === 'hoi' || r === 'principal') return false;
                        if (n.includes('administrator') || n.includes('principal')) return false;
                        return r === 'staff' || !r;
                    });
                    setReportData(staffOnly);
                })
                .catch(err => {
                    console.error("Failed to fetch report", err);
                    if (!silent) setReportData([]);
                })
                .finally(() => {
                    if (!silent) setLoading(false);
                });
        } else if (activeTab === 'leave-od') {
            const m = parseInt(month, 10);
            const y = parseInt(year, 10);
            if (isNaN(m) || isNaN(y) || m < 1 || m > 12 || y < 2000 || y > 2100) {
                return;
            }
            setLoading(true);
            api.get(`/reports/monthly/leave-od?month=${m}&year=${y}`)
                .then(res => {
                    const data = res.data || {};
                    setRegisterData({
                        counts: data.counts || { pending: 0, approved: 0, rejected: 0, total: 0 },
                        staffSummary: data.staffSummary || [],
                        pending: data.pending || [],
                        approved: data.approved || [],
                        rejected: data.rejected || []
                    });
                })
                .catch(err => {
                    console.error("Failed to fetch monthly leave/OD register", err);
                    setRegisterData({
                        counts: { pending: 0, approved: 0, rejected: 0, total: 0 },
                        staffSummary: [],
                        pending: [],
                        approved: [],
                        rejected: []
                    });
                })
                .finally(() => setLoading(false));
        } else {
            const m = parseInt(month, 10);
            const y = parseInt(year, 10);
            if (isNaN(m) || isNaN(y) || m < 1 || m > 12 || y < 2000 || y > 2100) {
                return;
            }
            setLoading(true);
            api.get(`/reports/monthly/summary?month=${m}&year=${y}`)
                .then(res => {
                    const data = res.data || {};
                    const rawStaff = data.staffSummary || [];
                    const staffOnly = rawStaff.filter(u => {
                        const r = (u.role || '').toLowerCase();
                        const n = (u.name || '').toLowerCase();
                        if (r === 'admin' || r === 'hoi' || r === 'principal') return false;
                        if (n.includes('administrator') || n.includes('principal')) return false;
                        return r === 'staff' || !r;
                    });
                    setMonthlyMeta({
                        totalWorkingDays: data.totalWorkingDays ?? 0,
                        daysInMonth: data.daysInMonth ?? 0,
                        sundaysCount: data.sundaysCount ?? 0,
                        holidaysCount: data.holidaysCount ?? 0,
                        holidays: data.holidays || []
                    });
                    setReportData(staffOnly);
                })
                .catch(err => {
                    console.error("Failed to fetch monthly summary", err);
                    setReportData([]);
                })
                .finally(() => setLoading(false));
        }
    }, [activeTab, date, month, year, user?.instituteId]);

    const downloadExcel = async () => {
        setDownloading(true);
        try {
            const endpoint = activeTab === 'leave-od'
                ? `/reports/monthly/leave-od/download?month=${month}&year=${year}`
                : `/reports/monthly/download?month=${month}&year=${year}`;
            const filename = activeTab === 'leave-od'
                ? `Monthly_Leave_OD_Register_${month}_${year}.xlsx`
                : `Monthly_Report_${month}_${year}.xlsx`;

            const res = await api.get(endpoint, {
                responseType: 'blob',
            });

            const url = window.URL.createObjectURL(new Blob([res.data]));
            const link = document.createElement('a');
            link.href = url;
            link.setAttribute('download', filename);
            document.body.appendChild(link);
            link.click();
            link.remove();
        } catch (err) {
            console.error("Failed to download report", err);
            alert("Failed to download Excel report.");
        } finally {
            setDownloading(false);
        }
    };

    useEffect(() => {
        fetchReport();
    }, [fetchReport]);

    useAttendanceSync({
        enabled: Boolean(user && (!isPrincipal || user.instituteId)),
        onUpdate: () => {
            fetchReport({ silent: true });
        }
    });

    // Live-tick elapsed working hours for staff still on duty and silently sync punch-outs
    useEffect(() => {
        if (activeTab !== 'daily') return undefined;

        const hasOnDuty = reportData.some((row) => row?.is_on_duty);
        const tickInterval = hasOnDuty
            ? setInterval(() => {
                  setLiveNowMs(Date.now());
              }, 10000)
            : null;

        const syncInterval = setInterval(() => {
            fetchReport({ silent: true });
        }, 30000);

        return () => {
            if (tickInterval) clearInterval(tickInterval);
            clearInterval(syncInterval);
        };
    }, [activeTab, reportData, fetchReport]);

    useEffect(() => {
        let lastDate = getInitialDate();
        const checkDateRollover = () => {
            const current = getInitialDate();
            if (current !== lastDate) {
                lastDate = current;
                fetchReport({ silent: true });
            }
        };
        const interval = setInterval(checkDateRollover, 60000);
        window.addEventListener('focus', checkDateRollover);
        return () => {
            clearInterval(interval);
            window.removeEventListener('focus', checkDateRollover);
        };
    }, [fetchReport]);

    return (
        <Layout>
            {/* Header Banner */}
            <div className="mb-6 p-6 sm:p-8 rounded-3xl bg-gradient-to-r from-blue-900 via-blue-800 to-slate-900 text-white shadow-xl shadow-blue-950/20 border border-blue-700/30 relative overflow-hidden">
                <div className="relative z-10 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                    <div>
                        <div className="flex items-center gap-2 mb-2 flex-wrap">
                            <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold bg-blue-500/20 text-blue-200 border border-blue-400/30">
                                <BarChart className="w-3.5 h-3.5" />
                                Academic Analytics
                            </span>
                            {isPrincipal && activeInstituteName && (
                                <span data-testid="reports-active-institute" className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold bg-cyan-500/20 text-cyan-200 border border-cyan-400/30">
                                    <Landmark className="w-3.5 h-3.5" />
                                    {activeInstituteName}
                                </span>
                            )}
                        </div>
                        <h2 className="text-2xl sm:text-3xl font-extrabold tracking-tight">Attendance Reports</h2>
                        <p className="text-blue-200/90 text-xs sm:text-sm mt-1">
                            Comprehensive daily roll-call and monthly staff attendance audits
                        </p>
                    </div>
                    {isPrincipal && (
                        <Link
                            to="/select-institute"
                            className="self-start sm:self-auto px-3.5 py-2 bg-cyan-500/20 hover:bg-cyan-500/30 rounded-2xl border border-cyan-300/30 text-cyan-100 text-xs font-bold flex items-center gap-2 transition-all"
                        >
                            <ArrowLeftRight className="w-4 h-4 text-cyan-300" />
                            <span>Change Institute</span>
                        </Link>
                    )}
                </div>
            </div>

            {/* Filter Controls Card */}
            <div className="bg-white rounded-3xl shadow-sm border border-slate-200/80 p-5 sm:p-6 mb-6">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 mb-4 border-b border-slate-150">
                    {/* Tab Switcher */}
                    <div className="bg-slate-100 p-1.5 rounded-2xl flex flex-wrap gap-1 self-start">
                        <button
                            onClick={() => handleTabChange('daily')}
                            className={`py-2 px-5 text-xs font-bold rounded-xl transition-all duration-200 ${
                                activeTab === 'daily'
                                    ? 'bg-blue-600 text-white shadow-md shadow-blue-600/30'
                                    : 'text-slate-600 hover:text-slate-900'
                            }`}
                        >
                            Daily Roll-Call
                        </button>
                        <button
                            onClick={() => handleTabChange('monthly')}
                            className={`py-2 px-5 text-xs font-bold rounded-xl transition-all duration-200 ${
                                activeTab === 'monthly'
                                    ? 'bg-blue-600 text-white shadow-md shadow-blue-600/30'
                                    : 'text-slate-600 hover:text-slate-900'
                            }`}
                        >
                            Monthly Aggregates
                        </button>
                        <button
                            data-testid="tab-monthly-leave-od"
                            onClick={() => handleTabChange('leave-od')}
                            className={`py-2 px-5 text-xs font-bold rounded-xl transition-all duration-200 ${
                                activeTab === 'leave-od'
                                    ? 'bg-blue-600 text-white shadow-md shadow-blue-600/30'
                                    : 'text-slate-600 hover:text-slate-900'
                            }`}
                        >
                            Monthly Leave & OD
                        </button>
                    </div>

                    {/* Controls based on active tab */}
                    {activeTab === 'daily' ? (
                        <div className="flex items-center gap-2">
                            <label htmlFor="report-date" className="text-xs font-bold text-slate-500 uppercase">Select Date:</label>
                            {!isPrincipal ? (
                                <CalendarDatePicker
                                    id="report-date"
                                    value={date}
                                    maxDate={getTodayDate()}
                                    onChange={(nextDate) => {
                                        const maxToday = getTodayDate();
                                        if (nextDate && nextDate > maxToday) return;
                                        setDate(nextDate);
                                    }}
                                    align="right"
                                />
                            ) : (
                                <input
                                    id="report-date"
                                    type="date"
                                    className="px-3.5 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-bold text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500"
                                    value={date}
                                    onChange={(e) => setDate(e.target.value)}
                                />
                            )}
                        </div>
                    ) : (
                        <div className="flex flex-wrap items-center gap-3">
                            <div className="flex items-center gap-1.5">
                                <label htmlFor="report-month" className="text-xs font-bold text-slate-500 uppercase">Month:</label>
                                <input
                                    id="report-month"
                                    type="number"
                                    min="1"
                                    max="12"
                                    className="w-16 px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-bold text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
                                    value={month}
                                    onChange={(e) => setMonth(e.target.value)}
                                />
                            </div>
                            <div className="flex items-center gap-1.5">
                                <label htmlFor="report-year" className="text-xs font-bold text-slate-500 uppercase">Year:</label>
                                <input
                                    id="report-year"
                                    type="number"
                                    min="2020"
                                    max="2030"
                                    className="w-24 px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-bold text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
                                    value={year}
                                    onChange={(e) => setYear(e.target.value)}
                                />
                            </div>
                            <button
                                onClick={downloadExcel}
                                disabled={downloading}
                                className="px-4 py-2 text-xs font-bold text-white bg-emerald-600 hover:bg-emerald-700 rounded-xl shadow-md shadow-emerald-600/30 transition-all flex items-center gap-1.5 disabled:opacity-50"
                            >
                                <FileSpreadsheet className="w-4 h-4" />
                                {downloading ? 'Downloading...' : 'Export Excel'}
                            </button>
                        </div>
                    )}
                </div>

                {/* Report Table / Monthly Leave & OD Register */}
                {loading ? (
                    <div className="flex justify-center items-center py-16">
                        <div className="animate-spin rounded-full h-8 w-8 border-3 border-blue-600 border-t-transparent mr-3" />
                        <span className="text-slate-600 font-semibold text-sm">Compiling attendance figures...</span>
                    </div>
                ) : activeTab === 'leave-od' ? (
                    <div className="space-y-8" data-testid="monthly-leave-od-register">
                        {/* Per-Staff Monthly Leave & OD Days Totals */}
                        <div>
                            <h4 className="text-sm font-bold text-slate-800 mb-3 flex items-center gap-2">
                                <User className="w-4 h-4 text-blue-600" />
                                Staff Monthly Leave &amp; OD Summary
                            </h4>
                            <div className="overflow-x-auto custom-scrollbar">
                                <table className="min-w-full leading-normal border-collapse" data-testid="leave-od-staff-summary-table">
                                    <thead>
                                        <tr>
                                            <th className="px-5 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 rounded-l-2xl">Staff Member</th>
                                            <th className="px-5 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50">Total Leave Days</th>
                                            <th className="px-5 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50">Total OD Days</th>
                                            <th className="px-5 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50">Pending</th>
                                            <th className="px-5 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50">Approved</th>
                                            <th className="px-5 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 rounded-r-2xl">Rejected</th>
                                        </tr>
                                    </thead>
                                    <tbody className="divide-y divide-slate-100">
                                        {registerData.staffSummary.map((s) => (
                                            <tr key={s.id} data-testid={`leave-od-staff-row-${s.id}`} className="hover:bg-slate-50/70 transition-colors">
                                                <td className="px-5 py-4 text-sm font-bold text-slate-800 whitespace-nowrap align-middle">
                                                    <div>{s.name}</div>
                                                    <div className="text-xs text-slate-400 font-normal">{s.department || 'Academic'}</div>
                                                </td>
                                                <td className="px-5 py-4 text-sm font-bold text-amber-700 whitespace-nowrap align-middle">{s.totalLeaveDays}</td>
                                                <td className="px-5 py-4 text-sm font-bold text-indigo-700 whitespace-nowrap align-middle">{s.totalODDays}</td>
                                                <td className="px-5 py-4 text-sm font-semibold text-amber-600 whitespace-nowrap align-middle">{s.pendingCount}</td>
                                                <td className="px-5 py-4 text-sm font-semibold text-emerald-700 whitespace-nowrap align-middle">{s.approvedCount}</td>
                                                <td className="px-5 py-4 text-sm font-semibold text-rose-600 whitespace-nowrap align-middle">{s.rejectedCount}</td>
                                            </tr>
                                        ))}
                                        {registerData.staffSummary.length === 0 && (
                                            <tr>
                                                <td colSpan="6" className="px-5 py-10 text-center text-slate-400 italic text-sm">
                                                    No staff records found for the selected month.
                                                </td>
                                            </tr>
                                        )}
                                    </tbody>
                                </table>
                            </div>
                        </div>

                        {/* Separate Pending, Approved, and Rejected Application Tables */}
                        {[
                            {
                                key: 'pending',
                                title: 'Pending Applications',
                                rows: registerData.pending,
                                testId: 'register-pending-table',
                                badgeClass: 'bg-amber-50 text-amber-700 border-amber-200',
                                Icon: FileClock,
                                iconColor: 'text-amber-600',
                                showReviewer: false
                            },
                            {
                                key: 'approved',
                                title: 'Approved Applications',
                                rows: registerData.approved,
                                testId: 'register-approved-table',
                                badgeClass: 'bg-emerald-50 text-emerald-700 border-emerald-200',
                                Icon: CheckCircle,
                                iconColor: 'text-emerald-600',
                                showReviewer: true
                            },
                            {
                                key: 'rejected',
                                title: 'Rejected Applications',
                                rows: registerData.rejected,
                                testId: 'register-rejected-table',
                                badgeClass: 'bg-rose-50 text-rose-700 border-rose-200',
                                Icon: XCircle,
                                iconColor: 'text-rose-600',
                                showReviewer: true
                            }
                        ].map((section) => {
                            const SectionIcon = section.Icon;
                            return (
                                <div key={section.key} className="pt-4 border-t border-slate-100">
                                    <div className="flex items-center justify-between mb-3">
                                        <h4 className="text-sm font-bold text-slate-800 flex items-center gap-2">
                                            <SectionIcon className={`w-4 h-4 ${section.iconColor}`} />
                                            {section.title}
                                        </h4>
                                        <span className={`px-2.5 py-0.5 rounded-full text-xs font-extrabold border ${section.badgeClass}`}>
                                            {section.rows.length}
                                        </span>
                                    </div>
                                    <div className="overflow-x-auto custom-scrollbar">
                                        <table className="min-w-full leading-normal border-collapse" data-testid={section.testId}>
                                            <thead>
                                                <tr>
                                                    <th className="px-4 py-3 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 rounded-l-2xl whitespace-nowrap">Staff Member</th>
                                                    <th className="px-4 py-3 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 whitespace-nowrap">Category</th>
                                                    <th className="px-4 py-3 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 whitespace-nowrap">Type / Place</th>
                                                    <th className="px-4 py-3 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 whitespace-nowrap">Applied On</th>
                                                    <th className="px-4 py-3 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 whitespace-nowrap">Dates</th>
                                                    <th className="px-4 py-3 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 whitespace-nowrap">Duration</th>
                                                    <th className="px-4 py-3 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50">Reason / Purpose</th>
                                                    <th className="px-4 py-3 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 whitespace-nowrap">Attachment</th>
                                                    <th className={`px-4 py-3 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 whitespace-nowrap ${!section.showReviewer ? 'rounded-r-2xl' : ''}`}>Status</th>
                                                    {section.showReviewer && (
                                                        <th className="px-4 py-3 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 rounded-r-2xl whitespace-nowrap">Reviewed By</th>
                                                    )}
                                                </tr>
                                            </thead>
                                            <tbody className="divide-y divide-slate-100">
                                                {section.rows.map((item) => (
                                                    <tr key={item.uid} data-testid={`register-row-${section.key}-${item.uid}`} className="hover:bg-slate-50/70 transition-colors">
                                                        <td className="px-4 py-3.5 text-sm font-bold text-slate-800 whitespace-nowrap align-middle">
                                                            <div>{item.staffName}</div>
                                                            <div className="text-xs text-slate-400 font-normal">{item.department}</div>
                                                        </td>
                                                        <td className="px-4 py-3.5 text-xs font-bold whitespace-nowrap align-middle">
                                                            <span className={`px-2.5 py-1 rounded-full text-[11px] font-extrabold uppercase border ${
                                                                item.category === 'leave'
                                                                    ? 'bg-amber-50 text-amber-800 border-amber-200'
                                                                    : 'bg-indigo-50 text-indigo-800 border-indigo-200'
                                                            }`}>
                                                                {item.category === 'leave' ? 'Leave' : 'OD'}
                                                            </span>
                                                        </td>
                                                        <td className="px-4 py-3.5 text-xs font-semibold text-slate-700 whitespace-nowrap align-middle">{item.typeOrPlace}</td>
                                                        <td className="px-4 py-3.5 text-xs text-slate-500 whitespace-nowrap align-middle">
                                                            {formatToISTYMD(item.applicationDate)}
                                                        </td>
                                                        <td className="px-4 py-3.5 text-xs font-semibold text-slate-700 whitespace-nowrap align-middle">
                                                            {item.startDate === item.endDate ? item.startDate : `${item.startDate} → ${item.endDate}`}
                                                        </td>
                                                        <td className="px-4 py-3.5 text-xs font-bold text-slate-700 whitespace-nowrap align-middle">
                                                            {item.durationDays} {item.durationDays === 1 ? 'day' : 'days'}
                                                        </td>
                                                        <td className="px-4 py-3.5 text-xs text-slate-600 max-w-xs truncate align-middle" title={item.reason}>
                                                            {item.reason}
                                                        </td>
                                                        <td className="px-4 py-3.5 text-xs whitespace-nowrap align-middle">
                                                            {item.category === 'od' ? (
                                                                <ODAttachmentActions
                                                                    odId={item.id}
                                                                    documentName={item.documentName}
                                                                    hasAttachment={item.hasAttachment}
                                                                    onView={openAttachment}
                                                                    onDownload={downloadAttachment}
                                                                    testIdPrefix="register"
                                                                />
                                                            ) : (
                                                                <span className="text-xs text-slate-400">—</span>
                                                            )}
                                                        </td>
                                                        <td className="px-4 py-3.5 text-xs whitespace-nowrap align-middle">
                                                            <span className={`px-2.5 py-0.5 rounded-full text-[11px] font-extrabold uppercase border ${section.badgeClass}`}>
                                                                {item.status}
                                                            </span>
                                                        </td>
                                                        {section.showReviewer && (
                                                            <td className="px-4 py-3.5 text-xs text-slate-600 whitespace-nowrap align-middle">
                                                                {item.reviewerName || '—'}
                                                            </td>
                                                        )}
                                                    </tr>
                                                ))}
                                                {section.rows.length === 0 && (
                                                    <tr>
                                                        <td colSpan={section.showReviewer ? 10 : 9} className="px-4 py-8 text-center text-slate-400 italic text-xs">
                                                            No {section.key} Leave or OD applications for the selected month.
                                                        </td>
                                                    </tr>
                                                )}
                                            </tbody>
                                        </table>
                                    </div>
                                </div>
                            );
                        })}
                    </div>
                ) : (
                    <div className="overflow-x-auto custom-scrollbar">
                        <table
                            className="min-w-full leading-normal border-collapse"
                            data-testid={activeTab === 'monthly' ? 'monthly-attendance-table' : 'daily-attendance-table'}
                        >
                            <thead>
                                {activeTab === 'daily' ? (
                                    <tr>
                                        <th className="px-3.5 sm:px-5 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 rounded-l-2xl whitespace-nowrap">Staff Member</th>
                                        <th className="px-3.5 sm:px-5 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 whitespace-nowrap">Status</th>
                                        <th className="px-3.5 sm:px-5 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 whitespace-nowrap">Punch In</th>
                                        <th className="px-3.5 sm:px-5 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 whitespace-nowrap">Punch Out</th>
                                        <th className="px-3.5 sm:px-5 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 whitespace-nowrap">Remarks / Geofence</th>
                                        <th className="px-3.5 sm:px-5 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 rounded-r-2xl whitespace-nowrap">Total Working Hours</th>
                                    </tr>
                                ) : (
                                    <tr>
                                        <th className="px-5 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 rounded-l-2xl whitespace-nowrap">Staff Member</th>
                                        <th className="px-5 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 whitespace-nowrap">Total Working Days</th>
                                        <th className="px-5 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 whitespace-nowrap">Actual Present Days</th>
                                        <th className="px-5 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 whitespace-nowrap">Absent Days</th>
                                        <th className="px-5 py-3.5 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 rounded-r-2xl whitespace-nowrap">Sunday Duty Count</th>
                                    </tr>
                                )}
                            </thead>
                            <tbody className="divide-y divide-slate-100">
                                {reportData.map((row, index) => {
                                    const workingHours = activeTab === 'daily'
                                        ? resolveRowWorkingHours(row, liveNowMs + serverClockOffsetMs)
                                        : null;
                                    return (
                                    <tr key={row.id || index} data-testid={activeTab === 'monthly' ? `monthly-row-${row.id || index}` : `daily-row-${row.id || index}`} className="hover:bg-slate-50/70 transition-colors">
                                        <td className="px-3.5 sm:px-5 py-3.5 sm:py-4 text-sm font-bold text-slate-800 whitespace-nowrap align-middle">
                                            <div>{row.name}</div>
                                            {activeTab === 'monthly' && row.department && (
                                                <div className="text-xs text-slate-400 font-normal">{row.department}</div>
                                            )}
                                        </td>
                                        {activeTab === 'daily' ? (
                                            <>
                                                <td className="px-3.5 sm:px-5 py-3.5 sm:py-4 text-sm whitespace-nowrap align-middle">
                                                    <div className="inline-flex flex-wrap items-center gap-1.5">
                                                        <span className={`px-2.5 py-0.5 rounded-full text-[11px] font-extrabold uppercase ${
                                                            row.status === 'present' ? 'bg-emerald-50 text-emerald-700 border border-emerald-200' :
                                                            row.status === 'late' ? 'bg-amber-50 text-amber-700 border border-amber-200' :
                                                            row.status === 'leave' ? 'bg-rose-50 text-rose-700 border border-rose-200' :
                                                            row.status === 'od' ? 'bg-blue-50 text-blue-700 border border-blue-200' :
                                                            row.status === 'upcoming' ? 'bg-slate-50 text-slate-500 border border-slate-200' :
                                                            'bg-slate-100 text-slate-700'
                                                        }`}>
                                                            {row.status === 'upcoming' ? 'Upcoming' : row.status}
                                                        </span>
                                                        {row.is_sunday_duty && (
                                                            <span
                                                                data-testid={`daily-sunday-duty-${row.id || index}`}
                                                                className="px-2 py-0.5 rounded-full text-[10px] font-extrabold uppercase bg-purple-50 text-purple-700 border border-purple-200"
                                                            >
                                                                Sunday Extra Duty
                                                            </span>
                                                        )}
                                                    </div>
                                                </td>
                                                <td className="px-3.5 sm:px-5 py-3.5 sm:py-4 text-sm font-medium text-slate-700 whitespace-nowrap align-middle">{row.punch_in || '—'}</td>
                                                <td className="px-3.5 sm:px-5 py-3.5 sm:py-4 text-sm font-medium text-slate-700 whitespace-nowrap align-middle">{row.punch_out || '—'}</td>
                                                <td className="px-3.5 sm:px-5 py-3.5 sm:py-4 text-xs text-slate-500 max-w-[160px] sm:max-w-xs truncate align-middle">
                                                    {row.status === 'leave' ? row.leave_reason : row.status === 'od' ? row.od_purpose : row.location || 'Inside Campus'}
                                                </td>
                                                <td
                                                    className="px-3.5 sm:px-5 py-3.5 sm:py-4 text-sm whitespace-nowrap align-middle"
                                                    data-testid={`daily-working-hours-${row.id || index}`}
                                                >
                                                    {workingHours === '-' ? (
                                                        <span className="text-slate-400 font-medium">-</span>
                                                    ) : row.is_on_duty ? (
                                                        <span
                                                            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-bold tabular-nums bg-emerald-50 text-emerald-700 border border-emerald-200"
                                                            title="Staff member is currently on duty"
                                                        >
                                                            <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
                                                            {workingHours}
                                                        </span>
                                                    ) : (
                                                        <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-bold tabular-nums bg-slate-100 text-slate-800 border border-slate-200">
                                                            <Clock className="w-3.5 h-3.5 text-slate-500" />
                                                            {workingHours}
                                                        </span>
                                                    )}
                                                </td>
                                            </>
                                        ) : (
                                            <>
                                                <td className="px-5 py-4 text-sm font-bold text-slate-700 whitespace-nowrap align-middle">{row.totalWorkingDays ?? monthlyMeta.totalWorkingDays}</td>
                                                <td className="px-5 py-4 text-sm font-bold text-emerald-700 whitespace-nowrap align-middle">{row.actualPresentDays ?? 0}</td>
                                                <td className="px-5 py-4 text-sm font-bold text-rose-600 whitespace-nowrap align-middle">{row.absentDays ?? 0}</td>
                                                <td
                                                    className="px-5 py-4 text-sm font-bold text-indigo-700 whitespace-nowrap align-middle tabular-nums"
                                                    data-testid={`monthly-sunday-duty-${row.id || index}`}
                                                >
                                                    {row.sundayDutyCount ?? 0}
                                                </td>
                                            </>
                                        )}
                                    </tr>
                                    );
                                })}
                                {reportData.length === 0 && (
                                    <tr>
                                        <td colSpan={activeTab === 'daily' ? 6 : 5} className="px-5 py-12 text-center text-slate-400 italic text-sm">
                                            {activeTab === 'daily' && !date
                                                ? 'No date selected. Choose a date from the calendar or click Today to load Daily Roll-Call records.'
                                                : 'No attendance entries recorded for the specified criteria.'}
                                        </td>
                                    </tr>
                                )}
                            </tbody>
                        </table>
                    </div>
                )}
            </div>
            <ODAttachmentModal
                previewDoc={previewDoc}
                onClose={closeAttachment}
                onDownload={downloadAttachment}
            />
        </Layout>
    );
};

export default Reports;
