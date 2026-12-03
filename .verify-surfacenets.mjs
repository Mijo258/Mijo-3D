import fs from 'node:fs';

const source = fs.readFileSync(new URL('./app.js', import.meta.url), 'utf8');
const start = source.indexOf('function surfaceNets(');
const end = source.indexOf('\nasync function reconstructFromPhotos', start);
if (start < 0 || end < 0) throw new Error('Could not locate surfaceNets in app.js');

const surfaceNets = new Function(`${source.slice(start, end)}; return surfaceNets;`)();

// A sphere occupancy field, fully contained by the padded grid.
const cells = 48;
const step = 2 / cells;
const dims = [cells + 1, cells + 1, cells + 1];
const [nx, ny] = dims;
const field = new Float32Array(dims[0] * dims[1] * dims[2]);
const radius = 0.72;

for (let k = 0; k < dims[2]; k++) {
  const z = -1 + k * step;
  for (let j = 0; j < ny; j++) {
    const y = -1 + j * step;
    for (let i = 0; i < nx; i++) {
      const x = -1 + i * step;
      const inside = Math.hypot(x, y, z) <= radius;
      field[i + nx * (j + ny * k)] = inside ? 1 : 0;
    }
  }
}

const { positions, indices } = surfaceNets(field, dims, [-1, -1, -1, step], 0.5);
if (!positions.length || !indices.length) throw new Error('surfaceNets produced no geometry');

const triangles = indices.length / 3;
const vertexCount = positions.length / 3;
const edges = new Map();
let inverted = 0;
let degenerate = 0;
let minRadius = Infinity;
let maxRadius = -Infinity;

for (let v = 0; v < vertexCount; v++) {
  const r = Math.hypot(positions[v * 3], positions[v * 3 + 1], positions[v * 3 + 2]);
  minRadius = Math.min(minRadius, r);
  maxRadius = Math.max(maxRadius, r);
}

for (let t = 0; t < indices.length; t += 3) {
  const ia = indices[t];
  const ib = indices[t + 1];
  const ic = indices[t + 2];

  const ax = positions[ia * 3], ay = positions[ia * 3 + 1], az = positions[ia * 3 + 2];
  const bx = positions[ib * 3], by = positions[ib * 3 + 1], bz = positions[ib * 3 + 2];
  const cx = positions[ic * 3], cy = positions[ic * 3 + 1], cz = positions[ic * 3 + 2];

  const ux = bx - ax, uy = by - ay, uz = bz - az;
  const vx = cx - ax, vy = cy - ay, vz = cz - az;
  const nX = uy * vz - uz * vy;
  const nY = uz * vx - ux * vz;
  const nZ = ux * vy - uy * vx;
  const area = Math.hypot(nX, nY, nZ);
  if (area < 1e-12) {
    degenerate++;
  } else {
    const mx = (ax + bx + cx) / 3;
    const my = (ay + by + cy) / 3;
    const mz = (az + bz + cz) / 3;
    if (nX * mx + nY * my + nZ * mz <= 0) inverted++;
  }

  for (const [p, q] of [[ia, ib], [ib, ic], [ic, ia]]) {
    const key = p < q ? `${p},${q}` : `${q},${p}`;
    edges.set(key, (edges.get(key) || 0) + 1);
  }
}

let boundaryEdges = 0;
let nonManifoldEdges = 0;
for (const count of edges.values()) {
  if (count === 1) boundaryEdges++;
  else if (count !== 2) nonManifoldEdges++;
}

const euler = vertexCount - edges.size + triangles;
const results = {
  vertices: vertexCount,
  triangles,
  invertedNormals: inverted,
  degenerateTriangles: degenerate,
  boundaryEdges,
  nonManifoldEdges,
  eulerCharacteristic: euler,
  radiusRange: [Number(minRadius.toFixed(4)), Number(maxRadius.toFixed(4))],
};

console.log(JSON.stringify(results, null, 2));

const failures = [];
if (triangles < 100) failures.push('too few triangles');
if (inverted > 0) failures.push(`${inverted} inverted normals`);
if (degenerate > 0) failures.push(`${degenerate} degenerate triangles`);
if (boundaryEdges > 0) failures.push(`${boundaryEdges} boundary edges (surface not closed)`);
if (nonManifoldEdges > 0) failures.push(`${nonManifoldEdges} non-manifold edges`);
if (euler !== 2) failures.push(`Euler characteristic ${euler}, expected 2`);
if (Math.abs(minRadius - radius) > step * 1.5 || Math.abs(maxRadius - radius) > step * 1.5) {
  failures.push('surface radius is off');
}

