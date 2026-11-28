//! `URL` and `URLSearchParams` after the WHATWG URL standard, which `QuickJS`
//! lacks and code ported from other client mods builds links and queries with.
//!
//! Both are Rust classes whose prototypes every plugin shares, frozen like the
//! other shared built-ins. Each plugin gets constructors of its own.

use rquickjs::{
   Array,
   Class,
   Ctx,
   Exception,
   FromJs,
   Function,
   JsLifetime,
   Object,
   Symbol,
   Value,
   class::{
      JsClass,
      Trace,
      Tracer,
      Writable,
   },
   convert::Coerced,
   function::{
      Constructor,
      Opt,
      This,
   },
   object::Accessor,
};
use url::{
   Url,
   form_urlencoded,
   quirks,
};

use crate::js::web::freeze;

/// A `URL`, and the `URLSearchParams` its `searchParams` returns, which
/// writes its changes back to the query.
pub struct WebUrl<'js> {
   url:    Url,
   params: Option<Class<'js, WebParams<'js>>>,
}

/// A `URLSearchParams`, tied to the `URL` whose query it reads when it came
/// from `searchParams`.
pub struct WebParams<'js> {
   list: Vec<(String, String)>,
   url:  Option<Class<'js, WebUrl<'js>>>,
}

impl<'js> Trace<'js> for WebUrl<'js> {
   fn trace<'a>(&self, tracer: Tracer<'a, 'js>) {
      if let Some(params) = &self.params {
         params.trace(tracer);
      }
   }
}

impl<'js> Trace<'js> for WebParams<'js> {
   fn trace<'a>(&self, tracer: Tracer<'a, 'js>) {
      if let Some(url) = &self.url {
         url.trace(tracer);
      }
   }
}

// SAFETY: the only JS value a `WebUrl` holds is bound to 'js, and Changed swaps
// exactly that lifetime.
unsafe impl<'js> JsLifetime<'js> for WebUrl<'js> {
   type Changed<'to> = WebUrl<'to>;
}

// SAFETY: as for `WebUrl`.
unsafe impl<'js> JsLifetime<'js> for WebParams<'js> {
   type Changed<'to> = WebParams<'to>;
}

fn pairs(query: Option<&str>) -> Vec<(String, String)> {
   form_urlencoded::parse(query.unwrap_or_default().as_bytes())
      .into_owned()
      .collect()
}

fn serialize(list: &[(String, String)]) -> String {
   form_urlencoded::Serializer::new(String::new())
      .extend_pairs(list)
      .finish()
}

fn text<'js>(ctx: &Ctx<'js>, value: Value<'js>) -> rquickjs::Result<String> {
   Coerced::<String>::from_js(ctx, value).map(|text| text.0)
}

fn invalid(ctx: &Ctx<'_>, input: &str) -> rquickjs::Error {
   Exception::throw_type(ctx, &format!("Invalid URL: {input}"))
}

/// `input` against `base`, as `new URL(input, base)` resolves them.
fn parse<'js>(
   ctx: &Ctx<'js>,
   input: Value<'js>,
   base: Option<Value<'js>>,
) -> rquickjs::Result<Result<Url, String>> {
   let input = text(ctx, input)?;
   let base = match base {
      Some(base) if !base.is_undefined() => Some(text(ctx, base)?),
      _ => None,
   };
   let parsed = base.map_or_else(
      || Url::parse(&input),
      |base| Url::parse(&base).and_then(|base| base.join(&input)),
   );
   Ok(parsed.map_err(|_| input))
}

/// Writes a `URL`'s changed query to the `URLSearchParams` it handed out.
fn sync(url: &WebUrl<'_>) -> rquickjs::Result<()> {
   if let Some(params) = &url.params {
      params.try_borrow_mut()?.list = pairs(url.url.query());
   }
   Ok(())
}

/// Writes changed params to the `URL` they came from.
fn update(params: &WebParams<'_>) -> rquickjs::Result<()> {
   if let Some(url) = &params.url {
      let query = serialize(&params.list);
      url.try_borrow_mut()?
         .url
         .set_query((!query.is_empty()).then_some(query.as_str()));
   }
   Ok(())
}

fn new_url<'js>(ctx: &Ctx<'js>, url: Url) -> rquickjs::Result<Class<'js, WebUrl<'js>>> {
   let list = pairs(url.query());
   let instance = Class::instance(ctx.clone(), WebUrl { url, params: None })?;
   let params = Class::instance(ctx.clone(), WebParams {
      list,
      url: Some(instance.clone()),
   })?;
   instance.try_borrow_mut()?.params = Some(params);
   Ok(instance)
}

type Getter = fn(&Url) -> &str;
type Setter = fn(&mut Url, &str);

