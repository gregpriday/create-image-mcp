#!/usr/bin/env node

/**
 * Environment validation script for Create Image MCP Server.
 * Resolves configuration exactly the way the server does (src/env.js):
 * real environment variables first, then <cwd>/.env, then ~/.env.
 */

import { readFileSync, existsSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import { resolveEnv, envFilePaths, usableKey } from "../src/env.js";
import { GEMINI_MODELS, GEMINI_API_KEY_VARS, findGeminiApiKey, isGeminiModel } from "../src/gemini.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const packageJson = JSON.parse(readFileSync(join(__dirname, "..", "package.json"), "utf-8"));

const OPENAI_MODELS = ["gpt-image-2.6-sunburst", "gpt-image-2.6-flare"];
const KNOWN_MODELS = [...OPENAI_MODELS, ...GEMINI_MODELS];

// Real keys are much longer; a short one is probably a typo, but only the API can tell
const TYPICAL_MIN_KEY_LENGTH = 20;

/**
 * Report the key the server will use for one provider. Uses the server's own
 * rules (usableKey / findGeminiApiKey), so the two never disagree.
 * @returns {boolean} Whether the provider has a usable key
 */
function reportKey({ name, value, source, label, url, otherNames = [] }) {
  if (!value) {
    console.log(`ℹ️  ${[name, ...otherNames].join(" / ")}: not set - ${label} unavailable (key: ${url})`);
    return false;
  }
  if (value.length < TYPICAL_MIN_KEY_LENGTH) {
    console.log(`⚠️  ${name}: set (from ${source}) but shorter than usual; check it if ${label} calls fail with [AUTH_ERROR]`);
  } else {
    console.log(`✅ ${name}: set (from ${source}) - ${label} available`);
  }
  return true;
}

function checkKeys(env) {
  const values = Object.fromEntries(Object.entries(env).map(([key, entry]) => [key, entry.value]));
  for (const name of ["OPENAI_API_KEY", ...GEMINI_API_KEY_VARS]) {
    if (env[name]?.value?.trim() && !usableKey(env[name].value)) {
      console.log(`⚠️  ${name}: placeholder value (from ${env[name].source}); ignored`);
    }
  }
  const openaiKey = usableKey(values.OPENAI_API_KEY);
  const openai = reportKey({
    name: "OPENAI_API_KEY",
    value: openaiKey,
    source: env.OPENAI_API_KEY?.source,
    label: "GPT Image",
    url: "https://platform.openai.com/api-keys",
  });
  // The server uses the first usable Gemini key, in GEMINI_API_KEY_VARS order
  const geminiKey = findGeminiApiKey(values);
  const gemini = reportKey({
    name: geminiKey?.name ?? GEMINI_API_KEY_VARS[0],
    value: geminiKey?.value,
    source: geminiKey && env[geminiKey.name].source,
    label: "Nano Banana",
    url: "https://aistudio.google.com/apikey",
    otherNames: geminiKey ? [] : GEMINI_API_KEY_VARS.slice(1),
  });
  for (const name of GEMINI_API_KEY_VARS.filter((name) => name !== geminiKey?.name && usableKey(values[name]))) {
    console.log(`ℹ️  ${name}: also set (from ${env[name].source}) but ${geminiKey.name} is used`);
  }
  if (!openai && !gemini) {
    console.error("❌ No usable API key. Set OPENAI_API_KEY and/or GEMINI_API_KEY (GOOGLE_API_KEY also works)");
    console.error("   in your MCP client config, the environment, ./.env, or ~/.env");
  }
  return { ok: openai || gemini, openai, gemini };
}

function checkModel(env, keys) {
  // Same precedence as the server: trimmed CREATE_IMAGE_MODEL, then OPENAI_IMAGE_MODEL
  const name = ["CREATE_IMAGE_MODEL", "OPENAI_IMAGE_MODEL"].find((key) => env[key]?.value?.trim());
  if (!name) {
    const fallback = !keys.openai && keys.gemini ? GEMINI_MODELS[0] : OPENAI_MODELS[0];
    console.log(`ℹ️  CREATE_IMAGE_MODEL: not set (default: ${fallback})`);
    return;
  }
  const model = env[name].value.trim();
  const source = env[name].source;
  if (KNOWN_MODELS.includes(model) || KNOWN_MODELS.some((m) => model.startsWith(`${m}-`))) {
    console.log(`✅ ${name}: ${model} (from ${source})`);
  } else {
    console.log(`⚠️  ${name}: ${model} (from ${source}) is not a known model; the server will still use it as the default`);
  }
  const gemini = isGeminiModel(model);
  if (keys.ok && (gemini ? !keys.gemini : !keys.openai)) {
    console.log(`⚠️  ${name} is ${model} but no ${gemini ? "Gemini" : "OpenAI"} key is set, so calls using the default model will fail`);
  }
}

function checkNodeVersion() {
  const required = packageJson.engines?.node;
  const match = required?.match(/>=(\d+)/);
  if (!match) return true;
  const currentMajor = parseInt(process.versions.node.split(".")[0], 10);
  if (currentMajor >= parseInt(match[1], 10)) {
    console.log(`✅ Node.js ${process.version} (requires ${required})`);
    return true;
  }
  console.error(`❌ Node.js ${process.version} is too old (requires ${required})`);
  return false;
}

console.log("=".repeat(60));
console.log("  Create Image MCP Server - Environment Validation");
console.log("=".repeat(60));

for (const path of envFilePaths()) {
  console.log(`${existsSync(path) ? "📄" : "  "} ${path}${existsSync(path) ? "" : " (not found)"}`);
}
console.log("");

const env = resolveEnv();
const keys = checkKeys(env);
const keyOk = keys.ok;
checkModel(env, keys);
const nodeOk = checkNodeVersion();

console.log("\n" + "=".repeat(60));
if (keyOk && nodeOk) {
  console.log("✅ Environment validation PASSED");
  console.log("=".repeat(60));
  process.exit(0);
} else {
  console.log("❌ Environment validation FAILED");
  console.log("=".repeat(60));
  process.exit(1);
}
