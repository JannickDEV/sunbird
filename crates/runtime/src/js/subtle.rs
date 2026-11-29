//! `crypto.subtle`, the part of the Web Crypto API that encryption plugins
//! ported from other client mods use: digests, HMAC, AES-GCM, AES-CBC and
//! PBKDF2, all with secret keys.
//!
//! Keys are objects of a Rust class, so a plugin cannot forge one or read the
//! secret of a key it imported as non-extractable. PBKDF2 runs on a worker
//! thread, since enough iterations take longer than the engine's budget.

use aes_gcm::{
   AeadInPlace,
   AesGcm,
   KeyInit,
   aead::{
      consts::{
         U12,
         U16,
      },
      generic_array::GenericArray,
   },
};
use cbc::cipher::{
   BlockDecryptMut,
   BlockEncryptMut,
   KeyIvInit,
   block_padding::Pkcs7,
};
use hmac::{
   Hmac,
   Mac,
};
use rquickjs::{
   ArrayBuffer,
   Class,
   Ctx,
   Exception,
   FromJs,
   Function,
   JsLifetime,
   Object,
   Promise,
   Value,
   class::{
      JsClass,
      Readable,
      Trace,
      Tracer,
   },
   convert::Coerced,
   function::{
      Constructor,
      Rest,
      This,
   },
};
use sha1::Sha1;
use sha2::{
   Digest,
   Sha256,
   Sha384,
   Sha512,
};

use crate::js::{
   background::{
      Settlement,
      in_background,
   },
   web::{
      bytes_of,
      freeze,
   },
};

/// The most PBKDF2 iterations one derivation runs. Each holds a worker thread
/// that cannot be cancelled, and 10 million SHA-512 rounds take seconds on a
/// phone, far past the 600000 OWASP suggests.
const MOST_ITERATIONS: u32 = 10_000_000;

/// The most bits one derivation returns, so a mistyped length cannot ask a
/// worker to fill gigabytes.
const MOST_DERIVED_BITS: usize = 65_536;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Hash {
   Sha1,
   Sha256,
   Sha384,
   Sha512,
}

/// Runs `$body` with `$digest` naming the digest type of `$hash`.
macro_rules! with_digest {
   ($hash:expr, $digest:ident => $body:expr) => {
      match $hash {
         Hash::Sha1 => {
            type $digest = Sha1;
            $body
         },
         Hash::Sha256 => {
            type $digest = Sha256;
            $body
         },
         Hash::Sha384 => {
            type $digest = Sha384;
            $body
         },
         Hash::Sha512 => {
            type $digest = Sha512;
            $body
         },
      }
   };
}

impl Hash {
   fn parse(name: &str) -> Option<Self> {
      match name.to_ascii_uppercase().as_str() {
         "SHA-1" => Some(Self::Sha1),
         "SHA-256" => Some(Self::Sha256),
         "SHA-384" => Some(Self::Sha384),
         "SHA-512" => Some(Self::Sha512),
         _ => None,
      }
   }

   const fn name(self) -> &'static str {
      match self {
         Self::Sha1 => "SHA-1",
         Self::Sha256 => "SHA-256",
         Self::Sha384 => "SHA-384",
         Self::Sha512 => "SHA-512",
      }
   }

   /// The JWK `alg` of an HMAC key with this hash.
   const fn jwk(self) -> &'static str {
      match self {
         Self::Sha1 => "HS1",
         Self::Sha256 => "HS256",
         Self::Sha384 => "HS384",
         Self::Sha512 => "HS512",
      }
   }

   /// The hash's block size, which is the length of an HMAC key generated
   /// without one.
   const fn block_bits(self) -> usize {
      match self {
         Self::Sha1 | Self::Sha256 => 512,
         Self::Sha384 | Self::Sha512 => 1024,
      }
   }

   fn digest(self, data: &[u8]) -> Vec<u8> {
      with_digest!(self, D => D::digest(data).to_vec())
   }

   fn sign(self, key: &[u8], data: &[u8]) -> Option<Vec<u8>> {
      with_digest!(self, D => {
         let mut mac = <Hmac<D> as Mac>::new_from_slice(key).ok()?;
         mac.update(data);
         Some(mac.finalize().into_bytes().to_vec())
      })
   }

   fn verify(self, key: &[u8], data: &[u8], signature: &[u8]) -> bool {
      with_digest!(self, D => {
         <Hmac<D> as Mac>::new_from_slice(key).is_ok_and(|mut mac| {
            mac.update(data);
            mac.verify_slice(signature).is_ok()
         })
      })
   }

   fn pbkdf2(self, password: &[u8], salt: &[u8], iterations: u32, out: &mut [u8]) {
      with_digest!(self, D => pbkdf2::pbkdf2_hmac::<D>(password, salt, iterations, out));
   }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Kind {
   Hmac(Hash),
   AesGcm,
   AesCbc,
   Pbkdf2,
}

