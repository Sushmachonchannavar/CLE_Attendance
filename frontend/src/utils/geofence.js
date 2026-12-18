export const DEFAULT_LAT = 16.426026;
export const DEFAULT_LNG = 74.589250;

export const CAMPUS_LAT = import.meta.env.VITE_CAMPUS_LAT
    ? parseFloat(import.meta.env.VITE_CAMPUS_LAT)
    : DEFAULT_LAT;

export const CAMPUS_LNG = import.meta.env.VITE_CAMPUS_LNG
    ? parseFloat(import.meta.env.VITE_CAMPUS_LNG)
    : DEFAULT_LNG;

export const GEOFENCE_RADIUS_METERS = 300;
export const PRIVACY_RADIUS_METERS = 500;
const GEOFENCE_SCALE = GEOFENCE_RADIUS_METERS / 600;

export const CAMPUS_GEOFENCE = [
    { lat: CAMPUS_LAT + 0.005396 * GEOFENCE_SCALE, lng: CAMPUS_LNG + 0.000000 * GEOFENCE_SCALE }, // North (~300m)
    { lat: CAMPUS_LAT + 0.004673 * GEOFENCE_SCALE, lng: CAMPUS_LNG + 0.002813 * GEOFENCE_SCALE }, // North-Northeast (~300m)
    { lat: CAMPUS_LAT + 0.002698 * GEOFENCE_SCALE, lng: CAMPUS_LNG + 0.004872 * GEOFENCE_SCALE }, // East-Northeast (~300m)
    { lat: CAMPUS_LAT + 0.000000 * GEOFENCE_SCALE, lng: CAMPUS_LNG + 0.005626 * GEOFENCE_SCALE }, // East (~300m)
    { lat: CAMPUS_LAT - 0.002698 * GEOFENCE_SCALE, lng: CAMPUS_LNG + 0.004872 * GEOFENCE_SCALE }, // East-Southeast (~300m)
    { lat: CAMPUS_LAT - 0.004673 * GEOFENCE_SCALE, lng: CAMPUS_LNG + 0.002813 * GEOFENCE_SCALE }, // South-Southeast (~300m)
    { lat: CAMPUS_LAT - 0.005396 * GEOFENCE_SCALE, lng: CAMPUS_LNG + 0.000000 * GEOFENCE_SCALE }, // South (~300m)
    { lat: CAMPUS_LAT - 0.004673 * GEOFENCE_SCALE, lng: CAMPUS_LNG - 0.002813 * GEOFENCE_SCALE }, // South-Southwest (~300m)
    { lat: CAMPUS_LAT - 0.002698 * GEOFENCE_SCALE, lng: CAMPUS_LNG - 0.004872 * GEOFENCE_SCALE }, // West-Southwest (~300m)
    { lat: CAMPUS_LAT + 0.000000 * GEOFENCE_SCALE, lng: CAMPUS_LNG - 0.005626 * GEOFENCE_SCALE }, // West (~300m)
    { lat: CAMPUS_LAT + 0.002698 * GEOFENCE_SCALE, lng: CAMPUS_LNG - 0.004872 * GEOFENCE_SCALE }, // West-Northwest (~300m)
    { lat: CAMPUS_LAT + 0.004673 * GEOFENCE_SCALE, lng: CAMPUS_LNG - 0.002813 * GEOFENCE_SCALE }  // North-Northwest (~300m)
];

export const deg2rad = (deg) => deg * (Math.PI / 180);

export const getDistanceFromLatLonInMeters = (lat1, lon1, lat2 = CAMPUS_LAT, lon2 = CAMPUS_LNG) => {
    const R = 6371;
    const dLat = deg2rad(lat2 - lat1);
    const dLon = deg2rad(lon2 - lon1);
    const a =
        Math.sin(dLat / 2) * Math.sin(dLat / 2) +
        Math.cos(deg2rad(lat1)) * Math.cos(deg2rad(lat2)) *
        Math.sin(dLon / 2) * Math.sin(dLon / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return R * c * 1000;
};

export const isPointInPolygon = (lat, lng, polygon = CAMPUS_GEOFENCE) => {
    let inside = false;
    for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
        const xi = polygon[i].lat;
        const yi = polygon[i].lng;
        const xj = polygon[j].lat;
        const yj = polygon[j].lng;

        const intersect = ((yi > lng) !== (yj > lng))
            && (lat < (xj - xi) * (lng - yi) / (yj - yi) + xi);
        if (intersect) inside = !inside;
    }
    return inside;
};

export const isInsideCampusGeofence = (lat, lng) => {
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
        return { isInside: false, distance: null };
    }
    const distance = getDistanceFromLatLonInMeters(lat, lng, CAMPUS_LAT, CAMPUS_LNG);
    const isInside = isPointInPolygon(lat, lng, CAMPUS_GEOFENCE) || Math.round(distance) <= GEOFENCE_RADIUS_METERS;
    return { isInside, distance };
};
