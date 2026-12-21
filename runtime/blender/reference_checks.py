import math
from array import array
from pathlib import Path
from tempfile import TemporaryDirectory

import bpy
from bpy_extras.object_utils import world_to_camera_view
from mathutils import Vector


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


def _belongs(obj, node_ids, graph):
    while obj is not None:
        node = obj.get("scene_node_id")
        if node in graph:
            while node is not None:
                if node in node_ids:
                    return True
                node = graph[node]
            return False
        obj = obj.parent
    return False


def _matches_object_filter(obj, target_name):
    if not target_name:
        return True
    cur = obj
    while cur is not None:
        if cur.name == target_name:
            return True
        cur = cur.parent
    return False


def _subtree_root_for_node(obj, node_ids, graph):
    top = obj
    cur = obj.parent
    while cur is not None and _belongs(cur, node_ids, graph):
        top = cur
        cur = cur.parent
    return top


def _world_mesh_bounds(root_obj, depsgraph):
    candidates = [root_obj] + list(root_obj.children_recursive)
    xs, ys, zs = [], [], []
    for item in candidates:
        if item.hide_render or item.type not in {"MESH", "CURVE", "SURFACE", "FONT", "META"}:
            continue
        ev = item.evaluated_get(depsgraph)
        mw = ev.matrix_world
        for corner in ev.bound_box:
            w = mw @ Vector(corner)
            xs.append(w.x)
            ys.append(w.y)
            zs.append(w.z)
    if not xs:
        return None
    return (min(xs), min(ys), min(zs)), (max(xs), max(ys), max(zs))


def _volume_only(obj):
    materials = [slot.material for slot in obj.material_slots]
    return materials and all(
        mat and mat.use_nodes and any(
            node.type == "OUTPUT_MATERIAL" and node.is_active_output
            and node.inputs["Volume"].is_linked and not node.inputs["Surface"].is_linked
            for node in mat.node_tree.nodes
        )
        for mat in materials
    )


def _prepare_mask(scene, node_ids, graph):
    palette = {}
    scene_obj_ptrs = {obj.as_pointer() for obj in scene.objects}
    for obj in scene.objects:
        if obj.type == "MESH" and _volume_only(obj):
            obj.hide_render = True
        is_renderable = obj.type in {"MESH", "CURVE", "SURFACE", "FONT", "META"}
        is_col_inst = obj.type == "EMPTY" and obj.instance_type == "COLLECTION" and obj.instance_collection is not None
        if not obj.hide_render and (is_renderable or is_col_inst) and _belongs(obj, node_ids, graph):
            index = len(palette) + 1
            if index >= 4095:
                raise ValueError("Too many mapped objects for the visibility mask.")
            palette[index] = obj
        else:
            index = 4095
        rgba = ((index >> 8) / 15, ((index >> 4) & 15) / 15, (index & 15) / 15, 1)
        obj.color = rgba
        if is_col_inst:
            for proto in obj.instance_collection.all_objects:
                if proto.as_pointer() not in scene_obj_ptrs:
                    proto.color = rgba

    scene.render.engine = "BLENDER_WORKBENCH"
    scene.render.use_compositing = False
    scene.render.use_sequencer = False
    scene.render.film_transparent = True
    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGBA"
    scene.render.image_settings.color_depth = "8"
    scene.view_settings.view_transform = "Raw"
    scene.view_settings.look = "None"
    scene.view_settings.exposure = 0
    scene.view_settings.gamma = 1
    scene.display.render_aa = "OFF"
    shading = scene.display.shading
    shading.light = "FLAT"
    shading.color_type = "OBJECT"
    shading.show_xray = False
    shading.show_shadows = False
    shading.show_cavity = False
    shading.show_object_outline = False
    return palette


def _mask_pixels(scene, path):
    scene.render.filepath = str(path)
    bpy.ops.render.render(write_still=True)
    image = bpy.data.images.load(str(path), check_existing=False)
    try:
        image.colorspace_settings.name = "Non-Color"
        width, height = image.size
        pixels = array("f", [0]) * (width * height * 4)
        image.pixels.foreach_get(pixels)
        return width, height, pixels
    finally:
        bpy.data.images.remove(image)


