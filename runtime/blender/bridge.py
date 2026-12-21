"""Run inside Blender; execute all bpy work on Blender's main thread."""

import argparse
import ast
import json
import os
import queue
import socketserver
import sys
import threading

import bpy

_RUNTIME_DIR = os.path.dirname(os.path.abspath(__file__))
if _RUNTIME_DIR not in sys.path:
    sys.path.insert(0, _RUNTIME_DIR)

try:
    import scene_utils as _scene_utils_module
except Exception:
    _scene_utils_module = None

_BAD_JSON_LITERALS = {"true": "True", "false": "False", "null": "None", "undefined": "None"}
_DEPRECATED_ATTRS = {
    "use_auto_smooth": "Removed in Blender 4.1+; use scene_utils.cleanup_mesh(obj, crease_angle_deg=35).",
    "calc_normals_split": "Removed in Blender 4.1+; corner normals are computed automatically.",
}


def _ast_preflight(code):
    """M16: Fast Python AST static preflight catching syntax, bare JSON literals, and removed APIs."""
    try:
        tree = ast.parse(code, filename="<uni-blender-scene>", mode="exec")
    except SyntaxError as err:
        raise SyntaxError(f"Python preflight syntax error at line {err.lineno}: {err.msg}") from err

    bound_names = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Store):
            bound_names.add(node.id)
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            bound_names.add(node.name)
            for arg in list(node.args.posonlyargs) + list(node.args.args) + list(node.args.kwonlyargs):
                bound_names.add(arg.arg)
            if node.args.vararg:
                bound_names.add(node.args.vararg.arg)
            if node.args.kwarg:
                bound_names.add(node.args.kwarg.arg)
        elif isinstance(node, (ast.Import, ast.ImportFrom)):
            for alias in node.names:
                bound_names.add(alias.asname or alias.name.split(".")[0])

    for node in ast.walk(tree):
        if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load):
            if node.id in _BAD_JSON_LITERALS and node.id not in bound_names:
                raise NameError(
                    f"Python preflight rejected bare JSON literal '{node.id}' at line {getattr(node, 'lineno', '?')}; "
                    f"use Python '{_BAD_JSON_LITERALS[node.id]}' instead."
                )
        elif isinstance(node, ast.Attribute) and node.attr in _DEPRECATED_ATTRS:
            raise AttributeError(
                f"Python preflight rejected deprecated Blender API '.{node.attr}' at line {getattr(node, 'lineno', '?')}: "
                f"{_DEPRECATED_ATTRS[node.attr]}"
            )
    return compile(tree, "<uni-blender-scene>", "exec")


requests = queue.Queue()


class Handler(socketserver.BaseRequestHandler):
    def handle(self):
        self.request.settimeout(600)
        data = bytearray()
        while b"\0" not in data:
            chunk = self.request.recv(65536)
            if not chunk:
                return
            data.extend(chunk)
            if len(data) > 2 * 1024 * 1024:
                return
        response = queue.Queue(maxsize=1)
        try:
            request = json.loads(data.split(b"\0", 1)[0])
            if request.get("type") != "execute" or not isinstance(request.get("code"), str):
                raise ValueError("Expected an execute request with Python code.")
            requests.put((request["code"], response))
            result = response.get(timeout=590)
        except Exception as error:
            result = {"status": "error", "message": str(error)}
        self.request.sendall(json.dumps(result, allow_nan=False).encode() + b"\0")


class Server(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True


def execute_one(item):
    code, response = item
    try:
        compiled = _ast_preflight(code)
        namespace = {"bpy": bpy, "result": {}}
        if _scene_utils_module is not None:
            namespace["scene_utils"] = _scene_utils_module
        exec(compiled, namespace)
        result = namespace.get("result", {})
        json.dumps(result, allow_nan=False)
        response.put({"status": "ok", "result": result})
    except Exception as error:
        response.put({"status": "error", "message": f"{type(error).__name__}: {error}"})


def process_pending():
    while not requests.empty():
        execute_one(requests.get_nowait())
    return 0.05


arguments = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--port", type=int, default=9877)
args = parser.parse_args(arguments)
server = Server(("127.0.0.1", args.port), Handler)
threading.Thread(target=server.serve_forever, daemon=True).start()
print(f"UniBlenderScene bridge ready on 127.0.0.1:{args.port}", flush=True)

if bpy.app.background:
    while True:
        execute_one(requests.get())
else:
    bpy.app.timers.register(process_pending, persistent=True)
