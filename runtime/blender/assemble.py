"""Natively append verified child holon collections into the parent scene."""
import json
import math
from mathutils import Matrix, Vector

_assemble_items = json.loads(__ASSEMBLE_ITEMS__)
_assembled_reports = []


def _compose_child_world(obj, visited=None):
    visited = set() if visited is None else visited
    if obj is None or obj.as_pointer() in visited:
        return Matrix.Identity(4)
    visited.add(obj.as_pointer())
    local = obj.matrix_basis.copy()
    if obj.parent is None:
        return local
    return _compose_child_world(obj.parent, visited) @ obj.matrix_parent_inverse @ local


def _purge_prefixed_orphans(prefix):
    for collection in (bpy.data.meshes, bpy.data.materials, bpy.data.node_groups, bpy.data.curves, bpy.data.lights, bpy.data.images):
        for block in list(collection):
            if block.users == 0 and block.name.startswith(prefix):
                collection.remove(block)


for _item in _assemble_items:
    _holon_id = _item["holonId"]
    _node_id = _item["nodeId"]
    _prefix = f"{_holon_id}_"
    _col_name = f"Holon_{_holon_id}"
    _root_name = f"HolonRoot_{_holon_id}"

    _old_col = bpy.data.collections.get(_col_name)
    _stale_objs = set()
    if _old_col is not None:
        _stale_objs.update(_old_col.all_objects)
    for _obj in list(bpy.data.objects):
        if _obj.get("holon_id") == _holon_id or _obj.name == _root_name:
            _stale_objs.add(_obj)
    for _obj in _stale_objs:
        bpy.data.objects.remove(_obj, do_unlink=True)
    if _old_col is not None:
        def _remove_col_tree(col):
            for sub in list(col.children):
                _remove_col_tree(sub)
            bpy.data.collections.remove(col)
        _remove_col_tree(_old_col)
    _purge_prefixed_orphans(_prefix)

    _before_scenes = set(bpy.data.scenes)
    _before_cols = set(bpy.data.collections)
    _before_objs = set(bpy.data.objects)
    _before_mats = set(bpy.data.materials)
    _before_groups = set(bpy.data.node_groups)
    _before_meshes = set(bpy.data.meshes)

    with bpy.data.libraries.load(_item["childBlend"], link=False) as (_data_from, _data_to):
        _data_to.scenes = list(_data_from.scenes)

    _loaded_scenes = [s for s in _data_to.scenes if s is not None and s not in _before_scenes]
    if not _loaded_scenes:
        raise RuntimeError(f"Child blend for holon {_holon_id} contains no scenes.")
    _child_scene = _loaded_scenes[0]
    _scene_objs = list(_child_scene.collection.all_objects)

    def _collect_instanced_cols(objs):
        cols = set()
        stack = [o.instance_collection for o in objs if o.type == "EMPTY" and o.instance_type == "COLLECTION" and o.instance_collection is not None]
        while stack:
            col = stack.pop()
            if col is None or col in cols:
                continue
            cols.add(col)
            for sub in col.children:
                stack.append(sub)
            for sub_obj in col.objects:
                if sub_obj.type == "EMPTY" and sub_obj.instance_type == "COLLECTION" and sub_obj.instance_collection is not None:
                    stack.append(sub_obj.instance_collection)
        return cols

    _instanced_cols = _collect_instanced_cols(_scene_objs)
    _proto_only_objs = {o for c in _instanced_cols for o in c.all_objects}

    _excluded = []
    _kept = []
    for _obj in _scene_objs:
        if (
            _obj.type == "CAMERA"
            or bool(_obj.get("scene_substrate_patch"))
            or _obj.name == "Substrate_Reference_Patch"
            or _obj.get("scene_role") == "background_envelope"
            or (_obj.type == "LIGHT" and getattr(_obj.data, "type", None) == "SUN")
        ):
            _excluded.append(_obj)
        elif _obj not in _proto_only_objs:
            _kept.append(_obj)

    _kept_set = set(_kept)
    _detached_transforms = {}
    for _obj in _kept:
        if _obj.parent is not None and _obj.parent not in _kept_set:
            _detached_transforms[_obj.as_pointer()] = _compose_child_world(_obj)

    for _obj in _kept:
        if _obj.as_pointer() in _detached_transforms:
            _obj.parent = None
            _obj.matrix_parent_inverse = Matrix.Identity(4)
            _obj.matrix_basis = _detached_transforms[_obj.as_pointer()]

    for _s in _loaded_scenes:
        bpy.data.scenes.remove(_s, do_unlink=True)

    for _ex in _excluded:
        if _ex.name in bpy.data.objects and _ex not in _proto_only_objs:
            bpy.data.objects.remove(_ex, do_unlink=True)

    for _col in set(bpy.data.collections) - _before_cols:
        if _col in _instanced_cols:
            if not _col.name.startswith(_prefix):
                _col.name = f"{_prefix}{_col.name}"
        elif _col.users == 0:
            bpy.data.collections.remove(_col)

    for _proto in _proto_only_objs:
        if _proto.name in bpy.data.objects and not _proto.name.startswith(_prefix):
            _proto.name = f"{_prefix}{_proto.name}"

    for _mat in set(bpy.data.materials) - _before_mats:
        if _mat.users > 0 and not _mat.name.startswith(_prefix):
            _mat.name = f"{_prefix}{_mat.name}"
    for _ng in set(bpy.data.node_groups) - _before_groups:
        if _ng.users > 0 and not _ng.name.startswith(_prefix):
            _ng.name = f"{_prefix}{_ng.name}"
    for _me in set(bpy.data.meshes) - _before_meshes:
        if _me.users > 0 and not _me.name.startswith(_prefix):
            _me.name = f"{_prefix}{_me.name}"

    _holon_col = bpy.data.collections.new(_col_name)
    bpy.context.scene.collection.children.link(_holon_col)

    _offset = _item.get("transformOffset") or {}
    _tx, _ty, _tz = [float(v) for v in (_offset.get("translation") or [0.0, 0.0, 0.0])]
    _rot_z = math.radians(float(_offset.get("rotationZDegrees") or 0.0))
    _scale = float(_offset.get("uniformScale") if _offset.get("uniformScale") is not None else 1.0)
    _ox, _oy, _oz = [float(v) for v in _item["localOrigin"]]

    _root_empty = bpy.data.objects.new(_root_name, None)
    _holon_col.objects.link(_root_empty)
    _root_empty.location = (_ox + _tx, _oy + _ty, _oz + _tz)
    _root_empty.rotation_mode = "XYZ"
    _root_empty.rotation_euler = (0.0, 0.0, _rot_z)
    _root_empty.scale = (_scale, _scale, _scale)
    _root_empty["scene_node_id"] = _node_id
    _root_empty["holon_id"] = _holon_id

    _known_child_nodes = set(_item.get("childNodeIds") or [])
    _child_name_to_node = dict(_item.get("childObjectNodeMap") or {})
    _node_object_map = {}

    def _resolve_child_tag(target):
        cur = target
        seen = set()
        while cur is not None and cur.as_pointer() not in seen:
            seen.add(cur.as_pointer())
            raw = cur.get("scene_node_id")
            if isinstance(raw, str) and raw in _known_child_nodes:
                return raw
            if cur.name in _child_name_to_node and _child_name_to_node[cur.name] in _known_child_nodes:
                return _child_name_to_node[cur.name]
            cur = cur.parent if cur.parent in _kept_set else None
        return None

    _orig_tags = {_obj.as_pointer(): _resolve_child_tag(_obj) for _obj in _kept}

    for _obj in _kept:
        for _c in list(_obj.users_collection):
            if _c not in _instanced_cols:
                _c.objects.unlink(_obj)
        if _obj.name not in _holon_col.objects:
            _holon_col.objects.link(_obj)
        if not _obj.name.startswith(_prefix):
            _obj.name = f"{_prefix}{_obj.name}"
        _child_tag = _orig_tags.get(_obj.as_pointer())
        _mapped_id = f"{_holon_id}::{_child_tag}" if _child_tag else _node_id
        _obj["scene_node_id"] = _mapped_id
        _obj["holon_id"] = _holon_id
        if _obj.type == "MESH" or (_obj.type == "EMPTY" and _obj.instance_type == "COLLECTION" and _obj.instance_collection is not None):
            _node_object_map.setdefault(_mapped_id, []).append(_obj.name)

    for _obj in _kept:
        if _obj.parent is None:
            _local_basis = _obj.matrix_basis.copy()
            _obj.parent = _root_empty
            _obj.matrix_parent_inverse = Matrix.Identity(4)
            _obj.matrix_basis = _local_basis

    _purge_prefixed_orphans(_prefix)
    bpy.context.view_layer.update()
    _assembled_reports.append({
        "holonId": _holon_id,
        "nodeId": _node_id,
        "collectionName": _col_name,
        "rootObjectName": _root_name,
        "importedObjectNames": [o.name for o in _kept],
        "nodeObjectMap": _node_object_map,
    })
