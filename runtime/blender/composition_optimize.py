"""Bounded CPU numerical camera, layout, and non-rigid deformation solver.

Implements:
- M10: NumPy-vectorized batch projection, Huber affine fit, SI-Log, Depth-to-Normal,
  and 2D EDT edge alignment over a coarse-to-fine (28x16 -> 56x32) pyramid;
  32-point Latin Hypercube (LHS) multi-start screening -> Top-3 Powell conjugate-direction
  refinement; (projLoss, depthNormalLoss) Pareto frontier selection; Hard-View softmax weighting.
- M11: Scene-agnostic low-frequency non-rigid deformers: continuous-surface RBF
  (6-12 normal-direction control centers) and discrete-object 3x3x3 Lattice FFD.
- M12: Iso-Primary-View Ray-Slide manifold constraint keeping primary-view 2D projection
  invariant (<0.002 drift) while repairing auxiliary-view depth and occlusion.
"""

import math
import time
import bpy
import numpy as np
from mathutils import Euler, Matrix, Vector
from mathutils.bvhtree import BVHTree


_SKY_TOKENS = (
    "sky", "dome", "backdrop", "skydome", "cloud", "shell", "envelope", "ceiling", "hdri",
)
_PERCEP_DENOM = math.log1p(10.0)


def _clamp(val, lo, hi):
    return lo if val < lo else hi if val > hi else val


def _median(vals):
    if not vals:
        return 0.0
    s = sorted(vals)
    m = len(s) // 2
    return s[m] if len(s) % 2 == 1 else 0.5 * (s[m - 1] + s[m])


def _resolve_node_id(obj, name_to_node):
    cur = obj
    seen = set()
    while cur is not None and cur.as_pointer() not in seen:
        seen.add(cur.as_pointer())
        tag = cur.get("scene_node_id")
        if isinstance(tag, str) and tag:
            return tag, cur
        if cur.name in name_to_node:
            return name_to_node[cur.name], cur
        cur = cur.parent
    return None, None


def _is_sky_dome(obj, node_id, cam_locs):
    blob = f"{obj.name} {node_id or ''}".lower()
    if any(tok in blob for tok in _SKY_TOKENS):
        return True
    if obj.type != "MESH" or not obj.bound_box:
        return True
    corners = [obj.matrix_world @ Vector(c) for c in obj.bound_box]
    xs = [c.x for c in corners]
    ys = [c.y for c in corners]
    zs = [c.z for c in corners]
    span_xy = max(max(xs) - min(xs), max(ys) - min(ys), 1e-3)
    for cl in cam_locs:
        if min(xs) <= cl.x <= max(xs) and min(ys) <= cl.y <= max(ys):
            if (max(zs) - cl.z) > 0.35 * span_xy:
                return True
    return False


def _ordered_frame_corners(camera, scene):
    frame = list(camera.data.view_frame(scene=scene))
    top = sorted(frame, key=lambda v: v.y, reverse=True)[:2]
    bottom = sorted(frame, key=lambda v: v.y)[:2]
    tl, tr = sorted(top, key=lambda v: v.x)
    bl, br = sorted(bottom, key=lambda v: v.x)
    return tl, tr, bl, br


# ---------------------------------------------------------------------------
# NumPy-vectorized 2D Euclidean Distance Transform (Felzenszwalb-Huttenlocher)
# ---------------------------------------------------------------------------

def _edt_1d(f):
    n = f.shape[0]
    v = np.zeros(n, dtype=np.int32)
    z = np.empty(n + 1, dtype=np.float64)
    d = np.empty(n, dtype=np.float64)
    k = 0
    v[0] = 0
    z[0] = -1e18
    z[1] = 1e18
    for q in range(1, n):
        vk = v[k]
        s = ((f[q] + q * q) - (f[vk] + vk * vk)) / (2.0 * (q - vk))
        while k > 0 and s <= z[k]:
            k -= 1
            vk = v[k]
            s = ((f[q] + q * q) - (f[vk] + vk * vk)) / (2.0 * (q - vk))
        k += 1
        v[k] = q
        z[k] = s
        z[k + 1] = 1e18
    k = 0
    for q in range(n):
        while z[k + 1] < q:
            k += 1
        diff = q - v[k]
        d[q] = diff * diff + f[v[k]]
    return d


def _edt_2d(edge_mask):
    h, w = edge_mask.shape
    if not np.any(edge_mask):
        return np.full((h, w), math.hypot(w, h), dtype=np.float32)
    sq = np.where(edge_mask, 0.0, 1e12).astype(np.float64)
    for x in range(w):
        sq[:, x] = _edt_1d(sq[:, x])
    for y in range(h):
        sq[y, :] = _edt_1d(sq[y, :])
    return np.sqrt(np.maximum(0.0, sq)).astype(np.float32)


def _resample_2d_np(grid, target_h, target_w):
    sh, sw = grid.shape
    if sh == target_h and sw == target_w:
        return grid.astype(np.float32, copy=True)
    ys = np.clip((np.arange(target_h, dtype=np.float32) + 0.5) / target_h * sh - 0.5, 0.0, sh - 1.0)
    xs = np.clip((np.arange(target_w, dtype=np.float32) + 0.5) / target_w * sw - 0.5, 0.0, sw - 1.0)
    y0 = np.floor(ys).astype(np.int32)
    x0 = np.floor(xs).astype(np.int32)
    y1 = np.minimum(sh - 1, y0 + 1)
    x1 = np.minimum(sw - 1, x0 + 1)
    fy = (ys - y0)[:, None]
    fx = (xs - x0)[None, :]
    top = grid[y0[:, None], x0[None, :]] * (1.0 - fx) + grid[y0[:, None], x1[None, :]] * fx
    bot = grid[y1[:, None], x0[None, :]] * (1.0 - fx) + grid[y1[:, None], x1[None, :]] * fx
    return (top * (1.0 - fy) + bot * fy).astype(np.float32)


def _fit_affine_np(disp, ref, base_weights):
    w = base_weights.astype(np.float64, copy=True)
    d = disp.astype(np.float64, copy=False)
    r = ref.astype(np.float64, copy=False)
    scale, shift = 1.0, 0.0
    for it in range(3):
        wsum = float(np.sum(w))
        if wsum <= 1e-9:
            return 0.0, 0.0
        mx = float(np.sum(w * d)) / wsum
        my = float(np.sum(w * r)) / wsum
        dx = d - mx
        den = float(np.sum(w * dx * dx))
        num = float(np.sum(w * dx * (r - my)))
        scale = max(0.0, num / den) if den > 1e-12 else 0.0
        shift = my - scale * mx
        if it < 2:
            res = np.abs(scale * d + shift - r)
            huber = np.where(res <= 0.12, 1.0, 0.12 / np.maximum(res, 1e-6))
            w = base_weights * huber
    return float(scale), float(shift)


def _pearson_np(a, b):
    if a.size < 4:
        return 0.0
    da = a - float(np.mean(a))
    db = b - float(np.mean(b))
    den = math.sqrt(float(np.sum(da * da)) * float(np.sum(db * db)))
    if den <= 1e-12:
        return 0.0
    return _clamp(float(np.sum(da * db)) / den, -1.0, 1.0)


def _depth_normal_cosine_np(ref_2d, ren_2d, valid_2d):
    if ref_2d.shape[0] < 4 or ref_2d.shape[1] < 4:
        return 1.0
    inner = (
        valid_2d[1:-1, 1:-1]
        & valid_2d[1:-1, :-2]
        & valid_2d[1:-1, 2:]
        & valid_2d[:-2, 1:-1]
        & valid_2d[2:, 1:-1]
    )
    if int(np.sum(inner)) < 12:
        return 1.0
    r_vals = ref_2d[valid_2d]
    b_vals = ren_2d[valid_2d]
    r_std = float(np.std(r_vals))
    b_std = float(np.std(b_vals))
    if r_std < 1e-5 or b_std < 1e-5:
        return 1.0
    rdx = (ref_2d[1:-1, 2:] - ref_2d[1:-1, :-2]) * (0.5 / r_std)
    rdy = (ref_2d[2:, 1:-1] - ref_2d[:-2, 1:-1]) * (0.5 / r_std)
    bdx = (ren_2d[1:-1, 2:] - ren_2d[1:-1, :-2]) * (0.5 / b_std)
    bdy = (ren_2d[2:, 1:-1] - ren_2d[:-2, 1:-1]) * (0.5 / b_std)
    alpha = 0.14
    rlen = np.sqrt(rdx * rdx + rdy * rdy + alpha * alpha)
    blen = np.sqrt(bdx * bdx + bdy * bdy + alpha * alpha)
    cos = np.clip((rdx * bdx + rdy * bdy + alpha * alpha) / np.maximum(1e-8, rlen * blen), -1.0, 1.0)
    return float(np.mean(cos[inner]))


