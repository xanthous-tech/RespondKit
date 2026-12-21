# Thread email with Cloudflare Email Service

Customers can receive delayed follow-up emails for unread replies and reply by email into the same RespondKit thread.

## Configuration and deployment

Apply all D1 migrations through `0013_simplify_api_and_d1_reads.sql` before deploying the API.

Add these bindings and variables to the **target Wrangler environment**, preserving its existing variables:

```json
{
  "send_email": [{ "name": "EMAIL" }],
  "r2_buckets": [{ "binding": "ATTACHMENTS", "bucket_name": "your-private-bucket" }],
  "vars": { "PUBLIC_API_URL": "https://api.example.com" },
  "triggers": { "crons": ["* * * * *"] }
}
```

`PUBLIC_API_URL` is the HTTPS API origin used for file downloads when no HTTP request exists. The bucket is private; do not enable public R2 access or add completed-object lifecycle expiration. The same bucket serves client uploads and email originals and files.

Onboard the From domain in Cloudflare Email Service and enable Email Sending for arbitrary customer recipients. The legacy verified-destination-only binding is insufficient. Enable Email Routing on the reply domain and route its catch-all to this Worker, preserving unrelated exact-address routes. The receiver handles only known `reply+<token>@<replyDomain>` addresses; unrelated mail is rejected.

Configure each inbox in the topology file and apply with `config:apply`:

```json
{
  "email": {
    "from": "support@example.com",
    "name": "Example Support",
    "replyDomain": "replies.example.com",
    "unreadDelaySeconds": 600
  }
}
```

Removing `email` pauses customer delivery and disables inbound routing. Existing rows containing a legacy `operator` property inside `inbox.email_config` are tolerated and ignored during validation.

## Customer follow-up and cancellation

The default delay is 600 seconds from publication. With the minute cron, normal delivery is at ten to eleven minutes; outages or backlog can extend it. Deadlines are snapshotted and never reset by enqueue retries. Only overdue unread replies are batched, in transcript order; newer messages keep their deadlines. Customer follow-ups contain the customer-visible text and file download links.

Each read acknowledgement atomically cancels pending emails through a D1 trigger. Dispatch rechecks reads, message availability, and current customer address immediately before provider handoff. Mail already accepted by the provider cannot be recalled. Changing the customer's contact suppresses mail to the old address and disables replies using the old contact's route.

## Customer email replies, HTML, originals, and files

`postal-mime` parses the canonical first-stored MIME. R2 retains the original `.eml` bytes, decoded `.html`, and every attachment and inline-image part. HTML-only mail gets a plain visible-text preview, with entities decoded and script and style content excluded. Plain-text alternatives are preferred. Quoted text is retained. Previews longer than 6,000 characters are marked as truncated; the complete original remains in R2.

Customer replies write directly to D1 in one atomic batch (`message`, `customer_transcript_entry`, and `thread` timestamps) and appear immediately in both customer chat and the Agent API.

Download routes force `Content-Disposition: attachment`, `application/octet-stream`, `nosniff`, a sandbox CSP, and `no-store`; they never serve active HTML inline on the API origin.

There is no product attachment size limit or expiration. Email delivery still has provider limits (currently 25 MiB inbound and 5 MiB outbound to arbitrary recipients). Link-based files avoid outbound MIME attachment limits. Larger files can use the existing [client upload flow](attachments.md). Download links are capabilities: anyone with a link can access the object.

## Deduplication and recovery

Inbound mail requires a valid `reply+<token>` route, current inbox settings, matching sender, an open thread, and a `Message-ID` header. Automated or list mail, unknown routes, wrong senders, and closed threads are rejected with an SMTP reason. Raw MIME is stored before parsing. Duplicate `Message-ID` deliveries on a route converge idempotently to the first stored message, archive, and attachment IDs, including under concurrent deliveries.

`email_delivery` tracks customer sends. Concurrent cron runs claim pending rows atomically. `sent` means provider acceptance, not inbox receipt or reading. A thrown provider call or `sending` row older than ten minutes becomes `unknown`, without automatic resending. Inspect Cloudflare Email Service logs and the stored provider ID before resetting a confirmed-unsent row to `pending`.

## Validation and rollout

Run `pnpm --filter @respondkit/api exec vp test run --config vitest.config.ts src/email.test.ts`. Tests exercise customer follow-up scheduling, read cancellation, duplicate and concurrent inbound mail, binary files, HTML archives and download headers, preview truncation, provider ambiguity, and legacy `email_config` compatibility.

References: [Routing Workers API](https://developers.cloudflare.com/email-routing/email-workers/runtime-api/), [Sending Workers API](https://developers.cloudflare.com/email-service/api/send-emails/workers-api/), [headers](https://developers.cloudflare.com/email-service/reference/headers/), [limits](https://developers.cloudflare.com/email-service/platform/limits/), [routing authentication](https://developers.cloudflare.com/email-service/reference/postmaster/).

## Collecting contact addresses

React, React Native, SwiftUI, and Compose prompt when no address was supplied by the host or restored from the server. Authenticated `POST /v1/client/contact` accepts `{email, threadId?}`; `GET /v1/client/contact` restores the contact. The optional thread is ownership-checked. Contact changes never verify an account or create messages. Customers can chat without completing the prompt.
