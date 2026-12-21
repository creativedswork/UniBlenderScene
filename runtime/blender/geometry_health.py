"""Generic BMesh/BVH geometry health guardrails, convex hull proxies, and spatial hashing.

Implements:
- M13: Floating component detection, interpenetration overlap check, one-click topology cleanup
  (remove doubles, recalc normals, degenerate/needle face pruning, open-boundary/non-manifold
  audit), dihedral crease protection, and camera-to-subject sightline corridor guardrail.
- M15: 64-128 face convex hull BVH proxy caching for high-poly (>2000 faces) meshes and
  world-grid spatial hash deterministic seeding for procedural scatter stability.
"""

import math
import bmesh
import bpy
import numpy as np
from mathutils import Vector
from mathutils.bvhtree import BVHTree


_PASSIVE_ROLES = {"terrain", "scatter_layer", "background_envelope", "volume_effect"}
_PROXY_BVH_CACHE = {}


# ---------------------------------------------------------------------------
# M15: Spatial Hash Deterministic Seed & Convex Hull Proxy
# ---------------------------------------------------------------------------

def spatial_hash_seed(x, y, z=0.0, cell_size=1.0, salt=0):
    """Deterministic 32-bit seed from world coordinates; invariant to local instance insertions."""
    cs = max(1e-6, float(cell_size))
    ix = int(math.floor(float(x) / cs))
    iy = int(math.floor(float(y) / cs))
    iz = int(math.floor(float(z) / cs))
    h = (ix * 73856093) ^ (iy * 19349663) ^ (iz * 83492791) ^ (int(salt) * 2654435761)
    h &= 0xFFFFFFFF
    # Splitmix32 finalizer for high avalanche quality
    h = ((h ^ (h >> 16)) * 0x85EBCA6B) & 0xFFFFFFFF
    h = ((h ^ (h >> 13)) * 0xC2B2AE35) & 0xFFFFFFFF
    h = (h ^ (h >> 16)) & 0xFFFFFFFF
    return h


def build_convex_hull_proxy_bvh(obj, depsgraph, high_poly_threshold=2000, max_sample_verts=96):
    """Return a cached 64-128 face convex hull BVHTree for high-poly meshes (>2000 faces)."""
    if obj.type != "MESH":
        return None, 0
    ev = obj.evaluated_get(depsgraph)
    mesh = ev.to_mesh()
    try:
        n_polys = len(mesh.polygons)
        n_verts = len(mesh.vertices)
        if n_polys == 0 or n_verts < 4:
            return None, 0
        if n_polys <= high_poly_threshold:
            return BVHTree.FromObject(obj, depsgraph), n_polys

        key = (obj.data.as_pointer(), n_verts, n_polys, tuple(round(v, 4) for row in obj.matrix_world for v in row))
        cached = _PROXY_BVH_CACHE.get(key)
        if cached is not None:
            return cached

        coords = np.empty(n_verts * 3, dtype=np.float32)
        mesh.vertices.foreach_get("co", coords)
        pts = coords.reshape((n_verts, 3))

        # Preserve extreme points on 26 cardinal/diagonal directions + uniform stride to keep hull tight & <=128 faces.
        chosen_idx = set()
        for dx in (-1.0, 0.0, 1.0):
            for dy in (-1.0, 0.0, 1.0):
                for dz in (-1.0, 0.0, 1.0):
                    if dx == 0.0 and dy == 0.0 and dz == 0.0:
                        continue
                    proj = pts[:, 0] * dx + pts[:, 1] * dy + pts[:, 2] * dz
                    chosen_idx.add(int(np.argmax(proj)))
        remaining = max(0, max_sample_verts - len(chosen_idx))
        if remaining > 0 and n_verts > remaining:
            stride_idx = np.linspace(0, n_verts - 1, remaining, dtype=np.int32)
            for idx in stride_idx:
                chosen_idx.add(int(idx))

        bm = bmesh.new()
        mw = obj.matrix_world
        try:
            for idx in chosen_idx:
                p = pts[idx]
                bm.verts.new(mw @ Vector((float(p[0]), float(p[1]), float(p[2]))))
            bm.verts.ensure_lookup_table()
            if len(bm.verts) < 4:
                return BVHTree.FromObject(obj, depsgraph), n_polys
            bmesh.ops.convex_hull(bm, input=list(bm.verts))
            bmesh.ops.triangulate(bm, faces=list(bm.faces))
            hull_faces = len(bm.faces)
            bvh = BVHTree.FromBMesh(bm)
        finally:
            bm.free()

        if len(_PROXY_BVH_CACHE) > 256:
            _PROXY_BVH_CACHE.clear()
        _PROXY_BVH_CACHE[key] = (bvh, hull_faces)
        return bvh, hull_faces
    finally:
        ev.to_mesh_clear()


