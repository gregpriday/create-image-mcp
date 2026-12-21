import { describe, it, before, after } from "node:test";
import assert from "node:assert";
import { spawn, execFileSync, spawnSync } from "child_process";
import { mkdtempSync, symlinkSync, rmSync, writeFileSync } from "fs";
import { join, dirname } from "path";
import { tmpdir } from "os";
import { fileURLToPath, pathToFileURL } from "url";

const serverPath = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "index.js");
// Dynamic import() needs a file URL on Windows
const serverUrl = pathToFileURL(serverPath).href;

// Empty directory used as both HOME and cwd, so no real .env is ever read
const sandbox = mkdtempSync(join(tmpdir(), "create-image-sandbox-"));
process.on("exit", () => rmSync(sandbox, { recursive: true, force: true }));

// Minimal env: only what Node needs to run, plus the variables under test
// HOME is read on macOS/Linux, USERPROFILE on Windows
function childEnv(extra = {}) {
  const home = extra.HOME ?? sandbox;
  return { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...extra, HOME: home, USERPROFILE: home };
}

// Start the server, wait for its startup line on stderr, then stop it
function startsServer(entryPath) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [entryPath], {
      cwd: sandbox,
      env: childEnv({ OPENAI_API_KEY: "sk-test-key-for-startup-only" }),
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Server did not start. stderr: ${stderr}`));
    }, 10000);
    child.stderr.on("data", (data) => {
      stderr += data;
      if (stderr.includes("running on stdio")) {
        clearTimeout(timer);
        child.kill();
        resolve(true);
      }
    });
    child.on("error", reject);
  });
}

describe("Entry point detection", () => {
  let dir;

  before(() => {
    dir = mkdtempSync(join(tmpdir(), "create-image-entry-"));
  });

  after(() => rmSync(dir, { recursive: true, force: true }));

  it("should start the server when run directly", async () => {
    assert.ok(await startsServer(serverPath));
  });

  it("should start the server through a renamed symlink (npm link / npx)", async () => {
    const link = join(dir, "some-other-name");
    symlinkSync(serverPath, link);
    assert.ok(await startsServer(link));
  });

  it("should not start the server when imported", () => {
    const output = execFileSync(process.execPath, [
      "--input-type=module",
      "-e",
      `import(${JSON.stringify(serverUrl)}).then(() => console.log("imported"))`,
    ], { cwd: sandbox, env: childEnv(), encoding: "utf-8", timeout: 10000 });
    assert.strictEqual(output.trim(), "imported");
  });
});

describe("OPENAI_IMAGE_MODEL override", () => {
  it("should become the default model and appear in the schema enum", () => {
    const script = `
      const m = await import(${JSON.stringify(serverUrl)});
      const tool = (await m.listToolsHandler()).tools[0];
      console.log(JSON.stringify({ model: m.IMAGE_MODEL, enumValues: tool.inputSchema.properties.model.enum, description: tool.description }));
    `;
    const output = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: sandbox,
      env: childEnv({ OPENAI_IMAGE_MODEL: "gpt-image-2.6-flare-2026-09-08" }),
      encoding: "utf-8",
      timeout: 10000,
    });
    const { model, enumValues, description } = JSON.parse(output);
    assert.strictEqual(model, "gpt-image-2.6-flare-2026-09-08");
    assert.deepStrictEqual(enumValues, ["gpt-image-2.6-flare-2026-09-08", "gpt-image-2.6-sunburst", "gpt-image-2.6-flare", "gemini-nano-banana-3"]);
    assert.ok(description.includes("Default: 'gpt-image-2.6-flare-2026-09-08'"));
  });
});

describe("Provider keys and default model", () => {
  function inspect(extraEnv) {
    const script = `
      const m = await import(${JSON.stringify(serverUrl)});
      const tool = (await m.listToolsHandler()).tools[0];
      console.log(JSON.stringify({ model: m.IMAGE_MODEL, enumValues: tool.inputSchema.properties.model.enum }));
    `;
    return JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: sandbox,
      env: childEnv(extraEnv),
      encoding: "utf-8",
      timeout: 10000,
    }));
  }

  it("should start with only a Gemini key", async () => {
    const child = spawn(process.execPath, [serverPath], {
      cwd: sandbox,
      env: childEnv({ GOOGLE_API_KEY: "test-google-key-for-startup-only" }),
      stdio: ["pipe", "pipe", "pipe"],
    });
    const started = await new Promise((resolve) => {
      let stderr = "";
      const timer = setTimeout(() => { child.kill(); resolve(false); }, 10000);
      child.stderr.on("data", (data) => {
        stderr += data.toString();
        if (stderr.includes("running on stdio")) { clearTimeout(timer); child.kill(); resolve(true); }
      });
    });
    assert.ok(started);
  });

  it("should refuse to start without any key", () => {
    assert.throws(() => execFileSync(process.execPath, [serverPath], {
      cwd: sandbox,
      env: childEnv(),
      encoding: "utf-8",
      timeout: 10000,
      stdio: "pipe",
    }), /OPENAI_API_KEY.*GEMINI_API_KEY/s);
  });

  it("should default to Nano Banana 3 when only a Gemini key is set", () => {
    for (const name of ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY"]) {
      assert.strictEqual(inspect({ [name]: "test-key" }).model, "gemini-nano-banana-3", name);
    }
  });

  it("should default to GPT Image when both keys are set", () => {
    assert.strictEqual(inspect({ OPENAI_API_KEY: "sk-test", GEMINI_API_KEY: "test-key" }).model, "gpt-image-2.6-sunburst");
  });

  it("should let CREATE_IMAGE_MODEL pick the default, ahead of OPENAI_IMAGE_MODEL", () => {
    const { model, enumValues } = inspect({
      OPENAI_API_KEY: "sk-test",
      CREATE_IMAGE_MODEL: "gemini-nano-banana-3",
      OPENAI_IMAGE_MODEL: "gpt-image-2.6-flare",
    });
    assert.strictEqual(model, "gemini-nano-banana-3");
    assert.deepStrictEqual(enumValues, ["gemini-nano-banana-3", "gpt-image-2.6-sunburst", "gpt-image-2.6-flare"]);
  });

  it("should read Gemini keys from ~/.env (not just the working directory)", () => {
    const home = mkdtempSync(join(tmpdir(), "create-image-home-"));
    try {
      writeFileSync(join(home, ".env"), "GOOGLE_API_KEY=key-from-home-env\n");
      const script = `const m = await import(${JSON.stringify(serverUrl)}); console.log(m.IMAGE_MODEL);`;
      const model = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
        cwd: sandbox,
        env: childEnv({ HOME: home }),
        encoding: "utf-8",
        timeout: 10000,
      }).trim();
      assert.strictEqual(model, "gemini-nano-banana-3");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("should ignore placeholder keys when picking the default", () => {
    assert.strictEqual(inspect({ OPENAI_API_KEY: "your_api_key_here", GEMINI_API_KEY: "test-key" }).model, "gemini-nano-banana-3");
    assert.strictEqual(inspect({ OPENAI_API_KEY: "   ", GOOGLE_API_KEY: "test-key" }).model, "gemini-nano-banana-3");
  });
});

describe("check-env", () => {
  const checkEnvPath = join(dirname(serverPath), "..", "scripts", "check-env.js");
  function checkEnv(env) {
    const result = spawnSync(process.execPath, [checkEnvPath], { cwd: sandbox, env: childEnv(env), encoding: "utf-8", timeout: 10000 });
    return { status: result.status, output: result.stdout + result.stderr };
  }
  const realKey = "k".repeat(39);

  it("passes with only a Gemini key and reports the variable used", () => {
    const { status, output } = checkEnv({ GOOGLE_API_KEY: realKey });
    assert.strictEqual(status, 0, output);
    assert.match(output, /GOOGLE_API_KEY: set \(from environment\) - Nano Banana available/);
    assert.match(output, /default: gemini-nano-banana-3/);
  });

  it("skips a placeholder Gemini variable the same way the server does", () => {
    const { status, output } = checkEnv({ GEMINI_API_KEY: "your_api_key_here", GOOGLE_API_KEY: realKey });
    assert.strictEqual(status, 0, output);
    assert.match(output, /GOOGLE_API_KEY: set/);
  });

  it("passes when one provider is usable even if the other key looks wrong", () => {
    const { status, output } = checkEnv({ OPENAI_API_KEY: "short", GEMINI_API_KEY: realKey });
    assert.strictEqual(status, 0, output);
    assert.match(output, /OPENAI_API_KEY: .*shorter than usual/);
  });

  it("fails with no usable key", () => {
    const { status, output } = checkEnv({ OPENAI_API_KEY: "your_api_key_here" });
    assert.strictEqual(status, 1, output);
    assert.match(output, /No usable API key/);
  });

  it("warns when the default model's provider has no key", () => {
    const { status, output } = checkEnv({ OPENAI_API_KEY: realKey, CREATE_IMAGE_MODEL: " gemini-nano-banana-3 " });
    assert.strictEqual(status, 0, output);
    assert.match(output, /CREATE_IMAGE_MODEL is gemini-nano-banana-3 but no Gemini key is set/);
  });
});
