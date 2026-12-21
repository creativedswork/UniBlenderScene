# Describe the target before construction

Use this procedure when interpreting new scene inputs or revising their meaning.
The host owns interpretation and the user-facing description. Keep construction,
plan freezing and production approval in the `blender-scene` workflow.

Use text and images together to improve construction understanding. The text
directs attention to easily missed visual details and supplements indistinct
objects with plausible identity, function and structural knowledge. Give the
construction model the relevant description alongside its reference views or
crops; do not leave this information only in a user-facing report.

## Derive the hierarchy from the inputs

1. Establish the target from the current request, original references and prior
   user decisions. For an existing reconstruction, distinguish target features
   from defects in its current work render. Preserve reference roles and numbering.
   Without images, distinguish requested features from proposed design choices.
2. Scan each view independently from foreground through background. Identify
   meaningful areas, visible subjects, distinctive components, surfaces and
   atmospheric effects. Also inspect boundaries, gaps and occluded edges for
   omitted subjects. A previous inventory is a starting point, not the coverage
   boundary.
3. Organize the result as whole scene → meaningful regions → objects or object
   groups → distinctive parts and surfaces. Choose regions by spatial or
   functional coherence. Add or omit levels as the scene requires; do not force
   a fixed depth, number of regions, object count or domain taxonomy.
4. Group repeated elements only when their identity and relevant traits agree.
   Describe unique silhouettes, roles and materially different instances
   separately. Treat continuous surfaces as continuous only when the evidence
   supports them. Resolve support, connection, access, containment, depth and
   occlusion before suggesting construction.
5. Match identities across views using shared shape, surroundings and relative
   position. Resolve inconsistent views under the policy below. A hidden
   part is not directly observed; label any reconstruction of it as inferred.
   A visible count is not automatically the total count.

For world construction, record the few spatial relationships that make the
scene recognizable and coherent. Identify its zones, their connections and
relative scale, and what should be visible from key positions. Treat compatible
references as evidence for those relationships. Identify any inferred layout
outside the frame and preserve it as adjustable design. Apply the camera
framing of a reference as a requirement when the user asks to match that view.

## Resolve multi-view conflicts

For reconstruction, use the stored primary reference as structural authority.
For world construction, resolve differences using the user's intent and a
coherent shared layout. Image 1 remains the default view. Explicit user corrections take precedence within their stated scope.
Inspect each view independently before merging observations. Similar appearance
alone does not establish that two subjects are the same object.

Classify differences by object and attribute:

| Difference | Decision |
| --- | --- |
| Perspective, occlusion, resolution or illumination explains it | Merge compatible evidence. Absence from a view is not proof of nonexistence. |
| Time, pose or operating state differs | Describe the alternatives and use the authorized target state; ask only if a consequential state remains undecided. |
| The same object's structure cannot satisfy both views | Select the coherent structure required by the user. In reconstruction, **default directly to the clearly visible primary-view (Image 1) structure** unless the user directs otherwise, record the auxiliary conflicting patch in `scene_plan.excludedRegions`, note the choice briefly, and proceed without pausing for pre-modeling confirmation. |
| The primary view hides a part | Supplement from auxiliary evidence only when support, connection, proportions and occlusion remain compatible with the primary structure. |
| The primary feature itself is unreadable or genuinely ambiguous | Only when Image 1 cannot determine the structure and multiple incompatible worlds are equally plausible, propose a concrete choice and ask before committing. Do **not** pause when Image 1 already shows a clear subject and only an auxiliary AI view drifts. |

Record each consequential conflict beside the relevant images or crops:
object/attribute, observations and locations in each view, classification,
selected interpretation, its authority, excluded feature and production impact.
Apply the selected interpretation without asking for approval again.
Do not average incompatible shapes, clone the same object into separate zones,
or move it between camera renders to satisfy mutually exclusive references.
Distinct vignettes are valid only when the evidence or user decision identifies
distinct places or objects.