def _scan_code_grid(width, height, pixels):
    codes = array("H", [0]) * (width * height)
    boxes = {}
    counts = {}
    row_stride = width * 4
    for img_row in range(height):
        top_row = height - 1 - img_row
        base = img_row * row_stride
        top_base = top_row * width
        for col in range(width):
            idx = base + col * 4
            if pixels[idx + 3] < 0.5:
                continue
            r = round(pixels[idx] * 15)
            g = round(pixels[idx + 1] * 15)
            b = round(pixels[idx + 2] * 15)
            code = r * 256 + g * 16 + b
            if code >= 4095 or code <= 0:
                continue
            codes[top_base + col] = code
            counts[code] = counts.get(code, 0) + 1
            cur = boxes.get(code)
            if cur is None:
                boxes[code] = [col, top_row, col, top_row]
            else:
                if col < cur[0]:
                    cur[0] = col
                if top_row < cur[1]:
                    cur[1] = top_row
                if col > cur[2]:
                    cur[2] = col
                if top_row > cur[3]:
                    cur[3] = top_row
    return codes, boxes, counts


def _measure_silhouette_iou(width, height, codes, object_boxes, code_counts, allowed_codes, polygon, terrain_codes=()):
    pts = [(float(p[0]) * width, float(p[1]) * height) for p in polygon]
    n = len(pts)
    edges = []
    min_y = height
    max_y = 0.0
    for i in range(n):
        x0, y0 = pts[i]
        x1, y1 = pts[(i + 1) % n]
        if y0 == y1:
            continue
        if y0 < y1:
            edges.append((y0, y1, x0, (x1 - x0) / (y1 - y0)))
            if y0 < min_y:
                min_y = y0
            if y1 > max_y:
                max_y = y1
        else:
            edges.append((y1, y0, x1, (x0 - x1) / (y0 - y1)))
            if y1 < min_y:
                min_y = y1
            if y0 > max_y:
                max_y = y0

    row_start = max(0, int(math.floor(min_y)))
    row_end = min(height, int(math.ceil(max_y)) + 1)
    target_pixels = 0
    intersection = 0
    terrain_occluded = 0
    blocking_terrain = set(terrain_codes) - set(allowed_codes) if terrain_codes else set()
    for row in range(row_start, row_end):
        py = row + 0.5
        xs = [x0 + (py - y0) * inv_slope for (y0, y1, x0, inv_slope) in edges if y0 <= py < y1]
        if len(xs) < 2:
            continue
        xs.sort()
        row_base = row * width
        for k in range(0, len(xs) - 1, 2):
            c0 = max(0, min(width, int(math.ceil(xs[k] - 0.5))))
            c1 = max(c0, min(width, int(math.ceil(xs[k + 1] - 0.5))))
            if c1 <= c0:
                continue
            target_pixels += c1 - c0
            if allowed_codes or blocking_terrain:
                row_slice = codes[row_base + c0 : row_base + c1]
                for code in row_slice:
                    if code in allowed_codes:
                        intersection += 1
                    elif code in blocking_terrain:
                        terrain_occluded += 1

    actual_pixels = sum(code_counts.get(code, 0) for code in allowed_codes)
    min_c, min_r, max_c, max_r = width, height, -1, -1
    for code in allowed_codes:
        bbox = object_boxes.get(code)
        if bbox is None:
            continue
        if bbox[0] < min_c:
            min_c = bbox[0]
        if bbox[1] < min_r:
            min_r = bbox[1]
        if bbox[2] > max_c:
            max_c = bbox[2]
        if bbox[3] > max_r:
            max_r = bbox[3]
    actual_box = None if max_c < min_c or max_r < min_r else [
        min_c / width,
        min_r / height,
        (max_c + 1) / width,
        (max_r + 1) / height,
    ]
    union = actual_pixels + target_pixels - intersection
    iou = (intersection / union) if union > 0 else 0.0
    terrain_occ_ratio = (terrain_occluded / target_pixels) if target_pixels > 0 else 0.0
    return iou, actual_pixels, target_pixels, actual_box, terrain_occ_ratio


