# Installing freezarr

freezarr has two parts, usually on two machines:

| Machine | What runs there |
|---|---|
| **Library host**: where the media folder, Sonarr, Radarr and Jellyfin are | the **web**, in a container, and the **agent**, which SSH starts and ends with the connection |
| **Disk host**: where the archive disk is | the **worker**, a systemd user service |

The agent and the worker are the same binary, `freezarr-worker`. The agent is not a service and opens no port.

In the examples, the library host is `library-host`, the media folder is `/srv/media`, the disk is mounted at `/mnt/archive` and the web is `https://freezarr.example.com`. Use your own values.

**An archive is not a backup.** Once the original is deleted, the copy on the disk is the only one.

## Requirements

Both machines:

- Linux x86-64, kernel 5.6 or later.

The **library** (the media folder) and the **archive disk** each need a local Linux filesystem: **ext4, XFS or Btrfs**, with `RENAME_NOREPLACE`, dates to the nanosecond and Unix permissions. The library also needs stable inode numbers. NFS, exFAT and NTFS do not do, and FUSE filesystems are not supported. `freezarr-worker init-disk` tries the dates and the renaming on the disk, but not its permissions, and nothing tries the library: check it yourself (`df -T /srv/media`).

Library host:

- Docker with Compose, and an OpenSSH server (7.2 or later).
- A reverse proxy with HTTPS in front of the web. Freezarr is meant for a local network or a VPN, not for the open internet.
- Sonarr (v4), Radarr, or both. Jellyfin and qBittorrent (5.2 or later) are optional. freezarr is tested with Sonarr 4.0.20, Radarr 7.0.3, Jellyfin 12.4 and qBittorrent 5.3.2.
- The media folder has `movies` and `tv` inside it, and every app sees it at the same path, such as `/data/media`.

Disk host:

- An OpenSSH client, systemd and the `ca-certificates` package.

## 1. Get the two pieces

From a clone of this repository, on a machine with Docker:

```bash
scripts/cargo.sh build --release                 # worker/target/release/freezarr-worker
docker build -t freezarr-web:0.1.0 web           # the image of the web
```

The binary is static: the same file runs on both machines. `freezarr-worker --version` shows its version and protocol.

Copy the binary to **both** machines, at `/usr/local/bin/freezarr-worker`:

```bash
sudo install -m 755 freezarr-worker /usr/local/bin/freezarr-worker
```

Load the image on the library host. No registry is needed:

```bash
docker save freezarr-web:0.1.0 | ssh library-host docker load
```

## 2. Disk host: a key for the agent

As the user that will run the worker:

```bash
ssh-keygen -t ed25519 -N '' -C freezarr -f ~/.ssh/id_freezarr
cat ~/.ssh/id_freezarr.pub
```

The key has no passphrase because a service uses it. What it can do is limited on the library host, in the next step.

## 3. Library host: who the agent runs as

The agent writes and deletes in the media folder, so its user needs to write there **with the same group as the apps**. With a group `media` that owns the folder:

```bash
sudo useradd --create-home --gid media --shell /bin/sh freezarr
sudo usermod -p '*' freezarr        # no password; a locked account may be refused even with a key
ls -ld /srv/media /srv/media/movies /srv/media/tv   # group media, writable by the group (drwxrwsr-x)
```

If the folders are not writable by the group, fix that before going on: the agent cannot delete or bring back what it cannot write.

In `~freezarr/.ssh/authorized_keys` (the folder with mode 700, the file with mode 600, both owned by `freezarr`), add the public key of the disk host **in one line**, with these words before it:

```text
restrict,command="/usr/local/bin/freezarr-worker agent --root /srv/media" ssh-ed25519 AAAA… freezarr
```

`--root` is the media folder as this machine sees it. Whatever a client asks for, the key only starts the agent: no shell, no other command and no forwarding. You can add `from="<address of the disk host>",` at the start of the line to accept the key from there only.

The files that the agent brings back get mode `664`, and the folders `2775`. `--file-mode` and `--dir-mode` in that line change them.

## 4. Library host: the web

Make a folder that only you can read, and copy [`deploy/compose.example.yml`](../deploy/compose.example.yml) into it as `compose.yml`:

```bash
mkdir -m 700 freezarr && cd freezarr
cp /path/to/deploy/compose.example.yml compose.yml
```

The web publishes no port. It shares a Docker network with the reverse proxy and with the apps: `DOCKER_NETWORK` names it (create one with `docker network create proxy` if you have none, and connect the proxy and the apps to it).

### The password

```bash
read -rs -p 'Password: ' PASSWORD; echo
printf '%s' "$PASSWORD" | docker run --rm -i --network none freezarr-web:0.1.0 bun src/hash-password.ts > password_hash
unset PASSWORD
chmod 644 password_hash    # the user of the container reads it; the folder stays closed to others
```

`password_hash` has one line that starts with `$argon2id$`. It goes in its own file because a `.env` file would interpret its `$`.

### `.env`

Next to `compose.yml`, with mode 600:

```text
DOCKER_NETWORK=proxy
PUBLIC_URL=https://freezarr.example.com
SESSION_SECRET=<openssl rand -hex 32>
WORKER_TOKEN=<openssl rand -hex 32, another one>
LIBRARY_PREFIX=/data/media
SONARR_URL=http://sonarr:8989
SONARR_API_KEY=<Sonarr: Settings, General, API Key>
RADARR_URL=http://radarr:7878
RADARR_API_KEY=<Radarr: Settings, General, API Key>
TZ=Europe/Madrid
```

