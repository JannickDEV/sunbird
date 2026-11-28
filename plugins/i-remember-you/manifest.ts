export default {
   description: "Saves everyone you reply to or mention, server owners and members of your servers on this device",
   version: "1.0.0",
   author: "JannickDEV",
   // `gateway` reads your sent messages and the cache; `discord` only reads who is signed in.
   permissions: ["gateway", "discord"],
} satisfies Phoenix.Manifest;