if (failures.length) {
  console.error('FAIL:', failures.join('; '));
  process.exit(1);
}

console.log('PASS: closed, manifold, outward-facing surface with sphere topology');

/* ------------------------------------------------------------
   Mask extraction test
   ------------------------------------------------------------ */

const maskStart = source.indexOf('function computePhotoMask(');
const thumbStart = source.indexOf('function drawPhotoThumb(');
if (maskStart < 0 || thumbStart < 0) throw new Error('Could not locate computePhotoMask');

const computePhotoMask = new Function(
  'clamp',
  `${source.slice(maskStart, thumbStart)}; return computePhotoMask;`
)((value, min, max) => Math.min(max, Math.max(min, value)));

const maskWidth = 200;
const maskHeight = 150;
const fakeData = new Uint8ClampedArray(maskWidth * maskHeight * 4);
for (let y = 0; y < maskHeight; y++) {
  for (let x = 0; x < maskWidth; x++) {
    const i = (y * maskWidth + x) * 4;
    const inside = x >= 50 && x < 150 && y >= 40 && y < 110;
    fakeData[i] = inside ? 220 : 250;
    fakeData[i + 1] = inside ? 60 : 250;
    fakeData[i + 2] = inside ? 40 : 250;
    fakeData[i + 3] = 255;
  }
}

const maskPhoto = { width: maskWidth, height: maskHeight, data: fakeData, mask: null, bbox: null, valid: false };
computePhotoMask(maskPhoto, 25);

const maskFailures = [];
if (!maskPhoto.valid) maskFailures.push('synthetic mask was rejected');
if (maskPhoto.bbox.x0 !== 50 || maskPhoto.bbox.x1 !== 149) maskFailures.push(`bbox x ${maskPhoto.bbox.x0}..${maskPhoto.bbox.x1}`);
if (maskPhoto.bbox.y0 !== 40 || maskPhoto.bbox.y1 !== 109) maskFailures.push(`bbox y ${maskPhoto.bbox.y0}..${maskPhoto.bbox.y1}`);
const expectedRatio = (100 * 70) / (maskWidth * maskHeight);
if (Math.abs(maskPhoto.fgRatio - expectedRatio) > 0.001) maskFailures.push(`foreground ratio ${maskPhoto.fgRatio}`);

if (maskFailures.length) {
  console.error('MASK FAIL:', maskFailures.join('; '));
  process.exit(1);
}
console.log('PASS: background mask found the synthetic rectangle');

/* ------------------------------------------------------------
   End-to-end carving test with analytic sphere silhouettes
   ------------------------------------------------------------ */

class FakeAttribute {
  constructor(array, itemSize) {
    this.array = new Float32Array(array);
    this.itemSize = itemSize;
    this.count = this.array.length / itemSize;
  }
  getX(i) { return this.array[i * this.itemSize]; }
  getY(i) { return this.array[i * this.itemSize + 1]; }
  getZ(i) { return this.array[i * this.itemSize + 2]; }
  setXYZ(i, x, y, z) {
    this.array[i * this.itemSize] = x;
    this.array[i * this.itemSize + 1] = y;
    this.array[i * this.itemSize + 2] = z;
  }
}

class FakeIndex {
  constructor(array) {
    this.array = Array.from(array);
    this.count = this.array.length;
  }
  getX(i) { return this.array[i]; }
}

