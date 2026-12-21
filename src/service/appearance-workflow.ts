export const stageNames = [
  "layout", "geometry", "composition", "materials_base", "lighting_base", "appearance", "materials", "lighting", "final",
] as const;
export type StageName = typeof stageNames[number];
export type AppearanceStage = "materials_base" | "lighting_base" | "appearance" | "materials" | "lighting";
export type Criterion = { id: string; description: string; severity: "blocker" | "major" | "minor"; scope?: "global" | "local" };

export function isAppearanceStage(phase?: string | null): phase is AppearanceStage {
  return ["materials_base", "lighting_base", "appearance", "materials", "lighting"].includes(phase ?? "");
}

export function validStageOrder(names: readonly StageName[]): boolean {
  const coupled = names.some(name => ["materials_base", "lighting_base", "appearance"].includes(name));
  const order = coupled
    ? ["layout", "geometry", "composition", "materials_base", "lighting_base", "appearance", "final"]
    : ["layout", "geometry", "composition", "materials", "lighting", "final"];
  return names.length > 0 && names.at(-1) === "final" && new Set(names).size === names.length &&
    names.every((name, index) => order.includes(name) &&
      (index === 0 || order.indexOf(name) > order.indexOf(names[index - 1]!))) &&
    (!coupled || ["materials_base", "lighting_base", "appearance"].every(name => names.includes(name as StageName)));
}

export function activeCriterionIds(criteria: Criterion[], stage?: { name: StageName; criterionIds: string[] }): string[] {
  if (!stage || stage.name === "final") return criteria.map(item => item.id);
  const global = ["lighting_base", "appearance", "materials", "lighting"].includes(stage.name)
    ? criteria.filter(item => item.scope === "global").map(item => item.id) : [];
  return [...new Set([...stage.criterionIds, ...global])];
}

export function globalRegressed(criteria: Criterion[], current: { criteria: { id: string; passed: boolean }[] },
  baseline: { criteria: { id: string; passed: boolean }[] }): boolean {
  return criteria.some(criterion => criterion.scope === "global" &&
    baseline.criteria.some(item => item.id === criterion.id && item.passed) &&
    !current.criteria.some(item => item.id === criterion.id && item.passed));
}
