/**
 * Self-hosted, royalty-free LGPL FFmpeg core (no H.264/HEVC/AAC code).
 * Built by scripts/ffmpeg-wasm/build.sh; H.264 and AAC are left to the browser.
 */
export const FFMPEG_CORE_BASE_URL = "/ffmpeg";

export const MAX_SOURCE_BYTES = 500 * 1024 * 1024;
export const MAX_ESTIMATED_MEMORY_BYTES = 1024 * 1024 * 1024;

/** "ogg" is audio only (Opus, fixed settings). */
export type StudioOutputFormat = "mp4" | "gif" | "webp" | "ogg";

/** Fixed Opus bitrate for the audio-only Ogg export. */
export const OGG_AUDIO_BITRATE_KBPS = 128;
export type StudioMp4FrameRate = "source" | 24 | 30 | 60;
export type StudioMp4RateControl = "bitrate" | "quality";
export type StudioGifDither = "none" | "bayer" | "floyd_steinberg" | "sierra2_4a";

export type StudioCrop = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type StudioMp4Options = {
  rateControl: StudioMp4RateControl;
  videoBitrateKbps: number;
  crf: number;
  frameRate: StudioMp4FrameRate;
  includeAudio: boolean;
  audioBitrateKbps: number;
};

export type StudioGifOptions = {
  fps: number;
  colors: number;
  dither: StudioGifDither;
  loopForever: boolean;
  dropEverySecondFrame: boolean;
  removeDuplicateFrames: boolean;
  optimizeChangedRegions: boolean;
  /** 0 disables the gifsicle post-processing pass; higher values are lossier. */
  gifsicleLossy: number;
};

export type StudioWebpOptions = {
  fps: number;
  quality: number;
  compressionLevel: number;
  lossless: boolean;
  loopForever: boolean;
};

/** A complete editor snapshot. Options for inactive formats are retained. */
export type StudioSettings = {
  format: StudioOutputFormat;
  trimRange: [number, number];
  crop: StudioCrop;
  speed: number;
  scale: number;
  mp4: StudioMp4Options;
  gif: StudioGifOptions;
  webp: StudioWebpOptions;
};

/** Width and height are display-oriented (rotation has already been applied). */
export type StudioMediaMetadata = {
  width: number;
  height: number;
  duration: number;
  fps: number;
  hasAudio: boolean;
  rotation: number;
  videoStreamIndex: number;
  audioStreamIndex: number | null;
};

export type StudioOutputGeometry = {
  width: number;
  height: number;
};

export type StudioExportPlan = {
  /** FFmpeg runs in order; the last one writes the output. */
  passes: string[][];
  /** Intermediate files the passes write, to delete afterwards. */
  tempFiles: string[];
  format: StudioOutputFormat;
  extension: "mp4" | "webm" | "gif" | "webp" | "ogg";
  mimeType: "video/mp4" | "video/webm" | "image/gif" | "image/webp" | "audio/ogg";
  geometry: StudioOutputGeometry;
  effectiveDuration: number;
};

type ProbeStream = {
  index?: unknown;
  codec_type?: unknown;
  codec_name?: unknown;
  width?: unknown;
  height?: unknown;
  duration?: unknown;
  avg_frame_rate?: unknown;
  r_frame_rate?: unknown;
  tags?: { rotate?: unknown } | null;
  side_data_list?: Array<{ rotation?: unknown }> | null;
  disposition?: { attached_pic?: unknown } | null;
};

type ProbeDocument = {
  streams?: unknown;
  format?: { duration?: unknown } | null;
};

type NormalizedSnapshot = {
  format: StudioOutputFormat;
  trimStart: number;
  trimEnd: number;
  crop: StudioCrop;
  speed: number;
  scale: number;
  mp4: StudioMp4Options;
  gif: StudioGifOptions;
  webp: StudioWebpOptions;
};

type PixelCrop = {
  x: number;
  y: number;
  width: number;
  height: number;
};

type StudioTransform = {
  snapshot: NormalizedSnapshot;
  crop: PixelCrop;
  geometry: StudioOutputGeometry;
  effectiveDuration: number;
};

const MIN_CROP_PERCENT = 1;
const MIN_VIDEO_BITRATE_KBPS = 100;
const MAX_VIDEO_BITRATE_KBPS = 50_000;
const MIN_AUDIO_BITRATE_KBPS = 32;
const MAX_AUDIO_BITRATE_KBPS = 512;
const NUMBER_PRECISION = 6;

const MIME_TYPES: Record<StudioExportPlan["extension"], StudioExportPlan["mimeType"]> = {
  mp4: "video/mp4",
  webm: "video/webm",
  gif: "image/gif",
  webp: "image/webp",
  ogg: "audio/ogg",
};