Carry the selected interpretation into graph descriptions, relations,
`referenceInventory.visualTraits`, criteria and `referenceChecks`. Retain
incompatible observations in the conflict record rather than turning them into
additional required traits. Preserve compatible auxiliary details and checks.
Use the reference supporting each selected feature; never invent measured
coordinates for a feature absent from that image. Keep original image numbering,
camera roles and reference files.

Review against the selected target. Explain excluded reference differences in
evidence to distinguish them from defects against the selected world or required camera. Record auxiliary view conflict regions in `scene_plan.excludedRegions` so `depth_diff` masks them instead of injecting false mismatch hotspots, and set `referenceConsistency: "primary_anchored"` when auxiliary concept views have perspective drift. If mandatory per-view measurements or
an existing frozen check still require the excluded structure, report the
specific incompatible target and correct the plan through its authorized
workflow before construction. Do not raise tolerances, omit required evidence,
fabricate a match or edit stored state to bypass that limitation.

## Describe what matters at each level

Include the applicable dimensions below. Mark consequential missing evidence as
unknown; omit irrelevant dimensions rather than inventing details to fill cells.

| Dimension | Describe |
| --- | --- |
| Identity and extent | What this scene, region, object or component includes and where it appears. |
| Form and structure | Silhouette, proportions, orientation, component arrangement, attachment and visible scale cues. Separate relative estimates from measured dimensions. |
| Function | Plausible real-world or fictional use, and the visible features supporting that interpretation. Static appearance alone does not establish operation, occupancy, gameplay or traversability. |
| Style and context | Design language, plausible type or tradition, material treatment and condition. Prefer an evidence-supported broad class over an unsupported exact era, species, brand or substance. |
| Surface | Visible texture, color, roughness, layering, wear, vegetation or other defining finish. Color alone does not identify material. |
| Relationships | Support and contact, connections, inside/outside, relative depth, overlap, route continuity and visibility from the relevant views. |
| Visual role | Focal point, frame, scale cue, rhythm, depth layer, open space, contrast or mood. Distinguish this from practical function. |
| Production implication | Which observed features require separate geometry, surface treatment, lighting, effects or later verification. Describe the target here; use the owning asset workflow for implementation routing. |

At scene level, explain overall purpose, spatial organization, visual hierarchy
and atmosphere. At region level, explain how the area contributes to and connects
with the whole. At object level, explain identity and shape as well as placement.
At component level, explain how the part changes the object's structure, use or
recognition. Do not replace the lower levels with a general style paragraph.

For a detail likely to be missed, identify its view and location, describe the
specific shape, component or relationship to notice, and explain how it affects
construction. Prefer discriminating details over repeated generic adjectives.
The description need not specify dimensions or an automated test for every
detail; retain the image as evidence for its appearance.

## Identify the relationships that define the look

For a reference-led scene, include two to four defining relationships in the
interpretation before planning. Use fewer when the reference and request support
only a simpler target. Start with the primary reference and cross-check compatible
evidence in the auxiliary views. For each relationship, record a short ID,
reference and location, the regions or subjects involved, and a visible pass
condition. Describe an observable relationship, such as how a near silhouette
overlaps a distant landmark or how a lit surface separates from adjoining shadow.

For appearance, identify the area to match and an adjacent or otherwise related
area whose contrast, hue or readability must hold. Trace the visible effect from
its source through any opening or blocker to its receiver when supported. Mark
inferred sources explicitly. A window-light relationship could require a warm
patch on the floor with a readable, cooler adjacent wall. Name scale cues or
depth ordering for spatial relationships. Use these IDs in the planning handoff.

## Use knowledge as a reasoned interpretation

Separate four kinds of statements in the description:

- **Observed:** Features directly visible in a named reference or supplied input.
- **Inferred:** A domain interpretation, its supporting features, confidence
  (high, medium or low), and alternatives that could materially change the target.
- **User decided:** An explicit user requirement or correction, including its
  scope. Preserve it without asking the user to decide the same point again.
