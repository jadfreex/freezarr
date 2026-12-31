# Freezarr

Archive movies and seasons from an *arr stack (Sonarr, Radarr, Jellyfin) to an external disk, and bring them back.

**Status: in development.** There is nothing to install yet.

**An archive is not a backup.** Once the original is deleted, the copy on the archive disk is the only one.

## Development

Rust is not needed on the host: `scripts/cargo.sh` runs `cargo` in a container, so Docker is required. The web side needs Bun 1.5. `scripts/check.sh` runs every check.

The web is configured with environment variables only, and each secret may instead come from a file named by `<NAME>_FILE`. In `web/`, `bun src/hash-password.ts` prints the value of `PASSWORD_HASH`. A Compose `.env` file interprets the `$` in that hash, so there put it in a file and set `PASSWORD_HASH_FILE`.

`scripts/e2e/ssh.sh` tests the worker over real SSH, in a throwaway container with its own `sshd` and the limited key. It downloads packages to build that container, so `check.sh` leaves it out.

## License

[GPL-3.0-only](LICENSE).