export function buildStudioProbeCommand(input: string, output: string): string[] {
  return [
    "-v",
    "error",
    "-show_entries",
    "format=duration:stream=index,codec_type,codec_name,width,height,duration,avg_frame_rate,r_frame_rate:stream_tags=rotate:stream_side_data=rotation:stream_disposition=attached_pic",
    "-of",
    "json",
    input,
    "-o",
    output,
  ];
}

/** Decoders compiled into the royalty-free core (scripts/ffmpeg-wasm/components.sh). */
const FFMPEG_VIDEO_DECODERS = new Set([
  "vp8", "vp9", "theora", "gif", "webp", "png", "apng", "mjpeg", "bmp", "ffv1", "rawvideo",
]);
const FFMPEG_AUDIO_DECODER_PATTERN = /^(opus|vorbis|flac|mp3|pcm_\w+)$/;

/** Streams without a codec name (older probes, tests) are assumed decodable. */
function isDecodableStream(stream: ProbeStream): boolean {
  if (typeof stream.codec_name !== "string") return true;
  return stream.codec_type === "audio"
    ? FFMPEG_AUDIO_DECODER_PATTERN.test(stream.codec_name)
    : FFMPEG_VIDEO_DECODERS.has(stream.codec_name);
}

/**
 * `fallbackDuration` covers files without a duration in their header (MediaRecorder WebM), where
 * the browser has already measured it by scanning the file.
 */
export function parseStudioProbe(raw: string, fallbackDuration?: number): StudioMediaMetadata {
  let document: ProbeDocument;

  try {
    document = JSON.parse(raw) as ProbeDocument;
  } catch {
    throw new Error("Unable to parse studio media metadata: ffprobe returned invalid JSON.");
  }

  if (!document || typeof document !== "object" || !Array.isArray(document.streams)) {
    throw new Error("Unable to parse studio media metadata: ffprobe did not return streams.");
  }

  const streams = document.streams.filter(isProbeStream);
  const videoStream = streams.find((stream) => {
    if (stream.codec_type !== "video" || isAttachedPicture(stream) || !isDecodableStream(stream)) {
      return false;
    }

    return (
      readPositiveNumber(stream.width) !== null &&
      readPositiveNumber(stream.height) !== null &&
      readFrameRate(stream) !== null &&
      readStreamIndex(stream.index) !== null
    );
  });

  if (!videoStream) {
    throw new Error(
      "Unable to read studio media metadata: no usable video stream with positive dimensions and frame rate was found."
    );
  }

  const sourceWidth = readPositiveNumber(videoStream.width);
  const sourceHeight = readPositiveNumber(videoStream.height);
  const fps = readFrameRate(videoStream);
  const videoStreamIndex = readStreamIndex(videoStream.index);
  const streamDuration = readPositiveNumber(videoStream.duration);
  const formatDuration = readPositiveNumber(document.format?.duration);
  const duration = streamDuration ?? formatDuration ?? readPositiveNumber(fallbackDuration);

  if (
    sourceWidth === null ||
    sourceHeight === null ||
    fps === null ||
    videoStreamIndex === null ||
    duration === null
  ) {
    throw new Error(
      "Unable to read studio media metadata: video dimensions, duration, and frame rate must be finite and greater than zero."
    );
  }

  const rotation = readRotation(videoStream);
  const swapsAxes = rotation === 90 || rotation === 270;
  // Audio the core cannot decode is treated as missing rather than failing the whole source.
  const audioStream = streams.find(
    (stream) =>
      stream.codec_type === "audio" &&
      isDecodableStream(stream) &&
      readStreamIndex(stream.index) !== null
  );
  const audioStreamIndex = audioStream ? readStreamIndex(audioStream.index) : null;

  return {
    width: swapsAxes ? sourceHeight : sourceWidth,
    height: swapsAxes ? sourceWidth : sourceHeight,
    duration,
    fps,
    hasAudio: audioStreamIndex !== null,
    rotation,
    videoStreamIndex,
    audioStreamIndex,
  };
}

export function buildStudioPreviewCommand(
  metadata: StudioMediaMetadata,
  input: string,
  output: string
): string[] {
  assertUsableMetadata(metadata);

  const largestDimension = Math.max(metadata.width, metadata.height);
  const ratio = Math.min(1, 960 / largestDimension);
  const width = toPositiveEven(metadata.width * ratio);
  const height = toPositiveEven(metadata.height * ratio);

  return [
    "-y",
    "-i",
    input,
    "-map",
    `0:${metadata.videoStreamIndex}`,
    "-vf",
    `scale=${width}:${height}:flags=lanczos`,
    "-c:v",
    "libvpx",
    "-deadline",
    "realtime",
    "-cpu-used",
    "8",
    "-crf",
    "32",
    "-b:v",
    "2M",
    "-pix_fmt",
    "yuv420p",
    "-an",
    "-f",
    "webm",
    output,
  ];
}

