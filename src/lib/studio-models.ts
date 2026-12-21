/**
 * Studio model catalog for the UI picker (ModelPicker) and the
 * /api/litt/models endpoint.
 *
 * REGISTRY SYNC CONTRACT (Sep 2026): the canonical model registry
 * (src/lib/litt-intelligence/model-registry.ts) is the routing authority
 * for which model IDs are valid and what they can do. This file is
 * imported by client components, so it CANNOT import the registry
 * (server-only). Every `apiModel` below must therefore be a registry-known
 * providerModelId — or a documented exception (BYOK user-supplied models,
 * media aliases). When the registry retires or replaces a model ID, update
 * the matching apiModel here in the same PR. Never invent a versioned slug
 * here: prefer self-healing aliases (e.g. "gemini-flash-latest").
 */
export type StudioModel = {
  id: string;
  name: string;
  provider: string;
  cost: "free" | "paid" | "hybrid";
  speed: "fast" | "medium" | "slow";
  icon: string;
  recommended?: boolean;
  apiModel?: string;
  apiProvider?: string;
  short?: string;
  category?: "auto" | "free" | "fast" | "code" | "creative" | "vision" | "byok" | "litt-alias" | "advanced" | "local";
  /** True if this is a stable LiTT alias that routes to an underlying provider. */
  isLittAlias?: boolean;
  /** Description shown in the model picker tooltip. */
  description?: string;
  /** BITS estimate label for display */
  bitsLabel?: string;
};

/**
 * LiTT model aliases — stable, branded names that route to underlying providers.
 * UI code references these aliases, never raw provider model IDs.
 * The server resolves each alias to the best available provider at call time.
 *
 * When LiteLLM is installed, these aliases map directly to LiteLLM model groups.
 * Until then, they route through the existing provider chain with fallback.
 */
/**
 * Gemini entries name the serving alias "gemini-flash-latest", never a
 * pinned 2.5 ID (Run 11 fix, 2026-12-21): the pinned gemini-2.5-flash
 * returns model_unavailable on the production key (Google gates the 2.5
 * models to projects that used them historically — see the registry's
 * gemini-flash-lite record and PR #1353), so every turn whose picker
 * hint named it burned its first attempt on a dead model and switched
 * mid-run. The registry's own Gemini ladder already leads with the
 * alias; the picker now asks for what the ladder serves.
 */
export const LITT_MODEL_ALIASES: StudioModel[] = [
  {
    id: "litt-auto",
    name: "LiTT Auto",
    provider: "LiTT",
    cost: "hybrid",
    speed: "fast",
    icon: "✨",
    category: "litt-alias",
    isLittAlias: true,
    recommended: true,
    description: "Best model for the task. Routes automatically.",
    apiProvider: "gemini",
    apiModel: "gemini-flash-latest",
    bitsLabel: "~1–5 LiTTBits",
  },
  {
    id: "litt-fast",
    name: "LiTT Fast",
    provider: "LiTT",
    cost: "free",
    speed: "fast",
    icon: "⚡",
    category: "litt-alias",
    isLittAlias: true,
    description: "Quick answers and simple tasks.",
    apiProvider: "groq",
    apiModel: "openai/gpt-oss-120b",
    bitsLabel: "Low LiTTBits",
  },
  {
    id: "litt-balanced",
    name: "LiTT Balanced",
    provider: "LiTT",
    cost: "hybrid",
    speed: "medium",
    icon: "⚖️",
    category: "litt-alias",
    isLittAlias: true,
    description: "Everyday work with good quality and speed.",
    apiProvider: "gemini",
    apiModel: "gemini-flash-latest",
    bitsLabel: "Standard LiTTBits",
  },
  {
    id: "litt-reasoning",
    name: "LiTT Reasoning",
    provider: "LiTT",
    cost: "paid",
    speed: "slow",
    icon: "🧠",
    category: "litt-alias",
    isLittAlias: true,
    description: "Complex planning, analysis, and multi-step reasoning.",
    apiProvider: "openrouter-deepseek",
    apiModel: "nvidia/nemotron-3-ultra-550b-a55b:free",
    bitsLabel: "Higher LiTTBits",
  },
  {
    id: "litt-code",
    name: "LiTT Code",
    provider: "LiTT",
    cost: "free",
    speed: "fast",
    icon: "⌨️",
    category: "litt-alias",
    isLittAlias: true,
    description: "Development + debugging.",
    apiProvider: "openrouter-qwen",
    apiModel: "nvidia/nemotron-3-super-120b-a12b:free",
    bitsLabel: "Low LiTTBits",
  },
  {
    id: "litt-research",
    name: "LiTT Research",
    provider: "LiTT",
    cost: "hybrid",
    speed: "medium",
    icon: "🔍",
    category: "litt-alias",
    isLittAlias: true,
    description: "Web research, summarization, and information gathering.",
    apiProvider: "gemini",
    apiModel: "gemini-flash-latest",
    bitsLabel: "Standard LiTTBits",
  },
];

