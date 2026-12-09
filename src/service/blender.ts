import { connect } from "node:net";
import type { HolonSpec } from "./workflow-guards.js";
import { isAppearanceStage } from "./appearance-workflow.js";

export interface SceneSummaryOptions {
  scopeNodeId?: string;
  objectOffset?: number;
  graphNodes?: { id: string; parentId: string | null; blenderObjectNames: string[] }[];
  holons?: { holonId: string; nodeId: string }[];
}

export class BlenderClient {
  constructor(
    private readonly host = process.env.BLENDER_MCP_HOST ?? "127.0.0.1",
    private readonly port = Number(process.env.BLENDER_MCP_PORT ?? "9877"),
    private readonly timeout = Number(process.env.BLENDER_TIMEOUT_MS ?? "300000"),
  ) {}

  execute(code: string): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const socket = connect({ host: this.host, port: this.port });
      const chunks: Buffer[] = [];
      let size = 0;
      socket.setTimeout(this.timeout);
      const fail = (error: Error) => {
        socket.destroy();
        reject(error);
      };
      socket.once("connect", () =>
        socket.write(`${JSON.stringify({ type: "execute", code, strict_json: true })}\0`),
      );
      socket.on("data", (chunk: Buffer) => {
        const end = chunk.indexOf(0);
        chunks.push(end < 0 ? chunk : chunk.subarray(0, end));
        size += chunk.length;
        if (size > 16 * 1024 * 1024) return fail(new Error("Blender response is too large."));
        if (end < 0) return;
        socket.destroy();
        try {
          const response = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if (response.status !== "ok") {
            throw new Error(String(response.message ?? "Blender execution failed."));
          }
          resolve(response.result ?? {});
        } catch (error) {
          reject(error);
        }
      });
      socket.once("timeout", () => fail(new Error("Blender operation timed out.")));
      socket.once("error", fail);
      socket.once("end", () => reject(new Error("Blender disconnected before returning a result.")));
      socket.once("close", () => reject(new Error("Blender disconnected before returning a result.")));
    });
  }
}

export function sceneSummaryCode(options: SceneSummaryOptions = {}): string {
  const offset = Math.max(0, Math.trunc(options.objectOffset ?? 0));
  const scopeNodeId = options.scopeNodeId ?? null;
  const graphNodes = options.graphNodes ?? [];
  const holons = options.holons ?? [];
  return `
import json as _summary_json
from mathutils import Vector as _SummaryVector, Matrix as _SummaryMatrix
bpy.context.view_layer.update()
_summary_graph = _summary_json.loads(${JSON.stringify(JSON.stringify(graphNodes))})
_summary_holons = _summary_json.loads(${JSON.stringify(JSON.stringify(holons))})
_summary_scope = _summary_json.loads(${JSON.stringify(JSON.stringify(scopeNodeId))})
_summary_offset = ${offset}
_summary_parent_by_id = {n["id"]: n["parentId"] for n in _summary_graph}
_summary_name_to_node = {name: n["id"] for n in _summary_graph for name in n.get("blenderObjectNames", [])}
_summary_holon_node = {h["holonId"]: h["nodeId"] for h in _summary_holons}
_summary_node_holon = {h["nodeId"]: h["holonId"] for h in _summary_holons}

def _summary_resolve_node_id(obj):
    cur = obj
    seen = set()
    while cur is not None and cur.as_pointer() not in seen:
        seen.add(cur.as_pointer())
        tag = cur.get("scene_node_id")
        if isinstance(tag, str) and tag:
            return tag
        if cur.name in _summary_name_to_node:
            return _summary_name_to_node[cur.name]
        cur = cur.parent
    return None

def _summary_ancestor_chain(node_id):
    if not node_id:
        return []
    chain = []
    cur = node_id
    if "::" in cur:
        prefix = cur.split("::", 1)[0]
        chain.append(cur)
        cur = _summary_holon_node.get(prefix)
    seen = set()
    while cur and cur not in seen:
        seen.add(cur)
        chain.append(cur)
        cur = _summary_parent_by_id.get(cur)
    return chain

def _summary_world_points(obj):
    if obj.hide_render:
        return []
    if obj.type == "MESH":
        return [obj.matrix_world @ _SummaryVector(corner) for corner in obj.bound_box]
    if obj.type == "EMPTY" and obj.instance_type == "COLLECTION" and obj.instance_collection is not None:
        col = obj.instance_collection
        base = obj.matrix_world @ _SummaryMatrix.Translation(-_SummaryVector(col.instance_offset))
        pts = []
        for proto in col.all_objects:
            if proto.type == "MESH" and not proto.hide_render:
                mat = base @ proto.matrix_world
                pts.extend(mat @ _SummaryVector(corner) for corner in proto.bound_box)
        return pts
    return []

_summary_node_bounds = {}
for _obj in bpy.context.scene.objects:
    _nid = _summary_resolve_node_id(_obj)
    if not _nid:
        continue
    _pts = _summary_world_points(_obj)
    if not _pts:
        continue
    _lo = [min(p[i] for p in _pts) for i in range(3)]
    _hi = [max(p[i] for p in _pts) for i in range(3)]
    for _aid in _summary_ancestor_chain(_nid):
        _entry = _summary_node_bounds.get(_aid)
        if _entry is None:
            _summary_node_bounds[_aid] = {"min": list(_lo), "max": list(_hi), "objectCount": 1}
        else:
            _entry["min"] = [min(_entry["min"][i], _lo[i]) for i in range(3)]
            _entry["max"] = [max(_entry["max"][i], _hi[i]) for i in range(3)]
            _entry["objectCount"] += 1

def _summary_in_scope(obj):
    if _summary_scope is None:
        return True
    nid = _summary_resolve_node_id(obj)
    if not nid:
        return False
    if _summary_scope in _summary_ancestor_chain(nid):
        return True
    holon_prefix = _summary_node_holon.get(_summary_scope)
    return bool(holon_prefix and nid.startswith(holon_prefix + "::"))

_summary_candidates = [o for o in bpy.context.scene.objects if _summary_in_scope(o)]
def _summary_priority(obj):
    is_key = (
        obj.type in {"CAMERA", "LIGHT"}
        or obj.get("scene_landmark_id") is not None
        or obj.get("scene_port_id") is not None
        or bool(obj.get("scene_substrate_patch"))
        or obj.parent is None
    )
    return 0 if is_key else 1

_summary_ordered = sorted(enumerate(_summary_candidates), key=lambda pair: (_summary_priority(pair[1]), pair[0]))
_summary_ordered_objs = [pair[1] for pair in _summary_ordered]
_summary_page = _summary_ordered_objs[_summary_offset:_summary_offset + 300]

result = {
    "blenderVersion": bpy.app.version_string,
    "objectCount": len(bpy.context.scene.objects),
    "filteredObjectCount": len(_summary_ordered_objs),
    "objectOffset": _summary_offset,
    "inventoryTruncated": (_summary_offset + 300) < len(_summary_ordered_objs),
    "nodeBounds": _summary_node_bounds,
    "objects": [{"name": obj.name, "type": obj.type,
                 "sceneNodeId": obj.get("scene_node_id"),
                 "sceneRole": obj.get("scene_role"),
                 "portId": obj.get("scene_port_id"),
                 "landmarkId": obj.get("scene_landmark_id"),
                 "parent": obj.parent.name if obj.parent else None,
                 "location": list(obj.location), "dimensions": list(obj.dimensions),
                 "matrixWorld": [list(row) for row in obj.matrix_world],
                 "materials": [slot.material.name if slot.material else None for slot in obj.material_slots]}
                for obj in _summary_page],
    "camera": bpy.context.scene.camera.name if bpy.context.scene.camera else None,
    "world": bpy.context.scene.world.name if bpy.context.scene.world else None,
    "lights": [{"name": o.name, "type": o.data.type, "energy": o.data.energy, "color": list(o.data.color)} for o in bpy.context.scene.objects if o.type == 'LIGHT'],
    "exposure": bpy.context.scene.view_settings.exposure,
    "viewTransform": bpy.context.scene.view_settings.view_transform,
    "resolution": [bpy.context.scene.render.resolution_x, bpy.context.scene.render.resolution_y]
}`;
}

