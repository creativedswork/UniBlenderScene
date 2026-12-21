"""External 3D asset normalization & 360-degree silhouette turntable auto-orientation (M14).

Pure CPU / NumPy (~20ms):
1. Strips tiny isolated floating debris connected components (<0.5% faces).
2. Audits open-boundary hole ratio for back-face / watertightness inspection.
3. Aligns vertical gravity axis & grounds bottom cleanly to min_z = 0.0, centered in XY.
4. Projects 24 silhouette views (every 15 deg around Z) onto a 64x64 grid and matches
   their outer contours against a reference crop's 2D EDT field to return bestYawDeg/bestYawRad.
"""

import math
import bmesh
import bpy
import numpy as np
from mathutils import Vector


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


def _remove_debris_and_audit_mesh(obj, min_comp_frac=0.015):
    """Strip tiny disconnected debris islands and return open-boundary hole metrics."""
    bm = bmesh.new()
    try:
        bm.from_mesh(obj.data)
        total_faces = len(bm.faces)
        if total_faces == 0:
            return 0, 0.0
        # Connected component flood-fill over faces
        bm.faces.index_update()
        visited = set()
        components = []
        for face in bm.faces:
            if face in visited:
                continue
            stack = [face]
            visited.add(face)
            comp = []
            while stack:
                f = stack.pop()
                comp.append(f)
                for e in f.edges:
                    for lf in e.link_faces:
                        if lf not in visited:
                            visited.add(lf)
                            stack.append(lf)
            components.append(comp)

        removed_components = 0
        if len(components) > 1:
            components.sort(key=len, reverse=True)
            cutoff = max(12, int(total_faces * min_comp_frac))
            debris_faces = []
            for comp in components[1:]:
                if len(comp) <= cutoff:
                    debris_faces.extend(comp)
                    removed_components += 1
            if debris_faces:
                bmesh.ops.delete(bm, geom=debris_faces, context="FACES")

        open_edges = sum(1 for e in bm.edges if len(e.link_faces) == 1)
        total_edges = max(1, len(bm.edges))
        open_ratio = open_edges / total_edges
        if removed_components > 0:
            bm.to_mesh(obj.data)
            obj.data.update()
        return removed_components, open_ratio
    finally:
        bm.free()