/**
 * Media model aliases — stable LiTT names for image, video, audio, music.
 */
export const LITT_MEDIA_ALIASES = [
  { id: "litt-image", label: "LiTT Image", provider: "LiTT", description: "Image generation", aliasFor: "image" },
  { id: "litt-video", label: "LiTT Video", provider: "LiTT", description: "Video generation", aliasFor: "video" },
  { id: "litt-audio", label: "LiTT Audio", provider: "LiTT", description: "Audio generation", aliasFor: "audio" },
  { id: "litt-music", label: "LiTT Music", provider: "LiTT", description: "Music generation", aliasFor: "music" },
] as const;

export const CHAT_MODELS: StudioModel[] = [
  // ── LiTT Aliases — stable branded names (shown first) ────────────
  ...LITT_MODEL_ALIASES,

  // ── BYOK — user-supplied keys ────────────────────────────────────
  { id: "gpt-4o", name: "GPT-4o (BYOK)", provider: "openai", cost: "paid", speed: "fast", icon: "🔑", category: "byok", apiModel: "gpt-4o", description: "Provider bills you directly. No LiTT model markup.", bitsLabel: "No LiTTBits" },
  { id: "claude-sonnet", name: "Claude Sonnet (BYOK)", provider: "anthropic", cost: "paid", speed: "medium", icon: "🔑", category: "byok", apiModel: "claude-sonnet-4-5", description: "Provider bills you directly. No LiTT model markup.", bitsLabel: "No LiTTBits" },

  // ── Advanced Providers — raw provider models (collapsible) ───────
  { id: "gemini-flash-latest", name: "Gemini Flash (Latest)", provider: "gemini", cost: "free", speed: "fast", icon: "⚡", category: "advanced", apiModel: "gemini-flash-latest", bitsLabel: "Included" },
  { id: "openrouter-free", name: "OpenRouter Free", provider: "openrouter", cost: "free", speed: "medium", icon: "🎁", category: "advanced", apiProvider: "openrouter-free", apiModel: "openrouter/free", bitsLabel: "Included" },
  { id: "deepseek-free", name: "Nemotron Ultra 550B", provider: "openrouter", cost: "free", speed: "medium", icon: "🐍", category: "advanced", apiProvider: "openrouter-deepseek", apiModel: "nvidia/nemotron-3-ultra-550b-a55b:free", bitsLabel: "Included" },
  { id: "llama-free", name: "Gemma 4 31B", provider: "openrouter", cost: "free", speed: "medium", icon: "🦙", category: "advanced", apiProvider: "openrouter-llama", apiModel: "google/gemma-4-31b-it:free", bitsLabel: "Included" },
  { id: "groq-llama-70b", name: "GPT-OSS 120B (Groq)", provider: "groq", cost: "free", speed: "fast", icon: "🚀", category: "advanced", apiProvider: "groq", apiModel: "openai/gpt-oss-120b", bitsLabel: "Low LiTTBits" },
  { id: "qwen-coder", name: "Nemotron Super 120B", provider: "openrouter", cost: "free", speed: "fast", icon: "⌨️", category: "advanced", apiProvider: "openrouter-qwen", apiModel: "nvidia/nemotron-3-super-120b-a12b:free", bitsLabel: "Low LiTTBits" },
  { id: "gemini-creative", name: "Gemini Creative", provider: "gemini", cost: "free", speed: "fast", icon: "🎨", category: "advanced", apiModel: "gemini-flash-latest", bitsLabel: "Included" },
  { id: "gemini-vision", name: "Gemini Vision", provider: "gemini", cost: "free", speed: "fast", icon: "👁️", category: "advanced", apiModel: "gemini-flash-latest", bitsLabel: "Included" },
];

