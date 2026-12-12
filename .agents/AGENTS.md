# Agent Instructions — Elsnime

Guidance for AI coding agents working in this repository.

## Web research: prefer Tavily

When a task requires searching the web for current information (library docs,
CDN URLs, API changes, news, anything beyond your training data), use the
**Tavily** search tools (`tavily-remote__tavily_search`,
`tavily-remote__tavily_extract`, `tavily-remote__tavily_crawl`,
`tavily-remote__tavily_map`, `tavily-remote__tavily_research`) whenever they
are available.

- Run Tavily searches for facts and sources instead of relying only on
  built-in/fallback web search.
- After a search, prefer reading the authoritative source pages (e.g. the
  project's own docs on GitHub, official documentation) via
  `tavily-remote__tavily_extract` before writing code.
- If Tavily is **not** available in the current session, fall back to whatever
  web search tooling exists, and note the limitation in your summary.

## Repository structure

- Do **not** read or explore `./.origin/` — it contains legacy version trees
  and is not part of the active codebase. Save tokens by skipping it entirely.

## Project context

- **Elsnime** is an Android anime streaming client: a vanilla HTML/CSS/JS
  frontend inside a WebView, backed by native Java scraping (AniDbScraper) and
  SQLite (MainActivity).
- Frontend lives in `app/src/main/assets/` (`ui.html`, `css/`, `js/`). No build
  step or bundler — libraries are loaded from CDNs in `ui.html`.
- Player is Plyr 3 (from `cdn.plyr.io`) with hls.js for HLS playback; Plyr's
  settings menu exposes quality (from hls.js renditions) and playback speed.
- Match existing code style: 2-space indents in JS, tabs in HTML/CSS. Keep
  changes minimal and reuse existing helpers.
- Validate JS changes with `node --check` before finishing.
