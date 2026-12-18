import React, { useState, useEffect, useRef, useMemo } from 'react';
import { MapContainer, TileLayer, Marker, Popup, Polygon, Polyline, useMap } from 'react-leaflet';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { Maximize2, Users, Compass, Clock, MapPin, CheckCircle, ShieldAlert, Navigation, X } from 'lucide-react';
import {
    CAMPUS_LAT as FALLBACK_CAMPUS_LAT,
    CAMPUS_LNG as FALLBACK_CAMPUS_LNG,
    GEOFENCE_RADIUS_METERS as FALLBACK_RADIUS_METERS,
    CAMPUS_GEOFENCE as FALLBACK_POLYGON,
    getDistanceFromLatLonInMeters
} from '../utils/geofence';

// Distinct high-contrast color palette per staff member so trails and badges are distinguishable
const STAFF_COLORS = [
    '#2563eb', // blue
    '#7c3aed', // violet
    '#0d9488', // teal
    '#db2777', // pink
    '#ea580c', // orange
    '#059669', // emerald
    '#4f46e5', // indigo
    '#b91c1c'  // crimson
];

export const getStaffTrailColor = (userId) => {
    const idx = Math.abs(Number(userId) || 0) % STAFF_COLORS.length;
    return STAFF_COLORS[idx];
};

// Calculate spiderfy radial positions around a center point (in meters)
function getSpiderfyPositions(centerLat, centerLng, count) {
    const radiusMeters = count === 2 ? 16 : Math.min(32, 14 + count * 3.5);
    const positions = [];

    for (let i = 0; i < count; i++) {
        const angle = (2 * Math.PI * i) / count - Math.PI / 2;
        const dLat = (radiusMeters / 111320) * Math.sin(angle);
        const dLng =
            (radiusMeters / (111320 * Math.cos((centerLat * Math.PI) / 180))) *
            Math.cos(angle);
        positions.push([centerLat + dLat, centerLng + dLng]);
    }
    return positions;
}

// Custom staff DivIcon
const createCustomStaffIcon = (staff, isSelected, isSpiderfied = false) => {
    const isInside = staff.isInsideCampus;
    const isLive = Boolean(staff.isTracking && isInside);
    const staffColor = getStaffTrailColor(staff.userId);
    const bgColor = isLive ? 'bg-emerald-600' : (!isInside ? 'bg-rose-600' : 'bg-slate-600');
    const initials = (staff.name || 'S')
        .split(' ')
        .map(n => n[0])
        .slice(0, 2)
        .join('')
        .toUpperCase();
    const firstName = (staff.name || 'Staff').split(' ')[0];

    const containerStyle = isSelected
        ? 'scale-110 z-[1000]'
        : 'hover:scale-105 transition-transform';

    const ringStyle = isSelected
        ? 'ring-4 ring-amber-400 ring-offset-2 ring-offset-white shadow-2xl shadow-amber-500/80'
        : 'shadow-lg border-2 border-white';

    const selectedPing = isSelected
        ? `<span class="absolute -top-1.5 -right-1.5 flex h-3.5 w-3.5">
             <span class="animate-ping absolute inline-flex h-full w-full rounded-full bg-amber-400 opacity-75"></span>
             <span class="relative inline-flex rounded-full h-3.5 w-3.5 bg-amber-500 border border-white"></span>
           </span>`
        : `<span class="absolute -bottom-0.5 -right-0.5 w-3 h-3 rounded-full border-2 border-white shadow-sm" style="background-color:${staffColor};"></span>`;

    const spiderBadge = isSpiderfied
        ? `<span class="absolute -bottom-1 -left-1 px-1 bg-slate-900 text-[8px] text-white rounded font-mono">loc</span>`
        : '';

    return L.divIcon({
        className: 'custom-staff-icon bg-transparent border-0',
        html: `
            <div class="relative flex flex-col items-center cursor-pointer ${containerStyle}" data-staff-marker="${staff.userId}">
                ${selectedPing}
                <div class="w-9 h-9 ${bgColor} text-white rounded-2xl flex items-center justify-center ${ringStyle} relative">
                    <span class="font-black text-xs tracking-tight">${initials}</span>
                    ${spiderBadge}
                </div>
                <div class="mt-1 px-1.5 py-0.5 rounded-md text-[10px] font-bold whitespace-nowrap shadow-sm border border-slate-200/80 ${
                    isSelected
                        ? 'bg-amber-400 text-slate-950 font-black ring-1 ring-amber-500 shadow-md'
                        : 'bg-white/95 text-slate-800'
                }">
                    ${firstName}
                </div>
            </div>
        `,
        iconSize: [44, 52],
        iconAnchor: [22, 26],
        popupAnchor: [0, -26]
    });
};

