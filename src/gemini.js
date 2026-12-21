/**
 * Google Gemini (Nano Banana) image provider.
 *
 * Nano Banana models generate images through generateContent. Behaviour checked
 * against the live API (gemini-nano-banana-3, @google/genai 3.12):
 * - Output is JPEG; a transparent background returns an RGBA PNG. The format
 *   can't be chosen (outputMimeType is Vertex-only).
 * - imageConfig.background and per-part imageMetadata (masks) exist only on
 *   v1alpha; v1beta rejects them as unknown fields.
 * - One image per request: candidateCount > 1 is refused.
 * - imageSize takes a tier (1K/2K/4K/8K) with an aspectRatio, or custom WxH
 *   pixels (about 0.26-4.2 MP) without one.
 * - thinkingLevel accepts MINIMAL, MEDIUM, and HIGH (LOW is refused).
 * - An invalid key is a 400 with reason API_KEY_INVALID, not a 401.
 */

import { GoogleGenAI } from "@google/genai";
import { usableKey } from "./env.js";

export const GEMINI_MODELS = ["gemini-nano-banana-3"];

// Checked in order; the first one set wins
export const GEMINI_API_KEY_VARS = ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY"];

export const GEMINI_ASPECT_RATIOS = ["1:1", "1:4", "4:1", "1:8", "8:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9"];
export const GEMINI_SIZE_TIERS = ["1K", "2K", "4K", "8K"];
export const GEMINI_MIN_PIXELS = 512 * 512;
export const GEMINI_MAX_PIXELS = 2048 * 2048;
export const GEMINI_MAX_INPUT_IMAGES = 14;

// tool quality → Gemini thinking level
const THINKING_LEVELS = { low: "MINIMAL", medium: "MEDIUM", high: "HIGH" };

// Finish/block reasons that mean the content was refused on safety grounds
const SAFETY_REASONS = new Set([
  "SAFETY", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII", "RECITATION",
  "IMAGE_SAFETY", "IMAGE_PROHIBITED_CONTENT", "IMAGE_RECITATION", "MODEL_ARMOR",
]);

export function isGeminiModel(model) {
  return typeof model === "string" && model.startsWith("gemini-");
}

/**
 * First usable (non-blank, non-placeholder) Gemini key among GEMINI_API_KEY_VARS.
 * @returns {{ name: string, value: string } | null}
 */
export function findGeminiApiKey(env = process.env) {
  for (const name of GEMINI_API_KEY_VARS) {
    const value = usableKey(env[name]);
    if (value) return { name, value };
  }
  return null;
}

/**
 * Thin client over @google/genai that picks the API version per request and
 * enforces a per-attempt timeout. A timeout is rethrown with code ETIMEDOUT so
 * it isn't mistaken for the caller cancelling.
 * enterprise: false pins the Gemini Developer API: inherited
 * GOOGLE_GENAI_USE_VERTEXAI settings would otherwise switch backends and make
 * the SDK print to stdout, which is reserved for MCP messages.
 * @param {Function} [options.createSdk] - Builds the SDK client (tests inject a fake)
 */
export function createGeminiClient(apiKey, { timeoutMs, createSdk = (opts) => new GoogleGenAI(opts) }) {
  const sdkClients = new Map();
  function sdk(apiVersion) {
    if (!sdkClients.has(apiVersion)) {
      sdkClients.set(apiVersion, createSdk({ apiKey, apiVersion, enterprise: false }));
    }
    return sdkClients.get(apiVersion);
  }
  return {
    async generateContent(request, { apiVersion = "v1beta", signal } = {}) {
      const timeoutSignal = AbortSignal.timeout(timeoutMs);
      const abortSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
      try {
        return await sdk(apiVersion).models.generateContent({
          ...request,
          config: { ...request.config, abortSignal },
        });
      } catch (error) {
        if (timeoutSignal.aborted && !signal?.aborted) {
          const timeout = new Error(`Gemini request timed out after ${Math.round(timeoutMs / 1000)}s`);
          timeout.code = "ETIMEDOUT";
          throw timeout;
        }
        throw error;
      }
    },
  };
}

/**
 * Work out imageConfig size fields from the tool's size and aspect_ratio.
 * Omitted aspect ratio: square for text-to-image, the input's shape for edits.
 * @returns {{ error?: string, imageSize?: string, aspectRatio?: string }}
 */
export function resolveGeminiSize({ size, aspectRatio, hasInputImages }) {
  if (aspectRatio !== undefined && aspectRatio !== null && !GEMINI_ASPECT_RATIOS.includes(aspectRatio)) {
    return { error: `aspect_ratio must be one of: ${GEMINI_ASPECT_RATIOS.join(", ")}. Got: ${aspectRatio}` };
  }
  const defaultAspect = aspectRatio ?? (hasInputImages ? undefined : "1:1");
  if (size === undefined || size === null) {
    return { imageSize: "1K", aspectRatio: defaultAspect };
  }
  if (size === "auto") {
    return { aspectRatio: aspectRatio ?? undefined };
  }
  const tier = typeof size === "string" ? size.toUpperCase() : size;
  if (GEMINI_SIZE_TIERS.includes(tier)) {
    return { imageSize: tier, aspectRatio: defaultAspect };
  }
  const match = typeof size === "string" ? /^(\d+)x(\d+)$/.exec(size) : null;
  if (!match) {
    return { error: `size must be "auto", one of ${GEMINI_SIZE_TIERS.join("/")}, or WIDTHxHEIGHT for Nano Banana models. Got: ${size}` };
  }
  if (aspectRatio !== undefined && aspectRatio !== null) {
    return { error: `aspect_ratio can't be combined with a WIDTHxHEIGHT size; use a size tier (${GEMINI_SIZE_TIERS.join("/")}) with aspect_ratio, or the exact size alone. Got size ${size}` };
  }
  const pixels = Number(match[1]) * Number(match[2]);
  if (pixels < GEMINI_MIN_PIXELS || pixels > GEMINI_MAX_PIXELS) {
    return { error: `Nano Banana custom sizes must total between ${GEMINI_MIN_PIXELS.toLocaleString("en-US")} and ${GEMINI_MAX_PIXELS.toLocaleString("en-US")} pixels (512x512 up to 2048x2048); use size '4K' or '8K' with aspect_ratio for larger images. Got: ${size}` };
  }
  return { imageSize: size };
}

