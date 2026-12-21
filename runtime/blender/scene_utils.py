"""Generic reusable Blender helper library pre-injected as `scene_utils` (M16 + Reference-Lifted 3D).

Eliminates repetitive boilerplate and anchors 3D construction directly to reference evidence:
- aim_camera(cam, target_pt, roll_deg=0.0)
- dolly_zoom(cam, target_pt, new_lens_mm, keep_height=False)
- ray_slide_node(obj, cam, scale_lambda, scale_uniform=True)
- snap_to_support(obj, support_objs=None, sink_margin=0.0)
- project_node_box(obj_or_objs, cam=None, scene=None)
- cleanup_mesh(obj, merge_dist=1e-4, crease_angle_deg=35.0)
- spatial_hash_seed(x, y, z=0.0, cell_size=1.0, salt=0)
- build_depth_lifted_terrain(...)  # lift continuous terrain/support heightfield from reference depth
- get_ref_anchor_volume(...)       # compute 3D metric center & footprint from reference box + depth
- calibrate_metric_depth_from_anchors(...)  # calibrate disparity->meters (near_m, far_m) from 1+ real-world scale anchors
- solve_layout_from_anchors(...)   # solve mutually consistent 3D positions & sizes for all mapped nodes from anchors
- sample_scatter_from_ref_regions(...)  # cast camera rays through reference UV regions onto support mesh
"""

import json
import math
import os
import bpy
import numpy as np
from bpy_extras.object_utils import world_to_camera_view
from mathutils import Euler, Matrix, Vector
from mathutils.bvhtree import BVHTree

_REFERENCE_CONTEXT = {}


def set_reference_context(ctx):
    """Store read-only per-edit reference paths and frozen node boxes injected by SceneStore."""
    global _REFERENCE_CONTEXT
    _REFERENCE_CONTEXT = dict(ctx) if isinstance(ctx, dict) else {}
    return _REFERENCE_CONTEXT


def get_reference_context():
    """Return the active injected reference context dictionary."""
    return _REFERENCE_CONTEXT


def get_layout_anchor(node_id):
    """Return frozen 3D layout anchor metrics (center, dimensions, minZ, facingYawDeg, distanceToPrimaryCamera) for node_id, if established in layout."""
    anchors = _REFERENCE_CONTEXT.get("layoutAnchors")
    if not isinstance(anchors, dict):
        return None
    nodes = anchors.get("nodes")
    if isinstance(nodes, dict):
        entry = nodes.get(node_id)
        if isinstance(entry, dict):
            return dict(entry)
    return None

try:
    from geometry_health import cleanup_mesh as _health_cleanup_mesh, spatial_hash_seed as _health_spatial_hash
except ImportError:
    _health_cleanup_mesh = None
    _health_spatial_hash = None


def aim_camera(cam, target_pt, roll_deg=0.0):
    """Point a Blender camera (-Z forward, +Y up) cleanly at target_pt with optional roll."""
    target = Vector(target_pt)
    direction = target - cam.location
    if direction.length < 1e-5:
        return cam.rotation_euler
    cam.rotation_mode = "XYZ"
    quat = direction.to_track_quat("-Z", "Y")
    if abs(float(roll_deg)) > 1e-4:
        quat = quat @ Euler((0.0, 0.0, math.radians(float(roll_deg))), "XYZ").to_quaternion()
    cam.rotation_euler = quat.to_euler("XYZ")
    return cam.rotation_euler


def dolly_zoom(cam, target_pt, new_lens_mm, keep_height=False):
    """Adjust focal length and camera distance proportionally to preserve subject framing."""
    target = Vector(target_pt)
    old_lens = max(1e-3, float(cam.data.lens))
    clamped_lens = max(14.0, min(120.0, float(new_lens_mm)))
    ratio = clamped_lens / old_lens
    vec = cam.location - target
    if vec.length < 1e-4:
        cam.data.lens = clamped_lens
        return cam.location
    new_loc = target + vec * ratio
    if keep_height:
        new_loc.z = cam.location.z
    cam.location = new_loc
    cam.data.lens = clamped_lens
    aim_camera(cam, target)
    return cam.location


def ray_slide_node(obj_or_objs, cam, scale_lambda, scale_uniform=True):
    """M12 Iso-Primary-View Ray-Slide: translate along primary camera ray with optional uniform scale."""
    objs = list(obj_or_objs) if isinstance(obj_or_objs, (list, tuple, set)) else [obj_or_objs]
    objs = [o for o in objs if o is not None]
    if not objs or cam is None:
        return None
    cam_origin = cam.matrix_world.translation.copy()
    lam = max(0.1, min(5.0, float(scale_lambda)))
    pivot = sum((o.matrix_world.translation for o in objs), Vector((0.0, 0.0, 0.0))) / len(objs)
    ray_vec = pivot - cam_origin
    if ray_vec.length < 1e-4:
        return pivot
    new_pivot = cam_origin + ray_vec * lam
    if scale_uniform:
        chg = Matrix.Translation(new_pivot) @ Matrix.Scale(lam, 4) @ Matrix.Translation(-pivot)
    else:
        chg = Matrix.Translation(new_pivot - pivot)
    for obj in objs:
        obj.matrix_world = chg @ obj.matrix_world
    bpy.context.view_layer.update()
    return new_pivot


