// The separator may be any of / | $ # @ !, and a separator escaped with a backslash stays in the
// part. The closing separator after the replacement is optional, like Discord's own `s/a/b`.
const SED = /^s(?<sep>[/|$#@!])(?<match>(?!\1)(?:(?![^\\]\1).)*.|)\1(?<replace>(?!\1)(?:(?![^\\]\1).)*.|)\1?(?<modes>[rgmisudyv]*)$/;

export interface Sed {
  pattern: string;
  replace: string;
  flags: string[];
}

export const parseSed = (text: string): Sed | null => {
  const groups = text.match(SED)?.groups;
  if (groups?.match == null || groups.replace == null || groups.modes == null) return null;
  return { pattern: groups.match, replace: groups.replace, flags: groups.modes.split("") };
};

/// The edited text, or null when the pattern is not a valid regex. `r` switches between plain
/// text and regex, and `regexByDefault` inverts it.
export const applySed = (content: string, sed: Sed, regexByDefault: boolean): string | null => {
  let { pattern, replace } = sed;
  const isRegex = sed.flags.includes("r") !== regexByDefault;
  const global = sed.flags.includes("g");

  if (!isRegex) {
    const unescape = /\\([*?+/])/g;
    pattern = pattern.replace(unescape, (_, char: string) => char);
    replace = replace.replace(unescape, (_, char: string) => char);
    return global ? content.split(pattern).join(replace) : content.replace(pattern, () => replace);
  }

  let find: RegExp;
  try {
    find = new RegExp(pattern, sed.flags.filter((flag) => "gmisudyv".includes(flag)).join(""));
  } catch {
    return null;
  }
  return global ? content.replaceAll(find, replace) : content.replace(find, replace);
};
