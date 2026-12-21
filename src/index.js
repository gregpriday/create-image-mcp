#!/usr/bin/env node

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import OpenAI, { toFile, APIConnectionError, APIConnectionTimeoutError, APIUserAbortError } from "openai";
import { readFileSync, writeFileSync, mkdirSync, existsSync, statSync, realpathSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join, extname, basename, resolve } from "path";
import { homedir } from "os";
import { getStyle, getStyleNames, listStyles } from "./styles.js";
import { loadEnvFiles, usableKey } from "./env.js";
import {
  GEMINI_MODELS,
  GEMINI_API_KEY_VARS,
  GEMINI_ASPECT_RATIOS,
  GEMINI_MAX_INPUT_IMAGES,
  GEMINI_THINKING_LEVELS,
  isGeminiModel,
  findGeminiApiKey,
  createGeminiClient,
  resolveGeminiSize,
  buildGeminiRequest,
  parseGeminiResponse,
  geminiErrorMessage,
  geminiRetryDelayMs,
  isGeminiInvalidKeyError,
} from "./gemini.js";

// Take API keys and the default model from <cwd>/.env or ~/.env when not
// already set (see src/env.js for the allowed keys and why nothing else is loaded)
loadEnvFiles();

// Get package version
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const packageJson = JSON.parse(
  readFileSync(join(__dirname, "..", "package.json"), "utf-8")
);

// Detect if running as the entry point vs imported for testing. Comparing real
// paths handles npm link, npx .bin symlinks, and renamed links alike.
function isEntryPoint() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(__filename);
  } catch {
    return false;
  }
}
const isMainModule = isEntryPoint();

// Per-attempt request timeout. High-quality 4K renders can take a few minutes,
// but a stalled request shouldn't hold the tool call for the SDK's 10-minute default.
const REQUEST_TIMEOUT_MS = 5 * 60 * 1000;

// Route SDK logging (enabled by OPENAI_LOG) to stderr; stdout carries MCP messages
const stderrLogger = {
  error: (...args) => console.error(...args),
  warn: (...args) => console.error(...args),
  info: (...args) => console.error(...args),
  debug: (...args) => console.error(...args),
};

// API clients. Either provider's key is enough to start; a call to a model
// whose provider has no key returns an [AUTH_ERROR] explaining what to set.
const openaiApiKey = usableKey(process.env.OPENAI_API_KEY);
const geminiApiKey = findGeminiApiKey();
if (!openaiApiKey && !geminiApiKey && isMainModule) {
  throw new Error(`An API key is required: set OPENAI_API_KEY for GPT Image, or ${GEMINI_API_KEY_VARS.join(" / ")} for Nano Banana`);
}

const openai = openaiApiKey
  ? new OpenAI({ apiKey: openaiApiKey, maxRetries: 0, timeout: REQUEST_TIMEOUT_MS, logger: stderrLogger })
  : null;
const gemini = geminiApiKey
  ? createGeminiClient(geminiApiKey.value, { timeoutMs: REQUEST_TIMEOUT_MS })
  : null;

// Image models. OpenAI: sunburst is the precision model, flare the faster one.
// Google: Nano Banana 3. CREATE_IMAGE_MODEL (or the older OPENAI_IMAGE_MODEL)
// changes the default; any gpt-image-* or gemini-* id works (e.g. a dated snapshot).
// Without either, the default is sunburst, or Nano Banana 3 when only a Gemini key is set.
const OPENAI_MODELS = ["gpt-image-2.6-sunburst", "gpt-image-2.6-flare"];
const KNOWN_MODELS = [...OPENAI_MODELS, ...GEMINI_MODELS];
const IMAGE_MODEL = process.env.CREATE_IMAGE_MODEL?.trim()
  || process.env.OPENAI_IMAGE_MODEL?.trim()
  || (!openaiApiKey && geminiApiKey ? GEMINI_MODELS[0] : OPENAI_MODELS[0]);
const VALID_MODELS = [...new Set([IMAGE_MODEL, ...KNOWN_MODELS])];

// Max input image size (20MB) and count accepted by the edit endpoint
const MAX_IMAGE_SIZE = 20 * 1024 * 1024;
const MAX_INPUT_IMAGES = 16;

// Supported input image mime types (the edit endpoint rejects GIF)
const SUPPORTED_IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp"];

// Prompt limits: the API accepts 32,000 characters including any style preamble
const MAX_PROMPT_LENGTH = 32000;
const MAX_SYSTEM_MESSAGE_LENGTH = 4000;
const MAX_SYSTEM_MESSAGE_FILE_SIZE = 1024 * 1024;

// Size limits for custom WxH sizes
const SIZE_MULTIPLE = 16;
const MAX_SIZE_EDGE = 3840;
const MAX_SIZE_ASPECT_RATIO = 3;
const MIN_SIZE_PIXELS = 655360;
const MAX_SIZE_PIXELS = 8294400;

// Retry configuration
const MAX_RETRIES = 3;
const INITIAL_RETRY_DELAY = 1000; // 1 second
const MAX_RETRY_AFTER_MS = 60 * 1000;

// Network failures worth retrying when there is no HTTP status
const RETRYABLE_NETWORK_CODES = new Set(["ECONNRESET", "ECONNREFUSED", "EPIPE", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "UND_ERR_SOCKET"]);

// Error codes that mean retrying can't help
const NON_RETRYABLE_CODES = new Set(["insufficient_quota", "moderation_blocked", "content_policy_violation"]);

// Filesystem error codes reported as [FILE_ERROR]
const FILE_ERROR_CODES = new Set(["EACCES", "ENOENT", "ENOSPC", "EISDIR", "EROFS", "ENOTDIR", "EPERM", "EEXIST", "EMFILE", "ENAMETOOLONG"]);

/**
 * Decide whether an error from an image request is transient.
 * Retries rate limits, conflicts, request timeouts (408), server errors, and
 * dropped connections; never retries auth, validation, quota exhaustion,
 * safety rejections, cancellation, client-side timeouts, or programming errors.
 */
function isRetryableError(error) {
  if (!error || NON_RETRYABLE_CODES.has(error.code)) return false;
  // SDK error classes all report name "Error", so match on class. The timeout
  // class extends APIConnectionError and must be excluded first.
  if (error instanceof APIUserAbortError || error.name === "AbortError") return false;
  if (error instanceof APIConnectionTimeoutError) return false;
  if (error instanceof APIConnectionError) return true;
  const status = error.status || error.statusCode;
  if (status) {
    return status === 408 || status === 409 || status === 429 || status >= 500;
  }
  return RETRYABLE_NETWORK_CODES.has(error.code ?? error.cause?.code);
}

/**
 * Milliseconds the API asked us to wait (Retry-After header, as seconds or an
 * HTTP date), capped at MAX_RETRY_AFTER_MS.
 */
function retryAfterMs(error) {
  const header = typeof error?.headers?.get === "function"
    ? error.headers.get("retry-after")
    : error?.headers?.["retry-after"];
  // Gemini errors have no headers but may carry RetryInfo in the body
  if (!header) return error?.name === "ApiError" ? Math.min(geminiRetryDelayMs(error), MAX_RETRY_AFTER_MS) : 0;
  const seconds = Number(header);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - Date.now();
  return Number.isFinite(ms) && ms > 0 ? Math.min(ms, MAX_RETRY_AFTER_MS) : 0;
}

