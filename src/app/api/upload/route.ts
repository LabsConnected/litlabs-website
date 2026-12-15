// Media Upload API — Supabase Storage with localStorage fallback
import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import {
  getAdminSupabase,
  isAdminSupabaseConfigured,
} from "@/lib/supabase-admin";
import { newRequestId, jsonError } from "@/lib/api-route-helpers";
import { withRateLimit } from "@/lib/rate-limiter";
import { createHash } from "node:crypto";

// ── Route configuration ──────────────────────────────────────────
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Size limits by media type
const MAX_IMAGE_BYTES = 25 * 1024 * 1024; // 25 MB
const MAX_VIDEO_BYTES = 1024 * 1024 * 1024; // 1 GB
const MAX_AUDIO_BYTES = 250 * 1024 * 1024; // 250 MB
const MAX_DOCUMENT_BYTES = 100 * 1024 * 1024; // 100 MB
const MAX_CODE_BYTES = 10 * 1024 * 1024; // 10 MB
const MAX_ARCHIVE_BYTES = 500 * 1024 * 1024; // 500 MB

const IMAGE_MIME_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
  "image/svg+xml",
  "image/avif",
  "image/heic",
  "image/heif",
  "image/heic-sequence",
  "image/heif-sequence",
]);

const VIDEO_MIME_TYPES = new Set([
  "video/mp4",
  "video/webm",
  "video/quicktime",
  "video/x-matroska",
  "video/3gpp",
  "video/3gpp2",
]);

const AUDIO_MIME_TYPES = new Set([
  "audio/mpeg",
  "audio/mp3",
  "audio/wav",
  "audio/x-wav",
  "audio/m4a",
  "audio/x-m4a",
  "audio/webm",
  "audio/ogg",
  "audio/flac",
  "audio/aac",
  "audio/3gpp",
  "audio/3gpp2",
  "audio/amr",
  "audio/amr-wb",
]);

const DOCUMENT_MIME_TYPES = new Set([
  "application/pdf",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.ms-powerpoint",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "text/plain",
  "text/markdown",
  "text/csv",
  "application/json",
  "application/rtf",
  "text/html",
  "text/xml",
  "text/yaml",
  "text/x-yaml",
  "application/yaml",
]);

const CODE_MIME_TYPES = new Set([
  "text/typescript",
  "text/javascript",
  "text/jsx",
  "text/tsx",
  "text/css",
  "application/typescript",
  "application/javascript",
  "text/x-python",
  "text/x-rust",
  "text/x-go",
  "text/x-java",
  "text/x-c",
  "text/x-cpp",
  "text/x-sh",
  "text/x-sql",
]);

const ARCHIVE_MIME_TYPES = new Set([
  "application/zip",
  "application/x-zip-compressed",
  "application/gzip",
  "application/x-tar",
  "application/x-7z-compressed",
]);

// Extensions for fallback classification when MIME is generic
const EXTENSION_MIME: Record<string, string> = {
  ts: "text/typescript", tsx: "text/tsx", js: "text/javascript", jsx: "text/jsx",
  py: "text/x-python", rs: "text/x-rust", go: "text/x-go", java: "text/x-java",
  c: "text/x-c", cpp: "text/x-cpp", h: "text/x-c", sh: "text/x-sh", sql: "text/x-sql",
  css: "text/css", html: "text/html", xml: "text/xml", yaml: "text/yaml", yml: "text/yaml",
  md: "text/markdown", markdown: "text/markdown", txt: "text/plain", csv: "text/csv",
  json: "application/json", rtf: "application/rtf",
  pdf: "application/pdf",
  doc: "application/msword", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint", pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  zip: "application/zip", gz: "application/gzip", tar: "application/x-tar", "7z": "application/x-7z-compressed",
  mp3: "audio/mpeg", wav: "audio/wav", m4a: "audio/m4a", ogg: "audio/ogg", flac: "audio/flac", aac: "audio/aac",
  amr: "audio/amr",
  mp4: "video/mp4", mov: "video/quicktime", webm: "video/webm", mkv: "video/x-matroska",
  "3gp": "video/3gpp", "3g2": "video/3gpp2",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif", svg: "image/svg+xml", avif: "image/avif",
  heic: "image/heic", heif: "image/heif", heics: "image/heic-sequence", heifs: "image/heif-sequence",
};

