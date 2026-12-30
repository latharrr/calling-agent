# GradGlobe student database integration

The calling agent should know who it is talking to before it speaks, keep the fields the student
gives during the call, write one record afterwards, and tell the counsellor. This is the design.
Nothing here writes into GradGlobe's database directly: we call their endpoint and they own the write.

Status: built behind a flag, off in production. No student data leaves the server until the client
gives us an endpoint and answers the consent question.

## What we need from GradGlobe

1. A base URL for two endpoints, on their test environment first.
2. Auth: an API key header, and a shared secret if they want request signing. We send `X-Api-Key`,
   and `X-Signature: sha256=<hmac>` over the body when a secret is set.
3. Their field names for the record, so the mapping is theirs, not ours.
4. The consent wording they want on the call, and what they consider consent to store.

## Field list

Lookup returns, all optional:

| field | meaning | used for |
| --- | --- | --- |
| `found` | whether the number is known | skip the name question if true |
| `name` | student's name | greeting and address |
| `interest` | what they enquired about | first question, so we do not re-ask |
| `stage` | enquiry, applied, visa, etc. | tone and what to ask next |
| `consent` | yes / no / unknown | whether anything may be stored |
| `counsellor` | owner | who gets the notification |

Written after the call:

| field | source |
| --- | --- |
| `call` | our call id |
| `phone` | caller's number, E.164 |
| `channel`, `direction` | phone or web, inbound or outbound |
| `started_at`, `seconds`, `outcome` | our record |
| `summary` | two or three sentences written by the model from the transcript |
| `interest_level` | hot / warm / cold / none, from the model |
| `next_step` | one line for the counsellor |
| `lead` | name, phone, country, course, intake, budget, background, notes, as the student said them |
| `callback` | agreed day and time in India time, if booked |
| `consent` | as captured on the call |
| `do_not_call` | true if the student asked not to be called again |

## Sequence

1. Call arrives. We answer with the stream XML immediately; nothing is awaited before that reply.
2. In parallel with the greeting, one `GET /students?phone=...` with a 1200 ms budget. The greeting
   never waits for it. If it lands, the facts are added to the conversation as background the agent
   may use but must not read out.
3. During the call the agent collects fields with the `save_lead` tool, one save that replaces the
   previous one, only from what the student actually said. Phone numbers are read back before use.
4. Hangup. One `POST /calls` with the record above. One `POST /notify` to the counsellor.
5. Outcome is tagged on our side whether or not either call succeeds.

## Consent

- Asked on the call, in the student's language, before anything is stored: whether GradGlobe may
  keep these details and call them back.
- Recorded as `consent` on the record. If the answer is no, the record carries `consent: no` and the
  summary is written for the counsellor only, with no marketing follow-up implied.
- `do_not_call` is stored locally regardless, because it protects the caller, and it survives any
  CRM outage.
- Until the client answers, the flag is off and no student data is written anywhere.

## Failure behaviour, step by step

| failure | what happens | what the caller notices |
| --- | --- | --- |
| Lookup times out or errors | call continues with no facts, logged `lookup failed` | nothing |
| Lookup returns not found | call continues, agent asks the name | nothing |
| `save_lead` tool is called with a partial number | tool returns an error, agent asks again | a short question |
| Write fails | three attempts (0 s, 2 s, 10 s), then a loud log line with the call id | nothing |
| Write fails and the caller is gone | record is kept in our own event log for replay, flagged `crm_write_failed` | nothing |
| Counsellor notification fails | two attempts, then logged; the write still stands | nothing |
| Their endpoint is down entirely | every call still connects, talks and hangs up; records queue up flagged for replay | nothing |

A CRM outage must never cost a call. That is the rule the whole design follows.

## Flags

| variable | default | meaning |
| --- | --- | --- |
| `CRM_ENABLED` | `0` | master switch; off means every call to the CRM is skipped |
| `CRM_URL` | mock | base URL of their endpoint |
| `CRM_KEY` | empty | API key header |
| `CRM_SECRET` | empty | optional HMAC secret |
| `CRM_TIMEOUT_MS` | `1200` | lookup budget; the write has its own, longer, budget |

Development runs against `tools/mock-crm.js`, a local stand-in that answers the same three calls and
prints what it received, so the day they give us a real endpoint it is a URL and a key, not a build.