export function getStudioOutputGeometry(
  metadata: StudioMediaMetadata,
  settings: StudioSettings
): StudioOutputGeometry {
  return buildStudioTransform(metadata, settings).geometry;
}

/** GIFs larger than this on either side get a smaller default output scale. */
export const GIF_DEFAULT_MAX_SIDE = 1024;

/**
 * Default output scale (%) for a format: 100, except GIF, which starts at the largest 5% step
 * (the scale slider's step) that keeps both sides at or under GIF_DEFAULT_MAX_SIDE.
 */
export function getDefaultStudioScale(
  metadata: StudioMediaMetadata,
  crop: StudioCrop,
  format: StudioOutputFormat
): number {
  if (format !== "gif") return 100;
  const { width, height } = getPixelCrop(metadata, crop);
  const longestSide = Math.max(width, height);
  if (longestSide <= GIF_DEFAULT_MAX_SIDE) return 100;
  const percent = Math.floor((GIF_DEFAULT_MAX_SIDE * 100) / longestSide / 5) * 5;
  return clamp(percent, 25, 100);
}

export function buildStudioExportPlan(
  metadata: StudioMediaMetadata,
  settings: StudioSettings,
  input: string,
  output: string
): StudioExportPlan {
  const transform = buildStudioTransform(metadata, settings);
  let args: string[];
  let passes: string[][] | null = null;
  const tempFiles: string[] = [];
  let extension: StudioExportPlan["extension"] = transform.snapshot.format;

  switch (transform.snapshot.format) {
    case "gif": {
      const palette = `${output}.palette.png`;
      passes = buildGifExportPasses(metadata, transform, input, palette, output);
      tempFiles.push(palette);
      args = passes[passes.length - 1];
      break;
    }
    case "webp":
      args = buildWebpExportArgs(metadata, transform, input, output);
      break;
    case "ogg":
      args = buildOggExportArgs(metadata, transform, input, output);
      break;
    case "mp4":
    default:
      // The royalty-free core has no H.264 encoder, so its MP4 holds VP9 (+ Opus) instead.
      args = buildVp9Mp4ExportArgs(metadata, transform, input, output);
      break;
  }

  return {
    passes: passes ?? [args],
    tempFiles,
    format: transform.snapshot.format,
    extension,
    mimeType: MIME_TYPES[extension],
    geometry: transform.geometry,
    effectiveDuration: transform.effectiveDuration,
  };
}

/**
 * Normalized, engine-neutral MP4 edit description for encoders that do not take FFmpeg arguments
 * (for example the browser WebCodecs pipeline). It mirrors the FFmpeg filter chain:
 * trim -> speed -> crop -> scale -> fps.
 */
export type StudioMp4TranscodePlan = {
  trimStart: number;
  trimEnd: number;
  speed: number;
  /** Pixel crop in display-oriented source coordinates. */
  crop: { left: number; top: number; width: number; height: number };
  geometry: StudioOutputGeometry;
  /** Output frame rate; `null` keeps the source frame timing. */
  frameRate: number | null;
  effectiveDuration: number;
  rateControl: StudioMp4RateControl;
  videoBitrateKbps: number;
  crf: number;
  includeAudio: boolean;
  audioBitrateKbps: number;
};

export function buildStudioMp4TranscodePlan(
  metadata: StudioMediaMetadata,
  settings: StudioSettings
): StudioMp4TranscodePlan {
  const { snapshot, crop, geometry, effectiveDuration } = buildStudioTransform(metadata, settings);

  return {
    trimStart: snapshot.trimStart,
    trimEnd: snapshot.trimEnd,
    speed: snapshot.speed,
    crop: { left: crop.x, top: crop.y, width: crop.width, height: crop.height },
    geometry,
    frameRate: snapshot.mp4.frameRate === "source" ? null : snapshot.mp4.frameRate,
    effectiveDuration,
    rateControl: snapshot.mp4.rateControl,
    videoBitrateKbps: snapshot.mp4.videoBitrateKbps,
    crf: snapshot.mp4.crf,
    includeAudio:
      snapshot.mp4.includeAudio &&
      metadata.hasAudio &&
      readStreamIndex(metadata.audioStreamIndex) !== null,
    audioBitrateKbps: snapshot.mp4.audioBitrateKbps,
  };
}

