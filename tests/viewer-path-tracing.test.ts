import assert from "node:assert/strict";
import test from "node:test";
import * as THREE from "three";
import { pathTracingMaterials, preparePathTracing } from "../src/viewer/path-tracing.js";

test("path tracing promotes the used UV set and preserves the raster geometry and material", () => {
  const geometry = new THREE.PlaneGeometry();
  const uv0 = geometry.getAttribute("uv"), uv1 = uv0.clone();
  uv1.setXY(0, 0.3, 0.7);
  geometry.setAttribute("uv1", uv1);
  const paint = new THREE.MeshPhysicalMaterial({ map: new THREE.Texture(), normalMap: new THREE.Texture(), clearcoat: 0.2 });
  paint.map!.channel = paint.normalMap!.channel = 1;
  const mesh = new THREE.Mesh(geometry, paint);
  const other = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial());
  const root = new THREE.Group().add(mesh, other);
  const plan = pathTracingMaterials(root);
  assert.deepEqual(plan.incompatible, []);
  assert.ok(plan.hasClearcoat);
  const materials = preparePathTracing(plan, () => {
    assert.deepEqual(mesh.geometry.getAttribute("uv").array, uv1.array);
    assert.equal(mesh.material.clearcoat, 0);
    assert.equal(mesh.material.map, paint.map);
    assert.equal(other.geometry, geometry);
    assert.equal(other.geometry.getAttribute("uv"), uv0);
  });
  assert.equal(materials.length, 1);
  assert.equal(mesh.geometry, geometry);
  assert.equal(mesh.material, paint);
  assert.equal(paint.clearcoat, 0.2);
  materials.forEach(material => material.dispose());
});

test("incompatible path tracing UVs are identified before creating the renderer", () => {
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(), new THREE.MeshStandardMaterial({ map: new THREE.Texture() }));
  mesh.name = "surface";
  mesh.material.map!.channel = 1;
  assert.deepEqual(pathTracingMaterials(mesh).incompatible, ["surface"]);
  mesh.geometry.setAttribute("uv1", mesh.geometry.getAttribute("uv").clone());
  mesh.material.emissiveMap = new THREE.Texture();
  assert.deepEqual(pathTracingMaterials(mesh).incompatible, ["surface"]);
});
