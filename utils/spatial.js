function parseJsonInput(value, label) {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (!trimmed) return null;

  try {
    return JSON.parse(trimmed);
  } catch {
    throw new Error(label + ' harus berupa JSON yang valid.');
  }
}

function coordinatePair(value, label) {
  let longitude;
  let latitude;

  if (Array.isArray(value) && value.length >= 2) {
    longitude = value[0];
    latitude = value[1];
  } else if (value && typeof value === 'object') {
    longitude = value.x;
    if (longitude == null) longitude = value.lng;
    if (longitude == null) longitude = value.longitude;
    latitude = value.y;
    if (latitude == null) latitude = value.lat;
    if (latitude == null) latitude = value.latitude;
  }

  if (
    (typeof longitude !== 'number' && typeof longitude !== 'string') ||
    (typeof latitude !== 'number' && typeof latitude !== 'string') ||
    (typeof longitude === 'string' && !longitude.trim()) ||
    (typeof latitude === 'string' && !latitude.trim())
  ) {
    throw new Error(label + ' harus berisi koordinat longitude/latitude yang valid.');
  }
  longitude = Number(longitude);
  latitude = Number(latitude);
  if (
    !Number.isFinite(longitude) ||
    !Number.isFinite(latitude) ||
    longitude < -180 ||
    longitude > 180 ||
    latitude < -90 ||
    latitude > 90
  ) {
    throw new Error(label + ' harus berisi koordinat longitude/latitude yang valid.');
  }

  return [longitude, latitude];
}

function parseBoundary(input) {
  const value = parseJsonInput(input, 'Boundary');
  if (value == null) return null;

  let points = value;
  if (value && !Array.isArray(value) && value.type === 'Polygon') {
    points = Array.isArray(value.coordinates) ? value.coordinates[0] : null;
  }
  if (!Array.isArray(points)) {
    throw new Error('Boundary harus berupa Polygon GeoJSON atau array koordinat.');
  }

  const ring = points.map(function (point) {
    return coordinatePair(point, 'Boundary');
  });
  if (ring.length < 3) {
    throw new Error('Boundary harus memiliki setidaknya tiga titik.');
  }

  const first = ring[0];
  const last = ring[ring.length - 1];
  if (first[0] !== last[0] || first[1] !== last[1]) {
    ring.push(first);
  }
  const distinct = new Set(ring.slice(0, -1).map(function (point) {
    return point[0] + ',' + point[1];
  }));
  if (distinct.size < 3) {
    throw new Error('Boundary harus memiliki setidaknya tiga titik yang berbeda.');
  }

  return 'POLYGON((' + ring.map(function (point) {
    return point[0] + ' ' + point[1];
  }).join(', ') + '))';
}

function parseLocation(input) {
  const value = parseJsonInput(input, 'Location');
  if (value == null) return null;

  let point = value;
  if (value && !Array.isArray(value) && value.type === 'Point') {
    point = value.coordinates;
  }
  const coordinates = coordinatePair(point, 'Location');
  return 'POINT(' + coordinates[0] + ' ' + coordinates[1] + ')';
}

module.exports = { parseBoundary, parseLocation };