/** Maps an x264-style CRF (0-51) onto libvpx's 0-63 quality scale. */
export function toVp9Crf(crf: number): number {
  return Math.round((clamp(crf, 0, 51) * 63) / 51);
}

/**
 * Rough bitrate that an x264 CRF value tends to land on. Used as the fallback when an encoder
 * cannot do constant-quantizer rate control.
 */
export function estimateCrfBitrateKbps(
  geometry: StudioOutputGeometry,
  frameRate: number,
  crf: number
): number {
  const bitsPerPixel = 0.1 * 2 ** ((23 - clamp(crf, 0, 51)) / 6);
  const fps = Number.isFinite(frameRate) && frameRate > 0 ? frameRate : 30;
  const kbps = (geometry.width * geometry.height * fps * bitsPerPixel) / 1000;
  return Math.round(clamp(kbps, MIN_VIDEO_BITRATE_KBPS, MAX_VIDEO_BITRATE_KBPS));
}

export function formatStudioBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return "0 B";
  }

  const units = ["B", "KB", "MB", "GB"] as const;
  const unitIndex = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / 1024 ** unitIndex;
  const decimals = value < 10 ? 2 : 1;

  return `${value.toFixed(decimals)} ${units[unitIndex]}`;
}

export function estimateMp4Bytes(
  metadata: StudioMediaMetadata,
  settings: StudioSettings
): number {
  const transform = buildStudioTransform(metadata, settings);
  const audioBitrate =
    transform.snapshot.mp4.includeAudio &&
    metadata.hasAudio &&
    readStreamIndex(metadata.audioStreamIndex) !== null
      ? transform.snapshot.mp4.audioBitrateKbps
      : 0;
  const totalBitsPerSecond =
    (transform.snapshot.mp4.videoBitrateKbps + audioBitrate) * 1000;

  return Math.ceil((transform.effectiveDuration * totalBitsPerSecond) / 8);
}

/** Conservative browser peak-memory estimate for the FFmpeg WebAssembly core. */
export function estimateStudioPeakMemoryBytes(
  sourceBytes: number,
  metadata: StudioMediaMetadata,
  settings: StudioSettings
): number {
  const transform = buildStudioTransform(metadata, settings);
  const pixels = transform.geometry.width * transform.geometry.height;
  const frameRate =
    transform.snapshot.format === "webp"
        ? transform.snapshot.webp.fps
        : transform.snapshot.mp4.frameRate === "source"
          ? metadata.fps
          : transform.snapshot.mp4.frameRate;
  const frameCount = Math.ceil(transform.effectiveDuration * frameRate);
  const workingFrames = pixels * 4 * 8;

  const coreAndRuntime = 256 * 1024 * 1024;
  const inputCopies = Math.max(0, sourceBytes) * 2.2;
  if (transform.snapshot.format === "gif") {
    return estimateGifPeakMemoryBytes(metadata, transform, coreAndRuntime + inputCopies);
  }
  if (transform.snapshot.format === "ogg") {
    const audioBytes = (transform.effectiveDuration * OGG_AUDIO_BITRATE_KBPS * 1000) / 8;
    return Math.ceil(coreAndRuntime + inputCopies + audioBytes * 2.5);
  }

  let estimatedOutputBytes: number;
  if (transform.snapshot.format === "mp4") {
    estimatedOutputBytes = estimateMp4Bytes(metadata, settings);
  } else {
    const bytesPerPixel = transform.snapshot.webp.lossless ? 0.5 : 0.15;
    estimatedOutputBytes = pixels * frameCount * bytesPerPixel;
  }

  const outputCopies = estimatedOutputBytes * 2.5;
  return Math.ceil(coreAndRuntime + inputCopies + workingFrames + outputCopies);
}

/**
 * GIF peak memory with the two-pass palette export. Frames stream through both passes, so memory
 * does not grow with the frame count; the output GIF does, and it exists several times at once.
 */
function estimateGifPeakMemoryBytes(
  metadata: StudioMediaMetadata,
  transform: StudioTransform,
  baseBytes: number
): number {
  const { gif } = transform.snapshot;
  const outputPixels = transform.geometry.width * transform.geometry.height;
  // Decoder reference frames at source size (YUV 4:2:0), plus RGBA frames in the filter chain.
  const decoderBytes = metadata.width * metadata.height * 1.5 * 10;
  const filterBytes = outputPixels * 4 * 8;

  const frameCount = Math.ceil(
    (transform.effectiveDuration * gif.fps) / (gif.dropEverySecondFrame ? 2 : 1)
  );
  // LZW on 8-bit indices: about 0.1 B/px for screen content with ordered dithering,
  // up to 0.3 B/px for noisy video with error diffusion.
  const bytesPerPixel = gif.dither === "floyd_steinberg" || gif.dither === "sierra2_4a" ? 0.3 : 0.2;
  const outputBytes = outputPixels * frameCount * bytesPerPixel;
  // The core's file, the copy read out of it and the Blob; gifsicle holds its input and output too.
  const outputCopies = gif.gifsicleLossy > 0 ? 5 : 3;

  return Math.ceil(baseBytes + decoderBytes + filterBytes + outputBytes * outputCopies);
}