// Start (Punch-In) origin pin for a staff member's movement route
const createStartPinIcon = (color) => {
    return L.divIcon({
        className: 'custom-start-pin bg-transparent border-0',
        html: `
            <div class="flex flex-col items-center">
                <div class="px-1.5 py-0.5 rounded-full text-[9px] font-black text-white shadow-md border border-white whitespace-nowrap" style="background-color:${color};">
                    START
                </div>
                <div class="w-2.5 h-2.5 rounded-full border-2 border-white shadow mt-0.5" style="background-color:${color};"></div>
            </div>
        `,
        iconSize: [44, 30],
        iconAnchor: [22, 25],
        popupAnchor: [0, -24]
    });
};

// Intermediate GPS waypoint dot along the movement trail
const createWaypointIcon = (color) => {
    return L.divIcon({
        className: 'custom-waypoint-pin bg-transparent border-0',
        html: `<div class="w-3 h-3 rounded-full border-2 border-white shadow-sm" style="background-color:${color};"></div>`,
        iconSize: [12, 12],
        iconAnchor: [6, 6],
        popupAnchor: [0, -8]
    });
};

// Custom cluster DivIcon
const createClusterIcon = (count, hasOutside, isExpanded) => {
    const gradient = hasOutside
        ? 'from-amber-600 to-rose-600'
        : 'from-blue-600 to-indigo-700';

    return L.divIcon({
        className: 'custom-cluster-icon bg-transparent border-0',
        html: `
            <div class="relative flex flex-col items-center cursor-pointer group transition-transform hover:scale-110">
                <div class="w-11 h-11 bg-gradient-to-tr ${gradient} text-white rounded-2xl flex flex-col items-center justify-center border-2 border-white shadow-xl ring-2 ring-indigo-400/40">
                    <span class="text-xs font-black tracking-tight leading-none">${count}</span>
                    <span class="text-[9px] font-bold uppercase tracking-tighter opacity-90 leading-none mt-0.5">STAFF</span>
                </div>
                <div class="mt-1 px-2 py-0.5 rounded-full text-[9px] font-extrabold whitespace-nowrap shadow-md bg-slate-900 text-white border border-slate-700">
                    ${isExpanded ? 'Collapse' : 'Tap to Expand'}
                </div>
            </div>
        `,
        iconSize: [52, 54],
        iconAnchor: [26, 27],
        popupAnchor: [0, -28]
    });
};

// Center anchor icon for spiderfied cluster
const createCenterAnchorIcon = () => {
    return L.divIcon({
        className: 'custom-anchor-icon bg-transparent border-0',
        html: `
            <div class="w-3.5 h-3.5 bg-slate-900 border-2 border-white rounded-full shadow-md flex items-center justify-center cursor-pointer hover:scale-125 transition-transform" title="Click to collapse group">
                <div class="w-1.5 h-1.5 bg-amber-400 rounded-full animate-ping"></div>
            </div>
        `,
        iconSize: [14, 14],
        iconAnchor: [7, 7],
        popupAnchor: [0, -10]
    });
};

// Campus center landmark icon
const campusCenterIcon = L.divIcon({
    className: 'custom-campus-center bg-transparent border-0',
    html: `
        <div class="relative flex flex-col items-center">
            <div class="w-8 h-8 bg-blue-900 border-2 border-white rounded-xl shadow-lg flex items-center justify-center text-white ring-2 ring-blue-500/40">
                <svg class="w-4 h-4 text-amber-400" fill="currentColor" viewBox="0 0 24 24">
                    <path d="M12 2L2 7l10 5 10-5-10-5zm0 8.5l-8-4 8-4 8 4-8 4zm0 3.5l-10-5v6l10 5 10-5v-6l-10 5z"/>
                </svg>
            </div>
            <div class="mt-0.5 px-1.5 py-0.5 rounded text-[9px] font-black bg-blue-950 text-amber-300 border border-blue-700 shadow whitespace-nowrap">
                CAMPUS CENTER
            </div>
        </div>
    `,
    iconSize: [80, 48],
    iconAnchor: [40, 20],
    popupAnchor: [0, -20]
});

