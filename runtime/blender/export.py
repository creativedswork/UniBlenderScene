"""Export a copy of the reviewed scene; preserve the source .blend."""
import json
import math
import os
import base64
import tempfile
from array import array

import bpy
from mathutils import Matrix, Vector

source = __SOURCE_BLEND__
directory = __OUTPUT_DIRECTORY__
structural_preview = __STRUCTURAL_PREVIEW__
fast_appearance_preview = __FAST_APPEARANCE_PREVIEW__
reference_camera_names = __REFERENCE_CAMERA_NAMES__
prepared = __PREPARED_BLEND__
bake_metadata = json.loads(__BAKE_METADATA_JSON__)
preview_appearance = __PREVIEW_APPEARANCE__
bpy.ops.wm.open_mainfile(filepath=prepared or source)
scene = bpy.context.scene


def volume_only(obj):
    materials = [slot.material for slot in obj.material_slots] if obj.type == "MESH" else []
    return bool(materials) and all(material and material.use_nodes and any(
        node.type == "OUTPUT_MATERIAL" and node.is_active_output and
        node.inputs["Volume"].is_linked and not node.inputs["Surface"].is_linked
        for node in material.node_tree.nodes) for material in materials)


__VFX_EXPORT_SOURCE__


def upstream(socket, kind, seen=None):
    seen = set() if seen is None else seen
    if socket is None:
        return None
    for link in socket.links:
        node = link.from_node
        if node in seen:
            continue
        seen.add(node)
        if node.type == kind:
            return node
        for input_socket in node.inputs:
            found = upstream(input_socket, kind, seen)
            if found:
                return found
    return None


def socket_default(socket):
    if socket.is_linked:
        socket = socket.links[0].from_socket
        if socket.node.type not in {"VALUE", "RGB"}:
            raise ValueError("an input is driven by an unsupported node")
    return socket.default_value


def world_vector(vector):
    return [float(vector[0]), float(vector[2]), -float(vector[1])]


def fog_density(socket):
    try:
        return max(0.0, float(socket_default(socket))), []
    except ValueError:
        pass
    node = socket.links[0].from_node
    if node.type == "MATH" and node.operation == "MULTIPLY":
        left, ramps_left = fog_density(node.inputs[0])
        right, ramps_right = fog_density(node.inputs[1])
        ramps = ramps_left + ramps_right
        if len(ramps) <= 2:
            return left * right, ramps
    if node.type == "MAP_RANGE" and node.data_type == "FLOAT" and node.interpolation_type == "LINEAR" and node.clamp:
        axis_links = node.inputs["Value"].links
        split = axis_links[0].from_node if axis_links else None
        position = split.inputs[0].links if split and split.type == "SEPXYZ" else []
        if position and position[0].from_node.type == "NEW_GEOMETRY" and position[0].from_socket.name == "Position":
            axis = axis_links[0].from_socket.name
            start, end, low, high = (float(socket_default(node.inputs[key])) for key in ("From Min", "From Max", "To Min", "To Max"))
            if end > start and min(low, high) >= 0 and axis in {"X", "Y", "Z"}:
                selector = {"X": 0, "Y": 2, "Z": 1}[axis]
                if axis == "Y":
                    start, end, low, high = -end, -start, high, low
                return 1.0, [{"axis": selector, "range": [start, end], "density": [low, high]}]
    raise ValueError("the density graph uses unsupported inputs")


def fog_volume(obj, shader, density, emission):
    # The portable representation supports rectangular volumes aligned with the world axes.
    if obj.modifiers or len(obj.data.vertices) != 8 or len(obj.data.polygons) != 6:
        raise ValueError("the fog container is not a rectangular box")
    points = [world_vector(obj.matrix_world @ vertex.co) for vertex in obj.data.vertices]
    lo = [min(axis) for axis in zip(*points)]
    hi = [max(axis) for axis in zip(*points)]
    if any(a >= b for a, b in zip(lo, hi)) or len({tuple(round(x, 5) for x in p) for p in points}) != 8 or any(
            min(abs(p[i] - lo[i]), abs(p[i] - hi[i])) > 1e-5 for p in points for i in range(3)):
        raise ValueError("the fog box is not axis-aligned")
    value, ramps = fog_density(density)
    return {"name": obj.name, "min": lo, "max": hi, "density": value, "ramps": ramps, "emission": emission,
            "albedo": list(socket_default(shader.inputs["Color"]))[:3],
            "anisotropy": float(socket_default(shader.inputs["Anisotropy"]))}


def shaft_parameters(tree, node):
    if node.type == "GROUP":
        return (Vector(socket_default(node.inputs["Start"])), Vector(socket_default(node.inputs["End"])),
                float(socket_default(node.inputs["Start Radius"])), float(socket_default(node.inputs["End Radius"])),
                float(socket_default(node.inputs["Emission Strength"])))

    # Earlier scenes built the same axial envelope out of primitive math nodes.
    children = {child.label: child for child in tree.nodes if child.parent == node}
    origin = children["Position from the branch opening"]
    axis = children["Distance along the shaft"]
    width = children["Widen gently into the clearing"]
    gain = children["Volumetric contribution"]
    if (origin.type, origin.operation, axis.type, axis.operation, width.type, gain.type, gain.operation) != (
            "VECT_MATH", "SUBTRACT", "VECT_MATH", "DOT_PRODUCT", "MAP_RANGE", "MATH", "MULTIPLY"):
        raise ValueError("unrecognized legacy light shaft")
    start = Vector(socket_default(origin.inputs[1]))
    end = start + Vector(socket_default(axis.inputs[1])) * float(socket_default(width.inputs["From Max"]))
    return (start, end, float(socket_default(width.inputs["To Min"])),
            float(socket_default(width.inputs["To Max"])), float(socket_default(gain.inputs[1])))


def effect_profile(scene, world_output, visible_disk=None):
    effects = {"version": 1, "shafts": [], "fog": [], "issues": []}
    suns = [obj for obj in scene.objects if obj.type == "LIGHT" and obj.data.type == "SUN"
            and not obj.hide_render and obj.visible_get()]
    sun = next((obj for obj in suns if obj.get("codex_sun_disc")), None)
    if visible_disk and sun is None:
        axis = visible_disk.inputs["Value"].links
        if axis and axis[0].from_node.type == "VECT_MATH" and axis[0].from_node.operation == "DOT_PRODUCT":
            direction = Vector(axis[0].from_node.inputs[1].default_value).normalized()
            sun = next((obj for obj in suns if direction.dot(obj.matrix_world.to_quaternion() @ Vector((0, 0, 1))) > 0.999),
                       suns[0] if len(suns) == 1 else None)
    direction = sun.matrix_world.to_quaternion() @ Vector((0, 0, 1)) if sun else None
    if sun:
        radius = (math.acos(max(-1.0, min(1.0, visible_disk.inputs["From Min"].default_value)))
                  if visible_disk else max(0.0001, sun.data.angle * 0.5))
        effects["sun"] = {"name": sun.name, "direction": world_vector(direction), "angularRadius": radius,
                          "radiance": [float(value) * float(sun.data.energy) for value in sun.data.color],
                          "inBackground": visible_disk is not None}
        effects["issues"].append({"object": sun.name, "effect": "sun disk", "status": "approximate",
                                  "target": "threeRT", "reason": "ThreeRT draws the disk as distant unlit geometry."})
    if world_output and world_output.inputs["Volume"].is_linked:
        effects["issues"].append({"object": scene.world.name, "effect": "world volume", "status": "missing",
                                  "reason": "The world volume graph has no interactive representation."})
    for obj in scene.objects:
        if obj.hide_render or not obj.visible_get():
            continue
        if obj.type == "VOLUME":
            effects["issues"].append({"object": obj.name, "effect": "volume grid", "status": "missing",
                                      "reason": "Volume grids are not exported to the interactive viewers."})
        if not volume_only(obj):
            continue
        materials = {slot.material for slot in obj.material_slots}
        tree = next(iter(materials)).node_tree if len(materials) == 1 else None
        output = next((node for node in tree.nodes if node.type == "OUTPUT_MATERIAL" and node.is_active_output), None) if tree else None
        shader = output.inputs["Volume"].links[0].from_node if output else None
        nodes = [node for node in tree.nodes if
                 (node.type == "GROUP" and node.node_tree and node.node_tree.get("codex_effect") == "sun_shaft_v1") or
                 (node.type == "FRAME" and node.name.startswith("Sun shaft "))] if tree else []
        legacy = any(node.type == "FRAME" for node in nodes)
        if shader and shader.type in {"VOLUME_SCATTER", "PRINCIPLED_VOLUME"} and (not nodes or legacy):
            try:
                density = shader.inputs["Density"]
                emission = [0.0, 0.0, 0.0]
                if legacy:
                    source = density.links[0].from_node if density.links else None
                    if not source or source.type != "MATH" or source.operation != "ADD" or source.label != "Base forest mist and illuminated areas":
                        raise ValueError("the base mist could not be separated from the shafts")
                    density = source.inputs[0]
                elif shader.type == "PRINCIPLED_VOLUME":
                    color = socket_default(shader.inputs["Emission Color"])
                    emission = [c * float(socket_default(shader.inputs["Emission Strength"])) for c in color[:3]]
                    if any(socket_default(shader.inputs["Absorption Color"])[:3]) or socket_default(shader.inputs["Blackbody Intensity"]) > 0:
                        raise ValueError("colored absorption or blackbody emission is unsupported")
                if len(effects["fog"]) == 8:
                    raise ValueError("the preview supports up to eight local fog boxes")
                effects["fog"].append(fog_volume(obj, shader, density, emission))
                effects["issues"].append({"object": obj.name, "effect": "fog", "status": "approximate", "target": "threejs",
                                          "reason": "Three.js reconstructs the local fog with single scattering."})
                if not nodes:
                    continue
            except (KeyError, TypeError, ValueError) as error:
                effects["issues"].append({"object": obj.name, "effect": "fog", "status": "missing", "reason": str(error)})
                if not nodes:
                    continue
        if not nodes or not direction or not shader or shader.type != "PRINCIPLED_VOLUME":
            effects["issues"].append({"object": obj.name, "effect": "volume material", "status": "missing",
                                      "reason": "The volume graph has no supported light shaft with a visible sun."})
            continue
        for node in nodes:
            try:
                start, end, r0, r1, emission = shaft_parameters(tree, node)
                length = (start - end).length
                if not all(math.isfinite(value) for value in (*start, *end, r0, r1, emission)) or min(length, r0, r1) <= 1e-6 or emission < 0:
                    raise ValueError("invalid shaft dimensions or emission")
                if node.type == "GROUP":
                    extinction = float(socket_default(node.inputs["Density"]))
                else:
                    scattering = next(n for n in tree.nodes if n.type == "MATH" and n.operation == "MULTIPLY" and n.label == "Local increase in scattering")
                    extinction = float(socket_default(scattering.inputs[1]))
                if not math.isfinite(extinction) or extinction < 0:
                    raise ValueError("invalid shaft density")
                if len(effects["shafts"]) == 8:
                    raise ValueError("the preview supports up to eight simultaneous shafts")
                effects["shafts"].append({"name": node.label or node.name, "object": obj.name,
                                           "start": world_vector(end + direction * length),
                                           "end": world_vector(end), "radii": [r0, r1], "density": extinction,
                                           "albedo": list(socket_default(shader.inputs["Color"]))[:3],
                                           "emission": [float(c) * emission for c in socket_default(shader.inputs["Emission Color"])[:3]],
                                           "anisotropy": float(socket_default(shader.inputs["Anisotropy"]))})
            except (KeyError, TypeError, ValueError, StopIteration) as error:
                effects["issues"].append({"object": obj.name, "effect": node.label or node.name, "status": "missing",
                                          "reason": str(error)})
        effects["issues"].append({"object": obj.name, "effect": "volume material", "status": "approximate",
                                  "reason": "The preview uses solar-aligned shafts with a simplified density profile."})
    return effects


def solar_disk_socket(disk):
    if disk:
        return next((link.to_socket for link in disk.outputs[0].links if link.to_node.bl_idname == "ShaderNodeMixRGB"
                     and link.to_node.blend_type == "ADD" and link.to_socket == link.to_node.inputs[0]), None)
    return None


def planar_reflection_receiver(scene):
    marked, water = [], []
    for obj in scene.objects:
        if obj.type != "MESH" or obj.hide_render or not obj.visible_get() or volume_only(obj):
            continue
        if obj.get("codex_planar_reflection"):
            marked.append(obj.name)
            continue
        bounds = [obj.matrix_world @ Vector(corner) for corner in obj.bound_box]
        x, y, z = [max(point[i] for point in bounds) - min(point[i] for point in bounds) for i in range(3)]
        if min(x, y) <= 0.1 or z > min(x, y) * 0.02:
            continue
        for slot in obj.material_slots:
            material = slot.material
            if not material or not material.use_nodes:
                continue
            output = next((n for n in material.node_tree.nodes if n.type == "OUTPUT_MATERIAL" and n.is_active_output), None)
            pbr = upstream(output.inputs["Surface"], "BSDF_PRINCIPLED") if output else None
            if pbr and not pbr.inputs["IOR"].is_linked and not pbr.inputs["Transmission Weight"].is_linked and (
                    abs(pbr.inputs["IOR"].default_value - 1.333) < 0.01 and pbr.inputs["Transmission Weight"].default_value > 0.3):
                water.append(obj.name)
                break
    receivers = marked or water
    return receivers[0] if len(receivers) == 1 else None, receivers


