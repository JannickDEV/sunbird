//! `phoenix.storage`, a JSON object per plugin on disk, and `phoenix.stores`,
//! read-only SQL over Phoenix's cache.

use std::{
   fs,
   io::ErrorKind,
   path::{
      Path,
      PathBuf,
   },
};

use rquickjs::{
   CatchResultExt,
   CaughtError,
   Ctx,
   Exception,
   FromJs,
   Function,
   IntoJs,
   Object,
   Promise,
   Value,
   convert::Coerced,
   function::{
      Opt,
      Rest,
   },
};

use crate::{
   io_error,
   js::{
      background::{
         Settlement,
         in_background,
      },
      state,
      throw,
   },
   store,
};

/// A JSON object per plugin, loaded once and rewritten on every change, as
/// `phoenix.storage` and as the promise-based `phoenix.dataStore`.
pub fn storage<'js>(ctx: &Ctx<'js>, plugin: &str) -> rquickjs::Result<(Object<'js>, Object<'js>)> {
   storage_at(ctx, &state().storage_path(plugin))
}

fn storage_at<'js>(ctx: &Ctx<'js>, path: &Path) -> rquickjs::Result<(Object<'js>, Object<'js>)> {
   let path = path.to_path_buf();
   let text = match fs::read_to_string(&path) {
      Ok(text) => text,
      Err(err) if err.kind() == ErrorKind::NotFound => "{}".to_owned(),
      Err(err) => return Err(throw(ctx, &io_error(&path)(err))),
   };
   let store = ctx.json_parse(text)?.into_object().ok_or_else(|| {
      Exception::throw_type(ctx, &format!("{} is not a JSON object", path.display()))
   })?;

   let persist = move |ctx: &Ctx<'js>, store: &Object<'js>, path: &PathBuf| {
      let json = ctx
         .json_stringify(store.clone())?
         .map(|json| json.to_string())
         .transpose()?;
      let write = || {
         fs::create_dir_all(path.parent().expect("storage paths have a parent"))?;
         fs::write(path, json.unwrap_or_default())
      };
      write().map_err(|err| throw(ctx, &io_error(path)(err)))
   };

   let storage = Object::new(ctx.clone())?;
   let read = store.clone();
   storage.set(
      "get",
      Function::new(ctx.clone(), move |key: String| {
         read.get::<_, Value<'js>>(key)
      })?,
   )?;
   let (write, file) = (store.clone(), path.clone());
   storage.set(
      "set",
      Function::new(
         ctx.clone(),
         move |ctx: Ctx<'js>, key: String, value: Value<'js>| {
            write.set(key, value)?;
            persist(&ctx, &write, &file)
         },
      )?,
   )?;
   let (write, file) = (store.clone(), path.clone());
   storage.set(
      "delete",
      Function::new(ctx.clone(), move |ctx: Ctx<'js>, key: String| {
         write.remove(key)?;
         persist(&ctx, &write, &file)
      })?,
   )?;
   let read = store.clone();
   storage.set(
      "keys",
      Function::new(ctx.clone(), move || {
         read.keys::<String>().collect::<rquickjs::Result<Vec<_>>>()
      })?,
   )?;
   Ok((storage, data_store(ctx, &store, &path, persist)?))
}

/// What a `phoenix.dataStore` call settles with, or the exception it rejects
/// with.
fn settled<'js>(
   ctx: &Ctx<'js>,
   outcome: rquickjs::Result<Value<'js>>,
) -> rquickjs::Result<Promise<'js>> {
   let (promise, resolve, reject) = ctx.promise()?;
   match outcome.catch(ctx) {
      Ok(value) => resolve.call::<_, ()>((value,))?,
      Err(CaughtError::Exception(err)) => reject.call::<_, ()>((err,))?,
      Err(CaughtError::Value(value)) => reject.call::<_, ()>((value,))?,
      Err(CaughtError::Error(err)) => return Err(err),
   }
   Ok(promise)
}

/// `value` as it reads back from disk, so changing an object after `set`
/// changes neither the file nor what `get` returns. `None` for values JSON
/// drops, like `undefined`.
fn snapshot<'js>(ctx: &Ctx<'js>, value: Value<'js>) -> rquickjs::Result<Option<Value<'js>>> {
   ctx.json_stringify(value)?
      .map(|json| ctx.json_parse(json.to_string()?))
      .transpose()
}

