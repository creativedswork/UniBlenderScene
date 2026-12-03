import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";

export function createNodePreview(container: HTMLElement) {
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.5));
  renderer.domElement.setAttribute("aria-label", "Selected node geometry");
  container.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  const objects = new THREE.Group();
  const key = new THREE.DirectionalLight(0xffffff, 2.1);
  key.position.set(3, 5, 4);
  scene.add(objects, key, new THREE.HemisphereLight(0xe9f2ff, 0x777d82, 1.65));
  const material = new THREE.MeshStandardMaterial({ color: 0xa5b8bd, roughness: 0.78, side: THREE.DoubleSide });
  const camera = new THREE.PerspectiveCamera(36);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enablePan = false;
  const draw = () => {
    if (objects.children.length && container.clientWidth) renderer.render(scene, camera);
  };
  const frame = () => {
    const { clientWidth: width, clientHeight: height } = container;
    if (!width || !height || !objects.children.length) return;
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    const vertical = THREE.MathUtils.degToRad(camera.fov) / 2;
    const horizontal = Math.atan(Math.tan(vertical) * camera.aspect);
    const radius = bounds.getBoundingSphere(new THREE.Sphere()).radius || 1;
    const distance = 1.15 * radius / Math.sin(Math.min(vertical, horizontal));
    camera.near = radius * 0.01;
    camera.far = distance + radius * 20;
    camera.updateProjectionMatrix();
    bounds.getCenter(controls.target);
    camera.position.copy(controls.target).addScaledVector(new THREE.Vector3(1, 0.65, 1).normalize(), distance);
    controls.minDistance = radius * 0.25;
    controls.maxDistance = distance * 5;
    controls.update();
    draw();
  };
  let bounds = new THREE.Box3();
  controls.addEventListener("change", draw);
  const resize = new ResizeObserver(frame);
  resize.observe(container);

  return {
    show(meshes: THREE.Mesh[]) {
      objects.clear();
      for (const mesh of meshes) {
        mesh.updateWorldMatrix(true, false);
        const copy = mesh.clone(false);
        copy.matrixAutoUpdate = false;
        copy.matrix.copy(mesh.matrixWorld);
        copy.material = material;
        objects.add(copy);
      }
      bounds = new THREE.Box3().setFromObject(objects);
      frame();
    },
    dispose() {
      resize.disconnect();
      controls.dispose();
      objects.clear();
      material.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
      renderer.domElement.remove();
    },
  };
}
