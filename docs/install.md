# Installing freezarr

freezarr has two parts, usually on two machines:

| Machine | What runs there |
|---|---|
| **Library host**: where the media folder, Sonarr, Radarr and Jellyfin are | the **web**, in a container, and the **agent**, which SSH starts and ends with the connection |
| **Disk host**: where the archive disk is | the **worker**, a systemd user service |

The agent and the worker are the same binary, `freezarr-worker`. The agent is not a service and opens no port.

In the examples, the library host is `library-host`, the media folder is `/srv/media`, the disk is mounted at `/mnt/archive` and the web is `https://freezarr.example.com`. Use your own values. Where there is no `sudo`, run those commands as root without that word.

**An archive is not a backup.** Once the original is deleted, the copy on the disk is the only one.

## Requirements

Both machines:

- Linux x86-64, kernel 5.6 or later.

The **library** (the media folder) and the **archive disk** each need a local Linux filesystem: **ext4, XFS or Btrfs**, with `RENAME_NOREPLACE`, dates to the nanosecond and Unix permissions. The library also needs stable inode numbers. NFS, exFAT and NTFS do not do, and FUSE filesystems are not supported. `freezarr-worker init-disk` tries the dates and the renaming on the disk, but not its permissions, and nothing tries the library: check it yourself (`df -T /srv/media`).

Library host:

- Docker with Compose, and an OpenSSH server (7.2 or later).
- A reverse proxy with HTTPS in front of the web. Freezarr is meant for a local network or a VPN, not for the open internet.
- Sonarr (v4), Radarr, or both. Jellyfin and qBittorrent (5.2 or later) are optional. freezarr is tested with Sonarr 4.0.20, Radarr 7.0.3, Jellyfin 12.4 and qBittorrent 5.3.2.
- The media folder has `movies` and `tv` inside it. Sonarr and Radarr see it at the same path, such as `/data/media`; Jellyfin may see it at another one (`JELLYFIN_PREFIX`).

Disk host:

- An OpenSSH client, systemd and the `ca-certificates` package.

## 1. Get the two pieces

