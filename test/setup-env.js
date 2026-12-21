// Loaded with --import before the unit tests. The server picks its default model
// at import time from the developer's keys (Nano Banana when only a Gemini key is
// set), so pin it: the GPT handler tests rely on the GPT default.
process.env.CREATE_IMAGE_MODEL = "gpt-image-2.6-sunburst";
