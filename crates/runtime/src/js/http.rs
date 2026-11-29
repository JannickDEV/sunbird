//! `phoenix.fetch` and `phoenix.discord`.

use std::sync::Arc;

use rquickjs::{
   Array,
   ArrayBuffer,
   Ctx,
   Exception,
   Function,
   Object,
   TypedArray,
   Value,
   function::Opt,
};

use crate::{
   discord,
   fetch,
   js::{
      background::{
         Settlement,
         in_background,
      },
      intercept::add_discord_hooks,
      state,
      web::bytes_of,
   },
   permissions::{
      Permission,
      Permissions,
   },
   store,
};

/// `{status, ok, text(), json(), arrayBuffer(), bytes()}`, a subset of the
/// web's `Response`. The body is read on each call, as text or as the raw
/// bytes images and files need.
pub fn response_object<'js>(
   ctx: &Ctx<'js>,
   response: &fetch::Response,
) -> rquickjs::Result<Object<'js>> {
   let object = Object::new(ctx.clone())?;
   object.set("status", response.status)?;
   object.set("ok", (200..300).contains(&response.status))?;
   let body: Arc<[u8]> = Arc::from(response.body.as_slice());
   let text = Arc::clone(&body);
   object.set(
      "text",
      Function::new(ctx.clone(), move || {
         String::from_utf8_lossy(&text).into_owned()
      })?,
   )?;
   let json = Arc::clone(&body);
   object.set(
      "json",
      Function::new(ctx.clone(), move |ctx: Ctx<'js>| {
         ctx.json_parse(String::from_utf8_lossy(&json).into_owned())
      })?,
   )?;
   let buffer = Arc::clone(&body);
   object.set(
      "arrayBuffer",
      Function::new(ctx.clone(), move |ctx: Ctx<'js>| {
         ArrayBuffer::new_copy(ctx, &*buffer)
      })?,
   )?;
   object.set(
      "bytes",
      Function::new(ctx.clone(), move |ctx: Ctx<'js>| {
         TypedArray::<u8>::new_copy(ctx, &*body)
      })?,
   )?;
   Ok(object)
}

/// A fetch-style `{method, headers, body, multipart}`. A string body is sent as
/// it is, an `ArrayBuffer` or a view of one as its bytes, and anything else as
/// JSON. `multipart` sends `multipart/form-data` instead, as a `FormData` body
/// would.
struct Init {
   method:    String,
   headers:   Vec<(String, String)>,
   body:      Option<Vec<u8>>,
   multipart: bool,
}

/// One part of a `multipart/form-data` body: a text field, or a file with
/// the name and type a `File` would give it.
#[derive(Debug, PartialEq, Eq)]
struct Part {
   name:         String,
   content:      Vec<u8>,
   filename:     Option<String>,
   content_type: Option<String>,
}

impl Part {
   fn read<'js>(ctx: &Ctx<'js>, part: &Object<'js>) -> rquickjs::Result<Self> {
      let Some(name) = part.get::<_, Option<String>>("name")? else {
         return Err(Exception::throw_type(
            ctx,
            "each multipart part needs a name",
         ));
      };
      let value = part.get::<_, Value<'js>>("value")?;
      let bytes = part.get::<_, Value<'js>>("bytes")?;
      let (content, file) = match (value.as_string(), bytes_of(&bytes)?) {
         (Some(text), None) if bytes.is_undefined() => (text.to_string()?.into_bytes(), false),
         (None, Some(bytes)) if value.is_undefined() => (bytes, true),
         _ => {
            return Err(Exception::throw_type(
               ctx,
               &format!(
                  "multipart part {name} needs either a string value or bytes (an ArrayBuffer or \
                   a view of one)"
               ),
            ));
         },
      };
      let filename = part.get::<_, Option<String>>("filename")?;
      let content_type = part.get::<_, Option<String>>("contentType")?;
      if content_type
         .as_deref()
         .is_some_and(|kind| kind.contains(['\r', '\n']))
      {
         return Err(Exception::throw_type(
            ctx,
            "a content type cannot span lines",
         ));
      }
      Ok(Self {
         name,
         content,
         // Browsers name a file part without a name "blob", and Discord
         // drops attachments without a filename.
         filename: filename.or_else(|| file.then(|| "blob".to_owned())),
         content_type: content_type.or_else(|| file.then(|| "application/octet-stream".to_owned())),
      })
   }
}