export const CODE_MODELS: StudioModel[] = [
  { id: "qwen-coder", name: "Qwen3 Coder", short: "Qwen", provider: "openrouter", cost: "free", speed: "fast", icon: "⌨️", apiProvider: "openrouter-qwen" },
  { id: "gemini-flash", name: "Gemini Flash Latest", short: "Gemini", provider: "gemini", cost: "free", speed: "fast", icon: "⚡" },
  { id: "groq-llama", name: "GPT-OSS 120B (Groq)", short: "Groq", provider: "groq", cost: "free", speed: "fast", icon: "🚀", apiProvider: "groq" },
  // BYOK only — consistent with the CHAT_MODELS entry above. Previously this
  // offered GPT-4o as a plain paid option with no `category: "byok"`, so the
  // code-model picker advertised a route that would have billed LiTT's own
  // OpenAI credential rather than the user's.
  { id: "gpt-4o", name: "GPT-4o (BYOK)", short: "GPT-4o", provider: "openai", cost: "paid", speed: "fast", icon: "🔑", category: "byok", apiModel: "gpt-4o", description: "Provider bills you directly. No LiTT model markup.", bitsLabel: "No LiTTBits" },
];

export type MediaModel = {
  id: string;
  label: string;
  provider: string;
  desc: string;
  cost: number;
  /** False when the model is advertised in the UI but the server route does not yet handle it. */
  available: boolean;
};

export type VideoModelCapabilities = {
  textToVideo: boolean;
  imageToVideo: boolean;
  aspectRatios: string[];
  resolutions: string[];
  durations: number[];
  supportsAudio: boolean;
  supportsReferenceImage: boolean;
};

export type VideoModel = MediaModel & {
  capabilities: VideoModelCapabilities;
  /** Canonical model ID sent to the provider API. */
  apiModel: string;
};

export const VIDEO_MODELS: VideoModel[] = [
  {
    id: "veo", label: "Veo", provider: "Google", desc: "High-quality cinematic", cost: 5, available: true,
    apiModel: "veo-3.1-fast-generate-preview",
    capabilities: {
      textToVideo: true, imageToVideo: true, aspectRatios: ["16:9", "9:16", "1:1"],
      resolutions: ["720p", "1080p"], durations: [4, 6, 8], supportsAudio: false, supportsReferenceImage: true,
    },
  },
  {
    id: "happyhorse", label: "HappyHorse", provider: "Alibaba", desc: "Image-to-video, smooth motion", cost: 3, available: true,
    apiModel: "happyhorse-1.1-i2v",
    capabilities: {
      textToVideo: false, imageToVideo: true, aspectRatios: ["16:9", "9:16", "1:1"],
      resolutions: ["720p", "1080p"], durations: [3, 5, 10, 15], supportsAudio: false, supportsReferenceImage: false,
    },
  },
  { id: "wan", label: "Wan", provider: "Alibaba", desc: "Fast general purpose", cost: 3, available: false,
    apiModel: "wan-2.1",
    capabilities: { textToVideo: true, imageToVideo: false, aspectRatios: ["16:9"], resolutions: ["720p"], durations: [5], supportsAudio: false, supportsReferenceImage: false },
  },
  { id: "wan-pro", label: "Wan Pro", provider: "Alibaba", desc: "Enhanced quality", cost: 4, available: false,
    apiModel: "wan-2.1-pro",
    capabilities: { textToVideo: true, imageToVideo: false, aspectRatios: ["16:9"], resolutions: ["720p"], durations: [5], supportsAudio: false, supportsReferenceImage: false },
  },
  { id: "seedance-pro", label: "Seedance Pro", provider: "ByteDance", desc: "Motion mastery", cost: 4, available: false,
    apiModel: "seedance-pro",
    capabilities: { textToVideo: true, imageToVideo: false, aspectRatios: ["16:9"], resolutions: ["720p"], durations: [5], supportsAudio: false, supportsReferenceImage: false },
  },
  { id: "ltx-2", label: "LTX-2", provider: "Lightricks", desc: "Realistic scenes", cost: 3, available: false,
    apiModel: "ltx-2",
    capabilities: { textToVideo: true, imageToVideo: false, aspectRatios: ["16:9"], resolutions: ["720p"], durations: [5], supportsAudio: false, supportsReferenceImage: false },
  },
];