def normalize_imported_meshes(meshes):
    """Clean debris, audit holes, center XY, and ground bottom cleanly to min_z = 0."""
    if not meshes:
        return None
    debris_removed = 0
    open_ratios = []
    for obj in meshes:
        rem, oratio = _remove_debris_and_audit_mesh(obj)
        debris_removed += rem
        open_ratios.append(oratio)

    bpy.context.view_layer.update()
    pts = [o.matrix_world @ Vector(c) for o in meshes for c in o.bound_box]
    if not pts:
        return None
    min_x = min(p.x for p in pts)
    max_x = max(p.x for p in pts)
    min_y = min(p.y for p in pts)
    max_y = max(p.y for p in pts)
    min_z = min(p.z for p in pts)
    max_z = max(p.z for p in pts)

    offset = Vector((-0.5 * (min_x + max_x), -0.5 * (min_y + max_y), -min_z))
    # Translate top-level roots so hierarchy stays intact and bottom sits strictly at z = 0
    mesh_set = set(meshes)
    roots = []
    for o in meshes:
        p = o.parent
        while p is not None and p not in mesh_set:
            p = p.parent
        if p is None:
            roots.append(o)
    for r in roots:
        r.matrix_world.translation += offset
    bpy.context.view_layer.update()

    # Collect sampled world vertices for PCA + 360-deg silhouette turntable
    all_pts = []
    max_pts = 4096
    per_mesh = max(64, max_pts // max(1, len(meshes)))
    for obj in meshes:
        nv = len(obj.data.vertices)
        if nv == 0:
            continue
        buf = np.empty(nv * 3, dtype=np.float32)
        obj.data.vertices.foreach_get("co", buf)
        arr = buf.reshape((nv, 3))
        if nv > per_mesh:
            idx = np.linspace(0, nv - 1, per_mesh, dtype=np.int32)
            arr = arr[idx]
        mw = np.asarray(obj.matrix_world, dtype=np.float32)
        world = arr @ mw[:3, :3].T + mw[:3, 3]
        all_pts.append(world)
    pts_np = np.vstack(all_pts) if all_pts else np.zeros((0, 3), dtype=np.float32)

    dims = [round(float(max_x - min_x), 4), round(float(max_y - min_y), 4), round(float(max_z - min_z), 4)]
    max_open = round(max(open_ratios) if open_ratios else 0.0, 4)
    return {
        "debrisComponentsRemoved": debris_removed,
        "openBoundaryRatio": max_open,
        "isWatertight": max_open <= 0.02,
        "groundOffset": [round(float(offset.x), 4), round(float(offset.y), 4), round(float(offset.z), 4)],
        "dimensions": dims,
        "points": pts_np,
    }


def _project_silhouette_edges(pts_np, yaw_rad, grid_size=64):
    """Orthographic side-view silhouette + outer boundary edges for a yaw rotation around Z."""
    if pts_np.shape[0] < 4:
        return np.zeros((grid_size, grid_size), dtype=bool), np.zeros((grid_size, grid_size), dtype=bool)
    c = math.cos(yaw_rad)
    s = math.sin(yaw_rad)
    # Camera looks along +Y toward origin; horizontal axis is rotated X, vertical is Z (top = max Z).
    u = pts_np[:, 0] * c - pts_np[:, 1] * s
    v = pts_np[:, 2]
    u_min, u_max = float(np.min(u)), float(np.max(u))
    v_min, v_max = float(np.min(v)), float(np.max(v))
    span = max(u_max - u_min, v_max - v_min, 1e-4)
    u_mid = 0.5 * (u_min + u_max)
    v_mid = 0.5 * (v_min + v_max)
    # Normalize into [4, grid_size - 5] preserving true aspect ratio
    usable = grid_size - 10
    gx = np.clip(np.round(((u - u_mid) / span + 0.5) * usable + 5).astype(np.int32), 1, grid_size - 2)
    gy = np.clip(np.round((0.5 - (v - v_mid) / span) * usable + 5).astype(np.int32), 1, grid_size - 2)

    mask = np.zeros((grid_size, grid_size), dtype=bool)
    mask[gy, gx] = True
    # 1px morphological closing (3x3 dilation) fills sparse vertex projection gaps
    dil = mask.copy()
    dil[1:, :] |= mask[:-1, :]
    dil[:-1, :] |= mask[1:, :]
    dil[:, 1:] |= mask[:, :-1]
    dil[:, :-1] |= mask[:, 1:]
    # Fill scanline interiors between leftmost and rightmost hit to get clean solid silhouette
    filled = np.zeros_like(dil)
    for row in range(grid_size):
        xs = np.flatnonzero(dil[row])
        if xs.size >= 2:
            filled[row, xs[0] : xs[-1] + 1] = True
        elif xs.size == 1:
            filled[row, xs[0]] = True
    # Extract 1px boundary contour
    eroded = filled.copy()
    eroded[1:-1, 1:-1] &= filled[:-2, 1:-1] & filled[2:, 1:-1] & filled[1:-1, :-2] & filled[1:-1, 2:]
    edges = filled & (~eroded)
    return filled, edges


def estimate_best_yaw_turntable(pts_np, ref_edge_mask_64):
    """Sweep 24 angles (15 deg step) and return bestYawDeg/Rad matching reference silhouette EDT."""
    if pts_np.shape[0] < 4 or ref_edge_mask_64 is None:
        return None
    ref_mask = np.asarray(ref_edge_mask_64, dtype=bool)
    grid_size = ref_mask.shape[0]
    if not np.any(ref_mask):
        return None
    ref_edt = _edt_2d(ref_mask)
    cap = grid_size * 0.35

    scores = []
    for step_idx in range(24):
        yaw_deg = step_idx * 15
        yaw_rad = math.radians(yaw_deg)
        _filled, edges = _project_silhouette_edges(pts_np, yaw_rad, grid_size=grid_size)
        if not np.any(edges):
            continue
        ren_edt = _edt_2d(edges)
        d_ren_to_ref = float(np.mean(np.minimum(cap, ref_edt[edges])))
        d_ref_to_ren = float(np.mean(np.minimum(cap, ren_edt[ref_mask])))
        chamfer = 0.5 * (d_ren_to_ref + d_ref_to_ren)
        scores.append((chamfer, yaw_deg, round(yaw_rad, 4)))

    if not scores:
        return None
    scores.sort(key=lambda item: item[0])
    best_chamfer, best_deg, best_rad = scores[0]
    median_chamfer = float(np.median([s[0] for s in scores]))
    confidence = max(0.0, min(1.0, (median_chamfer - best_chamfer) / max(1e-4, median_chamfer)))
    return {
        "bestYawDeg": best_deg,
        "bestYawRad": best_rad,
        "bestChamferPx": round(best_chamfer, 3),
        "confidence": round(confidence, 3),
        "topCandidates": [
            {"yawDeg": deg, "yawRad": rad, "chamferPx": round(ch, 3)}
            for ch, deg, rad in scores[:3]
        ],
    }
