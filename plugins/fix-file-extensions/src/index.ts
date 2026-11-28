// Port of FixFileExtensions from Equicord (GPL-3.0-or-later), rewritten for Sunbird.

const extensionMap: Record<string, string[]> = {
  ogg: [".ogv", ".oga", ".ogx", ".ogm", ".spx", ".aac", ".wma"],
  jpg: [".jpe", ".jif", ".jfi", ".pjpeg", ".pjp", ".bmp", ".tiff", ".tif"],
  svg: [".svgz", ".ai", ".eps"],
  mp4: [".m4v", ".m4r", ".m4p", ".avi", ".mkv", ".wmv", ".flv", ".3gp"],
  m4a: [".m4b", ".aiff"],
  mov: [".movie", ".qt", ".asf", ".rm", ".rmvb"],
  png: [".ico", ".cur"],
};

const reverse: Record<string, string> = {};
for (const [target, exts] of Object.entries(extensionMap)) for (const ext of exts) reverse[ext] = `.${target}`;

const tarExt = /\.tar\.\w+$/i;

function fixExt(file: string): string {
  const extIdx = tarExt.exec(file)?.index ?? file.lastIndexOf(".");
  if (extIdx <= 0) return file;
  const ext = file.slice(extIdx);
  // The original matched case-sensitively, so `.BMP` stayed; lower-casing catches camera files too.
  const fixed = reverse[ext.toLowerCase()];
  return fixed ? file.slice(0, extIdx) + fixed : file;
}

const uploadPath = /^\/channels\/\d+\/attachments(?:\?|$)/;
const messagePath = /^\/channels\/\d+\/messages(?:\/\d+)?(?:\?|$)/;

// The upload slot is reserved under `files[].filename`, then the message names it again.
phoenix.discord.onRequest({ method: "POST", pathPrefix: "/channels/", pathSuffix: "/attachments" }, (req) => {
  if (!uploadPath.test(req.path)) return;
  const body = req.json<{ files?: { filename?: string }[] }>();
  if (!body || !Array.isArray(body.files)) return;
  let changed = false;
  for (const file of body.files) {
    if (typeof file?.filename !== "string") continue;
    const fixed = fixExt(file.filename);
    if (fixed !== file.filename) {
      file.filename = fixed;
      changed = true;
    }
  }
  if (changed) return { body };
});

function renameAttachments(req: Phoenix.InterceptedRequest): Phoenix.RequestHookResult {
  if (!messagePath.test(req.path)) return;
  const body = req.json<Phoenix.SendPayload>();
  if (!body || !Array.isArray(body.attachments)) return;
  let changed = false;
  for (const attachment of body.attachments) {
    if (typeof attachment?.filename !== "string") continue;
    const fixed = fixExt(attachment.filename);
    if (fixed !== attachment.filename) {
      attachment.filename = fixed;
      changed = true;
    }
  }
  if (changed) return { body };
}

phoenix.discord.onRequest({ method: "POST", pathPrefix: "/channels/", pathSuffix: "/messages" }, renameAttachments);
phoenix.discord.onRequest({ method: "PATCH", pathPrefix: "/channels/", pathIncludes: "/messages/" }, renameAttachments);