def snap_to_support(obj, support_objs=None, sink_margin=0.0):
    """Drop an object vertically onto the highest supporting mesh below its footprint."""
    if obj is None:
        return None
    bpy.context.view_layer.update()
    depsgraph = bpy.context.evaluated_depsgraph_get()
    scene = bpy.context.scene
    if support_objs is None:
        support_objs = [
            o for o in scene.objects
            if o != obj and o.type == "MESH" and not o.hide_render
            and o.get("scene_role") not in {"background_envelope", "volume_effect", "scatter_layer"}
        ]
    if not support_objs:
        return None

    pts = [obj.matrix_world @ Vector(c) for c in obj.bound_box] if obj.bound_box else [obj.matrix_world.translation]
    min_x = min(p.x for p in pts)
    max_x = max(p.x for p in pts)
    min_y = min(p.y for p in pts)
    max_y = max(p.y for p in pts)
    min_z = min(p.z for p in pts)
    max_z = max(p.z for p in pts)
    cx = 0.5 * (min_x + max_x)
    cy = 0.5 * (min_y + max_y)

    probes = [
        Vector((cx, cy, max_z + 1.0)),
        Vector((min_x + 0.2 * (max_x - min_x), min_y + 0.2 * (max_y - min_y), max_z + 1.0)),
        Vector((max_x - 0.2 * (max_x - min_x), max_y - 0.2 * (max_y - min_y), max_z + 1.0)),
    ]
    best_z = None
    for sup in support_objs:
        if sup.type != "MESH" or len(sup.data.polygons) == 0:
            continue
        try:
            bvh = BVHTree.FromObject(sup, depsgraph)
            mw = sup.matrix_world
            mw_inv = mw.inverted()
            local_dir = (mw_inv.to_3x3() @ Vector((0.0, 0.0, -1.0))).normalized()
        except Exception:
            continue
        for probe in probes:
            local_orig = mw_inv @ probe
            hit_local, _n, _idx, _d = bvh.ray_cast(local_orig, local_dir, 1000.0)
            if hit_local is not None:
                hit_world = mw @ hit_local
                if best_z is None or hit_world.z > best_z:
                    best_z = float(hit_world.z)
    if best_z is None:
        return None
    dz = (best_z - float(sink_margin)) - min_z
    obj.matrix_world.translation.z += dz
    bpy.context.view_layer.update()
    return round(dz, 4)


def project_node_box(obj_or_objs, cam=None, scene=None):
    """Return normalized [left, top, right, bottom] screen-space bounding box in [0, 1]."""
    sc = scene or bpy.context.scene
    camera = cam or sc.camera
    if camera is None:
        return None
    objs = list(obj_or_objs) if isinstance(obj_or_objs, (list, tuple, set)) else [obj_or_objs]
    bpy.context.view_layer.update()
    us, vs = [], []
    for obj in objs:
        if obj is None or obj.hide_render:
            continue
        corners = [obj.matrix_world @ Vector(c) for c in obj.bound_box] if obj.bound_box else [obj.matrix_world.translation]
        for pt in corners:
            c = world_to_camera_view(sc, camera, pt)
            if c.z > 0.01:
                us.append(max(0.0, min(1.0, float(c.x))))
                vs.append(max(0.0, min(1.0, float(1.0 - c.y))))
    if not us:
        return None
    return [round(min(us), 4), round(min(vs), 4), round(max(us), 4), round(max(vs), 4)]


def cleanup_mesh(obj, merge_dist=1e-4, crease_angle_deg=35.0):
    """Merge doubles, recalc normals, drop degenerate faces, and protect sharp creases."""
    if _health_cleanup_mesh is not None:
        return _health_cleanup_mesh(obj, merge_dist=merge_dist, crease_angle_deg=crease_angle_deg)
    import bmesh
    if obj is None or obj.type != "MESH" or obj.data is None:
        return {"ok": False, "reason": "Object is not a mesh."}
    bm = bmesh.new()
    try:
        bm.from_mesh(obj.data)
        bmesh.ops.remove_doubles(bm, verts=list(bm.verts), dist=float(merge_dist))
        if bm.faces:
            bmesh.ops.recalc_face_normals(bm, faces=list(bm.faces))
        bm.to_mesh(obj.data)
        obj.data.update()
        return {"ok": True, "objectName": obj.name}
    finally:
        bm.free()


def spatial_hash_seed(x, y, z=0.0, cell_size=1.0, salt=0):
    """Deterministic world-grid spatial hash seed invariant to local instance insertions."""
    if _health_spatial_hash is not None:
        return _health_spatial_hash(x, y, z=z, cell_size=cell_size, salt=salt)
    cs = max(1e-6, float(cell_size))
    ix = int(math.floor(float(x) / cs))
    iy = int(math.floor(float(y) / cs))
    iz = int(math.floor(float(z) / cs))
    h = ((ix * 73856093) ^ (iy * 19349663) ^ (iz * 83492791) ^ (int(salt) * 2654435761)) & 0xFFFFFFFF
    h = ((h ^ (h >> 16)) * 0x85EBCA6B) & 0xFFFFFFFF
    h = ((h ^ (h >> 13)) * 0xC2B2AE35) & 0xFFFFFFFF
    return (h ^ (h >> 16)) & 0xFFFFFFFF


