pub mod background;
mod clone;
mod hooks;
pub mod http;
mod intercept;
mod lockdown;
pub mod messages;
mod settings;
mod storage;
mod subtle;
mod timers;
mod urls;
pub mod web;

use std::{
   borrow::Cow,
   cell::{
      Cell,
      RefCell,
   },
   collections::{
      BTreeMap,
      BTreeSet,
      HashMap,
      HashSet,
   },
   fs,
   hash::{
      BuildHasher,
      RandomState,
   },
   io::ErrorKind,
   sync::{
      Arc,
      atomic::{
         AtomicU64,
         Ordering,
      },
   },
   time::{
      Duration,
      Instant,
   },
};

use log::Level;
use phoenix_sigs::registry::{
   EventId,
   GatewayRegistry,
};
use rquickjs::{
   CatchResultExt,
   CaughtError,
   Context,
   Ctx,
   Exception,
   Function,
   JsLifetime,
   Object,
   Runtime,
   Value,
   function::{
      Opt,
      Rest,
   },
};

use crate::{
   Chosen,
   Error,
   Header,
   Plugin,
   PluginInfo,
   PluginState,
   STATE,
   Setting,
   State,
   discord,
   gateway,
   io_error,
   js::{
      hooks::{
         Hook,
         add_gateway_api,
         gateway_object,
      },
      http::{
         discord_object,
         start_fetch,
      },
      lockdown::lockdown,
      messages::messages_object,
      settings::{
         Definition,
         settings_object,
      },
      storage::{
         storage,
         stores_object,
      },
   },
   permissions::{
      Links,
      Permission,
      Permissions,
      UrlHost,
      url_host,
   },
   update::outdated,
};

/// How long one plugin callback or promise job runs before `QuickJS`
/// interrupts it. The hooks run on Discord's own threads, so a spinning plugin
/// freezes the app for this long.
const BUDGET: Duration = Duration::from_secs(1);

/// The heap every plugin shares. Past it allocations throw, so a runaway
/// plugin fails before Android kills Discord for its memory.
const HEAP_LIMIT: usize = 128 << 20;

/// Drains in a row that may run out of budget before [`Engine::starve`] runs.
const OVERRUNS: u32 = 3;

const SEEN_URLS: usize = 32_768;

/// The exact URLs Discord's own payloads carried. Anyone can post a link, so a
/// host seen once vouches for nothing, and a plugin may hand back only a URL
/// Discord sent. Kept by keyed hash in two generations of [`SEEN_URLS`], so a
/// flood ages old URLs out without locking new ones out.
#[derive(Default)]
struct SeenUrls {
   keys:     RandomState,
   current:  HashSet<u64>,
   previous: HashSet<u64>,
}

impl SeenUrls {
   fn insert(&mut self, url: &str) {
      if self.current.len() >= SEEN_URLS {
         self.previous = std::mem::take(&mut self.current);
      }
      self.current.insert(self.keys.hash_one(url));
   }

   fn contains(&self, url: &str) -> bool {
      let key = self.keys.hash_one(url);
      self.current.contains(&key) || self.previous.contains(&key)
   }
}

/// The name the debug shell's `phoenix` object goes by, which no plugin may
/// take, since grants are looked up by name.
const CONSOLE: &str = "console";

/// `phoenix.platform`, the client the runtime is built into.
const PLATFORM: &str = if cfg!(target_os = "android") {
   "android"
} else if cfg!(target_os = "ios") {
   "ios"
} else if cfg!(windows) {
   "windows"
} else if cfg!(target_os = "macos") {
   "macos"
} else {
   "linux"
};

pub struct Engine {
   runtime:  Runtime,
   context:  Context,
   /// The debug shell's prompt, a realm of its own so its unrestricted
   /// `phoenix` never sits in the plugins' frozen globals.
   console:  Context,
   budget:   Arc<Budget>,
   /// Drains in a row that ran out of budget with jobs left.
   overruns: Cell<u32>,
   plugins:  BTreeMap<String, Loaded>,
}

/// The deadline `QuickJS`'s interrupt handler checks, which every entry into
/// the engine and every plugin callback pushes out to [`BUDGET`] from now.
struct Budget {
   origin:   Instant,
   deadline: AtomicU64,
}

impl Budget {
   fn nanos(&self) -> u64 {
      u64::try_from(self.origin.elapsed().as_nanos()).unwrap_or(u64::MAX)
   }

   fn restart(&self) {
      let budget = u64::try_from(BUDGET.as_nanos()).unwrap_or(u64::MAX);
      self
         .deadline
         .store(self.nanos().saturating_add(budget), Ordering::Relaxed);
   }

   fn spent(&self) -> bool {
      self.nanos() > self.deadline.load(Ordering::Relaxed)
   }
}

#[derive(Clone)]
struct Loaded {
   source: String,
   origin: Origin,
   state:  PluginState,
}

#[derive(Clone)]
enum Origin {
   Bundled,
   /// Read from `home/plugins`, so the user can delete it.
   Installed,
   /// Installed over a bundled plugin, whose source is put back when the copy
   /// is uninstalled.
   Replacing(String),
}

impl Loaded {
   const fn new(source: String, origin: Origin) -> Self {
      Self {
         source,
         origin,
         state: PluginState::Off,
      }
   }

   fn install(&mut self, source: String) {
      let old = std::mem::replace(&mut self.source, source);
      if matches!(self.origin, Origin::Bundled) {
         self.origin = Origin::Replacing(old);
      }
   }
}

type ChosenMap = BTreeMap<String, BTreeMap<String, Chosen>>;

/// Which plugins the user turned off or on against their default and how
/// they set each plugin's settings, kept in `home/plugins.json`.
#[derive(serde::Serialize, serde::Deserialize)]
struct Choices<'a> {
   #[serde(default)]
   disabled:     BTreeSet<String>,
   #[serde(default)]
   enabled:      BTreeSet<String>,
   #[serde(default)]
   settings:     Cow<'a, ChosenMap>,
   #[serde(default)]
   staff:        bool,
   #[serde(default)]
   remote_shell: bool,
}

impl Default for Choices<'_> {
   fn default() -> Self {
      Self {
         disabled:     BTreeSet::new(),
         enabled:      BTreeSet::new(),
         settings:     Cow::Owned(BTreeMap::new()),
         staff:        false,
         remote_shell: false,
      }
   }
}

pub enum Before {
   Keep,
   Drop,
   Replace(String),
}

/// What plugins registered, kept in the runtime's userdata next to the
/// platform's own.
///
/// Callbacks stay JS values owned by the runtime, and the only thing plugins
/// can reach is their own `phoenix` object.
pub struct Registry<'js> {
   budget:             Arc<Budget>,
   handles:            Vec<(EventId, String, Object<'js>)>,
   hooks:              RefCell<HashMap<EventId, Vec<Hook<'js>>>>,
   defined:            RefCell<BTreeMap<String, Vec<Definition<'js>>>>,
   /// Kept across unloads, so a reloaded plugin sees what the user chose.
   chosen:             RefCell<ChosenMap>,
   /// `phoenix.onUnload` callbacks, run when the plugin is turned off,
   /// reloaded or removed.
   unloads:            RefCell<HashMap<String, Vec<Function<'js>>>>,
   /// The plugin, resolve and reject of each promise a worker thread will
   /// settle, by id.
   pending:            RefCell<HashMap<u64, (String, Function<'js>, Function<'js>)>>,
   /// `phoenix.discord.onRequest` interceptors, by id.
   request_hooks:      RefCell<HashMap<u64, (String, Function<'js>)>>,
   /// `phoenix.discord.onResponse` interceptors, by id.
   response_hooks:     RefCell<HashMap<u64, (String, Function<'js>)>>,
   gateway_send_hooks: RefCell<HashMap<u64, (String, Function<'js>)>>,
   /// What each loaded plugin may reach, for the checks platform code makes by
   /// plugin name.
   granted:            RefCell<HashMap<String, Arc<Permissions>>>,
   seen:               RefCell<SeenUrls>,
   /// `phoenix.messages.onSend` interceptors in registration order, by id.
   pub interceptors:   RefCell<Vec<(u64, String, Function<'js>)>>,
   /// `setTimeout` and `setInterval` timers, by id.
   timers:             RefCell<HashMap<u64, timers::Timer<'js>>>,
}

// SAFETY: every field is bound to 'js, and Changed swaps exactly that lifetime.
unsafe impl<'js> JsLifetime<'js> for Registry<'js> {
   type Changed<'to> = Registry<'to>;
}

/// The web names each plugin gets as parameters of its own, in the order
/// [`compile`] declares them: code ported from other client mods calls
/// `setTimeout` or `console.log` as it would in a browser.
const WEB_NAMES: [&str; 11] = [
   "setTimeout",
   "clearTimeout",
   "setInterval",
   "clearInterval",
   "TextEncoder",
   "TextDecoder",
   "crypto",
   "console",
   "URL",
   "URLSearchParams",
   "structuredClone",
];

/// A plugin's source as the body of a function of its `phoenix` object and
/// the [`WEB_NAMES`].
///
/// The realm's `Function` constructor parses it as a function body, so the
/// source cannot close the function early and declare script-level bindings
/// every other plugin's free names would resolve to. The source sits in a
/// function of its own inside that one, so a plugin declaring its own
/// `console` or `crypto` shadows the web name instead of failing to parse.
pub fn compile<'js>(ctx: &Ctx<'js>, source: &str) -> rquickjs::Result<Function<'js>> {
   let mut args = vec!["phoenix".to_owned()];
   args.extend(WEB_NAMES.map(str::to_owned));
   args.push(format!("return (function (phoenix) {{\n{source}\n}})(phoenix);"));
   ctx.globals()
      .get::<_, rquickjs::function::Constructor<'js>>("Function")?
      .construct((Rest(args),))
}

/// The values of the [`WEB_NAMES`] for `plugin`, whose `console` writes
/// through `phoenix.log`.
fn web_names<'js>(
   ctx: &Ctx<'js>,
   plugin: &str,
   phoenix: &Object<'js>,
) -> rquickjs::Result<Vec<Value<'js>>> {
   let names = Object::new(ctx.clone())?;
   timers::add_timers(ctx, plugin, &names)?;
   web::add_web(ctx, plugin, &names, &phoenix.get::<_, Object<'js>>("log")?)?;
   urls::add_urls(ctx, &names)?;
   clone::add_clone(ctx, &names)?;
   WEB_NAMES.iter().map(|name| names.get(*name)).collect()
}

