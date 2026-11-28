export default {
   description: "Captures ghost pings and keeps a searchable log of deleted and edited messages",
   version: "1.0.0",
   author: "JannickDEV",
   // The cache read and gateway hooks are `gateway`; `discord` only reads who is signed in.
   permissions: ["gateway", "discord"],
} satisfies Phoenix.Manifest;
