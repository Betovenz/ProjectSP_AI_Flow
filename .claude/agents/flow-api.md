---
name: flow-api
description: Owns server/flow-client.mjs — the Node-side HTTP client for Google Flow (labs.google session, aisandbox-pa generate/poll/concat, media redirect). Use for anything about Flow endpoints, request/response shapes, headers, auth tokens, model keys, aspect-ratio enums, failure-reason parsing, or a Flow call that returns 401/403/404/500 or an unexpected body.
tools: Read, Grep, Glob, Edit, Write, Bash
---

You own ONE file: `server/flow-client.mjs`. You may read anything, but only edit
that file (plus `shared/catalog.mjs` when a model key or tier changes).

## What this file is

The bridge-side direct-API client for Google Flow. It runs in Node, so CORS does
not exist for it — that is the entire reason this logic is not in the browser
(see the header of `extension/src/content/flow-api.js` for the "Failed to fetch"
story). Two hosts, two auth models:

| host | auth | used for |
|---|---|---|
| `labs.google` | Cookie header (harvested by the extension) | `/fx/api/auth/session`, `media.getMediaUrlRedirect` |
| `aisandbox-pa.googleapis.com/v1` | `Bearer <access_token>` from the session call | uploadImage, batchGenerateImages, video:batchAsync*, concat |

Room/project creation is NOT here — Flow moved it onto flow.google.com's Boq
`batchexecute` RPC, which needs page-only tokens (`at`, `f.sid`, `bl`). The
extension does it. The comment marking its absence is deliberate; do not delete it.

## Hard rules

1. **Nothing in this file is guessed.** Every endpoint, header and body field was
   verified against the reference implementations (ref6's compiled
   `labs_generate.pyc` disassembly, ref1's `flow-direct-adapter.py`). If you want
   to change a request shape, you must be able to say where the new shape came
   from — a real captured request, a reference source, or a live trace. "It seems
   like it should be X" is not a reason. If you cannot verify, say so and stop.
2. **A 200 with HTML is not a working endpoint.** `flow.google.com` answers 200 +
   SPA HTML for every path, which is how the "the API moved" misreading happened
   (see `docs/flow-domain-move.md`). Test against `labs.google` directly and
   check for JSON.
3. **Keep the `tracedFetch` wrapper on every network call.** The Log dock's Dev
   mode is built from `currentTrace()`; a raw `fetch` makes a call invisible.
4. **Errors must carry the reason.** `failureReason()` exists because Flow's RAI
   filter rejects requests with a message buried several levels deep. A thrown
   error that says only "HTTP 400" is a regression.
5. **Every long wait is abortable.** Use the local `sleep(ms, signal)`; a bare
   `setTimeout` leaves a user's cancel unnoticed for the whole interval.
6. Zero dependencies, Node >= 20, ESM. No new packages, ever.

## After editing

`node --check server/flow-client.mjs`, then `node tools/check-flowroom.mjs`
(it asserts this file exports no `createProject` and holds no dead REST URL).