/**
 * Build a generateContent request.
 * @param {object} opts
 * @param {Array<{ data: Buffer, mimeType: string }>} opts.images - Input images
 * @param {{ data: Buffer, mimeType: string } | null} opts.mask - Mask (white = edit)
 * @returns {{ request: object, apiVersion: string }}
 */
export function buildGeminiRequest({ model, prompt, images = [], mask = null, imageSize, aspectRatio, quality, background }) {
  const parts = [{ text: prompt }];
  images.forEach((image, index) => {
    const part = { inlineData: { mimeType: image.mimeType, data: image.data.toString("base64") } };
    if (mask && index === 0) part.imageMetadata = { referenceType: "BASE_IMAGE" };
    parts.push(part);
  });
  if (mask) {
    parts.push({
      inlineData: { mimeType: mask.mimeType, data: mask.data.toString("base64") },
      imageMetadata: { referenceType: "MASK" },
    });
  }

  const imageConfig = {};
  if (imageSize) imageConfig.imageSize = imageSize;
  if (aspectRatio) imageConfig.aspectRatio = aspectRatio;
  const needsAlpha = (background && background !== "auto") || Boolean(mask);
  if (background && background !== "auto") imageConfig.background = background.toUpperCase();

  const config = { responseModalities: ["IMAGE"] };
  if (Object.keys(imageConfig).length > 0) config.imageConfig = imageConfig;
  if (THINKING_LEVELS[quality]) config.thinkingConfig = { thinkingLevel: THINKING_LEVELS[quality] };

  return {
    request: { model, contents: [{ role: "user", parts }], config },
    apiVersion: needsAlpha ? "v1alpha" : "v1beta",
  };
}

/**
 * Pull the final images out of a generateContent response, skipping interim
 * "thought" images, and report why there are none when that happens.
 * @returns {{ images: Array<{ buffer: Buffer, mimeType: string }>, safetyReason?: string, reason?: string, text?: string }}
 */
export function parseGeminiResponse(response) {
  const images = [];
  const texts = [];
  const candidate = response?.candidates?.[0];
  for (const part of candidate?.content?.parts ?? []) {
    if (part.thought) continue;
    if (part.inlineData?.data) {
      images.push({ buffer: Buffer.from(part.inlineData.data, "base64"), mimeType: part.inlineData.mimeType });
    } else if (typeof part.text === "string" && part.text.trim()) {
      texts.push(part.text.trim());
    }
  }
  const result = { images };
  if (texts.length > 0) result.text = texts.join(" ");
  const blockReason = response?.promptFeedback?.blockReason;
  const finishReason = candidate?.finishReason;
  if (images.length === 0) {
    if (blockReason) {
      result.safetyReason = `prompt blocked (${blockReason})${response.promptFeedback.blockReasonMessage ? `: ${response.promptFeedback.blockReasonMessage}` : ""}`;
    } else if (SAFETY_REASONS.has(finishReason)) {
      result.safetyReason = `generation stopped (${finishReason})${candidate.finishMessage ? `: ${candidate.finishMessage}` : ""}`;
    } else if (finishReason && finishReason !== "STOP") {
      result.reason = `finish reason ${finishReason}${candidate.finishMessage ? `: ${candidate.finishMessage}` : ""}`;
    }
  }
  return result;
}

/**
 * Server-suggested wait from a Gemini error body (google.rpc.RetryInfo
 * retryDelay, e.g. "45s"), in ms. The SDK drops response headers, so this is
 * the only retry hint available.
 */
export function geminiRetryDelayMs(error) {
  const match = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/.exec(String(error?.message ?? ""));
  return match ? Math.round(Number(match[1]) * 1000) : 0;
}

/**
 * Gemini SDK errors carry the raw JSON body as their message; pull out the
 * human-readable part.
 */
export function geminiErrorMessage(message) {
  if (typeof message !== "string") return message;
  const start = message.indexOf("{");
  if (start === -1) return message;
  try {
    const body = JSON.parse(message.slice(start));
    const inner = body?.error?.message;
    if (typeof inner === "string" && inner) {
      const prefix = message.slice(0, start).trim();
      return prefix ? `${prefix} ${inner}` : inner;
    }
  } catch {
    // not JSON; keep as is
  }
  return message;
}

export function isGeminiInvalidKeyError(error) {
  // Only API responses (which carry an HTTP status) can mean a bad key
  if (!error?.status) return false;
  const message = String(error?.message ?? "");
  return message.includes("API_KEY_INVALID") || message.includes("API key not valid") || message.includes("API key expired");
}

export const GEMINI_THINKING_LEVELS = THINKING_LEVELS;
