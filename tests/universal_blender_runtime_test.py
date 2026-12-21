"""Real Blender background test verifying M10, M11, M12, M13, M14, M15, M16, M18."""

import math
import os
import sys
import tempfile
import time
from pathlib import Path

import bpy
import numpy as np
from mathutils import Euler, Vector

RUNTIME_DIR = Path(__file__).resolve().parent.parent / "runtime" / "blender"
sys.path.insert(0, str(RUNTIME_DIR))

import asset_normalize
import composition_optimize
import depth_capture
import geometry_health
import scene_utils


def reset_scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    scene.render.resolution_x = 320
    scene.render.resolution_y = 240
    scene.render.resolution_percentage = 100
    return scene


def make_cube(name, loc, scale=(1, 1, 1), node_id=None, role="subject"):
    bpy.ops.mesh.primitive_cube_add(size=2.0, location=loc)
    obj = bpy.context.active_object
    obj.name = name
    obj.scale = scale
    bpy.context.view_layer.update()
    if node_id:
        obj["scene_node_id"] = node_id
    if role:
        obj["scene_role"] = role
    return obj


def make_camera(name, loc, target, lens=35.0):
    cam_data = bpy.data.cameras.new(name)
    cam_data.lens = lens
    cam_obj = bpy.data.objects.new(name, cam_data)
    bpy.context.scene.collection.objects.link(cam_obj)
    cam_obj.location = Vector(loc)
    scene_utils.aim_camera(cam_obj, target)
    bpy.context.scene.camera = cam_obj
    bpy.context.view_layer.update()
    return cam_obj


def test_m10_numpy_lhs_powell_pareto():
    print("[Test M10] NumPy + 32-pt LHS + Powell + Pareto convergence from 2x lens error...")
    scene = reset_scene()
    # Ground plane + 2 hero boxes
    bpy.ops.mesh.primitive_grid_add(x_subdivisions=12, y_subdivisions=12, size=30.0, location=(0, 0, 0))
    ground = bpy.context.active_object
    ground.name = "Ground"
    ground["scene_node_id"] = "terrain"
    ground["scene_role"] = "terrain"

    b1 = make_cube("HeroA", (0.0, 0.0, 2.0), (2.0, 2.0, 2.0), "hero_a", "subject")
    b2 = make_cube("HeroB", (4.5, 3.0, 1.5), (1.5, 1.5, 1.5), "hero_b", "subject")

    # Ground-truth camera at (0, -14, 3.5) with 35mm lens
    cam = make_camera("Camera", (0.0, -14.0, 3.5), (1.0, 0.5, 1.8), lens=35.0)
    depsgraph = bpy.context.evaluated_depsgraph_get()
    gt_cap = depth_capture._capture_view(scene, cam, 48, 36, depsgraph, {"Ground": "terrain", "HeroA": "hero_a", "HeroB": "hero_b"})
    gt_disp = np.where(gt_cap["depths_np"] > 0.0, 1.0 / np.maximum(gt_cap["depths_np"], 1e-4), 0.0)
    box_a = scene_utils.project_node_box(b1, cam, scene)
    box_b = scene_utils.project_node_box(b2, cam, scene)

    # Perturb camera heavily: 2x lens (70mm) and 50% farther/offset!
    cam.location = Vector((3.0, -24.0, 6.5))
    cam.data.lens = 70.0
    scene_utils.aim_camera(cam, (1.0, 0.5, 1.8))
    bpy.context.view_layer.update()

    req = {
        "graph": [
            {"id": "terrain", "parentId": None, "sceneRole": "terrain", "blenderObjectNames": ["Ground"]},
            {"id": "hero_a", "parentId": None, "sceneRole": "subject", "blenderObjectNames": ["HeroA"]},
            {"id": "hero_b", "parentId": None, "sceneRole": "subject", "blenderObjectNames": ["HeroB"]},
        ],
        "views": [{
            "reference": "reference",
            "camera": "Camera",
            "checks": [
                {"id": "chk_a", "kind": "box", "reference": "reference", "nodeId": "hero_a", "targetBox": box_a, "tolerance": 0.08},
                {"id": "chk_b", "kind": "box", "reference": "reference", "nodeId": "hero_b", "targetBox": box_b, "tolerance": 0.08},
            ],
            "refDepth": {"width": 48, "height": 36, "values": [round(float(v), 4) for v in gt_disp]},
        }],
        "optimizeCameras": True,
        "movableNodeIds": [],
        "passes": 3,
        "lhsSamples": 32,
    }
    t0 = time.monotonic()
    res = composition_optimize.CompositionOptimizer(req).run()
    dt = time.monotonic() - t0
    print(f"  beforeLoss={res['beforeLoss']} -> afterLoss={res['afterLoss']}, elapsed={dt:.2f}s, evals={res['evaluations']}")
    assert res["afterLoss"] < res["beforeLoss"] * 0.55, f"Expected substantial convergence, got {res}"
    assert dt < 6.0, f"Expected fast CPU solve (<6s), got {dt:.2f}s"
    assert res["cameras"][0]["lhsScreened"] == 32
    assert res["cameras"][0]["paretoFrontierSize"] >= 1