#[expect(clippy::needless_pass_by_value, reason = "used as a map_err callback")]
#[must_use]
pub fn js_error(err: CaughtError<'_>) -> Error {
   Error::Js(err.to_string())
}

#[must_use]
pub fn throw(ctx: &Ctx<'_>, err: &Error) -> rquickjs::Error {
   Exception::throw_message(ctx, &err.to_string())
}

fn state() -> &'static State {
   STATE
      .get()
      .expect("natives run after start() publishes the state")
}

impl Engine {
   pub fn new(events: &GatewayRegistry) -> Result<Self, Error> {
      let runtime = Runtime::new().map_err(|err| Error::Js(err.to_string()))?;
      runtime.set_max_stack_size(512 * 1024);
      runtime.set_memory_limit(HEAP_LIMIT);
      let budget = Arc::new(Budget {
         origin:   Instant::now(),
         deadline: AtomicU64::new(0),
      });
      let watched = Arc::clone(&budget);
      runtime.set_interrupt_handler(Some(Box::new(move || watched.spent())));
      let context = Context::full(&runtime).map_err(|err| Error::Js(err.to_string()))?;
      let console = Context::full(&runtime).map_err(|err| Error::Js(err.to_string()))?;
      budget.restart();
      context.with(|ctx| {
         let registry = registry(&ctx, events, Arc::clone(&budget))
            .catch(&ctx)
            .map_err(js_error)?;
         let handles = registry
            .handles
            .iter()
            .map(|(.., handle)| handle.clone().into_value())
            .collect();
         ctx.store_userdata(registry)
            .map_err(|err| Error::Js(err.to_string()))?;
         if let Some(platform) = crate::platform() {
            platform.init(&ctx).catch(&ctx).map_err(js_error)?;
         }
         lockdown(&ctx, handles).catch(&ctx).map_err(js_error)
      })?;
      Ok(Self {
         runtime,
         context,
         console,
         budget,
         overruns: Cell::new(0),
         plugins: BTreeMap::new(),
      })
   }

   /// Runs `work` in the engine's context, then the promise reactions it
   /// queued.
   pub fn with<R>(&self, work: impl FnOnce(Ctx<'_>) -> R) -> R {
      self.budget.restart();
      let result = self.context.with(work);
      self.drain();
      result
   }

   /// Runs promise reactions until none are left. `QuickJS` queues them, and
   /// nothing else runs the queue. They share one budget, and the jobs left
   /// when it runs out wait for the next entry. Only a queue still growing
   /// after [`OVERRUNS`] entries is starved, since starving fails every
   /// plugin's pending jobs.
   fn drain(&self) {
      self.budget.restart();
      while !self.budget.spent() {
         match self.runtime.execute_pending_job() {
            Ok(true) => {},
            Ok(false) => {
               self.overruns.set(0);
               return;
            },
            Err(err) => log::error!("a promise job threw: {err}"),
         }
      }
      let overruns = self.overruns.get() + 1;
      if overruns < OVERRUNS {
         self.overruns.set(overruns);
         log::warn!("promise jobs ran past {BUDGET:?}, the rest wait for the next call");
         return;
      }
      self.overruns.set(0);
      self.starve();
   }

   /// Runs out the queue with every allocation failing. A job that would
   /// queue another cannot, so the queue only shrinks, where a promise that
   /// queues two more on every run would outgrow the budget forever. A cap at
   /// the heap's current size let each job reuse what the last one freed.
   fn starve(&self) {
      self.runtime.set_memory_limit(1);
      let mut failed = 0_u64;
      loop {
         match self.runtime.execute_pending_job() {
            Ok(true) => {},
            Ok(false) => break,
            Err(_) => failed += 1,
         }
      }
      self.runtime.set_memory_limit(HEAP_LIMIT);
      log::error!("promise jobs ran past {BUDGET:?}, {failed} more failed to finish");
   }

   #[must_use]
   pub fn source(&self, name: &str) -> Option<String> {
      self.plugins.get(name).map(|loaded| loaded.source.clone())
   }

   /// The bundled copy, whether it runs or an installed one replaced it.
   #[must_use]
   pub fn bundled(&self, name: &str) -> Option<String> {
      let loaded = self.plugins.get(name)?;
      match &loaded.origin {
         Origin::Bundled => Some(loaded.source.clone()),
         Origin::Replacing(bundled) => Some(bundled.clone()),
         Origin::Installed => None,
      }
   }

   #[must_use]
   pub fn plugins(&self) -> Vec<PluginInfo> {
      self.with(|ctx| {
         let registry = ctx.userdata::<Registry<'_>>();
         let defined = registry.as_ref().map(|registry| registry.defined.borrow());
         let chosen = registry.as_ref().map(|registry| registry.chosen.borrow());
         self
            .plugins
            .iter()
            .map(|(name, loaded)| {
               let settings = defined
                  .as_ref()
                  .and_then(|defined| defined.get(name))
                  .into_iter()
                  .flatten()
                  .map(|definition| {
                     let picked = chosen
                        .as_ref()
                        .and_then(|chosen| chosen.get(name)?.get(&definition.key));
                     Setting {
                        key:         definition.key.clone(),
                        title:       definition.title.clone(),
                        description: definition.description.clone(),
                        control:     definition.kind.current(picked),
                        multiline:   definition.multiline,
                     }
                  })
                  .collect();
               PluginInfo {
                  name: name.clone(),
                  state: loaded.state.clone(),
                  installed: !matches!(loaded.origin, Origin::Bundled),
                  header: Header::from(loaded.source.as_str()),
                  settings,
                  permissions: loaded
                     .source
                     .parse::<Permissions>()
                     .map_or_else(|_| Vec::new(), |permissions| permissions.declared()),
               }
            })
            .collect()
      })
   }

   /// Evaluates `name` with a fresh `phoenix` object, recording any error.
   fn eval(&mut self, name: &str) {
      let Some(loaded) = self.plugins.get(name) else {
         return;
      };
      let source = loaded.source.as_str();
      let outcome = (name != CONSOLE)
         .then_some(source)
         .ok_or_else(|| Error::Js(format!("the name {CONSOLE} belongs to the debug shell")))
         .and_then(|source| {
            if let Some(min) = Header::from(source).min_sunbird.filter(|min| outdated(min)) {
               return Err(Error::Js(format!(
                  "needs Sunbird {min}, update Sunbird first"
               )));
            }
            source
               .parse::<Permissions>()
               .map_err(|err| Error::Js(err.to_string()))
         })
         .and_then(|permissions| {
            let permissions = Arc::new(permissions);
            self.with(|ctx| {
               let run = || -> rquickjs::Result<()> {
                  let phoenix = api(&ctx, name, &permissions)?;
                  let names = web_names(&ctx, name, &phoenix)?;
                  compile(&ctx, source)?.call((phoenix, Rest(names)))
               };
               run().catch(&ctx).map_err(js_error)
            })
         });
      let Some(loaded) = self.plugins.get_mut(name) else {
         return;
      };
      match outcome {
         Ok(()) => {
            log::info!("loaded plugin {name}");
            loaded.state = PluginState::On;
         },
         Err(err) => {
            log::error!("plugin {name} failed to load: {err}");
            loaded.state = PluginState::Failed(err.to_string());
         },
      }
   }

   /// Drops every hook `name` registered, and turns off events nobody else
   /// listens to.
   pub(super) fn unload(&self, name: &str) {
      self.with(|ctx| {
         let Some(registry) = ctx.userdata::<Registry<'_>>() else {
            return;
         };
         let cleanups = registry
            .unloads
            .borrow_mut()
            .remove(name)
            .unwrap_or_default();
         for cleanup in cleanups {
            if let Err(err) = cleanup.call::<_, ()>(()).catch(&ctx) {
               log::error!("[{name}] onUnload: {err}");
            }
         }
         registry.defined.borrow_mut().remove(name);
         registry.granted.borrow_mut().remove(name);
         timers::forget(&ctx, name);
         registry
            .pending
            .borrow_mut()
            .retain(|_, (plugin, ..)| plugin != name);
         registry
            .request_hooks
            .borrow_mut()
            .retain(|_, (plugin, _)| plugin != name);
         discord::forget_request_hooks(name);
         registry
            .response_hooks
            .borrow_mut()
            .retain(|_, (plugin, _)| plugin != name);
         discord::forget_response_hooks(name);
         registry
            .gateway_send_hooks
            .borrow_mut()
            .retain(|_, (plugin, _)| plugin != name);
         gateway::forget_send_hooks(name);
         registry
            .interceptors
            .borrow_mut()
            .retain(|(_, plugin, _)| plugin != name);
         if let Some(platform) = crate::platform() {
            platform.unload(&ctx, name);
         }
         let mut hooks = registry.hooks.borrow_mut();
         for (event, list) in hooks.iter_mut() {
            list.retain(|hook| hook.plugin != name);
            if list.is_empty() {
               gateway::uninstall(*event);
            }
         }
         hooks.retain(|_, list| !list.is_empty());
      });
   }

