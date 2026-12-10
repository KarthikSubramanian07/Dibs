//! `dibs receipt verify LEDGER [--pubkey KEY]`
//!
//! LEDGER is a file of receipts (JSON Lines or a JSON array), `-` for
//! standard input, or the URL of a simon (`http://host:port`), whose ledger
//! is fetched from `/v1/receipts?format=jsonl`.
//!
//! KEY is the Ed25519 public key in base64, a file holding it (or holding
//! simon's `/v1/pubkey` answer), or a simon URL. With a URL ledger and no
//! key, the key comes from the same simon. Fetching both from the server
//! proves only that the ledger is consistent with itself; pin the key you
//! trust to prove who signed it.

use std::io::Read;
use std::process::ExitCode;
use std::time::Duration;

use anyhow::{Context, bail};
use dibs_client::{Client, Config};
use dibs_receipt::keys::public_key_from_base64;
use dibs_receipt::verify_ledger_text;
use serde_json::{Value, json};

use crate::agent::{Style, expect_ok};
use crate::output;

#[derive(clap::Subcommand)]
pub enum Receipt {
    /// Check the hash chain and the signatures of a ledger.
    Verify(VerifyArgs),
}

#[derive(clap::Args)]
pub struct VerifyArgs {
    /// Ledger file, `-` for standard input, or a simon URL.
    ledger: String,
    /// Public key: base64, a file, or a simon URL.
    #[arg(long)]
    pubkey: Option<String>,
}

fn is_url(text: &str) -> bool {
    text.starts_with("http://") || text.starts_with("https://")
}

fn client_for(url: &str) -> Client {
    Client::new(
        Config {
            url: url.trim_end_matches('/').to_string(),
            agent: None,
            token: None,
        },
        Duration::from_secs(60),
    )
}

fn key_from_text(text: &str) -> anyhow::Result<String> {
    let text = text.trim();
    if text.starts_with('{') {
        let doc: Value = serde_json::from_str(text).context("the key file is not valid JSON")?;
        return doc["public_key"]
            .as_str()
            .map(str::to_string)
            .context("the key file has no public_key member");
    }
    Ok(text.to_string())
}

pub fn run(cmd: Receipt, json: bool) -> anyhow::Result<ExitCode> {
    let Receipt::Verify(args) = cmd;
    let ledger = if args.ledger == "-" {
        let mut text = String::new();
        std::io::stdin()
            .read_to_string(&mut text)
            .context("cannot read standard input")?;
        text
    } else if is_url(&args.ledger) {
        let (status, text) = client_for(&args.ledger).ledger_jsonl()?;
        if status != 200 {
            bail!("simon answered {status} for the ledger");
        }
        text
    } else {
        std::fs::read_to_string(&args.ledger)
            .with_context(|| format!("cannot read {}", args.ledger))?
    };
    let key_source = match (&args.pubkey, is_url(&args.ledger)) {
        (Some(k), _) => k.clone(),
        (None, true) => args.ledger.clone(),
        (None, false) => {
            bail!("give the public key with --pubkey (base64, a file, or a simon URL)")
        }
    };
    let key_text = if is_url(&key_source) {
        let body = expect_ok(client_for(&key_source).pubkey()?)?;
        body["public_key"]
            .as_str()
            .context("simon's /v1/pubkey has no public_key")?
            .to_string()
    } else if std::path::Path::new(&key_source).is_file() {
        key_from_text(&std::fs::read_to_string(&key_source)?)?
    } else {
        key_from_text(&key_source)?
    };
    let key =
        public_key_from_base64(&key_text).map_err(|e| anyhow::anyhow!("bad public key: {e}"))?;
    let report = verify_ledger_text(&ledger, &key)?;
    let st = Style::stdout();
    let doc = json!(report);
    output::emit(json, &doc, |out| {
        if report.ok {
            writeln!(
                out,
                "{} {} receipts{}, chain and signatures check out",
                st.green("ok"),
                report.count,
                match (report.first_seq, report.last_seq) {
                    (Some(a), Some(b)) => format!(" (#{a} to #{b})"),
                    _ => String::new(),
                }
            )?;
            if let Some(head) = &report.head {
                writeln!(out, "  head {head}")?;
            }
            if !report.from_genesis && report.count > 0 {
                writeln!(
                    out,
                    "  {}",
                    st.yellow("starts mid-chain: the link to earlier receipts is not checked")
                )?;
            }
        } else if let Some(f) = &report.first_failure {
            writeln!(
                out,
                "{} entry {} (seq {:?}): {}",
                st.red("FAILED"),
                f.index,
                f.seq,
                f.message
            )?;
        }
        Ok(())
    })?;
    Ok(if report.ok {
        ExitCode::SUCCESS
    } else {
        ExitCode::from(1)
    })
}
