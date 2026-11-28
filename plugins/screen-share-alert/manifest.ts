export default {
   description: "Notifies you when someone starts sharing their screen or turns on their camera in voice",
   version: "1.0.0",
   author: "JannickDEV",
   // Voice state events and names from Phoenix's cache are `gateway`; `discord` reads your own id.
   permissions: ["gateway", "discord"],
} satisfies Phoenix.Manifest;
