export default {
   description: "A ghost appears next to DMs you haven't answered, with a header button listing them",
   version: "1.0.0",
   author: "JannickDEV",
   // `gateway` reads DMs from the cache and new messages; `discord` only reads who is signed in.
   permissions: ["gateway", "discord"],
} satisfies Phoenix.Manifest;