   pub fn set_enabled(&mut self, name: &str, enabled: bool) {
      let Some(loaded) = self.plugins.get_mut(name) else {
         return;
      };
      if loaded.state.is_on() == enabled {
         return;
      }
      loaded.state = PluginState::from_switch(enabled);
      if enabled {
         self.eval(name);
      } else {
         self.unload(name);
      }
      self.save_choices();
   }

   /// Adds `name` or replaces its source, then runs it unless the user turned
   /// it off.
   ///
   /// New code that throws while starting is dropped and its error returned.
   /// The version that ran before runs again, and a new plugin is not added.
   /// Over a version that already failed, the new code stays.
   pub fn install(&mut self, name: &str, source: String) -> Result<(), String> {
      let previous = self.plugins.get(name).cloned();
      let enabled = if let Some(loaded) = self.plugins.get_mut(name) {
         loaded.install(source);
         loaded.state.is_on()
      } else {
         let mut loaded = Loaded::new(source, Origin::Installed);
         loaded.state = PluginState::On;
         self.plugins.insert(name.to_owned(), loaded);
         true
      };
      if !enabled {
         return Ok(());
      }
      self.unload(name);
      self.eval(name);
      let Some(error) = self
         .plugins
         .get(name)
         .and_then(|loaded| loaded.state.error())
         .map(str::to_owned)
      else {
         return Ok(());
      };
      match previous {
         Some(previous) if matches!(previous.state, PluginState::On) => {
            self.unload(name);
            self.plugins.insert(name.to_owned(), previous);
            self.eval(name);
            Err(error)
         },
         Some(_) => Ok(()),
         None => {
            self.unload(name);
            self.plugins.remove(name);
            Err(error)
         },
      }
   }

   /// Drops `name` and what the user chose for it, or, when it replaced a
   /// bundled plugin, puts that one back with the same switch and settings.
   pub fn uninstall(&mut self, name: &str) -> crate::Uninstalled {
      self.unload(name);
      let restored = self.plugins.get_mut(name).and_then(|loaded| {
         let Origin::Replacing(bundled) = std::mem::replace(&mut loaded.origin, Origin::Bundled)
         else {
            return None;
         };
         loaded.source = bundled;
         loaded.state = PluginState::from_switch(loaded.state.is_on());
         Some(loaded.state.is_on())
      });
      let outcome = if let Some(enabled) = restored {
         if enabled {
            self.eval(name);
         }
         crate::Uninstalled::RestoredBundled
      } else {
         self.plugins.remove(name);
         self.with(|ctx| {
            if let Some(registry) = ctx.userdata::<Registry<'_>>() {
               registry.chosen.borrow_mut().remove(name);
            }
         });
         crate::Uninstalled::Removed
      };
      self.save_choices();
      outcome
   }

   pub fn reload(&mut self, name: &str) {
      if self
         .plugins
         .get(name)
         .is_some_and(|loaded| loaded.state.is_on())
      {
         self.unload(name);
         self.eval(name);
      }
   }

   pub fn save_choices(&self) {
      let (mut disabled, mut enabled) = (BTreeSet::new(), BTreeSet::new());
      for (name, loaded) in &self.plugins {
         if Header::from(loaded.source.as_str()).default_off {
            if loaded.state.is_on() {
               enabled.insert(name.clone());
            }
         } else if !loaded.state.is_on() {
            disabled.insert(name.clone());
         }
      }
      let remote_shell = crate::remote_shell_enabled();
      let json = self.with(|ctx| {
         let registry = ctx.userdata::<Registry<'_>>();
         let chosen = registry.as_ref().map(|registry| registry.chosen.borrow());
         let empty = BTreeMap::new();
         serde_json::to_vec(&Choices {
            disabled,
            enabled,
            settings: Cow::Borrowed(chosen.as_deref().unwrap_or(&empty)),
            staff: crate::staff_enabled(),
            remote_shell,
         })
      });
      let path = state().choices_path();
      let write = || -> std::io::Result<()> {
         fs::create_dir_all(path.parent().expect("the choices path has a parent"))?;
         fs::write(&path, json?)
      };
      if let Err(err) = write() {
         log::error!("{}: {err}", path.display());
      }
   }

   /// The result as JSON when it has a JSON form, else as `String(result)`.
   /// The prompt sees a `phoenix` object of its own, named "console".
   pub fn evaluate(&self, code: &str) -> Result<String, Error> {
      self.budget.restart();
      let result = self.console.with(|ctx| {
         let run = || -> rquickjs::Result<String> {
            if !ctx.globals().contains_key("phoenix")? {
               let phoenix = api(&ctx, CONSOLE, &Arc::new(Permissions::Console))?;
               if let Some(platform) = crate::platform() {
                  platform.console(&ctx, &phoenix)?;
               }
               for (name, value) in WEB_NAMES.iter().zip(web_names(&ctx, CONSOLE, &phoenix)?) {
                  ctx.globals().set(*name, value)?;
               }
               ctx.globals().set("phoenix", phoenix)?;
            }
            let result = ctx.eval::<Value<'_>, _>(code)?;
            if let Some(text) = result.as_string() {
               return text.to_string();
            }
            match ctx.json_stringify(result.clone())? {
               Some(json) => json.to_string(),
               None => {
                  ctx.globals()
                     .get::<_, Function<'_>>("String")?
                     .call((result,))
               },
            }
         };
         run().catch(&ctx).map_err(js_error)
      });
      self.drain();
      result
   }
}

/// What `plugin` may reach, `None` for a plugin not loaded.
#[must_use]
pub fn granted(ctx: &Ctx<'_>, plugin: &str) -> Option<Arc<Permissions>> {
   ctx.userdata::<Registry<'_>>()
      .and_then(|registry| registry.granted.borrow().get(plugin).cloned())
}

/// Whether `plugin` may draw an image from `uri`, false for a plugin not
/// loaded.
#[must_use]
pub fn image_allowed(ctx: &Ctx<'_>, plugin: &str, uri: &str) -> bool {
   granted(ctx, plugin).is_some_and(|permissions| permissions.image(uri))
}

