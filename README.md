# Freezarr

Archive movies and seasons from an *arr stack (Sonarr, Radarr, Jellyfin) to an external disk, and bring them back.

**Status: in development.** There is nothing to install yet.

**An archive is not a backup.** Once the original is deleted, the copy on the archive disk is the only one.

## Development

Rust is not needed on the host: `scripts/cargo.sh` runs `cargo` in a container, so Docker is required. The web side needs Bun 1.5. `scripts/check.sh` runs every check.

`scripts/e2e/ssh.sh` tests the worker over real SSH, in a throwaway container with its own `sshd` and the limited key. It downloads packages to build that container, so `check.sh` leaves it out.

## License

[GPL-3.0-only](LICENSE).