def _resolve_camera(cam=None, reference="reference", scene=None):
    sc = scene or bpy.context.scene
    if isinstance(cam, str):
        obj = bpy.data.objects.get(cam)
        if obj is not None and obj.type == "CAMERA":
            return obj
    if cam is not None and getattr(cam, "type", None) == "CAMERA":
        return cam
    cam_map = _REFERENCE_CONTEXT.get("referenceCameras") or {}
    cam_name = cam_map.get(reference)
    if cam_name:
        obj = bpy.data.objects.get(cam_name)
        if obj is not None and obj.type == "CAMERA":
            return obj
    return sc.camera


def _resolve_ref_box(node_id_or_box, reference="reference"):
    if isinstance(node_id_or_box, str):
        boxes = (_REFERENCE_CONTEXT.get("nodeBoxes") or {}).get(reference) or {}
        found = boxes.get(node_id_or_box)
        if found and len(found) == 4:
            return [float(v) for v in found]
        return None
    if isinstance(node_id_or_box, (list, tuple)) and len(node_id_or_box) == 4 and all(isinstance(v, (int, float)) for v in node_id_or_box):
        return [float(v) for v in node_id_or_box]
    return None


def load_reference_depth(reference="reference", ref_depth_path=None):
    """Load precomputed monocular reference depth map as (height, width) float32 disparity in [0, 1]."""
    path = ref_depth_path or (_REFERENCE_CONTEXT.get("depthFiles") or {}).get(reference)
    if not path or not os.path.isfile(path):
        return None
    with open(path, "r", encoding="utf-8") as fh:
        payload = json.load(fh)
    w = int(payload.get("width") or 0)
    h = int(payload.get("height") or 0)
    vals = payload.get("values")
    if w <= 0 or h <= 0 or not isinstance(vals, list) or len(vals) != w * h:
        return None
    arr = np.asarray(vals, dtype=np.float32).reshape((h, w))
    return np.clip(arr, 0.0, 1.0)


def _camera_ray_basis(cam, scene=None):
    """Return (origin, top_left_vec, right_vec, down_vec) in world space for normalized (u, v) in [0, 1]."""
    sc = scene or bpy.context.scene
    bpy.context.view_layer.update()
    frame = cam.data.view_frame(scene=sc)
    mw = cam.matrix_world
    # Blender view_frame order: [0]=top-right, [1]=bottom-right, [2]=bottom-left, [3]=top-left
    tr = mw @ frame[0]
    br = mw @ frame[1]
    bl = mw @ frame[2]
    tl = mw @ frame[3]
    origin = mw.translation.copy()
    v_tl = tl - origin
    v_right = tr - tl
    v_down = bl - tl
    fwd = (mw.to_3x3() @ Vector((0.0, 0.0, -1.0))).normalized()
    return origin, v_tl, v_right, v_down, fwd


def _disparity_to_meters(disp, near_m=8.0, far_m=240.0):
    """Convert normalized disparity in [0, 1] (1=near, 0=far) to metric forward Z distance."""
    near_v = max(0.2, float(near_m))
    far_v = max(near_v + 1.0, float(far_m))
    inv_near = 1.0 / near_v
    inv_far = 1.0 / far_v
    d = np.clip(disp, 0.0, 1.0)
    inv_z = inv_far + d * (inv_near - inv_far)
    return 1.0 / np.maximum(inv_z, 1e-6)


def get_metric_calibration(reference="reference"):
    """Return cached metric depth calibration dict for reference, if set."""
    cal_map = _REFERENCE_CONTEXT.get("metricCalibration")
    if isinstance(cal_map, dict):
        entry = cal_map.get(reference)
        if isinstance(entry, dict):
            return dict(entry)
    return None


def _resolve_metric_depth_range(reference="reference", near_m=None, far_m=None):
    cal = get_metric_calibration(reference) or {}
    resolved_near = float(near_m) if near_m is not None else float(cal.get("near_m", 8.0))
    resolved_far = float(far_m) if far_m is not None else float(cal.get("far_m", 240.0))
    resolved_near = max(0.2, resolved_near)
    resolved_far = max(resolved_near + 1.0, resolved_far)
    return resolved_near, resolved_far


def _sample_box_disparity(depth_map, box, sky_thresh=0.05):
    """Return eroded median non-sky disparity in [0, 1] for normalized box [l, t, r, b], or None."""
    if depth_map is None or box is None:
        return None
    l, t, r, b = [max(0.0, min(1.0, float(v))) for v in box]
    h, w = depth_map.shape
    bw = r - l
    bh = b - t
    x0 = max(0, min(w - 1, int(round((l + 0.15 * bw) * (w - 1)))))
    x1 = max(x0 + 1, min(w, int(round((r - 0.15 * bw) * w))))
    y0 = max(0, min(h - 1, int(round((t + 0.15 * bh) * (h - 1)))))
    y1 = max(y0 + 1, min(h, int(round((b - 0.15 * bh) * h))))
    patch = depth_map[y0:y1, x0:x1]
    valid = patch[patch > float(sky_thresh)]
    if valid.size == 0:
        fx0 = max(0, min(w - 1, int(round(l * (w - 1)))))
        fx1 = max(fx0 + 1, min(w, int(round(r * w))))
        fy0 = max(0, min(h - 1, int(round(t * (h - 1)))))
        fy1 = max(fy0 + 1, min(h, int(round(b * h))))
        full_patch = depth_map[fy0:fy1, fx0:fx1]
        valid = full_patch[full_patch > float(sky_thresh)]
        if valid.size == 0:
            # Preserve distant non-sky landmarks whose normalized disparity is very small (e.g. 0.005-0.049).
            low_thresh = min(float(sky_thresh), 0.002)
            valid = patch[patch > low_thresh]
            if valid.size == 0:
                valid = full_patch[full_patch > low_thresh]
    if valid.size == 0:
        return None
    return float(np.median(valid))