export function inspectSummaryCode(blendPath: string, options: SceneSummaryOptions = {}): string {
  return `
bpy.ops.wm.open_mainfile(filepath=${JSON.stringify(blendPath)})
${sceneSummaryCode(options)}
`;
}

export function substrateGuardCode(
  patchObjectName = "Substrate_Reference_Patch",
  lockedCameraName?: string,
): [string, string] {
  return [`
import hashlib as _sub_hashlib, json as _sub_json
from array import array as _sub_array
def _sub_capture(name):
    obj = bpy.context.scene.objects.get(name)
    if obj is None or obj.type != "MESH" or not obj.get("scene_substrate_patch"):
        return None
    mesh = obj.data
    coords = _sub_array("f", [0.0]) * (len(mesh.vertices) * 3)
    mesh.vertices.foreach_get("co", coords)
    loops = _sub_array("i", [0]) * len(mesh.loops)
    mesh.loops.foreach_get("vertex_index", loops)
    polys = _sub_array("i", [0]) * len(mesh.polygons)
    mesh.polygons.foreach_get("loop_total", polys)
    geom_hash = _sub_hashlib.sha256(memoryview(coords)).hexdigest() + ":" + _sub_hashlib.sha256(memoryview(loops)).hexdigest() + ":" + _sub_hashlib.sha256(memoryview(polys)).hexdigest()
    mat_world = [[round(float(v), 6) for v in row] for row in obj.matrix_world]
    mods = [(m.name, m.type) for m in obj.modifiers]
    return _sub_json.dumps([obj.name, bool(obj.hide_render), mat_world, len(mesh.vertices), len(mesh.polygons), geom_hash, mods], sort_keys=True)
def _sub_camera_capture(cam_name):
    if not cam_name:
        return None
    sc = bpy.context.scene
    cam = sc.objects.get(cam_name)
    if cam is None or cam.type != "CAMERA" or sc.camera != cam:
        return None
    mat_world = [[round(float(v), 6) for v in row] for row in cam.matrix_world]
    cd = cam.data
    return _sub_json.dumps([
        cam.name, mat_world, cd.type,
        round(float(cd.lens), 6), round(float(cd.ortho_scale), 6),
        round(float(cd.sensor_width), 6), round(float(cd.sensor_height), 6),
        cd.sensor_fit, round(float(cd.shift_x), 6), round(float(cd.shift_y), 6),
        bool(sc.render.use_border),
    ], sort_keys=True)
bpy.context.view_layer.update()
_sub_patch_name = ${JSON.stringify(patchObjectName)}
_sub_before = _sub_capture(_sub_patch_name)
if _sub_before is None:
    raise RuntimeError("Substrate violation: missing read-only " + _sub_patch_name)
_sub_locked_cam_name = ${lockedCameraName ? JSON.stringify(lockedCameraName) : "None"}
_sub_cam_before = _sub_camera_capture(_sub_locked_cam_name)
_sub_res_before = (int(bpy.context.scene.render.resolution_x), int(bpy.context.scene.render.resolution_y))
if _sub_locked_cam_name and _sub_cam_before is None:
    raise RuntimeError("Substrate violation: missing or inactive locked paired camera " + _sub_locked_cam_name)
`, `
bpy.context.view_layer.update()
_sub_after = _sub_capture(_sub_patch_name)
if _sub_after != _sub_before:
    raise RuntimeError("Substrate violation: " + _sub_patch_name + " is read-only and cannot be modified, moved, or deleted.")
if _sub_locked_cam_name:
    _sub_cam_after = _sub_camera_capture(_sub_locked_cam_name)
    _sub_res_after = (int(bpy.context.scene.render.resolution_x), int(bpy.context.scene.render.resolution_y))
    _aspect_ok = abs(_sub_res_after[0] * _sub_res_before[1] - _sub_res_after[1] * _sub_res_before[0]) <= max(_sub_res_before[0], _sub_res_before[1])
    if _sub_cam_after != _sub_cam_before or not _aspect_ok:
        raise RuntimeError("Substrate violation: paired camera " + _sub_locked_cam_name + " and its reference aspect ratio are locked to the parent reference view and cannot be modified.")
`];
}

export function holonInspectionCode(holon: HolonSpec, patchObjectName = "Substrate_Reference_Patch"): string {
  return `
import json as _holon_json
import math as _holon_math
from mathutils import Vector as _HolonVector, Matrix as _HolonMatrix
_holon_spec = _holon_json.loads(${JSON.stringify(JSON.stringify({
    worldBounds: holon.worldBounds,
    localOrigin: holon.localOrigin,
    ports: holon.ports ?? [],
    patchObjectName,
  }))})
_holon_origin = _HolonVector(_holon_spec["localOrigin"])
_holon_bmin = [float(v) for v in _holon_spec["worldBounds"]["min"]]
_holon_bmax = [float(v) for v in _holon_spec["worldBounds"]["max"]]
_holon_tol = [0.5, 0.5, 1.0]
_holon_deps = bpy.context.evaluated_depsgraph_get()
_holon_violations = []
_holon_union_min = None
_holon_union_max = None

for _hobj in bpy.context.scene.objects:
    if _hobj.hide_render or _hobj.name == _holon_spec["patchObjectName"] or _hobj.get("scene_substrate_patch") or _hobj.get("scene_role") == "background_envelope":
        continue
    _hpts = []
    if _hobj.type == "MESH":
        _heval = _hobj.evaluated_get(_holon_deps)
        _hmesh = _heval.to_mesh()
        try:
            if _hmesh is not None and len(_hmesh.vertices) > 0:
                _hmw = _hobj.matrix_world
                if len(_hmesh.vertices) <= 25000:
                    _hpts = [(_hmw @ v.co) + _holon_origin for v in _hmesh.vertices]
                else:
                    _hpts = [(_hmw @ _HolonVector(c)) + _holon_origin for c in _heval.bound_box]
        finally:
            _heval.to_mesh_clear()
    elif _hobj.type == "EMPTY" and _hobj.instance_type == "COLLECTION" and _hobj.instance_collection is not None:
        _hcol = _hobj.instance_collection
        _hbase = _hobj.matrix_world @ _HolonMatrix.Translation(-_HolonVector(_hcol.instance_offset))
        for _hproto in _hcol.all_objects:
            if _hproto.type == "MESH" and not _hproto.hide_render:
                _hpmat = _hbase @ _hproto.matrix_world
                _hpts.extend((_hpmat @ _HolonVector(c)) + _holon_origin for c in _hproto.bound_box)
    if not _hpts:
        continue
    _omin = [min(p[i] for p in _hpts) for i in range(3)]
    _omax = [max(p[i] for p in _hpts) for i in range(3)]
    if _holon_union_min is None:
        _holon_union_min = list(_omin)
        _holon_union_max = list(_omax)
    else:
        _holon_union_min = [min(_holon_union_min[i], _omin[i]) for i in range(3)]
        _holon_union_max = [max(_holon_union_max[i], _omax[i]) for i in range(3)]
    for _axis_idx, _axis_name in enumerate(("x", "y", "z")):
        if _omin[_axis_idx] < _holon_bmin[_axis_idx] - _holon_tol[_axis_idx]:
            _holon_violations.append({
                "objectName": _hobj.name,
                "axis": _axis_name,
                "direction": "min",
                "excess": round((_holon_bmin[_axis_idx] - _holon_tol[_axis_idx]) - _omin[_axis_idx], 4),
            })
        if _omax[_axis_idx] > _holon_bmax[_axis_idx] + _holon_tol[_axis_idx]:
            _holon_violations.append({
                "objectName": _hobj.name,
                "axis": _axis_name,
                "direction": "max",
                "excess": round(_omax[_axis_idx] - (_holon_bmax[_axis_idx] + _holon_tol[_axis_idx]), 4),
            })

result["holonBoundsCheck"] = {
    "status": "failed" if _holon_violations else ("passed" if _holon_union_min is not None else "empty"),
    "worldBounds": _holon_spec["worldBounds"],
    "measuredWorldBounds": {"min": [round(v, 4) for v in _holon_union_min], "max": [round(v, 4) for v in _holon_union_max]} if _holon_union_min is not None else None,
    "tolerance": _holon_tol,
    "violations": _holon_violations,
}

_holon_port_checks = []
for _port in _holon_spec["ports"]:
    _pobj = next((o for o in bpy.context.scene.objects if o.get("scene_port_id") == _port["id"]), None)
    if _pobj is None:
        _holon_port_checks.append({
            "portId": _port["id"],
            "kind": _port["kind"],
            "status": "unmeasurable",
            "tolerance": float(_port["tolerance"]),
            "reason": "Missing object with scene_port_id=" + _port["id"],
        })
        continue
    _wpos = _pobj.matrix_world.translation + _holon_origin
    _pos_err = (_wpos - _HolonVector(_port["worldPosition"])).length
    _fwd = _pobj.matrix_world.to_3x3() @ _HolonVector((0.0, 1.0, 0.0))
    _tdir = _HolonVector(_port["worldDirection"])
    if _fwd.length > 1e-6 and _tdir.length > 1e-6:
        _dot = max(-1.0, min(1.0, _fwd.normalized().dot(_tdir.normalized())))
        _ang_err = _holon_math.degrees(_holon_math.acos(_dot))
    else:
        _ang_err = 180.0
    _ang_tol = 25.0
    _port_ok = (_pos_err <= float(_port["tolerance"])) and (_ang_err <= _ang_tol)
    _entry = {
        "portId": _port["id"],
        "kind": _port["kind"],
        "status": "passed" if _port_ok else "failed",
        "objectName": _pobj.name,
        "tolerance": float(_port["tolerance"]),
        "positionError": round(float(_pos_err), 4),
        "angleErrorDegrees": round(float(_ang_err), 2),
        "angleToleranceDegrees": _ang_tol,
    }
    if not _port_ok:
        _entry["reason"] = f"Port {_port['id']} error pos={_pos_err:.3f}m (tol {_port['tolerance']}m), angle={_ang_err:.1f}deg (tol {_ang_tol}deg)"
    _holon_port_checks.append(_entry)

if _holon_spec["ports"]:
    result["holonPortChecks"] = _holon_port_checks
`;
}

