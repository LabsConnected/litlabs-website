import { create } from "zustand";
import { CHAT_MODELS, type StudioModel } from "@/lib/studio-models";

export type SelectedModel = {
  id: string;
  label: string;
  provider: string;
  name: string;
  model: string;
  cost: "free" | "paid" | "hybrid";
  speed: "fast" | "medium" | "slow";
  icon: string;
  description?: string;
  apiModel?: string;
  apiProvider?: string;
  category?: "auto" | "free" | "fast" | "code" | "creative" | "vision" | "byok" | "litt-alias" | "advanced" | "local";
  bitsLabel?: string;
};

export type ProviderHealth = "available" | "degraded" | "unavailable" | "locked" | "unknown";

export const MODELS: SelectedModel[] = CHAT_MODELS.map((m) => ({
  id: m.id,
  label: m.name,
  provider: m.provider,
  name: m.name,
  model: m.apiModel || m.id,
  cost: m.cost,
  speed: m.speed,
  icon: m.icon,
  description: m.description,
  apiModel: m.apiModel,
  apiProvider: m.apiProvider,
  category: m.category,
  bitsLabel: m.bitsLabel,
}));

export const RECOMMENDED_IDS = CHAT_MODELS.filter((m) => m.recommended).map((m) => m.id);

const DEFAULT_MODEL = MODELS.find((m) => m.id === "litt-auto") ?? MODELS[0];

let modelScopeKey: string | null = null;
export function studioModelStorageKey(userId?: string | null, projectId?: string | null) {
  return userId && projectId ? `litt-selected-model-v3:${userId}:${projectId}` : null;
}
function getInitialModel(): SelectedModel { return DEFAULT_MODEL; }

function toSelectedModel(m: StudioModel): SelectedModel {
  return {
    id: m.id,
    label: m.name,
    provider: m.provider,
    name: m.name,
    model: m.apiModel || m.id,
    cost: m.cost,
    speed: m.speed,
    icon: m.icon,
    description: m.description,
    apiModel: m.apiModel,
    apiProvider: m.apiProvider,
    category: m.category,
    bitsLabel: m.bitsLabel,
  };
}

interface StudioModelStore {
  selectedModel: SelectedModel;
  providerHealth: Record<string, ProviderHealth>;
  fallbackNotice: string | null;
  selectModel: (model: SelectedModel | StudioModel) => void;
  setScope: (userId?: string | null, projectId?: string | null) => void;
  setFallbackNotice: (notice: string | null) => void;
  setProviderHealth: (provider: string, health: ProviderHealth) => void;
}

export const useStudioModelStore = create<StudioModelStore>((set) => ({
  selectedModel: getInitialModel(),
  providerHealth: {},
  fallbackNotice: null,

  selectModel: (model) => {
    const selectedModel = "apiModel" in model && "label" in model
      ? model as SelectedModel
      : toSelectedModel(model as StudioModel);
    try {
      if (modelScopeKey) localStorage.setItem(modelScopeKey, selectedModel.id);
    } catch {
      // Storage may be unavailable in private or restricted browser contexts.
    }
    set({ selectedModel });
  },

  setScope: (userId, projectId) => {
    modelScopeKey = studioModelStorageKey(userId, projectId);
    let selectedModel = DEFAULT_MODEL;
    try {
      const savedId = modelScopeKey ? localStorage.getItem(modelScopeKey) : null;
      selectedModel = MODELS.find((m) => m.id === savedId) ?? DEFAULT_MODEL;
    } catch {}
    set({ selectedModel, fallbackNotice: null });
  },
  setFallbackNotice: (fallbackNotice) => set({ fallbackNotice }),
  setProviderHealth: (provider, health) =>
    set((state) => ({
      providerHealth: { ...state.providerHealth, [provider]: health },
    })),
}));