/// The `URL` parts with a getter and a setter that ignores what it cannot
/// apply, as the standard's do.
const PARTS: [(&str, Getter, Setter); 9] = [
   ("protocol", quirks::protocol, |url, value| {
      let _ = quirks::set_protocol(url, value);
   }),
   ("username", quirks::username, |url, value| {
      let _ = quirks::set_username(url, value);
   }),
   ("password", quirks::password, |url, value| {
      let _ = quirks::set_password(url, value);
   }),
   ("host", quirks::host, |url, value| {
      let _ = quirks::set_host(url, value);
   }),
   ("hostname", quirks::hostname, |url, value| {
      let _ = quirks::set_hostname(url, value);
   }),
   ("port", quirks::port, |url, value| {
      let _ = quirks::set_port(url, value);
   }),
   ("pathname", quirks::pathname, quirks::set_pathname),
   ("search", quirks::search, quirks::set_search),
   ("hash", quirks::hash, quirks::set_hash),
];

impl<'js> JsClass<'js> for WebUrl<'js> {
   type Mutable = Writable;

   const NAME: &'static str = "URL";

   fn prototype(ctx: &Ctx<'js>) -> rquickjs::Result<Option<Object<'js>>> {
      let prototype = Object::new(ctx.clone())?;
      let href = |this: This<Class<'js, Self>>| -> rquickjs::Result<String> {
         Ok(quirks::href(&this.0.try_borrow()?.url).to_owned())
      };
      prototype.prop(
         "href",
         Accessor::new(
            href,
            |ctx: Ctx<'js>, this: This<Class<'js, Self>>, value: Value<'js>| {
               let value = text(&ctx, value)?;
               let mut url = this.0.try_borrow_mut()?;
               quirks::set_href(&mut url.url, &value).map_err(|_| invalid(&ctx, &value))?;
               sync(&url)
            },
         )
         .enumerable(),
      )?;
      for (name, get, set) in PARTS {
         prototype.prop(
            name,
            Accessor::new(
               move |this: This<Class<'js, Self>>| -> rquickjs::Result<String> {
                  Ok(get(&this.0.try_borrow()?.url).to_owned())
               },
               move |ctx: Ctx<'js>, this: This<Class<'js, Self>>, value: Value<'js>| {
                  let value = text(&ctx, value)?;
                  let mut url = this.0.try_borrow_mut()?;
                  set(&mut url.url, &value);
                  sync(&url)
               },
            )
            .enumerable(),
         )?;
      }
      prototype.prop(
         "origin",
         Accessor::new_get(|this: This<Class<'js, Self>>| -> rquickjs::Result<String> {
            Ok(quirks::origin(&this.0.try_borrow()?.url))
         })
         .enumerable(),
      )?;
      prototype.prop(
         "searchParams",
         Accessor::new_get(|ctx: Ctx<'js>, this: This<Class<'js, Self>>| {
            this.0.try_borrow()?.params.clone().ok_or_else(|| {
               Exception::throw_internal(&ctx, "a URL is made with its searchParams")
            })
         })
         .enumerable(),
      )?;
      prototype.set("toString", Function::new(ctx.clone(), href)?)?;
      prototype.set("toJSON", Function::new(ctx.clone(), href)?)?;
      freeze(ctx, &prototype.clone().into_value())?;
      Ok(Some(prototype))
   }

   fn constructor(_ctx: &Ctx<'js>) -> rquickjs::Result<Option<Constructor<'js>>> {
      Ok(None)
   }
}

/// The params as `[name, value]` arrays.
fn entries<'js>(ctx: &Ctx<'js>, list: &[(String, String)]) -> rquickjs::Result<Array<'js>> {
   let array = Array::new(ctx.clone())?;
   for (at, (name, value)) in list.iter().enumerate() {
      let entry = Array::new(ctx.clone())?;
      entry.set(0, name.as_str())?;
      entry.set(1, value.as_str())?;
      array.set(at, entry)?;
   }
   Ok(array)
}

/// An iterator over `values`, a snapshot of the params when it was asked for.
fn iterate<'js>(values: &Array<'js>) -> rquickjs::Result<Value<'js>> {
   values
      .as_object()
      .get::<_, Function<'js>>("values")?
      .call((This(values.clone()),))
}

