//! `structuredClone`, the web's deep copy, for the values plugins keep and
//! pass around: plain objects, arrays, dates, regular expressions, maps, sets,
//! errors, `ArrayBuffer`s and their views, with shared and circular
//! references kept as they were.

use rquickjs::{
   Array,
   ArrayBuffer,
   Class,
   Ctx,
   Function,
   Object,
   Value,
   function::{
      Constructor,
      Opt,
      This,
   },
};

use crate::js::{
   subtle::Key,
   urls::{
      WebParams,
      WebUrl,
   },
   web::bytes_of,
};

/// The views `structuredClone` copies, by the name `Object.prototype.toString`
/// gives them.
const VIEWS: [&str; 12] = [
   "Int8Array",
   "Uint8Array",
   "Uint8ClampedArray",
   "Int16Array",
   "Uint16Array",
   "Int32Array",
   "Uint32Array",
   "Float32Array",
   "Float64Array",
   "BigInt64Array",
   "BigUint64Array",
   "DataView",
];

const ERRORS: [&str; 7] = [
   "Error",
   "EvalError",
   "RangeError",
   "ReferenceError",
   "SyntaxError",
   "TypeError",
   "URIError",
];

fn data_clone_error(ctx: &Ctx<'_>, what: &str) -> rquickjs::Error {
   let message = format!("{what} could not be cloned");
   let thrown = ctx
      .globals()
      .get::<_, Option<Constructor<'_>>>("DOMException")
      .ok()
      .flatten()
      .and_then(|exception| {
         exception
            .construct::<_, Value<'_>>((message.as_str(), "DataCloneError"))
            .ok()
      });
   thrown.map_or_else(
      || rquickjs::Exception::throw_type(ctx, &message),
      |thrown| ctx.throw(thrown),
   )
}

struct Cloner<'js> {
   ctx:     Ctx<'js>,
   /// Clones by original, so shared and circular references stay so.
   memo:    Object<'js>,
   tag:     Function<'js>,
   is_view: Function<'js>,
}

impl<'js> Cloner<'js> {
   fn new(ctx: &Ctx<'js>) -> rquickjs::Result<Self> {
      let globals = ctx.globals();
      let object = globals.get::<_, Object<'js>>("Object")?;
      Ok(Self {
         ctx:     ctx.clone(),
         memo:    globals.get::<_, Constructor<'js>>("Map")?.construct(())?,
         tag:     object
            .get::<_, Object<'js>>("prototype")?
            .get::<_, Function<'js>>("toString")?,
         is_view: globals
            .get::<_, Object<'js>>("ArrayBuffer")?
            .get::<_, Function<'js>>("isView")?,
      })
   }

