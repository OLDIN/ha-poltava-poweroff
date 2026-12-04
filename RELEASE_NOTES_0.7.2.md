# Release 0.7.2

Released: 2026-12-04

## 🐛 Bug Fixes

- The card could show "Configuration error" for up to a month when the dashboard was opened while Home Assistant was restarting. It was served under `/local/`, where Home Assistant lets browsers and proxies (e.g. Cloudflare) cache a "not found" answer for 31 days. The card and its fonts are now served from `/poltava_poweroff_static/`.

## 🔄 Update Instructions

1. Update via HACS
2. Restart Home Assistant
3. Reload the dashboard

The dashboard resource is moved to the new path automatically. If your resources are in YAML mode, change the path yourself (the old one still works).
