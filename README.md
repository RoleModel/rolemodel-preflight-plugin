![Cover Image](ReadMeImage@2x.png)

# RoleModel Preflight

RoleModel Preflight is a standalone Framer plugin for running project checks before publishing. It scans canvas components, code files, links, copy, contrast candidates, and spacing templates from inside the Framer UI.

## Data sent outside Framer

Most checks run only inside Framer. Two optional features send project content to third-party services. Both are off by default, and you must agree again for each run.

- **Spelling check** sends the text of up to 80 text layers to LanguageTool (`api.languagetool.org`). Tick "Spelling" before a scan. It turns off again after the scan.
- **Alt text with Claude** sends each image and its title or layer name to Anthropic (`api.anthropic.com`), with your own API key. Tick the "For this run only" box before each run. The box clears after each run.

Other network use: the performance panel sends your published site URL to Google PageSpeed Insights, and the optional "Dead external links" check requests the external URLs found in your project. No project text or images go with these.

## Local Development

```sh
pnpm install
pnpm run dev
```

Open the development plugin in Framer from `https://localhost:5173/framer.json`.

## Checks

```sh
pnpm run typecheck
pnpm run test
pnpm run check
pnpm run build
```

The plugin ID is `rmpflt`.
