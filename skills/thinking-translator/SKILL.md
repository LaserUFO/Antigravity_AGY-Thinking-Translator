---
name: thinking-translator
description: Open the AGY Thinking Translator control and status pane, inspect CDP window attachment and agy CLI status, or manage the agy-thinking-translator plugin lifecycle in Antigravity Customizations. Use when the user asks about thinking process translation, its status panel, or toggling/uninstalling AGY Thinking Translator.
---

# AGY Thinking Translator · 思考过程翻译

`agy-thinking-translator` is a native Antigravity Plugin + Sidecar (`v1.0.0`) evolved from [`buaazp/antigravity-thinking-translator`](https://github.com/buaazp/antigravity-thinking-translator) (`v0.5.4`, MIT). It runs via Antigravity's Sidecar lifecycle and live CDP runtime injection without modifying host installation files, using `agy` CLI as its headless translation worker.

## Quick Actions

- **Open the status & settings pane** in the right Auxiliary Pane:
  [AGY Thinking Translator](sidecar://agy-thinking-translator/translator/)
- **Enable, disable, or uninstall** in Antigravity Customizations:
  [AGY Thinking Translator](customization://agy-thinking-translator)

## Prerequisites & Notes

- Requires **Node.js >= 22.4.0** and an authenticated **`agy` CLI** executable (`agy.exe` / `agy`).
- Live injection attaches over Antigravity's `DevToolsActivePort` (`127.0.0.1` CDP). If no target window is detected, ensure Antigravity was launched with remote debugging enabled.
- Disabling or uninstalling the plugin stops the sidecar and cleans up injected DOM elements from active windows automatically.
