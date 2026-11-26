"""Extract a read-only local terrain/road substrate patch and optional reference crops from a parent scene."""
import json
import math
from array import array

import bmesh
import bpy
from mathutils import Matrix, Vector

parent_blend = __PARENT_BLEND__
child_blend = __CHILD_BLEND__
request = json.loads(__SUBSTRATE_REQUEST__)

bpy.ops.wm.open_mainfile(filepath=parent_blend)
parent_scene = bpy.context.scene
depsgraph = bpy.context.evaluated_depsgraph_get()


def volume_only(obj):
    materials = [slot.material for slot in obj.material_slots] if obj.type == "MESH" else []
    return bool(materials) and all(material and material.use_nodes and any(
        node.type == "OUTPUT_MATERIAL" and node.is_active_output and
        node.inputs["Volume"].is_linked and not node.inputs["Surface"].is_linked
        for node in material.node_tree.nodes) for material in materials)


crop_reports = []
for crop in request.get("crops", []):
    src_img = bpy.data.images.load(crop["sourcePath"], check_existing=False)
    try:
        width, height = int(src_img.size[0]), int(src_img.size[1])
        left, top, right, bottom = [float(v) for v in crop["cropBox"]]
        x0 = max(0, min(width - 1, int(math.floor(left * width))))
        x1 = max(x0 + 1, min(width, int(math.ceil(right * width))))
        y_top = max(0, min(height - 1, int(math.floor(top * height))))
        y_bot = max(y_top + 1, min(height, int(math.ceil(bottom * height))))
        cw, ch = x1 - x0, y_bot - y_top
        by0, by1 = height - y_bot, height - y_top
        src_pixels = array("f", [0.0]) * (width * height * 4)
        src_img.pixels.foreach_get(src_pixels)
        dst_pixels = array("f")
        row_stride = width * 4
        for row in range(by0, by1):
            start = row * row_stride + x0 * 4
            dst_pixels.extend(src_pixels[start:start + cw * 4])
        dst_img = bpy.data.images.new("__HolonCrop", width=cw, height=ch, alpha=True)
        try:
            dst_img.colorspace_settings.name = "sRGB"
            dst_img.pixels.foreach_set(dst_pixels)
            dst_img.filepath_raw = crop["destPath"]
            dst_img.file_format = "PNG"
            dst_img.save()
        finally:
            bpy.data.images.remove(dst_img)
        crop_reports.append({
            "assetName": crop["assetName"],
            "width": cw,
            "height": ch,
            "shortSide": min(cw, ch),
            "sourceSize": [width, height],
            "pixelBox": [x0, y_top, x1, y_bot],
        })
    finally:
        bpy.data.images.remove(src_img)

sun_info = None
for obj in parent_scene.objects:
    if obj.type == "LIGHT" and getattr(obj.data, "type", None) == "SUN" and not obj.hide_render:
        sun_info = {
            "rotation": list(obj.matrix_world.to_euler("XYZ")),
            "energy": float(obj.data.energy),
            "color": list(obj.data.color),
            "angle": float(getattr(obj.data, "angle", 0.00918)),
        }
        break

paired_cam_spec = request.get("pairedCamera")
paired_cam_info = None
if paired_cam_spec:
    src_cam = parent_scene.camera if paired_cam_spec == "__ACTIVE_CAMERA__" else parent_scene.objects.get(paired_cam_spec)
    if src_cam is None or src_cam.type != "CAMERA":
        raise RuntimeError(f"Parent scene is missing paired camera {paired_cam_spec}. Create it in the parent substrate first.")
    ev_cam = src_cam.evaluated_get(depsgraph)
    cd = ev_cam.data
    paired_res_x, paired_res_y = int(parent_scene.render.resolution_x), int(parent_scene.render.resolution_y)
    paired_img_path = request.get("pairedReferenceImagePath")
    if paired_img_path:
        p_img = bpy.data.images.load(paired_img_path, check_existing=False)
        try:
            iw, ih = int(p_img.size[0]), int(p_img.size[1])
            if iw > 0 and ih > 0:
                scale = min(1.0, 1024.0 / max(iw, ih))
                paired_res_x = max(4, round(iw * scale))
                paired_res_y = max(4, round(ih * scale))
        finally:
            bpy.data.images.remove(p_img)
    paired_cam_info = {
        "worldLocation": list(ev_cam.matrix_world.to_translation()),
        "worldRotation": list(ev_cam.matrix_world.to_euler("XYZ")),
        "type": cd.type,
        "lens": float(cd.lens),
        "orthoScale": float(cd.ortho_scale),
        "sensorWidth": float(cd.sensor_width),
        "sensorHeight": float(cd.sensor_height),
        "sensorFit": cd.sensor_fit,
        "shiftX": float(cd.shift_x),
        "shiftY": float(cd.shift_y),
        "clipStart": float(cd.clip_start),
        "clipEnd": float(cd.clip_end),
        "resolution": [paired_res_x, paired_res_y],
    }

