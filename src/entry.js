// Worker entry point (wrangler.toml main). The default export is the public
// handler in src/index.js; WebApi is a named entrypoint that only Workers with
// a service binding to it can call (the ObsidianVaultWebEditor editor). It lives in
// its own file because "cloudflare:workers" can't be imported under node --test.
import { WorkerEntrypoint } from "cloudflare:workers";
import worker, { searchIndex } from "./index.js";
import { handleWebApi } from "./web-api.js";

export default worker;

export class WebApi extends WorkerEntrypoint {
  fetch(request) {
    return handleWebApi(request, this.env.VAULT, searchIndex(this.env));
  }
}