/**
 * Wait for ms, rejecting early if the signal aborts.
 */
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error("Request was cancelled"));
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(signal.reason ?? new Error("Request was cancelled"));
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Retry helper with exponential backoff and jitter. Honors Retry-After.
 * @param {Function} fn - Async function to retry
 * @param {number} maxRetries - Maximum number of retries after the first attempt
 * @param {number} initialDelay - Initial delay in milliseconds
 * @param {AbortSignal} [signal] - Cancels waiting between attempts
 * @returns {Promise} Result of the function
 */
async function retryWithBackoff(fn, maxRetries = MAX_RETRIES, initialDelay = INITIAL_RETRY_DELAY, signal) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (attempt >= maxRetries || signal?.aborted || !isRetryableError(error)) {
        throw error;
      }
      const backoff = initialDelay * Math.pow(2, attempt) * (1 + Math.random() * 0.25);
      const delay = Math.round(Math.max(backoff, retryAfterMs(error)));
      console.error(`[RETRY] Attempt ${attempt + 1}/${maxRetries + 1} failed: ${error.message || "Unknown error"}. Retrying in ${delay}ms...`);
      await sleep(delay, signal);
    }
  }
}

/**
 * Resolve a user-supplied path to an absolute path, expanding a leading ~.
 * Relative paths resolve against the server's working directory.
 * @param {string} filePath - Path as provided by the caller
 * @returns {string} Absolute path
 */
function resolvePath(filePath) {
  const trimmed = filePath.trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/")) return join(homedir(), trimmed.slice(2));
  return resolve(trimmed);
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * Identify an image by its leading bytes rather than trusting the extension.
 * @param {Buffer} buffer - File contents
 * @returns {string|null} Mime type, or null if unrecognized
 */
function detectImageType(buffer) {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(PNG_SIGNATURE)) return "image/png";
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return "image/jpeg";
  if (buffer.length >= 12 && buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  if (buffer.length >= 4 && buffer.toString("ascii", 0, 4) === "GIF8") return "image/gif";
  return null;
}

/**
 * Read pixel dimensions from PNG, JPEG, or WebP bytes.
 * @param {Buffer} buffer - Image bytes
 * @returns {{ width: number, height: number } | null} Dimensions, or null if unknown
 */
function imageDimensions(buffer) {
  const valid = (width, height) => (width > 0 && height > 0 ? { width, height } : null);
  const type = detectImageType(buffer);
  if (type === "image/png") {
    // IHDR must be the first chunk, 13 bytes long
    if (buffer.length < 24 || buffer.readUInt32BE(8) !== 13 || buffer.toString("ascii", 12, 16) !== "IHDR") return null;
    return valid(buffer.readUInt32BE(16), buffer.readUInt32BE(20));
  }
  if (type === "image/jpeg") {
    // Walk the segments to the first start-of-frame marker (SOF0-SOF15, minus DHT/JPG/DAC)
    let offset = 2;
    while (offset + 4 <= buffer.length) {
      if (buffer[offset] !== 0xff) return null;
      const marker = buffer[offset + 1];
      if (marker === 0xff) { offset++; continue; }
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) { offset += 2; continue; }
      // Start of scan or end of image without a frame header: no dimensions
      if (marker === 0xda || marker === 0xd9) return null;
      const length = buffer.readUInt16BE(offset + 2);
      if (length < 2 || offset + 2 + length > buffer.length) return null;
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        if (length < 8) return null;
        return valid(buffer.readUInt16BE(offset + 7), buffer.readUInt16BE(offset + 5));
      }
      offset += 2 + length;
    }
    return null;
  }
  if (type === "image/webp" && buffer.length >= 30) {
    const chunk = buffer.toString("ascii", 12, 16);
    if (chunk === "VP8X") {
      return valid(1 + buffer.readUIntLE(24, 3), 1 + buffer.readUIntLE(27, 3));
    }
    if (chunk === "VP8L" && buffer[20] === 0x2f) {
      const bits = buffer.readUInt32LE(21);
      return valid(1 + (bits & 0x3fff), 1 + ((bits >> 14) & 0x3fff));
    }
    if (chunk === "VP8 " && buffer[23] === 0x9d && buffer[24] === 0x01 && buffer[25] === 0x2a) {
      return valid(buffer.readUInt16LE(26) & 0x3fff, buffer.readUInt16LE(28) & 0x3fff);
    }
  }
  return null;
}

/**
 * A problem with a caller-supplied input file. Reported as [FILE_ERROR] by type,
 * so a path containing words like "api key" can't be misread as another category.
 */
class InputFileError extends Error {}

/**
 * Read an image file and return its buffer and mime type
 * @param {string} filePath - Path to the image file
 * @returns {{ data: Buffer, mimeType: string }} Buffer and mime type
 */
function readImageFile(filePath) {
  if (!existsSync(filePath)) {
    throw new InputFileError(`Input image file not found: ${filePath}`);
  }

  const stats = statSync(filePath);
  if (!stats.isFile()) {
    throw new InputFileError(`Input image is not a regular file: ${filePath}`);
  }
  if (stats.size > MAX_IMAGE_SIZE) {
    throw new InputFileError(`Input image exceeds 20MB limit: ${filePath} (${(stats.size / 1024 / 1024).toFixed(1)}MB)`);
  }

  const data = readFileSync(filePath);
  const mimeType = detectImageType(data);
  if (!mimeType || !SUPPORTED_IMAGE_TYPES.includes(mimeType)) {
    const detected = mimeType ? ` (detected ${mimeType})` : "";
    throw new InputFileError(`Unsupported image type for ${filePath}${detected}. Supported: ${SUPPORTED_IMAGE_TYPES.join(", ")}`);
  }

  return {
    data,
    mimeType,
  };
}

// Create MCP server (only when running as main)
const server = isMainModule ? new Server(
  {
    name: "create-image",
    version: packageJson.version,
  },
  {
    capabilities: {
      tools: {},
    },
  }
) : null;

// Valid configuration options
const SIZE_PRESETS = ["1024x1024", "1024x1536", "1536x1024", "2048x2048", "2048x1152", "1152x2048", "3840x2160", "2160x3840", "auto"];
const VALID_MODERATIONS = ["auto", "low"];
const VALID_QUALITIES = ["low", "medium", "high", "auto"];
const VALID_BACKGROUNDS = ["transparent", "opaque", "auto"];
const VALID_OUTPUT_MIME_TYPES = ["image/png", "image/jpeg", "image/webp"];
const VALID_INPUT_FIDELITIES = ["high", "low"];

// Output file extensions and the formats they imply
const EXTENSION_MIME_TYPES = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
};
const MIME_TYPE_EXTENSIONS = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
};

