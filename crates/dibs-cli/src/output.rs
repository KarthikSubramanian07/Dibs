//! Printing results: text for people, one JSON document for programs.

use std::io::{self, Write};

use anyhow::Context;
use serde::Serialize;

/// Print the result of a command. With `json` the document goes to standard
/// output as one line. Otherwise `text` writes the human form.
///
/// A reader that stops early (`dibs index | head`) is not an error.
pub fn emit<T: Serialize>(
    json: bool,
    document: &T,
    text: impl FnOnce(&mut dyn Write) -> io::Result<()>,
) -> anyhow::Result<()> {
    let stdout = io::stdout();
    let mut out = io::BufWriter::new(stdout.lock());
    let written = if json {
        serde_json::to_writer(&mut out, document)
            .map_err(io::Error::from)
            .and_then(|()| writeln!(out))
    } else {
        text(&mut out)
    };
    match written.and_then(|()| out.flush()) {
        Err(error) if error.kind() != io::ErrorKind::BrokenPipe => {
            Err(error).context("cannot write to standard output")
        }
        _ => Ok(()),
    }
}

/// Report a failed command: a JSON document on standard output when the
/// caller asked for JSON, and always a line on standard error.
pub fn error(json: bool, error: &anyhow::Error) {
    let message = format!("{error:#}");
    if json {
        // Nothing useful can be done if this fails too.
        let _ = writeln!(io::stdout(), "{}", serde_json::json!({ "error": message }));
    }
    let _ = writeln!(io::stderr(), "dibs: {message}");
}
