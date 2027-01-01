export const providers = ["replay", "ollama", "openai", "openrouter", "groq"] as const;
export type Provider = typeof providers[number];
export type Profile = { provider: Provider; model: string; missing: string[] };

// Profiles are safe to display. Credentials are resolved only when making a request.
export function profiles(env = process.env): Profile[] {
  return providers.map(provider => {
    if (provider === "replay") return { provider, model: "Export demo", missing: [] };
    const prefix = provider.toUpperCase();
    const required = [prefix + "_MODEL"];
    if (provider !== "ollama") required.push(prefix + "_API_KEY");
    const missing = required.filter(key => !env[key]?.trim());
    return { provider, model: env[prefix + "_MODEL"]?.trim() ?? "", missing };
  });
}
