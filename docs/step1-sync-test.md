# Step 1: test free sync to R2 (Remotely Save)

Goal: confirm that a vault synced by the free Remotely Save plugin into R2 can be
edited server-side (as the MCP Worker will) and that devices pick it up correctly.

## What the plugin's code tells us

Read from `remotely-save/remotely-save` (`src/fsS3.ts`, `pro/src/sync.ts`):

- **Files are stored as plain objects**, one per note, at `<prefix><vault path>`,
  when encryption is off. Folders are zero-byte keys ending in `/`.
- **Change detection on the remote side uses `LastModified` + size**, compared with
  the plugin's local record of the last sync. "Accurate mtime" mode is off by
  default; when on, it reads `x-amz-meta-mtime` (seconds). So **any R2 PUT is seen as
  a remote change**, and our writes set `mtime` metadata too so both modes agree.
- **Deletes**: a key that disappears from R2 while the local copy is unchanged is
  deleted locally on the next sync. Device-side deletes are mirrored to R2.
- **Conflicts (free version)**: if both sides changed since the last sync, it keeps
  the *newer* (or *larger*, by setting) file and **the other version is lost**. No
  conflict copy. Smart merge is PRO only. The Worker will mitigate this by saving a
  copy to `.history/` before every write (plan step 3).
- It skips files/folders starting with `.` or `_`, and keeps a
  `_remotely-save-metadata-on-remote.json/.bin` file in the bucket. The Worker must
  ignore those keys and must not touch them.
- Sync only runs while Obsidian is open (on a timer, on save, or manually).

## Setup (you)

1. In the Cloudflare dashboard, open **R2** and enable it (free tier: 10 GB,
   1M writes and 10M reads a month; Cloudflare may ask for a card).
2. Create a bucket, e.g. `obsidian-vault`.
3. R2 > **Manage API tokens** > create a token with **Object Read & Write**, limited
   to that bucket. Keep the Access Key ID, Secret, and the S3 endpoint
   (`https://<account-id>.r2.cloudflarestorage.com`).
4. In Obsidian on each device: install **Remotely Save** (community plugins), choose
   **S3 or compatible**, enter endpoint, region `auto` (or `us-east-1`), bucket,
   keys. Turn **Bypass CORS** on. Leave **encryption password empty**. Set
   auto-sync every 1 min and sync on save. Conflict action: keep newer.
   Tip: start with a copy of your vault or a test vault.

## Tests

Run from the repo with the same credentials:

```sh
npm install
export R2_ACCOUNT_ID=... R2_ACCESS_KEY_ID=... R2_SECRET_ACCESS_KEY=... R2_BUCKET=obsidian-vault
npm run r2 -- ls
```

| # | Do | Expect |
|---|----|--------|
| 1 | Sync once from your main device, then `npm run r2 -- ls` | Every note listed as plain `.md` keys |
| 2 | `npm run r2 -- append "Inbox.md" "added by worker"` then wait for a device sync | Line appears on all devices |
| 3 | `npm run r2 -- put "Agent/New.md" "hello"` | New note and folder appear on devices |
| 4 | `npm run r2 -- rm "Agent/New.md"` | Note disappears on devices |
| 5 | Edit a note on your phone **offline**, `append` to the same note in R2, then bring phone online | One version wins (newer). Note which one. This is the data-loss case |
| 6 | Edit on two devices between syncs | Same as 5, device vs device |

Write down anything surprising, especially in 5 and 6. If losing one side is
unacceptable, that is the signal for plan step 4 (our own plugin).
