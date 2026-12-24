<h1 align="center">
⚡️ JSON Translate
</h1>
<p align="center">
    <em>Translate JSON files into 130+ languages while keeping keys and structure intact</em>
</p>

<p align="center">
    <b>English</b> · <a href="./README.zh.md">简体中文</a>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow.svg" alt="License: MIT"></a>
  <a href="https://tools.newzone.top/en/json-translate"><img src="https://img.shields.io/badge/Live%20Demo-json--translate-blue" alt="Live Demo"></a>
</p>

**JSON Translate** localizes single or multiple JSON files for next-intl, i18next, vue-i18n, react-intl, and other key-value structures. It translates string values while keeping keys and nesting intact. Choose from five modes to translate everything, target JSONPath matches or named keys, translate one field across entries, or merge languages into one JSON file.

Use a free translation endpoint, your own translation API or an OpenAI-compatible model. No sign-in is required to use the web app; external providers may require an API key or charge for usage.

👉 **Try it online**: <https://tools.newzone.top/en/json-translate>

![JSON Translate workflow demo](./public/img/json-translate-en.webp "JSON Translate workflow")

## Quick Start

1. Paste JSON text or upload one or more files.
2. Choose a translation mode, source and target languages, and an engine. GTX and Edge require no API key; other engines may need setup.
3. Click **Translate**. Review the result, then export, or enable **Auto export**. For multiple files, choose whether to save separately or download as ZIP.

## Translation Modes

Pick the mode first — it decides which values are collected. Everything else (engine, languages, glossary) is shared across all five.

| Mode | What it translates | Use it for |
| --- | --- | --- |
| **Global translation** | Every string value, at any depth | Translating a whole locale file in one go |
| **Keys under a specific node** | Values matched by JSONPath (`$.products[*].name`, `$..title`; comma-separated for several) | Large files where only a subtree needs translating |
| **Specify keys** | Only the named keys, optionally written to *different* output keys (`name` → `name_zh`) | Translating `title` / `description` while keeping the originals |
| **One field across all entries** | The same field inside every top-level entry, from an optional start key onward | Error / log catalogs where only `message` should change, `code` and `level` stay |
| **i18n mode** | Adds a field per target language beside the source-language field | Merging every language into one file |

**i18n mode** is the one worth an example. With `en` as source:

```json
{ "title": { "en": "Settings" } }
```

translating to `zh` and `fr` gives:

```json
{
  "title": {
    "en": "Settings",
    "zh": "设置",
    "fr": "Paramètres"
  }
}
```

Existing target-language fields are skipped rather than overwritten, so re-running only fills the gaps. Combined with multi-language output, one pass produces a single file holding the source and every target language.

**Structural requirements.** *One field across all entries* needs a two-level shape (entry → object); if a listed field is missing everywhere, the run aborts rather than silently skipping it. *Specify keys* is case-sensitive, and keys containing dots (`share.owner`) collide with JSONPath's nesting syntax — rename them or use another mode.

## Key Features

