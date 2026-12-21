import { describe, it, after } from "node:test";
import assert from "node:assert";
import { readFileSync, writeFileSync, mkdtempSync, rmSync, readdirSync, mkdirSync, linkSync, existsSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { handleCreateImage, imageDimensions, VALID_MODELS, isRetryableError, retryWithBackoff } from "../../src/index.js";
import {
  GEMINI_ASPECT_RATIOS,
  resolveGeminiSize,
  buildGeminiRequest,
  parseGeminiResponse,
  geminiErrorMessage,
  geminiRetryDelayMs,
  findGeminiApiKey,
  isGeminiModel,
  createGeminiClient,
} from "../../src/gemini.js";
import { makePng, makeMask, makeJpegHeader, TINY_JPEG } from "../helpers/images.js";

const MODEL = "gemini-nano-banana-3";

// Every fixture lives in this suite's own temp directory
const root = mkdtempSync(join(tmpdir(), "create-image-gemini-"));
after(() => rmSync(root, { recursive: true, force: true }));
const inputDir = join(root, "inputs");
mkdirSync(inputDir);

const BASE_PNG = makePng(32, 16, (x) => [x * 8, 0, 0, 255]);
const OTHER_PNG = makePng(8, 8, () => [0, 0, 255, 255]);
const OUTPUT_PNG = makePng(24, 12, () => [0, 255, 0, 0]);
const OUTPUT_JPEG = makeJpegHeader(1536, 1024);
const MASK = makeMask(32, 16);
const SMALL_MASK = makeMask(16, 16);

function fixture(name, data) {
  const path = join(inputDir, name);
  writeFileSync(path, data);
  return path;
}
const BASE_PATH = fixture("base.png", BASE_PNG);
const OTHER_PATH = fixture("other.png", OTHER_PNG);
const JPEG_PATH = fixture("photo.jpg", TINY_JPEG);
const MASK_PATH = fixture("mask.png", MASK);
const SMALL_MASK_PATH = fixture("small-mask.png", SMALL_MASK);

function imageResponse(buffer = OUTPUT_JPEG, mimeType = "image/jpeg", { before = [], afterParts = [], modelVersion = "gemini-nano-banana-3-001" } = {}) {
  return {
    modelVersion,
    usageMetadata: { candidatesTokenCount: 1120 },
    candidates: [{
      finishReason: "STOP",
      content: { parts: [...before, { inlineData: { mimeType, data: buffer.toString("base64") } }, ...afterParts] },
    }],
  };
}

class MockGemini {
  constructor(responses = [imageResponse()]) {
    this.responses = responses;
    this.calls = [];
  }
  async generateContent(request, options) {
    this.calls.push({ request, options });
    const next = this.responses[Math.min(this.calls.length - 1, this.responses.length - 1)];
    if (next instanceof Error) throw next;
    return typeof next === "function" ? next(request, options) : next;
  }
  get last() {
    return this.calls.at(-1);
  }
}

function apiError(status, message) {
  const error = new Error(message);
  error.name = "ApiError";
  error.status = status;
  return error;
}

const fast = { maxRetries: 2, retryDelay: 1 };
let counter = 0;
function out(ext = ".png") {
  const dir = join(root, `out-${++counter}`);
  mkdirSync(dir);
  return join(dir, `image${ext}`);
}
const text = (result) => result.content[0].text;
const filesIn = (file) => readdirSync(join(file, ".."));

async function run(args, gemini = new MockGemini(), options = fast) {
  const result = await handleCreateImage({ model: MODEL, prompt: "A red mug", ...args }, { gemini }, options);
  return { result, gemini };
}

describe("Gemini: model routing", () => {
  it("offers Nano Banana 3 alongside both GPT models", () => {
    for (const model of ["gpt-image-2.6-sunburst", "gpt-image-2.6-flare", MODEL]) {
      assert.ok(VALID_MODELS.includes(model), model);
    }
  });

  it("routes by the gemini- prefix", () => {
    assert.ok(isGeminiModel(MODEL));
    assert.ok(isGeminiModel("gemini-nano-banana-3-2026-12-08"));
    assert.ok(!isGeminiModel("gpt-image-2.6-sunburst"));
    assert.ok(!isGeminiModel("nano-banana"));
    assert.ok(!isGeminiModel(undefined));
  });

  it("asks for a Gemini key, naming every variable, when none is configured", async () => {
    const result = await handleCreateImage({ model: MODEL, prompt: "x", output_file: out() }, { openai: null, gemini: null });
    assert.strictEqual(result.isError, true);
    assert.match(text(result), /^\[AUTH_ERROR\] No Gemini API key is configured, so gemini-nano-banana-3 is unavailable/);
    assert.match(text(result), /GEMINI_API_KEY or GOOGLE_API_KEY or GOOGLE_GENERATIVE_AI_API_KEY/);
  });

  it("asks for an OpenAI key, suggesting Nano Banana only when it is available", async () => {
    const gemini = new MockGemini();
    let result = await handleCreateImage({ model: "gpt-image-2.6-flare", prompt: "x", output_file: out() }, { gemini });
    assert.strictEqual(result.isError, true);
    assert.match(text(result), /^\[AUTH_ERROR\].*OPENAI_API_KEY.*or use model 'gemini-nano-banana-3'/);
    assert.strictEqual(gemini.calls.length, 0);
    result = await handleCreateImage({ model: "gpt-image-2.6-flare", prompt: "x", output_file: out() }, { openai: null, gemini: null });
    assert.doesNotMatch(text(result), /gemini-nano-banana-3/);
  });
});

describe("Gemini: request shape", () => {
  it("sends exactly one 1K square, image-only request on v1beta by default", async () => {
    const { result, gemini } = await run({ output_file: out(".jpg") });
    assert.strictEqual(result.isError, undefined, text(result));
    assert.strictEqual(gemini.calls.length, 1);
    assert.strictEqual(gemini.last.options.apiVersion, "v1beta");
    assert.deepStrictEqual(gemini.last.request, {
      model: MODEL,
      contents: [{ role: "user", parts: [{ text: "A red mug" }] }],
      config: { responseModalities: ["IMAGE"], imageConfig: { imageSize: "1K", aspectRatio: "1:1" } },
    });
  });

  it("maps quality to thinking level, and leaves it out for auto", async () => {
    for (const [quality, level] of [["low", "MINIMAL"], ["medium", "MEDIUM"], ["high", "HIGH"], ["auto", undefined]]) {
      const { gemini } = await run({ quality, output_file: out(".jpg") });
      assert.deepStrictEqual(gemini.last.request.config.thinkingConfig, level && { thinkingLevel: level }, quality);
    }
  });

  it("passes every size tier with aspect_ratio, normalising case", async () => {
    for (const [size, tier] of [["1k", "1K"], ["2K", "2K"], ["4k", "4K"], ["8K", "8K"]]) {
      const { gemini } = await run({ size, aspect_ratio: "21:9", output_file: out(".jpg") });
      assert.deepStrictEqual(gemini.last.request.config.imageConfig, { imageSize: tier, aspectRatio: "21:9" });
    }
  });

  it("defaults a tier without aspect_ratio to square for new images", async () => {
    const { gemini } = await run({ size: "2K", output_file: out(".jpg") });
    assert.deepStrictEqual(gemini.last.request.config.imageConfig, { imageSize: "2K", aspectRatio: "1:1" });
  });

  it("passes exact pixel sizes (by total pixels) without an aspect ratio", async () => {
    for (const size of ["1536x1024", "1000x1000", "3000x500", "512x512", "2048x2048"]) {
      const { result, gemini } = await run({ size, output_file: out(".jpg") });
      assert.strictEqual(result.isError, undefined, `${size}: ${text(result)}`);
      assert.deepStrictEqual(gemini.last.request.config.imageConfig, { imageSize: size });
    }
  });

  it("lets the model choose for size auto, keeping an explicit aspect_ratio", async () => {
    let { gemini } = await run({ size: "auto", output_file: out(".jpg") });
    assert.strictEqual(gemini.last.request.config.imageConfig, undefined);
    ({ gemini } = await run({ size: "auto", aspect_ratio: "16:9", output_file: out(".jpg") }));
    assert.deepStrictEqual(gemini.last.request.config.imageConfig, { aspectRatio: "16:9" });
  });

  it("sends every input image in order and leaves the aspect ratio to the model when editing", async () => {
    const { gemini } = await run({ input_images: [JPEG_PATH, BASE_PATH], prompt: "Combine these", output_file: out(".jpg") });
    assert.deepStrictEqual(gemini.last.request.config.imageConfig, { imageSize: "1K" });
    assert.deepStrictEqual(gemini.last.request.contents[0].parts, [
      { text: "Combine these" },
      { inlineData: { mimeType: "image/jpeg", data: TINY_JPEG.toString("base64") } },
      { inlineData: { mimeType: "image/png", data: BASE_PNG.toString("base64") } },
    ]);
  });

  it("uses v1alpha with the matching background, and v1beta for auto", async () => {
    for (const [background, value, version] of [["transparent", "TRANSPARENT", "v1alpha"], ["opaque", "OPAQUE", "v1alpha"], ["auto", undefined, "v1beta"]]) {
      const { gemini } = await run({ background, output_file: out() }, new MockGemini([imageResponse(OUTPUT_PNG, "image/png")]));
      assert.strictEqual(gemini.last.options.apiVersion, version, background);
      assert.strictEqual(gemini.last.request.config.imageConfig.background, value, background);
    }
  });

  it("marks the first input as BASE_IMAGE and appends the mask as MASK on v1alpha", async () => {
    const { result, gemini } = await run({ input_images: [BASE_PATH, OTHER_PATH], mask: MASK_PATH, output_file: out(".jpg") });
    assert.strictEqual(result.isError, undefined, text(result));
    assert.strictEqual(gemini.last.options.apiVersion, "v1alpha");
    assert.deepStrictEqual(gemini.last.request.contents[0].parts.slice(1), [
      { inlineData: { mimeType: "image/png", data: BASE_PNG.toString("base64") }, imageMetadata: { referenceType: "BASE_IMAGE" } },
      { inlineData: { mimeType: "image/png", data: OTHER_PNG.toString("base64") } },
      { inlineData: { mimeType: "image/png", data: MASK.toString("base64") }, imageMetadata: { referenceType: "MASK" } },
    ]);
  });

  it("lets an explicit aspect_ratio override a style's exact size", async () => {
    const { result, gemini } = await run({ style: "ui-mockup", aspect_ratio: "16:9", output_file: out() });
    assert.strictEqual(result.isError, undefined, text(result));
    assert.deepStrictEqual(gemini.last.request.config.imageConfig, { imageSize: "1K", aspectRatio: "16:9", background: "OPAQUE" });
  });

  it("prepends styles and system messages, applying only the style defaults Gemini understands", async () => {
    const systemFile = join(root, "system.txt");
    writeFileSync(systemFile, "Brand: teal only.");
    const { result, gemini } = await run({ style: "ui-mockup", system_message_file: systemFile, output_file: out() });
    assert.strictEqual(result.isError, undefined, text(result));
    const prompt = gemini.last.request.contents[0].parts[0].text;
    assert.match(prompt, /^Create a high-fidelity digital UI mockup\./);
    assert.match(prompt, /Focus on structural alignment, precise padding, and clean negative space\.\n\nBrand: teal only\.\n\nA red mug$/);
    assert.strictEqual(gemini.last.options.apiVersion, "v1alpha");
    assert.deepStrictEqual(gemini.last.request.config, {
      responseModalities: ["IMAGE"],
      imageConfig: { imageSize: "1024x1536", background: "OPAQUE" },
      thinkingConfig: { thinkingLevel: "HIGH" },
    });
  });
});

describe("Gemini: validation", () => {
  const cases = [
    [{ output_mime_type: "image/png" }, /^output_mime_type is a GPT Image option/],
    [{ output_mime_type: "image/webp" }, /^output_mime_type is a GPT Image option/],
    [{ output_compression: 0 }, /^output_compression is a GPT Image option/],
    [{ moderation: "auto" }, /^moderation is a GPT Image option/],
    [{ output_compression: 80, moderation: "low" }, /^output_compression, moderation are GPT Image options/],
    [{ input_fidelity: "low", input_images: JPEG_PATH }, /^input_fidelity is a GPT Image option/],
    [{ size: "1536x1024", aspect_ratio: "16:9" }, /can't be combined with a WIDTHxHEIGHT size/],
    [{ size: "511x512" }, /between 262,144 and 4,194,304 pixels/],
    [{ size: "4000x1100" }, /between 262,144 and 4,194,304 pixels/],
    [{ size: "huge" }, /size must be "auto", one of 1K\/2K\/4K\/8K/],
    [{ size: "3K" }, /size must be "auto", one of 1K\/2K\/4K\/8K/],
    [{ aspect_ratio: "7:3" }, /aspect_ratio must be one of/],
    [{ mask: MASK_PATH }, /mask requires input_images/],
    [{ input_images: JPEG_PATH, mask: JPEG_PATH }, /mask must be a black-and-white PNG/],
    [{ input_images: BASE_PATH, mask: SMALL_MASK_PATH }, /mask must be the same size as the first input image \(32x16\)\. Got 16x16/],
    [{ input_images: Array(15).fill(JPEG_PATH) }, /gemini-nano-banana-3 accepts at most 14 input images\. Got: 15/],
    [{ input_images: Array(17).fill(JPEG_PATH) }, /gemini-nano-banana-3 accepts at most 14 input images\. Got: 17/],
  ];
  for (const [args, pattern] of cases) {
    it(`rejects ${JSON.stringify(args).replaceAll(inputDir, "").slice(0, 80)}`, async () => {
      const file = out();
      const { result, gemini } = await run({ output_file: file, ...args });
      assert.strictEqual(result.isError, true);
      assert.match(text(result), pattern);
      assert.strictEqual(gemini.calls.length, 0);
      assert.deepStrictEqual(filesIn(file), []);
    });
  }

  it("accepts all 14 aspect ratios and 14 input images", async () => {
    for (const ratio of GEMINI_ASPECT_RATIOS) {
      const { result } = await run({ aspect_ratio: ratio, output_file: out(".jpg") });
      assert.strictEqual(result.isError, undefined, ratio);
    }
    assert.strictEqual(GEMINI_ASPECT_RATIOS.length, 14);
    const { result, gemini } = await run({ input_images: Array(14).fill(JPEG_PATH), output_file: out(".jpg") });
    assert.strictEqual(result.isError, undefined, text(result));
    assert.strictEqual(gemini.last.request.contents[0].parts.length, 15);
  });

  it("rejects aspect_ratio and every size tier for GPT models without calling anything", async () => {
    const openai = { images: { generate: async () => assert.fail("called"), edit: async () => assert.fail("called") } };
    const args = { model: "gpt-image-2.6-flare", prompt: "x", output_file: out() };
    let result = await handleCreateImage({ ...args, aspect_ratio: "16:9" }, { openai });
    assert.strictEqual(result.isError, true);
    assert.match(text(result), /aspect_ratio applies to Nano Banana models only/);
    for (const size of ["1K", "2k", "4K", "8K"]) {
      result = await handleCreateImage({ ...args, size }, { openai });
      assert.strictEqual(result.isError, true);
      assert.match(text(result), new RegExp(`'${size}' is a Nano Banana size tier`));
    }
  });
});

describe("Gemini: saving results", () => {
  it("saves JPEG bytes under a corrected extension, says why, and reports the real model and size", async () => {
    const file = out(".png");
    const { result } = await run({ output_file: file });
    const jpg = file.replace(/\.png$/, ".jpg");
    assert.deepStrictEqual(filesIn(file), ["image.jpg"]);
    assert.deepStrictEqual(readFileSync(jpg), OUTPUT_JPEG);
    assert.strictEqual(text(result), [
      `Image saved to: ${jpg} (${(OUTPUT_JPEG.length / 1024).toFixed(1)} KB, image/jpeg)`,
      "Note: gemini-nano-banana-3 returns JPEG, or PNG with a transparent background, so JPEG output was saved with a .jpg extension instead of .png.",
      "Generated with model gemini-nano-banana-3-001, size 1536x1024, default thinking, 1120 output tokens",
    ].join("\n"));
  });

  it("keeps a matching extension and writes the PNG bytes without a note", async () => {
    const file = out(".png");
    const { result } = await run({ output_file: file, background: "transparent" }, new MockGemini([imageResponse(OUTPUT_PNG, "image/png")]));
    assert.strictEqual(result.isError, undefined);
    assert.deepStrictEqual(readFileSync(file), OUTPUT_PNG);
    assert.match(text(result), /\(\d+\.\d KB, image\/png\)/);
    assert.doesNotMatch(text(result), /Note:/);
  });

  it("trusts the bytes over the declared mime type", async () => {
    const file = out(".png");
    await run({ output_file: file }, new MockGemini([imageResponse(OUTPUT_JPEG, "image/png")]));
    assert.deepStrictEqual(filesIn(file), ["image.jpg"]);
  });

  it("never lets an extension correction overwrite an input image", async () => {
    const dir = join(root, "edit-in-place");
    mkdirSync(dir);
    const photo = join(dir, "photo.jpg");
    writeFileSync(photo, TINY_JPEG);
    const { result } = await run({ input_images: photo, output_file: join(dir, "photo.png") });
    assert.strictEqual(result.isError, undefined, text(result));
    assert.deepStrictEqual(readFileSync(photo), TINY_JPEG);
    assert.deepStrictEqual(readFileSync(join(dir, "photo-generated.jpg")), OUTPUT_JPEG);
    assert.match(text(result), /saved as .*photo-generated\.jpg so it doesn't overwrite an input image/);
  });

  it("protects inputs reached through another name, by file identity", async () => {
    const dir = join(root, "aliases");
    mkdirSync(dir);
    const original = join(dir, "orig.jpg");
    writeFileSync(original, TINY_JPEG);
    // A hard link: a different path to the same file
    linkSync(original, join(dir, "photo.jpg"));
    const { result } = await run({ input_images: original, output_file: join(dir, "photo.png") });
    assert.strictEqual(result.isError, undefined, text(result));
    assert.deepStrictEqual(readFileSync(original), TINY_JPEG);
    assert.deepStrictEqual(readFileSync(join(dir, "photo-generated.jpg")), OUTPUT_JPEG);
  });

  it("protects inputs on case-insensitive filesystems", async (t) => {
    const dir = join(root, "case");
    mkdirSync(dir);
    writeFileSync(join(dir, "Photo.JPG"), TINY_JPEG);
    if (!existsSync(join(dir, "photo.jpg"))) return t.skip("filesystem is case-sensitive");
    const { result } = await run({ input_images: join(dir, "Photo.JPG"), output_file: join(dir, "photo.png") });
    assert.strictEqual(result.isError, undefined, text(result));
    assert.deepStrictEqual(readFileSync(join(dir, "Photo.JPG")), TINY_JPEG);
    assert.ok(filesIn(join(dir, "x")).some((name) => name.endsWith("-generated.jpg")));
  });

  it("never lets a fallback or numbered name overwrite another input", async () => {
    const dir = join(root, "fallback");
    mkdirSync(dir);
    const photo = join(dir, "photo.jpg");
    const taken = join(dir, "photo-generated.jpg");
    writeFileSync(photo, TINY_JPEG);
    writeFileSync(taken, TINY_JPEG);
    const { result } = await run({ input_images: [photo, taken], output_file: join(dir, "photo.png") });
    assert.strictEqual(result.isError, undefined, text(result));
    assert.deepStrictEqual(readFileSync(photo), TINY_JPEG);
    assert.deepStrictEqual(readFileSync(taken), TINY_JPEG);
    assert.deepStrictEqual(readFileSync(join(dir, "photo-generated-2.jpg")), OUTPUT_JPEG);

    const numberedInput = join(dir, "set_1.png");
    writeFileSync(numberedInput, BASE_PNG);
    const generated = { data: [{ b64_json: OUTPUT_PNG.toString("base64") }, { b64_json: OUTPUT_PNG.toString("base64") }] };
    const openai = { images: { edit: async () => generated, generate: async () => generated } };
    const gptResult = await handleCreateImage({ model: "gpt-image-2.6-flare", prompt: "x", input_images: numberedInput, output_file: join(dir, "set.png"), number_of_images: 2 }, { openai }, fast);
    assert.strictEqual(gptResult.isError, undefined, text(gptResult));
    assert.deepStrictEqual(readFileSync(numberedInput), BASE_PNG);
    assert.deepStrictEqual(readFileSync(join(dir, "set_1-generated.png")), OUTPUT_PNG);
  });

  it("still overwrites an input when the caller names that exact file", async () => {
    const dir = join(root, "in-place");
    mkdirSync(dir);
    const photo = join(dir, "photo.jpg");
    writeFileSync(photo, TINY_JPEG);
    const { result } = await run({ input_images: photo, output_file: photo });
    assert.strictEqual(result.isError, undefined, text(result));
    assert.deepStrictEqual(readFileSync(photo), OUTPUT_JPEG);
    assert.deepStrictEqual(filesIn(photo), ["photo.jpg"]);
  });

  it("skips thought images wherever they appear", async () => {
    const thought = { thought: true, inlineData: { mimeType: "image/png", data: OUTPUT_PNG.toString("base64") } };
    const parsed = parseGeminiResponse(imageResponse(OUTPUT_JPEG, "image/jpeg", { before: [thought], afterParts: [thought] }));
    assert.strictEqual(parsed.images.length, 1);
    assert.deepStrictEqual(parsed.images[0].buffer, OUTPUT_JPEG);
    const file = out(".jpg");
    await run({ output_file: file }, new MockGemini([imageResponse(OUTPUT_JPEG, "image/jpeg", { afterParts: [thought] })]));
    assert.deepStrictEqual(readFileSync(file), OUTPUT_JPEG);
  });

  it("runs variations as parallel single-image requests and saves each one", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const outputs = [makeJpegHeader(100, 100), makeJpegHeader(200, 100), makeJpegHeader(300, 100)];
    let index = 0;
    const respond = async () => {
      const mine = outputs[index++];
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight--;
      return imageResponse(mine);
    };
    const file = out(".jpg");
    const { result, gemini } = await run({ output_file: file, number_of_images: 3 }, new MockGemini([respond]));
    assert.strictEqual(gemini.calls.length, 3);
    assert.strictEqual(maxInFlight, 3);
    for (const call of gemini.calls) assert.strictEqual(call.request.config.candidateCount, undefined);
    outputs.forEach((bytes, i) => assert.deepStrictEqual(readFileSync(file.replace(/\.jpg$/, `_${i + 1}.jpg`)), bytes));
    assert.strictEqual(text(result).match(/Image saved to/g).length, 3);
  });

  it("saves what succeeded when variations fail, are refused, or return garbage", async () => {
    const garbage = imageResponse(Buffer.from("not an image"));
    const malformed = { candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: { nope: true } } }] } }] };
    const refusal = { candidates: [{ finishReason: "IMAGE_SAFETY", content: { parts: [] } }] };
    const gemini = new MockGemini([imageResponse(), apiError(400, "bad request"), refusal, garbage]);
    const file = out(".jpg");
    const { result } = await run({ output_file: file, number_of_images: 4 }, gemini, { maxRetries: 0, retryDelay: 1 });
    assert.strictEqual(result.isError, undefined);
    assert.deepStrictEqual(filesIn(file), ["image_1.jpg"]);
    assert.match(text(result), /Note: 1 of 4 requests failed: bad request/);
    assert.match(text(result), /Note: 1 of 4 requests returned no image \(generation stopped \(IMAGE_SAFETY\)\)/);
    assert.match(text(result), /Note: 1 of 4 requests returned image data that could not be decoded/);
    const second = await run({ output_file: out(".jpg"), number_of_images: 2 }, new MockGemini([malformed, imageResponse()]), { maxRetries: 0 });
    assert.strictEqual(second.result.isError, undefined, text(second.result));
    assert.match(text(second.result), /Note: 1 of 2 requests returned image data that could not be decoded/);
  });
});