/// A field name or filename as browsers quote it in `Content-Disposition`.
fn quoted(text: &str) -> String {
   text
      .replace('"', "%22")
      .replace('\r', "%0D")
      .replace('\n', "%0A")
}

fn encode_multipart(parts: &[Part], boundary: &str) -> Vec<u8> {
   let mut body = Vec::new();
   for part in parts {
      body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
      let mut disposition = format!(
         "Content-Disposition: form-data; name=\"{}\"",
         quoted(&part.name)
      );
      if let Some(filename) = &part.filename {
         use std::fmt::Write as _;
         let _ = write!(disposition, "; filename=\"{}\"", quoted(filename));
      }
      body.extend_from_slice(disposition.as_bytes());
      body.extend_from_slice(b"\r\n");
      if let Some(kind) = &part.content_type {
         body.extend_from_slice(format!("Content-Type: {kind}\r\n").as_bytes());
      }
      body.extend_from_slice(b"\r\n");
      body.extend_from_slice(&part.content);
      body.extend_from_slice(b"\r\n");
   }
   body.extend_from_slice(format!("--{boundary}--\r\n").as_bytes());
   body
}

/// A random boundary no part contains.
fn boundary(ctx: &Ctx<'_>, parts: &[Part]) -> rquickjs::Result<String> {
   loop {
      let mut bytes = [0; 16];
      getrandom::fill(&mut bytes).map_err(|err| {
         Exception::throw_internal(ctx, &format!("the system's random source failed: {err}"))
      })?;
      let boundary = bytes
         .iter()
         .fold("----phoenix".to_owned(), |mut text, byte| {
            use std::fmt::Write as _;
            let _ = write!(text, "{byte:02x}");
            text
         });
      if !parts
         .iter()
         .any(|part| memchr::memmem::find(&part.content, boundary.as_bytes()).is_some())
      {
         return Ok(boundary);
      }
   }
}

impl Init {
   fn read<'js>(ctx: &Ctx<'js>, init: Option<Object<'js>>) -> rquickjs::Result<Self> {
      let mut out = Self {
         method:    "GET".to_owned(),
         headers:   Vec::new(),
         body:      None,
         multipart: false,
      };
      let Some(init) = init else {
         return Ok(out);
      };
      if let Some(method) = init.get::<_, Option<String>>("method")? {
         out.method = method.to_ascii_uppercase();
      }
      if let Some(headers) = init.get::<_, Option<Object<'js>>>("headers")? {
         out.headers = headers
            .props::<String, String>()
            .collect::<rquickjs::Result<_>>()?;
      }
      out.set_body(ctx, init.get("body")?)?;
      if let Some(parts) = init.get::<_, Option<Array<'js>>>("multipart")? {
         out.set_multipart(ctx, &parts)?;
      }
      Ok(out)
   }

   fn set_multipart<'js>(&mut self, ctx: &Ctx<'js>, parts: &Array<'js>) -> rquickjs::Result<()> {
      if self.body.is_some() {
         return Err(Exception::throw_type(
            ctx,
            "a request has a body or multipart, not both",
         ));
      }
      let parts = parts
         .iter::<Object<'js>>()
         .map(|part| Part::read(ctx, &part?))
         .collect::<rquickjs::Result<Vec<_>>>()?;
      let boundary = boundary(ctx, &parts)?;
      self
         .headers
         .retain(|(name, _)| !name.eq_ignore_ascii_case("content-type"));
      self.headers.push((
         "Content-Type".to_owned(),
         format!("multipart/form-data; boundary={boundary}"),
      ));
      self.body = Some(encode_multipart(&parts, &boundary));
      self.multipart = true;
      Ok(())
   }

   fn set_body<'js>(&mut self, ctx: &Ctx<'js>, body: Value<'js>) -> rquickjs::Result<()> {
      if body.is_undefined() || body.is_null() {
         return Ok(());
      }
      if self.multipart {
         return Err(Exception::throw_type(
            ctx,
            "a request has a body or multipart, not both",
         ));
      }
      if let Some(text) = body.as_string() {
         self.body = Some(text.to_string()?.into_bytes());
         return Ok(());
      }
      if let Some(bytes) = bytes_of(&body)? {
         self.body = Some(bytes);
         return Ok(());
      }
      if !self
         .headers
         .iter()
         .any(|(name, _)| name.eq_ignore_ascii_case("content-type"))
      {
         self
            .headers
            .push(("Content-Type".to_owned(), "application/json".to_owned()));
      }
      self.body = ctx
         .json_stringify(body)?
         .map(|json| json.to_string())
         .transpose()?
         .map(String::into_bytes);
      Ok(())
   }
}

