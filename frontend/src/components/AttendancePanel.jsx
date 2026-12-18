import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
    MapPin,
    CheckCircle,
    XCircle,
    Navigation,
    Clock,
    Shield,
    ShieldCheck,
    AlertTriangle,
    KeyRound,
    RefreshCw,
    Radio
} from 'lucide-react';
import { MapContainer, TileLayer, Marker, Popup, Polyline, Polygon, useMap } from 'react-leaflet';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import api from '../utils/api';
import { formatSavedPunchTimeIST } from '../utils/date';
import {
    CAMPUS_LAT,
    CAMPUS_LNG,
    CAMPUS_GEOFENCE,
    GEOFENCE_RADIUS_METERS,
    PRIVACY_RADIUS_METERS,
    getDistanceFromLatLonInMeters,
    isInsideCampusGeofence
} from '../utils/geofence';
import { useAuth } from '../context/AuthContext';

// Fix for default marker icons in Leaflet with Vite
import markerIcon from 'leaflet/dist/images/marker-icon.png';
import markerShadow from 'leaflet/dist/images/marker-shadow.png';
import markerIcon2x from 'leaflet/dist/images/marker-icon-2x.png';

delete L.Icon.Default.prototype._getIconUrl;
L.Icon.Default.mergeOptions({
    iconUrl: markerIcon,
    iconRetinaUrl: markerIcon2x,
    shadowUrl: markerShadow,
});

// Custom Icons for different states
const greenIcon = new L.Icon({
    iconUrl: 'https://raw.githubusercontent.com/pointhi/leaflet-color-markers/master/img/marker-icon-2x-green.png',
    shadowUrl: markerShadow,
    iconSize: [25, 41],
    iconAnchor: [12, 41],
    popupAnchor: [1, -34],
    shadowSize: [41, 41]
});

const redIcon = new L.Icon({
    iconUrl: 'https://raw.githubusercontent.com/pointhi/leaflet-color-markers/master/img/marker-icon-2x-red.png',
    shadowUrl: markerShadow,
    iconSize: [25, 41],
    iconAnchor: [12, 41],
    popupAnchor: [1, -34],
    shadowSize: [41, 41]
});

const blueIcon = new L.Icon({
    iconUrl: 'https://raw.githubusercontent.com/pointhi/leaflet-color-markers/master/img/marker-icon-2x-blue.png',
    shadowUrl: markerShadow,
    iconSize: [25, 41],
    iconAnchor: [12, 41],
    popupAnchor: [1, -34],
    shadowSize: [41, 41]
});

// Helper component to recenter map
const RecenterMap = ({ coords }) => {
    const map = useMap();
    useEffect(() => {
        if (coords) map.setView([coords.lat, coords.lng], 16);
    }, [coords, map]);
    return null;
};

