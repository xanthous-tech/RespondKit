# Attachments

Each customer can upload multiple files of any type to a private R2 bucket and attach their IDs to a chat message. Messages without text use the client caption "Attached files". Canonical metadata and immutable retry payloads retain file names, types, sizes, and download links. Support runners download files through `GET /v1/agent/threads/:id/attachments/:attachmentId`.

## Deployment

1. Apply all D1 migrations through `0013_simplify_api_and_d1_reads.sql`.
2. Create a private R2 bucket in each environment. Add `"r2_buckets": [{"binding":"ATTACHMENTS","bucket_name":"your-bucket"}]` to that environment in Wrangler.
3. Do not enable public `r2.dev` access or add object expiration or lifecycle rules. This feature does not create retention rules or impose a product file-size cap. R2 multipart and Workers request limits still apply. R2 may clean up unfinished multipart uploads under its platform policy; completed objects are retained.
4. Deploy the API before updated SDKs. Test upload, interrupted retry, customer download, and Agent API download with your own test files.

Uploads are authenticated and installation-scoped. The API validates part lengths, completion, message ownership, and immutable file association. Multipart streaming keeps file bytes out of JSON payloads and avoids whole-file Worker memory buffering. Parts are normally 8 MiB and scale for R2's 10,000-part maximum; very large parts remain subject to the account's Worker request limit.

The bucket stays private. Customer download URLs contain 256-bit random capabilities and remain valid without expiration. Treat them as confidential: anyone given a link can download that file. Downloads always use `Content-Disposition: attachment`, `application/octet-stream`, `nosniff`, and a sandbox CSP, including HTML, SVG, and executable files. No file-type filter or inline active-content renderer is used.

A completed upload is retained if removed from the draft; it is inaccessible through its download URL until associated with a message. Explicit cancellation aborts only an unfinished multipart upload. There is no automatic object deletion.

HTTP flow: authenticated `POST /v1/attachments` with a stable client upload ID and metadata; `PUT /v1/attachments/:id/parts/:part` for binary chunks; `POST /v1/attachments/:id/complete`; send the returned ID in `attachmentIds` with the message. Repeat the same upload ID and file to recover a lost completion response. The API returns links in `message.attachments` and exposes `agentDownloadPath` on `GET /v1/agent/threads/:id`.

## Client import UI

- Web: unrestricted `<input type="file" multiple>` with progress, retry, and removal. No `accept` filter.
- SwiftUI: PhotosPicker for photos and videos and `.fileImporter` with `.item` and multiple selection. Security-scoped resources are copied into temporary storage before the grant ends.
- Android Compose: `PickMultipleVisualMedia` and `OpenMultipleDocuments`. Content URIs are streamed into the app cache before uploading.
- React Native: the SDK's autolinked RespondKitFiles module uses PHPicker and UIDocumentPicker on iOS and system Photo Picker and Open Document intents on Android. Hosts do not need a separate picker dependency.

No camera access is requested and no broad storage or photo permission is added. Native source files are read in bounded chunks. The UI retains failed uploads for retry and disables sending until all remaining attachments finish. File-only messages use "Attached files". Links are visible in optimistic and canonical messages and immutable pending sends retain the same attachment IDs after restart. Upload selections are scoped to the current account and conversation; completed files remain in R2 without expiration. Selecting files does not itself send a chat message.
