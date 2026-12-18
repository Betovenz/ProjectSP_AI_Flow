# GenClip Studio (ProjectSP_AI_Flow)

Electron desktop application and Chrome extension for batch-producing product review videos via Google Flow (prompt setup → image & video generation → scene stitching → local export).

## Architecture

```
Electron ─┬─ Node Bridge ─┬─ flow-client → labs.google / aisandbox-pa.googleapis.com
          │               │
          └─ Web UI       └─ GenClip Extension → shopee.co.th / flow.google.com
```

The bridge delegates browser actions to the **GenClip** Chrome extension inside authenticated tabs (providing HttpOnly session cookies and `grecaptcha.enterprise` tokens where required).

## Getting Started

1. Install dependencies:

```bash
npm install
```

2. Load the unpacked Chrome extension from `extension/` in Chrome.
3. Start the desktop application or local server via `npm start`.
