import React, { useCallback, useEffect, useState } from 'react';
import Layout from '../components/Layout';
import api from '../utils/api';
import {
    ShieldCheck,
    ShieldAlert,
    XCircle,
    CheckCircle2,
    AlertTriangle,
    RefreshCw,
    Lock,
    Radio,
    MapPin,
    Clock,
    Search,
    Activity
} from 'lucide-react';

const STATUS_BADGE_MAP = {
    PASS: {
        label: 'PASS',
        className: 'bg-emerald-50 text-emerald-700 border-emerald-200',
        bannerClass: 'from-emerald-600 to-teal-700',
        Icon: CheckCircle2
    },
    WARNING: {
        label: 'WARNING',
        className: 'bg-amber-50 text-amber-700 border-amber-200',
        bannerClass: 'from-amber-600 to-orange-700',
        Icon: AlertTriangle
    },
    FAILED: {
        label: 'FAILED',
        className: 'bg-rose-50 text-rose-700 border-rose-200',
        bannerClass: 'from-rose-600 to-red-800',
        Icon: XCircle
    }
};

const SecurityStatusBadge = ({ status }) => {
    const cfg = STATUS_BADGE_MAP[status] || STATUS_BADGE_MAP.WARNING;
    const IconComp = cfg.Icon;
    return (
        <span className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-extrabold uppercase border ${cfg.className}`}>
            <IconComp className="w-3.5 h-3.5" />
            {cfg.label}
        </span>
    );
};

const SecurityAudit = () => {
    const [report, setReport] = useState(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState('');
    const [statusFilter, setStatusFilter] = useState('ALL');
    const [searchQuery, setSearchQuery] = useState('');

    const fetchReport = useCallback(async ({ silent = false } = {}) => {
        if (!silent) setLoading(true);
        try {
            const res = await api.get('/security/audit-report');
            if (res.data?.success) {
                setReport(res.data);
                setError('');
            }
        } catch (err) {
            console.error('Failed to fetch security audit report:', err);
            setError(err.response?.data?.error || 'Failed to load security audit report.');
        } finally {
            if (!silent) setLoading(false);
        }
    }, []);

    useEffect(() => {
        fetchReport();
        const interval = setInterval(() => fetchReport({ silent: true }), 15000);
        return () => clearInterval(interval);
    }, [fetchReport]);

    const checks = report?.checks || {};
    const summary = report?.summary || {};
    const logs = Array.isArray(report?.recentLogs) ? report.recentLogs : [];

    const filteredLogs = logs.filter((entry) => {
        if (statusFilter !== 'ALL' && entry.securityStatus !== statusFilter) return false;
        if (!searchQuery.trim()) return true;
        const q = searchQuery.toLowerCase();
        return (
            (entry.eventType || '').toLowerCase().includes(q) ||
            (entry.reason || '').toLowerCase().includes(q) ||
            (entry.userName || '').toLowerCase().includes(q) ||
            (entry.employeeId || '').toLowerCase().includes(q)
        );
    });

    const overallCfg = STATUS_BADGE_MAP[report?.securityStatus || 'PASS'] || STATUS_BADGE_MAP.PASS;

    return (
        <Layout>
            {/* Header Banner */}
            <div className="mb-6 p-6 sm:p-8 rounded-3xl bg-gradient-to-r from-slate-900 via-blue-950 to-slate-900 text-white shadow-xl border border-slate-700/50 relative overflow-hidden">
                <div className="relative z-10 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                    <div>
                        <div className="flex items-center gap-2 mb-2 flex-wrap">
                            <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold bg-cyan-500/20 text-cyan-200 border border-cyan-400/30">
                                <Lock className="w-3.5 h-3.5" />
                                Admin-Only Security Center
                            </span>
                            {report?.securityStatus && (
                                <span data-testid="security-overall-status" className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-extrabold uppercase bg-white/10 text-white border border-white/20">
                                    Overall: {overallCfg.label}
                                </span>
                            )}
                        </div>
                        <h2 className="text-2xl sm:text-3xl font-extrabold tracking-tight">Security Audit Report</h2>
                        <p className="text-slate-300 text-xs sm:text-sm mt-1">
                            Real-time geofence compliance, GPS integrity checks, authentication defense, and immutable audit logs
                        </p>
                    </div>

                    <div className="flex flex-col items-start sm:items-end gap-2">
                        <button
                            type="button"
                            data-testid="refresh-security-report-btn"
                            onClick={() => fetchReport()}
                            disabled={loading}
                            className="inline-flex items-center gap-2 px-4 py-2 bg-cyan-500 hover:bg-cyan-400 text-slate-950 font-bold text-xs rounded-xl shadow-md transition-colors cursor-pointer disabled:opacity-60"
                        >
                            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
                            <span>Run Verification</span>
                        </button>
                        {report?.lastSecurityVerificationTime && (
                            <span data-testid="last-security-verification-time" className="text-[11px] text-slate-300 font-medium flex items-center gap-1">
                                <Clock className="w-3 h-3 text-cyan-300" />
                                Verified: {new Date(report.lastSecurityVerificationTime).toLocaleString()}
                            </span>
                        )}
                    </div>
                </div>
            </div>

            {error && (
                <div className="mb-6 p-4 rounded-2xl bg-rose-50 border border-rose-200 text-rose-800 text-sm font-semibold flex items-center gap-2">
                    <ShieldAlert className="w-5 h-5 text-rose-600 shrink-0" />
                    <span>{error}</span>
                </div>
            )}

            {/* Primary Control Health Cards */}
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 mb-6">
                <div className="bg-white p-5 rounded-2xl shadow-sm border border-slate-200/80 flex flex-col justify-between gap-3">
                    <div className="flex items-center justify-between">
                        <span className="text-xs font-bold text-slate-500 uppercase tracking-wider">Security Status</span>
                        <ShieldCheck className="w-4 h-4 text-blue-600" />
                    </div>
                    <div data-testid="card-security-status">
                        <SecurityStatusBadge status={report?.securityStatus || 'PASS'} />
                    </div>
                    <p className="text-[11px] text-slate-500">System-wide 24h posture assessment</p>
                </div>

                <div className="bg-white p-5 rounded-2xl shadow-sm border border-slate-200/80 flex flex-col justify-between gap-3">
                    <div className="flex items-center justify-between">
                        <span className="text-xs font-bold text-slate-500 uppercase tracking-wider">GPS Permission</span>
                        <Radio className="w-4 h-4 text-emerald-600" />
                    </div>
                    <div data-testid="card-gps-permission-status">
                        <SecurityStatusBadge status={checks.gpsPermissionStatus || 'PASS'} />
                    </div>
                    <p className="text-[11px] text-slate-500">
                        {summary.gpsPermissionIssuesCount || 0} permission/unavailable incident(s) (24h)
                    </p>
                </div>

                <div className="bg-white p-5 rounded-2xl shadow-sm border border-slate-200/80 flex flex-col justify-between gap-3">
                    <div className="flex items-center justify-between">
                        <span className="text-xs font-bold text-slate-500 uppercase tracking-wider">Location Tracking</span>
                        <Activity className="w-4 h-4 text-indigo-600" />
                    </div>
                    <div data-testid="card-tracking-status">
                        <SecurityStatusBadge status={checks.locationTrackingStatus || 'PASS'} />
                    </div>
                    <p className="text-[11px] text-slate-500">
                        {summary.activeInsideTrackers || 0} active inside • {summary.rogueOutsideTrackers || 0} rogue outside
                    </p>
                </div>

                <div className="bg-white p-5 rounded-2xl shadow-sm border border-slate-200/80 flex flex-col justify-between gap-3">
                    <div className="flex items-center justify-between">
                        <span className="text-xs font-bold text-slate-500 uppercase tracking-wider">Geofence Validation</span>
                        <MapPin className="w-4 h-4 text-blue-600" />
                    </div>
                    <div data-testid="card-geofence-status">
                        <SecurityStatusBadge status={checks.geofenceValidationStatus || 'PASS'} />
                    </div>
                    <p className="text-[11px] text-slate-500">
                        {summary.invalidLocationUpdatesCount || 0} outside/invalid location block(s) (24h)
                    </p>
                </div>
            </div>

            {/* Event Metric Counters */}
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-4 mb-6">
                <div className="bg-white p-4 rounded-2xl shadow-sm border border-slate-200/80">
                    <div className="text-[11px] font-bold text-slate-400 uppercase">Suspicious GPS Activity</div>
                    <div data-testid="metric-suspicious-gps" className="text-2xl font-black text-slate-800 mt-1">
                        {summary.suspiciousGpsActivityCount ?? 0}
                    </div>
                </div>
                <div className="bg-white p-4 rounded-2xl shadow-sm border border-slate-200/80">
                    <div className="text-[11px] font-bold text-slate-400 uppercase">Unauthorized API Attempts</div>
                    <div data-testid="metric-unauthorized-api" className="text-2xl font-black text-slate-800 mt-1">
                        {summary.unauthorizedApiAttemptsCount ?? 0}
                    </div>
                </div>
                <div className="bg-white p-4 rounded-2xl shadow-sm border border-slate-200/80">
                    <div className="text-[11px] font-bold text-slate-400 uppercase">Authentication Failures</div>
                    <div data-testid="metric-auth-failures" className="text-2xl font-black text-slate-800 mt-1">
                        {summary.authenticationFailuresCount ?? 0}
                    </div>
                </div>
                <div className="bg-white p-4 rounded-2xl shadow-sm border border-slate-200/80">
                    <div className="text-[11px] font-bold text-slate-400 uppercase">Invalid Location Updates</div>
                    <div data-testid="metric-invalid-locations" className="text-2xl font-black text-slate-800 mt-1">
                        {summary.invalidLocationUpdatesCount ?? 0}
                    </div>
                </div>
                <div className="bg-white p-4 rounded-2xl shadow-sm border border-slate-200/80 col-span-2 sm:col-span-1">
                    <div className="text-[11px] font-bold text-slate-400 uppercase">Auto Punch-Out Events</div>
                    <div data-testid="metric-auto-punchouts" className="text-2xl font-black text-slate-800 mt-1">
                        {summary.autoPunchOutEventsCount ?? 0}
                    </div>
                </div>
            </div>

            {/* Immutable Security Audit Log Table */}
            <div className="bg-white rounded-3xl shadow-sm border border-slate-200/80 p-5 sm:p-6">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 mb-4 border-b border-slate-100">
                    <div>
                        <h3 className="text-base font-bold text-slate-800">Immutable Security Event Logs</h3>
                        <p className="text-xs text-slate-500">Append-only audit trail recorded by backend validation controls</p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                        <div className="relative">
                            <input
                                type="text"
                                placeholder="Filter events..."
                                value={searchQuery}
                                onChange={(e) => setSearchQuery(e.target.value)}
                                className="pl-8 pr-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-semibold text-slate-800 focus:outline-none focus:border-blue-500"
                            />
                            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-2.5" />
                        </div>
                        <select
                            value={statusFilter}
                            onChange={(e) => setStatusFilter(e.target.value)}
                            className="px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-bold text-slate-700 focus:outline-none focus:border-blue-500"
                        >
                            <option value="ALL">All Statuses</option>
                            <option value="PASS">PASS</option>
                            <option value="WARNING">WARNING</option>
                            <option value="FAILED">FAILED</option>
                        </select>
                    </div>
                </div>

                <div className="overflow-x-auto custom-scrollbar">
                    <table data-testid="security-audit-log-table" className="min-w-full leading-normal border-collapse">
                        <thead>
                            <tr>
                                <th className="px-4 py-3 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 rounded-l-xl whitespace-nowrap">Timestamp (IST)</th>
                                <th className="px-4 py-3 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 whitespace-nowrap">Event Type</th>
                                <th className="px-4 py-3 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 whitespace-nowrap">User</th>
                                <th className="px-4 py-3 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 whitespace-nowrap">Status</th>
                                <th className="px-4 py-3 text-xs font-bold tracking-wider text-left text-slate-500 uppercase bg-slate-50 rounded-r-xl">Reason</th>
                            </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                            {filteredLogs.map((log) => (
                                <tr key={log.id} className="hover:bg-slate-50/70 transition-colors">
                                    <td className="px-4 py-3 text-xs text-slate-600 font-mono whitespace-nowrap align-middle">
                                        {log.timestamp ? new Date(log.timestamp).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) : log.date}
                                    </td>
                                    <td className="px-4 py-3 text-xs font-bold text-slate-800 whitespace-nowrap align-middle">
                                        {log.eventType}
                                    </td>
                                    <td className="px-4 py-3 text-xs text-slate-600 whitespace-nowrap align-middle">
                                        {log.userName ? `${log.userName}${log.employeeId ? ` (${log.employeeId})` : ''}` : (log.userId ? `User #${log.userId}` : 'Unauthenticated')}
                                    </td>
                                    <td className="px-4 py-3 text-xs whitespace-nowrap align-middle">
                                        <SecurityStatusBadge status={log.securityStatus} />
                                    </td>
                                    <td className="px-4 py-3 text-xs text-slate-600 max-w-md align-middle">
                                        {log.reason}
                                    </td>
                                </tr>
                            ))}
                            {filteredLogs.length === 0 && (
                                <tr>
                                    <td colSpan="5" className="px-4 py-10 text-center text-slate-400 italic text-xs">
                                        No security audit events recorded matching your filter.
                                    </td>
                                </tr>
                            )}
                        </tbody>
                    </table>
                </div>
            </div>
        </Layout>
    );
};

export default SecurityAudit;