def calibrate_metric_depth_from_anchors(
    anchors,
    cam=None,
    reference="reference",
    ref_depth_path=None,
    camera_height_m=None,
    default_near_m=None,
    max_far_m=2500.0,
    sky_thresh=0.05,
):
    """Calibrate relative disparity -> metric forward Z (near_m, far_m) from 1+ real-world scale anchors.

    anchors: list of dicts like {"node_id": "castle", "height_m": 38.0} (also accepts width_m, depth_m,
    or explicit box=[l, t, r, b]), or a dict mapping node_id -> height_m.
    Caches the solved (near_m, far_m) in _REFERENCE_CONTEXT["metricCalibration"][reference] so subsequent
    calls to get_ref_anchor_volume() and build_depth_lifted_terrain() inherit it automatically.
    """
    camera = _resolve_camera(cam=cam, reference=reference)
    if camera is None:
        return None
    depth_map = load_reference_depth(reference=reference, ref_depth_path=ref_depth_path)
    origin, v_tl, v_right, v_down, fwd = _camera_ray_basis(camera)

    def _unit_pt(u, v):
        ray = v_tl + v_right * float(u) + v_down * float(v)
        proj = max(1e-4, float(ray.dot(fwd)))
        return ray * (1.0 / proj)

    raw_list = []
    if isinstance(anchors, dict):
        for nid, val in anchors.items():
            if isinstance(val, dict):
                entry = dict(val)
                entry.setdefault("node_id", nid)
                raw_list.append(entry)
            elif isinstance(val, (int, float)) and val > 0:
                raw_list.append({"node_id": str(nid), "height_m": float(val)})
    elif isinstance(anchors, (list, tuple)):
        for item in anchors:
            if isinstance(item, dict):
                raw_list.append(dict(item))

    resolved = []
    for item in raw_list:
        ref_key = item.get("box") if item.get("box") is not None else item.get("node_id")
        box = _resolve_ref_box(ref_key, reference=reference)
        if box is None:
            continue
        l, t, r, b = [max(0.0, min(1.0, float(v))) for v in box]
        if r <= l + 1e-4 or b <= t + 1e-4:
            continue
        pt_tl = _unit_pt(l, t)
        pt_tr = _unit_pt(r, t)
        pt_bl = _unit_pt(l, b)
        span_w = max(1e-4, float((pt_tr - pt_tl).length))
        span_h = max(1e-4, float((pt_bl - pt_tl).length))
        target_z = None
        basis = None
        if item.get("depth_m") is not None and float(item["depth_m"]) > 0.1:
            target_z = float(item["depth_m"])
            basis = "depth_m"
        elif item.get("height_m") is not None and float(item["height_m"]) > 0.02:
            target_z = float(item["height_m"]) / span_h
            basis = "height_m"
        elif item.get("width_m") is not None and float(item["width_m"]) > 0.02:
            target_z = float(item["width_m"]) / span_w
            basis = "width_m"
        if target_z is None:
            continue
        disp = _sample_box_disparity(depth_map, box, sky_thresh=sky_thresh)
        resolved.append({
            "node_id": item.get("node_id"),
            "box": [round(l, 4), round(t, 4), round(r, 4), round(b, 4)],
            "basis": basis,
            "target_height_m": float(item["height_m"]) if item.get("height_m") is not None else None,
            "target_width_m": float(item["width_m"]) if item.get("width_m") is not None else None,
            "span_w": span_w,
            "span_h": span_h,
            "target_depth_m": target_z,
            "disparity": disp,
        })

    if not resolved:
        return None

    with_disp = [r for r in resolved if r["disparity"] is not None]
    fit_points = [(r["disparity"], 1.0 / r["target_depth_m"], r.get("node_id") or "anchor") for r in with_disp]

    # Optional ground-plane near point from camera height above foreground ground (u=0.5, v=0.92).
    if camera_height_m is not None and float(camera_height_m) > 0.1 and depth_map is not None:
        g_ray = v_tl + v_right * 0.5 + v_down * 0.92
        g_ray_n = g_ray.normalized()
        if g_ray_n.z < -0.025:
            g_dist = float(camera_height_m) / (-g_ray_n.z)
            g_z = max(0.5, g_dist * max(0.1, float(g_ray_n.dot(fwd))))
            g_disp = _sample_box_disparity(depth_map, [0.35, 0.86, 0.65, 0.98], sky_thresh=sky_thresh)
            if g_disp is not None and g_z < max_far_m:
                fit_points.append((g_disp, 1.0 / g_z, "camera_ground"))

    max_far = max(20.0, float(max_far_m))
    min_inv_far = 1.0 / max_far
    focal_hint = None
    mode = "single_anchor"
    ds = [p[0] for p in fit_points]
    if len(fit_points) >= 2 and (max(ds) - min(ds)) >= 0.06:
        mode = "multi_anchor_fit"
        d_arr = np.asarray(ds, dtype=np.float64)
        iz_arr = np.asarray([p[1] for p in fit_points], dtype=np.float64)
        d_mean = float(np.mean(d_arr))
        iz_mean = float(np.mean(iz_arr))
        var_d = float(np.sum((d_arr - d_mean) ** 2))
        slope_raw = float(np.sum((d_arr - d_mean) * (iz_arr - iz_mean))) / max(var_d, 1e-9)
        if slope_raw <= 1e-6:
            focal_hint = (
                "Anchor heights/boxes conflict with reference depth ordering (farther anchor appears closer). "
                "Verify anchor height_m values and 2D boxes; falling back to primary anchor with default near ratio."
            )
            mode = "single_anchor_fallback"
        else:
            intercept = iz_mean - slope_raw * d_mean
            inv_far = max(min_inv_far, intercept)
            inv_near = max(inv_far + 1e-4, intercept + slope_raw)
            near_m = max(0.3, min(1.0 / inv_near, max_far - 1.0))
            far_m = max(near_m + 1.0, min(1.0 / inv_far, max_far))
            if far_m >= max_far * 0.99:
                focal_hint = "Anchor pair implies a very deep horizon (clamped to max_far_m); check whether lens is slightly too long or near anchor is too small."
    if mode != "multi_anchor_fit":
        primary = with_disp[0] if with_disp else resolved[0]
        z0 = primary["target_depth_m"]
        d0 = primary["disparity"] if primary["disparity"] is not None else 0.35
        d0 = max(0.005, min(0.95, float(d0)))
        if default_near_m is not None and float(default_near_m) > 0.2:
            near_m = min(float(default_near_m), max(0.3, z0 * 0.75))
        else:
            near_m = max(0.5, min(z0 * 0.16, 12.0 if z0 > 30.0 else z0 * 0.25))
        inv_near = 1.0 / near_m
        inv_z0 = 1.0 / max(0.3, z0)
        inv_far = (inv_z0 - d0 * inv_near) / max(0.05, 1.0 - d0)
        if inv_far <= min_inv_far:
            inv_far = min_inv_far
            inv_near = max(inv_far + 1e-4, (inv_z0 - (1.0 - d0) * inv_far) / d0)
            near_m = max(0.3, 1.0 / inv_near)
        far_m = max(near_m + 1.0, min(1.0 / inv_far, max_far))

    diagnostics = []
    for r in resolved:
        pred_z = float(_disparity_to_meters(r["disparity"], near_m=near_m, far_m=far_m)) if r["disparity"] is not None else r["target_depth_m"]
        pred_h = pred_z * r["span_h"]
        pred_w = pred_z * r["span_w"]
        diagnostics.append({
            "node_id": r["node_id"],
            "basis": r["basis"],
            "disparity": round(r["disparity"], 4) if r["disparity"] is not None else None,
            "target_depth_m": round(r["target_depth_m"], 2),
            "fitted_depth_m": round(pred_z, 2),
            "target_height_m": round(r["target_height_m"], 2) if r["target_height_m"] is not None else None,
            "fitted_height_m": round(pred_h, 2),
            "fitted_width_m": round(pred_w, 2),
        })

    result = {
        "reference": reference,
        "camera": camera.name,
        "lens_mm": round(float(getattr(camera.data, "lens", 35.0)), 2),
        "mode": mode,
        "near_m": round(float(near_m), 3),
        "far_m": round(float(far_m), 3),
        "anchors": diagnostics,
    }
    if focal_hint:
        result["focal_hint"] = focal_hint
    _REFERENCE_CONTEXT.setdefault("metricCalibration", {})[reference] = result
    return result