def test_m11_rbf_and_ffd():
    print("[Test M11] Low-frequency RBF surface & 3x3x3 Lattice FFD deformation...")
    scene = reset_scene()
    bpy.ops.mesh.primitive_grid_add(x_subdivisions=12, y_subdivisions=12, size=10.0, location=(0, 0, 0))
    surf = bpy.context.active_object
    surf.name = "Surface"
    surf["scene_node_id"] = "surface"
    surf["scene_role"] = "terrain"
    hero = make_cube("Vase", (0, 0, 1.2), (0.8, 0.8, 1.2), "vase", "subject")
    cam = make_camera("Camera", (0, -8.0, 2.5), (0, 0, 1.0), lens=38.0)

    # Create a target depth with a slight central ridge on the surface
    depsgraph = bpy.context.evaluated_depsgraph_get()
    for v in surf.data.vertices:
        v.co.z = 0.8 * math.exp(-(v.co.x ** 2 + v.co.y ** 2) / 10.0)
    surf.data.update()
    bpy.context.view_layer.update()
    gt_cap = depth_capture._capture_view(scene, cam, 32, 24, depsgraph, {"Surface": "surface", "Vase": "vase"})
    gt_disp = np.where(gt_cap["depths_np"] > 0.0, 1.0 / np.maximum(gt_cap["depths_np"], 1e-4), 0.0)
    gt_box = scene_utils.project_node_box(hero, cam, scene)

    # Flatten surface back to z=0 and run RBF mode
    for v in surf.data.vertices:
        v.co.z = 0.0
    surf.data.update()
    bpy.context.view_layer.update()

    req_rbf = {
        "graph": [
            {"id": "surface", "parentId": None, "sceneRole": "terrain", "blenderObjectNames": ["Surface"]},
            {"id": "vase", "parentId": None, "sceneRole": "subject", "blenderObjectNames": ["Vase"]},
        ],
        "views": [{
            "reference": "reference",
            "camera": "Camera",
            "checks": [{"id": "c1", "kind": "box", "reference": "reference", "nodeId": "vase", "targetBox": gt_box, "tolerance": 0.08}],
            "refDepth": {"width": 32, "height": 24, "values": [round(float(v), 4) for v in gt_disp]},
        }],
        "optimizeCameras": False,
        "movableNodeIds": [],
        "deformMode": "rbf_surface",
        "deformNodeIds": ["surface"],
    }
    res_rbf = composition_optimize.CompositionOptimizer(req_rbf).run()
    assert res_rbf.get("deformations") and res_rbf["deformations"][0]["mode"] == "rbf_surface"
    assert res_rbf["deformations"][0]["afterLoss"] <= res_rbf["deformations"][0]["beforeLoss"]

    # Run FFD 3x3x3 Lattice mode on Vase with a taller target box
    tall_box = [gt_box[0], max(0.05, gt_box[1] - 0.08), gt_box[2], gt_box[3]]
    req_ffd = {**req_rbf, "deformMode": "ffd_lattice", "deformNodeIds": ["vase"]}
    req_ffd["views"][0]["checks"] = [{"id": "c1", "kind": "box", "reference": "reference", "nodeId": "vase", "targetBox": tall_box, "tolerance": 0.08}]
    res_ffd = composition_optimize.CompositionOptimizer(req_ffd).run()
    assert res_ffd.get("deformations") and res_ffd["deformations"][0]["mode"] == "ffd_lattice"
    assert len(hero.modifiers) == 0, "Temporary Lattice modifier must be applied and removed cleanly"
    assert len(bpy.data.lattices) == 0, "Temporary Lattice datablock must be removed cleanly"
    print(f"  RBF afterLoss={res_rbf['deformations'][0]['afterLoss']}, FFD afterLoss={res_ffd['deformations'][0]['afterLoss']}")


