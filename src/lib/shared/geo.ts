export function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
	const R = 6371;
	const toR = Math.PI / 180;
	const dLat = (lat2 - lat1) * toR;
	const dLon = (lon2 - lon1) * toR;
	const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * toR) * Math.cos(lat2 * toR) * Math.sin(dLon / 2) ** 2;
	return 2 * R * Math.asin(Math.sqrt(a));
}

/** Solar elevation in degrees (NOAA approximation), for day/night icons. */
export function solarElevation(lat: number, lon: number, t: number): number {
	const d = new Date(t);
	const rad = Math.PI / 180;
	const jd = t / 86400000 + 2440587.5;
	const n = jd - 2451545.0;
	const L = (280.46 + 0.9856474 * n) % 360;
	const g = ((357.528 + 0.9856003 * n) % 360) * rad;
	const lambda = (L + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * rad;
	const eps = (23.439 - 0.0000004 * n) * rad;
	const decl = Math.asin(Math.sin(eps) * Math.sin(lambda));
	const ra = Math.atan2(Math.cos(eps) * Math.sin(lambda), Math.cos(lambda));
	const gmst = (18.697374558 + 24.06570982441908 * n) % 24;
	const ha = ((gmst * 15 + lon) * rad - ra);
	const el = Math.asin(Math.sin(lat * rad) * Math.sin(decl) + Math.cos(lat * rad) * Math.cos(decl) * Math.cos(ha));
	void d;
	return el / rad;
}
