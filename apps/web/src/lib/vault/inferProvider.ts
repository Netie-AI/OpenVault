/**
 * Work out which provider a pasted key belongs to, from the key itself.
 *
 * Why this exists: asking someone to pick a provider, a role, a base URL and a
 * label before they can store a key is four decisions for information the key
 * already carries. Nearly every provider prefixes its keys distinctively, so we
 * can fill all four in and let the user correct the rare miss afterwards.
 *
 * Ordering is load-bearing. `sk-ant-`, `sk-or-v1-` and `sk-proj-` are all
 * valid `sk-` keys, so the specific patterns must be tested before the generic
 * one. The list is ordered most-specific-first and matched in order — do not
 * sort it.
 */

export interface ProviderGuess {
  /** Catalog provider id, or null when nothing matched. */
  providerId: string | null;
  /** How much we trust the guess. `weak` means "prefilled, please check". */
  confidence: "strong" | "weak" | "none";
  /** Human-facing reason, shown next to the prefilled field. */
  reason: string;
}

interface Rule {
  id: string;
  /** Vendor name for messages; the catalog name may differ. */
  name: string;
  /** Matched against the trimmed secret. */
  test: RegExp;
  label: string;
  confidence?: "strong" | "weak";
}

const RULES: readonly Rule[] = [
  // -- Distinctive multi-part prefixes: unambiguous, check first ----------
  { id: "anthropic", name: "Anthropic", test: /^sk-ant-/i, label: "Looks like an Anthropic key" },
  { id: "openrouter", name: "OpenRouter", test: /^sk-or-v1-/i, label: "Looks like an OpenRouter key" },
  // Catalog id is `github_models`, not `github` -- a mismatch here would be
  // recognised and then rejected as "not in the catalog".
  {
    id: "github_models",
    name: "GitHub",
    test: /^(ghp_|gho_|ghu_|ghs_|github_pat_)/,
    label: "Looks like a GitHub token",
  },

  // -- Single-token prefixes ----------------------------------------------
  { id: "groq", name: "Groq", test: /^gsk_/, label: "Looks like a Groq key" },
  { id: "huggingface", name: "Hugging Face", test: /^hf_/, label: "Looks like a Hugging Face token" },
  {
    id: "google",
    name: "Google",
    test: /^AIza[0-9A-Za-z_-]{10,}/,
    label: "Looks like a Google API key",
  },
  // Google AI Studio issues a second, newer shape alongside `AIza...`. Without
  // this the console reports an unrecognised format for a key it fully
  // supports, and the user has to know to pick the provider by hand.
  {
    id: "google",
    name: "Google AI Studio",
    test: /^AQ\.[0-9A-Za-z_-]{16,}$/,
    label: "Looks like a Google AI Studio key",
  },
  { id: "xai", name: "xAI", test: /^xai-/i, label: "Looks like an xAI key" },
  { id: "perplexity", name: "Perplexity", test: /^pplx-/i, label: "Looks like a Perplexity key" },
  { id: "replicate", name: "Replicate", test: /^r8_/, label: "Looks like a Replicate token" },
  { id: "cerebras", name: "Cerebras", test: /^csk-/i, label: "Looks like a Cerebras key" },
  { id: "nvidia", name: "NVIDIA NIM", test: /^nvapi-/i, label: "Looks like an NVIDIA NIM key" },
  { id: "fireworks", name: "Fireworks", test: /^fw_/, label: "Looks like a Fireworks key" },
  { id: "together", name: "Together AI", test: /^tgp_v1_/, label: "Looks like a Together AI key" },
  { id: "mistral", name: "Mistral", test: /^ms-/i, label: "Looks like a Mistral key" },
  {
    id: "deepseek",
    name: "DeepSeek",
    test: /^sk-[0-9a-f]{32}$/i,
    label: "This may be a DeepSeek key. Check the provider below",
    confidence: "weak",
  },

  // -- Generic OpenAI-style. Must come last: it also matches the above ----
  {
    id: "openai",
    name: "OpenAI",
    test: /^sk-(proj-)?[A-Za-z0-9_-]{16,}$/,
    label: "Looks like an OpenAI key",
  },
];