/// `phoenix.dataStore`, the shape of Vencord's `DataStore` (`get`, `set`,
/// `del`, `update`, `keys`, `values`, `entries`, `getMany`, `setMany`,
/// `delMany`, `clear`) over the same store as `phoenix.storage`, returning
/// promises.
#[expect(clippy::too_many_lines, reason = "one entry per DataStore method")]
fn data_store<'js>(
   ctx: &Ctx<'js>,
   store: &Object<'js>,
   path: &Path,
   persist: impl Fn(&Ctx<'js>, &Object<'js>, &PathBuf) -> rquickjs::Result<()> + Clone + 'js,
) -> rquickjs::Result<Object<'js>> {
   let data = Object::new(ctx.clone())?;
   let put = |ctx: &Ctx<'js>, store: &Object<'js>, key: String, value: Value<'js>| {
      match snapshot(ctx, value)? {
         Some(value) => store.set(key, value),
         None => store.remove(key),
      }
   };

   let read = store.clone();
   data.set(
      "get",
      Function::new(ctx.clone(), move |ctx: Ctx<'js>, key: String| {
         settled(&ctx, read.get::<_, Value<'js>>(key))
      })?,
   )?;
   let (write, file, save) = (store.clone(), path.to_path_buf(), persist.clone());
   data.set(
      "set",
      Function::new(
         ctx.clone(),
         move |ctx: Ctx<'js>, key: String, value: Value<'js>| {
            let outcome = put(&ctx, &write, key, value)
               .and_then(|()| save(&ctx, &write, &file))
               .map(|()| Value::new_undefined(ctx.clone()));
            settled(&ctx, outcome)
         },
      )?,
   )?;
   let (write, file, save) = (store.clone(), path.to_path_buf(), persist.clone());
   data.set(
      "update",
      Function::new(
         ctx.clone(),
         move |ctx: Ctx<'js>, key: String, updater: Function<'js>| {
            let outcome = (|| {
               let value = updater.call::<_, Value<'js>>((write.get::<_, Value<'js>>(&key)?,))?;
               put(&ctx, &write, key.clone(), value)?;
               save(&ctx, &write, &file)?;
               write.get::<_, Value<'js>>(key)
            })();
            settled(&ctx, outcome)
         },
      )?,
   )?;
   let (write, file, save) = (store.clone(), path.to_path_buf(), persist.clone());
   data.set(
      "setMany",
      Function::new(
         ctx.clone(),
         move |ctx: Ctx<'js>, entries: Vec<Vec<Value<'js>>>| {
            let outcome = (|| {
               for entry in entries {
                  let mut entry = entry.into_iter();
                  let (Some(key), value) = (entry.next(), entry.next()) else {
                     return Err(Exception::throw_type(
                        &ctx,
                        "setMany takes [key, value] pairs",
                     ));
                  };
                  let value = value.unwrap_or_else(|| Value::new_undefined(ctx.clone()));
                  put(
                     &ctx,
                     &write,
                     Coerced::<String>::from_js(&ctx, key)?.0,
                     value,
                  )?;
               }
               save(&ctx, &write, &file)?;
               Ok(Value::new_undefined(ctx.clone()))
            })();
            settled(&ctx, outcome)
         },
      )?,
   )?;
   for (name, many) in [("del", false), ("delMany", true), ("clear", true)] {
      let (write, file, save) = (store.clone(), path.to_path_buf(), persist.clone());
      data.set(
         name,
         Function::new(ctx.clone(), move |ctx: Ctx<'js>, keys: Opt<Value<'js>>| {
            let outcome = (|| {
               let keys: Vec<String> = match (name, keys.0) {
                  ("clear", _) => write.keys::<String>().collect::<rquickjs::Result<_>>()?,
                  (_, Some(keys)) if many => Vec::from_js(&ctx, keys)?,
                  (_, Some(key)) => vec![Coerced::<String>::from_js(&ctx, key)?.0],
                  (_, None) => Vec::new(),
               };
               for key in keys {
                  write.remove(key)?;
               }
               save(&ctx, &write, &file)?;
               Ok(Value::new_undefined(ctx.clone()))
            })();
            settled(&ctx, outcome)
         })?,
      )?;
   }
   let read = store.clone();
   data.set(
      "getMany",
      Function::new(ctx.clone(), move |ctx: Ctx<'js>, keys: Vec<String>| {
         let outcome = keys
            .into_iter()
            .map(|key| read.get::<_, Value<'js>>(key))
            .collect::<rquickjs::Result<Vec<_>>>()
            .and_then(|values| values.into_js(&ctx));
         settled(&ctx, outcome)
      })?,
   )?;
   for name in ["keys", "values", "entries"] {
      let read = store.clone();
      data.set(
         name,
         Function::new(ctx.clone(), move |ctx: Ctx<'js>| {
            let outcome = (|| {
               let props = read
                  .props::<String, Value<'js>>()
                  .collect::<rquickjs::Result<Vec<_>>>()?;
               match name {
                  "keys" => {
                     props
                        .into_iter()
                        .map(|(key, _)| key)
                        .collect::<Vec<_>>()
                        .into_js(&ctx)
                  },
                  "values" => {
                     props
                        .into_iter()
                        .map(|(_, value)| value)
                        .collect::<Vec<_>>()
                        .into_js(&ctx)
                  },
                  _ => {
                     props
                        .into_iter()
                        .map(|(key, value)| Ok(vec![key.into_js(&ctx)?, value]))
                        .collect::<rquickjs::Result<Vec<_>>>()?
                        .into_js(&ctx)
                  },
               }
            })();
            settled(&ctx, outcome)
         })?,
      )?;
   }
   Ok(data)
}

