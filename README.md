# StudioCheck

Lightweight, **100% client-side** visual attendance checker hosted as static assets on **Cloudflare Workers**. No external APIs or API keys required.

## How it works

1. **Photo enhancement (`preprocessPhoto`)**: Resizes large phone photos to a `2048px` max dimension, applies a 1st–99th percentile contrast stretch and a mild 3×3 unsharp-mask pass to handle dark-blue boards and ceiling-light glare.
2. **Column-band digit scan (`findTargetIdBox`)**: Splits the board into 4 overlapping vertical strips, upscales 2×, and runs in-browser `Tesseract.js` (`0123456789` whitelist) to locate the exact `(cx, cy)` of your ID.
3. **Color-based studio segmentation (`segmentStudioColumn`)**: Walks up and down from `(cx, cy)` using the 75th-percentile row background color to find the dark blue/red studio header above you, the next studio header (or column end) below you, and each row in between—giving the exact headcount and your 1-based position.
4. **Header & roster OCR (`readStudioHeaderName`, `readStudioIds`)**: Inverts the white-on-dark studio header cell, upscales 3×, reads the studio name, and highlights both your ID and studio header on the preview image.

## Quick Start (Cloudflare Workers)

```bash
npm install
npm run dev      # Local preview
npm run deploy   # Deploy static site to Cloudflare Workers
```
