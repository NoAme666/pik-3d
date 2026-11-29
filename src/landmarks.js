// Curated labels. Coordinates come from OpenStreetMap (see raw/pois.json after `npm run data:fetch`).
// tier 1 = districts (always visible), 2 = landmarks (mid range), 3 = details (close range)
export const LANDMARKS = [
  { tier: 1, name: 'PIK 1', sub: 'Pantai Indah Kapuk', lat: -6.1089, lon: 106.7392 },
  { tier: 1, name: 'Golf Island', sub: 'Pantai Maju', lat: -6.0868, lon: 106.7478 },
  { tier: 1, name: 'Riverwalk Island', sub: 'Pantai Kita', lat: -6.0880, lon: 106.7351 },
  { tier: 1, name: 'PIK 2', sub: 'Pantai Indah Kapuk 2', lat: -6.0600, lon: 106.6935 },
  { tier: 1, name: 'Soekarno–Hatta', sub: 'CGK International Airport', lat: -6.1239, lon: 106.6576 },

  { tier: 2, name: 'PIK Avenue', lat: -6.1091, lon: 106.7405 },
  { tier: 2, name: 'Pantjoran Chinatown', lat: -6.0906, lon: 106.7444 },
  { tier: 2, name: 'By The Sea', lat: -6.0933, lon: 106.7505 },
  { tier: 2, name: "Land's End", lat: -6.0816, lon: 106.7217 },
  { tier: 2, name: 'Aloha Pasir Putih', lat: -6.0716, lon: 106.7150 },
  { tier: 2, name: 'NICE', sub: 'Nusantara Intl. Convention Exhibition', lat: -6.0553, lon: 106.6923 },
  { tier: 2, name: 'Indonesia Design District', lat: -6.0489, lon: 106.7044 },
  { tier: 2, name: 'Tokyo Riverside', lat: -6.0402, lon: 106.6924 },
  { tier: 2, name: 'Mangrove · TWA Angke Kapuk', lat: -6.1034, lon: 106.7327 },
  { tier: 2, name: 'Muara Angke', sub: 'Suaka Margasatwa', lat: -6.1080, lon: 106.7574 },
  { tier: 2, name: 'Terminal 3', lat: -6.1179, lon: 106.6656 },
  { tier: 2, name: 'Tanjung Pasir', lat: -6.0220, lon: 106.6656 },
  { tier: 2, name: 'Pasir Putih', lat: -6.0250, lon: 106.6766 },

  { tier: 3, name: 'Gold Coast', lat: -6.1025, lon: 106.7385 },
  { tier: 3, name: 'Tzu Chi Hospital', lat: -6.1061, lon: 106.7388 },
  { tier: 3, name: 'Damai Indah Golf', lat: -6.1171, lon: 106.7441 },
  { tier: 3, name: 'Sedayu Indo Golf', lat: -6.0822, lon: 106.7517 },
  { tier: 3, name: 'Central Market PIK', lat: -6.0912, lon: 106.7464 },
  { tier: 3, name: 'Community Park', lat: -6.0560, lon: 106.7095 },
  { tier: 3, name: 'Orange Groves', lat: -6.0595, lon: 106.6920 },
  { tier: 3, name: 'Entertainment District', lat: -6.0465, lon: 106.7054 },
  { tier: 3, name: 'RS Hermina PIK 2', lat: -6.0586, lon: 106.6798 },
  { tier: 3, name: 'Pelabuhan Muara Angke', lat: -6.1050, lon: 106.7714 },
  { tier: 3, name: 'RS Pantai Indah Kapuk', lat: -6.1119, lon: 106.7531 },
];

// Camera presets: heading = compass bearing the camera looks towards, pitch = degrees above the ground
export const VIEWS = [
  { id: 'overview', label: '全景总览', en: 'Overview', lat: -6.078, lon: 106.712, range: 15500, heading: 338, pitch: 38 },
  { id: 'pik1', label: 'PIK 1', en: 'Pantai Indah Kapuk', lat: -6.1075, lon: 106.7410, range: 3300, heading: 20, pitch: 30 },
  { id: 'golf', label: 'Golf Island', en: 'Pantai Maju', lat: -6.0895, lon: 106.7465, range: 3000, heading: 300, pitch: 28 },
  { id: 'pik2', label: 'PIK 2', en: 'CBD · NICE', lat: -6.0540, lon: 106.6950, range: 3800, heading: 345, pitch: 30 },
  { id: 'coast', label: '海岸线', en: 'Coastline', lat: -6.0760, lon: 106.7180, range: 5200, heading: 250, pitch: 20 },
  { id: 'airport', label: '机场方向', en: 'Towards CGK', lat: -6.1050, lon: 106.6900, range: 7000, heading: 215, pitch: 26 },
];