- **Unresolved:** A gap or conflict and its consequence for reconstruction.

Select relevant knowledge from the features being interpreted, such as structural
support, machine assembly, anatomy, ecology, material behavior or visual design.
These are examples, not a whitelist. When resolution or occlusion prevents clear
identification, use visible clues and domain knowledge to propose what the object
is, what it does and how its parts plausibly connect. Explain the supporting
clues and distinguish this completion from directly visible detail. Do not treat
missing pixels as a reason to omit useful functional or structural reasoning.
Keep unsupported exact identities, mechanisms and history unresolved. Offer
alternative readings only where they affect the user's decision.
Consult a reliable source when a consequential specialist claim is uncertain.

## Make the description reviewable

Deliver the hierarchy in the user's language with reference numbers and local
image crops or other visual evidence beside consequential judgments. Retain the
original images; label crops and annotations. For text-only inputs, identify the
prompt passage or user decision instead. A user-requested file must contain the
full description, not just the summary or a link to an unavailable inventory.

Collect only unresolved decisions that change identity, shape, relationships,
appearance, intended function or scope. Give the proposed interpretation and its
consequence so the user can confirm or correct it. Keep ordinary reversible
implementation choices within existing authorization. When the user asks to
review before construction, finish this concrete description, then wait for
confirmation. Approval applies to the described target, not unseen geometry.

After confirmation, carry relevant observations and decisions into existing plan
fields: graph descriptions and parents, independent relations, visual traits in
`referenceInventory` when required, observable criteria and their reference checks.
Carry the conflict decisions with them so construction and review use the same
target; preserve prior user corrections.
Preserve detail-attention cues and useful functional or structural explanations
in the construction handoff, paired with the corresponding images. Keep uncertain
features qualified; do not convert an inference into an exact
trait or claim a new service field or automatic approval check. Reopen only
affected interpretation when new evidence or user corrections change the target.

## Verify coverage and transfer

Re-scan every original view independently of the assembled hierarchy. For each
visible defining feature, check that the description includes it or explains its
uncertainty. Check that region connections and object support agree across views,
and that each consequential knowledge claim has visible support or a source.

For the plan verification pass, use the existing `coverage`, `hierarchy`,
`spatial` and `stage_checklists` items:

1. Annotate copies of each original reference with IDs for the relevant visible
   objects, parts and boundaries, and arrows or labels for their spatial
   relationships. Preserve the originals and reference numbering. Use local
   crops where boundaries or occlusion are difficult to see; mark inferred or
   unresolved content explicitly.
2. Compare these annotations with the latest stored plan. For each checklist
   item, cite the reference, annotation IDs and corresponding graph nodes,
   relations, visual traits or criteria in the existing evidence strings.
   Identify observed features and relationships that were retained, changed,
   omitted or merged. A group outline does not verify distinct objects or
   relationships inside it.
3. After a plan update, also compare the previous and current representations
   against the original annotations. Check descriptions and visual traits as
   well as IDs: retaining an ID does not establish that its defining information
   survived. Explain any replacement using reference evidence or a user decision.
4. Save and inspect the annotated comparison, and cite its path and annotation
   IDs in `referenceEvidence` and checklist evidence. Mark unsupported or
   unavailable comparisons as failed, record omissions in
   `unmappedVisualElements`, and return to planning. Record current results even
   when unchanged annotations are reused; do not inherit a previous pass.
   At planning time, verify reference-to-plan transfer. When reviewing existing
   geometry, additionally compare the corresponding render at the same framing;
   annotations or plan coverage alone do not establish geometry fidelity.

Before retaining a reusable rule, remove current-scene names, coordinates,
counts, materials, styles and specific user decisions. Store those in the scene's
description and plan. A different scene must derive its own hierarchy, inventory,
domain knowledge and unresolved decisions through the same procedure. Examples
or a single successful description do not establish cross-scene runtime success.