def solve_layout_from_anchors(
    anchors,
    node_ids=None,
    cam=None,
    reference="reference",
    ref_depth_path=None,
    camera_height_m=None,
    default_near_m=None,
    max_far_m=2500.0,
    sky_thresh=0.05,
):
    """Calibrate disparity->meters from anchors and compute self-consistent 3D volumes for all mapped nodes."""
    cal = calibrate_metric_depth_from_anchors(
        anchors=anchors,
        cam=cam,
        reference=reference,
        ref_depth_path=ref_depth_path,
        camera_height_m=camera_height_m,
        default_near_m=default_near_m,
        max_far_m=max_far_m,
        sky_thresh=sky_thresh,
    )
    if cal is None:
        return None
    if node_ids is None:
        boxes = (_REFERENCE_CONTEXT.get("nodeBoxes") or {}).get(reference) or {}
        node_ids = list(boxes.keys())
    nodes = {}
    for nid in node_ids:
        vol = get_ref_anchor_volume(
            nid,
            cam=cam,
            reference=reference,
            ref_depth_path=ref_depth_path,
            near_m=cal["near_m"],
            far_m=cal["far_m"],
            sky_thresh=sky_thresh,
        )
        if vol is not None:
            nodes[str(nid)] = vol
    return {"calibration": cal, "nodes": nodes}