describe("Gemini: errors", () => {
  it("reports a blocked prompt as a safety error and writes nothing", async () => {
    const gemini = new MockGemini([{ promptFeedback: { blockReason: "PROHIBITED_CONTENT", blockReasonMessage: "Not allowed" }, candidates: [] }]);
    const file = out();
    const { result } = await run({ output_file: file }, gemini);
    assert.strictEqual(result.isError, true);
    assert.strictEqual(text(result), "[SAFETY_ERROR] Request blocked by safety filters: prompt blocked (PROHIBITED_CONTENT): Not allowed.");
    assert.strictEqual(gemini.calls.length, 1);
    assert.deepStrictEqual(filesIn(file), []);
  });

  it("reports a safety stop whatever order the variations come back in", async () => {
    const quiet = { candidates: [{ finishReason: "STOP", content: { parts: [{ text: "Hmm." }] } }] };
    const unsafe = { candidates: [{ finishReason: "IMAGE_SAFETY", finishMessage: "Unsafe", content: { parts: [] } }] };
    for (const responses of [[quiet, unsafe], [unsafe, quiet], [apiError(400, "bad"), unsafe]]) {
      const { result } = await run({ output_file: out(), number_of_images: 2 }, new MockGemini(responses), { maxRetries: 0 });
      assert.strictEqual(result.isError, true);
      assert.match(text(result), /^\[SAFETY_ERROR\] Request blocked by safety filters: generation stopped \(IMAGE_SAFETY\): Unsafe\./);
    }
  });

  it("passes on everything the model said when it returns no image", async () => {
    const thought = { thought: true, text: "secret reasoning" };
    const gemini = new MockGemini([{ candidates: [{ finishReason: "STOP", content: { parts: [thought, { text: "I can't" }, { text: "draw that." }] } }] }]);
    const { result } = await run({ output_file: out() }, gemini);
    assert.strictEqual(result.isError, true);
    assert.strictEqual(text(result), "[NO_IMAGE] No image was generated. The model may have declined the request. The model said: I can't draw that.");
  });

  it("reports undecodable image data as an API error", async () => {
    const { result } = await run({ output_file: out() }, new MockGemini([imageResponse(Buffer.from("garbage"))]));
    assert.strictEqual(text(result), "[API_ERROR] The API returned image data that could not be decoded; no files were written.");
  });

  it("treats Gemini's invalid-key 400 as an auth error, by reason or by message", async () => {
    const bodies = [
      { error: { code: 400, message: "API key not valid. Please pass a valid API key.", status: "INVALID_ARGUMENT" } },
      { error: { code: 400, message: "Bad credentials", status: "INVALID_ARGUMENT", details: [{ reason: "API_KEY_INVALID" }] } },
      { error: { code: 400, message: "API key expired. Please renew the API key.", status: "INVALID_ARGUMENT" } },
    ];
    for (const body of bodies) {
      const { result, gemini } = await run({ output_file: out() }, new MockGemini([apiError(400, JSON.stringify(body))]));
      assert.strictEqual(text(result), `[AUTH_ERROR] Invalid or missing API key: ${body.error.message}`);
      assert.strictEqual(gemini.calls.length, 1);
    }
    const { result } = await run({ output_file: out() }, new MockGemini([apiError(400, JSON.stringify({ error: { message: "Unsupported image_size" } }))]));
    assert.strictEqual(text(result), "[API_ERROR] Invalid request: Unsupported image_size");
  });

  it("does not mistake file errors that mention keys for auth errors", async () => {
    for (const path of ["/missing/API_KEY_INVALID.png", "/missing/api key.jpg"]) {
      const { result } = await run({ input_images: path, output_file: out() });
      assert.strictEqual(text(result), `[FILE_ERROR] Input image file not found: ${path}`);
    }
  });

  it("retries 503s and saves the retried image", async () => {
    const gemini = new MockGemini([apiError(503, "overloaded"), imageResponse()]);
    const file = out(".jpg");
    const { result } = await run({ output_file: file }, gemini);
    assert.strictEqual(result.isError, undefined);
    assert.strictEqual(gemini.calls.length, 2);
    assert.deepStrictEqual(readFileSync(file), OUTPUT_JPEG);
    assert.deepStrictEqual(gemini.calls[0].request, gemini.calls[1].request);
  });

  it("stops retrying 503s after the retry limit", async () => {
    const gemini = new MockGemini([apiError(503, "overloaded")]);
    const { result } = await run({ output_file: out() }, gemini, { maxRetries: 2, retryDelay: 1 });
    assert.strictEqual(text(result), "[API_ERROR] Gemini server error: overloaded");
    assert.strictEqual(gemini.calls.length, 3);
  });

  it("labels rate limits and server errors", async () => {
    let { result } = await run({ output_file: out() }, new MockGemini([apiError(429, "Resource exhausted")]), { maxRetries: 0 });
    assert.strictEqual(text(result), "[QUOTA_ERROR] Rate limit exceeded: Resource exhausted");
    ({ result } = await run({ output_file: out() }, new MockGemini([apiError(500, "boom")]), { maxRetries: 0 }));
    assert.strictEqual(text(result), "[API_ERROR] Gemini server error: boom");
  });

  it("reports connection failures and fetch-level timeouts", async () => {
    const refused = Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    let { result } = await run({ output_file: out() }, new MockGemini([refused]), { maxRetries: 0 });
    assert.strictEqual(text(result), "[API_ERROR] Could not connect to Gemini (check network access): fetch failed");
    const slow = Object.assign(new TypeError("fetch failed"), { cause: { code: "UND_ERR_CONNECT_TIMEOUT" } });
    ({ result } = await run({ output_file: out() }, new MockGemini([slow]), { maxRetries: 0 }));
    assert.match(text(result), /^\[TIMEOUT_ERROR\]/);
  });

  it("classifies a client timeout by its code", async () => {
    const timeout = Object.assign(new Error("deadline exceeded"), { code: "ETIMEDOUT" });
    const { result, gemini } = await run({ output_file: out() }, new MockGemini([timeout]));
    assert.strictEqual(text(result), "[TIMEOUT_ERROR] Request timed out: deadline exceeded");
    assert.strictEqual(gemini.calls.length, 1);
  });

  it("passes the caller's signal through and reports cancellation", async () => {
    const controller = new AbortController();
    const gemini = new MockGemini([(request, options) => new Promise((resolve, reject) => {
      options.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
      controller.abort();
    })]);
    const file = out(".jpg");
    const { result } = await run({ output_file: file }, gemini, { ...fast, signal: controller.signal });
    assert.strictEqual(result.isError, true);
    assert.match(text(result), /^\[CANCELLED\]/);
    assert.strictEqual(gemini.calls.length, 1);
    assert.deepStrictEqual(filesIn(file), []);
  });

  it("writes nothing when cancelled even if the request then succeeds", async () => {
    const controller = new AbortController();
    const gemini = new MockGemini([() => { controller.abort(); return imageResponse(); }]);
    const file = out(".jpg");
    const { result } = await run({ output_file: file }, gemini, { ...fast, signal: controller.signal });
    assert.match(text(result), /^\[CANCELLED\]/);
    assert.deepStrictEqual(filesIn(file), []);
  });

  it("honours Gemini's RetryInfo delay when retrying", () => {
    const error = apiError(429, JSON.stringify({ error: { details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "45s" }] } }));
    assert.strictEqual(geminiRetryDelayMs(error), 45000);
    assert.strictEqual(geminiRetryDelayMs(apiError(429, "plain")), 0);
    assert.ok(isRetryableError(error));
  });

  it("only takes retryDelay hints from Gemini errors", async () => {
    const openaiError = Object.assign(new Error('429 {"retryDelay":"30s"}'), { status: 429 });
    let calls = 0;
    const started = Date.now();
    await retryWithBackoff(async () => { if (calls++ === 0) throw openaiError; return "ok"; }, 1, 1);
    assert.ok(Date.now() - started < 1000, `waited ${Date.now() - started}ms`);
  });

  it("waits for the RetryInfo delay between attempts", async () => {
    const error = apiError(429, JSON.stringify({ error: { details: [{ retryDelay: "0.05s" }] } }));
    let calls = 0;
    const started = Date.now();
    await retryWithBackoff(async () => { if (calls++ === 0) throw error; return "ok"; }, 1, 1);
    assert.ok(Date.now() - started >= 45, `waited ${Date.now() - started}ms`);
  });
});