// Keep the stage contract in the bridge transaction: a violation throws before
// saving and SceneStore restores its checkpoint. This is not a visual verifier.
export interface RevisionScope {
  nodeIds: string[];
  graphObjects: { nodeId: string; names: string[] }[];
  allowCameraEdit?: boolean;
}

export function factorGuardCode(
  stage?: string,
  approved = false,
  revisionScope?: RevisionScope,
  mutableCompositionNodeIds?: string[],
  mutableElasticNodeIds?: string[],
  allowNewElasticNodes = false,
): [string, string] {
  const structuralRevision = revisionScope && !isAppearanceStage(stage) && stage !== "final";
  const frozen = structuralRevision ? (stage === "composition" ? ["geometry"] : []) :
    stage === "composition" ? ["geometry", "materials", "lighting"] :
    stage === "materials_base" ? ["geometry", "placement", "lighting"] :
    isAppearanceStage(stage) ? ["geometry", "placement"] :
    stage === "final" && approved ? ["geometry", "placement"] : [];
  if (!frozen.length && !structuralRevision) return ["", ""];
  const [revisionBefore, revisionAfter] = structuralRevision ? boundedRevisionGuardCode(revisionScope) : ["", ""];
  const mutableCompNodes = stage === "composition" && !revisionScope ? (mutableCompositionNodeIds ?? []) : [];
  const mutableElasticNodes = stage === "appearance" && !revisionScope ? (mutableElasticNodeIds ?? []) : [];
  const elasticEnabled = stage === "appearance" && !revisionScope && (mutableElasticNodes.length > 0 || allowNewElasticNodes);
  return [`
import hashlib as _scene_hashlib, json as _scene_json
from array import array as _scene_array
_scene_mutable_comp_nodes = set(${JSON.stringify(mutableCompNodes)})
_scene_mutable_elastic_nodes = set(${JSON.stringify(mutableElasticNodes)})
_scene_elastic_enabled = ${elasticEnabled ? "True" : "False"}
_scene_elastic_roles = {'volume_effect', 'detail_dressing'}
def _scene_obj_nid(obj):
    cur = obj
    seen = set()
    while cur is not None and cur.as_pointer() not in seen:
        seen.add(cur.as_pointer())
        nid = cur.get('scene_node_id')
        if isinstance(nid, str) and nid:
            return nid
        cur = cur.parent
    return None
def _scene_is_elastic_obj(obj):
    if not _scene_elastic_enabled:
        return False
    if obj.type in {'CAMERA', 'LIGHT'}:
        return False
    if obj.get('scene_landmark_id') is not None:
        return False
    nid = _scene_obj_nid(obj)
    if nid and nid in _scene_mutable_elastic_nodes:
        return True
    role = obj.get('scene_role')
    if isinstance(role, str) and role in _scene_elastic_roles:
        return True
    cur = obj.parent
    seen = set()
    while cur is not None and cur.as_pointer() not in seen:
        seen.add(cur.as_pointer())
        pr = cur.get('scene_role')
        if isinstance(pr, str) and pr in _scene_elastic_roles:
            return True
        cur = cur.parent
    return False
def _scene_digest(value):
    return _scene_hashlib.sha256(_scene_json.dumps(value,sort_keys=True,default=str).encode()).hexdigest()
def _scene_buffer(items, name, kind, width=1):
    data = _scene_array(kind, [0]) * (len(items) * width)
    items.foreach_get(name, data)
    return _scene_digest([name,kind,len(items),width,_scene_hashlib.sha256(memoryview(data)).hexdigest()])
def _scene_topology(mesh):
    return [_scene_buffer(mesh.vertices,'co','f',3),
        _scene_buffer(mesh.edges,'vertices','i',2),
        _scene_buffer(mesh.loops,'vertex_index','i'),_scene_buffer(mesh.loops,'edge_index','i'),
        _scene_buffer(mesh.polygons,'loop_start','i'),_scene_buffer(mesh.polygons,'loop_total','i')]
def _scene_values(rna):
    result = {}
    for prop in rna.bl_rna.properties:
        if prop.identifier == 'rna_type' or prop.is_readonly or prop.type not in {'BOOLEAN','INT','FLOAT','STRING','ENUM'}: continue
        try:
            value = getattr(rna, prop.identifier)
            result[prop.identifier] = list(value) if prop.is_array else value
        except (TypeError, AttributeError): pass
    return result
def _scene_tree(nt):
    if nt is None: return None
    return {'nodes': [(n.name,n.bl_idname,_scene_values(n),[(s.name,repr(s.default_value[:]) if hasattr(s.default_value,'__len__') and not isinstance(s.default_value,str) else str(s.default_value)) for s in n.inputs if hasattr(s,'default_value')], getattr(getattr(n,'image',None),'filepath',None), getattr(getattr(n,'node_tree',None),'name',None)) for n in nt.nodes], 'links': sorted((l.from_node.name,l.from_socket.name,l.to_node.name,l.to_socket.name) for l in nt.links)}
def _scene_factors(requested):
    if not requested: return {}
    values = _scene_values; tree = _scene_tree
    obs = sorted(bpy.context.scene.objects, key=lambda o:o.name)
    factors = {name:[] for name in requested}
    meshes = {}
    mutable_node_mats = {}
    for o in obs:
        if o.type not in {'LIGHT','CAMERA'}:
            is_mutable_comp = bool(_scene_mutable_comp_nodes and _scene_obj_nid(o) in _scene_mutable_comp_nodes)
            is_mutable_elastic = _scene_is_elastic_obj(o)
            if 'geometry' in factors and not is_mutable_comp and not is_mutable_elastic:
                data = o.data
                if o.type=='MESH':
                    key=data.as_pointer()
                    if key not in meshes: meshes[key]=_scene_topology(data)
                    shape=meshes[key]
                else: shape=str(getattr(data,'name',None))
                factors['geometry'].append((o.name,o.type,shape,[(m.name,m.type,values(m)) for m in o.modifiers]))
            if 'materials' in factors:
                if is_mutable_comp:
                    if o.type != 'EMPTY':
                        nid = _scene_obj_nid(o)
                        s_names = mutable_node_mats.setdefault(nid, set())
                        for s in o.material_slots:
                            s_names.add(s.material.name if s.material else '')
                else:
                    factors['materials'].append((o.name,[s.material.name if s.material else None for s in o.material_slots]))
        if 'placement' in factors and o.type != 'LIGHT' and not _scene_is_elastic_obj(o): factors['placement'].append((o.name,[list(r) for r in o.matrix_world],o.hide_render,values(o.data) if o.type=='CAMERA' else None))
        if 'lighting' in factors and o.type=='LIGHT': factors['lighting'].append((o.name,[list(r) for r in o.matrix_world],values(o.data),tree(o.data.node_tree)))
    if 'materials' in factors:
        for nid in sorted(mutable_node_mats):
            factors['materials'].append(('__mutable_node__', nid, sorted(mutable_node_mats[nid])))
        factors['materials'].extend((m.name,values(m),tree(m.node_tree)) for m in sorted(bpy.data.materials,key=lambda m:m.name) if m.users)
    if 'lighting' in factors:
        w=bpy.context.scene.world
        factors['lighting'].append((values(w),tree(w.node_tree)) if w else None)
        factors['lighting'].append((values(bpy.context.scene.view_settings),values(bpy.context.scene.display_settings)))
    return {k:_scene_digest(v) for k,v in factors.items()}
bpy.context.view_layer.update()
_scene_frozen = ${JSON.stringify(frozen)}
_scene_before = _scene_factors(_scene_frozen)
_scene_locked_landmarks = {
    o.name: (
        o.get('scene_landmark_id'),
        o.parent.name,
        [[round(float(v), 6) for v in r] for r in o.matrix_local],
        [[round(float(v), 6) for v in r] for r in o.matrix_parent_inverse],
    )
    for o in bpy.context.scene.objects
    if 'geometry' in _scene_frozen and o.get('scene_landmark_id') is not None and o.parent is not None
}
${revisionBefore}
`, `
bpy.context.view_layer.update()
${revisionAfter}
for _lm_name, _lm_before in _scene_locked_landmarks.items():
    _lm_obj = bpy.context.scene.objects.get(_lm_name)
    if ${revisionScope ? "_lm_obj is not None and _scene_pointer(_lm_obj) in _scene_allowed_objects" : "False"}:
        continue
    _lm_after = (
        _lm_obj.get('scene_landmark_id'),
        _lm_obj.parent.name if _lm_obj.parent is not None else None,
        [[round(float(v), 6) for v in r] for r in _lm_obj.matrix_local],
        [[round(float(v), 6) for v in r] for r in _lm_obj.matrix_parent_inverse],
    ) if _lm_obj is not None else None
    if _lm_after != _lm_before:
        raise RuntimeError('Stage scope violation: ${stage} changed frozen landmark Empty matrix_local on ' + _lm_name)
_scene_after = _scene_factors(_scene_frozen)
for _factor in _scene_frozen:
    if _scene_before[_factor] != _scene_after[_factor]:
        raise RuntimeError('Stage scope violation: ${stage} changed frozen ' + _factor)
`];
}