impl Kind {
   const fn name(self) -> &'static str {
      match self {
         Self::Hmac(_) => "HMAC",
         Self::AesGcm => "AES-GCM",
         Self::AesCbc => "AES-CBC",
         Self::Pbkdf2 => "PBKDF2",
      }
   }

   const fn usages(self) -> &'static [Usage] {
      match self {
         Self::Hmac(_) => &[Usage::Sign, Usage::Verify],
         Self::AesGcm | Self::AesCbc => {
            &[
               Usage::Encrypt,
               Usage::Decrypt,
               Usage::WrapKey,
               Usage::UnwrapKey,
            ]
         },
         Self::Pbkdf2 => &[Usage::DeriveKey, Usage::DeriveBits],
      }
   }

   /// The JWK `alg` of a key of this kind with `bytes` of secret.
   fn jwk(self, bytes: usize) -> Option<String> {
      match self {
         Self::Hmac(hash) => Some(hash.jwk().to_owned()),
         Self::AesGcm => Some(format!("A{}GCM", bytes * 8)),
         Self::AesCbc => Some(format!("A{}CBC", bytes * 8)),
         Self::Pbkdf2 => None,
      }
   }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Usage {
   Encrypt,
   Decrypt,
   Sign,
   Verify,
   DeriveKey,
   DeriveBits,
   WrapKey,
   UnwrapKey,
}

impl Usage {
   const ALL: [Self; 8] = [
      Self::Encrypt,
      Self::Decrypt,
      Self::Sign,
      Self::Verify,
      Self::DeriveKey,
      Self::DeriveBits,
      Self::WrapKey,
      Self::UnwrapKey,
   ];

   const fn name(self) -> &'static str {
      match self {
         Self::Encrypt => "encrypt",
         Self::Decrypt => "decrypt",
         Self::Sign => "sign",
         Self::Verify => "verify",
         Self::DeriveKey => "deriveKey",
         Self::DeriveBits => "deriveBits",
         Self::WrapKey => "wrapKey",
         Self::UnwrapKey => "unwrapKey",
      }
   }

   fn parse(name: &str) -> Option<Self> {
      Self::ALL.into_iter().find(|usage| usage.name() == name)
   }
}

/// A `CryptoKey`. Its secret stays in Rust, and the fields plugins read are
/// frozen copies on the object.
pub struct Key {
   kind:        Kind,
   secret:      Vec<u8>,
   extractable: bool,
   usages:      Vec<Usage>,
}

impl<'js> Trace<'js> for Key {
   fn trace<'a>(&self, _tracer: Tracer<'a, 'js>) {}
}

// SAFETY: a key holds no JS values, so it outlives any lifetime the same way.
unsafe impl JsLifetime<'_> for Key {
   type Changed<'to> = Self;
}

impl<'js> JsClass<'js> for Key {
   type Mutable = Readable;

   const NAME: &'static str = "CryptoKey";

   /// Every plugin's keys share it, so it is frozen like the other shared
   /// prototypes.
   fn prototype(ctx: &Ctx<'js>) -> rquickjs::Result<Option<Object<'js>>> {
      let prototype = Object::new(ctx.clone())?;
      freeze(ctx, &prototype.clone().into_value())?;
      Ok(Some(prototype))
   }

   fn constructor(_ctx: &Ctx<'js>) -> rquickjs::Result<Option<Constructor<'js>>> {
      Ok(None)
   }
}

/// A rejection as the web gives it: a `TypeError`, or the `DOMException` a
/// browser would reject with.
struct Failure {
   name:    &'static str,
   message: String,
}

enum Fault {
   Js(rquickjs::Error),
   Web(Failure),
}

impl From<rquickjs::Error> for Fault {
   fn from(err: rquickjs::Error) -> Self {
      Self::Js(err)
   }
}

type Done<T> = Result<T, Fault>;

fn fail<T>(name: &'static str, message: impl Into<String>) -> Done<T> {
   Err(Fault::Web(Failure {
      name,
      message: message.into(),
   }))
}

const TYPE: &str = "TypeError";
const NOT_SUPPORTED: &str = "NotSupportedError";
const SYNTAX: &str = "SyntaxError";
const DATA: &str = "DataError";
const INVALID_ACCESS: &str = "InvalidAccessError";
const OPERATION: &str = "OperationError";

fn rejection<'js>(ctx: &Ctx<'js>, failure: &Failure) -> rquickjs::Result<Value<'js>> {
   if failure.name == TYPE {
      return ctx
         .globals()
         .get::<_, Constructor<'js>>("TypeError")?
         .construct((failure.message.as_str(),));
   }
   if let Some(exception) = ctx
      .globals()
      .get::<_, Option<Constructor<'js>>>("DOMException")?
   {
      return exception.construct((failure.message.as_str(), failure.name));
   }
   // A `QuickJS` build without `DOMException` gets an `Error` of that name.
   let error = Exception::from_message(ctx.clone(), &failure.message)?.into_object();
   error.set("name", failure.name)?;
   Ok(error.into_value())
}