excluded_node_ids = set(request.get("holonNodeIds", []))
bounds_min = [float(v) for v in request["worldBounds"]["min"]]
bounds_max = [float(v) for v in request["worldBounds"]["max"]]
local_origin = Vector([float(v) for v in request["localOrigin"]])
margin = float(request.get("groundMargin", 4.0))
clip_min_x = bounds_min[0] - margin
clip_max_x = bounds_max[0] + margin
clip_min_y = bounds_min[1] - margin
clip_max_y = bounds_max[1] + margin

bm = bmesh.new()
for obj in parent_scene.objects:
    if obj.hide_render or obj.type not in {"MESH", "CURVE", "SURFACE"}:
        continue
    if obj.get("scene_role") == "background_envelope" or volume_only(obj):
        continue
    if any(col.name.startswith("Holon_") for col in obj.users_collection):
        continue
    tag = obj.get("scene_node_id")
    if isinstance(tag, str) and (tag in excluded_node_ids or "::" in tag):
        continue
    eval_obj = obj.evaluated_get(depsgraph)
    temp_mesh = eval_obj.to_mesh()
    try:
        if temp_mesh is None or len(temp_mesh.vertices) == 0:
            continue
        start_idx = len(bm.verts)
        bm.from_mesh(temp_mesh)
        bm.verts.ensure_lookup_table()
        world_mat = obj.matrix_world
        for idx in range(start_idx, len(bm.verts)):
            bm.verts[idx].co = world_mat @ bm.verts[idx].co
    finally:
        eval_obj.to_mesh_clear()

for plane_co, plane_no in (
    ((clip_min_x, 0.0, 0.0), (-1.0, 0.0, 0.0)),
    ((clip_max_x, 0.0, 0.0), (1.0, 0.0, 0.0)),
    ((0.0, clip_min_y, 0.0), (0.0, -1.0, 0.0)),
    ((0.0, clip_max_y, 0.0), (0.0, 1.0, 0.0)),
):
    geom = list(bm.verts) + list(bm.edges) + list(bm.faces)
    if geom:
        bmesh.ops.bisect_plane(bm, geom=geom, plane_co=plane_co, plane_no=plane_no, clear_outer=True)

if len(bm.faces) > 0:
    loose_edges = [e for e in bm.edges if not e.link_faces]
    if loose_edges:
        bmesh.ops.delete(bm, geom=loose_edges, context="EDGES")
    loose_verts = [v for v in bm.verts if not v.link_faces]
    if loose_verts:
        bmesh.ops.delete(bm, geom=loose_verts, context="VERTS")

if len(bm.verts) == 0:
    bm.free()
    raise RuntimeError("Parent substrate has no geometry overlapping holon horizontal worldBounds.")

for vert in bm.verts:
    vert.co -= local_origin

bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
scene.render.engine = "CYCLES"
scene.cycles.samples = 32
res_x, res_y = paired_cam_info["resolution"] if paired_cam_info else request.get("resolution", [512, 512])
scene.render.resolution_x = int(res_x)
scene.render.resolution_y = int(res_y)
scene.render.resolution_percentage = 100
scene.render.pixel_aspect_x = 1.0
scene.render.pixel_aspect_y = 1.0
scene.render.use_border = False

patch_mesh = bpy.data.meshes.new("Substrate_Reference_Patch")
bm.to_mesh(patch_mesh)
bm.free()
patch_mesh.update()

