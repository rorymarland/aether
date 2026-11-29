// Catalogue of deterministic and ensemble models Aether knows about.
//
// `prior` is a multiplier on a baseline error: below 1 means we expect the model to be better
// than average before we have any verification data. Priors are deliberately mild; once real
// verification samples arrive they take over (see blend/skill.ts).
//
// `family` groups models that share dynamics or initial conditions (e.g. UKV is nested in the
// UKMO global model). Correlated models carry less independent information, so the blender
// shares weight within a family rather than letting it count twice.

export interface ModelInfo {
	id: string;
	label: string;
	provider: string;
	family: string;
	/** km grid spacing, for display. */
	res: number;
	/** Maximum useful lead in days. */
	maxDays: number;
	/** Prior error multiplier per lead day (index = day, last value repeats). */
	prior: number[];
	/** Rough coverage note. */
	region: string;
	/** Included in default point requests. */
	default: boolean;
}

export const DET_MODELS: ModelInfo[] = [
	{ id: 'ukmo_uk_deterministic_2km', label: 'Met Office UKV', provider: 'UK Met Office', family: 'ukmo', res: 2, maxDays: 2, prior: [0.82, 0.88, 1.0], region: 'UK & Ireland', default: true },
	{ id: 'ukmo_global_deterministic_10km', label: 'Met Office Global', provider: 'UK Met Office', family: 'ukmo', res: 10, maxDays: 7, prior: [0.92, 0.92, 0.94, 0.95, 0.97], region: 'Global', default: true },
	{ id: 'ecmwf_ifs025', label: 'ECMWF IFS', provider: 'ECMWF', family: 'ecmwf', res: 25, maxDays: 15, prior: [0.95, 0.92, 0.9, 0.9, 0.9], region: 'Global', default: true },
	{ id: 'ecmwf_aifs025_single', label: 'ECMWF AIFS (AI)', provider: 'ECMWF', family: 'aifs', res: 25, maxDays: 15, prior: [0.98, 0.94, 0.9, 0.88, 0.88], region: 'Global', default: true },
	{ id: 'icon_d2', label: 'DWD ICON-D2', provider: 'DWD', family: 'dwd', res: 2, maxDays: 2, prior: [0.9, 0.95, 1.0], region: 'Central Europe', default: true },
	{ id: 'icon_eu', label: 'DWD ICON-EU', provider: 'DWD', family: 'dwd', res: 7, maxDays: 5, prior: [0.92, 0.94, 0.97, 1.0], region: 'Europe', default: true },
	{ id: 'icon_global', label: 'DWD ICON Global', provider: 'DWD', family: 'dwd', res: 13, maxDays: 7.5, prior: [1.0, 1.0, 1.0, 1.0], region: 'Global', default: true },
	{ id: 'knmi_harmonie_arome_europe', label: 'KNMI HARMONIE', provider: 'KNMI', family: 'harmonie', res: 5.5, maxDays: 2.5, prior: [0.9, 0.94, 1.0], region: 'N & Central Europe', default: true },
	{ id: 'dmi_harmonie_arome_europe', label: 'DMI HARMONIE', provider: 'DMI', family: 'harmonie', res: 2, maxDays: 2.5, prior: [0.9, 0.94, 1.0], region: 'N Europe', default: true },
	{ id: 'meteofrance_arpege_europe', label: 'Météo-France ARPEGE', provider: 'Météo-France', family: 'mf', res: 11, maxDays: 4, prior: [1.0, 1.0, 1.02], region: 'Europe', default: true },
	{ id: 'meteofrance_arome_france_hd', label: 'Météo-France AROME HD', provider: 'Météo-France', family: 'mf', res: 1.5, maxDays: 2, prior: [0.9, 0.95, 1.0], region: 'France & S England', default: true },
	{ id: 'gfs_global', label: 'NOAA GFS', provider: 'NOAA', family: 'ncep', res: 13, maxDays: 16, prior: [1.08, 1.06, 1.05, 1.04], region: 'Global', default: true },
	{ id: 'gfs_graphcast025', label: 'GraphCast (AI, GFS init)', provider: 'NOAA / Google', family: 'graphcast', res: 25, maxDays: 10, prior: [1.08, 1.02, 0.98, 0.96], region: 'Global', default: true },
	{ id: 'gem_global', label: 'CMC GEM', provider: 'Environment Canada', family: 'cmc', res: 15, maxDays: 10, prior: [1.1, 1.08, 1.06], region: 'Global', default: true },
	{ id: 'jma_gsm', label: 'JMA GSM', provider: 'JMA', family: 'jma', res: 55, maxDays: 11, prior: [1.18, 1.14, 1.1], region: 'Global', default: true },
	{ id: 'bom_access_global', label: 'BOM ACCESS-G', provider: 'BOM', family: 'bom', res: 15, maxDays: 10, prior: [1.15, 1.12, 1.1], region: 'Global', default: true },
	{ id: 'cma_grapes_global', label: 'CMA GRAPES', provider: 'CMA', family: 'cma', res: 15, maxDays: 10, prior: [1.2, 1.15, 1.12], region: 'Global', default: true },
	// Non-Open-Meteo sources. These are post-processed products, so they start with good priors.
	{ id: 'metno_locationforecast', label: 'MET Norway', provider: 'MET Norway', family: 'metno', res: 1, maxDays: 9, prior: [0.88, 0.9, 0.92, 0.94], region: 'Global (post-processed)', default: true },
	{ id: 'metoffice_global_spot', label: 'Met Office Global Spot', provider: 'UK Met Office', family: 'ukmo-pp', res: 1, maxDays: 7, prior: [0.78, 0.82, 0.86, 0.9], region: 'Global (post-processed)', default: true }
];

export interface EnsembleInfo {
	id: string;
	label: string;
	members: number;
	family: string;
	maxDays: number;
	default: boolean;
}

export const ENS_MODELS: EnsembleInfo[] = [
	{ id: 'ecmwf_ifs025', label: 'ECMWF ENS', members: 51, family: 'ecmwf', maxDays: 15, default: true },
	{ id: 'ukmo_global_ensemble_20km', label: 'MOGREPS-G', members: 18, family: 'ukmo', maxDays: 7, default: true },
	{ id: 'ukmo_uk_ensemble_2km', label: 'MOGREPS-UK', members: 3, family: 'ukmo', maxDays: 5, default: true },
	{ id: 'icon_seamless', label: 'DWD ICON-EPS', members: 40, family: 'dwd', maxDays: 7.5, default: true },
	{ id: 'gfs025', label: 'NOAA GEFS', members: 31, family: 'ncep', maxDays: 16, default: true },
	{ id: 'gem_global', label: 'CMC GEPS', members: 21, family: 'cmc', maxDays: 16, default: false }
];

const byId = new Map(DET_MODELS.map((m) => [m.id, m]));
const ensById = new Map(ENS_MODELS.map((m) => [m.id, m]));

export function modelInfo(id: string): ModelInfo {
	return (
		byId.get(id) ?? {
			id,
			label: id,
			provider: 'Unknown',
			family: id,
			res: 0,
			maxDays: 7,
			prior: [1.1],
			region: 'Unknown',
			default: false
		}
	);
}

export function ensembleInfo(id: string): EnsembleInfo {
	return ensById.get(id) ?? { id, label: id, members: 0, family: id, maxDays: 7, default: false };
}

export function priorFactor(id: string, leadDay: number): number {
	const p = modelInfo(id).prior;
	return p[Math.min(leadDay, p.length - 1)];
}