# ---------------------------------------------------------------------------
# M13: One-Click Topology Self-Healing + Crease Protection
# ---------------------------------------------------------------------------

def cleanup_mesh(obj, merge_dist=1e-4, crease_angle_deg=35.0):
    """Merge doubles, recalc outward normals, drop degenerate/needle faces, apply crease protection."""
    if obj is None or obj.type != "MESH" or obj.data is None:
        return {"ok": False, "reason": "Object is not a mesh."}
    mesh = obj.data
    bm = bmesh.new()
    try:
        bm.from_mesh(mesh)
        before_verts = len(bm.verts)
        before_faces = len(bm.faces)

        # 1. Remove duplicate vertices
        bmesh.ops.remove_doubles(bm, verts=list(bm.verts), dist=float(merge_dist))

        # 2. Remove degenerate / needle faces
        degen = []
        for f in bm.faces:
            area = f.calc_area()
            if area < 1e-7:
                degen.append(f)
                continue
            perim = sum(e.calc_length() for e in f.edges)
            if perim > 1e-5 and (perim * perim) / max(1e-12, area) > 2500.0:
                degen.append(f)
        if degen:
            bmesh.ops.delete(bm, geom=degen, context="FACES")

        # 3. Recalculate outward face normals
        if bm.faces:
            bmesh.ops.recalc_face_normals(bm, faces=list(bm.faces))

        # 4. Crease protection: smooth continuous surfaces, mark sharp dihedral angles >= crease_angle_deg
        crease_rad = math.radians(float(crease_angle_deg))
        sharp_count = 0
        open_boundary_edges = 0
        non_manifold_edges = 0
        for f in bm.faces:
            f.smooth = True
        for e in bm.edges:
            n_linked = len(e.link_faces)
            if n_linked == 1:
                open_boundary_edges += 1
                e.smooth = False
            elif n_linked > 2:
                non_manifold_edges += 1
                e.smooth = False
            elif n_linked == 2:
                ang = e.calc_face_angle(0.0)
                if ang >= crease_rad:
                    e.smooth = False
                    sharp_count += 1
                else:
                    e.smooth = True

        total_edges = max(1, len(bm.edges))
        bm.to_mesh(mesh)
        mesh.update()

        # Sync Blender 4.x/5.x sharp_edge attribute if present or create for crisp shading
        if len(mesh.edges) > 0:
            sharp_flags = [not e.use_edge_sharp for e in mesh.edges] if hasattr(mesh.edges[0], "use_edge_sharp") else None
            # In Blender 4.1+, sharp_edge boolean attribute drives split normals cleanly
            attr = mesh.attributes.get("sharp_edge")
            if attr is None:
                try:
                    attr = mesh.attributes.new(name="sharp_edge", type="BOOLEAN", domain="EDGE")
                except Exception:
                    attr = None
            if attr is not None and sharp_flags is not None and len(attr.data) == len(sharp_flags):
                try:
                    attr.data.foreach_set("value", [not s for s in sharp_flags])
                except Exception:
                    pass

        return {
            "ok": True,
            "objectName": obj.name,
            "removedVerts": max(0, before_verts - len(mesh.vertices)),
            "removedDegenerateFaces": max(0, before_faces - len(mesh.polygons)),
            "sharpCreaseEdges": sharp_count,
            "openBoundaryEdges": open_boundary_edges,
            "openBoundaryRatio": round(open_boundary_edges / total_edges, 4),
            "nonManifoldEdges": non_manifold_edges,
            "isWatertight": open_boundary_edges == 0 and non_manifold_edges == 0,
        }
    finally:
        bm.free()


