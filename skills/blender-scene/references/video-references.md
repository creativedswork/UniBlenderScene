# Select scene references from video

When the user provides a video to build a scene, select the reference frames
before `scene_create`. Use any explicitly requested timestamp or viewpoint
as the selection target.

1. Call `scene_video_frames` with the video attachment. Pass its absolute
   `local_path` on the service host under `LOCAL_REFERENCE_ROOTS`, or the
   host-provided `download_url` and `file_id`. The service needs `ffmpeg` and
   `ffprobe` on its PATH. Omit `timestamps` to sample across the clip, or
   supply seek times for a targeted pass. If the host exposes neither source,
   ask for an accessible copy of the video. If extraction fails, resolve the
   reported prerequisite or ask for a playable clip.
2. Inspect the contact sheet. Match tiles to `frames` using the 1-based
   `row` and `column`. Choose a clear wide view of the requested scene for
   primary framing. Add clear angles that show shared landmarks, reveal
   occluded geometry or establish depth. Skip motion blur, near duplicates
   and cuts to another location. Use one frame if it is the only usable view.
   Handle different object states using the scene interpretation procedure.
3. Pass the selected IDs in `scene_create.references` as
   `{ "video_frame": "<frameId>" }`, with a total of up to six views.
   For video-only input, put the primary frame first. With still images,
   preserve their upload order and append the selected video frames. Omit
   `attachmentNumber` in lists containing frames. Copy the user request
   verbatim to `scene_create.prompt`.
4. Check the stored references and camera assignments with `scene_get`.
   Describe the decoded timestamps and what each view contributes. Use the
   saved frames for planning, paired Blender cameras and visual review.