/**
 * Server-authoritative video model pricing resolver.
 * Never trust client-supplied cost — always resolve from this registry.
 */
export function getVideoModel(modelId: string): VideoModel | undefined {
  return VIDEO_MODELS.find((m) => m.id === modelId || m.apiModel === modelId);
}

export function getVideoModelPricing(modelId: string): number {
  const model = getVideoModel(modelId);
  if (!model) throw new Error(`Unknown video model: ${modelId}`);
  if (!model.available) throw new Error(`Video model ${model.label} is not available`);
  return model.cost;
}

export function getVideoModelCapabilities(modelId: string): VideoModelCapabilities | undefined {
  return getVideoModel(modelId)?.capabilities;
}

export const MUSIC_MODELS = [
  {
    id: "lyria-3-clip-preview",
    label: "LiTT Music Preview",
    provider: "Google",
    desc: "Quick 30-second music clips for inspiration",
    cost: 4,
    available: true,
  },
  {
    id: "lyria-3-pro-preview",
    label: "LiTT Music",
    provider: "Google",
    desc: "Full songs with vocals, lyrics, and song structure",
    cost: 8,
    available: true,
  },
  {
    id: "eleven-music-v2",
    label: "LiTT Music Studio",
    provider: "ElevenLabs",
    desc: "Premium creator workflow with section-by-section composition",
    cost: 15,
    available: !!process.env.ELEVENLABS_API_KEY,
  },
  {
    id: "mureka",
    label: "Mureka (Advanced)",
    provider: "Mureka",
    desc: "Alternative music generation engine",
    cost: 5,
    available: process.env.ENABLE_MUREKA === "true" && !!process.env.MUREKA_API_KEY,
  },
];

export const SPACE_MODEL = {
  id: "minimax-skybox",
  label: "MiniMax",
  provider: "MiniMax",
};

export function getChatModel(id: string) {
  return CHAT_MODELS.find((model) => model.id === id) ?? CHAT_MODELS[0];
}

/**
 * Returns true if the model ID is a LiTT alias (stable branded name).
 */
export function isLittAlias(id: string): boolean {
  return LITT_MODEL_ALIASES.some((m) => m.id === id);
}

/**
 * Resolve a LiTT alias to its underlying provider + model.
 * Returns the alias's apiProvider and apiModel, or null if not an alias.
 */
export function resolveLittAlias(
  id: string,
): { apiProvider: string; apiModel: string } | null {
  const alias = LITT_MODEL_ALIASES.find((m) => m.id === id);
  if (!alias?.apiProvider || !alias?.apiModel) return null;
  return { apiProvider: alias.apiProvider, apiModel: alias.apiModel };
}

/**
 * List all LiTT aliases for the model picker UI.
 */
export function getLittAliases(): StudioModel[] {
  return LITT_MODEL_ALIASES;
}
