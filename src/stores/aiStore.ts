import { create } from "zustand";

const STORAGE_KEY = "qeush_ai_config_v1";

export interface AiProviderPreset {
  id: string;
  name: string;
  nameEn: string;
  region: "cn" | "global" | "local";
  baseUrl: string;
  defaultModel: string;
  models: string[];
  requiresKey: boolean;
}

export const AI_PROVIDER_PRESETS: readonly AiProviderPreset[] = [
  {
    id: "deepseek",
    name: "DeepSeek（深度求索）",
    nameEn: "DeepSeek",
    region: "cn",
    baseUrl: "https://api.deepseek.com/v1",
    defaultModel: "deepseek-chat",
    models: ["deepseek-chat", "deepseek-reasoner"],
    requiresKey: true,
  },
  {
    id: "qwen",
    name: "通义千问 Qwen（阿里云百炼）",
    nameEn: "Qwen (DashScope)",
    region: "cn",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    defaultModel: "qwen-plus",
    models: ["qwen-plus", "qwen-max", "qwen-turbo", "qwen2.5-coder-32b-instruct"],
    requiresKey: true,
  },
  {
    id: "zhipu",
    name: "智谱 GLM（ZhipuAI）",
    nameEn: "Zhipu GLM",
    region: "cn",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    defaultModel: "glm-4-plus",
    models: ["glm-4-plus", "glm-4-flash", "glm-4-air"],
    requiresKey: true,
  },
  {
    id: "kimi",
    name: "Kimi（月之暗面 Moonshot）",
    nameEn: "Kimi (Moonshot)",
    region: "cn",
    baseUrl: "https://api.moonshot.cn/v1",
    defaultModel: "moonshot-v1-8k",
    models: ["moonshot-v1-8k", "moonshot-v1-32k", "kimi-latest"],
    requiresKey: true,
  },
  {
    id: "doubao",
    name: "豆包 Doubao（火山引擎）",
    nameEn: "Doubao (Volcengine Ark)",
    region: "cn",
    baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
    defaultModel: "doubao-1-5-pro-32k-250115",
    models: ["doubao-1-5-pro-32k-250115", "doubao-1-5-lite-32k-250115"],
    requiresKey: true,
  },
  {
    id: "hunyuan",
    name: "腾讯混元（Hunyuan）",
    nameEn: "Tencent Hunyuan",
    region: "cn",
    baseUrl: "https://api.hunyuan.cloud.tencent.com/v1",
    defaultModel: "hunyuan-turbos-latest",
    models: ["hunyuan-turbos-latest", "hunyuan-pro"],
    requiresKey: true,
  },
  {
    id: "siliconflow",
    name: "硅基流动（SiliconFlow）",
    nameEn: "SiliconFlow",
    region: "cn",
    baseUrl: "https://api.siliconflow.cn/v1",
    defaultModel: "deepseek-ai/DeepSeek-V3",
    models: [
      "deepseek-ai/DeepSeek-V3",
      "deepseek-ai/DeepSeek-R1",
      "Qwen/Qwen2.5-Coder-32B-Instruct",
    ],
    requiresKey: true,
  },
  {
    id: "openai",
    name: "OpenAI",
    nameEn: "OpenAI",
    region: "global",
    baseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-4o-mini",
    models: ["gpt-4o-mini", "gpt-4o", "o3-mini"],
    requiresKey: true,
  },
  {
    id: "ollama",
    name: "Ollama（本机离线模型）",
    nameEn: "Ollama (Local)",
    region: "local",
    baseUrl: "http://127.0.0.1:11434/v1",
    defaultModel: "qwen2.5-coder:7b",
    models: ["qwen2.5-coder:7b", "deepseek-r1:8b", "llama3.1"],
    requiresKey: false,
  },
  {
    id: "custom",
    name: "自定义 OpenAI 兼容接口",
    nameEn: "Custom OpenAI-Compatible",
    region: "global",
    baseUrl: "",
    defaultModel: "",
    models: [],
    requiresKey: true,
  },
];

interface ProviderConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
}

interface StoredAiConfig {
  providerId: string;
  includeContext: boolean;
  configs: Record<string, ProviderConfig>;
}

function defaultProviderConfig(id: string): ProviderConfig {
  const preset = AI_PROVIDER_PRESETS.find((p) => p.id === id) ?? AI_PROVIDER_PRESETS[0];
  return {
    apiKey: "",
    baseUrl: preset.baseUrl,
    model: preset.defaultModel,
  };
}

function loadConfig(): StoredAiConfig {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null") as Partial<StoredAiConfig> | null;
    if (raw && typeof raw === "object") {
      const providerId = AI_PROVIDER_PRESETS.some((p) => p.id === raw.providerId)
        ? (raw.providerId as string)
        : "deepseek";
      return {
        providerId,
        includeContext: typeof raw.includeContext === "boolean" ? raw.includeContext : true,
        configs: raw.configs && typeof raw.configs === "object" ? raw.configs : {},
      };
    }
  } catch {
    // ignore
  }
  return {
    providerId: "deepseek",
    includeContext: true,
    configs: {},
  };
}

function saveConfig(cfg: StoredAiConfig) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg));
  } catch {
    // ignore
  }
}

export interface AiUiMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  reasoning?: string;
  model?: string;
}

interface AiStoreState {
  open: boolean;
  providerId: string;
  includeContext: boolean;
  configs: Record<string, ProviderConfig>;
  messages: AiUiMessage[];
  setOpen: (open: boolean) => void;
  setProviderId: (id: string) => void;
  setIncludeContext: (v: boolean) => void;
  updateActiveConfig: (patch: Partial<ProviderConfig>) => void;
  getActiveConfig: () => ProviderConfig;
  appendMessage: (msg: AiUiMessage) => void;
  clearMessages: () => void;
}

const initial = loadConfig();

export const useAiStore = create<AiStoreState>((set, get) => ({
  open: false,
  providerId: initial.providerId,
  includeContext: initial.includeContext,
  configs: initial.configs,
  messages: [],

  setOpen: (open) => set({ open }),

  setProviderId: (providerId) => {
    const next: StoredAiConfig = {
      providerId,
      includeContext: get().includeContext,
      configs: get().configs,
    };
    saveConfig(next);
    set({ providerId });
  },

  setIncludeContext: (includeContext) => {
    const next: StoredAiConfig = {
      providerId: get().providerId,
      includeContext,
      configs: get().configs,
    };
    saveConfig(next);
    set({ includeContext });
  },

  updateActiveConfig: (patch) => {
    const id = get().providerId;
    const prev = get().configs[id] ?? defaultProviderConfig(id);
    const configs = {
      ...get().configs,
      [id]: { ...prev, ...patch },
    };
    saveConfig({
      providerId: id,
      includeContext: get().includeContext,
      configs,
    });
    set({ configs });
  },

  getActiveConfig: () => {
    const id = get().providerId;
    return get().configs[id] ?? defaultProviderConfig(id);
  },

  appendMessage: (msg) => set((s) => ({ messages: [...s.messages, msg] })),
  clearMessages: () => set({ messages: [] }),
}));