def _extract_actual_contour(width, height, codes, allowed_codes, object_boxes, max_points=64):
    """Trace the outer boundary of the largest connected visible silhouette for allowed_codes."""
    if not allowed_codes or codes is None:
        return None
    min_c, min_r, max_c, max_r = width, height, -1, -1
    for code in allowed_codes:
        bbox = object_boxes.get(code)
        if bbox is None:
            continue
        if bbox[0] < min_c:
            min_c = bbox[0]
        if bbox[1] < min_r:
            min_r = bbox[1]
        if bbox[2] > max_c:
            max_c = bbox[2]
        if bbox[3] > max_r:
            max_r = bbox[3]
    if max_c < min_c or max_r < min_r:
        return None

    bw = max_c - min_c + 1
    bh = max_r - min_r + 1
    # Downsample very large masks onto a compact <=160px grid so Moore-neighbor tracing stays <2ms.
    step = max(1, math.ceil(max(bw, bh) / 160))
    gw = max(1, math.ceil(bw / step))
    gh = max(1, math.ceil(bh / step))
    grid = bytearray(gw * gh)
    for gy in range(gh):
        r0 = min_r + gy * step
        r1 = min(max_r + 1, r0 + step)
        for gx in range(gw):
            c0 = min_c + gx * step
            c1 = min(max_c + 1, c0 + step)
            hit = False
            for r in range(r0, r1):
                row_slice = codes[r * width + c0 : r * width + c1]
                for code in row_slice:
                    if code in allowed_codes:
                        hit = True
                        break
                if hit:
                    break
            if hit:
                grid[gy * gw + gx] = 1

    # Find the starting pixel of the largest connected component (or first foreground pixel for tiny masks).
    visited = bytearray(gw * gh)
    best_start = None
    best_size = 0
    for gy in range(gh):
        row_off = gy * gw
        for gx in range(gw):
            idx = row_off + gx
            if not grid[idx] or visited[idx]:
                continue
            stack = [(gx, gy)]
            visited[idx] = 1
            comp_size = 0
            top_left = (gx, gy)
            while stack:
                cx, cy = stack.pop()
                comp_size += 1
                if cy < top_left[1] or (cy == top_left[1] and cx < top_left[0]):
                    top_left = (cx, cy)
                for nx, ny in ((cx - 1, cy), (cx + 1, cy), (cx, cy - 1), (cx, cy + 1)):
                    if 0 <= nx < gw and 0 <= ny < gh:
                        nidx = ny * gw + nx
                        if grid[nidx] and not visited[nidx]:
                            visited[nidx] = 1
                            stack.append((nx, ny))
            if comp_size > best_size:
                best_size = comp_size
                best_start = top_left

    if best_start is None or best_size < 4:
        return None

    # Moore-neighbor boundary tracing (clockwise 8-neighborhood).
    dirs = [(-1, 0), (-1, -1), (0, -1), (1, -1), (1, 0), (1, 1), (0, 1), (-1, 1)]
    sx, sy = best_start
    contour = [(sx, sy)]
    cx, cy = sx, sy
    back_dir = 0  # came from left (-1, 0) since best_start is topmost-leftmost
    limit = min(4096, gw * gh * 4)
    for _ in range(limit):
        found = False
        for k in range(8):
            d = (back_dir + k) % 8
            nx = cx + dirs[d][0]
            ny = cy + dirs[d][1]
            if 0 <= nx < gw and 0 <= ny < gh and grid[ny * gw + nx]:
                cx, cy = nx, ny
                # Next search starts from the neighbor just before the previous cell.
                back_dir = (d + 5) % 8
                found = True
                break
        if not found:
            break
        if (cx, cy) == (sx, sy):
            break
        contour.append((cx, cy))

    if len(contour) < 4:
        return None

    # Uniformly subsample to <= max_points while preserving corner extrema.
    if len(contour) > max_points:
        stride = len(contour) / max_points
        contour = [contour[int(i * stride)] for i in range(max_points)]

    return [
        [
            round(min(1.0, max(0.0, (min_c + (gx + 0.5) * step) / width)), 4),
            round(min(1.0, max(0.0, (min_r + (gy + 0.5) * step) / height)), 4),
        ]
        for gx, gy in contour
    ]


