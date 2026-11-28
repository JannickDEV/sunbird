// Port of CopyFileContents from Vencord (GPL-3.0-or-later), rewritten for Sunbird.

// Discord's own inline preview refuses to copy past what it loaded, so larger files are refused
// here too instead of filling the clipboard and the plugin heap.
const MAX_BYTES = 1024 * 1024;

const TEXT_TYPES = /^(text\/|application\/(json|xml|javascript|x-sh|x-yaml|toml|x-python|sql))/i;
const TEXT_EXTENSIONS = new Set([
  "txt", "md", "log", "json", "jsonc", "json5", "xml", "yml", "yaml", "toml", "ini", "cfg", "conf",
  "csv", "tsv", "js", "mjs", "cjs", "ts", "tsx", "jsx", "py", "rb", "rs", "go", "java", "kt", "kts",
  "c", "h", "cc", "cpp", "hpp", "cs", "swift", "lua", "php", "sh", "bash", "zsh", "fish", "ps1",
  "bat", "cmd", "sql", "html", "htm", "css", "scss", "less", "svg", "diff", "patch", "nix", "nu",
  "gradle", "properties", "env", "gitignore", "dockerfile", "vue", "svelte", "dart", "zig", "hs",
  "ex", "exs", "erl", "clj", "scala", "r", "pl", "asm", "s", "tex", "srt", "vtt",
]);

const isText = (attachment: Phoenix.Attachment) => {
  if (attachment.content_type && TEXT_TYPES.test(attachment.content_type)) return true;
  const dot = attachment.filename.lastIndexOf(".");
  const extension = dot >= 0 ? attachment.filename.slice(dot + 1) : attachment.filename;
  return TEXT_EXTENSIONS.has(extension.toLowerCase());
};

const textAttachments = (message?: Phoenix.Message) => (message?.attachments ?? []).filter(isText);

const copyAttachment = async (attachment: Phoenix.Attachment) => {
  if (attachment.size > MAX_BYTES) {
    phoenix.ui.toast("File too large to copy");
    return;
  }
  const response = await phoenix.fetch(attachment.url);
  if (!response.ok) {
    phoenix.ui.toast(`Could not load ${attachment.filename} (${response.status})`);
    return;
  }
  const bytes = response.bytes();
  if (bytes.byteLength > MAX_BYTES) {
    phoenix.ui.toast("File too large to copy");
    return;
  }
  phoenix.ui.copy(new TextDecoder().decode(bytes));
  phoenix.ui.toast(`Copied ${attachment.filename}`);
};

phoenix.ui.addMessageAction({
  label: "Copy file contents",
  icon: "message.actions.copy_text",
  visible: (ctx) => textAttachments(ctx.message).length > 0,
  onPress(ctx) {
    const files = textAttachments(ctx.message);
    const pick = files.length === 1
      ? Promise.resolve(0)
      : phoenix.ui.choose({ title: "Copy which file?", options: files.map((file) => file.filename) });
    void pick
      .then((index) => (files[index] ? copyAttachment(files[index]) : undefined))
      .catch((err) => {
        phoenix.log.error("copy failed:", err);
        phoenix.ui.toast("Could not copy the file");
      });
  },
});