def _prepare_depth_level(norm_2d, ignore_boxes):
    h, w = norm_2d.shape
    percep_2d = (np.log1p(np.clip(norm_2d, 0.0, 1.0) * 10.0) / _PERCEP_DENOM).astype(np.float32)

    top_rows = max(2, int(h * 0.06))
    top_slice = norm_2d[:top_rows, :]
    sky_cands = top_slice[top_slice <= 0.12]
    top_sky_frac = float(sky_cands.size) / max(1, top_slice.size)
    sky_comparable = top_sky_frac >= 0.15
    sky_p75 = float(np.percentile(sky_cands, 75)) if sky_cands.size else 0.0
    sky_thresh = max(0.025, min(0.06, sky_p75 + 0.025)) if sky_comparable else 0.0

    # Ceiling gradient check (M01)
    ceil_rows = max(3, int(h * 0.22))
    row_means = np.mean(norm_2d[:ceil_rows, :], axis=1)
    ceiling_like = bool(row_means.size >= 2 and float(row_means[0]) > 0.22 and (float(row_means[0]) - float(row_means[-1])) > 0.08 and top_sky_frac < 0.18)
    if ceiling_like:
        sky_comparable = False
        sky_thresh = 0.0

    ignored_2d = np.zeros((h, w), dtype=bool)
    for box in ignore_boxes or []:
        x0 = max(0, int(math.floor(box[0] * w)))
        x1 = min(w, int(math.ceil(box[2] * w)))
        y0 = max(0, int(math.floor(box[1] * h)))
        y1 = min(h, int(math.ceil(box[3] * h)))
        ignored_2d[y0:y1, x0:x1] = True

    active_ns = percep_2d[(~ignored_2d) & (norm_2d > sky_thresh)]
    if active_ns.size >= 16:
        near_thresh = float(_clamp(float(np.percentile(active_ns, 70)), 0.55, 0.82))
        far_thresh = float(_clamp(float(np.percentile(active_ns, 25)), 0.12, near_thresh - 0.12))
    else:
        near_thresh, far_thresh = 0.72, 0.24

    # Reference skyline (16 columns)
    ref_skyline = None
    if sky_comparable:
        cols = 16
        ref_skyline = np.zeros(cols, dtype=np.float32)
        non_sky = norm_2d > sky_thresh
        first_hit = np.where(np.any(non_sky, axis=0), np.argmax(non_sky, axis=0), h).astype(np.float32) / h
        for c in range(cols):
            x0 = int((c / cols) * w)
            x1 = max(x0 + 1, int(((c + 1) / cols) * w))
            ref_skyline[c] = float(np.median(first_hit[x0:x1]))

    # M06: Reference depth discontinuity edges + precomputed 2D EDT
    gx = np.zeros_like(percep_2d)
    gy = np.zeros_like(percep_2d)
    gx[:, 1:-1] = (percep_2d[:, 2:] - percep_2d[:, :-2]) * 0.5
    gy[1:-1, :] = (percep_2d[2:, :] - percep_2d[:-2, :]) * 0.5
    gmag = np.hypot(gx, gy)
    gmag[ignored_2d] = 0.0
    max_g = float(np.max(gmag))
    mean_g = float(np.mean(gmag))
    ethresh = max(0.055, min(max_g * 0.45, max(mean_g * 2.3, max_g * 0.18)))
    ref_edges = (gmag >= ethresh) & (~ignored_2d) if max_g >= 0.055 else np.zeros((h, w), dtype=bool)
    ref_edt = _edt_2d(ref_edges)

    return {
        "width": w,
        "height": h,
        "norm": norm_2d,
        "percep": percep_2d,
        "sky_thresh": sky_thresh,
        "sky_comparable": sky_comparable,
        "ref_skyline": ref_skyline,
        "near_thresh": near_thresh,
        "far_thresh": far_thresh,
        "ignored": ignored_2d,
        "ref_edges": ref_edges,
        "ref_edt": ref_edt,
        "ref_edge_count": int(np.sum(ref_edges)),
    }