// ISO-BMFF (MP4/HEIF/AVIF) files carry a `ftyp` box: size(4) "ftyp"
// major_brand(4) minor_version(4) compatible_brands(4n). We check the major
// brand and the compatible-brand list so files whose major brand is generic
// (e.g. `mif1`) are still classified correctly.
function isobmffBrands(buffer: Buffer): string[] {
  if (
    buffer.length < 12 ||
    buffer[0] !== 0x00 || buffer[1] !== 0x00 || buffer[2] !== 0x00 ||
    buffer.toString("ascii", 4, 8) !== "ftyp"
  ) {
    return [];
  }
  const brands: string[] = [];
  const major = buffer.toString("ascii", 8, 12);
  if (major.trim()) brands.push(major);
  for (let off = 16; off + 4 <= buffer.length; off += 4) {
    const b = buffer.toString("ascii", off, off + 4);
    if (!b.trim()) break;
    brands.push(b);
  }
  return brands;
}

function detectImageMime(buffer: Buffer): string | null {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return "image/jpeg";
  if (buffer.length >= 12 && buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  if (buffer.length >= 6 && ["GIF87a", "GIF89a"].includes(buffer.toString("ascii", 0, 6))) return "image/gif";
  const brands = isobmffBrands(buffer);
  if (brands.length > 0) {
    if (brands.some((b) => ["avif", "avis"].includes(b))) return "image/avif";
    if (brands.some((b) => ["heic", "heix", "hevc", "hevx", "heis", "hevm", "hevs", "heim"].includes(b))) return "image/heic";
    if (brands.some((b) => ["mif1", "msf1", "heif"].includes(b))) return "image/heif";
  }
  return null;
}

function detectVideoMime(buffer: Buffer): string | null {
  const brands = isobmffBrands(buffer);
  if (brands.length > 0) {
    // The major brand (first entry) is authoritative — a 3GP file commonly
    // lists `isom` as a compatible brand, so check 3GPP before MP4.
    if (["3gp4", "3gp5", "3g2a", "3g2b", "3g2c"].includes(brands[0])) return "video/3gpp";
    if (brands[0] === "qt  ") return "video/quicktime";
    if (brands.some((b) => ["isom", "iso2", "iso3", "iso4", "iso5", "iso6", "mp41", "mp42", "mp4v", "M4V ", "avc1", "dash"].includes(b))) return "video/mp4";
    if (brands.some((b) => ["3gp4", "3gp5", "3g2a", "3g2b", "3g2c"].includes(b))) return "video/3gpp";
    if (brands.some((b) => b === "qt  ")) return "video/quicktime";
  }
  if (buffer.length >= 4 && buffer.toString("ascii", 0, 4) === "RIFF") return "video/webm";
  if (buffer.length >= 8 && buffer.toString("ascii", 0, 8) === "\x00\x00\x00\x1Cftyp") return "video/quicktime";
  return null;
}

function detectAudioMime(buffer: Buffer): string | null {
  // MP3
  if (buffer.length >= 3 && buffer[0] === 0x49 && buffer[1] === 0x44 && buffer[2] === 0x33) return "audio/mpeg";
  if (buffer.length >= 2 && buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0) return "audio/mpeg";
  // WAV
  if (buffer.length >= 12 && buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WAVE") return "audio/wav";
  // OGG
  if (buffer.length >= 4 && buffer.toString("ascii", 0, 4) === "OggS") return "audio/ogg";
  // WebM audio
  if (buffer.length >= 4 && buffer.toString("ascii", 0, 4) === "\x1a\x45\xdf\xa3") return "audio/webm";
  // AMR / AMR-WB (Android voice notes)
  if (buffer.length >= 5 && buffer.toString("ascii", 0, 5) === "!<AMR") {
    return buffer.toString("ascii", 0, 9) === "!<AMR-WB" ? "audio/amr-wb" : "audio/amr";
  }
  return null;
}

function getMaxSizeForMime(mime: string): number {
  if (IMAGE_MIME_TYPES.has(mime)) return MAX_IMAGE_BYTES;
  if (VIDEO_MIME_TYPES.has(mime)) return MAX_VIDEO_BYTES;
  if (AUDIO_MIME_TYPES.has(mime)) return MAX_AUDIO_BYTES;
  if (DOCUMENT_MIME_TYPES.has(mime)) return MAX_DOCUMENT_BYTES;
  if (CODE_MIME_TYPES.has(mime)) return MAX_CODE_BYTES;
  if (ARCHIVE_MIME_TYPES.has(mime)) return MAX_ARCHIVE_BYTES;
  return MAX_DOCUMENT_BYTES; // default to document limit for unknown types
}

function getExtension(filename: string): string {
  const dot = filename.lastIndexOf(".");
  if (dot < 0 || dot === filename.length - 1) return "";
  return filename.slice(dot + 1).toLowerCase();
}

function classifyByExtension(ext: string): { mime: string; category: "image" | "video" | "audio" | "document" | "code" | "archive" } | null {
  const mime = EXTENSION_MIME[ext];
  if (!mime) return null;
  if (IMAGE_MIME_TYPES.has(mime)) return { mime, category: "image" };
  if (VIDEO_MIME_TYPES.has(mime)) return { mime, category: "video" };
  if (AUDIO_MIME_TYPES.has(mime)) return { mime, category: "audio" };
  if (DOCUMENT_MIME_TYPES.has(mime)) return { mime, category: "document" };
  if (CODE_MIME_TYPES.has(mime)) return { mime, category: "code" };
  if (ARCHIVE_MIME_TYPES.has(mime)) return { mime, category: "archive" };
  return { mime, category: "document" };
}

/**
 * Register a chat-attachment upload in the Media asset lake.
 *
 * The Media panels list database rows only (src/lib/assets/repository.ts
 * aggregates user_media among other tables) — a bare Storage object is
 * invisible there. Chat attachments (purpose "studio-attachment") are
 * therefore registered as user_media rows server-side, in the same
 * request that stored the file, so an uploaded photo/video/audio clip
 * actually appears in Media. Other upload purposes (wallpapers, editor
 * saves, …) keep their own registration paths and are not duplicated
 * here.
 *
 * Registration must never fail the upload itself: any problem (user row
 * not found, insert error) is logged and reported as `false`.
 */
/**
 * Storage object path for an upload — content-addressed.
 *
 * The path used to embed Date.now(), so a client retry of the SAME
 * file (the attachment hook's retry button, a timed-out request the
 * server actually completed) minted a second storage object and,
 * through registerUploadInMedia, a second user_media row — the Media
 * grid then showed the same file twice (staging 2026-12-05:
 * test-upload.png twice, both blank). Keying the path on the file's
 * SHA-256 makes a retry land on the SAME object: the second upload
 * reports "already exists", the handler reuses the existing public
 * URL, and registration dedupes on that URL. The upload's identity is
 * (user, content hash, file name) — the same identity the Media read
 * path dedupes on.
 */
export function uploadObjectPath(userId: string, fileName: string, buffer: Buffer): string {
  const safeName = fileName.replace(/[^a-zA-Z0-9._-]/g, "-").slice(-120) || "upload";
  const hash = createHash("sha256").update(buffer).digest("hex").slice(0, 16);
  return `${userId}/${hash}_${safeName}`;
}

async function registerUploadInMedia(
  sb: ReturnType<typeof getAdminSupabase>,
  clerkId: string,
  input: { url: string; contentType: string; fileName: string; purpose: unknown },
): Promise<boolean> {
  if (input.purpose !== "studio-attachment") return false;
  const type = IMAGE_MIME_TYPES.has(input.contentType)
    ? "image"
    : VIDEO_MIME_TYPES.has(input.contentType)
      ? "video"
      : AUDIO_MIME_TYPES.has(input.contentType)
        ? "audio"
        : null;
  if (!type) return false;
  try {
    // user_media.user_id is the internal users.id UUID, not the Clerk ID.
    const { data: user } = await sb
      .from("users")
      .select("id")
      .eq("clerk_id", clerkId)
      .maybeSingle();
    if (!user?.id) return false;
    // Idempotent replay: this exact upload (same user, same durable
    // URL) is already registered — a retry must not create a second
    // Media entry for the same file.
    const { data: existing } = await sb
      .from("user_media")
      .select("id")
      .eq("user_id", user.id)
      .eq("url", input.url)
      .maybeSingle();
    if (existing) return true;
    const { error } = await sb.from("user_media").insert({
      user_id: user.id,
      url: input.url,
      type,
      caption: input.fileName,
      is_public: false,
      category: null,
      likes_count: 0,
    });
    if (error) {
      console.error("[upload] user_media registration failed:", error.message);
      return false;
    }
    return true;
  } catch (err) {
    console.error("[upload] user_media registration failed:", err);
    return false;
  }
}

async function handler(req: NextRequest) {
  const requestId = newRequestId();
  let userId: string | null;
  try {
    ({ userId } = await auth(req));
  } catch (err) {
    return jsonError(500, "Authentication check failed", requestId, err);
  }
  if (!userId)
    return jsonError(401, "Unauthorized", requestId);

  try {
    const form = await req.formData();
    const file = form.get("file") as File | null;
    const purpose = form.get("purpose");
    if (!file)
      return NextResponse.json({ error: "No file provided" }, { status: 400 });

    // ── Wallpaper-specific validation ────────────────────────────────
    // Wallpapers have stricter rules: only images, max 10 MB, AVIF allowed.
    const WALLPAPER_MIME_TYPES = new Set([
      "image/jpeg",
      "image/png",
      "image/webp",
      "image/avif",
    ]);
    const WALLPAPER_MAX_BYTES = 10 * 1024 * 1024;

    if (purpose === "wallpaper") {
      if (!WALLPAPER_MIME_TYPES.has(file.type)) {
        return NextResponse.json(
          { error: "Wallpapers must be JPG, PNG, WebP, or AVIF images." },
          { status: 415 },
        );
      }
      if (file.size > WALLPAPER_MAX_BYTES) {
        return NextResponse.json(
          { error: "Wallpaper too large. Maximum size is 10 MB." },
          { status: 413 },
        );
      }
    }

    // ── Apply validation to ALL uploads ──────────────────────────────
    const declaredMime = file.type || "application/octet-stream";
    const isImage = IMAGE_MIME_TYPES.has(declaredMime);
    const isVideo = VIDEO_MIME_TYPES.has(declaredMime);
    const isAudio = AUDIO_MIME_TYPES.has(declaredMime);
    const isDocument = DOCUMENT_MIME_TYPES.has(declaredMime);
    const isCode = CODE_MIME_TYPES.has(declaredMime);
    const isArchive = ARCHIVE_MIME_TYPES.has(declaredMime);

    // Try extension-based classification if MIME is generic/missing
    let effectiveMime = declaredMime;
    if (!isImage && !isVideo && !isAudio && !isDocument && !isCode && !isArchive) {
      const ext = getExtension(file.name);
      const extClass = classifyByExtension(ext);
      if (extClass) {
        effectiveMime = extClass.mime;
        if (extClass.category === "image") { /* re-check below */ }
      }
    }

    const isImageEff = IMAGE_MIME_TYPES.has(effectiveMime);
    const isVideoEff = VIDEO_MIME_TYPES.has(effectiveMime);
    const isAudioEff = AUDIO_MIME_TYPES.has(effectiveMime);
    const isDocumentEff = DOCUMENT_MIME_TYPES.has(effectiveMime);
    const isCodeEff = CODE_MIME_TYPES.has(effectiveMime);
    const isArchiveEff = ARCHIVE_MIME_TYPES.has(effectiveMime);

    if (!isImageEff && !isVideoEff && !isAudioEff && !isDocumentEff && !isCodeEff && !isArchiveEff) {
      return NextResponse.json(
        { error: `Unsupported file type: ${declaredMime}. Allowed: images, video, audio, PDF, DOCX, TXT, MD, CSV, JSON, code files, ZIP` },
        { status: 415 },
      );
    }

    const maxSize = getMaxSizeForMime(effectiveMime);
    if (file.size <= 0 || file.size > maxSize) {
      const maxMB = Math.floor(maxSize / (1024 * 1024));
      return NextResponse.json(
        { error: `File must be between 1 byte and ${maxMB} MB for ${effectiveMime}` },
        { status: 413 },
      );
    }

    const bytes = await file.arrayBuffer();
    const buffer = Buffer.from(bytes);

    // File signature verification for media types
    let detectedMime: string | null = null;
    if (isImageEff) detectedMime = detectImageMime(buffer);
    else if (isVideoEff) detectedMime = detectVideoMime(buffer);
    else if (isAudioEff) detectedMime = detectAudioMime(buffer);

    // For non-media types (documents, code, archives), trust the extension
    // since there's no reliable magic-byte signature for all of them.
    if (!detectedMime && (isDocumentEff || isCodeEff || isArchiveEff)) {
      detectedMime = effectiveMime;
    }

    // 3GPP/3GPP2 audio shares the ISO-BMFF container with video — the brand
    // check cannot distinguish audio-only from video files, so when the
    // declared type is a 3GPP-family audio type and the bytes are a valid
    // ISO-BMFF file we accept the declared audio type.
    if (
      !detectedMime &&
      isAudioEff &&
      (effectiveMime === "audio/3gpp" || effectiveMime === "audio/3gpp2") &&
      isobmffBrands(buffer).length > 0
    ) {
      detectedMime = effectiveMime;
    }

    if (!detectedMime) {
      return NextResponse.json(
        { error: "The uploaded file does not match its declared type (signature verification failed)" },
        { status: 415 },
      );
    }

    // Use detected MIME type (more trustworthy than client-declared)
    const contentType = detectedMime;

    // If Supabase configured, upload to Storage
    if (isAdminSupabaseConfigured()) {
      const sb = getAdminSupabase();
      const path = uploadObjectPath(userId, file.name, buffer);
      const { data, error } = await sb.storage
        .from("media")
        .upload(path, buffer, { contentType, upsert: false });
      // A retry of an already-stored upload reports "already exists":
      // that is success, not failure — reuse the existing object so
      // the client gets the same durable URL and registration dedupes.
      let storedPath = data?.path ?? null;
      if (error) {
        if (/already exists/i.test(error.message ?? "")) {
          storedPath = path;
        } else {
          throw error;
        }
      }
      if (!storedPath) throw new Error("Storage upload returned no path");
      const { data: publicUrl } = sb.storage
        .from("media")
        .getPublicUrl(storedPath);
      const mediaRegistered = await registerUploadInMedia(sb, userId, {
        url: publicUrl.publicUrl,
        contentType,
        fileName: file.name,
        purpose,
      });
      return NextResponse.json({ url: publicUrl.publicUrl, path: storedPath, mediaRegistered });
    }

    // Fallback: return base64 data URL for local preview
    const base64 = buffer.toString("base64");
    const dataUrl = `data:${contentType};base64,${base64}`;
    return NextResponse.json({ url: dataUrl, fallback: true });
  } catch {
    // Upload error:
    return NextResponse.json({ error: "Upload failed" }, { status: 500 });
  }
}

export const POST = withRateLimit(handler, 20, 60);
