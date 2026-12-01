/**
 * Product-locked key UI copy.
 *
 * Subscribe names Cortex only. Your own key names the provider the user pasted.
 * Free is two short steps. Per-provider status lives on the Vault page.
 */

export const CORTEX_KEY_LABEL = "Cortex API key";

export const POWERED_BY = "Powered by top-tier AI";

// "Safety:" and "one vault" are product-locked (src/keys/copy.test.ts).
export const SAFETY_DISCLOSURE =
  "Safety: Cortex uses this key. OpenVault keeps it in one vault. " +
  "Do not share it. Shipping code or sending data off this computer still has to pass the Gate check.";

export const SUBSCRIBE = {
  title: CORTEX_KEY_LABEL,
  lead: "Get a key for Cortex. OpenVault keeps it safe.",
  button: "Get key",
  newButton: "Get new key",
  busyButton: "Getting key…",
  issuedHeading: CORTEX_KEY_LABEL,
  issuedHint: "Copy it now. It will not be shown again.",
  disclosure: `${SAFETY_DISCLOSURE} ${POWERED_BY}`,
  emptyHint: "No Cortex API key yet.",
  haveHint: "You already have a Cortex API key. Get a new one only if you lost it.",
} as const;

export const BYOK = {
  title: "Your own key",
  lead: "Paste a key you have. It is saved under the provider name you brought.",
  pasteLabel: "API key",
  pastePlaceholder: "Paste your key",
  nameLabel: "Provider",
  namePlaceholder: "For example, Anthropic",
  nameHint: "Filled in when we recognise the key. You can change it.",
  previewPrefix: "Saved as",
  storeButton: "Save key",
  busyButton: "Saving…",
  unknownProvider: "Unknown provider. Type where you got this key.",
  needKey: "Paste a key first.",
  needName: "Type the provider name, then save.",
  sealed: "Unlock the vault to save keys.",
  addressLabel: "API address",
  addressPlaceholder: "https://api.example.com/v1",
  addressHint: "We do not know this provider. Paste its API address from its docs.",
  needAddress: "We do not know this provider. Add its API address, then save.",
  badAddress: "The address must start with https:// or http://.",
  sitePassword: "This looks like a website password. Save it under Passwords on the Vault page instead.",
} as const;

/** The console address OpenVault trusts for admin steps and passkeys. */
export const LOCAL_CONSOLE_URL = "http://127.0.0.1:3010";

/**
 * Shown when OpenVault answers 401 and the page is NOT on this computer's
 * console address. Opening the local console fixes the save and the Cortex key.
 */
export const ADMIN_REQUIRED =
  `Sign in on the computer running OpenVault (${LOCAL_CONSOLE_URL}), then try again.`;

/** Shown when OpenVault answers 401 and the page is already on this computer. */
export const ADMIN_REQUIRED_HERE =
  "Sign in first, then try again.";

/** The vault status call itself was refused, so lock state is unknown. */
export const VAULT_UNREACHABLE = "Open OpenVault on the computer it runs on to see the vault.";

/** The vault status call failed for another reason (server down, timeout). */
export const VAULT_DOWN = "OpenVault did not answer. Make sure it is running, then try again.";

export const NOT_RESPONDING =
  "OpenVault is not responding. Check that it is running, then try again.";

export const VAULT_LOCKED_RETRY =
  "The vault is locked. Unlock it at the top of the page, then try again.";

export const LOOPBACK_ONLY =
  "This only works on the computer running OpenVault. Open the console there and try again.";

export const SITE_PASSWORD_HINT =
  "That looks like a website password, not an API key. Save it on the Vault page under Passwords.";

export const WRONG_PASSPHRASE = "Wrong passphrase. Check it and try again.";

export const FREE = {
  title: "Free keys",
  lead: "Create a free key on the provider's site, then paste it here.",
  steps: [
    {
      n: 1,
      title: "Register",
      body: "Create a free key on the provider's site.",
    },
    {
      n: 2,
      title: "Install",
      body: "Paste it here. We test it for you.",
    },
  ],
  cortexHint: "Want it simpler? Get a Cortex API key on the Subscribe tab.",
} as const;

/** Terms that must never appear on the subscribe screen (product lock). */
export const FORBIDDEN_SUBSCRIBE_TERMS: readonly string[] = [
  "DeepSeek",
  "China",
  "Groq",
  "Gemini",
  "OpenRouter",
  "OpenAI",
];
