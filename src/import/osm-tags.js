// Shared OSM tag classification for the walking network.
export const HW_CLASSES = [
  'footway', 'pedestrian', 'path', 'steps', 'living_street', 'residential', 'service', 'unclassified',
  'tertiary', 'tertiary_link', 'secondary', 'secondary_link', 'primary', 'primary_link', 'trunk', 'trunk_link',
  'track', 'cycleway', 'bridleway', 'corridor', 'platform', 'road', 'elevator',
];
export const EXTRA_CLASSES = ['railway_platform', 'pt_platform', 'pier', 'area_crossing'];
export const CLASS_NAMES = [...HW_CLASSES, ...EXTRA_CLASSES];
export const CLS = Object.fromEntries(CLASS_NAMES.map((c, i) => [c, i]));
export const HW_CLASS_INDEX = new Map(HW_CLASSES.map((c, i) => [c, i]));

export const MOTOR_CLASSES = new Set([
  CLS.tertiary, CLS.tertiary_link, CLS.secondary, CLS.secondary_link, CLS.primary, CLS.primary_link,
  CLS.trunk, CLS.trunk_link, CLS.unclassified, CLS.residential, CLS.road,
]);

export const FLAG = {
  TUNNEL: 1,
  BRIDGE: 2,
  STEPS: 4,
  PLATFORM: 8,
  INDOOR: 16,
  AREA: 32,
  VIRTUAL: 64,
};
