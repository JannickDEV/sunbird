export interface GitHubRepo {
  id: number;
  name: string;
  html_url: string;
  description: string | null;
  stargazers_count: number;
  language: string | null;
  fork?: boolean;
}

export interface GitHubOrg {
  login: string;
  avatar_url: string;
}

export interface RepoGroup {
  key: string;
  label: string;
  avatarUrl?: string;
  repos: GitHubRepo[];
}

export const PERSONAL_GROUP_KEY = "__personal__";

export const sortByStars = (repos: GitHubRepo[]) =>
  [...repos].sort((a, b) => (b.stargazers_count ?? 0) - (a.stargazers_count ?? 0));

/// Personal repos first, then organizations with the most repos.
export function buildRepoGroups(
  username: string,
  personal: GitHubRepo[],
  orgs: GitHubOrg[],
  orgRepos: Record<string, GitHubRepo[]>,
  avatarUrl?: string,
): RepoGroup[] {
  const groups: RepoGroup[] = [];
  if (personal.length) groups.push({ key: PERSONAL_GROUP_KEY, label: username, avatarUrl, repos: personal });
  const rest: RepoGroup[] = [];
  for (const org of orgs) {
    const repos = orgRepos[org.login];
    if (repos?.length) rest.push({ key: org.login, label: org.login, avatarUrl: org.avatar_url, repos });
  }
  rest.sort((a, b) => b.repos.length - a.repos.length);
  return [...groups, ...rest];
}

export function subtitle(repo: GitHubRepo, showStars: boolean, showLanguage: boolean): string | undefined {
  const parts: string[] = [];
  if (showLanguage && repo.language) parts.push(repo.language);
  if (showStars) parts.push(`★ ${repo.stargazers_count ?? 0}`);
  if (repo.fork) parts.push("fork");
  return parts.length ? parts.join(" · ") : undefined;
}