// All-caps names people say as a word, not letter by letter.
const SAID_AS_WORD = new Set(["sea-lion"]);
// Letters whose spoken name starts with a vowel sound: "an NVIDIA", "an LLM".
const LETTER_VOWEL_SOUND = /^[aefhilmnorsx]/i;
// Words spelled with a vowel but said with a consonant sound: "a unified".
const VOWEL_SPELLED_CONSONANT_SOUND = /^(u(ni|s[aeu]|ti)|eu|one\b|once\b)/i;

/**
 * "a" or "an" by how the name is said, not how it is spelled. A name said
 * letter by letter (NVIDIA, xAI, LLM, API) goes by its first letter's name.
 */
export function withArticle(name: string): string {
  const trimmed = name.trim();
  const first = trimmed.split(/\s+/)[0] ?? "";
  const spelledOut =
    !SAID_AS_WORD.has(first.toLowerCase()) && /^([A-Z]{2,}|[a-z][A-Z])/.test(first);
  const an = spelledOut
    ? LETTER_VOWEL_SOUND.test(first)
    : /^[aeiou]/i.test(first) && !VOWEL_SPELLED_CONSONANT_SOUND.test(first);
  return `${an ? "an" : "a"} ${trimmed}`;
}

/**
 * Guess the provider for a secret.
 *
 * `known` is the set of provider ids the catalog actually offers. A rule that
 * fires for a provider we cannot vault is worse than no guess at all -- it would
 * prefill a provider the backend then rejects -- so those are downgraded to
 * "no match" and the user picks manually.
 */
export function inferProvider(secret: string, known?: ReadonlySet<string>): ProviderGuess {
  const value = secret.trim();
  if (!value) {
    return { providerId: null, confidence: "none", reason: "" };
  }

  for (const rule of RULES) {
    if (!rule.test.test(value)) continue;
    if (known && !known.has(rule.id)) {
      // Recognised the vendor but we have no catalog entry to attach it to.
      return {
        providerId: null,
        confidence: "none",
        reason:
          `This looks like ${withArticle(rule.name)} key. That provider is not in the ` +
          "catalog yet, so pick one below.",
      };
    }
    return {
      providerId: rule.id,
      confidence: rule.confidence ?? "strong",
      reason: rule.label,
    };
  }

  return {
    providerId: null,
    confidence: "none",
    reason: "We could not tell which provider this key is for. Pick one below.",
  };
}

/**
 * True when clipboard / paste text is shaped like a provider API key.
 *
 * Used by ClipDrop to decide whether to interrupt the user. Ordinary passwords
 * and short strings must return false — false positives would pop the vault
 * every time someone copies a bank PIN.
 */
export function looksLikeApiSecret(text: string): boolean {
  const value = text.trim();
  if (value.length < 16 || value.length > 512) return false;
  if (/\s/.test(value)) return false;
  return RULES.some((rule) => rule.test.test(value));
}

export function looksLikeSitePasswordKey(
  label: string,
  provider: string,
  baseUrl: string,
): boolean {
  if ((baseUrl || "").trim()) return false;
  if (provider !== "custom") return false;
  return /(PASSWORD|PASSWD)|^SITE_/i.test((label || "").trim());
}

/**
 * A label the user did not have to think of.
 *
 * Suffixing the key's last four characters keeps two keys for the same
 * provider distinguishable in a list, which is the only job a label has here.
 */
export function suggestLabel(providerName: string, secret: string): string {
  const tail = secret.trim().slice(-4);
  if (!tail || tail.length < 4) return providerName;
  return `${providerName} ····${tail}`;
}