/**
 * Finishes a browser H.264 export whose audio the browser could not encode: copies the H.264 video,
 * applies the speed change to the trimmed PCM audio and encodes it as Opus in the final MP4.
 */
export function buildStudioAudioMuxArgs(
  plan: Pick<StudioMp4TranscodePlan, "speed" | "audioBitrateKbps">,
  input: string,
  output: string
): string[] {
  const args = ["-y", "-i", input, "-map", "0:v:0", "-map", "0:a:0", "-c:v", "copy"];
  if (plan.speed !== 1) args.push("-af", buildAtempoFilter(plan.speed));
  args.push(
    "-c:a",
    "libopus",
    "-b:a",
    `${plan.audioBitrateKbps}k`,
    "-shortest",
    "-movflags",
    "+faststart",
    "-f",
    "mp4",
    output
  );
  return args;
}

/** Royalty-free fallback for MP4: VP9 + Opus in an MP4 container, used by the in-browser FFmpeg core. */
function buildVp9Mp4ExportArgs(
  metadata: StudioMediaMetadata,
  transform: StudioTransform,
  input: string,
  output: string
): string[] {
  const { snapshot } = transform;
  const videoLabel = "[studio_v]";
  const audioStreamIndex = readStreamIndex(metadata.audioStreamIndex);
  const includeAudio =
    snapshot.mp4.includeAudio && metadata.hasAudio && audioStreamIndex !== null;
  const filterParts = [
    `${streamSpecifier(metadata.videoStreamIndex)}${buildVideoFilter(transform, snapshot.mp4.frameRate)}${videoLabel}`,
  ];

  if (includeAudio) {
    filterParts.push(
      `${streamSpecifier(audioStreamIndex as number)}atrim=start=${formatNumber(
        snapshot.trimStart
      )}:end=${formatNumber(snapshot.trimEnd)},asetpts=PTS-STARTPTS,${buildAtempoFilter(
        snapshot.speed
      )}[studio_a]`
    );
  }

  const videoBitrate = snapshot.mp4.videoBitrateKbps;
  const args = [
    "-y",
    "-i",
    input,
    "-filter_complex",
    filterParts.join(";"),
    "-map",
    videoLabel,
    "-c:v",
    "libvpx-vp9",
    // The fastest libvpx mode; VP9 is only the fallback when the browser cannot encode H.264.
    "-deadline",
    "realtime",
    "-cpu-used",
    "8",
  ];

  if (snapshot.mp4.rateControl === "quality") {
    args.push("-crf", `${toVp9Crf(snapshot.mp4.crf)}`, "-b:v", "0");
  } else {
    args.push(
      "-b:v",
      `${videoBitrate}k`,
      "-maxrate",
      `${videoBitrate}k`,
      "-bufsize",
      `${videoBitrate * 2}k`
    );
  }

  args.push("-pix_fmt", "yuv420p");

  if (includeAudio) {
    args.push(
      "-map",
      "[studio_a]",
      "-c:a",
      "libopus",
      "-b:a",
      `${snapshot.mp4.audioBitrateKbps}k`,
      "-shortest"
    );
  } else {
    args.push("-an");
  }

  args.push("-movflags", "+faststart", "-f", "mp4", output);
  return args;
}

/**
 * Two passes: the first writes the palette as a PNG, the second maps the frames onto it. A single
 * pass with split + palettegen has to hold every frame as RGBA until palettegen has seen the last
 * one (about 1 GB for 10 s of 1572x918 at 15 FPS); two passes keep only a few frames in memory and
 * produce the same GIF.
 */