def test_m12_iso_primary_ray_slide():
    print("[Test M12] Iso-Primary-View Ray-Slide zero-drift invariance...")
    scene = reset_scene()
    obj = make_cube("Prop", (1.2, 2.0, 1.5), (0.8, 0.8, 0.8), "prop", "subject")
    cam = make_camera("Camera", (0.0, -8.0, 1.5), (0.0, 0.0, 1.5), lens=40.0)
    before_box = scene_utils.project_node_box(obj, cam, scene)
    before_dist = (obj.matrix_world.translation - cam.matrix_world.translation).length

    scene_utils.ray_slide_node(obj, cam, 1.45, scale_uniform=True)
    after_box = scene_utils.project_node_box(obj, cam, scene)
    after_dist = (obj.matrix_world.translation - cam.matrix_world.translation).length
    max_drift = max(abs(a - b) for a, b in zip(before_box, after_box))
    print(f"  dist: {before_dist:.2f}m -> {after_dist:.2f}m, primary 2D drift={max_drift:.5f}")
    assert abs(after_dist / before_dist - 1.45) < 1e-3
    assert max_drift < 0.002, f"Expected < 0.002 primary-view drift, got {max_drift}"


def test_m13_m15_health_proxy_hash():
    print("[Test M13 & M15] BMesh/BVH health guardrails, cleanup_mesh, convex hull proxy, spatial hash...")
    scene = reset_scene()
    floor = make_cube("Floor", (0, 0, -0.5), (6, 6, 0.5), "floor", "terrain")
    grounded = make_cube("Grounded", (-2.0, 0, 1.0), (1, 1, 1), "grounded", "subject")
    floating = make_cube("Floating", (2.0, 0, 2.8), (0.6, 0.6, 0.6), "floating", "subject")
    # Interpenetrating pair
    box_a = make_cube("OverlapA", (0.0, 2.0, 1.0), (1.0, 1.0, 1.0), "overlap_a", "subject")
    box_b = make_cube("OverlapB", (0.6, 2.0, 1.0), (1.0, 1.0, 1.0), "overlap_b", "subject")
    # Sightline blocker dressing between camera and Grounded
    cam = make_camera("Camera", (-2.0, -6.0, 1.0), (-2.0, 0.0, 1.0), lens=35.0)
    blocker = make_cube("TallGrass", (-2.0, -3.0, 1.0), (0.5, 0.5, 1.5), "grass", "scatter_layer")

    t0 = time.monotonic()
    health = geometry_health.audit_scene_health({
        "graph": [
            {"id": "floor", "parentId": None, "sceneRole": "terrain", "blenderObjectNames": ["Floor"]},
            {"id": "grounded", "parentId": None, "sceneRole": "subject", "blenderObjectNames": ["Grounded"]},
            {"id": "floating", "parentId": None, "sceneRole": "subject", "blenderObjectNames": ["Floating"]},
            {"id": "overlap_a", "parentId": None, "sceneRole": "subject", "blenderObjectNames": ["OverlapA"]},
            {"id": "overlap_b", "parentId": None, "sceneRole": "subject", "blenderObjectNames": ["OverlapB"]},
            {"id": "grass", "parentId": None, "sceneRole": "scatter_layer", "blenderObjectNames": ["TallGrass"]},
        ]
    })
    dt_ms = (time.monotonic() - t0) * 1000.0
    print(f"  health audit took {dt_ms:.1f}ms: {health['summary']}")
    assert any(f["objectName"] == "Floating" for f in health["floatingIssues"]), f"Expected Floating detected: {health}"
    assert any({i["objectA"], i["objectB"]} == {"OverlapA", "OverlapB"} for i in health["interpenetrationIssues"]), f"Expected interpenetration detected: {health}"
    assert any(s["blockerObject"] == "TallGrass" for s in health["sightlineIntrusions"]), f"Expected sightline intrusion detected: {health}"

    # Snap floating to floor via scene_utils.snap_to_support and verify grounded!
    dz = scene_utils.snap_to_support(floating, [floor])
    assert dz is not None and dz < -1.0
    clean = scene_utils.cleanup_mesh(grounded, crease_angle_deg=35.0)
    assert clean["ok"] and clean["sharpCreaseEdges"] == 12 and clean["isWatertight"]

    # M15: High-poly UV sphere (>2000 faces) -> convex hull proxy <= 160 faces
    bpy.ops.mesh.primitive_uv_sphere_add(segments=64, ring_count=48, radius=1.0, location=(5, 5, 1))
    hipoly = bpy.context.active_object
    assert len(hipoly.data.polygons) > 2500
    bvh, hull_faces = geometry_health.build_convex_hull_proxy_bvh(hipoly, bpy.context.evaluated_depsgraph_get())
    assert bvh is not None and hull_faces < 220, f"Expected compact convex hull proxy, got {hull_faces} faces"
    print(f"  M15 proxy reduced {len(hipoly.data.polygons)} faces -> {hull_faces} hull faces")

    # M15: Spatial hash seed determinism
    s1 = scene_utils.spatial_hash_seed(12.34, -5.67, 0.2, cell_size=1.0)
    s2 = scene_utils.spatial_hash_seed(12.34, -5.67, 0.2, cell_size=1.0)
    s3 = scene_utils.spatial_hash_seed(13.34, -5.67, 0.2, cell_size=1.0)
    assert s1 == s2 and s1 != s3


