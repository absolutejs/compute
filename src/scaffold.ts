// The compiler expands one declaration into a safe Rust function, a C
// trampoline and an immutable signature. No parsing of Rust source or
// executing a cross-compiled library is required.
export const rust = `// Edit the task at the end. Keep this bridge with the source.
macro_rules! compute_task {
    (fn $name:ident($values:ident: &[$element:ident] $(, $arg:ident: $ty:ident)* $(,)?) -> $ret:ident $body:block) => {
        fn $name($values: &[::core::primitive::$element], $($arg: ::core::primitive::$ty),*) -> ::core::primitive::$ret $body
        compute_task!(@export $name [$values: $element] ($($arg: $ty),*) -> $ret);
    };
    (fn $name:ident($($arg:ident: $ty:ident),* $(,)?) -> $ret:ident $body:block) => {
        fn $name($($arg: ::core::primitive::$ty),*) -> ::core::primitive::$ret $body
        compute_task!(@export $name [] ($($arg: $ty),*) -> $ret);
    };
    (@export $name:ident [$($values:ident: $element:ident)?] ($($arg:ident: $ty:ident),*) -> $ret:ident) => {
        const _: () = {
            const SIGNATURE: &str = concat!("@absolutejs/compute:v1|", stringify!($name), "|", stringify!($ret),
                $("|", stringify!($values), ":&", stringify!($element),)?
                $("|", stringify!($arg), ":", stringify!($ty),)* ";");
            #[used]
            #[unsafe(no_mangle)]
            pub static ABSOLUTE_COMPUTE_SIGNATURE: [u8; SIGNATURE.len()] =
                *SIGNATURE.as_bytes().first_chunk().unwrap();

            #[unsafe(export_name = concat!("abs_v1_", $("slice_", stringify!($element), "_",)?
                $(stringify!($ty), "_",)* "to_", stringify!($ret), "_", stringify!($name)))]
            pub unsafe extern "C" fn invoke(
                $(data: *const ::core::primitive::$element, len: ::core::primitive::u32,)?
                $($arg: ::core::primitive::$ty),*
            ) -> ::core::primitive::$ret {
                self::$name($(if len == 0 { &[] as &[::core::primitive::$element] } else {
                    // The worker borrows a checked, aligned typed array for this call only.
                    unsafe { ::core::slice::from_raw_parts(data, len as ::core::primitive::usize) }
                },)? $($arg),*)
            }
        };
    };
}

compute_task! {
    fn sum(values: &[i32]) -> f64 {
        if values.is_empty() { return 0.0; }
        values.iter().map(|&value| value as i64).sum::<i64>() as f64
    }
}
`;
