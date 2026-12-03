import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';

const VIEW_DIRECTION = new THREE.Vector3(0.85, 0.55, 1).normalize();

function disposeModel(object) {
  const materials = new Set();
  const geometries = new Set();
  const textures = new Set();
  const images = new Set();
  object.traverse((node) => {
    if (!node.isMesh) return;
    geometries.add(node.geometry);
    for (const material of [node.material].flat()) materials.add(material);
  });
  for (const geometry of geometries) geometry.dispose();
  for (const material of materials) {
    for (const value of Object.values(material)) {
      if (value?.isTexture) textures.add(value);
    }
    material.dispose();
  }
  for (const texture of textures) {
    images.add(texture.image);
    texture.dispose();
  }
  for (const image of images) image?.close?.();
}

export class ReconstructionViewer {
  constructor(canvas, onPick) {
    this.canvas = canvas;
    this.onPick = onPick;
    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(42, 1, 0.001, 150);
    this.camera.position.copy(VIEW_DIRECTION).multiplyScalar(2);
    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.enabled = false;
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.minDistance = 0.005;
    this.controls.maxDistance = 50;
    this.controls.maxPolarAngle = Math.PI - 0.001;

    const ambient = new THREE.HemisphereLight(0xe5edff, 0x586170, 1.5);
    const key = new THREE.DirectionalLight(0xfff3e0, 2.1);
    key.position.set(3, 5, 4);
    key.castShadow = true;
    key.shadow.mapSize.set(2048, 2048);
    Object.assign(key.shadow.camera, { left: -4, right: 4, bottom: -4, top: 4, near: 0.1, far: 16 });
    key.shadow.camera.updateProjectionMatrix();
    key.shadow.normalBias = 0.005;
    this.scene.add(ambient, key);

    this.floor = new THREE.Mesh(new THREE.PlaneGeometry(200, 200), new THREE.ShadowMaterial({ opacity: 0.32 }));
    this.floor.rotation.x = -Math.PI / 2;
    this.floor.position.y = -0.002;
    this.floor.receiveShadow = true;
    this.scene.add(this.floor);
    this.grid = new THREE.GridHelper(12, 48, 0x465168, 0x2a3040);
    this.grid.material.transparent = true;
    this.grid.material.opacity = 0.55;
    this.scene.add(this.grid);
    this.floor.visible = this.grid.visible = false;

    this.model = null;
    this.bounds = null;
    this.metersPerUnit = null;
    this.picking = false;
    this.points = [];
    this.markers = new THREE.Group();
    this.scene.add(this.markers);
    this.markerGeometry = new THREE.SphereGeometry(0.012, 16, 12);
    this.markerMaterial = new THREE.MeshBasicMaterial({ color: 0xffba54, depthTest: false, depthWrite: false });
    this.raycaster = new THREE.Raycaster();
    const pointer = new THREE.Vector2();
    let gesture;
    canvas.addEventListener('pointerdown', (event) => {
      if (!this.picking || !this.controls.enabled) return;
      if (!event.isPrimary || event.button !== 0) {
        gesture = null;
        return;
      }
      gesture = { id: event.pointerId, x: event.clientX, y: event.clientY };
    });
    canvas.addEventListener('pointermove', (event) => {
      if (gesture?.id !== event.pointerId) return;
      if (Math.hypot(event.clientX - gesture.x, event.clientY - gesture.y) > 5) gesture = null;
    });
    canvas.addEventListener('pointercancel', () => { gesture = null; });
    canvas.addEventListener('pointerup', (event) => {
      if (gesture?.id !== event.pointerId) return;
      gesture = null;
      if (!this.picking || !this.controls.enabled) return;
      const rect = canvas.getBoundingClientRect();
      pointer.set(
        (event.clientX - rect.left) * 2 / rect.width - 1,
        1 - (event.clientY - rect.top) * 2 / rect.height,
      );
      this.raycaster.setFromCamera(pointer, this.camera);
      const [hit] = this.raycaster.intersectObject(this.model, true);
      if (hit) this.addPoint(hit.point);
    });
  }

  setActive(active) {
    this.controls.enabled = active;
  }

  resize(width, height) {
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
  }

  render(renderer) {
    this.controls.update();
    renderer.render(this.scene, this.camera);
  }

