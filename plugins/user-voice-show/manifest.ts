export default {
   description: "Shows a speaker icon next to people who are in a voice channel you can see",
   version: "1.0.0",
   author: "JannickDEV",
   // `gateway` for voice events and the cache; `discord` only reads who is signed in.
   permissions: ["gateway", "discord"],
} satisfies Phoenix.Manifest;