/// What an operation settles with: a value now, or a promise a worker thread
/// settles.
enum Answer<'js> {
   Now(Value<'js>),
   Later(Promise<'js>),
}

fn arg<'js>(ctx: &Ctx<'js>, args: &[Value<'js>], index: usize) -> Value<'js> {
   args
      .get(index)
      .cloned()
      .unwrap_or_else(|| Value::new_undefined(ctx.clone()))
}

fn buffer<'js>(ctx: &Ctx<'js>, bytes: Vec<u8>) -> rquickjs::Result<Value<'js>> {
   ArrayBuffer::new(ctx.clone(), bytes).map(ArrayBuffer::into_value)
}

/// The bytes of a `BufferSource` argument.
fn data(value: &Value<'_>, what: &str) -> Done<Vec<u8>> {
   bytes_of(value)?.map_or_else(
      || {
         fail(
            TYPE,
            format!("{what} must be an ArrayBuffer or a view of one"),
         )
      },
      Ok,
   )
}

/// An algorithm given as its name or as `{name, ...params}`.
struct Algorithm<'js> {
   name:   String,
   params: Option<Object<'js>>,
}

impl<'js> Algorithm<'js> {
   fn read(value: &Value<'js>) -> Done<Self> {
      if let Some(name) = value.as_string() {
         return Ok(Self {
            name:   name.to_string()?.to_ascii_uppercase(),
            params: None,
         });
      }
      let Some(params) = value.as_object() else {
         return fail(TYPE, "an algorithm is a name or an object with a name");
      };
      let Some(name) = params.get::<_, Option<String>>("name")? else {
         return fail(TYPE, "the algorithm has no name");
      };
      Ok(Self {
         name:   name.to_ascii_uppercase(),
         params: Some(params.clone()),
      })
   }

   fn get(&self, field: &str) -> Done<Value<'js>> {
      match &self.params {
         Some(params) => Ok(params.get(field)?),
         None => fail(TYPE, format!("{} needs {field}", self.name)),
      }
   }

   fn bytes(&self, field: &str) -> Done<Vec<u8>> {
      let value = self.get(field)?;
      if value.is_undefined() {
         return fail(TYPE, format!("{} needs {field}", self.name));
      }
      data(&value, field)
   }

   fn optional_bytes(&self, field: &str) -> Done<Option<Vec<u8>>> {
      let Some(params) = &self.params else {
         return Ok(None);
      };
      let value = params.get::<_, Value<'js>>(field)?;
      if value.is_undefined() {
         return Ok(None);
      }
      data(&value, field).map(Some)
   }

   fn number(&self, field: &str) -> Done<Option<f64>> {
      let Some(params) = &self.params else {
         return Ok(None);
      };
      let value = params.get::<_, Value<'js>>(field)?;
      if value.is_undefined() {
         return Ok(None);
      }
      match value.as_number() {
         Some(number) if number.is_finite() && number >= 0.0 && number.fract() == 0.0 => {
            Ok(Some(number))
         },
         _ => fail(TYPE, format!("{field} must be a whole number")),
      }
   }

   fn hash(&self) -> Done<Hash> {
      let value = self.get("hash")?;
      if value.is_undefined() {
         return fail(TYPE, format!("{} needs a hash", self.name));
      }
      let hash = Self::read(&value)?;
      Hash::parse(&hash.name).map_or_else(
         || {
            fail(
               NOT_SUPPORTED,
               format!("the hash {} is not supported", hash.name),
            )
         },
         Ok,
      )
   }

   /// What kind of key it names, and the key length in bits it asks for.
   fn kind(&self) -> Done<(Kind, Option<usize>)> {
      let length = self.number("length")?;
      #[expect(
         clippy::cast_possible_truncation,
         clippy::cast_sign_loss,
         reason = "checked to be a whole number, and lengths past usize fail the length checks"
      )]
      let length = length.map(|length| length as usize);
      match self.name.as_str() {
         "HMAC" => Ok((Kind::Hmac(self.hash()?), length)),
         "AES-GCM" => Ok((Kind::AesGcm, length)),
         "AES-CBC" => Ok((Kind::AesCbc, length)),
         "PBKDF2" => Ok((Kind::Pbkdf2, None)),
         other => fail(NOT_SUPPORTED, format!("{other} keys are not supported")),
      }
   }
}

/// The usages a key of `kind` may get, from a plugin's array.
fn usages<'js>(ctx: &Ctx<'js>, value: &Value<'js>, kind: Kind) -> Done<Vec<Usage>> {
   let Some(array) = value.as_array() else {
      return fail(TYPE, "key usages must be an array");
   };
   let mut usages = Vec::new();
   for name in array.iter::<Value<'js>>() {
      let name = Coerced::<String>::from_js(ctx, name?)?.0;
      let Some(usage) = Usage::parse(&name) else {
         return fail(TYPE, format!("{name} is not a key usage"));
      };
      if !kind.usages().contains(&usage) {
         return fail(SYNTAX, format!("{} keys cannot {name}", kind.name()));
      }
      if !usages.contains(&usage) {
         usages.push(usage);
      }
   }
   if usages.is_empty() {
      return fail(SYNTAX, "a secret key needs at least one usage");
   }
   Ok(usages)
}

