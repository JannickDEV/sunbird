export default {
   description: "Warns under messages that link to a domain on the Discord AntiScam list",
   version: "1.0.0",
   author: "JannickDEV",
   // `http` downloads the public list from GitHub. Nothing about your messages leaves the device.
   permissions: ["http"],
} satisfies Phoenix.Manifest;