// Tool description doubles as a settings guide for the calling agent. Speed and
// cost notes come from measured runs (1024x1024: high quality used ~9x the output
// tokens of low; flare finished high quality in ~60% of sunburst's time; Nano
// Banana 3 at 1K took 8-11s and returned JPEG unless the background was transparent).
const TOOL_DESCRIPTION = [
  "Generate or edit images with OpenAI GPT Image 2.6 or Google Nano Banana 3 (Gemini) and save them to disk. Use when asked to 'create an image', 'generate a picture', 'draw', 'make an illustration', 'design a logo/icon/mockup', 'edit an image', 'transform a photo', or any visual content creation request. Pass input_images to edit, combine, or restyle existing images.",
  "",
  `The defaults (${IMAGE_MODEL}, auto quality, square 1024px) work well for most requests. When the request calls for something else:`,
  `- model: 'gpt-image-2.6-sunburst' is the precision model: best for final assets, legible text, logos, and fine detail. 'gpt-image-2.6-flare' is faster: use it for drafts and batches of variations. 'gemini-nano-banana-3' (Google Nano Banana 3) is strong at photorealism, editing and combining reference photos (up to 14), keeping a character or product consistent across images, and very large output (size tiers up to 8K); it saves JPEG unless the background is transparent. Default: '${IMAGE_MODEL}'.`,
  "- quality: 'low' for quick drafts (cheapest); 'medium' for everyday images; 'high' for final deliverables, small or dense text, and detailed scenes; 'auto' (default) lets the model decide. For Nano Banana, quality sets how long the model reasons (low=minimal, high=high), not the resolution.",
  "- size (GPT Image): '1024x1024' square, '1536x1024' landscape, '1024x1536' portrait, '2048x1152' 16:9, '1152x2048' 9:16, up to '3840x2160'/'2160x3840' for 4K. Bigger sizes cost more and take longer.",
  "- size (Nano Banana): a tier '1K' (default), '2K', '4K', or '8K' plus aspect_ratio (e.g. '16:9'), or an exact 'WIDTHxHEIGHT' totalling 0.26-4.2 megapixels (e.g. 512x512 to 2048x2048).",
  "- background 'transparent' for logos, icons, and stickers. GPT Image: PNG or WebP only; use a .jpg output_file with output_compression for smaller photographic files.",
  "- A common flow: iterate with flare at low quality, then produce the final with sunburst or Nano Banana at high quality.",
  "",
  "Use absolute output_file paths; relative paths resolve against the server's working directory. The file extension is corrected to match the format actually saved. The response lists each saved file with the model, pixel size, and quality actually used.",
].join("\n");

/**
 * JSON Schema properties for create_image. A function because the style enum
 * reflects the create-image-styles/ directory at call time.
 */
function inputSchemaProperties() {
  const styleNames = getStyleNames();
  return {
    prompt: {
      type: "string",
      description: "A detailed description of the image to generate, or editing instructions when input images are provided. Be specific about style, composition, colors, mood, and subject matter for best results.",
      minLength: 1,
      maxLength: 32000,
      examples: [
        "A serene mountain landscape at sunset with golden light",
        "A futuristic city skyline with flying cars, cyberpunk style",
        "Change the background to a beach scene",
        "Make this image look like a watercolor painting",
      ],
    },
    model: {
      type: "string",
      description: `Image model. 'gpt-image-2.6-sunburst' (OpenAI): precision model for final assets, legible text, and fine detail. 'gpt-image-2.6-flare' (OpenAI): faster model for drafts, exploration, and variations. 'gemini-nano-banana-3' (Google Nano Banana 3): photorealism, multi-image editing and compositing, consistent characters/products, size tiers up to 8K; saves JPEG (PNG when the background is transparent). Default: '${IMAGE_MODEL}'.`,
      enum: VALID_MODELS,
      default: IMAGE_MODEL,
    },
    style: {
      type: "string",
      description: "Optional style preset that guides image generation towards a specific visual style.",
      enum: styleNames,
      examples: styleNames,
    },
    input_images: {
      oneOf: [
        {
          type: "string",
          description: "A single file path or a JSON-encoded array of file paths.",
        },
        {
          type: "array",
          items: { type: "string", minLength: 1 },
          minItems: 1,
          maxItems: MAX_INPUT_IMAGES,
        },
      ],
      description: "File paths to input images for editing or style reference. Supports PNG, JPEG, and WebP formats. Up to 16 images for GPT Image or 14 for Nano Banana, max 20MB each (keep Nano Banana inputs under about 20MB in total). When provided, the prompt should describe how to modify or use these images. Accepts a single path string, a JSON-encoded array string, or an array of strings.",
      examples: [
        "./photo.jpg",
        ["./photo.jpg"],
        ["./source.png", "./style-reference.jpg"],
      ],
    },
    output_file: {
      type: "string",
      description: "File path to save the generated image. Supports both absolute paths (/Users/name/image.png) and relative paths (./output/image.png). Absolute paths are recommended; '~/' expands to the home directory. GPT Image: the extension picks the output format (.png, .jpg/.jpeg, .webp) unless output_mime_type is set, in which case the extension is corrected to match. Nano Banana picks its own format (JPEG, or PNG with a transparent background) and the extension is corrected to match; an existing input image is never overwritten by that correction. The saved absolute path is returned in the response.",
      examples: [
        "./generated-image.png",
        "output/my-image.png",
        "/Users/john/Documents/image.png",
      ],
    },
    size: {
      type: "string",
      description: "Output size. GPT Image: WIDTHxHEIGHT. Pick the aspect ratio for the use: '1024x1024' square, '1536x1024' landscape (3:2), '1024x1536' portrait (2:3), '2048x1152' 16:9 banner/slide, '1152x2048' 9:16 story, '2048x2048' large square, '3840x2160'/'2160x3840' 4K. Custom sizes are fine if both edges are multiples of 16, the longest edge is at most 3840, the aspect ratio is at most 3:1, and the total is 655,360-8,294,400 pixels. 'auto' lets the model pick (dimensions are unpredictable, e.g. 1312x1199). Default '1024x1024'. Nano Banana: '1K' (default), '2K', '4K', or '8K' combined with aspect_ratio, an exact WIDTHxHEIGHT totalling 262,144-4,194,304 pixels (e.g. 512x512 up to 2048x2048, or 3000x500; not combined with aspect_ratio), or 'auto' (the model picks the size, and the shape too unless aspect_ratio is set). Larger sizes cost more and take longer.",
      pattern: "^(auto|[0-9]+x[0-9]+|[1248][Kk])$",
      examples: [...SIZE_PRESETS, "2K", "4K"],
    },
    aspect_ratio: {
      type: "string",
      description: "Nano Banana only: aspect ratio for a size tier ('1K', '2K', '4K', '8K') or 'auto'. Omitted: square for new images; for edits the model follows the input images. Not used by GPT Image models (set size to WIDTHxHEIGHT instead).",
      enum: GEMINI_ASPECT_RATIOS,
      examples: ["16:9", "9:16", "4:3", "1:1"],
    },
    quality: {
      type: "string",
      description: "Rendering quality; the biggest lever on cost and speed for GPT Image. 'low': fast drafts and thumbnails (about 1/9 the output tokens of high). 'medium': everyday images. 'high': final deliverables, small or dense text, intricate detail. 'auto' (default): the model decides. For Nano Banana this sets the thinking level (low=minimal, medium, high) rather than resolution.",
      enum: VALID_QUALITIES,
      default: "auto",
      examples: ["auto", "high", "medium", "low"],
    },
    background: {
      type: "string",
      description: "Background style for the generated image. 'transparent' generates images with a transparent background (GPT Image: requires PNG or WebP output; Nano Banana: always saves PNG), 'opaque' forces a solid background, 'auto' lets the model decide.",
      enum: VALID_BACKGROUNDS,
      default: "auto",
      examples: ["auto", "transparent", "opaque"],
    },
    number_of_images: {
      type: "integer",
      description: "Number of variations to generate in one call (1-4). Multiple images are saved with numbered filenames (e.g., output_1.png, output_2.png). Each variation is billed separately; consider flare or low quality when exploring. Nano Banana makes one request per image, run in parallel.",
      minimum: 1,
      maximum: 4,
      default: 1,
      examples: [1, 2, 4],
    },
    output_mime_type: {
      type: "string",
      description: "GPT Image only: output image format. 'image/png' supports transparency, 'image/jpeg' for smaller file sizes, 'image/webp' for modern web use. Defaults to the format implied by output_file's extension, or PNG. Nano Banana chooses its own format (JPEG, or PNG with a transparent background).",
      enum: VALID_OUTPUT_MIME_TYPES,
      examples: ["image/png", "image/jpeg", "image/webp"],
    },
    output_compression: {
      type: "integer",
      description: "GPT Image only: compression level (0-100) for JPEG or WebP output. Lower values give smaller files. Not valid for PNG.",
      minimum: 0,
      maximum: 100,
      examples: [80, 50],
    },
    moderation: {
      type: "string",
      description: "GPT Image only: content moderation strictness. 'auto' (the API's default) is the standard filter; 'low' is less restrictive, useful when benign requests are being blocked.",
      enum: VALID_MODERATIONS,
    },
    system_message_file: {
      type: "string",
      description: "File path to a text file containing system-level instructions. The file contents are prepended to the prompt (truncated to 4000 chars). Use for persistent style guidelines, brand constraints, or negative constraints. The content is prepended to the prompt for every model.",
      examples: [
        "./system-prompt.txt",
        "/Users/john/brand-guidelines.txt",
      ],
    },
    mask: {
      type: "string",
      description: "File path to a PNG mask for targeted inpainting of the first input image; requires input_images. The convention differs by model. GPT Image: a PNG with an alpha channel, where transparent areas are edited. Nano Banana: a black-and-white PNG the same size as the image, where white areas are edited and black areas are kept.",
      examples: [
        "./mask.png",
        "/Users/john/Documents/mask.png",
      ],
    },
    input_fidelity: {
      type: "string",
      description: "GPT Image only: controls how strictly the output image preserves the original input image details. 'high' preserves more details, 'low' allows more creative freedom. Requires input_images.",
      enum: VALID_INPUT_FIDELITIES,
      examples: ["high", "low"],
    },
  };
}