function buildGifExportPasses(
  metadata: StudioMediaMetadata,
  transform: StudioTransform,
  input: string,
  palette: string,
  output: string
): string[][] {
  const { gif } = transform.snapshot;
  const videoFilter = buildVideoFilter(transform, gif.fps);
  const optimizationFilters = [
    gif.dropEverySecondFrame ? "select='not(mod(n,2))'" : "",
    gif.removeDuplicateFrames ? "mpdecimate" : "",
  ].filter(Boolean);
  const frames = `${streamSpecifier(metadata.videoStreamIndex)}${[
    videoFilter,
    ...optimizationFilters,
  ].join(",")}`;
  const paletteUseOptions = [
    `dither=${gif.dither}`,
    gif.optimizeChangedRegions ? "diff_mode=rectangle" : "",
  ].filter(Boolean).join(":");

  // FFmpeg reports no progress until every output has started, and palettegen emits its one frame
  // only at the end. So the palette output starts with a 16x16 placeholder made from the first
  // frame (`-update 1` leaves only the real palette in the file), and the frames also go to a null
  // output that reports progress. Every branch consumes frames as they arrive.
  const palettePass = [
    "-y",
    "-i",
    input,
    "-filter_complex",
    `${frames},split=3[studio_progress][studio_palette_source][studio_first];` +
      `[studio_palette_source]palettegen=max_colors=${gif.colors}[studio_palette];` +
      "[studio_first]trim=end_frame=1,scale=16:16,format=bgra,setsar=1[studio_placeholder];" +
      "[studio_placeholder][studio_palette]concat=n=2:v=1:a=0[studio_palette_file]",
    "-map",
    "[studio_progress]",
    "-f",
    "null",
    "-",
    "-map",
    "[studio_palette_file]",
    "-update",
    "1",
    "-f",
    "image2",
    palette,
  ];
  const encodePass = [
    "-y",
    "-i",
    input,
    "-i",
    palette,
    "-filter_complex",
    `${frames}[studio_frames];[studio_frames][1:v]paletteuse=${paletteUseOptions}[studio_v]`,
    "-map",
    "[studio_v]",
    "-c:v",
    "gif",
    "-loop",
    gif.loopForever ? "0" : "-1",
    "-an",
    "-f",
    "gif",
    output,
  ];
  return [palettePass, encodePass];
}

/** Audio only: the trimmed, speed-adjusted track as Opus in Ogg, with fixed encoder settings. */
function buildOggExportArgs(
  metadata: StudioMediaMetadata,
  transform: StudioTransform,
  input: string,
  output: string
): string[] {
  const audioStreamIndex = readStreamIndex(metadata.audioStreamIndex);
  if (!metadata.hasAudio || audioStreamIndex === null) {
    throw new Error("Ogg export needs a source with an audio track.");
  }
  const { snapshot } = transform;

  return [
    "-y",
    "-i",
    input,
    "-filter_complex",
    `${streamSpecifier(audioStreamIndex)}atrim=start=${formatNumber(
      snapshot.trimStart
    )}:end=${formatNumber(snapshot.trimEnd)},asetpts=PTS-STARTPTS,${buildAtempoFilter(
      snapshot.speed
    )}[studio_a]`,
    "-map",
    "[studio_a]",
    "-c:a",
    "libopus",
    "-b:a",
    `${OGG_AUDIO_BITRATE_KBPS}k`,
    "-vn",
    "-f",
    "ogg",
    output,
  ];
}

function buildWebpExportArgs(
  metadata: StudioMediaMetadata,
  transform: StudioTransform,
  input: string,
  output: string
): string[] {
  const { webp } = transform.snapshot;

  return [
    "-y",
    "-i",
    input,
    "-filter_complex",
    `${streamSpecifier(metadata.videoStreamIndex)}${buildVideoFilter(
      transform,
      webp.fps
    )}[studio_v]`,
    "-map",
    "[studio_v]",
    "-c:v",
    "libwebp",
    "-quality",
    `${webp.quality}`,
    "-lossless",
    webp.lossless ? "1" : "0",
    "-compression_level",
    `${webp.compressionLevel}`,
    "-loop",
    webp.loopForever ? "0" : "1",
    "-vsync",
    "0",
    "-an",
    "-f",
    "webp",
    output,
  ];
}

function buildVideoFilter(
  transform: StudioTransform,
  frameRate: StudioMp4FrameRate | number
): string {
  const { snapshot, crop, geometry } = transform;
  const filters = [
    `trim=start=${formatNumber(snapshot.trimStart)}:end=${formatNumber(snapshot.trimEnd)}`,
    `setpts=(PTS-STARTPTS)/${formatNumber(snapshot.speed)}`,
    `crop=${crop.width}:${crop.height}:${crop.x}:${crop.y}`,
    `scale=${geometry.width}:${geometry.height}:flags=lanczos`,
  ];

  if (frameRate !== "source") {
    filters.push(`fps=${frameRate}`);
  }

  return filters.join(",");
}

function buildAtempoFilter(speed: number): string {
  const factors: number[] = [];
  let remaining = speed;

  while (remaining < 0.5) {
    factors.push(0.5);
    remaining /= 0.5;
  }

  while (remaining > 2) {
    factors.push(2);
    remaining /= 2;
  }

  factors.push(remaining);
  return factors.map((factor) => `atempo=${formatNumber(factor)}`).join(",");
}