// These snapshots supplement (rather than relax) the normal composition geometry
// freeze. Authorization is resolved once, before user code, from trusted graph
// names and baseline tags/ancestors. Post-edit tags cannot expand that set.
function boundedRevisionGuardCode(scope: RevisionScope): [string, string] {
  return [`
_scene_revision_scope = ${JSON.stringify(scope)}
def _scene_pointer(value):
    return value.as_pointer() if value is not None else None
_scene_data_cache = {}
def _scene_custom(value):
    try: return dict(value.items())
    except TypeError: return {}
_scene_transient = {'rna_type','users','is_updated','is_updated_data','is_updated_geometry','is_updated_shading','is_updated_transform','is_embedded_data','is_evaluated','original'}
def _scene_stream(items, read):
    digest=_scene_hashlib.sha256()
    for item in items:
        payload=_scene_json.dumps(read(item),sort_keys=True,default=str).encode()
        digest.update(len(payload).to_bytes(8,'little'));digest.update(payload)
    return [len(items),digest.hexdigest()]
def _scene_collection(items, depth, ignore_selection=False):
    if not len(items): return [0]
    sample=items[0]
    # Nodes, modifiers and sockets are heterogeneous RNA collections. Their
    # per-element types must not be inferred from only the first member.
    identifier=sample.bl_rna.identifier
    bulk_type=identifier.startswith('Mesh') or identifier.endswith('AttributeValue') or identifier in {'ShapeKeyPoint','VertexGroupElement','VertexGroup'}
    if not hasattr(items,'foreach_get') or not bulk_type:
        return _scene_stream(items,lambda v:_scene_rna(v,depth))
    state={}
    for prop in sample.bl_rna.properties:
        name=prop.identifier
        if name in _scene_transient or ignore_selection and name=='select': continue
        # Variable-length face vertices are represented exactly by the source
        # loop indices and polygon ranges, without a per-face JSON fallback.
        if isinstance(sample,bpy.types.MeshPolygon) and name=='vertices': continue
        if prop.type in {'BOOLEAN','INT','FLOAT'}:
            kind={'BOOLEAN':'b','INT':'i','FLOAT':'f'}[prop.type]
            width=prop.array_length if prop.is_array else 1
            try: state[name]=_scene_buffer(items,name,kind,width)
            except (TypeError,AttributeError,ValueError,RuntimeError):
                state[name]=_scene_stream(items,lambda v:list(getattr(v,name)) if prop.is_array else getattr(v,name))
        elif prop.type in {'STRING','ENUM'}:
            state[name]=_scene_stream(items,lambda v:getattr(v,name))
        elif prop.type=='POINTER':
            state[name]=_scene_stream(items,lambda v:_scene_pointer(getattr(v,name)))
        elif prop.type=='COLLECTION' and depth>0:
            if isinstance(sample,bpy.types.MeshUVLoopLayer):
                # UV/pin/selection payloads are already captured by mesh
                # attributes. UV collection aliases can allocate missing layers.
                continue
            state[name]=_scene_stream(items,lambda v:_scene_collection(getattr(v,name),depth-1))
    return [sample.bl_rna.identifier,len(items),state]
def _scene_rna(value, depth=2):
    if value is None: return None
    state = {}
    for prop in value.bl_rna.properties:
        name = prop.identifier
        if name in _scene_transient: continue
        # Reading attribute data can materialize SINGLE storage into ARRAY without
        # changing its domain, type or payload, all of which remain protected.
        if isinstance(value,bpy.types.Attribute) and name=='storage_type': continue
        if prop.type=='COLLECTION' and (depth<=0 or isinstance(value,bpy.types.MeshUVLoopLayer)): continue
        if prop.type not in {'BOOLEAN','INT','FLOAT','STRING','ENUM','POINTER','COLLECTION'}: continue
        item = getattr(value,name)
        if prop.type in {'BOOLEAN','INT','FLOAT','STRING','ENUM'}:
            state[name] = list(item) if getattr(prop,'is_array',False) else item
        elif prop.type == 'POINTER': state[name] = _scene_pointer(item)
        elif prop.type == 'COLLECTION' and depth > 0:
            if isinstance(value,bpy.types.Mesh) and name in {'attributes','color_attributes'}:
                layers=[]
                for layer in item:
                    # These backing attributes are the same UI selection excluded
                    # from vertices/edges/polygons, not arbitrary boolean data.
                    if layer.name in {'.select_vert','.select_edge','.select_poly'}: continue
                    layers.append([_scene_rna(layer,0),_scene_collection(layer.data,1)])
                state[name]=layers
            else:
                state[name] = _scene_collection(item,depth-1,isinstance(value,bpy.types.Mesh) and name in {'vertices','edges','polygons'})
    return state
def _scene_animation(value):
    animation = getattr(value,'animation_data',None)
    if not animation: return None
    action = animation.action
    return [_scene_rna(animation),_scene_rna(action,4) if action else None,
        [_scene_rna(curve,3) for curve in animation.drivers]]
def _scene_geometry(o):
    data = o.data
    key=_scene_pointer(data)
    if data is not None and key not in _scene_data_cache:
        source={'rna':_scene_rna(data),
            'shape_keys':_scene_rna(data.shape_keys,3) if getattr(data,'shape_keys',None) else None}
        _scene_data_cache[key]=(source,_scene_digest(source))
    cached=_scene_data_cache.get(key,(None,None))
    state = {'data_identity':key,'source':cached[0],'source_digest':cached[1],
             'modifiers':[(_scene_rna(m),_scene_custom(m)) for m in o.modifiers],
             'constraints':[_scene_rna(c) for c in o.constraints]}
    if o.type in {'MESH','CURVE','SURFACE','FONT','META'}:
        evaluated = o.evaluated_get(_scene_depsgraph)
        mesh = evaluated.to_mesh(preserve_all_data_layers=True,depsgraph=_scene_depsgraph)
        try:
            if mesh: state['evaluated_topology']=_scene_topology(mesh)
        finally: evaluated.to_mesh_clear()
    return state
def _scene_object_state(o):
    return {'identity':[o.name,o.type,o.get('scene_node_id')],'geometry':_scene_geometry(o),
        'matrix_world':[list(r) for r in o.matrix_world],'values':_scene_values(o),
        'parent':[_scene_pointer(o.parent),o.parent_type,o.parent_bone],
        'matrix_parent_inverse':[list(r) for r in o.matrix_parent_inverse],
        'collections':sorted(_scene_pointer(c) for c in o.users_collection),
        'material_slots':[(s.link,_scene_pointer(s.material)) for s in o.material_slots],
        'visibility':[(v.name,o.hide_get(view_layer=v)) for v in bpy.context.scene.view_layers],
        'vertex_groups':_scene_collection(o.vertex_groups,1),
        'animation':[_scene_animation(o),_scene_animation(o.data)]}
def _scene_object_digest(snapshot):
    # Keep the raw source only for diagnostics; reuse its digest for linked meshes.
    geometry={k:v for k,v in snapshot['geometry'].items() if k!='source'}
    return _scene_digest({**snapshot,'geometry':geometry})
def _scene_difference(before, after, path='object'):
    if type(before) is not type(after): return path
    if isinstance(before,dict):
        if before.keys()!=after.keys(): return path+'.keys'
        for key in before:
            difference=_scene_difference(before[key],after[key],path+'.'+str(key))
            if difference: return difference
    elif isinstance(before,(list,tuple)):
        if len(before)!=len(after): return path+'.length'
        for index,(a,b) in enumerate(zip(before,after)):
            difference=_scene_difference(a,b,path+'['+str(index)+']')
            if difference: return difference
    elif before!=after and _scene_digest(before)!=_scene_digest(after): return path
    return None
def _scene_resource_state(resource):
    nt = getattr(resource,'node_tree',None)
    if nt is None and isinstance(resource,bpy.types.NodeTree): nt=resource
    return _scene_digest([resource.name,_scene_rna(resource),_scene_tree(nt),
        [(n.name,_scene_rna(n,3)) for n in nt.nodes] if nt else None,
        _scene_animation(resource),_scene_animation(nt)])
def _scene_layers():
    def walk(layer):
        state = [(_scene_pointer(layer.collection),_scene_values(layer))]
        for child in layer.children: state.extend(walk(child))
        return state
    return [(v.name,_scene_values(v),sorted((p,s) for p,s in walk(v.layer_collection)
        if p in _scene_old_collections)) for v in bpy.context.scene.view_layers]
_scene_depsgraph = bpy.context.evaluated_depsgraph_get()
_scene_original_objects = {_scene_pointer(o):o for o in bpy.data.objects}
_scene_scope_ids = set(_scene_revision_scope['nodeIds'])
_scene_scope_names = {}
for _entry in _scene_revision_scope['graphObjects']:
    if _entry['nodeId'] in _scene_scope_ids:
        for _name in _entry['names']: _scene_scope_names[_name] = _entry['nodeId']
def _scene_is_scoped(o):
    tag = o.get('scene_node_id')
    seen = set()
    parent = o
    while parent and _scene_pointer(parent) not in seen:
        seen.add(_scene_pointer(parent))
        parent_tag = parent.get('scene_node_id')
        if parent.name in _scene_scope_names:
            if parent_tag and parent_tag != _scene_scope_names[parent.name]:
                raise RuntimeError('Revision scope violation: conflicting baseline node tag on ' + parent.name)
            return not tag or tag in _scene_scope_ids
        if parent_tag: return parent_tag in _scene_scope_ids
        parent = parent.parent
    return False
_scene_allow_camera_edit = bool(_scene_revision_scope.get('allowCameraEdit', False))
_scene_allowed_objects = {p for p,o in _scene_original_objects.items()
    if (_scene_is_scoped(o) and o.type not in {'LIGHT','CAMERA'}) or (_scene_allow_camera_edit and o.type == 'CAMERA')}
_scene_protected_objects = {p:_scene_object_state(o) for p,o in _scene_original_objects.items()
    if p not in _scene_allowed_objects}
_scene_baseline_tags = {p:o.get('scene_node_id') for p,o in _scene_original_objects.items()}
_scene_baseline_slots = {p:[(s.link,_scene_pointer(s.material)) for s in o.material_slots]
    for p,o in _scene_original_objects.items() if p in _scene_allowed_objects}
_scene_old_materials = {_scene_pointer(m):_scene_resource_state(m) for m in bpy.data.materials}
_scene_old_lights = {_scene_pointer(l):_scene_resource_state(l) for l in bpy.data.lights}
_scene_old_worlds = {_scene_pointer(w):_scene_resource_state(w) for w in bpy.data.worlds}
_scene_old_groups = {_scene_pointer(g):_scene_resource_state(g) for g in bpy.data.node_groups}
_scene_old_collections = {_scene_pointer(c):_scene_digest([c.name,_scene_values(c),
    sorted(_scene_pointer(child) for child in c.children)]) for c in bpy.data.collections}
_scene_layer_before = _scene_digest(_scene_layers())
_scene_scene_pointer = _scene_pointer(bpy.context.scene)
_scene_scene_before = _scene_digest([_scene_pointer(bpy.context.scene.camera),
    _scene_pointer(bpy.context.scene.world),_scene_rna(bpy.context.scene.render),
    _scene_rna(bpy.context.scene.view_settings),_scene_rna(bpy.context.scene.display_settings),
    _scene_tree(getattr(bpy.context.scene,'node_tree',None)),getattr(bpy.context.scene,'use_nodes',False),
    _scene_pointer(getattr(bpy.context.scene,'compositing_node_group',None))])
`, `
def _scene_revision_fail(detail):
    raise RuntimeError('Revision scope violation: ' + detail)
_scene_data_cache.clear()
_scene_depsgraph = bpy.context.evaluated_depsgraph_get()
_scene_current_objects = {_scene_pointer(o):o for o in bpy.data.objects}
for _pointer,_snapshot in _scene_protected_objects.items():
    if _pointer not in _scene_current_objects:
        _scene_revision_fail('unrelated object removed: '+_snapshot['identity'][0])
    _current_snapshot=_scene_object_state(_scene_current_objects[_pointer])
    if _scene_object_digest(_snapshot)!=_scene_object_digest(_current_snapshot):
        _difference=_scene_difference(_snapshot,_current_snapshot) or 'object'
        _scene_revision_fail('unrelated object changed: '+_snapshot['identity'][0]+' ('+_difference+')')
for _pointer,_tag in _scene_baseline_tags.items():
    if _pointer in _scene_current_objects and _scene_current_objects[_pointer].get('scene_node_id') != _tag:
        _scene_revision_fail('baseline object retagged')
for _pointer,_slots in _scene_baseline_slots.items():
    if _pointer in _scene_current_objects:
        _obj = _scene_current_objects[_pointer]
        if [(s.link,_scene_pointer(s.material)) for s in _obj.material_slots] != _slots:
            _scene_revision_fail('baseline material assignment changed')
_scene_new_objects = {p:o for p,o in _scene_current_objects.items() if p not in _scene_original_objects}
for _obj in _scene_new_objects.values():
    if _obj.type not in {'MESH','EMPTY','CURVE','SURFACE','FONT','META'} or _obj.get('scene_node_id') not in _scene_scope_ids:
        _scene_revision_fail('new object must own an authorized node tag')
for _resources,_before,_label in [(bpy.data.materials,_scene_old_materials,'material'),
        (bpy.data.lights,_scene_old_lights,'light'),(bpy.data.worlds,_scene_old_worlds,'world'),
        (bpy.data.node_groups,_scene_old_groups,'node group')]:
    _after = {_scene_pointer(r):_scene_resource_state(r) for r in _resources}
    if any(p not in _after or _after[p] != s for p,s in _before.items()):
        _scene_revision_fail('source ' + _label + ' changed or removed')
    if _label in {'light','world'} and set(_after) != set(_before):
        _scene_revision_fail('new ' + _label + ' is not a geometry revision')
for _collection in bpy.data.collections:
    _pointer = _scene_pointer(_collection)
    if _pointer in _scene_old_collections:
        _state = _scene_digest([_collection.name,_scene_values(_collection),
            sorted(_scene_pointer(c) for c in _collection.children if _scene_pointer(c) in _scene_old_collections)])
        if _state != _scene_old_collections[_pointer]: _scene_revision_fail('baseline collection changed')
    elif any(_scene_pointer(o) not in _scene_allowed_objects and _scene_pointer(o) not in _scene_new_objects for o in _collection.all_objects):
        _scene_revision_fail('new collection contains unrelated objects')
if not set(_scene_old_collections).issubset({_scene_pointer(c) for c in bpy.data.collections}):
    _scene_revision_fail('baseline collection removed')
if _scene_digest(_scene_layers()) != _scene_layer_before: _scene_revision_fail('view layer visibility changed')
if _scene_allow_camera_edit:
    for _obj in bpy.data.objects:
        if _obj.type == 'CAMERA' and _obj.data is not None:
            if _obj.data.type == 'PERSP' and not (14.0 <= float(_obj.data.lens) <= 120.0):
                _scene_revision_fail(f'camera {_obj.name} lens {_obj.data.lens:.1f}mm outside [14, 120]mm')
            if abs(float(_obj.data.shift_x)) > 0.08 + 1e-6 or abs(float(_obj.data.shift_y)) > 0.08 + 1e-6:
                _scene_revision_fail(f'camera {_obj.name} shift ({_obj.data.shift_x:.3f}, {_obj.data.shift_y:.3f}) exceeds 0.08')
if _scene_pointer(bpy.context.scene) != _scene_scene_pointer or _scene_digest([
        _scene_pointer(bpy.context.scene.camera),_scene_pointer(bpy.context.scene.world),
        _scene_rna(bpy.context.scene.render),_scene_rna(bpy.context.scene.view_settings),
        _scene_rna(bpy.context.scene.display_settings),_scene_tree(getattr(bpy.context.scene,'node_tree',None)),
        getattr(bpy.context.scene,'use_nodes',False),_scene_pointer(getattr(bpy.context.scene,'compositing_node_group',None))]) != _scene_scene_before:
    _scene_revision_fail('main camera, crop or scene appearance changed')
`];
}