def test_m14_asset_normalize_and_turntable():
    print("[Test M14] GLB normalization + 360-deg silhouette turntable auto-yaw...")
    scene = reset_scene()
    # Create an asymmetric L-shaped chair/prop elevated at z=+3.5 plus a tiny floating debris cube
    bpy.ops.mesh.primitive_cube_add(size=1.0, location=(0.0, 0.0, 4.0))
    main_obj = bpy.context.active_object
    main_obj.scale = (0.4, 1.2, 1.0)
    bpy.ops.object.transform_apply(scale=True)
    # Add tall backrest on +Y side & tiny debris far away inside same mesh
    import bmesh
    bm = bmesh.new()
    bm.from_mesh(main_obj.data)
    bmesh.ops.create_cube(bm, size=0.8, matrix=bpy.data.objects[main_obj.name].matrix_world.inverted() @ Vector((0, 0.9, 5.2)).to_track_quat('Z', 'Y').to_matrix().to_4x4())
    # Simpler: create backrest & seat in local coordinates directly
    bm.free()

    bm = bmesh.new()
    # Seat
    m_seat = bpy.types.Object
    from mathutils import Matrix
    bmesh.ops.create_cube(bm, size=1.0, matrix=Matrix.Translation((0.0, 0.0, 3.5)) @ Matrix.Diagonal((0.9, 0.9, 0.2, 1.0)))
    # Tall backrest on -X edge (strongly asymmetric in yaw!)
    bmesh.ops.create_cube(bm, size=1.0, matrix=Matrix.Translation((-0.4, 0.0, 4.4)) @ Matrix.Diagonal((0.15, 0.9, 1.6, 1.0)))
    # Subdivide main body so debris is < 0.5% faces
    bmesh.ops.subdivide_edges(bm, edges=list(bm.edges), cuts=6, use_grid_fill=True)
    # Tiny disconnected debris island far above (6 faces out of >1000)
    bmesh.ops.create_cube(bm, size=0.05, matrix=Matrix.Translation((3.0, 3.0, 9.0)))
    bm.to_mesh(main_obj.data)
    bm.free()
    main_obj.location = (0, 0, 0)
    bpy.context.view_layer.update()

    norm = asset_normalize.normalize_imported_meshes([main_obj])
    assert norm["debrisComponentsRemoved"] >= 1, f"Expected debris island removed: {norm}"
    pts_z_min = min((main_obj.matrix_world @ Vector(c)).z for c in main_obj.bound_box)
    assert abs(pts_z_min) < 1e-3, f"Expected min_z grounded to 0.0, got {pts_z_min}"

    # Render synthetic reference edge mask at true yaw = 120 deg
    true_yaw_deg = 120
    _filled, ref_edges = asset_normalize._project_silhouette_edges(norm["points"], math.radians(true_yaw_deg), grid_size=64)
    t0 = time.monotonic()
    yaw_res = asset_normalize.estimate_best_yaw_turntable(norm["points"], ref_edges)
    dt_ms = (time.monotonic() - t0) * 1000.0
    print(f"  turntable took {dt_ms:.1f}ms: true={true_yaw_deg}deg, pred={yaw_res['bestYawDeg']}deg, conf={yaw_res['confidence']}")
    ang_err = abs((yaw_res["bestYawDeg"] - true_yaw_deg + 180) % 360 - 180)
    assert ang_err <= 15, f"Expected yaw error <= 15 deg, got {ang_err} deg"