// List available tools handler (registered below when running as server)
const listToolsHandler = async () => {
  return {
    tools: [
      {
        name: "create_image",
        title: "Create Image",
        description: TOOL_DESCRIPTION,
        inputSchema: {
          type: "object",
          additionalProperties: false,
          properties: inputSchemaProperties(),
          required: ["prompt", "output_file"],
        },
        annotations: {
          title: "Create Image",
          readOnlyHint: false,
          // Writes to output_file, replacing any existing file at that path
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
    ],
  };
};

/**
 * Check a size string against the model's resolution limits.
 * @param {string} size - "auto" or "WIDTHxHEIGHT"
 * @returns {string|null} Error message, or null if valid
 */
function validateSize(size) {
  if (size === "auto") return null;
  const match = typeof size === "string" ? /^(\d+)x(\d+)$/.exec(size) : null;
  if (!match) {
    return `size must be "auto" or WIDTHxHEIGHT (e.g. 1536x1024). Got: ${size}`;
  }
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (width % SIZE_MULTIPLE !== 0 || height % SIZE_MULTIPLE !== 0) {
    return `size width and height must both be multiples of ${SIZE_MULTIPLE}. Got: ${size}`;
  }
  if (Math.max(width, height) > MAX_SIZE_EDGE) {
    return `size longest edge must be at most ${MAX_SIZE_EDGE}px. Got: ${size}`;
  }
  if (Math.max(width, height) > MAX_SIZE_ASPECT_RATIO * Math.min(width, height)) {
    return `size aspect ratio must be at most ${MAX_SIZE_ASPECT_RATIO}:1. Got: ${size}`;
  }
  const pixels = width * height;
  if (pixels < MIN_SIZE_PIXELS || pixels > MAX_SIZE_PIXELS) {
    return `size must total between ${MIN_SIZE_PIXELS.toLocaleString("en-US")} and ${MAX_SIZE_PIXELS.toLocaleString("en-US")} pixels (e.g. 1024x640 up to 3840x2160). Got: ${size}`;
  }
  return null;
}

/**
 * Some MCP clients send numbers as strings; turn "2" into 2 and leave
 * anything else untouched for validation to reject.
 */
function coerceInteger(value) {
  if (typeof value === "string" && /^\s*\d+\s*$/.test(value)) return Number(value);
  return value;
}

/**
 * Normalize input_images to an array.
 * Accepts: undefined/null, a string (single path or JSON-encoded array), or an array.
 */
function normalizeInputImages(value) {
  if (value === undefined || value === null) return value;
  if (Array.isArray(value)) return value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) return parsed;
      } catch {
        // Not valid JSON, treat as single path
      }
    }
    return [trimmed];
  }
  return value;
}

/**
 * Accept { openai, gemini } or a bare OpenAI-compatible client.
 */
function resolveClients(apiClient) {
  if (!apiClient) return { openai: null, gemini: null };
  if (apiClient.images) return { openai: apiClient, gemini: null };
  return { openai: apiClient.openai ?? null, gemini: apiClient.gemini ?? null };
}

/**
 * Handle create_image tool calls.
 * Extracted as a named function so unit tests can call it directly with a mock API client.
 *
 * @param {object} args - Tool arguments (prompt, output_file, etc.)
 * @param {object} apiClient - { openai, gemini } clients, or a bare OpenAI-compatible
 *   client (images.generate/edit). gemini is a createGeminiClient()-style object
 *   with generateContent(request, { apiVersion, signal }).
 * @param {object} [options] - Optional configuration
 * @param {number} [options.maxRetries] - Max retry attempts
 * @param {number} [options.retryDelay] - Initial retry delay in ms
 * @param {AbortSignal} [options.signal] - Cancels the API request and retries
 * @returns {Promise<object>} MCP tool result
 */