export function inspectObjectCode(path: string, name: string): string {
  return `
bpy.ops.wm.open_mainfile(filepath=${JSON.stringify(path)})
obj = bpy.data.objects.get(${JSON.stringify(name)})
if obj is None:
    raise RuntimeError("Object not found: " + ${JSON.stringify(name)})
result = {
    "name": obj.name, "type": obj.type,
    "parent": obj.parent.name if obj.parent else None,
    "location": list(obj.location), "dimensions": list(obj.dimensions),
    "scale": list(obj.scale), "rotationMode": obj.rotation_mode,
    "rotationEuler": list(obj.rotation_euler),
    "rotationQuaternion": list(obj.rotation_quaternion),
    "matrixWorld": [list(row) for row in obj.matrix_world],
    "polygonCount": len(obj.data.polygons) if obj.type == "MESH" else None,
    "materials": [slot.material.name if slot.material else None for slot in obj.material_slots],
}
`;
}

export function structuralShadingCode(): string {
  return `
for obj in bpy.context.scene.objects:
    materials = [slot.material for slot in obj.material_slots] if obj.type == 'MESH' else []
    if materials and all(m and m.use_nodes and any(n.type=='OUTPUT_MATERIAL' and n.is_active_output and n.inputs['Volume'].is_linked and not n.inputs['Surface'].is_linked for n in m.node_tree.nodes) for m in materials):
        obj.hide_render = True
scene = bpy.context.scene
scene.render.engine = 'BLENDER_WORKBENCH'
scene.display.shading.light = 'STUDIO'
scene.display.shading.color_type = 'SINGLE'
scene.display.shading.single_color = (0.7, 0.7, 0.7)
scene.display.shading.background_type = 'VIEWPORT'
scene.display.shading.background_color = (0.08, 0.08, 0.08)
scene.display.shading.show_xray = False
scene.display.shading.show_shadows = True
scene.display.shading.show_cavity = True
scene.view_settings.view_transform = 'Standard'
scene.view_settings.look = 'None'
scene.view_settings.exposure = 0
scene.view_settings.gamma = 1
scene.render.film_transparent = False
scene.render.image_settings.color_mode = 'BW'
scene.use_nodes = False
`;
}