def compositor_profile(scene, warnings, issues):
    tree = getattr(scene, "compositing_node_group", None) or getattr(scene, "node_tree", None)
    if not tree or not scene.render.use_compositing:
        return {}
    output = next((n for n in tree.nodes if n.type in {"GROUP_OUTPUT", "COMPOSITE"} and getattr(n, "is_active_output", True)), None)
    if not output or not output.inputs.get("Image"):
        return {}
    result = {}
    supported = set()
    glare = upstream(output.inputs["Image"], "GLARE")
    glare_type = (glare.inputs["Type"].default_value if glare.inputs.get("Type")
                  else getattr(glare, "glare_type", "")) if glare else ""
    mode = glare_type.upper().replace(" ", "_")
    if mode in {"BLOOM", "FOG_GLOW"}:
        supported.add(glare)
        result["bloom"] = {key: float(glare.inputs[name].default_value) for key, name in
                           [("strength", "Strength"), ("threshold", "Threshold"), ("radius", "Size")]
                           if glare.inputs.get(name)}
        if not result["bloom"] and hasattr(glare, "threshold"):
            result["bloom"]["threshold"] = float(glare.threshold)
        if mode == "FOG_GLOW":
            warnings.append("Compositor Fog Glow is approximated with Bloom.")
    elif glare:
        warnings.append(f"Compositor Glare mode {glare_type} is unsupported.")
    source = output.inputs["Image"].links[0].from_node if output.inputs["Image"].is_linked else None
    if (source and source.bl_idname == "ShaderNodeMix" and source.data_type == "RGBA" and
            source.blend_type == "MIX" and source.inputs[0].is_linked and source.inputs[6].is_linked):
        amount = source.inputs[0].links[0].from_node
        if (amount.type == "MATH" and amount.operation == "MULTIPLY" and amount.inputs[0].is_linked and
                not amount.inputs[1].is_linked):
            link = amount.inputs[0].links[0]
            if link.from_node.type == "R_LAYERS" and link.from_socket.name == "Mist" and not source.inputs[7].is_linked:
                mist = scene.world.mist_settings
                if mist.falloff in {"LINEAR", "QUADRATIC"}:
                    supported.update((source, amount))
                    result["haze"] = {"start": float(mist.start), "depth": float(mist.depth),
                                      "falloff": mist.falloff, "strength": float(amount.inputs[1].default_value),
                                      "color": list(source.inputs[7].default_value)[:3]}
    seen = set()
    pending = [output.inputs["Image"]]
    missing = []
    for socket in pending:
        for link in socket.links:
            node = link.from_node
            if node in seen:
                continue
            seen.add(node)
            pending.extend(node.inputs)
            if node not in supported and node.type not in {"R_LAYERS", "REROUTE"}:
                missing.append(node.label or node.name)
    if supported:
        issues.append({"object": tree.name, "effect": "compositor", "target": "threejs", "status": "approximate",
                       "reason": "Three.js approximates Blender's " + " and ".join(result) + "."})
    if missing:
        missing = list(dict.fromkeys(missing))
        names = ", ".join(missing[:8]) + (f" and {len(missing) - 8} more" if len(missing) > 8 else "")
        issues.append({"object": tree.name, "effect": "compositor", "target": "threejs", "status": "missing",
                       "reason": "Effects omitted from Three.js: " + names + "."})
    return result