def _inpaint_2d(field, valid_mask, iters=32):
    """Pure-NumPy iterative harmonic inpainting to fill masked or sparse 2D grid cells."""
    out = np.array(field, dtype=np.float32, copy=True)
    valid = np.asarray(valid_mask, dtype=bool)
    if valid.all():
        return out
    if not valid.any():
        return np.zeros_like(out)
    fill_val = float(np.median(out[valid]))
    out[~valid] = fill_val
    for _ in range(max(1, int(iters))):
        padded = np.pad(out, 1, mode="edge")
        avg = 0.25 * (padded[:-2, 1:-1] + padded[2:, 1:-1] + padded[1:-1, :-2] + padded[1:-1, 2:])
        out[~valid] = avg[~valid]
    return out


def get_ref_anchor_volume(
    node_id_or_box,
    cam=None,
    reference="reference",
    ref_depth_path=None,
    near_m=None,
    far_m=None,
    sky_thresh=0.05,
):
    """Unproject a reference box + eroded reference depth into a 3D metric anchor volume.

    Returns dict with center, base_center, size (width_m, depth_m, height_m), depth_m,
    disparity, box, and ray_dir in world coordinates.
    """
    box = _resolve_ref_box(node_id_or_box, reference=reference)
    camera = _resolve_camera(cam=cam, reference=reference)
    if box is None or camera is None:
        return None
    l, t, r, b = [max(0.0, min(1.0, float(v))) for v in box]
    if r <= l + 1e-4 or b <= t + 1e-4:
        return None

    depth_map = load_reference_depth(reference=reference, ref_depth_path=ref_depth_path)
    sampled = _sample_box_disparity(depth_map, box, sky_thresh=sky_thresh)
    disparity = sampled if sampled is not None else 0.35

    resolved_near, resolved_far = _resolve_metric_depth_range(reference=reference, near_m=near_m, far_m=far_m)
    depth_m = float(_disparity_to_meters(disparity, near_m=resolved_near, far_m=resolved_far))
    origin, v_tl, v_right, v_down, fwd = _camera_ray_basis(camera)

    def _pt_at_depth(u, v):
        ray = v_tl + v_right * float(u) + v_down * float(v)
        proj = max(1e-4, float(ray.dot(fwd)))
        return origin + ray * (depth_m / proj)

    uc = 0.5 * (l + r)
    vc = 0.5 * (t + b)
    center = _pt_at_depth(uc, vc)
    base_center = _pt_at_depth(uc, b)
    pt_tl = _pt_at_depth(l, t)
    pt_tr = _pt_at_depth(r, t)
    pt_bl = _pt_at_depth(l, b)
    width_m = float((pt_tr - pt_tl).length)
    height_m = float((pt_bl - pt_tl).length)
    depth_est = max(0.5, 0.5 * width_m)
    ray_dir = (center - origin).normalized()
    return {
        "center": [round(center.x, 3), round(center.y, 3), round(center.z, 3)],
        "base_center": [round(base_center.x, 3), round(base_center.y, 3), round(base_center.z, 3)],
        "size": [round(width_m, 3), round(depth_est, 3), round(height_m, 3)],
        "depth_m": round(depth_m, 3),
        "disparity": round(disparity, 4),
        "box": [round(l, 4), round(t, 4), round(r, 4), round(b, 4)],
        "ray_dir": [round(ray_dir.x, 4), round(ray_dir.y, 4), round(ray_dir.z, 4)],
    }