/// `phoenix.stores`, read-only SQL over Phoenix's cache.
pub fn stores_object<'js>(ctx: &Ctx<'js>, plugin: &str) -> rquickjs::Result<Object<'js>> {
   let stores = Object::new(ctx.clone())?;
   let owner = plugin.to_owned();
   stores.set(
      "sql",
      Function::new(
         ctx.clone(),
         move |ctx: Ctx<'js>, sql: String, args: Rest<Value<'js>>| {
            let args = args
               .0
               .into_iter()
               .map(|arg| {
                  if let Some(text) = arg.as_string() {
                     return text.to_string();
                  }
                  ctx.json_stringify(arg)?
                     .map_or_else(|| Ok("null".to_owned()), |json| json.to_string())
               })
               .collect::<rquickjs::Result<Vec<String>>>()?;
            let files = state().files_dir();
            in_background(&ctx, &owner, move || {
               Settlement::Rows(
                  store::database(&files).and_then(|db| store::query(&db, &sql, &args)),
               )
            })
         },
      )?,
   )?;
   Ok(stores)
}

#[cfg(test)]
mod tests {
   use phoenix_sigs::registry::GatewayRegistry;
   use rquickjs::{
      Array,
      Persistent,
   };

   use super::*;
   use crate::js::Engine;

   #[test]
   fn data_store_promises_share_the_store_and_its_file() {
      let dir = std::env::temp_dir().join(format!("phoenix-data-store-{}", std::process::id()));
      let path = dir.join("plugin.json");
      let engine = Engine::new(&GatewayRegistry::default()).expect("engine initializes");
      let log = engine.with(|ctx| {
         let (storage, data) = storage_at(&ctx, &path).unwrap();
         let log = Array::new(ctx.clone()).unwrap();
         let run: Function<'_> = ctx
            .eval(
               "(storage, data, log) => (async () => { const kept = { n: 1 }; await data.set('a', \
                kept); kept.n = 2; log.push(JSON.stringify(await data.get('a')), \
                JSON.stringify(storage.get('a'))); await data.setMany([['b', 2], ['c', [3]]]); \
                log.push((await data.keys()).join('+'), JSON.stringify(await data.getMany(['b', \
                'x']))); log.push(await data.update('b', (old) => old + 40)); \
                log.push(JSON.stringify(await data.entries())); await data.del('a'); await \
                data.delMany(['c']); await data.set('u', undefined); \
                log.push(JSON.stringify(await data.values())); await data.set('big', \
                1n).catch((e) => log.push(e.name)); storage.set('sync', true); log.push((await \
                data.keys()).join('+')); await data.clear(); log.push((await \
                data.keys()).length); })()",
            )
            .unwrap();
         run.call::<_, Value<'_>>((storage, data, log.clone()))
            .unwrap();
         Persistent::save(&ctx, log)
      });
      let text = engine.with(|ctx| {
         log.restore(&ctx)
            .unwrap()
            .iter::<Coerced<String>>()
            .map(|item| item.unwrap().0)
            .collect::<Vec<_>>()
            .join("|")
      });
      let file = std::fs::read_to_string(&path).unwrap();
      std::fs::remove_dir_all(&dir).unwrap();
      assert_eq!(
         text,
         r#"{"n":1}|{"n":1}|a+b+c|[2,null]|42|[["a",{"n":1}],["b",42],["c",[3]]]|[42]|TypeError|b+sync|0"#
      );
      assert_eq!(file, "{}");
   }
}