const generateRequestId = () => {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return crypto.randomUUID();
    }
    return `punch-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
};

const DUTY_START_HOUR = 9;   // 9:00 AM
const LATE_THRESHOLD_MINUTE = 20; // After 9:20 AM is late

const AttendancePanel = () => {
    const { user } = useAuth();
    const userRole = (user?.role || '').toString().toLowerCase().trim();
    const isAdmin = userRole === 'admin' || userRole === 'administrator';

    const manualPunchInProgressRef = useRef(false);
    const [status, setStatus] = useState(null);
    const [location, setLocation] = useState(null);
    const [distance, setDistance] = useState(null);
    const [error, setError] = useState('');
    const [loading, setLoading] = useState(false);
    const [msg, setMsg] = useState('');

    // Secure OTP states
    const [showOtpModal, setShowOtpModal] = useState(false);
    const [otpInput, setOtpInput] = useState('');
    const [otpErrorText, setOtpErrorText] = useState('');
    const [sendingOtp, setSendingOtp] = useState(false);
    const [isLocating, setIsLocating] = useState(false);

    const locationTimestampRef = useRef(0);
    const MAX_GPS_ACCURACY_METERS = 100;

    const applyLocationFix = useCallback((position) => {
        const { latitude, longitude, accuracy } = position.coords;
        const cleanAcc = accuracy !== undefined && accuracy !== null && Number.isFinite(Number(accuracy)) ? Number(accuracy) : 0;
        locationTimestampRef.current = Date.now();
        setLocation({ lat: latitude, lng: longitude, accuracy: cleanAcc });
        const dist = getDistanceFromLatLonInMeters(latitude, longitude, CAMPUS_LAT, CAMPUS_LNG);
        setDistance(dist);
        if (cleanAcc > MAX_GPS_ACCURACY_METERS) {
            setError(`Inaccurate GPS signal (±${Math.round(cleanAcc)}m). Move outdoors or enable High Accuracy device GPS instead of Wi-Fi/network location.`);
        } else {
            setError('');
        }
        setIsLocating(false);
    }, []);

    const getFreshCoordinates = useCallback((highAccuracy = true) => {
        return new Promise((resolve, reject) => {
            if (!navigator.geolocation) {
                reject(new Error('Geolocation is not supported by this browser.'));
                return;
            }
            navigator.geolocation.getCurrentPosition(
                (pos) => {
                    applyLocationFix(pos);
                    resolve({
                        lat: pos.coords.latitude,
                        lng: pos.coords.longitude,
                        accuracy: pos.coords.accuracy || 0
                    });
                },
                (err) => {
                    if (highAccuracy && err.code !== 1) {
                        navigator.geolocation.getCurrentPosition(
                            (fallbackPos) => {
                                applyLocationFix(fallbackPos);
                                resolve({
                                    lat: fallbackPos.coords.latitude,
                                    lng: fallbackPos.coords.longitude,
                                    accuracy: fallbackPos.coords.accuracy || 0
                                });
                            },
                            (fallbackErr) => reject(fallbackErr),
                            { enableHighAccuracy: false, timeout: 20000, maximumAge: 0 }
                        );
                        return;
                    }
                    reject(err);
                },
                { enableHighAccuracy: highAccuracy, timeout: highAccuracy ? 10000 : 20000, maximumAge: 0 }
            );
        });
    }, [applyLocationFix]);

    const acquireLocation = useCallback((highAccuracy = true) => {
        if (!navigator.geolocation) {
            setError('Geolocation is not supported by this browser.');
            setIsLocating(false);
            return;
        }

        setIsLocating(true);
        navigator.geolocation.getCurrentPosition(
            (pos) => {
                applyLocationFix(pos);
            },
            (err) => {
                console.warn(`[Geolocation] Attempt with highAccuracy=${highAccuracy} failed:`, err.message);
                // If high-accuracy satellite GPS timed out or was unavailable, retry with network/Wi-Fi geolocation
                if (highAccuracy && err.code !== 1) {
                    console.log('[Geolocation] Retrying with standard network accuracy...');
                    acquireLocation(false);
                    return;
                }

                setIsLocating(false);
                let errMsg = 'Unable to retrieve your location.';
                const isEmbed = /FBAN|FBAV|Instagram|WhatsApp|Line|Snapchat/i.test(navigator.userAgent || '');
                if (err.code === 1) {
                    errMsg = isEmbed
                        ? 'Location blocked in in-app browser. Tap the ⋮ menu in the top corner and choose "Open in Chrome" or "Open in Browser".'
                        : 'Location permission denied. Click the 🔒 lock icon in the address bar and select "Allow" for location.';
                    if (localStorage.getItem('token')) {
                        api.post('/security/client-event', {
                            eventType: 'GPS_PERMISSION_DENIED',
                            reason: 'Staff denied browser GPS permission on attendance check.',
                            context: 'AttendancePanel'
                        }).catch(() => {});
                    }
                } else if (err.code === 2) {
                    errMsg = 'Location position unavailable. Ensure GPS/Location is enabled in device settings and try moving near a window.';
                    if (localStorage.getItem('token')) {
                        api.post('/security/client-event', {
                            eventType: 'GPS_UNAVAILABLE',
                            reason: 'GPS signal unavailable during attendance location check.',
                            context: 'AttendancePanel'
                        }).catch(() => {});
                    }
                } else if (err.code === 3) {
                    errMsg = 'Location request timed out. Tap "Sync GPS Coordinate Lock" below to retry.';
                }
                setError(errMsg);
            },
            {
                enableHighAccuracy: highAccuracy,
                timeout: highAccuracy ? 10000 : 20000,
                maximumAge: 0
            }
        );
    }, [applyLocationFix]);

    const applyAttendanceState = useCallback((record, punchedOutOverride = null, emitEvent = true, verifiedFix = null) => {
        const hasPunchIn = Boolean(record);
        const hasPunchOut = punchedOutOverride !== null
            ? Boolean(punchedOutOverride)
            : Boolean(record && (record.punch_out_time || record.punch_out_utc));

        setStatus({
            punchedIn: hasPunchIn,
            punchedOut: hasPunchOut,
            record: record || null
        });

        if (emitEvent) {
            window.dispatchEvent(new CustomEvent('punch-status-change', {
                detail: {
                    punchedIn: hasPunchIn && !hasPunchOut,
                    punchedOut: hasPunchOut,
                    ...(verifiedFix || {})
                }
            }));
        }
    }, []);

    const fetchStatus = useCallback(async ({ emitEvent = true } = {}) => {
        try {
            const res = await api.get('/attendance/status');
            const serverRecord = res.data?.record || null;
            const serverPunchedOut = Boolean(
                res.data?.punchedOut ||
                (serverRecord && (serverRecord.punch_out_time || serverRecord.punch_out_utc))
            );
            applyAttendanceState(serverRecord, serverPunchedOut, emitEvent);
            return { punchedIn: Boolean(serverRecord), punchedOut: serverPunchedOut, record: serverRecord };
        } catch (err) {
            console.error("Failed to fetch status", err);
            return null;
        }
    }, [applyAttendanceState]);

    useEffect(() => {
        if (isAdmin) return;
        let active = true;
        fetchStatus().then((st) => {
            // Only request an initial GPS fix if shift is not already finalized (never keep continuous watchPosition open here)
            if (active && (!st || !st.punchedOut)) {
                acquireLocation(true);
            }
        });

        const handleLiveTrackerFix = (e) => {
            const d = e.detail;
            if (!d || !Number.isFinite(d.lat) || !Number.isFinite(d.lng)) return;
            locationTimestampRef.current = d.timestamp || Date.now();
            setLocation({ lat: d.lat, lng: d.lng, accuracy: d.accuracy || 0 });
            setDistance(getDistanceFromLatLonInMeters(d.lat, d.lng, CAMPUS_LAT, CAMPUS_LNG));
            setError('');
            setIsLocating(false);
        };

        window.addEventListener('cle:live-location-fix', handleLiveTrackerFix);
        return () => {
            active = false;
            window.removeEventListener('cle:live-location-fix', handleLiveTrackerFix);
        };
    }, [isAdmin, fetchStatus, acquireLocation]);

    useEffect(() => {
        const handlePunchStatusSync = (e) => {
            const detail = e.detail || {};
            if (detail.punchedOut && detail.record) {
                applyAttendanceState(detail.record, true, false);
                setMsg(detail.message || 'Campus boundary exit detected. Automatic Punch-Out recorded.');
                setError('');
                fetchStatus({ emitEvent: false });
            } else if (detail.punchedOut) {
                fetchStatus({ emitEvent: false });
            }
        };
        window.addEventListener('punch-status-change', handlePunchStatusSync);
        return () => window.removeEventListener('punch-status-change', handlePunchStatusSync);
    }, [applyAttendanceState, fetchStatus]);

    const triggerManualLocation = () => {
        setError('');
        setMsg('Syncing GPS coordinates with satellite and network providers...');
        acquireLocation(true);
    };

    const handlePunch = async () => {
        if (
            loading ||
            manualPunchInProgressRef.current ||
            status?.punchedOut ||
            status?.record?.punch_out_time ||
            status?.record?.punch_out_utc
        ) {
            return;
        }
        if (!location) {
            setError('Location not available. Please wait for GPS.');
            return;
        }

        manualPunchInProgressRef.current = true;
        setLoading(true);
        setError('');
        setMsg('');

        try {
            const freshLoc = await getFreshCoordinates(true);
            if (Number.isFinite(Number(freshLoc.accuracy)) && Number(freshLoc.accuracy) > MAX_GPS_ACCURACY_METERS) {
                setError(`Inaccurate GPS (±${Math.round(freshLoc.accuracy)}m). Enable precise device GPS before punching in.`);
                return;
            }
            if (!status?.punchedIn && !isInsideCampusGeofence(freshLoc.lat, freshLoc.lng).isInside) {
                setError('Punch-in rejected: current fresh GPS reading is outside the campus boundary.');
                return;
            }
            const res = await api.post('/attendance/punch', {
                lat: freshLoc.lat,
                lng: freshLoc.lng,
                accuracy: freshLoc.accuracy,
                timestamp: new Date().toISOString(),
                requestId: generateRequestId()
            });
            setMsg(res.data.message);
            if (res.data?.record) {
                applyAttendanceState(res.data.record, null, true, freshLoc);
            } else {
                await fetchStatus();
            }
        } catch (err) {
            console.error("Punch failed", err);
            if (err.response?.status === 409 && err.response?.data?.record) {
                applyAttendanceState(err.response.data.record, true);
            }
            setError(err.response?.data?.error || 'Punch failed. Check your geofence status.');
        } finally {
            manualPunchInProgressRef.current = false;
            setLoading(false);
        }
    };

    const handleRequestOTP = async () => {
        if (!location) {
            setError('Location not available. Please wait for GPS lock.');
            return;
        }

        const phone = user?.phone;
        if (!phone) {
            setError('No registered mobile number found for this account.');
            return;
        }
        setSendingOtp(true);
        setError('');
        setMsg('');
        setOtpErrorText('');
        setOtpInput('');

        try {
            const freshLoc = await getFreshCoordinates(true);
            if (Number.isFinite(Number(freshLoc.accuracy)) && Number(freshLoc.accuracy) > MAX_GPS_ACCURACY_METERS) {
                setError(`Inaccurate GPS (±${Math.round(freshLoc.accuracy)}m). Enable precise device GPS before requesting punch-in OTP.`);
                setSendingOtp(false);
                return;
            }
            if (!isInsideCampusGeofence(freshLoc.lat, freshLoc.lng).isInside) {
                setError('Cannot authorize Punch-In: fresh GPS reading is outside the campus circular geofence.');
                setSendingOtp(false);
                return;
            }
            await api.post('/attendance/send-otp', { phone });
            setShowOtpModal(true);
        } catch (err) {
            console.error("Failed to request OTP:", err);
            setError(err.response?.data?.error || 'Failed to request OTP code. Please check server logs.');
        } finally {
            setSendingOtp(false);
        }
    };

    const handleVerifyAndPunchIn = async (e) => {
        e.preventDefault();
        if (!otpInput || otpInput.length !== 6) {
            setOtpErrorText('Please enter a valid 6-digit OTP.');
            return;
        }

        setLoading(true);
        setOtpErrorText('');

        const phone = user?.phone;

        try {
            const freshLoc = await getFreshCoordinates(true);
            if (Number.isFinite(Number(freshLoc.accuracy)) && Number(freshLoc.accuracy) > MAX_GPS_ACCURACY_METERS) {
                setOtpErrorText(`Inaccurate GPS (±${Math.round(freshLoc.accuracy)}m). Move to an open area for a precise GPS fix.`);
                setLoading(false);
                return;
            }
            if (!isInsideCampusGeofence(freshLoc.lat, freshLoc.lng).isInside) {
                setOtpErrorText('Punch-In blocked: your current fresh GPS position is outside the campus circular geofence.');
                setLoading(false);
                return;
            }
            const res = await api.post('/attendance/verify-otp', {
                phone,
                otp: otpInput,
                lat: freshLoc.lat,
                lng: freshLoc.lng,
                accuracy: freshLoc.accuracy,
                timestamp: new Date().toISOString(),
                requestId: generateRequestId()
            });

            if (res.data.success) {
                setMsg(res.data.message || 'Punched In successfully!');
                setShowOtpModal(false);
                if (res.data.punchRecord) {
                    applyAttendanceState(res.data.punchRecord, false, true, freshLoc);
                } else {
                    fetchStatus();
                }
            } else {
                setOtpErrorText(res.data.error || 'Verification failed.');
            }
        } catch (err) {
            console.error("OTP Punch-in failed:", err);
            setOtpErrorText(err.response?.data?.error || 'Verification failed. Please try again.');
        } finally {
            setLoading(false);
        }
    };

    if (!status) return (
        <div className="flex flex-col items-center justify-center p-12 bg-white rounded-3xl border border-slate-200/80 shadow-sm">
            <div className="animate-spin rounded-full h-9 w-9 border-3 border-blue-600 border-t-transparent mb-4" />
            <p className="text-slate-600 font-semibold text-sm">Connecting to attendance service...</p>
        </div>
    );

    const isAccuracyAcceptable = location !== null && (!Number.isFinite(Number(location.accuracy)) || Number(location.accuracy) <= MAX_GPS_ACCURACY_METERS);
    const isInside = location !== null && isAccuracyAcceptable && isInsideCampusGeofence(location.lat, location.lng).isInside;
    const isNearby = distance !== null && Math.round(distance) <= PRIVACY_RADIUS_METERS;

    const getPunchStatus = () => {
        if (!status?.record?.punch_in_time) return null;
        if (status?.record?.is_late !== undefined && status?.record?.is_late !== null) {
            return status.record.is_late
                ? { label: 'Late Punch', class: 'text-amber-700 bg-amber-50 border-amber-200' }
                : { label: 'On Time', class: 'text-emerald-700 bg-emerald-50 border-emerald-200' };
        }
        const [time, period] = status.record.punch_in_time.split(' ');
        const [hour, minute] = time.split(':').map(Number);

        let h = hour;
        const upperPeriod = (period || '').toUpperCase();
        if (upperPeriod === 'PM' && h !== 12) h += 12;
        if (upperPeriod === 'AM' && h === 12) h = 0;

        if (h > DUTY_START_HOUR || (h === DUTY_START_HOUR && minute > LATE_THRESHOLD_MINUTE)) {
            return { label: 'Late Punch', class: 'text-amber-700 bg-amber-50 border-amber-200' };
        }
        return { label: 'On Time', class: 'text-emerald-700 bg-emerald-50 border-emerald-200' };
    };

    const punchInStatus = getPunchStatus();

    // Determine current step index for the visual workflow ribbon (0 to 5)
    // 0: Location Check, 1: Location Verified, 2: Punch In, 3: Attendance Active, 4: Location Tracking, 5: Punch Out
    const getCurrentStep = () => {
        if (status.punchedOut) return 5;
        if (status.punchedIn) return 3; // active duty & tracking
        if (isInside) return 2; // ready to punch in
        if (location) return 1; // location obtained
        return 0; // checking location
    };
    const currentStep = getCurrentStep();

    const steps = [
        'Location Check',
        'Location Verified',
        'Punch In',
        'Attendance Active',
        'Location Tracking',
        'Punch Out'
    ];

    if (isAdmin) {
        return null;
    }

    return (
        <div className="p-6 sm:p-8 bg-white rounded-3xl shadow-sm border border-slate-200/80 overflow-hidden relative">
            {/* Header / Institutional Badge */}
            <div className="flex flex-col sm:flex-row sm:items-center justify-between pb-6 mb-6 border-b border-slate-100 gap-4">
                <div className="flex items-center gap-3.5">
                    <div className="w-12 h-12 rounded-2xl bg-blue-50 text-blue-600 flex items-center justify-center border border-blue-100 shadow-sm flex-shrink-0">
                        <MapPin className="w-6 h-6" />
                    </div>
                    <div>
                        <div className="flex items-center gap-2 flex-wrap">
                            <h3 className="text-xl font-bold text-slate-800 tracking-tight">CLE Campus Attendance Portal</h3>
                            <span className="px-2 py-0.5 rounded-md text-[10px] font-bold bg-blue-100 text-blue-700 border border-blue-200">{GEOFENCE_RADIUS_METERS}m Geofence</span>
                        </div>
                        <p className="text-xs text-slate-500 font-medium mt-0.5">High-Precision Geofenced Punching & Live Verification</p>
                    </div>
                </div>

                {/* Real-time GPS Pulse Indicator */}
                <div className="flex items-center gap-2 px-3.5 py-1.5 rounded-full bg-slate-50 border border-slate-200 self-start sm:self-auto">
                    <span className="flex h-2.5 w-2.5 relative">
                        <span className={`animate-ping absolute inline-flex h-full w-full rounded-full ${location ? 'bg-emerald-400' : isLocating ? 'bg-amber-400' : 'bg-rose-400'} opacity-75`} />
                        <span className={`relative inline-flex rounded-full h-2.5 w-2.5 ${location ? 'bg-emerald-500' : isLocating ? 'bg-amber-500' : 'bg-rose-500'}`} />
                    </span>
                    <span className="text-[11px] font-bold text-slate-600 uppercase tracking-wider">
                        {location ? 'GPS Locked & Active' : isLocating ? 'Acquiring GPS Signal...' : 'GPS Inactive'}
                    </span>
                </div>
            </div>

            {/* Attendance Step / Status Design Ribbon */}
            <div className="mb-8 bg-slate-50/80 p-4 rounded-2xl border border-slate-150">
                <div className="flex items-center justify-between mb-2">
                    <span className="text-[11px] font-extrabold uppercase tracking-wider text-slate-500">Attendance Verification Flow</span>
                    <span className="text-[11px] font-bold text-blue-600">Step {currentStep + 1} of 6</span>
                </div>
                <div className="grid grid-cols-3 sm:grid-cols-6 gap-2">
                    {steps.map((label, idx) => {
                        const isDone = idx < currentStep;
                        const isCurrent = idx === currentStep;
                        return (
                            <div
                                key={label}
                                className={`flex flex-col items-center text-center p-2 rounded-xl transition-all duration-200 ${isCurrent
                                    ? 'bg-blue-600 text-white shadow-md shadow-blue-600/20 font-bold'
                                    : isDone
                                        ? 'bg-emerald-50 text-emerald-700 border border-emerald-200 font-semibold'
                                        : 'bg-white text-slate-400 border border-slate-200/60 font-medium'
                                    }`}
                            >
                                <span className="text-[10px] uppercase tracking-tighter line-clamp-1">{label}</span>
                            </div>
                        );
                    })}
                </div>
            </div>

            {/* Status & Map Grid */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 mb-8">
                {/* Left Card: Shift Status & Metrics */}
                <div className="flex flex-col justify-between p-6 rounded-2xl border border-slate-200/80 bg-gradient-to-br from-slate-50 to-white shadow-sm space-y-5">
                    <div>
                        <div className="flex items-center justify-between mb-3">
                            <span className="text-xs font-bold text-slate-400 uppercase tracking-wider">Daily Attendance State</span>
                            {status.punchedIn && punchInStatus && (
                                <span className={`px-2.5 py-1 rounded-full text-xs font-bold uppercase border ${punchInStatus.class}`}>
                                    {punchInStatus.label}
                                </span>
                            )}
                        </div>
                        <div className="flex items-center gap-3">
                            <h4 className={`text-2xl sm:text-3xl font-black ${status.punchedOut ? 'text-slate-700' : status.punchedIn ? 'text-emerald-600' : 'text-slate-600'
                                }`}>
                                {status.punchedOut ? 'Shift Completed' : status.punchedIn ? 'Active On-Duty' : 'Not Punched In'}
                            </h4>
                        </div>
                        {status.record && (
                            <div className="mt-4 p-3 bg-slate-100/70 rounded-xl border border-slate-200/60 text-xs font-medium text-slate-700 space-y-1">
                                <p className="flex justify-between">
                                    <span className="text-slate-500">Punch-In:</span>
                                    <strong className="text-slate-800">{formatSavedPunchTimeIST(status.record, 'punch_in') || '—'}</strong>
                                </p>
                                <p className="flex justify-between">
                                    <span className="text-slate-500">Punch-Out:</span>
                                    <strong className="text-slate-800">{formatSavedPunchTimeIST(status.record, 'punch_out') || 'In Progress'}</strong>
                                </p>
                            </div>
                        )}
                    </div>

                    {/* Geofence & Duty Hour Information */}
                    <div className="space-y-3 pt-2">
                        <div className="flex items-center justify-between p-3 rounded-xl bg-white border border-slate-200/80 text-xs">
                            <span className="font-semibold text-slate-600 flex items-center gap-1.5">
                                <Radio className="w-4 h-4 text-blue-500" />
                                Geofence Status:
                            </span>
                            <span className={`font-bold px-2.5 py-0.5 rounded-full uppercase text-[10px] ${!isAccuracyAcceptable && location
                                ? 'bg-amber-100 text-amber-800 border border-amber-200'
                                : isInside
                                    ? 'bg-emerald-100 text-emerald-800 border border-emerald-200'
                                    : 'bg-rose-100 text-rose-800 border border-rose-200'
                                }`}>
                                {!location ? 'Location Unavailable' : !isAccuracyAcceptable ? `Location Inaccurate (±${Math.round(location.accuracy)}m)` : isInside ? 'Inside Campus' : 'Outside Campus'}
                            </span>
                        </div>

                        {distance !== null && (
                            <div className="flex items-center justify-between p-3 rounded-xl bg-white border border-slate-200/80 text-xs">
                                <span className="font-semibold text-slate-600">Distance to Campus Center:</span>
                                <span className="font-mono font-bold text-slate-800">{Math.round(distance)} meters</span>
                            </div>
                        )}

                        <div className="flex items-center justify-between p-3 rounded-xl bg-white border border-slate-200/80 text-xs">
                            <span className="font-semibold text-slate-600 flex items-center gap-1.5">
                                <ShieldCheck className="w-4 h-4 text-blue-500" />
                                Geofence Perimeter:
                            </span>
                            <span className="font-bold text-slate-800">{GEOFENCE_RADIUS_METERS} meters</span>
                        </div>

                        <div className="flex items-center justify-between p-3 rounded-xl bg-white border border-slate-200/80 text-xs">
                            <span className="font-semibold text-slate-600 flex items-center gap-1.5">
                                <Clock className="w-4 h-4 text-slate-400" />
                                Official Duty Window:
                            </span>
                            <span className="font-bold text-slate-700">Any Time (Campus Geofence)</span>
                        </div>
                    </div>
                </div>

                {/* Right Card: Interactive Visual Geofence Map */}
                <div className={`p-4 rounded-2xl border ${isInside ? 'bg-blue-50/50 border-blue-200' : 'bg-rose-50/40 border-rose-200'} flex flex-col justify-between`}>
                    <div className="flex justify-between items-center mb-2 px-1">
                        <span className="text-xs font-bold text-slate-700 uppercase tracking-wide flex items-center gap-1.5">
                            <MapPin className="w-4 h-4 text-blue-600" />
                            Campus Geofence Area
                        </span>
                        {location && (
                            <span className={`px-2 py-0.5 rounded-md font-mono text-[10px] ${isInside
                                ? 'bg-slate-900 text-emerald-400'
                                : 'bg-slate-800 text-amber-300'
                                }`}>
                                {location.lat.toFixed(5)}, {location.lng.toFixed(5)}
                            </span>
                        )}
                    </div>

                    <div className="h-64 sm:h-72 rounded-2xl overflow-hidden border border-slate-200 shadow-inner relative z-10">
                        {location && isNearby ? (
                            <MapContainer
                                center={[location.lat, location.lng]}
                                zoom={16}
                                style={{ height: '100%', width: '100%' }}
                                scrollWheelZoom={false}
                            >
                                <TileLayer
                                    attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
                                    url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
                                />
                                <RecenterMap coords={location} />

                                {/* Campus Geofence Polygon */}
                                <Polygon
                                    positions={CAMPUS_GEOFENCE.map(p => [p.lat, p.lng])}
                                    pathOptions={{ color: '#1d4ed8', fillColor: '#3b82f6', fillOpacity: 0.15, weight: 2.5 }}
                                />
                                <Marker position={[CAMPUS_LAT, CAMPUS_LNG]} icon={blueIcon}>
                                    <Popup>CLE Society Campus Center</Popup>
                                </Marker>

                                {/* Live Location Trace */}
                                <Marker position={[location.lat, location.lng]}>
                                    <Popup>
                                        You are here <br />
                                        {isInside ? 'Inside Campus' : `${Math.round(distance)}m Away`}
                                    </Popup>
                                </Marker>

                                {/* Punch In Marker */}
                                {status.record?.location_lat && (
                                    <Marker position={[status.record.location_lat, status.record.location_lng]} icon={greenIcon}>
                                        <Popup>Punched In at {status.record.punch_in_time}</Popup>
                                    </Marker>
                                )}

                                {/* Punch Out Marker */}
                                {status.record?.location_lat_out && (
                                    <Marker position={[status.record.location_lat_out, status.record.location_lng_out]} icon={redIcon}>
                                        <Popup>Punched Out at {status.record.punch_out_time}</Popup>
                                    </Marker>
                                )}

                                {/* Trace Polyline if Punched Out */}
                                {status.record?.location_lat && status.record?.location_lat_out && (
                                    <Polyline
                                        positions={[
                                            [status.record.location_lat, status.record.location_lng],
                                            [status.record.location_lat_out, status.record.location_lng_out]
                                        ]}
                                        pathOptions={{ color: '#f59e0b', dashArray: '6, 10', weight: 3 }}
                                    />
                                )}
                            </MapContainer>
                        ) : location ? (
                            <div className="w-full h-full bg-slate-100 flex items-center justify-center flex-col p-6 text-center">
                                <MapPin className="w-10 h-10 text-blue-600 mb-2" />
                                <p className="text-sm font-bold text-slate-800 uppercase tracking-tight">
                                    Location Verified • Outside Campus
                                </p>
                                <p className="text-xs text-slate-600 mt-1 font-medium max-w-xs leading-relaxed">
                                    Coordinates: <span className="font-mono font-bold text-slate-800">{location.lat.toFixed(5)}, {location.lng.toFixed(5)}</span>
                                </p>
                                <p className="text-xs text-slate-500 mt-1 max-w-xs">
                                    Distance to campus: <strong className="text-slate-700">{distance >= 1000 ? `${(distance / 1000).toFixed(1)} km` : `${Math.round(distance)} meters`}</strong>. Live campus map activates when within {PRIVACY_RADIUS_METERS}m of the institutional perimeter.
                                </p>
                            </div>
                        ) : (
                            <div className="w-full h-full bg-slate-100 flex items-center justify-center flex-col p-6 text-center">
                                <Navigation className="w-10 h-10 text-slate-400 animate-pulse mb-3" />
                                <p className="text-sm font-bold text-slate-700 uppercase tracking-tight">
                                    {isLocating ? 'Acquiring GPS Signal...' : 'Waiting for Location Access'}
                                </p>
                                <p className="text-xs text-slate-500 mt-2 italic max-w-xs leading-relaxed">
                                    {isLocating
                                        ? 'Contacting device GPS satellites and network towers...'
                                        : 'Please ensure location permission is allowed in your browser, or tap "Sync GPS Coordinate Lock" below.'}
                                </p>
                            </div>
                        )}
                    </div>

                    {location && isNearby && !isInside && (
                        <p className="mt-2.5 text-xs text-rose-700 font-semibold bg-white p-2.5 rounded-xl border border-rose-200 flex items-center gap-1.5">
                            <AlertTriangle className="w-4 h-4 shrink-0 text-rose-500" />
                            <span>Campus Alert: You are {Math.round(distance)}m from the campus perimeter.</span>
                        </p>
                    )}
                </div>
            </div>

            {/* Notification Messages */}
            {msg && (
                <div className="flex items-center gap-3 p-4 mb-6 text-emerald-800 bg-emerald-50 rounded-2xl border border-emerald-200 animate-in fade-in">
                    <CheckCircle className="w-5 h-5 shrink-0 text-emerald-600" />
                    <span className="text-sm font-semibold">{msg}</span>
                </div>
            )}

            {error && (
                <div className="flex items-center gap-3 p-4 mb-6 text-rose-800 bg-rose-50 rounded-2xl border border-rose-200 animate-in fade-in">
                    <XCircle className="w-5 h-5 shrink-0 text-rose-600" />
                    <span className="text-sm font-semibold">{error}</span>
                </div>
            )}

            {/* Main Punch Action Button */}
            {!status.punchedOut && (
                <div className="relative">
                    <button
                        onClick={status.punchedIn ? handlePunch : handleRequestOTP}
                        disabled={loading || sendingOtp || !location || !isInside}
                        className={`w-full py-4.5 px-6 rounded-2xl font-black text-lg tracking-wide shadow-xl transition-all duration-200 active:scale-[0.99] disabled:grayscale disabled:opacity-50 disabled:cursor-not-allowed ${status.punchedIn
                            ? 'bg-gradient-to-r from-rose-600 via-rose-700 to-red-800 text-white shadow-rose-600/30 hover:shadow-rose-600/40'
                            : 'bg-gradient-to-r from-blue-700 via-blue-600 to-indigo-700 text-white shadow-blue-600/30 hover:shadow-blue-600/40'
                            }`}
                    >
                        <div className="flex items-center justify-center gap-3">
                            {(loading || sendingOtp) && <RefreshCw className="w-5 h-5 animate-spin" />}
                            <span>
                                {sendingOtp
                                    ? 'Sending OTP...'
                                    : loading
                                        ? 'Transmitting punch...'
                                        : status.punchedIn
                                            ? 'Punch Out (End Shift)'
                                            : 'Punch In (Verify & Begin)'}
                            </span>
                        </div>
                    </button>
                    {!isInside && location && (
                        <p className="text-center text-xs text-rose-600 font-bold uppercase tracking-tight mt-2 flex items-center justify-center gap-1">
                            <AlertTriangle className="w-3.5 h-3.5" />
                            Geofence Enforcement Active: Must be located inside campus boundary
                        </p>
                    )}
                    {!location && (
                        <p className="text-center text-xs text-amber-600 font-bold uppercase tracking-tight mt-2 flex items-center justify-center gap-1">
                            <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                            Acquiring GPS location... Please ensure Location is allowed in your browser
                        </p>
                    )}
                </div>
            )}

            {status.punchedOut && (
                <div className="p-6 text-center bg-slate-50 rounded-2xl border border-slate-200">
                    <CheckCircle className="w-8 h-8 text-emerald-500 mx-auto mb-2" />
                    <p className="text-slate-800 font-bold text-base">Today's Attendance Finalized</p>
                    <p className="text-slate-500 text-xs mt-1">Your punch-in and punch-out records have been recorded.</p>
                </div>
            )}

            {/* Sync Utilities */}
            <div className="mt-6 flex flex-col sm:flex-row gap-3">
                <button
                    onClick={triggerManualLocation}
                    className="flex-1 py-2.5 px-4 bg-slate-100 hover:bg-slate-200 text-xs font-bold text-slate-700 uppercase tracking-wider rounded-xl transition-colors border border-slate-200 flex items-center justify-center gap-2"
                >
                    <Navigation className="w-4 h-4" />
                    Sync GPS Coordinate Lock
                </button>
                <button
                    onClick={fetchStatus}
                    className="flex-1 py-2.5 px-4 bg-slate-100 hover:bg-slate-200 text-xs font-bold text-slate-700 uppercase tracking-wider rounded-xl transition-colors border border-slate-200 flex items-center justify-center gap-2"
                >
                    <RefreshCw className="w-4 h-4" />
                    Refresh Shift Status
                </button>
            </div>

            {/* Privacy & Security Province */}
            <div className="mt-8 pt-6 border-t border-slate-100">
                <div className="flex items-center gap-2 mb-3 text-blue-700">
                    <Shield className="w-5 h-5" />
                    <h4 className="text-xs font-extrabold uppercase tracking-wider">Institutional Privacy & Security Guarantee</h4>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                    <div className="p-3.5 bg-blue-50/60 rounded-xl border border-blue-100 text-blue-900 leading-relaxed font-medium">
                        <strong>Campus-Bound Tracing Only:</strong> Location tracking operates strictly during approved shift hours and verifies presence exclusively within the authorized campus perimeter.
                    </div>
                    <div className="p-3.5 bg-slate-50 rounded-xl border border-slate-200 text-slate-700 leading-relaxed font-medium">
                        <strong>Zero-Access Privacy Sandbox:</strong> This system does not access private device storage, camera, microphone, or external contacts.
                    </div>
                </div>
            </div>

            {/* Secure OTP Verification Modal */}
            {showOtpModal && (
                <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
                    <div
                        className="absolute inset-0 bg-slate-950/70 backdrop-blur-sm animate-in fade-in duration-200"
                        onClick={() => !loading && setShowOtpModal(false)}
                    />

                    <div className="relative bg-white rounded-3xl shadow-2xl w-full max-w-sm p-6 sm:p-7 border border-slate-100 z-10 animate-in zoom-in-95 duration-200">
                        <div className="text-center mb-6">
                            <div className="w-12 h-12 bg-blue-50 text-blue-600 rounded-2xl flex items-center justify-center mx-auto mb-3">
                                <KeyRound className="w-6 h-6" />
                            </div>
                            <h3 className="text-xl font-bold text-slate-800">Verify Punch-In Authorization</h3>
                            <p className="text-slate-500 text-xs mt-1 leading-relaxed">
                                Enter the 6-digit OTP sent to registered number <br />
                                <strong className="text-slate-700">+91 {user?.phone || 'N/A'}</strong>
                            </p>
                        </div>



                        <form onSubmit={handleVerifyAndPunchIn} className="space-y-4">
                            <div>
                                <input
                                    type="text"
                                    inputMode="numeric"
                                    maxLength={6}
                                    className={`w-full px-4 py-3.5 bg-slate-50 border ${otpErrorText ? 'border-rose-400 ring-2 ring-rose-400/20' : 'border-slate-200 focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500'
                                        } rounded-2xl text-center text-2xl font-black tracking-[0.5rem] text-slate-900 focus:outline-none transition-all`}
                                    value={otpInput}
                                    onChange={(e) => {
                                        setOtpInput(e.target.value.replace(/\D/g, '').slice(0, 6));
                                        setOtpErrorText('');
                                    }}
                                    placeholder="------"
                                    required
                                    autoFocus
                                    disabled={loading}
                                />
                                {otpErrorText && (
                                    <p className="mt-2 text-xs text-rose-600 font-bold flex items-center justify-center gap-1">
                                        <XCircle className="w-3.5 h-3.5" />
                                        <span>{otpErrorText}</span>
                                    </p>
                                )}
                            </div>

                            <button
                                type="submit"
                                disabled={loading || otpInput.length !== 6}
                                className="w-full py-3.5 bg-gradient-to-r from-blue-700 to-blue-600 hover:from-blue-800 hover:to-blue-700 text-white rounded-xl font-bold text-sm uppercase tracking-wider shadow-lg shadow-blue-600/30 transition-all duration-200 active:scale-[0.98] disabled:opacity-50 flex items-center justify-center gap-2"
                            >
                                {loading ? (
                                    <>
                                        <RefreshCw className="w-4 h-4 animate-spin" />
                                        <span>Authorizing...</span>
                                    </>
                                ) : (
                                    <span>Verify & Punch In</span>
                                )}
                            </button>

                            <div className="text-center pt-2">
                                <button
                                    type="button"
                                    onClick={handleRequestOTP}
                                    disabled={loading}
                                    className="text-xs text-blue-600 hover:text-blue-800 font-bold hover:underline"
                                >
                                    Resend Verification Code
                                </button>
                            </div>
                        </form>
                    </div>
                </div>
            )}
        </div>
    );
};

export default AttendancePanel;