function buildStudioTransform(
  metadata: StudioMediaMetadata,
  settings: StudioSettings
): StudioTransform {
  assertUsableMetadata(metadata);
  const snapshot = normalizeSettings(metadata, settings);
  const crop = getPixelCrop(metadata, snapshot.crop);
  const geometry = {
    width: toPositiveEven(crop.width * (snapshot.scale / 100)),
    height: toPositiveEven(crop.height * (snapshot.scale / 100)),
  };

  return {
    snapshot,
    crop,
    geometry,
    effectiveDuration: (snapshot.trimEnd - snapshot.trimStart) / snapshot.speed,
  };
}

function normalizeSettings(
  metadata: StudioMediaMetadata,
  settings: StudioSettings
): NormalizedSnapshot {
  const firstTrimValue = finiteOr(settings?.trimRange?.[0], 0);
  const secondTrimValue = finiteOr(settings?.trimRange?.[1], metadata.duration);
  let trimStart = clamp(Math.min(firstTrimValue, secondTrimValue), 0, metadata.duration);
  let trimEnd = clamp(Math.max(firstTrimValue, secondTrimValue), 0, metadata.duration);

  if (trimEnd <= trimStart) {
    const minimumDuration = Math.min(0.001, metadata.duration);
    if (trimStart + minimumDuration <= metadata.duration) {
      trimEnd = trimStart + minimumDuration;
    } else {
      trimStart = Math.max(0, metadata.duration - minimumDuration);
      trimEnd = metadata.duration;
    }
  }

  const cropWidth = clamp(
    finiteOr(settings?.crop?.width, 100),
    MIN_CROP_PERCENT,
    100
  );
  const cropHeight = clamp(
    finiteOr(settings?.crop?.height, 100),
    MIN_CROP_PERCENT,
    100
  );

  return {
    format: isStudioOutputFormat(settings?.format) ? settings.format : "mp4",
    trimStart,
    trimEnd,
    crop: {
      x: clamp(finiteOr(settings?.crop?.x, 0), 0, 100 - cropWidth),
      y: clamp(finiteOr(settings?.crop?.y, 0), 0, 100 - cropHeight),
      width: cropWidth,
      height: cropHeight,
    },
    speed: clamp(finiteOr(settings?.speed, 1), 0.25, 4),
    scale: clamp(finiteOr(settings?.scale, 100), 25, 100),
    mp4: {
      rateControl: isStudioMp4RateControl(settings?.mp4?.rateControl)
        ? settings.mp4.rateControl
        : "quality",
      videoBitrateKbps: clampInteger(
        settings?.mp4?.videoBitrateKbps,
        MIN_VIDEO_BITRATE_KBPS,
        MAX_VIDEO_BITRATE_KBPS,
        2_500
      ),
      crf: clampInteger(settings?.mp4?.crf, 0, 51, 24),
      frameRate: isStudioMp4FrameRate(settings?.mp4?.frameRate)
        ? settings.mp4.frameRate
        : "source",
      includeAudio: settings?.mp4?.includeAudio === true,
      audioBitrateKbps: clampInteger(
        settings?.mp4?.audioBitrateKbps,
        MIN_AUDIO_BITRATE_KBPS,
        MAX_AUDIO_BITRATE_KBPS,
        128
      ),
    },
    gif: {
      fps: clampInteger(settings?.gif?.fps, 5, 30, 15),
      colors: clampInteger(settings?.gif?.colors, 32, 256, 128),
      dither: isStudioGifDither(settings?.gif?.dither) ? settings.gif.dither : "sierra2_4a",
      loopForever: settings?.gif?.loopForever === true,
      dropEverySecondFrame: settings?.gif?.dropEverySecondFrame === true,
      removeDuplicateFrames: settings?.gif?.removeDuplicateFrames === true,
      optimizeChangedRegions: settings?.gif?.optimizeChangedRegions === true,
      gifsicleLossy: clampInteger(settings?.gif?.gifsicleLossy, 0, 200, 0),
    },
    webp: {
      fps: clampInteger(settings?.webp?.fps, 5, 30, 15),
      quality: clampInteger(settings?.webp?.quality, 10, 100, 75),
      compressionLevel: clampInteger(settings?.webp?.compressionLevel, 0, 6, 4),
      lossless: settings?.webp?.lossless === true,
      loopForever: settings?.webp?.loopForever === true,
    },
  };
}