impl<'js> JsClass<'js> for WebParams<'js> {
   type Mutable = Writable;

   const NAME: &'static str = "URLSearchParams";

   #[expect(
      clippy::too_many_lines,
      reason = "one entry per method of the standard's"
   )]
   fn prototype(ctx: &Ctx<'js>) -> rquickjs::Result<Option<Object<'js>>> {
      type This<'js> = rquickjs::function::This<Class<'js, WebParams<'js>>>;
      let prototype = Object::new(ctx.clone())?;
      prototype.set(
         "append",
         Function::new(
            ctx.clone(),
            |ctx: Ctx<'js>, this: This<'js>, name: Value<'js>, value: Value<'js>| {
               let mut params = this.0.try_borrow_mut()?;
               params.list.push((text(&ctx, name)?, text(&ctx, value)?));
               update(&params)
            },
         )?,
      )?;
      prototype.set(
         "delete",
         Function::new(
            ctx.clone(),
            |ctx: Ctx<'js>, this: This<'js>, name: Value<'js>, value: Opt<Value<'js>>| {
               let name = text(&ctx, name)?;
               let value = value
                  .0
                  .filter(|value| !value.is_undefined())
                  .map(|value| text(&ctx, value))
                  .transpose()?;
               let mut params = this.0.try_borrow_mut()?;
               params
                  .list
                  .retain(|(key, held)| *key != name || value.as_ref().is_some_and(|v| v != held));
               update(&params)
            },
         )?,
      )?;
      prototype.set(
         "get",
         Function::new(
            ctx.clone(),
            |ctx: Ctx<'js>, this: This<'js>, name: Value<'js>| -> rquickjs::Result<Value<'js>> {
               let name = text(&ctx, name)?;
               let params = this.0.try_borrow()?;
               match params.list.iter().find(|(key, _)| *key == name) {
                  Some((_, value)) => {
                     rquickjs::String::from_str(ctx.clone(), value)
                        .map(rquickjs::String::into_value)
                  },
                  None => Ok(Value::new_null(ctx.clone())),
               }
            },
         )?,
      )?;
      prototype.set(
         "getAll",
         Function::new(
            ctx.clone(),
            |ctx: Ctx<'js>, this: This<'js>, name: Value<'js>| -> rquickjs::Result<Vec<String>> {
               let name = text(&ctx, name)?;
               Ok(this
                  .0
                  .try_borrow()?
                  .list
                  .iter()
                  .filter(|(key, _)| *key == name)
                  .map(|(_, value)| value.clone())
                  .collect())
            },
         )?,
      )?;
      prototype.set(
         "has",
         Function::new(
            ctx.clone(),
            |ctx: Ctx<'js>, this: This<'js>, name: Value<'js>, value: Opt<Value<'js>>| {
               let name = text(&ctx, name)?;
               let value = value
                  .0
                  .filter(|value| !value.is_undefined())
                  .map(|value| text(&ctx, value))
                  .transpose()?;
               Ok::<_, rquickjs::Error>(this.0.try_borrow()?.list.iter().any(|(key, held)| {
                  *key == name && value.as_ref().is_none_or(|value| value == held)
               }))
            },
         )?,
      )?;
      prototype.set(
         "set",
         Function::new(
            ctx.clone(),
            |ctx: Ctx<'js>, this: This<'js>, name: Value<'js>, value: Value<'js>| {
               let (name, value) = (text(&ctx, name)?, text(&ctx, value)?);
               let mut params = this.0.try_borrow_mut()?;
               match params.list.iter().position(|(key, _)| *key == name) {
                  Some(first) => {
                     params.list[first].1 = value;
                     let mut at = 0;
                     params.list.retain(|(key, _)| {
                        at += 1;
                        at - 1 == first || *key != name
                     });
                  },
                  None => params.list.push((name, value)),
               }
               update(&params)
            },
         )?,
      )?;
      prototype.set(
         "sort",
         Function::new(ctx.clone(), |this: This<'js>| {
            let mut params = this.0.try_borrow_mut()?;
            // The standard orders names by UTF-16 code units, which differs
            // from UTF-8 byte order past U+FFFF.
            params
               .list
               .sort_by(|(a, _), (b, _)| a.encode_utf16().cmp(b.encode_utf16()));
            update(&params)
         })?,
      )?;
      prototype.set(
         "toString",
         Function::new(ctx.clone(), |this: This<'js>| -> rquickjs::Result<String> {
            Ok(serialize(&this.0.try_borrow()?.list))
         })?,
      )?;
      prototype.set(
         "forEach",
         Function::new(
            ctx.clone(),
            |ctx: Ctx<'js>, this: This<'js>, callback: Function<'js>, bound: Opt<Value<'js>>| {
               let list = this.0.try_borrow()?.list.clone();
               let bound = bound.0.unwrap_or_else(|| Value::new_undefined(ctx.clone()));
               for (name, value) in list {
                  callback.call::<_, ()>((This(bound.clone()), value, name, this.0.clone()))?;
               }
               Ok::<_, rquickjs::Error>(())
            },
         )?,
      )?;
      let pairs =
         |ctx: Ctx<'js>, this: This<'js>| iterate(&entries(&ctx, &this.0.try_borrow()?.list)?);
      prototype.set("entries", Function::new(ctx.clone(), pairs)?)?;
      prototype.set(
         Symbol::iterator(ctx.clone()),
         Function::new(ctx.clone(), pairs)?,
      )?;
      for (name, field) in [("keys", 0), ("values", 1)] {
         prototype.set(
            name,
            Function::new(ctx.clone(), move |ctx: Ctx<'js>, this: This<'js>| {
               let params = this.0.try_borrow()?;
               let array = Array::new(ctx)?;
               for (at, pair) in params.list.iter().enumerate() {
                  array.set(at, if field == 0 { &pair.0 } else { &pair.1 }.as_str())?;
               }
               drop(params);
               iterate(&array)
            })?,
         )?;
      }
      prototype.prop(
         "size",
         Accessor::new_get(|this: This<'js>| -> rquickjs::Result<usize> {
            Ok(this.0.try_borrow()?.list.len())
         })
         .enumerable(),
      )?;
      freeze(ctx, &prototype.clone().into_value())?;
      Ok(Some(prototype))
   }

   fn constructor(_ctx: &Ctx<'js>) -> rquickjs::Result<Option<Constructor<'js>>> {
      Ok(None)
   }
}