export function renderCode(path: string, structural = false): string {
  return `
if bpy.context.scene.camera is None:
    raise RuntimeError("Set an active camera before rendering.")
${structural ? structuralShadingCode() : ""}
bpy.context.scene.render.image_settings.file_format = "PNG"
bpy.context.scene.render.filepath = ${JSON.stringify(path)}
bpy.ops.render.render(write_still=True)
`;
}

// Render material response under radiometrically neutral illumination without saving or
// changing semantic material slots. Scale-invariant SUN lights + 0.65 ambient world yield
// ~1.0 reflected radiance on diffuse albedo so a 0.5 albedo renders accurately across both
// tabletop props and kilometer-scale landscapes.
export function materialDiagnosticCode(path: string): string {
  return `
import math as _diag_math
from mathutils import Vector as _DiagVector
_diag_scene = bpy.context.scene
_diag_world = _diag_scene.world
_diag_lights = [(o, o.hide_render) for o in _diag_scene.objects if o.type == 'LIGHT']
_diag_settings = (
    _diag_scene.view_settings.view_transform,
    _diag_scene.view_settings.look,
    _diag_scene.view_settings.exposure,
    _diag_scene.view_settings.gamma,
    _diag_scene.render.filepath,
    _diag_scene.use_nodes,
    _diag_scene.render.use_compositing,
)
_diag_created = []
_diag_neutral = bpy.data.worlds.new("Material diagnostic world")
try:
    for _obj, _hidden in _diag_lights:
        _obj.hide_render = True
    _diag_neutral.use_nodes = True
    _diag_bg = _diag_neutral.node_tree.nodes.get('Background')
    _diag_bg.inputs['Color'].default_value = (1, 1, 1, 1)
    _diag_bg.inputs['Strength'].default_value = 0.65
    _diag_scene.world = _diag_neutral
    try:
        _diag_scene.view_settings.view_transform = 'Standard'
        _diag_scene.view_settings.look = 'None'
    except Exception:
        pass
    _diag_scene.view_settings.exposure = 0.0
    _diag_scene.view_settings.gamma = 1.0
    _diag_scene.use_nodes = False
    _diag_scene.render.use_compositing = False
    for _diag_dir, _diag_energy, _diag_angle in [
        ((1.0, -1.0, 1.5), 1.1, 30.0),
        ((-1.0, 0.5, 1.2), 0.45, 45.0),
    ]:
        _diag_data = bpy.data.lights.new("Material diagnostic light", 'SUN')
        _diag_data.color = (1.0, 1.0, 1.0)
        _diag_data.energy = _diag_energy
        _diag_data.angle = _diag_math.radians(_diag_angle)
        _diag_obj = bpy.data.objects.new("Material diagnostic light", _diag_data)
        _diag_created.append((_diag_obj, _diag_data))
        _diag_scene.collection.objects.link(_diag_obj)
        _diag_obj.rotation_euler = (-_DiagVector(_diag_dir)).normalized().to_track_quat('-Z', 'Y').to_euler()
    ${renderCode(path).trim().split("\n").join("\n    ")}
finally:
    _diag_scene.world = _diag_world
    for _obj, _hidden in _diag_lights:
        _obj.hide_render = _hidden
    for _obj, _data in _diag_created:
        bpy.data.objects.remove(_obj, do_unlink=True)
        bpy.data.lights.remove(_data)
    bpy.data.worlds.remove(_diag_neutral)
    (
        _diag_vt,
        _diag_look,
        _diag_scene.view_settings.exposure,
        _diag_scene.view_settings.gamma,
        _diag_scene.render.filepath,
        _diag_scene.use_nodes,
        _diag_scene.render.use_compositing,
    ) = _diag_settings
    try:
        _diag_scene.view_settings.view_transform = _diag_vt
        _diag_scene.view_settings.look = _diag_look
    except Exception:
        pass
`;
}