# ---------------------------------------------------------------------------
# M13: Scene-Wide Geometry Health Audit (BMesh + BVH, < 15ms)
# ---------------------------------------------------------------------------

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


def _composite_owner(nid, parent_by_id, kind_by_id):
    """Walk up from a 'part' node to its owning composite node so sibling parts share one owner."""
    cur = nid
    seen = set()
    while cur and cur not in seen:
        seen.add(cur)
        if kind_by_id.get(cur) != "part":
            return cur
        parent = parent_by_id.get(cur)
        if not parent:
            return cur
        cur = parent
    return cur


def _are_related(obj_a, obj_b, nid_a, nid_b, parent_by_id, kind_by_id=None):
    if obj_a == obj_b:
        return True
    if nid_a and nid_b:
        if nid_a == nid_b:
            return True
        if parent_by_id.get(nid_a) == nid_b or parent_by_id.get(nid_b) == nid_a:
            return True
        if kind_by_id:
            # Sibling 'part' nodes belonging to the same composite object intentionally meet at seams.
            if (kind_by_id.get(nid_a) == "part" or kind_by_id.get(nid_b) == "part"):
                owner_a = _composite_owner(nid_a, parent_by_id, kind_by_id)
                owner_b = _composite_owner(nid_b, parent_by_id, kind_by_id)
                if owner_a and owner_a == owner_b:
                    return True
    cur = obj_a.parent
    while cur is not None:
        if cur == obj_b:
            return True
        cur = cur.parent
    cur = obj_b.parent
    while cur is not None:
        if cur == obj_a:
            return True
        cur = cur.parent
    return False


def _world_bbox(obj):
    pts = [obj.matrix_world @ Vector(c) for c in obj.bound_box]
    if not pts:
        return None
    bmin = Vector((min(p.x for p in pts), min(p.y for p in pts), min(p.z for p in pts)))
    bmax = Vector((max(p.x for p in pts), max(p.y for p in pts), max(p.z for p in pts)))
    return bmin, bmax


def _aabb_overlap(min_a, max_a, min_b, max_b, margin=0.0):
    return (
        max_a.x > min_b.x + margin and min_a.x < max_b.x - margin and
        max_a.y > min_b.y + margin and min_a.y < max_b.y - margin and
        max_a.z > min_b.z + margin and min_a.z < max_b.z - margin
    )


def _world_bvh_for_object(obj, depsgraph):
    """Build a world-space BVHTree (using convex hull proxy when >2000 faces)."""
    if len(obj.data.polygons) > 2000:
        return build_convex_hull_proxy_bvh(obj, depsgraph)
    ev = obj.evaluated_get(depsgraph)
    mesh = ev.to_mesh()
    try:
        if len(mesh.polygons) == 0:
            return None, 0
        bm = bmesh.new()
        try:
            bm.from_mesh(mesh)
            bmesh.ops.transform(bm, matrix=obj.matrix_world, verts=bm.verts)
            bmesh.ops.triangulate(bm, faces=list(bm.faces))
            return BVHTree.FromBMesh(bm), len(bm.faces)
        finally:
            bm.free()
    finally:
        ev.to_mesh_clear()


