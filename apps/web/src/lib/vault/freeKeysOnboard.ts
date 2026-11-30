/**
 * FreeRoute Get-free-keys checklist (#60). Groq first. GitHub Models omitted.
 *
 * Client fallback when /api/freeroute/onboard is unreachable. Canonical table
 * lives in OpenMW/openmw/openvault/vault/free_keys_onboard.py.
 */

export const CF_WORKERS_AI_BASE_TEMPLATE =
  "https://api.cloudflare.com/client/v4/accounts/{ACCOUNT_ID}/ai/v1";

export interface FreeKeyOnboardRow {
  id: string;
  label: string;
  register_url: string;
  default_base_url: string;
  add_key_provider: string;
  role?: string;
  custody?: string;
  notes: string;
  required_first?: boolean;
  needs_account_id?: boolean;
  installed?: boolean;
  installed_key_id?: string | null;
  deep_link?: string;
  return_path?: string;
}

export const FREE_KEYS_ONBOARD: readonly FreeKeyOnboardRow[] = [
  {
    id: "groq",
    label: "Groq",
    register_url: "https://console.groq.com/keys",
    default_base_url: "https://api.groq.com/openai/v1",
    add_key_provider: "groq",
    role: "free",
    custody: "pooled",
    notes: "Required first. Fast free-tier hop.",
    required_first: true,
  },
  {
    id: "google",
    label: "Google AI Studio",
    register_url: "https://aistudio.google.com/apikey",
    default_base_url: "https://generativelanguage.googleapis.com/v1beta/openai",
    add_key_provider: "google",
    role: "free",
    custody: "pooled",
    notes: "Prefer AQ. auth keys (AI Studio). AIza… still works.",
  },
  {
    id: "openrouter",
    label: "OpenRouter free",
    register_url: "https://openrouter.ai/keys",
    default_base_url: "https://openrouter.ai/api/v1",
    add_key_provider: "openrouter",
    role: "free",
    custody: "pooled",
    notes: "Free models at $0 via :free suffix.",
  },
  {
    id: "cerebras",
    label: "Cerebras",
    register_url: "https://cloud.cerebras.ai",
    default_base_url: "https://api.cerebras.ai/v1",
    add_key_provider: "cerebras",
    role: "free",
    custody: "pooled",
    notes: "Official trial may need a card.",
  },
  {
    id: "mistral",
    label: "Mistral",
    register_url: "https://console.mistral.ai/api-keys",
    default_base_url: "https://api.mistral.ai/v1",
    add_key_provider: "mistral",
    role: "free",
    custody: "pooled",
    notes: "Phone/billing common on signup.",
  },
  {
    id: "huggingface",
    label: "Hugging Face",
    register_url: "https://huggingface.co/settings/tokens",
    default_base_url: "https://huggingface.co",
    add_key_provider: "huggingface",
    role: "free",
    custody: "pooled",
    notes:
      "Catalog base_url is the Hub URL (whoami-v2). Not listed as OpenAI-compat; keyless hops are parked.",
  },
  {
    id: "cloudflare",
    label: "Cloudflare Workers AI",
    register_url: "https://developers.cloudflare.com/workers-ai/get-started/rest-api/",
    default_base_url: CF_WORKERS_AI_BASE_TEMPLATE,
    add_key_provider: "custom",
    role: "free",
    custody: "pooled",
    notes:
      "Account ID is not a secret. GET /models 405 is a probe mismatch, not a dead key.",
    needs_account_id: true,
  },
];

/**
 * One plain line per provider for the wizard row. The server `notes` are
 * written for engineers, so the wizard shows these and keeps the notes under
 * Technical details.
 */
export const FREE_KEY_HINTS: Readonly<Record<string, string>> = {
  groq: "Fast and free. OpenVault needs this one first.",
  google: "A free key from Google. Keys that start with AQ. or AIza both work.",
  openrouter: "Lets you use the free models on OpenRouter.",
  cerebras: "Free trial. Signup may ask for a card.",
  mistral: "Signup often asks for a phone number or billing details.",
  huggingface: "Use an access token from your Hugging Face account settings.",
  cloudflare: "Needs your Cloudflare account ID as well as an API token.",
};

export function freeKeyHint(id: string): string {
  return FREE_KEY_HINTS[id] ?? "";
}

const ACCOUNT_ID_RE = /^[A-Fa-f0-9]{32}$/;

export function composeCloudflareWorkersAiBase(accountId: string): string {
  const aid = accountId.trim();
  if (!aid) {
    throw new Error("Enter your Cloudflare account ID first. It is on your Cloudflare dashboard.");
  }
  if (!ACCOUNT_ID_RE.test(aid)) {
    throw new Error(
      "That is not a Cloudflare account ID. Copy the 32-character Account ID from your Cloudflare dashboard, not the API token.",
    );
  }
  return CF_WORKERS_AI_BASE_TEMPLATE.replace("{ACCOUNT_ID}", aid);
}

export function isCloudflareWorkersAiBase(baseUrl: string): boolean {
  const url = baseUrl.trim().toLowerCase().replace(/\/+$/, "");
  return url.includes("api.cloudflare.com/client/v4/accounts/") && url.includes("/ai");
}

export function isProbeMismatchWarn(error: string | null | undefined): boolean {
  const text = (error || "").toLowerCase();
  return text.includes("405") && text.includes("probe mismatch");
}
