# Create Image MCP Server

A Model Context Protocol (MCP) server that generates and edits images using OpenAI's GPT Image 2.6 models (`gpt-image-2.6-sunburst` and `gpt-image-2.6-flare`) or Google's Nano Banana 3 (`gemini-nano-banana-3`). This server enables Claude Desktop, Claude Code, and other MCP clients to create images from text descriptions and edit existing images.

## Features

- Two providers behind one `create_image` tool: OpenAI GPT Image 2.6 (precision `sunburst` or fast `flare`) and Google Nano Banana 3, chosen per call with `model`
- Image editing, compositing, and style transfer with input images (up to 16 for GPT Image, 14 for Nano Banana), plus masked inpainting
- Custom sizes up to 4K with GPT Image; size tiers up to 8K with Nano Banana; plus quality, compression, and output format controls
- Transparent background support
- Multiple image variations in a single request
- Images saved to disk with text-only responses (no base64 bloat)
- Retry with exponential backoff for transient failures

## Prerequisites

- Node.js >= 22.0.0
- An OpenAI API key, a Google Gemini API key, or both (each unlocks its provider's models)

## Installation

### Option 1: NPM Global Install (Recommended)

```bash
npm install -g @gpriday/create-image-mcp
```

The `create-image-mcp` command will be available globally.

### Option 2: Local Development Install

```bash
git clone https://github.com/gregpriday/create-image-mcp.git
cd create-image-mcp
npm install
```

### Configuration

Create a `.env` file in your project root or home directory (`~/.env`) with one or both keys:

```bash
OPENAI_API_KEY=your_openai_key        # GPT Image models
GEMINI_API_KEY=your_gemini_key        # Nano Banana (GOOGLE_API_KEY also works)
```

Get an OpenAI key from [OpenAI Platform](https://platform.openai.com/api-keys) and a Gemini key from [Google AI Studio](https://aistudio.google.com/apikey). Nano Banana 3 is on the Gemini API's paid tier, so the key's project needs billing enabled.

The server starts as long as either key is present. Each variable is looked up on its own (environment first, then `./.env`, then `~/.env`). For Gemini the server then takes the first usable one of `GEMINI_API_KEY`, `GOOGLE_API_KEY`, and `GOOGLE_GENERATIVE_AI_API_KEY`, in that order, so a global `GOOGLE_API_KEY` in `~/.env` works without extra configuration. Blank values and placeholders such as `your_api_key_here` are ignored. Calling a model whose key is missing returns an `[AUTH_ERROR]` naming the variable to set.

**For local development**, validate your configuration with:
```bash
npm run check-env
```

The server resolves settings in this order:
1. Environment variables (including the `env` block of your MCP client config)
2. `.env` in the server's working directory
3. `~/.env`

Only the API keys above, `CREATE_IMAGE_MODEL`, and `OPENAI_IMAGE_MODEL` are read from `.env` files. Other variables such as `OPENAI_BASE_URL` are ignored there, so a project's `.env` can't redirect your key to another server.

The default model is `gpt-image-2.6-sunburst`, or `gemini-nano-banana-3` when only a Gemini key is set. Set `CREATE_IMAGE_MODEL` to choose a different default, for example `gemini-nano-banana-3`, or a dated snapshot such as `gpt-image-2.6-sunburst-YYYY-MM-DD`. The configured id is added to the model list, and `gemini-*` ids go to Google. `OPENAI_IMAGE_MODEL` still works and is used when `CREATE_IMAGE_MODEL` is unset.

## Choosing a model

| | GPT Image 2.6 (`gpt-image-2.6-sunburst` / `-flare`) | Nano Banana 3 (`gemini-nano-banana-3`) |
|---|---|---|
| Best at | Legible text, logos, UI mockups, precise layouts (`sunburst`); fast drafts (`flare`) | Photorealism, editing and combining photos, keeping a character or product consistent across images |
| Sizes | `WIDTHxHEIGHT` up to 3840x2160 (multiples of 16) | `1K`/`2K`/`4K`/`8K` with `aspect_ratio`, or exact `WIDTHxHEIGHT` totalling 0.26-4.2 megapixels (e.g. 512x512 to 2048x2048, or 3000x500) |
| Output format | PNG, JPEG, or WebP (your choice) | JPEG, or PNG when `background` is `transparent` (the API doesn't let you choose) |
| `quality` | Rendering quality: the main cost and speed lever | Thinking level: `low` = minimal, `medium`, `high`. Resolution comes from `size` |
| Reference images | Up to 16 | Up to 14 (keep the total under about 20MB) |
| Mask | PNG with alpha; **transparent** pixels are edited | Black-and-white PNG; **white** pixels are edited |
| Variations | 1-4 in one request | 1-4 as parallel requests (one image each) |
| GPT-only options | `output_mime_type`, `output_compression`, `moderation`, `input_fidelity` | Not supported; passing them returns an error |
| Typical time and cost | 10-60s, scaling with quality and size | About 8-11s at 1K. Roughly $0.03 (1K), $0.05 (2K), $0.11 (4K), $0.34 (8K) per image |

**Using GPT Image:** pick `sunburst` for finished assets and anything with text, and `flare` with `quality: "low"` for fast iteration. Set the exact pixel size you need (e.g. `2048x1152` for a 16:9 banner). Use a `.jpg` or `.webp` `output_file` with `output_compression` for smaller files.

**Using Nano Banana 3:** describe the scene in full sentences, as you would brief a photographer. To edit, pass the photo in `input_images` and say what should change and what must stay the same; you can pass several photos to combine or restyle them. Pick the resolution with `size: "2K"` (or `4K`/`8K`) and the shape with `aspect_ratio: "16:9"`. When editing without an `aspect_ratio`, the model follows the input images' shape. Every image carries Google's invisible SynthID watermark.

## Usage

### Run the MCP Server

**If installed globally:**
```bash
create-image-mcp
```

**If running locally:**
```bash
node src/index.js
```

The server runs on stdio and communicates via JSON-RPC 2.0. In MCP client configs, launch `create-image-mcp` or `node /path/to/src/index.js` directly rather than `npm start`, since npm prints its own output to stdout.

### Test the Server

```bash
npm test                     # Unit tests
npm run test:integration     # MCP protocol test over stdio (no API calls)
CREATE_IMAGE_LIVE_TEST=1 npm run test:integration   # Also generates one real image per configured provider (costs a few cents)
npm run test:all             # All tests
```

### Available Tools

#### create_image

Generate or edit images using OpenAI GPT Image or Google Nano Banana 3.

**Use when:** user says "create an image", "generate a picture", "draw", "make an illustration", "edit an image", "transform a photo", or any visual content creation request.

**Parameters:**

| Parameter | Required | Type | Default | Description |
|-----------|----------|------|---------|-------------|
| `prompt` | Yes | string | - | Image description or editing instructions (1-32,000 chars) |
| `output_file` | Yes | string | - | File path to save the generated image (absolute recommended; `~/` is expanded) |
| `model` | No | enum | `gpt-image-2.6-sunburst` | `gpt-image-2.6-sunburst` (precision), `gpt-image-2.6-flare` (faster, for drafts), or `gemini-nano-banana-3` (Google) |
| `style` | No | enum | - | Style preset (built-in: `ui-mockup`; add your own in `create-image-styles/`) |
| `input_images` | No | array | - | File paths to input images for editing (PNG/JPEG/WebP, up to 16 images for GPT Image or 14 for Nano Banana, max 20MB each) |
| `size` | No | string | `1024x1024` (Nano Banana: `1K`) | `auto` or `WIDTHxHEIGHT`, e.g. `1536x1024`, `2048x1152`, `3840x2160`; Nano Banana also takes `1K`, `2K`, `4K`, `8K` (see size rules below) |
| `aspect_ratio` | No | enum | square, or the input's shape when editing | Nano Banana only: `1:1`, `2:3`, `3:2`, `3:4`, `4:3`, `4:5`, `5:4`, `9:16`, `16:9`, `21:9`, `1:4`, `4:1`, `1:8`, `8:1` |
| `quality` | No | enum | `auto` | `low`, `medium`, `high`, `auto` (Nano Banana: thinking level) |
| `background` | No | enum | `auto` | `transparent`, `opaque`, `auto` |
| `number_of_images` | No | integer | `1` | Number of variations (1-4) |
| `output_mime_type` | No | enum | from extension, else `image/png` | GPT Image only: `image/png`, `image/jpeg`, `image/webp` |
| `output_compression` | No | integer | - | GPT Image only: 0-100 compression for JPEG/WebP output |
| `moderation` | No | enum | `auto` | GPT Image only: `auto` or `low` (less restrictive filtering) |
| `system_message_file` | No | string | - | Text file prepended to the prompt (max 4,000 chars), for brand or style rules |
| `mask` | No | string | - | PNG marking the area to edit in the first input image (requires `input_images`). GPT Image: transparent = edit. Nano Banana: white = edit, black = keep |
| `input_fidelity` | No | enum | - | GPT Image only: `high` or `low`, how closely edits preserve the input (requires `input_images`) |

**Size rules (GPT Image):** both edges must be multiples of 16, the longest edge at most 3840px, the aspect ratio at most 3:1, and the total between 655,360 and 8,294,400 pixels (1024x640 up to 3840x2160). Larger sizes cost more and take longer.

**Size rules (Nano Banana):** a tier (`1K` ≈ 1024px, `2K` ≈ 2048px, `4K` ≈ 4096px, `8K` ≈ 8192px on the long side for square images) combined with `aspect_ratio`, or an exact `WIDTHxHEIGHT` totalling 262,144-4,194,304 pixels (e.g. 512x512 to 2048x2048, or 3000x500). An exact size can't be combined with `aspect_ratio`. `auto` lets the model choose the size, and the shape too unless `aspect_ratio` is set. A mask must be the same size as the first input image.

**Paths and formats:** relative paths resolve against the server's working directory, which for Claude Desktop is usually not your project, so prefer absolute paths. With GPT Image, the output format follows the `output_file` extension (`.png`, `.jpg`/`.jpeg`, `.webp`). If you set `output_mime_type` explicitly, the extension is corrected to match. Nano Banana saves whatever format it returns (JPEG, or PNG for transparent backgrounds) and corrects the extension, adding a note to the response when it differs from the one you asked for. The response always reports the absolute path that was written.

**Examples:**

Generate a simple image:
```json
{
  "name": "create_image",
  "arguments": {
    "prompt": "A serene mountain landscape at sunset with golden light",
    "output_file": "./landscape.png"
  }
}
```

Generate with specific settings:
```json
{
  "name": "create_image",
  "arguments": {
    "prompt": "A futuristic city skyline with flying cars, cyberpunk style",
    "output_file": "./cyberpunk-city.png",
    "size": "1536x1024",
    "quality": "high",
    "number_of_images": 2
  }
}
```

Generate with transparent background:
```json
{
  "name": "create_image",
  "arguments": {
    "prompt": "A minimalist flat vector logo of an owl",
    "output_file": "./logo.png",
    "background": "transparent"
  }
}
```

Edit an existing image:
```json
{
  "name": "create_image",
  "arguments": {
    "prompt": "Change the background to a beach scene",
    "input_images": ["./photo.jpg"],
    "output_file": "./edited-photo.png"
  }
}
```

Photo edit with Nano Banana 3:
```json
{
  "name": "create_image",
  "arguments": {
    "model": "gemini-nano-banana-3",
    "prompt": "Make this mug cobalt blue; keep the lighting, background, and framing identical",
    "input_images": ["/Users/you/photos/mug.jpg"],
    "output_file": "/Users/you/photos/mug-blue.jpg"
  }
}
```

Wide 2K banner with Nano Banana 3:
```json
{
  "name": "create_image",
  "arguments": {
    "model": "gemini-nano-banana-3",
    "prompt": "A misty pine forest at dawn, sun rays through the trees, cinematic wide shot",
    "size": "2K",
    "aspect_ratio": "16:9",
    "output_file": "/Users/you/banners/forest.jpg"
  }
}
```

Style transfer:
```json
{
  "name": "create_image",
  "arguments": {
    "prompt": "Make this image look like a watercolor painting",
    "input_images": ["./source.png"],
    "output_file": "./watercolor.png"
  }
}
```

**Response Format:**

The tool saves images to disk and returns a text-only response:
```
Image saved to: /Users/you/project/landscape.png (245.3 KB, image/png)
```

The response also says which model, pixel size, and quality or thinking level were used, plus any notes (such as a corrected file extension).

For multiple images, files are numbered:
```
Image saved to: /Users/you/project/cyberpunk-city_1.png (312.1 KB, image/png)
Image saved to: /Users/you/project/cyberpunk-city_2.png (298.7 KB, image/png)
```

## Integration with Claude Desktop

Add this server to your Claude Desktop configuration.

### If Installed Globally (Recommended)

#### macOS
Edit `~/Library/Application Support/Claude/claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "create-image": {
      "command": "create-image-mcp",
      "env": {
        "OPENAI_API_KEY": "your_api_key_here"
      }
    }
  }
}
```

#### Windows
Edit `%APPDATA%\Claude\claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "create-image": {
      "command": "create-image-mcp",
      "env": {
        "OPENAI_API_KEY": "your_api_key_here"
      }
    }
  }
}
```

#### Linux
Edit `~/.config/Claude/claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "create-image": {
      "command": "create-image-mcp",
      "env": {
        "OPENAI_API_KEY": "your_api_key_here"
      }
    }
  }
}
```

### If Running Locally

#### macOS
Edit `~/Library/Application Support/Claude/claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "create-image": {
      "command": "node",
      "args": ["/path/to/create-image-mcp/src/index.js"],
      "env": {
        "OPENAI_API_KEY": "your_api_key_here"
      }
    }
  }
}
```

#### Windows
Edit `%APPDATA%\Claude\claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "create-image": {
      "command": "node",
      "args": ["C:\\path\\to\\create-image-mcp\\src\\index.js"],
      "env": {
        "OPENAI_API_KEY": "your_api_key_here"
      }
    }
  }
}
```

#### Linux
Edit `~/.config/Claude/claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "create-image": {
      "command": "node",
      "args": ["/path/to/create-image-mcp/src/index.js"],
      "env": {
        "OPENAI_API_KEY": "your_api_key_here"
      }
    }
  }
}
```

**After updating the configuration, restart Claude Desktop.**

## Integration with Claude Code

### Option 1: Project-Level `.mcp.json` (Recommended)

Add a `.mcp.json` file to your project root. This is the simplest approach and works automatically when Claude Code opens the project.

> **Note:** If your keys are already set in your shell environment or `~/.env` (e.g. `OPENAI_API_KEY` and `GOOGLE_API_KEY`), omit the `env` field entirely; the server finds them itself. Add `"GEMINI_API_KEY"` to `env` alongside `OPENAI_API_KEY` to enable Nano Banana. That's the safer choice for a checked-in `.mcp.json`: never commit a real API key. Claude Code also expands `${OPENAI_API_KEY}` in the `env` block.

**If installed globally:**
```json
{
  "mcpServers": {
    "create-image": {
      "command": "create-image-mcp",
      "env": {
        "OPENAI_API_KEY": "your_api_key_here"
      }
    }
  }
}
```

**If running locally:**
```json
{
  "mcpServers": {
    "create-image": {
      "command": "node",
      "args": ["/path/to/create-image-mcp/src/index.js"],
      "env": {
        "OPENAI_API_KEY": "your_api_key_here"
      }
    }
  }
}
```

### Option 2: CLI Command

**For current project only:**
```bash
claude mcp add --scope project create-image -e OPENAI_API_KEY=your_api_key_here -- create-image-mcp
```

**For your user (available in all projects):**
```bash
claude mcp add --scope user create-image -e OPENAI_API_KEY=your_api_key_here -- create-image-mcp
```

**Verify the server is running:**
```bash
claude mcp list
```

## Integration with OpenAI Codex

Add the MCP server using the `codex mcp add` command or by editing `~/.codex/config.toml`.

### Using CLI (Recommended)

**If installed globally:**
```bash
codex mcp add create-image --env OPENAI_API_KEY=your_api_key_here -- create-image-mcp
```

**If running locally:**
```bash
codex mcp add create-image --env OPENAI_API_KEY=your_api_key_here -- node /path/to/create-image-mcp/src/index.js
```

### Manual Configuration

Edit `~/.codex/config.toml`:

```toml
[mcp_servers.create-image]
command = "create-image-mcp"
env = { OPENAI_API_KEY = "your_api_key_here" }
```

## Development

### Dependency Management

- **Semver Ranges**: Dependencies use caret (`^`) ranges for automatic patch/minor security updates
- **Lockfile**: `package-lock.json` is committed for reproducible builds
- **CI/CD**: Use `npm ci` (not `npm install`) to enforce lockfile versions
- **Security**: Run `npm run security:audit` regularly

### Project Structure

```
create-image-mcp/
├── src/
│   ├── index.js               # Main MCP server (validation, OpenAI calls, saving)
│   ├── gemini.js              # Nano Banana (Gemini) request building and parsing
│   ├── env.js                 # .env loading shared with check-env
│   └── styles.js              # Built-in and user style presets
├── scripts/
│   └── check-env.js           # Environment validation
├── test/
│   ├── unit/
│   │   ├── tool-handler.test.js    # Unit tests
│   │   ├── gemini.test.js          # Nano Banana unit tests
│   │   ├── entry.test.js           # Startup, keys, default model
│   │   ├── env.test.js             # .env resolution
│   │   └── tool-description.test.js # Schema tests
│   └── test-create-image-mcp.js    # Integration tests
├── package.json
├── package-lock.json          # Committed for reproducibility
├── .env                       # API key (git-ignored)
├── .env.example               # API key template
├── .gitignore
├── LICENSE
└── README.md
```

### Scripts

**Development:**
- `npm start` - Start the MCP server (auto-runs environment validation)
- `npm test` - Run unit tests
- `npm run test:integration` - Run the MCP protocol test (set `CREATE_IMAGE_LIVE_TEST=1` for a live generation)
- `npm run test:all` - Run all tests
- `npm run dev` - Run server with auto-reload

**Environment & Security:**
- `npm run check-env` - Validate environment configuration
- `npm run security:audit` - Check for security vulnerabilities
- `npm run security:fix` - Auto-fix security issues
- `npm run security:update` - Update dependencies and audit

## Error Handling

The server provides categorized error handling:

- **Input Validation**: Parameters validated for presence, type, length, and enum membership
- **[AUTH_ERROR]**: Missing or invalid API keys, including no key configured for the chosen model's provider
- **[QUOTA_ERROR]**: API quota, rate limit, or billing errors
- **[TIMEOUT_ERROR]**: Request timeout errors
- **[SAFETY_ERROR]**: Content blocked by safety filters or content policy violations (for Nano Banana: a blocked prompt or a safety finish reason such as `IMAGE_SAFETY`)
- **[FILE_ERROR]**: Missing, unreadable, or unsupported input images, masks, or output paths (input types are checked from file contents)
- **[NO_IMAGE]**: The API returned no image (Nano Banana includes any explanation the model gave)
- **[CANCELLED]**: The client cancelled the call; no files are written
- **[API_ERROR]**: General API errors
- **Retry Logic**: Rate limits (429), 408/409, server errors (5xx), and dropped connections are retried up to 3 times with exponential backoff, honoring `Retry-After` (or Gemini's `retryDelay` hint), capped at 60 seconds. Auth, validation, safety, OpenAI `insufficient_quota`, and client-side timeout errors are not retried; Gemini quota errors arrive as 429s and are retried. Each attempt times out after 5 minutes.
- **Process Stability**: Unhandled rejections and exceptions trigger clean shutdown

## License

MIT

## Contributing

Contributions welcome! Please open an issue or PR.

## Support

For issues or questions:
1. Check the [MCP documentation](https://modelcontextprotocol.io)
2. Review the [OpenAI image API docs](https://platform.openai.com/docs/api-reference/images) or the [Gemini image generation docs](https://ai.google.dev/gemini-api/docs/image-generation)
3. Open an issue in this repository