- **Schema-Preserving**: Only string values are collected and sent; keys, key order, nesting, arrays, numbers, booleans, and `null` are never part of the request.
- **Mapped Translation**: Write results to different output keys (`name` → `name_zh`) so the source values survive alongside the translation.
- **Preview and export** — review translations before saving by default. Turn on **Auto export** to save immediately. You can still export again from the preview.
- **Multi-file batch** — select or drop several JSON files and reuse the same settings for the batch.
- **Multi-language output** — switch languages to review each translation. Export all files or use the arrow to save just the current language. In i18n mode, translations share one JSON file.
- **ZIP export** — Translation batches save files separately by default. Turn on **Download as ZIP** to package multiple outputs. A single output saves directly. Large batches can span multiple ZIP files, and oversized outputs save separately. The export folder only controls where files are saved.
- **Retrying saves** — Use **Resume translation** to continue an interrupted translation. If only saving failed, use **Retry export** to save the pending output without translating again. Single-source runs keep the preview even with **Auto export** enabled. i18n merge produces one JSON file; an invalid draft stays available for correction.
- **Forgiving Input**: JSON5 is accepted — trailing commas, comments, unquoted keys, single quotes — and a bare fragment without its outer `{}` / `[]` is wrapped for you.
- **Precision Warnings**: Integers beyond the IEEE-754 safe range (snowflake IDs, order numbers) and integer-like keys that a JSON round-trip re-sorts are flagged before you ship the file.
- **Glossary**: Lock brand names, SKUs, and API terms to a fixed translation — enforced in the LLM prompt and re-checked against the output, so the same term renders identically in every locale.
- **Context-Aware Translation** (LLM only): Surrounding values sent as context for better coherence and terminology consistency.
- **Local translation cache** (IndexedDB): Reuse matching translated values when caching is enabled. Under **Advanced settings**, **Clear cache** displays an estimated cache size before confirmation. Clearing the cache keeps translation history and settings; browser storage limits still apply.
- **Command Line**: `yarn cli` runs the same engine and cache from a terminal — see [Command Line](#command-line).
- **Multi-Locale UI**: Powered by next-intl, with full UI translation across 19 languages.
- **Local processing**: JSON parsing, file output, settings and caching stay in your browser. Translation requests are sent to your chosen provider, directly or via the configured API relay.

## Translation APIs

Supports nine traditional translation options and dozens of LLM providers and gateways, including custom endpoints.

### Traditional APIs

| Option | Services | What you need |
| --- | --- | --- |
| Free public endpoints | GTX, Edge | No API key; subject to availability and rate limits |
| Hosted translation APIs | DeepL, Google Translate, Azure Translate, Qwen-MT | Service credentials and usage limits as defined by the provider |
| Self-hosted / compatible endpoints | DeepLX, TranslateGemma, MiLMMT | Configure a compatible endpoint; DeepLX also supports public endpoints |


### LLM Providers

**DeepSeek**, **OpenAI**, **Claude**, **Gemini**, **Qwen AI Platform**, **Kimi (Moonshot)**, **Doubao (Volcengine)**, **Xiaomi MiMo**, **Zhipu GLM**, **MiniMax**, **StepFun**, **Baidu ERNIE (Qianfan)**, **Mistral**, **xAI (Grok)**, **Cohere**, and **YandexGPT**.

### Gateways

**OpenRouter**, **Alibaba Bailian**, **TokenHub (Tencent)**, **SiliconFlow**, **OpenCode Console**, **OpenCode Go**, **Groq**, **Cerebras**, **Nvidia NIM**, **Azure OpenAI**, plus any **Custom (OpenAI-compatible)** endpoint (Ollama / LM Studio / vLLM / LiteLLM / Together AI / Fireworks AI etc.).

The Volcengine Coding Plan and Alibaba Bailian Token Plan can be enabled in the provider picker. Providers restricted by browser CORS can be routed through an API relay. The built-in relay works out of the box; **API Settings → Relay address** points every relayed provider at your own deployment of the relay Worker instead.

LLM modes give you:

- **Best for**: long values (product copy, tutorials, help text), and anything where terminology has to stay consistent
- **Customization**: configure system / user prompts to lock in terminology and tone
- **Temperature Control**: adjust AI creativity (0–1 scale)
- **Thinking Mode**: per-provider toggle for reasoning-capable models

## Context-Aware Translation (LLM only)

Context-aware translation groups target values into batches and automatically includes nearby values as context.

- **Concurrent lines**: concurrent requests when context mode is off (usually 20). Lower it if rate-limited.
- **Context mode concurrency**: concurrent batches in context mode (usually 3).
- **Context lines**: target values per batch (usually 50); surrounding context is added automatically. Defaults vary by provider.

## FAQ

**Machine translation or LLM?** Pick by value length. Short UI strings — button labels, menu items, error messages — come out fine on machine translation, and GTX / Edge cost nothing. For longer values (product descriptions, onboarding copy, help text), try an LLM with context and a glossary; quality and cost depend on the model and language.

**Does it work with next-intl, i18next, vue-i18n, and react-intl?** Yes — nested objects, flat-key namespaces, and arrays are all handled, because the tool works on the parsed tree rather than on a framework-specific schema. Keys are never sent to the engine.

**What about ICU placeholders like `{name}` or `{count, plural, ...}`?** They live inside the value, so they do go to the engine. Most engines leave them alone; if one starts rewriting them, put the placeholder in the glossary as a source → target pair and the leak-through net restores it after translation.

**How do I translate only some fields?** Use *Specify keys* for named keys, *Keys under a specific node* for a JSONPath subtree, or *One field across all entries* when every entry has the same shape. Mapped translation writes results to new keys so the originals survive.

**Will my key order change?** Only for integer-like keys (`"1"`, `"42"`). A JSON round-trip re-sorts those ahead of string keys — that's a language-level rule, not a bug in the tool — and the UI warns you when a file contains them.

**Where does my data go?** Parsing, settings and caching run locally in your browser. The selected string values and required credentials are sent to your configured translation service, through the relay if enabled. For offline use, configure a compatible local model or endpoint.

See the [full FAQ in the docs](https://docs.newzone.top/en/guide/translation/json-translate/) for more.

## Command Line

`yarn cli` translates files headlessly over the **same** engine as the web app — same retry and rate-limit handling, same cache keys. Configure the service once in the browser, hit **Export settings**, and hand the JSON to the CLI; nothing has to be re-entered.

The CLI has no mode picker: it translates **every string value in the file**, which is what locale-file batches want. Reach for the web app when you need JSONPath targeting, key mapping, or i18n merging.

```bash
yarn install   # once

# Several locale files into Chinese on the free GTX API — no key, no config.
yarn cli -i en.json -i errors.json -t zh

# Two targets in one pass, using your exported keys/prompts/glossary.
yarn cli -i messages/en.json -t ja -t ko -s ~/json-settings.json -o messages/

# A local model — nothing leaves the machine.
yarn cli -i en.json -t zh -m llm --url http://localhost:11434/v1 --model qwen3

# One-off override on top of a settings file.
yarn cli -i en.json -t de -m deepseek --api-key sk-xxx
```

Output lands beside the input (or in `-o <dir>`) as `en.zh.json`.

| Option | Meaning |
| --- | --- |
| `-i, --input <file>` | Input file. Repeatable. |
| `-t, --to <lang>` | Target language. Repeatable. Default: settings file, else `zh`. |
| `-f, --from <lang>` | Source language. Default `auto`. |
| `-m, --method <id>` | Service id. Default `gtxFreeAPI`; `--list-methods` prints them all. |
| `-s, --settings <file>` | Settings JSON exported from the web UI (keys, prompts, glossary, retry…). |
| `-o, --out-dir <dir>` | Output directory. Default: next to each input. |
| `--api-key` · `--url` · `--model` | One-off overrides for the chosen service. |
| `--no-cache` · `--cache-file <file>` | Cache control. Default `~/.translate-cli-cache.json`. |
| `--relay` · `--no-relay` | Route through the API relay. Off by default — Node has no CORS to work around. |
| `--format <fmt>` | Force a format instead of inferring it from the extension. |

⚠️ The CLI requires **strict JSON**. The web app additionally accepts JSON5 (trailing commas, comments); a hand-edited locale file that translates fine in the browser will be rejected here rather than silently rewritten.

JSON is not the only input: the same command handles subtitles (`.srt`, `.ass`, `.ssa`, `.vtt`, `.lrc`, `.sbv` — timecodes stripped locally) and Markdown (`.md`, `.markdown`, `.mdx` — code blocks, links, and LaTeX protected by default). `yarn cli --list-formats` prints the mapping, `yarn cli --help` the full option list.

Runs are resumable: every translated value is cached, so re-running after a `Ctrl-C`, a rate-limit wall, or a handful of failed values only pays for what is still missing.

Exit codes: `0` everything translated · `1` finished but some values soft-failed (kept as source text in the output) or a file failed · `2` bad invocation · `130` cancelled.

## Run It Yourself

Node.js >= 24 and Yarn (or npm / pnpm).

```bash
git clone https://github.com/rockbenben/json-translate.git
cd json-translate

yarn install
yarn dev        # http://localhost:3000
yarn build      # production build
```

## Documentation & Deployment

For detailed configuration, API setup, and self-hosting instructions, see the **[Official Documentation](https://docs.newzone.top/en/guide/translation/json-translate/)**.

**Quick Deployment**: [Deploy Guide](https://docs.newzone.top/en/guide/translation/json-translate/deploy.html)

## Contributing

Contributions are welcome! Feel free to open issues and pull requests.

1. Fork the repo and create a feature branch
2. Run `yarn` and `yarn dev` locally
3. Add tests / docs when applicable
4. Submit a PR with a clear description