describe("Gemini client", () => {
  function fakeSdk(behaviour) {
    const created = [];
    return {
      created,
      createSdk: (opts) => {
        created.push(opts);
        return { models: { generateContent: (params) => behaviour(params) } };
      },
    };
  }

  it("pins the Developer API and reuses one SDK client per API version", async () => {
    const sdk = fakeSdk(async () => imageResponse());
    const client = createGeminiClient("key-123", { timeoutMs: 1000, createSdk: sdk.createSdk });
    await client.generateContent({ model: MODEL, contents: [], config: {} }, { apiVersion: "v1beta" });
    await client.generateContent({ model: MODEL, contents: [], config: {} }, { apiVersion: "v1beta" });
    await client.generateContent({ model: MODEL, contents: [], config: {} }, { apiVersion: "v1alpha" });
    assert.deepStrictEqual(sdk.created, [
      { apiKey: "key-123", apiVersion: "v1beta", enterprise: false },
      { apiKey: "key-123", apiVersion: "v1alpha", enterprise: false },
    ]);
  });

  it("aborts a stalled request after the timeout and reports ETIMEDOUT", async () => {
    let seenSignal;
    const sdk = fakeSdk((params) => new Promise((resolve, reject) => {
      seenSignal = params.config.abortSignal;
      seenSignal.addEventListener("abort", () => reject(Object.assign(new Error("This operation was aborted"), { name: "AbortError" })));
    }));
    const client = createGeminiClient("k", { timeoutMs: 20, createSdk: sdk.createSdk });
    await assert.rejects(client.generateContent({ config: { responseModalities: ["IMAGE"] } }), (error) => {
      assert.strictEqual(error.code, "ETIMEDOUT");
      assert.match(error.message, /timed out after 0s/);
      return true;
    });
    assert.ok(seenSignal.aborted);
  });

  it("reports a caller abort as an abort, not a timeout", async () => {
    const controller = new AbortController();
    const sdk = fakeSdk((params) => new Promise((resolve, reject) => {
      params.config.abortSignal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
      controller.abort();
    }));
    const client = createGeminiClient("k", { timeoutMs: 60000, createSdk: sdk.createSdk });
    await assert.rejects(client.generateContent({ config: {} }, { signal: controller.signal }), { name: "AbortError" });
  });
});

