//! crate doc
use std::fmt;

/// Doc for Foo.
#[derive(Debug)]
pub struct Foo { x: i32 }

pub enum E { A, B }
type Alias = Vec<u8>;
const N: usize = 3;
static S: &str = "s";
macro_rules! m { () => {} }

pub trait T { fn t(&self); }

impl Foo {
    /// method doc
    pub fn new() -> Self { Foo { x: 0 } }
    const K: u8 = 1;
}

impl fmt::Display for Foo {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result { Ok(()) }
}

impl<T: Clone> Bar<T> { fn b(&self) {} }

pub fn free(a: i32) -> i32 { a }

mod inner {
    pub fn nested() {}
}
#[cfg(test)]
mod tests;
