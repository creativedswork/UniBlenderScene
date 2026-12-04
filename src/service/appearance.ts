import { z } from "zod";
import { PNG } from "pngjs";
import { referenceRendersCode, renderCode } from "./blender.js";
import type { ImageBox, REFERENCE_ASSETS } from "./store.js";

const name = z.string().min(1).max(256);
const value = z.union([z.number(), z.array(z.number()).min(2).max(4)]);
const socket = { node: name, socket: name, value };
const tweakSchema = z.discriminatedUnion("target", [
  z.object({ target: z.literal("materialInput"), material: name, ...socket }),
  z.object({ target: z.literal("worldInput"), ...socket }),
  z.object({ target: z.literal("light"), object: name, value,
    property: z.enum(["energy", "color", "size", "size_y", "shadow_soft_size", "angle", "spot_size", "spot_blend"]) }),
  z.object({ target: z.literal("exposure"), value: z.number() }),
  z.object({ target: z.literal("objectTransform"), object: name, value: z.array(z.number()).length(3),
    property: z.enum(["location", "rotation_euler", "scale"]) }),
]);
export const tweaksSchema = z.array(tweakSchema).min(1).max(30);
export const leapCodeSchema = z.string().min(1).max(120000);
export const appearanceCandidateSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("leap"), label: name, code: leapCodeSchema }),
  z.object({ mode: z.literal("tweak"), label: name, tweaks: tweaksSchema }),
]);
export type AppearanceCandidate = z.infer<typeof appearanceCandidateSchema>;
type Tweak = z.infer<typeof tweakSchema>;

export type AppearanceTarget = {
  id: string;
  criterionId: string;
  reference: typeof REFERENCE_ASSETS[number];
  targetBox: ImageBox;
  protectedBox: ImageBox;
  geometryNodeIds?: string[];
};

export type LightingHypothesis = {
  id: string;
  targetIds: string[];
  visibility: "visible" | "inferred";
  evidence: string;
};

export type AppearanceDiagnostic =
  | { kind: "lights_off"; lightId: string; objectNames: string[] }
  | { kind: "compositor_off" };

export type AppearanceFinding = {
  targetId: string;
  evidenceId: string;
  targetPassed: boolean;
  protectedPassed: boolean;
  lightingAssessment?: { lightId: string; status: "supported" | "uncertain" | "rejected"; observation: string };
};

type RegionValues = { p50: number; p90: number };

export type AppearanceEvidence = {
  id: string;
  targetId: string;
  file: string;
  diagnostic?: AppearanceDiagnostic;
  columns: { label: string; target: RegionValues; protected: RegionValues }[];
  inspected?: boolean;
};

export function tweakCode(tweaks: Tweak[]): string {
  return `
def _apply_tweak(change):
    kind = change['target']
    scene = bpy.context.scene
    if kind in ('materialInput', 'worldInput'):
        owner = bpy.data.materials.get(change['material']) if kind == 'materialInput' else scene.world
        node = owner.node_tree.nodes.get(change['node']) if owner and owner.node_tree else None
        inputs = [s for s in node.inputs if s.identifier == change['socket']] if node else []
        if not inputs and node:
            inputs = [s for s in node.inputs if s.name == change['socket']]
        if len(inputs) != 1 or inputs[0].is_linked:
            raise ValueError('Tweak needs one existing unlinked input: ' + change['node'] + ' / ' + change['socket'])
        target, prop = inputs[0], 'default_value'
    elif kind == 'exposure':
        target, prop = scene.view_settings, 'exposure'
    else:
        obj = scene.objects.get(change['object'])
        if obj is None or (kind == 'light' and obj.type != 'LIGHT'):
            raise ValueError('Tweak target is missing or has the wrong type: ' + change['object'])
        target, prop = (obj.data if kind == 'light' else obj), change['property']
        if prop == 'rotation_euler' and obj.rotation_mode in {'QUATERNION', 'AXIS_ANGLE'}:
            raise ValueError('Tweak rotation_euler requires an existing Euler rotation mode')
    spec = target.bl_rna.properties.get(prop)
    value = change['value']
    if not spec or spec.is_readonly or spec.type not in {'FLOAT', 'INT'}:
        raise ValueError('Tweak needs a writable numeric property: ' + prop)
    values = value if isinstance(value, list) else [value]
    if spec.is_array != isinstance(value, list) or (spec.is_array and spec.array_length != len(values)):
        raise ValueError('Tweak value must match the property dimensions: ' + prop)
    if any(v < spec.hard_min or v > spec.hard_max or (spec.type == 'INT' and int(v) != v) for v in values):
        raise ValueError('Tweak value is outside the property range: ' + prop)
    if spec.type == 'INT':
        value = [int(v) for v in values] if spec.is_array else int(value)
    setattr(target, prop, value)

for _change in ${JSON.stringify(tweaks)}:
    _apply_tweak(_change)
`;
}