/// Sends the request on its own thread, so neither the gateway nor the UI
/// waits on the network, and returns a promise that settles when it answers.
pub fn start_fetch<'js>(
   ctx: &Ctx<'js>,
   plugin: &str,
   url: String,
   init: Option<Object<'js>>,
) -> rquickjs::Result<rquickjs::Promise<'js>> {
   let Init {
      method,
      headers,
      body,
      ..
   } = Init::read(ctx, init)?;
   let request = fetch::Request {
      url,
      method,
      headers,
      body,
   };
   in_background(ctx, plugin, move || {
      Settlement::Fetch(fetch::send(&request))
   })
}

fn send<'js>(
   ctx: &Ctx<'js>,
   plugin: &str,
   permissions: &Permissions,
   path: String,
   init: Init,
) -> rquickjs::Result<rquickjs::Promise<'js>> {
   allow(ctx, permissions, &init.method, &path)?;
   in_background(ctx, plugin, move || {
      Settlement::Discord(discord::send(
         &init.method,
         &path,
         init.headers,
         init.body.unwrap_or_default(),
      ))
   })
}

fn allow(
   ctx: &Ctx<'_>,
   permissions: &Permissions,
   method: &str,
   path: &str,
) -> rquickjs::Result<()> {
   if permissions.allows(Permission::Discord) {
      return Ok(());
   }
   Err(Exception::throw_message(
      ctx,
      &format!("{method} {path}: add discord to the plugin's // @permissions line"),
   ))
}

/// `phoenix.discord.command(name, args)`, one of the client's named commands.
fn add_command<'js>(
   ctx: &Ctx<'js>,
   plugin: &str,
   object: &Object<'js>,
   permissions: &Arc<Permissions>,
) -> rquickjs::Result<()> {
   let granted = Arc::clone(permissions);
   let owner = plugin.to_owned();
   object.set(
      "command",
      Function::new(
         ctx.clone(),
         move |ctx: Ctx<'js>, name: String, args: Opt<Object<'js>>| {
            allow(&ctx, &granted, "command", &name)?;
            let args = match args.0 {
               Some(args) => {
                  ctx.json_stringify(args)?
                     .map_or_else(|| Ok("{}".to_owned()), |json| json.to_string())?
               },
               None => "{}".to_owned(),
            };
            in_background(&ctx, &owner, move || {
               Settlement::Command(discord::command(&name, &args))
            })
         },
      )?,
   )
}