const defaultGeofenceBounds = L.latLngBounds(FALLBACK_POLYGON.map(p => [p.lat, p.lng]));

// Tile configuration - Defaulting to free OpenStreetMap without API key requirements
const MAP_TILE_URL = import.meta.env.VITE_MAP_TILE_URL || 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png';
const MAP_ATTRIBUTION = import.meta.env.VITE_MAP_ATTRIBUTION || '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';

// Map controller to handle initial framing and user selection without reset-jitter on polling
const MapController = ({ selectedStaff, focusTrigger, onResetReady, geofenceBounds }) => {
    const map = useMap();
    const initializedRef = useRef(false);

    // Initial mount: fit campus geofence bounds with clean margin
    useEffect(() => {
        if (!initializedRef.current && map) {
            map.fitBounds(geofenceBounds, { padding: [35, 35], maxZoom: 17 });
            initializedRef.current = true;
        }
    }, [map, geofenceBounds]);

    // Provide reset view callback to parent
    useEffect(() => {
        if (onResetReady && map) {
            onResetReady(() => {
                map.fitBounds(geofenceBounds, { padding: [35, 35], maxZoom: 17 });
            });
        }
    }, [map, onResetReady, geofenceBounds]);

    // Fly to selected staff ONLY when user initiates a selection
    useEffect(() => {
        if (!selectedStaff || !map) return;
        const lat = parseFloat(selectedStaff.latitude);
        const lng = parseFloat(selectedStaff.longitude);
        if (!isNaN(lat) && !isNaN(lng)) {
            map.flyTo([lat, lng], 18, {
                duration: 1.2,
                easeLinearity: 0.25
            });
        }
    }, [selectedStaff?.userId, focusTrigger, map]);

    return null;
};