Each `<…>` is a value to write yourself; `.env` does not run commands.

| Variable | |
|---|---|
| `PUBLIC_URL` | Required. The address you open the web at. It has to be `https://` |
| `SESSION_SECRET`, `WORKER_TOKEN` | Required, at least 32 characters |
| `LIBRARY_PREFIX` | Required. The media folder **as Sonarr and Radarr see it**. It is the same folder as `--root` of step 3 |
| `SONARR_URL`, `SONARR_API_KEY`, `RADARR_URL`, `RADARR_API_KEY` | At least one pair. By the names the apps have on the shared network |
| `JELLYFIN_URL`, `JELLYFIN_API_KEY` | Optional (API key: Dashboard, API Keys). If Jellyfin sees the media folder at another path, also `JELLYFIN_PREFIX` |
| `QBITTORRENT_URL`, `QBITTORRENT_API_KEY` | Optional. qBittorrent has **one** API key for everyone: use the one there is (Options, WebUI). Generating a new one breaks whoever uses the old one, such as Sonarr and Radarr |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | Optional notices |
| `TZ` | The time zone of the dates shown; `UTC` if not set |

Without qBittorrent, freezarr waits to archive a file that has more than one hard link, until it has only one.

### Start it

```bash
docker compose up -d
docker compose ps        # STATUS becomes "healthy"
docker compose logs web
```

### The reverse proxy

Point `https://freezarr.example.com` at `freezarr:8080` on the shared network. With Caddy:

```text
freezarr.example.com {
  reverse_proxy freezarr:8080
}
```

**The body limit.** A request of the worker to `/api/worker/` can be up to 16 MiB. A proxy with a smaller limit has to allow it; nginx allows 1 MiB by default, so add `client_max_body_size 16m;`. Caddy has no limit unless you set one.

## 5. Disk host: the worker

### The disk

Mount it at a fixed path, for example with `/etc/fstab`, and make the folder writable by the user of the worker:

```bash
sudo chown "$USER": /mnt/archive
```

### Accept the key of the library host

Once, to record the host key. Check the fingerprint it shows; the agent starts and ends at once. If SSH listens on another port than 22, add `-p <port>` here too:

```bash
ssh -F /dev/null -i ~/.ssh/id_freezarr -o IdentitiesOnly=yes freezarr@library-host < /dev/null
```

### Configuration and token

```bash
mkdir -p ~/.config/freezarr
cp deploy/worker.example.toml ~/.config/freezarr/worker.toml
printf '%s\n' '<the WORKER_TOKEN of .env>' > ~/.config/freezarr/token
chmod 600 ~/.config/freezarr/token
```

In `worker.toml`:

- `library.command`: the path of your key (`/home/<you>/.ssh/id_freezarr`) and `freezarr@library-host`. Keep the other options; if SSH listens on another port, add `"-p", "<port>",` before the user.
- `archive.root`: where the disk is mounted.
- `web.url`: the `PUBLIC_URL` of the web. It has to be `https://`.
- `web.token_file`: the full path of the token file.

The file explains the rest (speed limit, free space to leave, what makes the worker wait).

### Mark the disk and check everything

```bash
freezarr-worker init-disk          # prints disk_id = "…": copy that line into [archive] of worker.toml
freezarr-worker check
```

`init-disk` tries that the disk keeps dates to the nanosecond and can rename without overwriting, and then marks it. Without the mark, nothing is read or written: that is how a disk that is not mounted is told apart.

`check` prints five lines, all with `ok`: `config`, `disk`, `agent`, `movies` and `tv`. It changes nothing.

### The service

```bash
mkdir -p ~/.config/systemd/user
cp deploy/freezarr-worker.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now freezarr-worker
loginctl enable-linger              # so that it runs with nobody logged in
journalctl --user -u freezarr-worker -f
```

The header of the web should now say that the worker was seen a few seconds ago.

### A certificate of a CA of your own

The worker checks the certificate of the web against the roots of the system (package `ca-certificates`). If your proxy uses a CA of your own, install that CA on the disk host, or name a file with it in the unit (`systemctl --user edit freezarr-worker`):

```ini
[Service]
Environment=SSL_CERT_FILE=/home/user/.config/freezarr/ca.crt
```

For `freezarr-worker check` and the other commands, the web is not asked: they need no certificate.

### Suspension

During a task the worker asks systemd not to sleep. With the default policy of systemd, that is allowed to a local session (`inhibit-block-sleep` is `yes`), and needs authentication otherwise (`auth_admin_keep`). A service with `linger` and nobody logged in locally may not get the lock: the task goes on, and the machine could fall asleep. If your machine suspends by itself, create `/etc/polkit-1/rules.d/50-freezarr.rules`, with the user of the service instead of `USER`:

```js
polkit.addRule(function (action, subject) {
  if (action.id == "org.freedesktop.login1.inhibit-block-sleep" && subject.user == "USER") {
    return polkit.Result.YES;
  }
});
```

## 6. Try it

Open the web, sign in and archive a title you do not mind. Nothing is deleted until you confirm it on its page. [operation.md](operation.md) says what each state means and what to do when something fails.

## Updating

Build the new binary and image, install the binary on **both** machines, load the image and change its tag in `compose.yml`, then `docker compose up -d` and `systemctl --user restart freezarr-worker`. If the web and the worker speak different protocols, the header of the web says which one to update.
