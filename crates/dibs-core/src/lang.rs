//! The languages Dibs has a grammar for.

use serde::{Deserialize, Serialize};

/// A language with a tree-sitter grammar. Files in any other language get
/// only the whole-file entity.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Language {
    /// C sources and headers.
    C,
    /// Python.
    Python,
    /// Rust.
    Rust,
    /// Go.
    Go,
    /// JavaScript, including JSX.
    JavaScript,
    /// TypeScript.
    TypeScript,
    /// TypeScript with JSX.
    Tsx,
}

impl Language {
    /// Pick the language from a file name. The choice is by extension only,
    /// so it is the same for every version of a file.
    pub fn from_path(path: &str) -> Option<Language> {
        let file = path.rsplit('/').next().unwrap_or(path);
        let (_, ext) = file.rsplit_once('.')?;
        Some(match ext {
            "c" | "h" => Language::C,
            "py" | "pyi" => Language::Python,
            "rs" => Language::Rust,
            "go" => Language::Go,
            "js" | "mjs" | "cjs" | "jsx" => Language::JavaScript,
            "ts" | "mts" | "cts" => Language::TypeScript,
            "tsx" => Language::Tsx,
            _ => return None,
        })
    }

    /// The lowercase name used in JSON output.
    pub fn name(self) -> &'static str {
        match self {
            Language::C => "c",
            Language::Python => "python",
            Language::Rust => "rust",
            Language::Go => "go",
            Language::JavaScript => "javascript",
            Language::TypeScript => "typescript",
            Language::Tsx => "tsx",
        }
    }

    /// The tree-sitter grammar. Building a `Language` is cheap, and parsers
    /// are created per call, so nothing here is shared between threads.
    pub(crate) fn grammar(self) -> tree_sitter::Language {
        match self {
            Language::C => tree_sitter_c::LANGUAGE.into(),
            Language::Python => tree_sitter_python::LANGUAGE.into(),
            Language::Rust => tree_sitter_rust::LANGUAGE.into(),
            Language::Go => tree_sitter_go::LANGUAGE.into(),
            Language::JavaScript => tree_sitter_javascript::LANGUAGE.into(),
            Language::TypeScript => tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(),
            Language::Tsx => tree_sitter_typescript::LANGUAGE_TSX.into(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extensions_map_to_languages() {
        assert_eq!(Language::from_path("xdiff/xdiffi.c"), Some(Language::C));
        assert_eq!(Language::from_path("xdiff/xdiff.h"), Some(Language::C));
        assert_eq!(
            Language::from_path("numpy/core/numeric.py"),
            Some(Language::Python)
        );
        assert_eq!(Language::from_path("src/lib.rs"), Some(Language::Rust));
        assert_eq!(Language::from_path("web/app.tsx"), Some(Language::Tsx));
        assert_eq!(Language::from_path("README.md"), None);
        assert_eq!(Language::from_path("Makefile"), None);
        assert_eq!(Language::from_path("dir.c/Makefile"), None);
    }

    #[test]
    fn every_grammar_loads() {
        for language in [
            Language::C,
            Language::Python,
            Language::Rust,
            Language::Go,
            Language::JavaScript,
            Language::TypeScript,
            Language::Tsx,
        ] {
            let mut parser = tree_sitter::Parser::new();
            parser
                .set_language(&language.grammar())
                .unwrap_or_else(|e| panic!("{} grammar: {e}", language.name()));
        }
    }
}