The binary comes from a [release](https://github.com/jadfreex/freezarr/releases), and the image of the web from `ghcr.io`: Docker downloads it the first time step 4 uses it. Only linux/amd64 is built. To build both yourself instead, see [Building from source](#building-from-source).

In an empty folder, download the binary and its SHA-256, and check them:

```bash
curl -fsSLO https://github.com/jadfreex/freezarr/releases/download/v0.1.1/freezarr-worker-x86_64-linux
curl -fsSLO https://github.com/jadfreex/freezarr/releases/download/v0.1.1/freezarr-worker-x86_64-linux.sha256
LC_ALL=C sha256sum -c freezarr-worker-x86_64-linux.sha256   # freezarr-worker-x86_64-linux: OK
mv freezarr-worker-x86_64-linux freezarr-worker
chmod +x freezarr-worker
```

Do not go on if it does not say `OK`. Then take the `deploy` folder from the source of **the same version**, in the same folder:

```bash
curl -fsSL https://github.com/jadfreex/freezarr/archive/refs/tags/v0.1.1.tar.gz | tar -xz --strip-components=1 freezarr-0.1.1/deploy
```

The binary is static: the same file runs on both machines. Copy it to **both**, at `/usr/local/bin/freezarr-worker`:

```bash
sudo install -m 755 freezarr-worker /usr/local/bin/freezarr-worker
freezarr-worker --version                          # its version and protocol
```

Copy the `deploy` folder to **both** machines too: the library host needs `compose.example.yml`, and the disk host `worker.example.toml` and `freezarr-worker.service`. The `cp deploy/…` commands of steps 4 and 5 are run from the folder that holds `deploy`.

### Building from source

From a clone of this repository, on a machine with Docker:

```bash
scripts/cargo.sh build --release                   # worker/target/release/freezarr-worker
docker build -t ghcr.io/jadfreex/freezarr-web:0.1.1 web
```

Install that binary on both machines as above, take `deploy` from the same clone, and load the image on the library host. No registry is needed, and Compose uses the image that is there:

```bash
docker save ghcr.io/jadfreex/freezarr-web:0.1.1 | ssh library-host docker load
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
sudo useradd --create-home --gid media --shell /bin/sh -p '*' freezarr   # -p '*': no password, but not locked
ls -ld /srv/media /srv/media/movies /srv/media/tv   # group media, writable by the group (drwxrwsr-x)
```

Without `useradd` (BusyBox, as in Alpine), the first line is these two, as root. An account left locked may be refused even with a key:

```bash
adduser -D -s /bin/sh -G media freezarr
echo 'freezarr:*' | chpasswd -e
```

If the folders are not writable by the group, fix that before going on: the agent cannot delete or bring back what it cannot write.

Give it the public key of the disk host, with these words before it, **all in one line**. Replace `ssh-ed25519 AAAA… freezarr` with the line that `cat ~/.ssh/id_freezarr.pub` showed in step 2, and `/srv/media` with your media folder:

```bash
sudo install -d -m 700 -o freezarr -g media /home/freezarr/.ssh
printf '%s %s\n' 'restrict,command="/usr/local/bin/freezarr-worker agent --root /srv/media"' \
  'ssh-ed25519 AAAA… freezarr' | sudo tee /home/freezarr/.ssh/authorized_keys > /dev/null
sudo chown freezarr:media /home/freezarr/.ssh/authorized_keys
sudo chmod 600 /home/freezarr/.ssh/authorized_keys
```

Optionally, so that the agent gives way to the apps, put `nice` and `ionice` before the command, inside the same quotes: `command="nice -n 19 ionice -c 3 /usr/local/bin/freezarr-worker agent --root /srv/media"`. Whether `ionice` makes a difference depends on the I/O scheduler of the disk.

`--root` is the media folder as this machine sees it. Whatever a client asks for, the key only starts the agent: no shell, no other command and no forwarding. You can add `from="<address of the disk host>",` at the start of the line to accept the key from there only.

The files that the agent brings back get mode `664`, and the folders `2775`. `--file-mode` and `--dir-mode` in that line change them.

## 4. Library host: the web

The web lives in a folder of your choice that only you can read; here, `~/freezarr-web` (not inside a clone of this repository). Copy [`deploy/compose.example.yml`](../deploy/compose.example.yml) into it as `compose.yml`. Every `docker compose` command is run from that folder:

```bash
mkdir -m 700 ~/freezarr-web
cp deploy/compose.example.yml ~/freezarr-web/compose.yml
cd ~/freezarr-web
```

The web publishes no port. It shares a Docker network with the reverse proxy and with the apps: `DOCKER_NETWORK` names it (create one with `docker network create proxy` if you have none, and connect the proxy and the apps to it).

### The password

Choose the password you will sign in to the web with. Only its hash is kept. In bash, at a terminal:

```bash
read -rs -p 'Password: ' PASSWORD; echo
printf '%s' "$PASSWORD" | docker run --rm -i --network none ghcr.io/jadfreex/freezarr-web:0.1.1 bun src/hash-password.ts > password_hash
unset PASSWORD
```

Without a terminal, or in another shell, write the password to a file and give it as the input instead; then delete the file. One line break at the end of the file, such as the one an editor or `echo` adds, is not part of the password, so there is nothing to strip. Anything else in the file is part of it, spaces and further lines included:

```bash
docker run --rm -i --network none ghcr.io/jadfreex/freezarr-web:0.1.1 bun src/hash-password.ts < password.txt > password_hash
rm password.txt
```

Either way, then:

```bash
chmod 644 password_hash    # the user of the container reads it; the folder stays closed to others
```

`password_hash` has one line that starts with `$argon2id$`. It goes in its own file because a `.env` file would interpret its `$`. The command also prints advice about `PASSWORD_HASH` and `PASSWORD_HASH_FILE`: `compose.yml` already does that, so there is nothing else to do.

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

Each `<…>` is a value to write yourself; `.env` does not run commands. Run `openssl` on any machine that has it.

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
docker compose logs freezarr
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

Mount it at a fixed path, for example with `/etc/fstab`, and **check that it is mounted before going on**:

```bash
findmnt /mnt/archive          # one line, with the archive disk as SOURCE
```

If it prints nothing, no disk is mounted there (if the archive is a folder inside the disk, `findmnt --target` with that folder shows the disk it is on: it has to be the archive disk). Nothing else tells: `init-disk` would mark the empty folder of the system disk, the copies would go there, the originals would be deleted, and mounting the disk later would hide them.

Then make the folder writable by the user that runs the worker, written instead of `USER`:

```bash
sudo chown USER: /mnt/archive
```

### Record the key of the library host

The worker only talks to a host whose key it already knows. **On the library host**, show the fingerprint of its key:

```bash
ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub
```

That is where OpenSSH keeps it. If a `HostKey` line of `/etc/ssh/sshd_config` names another ed25519 key, use the `.pub` next to that file.

On the disk host, ask for the key, compare the fingerprint with that one, and only if they are the same, keep it. `-p` is the port of SSH:

```bash
ssh-keyscan -t ed25519 -p 22 library-host > library-host.key
ssh-keygen -lf library-host.key
```

**Stop and compare** the fingerprint with the one of the library host. Only if it is the same:

```bash
grep -v '^#' library-host.key >> ~/.ssh/known_hosts
rm library-host.key
```

### Configuration and token

The `cp deploy/…` commands of this step are run from the folder that holds `deploy` (if this is also the library host, step 4 left you in another one).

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

`check` shows the free space and does not compare it with `min_free_gib`, so it says `ok` with less free than that. `min_free_gib` is what must **stay** free: a copy needs the size of what is archived plus `min_free_gib` of `[archive]`, and coming back needs the size plus `min_free_gib` of `[library_limits]` in the library. Without it, the job waits with "There is not enough free space".

Set them by what `check` shows:

| `check` shows free | Set |
|---|---|
| `disk`: 100 GB or more | `min_free_gib = 20` in `[archive]`, as in the example |
| `disk`: less than 100 GB | `min_free_gib = 1` in `[archive]` |
| `movies`: 100 GB or more | `min_free_gib = 10` in `[library_limits]`, as in the example |
| `movies`: less than 100 GB | `min_free_gib = 1` in `[library_limits]` |

### A certificate of a CA of your own

Skip this if the certificate of the web is from a public CA. The worker checks it against the roots of the system (package `ca-certificates`). If your proxy uses a CA of your own, either install that CA on the disk host, or do this with the file of its root certificate, here `ca.crt` (with `tls internal` of Caddy, `/data/caddy/pki/authorities/local/root.crt` in its container):

```bash
cp ca.crt ~/.config/freezarr/ca.crt
mkdir -p ~/.config/systemd/user/freezarr-worker.service.d
printf '[Service]\nEnvironment=SSL_CERT_FILE=%%h/.config/freezarr/ca.crt\n' \
  > ~/.config/systemd/user/freezarr-worker.service.d/ca.conf
```

`freezarr-worker check` does not ask the web, so it needs no certificate and does not try it.

### The service

```bash
mkdir -p ~/.config/systemd/user
cp deploy/freezarr-worker.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now freezarr-worker
loginctl enable-linger              # so that it runs with nobody logged in
journalctl --user -u freezarr-worker -n 20   # its last lines; -f follows them
```

The header of the web should now say that the worker was seen a few seconds ago.

### Suspension

During a task the worker asks systemd not to sleep. With the default policy of systemd, that is allowed to a local session (`inhibit-block-sleep` is `yes`), and needs authentication otherwise (`auth_admin_keep`). A service with `linger` and nobody logged in locally may not get the lock: the task goes on, and the machine could fall asleep. If your machine suspends by itself, create `/etc/polkit-1/rules.d/50-freezarr.rules`, with the user of the service instead of `USER`:

```js
polkit.addRule(function (action, subject) {
  if (action.id == "org.freedesktop.login1.inhibit-block-sleep" && subject.user == "USER") {
    return polkit.Result.YES;
  }
});
```

Tried on Fedora with systemd 262: without the rule the lock was refused, as it needed authentication; with the rule it was granted.

## 6. Try it

Open the web, sign in and archive a title you do not mind. Nothing is deleted until you confirm it on its page. [operation.md](operation.md) says what each state means and what to do when something fails.

## Updating

Update both parts to the same version. If the web and the worker speak different protocols, the header of the web says which one to update.

- **From a release:** download the new binary and check it as in step 1, install it on **both** machines, change the tag of the image in `compose.yml`, then `docker compose up -d`, which downloads it.
- **From source:** build the new binary and image, install the binary on **both** machines, load the image with `docker save | docker load` and change its tag in `compose.yml`, then `docker compose up -d`.

**From the first version**, which was only built from source, the image has another name. In `compose.yml`, replace the whole value of `image:`, not only its tag, with `ghcr.io/jadfreex/freezarr-web:0.1.1`, and remove the line `pull_policy: never` and the comment above it.

In both cases, then `systemctl --user restart freezarr-worker` on the disk host.
