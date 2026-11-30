# Design tokens: graphite and champagne

One look for the whole site. Colors live in `frontend/src/theme-graphite.css` (tokens and shared classes) and, for the canvas globes, in the palette at the top of `frontend/src/components/PulseGlobe.tsx` (a canvas cannot read CSS variables).

| Role | Value | Used for |
|---|---|---|
| Graphite sky | `#0b0e14`, gradient `#1b2332` → `#10151e` → `#0a0d13` | every dark stage: home hero, Hard and Soft Power heroes, atlases, footer |
| Page, light mode | white, ink `#101216` | inner pages |
| Page, dark mode | `#0c0d10`, raised `#16181d` | inner pages |
| Accent, light mode | graphite `#1b2332` | links, primary buttons, tab marks |
| Champagne | `#d8c08a` (light), `#e6c777` (on dark) | header rule, focus country on globes, buttons on dark stages |
| Data scale | teal `#0f766e` → `#14b8a6` → `#5eead4` → `#c9fff4`; quiet slate `#66728a` | every globe and legend: brighter means more |
| Hard / Soft tint | slate blue `#2c5a7e` / champagne | accents only, never a different sky |

Rules: a new dark surface uses `.stage` (not a new color); a new globe uses the shared palette; do not add raw hex colors to components outside the globe palettes and chart color lists. `tests/design-tokens.test.ts` fails if the old navy values return.