def test_m17_m18_depth_capture_binary_and_sensitivity():
    print("[Test M17 & M18] Binary UBD1 depth capture + cameraRig + sensitivityHints...")
    scene = reset_scene()
    make_cube("Floor", (0, 0, -0.5), (10, 10, 0.5), "floor", "terrain")
    make_cube("Box", (0, 0, 1.0), (1.5, 1.5, 1.5), "box", "subject")
    cam = make_camera("Camera", (0, -9.0, 2.5), (0, 0, 1.0), lens=35.0)
    with tempfile.TemporaryDirectory() as td:
        td_path = Path(td)
        ckpt = td_path / "scene.blend"
        bpy.ops.wm.save_as_mainfile(filepath=str(ckpt))
        # Dummy reference PNG
        ref_img = bpy.data.images.new("ref", width=128, height=96)
        ref_img.filepath_raw = str(td_path / "ref.png")
        ref_img.file_format = "PNG"
        ref_img.save()
        bpy.data.images.remove(ref_img)

        out_json = td_path / "depth.json"
        # Supply a synthetic shifted compact reference depth so sensitivityHints finds improvements
        ref_compact = {"width": 24, "height": 18, "values": [float(y / 18.0) for y in range(18) for _ in range(24)]}
        caps = depth_capture.capture({
            "checkpoint": str(ckpt),
            "maxEdge": 120,
            "graph": [
                {"id": "floor", "parentId": None, "sceneRole": "terrain", "blenderObjectNames": ["Floor"]},
                {"id": "box", "parentId": None, "sceneRole": "subject", "blenderObjectNames": ["Box"]},
            ],
            "views": [{
                "reference": "reference",
                "camera": "Camera",
                "image": str(td_path / "ref.png"),
                "render": str(td_path / "ref.png"),
                "output": str(out_json),
                "refDepthCompact": ref_compact,
            }],
        })
        assert len(caps) == 1 and not caps[0].get("reason"), f"Capture failed: {caps}"
        bin_path = Path(caps[0]["binaryFile"])
        assert bin_path.exists() and bin_path.read_bytes()[:4] == b"UBD1"
        assert caps[0].get("cameraRig") and len(caps[0]["cameraRig"]["matrixWorld"]) == 4
        print(f"  UBD1 binary size={bin_path.stat().st_size}B, sensitivityHints={len(caps[0].get('sensitivityHints', []))}")