class FakeGeometry {
  constructor() {
    this.attributes = {};
    this.index = null;
    this.boundingBox = null;
  }
  setAttribute(name, attribute) {
    this.attributes[name] = attribute;
    return this;
  }
  setIndex(array) {
    this.index = array instanceof FakeIndex ? array : new FakeIndex(array);
    return this;
  }
  computeBoundingBox() {
    const position = this.attributes.position;
    if (!position || !position.count) {
      this.boundingBox = { min: { x: 0, y: 0, z: 0 }, max: { x: 0, y: 0, z: 0 }, isEmpty: () => true };
      return;
    }
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (let i = 0; i < position.count; i++) {
      const x = position.getX(i), y = position.getY(i), z = position.getZ(i);
      minX = Math.min(minX, x); maxX = Math.max(maxX, x);
      minY = Math.min(minY, y); maxY = Math.max(maxY, y);
      minZ = Math.min(minZ, z); maxZ = Math.max(maxZ, z);
    }
    this.boundingBox = {
      min: { x: minX, y: minY, z: minZ },
      max: { x: maxX, y: maxY, z: maxZ },
      isEmpty: () => false,
    };
  }
  translate(x, y, z) {
    const position = this.attributes.position;
    for (let i = 0; i < position.count; i++) {
      position.setXYZ(i, position.getX(i) + x, position.getY(i) + y, position.getZ(i) + z);
    }
    this.computeBoundingBox();
  }
  scale(x, y, z) {
    const position = this.attributes.position;
    for (let i = 0; i < position.count; i++) {
      position.setXYZ(i, position.getX(i) * x, position.getY(i) * y, position.getZ(i) * z);
    }
    this.computeBoundingBox();
  }
  computeBoundingSphere() {}
  computeVertexNormals() {}
}

const THREEStub = {
  BufferGeometry: FakeGeometry,
  Float32BufferAttribute: FakeAttribute,
  Color: class {},
  SRGBColorSpace: 'srgb',
};

const smoothStart = source.indexOf('function smoothSurface(');
const bakeStart = source.indexOf('function bakePhotoColors(');
const surfaceStart = source.indexOf('function surfaceNets(');
const reconStart = source.indexOf('async function reconstructFromPhotos(');
const buildStart = source.indexOf('async function buildFromPhotos(');
if ([smoothStart, bakeStart, surfaceStart, reconStart, buildStart].some((i) => i < 0)) {
  throw new Error('Could not locate reconstruction functions');
}

const reconSource = [
  source.slice(smoothStart, bakeStart),
  source.slice(bakeStart, surfaceStart),
  source.slice(surfaceStart, reconStart),
  source.slice(reconStart, buildStart),
].join('\n');

const makeReconstruct = new Function(
  'TAU', 'clamp', 'setPhotoProgress', 'nextFrame', 'THREE',
  `${reconSource}; return reconstructFromPhotos;`
);

const TWO_PI = Math.PI * 2;
const reconstruct = makeReconstruct(
  TWO_PI,
  (value, min, max) => Math.min(max, Math.max(min, value)),
  () => {},
  async () => {},
  THREEStub
);

const imageSize = 512;
const center = imageSize / 2;
const silhouetteRadius = 70;
const photoWidth = imageSize;
const photoHeight = imageSize;
const mask = new Uint8Array(photoWidth * photoHeight);
for (let y = 0; y < photoHeight; y++) {
  for (let x = 0; x < photoWidth; x++) {
    if ((x - center) ** 2 + (y - center) ** 2 <= silhouetteRadius ** 2) {
      mask[y * photoWidth + x] = 1;
    }
  }
}

const syntheticPhotos = Array.from({ length: 12 }, () => ({
  width: photoWidth,
  height: photoHeight,
  mask,
  bbox: {
    x0: center - silhouetteRadius,
    y0: center - silhouetteRadius,
    x1: center + silhouetteRadius,
    y1: center + silhouetteRadius,
  },
  valid: true,
}));

const reconstruction = await reconstruct(syntheticPhotos, {
  resolution: 48,
  agreement: 1,
  smoothing: 0,
  color: false,
});

const box = reconstruction.geometry.boundingBox;
const size = {
  x: box.max.x - box.min.x,
  y: box.max.y - box.min.y,
  z: box.max.z - box.min.z,
};

const reconFailures = [];
for (const axis of ['x', 'y', 'z']) {
  if (Math.abs(size[axis] - 140) > 7) reconFailures.push(`${axis} size ${size[axis].toFixed(1)}mm, expected ~140mm`);
}
if (Math.abs(box.min.y) > 3) reconFailures.push(`bottom at y=${box.min.y.toFixed(1)}, expected ~0`);
if (reconstruction.triangles < 100) reconFailures.push(`only ${reconstruction.triangles} triangles`);

console.log(JSON.stringify({ reconstructionSize: size, triangles: reconstruction.triangles }, null, 2));

if (reconFailures.length) {
  console.error('RECONSTRUCTION FAIL:', reconFailures.join('; '));
  process.exit(1);
}
console.log('PASS: silhouette carving reconstructed a 140 mm sphere from 12 synthetic views');