fn truthy<'js>(ctx: &Ctx<'js>, value: Value<'js>) -> rquickjs::Result<bool> {
   Coerced::<bool>::from_js(ctx, value).map(|coerced| coerced.0)
}

/// Checks `secret` fits a key of `kind`, and `length` if one was asked for.
fn check_length(kind: Kind, secret: &[u8], length: Option<usize>) -> Done<()> {
   match kind {
      Kind::AesGcm | Kind::AesCbc if ![16, 24, 32].contains(&secret.len()) => {
         fail(DATA, "AES keys are 128, 192 or 256 bits")
      },
      Kind::Hmac(_) if secret.is_empty() => fail(DATA, "an HMAC key cannot be empty"),
      Kind::Hmac(_) | Kind::AesGcm | Kind::AesCbc
         if length.is_some_and(|length| length != secret.len() * 8) =>
      {
         fail(DATA, "the key's length does not match its data")
      },
      _ => Ok(()),
   }
}

fn key_object<'js>(ctx: &Ctx<'js>, key: Key) -> rquickjs::Result<Value<'js>> {
   let algorithm = Object::new(ctx.clone())?;
   algorithm.set("name", key.kind.name())?;
   match key.kind {
      Kind::Hmac(hash) => {
         let named = Object::new(ctx.clone())?;
         named.set("name", hash.name())?;
         algorithm.set("hash", named)?;
         algorithm.set("length", key.secret.len() * 8)?;
      },
      Kind::AesGcm | Kind::AesCbc => algorithm.set("length", key.secret.len() * 8)?,
      Kind::Pbkdf2 => {},
   }
   let usages = key
      .usages
      .iter()
      .map(|usage| usage.name())
      .collect::<Vec<_>>();
   let extractable = key.extractable;
   let object = Class::instance(ctx.clone(), key)?;
   object.set("type", "secret")?;
   object.set("extractable", extractable)?;
   object.set("algorithm", algorithm)?;
   object.set("usages", usages)?;
   let object = object.into_value();
   freeze(ctx, &object)?;
   Ok(object)
}

/// The key a plugin passed, checked to be for `kind` (by name, as the web
/// compares them) and to allow `usage`.
fn key_for(value: &Value<'_>, algorithm: &str, usage: Usage) -> Done<(Kind, Vec<u8>)> {
   let Ok(key) = Class::<Key>::from_value(value) else {
      return fail(TYPE, "expected a CryptoKey");
   };
   let key = key.borrow();
   if key.kind.name() != algorithm {
      return fail(
         INVALID_ACCESS,
         format!("the key is for {}, not {algorithm}", key.kind.name()),
      );
   }
   if !key.usages.contains(&usage) {
      return fail(INVALID_ACCESS, format!("the key cannot {}", usage.name()));
   }
   Ok((key.kind, key.secret.clone()))
}

fn base64url(bytes: &[u8]) -> String {
   const DIGITS: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
   let mut text = String::with_capacity(bytes.len().div_ceil(3) * 4);
   for chunk in bytes.chunks(3) {
      let word = chunk.iter().enumerate().fold(0u32, |word, (at, &byte)| {
         word | u32::from(byte) << (16 - 8 * at)
      });
      for at in 0..=chunk.len() {
         text.push(char::from(DIGITS[(word >> (18 - 6 * at)) as usize & 63]));
      }
   }
   text
}

fn from_base64url(text: &str) -> Option<Vec<u8>> {
   let text = text.trim_end_matches('=');
   let mut bytes = Vec::with_capacity(text.len() * 3 / 4);
   let (mut word, mut bits) = (0u32, 0u32);
   for digit in text.bytes() {
      let value = match digit {
         b'A'..=b'Z' => digit - b'A',
         b'a'..=b'z' => digit - b'a' + 26,
         b'0'..=b'9' => digit - b'0' + 52,
         b'-' | b'+' => 62,
         b'_' | b'/' => 63,
         _ => return None,
      };
      word = (word << 6) | u32::from(value);
      bits += 6;
      if bits >= 8 {
         bits -= 8;
         #[expect(clippy::cast_possible_truncation, reason = "masked to one byte")]
         bytes.push((word >> bits) as u8);
         word &= (1 << bits) - 1;
      }
   }
   // A lone digit holds 6 bits, less than a byte.
   (bits < 6).then_some(bytes)
}

