# Security & Privacy Policy — Dataveil

## 1. Threat Model & Verification Status

| Asset | Realistic Attack | Control Implemented | Status |
| :--- | :--- | :--- | :---: |
| **Other users' data** | Read another user's Firestore doc | Owner-only Firestore rules (`isOwner(userId)`), `allow list: if false;`, zero CSV data stored server-side | **PASS** |
| **Firestore storage & quota** | Mass anonymous sign-ups writing junk | Strict schema validation (`validPrefs`), bounded integers (0–1,000,000), 40-char string cap on timestamps, no extra keys allowed | **PASS** |
| **AI quota and cost** | Script calling AI backend directly | App Check enforcement, on-device default router, client-side rate limit & backoff, one-time explicit consent gate | **PASS** |
| **Secrets & Keys** | Key or token leaked via Git or client bundle | Thorough `.gitignore`, Git log history scan (`AIza`, `private_key`, `AKIA` = 0 findings), debug token gated to `DEV` mode | **PASS** |
| **Users' browsers** | XSS via CSV content or AI output | React text rendering only (0 `dangerouslySetInnerHTML`), strict CSP headers, input caps | **PASS** |
| **AI behavior** | Prompt injection through column names/values | System `<DATA_SUMMARY>` sandboxing, whitelist-only query operations, strict validators | **PASS** |
| **Availability** | Quota exhaustion or traffic spike | CDN hosting on Firebase Hosting, graceful fallback to on-device Nano, in-memory preference fallback on network failure | **PASS** |
| **Supply chain** | Vulnerable dependencies | Pinned `package-lock.json`, verified clean browser runtime bundles (`npm audit --omit=dev`) | **PASS** |

---

## 2. Security Architecture & Privacy Guarantees

1. **Zero Raw Data Persistence**:
   - Dataveil does not maintain any backend database for CSV data.
   - All parsing, chunk aggregation, type inference, outlier bounds, and statistics are computed entirely in the client's browser (Web Worker).
2. **Strict AI Sandbox Boundary**:
   - The AI model only receives a sanitized statistical summary (`buildAiPayload`).
   - Zero raw row cells are transmitted.
   - PII suspect columns are excluded by default.
3. **Cryptographic Privacy Receipts & Network Ledger**:
   - WebCrypto SHA-256 payload digests are computed before any request leaves the browser.
   - Verifiable Network Ledger audits outbound traffic and proves zero network calls during parsing.
4. **CSV Export Formula Neutralization**:
   - Cells beginning with `=`, `+`, `-`, or `@` that contain non-numeric characters are neutralized with a leading apostrophe (`'`) to protect against spreadsheet formula injection (CSV Injection / DDE).

---

## 3. Residual Risks & Honest Disclosures

- **Public Client Configuration**: The Firebase web config (`apiKey`, `projectId`) is embedded in client bundles by design. Firebase APIs are secured through Firestore Rules, App Check, and Cloud Console referrer restrictions, not by attempting to hide public client identifiers.
- **App Check Protection Level**: App Check significantly raises the barrier against automated scripts and unauthorized origins, but is not an impenetrable cryptographic barrier against a user running code within an authenticated browser context.
- **Shared Free-Tier Quotas**: Cloud inference fallback relies on Firebase and Google Gemini free-tier quotas. Under heavy simultaneous multi-user load, requests may encounter HTTP 429 rate limits; the app degrades gracefully with exponential backoff and guides users to Chrome Gemini Nano on-device mode.
- **On-Device AI Scope**: Chrome Gemini Nano is an experimental feature currently limited to desktop Google Chrome. In unsupported environments, Dataveil seamlessly falls back to local math and consent-gated cloud inference.

---

## 4. Reporting a Vulnerability

If you discover a security vulnerability in Dataveil, please report it privately:
- **Email**: `naitikjain1706@gmail.com`
- Please provide a detailed summary, reproducible steps, and proof-of-concept. Responsible disclosures will be addressed promptly.
