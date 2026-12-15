// Worker entry for obsidian-vault-web-api (wrangler.web-api.toml): the vault
// API for the web editor (src/web-api.js). It has no URL at all (no custom
// domain, no route, workers.dev off): the only way in is a service binding
// from another Worker on this account, the ObsidianVaultWebEditor Worker,
// which checks the person's Access sign-in first. So there is no auth here.
import { SearchIndex } from "./search-index.js";
import { handleWebApi } from "./web-api.js";

export default {
  async fetch(request, env) {
    if (!env.VAULT || typeof env.VAULT.get !== "function") {
      return new Response("Server configuration error: the VAULT R2 bucket binding is missing\n", { status: 500 });
    }
    const index = env.SEARCH && typeof env.SEARCH.prepare === "function" ? new SearchIndex(env.SEARCH) : null;
    return handleWebApi(request, env.VAULT, index);
  },
};