/// The secret of a JWK, checked against the key it is imported as.
fn jwk_secret<'js>(
   ctx: &Ctx<'js>,
   jwk: &Value<'js>,
   kind: Kind,
   extractable: bool,
   usages: &[Usage],
) -> Done<Vec<u8>> {
   let Some(jwk) = jwk.as_object() else {
      return fail(TYPE, "a jwk key is an object");
   };
   if kind == Kind::Pbkdf2 {
      return fail(NOT_SUPPORTED, "PBKDF2 keys are imported raw");
   }
   if jwk.get::<_, Option<String>>("kty")?.as_deref() != Some("oct") {
      return fail(DATA, "a secret jwk key has kty \"oct\"");
   }
   let Some(secret) = jwk
      .get::<_, Option<String>>("k")?
      .as_deref()
      .and_then(from_base64url)
   else {
      return fail(DATA, "the jwk key has no base64url k");
   };
   if let Some(alg) = jwk.get::<_, Option<String>>("alg")?
      && Some(alg.as_str()) != kind.jwk(secret.len()).as_deref()
   {
      return fail(DATA, format!("the jwk key is for {alg}"));
   }
   let wanted = if matches!(kind, Kind::Hmac(_)) {
      "sig"
   } else {
      "enc"
   };
   if let Some(used) = jwk.get::<_, Option<String>>("use")?
      && used != wanted
   {
      return fail(DATA, format!("the jwk key's use is {used}, not {wanted}"));
   }
   let ops = jwk.get::<_, Value<'js>>("key_ops")?;
   if !ops.is_undefined() {
      let Some(ops) = ops.as_array() else {
         return fail(DATA, "key_ops is an array");
      };
      let ops = ops
         .iter::<Value<'js>>()
         .map(|op| Ok(Coerced::<String>::from_js(ctx, op?)?.0))
         .collect::<rquickjs::Result<Vec<String>>>()?;
      if let Some(usage) = usages
         .iter()
         .find(|usage| !ops.iter().any(|op| op == usage.name()))
      {
         return fail(
            DATA,
            format!("the jwk key's key_ops leave out {}", usage.name()),
         );
      }
   }
   if extractable && jwk.get::<_, Option<bool>>("ext")? == Some(false) {
      return fail(DATA, "the jwk key is not extractable");
   }
   Ok(secret)
}