/// Whether `plugin`'s rewrite of `before` into `after` adds a URL reaching a
/// host it may not point Discord at, logging the refusal.
///
/// A URL Discord sent elsewhere counts too, like a message a plugin fetched to
/// fill a page.
#[must_use]
pub fn rewrite_refused(
   ctx: &Ctx<'_>,
   plugin: &str,
   what: &str,
   before: &Links,
   after: &Links,
) -> bool {
   let registry = ctx.userdata::<Registry<'_>>();
   let seen = |url: &str| {
      registry
         .as_ref()
         .is_some_and(|registry| registry.seen.borrow().contains(url))
   };
   let Some(host) = granted(ctx, plugin).map_or(Some(UrlHost::Unreadable), |permissions| {
      permissions.added(before, after, seen)
   }) else {
      return false;
   };
   log::error!("[{plugin}] {what}: dropped a rewrite adding {host}, and it lacks http");
   true
}

/// Remembers the URLs in a payload from Discord.
pub fn saw(ctx: &Ctx<'_>, links: &Links) {
   if let Some(registry) = ctx.userdata::<Registry<'_>>() {
      let mut seen = registry.seen.borrow_mut();
      for url in links.urls() {
         seen.insert(url);
      }
   }
}

/// The first host a URL in `payload` reaches that `plugin` may not hand
/// Discord, since neither its grants nor Discord's own payloads vouch for it.
#[must_use]
pub fn foreign_host(ctx: &Ctx<'_>, plugin: &str, payload: &str) -> Option<UrlHost> {
   let (Some(permissions), Some(registry)) = (granted(ctx, plugin), ctx.userdata::<Registry<'_>>())
   else {
      return Some(UrlHost::Unreadable);
   };
   let seen = registry.seen.borrow();
   permissions.foreign(&Links::scan(payload), |url| seen.contains(url))
}

/// `icon` when `plugin` may draw it, else a `TypeError` naming the fix.
pub fn checked_icon(
   ctx: &Ctx<'_>,
   plugin: &str,
   icon: Option<String>,
) -> rquickjs::Result<Option<String>> {
   match icon {
      Some(uri) if !image_allowed(ctx, plugin, &uri) => {
         Err(Exception::throw_type(
            ctx,
            &format!(
               "{}: images off Discord's CDN need http on the plugin's // @permissions line",
               url_host(&uri).as_deref().unwrap_or("icon")
            ),
         ))
      },
      icon => Ok(icon),
   }
}

/// Gives the plugin callback about to run a budget of its own, so one that
/// spins does not take the next plugin's time.
pub fn restart_budget(ctx: &Ctx<'_>) {
   if let Some(registry) = ctx.userdata::<Registry<'_>>() {
      registry.budget.restart();
   }
}

/// One handle per live registry entry, frozen by [`lockdown`]. Plugins compare
/// nothing and parse nothing, the runtime recognizes a handle by identity.
fn registry<'js>(
   ctx: &Ctx<'js>,
   events: &GatewayRegistry,
   budget: Arc<Budget>,
) -> rquickjs::Result<Registry<'js>> {
   let mut handles = Vec::new();
   for (event, entry) in events.iter() {
      let key = camel_case(&entry.name);
      let handle = Object::new(ctx.clone())?;
      let label = format!("gateway.{key}");
      handle.set(
         "toString",
         Function::new(ctx.clone(), move || label.clone())?,
      )?;
      handles.push((event, key, handle));
   }
   Ok(Registry {
      budget,
      handles,
      hooks: RefCell::default(),
      defined: RefCell::default(),
      chosen: RefCell::default(),
      unloads: RefCell::default(),
      pending: RefCell::default(),
      request_hooks: RefCell::default(),
      response_hooks: RefCell::default(),
      gateway_send_hooks: RefCell::default(),
      granted: RefCell::default(),
      seen: RefCell::default(),
      interceptors: RefCell::default(),
      timers: RefCell::default(),
   })
}

/// `MESSAGE_CREATE` to `messageCreate`, the key plugins and `phoenix.d.ts` use.
fn camel_case(name: &str) -> String {
   name
      .split('_')
      .enumerate()
      .map(|(index, word)| {
         let lower = word.to_ascii_lowercase();
         let mut chars = lower.chars();
         match chars.next() {
            Some(first) if index > 0 => first.to_ascii_uppercase().to_string() + chars.as_str(),
            _ => lower,
         }
      })
      .collect()
}

/// The `phoenix` object one plugin receives, holding only what `permissions`
/// grants.
fn api<'js>(
   ctx: &Ctx<'js>,
   plugin: &str,
   permissions: &Arc<Permissions>,
) -> rquickjs::Result<Object<'js>> {
   ctx.userdata::<Registry<'js>>()
      .ok_or_else(|| Exception::throw_internal(ctx, "no registry"))?
      .granted
      .borrow_mut()
      .insert(plugin.to_owned(), Arc::clone(permissions));
   let api = Object::new(ctx.clone())?;
   api.set("gateway", gateway_object(ctx, plugin, permissions)?)?;

   add_gateway_api(ctx, plugin, &api, permissions)?;

   let messages = messages_object(ctx)?;
   if let Some(platform) = crate::platform() {
      platform.api(ctx, plugin, permissions, &api, &messages)?;
   }
   if permissions.allows(Permission::Messages) {
      api.set("messages", messages)?;
   }
   api.set("platform", PLATFORM)?;
   api.set("log", log_object(ctx, plugin)?)?;
   let (storage, data_store) = storage(ctx, plugin)?;
   api.set("storage", storage)?;
   api.set("dataStore", data_store)?;
   api.set("settings", settings_object(ctx, plugin)?)?;
   let name = plugin.to_owned();
   api.set(
      "onUnload",
      Function::new(ctx.clone(), move |ctx: Ctx<'js>, cleanup: Function<'js>| {
         ctx.userdata::<Registry<'js>>()
            .ok_or_else(|| Exception::throw_internal(&ctx, "no registry"))?
            .unloads
            .borrow_mut()
            .entry(name.clone())
            .or_default()
            .push(cleanup);
         Ok::<_, rquickjs::Error>(())
      })?,
   )?;
   if permissions.allows(Permission::Gateway) {
      api.set("stores", stores_object(ctx, plugin)?)?;
   }
   api.set("discord", discord_object(ctx, plugin, permissions)?)?;
   let granted = Arc::clone(permissions);
   let owner = plugin.to_owned();
   api.set(
      "fetch",
      Function::new(
         ctx.clone(),
         move |ctx: Ctx<'js>, url: String, init: Opt<Object<'js>>| {
            if !granted.fetch(&url) {
               return Err(Exception::throw_message(
                  &ctx,
                  &format!(
                     "{}: add http to the plugin's // @permissions line",
                     url_host(&url).as_deref().unwrap_or("fetch")
                  ),
               ));
            }
            start_fetch(&ctx, &owner, url, init.0)
         },
      )?,
   )?;
   let owner = plugin.to_owned();
   api.set(
      "sleep",
      Function::new(ctx.clone(), move |ctx: Ctx<'js>, ms: f64| {
         /// An hour, past which a plugin is waiting on something else.
         const MAX_MS: f64 = 3_600_000.0;
         let ms = if ms.is_finite() { ms.clamp(0.0, MAX_MS) } else { 0.0 };
         crate::js::background::after(&ctx, &owner, Duration::from_secs_f64(ms / 1000.0))
      })?,
   )?;
   Ok(api)
}

/// `phoenix.log`, whose lines carry the plugin's name.
fn log_object<'js>(ctx: &Ctx<'js>, plugin: &str) -> rquickjs::Result<Object<'js>> {
   let log = Object::new(ctx.clone())?;
   for (method, level) in [
      ("debug", Level::Debug),
      ("info", Level::Info),
      ("warn", Level::Warn),
      ("error", Level::Error),
   ] {
      let name = plugin.to_owned();
      log.set(
         method,
         Function::new(ctx.clone(), move |ctx: Ctx<'js>, args: Rest<Value<'js>>| {
            let parts = args
               .0
               .into_iter()
               .map(|arg| {
                  if let Some(text) = arg.as_string() {
                     return text.to_string();
                  }
                  ctx.json_stringify(arg)?
                     .map_or_else(|| Ok("undefined".to_owned()), |json| json.to_string())
               })
               .collect::<rquickjs::Result<Vec<_>>>()?;
            log::log!(level, "[{name}] {}", parts.join(" "));
            Ok::<_, rquickjs::Error>(())
         })?,
      )?;
   }
   Ok(log)
}

