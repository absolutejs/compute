// Edit the task at the end. Keep this bridge with the source.
// A call borrows one request and deposits at most one reply. No Rust
// allocator pointer crosses the boundary. take() consumes even on failure.
#[allow(dead_code)]
mod absolute_wire {
    use std::cell::RefCell;
    const DEFAULT: usize = 16 * 1024 * 1024;
    const LIMIT: usize = 64 * 1024 * 1024 + 4;
    pub type Result<T> = std::result::Result<T, ()>;
    pub struct Reader<'a> {
        data: &'a [u8],
        items: usize,
    }
    impl<'a> Reader<'a> {
        fn take(&mut self, n: usize) -> Result<&'a [u8]> {
            let (head, tail) = self.data.split_at_checked(n).ok_or(())?;
            self.data = tail;
            Ok(head)
        }
        pub fn finished(&self) -> bool {
            self.data.is_empty()
        }
        fn text(&mut self) -> Result<&'a str> {
            let len = u32::read(self)? as usize;
            std::str::from_utf8(self.take(len)?).map_err(|_| ())
        }
    }
    pub struct Writer {
        raw: bool,
        limit: usize,
        data: Vec<u8>,
        items: usize,
    }
    impl Writer {
        // Move an owned byte result into the reply slot. The length prefix
        // can be written at take time without allocating another full Vec.
        pub fn bytes(&mut self, data: Vec<u8>) -> Result<()> {
            if data.len() > self.limit - 4 {
                return Err(());
            }
            self.raw = true;
            self.data = data;
            Ok(())
        }
        fn len(&self) -> usize {
            self.data.len() + if self.raw { 4 } else { 0 }
        }

        fn put(&mut self, bytes: &[u8]) -> Result<()> {
            if bytes.len() > self.limit - self.data.len() {
                return Err(());
            }
            self.data.extend_from_slice(bytes);
            Ok(())
        }
    }
    pub trait Value<'a>: Sized {
        fn read(r: &mut Reader<'a>) -> Result<Self>;
        fn write(&self, w: &mut Writer) -> Result<()>;
        fn read_list(r: &mut Reader<'a>) -> Result<Vec<Self>> {
            let count = u32::read(r)? as usize;
            r.items = r.items.checked_sub(count).ok_or(())?;
            (0..count).map(|_| Self::read(r)).collect()
        }
        fn write_list(list: &[Self], w: &mut Writer) -> Result<()> {
            w.items = w.items.checked_sub(list.len()).ok_or(())?;
            (list.len() as u32).write(w)?;
            for v in list {
                v.write(w)?;
            }
            Ok(())
        }
    }
    // Supported native targets are little endian. Every bit pattern of
    // these fixed-width numeric primitives is valid (never bool or structs).
    macro_rules! numeric {
        ($($t:ty),*) => {$(
            impl<'a> Value<'a> for $t {
                fn read(r:&mut Reader<'a>)->Result<Self>{
                    Ok(Self::from_le_bytes(r.take(std::mem::size_of::<Self>())?.try_into().map_err(|_|())?))
                }
                fn write(&self,w:&mut Writer)->Result<()>{w.put(&self.to_le_bytes())}
                fn read_list(r:&mut Reader<'a>)->Result<Vec<Self>>{Ok(<&[$t]>::read(r)?.to_vec())}
                fn write_list(list:&[Self],w:&mut Writer)->Result<()>{list.write(w)}
            }
            impl<'a> Value<'a> for &'a [$t] {
                fn read(r:&mut Reader<'a>)->Result<Self>{
                    let count=u32::read(r)? as usize;
                    let width=std::mem::size_of::<$t>();
                    let pad=r.data.as_ptr().align_offset(width);
                    r.take(pad)?;
                    let bytes=r.take(count.checked_mul(width).ok_or(())?)?;
                    // Length, alignment and lifetime checked above.
                    let (prefix,values,suffix)=unsafe {bytes.align_to::<$t>()};
                    if !prefix.is_empty() || !suffix.is_empty() {return Err(());}
                    Ok(values)
                }
                fn write(&self,w:&mut Writer)->Result<()>{
                    let n=std::mem::size_of_val(*self);
                    if n>LIMIT {return Err(());}
                    (self.len() as u32).write(w)?;
                    let width=std::mem::size_of::<$t>();
                    w.put(&[0;8][..(width-w.data.len()%width)%width])?;
                    // Primitive arrays have no padding and this borrow ends inside put.
                    w.put(unsafe {std::slice::from_raw_parts(self.as_ptr().cast(),n)})
                }
            }
        )*};
    }
    numeric!(u8, i8, u16, i16, u32, i32, u64, i64, f32, f64);
    impl<'a> Value<'a> for bool {
        fn read(r: &mut Reader<'a>) -> Result<Self> {
            match u8::read(r)? {
                0 => Ok(false),
                1 => Ok(true),
                _ => Err(()),
            }
        }
        fn write(&self, w: &mut Writer) -> Result<()> {
            (*self as u8).write(w)
        }
    }
    impl<'a> Value<'a> for &'a str {
        fn read(r: &mut Reader<'a>) -> Result<Self> {
            r.text()
        }
        fn write(&self, w: &mut Writer) -> Result<()> {
            if self.len() > LIMIT {
                return Err(());
            }
            (self.len() as u32).write(w)?;
            w.put(self.as_bytes())
        }
    }
    impl<'a> Value<'a> for String {
        fn read(r: &mut Reader<'a>) -> Result<Self> {
            Ok(r.text()?.to_owned())
        }
        fn write(&self, w: &mut Writer) -> Result<()> {
            self.as_str().write(w)
        }
    }
    impl<'a, T: Value<'a>> Value<'a> for Vec<T> {
        fn read(r: &mut Reader<'a>) -> Result<Self> {
            T::read_list(r)
        }
        fn write(&self, w: &mut Writer) -> Result<()> {
            T::write_list(self, w)
        }
    }
    impl<'a, T: Value<'a>> Value<'a> for Option<T> {
        fn read(r: &mut Reader<'a>) -> Result<Self> {
            if bool::read(r)? {
                Ok(Some(T::read(r)?))
            } else {
                Ok(None)
            }
        }
        fn write(&self, w: &mut Writer) -> Result<()> {
            self.is_some().write(w)?;
            if let Some(v) = self {
                v.write(w)?;
            }
            Ok(())
        }
    }
    impl<'a> Value<'a> for () {
        fn read(r: &mut Reader<'a>) -> Result<Self> {
            if u8::read(r)? == 0 {
                Ok(())
            } else {
                Err(())
            }
        }
        fn write(&self, w: &mut Writer) -> Result<()> {
            0u8.write(w)
        }
    }
    impl<'a, T: Value<'a>, E: Value<'a>> Value<'a> for std::result::Result<T, E> {
        fn read(r: &mut Reader<'a>) -> Result<Self> {
            if bool::read(r)? {
                Ok(Ok(T::read(r)?))
            } else {
                Ok(Err(E::read(r)?))
            }
        }
        fn write(&self, w: &mut Writer) -> Result<()> {
            self.is_ok().write(w)?;
            match self {
                Ok(v) => v.write(w),
                Err(e) => e.write(w),
            }
        }
    }
    macro_rules! tuple {
        ($($t:ident:$index:tt),+) => {
            impl<'a,$($t:Value<'a>),+> Value<'a> for ($($t,)+) {
                fn read(r:&mut Reader<'a>)->Result<Self>{Ok(($($t::read(r)?,)+))}
                fn write(&self,w:&mut Writer)->Result<()>{$(self.$index.write(w)?;)+ Ok(())}
            }
        };
    }
    tuple!(A:0);
    tuple!(A:0,B:1);
    tuple!(A:0,B:1,C:2);
    tuple!(A:0,B:1,C:2,D:3);
    tuple!(A:0,B:1,C:2,D:3,E:4);
    tuple!(A:0,B:1,C:2,D:3,E:4,F:5);
    tuple!(A:0,B:1,C:2,D:3,E:4,F:5,G:6);
    tuple!(A:0,B:1,C:2,D:3,E:4,F:5,G:6,H:7);
    thread_local! {static OUTPUT:RefCell<Option<Writer>>=const{RefCell::new(None)};}
    pub unsafe fn call(
        data: *const u8,
        n: u32,
        signature: &[u8],
        run: impl for<'a> FnOnce(&mut Reader<'a>, &mut Writer) -> Result<()>,
    ) -> u32 {
        OUTPUT.set(None);
        if data.is_null() || n as usize > LIMIT + signature.len() + 4 || data.align_offset(8) != 0 {
            return u32::MAX;
        }
        let input = unsafe { std::slice::from_raw_parts(data, n as usize) };
        // Extended byte calls carry the payload budget before the signature.
        // Ordinary v2 calls retain their original encoded frame limit.
        let (input, limit) = match input {
            [0, mib @ 1..=64, 0, 0, rest @ ..] => {
                let limit = *mib as usize * 1024 * 1024 + 4;
                if rest.len() > signature.len() + limit {
                    return u32::MAX;
                }
                (rest, limit)
            }
            _ if input.len() <= DEFAULT => (input, DEFAULT),
            _ => return u32::MAX,
        };
        let Some(body) = input.strip_prefix(signature) else {
            return u32::MAX;
        };
        let mut r = Reader {
            data: body,
            items: 65536,
        };
        let mut w = Writer {
            raw: false,
            limit,
            data: Vec::new(),
            items: 65536,
        };
        if run(&mut r, &mut w).is_err() || !r.data.is_empty() {
            return u32::MAX;
        }
        let len = w.len();
        OUTPUT.set(Some(w));
        len as u32
    }
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn abs_v2_take(dest: *mut u8, n: u32) -> u32 {
        let Some(bytes) = OUTPUT.take() else {
            return 0;
        };
        if bytes.len() != n as usize || dest.is_null() {
            return 0;
        }
        unsafe {
            let target = std::slice::from_raw_parts_mut(dest, n as usize);
            if bytes.raw {
                target[..4].copy_from_slice(&(bytes.data.len() as u32).to_le_bytes());
                target[4..].copy_from_slice(&bytes.data);
            } else {
                target.copy_from_slice(&bytes.data);
            }
        }
        1
    }
}
// Include the same compute_types! declaration in several task crates.
// The compiler emits tags and metadata together in declaration order.
#[allow(unused_macros)]
macro_rules! compute_types {
    (@capture $v:ident $ty:ty) => { $v };
    ($catalog:ident;
        $(struct $record:ident { $($field:ident : $field_ty:ty),+ $(,)? })*
        $(enum $choice:ident { $($variant:ident $(($payload:ty))?),+ $(,)? })*
    ) => {
        $(
            pub struct $record { $($field:$field_ty),* }
            impl<'a> absolute_wire::Value<'a> for $record {
                fn read(r: &mut absolute_wire::Reader<'a>)->absolute_wire::Result<Self>{
                    Ok(Self{$($field:absolute_wire::Value::read(r)?),*})
                }
                fn write(&self,w:&mut absolute_wire::Writer)->absolute_wire::Result<()>{
                    $(absolute_wire::Value::write(&self.$field,w)?;)*
                    Ok(())
                }
            }
        )*

        $(
            pub enum $choice { $($variant $(($payload))?),+ }
            const _: () = {
                #[repr(u32)]
                enum Tag { $($variant),+ }
                impl<'a> absolute_wire::Value<'a> for $choice {
                    fn read(r:&mut absolute_wire::Reader<'a>)->absolute_wire::Result<Self>{
                        let tag:u32=absolute_wire::Value::read(r)?;
                        match tag {
                            $(i if i==Tag::$variant as u32 => Ok(Self::$variant $((<$payload as absolute_wire::Value>::read(r)?))?),)+
                            _ => Err(()),
                        }
                    }
                    fn write(&self,w:&mut absolute_wire::Writer)->absolute_wire::Result<()>{
                        match self {
                            $(Self::$variant $((compute_types!(@capture value $payload)))? => {
                                absolute_wire::Value::write(&(Tag::$variant as u32),w)?;
                                $(<$payload as absolute_wire::Value>::write(value,w)?;)?
                            })+
                        }
                        Ok(())
                    }
                }
            };
        )*
        macro_rules! $catalog {
            () => {concat!("",
                $("|#",stringify!($record), $("|",stringify!($field),":",stringify!($field_ty),)*)*
                $("|!",stringify!($choice), $("|",stringify!($variant),":",$(stringify!($payload),)? )*)*
            )};
        }
    };
}
macro_rules! compute_task {
    (fn $name:ident($($args:tt)*) -> $ret:ident $body:block) => {
        compute_task!(@choose [$ret $($args)*] [fn $name($($args)*) -> $ret $body]);
    };
    (@choose [Result $($rest:tt)*] [$($task:tt)*]) => {compute_task!(@wire $($task)*);};
    (@choose [($($part:tt)*) $($rest:tt)*] [$($task:tt)*]) => {compute_task!(@wire $($task)*);};
    (@choose [String $($rest:tt)*] [$($task:tt)*]) => {compute_task!(@wire $($task)*);};
    (@choose [str $($rest:tt)*] [$($task:tt)*]) => {compute_task!(@wire $($task)*);};
    (@choose [Vec $($rest:tt)*] [$($task:tt)*]) => {compute_task!(@wire $($task)*);};
    (@choose [Option $($rest:tt)*] [$($task:tt)*]) => {compute_task!(@wire $($task)*);};
    (@choose [$_token:tt $($rest:tt)*] [$($task:tt)*]) => {compute_task!(@choose [$($rest)*] [$($task)*]);};
    (@choose [] [$($task:tt)*]) => {compute_task!(@direct $($task)*);};
    (fn $($task:tt)*) => {compute_task!(@wire fn $($task)*);};
    (enum $($task:tt)*) => {compute_task!(@wire enum $($task)*);};
    (struct $($task:tt)*) => {compute_task!(@wire struct $($task)*);};
    (@wire fn $name:ident($($args:tt)*) -> Vec<u8> $body:block) => {
        compute_task!(@value bytes fn $name($($args)*) -> Vec<u8> $body);
    };
    (@wire $($task:tt)*) => {compute_task!(@value encode $($task)*);};
    (@reply bytes $w:ident $result:ident) => {$w.bytes($result)};
    (@reply encode $w:ident $result:ident) => {absolute_wire::Value::write(&$result,$w)};
    (@value $mode:ident $(struct $record:ident { $($field:ident : $field_ty:ty),+ $(,)? })*
        $(enum $choice:ident { $($variant:ident $(($payload:ty))?),+ $(,)? })*
        fn $name:ident($($arg:ident:$ty:ty),* $(,)?) -> $ret:ty $body:block) => {
        compute_types!{ absolute_inline;
            $(struct $record { $($field:$field_ty),+ })*
            $(enum $choice { $($variant $(($payload))?),+ })*
        }
        compute_task!(@declare $mode absolute_inline fn $name($($arg:$ty),*) -> $ret $body);
    };
    (use $catalog:ident; fn $($task:tt)*) => {compute_task!(@declare encode $catalog fn $($task)*);};
    (@declare $mode:ident $catalog:ident fn $name:ident($($arg:ident:$ty:ty),* $(,)?) -> $ret:ty $body:block) => {
        pub fn $name($($arg:$ty),*) -> $ret $body
        const _:()={
            const SIGNATURE:&str=concat!("@absolutejs/compute:v2|",stringify!($name),"|",stringify!($ret),
                $("|",stringify!($arg),":",stringify!($ty),)*
                $catalog!(), ";");
            #[used]
            #[unsafe(no_mangle)]
            pub static ABSOLUTE_COMPUTE_SIGNATURE:[u8;SIGNATURE.len()]=*SIGNATURE.as_bytes().first_chunk().unwrap();
            #[unsafe(no_mangle)]
            pub unsafe extern "C" fn abs_v2_run(data:*const u8,n:u32)->u32{
                unsafe{absolute_wire::call(data,n,&ABSOLUTE_COMPUTE_SIGNATURE, |r,w|{
                    $(let $arg:$ty=absolute_wire::Value::read(r)?;)*
                    if !r.finished(){return Err(());}
                    let result=self::$name($($arg),*);
                    compute_task!(@reply $mode w result)
                })}
            }
        };
    };
    (@direct fn $name:ident($values:ident: &[$element:ident] $(, $arg:ident: $ty:ident)* $(,)?) -> $ret:ident $body:block) => {
        pub fn $name($values: &[::core::primitive::$element], $($arg: ::core::primitive::$ty),*) -> ::core::primitive::$ret $body
        compute_task!(@export $name [$values: $element] ($($arg: $ty),*) -> $ret);
    };
    (@direct fn $name:ident($($arg:ident: $ty:ident),* $(,)?) -> $ret:ident $body:block) => {
        pub fn $name($($arg: ::core::primitive::$ty),*) -> ::core::primitive::$ret $body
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