def _compute_3d_pca_ratios(allowed_codes, palette, depsgraph, max_pts=512):
    """Compute normalized 3D vertex PCA eigenvalue ratios (1.0, l2/l1, l3/l1) via Jacobi."""
    pts = []
    for code in allowed_codes:
        obj = palette.get(code)
        if obj is None:
            continue
        candidates = [obj] + list(obj.children_recursive)
        for item in candidates:
            if item.hide_render or item.type != "MESH":
                continue
            ev = item.evaluated_get(depsgraph)
            mesh = ev.to_mesh()
            try:
                nv = len(mesh.vertices)
                if nv == 0:
                    continue
                mw = ev.matrix_world
                step = max(1, nv // max(16, max_pts // max(1, len(allowed_codes))))
                for idx in range(0, nv, step):
                    w = mw @ mesh.vertices[idx].co
                    pts.append((float(w.x), float(w.y), float(w.z)))
                    if len(pts) >= max_pts:
                        break
            finally:
                ev.to_mesh_clear()
            if len(pts) >= max_pts:
                break
        if len(pts) >= max_pts:
            break
    n = len(pts)
    if n < 4:
        return None
    mx = sum(p[0] for p in pts) / n
    my = sum(p[1] for p in pts) / n
    mz = sum(p[2] for p in pts) / n
    a = [[0.0, 0.0, 0.0], [0.0, 0.0, 0.0], [0.0, 0.0, 0.0]]
    for x, y, z in pts:
        dx, dy, dz = x - mx, y - my, z - mz
        a[0][0] += dx * dx
        a[0][1] += dx * dy
        a[0][2] += dx * dz
        a[1][1] += dy * dy
        a[1][2] += dy * dz
        a[2][2] += dz * dz
    a[1][0] = a[0][1]
    a[2][0] = a[0][2]
    a[2][1] = a[1][2]
    for i in range(3):
        for j in range(3):
            a[i][j] /= n
    # Cyclic Jacobi eigensolver for 3x3 symmetric matrix
    for _ in range(12):
        for p, q in ((0, 1), (0, 2), (1, 2)):
            apq = a[p][q]
            if abs(apq) < 1e-12:
                continue
            tau = (a[q][q] - a[p][p]) / (2.0 * apq)
            t = (1.0 / (abs(tau) + math.sqrt(1.0 + tau * tau))) * (1.0 if tau >= 0.0 else -1.0)
            c = 1.0 / math.sqrt(1.0 + t * t)
            s = t * c
            app = a[p][p] - t * apq
            aqq = a[q][q] + t * apq
            a[p][p] = app
            a[q][q] = aqq
            a[p][q] = a[q][p] = 0.0
            for r in range(3):
                if r != p and r != q:
                    arp = a[r][p]
                    arq = a[r][q]
                    a[r][p] = a[p][r] = c * arp - s * arq
                    a[r][q] = a[q][r] = s * arp + c * arq
    eigs = sorted([max(0.0, a[0][0]), max(0.0, a[1][1]), max(0.0, a[2][2])], reverse=True)
    if eigs[0] <= 1e-9:
        return None
    return [1.0, round(math.sqrt(eigs[1] / eigs[0]), 3), round(math.sqrt(eigs[2] / eigs[0]), 3)]


def _camera_projection_meta(scene, evaluated_camera, allowed_codes, palette, depsgraph):
    """Capture compact camera FOV and subject distance along camera forward for 2D->3D hints."""
    cam_data = evaluated_camera.data
    mw = evaluated_camera.matrix_world
    cam_origin = mw.translation
    cam_forward = (mw.to_3x3() @ Vector((0.0, 0.0, -1.0))).normalized()
    frame = list(cam_data.view_frame(scene=scene))
    top = sorted(frame, key=lambda v: v.y, reverse=True)[:2]
    bottom = sorted(frame, key=lambda v: v.y)[:2]
    tl, tr = sorted(top, key=lambda v: v.x)
    bl, _br = sorted(bottom, key=lambda v: v.x)
    is_ortho = cam_data.type == "ORTHO"
    meta = {"isOrtho": is_ortho}
    if is_ortho:
        meta["orthoWidth"] = round(float(abs(tr.x - tl.x)), 4)
        meta["orthoHeight"] = round(float(abs(tl.y - bl.y)), 4)
    else:
        z_plane = max(1e-4, abs(float(tl.z)))
        half_w = max(1e-4, 0.5 * abs(float(tr.x - tl.x)))
        half_h = max(1e-4, 0.5 * abs(float(tl.y - bl.y)))
        meta["fovXRad"] = round(float(2.0 * math.atan(half_w / z_plane)), 5)
        meta["fovYRad"] = round(float(2.0 * math.atan(half_h / z_plane)), 5)
        meta["focalMm"] = round(float(cam_data.lens), 2)

    xs, ys, zs = [], [], []
    for code in allowed_codes:
        obj = palette.get(code)
        if obj is None:
            continue
        bounds = _world_mesh_bounds(obj, depsgraph)
        if bounds is None:
            continue
        bmin, bmax = bounds
        xs.extend((bmin[0], bmax[0]))
        ys.extend((bmin[1], bmax[1]))
        zs.extend((bmin[2], bmax[2]))
    if xs:
        center = Vector((0.5 * (min(xs) + max(xs)), 0.5 * (min(ys) + max(ys)), 0.5 * (min(zs) + max(zs))))
        depth = float((center - cam_origin).dot(cam_forward))
        if depth > 0.05:
            meta["subjectDepth"] = round(depth, 3)
    return meta


def _box_terrain_ratio(width, height, codes, norm_box, blocking_terrain):
    if not blocking_terrain or codes is None:
        return 0.0
    c0 = max(0, min(width, int(math.floor(float(norm_box[0]) * width))))
    r0 = max(0, min(height, int(math.floor(float(norm_box[1]) * height))))
    c1 = max(c0, min(width, int(math.ceil(float(norm_box[2]) * width))))
    r1 = max(r0, min(height, int(math.ceil(float(norm_box[3]) * height))))
    total = (c1 - c0) * (r1 - r0)
    if total <= 0:
        return 0.0
    hit = 0
    for row in range(r0, r1):
        row_slice = codes[row * width + c0 : row * width + c1]
        for code in row_slice:
            if code in blocking_terrain:
                hit += 1
    return hit / total


def _measure_view(scene, camera, checks, palette, graph, roles, path):
    width, height, pixels = _mask_pixels(scene, path)
    depsgraph = bpy.context.evaluated_depsgraph_get()
    evaluated_camera = camera.evaluated_get(depsgraph)
    cam_forward = (evaluated_camera.matrix_world.to_quaternion() @ Vector((0.0, 0.0, -1.0))).normalized()
    overhead_view = float(cam_forward.z) < -0.42
    needs_grid = any(check["kind"] in {"box", "silhouette"} for check in checks)
    codes, object_boxes, code_counts = _scan_code_grid(width, height, pixels) if needs_grid else (None, {}, {})
    terrain_node_ids = {nid for nid, role in roles.items() if role == "terrain"}
    scatter_node_ids = {nid for nid, role in roles.items() if role == "scatter_layer"}
    terrain_codes = {
        code for code, obj in palette.items()
        if code in code_counts and _belongs(obj, terrain_node_ids, graph)
    } if terrain_node_ids and needs_grid else set()
    # Render a scatter-free mask for terrain silhouette/box checks so dense foreground grass or
    # wildflower scatter cannot occlude terrain pixels and trigger false terrain-silhouette regressions.
    terrain_clean_grid = None
    if needs_grid and scatter_node_ids and any(
        roles.get(check["nodeId"]) == "terrain" and check["kind"] in {"silhouette", "box"}
        for check in checks
    ):
        hidden_scatter = [
            obj for obj in scene.objects
            if not obj.hide_render and _belongs(obj, scatter_node_ids, graph)
        ]
        if hidden_scatter:
            try:
                for obj in hidden_scatter:
                    obj.hide_render = True
                tw, th, t_pixels = _mask_pixels(scene, path.with_name("visibility_terrain.png"))
                if tw == width and th == height:
                    terrain_clean_grid = _scan_code_grid(tw, th, t_pixels)
            finally:
                for obj in hidden_scatter:
                    obj.hide_render = False

    def owner(column, row):
        offset = ((height - 1 - row) * width + column) * 4
        if pixels[offset + 3] < 0.5:
            return None
        red, green, blue = (round(pixels[offset + channel] * 15) for channel in range(3))
        return palette.get(red * 256 + green * 16 + blue)

    for check in checks:
        node_ids = {check["nodeId"]}
        node_role = roles.get(check["nodeId"])
        check_terrain_occ = node_role not in {"terrain", "scatter_layer", "background_envelope", "volume_effect"}
        allowed = {obj.name for obj in palette.values() if _belongs(obj, node_ids, graph)}
        # Explicit object ownership can narrow a broad graph group without
        # changing the frozen reference target or tolerance.
        bound = {obj.name for obj in palette.values()
                 if check["id"] in obj.get("scene_reference_check_ids", [])}
        if bound:
            allowed &= bound
        entry = {"id": check["id"], "camera": camera.name, "samples": []}
        if check["kind"] == "silhouette":
            target_obj_name = check.get("objectName")
            active_codes, active_boxes, active_counts = (
                terrain_clean_grid if (node_role == "terrain" and terrain_clean_grid is not None)
                else (codes, object_boxes, code_counts)
            )
            allowed_codes = {
                code for code, obj in palette.items()
                if code in active_counts and obj.name in allowed and _matches_object_filter(obj, target_obj_name)
            }
            iou, actual_px, target_px, actual_box, terrain_occ = _measure_silhouette_iou(
                width,
                height,
                active_codes,
                active_boxes,
                active_counts,
                allowed_codes,
                check["targetPolygon"],
                terrain_codes if check_terrain_occ else (),
            )
            if target_px <= 0:
                entry["reason"] = "Target silhouette polygon covers zero pixels."
            elif actual_px <= 0 or actual_box is None:
                if check_terrain_occ and terrain_occ > 0.35:
                    entry["reason"] = f"Terrain occlusion violation: {terrain_occ * 100:.1f}% of target silhouette is buried behind terrain with zero visible subject pixels."
                else:
                    entry["reason"] = "No visible pixels for the mapped node/object in this camera view."
            else:
                entry["iou"] = round(float(iou), 6)
                entry["actualPixels"] = int(actual_px)
                entry["targetPixels"] = int(target_px)
                entry["actualBox"] = actual_box
                contour = _extract_actual_contour(width, height, active_codes, allowed_codes, active_boxes)
                if contour:
                    entry["actualContour"] = contour
                entry["cameraProjection"] = _camera_projection_meta(
                    scene, evaluated_camera, allowed_codes, palette, depsgraph
                )
                pca_ratios = _compute_3d_pca_ratios(allowed_codes, palette, depsgraph)
                if pca_ratios is not None:
                    entry["pcaEigenRatios"] = pca_ratios
                if overhead_view:
                    entry["overheadView"] = True
                elif check_terrain_occ and terrain_occ > 0.0:
                    entry["terrainOcclusion"] = round(float(terrain_occ), 6)
                entry["objectNames"] = sorted({palette[c].name for c in allowed_codes})
            yield entry
            continue

        if check["kind"] == "box":
            target_obj_name = check.get("objectName")
            active_codes, active_boxes, _active_counts = (
                terrain_clean_grid if (node_role == "terrain" and terrain_clean_grid is not None)
                else (codes, object_boxes, code_counts)
            )
            min_c, min_r, max_c, max_r = width, height, -1, -1
            contributing = []
            allowed_codes = set()
            for code, bbox in active_boxes.items():
                obj = palette.get(code)
                if obj is None or obj.name not in allowed or not _matches_object_filter(obj, target_obj_name):
                    continue
                allowed_codes.add(code)
                contributing.append(obj.name)
                if bbox[0] < min_c:
                    min_c = bbox[0]
                if bbox[1] < min_r:
                    min_r = bbox[1]
                if bbox[2] > max_c:
                    max_c = bbox[2]
                if bbox[3] > max_r:
                    max_r = bbox[3]
            blocking_terrain = terrain_codes - allowed_codes if check_terrain_occ else set()
            if max_c < min_c or max_r < min_r:
                full_occ = _box_terrain_ratio(width, height, active_codes, check["targetBox"], blocking_terrain)
                if check_terrain_occ and full_occ > 0.35:
                    entry["reason"] = f"Terrain occlusion violation: {full_occ * 100:.1f}% of target box is occluded by terrain with zero visible subject pixels."
                else:
                    entry["reason"] = "No visible pixels for the mapped node/object in this camera view."
            else:
                actual_box = [
                    min_c / width,
                    min_r / height,
                    (max_c + 1) / width,
                    (max_r + 1) / height,
                ]
                entry["actualBox"] = actual_box
                contour = _extract_actual_contour(width, height, active_codes, allowed_codes, active_boxes)
                if contour:
                    entry["actualContour"] = contour
                entry["cameraProjection"] = _camera_projection_meta(
                    scene, evaluated_camera, allowed_codes, palette, depsgraph
                )
                pca_ratios = _compute_3d_pca_ratios(allowed_codes, palette, depsgraph)
                if pca_ratios is not None:
                    entry["pcaEigenRatios"] = pca_ratios
                if overhead_view:
                    entry["overheadView"] = True
                elif blocking_terrain:
                    tbox = check["targetBox"]
                    full_occ = _box_terrain_ratio(width, height, codes, tbox, blocking_terrain)
                    if full_occ > 0.0:
                        entry["terrainOcclusion"] = round(float(full_occ), 6)
                    if float(tbox[3]) - actual_box[3] > 0.04:
                        clipped_zone = [tbox[0], max(float(tbox[1]), actual_box[3]), tbox[2], tbox[3]]
                        lower_occ = _box_terrain_ratio(width, height, codes, clipped_zone, blocking_terrain)
                        if lower_occ > 0.0:
                            entry["lowerTerrainOcclusion"] = round(float(lower_occ), 6)
                entry["objectNames"] = sorted(set(contributing))
            yield entry
            continue

        if check["kind"] == "point":
            markers = [obj for obj in bpy.context.view_layer.objects if obj.type == "EMPTY"
                       and obj.get("scene_landmark_id") == check["landmarkId"] and _belongs(obj, node_ids, graph)]
            if len(markers) != 1:
                yield {**entry, "reason": "Expected one mapped Blender Empty with the frozen scene_landmark_id."}
                continue
            marker = markers[0]
            if marker.parent is None or not _belongs(marker.parent, node_ids, graph):
                yield {**entry, "samples": [None], "reason": "Landmark Empty must be parented to a mapped object in the target node."}
                continue
            instance_root = _subtree_root_for_node(marker.parent, node_ids, graph)
            parent_bounds = _world_mesh_bounds(marker.parent, depsgraph) or _world_mesh_bounds(instance_root, depsgraph)
            if parent_bounds is None:
                yield {**entry, "samples": [None], "reason": "Landmark Empty parent hierarchy has no visible renderable mesh."}
                continue
            location = marker.evaluated_get(depsgraph).matrix_world.translation
            bmin, bmax = parent_bounds
            diag = math.sqrt((bmax[0] - bmin[0]) ** 2 + (bmax[1] - bmin[1]) ** 2 + (bmax[2] - bmin[2]) ** 2)
            margin = min(1.0, max(0.25, 0.08 * diag))
            if (
                location.x < bmin[0] - margin or location.x > bmax[0] + margin or
                location.y < bmin[1] - margin or location.y > bmax[1] + margin or
                location.z < bmin[2] - margin or location.z > bmax[2] + margin
            ):
                yield {**entry, "samples": [None], "reason": "Landmark Empty lies outside its parent mesh bounds."}
                continue
            x, bottom_y, depth = world_to_camera_view(scene, evaluated_camera, location)
            y = 1 - bottom_y
            if 0 <= x < 1 and 0 <= y < 1 and camera.data.clip_start <= depth <= camera.data.clip_end:
                px, py = int(x * width), int(y * height)
                hit_obj = None
                for dx, dy in ((0, 0), (-1, 0), (1, 0), (0, -1), (0, 1), (-1, -1), (1, -1), (-1, 1), (1, 1)):
                    nx, ny = px + dx, py + dy
                    if 0 <= nx < width and 0 <= ny < height:
                        cand = owner(nx, ny)
                        if cand and cand.name in allowed and _subtree_root_for_node(cand, node_ids, graph) == instance_root:
                            hit_obj = cand
                            break
                if hit_obj is not None:
                    entry["samples"] = [{"point": [x, y], "objectName": hit_obj.name}]
            if not entry["samples"]:
                entry.update(samples=[None], reason="Landmark is outside the frame or its mapped surface is not visible at the projected point.")
        else:
            right = check["side"] == "right"
            columns = range(width - 1, -1, -1) if right else range(width)
            for _, y in check["target"]:
                row = int(y * height)
                sample = None
                for column in columns:
                    obj = owner(column, row)
                    if obj and obj.name in allowed:
                        if column != (width - 1 if right else 0):
                            sample = {"point": [(column + int(right)) / width, y], "objectName": obj.name}
                        break
                entry["samples"].append(sample)
            if any(sample is None for sample in entry["samples"]):
                entry["reason"] = "The mapped edge is absent or clipped at one or more reference scanlines."
        yield entry


def capture(request):
    scene = bpy.context.scene
    primary_camera = scene.camera
    graph = {node["id"]: node["parentId"] for node in request["graph"]}
    roles = {node["id"]: node.get("sceneRole") for node in request["graph"]}
    terrain_ids = {nid for nid, role in roles.items() if role == "terrain"}
    results = []
    try:
        palette = _prepare_mask(scene, {check["nodeId"] for check in request["checks"]} | terrain_ids, graph)
        with TemporaryDirectory(dir=Path(request["checkpoint"]).parent) as directory:
            path = Path(directory) / "visibility.png"
            for view in request["views"]:
                checks = [check for check in request["checks"] if check["reference"] == view["reference"]]
                camera = scene.objects.get(view["camera"]) if view.get("camera") else primary_camera
                try:
                    if not camera or camera.type != "CAMERA" or camera.data.type not in {"PERSP", "ORTHO"}:
                        raise ValueError("The paired perspective or orthographic camera is unavailable.")
                    if abs(float(getattr(camera.data, "shift_x", 0.0))) > 0.08 or abs(float(getattr(camera.data, "shift_y", 0.0))) > 0.08:
                        raise ValueError(f"Camera intrinsics violation on {camera.name}: abs(shift_x) and abs(shift_y) must be <= 0.08.")
                    if scene.render.use_border:
                        raise ValueError("Reference checks need full-frame renders with render borders disabled.")
                    if view["reference"] == "reference" and scene.render.pixel_aspect_x != scene.render.pixel_aspect_y:
                        raise ValueError("Reference checks need square pixels.")
                    reference_width, reference_height = _image_size(view["image"])
                    width, height = _image_size(view["render"])
                    if abs(width * reference_height - height * reference_width) > max(reference_width, reference_height):
                        raise ValueError("The paired render and reference have different aspect ratios.")
                    if view.get("alignedReferencePng") and not Path(view["alignedReferencePng"]).exists():
                        _save_aligned_reference_png(view["image"], view["alignedReferencePng"], width, height)
                    scene.camera = camera
                    scene.render.pixel_aspect_x = scene.render.pixel_aspect_y = 1
                    scene.render.resolution_percentage = 100
                    scale = min(1, 1024 / max(width, height))
                    scene.render.resolution_x = max(4, round(width * scale))
                    scene.render.resolution_y = max(4, round(height * scale))
                    results.extend(_measure_view(scene, camera, checks, palette, graph, roles, path))
                except (RuntimeError, ValueError) as error:
                    results.extend({"id": check["id"], "camera": camera.name if camera else None,
                                    "samples": [], "reason": str(error)} for check in checks)
    except (RuntimeError, ValueError) as error:
        return [{"id": check["id"], "samples": [], "reason": str(error)} for check in request["checks"]]
    finally:
        bpy.ops.wm.open_mainfile(filepath=request["checkpoint"])
    return results