const AdminMapDashboard = ({
    staffList = [],
    geofenceConfig = null,
    isHistorical = false,
    selectedEmployeeId = null,
    selectedTrailOverride = null,
    onSelectEmployee = () => {},
    onClearSelection = () => {},
    focusTrigger = 0
}) => {
    const campusLat = Number.isFinite(Number(geofenceConfig?.lat)) ? Number(geofenceConfig.lat) : FALLBACK_CAMPUS_LAT;
    const campusLng = Number.isFinite(Number(geofenceConfig?.lng)) ? Number(geofenceConfig.lng) : FALLBACK_CAMPUS_LNG;
    const radiusMeters = Number.isFinite(Number(geofenceConfig?.radiusMeters)) ? Number(geofenceConfig.radiusMeters) : FALLBACK_RADIUS_METERS;
    const activePolygon = Array.isArray(geofenceConfig?.polygon) && geofenceConfig.polygon.length >= 3
        ? geofenceConfig.polygon
        : FALLBACK_POLYGON;
    const activeBounds = useMemo(
        () => L.latLngBounds(activePolygon.map(p => [p.lat, p.lng])) || defaultGeofenceBounds,
        [activePolygon]
    );
    const defaultCenter = useMemo(() => [campusLat, campusLng], [campusLat, campusLng]);

    const [expandedClusterIds, setExpandedClusterIds] = useState(new Set());
    const resetViewRef = useRef(null);
    const markerRefs = useRef({});

    // Never place markers inside campus for GPS-unavailable, stale, or inaccurate live devices
    const unverifiedStaffCount = useMemo(() => {
        if (isHistorical) return 0;
        return (staffList || []).filter(s => {
            const st = s.effectiveState || s.locationState;
            return st === 'LOCATION_UNAVAILABLE' || st === 'LOCATION_STALE' || (s.isTracking && s.stale);
        }).length;
    }, [staffList, isHistorical]);

    // Filter valid coordinates (excluding stale/unavailable live trackers)
    const validStaff = useMemo(() => {
        return (staffList || []).filter(s => {
            if (!isHistorical) {
                const st = s.effectiveState || s.locationState;
                if (st === 'LOCATION_UNAVAILABLE' || st === 'LOCATION_STALE' || (s.isTracking && s.stale)) {
                    return false;
                }
            }
            const lat = parseFloat(s.latitude);
            const lng = parseFloat(s.longitude);
            return !isNaN(lat) && !isNaN(lng) && !(lat === 0 && lng === 0);
        });
    }, [staffList, isHistorical]);

    // Identify selected staff record
    const selectedStaff = useMemo(() => {
        return validStaff.find(s => s.userId === selectedEmployeeId);
    }, [validStaff, selectedEmployeeId]);

    // Cluster detection: group staff within 10 meters of each other
    const clusters = useMemo(() => {
        const result = [];
        const visited = new Set();
        const CLUSTER_THRESHOLD_METERS = 10;

        for (let i = 0; i < validStaff.length; i++) {
            const current = validStaff[i];
            if (visited.has(current.userId)) continue;

            const group = [current];
            visited.add(current.userId);
            const lat1 = parseFloat(current.latitude);
            const lng1 = parseFloat(current.longitude);

            for (let j = i + 1; j < validStaff.length; j++) {
                const other = validStaff[j];
                if (visited.has(other.userId)) continue;

                const lat2 = parseFloat(other.latitude);
                const lng2 = parseFloat(other.longitude);
                const dist = getDistanceFromLatLonInMeters(lat1, lng1, lat2, lng2);

                if (dist <= CLUSTER_THRESHOLD_METERS) {
                    group.push(other);
                    visited.add(other.userId);
                }
            }

            const avgLat = group.reduce((sum, s) => sum + parseFloat(s.latitude), 0) / group.length;
            const avgLng = group.reduce((sum, s) => sum + parseFloat(s.longitude), 0) / group.length;
            const clusterId = `cluster-${group.map(s => s.userId).sort().join('-')}`;

            result.push({
                id: clusterId,
                center: [avgLat, avgLng],
                members: group,
                count: group.length,
                hasOutside: group.some(s => !s.isInsideCampus)
            });
        }

        return result;
    }, [validStaff]);

    // Automatically expand cluster if selected employee belongs to a cluster
    useEffect(() => {
        if (selectedEmployeeId) {
            for (const cluster of clusters) {
                if (cluster.count > 1 && cluster.members.some(m => m.userId === selectedEmployeeId)) {
                    setExpandedClusterIds(prev => {
                        if (prev.has(cluster.id)) return prev;
                        const next = new Set(prev);
                        next.add(cluster.id);
                        return next;
                    });
                    break;
                }
            }
        }
    }, [selectedEmployeeId, clusters]);

    // Auto-open popup on selected staff marker
    useEffect(() => {
        if (selectedEmployeeId && markerRefs.current[selectedEmployeeId]) {
            const timer = setTimeout(() => {
                const marker = markerRefs.current[selectedEmployeeId];
                if (marker && marker.openPopup) {
                    marker.openPopup();
                }
            }, 300);
            return () => clearTimeout(timer);
        }
    }, [selectedEmployeeId, focusTrigger, expandedClusterIds]);

    const toggleCluster = (clusterId) => {
        setExpandedClusterIds(prev => {
            const next = new Set(prev);
            if (next.has(clusterId)) {
                next.delete(clusterId);
            } else {
                next.add(clusterId);
            }
            return next;
        });
    };

    // Trails to display: if a staff member is selected, show ONLY their route; otherwise show all staff routes
    const visibleTrails = useMemo(() => {
        if (selectedEmployeeId) {
            const target = validStaff.find(s => s.userId === selectedEmployeeId);
            const rawTrail = (selectedTrailOverride && selectedTrailOverride.length > 0)
                ? selectedTrailOverride
                : (target?.trail || []);
            if (rawTrail.length === 0 && target) {
                return [{
                    userId: target.userId,
                    name: target.name,
                    color: getStaffTrailColor(target.userId),
                    points: [{
                        lat: parseFloat(target.latitude),
                        lng: parseFloat(target.longitude),
                        pointType: 'punch_in',
                        timestamp: target.timestamp
                    }]
                }];
            }
            return rawTrail.length > 0 ? [{
                userId: selectedEmployeeId,
                name: target?.name || 'Staff',
                color: getStaffTrailColor(selectedEmployeeId),
                points: rawTrail
            }] : [];
        }

        return validStaff
            .map(s => ({
                userId: s.userId,
                name: s.name,
                color: getStaffTrailColor(s.userId),
                points: Array.isArray(s.trail) ? s.trail : []
            }))
            .filter(t => t.points.length >= 2);
    }, [validStaff, selectedEmployeeId, selectedTrailOverride]);

    const renderPopupContent = (staff, isSpiderfied = false) => {
        const lat = parseFloat(staff.latitude);
        const lng = parseFloat(staff.longitude);
        const lastUpdatedFormatted = staff.timestamp
            ? new Date(staff.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
            : 'N/A';

        return (
            <Popup className="rounded-2xl overflow-hidden shadow-xl border border-slate-200">
                <div className="p-1 min-w-[235px] text-xs">
                    {/* Header */}
                    <div className="font-bold text-sm border-b border-slate-100 pb-2 mb-2 flex items-center justify-between gap-2">
                        <span className="text-slate-900 font-extrabold">{staff.name}</span>
                        <span className="text-[10px] text-slate-500 font-mono bg-slate-100 px-1.5 py-0.5 rounded">
                            ID: {staff.employeeId}
                        </span>
                    </div>

                    {/* Details list */}
                    <div className="space-y-1.5 text-slate-600">
                        <div className="flex items-center justify-between">
                            <span className="font-semibold text-slate-400">Tracking Status:</span>
                            <span className={`font-black uppercase text-[10px] px-2 py-0.5 rounded-full border ${
                                staff.isTracking && staff.isInsideCampus
                                    ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                                    : 'bg-rose-50 text-rose-700 border-rose-200'
                            }`}>
                                {staff.isTracking && staff.isInsideCampus ? 'LIVE TRACKING ACTIVE' : 'TRACKING STOPPED'}
                            </span>
                        </div>

                        <div className="flex items-center justify-between">
                            <span className="font-semibold text-slate-400">Campus Status:</span>
                            <span className={`font-black uppercase text-[10px] px-2 py-0.5 rounded-full border ${
                                staff.isInsideCampus
                                    ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                                    : 'bg-rose-50 text-rose-700 border-rose-200'
                            }`}>
                                {staff.isInsideCampus ? 'INSIDE CAMPUS' : 'OUTSIDE CAMPUS'}
                            </span>
                        </div>

                        <div className="flex items-center justify-between">
                            <span className="font-semibold text-slate-400">Location Type:</span>
                            <span className={`font-bold text-[10px] uppercase px-2 py-0.5 rounded-full border ${
                                staff.isTracking && staff.isInsideCampus
                                    ? 'bg-blue-50 text-blue-700 border-blue-200'
                                    : 'bg-amber-50 text-amber-700 border-amber-200'
                            }`}>
                                {staff.isTracking && staff.isInsideCampus ? 'Current Live Location' : 'Last Known Location'}
                            </span>
                        </div>

                        <div className="flex items-center justify-between">
                            <span className="font-semibold text-slate-400">Punch-In / Out:</span>
                            <span className="font-medium text-slate-800">
                                {staff.punchInTime || 'N/A'}{staff.punchOutTime ? ` → ${staff.punchOutTime}` : ''}
                            </span>
                        </div>

                        <div className="flex items-center justify-between">
                            <span className="font-semibold text-slate-400">Last Updated:</span>
                            <span className={`font-medium ${staff.isTracking && staff.stale ? 'text-amber-600 font-bold' : 'text-slate-800'}`}>
                                {lastUpdatedFormatted} ({staff.lastUpdatedText || 'just now'})
                            </span>
                        </div>

                        <div className="flex items-center justify-between">
                            <span className="font-semibold text-slate-400">Route Points:</span>
                            <span className="font-bold text-blue-700">
                                {staff.trailCount || (staff.trail ? staff.trail.length : 1)} fix{(staff.trailCount || 1) === 1 ? '' : 'es'}
                                {staff.movedFromPunchInMeters > 0 ? ` (${staff.movedFromPunchInMeters}m from start)` : ''}
                            </span>
                        </div>

                        {staff.accuracy !== null && staff.accuracy !== undefined && (
                            <div className="flex items-center justify-between">
                                <span className="font-semibold text-slate-400">GPS Accuracy:</span>
                                <span className={`font-mono ${Number(staff.accuracy) > 80 ? 'text-amber-600 font-bold' : 'text-slate-800'}`}>
                                    ±{Math.round(staff.accuracy)}m{Number(staff.accuracy) > 80 ? ' (Coarse Wi-Fi/Cell)' : ''}
                                </span>
                            </div>
                        )}

                        <div className="flex items-center justify-between">
                            <span className="font-semibold text-slate-400">Distance from Campus:</span>
                            <span className="font-mono font-bold text-slate-800">
                                {staff.distanceFromCampusMeters != null
                                    ? staff.distanceFromCampusMeters
                                    : Math.round(getDistanceFromLatLonInMeters(lat, lng, campusLat, campusLng))}m / {radiusMeters}m
                            </span>
                        </div>

                        {/* Coordinates Footer */}
                        <div className="pt-2 mt-2 border-t border-slate-100 text-[10px] font-mono text-slate-400 flex flex-col gap-0.5">
                            <div className="flex justify-between">
                                <span>{staff.isTracking && staff.isInsideCampus ? 'Current Latitude:' : 'Last Known Latitude:'}</span>
                                <span className="text-slate-700 font-bold">{lat.toFixed(5)}</span>
                            </div>
                            <div className="flex justify-between">
                                <span>{staff.isTracking && staff.isInsideCampus ? 'Current Longitude:' : 'Last Known Longitude:'}</span>
                                <span className="text-slate-700 font-bold">{lng.toFixed(5)}</span>
                            </div>
                            {staff.punchInLatitude != null && staff.punchInLongitude != null && (
                                <div className="flex justify-between text-slate-400">
                                    <span>Punch-In Origin:</span>
                                    <span>{Number(staff.punchInLatitude).toFixed(5)}, {Number(staff.punchInLongitude).toFixed(5)}</span>
                                </div>
                            )}
                            {isSpiderfied && (
                                <div className="text-amber-600 font-sans font-semibold text-[10px] mt-0.5">
                                    * Spiderfied layout (co-located staff)
                                </div>
                            )}
                        </div>
                    </div>
                </div>
            </Popup>
        );
    };

    return (
        <div className="flex-1 relative z-0 h-full w-full">
            {/* Floating Quick Action Overlay */}
            <div className="absolute top-4 right-4 z-[400] flex flex-col gap-2 pointer-events-auto">
                {unverifiedStaffCount > 0 && (
                    <div
                        data-testid="map-unverified-gps-badge"
                        className="px-3 py-1.5 bg-amber-50/95 text-amber-800 text-[11px] font-bold rounded-xl shadow-md border border-amber-300 backdrop-blur-sm flex items-center gap-1.5"
                    >
                        <ShieldAlert className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                        <span>{unverifiedStaffCount} Location Stale / Unavailable</span>
                    </div>
                )}
                <button
                    onClick={() => {
                        if (resetViewRef.current) resetViewRef.current();
                    }}
                    title="Fit whole campus geofence"
                    className="px-3 py-2 bg-white/95 hover:bg-white text-slate-700 hover:text-blue-700 text-xs font-bold rounded-xl shadow-lg border border-slate-200/90 backdrop-blur-sm flex items-center gap-1.5 transition-all active:scale-95 cursor-pointer"
                >
                    <Maximize2 className="w-3.5 h-3.5 text-blue-600" />
                    <span>Campus View</span>
                </button>
                {selectedEmployeeId && (
                    <button
                        type="button"
                        data-testid="clear-staff-selection-btn"
                        onClick={onClearSelection}
                        className="px-3 py-2 bg-amber-400 hover:bg-amber-500 text-slate-950 text-xs font-bold rounded-xl shadow-lg border border-amber-500/80 flex items-center gap-1.5 transition-all active:scale-95 cursor-pointer"
                    >
                        <X className="w-3.5 h-3.5" />
                        <span>Show All Routes</span>
                    </button>
                )}
            </div>

            <MapContainer
                center={defaultCenter}
                zoom={16}
                minZoom={11}
                maxZoom={20}
                scrollWheelZoom={true}
                touchZoom={true}
                doubleClickZoom={true}
                zoomControl={true}
                className="w-full h-full z-0"
                style={{ minHeight: '480px' }}
            >
                <TileLayer
                    url={MAP_TILE_URL}
                    attribution={MAP_ATTRIBUTION}
                    maxZoom={20}
                />

                <MapController
                    selectedStaff={selectedStaff}
                    focusTrigger={focusTrigger}
                    geofenceBounds={activeBounds}
                    onResetReady={(fn) => {
                        resetViewRef.current = fn;
                    }}
                />

                {/* Campus Geofence Perimeter Polygon */}
                <Polygon
                    positions={activePolygon.map(p => [p.lat, p.lng])}
                    pathOptions={{
                        color: '#1e40af',
                        fillColor: '#3b82f6',
                        fillOpacity: 0.15,
                        weight: 2.5
                    }}
                />

                {/* Campus Center Landmark Marker */}
                <Marker position={[campusLat, campusLng]} icon={campusCenterIcon}>
                    <Popup className="rounded-2xl">
                        <div className="p-1 text-xs">
                            <h5 className="font-extrabold text-slate-900 text-sm">CLE Society Campus Center</h5>
                            <p className="text-slate-500 mt-1">Institutional Geofence Origin (Radius {radiusMeters}m)</p>
                            <p className="text-[10px] font-mono text-slate-400 mt-1">
                                {campusLat.toFixed(6)}, {campusLng.toFixed(6)}
                            </p>
                        </div>
                    </Popup>
                </Marker>

                {/* Render Staff Movement Trail Polylines & Waypoints */}
                {visibleTrails.map((trailItem) => {
                    const positions = trailItem.points.map((pt) => [pt.lat, pt.lng]);
                    const isFocused = selectedEmployeeId === trailItem.userId;

                    return (
                        <React.Fragment key={`trail-${trailItem.userId}`}>
                            {positions.length >= 2 && (
                                <Polyline
                                    positions={positions}
                                    pathOptions={{
                                        color: trailItem.color,
                                        weight: isFocused ? 5 : 3.5,
                                        opacity: isFocused ? 0.92 : 0.72
                                    }}
                                />
                            )}

                            {/* Show punch-in START pin and intermediate waypoints when a trail has movement */}
                            {trailItem.points.length >= 2 && (
                                <Marker
                                    position={positions[0]}
                                    icon={createStartPinIcon(trailItem.color)}
                                >
                                    <Popup>
                                        <div className="text-xs">
                                            <div className="font-bold text-slate-900">{trailItem.name} • Punch-In Origin</div>
                                            <div className="text-slate-500 mt-0.5">
                                                {trailItem.points[0].timestamp
                                                    ? new Date(trailItem.points[0].timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
                                                    : ''}
                                            </div>
                                            <div className="font-mono text-[10px] text-slate-600 mt-0.5">
                                                {trailItem.points[0].lat.toFixed(5)}, {trailItem.points[0].lng.toFixed(5)}
                                            </div>
                                        </div>
                                    </Popup>
                                </Marker>
                            )}

                            {isFocused && trailItem.points.slice(1, -1).map((pt, idx) => (
                                <Marker
                                    key={`wp-${trailItem.userId}-${idx}`}
                                    position={[pt.lat, pt.lng]}
                                    icon={createWaypointIcon(trailItem.color)}
                                >
                                    <Popup>
                                        <div className="text-xs">
                                            <div className="font-bold text-slate-900">Waypoint #{idx + 2}</div>
                                            <div className="text-slate-500">
                                                {pt.timestamp ? new Date(pt.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : ''}
                                            </div>
                                            <div className="font-mono text-[10px] text-slate-600">
                                                {pt.lat.toFixed(5)}, {pt.lng.toFixed(5)}
                                            </div>
                                        </div>
                                    </Popup>
                                </Marker>
                            ))}
                        </React.Fragment>
                    );
                })}

                {/* Render Staff Clusters / Markers */}
                {clusters.map((cluster) => {
                    // Single staff member at this location
                    if (cluster.count === 1) {
                        const staff = cluster.members[0];
                        const lat = parseFloat(staff.latitude);
                        const lng = parseFloat(staff.longitude);
                        const isSelected = staff.userId === selectedEmployeeId;

                        return (
                            <Marker
                                key={staff.userId}
                                ref={el => {
                                    if (el) markerRefs.current[staff.userId] = el;
                                }}
                                position={[lat, lng]}
                                icon={createCustomStaffIcon(staff, isSelected, false)}
                                zIndexOffset={isSelected ? 1000 : 0}
                                eventHandlers={{
                                    click: () => onSelectEmployee(staff.userId)
                                }}
                            >
                                {renderPopupContent(staff, false)}
                            </Marker>
                        );
                    }

                    // Multiple staff members at this location
                    const isExpanded = expandedClusterIds.has(cluster.id);

                    if (!isExpanded) {
                        // Collapsed Cluster Marker
                        return (
                            <Marker
                                key={cluster.id}
                                position={cluster.center}
                                icon={createClusterIcon(cluster.count, cluster.hasOutside, false)}
                                eventHandlers={{
                                    click: () => toggleCluster(cluster.id)
                                }}
                            >
                                <Popup className="rounded-2xl">
                                    <div className="p-1 min-w-[210px] text-xs">
                                        <div className="font-extrabold text-slate-900 pb-1.5 mb-1.5 border-b border-slate-100 flex items-center justify-between">
                                            <span>Staff Cluster</span>
                                            <span className="text-[10px] bg-indigo-50 text-indigo-700 px-2 py-0.5 rounded-full font-bold">
                                                {cluster.count} Personnel
                                            </span>
                                        </div>
                                        <p className="text-[11px] text-slate-500 mb-2">
                                            Multiple staff members co-located at this point:
                                        </p>
                                        <div className="space-y-1 mb-2 max-h-36 overflow-y-auto">
                                            {cluster.members.map((m) => (
                                                <button
                                                    key={m.userId}
                                                    onClick={() => {
                                                        toggleCluster(cluster.id);
                                                        onSelectEmployee(m.userId);
                                                    }}
                                                    className="w-full text-left px-2 py-1.5 bg-slate-50 hover:bg-blue-50 rounded-xl text-slate-700 hover:text-blue-700 text-xs font-semibold flex items-center justify-between transition-colors cursor-pointer"
                                                >
                                                    <span>{m.name}</span>
                                                    <span className={`text-[9px] uppercase font-bold ${
                                                        m.isInsideCampus ? 'text-emerald-600' : 'text-rose-600'
                                                    }`}>
                                                        {m.isInsideCampus ? 'Inside' : 'Outside'}
                                                    </span>
                                                </button>
                                            ))}
                                        </div>
                                        <button
                                            onClick={() => toggleCluster(cluster.id)}
                                            className="w-full py-1.5 bg-blue-600 hover:bg-blue-700 text-white rounded-xl text-xs font-bold text-center transition-colors cursor-pointer"
                                        >
                                            Spiderfy / Separate Markers
                                        </button>
                                    </div>
                                </Popup>
                            </Marker>
                        );
                    }

                    // Expanded (Spiderfied) Cluster
                    const spiderPositions = getSpiderfyPositions(
                        cluster.center[0],
                        cluster.center[1],
                        cluster.count
                    );

                    return (
                        <React.Fragment key={cluster.id}>
                            {/* Physical center anchor dot */}
                            <Marker
                                position={cluster.center}
                                icon={createCenterAnchorIcon()}
                                eventHandlers={{
                                    click: () => toggleCluster(cluster.id)
                                }}
                            >
                                <Popup className="rounded-2xl">
                                    <div className="p-1 text-xs">
                                        <div className="font-bold text-slate-800">Cluster Origin Point</div>
                                        <p className="text-slate-500 text-[11px] mt-0.5">
                                            {cluster.count} staff members are physically at this coordinate.
                                        </p>
                                        <button
                                            onClick={() => toggleCluster(cluster.id)}
                                            className="mt-2 w-full py-1 bg-slate-800 hover:bg-slate-900 text-white rounded-lg text-[10px] font-bold"
                                        >
                                            Collapse Spiderfy
                                        </button>
                                    </div>
                                </Popup>
                            </Marker>

                            {/* Render spider legs and offset markers */}
                            {cluster.members.map((staff, idx) => {
                                const visualPos = spiderPositions[idx];
                                const isSelected = staff.userId === selectedEmployeeId;

                                return (
                                    <React.Fragment key={staff.userId}>
                                        {/* Connecting spider leg polyline */}
                                        <Polyline
                                            positions={[cluster.center, visualPos]}
                                            pathOptions={{
                                                color: isSelected ? '#d97706' : '#64748b',
                                                weight: isSelected ? 2.5 : 1.75,
                                                dashArray: '4, 4',
                                                opacity: 0.85
                                            }}
                                        />

                                        {/* Individual spiderfied marker */}
                                        <Marker
                                            ref={el => {
                                                if (el) markerRefs.current[staff.userId] = el;
                                            }}
                                            position={visualPos}
                                            icon={createCustomStaffIcon(staff, isSelected, true)}
                                            zIndexOffset={isSelected ? 1000 : 0}
                                            eventHandlers={{
                                                click: () => onSelectEmployee(staff.userId)
                                            }}
                                        >
                                            {renderPopupContent(staff, true)}
                                        </Marker>
                                    </React.Fragment>
                                );
                            })}
                        </React.Fragment>
                    );
                })}
            </MapContainer>
        </div>
    );
};

export default AdminMapDashboard;