def build_depth_lifted_terrain(
    name="Depth_Lifted_Terrain",
    cam=None,
    reference="reference",
    ref_depth_path=None,
    exclude_boxes=None,
    near_m=None,
    far_m=None,
    grid_x=96,
    grid_y=96,
    smooth_iters=3,
    sky_thresh=0.05,
    skirt_margin=0.22,
    micro_relief=0.35,
    scene_node_id=None,
):
    """Lift a continuous smooth terrain/support heightfield directly from the reference depth map.

    Masks sky and optional exclude_boxes (hero buildings/objects), inpaints ground depth underneath,
    unprojects pixels through the active camera into world (X, Y, Z), and fits a regular smooth mesh.
    """
    camera = _resolve_camera(cam=cam, reference=reference)
    depth_map = load_reference_depth(reference=reference, ref_depth_path=ref_depth_path)
    if camera is None or depth_map is None:
        return None

    h, w = depth_map.shape
    ground_mask = depth_map > float(sky_thresh)
    for item in (exclude_boxes or []):
        box = _resolve_ref_box(item, reference=reference)
        if not box:
            continue
        l, t, r, b = [max(0.0, min(1.0, float(v))) for v in box]
        x0 = max(0, int(math.floor(l * w)))
        x1 = min(w, int(math.ceil(r * w)))
        y0 = max(0, int(math.floor(t * h)))
        y1 = min(h, int(math.ceil(b * h)))
        if x1 > x0 and y1 > y0:
            ground_mask[y0:y1, x0:x1] = False

    if int(np.count_nonzero(ground_mask)) < 32:
        ground_mask = depth_map > float(sky_thresh)
    if int(np.count_nonzero(ground_mask)) < 16:
        return None

    # Inpaint disparity smoothly under excluded foreground/midground subjects
    non_sky = depth_map > float(sky_thresh)
    disp_filled = _inpaint_2d(depth_map, ground_mask, iters=36)
    resolved_near, resolved_far = _resolve_metric_depth_range(reference=reference, near_m=near_m, far_m=far_m)
    z_map = _disparity_to_meters(disp_filled, near_m=resolved_near, far_m=resolved_far)

    # Vectorized camera ray unprojection for all non-sky pixels
    us = np.linspace(0.0, 1.0, w, dtype=np.float32)
    vs = np.linspace(0.0, 1.0, h, dtype=np.float32)
    uu, vv = np.meshgrid(us, vs)
    origin, v_tl, v_right, v_down, fwd = _camera_ray_basis(camera)
    orig_np = np.array([origin.x, origin.y, origin.z], dtype=np.float32)
    tl_np = np.array([v_tl.x, v_tl.y, v_tl.z], dtype=np.float32)
    right_np = np.array([v_right.x, v_right.y, v_right.z], dtype=np.float32)
    down_np = np.array([v_down.x, v_down.y, v_down.z], dtype=np.float32)
    fwd_np = np.array([fwd.x, fwd.y, fwd.z], dtype=np.float32)

    rays = (
        tl_np[None, None, :]
        + uu[:, :, None] * right_np[None, None, :]
        + vv[:, :, None] * down_np[None, None, :]
    )
    proj = np.maximum(1e-4, np.sum(rays * fwd_np[None, None, :], axis=-1))
    world_pts = orig_np[None, None, :] + rays * (z_map / proj)[:, :, None]

    sample_pts = world_pts[non_sky]
    xs = sample_pts[:, 0]
    ys = sample_pts[:, 1]
    zs = sample_pts[:, 2]

    # Trim extreme 1% XY outliers to keep grid density focused on the visible scene
    x_min, x_max = float(np.percentile(xs, 1)), float(np.percentile(xs, 99))
    y_min, y_max = float(np.percentile(ys, 1)), float(np.percentile(ys, 99))
    span_x = max(4.0, x_max - x_min)
    span_y = max(4.0, y_max - y_min)
    pad = max(0.0, float(skirt_margin))
    gx_min = x_min - span_x * pad
    gx_max = x_max + span_x * pad
    gy_min = y_min - span_y * pad
    gy_max = y_max + span_y * pad

    nx = max(16, int(grid_x))
    ny = max(16, int(grid_y))
    ix = np.clip(((xs - gx_min) / max(1e-5, gx_max - gx_min) * (nx - 1)).astype(np.int32), 0, nx - 1)
    iy = np.clip(((ys - gy_min) / max(1e-5, gy_max - gy_min) * (ny - 1)).astype(np.int32), 0, ny - 1)

    z_sum = np.zeros((ny, nx), dtype=np.float64)
    z_cnt = np.zeros((ny, nx), dtype=np.int32)
    np.add.at(z_sum, (iy, ix), zs.astype(np.float64))
    np.add.at(z_cnt, (iy, ix), 1)
    has_val = z_cnt > 0
    z_grid = np.zeros((ny, nx), dtype=np.float32)
    z_grid[has_val] = (z_sum[has_val] / z_cnt[has_val]).astype(np.float32)
    z_grid = _inpaint_2d(z_grid, has_val, iters=max(32, max(nx, ny) // 2))

    # Laplacian smoothing to remove depth-model staircasing while preserving macro slopes/ridges
    for _ in range(max(0, int(smooth_iters))):
        p = np.pad(z_grid, 1, mode="edge")
        z_grid = 0.5 * z_grid + 0.125 * (p[:-2, 1:-1] + p[2:, 1:-1] + p[1:-1, :-2] + p[1:-1, 2:])

    grid_xs = np.linspace(gx_min, gx_max, nx, dtype=np.float32)
    grid_ys = np.linspace(gy_min, gy_max, ny, dtype=np.float32)
    gxx, gyy = np.meshgrid(grid_xs, grid_ys)

    # Deterministic subtle multi-frequency micro-relief so smooth terrain retains crisp natural ridges
    amp = max(0.0, float(micro_relief))
    if amp > 1e-4:
        freq1 = 2.0 * math.pi / max(6.0, min(span_x, span_y) * 0.18)
        freq2 = freq1 * 2.37
        ridge = np.abs(np.sin(gxx * freq1 + 0.7 * np.cos(gyy * freq1 * 0.8)))
        detail = np.sin(gxx * freq2 - gyy * freq2 * 0.65) * 0.45
        z_grid = z_grid + amp * ((1.0 - ridge) * 0.65 + detail * 0.35).astype(np.float32)

    verts = np.stack([gxx.ravel(), gyy.ravel(), z_grid.ravel()], axis=-1).tolist()
    faces = []
    for j in range(ny - 1):
        row0 = j * nx
        row1 = row0 + nx
        for i in range(nx - 1):
            faces.append((row0 + i, row0 + i + 1, row1 + i + 1, row1 + i))

    existing = bpy.data.objects.get(name)
    if existing is not None:
        bpy.data.objects.remove(existing, do_unlink=True)
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata(verts, [], faces)
    for poly in mesh.polygons:
        poly.use_smooth = True
    mesh.update()
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.scene.collection.objects.link(obj)
    if scene_node_id:
        obj["scene_node_id"] = str(scene_node_id)
    bpy.context.view_layer.update()
    return obj


def _point_in_poly_2d(u, v, poly):
    inside = False
    n = len(poly)
    j = n - 1
    for i in range(n):
        xi, yi = float(poly[i][0]), float(poly[i][1])
        xj, yj = float(poly[j][0]), float(poly[j][1])
        if ((yi > v) != (yj > v)) and (u < (xj - xi) * (v - yi) / ((yj - yi) + 1e-12) + xi):
            inside = not inside
        j = i
    return inside


def _point_in_region(u, v, region):
    if isinstance(region, (list, tuple)) and len(region) == 4 and all(isinstance(x, (int, float)) for x in region):
        return region[0] <= u <= region[2] and region[1] <= v <= region[3]
    if isinstance(region, (list, tuple)) and len(region) >= 3 and isinstance(region[0], (list, tuple)):
        return _point_in_poly_2d(u, v, region)
    return False


def sample_scatter_from_ref_regions(
    cam=None,
    regions=None,
    support_objs=None,
    count=60,
    seed=0,
    avoid_boxes=None,
    min_spacing=0.5,
    reference="reference",
    max_distance=600.0,
):
    """Cast stratified camera rays through reference UV boxes/polygons onto support meshes.

    Returns deterministic list of {"location": (x,y,z), "normal": (nx,ny,nz), "uv": (u,v), "seed": int}.
    """
    camera = _resolve_camera(cam=cam, reference=reference)
    if camera is None or not regions:
        return []

    resolved_regions = []
    for reg in regions:
        if isinstance(reg, str):
            box = _resolve_ref_box(reg, reference=reference)
            if box:
                resolved_regions.append(box)
        elif isinstance(reg, (list, tuple)) and len(reg) >= 3:
            resolved_regions.append(reg)
    if not resolved_regions:
        return []

    resolved_avoid = []
    for item in (avoid_boxes or []):
        box = _resolve_ref_box(item, reference=reference)
        if box:
            resolved_avoid.append(box)

    sc = bpy.context.scene
    bpy.context.view_layer.update()
    depsgraph = bpy.context.evaluated_depsgraph_get()
    if support_objs is None:
        support_objs = [
            o for o in sc.objects
            if o.type == "MESH" and not o.hide_render and len(o.data.polygons) > 0
            and o.get("scene_role") not in {"background_envelope", "volume_effect", "scatter_layer"}
        ]
    if not support_objs:
        return []

    bvhs = []
    for sup in support_objs:
        if sup is None or sup.type != "MESH" or len(sup.data.polygons) == 0:
            continue
        try:
            mw = sup.matrix_world.copy()
            bvhs.append((BVHTree.FromObject(sup, depsgraph), mw, mw.inverted(), mw.to_3x3().inverted().transposed()))
        except Exception:
            continue
    if not bvhs:
        return []

    origin, v_tl, v_right, v_down, _fwd = _camera_ray_basis(camera, scene=sc)
    rng = np.random.default_rng(int(seed) & 0xFFFFFFFF)
    target_count = max(1, int(count))
    min_sq = max(0.0, float(min_spacing)) ** 2
    max_dist = max(1.0, float(max_distance))

    # Compute bounding boxes of each region to sample efficiently
    region_bounds = []
    for reg in resolved_regions:
        if len(reg) == 4 and all(isinstance(x, (int, float)) for x in reg):
            l, t, r, b = [max(0.0, min(1.0, float(v))) for v in reg]
        else:
            us_r = [max(0.0, min(1.0, float(p[0]))) for p in reg]
            vs_r = [max(0.0, min(1.0, float(p[1]))) for p in reg]
            l, t, r, b = min(us_r), min(vs_r), max(us_r), max(vs_r)
        area = max(1e-6, (r - l) * (b - t))
        region_bounds.append((reg, l, t, r, b, area))

    weights = np.array([rb[5] for rb in region_bounds], dtype=np.float64)
    weights /= weights.sum()
    max_attempts = target_count * 12
    results = []
    accepted_pts = []

    for _ in range(max_attempts):
        if len(results) >= target_count:
            break
        ridx = int(rng.choice(len(region_bounds), p=weights))
        reg, l, t, r, b, _area = region_bounds[ridx]
        u = float(rng.uniform(l, r))
        v = float(rng.uniform(t, b))
        if not _point_in_region(u, v, reg):
            continue
        if any(ab[0] <= u <= ab[2] and ab[1] <= v <= ab[3] for ab in resolved_avoid):
            continue

        ray_dir = (v_tl + v_right * u + v_down * v).normalized()
        best_hit = None
        best_norm = None
        best_dist = max_dist
        for bvh, mw, mw_inv, norm_mat in bvhs:
            local_orig = mw_inv @ origin
            local_dir = (mw_inv.to_3x3() @ ray_dir).normalized()
            hit_local, norm_local, _face_idx, _d = bvh.ray_cast(local_orig, local_dir, max_dist)
            if hit_local is not None:
                hit_world = mw @ hit_local
                dist = (hit_world - origin).length
                if 0.1 < dist < best_dist:
                    best_dist = dist
                    best_hit = hit_world
                    best_norm = (norm_mat @ norm_local).normalized()
        if best_hit is None:
            continue
        if min_sq > 0.0 and any((best_hit - prev).length_squared < min_sq for prev in accepted_pts):
            continue
        accepted_pts.append(best_hit)
        results.append({
            "location": (round(best_hit.x, 4), round(best_hit.y, 4), round(best_hit.z, 4)),
            "normal": (round(best_norm.x, 4), round(best_norm.y, 4), round(best_norm.z, 4)),
            "uv": (round(u, 4), round(v, 4)),
            "seed": spatial_hash_seed(best_hit.x, best_hit.y, best_hit.z, salt=int(seed)),
        })
    return results