   fn global(&self, name: &str) -> rquickjs::Result<Constructor<'js>> {
      self.ctx.globals().get(name)
   }

   /// The name inside `[object Name]`, which is how built-ins tell their own
   /// kinds apart.
   fn kind(&self, object: &Object<'js>) -> rquickjs::Result<String> {
      let tag = self.tag.call::<_, String>((This(object.clone()),))?;
      Ok(tag
         .strip_prefix("[object ")
         .and_then(|tag| tag.strip_suffix(']'))
         .unwrap_or_default()
         .to_owned())
   }

   fn remember(&self, original: &Object<'js>, clone: &Value<'js>) -> rquickjs::Result<()> {
      self
         .memo
         .get::<_, Function<'js>>("set")?
         .call::<_, Value<'js>>((This(self.memo.clone()), original.clone(), clone.clone()))?;
      Ok(())
   }

   /// The clone of `value`. Arrays, objects, maps and sets come back empty,
   /// with their filling left in `pending`, so nesting takes no native stack.
   #[expect(
      clippy::too_many_lines,
      reason = "one arm per kind the standard clones"
   )]
   fn copy(&self, value: Value<'js>, pending: &mut Vec<Fill<'js>>) -> rquickjs::Result<Value<'js>> {
      if value.is_symbol() {
         return Err(data_clone_error(&self.ctx, "a symbol"));
      }
      let Some(object) = value.as_object() else {
         return Ok(value);
      };
      let known = self
         .memo
         .get::<_, Function<'js>>("get")?
         .call::<_, Value<'js>>((This(self.memo.clone()), object.clone()))?;
      if !known.is_undefined() {
         return Ok(known);
      }
      if value.is_function() || value.is_promise() || value.is_proxy() {
         return Err(data_clone_error(&self.ctx, "a function, promise or proxy"));
      }
      // The runtime's own classes hold Rust state an ordinary copy would lose.
      if Class::<Key>::from_object(object).is_some()
         || Class::<WebUrl<'js>>::from_object(object).is_some()
         || Class::<WebParams<'js>>::from_object(object).is_some()
      {
         return Err(data_clone_error(
            &self.ctx,
            "a CryptoKey, URL or URLSearchParams",
         ));
      }
      let kind = self.kind(object)?;
      let clone: Value<'js> = if let Some(buffer) = ArrayBuffer::from_object(object.clone()) {
         let bytes = bytes_of(&buffer.into_value())?.unwrap_or_default();
         ArrayBuffer::new_copy(self.ctx.clone(), bytes)?.into_value()
      } else if VIEWS.contains(&kind.as_str()) && self.is_view.call::<_, bool>((value.clone(),))? {
         let buffer = self.copy(object.get("buffer")?, pending)?;
         let offset = object.get::<_, Value<'js>>("byteOffset")?;
         let length = object.get::<_, Value<'js>>(if kind == "DataView" {
            "byteLength"
         } else {
            "length"
         })?;
         self.global(&kind)?.construct((buffer, offset, length))?
      } else {
         match kind.as_str() {
            "Date" => {
               let time = object
                  .get::<_, Function<'js>>("getTime")?
                  .call::<_, Value<'js>>((This(object.clone()),))?;
               self.global("Date")?.construct((time,))?
            },
            "RegExp" => {
               self.global("RegExp")?.construct((
                  object.get::<_, Value<'js>>("source")?,
                  object.get::<_, Value<'js>>("flags")?,
               ))?
            },
            "Error" => {
               let name = object.get::<_, Option<String>>("name")?.unwrap_or_default();
               let name = if ERRORS.contains(&name.as_str()) {
                  name.as_str()
               } else {
                  "Error"
               };
               let error: Object<'js> = self.global(name)?.construct(())?;
               if let Some(message) = object.get::<_, Option<String>>("message")? {
                  error.set("message", message)?;
               }
               error.into_value()
            },
            "Map" | "Set" => {
               let clone: Object<'js> = self.global(&kind)?.construct(())?;
               pending.push(Fill {
                  original: object.clone(),
                  clone:    clone.clone(),
                  kind:     if kind == "Map" {
                     Shape::Map
                  } else {
                     Shape::Set
                  },
               });
               clone.into_value()
            },
            "Array" => {
               let clone = Array::new(self.ctx.clone())?.into_object();
               clone.set("length", object.get::<_, Value<'js>>("length")?)?;
               pending.push(Fill {
                  original: object.clone(),
                  clone:    clone.clone(),
                  kind:     Shape::Fields,
               });
               clone.into_value()
            },
            _ => {
               let clone = Object::new(self.ctx.clone())?;
               pending.push(Fill {
                  original: object.clone(),
                  clone:    clone.clone(),
                  kind:     Shape::Fields,
               });
               clone.into_value()
            },
         }
      };
      self.remember(object, &clone)?;
      Ok(clone)
   }

   fn fill(&self, fill: &Fill<'js>, pending: &mut Vec<Fill<'js>>) -> rquickjs::Result<()> {
      let Fill {
         original,
         clone,
         kind,
      } = fill;
      if *kind == Shape::Fields {
         for key in original.keys::<String>() {
            let key = key?;
            let value = original.get::<_, Value<'js>>(key.as_str())?;
            clone.set(key, self.copy(value, pending)?)?;
         }
         return Ok(());
      }
      let entries = self
         .ctx
         .globals()
         .get::<_, Object<'js>>("Array")?
         .get::<_, Function<'js>>("from")?
         .call::<_, Array<'js>>((original.clone(),))?;
      let add = clone.get::<_, Function<'js>>(if *kind == Shape::Map { "set" } else { "add" })?;
      for entry in entries.iter::<Value<'js>>() {
         let entry = entry?;
         if *kind == Shape::Map {
            let pair = entry
               .into_array()
               .ok_or_else(|| data_clone_error(&self.ctx, "a map entry"))?;
            let key = self.copy(pair.get(0)?, pending)?;
            let value = self.copy(pair.get(1)?, pending)?;
            add.call::<_, Value<'js>>((This(clone.clone()), key, value))?;
         } else {
            add.call::<_, Value<'js>>((This(clone.clone()), self.copy(entry, pending)?))?;
         }
      }
      Ok(())
   }

   fn clone(&self, value: Value<'js>) -> rquickjs::Result<Value<'js>> {
      let mut pending = Vec::new();
      let clone = self.copy(value, &mut pending)?;
      while let Some(fill) = pending.pop() {
         self.fill(&fill, &mut pending)?;
      }
      Ok(clone)
   }
}

/// A container cloned empty, and what still goes into it.
struct Fill<'js> {
   original: Object<'js>,
   clone:    Object<'js>,
   kind:     Shape,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Shape {
   Fields,
   Map,
   Set,
}

/// Adds `structuredClone` to `names`. Its `transfer` option is ignored, since
/// nothing here can move a buffer between threads.
pub fn add_clone<'js>(ctx: &Ctx<'js>, names: &Object<'js>) -> rquickjs::Result<()> {
   names.set(
      "structuredClone",
      Function::new(
         ctx.clone(),
         |ctx: Ctx<'js>, value: Opt<Value<'js>>, _options: Opt<Value<'js>>| {
            let value = value.0.unwrap_or_else(|| Value::new_undefined(ctx.clone()));
            Cloner::new(&ctx)?.clone(value)
         },
      )?,
   )
}
