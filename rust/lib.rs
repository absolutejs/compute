//! Compile the same bridge as the standalone rustc scaffold. No registry dependencies.
use proc_macro::{Delimiter, Group, TokenStream, TokenTree};

fn error(message: &str) -> TokenStream {
    format!("compile_error!({message:?});").parse().unwrap()
}

#[proc_macro]
pub fn bridge(input: TokenStream) -> TokenStream {
    if !input.is_empty() {
        return error("bridge! takes no arguments");
    }
    let source = include_str!("bridge.rs").replace("\r\n", "\n");
    let (definitions, _) = source.rsplit_once("\ncompute_task! {").unwrap();
    definitions.parse().unwrap()
}

/// Declare a single native entry point. For a named contract, put bridge!()
/// before the compute_types! declaration and use #[task(Catalog)].
#[proc_macro_attribute]
pub fn task(contract: TokenStream, function: TokenStream) -> TokenStream {
    let mut out = TokenStream::new();
    let mut body = TokenStream::new();
    if contract.is_empty() {
        out.extend(bridge(TokenStream::new()));
    } else {
        let mut args = contract.into_iter();
        let (Some(TokenTree::Ident(name)), None) = (args.next(), args.next()) else {
            return error("expected #[task] or #[task(Catalog)]");
        };
        body.extend(format!("use {name};").parse::<TokenStream>().unwrap());
    }
    let mut tokens = function.into_iter();
    let Some(TokenTree::Ident(vis)) = tokens.next() else {
        return error("expected a public function");
    };
    if vis.to_string() != "pub" {
        return error("use #[task] on a pub fn");
    }
    body.extend(tokens);
    out.extend("compute_task!".parse::<TokenStream>().unwrap());
    out.extend([TokenTree::Group(Group::new(Delimiter::Brace, body))]);
    out
}
