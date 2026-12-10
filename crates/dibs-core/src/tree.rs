//! The index of a whole tree: every file under some paths, at a commit or
//! in the working tree.

use std::thread;

use crate::git::{GitError, Repo};
use crate::index::{FileIndex, index_file, resolve_refs};

/// Index every file under `pathspecs` (the whole repository when empty), at
/// `rev` or in the working tree when `rev` is `None`. The result is in path
/// order and `refs` are filled in across all of it.
///
/// Files are read and parsed on up to `workers` threads. Each thread has its
/// own parser and its own Git process, so nothing is shared. Paths that are
/// not files (submodules, directories) are left out.
pub fn index_tree(
    repo: &Repo,
    rev: Option<&str>,
    pathspecs: &[String],
    workers: usize,
) -> Result<Vec<FileIndex>, GitError> {
    let rev = rev.map(|r| repo.resolve(r)).transpose()?;
    let rev = rev.as_deref();
    let files = repo.list_files(rev, pathspecs)?;
    let stripe = files.len().div_ceil(workers.max(1)).max(1);
    let read_stripe = |part: &[String]| -> Result<Vec<FileIndex>, GitError> {
        let mut blobs = rev.map(|_| repo.blobs()).transpose()?;
        let mut indexes = Vec::with_capacity(part.len());
        for path in part {
            let content = match (&mut blobs, rev) {
                (Some(blobs), Some(rev)) => blobs.read(rev, path)?,
                _ => repo.read_worktree(path)?,
            };
            if let Some(content) = content {
                indexes.push(index_file(path, &content));
            }
        }
        Ok(indexes)
    };
    let stripes: Vec<Result<Vec<FileIndex>, GitError>> = thread::scope(|scope| {
        let handles: Vec<_> = files
            .chunks(stripe)
            .map(|part| scope.spawn(move || read_stripe(part)))
            .collect();
        handles
            .into_iter()
            .map(|handle| handle.join().expect("an index worker panicked"))
            .collect()
    });
    let mut indexes = Vec::with_capacity(files.len());
    for stripe in stripes {
        indexes.extend(stripe?);
    }
    resolve_refs(&mut indexes);
    Ok(indexes)
}