  async load(url) {
    const { scene: object } = await new GLTFLoader().loadAsync(url);
    const box = new THREE.Box3().setFromObject(object, true);
    const size = box.getSize(new THREE.Vector3());
    const longest = Math.max(size.x, size.y, size.z);
    if (!Number.isFinite(longest) || Math.min(size.x, size.y, size.z) <= 0 || longest <= 0) {
      disposeModel(object);
      throw new Error('The GLB does not contain a measurable three-dimensional surface.');
    }
    object.traverse((node) => {
      if (node.isMesh) node.castShadow = true;
    });
    this.clear();
    const normalized = new THREE.Group();
    normalized.add(object);
    normalized.position.copy(box.getCenter(new THREE.Vector3())).multiplyScalar(-1 / longest);
    normalized.scale.setScalar(1 / longest);
    this.model = new THREE.Group();
    this.model.name = 'Reconstructed object';
    this.model.add(normalized);
    this.bounds = size.divideScalar(longest);
    this.scene.add(this.model);
    this.floor.visible = this.grid.visible = true;
    this.updateFloorContact();
    this.fit(true);
  }

  clear() {
    this.cancelPicking();
    if (this.model) {
      this.model.removeFromParent();
      disposeModel(this.model);
    }
    this.model = null;
    this.bounds = null;
    this.metersPerUnit = null;
    this.floor.visible = this.grid.visible = false;
  }

  fit(resetDirection = false) {
    if (!this.model) return;
    const size = this.bounds.clone().multiply(this.model.scale);
    const radius = size.length() / 2;
    const vertical = THREE.MathUtils.degToRad(this.camera.fov / 2);
    const horizontal = Math.atan(Math.tan(vertical) * this.camera.aspect);
    const distance = 1.12 * radius / Math.sin(Math.min(horizontal, vertical));
    const direction = resetDirection
      ? VIEW_DIRECTION
      : this.camera.position.clone().sub(this.controls.target).normalize();
    this.controls.target.copy(this.model.position);
    this.camera.position.copy(this.controls.target).addScaledVector(direction, distance);
    this.controls.maxDistance = Math.max(50, distance * 4);
    this.camera.far = this.controls.maxDistance + radius * 3;
    this.camera.updateProjectionMatrix();
    this.controls.update();
  }

  startPicking() {
    this.cancelPicking();
    this.picking = true;
    this.canvas.classList.add('is-picking');
  }

  addPoint(point) {
    if (this.points.length === 1 && this.points[0].distanceTo(point) < 0.0001) {
      this.onPick(this.points.length, 'Choose a second point farther from the first.');
      return;
    }
    this.points.push(point);
    const marker = new THREE.Mesh(this.markerGeometry, this.markerMaterial);
    marker.position.copy(point);
    marker.renderOrder = 2;
    this.markers.add(marker);
    if (this.points.length === 2) {
      const line = new THREE.Line(
        new THREE.BufferGeometry().setFromPoints(this.points),
        new THREE.LineBasicMaterial({ color: 0xffba54, depthTest: false, depthWrite: false }),
      );
      line.renderOrder = 1;
      this.markers.add(line);
      this.picking = false;
      this.canvas.classList.remove('is-picking');
    }
    this.onPick(this.points.length);
  }

  cancelPicking() {
    this.picking = false;
    this.points = [];
    this.canvas.classList.remove('is-picking');
    for (const marker of [...this.markers.children]) {
      if (marker.isLine) {
        marker.geometry.dispose();
        marker.material.dispose();
      }
      marker.removeFromParent();
    }
  }

  calibrate(meters) {
    if (this.points.length !== 2 || !Number.isFinite(meters) || meters <= 0) {
      throw new Error('Enter a positive reference length and select two points.');
    }
    this.metersPerUnit = meters / this.points[0].distanceTo(this.points[1]);
    this.cancelPicking();
  }

  resetCalibration() {
    this.metersPerUnit = null;
    this.cancelPicking();
    this.resetDimensions();
  }

  setScale(axis, value) {
    this.model.scale[axis] = value;
    this.updateFloorContact();
  }

  resetDimensions() {
    this.model.scale.setScalar(1);
    this.updateFloorContact();
  }

  updateFloorContact() {
    this.model.position.y = this.bounds.y * this.model.scale.y / 2;
    this.model.updateMatrixWorld(true);
  }

  async exportGLB() {
    if (!this.metersPerUnit) throw new Error('Calibrate the model before exporting.');
    const metric = new THREE.Group();
    metric.name = 'Calibrated reconstruction (meters)';
    metric.scale.setScalar(this.metersPerUnit);
    metric.add(this.model.clone(true));
    return new GLTFExporter().parseAsync(metric, { binary: true });
  }
}
