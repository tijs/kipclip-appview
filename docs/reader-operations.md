# Reader pilot operations

The app and worker use the same release, environment file and local SQLite
database. Eligibility requires both a valid `COMAIL_SPACE_TYPE` and an exact DID
in `COMAIL_READER_DIDS`. Removing a DID stops new actions and batches. The data
owner retains export and erasure access.

## Controls

In Settings → Test Lab, the reader UI switch controls presentation. Private
ranking starts separately. With an empty sender list it uses only existing
bookmarks under the configured reading-list tag. With senders it also scans
mailbox messages and requires an exact sender match. List-Id or List-Unsubscribe
headers normally identify newsletters. Sill daily and weekly digests with a
matching digest link can also supply private suggestions. These headerless
messages never qualify for public saving. Substack tracking links are decoded
locally when possible and never followed by the worker. A sender header is a
filter, not evidence that an article is safe to publish.

Connect Comail starts a separate grant from Test Lab. Normal login cannot start
it. A previous combined login requires connecting once under the dedicated
client. Recheck verifies the mailbox without starting authorization. Disconnect
removes local access and stops scheduled work. A user can also revoke grants at
their PDS, including any earlier combined grant.

Read opens an untimed rating panel. More and Less send a single read with an
explicit up or down rating. Close, Escape and backdrop dismissal send a neutral
read. Undo cancels before any write. Skip stays neutral and offers six seconds
to undo on bookmarks. Both remove only the configured reading-list tag, deleting
a bookmark when no other tags remain. Private suggestion feedback never changes
a bookmark.

Reader API v3 accepts an optional rating on read only. Only explicit thumbs feed
examples and calibration. Older signals are retained without inferring ratings.
Test Lab compares the model and keyword baseline by ROC AUC using scores
recorded before the first vote per URL. The baseline needs an earlier rating to
learn from. Both up and down votes with paired scores are required. Migration
025 counts discoveries starting with suggestions still present at upgrade.
Previously removed suggestions cannot be reconstructed.

Save for later requires confirmation of the public URL and tag, verifies the PDS
record and consumes the suggestion without adding a rating. It does not enable
automatic saves. Newsletter previews remain private.

After feedback each batch also revisits up to twelve outstanding suggestions,
oldest first, using their stored titles. Refreshing a suggestion cannot publish
it or restore a dismissed item.

## Services

The host has the llama.cpp executable and matching shared libraries plus
Qwen3-1.7B-Q8_0.gguf under `/opt/kipclip-reader`. The unprivileged model service
binds only to loopback, disables request logging and sleeps when idle. Install
the three `deploy/systemd/kipclip-reader*` units in `/etc/systemd/system`,
reload systemd and enable only the timer. Verify with
`systemctl list-timers kipclip-reader.timer`, `systemctl status kipclip-reader`
and `curl -fsS http://127.0.0.1:8093/health` on the host. Stop the timer and
batch service before disabling inference or rolling back to a release without
the worker. The app's action retry loop is independent of model inference.

The timer runs a private shadow batch every 15 minutes after the preceding one
finishes. No enrollment means no model calls or mailbox reads. A batch checks
its lease before writes, rotates through 12 existing bookmarks and reads up to
four mailbox records. An interrupted page resumes using cached scores and its
last committed cursor. Check last successful batch counts in Test Lab. Failures
retain the cursor and mark the service failed. A stale claim expires after 30
minutes. Erasure invalidates the lease and clears pending actions, history and
rankings atomically. It cannot recall a write already sent to the PDS.

## Publication safeguards

The installed service only passes `--shadow`. Public creation requires all of
the following, and is outside this pilot release.

- Explicit account consent, an approved sender, the operator's `--live` mode and
  `READER_PUBLIC_SAVES=enabled`.
- An independently reviewed exact HTTPS article URL in the whitespace-separated
  `READER_VERIFIED_ARTICLES` list. Never populate this from private email.
  Unknown, query-bearing, account and recipient-specific links are ineligible.
- At least 20 scored labels for the model. The shadow cohort must cover at least
  seven days with 20 or more subsequent strong labels, at least half of
  decisions labelled and precision at or above 80%. Exploration is excluded.
- Review held-out performance against the centroid on the same articles with
  `scripts/llm-bench.ts`. Offline numbers cannot substitute for shadow data.

The worker reserves one TID per account and article for recovery. Verify a
public save only by reading the record back from the PDS.
