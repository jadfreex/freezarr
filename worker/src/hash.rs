//! SHA-256 of what is on the disk, not of what is in the cache.

use std::fs::File;
use std::io::{self, Read};

use rustix::fs::{Advice, OFlags, fadvise};
use rustix::io::Errno;
use sha2::{Digest, Sha256};

use crate::fsroot::Root;

/// Without `NONBLOCK`, opening a FIFO waits for someone to write to it.
const FLAGS: OFlags = OFlags::RDONLY.union(OFlags::NONBLOCK);

/// SHA-256 reading from the disk. If the filesystem does not take `O_DIRECT`, it empties the
/// cache of the file and reads it as usual.
pub fn hash_from_disk(root: &Root, rel: &str) -> io::Result<String> {
    match root.open_beneath(rel, FLAGS | OFlags::DIRECT) {
        Ok(fd) => read_sha256(File::from(fd), false),
        Err(Errno::INVAL) => read_sha256(File::from(root.open_beneath(rel, FLAGS)?), true),
        Err(e) => Err(e.into()),
    }
}

fn read_sha256(mut file: File, drop_cache: bool) -> io::Result<String> {
    const N: usize = 4 << 20;
    if !file.metadata()?.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "not a regular file",
        ));
    }
    // What is only in the cache is not on the disk yet, and cannot be dropped from it.
    file.sync_all()?;
    if drop_cache {
        fadvise(&file, 0, None, Advice::DontNeed)?;
    }
    // `O_DIRECT` needs an aligned buffer.
    let mut memory = vec![0u8; N + 4096];
    let start = memory.as_ptr().align_offset(4096);
    let buffer = &mut memory[start..start + N];
    let mut hash = Sha256::new();
    loop {
        let n = file.read(buffer)?;
        if n == 0 {
            break;
        }
        hash.update(&buffer[..n]);
    }
    Ok(hex(&hash.finalize()))
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::os::unix::fs::symlink;

    use super::*;

    #[test]
    fn matches_the_content_around_the_block_sizes() {
        let dir = tempfile::tempdir().unwrap();
        let root = Root::new(dir.path()).unwrap();
        const N: usize = 4 << 20;
        for size in [0, 1, 4095, 4096, 4097, N - 1, N, N + 1, 2 * N + 5000] {
            let content: Vec<u8> = (0..size).map(|i| (i % 251) as u8).collect();
            fs::write(dir.path().join("f"), &content).unwrap();
            let expected = hex(&Sha256::digest(&content));
            assert_eq!(hash_from_disk(&root, "f").unwrap(), expected, "{size}");
            // The way without `O_DIRECT`, whatever this filesystem takes.
            let file = File::from(root.open_beneath("f", FLAGS).unwrap());
            assert_eq!(read_sha256(file, true).unwrap(), expected, "{size}");
        }
    }

    #[test]
    fn only_files_inside_the_root_are_read() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir(dir.path().join("root")).unwrap();
        fs::write(dir.path().join("outside"), "outside").unwrap();
        symlink("../outside", dir.path().join("root/link")).unwrap();
        let root = Root::new(&dir.path().join("root")).unwrap();
        for path in ["link", "../outside", ".", "gone"] {
            assert!(hash_from_disk(&root, path).is_err(), "{path}");
        }
    }
}