fn digest<'js>(ctx: &Ctx<'js>, args: &[Value<'js>]) -> Done<Answer<'js>> {
   let algorithm = Algorithm::read(&arg(ctx, args, 0))?;
   let Some(hash) = Hash::parse(&algorithm.name) else {
      return fail(
         NOT_SUPPORTED,
         format!("{} is not a supported digest", algorithm.name),
      );
   };
   let bytes = data(&arg(ctx, args, 1), "data")?;
   Ok(Answer::Now(buffer(ctx, hash.digest(&bytes))?))
}

fn import_key<'js>(ctx: &Ctx<'js>, args: &[Value<'js>]) -> Done<Answer<'js>> {
   let format = Coerced::<String>::from_js(ctx, arg(ctx, args, 0))?.0;
   let algorithm = Algorithm::read(&arg(ctx, args, 2))?;
   let (kind, length) = algorithm.kind()?;
   let extractable = truthy(ctx, arg(ctx, args, 3))?;
   let usages = usages(ctx, &arg(ctx, args, 4), kind)?;
   if kind == Kind::Pbkdf2 && extractable {
      return fail(SYNTAX, "PBKDF2 keys cannot be extractable");
   }
   let secret = match format.as_str() {
      "raw" => data(&arg(ctx, args, 1), "keyData")?,
      "jwk" => jwk_secret(ctx, &arg(ctx, args, 1), kind, extractable, &usages)?,
      other => {
         return fail(
            NOT_SUPPORTED,
            format!("{other} is not a format for secret keys"),
         );
      },
   };
   check_length(kind, &secret, length)?;
   Ok(Answer::Now(key_object(ctx, Key {
      kind,
      secret,
      extractable,
      usages,
   })?))
}

fn export_key<'js>(ctx: &Ctx<'js>, args: &[Value<'js>]) -> Done<Answer<'js>> {
   let format = Coerced::<String>::from_js(ctx, arg(ctx, args, 0))?.0;
   let Ok(key) = Class::<Key>::from_value(&arg(ctx, args, 1)) else {
      return fail(TYPE, "expected a CryptoKey");
   };
   let key = key.borrow();
   if !key.extractable {
      return fail(INVALID_ACCESS, "the key is not extractable");
   }
   match format.as_str() {
      "raw" => Ok(Answer::Now(buffer(ctx, key.secret.clone())?)),
      "jwk" => {
         let jwk = Object::new(ctx.clone())?;
         jwk.set("kty", "oct")?;
         jwk.set("k", base64url(&key.secret))?;
         jwk.set("alg", key.kind.jwk(key.secret.len()))?;
         jwk.set("ext", true)?;
         jwk.set(
            "key_ops",
            key.usages
               .iter()
               .map(|usage| usage.name())
               .collect::<Vec<_>>(),
         )?;
         Ok(Answer::Now(jwk.into_value()))
      },
      other => {
         fail(
            NOT_SUPPORTED,
            format!("{other} is not a format for secret keys"),
         )
      },
   }
}

fn generate_key<'js>(ctx: &Ctx<'js>, args: &[Value<'js>]) -> Done<Answer<'js>> {
   let algorithm = Algorithm::read(&arg(ctx, args, 0))?;
   let (kind, length) = algorithm.kind()?;
   let extractable = truthy(ctx, arg(ctx, args, 1))?;
   let usages = usages(ctx, &arg(ctx, args, 2), kind)?;
   let bits = match kind {
      Kind::Hmac(hash) => {
         let bits = length.unwrap_or_else(|| hash.block_bits());
         if bits == 0 || bits % 8 != 0 || bits > MOST_DERIVED_BITS {
            return fail(OPERATION, "HMAC key lengths are whole bytes");
         }
         bits
      },
      Kind::AesGcm | Kind::AesCbc => {
         match length {
            Some(bits @ (128 | 192 | 256)) => bits,
            _ => return fail(OPERATION, "AES keys are 128, 192 or 256 bits"),
         }
      },
      Kind::Pbkdf2 => return fail(NOT_SUPPORTED, "PBKDF2 keys are imported, not generated"),
   };
   let mut secret = vec![0; bits / 8];
   if let Err(err) = getrandom::fill(&mut secret) {
      return fail(
         OPERATION,
         format!("the system's random source failed: {err}"),
      );
   }
   Ok(Answer::Now(key_object(ctx, Key {
      kind,
      secret,
      extractable,
      usages,
   })?))
}

fn sign<'js>(ctx: &Ctx<'js>, args: &[Value<'js>]) -> Done<Answer<'js>> {
   let algorithm = Algorithm::read(&arg(ctx, args, 0))?;
   let (kind, secret) = key_for(&arg(ctx, args, 1), &algorithm.name, Usage::Sign)?;
   let Kind::Hmac(hash) = kind else {
      return fail(NOT_SUPPORTED, format!("{} cannot sign", algorithm.name));
   };
   let bytes = data(&arg(ctx, args, 2), "data")?;
   let Some(signature) = hash.sign(&secret, &bytes) else {
      return fail(OPERATION, "the key does not fit HMAC");
   };
   Ok(Answer::Now(buffer(ctx, signature)?))
}

fn verify<'js>(ctx: &Ctx<'js>, args: &[Value<'js>]) -> Done<Answer<'js>> {
   let algorithm = Algorithm::read(&arg(ctx, args, 0))?;
   let (kind, secret) = key_for(&arg(ctx, args, 1), &algorithm.name, Usage::Verify)?;
   let Kind::Hmac(hash) = kind else {
      return fail(NOT_SUPPORTED, format!("{} cannot verify", algorithm.name));
   };
   let signature = data(&arg(ctx, args, 2), "signature")?;
   let bytes = data(&arg(ctx, args, 3), "data")?;
   Ok(Answer::Now(Value::new_bool(
      ctx.clone(),
      hash.verify(&secret, &bytes, &signature),
   )))
}

/// Seals or opens `data` with AES-GCM and a 128-bit tag.
fn gcm(secret: &[u8], iv: &[u8], aad: &[u8], data: &[u8], seal: bool) -> Option<Vec<u8>> {
   macro_rules! run {
      ($cipher:ty, $nonce:ty) => {{
         let cipher = AesGcm::<$cipher, $nonce>::new_from_slice(secret).ok()?;
         let nonce = GenericArray::from_slice(iv);
         let mut buffer = data.to_vec();
         if seal {
            cipher.encrypt_in_place(nonce, aad, &mut buffer).ok()?;
         } else {
            cipher.decrypt_in_place(nonce, aad, &mut buffer).ok()?;
         }
         Some(buffer)
      }};
   }
   match (secret.len(), iv.len()) {
      (16, 12) => run!(aes::Aes128, U12),
      (24, 12) => run!(aes::Aes192, U12),
      (32, 12) => run!(aes::Aes256, U12),
      (16, 16) => run!(aes::Aes128, U16),
      (24, 16) => run!(aes::Aes192, U16),
      (32, 16) => run!(aes::Aes256, U16),
      _ => None,
   }
}

/// Encrypts or decrypts `data` with AES-CBC and PKCS #7 padding.
fn cbc(secret: &[u8], iv: &[u8], data: &[u8], seal: bool) -> Option<Vec<u8>> {
   macro_rules! run {
      ($cipher:ty) => {
         if seal {
            Some(
               cbc::Encryptor::<$cipher>::new_from_slices(secret, iv)
                  .ok()?
                  .encrypt_padded_vec_mut::<Pkcs7>(data),
            )
         } else {
            cbc::Decryptor::<$cipher>::new_from_slices(secret, iv)
               .ok()?
               .decrypt_padded_vec_mut::<Pkcs7>(data)
               .ok()
         }
      };
   }
   match secret.len() {
      16 => run!(aes::Aes128),
      24 => run!(aes::Aes192),
      32 => run!(aes::Aes256),
      _ => None,
   }
}

fn cipher<'js>(ctx: &Ctx<'js>, args: &[Value<'js>], seal: bool) -> Done<Answer<'js>> {
   let algorithm = Algorithm::read(&arg(ctx, args, 0))?;
   let usage = if seal { Usage::Encrypt } else { Usage::Decrypt };
   let (kind, secret) = key_for(&arg(ctx, args, 1), &algorithm.name, usage)?;
   let bytes = data(&arg(ctx, args, 2), "data")?;
   let iv = algorithm.bytes("iv")?;
   let out = match kind {
      Kind::AesGcm => {
         match algorithm.number("tagLength")? {
            None | Some(128.0) => {},
            Some(32.0 | 64.0 | 96.0 | 104.0 | 112.0 | 120.0) => {
               return fail(NOT_SUPPORTED, "only 128-bit AES-GCM tags are supported");
            },
            Some(_) => return fail(OPERATION, "not an AES-GCM tag length"),
         }
         if iv.is_empty() {
            return fail(OPERATION, "the iv is empty");
         }
         if ![12, 16].contains(&iv.len()) {
            return fail(
               NOT_SUPPORTED,
               "only 12 and 16 byte AES-GCM ivs are supported",
            );
         }
         let aad = algorithm
            .optional_bytes("additionalData")?
            .unwrap_or_default();
         gcm(&secret, &iv, &aad, &bytes, seal)
      },
      Kind::AesCbc => {
         if iv.len() != 16 {
            return fail(OPERATION, "an AES-CBC iv is 16 bytes");
         }
         cbc(&secret, &iv, &bytes, seal)
      },
      Kind::Hmac(_) | Kind::Pbkdf2 => {
         return fail(NOT_SUPPORTED, format!("{} cannot encrypt", algorithm.name));
      },
   };
   match out {
      Some(out) => Ok(Answer::Now(buffer(ctx, out)?)),
      None if seal => fail(OPERATION, "encryption failed"),
      None => fail(OPERATION, "the data cannot be decrypted with this key"),
   }
}

/// A PBKDF2 derivation, checked and ready for a worker thread.
struct Derivation {
   hash:       Hash,
   password:   Vec<u8>,
   salt:       Vec<u8>,
   iterations: u32,
   bytes:      usize,
}

impl Derivation {
   fn read<'js>(
      ctx: &Ctx<'js>,
      args: &[Value<'js>],
      usage: Usage,
      bits: &Value<'js>,
   ) -> Done<Self> {
      let algorithm = Algorithm::read(&arg(ctx, args, 0))?;
      let (kind, password) = key_for(&arg(ctx, args, 1), &algorithm.name, usage)?;
      if kind != Kind::Pbkdf2 {
         return fail(NOT_SUPPORTED, format!("{} cannot derive", algorithm.name));
      }
      let salt = algorithm.bytes("salt")?;
      let hash = algorithm.hash()?;
      let iterations = match algorithm.number("iterations")? {
         None => return fail(TYPE, "PBKDF2 needs iterations"),
         Some(0.0) => return fail(OPERATION, "PBKDF2 needs at least one iteration"),
         Some(count) if count > f64::from(MOST_ITERATIONS) => {
            return fail(
               OPERATION,
               format!("PBKDF2 runs at most {MOST_ITERATIONS} iterations"),
            );
         },
         #[expect(
            clippy::cast_possible_truncation,
            clippy::cast_sign_loss,
            reason = "a whole number from 1 to MOST_ITERATIONS"
         )]
         Some(count) => count as u32,
      };
      let bits = match bits.as_number() {
         Some(bits) if bits.fract() == 0.0 && bits > 0.0 && bits % 8.0 == 0.0 => bits,
         _ => return fail(OPERATION, "PBKDF2 derives a positive whole number of bytes"),
      };
      #[expect(
         clippy::cast_precision_loss,
         reason = "MOST_DERIVED_BITS is far below 2^53"
      )]
      if bits > MOST_DERIVED_BITS as f64 {
         return fail(
            OPERATION,
            format!("PBKDF2 derives at most {MOST_DERIVED_BITS} bits"),
         );
      }
      #[expect(
         clippy::cast_possible_truncation,
         clippy::cast_sign_loss,
         reason = "a positive whole number up to MOST_DERIVED_BITS"
      )]
      let bytes = bits as usize / 8;
      Ok(Self {
         hash,
         password,
         salt,
         iterations,
         bytes,
      })
   }

   fn start<'js>(self, ctx: &Ctx<'js>, plugin: &str) -> rquickjs::Result<Promise<'js>> {
      in_background(ctx, plugin, move || {
         let mut out = vec![0; self.bytes];
         self
            .hash
            .pbkdf2(&self.password, &self.salt, self.iterations, &mut out);
         Settlement::Bytes(out)
      })
   }
}

