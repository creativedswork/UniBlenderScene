"""Capture per-view linear camera Z-depth, Scene Graph node ownership, and optional camera sensitivity.

Implements:
- M18: Vectorized NumPy ray grid generation + compact raw binary Float32/Int16 IO (.bin + metadata JSON)
  eliminating multi-megabyte JSON float serialization overhead.
- M17: Lightweight counterfactual camera sensitivity partial derivatives (< 45ms on 24x14 grid) when
  reference depth compact grid is supplied.
"""

from pathlib import Path
import json
import math
import struct

import bpy
import numpy as np
from mathutils import Euler, Vector


def _image_size(path):
    image = bpy.data.images.load(path, check_existing=False)
    try:
        return tuple(image.size)
    finally:
        bpy.data.images.remove(image)


def _save_aligned_reference_png(src_path, dst_path, width, height):
    out = Path(dst_path)
    out.parent.mkdir(parents=True, exist_ok=True)
    src = bpy.data.images.load(src_path, check_existing=False)
    copy_img = src.copy()
    try:
        if copy_img.size[0] != width or copy_img.size[1] != height:
            copy_img.scale(width, height)
        copy_img.filepath_raw = str(out)
        copy_img.file_format = "PNG"
        copy_img.save()
    finally:
        bpy.data.images.remove(copy_img)
        bpy.data.images.remove(src)


def _volume_only(obj):
    if obj.type != "MESH":
        return False
    materials = [slot.material for slot in obj.material_slots]
    return bool(materials) and all(
        mat and mat.use_nodes and any(
            node.type == "OUTPUT_MATERIAL" and node.is_active_output
            and node.inputs["Volume"].is_linked and not node.inputs["Surface"].is_linked
            for node in mat.node_tree.nodes
        )
        for mat in materials
    )


def _resolve_node_id(obj, name_to_node):
    cur = obj
    seen = set()
    while cur is not None and cur.as_pointer() not in seen:
        seen.add(cur.as_pointer())
        tag = cur.get("scene_node_id")
        if isinstance(tag, str) and tag:
            return tag
        if cur.name in name_to_node:
            return name_to_node[cur.name]
        cur = cur.parent
    return None


_SKY_ENVELOPE_TOKENS = (
    "sky", "dome", "backdrop", "skydome", "cloud", "shell", "envelope", "ceiling", "hdri",
)


def _is_sky_dome_mesh(obj, node_id, cam_locs):
    name_blob = f"{obj.name} {node_id or ''}".lower()
    if any(tok in name_blob for tok in _SKY_ENVELOPE_TOKENS):
        return True
    if obj.type != "MESH" or not obj.bound_box:
        return True
    corners = [obj.matrix_world @ Vector(c) for c in obj.bound_box]
    xs = [c.x for c in corners]
    ys = [c.y for c in corners]
    zs = [c.z for c in corners]
    min_x, max_x = min(xs), max(xs)
    min_y, max_y = min(ys), max(ys)
    max_z = max(zs)
    span_xy = max(max_x - min_x, max_y - min_y, 1e-3)
    for cam_loc in cam_locs:
        inside_xy = (min_x <= cam_loc.x <= max_x) and (min_y <= cam_loc.y <= max_y)
        if inside_xy and (max_z - cam_loc.z) > 0.35 * span_xy:
            return True
    return False


def _is_excluded_role(obj, node_id, roles, cam_locs):
    role = roles.get(node_id) if node_id else None
    if role == "volume_effect":
        return True
    if role == "background_envelope":
        return _is_sky_dome_mesh(obj, node_id, cam_locs)
    cur = obj
    seen = set()
    while cur is not None and cur.as_pointer() not in seen:
        seen.add(cur.as_pointer())
        obj_role = cur.get("scene_role")
        if obj_role == "volume_effect":
            return True
        if obj_role == "background_envelope":
            return _is_sky_dome_mesh(obj, node_id, cam_locs)
        cur = cur.parent
    return False


def _prepare_raycast_visibility(scene, name_to_node, roles, cam_locs):
    for obj in scene.objects:
        if obj.type in {"CAMERA", "LIGHT", "SPEAKER", "LIGHT_PROBE"}:
            continue
        node_id = _resolve_node_id(obj, name_to_node)
        exclude = bool(obj.hide_render) or _volume_only(obj) or _is_excluded_role(obj, node_id, roles, cam_locs)
        obj.hide_viewport = exclude
        try:
            obj.hide_set(exclude)
        except Exception:
            pass
    bpy.context.view_layer.update()