export function referencePngCacheCode(items: { source: string; output: string }[]): string {
  if (!items.length) return "";
  return `
import os as _refcache_os
for _refcache_item in ${JSON.stringify(items)}:
    if not _refcache_os.path.exists(_refcache_item["output"]):
        _refcache_img = bpy.data.images.load(_refcache_item["source"], check_existing=False)
        try:
            if min(_refcache_img.size) > 0:
                _refcache_img.file_format = 'PNG'
                _refcache_img.filepath_raw = _refcache_item["output"]
                _refcache_img.save()
        finally:
            bpy.data.images.remove(_refcache_img)
`;
}

export function referenceCamerasCode(names: string[]): string {
  if (!names.length) return "";
  return `
_reference_scene = bpy.context.scene
_reference_cameras = [_reference_scene.objects.get(name) for name in ${JSON.stringify(names)}]
_missing_cameras = [name for name, camera in zip(${JSON.stringify(names)}, _reference_cameras)
                    if camera is None or camera.type != "CAMERA"]
if _missing_cameras:
    raise RuntimeError("Create a camera for each reference: " + ", ".join(_missing_cameras))
for _cam_name, _cam_obj in zip(${JSON.stringify(names)}, _reference_cameras):
    _cd = _cam_obj.data
    _sx = float(getattr(_cd, "shift_x", 0.0))
    _sy = float(getattr(_cd, "shift_y", 0.0))
    if abs(_sx) > 0.08 or abs(_sy) > 0.08:
        raise RuntimeError(f"Camera intrinsics violation on {_cam_name}: abs(shift_x) and abs(shift_y) must be <= 0.08 (got shift_x={_sx:.3f}, shift_y={_sy:.3f}); solve 3D camera pose instead of shifting the projection plane.")
    if getattr(_cd, "type", "PERSP") == "PERSP":
        _lens = float(getattr(_cd, "lens", 50.0))
        if not (14.0 <= _lens <= 120.0):
            raise RuntimeError(f"Camera intrinsics violation on {_cam_name}: perspective lens must stay within [14, 120] mm (got {_lens:.1f}mm).")
_reference_scene.camera = _reference_cameras[0]
`;
}

export function referenceRendersCode(
  shots: { cameraName: string; image: string; output: string }[],
  options: { maxEdge?: number; maxSamples?: number } = {},
): string {
  if (!shots.length) return "";
  const maxEdge = Math.max(64, Math.trunc(options.maxEdge ?? 512));
  const maxSamples = Math.max(1, Math.trunc(options.maxSamples ?? 8));
  return `
_reference_scene = bpy.context.scene
_reference_render = _reference_scene.render
_original_camera = _reference_scene.camera
_original_frame = (_reference_render.resolution_x, _reference_render.resolution_y,
                   _reference_render.resolution_percentage, _reference_render.pixel_aspect_x,
                   _reference_render.pixel_aspect_y, _reference_render.filepath)
_original_samples = _reference_scene.cycles.samples
try:
    _reference_render.resolution_percentage = 100
    _reference_render.pixel_aspect_x = _reference_render.pixel_aspect_y = 1
    _reference_scene.cycles.samples = min(_original_samples, ${maxSamples})
    for _shot in ${JSON.stringify(shots)}:
        _image = bpy.data.images.load(_shot["image"], check_existing=False)
        try:
            _width, _height = _image.size
        finally:
            bpy.data.images.remove(_image)
        _scale = min(1, ${maxEdge} / max(_width, _height))
        _reference_render.resolution_x = max(4, round(_width * _scale))
        _reference_render.resolution_y = max(4, round(_height * _scale))
        _reference_scene.camera = _reference_scene.objects[_shot["cameraName"]]
        _reference_render.filepath = _shot["output"]
        bpy.ops.render.render(write_still=True)
finally:
    _reference_scene.camera = _original_camera
    (_reference_render.resolution_x, _reference_render.resolution_y,
     _reference_render.resolution_percentage, _reference_render.pixel_aspect_x,
     _reference_render.pixel_aspect_y, _reference_render.filepath) = _original_frame
    _reference_scene.cycles.samples = _original_samples
`;
}