fn derive_bits<'js>(ctx: &Ctx<'js>, args: &[Value<'js>], plugin: &str) -> Done<Answer<'js>> {
   let derivation = Derivation::read(ctx, args, Usage::DeriveBits, &arg(ctx, args, 2))?;
   Ok(Answer::Later(derivation.start(ctx, plugin)?))
}

fn derive_key<'js>(ctx: &Ctx<'js>, args: &[Value<'js>], plugin: &str) -> Done<Answer<'js>> {
   let derived = Algorithm::read(&arg(ctx, args, 2))?;
   let (kind, length) = derived.kind()?;
   let bits = match kind {
      Kind::AesGcm | Kind::AesCbc => {
         match length {
            Some(bits @ (128 | 192 | 256)) => bits,
            _ => return fail(OPERATION, "AES keys are 128, 192 or 256 bits"),
         }
      },
      Kind::Hmac(hash) => length.unwrap_or_else(|| hash.block_bits()),
      Kind::Pbkdf2 => return fail(NOT_SUPPORTED, "PBKDF2 keys are imported, not derived"),
   };
   let extractable = truthy(ctx, arg(ctx, args, 3))?;
   let usages = usages(ctx, &arg(ctx, args, 4), kind)?;
   let bits = Value::new_number(
      ctx.clone(),
      f64::from(u32::try_from(bits).unwrap_or(u32::MAX)),
   );
   let derivation = Derivation::read(ctx, args, Usage::DeriveKey, &bits)?;
   let promise = derivation.start(ctx, plugin)?;
   let make = Function::new(ctx.clone(), move |ctx: Ctx<'js>, bits: Value<'js>| {
      let secret = bytes_of(&bits)?.unwrap_or_default();
      key_object(&ctx, Key {
         kind,
         secret,
         extractable,
         usages: usages.clone(),
      })
   })?;
   Ok(Answer::Later(
      promise.then()?.call((This(promise.clone()), make))?,
   ))
}

/// Adds `name` to `subtle`, settling the promise it returns with what `op`
/// answers.
fn method<'js>(
   ctx: &Ctx<'js>,
   subtle: &Object<'js>,
   name: &str,
   plugin: &str,
   op: fn(&Ctx<'js>, &[Value<'js>], &str) -> Done<Answer<'js>>,
) -> rquickjs::Result<()> {
   let owner = plugin.to_owned();
   subtle.set(
      name,
      Function::new(ctx.clone(), move |ctx: Ctx<'js>, args: Rest<Value<'js>>| {
         let (promise, resolve, reject) = ctx.promise()?;
         match op(&ctx, &args.0, &owner) {
            Ok(Answer::Later(later)) => return Ok(later),
            Ok(Answer::Now(value)) => resolve.call::<_, ()>((value,))?,
            Err(Fault::Web(failure)) => reject.call::<_, ()>((rejection(&ctx, &failure)?,))?,
            Err(Fault::Js(err)) => return Err(err),
         }
         Ok::<_, rquickjs::Error>(promise)
      })?,
   )
}