def _shrunk_world_bvh(obj, depsgraph, inset_frac=0.02):
    """Build a slightly inset world BVH so flush resting contacts do not false-trigger overlap."""
    ev = obj.evaluated_get(depsgraph)
    mesh = ev.to_mesh()
    try:
        if len(mesh.polygons) == 0:
            return None
        bm = bmesh.new()
        try:
            bm.from_mesh(mesh)
            mw = obj.matrix_world
            bmesh.ops.transform(bm, matrix=mw, verts=bm.verts)
            if len(bm.verts) >= 4 and inset_frac > 0.0:
                center = sum((v.co for v in bm.verts), Vector((0.0, 0.0, 0.0))) / len(bm.verts)
                scale = 1.0 - inset_frac
                for v in bm.verts:
                    v.co = center + (v.co - center) * scale
            bmesh.ops.triangulate(bm, faces=list(bm.faces))
            return BVHTree.FromBMesh(bm)
        finally:
            bm.free()
    finally:
        ev.to_mesh_clear()


def audit_scene_health(request=None):
    """Run generic BMesh/BVH physical sanity checks across the active Blender scene."""
    req = request or {}
    scene = bpy.context.scene
    graph = req.get("graph", [])
    phase = req.get("phase")
    audit_spatial = phase != "geometry"
    roles = {n["id"]: n.get("sceneRole") for n in graph}
    parent_by_id = {n["id"]: n.get("parentId") for n in graph}
    kind_by_id = {n["id"]: n.get("kind") for n in graph}
    name_to_node = {
        name: n["id"]
        for n in graph
        for name in n.get("blenderObjectNames", [])
    }
    bpy.context.view_layer.update()
    depsgraph = bpy.context.evaluated_depsgraph_get()

    meshes = [o for o in scene.objects if o.type == "MESH" and not o.hide_render and len(o.data.vertices) > 0]
    if not meshes:
        return {
            "passed": True,
            "floatingIssues": [],
            "interpenetrationIssues": [],
            "topologyIssues": [],
            "sightlineIntrusions": [],
            "summary": "Geometry health: no visible meshes to audit.",
        }

    # Build bounding boxes and support BVHs
    entries = []
    scene_min = Vector((1e9, 1e9, 1e9))
    scene_max = Vector((-1e9, -1e9, -1e9))
    for obj in meshes:
        nid = _resolve_node_id(obj, name_to_node)
        role = roles.get(nid) if nid else obj.get("scene_role")
        bb = _world_bbox(obj)
        if bb is None:
            continue
        bmin, bmax = bb
        if role not in {"background_envelope", "volume_effect"}:
            scene_min = Vector((min(scene_min.x, bmin.x), min(scene_min.y, bmin.y), min(scene_min.z, bmin.z)))
            scene_max = Vector((max(scene_max.x, bmax.x), max(scene_max.y, bmax.y), max(scene_max.z, bmax.z)))
        entries.append((obj, nid, role, bmin, bmax))

    scene_diag = max(1.0, (scene_max - scene_min).length) if scene_max.x > scene_min.x else 10.0
    float_thresh = float(req.get("floatThreshold", max(0.05, min(0.35, scene_diag * 0.008))))

    # Build world BVH for potential support surfaces only when auditing spatial layout (composition+).
    support_bvhs = []
    if audit_spatial:
        for obj, nid, role, bmin, bmax in entries:
            if role in {"background_envelope", "volume_effect", "scatter_layer"}:
                continue
            bvh, _ = _world_bvh_for_object(obj, depsgraph)
            if bvh is not None:
                support_bvhs.append((obj, nid, role, bmin, bmax, bvh))

    # 1. Floating object / detached-from-support detection (composition/spatial phase only)
    floating_issues = []
    for obj, nid, role, bmin, bmax in (entries if audit_spatial else []):
        if role in _PASSIVE_ROLES:
            continue
        # Skip lowest floor/base object itself
        if abs(bmin.z - scene_min.z) <= float_thresh:
            continue
        cx = 0.5 * (bmin.x + bmax.x)
        cy = 0.5 * (bmin.y + bmax.y)
        sample_pts = [
            Vector((cx, cy, bmin.z + 0.02)),
            Vector((bmin.x + 0.15 * (bmax.x - bmin.x), bmin.y + 0.15 * (bmax.y - bmin.y), bmin.z + 0.02)),
            Vector((bmax.x - 0.15 * (bmax.x - bmin.x), bmax.y - 0.15 * (bmax.y - bmin.y), bmin.z + 0.02)),
        ]
        min_gap = None
        for other_obj, other_nid, _orole, omin, omax, bvh in support_bvhs:
            if _are_related(obj, other_obj, nid, other_nid, parent_by_id, kind_by_id):
                continue
            # Also check if touching/overlapping side or top of another solid
            if _aabb_overlap(bmin - Vector((float_thresh, float_thresh, float_thresh)), bmax + Vector((float_thresh, float_thresh, float_thresh)), omin, omax):
                for sp in sample_pts:
                    loc, _n, _i, dist = bvh.find_nearest(sp, float_thresh * 2.0)
                    if loc is not None and (min_gap is None or dist < min_gap):
                        min_gap = float(dist)
            # Downward raycast for gravity gap
            if omin.z <= bmin.z + 0.05:
                for sp in sample_pts:
                    hit, _n, _i, dist = bvh.ray_cast(sp, Vector((0.0, 0.0, -1.0)), scene_diag)
                    if hit is not None:
                        gap = max(0.0, float(dist) - 0.02)
                        if min_gap is None or gap < min_gap:
                            min_gap = gap
        if min_gap is not None and min_gap > float_thresh:
            floating_issues.append({
                "objectName": obj.name,
                "nodeId": nid,
                "minSupportDistance": round(min_gap, 4),
                "threshold": round(float_thresh, 4),
                "hint": f"{obj.name} floats {min_gap:.3f}m above nearest support (threshold {float_thresh:.3f}m); use scene_utils.snap_to_support() to ground it.",
            })

    # 2. Interpenetration detection between unrelated discrete objects (composition/spatial phase only)
    interpenetration_issues = []
    discrete_entries = [e for e in entries if e[2] not in _PASSIVE_ROLES and len(e[0].data.polygons) <= 15000] if audit_spatial else []
    shrunk_cache = {}
    for i in range(len(discrete_entries)):
        obj_a, nid_a, _ra, min_a, max_a = discrete_entries[i]
        for j in range(i + 1, len(discrete_entries)):
            obj_b, nid_b, _rb, min_b, max_b = discrete_entries[j]
            if _are_related(obj_a, obj_b, nid_a, nid_b, parent_by_id, kind_by_id):
                continue
            # Require significant 3D AABB intersection (beyond flush contact tolerance)
            margin = max(0.02, min(0.08, min((max_a - min_a).length, (max_b - min_b).length) * 0.04))
            if not _aabb_overlap(min_a, max_a, min_b, max_b, margin=margin):
                continue
            bvh_a = shrunk_cache.get(obj_a.name)
            if bvh_a is None:
                bvh_a = _shrunk_world_bvh(obj_a, depsgraph, inset_frac=0.04)
                shrunk_cache[obj_a.name] = bvh_a
            bvh_b = shrunk_cache.get(obj_b.name)
            if bvh_b is None:
                bvh_b = _shrunk_world_bvh(obj_b, depsgraph, inset_frac=0.04)
                shrunk_cache[obj_b.name] = bvh_b
            if bvh_a is None or bvh_b is None:
                continue
            overlaps = bvh_a.overlap(bvh_b)
            if len(overlaps) >= 3:
                interpenetration_issues.append({
                    "objectA": obj_a.name,
                    "objectB": obj_b.name,
                    "nodeA": nid_a,
                    "nodeB": nid_b,
                    "overlapPairs": len(overlaps),
                    "hint": f"Illegal interpenetration between {obj_a.name} and {obj_b.name} ({len(overlaps)} overlapping face pairs); separate or boolean-trim cleanly.",
                })
                if len(interpenetration_issues) >= 8:
                    break
        if len(interpenetration_issues) >= 8:
            break

    # 3. Topology health (non-manifold, degenerate faces, unsmoothed curved / over-smoothed sharp creases)
    topology_issues = []
    for obj, nid, role, _bmin, _bmax in entries:
        if role in {"background_envelope", "volume_effect"} or len(obj.data.polygons) > 12000:
            continue
        bm = bmesh.new()
        try:
            bm.from_mesh(obj.data)
            degen_cnt = sum(1 for f in bm.faces if f.calc_area() < 1e-7)
            non_man = sum(1 for e in bm.edges if len(e.link_faces) > 2)
            open_edges = sum(1 for e in bm.edges if len(e.link_faces) == 1)
            n_edges = max(1, len(bm.edges))
            open_ratio = open_edges / n_edges
            is_paper_thin = role in {"subject", "architecture"} and len(bm.faces) >= 4 and open_ratio > 0.35
            if degen_cnt > 0 or non_man > 0 or is_paper_thin:
                topology_issues.append({
                    "objectName": obj.name,
                    "nodeId": nid,
                    "degenerateFaces": degen_cnt,
                    "nonManifoldEdges": non_man,
                    "openBoundaryRatio": round(open_ratio, 3),
                    "hint": f"Topology issue on {obj.name} (degen={degen_cnt}, nonManifold={non_man}, openRatio={open_ratio:.2f}); run scene_utils.cleanup_mesh(obj) or add Solidify thickness.",
                })
        finally:
            bm.free()

    # 4. Sightline Corridor Guardrail (composition/spatial phase only)
    sightline_intrusions = []
    cam = scene.camera if audit_spatial else None
    if cam is not None and cam.type == "CAMERA":
        cam_origin = cam.matrix_world.translation
        for obj, nid, role, bmin, bmax in entries:
            if role not in {"subject", "architecture"}:
                continue
            center = (bmin + bmax) * 0.5
            vec = center - cam_origin
            dist = vec.length
            if dist < 0.25:
                continue
            rdir = vec / dist
            hit, loc, _norm, _fidx, hit_obj, _mat = scene.ray_cast(depsgraph, cam_origin + rdir * 0.05, rdir, distance=max(0.05, dist - 0.1))
            if hit and hit_obj is not None and not _are_related(obj, hit_obj, nid, _resolve_node_id(hit_obj, name_to_node), parent_by_id, kind_by_id):
                hit_nid = _resolve_node_id(hit_obj, name_to_node)
                hit_role = roles.get(hit_nid) if hit_nid else hit_obj.get("scene_role")
                if hit_role in {"scatter_layer", "detail_dressing"}:
                    hit_dist = (loc - cam_origin).length
                    sightline_intrusions.append({
                        "subjectObject": obj.name,
                        "subjectNodeId": nid,
                        "blockerObject": hit_obj.name,
                        "blockerNodeId": hit_nid,
                        "blockerDistance": round(hit_dist, 3),
                        "subjectDistance": round(dist, 3),
                        "hint": f"Auxiliary object {hit_obj.name} ({hit_role}) intrudes into camera sightline to {obj.name} ({hit_dist:.2f}m vs {dist:.2f}m).",
                    })

    passed = not (floating_issues or interpenetration_issues or topology_issues or sightline_intrusions)
    parts = []
    if floating_issues:
        parts.append(f"floating={len(floating_issues)}")
    if interpenetration_issues:
        parts.append(f"interpenetration={len(interpenetration_issues)}")
    if topology_issues:
        parts.append(f"topology={len(topology_issues)}")
    if sightline_intrusions:
        parts.append(f"sightline={len(sightline_intrusions)}")
    if not audit_spatial:
        summary = "Geometry topology health: passed (no degenerate, non-manifold, or open-shell defects; spatial floating/collision checks deferred to composition)." if passed else f"Geometry topology health: issues detected ({', '.join(parts)})."
    else:
        summary = "Geometry health: passed (no floating, interpenetration, topology, or sightline defects)." if passed else f"Geometry health: issues detected ({', '.join(parts)})."

    return {
        "passed": passed,
        "floatingIssues": floating_issues[:8],
        "interpenetrationIssues": interpenetration_issues[:8],
        "topologyIssues": topology_issues[:8],
        "sightlineIntrusions": sightline_intrusions[:6],
        "summary": summary,
    }
