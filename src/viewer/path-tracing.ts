import * as THREE from "three";

// The path tracer samples these maps with one UV attribute per hit.
const tracedMaps = [
  "map", "alphaMap", "emissiveMap", "normalMap", "roughnessMap", "metalnessMap",
  "transmissionMap", "sheenColorMap", "sheenRoughnessMap", "iridescenceMap",
  "iridescenceThicknessMap", "specularColorMap", "specularIntensityMap",
] as const;

const hasCoat = (material: THREE.Material): material is THREE.MeshPhysicalMaterial =>
  material instanceof THREE.MeshPhysicalMaterial && material.clearcoat > 0;

export function pathTracingMaterials(root: THREE.Object3D) {
  const meshes: { mesh: THREE.Mesh; channel: number }[] = [];
  const incompatible = new Set<string>();
  let hasClearcoat = false;
  root.traverseVisible(object => {
    if (!(object instanceof THREE.Mesh)) return;
    const materials = Array.isArray(object.material) ? object.material : [object.material];
    const channels = new Set<number>();
    for (const material of materials) {
      if (hasCoat(material)) hasClearcoat = true;
      const properties = material as Partial<Record<typeof tracedMaps[number], THREE.Texture | null>>;
      for (const key of tracedMaps) {
        const texture = properties[key];
        if (texture) channels.add(texture.channel);
      }
    }
    const channel = channels.values().next().value ?? 0;
    if (channels.size > 1 || (channel !== 0 && !object.geometry.hasAttribute(`uv${channel}`))) {
      incompatible.add(object.name || materials[0]?.name || "unnamed mesh");
    }
    meshes.push({ mesh: object, channel });
  });
  return { meshes, incompatible: [...incompatible], hasClearcoat };
}

export function preparePathTracing(
  plan: ReturnType<typeof pathTracingMaterials>,
  load: () => void,
): THREE.Material[] {
  const copies = new Map<THREE.Material, THREE.Material>();
  const changed: { mesh: THREE.Mesh; geometry: THREE.BufferGeometry; material: THREE.Mesh["material"] }[] = [];
  const adapt = (material: THREE.Material) => {
    if (!hasCoat(material)) return material;
    const previous = copies.get(material);
    if (previous) return previous;
    // The current tracer can turn clearcoated surfaces black. Keep the base BRDF in the tracing copy.
    const copy = material.clone();
    copy.clearcoat = 0;
    copy.clearcoatMap = copy.clearcoatNormalMap = copy.clearcoatRoughnessMap = null;
    copies.set(material, copy);
    return copy;
  };
  try {
    for (const { mesh, channel } of plan.meshes) {
      const { geometry, material } = mesh;
      if (channel === 0 && !(Array.isArray(material) ? material.some(hasCoat) : hasCoat(material))) continue;
      changed.push({ mesh, geometry, material });
      if (channel !== 0) {
        mesh.geometry = geometry.clone();
        mesh.geometry.setAttribute("uv", mesh.geometry.getAttribute(`uv${channel}`));
        mesh.geometry.deleteAttribute("tangent");
      }
      mesh.material = Array.isArray(material) ? material.map(adapt) : adapt(material);
    }
    load();
    return [...copies.values()];
  } catch (error) {
    for (const material of copies.values()) material.dispose();
    throw error;
  } finally {
    for (const { mesh, geometry, material } of changed) {
      if (mesh.geometry !== geometry) mesh.geometry.dispose();
      mesh.geometry = geometry;
      mesh.material = material;
    }
  }
}