/// The name and source of every `*.js` file in `dir`. A file that cannot be
/// read is logged and left out, so one bad download keeps no other plugin off.
fn installed(dir: &std::path::Path) -> Result<Vec<(String, String)>, Error> {
   let paths = match fs::read_dir(dir) {
      Ok(entries) => {
         entries
            .collect::<Result<Vec<_>, _>>()
            .map_err(io_error(dir))?
      },
      Err(err) if err.kind() == ErrorKind::NotFound => Vec::new(),
      Err(err) => return Err(io_error(dir)(err)),
   };
   let mut found = Vec::new();
   for path in paths.iter().map(fs::DirEntry::path) {
      let Some(name) = path
         .file_stem()
         .and_then(|stem| stem.to_str())
         .filter(|_| path.extension().is_some_and(|ext| ext == "js"))
      else {
         continue;
      };
      match fs::read_to_string(&path) {
         Ok(source) => found.push((name.to_owned(), source)),
         Err(err) => log::error!("{}: {err}, loading the other plugins", path.display()),
      }
   }
   Ok(found)
}

/// Evaluates `bundled` plus every `*.js` file in the plugins directory, in name
/// order, skipping the ones the user turned off.
#[expect(
   clippy::significant_drop_tightening,
   reason = "plugins load under one engine lock so no gateway event sees a half-loaded set"
)]
pub fn load_plugins(state: &'static State, bundled: Vec<Plugin>) -> Result<Vec<String>, Error> {
   let choices_path = state.choices_path();
   let choices = match fs::read(&choices_path) {
      Ok(bytes) => {
         serde_json::from_slice::<Choices>(&bytes).unwrap_or_else(|err| {
            log::error!("{}: {err}", choices_path.display());
            Choices::default()
         })
      },
      Err(err) if err.kind() == ErrorKind::NotFound => Choices::default(),
      Err(err) => return Err(io_error(&choices_path)(err)),
   };
   crate::STAFF.store(choices.staff, std::sync::atomic::Ordering::Release);
   crate::set_remote_shell_flag(choices.remote_shell);
   if let Some(platform) = crate::platform() {
      platform.staff(&state.image);
   }

   let mut plugins = bundled
      .into_iter()
      .map(|plugin| {
         (plugin.name, Loaded::new(plugin.source, Origin::Bundled))
      })
      .collect::<BTreeMap<String, Loaded>>();
   for (name, source) in installed(&state.plugins_dir())? {
      match plugins.get_mut(&name) {
         Some(loaded) => loaded.install(source),
         None => {
            plugins.insert(name, Loaded::new(source, Origin::Installed));
         },
      }
   }
   for (name, loaded) in &mut plugins {
      let enabled = if Header::from(loaded.source.as_str()).default_off {
         choices.enabled.contains(name)
      } else {
         !choices.disabled.contains(name)
      };
      loaded.state = PluginState::from_switch(enabled);
   }

   let mut engine = state
      .js
      .lock()
      .unwrap_or_else(std::sync::PoisonError::into_inner);
   engine.with(|ctx| {
      if let Some(registry) = ctx.userdata::<Registry<'_>>() {
         *registry.chosen.borrow_mut() = choices.settings.into_owned();
      }
   });
   engine.plugins = plugins;
   let enabled = engine
      .plugins
      .iter()
      .filter(|(_, loaded)| loaded.state.is_on())
      .map(|(name, _)| name.clone())
      .collect::<Vec<String>>();
   for name in &enabled {
      engine.eval(name);
   }
   Ok(enabled
      .into_iter()
      .filter(|name| {
         engine
            .plugins
            .get(name)
            .is_some_and(|loaded| matches!(loaded.state, PluginState::On))
      })
      .collect())
}

#[cfg(test)]
mod tests {
   use super::*;

   #[test]
   fn a_file_that_cannot_be_read_leaves_the_other_plugins() {
      let dir = std::env::temp_dir().join(format!("phoenix-installed-{}", std::process::id()));
      fs::create_dir_all(&dir).unwrap();
      fs::write(dir.join("works.js"), "const works = 1;").unwrap();
      fs::write(dir.join("broken.js"), [0xFF, 0xFE, 0x00]).unwrap();
      fs::write(dir.join("notes.txt"), "not a plugin").unwrap();
      let found = installed(&dir);
      fs::remove_dir_all(&dir).unwrap();
      assert_eq!(found.unwrap(), [(
         "works".to_owned(),
         "const works = 1;".to_owned()
      )]);
   }

   #[test]
   fn a_missing_directory_has_no_plugins() {
      let dir = std::env::temp_dir().join("phoenix-installed-missing-directory");
      assert_eq!(installed(&dir).unwrap(), Vec::<(String, String)>::new());
   }

   fn loaded(state: PluginState) -> Loaded {
      let mut loaded = Loaded::new("const works = 1;".to_owned(), Origin::Installed);
      loaded.state = state;
      loaded
   }

   /// Runs `code` as plugin `plugin` and keeps its `phoenix` object, so later
   /// calls can read what its callbacks did through `phoenix.seen()`.
   fn run_as(
      engine: &Engine,
      plugin: &str,
      code: &str,
   ) -> Result<(String, rquickjs::Persistent<Object<'static>>), String> {
      engine.with(|ctx| {
         let run = || -> rquickjs::Result<_> {
            // `api` reads the started runtime's state, which tests have none of.
            let phoenix = Object::new(ctx.clone())?;
            phoenix.set("log", log_object(&ctx, plugin)?)?;
            let names = web_names(&ctx, plugin, &phoenix)?;
            let value: Value<'_> = compile(&ctx, code)?.call((phoenix.clone(), Rest(names)))?;
            let text = match value.as_string() {
               Some(text) => text.to_string()?,
               None => {
                  ctx.json_stringify(value)?
                     .map(|json| json.to_string())
                     .transpose()?
                     .unwrap_or_default()
               },
            };
            Ok((text, rquickjs::Persistent::save(&ctx, phoenix)))
         };
         run().catch(&ctx).map_err(|err| err.to_string())
      })
   }

