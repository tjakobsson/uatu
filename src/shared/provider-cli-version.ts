// The Hub's credential probes and the session's pull request service must
// agree. Every `gh api` flag the service uses predates gh 2.0.
const MINIMUM_VERSION = {
  github: [2, 0],
  gitlab: [1, 22],
} as const;

export type Provider = keyof typeof MINIMUM_VERSION;

export function providerCliVersionSupported(provider: Provider, value: string | null): boolean {
  const match = value?.match(/(?:^|\s)v?(\d+)\.(\d+)(?:\.\d+)?(?:\s|$)/);
  if (!match) return false;
  const [major, minor] = MINIMUM_VERSION[provider];
  return Number(match[1]) > major || (Number(match[1]) === major && Number(match[2]) >= minor);
}
