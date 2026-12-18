import React, { useState, useEffect, useCallback } from 'react';
import { Link } from 'react-router-dom';
import Layout from '../components/Layout';
import AdminMapDashboard, { getStaffTrailColor } from '../components/AdminMapDashboard';
import api from '../utils/api';
import { useAuth } from '../context/AuthContext';
import { getTodayDate } from '../utils/date';
import { useAttendanceSync } from '../hooks/useAttendanceSync';
import { getInstituteNameById } from '../utils/institutes';
import { MapPin, ShieldAlert, CheckCircle, Clock, Search, AlertCircle, RefreshCw, Landmark, ArrowLeftRight, Calendar, Route } from 'lucide-react';

const LocationTracking = () => {
    const { user } = useAuth();
    const userRole = user?.role?.toLowerCase();
    const isPrincipal = userRole === 'hoi' || userRole === 'principal';
    const activeInstituteName = isPrincipal
        ? (user?.selectedInstitute?.name || getInstituteNameById(user?.instituteId))
        : null;
    const todayDate = getTodayDate();
    const [selectedDate, setSelectedDate] = useState(todayDate);
    const [viewFilter, setViewFilter] = useState('active'); // 'active' | 'completed' | 'all'
    const [employees, setEmployees] = useState([]);
    const [completedEmployees, setCompletedEmployees] = useState([]);
    const [geofenceConfig, setGeofenceConfig] = useState(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState('');
    const [searchQuery, setSearchQuery] = useState('');
    const [selectedEmployeeId, setSelectedEmployeeId] = useState(null);
    const [selectedTrailHistory, setSelectedTrailHistory] = useState(null);
    const [focusTrigger, setFocusTrigger] = useState(0);

    const isHistorical = selectedDate !== todayDate;

    const fetchLocations = useCallback(async (showLoading = false) => {
        if (isPrincipal && !user?.instituteId) return;
        if (showLoading) setLoading(true);
        try {
            const res = await api.get(`/admin/employee-locations?date=${selectedDate}`);
            if (res.data.success) {
                setEmployees(res.data.employees || []);
                setCompletedEmployees(res.data.completedEmployees || []);
                if (res.data.geofence) {
                    setGeofenceConfig(res.data.geofence);
                }
                setError('');
            }
        } catch (err) {
            console.error('Failed to fetch employee locations', err);
            setError(err.response?.data?.error || 'Failed to connect to location services.');
        } finally {
            if (showLoading) setLoading(false);
        }
    }, [isPrincipal, user?.instituteId, selectedDate]);

    useEffect(() => {
        setEmployees([]);
        setCompletedEmployees([]);
        setSelectedEmployeeId(null);
        setSelectedTrailHistory(null);
        fetchLocations(true);

        if (isHistorical) return undefined;
        // Poll every 5 seconds on live today view without full-page reloads
        const interval = setInterval(() => {
            fetchLocations(false);
        }, 5000);

        return () => clearInterval(interval);
    }, [fetchLocations, isHistorical]);

    useAttendanceSync({
        enabled: Boolean(!isHistorical && user && (!isPrincipal || user.instituteId)),
        onUpdate: () => {
            fetchLocations(false);
        }
    });

    // Fetch exact movement history trail from backend whenever an employee is selected
    useEffect(() => {
        if (!selectedEmployeeId) {
            setSelectedTrailHistory(null);
            return;
        }
        let cancelled = false;
        api.get(`/admin/employee-locations/${selectedEmployeeId}/history?date=${selectedDate}`)
            .then((res) => {
                if (!cancelled && res.data?.success && Array.isArray(res.data.trail)) {
                    setSelectedTrailHistory(res.data.trail);
                }
            })
            .catch(() => {
                // Keep embedded trail cleanly if individual history call fails
            });
        return () => {
            cancelled = true;
        };
    }, [selectedEmployeeId, selectedDate, employees]);

    // Helper to calculate relative time since timestamp
    const getRelativeTime = (timestampStr) => {
        if (!timestampStr) return 'never';
        const timestamp = new Date(timestampStr);
        const diffMs = Date.now() - timestamp.getTime();
        const diffSec = Math.floor(diffMs / 1000);

        if (diffSec < 10) return 'just now';
        if (diffSec < 60) return `${diffSec}s ago`;

        const diffMin = Math.floor(diffSec / 60);
        if (diffMin < 60) return `${diffMin}m ago`;

        const diffHour = Math.floor(diffMin / 60);
        return `${diffHour}h ago`;
    };

    // Stale check (> 2 minutes)
    const isStale = (timestampStr) => {
        if (!timestampStr) return true;
        const diffMs = Date.now() - new Date(timestampStr).getTime();
        return diffMs > 120000;
    };

    const resolveEffectiveState = (emp) => {
        if (isHistorical) {
            return emp.isInsideCampus ? 'TRACKING_STOPPED' : 'OUTSIDE_CAMPUS';
        }
        if (!emp.isInsideCampus || emp.locationState === 'OUTSIDE_CAMPUS') return 'OUTSIDE_CAMPUS';
        const acc = emp.accuracy !== undefined && emp.accuracy !== null ? Number(emp.accuracy) : null;
        if (
            emp.locationState === 'LOCATION_UNAVAILABLE' ||
            emp.latitude === null ||
            emp.longitude === null ||
            (acc !== null && Number.isFinite(acc) && acc > 100)
        ) {
            return 'LOCATION_UNAVAILABLE';
        }
        if (emp.locationState === 'LOCATION_STALE' || Boolean(emp.stale) || (emp.isTracking && isStale(emp.timestamp))) {
            return 'LOCATION_STALE';
        }
        if (emp.isTracking) return 'INSIDE_CAMPUS';
        return 'TRACKING_STOPPED';
    };

    // Determine base list for map/sidebar according to date & active/completed mode
    const baseList = isHistorical
        ? employees
        : viewFilter === 'completed'
            ? completedEmployees
            : viewFilter === 'all'
                ? [...employees, ...completedEmployees.filter(c => !employees.some(e => e.userId === c.userId))]
                : employees;

    // Filter employees by search query
    const filteredEmployees = baseList.filter(emp =>
        (emp.name || '').toLowerCase().includes(searchQuery.toLowerCase()) ||
        (emp.employeeId || '').toLowerCase().includes(searchQuery.toLowerCase())
    );

    // Attach processed fields
    const processedEmployees = filteredEmployees.map(emp => {
        const effectiveState = resolveEffectiveState(emp);
        const staleFlag = effectiveState === 'LOCATION_STALE' || Boolean(emp.stale);
        return {
            ...emp,
            effectiveState,
            lastUpdatedText: getRelativeTime(emp.timestamp),
            lastUpdatedFormatted: emp.timestamp
                ? new Date(emp.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
                : 'Unavailable',
            stale: staleFlag
        };
    });

    // Compute status counts strictly from verified live inside vs outside/stale/unavailable
    const evaluatedLive = employees.map(emp => ({ emp, effectiveState: resolveEffectiveState(emp) }));
    const insideCount = evaluatedLive.filter(x => x.effectiveState === 'INSIDE_CAMPUS').length;
    const activeCount = insideCount;
    const outsideStoppedEmployees = completedEmployees.filter(e => !e.isInsideCampus || e.trackingStatus === 'outside_stopped');
    const unavailableOrStaleCount = evaluatedLive.filter(
        x => x.effectiveState === 'LOCATION_UNAVAILABLE' || x.effectiveState === 'LOCATION_STALE'
    ).length;
    const outsideCount = outsideStoppedEmployees.length + unavailableOrStaleCount;

    const selectedEmployeeObj = processedEmployees.find(e => e.userId === selectedEmployeeId) || null;
    const activeTrailPoints = selectedEmployeeObj
        ? (selectedTrailHistory && selectedTrailHistory.length > 0 ? selectedTrailHistory : (selectedEmployeeObj.trail || []))
        : [];

    const handleEmployeeClick = (emp) => {
        setSelectedEmployeeId(emp.userId);
        setFocusTrigger(prev => prev + 1);
    };

    return (
        <Layout>
            {/* Header Banner */}
            <div className="mb-6 p-6 sm:p-8 rounded-3xl bg-gradient-to-r from-blue-900 via-blue-800 to-slate-900 text-white shadow-xl shadow-blue-950/20 border border-blue-700/30 relative overflow-hidden">
                <div className="relative z-10 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                    <div>
                        <div className="flex items-center gap-2 mb-2 flex-wrap">
                            <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold bg-blue-500/20 text-blue-200 border border-blue-400/30">
                                <MapPin className="w-3.5 h-3.5" />
                                Live Telemetry
                            </span>
                            {isPrincipal && activeInstituteName && (
                                <span data-testid="tracking-active-institute" className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold bg-cyan-500/20 text-cyan-200 border border-cyan-400/30">
                                    <Landmark className="w-3.5 h-3.5" />
                                    {activeInstituteName}
                                </span>
                            )}
                        </div>
                        <h2 className="text-2xl sm:text-3xl font-extrabold tracking-tight">Employee Location Tracking</h2>
                        <p className="text-blue-200/90 text-xs sm:text-sm mt-1">
                            Real-time geofence tracking and spatial monitoring of active campus personnel
                        </p>
                    </div>
                    <div className="flex items-center gap-2 flex-wrap self-start sm:self-auto">
                        <div className="flex items-center gap-1.5 bg-white/10 backdrop-blur-md px-3 py-1.5 rounded-2xl border border-white/15">
                            <Calendar className="w-3.5 h-3.5 text-blue-200" />
                            <input
                                type="date"
                                data-testid="tracking-date-picker"
                                aria-label="Movement History Date"
                                value={selectedDate}
                                max={todayDate}
                                onChange={(e) => e.target.value && setSelectedDate(e.target.value)}
                                className="bg-transparent text-white text-xs font-bold outline-none cursor-pointer [color-scheme:dark]"
                            />
                            {isHistorical && (
                                <button
                                    type="button"
                                    data-testid="tracking-live-today-btn"
                                    onClick={() => setSelectedDate(todayDate)}
                                    className="ml-1 px-2 py-0.5 bg-emerald-500/30 hover:bg-emerald-500/40 text-emerald-100 rounded-lg text-[10px] font-bold cursor-pointer"
                                >
                                    Live Today
                                </button>
                            )}
                        </div>
                        {isPrincipal && (
                            <Link
                                to="/select-institute"
                                className="px-3.5 py-2 bg-cyan-500/20 hover:bg-cyan-500/30 rounded-2xl border border-cyan-300/30 text-cyan-100 text-xs font-bold flex items-center gap-2 transition-all"
                            >
                                <ArrowLeftRight className="w-4 h-4 text-cyan-300" />
                                <span>Change Institute</span>
                            </Link>
                        )}
                    </div>
                </div>
            </div>

            {/* Statistics Cards */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 mb-6">
                <div className="bg-white p-5 rounded-2xl shadow-sm border border-slate-200/80 flex items-center gap-4">
                    <div className="p-3.5 bg-blue-50 text-blue-700 rounded-2xl border border-blue-100">
                        <Clock className="w-6 h-6" />
                    </div>
                    <div>
                        <h4 className="text-2xl font-black text-slate-800">{activeCount}</h4>
                        <div className="text-xs text-slate-500 font-bold uppercase tracking-wider mt-0.5">Live Inside Trackers</div>
                    </div>
                </div>

                <div className="bg-white p-5 rounded-2xl shadow-sm border border-slate-200/80 flex items-center gap-4">
                    <div className="p-3.5 bg-emerald-50 text-emerald-600 rounded-2xl border border-emerald-100">
                        <CheckCircle className="w-6 h-6" />
                    </div>
                    <div>
                        <h4 className="text-2xl font-black text-slate-800">{insideCount}</h4>
                        <div className="text-xs text-slate-500 font-bold uppercase tracking-wider mt-0.5">Permitted Inside Campus</div>
                    </div>
                </div>

                <button
                    type="button"
                    onClick={() => !isHistorical && setViewFilter('completed')}
                    className="bg-white p-5 rounded-2xl shadow-sm border border-slate-200/80 flex items-center gap-4 text-left hover:border-rose-300 transition-colors cursor-pointer"
                >
                    <div className="p-3.5 bg-rose-50 text-rose-600 rounded-2xl border border-rose-100">
                        <ShieldAlert className="w-6 h-6" />
                    </div>
                    <div>
                        <h4 className="text-2xl font-black text-slate-800">{outsideCount}</h4>
                        <div className="text-xs text-slate-500 font-bold uppercase tracking-wider mt-0.5">Outside Campus / Stopped</div>
                    </div>
                </button>
            </div>

            {error && (
                <div className="flex items-center gap-3 p-4 mb-6 text-rose-800 bg-rose-50 rounded-2xl border border-rose-200">
                    <AlertCircle className="w-5 h-5 shrink-0 text-rose-600" />
                    <span className="text-sm font-semibold">{error}</span>
                </div>
            )}

            {/* Main Split Interface */}
            <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
                {/* Employee List Panel */}
                <div className="bg-white p-5 sm:p-6 rounded-3xl shadow-sm border border-slate-200/80 lg:col-span-1 flex flex-col h-[580px]">
                    <div className="mb-4">
                        <div className="flex items-center justify-between mb-3">
                            <h4 className="text-base font-bold text-slate-800 flex items-center gap-2">
                                <MapPin className="text-blue-600 w-4 h-4" />
                                Active Staff Personnel
                            </h4>
                            <button
                                onClick={() => fetchLocations(true)}
                                aria-label="Refresh locations"
                                title="Sync live coordinates"
                                className="p-1.5 text-slate-400 hover:text-blue-600 hover:bg-blue-50 rounded-lg transition-colors cursor-pointer"
                            >
                                <RefreshCw className={`w-4 h-4 ${loading && employees.length > 0 ? 'animate-spin text-blue-600' : ''}`} />
                            </button>
                        </div>

                        {/* Live Active vs Stopped / Outside toggle when on today */}
                        {!isHistorical && (
                            <>
                                <div className="flex gap-1 bg-slate-100 p-1 rounded-xl mb-2.5 text-[11px] font-bold">
                                    <button
                                        type="button"
                                        data-testid="tracking-filter-active"
                                        onClick={() => setViewFilter('active')}
                                        className={`flex-1 py-1.5 rounded-lg transition cursor-pointer ${viewFilter === 'active' ? 'bg-blue-600 text-white shadow-sm' : 'text-slate-600 hover:text-slate-900'}`}
                                    >
                                        Live Inside ({employees.length})
                                    </button>
                                    <button
                                        type="button"
                                        data-testid="tracking-filter-completed"
                                        onClick={() => setViewFilter('completed')}
                                        className={`flex-1 py-1.5 rounded-lg transition cursor-pointer ${viewFilter === 'completed' ? 'bg-blue-600 text-white shadow-sm' : 'text-slate-600 hover:text-slate-900'}`}
                                    >
                                        Stopped / Last Known ({completedEmployees.length})
                                    </button>
                                </div>
                                {viewFilter === 'active' && outsideStoppedEmployees.length > 0 && (
                                    <button
                                        type="button"
                                        data-testid="tracking-outside-banner"
                                        onClick={() => setViewFilter('completed')}
                                        className="w-full mb-2.5 px-3 py-2 rounded-xl bg-rose-50 hover:bg-rose-100/80 border border-rose-200 text-rose-800 text-[11px] font-bold flex items-center justify-between transition-colors cursor-pointer"
                                    >
                                        <span>{outsideStoppedEmployees.length} Outside Campus • Tracking Stopped</span>
                                        <span className="underline">View</span>
                                    </button>
                                )}
                            </>
                        )}

                        {/* Search Input */}
                        <div className="relative">
                            <input
                                type="text"
                                placeholder="Search by name or ID..."
                                value={searchQuery}
                                onChange={(e) => setSearchQuery(e.target.value)}
                                className="w-full pl-9 pr-4 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-xs font-semibold focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 transition-all placeholder:font-normal placeholder:text-slate-400"
                            />
                            <Search className="absolute left-3 top-3 w-3.5 h-3.5 text-slate-400" />
                        </div>
                    </div>

                    {/* Scrollable list */}
                    <div className="flex-1 overflow-y-auto space-y-2.5 pr-1 custom-scrollbar">
                        {loading && employees.length === 0 ? (
                            <div className="flex flex-col justify-center items-center py-16 h-full text-slate-400">
                                <div className="animate-spin rounded-full h-8 w-8 border-3 border-blue-600 border-t-transparent mb-3" />
                                <span className="text-xs font-semibold text-slate-600">Syncing live coordinates...</span>
                            </div>
                        ) : processedEmployees.length === 0 ? (
                            <div className="text-center py-16 text-slate-400 italic text-xs">
                                {searchQuery ? 'No staff matching filter.' : 'No active punched-in personnel.'}
                            </div>
                        ) : (
                            processedEmployees.map((emp) => {
                                const isSelected = emp.userId === selectedEmployeeId;
                                return (
                                    <button
                                        key={emp.userId}
                                        ref={el => {
                                            if (el && isSelected) {
                                                el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
                                            }
                                        }}
                                        onClick={() => handleEmployeeClick(emp)}
                                        className={`w-full text-left p-3.5 rounded-2xl transition-all duration-150 border group cursor-pointer ${
                                            isSelected
                                                ? 'bg-blue-50/95 border-blue-500 ring-2 ring-blue-500/30 shadow-md'
                                                : 'bg-slate-50 hover:bg-blue-50/50 border-slate-200/80 hover:border-blue-300'
                                        }`}
                                    >
                                        <div className="flex justify-between items-start mb-1">
                                            <div className="flex items-center gap-1.5 flex-1 min-w-0 pr-1">
                                                <h5 className={`font-bold text-xs truncate transition-colors ${
                                                    isSelected ? 'text-blue-900 font-extrabold' : 'text-slate-800 group-hover:text-blue-700'
                                                }`}>
                                                    {emp.name}
                                                </h5>
                                                {isSelected && (
                                                    <span className="shrink-0 px-1.5 py-0.2 rounded text-[9px] font-black uppercase bg-blue-600 text-white tracking-wider">
                                                        TARGET
                                                    </span>
                                                )}
                                            </div>
                                            <span className={`shrink-0 px-2 py-0.5 rounded-full text-[10px] font-extrabold uppercase border ${
                                                emp.effectiveState === 'OUTSIDE_CAMPUS'
                                                    ? 'bg-rose-50 text-rose-700 border-rose-200'
                                                    : (emp.effectiveState === 'LOCATION_UNAVAILABLE' || emp.effectiveState === 'LOCATION_STALE')
                                                        ? 'bg-amber-50 text-amber-800 border-amber-200'
                                                        : emp.effectiveState === 'INSIDE_CAMPUS'
                                                            ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                                                            : 'bg-slate-100 text-slate-700 border-slate-200'
                                            }`}>
                                                {emp.effectiveState === 'OUTSIDE_CAMPUS'
                                                    ? 'OUTSIDE CAMPUS'
                                                    : emp.effectiveState === 'LOCATION_UNAVAILABLE'
                                                        ? 'LOCATION UNAVAILABLE'
                                                        : emp.effectiveState === 'LOCATION_STALE'
                                                            ? 'LOCATION STALE'
                                                            : emp.effectiveState === 'INSIDE_CAMPUS'
                                                                ? 'INSIDE CAMPUS'
                                                                : 'TRACKING STOPPED'}
                                            </span>
                                        </div>
                                        <div className="flex justify-between items-center text-[11px] text-slate-500 font-mono mb-2">
                                            <span>ID: {emp.employeeId}</span>
                                            {emp.effectiveState === 'LOCATION_UNAVAILABLE' || emp.effectiveState === 'LOCATION_STALE' ? (
                                                <span className="text-[10px] text-amber-700 font-sans font-semibold">
                                                    {emp.effectiveState === 'LOCATION_UNAVAILABLE' ? 'No accurate live fix' : 'Awaiting fresh GPS'}
                                                </span>
                                            ) : emp.latitude != null && emp.longitude != null && (
                                                <span className="text-[10px] text-slate-400">
                                                    {emp.effectiveState === 'INSIDE_CAMPUS' ? 'Live' : 'Last Known'}: {parseFloat(emp.latitude).toFixed(4)}, {parseFloat(emp.longitude).toFixed(4)}
                                                </span>
                                            )}
                                        </div>

                                        <div className="flex justify-between items-center text-[10px] text-slate-400 font-medium pt-1 border-t border-slate-200/50">
                                            <div className="flex items-center gap-1">
                                                <Clock className="w-3 h-3" />
                                                <span className={`font-semibold ${
                                                    emp.effectiveState === 'OUTSIDE_CAMPUS'
                                                        ? 'text-rose-600 font-bold'
                                                        : (emp.effectiveState === 'LOCATION_UNAVAILABLE' || emp.effectiveState === 'LOCATION_STALE')
                                                            ? 'text-amber-700 font-bold'
                                                            : emp.effectiveState === 'INSIDE_CAMPUS'
                                                                ? 'text-emerald-700'
                                                                : 'text-slate-600'
                                                }`}>
                                                    {emp.effectiveState === 'INSIDE_CAMPUS'
                                                        ? `Updated: ${emp.lastUpdatedFormatted} (${emp.lastUpdatedText})`
                                                        : emp.effectiveState === 'LOCATION_UNAVAILABLE'
                                                            ? `LOCATION UNAVAILABLE (${emp.lastUpdatedFormatted})`
                                                            : emp.effectiveState === 'LOCATION_STALE'
                                                                ? `LOCATION STALE (${emp.lastUpdatedText})`
                                                                : emp.effectiveState === 'OUTSIDE_CAMPUS'
                                                                    ? `TRACKING STOPPED • ${emp.lastUpdatedFormatted} (${emp.lastUpdatedText})`
                                                                    : `Updated: ${emp.lastUpdatedFormatted} (${emp.lastUpdatedText})`}
                                                </span>
                                            </div>
                                            <span>
                                                In: {emp.punchInTime || 'N/A'} • {emp.trailCount || 1} pts
                                            </span>
                                        </div>
                                    </button>
                                );
                            })
                        )}
                    </div>
                </div>

                {/* Map Panel */}
                <div className="lg:col-span-2 bg-white rounded-3xl shadow-sm border border-slate-200/80 overflow-hidden h-[580px] flex flex-col">
                    <div className="px-5 py-3.5 bg-slate-50 border-b border-slate-200/80 flex items-center justify-between text-xs font-bold text-slate-700 gap-2 flex-wrap">
                        <div className="flex items-center gap-2">
                            <span className={`w-2.5 h-2.5 rounded-full ${isHistorical ? 'bg-amber-500' : 'bg-emerald-500 animate-ping'}`} />
                            <span>
                                {isHistorical
                                    ? `Historical Route Playback • ${selectedDate}`
                                    : 'Campus Area Geofence Monitor'}
                            </span>
                        </div>
                        <span className="text-[10px] text-slate-500 uppercase font-semibold">
                            {selectedEmployeeObj
                                ? `Route Selected: ${selectedEmployeeObj.name} (${activeTrailPoints.length} points)`
                                : 'All staff trails shown • Click marker or name to isolate route'}
                        </span>
                    </div>
                    <div className="flex-1 relative">
                        {loading && baseList.length === 0 ? (
                            <div className="absolute inset-0 flex items-center justify-center bg-slate-50 z-10">
                                <div className="animate-spin rounded-full h-8 w-8 border-3 border-blue-600 border-t-transparent" />
                            </div>
                        ) : (
                            <AdminMapDashboard
                                staffList={processedEmployees}
                                geofenceConfig={geofenceConfig}
                                isHistorical={isHistorical}
                                selectedEmployeeId={selectedEmployeeId}
                                selectedTrailOverride={selectedTrailHistory}
                                onSelectEmployee={(userId) => {
                                    setSelectedEmployeeId(userId);
                                    setFocusTrigger(prev => prev + 1);
                                }}
                                onClearSelection={() => {
                                    setSelectedEmployeeId(null);
                                    setSelectedTrailHistory(null);
                                }}
                                focusTrigger={focusTrigger}
                            />
                        )}
                    </div>
                </div>
            </div>

            {/* Selected Staff Movement History Timeline */}
            {selectedEmployeeObj && (
                <div data-testid="selected-staff-movement-history" className="mt-6 bg-white p-5 sm:p-6 rounded-3xl shadow-sm border border-slate-200/80">
                    <div className="flex items-center justify-between gap-3 mb-4 flex-wrap">
                        <div className="flex items-center gap-2.5">
                            <span
                                className="w-3.5 h-3.5 rounded-full inline-block"
                                style={{ backgroundColor: getStaffTrailColor(selectedEmployeeObj.userId) }}
                            />
                            <h4 className="text-base font-bold text-slate-800 flex items-center gap-2">
                                <Route className="w-4 h-4 text-blue-600" />
                                Movement History: {selectedEmployeeObj.name} ({selectedDate})
                            </h4>
                        </div>
                        <button
                            type="button"
                            onClick={() => {
                                setSelectedEmployeeId(null);
                                setSelectedTrailHistory(null);
                            }}
                            className="text-xs font-bold text-blue-600 hover:text-blue-800 cursor-pointer"
                        >
                            Show All Staff Routes
                        </button>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                        {activeTrailPoints.map((pt, idx) => (
                            <div key={`${pt.timestamp}-${idx}`} className="p-3 rounded-2xl bg-slate-50 border border-slate-200/80 text-xs">
                                <div className="flex items-center justify-between mb-1">
                                    <span className="font-extrabold uppercase text-[10px] px-2 py-0.5 rounded-full bg-blue-100 text-blue-800">
                                        {pt.pointType === 'punch_in' ? 'Punch In' : pt.pointType === 'punch_out' ? 'Punch Out' : pt.pointType === 'resume' ? 'Resumed' : `Move #${idx + 1}`}
                                    </span>
                                    <span className="text-[11px] font-semibold text-slate-600">
                                        {pt.timestamp ? new Date(pt.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '—'}
                                    </span>
                                </div>
                                <div className="font-mono text-[11px] text-slate-800 font-bold">
                                    {Number(pt.lat).toFixed(5)}, {Number(pt.lng).toFixed(5)}
                                </div>
                                <div className="text-[10px] text-slate-500 mt-0.5 flex items-center justify-between">
                                    <span>{pt.isInsideCampus ? 'Inside Campus' : 'Outside Campus'}</span>
                                    {pt.accuracy != null && <span>±{Math.round(pt.accuracy)}m</span>}
                                </div>
                            </div>
                        ))}
                    </div>
                </div>
            )}
        </Layout>
    );
};

export default LocationTracking;