/// `phoenix.discord`, Discord's API on the app's own client and session.
///
/// It has `request(path, init)`, `get` and `delete(path, init)`, `post`, `put`
/// and `patch(path, body, init)`, `command(name, args)`, and
/// `onRequest(filter, handler)`.
pub fn discord_object<'js>(
   ctx: &Ctx<'js>,
   plugin: &str,
   permissions: &Arc<Permissions>,
) -> rquickjs::Result<Object<'js>> {
   let object = Object::new(ctx.clone())?;
   add_discord_hooks(ctx, plugin, &object, permissions)?;
   let granted = Arc::clone(permissions);
   let owner = plugin.to_owned();
   object.set(
      "authorize",
      Function::new(ctx.clone(), move |ctx: Ctx<'js>, options: Object<'js>| {
         allow(&ctx, &granted, "POST", "/oauth2/authorize")?;
         let client_id = options.get::<_, Option<String>>("clientId")?;
         let redirect_uri = options.get::<_, Option<String>>("redirectUri")?;
         let (Some(client_id), Some(redirect_uri)) = (client_id, redirect_uri) else {
            return Err(Exception::throw_type(
               &ctx,
               "authorize needs clientId and redirectUri",
            ));
         };
         let request = discord::Authorization {
            client_id,
            redirect_uri,
            scopes: options
               .get::<_, Option<Vec<String>>>("scopes")?
               .unwrap_or_else(|| vec!["identify".to_owned()]),
            response_type: options
               .get::<_, Option<String>>("responseType")?
               .unwrap_or_else(|| "code".to_owned()),
         };
         in_background(&ctx, &owner, move || {
            Settlement::Text(discord::authorize(&request))
         })
      })?,
   )?;
   let granted = Arc::clone(permissions);
   let owner = plugin.to_owned();
   object.set(
      "me",
      Function::new(ctx.clone(), move |ctx: Ctx<'js>| {
         allow(&ctx, &granted, "GET", "/users/@me")?;
         let files = state().files_dir();
         in_background(&ctx, &owner, move || {
            Settlement::Json(store::database(&files).and_then(|db| store::meta(&db, "me")))
         })
      })?,
   )?;
   add_command(ctx, plugin, &object, permissions)?;
   let granted = Arc::clone(permissions);
   let owner = plugin.to_owned();
   object.set(
      "request",
      Function::new(
         ctx.clone(),
         move |ctx: Ctx<'js>, path: String, init: Opt<Object<'js>>| {
            send(&ctx, &owner, &granted, path, Init::read(&ctx, init.0)?)
         },
      )?,
   )?;
   for verb in ["GET", "DELETE"] {
      let granted = Arc::clone(permissions);
      let owner = plugin.to_owned();
      object.set(
         verb.to_ascii_lowercase(),
         Function::new(
            ctx.clone(),
            move |ctx: Ctx<'js>, path: String, init: Opt<Object<'js>>| {
               let mut init = Init::read(&ctx, init.0)?;
               verb.clone_into(&mut init.method);
               send(&ctx, &owner, &granted, path, init)
            },
         )?,
      )?;
   }
   for verb in ["POST", "PUT", "PATCH"] {
      let granted = Arc::clone(permissions);
      let owner = plugin.to_owned();
      object.set(
         verb.to_ascii_lowercase(),
         Function::new(
            ctx.clone(),
            move |ctx: Ctx<'js>, path: String, body: Opt<Value<'js>>, init: Opt<Object<'js>>| {
               let mut init = Init::read(&ctx, init.0)?;
               verb.clone_into(&mut init.method);
               if let Some(body) = body.0 {
                  init.set_body(&ctx, body)?;
               }
               send(&ctx, &owner, &granted, path, init)
            },
         )?,
      )?;
   }
   Ok(object)
}

#[cfg(test)]
mod tests {
   use rquickjs::{
      Context,
      Runtime,
   };

   use super::*;

   fn body_of(code: &str) -> (Option<Vec<u8>>, Vec<(String, String)>) {
      let runtime = Runtime::new().unwrap();
      let context = Context::full(&runtime).unwrap();
      context.with(|ctx| {
         let init: Object<'_> = ctx.eval(code).unwrap();
         let init = Init::read(&ctx, Some(init)).unwrap();
         (init.body, init.headers)
      })
   }