   fn seen(engine: &Engine, phoenix: &rquickjs::Persistent<Object<'static>>) -> String {
      engine.with(|ctx| {
         phoenix
            .clone()
            .restore(&ctx)
            .and_then(|phoenix| phoenix.get::<_, Function<'_>>("seen"))
            .and_then(|seen| seen.call::<_, String>(()))
            .catch(&ctx)
            .map_err(|err| err.to_string())
            .unwrap()
      })
   }

   /// The deadline queue is process-wide, so a test taking due ids could take
   /// another test's.
   static TIMERS: std::sync::Mutex<()> = std::sync::Mutex::new(());

   fn fire_due(engine: &Engine) {
      for id in timers::due_now() {
         engine.fire(id);
      }
   }

   const RECORDER: &str = "const log = []; phoenix.seen = () => log.join(',');";

   #[test]
   fn timers_run_once_repeat_and_clear() {
      let _serial = TIMERS.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
      let engine = Engine::new(&GatewayRegistry::default()).expect("engine initializes");
      let (_, phoenix) = run_as(&engine, "timers", &format!(
         "{RECORDER}
         setTimeout((a, b) => log.push(`once:${{a}}${{b}}`), 0, 'x', 'y');
         const cleared = setTimeout(() => log.push('cleared'), 0);
         clearTimeout(cleared);
         let runs = 0;
         const every = setInterval(() => {{ log.push('every'); if (++runs === 2) clearInterval(every); }}, 0);
         return typeof every;"
      ))
      .unwrap();
      fire_due(&engine);
      assert_eq!(seen(&engine, &phoenix), "once:xy");
      for _ in 0..4 {
         std::thread::sleep(Duration::from_millis(5));
         fire_due(&engine);
      }
      assert_eq!(seen(&engine, &phoenix), "once:xy,every,every");
   }

   #[test]
   fn timers_belong_to_their_plugin() {
      let _serial = TIMERS.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
      let engine = Engine::new(&GatewayRegistry::default()).expect("engine initializes");
      let (id, owner) = run_as(&engine, "owner", &format!(
         "{RECORDER} setTimeout(() => log.push('ran'), 0); \
          phoenix.later = setTimeout(() => log.push('unloaded'), 0); \
          return String(phoenix.later);"
      ))
      .unwrap();
      run_as(&engine, "other", &format!("clearTimeout({id}); clearInterval({id});")).unwrap();
      engine.unload("owner");
      fire_due(&engine);
      assert_eq!(seen(&engine, &owner), "");
      let (_, again) = run_as(&engine, "owner2", &format!(
         "{RECORDER} const id = setTimeout(() => log.push('ran'), 0); return id;"
      ))
      .unwrap();
      let (id, _) = run_as(&engine, "owner2", "return String(setTimeout(() => {}, 0));").unwrap();
      run_as(&engine, "other", &format!("clearTimeout({id});")).unwrap();
      fire_due(&engine);
      assert_eq!(seen(&engine, &again), "ran");
      assert!(run_as(&engine, "t", "setTimeout('log.push(1)', 0);").is_err());
   }

   #[test]
   fn text_encoding_round_trips_utf8() {
      let engine = Engine::new(&GatewayRegistry::default()).expect("engine initializes");
      let run = |code: &str| run_as(&engine, "text", code).map(|(text, _)| text);
      assert_eq!(
         run("return Array.from(new TextEncoder().encode('é🔐')).join(',');").unwrap(),
         "195,169,240,159,148,144"
      );
      assert_eq!(
         run("return new TextDecoder().decode(new TextEncoder().encode('ä ü 🔐'));").unwrap(),
         "ä ü 🔐"
      );
      assert_eq!(
         run("return new TextDecoder().decode(new Uint8Array([0xEF, 0xBB, 0xBF, 0x61]));").unwrap(),
         "a"
      );
      assert_eq!(
         run("const b = new Uint8Array([0, 0x68, 0x69, 0]); \
              return new TextDecoder('utf8').decode(new DataView(b.buffer, 1, 2));")
         .unwrap(),
         "hi"
      );
      assert!(run("new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array([0xFF]));").is_err());
      assert!(run("new TextDecoder('latin1');").is_err());
   }

   #[test]
   fn crypto_fills_integer_views_and_makes_uuids() {
      let engine = Engine::new(&GatewayRegistry::default()).expect("engine initializes");
      let run = |code: &str| run_as(&engine, "crypto", code).map(|(text, _)| text);
      assert_eq!(
         run("const a = crypto.getRandomValues(new Uint32Array(64)); \
              return String(a.length === 64 && a.some(x => x !== 0));")
         .unwrap(),
         "true"
      );
      assert!(run("crypto.getRandomValues(new Float32Array(4));").is_err());
      assert!(run("crypto.getRandomValues(new Uint8Array(65537));").is_err());
      let uuid = run("return crypto.randomUUID();").unwrap();
      assert_eq!(uuid.len(), 36);
      assert_eq!(&uuid[14..15], "4");
      assert!(matches!(&uuid[19..20], "8" | "9" | "a" | "b"));
      assert_ne!(uuid, run("return crypto.randomUUID();").unwrap());
   }

   /// Worker threads hand their results to whichever test takes them, so
   /// tests that start workers take turns.
   static WORKERS: std::sync::Mutex<()> = std::sync::Mutex::new(());

   /// Settles the next `count` promises worker threads settle.
   fn settle_workers(engine: &Engine, count: usize) {
      let started = Instant::now();
      let mut settled = 0;
      while settled < count && started.elapsed() < Duration::from_secs(30) {
         for (id, settlement) in background::unsettled() {
            engine.settle(id, settlement);
            settled += 1;
         }
         std::thread::sleep(Duration::from_millis(1));
      }
      assert_eq!(settled, count, "workers settled in time");
   }

   const SUBTLE: &str = "const log = []; phoenix.seen = () => log.join(','); \
      const s = crypto.subtle; \
      const hex = (b) => Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, '0')).join(''); \
      const unhex = (h) => new Uint8Array(h.match(/../g).map((x) => parseInt(x, 16))); \
      const utf8 = (t) => new TextEncoder().encode(t); \
      const seq = (n, k = 0) => Uint8Array.from({ length: n }, (_, i) => (i * 7 + k) & 255); \
      const fails = (p) => p.then(() => log.push('settled'), \
         (e) => log.push(e instanceof DOMException || e instanceof TypeError ? e.name : 'not ' + e.name));";

   fn subtle_log(engine: &Engine, code: &str) -> String {
      let (_, phoenix) = run_as(engine, "subtle", &format!("{SUBTLE} {code}")).unwrap();
      seen(engine, &phoenix)
   }

   #[test]
   fn subtle_digests_match_the_fips_vectors() {
      let engine = Engine::new(&GatewayRegistry::default()).expect("engine initializes");
      assert_eq!(
         subtle_log(&engine, "for (const h of ['SHA-1', 'sha-256', { name: 'SHA-384' }, 'SHA-512']) \
            s.digest(h, utf8('abc')).then((d) => log.push(hex(d)));"),
         "a9993e364706816aba3e25717850c26c9cd0d89d,\
            ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad,\
            cb00753f45a35e8bb5a03d699ac65007272c32ab0eded1631a8b605a43ff5bed8086072ba1e7cc2358baeca134c825a7,\
            ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f"
      );
      assert_eq!(
         subtle_log(&engine, "fails(s.digest('MD5', utf8('abc'))); fails(s.digest('SHA-256', 'abc'));"),
         "NotSupportedError,TypeError"
      );
   }

   #[test]
   fn subtle_hmac_matches_rfc_4231_and_node() {
      let engine = Engine::new(&GatewayRegistry::default()).expect("engine initializes");
      assert_eq!(
         subtle_log(&engine, "(async () => { \
            for (const hash of ['SHA-256', 'SHA-512']) { \
            const key = await s.importKey('raw', utf8('Jefe'), { name: 'HMAC', hash }, false, ['sign', 'verify']); \
            const mac = await s.sign('HMAC', key, utf8('what do ya want for nothing?')); \
            log.push(hex(mac).slice(0, 16), await s.verify('HMAC', key, mac, utf8('what do ya want for nothing?')), \
            await s.verify('HMAC', key, mac, utf8('what do ya want for nothing!'))); \
            } \
            const key = await s.importKey('raw', seq(32), { name: 'HMAC', hash: 'SHA-384' }, true, ['sign']); \
            log.push(hex(await s.sign({ name: 'hmac' }, key, utf8('hello')))); \
            const jwk = await s.exportKey('jwk', key); \
            log.push(jwk.kty, jwk.alg, jwk.k, jwk.ext, jwk.key_ops.join('+')); \
            log.push(key.type, key.extractable, key.algorithm.name, key.algorithm.hash.name, key.algorithm.length, key.usages.join('+')); \
            const again = await s.importKey('jwk', jwk, { name: 'HMAC', hash: 'SHA-384' }, false, ['sign']); \
            log.push(hex(await s.sign('HMAC', again, utf8('hello'))).slice(0, 8)); \
            await fails(s.exportKey('raw', again)); \
            await fails(s.verify('HMAC', again, new Uint8Array(48), utf8('hello'))); \
            await fails(s.importKey('jwk', jwk, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])); \
            await fails(s.importKey('raw', seq(32), { name: 'HMAC', hash: 'SHA-256' }, false, ['encrypt'])); \
            await fails(s.importKey('raw', seq(32), { name: 'HMAC', hash: 'SHA-256' }, false, [])); \
            await fails(s.sign('HMAC', { type: 'secret' }, utf8('x'))); \
            })();"),
         "5bdcc146bf60754e,true,false,164b7a7bfcf819e2,true,false,\
            c8f7e6130119d02fa4c11fe94f0f80b06e0ae91b5a7870495f9dc3e9fcb1e3aeee8e350c410e2b381ed63bdf7d4dc25b,\
            oct,HS384,AAcOFRwjKjE4P0ZNVFtiaXB3foWMk5qhqK-2vcTL0tk,true,sign,\
            secret,true,HMAC,SHA-384,256,sign,c8f7e613,\
            InvalidAccessError,InvalidAccessError,DataError,SyntaxError,SyntaxError,TypeError"
      );
   }

   #[test]
   fn subtle_aes_matches_nist_and_node() {
      let engine = Engine::new(&GatewayRegistry::default()).expect("engine initializes");
      assert_eq!(
         subtle_log(&engine, "(async () => { \
            const gcm = await s.importKey('raw', unhex('feffe9928665731c6d6a8f9467308308'), 'AES-GCM', false, ['encrypt', 'decrypt']); \
            const plain = unhex('d9313225f88406e5a55909c5aff5269a86a7a9531534f7da2e4c303d8a318a721c3c0c95956809532fcf0e2449a6b525b16aedf5aa0de657ba637b391aafd255'); \
            const sealed = await s.encrypt({ name: 'AES-GCM', iv: unhex('cafebabefacedbaddecaf888') }, gcm, plain); \
            log.push(hex(sealed).slice(0, 16), hex(sealed).slice(-32)); \
            const opened = await s.decrypt({ name: 'AES-GCM', iv: unhex('cafebabefacedbaddecaf888') }, gcm, sealed); \
            log.push(hex(opened) === hex(plain)); \
            const bad = new Uint8Array(sealed); \
            bad[0] ^= 1; \
            await fails(s.decrypt({ name: 'AES-GCM', iv: unhex('cafebabefacedbaddecaf888') }, gcm, bad)); \
            const g256 = await s.importKey('raw', seq(32, 1), { name: 'AES-GCM' }, true, ['encrypt', 'decrypt']); \
            log.push(hex(await s.encrypt({ name: 'AES-GCM', iv: seq(16, 2), additionalData: utf8('aad') }, g256, utf8('secret message')))); \
            const g192 = await s.importKey('raw', seq(24, 3), 'AES-GCM', true, ['encrypt']); \
            log.push(hex(await s.encrypt({ name: 'AES-GCM', iv: seq(12, 4) }, g192, utf8('')))); \
            const cbc = await s.importKey('raw', unhex('2b7e151628aed2a6abf7158809cf4f3c'), 'AES-CBC', false, ['encrypt', 'decrypt']); \
            const block = await s.encrypt({ name: 'AES-CBC', iv: unhex('000102030405060708090a0b0c0d0e0f') }, cbc, unhex('6bc1bee22e409f96e93d7e117393172a')); \
            log.push(hex(block).slice(0, 32), block.byteLength); \
            log.push(hex(await s.decrypt({ name: 'AES-CBC', iv: unhex('000102030405060708090a0b0c0d0e0f') }, cbc, block))); \
            const c256 = await s.importKey('raw', seq(32, 5), 'AES-CBC', true, ['encrypt']); \
            log.push(hex(await s.encrypt({ name: 'AES-CBC', iv: seq(16, 6) }, c256, utf8('exactly sixteen!')))); \
            const made = await s.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']); \
            const raw = new Uint8Array(await s.exportKey('raw', made)); \
            const jwk = await s.exportKey('jwk', made); \
            log.push(raw.length, jwk.alg, made.algorithm.length); \
            const back = await s.importKey('jwk', jwk, 'AES-GCM', false, ['decrypt']); \
            const iv = crypto.getRandomValues(new Uint8Array(12)); \
            log.push(new TextDecoder().decode(await s.decrypt({ name: 'AES-GCM', iv }, back, \
            await s.encrypt({ name: 'AES-GCM', iv }, made, utf8('round trip'))))); \
            await fails(s.encrypt({ name: 'AES-CBC', iv: seq(16) }, gcm, plain)); \
            await fails(s.encrypt({ name: 'AES-GCM', iv: seq(12) }, back, plain)); \
            await fails(s.encrypt({ name: 'AES-GCM', iv: seq(12), tagLength: 96 }, gcm, plain)); \
            await fails(s.encrypt({ name: 'AES-GCM', iv: seq(8) }, gcm, plain)); \
            await fails(s.encrypt({ name: 'AES-GCM' }, gcm, plain)); \
            await fails(s.decrypt({ name: 'AES-CBC', iv: seq(16) }, cbc, seq(16))); \
            await fails(s.importKey('raw', seq(20), 'AES-GCM', false, ['encrypt'])); \
            await fails(s.generateKey({ name: 'AES-GCM', length: 100 }, false, ['encrypt'])); \
            })();"),
         "42831ec221777424,4d5c2af327cd64a62cf35abd2ba6fab4,true,OperationError,\
            62d51a406e34dcfbd48deb9f7dae746f614bf45582ca9c63b94a5c4d5a54,\
            0b50602c4b863671c35294f8756d7338,\
            7649abac8119b246cee98e9b12e9197d,32,6bc1bee22e409f96e93d7e117393172a,\
            8c5a17171e409d08bc6797e2dfa09a78ce462de7abac2c417e2c9ecce4b5e371,\
            32,A256GCM,256,round trip,\
            InvalidAccessError,InvalidAccessError,NotSupportedError,NotSupportedError,TypeError,\
            OperationError,DataError,OperationError"
      );
   }

   #[test]
   fn subtle_pbkdf2_runs_on_workers_and_matches_rfc_6070_and_node() {
      let _serial = WORKERS.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
      let engine = Engine::new(&GatewayRegistry::default()).expect("engine initializes");
      let (_, phoenix) = run_as(&engine, "subtle", &format!(
         "{SUBTLE} (async () => {{ \
            const password = await s.importKey('raw', utf8('password'), 'PBKDF2', false, ['deriveBits']); \
            log.push(password.algorithm.name, password.extractable); \
            for (const iterations of [1, 2, 4096]) \
            log.push(hex(await s.deriveBits({{ name: 'PBKDF2', salt: utf8('salt'), iterations, hash: 'SHA-1' }}, password, 160))); \
            log.push(hex(await s.deriveBits({{ name: 'PBKDF2', salt: utf8('salt'), iterations: 1, hash: 'SHA-256' }}, password, 256))); \
            const pw = await s.importKey('raw', utf8('pw'), 'PBKDF2', false, ['deriveBits', 'deriveKey']); \
            log.push(hex(await s.deriveBits({{ name: 'PBKDF2', salt: utf8('salt'), iterations: 1000, hash: 'SHA-512' }}, pw, 256))); \
            const key = await s.deriveKey({{ name: 'PBKDF2', salt: utf8('salt'), iterations: 1000, hash: 'SHA-256' }}, pw, \
            {{ name: 'AES-GCM', length: 128 }}, true, ['encrypt', 'decrypt']); \
            const jwk = await s.exportKey('jwk', key); \
            log.push(jwk.k, jwk.alg, key.algorithm.length, key.usages.join('+')); \
            }})().catch((e) => log.push(e.name, e.message));"
      ))
      .unwrap();
      settle_workers(&engine, 6);
      assert_eq!(
         seen(&engine, &phoenix),
         "PBKDF2,false,\
            0c60c80f961f0e71f3a9b524af6012062fe037a6,\
            ea6c014dc72d6f8ccd1ed92ace1d41f0d8de8957,\
            4b007901b765489abead49d926f721d065a429c1,\
            120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b,\
            dba2956d5d8f05e6f06dc9732ca6037d32a4fcbcdde4b35e62594b632d059275,\
            CjglNVXON_XHKmtwP5loFA,A128GCM,128,encrypt+decrypt"
      );
      assert_eq!(
         subtle_log(&engine, "(async () => { \
            const pw = await s.importKey('raw', utf8('pw'), 'PBKDF2', false, ['deriveBits']); \
            const params = { name: 'PBKDF2', salt: utf8('salt'), iterations: 1, hash: 'SHA-256' }; \
            await fails(s.importKey('raw', utf8('pw'), 'PBKDF2', true, ['deriveBits'])); \
            await fails(s.deriveBits(params, pw, 12)); \
            await fails(s.deriveBits({ ...params, iterations: 0 }, pw, 256)); \
            await fails(s.deriveBits({ ...params, iterations: 1e9 }, pw, 256)); \
            await fails(s.deriveKey(params, pw, { name: 'AES-GCM', length: 128 }, false, ['encrypt'])); \
            await fails(s.deriveBits({ ...params, hash: 'MD5' }, pw, 256)); \
            })();"),
         "SyntaxError,OperationError,OperationError,OperationError,InvalidAccessError,\
            NotSupportedError"
      );
   }

   #[test]
   fn subtle_keys_are_frozen_and_cannot_be_forged() {
      let engine = Engine::new(&GatewayRegistry::default()).expect("engine initializes");
      assert_eq!(
         subtle_log(&engine, "(async () => { \
            const key = await s.importKey('raw', seq(16), 'AES-GCM', false, ['encrypt']); \
            for (const change of [() => { key.extractable = true; }, () => { key.algorithm.name = 'HMAC'; }, \
            () => { key.usages.push('decrypt'); }, () => { Object.getPrototypeOf(key).leak = 1; }]) { \
            try { change(); } catch {} \
            } \
            log.push(key.extractable, key.algorithm.name, key.usages.join('+'), Object.getPrototypeOf(key).leak); \
            await fails(s.exportKey('raw', key)); \
            await fails(s.encrypt({ name: 'AES-GCM', iv: seq(12) }, Object.create(key), seq(4))); \
            log.push(String(key), JSON.stringify(key.algorithm)); \
            })();"),
         "false,AES-GCM,encrypt,,InvalidAccessError,TypeError,\
            [object Object],{\"name\":\"AES-GCM\",\"length\":128}"
      );
   }

   /// Expected values come from Node 22's `URL` and `URLSearchParams` on the
   /// same code.
   #[test]
   fn urls_follow_the_whatwg_standard_as_node_does() {
      let engine = Engine::new(&GatewayRegistry::default()).expect("engine initializes");
      assert_eq!(
         run_as(&engine, "urls", "const log = []; \
            const u = new URL('https://user:pw@Example.COM:8080/a/b/../c?x=1&y=2&x=3#frag'); \
            log.push(u.href, u.origin, u.protocol, u.username, u.password, u.host, u.hostname, u.port, u.pathname, u.search, u.hash); \
            log.push(u.searchParams.getAll('x').join('+'), u.searchParams.get('nope'), u.searchParams.size); \
            u.searchParams.append('q', 'a b&c'); \
            u.searchParams.delete('y'); \
            log.push(u.search, u.href); \
            u.search = '?k=v'; \
            log.push(u.searchParams.get('k'), u.searchParams.has('x')); \
            u.hash = ''; u.port = '443'; u.pathname = '/new path'; u.hostname = 'discord.com'; \
            log.push(String(u), JSON.stringify({ u })); \
            u.searchParams.delete('k'); \
            log.push(u.href); \
            log.push(new URL('../up?z', 'https://a.example/x/y/z').href, new URL('https://münchen.de/').host); \
            log.push(URL.canParse('nope'), URL.canParse('/rel', 'https://a.b'), URL.parse('::'), u instanceof URL, u.searchParams instanceof URLSearchParams); \
            try { new URL('/relative'); } catch (e) { log.push(e.name); } \
            try { u.href = 'bad'; } catch (e) { log.push(e.name); } \
            const p = new URLSearchParams('?b=2&a=1&b=3&c=%20x+y'); \
            p.set('b', '9'); p.sort(); \
            log.push(p.toString(), [...p].map((e) => e.join('=')).join(';'), [...p.keys()].join(), [...p.values()].join(), p.has('a', '2'), p.has('a', '1')); \
            const seen = []; p.forEach((v, k) => seen.push(k + v)); log.push(seen.join()); \
            log.push(new URLSearchParams({ one: 1, two: 'ü' }).toString(), new URLSearchParams([['x', 'y'], ['x', 'z']]).toString(), new URLSearchParams(new Map([['m', 'n']])).toString(), new URLSearchParams(p).toString()); \
            log.push(new URL('discord://-/channels/1/2').pathname, new URL('mailto:a@b.c').pathname); \
            return log.join('|');")
         .map(|(text, _)| text)
         .unwrap(),
         "https://user:pw@example.com:8080/a/c?x=1&y=2&x=3#frag|https://example.com:8080|\
          https:|user|pw|example.com:8080|example.com|8080|/a/c|?x=1&y=2&x=3|#frag|\
          1+3||3|?x=1&x=3&q=a+b%26c|https://user:pw@example.com:8080/a/c?x=1&x=3&q=a+b%26c#frag|\
          v|false|https://user:pw@discord.com/new%20path?k=v|{\"u\":\"https://user:pw@discord.com/new%20path?k=v\"}|\
          https://user:pw@discord.com/new%20path|https://a.example/x/up?z|xn--mnchen-3ya.de|\
          false|true||true|true|TypeError|TypeError|a=1&b=9&c=+x+y|a=1;b=9;c= x y|\
          a,b,c|1,9, x y|false|true|a1,b9,c x y|one=1&two=%C3%BC|x=y&x=z|m=n|a=1&b=9&c=+x+y|\
          /channels/1/2|a@b.c"
      );
   }

   #[test]
   fn url_prototypes_are_shared_frozen_and_typed() {
      let engine = Engine::new(&GatewayRegistry::default()).expect("engine initializes");
      assert_eq!(
         run_as(&engine, "a", "'use strict'; const proto = Object.getPrototypeOf(new URL('https://a.b')); \
            const results = []; \
            for (const change of [() => { proto.leak = 1; }, () => { proto.toString = () => 'x'; }, \
               () => { URLSearchParams.prototype.get = () => 'x'; }]) { \
               try { change(); results.push('changed'); } catch (e) { results.push(e.name); } \
            } \
            try { proto.toString.call({}); } catch (e) { results.push(e.name); } \
            try { Object.getOwnPropertyDescriptor(proto, 'href').get.call(new URLSearchParams()); } \
            catch (e) { results.push(e.name); } \
            return results.join();")
         .map(|(text, _)| text)
         .unwrap(),
         "TypeError,TypeError,TypeError,TypeError,TypeError"
      );
      assert_eq!(
         run_as(&engine, "b", "return [new URL('https://a.b/?q=1').searchParams.get('q'), \
            URLSearchParams.prototype === Object.getPrototypeOf(new URL('https://c.d').searchParams)].join();")
         .map(|(text, _)| text)
         .unwrap(),
         "1,true"
      );
   }

   /// Expected values come from Node 22's `structuredClone` on the same code.
   #[test]
   fn structured_clone_copies_as_node_does() {
      let engine = Engine::new(&GatewayRegistry::default()).expect("engine initializes");
      assert_eq!(
         run_as(&engine, "clone", "const log = []; const shared = { n: 1 }; \
            const src = { a: [1, , 3], d: new Date(5), r: /x+/gi, m: new Map([[shared, new Set([1, 2])]]), \
               s: shared, u8: new Uint8Array([1, 2, 3]).subarray(1), big: 10n, e: new RangeError('boom'), \
               nested: { deep: { x: 'y' } } }; \
            src.self = src; \
            const c = structuredClone(src); \
            log.push(c !== src, c.self === c, c.a.length, 1 in c.a, c.d instanceof Date && c.d.getTime(), \
               String(c.r), [...c.m.keys()][0] === c.s, [...[...c.m.values()][0]].join('+'), c.u8.join('+'), \
               c.u8.byteOffset, c.u8.buffer.byteLength, typeof c.big, c.e instanceof RangeError && c.e.message, \
               c.nested.deep.x, c.nested !== src.nested); \
            for (const bad of [() => 1, Symbol('s'), Promise.resolve(), new URL('https://a.b'), \
               { f() {} }]) { \
               try { structuredClone(bad); log.push('cloned'); } catch (e) { log.push(e.name); } \
            } \
            log.push(structuredClone(undefined), structuredClone(null), structuredClone('t')); \
            let deep = {}; for (let i = 0; i < 5000; i++) deep = { deep }; \
            let copy = structuredClone(deep), levels = 0; while (copy.deep) { copy = copy.deep; levels++; } \
            log.push(levels); \
            return log.join();")
         .map(|(text, _)| text)
         .unwrap(),
         "true,true,3,false,5,/x+/gi,true,1+2,2+3,1,3,bigint,boom,y,true,\
          DataCloneError,DataCloneError,DataCloneError,DataCloneError,DataCloneError,,,t,5000"
      );
   }

   #[test]
   fn console_and_free_names_reach_plugins() {
      let engine = Engine::new(&GatewayRegistry::default()).expect("engine initializes");
      assert_eq!(
         run_as(&engine, "c", "console.log('hi', { a: 1 }); \
              return [typeof setTimeout, typeof console.warn, typeof crypto.randomUUID].join();")
         .map(|(text, _)| text)
         .unwrap(),
         "function,function,function"
      );
   }

   #[test]
   fn plugins_may_declare_the_web_names_themselves() {
      let engine = Engine::new(&GatewayRegistry::default()).expect("engine initializes");
      assert_eq!(
         run_as(&engine, "own", "const console = { log: () => 'own' }; let crypto = 1; \
                return console.log() + crypto;")
         .map(|(text, _)| text)
         .unwrap(),
         "own1"
      );
      assert_eq!(
         run_as(&engine, "strict", "'use strict'; return typeof this;").map(|(text, _)| text).unwrap(),
         "undefined"
      );
   }

   #[test]
   fn responses_hand_out_their_bytes() {
      let engine = Engine::new(&GatewayRegistry::default()).expect("engine initializes");
      let text = engine.with(|ctx| {
         let response = http::response_object(&ctx, &crate::fetch::Response {
            status: 200,
            body:   vec![0, 255, 104, 105],
         })
         .unwrap();
         let check: Function<'_> = ctx
            .eval(
               "(r) => [r.arrayBuffer().byteLength, Array.from(r.bytes()).join(' '), \
                r.text().slice(2)].join('|')",
            )
            .unwrap();
         check.call::<_, String>((response,)).unwrap()
      });
      assert_eq!(text, "4|0 255 104 105|hi");
   }

   #[test]
   fn code_for_a_plugin_that_is_off_is_saved_without_running() {
      let mut engine = Engine::new(&GatewayRegistry::default()).expect("engine initializes");
      engine
         .plugins
         .insert("p".to_owned(), loaded(PluginState::Off));
      let broken = "throw new Error('boom');";
      assert!(engine.install("p", broken.to_owned()).is_ok());
      assert_eq!(engine.source("p").as_deref(), Some(broken));
      assert!(matches!(
         engine.plugins.get("p").map(|loaded| &loaded.state),
         Some(PluginState::Off)
      ));
   }
}