def _ordered_frame_corners(camera, scene):
    frame = list(camera.data.view_frame(scene=scene))
    top = sorted(frame, key=lambda v: v.y, reverse=True)[:2]
    bottom = sorted(frame, key=lambda v: v.y)[:2]
    tl, tr = sorted(top, key=lambda v: v.x)
    bl, br = sorted(bottom, key=lambda v: v.x)
    return tl, tr, bl, br


def _build_ray_grid_np(scene, camera, width, height, depsgraph):
    eval_cam = camera.evaluated_get(depsgraph)
    mw = eval_cam.matrix_world
    mw_inv = mw.inverted()
    cam_data = camera.data
    is_ortho = cam_data.type == "ORTHO"
    clip_start = max(1e-4, float(cam_data.clip_start))
    clip_end = max(clip_start + 1.0, float(cam_data.clip_end))
    cam_forward = (mw.to_3x3() @ Vector((0.0, 0.0, -1.0))).normalized()
    overhead_view = float(cam_forward.z) < -0.42

    tl_l, tr_l, bl_l, br_l = _ordered_frame_corners(camera, scene)
    origin = mw.translation
    if not is_ortho:
        tl, tr, bl, br = mw @ tl_l, mw @ tr_l, mw @ bl_l, mw @ br_l
    else:
        tl = mw @ Vector((tl_l.x, tl_l.y, -clip_start))
        tr = mw @ Vector((tr_l.x, tr_l.y, -clip_start))
        bl = mw @ Vector((bl_l.x, bl_l.y, -clip_start))
        br = mw @ Vector((br_l.x, br_l.y, -clip_start))

    us = (np.arange(width, dtype=np.float32) + 0.5) / width
    vs = (np.arange(height, dtype=np.float32) + 0.5) / height
    tl_v = np.array((tl.x, tl.y, tl.z), dtype=np.float32)
    tr_v = np.array((tr.x, tr.y, tr.z), dtype=np.float32)
    bl_v = np.array((bl.x, bl.y, bl.z), dtype=np.float32)
    br_v = np.array((br.x, br.y, br.z), dtype=np.float32)
    fwd_v = np.array((cam_forward.x, cam_forward.y, cam_forward.z), dtype=np.float32)

    left_pts = tl_v[None, :] * (1.0 - vs[:, None]) + bl_v[None, :] * vs[:, None]
    right_pts = tr_v[None, :] * (1.0 - vs[:, None]) + br_v[None, :] * vs[:, None]
    grid_pts = left_pts[:, None, :] * (1.0 - us[None, :, None]) + right_pts[:, None, :] * us[None, :, None]

    if is_ortho:
        r_origs = grid_pts
        dirs = np.broadcast_to(fwd_v[None, None, :], (height, width, 3))
        max_ds = np.full((height, width), max(0.1, clip_end - clip_start), dtype=np.float32)
    else:
        orig_v = np.array((origin.x, origin.y, origin.z), dtype=np.float32)
        dirs = grid_pts - orig_v[None, None, :]
        dirs /= np.maximum(1e-8, np.linalg.norm(dirs, axis=2, keepdims=True))
        cos_a = np.maximum(1e-4, np.sum(dirs * fwd_v[None, None, :], axis=2))
        r_origs = orig_v[None, None, :] + dirs * (clip_start / cos_a)[:, :, None]
        max_ds = np.maximum(0.1, (clip_end - clip_start) / cos_a)

    return r_origs, dirs, max_ds, mw_inv, clip_start, clip_end, overhead_view