   #[test]
   fn multipart_bodies_encode_fields_and_files() {
      let (body, headers) = body_of(
         "({ method: 'POST', headers: { 'content-type': 'text/plain', 'X-A': '1' }, multipart: [ \
          { name: 'payload_json', value: '{\"content\":\"hi\"}', contentType: 'application/json' \
          }, { name: 'files[0]', bytes: new Uint8Array([0, 255, 13, 10]), filename: 'a\"b.png', \
          contentType: 'image/png' }, { name: 'raw', bytes: new Uint8Array([1]).buffer }, { name: \
          'note', value: 'line\\r\\nnext' } ] })",
      );
      let kind = &headers
         .iter()
         .find(|(name, _)| name.eq_ignore_ascii_case("content-type"))
         .unwrap()
         .1;
      assert_eq!(headers.len(), 2);
      let boundary = kind.strip_prefix("multipart/form-data; boundary=").unwrap();
      assert_eq!(boundary.len(), "----phoenix".len() + 32);
      let mut expected = Vec::new();
      for chunk in [
         &b"--B\r\nContent-Disposition: form-data; name=\"payload_json\"\r\n\
            Content-Type: application/json\r\n\r\n{\"content\":\"hi\"}\r\n"[..],
         b"--B\r\nContent-Disposition: form-data; name=\"files[0]\"; filename=\"a%22b.png\"\r\n\
            Content-Type: image/png\r\n\r\n\x00\xff\r\n\r\n",
         b"--B\r\nContent-Disposition: form-data; name=\"raw\"; filename=\"blob\"\r\n\
            Content-Type: application/octet-stream\r\n\r\n\x01\r\n",
         b"--B\r\nContent-Disposition: form-data; name=\"note\"\r\n\r\nline\r\nnext\r\n",
         b"--B--\r\n",
      ] {
         expected.extend_from_slice(chunk);
      }
      let (mut wanted, mut rest) = (Vec::new(), &expected[..]);
      while let Some(at) = memchr::memmem::find(rest, b"--B") {
         wanted.extend_from_slice(&rest[..at]);
         wanted.extend_from_slice(format!("--{boundary}").as_bytes());
         rest = &rest[at + 3..];
      }
      wanted.extend_from_slice(rest);
      assert_eq!(body.unwrap(), wanted);
   }

   #[test]
   fn multipart_parts_are_checked() {
      let runtime = Runtime::new().unwrap();
      let context = Context::full(&runtime).unwrap();
      context.with(|ctx| {
         for code in [
            "({ body: 'x', multipart: [] })",
            "({ multipart: [{ value: 'no name' }] })",
            "({ multipart: [{ name: 'both', value: 'a', bytes: new Uint8Array(1) }] })",
            "({ multipart: [{ name: 'neither' }] })",
            "({ multipart: [{ name: 'n', value: 'a', contentType: 'text/plain\\r\\nX: y' }] })",
         ] {
            let init: Object<'_> = ctx.eval(code).unwrap();
            assert!(Init::read(&ctx, Some(init)).is_err(), "{code}");
         }
      });
   }

   #[test]
   fn binary_bodies_are_sent_as_their_bytes() {
      let (body, headers) = body_of("({ method: 'PUT', body: new Uint8Array([0, 255, 7]) })");
      assert_eq!(body.as_deref(), Some(&[0, 255, 7][..]));
      assert_eq!(headers, Vec::<(String, String)>::new());
      let (body, _) = body_of("({ body: new Uint16Array([1, 2]).buffer })");
      assert_eq!(body.map(|body| body.len()), Some(4));
      let (body, _) =
         body_of("({ body: new DataView(new Uint8Array([9, 8, 7, 6]).buffer, 1, 2) })");
      assert_eq!(body.as_deref(), Some(&[8, 7][..]));
      let (body, headers) = body_of("({ body: { a: 1 } })");
      assert_eq!(body.as_deref(), Some(&br#"{"a":1}"#[..]));
      assert_eq!(headers, [(
         "Content-Type".to_owned(),
         "application/json".to_owned()
      )]);
   }
}