/// The pairs `new URLSearchParams(init)` starts with: from a query string,
/// another `URLSearchParams`, an iterable of `[name, value]` pairs, or an
/// object's own properties.
fn initial<'js>(
   ctx: &Ctx<'js>,
   init: Option<Value<'js>>,
) -> rquickjs::Result<Vec<(String, String)>> {
   let Some(init) = init.filter(|init| !init.is_undefined() && !init.is_null()) else {
      return Ok(Vec::new());
   };
   if let Ok(params) = Class::<WebParams<'js>>::from_value(&init) {
      return Ok(params.try_borrow()?.list.clone());
   }
   let Some(object) = init.as_object() else {
      let query = text(ctx, init)?;
      return Ok(pairs(Some(query.strip_prefix('?').unwrap_or(&query))));
   };
   if object.contains_key(Symbol::iterator(ctx.clone()))? {
      let entries = ctx
         .globals()
         .get::<_, Object<'js>>("Array")?
         .get::<_, Function<'js>>("from")?
         .call::<_, Array<'js>>((init.clone(),))?;
      let mut list = Vec::with_capacity(entries.len());
      for entry in entries.iter::<Value<'js>>() {
         let pair = entry?
            .into_array()
            .filter(|pair| pair.len() == 2)
            .ok_or_else(|| Exception::throw_type(ctx, "each pair needs a name and a value"))?;
         list.push((text(ctx, pair.get(0)?)?, text(ctx, pair.get(1)?)?));
      }
      return Ok(list);
   }
   object
      .props::<String, Value<'js>>()
      .map(|prop| {
         let (name, value) = prop?;
         Ok((name, text(ctx, value)?))
      })
      .collect()
}

/// A constructor of `class` for one plugin, whose `prototype` is the shared
/// one so `instanceof` works.
fn constructor<'js, C: JsClass<'js>>(function: Function<'js>) -> rquickjs::Result<Function<'js>> {
   let function = function.with_constructor(true);
   function.set("prototype", Class::<C>::prototype(function.ctx())?)?;
   Ok(function)
}

/// Adds `URL` and `URLSearchParams` to `names`.
pub fn add_urls<'js>(ctx: &Ctx<'js>, names: &Object<'js>) -> rquickjs::Result<()> {
   let url = constructor::<WebUrl<'js>>(Function::new(
      ctx.clone(),
      |ctx: Ctx<'js>, input: Value<'js>, base: Opt<Value<'js>>| {
         match parse(&ctx, input, base.0)? {
            Ok(url) => new_url(&ctx, url),
            Err(input) => Err(invalid(&ctx, &input)),
         }
      },
   )?)?;
   url.set(
      "canParse",
      Function::new(
         ctx.clone(),
         |ctx: Ctx<'js>, input: Value<'js>, base: Opt<Value<'js>>| {
            Ok::<_, rquickjs::Error>(parse(&ctx, input, base.0)?.is_ok())
         },
      )?,
   )?;
   url.set(
      "parse",
      Function::new(
         ctx.clone(),
         |ctx: Ctx<'js>, input: Value<'js>, base: Opt<Value<'js>>| {
            parse(&ctx, input, base.0)?.map_or_else(
               |_| Ok(Value::new_null(ctx.clone())),
               |url| new_url(&ctx, url).map(Class::into_value),
            )
         },
      )?,
   )?;
   names.set("URL", url)?;
   names.set(
      "URLSearchParams",
      constructor::<WebParams<'js>>(Function::new(
         ctx.clone(),
         |ctx: Ctx<'js>, init: Opt<Value<'js>>| {
            let list = initial(&ctx, init.0)?;
            Class::instance(ctx, WebParams { list, url: None })
         },
      )?)?,
   )?;
   Ok(())
}