export function texturedReferenceRendersCode(shots: { cameraName: string; image: string; output: string }[]): string {
  if (!shots.length) return "";
  return `
_tex_scene = bpy.context.scene
_tex_render = _tex_scene.render
_tex_shading = _tex_scene.display.shading
_tex_orig_cam = _tex_scene.camera
_tex_orig_engine = _tex_render.engine
_tex_orig_color_mode = _tex_render.image_settings.color_mode
_tex_orig_color_type = _tex_shading.color_type
_tex_orig_light = _tex_shading.light
_tex_orig_bg_type = _tex_shading.background_type
_tex_orig_bg_color = tuple(_tex_shading.background_color)
_tex_orig_frame = (_tex_render.resolution_x, _tex_render.resolution_y,
                   _tex_render.resolution_percentage, _tex_render.pixel_aspect_x,
                   _tex_render.pixel_aspect_y, _tex_render.filepath)
_tex_orig_diffuse = {}
def _tex_resolve_rgba(sock, depth=0):
    if sock is None or depth > 6:
        return None
    if not sock.is_linked:
        dv = getattr(sock, "default_value", None)
        if dv is not None and hasattr(dv, "__len__") and len(dv) >= 3:
            return (float(dv[0]), float(dv[1]), float(dv[2]), 1.0)
        return None
    fn = sock.links[0].from_node
    nt = fn.type
    if nt == 'VALTORGB' and getattr(fn, "color_ramp", None):
        elems = list(fn.color_ramp.elements)
        if elems:
            n = len(elems)
            return (
                sum(float(e.color[0]) for e in elems) / n,
                sum(float(e.color[1]) for e in elems) / n,
                sum(float(e.color[2]) for e in elems) / n,
                1.0,
            )
    if nt == 'RGB' and fn.outputs:
        dv = fn.outputs[0].default_value
        return (float(dv[0]), float(dv[1]), float(dv[2]), 1.0)
    if nt in {'MIX', 'MIX_RGB'}:
        cols = []
        for inp in fn.inputs:
            if getattr(inp, "type", "") == 'RGBA':
                c = _tex_resolve_rgba(inp, depth + 1)
                if c is not None:
                    cols.append(c)
        if cols:
            n = len(cols)
            return (sum(c[0] for c in cols) / n, sum(c[1] for c in cols) / n, sum(c[2] for c in cols) / n, 1.0)
    for inp in fn.inputs:
        if getattr(inp, "type", "") == 'RGBA':
            c = _tex_resolve_rgba(inp, depth + 1)
            if c is not None:
                return c
    return None
try:
    for _mat in bpy.data.materials:
        if _mat.use_nodes and _mat.node_tree:
            _has_img_tex = any(n.type == 'TEX_IMAGE' and getattr(n, 'image', None) is not None for n in _mat.node_tree.nodes)
            if _has_img_tex:
                continue
            for _node in _mat.node_tree.nodes:
                if _node.type == 'BSDF_PRINCIPLED' and 'Base Color' in _node.inputs:
                    _bc = _tex_resolve_rgba(_node.inputs['Base Color'])
                    _dc = tuple(_mat.diffuse_color)
                    if _bc is not None and abs(_dc[0] - 0.8) < 0.02 and abs(_dc[1] - 0.8) < 0.02 and abs(_dc[2] - 0.8) < 0.02:
                        _tex_orig_diffuse[_mat.name] = _dc
                        _mat.diffuse_color = _bc
                    break
    _tex_render.engine = 'BLENDER_WORKBENCH'
    _tex_shading.light = 'STUDIO'
    try:
        _tex_shading.color_type = 'TEXTURE'
    except TypeError:
        _tex_shading.color_type = 'MATERIAL'
    _tex_shading.background_type = 'VIEWPORT'
    _tex_shading.background_color = (0.16, 0.20, 0.26)
    _tex_render.image_settings.file_format = 'PNG'
    _tex_render.image_settings.color_mode = 'RGB'
    _tex_render.resolution_percentage = 100
    _tex_render.pixel_aspect_x = _tex_render.pixel_aspect_y = 1
    for _shot in ${JSON.stringify(shots)}:
        _cam = _tex_scene.objects.get(_shot["cameraName"]) if _shot["cameraName"] else _tex_orig_cam
        if _cam is None or _cam.type != "CAMERA":
            continue
        _image = bpy.data.images.load(_shot["image"], check_existing=False)
        try:
            _width, _height = _image.size
        finally:
            bpy.data.images.remove(_image)
        _scale = min(1, 768 / max(_width, _height))
        _tex_render.resolution_x = max(4, round(_width * _scale))
        _tex_render.resolution_y = max(4, round(_height * _scale))
        _tex_scene.camera = _cam
        _tex_render.filepath = _shot["output"]
        bpy.ops.render.render(write_still=True)
finally:
    for _mname, _dc in _tex_orig_diffuse.items():
        _m = bpy.data.materials.get(_mname)
        if _m is not None:
            _m.diffuse_color = _dc
    _tex_scene.camera = _tex_orig_cam
    _tex_render.engine = _tex_orig_engine
    _tex_render.image_settings.color_mode = _tex_orig_color_mode
    _tex_shading.color_type = _tex_orig_color_type
    _tex_shading.light = _tex_orig_light
    _tex_shading.background_type = _tex_orig_bg_type
    _tex_shading.background_color = _tex_orig_bg_color
    (_tex_render.resolution_x, _tex_render.resolution_y,
     _tex_render.resolution_percentage, _tex_render.pixel_aspect_x,
     _tex_render.pixel_aspect_y, _tex_render.filepath) = _tex_orig_frame
`;
}

export function assetPreflightRenderCode(
  glbPath: string,
  tilePaths: [string, string, string, string],
): string {
  return `
import bpy
from mathutils import Vector

bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=${JSON.stringify(glbPath)})
bpy.context.view_layer.update()

scene = bpy.context.scene
meshes = [o for o in scene.objects if o.type == 'MESH' and not o.hide_render]
points = [o.matrix_world @ Vector(c) for o in meshes for c in o.bound_box]
if not points:
    raise RuntimeError("Asset preflight found no visible mesh geometry in GLB.")
mins = Vector(tuple(min(p[i] for p in points) for i in range(3)))
maxs = Vector(tuple(max(p[i] for p in points) for i in range(3)))
dims = maxs - mins
center = (mins + maxs) / 2.0
radius = max((p - center).length for p in points)
radius = max(radius, 0.25)

scene.render.engine = 'BLENDER_WORKBENCH'
scene.display.shading.light = 'STUDIO'
try:
    scene.display.shading.color_type = 'TEXTURE'
except TypeError:
    scene.display.shading.color_type = 'MATERIAL'
scene.display.shading.background_type = 'VIEWPORT'
scene.display.shading.background_color = (0.14, 0.16, 0.20)
scene.display.shading.show_cavity = True
scene.render.image_settings.file_format = 'PNG'
scene.render.image_settings.color_mode = 'RGB'
scene.render.resolution_x = 256
scene.render.resolution_y = 256
scene.render.resolution_percentage = 100
scene.view_settings.view_transform = 'Standard'

cam_data = bpy.data.cameras.new('PreflightCam')
cam_data.clip_start = max(0.01, radius * 0.01)
cam_data.clip_end = max(100.0, radius * 20.0)
cam_obj = bpy.data.objects.new('PreflightCam', cam_data)
scene.collection.objects.link(cam_obj)
scene.camera = cam_obj

views = [
    ((0.0, -1.0, 0.12), ${JSON.stringify(tilePaths[0])}),
    ((1.0, 0.0, 0.12), ${JSON.stringify(tilePaths[1])}),
    ((0.0, 1.0, 0.12), ${JSON.stringify(tilePaths[2])}),
    ((0.85, -0.85, 0.55), ${JSON.stringify(tilePaths[3])}),
]
for direction, out_path in views:
    vec = Vector(direction).normalized()
    cam_obj.location = center + vec * radius * 2.85
    cam_obj.rotation_euler = (center - cam_obj.location).to_track_quat('-Z', 'Y').to_euler()
    cam_data.type = 'PERSP'
    cam_data.lens = 50.0
    scene.render.filepath = out_path
    bpy.ops.render.render(write_still=True)

dx, dy, dz = float(dims.x), float(dims.y), float(dims.z)
result = {
    "meshCount": len(meshes),
    "polygonCount": sum(len(o.data.polygons) for o in meshes),
    "dimensions": [round(dx, 4), round(dy, 4), round(dz, 4)],
    "aspectXY": round(dx / max(dy, 1e-6), 3),
    "aspectXZ": round(dx / max(dz, 1e-6), 3),
    "aspectYZ": round(dy / max(dz, 1e-6), 3),
    "tiles": ${JSON.stringify(tilePaths)},
}
`;
}
