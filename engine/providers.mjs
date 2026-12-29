import { run as runEngine } from "./engines.mjs";

/**
 * Open-Core Generation Provider contract.
 *
 * Local open-source builds ship with CLI providers (`codex`, `claude`, `ollama`).
 * Hosted or commercial distributions can register custom server-side providers
 * (with server-managed keys and moderation hooks) through `ProviderRegistry`
 * without exposing raw BYOK endpoints to browser clients.
 */
export class GenerationProvider {
  constructor({ id, label, isLocal = true } = {}) {
    if (!id || typeof id !== "string") throw new Error("Provider requires a non-empty string id.");
    this.id = id.trim().toLowerCase();
    this.label = label || this.id;
    this.isLocal = Boolean(isLocal);
  }

  // eslint-disable-next-line no-unused-vars
  async generate(prompt, options = {}) {
    throw new Error(`Provider "${this.id}" must implement generate(prompt, options).`);
  }

  async healthCheck() {
    return { id: this.id, ok: true, isLocal: this.isLocal };
  }
}

export class LocalCliProvider extends GenerationProvider {
  constructor({ id, label }) {
    super({ id, label, isLocal: true });
  }

  async generate(prompt, { signal } = {}) {
    return runEngine(this.id, prompt, { signal });
  }
}

export class ProviderRegistry {
  constructor(initialProviders = []) {
    this.providers = new Map();
    for (const provider of initialProviders) {
      this.register(provider);
    }
  }

  register(provider) {
    if (!(provider instanceof GenerationProvider)) {
      throw new Error("Only GenerationProvider instances can be registered.");
    }
    this.providers.set(provider.id, provider);
    return this;
  }

  has(id) {
    return this.providers.has(String(id || "").trim().toLowerCase());
  }

  get(id) {
    const key = String(id || "").trim().toLowerCase();
    const provider = this.providers.get(key);
    if (!provider) {
      throw new Error(`Unknown provider "${id}". Registered: ${this.ids().join(", ")}.`);
    }
    return provider;
  }

  ids() {
    return [...this.providers.keys()];
  }

  list() {
    return [...this.providers.values()].map((provider) => ({
      id: provider.id,
      label: provider.label,
      isLocal: provider.isLocal,
    }));
  }
}

export function createDefaultRegistry() {
  return new ProviderRegistry([
    new LocalCliProvider({ id: "codex", label: "Codex (Local CLI)" }),
    new LocalCliProvider({ id: "ollama", label: "Ollama (Offline Local)" }),
    new LocalCliProvider({ id: "claude", label: "Claude (Local CLI)" }),
  ]);
}

export const defaultProviderRegistry = createDefaultRegistry();