export function comparisonFrameCode(): string {
  return `
def _appearance_frame():
    s = bpy.context.scene
    r = s.render
    return (s.name, s.frame_current, s.frame_subframe, s.camera.name if s.camera else None,
            r.engine, r.resolution_x, r.resolution_y, r.resolution_percentage,
            r.pixel_aspect_x, r.pixel_aspect_y, r.use_border, r.use_crop_to_border,
            r.border_min_x, r.border_min_y, r.border_max_x, r.border_max_y,
            s.cycles.samples, s.cycles.seed)
`;
}

export function appearancePreviewCode(path: string): string {
  return `
_r = bpy.context.scene.render
_scale = min(_r.resolution_percentage / 100, 512 / max(_r.resolution_x, _r.resolution_y))
_r.resolution_x = max(4, int(_r.resolution_x * _scale))
_r.resolution_y = max(4, int(_r.resolution_y * _scale))
_r.resolution_percentage = 100
bpy.context.scene.cycles.samples = min(bpy.context.scene.cycles.samples, 8)
${renderCode(path)}
`;
}

export function appearanceDiagnosticCode(
  baseline: string,
  variant: string,
  diagnostic: AppearanceDiagnostic,
  camera?: { cameraName: string; image: string },
): string {
  const paired = (output: string) => camera ? referenceRendersCode([{ ...camera, output }]) : undefined;
  const toggle = diagnostic.kind === "lights_off" ? `
_lights = [_scene.objects.get(name) for name in ${JSON.stringify(diagnostic.objectNames)}]
if any(obj is None or obj.type != 'LIGHT' or obj.hide_render for obj in _lights):
    raise ValueError("Diagnostic requires visible Blender light objects in the selected scene.")
` : "";
  const change = diagnostic.kind === "lights_off" ? `
for _light in _lights:
    _light.hide_render = True
` : "_scene.render.use_compositing = False";
  return `
_scene = bpy.context.scene
${toggle}
${paired(baseline) ?? appearancePreviewCode(baseline)}
${change}
${paired(variant) ?? renderCode(variant)}
`;
}

export function buildAppearanceEvidence(
  sources: { label: string; image: PNG }[],
  target: AppearanceTarget,
): { png: Buffer; columns: AppearanceEvidence["columns"] } {
  const tile = 300, height = 180, gap = 8;
  const output = new PNG({ width: sources.length * (tile + gap) + gap, height: 2 * height + 3 * gap });
  const background = [0x13, 0x1a, 0x25] as const;
  for (let index = 0; index < output.data.length; index += 4) {
    output.data.writeUInt32BE(0x131a25ff, index);
  }
  const boxes = [target.targetBox, target.protectedBox] as const;
  const columns = sources.map(({ label, image }, column) => {
    const values = boxes.map(([left, top, right, bottom], row) => {
      const ratio = (right - left) * image.width / ((bottom - top) * image.height);
      const width = Math.max(1, Math.min(tile, Math.round(height * ratio)));
      const rows = Math.max(1, Math.min(height, Math.round(tile / ratio)));
      const xOffset = gap + column * (tile + gap) + Math.floor((tile - width) / 2);
      const yOffset = gap + row * (height + gap) + Math.floor((height - rows) / 2);
      const histogram = new Uint32Array(256);
      for (let y = 0; y < rows; y++) {
        const sourceY = Math.min(image.height - 1, Math.floor((top + (bottom - top) * (y + 0.5) / rows) * image.height));
        for (let x = 0; x < width; x++) {
          const sourceX = Math.min(image.width - 1, Math.floor((left + (right - left) * (x + 0.5) / width) * image.width));
          const index = (sourceY * image.width + sourceX) * 4;
          const out = ((y + yOffset) * output.width + x + xOffset) * 4;
          const alpha = image.data[index + 3]! / 255;
          for (let channel = 0; channel < 3; channel++) {
            output.data[out + channel] = Math.round(image.data[index + channel]! * alpha + background[channel]! * (1 - alpha));
          }
          const luma = Math.round(0.2126 * output.data[out]! + 0.7152 * output.data[out + 1]! + 0.0722 * output.data[out + 2]!);
          histogram[luma] = histogram[luma]! + 1;
        }
      }
      function percentile(fraction: number): number {
        let seen = 0;
        for (let i = 0; i < histogram.length; i++) {
          seen += histogram[i]!;
          if (seen >= width * rows * fraction) return i;
        }
        return 255;
      }
      return { p50: percentile(0.5), p90: percentile(0.9) };
    });
    return { label, target: values[0]!, protected: values[1]! };
  });
  return { png: PNG.sync.write(output), columns };
}