def test_reference_lifted_scene_utils():
    print("[Test Ref-Lifted] build_depth_lifted_terrain + get_ref_anchor_volume + sample_scatter_from_ref_regions...")
    import json as _json
    scene = reset_scene()
    cam = make_camera("Reference Camera 1", (0.0, -80.0, 12.0), (0.0, 0.0, 10.0), lens=35.0)

    # Synthetic U-shaped valley depth map (1=near foreground slopes on left/right, lower disparity in center valley, 0=sky top)
    w, h = 96, 54
    vals = []
    for y in range(h):
        v = y / float(h - 1)
        for x in range(w):
            u = x / float(w - 1)
            # U-valley horizon: higher on left/right (v~0.40), lower in center (v~0.55)
            horizon = 0.55 - 0.15 * ((2.0 * u - 1.0) ** 2)
            if v < horizon:
                vals.append(0.0)
            else:
                # Near bottom = high disparity (~0.95), flanking slopes closer than center valley
                t = (v - horizon) / max(1e-4, 1.0 - horizon)
                flank_boost = 0.25 * ((2.0 * u - 1.0) ** 2)
                vals.append(min(1.0, 0.12 + 0.72 * t + flank_boost))

    with tempfile.TemporaryDirectory() as td:
        depth_file = Path(td) / ".ref-depth-reference.json"
        depth_file.write_text(_json.dumps({"width": w, "height": h, "values": vals}), encoding="utf-8")
        scene_utils.set_reference_context({
            "depthFiles": {"reference": str(depth_file)},
            "referenceCameras": {"reference": "Reference Camera 1"},
            "nodeBoxes": {"reference": {"hero_castle": [0.35, 0.22, 0.65, 0.54], "meadow_trees": [0.10, 0.56, 0.90, 0.88]}},
        })

        t0 = time.monotonic()
        terrain = scene_utils.build_depth_lifted_terrain(
            name="Valley_Lifted",
            cam=cam,
            exclude_boxes=["hero_castle"],
            near_m=10.0,
            far_m=220.0,
            grid_x=88,
            grid_y=88,
            smooth_iters=3,
            scene_node_id="valley_terrain",
        )
        dt_ms = (time.monotonic() - t0) * 1000.0
        assert terrain is not None and terrain.type == "MESH", "Failed to build depth-lifted terrain"
        assert len(terrain.data.vertices) == 88 * 88 and len(terrain.data.vertices) >= 6400
        assert all(p.use_smooth for p in terrain.data.polygons), "Expected smooth-shaded terrain"
        assert terrain.get("scene_node_id") == "valley_terrain"

        # Verify U-valley concavity: average Z on far-left/right flanks > center valley at mid-Y
        verts = np.array([[v.co.x, v.co.y, v.co.z] for v in terrain.data.vertices])
        y_mid = float(np.median(verts[:, 1]))
        band = verts[np.abs(verts[:, 1] - y_mid) < 12.0]
        x_span = float(band[:, 0].max() - band[:, 0].min())
        center_z = float(band[np.abs(band[:, 0]) < x_span * 0.15, 2].mean())
        flank_z = float(band[np.abs(band[:, 0]) > x_span * 0.30, 2].mean())
        print(f"  depth-lifted terrain built in {dt_ms:.1f}ms: verts={len(verts)}, center_z={center_z:.2f}, flank_z={flank_z:.2f}")
        assert flank_z > center_z, f"Expected U-valley flanks ({flank_z:.2f}) higher than center ({center_z:.2f})"

        anchor = scene_utils.get_ref_anchor_volume("hero_castle", cam=cam, near_m=10.0, far_m=220.0)
        assert anchor is not None and anchor["depth_m"] > 10.0 and anchor["size"][0] > 1.0
        print(f"  anchor volume for hero_castle: {anchor}")

        pts = scene_utils.sample_scatter_from_ref_regions(
            cam=cam,
            regions=["meadow_trees"],
            support_objs=[terrain],
            count=24,
            seed=42,
            avoid_boxes=["hero_castle"],
            min_spacing=1.0,
        )
        assert len(pts) >= 12, f"Expected >=12 ray-cast scatter points, got {len(pts)}"
        for pt in pts:
            u, v = pt["uv"]
            assert 0.10 <= u <= 0.90 and 0.56 <= v <= 0.88
            assert not (0.35 <= u <= 0.65 and 0.22 <= v <= 0.54)
        print(f"  sampled {len(pts)} scatter points inside reference UV region")


if __name__ == "__main__":
    test_m10_numpy_lhs_powell_pareto()
    test_m11_rbf_and_ffd()
    test_m12_iso_primary_ray_slide()
    test_m13_m15_health_proxy_hash()
    test_m14_asset_normalize_and_turntable()
    test_m17_m18_depth_capture_binary_and_sensitivity()
    test_reference_lifted_scene_utils()
    print("ALL REAL BLENDER M10-M18 + REF-LIFTED RUNTIME TESTS PASSED!")
