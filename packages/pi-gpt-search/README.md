# use codex search through CLIProxyAPI

Use this extension to run `codex-search`, `codex-research`, `web`, and `/gpt-search` without a local codex login. The proxy needs a codex account that can use standalone search.

1. Replace the `npm:pi-gpt-search` package entry in `~/.pi/agent/settings.json` with the path to this package.
2. Create `~/.pi/agent/gpt-search.json` with the CLIProxyAPI HTTPS origin and a codex model ID from that proxy.

   ```json
   {
     "origin": "https://proxy.example.net",
     "model": "gpt-6.2-sol"
   }
   ```

3. Supply `CLIPROXYAPI_API_KEY` from your secret store when you start pi. Use a client key, not a management key.
4. In pi, run `/gpt-search HTTP Semantics RFC 9110`.

The extension sends the key to `/v1/alpha/search` on the configured origin. It does not follow redirects or retry against chatgpt. Without `gpt-search.json`, the extension uses the original direct codex route.

Source: [pi-gpt-search 1.1.0](https://github.com/mateusdcc/pi-gpt-search/tree/v1.1.0) by Mateus DCC, under the [MIT license](LICENSE).