async function handleCreateImage(args, apiClient, options = {}) {
  // Helper to return a tool-level error (visible to the model, not a protocol error)
  function toolError(message) {
    return {
      isError: true,
      content: [{ type: "text", text: message }],
    };
  }

  // Reject arguments the schema doesn't define rather than silently ignoring them
  const knownArgs = Object.keys(inputSchemaProperties());
  const unknownArgs = Object.keys(args).filter((key) => !knownArgs.includes(key));
  if (unknownArgs.length > 0) {
    return toolError(`Unknown parameter${unknownArgs.length > 1 ? "s" : ""}: ${unknownArgs.join(", ")}. Valid parameters: ${knownArgs.join(", ")}`);
  }

  // Resolve style preset (if provided)
  const styleName = args.style;
  let style = null;
  if (styleName !== undefined && styleName !== null) {
    if (typeof styleName !== "string") {
      return toolError("style must be a string");
    }
    style = getStyle(styleName);
    if (!style) {
      return toolError(`Unknown style: "${styleName}". Available styles: ${getStyleNames().join(", ")}`);
    }
  }

  // Apply style defaults (user-provided args take priority)
  const styleDefaults = style ? style.defaults || {} : {};

  const clients = resolveClients(apiClient);
  const prompt = args.prompt;
  const inputImages = normalizeInputImages(args.input_images);
  const outputFile = args.output_file;
  // Defaults apply only to absent values, so an invalid value like false is rejected
  const model = args.model ?? styleDefaults.model ?? IMAGE_MODEL;
  const isGemini = isGeminiModel(model);
  const providerName = isGemini ? "Gemini" : "OpenAI";
  // Nano Banana picks its own size when none is given, so the GPT default stays out of its way
  // An explicit Nano Banana aspect_ratio outranks a style's exact pixel size
  const styleSize = isGemini && args.aspect_ratio != null ? undefined : styleDefaults.size;
  const size = args.size ?? styleSize ?? (isGemini ? undefined : "1024x1024");
  const quality = args.quality ?? styleDefaults.quality ?? "auto";
  const background = args.background ?? styleDefaults.background ?? "auto";
  const numberOfImages = coerceInteger(args.number_of_images ?? 1);
  const explicitCompression = coerceInteger(args.output_compression);
  const moderation = args.moderation ?? styleDefaults.moderation;
  // Format priority: explicit output_mime_type → output_file extension → style default → PNG
  const outputExtMimeType = typeof outputFile === "string"
    ? EXTENSION_MIME_TYPES[extname(outputFile.trim()).toLowerCase()]
    : undefined;
  const outputMimeType = args.output_mime_type ?? outputExtMimeType ?? styleDefaults.output_mime_type ?? "image/png";
  // A style's compression default only applies to formats that support it;
  // compression the caller passes explicitly is validated as given
  const outputCompression = explicitCompression ?? (outputMimeType !== "image/png" ? coerceInteger(styleDefaults.output_compression) : undefined);
  const systemMessageFile = args.system_message_file;
  const mask = args.mask;
  const inputFidelity = args.input_fidelity;

  // Input validation for prompt
  if (!prompt) {
    return toolError("Missing required parameter: prompt");
  }

  if (typeof prompt !== "string") {
    return toolError("Prompt must be a string");
  }

  if (prompt.trim().length === 0) {
    return toolError("Prompt cannot be empty");
  }

  if (prompt.length > MAX_PROMPT_LENGTH) {
    return toolError(`Prompt exceeds maximum length of ${MAX_PROMPT_LENGTH} characters`);
  }

  // Input validation for input_images (if provided, already normalized to array)
  if (inputImages !== undefined && inputImages !== null) {
    if (!Array.isArray(inputImages)) {
      return toolError("input_images must be a string, a JSON-encoded array, or an array of file paths");
    }

    if (inputImages.length === 0) {
      return toolError("input_images cannot be empty");
    }

    if (!isGemini && inputImages.length > MAX_INPUT_IMAGES) {
      return toolError(`input_images accepts at most ${MAX_INPUT_IMAGES} images. Got: ${inputImages.length}`);
    }

    for (const imgPath of inputImages) {
      if (typeof imgPath !== "string" || imgPath.trim().length === 0) {
        return toolError("Each input_images entry must be a non-empty string file path");
      }
    }
  }

  // Input validation for system_message_file (if provided)
  let systemMessage = null;
  if (systemMessageFile !== undefined && systemMessageFile !== null) {
    if (typeof systemMessageFile !== "string") {
      return toolError("system_message_file must be a string");
    }
    if (systemMessageFile.trim().length === 0) {
      return toolError("system_message_file cannot be empty");
    }
    const systemMessagePath = resolvePath(systemMessageFile);
    if (!existsSync(systemMessagePath) || !statSync(systemMessagePath).isFile()) {
      return toolError(`System message file not found: ${systemMessageFile}`);
    }
    if (statSync(systemMessagePath).size > MAX_SYSTEM_MESSAGE_FILE_SIZE) {
      return toolError(`System message file is too large (max 1MB; only the first ${MAX_SYSTEM_MESSAGE_LENGTH} characters are used): ${systemMessageFile}`);
    }
    try {
      systemMessage = readFileSync(systemMessagePath, "utf-8").slice(0, MAX_SYSTEM_MESSAGE_LENGTH);
    } catch (error) {
      return toolError(`[FILE_ERROR] Could not read system message file: ${error.message}`);
    }
  }

  // Input validation for output_file (required)
  if (!outputFile) {
    return toolError("Missing required parameter: output_file");
  }

  if (typeof outputFile !== "string") {
    return toolError("output_file must be a string");
  }

  if (outputFile.trim().length === 0) {
    return toolError("output_file cannot be empty");
  }

  if (/[\\/]$/.test(outputFile.trim()) || (existsSync(resolvePath(outputFile)) && statSync(resolvePath(outputFile)).isDirectory())) {
    return toolError(`output_file must be a file path, not a directory: ${outputFile}`);
  }

  if (!VALID_MODELS.includes(model)) {
    return toolError(`model must be one of: ${VALID_MODELS.join(", ")}. Got: ${model}`);
  }

  // Options that only one provider understands are rejected when passed
  // explicitly; style defaults for them are simply not applied
  if (isGemini) {
    const gptOnly = ["output_mime_type", "output_compression", "moderation", "input_fidelity"]
      .filter((key) => args[key] !== undefined && args[key] !== null);
    if (gptOnly.length > 0) {
      return toolError(`${gptOnly.join(", ")} ${gptOnly.length > 1 ? "are GPT Image options" : "is a GPT Image option"} that ${model} doesn't support. Nano Banana saves JPEG, or PNG when background is 'transparent'; omit ${gptOnly.length > 1 ? "them" : "it"} or use a gpt-image model.`);
    }
  } else if (args.aspect_ratio !== undefined && args.aspect_ratio !== null) {
    return toolError(`aspect_ratio applies to Nano Banana models only; for ${model} set size to WIDTHxHEIGHT (e.g. 2048x1152 for 16:9).`);
  }

  // Input validation for size
  let geminiSize = null;
  if (isGemini) {
    geminiSize = resolveGeminiSize({ size, aspectRatio: args.aspect_ratio, hasInputImages: Boolean(inputImages) });
    if (geminiSize.error) {
      return toolError(geminiSize.error);
    }
  } else {
    if (typeof size === "string" && /^[1248]k$/i.test(size)) {
      return toolError(`size '${size}' is a Nano Banana size tier; ${model} takes WIDTHxHEIGHT (e.g. 2048x2048 or 3840x2160), or use model 'gemini-nano-banana-3'.`);
    }
    const sizeError = validateSize(size);
    if (sizeError) {
      return toolError(sizeError);
    }
  }

  if (isGemini && inputImages && inputImages.length > GEMINI_MAX_INPUT_IMAGES) {
    return toolError(`${model} accepts at most ${GEMINI_MAX_INPUT_IMAGES} input images. Got: ${inputImages.length}`);
  }

  // Input validation for quality
  if (!VALID_QUALITIES.includes(quality)) {
    return toolError(`quality must be one of: ${VALID_QUALITIES.join(", ")}. Got: ${quality}`);
  }

  // Input validation for background
  if (!VALID_BACKGROUNDS.includes(background)) {
    return toolError(`background must be one of: ${VALID_BACKGROUNDS.join(", ")}. Got: ${background}`);
  }

  // Input validation for number_of_images
  if (!Number.isInteger(numberOfImages) || numberOfImages < 1 || numberOfImages > 4) {
    return toolError(`number_of_images must be an integer between 1 and 4. Got: ${numberOfImages}`);
  }

  // Input validation for output_mime_type
  if (!isGemini && !VALID_OUTPUT_MIME_TYPES.includes(outputMimeType)) {
    return toolError(`output_mime_type must be one of: ${VALID_OUTPUT_MIME_TYPES.join(", ")}. Got: ${outputMimeType}`);
  }

  if (!isGemini && outputCompression !== undefined && outputCompression !== null) {
    if (!Number.isInteger(outputCompression) || outputCompression < 0 || outputCompression > 100) {
      return toolError(`output_compression must be an integer between 0 and 100. Got: ${outputCompression}`);
    }
    if (outputMimeType === "image/png") {
      return toolError("output_compression only applies to JPEG or WebP output. Use a .jpg/.webp output_file or set output_mime_type.");
    }
  }

  if (!isGemini && moderation !== undefined && moderation !== null && !VALID_MODERATIONS.includes(moderation)) {
    return toolError(`moderation must be one of: ${VALID_MODERATIONS.join(", ")}. Got: ${moderation}`);
  }

  // Cross-field validation: transparent background requires PNG or WebP
  if (!isGemini && background === "transparent" && outputMimeType === "image/jpeg") {
    return toolError("Transparent background requires PNG or WebP output format. JPEG does not support transparency.");
  }

  // Input validation for mask (if provided)
  if (mask !== undefined && mask !== null) {
    if (typeof mask !== "string") {
      return toolError("mask must be a string");
    }
    if (mask.trim().length === 0) {
      return toolError("mask cannot be empty");
    }
    if (!inputImages) {
      return toolError("mask requires input_images: provide the image to edit alongside the mask");
    }
  }

  // Input validation for input_fidelity (if provided)
  if (inputFidelity !== undefined && inputFidelity !== null) {
    if (!VALID_INPUT_FIDELITIES.includes(inputFidelity)) {
      return toolError(`input_fidelity must be one of: ${VALID_INPUT_FIDELITIES.join(", ")}. Got: ${inputFidelity}`);
    }
    if (!inputImages) {
      return toolError("input_fidelity requires input_images: it controls how closely edits preserve the input");
    }
  }

  // The provider's key must be configured; say which variable to set
  if (isGemini && !clients.gemini) {
    return toolError(`[AUTH_ERROR] No Gemini API key is configured, so ${model} is unavailable. Set ${GEMINI_API_KEY_VARS.join(" or ")} in the MCP server's environment, <cwd>/.env, or ~/.env (get a key at https://aistudio.google.com/apikey).`);
  }
  if (!isGemini && !clients.openai) {
    return toolError(`[AUTH_ERROR] No OpenAI API key is configured, so ${model} is unavailable. Set OPENAI_API_KEY in the MCP server's environment, <cwd>/.env, or ~/.env${clients.gemini ? ", or use model 'gemini-nano-banana-3'" : ""}.`);
  }

  try {
    // Map output_mime_type to OpenAI output_format
    const outputFormatMap = {
      "image/png": "png",
      "image/jpeg": "jpeg",
      "image/webp": "webp",
    };
    const outputFormat = outputFormatMap[outputMimeType];

    // Build effective prompt: style system prompt → system_message_file → user prompt
    // (prepended for every model so styles behave the same on both providers)
    const preambleParts = [];
    if (style && style.systemPrompt) {
      preambleParts.push(style.systemPrompt.trim());
    }
    if (systemMessage && systemMessage.trim().length > 0) {
      preambleParts.push(systemMessage.trim());
    }
    const effectivePrompt = preambleParts.length > 0
      ? `${preambleParts.join("\n\n")}\n\n${prompt}`
      : prompt;
    if (effectivePrompt.length > MAX_PROMPT_LENGTH) {
      return toolError(`Prompt plus style/system message is ${effectivePrompt.length} characters; the maximum is ${MAX_PROMPT_LENGTH}. Shorten the prompt.`);
    }

    const hasInputImages = inputImages && inputImages.length > 0;
    const maxRetries = options.maxRetries !== undefined ? options.maxRetries : MAX_RETRIES;
    const retryDelay = options.retryDelay !== undefined ? options.retryDelay : INITIAL_RETRY_DELAY;
    const signal = options.signal;

    let outputImages = [];
    const notes = [];
    let details;
    if (isGemini) {
      // Read inputs up front so a bad path fails before any request is sent
      const images = hasInputImages ? inputImages.map((imgPath) => readImageFile(resolvePath(imgPath))) : [];
      let maskData = null;
      if (hasInputImages && mask) {
        maskData = readImageFile(resolvePath(mask));
        if (maskData.mimeType !== "image/png") {
          return toolError(`mask must be a black-and-white PNG (white = area to edit). Got ${maskData.mimeType}: ${mask}`);
        }
        const maskSize = imageDimensions(maskData.data);
        const baseSize = imageDimensions(images[0].data);
        if (maskSize && baseSize && (maskSize.width !== baseSize.width || maskSize.height !== baseSize.height)) {
          return toolError(`mask must be the same size as the first input image (${baseSize.width}x${baseSize.height}). Got ${maskSize.width}x${maskSize.height}: ${mask}`);
        }
      }
      const { request, apiVersion } = buildGeminiRequest({
        model,
        prompt: effectivePrompt,
        images,
        mask: maskData,
        imageSize: geminiSize.imageSize,
        aspectRatio: geminiSize.aspectRatio,
        quality,
        background,
      });

      // One image per request, so variations are parallel requests
      const settled = await Promise.allSettled(Array.from({ length: numberOfImages }, () => retryWithBackoff(
        () => clients.gemini.generateContent(request, { apiVersion, signal }),
        maxRetries,
        retryDelay,
        signal
      )));
      if (signal?.aborted) {
        return toolError("[CANCELLED] The request was cancelled; no files were written.");
      }

      const failures = [];
      const refusals = [];
      let undecodable = 0;
      let outputTokens = 0;
      let modelVersion;
      for (const outcome of settled) {
        if (outcome.status === "rejected") {
          failures.push(outcome.reason);
          continue;
        }
        const response = outcome.value;
        modelVersion ??= response?.modelVersion;
        outputTokens += response?.usageMetadata?.candidatesTokenCount ?? 0;
        let parsed;
        try {
          parsed = parseGeminiResponse(response);
        } catch {
          undecodable++;
          continue;
        }
        // The last non-thought image is the final render
        const image = parsed.images.at(-1);
        if (!image) {
          refusals.push(parsed);
          continue;
        }
        const mimeType = detectImageType(image.buffer);
        if (!mimeType || !MIME_TYPE_EXTENSIONS[mimeType]) {
          undecodable++;
          continue;
        }
        outputImages.push({ buffer: image.buffer, mimeType });
      }

      if (outputImages.length === 0) {
        // A safety refusal explains the most, then an API error, then the rest
        const safety = refusals.find((refusal) => refusal.safetyReason);
        if (!safety && failures.length > 0) throw failures[0];
        if (!safety && undecodable > 0) {
          return toolError("[API_ERROR] The API returned image data that could not be decoded; no files were written.");
        }
        const refusal = safety ?? refusals[0] ?? {};
        const said = refusal.text ? ` The model said: ${refusal.text}` : "";
        if (refusal.safetyReason) {
          return toolError(`[SAFETY_ERROR] Request blocked by safety filters: ${refusal.safetyReason}.${said}`);
        }
        return toolError(`[NO_IMAGE] No image was generated${refusal.reason ? ` (${refusal.reason})` : ""}. The model may have declined the request.${said}`);
      }
      if (failures.length > 0) {
        notes.push(`Note: ${failures.length} of ${numberOfImages} requests failed: ${geminiErrorMessage(failures[0]?.message) || "unknown error"}`);
      }
      if (refusals.length > 0) {
        const first = refusals.find((refusal) => refusal.safetyReason) ?? refusals[0];
        const reason = first.safetyReason ?? first.reason ?? "no image returned";
        notes.push(`Note: ${refusals.length} of ${numberOfImages} requests returned no image (${reason}).`);
      }
      if (undecodable > 0) {
        notes.push(`Note: ${undecodable} of ${numberOfImages} requests returned image data that could not be decoded.`);
      }

      const dimensions = imageDimensions(outputImages[0].buffer);
      details = [`model ${modelVersion || model}`];
      if (dimensions) details.push(`size ${dimensions.width}x${dimensions.height}`);
      details.push(quality === "auto" ? "default thinking" : `thinking ${GEMINI_THINKING_LEVELS[quality].toLowerCase()}`);
      if (outputTokens) details.push(`${outputTokens} output tokens`);
    } else {

    // Read and prepare input images and mask up front, so a bad path fails
    // immediately instead of being retried as if it were a transient API error
    let imageFiles = [];
    let maskFile = null;
    if (hasInputImages) {
      for (const imgPath of inputImages) {
        const imageData = readImageFile(resolvePath(imgPath));
        const file = await toFile(imageData.data, basename(imgPath), { type: imageData.mimeType });
        imageFiles.push(file);
      }
      if (mask) {
        const maskData = readImageFile(resolvePath(mask));
        if (maskData.mimeType !== "image/png") {
          return toolError(`mask must be a PNG file with an alpha channel. Got ${maskData.mimeType}: ${mask}`);
        }
        maskFile = await toFile(maskData.data, basename(mask), { type: maskData.mimeType });
      }
    }

    const params = {
      model,
      prompt: effectivePrompt,
      size,
      quality,
      background,
      output_format: outputFormat,
      n: numberOfImages,
    };
    if (outputCompression !== undefined && outputCompression !== null) {
      params.output_compression = outputCompression;
    }
    if (moderation) {
      params.moderation = moderation;
    }
    if (hasInputImages) {
      params.image = imageFiles.length === 1 ? imageFiles[0] : imageFiles;
      if (maskFile) {
        params.mask = maskFile;
      }
      if (inputFidelity) {
        params.input_fidelity = inputFidelity;
      }
    }

    // Edit endpoint when input images are provided, otherwise text-to-image
    const requestOptions = signal ? { signal } : undefined;
    const openaiClient = clients.openai;
    const result = await retryWithBackoff(
      () => hasInputImages ? openaiClient.images.edit(params, requestOptions) : openaiClient.images.generate(params, requestOptions),
      maxRetries,
      retryDelay,
      signal
    );

    if (signal?.aborted) {
      return toolError("[CANCELLED] The request was cancelled; no files were written.");
    }

    // Decode and check each image before writing anything
    for (const entry of result?.data ?? []) {
      if (!entry?.b64_json) continue;
      const buffer = Buffer.from(entry.b64_json, "base64");
      if (!detectImageType(buffer)) {
        return toolError("[API_ERROR] The API returned image data that could not be decoded; no files were written.");
      }
      outputImages.push({ buffer, mimeType: outputMimeType });
    }

    if (outputImages.length === 0) {
      return toolError("[NO_IMAGE] No image was generated. The model may have declined the request.");
    }

    if (outputImages.length < numberOfImages) {
      notes.push(`Note: requested ${numberOfImages} images but the API returned ${outputImages.length}.`);
    }
    // The API reports what it actually used, which matters when size or quality was "auto"
    details = [`model ${result.model || model}`, `size ${result.size || size}`, `quality ${result.quality || quality}`];
    if (result.usage?.output_tokens) {
      details.push(`${result.usage.output_tokens} output tokens`);
    }
    }

    // Save images to disk
    // Make the extension match the bytes we actually write: swap a known image
    // extension that disagrees with the format, or append one if missing/unknown
    const savedFiles = [];
    const resolvedOutput = resolvePath(outputFile);
    const requestedExt = extname(resolvedOutput);
    const requestedMimeType = EXTENSION_MIME_TYPES[requestedExt.toLowerCase()];
    const baseName = requestedMimeType
      ? resolvedOutput.slice(0, resolvedOutput.length - requestedExt.length)
      : resolvedOutput;
    const extensionFor = (mimeType) => requestedMimeType === mimeType ? requestedExt : MIME_TYPE_EXTENSIONS[mimeType];
    // Nano Banana picks its own format; say so when it differs from the requested extension
    const correctedMimeTypes = [...new Set(outputImages.map((image) => image.mimeType))]
      .filter((type) => type !== requestedMimeType);
    if (isGemini && requestedMimeType && correctedMimeTypes.length > 0) {
      notes.unshift(`Note: ${model} returns JPEG, or PNG with a transparent background, so ${correctedMimeTypes.map((type) => type.replace("image/", "").toUpperCase()).join("/")} output was saved with a ${correctedMimeTypes.map((type) => MIME_TYPE_EXTENSIONS[type]).join("/")} extension instead of ${requestedExt}.`);
    }
    // Only the exact output_file the caller named may replace an input image or
    // mask; a corrected extension, numbering, or fallback name never does. Files
    // are compared by device and inode, which also catches symlinks, hard links,
    // and case-insensitive filesystems.
    const fileId = (path) => {
      try {
        const stats = statSync(path);
        return `${stats.dev}:${stats.ino}`;
      } catch {
        return null;
      }
    };
    const protectedIds = new Set([...(inputImages ?? []), ...(mask ? [mask] : [])]
      .map((inputPath) => fileId(resolvePath(inputPath)))
      .filter(Boolean));
    const isProtected = (path) => path !== resolvedOutput && protectedIds.has(fileId(path));
    const outputDir = dirname(resolvedOutput);
    if (!existsSync(outputDir)) {
      mkdirSync(outputDir, { recursive: true });
    }

    // Number files whenever several were requested (or returned), so names stay
    // predictable even if the API returns a different count than asked for
    const numbered = numberOfImages > 1 || outputImages.length > 1;
    for (let i = 0; i < outputImages.length; i++) {
      const finalExt = extensionFor(outputImages[i].mimeType);
      const stem = numbered ? `${baseName}_${i + 1}` : baseName;
      let fileName = `${stem}${finalExt}`;
      if (isProtected(fileName)) {
        let attempt = 1;
        do {
          fileName = `${stem}-generated${attempt > 1 ? `-${attempt}` : ""}${finalExt}`;
          attempt++;
        } while (isProtected(fileName) || savedFiles.some((file) => file.path === fileName));
        notes.push(`Note: saved as ${fileName} so it doesn't overwrite an input image.`);
      }

      try {
        writeFileSync(fileName, outputImages[i].buffer);
      } catch (error) {
        const saved = savedFiles.map((file) => file.path).join(", ");
        return toolError(`[FILE_ERROR] Could not write ${fileName}: ${error.message}${saved ? `. Already saved: ${saved}` : ""}`);
      }
      console.error(`[FILE_OUTPUT] Successfully saved image to: ${fileName}`);
      savedFiles.push({
        path: fileName,
        mimeType: outputImages[i].mimeType,
        size: outputImages[i].buffer.length,
      });
    }

    // Build text-only response with file paths and metadata
    const lines = [];
    for (const file of savedFiles) {
      const sizeKB = (file.size / 1024).toFixed(1);
      lines.push(`Image saved to: ${file.path} (${sizeKB} KB, ${file.mimeType})`);
    }
    lines.push(...notes);
    lines.push(`Generated with ${details.join(", ")}`);

    return {
      content: [
        {
          type: "text",
          text: lines.join("\n"),
        },
      ],
    };
  } catch (error) {
    const errorMessage = (isGemini ? geminiErrorMessage(error.message) : error.message) || "Image generation failed";

    if (options.signal?.aborted || error instanceof APIUserAbortError || error.name === "AbortError") {
      return toolError("[CANCELLED] The request was cancelled; no files were written.");
    }

    const timeoutCodes = ["ETIMEDOUT", "ECONNABORTED", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"];
    if (error instanceof APIConnectionTimeoutError || timeoutCodes.includes(error.code) || timeoutCodes.includes(error.cause?.code)) {
      return toolError(`[TIMEOUT_ERROR] Request timed out: ${errorMessage}`);
    }

    if (error instanceof APIConnectionError || (error instanceof TypeError && errorMessage === "fetch failed")) {
      return toolError(`[API_ERROR] Could not connect to ${providerName} (check network access): ${errorMessage}`);
    }

    // Gemini reports a bad key as a 400 (API_KEY_INVALID) rather than a 401
    if (isGemini && isGeminiInvalidKeyError(error)) {
      return toolError(`[AUTH_ERROR] Invalid or missing API key: ${errorMessage}`);
    }

    if (error instanceof InputFileError) {
      return toolError(`[FILE_ERROR] ${errorMessage}`);
    }

    if (FILE_ERROR_CODES.has(error.code)) {
      return toolError(`[FILE_ERROR] Filesystem error: ${errorMessage}`);
    }

    if (error.code === "insufficient_quota") {
      return toolError(`[QUOTA_ERROR] OpenAI account is out of credits or over its spending limit: ${errorMessage}`);
    }

    // OpenAI flags safety rejections with an error code (typically on a 400)
    if (error.code === "moderation_blocked" || error.code === "content_policy_violation") {
      return toolError(`[SAFETY_ERROR] Request blocked by safety filters: ${errorMessage}`);
    }

    // Categorize errors using status codes when available (OpenAI SDK errors)
    const status = error.status || error.statusCode;
    if (status) {
      if (status === 401) {
        return toolError(`[AUTH_ERROR] Invalid or missing API key: ${errorMessage}`);
      } else if (status === 403) {
        return toolError(`[AUTH_ERROR] Permission denied: ${errorMessage}`);
      } else if (status === 429) {
        return toolError(`[QUOTA_ERROR] Rate limit exceeded: ${errorMessage}`);
      } else if (status === 402) {
        return toolError(`[QUOTA_ERROR] Billing issue: ${errorMessage}`);
      } else if (status === 408) {
        return toolError(`[TIMEOUT_ERROR] Request timed out: ${errorMessage}`);
      } else if (status === 400 || status === 422) {
        const lowerMessage = errorMessage.toLowerCase();
        if (lowerMessage.includes("content_policy") || lowerMessage.includes("safety")) {
          return toolError(`[SAFETY_ERROR] Request blocked by safety filters: ${errorMessage}`);
        }
        return toolError(`[API_ERROR] Invalid request: ${errorMessage}`);
      } else if (status >= 500) {
        return toolError(`[API_ERROR] ${providerName} server error: ${errorMessage}`);
      }
    }

    // Fallback: categorize by message content
    const lowerMessage = errorMessage.toLowerCase();

    if (lowerMessage.includes("api key") || lowerMessage.includes("authentication") || lowerMessage.includes("unauthorized")) {
      return toolError(`[AUTH_ERROR] Invalid or missing API key: ${errorMessage}`);
    } else if (lowerMessage.includes("quota") || lowerMessage.includes("rate limit") || lowerMessage.includes("billing")) {
      return toolError(`[QUOTA_ERROR] API quota exceeded: ${errorMessage}`);
    } else if (lowerMessage.includes("timeout") || lowerMessage.includes("timed out")) {
      return toolError(`[TIMEOUT_ERROR] Request timed out: ${errorMessage}`);
    } else if (lowerMessage.includes("safety") || lowerMessage.includes("blocked") || lowerMessage.includes("content_policy")) {
      return toolError(`[SAFETY_ERROR] Request blocked by safety filters: ${errorMessage}`);
    } else if (lowerMessage.includes("input image") || lowerMessage.includes("unsupported image type")) {
      return toolError(`[FILE_ERROR] ${errorMessage}`);
    } else {
      return toolError(`[API_ERROR] ${providerName} API error: ${errorMessage}`);
    }
  }
}

// Register MCP handlers (only when running as server)
if (server) {
  server.setRequestHandler(ListToolsRequestSchema, listToolsHandler);
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    if (request.params.name !== "create_image") {
      return {
        isError: true,
        content: [{ type: "text", text: `Unknown tool: ${request.params.name}` }],
      };
    }
    return handleCreateImage(request.params.arguments || {}, { openai, gemini }, { signal: extra?.signal });
  });
}