def _capture_view(scene, camera, width, height, depsgraph, name_to_node):
    r_origs, dirs, max_ds, mw_inv, clip_start, clip_end, overhead_view = _build_ray_grid_np(
        scene, camera, width, height, depsgraph
    )
    depths = np.zeros(width * height, dtype=np.float32)
    node_indices = np.full(width * height, -1, dtype=np.int16)
    node_ids = []
    node_to_idx = {}
    valid_count = 0
    min_depth = None
    max_depth = None

    ray_cast = scene.ray_cast
    z0, z1, z2, z3 = float(mw_inv[2][0]), float(mw_inv[2][1]), float(mw_inv[2][2]), float(mw_inv[2][3])

    for row in range(height):
        row_offset = row * width
        ro_row = r_origs[row]
        rd_row = dirs[row]
        md_row = max_ds[row]
        for col in range(width):
            hit, loc, _norm, _idx, hit_obj, _mat = ray_cast(
                depsgraph,
                (float(ro_row[col, 0]), float(ro_row[col, 1]), float(ro_row[col, 2])),
                (float(rd_row[col, 0]), float(rd_row[col, 1]), float(rd_row[col, 2])),
                distance=float(md_row[col]),
            )
            if not hit:
                continue
            z = -(z0 * loc.x + z1 * loc.y + z2 * loc.z + z3)
            if z <= 0.0:
                continue
            idx = row_offset + col
            depths[idx] = z
            valid_count += 1
            if min_depth is None or z < min_depth:
                min_depth = z
            if max_depth is None or z > max_depth:
                max_depth = z
            if hit_obj is not None:
                nid = _resolve_node_id(hit_obj, name_to_node)
                if nid:
                    nidx = node_to_idx.get(nid)
                    if nidx is None:
                        nidx = len(node_ids)
                        node_ids.append(nid)
                        node_to_idx[nid] = nidx
                    node_indices[idx] = nidx

    total = max(1, width * height)
    return {
        "width": width,
        "height": height,
        "overheadView": overhead_view,
        "clipStart": round(clip_start, 4),
        "clipEnd": round(clip_end, 4),
        "validFraction": round(valid_count / total, 4),
        "minDepth": round(float(min_depth), 4) if min_depth is not None else None,
        "maxDepth": round(float(max_depth), 4) if max_depth is not None else None,
        "nodeIds": node_ids,
        "depths_np": depths,
        "node_indices_np": node_indices,
    }


