// Port of GitHubRepos from Equicord (GPL-3.0-or-later), rewritten for Sunbird.

import { buildRepoGroups, sortByStars, subtitle, type GitHubOrg, type GitHubRepo, type RepoGroup } from "./repos";

const settings = phoenix.settings.define({
  showStars: { type: "switch", title: "Show stars", description: "Show repository stars", default: true },
  showLanguage: { type: "switch", title: "Show language", description: "Show repository language", default: true },
  showOrgs: {
    type: "switch",
    title: "Show organizations",
    description: "Also list repositories of the organizations the user publicly belongs to",
    default: true,
  },
});

// GitHub allows 60 unauthenticated requests an hour, so profiles are cached and orgs capped.
const MAX_ORGS = 5;
const MAX_CACHED = 50;
const API = "https://api.github.com";
const HEADERS = { Accept: "application/vnd.github+json", "User-Agent": "sunbird-github-repos" };

interface Loaded {
  username: string;
  groups: RepoGroup[];
}

const cache = new Map<string, Promise<Loaded | null>>();

async function github<T>(path: string): Promise<T | null> {
  const res = await phoenix.fetch(`${API}${path}`, { headers: HEADERS });
  if (res.status === 403 || res.status === 429) throw new Error("GitHub's rate limit was hit, try again later");
  if (!res.ok) return null;
  return res.json<T>();
}

async function githubAccount(userId: string): Promise<{ id: string; name: string } | null> {
  const res = await phoenix.discord.get(`/users/${userId}/profile?with_mutual_guilds=false&with_mutual_friends=false`);
  if (!res.ok) throw new Error(`Discord answered ${res.status} for the profile`);
  const profile = res.json<{ connected_accounts?: { type: string; id: string; name: string }[] }>();
  const account = profile?.connected_accounts?.find((c) => c.type === "github");
  return account ? { id: account.id, name: account.name } : null;
}

async function load(userId: string): Promise<Loaded | null> {
  const account = await githubAccount(userId);
  if (!account) return null;
  const user = await github<{ login: string; avatar_url: string }>(`/users/${encodeURIComponent(account.name)}`);
  const username = user?.login ?? account.name;
  // The numeric id survives a GitHub rename, the name from Discord may not.
  const personal =
    (await github<GitHubRepo[]>(`/user/${account.id}/repos?sort=stars&direction=desc&per_page=30`)) ??
    (await github<GitHubRepo[]>(`/users/${encodeURIComponent(username)}/repos?sort=stars&direction=desc&per_page=30`)) ??
    [];
  const orgs = settings.showOrgs
    ? ((await github<GitHubOrg[]>(`/users/${encodeURIComponent(username)}/orgs`)) ?? []).slice(0, MAX_ORGS)
    : [];
  const orgRepos: Record<string, GitHubRepo[]> = {};
  await Promise.all(
    orgs.map(async (org) => {
      const repos = await github<GitHubRepo[]>(
        `/orgs/${encodeURIComponent(org.login)}/repos?sort=stars&direction=desc&per_page=30`,
      ).catch(() => null);
      orgRepos[org.login] = sortByStars(Array.isArray(repos) ? repos : []);
    }),
  );
  const mine = sortByStars(Array.isArray(personal) ? personal : []);
  return { username, groups: buildRepoGroups(username, mine, orgs, orgRepos, user?.avatar_url) };
}

function cached(userId: string): Promise<Loaded | null> {
  let entry = cache.get(userId);
  if (!entry) {
    if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value!);
    entry = load(userId);
    cache.set(userId, entry);
    // A failure is not kept, so reopening the profile tries again.
    entry.catch(() => cache.delete(userId));
  }
  return entry;
}

function open(url: string) {
  if (phoenix.ui.openUrl) {
    try {
      phoenix.ui.openUrl(url);
      return;
    } catch (err) {
      phoenix.log.warn("openUrl failed:", err);
    }
  }
  phoenix.ui.copy(url);
  phoenix.ui.toast("Copied link");
}

function repoBlock(repo: GitHubRepo, avatar: string | undefined): Phoenix.ProfileBlock {
  return {
    type: "entry",
    ...(avatar ? { avatar } : {}),
    title: repo.name,
    subtitle: subtitle(repo, settings.showStars, settings.showLanguage),
    text: repo.description ?? "",
    actions: [
      { label: phoenix.ui.openUrl ? "Open" : "Copy link", onPress: () => open(repo.html_url) },
    ],
    onLongPress: () => {
      phoenix.ui.copy(repo.html_url);
      phoenix.ui.toast("Copied link");
    },
  };
}

phoenix.ui.addProfileTab({
  title: "GitHub",
  async render(ctx) {
    if (!ctx.userId) return [{ type: "text", text: "This profile has no user id to look up." }];
    let loaded: Loaded | null;
    try {
      loaded = await cached(ctx.userId);
    } catch (err) {
      return [{ type: "text", text: `Couldn't load repositories: ${(err as Error).message}`, color: 0xfff23f42 }];
    }
    if (!loaded) return [{ type: "text", text: "No GitHub account is linked to this profile." }];
    if (!loaded.groups.length) return [{ type: "text", text: `${loaded.username} has no public repositories.` }];

    const blocks: Phoenix.ProfileBlock[] = [];
    for (const group of loaded.groups) {
      blocks.push({ type: "text", title: group.label.toUpperCase(), text: `${group.repos.length} repositories` });
      for (const repo of group.repos) blocks.push(repoBlock(repo, group.avatarUrl));
    }
    const profileUrl = `https://github.com/${loaded.username}?tab=repositories`;
    blocks.push({
      type: "button",
      label: "View on GitHub",
      onPress: () => open(profileUrl),
    });
    return blocks;
  },
});