describe("Gemini helpers", () => {
  it("finds the first usable key in order, skipping blanks and placeholders", () => {
    assert.deepStrictEqual(findGeminiApiKey({ GOOGLE_API_KEY: "g", GEMINI_API_KEY: "your_api_key_here" }), { name: "GOOGLE_API_KEY", value: "g" });
    assert.deepStrictEqual(findGeminiApiKey({ GOOGLE_API_KEY: "g", GEMINI_API_KEY: "m" }), { name: "GEMINI_API_KEY", value: "m" });
    assert.deepStrictEqual(findGeminiApiKey({ GOOGLE_GENERATIVE_AI_API_KEY: "v", GOOGLE_API_KEY: "g" }), { name: "GOOGLE_API_KEY", value: "g" });
    assert.deepStrictEqual(findGeminiApiKey({ GEMINI_API_KEY: "   ", GOOGLE_GENERATIVE_AI_API_KEY: " v " }), { name: "GOOGLE_GENERATIVE_AI_API_KEY", value: "v" });
    assert.deepStrictEqual(findGeminiApiKey({ GEMINI_API_KEY: "your_gemini_key" }), null);
    assert.strictEqual(findGeminiApiKey({}), null);
  });

  it("resolves sizes", () => {
    assert.deepStrictEqual(resolveGeminiSize({ hasInputImages: false }), { imageSize: "1K", aspectRatio: "1:1" });
    assert.deepStrictEqual(resolveGeminiSize({ hasInputImages: true }), { imageSize: "1K", aspectRatio: undefined });
    assert.deepStrictEqual(resolveGeminiSize({ size: "4K", hasInputImages: true }), { imageSize: "4K", aspectRatio: undefined });
    assert.deepStrictEqual(resolveGeminiSize({ size: "8K", aspectRatio: "21:9" }), { imageSize: "8K", aspectRatio: "21:9" });
    assert.deepStrictEqual(resolveGeminiSize({ size: "auto", hasInputImages: true }), { aspectRatio: undefined });
  });

  it("builds a request without extras on v1beta", () => {
    const { apiVersion, request } = buildGeminiRequest({ model: MODEL, prompt: "p", background: "auto", quality: "auto" });
    assert.strictEqual(apiVersion, "v1beta");
    assert.deepStrictEqual(request.config, { responseModalities: ["IMAGE"] });
  });

  it("parses responses into bytes, mime type, text, and refusal reasons", () => {
    const parsed = parseGeminiResponse(imageResponse(OUTPUT_PNG, "image/png", { afterParts: [{ text: "Here you go" }] }));
    assert.deepStrictEqual(parsed, { images: [{ buffer: OUTPUT_PNG, mimeType: "image/png" }], text: "Here you go" });
    assert.deepStrictEqual(parseGeminiResponse(undefined), { images: [] });
    assert.deepStrictEqual(parseGeminiResponse({ candidates: [{ finishReason: "MAX_TOKENS", content: { parts: [] } }] }), { images: [], reason: "finish reason MAX_TOKENS" });
  });

  it("extracts readable messages from JSON error bodies", () => {
    assert.strictEqual(geminiErrorMessage('{"error":{"message":"First"}}'), "First");
    assert.strictEqual(geminiErrorMessage('got status: 400. {"error":{"message":"Second"}}'), "got status: 400. Second");
    assert.strictEqual(geminiErrorMessage('{"error":{"code":500}}'), '{"error":{"code":500}}');
    assert.strictEqual(geminiErrorMessage("plain"), "plain");
    assert.strictEqual(geminiErrorMessage("{not json"), "{not json");
  });

  it("reads dimensions from PNG, JPEG, and WebP bytes", () => {
    assert.deepStrictEqual(imageDimensions(makePng(30, 20)), { width: 30, height: 20 });
    assert.deepStrictEqual(imageDimensions(makeJpegHeader(1536, 1024)), { width: 1536, height: 1024 });
    assert.deepStrictEqual(imageDimensions(TINY_JPEG), { width: 1, height: 1 });
    const vp8x = Buffer.alloc(30);
    vp8x.write("RIFF", 0, "ascii");
    vp8x.write("WEBPVP8X", 8, "ascii");
    vp8x.writeUIntLE(639, 24, 3);
    vp8x.writeUIntLE(479, 27, 3);
    assert.deepStrictEqual(imageDimensions(vp8x), { width: 640, height: 480 });
  });

  it("returns null for malformed headers instead of inventing sizes", () => {
    const png = makePng(4, 4);
    const zeroPng = Buffer.from(png);
    zeroPng.writeUInt32BE(0, 16);
    assert.strictEqual(imageDimensions(zeroPng), null);
    const noIhdr = Buffer.from(png);
    noIhdr.write("XXXX", 12, "ascii");
    assert.strictEqual(imageDimensions(noIhdr), null);
    assert.strictEqual(imageDimensions(Buffer.from("ffd8ffc00002080012003400", "hex")), null);
    assert.strictEqual(imageDimensions(Buffer.from("ffd8ffda000c", "hex")), null);
    assert.strictEqual(imageDimensions(png.subarray(0, 20)), null);
    assert.strictEqual(imageDimensions(Buffer.from("nope")), null);
  });
});