patch_mat = bpy.data.materials.new("Substrate_Patch_Material")
patch_mat.use_nodes = True
bsdf = patch_mat.node_tree.nodes.get("Principled BSDF")
if bsdf is not None:
    bsdf.inputs["Base Color"].default_value = (0.42, 0.40, 0.37, 1.0)
    bsdf.inputs["Roughness"].default_value = 0.9
patch_mesh.materials.append(patch_mat)

patch_obj = bpy.data.objects.new("Substrate_Reference_Patch", patch_mesh)
scene.collection.objects.link(patch_obj)
patch_obj["scene_substrate_patch"] = True
patch_obj["scene_role"] = "terrain"
patch_obj.lock_location = (True, True, True)
patch_obj.lock_rotation = (True, True, True)
patch_obj.lock_scale = (True, True, True)

local_min = Vector(bounds_min) - local_origin
local_max = Vector(bounds_max) - local_origin
center = (local_min + local_max) * 0.5
span_xy = max(local_max.x - local_min.x, local_max.y - local_min.y, 1.0)
span_z = max(local_max.z - local_min.z, 1.0)
cam_data = bpy.data.cameras.new("Holon_Main_Camera")
cam_obj = bpy.data.objects.new("Holon_Main_Camera", cam_data)
cam_obj.rotation_mode = "XYZ"
scene.collection.objects.link(cam_obj)
if paired_cam_info is not None:
    cam_data.type = paired_cam_info["type"]
    cam_data.lens = paired_cam_info["lens"]
    cam_data.ortho_scale = paired_cam_info["orthoScale"]
    cam_data.sensor_width = paired_cam_info["sensorWidth"]
    cam_data.sensor_height = paired_cam_info["sensorHeight"]
    cam_data.sensor_fit = paired_cam_info["sensorFit"]
    cam_data.shift_x = paired_cam_info["shiftX"]
    cam_data.shift_y = paired_cam_info["shiftY"]
    cam_data.clip_start = paired_cam_info["clipStart"]
    cam_data.clip_end = paired_cam_info["clipEnd"]
    cam_obj.location = Vector(paired_cam_info["worldLocation"]) - local_origin
    cam_obj.rotation_euler = paired_cam_info["worldRotation"]
    cam_obj["scene_locked_paired_camera"] = True
    cam_obj.lock_location = (True, True, True)
    cam_obj.lock_rotation = (True, True, True)
    cam_obj.lock_scale = (True, True, True)
else:
    cam_data.lens = 35.0
    cam_data.sensor_width = 36.0
    half_fov = math.atan(0.5 * cam_data.sensor_width / cam_data.lens)
    # Frame the assigned holon bounds to occupy ~72% (60%-85%) of the viewport width.
    distance = max(2.0, (span_xy * 0.5 / 0.72) / math.tan(half_fov) + max(span_xy, span_z) * 0.35)
    cam_data.clip_start = 0.05
    cam_data.clip_end = max(1000.0, distance * 12.0)
    view_dir = Vector((0.65, -0.85, 0.55)).normalized()
    cam_obj.location = center + view_dir * distance
    cam_obj.rotation_euler = (center - cam_obj.location).to_track_quat("-Z", "Y").to_euler()
scene.camera = cam_obj

sun_data = bpy.data.lights.new("Holon_Sun_Reference", "SUN")
sun_data.energy = sun_info["energy"] if sun_info else 3.0
sun_data.color = sun_info["color"] if sun_info else (1.0, 0.98, 0.94)
sun_data.angle = sun_info["angle"] if sun_info else 0.00918
sun_obj = bpy.data.objects.new("Holon_Sun_Reference", sun_data)
scene.collection.objects.link(sun_obj)
sun_obj.rotation_euler = sun_info["rotation"] if sun_info else (0.65, 0.15, 0.55)

world = bpy.data.worlds.new("Holon_World")
world.use_nodes = True
bg = world.node_tree.nodes.get("Background")
if bg is not None:
    bg.inputs["Color"].default_value = (0.35, 0.42, 0.52, 1.0)
    bg.inputs["Strength"].default_value = 0.5
scene.world = world

bpy.ops.wm.save_as_mainfile(filepath=__CHILD_BLEND__)
__SCENE_SUMMARY_SOURCE__
result["cropReports"] = crop_reports
