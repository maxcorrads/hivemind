/** Raster images a browser draws without running anything; SVG is not one of them (it can carry script). */
export const INLINE_IMAGE_MIMES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;
/** Video a `<video>` element plays; Safari and WebKit also play QuickTime. */
export const INLINE_VIDEO_MIMES = ["video/mp4", "video/webm", "video/quicktime"] as const;
/** Audio an `<audio>` element plays. */
export const INLINE_AUDIO_MIMES = ["audio/mpeg", "audio/mp4", "audio/wav", "audio/ogg", "audio/webm"] as const;
/**
 * The only types served inline from the Human UI's origin. Any other type downloads as
 * application/octet-stream, so an HTML or SVG attachment never runs with the Human's powers.
 * Media runs no script, like raster images.
 */
export const INLINE_MIMES = [
  ...INLINE_IMAGE_MIMES, ...INLINE_VIDEO_MIMES, ...INLINE_AUDIO_MIMES, "application/pdf", "text/plain",
] as const;

const BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".log": "text/plain",
  ".csv": "text/csv",
  ".json": "application/json",
  ".zip": "application/zip",
  ".md": "text/markdown",
  ".html": "text/html",
  ".htm": "text/html",
  ".svg": "image/svg+xml",
  ".xml": "application/xml",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".gz": "application/gzip",
  ".tgz": "application/gzip",
  ".tar": "application/x-tar",
  ".heic": "image/heic",
  ".tif": "image/tiff",
  ".tiff": "image/tiff",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

/** Other names browsers and phones give the media types above (Chrome and Safari send `audio/x-m4a` for .m4a). */
const ALIASES: Record<string, string> = {
  "audio/x-m4a": "audio/mp4",
  "audio/m4a": "audio/mp4",
  "audio/x-wav": "audio/wav",
  "audio/wave": "audio/wav",
  "audio/vnd.wave": "audio/wav",
  "audio/mp3": "audio/mpeg",
  "video/x-m4v": "video/mp4",
};

/** The type a preview list knows for `mime`: an alias becomes its usual name. */
export function canonicalMime(mime: string): string {
  return ALIASES[mime] ?? mime;
}

const MIME = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/;

/** A bare `type/subtype`, lowercase and without parameters: the only form stored and echoed in headers. */
export function isValidMime(mime: string): boolean {
  return MIME.test(mime);
}

export function isInlineMime(mime: string): boolean {
  return (INLINE_MIMES as readonly string[]).includes(canonicalMime(mime));
}

export function isInlineImageMime(mime: string): boolean {
  return (INLINE_IMAGE_MIMES as readonly string[]).includes(canonicalMime(mime));
}

export function isInlineVideoMime(mime: string): boolean {
  return (INLINE_VIDEO_MIMES as readonly string[]).includes(canonicalMime(mime));
}

export function isInlineAudioMime(mime: string): boolean {
  return (INLINE_AUDIO_MIMES as readonly string[]).includes(canonicalMime(mime));
}

export function guessMime(name: string): string {
  const ext = name.includes(".") ? `.${name.split(".").pop()?.toLowerCase()}` : "";
  return BY_EXT[ext] ?? "application/octet-stream";
}

/** The sender's declared type when it is a real one, else a guess from the name; any type is accepted. */
export function resolveUploadMime(mime: string | undefined | null, name: string): string {
  const essence = (mime ?? "").split(";")[0]!.trim().toLowerCase();
  if (isValidMime(essence) && essence !== "application/octet-stream") return canonicalMime(essence);
  return guessMime(name || "paste.png");
}
