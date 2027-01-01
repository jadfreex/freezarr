# Freezarr

Archive movies and seasons from an *arr stack (Sonarr, Radarr, Jellyfin) to an external disk, and bring them back.

**Status: version 0.1.1.** The worker is a static binary in the [releases](https://github.com/jadfreex/freezarr/releases), and the web is the image [`ghcr.io/jadfreex/freezarr-web:0.1.1`](https://github.com/jadfreex/freezarr/pkgs/container/freezarr-web). Only linux/amd64 (x86-64) is built.

**An archive is not a backup.** Once the original is deleted, the copy on the archive disk is the only one.

A web, in a container on the machine of the library, asks for your confirmation before anything is deleted. A worker on the machine of the archive disk copies, verifies every file by its SHA-256 read from the disk, and reaches the library over SSH with a key that can only start the agent.

## Limits

- **One copy**, on one disk.
- **Series that are still airing:** new episodes of an archived season are not downloaded.
- **Seerr** lets someone ask again for what was archived: it is monitored again and may be downloaded once more.
- **Jellyfin** keeps what was watched, but its *Cleanup User Data* task deletes what was removed more than 90 days ago.

## Documentation

- [Installing](docs/install.md)
- [Operating](docs/operation.md): states, failures and the commands
- [Protocols](docs/protocol.md)

## Development

Rust is not needed on the host: `scripts/cargo.sh` runs `cargo` in a container, so Docker is required. The web side needs Bun 1.5. `scripts/check.sh` runs every check.

The web is configured with environment variables only, and each secret may instead come from a file named by `<NAME>_FILE`. In `web/`, `bun src/hash-password.ts` prints the value of `PASSWORD_HASH`. A Compose `.env` file interprets the `$` in that hash, so there put it in a file and set `PASSWORD_HASH_FILE`.

`scripts/e2e/run.sh` runs the whole of freezarr against real apps in throwaway containers, and `--packaged` does it with what is installed. `scripts/e2e/ssh.sh` tests the worker over real SSH, in a throwaway container with its own `sshd` and the limited key. It downloads packages to build that container, so `check.sh` leaves it out.

## AI disclosure

Freezarr was developed with AI assistance, using Claude Sonnet 5.6 and Claude Opus 5.6.

## License

[GPL-3.0-only](LICENSE).