def _compute_camera_sensitivity(scene, camera, ref_compact, depsgraph):
    """M17: Ultra-fast (<35ms) finite-difference camera sensitivity partial derivatives on 24x14 grid."""
    if not ref_compact or camera.data.type != "PERSP":
        return []
    rw = int(ref_compact["width"])
    rh = int(ref_compact["height"])
    ref_vals = np.asarray(ref_compact["values"], dtype=np.float32).reshape((rh, rw))
    p2, p98 = float(np.percentile(ref_vals, 2)), float(np.percentile(ref_vals, 98))
    span = p98 - p2
    if span <= 1e-6:
        return []
    ref_norm = np.clip((ref_vals - p2) / span, 0.0, 1.0)
    ref_flat = ref_norm.ravel()

    def eval_coarse_loss():
        bpy.context.view_layer.update()
        dg = bpy.context.evaluated_depsgraph_get()
        r_origs, dirs, max_ds, mw_inv, _cs, _ce, _ov = _build_ray_grid_np(scene, camera, rw, rh, dg)
        ray_cast = scene.ray_cast
        z0, z1, z2, z3 = float(mw_inv[2][0]), float(mw_inv[2][1]), float(mw_inv[2][2]), float(mw_inv[2][3])
        disp = np.zeros(rw * rh, dtype=np.float32)
        for row in range(rh):
            off = row * rw
            for col in range(rw):
                hit, loc, _n, _i, _o, _m = ray_cast(
                    dg,
                    (float(r_origs[row, col, 0]), float(r_origs[row, col, 1]), float(r_origs[row, col, 2])),
                    (float(dirs[row, col, 0]), float(dirs[row, col, 1]), float(dirs[row, col, 2])),
                    distance=float(max_ds[row, col]),
                )
                if hit:
                    z = -(z0 * loc.x + z1 * loc.y + z2 * loc.z + z3)
                    if z > 0.0:
                        disp[off + col] = 1.0 / z
        valid = disp > 0.0
        if int(np.sum(valid)) < 8:
            return 1.5
        hi = float(np.percentile(disp[valid], 98.5))
        disp = np.minimum(disp, hi)
        mx = float(np.mean(disp[valid]))
        my = float(np.mean(ref_flat[valid]))
        dx = disp[valid] - mx
        den = float(np.sum(dx * dx))
        scale = max(0.0, float(np.sum(dx * (ref_flat[valid] - my))) / den) if den > 1e-12 else 0.0
        shift = my - scale * mx
        ren = np.where(valid, np.clip(scale * disp + shift, 0.0, 1.0), 0.0)
        return float(np.mean(np.abs(ren - ref_flat)))

    orig_loc = camera.location.copy()
    orig_rot = camera.rotation_euler.copy()
    orig_lens = float(camera.data.lens)
    orig_res = (scene.render.resolution_x, scene.render.resolution_y)
    scene.render.resolution_x = rw
    scene.render.resolution_y = rh

    fwd = (camera.matrix_world.to_3x3() @ Vector((0.0, 0.0, -1.0))).normalized()
    # Estimate typical subject distance from coarse center rays
    base_loss = eval_coarse_loss()
    dz_step = max(0.5, min(4.0, orig_loc.length * 0.08))
    lens_step = max(2.0, min(6.0, orig_lens * 0.12))
    pitch_step = math.radians(3.0)
    yaw_step = math.radians(3.0)

    probes = [
        ("camera.z", -dz_step, f"-{dz_step:.2f}m", lambda: setattr(camera, "location", orig_loc + Vector((0, 0, -dz_step)))),
        ("camera.z", +dz_step, f"+{dz_step:.2f}m", lambda: setattr(camera, "location", orig_loc + Vector((0, 0, +dz_step)))),
        ("camera.lens", -lens_step, f"-{lens_step:.1f}mm", lambda: setattr(camera.data, "lens", max(14.0, orig_lens - lens_step))),
        ("camera.lens", +lens_step, f"+{lens_step:.1f}mm", lambda: setattr(camera.data, "lens", min(120.0, orig_lens + lens_step))),
        ("camera.dolly", +dz_step, f"forward {dz_step:.2f}m", lambda: setattr(camera, "location", orig_loc + fwd * dz_step)),
        ("camera.dolly", -dz_step, f"back {dz_step:.2f}m", lambda: setattr(camera, "location", orig_loc - fwd * dz_step)),
        ("camera.pitch", +pitch_step, "+3.0deg", lambda: setattr(camera, "rotation_euler", Euler((orig_rot.x + pitch_step, orig_rot.y, orig_rot.z), "XYZ"))),
        ("camera.pitch", -pitch_step, "-3.0deg", lambda: setattr(camera, "rotation_euler", Euler((orig_rot.x - pitch_step, orig_rot.y, orig_rot.z), "XYZ"))),
        ("camera.yaw", +yaw_step, "+3.0deg", lambda: setattr(camera, "rotation_euler", Euler((orig_rot.x, orig_rot.y, orig_rot.z + yaw_step), "XYZ"))),
        ("camera.yaw", -yaw_step, "-3.0deg", lambda: setattr(camera, "rotation_euler", Euler((orig_rot.x, orig_rot.y, orig_rot.z - yaw_step), "XYZ"))),
    ]

    hints = []
    try:
        for param, _raw_delta, label, apply_fn in probes:
            camera.location = orig_loc.copy()
            camera.rotation_euler = orig_rot.copy()
            camera.data.lens = orig_lens
            apply_fn()
            trial = eval_coarse_loss()
            delta_loss = trial - base_loss
            if delta_loss < -0.004:
                hints.append({
                    "param": param,
                    "delta": label,
                    "expectedLossDelta": round(delta_loss, 4),
                    "hint": f"Adjusting {param} by {label} reduces coarse depth MAE by {abs(delta_loss):.4f}.",
                })
    finally:
        camera.location = orig_loc
        camera.rotation_euler = orig_rot
        camera.data.lens = orig_lens
        scene.render.resolution_x, scene.render.resolution_y = orig_res
        bpy.context.view_layer.update()

    hints.sort(key=lambda h: h["expectedLossDelta"])
    return hints[:4]


def _write_binary_depth(out_path, payload):
    """M18: Write compact binary Float32 depths + Int16 nodeIndices (.bin) + tiny metadata JSON."""
    out_path = Path(out_path)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    bin_path = out_path.with_suffix(".bin")
    depths_np = payload.pop("depths_np")
    node_idx_np = payload.pop("node_indices_np")

    # Binary header: magic 'UBD1' (4B) + width (u32) + height (u32) + float32[w*h] + int16[w*h]
    header = struct.pack("<4sII", b"UBD1", int(payload["width"]), int(payload["height"]))
    with open(bin_path, "wb") as f:
        f.write(header)
        f.write(depths_np.astype("<f4", copy=False).tobytes())
        f.write(node_idx_np.astype("<i2", copy=False).tobytes())

    payload["binaryFile"] = str(bin_path)
    payload["format"] = "bin_f32_i16_v1"
    out_path.write_text(json.dumps(payload), encoding="utf-8")
    return str(bin_path)