def _prepare_ref_depth_pyramid(ref_depth, ignore_boxes):
    w = int(ref_depth["width"])
    h = int(ref_depth["height"])
    raw = np.asarray(ref_depth["values"], dtype=np.float32).reshape((h, w))
    p2 = float(np.percentile(raw, 2))
    p98 = float(np.percentile(raw, 98))
    span = p98 - p2
    norm_src = np.clip((raw - p2) / span, 0.0, 1.0).astype(np.float32) if span > 1e-6 else np.zeros((h, w), dtype=np.float32)

    aspect = w / max(1, h)
    # Fine pyramid level (~56x32)
    fw = min(w, 56) if aspect >= 1.0 else max(18, min(w, int(round(56 * aspect))))
    fh = max(16, min(h, int(round(56 / aspect)))) if aspect >= 1.0 else min(h, 56)
    # Coarse pyramid level (~28x16)
    cw = max(14, fw // 2)
    ch = max(12, fh // 2)

    fine_norm = _resample_2d_np(norm_src, fh, fw)
    coarse_norm = _resample_2d_np(norm_src, ch, cw)
    return {
        "coarse": _prepare_depth_level(coarse_norm, ignore_boxes),
        "fine": _prepare_depth_level(fine_norm, ignore_boxes),
    }


def _sample_object_local_points_np(obj, depsgraph, max_pts=96):
    pts = []
    if obj.type == "MESH":
        ev = obj.evaluated_get(depsgraph)
        verts = ev.data.vertices
        nv = len(verts)
        if nv > 0:
            coords = np.empty(nv * 3, dtype=np.float32)
            verts.foreach_get("co", coords)
            arr = coords.reshape((nv, 3))
            if nv > max_pts:
                idx = np.linspace(0, nv - 1, max_pts, dtype=np.int32)
                arr = arr[idx]
            if arr.shape[0] < 8:
                bb = np.array([list(c) for c in ev.bound_box], dtype=np.float32)
                arr = np.vstack([arr, bb])
            return arr
    elif obj.instance_type == "COLLECTION" and obj.instance_collection:
        col = obj.instance_collection
        offset = Vector(col.instance_offset)
        meshes = [o for o in col.objects if o.type == "MESH"]
        per_mesh = max(8, max_pts // max(1, len(meshes)))
        for proto in meshes:
            ev = proto.evaluated_get(depsgraph)
            verts = ev.data.vertices
            nv = len(verts)
            if not nv:
                continue
            mat = Matrix.Translation(-offset) @ proto.matrix_world
            step = max(1, nv // per_mesh)
            for idx in range(0, nv, step):
                p = mat @ verts[idx].co
                pts.append((float(p.x), float(p.y), float(p.z)))
    if not pts:
        return None
    return np.asarray(pts, dtype=np.float32)


def _point_in_poly_np(us, vs, poly):
    n = len(poly)
    if n < 3 or us.size == 0:
        return np.zeros(us.shape[0], dtype=bool)
    inside = np.zeros(us.shape[0], dtype=bool)
    j = n - 1
    for i in range(n):
        xi, yi = poly[i]
        xj, yj = poly[j]
        cond = ((yi > vs) != (yj > vs)) & (us < (xj - xi) * (vs - yi) / ((yj - yi) + 1e-12) + xi)
        inside ^= cond
        j = i
    return inside


def _lhs_samples(n_samples, dim, seed=42):
    """Deterministic Latin Hypercube samples in [0, 1]^dim."""
    rng = np.random.default_rng(seed)
    out = np.empty((n_samples, dim), dtype=np.float64)
    for d in range(dim):
        perm = rng.permutation(n_samples)
        jitter = rng.uniform(0.15, 0.85, size=n_samples)
        out[:, d] = (perm + jitter) / n_samples
    return out


# ---------------------------------------------------------------------------
# M12: Iso-Primary-View Ray-Slide Helper
# ---------------------------------------------------------------------------

def _ray_slide_group(group, orig_mats, cam_origin, scale_lambda, allow_uniform_scale=True):
    """Translate object group along primary camera ray: p' = c + lam*(p - c), optional s' = lam*s."""
    pivot = sum((m.translation for m in orig_mats.values()), Vector((0.0, 0.0, 0.0))) / max(1, len(orig_mats))
    ray_vec = pivot - cam_origin
    if ray_vec.length < 1e-4:
        return
    new_pivot = cam_origin + ray_vec * scale_lambda
    if allow_uniform_scale:
        scale_mat = Matrix.Scale(scale_lambda, 4)
        chg = Matrix.Translation(new_pivot) @ scale_mat @ Matrix.Translation(-pivot)
    else:
        chg = Matrix.Translation(new_pivot - pivot)
    for obj, orig_m in orig_mats.items():
        obj.matrix_world = chg @ orig_m


def _ground_pivot(group, orig_mats):
    """Return bottom-center world pivot (cx, cy, min_z) so uniform scaling keeps objects grounded."""
    pts = []
    stack = list(group)
    seen = set()
    while stack:
        o = stack.pop()
        ptr = o.as_pointer()
        if ptr in seen:
            continue
        seen.add(ptr)
        mw = orig_mats.get(o, o.matrix_world)
        if o.type == "MESH" and len(o.data.vertices):
            for c in o.bound_box:
                pts.append(mw @ Vector(c))
        for ch in o.children:
            stack.append(ch)
    if pts:
        cx = (min(p.x for p in pts) + max(p.x for p in pts)) * 0.5
        cy = (min(p.y for p in pts) + max(p.y for p in pts)) * 0.5
        mz = min(p.z for p in pts)
        return Vector((cx, cy, mz))
    return sum((m.translation for m in orig_mats.values()), Vector((0.0, 0.0, 0.0))) / max(1, len(orig_mats))


def _scale_group_grounded(group, orig_mats, factor, pivot):
    """Uniformly scale object group around its ground-contact pivot."""
    chg = Matrix.Translation(pivot) @ Matrix.Scale(factor, 4) @ Matrix.Translation(-pivot)
    for obj, orig_m in orig_mats.items():
        obj.matrix_world = chg @ orig_m


class CompositionOptimizer:
    def __init__(self, request):
        self.request = request
        self.scene = bpy.context.scene
        self.graph = {n["id"]: n for n in request.get("graph", [])}
        self.roles = {n["id"]: n.get("sceneRole") for n in request.get("graph", [])}
        self.name_to_node = {
            name: n["id"]
            for n in request.get("graph", [])
            for name in n.get("blenderObjectNames", [])
        }
        self.views = request.get("views", [])
        self.cam_objs = {}
        cam_locs = []
        for view in self.views:
            cam_name = view.get("camera")
            cam = self.scene.objects.get(cam_name) if cam_name else self.scene.camera
            if cam and cam.type == "CAMERA" and cam.data.type == "PERSP":
                self.cam_objs[view["reference"]] = cam
                cam_locs.append(cam.matrix_world.translation.copy())

        # Hide sky domes / volume effects from raycast, saving original visibility.
        self._saved_vis = []
        for obj in self.scene.objects:
            if obj.type in {"CAMERA", "LIGHT", "SPEAKER", "LIGHT_PROBE"}:
                continue
            nid, _ = _resolve_node_id(obj, self.name_to_node)
            role = self.roles.get(nid) if nid else obj.get("scene_role")
            exclude = bool(obj.hide_render) or role == "volume_effect" or (
                role == "background_envelope" and _is_sky_dome(obj, nid, cam_locs)
            )
            self._saved_vis.append((obj, obj.hide_viewport, obj.hide_get()))
            obj.hide_viewport = exclude
            try:
                obj.hide_set(exclude)
            except Exception:
                pass
        bpy.context.view_layer.update()
        depsgraph = bpy.context.evaluated_depsgraph_get()

        # Pre-sample object local points as NumPy arrays for sub-millisecond batch projection.
        self.node_samples = {}
        self.obj_samples = {}
        self.terrain_bvhs = []
        for obj in self.scene.objects:
            if obj.hide_render or obj.type in {"CAMERA", "LIGHT", "SPEAKER", "LIGHT_PROBE"}:
                continue
            nid, _ = _resolve_node_id(obj, self.name_to_node)
            pts = _sample_object_local_points_np(obj, depsgraph, max_pts=96)
            if pts is not None and pts.shape[0] > 0:
                self.obj_samples[obj.name] = (obj, pts)
                if nid:
                    cur = nid
                    while cur in self.graph:
                        self.node_samples.setdefault(cur, []).append((obj, pts))
                        cur = self.graph[cur].get("parentId")
            if nid and self.roles.get(nid) == "terrain" and obj.type == "MESH":
                try:
                    self.terrain_bvhs.append(BVHTree.FromObject(obj, depsgraph))
                except Exception:
                    pass

        self.prepared_views = []
        for view in self.views:
            ref = view["reference"]
            cam = self.cam_objs.get(ref)
            if not cam:
                continue
            prep_pyr = _prepare_ref_depth_pyramid(view["refDepth"], view.get("ignoreBoxes")) if view.get("refDepth") else None
            excluded_nodes = set(view.get("excludedNodeIds") or [])
            hero_center = self._compute_hero_center(view.get("checks") or [], cam)
            self.prepared_views.append({
                "reference": ref,
                "camera": cam,
                "weight": 1.5 if ref == "reference" else 1.0,
                "checks": view.get("checks") or [],
                "pyramid": prep_pyr,
                "excluded_nodes": excluded_nodes,
                "hero_center": hero_center,
            })

    def restore_visibility(self):
        for obj, hv, hg in self._saved_vis:
            try:
                obj.hide_viewport = hv
                obj.hide_set(hg)
            except Exception:
                pass
        bpy.context.view_layer.update()

    def _compute_hero_center(self, checks, cam):
        pts = []
        for chk in checks:
            nid = chk.get("nodeId")
            role = self.roles.get(nid)
            if role in {"terrain", "scatter_layer", "background_envelope", "volume_effect"}:
                continue
            for obj, local_pts in self.node_samples.get(nid, []):
                mw = np.asarray(obj.matrix_world, dtype=np.float32)
                sub = local_pts[::max(1, local_pts.shape[0] // 16)]
                world = sub @ mw[:3, :3].T + mw[:3, 3]
                pts.append(world)
        if pts:
            stacked = np.vstack(pts)
            m = np.mean(stacked, axis=0)
            return Vector((float(m[0]), float(m[1]), float(m[2])))
        fwd = (cam.matrix_world.to_3x3() @ Vector((0.0, 0.0, -1.0))).normalized()
        return cam.matrix_world.translation + fwd * 20.0

    def _terrain_height_at(self, x, y, fallback_z):
        origin = Vector((x, y, fallback_z + 250.0))
        direction = Vector((0.0, 0.0, -1.0))
        best_z = None
        for bvh in self.terrain_bvhs:
            hit, _, _, _ = bvh.ray_cast(origin, direction, 500.0)
            if hit is not None and (best_z is None or hit.z > best_z):
                best_z = hit.z
        return best_z

    def _camera_proj_params(self, cam):
        scene = self.scene
        tl, tr, bl, _br = _ordered_frame_corners(cam, scene)
        z_plane = max(1e-4, abs(float(tl.z)))
        half_w = max(1e-4, 0.5 * abs(float(tr.x - tl.x)))
        half_h = max(1e-4, 0.5 * abs(float(tl.y - bl.y)))
        mw_inv = np.asarray(cam.matrix_world.inverted(), dtype=np.float32)
        return mw_inv, z_plane / half_w, z_plane / half_h, float(cam.data.shift_x), float(cam.data.shift_y)

    def _evaluate_checks_np(self, pview):
        checks = pview["checks"]
        if not checks:
            return 0.0
        cam = pview["camera"]
        mw_inv, fx, fy, sx, sy = self._camera_proj_params(cam)
        rot_inv = mw_inv[:3, :3].T
        trans_inv = mw_inv[:3, 3]

        total = 0.0
        count = 0
        for chk in checks:
            kind = chk.get("kind")
            nid = chk.get("nodeId")
            obj_name = chk.get("objectName")
            if kind == "point":
                lm_id = chk.get("landmarkId")
                target = chk.get("target")
                if not lm_id or not target:
                    continue
                lm_obj = next((o for o in self.scene.objects if o.get("scene_landmark_id") == lm_id), None)
                if not lm_obj:
                    continue
                wp = np.asarray(lm_obj.matrix_world.translation, dtype=np.float32)
                cp = wp @ rot_inv + trans_inv
                z = -float(cp[2])
                if z <= 0.05:
                    total += 1.0
                else:
                    u = 0.5 + 0.5 * (float(cp[0]) / z) * fx - sx
                    v = 0.5 - 0.5 * (float(cp[1]) / z) * fy + sy
                    total += min(1.0, math.hypot(u - target[0], v - target[1]))
                count += 1
                continue

            entries = [self.obj_samples[obj_name]] if (obj_name and obj_name in self.obj_samples) else self.node_samples.get(nid, [])
            if not entries:
                continue

            u_chunks = []
            v_chunks = []
            for obj, local_pts in entries:
                mw = np.asarray(obj.matrix_world, dtype=np.float32)
                # Combine object-to-camera transform in one 3x3 matmul
                w_pts = local_pts @ mw[:3, :3].T + mw[:3, 3]
                c_pts = w_pts @ rot_inv + trans_inv
                z = -c_pts[:, 2]
                valid = z > 0.05
                if not np.any(valid):
                    continue
                zv = z[valid]
                u_chunks.append(0.5 + 0.5 * (c_pts[valid, 0] / zv) * fx - sx)
                v_chunks.append(0.5 - 0.5 * (c_pts[valid, 1] / zv) * fy + sy)

            if not u_chunks:
                total += 1.0
                count += 1
                continue
            us = np.concatenate(u_chunks)
            vs = np.concatenate(v_chunks)
            u0 = float(_clamp(float(np.min(us)), 0.0, 1.0))
            u1 = float(_clamp(float(np.max(us)), 0.0, 1.0))
            v0 = float(_clamp(float(np.min(vs)), 0.0, 1.0))
            v1 = float(_clamp(float(np.max(vs)), 0.0, 1.0))

            if kind == "box" and chk.get("targetBox"):
                tb = chk["targetBox"]
                diffs = (abs(u0 - tb[0]), abs(v0 - tb[1]), abs(u1 - tb[2]), abs(v1 - tb[3]))
                m_diff = max(diffs)
                err = m_diff + 0.45 * (sum(diffs) * 0.25)
                tol = max(0.03, float(chk.get("tolerance", 0.08)))
                total += err + (0.6 * max(0.0, m_diff - tol))
                count += 1
            elif kind == "silhouette" and chk.get("targetPolygon"):
                poly = chk["targetPolygon"]
                pu = [p[0] for p in poly]
                pv = [p[1] for p in poly]
                tb = (min(pu), min(pv), max(pu), max(pv))
                diffs = (abs(u0 - tb[0]), abs(v0 - tb[1]), abs(u1 - tb[2]), abs(v1 - tb[3]))
                box_err = max(diffs) + 0.4 * (sum(diffs) * 0.25)
                step = max(1, us.size // 80)
                inside = _point_in_poly_np(us[::step], vs[::step], poly)
                out_frac = 1.0 - float(np.mean(inside)) if inside.size else 1.0
                total += 0.65 * box_err + 0.35 * out_frac
                count += 1
        return total / max(1, count)

    def _evaluate_depth_np(self, pview, depsgraph, level="fine"):
        pyr = pview["pyramid"]
        if not pyr:
            return 0.0, 0.0, 0.0, 1.0, 0.0
        dref = pyr[level]
        cam = pview["camera"]
        scene = self.scene
        w = dref["width"]
        h = dref["height"]
        n = w * h

        scene.camera = cam
        scene.render.pixel_aspect_x = scene.render.pixel_aspect_y = 1
        scene.render.resolution_percentage = 100
        scene.render.resolution_x = w
        scene.render.resolution_y = h

        eval_cam = cam.evaluated_get(depsgraph)
        mw = eval_cam.matrix_world
        mw_inv = mw.inverted()
        clip_start = max(1e-4, float(cam.data.clip_start))
        clip_end = max(clip_start + 1.0, float(cam.data.clip_end))
        cam_forward = (mw.to_3x3() @ Vector((0.0, 0.0, -1.0))).normalized()
        overhead = float(cam_forward.z) < -0.42
        tl_l, tr_l, bl_l, br_l = _ordered_frame_corners(cam, scene)
        origin = mw.translation
        tl, tr, bl, br = mw @ tl_l, mw @ tr_l, mw @ bl_l, mw @ br_l

        # Precompute all ray origins and directions in NumPy for fast raycast dispatch.
        us = (np.arange(w, dtype=np.float32) + 0.5) / w
        vs = (np.arange(h, dtype=np.float32) + 0.5) / h
        tl_v = np.array((tl.x, tl.y, tl.z), dtype=np.float32)
        tr_v = np.array((tr.x, tr.y, tr.z), dtype=np.float32)
        bl_v = np.array((bl.x, bl.y, bl.z), dtype=np.float32)
        br_v = np.array((br.x, br.y, br.z), dtype=np.float32)
        orig_v = np.array((origin.x, origin.y, origin.z), dtype=np.float32)
        fwd_v = np.array((cam_forward.x, cam_forward.y, cam_forward.z), dtype=np.float32)

        left_pts = tl_v[None, :] * (1.0 - vs[:, None]) + bl_v[None, :] * vs[:, None]
        right_pts = tr_v[None, :] * (1.0 - vs[:, None]) + br_v[None, :] * vs[:, None]
        grid_pts = left_pts[:, None, :] * (1.0 - us[None, :, None]) + right_pts[:, None, :] * us[None, :, None]
        dirs = grid_pts - orig_v[None, None, :]
        norms = np.maximum(1e-8, np.linalg.norm(dirs, axis=2, keepdims=True))
        dirs /= norms
        cos_a = np.maximum(1e-4, np.sum(dirs * fwd_v[None, None, :], axis=2))
        r_origs = orig_v[None, None, :] + dirs * (clip_start / cos_a)[:, :, None]
        max_ds = np.maximum(0.1, (clip_end - clip_start) / cos_a)

        depths = np.zeros((h, w), dtype=np.float32)
        node_idx_grid = np.full((h, w), -1, dtype=np.int16)
        ignored = dref["ignored"].copy()
        excluded = pview["excluded_nodes"]
        node_z = {}
        node_ref = {}
        node_to_int = {}
        percep_2d = dref["percep"]

        ray_cast = scene.ray_cast
        mw_inv_z0, mw_inv_z1, mw_inv_z2, mw_inv_z3 = float(mw_inv[2][0]), float(mw_inv[2][1]), float(mw_inv[2][2]), float(mw_inv[2][3])

        for row in range(h):
            ign_row = ignored[row]
            ro_row = r_origs[row]
            rd_row = dirs[row]
            md_row = max_ds[row]
            for col in range(w):
                if ign_row[col]:
                    continue
                hit, loc, _norm, _fidx, hit_obj, _mat = ray_cast(
                    depsgraph,
                    (float(ro_row[col, 0]), float(ro_row[col, 1]), float(ro_row[col, 2])),
                    (float(rd_row[col, 0]), float(rd_row[col, 1]), float(rd_row[col, 2])),
                    distance=float(md_row[col]),
                )
                if not hit:
                    continue
                z = -(mw_inv_z0 * loc.x + mw_inv_z1 * loc.y + mw_inv_z2 * loc.z + mw_inv_z3)
                if z <= 0.0:
                    continue
                if hit_obj is not None:
                    nid, _ = _resolve_node_id(hit_obj, self.name_to_node)
                    if nid and nid in excluded:
                        ignored[row, col] = True
                        continue
                    if nid:
                        n_i = node_to_int.get(nid)
                        if n_i is None:
                            n_i = len(node_to_int)
                            node_to_int[nid] = n_i
                        node_idx_grid[row, col] = n_i
                        role = self.roles.get(nid)
                        if role not in {"terrain", "scatter_layer", "background_envelope", "volume_effect"}:
                            node_z.setdefault(nid, []).append(z)
                            node_ref.setdefault(nid, []).append(float(percep_2d[row, col]))
                depths[row, col] = z

        valid_hit = (depths > 0.0) & (~ignored)
        valid_count = int(np.sum(valid_hit))
        if valid_count < max(8, int(n * 0.03)):
            return 1.5, 0.0, 0.0, 0.0, 1.0

        disp = np.where(depths > 0.0, 1.0 / np.maximum(depths, 1e-6), 0.0).astype(np.float32)
        clip_hi = float(np.percentile(disp[valid_hit], 98.5))
        if clip_hi > 0.0:
            disp = np.minimum(disp, clip_hi)

        norm_2d = dref["norm"]
        sky_thresh = dref["sky_thresh"]
        sky_comp = dref["sky_comparable"] and not overhead
        eff_sky_thresh = sky_thresh if sky_comp else 0.0

        weights = np.where(
            ignored, 0.0,
            np.where(
                (disp > 0.0) & (norm_2d > eff_sky_thresh), 1.0,
                np.where((disp <= 0.0) & (norm_2d <= eff_sky_thresh), 0.2, 0.4),
            ),
        ).astype(np.float64)

        scale, shift = _fit_affine_np(disp.ravel(), norm_2d.ravel(), weights.ravel())
        active = ~ignored
        ren_aligned = np.where(depths > 0.0, np.clip(scale * disp + shift, 0.0, 1.0), 0.0).astype(np.float32)
        ren_percep = (np.log1p(ren_aligned * 10.0) / _PERCEP_DENOM).astype(np.float32)

        mae = float(np.mean(np.abs(ren_percep[active] - percep_2d[active]))) if np.any(active) else 1.0
        corr = _pearson_np(disp[active], norm_2d[active])
        corr_loss = max(0.0, 1.0 - corr)

        # SI-Log RMSE
        log_mask = active & (norm_2d > eff_sky_thresh + 0.02) & (disp > 0.0)
        if int(np.sum(log_mask)) >= 16:
            ld = np.log(disp[log_mask]) - np.log(norm_2d[log_mask])
            silog_rmse = math.sqrt(max(0.0, float(np.mean(ld * ld)) - float(np.mean(ld)) ** 2))
        else:
            silog_rmse = 0.0

        # Near/far seesaw perspective loss
        ns_mask = active & ((norm_2d > eff_sky_thresh) | (depths > 0.0))
        diff_p = ren_percep - percep_2d
        near_m = ns_mask & (percep_2d >= dref["near_thresh"])
        far_m = ns_mask & (percep_2d < dref["far_thresh"])
        near_cnt = int(np.sum(near_m))
        far_cnt = int(np.sum(far_m))
        near_d = float(np.mean(diff_p[near_m])) if near_cnt >= 8 else 0.0
        far_d = float(np.mean(diff_p[far_m])) if far_cnt >= 8 else 0.0
        seesaw = (far_d - near_d) if (not overhead and near_cnt >= 8 and far_cnt >= 8) else 0.0
        seesaw_loss = (
            0.0 if overhead
            else max(0.0, abs(seesaw) - 0.05) + 0.45 * silog_rmse + 0.65 * max(0.0, abs(shift) - 0.05)
        )

        # M05: Depth-to-Normal cosine similarity
        normal_valid = active & (norm_2d > eff_sky_thresh) & (depths > 0.0)
        normal_cos = _depth_normal_cosine_np(norm_2d, disp, normal_valid)
        normal_loss = max(0.0, 1.0 - normal_cos)

        # M06: Smooth EDT alignment of render depth/ID discontinuity edges against precomputed ref_edt
        edt_loss = 0.0
        if dref["ref_edge_count"] >= 12 and h >= 6 and w >= 6:
            z_pad = depths
            id_pad = node_idx_grid
            ren_edge = np.zeros((h, w), dtype=bool)
            # Horizontal & vertical depth jumps / object ID boundaries
            z_h_diff = np.abs(z_pad[:, 1:] - z_pad[:, :-1]) / np.maximum(np.maximum(z_pad[:, 1:], z_pad[:, :-1]), 1e-4)
            z_v_diff = np.abs(z_pad[1:, :] - z_pad[:-1, :]) / np.maximum(np.maximum(z_pad[1:, :], z_pad[:-1, :]), 1e-4)
            h_edge = ((z_pad[:, 1:] > 0) != (z_pad[:, :-1] > 0)) | (id_pad[:, 1:] != id_pad[:, :-1]) | (z_h_diff >= 0.14)
            v_edge = ((z_pad[1:, :] > 0) != (z_pad[:-1, :] > 0)) | (id_pad[1:, :] != id_pad[:-1, :]) | (z_v_diff >= 0.14)
            ren_edge[:, :-1] |= h_edge
            ren_edge[:-1, :] |= v_edge
            ren_edge &= active
            if int(np.sum(ren_edge)) >= 6:
                cap = max(8.0, math.hypot(w, h) * 0.25)
                mean_d = float(np.mean(np.minimum(cap, dref["ref_edt"][ren_edge])))
                edt_loss = mean_d / cap

        # Skyline MAE (M01: only active in open_sky regime)
        skyline_loss = 0.0
        if sky_comp and dref["ref_skyline"] is not None:
            cols = dref["ref_skyline"].shape[0]
            hit_col = depths > 0.0
            first_hit = np.where(np.any(hit_col, axis=0), np.argmax(hit_col, axis=0), h).astype(np.float32) / h
            s_err = 0.0
            for c in range(cols):
                x0 = int((c / cols) * w)
                x1 = max(x0 + 1, int(((c + 1) / cols) * w))
                s_err += abs(float(np.median(first_hit[x0:x1])) - float(dref["ref_skyline"][c]))
            skyline_loss = s_err / cols

        # Pairwise ordering penalty
        order_loss = 0.0
        prom = [
            (nid, _median(node_ref[nid]), _median(zs))
            for nid, zs in node_z.items()
            if len(zs) >= max(4, int(n * 0.008))
        ]
        for i in range(len(prom)):
            for j in range(i + 1, len(prom)):
                _n1, r1, z1 = prom[i]
                _n2, r2, z2 = prom[j]
                if r1 < r2:
                    r1, z1, r2, z2 = r2, z2, r1, z1
                gap = r1 - r2
                if gap >= 0.10 and z1 > z2 + 0.5:
                    order_loss += 0.6 * gap

        # M01 Regime-adaptive weighting: non-sky scenes elevate normal & EDT weights.
        w_normal = 0.75 if not sky_comp else 0.40
        w_edt = 0.65 if not sky_comp else 0.35
        depth_loss = (
            0.45 * corr_loss
            + 1.10 * mae
            + 0.85 * seesaw_loss
            + 1.10 * skyline_loss
            + w_normal * normal_loss
            + w_edt * edt_loss
            + order_loss
        )
        return depth_loss, seesaw, skyline_loss, normal_cos, edt_loss

    def _evaluate_view(self, pview, level="fine"):
        bpy.context.view_layer.update()
        depsgraph = bpy.context.evaluated_depsgraph_get()
        cam = pview["camera"]
        proj_loss = self._evaluate_checks_np(pview)
        depth_loss, seesaw, skyline_loss, normal_cos, edt_loss = self._evaluate_depth_np(pview, depsgraph, level=level)

        reg = 0.0
        lens = float(cam.data.lens)
        if lens < 14.0 or lens > 120.0:
            reg += 5.0
        fwd = (cam.matrix_world.to_3x3() @ Vector((0.0, 0.0, -1.0))).normalized()
        if float(fwd.z) > -0.42 and self.terrain_bvhs:
            loc = cam.matrix_world.translation
            gz = self._terrain_height_at(loc.x, loc.y, loc.z)
            if gz is not None and loc.z < gz + 0.45:
                deficit = (gz + 0.45) - loc.z
                reg += 8.0 * deficit * deficit

        total = 1.85 * proj_loss + 1.0 * depth_loss + reg
        return {
            "loss": round(total, 5),
            "projLoss": round(proj_loss, 5),
            "depthLoss": round(depth_loss, 5),
            "seesaw": round(seesaw, 4),
            "skylineLoss": round(skyline_loss, 4),
            "normalCos": round(normal_cos, 4),
            "edtLoss": round(edt_loss, 4),
        }

    def _snapshot_cam(self, cam, metrics):
        return {
            "location": [round(float(x), 3) for x in cam.location],
            "rotationEuler": [round(float(x), 4) for x in cam.rotation_euler],
            "lens": round(float(cam.data.lens), 2),
            **metrics,
        }

    def _apply_aim_at(self, cam, target_pt):
        cam.rotation_mode = "XYZ"
        direction = target_pt - cam.location
        if direction.length > 1e-4:
            cam.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()

    def _update_pareto(self, archive, cam, metrics):
        """Maintain non-dominated Pareto front on (projLoss, depthLoss)."""
        p_new = metrics["projLoss"]
        d_new = metrics["depthLoss"]
        for entry in archive:
            if entry["projLoss"] <= p_new + 1e-5 and entry["depthLoss"] <= d_new + 1e-5:
                return
        kept = [
            e for e in archive
            if not (p_new <= e["projLoss"] + 1e-5 and d_new <= e["depthLoss"] + 1e-5)
        ]
        kept.append({
            "projLoss": p_new,
            "depthLoss": d_new,
            "loss": metrics["loss"],
            "loc": cam.location.copy(),
            "rot": cam.rotation_euler.copy(),
            "lens": float(cam.data.lens),
            "metrics": metrics,
        })
        archive[:] = kept[-24:]

    def _select_pareto_winner(self, archive, init_proj):
        if not archive:
            return None
        min_proj = min(e["projLoss"] for e in archive)
        # Within a tight 2D projection budget (min_proj + 0.025 and not regressing beyond init_proj + 0.02),
        # pick the pose with the lowest 3D depth+normal+EDT loss.
        proj_cap = min(max(init_proj, min_proj) + 0.02, min_proj + 0.025)
        eligible = [e for e in archive if e["projLoss"] <= proj_cap]
        if eligible:
            return min(eligible, key=lambda e: (e["depthLoss"] + 0.35 * e["projLoss"]))
        return min(archive, key=lambda e: e["loss"])

    def _refine_camera_powell(self, pview, passes, cam_step, lens_step, rot_step_deg, pareto_archive, level="fine"):
        cam = pview["camera"]
        hero = pview["hero_center"]
        best_m = self._evaluate_view(pview, level=level)
        self._update_pareto(pareto_archive, cam, best_m)
        evals = 1
        accepted = 0

        for level_idx in range(passes):
            scale_lvl = 0.5 ** level_idx
            t_step = cam_step * scale_lvl
            l_step = lens_step * scale_lvl
            r_rad = math.radians(rot_step_deg * scale_lvl)
            dz_frac = 0.24 * scale_lvl

            pass_start_loc = cam.location.copy()
            pass_start_rot = cam.rotation_euler.copy()
            pass_start_lens = float(cam.data.lens)

            to_cam = pass_start_loc - hero
            dist = max(1.5, to_cam.length)
            radial = to_cam.normalized()
            fwd = (cam.matrix_world.to_3x3() @ Vector((0.0, 0.0, -1.0))).normalized()
            is_eye_level = float(fwd.z) > -0.42
            aim_pt = pass_start_loc + fwd * dist
            gz_orig = self._terrain_height_at(pass_start_loc.x, pass_start_loc.y, pass_start_loc.z) if is_eye_level else None

            candidates = []
            # 1. Coupled Dolly-Zoom
            for sign in (-1.0, 1.0):
                ratio = _clamp(1.0 + sign * dz_frac, 0.55, 1.45)
                new_lens = _clamp(pass_start_lens * ratio, 14.0, 120.0)
                if abs(new_lens - pass_start_lens) < 0.15:
                    continue
                eff_ratio = new_lens / max(1e-3, pass_start_lens)
                new_loc = hero + radial * (dist * eff_ratio)
                candidates.append(("dolly_zoom", new_loc, pass_start_rot, new_lens, False))
                if is_eye_level and gz_orig is not None:
                    h_above = max(0.8, pass_start_loc.z - gz_orig)
                    gz_new = self._terrain_height_at(new_loc.x, new_loc.y, new_loc.z)
                    if gz_new is not None:
                        new_z = gz_new + max(0.8, h_above * (eff_ratio ** 1.35))
                        candidates.append(("dolly_zoom_low", Vector((new_loc.x, new_loc.y, new_z)), pass_start_rot, new_lens, True))

            # 2. Coupled Height-Pitch
            h_step = max(0.35, t_step * 0.65)
            for sign in (-1.0, 1.0):
                candidates.append(("height_pitch", Vector((pass_start_loc.x, pass_start_loc.y, pass_start_loc.z + sign * h_step)), pass_start_rot, pass_start_lens, True))

            # 3. Coupled Orbit-Yaw
            if r_rad > 1e-4:
                for sign in (-1.0, 1.0):
                    rot_m = Matrix.Rotation(sign * r_rad * 1.4, 3, "Z")
                    candidates.append(("orbit_yaw", hero + (rot_m @ to_cam), pass_start_rot, pass_start_lens, True))

            # 4. Fine independent axes (lens, pitch, yaw, XYZ)
            for sign in (-1.0, 1.0):
                nl = _clamp(pass_start_lens + sign * l_step, 14.0, 120.0)
                if abs(nl - pass_start_lens) >= 0.1:
                    candidates.append(("lens", pass_start_loc, pass_start_rot, nl, False))
            if r_rad > 1e-4:
                for sign in (-1.0, 1.0):
                    candidates.append(("pitch", pass_start_loc, Euler((pass_start_rot.x + sign * r_rad, pass_start_rot.y, pass_start_rot.z), "XYZ"), pass_start_lens, False))
                    candidates.append(("yaw", pass_start_loc, Euler((pass_start_rot.x, pass_start_rot.y, pass_start_rot.z + sign * r_rad), "XYZ"), pass_start_lens, False))
            for axis in range(3):
                for sign in (-1.0, 1.0):
                    delta = Vector((t_step * sign if axis == 0 else 0.0, t_step * sign if axis == 1 else 0.0, t_step * sign if axis == 2 else 0.0))
                    candidates.append(("translate", pass_start_loc + delta, pass_start_rot, pass_start_lens, False))

            for tag, cand_loc, cand_rot, cand_lens, re_aim in candidates:
                prev_loc = cam.location.copy()
                prev_rot = cam.rotation_euler.copy()
                prev_lens = float(cam.data.lens)
                if tag in {"dolly_zoom", "dolly_zoom_low", "height_pitch", "orbit_yaw"}:
                    cam.location = cand_loc
                    cam.data.lens = cand_lens
                    if re_aim:
                        self._apply_aim_at(cam, aim_pt)
                    else:
                        cam.rotation_euler = cand_rot
                else:
                    cam.location = prev_loc + (cand_loc - pass_start_loc)
                    cam.rotation_euler = Euler((
                        prev_rot.x + (cand_rot.x - pass_start_rot.x),
                        prev_rot.y + (cand_rot.y - pass_start_rot.y),
                        prev_rot.z + (cand_rot.z - pass_start_rot.z),
                    ), "XYZ")
                    cam.data.lens = _clamp(prev_lens + (cand_lens - pass_start_lens), 14.0, 120.0)
                trial = self._evaluate_view(pview, level=level)
                evals += 1
                self._update_pareto(pareto_archive, cam, trial)
                if trial["loss"] < best_m["loss"] - 1e-4:
                    best_m = trial
                    accepted += 1
                else:
                    cam.location = prev_loc
                    cam.rotation_euler = prev_rot
                    cam.data.lens = prev_lens

            # Powell conjugate-direction extrapolation step along the net displacement of this pass!
            d_loc = cam.location - pass_start_loc
            d_rot = Vector((cam.rotation_euler.x - pass_start_rot.x, cam.rotation_euler.y - pass_start_rot.y, cam.rotation_euler.z - pass_start_rot.z))
            d_lens = float(cam.data.lens) - pass_start_lens
            if d_loc.length > 1e-3 or d_rot.length > 1e-3 or abs(d_lens) > 0.1:
                for step_mult in (0.6, 1.2):
                    prev_loc = cam.location.copy()
                    prev_rot = cam.rotation_euler.copy()
                    prev_lens = float(cam.data.lens)
                    cam.location = prev_loc + d_loc * step_mult
                    cam.rotation_euler = Euler((
                        prev_rot.x + d_rot.x * step_mult,
                        prev_rot.y + d_rot.y * step_mult,
                        prev_rot.z + d_rot.z * step_mult,
                    ), "XYZ")
                    cam.data.lens = _clamp(prev_lens + d_lens * step_mult, 14.0, 120.0)
                    trial = self._evaluate_view(pview, level=level)
                    evals += 1
                    self._update_pareto(pareto_archive, cam, trial)
                    if trial["loss"] < best_m["loss"] - 1e-4:
                        best_m = trial
                        accepted += 1
                    else:
                        cam.location = prev_loc
                        cam.rotation_euler = prev_rot
                        cam.data.lens = prev_lens
                        break

        return best_m, evals, accepted

    def _optimize_camera(self, pview, passes, cam_step, lens_step, rot_step_deg):
        cam = pview["camera"]
        cam.data.shift_x = 0.0
        cam.data.shift_y = 0.0
        hero = pview["hero_center"]

        init_loc = cam.location.copy()
        init_rot = cam.rotation_euler.copy()
        init_lens = float(cam.data.lens)

        before_m = self._evaluate_view(pview, level="fine")
        before_snap = self._snapshot_cam(cam, before_m)
        evals = 1
        accepted = 0
        pareto_archive = []
        self._update_pareto(pareto_archive, cam, before_m)

        # M10: 32-point Latin Hypercube Sampling (LHS) multi-start coarse screening.
        lhs_count = int(self.request.get("lhsSamples", 32))
        lhs_starts = [(before_m["loss"], init_loc.copy(), init_rot.copy(), init_lens)]

        if lhs_count > 0:
            to_cam = init_loc - hero
            dist = max(1.5, to_cam.length)
            radial = to_cam.normalized()
            fwd = (cam.matrix_world.to_3x3() @ Vector((0.0, 0.0, -1.0))).normalized()
            is_eye_level = float(fwd.z) > -0.42
            aim_pt = init_loc + fwd * dist
            right_vec = fwd.cross(Vector((0.0, 0.0, 1.0)))
            if right_vec.length < 1e-4:
                right_vec = Vector((1.0, 0.0, 0.0))
            else:
                right_vec.normalize()

            # Evaluate initial pose on coarse level as baseline for LHS ranking.
            c0 = self._evaluate_view(pview, level="coarse")
            evals += 1
            lhs_starts = [(c0["loss"], init_loc.copy(), init_rot.copy(), init_lens)]

            samples = _lhs_samples(lhs_count, 5, seed=42)
            for s in samples:
                # s[0]: dolly-zoom ratio in [0.52, 1.85] (handles 2x focal length / 50% distance error!)
                dz_ratio = 0.52 * ((1.85 / 0.52) ** float(s[0]))
                cand_lens = _clamp(init_lens * dz_ratio, 14.0, 120.0)
                eff_ratio = cand_lens / max(1e-3, init_lens)
                # s[1]: orbit yaw in [-28 deg, +28 deg]
                orbit_rad = math.radians(-28.0 + 56.0 * float(s[1]))
                rot_m = Matrix.Rotation(orbit_rad, 3, "Z")
                base_loc = hero + (rot_m @ (radial * (dist * eff_ratio)))
                # s[2]: vertical offset in [-0.35*dist, +0.35*dist]
                dz = (-0.35 + 0.70 * float(s[2])) * dist
                # s[3]: lateral offset in [-0.22*dist, +0.22*dist]
                d_lat = (-0.22 + 0.44 * float(s[3])) * dist
                cand_loc = base_loc + right_vec * d_lat + Vector((0.0, 0.0, dz))
                if is_eye_level and self.terrain_bvhs:
                    gz = self._terrain_height_at(cand_loc.x, cand_loc.y, cand_loc.z)
                    if gz is not None and cand_loc.z < gz + 0.8:
                        cand_loc.z = gz + 0.8
                cam.location = cand_loc
                cam.data.lens = cand_lens
                self._apply_aim_at(cam, aim_pt)
                # s[4]: pitch micro-trim in [-10 deg, +10 deg]
                cam.rotation_euler.x += math.radians(-10.0 + 20.0 * float(s[4]))
                cm = self._evaluate_view(pview, level="coarse")
                evals += 1
                lhs_starts.append((cm["loss"], cam.location.copy(), cam.rotation_euler.copy(), cand_lens))

            lhs_starts.sort(key=lambda item: item[0])

        # Take Top-3 diverse starts (always ensuring initial start is considered if competitive)
        top_k = []
        for item in lhs_starts:
            if len(top_k) >= 3:
                break
            _, loc_i, _rot_i, lens_i = item
            if all((loc_i - prev[1]).length > max(0.3, cam_step * 0.25) or abs(lens_i - prev[3]) > 2.5 for prev in top_k):
                top_k.append(item)
        if not top_k:
            top_k = [(before_m["loss"], init_loc.copy(), init_rot.copy(), init_lens)]

        # Run Powell + coupled Dolly-Zoom refinement from each Top-3 start (coarse-quick for #2/#3, full fine for best).
        refined_candidates = []
        for rank, (_, s_loc, s_rot, s_lens) in enumerate(top_k):
            cam.location = s_loc.copy()
            cam.rotation_euler = s_rot.copy()
            cam.data.lens = s_lens
            sub_passes = passes if rank == 0 else max(1, passes - 2)
            lvl = "fine" if rank == 0 else "coarse"
            m_res, ev, acc = self._refine_camera_powell(pview, sub_passes, cam_step, lens_step, rot_step_deg, pareto_archive, level=lvl)
            evals += ev
            accepted += acc
            if lvl != "fine":
                m_res = self._evaluate_view(pview, level="fine")
                evals += 1
                self._update_pareto(pareto_archive, cam, m_res)
            refined_candidates.append((m_res["loss"], cam.location.copy(), cam.rotation_euler.copy(), float(cam.data.lens), m_res))

        # Fine-polish the winning refined start if rank > 0 beat rank 0
        refined_candidates.sort(key=lambda x: x[0])
        best_ref = refined_candidates[0]
        cam.location = best_ref[1].copy()
        cam.rotation_euler = best_ref[2].copy()
        cam.data.lens = best_ref[3]
        if best_ref != refined_candidates[0] or len(top_k) > 1:
            m_pol, ev_pol, acc_pol = self._refine_camera_powell(
                pview, max(1, passes // 2), cam_step * 0.35, lens_step * 0.4, rot_step_deg * 0.4, pareto_archive, level="fine"
            )
            evals += ev_pol
            accepted += acc_pol

        # Pareto frontier selection: maximize 3D depth/normal/EDT alignment within 2D projection tolerance.
        winner = self._select_pareto_winner(pareto_archive, before_m["projLoss"])
        if winner is not None and winner["loss"] <= before_m["loss"] + 0.02:
            cam.location = winner["loc"].copy()
            cam.rotation_euler = winner["rot"].copy()
            cam.data.lens = winner["lens"]
            final_m = self._evaluate_view(pview, level="fine")
            evals += 1
        else:
            cam.location = init_loc.copy()
            cam.rotation_euler = init_rot.copy()
            cam.data.lens = init_lens
            final_m = before_m

        after_snap = self._snapshot_cam(cam, final_m)
        pareto_summary = [
            {"projLoss": round(e["projLoss"], 4), "depthLoss": round(e["depthLoss"], 4), "lens": round(e["lens"], 2)}
            for e in sorted(pareto_archive, key=lambda x: x["projLoss"])[:6]
        ]
        return {
            "reference": pview["reference"],
            "camera": cam.name,
            "before": before_snap,
            "after": after_snap,
            "lhsScreened": lhs_count,
            "paretoFrontierSize": len(pareto_archive),
            "paretoFrontier": pareto_summary,
        }, evals, accepted

    # -----------------------------------------------------------------------
    # M11: Generic Low-Frequency Non-Rigid Deformation (RBF Surface & 3x3x3 FFD)
    # -----------------------------------------------------------------------

    def _deform_surface_rbf(self, node_ids, max_disp=None):
        """Place 6-12 Gaussian RBF control centers on continuous surfaces and optimize normal displacement."""
        reports = []
        evals = 0
        accepted = 0
        target_set = set(node_ids)
        meshes = [
            o for o in self.scene.objects
            if o.type == "MESH" and not o.hide_render and _resolve_node_id(o, self.name_to_node)[0] in target_set
        ]
        if not meshes:
            return reports, evals, accepted

        for obj in meshes:
            mesh = obj.data
            nv = len(mesh.vertices)
            if nv < 16:
                continue
            coords = np.empty(nv * 3, dtype=np.float32)
            mesh.vertices.foreach_get("co", coords)
            orig_pts = coords.reshape((nv, 3)).copy()
            bmin = np.min(orig_pts, axis=0)
            bmax = np.max(orig_pts, axis=0)
            span = np.maximum(1e-4, bmax - bmin)
            # Determine normal axis (smallest bounding extent -> surface thickness axis, e.g. Z for terrain/tabletop)
            n_axis = int(np.argmin(span))
            u_ax, v_ax = [ax for ax in range(3) if ax != n_axis]

            # Build 3x3 = 9 evenly spaced RBF control centers on the surface plane
            nu, nv_grid = 3, 3
            us = np.linspace(bmin[u_ax] + 0.15 * span[u_ax], bmax[u_ax] - 0.15 * span[u_ax], nu)
            vs = np.linspace(bmin[v_ax] + 0.15 * span[v_ax], bmax[v_ax] - 0.15 * span[v_ax], nv_grid)
            centers = np.array([(u, v) for u in us for v in vs], dtype=np.float32)
            sigma = float(max(span[u_ax], span[v_ax]) * 0.34)
            inv_2sig2 = 1.0 / max(1e-6, 2.0 * sigma * sigma)

            # Precompute Gaussian basis matrix B (nv x 9)
            du = orig_pts[:, u_ax : u_ax + 1] - centers[None, :, 0]
            dv = orig_pts[:, v_ax : v_ax + 1] - centers[None, :, 1]
            basis = np.exp(-(du * du + dv * dv) * inv_2sig2).astype(np.float32)

            weights = np.zeros(centers.shape[0], dtype=np.float32)
            step_base = float(max_disp if max_disp is not None else max(0.25, min(6.0, float(max(span[u_ax], span[v_ax])) * 0.06)))

            def apply_w(w_vec):
                cur = orig_pts.copy()
                cur[:, n_axis] += basis @ w_vec
                mesh.vertices.foreach_set("co", cur.ravel())
                mesh.update()

            cur_loss = self._hard_view_loss(level="coarse")
            evals += len(self.prepared_views)
            before_loss = cur_loss

            for lvl in range(2):
                step = step_base * (0.5 ** lvl)
                for k in range(centers.shape[0]):
                    best_k = weights[k]
                    for sign in (-1.0, 1.0):
                        weights[k] = best_k + sign * step
                        apply_w(weights)
                        trial = self._hard_view_loss(level="coarse")
                        evals += len(self.prepared_views)
                        if trial < cur_loss - 1e-4:
                            cur_loss = trial
                            best_k = weights[k]
                            accepted += 1
                    weights[k] = best_k
                    apply_w(weights)

            reports.append({
                "mode": "rbf_surface",
                "objectName": obj.name,
                "controlPoints": int(centers.shape[0]),
                "beforeLoss": round(before_loss, 5),
                "afterLoss": round(cur_loss, 5),
                "maxWeightDelta": round(float(np.max(np.abs(weights))), 4),
            })
        return reports, evals, accepted

    def _deform_object_ffd(self, node_ids, step_frac=0.12):
        """Attach a 3x3x3 Lattice (27 control points), optimize low-frequency silhouette warp, and apply."""
        reports = []
        evals = 0
        accepted = 0
        target_set = set(node_ids)
        meshes = [
            o for o in self.scene.objects
            if o.type == "MESH" and not o.hide_render and _resolve_node_id(o, self.name_to_node)[0] in target_set
        ]
        for obj in meshes:
            if len(obj.data.vertices) < 8:
                continue
            lat_data = bpy.data.lattices.new(f"_FFD_{obj.name}")
            lat_data.points_u = 3
            lat_data.points_v = 3
            lat_data.points_w = 3
            lat_obj = bpy.data.objects.new(f"_FFD_{obj.name}", lat_data)
            self.scene.collection.objects.link(lat_obj)

            # Fit lattice to object local bounding box
            bb = [Vector(c) for c in obj.bound_box]
            bmin = Vector((min(c.x for c in bb), min(c.y for c in bb), min(c.z for c in bb)))
            bmax = Vector((max(c.x for c in bb), max(c.y for c in bb), max(c.z for c in bb)))
            center_l = (bmin + bmax) * 0.5
            dims_l = Vector((max(1e-3, bmax.x - bmin.x), max(1e-3, bmax.y - bmin.y), max(1e-3, bmax.z - bmin.z)))
            lat_obj.matrix_world = obj.matrix_world @ Matrix.Translation(center_l) @ Matrix.Diagonal((dims_l.x * 1.02, dims_l.y * 1.02, dims_l.z * 1.02, 1.0))

            mod = obj.modifiers.new(name="_FFD_Opt", type="LATTICE")
            mod.object = lat_obj

            # Low-dimensional symmetric FFD basis over the 3x3x3 control points:
            # (top_taper_x, top_taper_y, mid_bulge, top_height, shear_x, shear_y)
            orig_lpts = [p.co_deform.copy() for p in lat_data.points]
            params = [0.0, 0.0, 0.0, 0.0, 0.0, 0.0]

            def apply_ffd(pvec):
                t_x, t_y, bulge, top_z, sh_x, sh_y = pvec
                for idx, p in enumerate(lat_data.points):
                    base = orig_lpts[idx]
                    # base coords are in [-0.5, 0.5]
                    w_top = max(0.0, base.z + 0.5)  # 0 at bottom, 0.5 mid, 1.0 top
                    w_mid = 1.0 - abs(base.z) * 2.0  # 1 at mid, 0 at ends
                    nx = base.x * (1.0 + t_x * w_top + bulge * w_mid) + sh_x * w_top
                    ny = base.y * (1.0 + t_y * w_top + bulge * w_mid) + sh_y * w_top
                    nz = base.z + top_z * w_top
                    p.co_deform = Vector((nx, ny, nz))
                lat_data.update_tag()
                obj.update_tag()
                # Refresh sampled local points for projection loss
                bpy.context.view_layer.update()
                dg = bpy.context.evaluated_depsgraph_get()
                new_pts = _sample_object_local_points_np(obj, dg, max_pts=96)
                if new_pts is not None:
                    self.obj_samples[obj.name] = (obj, new_pts)
                    nid_o, _ = _resolve_node_id(obj, self.name_to_node)
                    if nid_o and nid_o in self.node_samples:
                        self.node_samples[nid_o] = [
                            (o2, new_pts if o2 == obj else p2) for o2, p2 in self.node_samples[nid_o]
                        ]

            cur_loss = self._hard_view_loss(level="coarse")
            evals += len(self.prepared_views)
            before_loss = cur_loss

            for lvl in range(2):
                step = step_frac * (0.5 ** lvl)
                for k in range(len(params)):
                    best_val = params[k]
                    for sign in (-1.0, 1.0):
                        params[k] = _clamp(best_val + sign * step, -0.35, 0.35)
                        apply_ffd(params)
                        trial = self._hard_view_loss(level="coarse")
                        evals += len(self.prepared_views)
                        if trial < cur_loss - 1e-4:
                            cur_loss = trial
                            best_val = params[k]
                            accepted += 1
                    params[k] = best_val
                    apply_ffd(params)

            # Bake deformed mesh cleanly and remove temporary Lattice modifier & object
            bpy.context.view_layer.update()
            dg = bpy.context.evaluated_depsgraph_get()
            ev_obj = obj.evaluated_get(dg)
            ev_mesh = ev_obj.to_mesh()
            try:
                if len(ev_mesh.vertices) == len(obj.data.vertices):
                    buf = np.empty(len(ev_mesh.vertices) * 3, dtype=np.float32)
                    ev_mesh.vertices.foreach_get("co", buf)
                    obj.data.vertices.foreach_set("co", buf)
                    obj.data.update()
            finally:
                ev_obj.to_mesh_clear()
            obj.modifiers.remove(mod)
            bpy.data.objects.remove(lat_obj, do_unlink=True)
            bpy.data.lattices.remove(lat_data)

            reports.append({
                "mode": "ffd_lattice",
                "objectName": obj.name,
                "params": [round(v, 4) for v in params],
                "beforeLoss": round(before_loss, 5),
                "afterLoss": round(cur_loss, 5),
            })
        return reports, evals, accepted

    def _movable_roots(self, movable_ids):
        movable_set = set(movable_ids)
        objs = [o for o in self.scene.objects if _resolve_node_id(o, self.name_to_node)[0] in movable_set]
        roots = []
        for obj in objs:
            if obj.type in {"CAMERA", "LIGHT"}:
                continue
            parent = obj.parent
            while parent and parent not in objs:
                parent = parent.parent
            if parent is None:
                roots.append(obj)
        return roots

    def _hard_view_loss(self, level="fine"):
        """M10 Hard-View dynamic softmax weighting across views so weak views cannot be diluted."""
        losses = []
        base_w = []
        for pv in self.prepared_views:
            m = self._evaluate_view(pv, level=level)
            losses.append(m["loss"])
            base_w.append(pv["weight"])
        if len(losses) <= 1:
            return losses[0] * base_w[0] if losses else 0.0
        arr = np.asarray(losses, dtype=np.float64)
        bw = np.asarray(base_w, dtype=np.float64)
        # Soft-max temperature beta=3.0 focuses gradient on worst views while keeping sum smooth.
        shifted = 3.0 * (arr - float(np.max(arr)))
        dyn = bw * np.exp(shifted)
        dyn_norm = dyn / max(1e-9, float(np.sum(dyn)))
        return float(np.sum(dyn_norm * arr)) * float(np.sum(bw)) / len(losses)

    def _total_loss(self, level="fine"):
        return sum(pv["weight"] * self._evaluate_view(pv, level=level)["loss"] for pv in self.prepared_views)

    def run(self):
        t0 = time.monotonic()
        try:
            if not self.prepared_views:
                raise ValueError("Composition optimizer requires at least one paired perspective camera.")
            passes = max(1, min(6, int(self.request.get("passes", 4))))
            opt_cams = bool(self.request.get("optimizeCameras", True))
            movable_ids = list(self.request.get("movableNodeIds") or [])
            t_step = float(self.request.get("translationStep", 6.0))
            lens_step = float(self.request.get("lensStepMm", 6.0))
            rot_step = float(self.request.get("rotationStepDegrees", 4.0))
            iso_ray_slide = bool(self.request.get("isoPrimaryRaySlide", len(self.prepared_views) >= 2))
            allow_ray_scale = bool(self.request.get("allowRaySlideScale", False))
            allow_scale = bool(self.request.get("allowScale", True))
            scale_step = _clamp(float(self.request.get("scaleStep", 0.12)), 0.02, 0.35)
            deform_mode = self.request.get("deformMode")
            deform_node_ids = list(self.request.get("deformNodeIds") or [])

            initial_total = self._total_loss(level="fine")
            total_evals = len(self.prepared_views)
            total_accepted = 0
            cam_reports = []

            if opt_cams:
                for pview in self.prepared_views:
                    dist = max(2.0, (pview["camera"].location - pview["hero_center"]).length)
                    cam_step = float(self.request.get("cameraStep") or max(0.8, min(25.0, dist * 0.14)))
                    rep, ev, acc = self._optimize_camera(pview, passes, cam_step, lens_step, rot_step)
                    cam_reports.append(rep)
                    total_evals += ev
                    total_accepted += acc

            node_reports = []
            if movable_ids:
                roots = self._movable_roots(movable_ids)
                primary_cam = self.prepared_views[0]["camera"]
                primary_origin = primary_cam.matrix_world.translation.copy()
                cur_total = self._hard_view_loss(level="coarse")
                total_evals += len(self.prepared_views)
                cumulative_scale = {nid: 1.0 for nid in movable_ids}

                for level_idx in range(passes):
                    step = t_step * (0.5 ** level_idx)
                    ang = math.radians(rot_step * (0.5 ** level_idx))
                    lam_step = 0.16 * (0.5 ** level_idx)
                    s_step = scale_step * (0.5 ** level_idx)
                    for nid in movable_ids:
                        group = [o for o in roots if _resolve_node_id(o, self.name_to_node)[0] == nid]
                        if not group:
                            continue
                        orig = {o: o.matrix_world.copy() for o in group}
                        pivot = sum((o.matrix_world.translation for o in group), Vector((0, 0, 0))) / len(group)
                        ground_pivot = _ground_pivot(group, orig)

                        best_loss = cur_total
                        best_state = None
                        best_scale_cum = cumulative_scale[nid]

                        # M12: Iso-Primary-View Ray-Slide candidates (preserve primary-view 2D projection!)
                        if iso_ray_slide:
                            for sign in (-1.0, 1.0):
                                lam = _clamp(1.0 + sign * lam_step, 0.55, 1.65)
                                next_cum = _clamp(cumulative_scale[nid] * (lam if allow_ray_scale else 1.0), 0.65, 1.45)
                                eff_lam = (next_cum / max(cumulative_scale[nid], 1e-4)) if allow_ray_scale else lam
                                _ray_slide_group(group, orig, primary_origin, eff_lam, allow_uniform_scale=allow_ray_scale)
                                trial = self._hard_view_loss(level="coarse")
                                total_evals += len(self.prepared_views)
                                if trial < best_loss - 1e-4:
                                    best_loss = trial
                                    best_state = {o: o.matrix_world.copy() for o in group}
                                    best_scale_cum = next_cum
                            for o, m in orig.items():
                                o.matrix_world = m

                        # Standard 6-DOF XYZ + Z-rotation + grounded uniform scale moves (skipped if strict isoPrimaryRaySlide requested)
                        if not (iso_ray_slide and self.request.get("strictIsoPrimaryRaySlide")):
                            moves = [
                                Matrix.Translation(Vector((step * s if ax == 0 else 0, step * s if ax == 1 else 0, step * s if ax == 2 else 0)))
                                for ax in range(3) for s in (-1.0, 1.0)
                            ]
                            if ang > 1e-4:
                                for s in (-1.0, 1.0):
                                    moves.append(Matrix.Translation(pivot) @ Matrix.Rotation(ang * s, 4, "Z") @ Matrix.Translation(-pivot))
                            for chg in moves:
                                for o, m in orig.items():
                                    o.matrix_world = chg @ m
                                trial = self._hard_view_loss(level="coarse")
                                total_evals += len(self.prepared_views)
                                if trial < best_loss - 1e-4:
                                    best_loss = trial
                                    best_state = {o: o.matrix_world.copy() for o in group}
                                    best_scale_cum = cumulative_scale[nid]
                            if allow_scale and self.roles.get(nid) != "terrain":
                                for s in (-1.0, 1.0):
                                    next_cum = _clamp(cumulative_scale[nid] * (1.0 + s * s_step), 0.65, 1.45)
                                    eff_factor = next_cum / max(cumulative_scale[nid], 1e-4)
                                    if abs(eff_factor - 1.0) <= 1e-3:
                                        continue
                                    _scale_group_grounded(group, orig, eff_factor, ground_pivot)
                                    trial = self._hard_view_loss(level="coarse")
                                    total_evals += len(self.prepared_views)
                                    if trial < best_loss - 1e-4:
                                        best_loss = trial
                                        best_state = {o: o.matrix_world.copy() for o in group}
                                        best_scale_cum = next_cum
                                for o, m in orig.items():
                                    o.matrix_world = m

                        if best_state is not None:
                            for o, m in best_state.items():
                                o.matrix_world = m
                            cur_total = best_loss
                            cumulative_scale[nid] = best_scale_cum
                            total_accepted += 1
                        else:
                            for o, m in orig.items():
                                o.matrix_world = m

                for nid in movable_ids:
                    group = [o for o in roots if _resolve_node_id(o, self.name_to_node)[0] == nid]
                    if group:
                        node_reports.append({
                            "nodeId": nid,
                            "location": [round(float(x), 3) for x in group[0].matrix_world.translation],
                            "scaleFactor": round(float(cumulative_scale.get(nid, 1.0)), 3),
                        })

            # M11: Optional low-frequency non-rigid deformation (RBF surface / 3x3x3 Lattice FFD)
            deform_reports = []
            if deform_mode == "rbf_surface" and deform_node_ids:
                d_rep, d_ev, d_acc = self._deform_surface_rbf(deform_node_ids)
                deform_reports.extend(d_rep)
                total_evals += d_ev
                total_accepted += d_acc
            elif deform_mode == "ffd_lattice" and deform_node_ids:
                d_rep, d_ev, d_acc = self._deform_object_ffd(deform_node_ids)
                deform_reports.extend(d_rep)
                total_evals += d_ev
                total_accepted += d_acc

            final_total = self._total_loss(level="fine")
            total_evals += len(self.prepared_views)
            elapsed_ms = round((time.monotonic() - t0) * 1000.0, 1)
            return {
                "mode": "composition",
                "beforeLoss": round(initial_total, 5),
                "afterLoss": round(final_total, 5),
                "evaluations": total_evals,
                "acceptedMoves": total_accepted,
                "elapsedMs": elapsed_ms,
                "cameras": cam_reports,
                "movedNodes": node_reports,
                "movableNodeIds": movable_ids,
                **({"deformations": deform_reports} if deform_reports else {}),
                "visualVerificationRequired": True,
            }
        finally:
            self.restore_visibility()