/// `crypto.subtle` for `plugin`, whose PBKDF2 workers go away with it.
pub fn subtle<'js>(ctx: &Ctx<'js>, plugin: &str) -> rquickjs::Result<Object<'js>> {
   let subtle = Object::new(ctx.clone())?;
   method(ctx, &subtle, "digest", plugin, |ctx, args, _| {
      digest(ctx, args)
   })?;
   method(ctx, &subtle, "importKey", plugin, |ctx, args, _| {
      import_key(ctx, args)
   })?;
   method(ctx, &subtle, "exportKey", plugin, |ctx, args, _| {
      export_key(ctx, args)
   })?;
   method(ctx, &subtle, "generateKey", plugin, |ctx, args, _| {
      generate_key(ctx, args)
   })?;
   method(ctx, &subtle, "sign", plugin, |ctx, args, _| sign(ctx, args))?;
   method(ctx, &subtle, "verify", plugin, |ctx, args, _| {
      verify(ctx, args)
   })?;
   method(ctx, &subtle, "encrypt", plugin, |ctx, args, _| {
      cipher(ctx, args, true)
   })?;
   method(ctx, &subtle, "decrypt", plugin, |ctx, args, _| {
      cipher(ctx, args, false)
   })?;
   method(ctx, &subtle, "deriveBits", plugin, derive_bits)?;
   method(ctx, &subtle, "deriveKey", plugin, derive_key)?;
   Ok(subtle)
}

#[cfg(test)]
mod tests {
   use super::*;

   #[test]
   fn base64url_round_trips() {
      for length in 0..40u8 {
         let bytes = (0..length)
            .map(|at| at.wrapping_mul(37).wrapping_add(11))
            .collect::<Vec<_>>();
         assert_eq!(
            from_base64url(&base64url(&bytes)).as_deref(),
            Some(&bytes[..])
         );
      }
      assert_eq!(base64url(b"\xfb\xff"), "-_8");
      assert_eq!(from_base64url("-_8").as_deref(), Some(&b"\xfb\xff"[..]));
      assert_eq!(from_base64url("A"), None);
      assert_eq!(from_base64url("a b"), None);
   }
}