function getPixelCrop(metadata: StudioMediaMetadata, crop: StudioCrop): PixelCrop {
  const x = Math.min(metadata.width - 1, Math.floor((metadata.width * crop.x) / 100));
  const y = Math.min(metadata.height - 1, Math.floor((metadata.height * crop.y) / 100));
  const right = Math.min(
    metadata.width,
    Math.max(x + 1, Math.ceil((metadata.width * (crop.x + crop.width)) / 100))
  );
  const bottom = Math.min(
    metadata.height,
    Math.max(y + 1, Math.ceil((metadata.height * (crop.y + crop.height)) / 100))
  );

  return {
    x,
    y,
    width: right - x,
    height: bottom - y,
  };
}

function assertUsableMetadata(metadata: StudioMediaMetadata): void {
  if (
    !metadata ||
    !Number.isFinite(metadata.width) ||
    metadata.width <= 0 ||
    !Number.isFinite(metadata.height) ||
    metadata.height <= 0 ||
    !Number.isFinite(metadata.duration) ||
    metadata.duration <= 0 ||
    !Number.isFinite(metadata.fps) ||
    metadata.fps <= 0 ||
    readStreamIndex(metadata.videoStreamIndex) === null
  ) {
    throw new Error(
      "Studio media metadata must include a usable video stream with positive finite width, height, duration, and frame rate."
    );
  }
}

function readFrameRate(stream: ProbeStream): number | null {
  return parseRational(stream.avg_frame_rate) ?? parseRational(stream.r_frame_rate);
}

function parseRational(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) && value > 0 ? value : null;
  }

  if (typeof value !== "string" || value.trim() === "") {
    return null;
  }

  const parts = value.trim().split("/");
  if (parts.length === 1) {
    return readPositiveNumber(parts[0]);
  }
  if (parts.length !== 2) {
    return null;
  }

  const numerator = Number(parts[0]);
  const denominator = Number(parts[1]);
  const result = numerator / denominator;
  return Number.isFinite(result) && numerator > 0 && denominator > 0 && result > 0
    ? result
    : null;
}

function readRotation(stream: ProbeStream): number {
  const sideData = Array.isArray(stream.side_data_list) ? stream.side_data_list : [];
  const sideDataRotation = sideData
    .map((entry) => readFiniteNumber(entry?.rotation))
    .find((value): value is number => value !== null);
  const tagRotation = readFiniteNumber(stream.tags?.rotate);
  const rawRotation = sideDataRotation ?? tagRotation ?? 0;
  const normalized = ((Math.round(rawRotation) % 360) + 360) % 360;
  return normalized;
}

function isProbeStream(value: unknown): value is ProbeStream {
  return value !== null && typeof value === "object";
}

function isAttachedPicture(stream: ProbeStream): boolean {
  return Number(stream.disposition?.attached_pic) === 1;
}

function readPositiveNumber(value: unknown): number | null {
  const parsed = readFiniteNumber(value);
  return parsed !== null && parsed > 0 ? parsed : null;
}

function readFiniteNumber(value: unknown): number | null {
  if (typeof value !== "number" && typeof value !== "string") {
    return null;
  }

  if (typeof value === "string" && value.trim() === "") {
    return null;
  }

  const parsed = typeof value === "number" ? value : Number(value.trim());
  return Number.isFinite(parsed) ? parsed : null;
}

function readStreamIndex(value: unknown): number | null {
  const parsed = readFiniteNumber(value);
  return parsed !== null && Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
}

function streamSpecifier(index: number): string {
  return `[0:${index}]`;
}

function toPositiveEven(value: number): number {
  return Math.max(2, Math.floor(value / 2) * 2);
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}

function finiteOr(value: unknown, fallback: number): number {
  const parsed = readFiniteNumber(value);
  return parsed ?? fallback;
}

function clampInteger(
  value: unknown,
  minimum: number,
  maximum: number,
  fallback: number
): number {
  return Math.round(clamp(finiteOr(value, fallback), minimum, maximum));
}

function formatNumber(value: number): string {
  return Number(value.toFixed(NUMBER_PRECISION)).toString();
}

function isStudioOutputFormat(value: unknown): value is StudioOutputFormat {
  return value === "mp4" || value === "gif" || value === "webp" || value === "ogg";
}

function isStudioMp4FrameRate(value: unknown): value is StudioMp4FrameRate {
  return value === "source" || value === 24 || value === 30 || value === 60;
}

function isStudioMp4RateControl(value: unknown): value is StudioMp4RateControl {
  return value === "bitrate" || value === "quality";
}

function isStudioGifDither(value: unknown): value is StudioGifDither {
  return (
    value === "none" ||
    value === "bayer" ||
    value === "floyd_steinberg" ||
    value === "sierra2_4a"
  );
}
