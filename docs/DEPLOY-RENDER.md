# Deploying to Render

This puts the app on a Render web service, built from the `Dockerfile`, with a persistent disk for documents and
users. Everything below can be done from a phone: a `git push` from Termux and the Render dashboard.

**Status:** the Dockerfile, entry point and `render.yaml` were checked piece by piece (the entry point, the first-admin
script and a simulated Render first start were run; the tests pass) but the **image itself has never been built**,
because Docker could not run where this was edited. The first Render build is the real test. If it fails, the build
log says which line; send it to me.

## Why these choices (read this once)

- **Paid plan with a disk.** Render's free web service has no persistent disk (files vanish on every restart and after
  15 idle minutes), no shell, and takes about a minute to wake up. Documents and users are files, so free would lose
  everything. A disk needs a paid service.
- **One instance.** A service with a disk cannot be scaled past one instance, and the app is built for one (the document
  list and sign-in sessions live in memory). Do not change `numInstances`.
- **Docker, not the Node runtime.** The app needs `poppler`, `tesseract` and `imagemagick`. Only a Dockerfile can install them.
- **Plan size.** `render.yaml` asks for `1c-2g` ($25/month). Measured on a local copy: PDFs and small photos peak near
  340 MB of memory, a 12 MP phone photo near 390 MB, a 39 MP photo near 670 MB (almost all ImageMagick). The $7 plan has
  512 MB: fine for PDFs and ordinary photos, but a large photo can get the process killed. After the demo, if you only
  read PDFs, you can switch `plan:` to `0.5c-512mb` and redeploy; the disk and its data stay. Render's CPU is shared and
  will be slower than the machine this was measured on: a 12 MP photo took 22 seconds there.
- **No automatic deploys.** Every deploy restarts the service (a few seconds down, everyone signed out). Deploy by hand,
  never during a demo.
- **Frankfurt region.** The nearest Render region to Kampala. It cannot be changed after the service exists.

## Steps

1. **Put these files in the GitHub repo and push.** `render.yaml` and `Dockerfile` must be at the top level of the
   repo, next to `package.json`. If your repo holds the project inside a folder, add `rootDir: <folder>` under the
   service in `render.yaml`, and move `render.yaml` to the repo's top level.
2. **Render dashboard:** New → **Blueprint** → pick the GitHub repo and branch. Render reads `render.yaml` and shows one
   web service and one disk. It asks for two values:
   - `ADMIN_EMAIL`: the email you will sign in with.
   - `ADMIN_PASSWORD`: at least 10 characters, and it must not contain the part of the email before the `@`.
   Then **Apply**. Render asks for a payment method because the service is paid.
3. **Wait for the first build.** It installs tesseract, poppler and ImageMagick, so expect several minutes. Open the
   service's **Logs**. A good start looks like:

       bootstrap-admin: created the first admin, you@example.com.
       {"level":"info","message":"recovery", ...}
       {"level":"info","message":"listening","host":"0.0.0.0","port":10000,"mode":"sign-in required"}

4. **Check it.** Open `https://<your-service>.onrender.com/healthz`. It must say `{"status":"ok", ...}`. Then open the
   address itself and sign in with the email and password from step 2.
5. **Remove `ADMIN_PASSWORD`.** Service → **Environment** → delete `ADMIN_PASSWORD` (and save, which restarts it). The
   admin lives on the disk now; the variable is not needed again, and it only ever works while there are no users.
6. **Upload a sample from `demo/documents/`** and take it through review, approve, and CSV export before anyone else
   sees the address.

## Adding more people

There is no screen for it yet. Use the service's **Shell** tab and run, through the entry point (it keeps the users
file owned by the app, which matters):

    sh scripts/docker-entrypoint.sh node scripts/users.js add person@example.com approver

It asks for the password at a hidden prompt. Roles: `reviewer`, `approver`, `admin`. Other commands: `list`,
`reset-password`, `disable`. Do not run `node scripts/users.js` directly in the Shell: if the shell is root, the new
users file would be unreadable by the app. If the hidden prompt does not work in the web shell, put the password in
for that one command with `NEW_PASSWORD='...' sh scripts/docker-entrypoint.sh node scripts/users.js add ...`.

## If something goes wrong

| What you see | Likely cause | What to do |
|---|---|---|
| Build fails | A line in the Dockerfile (never built before) | Send me the last 30 lines of the build log |
| `bootstrap-admin: There are no users yet. Set ADMIN_EMAIL and ADMIN_PASSWORD` | The variables were left empty, or the disk is not mounted at `/data` | Check Environment, and that the disk's mount path is `/data` |
| `bootstrap-admin: The password must ...` | Password under 10 characters, or it contains the email name | Edit `ADMIN_PASSWORD`, redeploy |
| Log says `WARNING the app user cannot write to /data, so the app will run as root` | Render did not allow changing the disk's owner | It still works. Tell me, so it can be tightened |
| `/healthz` says `storage unavailable` | The disk is missing or not writable | Check the Disk page |
| Service restarts during a photo, log ends abruptly | Out of memory (large photo on a small plan) | Use the `1c-2g` plan, or send PDFs |
| Photos are slow | Shared CPU. Tesseract may also be starting too many threads for the CPU share | Try adding the environment variable `OMP_THREAD_LIMIT=1` and compare; not tested here |
| Everyone is signed out | Any restart or deploy does this by design (sessions are in memory) | Sign in again |

## Backups

Render takes an automatic snapshot of the disk every 24 hours and keeps it for seven days; restore it from the
service's **Disk** page (whole disk only, and changes since the snapshot are lost). That is the safety net for the demo.
The app's own `node scripts/backup.js` also works in the Shell, but the app's folder is read-only for the app user:
write the archive to `/tmp` or give it a path under `/data` that you then move off the disk (for example with `scp`
after setting up SSH for the service). A backup that stays on the same disk does not protect against losing the disk.

## When the client is real

This is still the pilot build described in the README (built-in accounts, one disk, no malware scan, no encryption at
rest). If the GitHub repo is public, keep it free of secrets (`render.yaml` has none; the two admin values live only in
Render) and make it private before real client documents go near this. Real documents belong on the disk, never in git.