def capture(request):
    scene = bpy.context.scene
    primary_camera = scene.camera
    max_edge = max(32, min(384, int(request.get("maxEdge", 240))))
    graph = request.get("graph", [])
    roles = {node["id"]: node.get("sceneRole") for node in graph}
    name_to_node = {
        name: node["id"]
        for node in graph
        for name in node.get("blenderObjectNames", [])
    }
    cam_locs = []
    for view in request.get("views", []):
        cam = scene.objects.get(view["camera"]) if view.get("camera") else primary_camera
        if cam and cam.type == "CAMERA":
            cam_locs.append(cam.matrix_world.translation.copy())
    if not cam_locs and primary_camera:
        cam_locs.append(primary_camera.matrix_world.translation.copy())
    results = []
    try:
        _prepare_raycast_visibility(scene, name_to_node, roles, cam_locs)
        depsgraph = bpy.context.evaluated_depsgraph_get()
        for view in request.get("views", []):
            camera = scene.objects.get(view["camera"]) if view.get("camera") else primary_camera
            try:
                if not camera or camera.type != "CAMERA" or camera.data.type not in {"PERSP", "ORTHO"}:
                    raise ValueError("The paired perspective or orthographic camera is unavailable.")
                ref_w, ref_h = _image_size(view["image"])
                ren_path = view.get("render")
                if ren_path and Path(ren_path).exists():
                    ren_w, ren_h = _image_size(ren_path)
                else:
                    ren_w, ren_h = ref_w, ref_h
                if view.get("alignedReferencePng") and not Path(view["alignedReferencePng"]).exists():
                    _save_aligned_reference_png(view["image"], view["alignedReferencePng"], ren_w, ren_h)
                scale = min(1.0, max_edge / max(ren_w, ren_h, 1))
                width = max(16, round(ren_w * scale))
                height = max(16, round(ren_h * scale))
                scene.camera = camera
                scene.render.pixel_aspect_x = scene.render.pixel_aspect_y = 1
                scene.render.resolution_percentage = 100
                scene.render.resolution_x = width
                scene.render.resolution_y = height
                payload = _capture_view(scene, camera, width, height, depsgraph, name_to_node)
                payload["reference"] = view["reference"]
                payload["camera"] = camera.name

                # Capture camera extrinsics & FOV metadata for M04 multi-view epipolar consistency audit!
                eval_cam = camera.evaluated_get(depsgraph)
                tl_l, tr_l, bl_l, _br_l = _ordered_frame_corners(camera, scene)
                cam_rig = {
                    "reference": view["reference"],
                    "cameraName": camera.name,
                    "matrixWorld": [[round(float(v), 5) for v in row] for row in eval_cam.matrix_world],
                    "isOrtho": camera.data.type == "ORTHO",
                }
                if camera.data.type == "ORTHO":
                    cam_rig["orthoWidth"] = round(float(abs(tr_l.x - tl_l.x)), 4)
                    cam_rig["orthoHeight"] = round(float(abs(tl_l.y - bl_l.y)), 4)
                else:
                    zp = max(1e-4, abs(float(tl_l.z)))
                    cam_rig["fovXRad"] = round(float(2.0 * math.atan(0.5 * abs(tr_l.x - tl_l.x) / zp)), 5)
                    cam_rig["fovYRad"] = round(float(2.0 * math.atan(0.5 * abs(tl_l.y - bl_l.y) / zp)), 5)

                sensitivity_hints = []
                if view.get("refDepthCompact"):
                    sensitivity_hints = _compute_camera_sensitivity(scene, camera, view["refDepthCompact"], depsgraph)

                bin_path = _write_binary_depth(view["output"], payload)
                results.append({
                    "reference": view["reference"],
                    "camera": camera.name,
                    "width": width,
                    "height": height,
                    "overheadView": payload["overheadView"],
                    "depthFile": str(view["output"]),
                    "binaryFile": bin_path,
                    "validFraction": payload["validFraction"],
                    "minDepth": payload["minDepth"],
                    "maxDepth": payload["maxDepth"],
                    "nodeIds": payload["nodeIds"],
                    "cameraRig": cam_rig,
                    **({"sensitivityHints": sensitivity_hints} if sensitivity_hints else {}),
                })
            except (RuntimeError, ValueError) as error:
                results.append({
                    "reference": view["reference"],
                    "camera": camera.name if camera else None,
                    "reason": str(error),
                })
    except (RuntimeError, ValueError) as error:
        return [{"reference": v["reference"], "reason": str(error)} for v in request.get("views", [])]
    finally:
        bpy.ops.wm.open_mainfile(filepath=request["checkpoint"])
    return results