// Export for testing
export {
  handleCreateImage,
  listToolsHandler,
  retryWithBackoff,
  readImageFile,
  detectImageType,
  isRetryableError,
  imageDimensions,
  SIZE_PRESETS,
  GEMINI_MODELS,
  GEMINI_MAX_INPUT_IMAGES,
  VALID_MODELS,
  VALID_MODERATIONS,
  MAX_INPUT_IMAGES,
  validateSize,
  VALID_QUALITIES,
  VALID_BACKGROUNDS,
  VALID_OUTPUT_MIME_TYPES,
  VALID_INPUT_FIDELITIES,
  SUPPORTED_IMAGE_TYPES,
  MAX_IMAGE_SIZE,
  IMAGE_MODEL,
  getStyle,
  getStyleNames,
  listStyles,
};

// Server startup (only when running as main entry point)
if (isMainModule) {
  // Process stability handlers
  process.on("unhandledRejection", (reason) => {
    console.error("[FATAL] Unhandled Rejection:", reason instanceof Error ? reason.stack : reason);
    process.exit(1);
  });

  process.on("uncaughtException", (error) => {
    console.error("[FATAL] Uncaught Exception:", error.message, error.stack);
    process.exit(1);
  });

  // Graceful shutdown handler
  process.on("SIGINT", () => {
    console.error("Received SIGINT, shutting down gracefully...");
    process.exit(0);
  });

  process.on("SIGTERM", () => {
    console.error("Received SIGTERM, shutting down gracefully...");
    process.exit(0);
  });

  // Start the server
  async function main() {
    const transport = new StdioServerTransport();
    await server.connect(transport);
    console.error("Create Image MCP server running on stdio");
  }

  main().catch((error) => {
    console.error("Fatal error in main():", error);
    process.exit(1);
  });
}