def bake_world_backgrounds(scene, world_output, disk_socket=None, skip_background=False):
    volume = world_output.inputs["Volume"]
    volume_sources = [link.from_socket for link in volume.links]
    disk_source = disk_socket.links[0].from_socket if disk_socket else None
    disk_value = disk_socket.default_value if disk_socket else None
    original_camera = scene.camera
    tree = scene.world.node_tree
    # Evaluate the same graph for lighting with camera-only branches disabled.
    camera_links = [(link.from_socket, link.to_socket) for link in tree.links
                    if link.from_node.type == "LIGHT_PATH" and link.from_socket.name == "Is Camera Ray"]
    visibility = [(obj, obj.hide_render) for obj in scene.objects]
    render = scene.render
    transparent = render.film_transparent
    background_width = min(4096, max(2048, render.resolution_x * 2, *(node.image.size[0] for node in tree.nodes
                           if node.type == "TEX_ENVIRONMENT" and node.image)))
    settings = render.image_settings
    saved = (render.resolution_x, render.resolution_y, render.resolution_percentage, render.filepath,
             render.engine, render.film_transparent, render.use_compositing, render.use_border,
             render.pixel_aspect_x, render.pixel_aspect_y, render.use_sequencer,
             settings.file_format, settings.color_mode, settings.color_depth,
             scene.cycles.samples, scene.cycles.use_denoising)
    data = bpy.data.cameras.new("World export panorama")
    camera = bpy.data.objects.new("World export panorama", data)
    scene.collection.objects.link(camera)
    data.type = "PANO"
    if hasattr(data, "panorama_type"):
        data.panorama_type = "EQUIRECTANGULAR"
    else:
        data.cycles.panorama_type = "EQUIRECTANGULAR"
    camera.rotation_euler = (math.pi / 2, 0, 0)
    try:
        # Atmosphere is rendered separately in the viewer; keep its extinction and
        # scattering out of the environment light and background panorama.
        for link in list(volume.links):
            scene.world.node_tree.links.remove(link)
        if disk_source is not None:
            scene.world.node_tree.links.remove(disk_socket.links[0])
            disk_socket.default_value = 0.0
        for obj, _ in visibility:
            obj.hide_render = True
        scene.camera = camera
        render.resolution_x, render.resolution_y, render.resolution_percentage = 512, 256, 100
        render.engine, render.film_transparent, render.use_compositing = "CYCLES", False, False
        render.use_border = render.use_sequencer = False
        render.pixel_aspect_x = render.pixel_aspect_y = 1
        settings.file_format, settings.color_mode, settings.color_depth = "OPEN_EXR", "RGB", "32"
        scene.cycles.samples = 1
        scene.cycles.use_denoising = False
        zero = tree.nodes.new("ShaderNodeValue") if (camera_links and not skip_background) else None
        if zero is not None:
            for _, dst in camera_links:
                tree.links.new(zero.outputs[0], dst)
        render.filepath = os.path.join(directory, "environment.exr")
        try:
            bpy.ops.render.render(write_still=True)
        finally:
            if zero:
                tree.nodes.remove(zero)
                for src, dst in camera_links:
                    tree.links.new(src, dst)
        if skip_background:
            # Ground the lower hemisphere and normalize upper-hemisphere energy so Three.js PBR
            # receives directional sky IBL without omnidirectional bottom-up washout or ACES desaturation.
            try:
                import numpy as _np
                env_img = bpy.data.images.load(render.filepath, check_existing=False)
                try:
                    ew, eh = env_img.size
                    epx = _np.empty(ew * eh * 4, dtype=_np.float32)
                    env_img.pixels.foreach_get(epx)
                    epx = epx.reshape(eh, ew, 4)
                    # Keep real physical upper-hemisphere sky energy (clamping extreme spikes) and
                    # cap lower hemisphere to natural ground bounce (~16% of sky mean) so glowing
                    # procedural world bottoms never wash out overhangs, arches, or shadows in Three.js.
                    epx[:, :, :3] = _np.clip(epx[:, :, :3], 0.0, 12.0)
                    upper_mean = float(_np.mean(epx[eh // 2:, :, :3]))
                    ground_cap = max(0.05, upper_mean * 0.16)
                    y_frac = _np.linspace(0.0, 1.0, eh, dtype=_np.float32)[:, None, None]
                    hemi_weight = _np.clip((y_frac - 0.44) / 0.12, 0.0, 1.0)
                    lower_grounded = _np.minimum(epx[:, :, :3] * 0.18, ground_cap)
                    epx[:, :, :3] = lower_grounded * (1.0 - hemi_weight) + epx[:, :, :3] * hemi_weight
                    tmp_exr = render.filepath + ".grounded.exr"
                    out_img = bpy.data.images.new("__env_grounded", width=ew, height=eh, alpha=False, float_buffer=True)
                    try:
                        out_img.pixels.foreach_set(epx.ravel())
                        out_img.save_render(filepath=tmp_exr, scene=scene)
                    finally:
                        bpy.data.images.remove(out_img)
                finally:
                    bpy.data.images.remove(env_img)
                if os.path.exists(tmp_exr):
                    os.replace(tmp_exr, render.filepath)
            except Exception:
                pass
        if not transparent and not skip_background:
            settings.color_depth = "16"
            render.resolution_y = background_width // 2
            render.resolution_x = render.resolution_y * 2
            render.filepath = os.path.join(directory, "background.exr")
            bpy.ops.render.render(write_still=True)
            return "background.exr"
        return None
    finally:
        for socket in volume_sources:
            scene.world.node_tree.links.new(socket, volume)
        if disk_source is not None:
            disk_socket.default_value = disk_value
            scene.world.node_tree.links.new(disk_source, disk_socket)
        scene.camera = original_camera
        for obj, hidden in visibility:
            obj.hide_render = hidden
        bpy.data.objects.remove(camera, do_unlink=True)
        bpy.data.cameras.remove(data)
        (render.resolution_x, render.resolution_y, render.resolution_percentage, render.filepath,
         render.engine, render.film_transparent, render.use_compositing, render.use_border,
         render.pixel_aspect_x, render.pixel_aspect_y, render.use_sequencer,
         settings.file_format, settings.color_mode, settings.color_depth,
         scene.cycles.samples, scene.cycles.use_denoising) = saved


def display_lut(scene):
    """Sample Blender's view transform, look, exposure and gamma for the web preview."""
    size, maximum = 48, 32.0
    image = bpy.data.images.new("__CodexDisplayLUT", width=size * size, height=size,
                                alpha=False, float_buffer=True)
    pixels = array("f")
    for green in range(size):
        for blue in range(size):
            for red in range(size):
                pixels.extend((maximum * (red / (size - 1)) ** 3,
                               maximum * (green / (size - 1)) ** 3,
                               maximum * (blue / (size - 1)) ** 3, 1.0))
    image.pixels.foreach_set(pixels)
    settings = scene.render.image_settings
    original = (settings.file_format, settings.color_mode, settings.color_depth)
    temporary = None
    try:
        settings.file_format, settings.color_mode, settings.color_depth = "PNG", "RGB", "8"
        with tempfile.NamedTemporaryFile(suffix=".png", delete=False) as file:
            temporary = file.name
        image.save_render(temporary, scene=scene)
        with open(temporary, "rb") as file:
            return {"size": size, "maxLinear": maximum,
                    "uri": "data:image/png;base64," + base64.b64encode(file.read()).decode("ascii")}
    finally:
        settings.file_format, settings.color_mode, settings.color_depth = original
        if temporary:
            os.unlink(temporary)
        bpy.data.images.remove(image)


def prepare_structural_preview(scene):
    for obj in scene.objects:
        if volume_only(obj):
            obj.hide_render = True
            obj.hide_set(True)
    material = bpy.data.materials.new("Structural gray")
    material.use_nodes = True
    material.diffuse_color = (0.7, 0.7, 0.7, 1)
    shader = material.node_tree.nodes.get("Principled BSDF")
    shader.inputs["Base Color"].default_value = (0.7, 0.7, 0.7, 1)
    shader.inputs["Roughness"].default_value = 0.8
    structural_data_copies = {}
    for obj in list(scene.objects):
        if obj.type == "LIGHT":
            obj.data = obj.data.copy()
            obj.data.energy = 0
            obj.data.color = (1, 1, 1)
        elif hasattr(obj.data, "materials"):
            source_data = obj.data.as_pointer()
            if source_data not in structural_data_copies:
                structural_data_copies[source_data] = obj.data.copy()
            obj.data = structural_data_copies[source_data]
            obj.data.materials.clear()
            obj.data.materials.append(material)
            for slot in obj.material_slots:
                slot.link = "DATA"
                slot.material = material
            if obj.type == "MESH":
                for polygon in obj.data.polygons:
                    polygon.material_index = 0
                for attribute in list(obj.data.color_attributes):
                    obj.data.color_attributes.remove(attribute)
    world = bpy.data.worlds.new("Structural studio")
    world.use_nodes = True
    world.node_tree.nodes.get("Background").inputs["Color"].default_value = (0.12, 0.12, 0.12, 1)
    world.node_tree.nodes.get("Background").inputs["Strength"].default_value = 0.6
    scene.world = world
    meshes = [obj for obj in scene.objects if obj.type == "MESH" and not obj.hide_render]
    focus = [obj for obj in meshes if min(obj.dimensions) > max(obj.dimensions) * 0.001] or meshes
    points = [obj.matrix_world @ Vector(corner) for obj in focus for corner in obj.bound_box]
    center = (Vector(tuple(min(p[i] for p in points) for i in range(3))) + Vector(tuple(max(p[i] for p in points) for i in range(3)))) / 2 if points else Vector((0, 0, 0))
    radius = max(0.5, max(((point - center).length for point in points), default=1))
    light = bpy.data.lights.new("Structural key", "AREA")
    light.energy = 100 * radius * radius
    light.size = radius * 2
    key = bpy.data.objects.new("Structural key", light)
    scene.collection.objects.link(key)
    key.location = center + Vector((2, -3, 4)) * radius
    key.rotation_euler = (center - key.location).to_track_quat("-Z", "Y").to_euler()
    scene.view_settings.view_transform = "Standard"
    scene.view_settings.look = "None"
    scene.view_settings.exposure = 0
    scene.view_settings.gamma = 1
    scene.render.film_transparent = False
    scene.use_nodes = False
    if scene.camera:
        scene.camera.data = scene.camera.data.copy()
        scene.camera.data.dof.use_dof = False


def expand_collection_instances(scene):
    instancers = [obj for obj in list(scene.objects)
                  if obj.type == "EMPTY" and obj.instance_type == "COLLECTION"
                  and obj.instance_collection is not None and not obj.hide_render and obj.visible_get()]
    if not instancers:
        return
    depsgraph = bpy.context.evaluated_depsgraph_get()
    proto_mesh_cache = {}

    def inherited_node_id(obj):
        cur = obj
        seen = set()
        while cur is not None and cur.as_pointer() not in seen:
            seen.add(cur.as_pointer())
            tag = cur.get("scene_node_id")
            if isinstance(tag, str) and tag:
                return tag
            cur = cur.parent
        return None

    def collect_meshes(col, parent_xform, seen_cols=None):
        seen_cols = set() if seen_cols is None else seen_cols
        if col.as_pointer() in seen_cols:
            return
        seen_cols.add(col.as_pointer())
        offset_mat = parent_xform @ Matrix.Translation(-Vector(col.instance_offset))
        for proto in col.objects:
            if proto.type == "MESH" and not proto.hide_render:
                yield proto, offset_mat @ proto.matrix_world
        for child_col in col.children:
            yield from collect_meshes(child_col, offset_mat, seen_cols)

    def shared_mesh_for(proto):
        key = proto.as_pointer()
        if key in proto_mesh_cache:
            return proto_mesh_cache[key]
        if proto.modifiers or any(slot.link != "DATA" for slot in proto.material_slots):
            mesh = bpy.data.meshes.new_from_object(
                proto.evaluated_get(depsgraph), preserve_all_data_layers=True, depsgraph=depsgraph)
            mesh.materials.clear()
            for slot in proto.material_slots:
                mesh.materials.append(slot.material)
        else:
            mesh = proto.data
        proto_mesh_cache[key] = mesh
        return mesh

    instanced_protos = set()
    for inst in instancers:
        node_id = inherited_node_id(inst)
        for proto, rel_mat in collect_meshes(inst.instance_collection, Matrix.Identity(4)):
            instanced_protos.add(proto)
            mesh = shared_mesh_for(proto)
            inst_obj = bpy.data.objects.new(f"{inst.name}__{proto.name}", mesh)
            scene.collection.objects.link(inst_obj)
            inst_obj.matrix_world = inst.matrix_world @ rel_mat
            if node_id:
                inst_obj["scene_node_id"] = node_id
        inst.instance_type = "NONE"
        inst.instance_collection = None
        inst.hide_render = True
        inst.hide_set(True)

    for proto in instanced_protos:
        if proto.name in scene.objects and (proto.get("scene_prototype") or not inherited_node_id(proto)):
            proto.hide_render = True
            proto.hide_set(True)
    bpy.context.view_layer.update()


def _is_color_image_node(node):
    if node is None or node.type != "TEX_IMAGE":
        return False
    img = getattr(node, "image", None)
    if img is None:
        return False
    cs = getattr(img, "colorspace_settings", None)
    return not bool(getattr(cs, "is_data", False))


def _has_direct_color_texture(sock):
    """Return True only when Base Color is directly driven by a real sRGB/color TEX_IMAGE
    (not a Non-Color bump/mask image fed into ColorRamp or procedural mixers)."""
    if sock is None or not sock.is_linked:
        return False
    fn = sock.links[0].from_node
    if _is_color_image_node(fn):
        return True
    if fn.type in {"MIX", "MIX_RGB"} and getattr(fn, "blend_type", "MIX") == "MULTIPLY":
        rgba_inps = [inp for inp in fn.inputs if getattr(inp, "type", "") == "RGBA"]
        if len(rgba_inps) == 2:
            img_side = [inp for inp in rgba_inps if inp.is_linked and _is_color_image_node(inp.links[0].from_node)]
            other_side = [
                inp for inp in rgba_inps
                if (not inp.is_linked) or (inp.links[0].from_node.type in {"VERTEX_COLOR", "ATTRIBUTE"})
            ]
            if len(img_side) == 1 and len(other_side) == 1:
                return True
    return False


def _resolve_procedural_rgba(sock, depth=0):
    if sock is None or depth > 8:
        return None
    if not sock.is_linked:
        dv = getattr(sock, "default_value", None)
        if dv is not None and hasattr(dv, "__len__") and len(dv) >= 3:
            return (float(dv[0]), float(dv[1]), float(dv[2]), 1.0)
        return None
    fn = sock.links[0].from_node
    nt = fn.type
    if nt == "TEX_IMAGE":
        return None
    if nt == "VALTORGB" and getattr(fn, "color_ramp", None):
        elems = list(fn.color_ramp.elements)
        if elems:
            n = len(elems)
            return (
                sum(float(e.color[0]) for e in elems) / n,
                sum(float(e.color[1]) for e in elems) / n,
                sum(float(e.color[2]) for e in elems) / n,
                1.0,
            )
    if nt == "RGB" and fn.outputs:
        dv = fn.outputs[0].default_value
        return (float(dv[0]), float(dv[1]), float(dv[2]), 1.0)
    if nt in {"MIX", "MIX_RGB"}:
        rgba_inps = [inp for inp in fn.inputs if getattr(inp, "type", "") == "RGBA"]
        cols = []
        for inp in rgba_inps:
            c = _resolve_procedural_rgba(inp, depth + 1)
            if c is not None:
                cols.append(c)
        if not cols:
            return None
        if len(cols) == 1:
            return cols[0]
        fac_inp = fn.inputs[0] if fn.inputs else None
        fac = 0.5
        if fac_inp is not None and not fac_inp.is_linked:
            try:
                fac = max(0.0, min(1.0, float(fac_inp.default_value)))
            except (TypeError, ValueError):
                fac = 0.5
        c1, c2 = cols[0], cols[1]
        btype = getattr(fn, "blend_type", "MIX")
        if btype == "MULTIPLY":
            return (
                max(0.0, min(1.0, c1[0] * (1.0 - fac) + (c1[0] * c2[0]) * fac)),
                max(0.0, min(1.0, c1[1] * (1.0 - fac) + (c1[1] * c2[1]) * fac)),
                max(0.0, min(1.0, c1[2] * (1.0 - fac) + (c1[2] * c2[2]) * fac)),
                1.0,
            )
        if btype == "ADD":
            return (
                max(0.0, min(1.0, c1[0] + c2[0] * fac)),
                max(0.0, min(1.0, c1[1] + c2[1] * fac)),
                max(0.0, min(1.0, c1[2] + c2[2] * fac)),
                1.0,
            )
        return (
            max(0.0, min(1.0, c1[0] * (1.0 - fac) + c2[0] * fac)),
            max(0.0, min(1.0, c1[1] * (1.0 - fac) + c2[1] * fac)),
            max(0.0, min(1.0, c1[2] * (1.0 - fac) + c2[2] * fac)),
            1.0,
        )
    for inp in fn.inputs:
        if getattr(inp, "type", "") == "RGBA":
            c = _resolve_procedural_rgba(inp, depth + 1)
            if c is not None:
                return c
    return None


def _trace_upstream_nodes(sock):
    """Return list of (node, from_socket_name) reachable upstream of a shader input socket."""
    if sock is None or not sock.is_linked:
        return []
    visited = set()
    stack = [(lk.from_node, lk.from_socket.name) for lk in sock.links]
    out = []
    while stack:
        node, out_name = stack.pop()
        if node is None:
            continue
        key = (node.as_pointer(), out_name)
        if key in visited:
            continue
        visited.add(key)
        out.append((node, out_name))
        for inp in node.inputs:
            if inp.is_linked:
                for lk in inp.links:
                    stack.append((lk.from_node, lk.from_socket.name))
    return out


def _upstream_mapping_scale(node):
    """Read direct upstream ShaderNodeMapping scale vector (default (1, 1, 1))."""
    vec_inp = node.inputs.get("Vector")
    if vec_inp is None or not vec_inp.is_linked:
        return (1.0, 1.0, 1.0)
    src = vec_inp.links[0].from_node
    if src.type == "MAPPING":
        s_inp = src.inputs.get("Scale")
        if s_inp is not None and not s_inp.is_linked:
            dv = s_inp.default_value
            return (max(abs(float(dv[0])), 1e-4), max(abs(float(dv[1])), 1e-4), max(abs(float(dv[2])), 1e-4))
    return (1.0, 1.0, 1.0)


def _material_pbr_info(mat):
    """Pure node-graph analysis for universal preview PBR baking (zero scene/object-name assumptions)."""
    tree = getattr(mat, "node_tree", None) if mat else None
    empty = {
        "needs_base_color": False,
        "needs_roughness": False,
        "needs_normal": False,
        "needs_any": False,
        "has_procedural_pattern": False,
        "uses_local_uv_only": False,
        "uses_orientation_or_object_in_base_color": False,
        "uses_generated_only": False,
        "tile_u": 4.0,
        "tile_v": 4.0,
    }
    if not tree:
        return empty
    bsdf = next((n for n in tree.nodes if n.type == "BSDF_PRINCIPLED"), None)
    if bsdf is None:
        return empty

    bc_inp = bsdf.inputs.get("Base Color")
    r_inp = bsdf.inputs.get("Roughness")
    n_inp = bsdf.inputs.get("Normal")

    needs_bc = bool(bc_inp is not None and bc_inp.is_linked and not _has_direct_color_texture(bc_inp))
    needs_r = bool(
        r_inp is not None
        and r_inp.is_linked
        and r_inp.links[0].from_node.type not in {"TEX_IMAGE", "SEPARATE_COLOR"}
    )
    needs_n = bool(
        n_inp is not None
        and n_inp.is_linked
        and n_inp.links[0].from_node.type != "NORMAL_MAP"
    )
    needs_any = needs_bc or needs_r or needs_n
    if not needs_any:
        return empty

    bc_up = _trace_upstream_nodes(bc_inp) if needs_bc else []
    r_up = _trace_upstream_nodes(r_inp) if needs_r else []
    n_up = _trace_upstream_nodes(n_inp) if needs_n else []
    all_up = bc_up + r_up + n_up

    proc_types = {"TEX_NOISE", "TEX_BRICK", "TEX_VORONOI", "TEX_WAVE", "TEX_MUSGRAVE", "TEX_CHECKER", "TEX_MAGIC"}
    has_proc = any(node.type in proc_types for node, _ in all_up)

    # Distinguish true 3D surface-orientation color blending (e.g. slope-based top vs side colors)
    # from triplanar coordinate projection (where Normal/True Normal only picks X/Y/Z projection axes
    # before feeding a procedural texture node like TEX_BRICK or TEX_NOISE).
    # Ambient Occlusion and Object Info do not require Route B because Route A bakes 3D Contact Vertex AO.
    uses_orient_color_blend = False
    if needs_bc and bc_inp is not None:
        # Walk upstream from Base Color, stopping whenever we enter a procedural TEX_* node's Vector input
        # (anything upstream of a TEX_* Vector is coordinate projection, not color blending).
        vis_ori = set()
        st_ori = [(lk.from_node, lk.from_socket.name) for lk in bc_inp.links]
        while st_ori:
            nd, on = st_ori.pop()
            if nd is None:
                continue
            k = (nd.as_pointer(), on)
            if k in vis_ori:
                continue
            vis_ori.add(k)
            if nd.type == "NEW_GEOMETRY" and on in {"Normal", "True Normal", "Pointiness"}:
                uses_orient_color_blend = True
                break
            if nd.type == "TEX_COORD" and on in {"Normal", "Reflection"}:
                uses_orient_color_blend = True
                break
            if nd.type in {"LAYER_WEIGHT", "FRESNEL", "VERTEX_COLOR", "ATTRIBUTE"}:
                uses_orient_color_blend = True
                break
            for inp in nd.inputs:
                if not inp.is_linked:
                    continue
                if nd.type in proc_types and inp.name == "Vector":
                    continue
                for lk in inp.links:
                    st_ori.append((lk.from_node, lk.from_socket.name))

    # Detect coordinate sources across all channels.
    coord_sources = set()
    has_unlinked_proc_vec = False
    for node, out_name in all_up:
        if node.type == "TEX_COORD":
            coord_sources.add(out_name)
        elif node.type == "UVMAP":
            coord_sources.add("UV")
        elif node.type == "NEW_GEOMETRY" and out_name == "Position":
            coord_sources.add("Position")
        elif node.type in proc_types:
            vi = node.inputs.get("Vector")
            if vi is None or not vi.is_linked:
                has_unlinked_proc_vec = True

    uses_world_or_obj = bool(coord_sources & {"Object", "Position"})
    uses_generated_only = (not uses_world_or_obj) and ("UV" not in coord_sources) and ("Generated" in coord_sources or has_unlinked_proc_vec)
    uses_local_uv_only = ("UV" in coord_sources) and (not uses_world_or_obj) and ("Generated" not in coord_sources) and (not has_unlinked_proc_vec)

    # Automatically derive physical tile size (tile_u, tile_v in meters) from procedural frequency nodes.
    brick_nodes = [node for node, _ in all_up if node.type == "TEX_BRICK"]
    has_brick = bool(brick_nodes)
    tile_u = 4.0
    tile_v = 4.0
    if brick_nodes:
        bn = brick_nodes[0]
        s_inp = bn.inputs.get("Scale")
        bw_inp = bn.inputs.get("Brick Width")
        rh_inp = bn.inputs.get("Row Height")
        sc = float(s_inp.default_value) if s_inp is not None and not s_inp.is_linked else 1.0
        bw = float(bw_inp.default_value) if bw_inp is not None and not bw_inp.is_linked else 0.5
        rh = float(rh_inp.default_value) if rh_inp is not None and not rh_inp.is_linked else 0.25
        mx, my, _mz = _upstream_mapping_scale(bn)
        period_u = abs(bw / max(abs(sc) * mx, 1e-4))
        period_v = abs((2.0 * rh) / max(abs(sc) * my, 1e-4))
        target_m = 4.0
        nu = max(1, int(round(target_m / max(period_u, 0.05))))
        nv = max(1, int(round(target_m / max(period_v, 0.05))))
        tile_u = max(1.5, min(12.0, nu * period_u))
        tile_v = max(1.5, min(12.0, nv * period_v))
    else:
        scales = []
        for node, _ in all_up:
            if node.type in {"TEX_NOISE", "TEX_VORONOI", "TEX_WAVE", "TEX_MUSGRAVE", "TEX_CHECKER"}:
                s_inp = node.inputs.get("Scale")
                if s_inp is not None and not s_inp.is_linked:
                    val = abs(float(s_inp.default_value))
                    if val > 1e-4:
                        mx, my, _mz = _upstream_mapping_scale(node)
                        scales.append(val * math.sqrt(mx * my))
        if scales:
            min_scale = min(scales)
            tile_m = max(2.5, min(12.0, 2.0 / max(min_scale, 0.05)))
            tile_u = tile_m
            tile_v = tile_m

    return {
        "needs_base_color": needs_bc,
        "needs_roughness": needs_r,
        "needs_normal": needs_n,
        "needs_any": needs_any,
        "has_procedural_pattern": has_proc,
        "has_brick": has_brick,
        "uses_local_uv_only": uses_local_uv_only,
        "uses_orientation_or_object_in_base_color": uses_orient_color_blend,
        "uses_generated_only": uses_generated_only,
        "tile_u": float(tile_u),
        "tile_v": float(tile_v),
    }


def _material_needs_preview_bake(mat):
    return _material_pbr_info(mat)["needs_any"]


def _unlink_non_normal_map_bumps(tree):
    """Prevent glTF exporter from misinterpreting grayscale Bump height textures as tangent-space normal maps."""
    for node in tree.nodes:
        if node.type != "BSDF_PRINCIPLED":
            continue
        norm_inp = node.inputs.get("Normal")
        if norm_inp is not None and norm_inp.is_linked:
            src = norm_inp.links[0].from_node
            if src.type == "BUMP":
                for lk in list(norm_inp.links):
                    tree.links.remove(lk)


def _create_numpy_bake_uv(obj, uv_name):
    """Fast, 100% Edit-Mode-free UV generation for all meshes in headless Blender.
    - polys <= 500: exact per-polygon non-overlapping grid atlas (zero overlap on concave walls/towers/arches).
    - polys > 500 & up_frac > 0.96: planar XY UV (terrains/heightfields).
    - polys > 500 & up_frac <= 0.96: 6-face 3x2 box atlas (cliffs, boulders, dense architecture)."""
    import numpy as _np
    mesh = obj.data
    n_verts = len(mesh.vertices)
    n_loops = len(mesh.loops)
    n_polys = len(mesh.polygons)
    if n_verts == 0 or n_loops == 0 or n_polys == 0:
        return None
    co = _np.empty(n_verts * 3, dtype=_np.float32)
    mesh.vertices.foreach_get("co", co)
    co = co.reshape(-1, 3)
    loop_vi = _np.empty(n_loops, dtype=_np.int32)
    mesh.loops.foreach_get("vertex_index", loop_vi)
    pnorms = _np.empty(n_polys * 3, dtype=_np.float32)
    mesh.polygons.foreach_get("normal", pnorms)
    pnorms = pnorms.reshape(-1, 3)

    existing = mesh.uv_layers.get(uv_name)
    if existing is not None:
        mesh.uv_layers.remove(existing)
    bake_uv = mesh.uv_layers.new(name=uv_name)
    mesh.uv_layers.active = bake_uv
    bake_uv.active_render = True

    if n_polys <= 500:
        grid = max(1, math.ceil(math.sqrt(n_polys)))
        uvs = _np.zeros((n_loops, 2), dtype=_np.float32)
        pstarts = _np.empty(n_polys, dtype=_np.int32)
        ptot = _np.empty(n_polys, dtype=_np.int32)
        mesh.polygons.foreach_get("loop_start", pstarts)
        mesh.polygons.foreach_get("loop_total", ptot)
        inv_g = 1.0 / float(grid)
        for pi in range(n_polys):
            st = int(pstarts[pi])
            ln = int(ptot[pi])
            if ln <= 0:
                continue
            pts = co[loop_vi[st:st + ln]]
            nrm = pnorms[pi]
            # Pick two orthogonal tangent axes in the polygon's plane.
            ref = _np.array([0.0, 0.0, 1.0], dtype=_np.float32) if abs(float(nrm[2])) < 0.9 else _np.array([1.0, 0.0, 0.0], dtype=_np.float32)
            t1 = _np.cross(nrm, ref)
            t1_len = float(_np.linalg.norm(t1))
            if t1_len < 1e-6:
                t1 = _np.array([1.0, 0.0, 0.0], dtype=_np.float32)
            else:
                t1 /= t1_len
            t2 = _np.cross(nrm, t1)
            u = pts @ t1
            v = pts @ t2
            umin, umax = float(u.min()), float(u.max())
            vmin, vmax = float(v.min()), float(v.max())
            span = max(umax - umin, vmax - vmin, 1e-5)
            lu = (u - umin) / span
            lv = (v - vmin) / span
            col = pi % grid
            row = pi // grid
            uvs[st:st + ln, 0] = (col + lu * 0.84 + 0.08) * inv_g
            uvs[st:st + ln, 1] = (row + lv * 0.84 + 0.08) * inv_g
        bake_uv.data.foreach_set("uv", uvs.ravel())
        return bake_uv.name

    lo = co.min(axis=0)
    hi = co.max(axis=0)
    span = _np.maximum(hi - lo, 1e-5)
    norm_co = (co - lo) / span

    up_frac = float((_np.abs(pnorms[:, 2]) > 0.65).mean())
    if up_frac > 0.96:
        uvs = norm_co[loop_vi, :2] * 0.96 + 0.02
    else:
        ptot = _np.empty(n_polys, dtype=_np.int32)
        mesh.polygons.foreach_get("loop_total", ptot)
        l_n = _np.repeat(pnorms, ptot, axis=0)
        axis = _np.argmax(_np.abs(l_n), axis=1)
        sign = (l_n[_np.arange(n_loops), axis] >= 0.0).astype(_np.int32)
        face_id = axis * 2 + sign  # 0..5 -> 3x2 atlas grid
        lc = norm_co[loop_vi]
        lu = _np.where(axis == 0, lc[:, 1], lc[:, 0])
        lv = _np.where(axis == 2, lc[:, 1], lc[:, 2])
        col = face_id % 3
        row = face_id // 3
        uvs = _np.stack([(col + lu * 0.92 + 0.04) / 3.0, (row + lv * 0.92 + 0.04) / 2.0], axis=1)
    bake_uv.data.foreach_set("uv", uvs.astype(_np.float32).ravel())
    return bake_uv.name


def _create_preview_bake_uv(obj):
    if obj.type != "MESH" or not obj.data or len(obj.data.polygons) == 0:
        return None
    try:
        return _create_numpy_bake_uv(obj, "CodexPreviewBakeUV")
    except Exception:
        return None


def _preserve_object_material_slots_on_copy(obj):
    """Copy obj.data while preserving OBJECT-linked material slot overrides (copying them into the
    fresh mesh data so glTF export and baking use the active iteration's materials, never stale DATA slots)."""
    saved_mats = [sl.material for sl in obj.material_slots]
    obj.data = obj.data.copy()
    obj.data.materials.clear()
    for mat in saved_mats:
        obj.data.materials.append(mat)
    for idx, sl in enumerate(obj.material_slots):
        sl.link = "DATA"
        if idx < len(saved_mats):
            sl.material = saved_mats[idx]


def _apply_translucent_sheen_if_needed(tree, bsdf, base_color_source):
    """Approximate Blender's MixShader(Principled, Translucent) backlit glow on thin foliage/petals
    so backlit leaves and flowers stay luminous in Three.js instead of turning dark opaque silhouettes."""
    has_translucent = any(n.type == "BSDF_TRANSLUCENT" for n in tree.nodes)
    if not has_translucent:
        return
    emit_col = bsdf.inputs.get("Emission Color")
    emit_str = bsdf.inputs.get("Emission Strength")
    if emit_col is None or emit_str is None:
        return
    if not emit_str.is_linked and float(emit_str.default_value) >= 0.05:
        return
    for lk in list(emit_col.links):
        tree.links.remove(lk)
    if hasattr(base_color_source, "node"):
        tree.links.new(base_color_source, emit_col)
    elif isinstance(base_color_source, (tuple, list)) and len(base_color_source) >= 3:
        emit_col.default_value = (float(base_color_source[0]), float(base_color_source[1]), float(base_color_source[2]), 1.0)
    for lk in list(emit_str.links):
        tree.links.remove(lk)
    emit_str.default_value = 0.14


def _create_world_box_uv(obj, uv_name="CodexWorldBoxUV"):
    """Assign 1:1 world-meter right-handed triplanar/box-projected UVs (pure NumPy, Edit-Mode-free).
    Every face preserves positive tangent-frame handedness (det = +1) for accurate tangent-space normal maps."""
    import numpy as _np
    mesh = obj.data
    n_verts = len(mesh.vertices)
    n_loops = len(mesh.loops)
    n_polys = len(mesh.polygons)
    if n_verts == 0 or n_loops == 0 or n_polys == 0:
        return None
    co = _np.empty(n_verts * 3, dtype=_np.float32)
    mesh.vertices.foreach_get("co", co)
    co = co.reshape(-1, 3)
    mw = _np.array([[float(v) for v in row] for row in obj.matrix_world], dtype=_np.float32)
    rot_scale = mw[:3, :3]
    wco = co @ rot_scale.T + mw[:3, 3]

    loop_vi = _np.empty(n_loops, dtype=_np.int32)
    mesh.loops.foreach_get("vertex_index", loop_vi)
    pnorms = _np.empty(n_polys * 3, dtype=_np.float32)
    mesh.polygons.foreach_get("normal", pnorms)
    pnorms = pnorms.reshape(-1, 3)
    try:
        nmat = _np.linalg.inv(rot_scale).T
    except Exception:
        nmat = _np.eye(3, dtype=_np.float32)
    wpnorms = pnorms @ nmat.T
    ptot = _np.empty(n_polys, dtype=_np.int32)
    mesh.polygons.foreach_get("loop_total", ptot)
    l_n = _np.repeat(wpnorms, ptot, axis=0)
    axis = _np.argmax(_np.abs(l_n), axis=1)
    pos_sign = l_n[_np.arange(n_loops), axis] >= 0.0

    lw = wco[loop_vi]
    u = _np.empty(n_loops, dtype=_np.float32)
    v = _np.empty(n_loops, dtype=_np.float32)

    m0 = axis == 0  # ±X faces: +X -> (+Y, +Z), -X -> (-Y, +Z)
    u[m0] = _np.where(pos_sign[m0], lw[m0, 1], -lw[m0, 1])
    v[m0] = lw[m0, 2]

    m1 = axis == 1  # ±Y faces: +Y -> (-X, +Z), -Y -> (+X, +Z)
    u[m1] = _np.where(pos_sign[m1], -lw[m1, 0], lw[m1, 0])
    v[m1] = lw[m1, 2]

    m2 = axis == 2  # ±Z faces: +Z -> (+X, +Y), -Z -> (+X, -Y)
    u[m2] = lw[m2, 0]
    v[m2] = _np.where(pos_sign[m2], lw[m2, 1], -lw[m2, 1])

    existing = mesh.uv_layers.get(uv_name)
    if existing is not None:
        mesh.uv_layers.remove(existing)
    uv_layer = mesh.uv_layers.new(name=uv_name)
    uv_layer.data.foreach_set("uv", _np.stack([u, v], axis=1).astype(_np.float32).ravel())
    return uv_layer.name


def _make_seamless_tile_image(raw_img, target_res, pad_px, name, colorspace, is_normal=False):
    """Cross-fade an oversized (target_res + pad_px) baked tile into a seamless target_res^2 image."""
    import numpy as _np
    raw_res = target_res + pad_px
    buf = _np.empty(raw_res * raw_res * 4, dtype=_np.float32)
    raw_img.pixels.foreach_get(buf)
    arr = buf.reshape(raw_res, raw_res, 4)

    if is_normal:
        arr[..., :3] = arr[..., :3] * 2.0 - 1.0

    m = pad_px
    ramp = (0.5 - 0.5 * _np.cos(_np.pi * (_np.arange(m, dtype=_np.float32) + 0.5) / float(m)))
    wx = ramp[None, :, None]
    wy = ramp[:, None, None]

    out_x = arr[:, :target_res, :].copy()
    out_x[:, :m, :] = arr[:, target_res:target_res + m, :] * (1.0 - wx) + arr[:, :m, :] * wx

    out = out_x[:target_res, :, :].copy()
    out[:m, :, :] = out_x[target_res:target_res + m, :, :] * (1.0 - wy) + out_x[:m, :, :] * wy

    if is_normal:
        nrm = out[..., :3]
        nlen = _np.maximum(_np.linalg.norm(nrm, axis=-1, keepdims=True), 1e-6)
        out[..., :3] = _np.clip((nrm / nlen) * 0.5 + 0.5, 0.0, 1.0)
        std_xy = float(_np.std(out[..., :2]))
    else:
        out[..., :3] = _np.clip(out[..., :3], 0.0, 1.0)
        std_xy = float(_np.std(out[..., :3]))
    out[..., 3] = 1.0

    mean_val = float(_np.mean(out[..., 0]))
    final_img = bpy.data.images.new(name, width=target_res, height=target_res, alpha=False, float_buffer=False)
    final_img.colorspace_settings.name = colorspace
    final_img.pixels.foreach_set(out.astype(_np.float32).ravel())
    final_img.pack()
    return final_img, std_xy, mean_val


def _bake_quad_channel(quad_obj, mat_copy, raw_res, channel):
    """Bake one channel ('BASE_COLOR', 'ROUGHNESS', or 'NORMAL') on a single-material temporary quad."""
    tree = mat_copy.node_tree
    bsdf = next((n for n in tree.nodes if n.type == "BSDF_PRINCIPLED"), None)
    output = next((n for n in tree.nodes if n.type == "OUTPUT_MATERIAL" and n.is_active_output), None)
    if not bsdf or not output:
        return None
    colorspace = "sRGB" if channel == "BASE_COLOR" else "Non-Color"
    raw_img = bpy.data.images.new(
        f"__tile_raw_{channel}_{mat_copy.name}",
        width=raw_res,
        height=raw_res,
        alpha=False,
        float_buffer=False,
    )
    raw_img.colorspace_settings.name = colorspace
    target = tree.nodes.new("ShaderNodeTexImage")
    target.image = raw_img
    for existing in tree.nodes:
        existing.select = False
    target.select = True
    tree.nodes.active = target

    surface = output.inputs["Surface"]
    orig_sources = [lk.from_socket for lk in surface.links]
    extra_nodes = []
    try:
        if channel in {"BASE_COLOR", "ROUGHNESS"}:
            emission = tree.nodes.new("ShaderNodeEmission")
            extra_nodes.append(emission)
            src_inp = bsdf.inputs.get("Base Color" if channel == "BASE_COLOR" else "Roughness")
            if src_inp is not None and src_inp.is_linked:
                tree.links.new(src_inp.links[0].from_socket, emission.inputs["Color"])
            elif src_inp is not None:
                if channel == "BASE_COLOR":
                    emission.inputs["Color"].default_value = src_inp.default_value
                else:
                    rv = float(src_inp.default_value)
                    emission.inputs["Color"].default_value = (rv, rv, rv, 1.0)
            for lk in list(surface.links):
                tree.links.remove(lk)
            tree.links.new(emission.outputs[0], surface)
            bpy.ops.object.select_all(action="DESELECT")
            quad_obj.select_set(True)
            bpy.context.view_layer.objects.active = quad_obj
            bpy.ops.object.bake(type="EMIT", use_clear=True, margin=0)
        else:
            bpy.ops.object.select_all(action="DESELECT")
            quad_obj.select_set(True)
            bpy.context.view_layer.objects.active = quad_obj
            bpy.ops.object.bake(type="NORMAL", use_clear=True, margin=0)
    finally:
        for nd in extra_nodes:
            try:
                tree.nodes.remove(nd)
            except Exception:
                pass
        for lk in list(surface.links):
            tree.links.remove(lk)
        for src in orig_sources:
            tree.links.new(src, surface)
        try:
            tree.nodes.remove(target)
        except Exception:
            pass
    return raw_img


def _build_temp_bake_quad(scene, mat_copy, span_u, span_v, center, horizontal):
    """Create a 1-quad mesh aligned either to XY (+Z normal) or XZ (-Y normal) with right-handed UVs."""
    hu = span_u * 0.5
    hv = span_v * 0.5
    if horizontal:
        verts = [(-hu, -hv, 0.0), (hu, -hv, 0.0), (hu, hv, 0.0), (-hu, hv, 0.0)]
    else:
        verts = [(-hu, 0.0, -hv), (hu, 0.0, -hv), (hu, 0.0, hv), (-hu, 0.0, hv)]
    mesh = bpy.data.meshes.new(f"__tile_quad_{mat_copy.name}")
    mesh.from_pydata(verts, [], [(0, 1, 2, 3)])
    uv_layer = mesh.uv_layers.new(name="UVMap")
    uv_layer.data.foreach_set("uv", [0.0, 0.0, 1.0, 0.0, 1.0, 1.0, 0.0, 1.0])
    mesh.uv_layers.active = uv_layer
    uv_layer.active_render = True
    mesh.materials.append(mat_copy)
    obj = bpy.data.objects.new(f"__tile_quad_{mat_copy.name}", mesh)
    obj.location = center
    scene.collection.objects.link(obj)
    obj.hide_render = False
    bpy.context.view_layer.update()
    return obj, mesh


def _is_1d_striped(img, res):
    """Detect accidental 1D striping when a shader samples X,Y on a pure-XZ quad."""
    import numpy as _np
    buf = _np.empty(res * res * 4, dtype=_np.float32)
    img.pixels.foreach_get(buf)
    rgb = buf.reshape(res, res, 4)[..., :3]
    col_mean = rgb.mean(axis=0)  # variation along U (X)
    row_mean = rgb.mean(axis=1)  # variation along V (Z)
    std_u = float(_np.std(col_mean))
    std_v = float(_np.std(row_mean))
    return (std_v < 0.0025 and std_u > 0.012) or (std_u < 0.0025 and std_v > 0.012)


def _bake_tileable_pbr_material(scene, mat, info, rep_objs, target_res):
    """Route A: Bake seamless world-scale 3-channel PBR tiles (Albedo + Normal + Roughness) for a
    procedural material and wire them onto mat via CodexWorldBoxUV + Mapping(1/tile_u, 1/tile_v)."""
    import numpy as _np
    tree = getattr(mat, "node_tree", None)
    if not tree:
        return False
    bsdf = next((n for n in tree.nodes if n.type == "BSDF_PRINCIPLED"), None)
    if bsdf is None:
        return False

    # Pick dominant surface plane purely from geometry of meshes using this material.
    up_samples = []
    centers = []
    extents = []
    for o in rep_objs[:16]:
        if o.type != "MESH" or not o.data or len(o.data.polygons) == 0:
            continue
        pnorms = _np.empty(len(o.data.polygons) * 3, dtype=_np.float32)
        o.data.polygons.foreach_get("normal", pnorms)
        pnorms = pnorms.reshape(-1, 3)
        mw = _np.array([[float(v) for v in row] for row in o.matrix_world], dtype=_np.float32)
        try:
            wpn = pnorms @ _np.linalg.inv(mw[:3, :3]).T
            wlen = _np.maximum(_np.linalg.norm(wpn, axis=1, keepdims=True), 1e-6)
            wpn /= wlen
            up_samples.append(float((_np.abs(wpn[:, 2]) > 0.65).mean()))
        except Exception:
            pass
        c = o.matrix_world @ (sum((Vector(v) for v in o.bound_box), Vector()) / 8.0)
        centers.append(c)
        extents.append(max(abs(float(o.dimensions.x)), abs(float(o.dimensions.y)), abs(float(o.dimensions.z))))

    horizontal = (sum(up_samples) / len(up_samples)) > 0.65 if up_samples else True
    rep_center = (sum(centers, Vector()) / len(centers)) if centers else Vector((0.0, 0.0, 0.0))

    tile_u = info["tile_u"]
    tile_v = info["tile_v"]
    if info["uses_generated_only"] and extents:
        med_ext = sorted(extents)[len(extents) // 2]
        tile_m = max(2.5, min(10.0, med_ext * 0.5))
        tile_u = tile_m
        tile_v = tile_m

    pad_px = max(16, int(round(target_res * 0.16)))
    raw_res = target_res + pad_px
    scale_ratio = raw_res / float(target_res)
    span_u = tile_u * scale_ratio
    span_v = tile_v * scale_ratio

    mat_copy = mat.copy()
    quad_obj = None
    quad_mesh = None
    albedo_img = None
    normal_img = None
    rough_img = None
    rough_const = None
    try:
        quad_obj, quad_mesh = _build_temp_bake_quad(scene, mat_copy, span_u, span_v, rep_center, horizontal)

        if info["needs_base_color"]:
            raw_bc = _bake_quad_channel(quad_obj, mat_copy, raw_res, "BASE_COLOR")
            if raw_bc is not None:
                # Auto-retry orthogonal plane if shader only varies in X,Y on a vertical XZ quad.
                if (not horizontal) and _is_1d_striped(raw_bc, raw_res):
                    bpy.data.images.remove(raw_bc)
                    bpy.data.objects.remove(quad_obj, do_unlink=True)
                    bpy.data.meshes.remove(quad_mesh, do_unlink=True)
                    horizontal = True
                    quad_obj, quad_mesh = _build_temp_bake_quad(scene, mat_copy, span_u, span_v, rep_center, True)
                    raw_bc = _bake_quad_channel(quad_obj, mat_copy, raw_res, "BASE_COLOR")
                if raw_bc is not None:
                    albedo_img, _std_c, _mean_c = _make_seamless_tile_image(
                        raw_bc, target_res, pad_px, f"{mat.name} tile baseColor", "sRGB", is_normal=False
                    )
                    bpy.data.images.remove(raw_bc)

        if info["needs_normal"]:
            raw_n = _bake_quad_channel(quad_obj, mat_copy, raw_res, "NORMAL")
            if raw_n is not None:
                cand_n, std_n, _mean_n = _make_seamless_tile_image(
                    raw_n, target_res, pad_px, f"{mat.name} tile normal", "Non-Color", is_normal=True
                )
                bpy.data.images.remove(raw_n)
                if std_n > 0.0025:
                    normal_img = cand_n
                else:
                    bpy.data.images.remove(cand_n)

        if info["needs_roughness"]:
            raw_r = _bake_quad_channel(quad_obj, mat_copy, raw_res, "ROUGHNESS")
            if raw_r is not None:
                cand_r, std_r, mean_r = _make_seamless_tile_image(
                    raw_r, target_res, pad_px, f"{mat.name} tile roughness", "Non-Color", is_normal=False
                )
                bpy.data.images.remove(raw_r)
                if std_r > 0.003:
                    rough_img = cand_r
                else:
                    rough_const = max(0.04, min(1.0, mean_r))
                    bpy.data.images.remove(cand_r)
    finally:
        if quad_obj is not None:
            try:
                bpy.data.objects.remove(quad_obj, do_unlink=True)
            except Exception:
                pass
        if quad_mesh is not None:
            try:
                bpy.data.meshes.remove(quad_mesh, do_unlink=True)
            except Exception:
                pass
        try:
            bpy.data.materials.remove(mat_copy, do_unlink=True)
        except Exception:
            pass

    if albedo_img is None and normal_img is None and rough_img is None and rough_const is None:
        return False

    uv_node = tree.nodes.new("ShaderNodeUVMap")
    uv_node.uv_map = "CodexWorldBoxUV"
    mapping = tree.nodes.new("ShaderNodeMapping")
    mapping.vector_type = "POINT"
    mapping.inputs["Scale"].default_value = (1.0 / tile_u, 1.0 / tile_v, 1.0)
    tree.links.new(uv_node.outputs["UV"], mapping.inputs["Vector"])

    if albedo_img is not None:
        tex_bc = tree.nodes.new("ShaderNodeTexImage")
        tex_bc.image = albedo_img
        tex_bc.extension = "REPEAT"
        tree.links.new(mapping.outputs["Vector"], tex_bc.inputs["Vector"])
        bc_inp = bsdf.inputs.get("Base Color")
        if bc_inp is not None:
            for lk in list(bc_inp.links):
                tree.links.remove(lk)
            tree.links.new(tex_bc.outputs["Color"], bc_inp)
        _apply_translucent_sheen_if_needed(tree, bsdf, tex_bc.outputs["Color"])

    if normal_img is not None:
        tex_n = tree.nodes.new("ShaderNodeTexImage")
        tex_n.image = normal_img
        tex_n.extension = "REPEAT"
        tree.links.new(mapping.outputs["Vector"], tex_n.inputs["Vector"])
        nmap = tree.nodes.new("ShaderNodeNormalMap")
        nmap.space = "TANGENT"
        nmap.inputs["Strength"].default_value = 1.0
        tree.links.new(tex_n.outputs["Color"], nmap.inputs["Color"])
        n_inp = bsdf.inputs.get("Normal")
        if n_inp is not None:
            for lk in list(n_inp.links):
                tree.links.remove(lk)
            tree.links.new(nmap.outputs["Normal"], n_inp)
    else:
        _unlink_non_normal_map_bumps(tree)

    r_inp = bsdf.inputs.get("Roughness")
    if r_inp is not None:
        if rough_img is not None:
            tex_r = tree.nodes.new("ShaderNodeTexImage")
            tex_r.image = rough_img
            tex_r.extension = "REPEAT"
            tree.links.new(mapping.outputs["Vector"], tex_r.inputs["Vector"])
            for lk in list(r_inp.links):
                tree.links.remove(lk)
            tree.links.new(tex_r.outputs["Color"], r_inp)
        elif rough_const is not None:
            for lk in list(r_inp.links):
                tree.links.remove(lk)
            r_inp.default_value = rough_const

    return True


def _wire_vertex_ao_multiplier(mat, attr_name="CodexContactAO"):
    """Multiply Principled Base Color by a baked Contact AO vertex color attribute (exported as glTF COLOR_0)."""
    tree = getattr(mat, "node_tree", None)
    if not tree:
        return
    bsdf = next((n for n in tree.nodes if n.type == "BSDF_PRINCIPLED"), None)
    if bsdf is None:
        return
    bc_inp = bsdf.inputs.get("Base Color")
    if bc_inp is None or not bc_inp.is_linked:
        return
    # Avoid double-wiring if already multiplied by vertex color.
    if bc_inp.links[0].from_node.type in {"MIX", "MIX_RGB"} and bc_inp.links[0].from_node.label == "CodexContactAOMul":
        return
    orig_src = bc_inp.links[0].from_socket
    vc = tree.nodes.new("ShaderNodeVertexColor")
    vc.layer_name = attr_name
    mul = tree.nodes.new("ShaderNodeMixRGB")
    mul.label = "CodexContactAOMul"
    mul.blend_type = "MULTIPLY"
    mul.inputs["Fac"].default_value = 1.0
    tree.links.new(orig_src, mul.inputs["Color1"])
    tree.links.new(vc.outputs["Color"], mul.inputs["Color2"])
    for lk in list(bc_inp.links):
        tree.links.remove(lk)
    tree.links.new(mul.outputs["Color"], bc_inp)


def _ensure_white_vertex_color(mesh, attr_name="CodexContactAO"):
    """Initialize a neutral white linear vertex color layer so meshes skipped from AO stay unattenuated."""
    import numpy as _np
    attr = mesh.color_attributes.get(attr_name)
    if attr is None or attr.domain != "POINT" or attr.data_type != "FLOAT_COLOR":
        if attr is not None:
            mesh.color_attributes.remove(attr)
        attr = mesh.color_attributes.new(name=attr_name, type="FLOAT_COLOR", domain="POINT")
    n = len(attr.data)
    if n > 0:
        attr.data.foreach_set("color", _np.ones(n * 4, dtype=_np.float32))
    return attr


def _bake_vertex_contact_ao(scene, tileable_mats_to_objs, ao_occluder_ptrs, visibility, max_seconds=4.2):
    """Fast C++ BVHTree dual-scale hemisphere Sky Occlusion (near 3m crevices + macro 22m
    spatial sky blocking) into linear FLOAT_COLOR POINT vertex colors (CodexContactAO -> glTF COLOR_0)
    for solid Route A tiled meshes. Runs in ~1.5-4s with a strict per-object time guard."""
    import time as _t
    import numpy as _np
    from mathutils.bvhtree import BVHTree

    t0 = _t.monotonic()
    attr_name = "CodexContactAO"

    # Bake dual-scale Sky Occlusion on all solid non-huge Route A meshes (skip giant terrain sheets > 16k polys).
    candidate_mats = []
    batch_objs = []
    skipped_objs = []
    seen_obj_ptrs = set()
    for mat, objs in tileable_mats_to_objs:
        mat_has_baked = False
        for o in objs:
            if o.as_pointer() in seen_obj_ptrs:
                continue
            n_verts = len(o.data.vertices) if o.data else 0
            n_polys = len(o.data.polygons) if o.data else 0
            if n_verts == 0 or n_polys == 0:
                continue
            if n_verts <= 12000 and n_polys <= 16000:
                seen_obj_ptrs.add(o.as_pointer())
                batch_objs.append(o)
                mat_has_baked = True
            else:
                seen_obj_ptrs.add(o.as_pointer())
                skipped_objs.append(o)
        if mat_has_baked:
            candidate_mats.append(mat)

    if not batch_objs or not candidate_mats:
        return

    # Build a single merged world-space BVHTree across all solid occluders (<= 16k polys each).
    occluder_objs = []
    occ_ptrs = set()
    for o in batch_objs:
        if o.as_pointer() not in occ_ptrs:
            occ_ptrs.add(o.as_pointer())
            occluder_objs.append(o)
    for o, hidden in visibility:
        if (
            not hidden
            and o.type == "MESH"
            and o.data
            and o.as_pointer() in ao_occluder_ptrs
            and o.as_pointer() not in occ_ptrs
            and 0 < len(o.data.polygons) <= 16000
        ):
            occ_ptrs.add(o.as_pointer())
            occluder_objs.append(o)

    all_verts = []
    all_polys = []
    v_offset = 0
    for o in occluder_objs:
        me = o.data
        nv = len(me.vertices)
        if nv == 0:
            continue
        mw = o.matrix_world
        all_verts.extend((mw @ v.co for v in me.vertices))
        for p in me.polygons:
            all_polys.append(tuple(vi + v_offset for vi in p.vertices))
        v_offset += nv
    if not all_verts or not all_polys:
        return

    try:
        bvh = BVHTree.FromPolygons(all_verts, all_polys)
    except Exception:
        return

    # Ensure skipped objects have neutral white fallback so shared materials never read black.
    for o in skipped_objs:
        if o.data:
            _ensure_white_vertex_color(o.data, attr_name)

    # Dual-scale hemisphere sampling:
    # - 6 near-field rays (3.2m) for crisp overhangs, arches, corbels, and corner crevices.
    # - 4 macro rays (22.0m) for courtyard/inter-wall/ceiling sky blocking.
    near_dirs = (
        (0.0, 0.0, 1.0),
        (0.82, 0.0, 0.57),
        (-0.82, 0.0, 0.57),
        (0.0, 0.82, 0.57),
        (0.0, -0.82, 0.57),
        (0.58, 0.58, 0.57),
    )
    far_dirs = (
        (0.0, 0.0, 1.0),
        (0.60, 0.0, 0.80),
        (-0.60, 0.0, 0.80),
        (0.0, 0.60, 0.80),
    )
    rc = bvh.ray_cast
    near_dist = 3.2
    inv_near = 1.0 / near_dist
    far_dist = 22.0
    inv_far = 1.0 / far_dist
    baked_any = False

    for o in batch_objs:
        if not o.data:
            continue
        if o.data.users > 1:
            _preserve_object_material_slots_on_copy(o)
        me = o.data
        nv = len(me.vertices)
        if nv == 0:
            continue
        if (_t.monotonic() - t0) > max_seconds:
            _ensure_white_vertex_color(me, attr_name)
            continue
        mw = o.matrix_world
        nmat = mw.to_3x3().inverted_safe().transposed()
        ao_vals = _np.ones(nv, dtype=_np.float32)
        for i, v in enumerate(me.vertices):
            wp = mw @ v.co
            wn = (nmat @ v.normal).normalized()
            if wn.length_squared < 1e-6:
                continue
            ref = Vector((0.0, 0.0, 1.0)) if abs(wn.z) < 0.9 else Vector((1.0, 0.0, 0.0))
            t1v = wn.cross(ref).normalized()
            t2v = wn.cross(t1v)
            orig = wp + wn * 0.08
            occ_near = 0.0
            for dx, dy, dz in near_dirs:
                d = t1v * dx + t2v * dy + wn * dz
                hit = rc(orig, d, near_dist)
                if hit[0] is not None:
                    occ_near += 1.0 - (hit[3] * inv_near) * 0.50
            occ_far = 0.0
            for dx, dy, dz in far_dirs:
                d = t1v * dx + t2v * dy + wn * dz
                hit = rc(orig, d, far_dist)
                if hit[0] is not None:
                    occ_far += 1.0 - (hit[3] * inv_far) * 0.45
            vis_near = max(0.0, 1.0 - occ_near / 6.0)
            vis_far = max(0.0, 1.0 - occ_far / 4.0)
            sky_vis = 0.58 * vis_near + 0.42 * vis_far
            ao = 0.18 + 0.82 * (sky_vis ** 1.15)
            ao_vals[i] = max(0.18, min(1.0, ao))
        attr = _ensure_white_vertex_color(me, attr_name)
        rgba = _np.ones((nv, 4), dtype=_np.float32)
        rgba[:, 0] = ao_vals
        rgba[:, 1] = ao_vals
        rgba[:, 2] = ao_vals
        attr.data.foreach_set("color", rgba.ravel())
        baked_any = True

    if baked_any:
        for mat in candidate_mats:
            _wire_vertex_ao_multiplier(mat, attr_name)


def _bake_object_pbr_channels(obj, resolution, uv_name, info_by_mat, alpha=False, bake_ao=False):
    """Route B: Unique UV 3-channel PBR bake (Base Color [+ Contact AO], Normal, Roughness) on one mesh."""
    import numpy as _np
    need_bc = any(info_by_mat.get(sl.material.name, {}).get("needs_base_color") for sl in obj.material_slots if sl.material)
    need_n = any(info_by_mat.get(sl.material.name, {}).get("needs_normal") for sl in obj.material_slots if sl.material)
    need_r = any(info_by_mat.get(sl.material.name, {}).get("needs_roughness") for sl in obj.material_slots if sl.material)
    if not (need_bc or need_n or need_r):
        return False

    slot_records = []
    for slot in obj.material_slots:
        mat = slot.material
        tree = getattr(mat, "node_tree", None) if mat else None
        if not tree:
            continue
        bsdf = next((n for n in tree.nodes if n.type == "BSDF_PRINCIPLED"), None)
        output = next((n for n in tree.nodes if n.type == "OUTPUT_MATERIAL" and n.is_active_output), None)
        if not bsdf or not output:
            continue
        slot_records.append((mat, tree, bsdf, output, info_by_mat.get(mat.name, {})))
    if not slot_records:
        return False

    def _run_bake_pass(channel, img_name, colorspace):
        img = bpy.data.images.new(img_name, width=resolution, height=resolution, alpha=alpha, float_buffer=False)
        img.colorspace_settings.name = colorspace
        targets = []
        restores = []
        for mat, tree, bsdf, output, _info in slot_records:
            target = tree.nodes.new("ShaderNodeTexImage")
            target.image = img
            for existing in tree.nodes:
                existing.select = False
            target.select = True
            tree.nodes.active = target
            targets.append((tree, target))
            surface = output.inputs["Surface"]
            orig_sources = [lk.from_socket for lk in surface.links]
            extra_nodes = []
            if channel in {"BASE_COLOR", "ROUGHNESS"}:
                emission = tree.nodes.new("ShaderNodeEmission")
                extra_nodes.append(emission)
                if channel == "BASE_COLOR":
                    bc_inp = bsdf.inputs.get("Base Color")
                    if bake_ao:
                        ao = tree.nodes.new("ShaderNodeAmbientOcclusion")
                        ao.samples = 4
                        ao.only_local = False
                        ao.inputs["Distance"].default_value = 9.0
                        ao_map = tree.nodes.new("ShaderNodeMapRange")
                        ao_map.clamp = True
                        ao_map.inputs["From Min"].default_value = 0.0
                        ao_map.inputs["From Max"].default_value = 1.0
                        ao_map.inputs["To Min"].default_value = 0.36
                        ao_map.inputs["To Max"].default_value = 1.0
                        tree.links.new(ao.outputs["AO"], ao_map.inputs["Value"])
                        mul = tree.nodes.new("ShaderNodeMixRGB")
                        mul.blend_type = "MULTIPLY"
                        mul.inputs["Fac"].default_value = 1.0
                        if bc_inp is not None and bc_inp.is_linked:
                            tree.links.new(bc_inp.links[0].from_socket, mul.inputs["Color1"])
                        elif bc_inp is not None:
                            mul.inputs["Color1"].default_value = bc_inp.default_value
                        tree.links.new(ao_map.outputs["Result"], mul.inputs["Color2"])
                        tree.links.new(mul.outputs["Color"], emission.inputs["Color"])
                        extra_nodes.extend([ao, ao_map, mul])
                    else:
                        if bc_inp is not None and bc_inp.is_linked:
                            tree.links.new(bc_inp.links[0].from_socket, emission.inputs["Color"])
                        elif bc_inp is not None:
                            emission.inputs["Color"].default_value = bc_inp.default_value
                else:
                    r_inp = bsdf.inputs.get("Roughness")
                    if r_inp is not None and r_inp.is_linked:
                        tree.links.new(r_inp.links[0].from_socket, emission.inputs["Color"])
                    elif r_inp is not None:
                        rv = float(r_inp.default_value)
                        emission.inputs["Color"].default_value = (rv, rv, rv, 1.0)
                for lk in list(surface.links):
                    tree.links.remove(lk)
                tree.links.new(emission.outputs[0], surface)
            restores.append((tree, surface, orig_sources, extra_nodes))
        try:
            bpy.ops.object.select_all(action="DESELECT")
            obj.select_set(True)
            bpy.context.view_layer.objects.active = obj
            bake_type = "NORMAL" if channel == "NORMAL" else "EMIT"
            bpy.ops.object.bake(type=bake_type, use_clear=True, margin=8 if not alpha else 1)
        finally:
            for tree, surface, orig_sources, extra_nodes in restores:
                for nd in extra_nodes:
                    try:
                        tree.nodes.remove(nd)
                    except Exception:
                        pass
                for lk in list(surface.links):
                    tree.links.remove(lk)
                for src in orig_sources:
                    tree.links.new(src, surface)
            for tree, target in targets:
                try:
                    tree.nodes.remove(target)
                except Exception:
                    pass
        return img

    bc_img = _run_bake_pass("BASE_COLOR", f"{obj.name} preview baseColor", "sRGB") if need_bc else None
    n_img = _run_bake_pass("NORMAL", f"{obj.name} preview normal", "Non-Color") if need_n else None
    r_img = _run_bake_pass("ROUGHNESS", f"{obj.name} preview roughness", "Non-Color") if need_r else None

    # Discard flat normal / constant roughness maps to save GLB size.
    if n_img is not None:
        buf = _np.empty(resolution * resolution * 4, dtype=_np.float32)
        n_img.pixels.foreach_get(buf)
        if float(_np.std(buf.reshape(-1, 4)[:, :2])) <= 0.0025:
            bpy.data.images.remove(n_img)
            n_img = None
        else:
            n_img.pack()
    r_const = None
    if r_img is not None:
        buf = _np.empty(resolution * resolution * 4, dtype=_np.float32)
        r_img.pixels.foreach_get(buf)
        ch0 = buf.reshape(-1, 4)[:, 0]
        if float(_np.std(ch0)) <= 0.003:
            r_const = max(0.04, min(1.0, float(_np.mean(ch0))))
            bpy.data.images.remove(r_img)
            r_img = None
        else:
            r_img.pack()
    if bc_img is not None:
        bc_img.pack()

    for mat, tree, bsdf, _output, info in slot_records:
        uv_node = tree.nodes.new("ShaderNodeUVMap")
        uv_node.uv_map = uv_name
        if bc_img is not None and info.get("needs_base_color"):
            bc_inp = bsdf.inputs.get("Base Color")
            if bc_inp is not None and not _has_direct_color_texture(bc_inp):
                tex_bc = tree.nodes.new("ShaderNodeTexImage")
                tex_bc.image = bc_img
                tree.links.new(uv_node.outputs["UV"], tex_bc.inputs["Vector"])
                for lk in list(bc_inp.links):
                    tree.links.remove(lk)
                tree.links.new(tex_bc.outputs["Color"], bc_inp)
                _apply_translucent_sheen_if_needed(tree, bsdf, tex_bc.outputs["Color"])
        if n_img is not None and info.get("needs_normal"):
            n_inp = bsdf.inputs.get("Normal")
            if n_inp is not None:
                tex_n = tree.nodes.new("ShaderNodeTexImage")
                tex_n.image = n_img
                tree.links.new(uv_node.outputs["UV"], tex_n.inputs["Vector"])
                nmap = tree.nodes.new("ShaderNodeNormalMap")
                nmap.space = "TANGENT"
                nmap.inputs["Strength"].default_value = 1.0
                tree.links.new(tex_n.outputs["Color"], nmap.inputs["Color"])
                for lk in list(n_inp.links):
                    tree.links.remove(lk)
                tree.links.new(nmap.outputs["Normal"], n_inp)
        else:
            _unlink_non_normal_map_bumps(tree)
        if info.get("needs_roughness"):
            r_inp = bsdf.inputs.get("Roughness")
            if r_inp is not None:
                if r_img is not None:
                    tex_r = tree.nodes.new("ShaderNodeTexImage")
                    tex_r.image = r_img
                    tree.links.new(uv_node.outputs["UV"], tex_r.inputs["Vector"])
                    for lk in list(r_inp.links):
                        tree.links.remove(lk)
                    tree.links.new(tex_r.outputs["Color"], r_inp)
                elif r_const is not None:
                    for lk in list(r_inp.links):
                        tree.links.remove(lk)
                    r_inp.default_value = r_const
    return True


def _bake_swatch_mean_rgb(obj, mat):
    """Bake a tiny 64x64 EMIT Base Color swatch and return exact linear mean RGBA."""
    tree = getattr(mat, "node_tree", None)
    if not tree:
        return None
    bsdf = next((n for n in tree.nodes if n.type == "BSDF_PRINCIPLED"), None)
    output = next((n for n in tree.nodes if n.type == "OUTPUT_MATERIAL" and n.is_active_output), None)
    if not bsdf or not output:
        return None
    img = bpy.data.images.new(f"__swatch_{mat.name}", width=64, height=64, alpha=True, float_buffer=False)
    img.colorspace_settings.name = "sRGB"
    target = tree.nodes.new("ShaderNodeTexImage")
    target.image = img
    for existing in tree.nodes:
        existing.select = False
    target.select = True
    tree.nodes.active = target
    surface = output.inputs["Surface"]
    orig_sources = [lk.from_socket for lk in surface.links]
    emission = tree.nodes.new("ShaderNodeEmission")
    bc_inp = bsdf.inputs.get("Base Color")
    if bc_inp is not None and bc_inp.is_linked:
        tree.links.new(bc_inp.links[0].from_socket, emission.inputs["Color"])
    elif bc_inp is not None:
        emission.inputs["Color"].default_value = bc_inp.default_value
    for lk in list(surface.links):
        tree.links.remove(lk)
    tree.links.new(emission.outputs[0], surface)
    try:
        bpy.ops.object.select_all(action="DESELECT")
        obj.select_set(True)
        bpy.context.view_layer.objects.active = obj
        bpy.ops.object.bake(type="EMIT", use_clear=True, margin=1)
        px = array("f", [0.0]) * (64 * 64 * 4)
        img.pixels.foreach_get(px)
        rs = gs = bs = 0.0
        cnt = 0
        for i in range(0, len(px), 4):
            if px[i + 3] > 0.5:
                r_s, g_s, b_s = px[i], px[i + 1], px[i + 2]
                r_l = r_s / 12.92 if r_s <= 0.04045 else ((r_s + 0.055) / 1.055) ** 2.4
                g_l = g_s / 12.92 if g_s <= 0.04045 else ((g_s + 0.055) / 1.055) ** 2.4
                b_l = b_s / 12.92 if b_s <= 0.04045 else ((b_s + 0.055) / 1.055) ** 2.4
                rs += r_l
                gs += g_l
                bs += b_l
                cnt += 1
        if cnt > 0:
            return (
                max(0.0, min(1.0, rs / cnt)),
                max(0.0, min(1.0, gs / cnt)),
                max(0.0, min(1.0, bs / cnt)),
                1.0,
            )
    finally:
        tree.nodes.remove(emission)
        for lk in list(surface.links):
            tree.links.remove(lk)
        for src in orig_sources:
            tree.links.new(src, surface)
        tree.nodes.remove(target)
        bpy.data.images.remove(img)
    return None


def bake_fast_appearance_preview_materials(scene):
    """Universal, physics- and texel-density-driven 3-channel PBR preview bake (Base Color + Normal + Roughness):
    - Route A (Seamless World-Scale Tileable PBR + Contact Vertex AO): automatically selected for
      procedural spatial materials shared across >=2 meshes OR whose unique 1024px texel density < 32 px/m
      (unless Base Color depends on 3D surface orientation/per-object attributes or local UV only).
    - Route B (Unique UV 3-Channel PBR + Contact AO): selected for remaining single/orientation-blended meshes.
    - Tier 2 Fallback: exact 64x64 Cycles swatch mean RGB for scatter prototypes and any unbaked materials."""
    import time as _bake_time
    t_start = _bake_time.monotonic()
    MAX_TOTAL_BAKE_SECONDS = 34.0
    MAX_ROUTE_A_MATERIALS = 14
    MAX_ROUTE_B_OBJECTS = 16
    SWATCH_BUDGET_SECONDS = 4.5

    # Materialize ALL OBJECT-linked material slot overrides onto unique DATA slots up front so
    # glTF export never reverts active iteration materials back to stale DATA slots.
    for o in list(scene.objects):
        if o.type == "MESH" and not o.hide_render and o.data and any(sl.link == "OBJECT" for sl in o.material_slots):
            _preserve_object_material_slots_on_copy(o)

    # Identify collection-instance prototypes so tiny instanced foliage/scatter stays in the fast swatch tier.
    instanced_proto_ptrs = set()
    for o in scene.objects:
        if o.type == "EMPTY" and o.instance_type == "COLLECTION" and o.instance_collection is not None:
            for proto in o.instance_collection.all_objects:
                if proto.type == "MESH":
                    instanced_proto_ptrs.add(proto.as_pointer())

    cam_loc = scene.camera.matrix_world.translation.copy() if scene.camera else Vector((0.0, 0.0, 0.0))
    mat_info_cache = {}
    mat_users = {}  # mat.name -> list of (prominence, area, dist, unique_px_per_m, obj)
    all_mesh_entries = []
    proto_candidates = []

    for o in list(scene.objects):
        if o.type != "MESH" or o.hide_render or not o.data or len(o.data.polygons) == 0:
            continue
        dims = sorted((abs(float(o.dimensions.x)), abs(float(o.dimensions.y)), abs(float(o.dimensions.z))), reverse=True)
        area = max(dims[0] * dims[1], 0.5 * (dims[0] * dims[1] + dims[1] * dims[2] + dims[0] * dims[2]), 1e-4)
        unique_px_per_m = 1024.0 / math.sqrt(area)
        center = o.matrix_world @ (sum((Vector(c) for c in o.bound_box), Vector()) / 8.0)
        dist = max(8.0, (center - cam_loc).length)
        dist_penalty = 0.08 if dist > 350.0 else 1.0
        prominence = (math.sqrt(area) / dist) * dist_penalty

        obj_needs_bake = False
        for slot in o.material_slots:
            mat = slot.material
            if not mat:
                continue
            info = mat_info_cache.get(mat.name)
            if info is None:
                info = _material_pbr_info(mat)
                mat_info_cache[mat.name] = info
            if info["needs_any"]:
                obj_needs_bake = True
                if o.as_pointer() not in instanced_proto_ptrs:
                    mat_users.setdefault(mat.name, []).append((prominence, area, dist, unique_px_per_m, o))
        if not obj_needs_bake:
            continue
        if o.as_pointer() in instanced_proto_ptrs:
            proto_candidates.append((prominence, area, dist, o))
        else:
            all_mesh_entries.append((prominence, area, dist, unique_px_per_m, o))

    if not all_mesh_entries and not proto_candidates:
        return {}

    # Purely mathematical Route A vs Route B partition (zero scene-role or object-name semantics).
    route_a_list = []  # (score, mat, info, unique_objs)
    route_a_mat_names = set()
    for mat_name, entries in mat_users.items():
        mat = bpy.data.materials.get(mat_name)
        info = mat_info_cache.get(mat_name)
        if not mat or not info or not info["needs_any"]:
            continue
        # Deduplicate objects per material
        seen = set()
        uniq_objs = []
        max_prom = 0.0
        min_density = 1e9
        for prom, _area, _dist, dens, o in sorted(entries, key=lambda x: -x[0]):
            if o.as_pointer() not in seen:
                seen.add(o.as_pointer())
                uniq_objs.append(o)
                max_prom = max(max_prom, prom)
                min_density = min(min_density, dens)
        # A material with orientation-blended Base Color stays on Route B only when it is a
        # localized non-brick surface (<= 4 meshes); high-count shared materials (>= 5 meshes) or
        # patterned masonry (TEX_BRICK) always benefit more from crisp world-scale tiling + 3D Contact AO.
        is_tileable = (
            info["has_procedural_pattern"]
            and not info["uses_local_uv_only"]
            and (
                not info["uses_orientation_or_object_in_base_color"]
                or info.get("has_brick")
                or len(uniq_objs) >= 5
            )
            and (len(uniq_objs) >= 2 or min_density < 32.0)
        )
        if is_tileable:
            score = max_prom * (1.0 + math.log2(max(1, len(uniq_objs))))
            route_a_list.append((score, mat, info, uniq_objs))
    route_a_list.sort(key=lambda item: -item[0])

    visibility = [(o, o.hide_render) for o in scene.objects if o.type in {"MESH", "CURVE", "SURFACE", "FONT", "VOLUME", "CURVES", "POINTCLOUD"}]
    ao_occluder_ptrs = {
        o.as_pointer() for o, hidden in visibility
        if not hidden and o.type == "MESH" and o.as_pointer() not in instanced_proto_ptrs
        and len(o.data.polygons) <= 60000
    }
    orig_engine = scene.render.engine
    orig_samples = scene.cycles.samples
    orig_denoise = scene.cycles.use_denoising
    orig_device = scene.cycles.device
    baked_means = {}
    baked_obj_ptrs = set()
    world_uv_mesh_ptrs = set()
    baked_route_a_pairs = []

    try:
        scene.render.engine = "CYCLES"
        scene.cycles.device = "CPU"
        scene.cycles.samples = 1
        scene.cycles.use_denoising = False
        scene.render.bake.margin = 8
        scene.render.bake.use_clear = True
        for o, _ in visibility:
            o.hide_render = True

        # --- Route A: Seamless World-Scale 3-Channel PBR Tile Bake ---
        for idx, (_score, mat, info, uniq_objs) in enumerate(route_a_list):
            if idx >= MAX_ROUTE_A_MATERIALS or (_bake_time.monotonic() - t_start) > 20.0:
                break
            target_res = 1024 if idx < 2 else 512
            try:
                ok = _bake_tileable_pbr_material(scene, mat, info, uniq_objs, target_res)
                if ok:
                    route_a_mat_names.add(mat.name)
                    baked_route_a_pairs.append((mat, uniq_objs))
                    for o in uniq_objs:
                        if o.data and o.data.as_pointer() not in world_uv_mesh_ptrs:
                            if o.data.users > 1:
                                _preserve_object_material_slots_on_copy(o)
                            _create_world_box_uv(o, "CodexWorldBoxUV")
                            world_uv_mesh_ptrs.add(o.data.as_pointer())
            except Exception:
                pass

        # --- Route A Contact Vertex AO (fast C++ BVHTree, strict 3.8s guard) ---
        if baked_route_a_pairs and (_bake_time.monotonic() - t_start) < 25.0:
            _bake_vertex_contact_ao(scene, baked_route_a_pairs, ao_occluder_ptrs, visibility, max_seconds=3.8)

        # --- Route B: Unique UV 3-Channel PBR Bake (+ Contact AO) ---
        route_b_candidates = []
        for prom, area, dist, _dens, o in all_mesh_entries:
            has_remaining = any(
                sl.material
                and sl.material.name not in route_a_mat_names
                and mat_info_cache.get(sl.material.name, {}).get("needs_any")
                for sl in o.material_slots
            )
            if has_remaining:
                route_b_candidates.append((prom, area, dist, o))
            else:
                baked_obj_ptrs.add(o.as_pointer())
        route_b_candidates.sort(key=lambda item: -item[0])

        for idx, (_prom, area, dist, obj) in enumerate(route_b_candidates):
            if idx >= MAX_ROUTE_B_OBJECTS or (_bake_time.monotonic() - t_start) > MAX_TOTAL_BAKE_SECONDS:
                break
            if area > 400.0 and dist < 350.0:
                resolution = 512
            else:
                resolution = 256
            use_ao = (dist < 360.0 and len(obj.data.polygons) <= 60000)
            _preserve_object_material_slots_on_copy(obj)
            local_info_by_mat = {}
            for slot in obj.material_slots:
                m = slot.material
                if m and m.name not in route_a_mat_names and mat_info_cache.get(m.name, {}).get("needs_any"):
                    orig_info = mat_info_cache[m.name]
                    m_copy = m.copy()
                    slot.material = m_copy
                    local_info_by_mat[m_copy.name] = orig_info
            uv_name = _create_preview_bake_uv(obj)
            if not uv_name or not local_info_by_mat:
                continue
            if use_ao:
                for o, _ in visibility:
                    o.hide_render = (o.as_pointer() not in ao_occluder_ptrs and o.as_pointer() != obj.as_pointer())
            else:
                obj.hide_render = False
            try:
                if _bake_object_pbr_channels(obj, resolution, uv_name, local_info_by_mat, alpha=False, bake_ao=use_ao):
                    baked_obj_ptrs.add(obj.as_pointer())
            except Exception:
                pass
            finally:
                if use_ao:
                    for o, _ in visibility:
                        o.hide_render = True
                else:
                    obj.hide_render = True

        # --- Tier 2: Dedicated swatch budget for prototypes and any remaining unbaked materials ---
        t_swatch = _bake_time.monotonic()
        mat_rep = {}
        for _prom, _area, _dist, obj in [(p, a, d, o) for p, a, d, _, o in all_mesh_entries] + proto_candidates:
            if obj.as_pointer() in baked_obj_ptrs:
                continue
            for slot in obj.material_slots:
                mat = slot.material
                if mat and mat.name not in route_a_mat_names and _material_needs_preview_bake(mat) and mat.name not in mat_rep:
                    mat_rep[mat.name] = (obj, mat)
        for mat_name, (obj, mat) in mat_rep.items():
            if (_bake_time.monotonic() - t_swatch) > SWATCH_BUDGET_SECONDS:
                break
            tmp_data = obj.data.copy()
            tmp_obj = bpy.data.objects.new(f"__swatch_{obj.name}", tmp_data)
            tmp_obj.matrix_world = obj.matrix_world.copy()
            scene.collection.objects.link(tmp_obj)
            tmp_mat = mat.copy()
            tmp_data.materials.clear()
            tmp_data.materials.append(tmp_mat)
            if len(tmp_data.polygons) > 0:
                tmp_data.polygons.foreach_set("material_index", [0] * len(tmp_data.polygons))
            try:
                uv_name = _create_preview_bake_uv(tmp_obj)
                if uv_name:
                    bpy.context.view_layer.update()
                    tmp_obj.hide_render = False
                    rgba = _bake_swatch_mean_rgb(tmp_obj, tmp_mat)
                    if rgba is not None:
                        baked_means[mat_name] = rgba
            except Exception:
                pass
            finally:
                try:
                    bpy.data.objects.remove(tmp_obj, do_unlink=True)
                except Exception:
                    pass
                try:
                    bpy.data.meshes.remove(tmp_data, do_unlink=True)
                except Exception:
                    pass
                try:
                    bpy.data.materials.remove(tmp_mat, do_unlink=True)
                except Exception:
                    pass
    finally:
        for o, hidden in visibility:
            o.hide_render = hidden
        scene.render.engine = orig_engine
        scene.cycles.device = orig_device
        scene.cycles.samples = orig_samples
        scene.cycles.use_denoising = orig_denoise
    return baked_means


def flatten_procedural_preview_materials(baked_means=None):
    """Preserve representative colors for procedural Principled BSDF inputs during fast GLB preview export.
    Sockets directly fed by real sRGB/color TEX_IMAGE textures (including fast-baked textures) are left untouched;
    remaining procedural Base Colors use exact Cycles swatch means when available or static node resolution."""
    baked_means = baked_means or {}
    for mat in bpy.data.materials:
        tree = getattr(mat, "node_tree", None)
        if not tree:
            continue
        _unlink_non_normal_map_bumps(tree)
        for node in tree.nodes:
            if node.type != "BSDF_PRINCIPLED":
                continue
            bc_inp = node.inputs.get("Base Color")
            if bc_inp is not None and bc_inp.is_linked and not _has_direct_color_texture(bc_inp):
                rgba = baked_means.get(mat.name) or _resolve_procedural_rgba(bc_inp)
                if rgba is not None:
                    for lk in list(bc_inp.links):
                        tree.links.remove(lk)
                    bc_inp.default_value = rgba
                    _apply_translucent_sheen_if_needed(tree, node, rgba)
            for scalar_name, fallback in (("Roughness", 0.65), ("Metallic", 0.0)):
                s_inp = node.inputs.get(scalar_name)
                if s_inp is not None and s_inp.is_linked:
                    src = s_inp.links[0].from_node
                    if src.type not in {"TEX_IMAGE", "SEPARATE_COLOR"}:
                        for lk in list(s_inp.links):
                            tree.links.remove(lk)
                        s_inp.default_value = fallback


try:
    baked_preview_means = {}
    if fast_appearance_preview and not structural_preview:
        baked_preview_means = bake_fast_appearance_preview_materials(scene)
    expand_collection_instances(scene)
    structural_volume_objects = [
        obj.name for obj in scene.objects
        if not obj.hide_render and (volume_only(obj) or obj.type == "VOLUME")
    ]
    if structural_preview:
        environment_path = os.path.join(directory, "environment.exr")
        if os.path.exists(environment_path):
            os.unlink(environment_path)
        prepare_structural_preview(scene)
    elif fast_appearance_preview:
        flatten_procedural_preview_materials(baked_preview_means)
    world = scene.world
    background = None
    output = None
    if world and world.use_nodes:
        output = next((node for node in world.node_tree.nodes if node.type == "OUTPUT_WORLD" and node.is_active_output), None)
        background = upstream(output.inputs.get("Surface"), "BACKGROUND") if output else None
    color = list(background.inputs["Color"].default_value)[:3] if background else list(world.color) if world else [0, 0, 0]
    strength = float(background.inputs["Strength"].default_value) if background else 1.0
    environment_uri = None
    background_uri = None
    baked_panorama = False
    visible_disk = next((node for node in output.id_data.nodes
                         if node.type == "MAP_RANGE" and node.label == "Apparent solar disc"), None) if output else None
    effects = {} if (structural_preview or fast_appearance_preview) else effect_profile(scene, output, visible_disk)
    surface = output.inputs["Surface"] if output else None
    surface_node = surface.links[0].from_node if surface and surface.is_linked else None
    simple_background = surface_node and surface_node.type == "BACKGROUND" and not surface_node.inputs["Strength"].is_linked
    color_input = surface_node.inputs["Color"] if simple_background else None
    environment = color_input.links[0].from_node if color_input and color_input.is_linked else None
    if environment and environment.type == "TEX_ENVIRONMENT" and environment.image and not environment.inputs["Vector"].is_linked:
        settings = scene.render.image_settings
        original = (settings.file_format, settings.color_mode, settings.color_depth)
        try:
            settings.file_format, settings.color_mode, settings.color_depth = "OPEN_EXR", "RGB", "32"
            environment.image.save_render(filepath=os.path.join(directory, "environment.exr"), scene=scene)
            environment_uri = "environment.exr"
        finally:
            settings.file_format, settings.color_mode, settings.color_depth = original
    elif not structural_preview and surface_node and (not simple_background or color_input.is_linked):
        solar = effects.get("sun") if not fast_appearance_preview else None
        disk_socket = solar_disk_socket(visible_disk) if solar else None
        if disk_socket is not None:
            visible = next((node for node in output.id_data.nodes if node.type == "BACKGROUND" and node.label == "Visible sky"), None)
            gain = float(visible.inputs["Strength"].default_value) if visible else 1.0
            solar["radiance"] = [float(channel) * gain for channel in disk_socket.node.inputs[2].default_value[:3]]
            solar["inBackground"] = False
        background_uri = bake_world_backgrounds(scene, output, disk_socket, skip_background=fast_appearance_preview)
        environment_uri = "environment.exr"
        strength = 1.0
        baked_panorama = True
    for name, uri in (("environment.exr", environment_uri), ("background.exr", background_uri)):
        if not uri and os.path.exists(os.path.join(directory, name)):
            os.unlink(os.path.join(directory, name))
    appearance = {} if structural_preview else dict(preview_appearance)
    warnings = []
    postprocessing = {} if (structural_preview or fast_appearance_preview) else compositor_profile(scene, warnings, effects["issues"])
    if not structural_preview and not fast_appearance_preview and not appearance.get("planarReflection") and appearance.get("renderMode") != "pathtracing":
        receiver, candidates = planar_reflection_receiver(scene)
        if receiver:
            appearance["planarReflection"] = receiver
        elif len(candidates) > 1:
            effects["issues"].append({"object": ", ".join(candidates), "effect": "planar reflection", "status": "approximate",
                                      "target": "threejs", "reason": "Multiple receivers use environment reflection."})
    if appearance.get("planarReflection"):
        effects["issues"].append({"object": appearance["planarReflection"], "effect": "planar reflection", "status": "approximate",
                                  "target": "threejs", "reason": "Three.js uses a planar reflection capture."})
    camera = scene.camera
    camera_projection = camera.calc_matrix_camera(
        bpy.context.evaluated_depsgraph_get(), x=scene.render.resolution_x,
        y=scene.render.resolution_y, scale_x=scene.render.pixel_aspect_x,
        scale_y=scene.render.pixel_aspect_y) if camera else None
    if camera and not reference_camera_names:
        camera.name = "__CodexBlenderActiveCamera"
    baked_objects = bake_metadata.get("bakedObjects", [])
    lightmaps = bake_metadata.get("lightmaps", [])
    material_bakes = bake_metadata.get("materials", {"objects": 0, "textures": 0})
    if effects:
        for shared in material_bakes.get("sharedMeshes", []):
            effects["issues"].append({"object": shared["name"], "effect": "shared material bake", "status": "approximate",
                                      "reason": "Mesh-local textures are shared. Bump detail can vary from Blender on differently scaled instances."})
    baked_tints = bake_metadata.get("bakedTints", {})
    excluded = set()
    handled_volumes = {issue["object"] for issue in effects.get("issues", [])
                       if issue["status"] == "approximate" and issue["effect"] in {"fog", "volume material"}}
    vfx = {} if (structural_preview or fast_appearance_preview) else vfx_profile(scene, excluded, warnings, handled_volumes)
    if effects:
        vfx_volumes = {volume["name"] for volume in vfx["volumes"]}
        effects["issues"] = [issue for issue in effects["issues"] if not (
            issue["object"] in vfx_volumes and issue["effect"] in {"world volume", "fog", "volume material"})]
    profile = {
        "version": 1,
        "previewMode": "structural" if structural_preview else ("appearance_preview" if fast_appearance_preview else "final"),
        "colorManagement": {
            "viewTransform": scene.view_settings.view_transform,
            "look": scene.view_settings.look,
            "exposure": float(scene.view_settings.exposure),
            "gamma": float(scene.view_settings.gamma),
            "displayLut": display_lut(scene),
        },
        "render": {
            "resolutionX": scene.render.resolution_x,
            "resolutionY": scene.render.resolution_y,
            "filmTransparent": scene.render.film_transparent,
        },
        "camera": {
            "name": camera.name, "type": camera.data.type, "lens": float(camera.data.lens),
            "projectionMatrix": [float(camera_projection[row][column]) for column in range(4) for row in range(4)],
            "dof": {
                "enabled": bool(camera.data.dof.use_dof),
                "focusDistance": float((camera.matrix_world.translation - camera.data.dof.focus_object.matrix_world.translation).length)
                    if camera.data.dof.focus_object else float(camera.data.dof.focus_distance),
                "fStop": float(camera.data.dof.aperture_fstop),
                "blades": int(camera.data.dof.aperture_blades),
                "rotation": float(camera.data.dof.aperture_rotation),
                "ratio": float(camera.data.dof.aperture_ratio),
            },
        } if camera else None,
        "world": {
            "color": color, "strength": strength, "environmentUri": environment_uri,
            # Cycles' rendered panorama has its longitude origin a quarter turn from Three.js.
            "environmentRotationY": math.pi / 2 if baked_panorama else 0.0,
            "backgroundEnvironmentUri": background_uri,
        },
        "postprocessing": postprocessing,
        "vfx": vfx,
        "previewAppearance": {
            **appearance,
            **({"renderMode": "raster"} if lightmaps or appearance.get("planarReflection") or appearance.get("reflectionProbe") else {}),
        },
        **({"effects": effects} if effects else {}),
        **({"volumeObjects": structural_volume_objects} if structural_volume_objects else {}),
        "bakedObjects": baked_objects,
        "bake": {key: bake_metadata[key] for key in ("id", "sourceBlendSha256", "pipelineHash") if key in bake_metadata},
        "lightmaps": lightmaps,
        "bakedTints": baked_tints,
        "materials": material_bakes,
        "lights": [],
        "warnings": [
            "WebGL path tracing approximates Cycles lighting. Use the Blender render for visual review.",
            *warnings,
        ],
    }
    for obj in scene.objects:
        if obj.type != "LIGHT" or obj.hide_render or not obj.visible_get():
            continue
        light = obj.data
        world_matrix = Matrix(((1, 0, 0, 0), (0, 0, 1, 0), (0, -1, 0, 0), (0, 0, 0, 1))) @ obj.matrix_world
        profile["lights"].append({
            "name": obj.name, "type": light.type, "color": list(light.color),
            "energy": float(light.energy), "webPower": float(light.energy) * 683.0 * 0.012,
            "useShadow": bool(light.use_shadow),
            "shape": getattr(light, "shape", ""), "size": float(getattr(light, "size", 0.0)),
            "sizeY": float(getattr(light, "size_y", getattr(light, "size", 0.0))),
            "spotSize": float(getattr(light, "spot_size", math.pi / 2)),
            "spotBlend": float(getattr(light, "spot_blend", 0.0)),
            "worldMatrix": [float(world_matrix[row][column]) for column in range(4) for row in range(4)],
        })
        if light.type == "AREA":
            light.type = "POINT"
        light.animation_data_clear()
        light.energy *= 0.012
        if light.node_tree:
            for node in light.node_tree.nodes:
                if node.type == "EMISSION":
                    node.inputs["Color"].default_value = (*light.color, 1.0)
    with open(os.path.join(directory, "render-profile.json"), "w", encoding="utf8") as file:
        json.dump(profile, file, indent=2)
    for obj in scene.objects:
        if obj.type == "CAMERA":
            obj.hide_set(obj != camera and obj.name not in reference_camera_names)
        elif obj.hide_render or volume_only(obj) or obj.name in excluded:
            obj.hide_set(True)
    bpy.ops.export_scene.gltf(
        filepath=os.path.join(directory, "final.glb"),
        export_format="GLB", use_active_scene=True, use_visible=True,
        export_apply=True, export_cameras=True, export_lights=True, export_extras=True,
    )
    result = {"objects": len(scene.objects)}
finally:
    bpy.ops.wm.open_mainfile(filepath=source)
